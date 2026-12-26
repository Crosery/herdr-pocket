import type { TerminalDisplay } from "@herdr-pocket/protocol";

const BRACKETED_PASTE_ON_BUF = Buffer.from("\x1b[?2004h", "ascii");
const BRACKETED_PASTE_OFF_BUF = Buffer.from("\x1b[?2004l", "ascii");
const BRACKETED_PASTE_END_BUF = Buffer.from("\x1b[201~", "ascii");
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** Framed `hc connect` header size in bytes (4-byte channel + 1-byte kind + 4-byte length). */
export const HC_FRAME_HEADER_BYTES = 9;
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

export interface ScreenDimensions {
  cols: number;
  rows: number;
}

export interface HcSizeEvent {
  terminal: string;
  cols: number;
  rows: number;
}

export interface InputAttachSizeResolution {
  cols: number;
  rows: number;
  /** True only when neither `known` nor explicit caller dimensions exist, requiring a read-only observe probe first. */
  probeFirst: boolean;
}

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
      // Never cut inside the trailing `\x1b[201~` bracketed-paste end sentinel.
      if (sentinelStart >= 0 && end > sentinelStart && sentinelStart > off) {
        end = sentinelStart;
      }
      // Never cut inside a UTF-8 multi-byte sequence (continuation bytes are 10xxxxxx = 0x80..0xbf).
      while (end > off && (payload[end]! & 0xc0) === 0x80) {
        end -= 1;
      }
      if (end <= off) {
        // Safety fallback if a single sequence exceeds cap: advance past its continuation bytes.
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

/** Encodes one framed `hc connect` binary frame header + payload. */
export function encodeHcFrame(channel: number, kind: number, payload: Buffer): Buffer {
  const h = Buffer.alloc(HC_FRAME_HEADER_BYTES);
  h.writeUInt32LE(channel, 0);
  h[4] = kind;
  h.writeUInt32LE(payload.length, 5);
  return Buffer.concat([h, payload]);
}

/**
 * Parses a JSON-RPC `hc` `event` payload of type `"size"` (`params.data.{cols,rows}` or top-level `cols`/`rows`).
 * Returns normalized clamped dimensions, or `null` for non-size / malformed payloads.
 */
export function parseHcSizeEvent(params: Record<string, unknown>): HcSizeEvent | null {
  if (params.type !== "size") return null;
  const terminal = typeof params.terminal === "string" ? params.terminal : "";
  if (!terminal) return null;
  const data = params.data && typeof params.data === "object" ? (params.data as Record<string, unknown>) : null;
  const rawCols = data?.cols ?? params.cols;
  const rawRows = data?.rows ?? params.rows;
  const cols = typeof rawCols === "number" ? rawCols : Number(rawCols);
  const rows = typeof rawRows === "number" ? rawRows : Number(rawRows);
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return null;
  return {
    terminal,
    cols: clampInt(cols, 20, 500, 80),
    rows: clampInt(rows, 5, 200, 24),
  };
}

/**
 * Resolves the PTY size for `HcScreens.openInputEntry`:
 * - Prefer live `known` dimensions whenever available so stale caller/default sizes never resize a live PTY.
 * - Otherwise honor explicit positive caller `cols`/`rows` on a single attach.
 * - When neither exists, request a read-only `observe: true, history: 0` probe before issuing `observe: false`.
 */
export function resolveInputAttachSize(
  known: ScreenDimensions | undefined,
  cols?: number,
  rows?: number,
): InputAttachSizeResolution {
  if (known && Number.isFinite(known.cols) && known.cols > 0 && Number.isFinite(known.rows) && known.rows > 0) {
    return {
      cols: clampInt(known.cols, 20, 500, 80),
      rows: clampInt(known.rows, 5, 200, 24),
      probeFirst: false,
    };
  }
  const hasExplicit =
    typeof cols === "number" &&
    Number.isFinite(cols) &&
    cols > 0 &&
    typeof rows === "number" &&
    Number.isFinite(rows) &&
    rows > 0;
  if (hasExplicit) {
    return {
      cols: clampInt(cols, 20, 500, 80),
      rows: clampInt(rows, 5, 200, 24),
      probeFirst: false,
    };
  }
  return { cols: 80, rows: 24, probeFirst: true };
}

/** Syncs `HcScreens` size cache from `terminal.list` / `missed` snapshots without clobbering fresher live sizes. */
export function syncTerminalSizeFromList(
  screens: {
    seedSize(terminal: string, cols?: number, rows?: number): void;
    notifySize(terminal: string, cols: number, rows: number): void;
  },
  prev: { cols?: number; rows?: number } | undefined,
  next: { address: string; cols?: number; rows?: number },
): void {
  if (
    typeof next.cols !== "number" ||
    !Number.isFinite(next.cols) ||
    next.cols <= 0 ||
    typeof next.rows !== "number" ||
    !Number.isFinite(next.rows) ||
    next.rows <= 0
  ) {
    return;
  }
  if (prev && (prev.cols !== next.cols || prev.rows !== next.rows)) {
    screens.notifySize(next.address, next.cols, next.rows);
  } else {
    screens.seedSize(next.address, next.cols, next.rows);
  }
}
