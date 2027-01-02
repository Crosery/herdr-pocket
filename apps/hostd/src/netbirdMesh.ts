/**
 * Hostd NetBird / Overlay Mesh Discovery & Direct Endpoint Prioritization (`netbirdMesh.ts`).
 *
 * Identifies NetBird across Linux (`wt*`, `nb*`, `netbird*`), Windows (`NetBird*`, `wt*`), and
 * macOS (`utun*` matched against non-blocking cached `netbird status --json`), ranks direct
 * endpoints `[LAN -> NetBird P2P -> Tailscale P2P -> Mesh/WireGuard -> Private VPN -> Public]`
 * so corporate/proxy tunnels never starve NetBird out of the offer quota, and never blocks
 * `DirectServer.offer()` or spawns real subprocesses during unit tests.
 */
import { execFile } from "node:child_process";
import { isIPv4, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";
import {
  DIRECT_ENDPOINT_MIN_VPN_QUOTA,
  DIRECT_UDP_MAX_ENDPOINTS,
  compareDirectMeshProviderPriority,
  isCgnatVpnDirectHost,
  isIpv6UlaDirectHost,
  isLoopbackDirectHost,
  isNetBirdInterfaceName,
  isTailscaleInterfaceName,
  isValidDirectPort,
  isVpnDirectInterfaceName,
  type DirectEndpoint,
  type DirectMeshProvider,
} from "@herdr-pocket/protocol";

/** Subprocess timeout (ms) for background `netbird status --json` inspection. */
export const NETBIRD_STATUS_CMD_TIMEOUT_MS = 1_500;
/** Cache TTL (ms) for a valid connected `netbird status --json` snapshot. */
export const NETBIRD_STATUS_CACHE_TTL_MS = 30_000;
/** Negative cache TTL (ms) when `netbird` binary is absent or daemon is stopped. */
export const NETBIRD_STATUS_NEGATIVE_TTL_MS = 60_000;
/** Short retry TTL (ms) when a local CGNAT `100.64.0.0/10` interface exists but `netbird` daemon is still warming up. */
export const NETBIRD_STATUS_CGNAT_WARMUP_RETRY_MS = 10_000;
/** Upper stdout buffer cap (bytes) for `netbird status --json` on large multi-peer meshes. */
export const NETBIRD_STATUS_MAX_BUFFER_BYTES = 512 * 1024;
/** TCP keepalive idle probe interval (ms) enabled on direct server HTTP & WebSocket sockets. */
export const DIRECT_SERVER_TCP_KEEPALIVE_MS = 15_000;
/** HTTP/1.1 keep-alive timeout (ms) for direct multi-request reuse (ping/file/portal fetches). */
export const DIRECT_SERVER_HTTP_KEEPALIVE_TIMEOUT_MS = 65_000;
/** HTTP headers timeout (ms), strictly above keepAliveTimeout per Node.js HTTP guidelines. */
export const DIRECT_SERVER_HTTP_HEADERS_TIMEOUT_MS = 70_000;

/** Deterministic direct interface priority ladder (lower is preferred). */
export const HOST_DIRECT_PRIORITY = {
  PHYSICAL_LAN: 0,
  GENERIC_LAN: 1,
  NETBIRD_IPV4: 2,
  TAILSCALE_IPV4: 3,
  MESH_CGNAT_IPV4: 4,
  VPN_PRIVATE_IPV4: 5,
  MESH_IPV6_ULA: 6,
  PHYSICAL_PUBLIC: 7,
  OTHER: 8,
  VIRTUAL_BRIDGE: 100,
} as const;

const WIREGUARD_IFACE_RE = /^wg\d*$/i;
const ZEROTIER_IFACE_RE = /^zt\S*$/i;
const RFC1918_IPV4_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const TAILSCALE_ULA_PREFIX = "fd7a:115c:a1e0:";
const POSIX_NETBIRD_FALLBACK_BINS = [
  "netbird",
  "/usr/local/bin/netbird",
  "/opt/homebrew/bin/netbird",
  "/Applications/NetBird.app/Contents/MacOS/netbird",
  "/usr/bin/netbird",
] as const;

const WINDOWS_NETBIRD_FALLBACK_BINS = [
  "netbird",
  "C:\\Program Files\\NetBird\\netbird.exe",
  "C:\\Program Files (x86)\\NetBird\\netbird.exe",
] as const;

/** Resolves platform-appropriate NetBird CLI paths (including macOS `.app` bundle & Windows Program Files). */
export function resolveDefaultNetBirdBins(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? WINDOWS_NETBIRD_FALLBACK_BINS : POSIX_NETBIRD_FALLBACK_BINS;
}

/** True when any non-internal OS interface currently holds a CGNAT `100.64.0.0/10` address. */
export function hasActiveCgnatMeshInterface(nets: HostNetInterfaceMap = networkInterfaces()): boolean {
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      if ((entry.family === "IPv4" || entry.family === 4) && isCgnatVpnDirectHost(entry.address)) {
        return true;
      }
    }
  }
  return false;
}

