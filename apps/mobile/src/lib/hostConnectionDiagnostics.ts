/**
 * Pure React-Native-free 3-hop host connection diagnostics & route presentation model
 * for Mobile devices view and connection diagnostics sheet.
 */
import type { Device } from "@herdr-pocket/protocol";

export type HostLinkStatus = "idle" | "connecting" | "online" | "offline" | "unauthorized";
export type DiagnosticHopState = "ok" | "fail" | "pending";
export type DiagnosticRouteState = "active" | "standby" | "unavailable";

export interface DiagnosticHopItem {
  readonly id: "relay" | "host" | "direct";
  readonly title: string;
  readonly status: DiagnosticHopState;
  readonly detail: string;
}

export interface DiagnosticRouteItem {
  readonly id: "lan" | "p2p" | "relay";
  readonly label: string;
  readonly state: DiagnosticRouteState;
  readonly badgeLabel: string;
  readonly detail: string;
}

export interface HostConnectionDiagnosis {
  readonly hostId: string;
  readonly hostName: string;
  readonly activePathBadge: "直连" | "中继" | "已断开" | "离线";
  readonly activeRouteLabel: string;
  readonly rttLabel: string | null;
  readonly hops: readonly DiagnosticHopItem[];
  readonly routes: readonly DiagnosticRouteItem[];
  readonly directHint: string;
  readonly suggestion: string;
}

export function formatHostRouteShortBadge(opts: {
  readonly hostOnline: boolean;
  readonly relayLink: HostLinkStatus;
  readonly hasDirect: boolean;
}): "直连" | "中继" | "已断开" | "离线" {
  if (opts.hasDirect) return "直连";
  if (opts.relayLink !== "online") return "已断开";
  if (opts.hostOnline) return "中继";
  return "离线";
}

export function formatHostDirectErrorHint(rawError?: string | null): { reason: string; suggestion: string } {
  const text = (rawError ?? "").trim().toLowerCase();
  if (!text) {
    return {
      reason: "当前正通过中继转发通信，尚未建立点对点直连。",
      suggestion: "可点「尝试直连」重新探测局域网或 P2P 通道，不影响当前中继使用。",
    };
  }
  if (/timeout|timed out|超时/.test(text)) {
    return {
      reason: "直连探测超时，可能受 NAT 或跨网段防火墙限制。",
      suggestion: "保持同一局域网后点「尝试直连」，或继续安心使用中继通道。",
    };
  }
  if (/refused|econnrefused|拒绝/.test(text)) {
    return {
      reason: "目标电脑未开放直连端口或守护进程尚未就绪。",
      suggestion: "确认电脑端守护进程在线后重试直连。",
    };
  }
  if (/auth|token|unauthorized|401|403/.test(text)) {
    return {
      reason: "直连握手鉴权未通过。",
      suggestion: "点「立即重连」刷新会话令牌后再次尝试。",
    };
  }
  return {
    reason: "直连通道暂不可达，已自动回退中继保障稳定连接。",
    suggestion: "可点击「尝试直连」重新探测，或复制诊断摘要排查。",
  };
}

