/**
 * Single-coordinate mobile bottom-boundary geometry solver, priority-yielding
 * composer action-bar layout, press-locked primary action intent guard,
 * interactive keyboard-reversal helper, and visibility-driven attention
 * header condensation.
 *
 * Strictly free of React Native runtime imports so production components and
 * deterministic / property-based Node tests execute the exact same math.
 */
import { resolveAndroidAlreadyResized } from "./keyboardAvoidance";
import { computeV3TabBarMetrics } from "./layoutMetrics";

/** Android 48dp minimum touch target (also satisfies iOS 44pt minimum). */
export const MOBILE_PRIMARY_HIT_TARGET_DP = 48;
/** Visual button diameter inside a 48dp touch zone (`40 + 4*2 hitSlop = 48`). */
export const MOBILE_PRIMARY_VISUAL_SIZE_DP = 40;
/** Breathing gap between composer outer card and soft keyboard top edge. */
export const MOBILE_COMPOSER_KEYBOARD_GAP_DP = 6;
/** Safe floor above physical screen bottom on zero-inset Android devices. */
export const MOBILE_ZERO_INSET_FLOOR_DP = 12;
/** Default gap between floating tab pill and stacked composer / scroll tail. */
export const MOBILE_TAB_CLEARANCE_GAP_DP = 12;
/** Gap between adjacent layers in the bottom stack (composer, queue, FAB, toast). */
export const MOBILE_STACK_LAYER_GAP_DP = 8;
/** Coyote-time suppression windows (ms) after explicit Stop or natural turn completion. */
export const PRIMARY_ACTION_STOP_GUARD_MS = 450;
export const PRIMARY_ACTION_NATURAL_END_GUARD_MS = 350;
/** Fallback scroll threshold when layout height of the top attention section is not measured yet. */
export const NEEDS_YOU_FALLBACK_SCROLL_THRESHOLD_DP = 140;

export type MobileTabBarMode = "none" | "docked" | "floating";

export interface MobileBottomBoundaryInput {
  platform: "ios" | "android" | "web";
  /** Current React Native window height (may already be shrunk on Android <=14 adjustResize). */
  windowHeight: number;
  /** Physical screen height (falls back to windowHeight when omitted). */
  screenHeight?: number;
  /** Bottom safe-area inset in logical dp/pt (Home Indicator / gesture bar / 3-button nav). */
  safeBottomInset: number;
  /** Tab bar layout mode on this screen (`"none"` for pushed detail screens). */
  tabBarMode: MobileTabBarMode;
  /** Optional measured tab bar height; defaults to V3 capsule / docked standard height. */
  tabBarHeight?: number;
  /** Optional floating tab bar bottom offset; defaults to `computeV3TabBarMetrics`. */
  tabBarBottomOffset?: number;
  /** True when the soft keyboard is open for this focused screen. */
  keyboardOpen: boolean;
  /** Reported soft keyboard height in logical dp/pt. */
  keyboardHeight: number;
  /** Reported soft keyboard top Y in window/screen coordinates (optional). */
  keyboardScreenY?: number;
  /**
   * True when an ancestor `PocketKeyboardAvoidingView` ALREADY consumes the
   * keyboard occlusion via its own bottom padding. Prevents double subtraction.
   */
  keyboardConsumedByAncestor: boolean;
  /**
   * For floating / split-screen keyboards (e.g. iPad / tablets): set false when the
   * floating keyboard rect does not intersect the composer column. Defaults to true.
   */
  keyboardIntersectsComposer?: boolean;
  /** Measured or estimated heights of stacked bottom controls (for FAB/toast/input cap). */
  headerHeight?: number;
  composerHeight?: number;
  queueStripHeight?: number;
  waitingCardHeight?: number;
}