export interface NetBirdStatusSnapshot {
  detected: boolean;
  connected: boolean;
  ipv4: string | null;
  ipv6: string | null;
  fqdn: string | null;
  daemonVersion: string | null;
  peersTotal: number;
  peersConnected: number;
  p2pPeersConnected: number;
  relayedPeersConnected: number;
  sampledAt: number;
}

export type NetBirdCommandRunner = (
  bin: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string | null>;

export type HostNetInterfaceMap = NodeJS.Dict<
  Array<{ address: string; family: string | number; internal?: boolean }>
>;

export interface RankedHostDirectCandidate {
  name: string;
  address: string;
  family: "IPv4" | "IPv6";
  rank: number;
  isVpnEntry: boolean;
  meshProvider?: DirectMeshProvider;
}

export interface HostInterfaceFilterHooks {
  isVirtualBridge: (name: string) => boolean;
  isPhysicalLan: (name: string) => boolean;
  isNonRoutable: (address: string) => boolean;
}

/** Strips optional `/prefix` CIDR suffix and brackets from an IP literal, validating IPv4/IPv6 syntax. */
export function stripCidrIp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\[+|\]+$/g, "");
  if (!trimmed) return null;
  const bare = trimmed.split("/")[0]?.split("%")[0]?.trim() ?? "";
  if (!bare) return null;
  if (isIPv4(bare)) return bare;
  if (isIPv6(bare)) return bare.toLowerCase();
  return null;
}

/** Pure parser for `netbird status --json` output across NetBird CLI versions. */
export function parseNetBirdStatusJson(raw: string, now = Date.now()): NetBirdStatusSnapshot | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(trimmed) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    parsed = obj as Record<string, unknown>;
  } catch {
    return null;
  }
  const rawV4 = stripCidrIp(parsed.netbirdIp);
  const ipv4 = rawV4 && isIPv4(rawV4) ? rawV4 : null;
  const rawV6 = stripCidrIp(parsed.netbirdIpv6 ?? parsed.netbirdIpV6);
  const ipv6 = rawV6 && isIPv6(rawV6) ? rawV6 : null;
  const fqdn = typeof parsed.fqdn === "string" && parsed.fqdn.trim() ? parsed.fqdn.trim() : null;
  const daemonVersion =
    typeof parsed.daemonVersion === "string" && parsed.daemonVersion.trim()
      ? parsed.daemonVersion.trim()
      : null;
  const mgmt = parsed.management as { connected?: unknown } | undefined;
  const sig = parsed.signal as { connected?: unknown } | undefined;
  const peers = parsed.peers as
    | {
        total?: unknown;
        connected?: unknown;
        details?: Array<{ status?: unknown; connectionType?: unknown }>;
      }
    | undefined;
  const peersTotal =
    typeof peers?.total === "number" && Number.isFinite(peers.total) ? Math.max(0, Math.floor(peers.total)) : 0;
  const peersConnected =
    typeof peers?.connected === "number" && Number.isFinite(peers.connected)
      ? Math.max(0, Math.floor(peers.connected))
      : 0;
  let p2pPeersConnected = 0;
  let relayedPeersConnected = 0;
  if (Array.isArray(peers?.details)) {
    for (const peer of peers.details) {
      if (!peer || typeof peer !== "object") continue;
      const connType = typeof peer.connectionType === "string" ? peer.connectionType.trim().toUpperCase() : "";
      if (connType === "P2P") p2pPeersConnected += 1;
      else if (connType === "RELAYED") relayedPeersConnected += 1;
    }
  }
  const mgmtConnected = mgmt?.connected === true;
  const sigConnected = sig?.connected === true;
  const daemonStatus = typeof parsed.daemonStatus === "string" ? parsed.daemonStatus.trim().toLowerCase() : "";
  const connected = Boolean(
    ipv4 && (mgmtConnected || sigConnected || peersConnected > 0 || daemonStatus === "connected"),
  );
  if (!ipv4 && !ipv6 && !daemonVersion && !fqdn) return null;
  return {
    detected: true,
    connected,
    ipv4,
    ipv6,
    fqdn,
    daemonVersion,
    peersTotal,
    peersConnected,
    p2pPeersConnected,
    relayedPeersConnected,
    sampledAt: now,
  };
}

