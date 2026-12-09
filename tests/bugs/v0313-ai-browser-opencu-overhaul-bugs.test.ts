/**
 * Permanent regression & adversarial chaos suite for v0.3.13-beta.3:
 * - Pillar 1: OpenCU macOS Portal read-only local policy, controlEpoch fencing, canonical Retina geometry,
 *   zero magic 1280x800 image fallback, and zero unbound window-scoped escalation to "screen:0".
 * - Pillar 2: Document-generation aware 3-state waitForLoadState (0ms already-loaded, strict timeout/close rejection,
 *   WebSocket/SSE-exempt networkidle) & versioned scriptApi: "v2" strict BrowserActionError + tryClick/tryFill.
 * - Pillar 3: Isolated dedicated persistent work profiles, auth: "required" readiness barrier,
 *   and private auth handoff blackout (frames, previews, network bodies, headers).
 * - Pillar 4: High-SNR compact snapshot() (container headers, sanitized short href, canvas WxH, unlabeled buttons)
 *   & on-demand describe(@eN).
 * - Pillar 5: Async spectator-only capture on navigate/reload, one-shot unused-only ephemeral standby pool,
 *   same-version screenshot coalescing + JPEG preview, and action-correlated evidence timeline + network filters.
 * - Pillar 6: Anti-false-positive update_steps / checklist confirmation guard across protocol, hostd, desktop & mobile,
 *   and zero-spike findCatalogMatch performance stability.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { WebSocketServer } from "../../apps/hostd/node_modules/ws/wrapper.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-v0313-stub:tauri", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-v0313-stub:asset", shortCircuit: true };
    }
    if (context.parentURL?.startsWith("file://") && context.parentURL.includes("/apps/desktop/src/")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      if (specifier.startsWith(".")) {
        for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const cand = path.resolve(parentDir, specifier + ext);
          try {
            if (statSync(cand).isFile()) return { url: pathToFileURL(cand).href, shortCircuit: true };
          } catch {
            // continue
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-v0313-stub:tauri") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const invoke = async () => null; export const listen = async () => () => {};",
      };
    }
    if (url === "herdr-v0313-stub:asset") {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.startsWith("file://") && (url.endsWith(".tsx") || (url.endsWith(".ts") && url.includes("/apps/desktop/src/")))) {
      const filePath = fileURLToPath(url);
      const src = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(src, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const protocol = await import("../../packages/protocol/src/index.ts");
const { detectImageDimensions, ComputerUseEngine } = await import("../../apps/hostd/src/computerUseEngine.ts");
const { PortalManager } = await import("../../apps/hostd/src/portal/index.ts");
const { CdpBrowserPool, CdpSession, NETWORK_IDLE_QUIET_MS, sanitizeNetworkUrl } = await import(
  "../../apps/hostd/src/portal/cdpBrowser.ts"
);
const { AiBrowserEngine, BrowserActionError, buildPageHelperBootstrap, sanitizeWorkProfileId } = await import(
  "../../apps/hostd/src/aiBrowserEngine.ts"
);
const { findCatalogMatch } = await import("../../apps/hostd/src/models.ts");
const { detectScreenInteraction } = await import("../../apps/hostd/src/hc.ts");
const desktopAsk = await import(pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/askQuestion.ts")).href);
const mobileChoices = await import("../../apps/mobile/src/lib/choices.ts");
const portalClient = await import(pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/portalClient.ts")).href);

function readRepo(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

function makePngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpegBuffer(width: number, height: number): Buffer {
  // Minimal SOI + SOF0 segment with exact height/width
  const buf = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length = 11
    0x08, // precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
  return buf;
}

// ---------------------------------------------------------------------------
// Pillar 1: OpenCU macOS Portal Hardening
// ---------------------------------------------------------------------------

describe("BUG-AIB-01: OpenCU macOS Portal read-only local default, controlEpoch fencing, Retina geometry & zero magic dims", () => {
  test("resolvePortalLocalControlPolicy defaults local physical macOS windows to read-only view while keeping remote/Android/agent-desktop interactive", () => {
    const localMacPhysical = portalClient.resolvePortalLocalControlPolicy({
      isRemoteHost: false,
      item: {
        id: "ptl-cu-1",
        hostId: "mac-1",
        kind: "window",
        title: "Notes",
        createdAt: 1,
        updatedAt: 1,
        computerUse: { sessionId: "cu-1", platform: "macos", mode: "background", ownership: "user" },
      },
    });
    assert.equal(localMacPhysical.isLocalPhysicalWindow, true);
    assert.equal(localMacPhysical.defaultControlMode, "view");

    const remoteMac = portalClient.resolvePortalLocalControlPolicy({
      isRemoteHost: true,
      item: {
        id: "ptl-cu-1",
        hostId: "mac-2",
        kind: "window",
        title: "Notes",
        createdAt: 1,
        updatedAt: 1,
        computerUse: { sessionId: "cu-1", platform: "macos", mode: "background", ownership: "user" },
      },
    });
    assert.equal(remoteMac.isLocalPhysicalWindow, false);
    assert.equal(remoteMac.defaultControlMode, "pointer");

    const localAndroid = portalClient.resolvePortalLocalControlPolicy({
      isRemoteHost: false,
      item: {
        id: "ptl-cu-2",
        hostId: "mac-1",
        kind: "window",
        title: "Android",
        createdAt: 1,
        updatedAt: 1,
        computerUse: { sessionId: "cu-2", platform: "android", mode: "device", ownership: "user" },
      },
    });
    assert.equal(localAndroid.isLocalPhysicalWindow, false);
    assert.equal(localAndroid.defaultControlMode, "pointer");

    const localVirtualDesktop = portalClient.resolvePortalLocalControlPolicy({
      isRemoteHost: false,
      item: {
        id: "ptl-cu-3",
        hostId: "mac-1",
        kind: "window",
        title: "Virtual Desktop",
        createdAt: 1,
        updatedAt: 1,
        computerUse: { sessionId: "cu-3", platform: "macos", mode: "agent-desktop", ownership: "user" },
      },
    });
    assert.equal(localVirtualDesktop.isLocalPhysicalWindow, false);
    assert.equal(localVirtualDesktop.defaultControlMode, "pointer");

    // Source guardrails: PortalTabPane & PortalRemoteStage use policy + canonical geometry
    const tabSrc = readRepo("apps/desktop/src/components/PortalTabPane.tsx");
    assert.match(tabSrc, /resolvePortalLocalControlPolicy/);
    assert.match(tabSrc, /本机只读/);
    const stageSrc = readRepo("apps/desktop/src/components/PortalRemoteStage.tsx");
    assert.match(stageSrc, /incoming\.logicalWidth \* scaleFactor/);
  });

  test("detectImageDimensions parses real PNG/JPEG and returns null on corrupt/empty buffers (NEVER magic 1280x800)", () => {
    assert.deepEqual(detectImageDimensions(makePngBuffer(1440, 900)), { width: 1440, height: 900 });
    assert.deepEqual(detectImageDimensions(makeJpegBuffer(1280, 936)), { width: 1280, height: 936 });
    assert.equal(detectImageDimensions(Buffer.alloc(0)), null);
    assert.equal(detectImageDimensions(Buffer.from("not-an-image")), null);
    assert.equal(detectImageDimensions(makePngBuffer(0, 900)), null);
    assert.equal(detectImageDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null);
  });

  test("ComputerUseEngine refuses screen:0 escalation for unbound window-scoped desktop sessions & emits zero guessed cursor when dims unknown", async () => {
    const engine = new ComputerUseEngine({ enableMacEventSock: false });
    const fakeSess = {
      sessionId: "cu-unbound-1",
      sessionKey: "cu-unbound-1",
      portalId: "ptl-cu-cu-unbound-1",
      platform: "macos" as const,
      mode: "background" as const,
      ownership: "user" as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pendingCalls: new Map(),
      // windowId intentionally undefined & lastFrameDims intentionally undefined
    };
    const engineInternals = engine as unknown as {
      sessions: Map<string, unknown>;
      sessionsById: Map<string, unknown>;
    };
    engineInternals.sessions.set(fakeSess.sessionId, fakeSess);
    engineInternals.sessionsById.set(fakeSess.sessionId, fakeSess);

    // Must throw instead of returning targetWindowId: "screen:0"
    await assert.rejects(
      () => engine.dispatchPortalInput(fakeSess.sessionId, { type: "pointer", action: "click", nx: 0.5, ny: 0.5 }),
      /目标窗口未绑定.*整屏/,
    );

    // Pre-action cursor synthesis with unknown geometry must emit statusText only (NO guessed cursor coordinates)
    const synthesize = (
      engine as unknown as {
        synthesizePreActionCursor: (sess: typeof fakeSess, tool: string, args: Record<string, unknown>) => void;
      }
    ).synthesizePreActionCursor.bind(engine);
    synthesize(fakeSess, "click", { x: 320, y: 240 });
    assert.equal((fakeSess as { cursor?: unknown }).cursor, undefined, "must never synthesize guessed cursor when dims are unknown");
    await engine.shutdown();
  });

  test("PortalManager fences stale queued pointer moves via controlEpoch, keeps canonical Retina geometry across 2x/1x frames, and serves fresh OpenCU frame as single producer", async () => {
    const tmp = mkdtempSync(joinTmp("hp-cu-portal-"));
    const injected: Array<{ win: string; action: string }> = [];
    let captureCount = 0;
    let releaseFirstInject!: () => void;
    const firstInjectBarrier = new Promise<void>((r) => {
      releaseFirstInject = r;
    });

    const portal = new PortalManager({
      hostId: () => "mac-local",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: () => {},
      stateDir: tmp,
    });

    // Stub OS capture driver so we can deterministically control async inject & 1x capture responses
    const capDriver = (portal as unknown as {
      capture: {
        injectInput: (win: string, input: { type: string; action?: string }) => Promise<void>;
        captureWindow: (win: string) => Promise<{ mime: "image/jpeg"; data: string; width: number; height: number } | null>;
        checkPermissionNote: () => Promise<string | null>;
      };
    }).capture;
    capDriver.injectInput = async (win, input) => {
      injected.push({ win, action: input.action ?? input.type });
      if (injected.length === 1) await firstInjectBarrier;
    };
    capDriver.captureWindow = async () => {
      captureCount += 1;
      return { mime: "image/jpeg", data: "ZmFrZQ==", width: 640, height: 468 };
    };
    capDriver.checkPermissionNote = async () => null;

    const fakeEngine = {
      setHooks: () => {},
      dispatchPortalInput: async () => ({ handled: false, targetWindowId: "win-101" }),
      captureAndroidFrame: async () => null,
    };
    let hooks!: {
      onSessionChanged: (snap: Record<string, unknown>) => void;
      onSessionFrame: (sid: string, frame: { mime: "image/png"; data: string; width: number; height: number; at: number }) => void;
      onSessionClosed: (sid: string) => void;
    };
    fakeEngine.setHooks = (h: typeof hooks) => {
      hooks = h;
    };
    portal.bindComputerUseEngine(fakeEngine as never);

    try {
      const now = Date.now();
      hooks.onSessionChanged({
        sessionId: "s1",
        portalId: "ptl-cu-s1",
        platform: "macos",
        mode: "background",
        ownership: "user",
        targetApp: "Notes",
        windowId: "win-101",
        createdAt: now,
        updatedAt: now,
        upstreamVersion: "0.1.0",
        upstreamRepoUrl: "https://example.invalid/opencu",
      });

      // Push 2x Retina frame from OpenCU (1280x936 -> logical 640x468 @ 2x)
      hooks.onSessionFrame("s1", {
        mime: "image/png",
        data: makePngBuffer(1280, 936).toString("base64"),
        width: 1280,
        height: 936,
        at: Date.now(),
      });

      // Single primary producer: captureFrame must serve fresh OpenCU frame without invoking osCapture
      const freshCap = await portal.captureFrame("ptl-cu-s1");
      assert.equal(captureCount, 0, "fresh OpenCU frame must suppress redundant osCapture poll");
      assert.equal(freshCap.frame?.width, 1280);
      assert.equal(freshCap.frame?.logicalWidth, 640);
      assert.equal(freshCap.frame?.displayScale, 2);

      // Simulate stale OpenCU frame so osCapture runs and returns 1x 640x468: canonical item dims MUST stay 1280x936 (no 50% zoom drop!)
      const lastMap = (portal as unknown as { cuLastFrames: Map<string, { at: number }> }).cuLastFrames;
      lastMap.get("ptl-cu-s1")!.at = Date.now() - 10_000;
      const osCap = await portal.captureFrame("ptl-cu-s1");
      assert.equal(captureCount, 1);
      assert.equal(osCap.frame?.logicalWidth, 640);
      assert.equal(osCap.frame?.displayScale, 2);
      const itemAfter1x = portal.listPortals().find((p) => p.id === "ptl-cu-s1")!;
      assert.equal(itemAfter1x.width, 1280, "1x fallback frame must NOT halve canonical Retina stage width");
      assert.equal(itemAfter1x.height, 936, "1x fallback frame must NOT halve canonical Retina stage height");

      // controlEpoch fencing: start move #1 (in flight), queue move #2, then hand back to AI before move #1 finishes -> move #2 MUST be fenced!
      const move1Promise = portal.sendInput("ptl-cu-s1", { type: "pointer", action: "move", nx: 0.2, ny: 0.2 });
      await portal.sendInput("ptl-cu-s1", { type: "pointer", action: "move", nx: 0.8, ny: 0.8 });
      const epochBefore = portal.listPortals().find((p) => p.id === "ptl-cu-s1")!.controlEpoch!;
      hooks.onSessionChanged({
        sessionId: "s1",
        portalId: "ptl-cu-s1",
        platform: "macos",
        mode: "background",
        ownership: "agentWorking",
        targetApp: "Notes",
        windowId: "win-101",
        createdAt: now,
        updatedAt: Date.now(),
        upstreamVersion: "0.1.0",
        upstreamRepoUrl: "https://example.invalid/opencu",
      });
      const epochAfter = portal.listPortals().find((p) => p.id === "ptl-cu-s1")!.controlEpoch!;
      assert.ok(epochAfter > epochBefore, "ownership transition must bump controlEpoch");
      releaseFirstInject();
      await move1Promise;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(injected.length, 1, "queued human pointer move MUST be fenced after handback to AI");

      // Real window switch (win-101 -> win-202) MUST bump geometryEpoch and invalidate stale cuLastFrames
      const geomBefore = portal.listPortals().find((p) => p.id === "ptl-cu-s1")!.geometryEpoch!;
      hooks.onSessionChanged({
        sessionId: "s1",
        portalId: "ptl-cu-s1",
        platform: "macos",
        mode: "background",
        ownership: "agentWorking",
        targetApp: "Notes",
        windowId: "win-202",
        createdAt: now,
        updatedAt: Date.now(),
        upstreamVersion: "0.1.0",
        upstreamRepoUrl: "https://example.invalid/opencu",
      });
      const geomAfter = portal.listPortals().find((p) => p.id === "ptl-cu-s1")!.geometryEpoch!;
      assert.ok(geomAfter > geomBefore, "switching bound windowId must bump geometryEpoch");
      assert.equal(lastMap.has("ptl-cu-s1"), false, "switching bound windowId must clear stale cuLastFrames");
    } finally {
      portal.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Pillar 2 & 5 (CDP Session): waitForLoadState, async capture, coalescing, blackout, network filters
// ---------------------------------------------------------------------------

describe("BUG-AIB-02/03/05: Real CdpSession waitForLoadState, async spectator capture, screenshot coalescing & auth blackout", () => {
  test("waitForLoadState returns 0ms when already loaded, rejects on timeout/close, excludes WebSocket & SSE from networkidle, and decouples navigation from synchronous screenshot capture", async () => {
    let readyState = "complete";
    let screenshotCalls = 0;
    const cdpLog: string[] = [];
    let activeSocket: { send: (data: string) => void } | null = null;

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;

    wss.on("connection", (ws) => {
      activeSocket = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        cdpLog.push(msg.method);
        if (msg.method === "Page.captureScreenshot") {
          screenshotCalls += 1;
          setTimeout(() => {
            ws.send(JSON.stringify({ id: msg.id, result: { data: makePngBuffer(800, 600).toString("base64") } }));
          }, 30);
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params?.expression ?? "");
          if (expr.includes("document.readyState")) {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: { result: { value: { readyState, href: "https://example.test/" } } },
              }),
            );
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value: null } } }));
          return;
        }
        if (msg.method === "Network.getResponseBody") {
          ws.send(JSON.stringify({ id: msg.id, result: { body: '{"secret":"token-123"}', base64Encoded: false } }));
          return;
        }
        if (msg.method === "Page.navigate" || msg.method === "Page.reload") {
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: "main-frame" } }));
          setTimeout(() => {
            ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: Date.now() / 1000 } }));
          }, 10);
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: "main-frame" } }));
      });
    });

    const emitEvent = (method: string, params: Record<string, unknown>) => {
      activeSocket!.send(JSON.stringify({ method, params }));
    };

    const sess = new CdpSession("ptl-cdp-1", "target-1", "https://example.test/");
    try {
      await sess.connect(`ws://127.0.0.1:${port}`);

      // Zero spectators on connect -> ZERO synchronous Page.captureScreenshot calls!
      assert.equal(screenshotCalls, 0, "connect() must not synchronously capture screenshots with 0 spectators");

      // 1. Already-loaded document returns immediately (<100ms, never hangs 15s!)
      const t0 = performance.now();
      const loaded = await sess.waitForLoadState("load", 5_000);
      assert.equal(loaded.immediate, true);
      assert.ok(performance.now() - t0 < 100, "already-loaded waitForLoadState('load') must return immediately");

      // 2. Loading document + timeout MUST reject (never silently resolve!)
      readyState = "loading";
      await assert.rejects(() => sess.waitForLoadState("load", 120), /超时/);

      // 3. domcontentloaded resolves immediately once Page.domContentEventFired arrives
      const dclPromise = sess.waitForLoadState("domcontentloaded", 2_000);
      setTimeout(() => emitEvent("Page.domContentEventFired", { timestamp: 1 }), 25);
      const dcl = await dclPromise;
      assert.equal(dcl.state, "domcontentloaded");

      // 4. networkidle ignores WebSocket & SSE (text/event-stream) while waiting NETWORK_IDLE_QUIET_MS for normal XHR
      readyState = "complete";
      emitEvent("Network.requestWillBeSent", {
        requestId: "ws-1",
        type: "WebSocket",
        request: { url: "wss://example.test/live?token=abc", method: "GET" },
      });
      emitEvent("Network.requestWillBeSent", {
        requestId: "sse-1",
        type: "EventSource",
        request: { url: "https://example.test/events?sig=xyz", method: "GET" },
      });
      emitEvent("Network.responseReceived", {
        requestId: "sse-1",
        type: "EventSource",
        response: { url: "https://example.test/events?sig=xyz", status: 200, mimeType: "text/event-stream", headers: {} },
      });
      emitEvent("Network.requestWillBeSent", {
        requestId: "xhr-1",
        type: "XHR",
        request: { url: "https://example.test/api/orders?access_token=secret", method: "POST", hasPostData: true, postData: '{"a":1}' },
      });
      const idleStart = performance.now();
      const idlePromise = sess.waitForLoadState("networkidle", 2_500);
      setTimeout(() => {
        emitEvent("Network.responseReceived", {
          requestId: "xhr-1",
          type: "XHR",
          response: { url: "https://example.test/api/orders?access_token=secret", status: 500, mimeType: "application/json", headers: {} },
        });
        emitEvent("Network.loadingFinished", { requestId: "xhr-1", encodedDataLength: 42 });
      }, 60);
      const idleRes = await idlePromise;
      assert.equal(idleRes.state, "networkidle");
      assert.ok(
        performance.now() - idleStart >= NETWORK_IDLE_QUIET_MS - 30,
        "networkidle must observe quiet window after XHR completes even while WS & SSE stay open",
      );

      // 5. Stuck normal XHR causes networkidle to REJECT with redacted pending count/type (never silently resolves!)
      emitEvent("Network.requestWillBeSent", {
        requestId: "xhr-stuck",
        type: "Fetch",
        request: { url: "https://example.test/api/hang?token=secret", method: "GET" },
      });
      await assert.rejects(() => sess.waitForLoadState("networkidle", 180), /networkidle 状态超时.*1 个未完成请求（Fetch:1）/);
      emitEvent("Network.loadingFinished", { requestId: "xhr-stuck", encodedDataLength: 0 });

      // 6. navigateTo / reload with 0 spectators do NOT call Page.captureScreenshot synchronously
      screenshotCalls = 0;
      await sess.navigateTo("https://example.test/next");
      await sess.reload();
      assert.equal(screenshotCalls, 0, "navigateTo/reload must skip Page.captureScreenshot when listeners.size === 0");

      // 7. Concurrent captureScreenshot coalescing (4 concurrent calls -> 1 CDP Page.captureScreenshot!)
      const [s1, s2, s3, s4] = await Promise.all([
        sess.captureScreenshot({ format: "png" }),
        sess.captureScreenshot({ format: "png" }),
        sess.captureScreenshot({ format: "png" }),
        sess.captureScreenshot({ format: "png" }),
      ]);
      assert.equal(screenshotCalls, 1, "4 concurrent same-version PNG captures must coalesce into 1 CDP call");
      assert.equal(typeof s1, "string");
      assert.ok(s1.length > 0);
      assert.equal(s1, s4);
      assert.equal(s2, s3);

      // Explicit preview JPEG uses separate coalescing key
      const jpg = await sess.captureScreenshot({ format: "jpeg", quality: 72 });
      assert.equal(typeof jpg, "string");
      assert.ok(jpg.length > 0);
      assert.equal(screenshotCalls, 2);

      // 8. listNetworkWithMeta filters by method, status, hasPostData + reports totalBuffered & truncated
      const filtered = sess.listNetworkWithMeta({ method: "POST", status: 500, hasPostData: true, limit: 10 });
      assert.equal(filtered.requests.length, 1);
      assert.equal(filtered.requests[0]!.requestId, "xhr-1");
      assert.ok(filtered.totalBuffered >= 3);
      const cleanUrl = sanitizeNetworkUrl("https://example.test/api?token=abc&page=2&sig=zzz");
      assert.doesNotMatch(cleanUrl, /abc|zzz/);
      assert.match(cleanUrl, /page=2/);

      // 9. Private Auth Blackout suppresses spectator frames & blocks Network.getResponseBody
      const framesReceived: number[] = [];
      const off = sess.onFrame(() => framesReceived.push(1));
      sess.setAuthBlackout(true);
      await assert.rejects(() => sess.getNetworkBody("xhr-1"), /私密登录.*网络响应体/);
      const beforeFrames = framesReceived.length;
      (sess as unknown as { emitFrame: (f: unknown) => void }).emitFrame({
        portalId: "ptl-cdp-1",
        seq: 99,
        mime: "image/jpeg",
        data: "abc",
        width: 800,
        height: 600,
        at: Date.now(),
      });
      assert.equal(framesReceived.length, beforeFrames, "authBlackout must suppress all spectator frame emissions");
      sess.setAuthBlackout(false);
      const bodyAfter = await sess.getNetworkBody("xhr-1");
      assert.match(bodyAfter.body, /token-123/);
      off();

      // 10. Closing session immediately rejects pending waitForLoadState (never hangs!)
      readyState = "loading";
      const pendingLoad = sess.waitForLoadState("load", 10_000);
      setTimeout(() => sess.close(), 25);
      await assert.rejects(() => pendingLoad, /已关闭/);
    } finally {
      sess.close();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

// ---------------------------------------------------------------------------
// Pillar 2, 3, 4 & 5 (AiBrowserEngine): scriptApi v2, work profiles, auth barrier, snapshot/describe, timeline
// ---------------------------------------------------------------------------

describe("BUG-AIB-02/03/04/05: AiBrowserEngine strict v2 errors, isolated work profiles, auth barrier, snapshot/describe & timeline", () => {
  function makeStubPool(label: string) {
    const sessions = new Map<string, ReturnType<typeof makeStubSession>>();
    let nextTarget = 1;
    let standby: { browserContextId: string; targetId: string; wsUrl: string; createdAt: number } | null = null;
    const makeStubSession = (portalKey: string, targetId: string, url: string, browserContextId?: string) => {
      let curUrl = url;
      let curTitle = `Title (${label})`;
      let blackout = false;
      const netEntries: Array<Record<string, unknown>> = [
        {
          seq: 1,
          requestId: "r-fail-1",
          url: "https://example.test/api/submit?token=SECRET123&ok=1",
          method: "POST",
          status: 500,
          resourceType: "Fetch",
          hasPostData: true,
          completed: true,
          startedAt: Date.now(),
        },
      ];
      return {
        portalId: portalKey,
        targetId,
        browserContextId,
        url: curUrl,
        title: curTitle,
        closed: false,
        viewportW: 1280,
        viewportH: 800,
        canGoBack: false,
        canGoForward: false,
        evalImpl: async (expr: string): Promise<unknown> => {
          if (expr.includes(").describeTarget(")) {
            return {
              found: true,
              ref: "@e2",
              tag: "button",
              role: "button",
              name: "未命名按钮",
              unlabeled: true,
              selectorHint: "#icon-btn",
              box: { x: 20, y: 30, width: 32, height: 32 },
            };
          }
          if (expr.includes(").locateForAction(")) {
            if (expr.includes("AMBIG")) {
              return {
                found: false,
                ambiguous: true,
                count: 2,
                candidates: [
                  { ref: "@e1", role: "button", label: "Save" },
                  { ref: "@e2", role: "button", label: "Save" },
                ],
              };
            }
            if (expr.includes("MISSING")) {
              return { found: false };
            }
            return { found: true, x: 50, y: 50, label: "OK", tag: "button", viewportW: 1280, viewportH: 800 };
          }
          return {
            url: curUrl,
            title: curTitle,
            authGate: null,
            text: "URL: https://example.test/\n[dialog: Confirm]\n@e1 [button] Save",
            lines: ["URL: https://example.test/", "[dialog: Confirm]", "@e1 [button] Save"],
            omittedCount: 0,
            viewportW: 1280,
            viewportH: 800,
          };
        },
        evaluate: async function (expr: string) {
          return this.evalImpl(expr);
        },
        evalJson: async function (expr: string) {
          return this.evalImpl(expr);
        },
        navigateTo: async function (u: string) {
          curUrl = u;
          this.url = u;
          return { url: u, title: curTitle };
        },
        clickPoint: async () => {},
        refreshNavState: async () => {},
        bringToFront: async () => {},
        waitForLoadState: async (state: "domcontentloaded" | "load" | "networkidle") => ({
          state,
          documentGeneration: 1,
          immediate: true,
        }),
        getLatestFrame: () => (blackout ? null : { mime: "image/jpeg", data: "ZmFrZQ==", width: 800, height: 600, at: Date.now() }),
        setAuthBlackout: (v: boolean) => {
          blackout = v;
        },
        isAuthBlackout: () => blackout,
        onNetworkChange: () => () => {},
        onPageEvent: () => () => {},
        getNetworkCount: () => netEntries.length,
        getNetworkSeq: () => 0,
        getNetworkSinceSeq: () => netEntries,
        getPageEventSeq: () => 0,
        listPageEvents: () => [{ seq: 1, kind: "console", level: "error", text: "Unhandled 500 error", at: Date.now() }],
        listNetwork: () => netEntries,
        listNetworkWithMeta: () => ({ requests: netEntries, totalBuffered: netEntries.length, totalMatched: netEntries.length, truncated: false }),
        getNetworkBody: async () => {
          if (blackout) throw new Error("当前空间处于私密登录态隔离期，已禁止读取响应正文");
          return { requestId: "r-fail-1", url: "https://example.test/api/submit", body: "{}", base64Encoded: false };
        },
        setCursorOverlay: () => {},
        getCursorOverlay: () => null,
        close: () => {},
      };
    };

    const pool = {
      label,
      sessions,
      disposedContexts: [] as string[],
      claimedCount: 0,
      setStandby(entry: { browserContextId: string; targetId: string; wsUrl: string; createdAt: number } | null) {
        standby = entry;
      },
      onPopupCreated: () => () => {},
      onTargetDestroyed: () => () => {},
      onBrowserEvent: () => () => {},
      resolveBinaryInfo: async () => ({
        backend: "cdp" as const,
        chromePath: "/fake/chrome",
        headlessShell: true,
        headedPath: null,
        platform: process.platform,
        note: "stub",
      }),
      createBrowserContext: async () => `ctx-${label}-${nextTarget}`,
      disposeBrowserContext: async (ctxId: string) => {
        pool.disposedContexts.push(ctxId);
      },
      claimEphemeralStandby: () => {
        if (!standby) return null;
        const out = standby;
        standby = null;
        pool.claimedCount += 1;
        return out;
      },
      scheduleEphemeralStandbyRefill: () => {},
      open: async (portalKey: string, url: string, opts?: { browserContextId?: string }) => {
        const s = makeStubSession(portalKey, `t-${label}-${nextTarget++}`, url, opts?.browserContextId);
        sessions.set(portalKey, s);
        return s;
      },
      attachExistingTarget: async (portalKey: string, targetId: string, url: string, browserContextId?: string) => {
        const s = makeStubSession(portalKey, targetId, url, browserContextId);
        sessions.set(portalKey, s);
        return s;
      },
      get: (portalKey: string) => sessions.get(portalKey),
      close: (portalKey: string) => {
        sessions.delete(portalKey);
      },
      closeAll: () => {
        sessions.clear();
      },
      browserCdp: async () => ({}),
    };
    return pool;
  }

  test("sanitizeWorkProfileId enforces strict allowlist & isolated work profiles receive separate pools and 0o700 dirs while auth=required and private handoff blackout enforce safety", async () => {
    assert.equal(sanitizeWorkProfileId("work-feishu_01"), "work-feishu_01");
    assert.equal(sanitizeWorkProfileId("../escape"), null);
    assert.equal(sanitizeWorkProfileId("default"), null);
    assert.equal(sanitizeWorkProfileId("ephemeral"), null);
    assert.equal(sanitizeWorkProfileId("Work Upper"), null);

    const tmp = mkdtempSync(joinTmp("hp-work-profiles-"));
    const defaultPool = makeStubPool("default");
    const createdPools = new Map<string, { dir: string; pool: ReturnType<typeof makeStubPool> }>();

    const engine = new AiBrowserEngine({
      pool: defaultPool as unknown as CdpBrowserPool,
      profileRoot: tmp,
      createIsolatedProfilePool: (safeId, dir) => {
        const p = makeStubPool(safeId);
        createdPools.set(safeId, { dir, pool: p });
        return p as unknown as CdpBrowserPool;
      },
    });

    try {
      // 1. Two distinct persistent work profiles are routed to distinct isolated pools + 0o700 dirs
      const a = await engine.act({
        op: "open",
        url: "https://work-a.test/",
        profileMode: "persistent",
        profileId: "work-a",
        auth: "required",
        agentKey: "agent-a",
      });
      const b = await engine.act({
        op: "open",
        url: "https://work-b.test/",
        profileMode: "persistent",
        profileId: "work-b",
        auth: "required",
        agentKey: "agent-b",
      });
      assert.equal(a.ok, true);
      assert.equal(b.ok, true);
      assert.equal(a.authState, "ready");
      assert.equal(createdPools.has("work-a"), true);
      assert.equal(createdPools.has("work-b"), true);
      assert.notEqual(createdPools.get("work-a")!.dir, createdPools.get("work-b")!.dir);
      if (process.platform !== "win32") {
        assert.equal(statSync(createdPools.get("work-a")!.dir).mode & 0o777, 0o700);
      }

      // 2. auth="required" REJECTS ephemeral/anonymous space (never silently degrades to anonymous!)
      await assert.rejects(
        () =>
          engine.act({
            op: "open",
            url: "https://private.test/",
            profileMode: "ephemeral",
            auth: "required",
            agentKey: "agent-c",
          }),
        /AUTH_PROFILE_REQUIRED/,
      );

      // 3. Private auth handoff activates authBlackout (suppresses previews & network.body) and blocks auth="required" nav; resume lifts it cleanly
      const ho = await engine.act({
        op: "handoff",
        spaceId: a.spaceId,
        reason: "请完成企业 SSO 登录与 MFA 验证",
        privateAuth: true,
        agentKey: "agent-a",
      });
      assert.equal(ho.ok, true);
      assert.equal(ho.authState, "needs_human");
      const statusDuringBlackout = await engine.getStatus({ includePreviews: true });
      const spSummary = statusDuringBlackout.spaces.find((s) => s.id === a.spaceId)!;
      assert.equal(spSummary.authBlackout, true);
      assert.equal(spSummary.previewDataUrl, undefined, "authBlackout must suppress previewDataUrl even when includePreviews=true");
      await assert.rejects(
        () => engine.inspectNetwork({ spaceId: a.spaceId, action: "body", requestId: "r-fail-1" }),
        /私密登录.*网络响应体/,
      );

      // User resumes -> blackout lifted, authState returns to ready
      const resumed = await engine.act({ op: "resume", spaceId: a.spaceId, actor: "user" });
      assert.equal(resumed.ok, true);
      assert.equal(resumed.authState, "ready");

      // 4. Ephemeral standby claim is strictly one-shot unused-only
      defaultPool.setStandby({
        browserContextId: "ctx-warm-1",
        targetId: "t-warm-1",
        wsUrl: "ws://127.0.0.1:1/devtools/page/t-warm-1",
        createdAt: Date.now(),
      });
      const e1 = await engine.act({
        op: "open",
        url: "https://ephem-1.test/",
        profileMode: "ephemeral",
        agentKey: "agent-e1",
      });
      const e2 = await engine.act({
        op: "open",
        url: "https://ephem-2.test/",
        profileMode: "ephemeral",
        agentKey: "agent-e2",
      });
      assert.equal(e1.ok, true);
      assert.equal(e2.ok, true);
      assert.equal(defaultPool.claimedCount, 1, "warm standby target must be claimed once and never reused");
      assert.notEqual(e1.targetId, e2.targetId);

      // 5. scriptApi: "v2" throws structured BrowserActionError and halts before step 2; tryClick returns discriminated error
      const v2Fail = await engine.runScript({
        spaceId: a.spaceId,
        agentKey: "agent-a",
        scriptApi: "v2",
        script: `
          const task = await taskSpace(${JSON.stringify(a.spaceId)});
          const page = task.page("p1");
          globalThis.__step2Ran = false;
          await page.click("AMBIG");
          globalThis.__step2Ran = true;
          return "should-not-reach";
        `,
      });
      assert.equal(v2Fail.ok, false);
      assert.equal(v2Fail.scriptApi, "v2");
      assert.equal(v2Fail.errorCode, "AMBIGUOUS_TARGET");
      assert.equal((globalThis as { __step2Ran?: boolean }).__step2Ran, false, "v2 strict throw must prevent step 2 from running");

      const v2Try = await engine.runScript({
        spaceId: a.spaceId,
        agentKey: "agent-a",
        scriptApi: "v2",
        script: `
          const task = await taskSpace(${JSON.stringify(a.spaceId)});
          const page = task.page("p1");
          const missed = await page.tryClick("MISSING");
          const desc = await page.describe("@e2");
          const tl = await page.timeline({ limit: 10 });
          const netSum = await page.network.summary({ status: 500 });
          return { missed, desc, timelineLen: tl.length, netTotal: netSum.totalBuffered };
        `,
      });
      assert.equal(v2Try.ok, true, v2Try.error);
      const out = v2Try.result as {
        missed: { ok: boolean; code?: string };
        desc: { found: boolean; unlabeled?: boolean };
        timelineLen: number;
        netTotal: number;
      };
      assert.equal(out.missed.ok, false);
      assert.equal(out.desc.found, true);
      assert.equal(out.desc.unlabeled, true);
      assert.ok(out.timelineLen >= 2, "action-correlated timeline must capture executed actions");
      assert.ok(out.netTotal >= 1);

      // Verify timeline redacts sensitive query tokens in networkSample
      const tlAct = await engine.act({ op: "timeline", spaceId: a.spaceId, limit: 20, agentKey: "agent-a" });
      assert.equal(tlAct.ok, true);
      assert.ok(Array.isArray(tlAct.timeline) && tlAct.timeline.length >= 2);
      const serialized = JSON.stringify(tlAct.timeline);
      assert.doesNotMatch(serialized, /SECRET123/, "timeline networkSample must sanitize sensitive query tokens");

      // Legacy v1 preserves non-throwing return during takeover
      await engine.act({ op: "takeover", spaceId: a.spaceId, actor: "user" });
      const v1Takeover = await engine.runScript({
        spaceId: a.spaceId,
        agentKey: "agent-a",
        script: `
          const task = await taskSpace(${JSON.stringify(a.spaceId)});
          const page = task.page("p1");
          const r = await page.click("#ok");
          return { code: r.code, ok: r.ok };
        `,
      });
      assert.equal(v1Takeover.ok, true);
      assert.equal((v1Takeover.result as { code?: string }).code, "TAKEN_OVER");

      // BrowserActionError class shape check
      const errObj = new BrowserActionError({ code: "AMBIGUOUS_TARGET", message: "ambiguous", op: "click", pageEpoch: 3 });
      assert.equal(errObj.code, "AMBIGUOUS_TARGET");
      assert.equal(errObj.pageEpoch, 3);
    } finally {
      engine.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("In-page helper (__v === 6, __rev === 7) emits container headers, sanitized short href, canvas WxH, unlabeled buttons, locator detail & describeTarget", () => {
    const src = buildPageHelperBootstrap();
    assert.ok(src.includes("__v === 6"), "must preserve __v === 6 compatibility");
    assert.ok(src.includes("__rev === 7"), "must bump helper revision to 7");

    // Minimal hermetic DOM sandbox to execute the real bootstrap script
    class El {
      tagName: string;
      attrs = new Map<string, string>();
      children: El[] = [];
      parentElement: El | null = null;
      textContent = "";
      innerText = "";
      id = "";
      className = "";
      href = "";
      type = "";
      value = "";
      isConnected = true;
      ownerDocument: unknown = null;
      rect = { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
      constructor(tag: string, init?: { id?: string; text?: string; attrs?: Record<string, string>; rect?: Partial<El["rect"]> }) {
        this.tagName = tag.toUpperCase();
        if (init?.id) {
          this.id = init.id;
          this.attrs.set("id", init.id);
        }
        if (init?.text) {
          this.textContent = init.text;
          this.innerText = init.text;
        }
        if (init?.attrs) {
          for (const [k, v] of Object.entries(init.attrs)) {
            this.attrs.set(k, v);
            if (k === "href") this.href = v;
          }
        }
        if (init?.rect) this.rect = { ...this.rect, ...init.rect };
      }
      append(...nodes: El[]) {
        for (const n of nodes) {
          n.parentElement = this;
          this.children.push(n);
        }
        return this;
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      hasAttribute(k: string) {
        return this.attrs.has(k);
      }
      getBoundingClientRect() {
        return this.rect;
      }
      closest(sel: string): El | null {
        let cur: El | null = this;
        while (cur) {
          if (sel.includes('[role="dialog"]') && (cur.tagName === "DIALOG" || cur.getAttribute("role") === "dialog")) return cur;
          if (sel.includes("nav") && (cur.tagName === "NAV" || cur.getAttribute("role") === "navigation")) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      querySelector(sel: string): El | null {
        for (const c of this.children) {
          if (sel === "svg title" && c.tagName === "TITLE") return c;
          if (sel.startsWith("h1") && c.tagName === "H2") return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      }
      querySelectorAll(sel: string): El[] {
        const all: El[] = [];
        const walk = (n: El) => {
          for (const c of n.children) {
            all.push(c);
            walk(c);
          }
        };
        walk(this);
        if (sel === "#icon-only-btn") return all.filter((e) => e.id === "icon-only-btn");
        if (sel.includes("canvas") || sel.includes("button")) {
          return all.filter((e) => ["A", "BUTTON", "CANVAS", "INPUT", "SELECT", "TEXTAREA"].includes(e.tagName));
        }
        if (sel.includes("h1, h2")) {
          return all.filter((e) => ["H1", "H2", "H3"].includes(e.tagName));
        }
        return [];
      }
      contains(other: El | null) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
      matches() {
        return false;
      }
    }

    const body = new El("body");
    const nav = new El("nav", { attrs: { "aria-label": "Main Nav" } });
    const link = new El("a", {
      id: "docs-link",
      text: "API Docs",
      attrs: { href: "https://example.test/docs/guide?token=SECRET_TOK&lang=zh" },
      rect: { left: 10, top: 20, right: 120, bottom: 48, width: 110, height: 28 },
    });
    const iconBtn = new El("button", {
      id: "icon-only-btn",
      text: "",
      rect: { left: 130, top: 20, right: 162, bottom: 52, width: 32, height: 32 },
    });
    nav.append(link, iconBtn);

    const dialog = new El("div", { attrs: { role: "dialog", "aria-label": "Export Modal" } });
    const canvas = new El("canvas", {
      id: "chart-canvas",
      attrs: { "aria-label": "Latency Chart" },
      rect: { left: 20, top: 100, right: 420, bottom: 300, width: 400, height: 200 },
    });
    dialog.append(canvas);
    body.append(nav, dialog);

    const doc: Record<string, unknown> = {
      title: "Benchmark Dashboard",
      body,
      documentElement: body,
      getElementById: (id: string) => [link, iconBtn, canvas].find((e) => e.id === id) ?? null,
      querySelector: (sel: string) => {
        if (sel === "#icon-only-btn") return iconBtn;
        return null;
      },
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      defaultView: null as unknown,
    };
    const win: Record<string, unknown> = {
      innerWidth: 1280,
      innerHeight: 800,
      location: { href: "https://example.test/dashboard", origin: "https://example.test" },
      document: doc,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", pointerEvents: "auto" }),
      Element: El,
      HTMLElement: El,
      HTMLInputElement: El,
      HTMLTextAreaElement: El,
      HTMLSelectElement: El,
      HTMLOptionElement: El,
      CSS: { escape: (s: string) => s },
      URL,
    };
    doc.defaultView = win;
    for (const el of [body, nav, link, iconBtn, dialog, canvas]) el.ownerDocument = doc;

    const ctx = vm.createContext({
      window: win,
      document: doc,
      location: win.location,
      URL,
      Element: El,
      HTMLElement: El,
      HTMLInputElement: El,
      HTMLTextAreaElement: El,
      HTMLSelectElement: El,
      HTMLOptionElement: El,
      CSS: win.CSS,
      getComputedStyle: win.getComputedStyle,
      Map,
      Set,
      Math,
      Number,
      String,
      Array,
      Object,
      RegExp,
    });
    const helper = vm.runInContext(src, ctx) as {
      snapshot: (opts?: Record<string, unknown>) => { text: string; lines: string[]; omittedCount: number };
      describeTarget: (target: string) => Record<string, unknown>;
    };

    const snap = helper.snapshot({ scope: "viewport" });
    assert.match(snap.text, /\[nav: Main Nav\]/, "must emit nav container change header");
    assert.match(snap.text, /\[dialog: Export Modal\]/, "must emit dialog container change header");
    assert.match(snap.text, /href=\/docs\/guide\?lang=zh/, "must include sanitized short href");
    assert.doesNotMatch(snap.text, /SECRET_TOK/, "must strip sensitive query token from snapshot href");
    assert.match(snap.text, /\[button\] "未命名按钮"/, "must preserve unlabeled interactive icon buttons without fabricating semantics");
    assert.match(snap.text, /\[canvas\] "Latency Chart" 400x200/, "must include canvas ref with dimensions and accessible name");

    const locSnap = helper.snapshot({ scope: "viewport", detail: "locator" });
    assert.match(locSnap.text, /loc=href:\/docs\/guide\?lang=zh/, "detail='locator' must include semantic href locator for links");
    assert.match(locSnap.text, /loc=css:#icon-only-btn/, "detail='locator' must include css locator for buttons");
    assert.match(locSnap.text, /loc=css:#chart-canvas/, "detail='locator' must include css locator for canvas");

    const described = helper.describeTarget("@e2");
    assert.equal(described.found, true);
    assert.equal(described.name, "未命名按钮");
    assert.equal(described.loc, "loc=css:#icon-only-btn");
    assert.equal(described.container, "[nav: Main Nav]");
    const describedByCss = helper.describeTarget("#icon-only-btn");
    assert.equal(describedByCss.found, true);
    assert.equal(describedByCss.name, "未命名按钮");
  });
});

// ---------------------------------------------------------------------------
// Pillar 6: Anti-False-Positive update_steps Confirmation Guard & findCatalogMatch Stability
// ---------------------------------------------------------------------------

describe("BUG-AIB-06/07: Zero false-positive confirmation cards on update_steps checklists & zero-spike findCatalogMatch", () => {
  test("Exact Antigravity update_steps checklist screen (image-1796787292176 regression) NEVER triggers parseTerminalChoices, detectScreenInteraction, Desktop AskQuestionDeck, or Mobile buildMobileAskState", () => {
    const exactFalsePositiveScreen = [
      "双方逐行核对源码与既有契约测试后，发现直接按报告表面修法会踩 3 个隐蔽大坑，同时挖出报告之外的 3 个深层源码缺陷：",
      "2/7 steps · Run protected tests and write regressions",
      "  ✓ Harden OpenCU portal and geometry",
      "  ✓ Wire browser engine, CLI, and catalog perf",
      "  ● Run protected tests and write regressions",
      "  ○ Build desktop and pass verify gates",
      "  ○ Bump, document, commit, tag, and push v0.3.13-beta.3",
      "  ○ Verify GitHub CI and Release green",
      "  ○ Upgrade live stack and verify health",
      "⣾ Running command...",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini 4 Neon (XHigh) · 17% ctx · working",
    ];

    assert.deepEqual(
      protocol.parseTerminalChoices(exactFalsePositiveScreen),
      [],
      "parseTerminalChoices must reject Antigravity update_steps checklist with working footer/composer below",
    );
    assert.equal(
      detectScreenInteraction(exactFalsePositiveScreen.join("\n"), { harness: "antigravity" }),
      null,
      "hostd detectScreenInteraction must NOT emit a question interaction for update_steps checklist",
    );

    // Even WITHOUT composer/footer below, `2/7 steps` + `✓` header immediately rejects bare `●`/`○` checklist
    const checklistOnlyLines = [
      "2/7 steps · Run protected tests and write regressions",
      "  ✓ Harden OpenCU portal and geometry",
      "  ● Run protected tests and write regressions",
      "  ○ Build desktop and pass verify gates",
      "  ○ Bump, document, commit, tag, and push v0.3.13-beta.3",
    ];
    assert.deepEqual(protocol.parseTerminalChoices(checklistOnlyLines), []);

    // Multiple filled bullets + pending circle (`● done`, `● active`, `○ pending`) without pointer is a task list, NOT a radio menu
    assert.deepEqual(
      protocol.parseTerminalChoices(["  ● Step 1", "  ● Step 2", "  ○ Step 3"]),
      [],
    );

    // Structural Layer 2 guard: even if a future harness changes checklist glyphs so choices slip past terminal parsing,
    // Desktop buildAskQuestionDeck & Mobile buildMobileAskState block any choices matching the latest update_steps / TodoWrite call!
    const updateStepsEvent = {
      id: "ev-steps-1",
      session: "s-agy",
      ts: 1000,
      kind: "tool_call" as const,
      call_id: "call-steps-1",
      name: "update_steps",
      input: {
        steps: [
          { title: "Harden OpenCU portal and geometry", status: "done" },
          { title: "Wire browser engine, CLI, and catalog perf", status: "done" },
          { title: "Run protected tests and write regressions", status: "in_progress" },
          { title: "Build desktop and pass verify gates", status: "pending" },
          { title: "Bump, document, commit, tag, and push v0.3.13-beta.3", status: "pending" },
          { title: "Verify GitHub CI and Release green", status: "pending" },
          { title: "Upgrade live stack and verify health", status: "pending" },
        ],
      },
    };
    const forgedChoices = [
      { key: "1", label: "Run protected tests and write regressions", selected: true },
      { key: "2", label: "Build desktop and pass verify gates", selected: false },
      { key: "3", label: "Bump, document, commit, tag, and push v0.3.13-beta.3", selected: false },
      { key: "4", label: "Verify GitHub CI and Release green", selected: false },
      { key: "5", label: "Upgrade live stack and verify health", selected: false },
    ];
    assert.equal(protocol.choicesMatchAgentStepList([updateStepsEvent], forgedChoices), true);
    assert.equal(
      desktopAsk.buildAskQuestionDeck({
        events: [updateStepsEvent],
        choiceLines: exactFalsePositiveScreen,
        choices: forgedChoices,
        agentStatus: "working",
      }),
      null,
      "Desktop AskQuestionDeck must NEVER open for choices matching agent's update_steps list",
    );
    assert.equal(
      mobileChoices.buildMobileAskState({
        agent: { status: "working" },
        events: [updateStepsEvent],
        tailLines: exactFalsePositiveScreen,
        liveChoices: forgedChoices,
      }),
      null,
      "Mobile Ask card must NEVER open for choices matching agent's update_steps list",
    );

    // Genuine interactive radio & numbered menus STILL pass 100%!
    const realRadio = protocol.parseTerminalChoices(["  ● Keep current config", "  ○ Reset to defaults"]);
    assert.equal(realRadio.length, 2);
    const realNumberedWithChrome = protocol.parseTerminalChoices([
      "Do you want to run `pnpm test`?",
      "❯ 1. Yes, allow once",
      "  2. No, cancel",
      "Enter to select · ↑/↓ to navigate",
    ]);
    assert.equal(realNumberedWithChrome.length, 2);
  });

  test("findCatalogMatch stays spike-free (<1.5ms) across 10 consecutive fresh 500-model catalogs with 100% speed-tier parity", () => {
    const providers = ["anthropic", "openai", "google", "deepseek", "xai", "moonshot", "xiaomi", "zhipu", "qwen", "minimax"];
    for (let round = 0; round < 10; round += 1) {
      const catalog = [];
      for (let i = 0; i < 500; i += 1) {
        const prov = providers[i % providers.length]!;
        const tier = i % 5 === 0 ? "-fast" : i % 7 === 0 ? "-ultrafast" : "";
        const id = `${prov}/model-family-${Math.floor(i / 3)}${tier}`;
        catalog.push({ id, label: id, provider: prov, source: "catalog" as const });
      }
      const queries = Array.from({ length: 150 }, (_, i) => {
        if (i % 3 === 0) return catalog[(i * 3) % catalog.length]!.id;
        if (i % 3 === 1) return `model-family-${(i * 2) % 160}-fast`;
        return `${providers[i % providers.length]}/model-family-${(i * 2) % 160}-ultrafast`;
      });
      const t0 = performance.now();
      let hits = 0;
      for (const q of queries) {
        if (findCatalogMatch(q, catalog)) hits += 1;
      }
      const ms = performance.now() - t0;
      assert.ok(hits > 100);
      assert.ok(ms < 1.5, `round ${round} findCatalogMatch spiked to ${ms.toFixed(3)}ms (budget <1.5ms)`);
    }
  });

  test("BUG-AIB-08: InstanceRuntimePopover renders 4 fixed-order independent clickable buttons inside a calm segmented rail with zero auto-rotation", () => {
    const src = readRepo("apps/desktop/src/components/InstanceRuntimePopover.tsx");
    const css = readRepo("apps/desktop/src/styles/runtime-dock.css");
    assert.match(src, /RAIL_ORDER:\s*readonly RuntimeTab\[\]\s*=\s*\["ports",\s*"processes",\s*"todos",\s*"subs"\]/);
    assert.match(src, /data-testid=\{`inst-tab-btn-\$\{facet\.kind\}`\}/);
    assert.match(src, /onClick=\{\(\) => openOn\(facet\.kind\)\}/);
    assert.doesNotMatch(src, /setInterval\(\(\) => \{\s*if \(typeof document !== "undefined" && document\.hidden\) return;\s*setHasMorphed/);
    assert.match(css, /\.inst-btn\.inst-dyn-capsule\.inst-seg-rail\b/);
    assert.match(css, /\.inst-rail-btn\b/);
  });
});

function joinTmp(prefix: string): string {
  return path.join(tmpdir(), prefix);
}
