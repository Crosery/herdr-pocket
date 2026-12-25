/**
 * Global Unicast IPv6 Direct Endpoint Discovery (`2000::/3`) & OS Firewall Diagnostics.
 *
 * Collects up to `DIRECT_IPV6_MAX_ADDRS` (4) global unicast IPv6 addresses while excluding
 * link-local (`fe80::/10`), ULA (`fc00::/7`), loopback (`::1`), multicast (`ff00::/8`),
 * IPv4-mapped (`::ffff:0:0/96`), and virtual/VPN bridge interfaces.
 */
import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import {
  DIRECT_IPV6_MAX_ADDRS,
  isValidDirectPort,
  type DirectEndpoint,
} from "@herdr-pocket/protocol";
import { isPhysicalLanInterface, isVirtualBridgeInterface } from "./direct.ts";

const TUN_OR_VPN_IFACE_RE = /^(?:utun|tun|tap|tailscale|wg|zt|ppp|ipsec|wsl|vethernet)/i;
const FIREWALL_CMD_TIMEOUT_MS = 2_000;
const GLOBAL_UNICAST_V6_MASK = 0xe000;
const GLOBAL_UNICAST_V6_PREFIX = 0x2000;

/** Parses the first 16-bit hextet of a canonical or compressed IPv6 literal, or returns `null`. */
export function parseIpv6FirstHextet(raw: string): number | null {
  const clean = raw.trim().toLowerCase().replace(/^\[+|\]+$/g, "").split("%")[0] ?? "";
  if (!clean || !clean.includes(":") || clean.includes(".")) return null;
  if (clean.startsWith("::")) return 0;
  const parts = clean.split(":");
  if (parts.length < 2 || parts.length > 8) return null;
  const first = parts[0] ?? "";
  if (!/^[0-9a-f]{1,4}$/.test(first)) return null;
  // Validate remaining non-empty segments are hex hextets and at most one `::` compression exists.
  const doubleColonCount = clean.split("::").length - 1;
  if (doubleColonCount > 1) return null;
  for (const seg of parts) {
    if (seg === "") continue;
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
  }
  return Number.parseInt(first, 16);
}

/**
 * True strictly for globally routable unicast IPv6 (`2000::/3`, first hextet `0x2000..0x3fff`).
 * Excludes link-local (`fe80::/10`), ULA (`fc00::/7`), loopback (`::1`), unspecified (`::`),
 * multicast (`ff00::/8`), and IPv4-mapped (`::ffff:0:0/96`) addresses.
 */
export function isGlobalUnicastIpv6(raw: string): boolean {
  const first = parseIpv6FirstHextet(raw);
  if (first === null) return false;
  return (first & GLOBAL_UNICAST_V6_MASK) === GLOBAL_UNICAST_V6_PREFIX;
}

export function isExcludedIpv6Interface(name: string): boolean {
  const clean = name.trim().toLowerCase();
  if (!clean) return true;
  if (isVirtualBridgeInterface(clean)) return true;
  return TUN_OR_VPN_IFACE_RE.test(clean);
}

/**
 * Collects up to `maxAddrs` (default 4) global unicast IPv6 addresses (`2000::/3`),
 * prioritizing physical Ethernet/Wi-Fi interfaces and excluding virtual/VPN adapters.
 */
export function collectGlobalIpv6Addrs(
  nets: NodeJS.Dict<Array<{ address: string; family: string | number; internal?: boolean }>> = networkInterfaces(),
  maxAddrs = DIRECT_IPV6_MAX_ADDRS,
): string[] {
  const cap = Math.max(1, Math.min(DIRECT_IPV6_MAX_ADDRS, Math.floor(maxAddrs)));
  const candidates: Array<{ name: string; address: string; physical: boolean }> = [];
  for (const [name, entries] of Object.entries(nets)) {
    if (!entries || isExcludedIpv6Interface(name)) continue;
    const physical = isPhysicalLanInterface(name);
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      if (!(entry.family === "IPv6" || entry.family === 6)) continue;
      const addr = entry.address.trim().replace(/^\[+|\]+$/g, "").split("%")[0] ?? "";
      if (!isGlobalUnicastIpv6(addr)) continue;
      candidates.push({ name, address: addr.toLowerCase(), physical });
    }
  }
  candidates.sort((a, b) => {
    if (a.physical !== b.physical) return a.physical ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) ||
      a.address.localeCompare(b.address);
  });
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    if (seen.has(c.address)) continue;
    seen.add(c.address);
    out.push(c.address);
    if (out.length >= cap) break;
  }
  return out;
}

/** Builds typed direct endpoints (`kind: "public"`) for globally routable IPv6 addresses. */
export function buildIpv6DirectEndpoints(
  port: number,
  nets?: NodeJS.Dict<Array<{ address: string; family: string | number; internal?: boolean }>>,
): DirectEndpoint[] {
  if (!isValidDirectPort(port)) return [];
  return collectGlobalIpv6Addrs(nets, DIRECT_IPV6_MAX_ADDRS).map((host) => ({
    host,
    port,
    kind: "public" as const,
  }));
}

export type FirewallDiagStatus = "open" | "blocking" | "stealth" | "unknown";

export interface FirewallDiagnosticResult {
  platform: string;
  status: FirewallDiagStatus;
  blockingInbound: boolean;
  stealthMode: boolean;
  summaryZh: string;
  adviceZh: string;
}

export type FirewallCmdRunner = (cmd: string, args: readonly string[]) => Promise<string>;

