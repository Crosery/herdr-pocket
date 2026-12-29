/**
 * Pure state machine & layout helpers for the assistant stage, start composition,
 * identity anchor collision guard, and companion team preview.
 * Strictly zero DOM/network side effects so every transition is deterministically testable.
 */
import { readPluginSetupCard, type AssistantExecutionMode, type AssistantItem } from "@herdr-pocket/protocol";
import { voiceCallStore, type VoiceCallState } from "./voiceCall";
import type { AssistantPhoneIdentityOption, AssistantPhoneLayout } from "./assistantPhoneTypes";

export type CallStateView = VoiceCallState & { startedAt?: number | null };

let fallbackCallStartedAt: number | null = null;

/** Resolve call answer timestamp from VoiceCallState (or track ready-state start locally across drawer toggles). */
export function resolveCallStartedAt(
  state: { status: VoiceCallState["status"]; startedAt?: number | null },
  now = Date.now(),
): number | null {
  if (typeof state.startedAt === "number" && Number.isFinite(state.startedAt)) {
    fallbackCallStartedAt = state.startedAt;
    return state.startedAt;
  }
  if (state.status === "ready") {
    if (fallbackCallStartedAt === null) fallbackCallStartedAt = now;
    return fallbackCallStartedAt;
  }
  if (state.status === "idle") {
    fallbackCallStartedAt = null;
  }
  return null;
}

voiceCallStore.subscribe(() => {
  resolveCallStartedAt(voiceCallStore.get() as CallStateView);
});

