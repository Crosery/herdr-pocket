//! Native Anti-TUN Physical-NIC Discovery, Kernel Socket Binding, Direct DNS & TCP Tunnel.
//!
//! Uses only already-installed crates (`libc`/`windows-sys`, `serde`, `tokio`).
//! - Dynamic physical-NIC discovery excluding link-local 169.254.0.0/16, Fake-IP 198.18.0.0/15,
//!   loopback, virtual bridges, and TUN/VPN adapters (never hardcodes `en0`).
//! - Kernel physical-NIC binding (`IP_BOUND_IF` on macOS, `SO_BINDTODEVICE` on Linux,
//!   `IP_UNICAST_IF` on Windows) so external TCP/UDP traffic physically bypasses proxy TUNs.
//! - Direct RFC 1035 UDP DNS A-record bypass (223.5.5.5 / 119.29.29.29) & RFC 5389 STUN probe.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, SocketAddrV4, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub use crate::direct_udp::{open_p2p_udp_tunnel, open_p2p_udp_tunnel_blocking, OpenP2pUdpTunnelRequest};
use crate::direct_net_mesh::{enumerate_cgnat_vpn_nics, is_vpn_mesh_target, select_cgnat_vpn_nic_for_target, TCP_TUNNEL_RACE_WITH_VPN_MS, TCP_VPN_PROBE_TIMEOUT_MS};

const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
const STUN_BINDING_REQ: u16 = 0x0001;
const STUN_BINDING_OK: u16 = 0x0101;
const STUN_ATTR_XOR_MAPPED: u16 = 0x0020;
const STUN_DEFAULT_PORT: u16 = 3_478;
const STUN_PROBE_TIMEOUT_MS: u64 = 900;
const STUN_RECV_SLICE_TIMEOUT_MS: u64 = 120;
const DNS_BYPASS_TIMEOUT_MS: u64 = 900;
const TCP_PROBE_TIMEOUT_MS: u64 = 1_800;
const TCP_PREWARM_CONNECT_TIMEOUT_MS: u64 = 1_500;
const TCP_TUNNEL_RECONNECT_TIMEOUT_MS: u64 = 2_500;
const TCP_IO_TIMEOUT_MS: u64 = 1_200;
const TCP_TUNNEL_RACE_MS: u64 = 3_200;
const HAPPY_EYEBALLS_FIRST_BATCH: usize = 4;
const HEDGED_DIAL_STAGGER_MS: u64 = 50;
const PREPARED_UDP_TTL_SECS: u64 = 30;
const PREPARED_UDP_MAX_ENTRIES: usize = 16;
const DEFAULT_DNS_RESOLVERS: [(Ipv4Addr, u16); 2] = [(Ipv4Addr::new(223, 5, 5, 5), 53), (Ipv4Addr::new(119, 29, 29, 29), 53)];
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhysicalNic { pub name: String, pub ipv4: Ipv4Addr, pub if_index: u32 }
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectEndpointInput { pub host: String, pub port: u16, #[serde(default)] pub kind: Option<String> }
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UdpEndpointDto { pub host: String, pub port: u16 }
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectTunnelInfo {
    pub local_port: u16, pub remote_addr: String,
    #[serde(skip_serializing_if = "Option::is_none")] pub remote_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")] pub endpoint_kind: Option<String>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UdpProbeInfo {
    pub probe_id: String, pub local_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")] pub interface_name: Option<String>,
    pub public_endpoints: Vec<UdpEndpointDto>,
}

pub(crate) fn next_counter() -> u64 {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    SEQ.fetch_add(1, Ordering::Relaxed)
}

pub fn is_fake_ip_v4(ip: Ipv4Addr) -> bool { let o = ip.octets(); o[0] == 198 && (o[1] == 18 || o[1] == 19) }
pub fn is_rfc1918_v4(ip: Ipv4Addr) -> bool { let o = ip.octets(); o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168) }
pub fn is_cgnat_v4(ip: Ipv4Addr) -> bool { let o = ip.octets(); o[0] == 100 && (64..=127).contains(&o[1]) }
pub fn is_routable_physical_v4(ip: Ipv4Addr) -> bool { !ip.is_unspecified() && !ip.is_loopback() && !ip.is_link_local() && !ip.is_multicast() && !is_fake_ip_v4(ip) && !is_cgnat_v4(ip) && ip.octets()[0] < 224 }
pub fn is_ipv6_link_local(ip: Ipv6Addr) -> bool { (ip.segments()[0] & 0xffc0) == 0xfe80 }
pub fn is_ipv6_ula(ip: Ipv6Addr) -> bool { (ip.segments()[0] & 0xfe00) == 0xfc00 }
pub fn is_global_unicast_v6(ip: Ipv6Addr) -> bool { (ip.segments()[0] & 0xe000) == 0x2000 }
pub fn is_allowed_direct_v6(ip: Ipv6Addr) -> bool {
    if ip.is_unspecified() || ip.is_multicast() || is_ipv6_link_local(ip) || is_ipv6_ula(ip) { return false; }
    if ip.to_ipv4_mapped().is_some() { return false; }
    ip.is_loopback() || is_global_unicast_v6(ip)
}
pub fn is_allowed_direct_v6_for_kind(ip: Ipv6Addr, kind: Option<&str>) -> bool {
    if is_allowed_direct_v6(ip) { return true; }
    kind == Some("vpn") && !ip.is_unspecified() && !ip.is_multicast() && !is_ipv6_link_local(ip) && ip.to_ipv4_mapped().is_none() && is_ipv6_ula(ip)
}

pub fn is_excluded_iface_name(name: &str) -> bool {
    let l = name.trim().to_ascii_lowercase();
    if l.is_empty() || (l.starts_with("ap") && l.len() > 2 && l[2..].chars().all(|c| c.is_ascii_digit())) { return true; }
    const EXCL: &[&str] = &[
        "lo", "utun", "tun", "tap", "bridge", "vmenet", "vmnet", "vboxnet", "docker", "br-", "virbr",
        "cni", "flannel", "podman", "kube", "awdl", "llw", "anpi", "veth", "wt", "nb", "netbird",
        "tailscale", "wg", "zt", "ppp", "ipsec", "wsl", "vethernet", "loopback",
    ];
    EXCL.iter().any(|p| l.starts_with(p))
}

