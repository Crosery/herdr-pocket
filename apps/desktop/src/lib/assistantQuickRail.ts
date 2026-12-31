/**
 * Shared active-assistant stage navigation store, pure quick-rail model builder,
 * density/clearance/hover-card geometry solvers, and Dot companion card session preference.
 *
 * Single source of truth consumed by BOTH the left dynamic multi-assistant rail
 * (`AssistantQuickRail`) and the right always-on Dot companion card (`AssistantDotCompanionCard`)
 * plus `CollabConversationRouter`, so main and specialist assistants stay 100% synchronized.
 */
import { useEffect, useMemo, type RefObject } from "react";
import { type BotTurnFailureCode } from "@herdr-pocket/protocol";
import { prefersReducedMotion } from "./pipMotion";
import { assistantConfigStore, assistantStore } from "./assistant";
import {
  assistantAvatarStore,
  resolveAssistantDisplayName,
  resolveSidebarAssistantAvatarSrc,
} from "./assistantAvatarStore";
import { assistantDriverStore } from "./assistantDriver";
import { BOT_ROLE_KIND_LABELS, botCollaborationStore, type BotRoomRecord, type NeedsYouItem } from "./botCollaborationClient";
import type { BotAvatarSubject } from "./botAvatars";
import { directRoomIndex } from "./botRosterSearch";
import { rosterMember } from "./botRosterFocus";
import { assetUrl } from "./bridge";
import { isMockServer } from "./mock";
import { projectBotStore, type ExtendedProjectBotRecord } from "./projectBotClient";
import { createStore, liveStore, settingsStore } from "./store";

export type QuickRailDensity = "solo" | "compact" | "scrollable";
export type QuickRailVisualStatus = "idle" | "working" | "needs_you" | "error";

export interface AssistantQuickRailItem {
  readonly id: string;
  readonly kind: "main" | "bot";
  readonly name: string;
  readonly roleLabel: string;
  readonly status: QuickRailVisualStatus;
  readonly statusText: string;
  readonly summary: string;
  readonly unreadCount: number;
  readonly lastActiveTs: number;
  readonly avatarSrc?: string;
  readonly avatarSubject?: BotAvatarSubject;
  readonly bot?: ExtendedProjectBotRecord;
  readonly targetRoomId?: string;
  readonly failedRoomId?: string;
  readonly failureCode?: BotTurnFailureCode;
  readonly modelLabel?: string;
}

export interface AssistantStageNavState {
  /** Currently displayed assistant on the main stage: `"main"` or specialist `projectId`. */
  activeAssistantId: string;
  /** Optional explicit direct topic room when entering a specialist assistant. */
  activeTopicRoomId: string | null;
  /** Monotonic sequence incremented on every intentional switch (drives directional glide). */
  switchSeq: number;
  /** Visual switch direction: `+1` (moving down the rail), `-1` (moving up), `0` (initial/neutral). */
  switchDirection: -1 | 0 | 1;
  /** Incremented when user clicks `+` on the left rail to create a new specialist assistant. */
  createRequestSeq: number;
  /** Incremented when user clicks Edit on the right Dot card while viewing a specialist assistant. */
  configRequestBotId: string | null;
  configRequestSeq: number;
  /** Explicit user collapse state for the right Dot card within this session (default false = always visible on wide desktop). */
  dotCardUserCollapsed: boolean;
  /** True only when the most recent stage/roster transition was initiated via keyboard. */
  lastNavWasKeyboard: boolean;
}

const INITIAL_NAV_STATE: AssistantStageNavState = {
  activeAssistantId: "main",
  activeTopicRoomId: null,
  switchSeq: 0,
  switchDirection: 0,
  createRequestSeq: 0,
  configRequestBotId: null,
  configRequestSeq: 0,
  dotCardUserCollapsed: false,
  lastNavWasKeyboard: false,
};

export const assistantStageNavStore = createStore<AssistantStageNavState>({ ...INITIAL_NAV_STATE });

