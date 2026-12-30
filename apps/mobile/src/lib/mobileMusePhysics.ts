/**
 * Pure, React-Native-free mobile motion physics, rect-collision layout solver,
 * feathered streaming text state, calm 3-act waiting cadence, keyboard-synced
 * companion progress, background-task tool classification, and single active
 * live-indicator deduplication with per-turn elapsed reset.
 */

export type TactileSurfaceVariant = "card" | "primary" | "microIcon";

export const TACTILE_SURFACE_PRESS_SCALE: Readonly<Record<TactileSurfaceVariant, number>> = {
  card: 0.95,
  primary: 0.9,
  microIcon: 0.85,
} as const;

export const AVATAR_CROSSFADE_DURATION_MS = 300;
export const DISCLOSURE_COLLAPSED_DEG = 0;
export const DISCLOSURE_EXPANDED_DEG = 90;

export function resolveTactileSurfaceScale(variant: TactileSurfaceVariant, pressed: boolean, reducedMotion: boolean): number {
  if (!pressed || reducedMotion) return 1;
  return TACTILE_SURFACE_PRESS_SCALE[variant] ?? 0.95;
}

export function resolveDisclosureAngleDeg(expanded: boolean): number {
  return expanded ? DISCLOSURE_EXPANDED_DEG : DISCLOSURE_COLLAPSED_DEG;
}

// ---------------------------------------------------------------------------
// Rect-Collision Solver for Floating Live Status Pill
// ---------------------------------------------------------------------------

export const FLOATING_PILL_HEIGHT_PT = 32;
export const FLOATING_PILL_H_PAD_PT = 12;
export const FLOATING_PILL_CLEARANCE_PT = 8;

export interface UiRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FloatingPillCollisionInput {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pillWidth?: number;
  readonly pillHeight?: number;
  readonly clearance?: number;
  readonly safeTop?: number;
  readonly safeBottom?: number;
  readonly preferredY?: number;
  readonly preferredAnchor?: "top" | "bottom";
  readonly pillX?: number;
  readonly reservedRects: readonly UiRect[];
}

export interface FloatingPillCollisionResult {
  readonly top: number;
  readonly bottom: number;
  readonly offsetFromPreferred: number;
  readonly displaced: boolean;
  readonly collided: boolean;
  readonly fitsViewport: boolean;
  readonly minClearance: number;
}

function clampNum(v: number, lo: number, hi: number): number {
  return hi < lo ? lo : Math.max(lo, Math.min(hi, v));
}

function finiteNonNeg(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
}

