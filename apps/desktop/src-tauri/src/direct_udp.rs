//! Native Encrypted 10-Wave Symmetric-NAT UDP Hole Puncher & Reliable Local TCP/WS Bridge.
//!
//! Wire-compatible with `apps/hostd/src/udpDirect.ts` (AES-256-GCM suite 2, 24-byte AAD header,
//! directional nonces, 256-packet sliding replay window, authenticated `prflx` latching,
//! RFC 6298 adaptive SRTT/RTO, duplicate-ACK fast retransmit, paced retransmission, coalesced ACKs,
//! non-blocking TCP write buffer, and `poll()`-driven zero-sleep wakeups).

#[path = "direct_udp_cc.rs"]
mod cc;

use crate::direct_net::{
    bind_physical_udp_socket, is_fake_ip_v4, is_rfc1918_v4, prepared_udp_sockets,
    select_physical_ipv4_interface, DirectTunnelInfo, UdpEndpointDto,
};
use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
pub(crate) use cc::{seq_diff, ReplayWindow};
#[cfg(test)]
pub(crate) use cc::seq_lt;
use cc::UdpSendState;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpListener, TcpStream, UdpSocket};
use std::time::{Duration, Instant};

const PUNCH_WAVES: usize = 10;
const PUNCH_WAVE_INTERVAL_MS: u64 = 120;
const PUNCH_TOTAL_TIMEOUT_MS: u64 = 3_500;
const UDP_PUNCH_RECV_SLICE_MS: u64 = 30;
const UDP_KEEPALIVE_MS: u64 = 10_000;
const UDP_IDLE_TIMEOUT_MS: u64 = 35_000;
const UDP_STALL_UNACKED_TIMEOUT_MS: u64 = 10_000;
const UDP_ACK_COALESCE_PACKETS: u32 = 4;
const UDP_MAX_PACKET_BYTES: usize = 1_200;
const UDP_MAX_CHUNK_BYTES: usize = 1_024;
const UDP_MAX_REORDER_CHUNKS: u32 = 256;
const UDP_MAX_TCP_TX_BUF_BYTES: usize = 2 * 1024 * 1024;
const UDP_SOCKET_BUF_BYTES: i32 = 1024 * 1024;
const UDP_POLL_MAX_SLICE_MS: i32 = 25;
const UDP_BRIDGE_ACCEPT_TIMEOUT_MS: u64 = 10_000;
const UDP_BRIDGE_ACCEPT_POLL_MS: u64 = 15;
const UDP_SYMMETRIC_SPRAY_RADIUS: u16 = 4;
const UDP_KEEPALIVE_PROBE_BIT: u64 = 1u64 << 63;
const UDP_HEADER_BYTES: usize = 24;
const UDP_TAG_BYTES: usize = 16;
const UDP_MAGIC: [u8; 2] = [0x48, 0x50];
const UDP_WIRE_VERSION: u8 = 1;
const UDP_SUITE_AES256GCM: u8 = 2;
const UDP_PKT_PUNCH: u8 = 1;
const UDP_PKT_PUNCH_ACK: u8 = 2;
const UDP_PKT_DATA: u8 = 3;
const UDP_PKT_ACK: u8 = 4;
const UDP_PKT_KEEPALIVE: u8 = 5;
const UDP_PKT_CLOSE: u8 = 6;
const UDP_DIR_VIEWER_TO_HOST: u8 = 1;
const UDP_DIR_HOST_TO_VIEWER: u8 = 2;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenP2pUdpTunnelRequest {
    pub probe_id: Option<String>,
    pub host_endpoints: Vec<UdpEndpointDto>,
    pub session_token: String,
    pub key_base64: String,
    pub nonce: String,
    pub expected_host_id: Option<String>,
}

fn decode_b64(s: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u8);
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A', b'a'..=b'z' => b - b'a' + 26, b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62, b'/' | b'_' => 63, b'=' | b' ' | b'\r' | b'\n' => continue,
            _ => return Err("invalid base64".into()),
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 { bits -= 8; out.push(((acc >> bits) & 0xFF) as u8); }
    }
    Ok(out)
}

