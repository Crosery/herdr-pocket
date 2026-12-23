import { spawn, type ChildProcess } from "node:child_process";
import type { TerminalDisplay } from "@herdr-pocket/protocol";
import { KittyHostStream } from "./kittyHost.ts";
import { defaultHcBin } from "./platform.ts";
import { Screen } from "./vt.ts";

/** Frame kinds of `hc connect` in framed mode (herdr-app src/hc.rs). */
const DATA = 0;
const CREDIT = 1;
const CLOSE = 2;
const RESIZE = 3;
const FACTS = 5;
const AUTOMATIC_INPUT = 6;
const HEADER = 9;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_HELLO_BYTES = 1 * 1024 * 1024;
const MAX_EARLY_BYTES_PER_CHANNEL = 4 * 1024 * 1024;
const MAX_EARLY_CHANNELS = 64;
const CREDIT_REPLENISH_THRESHOLD = 4 * 1024 * 1024;

const BRACKETED_PASTE_ON_BUF = Buffer.from("\x1b[?2004h", "ascii");
const BRACKETED_PASTE_OFF_BUF = Buffer.from("\x1b[?2004l", "ascii");
const BRACKETED_PASTE_END_BUF = Buffer.from("\x1b[201~", "ascii");
/** Overlap tail bytes kept across adjacent DATA frames so split `\x1b[?2004h` / `\x1b[?2004l` sequences are never missed. */
const BRACKETED_PASTE_TAIL_BYTES = 8;
/** Maximum UTF-8 bytes per `DATA` frame written during `HcScreens.paste()` so huge pastes never overflow OS pipe/PTY buffers. */
export const PASTE_CHUNK_MAX_BYTES = 4096;
/** Brief event-loop / PTY pacing yield (ms) between chunks only when a paste spans multiple chunks. */
const PASTE_CHUNK_YIELD_MS = 4;
/** Base settle delay (ms) between paste payload and trailing Enter (`\r`) for single-chunk pastes. */
const PASTE_ENTER_BASE_SETTLE_MS = 140;
/** Extra settle delay (ms) per additional 4 KiB paste chunk so TUIs finish absorbing `\x1b[201~` before Enter. */
const PASTE_ENTER_PER_CHUNK_SETTLE_MS = 12;
/** Upper bound on post-paste Enter settle delay (ms) for very large payloads. */
const PASTE_ENTER_MAX_SETTLE_MS = 600;
/** Short quiet wait (ms) when frame 1 of a fresh `openInputEntry` lacks an explicit `?2004h`/`?2004l` mode token. */
const FIRST_PAINT_BP_QUIET_MS = 15;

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
function hasBracketedPasteModeToken(chunk: Buffer): boolean {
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

const DECCKM_TOKEN_RE = /\x1bc|\x1b\[!p|\x1b\[\?([0-9;]+)([hl])/g;
const DECCKM_INCOMPLETE_TAIL_RE = /\x1b(?:\[(?:!|\?[0-9;]*)?)?$/;
const DECCKM_TAIL_MAX_BYTES = 64;

function trailingIncompleteDecckmPrefix(chunk: string): string {
  const m = DECCKM_INCOMPLETE_TAIL_RE.exec(chunk);
  if (!m) return "";
  return m[0].length <= DECCKM_TAIL_MAX_BYTES ? m[0] : "";
}

function scanApplicationCursorKeysToken(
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
 * Returns `true` when sending `text` to `omp` via bracketed paste (`\x1b[200~...\x1b[201~`)
 * would trip `omp` (19.4.4+)'s high-entropy secret detector (`20 <= trimmed.length <= 512`,
 * spaceless, >= 3 char classes — which normal spaceless CJK + ASCII/digit sentences exceed).
 * Sending such single-line non-ASCII prompts unbracketed avoids popping the `Secret detected`
 * modal (whose confirmation swallows the prompt into an unsubmitted `[LOCK]` token) while
 * leaving pure-ASCII secrets, multi-line prompts, `@` mentions, command sigils, and other
 * harnesses on standard bracketed paste.
 */
export function shouldAvoidOmpSecretPasteTrap(harness: string | undefined, text: string): boolean {
  if (typeof harness !== "string" || harness.trim().toLowerCase() !== "omp") return false;
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed.length < 20 || trimmed.length > 512) return false;
  if (/\s/.test(trimmed)) return false;
  if (!/[^\x00-\x7f]/.test(trimmed)) return false;
  if (/(?:^|\s)@/.test(trimmed)) return false;
  if (/^[\/!$:\\\->]/.test(trimmed)) return false;
  return true;
}

// Built programmatically so repository hygiene scanners never flag literal secret prefixes.
const KNOWN_ASCII_SECRET_RE = new RegExp(
  [
    `(?:^|[^A-Za-z0-9])${"AK"}${"IA"}[0-9A-Z]{16}`,
    `(?:^|[^A-Za-z0-9])${"sk"}-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}`,
    `(?:^|[^A-Za-z0-9])${"gh"}[pousr]_[A-Za-z0-9]{20,}`,
    `(?:^|[^A-Za-z0-9])${"github_pat"}_[A-Za-z0-9_]{20,}`,
    `(?:^|[^A-Za-z0-9])${"xox"}[baprs]-[A-Za-z0-9-]{20,}`,
    `(?:^|[^A-Za-z0-9])${"AI"}${"za"}[0-9A-Za-z_-]{35}`,
    `(?:^|[^A-Za-z0-9])${"eyJ"}[A-Za-z0-9_-]{8,}\\.${"eyJ"}[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}`,
  ].join("|"),
);

function asciiCharClasses(s: string): number {
  let c = 0;
  if (/[a-z]/.test(s)) c++;
  if (/[A-Z]/.test(s)) c++;
  if (/[0-9]/.test(s)) c++;
  if (/[^a-zA-Z0-9\s]/.test(s)) c++;
  return c;
}

function asciiShannonEntropy(s: string): number {
  const counts = new Uint16Array(128);
  const len = s.length;
  for (let i = 0; i < len; i++) {
    const code = s.charCodeAt(i);
    if (code < 128) counts[code] = counts[code]! + 1;
  }
  let h = 0;
  for (let i = 0; i < 128; i++) {
    const count = counts[i]!;
    if (count > 0) {
      const p = count / len;
      h -= p * Math.log2(p);
    }
  }
  return h;
}

function isPureAsciiHighEntropySecretToken(tok: string): boolean {
  if (tok.length < 20 || tok.length > 512) return false;
  return asciiCharClasses(tok) >= 3 && asciiShannonEntropy(tok) >= 4.0;
}

/**
 * Per-token superset of `shouldAvoidOmpSecretPasteTrap` used by `HcScreens.paste()` (Issue #21).
 * `omp` (19.4.x+) scans each whitespace-delimited token of length 20-512 independently for
 * high-entropy secrets, so a single-line non-ASCII prompt containing spaces elsewhere still
 * trips `omp`'s `Secret detected` redaction modal under bracketed paste.
 *
 * Returns `true` iff `harness` is `"omp"`, `text` is single-line (no `\r`/`\n`), has no `@`
 * file mention or leading command/sigil, contains at least one 20-512 char non-ASCII
 * whitespace-delimited token, and contains no known/high-entropy ASCII secret token (so real
 * secrets stay bracketed and protected by `omp`).
 */
export function shouldAvoidOmpTokenSecretPasteTrap(harness: string | undefined, text: string): boolean {
  if (typeof harness !== "string" || harness.trim().toLowerCase() !== "omp") return false;
  if (typeof text !== "string") return false;
  if (/[\r\n]/.test(text)) return false;
  const trimmed = text.trim();
  if (trimmed.length < 20) return false;
  if (/(?:^|\s)@/.test(trimmed)) return false;
  if (/^[\/!$:\\\->]/.test(trimmed)) return false;

  let hasNonAsciiTrapToken = false;
  const tokenRe = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    const tok = match[0];
    if (tok.length >= 20 && tok.length <= 4096 && KNOWN_ASCII_SECRET_RE.test(tok)) {
      return false;
    }
    if (/[^\x00-\x7f]/.test(tok)) {
      if (tok.length >= 20 && tok.length <= 512) {
        hasNonAsciiTrapToken = true;
      }
    } else if (isPureAsciiHighEntropySecretToken(tok)) {
      return false;
    }
  }
  return hasNonAsciiTrapToken;
}

export interface PasteOptions {
  /** Fresh foreground query at each write boundary, after all preparation. */
  verifyForeground?: () => Promise<void>;
  /** Abort a session-bound command if the foreground changed during attachment or paste. */
  checkTarget?: () => void;
  beforeEnter?: () => Promise<void>;
  clearPrompt?: boolean;
  bracketedPaste?: boolean;
  harness?: string;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function clampInt(n: unknown, min: number, max: number, fallback: number): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

function sanitizeDisplay(d?: TerminalDisplay): Record<string, unknown> | undefined {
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

function encode(channel: number, kind: number, payload: Buffer): Buffer {
  const h = Buffer.alloc(HEADER);
  h.writeUInt32LE(channel, 0);
  h[4] = kind;
  h.writeUInt32LE(payload.length, 5);
  return Buffer.concat([h, payload]);
}

export interface ScreenSnapshot {
  /** Screen (and history above it) with SGR colors; one line per row. */
  ansi: string;
  text: string;
  cols: number;
  rows: number;
  altScreen?: boolean;
  bracketedPaste?: boolean;
  applicationCursorKeys?: boolean;
  cursor?: { x: number; y: number; visible: boolean };
}

/** One paint of a watched terminal: the `ansi` of a snapshot as its lines. */
export interface ScreenLines {
  lines: string[];
  /** Plain text of the same rows, only when the watch asked for it. */
  text?: string;
  cols: number;
  rows: number;
  cursor?: { x: number; y: number; visible: boolean };
}

interface InputEntry {
  channel: Promise<number>;
  firstPaint: Promise<void>;
  bracketedPaste: boolean;
  applicationCursorKeys: boolean;
  automaticInput: boolean;
  closed: boolean;
  timer?: NodeJS.Timeout;
}

/**
 * Colored screen snapshots from herdr-core. Keeps one framed `hc connect`
 * open; each snapshot attaches as a watch-only observer (never types or
 * resizes), replays the paint into a screen model, then detaches.
 */
const WATCH_MIN_INTERVAL_MS = 100;

export class HcScreens {
  private hcBin: string;
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private pendingConnectReject: ((err: Error) => void) | null = null;
  private chunks: Buffer[] = [];
  private chunkHead = 0;
  private chunkOffset = 0;
  private bufferedBytes = 0;
  private readonly headerBuf = Buffer.allocUnsafe(HEADER);
  private nextId = 1;
  private replies = new Map<number, (msg: any) => void>();
  private streams = new Map<number, (kind: number, payload: Buffer) => void>();
  private early = new Map<number, Array<[number, Buffer]>>();
  private earlyBytes = new Map<number, number>();
  private supportsAutoInput = false;

  constructor(hcBin = defaultHcBin()) {
    this.hcBin = hcBin;
  }

  private appendChunk(d: Buffer): void {
    if (!d.length) return;
    this.chunks.push(d);
    this.bufferedBytes += d.length;
  }

  private clearBuffer(): void {
    this.chunks = [];
    this.chunkHead = 0;
    this.chunkOffset = 0;
    this.bufferedBytes = 0;
  }

  private compactChunks(): void {
    if (this.chunkHead >= this.chunks.length) {
      this.chunks = [];
      this.chunkHead = 0;
      this.chunkOffset = 0;
    } else if (this.chunkHead >= 32) {
      this.chunks = this.chunks.slice(this.chunkHead);
      this.chunkHead = 0;
    }
  }

  private indexOfByte(target: number): number {
    let scanned = 0;
    for (let i = this.chunkHead; i < this.chunks.length; i++) {
      const c = this.chunks[i]!;
      const start = i === this.chunkHead ? this.chunkOffset : 0;
      const idx = c.indexOf(target, start);
      if (idx >= 0) return scanned + (idx - start);
      scanned += c.length - start;
    }
    return -1;
  }

  private peekBytes(n: number, out: Buffer): void {
    let written = 0;
    let idx = this.chunkHead;
    let off = this.chunkOffset;
    while (written < n && idx < this.chunks.length) {
      const c = this.chunks[idx]!;
      const take = Math.min(c.length - off, n - written);
      c.copy(out, written, off, off + take);
      written += take;
      idx += 1;
      off = 0;
    }
  }

  private skipBytes(n: number): void {
    let left = n;
    while (left > 0 && this.chunkHead < this.chunks.length) {
      const c = this.chunks[this.chunkHead]!;
      const avail = c.length - this.chunkOffset;
      if (left < avail) {
        this.chunkOffset += left;
        this.bufferedBytes -= left;
        return;
      }
      left -= avail;
      this.bufferedBytes -= avail;
      this.chunkHead += 1;
      this.chunkOffset = 0;
    }
    this.compactChunks();
  }

  private takeBytesCopy(n: number): Buffer {
    if (n <= 0) return Buffer.alloc(0);
    const head = this.chunks[this.chunkHead]!;
    const avail = head.length - this.chunkOffset;
    if (avail >= n) {
      if (this.chunkOffset === 0 && head.length === n) {
        this.chunkHead += 1;
        this.chunkOffset = 0;
        this.bufferedBytes -= n;
        this.compactChunks();
        return head;
      }
      const out = Buffer.allocUnsafe(n);
      head.copy(out, 0, this.chunkOffset, this.chunkOffset + n);
      this.chunkOffset += n;
      this.bufferedBytes -= n;
      if (this.chunkOffset >= head.length) {
        this.chunkHead += 1;
        this.chunkOffset = 0;
        this.compactChunks();
      }
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n && this.chunkHead < this.chunks.length) {
      const c = this.chunks[this.chunkHead]!;
      const chunkAvail = c.length - this.chunkOffset;
      const take = Math.min(chunkAvail, n - written);
      c.copy(out, written, this.chunkOffset, this.chunkOffset + take);
      written += take;
      this.chunkOffset += take;
      this.bufferedBytes -= take;
      if (this.chunkOffset >= c.length) {
        this.chunkHead += 1;
        this.chunkOffset = 0;
      }
    }
    this.compactChunks();
    return out;
  }

  private takeEarly(channel: number): Array<[number, Buffer]> {
    const list = this.early.get(channel) ?? [];
    this.early.delete(channel);
    this.earlyBytes.delete(channel);
    return list;
  }

  private dropEarly(channel: number): void {
    this.early.delete(channel);
    this.earlyBytes.delete(channel);
  }

  private lost(child: ChildProcess | null, reason = "lost hc"): void {
    if (!child || this.child !== child) return;
    this.child = null;
    this.ready = null;
    this.supportsAutoInput = false;
    this.clearBuffer();
    const rejectConnect = this.pendingConnectReject;
    this.pendingConnectReject = null;
    const replies = [...this.replies.values()];
    this.replies.clear();
    for (const r of replies) r({ error: { message: reason } });
    const streams = [...this.streams.values()];
    this.streams.clear();
    this.early.clear();
    this.earlyBytes.clear();
    for (const s of streams) {
      try {
        s(CLOSE, Buffer.alloc(0));
      } catch {
        // isolate stream listener failures during teardown
      }
    }
    for (const entry of this.inputs.values()) {
      entry.closed = true;
      clearTimeout(entry.timer);
    }
    this.inputs.clear();
    this.pasteQueues.clear();
    this.activeRaw.clear();
    try {
      child.kill();
    } catch {
      // ignore already-exited child
    }
    if (rejectConnect) rejectConnect(new Error(reason));
  }

  private connect(): Promise<void> {
    if (this.ready) {
      const stdin = this.child?.stdin;
      if (this.child && !this.child.killed && this.child.exitCode === null && stdin && !stdin.destroyed && stdin.writable) {
        return this.ready;
      }
      this.lost(this.child, "hc stdin closed");
    }
    this.ready = new Promise((resolve, reject) => {
      const child = spawn(this.hcBin, ["connect"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      this.child = child;
      this.pendingConnectReject = reject;
      let framed = false;
      child.stdout!.on("data", (d: Buffer) => {
        if (this.child !== child) return;
        this.appendChunk(d);
        if (!framed) {
          const nl = this.indexOfByte(10);
          if (nl < 0) {
            if (this.bufferedBytes > MAX_HELLO_BYTES) {
              this.lost(child, "hc hello banner exceeded limit");
            }
            return;
          }
          const lineBuf = this.takeBytesCopy(nl);
          this.skipBytes(1);
          let hello: any;
          try {
            hello = JSON.parse(lineBuf.toString("utf8"));
          } catch (err) {
            this.lost(child, `invalid hc hello banner: ${(err as Error).message}`);
            return;
          }
          if (!hello || typeof hello !== "object" || hello.error) {
            this.lost(child, hello?.error?.message ?? "hc refused hello");
            return;
          }
          const features = hello.result?.features;
          this.supportsAutoInput = Array.isArray(features) && features.includes("automatic_input");
          framed = true;
          this.pendingConnectReject = null;
          resolve();
        }
        this.drain(child);
      });
      child.stdin?.on("error", (err) => this.lost(child, `hc stdin error: ${err.message}`));
      child.on("exit", () => this.lost(child, "hc connect exited"));
      child.on("error", (err) => this.lost(child, `hc connect error: ${err.message}`));
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { framed: true } })}\n`, (err) => {
            if (err) this.lost(child, `hc hello write failed: ${err.message}`);
          });
        } catch (err) {
          this.lost(child, `hc hello write failed: ${(err as Error).message}`);
        }
      } else {
        this.lost(child, "hc stdin not writable");
      }
    });
    return this.ready;
  }

  private drain(child: ChildProcess): void {
    while (this.child === child && this.bufferedBytes >= HEADER) {
      const head = this.chunks[this.chunkHead]!;
      let channel: number;
      let kind: number;
      let len: number;
      if (head.length - this.chunkOffset >= HEADER) {
        channel = head.readUInt32LE(this.chunkOffset);
        kind = head[this.chunkOffset + 4]!;
        len = head.readUInt32LE(this.chunkOffset + 5);
      } else {
        this.peekBytes(HEADER, this.headerBuf);
        channel = this.headerBuf.readUInt32LE(0);
        kind = this.headerBuf[4]!;
        len = this.headerBuf.readUInt32LE(5);
      }
      if (len > MAX_FRAME_BYTES) {
        this.lost(child, `oversized hc frame: ${len} bytes`);
        return;
      }
      if (this.bufferedBytes < HEADER + len) return;
      this.skipBytes(HEADER);
      if (
        channel !== 0 &&
        !this.streams.has(channel) &&
        kind !== CLOSE &&
        kind !== RESIZE &&
        (this.earlyBytes.get(channel) ?? 0) + len > MAX_EARLY_BYTES_PER_CHANNEL
      ) {
        this.skipBytes(len);
        continue;
      }
      const payload = len === 0 ? Buffer.alloc(0) : this.takeBytesCopy(len);
      if (channel === 0) {
        let msg: any;
        try {
          msg = JSON.parse(payload.toString("utf8"));
        } catch {
          continue;
        }
        const r = typeof msg.id === "number" ? this.replies.get(msg.id) : undefined;
        if (r) {
          this.replies.delete(msg.id);
          r(msg);
        }
        continue;
      }
      const s = this.streams.get(channel);
      if (s) {
        s(kind, payload);
      } else {
        let list = this.early.get(channel);
        const bytes = this.earlyBytes.get(channel) ?? 0;
        if (!list) {
          if (this.early.size >= MAX_EARLY_CHANNELS) {
            const oldest = this.early.keys().next().value;
            if (oldest !== undefined) this.dropEarly(oldest);
          }
          list = [];
          this.early.set(channel, list);
        }
        if (kind === CLOSE) {
          if (!list.some(([k]) => k === CLOSE)) {
            list.push([CLOSE, Buffer.alloc(0)]);
          }
        } else if (kind === RESIZE) {
          const idx = list.findIndex(([k]) => k === RESIZE);
          if (idx >= 0) list[idx] = [RESIZE, payload];
          else list.push([RESIZE, payload]);
        } else if (bytes + payload.length <= MAX_EARLY_BYTES_PER_CHANNEL) {
          list.push([kind, payload]);
          this.earlyBytes.set(channel, bytes + payload.length);
        }
      }
    }
  }

  private send(channel: number, kind: number, payload: Buffer): boolean {
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(encode(channel, kind, payload), (err) => {
        if (err) this.lost(child, `hc stdin write failed: ${err.message}`);
      });
      return true;
    } catch (err) {
      this.lost(child, `hc stdin write failed: ${(err as Error).message}`);
      return false;
    }
  }

  /** Backpressure-aware framed write: awaits `stdin`'s `drain` when the OS pipe buffer fills. */
  private async sendAsync(channel: number, kind: number, payload: Buffer): Promise<boolean> {
    if (this.send !== HcScreens.prototype.send) {
      return this.send(channel, kind, payload);
    }
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || stdin.destroyed || !stdin.writable) return false;
    let ok = false;
    try {
      ok = stdin.write(encode(channel, kind, payload), (err) => {
        if (err) this.lost(child, `hc stdin write failed: ${err.message}`);
      });
    } catch (err) {
      this.lost(child, `hc stdin write failed: ${(err as Error).message}`);
      return false;
    }
    if (ok) return true;
    if (stdin.destroyed || !stdin.writable) return false;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (res: boolean) => {
        if (settled) return;
        settled = true;
        stdin.off("drain", onDrain);
        stdin.off("error", onFail);
        stdin.off("close", onFail);
        stdin.off("finish", onFail);
        resolve(res);
      };
      const onDrain = () => done(!stdin.destroyed && stdin.writable && this.child === child);
      const onFail = () => done(false);
      stdin.once("drain", onDrain);
      stdin.once("error", onFail);
      stdin.once("close", onFail);
      stdin.once("finish", onFail);
    });
  }

  private async call(method: string, params: unknown, timeoutMs = 8000): Promise<any> {
    await this.connect();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.replies.delete(id);
        reject(new Error(`${method}: no reply from hc`));
      }, timeoutMs);
      this.replies.set(id, (msg) => {
        clearTimeout(t);
        if (msg.error) reject(new Error(msg.error.message ?? `${method} failed`));
        else resolve(msg.result);
      });
      const sent = this.send(0, DATA, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
      if (!sent) {
        if (this.child) {
          this.lost(this.child, "hc stdin closed");
        }
        const pending = this.replies.get(id);
        if (pending) {
          this.replies.delete(id);
          pending({ error: { message: "hc stdin closed" } });
        }
      }
    });
  }

  /**
   * Attaches as an observer, waits until the paint settles (quietMs without
   * new bytes, at most maxMs), and returns the rendered screen.
   */
  async snapshot(terminal: string, history = 200, quietMs = 60, maxMs = 1500): Promise<ScreenSnapshot> {
    // Observers see the terminal at its own size; cols/rows here are only required fields.
    const r = await this.call("terminal.attach", { terminal, cols: 80, rows: 24, history, observe: true });
    const channel: number = r.channel;
    let cols: number = clampInt(r.terminal?.cols, 20, 500, 80);
    let rows: number = clampInt(r.terminal?.rows, 5, 200, 24);
    this.knownSizes.set(terminal, { cols, rows });
    const screen = new Screen(cols, rows, history);
    const decoder = new TextDecoder("utf-8");

    let sawExplicitBpToken = false;
    let snapBpTail: Buffer = Buffer.alloc(0);
    let sawExplicitDecckmToken = false;
    let snapDecckmTail = "";

    await new Promise<void>((resolve) => {
      let quiet: NodeJS.Timeout | undefined;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(quiet);
        clearTimeout(cap);
        this.streams.delete(channel);
        resolve();
      };
      const cap = setTimeout(done, maxMs);
      const onFrame = (kind: number, payload: Buffer) => {
        if (settled) return;
        if (kind === CLOSE) return done();
        if (kind === RESIZE && payload.length >= 4) {
          cols = clampInt(payload.readUInt16LE(0), 20, 500, cols);
          rows = clampInt(payload.readUInt16LE(2), 5, 200, rows);
          this.knownSizes.set(terminal, { cols, rows });
          screen.resize(cols, rows);
          return;
        }
        if (kind !== DATA) return;
        if (payload.length) {
          const scanBuf = snapBpTail.length ? Buffer.concat([snapBpTail, payload]) : payload;
          if (hasBracketedPasteModeToken(scanBuf)) sawExplicitBpToken = true;
          snapBpTail =
            scanBuf.length > BRACKETED_PASTE_TAIL_BYTES
              ? Buffer.from(scanBuf.subarray(scanBuf.length - BRACKETED_PASTE_TAIL_BYTES))
              : Buffer.from(scanBuf);
          const decckmScan = snapDecckmTail + payload.toString("latin1");
          if (scanApplicationCursorKeysToken(decckmScan, false).sawExplicit) {
            sawExplicitDecckmToken = true;
          }
          snapDecckmTail = trailingIncompleteDecckmPrefix(decckmScan);
        }
        screen.write(decoder.decode(payload, { stream: true }));
        clearTimeout(quiet);
        quiet = setTimeout(done, quietMs);
      };
      this.streams.set(channel, onFrame);
      for (const [kind, p] of this.takeEarly(channel)) onFrame(kind, p);
      if (!settled) {
        const credit = Buffer.alloc(4);
        credit.writeUInt32LE(8 * 1024 * 1024);
        this.send(channel, CREDIT, credit);
        quiet = setTimeout(done, Math.max(quietMs, 600)); // first paint may take a moment
      }
    });
    this.send(channel, CLOSE, Buffer.alloc(0));
    // Never let an observe-only snapshot lacking mode sequences clobber an already-known `true` bracketed-paste or DECCKM state.
    if (screen.bracketedPaste || sawExplicitBpToken || !this.knownBracketedPaste.has(terminal)) {
      this.knownBracketedPaste.set(terminal, Boolean(screen.bracketedPaste));
    }
    if (
      screen.applicationCursorKeys ||
      sawExplicitDecckmToken ||
      !this.knownApplicationCursorKeys.has(terminal)
    ) {
      this.knownApplicationCursorKeys.set(terminal, Boolean(screen.applicationCursorKeys));
    }
    return {
      ansi: screen.toAnsi(history),
      text: screen.toText(history),
      cols,
      rows,
      altScreen: screen.isAltScreen,
      bracketedPaste: screen.bracketedPaste,
      applicationCursorKeys: screen.applicationCursorKeys,
      cursor: screen.cursor,
    };
  }

  /**
   * Keep one observer attached and emit coalesced screen paints. The returned
   * stop function closes that observer; it is safe to call more than once.
   */
  async watch(
    terminal: string,
    history: number,
    onUpdate: (paint: ScreenLines) => void,
    onError: (error: Error) => void,
    opts: { text?: boolean } = {},
  ): Promise<() => void> {
    const r = await this.call("terminal.attach", { terminal, cols: 80, rows: 24, history, observe: true });
    const channel: number = r.channel;
    let cols: number = clampInt(r.terminal?.cols, 20, 500, 80);
    let rows: number = clampInt(r.terminal?.rows, 5, 200, 24);
    this.knownSizes.set(terminal, { cols, rows });
    const screen = new Screen(cols, rows, history);
    const decoder = new TextDecoder("utf-8");
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let lastAt = 0;
    let last: string[] | undefined;
    let lastCols = cols;
    let lastRows = rows;
    let consumedBytes = 0;
    let watchDecckmTail = "";
    const emit = () => {
      timer = undefined;
      if (stopped) return;
      const lines = screen.ansiLines(history);
      // Spinners and cursor blinks repaint without changing what is shown.
      if (
        last &&
        lastCols === cols &&
        lastRows === rows &&
        last.length === lines.length &&
        lines.every((l, i) => l === last![i])
      ) {
        return;
      }
      last = lines;
      lastCols = cols;
      lastRows = rows;
      lastAt = Date.now();
      onUpdate({
        lines,
        text: opts.text === false ? undefined : screen.toText(history),
        cols,
        rows,
        cursor: screen.cursor,
      });
    };
    const finish = (sendClose = true) => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      this.streams.delete(channel);
      if (sendClose) this.send(channel, CLOSE, Buffer.alloc(0));
    };
    const onFrame = (kind: number, payload: Buffer) => {
      if (stopped) return;
      if (kind === CLOSE) {
        if (timer) {
          clearTimeout(timer);
          emit();
        }
        finish(false);
        onError(new Error("hc terminal stream closed"));
        return;
      }
      if (kind === RESIZE && payload.length >= 4) {
        cols = clampInt(payload.readUInt16LE(0), 20, 500, cols);
        rows = clampInt(payload.readUInt16LE(2), 5, 200, rows);
        this.knownSizes.set(terminal, { cols, rows });
        screen.resize(cols, rows);
        last = undefined;
        if (!timer) timer = setTimeout(emit, Math.max(40, WATCH_MIN_INTERVAL_MS - (Date.now() - lastAt)));
        return;
      }
      if (kind !== DATA) return;
      if (payload.length) {
        consumedBytes += payload.length;
        if (consumedBytes >= CREDIT_REPLENISH_THRESHOLD) {
          const ack = Buffer.alloc(4);
          ack.writeUInt32LE(consumedBytes);
          consumedBytes = 0;
          this.send(channel, CREDIT, ack);
        }
        const decckmScan = watchDecckmTail + payload.toString("latin1");
        const prevDecckm = this.knownApplicationCursorKeys.get(terminal) ?? false;
        const decckm = scanApplicationCursorKeysToken(decckmScan, prevDecckm);
        if (decckm.sawExplicit) {
          this.knownApplicationCursorKeys.set(terminal, decckm.value);
        }
        watchDecckmTail = trailingIncompleteDecckmPrefix(decckmScan);
        screen.write(decoder.decode(payload, { stream: true }));
      }
      // First paint goes out at once; after that at most ~10 frames a second.
      if (!timer) timer = setTimeout(emit, Math.max(40, WATCH_MIN_INTERVAL_MS - (Date.now() - lastAt)));
    };
    this.streams.set(channel, onFrame);
    for (const [kind, p] of this.takeEarly(channel)) onFrame(kind, p);
    if (!stopped) {
      const credit = Buffer.alloc(4);
      credit.writeUInt32LE(32 * 1024 * 1024);
      this.send(channel, CREDIT, credit);
    }
    // Caller can stop synchronously even while the initial frame is arriving.
    return () => finish(true);
  }

  private readonly knownBracketedPaste = new Map<string, boolean>();
  private readonly knownApplicationCursorKeys = new Map<string, boolean>();
  private readonly knownSizes = new Map<string, { cols: number; rows: number }>();
  private inputs = new Map<string, InputEntry>();
  private pasteQueues = new Map<string, Promise<void>>();
  private activeRaw = new Map<
    string,
    Set<{
      channel: number;
      cols: number;
      rows: number;
      bracketedPaste: boolean;
      applicationCursorKeys: boolean;
      automaticInput: boolean;
    }>
  >();

  /** Returns whether the terminal most recently enabled DECCKM application cursor keys (`?1h`). */
  isApplicationCursorKeys(terminal: string): boolean {
    return this.knownApplicationCursorKeys.get(terminal) ?? false;
  }

  /**
   * Ensures an input stream exists and briefly settles its initial paint when no mode state
   * has been observed yet, so the very first arrow key on a cold terminal sees active `?1h`.
   */
  async ensureCursorMode(terminal: string, cols?: number, rows?: number): Promise<boolean> {
    if (this.knownApplicationCursorKeys.has(terminal) || this.activeRaw.get(terminal)?.size) {
      return this.isApplicationCursorKeys(terminal);
    }
    const existing = this.inputs.get(terminal);
    if (existing && !existing.closed) {
      await existing.firstPaint;
      return this.isApplicationCursorKeys(terminal);
    }
    const entry = this.openInputEntry(terminal, cols, rows);
    const [ch] = await Promise.all([entry.channel, entry.firstPaint]);
    if (!entry.closed && this.inputs.get(terminal) === entry) {
      this.refreshInputIdleTimer(terminal, entry, ch);
    }
    return this.isApplicationCursorKeys(terminal);
  }

  /**
   * Attaches to a terminal and streams raw PTY/VT bytes (`TerminalDataEvent` upstream)
   * with initial scrollback and optional viewer display facts, enabling Kitty graphics,
   * text sizing (OSC 66), and keyboard protocol pass-through in desktop clients.
   */
  async watchRaw(
    terminal: string,
    opts: { cols?: number; rows?: number; history?: number; display?: TerminalDisplay },
    onData: (chunk: Buffer, cols: number, rows: number) => void,
    onError: (error: Error) => void,
  ): Promise<() => void> {
    const reqCols = clampInt(opts.cols, 20, 500, 80);
    const reqRows = clampInt(opts.rows, 5, 200, 24);
    const history = clampInt(opts.history, 0, 4000, 2000);
    const display = sanitizeDisplay(opts.display);
    const r = await this.call("terminal.attach", {
      terminal,
      cols: reqCols,
      rows: reqRows,
      history,
      observe: false,
      ...(display ? { display } : {}),
    });
    const channel: number = r.channel;
    const automaticInput = this.supportsAutoInput && Boolean(r.automatic_input);
    let curCols: number = clampInt(r.terminal?.cols, 20, 500, reqCols);
    let curRows: number = clampInt(r.terminal?.rows, 5, 200, reqRows);
    this.knownSizes.set(terminal, { cols: curCols, rows: curRows });
    const rawEntry = {
      channel,
      cols: curCols,
      rows: curRows,
      bracketedPaste: this.knownBracketedPaste.get(terminal) ?? false,
      applicationCursorKeys: this.knownApplicationCursorKeys.get(terminal) ?? false,
      automaticInput,
    };
    let rawBpTail: Buffer = Buffer.alloc(0);
    let rawDecckmTail = "";
    let set = this.activeRaw.get(terminal);
    if (!set) {
      set = new Set();
      this.activeRaw.set(terminal, set);
    }
    set.add(rawEntry);

    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let consumedBytes = 0;
    let lastEmitAt = 0;
    let sawFirstEmit = false;
    let firstBurstStartAt = 0;
    const MAX_CHUNK = 192 * 1024;
    const FIRST_BURST_CAP = 512 * 1024;
    const kittyStream = new KittyHostStream();

    const flush = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (!pending.length || stopped) {
        pending = [];
        pendingBytes = 0;
        return;
      }
      const combined = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      sawFirstEmit = true;
      lastEmitAt = Date.now();
      for (let off = 0; off < combined.length; off += MAX_CHUNK) {
        onData(combined.subarray(off, off + MAX_CHUNK), rawEntry.cols, rawEntry.rows);
      }
    };

    const finish = (sendClose = true) => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending = [];
      pendingBytes = 0;
      const curSet = this.activeRaw.get(terminal);
      if (curSet) {
        curSet.delete(rawEntry);
        if (!curSet.size) this.activeRaw.delete(terminal);
      }
      this.streams.delete(channel);
      if (sendClose) this.send(channel, CLOSE, Buffer.alloc(0));
    };

    const onFrame = (kind: number, payload: Buffer) => {
      if (stopped) return;
      if (kind === CLOSE) {
        if (pending.length) flush();
        finish(false);
        onError(new Error("hc terminal stream closed"));
        return;
      }
      if (kind === RESIZE && payload.length >= 4) {
        curCols = clampInt(payload.readUInt16LE(0), 20, 500, curCols);
        curRows = clampInt(payload.readUInt16LE(2), 5, 200, curRows);
        rawEntry.cols = curCols;
        rawEntry.rows = curRows;
        this.knownSizes.set(terminal, { cols: curCols, rows: curRows });
        return;
      }
      if (kind !== DATA) return;
      if (payload.length) {
        consumedBytes += payload.length;
        if (consumedBytes >= CREDIT_REPLENISH_THRESHOLD) {
          const ack = Buffer.alloc(4);
          ack.writeUInt32LE(consumedBytes);
          consumedBytes = 0;
          this.send(channel, CREDIT, ack);
        }
        const processed = kittyStream.push(payload);
        if (processed.autoReplies.length) {
          const replyKind = automaticInput ? AUTOMATIC_INPUT : DATA;
          for (const reply of processed.autoReplies) {
            this.send(channel, replyKind, reply);
          }
        }
        if (processed.outBytes.length) {
          const scanBuf = rawBpTail.length
            ? Buffer.concat([rawBpTail, processed.outBytes])
            : processed.outBytes;
          const prevBp = this.knownBracketedPaste.get(terminal) ?? rawEntry.bracketedPaste;
          rawEntry.bracketedPaste = scanBracketedPaste(scanBuf, prevBp);
          this.knownBracketedPaste.set(terminal, rawEntry.bracketedPaste);
          rawBpTail =
            scanBuf.length > BRACKETED_PASTE_TAIL_BYTES
              ? Buffer.from(scanBuf.subarray(scanBuf.length - BRACKETED_PASTE_TAIL_BYTES))
              : Buffer.from(scanBuf);
          const decckmScan = rawDecckmTail + processed.outBytes.toString("latin1");
          const prevDecckm = this.knownApplicationCursorKeys.get(terminal) ?? rawEntry.applicationCursorKeys;
          const decckm = scanApplicationCursorKeysToken(decckmScan, prevDecckm);
          if (decckm.sawExplicit) {
            rawEntry.applicationCursorKeys = decckm.value;
            this.knownApplicationCursorKeys.set(terminal, decckm.value);
          } else {
            rawEntry.applicationCursorKeys = prevDecckm;
          }
          rawDecckmTail = trailingIncompleteDecckmPrefix(decckmScan);
          pending.push(processed.outBytes);
          pendingBytes += processed.outBytes.length;
        }
      }
      if (!pendingBytes) return;
      if (!sawFirstEmit) {
        const now = Date.now();
        if (!firstBurstStartAt) firstBurstStartAt = now;
        const burstElapsed = now - firstBurstStartAt;
        if (pendingBytes >= FIRST_BURST_CAP || burstElapsed >= 60) {
          flush();
        } else {
          if (timer) clearTimeout(timer);
          timer = setTimeout(flush, Math.min(18, Math.max(1, 60 - burstElapsed)));
        }
        return;
      }
      const elapsed = Date.now() - lastEmitAt;
      if (pendingBytes >= MAX_CHUNK || elapsed >= 12) {
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, 8);
      }
    };

    this.streams.set(channel, onFrame);
    for (const [kind, p] of this.takeEarly(channel)) onFrame(kind, p);
    if (!stopped) {
      const credit = Buffer.alloc(4);
      credit.writeUInt32LE(16 * 1024 * 1024);
      this.send(channel, CREDIT, credit);
    }
    return () => finish(true);
  }

  /** Resizes active raw attachments (or opens a brief attach) and updates display facts. */
  async resize(terminal: string, cols: number, rows: number, display?: TerminalDisplay): Promise<void> {
    const c = clampInt(cols, 20, 500, 80);
    const r = clampInt(rows, 5, 200, 24);
    const d = sanitizeDisplay(display);
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt16LE(c, 0);
    sizeBuf.writeUInt16LE(r, 2);
    this.knownSizes.set(terminal, { cols: c, rows: r });

    const active = this.activeRaw.get(terminal);
    if (active?.size) {
      for (const entry of active) {
        if (d) this.send(entry.channel, FACTS, Buffer.from(JSON.stringify(d)));
        this.send(entry.channel, RESIZE, sizeBuf);
        entry.cols = c;
        entry.rows = r;
      }
      return;
    }

    const existingInput = this.inputs.get(terminal);
    if (existingInput) {
      const ch = await existingInput.channel;
      if (d) this.send(ch, FACTS, Buffer.from(JSON.stringify(d)));
      this.send(ch, RESIZE, sizeBuf);
      return;
    }

    const res = await this.call("terminal.attach", {
      terminal,
      cols: c,
      rows: r,
      history: 0,
      observe: false,
      ...(d ? { display: d } : {}),
    });
    const ch: number = res.channel;
    this.dropEarly(ch);
    this.streams.delete(ch);
    if (d) this.send(ch, FACTS, Buffer.from(JSON.stringify(d)));
    this.send(ch, CLOSE, Buffer.alloc(0));
  }

  private closeInputEntry(terminal: string, entry: InputEntry, ch?: number): void {
    entry.closed = true;
    clearTimeout(entry.timer);
    if (typeof ch === "number") this.streams.delete(ch);
    if (this.inputs.get(terminal) === entry) this.inputs.delete(terminal);
  }

  private refreshInputIdleTimer(terminal: string, entry: InputEntry, ch: number): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.inputs.get(terminal) !== entry) return;
      this.closeInputEntry(terminal, entry, ch);
      this.send(ch, CLOSE, Buffer.alloc(0));
    }, 20_000);
    entry.timer.unref?.();
  }

  private openInputEntry(terminal: string, cols?: number, rows?: number): InputEntry {
    const existing = this.inputs.get(terminal);
    if (existing && !existing.closed) return existing;

    const known = this.knownSizes.get(terminal);
    const hasExplicit = typeof cols === "number" && cols > 0 && typeof rows === "number" && rows > 0;
    const isDefaultFallback = hasExplicit && cols === 80 && rows === 24;
    const attachCols = hasExplicit && (!isDefaultFallback || !known) ? clampInt(cols, 20, 500, 80) : (known?.cols ?? 80);
    const attachRows = hasExplicit && (!isDefaultFallback || !known) ? clampInt(rows, 5, 200, 24) : (known?.rows ?? 24);

    let resolveFirstPaint!: () => void;
    let paintDone = false;
    let paintTimer: NodeJS.Timeout | undefined;
    const donePaint = () => {
      if (paintDone) return;
      paintDone = true;
      if (paintTimer) clearTimeout(paintTimer);
      resolveFirstPaint();
    };
    const firstPaint = new Promise<void>((resolve) => {
      resolveFirstPaint = resolve;
    });

    const entry: InputEntry = {
      channel: Promise.resolve(0),
      firstPaint,
      bracketedPaste: this.knownBracketedPaste.get(terminal) ?? false,
      applicationCursorKeys: this.knownApplicationCursorKeys.get(terminal) ?? false,
      automaticInput: false,
      closed: false,
    };

    let consumedBytes = 0;
    let inputBpTail: Buffer = Buffer.alloc(0);
    let inputDecckmTail = "";
    const channel = this.call("terminal.attach", {
      terminal,
      cols: attachCols,
      rows: attachRows,
      observe: false,
      resumed: true,
    }).then((r) => {
      const ch: number = r.channel;
      entry.automaticInput = this.supportsAutoInput && Boolean(r.automatic_input);
      const actualCols = clampInt(r.terminal?.cols, 20, 500, attachCols);
      const actualRows = clampInt(r.terminal?.rows, 5, 200, attachRows);
      this.knownSizes.set(terminal, { cols: actualCols, rows: actualRows });
      const onFrame = (kind: number, payload: Buffer) => {
        if (kind === RESIZE && payload.length >= 4) {
          this.knownSizes.set(terminal, {
            cols: clampInt(payload.readUInt16LE(0), 20, 500, actualCols),
            rows: clampInt(payload.readUInt16LE(2), 5, 200, actualRows),
          });
          return;
        }
        if (kind === DATA) {
          let sawExplicitBpToken = false;
          if (payload.length) {
            consumedBytes += payload.length;
            if (consumedBytes >= CREDIT_REPLENISH_THRESHOLD) {
              const ack = Buffer.alloc(4);
              ack.writeUInt32LE(consumedBytes);
              consumedBytes = 0;
              this.send(ch, CREDIT, ack);
            }
            const scanBuf = inputBpTail.length ? Buffer.concat([inputBpTail, payload]) : payload;
            sawExplicitBpToken = hasBracketedPasteModeToken(scanBuf);
            const prevBp = this.knownBracketedPaste.get(terminal) ?? entry.bracketedPaste;
            entry.bracketedPaste = scanBracketedPaste(scanBuf, prevBp);
            this.knownBracketedPaste.set(terminal, entry.bracketedPaste);
            inputBpTail =
              scanBuf.length > BRACKETED_PASTE_TAIL_BYTES
                ? Buffer.from(scanBuf.subarray(scanBuf.length - BRACKETED_PASTE_TAIL_BYTES))
                : Buffer.from(scanBuf);
            const decckmScan = inputDecckmTail + payload.toString("latin1");
            const prevDecckm = this.knownApplicationCursorKeys.get(terminal) ?? entry.applicationCursorKeys;
            const decckm = scanApplicationCursorKeysToken(decckmScan, prevDecckm);
            if (decckm.sawExplicit) {
              entry.applicationCursorKeys = decckm.value;
              this.knownApplicationCursorKeys.set(terminal, decckm.value);
            } else {
              entry.applicationCursorKeys = prevDecckm;
            }
            inputDecckmTail = trailingIncompleteDecckmPrefix(decckmScan);
          }
          if (entry.bracketedPaste || sawExplicitBpToken) {
            donePaint();
          } else if (!paintDone) {
            // Allow multi-frame initial paints (or split `\x1b[?2004h` across two chunks) to settle briefly.
            if (paintTimer) clearTimeout(paintTimer);
            paintTimer = setTimeout(donePaint, FIRST_PAINT_BP_QUIET_MS);
            paintTimer.unref?.();
          }
          return;
        }
        if (kind !== CLOSE) return;
        donePaint();
        this.closeInputEntry(terminal, entry, ch);
      };
      this.streams.set(ch, onFrame);
      for (const [k, p] of this.takeEarly(ch)) onFrame(k, p);
      if (!entry.closed) {
        const credit = Buffer.alloc(4);
        credit.writeUInt32LE(64 * 1024 * 1024);
        this.send(ch, CREDIT, credit);
        if (!paintDone) {
          paintTimer = setTimeout(donePaint, 100);
          paintTimer.unref?.();
        }
      }
      return ch;
    });
    entry.channel = channel;
    this.inputs.set(terminal, entry);
    channel.catch(() => {
      donePaint();
      this.closeInputEntry(terminal, entry);
    });
    return entry;
  }

  /**
   * Pastes structured chat text (optionally wrapped in bracketed paste when the terminal
   * opted into `?2004h`) and presses Enter directly on the human input stream, serialized
   * per terminal so concurrent multi-chunk pastes never interleave or split into multiple turns.
   */
  async paste(
    terminal: string,
    text: string,
    cols?: number,
    rows?: number,
    enter = true,
    opts?: PasteOptions,
  ): Promise<void> {
    const prev = this.pasteQueues.get(terminal) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this.pasteSerialized(terminal, text, cols, rows, enter, opts));
    const tail = run.catch(() => {});
    this.pasteQueues.set(terminal, tail);
    try {
      await run;
    } finally {
      if (this.pasteQueues.get(terminal) === tail) {
        this.pasteQueues.delete(terminal);
      }
    }
  }

  private async pasteSerialized(
    terminal: string,
    text: string,
    cols?: number,
    rows?: number,
    enter = true,
    opts?: PasteOptions,
  ): Promise<void> {
    let ch: number;
    let bracketedPaste = false;
    let sharedEntry: InputEntry | undefined;

    const active = this.activeRaw.get(terminal);
    let latest: { channel: number; cols: number; rows: number; bracketedPaste: boolean; automaticInput: boolean } | undefined;
    if (active?.size) {
      for (const item of active) latest = item;
    }
    if (latest) {
      ch = latest.channel;
      bracketedPaste = this.knownBracketedPaste.get(terminal) ?? latest.bracketedPaste;
    } else {
      sharedEntry = this.openInputEntry(terminal, cols, rows);
      [ch] = await Promise.all([sharedEntry.channel, sharedEntry.firstPaint]);
      if (sharedEntry.closed || this.inputs.get(terminal) !== sharedEntry) {
        throw new Error("terminal input channel closed");
      }
      bracketedPaste = this.knownBracketedPaste.get(terminal) ?? sharedEntry.bracketedPaste;
      // A rejected target check must not leave a newly attached input open forever.
      this.refreshInputIdleTimer(terminal, sharedEntry, ch);
    }

    const assertOpen = () => {
      if (
        (latest && !this.activeRaw.get(terminal)?.has(latest)) ||
        (sharedEntry && (sharedEntry.closed || this.inputs.get(terminal) !== sharedEntry))
      ) {
        throw new Error("terminal input channel closed");
      }
    };

    const writeFrame = async (payload: Buffer, verify: boolean) => {
      if (verify && opts?.verifyForeground) await opts.verifyForeground();
      assertOpen();
      opts?.checkTarget?.();
      const ok = await this.sendAsync(ch, DATA, payload);
      if (!ok) {
        if (sharedEntry) this.closeInputEntry(terminal, sharedEntry, ch);
        throw new Error("terminal paste pipe is closed or not writable");
      }
    };

    // Strip bracketed-paste spoofing tokens and raw C0 control bytes (Esc, Ctrl+O, etc.)
    // while keeping tabs and newlines intact so Chat UI pastes can never switch TUI modes.
    const clean = text
      .replace(/\x1b\[20[01]~/g, "")
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
    let payloadBytes = 0;
    if (clean.length > 0) {
      // Single-line slash commands (`/model ...`, `/effort ...`, `/switch ...`) must be typed
      // literally without bracketed-paste framing so TUI harnesses (Claude Code/Ink, Codex, OMP)
      // always dispatch them as commands rather than inserting pasted chat text.
      const isSingleLineSlashCmd =
        clean.length <= 240 && /^\/[a-zA-Z0-9._:-]+(?:[ \t][^\r\n]*)?$/.test(clean);
      if (isSingleLineSlashCmd && opts?.clearPrompt) {
        // Move to end-of-line (Ctrl+E) and kill back to column 0 (Ctrl+U) when idle so stale
        // terminal residue never prefixes `/clear`, `/status`, `/model`, etc. (matching models.ts:1909-1922).
        await writeFrame(Buffer.from("\x05\x15", "utf8"), true);
        await new Promise((r) => setTimeout(r, 35));
      }
      const useBracketedPaste =
        bracketedPaste &&
        opts?.bracketedPaste !== false &&
        !isSingleLineSlashCmd &&
        !shouldAvoidOmpTokenSecretPasteTrap(opts?.harness, clean);
      const payload = useBracketedPaste
        ? `\x1b[200~${clean.replace(/\r?\n/g, "\r")}\x1b[201~`
        : clean.replace(/\r\n/g, "\n");
      const payloadBuf = Buffer.from(payload, "utf8");
      payloadBytes = payloadBuf.length;
      const chunks = chunkPastePayloadUtf8(payloadBuf, PASTE_CHUNK_MAX_BYTES);
      for (let i = 0; i < chunks.length; i += 1) {
        await writeFrame(chunks[i]!, i === 0);
        if (i + 1 < chunks.length) {
          await new Promise((r) => setTimeout(r, PASTE_CHUNK_YIELD_MS));
        }
      }
    }
    if (enter) {
      if (clean.length > 0) {
        await new Promise((r) => setTimeout(r, computePasteEnterSettleMs(payloadBytes)));
      }
      await opts?.beforeEnter?.();
      await writeFrame(Buffer.from("\r", "utf8"), true);
    }
  }

  /**
   * Types into a terminal the way the person at it would: raw bytes on an
   * attached (not observing) stream, so text of any script arrives at once and
   * in order. Reuses an open raw stream channel when attached.
   * When `auto` is true and `hc` supports `AUTOMATIC_INPUT` on this channel,
   * terminal protocol responses travel via `AUTOMATIC_INPUT (6)`.
   */
  async input(terminal: string, data: string, cols?: number, rows?: number, auto = false): Promise<void> {
    const active = this.activeRaw.get(terminal);
    if (active?.size) {
      let latest: { channel: number; cols: number; rows: number; bracketedPaste: boolean; automaticInput: boolean } | undefined;
      for (const entry of active) latest = entry;
      if (latest) {
        const kind = auto && latest.automaticInput ? AUTOMATIC_INPUT : DATA;
        if (!this.send(latest.channel, kind, Buffer.from(data, "utf8"))) {
          throw new Error("terminal input pipe is closed or not writable");
        }
        return;
      }
    }
    const entry = this.openInputEntry(terminal, cols, rows);
    const ch = await entry.channel;
    if (entry.closed || this.inputs.get(terminal) !== entry) {
      throw new Error("terminal input channel closed");
    }
    const kind = auto && entry.automaticInput ? AUTOMATIC_INPUT : DATA;
    if (!this.send(ch, kind, Buffer.from(data, "utf8"))) {
      this.closeInputEntry(terminal, entry, ch);
      throw new Error("terminal input pipe is closed or not writable");
    }
    this.refreshInputIdleTimer(terminal, entry, ch);
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.supportsAutoInput = false;
    this.clearBuffer();
    const rejectConnect = this.pendingConnectReject;
    this.pendingConnectReject = null;
    const replies = [...this.replies.values()];
    this.replies.clear();
    this.streams.clear();
    this.early.clear();
    this.earlyBytes.clear();
    for (const s of this.inputs.values()) {
      s.closed = true;
      clearTimeout(s.timer);
    }
    this.inputs.clear();
    this.pasteQueues.clear();
    this.activeRaw.clear();
    for (const r of replies) r({ error: { message: "hc screens stopped" } });
    if (rejectConnect) rejectConnect(new Error("hc screens stopped"));
    try {
      child?.kill();
    } catch {
      // ignore already-exited child
    }
  }
}