function finitePos(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

function computeMinClearanceForTop(top: number, pillHeight: number, blockingRects: readonly UiRect[]): number {
  if (blockingRects.length === 0) return Number.POSITIVE_INFINITY;
  const bottom = top + pillHeight;
  let minGap = Number.POSITIVE_INFINITY;
  for (let i = 0; i < blockingRects.length; i += 1) {
    const r = blockingRects[i]!;
    const rTop = r.y;
    const rBottom = r.y + r.height;
    const gap = bottom <= rTop ? rTop - bottom : top >= rBottom ? top - rBottom : -Math.min(bottom - rTop, rBottom - top);
    if (gap < minGap) minGap = gap;
  }
  return minGap;
}

/**
 * Deterministically resolves the nearest non-overlapping vertical slot (`top`) for a
 * floating status pill inside viewport bounds with >= `clearance` (`8`pt) separation
 * from every horizontally overlapping reserved UI rect (header, composer, PiP/call pill).
 */
export function solveFloatingPillOffset(input: FloatingPillCollisionInput): FloatingPillCollisionResult {
  const viewportW = finiteNonNeg(input.viewportWidth, 390);
  const viewportH = finiteNonNeg(input.viewportHeight, 844);
  const pillHeight = finitePos(input.pillHeight, FLOATING_PILL_HEIGHT_PT);
  const clearance = finiteNonNeg(input.clearance, FLOATING_PILL_CLEARANCE_PT);
  const safeTop = finiteNonNeg(input.safeTop, 0);
  const safeBottom = finiteNonNeg(input.safeBottom, 0);

  const defaultPillW = Math.min(240, Math.max(80, viewportW - FLOATING_PILL_H_PAD_PT * 2));
  const pillWidth = finitePos(input.pillWidth, defaultPillW);
  const pillLeft =
    typeof input.pillX === "number" && Number.isFinite(input.pillX)
      ? clampNum(input.pillX, 0, Math.max(0, viewportW - pillWidth))
      : Math.max(0, (viewportW - pillWidth) / 2);
  const pillRight = pillLeft + pillWidth;

  const rawMinTop = safeTop + clearance;
  const rawMaxTop = viewportH - safeBottom - clearance - pillHeight;
  const fitsViewport = viewportH >= pillHeight && rawMinTop <= rawMaxTop;
  const minTop = fitsViewport ? rawMinTop : clampNum(safeTop, 0, Math.max(0, viewportH - pillHeight));
  const maxTop = fitsViewport
    ? rawMaxTop
    : clampNum(viewportH - safeBottom - pillHeight, minTop, Math.max(minTop, viewportH - pillHeight));

  const preferredTop =
    typeof input.preferredY === "number" && Number.isFinite(input.preferredY)
      ? clampNum(input.preferredY, minTop, maxTop)
      : input.preferredAnchor === "bottom"
        ? maxTop
        : minTop;

  const blockingRects: UiRect[] = [];
  for (let i = 0; i < input.reservedRects.length; i += 1) {
    const r = input.reservedRects[i];
    if (!r || !Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.width) || !Number.isFinite(r.height)) continue;
    if (r.width <= 0 || r.height <= 0) continue;
    if (r.x < pillRight + clearance && r.x + r.width > pillLeft - clearance) blockingRects.push(r);
  }

  const forbidden: Array<[number, number]> = [];
  for (let i = 0; i < blockingRects.length; i += 1) {
    const r = blockingRects[i]!;
    const fStart = r.y - pillHeight - clearance;
    const fEnd = r.y + r.height + clearance;
    if (fEnd <= minTop || fStart >= maxTop) continue;
    forbidden.push([Math.max(minTop, fStart), Math.min(maxTop, fEnd)]);
  }
  forbidden.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged: Array<[number, number]> = [];
  for (let i = 0; i < forbidden.length; i += 1) {
    const cur = forbidden[i]!;
    const prev = merged[merged.length - 1];
    if (!prev || cur[0] > prev[1]) merged.push([cur[0], cur[1]]);
    else if (cur[1] > prev[1]) prev[1] = cur[1];
  }

  const allowed: Array<[number, number]> = [];
  let cursor = minTop;
  for (let i = 0; i < merged.length; i += 1) {
    const [fStart, fEnd] = merged[i]!;
    if (fStart >= cursor && (fStart > cursor || computeMinClearanceForTop(cursor, pillHeight, blockingRects) >= clearance - 1e-6)) {
      allowed.push([cursor, fStart]);
    }
    if (fEnd > cursor) cursor = fEnd;
  }
  if (cursor < maxTop || (cursor === maxTop && computeMinClearanceForTop(maxTop, pillHeight, blockingRects) >= clearance - 1e-6)) {
    allowed.push([cursor, maxTop]);
  }

  const validIntervals = allowed.filter(
    ([a, b]) => b >= a && (b > a || computeMinClearanceForTop(a, pillHeight, blockingRects) >= clearance - 1e-6),
  );

  let chosenTop = preferredTop;
  let collided = false;

  if (validIntervals.length > 0) {
    let bestTop = validIntervals[0]![0];
    let bestDist = Number.POSITIVE_INFINITY;
    const preferLowerY = input.preferredAnchor !== "bottom";
    for (let i = 0; i < validIntervals.length; i += 1) {
      const [lo, hi] = validIntervals[i]!;
      const cand = clampNum(preferredTop, lo, hi);
      const dist = Math.abs(cand - preferredTop);
      if (dist < bestDist - 1e-9 || (Math.abs(dist - bestDist) <= 1e-9 && (preferLowerY ? cand < bestTop : cand > bestTop))) {
        bestDist = dist;
        bestTop = cand;
      }
    }
    chosenTop = bestTop;
  } else {
    const candidates = new Set<number>([minTop, maxTop, preferredTop]);
    for (let i = 0; i < blockingRects.length; i += 1) {
      const r = blockingRects[i]!;
      candidates.add(clampNum(r.y - pillHeight - clearance, minTop, maxTop));
      candidates.add(clampNum(r.y + r.height + clearance, minTop, maxTop));
      candidates.add(clampNum(r.y - pillHeight, minTop, maxTop));
      candidates.add(clampNum(r.y + r.height, minTop, maxTop));
      for (let j = i + 1; j < blockingRects.length; j += 1) {
        const b = blockingRects[j]!;
        if (b.y > r.y + r.height) candidates.add(clampNum((r.y + r.height + b.y - pillHeight) / 2, minTop, maxTop));
      }
    }
    let bestTop = preferredTop;
    let bestClear = Number.NEGATIVE_INFINITY;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const cand of candidates) {
      const clear = computeMinClearanceForTop(cand, pillHeight, blockingRects);
      const dist = Math.abs(cand - preferredTop);
      if (clear > bestClear + 1e-6 || (Math.abs(clear - bestClear) <= 1e-6 && dist < bestDist)) {
        bestClear = clear;
        bestDist = dist;
        bestTop = cand;
      }
    }
    chosenTop = bestTop;
    collided = bestClear < clearance - 1e-6;
  }

  const roundedTop = Math.round(chosenTop * 100) / 100;
  const minClearance = computeMinClearanceForTop(roundedTop, pillHeight, blockingRects);
  return {
    top: roundedTop,
    bottom: Math.round((roundedTop + pillHeight) * 100) / 100,
    offsetFromPreferred: Math.round((roundedTop - preferredTop) * 100) / 100,
    displaced: Math.abs(roundedTop - preferredTop) > 1e-6,
    collided: collided || minClearance < clearance - 1e-6,
    fitsViewport: roundedTop >= 0 && roundedTop + pillHeight <= viewportH + 1e-6,
    minClearance,
  };
}