pub(crate) fn derive_udp_keys(offer_key: &[u8], session_token: &str) -> ([u8; 32], [u8; 8]) {
    let mut h1 = Sha256::new();
    h1.update(b"herdr-pocket/udp-key/v1:"); h1.update(offer_key); h1.update(session_token.as_bytes());
    let mut key = [0u8; 32]; key.copy_from_slice(&h1.finalize());
    let mut h2 = Sha256::new();
    h2.update(b"herdr-pocket/udp-sid/v1:"); h2.update(session_token.as_bytes());
    let mut sid = [0u8; 8]; sid.copy_from_slice(&h2.finalize()[..8]);
    (key, sid)
}

pub(crate) fn seal_udp_frame(cipher: &Aes256Gcm, sid: &[u8; 8], pkt_type: u8, dir: u8, counter: u64, payload: &[u8]) -> Option<Vec<u8>> {
    let mut hdr = [0u8; UDP_HEADER_BYTES];
    hdr[0..2].copy_from_slice(&UDP_MAGIC); hdr[2] = UDP_WIRE_VERSION; hdr[3] = (UDP_SUITE_AES256GCM << 4) | (pkt_type & 0x0F);
    hdr[4..12].copy_from_slice(sid); hdr[12] = dir; hdr[16..24].copy_from_slice(&counter.to_be_bytes());
    let mut nonce = [0u8; 12]; nonce[0] = dir; nonce[4..12].copy_from_slice(&counter.to_be_bytes());
    let ct = cipher.encrypt(Nonce::from_slice(&nonce), Payload { msg: payload, aad: &hdr }).ok()?;
    let mut out = Vec::with_capacity(UDP_HEADER_BYTES + ct.len());
    out.extend_from_slice(&hdr); out.extend_from_slice(&ct);
    Some(out)
}

pub(crate) fn open_udp_frame(cipher: &Aes256Gcm, sid: &[u8; 8], expected_dir: u8, pkt: &[u8], replay: &mut ReplayWindow) -> Option<(u8, Vec<u8>)> {
    if pkt.len() < UDP_HEADER_BYTES + UDP_TAG_BYTES || pkt.len() > UDP_MAX_PACKET_BYTES { return None; }
    if pkt[0..2] != UDP_MAGIC || pkt[2] != UDP_WIRE_VERSION || (pkt[3] >> 4) != UDP_SUITE_AES256GCM || pkt[12] != expected_dir || &pkt[4..12] != sid { return None; }
    let counter = u64::from_be_bytes(pkt[16..24].try_into().ok()?);
    if !replay.check(counter) { return None; }
    let mut nonce = [0u8; 12]; nonce[0] = expected_dir; nonce[4..12].copy_from_slice(&counter.to_be_bytes());
    let plain = cipher.decrypt(Nonce::from_slice(&nonce), Payload { msg: &pkt[UDP_HEADER_BYTES..], aad: &pkt[..UDP_HEADER_BYTES] }).ok()?;
    replay.accept(counter);
    Some((pkt[3] & 0x0F, plain))
}

pub(crate) fn targets_are_loopback_only(targets: &[SocketAddr]) -> bool {
    !targets.is_empty() && targets.iter().all(|t| t.ip().is_loopback())
}

fn tune_udp_socket_buffers(sock: &UdpSocket) {
    #[cfg(unix)]
    unsafe {
        use std::os::unix::io::AsRawFd;
        let fd = sock.as_raw_fd();
        let sz: libc::c_int = UDP_SOCKET_BUF_BYTES;
        let len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        let _ = libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_RCVBUF, &sz as *const _ as *const libc::c_void, len);
        let _ = libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_SNDBUF, &sz as *const _ as *const libc::c_void, len);
    }
    #[cfg(not(unix))]
    { let _ = sock; }
}

fn send_sealed(sock: &UdpSocket, peer: SocketAddr, cipher: &Aes256Gcm, sid: &[u8; 8], ptype: u8, send_ctr: &mut u64, payload: &[u8]) {
    if let Some(pkt) = seal_udp_frame(cipher, sid, ptype, UDP_DIR_VIEWER_TO_HOST, *send_ctr, payload) {
        *send_ctr += 1;
        let _ = sock.send_to(&pkt, peer);
    }
}

