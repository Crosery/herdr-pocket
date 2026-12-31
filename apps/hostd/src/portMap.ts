/**
 * Automatic Router Port Mapping for Hostd (Zero-Dependency Pure TS Cascade):
 * RFC 6886 NAT-PMP -> RFC 6887 PCP v2 -> UPnP-IGD (SSDP M-SEARCH + same-subnet LAN SOAP).
 * Enforces dynamic physical-NIC selection (never hardcodes `en0`; filters 169.254/16 & 198.18/15),
 * strict RFC1918 same-subnet gateway & SSDP LOCATION validation, 0 redirects, bounded XML, XML escaping.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
import {
  DIRECT_PORTMAP_LEASE_SECS, DIRECT_PORTMAP_RENEW_FRACTION, isFakeIpDirectHost, isLinkLocalDirectHost,
  isLoopbackDirectHost, isPublicRoutableIpv4, isRfc1918PrivateIpv4, isValidDirectPort, parseDirectIpv4Octets,
  type DirectEndpoint, type DirectUdpEndpoint,
} from "@herdr-pocket/protocol";
import { isPhysicalLanInterface, isVirtualBridgeInterface } from "./direct.ts";
import { diagnoseOsFirewall, type FirewallDiagnosticResult } from "./directIpv6.ts";

export { diagnoseOsFirewall, type FirewallDiagnosticResult };
export const UPNP_ERR_CONFLICT_IN_MAPPING = 718;
export const UPNP_ERR_ONLY_PERMANENT_LEASES = 725;
const UPNP_PERMANENT_LEASE_SECS = 0;
const UPNP_CONFLICT_ALT_PORT_SPAN = 3;

export const NATPMP_DEFAULT_PORT = 5351, NATPMP_VERSION = 0, NATPMP_OP_EXTERNAL_ADDR = 0, NATPMP_OP_MAP_UDP = 1, NATPMP_OP_MAP_TCP = 2;
export const PCP_VERSION = 2, PCP_OP_MAP = 1, PCP_PROTO_TCP = 6, PCP_PROTO_UDP = 17, PCP_PACKET_BYTES = 60;
export const SSDP_MULTICAST_ADDR = "239.255.255.250", SSDP_MULTICAST_PORT = 1900;
export const PORTMAP_UDP_TIMEOUT_MS = 1_500, PORTMAP_SSDP_TIMEOUT_MS = 2_000, UPNP_HTTP_TIMEOUT_MS = 2_500;
export const UPNP_MAX_XML_BYTES = 64 * 1024, PORTMAP_MIN_RENEW_MS = 10_000;
export const MIN_PORTMAP_LEASE_SECS = 60, MAX_SSDP_LOCATIONS = 16;
const ROUTE_CMD_TIMEOUT_MS = 1_500;
const TUN_OR_VPN_IFACE_RE = /^(?:utun|tun|tap|tailscale|wg|zt|ppp|ipsec)/i;
const IPV4_RE = /\b(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/;

export interface PhysicalLanSubnet { name: string; address: string; netmask: string; }
export type PortMapProtocol = "natpmp" | "pcp" | "upnp" | "none";
export interface PortMapStatus {
  protocol: PortMapProtocol; externalIp: string | null; externalPort: number | null;
  externalUdpPort: number | null; leaseSecs: number | null; renewedAt: number | null; lastError: string | null;
}
export interface RouterPortMapperOptions {
  tcpPort: number; udpPort?: number; leaseSecs?: number; gatewayIp?: string; localIp?: string;
  lanSubnets?: PhysicalLanSubnet[]; natPmpPort?: number; pcpPort?: number; ssdpHost?: string; ssdpPort?: number;
  udpTimeoutMs?: number; ssdpTimeoutMs?: number; allowTestLoopback?: boolean; allowNonPublicExternalIpForTest?: boolean;
  log?: (msg: string) => void;
}
interface ActiveMapping {
  protocol: Exclude<PortMapProtocol, "none">; gateway: string; localIp: string; externalIp: string;
  externalTcpPort: number; externalUdpPort: number | null; leaseSecs: number;
  pcpTcpNonce?: Buffer; pcpUdpNonce?: Buffer; upnpControlUrl?: URL; upnpServiceType?: string;
}

export function ipv4ToUint32(ip: string): number | null {
  const oct = parseDirectIpv4Octets(ip);
  return oct ? (((oct[0] << 24) | (oct[1] << 16) | (oct[2] << 8) | oct[3]) >>> 0) : null;
}

export function isSameSubnetIpv4(ipA: string, ipB: string, netmask: string): boolean {
  const a = ipv4ToUint32(ipA), b = ipv4ToUint32(ipB), m = ipv4ToUint32(netmask);
  if (a === null || b === null || m === null || m === 0) return false;
  const inv = (~m) >>> 0;
  return (((inv + 1) & inv) === 0) && (((a & m) >>> 0) === ((b & m) >>> 0));
}

/** Collects active physical RFC 1918 LAN interfaces, filtering link-local 169.254/16, Fake-IP 198.18/15, TUN/VPN & virtual bridges. */
export function collectPhysicalLanSubnets(
  ifaces: NodeJS.Dict<Array<{ address: string; netmask?: string; family: string | number; internal: boolean }>> = networkInterfaces(),
): PhysicalLanSubnet[] {
  const out: PhysicalLanSubnet[] = [], seen = new Set<string>();
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || isVirtualBridgeInterface(name) || TUN_OR_VPN_IFACE_RE.test(name) || !isPhysicalLanInterface(name)) continue;
    for (const e of entries) {
      if (!e || e.internal || !(e.family === "IPv4" || e.family === 4)) continue;
      const addr = e.address.trim(), mask = (e.netmask ?? "255.255.255.0").trim();
      if (!isRfc1918PrivateIpv4(addr) || isLinkLocalDirectHost(addr) || isFakeIpDirectHost(addr) || isLoopbackDirectHost(addr)) continue;
      if (ipv4ToUint32(mask) === null || seen.has(addr)) continue;
      seen.add(addr);
      out.push({ name, address: addr, netmask: mask });
    }
  }
  return out;
}