// ---------------------------------------------------------------------------
// Trailing-Fade Feathered Streamer
// ---------------------------------------------------------------------------

export const FEATHERED_STREAM_BURST_THRESHOLD_CHARS = 100;
export const FEATHERED_STREAM_TAIL_CHARS = 20;
export const FEATHERED_STREAM_DEFAULT_SEGMENTS = 5;

const FEATHER_MAX_OPACITY = 0.92;
const FEATHER_MIN_OPACITY = 0.24;

export interface FeatheredStreamSegment {
  readonly text: string;
  readonly opacity: number;
}

export interface FeatheredStreamInput {
  readonly targetText: string;
  readonly prevSolidLength?: number;
  readonly streaming: boolean;
  readonly reducedMotion?: boolean;
  readonly stepChars?: number;
  readonly burstThreshold?: number;
  readonly tailChars?: number;
  readonly segmentCount?: number;
}

export interface FeatheredStreamState {
  readonly solidText: string;
  readonly featheredTail: readonly FeatheredStreamSegment[];
  readonly featheredTailText: string;
  readonly nextSolidLength: number;
  readonly snappedForBurst: boolean;
  readonly isFeathering: boolean;
}

function safeUtf16Boundary(text: string, index: number): number {
  const clamped = Math.max(0, Math.min(text.length, Math.floor(index)));
  if (clamped <= 0 || clamped >= text.length) return clamped;
  const prev = text.charCodeAt(clamped - 1);
  const curr = text.charCodeAt(clamped);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff ? clamped - 1 : clamped;
}

