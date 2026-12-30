import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  DIRECT_FROM_HOST,
  DIRECT_FROM_PHONE,
  DirectCipher,
  PORTAL_FREEZE_AUTO_RECOVER_MS,
  PORTAL_FREEZE_QUIET_MS,
  PORTAL_PULSE_INTERVAL_MS,
  encodeBinaryPortalBatch,
  encodeBinaryPortalStreamFrame,
  encodePortalVideoFrame,
  type DirectAead,
  type PortalInputAction,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { DirectLink } from "../src/lib/direct";
import {
  PORTAL_AWAITING_FIRST_FRAME_COPY,
  PORTAL_FREEZE_MAX_AUTO_REBUILDS,
  PortalFreezeWatch,
} from "../src/lib/portalFreezeWatch";
import { PortalStageObserverArbiter } from "../src/lib/portalStageResilience";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const nodeChaCha20Poly1305: DirectAead = {
  seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array): Uint8Array {
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    const enc = cipher.update(plaintext);
    const fin = cipher.final();
    const tag = cipher.getAuthTag();
    return new Uint8Array(Buffer.concat([enc, fin, tag]));
  },
  open(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array): Uint8Array | null {
    if (ciphertext.byteLength < 16) return null;
    try {
      const body = ciphertext.subarray(0, ciphertext.byteLength - 16);
      const tag = ciphertext.subarray(ciphertext.byteLength - 16);
      const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      const dec = decipher.update(body);
      const fin = decipher.final();
      return new Uint8Array(Buffer.concat([dec, fin]));
    } catch {
      return null;
    }
  },
};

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
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

class IsolatedCdp {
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

  static async launch(bin: string): Promise<IsolatedCdp> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t077-cdp-"));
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
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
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
        const timer = setTimeout(() => finish(new Error(`Chrome timeout: ${stderr.slice(0, 240)}`)), 20_000);
        const poll = setInterval(() => {
          const f = path.join(dir, "DevToolsActivePort");
          if (!fs.existsSync(f)) return;
          const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(n) && n > 0) finish(null, n);
        }, 40);
        proc.stderr?.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (e) => finish(e));
        proc.on("exit", (c) => finish(new Error(`Chrome exited ${c}`)));
      });

      let pageWs: string | undefined;
      const dl = Date.now() + 25_000;
      while (Date.now() < dl && !pageWs) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) });
          const list = (await r.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageWs = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? list[0]?.webSocketDebuggerUrl;
        } catch {
          // retry
        }
        if (!pageWs) await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(pageWs, "CDP page websocket URL must be discovered");
      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("CDP ws open error")), { once: true });
      });
      const cdp = new IsolatedCdp(proc, ws, dir);
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return cdp;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 25_000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T>(expr: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval failed");
    }
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 200));
    try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
    try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }); } catch { /* ignore */ }
  }
}

test("T-077 Desktop 1: DirectLink WS processWsBytes decodes PKV2 (H.264), PKB2 (batch), and PKF1 (JPEG) without silent drops", () => {
  const key = new Uint8Array(32);
  key.fill(0x5a);
  const hostCipher = new DirectCipher(nodeChaCha20Poly1305, key, DIRECT_FROM_HOST);
  const clientCipher = new DirectCipher(nodeChaCha20Poly1305, key, DIRECT_FROM_PHONE);

  const received: ServerFrame[] = [];
  const link = Object.create(DirectLink.prototype) as DirectLink & {
    closed: boolean;
    cipher: DirectCipher;
    linkKind: "local" | "lan-p2p";
    displayAddr: string;
    processWsBytes: (bytes: Uint8Array) => void;
    onDecodedFrame: (frame: ServerFrame) => void;
  };
  link.closed = false;
  link.cipher = clientCipher;
  link.linkKind = "local";
  link.displayAddr = "127.0.0.1:0";
  link.onDecodedFrame = (frame) => {
    received.push(frame);
  };

  // 1) PKV2 H.264 video keyframe (previously dropped 100% by processWsBytes -> 6.3s video_lost blackout!)
  const pkv2 = encodePortalVideoFrame({
    streamId: "st-local-1",
    portalId: "ptl-cu-test",
    codec: "h264",
    keyframe: true,
    lengthPrefixed: false,
    srgb: true,
    refinement: false,
    qpHint: 24,
    seq: 1,
    width: 1280,
    height: 720,
    logicalWidth: 1280,
    logicalHeight: 720,
    timestampUs: 1000,
    payload: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1f]),
  });
  link.processWsBytes(hostCipher.sealBytes(pkv2));

  // 2) PKF1 JPEG frame
  const pkf1 = encodeBinaryPortalStreamFrame(
    "st-local-1",
    { portalId: "ptl-cu-test", seq: 2, mime: "image/jpeg", width: 1280, height: 720, at: 2000, byteLength: 4 },
    new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
  );
  link.processWsBytes(hostCipher.sealBytes(pkf1));

  // 3) PKB2 batch containing a PKV2 frame
  const pkv2b = encodePortalVideoFrame({
    streamId: "st-local-1",
    portalId: "ptl-cu-test",
    codec: "h264",
    keyframe: false,
    lengthPrefixed: false,
    srgb: true,
    refinement: false,
    qpHint: 24,
    seq: 3,
    width: 1280,
    height: 720,
    logicalWidth: 1280,
    logicalHeight: 720,
    timestampUs: 2000,
    payload: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a]),
  });
  const pkb2 = encodeBinaryPortalBatch([pkv2b]);
  link.processWsBytes(hostCipher.sealBytes(pkb2));

  assert.equal(received.length, 3, "all PKV2, PKF1, and PKB2 frames must decode cleanly over Direct WS");
  const kinds = received.map((f) => (f.type === "stream_event" ? (f.event as { mime?: string; seq?: number }) : null));
  assert.equal(kinds[0]?.mime, "video/h264");
  assert.equal(kinds[0]?.seq, 1);
  assert.equal(kinds[1]?.mime, "image/jpeg");
  assert.equal(kinds[1]?.seq, 2);
  assert.equal(kinds[2]?.mime, "video/h264");
  assert.equal(kinds[2]?.seq, 3);
});