export function resetAssistantStageNav(): void {
  assistantStageNavStore.set({ ...INITIAL_NAV_STATE });
}

export function setDotCardUserCollapsed(collapsed: boolean): void {
  assistantStageNavStore.set((prev) =>
    prev.dotCardUserCollapsed === collapsed ? prev : { ...prev, dotCardUserCollapsed: collapsed },
  );
}

/** Minimum stage body width (px) where the right Dot companion card defaults to open alongside chat + left rail. */
export const DOT_CARD_AUTO_OPEN_MIN_WIDTH_PX = 860;
/**
 * Minimum stage body width (px) where the centered 1080px max chat column already leaves >= 320px
 * natural right gutter (>= 292px Dot card + 28px clearance), so the floating Dot card does not
 * need to shift `.asst-stage-lower` off-center via `padding-right: 292px` on ultrawide / 5K2K monitors.
 */
export const DOT_CARD_NATURAL_GUTTER_MIN_STAGE_WIDTH_PX = 1720;

/**
 * Default Dot card open state on desktop stage mount:
 * wide & regular desktop stages (`>= 860px`, covering 960x720 and 1440x900) open by default
 * unless explicitly collapsed by the user during this session; compact split panes start tucked
 * so chat + phone overlays remain unobstructed until toggled.
 */
export function resolveInitialDotCardOpen(stageWidth?: number): boolean {
  if (assistantStageNavStore.get().dotCardUserCollapsed) return false;
  if (typeof stageWidth === "number" && Number.isFinite(stageWidth) && stageWidth < DOT_CARD_AUTO_OPEN_MIN_WIDTH_PX) {
    return false;
  }
  return true;
}

export function markNavInputModality(isKeyboard: boolean): void {
  assistantStageNavStore.set((prev) =>
    prev.lastNavWasKeyboard === isKeyboard ? prev : { ...prev, lastNavWasKeyboard: isKeyboard },
  );
}

/**
 * Switches the centered assistant stage to `"main"` or a specialist `projectId`,
 * computing directional motion (`+1` moving down the rail, `-1` moving up).
 */
export function navigateAssistantStage(
  targetId: string,
  opts?: {
    topicRoomId?: string | null;
    orderedIds?: readonly string[];
    keyboard?: boolean;
  },
): void {
  const cleanId = targetId.trim() || "main";
  const nextTopic = cleanId === "main" ? null : (opts?.topicRoomId?.trim() || null);
  assistantStageNavStore.set((prev) => {
    if (prev.activeAssistantId === cleanId && prev.activeTopicRoomId === nextTopic) {
      return opts?.keyboard !== undefined && prev.lastNavWasKeyboard !== opts.keyboard
        ? { ...prev, lastNavWasKeyboard: opts.keyboard }
        : prev;
    }
    let dir: -1 | 0 | 1 = 0;
    const list = opts?.orderedIds;
    if (list && list.length > 0) {
      const fromIdx = list.indexOf(prev.activeAssistantId);
      const toIdx = list.indexOf(cleanId);
      if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
        dir = toIdx > fromIdx ? 1 : -1;
      }
    } else if (prev.activeAssistantId !== cleanId) {
      dir = cleanId === "main" ? -1 : 1;
    }
    return {
      ...prev,
      activeAssistantId: cleanId,
      activeTopicRoomId: nextTopic,
      switchSeq: prev.switchSeq + 1,
      switchDirection: dir,
      ...(opts?.keyboard !== undefined ? { lastNavWasKeyboard: opts.keyboard } : {}),
    };
  });
}