function splitFeatheredTailSegments(tailText: string, segmentCount: number): readonly FeatheredStreamSegment[] {
  if (!tailText) return [];
  const codePoints = Array.from(tailText);
  const count = Math.max(1, Math.min(segmentCount, codePoints.length));
  const segments: FeatheredStreamSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const take = Math.ceil((codePoints.length - cursor) / (count - i));
    const chunk = codePoints.slice(cursor, cursor + take).join("");
    cursor += take;
    const ratio = count === 1 ? 0.5 : i / (count - 1);
    const opacity = Math.round((FEATHER_MAX_OPACITY - ratio * (FEATHER_MAX_OPACITY - FEATHER_MIN_OPACITY)) * 100) / 100;
    if (chunk) segments.push({ text: chunk, opacity });
  }
  return segments;
}

/**
 * Computes trailing-fade feathered stream state:
 * - Instant full solid text when `!streaming` or `reducedMotion`.
 * - Burst backlog > `100` chars immediately snaps solid prefix to `len - 20` chars with a <=20-char fading tail.
 */
export function computeFeatheredStreamState(input: FeatheredStreamInput): FeatheredStreamState {
  const target = input.targetText ?? "";
  if (!input.streaming || input.reducedMotion || target.length === 0) {
    return { solidText: target, featheredTail: [], featheredTailText: "", nextSolidLength: target.length, snappedForBurst: false, isFeathering: false };
  }
  const tailLimit = Math.max(1, Math.floor(finitePos(input.tailChars, FEATHERED_STREAM_TAIL_CHARS)));
  const burstLimit = Math.max(tailLimit, Math.floor(finitePos(input.burstThreshold, FEATHERED_STREAM_BURST_THRESHOLD_CHARS)));
  const segmentCount = Math.max(1, Math.floor(finitePos(input.segmentCount, FEATHERED_STREAM_DEFAULT_SEGMENTS)));
  const hasPrev = typeof input.prevSolidLength === "number" && Number.isFinite(input.prevSolidLength);
  const prevSolid = hasPrev ? clampNum(Math.floor(input.prevSolidLength!), 0, target.length) : 0;
  const snappedForBurst = target.length - prevSolid > burstLimit;

  let nextSolid: number;
  let visibleEnd: number;
  if (snappedForBurst || !hasPrev) {
    nextSolid = safeUtf16Boundary(target, Math.max(0, target.length - tailLimit));
    visibleEnd = target.length;
  } else {
    const desiredSolid = Math.max(0, target.length - tailLimit);
    const step = Math.max(1, Math.floor(finitePos(input.stepChars, 6)));
    nextSolid = safeUtf16Boundary(target, prevSolid < desiredSolid ? Math.min(desiredSolid, prevSolid + step) : prevSolid);
    visibleEnd = safeUtf16Boundary(target, Math.min(target.length, nextSolid + tailLimit));
  }

  const solidText = target.slice(0, nextSolid);
  const featheredTailText = target.slice(nextSolid, visibleEnd);
  const featheredTail = splitFeatheredTailSegments(featheredTailText, segmentCount);
  return { solidText, featheredTail, featheredTailText, nextSolidLength: nextSolid, snappedForBurst, isFeathering: featheredTail.length > 0 };
}

// ---------------------------------------------------------------------------
// Calm 3-Act Waiting Cadence (1950ms cycle, 150ms stagger, zero shimmer)
// ---------------------------------------------------------------------------

export const CALM_WAITING_CADENCE = {
  pillWidthPt: 68,
  pillHeightPt: 44,
  dotCount: 3,
  dotSizePt: 8,
  dotGapPt: 6,
  cycleMs: 1950,
  staggerMs: 150,
  bounceDurationMs: 600,
  bounceRiseMs: 300,
  bounceFallMs: 300,
  bouncePeakPt: -6,
  alphaDipDurationMs: 600,
  alphaDipDownMs: 300,
  alphaDipUpMs: 300,
  alphaMax: 1.0,
  alphaMin: 0.3,
  restMs: 450,
  reducedMotionOpacity: 0.65,
} as const;

export interface CalmWaitingDotPose {
  readonly translateY: number;
  readonly opacity: number;
  readonly phase: "bounce" | "dip" | "rest";
}