test("T-077 Desktop 2: PortalFreezeWatch distinguishes 0-frame awaitingFirstFrame from static idle, downgrades to videoCodecs:[], dedups logs, and bounds surfaceEpoch", () => {
  const configs: Array<Extract<PortalInputAction, { type: "config" }>> = [];
  const logs: Array<{ category: string; surfaceEpoch?: number }> = [];
  const start = 100_000;
  const fw = new PortalFreezeWatch({
    portalId: "ptl-cu-zero",
    nowMs: start,
    callbacks: {
      onRebuildSurface: (_epoch, _cause, cfg) => configs.push(cfg),
      onViewerLog: (entry) => logs.push({ category: entry.category, surfaceEpoch: entry.surfaceEpoch }),
    },
  });

  // 1Hz pulses with encoderFrames=0 and ZERO rendered frames MUST NOT be treated as healthy static idle!
  for (let sec = 1; sec <= 4; sec += 1) {
    const t = start + sec * PORTAL_PULSE_INTERVAL_MS;
    fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-cu-zero", encoderFrames: 0, inputSeq: 0, mode: "sharp_hold", at: t }, t);
  }
  const atQuiet = fw.evaluate(start + PORTAL_FREEZE_QUIET_MS);
  assert.equal(atQuiet.cause, "quiet");
  assert.equal(atQuiet.banner?.awaitingFirstFrame, true);
  assert.equal(atQuiet.banner?.title, PORTAL_AWAITING_FIRST_FRAME_COPY.title);
  assert.notEqual(atQuiet.banner?.title, "画面暂时静止", "0-frame blackout must never claim static previous frame");

  // Auto-rebuild at 6s downgrades to image stream (`videoCodecs: []`) and does NOT emit same-tick duplicate freeze log
  const beforeRebuildLogs = logs.length;
  const atRebuild = fw.evaluate(start + PORTAL_FREEZE_AUTO_RECOVER_MS);
  assert.equal(atRebuild.rebuilt, true);
  assert.equal(atRebuild.surfaceEpoch, 1);
  assert.deepEqual(configs[0], { type: "config", keyframe: true, videoCodecs: [] });
  const addedLogs = logs.slice(beforeRebuildLogs);
  assert.equal(addedLogs.length, 1, "rebuild tick must emit only surface_rebuild log, not duplicate freeze log");
  assert.equal(addedLogs[0]?.category, "surface_rebuild");

  // Subsequent rebuilds strictly bounded by PORTAL_FREEZE_MAX_AUTO_REBUILDS (no infinite surfaceEpoch spin)
  let t = start + PORTAL_FREEZE_AUTO_RECOVER_MS;
  for (let i = 0; i < 12; i += 1) {
    t += 30_000;
    fw.evaluate(t);
  }
  assert.equal(fw.currentSurfaceEpoch, PORTAL_FREEZE_MAX_AUTO_REBUILDS);

  // Once a real frame renders, 15s of static screen with 1Hz heartbeat + pulse MUST produce 0 freezes
  fw.recordRenderedFrame(t + 100);
  assert.equal(fw.banner, null);
  for (let sec = 1; sec <= 15; sec += 1) {
    const now = t + 100 + sec * 1_000;
    fw.recordHeartbeat(now);
    fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-cu-zero", encoderFrames: 1, inputSeq: 0, mode: "sharp_hold", at: now }, now);
    const res = fw.evaluate(now);
    assert.equal(res.cause, null);
    assert.equal(res.rebuilt, false);
  }
});