pub fn is_physical_nic_name(name: &str) -> bool {
    if is_excluded_iface_name(name) { return false; }
    let l = name.trim().to_ascii_lowercase();
    ["en", "eth", "wlan", "wlp", "wlo", "wi-fi", "wifi", "ethernet"].iter().any(|p| l.starts_with(p))
}

pub fn filter_and_rank_physical_nics(entries: &[(String, Ipv4Addr, u32)], default_if: Option<&str>) -> Vec<PhysicalNic> {
    let pref = default_if.map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
    let mut out: Vec<PhysicalNic> = entries.iter()
        .filter(|(n, ip, _)| is_physical_nic_name(n) && is_routable_physical_v4(*ip))
        .map(|(n, ip, idx)| PhysicalNic { name: n.clone(), ipv4: *ip, if_index: *idx })
        .collect();
    out.sort_by(|a, b| {
        let a_def = !pref.is_empty() && a.name.to_ascii_lowercase() == pref;
        let b_def = !pref.is_empty() && b.name.to_ascii_lowercase() == pref;
        b_def.cmp(&a_def).then_with(|| is_rfc1918_v4(b.ipv4).cmp(&is_rfc1918_v4(a.ipv4))).then_with(|| a.name.cmp(&b.name))
    });
    let mut seen = Vec::new();
    out.retain(|n| if seen.contains(&n.ipv4) { false } else { seen.push(n.ipv4); true });
    out
}

fn detect_default_route_iface() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("/sbin/route").args(["-n", "get", "default"]).output().ok()?;
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            if let Some(rest) = line.trim().strip_prefix("interface:") {
                if is_physical_nic_name(rest.trim()) { return Some(rest.trim().to_string()); }
            }
        }
        None
    }
    #[cfg(target_os = "linux")]
    {
        let raw = std::fs::read_to_string("/proc/net/route").ok()?;
        for line in raw.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() >= 2 && cols[1] == "00000000" && is_physical_nic_name(cols[0]) { return Some(cols[0].to_string()); }
        }
        None
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    { None }
}

pub fn enumerate_physical_nics() -> (Vec<PhysicalNic>, bool) {
    let (mut raw, mut has_tun): (Vec<(String, Ipv4Addr, u32)>, bool) = (Vec::new(), false);
    #[cfg(unix)]
    unsafe {
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifap) == 0 && !ifap.is_null() {
            let mut cur = ifap;
            while !cur.is_null() {
                let ifa = &*cur;
                if !ifa.ifa_name.is_null() {
                    let name = std::ffi::CStr::from_ptr(ifa.ifa_name).to_string_lossy().into_owned();
                    let lower = name.to_ascii_lowercase();
                    if lower.starts_with("utun") || lower.starts_with("tun") { has_tun = true; }
                    if !ifa.ifa_addr.is_null() && (*ifa.ifa_addr).sa_family as i32 == libc::AF_INET {
                        let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                        let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                        if is_fake_ip_v4(ip) { has_tun = true; }
                        raw.push((name, ip, libc::if_nametoindex(ifa.ifa_name)));
                    }
                }
                cur = ifa.ifa_next;
            }
            libc::freeifaddrs(ifap);
        }
    }
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::NetworkManagement::IpHelper::{GetAdaptersAddresses, IP_ADAPTER_ADDRESSES_LH};
        use windows_sys::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};
        let (mut sz, mut buf) = (32_768u32, vec![0u8; 32_768]);
        if GetAdaptersAddresses(AF_INET as u32, 0, std::ptr::null(), buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH, &mut sz) == 0 {
            let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
            while !cur.is_null() {
                let a = &*cur;
                let mut name = String::new();
                if !a.FriendlyName.is_null() {
                    let mut len = 0usize;
                    while *a.FriendlyName.add(len) != 0 { len += 1; }
                    name = String::from_utf16_lossy(std::slice::from_raw_parts(a.FriendlyName, len));
                }
                if name.to_ascii_lowercase().contains("tun") { has_tun = true; }
                let idx = a.Anonymous1.Anonymous.IfIndex;
                let mut ua = a.FirstUnicastAddress;
                while !ua.is_null() {
                    let sa = (*ua).Address.lpSockaddr;
                    if !sa.is_null() && (*sa).sa_family == AF_INET {
                        let ip = Ipv4Addr::from(u32::from_be((*(sa as *const SOCKADDR_IN)).sin_addr.S_un.S_addr));
                        if is_fake_ip_v4(ip) { has_tun = true; }
                        raw.push((name.clone(), ip, idx));
                    }
                    ua = (*ua).Next;
                }
                cur = a.Next;
            }
        }
    }
    (filter_and_rank_physical_nics(&raw, detect_default_route_iface().as_deref()), has_tun)
}

pub fn select_physical_ipv4_interface() -> Option<PhysicalNic> { enumerate_physical_nics().0.into_iter().next() }

#[cfg(unix)]
fn apply_physical_if_sockopt(fd: libc::c_int, nic: &PhysicalNic) {
    #[cfg(target_os = "macos")]
    unsafe {
        if nic.if_index > 0 {
            let idx = nic.if_index;
            let _ = libc::setsockopt(fd, libc::IPPROTO_IP, libc::IP_BOUND_IF, &idx as *const _ as *const libc::c_void, std::mem::size_of::<u32>() as libc::socklen_t);
        }
    }
    #[cfg(target_os = "linux")]
    unsafe {
        if let Ok(c) = std::ffi::CString::new(nic.name.as_str()) {
            let _ = libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_BINDTODEVICE, c.as_ptr() as *const libc::c_void, c.as_bytes_with_nul().len() as libc::socklen_t);
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    { let _ = (fd, nic); }
}

pub fn bind_physical_udp_socket(nic: Option<&PhysicalNic>) -> Result<UdpSocket, String> {
    let sock = UdpSocket::bind(SocketAddrV4::new(nic.map(|n| n.ipv4).unwrap_or(Ipv4Addr::UNSPECIFIED), 0))
        .or_else(|_| UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)))
        .map_err(|e| format!("udp bind failed: {e}"))?;
    if let Some(n) = nic {
        #[cfg(unix)]
        { use std::os::unix::io::AsRawFd; apply_physical_if_sockopt(sock.as_raw_fd(), n); }
        #[cfg(windows)]
        unsafe {
            use std::os::windows::io::AsRawSocket;
            use windows_sys::Win32::Networking::WinSock::{setsockopt, IPPROTO_IP, IP_UNICAST_IF, SOCKET};
            if n.if_index > 0 {
                let idx_be = n.if_index.to_be();
                let _ = setsockopt(sock.as_raw_socket() as SOCKET, IPPROTO_IP, IP_UNICAST_IF, &idx_be as *const _ as *const u8, std::mem::size_of::<u32>() as i32);
            }
        }
    }
    Ok(sock)
}

