/**
 * Pure connection route & 3-hop health diagnostics model for Desktop and shared views.
 *
 * Synthesizes active vs standby routes, 3-hop check status (`中继服务器 -> 目标电脑在线 -> 端到端直连`),
 * human-readable failure advice, sanitized clipboard export, and smart invite paste parsing.
 */

import { parsePairInput, type Device } from "@herdr-pocket/protocol";
import { classifyLatency, describeHostTransport, summarizeDirectError } from "./networkMeta";
import type { DirectHostMeta, LinkStatus } from "./store";

export type HostRouteKind = "local_lan" | "p2p" | "relay";
export type HostRouteUsageState = "in_use" | "standby" | "unavailable";
export type DiagnosisHopStatus = "ok" | "fail" | "pending";

export interface HostRouteEntry {
  kind: HostRouteKind;
  label: string;
  state: HostRouteUsageState;
  detail?: string;
}

export interface DiagnosisHop {
  id: "relay" | "host_online" | "direct_link";
  label: string;
  status: DiagnosisHopStatus;
  detail: string;
  advice?: string;
}

export interface HostConnectionDiagnosis {
  hostId: string;
  hostName: string;
  online: boolean;
  reachable: boolean;
  via: "direct" | "relay" | "offline";
  activeRouteLabel: string;
  activeShortLabel: string;
  activeRttMs: number | null;
  latencyLabel: string;
  latencyTone: "mint" | "lav" | "pink" | "neutral";
  canTryDirect: boolean;
  offlineReason: string | null;
  routes: HostRouteEntry[];
  hops: DiagnosisHop[];
}

export interface HostConnectionDiagnosisInput {
  device: Device;
  relayLink: LinkStatus;
  relayRttMs?: number | null;
  directAddr?: string;
  directMeta?: DirectHostMeta;
  hostProbeRttMs?: number | null;
}

function isLocalOrLanLink(directAddr: string | undefined, meta: DirectHostMeta | undefined): boolean {
  if (!directAddr) return false;
  const kind = meta?.linkKind;
  if (kind === "local" || kind === "lan-p2p" || kind === "vpn-p2p") return true;
  return directAddr === "127.0.0.1" || directAddr === "localhost" || directAddr === "::1";
}

function isP2pLink(directAddr: string | undefined, meta: DirectHostMeta | undefined): boolean {
  if (!directAddr) return false;
  const kind = meta?.linkKind;
  return kind === "webrtc-p2p" || kind === "native-udp-p2p" || kind === "mapped-tcp-p2p" || /webrtc/i.test(directAddr);
}

/**
 * Pure 3-hop diagnosis + route table builder for one host device.
 * Zero network I/O and zero secret/token emission.
 */