export interface MobileBottomBoundaryResult {
  /** Whether the bottom tab bar should remain visible (hidden on BOTH iOS & Android while typing). */
  tabBarVisible: boolean;
  /** Window-Y of the unobstructed visible bottom edge before overlays. */
  visibleBottomY: number;
  /** Window-Y of the top edge of the visible tab bar (or `visibleBottomY` when absent/hidden). */
  visibleTabBarTopY: number;
  /** Window-Y of the unconsumed keyboard top edge (or `visibleBottomY` when already consumed/resized). */
  unconsumedKeyboardTopY: number;
  /** Single-coordinate usable bottom boundary: `min(visibleBottomY, visibleTabBarTopY, unconsumedKeyboardTopY)`. */
  usableBottomY: number;
  /** True when Android <=14 `adjustResize` already shrank the OS window above the keyboard. */
  androidAlreadyResized: boolean;
  /** Bottom margin/padding for a composer sitting inside the screen's flex stack. */
  composerBottomMargin: number;
  /** Bottom padding for a standalone scrollable list (overlay mode). */
  listBottomPadding: number;
  /**
   * Bottom viewport inset (`marginBottom`) for a list ScrollView so the visible/clickable
   * scroll viewport ITSELF terminates cleanly above the floating tab bar (0px mid-scroll overlap!).
   */
  listViewportBottomInset: number;
  /**
   * Tail breathing padding inside `contentContainerStyle` when paired with `listViewportBottomInset`
   * (zero double-subtraction of the floating tab bar footprint!).
   */
  listTailPadding: number;
  /** Bottom offset for a floating scroll-to-latest FAB anchored inside the chat viewport. */
  fabBottomOffset: number;
  /** Bottom offset for an overlay toast so it clears tab bar, composer, queue, and FAB. */
  toastBottomOffset: number;
  /** Maximum multiline input height constrained by remaining visible viewport (landscape-safe). */
  maxComposerInputHeight: number;
}

function clampFinite(val: number | undefined, fallback: number, min = 0): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, val);
}

/**
 * Computes all bottom clearance values in ONE shared window-Y coordinate system:
 * `usableBottomY = Math.min(visibleBottomY, visibleTabBarTopY, unconsumedKeyboardTopY)`.
 *
 * Never double-subtracts keyboard height when:
 * - `keyboardConsumedByAncestor === true` (inside `PocketKeyboardAvoidingView`), OR
 * - `androidAlreadyResized === true` (Android <=14 `adjustResize` already shrank `windowHeight`).
 */
