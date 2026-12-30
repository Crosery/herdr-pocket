/**
 * Pure layout & single-avatar presentation invariants for the default
 * non-experimental native mobile home (`mobileUiV3 = false`).
 *
 * Strictly free of React/Expo native imports so geometry and avatar-dedup
 * contracts are directly unit-testable across 320 / 360 / 390pt widths.
 */
import type { AssistantSegment } from "./almaMobile";

export interface DefaultMobileHomeHeaderInput {
  segment: AssistantSegment;
  loaded: boolean;
  hasChatItems: boolean;
  busy: boolean;
  windowWidth: number;
  padLeft: number;
  padRight: number;
}

export interface DefaultMobileHomeHeaderLayout {
  /** True only when the centered empty-chat Welcome hero renders the primary Xiaoyang avatar. */
  isEmptyChatWelcome: boolean;
  /** Top-bar compact Xiaoyang avatar is hidden during empty-chat welcome so only ONE Xiaoyang renders on screen. */
  showHeaderAvatar: boolean;
  /** Top-bar height shrinks cleanly when the header avatar is absent. */
  rowMinHeight: number;
  /** Right-cluster icon diameter (32pt on <= 340pt ultra-narrow screens, 34pt otherwise). */
  iconSize: number;
  /** Gap between right-cluster icon buttons. */
  rightGap: number;
  /** Horizontal padding inside the restrained left Phone entry pill. */
  phonePillPadH: number;
  /** Estimated pill width for deterministic overflow verification. */
  phonePillEstWidth: number;
  /** Exact width of the 3-icon right action cluster (Plugins + Memory + Reminders). */
  rightClusterWidth: number;
  /** Optical center slot width (52pt when 46pt avatar + 3pt padding is shown, else 0). */
  centerSlotWidth: number;
  /** Available symmetric side slot width when `showHeaderAvatar` is true. */
  sideSlotWidth: number;
  /** Guaranteed non-overlapping fit inside `windowWidth - padLeft - padRight`. */
  fitsWithoutOverflow: boolean;
}

const ULTRA_NARROW_BREAKPOINT_PT = 340;
const HEADER_AVATAR_SLOT_PT = 52;
const RIGHT_ACTION_COUNT = 3;

export function resolveDefaultMobileHomeHeaderLayout(
  input: DefaultMobileHomeHeaderInput,
): DefaultMobileHomeHeaderLayout {
  const isEmptyChatWelcome =
    input.segment === "chat" && input.loaded && !input.hasChatItems && !input.busy;
  const showHeaderAvatar = !isEmptyChatWelcome;
  const ultraNarrow = input.windowWidth <= ULTRA_NARROW_BREAKPOINT_PT;

  const iconSize = ultraNarrow ? 32 : 34;
  const rightGap = ultraNarrow ? 5 : 6;
  const phonePillPadH = ultraNarrow ? 9 : 11;
  // Icon (15-16pt) + gap (4pt) + 2 CJK chars "手机" (~26pt) + 2 * horizontal padding + borders
  const phonePillEstWidth = 46 + phonePillPadH * 2;
  const rightClusterWidth = RIGHT_ACTION_COUNT * iconSize + (RIGHT_ACTION_COUNT - 1) * rightGap;
  const centerSlotWidth = showHeaderAvatar ? HEADER_AVATAR_SLOT_PT : 0;

  const innerWidth = Math.max(0, input.windowWidth - input.padLeft - input.padRight);
  const sideSlotWidth = showHeaderAvatar
    ? Math.max(0, Math.floor((innerWidth - centerSlotWidth) / 2))
    : innerWidth;
  const fitsWithoutOverflow = showHeaderAvatar
    ? phonePillEstWidth <= sideSlotWidth && rightClusterWidth <= sideSlotWidth
    : phonePillEstWidth + rightClusterWidth + 12 <= innerWidth;

  return {
    isEmptyChatWelcome,
    showHeaderAvatar,
    rowMinHeight: showHeaderAvatar ? 56 : 44,
    iconSize,
    rightGap,
    phonePillPadH,
    phonePillEstWidth,
    rightClusterWidth,
    centerSlotWidth,
    sideSlotWidth,
    fitsWithoutOverflow,
  };
}
