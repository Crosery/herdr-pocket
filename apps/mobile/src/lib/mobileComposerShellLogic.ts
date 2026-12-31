/**
 * Pure, React-Native-free keyboard-frame sync, swipe-down dismiss, burst-snap feathered stream,
 * and rect-collision avoidance helpers backing `PocketMobileComposerShell`.
 */

export const COMPOSER_IME_TARGET_HEIGHT_PT = 280;
export const COMPOSER_SWIPE_DISMISS_MIN_DY_PT = 24;
export const COMPOSER_SWIPE_DISMISS_MIN_VY = 0.45;
export const COMPOSER_AUX_COLLAPSE_THRESHOLD = 0.15;
export const COMPOSER_STREAM_BURST_SNAP_CHARS = 100;
export const COMPOSER_STREAM_FEATHER_TAIL_CHARS = 20;
export const COMPOSER_STREAM_FEATHER_SEGMENTS = 5;
export const COMPOSER_COLLISION_CLEARANCE_PT = 8;
export const QUIET_PROGRESS_HEIGHT_PT = 32;
export const BREATHING_DOT_COUNT = 3;
export const BREATHING_CYCLE_MS = 1950;
export const BREATHING_STAGGER_MS = 150;
export const BREATHING_BOUNCE_MS = 600;
export const BREATHING_DIP_MS = 600;
export const BREATHING_BOUNCE_PEAK_PT = -5;
export const BREATHING_MIN_ALPHA = 0.3;
export const BREATHING_REDUCED_ALPHA = 0.65;

export interface PocketUiRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ComposerKeyboardSyncInput {
  readonly keyboardOpen: boolean;
  readonly keyboardHeight: number;
  readonly bottomInset?: number;
  readonly targetImeHeight?: number;
}

export interface ComposerKeyboardSyncState {
  readonly companionProgress: number;
  readonly hideBottomNav: boolean;
  readonly auxiliaryOpacity: number;
  readonly auxiliaryScale: number;
  readonly auxiliaryCollapsed: boolean;
  readonly fullWidthInput: boolean;
}

export interface FeatheredStreamSegment {
  readonly text: string;
  readonly opacity: number;
}

export interface BurstFeatheredStreamResult {
  readonly solidText: string;
  readonly tailSegments: readonly FeatheredStreamSegment[];
  readonly nextSolidLength: number;
  readonly snappedForBurst: boolean;
  readonly isFeathering: boolean;
}

export interface OverlayAvoidanceResult {
  readonly top: number;
  readonly bottom: number;
  readonly displaced: boolean;
  readonly fitsViewport: boolean;
  readonly collided: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return hi < lo ? lo : Math.max(lo, Math.min(hi, v));
}

function safeNonNeg(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
}

function safeUtf16Cut(text: string, idx: number): number {
  const i = clamp(Math.floor(idx), 0, text.length);
  if (i <= 0 || i >= text.length) return i;
  const prev = text.charCodeAt(i - 1);
  const curr = text.charCodeAt(i);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff ? i - 1 : i;
}

export function computeComposerKeyboardSync(input: ComposerKeyboardSyncInput): ComposerKeyboardSyncState {
  const inset = safeNonNeg(input.bottomInset, 0);
  const imeH = safeNonNeg(input.keyboardHeight, 0);
  const targetH =
    typeof input.targetImeHeight === "number" && Number.isFinite(input.targetImeHeight) && input.targetImeHeight > inset
      ? input.targetImeHeight
      : Math.max(inset + 1, COMPOSER_IME_TARGET_HEIGHT_PT);

  const effectiveH = input.keyboardOpen && imeH <= inset ? targetH : imeH;
  const companionProgress = clamp(1 - Math.max(0, effectiveH - inset) / Math.max(1, targetH - inset), 0, 1);
  const hideBottomNav = input.keyboardOpen || effectiveH > inset + 20;
  const auxiliaryCollapsed = hideBottomNav && companionProgress <= COMPOSER_AUX_COLLAPSE_THRESHOLD;
  const auxiliaryOpacity = auxiliaryCollapsed ? 0 : Math.round(companionProgress * 1000) / 1000;
  const auxiliaryScale = auxiliaryCollapsed ? 0.85 : Math.round((0.85 + 0.15 * companionProgress) * 1000) / 1000;

  return {
    companionProgress: Math.round(companionProgress * 1000) / 1000,
    hideBottomNav,
    auxiliaryOpacity,
    auxiliaryScale,
    auxiliaryCollapsed,
    fullWidthInput: auxiliaryCollapsed || hideBottomNav,
  };
}

