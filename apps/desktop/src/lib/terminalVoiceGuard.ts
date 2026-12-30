/**
 * Guards desktop `TerminalSurface` against horizontal layout displacement and
 * Darwin PTY buffer truncation when long voice dictation transcripts are committed.
 */
import { chunkTerminalInputPayload } from "./terminalIme";

/** UTF-8 byte cap per voice chunk (strictly below macOS/Darwin PTY `MAX_INPUT = 1024`). */
export const VOICE_TERMINAL_CHUNK_MAX_BYTES = 512;

export interface ScrollClampTarget {
  scrollLeft: number;
}

/**
 * Resets any accidental horizontal scroll displacement on the terminal host, xterm root,
 * hidden helper textarea, and enclosing `.v3-pane-body` flex container after long voice input.
 */
export function resetTerminalHorizontalDisplacement(
  targets: ReadonlyArray<ScrollClampTarget | null | undefined>,
): number {
  let resetCount = 0;
  for (const el of targets) {
    if (!el) continue;
    if (typeof el.scrollLeft === "number" && el.scrollLeft !== 0) {
      el.scrollLeft = 0;
      resetCount += 1;
    }
  }
  return resetCount;
}

/**
 * Chunks a dictated voice transcript safely for PTY submission (respecting bracketed paste mode
 * and `VOICE_TERMINAL_CHUNK_MAX_BYTES`) and dispatches chunks sequentially while clamping horizontal scroll.
 */
export async function dispatchVoiceTranscriptToTerminal(opts: {
  text: string;
  bracketedPaste: boolean;
  sendChunk: (chunk: string) => Promise<void> | void;
  clampTargets?: ReadonlyArray<ScrollClampTarget | null | undefined>;
  maxChunkBytes?: number;
}): Promise<number> {
  if (!opts.text) return 0;
  const chunks = chunkTerminalInputPayload(
    opts.text,
    opts.bracketedPaste,
    opts.maxChunkBytes ?? VOICE_TERMINAL_CHUNK_MAX_BYTES,
  );
  if (opts.clampTargets) {
    resetTerminalHorizontalDisplacement(opts.clampTargets);
  }
  for (const chunk of chunks) {
    await opts.sendChunk(chunk);
  }
  if (opts.clampTargets) {
    resetTerminalHorizontalDisplacement(opts.clampTargets);
  }
  return chunks.length;
}