#[cfg(unix)]
fn apply_physical_if_sockopt_v6(fd: libc::c_int, nic: &PhysicalNic) {
    #[cfg(target_os = "macos")]
    unsafe {
        if nic.if_index > 0 {
            let idx = nic.if_index;
            let _ = libc::setsockopt(fd, libc::IPPROTO_IPV6, libc::IPV6_BOUND_IF, &idx as *const _ as *const libc::c_void, std::mem::size_of::<u32>() as libc::socklen_t);
        }
    }
    #[cfg(target_os = "linux")]
    unsafe {
        if let Ok(c) = std::ffi::CString::new(nic.name.as_str()) {
            let _ = libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_BINDTODEVICE, c.as_ptr() as *const libc::c_void, c.as_bytes_with_nul().len() as libc::socklen_t);
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    { let _ = (fd, nic); }
}

fn connect_tcp_with_nic(sa: &SocketAddr, timeout: Duration, nic: Option<&PhysicalNic>) -> Result<TcpStream, String> {
    #[cfg(unix)]
    if let (SocketAddr::V6(v6), Some(n)) = (sa, nic) {
        use std::os::unix::io::FromRawFd;
        unsafe {
            let fd = libc::socket(libc::AF_INET6, libc::SOCK_STREAM, 0);
            if fd < 0 { return Err("socket(AF_INET6) failed".into()); }
            apply_physical_if_sockopt_v6(fd, n);
            let flags = libc::fcntl(fd, libc::F_GETFL, 0);
            if flags >= 0 { let _ = libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK); }
            let mut addr: libc::sockaddr_in6 = std::mem::zeroed();
            addr.sin6_family = libc::AF_INET6 as libc::sa_family_t;
            addr.sin6_port = v6.port().to_be();
            addr.sin6_addr = libc::in6_addr { s6_addr: v6.ip().octets() };
            let rc = libc::connect(fd, &addr as *const _ as *const libc::sockaddr, std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t);
            let mut ok = rc == 0;
            if !ok && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINPROGRESS) {
                let mut pfd = libc::pollfd { fd, events: libc::POLLOUT, revents: 0 };
                if libc::poll(&mut pfd, 1, timeout.as_millis().min(i32::MAX as u128) as i32) > 0 {
                    let (mut so_err, mut slen): (libc::c_int, libc::socklen_t) = (0, std::mem::size_of::<libc::c_int>() as libc::socklen_t);
                    if libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_ERROR, &mut so_err as *mut _ as *mut libc::c_void, &mut slen) == 0 && so_err == 0 { ok = true; }
                }
            }
            if !ok { libc::close(fd); return Err(format!("{sa}: physical NIC IPv6 connect timed out")); }
            if flags >= 0 { let _ = libc::fcntl(fd, libc::F_SETFL, flags); }
            let s = TcpStream::from_raw_fd(fd); let _ = s.set_nodelay(true); return Ok(s);
        }
    }
    #[cfg(unix)]
    if let (SocketAddr::V4(v4), Some(n)) = (sa, nic) {
        use std::os::unix::io::FromRawFd;
        unsafe {
            let fd = libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0);
            if fd < 0 { return Err("socket() failed".into()); }
            apply_physical_if_sockopt(fd, n);
            let flags = libc::fcntl(fd, libc::F_GETFL, 0);
            if flags >= 0 { let _ = libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK); }
            let mut addr: libc::sockaddr_in = std::mem::zeroed();
            addr.sin_family = libc::AF_INET as libc::sa_family_t;
            addr.sin_port = v4.port().to_be();
            addr.sin_addr = libc::in_addr { s_addr: u32::from(*v4.ip()).to_be() };
            let rc = libc::connect(fd, &addr as *const _ as *const libc::sockaddr, std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t);
            let mut ok = rc == 0;
            if !ok && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINPROGRESS) {
                let mut pfd = libc::pollfd { fd, events: libc::POLLOUT, revents: 0 };
                if libc::poll(&mut pfd, 1, timeout.as_millis().min(i32::MAX as u128) as i32) > 0 {
                    let (mut so_err, mut slen): (libc::c_int, libc::socklen_t) = (0, std::mem::size_of::<libc::c_int>() as libc::socklen_t);
                    if libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_ERROR, &mut so_err as *mut _ as *mut libc::c_void, &mut slen) == 0 && so_err == 0 { ok = true; }
                }
            }
            if !ok { libc::close(fd); return Err(format!("{sa}: physical NIC connect timed out")); }
            if flags >= 0 { let _ = libc::fcntl(fd, libc::F_SETFL, flags); }
            let s = TcpStream::from_raw_fd(fd); let _ = s.set_nodelay(true); return Ok(s);
        }
    }
    #[cfg(windows)]
    if let (SocketAddr::V4(v4), Some(n)) = (sa, nic) {
        if n.if_index > 0 {
            use std::os::windows::io::FromRawSocket;
            use windows_sys::Win32::Networking::WinSock::{
                closesocket, connect, getsockopt, ioctlsocket, select, setsockopt, socket, AF_INET,
                FD_SET, FIONBIO, INVALID_SOCKET, IPPROTO_IP, IP_UNICAST_IF, SOCKADDR, SOCKADDR_IN,
                SOCK_STREAM, SOL_SOCKET, SO_ERROR, TIMEVAL, WSAEWOULDBLOCK, WSAGetLastError,
            };
            unsafe {
                let s = socket(AF_INET as i32, SOCK_STREAM, 0);
                if s != INVALID_SOCKET {
                    let idx_be = n.if_index.to_be();
                    let _ = setsockopt(s, IPPROTO_IP, IP_UNICAST_IF, &idx_be as *const _ as *const u8, std::mem::size_of::<u32>() as i32);
                    let mut nb: u32 = 1;
                    let _ = ioctlsocket(s, FIONBIO, &mut nb);
                    let mut addr: SOCKADDR_IN = std::mem::zeroed();
                    addr.sin_family = AF_INET;
                    addr.sin_port = v4.port().to_be();
                    addr.sin_addr.S_un.S_addr = u32::from(*v4.ip()).to_be();
                    let rc = connect(s, &addr as *const _ as *const SOCKADDR, std::mem::size_of::<SOCKADDR_IN>() as i32);
                    let mut ok = rc == 0;
                    if !ok && WSAGetLastError() == WSAEWOULDBLOCK {
                        let mut wfds: FD_SET = std::mem::zeroed();
                        wfds.fd_count = 1; wfds.fd_array[0] = s;
                        let tv = TIMEVAL { tv_sec: timeout.as_secs() as i32, tv_usec: timeout.subsec_micros() as i32 };
                        if select(0, std::ptr::null_mut(), &mut wfds, std::ptr::null_mut(), &tv) > 0 {
                            let (mut so_err, mut slen): (i32, i32) = (0, std::mem::size_of::<i32>() as i32);
                            if getsockopt(s, SOL_SOCKET, SO_ERROR, &mut so_err as *mut _ as *mut u8, &mut slen) == 0 && so_err == 0 { ok = true; }
                        }
                    }
                    if ok {
                        let mut blk: u32 = 0; let _ = ioctlsocket(s, FIONBIO, &mut blk);
                        let stream = TcpStream::from_raw_socket(s as u64); let _ = stream.set_nodelay(true);
                        return Ok(stream);
                    }
                    closesocket(s);
                    return Err(format!("{sa}: physical NIC connect timed out"));
                }
            }
        }
    }
    let _ = nic;
    TcpStream::connect_timeout(sa, timeout).map(|s| { let _ = s.set_nodelay(true); s }).map_err(|e| format!("{sa}: {e}"))
}