export function shouldDismissComposerKeyboardOnSwipe(dy: number, vy: number, dx = 0): boolean {
  if (!Number.isFinite(dy) || !Number.isFinite(vy) || dy <= 0) return false;
  const absDx = Number.isFinite(dx) ? Math.abs(dx) : 0;
  if (dy <= absDx * 1.25) return false;
  return dy >= COMPOSER_SWIPE_DISMISS_MIN_DY_PT || (dy >= 12 && vy >= COMPOSER_SWIPE_DISMISS_MIN_VY);
}

export function computeBurstFeatheredStream(input: {
  readonly text: string;
  readonly prevSolidLength?: number;
  readonly streaming: boolean;
  readonly reducedMotion?: boolean;
  readonly stepChars?: number;
}): BurstFeatheredStreamResult {
  const target = input.text ?? "";
  if (!input.streaming || input.reducedMotion || target.length === 0) {
    return { solidText: target, tailSegments: [], nextSolidLength: target.length, snappedForBurst: false, isFeathering: false };
  }
  const hasPrev = typeof input.prevSolidLength === "number" && Number.isFinite(input.prevSolidLength);
  const prevSolid = hasPrev ? clamp(Math.floor(input.prevSolidLength!), 0, target.length) : 0;
  const snappedForBurst = target.length - prevSolid > COMPOSER_STREAM_BURST_SNAP_CHARS;
  const desiredSolid = Math.max(0, target.length - COMPOSER_STREAM_FEATHER_TAIL_CHARS);
  const step = typeof input.stepChars === "number" && input.stepChars > 0 ? Math.floor(input.stepChars) : 8;

  const nextSolid = snappedForBurst || !hasPrev
    ? safeUtf16Cut(target, desiredSolid)
    : safeUtf16Cut(target, prevSolid < desiredSolid ? Math.min(desiredSolid, prevSolid + step) : prevSolid);
  const visibleEnd = snappedForBurst || !hasPrev
    ? target.length
    : safeUtf16Cut(target, Math.min(target.length, nextSolid + COMPOSER_STREAM_FEATHER_TAIL_CHARS));

  const solidText = target.slice(0, nextSolid);
  const tailText = target.slice(nextSolid, visibleEnd);
  if (!tailText) {
    return { solidText, tailSegments: [], nextSolidLength: nextSolid, snappedForBurst, isFeathering: false };
  }
  const chars = Array.from(tailText);
  const count = Math.max(1, Math.min(COMPOSER_STREAM_FEATHER_SEGMENTS, chars.length));
  const tailSegments: FeatheredStreamSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const take = Math.ceil((chars.length - cursor) / (count - i));
    const chunk = chars.slice(cursor, cursor + take).join("");
    cursor += take;
    const ratio = count === 1 ? 0.5 : i / (count - 1);
    const opacity = Math.round((0.92 - ratio * 0.68) * 100) / 100;
    if (chunk) tailSegments.push({ text: chunk, opacity });
  }
  return { solidText, tailSegments, nextSolidLength: nextSolid, snappedForBurst, isFeathering: tailSegments.length > 0 };
}

