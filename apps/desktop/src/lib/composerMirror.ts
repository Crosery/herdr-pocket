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