/** Parses OS default-route output and returns `{ gateway, localIp, ifaceName }` strictly on an active physical RFC 1918 LAN subnet. */
export function parseDefaultLanGateway(
  platform: string,
  routeOutput: string,
  subnets: readonly PhysicalLanSubnet[],
): { gateway: string; localIp: string; ifaceName: string } | null {
  if (subnets.length === 0) return null;
  const match = (gw: string, ifaceHint?: string) => {
    if (!isRfc1918PrivateIpv4(gw)) return null;
    const exact = ifaceHint ? subnets.find((s) => s.name.toLowerCase() === ifaceHint.toLowerCase() && isSameSubnetIpv4(gw, s.address, s.netmask)) : undefined;
    const picked = exact ?? subnets.find((s) => isSameSubnetIpv4(gw, s.address, s.netmask));
    return picked ? { gateway: gw, localIp: picked.address, ifaceName: picked.name } : null;
  };
  if (platform === "darwin") {
    const gwM = /^\s*gateway:\s*(\d+\.\d+\.\d+\.\d+)\s*$/m.exec(routeOutput);
    const ifM = /^\s*interface:\s*(\S+)\s*$/m.exec(routeOutput);
    if (gwM?.[1]) { const hit = match(gwM[1], ifM?.[1]); if (hit) return hit; }
    for (const line of routeOutput.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 4 && cols[0] === "default" && parseDirectIpv4Octets(cols[1]!)) {
        const hit = match(cols[1]!, cols[3]); if (hit) return hit;
      }
    }
    return null;
  }
  if (platform === "linux") {
    for (const line of routeOutput.split(/\r?\n/).slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 3 || cols[1] !== "00000000" || !/^[0-9a-fA-F]{8}$/.test(cols[2]!)) continue;
      const raw = Number.parseInt(cols[2]!, 16) >>> 0;
      const gw = `${raw & 0xff}.${(raw >>> 8) & 0xff}.${(raw >>> 16) & 0xff}.${(raw >>> 24) & 0xff}`;
      const hit = match(gw, cols[0]); if (hit) return hit;
    }
    return null;
  }
  if (platform === "win32") {
    for (const line of routeOutput.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 4 && cols[0] === "0.0.0.0" && cols[1] === "0.0.0.0" && parseDirectIpv4Octets(cols[2]!)) {
        const hit = match(cols[2]!); if (hit) return hit;
      }
    }
  }
  return null;
}

