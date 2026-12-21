/**
 * Live Owner Activity Tracker for Herdr Pocket Relay.
 *
 * Maintains a strictly bounded in-memory ring buffer of privacy-safe owner activity signals
 * across Herdr Pocket clients (Desktop / Mobile / HarmonyOS / Web) and bound external IM /
 * Tea House channels. Drives:
 *   1. Real-time owner presence awareness in the volatile `# 现况` prompt snapshot.
 *   2. Smart urgent multi-wave escalation ordering (`planEscalationWaves`).
 *   3. Cross-channel Ack-Stop coordination when the owner actively engages.
 */
import {
  OWNER_ACTIVITY_RING_MAX_ENTRIES,
  OWNER_POCKET_ACTIVE_WINDOW_MS,
  OWNER_POCKET_SURFACES,
  ownerActivitySurfaceLabel,
  sanitizeOwnerActivityAgentKey,
  sanitizeOwnerActivityLabel,
  type AssistantReachoutChannel,
  type OwnerActivityKind,
  type OwnerActivitySignal,
  type OwnerActivitySnapshot,
  type OwnerActivitySurface,
  type OwnerPocketSurface,
  type ViewerActivityFrame,
} from "@herdr-pocket/protocol";

/** Maximum clock skew (ms) accepted on client-supplied activity timestamps. */
export const OWNER_ACTIVITY_MAX_FUTURE_SKEW_MS = 5_000;
/** Number of recent activity signals included in each `OwnerActivitySnapshot`. */
export const OWNER_ACTIVITY_SNAPSHOT_RECENT_LIMIT = 8;

const POCKET_SURFACE_SET = new Set<string>(OWNER_POCKET_SURFACES);
const IM_REACHOUT_SURFACES: ReadonlySet<OwnerActivitySurface> = new Set<OwnerActivitySurface>([
  "wechat",
  "qq",
  "feishu",
  "wecom",
  "dingtalk",
]);

const ACTIVITY_KIND_LABELS_ZH: Record<OwnerActivityKind, string> = {
  app_focus: "聚焦窗口",
  view_switch: "切换界面",
  typing: "正在输入",
  chat_send: "发送对话",
  terminal_input: "终端输入",
  task_action: "操作日程/任务",
  im_message: "发来消息",
};

export interface OwnerActivityOnlineViewer {
  id: string;
  name?: string;
  platform?: string;
  online?: boolean;
}

export interface OwnerActivityTrackerOptions {
  maxEntries?: number;
  pocketActiveWindowMs?: number;
  now?: () => number;
  getOnlineViewers?: () => readonly OwnerActivityOnlineViewer[];
}

/** Infers the canonical Herdr Pocket client surface from a connected viewer device record. */
export function inferPocketSurfaceFromDevice(
  device: { platform?: string; name?: string } | "admin" | undefined | null,
): OwnerPocketSurface {
  if (!device || device === "admin") return "desktop";
  const plat = (device.platform ?? "").trim().toLowerCase();
  if (plat.includes("harmony") || plat.includes("ohos")) return "harmony";
  if (plat.startsWith("h5") || plat.includes("web") || plat.includes("browser")) return "web";
  if (plat.includes("ios") || plat.includes("android") || plat.includes("iphone") || plat.includes("ipad")) {
    return "mobile";
  }
  return "desktop";
}