export function sampleCalmWaitingDotPose(dotIndex: number, elapsedMs: number, reducedMotion = false): CalmWaitingDotPose {
  if (reducedMotion || !Number.isFinite(elapsedMs)) {
    return { translateY: 0, opacity: CALM_WAITING_CADENCE.reducedMotionOpacity, phase: "rest" };
  }
  const idx = clampNum(Math.floor(dotIndex), 0, CALM_WAITING_CADENCE.dotCount - 1);
  const cycle = CALM_WAITING_CADENCE.cycleMs;
  const localT = (((elapsedMs % cycle) + cycle) % cycle) - idx * CALM_WAITING_CADENCE.staggerMs;
  if (localT < 0) return { translateY: 0, opacity: CALM_WAITING_CADENCE.alphaMax, phase: "rest" };
  if (localT < CALM_WAITING_CADENCE.bounceDurationMs) {
    const wave = Math.sin(Math.PI * (localT / CALM_WAITING_CADENCE.bounceDurationMs));
    return { translateY: Math.round(CALM_WAITING_CADENCE.bouncePeakPt * wave * 1000) / 1000, opacity: CALM_WAITING_CADENCE.alphaMax, phase: "bounce" };
  }
  const dipEnd = CALM_WAITING_CADENCE.bounceDurationMs + CALM_WAITING_CADENCE.alphaDipDurationMs;
  if (localT < dipEnd) {
    const wave = Math.sin(Math.PI * ((localT - CALM_WAITING_CADENCE.bounceDurationMs) / CALM_WAITING_CADENCE.alphaDipDurationMs));
    const opacity = CALM_WAITING_CADENCE.alphaMax - (CALM_WAITING_CADENCE.alphaMax - CALM_WAITING_CADENCE.alphaMin) * wave;
    return { translateY: 0, opacity: Math.round(opacity * 1000) / 1000, phase: "dip" };
  }
  return { translateY: 0, opacity: CALM_WAITING_CADENCE.alphaMax, phase: "rest" };
}

// ---------------------------------------------------------------------------
// Keyboard-Synced Composer Progress & Swipe-Down Dismiss
// ---------------------------------------------------------------------------

export const DEFAULT_TARGET_IME_HEIGHT_PT = 280;
export const COMPOSER_SWIPE_DISMISS_DY_PT = 24;
export const COMPOSER_SWIPE_DISMISS_VY = 0.45;

export interface KeyboardCompanionProgressInput {
  readonly imeHeight: number;
  readonly navInset?: number;
  readonly targetImeHeight?: number;
}

/** `clamp(1 - max(0, imeHeight - navInset) / max(1, targetImeHeight - navInset), 0, 1)`. */
export function computeKeyboardCompanionProgress(input: KeyboardCompanionProgressInput): number {
  const imeHeight = finiteNonNeg(input.imeHeight, 0);
  const navInset = finiteNonNeg(input.navInset, 0);
  const targetImeHeight =
    typeof input.targetImeHeight === "number" && Number.isFinite(input.targetImeHeight)
      ? input.targetImeHeight
      : Math.max(navInset + 1, DEFAULT_TARGET_IME_HEIGHT_PT);
  return clampNum(1 - Math.max(0, imeHeight - navInset) / Math.max(1, targetImeHeight - navInset), 0, 1);
}

export function shouldDismissKeyboardOnComposerSwipe(dy: number, vy: number, dx = 0): boolean {
  if (!Number.isFinite(dy) || !Number.isFinite(vy) || dy <= 0) return false;
  const absDx = Number.isFinite(dx) ? Math.abs(dx) : 0;
  if (dy <= absDx * 1.25) return false;
  return dy >= COMPOSER_SWIPE_DISMISS_DY_PT || (dy >= 12 && vy >= COMPOSER_SWIPE_DISMISS_VY);
}

// ---------------------------------------------------------------------------
// Accurate Background-Task Tool Classifier (`manage_task` Parity)
// ---------------------------------------------------------------------------

