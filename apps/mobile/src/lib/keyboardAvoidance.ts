/**
 * Pure Android/iOS soft-keyboard avoidance helpers, responsive Agent Detail composer row math,
 * and Desktop-aligned monochrome editorial quota/progress tone selectors.
 *
 * Kept free of React Native runtime imports so both production components
 * (`PocketKeyboardAvoidingView.tsx`, `useKeyboardState.ts`, `agent/[key].tsx`, `detail.tsx`)
 * and Node unit/fuzz tests exercise the exact same deterministic logic.
 */
import {
  DEFAULT_QUOTA_WARN_REMAINING_PCT,
  type InlineQuotaTone,
  type QuotaPaceStatus,
} from "@herdr-pocket/protocol";
import {
  computeKeyboardAvoidingPadding,
  type RawKeyboardFrameLayout,
  type SanitizedKeyboardFrame,
} from "./keyboardMetrics";

/**
 * Ratio of reported keyboard height by which `Dimensions.get("window").height` must shrink
 * relative to `Dimensions.get("screen").height` before treating Android <=14 `adjustResize`
 * as having already shortened the window natively.
 */
export const ANDROID_WINDOW_RESIZED_RATIO = 0.65;

/**
 * Post-transition settle delay (ms) used to re-measure `measureInWindow` once Android
 * `adjustResize` or Gboard `keyboardDidChangeFrame` finishes laying out native insets.
 */
export const IME_MEASURE_SETTLE_DELAY_MS = 90;

/** Remaining-percentage cutoffs matching protocol `quotaSummary.ts` & Desktop `StatusQuotaStrip`. */
export const CONTEXT_USED_WARN_PCT = 65;
export const CONTEXT_USED_CRITICAL_PCT = 85;
export const QUOTA_REMAIN_WARN_PCT = 50;
export const QUOTA_REMAIN_CRITICAL_PCT = DEFAULT_QUOTA_WARN_REMAINING_PCT;

/** Narrow-phone width breakpoints (dp) governing non-clipping Agent Detail composer layout. */
const COMPOSER_NARROW_PHONE_DP = 360;
const COMPOSER_COMPACT_PHONE_DP = 390;
const COMPOSER_WIDE_PHONE_DP = 430;
const COMPOSER_TABLET_DP = 600;
const COMPOSER_CARD_PAD_X = 6;
const COMPOSER_CARD_BORDER_PX = 2;
const COMPOSER_PILL_HEIGHT = 34;
const COMPOSER_MODEL_ICON_WIDTH = 14;
const COMPOSER_CHEVRON_WIDTH = 13;
const COMPOSER_BRAIN_ICON_WIDTH = 13;
const COMPOSER_PILL_BORDER_PX = 2;
const COMPOSER_PILL_INNER_GAP = 4;
const COMPOSER_STOP_GAP = 5;

export interface ForeignKeyboardEventLike {
  isEventFromThisApp?: boolean;
}

/**
 * Guards against iOS reporting another app's keyboard frame during app switches or third-party
 * voice dictation overlays (pattern validated from `cc-haha/mobile/src/ui/keyboardLayout.ts`).
 */
export function shouldIgnoreForeignKeyboardEvent(
  platform: string,
  event: ForeignKeyboardEventLike | null | undefined,
): boolean {
  return platform === "ios" && event?.isEventFromThisApp === false;
}

/**
 * Detects whether Android's window height has already been shrunk natively by `adjustResize`
 * (Android <=14 non-edge-to-edge), preventing popups and sheets from subtracting `keyboardHeight` twice.
 */
export function resolveAndroidAlreadyResized(
  platform: string,
  windowHeight: number,
  screenHeight: number,
  keyboardHeight: number,
): boolean {
  if (platform !== "android") return false;
  if (!Number.isFinite(windowHeight) || !Number.isFinite(screenHeight) || !Number.isFinite(keyboardHeight)) {
    return false;
  }
  if (keyboardHeight <= 0 || screenHeight <= windowHeight) return false;
  return screenHeight - windowHeight >= keyboardHeight * ANDROID_WINDOW_RESIZED_RATIO;
}

export interface AndroidImeAvoidanceInput {
  platform: string;
  frame: RawKeyboardFrameLayout | null;
  windowFrame: RawKeyboardFrameLayout | null;
  keyboard: SanitizedKeyboardFrame;
  keyboardVerticalOffset: number;
  windowHeight: number;
  screenHeight: number;
  bottomInset: number;
  insideModal?: boolean;
  minRemainingHeight?: number;
}

