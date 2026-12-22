import { splitComposerAttachmentTokens, type ComposerAttachmentTokenPart } from "./chatImages";

export interface ComposerMirrorPart extends ComposerAttachmentTokenPart {
  /** IME marked (still composing) text, drawn underlined like the native composition. */
  marked?: boolean;
}

export interface CompositionBase {
  /** Textarea value length when the composition started. */
  length: number;
  /** Selection the composition replaces. */
  start: number;
  end: number;
}

/** Range of the IME marked text inside the live textarea value, given where the composition started. */
export function compositionMarkRange(base: CompositionBase, liveLength: number): { start: number; end: number } {
  const kept = base.length - Math.max(0, base.end - base.start);
  const marked = Math.max(0, liveLength - kept);
  return { start: base.start, end: base.start + marked };
}

/**
 * Mirror runs for the composer backdrop: staged attachment tokens become pills, and the IME marked
 * text (if any) is split out so it can be underlined. The runs always concatenate back to `value`,
 * so the mirror stays glyph-aligned with the transparent textarea above it.
 */
export function composerMirrorParts(
  value: string,
  tokens: ReadonlySet<string>,
  mark?: { start: number; end: number } | null,
): ComposerMirrorPart[] {
  const parts: ComposerMirrorPart[] = splitComposerAttachmentTokens(value, tokens);
  if (!mark || mark.end <= mark.start) return parts;
  const out: ComposerMirrorPart[] = [];
  let pos = 0;
  for (const p of parts) {
    const s = pos;
    const e = pos + p.text.length;
    pos = e;
    if (p.kind === "token" || e <= mark.start || s >= mark.end) {
      out.push(p);
      continue;
    }
    const a = Math.max(s, mark.start) - s;
    const b = Math.min(e, mark.end) - s;
    if (a > 0) out.push({ kind: "text", text: p.text.slice(0, a) });
    out.push({ kind: "text", text: p.text.slice(a, b), marked: true });
    if (b < p.text.length) out.push({ kind: "text", text: p.text.slice(b) });
  }
  return out;
}

export interface ComposerMirrorMetrics {
  textareaClientWidth: number;
  backdropClientWidth: number;
  textareaScrollHeight: number;
  backdropScrollHeight: number;
  textareaScrollTop: number;
  backdropScrollTop: number;
}

export interface ComposerMirrorDriftReport {
  widthDelta: number;
  scrollHeightDelta: number;
  scrollTopDelta: number;
  drifted: boolean;
}

/**
 * Evaluates geometry parity between the real composer `<textarea>` and its mirror backdrop.
 * Any width mismatch (for example caused by an active vertical scrollbar on `<textarea>` while the
 * mirror hides overflow) or scroll-height mismatch > 4 px indicates line-wrap divergence that would
 * detach the caret from the rendered glyphs.
 */
export function evaluateComposerMirrorDrift(m: ComposerMirrorMetrics): ComposerMirrorDriftReport {
  const widthDelta = Math.abs(m.textareaClientWidth - m.backdropClientWidth);
  const scrollHeightDelta = Math.abs(m.textareaScrollHeight - m.backdropScrollHeight);
  const scrollTopDelta = Math.abs(m.textareaScrollTop - m.backdropScrollTop);
  const drifted =
    m.textareaClientWidth > 0 &&
    m.backdropClientWidth > 0 &&
    (widthDelta > 1 || scrollHeightDelta > 4);
  return { widthDelta, scrollHeightDelta, scrollTopDelta, drifted };
}

/**
 * Synchronizes the backdrop's exact inner width (matching `textarea.clientWidth`, excluding any
 * vertical scrollbar) and scroll offsets, then measures whether line wrapping still matches.
 */
export function syncComposerMirrorGeometry(
  textarea: HTMLTextAreaElement,
  backdrop: HTMLElement,
): ComposerMirrorDriftReport {
  const innerWidth = textarea.clientWidth;
  if (innerWidth > 0) {
    const scrollbarWidth = Math.max(0, textarea.offsetWidth - innerWidth);
    // Keep subpixel parity with `textarea { width: 100% }` inside fluid/cqi containers:
    // assigning an integer `px` width at a fractional left edge can round `clientWidth` off by 1px.
    const target = scrollbarWidth > 0 ? `calc(100% - ${scrollbarWidth}px)` : "100%";
    if (backdrop.style.width !== target) {
      backdrop.style.width = target;
    }
  }
  if (backdrop.scrollTop !== textarea.scrollTop) {
    backdrop.scrollTop = textarea.scrollTop;
  }
  if (backdrop.scrollLeft !== textarea.scrollLeft) {
    backdrop.scrollLeft = textarea.scrollLeft;
  }
  return evaluateComposerMirrorDrift({
    textareaClientWidth: textarea.clientWidth,
    backdropClientWidth: backdrop.clientWidth,
    textareaScrollHeight: textarea.scrollHeight,
    backdropScrollHeight: backdrop.scrollHeight,
    textareaScrollTop: textarea.scrollTop,
    backdropScrollTop: backdrop.scrollTop,
  });
}