export type BackgroundTaskActionKind = "status" | "list" | "send_input" | "cancel";

export interface BackgroundTaskClassification {
  readonly action: BackgroundTaskActionKind;
  readonly label: "查看后台任务" | "向后台任务输入" | "取消后台任务";
  readonly icon: "console-line" | "keyboard-return" | "close-circle-outline";
  readonly tone: "neutral" | "error";
  readonly isCancel: boolean;
}

const EXPLICIT_CANCEL_TASK_TOOL_RE =
  /(?:^|[:./_-])(?:cancel|kill|stop|abort|terminate)[_-]?task(?:s)?$|^task[_-]?(?:stop|cancel|kill)$/i;
const MANAGE_TASK_TOOL_RE = /(?:^|[:./])manage_task$/i;
const ACTION_FIELD_RE =
  /(?:\\*"|\\*'|["'])?(?:action|op)(?:\\*"|\\*'|["'])?\s*[:=]\s*(?:\\*"|\\*'|["'])?\s*(kill|cancel|stop|abort|terminate|status|list|send_input|input)\b/i;

function unescapeQuotedPayload(raw: string): string {
  let text = raw;
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(/\\\\"/g, '"').replace(/\\"/g, '"').replace(/\\'/g, "'");
    if (next === text) break;
    text = next;
  }
  return text;
}

function extractBackgroundTaskActionField(input: unknown): string | null {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const candidate = rec.Action ?? rec.action ?? rec.op ?? rec.command;
    return typeof candidate === "string" && candidate.trim() ? candidate.trim().toLowerCase() : null;
  }
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  let candidate: unknown = trimmed;
  for (let depth = 0; depth < 2 && typeof candidate === "string"; depth += 1) {
    const s = candidate.trim();
    if (!(s.startsWith("{") || s.startsWith('"'))) break;
    try { candidate = JSON.parse(s); } catch { break; }
  }
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
    const rec = candidate as Record<string, unknown>;
    const field = rec.Action ?? rec.action ?? rec.op ?? rec.command;
    if (typeof field === "string" && field.trim()) return field.trim().toLowerCase();
  }
  return ACTION_FIELD_RE.exec(unescapeQuotedPayload(trimmed))?.[1]?.toLowerCase() ?? null;
}

/**
 * Classifies background-task tool calls accurately:
 * - Only `kill` (even with escaped JSON quotes) or explicit cancel tools map to `cancel` / `取消后台任务`.
 * - `status` / `list` (and default) map to neutral `查看后台任务`.
 * - `send_input` maps to `向后台任务输入`.
 */
export function classifyBackgroundTaskAction(name: string, input?: unknown, summary?: string): BackgroundTaskClassification | null {
  const cleanName = (name ?? "").trim();
  if (!cleanName) return null;
  if (EXPLICIT_CANCEL_TASK_TOOL_RE.test(cleanName)) {
    return { action: "cancel", label: "取消后台任务", icon: "close-circle-outline", tone: "error", isCancel: true };
  }
  if (!MANAGE_TASK_TOOL_RE.test(cleanName)) return null;

  const parsedAction = extractBackgroundTaskActionField(input) ?? (summary ? extractBackgroundTaskActionField(summary) : null);
  if (parsedAction === "kill" || parsedAction === "cancel" || parsedAction === "stop" || parsedAction === "abort" || parsedAction === "terminate") {
    return { action: "cancel", label: "取消后台任务", icon: "close-circle-outline", tone: "error", isCancel: true };
  }
  if (parsedAction === "send_input" || parsedAction === "input") {
    return { action: "send_input", label: "向后台任务输入", icon: "keyboard-return", tone: "neutral", isCancel: false };
  }
  return { action: parsedAction === "list" ? "list" : "status", label: "查看后台任务", icon: "console-line", tone: "neutral", isCancel: false };
}

// ---------------------------------------------------------------------------
// Single Active Indicator Gate & Per-Turn Elapsed Reset
// ---------------------------------------------------------------------------