export function solveMobileBottomBoundary(input: MobileBottomBoundaryInput): MobileBottomBoundaryResult {
  const winH = clampFinite(input.windowHeight, 844, 240);
  const screenH = Math.max(winH, clampFinite(input.screenHeight, winH, 240));
  const safeBottom = clampFinite(input.safeBottomInset, 0, 0);
  const rawKbH = input.keyboardOpen ? clampFinite(input.keyboardHeight, 0, 0) : 0;
  const kbIntersects = input.keyboardIntersectsComposer !== false;
  const effectiveKbOpen = Boolean(input.keyboardOpen && rawKbH > 0 && kbIntersects);

  const androidAlreadyResized =
    effectiveKbOpen && resolveAndroidAlreadyResized(input.platform, winH, screenH, rawKbH);

  // Hide the bottom tab bar on BOTH iOS and Android whenever the focused screen's keyboard is open.
  const tabBarVisible = input.tabBarMode !== "none" && !effectiveKbOpen;

  const v3Defaults = computeV3TabBarMetrics(safeBottom);
  const tabBarHeight =
    input.tabBarMode === "floating"
      ? clampFinite(input.tabBarHeight, v3Defaults.barHeight, 44)
      : input.tabBarMode === "docked"
        ? clampFinite(input.tabBarHeight, 56 + safeBottom, 44)
        : 0;
  const tabBarBottomOffset =
    input.tabBarMode === "floating"
      ? clampFinite(input.tabBarBottomOffset, v3Defaults.bottomOffset, 0)
      : 0;

  const visibleBottomY = winH;

  // Floating tab bar overlays the bottom of the window; docked tab bar sits in normal navigator flow.
  const floatingTabOccupied =
    tabBarVisible && input.tabBarMode === "floating" ? tabBarBottomOffset + tabBarHeight : 0;
  const visibleTabBarTopY =
    floatingTabOccupied > 0 ? Math.max(0, visibleBottomY - floatingTabOccupied) : visibleBottomY;

  // Compute unconsumed keyboard top edge ONLY when neither ancestor KAV nor OS resize already consumed it.
  let unconsumedKeyboardTopY = visibleBottomY;
  if (effectiveKbOpen && !input.keyboardConsumedByAncestor && !androidAlreadyResized) {
    const reportedTop =
      typeof input.keyboardScreenY === "number" && Number.isFinite(input.keyboardScreenY) && input.keyboardScreenY > 0
        ? input.keyboardScreenY
        : screenH - rawKbH;
    // Clamp into window-Y coordinate space.
    unconsumedKeyboardTopY = Math.max(0, Math.min(visibleBottomY, reportedTop));
  }

  const usableBottomY = Math.min(visibleBottomY, visibleTabBarTopY, unconsumedKeyboardTopY);
  const unconsumedOverlayFootprint = Math.max(0, visibleBottomY - usableBottomY);

  // Composer bottom clearance:
  // - Keyboard open: crisp 6dp breathing room above keyboard (plus unconsumed overlay only if outside KAV).
  // - Keyboard closed + floating tab bar: cleanly above floating pill (`tabTop + 12dp`).
  // - Keyboard closed + docked tab bar: docked navigator already reserves bottom bar -> small 8dp margin.
  // - Keyboard closed + detail screen (no tab bar): `Math.max(safeBottom, 12dp)` so zero-inset Android doesn't crush.
  let composerBottomMargin: number;
  if (effectiveKbOpen) {
    composerBottomMargin = unconsumedOverlayFootprint + MOBILE_COMPOSER_KEYBOARD_GAP_DP;
  } else if (tabBarVisible && input.tabBarMode === "floating") {
    composerBottomMargin = floatingTabOccupied + MOBILE_TAB_CLEARANCE_GAP_DP;
  } else if (tabBarVisible && input.tabBarMode === "docked") {
    composerBottomMargin = MOBILE_STACK_LAYER_GAP_DP;
  } else {
    composerBottomMargin = Math.max(safeBottom, MOBILE_ZERO_INSET_FLOOR_DP);
  }

  // Scrollable list clearance:
  // - `listViewportBottomInset` bounds the ScrollView viewport itself above the floating tab bar
  //   so mid-scroll rows NEVER bleed or clip behind the floating pill.
  // - `listTailPadding` adds ONLY crisp breathing room inside contentContainerStyle (zero double subtraction).
  const listViewportBottomInset =
    tabBarVisible && input.tabBarMode === "floating" ? floatingTabOccupied + MOBILE_STACK_LAYER_GAP_DP : 0;
  const listTailPadding =
    listViewportBottomInset > 0
      ? 16
      : tabBarVisible && input.tabBarMode === "docked"
        ? 20
        : Math.max(safeBottom, MOBILE_ZERO_INSET_FLOOR_DP) + 16;
  const listBottomPadding =
    tabBarVisible && input.tabBarMode === "floating"
      ? floatingTabOccupied + 28
      : listTailPadding;

  const composerH = clampFinite(input.composerHeight, 0, 0);
  const queueH = clampFinite(input.queueStripHeight, 0, 0);
  const waitingH = clampFinite(input.waitingCardHeight, 0, 0);
  const headerH = clampFinite(input.headerHeight, 92, 0);

  // FAB inside the chat list container sits cleanly above the composer / bottom edge.
  const fabBottomOffset = MOBILE_STACK_LAYER_GAP_DP + (composerH === 0 ? Math.max(0, unconsumedOverlayFootprint) : 0);

  // Toast clears the full bottom stack (tab bar OR keyboard + composer + queue + waiting card + breathing gap).
  const bottomStackTopFromBottom =
    (composerH > 0
      ? composerBottomMargin + composerH + queueH + waitingH + MOBILE_STACK_LAYER_GAP_DP
      : Math.max(unconsumedOverlayFootprint, floatingTabOccupied, Math.max(safeBottom, MOBILE_ZERO_INSET_FLOOR_DP)) +
        MOBILE_TAB_CLEARANCE_GAP_DP);
  // Keep toast strictly below header even on very short landscape viewports.
  const maxSafeToastBottom = Math.max(24, winH - headerH - 56);
  const toastBottomOffset = Math.min(bottomStackTopFromBottom, maxSafeToastBottom);

  // Remaining vertical height for multiline composer input (1–6 lines, landscape-safe):
  const effectiveViewportH = Math.max(
    180,
    effectiveKbOpen && !androidAlreadyResized ? winH - rawKbH : winH,
  );
  const remainingForInput = Math.max(
    44,
    effectiveViewportH - headerH - composerBottomMargin - queueH - waitingH - 96,
  );
  const maxComposerInputHeight = Math.max(44, Math.min(168, Math.floor(remainingForInput * 0.45)));

  return {
    tabBarVisible,
    visibleBottomY,
    visibleTabBarTopY,
    unconsumedKeyboardTopY,
    usableBottomY,
    androidAlreadyResized,
    composerBottomMargin,
    listBottomPadding,
    listViewportBottomInset,
    listTailPadding,
    fabBottomOffset,
    toastBottomOffset,
    maxComposerInputHeight,
  };
}

