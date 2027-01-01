/**
 * Shared mobile navigation-clearance solver wrapping `solveMobileBottomBoundary`
 * so list screens (`/agents`, `/settings`, `/today`) and detail docks (`/agent/[key]`)
 * derive exact scroll viewport bounds, tail padding, and sticky bar insets from ONE
 * coordinate system with zero hardcoded device heights.
 *
 * Strictly free of React Native runtime imports so production components and pure
 * Node regression/property tests execute the exact same math.
 */
import { computeV3TabBarMetrics } from "./layoutMetrics";
import {
  MOBILE_STACK_LAYER_GAP_DP,
  MOBILE_TAB_CLEARANCE_GAP_DP,
  MOBILE_ZERO_INSET_FLOOR_DP,
  solveMobileBottomBoundary,
  type MobileBottomBoundaryResult,
  type MobileTabBarMode,
} from "./mobileBottomBoundary";

/**
 * `ExperimentalTabBar` draws a top hairline border outside `PhoneTabStrip`'s fixed
 * `barHeight`, so its real painted height exceeds `computeV3TabBarMetrics().barHeight`.
 */
export const EXPERIMENTAL_TAB_BAR_BORDER_DP = 1;

/** Breathing space added below the safe-area floor for standalone scrolling lists. */
const STANDALONE_TAIL_BREATHING_DP = 16;

export interface MobileNavClearanceInput {
  platform?: "ios" | "android" | "web";
  /** Measured window height in logical dp/pt; non-positive / non-finite yields natural un-clamped layout. */
  windowHeight: number;
  screenHeight?: number;
  safeBottomInset: number;
  tabBarMode: MobileTabBarMode;
  tabBarBorderWidth?: number;
  keyboardOpen: boolean;
  keyboardHeight: number;
  keyboardScreenY?: number;
  keyboardConsumedByAncestor: boolean;
}

export interface MobileNavClearance extends MobileBottomBoundaryResult {
  /** Real painted floating tab bar height including top hairline border (0 when hidden/none). */
  effectiveTabBarFootprint: number;
  /**
   * Bottom margin applied directly to the scroll viewport wrapper so rows stop cleanly
   * above the floating tab bar (when closed) OR above an unconsumed soft keyboard (when open).
   * Always `0` when Android `adjustResize`, an ancestor `PocketKeyboardAvoidingView`, or an
   * unmeasured viewport leaves the container in natural flow.
   */
  scrollViewportBottomMargin: number;
  /**
   * Inner `contentContainerStyle.paddingBottom` paired with `scrollViewportBottomMargin`.
   * Never double-subtracts the floating tab bar or keyboard footprint.
   */
  scrollContentBottomPad: number;
}

function clampNonNegative(value: number | undefined, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

/**
 * Safe tail padding for standalone scrolling screens (`/settings`, `/today`) when
 * no floating tab bar occupies the bottom edge (respects zero-inset floor).
 */
export function resolveStandaloneScrollBottomPad(safeBottomInset: number): number {
  return Math.max(clampNonNegative(safeBottomInset, 0), MOBILE_ZERO_INSET_FLOOR_DP) + STANDALONE_TAIL_BREATHING_DP;
}

/**
 * Computes exact bottom clearance for scrolling mobile screens while accounting for
 * `ExperimentalTabBar`'s hairline border and unconsumed soft-keyboard overlap.
 * Never fabricates a device height when `windowHeight` is unmeasured (`<= 0` / non-finite).
 */
export function solveMobileNavClearance(input: MobileNavClearanceInput): MobileNavClearance {
  const safeBottom = clampNonNegative(input.safeBottomInset, 0);
  const measuredWindowHeight =
    typeof input.windowHeight === "number" && Number.isFinite(input.windowHeight) && input.windowHeight > 0
      ? input.windowHeight
      : null;

  if (measuredWindowHeight === null) {
    const safeFloor = Math.max(safeBottom, MOBILE_ZERO_INSET_FLOOR_DP);
    const tailPad = resolveStandaloneScrollBottomPad(safeBottom);
    const kbOpen = Boolean(input.keyboardOpen && clampNonNegative(input.keyboardHeight, 0) > 0);
    return {
      tabBarVisible: input.tabBarMode !== "none" && !kbOpen,
      visibleBottomY: 0,
      visibleTabBarTopY: 0,
      unconsumedKeyboardTopY: 0,
      usableBottomY: 0,
      androidAlreadyResized: false,
      composerBottomMargin: safeFloor,
      listBottomPadding: tailPad,
      listViewportBottomInset: 0,
      listTailPadding: tailPad,
      fabBottomOffset: MOBILE_STACK_LAYER_GAP_DP,
      toastBottomOffset: safeFloor + MOBILE_TAB_CLEARANCE_GAP_DP,
      maxComposerInputHeight: 0,
      effectiveTabBarFootprint: 0,
      scrollViewportBottomMargin: 0,
      scrollContentBottomPad: tailPad,
    };
  }

  const v3Defaults = computeV3TabBarMetrics(safeBottom);
  const borderWidth =
    input.tabBarMode === "floating"
      ? Math.max(EXPERIMENTAL_TAB_BAR_BORDER_DP, clampNonNegative(input.tabBarBorderWidth, EXPERIMENTAL_TAB_BAR_BORDER_DP))
      : 0;
  const tabBarHeight = input.tabBarMode === "floating" ? v3Defaults.barHeight + borderWidth : undefined;

  const boundary = solveMobileBottomBoundary({
    platform: input.platform ?? "web",
    windowHeight: measuredWindowHeight,
    screenHeight: input.screenHeight,
    safeBottomInset: safeBottom,
    tabBarMode: input.tabBarMode,
    tabBarHeight,
    tabBarBottomOffset: input.tabBarMode === "floating" ? v3Defaults.bottomOffset : undefined,
    keyboardOpen: input.keyboardOpen,
    keyboardHeight: input.keyboardHeight,
    keyboardScreenY: input.keyboardScreenY,
    keyboardConsumedByAncestor: input.keyboardConsumedByAncestor,
  });

  const effectiveTabBarFootprint =
    boundary.tabBarVisible && input.tabBarMode === "floating"
      ? v3Defaults.bottomOffset + v3Defaults.barHeight + borderWidth
      : 0;
  const unconsumedKeyboardFootprint = Math.max(0, boundary.visibleBottomY - boundary.unconsumedKeyboardTopY);
  const scrollViewportBottomMargin = Math.max(boundary.listViewportBottomInset, unconsumedKeyboardFootprint);

  return {
    ...boundary,
    effectiveTabBarFootprint,
    scrollViewportBottomMargin,
    scrollContentBottomPad: boundary.listTailPadding,
  };
}

/**
 * Safe bottom padding for sticky bottom composer/action bars inside a
 * `PocketKeyboardAvoidingView`: collapses dead gap while typing and keeps a
 * minimum safe floor on zero-inset Android devices when the keyboard is closed.
 */
export function resolveStickyBarBottomPad(safeBottomInset: number, keyboardOpen: boolean, gap: number): number {
  const safeGap = clampNonNegative(gap, 0);
  if (keyboardOpen) return safeGap;
  const safeBottom = clampNonNegative(safeBottomInset, 0);
  return Math.max(safeBottom + safeGap, MOBILE_ZERO_INSET_FLOOR_DP);
}
