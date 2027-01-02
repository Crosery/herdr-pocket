//! Overlay Mesh / NetBird CGNAT (`100.64.0.0/10`) Interface Matching & Anti-Proxy-TUN Binding.
//!
//! Keeps `direct_net.rs` compact while handling two real-world NetBird failure modes:
//! 1. Cold NetBird WireGuard/ICE peers wake on the first SYN packet in 200ms–2.5s; a dedicated
//!    `TCP_VPN_PROBE_TIMEOUT_MS` budget prevents aborting right before the mesh peer completes ICE.
//! 2. When a Fake-IP proxy TUN (`198.18.0.0/15`, e.g. Clash/Surge) coexists with NetBird (`utun*` /
//!    `wt*` / `nb*` carrying `100.64.0.0/10`), matching the local CGNAT mesh interface allows kernel
//!    `IP_BOUND_IF` / `SO_BINDTODEVICE` / `IP_UNICAST_IF` fallback so proxy TUN rules cannot blackhole
//!    NetBird P2P connections.

use crate::direct_net::{is_cgnat_v4, PhysicalNic};
use std::net::{IpAddr, Ipv4Addr};

/// Probe timeout (ms) for overlay mesh / NetBird VPN endpoints so cold WireGuard peers finish ICE wake.
pub const TCP_VPN_PROBE_TIMEOUT_MS: u64 = 2_800;
/// Total Happy-Eyeballs race ceiling (ms) accommodating both fast LAN probes and waking NetBird peers.
pub const TCP_TUNNEL_RACE_WITH_VPN_MS: u64 = 3_600;

/// True when an interface name can host a mesh VPN tunnel (`utun*`, `wt*`, `nb*`, `netbird*`, `tailscale*`, `wg*`, `tun*`).
pub fn is_mesh_vpn_iface_name(name: &str) -> bool {
    let l = name.trim().to_ascii_lowercase();
    if l.is_empty() {
        return false;
    }
    const PREFIXES: &[&str] = &["netbird", "wt", "nb", "tailscale", "wg", "utun", "tun"];
    PREFIXES.iter().any(|p| l.starts_with(p))
}

fn mesh_iface_priority(name: &str) -> u8 {
    let l = name.trim().to_ascii_lowercase();
    if l.starts_with("netbird") || l.starts_with("wt") || l.starts_with("nb") {
        0
    } else if l.starts_with("utun") || l.starts_with("tun") {
        1
    } else if l.starts_with("wg") || l.starts_with("tailscale") {
        2
    } else {
        3
    }
}

/// Filters raw OS IPv4 interface records down to routable CGNAT (`100.64.0.0/10`) mesh VPN NICs.
pub fn filter_cgnat_vpn_nics(entries: &[(String, Ipv4Addr, u32)]) -> Vec<PhysicalNic> {
    let mut out: Vec<PhysicalNic> = entries
        .iter()
        .filter(|(name, ip, idx)| *idx > 0 && is_cgnat_v4(*ip) && is_mesh_vpn_iface_name(name))
        .map(|(name, ip, idx)| PhysicalNic {
            name: name.clone(),
            ipv4: *ip,
            if_index: *idx,
        })
        .collect();
    out.sort_by(|a, b| {
        mesh_iface_priority(&a.name)
            .cmp(&mesh_iface_priority(&b.name))
            .then_with(|| a.name.cmp(&b.name))
    });
    let mut seen = Vec::new();
    out.retain(|n| {
        if seen.contains(&n.ipv4) {
            false
        } else {
            seen.push(n.ipv4);
            true
        }
    });
    out
}

/// Selects the local CGNAT mesh interface best matching `target` (preferring exact `/16` NetBird subnet match).
pub fn select_cgnat_vpn_nic_for_target(target: Ipv4Addr, vpn_nics: &[PhysicalNic]) -> Option<PhysicalNic> {
    if !is_cgnat_v4(target) || vpn_nics.is_empty() {
        return None;
    }
    let toct = target.octets();
    if let Some(exact_slash16) = vpn_nics.iter().find(|n| {
        let o = n.ipv4.octets();
        o[0] == toct[0] && o[1] == toct[1]
    }) {
        return Some(exact_slash16.clone());
    }
    vpn_nics.first().cloned()
}

