/**
 * Pure UI helper functions for Mobile V3 redesign & occlusion fixes (v0.3.19):
 * - Semantic relay / LAN / Cloudflare Tunnel / Demo mode classification (`classifyMobileServerMode`)
 * - Semantic agent status styling using active theme tokens (`resolveMobileAgentStatusStyle`)
 * - Chat floating scroll-to-top / scroll-to-bottom capsule visibility (`resolveMobileScrollFabVisibility`)
 *
 * Kept free of React Native runtime imports so every helper is directly unit-testable in Node.
 */
import type { AgentStatus } from "@herdr-pocket/protocol";
import { ensureReadable } from "./ansi.ts";

export type MobileServerMode = "lan" | "cloudflare" | "relay" | "demo" | "none";

export interface MobileServerModeInfo {
  mode: MobileServerMode;
  label: string;
  shortLabel: string;
  description: string;
  icon: "lan" | "cloud-outline" | "server-network" | "play-circle-outline" | "link-off";
}

function parseServerEndpointSafe(raw: string): { host: string; searchAndHash: string } {
  const trimmed = raw.trim();
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  try {
    const u = new URL(candidate);
    const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    return {
      host,
      searchAndHash: `${u.search}${u.hash}`.toLowerCase(),
    };
  } catch {
    const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const queryIdx = withoutScheme.search(/[?#]/);
    const searchAndHash = queryIdx >= 0 ? withoutScheme.slice(queryIdx).toLowerCase() : "";
    const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? "";
    const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
    let host = hostPort;
    if (host.startsWith("[")) {
      const end = host.indexOf("]");
      host = end > 0 ? host.slice(1, end) : host.slice(1);
    } else {
      const firstColon = host.indexOf(":");
      const lastColon = host.lastIndexOf(":");
      if (firstColon !== -1 && firstColon === lastColon) {
        host = host.slice(0, firstColon);
      }
    }
    return {
      host: host.replace(/\.+$/, "").toLowerCase(),
      searchAndHash,
    };
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv4Octets(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 10) return true; // RFC1918 10.0.0.0/8
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 169 && b === 254) return true; // IPv4 link-local
  return false;
}

function isLanOrLocalHost(host: string): boolean {
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isPrivateIpv4Octets(ipv4);
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice(7);
    const mappedDotted = parseIpv4Octets(mapped);
    if (mappedDotted) return isPrivateIpv4Octets(mappedDotted);
    const hexParts = mapped.split(":");
    if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/i.test(hexParts[0]!) && /^[0-9a-f]{1,4}$/i.test(hexParts[1]!)) {
      const hi = parseInt(hexParts[0]!, 16);
      const lo = parseInt(hexParts[1]!, 16);
      return isPrivateIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    }
  }
  if (host.includes(":")) {
    const firstHextet = host.split(":", 1)[0] ?? "";
    if (/^(?:fc|fd)[0-9a-f]{2}$/i.test(firstHextet)) return true;
    if (/^fe[89ab][0-9a-f]$/i.test(firstHextet)) return true;
  }
  return false;
}

function isCloudflareTunnelHost(host: string, searchAndHash: string): boolean {
  if (
    host === "trycloudflare.com" ||
    host.endsWith(".trycloudflare.com") ||
    host === "cfargotunnel.com" ||
    host.endsWith(".cfargotunnel.com") ||
    host === "cloudflareaccess.com" ||
    host.endsWith(".cloudflareaccess.com") ||
    host.includes("cloudflare")
  ) {
    return true;
  }
  if (searchAndHash && /(?:cloudflare|cf-?tunnel)/i.test(searchAndHash)) {
    return true;
  }
  return false;
}

/**
 * Classifies a configured server endpoint into a human-friendly semantic mode
 * (`lan` / `cloudflare` / `relay` / `demo` / `none`) without exposing raw hostnames or private IPs.
 */
export function classifyMobileServerMode(server: string | null | undefined): MobileServerModeInfo {
  const raw = typeof server === "string" ? server.trim() : "";
  if (!raw) {
    return {
      mode: "none",
      label: "未连接服务",
      shortLabel: "连接服务",
      description: "尚未连接中转或局域网服务",
      icon: "link-off",
    };
  }
  if (raw.toLowerCase().startsWith("mock://")) {
    return {
      mode: "demo",
      label: "演示模式",
      shortLabel: "演示模式",
      description: "本地演示环境，可随时切换为真实服务",
      icon: "play-circle-outline",
    };
  }
  const { host, searchAndHash } = parseServerEndpointSafe(raw);
  if (isCloudflareTunnelHost(host, searchAndHash)) {
    return {
      mode: "cloudflare",
      label: "CF 隧道",
      shortLabel: "CF 隧道",
      description: "通过 Cloudflare Tunnel 穿透公网连接",
      icon: "cloud-outline",
    };
  }
  if (isLanOrLocalHost(host)) {
    return {
      mode: "lan",
      label: "局域网服务",
      shortLabel: "局域网服务",
      description: "直连局域网内中继服务，低延迟零公网依赖",
      icon: "lan",
    };
  }
  return {
    mode: "relay",
    label: "云端中继",
    shortLabel: "云端中继",
    description: "独立公网中继服务器，支持跨网络互联",
    icon: "server-network",
  };
}

// ---------------------------------------------------------------------------
// Semantic Agent Status Styling (IMG_0306)
// ---------------------------------------------------------------------------

