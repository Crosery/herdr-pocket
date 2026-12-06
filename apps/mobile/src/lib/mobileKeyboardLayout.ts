/**
 * Pure mobile soft-keyboard state transition helpers and composer viewport layout math.
 * Kept completely free of React Native runtime imports so both production components
 * (`useKeyboardState.ts`, `PocketKeyboardAvoidingView.tsx`, `detail.tsx`) and Node
 * geometry/fuzz tests execute the exact same calculations.
 */
import {
  computeKeyboardAvoidingPadding,
  sanitizeKeyboardCoordinates,
  type RawKeyboardCoordinates,
  type SanitizedKeyboardFrame,
} from "./keyboardMetrics";

export interface KeyboardHidingState {
  hiding: boolean;
  hidingSince: number;
}

export interface KeyboardFrameTransitionInput {
  eventName: string;
  platform: string;
  now: number;
  startCoordinates?: RawKeyboardCoordinates | null;
  endCoordinates?: RawKeyboardCoordinates | null;
  parsed: SanitizedKeyboardFrame;
  anyInputFocused: boolean;
  keyboardVisible?: boolean;
  prev: KeyboardHidingState;
}

export interface KeyboardFrameTransitionResult {
  next: KeyboardHidingState;
  /** True when the event should be ignored (genuine mid-dismiss intermediate frame). */
  ignore: boolean;
}

const IOS_HIDE_SUPPRESS_WINDOW_MS = 450;
const MIN_DOCKED_KEYBOARD_HEIGHT = 120;

/**
 * Resolves whether an incoming keyboard show/changeFrame event should clear iOS's `hiding`
 * guard or be ignored as a stray mid-dismiss intermediate frame.
 *
 * Eliminates the iOS `keyboardDismissMode="interactive"` deadlock where a cancelled scroll
 * drag fires `keyboardWillHide` followed ONLY by `keyboardWillChangeFrame` / `keyboardDidChangeFrame`
 * springing back up (without `keyboardWillShow` or `keyboardDidHide`).
 */
export function resolveKeyboardFrameTransition(
  input: KeyboardFrameTransitionInput,
): KeyboardFrameTransitionResult {
  const {
    eventName,
    platform,
    now,
    startCoordinates,
    endCoordinates,
    parsed,
    anyInputFocused,
    keyboardVisible,
    prev,
  } = input;

  if (eventName === "keyboardWillShow") {
    return { next: { hiding: false, hidingSince: 0 }, ignore: false };
  }
  if (eventName === "keyboardDidShow") {
    if (platform !== "ios" || anyInputFocused || keyboardVisible) {
      return { next: { hiding: false, hidingSince: 0 }, ignore: false };
    }
    return { next: prev, ignore: false };
  }

  if (!prev.hiding) {
    return { next: prev, ignore: false };
  }

  const isChangeFrame = eventName === "keyboardWillChangeFrame" || eventName === "keyboardDidChangeFrame";
  if (!isChangeFrame) {
    return { next: prev, ignore: false };
  }

  // Dismiss completed cleanly off-screen: clear `hiding` and let caller commit closed state.
  if (parsed.kind === "hidden") {
    return { next: { hiding: false, hidingSince: 0 }, ignore: false };
  }

  if (parsed.kind === "shown") {
    const startY =
      typeof startCoordinates?.screenY === "number" && Number.isFinite(startCoordinates.screenY)
        ? startCoordinates.screenY
        : null;
    const endY =
      typeof endCoordinates?.screenY === "number" && Number.isFinite(endCoordinates.screenY)
        ? endCoordinates.screenY
        : parsed.screenY;

    // 1. Moving UPWARD back onto screen (interactive drag cancelled and keyboard springing back).
    const movingUpward = startY !== null && endY < startY - 1;
    // 2. Settled `keyboardDidChangeFrame` reporting a visible docked keyboard while input is focused/visible.
    const settledVisible =
      eventName === "keyboardDidChangeFrame" &&
      parsed.height >= MIN_DOCKED_KEYBOARD_HEIGHT &&
      (anyInputFocused || keyboardVisible === true);
    // 3. Stale `hiding` guard past iOS keyboard animation window (>450ms) with a visible docked keyboard.
    const staleHidingExpired =
      prev.hidingSince > 0 &&
      now - prev.hidingSince >= IOS_HIDE_SUPPRESS_WINDOW_MS &&
      parsed.height >= MIN_DOCKED_KEYBOARD_HEIGHT &&
      (anyInputFocused || keyboardVisible === true);

    if (movingUpward || settledVisible || staleHidingExpired) {
      return { next: { hiding: false, hidingSince: 0 }, ignore: false };
    }
  }

  // Genuine mid-dismiss intermediate frame moving downward within the dismiss animation window.
  return { next: prev, ignore: true };
}