fn flush_tcp_tx_nonblocking(tcp: &mut TcpStream, buf: &mut VecDeque<u8>) -> Result<bool, ()> {
    let mut wrote_any = false;
    while !buf.is_empty() {
        let (front, _) = buf.as_slices();
        if front.is_empty() { buf.make_contiguous(); continue; }
        match tcp.write(front) {
            Ok(0) => return Err(()),
            Ok(n) => { buf.drain(..n); wrote_any = true; }
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::Interrupted => break,
            Err(_) => return Err(()),
        }
    }
    Ok(wrote_any)
}

fn wait_bridge_ready(sock: &UdpSocket, tcp: &TcpStream, want_tcp_read: bool, want_tcp_write: bool, timeout_ms: i32) {
    let bounded = timeout_ms.clamp(1, UDP_POLL_MAX_SLICE_MS);
    #[cfg(unix)]
    unsafe {
        use std::os::unix::io::AsRawFd;
        let mut tcp_events: libc::c_short = 0;
        if want_tcp_read { tcp_events |= libc::POLLIN; }
        if want_tcp_write { tcp_events |= libc::POLLOUT; }
        let mut fds = [
            libc::pollfd { fd: sock.as_raw_fd(), events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: tcp.as_raw_fd(), events: tcp_events, revents: 0 },
        ];
        let _ = libc::poll(fds.as_mut_ptr(), if tcp_events != 0 { 2 } else { 1 }, bounded);
    }
    #[cfg(not(unix))]
    {
        let _ = (sock, tcp, want_tcp_read, want_tcp_write);
        std::thread::sleep(Duration::from_millis((bounded as u64).min(2)));
    }
}

pub fn open_p2p_udp_tunnel_blocking(req: OpenP2pUdpTunnelRequest) -> Result<DirectTunnelInfo, String> {
    let offer_key = decode_b64(&req.key_base64)?;
    if offer_key.len() != 32 || req.session_token.trim().is_empty() { return Err("invalid UDP tunnel key or session token".into()); }
    let (udp_key, sid) = derive_udp_keys(&offer_key, req.session_token.trim());
    let cipher = Aes256Gcm::new_from_slice(&udp_key).map_err(|_| "cipher init failed".to_string())?;
    let mut targets: Vec<SocketAddr> = Vec::new();
    for ep in &req.host_endpoints {
        let Ok(ip) = ep.host.trim().parse::<Ipv4Addr>() else { continue };
        if ep.port == 0 || is_fake_ip_v4(ip) || ip.is_link_local() { continue; }
        let spray = if !ip.is_loopback() && !is_rfc1918_v4(ip) { UDP_SYMMETRIC_SPRAY_RADIUS } else { 0 };
        targets.push(SocketAddr::V4(SocketAddrV4::new(ip, ep.port)));
        for d in 1..=spray {
            if let Some(p) = ep.port.checked_add(d) { targets.push(SocketAddr::V4(SocketAddrV4::new(ip, p))); }
            if ep.port > d { targets.push(SocketAddr::V4(SocketAddrV4::new(ip, ep.port - d))); }
        }
    }
    if targets.is_empty() { return Err("no valid UDP punch endpoints".into()); }
    let only_loopback = targets_are_loopback_only(&targets);
    let sock = match req.probe_id.as_deref()
        .and_then(|id| prepared_udp_sockets().lock().ok().and_then(|mut m| m.remove(id)).map(|p| p.sock))
    {
        Some(prepared) => prepared,
        None if only_loopback => UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .map_err(|e| format!("udp loopback bind failed: {e}"))?,
        None => bind_physical_udp_socket(select_physical_ipv4_interface().as_ref())?,
    };
    tune_udp_socket_buffers(&sock);

    let (mut send_ctr, mut replay) = (1u64, ReplayWindow::new());
    let _ = sock.set_read_timeout(Some(Duration::from_millis(UDP_PUNCH_RECV_SLICE_MS)));
    let (deadline, mut latched, mut buf) = (Instant::now() + Duration::from_millis(PUNCH_TOTAL_TIMEOUT_MS), None, [0u8; UDP_MAX_PACKET_BYTES + 64]);
    for _ in 0..PUNCH_WAVES {
        if Instant::now() >= deadline { break; }
        for target in &targets {
            send_sealed(&sock, *target, &cipher, &sid, UDP_PKT_PUNCH, &mut send_ctr, req.nonce.as_bytes());
        }
        let wave_until = (Instant::now() + Duration::from_millis(PUNCH_WAVE_INTERVAL_MS)).min(deadline);
        while Instant::now() < wave_until {
            if let Ok((n, from)) = sock.recv_from(&mut buf) {
                if let Some((ptype, payload)) = open_udp_frame(&cipher, &sid, UDP_DIR_HOST_TO_VIEWER, &buf[..n], &mut replay) {
                    if ptype == UDP_PKT_PUNCH {
                        send_sealed(&sock, from, &cipher, &sid, UDP_PKT_PUNCH_ACK, &mut send_ctr, &payload);
                        send_sealed(&sock, from, &cipher, &sid, UDP_PKT_PUNCH_ACK, &mut send_ctr, &payload);
                        latched = Some(from); break;
                    } else if ptype == UDP_PKT_PUNCH_ACK { latched = Some(from); break; }
                }
            }
        }
        if latched.is_some() { break; }
    }
    let peer = latched.ok_or_else(|| "UDP hole punch timed out".to_string())?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("udp bridge bind failed: {e}"))?;
    let local_port = listener.local_addr().map_err(|e| format!("udp bridge addr: {e}"))?.port();
    let _ = req.expected_host_id;
    std::thread::spawn(move || run_udp_tcp_bridge_with_timeout(listener, sock, peer, cipher, sid, send_ctr, replay, Duration::from_millis(UDP_BRIDGE_ACCEPT_TIMEOUT_MS)));
    Ok(DirectTunnelInfo { local_port, remote_addr: peer.ip().to_string(), remote_port: Some(peer.port()), endpoint_kind: Some("native-udp-p2p".into()) })
}

