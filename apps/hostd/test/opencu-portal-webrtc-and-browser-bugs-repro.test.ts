/**
 * Permanent regression suite for:
 * - OpenCU `agent_desktop status` JSON parsing (`displayID`, `displayFrame`, `windowID`), settled status text,
 *   zero premature blank portal, and macOS OpenCU `background` `windowId` fallback via `listWindows()`
 * - WebRTC TUN/VPN interface detection (`0.0.0.0` bind instead of pinning `en0`)
 * - `paletteSearch` strict `<= 4` concurrency semaphore under 20 simultaneous callers
 * - `aiBrowserEngine` + `cdpBrowser`: NaN coords, `batch` result forwarding & `??` precedence,
 *   element-targeted `click(button, holdMs)` & `press(keys, holdMs)`, `holdKeys(["Shift", "w"])` modifiers,
 *   `detectAuthGate` blocking coordinate & mutating ops, `actor: "agent"` blocked from `takeover`
 * - `visualGrounding`: pure-blue control detection + Retina 2x button size scaling
 * - `@herdr-pocket/protocol` + mobile `updateChannel`: `applyRows` DoS cap, arbitrary-precision `compareVersions`,
 *   `pickLowestLatency` rejecting negative ms, `selectAndroidReleaseFromGithubList` checking `tagVersion`
 * - `host.ts`: interactive `agent.runtime` capping backfill to 1 page and caching negative/empty todo state
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_TERMINAL_ROWS_LENGTH,
  applyRows,
  compareVersions,
  pickLowestLatency,
  type Agent,
  type ConvEvent,
  type PortalStreamEvent,
} from "@herdr-pocket/protocol";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import { ComputerUseEngine } from "../src/computerUseEngine.ts";
import { Host } from "../src/host.ts";
import { PALETTE_SEARCH_MAX_CONCURRENT, runPaletteSearch } from "../src/paletteSearch.ts";
import { CdpSession } from "../src/portal/cdpBrowser.ts";
import { PortalManager } from "../src/portal/index.ts";
import { UnifloAdapter } from "../src/uniflo.ts";
import { detectContrastLandmarks, encodeRgbaToPng } from "../src/visualGrounding.ts";
import {
  hasTunOrVpnInterface,
  selectSinglePhysicalIceInterfaceAddresses,
} from "../src/webrtc.ts";

// ---------------------------------------------------------------------------
// 1. Protocol & Mobile Invariant Fixes (CE-11a, CE-10a, CE-10b, CE-10c)
// ---------------------------------------------------------------------------

test("CE-11a: applyRows bounds untrusted length (0xffff_ffff) to MAX_TERMINAL_ROWS_LENGTH without OOM", () => {
  const prev = ["line-0", "line-1"];
  const res = applyRows(prev, { length: 0xffff_ffff, set: [[0, "patched"]] });
  assert.equal(res.length, MAX_TERMINAL_ROWS_LENGTH);
  assert.equal(res[0], "patched");
  assert.equal(res[1], "line-1");
  assert.equal(res[res.length - 1], "");
});

test("CE-10a: compareVersions compares huge numeric prereleases and main parts without Infinity-Infinity NaN or MAX_SAFE_INTEGER precision loss", () => {
  const bigA = `1.0.0-alpha.${"9".repeat(400)}`;
  const bigB = `1.0.0-alpha.${"9".repeat(399)}8`;
  const bigC = `1.0.0-alpha.1${"0".repeat(400)}`;
  assert.equal(compareVersions(bigA, bigA), 0);
  assert.equal(compareVersions(bigA, bigB) > 0, true);
  assert.equal(compareVersions(bigB, bigA) < 0, true);
  assert.equal(compareVersions(bigC, bigA) > 0, true);
  assert.equal(Number.isNaN(compareVersions(bigA, bigB)), false);

  // Above Number.MAX_SAFE_INTEGER (9007199254740991) where Number(x) rounds both to 9007199254740992
  assert.equal(compareVersions("1.0.0-beta.9007199254740993", "1.0.0-beta.9007199254740992") > 0, true);
  assert.equal(compareVersions("1.0.0-beta.9007199254740992", "1.0.0-beta.9007199254740993") < 0, true);
  assert.equal(compareVersions("1.0.0-beta.00042", "1.0.0-beta.42"), 0);
});

test("CE-10c: pickLowestLatency rejects negative, NaN, and non-finite latencies", () => {
  const winner = pickLowestLatency(
    [
      { source: "neg", ok: true, ms: -50 },
      { source: "nan", ok: true, ms: Number.NaN },
      { source: "inf", ok: true, ms: Number.POSITIVE_INFINITY },
      { source: "neg-inf", ok: true, ms: Number.NEGATIVE_INFINITY },
      { source: "real-slow", ok: true, ms: 120 },
      { source: "real-fast", ok: true, ms: 40 },
    ],
    ["neg", "real-slow", "real-fast"],
  );
  assert.equal(winner, "real-fast");

  const noneValid = pickLowestLatency([{ source: "neg", ok: true, ms: -1 }], ["neg"]);
  assert.equal(noneValid, undefined);
});

test("Adaptive portal browser frame window expands for binaryFrames streams while keeping legacy non-binary cap", async (t) => {
  const pm = Object.create(PortalManager.prototype) as PortalManager;
  const page = new CdpSession("p-adapt", "tab", "about:blank");
  t.after(() => page.close());
  Object.assign(pm, {
    items: new Map([["p-adapt", { id: "p-adapt", kind: "browser", title: "Test" }]]),
    streamWatchers: new Map(),
    deps: { onPortalEvent() {} },
    stopEgoPage() {},
    ensureWindowDeltaWatcher() {},
    resolveBrowserSession: () => page,
  });

  const sent: number[] = [];
  const off = pm.subscribe(
    "bin-viewer",
    { portalId: "p-adapt", fps: 60, quality: 82, maxWidth: 2560, binaryFrames: true },
    (ev) => {
      if (ev.kind === "portal_frame") sent.push(ev.seq);
    },
    "bin-viewer",
  );
  t.after(off);

  const emit = (seq: number) =>
    (page as unknown as { emitFrame: (f: unknown) => void }).emitFrame({
      portalId: "p-adapt",
      seq,
      mime: "image/jpeg",
      width: 1280,
      height: 720,
      data: "AQ==",
      at: Date.now(),
    });

  emit(1);
  await pm.sendInput("p-adapt", { type: "ack", seq: 1 }, "bin-viewer");
  // With binaryFrames=true, default adaptive window is >= 4 (not stuck at legacy 2)
  for (let seq = 2; seq <= 20; seq += 1) emit(seq);
  assert.ok(sent.length >= 5, `expected adaptive binaryFrames window >= 4 ahead of ack, got sent=${JSON.stringify(sent)}`);
});

// ---------------------------------------------------------------------------
// 2. WebRTC TUN/VPN Detection (Bug #11)
// ---------------------------------------------------------------------------

test("Bug #11: webrtc.ts returns undefined (0.0.0.0 bind) whenever any TUN/VPN or 198.18.* Fake-IP interface exists", () => {
  const cleanMac = {
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    en0: [{ address: "192.168.1.50", family: "IPv4", internal: false }],
  };
  assert.equal(hasTunOrVpnInterface(cleanMac), false);
  assert.deepEqual(selectSinglePhysicalIceInterfaceAddresses(cleanMac), { udp4: "192.168.1.50" });

  const macWithUtunFakeIp = {
    ...cleanMac,
    utun4: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
  };
  assert.equal(hasTunOrVpnInterface(macWithUtunFakeIp), true);
  assert.equal(selectSinglePhysicalIceInterfaceAddresses(macWithUtunFakeIp), undefined);

  const linuxWithWg = {
    eth0: [{ address: "10.0.0.12", family: "IPv4", internal: false }],
    wg0: [{ address: "10.200.0.2", family: "IPv4", internal: false }],
  };
  assert.equal(hasTunOrVpnInterface(linuxWithWg), true);
  assert.equal(selectSinglePhysicalIceInterfaceAddresses(linuxWithWg), undefined);

  const tailscaleHost = {
    en0: [{ address: "192.168.1.50", family: "IPv4", internal: false }],
    tailscale0: [{ address: "100.64.0.9", family: "IPv4", internal: false }],
  };
  assert.equal(hasTunOrVpnInterface(tailscaleHost), true);
  assert.equal(selectSinglePhysicalIceInterfaceAddresses(tailscaleHost), undefined);

  const fakeIpOnBridgeName = {
    en0: [{ address: "192.168.1.50", family: "IPv4", internal: false }],
    tun_proxy0: [{ address: "198.18.12.3", family: "IPv4", internal: false }],
  };
  assert.equal(hasTunOrVpnInterface(fakeIpOnBridgeName), true);
  assert.equal(selectSinglePhysicalIceInterfaceAddresses(fakeIpOnBridgeName), undefined);
});

// ---------------------------------------------------------------------------
// 3. OpenCU `agent_desktop status` & macOS background `windowId` fallback
// ---------------------------------------------------------------------------

function writeStatusMockOpenCuMcp(dir: string): string {
  const scriptPath = join(dir, "mock-opencu-status.mjs");
  writeFileSync(
    scriptPath,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let running = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "mock-opencu", version: "0.9.2" } } }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "agent_desktop", inputSchema: { type: "object" } }, { name: "get_app_state", inputSchema: { type: "object" } }] } }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const { name, arguments: args = {} } = msg.params || {};
    if (name === "agent_desktop") {
      if (args.action === "status") {
        const payload = running
          ? { running: true, displayID: 7, displayFrame: { x: 1920, y: 0, width: 1440, height: 900 }, windowID: 8812 }
          : { running: false };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }) + "\\n");
        return;
      }
      if (args.action === "start") {
        running = true;
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ running: true, displayID: 7, displayFrame: { x: 1920, y: 0, width: 1440, height: 900 }, windowID: 8812 }) }] } }) + "\\n");
        return;
      }
    }
    if (name === "get_app_state") {
      // Simulate macOS background OpenCU omitting _meta["opencu/window"]
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "Safari active" }] } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + "\\n");
  }
});
`,
    "utf8",
  );
  return scriptPath;
}

test("OpenCU agent_desktop status parses displayID/displayFrame/windowID, settles statusText, avoids premature blank portal, and resolves macOS background windowId", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "hp-opencu-status-"));
  const scriptPath = writeStatusMockOpenCuMcp(tmp);
  const events: PortalStreamEvent[] = [];

  const engine = new ComputerUseEngine({
    enableMacEventSock: false,
    spawnOpenCu: () =>
      spawn(process.execPath, [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
      }),
  });

  const portal = new PortalManager({
    hostId: () => "host-mac",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({}),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => true,
    onPortalEvent: (ev) => events.push(ev),
    stateDir: tmp,
    captureDeps: {
      platform: "darwin",
      env: {},
      pathExists: () => false,
      readDir: () => [],
    },
  });
  portal.bindComputerUseEngine(engine);

  t.after(async () => {
    portal.stop();
    await engine.shutdown();
    rmSync(tmp, { recursive: true, force: true });
  });

  // 1. Initial `agent_desktop status` when inactive must settle statusText and NOT open a premature blank portal!
  const inactiveRes = await engine.act({
    tool: "agent_desktop",
    args: { action: "status" },
    agentKey: "host-mac/hc:t1",
  });
  assert.equal(inactiveRes.ok, true);
  assert.equal(engine.getSession(inactiveRes.sessionId)?.statusText, "虚拟桌面未启动");
  assert.equal(
    portal.listPortals().some((p) => p.id === `ptl-cu-${inactiveRes.sessionId}`),
    false,
    "empty inactive agent_desktop status probe must NOT pop open a blank PiP portal",
  );

  // 2. Start virtual desktop, then simulate a fresh session probing `agent_desktop status` while running!
  await engine.act({ tool: "agent_desktop", args: { action: "start" }, sessionId: inactiveRes.sessionId });
  const statusRunning = await engine.act({
    tool: "agent_desktop",
    args: { action: "status" },
    sessionId: inactiveRes.sessionId,
  });
  assert.equal(statusRunning.ok, true);
  const snap = engine.getSession(inactiveRes.sessionId)!;
  assert.equal(snap.mode, "agent-desktop");
  assert.equal(snap.displayId, "7");
  assert.equal(snap.windowId, "display:7");
  assert.equal(snap.statusText, "虚拟桌面已就绪");

  const cuItem = portal.listPortals().find((p) => p.id === `ptl-cu-${inactiveRes.sessionId}`);
  assert.ok(cuItem, "running virtual desktop must publish portal item");
  assert.equal(cuItem.windowId, "display:7");

  // 3. macOS OpenCU background session without `_meta["opencu/window"]` resolves windowId via osCapture.listWindows()
  const bgRes = await engine.act({
    tool: "get_app_state",
    args: { app: "Safari" },
    agentKey: "host-mac/hc:t2",
  });
  assert.equal(bgRes.ok, true);
  const bgPortalId = `ptl-cu-${bgRes.sessionId}`;
  const bgItem = portal.listPortals().find((p) => p.id === bgPortalId);
  assert.ok(bgItem);
  assert.equal(bgItem.windowId, undefined);
  // Ensure macOS platform on the item even if test runs on Linux CI
  bgItem.computerUse = { ...bgItem.computerUse!, platform: "macos", mode: "background", targetApp: "Safari" };

  let capturedWinId: string | null = null;
  Object.assign(portal.capture, {
    listWindows: async () => [
      { id: "9901", appName: "Safari", title: "Docs", isScreen: false, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
    ],
    captureWindow: async (winId: string) => {
      capturedWinId = winId;
      return { mime: "image/jpeg" as const, data: "AQID", width: 1440, height: 900 };
    },
  });

  const cap = await portal.captureFrame(bgPortalId);
  assert.equal(capturedWinId, "9901", "macOS background OpenCU must resolve Safari windowId from listWindows()");
  assert.ok(cap.frame, "captureFrame must return a real frame once targetApp windowId is resolved");
  assert.equal(bgItem.windowId, "9901");
});

// ---------------------------------------------------------------------------
// 4. paletteSearch Strict Semaphore Concurrency <= 4 (CE-07a)
// ---------------------------------------------------------------------------

test("CE-07a: paletteSearch enforces strict active concurrency <= PALETTE_SEARCH_MAX_CONCURRENT under 20 concurrent callers", async () => {
  let inflight = 0;
  let peak = 0;
  const jobs = Array.from({ length: 20 }, (_, i) =>
    runPaletteSearch({
      q: `needle-${i}`,
      scope: "content",
      roots: [],
      liveTranscripts: [],
      liveBySessionKey: new Map(),
      tools: { fd: null, fzf: null, rg: null },
      unifloSearch: async () => {
        inflight += 1;
        if (inflight > peak) peak = inflight;
        await new Promise((r) => setTimeout(r, 15));
        inflight -= 1;
        return { total: 0, results: [] };
      },
    }),
  );
  await Promise.all(jobs);
  assert.ok(
    peak <= PALETTE_SEARCH_MAX_CONCURRENT,
    `paletteSearch peak concurrency ${peak} exceeded PALETTE_SEARCH_MAX_CONCURRENT (${PALETTE_SEARCH_MAX_CONCURRENT})`,
  );
  assert.equal(peak, PALETTE_SEARCH_MAX_CONCURRENT, "semaphore should still utilize all 4 available slots");
});

// ---------------------------------------------------------------------------
// 5. aiBrowserEngine & cdpBrowser Fixes (CE-04a, CE-05a, CE-05b, Bugs #12-#15)
// ---------------------------------------------------------------------------

function makeSolidPng(width: number, height: number, r: number, g: number, b: number): string {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return encodeRgbaToPng(rgba, width, height).toString("base64");
}

function makeBrowserFixture(opts: { authGate?: string | null; pngB64?: string } = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let authGate = opts.authGate ?? null;
  let pngB64 = opts.pngB64 ?? makeSolidPng(64, 64, 10, 20, 30);
  const sess = {
    url: "https://app.example.test/home",
    title: "Test App",
    viewportW: 1280,
    viewportH: 720,
    closed: false,
    getDialog: () => null,
    getNetworkSeq: () => 0,
    getNetworkSinceSeq: () => [],
    getPageEvents: () => [],
    getFrameSeq: () => 1,
    refreshNavState: async () => undefined,
    captureOnce: async () => undefined,
    capturePng: async () => pngB64,
    setCursorOverlay: () => undefined,
    hoverPoint: async (x: number, y: number) => {
      calls.push({ method: "hoverPoint", args: [x, y] });
    },
    clickPoint: async (x: number, y: number, clickOpts?: unknown) => {
      calls.push({ method: "clickPoint", args: [x, y, clickOpts] });
    },
    dragPoints: async (x1: number, y1: number, x2: number, y2: number, steps?: number, dragOpts?: unknown) => {
      calls.push({ method: "dragPoints", args: [x1, y1, x2, y2, steps, dragOpts] });
    },
    wheelAt: async (x: number, y: number, dx: number, dy: number) => {
      calls.push({ method: "wheelAt", args: [x, y, dx, dy] });
    },
    pressKey: async (chord: string) => {
      calls.push({ method: "pressKey", args: [chord] });
    },
    holdKeys: async (chords: string[], holdMs: number) => {
      calls.push({ method: "holdKeys", args: [chords, holdMs] });
    },
    keyHalf: async (kind: "down" | "up", chord: string) => {
      calls.push({ method: "keyHalf", args: [kind, chord] });
    },
    mouseButton: async (kind: "down" | "up", x: number, y: number, button?: string) => {
      calls.push({ method: "mouseButton", args: [kind, x, y, button] });
    },
    evalJson: async (expr: string) => {
      if (expr.includes(".detectAuthGate()")) return authGate;
      if (expr.includes(".locateForAction(")) {
        return { found: true, x: 320, y: 240, viewportW: 1280, viewportH: 720, label: "Submit" };
      }
      if (expr.includes(".selectOption(")) {
        return { ok: true, value: "opt-a", x: 100, y: 100 };
      }
      if (expr.includes(".beginScroll(")) return 0;
      if (expr.includes(".finishScroll(")) return { beforeY: 0, afterY: 120, moved: true };
      return null;
    },
  };
  const engine = new AiBrowserEngine({} as never);
  const space = {
    id: "ai-repro",
    portalId: "ptl-aib-ai-repro",
    activePage: "p1",
    ownership: "agentWorking",
    agentKey: "agent-1",
    ownerAgentId: "agent-1",
    revision: 0,
    updatedAt: Date.now(),
    pool: new Map([["ptl-aib-ai-repro", sess]]),
    pages: [
      {
        label: "p1",
        targetId: "t1",
        portalKey: "ptl-aib-ai-repro",
        url: sess.url,
        title: sess.title,
        documentGeneration: 0,
        openedAt: Date.now(),
      },
    ],
    timeline: [],
  };
  (engine as unknown as { spaces: Map<string, unknown> }).spaces.set("ai-repro", space);
  return {
    engine,
    sess,
    space,
    calls,
    setAuthGate: (v: string | null) => {
      authGate = v;
    },
    setPng: (b64: string) => {
      pngB64 = b64;
    },
  };
}

test("CE-04a & Bug #15: aiBrowserEngine rejects NaN coords and routes scroll/visual_diff through resolveActionPoint", async () => {
  const fx = makeBrowserFixture();

  await assert.rejects(
    () => fx.engine.act({ spaceId: "ai-repro", op: "click", x: Number.NaN, y: 100, actor: "agent", agentKey: "agent-1" }),
    /无效坐标/,
  );
  await assert.rejects(
    () => fx.engine.act({ spaceId: "ai-repro", op: "scroll", x: Number.NaN, y: 50, deltaY: 200, actor: "agent", agentKey: "agent-1" }),
    /无效坐标/,
  );
  await assert.rejects(
    () => fx.engine.act({ spaceId: "ai-repro", op: "visual_diff", x: Number.POSITIVE_INFINITY, y: 50, actor: "agent", agentKey: "agent-1" }),
    /无效坐标/,
  );

  // scroll with norm1000 maps (500, 500) -> (640, 360)
  const scr = await fx.engine.act({
    spaceId: "ai-repro",
    op: "scroll",
    x: 500,
    y: 500,
    coordSpace: "norm1000",
    deltaY: 240,
    actor: "agent",
    agentKey: "agent-1",
  });
  assert.equal(scr.ok, true);
  assert.deepEqual(fx.calls.at(-1), { method: "wheelAt", args: [640, 360, 0, 240] });

  // Boundary CSS x === vw (1280) is outOfBounds and clamped to 1279
  const edgeClick = await fx.engine.act({
    spaceId: "ai-repro",
    op: "click",
    x: 1280,
    y: 720,
    actor: "agent",
    agentKey: "agent-1",
  });
  assert.equal(edgeClick.ok, true);
  assert.equal(edgeClick.resolvedPoint?.outOfBounds, true);
  assert.equal(edgeClick.resolvedPoint?.x, 1279);
  assert.equal(edgeClick.resolvedPoint?.y, 719);
});

test("Bug #12: element-targeted click forwards button & holdMs, and element-targeted press forwards keys & holdMs", async () => {
  const fx = makeBrowserFixture();

  const clk = await fx.engine.act({
    spaceId: "ai-repro",
    op: "click",
    target: "@e1",
    button: "right",
    holdMs: 250,
    actor: "agent",
    agentKey: "agent-1",
  });
  assert.equal(clk.ok, true);
  assert.deepEqual(fx.calls.at(-1), {
    method: "clickPoint",
    args: [320, 240, { button: "right", clickCount: 1, holdMs: 250 }],
  });

  const prs = await fx.engine.act({
    spaceId: "ai-repro",
    op: "press",
    target: "@e1",
    keys: ["Shift", "w"],
    holdMs: 180,
    actor: "agent",
    agentKey: "agent-1",
  });
  assert.equal(prs.ok, true);
  assert.deepEqual(fx.calls.at(-1), {
    method: "holdKeys",
    args: [["Shift", "w"], 180],
  });
});

test("Bug #13: CdpSession.holdKeys propagates active Shift modifier bitmask into w keyDown and keyUp", async () => {
  const cdpEvents: Array<{ method: string; params: Record<string, unknown> }> = [];
  const sess = new CdpSession("p1", "tab1", "https://example.test");
  (sess as unknown as { cdp: (m: string, p: Record<string, unknown>) => Promise<unknown> }).cdp = async (
    method,
    params,
  ) => {
    cdpEvents.push({ method, params });
    return {};
  };

  await sess.holdKeys(["Shift", "w"], 20);
  const wDown = cdpEvents.find((e) => e.params.key === "w" && e.params.type === "keyDown");
  const wUp = cdpEvents.find((e) => e.params.key === "w" && e.params.type === "keyUp");
  const shiftUp = cdpEvents.find((e) => e.params.key === "Shift" && e.params.type === "keyUp");
  assert.ok(wDown && wUp && shiftUp);
  assert.equal(wDown.params.modifiers, 8, "w keyDown must carry Shift modifier bitmask (8)");
  assert.equal(wUp.params.modifiers, 8, "w keyUp must carry Shift modifier bitmask (8) while Shift is still held");
  assert.equal(shiftUp.params.modifiers, 0, "final Shift keyUp must have modifiers=0");
});

test("Bug #14: op=batch forwards visualDiff, visualTags, screenshotBase64, resolvedPoint, viewport, and zero revision/documentGeneration", async () => {
  const fx = makeBrowserFixture();

  const res = await fx.engine.act({
    spaceId: "ai-repro",
    op: "batch",
    actor: "agent",
    agentKey: "agent-1",
    actions: [{ op: "visual_tags" }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.revision, 0, "revision: 0 must not be dropped by broken ?? precedence");
  assert.equal(res.documentGeneration, 0, "documentGeneration: 0 must not be dropped by broken ?? precedence");
  assert.ok(res.visualDiff, "batch must forward visualDiff from lastResult");
  assert.ok(Array.isArray(res.visualTags), "batch must forward visualTags from lastResult");
  assert.ok(res.screenshotBase64 && res.screenshotBase64.length > 20, "batch must forward screenshotBase64");

  const clickBatch = await fx.engine.act({
    spaceId: "ai-repro",
    op: "batch",
    actor: "agent",
    agentKey: "agent-1",
    actions: [{ op: "click", x: 200, y: 150 }],
  });
  assert.equal(clickBatch.ok, true);
  assert.deepEqual(clickBatch.resolvedPoint, { x: 200, y: 150, coordSpace: "css" });
  assert.deepEqual(clickBatch.viewport, { width: 1280, height: 720 });
});

test("CE-05a: detectAuthGate blocks raw coordinate click and other mutating agent ops with ZERO input dispatched", async () => {
  const fx = makeBrowserFixture({ authGate: "检测到登录/验证码页面，请人工处理" });

  for (const req of [
    { op: "click" as const, x: 500, y: 400 },
    { op: "dblclick" as const, x: 500, y: 400 },
    { op: "drag" as const, x: 100, y: 100, toX: 200, toY: 200 },
    { op: "press" as const, key: "Enter" },
    { op: "key_down" as const, key: "Space" },
    { op: "mouse_down" as const, x: 100, y: 100 },
    { op: "select" as const, target: "@e1", value: "opt-a" },
  ]) {
    fx.space.ownership = "agentWorking";
    const res = await fx.engine.act({
      spaceId: "ai-repro",
      actor: "agent",
      agentKey: "agent-1",
      ...req,
    });
    assert.equal(res.ok, false, `op=${req.op} must be blocked by auth gate`);
    assert.equal(res.ownership, "agentHandoff", `op=${req.op} must hand off to user`);
  }
  assert.equal(fx.calls.length, 0, "ZERO CDP input calls may execute while detectAuthGate is active");
});

test("CE-05b: actor=agent is blocked from op=takeover (even owning agent) while actor=user succeeds", async () => {
  const fx = makeBrowserFixture();

  const agentTakeover = await fx.engine.act({
    spaceId: "ai-repro",
    op: "takeover",
    actor: "agent",
    agentKey: "agent-1",
  });
  assert.equal(agentTakeover.ok, false);
  assert.equal(fx.space.ownership, "agentWorking");

  const userTakeover = await fx.engine.act({
    spaceId: "ai-repro",
    op: "takeover",
    actor: "user",
  });
  assert.equal(userTakeover.ok, true);
  assert.equal(userTakeover.ownership, "user");
});

// ---------------------------------------------------------------------------
// 6. visualGrounding Fixes (Bug #16: pure-blue controls + Retina 2x button cap)
// ---------------------------------------------------------------------------

test("Bug #16: visualGrounding detects pure-blue controls and scales max landmark bounds on Retina 2x screenshots", () => {
  // 1. Pure-blue buttons on dark background (R and G identical to background; ONLY B differs!)
  const w1 = 640;
  const h1 = 400;
  const rgbaBlue = new Uint8Array(w1 * h1 * 4);
  for (let i = 0; i < w1 * h1; i += 1) {
    rgbaBlue[i * 4] = 20;
    rgbaBlue[i * 4 + 1] = 20;
    rgbaBlue[i * 4 + 2] = 20;
    rgbaBlue[i * 4 + 3] = 255;
  }
  const drawBlueButton = (x0: number, y0: number, bw: number, bh: number) => {
    for (let y = y0; y < y0 + bh; y += 1) {
      for (let x = x0; x < x0 + bw; x += 1) {
        const o = (y * w1 + x) * 4;
        // Same R=20, G=20; alternating pure-blue stripes for button + glyph edges
        rgbaBlue[o + 2] = (x - x0) % 4 < 2 ? 230 : 90;
      }
    }
  };
  drawBlueButton(80, 100, 120, 24);
  drawBlueButton(260, 100, 120, 24);

  const blueRes = detectContrastLandmarks(rgbaBlue, w1, h1);
  assert.equal(blueRes.tags.length, 2, `expected 2 pure-blue landmarks, got ${blueRes.tags.length}`);

  // 2. Retina 2x screenshot (2560x1440): 24px CSS buttons are 48px physical px tall (> old 36px cap!)
  const w2 = 2560;
  const h2 = 1440;
  const rgbaRetina = new Uint8Array(w2 * h2 * 4);
  for (let i = 0; i < w2 * h2; i += 1) {
    rgbaRetina[i * 4] = 18;
    rgbaRetina[i * 4 + 1] = 22;
    rgbaRetina[i * 4 + 2] = 34;
    rgbaRetina[i * 4 + 3] = 255;
  }
  const drawRetinaButton = (x0: number, y0: number, bw: number, bh: number) => {
    for (let y = y0; y < y0 + bh; y += 1) {
      for (let x = x0; x < x0 + bw; x += 1) {
        const o = (y * w2 + x) * 4;
        const stripe = (x - x0) % 10 < 5;
        rgbaRetina[o] = stripe ? 240 : 40;
        rgbaRetina[o + 1] = stripe ? 245 : 120;
        rgbaRetina[o + 2] = stripe ? 255 : 220;
      }
    }
  };
  drawRetinaButton(200, 300, 320, 56);
  drawRetinaButton(700, 300, 320, 56);

  const retinaRes = detectContrastLandmarks(rgbaRetina, w2, h2);
  assert.equal(retinaRes.tags.length, 2, `expected 2 Retina 2x landmarks (56px tall), got ${retinaRes.tags.length}`);
});

// ---------------------------------------------------------------------------
// 7. Hostd interactive `agent.runtime` todo backfill cap & empty-todo negative cache
// ---------------------------------------------------------------------------

test("Hostd interactive agent.runtime caps history backfill to 1 page and caches empty todo state across repeated polls", async (t) => {
  const host = new Host({
    config: { deviceId: "d", name: "test", server: "http://127.0.0.1:9", token: "t" },
    autoStartUniflo: false,
    autoUpgrade: false,
    directBootstrapPath: null,
    log() {},
  });
  t.after(() => host.stop());
  host.uniflo = new UnifloAdapter("http://127.0.0.1:9");
  host.sources = ["uniflo"];
  const key = "codex:zero-todos";
  const agent: Agent = {
    key: "d/hc:t1",
    deviceId: "d",
    source: "hc",
    localId: "t1",
    harness: "codex",
    status: "idle",
    isShell: false,
    sessionKey: key,
    updatedAt: 1,
  };
  host.agents = [agent];

  const reads: Array<string | null> = [];
  const adapter = host.uniflo as unknown as {
    get(path: string): Promise<unknown>;
    eventsCache: Map<string, { at: number }>;
  };
  adapter.get = async (path: string) => {
    const url = new URL(path, "http://127.0.0.1");
    const before = url.searchParams.get("before");
    reads.push(before);
    const end = before == null ? 3001 : Number(before);
    const events: ConvEvent[] = Array.from({ length: 300 }, (_, i) => ({
      kind: "assistant_message",
      session: key,
      id: `e${end - 300 + i}`,
      pos: String(end - 300 + i),
      ts: end - 300 + i,
      text: "filler",
    }));
    return { events, next_before: end > 301 ? end - 300 : null };
  };

  const handlers = (host as unknown as { handlers: Record<string, (p: unknown) => Promise<unknown>> }).handlers;
  const runtimeReads = (host as unknown as { runtimeReads: { clear(): void } }).runtimeReads;

  // First interactive agent.runtime call: head + AT MOST 1 backfill page (2 total reads, NOT 9!)
  await handlers["agent.runtime"]!({ agent: agent.key });
  assert.deepEqual(reads, [null, "2701"], `interactive agent.runtime must cap backfill to 1 page, got ${JSON.stringify(reads)}`);

  // Expire caches and poll interactive agent.runtime again with unchanged head -> negative cache skips backfill completely!
  reads.length = 0;
  runtimeReads.clear();
  for (const entry of adapter.eventsCache.values()) entry.at = -Infinity;
  await handlers["agent.runtime"]!({ agent: agent.key });
  assert.deepEqual(reads, [null], `cached empty interactive todo must skip backfill on unchanged head, got ${JSON.stringify(reads)}`);
});