export interface AndroidImeAvoidanceResult {
  effectiveFrame: RawKeyboardFrameLayout | null;
  effectiveOffset: number;
  paddingBottom: number;
  alreadyResized: boolean;
}

/**
 * Unified Android/iOS IME bottom-padding solver covering:
 * - Android <=14 `adjustResize` (window already shrunk -> 0px dead gap)
 * - Android 15/16 Edge-to-Edge (`targetSdk 35/36`, `height = imeBottom - navBar` -> full lift, 0px occlusion)
 * - Android live `keyboardDidChangeFrame` (Gboard Pinyin/emoji/clipboard height deltas)
 * - React Native `<Modal>` sheets (`insideModal: true`)
 * - iOS Dynamic Island & Home Indicator
 */
export function resolveAndroidImeAvoidance(input: AndroidImeAvoidanceInput): AndroidImeAvoidanceResult {
  const {
    platform,
    frame,
    windowFrame,
    keyboard,
    keyboardVerticalOffset,
    windowHeight,
    screenHeight,
    bottomInset,
    insideModal = false,
    minRemainingHeight,
  } = input;

  // Prefer `measureInWindow` origin (`y`) paired with synchronous `onLayout` height (`frame.height`)
  // so native Android `adjustResize` height shrinks take effect immediately before the next async measure.
  const effectiveFrame: RawKeyboardFrameLayout | null = windowFrame
    ? frame && Math.abs(windowFrame.height - frame.height) > 1
      ? { ...windowFrame, width: frame.width, height: frame.height }
      : windowFrame
    : frame;

  const alreadyResized =
    keyboard.kind === "shown"
      ? resolveAndroidAlreadyResized(platform, windowHeight, screenHeight, keyboard.height)
      : false;

  const effectiveOffset = windowFrame || insideModal ? 0 : keyboardVerticalOffset;

  if (keyboard.kind !== "shown" || !effectiveFrame) {
    return { effectiveFrame, effectiveOffset, paddingBottom: 0, alreadyResized };
  }

  // On Android <=14 when `adjustResize` has already shrunk the root window AND the measured
  // container ends at or above the keyboard top, avoid adding any extra bottom padding.
  if (
    platform === "android" &&
    alreadyResized &&
    effectiveFrame.y + effectiveFrame.height <= keyboard.screenY + 1
  ) {
    return { effectiveFrame, effectiveOffset, paddingBottom: 0, alreadyResized: true };
  }

  const paddingBottom = computeKeyboardAvoidingPadding({
    frame: effectiveFrame,
    keyboard,
    keyboardVerticalOffset: effectiveOffset,
    windowHeight,
    screenHeight,
    bottomInset: platform === "android" ? bottomInset : 0,
    minRemainingHeight,
  });

  return { effectiveFrame, effectiveOffset, paddingBottom, alreadyResized };
}

export type AgentUsageChipMode = "full" | "percent" | "icon";

export interface AgentComposerRowFitInput {
  windowWidth: number;
  textScale?: number;
  hasModelPill?: boolean;
  hasThinkingPill?: boolean;
  hasUsagePill?: boolean;
  stopBesideSend?: boolean;
  stopOnly?: boolean;
  thinkingLabelLength?: number;
}

export interface AgentComposerRowFit {
  outerMargin: number;
  cardPadX: number;
  innerCardWidth: number;
  gap: number;
  iconSize: number;
  pillHeight: number;
  pillPadX: number;
  actionHeight: number;
  sendWidth: number;
  stopWidth: number;
  leftZoneWidth: number;
  rightZoneWidth: number;
  middleWidth: number;
  showModelIcon: boolean;
  modelMinWidth: number;
  modelMaxWidth: number;
  thinkingWidth: number;
  usageMode: AgentUsageChipMode;
  usageWidth: number;
  /** Total worst-case horizontal width of all visible controls + gaps inside the card. */
  totalRequiredWidth: number;
  /** Invariant: MUST ALWAYS be 0 (no button may ever be half-clipped behind Send). */
  clippedPx: number;
}

/**
 * Deterministic, zero-clipping responsive layout solver for the Agent Detail Classic Chat
 * bottom composer toolbar (`[keyboard][image] [model][thinking][usage] [stop?][send]`).
 *
 * Guarantees that EVERY visible control fits cleanly inside `innerCardWidth` across all phone
 * viewports (`320dp–430dp+`) and font scales (`0.85×–1.6×`) with zero horizontal slicing.
 */