async function execShort(cmd: string, args: readonly string[]): Promise<string> {
  return await new Promise((resolve) => {
    execFile(cmd, [...args], { timeout: ROUTE_CMD_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (err, stdout) => resolve(err ? "" : String(stdout ?? "")));
  });
}

export async function detectDefaultLanGateway(subnets = collectPhysicalLanSubnets()): Promise<{ gateway: string; localIp: string; ifaceName: string } | null> {
  if (subnets.length === 0) return null;
  if (process.platform === "linux") {
    try { return parseDefaultLanGateway("linux", readFileSync("/proc/net/route", "utf8"), subnets); } catch { return null; }
  }
  if (process.platform === "darwin") {
    return parseDefaultLanGateway("darwin", await execShort("/sbin/route", ["-n", "get", "default"]), subnets)
      ?? parseDefaultLanGateway("darwin", await execShort("/usr/sbin/netstat", ["-rn", "-f", "inet"]), subnets);
  }
  if (process.platform === "win32") return parseDefaultLanGateway("win32", await execShort("route", ["print", "0.0.0.0"]), subnets);
  return null;
}

/** Validates SSDP LOCATION & UPnP SOAP controlURL strictly against SSRF (same-subnet RFC 1918 HTTP IPv4 only). */
export function validateSsdpLocationUrl(rawUrl: string, subnets: readonly PhysicalLanSubnet[], opts?: { allowTestLoopback?: boolean }): URL | null {
  let url: URL;
  try { url = new URL(rawUrl.trim()); } catch { return null; }
  if (url.protocol !== "http:" || url.username || url.password) return null;
  const host = url.hostname.trim();
  if (!parseDirectIpv4Octets(host) || (url.port && !isValidDirectPort(Number(url.port)))) return null;
  if (isLinkLocalDirectHost(host) || isFakeIpDirectHost(host)) return null;
  if (opts?.allowTestLoopback && isLoopbackDirectHost(host)) return url;
  if (!isRfc1918PrivateIpv4(host)) return null;
  return subnets.some((s) => isSameSubnetIpv4(host, s.address, s.netmask)) ? url : null;
}

export function escapeXmlValue(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function buildNatPmpExternalAddrRequest(): Buffer { return Buffer.from([NATPMP_VERSION, NATPMP_OP_EXTERNAL_ADDR]); }
export function parseNatPmpExternalAddrResponse(pkt: Buffer): { externalIp: string; epoch: number } | null {
  if (pkt.length < 12 || pkt[0] !== NATPMP_VERSION || pkt[1] !== (128 | NATPMP_OP_EXTERNAL_ADDR) || pkt.readUInt16BE(2) !== 0) return null;
  return { epoch: pkt.readUInt32BE(4), externalIp: `${pkt[8]}.${pkt[9]}.${pkt[10]}.${pkt[11]}` };
}
export function buildNatPmpMapRequest(proto: "tcp" | "udp", internalPort: number, externalPort: number, leaseSecs: number): Buffer {
  const b = Buffer.alloc(12);
  b[0] = NATPMP_VERSION; b[1] = proto === "tcp" ? NATPMP_OP_MAP_TCP : NATPMP_OP_MAP_UDP;
  b.writeUInt16BE(internalPort, 4); b.writeUInt16BE(externalPort, 6); b.writeUInt32BE(leaseSecs >>> 0, 8);
  return b;
}
export function parseNatPmpMapResponse(pkt: Buffer, proto: "tcp" | "udp"): { internalPort: number; externalPort: number; leaseSecs: number } | null {
  const expectedOp = 128 | (proto === "tcp" ? NATPMP_OP_MAP_TCP : NATPMP_OP_MAP_UDP);
  if (pkt.length < 16 || pkt[0] !== NATPMP_VERSION || pkt[1] !== expectedOp || pkt.readUInt16BE(2) !== 0) return null;
  return { internalPort: pkt.readUInt16BE(8), externalPort: pkt.readUInt16BE(10), leaseSecs: pkt.readUInt32BE(12) };
}

function writeIpv4MappedV6(buf: Buffer, offset: number, ipv4: string): boolean {
  const oct = parseDirectIpv4Octets(ipv4);
  if (!oct) return false;
  buf.fill(0, offset, offset + 10); buf[offset + 10] = 0xff; buf[offset + 11] = 0xff;
  buf[offset + 12] = oct[0]; buf[offset + 13] = oct[1]; buf[offset + 14] = oct[2]; buf[offset + 15] = oct[3];
  return true;
}
export function buildPcpMapRequest(clientIp: string, proto: "tcp" | "udp", internalPort: number, externalPort: number, leaseSecs: number, nonce: Uint8Array): Buffer {
  const b = Buffer.alloc(PCP_PACKET_BYTES);
  b[0] = PCP_VERSION; b[1] = PCP_OP_MAP; b.writeUInt32BE(leaseSecs >>> 0, 4); writeIpv4MappedV6(b, 8, clientIp);
  Buffer.from(nonce.subarray(0, 12)).copy(b, 24); b[36] = proto === "tcp" ? PCP_PROTO_TCP : PCP_PROTO_UDP;
  b.writeUInt16BE(internalPort, 40); b.writeUInt16BE(externalPort, 42); writeIpv4MappedV6(b, 44, "0.0.0.0");
  return b;
}
export function parsePcpMapResponse(pkt: Buffer, expectedNonce: Uint8Array): { externalIp: string; externalPort: number; internalPort: number; leaseSecs: number } | null {
  if (pkt.length < PCP_PACKET_BYTES || pkt[0] !== PCP_VERSION || pkt[1] !== (0x80 | PCP_OP_MAP) || pkt[3] !== 0) return null;
  if (Buffer.compare(pkt.subarray(24, 36), expectedNonce.subarray(0, 12)) !== 0 || pkt[54] !== 0xff || pkt[55] !== 0xff) return null;
  return { externalIp: `${pkt[56]}.${pkt[57]}.${pkt[58]}.${pkt[59]}`, internalPort: pkt.readUInt16BE(40), externalPort: pkt.readUInt16BE(42), leaseSecs: pkt.readUInt32BE(4) };
}

export function parseXmlTagValue(xml: string, tag: string): string | null {
  return new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([^<]{0,256})</(?:[\\w-]+:)?${tag}>`, "i").exec(xml)?.[1]?.trim() ?? null;
}
export function extractUpnpWanService(xml: string): { serviceType: string; controlUrl: string } | null {
  const serviceRe = /<service\b[^>]*>([\s\S]*?)<\/service>/gi;
  for (let m = serviceRe.exec(xml); m !== null; m = serviceRe.exec(xml)) {
    const svc = parseXmlTagValue(m[1] ?? "", "serviceType");
    if (!svc || !/^urn:schemas-upnp-org:service:WAN(?:IP|PPP)Connection:[12]$/i.test(svc)) continue;
    const ctrl = parseXmlTagValue(m[1] ?? "", "controlURL");
    if (ctrl) return { serviceType: svc, controlUrl: ctrl };
  }
  return null;
}
export function buildUpnpSoapEnvelope(serviceType: string, action: string, fields: Record<string, string | number>): string {
  const inner = Object.entries(fields).map(([k, v]) => `<${k}>${escapeXmlValue(String(v))}</${k}>`).join("");
  return `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${escapeXmlValue(serviceType)}">${inner}</u:${action}></s:Body></s:Envelope>`;
}

async function udpExchange(host: string, port: number, payload: Buffer, timeoutMs = PORTMAP_UDP_TIMEOUT_MS, bindAddress?: string): Promise<Buffer | null> {
  const sock = createSocket("udp4");
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (res: Buffer | null) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.close(); } catch { /* ignore */ } resolve(res); };
    const timer = setTimeout(() => finish(null), timeoutMs); timer.unref?.();
    sock.on("error", () => finish(null));
    sock.on("message", (msg) => finish(Buffer.from(msg)));
    sock.bind(0, bindAddress, () => sock.send(payload, port, host, (err) => { if (err) finish(null); }));
  });
}

