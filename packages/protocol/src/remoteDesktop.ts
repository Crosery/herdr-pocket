/**
 * Open-Source & OS-Native External Remote Desktop Discovery & Mobile Launch SSOT.
 *
 * Shared across `hostd` (local service/port probe), `mobile` (1-tap client launch & pairing sheet),
 * and `desktop` (host capability view). Supports:
 * - Sunshine / Apollo (GPL-3.0 host) <-> Moonlight (iOS / Android client)
 * - RustDesk (AGPL-3.0 cross-platform direct IP / peer ID client, `rustdesk://`)
 * - System native Screen Sharing / VNC (`vnc://`, TCP 5900) and Windows RDP (`rdp://`, TCP 3389)
 */

/** NVHTTP HTTPS endpoint on Sunshine / Apollo hosts (server info, app list, launch). */
export const SUNSHINE_HTTPS_PORT = 47984;
/** NVHTTP HTTP endpoint on Sunshine / Apollo hosts (initial client PIN pairing). */
export const SUNSHINE_HTTP_PAIR_PORT = 47989;
/** Sunshine / Apollo local Web UI port for 4-digit PIN authorization. */
export const SUNSHINE_WEBUI_PORT = 47990;
/** Standard discovery port tuple probed on loopback for Sunshine / Apollo. */
export const SUNSHINE_DISCOVERY_PORTS = [
  SUNSHINE_HTTPS_PORT,
  SUNSHINE_HTTP_PAIR_PORT,
  SUNSHINE_WEBUI_PORT,
] as const;
/** RustDesk Direct IP access / local WebSocket port (TCP 21118). */
export const RUSTDESK_DIRECT_PORT = 21118;
/** Standard RFB / VNC & macOS Screen Sharing port (TCP 5900). */
export const VNC_DEFAULT_PORT = 5900;
/** Standard Microsoft Remote Desktop Protocol port (TCP 3389). */
export const RDP_DEFAULT_PORT = 3389;

/** iOS `LSApplicationQueriesSchemes` entries used for compliant mobile external handoff. */
export const REMOTE_DESKTOP_QUERY_SCHEMES = ["moonlight", "rustdesk", "vnc", "rdp"] as const;

export type ExternalRemoteDesktopId = "sunshine" | "rustdesk" | "vnc" | "rdp";

export type HostAddressKind = "lan" | "netbird" | "vpn" | "public";

export type RemoteAddressStrategy = "lan_first" | "vpn_first";

export interface HostPreferredAddress {
  address: string;
  kind: HostAddressKind;
  iface?: string;
}

export interface HostRemoteDesktopService {
  id: ExternalRemoteDesktopId;
  /** Detected software or OS service display name (e.g. "Sunshine", "Apollo", "RustDesk"). */
  name: string;
  /** License or origin tag (e.g. "GPL-3.0", "AGPL-3.0", "系统原生"). */
  license: string;
  installed: boolean;
  running: boolean;
  /** Active listening port or standard protocol default port. */
  port: number;
  /** Active listening ports confirmed on loopback during host probe. */
  activePorts?: number[];
  /** Optional plaintext RustDesk peer ID when readable from local config (never passwords). */
  peerId?: string;
  /** Optional pairing Web UI port (e.g. 47990 for Sunshine / Apollo). */
  webUiPort?: number;
  /** OS-tailored CLI command to install the host service when absent. */
  installCommand?: string;
  /** OS-tailored CLI command or system settings deep-link to start/enable the service. */
  enableCommand?: string;
}

export interface HostRemoteDesktopInfo {
  platform: string;
  /** Reachable non-loopback host addresses ranked with LAN and NetBird/mesh VPN visibility. */
  addresses: HostPreferredAddress[];
  /** Best overall direct-connect host address (LAN preferred, falls back to NetBird/VPN). */
  preferredAddress: string | null;
  /** Best NetBird / mesh VPN host address when present (for off-LAN access). */
  vpnAddress?: string | null;
  services: HostRemoteDesktopService[];
  probedAt: number;
}

export interface RemoteDesktopLaunchPlan {
  id: ExternalRemoteDesktopId;
  name: string;
  clientName: string;
  license: string;
  installed: boolean;
  running: boolean;
  port: number;
  activePorts: number[];
  selectedAddress: string | null;
  selectedAddressKind: HostAddressKind | null;
  /** Custom URL scheme ready for `Linking.openURL(...)` on iOS / Android. */
  launchUrl: string | null;
  /** Alternate direct-IP URL scheme (e.g. RustDesk direct IP when peerId is also known). */
  directLaunchUrl: string | null;
  /** Clean host/target string to copy to clipboard for manual paste into the client. */
  copyTarget: string | null;
  /** Optional pairing web console URL (e.g. `https://<host>:47990` for Sunshine / Apollo). */
  pairingUrl: string | null;
  /** Concise 1-step Chinese pairing / connection guide. */
  pairingGuide: string;
  installCommand: string | null;
  enableCommand: string | null;
  /** True when the host service is installed/running and we have a launchable client target. */
  readyToLaunch: boolean;
}