// ---------------------------------------------------------------------------
// Priority-Yielding Single-Row Action Bar Solver
// ---------------------------------------------------------------------------

export type MobileEffortDisplayMode = "label" | "glyph" | "hidden";
export type MobileModelDisplayMode = "full_with_effort" | "short_name" | "glyph_only" | "hidden";

export interface MobilePriorityComposerFitInput {
  /** Measured inner width of the composer action row (excluding outer card margins & padding). */
  availableRowWidth: number;
  textScale?: number;
  hasModelControl: boolean;
  hasThinkingControl: boolean;
  /** Full model display label (e.g. `claude-sonnet-5`). */
  modelLabel?: string;
  /** Effort label (e.g. `高`, `中`, `低`). */
  effortLabel?: string;
  /** True when both Stop and Send buttons sit side by side (streaming + user typed draft). */
  stopBesideSend?: boolean;
}

export interface MobilePriorityComposerFit {
  /** Visual diameter of primary Send/Stop and `+` expand trigger (`40dp` + `hitSlop: 4` => `48dp` target). */
  primaryVisualSize: number;
  primaryHitSlop: number;
  primaryHitSize: number;
  gap: number;
  /** How the model pill renders without ever clipping or wrapping. */
  modelMode: MobileModelDisplayMode;
  /** How the reasoning-effort indicator renders (`label` -> `glyph` -> `hidden`). */
  effortMode: MobileEffortDisplayMode;
  /** Computed text shown inside the model pill (empty when `glyph_only` or `hidden`). */
  modelDisplayText: string;
  /** Hard maximum width of the model pill so the single row NEVER overflows or wraps. */
  modelPillMaxWidth: number;
  /** Remaining width budgeted for the middle metadata slot. */
  middleRoomWidth: number;
  /** Total worst-case width of all controls + gaps (`<= availableRowWidth`). */
  totalRequiredWidth: number;
  /** Invariant: MUST ALWAYS be 0. */
  clippedPx: number;
}

/** Shortens provider/date-stamped model identifiers cleanly when space tightens. */
export function shortenMobileModelLabel(raw?: string): string {
  const clean = (raw ?? "").trim();
  if (!clean) return "模型";
  const tail = clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
  return tail
    .replace(/-\d{8}$/, "")
    .replace(/^claude-/i, "")
    .replace(/^gemini-/i, "")
    .replace(/^openai-/i, "");
}