/** Synchronizes active assistant state without bumping directional animation when router updates internally. */
export function syncActiveAssistantStageId(targetId: string, topicRoomId?: string | null): void {
  const cleanId = targetId.trim() || "main";
  const nextTopic = cleanId === "main" ? null : (topicRoomId?.trim() || null);
  assistantStageNavStore.set((prev) => {
    if (prev.activeAssistantId === cleanId && prev.activeTopicRoomId === nextTopic) return prev;
    const dir: -1 | 0 | 1 = cleanId === "main" ? -1 : prev.activeAssistantId === "main" ? 1 : 0;
    return {
      ...prev,
      activeAssistantId: cleanId,
      activeTopicRoomId: nextTopic,
      switchSeq: prev.switchSeq + 1,
      switchDirection: dir,
    };
  });
}

export function requestQuickRailCreateAssistant(): void {
  assistantStageNavStore.set((prev) => ({
    ...prev,
    createRequestSeq: prev.createRequestSeq + 1,
  }));
}

export function requestActiveBotConfigEdit(botId: string): void {
  const cleanId = botId.trim();
  if (!cleanId) return;
  assistantStageNavStore.set((prev) => ({
    ...prev,
    configRequestBotId: cleanId,
    configRequestSeq: prev.configRequestSeq + 1,
  }));
}

export const QUICK_RAIL_COMPACT_MAX = 6;

/** Adaptive density mode based on total assistant count (including main assistant). */
export function resolveQuickRailDensity(totalCount: number): QuickRailDensity {
  if (totalCount <= 1) return "solo";
  if (totalCount <= QUICK_RAIL_COMPACT_MAX) return "compact";
  return "scrollable";
}

/** Cycles to the previous (`-1`) or next (`+1`) assistant for `Alt+[` / `Alt+]`. */
export function resolveQuickRailNextId(
  items: readonly Pick<AssistantQuickRailItem, "id">[],
  activeId: string,
  delta: -1 | 1,
): string | null {
  if (items.length <= 1) return null;
  const idx = items.findIndex((it) => it.id === activeId);
  const start = idx >= 0 ? idx : 0;
  const next = (start + delta + items.length) % items.length;
  return items[next]?.id ?? null;
}

/** Maps `Alt+1..9` shortcut digit (`1`-indexed) to the corresponding assistant ID. */
export function resolveQuickRailShortcutTarget(
  items: readonly Pick<AssistantQuickRailItem, "id">[],
  digit: number,
): string | null {
  if (!Number.isInteger(digit) || digit < 1 || digit > 9) return null;
  return items[digit - 1]?.id ?? null;
}

export const QUICK_RAIL_WIDTH_PX = 52;
export const QUICK_RAIL_LEFT_INSET_PX = 8;
export const QUICK_RAIL_SAFE_GAP_PX = 8;
export const QUICK_RAIL_MIN_STAGE_WIDTH_PX = 600;

/**
 * Computes left safe-area clearance (px) so the left quick-switch rail never collides with
 * chat prose, direct headers, or composer across wide (1440px) and narrow (960px/720px) stages.
 */
export function computeQuickRailClearancePx(opts: {
  stageWidth: number;
  railVisible: boolean;
  phoneDocked: boolean;
  rightReservedPx: number;
}): number {
  if (!opts.railVisible || opts.phoneDocked) return 0;
  const w = Number.isFinite(opts.stageWidth) ? opts.stageWidth : Infinity;
  const footprint = QUICK_RAIL_LEFT_INSET_PX + QUICK_RAIL_WIDTH_PX + QUICK_RAIL_SAFE_GAP_PX;
  // On wide stages where the centered chat column has ample natural left gutter, reserve zero extra padding
  // so center optical symmetry is preserved; reserve exact clearance whenever left gutter would be tighter.
  const centerLane = w - Math.max(0, opts.rightReservedPx);
  const estimatedChatWidth = Math.min(Math.max(centerLane - 32, 0), Math.max(740, Math.min(1080, centerLane * 0.68)));
  const naturalLeftGutter = (centerLane - estimatedChatWidth) / 2;
  if (naturalLeftGutter >= footprint + 8) return 0;
  return footprint;
}