/** Identifies the overlay mesh provider for a host interface + address pair. */
export function detectHostMeshProvider(
  ifaceName: string,
  address: string,
  netbird?: NetBirdStatusSnapshot | null,
): DirectMeshProvider | undefined {
  const cleanName = ifaceName.trim();
  const cleanAddr = address.trim().toLowerCase().split("%")[0] ?? "";
  if (netbird?.detected) {
    if (netbird.ipv4 && cleanAddr === netbird.ipv4.toLowerCase()) return "netbird";
    if (netbird.ipv6 && cleanAddr === netbird.ipv6.toLowerCase()) return "netbird";
  }
  if (isNetBirdInterfaceName(cleanName)) return "netbird";
  if (isTailscaleInterfaceName(cleanName) || cleanAddr.startsWith(TAILSCALE_ULA_PREFIX)) return "tailscale";
  if (WIREGUARD_IFACE_RE.test(cleanName)) return "wireguard";
  if (ZEROTIER_IFACE_RE.test(cleanName)) return "zerotier";
  if (isCgnatVpnDirectHost(cleanAddr) || isVpnDirectInterfaceName(cleanName)) return "vpn";
  return undefined;
}

/** Ranks one host interface address using the deterministic LAN -> NetBird -> Tailscale -> VPN -> Public ladder. */
export function rankHostDirectCandidate(
  name: string,
  address: string,
  family: "IPv4" | "IPv6",
  hooks: Pick<HostInterfaceFilterHooks, "isVirtualBridge" | "isPhysicalLan">,
  netbird?: NetBirdStatusSnapshot | null,
): { rank: number; isVpnEntry: boolean; meshProvider?: DirectMeshProvider } {
  if (hooks.isVirtualBridge(name)) {
    return { rank: HOST_DIRECT_PRIORITY.VIRTUAL_BRIDGE, isVpnEntry: false };
  }
  const meshProvider = detectHostMeshProvider(name, address, netbird);
  if (family === "IPv6") {
    if (meshProvider === "netbird" || meshProvider === "tailscale") {
      return { rank: HOST_DIRECT_PRIORITY.MESH_IPV6_ULA, isVpnEntry: true, meshProvider };
    }
    return { rank: HOST_DIRECT_PRIORITY.OTHER, isVpnEntry: false };
  }
  const physical = hooks.isPhysicalLan(name);
  const isPrivate = RFC1918_IPV4_RE.test(address);
  if (meshProvider === "netbird") {
    return { rank: HOST_DIRECT_PRIORITY.NETBIRD_IPV4, isVpnEntry: true, meshProvider };
  }
  if (meshProvider === "tailscale") {
    return { rank: HOST_DIRECT_PRIORITY.TAILSCALE_IPV4, isVpnEntry: true, meshProvider };
  }
  if (meshProvider === "wireguard" || meshProvider === "zerotier" || isCgnatVpnDirectHost(address)) {
    return {
      rank: HOST_DIRECT_PRIORITY.MESH_CGNAT_IPV4,
      isVpnEntry: true,
      meshProvider: meshProvider ?? "vpn",
    };
  }
  if (isPrivate) {
    if (physical) return { rank: HOST_DIRECT_PRIORITY.PHYSICAL_LAN, isVpnEntry: false };
    if (meshProvider) return { rank: HOST_DIRECT_PRIORITY.VPN_PRIVATE_IPV4, isVpnEntry: true, meshProvider };
    return { rank: HOST_DIRECT_PRIORITY.GENERIC_LAN, isVpnEntry: false };
  }
  if (meshProvider) return { rank: HOST_DIRECT_PRIORITY.VPN_PRIVATE_IPV4, isVpnEntry: true, meshProvider };
  if (physical) return { rank: HOST_DIRECT_PRIORITY.PHYSICAL_PUBLIC, isVpnEntry: false };
  return { rank: HOST_DIRECT_PRIORITY.OTHER, isVpnEntry: false };
}