/**
 * Measures and yields a single-row mobile composer action strip in strict priority order:
 * 1. Primary Send/Stop (`48dp` touch target) + `+` expand trigger (`48dp` touch target) NEVER yield.
 * 2. Effort label yields first -> compact brain glyph (`34dp`).
 * 3. Model name yields next -> clean short name (`sonnet-5`) -> glyph-only on ultra-narrow (`< 240dp` row).
 * 4. Action row NEVER wraps and NEVER hides primary actions inside a horizontal ScrollView.
 */
export function computeMobilePriorityComposerFit(
  input: MobilePriorityComposerFitInput,
): MobilePriorityComposerFit {
  const rowW = clampFinite(input.availableRowWidth, 340, 180);
  const ts = Math.min(1.6, Math.max(0.85, clampFinite(input.textScale, 1, 0.85)));
  const primaryVisualSize = MOBILE_PRIMARY_VISUAL_SIZE_DP;
  const primaryHitSlop = Math.ceil((MOBILE_PRIMARY_HIT_TARGET_DP - primaryVisualSize) / 2);
  const primaryHitSize = primaryVisualSize + primaryHitSlop * 2;
  const gap = rowW < 300 ? 6 : 8;

  const leftTriggerW = primaryVisualSize;
  const rightActionW = input.stopBesideSend ? primaryVisualSize * 2 + gap : primaryVisualSize;
  const middleRoomWidth = Math.max(0, rowW - leftTriggerW - rightActionW - gap * 2);

  if (!input.hasModelControl) {
    const total = leftTriggerW + gap + rightActionW;
    return {
      primaryVisualSize,
      primaryHitSlop,
      primaryHitSize,
      gap,
      modelMode: "hidden",
      effortMode: "hidden",
      modelDisplayText: "",
      modelPillMaxWidth: 0,
      middleRoomWidth,
      totalRequiredWidth: total,
      clippedPx: Math.max(0, total - rowW),
    };
  }

  const rawTail = (input.modelLabel ?? "").trim().split("/").pop() || "模型";
  const shortModel = shortenMobileModelLabel(rawTail);
  const effort = (input.effortLabel ?? "").trim();
  const fullWithEffort = input.hasThinkingControl && effort ? `${rawTail} · ${effort}` : rawTail;

  // Estimate width conservatively (18px pad + 15px brand icon + 13px chevron + 10px inner gaps + char width).
  const chromeW = 56;
  const charW = 7.4 * Math.max(1, Math.min(1.35, ts));
  const fullNeedW = Math.ceil(chromeW + fullWithEffort.length * charW);
  const effortGlyphW = 34;

  let modelMode: MobileModelDisplayMode;
  let effortMode: MobileEffortDisplayMode;
  let modelDisplayText: string;
  let modelPillMaxWidth: number;
  let middleUsedW: number;

  if (middleRoomWidth >= fullNeedW || middleRoomWidth >= Math.ceil(132 * Math.min(1.25, ts))) {
    // Tier 0: Full model + effort in one unified crisp pill (never collapses on keystroke #1!).
    modelMode = "full_with_effort";
    effortMode = input.hasThinkingControl && effort ? "label" : "hidden";
    modelDisplayText = fullWithEffort;
    modelPillMaxWidth = middleRoomWidth;
    middleUsedW = Math.min(fullNeedW, middleRoomWidth);
  } else if (middleRoomWidth >= 104) {
    // Tier 1: Yield effort to compact brain glyph + clean shortened model name.
    modelMode = "short_name";
    effortMode = input.hasThinkingControl && effort ? "glyph" : "hidden";
    modelDisplayText = shortModel;
    const effortReserve = effortMode === "glyph" ? effortGlyphW + gap : 0;
    modelPillMaxWidth = Math.max(58, middleRoomWidth - effortReserve);
    middleUsedW = modelPillMaxWidth + effortReserve;
  } else if (middleRoomWidth >= 42) {
    // Tier 2: Ultra-narrow viewport (e.g. 320dp + 1.6x + stopBesideSend) -> brand glyph pill only.
    modelMode = "glyph_only";
    effortMode = "hidden";
    modelDisplayText = "";
    modelPillMaxWidth = Math.min(42, middleRoomWidth);
    middleUsedW = modelPillMaxWidth;
  } else {
    modelMode = "hidden";
    effortMode = "hidden";
    modelDisplayText = "";
    modelPillMaxWidth = 0;
    middleUsedW = 0;
  }

  const totalRequiredWidth = leftTriggerW + gap + middleUsedW + (middleUsedW > 0 ? gap : 0) + rightActionW;

  return {
    primaryVisualSize,
    primaryHitSlop,
    primaryHitSize,
    gap,
    modelMode,
    effortMode,
    modelDisplayText,
    modelPillMaxWidth,
    middleRoomWidth,
    totalRequiredWidth,
    clippedPx: Math.max(0, totalRequiredWidth - rowW),
  };
}

