export interface TextSelectionRange {
  start: number;
  end: number;
}

export interface CopySelectionPayload {
  text: string;
  isPartial: boolean;
  length: number;
}

/**
 * Resolves the clipboard text for a read-only selection sheet:
 * copies the clamped non-empty selection slice when a range is active,
 * otherwise falls back to the full message text.
 */
export function resolveCopySelectionPayload(
  fullText: string,
  selection: TextSelectionRange | null | undefined,
): CopySelectionPayload {
  if (!fullText) return { text: "", isPartial: false, length: 0 };
  if (
    selection &&
    Number.isFinite(selection.start) &&
    Number.isFinite(selection.end)
  ) {
    const rawStart = Math.min(selection.start, selection.end);
    const rawEnd = Math.max(selection.start, selection.end);
    const start = Math.max(0, Math.min(fullText.length, Math.trunc(rawStart)));
    const end = Math.max(0, Math.min(fullText.length, Math.trunc(rawEnd)));
    if (end > start) {
      const slice = fullText.slice(start, end);
      return { text: slice, isPartial: true, length: slice.length };
    }
  }
  return { text: fullText, isPartial: false, length: fullText.length };
}