test("T-077 Desktop 3: PortalStageObserverArbiter enforces single primary observer per portalKey and restores prior observer on unmount", () => {
  const arbiter = new PortalStageObserverArbiter();
  const key = "host-1\u0000ptl-cu-demo";
  const pipToken = arbiter.acquire(key);
  assert.equal(arbiter.isPrimary(key, pipToken), true);

  // Modal opens on top of PiP -> only Modal is primary (prevents double surface_rebuild!)
  const modalToken = arbiter.acquire(key);
  assert.equal(arbiter.isPrimary(key, pipToken), false);
  assert.equal(arbiter.isPrimary(key, modalToken), true);
  assert.equal(arbiter.activeCount(key), 2);

  // Modal closes -> ownership hands cleanly back to PiP (PiP is NEVER left permanently deaf!)
  arbiter.release(key, modalToken);
  assert.equal(arbiter.isPrimary(key, pipToken), true);
  assert.equal(arbiter.activeCount(key), 1);

  arbiter.release(key, pipToken);
  assert.equal(arbiter.activeCount(key), 0);
});

test("T-077 Desktop 4: Real Vite + Headless Chrome verifies OpenCU PiP, AI Browser PiP, and Remote Desktop first-frame paint + REAL pixel cursor movement + zoom/scroll/click coordinates", async () => {
  const chromeBin = findHeadlessChromeBinary();
  assert.ok(chromeBin, "Real Chromium/Chrome binary is required for E2E cursor & first-frame verification");

  // Real 16x9 PNGs (matching 1280x720 16:9 aspect ratio) encoded via zlib so canvas aspect matches 1:1
  const makeSolidPngB64 = async (r: number, g: number, b: number, w = 16, h = 9) => {
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const crc32 = (buf: Uint8Array) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Uint8Array) => {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
      return out;
    };
    const ihdr = new Uint8Array(13);
    const idv = new DataView(ihdr.buffer);
    idv.setUint32(0, w, false);
    idv.setUint32(4, h, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const raw = new Uint8Array(h * (1 + w * 3));
    for (let y = 0; y < h; y += 1) {
      const row = y * (1 + w * 3);
      raw[row] = 0;
      for (let x = 0; x < w; x += 1) {
        raw[row + 1 + x * 3] = r;
        raw[row + 1 + x * 3 + 1] = g;
        raw[row + 1 + x * 3 + 2] = b;
      }
    }
    const zlib = await import("node:zlib");
    const idat = zlib.deflateSync(raw);
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))]).toString("base64");
  };
  const RED_PNG_B64 = await makeSolidPngB64(230, 32, 48);
  const GREEN_PNG_B64 = await makeSolidPngB64(24, 196, 88);

  const harnessEntry = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import "./src/styles/tokens.css";
    import "./src/styles/app.css";
    import { ToastProvider } from "./src/components/PocketUI";
    import { AiBrowserFloatingPiP } from "./src/components/AiBrowserFloatingPiP";
    import { PortalRemoteStage } from "./src/components/PortalRemoteStage";
    import { AiBrowserCursorOverlay } from "./src/components/AiBrowserCursorOverlay";
    import { ingestPortalStreamEvent, portalStore, selectPortalFrame, selectPortalItem } from "./src/lib/portalClient";
    import { settingsStore } from "./src/lib/store";

    settingsStore.set({ ...settingsStore.get(), server: "" });
    const HOST_ID = "host-e2e-t077";
    const recordedInputs = [];
    window.__E2E_INPUTS__ = recordedInputs;

    function StageSuite() {
      const [mode, setMode] = useState("opencu");
      const [zoom, setZoom] = useState(1);
      const [pan, setPan] = useState({ x: 0, y: 0 });
      const portalId = mode === "opencu" ? "ptl-cu-e2e" : mode === "aibrowser" ? "ptl-aib-e2e" : "ptl-desk-e2e";
      const item = portalStore.use((s) => selectPortalItem(s, HOST_ID, portalId));
      const frame = portalStore.use((s) => selectPortalFrame(s, HOST_ID, portalId));

      window.__E2E_SET_MODE__ = (next) => { setZoom(1); setPan({ x: 0, y: 0 }); setMode(next); };
      window.__E2E_GET_ZOOM__ = () => ({ zoom, pan });

      if (mode === "pip_stall") {
        return React.createElement(
          "div",
          { className: "v3-main", style: { position: "relative", width: "960px", height: "640px", background: "#18121e" } },
          React.createElement(AiBrowserFloatingPiP, { scopeAgentKeys: ["ag-pip-stall"], strictScopeOnly: true }),
        );
      }

      if (!item) return React.createElement("div", { id: "loading" }, "loading");
      const cursor = item.computerUse?.cursor ?? item.aiBrowserCursor;
      const ownership = item.computerUse?.ownership ?? item.aiBrowserOwnership;
      const isAi = mode === "opencu" || mode === "aibrowser";

      return React.createElement(
        "div",
        { id: "e2e-wrap", style: { width: "640px", height: "360px", position: "relative", background: "#18121e" } },
        React.createElement("style", null, "#e2e-wrap .portal-stage { width: 640px; height: 360px; min-height: 0; border: 0; }"),
        React.createElement(PortalRemoteStage, {
          item,
          frame,
          controlMode: isAi ? "view" : "pointer",
          showRemoteCursor: !isAi,
          hasExternalGhostPointer: Boolean(isAi && cursor),
          agentCursorActive: isAi ? Boolean(cursor) : undefined,
          zoom,
          pan,
          onPanChange: setPan,
          onZoomChange: setZoom,
          latchedMods: [],
          onConsumeLatchedMods: () => {},
          onSendInput: (inp) => { recordedInputs.push({ mode, ...inp }); },
          renderStageOverlay: isAi
            ? (rect) => React.createElement(AiBrowserCursorOverlay, {
                surface: "pip",
                stageRect: rect,
                cursor,
                ownership,
                portalId: item.id,
                persistWhileWorking: true,
              })
            : undefined,
          placeholder: React.createElement("div", { id: "placeholder" }, item.streamError || "waiting"),
        }),
      );
    }

    const now = Date.now();
    // Seed all 3 portal types
    const openPortal = (item, b64, seq, extra = {}) => {
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item }, HOST_ID);
      ingestPortalStreamEvent({ kind: "portal_frame", portalId: item.id, seq, mime: "image/png", data: b64, width: 1280, height: 720, at: now + seq, ...extra }, HOST_ID);
    };
    openPortal({
      id: "ptl-cu-e2e", hostId: HOST_ID, kind: "window", title: "Atmamis · OpenCU", canInteract: true, width: 1280, height: 720, createdAt: now, updatedAt: now,
      computerUse: { sessionId: "cu-e2e", platform: "macos", mode: "background", ownership: "agentWorking", targetApp: "Atmamis", cursor: { x: 200, y: 250, viewportW: 1000, viewportH: 1000, op: "click", label: "点击控件", at: now } },
    }, "${RED_PNG_B64}", 1);
    openPortal({
      id: "ptl-aib-e2e", hostId: HOST_ID, kind: "browser", aiBrowserSpaceId: "sp-e2e", aiBrowserOwnership: "agentWorking", title: "AI Browser", canInteract: true, width: 1280, height: 720, createdAt: now, updatedAt: now,
      aiBrowserCursor: { x: 150, y: 300, viewportW: 1000, viewportH: 1000, op: "move", label: "移动", at: now },
    }, "${GREEN_PNG_B64}", 2);
    openPortal({
      id: "ptl-desk-e2e", hostId: HOST_ID, kind: "window", windowId: "screen:0", title: "Remote Desktop", canInteract: true, width: 1280, height: 720, createdAt: now, updatedAt: now,
    }, "${RED_PNG_B64}", 3, { cursorX: 0.2, cursorY: 0.3, cursorVisible: true });

    window.__E2E_MOVE_OPENCU_CURSOR__ = (x, y, op) => {
      const cur = selectPortalItem(portalStore.get(), HOST_ID, "ptl-cu-e2e");
      ingestPortalStreamEvent({
        kind: "portal_event",
        action: "updated",
        item: { ...cur, updatedAt: Date.now(), computerUse: { ...cur.computerUse, cursor: { x, y, viewportW: 1000, viewportH: 1000, op, label: "动作", at: Date.now() } } },
      }, HOST_ID);
    };
    window.__E2E_MOVE_AIB_CURSOR__ = (x, y, op) => {
      const cur = selectPortalItem(portalStore.get(), HOST_ID, "ptl-aib-e2e");
      ingestPortalStreamEvent({
        kind: "portal_event",
        action: "updated",
        item: { ...cur, updatedAt: Date.now(), aiBrowserCursor: { x, y, viewportW: 1000, viewportH: 1000, op, label: "滚动", at: Date.now() } },
      }, HOST_ID);
    };
    window.__E2E_SAMPLE_CANVAS_RGB__ = () => {
      const canvas = document.querySelector("canvas.portal-stage-canvas");
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
      const tmp = document.createElement("canvas");
      tmp.width = 4;
      tmp.height = 4;
      const ctx = tmp.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(canvas, 0, 0, 4, 4);
      const px = ctx.getImageData(2, 2, 1, 1).data;
      return { r: px[0], g: px[1], b: px[2], a: px[3], w: canvas.width, h: canvas.height };
    };
    window.__E2E_PUSH_DESK_FRAME__ = (seq, cursorX, cursorY) => {
      ingestPortalStreamEvent({
        kind: "portal_frame", portalId: "ptl-desk-e2e", seq, mime: "image/png", data: "${GREEN_PNG_B64}",
        width: 1280, height: 720, cursorX, cursorY, cursorVisible: true, at: Date.now(),
      }, HOST_ID);
    };
    window.__E2E_START_PIP_STALL__ = () => {
      const t = Date.now();
      openPortal({
        id: "ptl-cu-pip-stall", hostId: HOST_ID, agentKey: "ag-pip-stall", kind: "window", title: "预览画布 · macOS 后台", canInteract: true, width: 1280, height: 720, createdAt: t, updatedAt: t,
        computerUse: { sessionId: "cu-pip-stall", platform: "macos", mode: "background", ownership: "agentWorking", targetApp: "预览画布" },
      }, "${RED_PNG_B64}", 1);
      window.__E2E_SET_MODE__("pip_stall");
      let elapsed = 400;
      window.__E2E_STALL_TIMER__ = setInterval(() => {
        elapsed += 400;
        ingestPortalStreamEvent({
          kind: "portal_heartbeat", portalId: "ptl-cu-pip-stall", lastSentSeq: 1, idle: false, captureStalled: true, captureStalledMs: elapsed, at: Date.now(),
        }, HOST_ID);
      }, 400);
    };
    window.__E2E_STOP_PIP_STALL__ = () => {
      if (window.__E2E_STALL_TIMER__) { clearInterval(window.__E2E_STALL_TIMER__); window.__E2E_STALL_TIMER__ = null; }
    };

    createRoot(document.getElementById("root")).render(React.createElement(ToastProvider, null, React.createElement(StageSuite)));
  `;

  const virtualPlugin: Plugin = {
    name: "t077-portal-e2e-harness",
    configureServer(srv) {
      srv.middlewares.use((req, res, next) => {
        if (req.url === "/__t077_e2e.html") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(`<!doctype html><html><body style="margin:0;background:#111"><div id="root"></div><script type="module" src="/__t077_e2e_entry.tsx"></script></body></html>`);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === "/__t077_e2e_entry.tsx") return "\0t077-e2e-entry.tsx";
      return null;
    },
    load(id) {
      if (id === "\0t077-e2e-entry.tsx") return harnessEntry;
      return null;
    },
  };

  const port = await reserveLoopbackPort();
  let vite: ViteDevServer | null = null;
  let cdp: IsolatedCdp | null = null;
  try {
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      plugins: [virtualPlugin],
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
      logLevel: "silent",
    });
    await vite.listen();
    cdp = await IsolatedCdp.launch(chromeBin);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/__t077_e2e.html` });

    // Wait for first painted non-blank red canvas frame in OpenCU mode (< 2s)
    const openCuCheck = await cdp.evalJson<{ r: number; g: number; b: number; w: number; h: number; ptr1: { left: number; top: number }; ptr2: { left: number; top: number } }>(`
      (async () => {
        const waitFor = async (fn, ms = 6000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 30)); }
          return null;
        };
        const canvas = await waitFor(() => document.querySelector("canvas.portal-stage-canvas"));
        const ptr = await waitFor(() => document.querySelector(".aib-ghost-pointer"));
        if (!canvas || !ptr) throw new Error("OpenCU stage canvas or cursor missing");
        const px = await waitFor(() => {
          const s = window.__E2E_SAMPLE_CANVAS_RGB__();
          return s && s.r > 200 ? s : null;
        }, 4000) || window.__E2E_SAMPLE_CANVAS_RGB__();
        const ptr1 = { left: parseFloat(ptr.style.left), top: parseFloat(ptr.style.top) };
        window.__E2E_MOVE_OPENCU_CURSOR__(750, 600, "scroll");
        await new Promise((r) => setTimeout(r, 120));
        const ptr2 = { left: parseFloat(document.querySelector(".aib-ghost-pointer").style.left), top: parseFloat(document.querySelector(".aib-ghost-pointer").style.top) };
        return { ...px, ptr1, ptr2 };
      })()
    `);
    assert.ok(openCuCheck.r > 200 && openCuCheck.g < 60, `OpenCU canvas must paint real red pixels, got rgb(${openCuCheck.r},${openCuCheck.g},${openCuCheck.b})`);
    assert.ok(Math.abs(openCuCheck.ptr1.left - 128) < 4 && Math.abs(openCuCheck.ptr1.top - 90) < 4, `OpenCU cursor1 must project to (128, 90), got (${openCuCheck.ptr1.left}, ${openCuCheck.ptr1.top})`);
    assert.ok(Math.abs(openCuCheck.ptr2.left - 480) < 4 && Math.abs(openCuCheck.ptr2.top - 216) < 4, `OpenCU cursor2 must move to (480, 216), got (${openCuCheck.ptr2.left}, ${openCuCheck.ptr2.top})`);

    // 2) AI Browser PiP: switch mode, verify green canvas pixels AND cursor movement
    const aibCheck = await cdp.evalJson<{ r: number; g: number; ptr1: { left: number; top: number }; ptr2: { left: number; top: number } }>(`
      (async () => {
        window.__E2E_SET_MODE__("aibrowser");
        const end = Date.now() + 4000;
        let px = null;
        while (Date.now() < end) {
          px = window.__E2E_SAMPLE_CANVAS_RGB__();
          if (px && px.g > 150 && px.r < 60) break;
          await new Promise((r) => setTimeout(r, 30));
        }
        const ptr1 = { left: parseFloat(document.querySelector(".aib-ghost-pointer").style.left), top: parseFloat(document.querySelector(".aib-ghost-pointer").style.top) };
        window.__E2E_MOVE_AIB_CURSOR__(800, 800, "click");
        await new Promise((r) => setTimeout(r, 120));
        const ptr2 = { left: parseFloat(document.querySelector(".aib-ghost-pointer").style.left), top: parseFloat(document.querySelector(".aib-ghost-pointer").style.top) };
        return { r: px.r, g: px.g, ptr1, ptr2 };
      })()
    `);
    assert.ok(aibCheck.g > 150 && aibCheck.r < 60, `AI Browser canvas must paint real green pixels, got r=${aibCheck.r}, g=${aibCheck.g}`);
    assert.ok(Math.abs(aibCheck.ptr1.left - 96) < 4 && Math.abs(aibCheck.ptr2.left - 512) < 4, "AI Browser cursor must genuinely move from x=96px to x=512px");

    // 3) Regular Remote Desktop: switch mode, verify remote cursor movement + real mouse move/click/wheel + macOS trackpad ctrlKey pinch-zoom (1:1 coord mapping)
    const deskCheck = await cdp.evalJson<{
      cur1: { left: number; top: number };
      cur2: { left: number; top: number };
      zoomAfterPinch: number;
      inputs: Array<{ mode?: string; type?: string; action?: string; nx?: number; ny?: number; deltaY?: number }>;
    }>(`
      (async () => {
        window.__E2E_SET_MODE__("desktop");
        await new Promise((r) => setTimeout(r, 150));
        const curEl = document.querySelector(".portal-remote-cursor");
        const cur1 = { left: parseFloat(curEl.style.left), top: parseFloat(curEl.style.top) };
        window.__E2E_PUSH_DESK_FRAME__(4, 0.75, 0.5);
        await new Promise((r) => setTimeout(r, 120));
        const cur2 = { left: parseFloat(document.querySelector(".portal-remote-cursor").style.left), top: parseFloat(document.querySelector(".portal-remote-cursor").style.top) };
        const stage = document.querySelector(".portal-stage");
        const rect = stage.getBoundingClientRect();
        // Real pointermove (let rAF flush) + click at 50% x 50%
        const ptrInit = { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, pointerType: "mouse", clientX: rect.left + 320, clientY: rect.top + 180 };
        stage.dispatchEvent(new PointerEvent("pointerenter", ptrInit));
        stage.dispatchEvent(new PointerEvent("pointermove", ptrInit));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        stage.dispatchEvent(new PointerEvent("pointerdown", { ...ptrInit, button: 0, buttons: 1 }));
        stage.dispatchEvent(new PointerEvent("pointerup", { ...ptrInit, button: 0, buttons: 0 }));
        // Normal scroll wheel
        stage.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 120, clientX: rect.left + 320, clientY: rect.top + 180 }));
        // macOS trackpad pinch-zoom (ctrlKey=true)
        stage.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true, deltaY: -40, clientX: rect.left + 320, clientY: rect.top + 180 }));
        await new Promise((r) => setTimeout(r, 120));
        return { cur1, cur2, zoomAfterPinch: window.__E2E_GET_ZOOM__().zoom, inputs: window.__E2E_INPUTS__ };
      })()
    `);
    assert.ok(Math.abs(deskCheck.cur1.left - 128) < 4, `Desktop remote cursor1 must start at x=128px (0.2 * 640), got ${deskCheck.cur1.left}`);
    assert.ok(Math.abs(deskCheck.cur2.left - 480) < 4, `Desktop remote cursor2 must move to x=480px (0.75 * 640), got ${deskCheck.cur2.left}`);
    assert.ok(deskCheck.zoomAfterPinch > 1.1, `Trackpad pinch-zoom must smoothly zoom in, got ${deskCheck.zoomAfterPinch}`);
    const moveEv = deskCheck.inputs.find((i) => i.mode === "desktop" && i.type === "pointer" && i.action === "move");
    const clickDown = deskCheck.inputs.find((i) => i.mode === "desktop" && i.type === "pointer" && i.action === "down");
    const wheelEv = deskCheck.inputs.find((i) => i.mode === "desktop" && i.type === "wheel");
    assert.ok(moveEv && Math.abs((moveEv.nx ?? 0) - 0.5) < 0.03 && Math.abs((moveEv.ny ?? 0) - 0.5) < 0.03, "Desktop hover move must map 1:1 to (0.5, 0.5)");
    assert.ok(clickDown && Math.abs((clickDown.nx ?? 0) - 0.5) < 0.03 && Math.abs((clickDown.ny ?? 0) - 0.5) < 0.03, "Desktop click must map 1:1 to (0.5, 0.5)");
    assert.ok(wheelEv && (wheelEv.deltaY ?? 0) > 0, "Desktop scroll wheel must forward positive deltaY");

    // 4) Real AiBrowserFloatingPiP under capture stall: title appears ONCE, natural copy, ZERO canvas overlap!
    const pipStallCheck = await cdp.evalJson<{
      titleCount: number;
      bannerText: string;
      placement: string;
      canvasBottom: number;
      bannerTop: number;
      overlapPx: number;
      btnHitOk: boolean;
    }>(`
      (async () => {
        window.__E2E_START_PIP_STALL__();
        const waitFor = async (fn, ms = 7000) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            const v = fn();
            if (v) return v;
            await new Promise((r) => setTimeout(r, 80));
          }
          return null;
        };
        const banner = await waitFor(() => document.querySelector('[data-testid="ai-browser-floating-pip"] [data-testid="portal-freeze-banner"]'), 7000);
        window.__E2E_STOP_PIP_STALL__();
        if (!banner) throw new Error("PiP stall notice never appeared");
        const pip = document.querySelector('[data-testid="ai-browser-floating-pip"]');
        const canvas = pip.querySelector('canvas.portal-stage-canvas');
        const btn = banner.querySelector('button');
        const cr = canvas.getBoundingClientRect();
        const br = banner.getBoundingClientRect();
        const btr = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(btr.left + btr.width / 2, btr.top + btr.height / 2);
        const pipText = pip.innerText || "";
        const titleCount = (pipText.match(/预览画布/g) || []).length;
        const overlapPx = Math.max(0, Math.min(cr.bottom, br.bottom) - Math.max(cr.top, br.top));
        return {
          titleCount,
          bannerText: banner.innerText.trim(),
          placement: banner.getAttribute('data-placement') || '',
          canvasBottom: Math.round(cr.bottom),
          bannerTop: Math.round(br.top),
          overlapPx: Math.round(overlapPx * 10) / 10,
          btnHitOk: Boolean(hit && (hit === btn || btn.contains(hit))),
        };
      })()
    `);
    assert.equal(pipStallCheck.titleCount, 1, `PiP must show "预览画布" exactly ONCE (zero duplicate subrow title), got ${pipStallCheck.titleCount}`);
    assert.ok(pipStallCheck.bannerText.includes("画面没更新，正在恢复…"), `Expected natural copy, got: ${pipStallCheck.bannerText}`);
    assert.doesNotMatch(pipStallCheck.bannerText, /远端采集/, `PiP stall copy must never mention 远端采集: ${pipStallCheck.bannerText}`);
    assert.equal(pipStallCheck.placement, "bottom", "Compact PiP stall bar must dock cleanly below canvas");
    assert.ok(pipStallCheck.overlapPx <= 0.5, `PiP stall bar MUST NOT cover canvas (overlapPx=${pipStallCheck.overlapPx}, canvasBottom=${pipStallCheck.canvasBottom}, bannerTop=${pipStallCheck.bannerTop})`);
    assert.equal(pipStallCheck.btnHitOk, true, "重连画面 button inside docked PiP stall bar must pass elementFromPoint hit test");
    assert.equal(cdp.pageErrors.length, 0, `Zero page errors expected, got: ${cdp.pageErrors.join("; ")}`);
    assert.equal(cdp.consoleErrors.length, 0, `Zero console errors expected, got: ${cdp.consoleErrors.join("; ")}`);
  } finally {
    await cdp?.close();
    await vite?.close();
  }
});