export function buildHostConnectionDiagnosis(input: {
  readonly device: Pick<Device, "id" | "name" | "online" | "platform">;
  readonly relayLink: HostLinkStatus;
  readonly relayRttMs?: number | null;
  readonly directKind?: string | null;
  readonly directLabel?: string | null;
  readonly directRttMs?: number | null;
  readonly directError?: string | null;
}): HostConnectionDiagnosis {
  const relayOk = input.relayLink === "online";
  const relayPending = input.relayLink === "connecting" || input.relayLink === "idle";
  const hasDirect = Boolean(input.directKind && input.directKind !== "relay");
  const isP2p = input.directKind === "webrtc-p2p";
  const isLan = hasDirect && !isP2p;
  const hostReachable = hasDirect || (relayOk && input.device.online);

  const activePathBadge = formatHostRouteShortBadge({
    hostOnline: input.device.online,
    relayLink: input.relayLink,
    hasDirect,
  });

  const activeRtt = hasDirect
    ? (typeof input.directRttMs === "number" && Number.isFinite(input.directRttMs) ? Math.round(input.directRttMs) : null)
    : (relayOk && typeof input.relayRttMs === "number" && Number.isFinite(input.relayRttMs) ? Math.round(input.relayRttMs) : null);
  const rttLabel = activeRtt !== null ? `${activeRtt} ms` : null;

  const activeRouteLabel = hasDirect
    ? (input.directLabel || (isP2p ? "P2P 直连" : "局域网直连"))
    : relayOk && input.device.online
      ? "中继转发"
      : !relayOk
        ? "中继未连接"
        : "电脑离线";

  const hops: DiagnosticHopItem[] = [
    {
      id: "relay",
      title: "中继服务器",
      status: relayOk ? "ok" : relayPending ? "pending" : "fail",
      detail: relayOk
        ? typeof input.relayRttMs === "number" && Number.isFinite(input.relayRttMs)
          ? `已连通 · ${Math.round(input.relayRttMs)} ms`
          : "已连通"
        : relayPending
          ? "正在建立连接…"
          : input.relayLink === "unauthorized"
            ? "设备授权已失效，需要重新配对"
            : "当前未连上中继服务器",
    },
    {
      id: "host",
      title: "目标电脑在线",
      status: hostReachable ? "ok" : !relayOk ? "pending" : "fail",
      detail: hostReachable
        ? "守护进程在线，可正常收发指令"
        : !relayOk
          ? "中继未连接，暂无法确认电脑在线状态"
          : "电脑当前离线或未启动守护进程",
    },
    {
      id: "direct",
      title: "端到端直连",
      status: hasDirect ? "ok" : !hostReachable ? "pending" : "fail",
      detail: hasDirect
        ? `${activeRouteLabel}${rttLabel ? ` · ${rttLabel}` : ""}`
        : !hostReachable
          ? "等待电脑在线后自动探测"
          : "未连通，已自动走中继转发",
    },
  ];

  const routes: DiagnosticRouteItem[] = [
    {
      id: "lan",
      label: "本地 / 局域网直连",
      state: isLan ? "active" : hostReachable ? "standby" : "unavailable",
      badgeLabel: isLan ? "使用中" : hostReachable ? "待命" : "未连通",
      detail: isLan ? (rttLabel ? `低延迟通道 · ${rttLabel}` : "低延迟直连中") : "同一网络下自动优先升级",
    },
    {
      id: "p2p",
      label: "P2P 直连",
      state: isP2p ? "active" : hostReachable ? "standby" : "unavailable",
      badgeLabel: isP2p ? "使用中" : hostReachable ? "待命" : "未连通",
      detail: isP2p ? (rttLabel ? `端到端直连 · ${rttLabel}` : "端到端直连中") : "跨网段自动协商打洞直连",
    },
    {
      id: "relay",
      label: "中继转发",
      state: !hasDirect && relayOk && input.device.online ? "active" : relayOk ? "standby" : "unavailable",
      badgeLabel: !hasDirect && relayOk && input.device.online ? "使用中" : relayOk ? "待命" : "未连通",
      detail: relayOk
        ? typeof input.relayRttMs === "number" && Number.isFinite(input.relayRttMs)
          ? `加密转发 · ${Math.round(input.relayRttMs)} ms`
          : "全网可用加密保底通道"
        : "等待中继恢复",
    },
  ];

  const directHintPair = hasDirect
    ? { reason: `已建立${activeRouteLabel}，延迟更低且不经中继转发流量。`, suggestion: "无需额外操作，可随时测速检查稳定性。" }
    : !relayOk
      ? { reason: "当前未连上中继服务器。", suggestion: "请检查手机网络后点「立即重连」。" }
      : !input.device.online
        ? { reason: "目标电脑当前处于离线状态。", suggestion: "请确认电脑已开机并保持守护进程运行。" }
        : formatHostDirectErrorHint(input.directError);

  return {
    hostId: input.device.id,
    hostName: input.device.name,
    activePathBadge,
    activeRouteLabel,
    rttLabel,
    hops,
    routes,
    directHint: directHintPair.reason,
    suggestion: directHintPair.suggestion,
  };
}

/** Formats a redacted, plain-text connection diagnosis summary safe for sharing/pasting. */
export function formatHostConnectionDiagnosticSummary(diag: HostConnectionDiagnosis): string {
  const hopSymbol = (s: DiagnosticHopState) => (s === "ok" ? "✓" : s === "fail" ? "✕" : "–");
  const lines = [
    `设备连接诊断 · ${diag.hostName}`,
    `当前路径：${diag.activeRouteLabel}${diag.rttLabel ? ` (${diag.rttLabel})` : ""}`,
    ...diag.hops.map((h) => `${hopSymbol(h.status)} ${h.title}：${h.detail}`),
    `说明：${diag.directHint}`,
    `建议：${diag.suggestion}`,
  ];
  return lines.join("\n");
}