export function buildHostConnectionDiagnosis(input: HostConnectionDiagnosisInput): HostConnectionDiagnosis {
  const { device, relayLink, relayRttMs, directAddr, directMeta, hostProbeRttMs } = input;
  const relayOnline = relayLink === "online";
  const hasDirect = Boolean(directAddr);
  const reachable = hasDirect || (relayOnline && device.online);
  const transport = describeHostTransport(directAddr, directMeta);
  const activeRttMs = hasDirect
    ? (directMeta?.rttMs ?? hostProbeRttMs ?? null)
    : relayOnline && device.online
      ? (hostProbeRttMs ?? relayRttMs ?? null)
      : null;
  const lat = classifyLatency(activeRttMs);
  const directErrSummary = summarizeDirectError(directMeta?.lastError);

  const via: "direct" | "relay" | "offline" = hasDirect ? "direct" : reachable ? "relay" : "offline";
  const activeRouteLabel = via === "offline" ? "离线" : transport.label;
  const activeShortLabel = via === "offline" ? "离线" : transport.shortLabel;

  const localActive = hasDirect && isLocalOrLanLink(directAddr, directMeta);
  const p2pActive = hasDirect && !localActive && isP2pLink(directAddr, directMeta);
  const relayActive = !hasDirect && relayOnline && device.online;

  const routes: HostRouteEntry[] = [
    {
      kind: "local_lan",
      label: "本地 / 局域网直连",
      state: localActive ? "in_use" : "unavailable",
      detail: localActive ? (transport.label) : undefined,
    },
    {
      kind: "p2p",
      label: "P2P 直连",
      state: p2pActive ? "in_use" : "unavailable",
      detail: p2pActive ? transport.label : undefined,
    },
    {
      kind: "relay",
      label: "中继转发",
      state: relayActive ? "in_use" : relayOnline && device.online ? "standby" : "unavailable",
      detail: relayOnline && typeof relayRttMs === "number" ? `${relayRttMs}ms` : undefined,
    },
  ];

  const relayHop: DiagnosisHop = relayOnline
    ? {
        id: "relay",
        label: "中继服务器",
        status: "ok",
        detail: typeof relayRttMs === "number" ? `已连接 · ${relayRttMs}ms（${classifyLatency(relayRttMs).label}）` : "已连接",
      }
    : {
        id: "relay",
        label: "中继服务器",
        status: relayLink === "connecting" ? "pending" : "fail",
        detail: relayLink === "connecting" ? "正在重连中继…" : "中继未连接",
        advice: "请检查当前网络，或点击「重连」重新握手",
      };

  const hostHop: DiagnosisHop = reachable
    ? {
        id: "host_online",
        label: "目标电脑在线",
        status: "ok",
        detail: device.version ? `在线 · hostd v${device.version}` : "在线",
      }
    : {
        id: "host_online",
        label: "目标电脑在线",
        status: "fail",
        detail: relayOnline ? "目标电脑未在线" : "中继断开，无法确认在线状态",
        advice: relayOnline ? "确认目标电脑未休眠且本机服务已启动（atma up）" : "先恢复中继连接后再重试",
      };

  const directHop: DiagnosisHop = hasDirect
    ? {
        id: "direct_link",
        label: "端到端直连",
        status: "ok",
        detail: typeof activeRttMs === "number" ? `${transport.label} · ${activeRttMs}ms` : transport.label,
      }
    : !reachable
      ? {
          id: "direct_link",
          label: "端到端直连",
          status: "pending",
          detail: "等待设备上线后探测",
        }
      : {
          id: "direct_link",
          label: "端到端直连",
          status: directErrSummary ? "fail" : "pending",
          detail: directErrSummary ?? "当前走中继转发（可点击尝试直连）",
          advice: directErrSummary
            ? "处于不同局域网或严格防火墙时走中继属正常；同网段可点「重试直连」"
            : "点击「重试直连」可探测本机/局域网/P2P 低延迟链路",
        };

  const offlineReason = reachable
    ? null
    : !relayOnline
      ? "中继连接已断开"
      : "设备离线，等待本机服务重连";

  return {
    hostId: device.id,
    hostName: device.name || device.id,
    online: reachable,
    reachable,
    via,
    activeRouteLabel,
    activeShortLabel,
    activeRttMs,
    latencyLabel: lat.label,
    latencyTone: lat.tone,
    canTryDirect: reachable && !hasDirect,
    offlineReason,
    routes,
    hops: [relayHop, hostHop, directHop],
  };
}

const ROUTE_STATE_TEXT: Readonly<Record<HostRouteUsageState, string>> = {
  in_use: "使用中",
  standby: "待命",
  unavailable: "未连通",
};

const HOP_MARK: Readonly<Record<DiagnosisHopStatus, string>> = {
  ok: "✓",
  fail: "✕",
  pending: "–",
};

/**
 * Formats a secret-free plain-text diagnostic block suitable for one-click clipboard copy.
 * Never includes tokens, cookies, raw auth query params, or local filesystem paths.
 */
export function formatSanitizedDiagnosisText(
  diag: HostConnectionDiagnosis,
  serverDisplayName: string,
): string {
  const safeServer = (serverDisplayName || "未连接").replace(/[?#].*$/, "").trim();
  const lines = [
    `[连接诊断] 设备: ${diag.hostName}`,
    `中继: ${safeServer}`,
    `当前路径: ${diag.activeRouteLabel}${typeof diag.activeRttMs === "number" ? ` (${diag.activeRttMs}ms · ${diag.latencyLabel})` : ""}`,
    "可用链路:",
    ...diag.routes.map((r) => `  - ${r.label}: ${ROUTE_STATE_TEXT[r.state]}${r.detail ? ` (${r.detail})` : ""}`),
    "3 跳健康检查:",
    ...diag.hops.map((hop) => `  ${HOP_MARK[hop.status]} ${hop.label}: ${hop.detail}${hop.advice ? ` | 建议: ${hop.advice}` : ""}`),
  ];
  return lines.join("\n");
}

/**
 * Smart paste parser for the server-address input field: when a user pastes an entire
 * pairing invite URL or `server code` snippet directly into the address field, extracts
 * both `server` and `code` cleanly.
 */
export function parseServerAddressSmartInput(raw: string): { server: string; code: string } | null {
  const parsed = parsePairInput(raw);
  if (!parsed || !parsed.code || !parsed.server) return null;
  return { server: parsed.server, code: parsed.code };
}
