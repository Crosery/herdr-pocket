//! Native Encrypted 10-Wave Symmetric-NAT UDP Hole Puncher & Reliable Local TCP/WS Bridge.
//!
//! Wire-compatible with `apps/hostd/src/udpDirect.ts` (AES-256-GCM suite 2, 24-byte AAD header,
//! directional nonces, 64-packet sliding replay window, authenticated `prflx` latching).

use crate::direct_net::{
    bind_physical_udp_socket, is_fake_ip_v4, is_rfc1918_v4, prepared_udp_sockets,
    select_physical_ipv4_interface, DirectTunnelInfo, UdpEndpointDto,
};
use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpListener, UdpSocket};
use std::time::{Duration, Instant};

const PUNCH_WAVES: usize = 10;
const PUNCH_WAVE_INTERVAL_MS: u64 = 120;
const PUNCH_TOTAL_TIMEOUT_MS: u64 = 3_500;
const UDP_PUNCH_RECV_SLICE_MS: u64 = 30;
const UDP_KEEPALIVE_MS: u64 = 10_000;
const UDP_IDLE_TIMEOUT_MS: u64 = 35_000;
const UDP_RETRANSMIT_MS: u64 = 120;
const UDP_MAX_PACKET_BYTES: usize = 1_200;
const UDP_MAX_CHUNK_BYTES: usize = 1_024;
const UDP_MAX_INFLIGHT_CHUNKS: usize = 32;
const UDP_MAX_REORDER_CHUNKS: u32 = 64;
const UDP_BRIDGE_IDLE_SLEEP_MS: u64 = 4;
const UDP_BRIDGE_ACCEPT_TIMEOUT_MS: u64 = 10_000;
const UDP_BRIDGE_ACCEPT_POLL_MS: u64 = 15;
const UDP_SYMMETRIC_SPRAY_RADIUS: u16 = 4;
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
        acc = (acc << 6) | u32::from(v); bits += 6;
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

pub(crate) fn seq_lt(a: u32, b: u32) -> bool { (a.wrapping_sub(b) as i32) < 0 }
pub(crate) fn seq_diff(a: u32, b: u32) -> i32 { a.wrapping_sub(b) as i32 }

pub(crate) struct ReplayWindow { highest: u64, bitmap: u64 }
impl ReplayWindow {
    pub(crate) fn new() -> Self { Self { highest: 0, bitmap: 0 } }
    pub(crate) fn check(&self, c: u64) -> bool { c > 0 && (c > self.highest || ((self.highest - c) < 64 && ((self.bitmap >> (self.highest - c)) & 1) == 0)) }
    pub(crate) fn accept(&mut self, c: u64) {
        if c == 0 { return; }
        if c > self.highest {
            let s = c - self.highest;
            self.bitmap = if s >= 64 { 1 } else { (self.bitmap << s) | 1 };
            self.highest = c;
        } else if self.highest - c < 64 { self.bitmap |= 1u64 << (self.highest - c); }
    }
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