export interface NextShowSeqInput {
  eventName: string;
  platform: string;
  keyboardOpen: boolean;
  currentSeq: number;
  lastBumpAt: number;
  now: number;
}

export interface NextShowSeqResult {
  showSeq: number;
  lastBumpAt: number;
}

/**
 * Advances the monotonic `showSeq` counter on genuine keyboard open transitions for BOTH
 * iOS (`keyboardWillShow`) and Android (`keyboardDidShow`), preventing `stepKeyboardFocusGuard`
 * from staying permanently locked after Search -> Agent navigation.
 */
export function resolveNextKeyboardShowSeq(input: NextShowSeqInput): NextShowSeqResult {
  const { eventName, platform, keyboardOpen, currentSeq, lastBumpAt, now } = input;
  const isPrimaryShow =
    eventName === "keyboardWillShow" || (platform !== "ios" && eventName === "keyboardDidShow");
  if (!keyboardOpen || (isPrimaryShow && now - lastBumpAt > 80)) {
    return { showSeq: currentSeq + 1, lastBumpAt: now };
  }
  return { showSeq: currentSeq, lastBumpAt };
}

export interface MobileComposerKeyboardLayoutInput {
  platform: "ios" | "android";
  /** Reported keyboard height from native Keyboard event (`endCoordinates.height`). */
  keyboardHeight: number;
  /** Optional reported keyboard top Y (`endCoordinates.screenY`). Defaults to `screenHeight - effectiveKeyboardHeight`. */
  keyboardScreenY?: number;
  /** Safe-area bottom inset (iOS Home Indicator 0–34pt; Android gesture 16–24dp or 3-button nav 48dp). */
  bottomInset: number;
  /** Top navigation header height (including status bar / Dynamic Island). */
  headerOffset: number;
  /** Measured height of the Chat composer card (input + toolbar row). */
  composerHeight: number;
  /** Full physical screen / root window height in pt/dp. */
  screenHeight: number;
  /** Optional current window height from `Dimensions.get("window")` (may be shrunk on Android <=14 `adjustResize`). */
  windowHeight?: number;
  /** Optional measured container top in window coordinates (defaults to `headerOffset`). */
  containerTop?: number;
  /** Optional measured container height in window coordinates. */
  containerHeight?: number;
  /** True when Android <=14 `adjustResize` already shrank the container to sit above the IME. */
  androidWindowResized?: boolean;
  /** True when Android 15/16 edge-to-edge reports `height = imeInsets.bottom - navBar` (nav bar subtracted). */
  androidEdgeToEdge?: boolean;
}

export interface MobileComposerKeyboardLayout {
  keyboardOpen: boolean;
  /** Bottom padding applied by `PocketKeyboardAvoidingView`. */
  avoidingPaddingBottom: number;
  /** Bottom safe-area inset applied by `Composer` (0 while keyboard is open to avoid dead gap). */
  composerBottomInset: number;
  /** Exact Y coordinate of the top edge of the soft keyboard (or `screenHeight` when closed). */
  visibleViewportBottom: number;
  /** Exact Y coordinate of the bottom edge of the Composer card after avoiding padding. */
  composerBottom: number;
  /** Exact Y coordinate of the top edge of the Composer card. */
  composerTop: number;
  /** Maximum height for the slash-command / model / usage popup above the composer without hitting the header. */
  slashPopupMaxHeight: number;
  /** Pixels of composer occluded by the soft keyboard (invariant: MUST be 0). */
  occludedPx: number;
  /** Unwanted dead gap between composer bottom and keyboard top when keyboard is open. */
  deadGapPx: number;
}

const COMPOSER_BOTTOM_BREATHING_PX = 4; // space.xs
const SLASH_POPUP_MARGIN_AND_CHROME_PX = 12;

/**
 * Pure geometry solver proving exact iOS & Android Chat composer placement above the soft
 * keyboard across iPhone SE / 15 Pro / 16 Pro Max (Dynamic Island + Home Indicator), Android
 * 14 `adjustResize`, and Android 15/16 `edgeToEdgeEnabled` (gesture & 3-button navigation).
 */