async function defaultFirewallCmdRunner(cmd: string, args: readonly string[]): Promise<string> {
  return await new Promise((resolve) => {
    execFile(cmd, [...args], { timeout: FIREWALL_CMD_TIMEOUT_MS, maxBuffer: 32 * 1024 }, (err, stdout, stderr) => {
      if (err) resolve(String(stdout ?? "") || String(stderr ?? ""));
      else resolve(String(stdout ?? ""));
    });
  });
}

/** Parses macOS/Linux/Windows OS firewall command output into deterministic Chinese diagnostics. */
export function parseFirewallDiagnosticOutput(
  platform: string,
  outputs: { primary: string; secondary?: string },
): FirewallDiagnosticResult {
  const p = outputs.primary.toLowerCase();
  const s = (outputs.secondary ?? "").toLowerCase();

  if (platform === "darwin") {
    const enabled = p.includes("enabled") || p.includes("state = 1") || p.includes("state = 2");
    const blockAll = p.includes("block all incoming") || p.includes("state = 2");
    const stealth = s.includes("stealth mode enabled") || s.includes("mode is on");
    if (blockAll) {
      return {
        platform,
        status: "blocking",
        blockingInbound: true,
        stealthMode: stealth,
        summaryZh: "macOS 防火墙已开启「阻止所有传入连接」",
        adviceZh: "请在「系统设置 › 网络 › 防火墙」中放行 Herdr Pocket 直连端口",
      };
    }
    if (stealth) {
      return {
        platform,
        status: "stealth",
        blockingInbound: enabled,
        stealthMode: true,
        summaryZh: "macOS 防火墙隐身模式已开启，可能静默丢弃直连探测包",
        adviceZh: "建议在系统防火墙选项中关闭隐身模式或允许本机直连服务入站",
      };
    }
    if (enabled) {
      return {
        platform,
        status: "open",
        blockingInbound: false,
        stealthMode: false,
        summaryZh: "macOS 防火墙已开启（常规放行模式）",
        adviceZh: "若无法局域网或 IPv6 直连，请确认防火墙列表已允许传入连接",
      };
    }
    return {
      platform,
      status: "open",
      blockingInbound: false,
      stealthMode: false,
      summaryZh: "macOS 防火墙未拦截传入直连",
      adviceZh: "当前系统防火墙允许直连入站",
    };
  }

  if (platform === "linux") {
    const ufwActive = /status:\s*active/.test(p);
    const ufwDeny = /default:\s*deny\s*\(incoming\)/.test(p);
    const fwRunning = s.trim() === "running";
    if (ufwActive && ufwDeny) {
      return {
        platform,
        status: "blocking",
        blockingInbound: true,
        stealthMode: false,
        summaryZh: "Linux UFW 防火墙默认拒绝入站连接",
        adviceZh: "请放行本机直连端口（TCP/UDP）以启用局域网与 IPv6 直连",
      };
    }
    if (ufwActive || fwRunning) {
      return {
        platform,
        status: "open",
        blockingInbound: false,
        stealthMode: false,
        summaryZh: "Linux 防火墙运行中",
        adviceZh: "若直连超时，请检查本机直连端口入站规则",
      };
    }
    return {
      platform,
      status: "open",
      blockingInbound: false,
      stealthMode: false,
      summaryZh: "Linux 防火墙未拦截入站直连",
      adviceZh: "当前入站链路通畅",
    };
  }

  if (platform === "win32") {
    const anyOn = /state\s+on/.test(p);
    if (anyOn) {
      return {
        platform,
        status: "blocking",
        blockingInbound: true,
        stealthMode: false,
        summaryZh: "Windows Defender 防火墙已启用",
        adviceZh: "请在 Windows 防火墙中允许 Herdr Pocket 通过专用/公用网络入站",
      };
    }
    if (/state\s+off/.test(p)) {
      return {
        platform,
        status: "open",
        blockingInbound: false,
        stealthMode: false,
        summaryZh: "Windows 防火墙未开启",
        adviceZh: "当前允许直连入站",
      };
    }
  }

  return {
    platform,
    status: "unknown",
    blockingInbound: false,
    stealthMode: false,
    summaryZh: "无法读取系统防火墙状态",
    adviceZh: "如遇直连失败，请检查本机防火墙入站放行规则",
  };
}

/** Runs non-destructive OS firewall diagnostics to explain inbound direct-connection blocks. */
export async function diagnoseOsFirewall(opts?: {
  platform?: string;
  runCmd?: FirewallCmdRunner;
}): Promise<FirewallDiagnosticResult> {
  const platform = opts?.platform ?? process.platform;
  const run = opts?.runCmd ?? defaultFirewallCmdRunner;
  try {
    if (platform === "darwin") {
      const [primary, secondary] = await Promise.all([
        run("/usr/libexec/ApplicationFirewall/socketfilterfw", ["--getglobalstate"]),
        run("/usr/libexec/ApplicationFirewall/socketfilterfw", ["--getstealthmode"]),
      ]);
      return parseFirewallDiagnosticOutput(platform, { primary, secondary });
    }
    if (platform === "linux") {
      const [primary, secondary] = await Promise.all([
        run("ufw", ["status", "verbose"]),
        run("firewall-cmd", ["--state"]),
      ]);
      return parseFirewallDiagnosticOutput(platform, { primary, secondary });
    }
    if (platform === "win32") {
      const primary = await run("netsh", ["advfirewall", "show", "allprofiles", "state"]);
      return parseFirewallDiagnosticOutput(platform, { primary });
    }
  } catch {
    // Fall through to unknown diagnostic safely.
  }
  return parseFirewallDiagnosticOutput(platform, { primary: "" });
}
