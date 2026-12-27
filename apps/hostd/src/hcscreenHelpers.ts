import type { TerminalDisplay } from "@herdr-pocket/protocol";

export const HEADER = 9;
const BRACKETED_PASTE_ON_BUF = Buffer.from("\x1b[?2004h", "ascii");
const BRACKETED_PASTE_OFF_BUF = Buffer.from("\x1b[?2004l", "ascii");
const BRACKETED_PASTE_END_BUF = Buffer.from("\x1b[201~", "ascii");
/** Overlap tail bytes kept across adjacent DATA frames so split `\x1b[?2004h` / `\x1b[?2004l` sequences are never missed. */
export const BRACKETED_PASTE_TAIL_BYTES = 8;
/** Maximum UTF-8 bytes per `DATA` frame written during `HcScreens.paste()` so huge pastes never overflow OS pipe/PTY buffers. */
export const PASTE_CHUNK_MAX_BYTES = 4096;
/** Base settle delay (ms) between paste payload and trailing Enter (`\r`) for single-chunk pastes. */
const PASTE_ENTER_BASE_SETTLE_MS = 140;
/** Extra settle delay (ms) per additional 4 KiB paste chunk so TUIs finish absorbing `\x1b[201~` before Enter. */
const PASTE_ENTER_PER_CHUNK_SETTLE_MS = 12;
/** Upper bound on post-paste Enter settle delay (ms) for very large payloads. */
const PASTE_ENTER_MAX_SETTLE_MS = 600;

/**
 * Splits a UTF-8 paste buffer into chunks of at most `maxChunkBytes` without ever cutting
 * inside a multi-byte UTF-8 sequence or splitting the trailing bracketed-paste end sentinel (`\x1b[201~`).
 * Preserves a zero-copy single-chunk fast path for payloads <= `maxChunkBytes`.
 */
export function chunkPastePayloadUtf8(
  payload: Buffer,
  maxChunkBytes = PASTE_CHUNK_MAX_BYTES,
): Buffer[] {
  const cap = Math.max(8, Math.floor(maxChunkBytes));
  if (payload.length <= cap) return [payload];

  const hasEndSentinel =
    payload.length >= BRACKETED_PASTE_END_BUF.length &&
    payload.subarray(payload.length - BRACKETED_PASTE_END_BUF.length).equals(BRACKETED_PASTE_END_BUF);
  const sentinelStart = hasEndSentinel ? payload.length - BRACKETED_PASTE_END_BUF.length : -1;

  const chunks: Buffer[] = [];
  let off = 0;
  while (off < payload.length) {
    let end = Math.min(off + cap, payload.length);
    if (end < payload.length) {
      if (sentinelStart >= 0 && end > sentinelStart && sentinelStart > off) {
        end = sentinelStart;
      }
      while (end > off && (payload[end]! & 0xc0) === 0x80) {
        end -= 1;
      }
      if (end <= off) {
        end = off + 1;
        while (end < payload.length && (payload[end]! & 0xc0) === 0x80) end += 1;
      }
    }
    chunks.push(payload.subarray(off, end));
    off = end;
  }
  return chunks;
}

/** Computes post-paste settle delay before Enter (`\r`) scaled cleanly by chunk count. */
export function computePasteEnterSettleMs(payloadBytes: number): number {
  if (payloadBytes <= PASTE_CHUNK_MAX_BYTES) return PASTE_ENTER_BASE_SETTLE_MS;
  const extraChunks = Math.ceil((payloadBytes - PASTE_CHUNK_MAX_BYTES) / PASTE_CHUNK_MAX_BYTES);
  return Math.min(
    PASTE_ENTER_MAX_SETTLE_MS,
    PASTE_ENTER_BASE_SETTLE_MS + extraChunks * PASTE_ENTER_PER_CHUNK_SETTLE_MS,
  );
}

/** Checks whether `chunk` explicitly mentions `?2004h` or `?2004l`. */
export function hasBracketedPasteModeToken(chunk: Buffer): boolean {
  return chunk.indexOf(BRACKETED_PASTE_ON_BUF) >= 0 || chunk.indexOf(BRACKETED_PASTE_OFF_BUF) >= 0;
}

/** Decodes whether the terminal most recently enabled (`?2004h`) or disabled (`?2004l`) bracketed paste. */
export function scanBracketedPaste(chunk: string | Buffer, prev: boolean): boolean {
  if (Buffer.isBuffer(chunk)) {
    const onIdx = chunk.lastIndexOf(BRACKETED_PASTE_ON_BUF);
    const offIdx = chunk.lastIndexOf(BRACKETED_PASTE_OFF_BUF);
    if (onIdx < 0 && offIdx < 0) return prev;
    return onIdx > offIdx;
  }
  const onIdx = chunk.lastIndexOf("\x1b[?2004h");
  const offIdx = chunk.lastIndexOf("\x1b[?2004l");
  if (onIdx < 0 && offIdx < 0) return prev;
  return onIdx > offIdx;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function clampInt(n: unknown, min: number, max: number, fallback: number): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

export function sanitizeDisplay(d?: TerminalDisplay): Record<string, unknown> | undefined {
  if (!d || typeof d !== "object") return undefined;
  const out: Record<string, unknown> = {};
  if (typeof d.fg === "string" && HEX_COLOR.test(d.fg)) out.fg = d.fg;
  if (typeof d.bg === "string" && HEX_COLOR.test(d.bg)) out.bg = d.bg;
  if (typeof d.cursor === "string" && HEX_COLOR.test(d.cursor)) out.cursor = d.cursor;
  if (Array.isArray(d.cell) && d.cell.length === 2) {
    const w = clampInt(d.cell[0], 1, 200, 0);
    const h = clampInt(d.cell[1], 1, 200, 0);
    if (w > 0 && h > 0) out.cell = [w, h];
  }
  return Object.keys(out).length ? out : undefined;
}

export function encode(channel: number, kind: number, payload: Buffer): Buffer {
  const h = Buffer.alloc(HEADER);
  h.writeUInt32LE(channel, 0);
  h[4] = kind;
  h.writeUInt32LE(payload.length, 5);
  return Buffer.concat([h, payload]);
}