async function fetchUpnpHttp(url: URL, opts: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number; maxBytes?: number }): Promise<{ status: number; body: string } | null> {
  const maxBytes = opts.maxBytes ?? UPNP_MAX_XML_BYTES;
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (res: { status: number; body: string } | null) => { if (!settled) { settled = true; resolve(res); } };
    const req = httpRequest(
      { hostname: url.hostname, port: url.port ? Number(url.port) : 80, path: `${url.pathname}${url.search}`, method: opts.method, headers: opts.headers, timeout: opts.timeoutMs ?? UPNP_HTTP_TIMEOUT_MS },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) { res.destroy(); finish(null); return; } // strictly forbid redirects
        const chunks: Buffer[] = []; let total = 0;
        res.on("data", (c: Buffer) => { total += c.length; if (total > maxBytes) { res.destroy(); finish(null); return; } chunks.push(c); });
        res.on("end", () => finish({ status, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", () => finish(null));
      },
    );
    req.on("timeout", () => { req.destroy(); finish(null); });
    req.on("error", () => finish(null));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function discoverSsdpLocations(opts: { ssdpHost: string; ssdpPort: number; bindAddress?: string; timeoutMs: number }): Promise<string[]> {
  const sock = createSocket("udp4"), found = new Set<string>();
  const targets = ["urn:schemas-upnp-org:device:InternetGatewayDevice:1", "urn:schemas-upnp-org:device:InternetGatewayDevice:2"];
  return await new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (settled) return; settled = true; clearTimeout(timer); try { sock.close(); } catch { /* ignore */ } resolve([...found]); };
    const timer = setTimeout(finish, opts.timeoutMs); timer.unref?.();
    sock.on("error", finish);
    sock.on("message", (msg) => {
      const m = /^location:\s*(.+)$/im.exec(msg.toString("utf8"));
      if (m?.[1]) { found.add(m[1].trim()); if (found.size >= MAX_SSDP_LOCATIONS) finish(); }
    });
    sock.bind(0, opts.bindAddress, () => {
      for (const st of targets) {
        sock.send(Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_MULTICAST_ADDR}:${SSDP_MULTICAST_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${st}\r\n\r\n`), opts.ssdpPort, opts.ssdpHost, () => {});
      }
    });
  });
}

export class RouterPortMapper {
  private readonly opts: RouterPortMapperOptions;
  private active: ActiveMapping | null = null;
  private renewTimer: NodeJS.Timeout | null = null;
  private renewedAt: number | null = null;
  private lastError: string | null = null;
  private stopped = false;

  constructor(opts: RouterPortMapperOptions) { this.opts = opts; }
  async start(): Promise<PortMapStatus> { this.stopped = false; await this.mapOnce(); if (!this.stopped) this.scheduleRenewal(); return this.getStatus(); }
  getMappedEndpoints(): DirectEndpoint[] { return this.active && isValidDirectPort(this.active.externalTcpPort) ? [{ host: this.active.externalIp, port: this.active.externalTcpPort, kind: "mapped_public" }] : []; }
  getMappedUdpEndpoint(): DirectUdpEndpoint | null { return this.active?.externalUdpPort && isValidDirectPort(this.active.externalUdpPort) ? { host: this.active.externalIp, port: this.active.externalUdpPort } : null; }
  getStatus(): PortMapStatus {
    return {
      protocol: this.active?.protocol ?? "none", externalIp: this.active?.externalIp ?? null, externalPort: this.active?.externalTcpPort ?? null,
      externalUdpPort: this.active?.externalUdpPort ?? null, leaseSecs: this.active?.leaseSecs ?? null, renewedAt: this.renewedAt, lastError: this.lastError,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.renewTimer) { clearTimeout(this.renewTimer); this.renewTimer = null; }
    const m = this.active; this.active = null;
    if (!m) return;
    const natPort = this.opts.natPmpPort ?? NATPMP_DEFAULT_PORT, pcpPort = this.opts.pcpPort ?? NATPMP_DEFAULT_PORT, timeoutMs = this.opts.udpTimeoutMs ?? PORTMAP_UDP_TIMEOUT_MS;
    const bindAddr = this.opts.allowTestLoopback ? undefined : m.localIp;
    if (m.protocol === "natpmp") {
      await udpExchange(m.gateway, natPort, buildNatPmpMapRequest("tcp", this.opts.tcpPort, 0, 0), timeoutMs, bindAddr);
      if (this.opts.udpPort && m.externalUdpPort) await udpExchange(m.gateway, natPort, buildNatPmpMapRequest("udp", this.opts.udpPort, 0, 0), timeoutMs, bindAddr);
    } else if (m.protocol === "pcp") {
      if (m.pcpTcpNonce) await udpExchange(m.gateway, pcpPort, buildPcpMapRequest(m.localIp, "tcp", this.opts.tcpPort, 0, 0, m.pcpTcpNonce), timeoutMs, bindAddr);
      if (this.opts.udpPort && m.pcpUdpNonce) await udpExchange(m.gateway, pcpPort, buildPcpMapRequest(m.localIp, "udp", this.opts.udpPort, 0, 0, m.pcpUdpNonce), timeoutMs, bindAddr);
    } else if (m.protocol === "upnp" && m.upnpControlUrl && m.upnpServiceType) {
      await this.upnpSoap(m.upnpControlUrl, m.upnpServiceType, "DeletePortMapping", { NewRemoteHost: "", NewExternalPort: m.externalTcpPort, NewProtocol: "TCP" });
      if (m.externalUdpPort) await this.upnpSoap(m.upnpControlUrl, m.upnpServiceType, "DeletePortMapping", { NewRemoteHost: "", NewExternalPort: m.externalUdpPort, NewProtocol: "UDP" });
    }
  }

  private scheduleRenewal(): void {
    if (this.renewTimer) { clearTimeout(this.renewTimer); this.renewTimer = null; }
    if (this.stopped || !this.active) return;
    const delayMs = Math.max(PORTMAP_MIN_RENEW_MS, Math.floor(this.active.leaseSecs * DIRECT_PORTMAP_RENEW_FRACTION * 1_000));
    this.renewTimer = setTimeout(() => { if (!this.stopped) void this.mapOnce().finally(() => this.scheduleRenewal()); }, delayMs);
    this.renewTimer.unref?.();
  }

  private acceptExternalIp(ip: string): boolean {
    if (!IPV4_RE.test(ip) || isFakeIpDirectHost(ip) || isLinkLocalDirectHost(ip)) return false;
    return this.opts.allowNonPublicExternalIpForTest ? true : isPublicRoutableIpv4(ip);
  }

  private async mapOnce(): Promise<void> {
    if (!isValidDirectPort(this.opts.tcpPort)) { this.lastError = "invalid tcpPort"; return; }
    const subnets = this.opts.lanSubnets ?? collectPhysicalLanSubnets();
    const detected = this.opts.gatewayIp
      ? { gateway: this.opts.gatewayIp, localIp: this.opts.localIp ?? subnets[0]?.address ?? "127.0.0.1" }
      : await detectDefaultLanGateway(subnets);
    if (this.stopped) return;
    if (!detected) { this.lastError = "no RFC1918 LAN gateway detected"; return; }
    if (!isRfc1918PrivateIpv4(detected.gateway) && !(this.opts.allowTestLoopback && isLoopbackDirectHost(detected.gateway))) {
      this.lastError = "rejected non-RFC1918 gateway"; return;
    }
    const lease = Math.max(MIN_PORTMAP_LEASE_SECS, Math.floor(this.opts.leaseSecs ?? DIRECT_PORTMAP_LEASE_SECS));
    const mapped = (await this.tryNatPmp(detected.gateway, detected.localIp, lease))
      ?? (this.stopped ? null : await this.tryPcp(detected.gateway, detected.localIp, lease))
      ?? (this.stopped ? null : await this.tryUpnp(detected.gateway, detected.localIp, lease, subnets));
    if (this.stopped) return;
    if (mapped) {
      this.active = mapped; this.renewedAt = Date.now(); this.lastError = null;
      this.opts.log?.(`port-map(${mapped.protocol}): mapped tcp:${mapped.externalTcpPort}${mapped.externalUdpPort ? ` udp:${mapped.externalUdpPort}` : ""}`);
    } else if (!this.lastError) this.lastError = "router did not respond to NAT-PMP, PCP v2, or UPnP-IGD";
  }

  private async tryNatPmp(gateway: string, localIp: string, lease: number): Promise<ActiveMapping | null> {
    const port = this.opts.natPmpPort ?? NATPMP_DEFAULT_PORT, timeoutMs = this.opts.udpTimeoutMs ?? PORTMAP_UDP_TIMEOUT_MS;
    const bindAddr = this.opts.allowTestLoopback ? undefined : localIp;
    const ext = parseNatPmpExternalAddrResponse((await udpExchange(gateway, port, buildNatPmpExternalAddrRequest(), timeoutMs, bindAddr)) ?? Buffer.alloc(0));
    if (!ext || !this.acceptExternalIp(ext.externalIp)) return null;
    const tcp = parseNatPmpMapResponse((await udpExchange(gateway, port, buildNatPmpMapRequest("tcp", this.opts.tcpPort, this.opts.tcpPort, lease), timeoutMs, bindAddr)) ?? Buffer.alloc(0), "tcp");
    if (!tcp || !isValidDirectPort(tcp.externalPort)) return null;
    let externalUdpPort: number | null = null;
    if (this.opts.udpPort && isValidDirectPort(this.opts.udpPort)) {
      const udp = parseNatPmpMapResponse((await udpExchange(gateway, port, buildNatPmpMapRequest("udp", this.opts.udpPort, this.opts.udpPort, lease), timeoutMs, bindAddr)) ?? Buffer.alloc(0), "udp");
      if (udp && isValidDirectPort(udp.externalPort)) externalUdpPort = udp.externalPort;
    }
    return { protocol: "natpmp", gateway, localIp, externalIp: ext.externalIp, externalTcpPort: tcp.externalPort, externalUdpPort, leaseSecs: Math.max(MIN_PORTMAP_LEASE_SECS, tcp.leaseSecs || lease) };
  }

  private async tryPcp(gateway: string, localIp: string, lease: number): Promise<ActiveMapping | null> {
    const port = this.opts.pcpPort ?? NATPMP_DEFAULT_PORT, timeoutMs = this.opts.udpTimeoutMs ?? PORTMAP_UDP_TIMEOUT_MS;
    const bindAddr = this.opts.allowTestLoopback ? undefined : localIp;
    const tcpNonce = this.active?.pcpTcpNonce ?? randomBytes(12);
    const tcp = parsePcpMapResponse((await udpExchange(gateway, port, buildPcpMapRequest(localIp, "tcp", this.opts.tcpPort, this.opts.tcpPort, lease, tcpNonce), timeoutMs, bindAddr)) ?? Buffer.alloc(0), tcpNonce);
    if (!tcp || !isValidDirectPort(tcp.externalPort) || !this.acceptExternalIp(tcp.externalIp)) return null;
    let externalUdpPort: number | null = null, pcpUdpNonce: Buffer | undefined;
    if (this.opts.udpPort && isValidDirectPort(this.opts.udpPort)) {
      pcpUdpNonce = this.active?.pcpUdpNonce ?? randomBytes(12);
      const udp = parsePcpMapResponse((await udpExchange(gateway, port, buildPcpMapRequest(localIp, "udp", this.opts.udpPort, this.opts.udpPort, lease, pcpUdpNonce), timeoutMs, bindAddr)) ?? Buffer.alloc(0), pcpUdpNonce);
      if (udp && isValidDirectPort(udp.externalPort)) externalUdpPort = udp.externalPort;
    }
    return { protocol: "pcp", gateway, localIp, externalIp: tcp.externalIp, externalTcpPort: tcp.externalPort, externalUdpPort, leaseSecs: Math.max(MIN_PORTMAP_LEASE_SECS, tcp.leaseSecs || lease), pcpTcpNonce: tcpNonce, pcpUdpNonce };
  }

  private async upnpSoapDetailed(
    controlUrl: URL,
    serviceType: string,
    action: string,
    fields: Record<string, string | number>,
  ): Promise<{ ok: boolean; status: number; body: string; errorCode: number | null }> {
    const body = buildUpnpSoapEnvelope(serviceType, action, fields);
    const res = await fetchUpnpHttp(controlUrl, {
      method: "POST",
      body,
      headers: {
        "Content-Type": 'text/xml; charset="utf-8"',
        "Content-Length": String(Buffer.byteLength(body, "utf8")),
        SOAPACTION: `"${serviceType}#${action}"`,
      },
    });
    if (!res) return { ok: false, status: 0, body: "", errorCode: null };
    const ok = res.status >= 200 && res.status < 300;
    const rawErr = ok ? null : parseXmlTagValue(res.body, "errorCode");
    const parsedErr = rawErr && /^\d+$/.test(rawErr) ? Number(rawErr) : null;
    return { ok, status: res.status, body: res.body, errorCode: parsedErr };
  }

  private async upnpSoap(controlUrl: URL, serviceType: string, action: string, fields: Record<string, string | number>): Promise<string | null> {
    const res = await this.upnpSoapDetailed(controlUrl, serviceType, action, fields);
    return res.ok ? res.body : null;
  }

  private async addUpnpPortWithRecovery(
    controlUrl: URL,
    serviceType: string,
    protocol: "TCP" | "UDP",
    internalPort: number,
    localIp: string,
    lease: number,
    description: string,
  ): Promise<{ externalPort: number; leaseSecs: number; reusedExisting?: boolean; permanentFallback?: boolean } | null> {
    const requestAdd = (extPort: number, leaseDuration: number) =>
      this.upnpSoapDetailed(controlUrl, serviceType, "AddPortMapping", {
        NewRemoteHost: "",
        NewExternalPort: extPort,
        NewProtocol: protocol,
        NewInternalPort: internalPort,
        NewInternalClient: localIp,
        NewEnabled: 1,
        NewPortMappingDescription: description,
        NewLeaseDuration: leaseDuration,
      });

    const first = await requestAdd(internalPort, lease);
    if (first.ok) return { externalPort: internalPort, leaseSecs: lease };

    if (first.errorCode === UPNP_ERR_ONLY_PERMANENT_LEASES) {
      const perm = await requestAdd(internalPort, UPNP_PERMANENT_LEASE_SECS);
      if (perm.ok) {
        return { externalPort: internalPort, leaseSecs: lease, permanentFallback: true };
      }
      if (perm.errorCode !== UPNP_ERR_CONFLICT_IN_MAPPING) return null;
    }

    if (first.errorCode === UPNP_ERR_CONFLICT_IN_MAPPING || first.errorCode === UPNP_ERR_ONLY_PERMANENT_LEASES) {
      const existing = await this.upnpSoapDetailed(controlUrl, serviceType, "GetSpecificPortMappingEntry", {
        NewRemoteHost: "",
        NewExternalPort: internalPort,
        NewProtocol: protocol,
      });
      if (existing.ok) {
        const ownerClient = parseXmlTagValue(existing.body, "NewInternalClient");
        const ownerPort = Number(parseXmlTagValue(existing.body, "NewInternalPort") ?? "");
        const ownerEnabled = parseXmlTagValue(existing.body, "NewEnabled");
        if (ownerClient === localIp && ownerPort === internalPort && ownerEnabled !== "0") {
          return { externalPort: internalPort, leaseSecs: lease, reusedExisting: true };
        }
      }
      for (let delta = 1; delta <= UPNP_CONFLICT_ALT_PORT_SPAN; delta += 1) {
        const altPort = internalPort + delta;
        if (!isValidDirectPort(altPort)) break;
        const alt = await requestAdd(altPort, lease);
        if (alt.ok) return { externalPort: altPort, leaseSecs: lease };
        if (alt.errorCode === UPNP_ERR_ONLY_PERMANENT_LEASES) {
          const altPerm = await requestAdd(altPort, UPNP_PERMANENT_LEASE_SECS);
          if (altPerm.ok) return { externalPort: altPort, leaseSecs: lease, permanentFallback: true };
        }
      }
    }
    return null;
  }

  private async tryUpnp(gateway: string, localIp: string, lease: number, subnets: readonly PhysicalLanSubnet[]): Promise<ActiveMapping | null> {
    const locations = await discoverSsdpLocations({
      ssdpHost: this.opts.ssdpHost ?? SSDP_MULTICAST_ADDR, ssdpPort: this.opts.ssdpPort ?? SSDP_MULTICAST_PORT,
      bindAddress: this.opts.allowTestLoopback ? undefined : localIp, timeoutMs: this.opts.ssdpTimeoutMs ?? PORTMAP_SSDP_TIMEOUT_MS,
    });
    const valOpts = { allowTestLoopback: this.opts.allowTestLoopback };
    for (const loc of locations) {
      const locUrl = validateSsdpLocationUrl(loc, subnets, valOpts);
      if (!locUrl) { this.lastError = "rejected unsafe SSDP LOCATION URL"; continue; }
      const desc = await fetchUpnpHttp(locUrl, { method: "GET" });
      if (!desc || desc.status < 200 || desc.status >= 300) continue;
      const wan = extractUpnpWanService(desc.body);
      if (!wan) continue;
      let resolvedCtrl: URL; try { resolvedCtrl = new URL(wan.controlUrl, locUrl); } catch { continue; }
      const safeCtrl = validateSsdpLocationUrl(resolvedCtrl.toString(), subnets, valOpts);
      if (!safeCtrl) { this.lastError = "rejected unsafe UPnP controlURL"; continue; }
      const extIp = parseXmlTagValue((await this.upnpSoap(safeCtrl, wan.serviceType, "GetExternalIPAddress", {})) ?? "", "NewExternalIPAddress");
      if (!extIp || !this.acceptExternalIp(extIp)) continue;
      const tcpMapped = await this.addUpnpPortWithRecovery(safeCtrl, wan.serviceType, "TCP", this.opts.tcpPort, localIp, lease, "Herdr Pocket Direct");
      if (!tcpMapped) continue;
      let externalUdpPort: number | null = null;
      if (this.opts.udpPort && isValidDirectPort(this.opts.udpPort)) {
        const udpMapped = await this.addUpnpPortWithRecovery(safeCtrl, wan.serviceType, "UDP", this.opts.udpPort, localIp, lease, "Herdr Pocket UDP");
        if (udpMapped) externalUdpPort = udpMapped.externalPort;
      }
      return {
        protocol: "upnp",
        gateway,
        localIp,
        externalIp: extIp,
        externalTcpPort: tcpMapped.externalPort,
        externalUdpPort,
        leaseSecs: tcpMapped.leaseSecs,
        upnpControlUrl: safeCtrl,
        upnpServiceType: wan.serviceType,
      };
    }
    return null;
  }
}