/** Format elapsed call time as mm:ss once the call is active. */
export function formatCallDuration(startedAt: number | null | undefined, now = Date.now()): string {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return "";
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const mins = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
  const secs = String(totalSeconds % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

export function formatCallMiniSub(
  state: Pick<CallStateView, "status" | "muted">,
  duration: string,
): string {
  if (state.status === "connecting") return "正在接通…";
  const label = state.muted ? "已静音" : "点此回到通话";
  return duration ? `${duration} · ${label}` : label;
}

export function formatCallOverlayStatus(
  state: Pick<VoiceCallState, "status" | "task" | "assistant" | "muted">,
): string {
  if (state.status === "connecting") return "正在接通小羊…";
  const task = state.task?.trim();
  if (task) return `正在处理：${task}`;
  if (state.assistant === "speaking") return "小羊正在说…";
  if (state.assistant === "thinking") return "小羊在想…";
  if (state.muted) return "麦克风已静音";
  return "我在听，直接说话就行";
}

export function getAssistantReplyErrorRecoveryCopy(executionMode?: AssistantExecutionMode): {
  prompt: string;
  primaryLabel: string;
  secondaryLabel: string;
  isAcp: boolean;
} {
  if (executionMode === "acp") {
    return {
      prompt: "当前电脑智能体未能完成回复，可重试或切换智能体/模型：",
      primaryLabel: "切换智能体或模型",
      secondaryLabel: "助理设置",
      isAcp: true,
    };
  }
  return {
    prompt: "当前模型未能响应，可直接改用电脑里已安装的编程助手回复：",
    primaryLabel: "快速切换电脑助手",
    secondaryLabel: "检查模型设置",
    isAcp: false,
  };
}

export type AssistantStageKind =
  | "connecting_empty"
  | "load_error_empty"
  | "ready_empty"
  | "no_model_empty"
  | "active_thread";

export interface AssistantStageStateInput {
  items: readonly AssistantItem[];
  busy: boolean;
  loaded: boolean;
  ready: boolean;
  error?: string | null;
  link: string;
  server?: string | null;
  isMock: boolean;
  driverMode: "model" | "agent";
  hasEffectiveDriverAgent: boolean;
  hasPrimaryModel: boolean;
  isAcpExecution: boolean;
  hasReadyLocalHarness: boolean;
}

export interface AssistantStageViewModel {
  kind: AssistantStageKind;
  isStartLayout: boolean;
  canSend: boolean;
  canRetryLoad: boolean;
  hasVisibleMessages: boolean;
  statusLine: string | null;
}

const PLACEHOLDER_ONLY_TEXT_RE = /^(?:…+|\.{3})$/;

/**
 * Determines whether a single assistant timeline item contains user-visible content.
 * Whitespace or placeholder-only assistant projections do NOT count as visible messages,
 * whereas attachments, action cards, connector/plugin setup cards, notices, tool/thinking
 * traces, errors, or genuinely streaming/pending turns DO count as visible messages.
 */
export function isVisibleAssistantItem(item: AssistantItem | null | undefined): boolean {
  if (!item) return false;
  if (item.streaming === true || item.thinkingStreaming === true) return true;
  if (item.error === true) return true;
  if (Array.isArray(item.attachments) && item.attachments.length > 0) return true;
  if (item.action) return true;
  if (item.notice) return true;
  if (item.connectorSetupCard) return true;
  if (item.setupCard || readPluginSetupCard(item)) return true;
  if (Array.isArray(item.traceSteps) && item.traceSteps.length > 0) return true;
  if (Array.isArray(item.steps) && item.steps.length > 0) return true;
  if (typeof item.thinking === "string" && item.thinking.trim().length > 0) return true;
  if (
    (Array.isArray(item.anchors) && item.anchors.length > 0) ||
    (Array.isArray(item.collapsibleDetails) && item.collapsibleDetails.length > 0) ||
    (Array.isArray(item.actions) && item.actions.length > 0)
  ) {
    return true;
  }
  const cleanText = typeof item.text === "string" ? item.text.trim() : "";
  if (!cleanText) return false;
  if (item.role !== "user" && PLACEHOLDER_ONLY_TEXT_RE.test(cleanText)) {
    return false;
  }
  return true;
}

export function hasVisibleAssistantMessages(items: readonly AssistantItem[]): boolean {
  for (const item of items) {
    if (isVisibleAssistantItem(item)) return true;
  }
  return false;
}

export function resolveAssistantStageState(input: AssistantStageStateInput): AssistantStageViewModel {
  const hasVisibleMessages = hasVisibleAssistantMessages(input.items);
  const isAgentMode = input.driverMode === "agent";
  const hasServer = Boolean(input.server?.trim());
  const linkDeliverable = input.isMock || input.link === "online";
  const cleanError = typeof input.error === "string" ? input.error.trim() : "";
  const hasUsableEngine = isAgentMode
    ? input.hasEffectiveDriverAgent
    : input.isMock ||
      input.ready ||
      input.hasPrimaryModel ||
      input.isAcpExecution ||
      input.hasReadyLocalHarness;

  if (hasVisibleMessages || input.busy) {
    return {
      kind: "active_thread",
      isStartLayout: false,
      canSend: isAgentMode ? input.hasEffectiveDriverAgent : linkDeliverable && hasUsableEngine,
      canRetryLoad: Boolean(cleanError),
      hasVisibleMessages,
      statusLine: cleanError || null,
    };
  }

  if (cleanError) {
    return {
      kind: "load_error_empty",
      isStartLayout: true,
      canSend: false,
      canRetryLoad: true,
      hasVisibleMessages: false,
      statusLine: cleanError,
    };
  }

  if (!hasServer || !linkDeliverable || !input.loaded) {
    let statusLine = "正在同步对话记录，内容会先保留在输入框里";
    if (!hasServer) {
      statusLine = "尚未连接中继，内容会先保留在输入框里";
    } else if (!linkDeliverable && input.link === "offline") {
      statusLine = "当前已离线，连接恢复后即可发送";
    } else if (!linkDeliverable) {
      statusLine = "正在连接中继，内容会先保留在输入框里";
    }
    return {
      kind: "connecting_empty",
      isStartLayout: true,
      canSend: false,
      canRetryLoad: false,
      hasVisibleMessages: false,
      statusLine,
    };
  }

  if (!hasUsableEngine) {
    return {
      kind: "no_model_empty",
      isStartLayout: true,
      canSend: false,
      canRetryLoad: false,
      hasVisibleMessages: false,
      statusLine: isAgentMode
        ? "当前没有选中的在线会话，请选择其他能力或进入设置"
        : "还没有可用的回复模型，可选择已发现的能力或进入设置",
    };
  }

  return {
    kind: "ready_empty",
    isStartLayout: true,
    canSend: true,
    canRetryLoad: false,
    hasVisibleMessages: false,
    statusLine: null,
  };
}

import { resolveStageRailReservedPx, type StageRailMode } from "./assistantStageRail";
export { resolveStageRailReservedPx, type StageRailMode };

export type StageAnchorFit = "full" | "compact" | "compact-safe";

export interface StageAnchorMeasurement {
  /** Measured half-width of the full anchor (avatar + vertical/inline caption). */
  fullHalfWidthPx?: number;
  /** Measured half-width of the caption-collapsed avatar anchor (never shrinks the 58px portrait). */
  compactHalfWidthPx?: number;
  /** Measured right-rail width including outer gutter when mounted. */
  railReservedPx?: number;
}

const ANCHOR_FULL_HALF_WIDTH_PX = 128;
/** True 58px portrait radius (29px) + 6px horizontal comfort pad — never assumes a shrunken 20px circle. */
const ANCHOR_COMPACT_HALF_WIDTH_PX = 35;
const ANCHOR_FULL_CLEARANCE_PX = 12;
const ANCHOR_COMPACT_CLEARANCE_PX = 10;
const RAIL_OUTER_GUTTER_PX = 16;

/**
 * Measures the real rendered top identity anchor (58px portrait + caption) and open right rail
 * inside `.v3-asst-body` so collision detection uses actual DOM geometry instead of guessing.
 */
export function measureStageAnchorBounds(stageRoot: HTMLElement | null): StageAnchorMeasurement | undefined {
  if (!stageRoot || typeof stageRoot.querySelector !== "function") return undefined;
  const anchorEl = stageRoot.querySelector<HTMLElement>(".asst-avatar-stage.is-stage .asst-dot-mascot-anchor");
  const frameEl = stageRoot.querySelector<HTMLElement>(".asst-avatar-stage.is-stage .asst-bighead-frame");
  const captionEl = stageRoot.querySelector<HTMLElement>(".asst-avatar-stage.is-stage .asst-stage-caption");
  const railEl = stageRoot.querySelector<HTMLElement>(
    ":scope > .v3-dot-card, :scope > .v3-dot-drawer, :scope > .v3-asst-inline-browser",
  );
  const frameW = frameEl ? Math.ceil(frameEl.getBoundingClientRect().width) : 0;
  const captionW = captionEl ? Math.ceil(captionEl.getBoundingClientRect().width) : 0;
  const anchorW = anchorEl ? Math.ceil(anchorEl.getBoundingClientRect().width) : 0;
  const railW = railEl ? Math.ceil(railEl.getBoundingClientRect().width) : 0;
  const compactHalfWidthPx = frameW > 0 ? Math.max(ANCHOR_COMPACT_HALF_WIDTH_PX, Math.ceil(frameW / 2) + 6) : undefined;
  const measuredFullW = Math.max(anchorW, captionW > 0 ? captionW + 24 : 0, frameW > 0 ? frameW + 24 : 0);
  const fullHalfWidthPx = measuredFullW > 0 ? Math.max(compactHalfWidthPx ?? ANCHOR_COMPACT_HALF_WIDTH_PX, Math.ceil(measuredFullW / 2)) : undefined;
  const railReservedPx = railW > 0 ? railW + RAIL_OUTER_GUTTER_PX : undefined;
  if (compactHalfWidthPx === undefined && fullHalfWidthPx === undefined && railReservedPx === undefined) {
    return undefined;
  }
  return { fullHalfWidthPx, compactHalfWidthPx, railReservedPx };
}

export function sameStageAnchorMeasurement(
  a: StageAnchorMeasurement | undefined,
  b: StageAnchorMeasurement | undefined,
): boolean {
  return (
    a?.fullHalfWidthPx === b?.fullHalfWidthPx &&
    a?.compactHalfWidthPx === b?.compactHalfWidthPx &&
    a?.railReservedPx === b?.railReservedPx
  );
}

/**
 * Ensures the stationary 58px top identity anchor never collides with an open right card/drawer
 * or an open left-docked assistant phone:
 * 1. `"full"`: 58px avatar + vertical caption centered on full stage width.
 * 2. `"compact"`: collapses caption ONLY while keeping the full 58px portrait centered on stage.
 * 3. `"compact-safe"`: shifts the 58px portrait safely clear of open left/right rails without ever shrinking it.
 */
export function computeStageAnchorFit(
  stageWidth: number,
  railMode: StageRailMode,
  measured?: StageAnchorMeasurement,
  leftReservedPx = 0,
): StageAnchorFit {
  const safeLeft = Number.isFinite(leftReservedPx) && leftReservedPx > 0 ? leftReservedPx : 0;
  if ((railMode === "none" && safeLeft <= 0) || !Number.isFinite(stageWidth)) return "full";
  const fallbackReserved = resolveStageRailReservedPx(stageWidth, railMode);
  const reserved =
    railMode === "none"
      ? 0
      : typeof measured?.railReservedPx === "number" && Number.isFinite(measured.railReservedPx) && measured.railReservedPx > 0
        ? Math.max(fallbackReserved, measured.railReservedPx)
        : fallbackReserved;
  if (reserved <= 0 && safeLeft <= 0) return "full";
  const fullHalf =
    typeof measured?.fullHalfWidthPx === "number" && Number.isFinite(measured.fullHalfWidthPx) && measured.fullHalfWidthPx > 0
      ? measured.fullHalfWidthPx
      : ANCHOR_FULL_HALF_WIDTH_PX;
  const compactHalf =
    typeof measured?.compactHalfWidthPx === "number" && Number.isFinite(measured.compactHalfWidthPx) && measured.compactHalfWidthPx > 0
      ? Math.max(ANCHOR_COMPACT_HALF_WIDTH_PX, measured.compactHalfWidthPx)
      : ANCHOR_COMPACT_HALF_WIDTH_PX;
  const centerX = stageWidth / 2;
  const railLeft = stageWidth - reserved;
  const fitsRightFull = reserved <= 0 || centerX + fullHalf <= railLeft - ANCHOR_FULL_CLEARANCE_PX;
  const fitsLeftFull = safeLeft <= 0 || centerX - fullHalf >= safeLeft + ANCHOR_FULL_CLEARANCE_PX;
  if (fitsRightFull && fitsLeftFull) {
    return "full";
  }
  const fitsRightCompact = reserved <= 0 || centerX + compactHalf <= railLeft - ANCHOR_COMPACT_CLEARANCE_PX;
  const fitsLeftCompact = safeLeft <= 0 || centerX - compactHalf >= safeLeft + ANCHOR_COMPACT_CLEARANCE_PX;
  if (fitsRightCompact && fitsLeftCompact) {
    return "compact";
  }
  return "compact-safe";
}

export interface StartSuggestionItem {
  id: "todos" | "resume" | "files";
  label: string;
  draft: string;
}

export interface StartNeedsYouHint {
  id: string;
  source: string;
  sourceLabel: string;
  title: string;
  summary?: string;
  actionLabel: string;
  agentKey?: string;
  botId?: string;
}

export type StartGuidanceModel =
  | { kind: "needs_you"; item: StartNeedsYouHint }
  | { kind: "suggestions"; items: readonly StartSuggestionItem[] };

const SUGGESTION_TODOS: StartSuggestionItem = {
  id: "todos",
  label: "看看待办",
  draft: "帮我看看今天有哪些待办需要跟进",
};

const SUGGESTION_RESUME: StartSuggestionItem = {
  id: "resume",
  label: "接着上次",
  draft: "接着上次的进展继续往下处理",
};

const SUGGESTION_FILES: StartSuggestionItem = {
  id: "files",
  label: "整理文件",
  draft: "帮我整理一下当前目录里的文件",
};

/**
 * Resolves the guidance strip under the start composer:
 * - If a real pending needs-you item exists, replaces the entire suggestion set (never stacked).
 * - Otherwise returns at most 3 lightweight suggestions, omitting「接着上次」when no prior context exists.
 */
export function resolveStartGuidance(input: {
  hasPriorContext: boolean;
  needsYouItem?: StartNeedsYouHint | null;
}): StartGuidanceModel {
  if (input.needsYouItem && input.needsYouItem.title.trim()) {
    return { kind: "needs_you", item: input.needsYouItem };
  }
  const items: StartSuggestionItem[] = input.hasPriorContext
    ? [SUGGESTION_TODOS, SUGGESTION_RESUME, SUGGESTION_FILES]
    : [SUGGESTION_TODOS, SUGGESTION_FILES];
  return { kind: "suggestions", items };
}

/**
 * Suggestion click rule: fills editable draft ONLY when the user has not already typed text;
 * never overwrites an existing draft and never triggers direct send.
 */
export function applyStartSuggestionDraft(
  currentDraft: string,
  suggestionDraft: string,
): { nextDraft: string; applied: boolean } {
  if (currentDraft.trim().length > 0) {
    return { nextDraft: currentDraft, applied: false };
  }
  return { nextDraft: suggestionDraft, applied: true };
}

export interface FirstSendTransitionEnv {
  fromStart: boolean;
  toStart: boolean;
  userInitiatedSend: boolean;
  reducedMotion: boolean;
  documentVisible: boolean;
  appFocused: boolean;
  calmOrLowPower: boolean;
}

/**
 * One-shot FLIP transition plays ONLY when transitioning from start stage to active thread
 * immediately after an accepted user send, and NEVER on initial history hydration, resize,
 * foreground resume, reduced motion, unfocused window, or low-power/calm mode.
 */
export function shouldAnimateFirstSendTransition(env: FirstSendTransitionEnv): boolean {
  return (
    env.fromStart &&
    !env.toStart &&
    env.userInitiatedSend &&
    !env.reducedMotion &&
    env.documentVisible &&
    env.appFocused &&
    !env.calmOrLowPower
  );
}

export type CompanionMemberStatus = "needs_you" | "working" | "idle";

export interface CompanionTeamSortableEntry {
  projectId: string;
  name: string;
  needsCount: number;
  workingCount: number;
  directBusy: boolean;
  latestUpdatedAt: number;
  taskLine: string;
}

export interface CompanionTeamPreviewEntry<T extends CompanionTeamSortableEntry> {
  entry: T;
  status: CompanionMemberStatus;
  statusLabel: string;
}

const STATUS_SORT_WEIGHT: Record<CompanionMemberStatus, number> = {
  needs_you: 2,
  working: 1,
  idle: 0,
};

export const COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT = 3;

export function selectCompanionTeamPreview<T extends CompanionTeamSortableEntry>(
  entries: readonly T[],
  maxPreview: number = COMPANION_TEAM_DEFAULT_PREVIEW_LIMIT,
): {
  visible: CompanionTeamPreviewEntry<T>[];
  all: CompanionTeamPreviewEntry<T>[];
  totalCount: number;
  overflowCount: number;
} {
  const decorated = entries.map((entry, index) => {
    const status: CompanionMemberStatus =
      entry.needsCount > 0
        ? "needs_you"
        : entry.directBusy || entry.workingCount > 0
          ? "working"
          : "idle";
    const statusLabel =
      status === "needs_you" ? "需回复" : status === "working" ? "进行中" : "空闲";
    return { entry, status, statusLabel, index };
  });

  decorated.sort((a, b) => {
    const weightDiff = STATUS_SORT_WEIGHT[b.status] - STATUS_SORT_WEIGHT[a.status];
    if (weightDiff !== 0) return weightDiff;
    const timeDiff = (b.entry.latestUpdatedAt || 0) - (a.entry.latestUpdatedAt || 0);
    if (timeDiff !== 0) return timeDiff;
    return a.index - b.index;
  });

  const all: CompanionTeamPreviewEntry<T>[] = decorated.map(({ entry, status, statusLabel }) => ({
    entry,
    status,
    statusLabel,
  }));
  const limit = Number.isFinite(maxPreview) ? Math.max(0, Math.floor(maxPreview)) : all.length;
  const visible = all.slice(0, limit);
  return {
    visible,
    all,
    totalCount: all.length,
    overflowCount: Math.max(0, all.length - visible.length),
  };
}

/** Exclusive panels have no reserved track in the grid but still occupy the whole stage.
 * Park ordinary panels. A live browser is not a disposable panel: keep its session mounted. */
export function fitPinnedPhone(layout: AssistantPhoneLayout, exclusive: boolean, browserOpen: boolean): AssistantPhoneLayout {
  if (layout.mode !== "docked" || (!exclusive && !layout.shouldYieldRightRail)) return layout;
  return browserOpen
    ? { ...layout, mode: "modal", padLeft: 0, shouldYieldRightRail: false }
    : { ...layout, shouldYieldRightRail: true };
}

/** The rail is five hit targets tall. Above this size the last target opens the full roster. */
const PARTY_SLOT_LIMIT = 5;

export function resolveAssistantParty(
  assistants: readonly AssistantPhoneIdentityOption[],
  activeId: string,
  unreadById: Readonly<Record<string, number>>,
) {
  // Pin the owner first, then freeze by durable ID, not display name, timestamps, activity or unread.
  // Reopening a phone unmounts the rail, so this order must not depend on a component's lifetime.
  const unique = new Map(assistants.filter(a => a.id).map(a => [a.id, a]));
  const members = [...unique.values()]
    .sort((a, b) => {
      if (a.id === b.id) return 0;
      if (a.id === "main" || b.id === "main") return a.id === "main" ? -1 : 1;
      return a.id < b.id ? -1 : 1;
    })
    .map(assistant => {
      const unread = unreadById[assistant.id] ?? 0;
      return { assistant, unread: Number.isSafeInteger(unread) && unread > 0 ? unread : 0 };
    });
  const current = members.find(m => m.assistant.id === activeId) ?? members[0];
  const overflow = members.length > PARTY_SLOT_LIMIT;
  const visible = members.slice(0, overflow ? PARTY_SLOT_LIMIT - 1 : PARTY_SLOT_LIMIT);
  // Keep the active identity available even when chosen through search.
  if (current && !visible.includes(current)) visible[visible.length - 1] = current;
  const hiddenUnread = members.reduce((sum, member) => visible.includes(member) ? sum : sum + member.unread, 0);
  return { members, visible, current, hiddenCount: members.length - visible.length, hiddenUnread };
}