// ---------------------------------------------------------------------------
// Press-Locked Primary Action Intent + Coyote-Time Guard (Zero Misfire)
// ---------------------------------------------------------------------------

export type PrimaryActionIntent = "send" | "stop";

export interface PrimaryActionSnapshot {
  intent: PrimaryActionIntent;
  targetKey: string;
  turnKey: string;
  /** Session generation identity fields (same `targetKey` can host a replacement session). */
  sessionKey?: string | null;
  sessionClearedAt?: number | null;
  programPid?: number | null;
}

export interface PrimaryActionAuthorizeOptions {
  /** Explicit screen-reader / assistive activation path without touch `onPressIn`. */
  accessibilityActivation?: boolean;
}

export type PrimaryActionRejectionReason =
  | "ok"
  | "intent_changed"
  | "target_changed"
  | "session_changed"
  | "turn_changed"
  | "press_cancelled"
  | "coyote_guard";

export interface PrimaryActionIntentGuard {
  /** Lock intent + session generation + turn at the exact instant the finger touches down (`onPressIn`). */
  onPressIn(snapshot: PrimaryActionSnapshot, nowMs?: number): void;
  /**
   * Invalidate any in-flight press when touch cancels, drags outside, or session generation changes.
   * Unlike clearing to idle, an invalidated in-flight press CANNOT authorize on release; a fresh
   * `onPressIn` (or explicit screen-reader activation) is required to start a new press.
   */
  onPressCancel(): void;
  /** Record that the user explicitly triggered Stop or that the turn completed naturally. */
  noteTransition(kind: "user_stop" | "natural_end", nowMs?: number): void;
  /**
   * Evaluate on `onPress` release whether firing `live` is authorized.
   * Rejects if:
   * - An in-flight press was invalidated/cancelled (`press_cancelled`),
   * - Press-in locked a DIFFERENT intent (`stop` morphed to `send`, or `send` morphed to `stop`),
   * - Press-in targeted a DIFFERENT session (`targetKey`), generation (`sessionKey`/`sessionClearedAt`/`programPid`), or turn (`turnKey`), OR
   * - A fresh `send` tap started inside the post-stop / natural-end coyote window.
   */
  authorizePress(
    live: PrimaryActionSnapshot,
    nowMs?: number,
    options?: PrimaryActionAuthorizeOptions,
  ): {
    allowed: boolean;
    reason: PrimaryActionRejectionReason;
  };
}

function primaryActionGenerationKey(s: PrimaryActionSnapshot): string {
  return `${s.sessionKey ?? ""}\0${s.sessionClearedAt ?? ""}\0${s.programPid ?? ""}`;
}

