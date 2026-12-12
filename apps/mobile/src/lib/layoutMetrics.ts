/**
 * Pure responsive layout calculations for mobile viewports (`320pt`–`1024pt`).
 * Kept free of React Native runtime imports so it can be unit-tested directly in Node.
 */

/** Android's 48dp target also covers the iOS 44pt minimum without overlapping hit slop. */
export const MOBILE_ACTION_SIZE = 48;

export function quotaResetLabel(countdown: string): string {
  return !countdown || countdown === "即将重置" ? countdown : `${countdown} 后重置`;
}

export interface ComposerBarMetrics {
  outerMargin: number;
  cardPadX: number;
  itemGap: number;
  iconBtnSize: number;
  pillHeight: number;
  pillPadX: number;
  modelMinW: number;
  modelMaxW: number;
  thinkingMinW: number;
  thinkingMaxW: number;
  showModelIcon: boolean;
  allowThinkingShrink: boolean;
  actionHeight: number;
  actionPadX: number;
  sendWidth: number;
  /** Worst-case width reserved for the right primary action ("停止"/"排队"/SendPill). */
  rightActionReserve: number;
  /** Inner content width inside the composer card (excluding outer margins, borders, and card padding). */
  innerCardWidth: number;
}

/**
 * Computes responsive dimensions for the chat/terminal composer bar so the right
 * primary action never overflows off-screen across `320–1024pt` widths and `0.85–1.3×` text scales.
 */
export function computeComposerBarMetrics(windowWidth: number, textScale: number, stopBesideSend = false): ComposerBarMetrics {
  const w = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 390;
  const ts = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.6, Math.max(0.75, textScale)) : 1;

  const outerMargin = w < 360 ? 10 : w < 380 ? 12 : 16;
  const cardPadX = 6;
  const borderOverhead = 2;
  const innerCardWidth = Math.max(200, Math.floor(w - outerMargin * 2 - cardPadX * 2 - borderOverhead));

  const itemGap = w < 360 ? 4 : w < 390 ? 5 : w < 430 ? 6 : 8;
  const iconBtnSize = w < 360 ? 36 : w < 390 ? 38 : w < 430 ? 40 : 42;
  const pillHeight = 36;
  const pillPadX = w < 360 ? 7 : w < 390 ? 8 : 10;

  const actionHeight = w < 360 ? 38 : w < 430 ? 40 : 42;
  const sendWidth = w < 360 ? 48 : w < 430 ? 52 : 54;
  const actionPadX = w < 360 || ts > 1.15 ? 11 : w < 410 ? 12 : 14;
  // Reserve at least the widest action pill ("停止" / "排队"): padX*2 + 16px icon + 5px gap + scaled text.
  const rightActionReserve = Math.max(sendWidth, actionPadX * 2 + 16 + 5 + Math.ceil(30 * ts));

  // Four gaps sit between: [keyboard, image, model, thinking, rightAction].
  const availableForPills = Math.max(96, innerCardWidth - iconBtnSize * 2 - itemGap * 4 - rightActionReserve);

  const showModelIcon = w >= 375 && !(w < 390 && ts > 1.2);
  const allowThinkingShrink = w < 600;

  // The horizontal strip does not flex-shrink. Budget the actual control widths
  // before truncating the model: two borders, brain icon, gap and two CJK glyphs.
  const compactEffortWidth = 2 * pillPadX + 2 + 14 + 4 + Math.ceil(2 * 11.5 * Math.max(1, ts));
  const thinkingMaxW = Math.max(compactEffortWidth, w < 360 ? 72 : w < 390 ? 82 : w < 430 ? 92 : 104);
  const stopWidth = stopBesideSend ? Math.max(30, actionHeight - 4) + 6 : 0;
  const modelRoom = innerCardWidth - 2 * iconBtnSize - 4 * itemGap - sendWidth - stopWidth - compactEffortWidth;
  const modelMaxW = Math.min(Math.max(32, modelRoom), w < 360 ? 104 : w < 390 ? 124 : w < 420 ? 140 : w < 600 ? 164 : 220);

  const rawThinkingMinW = w < 360 ? 44 : w < 390 ? 48 : w < 430 ? 54 : 58;
  const rawModelMinW = w < 360 ? 56 : w < 390 ? 64 : w < 430 ? 72 : 80;

  const thinkingMinW = Math.min(
    thinkingMaxW,
    Math.max(38, Math.min(rawThinkingMinW, Math.floor(availableForPills * 0.42))),
  );
  const modelMinW = Math.min(
    modelMaxW,
    Math.max(48, Math.min(rawModelMinW, availableForPills - thinkingMinW)),
  );

  return {
    outerMargin,
    cardPadX,
    itemGap,
    iconBtnSize,
    pillHeight,
    pillPadX,
    modelMinW,
    modelMaxW,
    thinkingMinW,
    thinkingMaxW,
    showModelIcon,
    allowThinkingShrink,
    actionHeight,
    actionPadX,
    sendWidth,
    rightActionReserve,
    innerCardWidth,
  };
}