export interface BottomThinkingTailRowLike {
  readonly type?: string;
  readonly kind?: string;
  readonly role?: string;
  readonly running?: boolean;
  readonly streaming?: boolean;
  readonly liveTail?: boolean;
  readonly streamingThinking?: boolean;
  readonly thinkingLive?: boolean;
  readonly thinkingStreaming?: boolean;
  readonly thinking?: string;
  readonly text?: string;
  readonly orphaned?: boolean;
  readonly result?: unknown;
  readonly step?: { readonly running?: boolean };
  readonly items?: ReadonlyArray<{ readonly result?: unknown; readonly orphaned?: boolean }>;
  readonly entries?: ReadonlyArray<{ readonly kind?: string; readonly streaming?: boolean; readonly item?: { readonly result?: unknown; readonly orphaned?: boolean } }>;
  readonly traceSteps?: ReadonlyArray<{ readonly status?: string; readonly kind?: string }>;
  readonly steps?: ReadonlyArray<unknown>;
  readonly error?: boolean;
  readonly action?: unknown;
  readonly notice?: unknown;
  readonly via?: string;
}

export interface BottomThinkingGateInput {
  readonly isWorking: boolean;
  readonly tailRow?: BottomThinkingTailRowLike | null;
  readonly hasInlineTraceActive?: boolean;
  readonly hasFloatingStatusActive?: boolean;
}

const SKIPPABLE_TAIL_META_TYPES = new Set([
  "pending",
  "terminal_queued",
  "turn_end",
  "model_switch",
  "compact_notice",
  "system",
]);

/**
 * Single authoritative predicate deciding whether the tail `AssistantItem` owns live
 * streaming / trace progress for the active turn (preventing settled prior replies from
 * spinning alongside the standalone bottom thinking indicator during reconnect/turn gaps).
 */
export function isAssistantTailLive(
  tail: BottomThinkingTailRowLike | null | undefined,
  busy: boolean,
): boolean {
  if (!busy || !tail) return false;
  if (tail.role !== "assistant" || tail.error || tail.action || tail.notice || tail.via === "voice") {
    return false;
  }
  const hasRunningTrace = Boolean(tail.traceSteps?.some((s) => s.status === "running"));
  const hasEmptyPendingReply = tail.text === "";
  return Boolean(tail.streaming || tail.thinkingStreaming || hasRunningTrace || hasEmptyPendingReply);
}

/**
 * Scans newest-first Agent Chat `streamRows`, skipping trailing queued/pending sends and
 * non-turn dividers so a user queuing a follow-up while an agent is mid-trace still
 * resolves the active inline trace row (`streamRows[1]`) instead of spawning a duplicate
 * bottom `WorkingBadge`. Stops at `user` so a brand-new user turn never inherits an old trace.
 */
export function findActiveInlineTraceTailRow<T extends BottomThinkingTailRowLike>(
  rows: readonly T[],
): T | null {
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    if (row.type && SKIPPABLE_TAIL_META_TYPES.has(row.type)) continue;
    return row;
  }
  return null;
}

/** Guarantees `<= 1` running indicator across Agent Chat and Main Assistant. */
export function shouldRenderBottomThinkingIndicator(input: BottomThinkingGateInput): boolean {
  if (!input.isWorking || input.hasInlineTraceActive || input.hasFloatingStatusActive) return false;
  const tail = input.tailRow;
  if (!tail) return true;

  if (tail.type === "tools") {
    if (tail.streamingThinking || tail.thinkingLive) return false;
    if (tail.items?.some((it) => !it.result && !it.orphaned)) return false;
    if (tail.entries?.some((en) => (en.kind === "thinking" && Boolean(en.streaming)) || (en.kind === "tool" && Boolean(en.item) && !en.item?.result && !en.item?.orphaned))) {
      return false;
    }
  }
  if (tail.type === "tool" && !tail.result && !tail.orphaned) return false;
  if (tail.type === "thinking" && tail.streaming) return false;
  if (tail.type === "assistant" && (tail.streaming || tail.liveTail)) return false;

  if (tail.kind === "activity_group" && (tail.running || tail.streamingThinking)) return false;
  if (tail.kind === "tool" && tail.step?.running) return false;
  if (tail.kind === "thinking" && tail.streaming) return false;

  if (isAssistantTailLive(tail, true)) return false;
  return true;
}

