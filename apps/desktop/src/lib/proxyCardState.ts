/**
 * Pure state, draft-safety, and field-partition helpers for `AssistantProjectProxyCard`
 * and `ProjectOverviewStrip`.
 *
 * Security & UX invariants:
 * - Single expanded surface at any moment (`none` | `details` | `reply` | `advisor`).
 * - `draftEdits` stores ONLY sparse user-modified field overrides so background server
 *   snapshot refreshes update untouched fields cleanly without stale clobbering.
 * - Browse mode and 1-click `accept_all` strictly evaluate the current server snapshot
 *   (`serverAlignment`) and NEVER read hidden/canceled unsubmitted draft fields.
 * - Dirty unsubmitted drafts block silent cross-version approval until the user explicitly
 *   resumes editing or discards the draft.
 * - Adopting an Advisor preference populates the draft without overwriting existing user text
 *   and never auto-approves.
 * - Cross-item/owner async responses are fenced by `(targetKey, requestEpoch)`.
 */
import {
  PROJECT_ALIGNMENT_REQUIRED_FIELDS,
  validateProjectAlignmentSpec,
  type ProjectAlignmentField,
  type ProjectAlignmentSpec,
  type ProjectBotOverviewSnapshot,
  type ProjectItemStatus,
} from "@herdr-pocket/protocol";

export type ProxyCardActivePanel = "none" | "details" | "reply" | "advisor";
export type ProxyDecisionMode = "mutable" | "working_readonly" | "terminal_readonly";

export function resolveProxyDecisionMode(status: ProjectItemStatus | string | undefined): ProxyDecisionMode {
  if (status === "working") return "working_readonly";
  if (status === "done" || status === "canceled") return "terminal_readonly";
  return "mutable";
}

export function isProxyItemDecisionMutable(status: ProjectItemStatus | string | undefined): boolean {
  return resolveProxyDecisionMode(status) === "mutable";
}

/** High-signal fields always surfaced inline on the note when present in the server snapshot. */
export const PROXY_KEY_FACT_FIELDS = ["goal", "constraints", "outOfScope"] as const;
const KEY_FACT_FIELD_SET = new Set<ProjectAlignmentField>(PROXY_KEY_FACT_FIELDS);

export interface ProxyStatSegment {
  kind: "needs_you" | "working" | "done";
  count: number;
  label: string;
}

export function normalizeAlignmentSnapshot(raw: unknown): Partial<ProjectAlignmentSpec> {
  if (!raw || typeof raw !== "object") return {};
  const src = raw as Record<string, unknown>;
  const out: Partial<ProjectAlignmentSpec> = {};
  for (const field of PROJECT_ALIGNMENT_REQUIRED_FIELDS) {
    const val = src[field];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) out[field] = trimmed;
    }
  }
  return out;
}

/**
 * Updates sparse user-edited field overrides relative to the current server snapshot.
 * Preserves raw untrimmed input during controlled typing (so trailing spaces & cursor
 * positions are never swallowed); trimming happens only in dirty/validation/submit checks.
 */
export function updateDraftFieldEdit(
  serverAlignment: Partial<ProjectAlignmentSpec>,
  currentEdits: Partial<ProjectAlignmentSpec>,
  field: ProjectAlignmentField,
  nextRawValue: string,
): Partial<ProjectAlignmentSpec> {
  const serverRaw = serverAlignment[field] ?? "";
  if (nextRawValue === serverRaw) {
    if (!(field in currentEdits)) return currentEdits;
    const copy = { ...currentEdits };
    delete copy[field];
    return copy;
  }
  return { ...currentEdits, [field]: nextRawValue };
}

/** Merges sparse user edits over the current server snapshot for explicit form submission only. */
export function buildEffectiveDraftAlignment(
  serverAlignment: Partial<ProjectAlignmentSpec>,
  draftEdits: Partial<ProjectAlignmentSpec>,
): Partial<ProjectAlignmentSpec> {
  const merged: Partial<ProjectAlignmentSpec> = { ...serverAlignment };
  for (const field of PROJECT_ALIGNMENT_REQUIRED_FIELDS) {
    if (field in draftEdits) {
      const val = (draftEdits[field] ?? "").trim();
      if (val) merged[field] = val;
      else delete merged[field];
    }
  }
  return merged;
}

export function isDraftDirty(
  serverAlignment: Partial<ProjectAlignmentSpec>,
  draftEdits: Partial<ProjectAlignmentSpec>,
  replyText: string,
): boolean {
  if (replyText.trim().length > 0) return true;
  for (const field of PROJECT_ALIGNMENT_REQUIRED_FIELDS) {
    if (!(field in draftEdits)) continue;
    const serverVal = (serverAlignment[field] ?? "").trim();
    const draftVal = (draftEdits[field] ?? "").trim();
    if (serverVal !== draftVal) return true;
  }
  return false;
}

export type DirectAcceptCheck =
  | { ok: true }
  | { ok: false; reason: "incomplete_server_spec" | "dirty_unsubmitted_draft" };

/**
 * Evaluates whether 1-click `accept_all` may submit the server snapshot directly.
 * Unsubmitted edits in `draftEdits` can never promote an incomplete server item to acceptable,
 * nor can hidden/canceled edits sneak into `accept_all` or silently cross versions.
 */