export type MobileSemanticAgentStatus = "error" | "blocked" | "working" | "done" | "idle" | "unknown" | "offline";

export interface MobileStatusPaletteSlice {
  error: string;
  errorContainer: string;
  errorBorder: string;
  warn: string;
  warnContainer: string;
  sky: string;
  skyContainer: string;
  mint: string;
  mintContainer: string;
  idle: string;
  idleContainer: string;
  divider: string;
  faint: string;
  muted: string;
}

export interface MobileAgentStatusStyle {
  tone: "error" | "blocked" | "working" | "done" | "idle" | "offline";
  dot: string;
  fg: string;
  bg: string;
  border: string;
}

const HEX6_RE = /^#[0-9a-fA-F]{6}$/;

function readableOnBg(fg: string, bg: string): string {
  const fg6 = fg.trim().slice(0, 7);
  const bg6 = bg.trim().slice(0, 7);
  if (HEX6_RE.test(fg6) && HEX6_RE.test(bg6)) {
    return ensureReadable(fg6, bg6);
  }
  return fg;
}

/**
 * Resolves the semantic status key for an agent row, prioritizing offline and errored
 * states before `blocked` / `working` / `done` / `idle` so crashed agents never appear blue or black.
 * Aligned with Desktop `ShellSidebar.tsx`: ONLY unread `status === "done"` shows `"done"`;
 * viewed sessions (`status === "idle"`, even with `lastTurnDone: true`) remain `"idle"`.
 */
export function resolveMobileAgentStatusKey(
  agent: { status: AgentStatus; errored?: boolean; subagentsWorking?: number; isShell?: boolean; lastTurnDone?: boolean },
  online: boolean,
): MobileSemanticAgentStatus {
  if (!online) return "offline";
  if (agent.errored) return "error";
  if (agent.status === "blocked") return "blocked";
  if (agent.status === "working" || (agent.subagentsWorking ?? 0) > 0) return "working";
  return agent.status;
}

/**
 * Maps a semantic agent status to crisp, WCAG-AA-readable theme palette tokens
 * for avatar status dots and status pills in both light and dark themes.
 */
export function resolveMobileAgentStatusStyle(
  status: MobileSemanticAgentStatus,
  p: MobileStatusPaletteSlice,
): MobileAgentStatusStyle {
  switch (status) {
    case "error":
      return {
        tone: "error",
        dot: p.error,
        fg: readableOnBg(p.error, p.errorContainer),
        bg: p.errorContainer,
        border: p.errorBorder,
      };
    case "blocked":
      return {
        tone: "blocked",
        dot: p.warn,
        fg: readableOnBg(p.warn, p.warnContainer),
        bg: p.warnContainer,
        border: p.divider,
      };
    case "working":
      return {
        tone: "working",
        dot: p.sky,
        fg: readableOnBg(p.sky, p.skyContainer),
        bg: p.skyContainer,
        border: p.divider,
      };
    case "done":
      return {
        tone: "done",
        dot: p.muted,
        fg: readableOnBg(p.muted, p.idleContainer),
        bg: p.idleContainer,
        border: p.divider,
      };
    case "offline":
      return {
        tone: "offline",
        dot: p.faint,
        fg: readableOnBg(p.muted, p.idleContainer),
        bg: p.idleContainer,
        border: p.divider,
      };
    case "idle":
    case "unknown":
    default:
      return {
        tone: "idle",
        dot: p.idle,
        fg: readableOnBg(p.idle, p.idleContainer),
        bg: p.idleContainer,
        border: p.divider,
      };
  }
}

// ---------------------------------------------------------------------------
// Floating Scroll-to-Top / Scroll-to-Bottom Capsule Visibility (IMG_0307)
// ---------------------------------------------------------------------------

/** Minimum overflow beyond viewport height required before floating scroll capsules appear. */
export const MOBILE_SCROLL_OVERFLOW_EPSILON_PX = 24;

/** Visual clearance below the newest chat row so final lines stay clear of compact edge scroll capsules. */
export const MOBILE_CHAT_BOTTOM_CLEARANCE_PX = 48;

export interface MobileScrollFabInput {
  isAtTop: boolean;
  isAtBottom: boolean;
  contentHeight: number;
  viewportHeight: number;
}

export interface MobileScrollFabVisibility {
  showTop: boolean;
  showBottom: boolean;
  showAny: boolean;
}

/**
 * Pure visibility predicate for floating chat scroll-to-top (`↑`) and scroll-to-bottom (`↓`) capsules:
 * - Hides both when content fits within the viewport (or measurements are not yet positive/finite).
 * - Hides `↑` when already at top (`isAtTop`).
 * - Hides `↓` when already at bottom (`isAtBottom`).
 */
export function resolveMobileScrollFabVisibility({
  isAtTop,
  isAtBottom,
  contentHeight,
  viewportHeight,
}: MobileScrollFabInput): MobileScrollFabVisibility {
  const validBounds =
    Number.isFinite(contentHeight) &&
    Number.isFinite(viewportHeight) &&
    contentHeight > 0 &&
    viewportHeight > 0;
  const canScroll = validBounds && contentHeight > viewportHeight + MOBILE_SCROLL_OVERFLOW_EPSILON_PX;
  const showTop = canScroll && !isAtTop;
  const showBottom = canScroll && !isAtBottom;
  return {
    showTop,
    showBottom,
    showAny: showTop || showBottom,
  };
}
