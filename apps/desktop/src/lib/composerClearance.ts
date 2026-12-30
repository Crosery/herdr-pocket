/**
 * Pure bottom clearance calculation for the assistant thread scroller so the
 * floating composer card never covers the last lines of live execution traces
 * or assistant replies.
 */

/** Minimum scroller bottom padding fallback (covers standard single-line composer card + breathing room). */
export const MIN_COMPOSER_CLEARANCE_PX = 108;
/** Maximum scroller bottom padding clamp when multiline drafts grow very tall. */
export const MAX_COMPOSER_CLEARANCE_PX = 240;
/** Visual breathing room reserved above the top edge of the composer card. */
export const COMPOSER_CLEARANCE_EXTRA_PAD_PX = 20;
/** CSS custom property synchronized onto `.asst-chat-scroll`. */
export const ASST_COMPOSER_CLEARANCE_CSS_VAR = "--asst-composer-clearance";

export interface StyleVarTarget {
  style: {
    getPropertyValue(name: string): string;
    setProperty(name: string, value: string): void;
  };
}

/**
 * Computes the exact bottom padding (px) needed by `.asst-chat-scroll` from the
 * live rendered height of `.asst-composer-wrap`, guaranteed `>= MIN_COMPOSER_CLEARANCE_PX`.
 */
export function computeComposerClearancePx(composerHeightPx: number): number {
  if (!Number.isFinite(composerHeightPx) || composerHeightPx <= 0) {
    return MIN_COMPOSER_CLEARANCE_PX;
  }
  const desired = Math.ceil(composerHeightPx) + COMPOSER_CLEARANCE_EXTRA_PAD_PX;
  return Math.max(MIN_COMPOSER_CLEARANCE_PX, Math.min(MAX_COMPOSER_CLEARANCE_PX, desired));
}

/** Formats the computed clearance as a CSS pixel value string (e.g. `"124px"`). */
export function formatComposerClearanceCssValue(composerHeightPx: number): string {
  return `${computeComposerClearancePx(composerHeightPx)}px`;
}

/**
 * Writes `--asst-composer-clearance` onto `target` only when the value actually changed,
 * preventing redundant layout invalidations inside `ResizeObserver` callbacks.
 */
export function syncComposerClearanceCssVar(
  target: StyleVarTarget,
  composerHeightPx: number,
): boolean {
  const nextVal = formatComposerClearanceCssValue(composerHeightPx);
  if (target.style.getPropertyValue(ASST_COMPOSER_CLEARANCE_CSS_VAR) === nextVal) {
    return false;
  }
  target.style.setProperty(ASST_COMPOSER_CLEARANCE_CSS_VAR, nextVal);
  return true;
}
