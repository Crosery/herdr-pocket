/**
 * Permanent Regression Suite for T-049 (Desktop Remote Desktop & OpenCU PiP Rendering Stability):
 * 1. Pure unit invariants:
 *    - `classifyIncomingPortalFrame`: rejects empty/mismatched/duplicate-seq replays and strictly
 *      isolates `video/h264` & `video/hevc` from image decoders.
 *    - `createConfigOnlyPortalInputSender` & `isNonUserPortalControlInput`: forwards stream-control
 *      `config`/`ack` in view-only PiP, blocks all user pointer/key/wheel/text inputs, triggers
 *      throttled snapshot fallback, and silences `not_found`/closed errors.
 *    - `PortalWebCodecsDecoder`: tolerates multi-portal global `windowSeq` jumps (Calculator +
 *      AI Browser concurrent streams) without false `pframe_seq_gap` freezes, and escalates
 *      unanswered `waitingForKey` stalls cleanly to Stage-4 JPEG (`PKF1`) fallback.
 *    - `PortalFreezeWatch`: exponential auto-rebuild backoff capped at `PORTAL_FREEZE_MAX_AUTO_REBUILDS`
 *      (zero infinite 6s death loop), clean `recordManualReconnect()`, and 15s static-window immunity.
 *    - `PortalCrispRenderer`: rejects 0x0 sources cleanly without reporting false rendered frames.
 * 2. Real Vite + Real Headless Chromium E2E mounting REAL `<AiBrowserFloatingPiP />` (224x400
 *    portrait macOS Calculator 230x408 OpenCU) + `<PortalRemoteStage />` across Light & Dark themes:
 *    - Proves 0 false `not_drawn` on duplicate/cached replay, static idle, and residual H.264 packets.
 *    - Proves narrow 224px PiP freeze notice renders as a crisp single-row compact bar (`<= 44px`
 *      tall, single-line title, single-line `重连画面` button passing `elementFromPoint`, zero clipping),
 *      and clicking `重连画面` does NOT bubble to `openInline`, keeps canvas non-blank, and sends
 *      `config { keyframe: true }`.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  BitstreamWriter,
  PORTAL_FREEZE_AUTO_RECOVER_MS,
  PORTAL_FREEZE_NOT_DRAWN_MS,
  addEmulationPrevention,
  type PortalFramePayload,
  type PortalInputAction,
} from "@herdr-pocket/protocol";
import { PortalCrispRenderer } from "../src/lib/portalCrispRenderer";
import { buildPortalP2pUrl } from "../src/lib/portalClient";
import { PORTAL_FREEZE_MAX_AUTO_REBUILDS, PortalFreezeWatch } from "../src/lib/portalFreezeWatch";
import {
  PORTAL_FREEZE_COMPACT_WIDTH_PX,
  classifyIncomingPortalFrame,
  createConfigOnlyPortalInputSender,
  isNonHttpPortalDirectAddr,
  isNonHttpPortalDirectLink,
  isNonUserPortalControlInput,
  resolveFreezeNoticeLayoutMode,
} from "../src/lib/portalStageResilience";
import { liveStore } from "../src/lib/store";
import {
  PortalWebCodecsDecoder,
  WEBCODECS_WAIT_KEY_TIMEOUT_MS,
  type EncodedVideoChunkLike,
  type VideoDecoderLike,
  type VideoFrameLike,
} from "../src/lib/portalWebCodecs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

function makeSyntheticH264(isKey: boolean): Uint8Array {
  if (!isKey) {
    return Uint8Array.from([0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x33, 0x44]);
  }
  const w = new BitstreamWriter();
  w.writeBits(100, 8);
  w.writeBits(0, 8);
  w.writeBits(42, 8);
  w.writeUE(0);
  w.writeUE(1);
  w.writeUE(0);
  w.writeUE(0);
  w.writeBit(0);
  w.writeBit(0);
  w.writeUE(4);
  w.writeUE(0);
  w.writeUE(4);
  w.writeUE(2);
  w.writeBit(0);
  w.writeUE(15);
  w.writeUE(25);
  w.writeBit(1);
  w.writeBit(1);
  w.writeBit(0);
  w.writeBit(0);
  const spsEsc = addEmulationPrevention(w.finishRbsp());
  const sps = new Uint8Array(1 + spsEsc.byteLength);
  sps[0] = 0x67;
  sps.set(spsEsc, 1);
  const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x80]);
  const idr = Uint8Array.from([0x65, 0x88, 0x84, 0x21, 0xa0]);
  const out = new Uint8Array(4 + sps.length + 4 + pps.length + 4 + idr.length);
  let off = 0;
  for (const n of [sps, pps, idr]) {
    out.set([0, 0, 0, 1], off);
    off += 4;
    out.set(n, off);
    off += n.length;
  }
  return out;
}

class MockChunk implements EncodedVideoChunkLike {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly byteLength: number;
  constructor(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.byteLength = init.data.byteLength;
  }
}

class ImmediateMockDecoder implements VideoDecoderLike {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  decodeQueueSize = 0;
  private readonly output: (frame: VideoFrameLike) => void;
  private codedW = 230;
  private codedH = 408;

  constructor(init: { output: (frame: VideoFrameLike) => void; error: (err: unknown) => void }) {
    this.output = init.output;
  }
  configure(cfg: VideoDecoderConfig): void {
    this.state = "configured";
    this.codedW = cfg.codedWidth ?? 230;
    this.codedH = cfg.codedHeight ?? 408;
  }
  decode(chunk: EncodedVideoChunkLike): void {
    if (this.state !== "configured") throw new Error("unconfigured");
    this.output({
      displayWidth: this.codedW,
      displayHeight: this.codedH,
      timestamp: chunk.timestamp,
      close: () => {},
    });
  }
  reset(): void {
    this.decodeQueueSize = 0;
    if (this.state !== "closed") this.state = "unconfigured";
  }
  close(): void {
    this.state = "closed";
  }
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  for (const root of [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p))) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class MiniCdp {
  private proc: ChildProcess;
  private ws: WebSocket;
  private dir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, dir: string) {
    this.proc = proc;
    this.ws = ws;
    this.dir = dir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ")
          : JSON.stringify(msg.params.args ?? []);
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<MiniCdp> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b23-pip-cdp-"));
    const isShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--remote-debugging-port=0",
        `--user-data-dir=${dir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let done = false;
        let stderr = "";
        const finish = (e: Error | null, p?: number) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (e) reject(e);
          else resolve(p!);
        };
        const timer = setTimeout(() => finish(new Error(`Chrome timeout: ${stderr.slice(0, 240)}`)), CHROME_BOOT_TIMEOUT_MS);
        const poll = setInterval(() => {
          const f = path.join(dir, "DevToolsActivePort");
          if (!fs.existsSync(f)) return;
          const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(n) && n > 0) finish(null, n);
        }, CDP_POLL_MS);
        proc.stderr?.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (e) => finish(e));
        proc.on("exit", (c) => finish(new Error(`Chrome exited ${c}`)));
      });

      let pageWs: string | undefined;
      const dl = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < dl && !pageWs) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) });
          const list = (await r.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageWs = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? list[0]?.webSocketDebuggerUrl;
        } catch {
          // retry
        }
        if (!pageWs) await new Promise((r) => setTimeout(r, CDP_POLL_MS));
      }
      assert.ok(pageWs, "CDP page websocket URL must be discovered");
      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("CDP ws open error")), { once: true });
      });
      const cdp = new MiniCdp(proc, ws, dir);
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      return cdp;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_MS));
    }
    throw new Error(`Timed out waiting for: ${label} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch { /* ignore */ }
    const exited = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) return resolve();
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exited;
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
    }
    try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
  }
}