export function computeMobileComposerKeyboardLayout(
  input: MobileComposerKeyboardLayoutInput,
): MobileComposerKeyboardLayout {
  const screenH = Number.isFinite(input.screenHeight) && input.screenHeight > 0 ? input.screenHeight : 844;
  const headerH = Number.isFinite(input.headerOffset) && input.headerOffset >= 0 ? input.headerOffset : 0;
  const bottomInset = Number.isFinite(input.bottomInset) && input.bottomInset > 0 ? input.bottomInset : 0;
  const composerH = Number.isFinite(input.composerHeight) && input.composerHeight > 0 ? input.composerHeight : 104;
  const rawKbH = Number.isFinite(input.keyboardHeight) && input.keyboardHeight > 0 ? input.keyboardHeight : 0;

  // On Android 15/16 edge-to-edge, RN ReactRootView emits `height = imeBottom - navBarBottom`
  // while `screenY = screenH - imeBottom`.
  const reportedScreenY =
    typeof input.keyboardScreenY === "number" && Number.isFinite(input.keyboardScreenY) && input.keyboardScreenY > 0
      ? input.keyboardScreenY
      : rawKbH > 0
        ? screenH - (input.platform === "android" && input.androidEdgeToEdge ? rawKbH + bottomInset : rawKbH)
        : screenH;

  const winH =
    typeof input.windowHeight === "number" && Number.isFinite(input.windowHeight) && input.windowHeight > 0
      ? input.windowHeight
      : input.platform === "android" && input.androidWindowResized && rawKbH > 0
        ? reportedScreenY
        : screenH;

  const parsed =
    rawKbH > 0
      ? sanitizeKeyboardCoordinates(
          { screenX: 0, screenY: reportedScreenY, width: 400, height: rawKbH },
          400,
          winH,
          input.platform,
          screenH,
        )
      : ({ kind: "hidden" } as const);

  const keyboardOpen = parsed.kind === "shown";
  const visibleViewportBottom = keyboardOpen ? parsed.screenY : screenH;

  const containerTop =
    typeof input.containerTop === "number" && Number.isFinite(input.containerTop) ? input.containerTop : headerH;
  const defaultContainerH =
    input.platform === "android" && input.androidWindowResized && keyboardOpen
      ? Math.max(140, visibleViewportBottom - containerTop)
      : Math.max(140, screenH - containerTop);
  const containerHeight =
    typeof input.containerHeight === "number" && Number.isFinite(input.containerHeight) && input.containerHeight > 0
      ? input.containerHeight
      : defaultContainerH;

  const avoidingPaddingBottom = keyboardOpen
    ? computeKeyboardAvoidingPadding({
        frame: { x: 0, y: containerTop, width: 400, height: containerHeight },
        keyboard: parsed,
        keyboardVerticalOffset: 0,
        windowHeight: winH,
        screenHeight: screenH,
        bottomInset: input.platform === "android" ? bottomInset : 0,
      })
    : 0;

  const composerBottomInset = keyboardOpen ? 0 : bottomInset;
  const containerBottom = containerTop + containerHeight;
  const composerBottom = containerBottom - avoidingPaddingBottom - composerBottomInset;
  const composerTop = composerBottom - composerH;

  const spaceAboveComposer = Math.max(0, composerTop - headerH - SLASH_POPUP_MARGIN_AND_CHROME_PX);
  const slashPopupMaxHeight = Math.max(80, Math.min(248, Math.floor(spaceAboveComposer)));

  const occludedPx = keyboardOpen ? Math.max(0, Math.round(composerBottom - visibleViewportBottom)) : 0;
  const deadGapPx = keyboardOpen
    ? Math.max(0, Math.round(visibleViewportBottom - composerBottom - COMPOSER_BOTTOM_BREATHING_PX))
    : 0;

  return {
    keyboardOpen,
    avoidingPaddingBottom,
    composerBottomInset,
    visibleViewportBottom,
    composerBottom,
    composerTop,
    slashPopupMaxHeight,
    occludedPx,
    deadGapPx,
  };
}

export interface ComposerToolbarLayoutInput {
  windowWidth: number;
  textScale?: number;
  hasModelPill?: boolean;
  hasThinkingPill?: boolean;
  hasUsagePill?: boolean;
  hasCacheHit?: boolean;
  modelLabel?: string;
  thinkingLabel?: string;
  actionMode?: "send" | "stop" | "stop_and_send";
}