const PRIVATE_RFC1918_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const CGNAT_VPN_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const NETBIRD_IFACE_RE = /^(?:wt\d*|netbird[\w.-]*)$/i;
const GENERIC_VPN_IFACE_RE = /^(?:tailscale|wg|utun|tun|tap|zt|ipsec|ppp)/i;

/** Rejects loopback, unspecified, link-local, fake-IP TUN, and malformed addresses. */
export function isUsableRemoteHostAddress(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || /[\s/@?#[\]]/.test(trimmed)) return false;
  const bare = trimmed.includes("%") ? trimmed.slice(0, trimmed.indexOf("%")) : trimmed;
  if (!bare) return false;
  if (bare === "0.0.0.0" || bare === "::" || bare === "::0" || bare === "::1" || bare === "localhost") return false;
  if (bare.startsWith("127.") || bare.startsWith("::ffff:127.")) return false;
  if (bare.startsWith("169.254.") || bare.startsWith("198.18.") || bare.startsWith("198.19.")) return false;
  if (/^fe[89ab][0-9a-f]:/.test(bare)) return false;
  return true;
}

/** Classifies a host IP address into `lan`, `netbird`, `vpn`, or `public`. */
export function classifyHostAddressKind(address: string, iface?: string): HostAddressKind {
  const cleanIface = (iface ?? "").trim();
  const bare = address.trim().toLowerCase().split("%")[0] ?? "";
  if (NETBIRD_IFACE_RE.test(cleanIface)) return "netbird";
  if (CGNAT_VPN_RE.test(bare)) {
    return NETBIRD_IFACE_RE.test(cleanIface) ? "netbird" : "vpn";
  }
  if (GENERIC_VPN_IFACE_RE.test(cleanIface)) return "vpn";
  if (PRIVATE_RFC1918_RE.test(bare) || bare.startsWith("fd") || bare.startsWith("fc")) return "lan";
  return "public";
}

/** Formats `host:port`, bracketing IPv6 literals per RFC 3986. */
export function formatHostPortAuthority(address: string, port: number): string {
  const clean = address.trim().split("%")[0] ?? "";
  const host = clean.includes(":") && !clean.startsWith("[") ? `[${clean}]` : clean;
  return `${host}:${port}`;
}

function addressKindWeight(kind: HostAddressKind, strategy: RemoteAddressStrategy): number {
  if (strategy === "vpn_first") {
    switch (kind) {
      case "netbird": return 0;
      case "vpn": return 1;
      case "lan": return 2;
      case "public": return 3;
    }
  }
  switch (kind) {
    case "lan": return 0;
    case "netbird": return 1;
    case "vpn": return 2;
    case "public": return 3;
  }
}

/** Filters unusable addresses, deduplicates, and ranks by `lan_first` or `vpn_first`. */
export function rankHostPreferredAddresses(
  addresses: readonly HostPreferredAddress[],
  strategy: RemoteAddressStrategy = "lan_first",
): HostPreferredAddress[] {
  const valid = addresses
    .filter((entry) => entry && isUsableRemoteHostAddress(entry.address))
    .map((entry) => ({
      address: entry.address.trim().split("%")[0]!,
      kind: entry.kind,
      ...(entry.iface ? { iface: entry.iface } : {}),
    }));
  const ranked = valid
    .map((entry, idx) => ({ entry, idx, w: addressKindWeight(entry.kind, strategy) }))
    .sort((a, b) => a.w - b.w || a.idx - b.idx);
  const seen = new Set<string>();
  const out: HostPreferredAddress[] = [];
  for (const item of ranked) {
    if (seen.has(item.entry.address)) continue;
    seen.add(item.entry.address);
    out.push(item.entry);
  }
  return out;
}

/** Picks the optimal host address according to user/link preference (`lan_first` or `vpn_first`). */
export function selectPreferredRemoteHostAddress(
  info: Pick<HostRemoteDesktopInfo, "addresses" | "preferredAddress" | "vpnAddress"> | null | undefined,
  strategy: RemoteAddressStrategy = "lan_first",
): HostPreferredAddress | null {
  if (!info) return null;
  const ranked = rankHostPreferredAddresses(info.addresses ?? [], strategy);
  if (ranked.length > 0) return ranked[0]!;
  if (strategy === "vpn_first" && isUsableRemoteHostAddress(info.vpnAddress)) {
    return { address: info.vpnAddress!.trim(), kind: "vpn" };
  }
  if (isUsableRemoteHostAddress(info.preferredAddress)) {
    const addr = info.preferredAddress!.trim();
    return { address: addr, kind: classifyHostAddressKind(addr) };
  }
  if (isUsableRemoteHostAddress(info.vpnAddress)) {
    return { address: info.vpnAddress!.trim(), kind: "vpn" };
  }
  return null;
}

export function formatHostAddressKindLabel(kind: HostAddressKind | null): string {
  switch (kind) {
    case "lan": return "局域网直连";
    case "netbird": return "NetBird 组网";
    case "vpn": return "虚拟组网";
    case "public": return "公网地址";
    default: return "待检测地址";
  }
}

const SERVICE_SORT_ORDER: Readonly<Record<ExternalRemoteDesktopId, number>> = {
  sunshine: 0,
  rustdesk: 1,
  vnc: 2,
  rdp: 3,
};

/** Builds an actionable mobile launch URL, copyable target, and 1-step pairing guide for one service. */
export function buildRemoteDesktopLaunchPlan(
  service: HostRemoteDesktopService,
  info: Pick<HostRemoteDesktopInfo, "addresses" | "preferredAddress" | "vpnAddress"> | null | undefined,
  opts?: { strategy?: RemoteAddressStrategy; addressOverride?: string | null },
): RemoteDesktopLaunchPlan {
  const strategy = opts?.strategy ?? "lan_first";
  const overrideAddr = isUsableRemoteHostAddress(opts?.addressOverride) ? opts!.addressOverride!.trim() : null;
  const picked = overrideAddr
    ? { address: overrideAddr, kind: classifyHostAddressKind(overrideAddr) }
    : selectPreferredRemoteHostAddress(info, strategy);
  const hostAddr = picked?.address ?? null;
  const activePorts = Array.isArray(service.activePorts)
    ? [...new Set(service.activePorts.filter((p) => Number.isInteger(p) && p > 0 && p <= 65535))].sort((a, b) => a - b)
    : [];
  const port = Number.isInteger(service.port) && service.port > 0 ? service.port : (
    service.id === "sunshine"
      ? SUNSHINE_HTTPS_PORT
      : service.id === "rustdesk"
        ? RUSTDESK_DIRECT_PORT
        : service.id === "vnc"
          ? VNC_DEFAULT_PORT
          : RDP_DEFAULT_PORT
  );

  if (service.id === "sunshine") {
    const webUiPort = service.webUiPort && service.webUiPort > 0 ? service.webUiPort : SUNSHINE_WEBUI_PORT;
    const pairingUrl = hostAddr ? `https://${formatHostPortAuthority(hostAddr, webUiPort)}` : null;
    const copyTarget = hostAddr;
    const launchUrl = "moonlight://";
    const pairingGuide = hostAddr
      ? `点「一键唤起 Moonlight」后点右上角「+」填入 ${hostAddr}，再打开配对页 ${pairingUrl} 输入 4 位 PIN 码即可低延迟串流。`
      : "在手机安装 Moonlight 客户端，输入电脑局域网或虚拟组网地址并完成 4 位 PIN 码配对即可。";
    return {
      id: "sunshine",
      name: service.name || "Sunshine",
      clientName: "Moonlight",
      license: service.license || "GPL-3.0",
      installed: service.installed,
      running: service.running,
      port,
      activePorts,
      selectedAddress: hostAddr,
      selectedAddressKind: picked?.kind ?? null,
      launchUrl,
      directLaunchUrl: null,
      copyTarget,
      pairingUrl,
      pairingGuide,
      installCommand: service.installCommand ?? null,
      enableCommand: service.enableCommand ?? null,
      readyToLaunch: service.running || (service.installed && Boolean(hostAddr)),
    };
  }

  if (service.id === "rustdesk") {
    const cleanPeerId = typeof service.peerId === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(service.peerId.trim())
      ? service.peerId.trim()
      : null;
    const hostPort = hostAddr ? formatHostPortAuthority(hostAddr, port) : null;
    const directLaunchUrl = hostPort ? `rustdesk://${hostPort}` : null;
    const launchUrl = cleanPeerId
      ? `rustdesk://${encodeURIComponent(cleanPeerId)}`
      : (directLaunchUrl ?? "rustdesk://");
    const copyTarget = cleanPeerId ?? hostPort;
    const pairingGuide = cleanPeerId
      ? `已识别本机 ID（${cleanPeerId}），点击一键唤起 RustDesk 直连；若使用局域网直连，请在电脑端 RustDesk 安全设置开启「允许 IP 直接访问」（端口 ${port}）。`
      : hostPort
        ? `点击一键唤起 RustDesk 直连 ${hostPort}；首次使用请在电脑端 RustDesk「设置 → 安全」开启「允许 IP 直接访问」。`
        : "安装并启动 RustDesk 后，在安全设置开启「允许 IP 直接访问」即可一键直连。";
    return {
      id: "rustdesk",
      name: service.name || "RustDesk",
      clientName: "RustDesk",
      license: service.license || "AGPL-3.0",
      installed: service.installed,
      running: service.running,
      port,
      activePorts,
      selectedAddress: hostAddr,
      selectedAddressKind: picked?.kind ?? null,
      launchUrl,
      directLaunchUrl,
      copyTarget,
      pairingUrl: null,
      pairingGuide,
      installCommand: service.installCommand ?? null,
      enableCommand: service.enableCommand ?? null,
      readyToLaunch: service.running || Boolean(cleanPeerId) || (service.installed && Boolean(hostAddr)),
    };
  }

  if (service.id === "vnc") {
    const authority = hostAddr ? formatHostPortAuthority(hostAddr, port) : null;
    const launchUrl = authority ? `vnc://${authority}` : null;
    const pairingGuide = authority
      ? `一键唤起 VNC 客户端直连 ${authority}（兼容 RealVNC / Screens / Jump Desktop），使用电脑系统账号登录即可。`
      : "在电脑开启系统「屏幕共享 / VNC」（端口 5900），手机端 VNC 客户端输入电脑地址即可连接。";
    return {
      id: "vnc",
      name: service.name || "屏幕共享 (VNC)",
      clientName: "VNC 客户端",
      license: service.license || "系统原生",
      installed: service.installed,
      running: service.running,
      port,
      activePorts,
      selectedAddress: hostAddr,
      selectedAddressKind: picked?.kind ?? null,
      launchUrl,
      directLaunchUrl: launchUrl,
      copyTarget: launchUrl ?? authority,
      pairingUrl: null,
      pairingGuide,
      installCommand: service.installCommand ?? null,
      enableCommand: service.enableCommand ?? null,
      readyToLaunch: service.running && Boolean(launchUrl),
    };
  }

  // rdp
  const authority = hostAddr ? formatHostPortAuthority(hostAddr, port) : null;
  const launchUrl = authority ? `rdp://full%20address=s:${encodeURIComponent(authority)}` : null;
  const pairingGuide = authority
    ? `一键唤起 Windows App / Microsoft Remote Desktop 直连 ${authority}，使用 Windows 账号登录即可流畅操作。`
    : "在 Windows「设置 → 系统 → 远程桌面」开启后，手机端安装 Windows App 即可通过 RDP 直连。";
  return {
    id: "rdp",
    name: service.name || "Windows 远程桌面 (RDP)",
    clientName: "Windows App (RDP)",
    license: service.license || "系统原生",
    installed: service.installed,
    running: service.running,
    port,
    activePorts,
    selectedAddress: hostAddr,
    selectedAddressKind: picked?.kind ?? null,
    launchUrl,
    directLaunchUrl: launchUrl,
    copyTarget: authority,
    pairingUrl: null,
    pairingGuide,
    installCommand: service.installCommand ?? null,
    enableCommand: service.enableCommand ?? null,
    readyToLaunch: service.running && Boolean(launchUrl),
  };
}

/** Builds and ranks all mobile remote desktop launch plans (running first, then installed, then Sunshine -> RustDesk -> VNC -> RDP). */
export function buildAllRemoteDesktopLaunchPlans(
  info: HostRemoteDesktopInfo | null | undefined,
  opts?: { strategy?: RemoteAddressStrategy; addressOverride?: string | null },
): RemoteDesktopLaunchPlan[] {
  if (!info || !Array.isArray(info.services) || info.services.length === 0) return [];
  return info.services
    .map((svc) => buildRemoteDesktopLaunchPlan(svc, info, opts))
    .sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      if (a.installed !== b.installed) return a.installed ? -1 : 1;
      return SERVICE_SORT_ORDER[a.id] - SERVICE_SORT_ORDER[b.id];
    });
}