pub fn encode_dns_a_query(host: &str, tx_id: u16) -> Option<Vec<u8>> {
    let clean = host.trim().trim_end_matches('.');
    if clean.is_empty() || clean.len() > 253 || !clean.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') { return None; }
    let mut pkt = Vec::with_capacity(clean.len() + 18);
    pkt.extend_from_slice(&tx_id.to_be_bytes());
    pkt.extend_from_slice(&[0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    for label in clean.split('.') {
        if label.is_empty() || label.len() > 63 { return None; }
        pkt.push(label.len() as u8); pkt.extend_from_slice(label.as_bytes());
    }
    pkt.extend_from_slice(&[0x00, 0x00, 0x01, 0x00, 0x01]);
    Some(pkt)
}

fn skip_dns_name(pkt: &[u8], mut off: usize) -> Option<usize> {
    let mut jumps = 0u8;
    while off < pkt.len() {
        let len = pkt[off];
        if len == 0 { return Some(off + 1); }
        if (len & 0xC0) == 0xC0 { jumps += 1; return if off + 1 < pkt.len() && jumps <= 16 { Some(off + 2) } else { None }; }
        if (len & 0xC0) != 0 { return None; }
        off += 1 + len as usize;
    }
    None
}

pub fn parse_dns_a_response(pkt: &[u8], expected_tx_id: u16) -> Option<Ipv4Addr> {
    if pkt.len() < 12 || u16::from_be_bytes([pkt[0], pkt[1]]) != expected_tx_id { return None; }
    let flags = u16::from_be_bytes([pkt[2], pkt[3]]);
    if (flags & 0x8000) == 0 || (flags & 0x000F) != 0 { return None; }
    let (qd, an) = (u16::from_be_bytes([pkt[4], pkt[5]]), u16::from_be_bytes([pkt[6], pkt[7]]));
    let mut off = 12usize;
    for _ in 0..qd { off = skip_dns_name(pkt, off)? + 4; if off > pkt.len() { return None; } }
    for _ in 0..an {
        off = skip_dns_name(pkt, off)?;
        if off + 10 > pkt.len() { return None; }
        let (rt, rc, rd) = (u16::from_be_bytes([pkt[off], pkt[off + 1]]), u16::from_be_bytes([pkt[off + 2], pkt[off + 3]]), u16::from_be_bytes([pkt[off + 8], pkt[off + 9]]) as usize);
        off += 10;
        if off + rd > pkt.len() { return None; }
        if rt == 1 && rc == 1 && rd == 4 {
            let ip = Ipv4Addr::new(pkt[off], pkt[off + 1], pkt[off + 2], pkt[off + 3]);
            if !ip.is_unspecified() && !is_fake_ip_v4(ip) && !ip.is_link_local() { return Some(ip); }
        }
        off += rd;
    }
    None
}

pub fn resolve_host_anti_tun_v4(host: &str, nic: Option<&PhysicalNic>, dns_servers: &[SocketAddr], timeout: Duration) -> Option<Ipv4Addr> {
    if let Ok(ip) = host.trim().parse::<Ipv4Addr>() { return if is_fake_ip_v4(ip) || ip.is_link_local() || ip.is_unspecified() { None } else { Some(ip) }; }
    if let Ok(addrs) = (host.trim(), 0u16).to_socket_addrs() {
        for sa in addrs {
            if let SocketAddr::V4(v4) = sa { let ip = *v4.ip(); if !is_fake_ip_v4(ip) && !ip.is_link_local() && !ip.is_unspecified() { return Some(ip); } }
        }
    }
    let tx_id = next_counter() as u16;
    let query = encode_dns_a_query(host, tx_id)?;
    let sock = bind_physical_udp_socket(nic).ok()?;
    let _ = sock.set_read_timeout(Some(timeout));
    for srv in dns_servers { let _ = sock.send_to(&query, srv); }
    let (mut buf, deadline) = ([0u8; 512], Instant::now() + timeout);
    while Instant::now() < deadline {
        match sock.recv_from(&mut buf) {
            Ok((n, _)) => if let Some(ip) = parse_dns_a_response(&buf[..n], tx_id) { return Some(ip); },
            Err(_) => break,
        }
    }
    None
}

pub fn encode_stun_binding_request(tx_id: [u8; 12]) -> [u8; 20] {
    let mut p = [0u8; 20];
    p[0..2].copy_from_slice(&STUN_BINDING_REQ.to_be_bytes()); p[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes()); p[8..20].copy_from_slice(&tx_id);
    p
}

pub fn decode_stun_xor_mapped_v4(pkt: &[u8], expected_tx: &[u8; 12]) -> Option<SocketAddrV4> {
    if pkt.len() < 20 || u16::from_be_bytes([pkt[0], pkt[1]]) != STUN_BINDING_OK { return None; }
    let alen = u16::from_be_bytes([pkt[2], pkt[3]]) as usize;
    if (alen & 3) != 0 || 20 + alen > pkt.len() || u32::from_be_bytes([pkt[4], pkt[5], pkt[6], pkt[7]]) != STUN_MAGIC_COOKIE || &pkt[8..20] != expected_tx { return None; }
    let (mut off, end) = (20usize, 20 + alen);
    while off + 4 <= end {
        let (t, l, v) = (u16::from_be_bytes([pkt[off], pkt[off + 1]]), u16::from_be_bytes([pkt[off + 2], pkt[off + 3]]) as usize, off + 4);
        if v + l > end { return None; }
        if t == STUN_ATTR_XOR_MAPPED && l == 8 && pkt[v + 1] == 1 {
            let port = u16::from_be_bytes([pkt[v + 2], pkt[v + 3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
            let ip = Ipv4Addr::from(u32::from_be_bytes([pkt[v + 4], pkt[v + 5], pkt[v + 6], pkt[v + 7]]) ^ STUN_MAGIC_COOKIE);
            if port > 0 && !is_fake_ip_v4(ip) && !ip.is_link_local() && !ip.is_unspecified() { return Some(SocketAddrV4::new(ip, port)); }
        }
        off = v + ((l + 3) & !3);
    }
    None
}

type TunnelSlot = Arc<Mutex<Option<TcpStream>>>;
type NicSlot = Arc<Mutex<Option<PhysicalNic>>>;
fn direct_tunnels() -> &'static Mutex<HashMap<(IpAddr, u16), (u16, TunnelSlot, NicSlot)>> {
    static MAP: OnceLock<Mutex<HashMap<(IpAddr, u16), (u16, TunnelSlot, NicSlot)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pipe_bidirectional(client: TcpStream, upstream: TcpStream) {
    let (Ok(mut c_in), Ok(mut u_out)) = (client.try_clone(), upstream.try_clone()) else { return };
    let (mut u_in, mut c_out) = (upstream, client);
    let t1 = std::thread::spawn(move || { let _ = std::io::copy(&mut c_in, &mut u_out); let _ = u_out.shutdown(Shutdown::Write); });
    let _ = std::io::copy(&mut u_in, &mut c_out); let _ = c_out.shutdown(Shutdown::Write); let _ = t1.join();
}

fn ensure_tunnel_listener(ip: IpAddr, port: u16, prewarmed: TcpStream, bind_nic: Option<PhysicalNic>) -> Result<u16, String> {
    let mut map = direct_tunnels().lock().map_err(|_| "direct tunnel map poisoned".to_string())?;
    if let Some((local_port, slot, nic_slot)) = map.get(&(ip, port)) {
        if let Ok(mut g) = slot.lock() { *g = Some(prewarmed); }
        if let Ok(mut ng) = nic_slot.lock() { *ng = bind_nic; }
        return Ok(*local_port);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("bind local tunnel failed: {e}"))?;
    let local_port = listener.local_addr().map_err(|e| format!("read tunnel port failed: {e}"))?.port();
    let slot: TunnelSlot = Arc::new(Mutex::new(Some(prewarmed)));
    let nic_slot: NicSlot = Arc::new(Mutex::new(bind_nic));
    let (slot_bg, nic_bg, remote) = (Arc::clone(&slot), Arc::clone(&nic_slot), SocketAddr::new(ip, port));
    std::thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            let _ = conn.set_nodelay(true);
            let ready = slot_bg.lock().ok().and_then(|mut g| g.take());
            let nic_i = nic_bg.lock().ok().and_then(|g| g.clone());
            std::thread::spawn(move || {
                let upstream = match ready {
                    Some(s) => s,
                    None => match connect_tcp_with_nic(&remote, Duration::from_millis(TCP_TUNNEL_RECONNECT_TIMEOUT_MS), nic_i.as_ref()) {
                        Ok(s) => s, Err(_) => { let _ = conn.shutdown(Shutdown::Both); return; }
                    },
                };
                pipe_bidirectional(conn, upstream);
            });
        }
    });
    map.insert((ip, port), (local_port, slot, nic_slot));
    Ok(local_port)
}

fn probe_direct_http_host(sa: &SocketAddr, expected_host_id: Option<&str>, nic: Option<&PhysicalNic>, connect_timeout_ms: u64) -> Result<(), String> {
    let mut probe = connect_tcp_with_nic(sa, Duration::from_millis(connect_timeout_ms), nic)?;
    let _ = probe.set_read_timeout(Some(Duration::from_millis(TCP_IO_TIMEOUT_MS)));
    let _ = probe.set_write_timeout(Some(Duration::from_millis(TCP_IO_TIMEOUT_MS)));
    probe.write_all(b"GET /v1/direct-ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").map_err(|e| format!("{sa} probe write: {e}"))?;
    let (mut buf, mut len) = ([0u8; 512], 0usize);
    loop {
        match probe.read(&mut buf[len..]) {
            Ok(0) => break,
            Ok(n) => { len += n; if len == buf.len() || buf[..len].windows(4).any(|w| w == b"\r\n\r\n") { break; } }
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => break,
            Err(e) => return Err(format!("{sa} probe read: {e}")),
        }
    }
    let text = String::from_utf8_lossy(&buf[..len]);
    if !text.starts_with("HTTP/1.") { return Err(format!("{sa}: not a direct HTTP responder")); }
    if let Some(want) = expected_host_id.map(str::trim).filter(|s| !s.is_empty()) {
        for line in text.lines().skip(1) {
            let t = line.trim_end_matches('\r'); if t.is_empty() { break; }
            if let Some((k, v)) = t.split_once(':') {
                if k.trim().eq_ignore_ascii_case("x-pocket-host") {
                    if v.trim() != want { return Err(format!("{sa}: host mismatch (expected {want}, got {})", v.trim())); }
                    break;
                }
            }
        }
    }
    Ok(())
}
pub fn open_direct_tunnel_endpoints_blocking(endpoints: Vec<DirectEndpointInput>, expected_host_id: Option<String>) -> Result<DirectTunnelInfo, String> {
    let mut targets: Vec<(IpAddr, u16, Option<String>)> = Vec::new();
    for ep in endpoints {
        if ep.port == 0 { continue; }
        let cleaned = ep.host.trim().trim_start_matches('[').trim_end_matches(']');
        let Ok(ip) = cleaned.parse::<IpAddr>() else { continue };
        match ip {
            IpAddr::V4(v4) => { if is_fake_ip_v4(v4) || v4.is_link_local() || v4.is_unspecified() { continue; } }
            IpAddr::V6(v6) => { if !is_allowed_direct_v6_for_kind(v6, ep.kind.as_deref()) { continue; } }
        }
        if !targets.iter().any(|(i, p, _)| *i == ip && *p == ep.port) { targets.push((ip, ep.port, ep.kind)); if targets.len() >= 8 { break; } }
    }
    if targets.is_empty() { return Err("no valid direct IP candidates".into()); }
    let (nics, has_tun) = enumerate_physical_nics();
    let phys_nic = if has_tun { nics.into_iter().next() } else { None };
    let (vpn_nics, has_fake_ip_tun) = enumerate_cgnat_vpn_nics();
    let has_vpn_target = targets.iter().any(|(ip, _, kind)| is_vpn_mesh_target(*ip, kind.as_deref()));
    let (tx, rx) = mpsc::channel::<Result<(IpAddr, u16, Option<String>, Option<PhysicalNic>, TcpStream), String>>();
    let cancel = Arc::new(AtomicBool::new(false));
    let total = targets.len();
    let mut launched = 0usize;
    let spawn_candidate = |ip: IpAddr, port: u16, kind: Option<String>, tx_i: mpsc::Sender<Result<(IpAddr, u16, Option<String>, Option<PhysicalNic>, TcpStream), String>>| {
        let (want, cancel_i) = (expected_host_id.clone(), Arc::clone(&cancel));
        let is_vpn = is_vpn_mesh_target(ip, kind.as_deref());
        let probe_ms = if is_vpn { TCP_VPN_PROBE_TIMEOUT_MS } else { TCP_PROBE_TIMEOUT_MS };
        let use_nic = match ip {
            IpAddr::V4(v4) if !v4.is_loopback() && !is_cgnat_v4(v4) && kind.as_deref() != Some("vpn") && (kind.as_deref() == Some("mapped_public") || kind.as_deref() == Some("public") || !is_rfc1918_v4(v4)) => phys_nic.clone(),
            IpAddr::V6(v6) if !v6.is_loopback() && kind.as_deref() != Some("vpn") && is_global_unicast_v6(v6) => phys_nic.clone(),
            _ => None,
        };
        let vpn_fallback_nic = match ip { IpAddr::V4(v4) if has_fake_ip_tun && is_cgnat_v4(v4) => select_cgnat_vpn_nic_for_target(v4, &vpn_nics), _ => None };
        std::thread::spawn(move || {
            if cancel_i.load(Ordering::Acquire) { return; }
            let sa = SocketAddr::new(ip, port);
            let try_one = |nic_opt: Option<PhysicalNic>| {
                probe_direct_http_host(&sa, want.as_deref(), nic_opt.as_ref(), probe_ms).and_then(|()| {
                    if cancel_i.load(Ordering::Acquire) { return Err(format!("{sa}: cancelled")); }
                    connect_tcp_with_nic(&sa, Duration::from_millis(TCP_PREWARM_CONNECT_TIMEOUT_MS), nic_opt.as_ref()).map(|s| (ip, port, kind.clone(), nic_opt, s))
                })
            };
            let res = match try_one(use_nic) {
                Ok(v) => Ok(v),
                Err(first_err) => match vpn_fallback_nic {
                    Some(vnic) if !cancel_i.load(Ordering::Acquire) => try_one(Some(vnic)),
                    _ => Err(first_err),
                },
            };
            if !cancel_i.load(Ordering::Acquire) { let _ = tx_i.send(res); }
        });
    };
    let race_ms = if has_vpn_target { TCP_TUNNEL_RACE_WITH_VPN_MS } else { TCP_TUNNEL_RACE_MS };
    let (deadline, mut last_err, mut completed) = (Instant::now() + Duration::from_millis(race_ms), String::from("direct HTTP probe timed out"), 0usize);
    let stagger = Duration::from_millis(HEDGED_DIAL_STAGGER_MS);
    let first_batch = total.min(HAPPY_EYEBALLS_FIRST_BATCH);
    while launched < first_batch {
        let (ip, port, kind) = targets[launched].clone();
        spawn_candidate(ip, port, kind, tx.clone());
        launched += 1;
    }
    while completed < total {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() { break; }
        let wait = if launched < total { rem.min(stagger) } else { rem };
        match rx.recv_timeout(wait) {
            Ok(Ok((ip, port, kind, used_nic, stream))) => {
                cancel.store(true, Ordering::Release);
                return Ok(DirectTunnelInfo { local_port: ensure_tunnel_listener(ip, port, stream, used_nic)?, remote_addr: ip.to_string(), remote_port: Some(port), endpoint_kind: kind });
            }
            Ok(Err(e)) => {
                completed += 1;
                last_err = e;
                if launched < total {
                    let (ip, port, kind) = targets[launched].clone();
                    spawn_candidate(ip, port, kind, tx.clone());
                    launched += 1;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if launched < total {
                    let (ip, port, kind) = targets[launched].clone();
                    spawn_candidate(ip, port, kind, tx.clone());
                    launched += 1;
                } else {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    cancel.store(true, Ordering::Release);
    Err(last_err)
}

pub fn open_direct_tunnel_blocking(addrs: Vec<String>, port: u16, expected_host_id: Option<String>) -> Result<DirectTunnelInfo, String> {
    if port == 0 { return Err("invalid direct port".into()); }
    open_direct_tunnel_endpoints_blocking(addrs.into_iter().map(|host| DirectEndpointInput { host, port, kind: None }).collect(), expected_host_id)
}

pub(crate) struct PreparedUdp { pub sock: UdpSocket, pub created: Instant }
pub(crate) fn prepared_udp_sockets() -> &'static Mutex<HashMap<String, PreparedUdp>> {
    static MAP: OnceLock<Mutex<HashMap<String, PreparedUdp>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn probe_physical_stun_blocking(stun_urls: Vec<String>) -> Result<UdpProbeInfo, String> {
    let nic = select_physical_ipv4_interface();
    let sock = bind_physical_udp_socket(nic.as_ref())?;
    let local_port = sock.local_addr().map_err(|e| format!("udp local_addr: {e}"))?.port();
    let dns_srvs: Vec<SocketAddr> = DEFAULT_DNS_RESOLVERS.iter().map(|(ip, p)| SocketAddr::V4(SocketAddrV4::new(*ip, *p))).collect();
    let mut tx_id = [0u8; 12];
    tx_id[0..8].copy_from_slice(&next_counter().to_be_bytes()); tx_id[8..12].copy_from_slice(&(local_port as u32).to_be_bytes());
    let req = encode_stun_binding_request(tx_id);
    for raw in stun_urls.iter().take(4) {
        let body = raw.trim().strip_prefix("stun:").or_else(|| raw.trim().strip_prefix("STUN:")).unwrap_or(raw.trim());
        if body.starts_with('[') { continue; }
        let (host, port) = match body.rsplit_once(':') { Some((h, p)) => (h, p.parse::<u16>().unwrap_or(STUN_DEFAULT_PORT)), None => (body, STUN_DEFAULT_PORT) };
        if port == 0 { continue; }
        if let Some(ip) = resolve_host_anti_tun_v4(host, nic.as_ref(), &dns_srvs, Duration::from_millis(DNS_BYPASS_TIMEOUT_MS)) {
            let _ = sock.send_to(&req, SocketAddrV4::new(ip, port));
        }
    }
    let _ = sock.set_read_timeout(Some(Duration::from_millis(STUN_RECV_SLICE_TIMEOUT_MS)));
    let (deadline, mut public_endpoints, mut buf) = (Instant::now() + Duration::from_millis(STUN_PROBE_TIMEOUT_MS), Vec::new(), [0u8; 256]);
    while Instant::now() < deadline && public_endpoints.is_empty() {
        if let Ok((n, _)) = sock.recv_from(&mut buf) {
            if let Some(m) = decode_stun_xor_mapped_v4(&buf[..n], &tx_id) { public_endpoints.push(UdpEndpointDto { host: m.ip().to_string(), port: m.port() }); }
        }
    }
    let probe_id = format!("p2p-{}", next_counter());
    if let Ok(mut map) = prepared_udp_sockets().lock() {
        map.retain(|_, v| v.created.elapsed() < Duration::from_secs(PREPARED_UDP_TTL_SECS));
        while map.len() >= PREPARED_UDP_MAX_ENTRIES { if let Some(k) = map.keys().next().cloned() { map.remove(&k); } }
        map.insert(probe_id.clone(), PreparedUdp { sock, created: Instant::now() });
    }
    Ok(UdpProbeInfo { probe_id, local_port, interface_name: nic.map(|n| n.name), public_endpoints })
}

#[tauri::command]
pub async fn probe_physical_stun(stun_urls: Vec<String>) -> Result<UdpProbeInfo, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || { let _ = tx.send(probe_physical_stun_blocking(stun_urls)); });
    rx.await.map_err(|_| "stun probe worker aborted".to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn physical_nic_filter_excludes_link_local_en0_fake_ip_and_bridges_picks_en7() {
        let entries = vec![
            ("lo0".into(), Ipv4Addr::LOCALHOST, 1), ("en0".into(), Ipv4Addr::new(169, 254, 102, 212), 4),
            ("utun9".into(), Ipv4Addr::new(198, 18, 0, 1), 9), ("bridge100".into(), Ipv4Addr::new(198, 51, 100, 9), 10),
            ("awdl0".into(), Ipv4Addr::new(198, 51, 100, 8), 11), ("en7".into(), Ipv4Addr::new(10, 0, 50, 40), 7),
            ("en1".into(), Ipv4Addr::new(192, 168, 1, 20), 5),
        ];
        let ranked = filter_and_rank_physical_nics(&entries, Some("en7"));
        assert_eq!(ranked.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(), vec!["en7", "en1"]);
        assert_eq!(ranked[0].ipv4, Ipv4Addr::new(10, 0, 50, 40));
    }
    #[test]
    fn stun_xor_mapped_and_dns_a_codec_roundtrip_reject_fake_ip() {
        let tx = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let req = encode_stun_binding_request(tx);
        let mut resp = [0u8; 32];
        resp[0..2].copy_from_slice(&STUN_BINDING_OK.to_be_bytes()); resp[2..4].copy_from_slice(&12u16.to_be_bytes());
        resp[4..20].copy_from_slice(&req[4..20]); resp[20..22].copy_from_slice(&STUN_ATTR_XOR_MAPPED.to_be_bytes());
        resp[22..24].copy_from_slice(&8u16.to_be_bytes()); resp[25] = 1;
        resp[26..28].copy_from_slice(&(41234u16 ^ ((STUN_MAGIC_COOKIE >> 16) as u16)).to_be_bytes());
        resp[28..32].copy_from_slice(&(u32::from(Ipv4Addr::new(203, 0, 113, 42)) ^ STUN_MAGIC_COOKIE).to_be_bytes());
        assert_eq!(decode_stun_xor_mapped_v4(&resp, &tx), Some(SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 42), 41234)));

        let q = encode_dns_a_query("stun.example.test", 0xBEEF).unwrap();
        let mut dns_resp = q.clone(); dns_resp[2] = 0x81; dns_resp[3] = 0x80; dns_resp[7] = 1;
        dns_resp.extend_from_slice(&[0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01, 0, 0, 0, 60, 0, 4, 198, 51, 100, 7]);
        assert_eq!(parse_dns_a_response(&dns_resp, 0xBEEF), Some(Ipv4Addr::new(198, 51, 100, 7)));
        let n = dns_resp.len(); dns_resp[n - 4..n].copy_from_slice(&[198, 18, 0, 9]);
        assert_eq!(parse_dns_a_response(&dns_resp, 0xBEEF), None);
    }
    #[test]
    fn best_effort_physical_nic_udp_socket_binds_cleanly() {
        let sock = bind_physical_udp_socket(select_physical_ipv4_interface().as_ref()).expect("best-effort NIC bind");
        assert!(sock.local_addr().unwrap().port() > 0);
    }
    #[test]
    fn ensure_tunnel_listener_refreshes_bind_nic_on_slot_reuse() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let up_port = upstream.local_addr().unwrap().port();
        let c1 = TcpStream::connect(("127.0.0.1", up_port)).unwrap();
        let _s1 = upstream.accept().unwrap();
        let nic_a = PhysicalNic { name: "en7".into(), ipv4: Ipv4Addr::new(198, 51, 100, 10), if_index: 7 };
        let nic_b = PhysicalNic { name: "en8".into(), ipv4: Ipv4Addr::new(198, 51, 100, 20), if_index: 8 };
        let p1 = ensure_tunnel_listener(IpAddr::V4(Ipv4Addr::LOCALHOST), up_port, c1, Some(nic_a)).unwrap();
        let c2 = TcpStream::connect(("127.0.0.1", up_port)).unwrap();
        let _s2 = upstream.accept().unwrap();
        let p2 = ensure_tunnel_listener(IpAddr::V4(Ipv4Addr::LOCALHOST), up_port, c2, Some(nic_b.clone())).unwrap();
        assert_eq!(p1, p2);
        let stored = direct_tunnels().lock().unwrap().get(&(IpAddr::V4(Ipv4Addr::LOCALHOST), up_port)).and_then(|e| e.2.lock().ok().and_then(|g| g.clone()));
        assert_eq!(stored, Some(nic_b));
    }
    #[test]
    fn ipv6_global_unicast_classifier_and_hedged_dial_beats_fake_syn_ack() {
        assert!(is_global_unicast_v6("240e:3b7:1234::1".parse().unwrap()));
        assert!(is_global_unicast_v6("2001:db8::42".parse().unwrap()));
        assert!(!is_global_unicast_v6("fe80::1".parse().unwrap()));
        assert!(!is_global_unicast_v6("fc00::1".parse().unwrap()));
        assert!(!is_global_unicast_v6("fd12:3456::1".parse().unwrap()));
        assert!(!is_global_unicast_v6("::1".parse().unwrap()));

        // Blackhole TCP listener simulates a proxy fake SYN-ACK that accepts TCP and never replies.
        let blackhole = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let bh_port = blackhole.local_addr().unwrap().port();
        let _bh_thread = std::thread::spawn(move || {
            let mut held = Vec::new();
            for c in blackhole.incoming().flatten().take(2) { held.push(c); std::thread::sleep(Duration::from_secs(2)); }
        });

        // Healthy second responder answers GET /v1/direct-ping with X-Pocket-Host.
        let healthy = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let ok_port = healthy.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut c in healthy.incoming().flatten().take(3) {
                let mut buf = [0u8; 256];
                let _ = c.read(&mut buf);
                let _ = c.write_all(b"HTTP/1.1 200 OK\r\nX-Pocket-Host: host-hedged-1\r\nContent-Length: 2\r\n\r\nok");
            }
        });

        let started = Instant::now();
        let info = open_direct_tunnel_endpoints_blocking(
            vec![
                DirectEndpointInput { host: "127.0.0.1".into(), port: bh_port, kind: Some("public".into()) },
                DirectEndpointInput { host: "127.0.0.1".into(), port: ok_port, kind: Some("lan".into()) },
            ],
            Some("host-hedged-1".into()),
        ).expect("hedged dial must recover past fake SYN-ACK blackhole");
        assert_eq!(info.remote_port, Some(ok_port));
        assert!(started.elapsed() < Duration::from_millis(1_500), "hedged dial took too long: {:?}", started.elapsed());
    }
    #[test]
    fn ipv6_rejects_v4_mapped_and_connects_real_loopback_v6_listener() {
        assert!(!is_allowed_direct_v6("::ffff:198.18.0.1".parse().unwrap()));
        assert!(!is_allowed_direct_v6("::ffff:169.254.1.2".parse().unwrap()));
        assert!(!is_allowed_direct_v6("fe80::1".parse().unwrap()));
        assert!(!is_allowed_direct_v6("fc00::1".parse().unwrap()));
        assert!(is_allowed_direct_v6("::1".parse().unwrap()));
        assert!(is_allowed_direct_v6("240e:3b7:100::1".parse().unwrap()));

        let v6_srv = TcpListener::bind((Ipv6Addr::LOCALHOST, 0)).expect("bind [::1]");
        let v6_port = v6_srv.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut c in v6_srv.incoming().flatten().take(3) {
                let mut buf = [0u8; 256];
                let _ = c.read(&mut buf);
                let _ = c.write_all(b"HTTP/1.1 200 OK\r\nX-Pocket-Host: host-v6-loop\r\nContent-Length: 2\r\n\r\nok");
            }
        });
        let info = open_direct_tunnel_endpoints_blocking(
            vec![
                DirectEndpointInput { host: "::ffff:198.18.0.1".into(), port: v6_port, kind: Some("public".into()) },
                DirectEndpointInput { host: "[::1]".into(), port: v6_port, kind: Some("public".into()) },
            ],
            Some("host-v6-loop".into()),
        ).expect("real [::1] IPv6 direct tunnel must succeed while skipping ::ffff:198.18.0.1");
        assert_eq!(info.remote_addr, "::1");
        assert_eq!(info.remote_port, Some(v6_port));
        assert!(info.local_port > 0);
    }
}