fn run_udp_tcp_bridge_with_timeout(listener: TcpListener, sock: UdpSocket, mut peer: SocketAddr, cipher: Aes256Gcm, sid: [u8; 8], mut send_ctr: u64, mut replay: ReplayWindow, accept_timeout: Duration) {
    let _ = listener.set_nonblocking(true);
    let _ = sock.set_nonblocking(true);
    tune_udp_socket_buffers(&sock);
    let accept_deadline = Instant::now() + accept_timeout;
    let mut ubuf = [0u8; UDP_MAX_PACKET_BYTES + 64];
    let mut tcp = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                while let Ok((n, from)) = sock.recv_from(&mut ubuf) {
                    if let Some((ptype, payload)) = open_udp_frame(&cipher, &sid, UDP_DIR_HOST_TO_VIEWER, &ubuf[..n], &mut replay) {
                        peer = from;
                        if ptype == UDP_PKT_CLOSE { drop(listener); return; }
                        if ptype == UDP_PKT_PUNCH { send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_PUNCH_ACK, &mut send_ctr, &payload); }
                    }
                }
                if Instant::now() >= accept_deadline {
                    send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_CLOSE, &mut send_ctr, &[]);
                    drop(listener); return;
                }
                std::thread::sleep(Duration::from_millis(UDP_BRIDGE_ACCEPT_POLL_MS));
            }
            Err(_) => { drop(listener); return; }
        }
    };
    drop(listener);
    let _ = tcp.set_nodelay(true);
    let _ = tcp.set_nonblocking(true);

    let bridge_started = Instant::now();
    let (mut next_send_seq, mut next_recv_seq) = (0u32, 0u32);
    let mut send_state = UdpSendState::new();
    let mut reorder: BTreeMap<u32, Vec<u8>> = BTreeMap::new();
    let mut tcp_tx_buf: VecDeque<u8> = VecDeque::new();
    let (mut last_rx, mut last_ka) = (Instant::now(), Instant::now());
    let mut tbuf = [0u8; UDP_MAX_CHUNK_BYTES * 16];

    loop {
        let mut active = false;
        if !tcp_tx_buf.is_empty() {
            match flush_tcp_tx_nonblocking(&mut tcp, &mut tcp_tx_buf) {
                Ok(true) => active = true,
                Ok(false) => {}
                Err(()) => break,
            }
        }
        let avail = send_state.available_window();
        if avail > 0 {
            let max_bytes = (avail * UDP_MAX_CHUNK_BYTES).min(tbuf.len());
            match tcp.read(&mut tbuf[..max_bytes]) {
                Ok(0) => { send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_CLOSE, &mut send_ctr, &[]); break; }
                Ok(n) => {
                    active = true;
                    let sent_now = Instant::now();
                    for chunk in tbuf[..n].chunks(UDP_MAX_CHUNK_BYTES) {
                        let mut body = Vec::with_capacity(8 + chunk.len());
                        body.extend_from_slice(&next_send_seq.to_be_bytes());
                        body.extend_from_slice(&next_recv_seq.to_be_bytes());
                        body.extend_from_slice(chunk);
                        send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_DATA, &mut send_ctr, &body);
                        send_state.insert_sent(next_send_seq, body, sent_now);
                        next_send_seq = next_send_seq.wrapping_add(1);
                    }
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }

        let mut pending_ack_packets = 0u32;
        while let Ok((n, from)) = sock.recv_from(&mut ubuf) {
            let Some((ptype, payload)) = open_udp_frame(&cipher, &sid, UDP_DIR_HOST_TO_VIEWER, &ubuf[..n], &mut replay) else { continue };
            let rx_now = Instant::now();
            active = true; last_rx = rx_now; peer = from;
            match ptype {
                UDP_PKT_CLOSE => { let _ = flush_tcp_tx_nonblocking(&mut tcp, &mut tcp_tx_buf); let _ = tcp.shutdown(Shutdown::Both); return; }
                UDP_PKT_PUNCH => send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_PUNCH_ACK, &mut send_ctr, &payload),
                UDP_PKT_KEEPALIVE if payload.len() == 8 => {
                    let tag = u64::from_be_bytes(payload[0..8].try_into().unwrap());
                    if (tag & UDP_KEEPALIVE_PROBE_BIT) != 0 {
                        let sent_ms = tag & !UDP_KEEPALIVE_PROBE_BIT;
                        let now_ms = rx_now.duration_since(bridge_started).as_millis() as u64;
                        if now_ms >= sent_ms { send_state.rtt.record_sample((now_ms - sent_ms).max(1)); }
                    } else {
                        send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_KEEPALIVE, &mut send_ctr, &payload);
                    }
                }
                UDP_PKT_ACK if payload.len() >= 4 => {
                    let ack = u32::from_be_bytes(payload[0..4].try_into().unwrap());
                    if let Some(rtx_body) = send_state.on_ack(ack, rx_now) {
                        send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_DATA, &mut send_ctr, &rtx_body);
                    }
                }
                UDP_PKT_DATA if payload.len() >= 8 => {
                    let (seq, ack) = (u32::from_be_bytes(payload[0..4].try_into().unwrap()), u32::from_be_bytes(payload[4..8].try_into().unwrap()));
                    if let Some(rtx_body) = send_state.on_ack(ack, rx_now) {
                        send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_DATA, &mut send_ctr, &rtx_body);
                    }
                    let delta = seq_diff(seq, next_recv_seq);
                    if delta >= 0 && (delta as u32) < UDP_MAX_REORDER_CHUNKS { reorder.entry(seq).or_insert_with(|| payload[8..].to_vec()); }
                    let mut advanced = false;
                    while tcp_tx_buf.len() < UDP_MAX_TCP_TX_BUF_BYTES {
                        let Some(chunk) = reorder.remove(&next_recv_seq) else { break };
                        next_recv_seq = next_recv_seq.wrapping_add(1);
                        tcp_tx_buf.extend(chunk);
                        advanced = true;
                    }
                    if advanced && flush_tcp_tx_nonblocking(&mut tcp, &mut tcp_tx_buf).is_err() { return; }
                    if delta > 0 && !reorder.is_empty() {
                        pending_ack_packets = 0;
                        send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_ACK, &mut send_ctr, &next_recv_seq.to_be_bytes());
                    } else {
                        pending_ack_packets += 1;
                        if pending_ack_packets >= UDP_ACK_COALESCE_PACKETS {
                            pending_ack_packets = 0;
                            send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_ACK, &mut send_ctr, &next_recv_seq.to_be_bytes());
                        }
                    }
                }
                _ => {}
            }
        }
        if pending_ack_packets > 0 {
            send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_ACK, &mut send_ctr, &next_recv_seq.to_be_bytes());
        }

        let now = Instant::now();
        if now.duration_since(last_rx) > Duration::from_millis(UDP_IDLE_TIMEOUT_MS) { break; }
        let (due_rtx, next_wait_ms, stalled) = send_state.collect_due_retransmits(now, UDP_STALL_UNACKED_TIMEOUT_MS, UDP_POLL_MAX_SLICE_MS as u64);
        if stalled { send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_CLOSE, &mut send_ctr, &[]); break; }
        for body in due_rtx {
            send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_DATA, &mut send_ctr, &body);
            active = true;
        }
        if now.duration_since(last_ka) >= Duration::from_millis(UDP_KEEPALIVE_MS) {
            last_ka = now;
            let probe = UDP_KEEPALIVE_PROBE_BIT | (now.duration_since(bridge_started).as_millis() as u64);
            send_sealed(&sock, peer, &cipher, &sid, UDP_PKT_KEEPALIVE, &mut send_ctr, &probe.to_be_bytes());
        }
        if !active {
            wait_bridge_ready(&sock, &tcp, send_state.available_window() > 0, !tcp_tx_buf.is_empty(), next_wait_ms.min(UDP_POLL_MAX_SLICE_MS as u64) as i32);
        }
    }
    let _ = tcp.shutdown(Shutdown::Both);
}