/** Clamps portal hover nameplate card strictly inside viewport bounds with zero clipping. */
export function clampQuickRailHoverCardPos(input: {
  anchorTop: number;
  anchorRight: number;
  anchorHeight: number;
  cardWidth: number;
  cardHeight: number;
  viewportW: number;
  viewportH: number;
  gapPx?: number;
  marginPx?: number;
}): { left: number; top: number } {
  const gap = input.gapPx ?? 10;
  const margin = input.marginPx ?? 10;
  const maxLeft = Math.max(margin, input.viewportW - input.cardWidth - margin);
  const left = Math.max(margin, Math.min(Math.round(input.anchorRight + gap), Math.round(maxLeft)));
  const centeredTop = input.anchorTop + input.anchorHeight / 2 - input.cardHeight / 2;
  const maxTop = Math.max(margin, input.viewportH - input.cardHeight - margin);
  const top = Math.max(margin, Math.min(Math.round(centeredTop), Math.round(maxTop)));
  return { left, top };
}

export function formatCompanionActivityStatus(opts: {
  busy: boolean;
  lastTs?: number | null;
  online: boolean;
  now?: number;
}): string {
  if (opts.busy) return "正在处理";
  const ts = typeof opts.lastTs === "number" && Number.isFinite(opts.lastTs) && opts.lastTs > 0 ? opts.lastTs : 0;
  if (ts > 0) {
    const now = opts.now ?? Date.now();
    const diffMs = now - ts;
    if (diffMs >= 0 && diffMs < 120_000) return "刚刚活跃";
    const d = new Date(ts);
    const n = new Date(now);
    const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
      return `今日 ${hm}`;
    }
    return `上次活跃 ${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }
  return opts.online ? "在线" : "未连接";
}

function formatBotModelLabel(bot: ExtendedProjectBotRecord): string {
  if (bot.executionMode === "cloud" && bot.model?.trim()) {
    return bot.model.trim();
  }
  if (bot.executionMode === "acp" && bot.acpModel?.trim()) {
    return bot.acpModel.trim();
  }
  if (bot.executionMode === "acp" && bot.acpHarness?.trim()) {
    return bot.acpHarness.trim();
  }
  return "跟随主助理模型";
}

/**
 * Pure deterministic builder for the unified assistant roster shared by the left quick-switch rail
 * and the right Dot companion card.
 */
export function buildAssistantQuickRailItems(input: {
  mainName: string;
  mainAvatarSrc: string;
  mainBusy: boolean;
  mainOnline: boolean;
  mainHasError: boolean;
  mainLastTs: number;
  mainUnread: number;
  mainSummary: string;
  mainModelLabel?: string;
  projects: ReadonlyArray<{ bot: ExtendedProjectBotRecord; counts: { needs_you?: number; working?: number }; latestUpdatedAt?: number; latestNeedsYouItem?: unknown }>;
  itemsByProject: Readonly<Record<string, readonly unknown[] | undefined>>;
  needsYouItems: readonly NeedsYouItem[];
  rooms: readonly BotRoomRecord[];
}): AssistantQuickRailItem[] {
  const mainStatus: QuickRailVisualStatus = input.mainBusy
    ? "working"
    : input.mainHasError
      ? "error"
      : input.mainUnread > 0
        ? "needs_you"
        : "idle";
  const mainItem: AssistantQuickRailItem = {
    id: "main",
    kind: "main",
    name: input.mainName.trim() || "小羊",
    roleLabel: "主助理",
    status: mainStatus,
    statusText: formatCompanionActivityStatus({
      busy: input.mainBusy,
      lastTs: input.mainLastTs,
      online: input.mainOnline,
    }),
    summary: input.mainSummary.trim() || (input.mainBusy ? "正在整理回复…" : "全局调度与日常协作"),
    unreadCount: Math.max(0, input.mainUnread),
    lastActiveTs: input.mainLastTs,
    avatarSrc: input.mainAvatarSrc,
    modelLabel: input.mainModelLabel,
  };

  const directById = directRoomIndex(input.rooms);
  const directByBot = new Map<string, BotRoomRecord[]>();
  for (const room of directById.values()) {
    const bid = room.directBotId;
    if (!bid) continue;
    const list = directByBot.get(bid);
    if (list) list.push(room);
    else directByBot.set(bid, [room]);
  }

  const seen = new Set<string>(["main"]);
  const botItems: AssistantQuickRailItem[] = [];
  for (const entry of input.projects) {
    const bot = entry?.bot;
    if (!bot?.projectId || seen.has(bot.projectId)) continue;
    seen.add(bot.projectId);
    const records = input.itemsByProject[bot.projectId];
    const member = rosterMember(
      entry as Parameters<typeof rosterMember>[0],
      (Array.isArray(records) ? records : []) as Parameters<typeof rosterMember>[1],
      input.needsYouItems,
      directByBot.get(bot.projectId) ?? [],
    );
    const isFailed = member.focus === "failed" || member.focus === "unverified";
    const isWorking = member.focus === "working" || member.directBusy;
    const isNeeds = member.focus === "needs" || member.needsCount > 0;
    const status: QuickRailVisualStatus = isWorking
      ? "working"
      : isFailed
        ? "error"
        : isNeeds
          ? "needs_you"
          : "idle";
    const roleText =
      bot.specialty?.trim() ||
      (bot.roleKind ? BOT_ROLE_KIND_LABELS[bot.roleKind] : "") ||
      "专项助理";
    const statusText = isWorking
      ? "正在回复"
      : isFailed
        ? "上次回复失败"
        : isNeeds
          ? `${Math.max(1, member.needsCount)} 项待处理`
          : formatCompanionActivityStatus({
              busy: false,
              lastTs: member.latestUpdatedAt,
              online: input.mainOnline,
            });
    botItems.push({
      id: bot.projectId,
      kind: "bot",
      name: bot.name || bot.projectId,
      roleLabel: roleText,
      status,
      statusText,
      summary: member.taskLine || "随时待命",
      unreadCount: Math.max(0, member.needsCount),
      lastActiveTs: member.latestUpdatedAt,
      avatarSubject: bot,
      bot,
      targetRoomId: member.targetRoomId,
      failedRoomId: member.failedRooms[0],
      modelLabel: formatBotModelLabel(bot),
    });
  }

  return [mainItem, ...botItems];
}

/** Reactive unified hook feeding both `AssistantQuickRail` and `AssistantDotCompanionCard`. */
export function useAssistantQuickRailModel() {
  const customName = assistantAvatarStore.use((s) => s.customName);
  const avatarId = assistantAvatarStore.use((s) => s.avatarId);
  const cfg = assistantConfigStore.use((s) => s.config);
  const serverBusy = assistantStore.use((s) => s.busy);
  const serverItems = assistantStore.use((s) => s.items);
  const agentMode = assistantDriverStore.use((s) => s.mode === "agent");
  const driverBusy = assistantDriverStore.use((s) => s.busy);
  const driverMessages = assistantDriverStore.use((s) => s.messages);
  const online = liveStore.use((s) => s.link === "online");
  const server = settingsStore.use((s) => s.server);
  const effectiveOnline = online || isMockServer(server);
  const overview = projectBotStore.use((s) => s.overview);
  const itemsByProject = projectBotStore.use((s) => s.itemsByProject);
  const rooms = botCollaborationStore.use((s) => s.rooms);
  const needsYou = botCollaborationStore.use((s) => s.needsYou);
  const nav = assistantStageNavStore.use((s) => s);

  const mainName = resolveAssistantDisplayName(customName, cfg?.name);
  const mainAvatarSrc = useMemo(
    () => resolveSidebarAssistantAvatarSrc(avatarId, assetUrl) || assetUrl("companions/color-xiaoyang/default.webp"),
    [avatarId],
  );

  const mainBusy = agentMode ? driverBusy : serverBusy;
  const latestMainItem = agentMode ? driverMessages.at(-1) : serverItems.at(-1);
  const mainLastTs = latestMainItem?.ts ?? 0;
  const mainHasError = Boolean(!agentMode && serverItems.at(-1)?.role === "assistant" && serverItems.at(-1)?.error);
  const mainPendingCount = useMemo(
    () => serverItems.filter((it) => it.action?.state === "pending").length,
    [serverItems],
  );
  const mainSummary = useMemo(() => {
    if (mainBusy) return "正在思考与处理…";
    if (mainHasError) return "上次回复未完成";
    if (mainPendingCount > 0) return `${mainPendingCount} 项操作待确认`;
    const raw = latestMainItem?.text?.replace(/\s+/g, " ").trim() ?? "";
    return raw ? raw.slice(0, 48) : "全局调度与日常协作";
  }, [latestMainItem?.text, mainBusy, mainHasError, mainPendingCount]);

  const mainModelLabel = useMemo(() => {
    if (cfg?.executionMode === "acp") {
      return cfg.acp?.model || cfg.acp?.harness || "本地智能体";
    }
    return cfg?.models?.[0]?.model || "默认模型";
  }, [cfg]);

  const items = useMemo(
    () =>
      buildAssistantQuickRailItems({
        mainName,
        mainAvatarSrc,
        mainBusy,
        mainOnline: effectiveOnline,
        mainHasError,
        mainLastTs,
        mainUnread: mainPendingCount,
        mainSummary,
        mainModelLabel,
        projects: (overview?.projects ?? []) as Parameters<typeof buildAssistantQuickRailItems>[0]["projects"],
        itemsByProject,
        needsYouItems: needsYou?.items ?? [],
        rooms,
      }),
    [
      mainName,
      mainAvatarSrc,
      mainBusy,
      effectiveOnline,
      mainHasError,
      mainLastTs,
      mainPendingCount,
      mainSummary,
      mainModelLabel,
      overview,
      itemsByProject,
      needsYou,
      rooms,
    ],
  );

  const activeItem = useMemo(
    () => items.find((it) => it.id === nav.activeAssistantId) ?? items[0]!,
    [items, nav.activeAssistantId],
  );

  return {
    items,
    activeItem,
    activeAssistantId: activeItem.id,
    density: resolveQuickRailDensity(items.length),
    switchSeq: nav.switchSeq,
    switchDirection: nav.switchDirection,
  };
}

/**
 * Plays a lightweight 180ms GPU-composited directional crossfade + 6px vertical glide on the
 * centered stage portrait & chat head when switching assistants (zero remount, zero layout thrash).
 */
export function useAssistantStageGlide(paneRef: RefObject<HTMLElement | null>, active: boolean): void {
  const switchSeq = assistantStageNavStore.use((s) => s.switchSeq);
  const switchDirection = assistantStageNavStore.use((s) => s.switchDirection);

  useEffect(() => {
    if (!active || switchSeq <= 0 || switchDirection === 0) return;
    const root = paneRef.current;
    if (!root || typeof document === "undefined") return;
    if (prefersReducedMotion()) return;
    const html = document.documentElement;
    if (
      html.dataset.platform === "linux-webkit" ||
      html.dataset.windowInactive === "true" ||
      html.hasAttribute("data-calm") ||
      html.hasAttribute("data-idle")
    ) {
      return;
    }
    const dy = switchDirection > 0 ? 6 : -6;
    const targets = [
      root.querySelector<HTMLElement>(".asst-avatar-stage.is-stage, .asst-collab-stage-head"),
      root.querySelector<HTMLElement>(".asst-stage-lower > .asst-chat-scroll"),
    ].filter((el): el is HTMLElement => Boolean(el && typeof el.animate === "function"));

    const anims = targets.map((el) =>
      el.animate(
        [
          { opacity: 0.78, transform: `translate3d(0, ${dy}px, 0)` },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "none" },
      ),
    );
    return () => {
      for (const a of anims) {
        try {
          a.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [active, paneRef, switchDirection, switchSeq]);
}
