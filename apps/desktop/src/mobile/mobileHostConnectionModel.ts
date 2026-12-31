/**
 * Independent H5 / HarmonyOS 3-hop host connection diagnostics & route model.
 * Mirrored from `apps/mobile/src/lib/hostConnectionDiagnostics.ts` with zero cross-track imports.
 */
import { formatDirectMeshRouteLabel, type Device, type DirectMeshProvider } from "@herdr-pocket/protocol";

export type WebHostLinkStatus = "idle" | "connecting" | "online" | "offline" | "unauthorized";
export type WebDiagnosticHopState = "ok" | "fail" | "pending";
export type WebDiagnosticRouteState = "active" | "standby" | "unavailable";

export interface WebDiagnosticHopItem {
  readonly id: "relay" | "host" | "direct";
  readonly title: string;
  readonly status: WebDiagnosticHopState;
  readonly detail: string;
}

export interface WebDiagnosticRouteItem {
  readonly id: "lan" | "p2p" | "relay";
  readonly label: string;
  readonly state: WebDiagnosticRouteState;
  readonly badgeLabel: string;
  readonly detail: string;
}

export interface WebHostConnectionDiagnosis {
  readonly hostId: string;
  readonly hostName: string;
  readonly activePathBadge: "直连" | "中继" | "已断开" | "离线";
  readonly activeRouteLabel: string;
  readonly rttLabel: string | null;
  readonly hops: readonly WebDiagnosticHopItem[];
  readonly routes: readonly WebDiagnosticRouteItem[];
  readonly directHint: string;
  readonly suggestion: string;
}

export function formatWebHostRouteBadge(opts: {
  readonly hostOnline: boolean;
  readonly relayLink: WebHostLinkStatus;
  readonly hasDirect: boolean;
}): "直连" | "中继" | "已断开" | "离线" {
  if (opts.hasDirect) return "直连";
  if (opts.relayLink !== "online") return "已断开";
  if (opts.hostOnline) return "中继";
  return "离线";
}

export function summarizeWebDirectFailure(rawError?: string | null): { reason: string; suggestion: string } {
  const text = (rawError ?? "").trim().toLowerCase();
  if (!text) {
    return {
      reason: "当前通过中继转发通信，尚未建立端到端直连。",
      suggestion: "可点击「尝试直连」重新探测局域网或 P2P 通道。",
    };
  }
  if (/timeout|timed out|超时/.test(text)) {
    return {
      reason: "直连探测超时，可能受跨网段或防火墙限制。",
      suggestion: "同局域网下可点「尝试直连」，否则继续使用中继保障稳定。",
    };
  }
  if (/refused|econnrefused|拒绝/.test(text)) {
    return {
      reason: "目标电脑直连端口未响应。",
      suggestion: "确认电脑端守护进程正常运行后重试直连。",
    };
  }
  return {
    reason: "直连暂不可达，已自动回退中继保底通道。",
    suggestion: "可点「尝试直连」重测或复制脱敏诊断摘要。",
  };
}