test("T-077 Desktop 5: PortalWebCodecsDecoder immediately falls back to prefer-software and replays Keyframe #1 on Unsupported configuration error", async () => {
  const { PortalWebCodecsDecoder } = await import("../src/lib/portalWebCodecs.ts");
  const configs: Array<{ hardwareAcceleration?: string }> = [];
  const decodedSeqs: number[] = [];
  let keyframeReqs = 0;
  class FakeUnsupportedHwDecoder {
    state: "unconfigured" | "configured" | "closed" = "unconfigured";
    decodeQueueSize = 0;
    private init: { output: (f: { displayWidth: number; displayHeight: number; timestamp: number; close(): void }) => void; error: (e: unknown) => void };
    private hw = "prefer-hardware";
    constructor(init: { output: (f: { displayWidth: number; displayHeight: number; timestamp: number; close(): void }) => void; error: (e: unknown) => void }) {
      this.init = init;
    }
    configure(cfg: { hardwareAcceleration?: string }) {
      this.hw = cfg.hardwareAcceleration ?? "prefer-hardware";
      configs.push({ hardwareAcceleration: this.hw });
      this.state = "configured";
    }
    decode(chunk: { type: "key" | "delta"; timestamp: number }) {
      if (this.hw === "prefer-hardware") {
        this.state = "closed";
        this.init.error(new DOMException("Unsupported configuration. Check isConfigSupported().", "OperationError"));
        return;
      }
      this.init.output({ displayWidth: 1280, displayHeight: 720, timestamp: chunk.timestamp, close() {} });
    }
    reset() { this.state = "unconfigured"; }
    close() { this.state = "closed"; }
  }
  class FakeChunk {
    readonly type: "key" | "delta";
    readonly timestamp: number;
    readonly byteLength: number;
    constructor(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.byteLength = init.data.byteLength;
    }
  }
  const decoder = new PortalWebCodecsDecoder({
    onFrame: (_vf, meta) => decodedSeqs.push(meta.seq),
    onRequestKeyframe: () => { keyframeReqs += 1; },
    VideoDecoderCtor: FakeUnsupportedHwDecoder as never,
    EncodedVideoChunkCtor: FakeChunk as never,
  });
  // Minimal valid Annex-B SPS + PPS + IDR
  const idr = new Uint8Array([
    0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xd9, 0x00, 0x50, 0x05, 0xbb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x02, 0x40, 0xf1, 0x83, 0x19, 0x60,
    0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80,
    0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x33, 0xff,
  ]);
  decoder.decodeAnnexB({ codec: "h264", seq: 1, data: idr, width: 1280, height: 720, keyframeHint: true });
  assert.deepEqual(configs.map((c) => c.hardwareAcceleration), ["prefer-hardware", "prefer-software"]);
  assert.deepEqual(decodedSeqs, [1], "Keyframe #1 MUST be replayed and decoded immediately on prefer-software without black screen");
  assert.equal(keyframeReqs, 0, "Must NOT wait for a remote Keyframe #2 when Keyframe #1 was already received");
  assert.equal(decoder.stats().hwAccel, "prefer-software");
  decoder.dispose();
});

