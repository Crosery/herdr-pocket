import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { sniffJpegDimensions } from "../jpeg.ts";
import type { CaptureWindowResult } from "./captureContract.ts";

export type X11Spawn = (
  cmd: "ffmpeg" | "xdotool",
  args: string[],
  env: NodeJS.ProcessEnv,
) => ChildProcessWithoutNullStreams;
export const spawnX11: X11Spawn = (cmd, args, env) => spawn(cmd, args, { env, stdio: "pipe" });

// Allow more than two missed polls at the slowest (1 fps) supported stream.
const IDLE_MS = 3_000;
const FRAME_TIMEOUT_MS = 2_500; // Leave time for a one-shot fallback within the existing capture RPC.
const RETRY_MS = 2_000; // Match the Portal watcher's capture-error retry cadence.
const MAX_STREAMS = 4; // Bound encoders independently of the number of viewers and quality changes.
const MAX_FPS = 60; // Limit per-worker CPU for software MJPEG encoding.
const MAX_FRAME = 12 * 1024 * 1024; // Same bound as the one-shot capture path.
const MAX_HEADER = 1024; // FFmpeg emits a small boundary and two ASCII fields.

/** A worker is scoped to one display generation. Errors, EOF and explicit shutdown settle exactly once. */
export function watchChild(child: ChildProcessWithoutNullStreams, close: () => void) {
  child.on("error", close);
  child.once("exit", close);
  child.once("close", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  child.stdout.once("end", close);
  child.stderr.on("error", close);
  child.stderr.resume();
}

/** FFmpeg's mpjpeg muxer declares every payload length. Never search entropy or
 * metadata for markers or concatenate a growing frame on each pipe read. */
class MjpegReader {
  private header = Buffer.alloc(MAX_HEADER);
  private body?: Buffer;
  private offset = 0;

  push(chunk: Buffer, emit: (bytes: Buffer, width: number, height: number) => void): boolean {
    let i = 0;
    while (i < chunk.length) {
      if (!this.body) {
        this.header[this.offset++] = chunk[i++]!;
        if (this.offset >= MAX_HEADER) return false;
        if (this.offset < 4 || this.header.readUInt32BE(this.offset - 4) !== 0x0d0a0d0a) continue;
        const header = this.header.toString("latin1", 0, this.offset);
        const length = Number(/\r\nContent-Length:\s*(\d+)\r\n/i.exec(header)?.[1]);
        if (!Number.isSafeInteger(length) || length < 4 || length > MAX_FRAME) return false;
        this.body = Buffer.allocUnsafe(length);
        this.offset = 0;
      } else {
        const n = Math.min(chunk.length - i, this.body.length - this.offset);
        chunk.copy(this.body, this.offset, i, i + n);
        i += n;
        this.offset += n;
        if (this.offset < this.body.length) continue;
        const bytes = this.body;
        this.body = undefined;
        this.offset = 0;
        if (bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
        const [width, height] = sniffJpegDimensions(bytes);
        if (!width || !height) return false;
        emit(bytes, width, height);
      }
    }
    return true;
  }
}

interface Frame {
  bytes: Buffer;
  width: number;
  height: number;
  seq: string;
}
interface Stream {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  frame?: Frame;
  idle: NodeJS.Timeout;
  stop: (failed?: boolean) => void;
}
interface CaptureOptions {
  maxWidth: number;
  quality: number;
  fps: number;
  showCursor: boolean;
  sinceNativeSeq?: string;
}
let sequence = 0;

/** Only the latest complete frame is retained. Slow viewers share the producer,
 * but independently indicate which native sequence they have already consumed. */
export class X11Capture {
  private streams = new Map<string, Stream>();
  private retryAt = 0;
  private disposed = false;
  private spawn: X11Spawn;

  constructor(start: X11Spawn) {
    this.spawn = start;
  }

  dispose() {
    this.disposed = true;
    for (const stream of this.streams.values()) stream.stop();
  }

  private start(key: string, args: string[], env: NodeJS.ProcessEnv): Stream | undefined {
    if (performance.now() < this.retryAt) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawn("ffmpeg", args, env);
    } catch {
      this.retryAt = performance.now() + RETRY_MS;
      return;
    }
    const parser = new MjpegReader();
    let settle!: () => void;
    const stop = (failed = false) => {
      if (this.streams.get(key) !== stream) return;
      this.streams.delete(key);
      clearTimeout(stream.idle);
      clearTimeout(deadline);
      if (failed && !stream.frame) this.retryAt = performance.now() + RETRY_MS;
      stream.frame = undefined;
      settle();
      child.kill("SIGKILL");
    };
    const deadline = setTimeout(() => stop(true), FRAME_TIMEOUT_MS).unref();
    const stream: Stream = {
      child,
      stop,
      ready: new Promise<void>((resolve) => {
        settle = resolve;
      }),
      idle: setTimeout(stop, IDLE_MS).unref(),
    };
    this.streams.set(key, stream);
    watchChild(child, () => stop(true));
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.streams.get(key) !== stream) return;
      if (
        !parser.push(chunk, (bytes, width, height) => {
          stream.frame = { bytes, width, height, seq: `x11-${++sequence}` };
          deadline.refresh();
          settle();
        })
      )
        stop(true);
    });
    return stream;
  }

  // undefined asks the caller for a one-shot fallback. null means cancelled or
  // at capacity: forking another capture process would defeat that limit.
  async read(
    env: NodeJS.ProcessEnv,
    windowId: string,
    opts: CaptureOptions,
    geometry?: { width: number; height: number },
  ): Promise<CaptureWindowResult | null | undefined> {
    if (this.disposed) return null;
    const fps = Math.min(opts.fps, MAX_FPS);
    const key = JSON.stringify([
      env.DISPLAY,
      env.XAUTHORITY,
      windowId,
      geometry?.width,
      geometry?.height,
      opts.maxWidth,
      opts.quality,
      opts.showCursor,
      fps,
    ]);
    let stream = this.streams.get(key);
    if (!stream) {
      if (this.streams.size >= MAX_STREAMS) {
        const oldest = this.streams.values().next().value;
        if (!oldest?.frame) return null;
        oldest.stop();
      }
      // Map the viewer's 40..92 quality range to MJPEG's inverse quantizer scale (2..15).
      const q = Math.round(2 + (92 - opts.quality) / 4);
      stream = this.start(
        key,
        [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "error",
          "-probesize",
          "32",
          "-analyzeduration",
          "0",
          "-f",
          "x11grab",
          "-framerate",
          String(fps),
          "-draw_mouse",
          opts.showCursor ? "1" : "0",
          ...(windowId === "screen:0" ? [] : ["-window_id", windowId]),
          "-i",
          env.DISPLAY!,
          "-vf",
          `scale=min(iw\\,${opts.maxWidth}):-2`,
          "-vcodec",
          "mjpeg",
          "-q:v",
          String(q),
          "-threads",
          "1",
          "-flush_packets",
          "1",
          "-f",
          "mpjpeg",
          "pipe:1",
        ],
        env,
      );
      if (!stream) return;
    } else {
      // Insertion order is the LRU list. Retire inactive quality variants first.
      this.streams.delete(key);
      this.streams.set(key, stream);
    }
    stream.idle.refresh();
    if (!stream.frame) await stream.ready;
    if (this.disposed) return null;
    if (!stream.frame) return;
    const { bytes, width, height, seq } = stream.frame;
    return {
      width,
      height,
      nativeSeq: seq,
      mime: "image/jpeg",
      data: "",
      ...(seq === opts.sinceNativeSeq ? { unchanged: true } : { rawBytes: bytes }),
    };
  }
}