export function solveComposerFloatingRectAvoidance(input: {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly overlayHeight: number;
  readonly preferredAnchor: "top" | "bottom";
  readonly safeTop?: number;
  readonly safeBottom?: number;
  readonly clearance?: number;
  readonly reservedRects: readonly PocketUiRect[];
}): OverlayAvoidanceResult {
  const vw = safeNonNeg(input.viewportWidth, 390);
  const vh = safeNonNeg(input.viewportHeight, 844);
  const h = Math.max(1, safeNonNeg(input.overlayHeight, QUIET_PROGRESS_HEIGHT_PT));
  const clear = safeNonNeg(input.clearance, COMPOSER_COLLISION_CLEARANCE_PT);
  const minTop = clamp(safeNonNeg(input.safeTop, 0) + clear, 0, Math.max(0, vh - h));
  const maxTop = clamp(vh - safeNonNeg(input.safeBottom, 0) - clear - h, minTop, Math.max(minTop, vh - h));
  const preferred = input.preferredAnchor === "bottom" ? maxTop : minTop;

  const blockers = input.reservedRects.filter(
    (r) =>
      r &&
      Number.isFinite(r.x) &&
      Number.isFinite(r.y) &&
      Number.isFinite(r.width) &&
      Number.isFinite(r.height) &&
      r.width > 0 &&
      r.height > 0 &&
      r.x < vw &&
      r.x + r.width > 0,
  );

  const forbidden: Array<[number, number]> = [];
  for (const r of blockers) {
    const lo = r.y - h - clear;
    const hi = r.y + r.height + clear;
    if (hi > minTop && lo < maxTop) forbidden.push([lo, hi]);
  }
  forbidden.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const seg of forbidden) {
    const prev = merged[merged.length - 1];
    if (!prev || seg[0] > prev[1]) merged.push([...seg]);
    else if (seg[1] > prev[1]) prev[1] = seg[1];
  }

  const free: Array<[number, number]> = [];
  let cursor = minTop;
  for (const [lo, hi] of merged) {
    if (lo >= cursor) free.push([cursor, Math.min(lo, maxTop)]);
    if (hi > cursor) cursor = hi;
  }
  if (cursor <= maxTop) free.push([cursor, maxTop]);

  let chosen = preferred;
  let collided = false;
  if (free.length > 0) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const [lo, hi] of free) {
      const cand = clamp(preferred, lo, hi);
      const dist = Math.abs(cand - preferred);
      if (dist < bestDist) {
        bestDist = dist;
        chosen = cand;
      }
    }
  } else {
    collided = true;
    chosen = preferred;
  }
  const top = Math.round(chosen * 100) / 100;
  return {
    top,
    bottom: Math.round((top + h) * 100) / 100,
    displaced: Math.abs(top - preferred) > 0.5,
    fitsViewport: top >= 0 && top + h <= vh + 0.5,
    collided,
  };
}

export interface ComposerShellLayoutResult {
  readonly fillViewport: boolean;
  readonly outerBaseStyle: { readonly flex?: number; readonly minHeight?: number; readonly flexShrink?: number };
  readonly rowStyle: {
    readonly flex?: number;
    readonly minHeight?: number;
    readonly flexDirection: "row" | "column";
    readonly alignItems: "flex-end" | "stretch";
  } | null;
  readonly contentStyle: { readonly flex: number; readonly minWidth: number; readonly minHeight?: number };
}

function collectStyleProps(style: unknown, out: Record<string, unknown>, depth = 0): void {
  if (!style || depth > 8) return;
  if (Array.isArray(style)) {
    for (let i = 0; i < style.length; i += 1) collectStyleProps(style[i], out, depth + 1);
    return;
  }
  if (typeof style === "object") {
    for (const [k, v] of Object.entries(style as Record<string, unknown>)) {
      if (v !== undefined) out[k] = v;
    }
  }
}

/**
 * Single-source-of-truth Yoga flexbox layout solver for `PocketMobileComposerShell`.
 *
 * Full-height surfaces (`fill: true` or `style` containing `flex > 0`, `flexGrow > 0`, or
 * `height: "100%"`, such as `SessionChatView` wrapping `<FlashList>`) MUST propagate
 * `flex: 1, minHeight: 0` through every wrapper; otherwise an auto-height horizontal row wrapper
 * collapses `<FlashList>` (`flex: 1, overflow: "hidden"`) to `height: 0` (blank white screen).
 */
export function resolveComposerShellLayout(input: {
  readonly style?: unknown;
  readonly fill?: boolean;
  readonly hasAuxiliary: boolean;
}): ComposerShellLayoutResult {
  const flat: Record<string, unknown> = {};
  collectStyleProps(input.style, flat);
  const fillViewport = Boolean(
    input.fill ||
      (typeof flat.flex === "number" && flat.flex > 0) ||
      (typeof flat.flexGrow === "number" && flat.flexGrow > 0) ||
      flat.height === "100%",
  );
  if (!fillViewport) {
    return {
      fillViewport: false,
      outerBaseStyle: { flexShrink: 0 },
      rowStyle: { flexDirection: "row", alignItems: "flex-end" },
      contentStyle: { flex: 1, minWidth: 0 },
    };
  }
  return {
    fillViewport: true,
    outerBaseStyle: { flex: 1, minHeight: 0 },
    rowStyle: input.hasAuxiliary
      ? { flex: 1, minHeight: 0, flexDirection: "row", alignItems: "stretch" }
      : null,
    contentStyle: { flex: 1, minWidth: 0, minHeight: 0 },
  };
}
