const DECCKM_TOKEN_RE = /\x1bc|\x1b\[!p|\x1b\[\?([0-9;]+)([hl])/g;
const DECCKM_INCOMPLETE_TAIL_RE = /\x1b(?:\[(?:!|\?[0-9;]*)?)?$/;
const DECCKM_TAIL_MAX_BYTES = 64;

export function trailingIncompleteDecckmPrefix(chunk: string): string {
  const m = DECCKM_INCOMPLETE_TAIL_RE.exec(chunk);
  if (!m) return "";
  return m[0].length <= DECCKM_TAIL_MAX_BYTES ? m[0] : "";
}

export function scanApplicationCursorKeysToken(
  chunk: string | Buffer,
  prev: boolean,
): { value: boolean; sawExplicit: boolean } {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("latin1") : chunk;
  let value = prev;
  let sawExplicit = false;
  DECCKM_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DECCKM_TOKEN_RE.exec(text)) !== null) {
    const raw = match[0];
    if (raw === "\x1bc" || raw === "\x1b[!p") {
      value = false;
      sawExplicit = true;
      continue;
    }
    const params = match[1]!.split(";");
    if (params.some((p) => p.length > 0 && Number.parseInt(p, 10) === 1)) {
      value = match[2] === "h";
      sawExplicit = true;
    }
  }
  return { value, sawExplicit };
}

/**
 * Decodes whether the terminal most recently enabled (`?1h`) or disabled (`?1l`)
 * DECCKM application cursor keys, including compound DEC private mode sequences
 * (e.g. `\x1b[?1;2004h`, `\x1b[?2004;1l`) and RIS/DECSTR resets (`\x1bc`, `\x1b[!p`).
 */
export function scanApplicationCursorKeysMode(chunk: string | Buffer, prev: boolean): boolean {
  return scanApplicationCursorKeysToken(chunk, prev).value;
}

/**
 * Tracks sticky DECCKM (`?1h`/`?1l`) state per terminal across framed VT chunks
 * while retaining only incomplete trailing escape prefixes so split sequences
 * match without replaying already-completed transitions.
 */
export class DecckmTracker {
  private readonly known = new Map<string, boolean>();

  isEnabled(terminal: string): boolean {
    return this.known.get(terminal) ?? false;
  }

  hasKnown(terminal: string): boolean {
    return this.known.has(terminal);
  }

  trackChunk(terminal: string, prevTail: string, payload: Buffer): { nextTail: string; sawExplicit: boolean } {
    const scan = prevTail + payload.toString("latin1");
    const res = scanApplicationCursorKeysToken(scan, this.isEnabled(terminal));
    if (res.sawExplicit) this.known.set(terminal, res.value);
    return { nextTail: trailingIncompleteDecckmPrefix(scan), sawExplicit: res.sawExplicit };
  }

  scanTail(prevTail: string, payload: Buffer): { nextTail: string; sawExplicit: boolean } {
    const scan = prevTail + payload.toString("latin1");
    return {
      nextTail: trailingIncompleteDecckmPrefix(scan),
      sawExplicit: scanApplicationCursorKeysToken(scan, false).sawExplicit,
    };
  }

  finalizeSnapshot(terminal: string, currentValue: boolean, sawExplicit: boolean): void {
    if (currentValue || sawExplicit || !this.known.has(terminal)) {
      this.known.set(terminal, Boolean(currentValue));
    }
  }
}