test("T-077 Desktop 6: PortalUserInputGate blocks user blind clicks while unpainted/rebuilding/switching windows without blocking protocol config or valid dark desktops", async () => {
  const {
    evaluatePortalUserInputGate,
    isUserRemoteInputAction,
    makePortalSurfaceIdentity,
  } = await import("../src/lib/portalStageResilience.ts");
  assert.deepEqual(
    evaluatePortalUserInputGate({ hasPaintedCurrentSurface: false, rebuildingSurface: false, hasStreamError: false }),
    { allow: false, reason: "awaiting_first_paint" },
  );
  assert.deepEqual(
    evaluatePortalUserInputGate({ hasPaintedCurrentSurface: false, rebuildingSurface: false, hasStreamError: true }),
    { allow: false, reason: "stream_error" },
  );
  assert.deepEqual(
    evaluatePortalUserInputGate({ hasPaintedCurrentSurface: true, rebuildingSurface: true, hasStreamError: false }),
    { allow: false, reason: "rebuilding_surface" },
  );
  // Once a real decoded frame has painted (even if pixels are solid black!), user input is immediately allowed
  assert.deepEqual(
    evaluatePortalUserInputGate({ hasPaintedCurrentSurface: true, rebuildingSurface: false, hasStreamError: false }),
    { allow: true },
  );
  assert.notEqual(
    makePortalSurfaceIdentity("h1", "p1", "win-a"),
    makePortalSurfaceIdentity("h1", "p1", "win-b"),
  );
  assert.equal(isUserRemoteInputAction({ type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" }), true);
  assert.equal(isUserRemoteInputAction({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 120 }), true);
  assert.equal(isUserRemoteInputAction({ type: "key", key: "Enter", action: "press" }), true);
  assert.equal(isUserRemoteInputAction({ type: "config", keyframe: true, videoCodecs: [] }), false);
  assert.equal(isUserRemoteInputAction({ type: "ack", seq: 1 }), false);

  // Store-level eviction: switching item.windowId MUST evict stale framesByKey so old window never cross-bleeds or unlocks clicks
  const { ingestPortalStreamEvent, portalStore, selectPortalFrame } = await import("../src/lib/portalClient.ts");
  ingestPortalStreamEvent({
    kind: "portal_event",
    action: "opened",
    item: { id: "ptl-win-gate", hostId: "h-gate", kind: "window", windowId: "win-1", title: "Win 1", canInteract: true, createdAt: 1, updatedAt: 1 },
  }, "h-gate");
  ingestPortalStreamEvent({
    kind: "portal_frame",
    portalId: "ptl-win-gate",
    seq: 1,
    mime: "image/jpeg",
    data: "AAAA",
    width: 640,
    height: 360,
    at: 2,
  }, "h-gate");
  assert.ok(selectPortalFrame(portalStore.get(), "h-gate", "ptl-win-gate"), "frame present before window switch");
  ingestPortalStreamEvent({
    kind: "portal_event",
    action: "updated",
    item: { id: "ptl-win-gate", hostId: "h-gate", kind: "window", windowId: "win-2", title: "Win 2", canInteract: true, createdAt: 1, updatedAt: 3 },
  }, "h-gate");
  assert.equal(selectPortalFrame(portalStore.get(), "h-gate", "ptl-win-gate"), undefined, "stale frame MUST be evicted on windowId switch");
});