export const TRANSIENT_NOT_FOUND_MAX_RETRIES = 4;
export const TRANSIENT_NOT_FOUND_BASE_DELAY_MS = 2_000;
export const TRANSIENT_NOT_FOUND_MAX_DELAY_MS = 16_000;

/**
 * Bounded exponential-backoff recovery planner for transient `not_found` stream errors on
 * online non-shell agents (e.g., hostd restart or newly spawned session binding) without
 * re-introducing tight infinite retry storms on permanently dead/exited sessions.
 */
export function planTransientNotFoundRetry(input: {
  readonly code?: string;
  readonly hostOnline: boolean;
  readonly exitedToShell: boolean;
  readonly isShell: boolean;
  readonly agentAlive: boolean;
  readonly retries: number;
}): { readonly retry: boolean; readonly delayMs: number } {
  if (input.code !== "not_found" || !input.hostOnline || input.exitedToShell || input.isShell || !input.agentAlive) {
    return { retry: false, delayMs: 0 };
  }
  const count = Number.isFinite(input.retries) ? Math.max(0, Math.floor(input.retries)) : TRANSIENT_NOT_FOUND_MAX_RETRIES;
  if (count >= TRANSIENT_NOT_FOUND_MAX_RETRIES) {
    return { retry: false, delayMs: 0 };
  }
  return {
    retry: true,
    delayMs: Math.min(TRANSIENT_NOT_FOUND_MAX_DELAY_MS, TRANSIENT_NOT_FOUND_BASE_DELAY_MS * 2 ** count),
  };
}

export const MAX_STALE_STATUS_SINCE_DRIFT_MS = 10 * 60_000;

export interface TurnElapsedInput {
  readonly active: boolean;
  readonly nowMs: number;
  readonly turnStartedAtMs?: number | null;
  readonly lastUserTurnTsMs?: number | null;
  readonly statusSinceMs?: number | null;
  readonly prevElapsedSec?: number;
  readonly isNewTurn?: boolean;
}

/** Resets elapsed time cleanly per turn so stale cross-turn `statusSince` (e.g. 1h 11m) never leaks. */
export function resolveTurnElapsedSec(input: TurnElapsedInput): number {
  if (!input.active || !Number.isFinite(input.nowMs)) return 0;
  const now = input.nowMs;
  const validTs = (v?: number | null) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= now ? v : null);
  const lastUser = validTs(input.lastUserTurnTsMs);
  const localStart = validTs(input.turnStartedAtMs);
  const statusSince = validTs(input.statusSinceMs);

  let anchor: number | null = localStart;
  if (anchor === null && statusSince !== null) {
    const predatesUser = lastUser !== null && statusSince < lastUser - 2_000;
    const staleNewTurn = Boolean(input.isNewTurn) && now - statusSince > MAX_STALE_STATUS_SINCE_DRIFT_MS;
    if (!predatesUser && !staleNewTurn) anchor = statusSince;
  }
  if (lastUser !== null && anchor !== null && anchor < lastUser) anchor = lastUser;
  if (anchor === null) anchor = lastUser ?? now;

  const rawSec = Math.max(0, Math.floor((now - anchor) / 1000));
  if (input.isNewTurn) return rawSec;
  const prev = typeof input.prevElapsedSec === "number" && Number.isFinite(input.prevElapsedSec) ? Math.max(0, Math.floor(input.prevElapsedSec)) : 0;
  return Math.max(prev, rawSec);
}

export function formatTurnElapsedCompact(sec: number): string {
  const safe = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0;
  if (safe < 3) return "刚开始";
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  return `${mins}m ${String(safe % 60).padStart(2, "0")}s`;
}