function formatRelativeDurationZh(elapsedMs: number): string {
  const safeMs = Math.max(0, Math.round(elapsedMs));
  const secs = Math.floor(safeMs / 1_000);
  if (secs < 5) return "刚刚";
  if (secs < 60) return `${secs} 秒前`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

function formatSignalActionZh(signal: OwnerActivitySignal): string {
  const kindLabel = ACTIVITY_KIND_LABELS_ZH[signal.kind] ?? signal.kind;
  return signal.label ? `${kindLabel}（${signal.label}）` : kindLabel;
}

export class OwnerActivityTracker {
  private readonly maxEntries: number;
  private readonly pocketActiveWindowMs: number;
  private readonly now: () => number;
  private readonly getOnlineViewers?: () => readonly OwnerActivityOnlineViewer[];
  private readonly signals: OwnerActivitySignal[] = [];
  private readonly lastBySurface = new Map<OwnerActivitySurface, OwnerActivitySignal>();
  private lastAllViewersDisconnectedAt = 0;
  private recordedAny = false;

  constructor(opts: OwnerActivityTrackerOptions = {}) {
    this.maxEntries = Math.max(1, Math.round(opts.maxEntries ?? OWNER_ACTIVITY_RING_MAX_ENTRIES));
    this.pocketActiveWindowMs = Math.max(
      1_000,
      Math.round(opts.pocketActiveWindowMs ?? OWNER_POCKET_ACTIVE_WINDOW_MS),
    );
    this.now = opts.now ?? Date.now;
    this.getOnlineViewers = opts.getOnlineViewers;
  }

  /** Returns true once at least one owner activity signal has been observed. */
  hasRecordedActivity(): boolean {
    return this.recordedAny;
  }

  /** Records a privacy-safe owner activity signal into the bounded ring buffer. */
  record(input: Omit<OwnerActivitySignal, "ts"> & { ts?: number }): OwnerActivitySignal {
    const nowMs = this.now();
    const rawTs =
      typeof input.ts === "number" && Number.isFinite(input.ts) && input.ts > 0
        ? Math.round(input.ts)
        : nowMs;
    // Clamp client-supplied timestamps to never exceed server clock (prevents disconnect skew bypass).
    const boundedTs = Math.min(rawTs, nowMs);
    const label = sanitizeOwnerActivityLabel(input.label);
    const agentKey = sanitizeOwnerActivityAgentKey(input.agentKey);
    const deviceId =
      typeof input.deviceId === "string" && input.deviceId.trim()
        ? input.deviceId.trim().slice(0, 96)
        : undefined;
    const deviceName = sanitizeOwnerActivityLabel(input.deviceName);

    const signal: OwnerActivitySignal = {
      surface: input.surface,
      kind: input.kind,
      ...(label ? { label } : {}),
      ...(agentKey ? { agentKey } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(deviceName ? { deviceName } : {}),
      ts: boundedTs,
    };

    this.signals.push(signal);
    if (this.signals.length > this.maxEntries) {
      this.signals.splice(0, this.signals.length - this.maxEntries);
    }

    const prev = this.lastBySurface.get(signal.surface);
    if (!prev || signal.ts >= prev.ts) {
      this.lastBySurface.set(signal.surface, signal);
    }
    this.recordedAny = true;
    return signal;
  }

  /** Records a sanitized `ViewerActivityFrame` enriched with authenticated viewer device metadata. */
  recordViewerActivity(
    frame: ViewerActivityFrame,
    device?: { id?: string; name?: string; platform?: string } | "admin",
  ): OwnerActivitySignal {
    const devObj = device && device !== "admin" ? device : undefined;
    return this.record({
      surface: frame.surface,
      kind: frame.kind,
      label: frame.label,
      agentKey: frame.agentKey,
      deviceId: devObj?.id,
      deviceName: devObj?.name,
      ts: frame.ts,
    });
  }

  /**
   * Notifies the tracker when a viewer socket disconnects so `isActiveInPocket` immediately drops
   * once zero online viewers remain (monotonic even under client clock skew).
   */
  markViewerDisconnected(nowMs?: number): void {
    const onlineCount = this.countOnlineViewers();
    if (onlineCount === 0) {
      let latestPocketTs = 0;
      for (const s of OWNER_POCKET_SURFACES) {
        const rec = this.lastBySurface.get(s);
        if (rec && rec.ts > latestPocketTs) latestPocketTs = rec.ts;
      }
      this.lastAllViewersDisconnectedAt = Math.max(
        this.lastAllViewersDisconnectedAt,
        nowMs ?? this.now(),
        latestPocketTs,
      );
    }
  }

  /** Returns the current bounded ring buffer contents (oldest first, defensive copy). */
  getRecentSignals(limit = this.maxEntries): OwnerActivitySignal[] {
    const n = Math.max(0, Math.min(limit, this.signals.length));
    return this.signals.slice(this.signals.length - n).map((s) => ({ ...s }));
  }

  private countOnlineViewers(): number {
    if (!this.getOnlineViewers) return 0;
    const list = this.getOnlineViewers();
    let count = 0;
    for (const v of list) {
      if (v && v.online !== false) count += 1;
    }
    return count;
  }

  /** Produces a deterministic live owner presence snapshot for prompts, tools, and wave planning. */
  snapshot(nowMsOverride?: number): OwnerActivitySnapshot {
    const nowMs = nowMsOverride ?? this.now();
    const onlineViewerCount = this.countOnlineViewers();

    let lastPocket: OwnerActivitySignal | null = null;
    for (const s of OWNER_POCKET_SURFACES) {
      const rec = this.lastBySurface.get(s);
      if (rec && (!lastPocket || rec.ts >= lastPocket.ts)) {
        lastPocket = rec;
      }
    }

    let latest: OwnerActivitySignal | null = null;
    for (const rec of this.lastBySurface.values()) {
      if (!latest || rec.ts >= latest.ts) {
        latest = rec;
      }
    }

    const lastPocketActivityAt = lastPocket ? lastPocket.ts : null;
    const lastPocketSurface = lastPocket ? (lastPocket.surface as OwnerPocketSurface) : null;
    const pocketFresh =
      lastPocketActivityAt !== null &&
      nowMs - lastPocketActivityAt <= this.pocketActiveWindowMs &&
      nowMs >= lastPocketActivityAt - OWNER_ACTIVITY_MAX_FUTURE_SKEW_MS;

    const disconnectedSinceLastPocket =
      onlineViewerCount === 0 &&
      lastPocketActivityAt !== null &&
      this.lastAllViewersDisconnectedAt >= lastPocketActivityAt;

    const isActiveInPocket = Boolean(pocketFresh && !disconnectedSinceLastPocket);

    const recentImSignals: Array<{ channel: AssistantReachoutChannel; ts: number }> = [];
    for (const [surface, rec] of this.lastBySurface.entries()) {
      if (IM_REACHOUT_SURFACES.has(surface)) {
        recentImSignals.push({ channel: surface as AssistantReachoutChannel, ts: rec.ts });
      }
    }
    recentImSignals.sort((a, b) => b.ts - a.ts);
    const recentImChannelsByRecency = recentImSignals.map((r) => r.channel);

    let lastActivitySummary: string;
    if (isActiveInPocket && lastPocket) {
      const surfaceLabel = ownerActivitySurfaceLabel(lastPocket.surface);
      const agoText = formatRelativeDurationZh(nowMs - lastPocket.ts);
      const actionText = formatSignalActionZh(lastPocket);
      let priorContext = "";
      if (lastPocket.kind === "chat_send") {
        for (let i = this.signals.length - 1; i >= 0; i -= 1) {
          const s = this.signals[i]!;
          if (
            s !== lastPocket &&
            POCKET_SURFACE_SET.has(s.surface) &&
            s.kind !== "chat_send" &&
            nowMs - s.ts <= this.pocketActiveWindowMs
          ) {
            priorContext = `；此前${formatRelativeDurationZh(nowMs - s.ts)}：${formatSignalActionZh(s)}`;
            break;
          }
        }
      }
      lastActivitySummary = `在线活跃于${surfaceLabel}（${agoText}：${actionText}${priorContext}）`;
    } else if (latest) {
      const latestSurfaceLabel = ownerActivitySurfaceLabel(latest.surface);
      const latestAgo = formatRelativeDurationZh(nowMs - latest.ts);
      const latestAction = formatSignalActionZh(latest);
      if (lastPocketActivityAt !== null && !POCKET_SURFACE_SET.has(latest.surface)) {
        const idleMins = Math.max(1, Math.floor(Math.max(0, nowMs - lastPocketActivityAt) / 60_000));
        lastActivitySummary = `Herdr Pocket 已闲置 ${idleMins} 分钟，最近活跃于${latestSurfaceLabel}（${latestAgo}：${latestAction}）`;
      } else if (lastPocketActivityAt !== null) {
        lastActivitySummary = `Herdr Pocket 当前离线或已闲置（上次活动在${latestSurfaceLabel}，${latestAgo}：${latestAction}）`;
      } else {
        lastActivitySummary = `Herdr Pocket 暂无近期操作，最近活跃于${latestSurfaceLabel}（${latestAgo}：${latestAction}）`;
      }
    } else if (onlineViewerCount > 0) {
      lastActivitySummary = `有 ${onlineViewerCount} 台 Herdr Pocket 客户端在线，暂无近期交互记录`;
    } else {
      lastActivitySummary = "暂无近期主动操作记录";
    }

    return {
      nowMs,
      isActiveInPocket,
      onlineViewerCount,
      mostRecentSurface: latest ? latest.surface : null,
      lastPocketActivityAt,
      lastPocketSurface,
      lastActivityAt: latest ? latest.ts : null,
      lastActivitySummary,
      recentImChannelsByRecency,
      recentSignals: this.getRecentSignals(OWNER_ACTIVITY_SNAPSHOT_RECENT_LIMIT),
    };
  }
}