// Keep the header and composer clear, using the same reserve for each inline panel.
const COMPOSER_AND_HEADER_RESERVE = 220;
const MIN_SCROLLABLE_POPUP = 120;
function popupRoom(windowHeight: number, keyboardHeight: number): number {
  const h = Number.isFinite(windowHeight) && windowHeight > 0 ? windowHeight : 844;
  const kb = Number.isFinite(keyboardHeight) && keyboardHeight > 0 ? keyboardHeight : 0;
  return Math.max(0, h - kb - COMPOSER_AND_HEADER_RESERVE);
}

/** Use all available room for quota rows. A short report still takes only its intrinsic height. */
export function usageCardMaxHeight(windowHeight: number, keyboardHeight: number): number {
  return Math.max(MIN_SCROLLABLE_POPUP, popupRoom(windowHeight, keyboardHeight));
}

/**
 * Clamps floating composer popups (slash commands and model/thinking picker)
 * to the remaining space above the keyboard so they do not cover the header.
 */
export function computePopupMaxHeight(windowHeight: number, keyboardHeight: number): number {
  const available = popupRoom(windowHeight, keyboardHeight);
  return Math.max(MIN_SCROLLABLE_POPUP, Math.min(340, Math.round(available * 0.65)));
}

/**
 * Computes the horizontal spacing between the 3 circular call controls (`3 × 84pt`)
 * so they remain centered without clipping on `320–360pt` screens or landscape cutouts.
 */
export function computeCallControlsGap(windowWidth: number): number {
  const w = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 390;
  if (w < 350) return 12;
  if (w < 375) return 22;
  if (w < 400) return 30;
  if (w < 430) return 36;
  return 40;
}

/** Ensures horizontal padding clears safe-area cutouts (e.g. landscape Dynamic Island). */
export function horizontalPad(basePad: number, insetSide: number): number {
  const base = Number.isFinite(basePad) && basePad > 0 ? basePad : 0;
  const inset = Number.isFinite(insetSide) && insetSide > 0 ? insetSide : 0;
  return Math.max(base, inset);
}

export interface V3TabBarMetrics {
  /** Fixed height of the floating V3 pill tab bar. */
  barHeight: number;
  /** Distance from screen bottom edge (always clears Home Indicator / gesture bar). */
  bottomOffset: number;
  /** Bottom margin required by fixed composers (e.g. Assistant input) to clear the floating tab bar. */
  composerBottomMargin: number;
  /** Bottom scroll content padding required so the final list item scrolls cleanly above the tab bar. */
  scrollBottomPadding: number;
}

/**
 * Computes safe-area-aware positioning and clearance for the floating V3 capsule tab bar
 * so it never collides with iOS/Android gesture bars or occludes composers/lists above it.
 */
export function computeV3TabBarMetrics(bottomInset: number): V3TabBarMetrics {
  const inset = Number.isFinite(bottomInset) && bottomInset > 0 ? Math.ceil(bottomInset) : 0;
  const barHeight = 60;
  const bottomOffset = Math.max(12, inset);
  const tabTop = bottomOffset + barHeight;
  return {
    barHeight,
    bottomOffset,
    composerBottomMargin: tabTop + 12,
    scrollBottomPadding: tabTop + 32,
  };
}