/// True when `(ip, kind)` represents a VPN / overlay mesh endpoint needing the NetBird cold-wake probe budget.
pub fn is_vpn_mesh_target(ip: IpAddr, kind: Option<&str>) -> bool {
    if kind == Some("vpn") {
        return true;
    }
    matches!(ip, IpAddr::V4(v4) if is_cgnat_v4(v4))
}

/// Enumerates local CGNAT (`100.64.0.0/10`) mesh VPN interfaces and detects Fake-IP (`198.18.0.0/15`) proxy TUNs.
pub fn enumerate_cgnat_vpn_nics() -> (Vec<PhysicalNic>, bool) {
    let mut raw: Vec<(String, Ipv4Addr, u32)> = Vec::new();
    let mut has_fake_ip_tun = false;
    #[cfg(unix)]
    unsafe {
        let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
        if libc::getifaddrs(&mut ifap) == 0 && !ifap.is_null() {
            let mut cur = ifap;
            while !cur.is_null() {
                let ifa = &*cur;
                if !ifa.ifa_name.is_null() && !ifa.ifa_addr.is_null() && (*ifa.ifa_addr).sa_family as i32 == libc::AF_INET {
                    let name = std::ffi::CStr::from_ptr(ifa.ifa_name).to_string_lossy().into_owned();
                    let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                    let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                    if crate::direct_net::is_fake_ip_v4(ip) {
                        has_fake_ip_tun = true;
                    }
                    raw.push((name, ip, libc::if_nametoindex(ifa.ifa_name)));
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
                    while *a.FriendlyName.add(len) != 0 {
                        len += 1;
                    }
                    name = String::from_utf16_lossy(std::slice::from_raw_parts(a.FriendlyName, len));
                }
                let idx = a.Anonymous1.Anonymous.IfIndex;
                let mut ua = a.FirstUnicastAddress;
                while !ua.is_null() {
                    let sa = (*ua).Address.lpSockaddr;
                    if !sa.is_null() && (*sa).sa_family == AF_INET {
                        let ip = Ipv4Addr::from(u32::from_be((*(sa as *const SOCKADDR_IN)).sin_addr.S_un.S_addr));
                        if crate::direct_net::is_fake_ip_v4(ip) {
                            has_fake_ip_tun = true;
                        }
                        raw.push((name.clone(), ip, idx));
                    }
                    ua = (*ua).Next;
                }
                cur = a.Next;
            }
        }
    }
    (filter_cgnat_vpn_nics(&raw), has_fake_ip_tun)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_matching_netbird_cgnat_subnet_and_ignores_proxy_fake_ip_tun() {
        let entries = vec![
            ("en0".into(), Ipv4Addr::new(192, 168, 1, 20), 4),
            ("utun1".into(), Ipv4Addr::new(198, 18, 0, 1), 11),
            ("utun7".into(), Ipv4Addr::new(10, 8, 0, 5), 17),
            ("utun99".into(), Ipv4Addr::new(100, 100, 1, 2), 99),
            ("utun100".into(), Ipv4Addr::new(100, 77, 43, 217), 100),
            ("wt0".into(), Ipv4Addr::new(100, 77, 10, 2), 101),
        ];
        let vpn_nics = filter_cgnat_vpn_nics(&entries);
        assert_eq!(vpn_nics.len(), 3);
        assert_eq!(vpn_nics[0].name, "wt0");
        assert_eq!(vpn_nics[1].name, "utun100");
        assert_eq!(vpn_nics[2].name, "utun99");

        // Exact /16 match prefers 100.77.x.x NetBird interface over 100.100.x.x Tailscale interface.
        let picked_nb = select_cgnat_vpn_nic_for_target(Ipv4Addr::new(100, 77, 88, 9), &vpn_nics).unwrap();
        assert_eq!(picked_nb.name, "wt0");

        let picked_ts = select_cgnat_vpn_nic_for_target(Ipv4Addr::new(100, 100, 5, 6), &vpn_nics).unwrap();
        assert_eq!(picked_ts.name, "utun99");

        // Non-CGNAT LAN or public IPv4 never gets bound to a VPN TUN interface.
        assert_eq!(select_cgnat_vpn_nic_for_target(Ipv4Addr::new(192, 168, 1, 99), &vpn_nics), None);
        assert!(is_vpn_mesh_target(IpAddr::V4(Ipv4Addr::new(100, 77, 1, 2)), None));
        assert!(!is_vpn_mesh_target(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 2)), Some("lan")));
    }
}
