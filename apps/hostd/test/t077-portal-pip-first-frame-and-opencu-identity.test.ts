import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import type { PortalStreamEvent, RemoteWindowInfo } from "@herdr-pocket/protocol";
import { ComputerUseEngine } from "../src/computerUseEngine.ts";
import { PortalManager } from "../src/portal/index.ts";
import {
  extractOpenCuAppIdentity,
  isSameOpenCuIdentity,
  selectOpenCuBackgroundWindow,
} from "../src/portal/openCuWindowResolver.ts";
import { PersistServeChild } from "../src/portal/osCapture.ts";
import { synthesizeOpenCuPreActionCursor } from "../src/openCuCursor.ts";

// Minimal 1x1 valid PNG (67 bytes) for deterministic screenshot frames
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK0sAAAAASUVORK5CYII=",
  "base64",
);

function makeFakeOpenCuChild(handler: (tool: string, args: Record<string, unknown>) => {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
}) {
  const proc = new EventEmitter() as unknown as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  (proc as unknown as Record<string, unknown>).stdin = stdin;
  (proc as unknown as Record<string, unknown>).stdout = stdout;
  (proc as unknown as Record<string, unknown>).stderr = stderr;
  (proc as unknown as Record<string, unknown>).pid = 99991;
  (proc as unknown as Record<string, unknown>).killed = false;
  (proc as unknown as Record<string, unknown>).kill = () => {
    (proc as unknown as Record<string, unknown>).killed = true;
    proc.emit("exit", 0, null);
    return true;
  };
  let buf = "";
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      if (msg.method === "initialize") {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "opencu", version: "0.9.5" } } })}\n`);
      } else if (msg.method === "tools/call") {
        const res = handler(String(msg.params?.name ?? ""), (msg.params?.arguments ?? {}) as Record<string, unknown>);
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: res })}\n`);
      }
    }
  });
  return proc;
}

function makePortalManager(opts: {
  windows: () => RemoteWindowInfo[];
  captureImpl: (windowId: string, capOpts?: { preferredVideoCodec?: "h264" | "hevc" }) => Buffer | null;
}) {
  let seq = 0;
  const pm = new PortalManager({
    hostId: () => "host-test",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({ extraRoots: [tmpdir()] }),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false,
    onPortalEvent: () => {},
    captureDeps: {
      platform: "darwin",
      execBin: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: "" }),
      hasCmd: () => false,
      pathExists: () => false,
    },
  });
  // Stub capture methods deterministically without spawning OS binaries
  pm.capture.listWindows = async () => opts.windows();
  pm.capture.checkPermissionNote = async () => null;
  pm.capture.captureWindow = async (windowId, capOpts) => {
    const raw = opts.captureImpl(windowId, capOpts);
    if (!raw) return null;
    seq += 1;
    const isVideo = capOpts?.preferredVideoCodec === "h264" || capOpts?.preferredVideoCodec === "hevc";
    return {
      mime: isVideo ? "video/h264" : "image/jpeg",
      data: capOpts?.skipBase64 || isVideo ? "" : raw.toString("base64"),
      rawBytes: raw,
      width: 1280,
      height: 720,
      ...(isVideo ? { codec: "h264" as const, keyframe: true } : {}),
      nativeSeq: String(seq),
      bounds: { x: 0, y: 0, width: 1280, height: 720 },
      captureMs: 2,
    };
  };
  return pm;
}