    let (mut send_ctr, mut replay) = (1u64, ReplayWindow::new());
    let _ = sock.set_read_timeout(Some(Duration::from_millis(UDP_PUNCH_RECV_SLICE_MS)));
    let (deadline, mut latched, mut buf) = (Instant::now() + Duration::from_millis(PUNCH_TOTAL_TIMEOUT_MS), None, [0u8; UDP_MAX_PACKET_BYTES + 64]);
    for _ in 0..PUNCH_WAVES {
        if Instant::now() >= deadline { break; }
        for target in &targets {
            if let Some(pkt) = seal_udp_frame(&cipher, &sid, UDP_PKT_PUNCH, UDP_DIR_VIEWER_TO_HOST, send_ctr, req.nonce.as_bytes()) {
                send_ctr += 1; let _ = sock.send_to(&pkt, target);
            }
        }
        let wave_until = (Instant::now() + Duration::from_millis(PUNCH_WAVE_INTERVAL_MS)).min(deadline);
        while Instant::now() < wave_until {
            if let Ok((n, from)) = sock.recv_from(&mut buf) {
                if let Some((ptype, payload)) = open_udp_frame(&cipher, &sid, UDP_DIR_HOST_TO_VIEWER, &buf[..n], &mut replay) {
                    if ptype == UDP_PKT_PUNCH {
                        if let Some(ack) = seal_udp_frame(&cipher, &sid, UDP_PKT_PUNCH_ACK, UDP_DIR_VIEWER_TO_HOST, send_ctr, &payload) {
                            send_ctr += 1; let _ = sock.send_to(&ack, from);
                        }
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

fn run_udp_tcp_bridge_with_timeout(listener: TcpListener, sock: UdpSocket, peer: SocketAddr, cipher: Aes256Gcm, sid: [u8; 8], mut send_ctr: u64, mut replay: ReplayWindow, accept_timeout: Duration) {
    let _ = listener.set_nonblocking(true);
    let _ = sock.set_nonblocking(true);
    let accept_deadline = Instant::now() + accept_timeout;
    let mut ubuf = [0u8; UDP_MAX_PACKET_BYTES + 64];
    let mut tcp = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                while let Ok((n, _)) = sock.recv_from(&mut ubuf) {
                    if let Some((UDP_PKT_CLOSE, _)) = open_udp_frame(&cipher, &sid, UDP_DIR_HOST_TO_VIEWER, &ubuf[..n], &mut replay) {
                        drop(listener); return;
                    }
                }
                if Instant::now() >= accept_deadline {
                    if let Some(pkt) = seal_udp_frame(&cipher, &sid, UDP_PKT_CLOSE, UDP_DIR_VIEWER_TO_HOST, send_ctr, &[]) { let _ = sock.send_to(&pkt, peer); }
                    drop(listener); return;
                }
                std::thread::sleep(Duration::from_millis(UDP_BRIDGE_ACCEPT_POLL_MS));
            }
            Err(_) => { drop(listener); return; }
        }
    };
    drop(listener); // Release listening FD immediately once the single local WS bridge connects.
    let _ = tcp.set_nodelay(true); let _ = tcp.set_nonblocking(true);
    let (mut next_send_seq, mut next_recv_seq) = (0u32, 0u32);
    let (mut inflight, mut reorder): (BTreeMap<u32, (Vec<u8>, Instant)>, BTreeMap<u32, Vec<u8>>) = (BTreeMap::new(), BTreeMap::new());
    let (mut last_rx, mut last_ka) = (Instant::now(), Instant::now());
    let mut tbuf = [0u8; UDP_MAX_CHUNK_BYTES];
    loop {
        let mut active = false;
        if inflight.len() < UDP_MAX_INFLIGHT_CHUNKS {
            match tcp.read(&mut tbuf) {
                Ok(0) => {
                    if let Some(pkt) = seal_udp_frame(&cipher, &sid, UDP_PKT_CLOSE, UDP_DIR_VIEWER_TO_HOST, send_ctr, &[]) { let _ = sock.send_to(&pkt, peer); }
                    break;
                }
                Ok(n) => {
                    active = true;
                    let mut body = Vec::with_capacity(8 + n);
                    body.extend_from_slice(&next_send_seq.to_be_bytes()); body.extend_from_slice(&next_recv_seq.to_be_bytes()); body.extend_from_slice(&tbuf[..n]);
                    if let Some(pkt) = seal_udp_frame(&cipher, &sid, UDP_PKT_DATA, UDP_DIR_VIEWER_TO_HOST, send_ctr, &body) { send_ctr += 1; let _ = sock.send_to(&pkt, peer); }
                    inflight.insert(next_send_seq, (body, Instant::now()));
                    next_send_seq = next_send_seq.wrapping_add(1);
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => {}
                Err(_) => break,
            }
        }
        while let Ok((n, _)) = sock.recv_from(&mut ubuf) {
            let Some((ptype, payload)) = open_udp_frame(&cipher, &sid, UDP_DIR_HOST_TO_VIEWER, &ubuf[..n], &mut replay) else { continue };
            active = true; last_rx = Instant::now();
            match ptype {
                UDP_PKT_CLOSE => { let _ = tcp.shutdown(Shutdown::Both); return; }
                UDP_PKT_ACK if payload.len() >= 4 => { let ack = u32::from_be_bytes(payload[0..4].try_into().unwrap()); inflight.retain(|&s, _| !seq_lt(s, ack)); }
                UDP_PKT_DATA if payload.len() >= 8 => {
                    let (seq, ack) = (u32::from_be_bytes(payload[0..4].try_into().unwrap()), u32::from_be_bytes(payload[4..8].try_into().unwrap()));
                    inflight.retain(|&s, _| !seq_lt(s, ack));
                    let delta = seq_diff(seq, next_recv_seq);
                    if delta >= 0 && (delta as u32) < UDP_MAX_REORDER_CHUNKS { reorder.entry(seq).or_insert_with(|| payload[8..].to_vec()); }
                    while let Some(chunk) = reorder.remove(&next_recv_seq) {
                        next_recv_seq = next_recv_seq.wrapping_add(1);
                        let _ = tcp.set_nonblocking(false);
                        if tcp.write_all(&chunk).is_err() { return; }
                        let _ = tcp.set_nonblocking(true);
                    }
                    if let Some(pkt) = seal_udp_frame(&cipher, &sid, UDP_PKT_ACK, UDP_DIR_VIEWER_TO_HOST, send_ctr, &next_recv_seq.to_be_bytes()) { send_ctr += 1; let _ = sock.send_to(&pkt, peer); }
                }
                _ => {}
            }
        }
        let now = Instant::now();
        if now.duration_since(last_rx) > Duration::from_millis(UDP_IDLE_TIMEOUT_MS) { break; }
        for (body, sent_at) in inflight.values_mut() {
            if now.duration_since(*sent_at) >= Duration::from_millis(UDP_RETRANSMIT_MS) {
                *sent_at = now;
                if let Some(pkt) = seal_udp_frame(&cipher, &sid, UDP_PKT_DATA, UDP_DIR_VIEWER_TO_HOST, send_ctr, body) { send_ctr += 1; let _ = sock.send_to(&pkt, peer); }
            }
        }
        if now.duration_since(last_ka) >= Duration::from_millis(UDP_KEEPALIVE_MS) {
            last_ka = now;
            if let Some(pkt) = seal_udp_frame(&cipher, &sid, UDP_PKT_KEEPALIVE, UDP_DIR_VIEWER_TO_HOST, send_ctr, &0u64.to_be_bytes()) { send_ctr += 1; let _ = sock.send_to(&pkt, peer); }
        }
        if !active { std::thread::sleep(Duration::from_millis(UDP_BRIDGE_IDLE_SLEEP_MS)); }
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
        // Listener FD must be released (short bounded wait handles transient sibling fork()->exec() in parallel cargo test).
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
}