export function computeAgentComposerRowFit(input: AgentComposerRowFitInput): AgentComposerRowFit {
  const w = Number.isFinite(input.windowWidth) && input.windowWidth > 0 ? input.windowWidth : 390;
  const ts =
    Number.isFinite(input.textScale ?? 1) && (input.textScale ?? 1) > 0
      ? Math.min(1.6, Math.max(0.75, input.textScale ?? 1))
      : 1;

  const hasModel = input.hasModelPill !== false;
  const hasThinking = input.hasThinkingPill !== false;
  const hasUsage = input.hasUsagePill !== false;
  const stopOnly = Boolean(input.stopOnly);
  const stopBesideSend = !stopOnly && Boolean(input.stopBesideSend);
  const effortChars = Math.max(1, Math.min(3, input.thinkingLabelLength ?? 2));

  const outerMargin = w < COMPOSER_NARROW_PHONE_DP ? 10 : w < 380 ? 12 : 16;
  const cardPadX = COMPOSER_CARD_PAD_X;
  const innerCardWidth = Math.max(200, Math.floor(w - outerMargin * 2 - cardPadX * 2 - COMPOSER_CARD_BORDER_PX));

  const gap = w < COMPOSER_NARROW_PHONE_DP ? 4 : w < COMPOSER_COMPACT_PHONE_DP ? 5 : 6;
  const iconSize = w < COMPOSER_NARROW_PHONE_DP ? 34 : w < COMPOSER_COMPACT_PHONE_DP ? 36 : w < COMPOSER_WIDE_PHONE_DP ? 38 : 40;
  const pillHeight = COMPOSER_PILL_HEIGHT;
  const pillPadX = w < COMPOSER_NARROW_PHONE_DP ? 6 : w < COMPOSER_COMPACT_PHONE_DP ? 7 : 8;

  const actionHeight = w < COMPOSER_NARROW_PHONE_DP ? 36 : w < COMPOSER_WIDE_PHONE_DP ? 38 : 40;
  const sendWidth = w < COMPOSER_NARROW_PHONE_DP ? 44 : w < COMPOSER_WIDE_PHONE_DP ? 48 : 52;
  const stopWidth = stopOnly ? actionHeight : stopBesideSend ? Math.max(30, actionHeight - 4) : 0;

  const leftZoneWidth = iconSize * 2 + gap;
  const rightZoneWidth = stopOnly
    ? stopWidth
    : stopBesideSend
      ? stopWidth + COMPOSER_STOP_GAP + sendWidth
      : sendWidth;

  const middleWidth = Math.max(0, innerCardWidth - leftZoneWidth - rightZoneWidth - gap * 2);

  // Choose usage chip density from remaining room so it NEVER overflows or slices behind Send.
  const fullUsageW = Math.ceil(88 * Math.max(1, Math.min(1.25, ts)));
  const percentUsageW = Math.ceil(44 * Math.max(1, Math.min(1.2, ts)));
  const iconUsageW = pillHeight;

  const midGaps = (hasModel && hasThinking ? gap : 0) + ((hasModel || hasThinking) && hasUsage ? gap : 0);
  const minComfortableModelW = w < COMPOSER_NARROW_PHONE_DP ? 56 : 74;

  // Compute thinking pill width capped safely inside available middle width on extreme 320dp + 1.6× scale.
  const rawThinkingTextW = Math.ceil(effortChars * 11 * Math.max(1, Math.min(1.35, ts)));
  const rawThinkingW = hasThinking
    ? pillPadX * 2 + COMPOSER_PILL_BORDER_PX + COMPOSER_BRAIN_ICON_WIDTH + COMPOSER_PILL_INNER_GAP + rawThinkingTextW
    : 0;
  const maxThinkingAllowed = hasThinking
    ? Math.max(40, middleWidth - (hasUsage ? iconUsageW : 0) - midGaps - (hasModel ? 44 : 0))
    : 0;
  const thinkingWidth = hasThinking ? Math.min(rawThinkingW, maxThinkingAllowed) : 0;

  let usageMode: AgentUsageChipMode = "icon";
  let usageWidth = 0;
  if (hasUsage) {
    const roomForModelWithFull = middleWidth - thinkingWidth - midGaps - fullUsageW;
    const roomForModelWithPct = middleWidth - thinkingWidth - midGaps - percentUsageW;
    if (w >= COMPOSER_TABLET_DP && (!hasModel || roomForModelWithFull >= 136)) {
      usageMode = "full";
      usageWidth = fullUsageW;
    } else if (!hasModel || roomForModelWithPct >= minComfortableModelW) {
      usageMode = "percent";
      usageWidth = percentUsageW;
    } else {
      usageMode = "icon";
      usageWidth = Math.min(iconUsageW, Math.max(28, middleWidth - thinkingWidth - midGaps - (hasModel ? 40 : 0)));
    }
  }

  const remainingForModel = Math.max(0, middleWidth - thinkingWidth - usageWidth - midGaps);
  const modelMaxWidth = hasModel
    ? Math.min(remainingForModel, w >= COMPOSER_TABLET_DP ? 240 : 180)
    : 0;
  const modelMinWidth = hasModel ? Math.min(modelMaxWidth, Math.max(36, Math.min(72, remainingForModel))) : 0;

  // Only show brand icon inside model pill when enough width remains for readable model text.
  const showModelIcon =
    hasModel &&
    modelMaxWidth >= pillPadX * 2 + COMPOSER_PILL_BORDER_PX + COMPOSER_MODEL_ICON_WIDTH + COMPOSER_CHEVRON_WIDTH + COMPOSER_PILL_INNER_GAP * 2 + 42;

  const middleUsedWidth = modelMaxWidth + thinkingWidth + usageWidth + midGaps;
  const totalRequiredWidth = leftZoneWidth + gap + middleUsedWidth + gap + rightZoneWidth;
  const clippedPx = Math.max(0, totalRequiredWidth - innerCardWidth);

  return {
    outerMargin,
    cardPadX,
    innerCardWidth,
    gap,
    iconSize,
    pillHeight,
    pillPadX,
    actionHeight,
    sendWidth,
    stopWidth,
    leftZoneWidth,
    rightZoneWidth,
    middleWidth,
    showModelIcon,
    modelMinWidth,
    modelMaxWidth,
    thinkingWidth,
    usageMode,
    usageWidth,
    totalRequiredWidth,
    clippedPx,
  };
}