export function canAcceptServerSnapshotDirectly(
  serverAlignment: Partial<ProjectAlignmentSpec>,
  draftEdits: Partial<ProjectAlignmentSpec>,
  replyText: string,
): DirectAcceptCheck {
  if (!validateProjectAlignmentSpec(serverAlignment).ok) {
    return { ok: false, reason: "incomplete_server_spec" };
  }
  if (isDraftDirty(serverAlignment, draftEdits, replyText)) {
    return { ok: false, reason: "dirty_unsubmitted_draft" };
  }
  return { ok: true };
}

/**
 * Brings an Advisor preferred option into the custom-reply draft without overwriting
 * existing user draft text and without auto-approving.
 */
export function mergeAdvisorAdoptionIntoDraft(currentReplyText: string, optionLabel: string): string {
  const opt = optionLabel.trim();
  if (!opt) return currentReplyText;
  const line = `采纳顾问倾向方案：${opt}`;
  const trimmed = currentReplyText.trim();
  if (!trimmed) return line;
  if (trimmed.includes(opt)) return currentReplyText;
  return `${currentReplyText.replace(/\s+$/, "")}\n${line}`;
}

export function splitProxyAlignmentFields(serverAlignment: Partial<ProjectAlignmentSpec>): {
  keyFacts: Array<{ field: ProjectAlignmentField; value: string }>;
  extraFields: Array<{ field: ProjectAlignmentField; value: string }>;
  missingFields: ProjectAlignmentField[];
} {
  const keyFacts: Array<{ field: ProjectAlignmentField; value: string }> = [];
  const extraFields: Array<{ field: ProjectAlignmentField; value: string }> = [];
  const missingFields: ProjectAlignmentField[] = [];

  for (const field of PROXY_KEY_FACT_FIELDS) {
    const value = (serverAlignment[field] ?? "").trim();
    if (value) keyFacts.push({ field, value });
  }
  for (const field of PROJECT_ALIGNMENT_REQUIRED_FIELDS) {
    const value = (serverAlignment[field] ?? "").trim();
    if (!value) {
      missingFields.push(field);
    } else if (!KEY_FACT_FIELD_SET.has(field)) {
      extraFields.push({ field, value });
    }
  }
  return { keyFacts, extraFields, missingFields };
}

export function toggleProxyPanel(
  current: ProxyCardActivePanel,
  target: Exclude<ProxyCardActivePanel, "none">,
): ProxyCardActivePanel {
  return current === target ? "none" : target;
}

export function isProxyResponseStillCurrent(
  expectedTargetKey: string,
  currentTargetKey: string,
  expectedEpoch: number,
  currentEpoch: number,
): boolean {
  return expectedTargetKey === currentTargetKey && expectedEpoch === currentEpoch;
}

/** Formats strictly non-zero project status counts so noisy zero counters (`已完成 0`) never render. */
export function buildNonZeroProjectStats(
  totals: ProjectBotOverviewSnapshot["totals"] | null | undefined,
): ProxyStatSegment[] {
  if (!totals) return [];
  const out: ProxyStatSegment[] = [];
  if ((totals.needs_you ?? 0) > 0) out.push({ kind: "needs_you", count: totals.needs_you, label: `需要你 ${totals.needs_you}` });
  if ((totals.working ?? 0) > 0) out.push({ kind: "working", count: totals.working, label: `工作中 ${totals.working}` });
  if ((totals.done ?? 0) > 0) out.push({ kind: "done", count: totals.done, label: `已完成 ${totals.done}` });
  return out;
}

export interface SingleCardPinInput {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  scrollerTop: number;
  cardTop: number;
  cardHeight: number;
  /** Top fade-mask clearance inside `.asst-chat-scroll` (28px mask + 2px breathing). */
  topFadePx?: number;
}

/**
 * Computes the ideal bottom-pinned `scrollTop` when a single collapsed pending proxy card
 * sits at the end of `.asst-chat-scroll`. Prevents blind `scrollHeight` pinning from shoving
 * the card's header (`项目名 · 需要你 · 管理`) up into the 28px top fade mask while leaving
 * empty composer-clearance void underneath, without interfering with manual history reading.
 */
export function computeSingleCardPinnedScrollTop(input: SingleCardPinInput): number {
  const maxTop = Math.max(0, input.scrollHeight - input.clientHeight);
  if (maxTop <= 0 || input.clientHeight <= 0 || input.cardHeight <= 0) return maxTop;
  const topFadePx = input.topFadePx ?? 30;
  const safeTop = input.scrollerTop + topFadePx;
  const projectedTopAtMax = input.cardTop - (maxTop - input.scrollTop);
  if (projectedTopAtMax >= safeTop) return maxTop;
  const cardTopScroll = Math.max(0, Math.round(input.scrollTop + (input.cardTop - safeTop)));
  return Math.min(maxTop, cardTopScroll);
}

/** Resolves the bottom-pinned scrollTop for `.asst-chat-scroll`, framing a single collapsed pending proxy card cleanly below the top fade mask. */
export function resolveAssistantPinnedScrollTop(el: HTMLElement): number {
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  if (maxTop <= 0) return 0;
  const singleCard = el.querySelector<HTMLElement>(
    '.asst-project-overview-strip.is-single-pending [data-testid="assistant-project-proxy-card"][data-active-panel="none"][data-more-open="false"]',
  );
  if (!singleCard) return maxTop;
  const scrollerRect = el.getBoundingClientRect();
  const cardRect = singleCard.getBoundingClientRect();
  return computeSingleCardPinnedScrollTop({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollerTop: scrollerRect.top,
    cardTop: cardRect.top,
    cardHeight: cardRect.height,
  });
}
