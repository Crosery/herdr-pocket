export interface SlashChipLayout {
  stacked: boolean;
  indentPx: number;
}

const CHIP_INLINE_GAP_PX = 8;
const MAX_INLINE_RATIO = 0.65;

/**
 * Computes whether a leading `/command` or `/skill` chip should flow inline with line 1 of the
 * composer `<textarea>` (via synchronized `text-indent` so lines 2+ wrap back to x=0 at 100% width)
 * or stack above the textarea on ultra-narrow viewports where the chip would consume > 65% of line 1.
 */
export function computeSlashChipLayout(chipWidth: number, stageWidth: number): SlashChipLayout {
  if (!Number.isFinite(chipWidth) || chipWidth <= 0) {
    return { stacked: false, indentPx: 0 };
  }
  const cleanChip = Math.ceil(chipWidth);
  if (Number.isFinite(stageWidth) && stageWidth > 0 && cleanChip > stageWidth * MAX_INLINE_RATIO) {
    return { stacked: true, indentPx: 0 };
  }
  return { stacked: false, indentPx: cleanChip + CHIP_INLINE_GAP_PX };
}
