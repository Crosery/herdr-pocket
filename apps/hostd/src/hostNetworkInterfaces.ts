import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { isPhysicalLanInterface, isVirtualBridgeInterface } from "./directInterface.ts";
import { rankDirectInterfacePriority } from "./direct.ts";

const TUN_ONLY_IFACE_RE = /^(?:utun|tun)/i;
const MESH_VPN_IFACE_RE = /^(?:wt\d*|nb\d+|netbird|tailscale|wg|zt)/i;

export type HostInterfaceMap = NodeJS.Dict<Array<{ address: string; family: string | number; internal: boolean }>>;
export interface ClassifiedNicEntry { name: string; address: string; isPrivate: boolean; }
export interface HostInterfaceClassification {
  physicalLan: ClassifiedNicEntry[]; meshVpn: ClassifiedNicEntry[];
  proxyTun: Array<{ name: string; address?: string; reason: "fake_ip" | "tunnel_only" }>;
  virtualBridge: ClassifiedNicEntry[]; hasProxyTun: boolean; hasMeshVpn: boolean;
}

const isIpv4Entry = (e: { family: string | number }): boolean => e.family === "IPv4" || e.family === 4;
export const isFakeIpIpv4 = (ip: string): boolean => /^198\.(?:18|19)\./.test(ip);
const isMeshCgnatIpv4 = (ip: string): boolean => /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
const isLinkLocalIpv4 = (ip: string): boolean => ip.startsWith("169.254.");
const isPrivateRfc1918Ipv4 = (ip: string): boolean => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
const firstIpv4Octet = (ip: string): number => Number(ip.slice(0, ip.indexOf(".")));
const isMulticastOrZeroIpv4 = (ip: string): boolean => { const a = firstIpv4Octet(ip); return a === 0 || a >= 224; };
export const isDisallowedStunServerIpv4 = (ip: string): boolean => !isIPv4(ip) || isFakeIpIpv4(ip) || isLinkLocalIpv4(ip) || isMulticastOrZeroIpv4(ip);
export function isPublicGlobalIpv4(ip: string): boolean {
  if (!isIPv4(ip) || ip.startsWith("127.") || isFakeIpIpv4(ip) || isLinkLocalIpv4(ip)) return false;
  if (isPrivateRfc1918Ipv4(ip) || isMeshCgnatIpv4(ip) || isMulticastOrZeroIpv4(ip)) return false;
  return true;
}

/** Classifies NICs into physical LAN, mesh VPN (100.64.0.0/10), proxy TUN (198.18.0.0/15 or tunnel-only), and virtual bridges. */
export function classifyHostNetworkInterfaces(
  ifaces: HostInterfaceMap = networkInterfaces(),
  preferredInterfaceName?: string,
): HostInterfaceClassification {
  const physicalLan: ClassifiedNicEntry[] = [], meshVpn: ClassifiedNicEntry[] = [];
  const proxyTun: Array<{ name: string; address?: string; reason: "fake_ip" | "tunnel_only" }> = [];
  const virtualBridge: ClassifiedNicEntry[] = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || entries.length === 0) continue;
    const isVirt = isVirtualBridgeInterface(name), isTunOnly = TUN_ONLY_IFACE_RE.test(name);
    const isMeshName = MESH_VPN_IFACE_RE.test(name), isPhys = isPhysicalLanInterface(name);
    let sawTunMeshOrFake = false;
    for (const entry of entries) {
      if (!entry || entry.internal || !isIpv4Entry(entry)) continue;
      const addr = entry.address.trim();
      if (!isIPv4(addr) || addr === "0.0.0.0" || addr.startsWith("127.") || isLinkLocalIpv4(addr)) continue;
      if (isFakeIpIpv4(addr)) { proxyTun.push({ name, address: addr, reason: "fake_ip" }); sawTunMeshOrFake = true; continue; }
      if (isVirt) { virtualBridge.push({ name, address: addr, isPrivate: isPrivateRfc1918Ipv4(addr) }); continue; }
      if (isMeshCgnatIpv4(addr)) { meshVpn.push({ name, address: addr, isPrivate: false }); sawTunMeshOrFake = true; continue; }
      if (isMeshName && isPrivateRfc1918Ipv4(addr)) { meshVpn.push({ name, address: addr, isPrivate: true }); sawTunMeshOrFake = true; continue; }
      if (isPhys && !isTunOnly && !isMeshName) physicalLan.push({ name, address: addr, isPrivate: isPrivateRfc1918Ipv4(addr) });
    }
    if (isTunOnly && !sawTunMeshOrFake) proxyTun.push({ name, reason: "tunnel_only" });
  }
  const pref = preferredInterfaceName?.trim().toLowerCase() || "";
  physicalLan.sort(
    (a, b) =>
      (pref ? Number(b.name.toLowerCase() === pref) - Number(a.name.toLowerCase() === pref) : 0) ||
      rankDirectInterfacePriority(a.name, a.address) - rankDirectInterfacePriority(b.name, b.address) ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) ||
      a.address.localeCompare(b.address),
  );
  const seen = new Set<string>();
  return {
    physicalLan: physicalLan.filter((item) => (seen.has(item.address) ? false : (seen.add(item.address), true))),
    meshVpn, proxyTun, virtualBridge, hasProxyTun: proxyTun.length > 0, hasMeshVpn: meshVpn.length > 0,
  };
}