function compareIfaceName(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function sortRankedCandidates(list: RankedHostDirectCandidate[]): RankedHostDirectCandidate[] {
  return list.sort(
    (a, b) =>
      a.rank - b.rank ||
      compareDirectMeshProviderPriority(a.meshProvider, b.meshProvider) ||
      compareIfaceName(a.name, b.name) ||
      a.address.localeCompare(b.address),
  );
}

/**
 * Collects quota-balanced direct candidates from `networkInterfaces()` + cached NetBird snapshot.
 * Preserves `DIRECT_ENDPOINT_MIN_VPN_QUOTA` with NetBird strictly prioritized ahead of generic
 * private VPN tunnels so multi-NIC / OpenVPN hosts never drop NetBird P2P endpoints.
 */
export function collectRankedHostDirectCandidates(
  nets: HostNetInterfaceMap = networkInterfaces(),
  hooks: HostInterfaceFilterHooks,
  opts?: {
    netbird?: NetBirdStatusSnapshot | null;
    includeMeshIpv6?: boolean;
    maxEntries?: number;
  },
): RankedHostDirectCandidate[] {
  const cap = Math.max(1, Math.floor(opts?.maxEntries ?? DIRECT_UDP_MAX_ENDPOINTS));
  const netbird = opts?.netbird ?? null;
  const includeMeshIpv6 = Boolean(opts?.includeMeshIpv6);
  const candidates: RankedHostDirectCandidate[] = [];

  for (const [name, entries] of Object.entries(nets)) {
    if (!entries || hooks.isVirtualBridge(name)) continue;
    for (const n of entries) {
      if (!n || n.internal) continue;
      const isV4 = n.family === "IPv4" || n.family === 4;
      const isV6 = n.family === "IPv6" || n.family === 6;
      if (!isV4 && !(includeMeshIpv6 && isV6)) continue;
      const bare = (n.address ?? "").trim().split("%")[0] ?? "";
      if (!bare || hooks.isNonRoutable(bare) || isLoopbackDirectHost(bare)) continue;
      if (isV6) {
        if (!isIpv6UlaDirectHost(bare)) continue;
        const provider = detectHostMeshProvider(name, bare, netbird);
        if (provider !== "netbird" && provider !== "tailscale") continue;
        candidates.push({
          name,
          address: bare.toLowerCase(),
          family: "IPv6",
          rank: HOST_DIRECT_PRIORITY.MESH_IPV6_ULA,
          isVpnEntry: true,
          meshProvider: provider,
        });
        continue;
      }
      const ranked = rankHostDirectCandidate(name, bare, "IPv4", hooks, netbird);
      candidates.push({
        name,
        address: bare,
        family: "IPv4",
        rank: ranked.rank,
        isVpnEntry: ranked.isVpnEntry,
        ...(ranked.meshProvider ? { meshProvider: ranked.meshProvider } : {}),
      });
    }
  }

  // If cached NetBird status reports a connected IPv4 not already present under an interface
  // (e.g. userspace TUN alias), include it directly so NetBird peers remain reachable.
  if (netbird?.connected && netbird.ipv4 && !hooks.isNonRoutable(netbird.ipv4)) {
    const v4 = netbird.ipv4;
    if (!candidates.some((c) => c.address.toLowerCase() === v4.toLowerCase())) {
      candidates.push({
        name: "netbird",
        address: v4,
        family: "IPv4",
        rank: HOST_DIRECT_PRIORITY.NETBIRD_IPV4,
        isVpnEntry: true,
        meshProvider: "netbird",
      });
    }
  }
  if (includeMeshIpv6 && netbird?.connected && netbird.ipv6 && isIpv6UlaDirectHost(netbird.ipv6)) {
    const v6 = netbird.ipv6.toLowerCase();
    if (!candidates.some((c) => c.address.toLowerCase() === v6)) {
      candidates.push({
        name: "netbird",
        address: v6,
        family: "IPv6",
        rank: HOST_DIRECT_PRIORITY.MESH_IPV6_ULA,
        isVpnEntry: true,
        meshProvider: "netbird",
      });
    }
  }

  sortRankedCandidates(candidates);
  const seen = new Set<string>();
  const unique: RankedHostDirectCandidate[] = [];
  for (const c of candidates) {
    const key = c.address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(c);
  }
  if (unique.length <= cap) return unique;

  const vpnEntries = unique.filter((c) => c.isVpnEntry);
  const vpnReserve = Math.min(vpnEntries.length, Math.min(DIRECT_ENDPOINT_MIN_VPN_QUOTA, cap > 1 ? cap - 1 : cap));
  const nonVpnBudget = Math.max(0, cap - vpnReserve);
  const picked = new Set<string>();
  const out: RankedHostDirectCandidate[] = [];
  const take = (c: RankedHostDirectCandidate) => {
    const key = c.address.toLowerCase();
    if (picked.has(key) || out.length >= cap) return;
    picked.add(key);
    out.push(c);
  };

  for (const c of unique) {
    if (out.length >= nonVpnBudget) break;
    if (c.isVpnEntry) continue;
    take(c);
  }
  for (let i = 0; i < vpnReserve; i += 1) take(vpnEntries[i]!);
  for (const c of unique) {
    if (out.length >= cap) break;
    take(c);
  }
  return sortRankedCandidates(out);
}

/** Converts ranked candidates into typed `DirectEndpoint[]` preserving `meshProvider` and `priority`. */
export function buildHostMeshDirectEndpoints(
  port: number,
  nets: HostNetInterfaceMap,
  hooks: HostInterfaceFilterHooks,
  netbird?: NetBirdStatusSnapshot | null,
): DirectEndpoint[] {
  if (!isValidDirectPort(port)) return [];
  return collectRankedHostDirectCandidates(nets, hooks, {
    netbird,
    includeMeshIpv6: true,
    maxEntries: DIRECT_UDP_MAX_ENDPOINTS,
  }).map((c) => ({
    host: c.address,
    port,
    kind: c.isVpnEntry ? "vpn" : RFC1918_IPV4_RE.test(c.address) ? "lan" : "public",
    ...(c.isVpnEntry && c.meshProvider ? { meshProvider: c.meshProvider } : {}),
    priority: c.rank,
  }));
}

function isAutoProbeDisabledByEnv(): boolean {
  if (process.env.HOSTD_DISABLE_NETBIRD_PROBE === "1") return true;
  if (process.env.NODE_ENV === "test") return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  return process.execArgv.some((arg) => arg === "--test" || arg.startsWith("--test-"));
}

async function defaultNetBirdCmdRunner(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string | null> {
  return await new Promise<string | null>((resolve) => {
    execFile(
      bin,
      [...args],
      { timeout: timeoutMs, maxBuffer: NETBIRD_STATUS_MAX_BUFFER_BYTES, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(typeof stdout === "string" && stdout.trim() ? stdout : null);
      },
    );
  });
}

export interface NetBirdStatusProbeOptions {
  enabled?: boolean;
  cacheTtlMs?: number;
  negativeTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
  runCmd?: NetBirdCommandRunner;
  bins?: readonly string[];
}

/**
 * Non-blocking cached NetBird CLI probe: `getCachedSnapshot()` is strictly synchronous O(1)
 * and kicks off at most one background `netbird status --json` refresh when stale.
 */
export class NetBirdStatusProbe {
  private readonly enabled: boolean;
  private readonly cacheTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly runCmd: NetBirdCommandRunner;
  private readonly bins: readonly string[];
  private readonly hasCgnatIface: () => boolean;
  private snapshot: NetBirdStatusSnapshot | null = null;
  private expiresAt = 0;
  private inflight: Promise<NetBirdStatusSnapshot | null> | null = null;
  private disposed = false;

  constructor(opts?: NetBirdStatusProbeOptions & { hasCgnatIface?: () => boolean }) {
    this.enabled = opts?.enabled ?? !isAutoProbeDisabledByEnv();
    this.cacheTtlMs = Math.max(1_000, Math.floor(opts?.cacheTtlMs ?? NETBIRD_STATUS_CACHE_TTL_MS));
    this.negativeTtlMs = Math.max(1_000, Math.floor(opts?.negativeTtlMs ?? NETBIRD_STATUS_NEGATIVE_TTL_MS));
    this.timeoutMs = Math.max(100, Math.floor(opts?.timeoutMs ?? NETBIRD_STATUS_CMD_TIMEOUT_MS));
    this.now = opts?.now ?? (() => Date.now());
    this.runCmd = opts?.runCmd ?? defaultNetBirdCmdRunner;
    this.bins = opts?.bins ?? resolveDefaultNetBirdBins();
    this.hasCgnatIface = opts?.hasCgnatIface ?? (() => hasActiveCgnatMeshInterface());
  }

  /** Returns the cached NetBird snapshot immediately without ever blocking; triggers background refresh if stale. */
  getCachedSnapshot(): NetBirdStatusSnapshot | null {
    if (this.disposed) return null;
    const t = this.now();
    if (this.enabled && !this.inflight && t >= this.expiresAt) {
      void this.refresh();
    }
    return this.snapshot;
  }

  /** Performs a single-flight asynchronous refresh of `netbird status --json`. */
  async refresh(): Promise<NetBirdStatusSnapshot | null> {
    if (this.disposed || !this.enabled) return this.snapshot;
    if (this.inflight) return this.inflight;
    const job = (async () => {
      let parsed: NetBirdStatusSnapshot | null = null;
      for (const bin of this.bins) {
        if (this.disposed) return null;
        const out = await this.runCmd(bin, ["status", "--json"], this.timeoutMs).catch(() => null);
        if (!out) continue;
        parsed = parseNetBirdStatusJson(out, this.now());
        if (parsed) break;
      }
      if (this.disposed) return null;
      const t = this.now();
      this.snapshot = parsed;
      const missTtl = !parsed?.connected && this.hasCgnatIface()
        ? Math.min(this.negativeTtlMs, NETBIRD_STATUS_CGNAT_WARMUP_RETRY_MS)
        : this.negativeTtlMs;
      this.expiresAt = t + (parsed?.connected ? this.cacheTtlMs : missTtl);
      return parsed;
    })().finally(() => {
      if (this.inflight === job) this.inflight = null;
    });
    this.inflight = job;
    return job;
  }

  dispose(): void {
    this.disposed = true;
    this.inflight = null;
  }
}