export function createPrimaryActionIntentGuard(): PrimaryActionIntentGuard {
  let locked: (PrimaryActionSnapshot & { pressedAtMs: number }) | null = null;
  let invalidated = false;
  let sendBlockedUntilMs = 0;

  return {
    onPressIn(snapshot, nowMs = Date.now()) {
      invalidated = false;
      locked = { ...snapshot, pressedAtMs: nowMs };
    },
    onPressCancel() {
      if (locked !== null) {
        invalidated = true;
      }
      locked = null;
    },
    noteTransition(kind, nowMs = Date.now()) {
      const windowMs = kind === "user_stop" ? PRIMARY_ACTION_STOP_GUARD_MS : PRIMARY_ACTION_NATURAL_END_GUARD_MS;
      sendBlockedUntilMs = Math.max(sendBlockedUntilMs, nowMs + windowMs);
    },
    authorizePress(live, nowMs = Date.now(), options) {
      const snap = locked;
      const wasInvalidated = invalidated;
      locked = null;
      invalidated = false;

      if (wasInvalidated && !options?.accessibilityActivation) {
        return { allowed: false, reason: "press_cancelled" };
      }

      if (snap) {
        if (snap.intent !== live.intent) {
          return { allowed: false, reason: "intent_changed" };
        }
        if (snap.targetKey !== live.targetKey) {
          return { allowed: false, reason: "target_changed" };
        }
        if (primaryActionGenerationKey(snap) !== primaryActionGenerationKey(live)) {
          return { allowed: false, reason: "session_changed" };
        }
        if (snap.turnKey !== live.turnKey) {
          return { allowed: false, reason: "turn_changed" };
        }
        if (live.intent === "send" && snap.pressedAtMs < sendBlockedUntilMs) {
          return { allowed: false, reason: "coyote_guard" };
        }
      } else if (live.intent === "send" && nowMs < sendBlockedUntilMs) {
        return { allowed: false, reason: "coyote_guard" };
      }
      return { allowed: true, reason: "ok" };
    },
  };
}

/** A covered pane stays mounted to preserve its list and draft, but must not take input or focus. */
export function callUnderlayProps(covered: boolean) {
  return {
    style: { display: covered ? "none" : "flex" },
    pointerEvents: covered ? "none" : "auto",
    accessibilityElementsHidden: covered,
    importantForAccessibility: covered ? "no-hide-descendants" : "auto",
  } as const;
}

// ---------------------------------------------------------------------------
// Visibility-Driven `需要你` Condensation Helper
// ---------------------------------------------------------------------------

export interface NeedsYouCondenseInput {
  /** Number of pending attention items in the top `需要你` block. */
  totalNeedsYou: number;
  /** Current vertical scroll offset of the sessions list (`contentOffset.y`). */
  scrollOffsetY: number;
  /**
   * Measured bottom Y edge (`y + height`) of the `需要你` section inside the scroll content.
   * When unmeasured (`null` / `<= 0`), falls back to `NEEDS_YOU_FALLBACK_SCROLL_THRESHOLD_DP`.
   */
  needsYouSectionBottomY?: number | null;
}

/**
 * Returns true ONLY once the last visible `需要你` item has scrolled out of the viewport,
 * preventing duplicate headers while the attention block is still on screen.
 */
export function shouldCondenseNeedsYouHeader(input: NeedsYouCondenseInput): boolean {
  if (input.totalNeedsYou <= 0) return false;
  const y = Number.isFinite(input.scrollOffsetY) ? input.scrollOffsetY : 0;
  const bottomY =
    typeof input.needsYouSectionBottomY === "number" &&
    Number.isFinite(input.needsYouSectionBottomY) &&
    input.needsYouSectionBottomY > 24
      ? input.needsYouSectionBottomY - 12
      : NEEDS_YOU_FALLBACK_SCROLL_THRESHOLD_DP;
  return y > bottomY;
}

/**
 * Safety rule for multi-choice WaitingCard under an active soft keyboard:
 * NEVER truncate a choice list so only affirmative Option 1 remains visible while negative
 * Option 2 scrolls out of view. Condense to a 1-line summary bar (`查看 N 个选项`) that
 * dismisses the keyboard to reveal ALL options safely, unless the user is typing a write-in answer.
 */
export function shouldCondenseWaitingCardForKeyboard(input: {
  keyboardOpen: boolean;
  editingWriteIn: boolean;
  choiceCount: number;
}): boolean {
  return Boolean(input.keyboardOpen && !input.editingWriteIn && input.choiceCount > 0);
}