export interface ComposerToolbarChipBox {
  id: "model" | "thinking" | "usage";
  left: number;
  right: number;
  width: number;
}

export interface ComposerToolbarLayout {
  innerCardWidth: number;
  leftZoneWidth: number;
  middleViewportWidth: number;
  middleContentWidth: number;
  rightZoneWidth: number;
  middleClipsCleanly: boolean;
  chips: ComposerToolbarChipBox[];
  hasAnyChipOverlap: boolean;
  hasZoneOverlap: boolean;
}

/**
 * Pure geometry contract for the Classic ChatUI bottom composer toolbar:
 * `[kbd][img]` fixed left + horizontally scrollable `[model][thinking][usage]` middle strip
 * (`overflow: hidden`) + `[stop/send]` fixed right.
 * Proves ZERO pill overlap and readable pill widths across all phone widths (`320–430pt+`).
 */
export function computeComposerToolbarLayout(input: ComposerToolbarLayoutInput): ComposerToolbarLayout {
  const w = Number.isFinite(input.windowWidth) && input.windowWidth > 0 ? input.windowWidth : 390;
  const ts = Number.isFinite(input.textScale ?? 1) && (input.textScale ?? 1) > 0 ? Math.min(1.6, Math.max(0.75, input.textScale ?? 1)) : 1;

  const outerMargin = w < 360 ? 10 : w < 380 ? 12 : 16;
  const cardPadX = 6;
  const borderOverhead = 2;
  const innerCardWidth = Math.max(200, Math.floor(w - outerMargin * 2 - cardPadX * 2 - borderOverhead));

  const itemGap = w < 360 ? 4 : w < 390 ? 5 : w < 430 ? 6 : 8;
  const iconBtnSize = w < 360 ? 36 : w < 390 ? 38 : w < 430 ? 40 : 42;
  const actionHeight = w < 360 ? 38 : w < 430 ? 40 : 42;
  const sendWidth = w < 360 ? 48 : w < 430 ? 52 : 54;
  const smallStopWidth = Math.max(30, actionHeight - 4);

  const leftZoneWidth = iconBtnSize * 2 + itemGap;
  const rightZoneWidth =
    input.actionMode === "stop"
      ? actionHeight
      : input.actionMode === "stop_and_send"
        ? smallStopWidth + 6 + sendWidth
        : sendWidth;

  const middleViewportWidth = Math.max(0, innerCardWidth - leftZoneWidth - rightZoneWidth - itemGap * 2);
  const chipGap = 6;
  const chips: ComposerToolbarChipBox[] = [];
  let cursor = 0;

  if (input.hasModelPill !== false) {
    const labelLen = Math.max(2, (input.modelLabel ?? "模型").length);
    const estWidth = Math.min(172, Math.max(82, Math.ceil(labelLen * 7.2 * ts) + 38));
    chips.push({ id: "model", left: cursor, right: cursor + estWidth, width: estWidth });
    cursor += estWidth + chipGap;
  }

  if (input.hasThinkingPill !== false) {
    const labelLen = Math.max(2, (input.thinkingLabel ?? "high").length);
    const estWidth = Math.min(112, Math.max(58, Math.ceil(labelLen * 7.0 * ts) + 34));
    chips.push({ id: "thinking", left: cursor, right: cursor + estWidth, width: estWidth });
    cursor += estWidth + chipGap;
  }

  if (input.hasUsagePill !== false) {
    const estWidth = Math.ceil((input.hasCacheHit !== false ? 84 : 46) * ts);
    chips.push({ id: "usage", left: cursor, right: cursor + estWidth, width: estWidth });
    cursor += estWidth + chipGap;
  }

  const middleContentWidth = cursor > 0 ? cursor - chipGap : 0;
  let hasAnyChipOverlap = false;
  for (let i = 1; i < chips.length; i += 1) {
    if (chips[i]!.left < chips[i - 1]!.right) {
      hasAnyChipOverlap = true;
      break;
    }
  }
  const hasZoneOverlap = leftZoneWidth + itemGap + middleViewportWidth + itemGap + rightZoneWidth > innerCardWidth;

  return {
    innerCardWidth,
    leftZoneWidth,
    middleViewportWidth,
    middleContentWidth,
    rightZoneWidth,
    middleClipsCleanly: middleViewportWidth > 0,
    chips,
    hasAnyChipOverlap,
    hasZoneOverlap,
  };
}