export interface EditorialPaletteSlice {
  ink: string;
  muted: string;
  surface2: string;
  surface3: string;
  divider: string;
  warn: string;
  warnContainer: string;
  error: string;
  errorContainer: string;
  errorBorder: string;
}

export interface QuotaChipColors {
  fg: string;
  icon: string;
  bg: string;
  border: string;
}

/**
 * Desktop-aligned monochrome/warm-ink editorial quota chip palette:
 * - Healthy/normal: quiet monochrome neutral (`surface2`, `ink` text, `divider` hairline) — ZERO mint green.
 * - Warning: warm amber (`warn` / `warnContainer`).
 * - Critical/exhausted: crisp red (`error` / `errorContainer` / `errorBorder`).
 */
export function resolveAgentQuotaChipTone(
  tone: InlineQuotaTone,
  p: EditorialPaletteSlice,
  active = false,
): QuotaChipColors {
  if (tone === "bad") {
    return { fg: p.error, icon: p.error, bg: p.errorContainer, border: p.errorBorder };
  }
  if (tone === "warn") {
    return { fg: p.warn, icon: p.warn, bg: p.warnContainer, border: active ? p.warn : p.divider };
  }
  return {
    fg: p.ink,
    icon: active ? p.ink : p.muted,
    bg: active ? p.surface3 : p.surface2,
    border: active ? p.ink : p.divider,
  };
}

/**
 * Desktop-aligned quota pace badge palette: neutral surface for steady/relaxed, amber for fast,
 * red for exhausted — ZERO garish mint green.
 */
export function resolveQuotaPaceBadgeTone(
  status: QuotaPaceStatus,
  p: EditorialPaletteSlice,
): { fg: string; bg: string } {
  if (status === "exhausted") return { fg: p.error, bg: p.errorContainer };
  if (status === "fast") return { fg: p.warn, bg: p.warnContainer };
  if (status === "relaxed") return { fg: p.ink, bg: p.surface2 };
  return { fg: p.muted, bg: p.surface2 };
}

/** Context window progress bar color: monochrome ink by default, amber on high usage, red on critical. */
export function resolveContextProgressColor(usedPct: number, p: EditorialPaletteSlice): string {
  if (usedPct >= CONTEXT_USED_CRITICAL_PCT) return p.error;
  if (usedPct >= CONTEXT_USED_WARN_PCT) return p.warn;
  return p.ink;
}

/** Quota remaining progress bar color: monochrome ink when healthy, amber on low, red on critical (ZERO cyan). */
export function resolveQuotaProgressColor(remainPct: number, p: EditorialPaletteSlice): string {
  if (remainPct < QUOTA_REMAIN_CRITICAL_PCT) return p.error;
  if (remainPct < QUOTA_REMAIN_WARN_PCT) return p.warn;
  return p.ink;
}