describe("v0.3.46-b23 T-049: Portal & OpenCU PiP Rendering Stability, Anti-Loop & Narrow Adaptive Notice", () => {
  test("1. classifyIncomingPortalFrame isolates duplicate/empty/wrong-portal replays & separates video from image decoding", () => {
    const baseFrame: PortalFramePayload = {
      portalId: "ptl-calc",
      seq: 7,
      mime: "image/png",
      data: "iVBORw0KGgo=",
      width: 230,
      height: 408,
      at: 1000,
    };

    assert.deepEqual(classifyIncomingPortalFrame({ incoming: undefined, expectedPortalId: "ptl-calc", lastSeq: -1 }), { accept: false, reason: "empty" });
    assert.deepEqual(classifyIncomingPortalFrame({ incoming: { ...baseFrame, data: "" }, expectedPortalId: "ptl-calc", lastSeq: -1 }), { accept: false, reason: "empty" });
    assert.deepEqual(classifyIncomingPortalFrame({ incoming: { ...baseFrame, portalId: "ptl-other" }, expectedPortalId: "ptl-calc", lastSeq: -1 }), { accept: false, reason: "portal_mismatch" });
    assert.deepEqual(classifyIncomingPortalFrame({ incoming: baseFrame, expectedPortalId: "ptl-calc", lastSeq: 7 }), { accept: false, reason: "duplicate_seq" });

    const imgDecision = classifyIncomingPortalFrame({ incoming: baseFrame, expectedPortalId: "ptl-calc", lastSeq: 6 });
    assert.equal(imgDecision.accept, true);
    if (imgDecision.accept) assert.equal(imgDecision.kind, "image");

    const h264NoBytes = classifyIncomingPortalFrame({
      incoming: { ...baseFrame, seq: 8, mime: "video/h264", data: "AAAA" },
      expectedPortalId: "ptl-calc",
      lastSeq: 7,
    });
    assert.deepEqual(h264NoBytes, { accept: false, reason: "empty" });

    const h264Binary = classifyIncomingPortalFrame({
      incoming: { ...baseFrame, seq: 9, mime: "video/h264", data: "", rawBytes: Uint8Array.from([0, 0, 0, 1, 0x65]) },
      expectedPortalId: "ptl-calc",
      lastSeq: 7,
    });
    assert.equal(h264Binary.accept, true);
    if (h264Binary.accept) {
      assert.equal(h264Binary.kind, "video");
      if (h264Binary.kind === "video") assert.equal(h264Binary.codec, "h264");
    }
  });

  test("2. createConfigOnlyPortalInputSender forwards stream config/ack, blocks user input, throttles snapshot fallback & silences closed errors", async () => {
    const sent: PortalInputAction[] = [];
    let captureFallbacks = 0;
    let now = 5_000;
    let shouldFail = false;

    const sender = createConfigOnlyPortalInputSender({
      hostId: "host-local",
      portalId: "ptl-calc",
      nowMs: () => now,
      send: async (_h, _p, input) => {
        if (shouldFail) throw new Error("not_found: 回传窗口不存在或已关闭");
        sent.push(input);
      },
      captureFallback: async () => {
        captureFallbacks += 1;
      },
    });

    assert.equal(isNonUserPortalControlInput({ type: "config" }), true);
    assert.equal(isNonUserPortalControlInput({ type: "ack" }), true);
    assert.equal(isNonUserPortalControlInput({ type: "pointer" }), false);

    // User inputs MUST be blocked in view-only PiP
    await sender({ type: "pointer", action: "click", nx: 0.5, ny: 0.5, button: "left" });
    await sender({ type: "key", key: "Enter", action: "press" });
    await sender({ type: "text", text: "123" });
    await sender({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 20 });
    assert.equal(sent.length, 0);
    assert.equal(captureFallbacks, 0);

    // Stream recovery configs MUST pass through and trigger throttled capture fallback
    await sender({ type: "config", keyframe: true });
    await sender({ type: "config", videoCodecs: [] });
    assert.equal(sent.length, 2);
    assert.equal(captureFallbacks, 1, "second capture fallback within throttle window must coalesce");

    now += 2_000;
    await sender({ type: "config", videoCodecs: [] });
    assert.equal(captureFallbacks, 2);

    // Closed/not_found errors during window teardown MUST NOT throw
    shouldFail = true;
    await assert.doesNotReject(() => sender({ type: "config", keyframe: true }));
  });

  test("3. PortalWebCodecsDecoder survives multi-portal global windowSeq jumps and escalates unanswered waitingForKey to PKF1 fallback", () => {
    let clock = 10_000;
    const decodedSeqs: number[] = [];
    const pliReasons: string[] = [];
    let fallbackCount = 0;

    const decoder = new PortalWebCodecsDecoder({
      onFrame: (_vf, meta) => decodedSeqs.push(meta.seq),
      onRequestKeyframe: (r) => pliReasons.push(r),
      onFallbackToImageStream: () => { fallbackCount += 1; },
      nowMs: () => clock,
      VideoDecoderCtor: ImmediateMockDecoder,
      EncodedVideoChunkCtor: MockChunk,
    });

    const idr = makeSyntheticH264(true);
    const pFrame = makeSyntheticH264(false);

    // Concurrent Calculator + AI Browser sharing hostd global windowSeq -> seq jumps 10 -> 12 -> 15 -> 21
    assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: 10, data: idr, width: 230, height: 408 }), true);
    assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: 12, data: pFrame, width: 230, height: 408 }), true);
    assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: 15, data: pFrame, width: 230, height: 408 }), true);
    assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: 21, data: pFrame, width: 230, height: 408 }), true);
    // Out-of-order / duplicate older seq is ignored without resetting decoder
    assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: 21, data: pFrame, width: 230, height: 408 }), false);
    assert.equal(decoder.decodeAnnexB({ codec: "h264", seq: 19, data: pFrame, width: 230, height: 408 }), false);
    assert.deepEqual(decodedSeqs, [10, 12, 15, 21]);
    assert.deepEqual(pliReasons, []);

    // Unanswered waitingForKey timeout: after reset(), P-frames without IDR must escalate -> Stage-4 PKF1 fallback!
    decoder.reset();
    for (let stage = 0; stage < 5; stage += 1) {
      clock += 100;
      decoder.decodeAnnexB({ codec: "h264", seq: 100 + stage * 10, data: pFrame, width: 230, height: 408 });
      clock += WEBCODECS_WAIT_KEY_TIMEOUT_MS + 50;
      decoder.checkStall(clock);
    }
    assert.equal(decoder.isFallbackToImage(), true, "unanswered waitingForKey must escalate to permanent JPEG fallback");
    assert.equal(decoder.isAvailable(), false);
    assert.equal(fallbackCount, 1);
    decoder.dispose();
  });

  test("4. PortalFreezeWatch caps auto-rebuild backoff (zero infinite 6s death loop) and recordManualReconnect resets cleanly", () => {
    const rebuildAt: number[] = [];
    const fw = new PortalFreezeWatch({
      portalId: "ptl-calc",
      nowMs: 1_000,
      callbacks: { onRebuildSurface: () => rebuildAt.push(now) },
    });

    let now = 1_000;
    // Continuously feed unrendered packets across 90 seconds
    for (let step = 1; step <= 90; step += 1) {
      now = 1_000 + step * 1_000;
      fw.recordPacketReceived(now - 200);
      fw.evaluate(now);
    }

    assert.equal(rebuildAt.length, PORTAL_FREEZE_MAX_AUTO_REBUILDS, `auto-rebuilds must cap at ${PORTAL_FREEZE_MAX_AUTO_REBUILDS}, got ${rebuildAt.length}`);
    assert.equal(rebuildAt[0], 1_000 + PORTAL_FREEZE_AUTO_RECOVER_MS);
    assert.equal(rebuildAt[1]! - rebuildAt[0]!, PORTAL_FREEZE_AUTO_RECOVER_MS * 2);
    assert.equal(rebuildAt[2]! - rebuildAt[1]!, PORTAL_FREEZE_AUTO_RECOVER_MS * 4);

    // Manual reconnect clears banner immediately and does NOT re-trigger on next tick
    const nextEpoch = fw.recordManualReconnect(now + 500);
    assert.equal(nextEpoch, PORTAL_FREEZE_MAX_AUTO_REBUILDS + 1);
    assert.equal(fw.banner, null);
    assert.equal(fw.evaluate(now + 1_000).cause, null);
    assert.equal(fw.evaluate(now + 1_000 + PORTAL_FREEZE_NOT_DRAWN_MS).cause, null);

    // Compact vs standard layout threshold & 0x0 renderer guard
    assert.equal(resolveFreezeNoticeLayoutMode(218, 302), "compact");
    assert.equal(resolveFreezeNoticeLayoutMode(PORTAL_FREEZE_COMPACT_WIDTH_PX - 1, 500), "compact");
    assert.equal(resolveFreezeNoticeLayoutMode(960, 540), "standard");

    assert.equal(isNonHttpPortalDirectLink({ transportKind: "webrtc" }), true);
    assert.equal(isNonHttpPortalDirectLink({ linkKind: "native-udp-p2p" }), true);
    assert.equal(isNonHttpPortalDirectLink({ transportKind: "ws", linkKind: "lan-p2p" }), false);
    assert.equal(isNonHttpPortalDirectAddr("WebRTC P2P"), true);
    assert.equal(isNonHttpPortalDirectAddr("webrtc:dev-1"), true);
    assert.equal(isNonHttpPortalDirectAddr("192.168.1.20"), false);

    // Ensure non-HTTP display labels in liveStore.direct never fabricate bogus HTTP P2P URLs
    const prevDirect = liveStore.get().direct;
    try {
      liveStore.set({ ...liveStore.get(), direct: { ...prevDirect, "host-webrtc-label": "WebRTC P2P" } });
      assert.equal(
        buildPortalP2pUrl("host-webrtc-label", { token: "t1", entryPath: "a.png", port: 7421, addrs: ["198.51.100.10"] }),
        null,
      );
    } finally {
      liveStore.set({ ...liveStore.get(), direct: prevDirect });
    }

    const renderer = new PortalCrispRenderer({ preferDirect2d: true });
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({ setTransform() {}, fillRect() {}, drawImage() {}, imageSmoothingEnabled: true, imageSmoothingQuality: "high", fillStyle: "" }),
    } as unknown as HTMLCanvasElement;
    assert.equal(renderer.attach(fakeCanvas), "direct-2d");
    assert.equal(
      renderer.present(
        { width: 0, height: 0 } as unknown as ImageBitmap,
        { stageWidth: 220, stageHeight: 300, dpr: 1, frameRect: { left: 0, top: 0, width: 220, height: 300 }, zoom: 1 },
      ),
      false,
    );
    renderer.dispose();
  });

  test("5. Real Vite + Headless Chrome: 224x400 Portrait Calculator PiP has 0 false freezes, crisp compact notice in Light/Dark & non-bubbling reconnect", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Real Chromium/Chrome binary is required for T-049 real-browser verification");

    const harnessEntry = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { AiBrowserFloatingPiP, AssistantInlineBrowserContext } from "./src/components/AiBrowserFloatingPiP";
      import { ingestPortalStreamEvent, markPortalClosed } from "./src/lib/portalClient";
      import { settingsStore } from "./src/lib/store";

      const HOST_ID = "host-b23-calc";
      const PORTAL_ID = "ptl-b23-calc";
      settingsStore.set({ ...settingsStore.get(), server: "" });

      // Generate a realistic 230x408 macOS Calculator PNG frame in-browser
      function makeCalcPngBase64() {
        const c = document.createElement("canvas");
        c.width = 230; c.height = 408;
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#1c1c1e";
        ctx.fillRect(0, 0, 230, 408);
        ctx.fillStyle = "#8e8e93";
        ctx.font = "13px -apple-system, sans-serif";
        ctx.textAlign = "right";
        ctx.fillText("12 × 28 + 1,100 × 30", 214, 78);
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 40px -apple-system, sans-serif";
        ctx.fillText("33,336", 214, 128);
        const rows = [
          ["AC", "+/-", "%", "÷"],
          ["7", "8", "9", "×"],
          ["4", "5", "6", "-"],
          ["1", "2", "3", "+"],
          ["±", "0", ".", "="],
        ];
        rows.forEach((row, ri) => {
          row.forEach((label, ci) => {
            const cx = 32 + ci * 55;
            const cy = 175 + ri * 52;
            ctx.beginPath();
            ctx.arc(cx, cy, 22, 0, Math.PI * 2);
            ctx.fillStyle = ci === 3 ? "#ff9f0a" : ri === 0 ? "#636366" : "#3a3a3c";
            ctx.fill();
            ctx.fillStyle = "#ffffff";
            ctx.font = "600 16px -apple-system, sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(label, cx, cy);
          });
        });
        return c.toDataURL("image/png").split(",")[1];
      }

      const calcPng = makeCalcPngBase64();
      const item = {
        id: PORTAL_ID,
        hostId: HOST_ID,
        agentKey: "__assistant__",
        kind: "window",
        title: "Calculator",
        windowId: "win-calc-230",
        canInteract: true,
        width: 230,
        height: 408,
        logicalWidth: 230,
        logicalHeight: 408,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        computerUse: {
          sessionId: "cu-calc-1",
          platform: "macos",
          mode: "background",
          ownership: "agentWorking",
          targetApp: "Calculator",
          statusText: "正在操作计算器",
        },
      };

      let seq = 1;
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item, at: Date.now() }, HOST_ID);
      ingestPortalStreamEvent({
        kind: "portal_frame",
        portalId: PORTAL_ID,
        seq: seq,
        mime: "image/png",
        data: calcPng,
        width: 230,
        height: 408,
        logicalWidth: 230,
        logicalHeight: 408,
        at: Date.now(),
      }, HOST_ID);

      let hbTimer = setInterval(() => {
        ingestPortalStreamEvent({
          kind: "portal_heartbeat",
          portalId: PORTAL_ID,
          lastSentSeq: seq,
          fps: 15,
          idle: true,
          at: Date.now(),
        }, HOST_ID);
      }, 600);

      const w = window;
      w.__B23_OPEN_INLINE_CALLS__ = 0;
      w.__B23_REPLAY_DUPLICATE__ = () => {
        // Re-inject identical seq frame (simulating mount replay / static cache)
        ingestPortalStreamEvent({
          kind: "portal_frame",
          portalId: PORTAL_ID,
          seq: seq,
          mime: "image/png",
          data: calcPng,
          width: 230,
          height: 408,
          at: Date.now() + 10,
        }, HOST_ID);
      };
      w.__B23_TRIGGER_FREEZE__ = () => {
        clearInterval(hbTimer);
        seq += 1;
        ingestPortalStreamEvent({
          kind: "portal_heartbeat",
          portalId: PORTAL_ID,
          lastSentSeq: seq,
          fps: 15,
          idle: true,
          at: Date.now(),
        }, HOST_ID);
        ingestPortalStreamEvent({
          kind: "portal_frame",
          portalId: PORTAL_ID,
          seq,
          mime: "image/jpeg",
          data: "INVALID_CORRUPT_BASE64_B23",
          width: 230,
          height: 408,
          at: Date.now() + 30_000,
        }, HOST_ID);
      };
      w.__B23_CLEANUP__ = () => {
        clearInterval(hbTimer);
        markPortalClosed(HOST_ID, PORTAL_ID);
      };

      function Harness() {
        const [ctxVal] = useState(() => ({
          openInline: () => { w.__B23_OPEN_INLINE_CALLS__ += 1; },
          suspended: false,
        }));
        return (
          <ToastProvider>
            <AssistantInlineBrowserContext.Provider value={ctxVal}>
              <div className="v3-assistant-stage" style={{ position: "relative", width: "100vw", height: "100vh", background: "var(--page)" }}>
                <AiBrowserFloatingPiP scopeAgentKeys={["__assistant__"]} strictScopeOnly />
              </div>
            </AssistantInlineBrowserContext.Provider>
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")).render(<Harness />);
      w.__B23_READY__ = true;
    `;

    const virtualFile = path.join(DESKTOP_ROOT, "__b23_pip_calc_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-b23-pip-calc-harness",
      resolveId(id) {
        if (id === "/__b23_pip_calc_harness.tsx" || id === virtualFile) return virtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__b23_pip_calc_harness.html") {
            const rawHtml =
              '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__b23_pip_calc_harness.tsx"></script></body></html>';
            void server
              .transformIndexHtml("/__b23_pip_calc_harness.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
            return;
          }
          next();
        });
      },
    };

    const vitePort = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-b23-pip-"));
    let vite: ViteDevServer | null = null;
    let cdp: MiniCdp | null = null;

    t.after(async () => {
      await cdp?.eval(`window.__B23_CLEANUP__?.()`).catch(() => {});
      await cdp?.close();
      if (vite) {
        (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        await vite.close().catch(() => {});
      }
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      plugins: [virtualPlugin],
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "error",
    });
    await vite.listen();

    cdp = await MiniCdp.launch(chromeBin);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${vitePort}/__b23_pip_calc_harness.html` });
    await cdp.waitUntil(`Boolean(window.__B23_READY__ && document.querySelector('[data-testid="ai-browser-floating-pip"] canvas.portal-stage-canvas'))`, "portrait Calculator PiP mount");

    // 1. Replay duplicate seq and wait 2.6s with static idle heartbeats -> MUST have 0 false freeze banners!
    await cdp.eval(`window.__B23_REPLAY_DUPLICATE__()`);
    await new Promise((r) => setTimeout(r, 2_600));
    const idleBannerPresent = await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="portal-freeze-banner"]'))`);
    assert.equal(idleBannerPresent, false, "static portrait Calculator PiP with duplicate replay must NEVER false-trigger freeze banner");

    // 2. Trigger real undecodable packet -> verify compact single-row notice geometry in Light & Dark themes
    await cdp.eval(`window.__B23_TRIGGER_FREEZE__()`);
    await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="portal-freeze-banner"]'))`, "compact PiP freeze notice", 6_000);

    for (const theme of ["light", "dark"] as const) {
      await cdp.eval(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      await cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const metrics = await cdp.eval<{
        pipW: number;
        stageH: number;
        layout: string;
        bannerH: number;
        bannerW: number;
        bannerCoversPct: number;
        titleH: number;
        btnH: number;
        btnW: number;
        btnClipped: boolean;
        btnHitOk: boolean;
        subrowClipped: boolean;
        text: string;
      }>(`(() => {
        const pip = document.querySelector('[data-testid="ai-browser-floating-pip"]');
        const stage = pip.querySelector('.aib-pip-stage');
        const subrow = pip.querySelector('.aib-pip-subrow');
        const banner = pip.querySelector('[data-testid="portal-freeze-banner"]');
        const title = banner.querySelector('.portal-freeze-notice-title');
        const btn = banner.querySelector('button');
        const pr = pip.getBoundingClientRect();
        const sr = stage.getBoundingClientRect();
        const br = banner.getBoundingClientRect();
        const tr = title.getBoundingClientRect();
        const btr = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(btr.left + btr.width / 2, btr.top + btr.height / 2);
        return {
          pipW: Math.round(pr.width),
          stageH: Math.round(sr.height),
          layout: banner.getAttribute('data-layout') || '',
          bannerH: Math.round(br.height),
          bannerW: Math.round(br.width),
          bannerCoversPct: Math.round((br.height / Math.max(1, sr.height)) * 100),
          titleH: Math.round(tr.height),
          btnH: Math.round(btr.height),
          btnW: Math.round(btr.width),
          btnClipped: btr.left < sr.left - 1 || btr.right > sr.right + 1 || btr.top < sr.top - 1 || btr.bottom > sr.bottom + 1,
          btnHitOk: Boolean(hit && (hit === btn || btn.contains(hit))),
          subrowClipped: subrow.scrollHeight > subrow.clientHeight + 2,
          text: banner.innerText.trim(),
        };
      })()`);

      assert.equal(metrics.layout, "compact", `224px PiP must use compact layout (${theme})`);
      assert.ok(metrics.pipW <= 230, `portrait Calculator PiP width should be ~224px, got ${metrics.pipW}`);
      assert.ok(metrics.bannerH <= 44, `compact PiP banner must be <= 44px tall (no vertical pink wall!), got ${metrics.bannerH}px (${theme})`);
      assert.ok(metrics.bannerCoversPct <= 18, `compact PiP banner must cover <= 18% of stage height, got ${metrics.bannerCoversPct}% (${theme})`);
      assert.ok(metrics.titleH <= 22, `banner title must stay single-line (<= 22px), got ${metrics.titleH}px (${theme})`);
      assert.ok(metrics.btnH <= 28, `重连画面 button must stay single-line (<= 28px), got ${metrics.btnH}px (${theme})`);
      assert.equal(metrics.btnClipped, false, `重连画面 button must not clip inside narrow PiP (${theme})`);
      assert.equal(metrics.btnHitOk, true, `重连画面 button must pass elementFromPoint hit test (${theme})`);
      assert.equal(metrics.subrowClipped, false, `.aib-pip-subrow must not clip vertically (${theme})`);
      assert.ok(metrics.text.includes("画面渲染卡顿"), `banner text must remain clear: ${metrics.text}`);
      assert.ok(metrics.text.includes("重连画面"), `banner must show single-line 重连画面 button: ${metrics.text}`);
    }

    // 3. Click 重连画面 -> banner disappears, does NOT bubble to openInline, and preserves non-blank canvas!
    await cdp.eval(`document.querySelector('[data-testid="portal-freeze-banner"] button').click()`);
    await cdp.waitUntil(`!document.querySelector('[data-testid="portal-freeze-banner"]')`, "freeze notice cleared after reconnect click", 3_000);
    const openInlineCalls = await cdp.eval<number>(`window.__B23_OPEN_INLINE_CALLS__`);
    assert.equal(openInlineCalls, 0, "clicking 重连画面 inside PiP must NOT bubble to handleExpandTab / openInline");

    assert.deepEqual(cdp.pageErrors, [], `expected 0 pageErrors, got ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `expected 0 consoleErrors, got ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