#[tauri::command]
pub async fn open_p2p_udp_tunnel(req: OpenP2pUdpTunnelRequest) -> Result<DirectTunnelInfo, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || { let _ = tx.send(open_p2p_udp_tunnel_blocking(req)); });
    rx.await.map_err(|_| "udp tunnel worker aborted".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;

    #[test]
    fn loopback_udp_punch_and_local_tcp_bridge_roundtrip_plus_tamper_replay_reject() {
        let offer_key = [0x42u8; 32];
        let token = "tok-rust-loopback";
        let (udp_key, sid) = derive_udp_keys(&offer_key, token);
        let cipher = Aes256Gcm::new_from_slice(&udp_key).unwrap();
        let mut rw = ReplayWindow::new();
        let mut pkt = seal_udp_frame(&cipher, &sid, UDP_PKT_PUNCH, UDP_DIR_VIEWER_TO_HOST, 1, b"abc").unwrap();
        pkt[UDP_HEADER_BYTES] ^= 0xFF;
        assert!(open_udp_frame(&cipher, &sid, UDP_DIR_VIEWER_TO_HOST, &pkt, &mut rw).is_none());
        let good = seal_udp_frame(&cipher, &sid, UDP_PKT_PUNCH, UDP_DIR_VIEWER_TO_HOST, 1, b"abc").unwrap();
        assert!(open_udp_frame(&cipher, &sid, UDP_DIR_VIEWER_TO_HOST, &good, &mut rw).is_some());
        assert!(open_udp_frame(&cipher, &sid, UDP_DIR_VIEWER_TO_HOST, &good, &mut rw).is_none());

        let host_sock = UdpSocket::bind(("127.0.0.1", 0)).unwrap();
        let host_port = host_sock.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let hc = Aes256Gcm::new_from_slice(&udp_key).unwrap();
            let (mut rep, mut ctr, mut buf) = (ReplayWindow::new(), 1u64, [0u8; 1400]);
            let _ = host_sock.set_read_timeout(Some(Duration::from_secs(3)));
            while let Ok((n, from)) = host_sock.recv_from(&mut buf) {
                let Some((pt, pl)) = open_udp_frame(&hc, &sid, UDP_DIR_VIEWER_TO_HOST, &buf[..n], &mut rep) else { continue };
                if pt == UDP_PKT_PUNCH {
                    let ack = seal_udp_frame(&hc, &sid, UDP_PKT_PUNCH_ACK, UDP_DIR_HOST_TO_VIEWER, ctr, &pl).unwrap();
                    ctr += 1; let _ = host_sock.send_to(&ack, from);
                } else if pt == UDP_PKT_DATA && pl.len() >= 8 {
                    let data = seal_udp_frame(&hc, &sid, UDP_PKT_DATA, UDP_DIR_HOST_TO_VIEWER, ctr, &pl).unwrap();
                    let _ = host_sock.send_to(&data, from); break;
                }
            }
        });
        let info = open_p2p_udp_tunnel_blocking(OpenP2pUdpTunnelRequest {
            probe_id: None, host_endpoints: vec![UdpEndpointDto { host: "127.0.0.1".into(), port: host_port }],
            session_token: token.into(), key_base64: "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI=".into(),
            nonce: "0123456789abcdef".into(), expected_host_id: None,
        }).unwrap();
        assert_eq!(info.endpoint_kind.as_deref(), Some("native-udp-p2p"));
        let mut cli = TcpStream::connect(("127.0.0.1", info.local_port)).unwrap();
        cli.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        cli.write_all(b"ping-udp").unwrap();
        let mut got = [0u8; 8]; cli.read_exact(&mut got).unwrap();
        assert_eq!(&got, b"ping-udp");
    }

    #[test]
    fn accept_timeout_exits_thread_sends_close_and_releases_listener_fd() {
        let (udp_key, sid) = derive_udp_keys(&[0x55u8; 32], "tok-accept-timeout");
        let cipher = Aes256Gcm::new_from_slice(&udp_key).unwrap();
        let peer_sock = UdpSocket::bind(("127.0.0.1", 0)).unwrap();
        let peer_addr = peer_sock.local_addr().unwrap();
        let _ = peer_sock.set_read_timeout(Some(Duration::from_secs(2)));
        let local_udp = UdpSocket::bind(("127.0.0.1", 0)).unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let started = Instant::now();
        let handle = std::thread::spawn(move || {
            run_udp_tcp_bridge_with_timeout(listener, local_udp, peer_addr, cipher, sid, 1, ReplayWindow::new(), Duration::from_millis(120));
        });
        handle.join().expect("bridge thread must exit cleanly on accept timeout");
        assert!(started.elapsed() < Duration::from_secs(2));
        let mut buf = [0u8; 256];
        let (n, _) = peer_sock.recv_from(&mut buf).expect("peer must receive UDP_PKT_CLOSE on accept timeout");
        let mut rw = ReplayWindow::new();
        let verify_c = Aes256Gcm::new_from_slice(&udp_key).unwrap();
        assert_eq!(open_udp_frame(&verify_c, &sid, UDP_DIR_VIEWER_TO_HOST, &buf[..n], &mut rw).map(|x| x.0), Some(UDP_PKT_CLOSE));
        let rebind_deadline = Instant::now() + Duration::from_millis(500);
        let mut rebound = false;
        while Instant::now() < rebind_deadline {
            if TcpListener::bind(("127.0.0.1", port)).is_ok() { rebound = true; break; }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(rebound, "listener FD on port {port} must be released after accept timeout");
    }

    #[test]
    fn modular_u32_sequence_comparison_handles_wraparound_without_deadlock() {
        assert!(seq_lt(u32::MAX, 0));
        assert!(seq_lt(u32::MAX - 5, 2));
        assert!(!seq_lt(0, u32::MAX));
        assert_eq!(seq_diff(0, u32::MAX), 1);
        assert_eq!(seq_diff(2, u32::MAX - 1), 4);
    }

    #[test]
    fn loopback_only_targets_bypass_physical_nic_binding_for_linux_compatibility() {
        let lo = vec![SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 40001))];
        let mixed = vec![
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 40001)),
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::new(198, 51, 100, 10), 40001)),
        ];
        assert!(targets_are_loopback_only(&lo));
        assert!(!targets_are_loopback_only(&mixed));
        assert!(!targets_are_loopback_only(&[]));
    }

    #[test]
    fn bulk_256kb_transfer_with_simulated_packet_drop_completes_quickly_and_bit_identically() {
        let offer_key = [0x33u8; 32];
        let token = "tok-256kb-loss";
        let (udp_key, sid) = derive_udp_keys(&offer_key, token);
        let host_sock = UdpSocket::bind(("127.0.0.1", 0)).unwrap();
        let host_port = host_sock.local_addr().unwrap().port();
        let expected: Vec<u8> = (0..(256 * 1024usize)).map(|i| ((i * 31 + 17) & 0xFF) as u8).collect();
        let expected_clone = expected.clone();
        let host_handle = std::thread::spawn(move || {
            let hc = Aes256Gcm::new_from_slice(&udp_key).unwrap();
            let (mut rep, mut ctr, mut buf) = (ReplayWindow::new(), 1u64, [0u8; 1400]);
            let _ = host_sock.set_read_timeout(Some(Duration::from_millis(50)));
            let (mut viewer, mut next_recv, mut reorder, mut got, mut dropped_once) =
                (None, 0u32, BTreeMap::<u32, Vec<u8>>::new(), Vec::with_capacity(expected_clone.len()), false);
            let deadline = Instant::now() + Duration::from_secs(6);
            while Instant::now() < deadline && got.len() < expected_clone.len() {
                if let Ok((n, from)) = host_sock.recv_from(&mut buf) {
                    let Some((pt, pl)) = open_udp_frame(&hc, &sid, UDP_DIR_VIEWER_TO_HOST, &buf[..n], &mut rep) else { continue };
                    viewer = Some(from);
                    if pt == UDP_PKT_PUNCH {
                        let ack = seal_udp_frame(&hc, &sid, UDP_PKT_PUNCH_ACK, UDP_DIR_HOST_TO_VIEWER, ctr, &pl).unwrap();
                        ctr += 1; let _ = host_sock.send_to(&ack, from);
                    } else if pt == UDP_PKT_DATA && pl.len() >= 8 {
                        let seq = u32::from_be_bytes(pl[0..4].try_into().unwrap());
                        if seq == 12 && !dropped_once { dropped_once = true; continue; }
                        if seq_diff(seq, next_recv) >= 0 { reorder.entry(seq).or_insert_with(|| pl[8..].to_vec()); }
                        while let Some(c) = reorder.remove(&next_recv) { next_recv = next_recv.wrapping_add(1); got.extend_from_slice(&c); }
                        let ack = seal_udp_frame(&hc, &sid, UDP_PKT_ACK, UDP_DIR_HOST_TO_VIEWER, ctr, &next_recv.to_be_bytes()).unwrap();
                        ctr += 1; let _ = host_sock.send_to(&ack, from);
                    }
                }
            }
            if let Some(v) = viewer {
                let close = seal_udp_frame(&hc, &sid, UDP_PKT_CLOSE, UDP_DIR_HOST_TO_VIEWER, ctr, &[]).unwrap();
                let _ = host_sock.send_to(&close, v);
            }
            assert_eq!(got, expected_clone);
        });
        let started = Instant::now();
        let info = open_p2p_udp_tunnel_blocking(OpenP2pUdpTunnelRequest {
            probe_id: None, host_endpoints: vec![UdpEndpointDto { host: "127.0.0.1".into(), port: host_port }],
            session_token: token.into(), key_base64: "MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM=".into(),
            nonce: "fedcba9876543210".into(), expected_host_id: None,
        }).unwrap();
        let mut cli = TcpStream::connect(("127.0.0.1", info.local_port)).unwrap();
        cli.set_write_timeout(Some(Duration::from_secs(4))).unwrap();
        cli.write_all(&expected).unwrap();
        host_handle.join().expect("host receiver must succeed with bit-identical 256 KiB");
        assert!(started.elapsed() < Duration::from_secs(3), "256 KiB drop recovery took {:?}", started.elapsed());
    }
}