export function buildWebHostConnectionDiagnosis(input: {
  readonly device: Pick<Device, "id" | "name" | "online" | "platform">;
  readonly relayLink: WebHostLinkStatus;
  readonly relayRttMs?: number | null;
  readonly directKind?: string | null;
  readonly meshProvider?: DirectMeshProvider | null;
  readonly directRttMs?: number | null;
  readonly directError?: string | null;
}): WebHostConnectionDiagnosis {
  const relayOk = input.relayLink === "online";
  const relayPending = input.relayLink === "connecting" || input.relayLink === "idle";
  const hasDirect = Boolean(input.directKind && input.directKind !== "relay");
  const isVpn = input.directKind === "vpn-p2p";
  const isP2p = input.directKind === "webrtc-p2p" || input.directKind === "p2p" || input.directKind === "native-udp-p2p" || (isVpn && input.meshProvider === "netbird");
  const isLan = hasDirect && !isP2p;
  const hostReachable = hasDirect || (relayOk && input.device.online);

  const activePathBadge = formatWebHostRouteBadge({
    hostOnline: input.device.online,
    relayLink: input.relayLink,
    hasDirect,
  });

  const activeRtt = hasDirect
    ? (typeof input.directRttMs === "number" && Number.isFinite(input.directRttMs) ? Math.round(input.directRttMs) : null)
    : (relayOk && typeof input.relayRttMs === "number" && Number.isFinite(input.relayRttMs) ? Math.round(input.relayRttMs) : null);
  const rttLabel = activeRtt !== null ? `${activeRtt} ms` : null;

  const activeRouteLabel = hasDirect
    ? isVpn
      ? formatDirectMeshRouteLabel("vpn-p2p", input.meshProvider).label
      : isP2p
        ? "P2P 直连"
        : "局域网直连"
    : relayOk && input.device.online
      ? "中继转发"
      : !relayOk
        ? "中继未连接"
        : "电脑离线";

  const hops: WebDiagnosticHopItem[] = [
    {
      id: "relay",
      title: "中继服务器",
      status: relayOk ? "ok" : relayPending ? "pending" : "fail",
      detail: relayOk
        ? typeof input.relayRttMs === "number" && Number.isFinite(input.relayRttMs)
          ? `已连通 · ${Math.round(input.relayRttMs)} ms`
          : "已连通"
        : relayPending
          ? "正在连接中继…"
          : "中继未连通",
    },
    {
      id: "host",
      title: "目标电脑在线",
      status: hostReachable ? "ok" : !relayOk ? "pending" : "fail",
      detail: hostReachable ? "守护进程在线" : !relayOk ? "中继未连通，状态待确认" : "电脑当前离线",
    },
    {
      id: "direct",
      title: "端到端直连",
      status: hasDirect ? "ok" : !hostReachable ? "pending" : "fail",
      detail: hasDirect
        ? `${activeRouteLabel}${rttLabel ? ` · ${rttLabel}` : ""}`
        : !hostReachable
          ? "等待电脑在线后自动探测"
          : "未连通，当前走中继转发",
    },
  ];

  const routes: WebDiagnosticRouteItem[] = [
    {
      id: "lan",
      label: "本地 / 局域网直连",
      state: isLan ? "active" : hostReachable ? "standby" : "unavailable",
      badgeLabel: isLan ? "使用中" : hostReachable ? "待命" : "未连通",
      detail: isLan ? (rttLabel ? `低延迟直连 · ${rttLabel}` : "低延迟直连中") : "同网段优先升级",
    },
    {
      id: "p2p",
      label: "P2P 直连",
      state: isP2p ? "active" : hostReachable ? "standby" : "unavailable",
      badgeLabel: isP2p ? "使用中" : hostReachable ? "待命" : "未连通",
      detail: isP2p ? (rttLabel ? `端到端直连 · ${rttLabel}` : "端到端直连中") : "跨网段自动探测",
    },
    {
      id: "relay",
      label: "中继转发",
      state: !hasDirect && relayOk && input.device.online ? "active" : relayOk ? "standby" : "unavailable",
      badgeLabel: !hasDirect && relayOk && input.device.online ? "使用中" : relayOk ? "待命" : "未连通",
      detail: relayOk ? (typeof input.relayRttMs === "number" ? `加密转发 · ${Math.round(input.relayRttMs)} ms` : "全网保底转发") : "等待中继恢复",
    },
  ];

  const hint = hasDirect
    ? { reason: `当前已通过${activeRouteLabel}通信。`, suggestion: "可随时测速检查稳定性。" }
    : !relayOk
      ? { reason: "当前未连上中继服务器。", suggestion: "检查网络后点击「立即重连」。" }
      : !input.device.online
        ? { reason: "目标电脑当前离线。", suggestion: "确认电脑开机并运行守护进程。" }
        : summarizeWebDirectFailure(input.directError);

  return {
    hostId: input.device.id,
    hostName: input.device.name,
    activePathBadge,
    activeRouteLabel,
    rttLabel,
    hops,
    routes,
    directHint: hint.reason,
    suggestion: hint.suggestion,
  };
}

export function formatWebHostDiagnosticSummary(diag: WebHostConnectionDiagnosis): string {
  const sym = (s: WebDiagnosticHopState) => (s === "ok" ? "✓" : s === "fail" ? "✕" : "–");
  return [
    `设备连接诊断 · ${diag.hostName}`,
    `当前路径：${diag.activeRouteLabel}${diag.rttLabel ? ` (${diag.rttLabel})` : ""}`,
    ...diag.hops.map((h) => `${sym(h.status)} ${h.title}：${h.detail}`),
    `说明：${diag.directHint}`,
    `建议：${diag.suggestion}`,
  ].join("\n");
}