test("T-077 Hostd 1: strict pid + bundleId identity matching isolates same-name multi-PID processes and forbids fuzzy title hijacking", () => {
  const id = extractOpenCuAppIdentity(
    { "opencu/app": { displayName: "Atmamis", id: "dev.crosery.herdrpocket.desktop", pid: 202 } },
    "Herdr Pocket",
  );
  assert.equal(id.displayName, "Atmamis");
  assert.equal(id.bundleId, "dev.crosery.herdrpocket.desktop");
  assert.equal(id.pid, 202);

  const windows: RemoteWindowInfo[] = [
    // Unrelated terminal whose title mentions "Herdr Pocket" — MUST NEVER be hijacked!
    { id: "9001", appName: "Terminal", title: "Herdr Pocket — zsh", bundleId: "com.apple.Terminal", pid: 999, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    // Same-name sibling process with DIFFERENT PID — MUST NOT match!
    { id: "9002", appName: "Atmamis", title: "Sibling", bundleId: "dev.crosery.herdrpocket.desktop", pid: 101, bounds: { x: 0, y: 0, width: 1400, height: 900 } },
    // Exact PID + bundleId target — MUST WIN!
    { id: "9003", appName: "Atmamis", title: "Target", bundleId: "dev.crosery.herdrpocket.desktop", pid: 202, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
  ];
  const matched = selectOpenCuBackgroundWindow(windows, id);
  assert.equal(matched?.id, "9003", "must strictly select exact pid + bundleId window over larger sibling PID or title match");

  // When PID 202 has no window yet, MUST return undefined instead of hijacking PID 101 or Terminal!
  const withoutTarget = windows.filter((w) => w.id !== "9003");
  assert.equal(selectOpenCuBackgroundWindow(withoutTarget, id), undefined, "must never hijack wrong PID or fuzzy title");

  // Identity comparator detects PID switches between same-name processes
  assert.equal(
    isSameOpenCuIdentity(
      { displayName: "Atmamis", bundleId: "dev.crosery.herdrpocket.desktop", pid: 101 },
      { displayName: "Atmamis", bundleId: "dev.crosery.herdrpocket.desktop", pid: 202 },
    ),
    false,
  );
});

test("T-077 Hostd 2: legacy renamed alias resolves via meta displayName+id+pid and streams continuous unique frames without silent empty stream", async () => {
  const wins: RemoteWindowInfo[] = [
    { id: "41200", appName: "Atmamis", title: "Workspace", bundleId: "dev.crosery.herdrpocket.desktop", pid: 404, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
  ];
  let frameCounter = 0;
  const pm = makePortalManager({
    windows: () => wins,
    captureImpl: (wid) => {
      if (wid !== "41200") return null;
      frameCounter += 1;
      return Buffer.from(`JPEG-FRAME-${frameCounter}-${Date.now()}`);
    },
  });
  const engine = new ComputerUseEngine({
    runtimeDeps: {
      platform: "darwin",
      execBin: async () => ({ code: 0, stdout: "opencu 0.9.5", stderr: "" }),
      skipCodesignVerify: true,
    },
    enableMacEventSock: false,
    allowShortTimeoutForTest: true,
    defaultCallTimeoutMs: 5_000,
    spawnOpenCu: () => makeFakeOpenCuChild(() => ({
      content: [{ type: "text", text: "App: Atmamis" }],
      _meta: { "opencu/app": { displayName: "Atmamis", id: "dev.crosery.herdrpocket.desktop", pid: 404 } },
    })),
  });
  pm.bindComputerUseEngine(engine);

  try {
    const res = await engine.act({
      agentKey: "host-test/hc:t1",
      tool: "get_app_state",
      args: { app: "Herdr Pocket" },
    });
    assert.equal(res.ok, true);
    const portalId = res.portalId;
    assert.ok(portalId);

    const events: PortalStreamEvent[] = [];
    const unsub = pm.subscribe("s-renamed", { portalId, fps: 30, binaryFrames: true }, (ev) => {
      events.push(ev);
    });
    await new Promise((r) => setTimeout(r, 260));
    unsub();

    const frameEvents = events.filter((e) => e.kind === "portal_frame");
    const uniquePayloads = new Set(frameEvents.map((e) => (e.kind === "portal_frame" && e.rawBytes ? Buffer.from(e.rawBytes).toString("utf8") : "")));
    assert.ok(frameEvents.length >= 4, `expected >= 4 continuous live frames, got ${frameEvents.length}`);
    assert.ok(uniquePayloads.size >= 4, `expected >= 4 unique frames, got ${uniquePayloads.size}`);
    const item = pm.listPortals().find((i) => i.id === portalId);
    assert.equal(item?.windowId, "41200");
    assert.equal(item?.streamError, undefined);
  } finally {
    await engine.shutdown();
    pm.stop();
  }
});

test("T-077 Hostd 3: switching target app atomically clears stale windowId & cuLastFrames (prevents switched.json cross-bleed)", async () => {
  const wins: RemoteWindowInfo[] = [
    { id: "35357", appName: "ProbeWin", title: "Color Probe", bundleId: "com.example.probe", pid: 501, bounds: { x: 0, y: 0, width: 640, height: 480 } },
    { id: "41200", appName: "Atmamis", title: "Main", bundleId: "dev.crosery.herdrpocket.desktop", pid: 502, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
  ];
  const capturedWids: string[] = [];
  const pm = makePortalManager({
    windows: () => wins,
    captureImpl: (wid) => {
      capturedWids.push(wid);
      return Buffer.from(`FRAME-${wid}-${capturedWids.length}`);
    },
  });
  let phase: "probe" | "atmamis" = "probe";
  const engine = new ComputerUseEngine({
    runtimeDeps: {
      platform: "darwin",
      execBin: async () => ({ code: 0, stdout: "opencu 0.9.5", stderr: "" }),
      skipCodesignVerify: true,
    },
    enableMacEventSock: false,
    allowShortTimeoutForTest: true,
    defaultCallTimeoutMs: 5_000,
    spawnOpenCu: () => makeFakeOpenCuChild(() => {
      if (phase === "probe") {
        return {
          content: [
            { type: "text", text: "App: ProbeWin" },
            { type: "image", data: TINY_PNG.toString("base64"), mimeType: "image/png" },
          ],
          _meta: {
            "opencu/app": { displayName: "ProbeWin", id: "com.example.probe", pid: 501 },
            "opencu/window": { id: 35357, x: 0, y: 0, width: 640, height: 480 },
          },
        };
      }
      return {
        content: [{ type: "text", text: "App: Atmamis" }],
        _meta: {
          "opencu/app": { displayName: "Atmamis", id: "dev.crosery.herdrpocket.desktop", pid: 502 },
        },
      };
    }),
  });
  pm.bindComputerUseEngine(engine);

  try {
    const first = await engine.act({ agentKey: "host-test/hc:switch", tool: "get_app_state", args: { app: "ProbeWin" } });
    assert.equal(first.ok, true);
    const firstPortalId = first.portalId;
    assert.ok(firstPortalId);
    assert.equal(engine.getSession(first.sessionId)?.windowId, "35357");

    // Switch target app back to legacy alias "Herdr Pocket" (no opencu/window, no screenshot)
    phase = "atmamis";
    const second = await engine.act({
      sessionId: first.sessionId,
      agentKey: "host-test/hc:switch",
      tool: "get_app_state",
      args: { app: "Herdr Pocket" },
    });
    assert.equal(second.ok, true);

    // Stale windowId "35357" MUST already be cleared immediately after app switch!
    assert.notEqual(engine.getSession(first.sessionId)?.windowId, "35357", "stale windowId must be atomically cleared on app switch");
    assert.notEqual(pm.listPortals().find((i) => i.id === firstPortalId)?.windowId, "35357");

    // Stale async write-back from old window MUST be rejected by syncResolvedWindow!
    engine.syncResolvedWindow(first.sessionId, { id: "35357", pid: 501, bundleId: "com.example.probe" }, { targetApp: "ProbeWin", pid: 501 });
    assert.notEqual(engine.getSession(first.sessionId)?.windowId, "35357");

    // Capture resolves new window "41200" and serves frames exclusively from "41200" (zero stale cuLastFrames bleed!)
    const cap = await pm.captureFrame(firstPortalId);
    assert.ok(cap.frame, "must capture fresh frame from newly switched window");
    assert.equal(pm.listPortals().find((i) => i.id === firstPortalId)?.windowId, "41200");
    assert.equal(engine.getSession(first.sessionId)?.windowId, "41200");
    assert.ok(cap.frame.rawBytes && Buffer.from(cap.frame.rawBytes).toString("utf8").startsWith("FRAME-41200-"));
  } finally {
    await engine.shutdown();
    pm.stop();
  }
});

test("T-077 Hostd 4: unresolved OpenCU window surfaces explicit recoverable streamError instead of silent 0-frame loop, and clears on recovery", async () => {
  let availableWins: RemoteWindowInfo[] = [];
  const pm = makePortalManager({
    windows: () => availableWins,
    captureImpl: (wid) => (wid === "55555" ? Buffer.from("RECOVERED-FRAME") : null),
  });
  const engine = new ComputerUseEngine({
    runtimeDeps: {
      platform: "darwin",
      execBin: async () => ({ code: 0, stdout: "opencu 0.9.5", stderr: "" }),
      skipCodesignVerify: true,
    },
    enableMacEventSock: false,
    allowShortTimeoutForTest: true,
    defaultCallTimeoutMs: 5_000,
    spawnOpenCu: () => makeFakeOpenCuChild(() => ({
      content: [{ type: "text", text: "App: MissingApp" }],
      _meta: { "opencu/app": { displayName: "MissingApp", id: "com.example.missing", pid: 777 } },
    })),
  });
  pm.bindComputerUseEngine(engine);

  try {
    const res = await engine.act({ agentKey: "host-test/hc:miss", tool: "get_app_state", args: { app: "MissingApp" } });
    const missPortalId = res.portalId;
    assert.ok(missPortalId);
    assert.equal((await pm.captureFrame(missPortalId)).frame, null);
    assert.equal((await pm.captureFrame(missPortalId)).frame, null);
    const erroredItem = pm.listPortals().find((i) => i.id === missPortalId);
    assert.ok(erroredItem?.streamError && erroredItem.streamError.includes("MissingApp"), "unresolved window must surface explicit streamError");

    // Window appears -> recovers immediately and clears streamError
    availableWins = [{ id: "55555", appName: "MissingApp", title: "Ready", bundleId: "com.example.missing", pid: 777, bounds: { x: 0, y: 0, width: 1000, height: 700 } }];
    const recovered = await pm.captureFrame(missPortalId);
    assert.ok(recovered.frame);
    assert.equal(pm.listPortals().find((i) => i.id === missPortalId)?.streamError, undefined);
  } finally {
    await engine.shutdown();
    pm.stop();
  }
});

test("T-077 Hostd 5: captureFrame falls back to JPEG immediately when H.264 encoder returns null", async () => {
  const pm = makePortalManager({
    windows: () => [{ id: "screen:0", appName: "macOS", title: "Main", isScreen: true, bounds: { x: 0, y: 0, width: 1280, height: 720 } }],
    captureImpl: (_wid, capOpts) => {
      if (capOpts?.preferredVideoCodec) return null; // Simulate VideoToolbox failure
      return Buffer.from("JPEG-FALLBACK-OK");
    },
  });
  try {
    const opened = await pm.openPortal({ kind: "window", windowId: "screen:0", title: "Desktop" });
    const res = await pm.captureFrame(opened.item.id, { preferredVideoCodec: "h264", forceKeyframe: true, skipBase64: true });
    assert.ok(res.frame, "must immediately fall back to JPEG when H.264 capture returns null");
    assert.equal(res.frame.mime, "image/jpeg");
    assert.equal(res.frame.rawBytes ? Buffer.from(res.frame.rawBytes).toString("utf8") : "", "JPEG-FALLBACK-OK");
  } finally {
    pm.stop();
  }
});

test("T-077 Hostd 6: PersistServeChild recovers after transient post-success crash without permanently setting unsupported=true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-persist-serve-"));
  const helperPath = join(dir, "mock-helper.mjs");
  // Serves 1 valid JSON response, then exits immediately on the 2nd request to simulate WindowServer crash.
  writeFileSync(
    helperPath,
    `#!/usr/bin/env node
import readline from "node:readline";
let count = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => {
  count += 1;
  if (count === 1) {
    process.stdout.write(JSON.stringify({ code: 0, stdoutBase64: Buffer.from("ok-frame").toString("base64"), stderr: "dims:640x480" }) + "\\n");
  } else {
    process.exit(1);
  }
});
`,
    { mode: 0o755 },
  );
  const badHelperPath = join(dir, "unsupported-helper.mjs");
  writeFileSync(badHelperPath, `#!/usr/bin/env node\nprocess.exit(2);\n`, { mode: 0o755 });

  const serve = new PersistServeChild("json", [helperPath]);
  const badServe = new PersistServeChild("json", [badHelperPath]);
  try {
    const r1 = await serve.request(process.execPath, ["capture"], 2_000);
    assert.equal(r1?.code, 0);
    assert.equal(r1?.stdout.toString("utf8"), "ok-frame");
    assert.equal(serve.isUnsupported(), false);

    // 2nd call crashes child mid-request -> MUST NOT permanently mark unsupported!
    const r2 = await serve.request(process.execPath, ["capture"], 2_000);
    assert.equal(r2, null);
    assert.equal(serve.isUnsupported(), false, "post-success transient exit must NOT permanently brick PersistServeChild");

    // 3rd call cleanly respawns child and succeeds!
    const r3 = await serve.request(process.execPath, ["capture"], 2_000);
    assert.equal(r3?.code, 0);
    assert.equal(r3?.stdout.toString("utf8"), "ok-frame");

    // Helper that never succeeds once MUST still be marked unsupported cleanly
    const b1 = await badServe.request(process.execPath, ["capture"], 2_000);
    assert.equal(b1, null);
    assert.equal(badServe.isUnsupported(), true);
  } finally {
    serve.dispose();
    badServe.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T-077 Hostd 7: openCuCursor extracts nested point/coordinates/start-end coords so floating PiP cursor moves reliably", () => {
  const session = {
    platform: "macos" as const,
    mode: "background" as const,
    windowBounds: { x: 0, y: 0, width: 1000, height: 500 },
  };
  const normalize = (inp: { x: number; y: number; fromX?: number; fromY?: number; refWidth: number; refHeight: number; op: string; label?: string; at?: number }) => ({
    x: Math.round((inp.x / inp.refWidth) * 1000),
    y: Math.round((inp.y / inp.refHeight) * 1000),
    ...(inp.fromX !== undefined && inp.fromY !== undefined
      ? { fromX: Math.round((inp.fromX / inp.refWidth) * 1000), fromY: Math.round((inp.fromY / inp.refHeight) * 1000) }
      : {}),
    viewportW: 1000,
    viewportH: 1000,
    op: inp.op,
    label: inp.label,
    at: inp.at ?? 1000,
  });

  const c1 = synthesizeOpenCuPreActionCursor({
    session,
    tool: "click",
    args: { point: { x: 250, y: 250 } },
    sanitizeLabel: () => "点击控件",
    normalizeCursor: normalize,
    synthesizeAndroidElement: () => undefined,
    now: 1000,
  });
  assert.equal(c1.cursor?.x, 250);
  assert.equal(c1.cursor?.y, 500);

  const c2 = synthesizeOpenCuPreActionCursor({
    session: { ...session, cursor: c1.cursor },
    tool: "drag",
    args: { start: { x: 100, y: 100 }, end: { x: 800, y: 400 } },
    sanitizeLabel: () => "拖拽滑动",
    normalizeCursor: normalize,
    synthesizeAndroidElement: () => undefined,
    now: 1200,
  });
  assert.equal(c2.cursor?.fromX, 100);
  assert.equal(c2.cursor?.fromY, 200);
  assert.equal(c2.cursor?.x, 800);
  assert.equal(c2.cursor?.y, 800);

  const c3 = synthesizeOpenCuPreActionCursor({
    session,
    tool: "scroll",
    args: { coordinates: [500, 125] },
    sanitizeLabel: () => "滚动页面",
    normalizeCursor: normalize,
    synthesizeAndroidElement: () => undefined,
    now: 1400,
  });
  assert.equal(c3.cursor?.x, 500);
  assert.equal(c3.cursor?.y, 250);
});

test("T-077 Hostd 8: WebRTC control DataChannel arriving already open still subscribes to stateChanged and cleans up on close", async () => {
  const { WebRtcDirectServer } = await import("../src/webrtc.ts");
  const { ChunkedPutManager } = await import("../src/put.ts");
  const { PortalFileTicketStore } = await import("../src/portal/p2pFiles.ts");
  const server = new WebRtcDirectServer({
    hostId: () => "host-rtc",
    onFrame: () => {},
    onClose: () => {},
    chunkedPut: new ChunkedPutManager({
      filesDir: () => tmpdir(),
      putThroughHc: async () => "",
    }),
    portalTickets: new PortalFileTicketStore(),
  });
  let stateCb: ((s: string) => void) | null = null;
  const sent: string[] = [];
  let doneCount = 0;
  let readyCount = 0;
  const fakeDc = {
    label: "hp-rpc",
    readyState: "open",
    bufferedAmount: 0,
    send: (msg: string) => sent.push(msg),
    close: () => {},
    stateChanged: {
      subscribe: (cb: (s: string) => void) => {
        stateCb = cb;
      },
    },
    onMessage: { subscribe: () => {} },
  };
  const active = {
    deviceId: "peer-1",
    pc: { connectionState: "connected", close: () => {} },
    rpcDc: fakeDc,
    fastDc: null,
    bulkDc: null,
    portalDc: null,
    fastRpcIds: new Set<string>(),
    closed: false,
    lastActivityAt: Date.now(),
  };
  (server as unknown as {
    attachControlChannel: (
      active: unknown,
      dc: unknown,
      lane: "rpc",
      touch: () => void,
      onReady: () => void,
      onDone: () => void,
    ) => void;
  }).attachControlChannel(active, fakeDc, "rpc", () => {}, () => {
    readyCount += 1;
  }, () => {
    doneCount += 1;
  });

  // Immediately welcomed AND still subscribed to stateChanged!
  assert.equal(readyCount, 1);
  assert.ok(sent.some((m) => m.includes('"type":"welcome"')), "already-open dc must emit welcome immediately");
  assert.equal(typeof stateCb, "function", "already-open dc must still subscribe to stateChanged");
  assert.equal(doneCount, 0);

  // Transition to closed must fire handleClosed() / onDone() immediately (no 90s zombie DirectPeer)
  (stateCb as unknown as (s: string) => void)("closed");
  assert.equal(doneCount, 1);
  assert.equal(active.rpcDc, null);

  // Idempotent on duplicate close event
  (stateCb as unknown as (s: string) => void)("closed");
  assert.equal(doneCount, 1);
  server.stop();
});

test("T-077 Hostd 9: AI Browser config { keyframe: true } actively delivers a fresh captured frame to subscribed watchers", async () => {
  const pm = makePortalManager({
    windows: () => [],
    captureImpl: () => null,
  });
  const portalId = "ptl-aib-space-1";
  let captureCalls = 0;
  const fakeSession = {
    closed: false,
    onFrame: () => () => {},
    getLatestFrame: () => null,
    updateScreencastConfig: () => {},
    captureOnce: async () => {
      captureCalls += 1;
      return {
        portalId,
        seq: captureCalls,
        mime: "image/jpeg" as const,
        data: TINY_PNG.toString("base64"),
        rawBytes: TINY_PNG,
        width: 1280,
        height: 720,
        at: Date.now(),
      };
    },
  };
  (pm as unknown as { items: Map<string, unknown> }).items.set(portalId, {
    id: portalId,
    hostId: "host-test",
    kind: "browser",
    aiBrowserSpaceId: "space-1",
    title: "AI Browser",
    url: "https://example.com",
    canInteract: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  (pm as unknown as { aiBrowserEngine: unknown }).aiBrowserEngine = {
    getActiveSession: (spaceId: string) => (spaceId === "space-1" ? fakeSession : null),
  };

  const received: PortalStreamEvent[] = [];
  const unsub = pm.subscribe("st-aib-1", { portalId, fps: 15, binaryFrames: true }, (ev) => {
    received.push(ev);
  }, "viewer-1");
  try {
    await pm.sendInput(portalId, { type: "config", keyframe: true }, "viewer-1");
    await new Promise((r) => setTimeout(r, 30));
    const frames = received.filter((e) => e.kind === "portal_frame");
    assert.ok(captureCalls >= 1, "config keyframe must trigger browser captureOnce");
    assert.ok(frames.length >= 1, "captured frame must be actively pushed to watcher");
  } finally {
    unsub();
    pm.stop();
  }
});
