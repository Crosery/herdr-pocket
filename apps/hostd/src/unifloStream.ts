import { setImmediate as yieldToIO } from "node:timers/promises";

/** Don't retain a partial SSE record larger than the host's complete outbound
 * envelope. Oversized live records invalidate the view; history remains paged. */
export const HOST_FRAME_LIMIT_BYTES = 28 * 1024 * 1024;
// A stream may arrive byte by byte. Retain blocks, never one allocation per network fragment.
const BLOCK_BYTES = 64 * 1024;
// Share a 60 Hz frame with unrelated RPC and heartbeat work, even on a hot replay.
const REPLAY_SLICE_MS = 1000 / 60 / 2;
const CR = 13, LF = 10;

export type LiveMessage = { data: Record<string, unknown>; frameIdSeq?: number };
export type LiveFrame = { kind: "frame"; parts: Buffer[]; length: number } | { kind: "overflow" };

/** Decode only a complete record. No text or raw error from malformed frames enters logs. */
export function parseLiveFrame(frame: string): LiveMessage | undefined {
  let frameIdSeq: number | undefined;
  const lines: string[] = [];
  for (const line of frame.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    if (line.startsWith("data:")) {
      lines.push(line.slice(line[5] === " " ? 6 : 5));
    } else if (line.startsWith("id:")) {
      const id = line.slice(3).trim();
      if (/^\d+$/.test(id) && Number.isSafeInteger(Number(id))) frameIdSeq = Number(id);
    }
  }
  if (lines.length === 0) return;
  try {
    const data: unknown = JSON.parse(lines.join("\n"));
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return { data: data as Record<string, unknown>, frameIdSeq };
    }
  } catch { /* ignore a malformed record, not the next good one */ }
}

/** A single writer per HTTP stream. Only new bytes are searched. LF/CR are
 * ASCII and cannot occur inside a UTF-8 continuation. Carry one bit for CRLF,
 * including a pair whose bytes arrive in different reads. */
export class UnifloFramer {
  private readonly limit: number;
  private lineOpen = false;
  private afterCR = false;
  private length = 0;
  private blocks: Buffer[] = [];
  private tail?: Buffer;
  private used = 0;
  constructor(limit = HOST_FRAME_LIMIT_BYTES) { this.limit = limit; }

  private append(part: Buffer): void {
    if (!part.length || this.length > this.limit) return;
    this.length += part.length;
    if (this.length > this.limit) {
      this.blocks = [];
      this.tail = undefined;
      return;
    }
    for (let offset = 0; offset < part.length;) {
      if (!this.tail || this.used === this.tail.length) {
        if (this.tail) this.blocks.push(this.tail);
        this.tail = Buffer.allocUnsafe(Math.min(this.limit, BLOCK_BYTES));
        this.used = 0;
      }
      const n = part.copy(this.tail, this.used, offset);
      this.used += n;
      offset += n;
    }
  }

  private end(rest: Buffer): LiveFrame {
    const length = this.length + rest.length;
    const parts = this.blocks;
    if (this.tail) parts.push(this.tail.subarray(0, this.used));
    // Common case: a whole record is in this chunk, so no accumulation or copy.
    if (rest.length) parts.push(rest);
    this.blocks = [];
    this.tail = undefined;
    this.length = this.used = 0;
    return length > this.limit ? { kind: "overflow" } : { kind: "frame", parts, length };
  }

  *push(chunk: Uint8Array): Generator<LiveFrame> {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (!bytes.length) return;
    let start = 0;
    let line = 0;
    if (this.afterCR && bytes[0] === LF) {
      line = 1;
      if (!this.length) start = 1;
    }
    this.afterCR = false;
    // Two monotone cursors. A missing CR is not searched for again after every LF.
    let cr = bytes.indexOf(CR, line), lf = bytes.indexOf(LF, line);
    while (cr >= 0 || lf >= 0) {
      const i = cr < 0 ? lf : lf < 0 ? cr : Math.min(cr, lf);
      const empty = !this.lineOpen && line === i;
      this.lineOpen = false;
      line = i + 1;
      if (i === cr) {
        cr = bytes.indexOf(CR, line);
        this.afterCR = line === bytes.length;
        if (line === lf) line++;
      }
      if (lf >= 0 && lf < line) lf = bytes.indexOf(LF, line);
      if (empty) {
        if (this.length || start !== i) yield this.end(bytes.subarray(start, i));
        start = line;
      }
    }
    if (line < bytes.length) this.lineOpen = true;
    this.append(bytes.subarray(start));
  }
}

/** Await only the active record. This retains transport backpressure and keeps
 * id, hello, lagged, cancellation and stream handover in strict wire order. */
export async function consumeLiveStream(
  source: AsyncIterable<Uint8Array>, signal: AbortSignal,
  parse: (frame: Extract<LiveFrame, { kind: "frame" }>, signal: AbortSignal) =>
    LiveMessage | undefined | Promise<LiveMessage | undefined>,
  accept: (message: LiveMessage | null) => void,
): Promise<void> {
  const framer = new UnifloFramer();
  let due = performance.now() + REPLAY_SLICE_MS;
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; offset += BLOCK_BYTES) {
      if (signal.aborted) return;
      for (const frame of framer.push(chunk.subarray(offset, offset + BLOCK_BYTES))) {
        if (signal.aborted) return;
        const packet = frame.kind === "overflow" ? null : parse(frame, signal);
        const message = packet instanceof Promise ? await packet : packet;
        if (signal.aborted) return;
        if (message !== undefined) accept(message);
        if (performance.now() >= due) {
          await yieldToIO();
          due = performance.now() + REPLAY_SLICE_MS;
        }
      }
      if (performance.now() >= due) {
        await yieldToIO();
        due = performance.now() + REPLAY_SLICE_MS;
      }
    }
  }
}
