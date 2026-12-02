/**
 * Failing-First Hostd Runtime Regression Tests for CDP Screenshot Serialization,
 * Zero `clip.scale < 1` Emulation Corruption, Screencast Viewport Immutability,
 * and Agent Cursor Overlay Cleanup across Exit Paths.
 *
 * Paired repository-level bug ledger:
 *   `tests/bugs/ai-browser-stage-cursor-parity-bugs.md`
 *
 * Run standalone or via hostd test suite:
 *   node --test apps/hostd/test/cdp-capture-serialization.test.ts
 *   pnpm --filter @herdr-pocket/hostd test
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WebSocket as WsSocket } from "ws";
import type { BrowserCursorOverlay, PortalInputAction } from "@herdr-pocket/protocol";
import type { CdpBrowserPool } from "../src/portal/cdpBrowser.ts";

// Support running directly inside a clean git worktree whose shared main checkout holds node_modules.
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
if (!existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules"))) {
  const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
  const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
  let fallbackHostdPkgUrl: string | null = null;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/hostd/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/hostd/node_modules"))) {
          fallbackHostdPkgUrl = pathToFileURL(mainPkg).href;
        }
      }
    }
  } catch {
    // Ignore worktree lookup failure and let default Node resolution run.
  }

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: PROTO_URL, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/update") {
        return { url: UPDATE_URL, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          fallbackHostdPkgUrl &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("./") &&
          !specifier.startsWith("../") &&
          !specifier.startsWith("/") &&
          !specifier.startsWith("file:")
        ) {
          return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
        }
        throw err;
      }
    },
  });
}

const { WebSocketServer } = await import("ws");
const { AiBrowserEngine } = await import("../src/aiBrowserEngine.ts");
const { CdpSession } = await import("../src/portal/cdpBrowser.ts");

// Tiny valid base64 payloads for mock CDP responses.
const FAKE_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString(
  "base64",
);
const FAKE_PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]).toString(
  "base64",
);

interface RecordedCaptureCall {
  id: number;
  params: Record<string, unknown>;
  startedAt: number;
  finishedAt: number;
}

interface MockCdpHarness {
  wsUrl: string;
  captureCalls: RecordedCaptureCall[];
  getMaxConcurrentCaptures: () => number;
  resetCaptureStats: () => void;
  setCaptureDelayMs: (ms: number) => void;
  pushEvent: (method: string, params: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function startMockCdpServer(): Promise<MockCdpHarness> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric port from mock CDP WebSocketServer");
  }

  let activeSocket: WsSocket | null = null;
  let captureDelayMs = 0;
  let inFlightCaptures = 0;
  let maxConcurrentCaptures = 0;
  const captureCalls: RecordedCaptureCall[] = [];
  const timers = new Set<NodeJS.Timeout>();

  wss.on("connection", (ws) => {
    activeSocket = ws;
    ws.on("message", (raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      const id = msg.id;
      const method = msg.method;
      const params = msg.params ?? {};

      const reply = (result: Record<string, unknown>) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id, result }));
        }
      };

      if (method === "Page.captureScreenshot") {
        const startedAt = Date.now();
        inFlightCaptures += 1;
        if (inFlightCaptures > maxConcurrentCaptures) {
          maxConcurrentCaptures = inFlightCaptures;
        }
        const finish = () => {
          inFlightCaptures = Math.max(0, inFlightCaptures - 1);
          const finishedAt = Date.now();
          captureCalls.push({ id, params, startedAt, finishedAt });
          const isPng = params.format === "png";
          reply({ data: isPng ? FAKE_PNG_B64 : FAKE_JPEG_B64 });
        };
        if (captureDelayMs > 0) {
          const t = setTimeout(() => {
            timers.delete(t);
            finish();
          }, captureDelayMs);
          t.unref?.();
          timers.add(t);
        } else {
          finish();
        }
        return;
      }

      if (method === "Page.getNavigationHistory") {
        reply({
          currentIndex: 0,
          entries: [{ id: 1, url: "https://example.com/demo", title: "Demo Page" }],
        });
        return;
      }

      if (method === "Page.getLayoutMetrics") {
        reply({
          cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1600, clientHeight: 1100, scale: 1 },
          visualViewport: { pageX: 0, pageY: 0, clientWidth: 1600, clientHeight: 1100, scale: 1 },
        });
        return;
      }

      reply({});
    });
  });

  return {
    wsUrl: `ws://127.0.0.1:${addr.port}/devtools/page/mock-target`,
    captureCalls,
    getMaxConcurrentCaptures: () => maxConcurrentCaptures,
    resetCaptureStats: () => {
      captureCalls.length = 0;
      inFlightCaptures = 0;
      maxConcurrentCaptures = 0;
    },
    setCaptureDelayMs: (ms: number) => {
      captureDelayMs = ms;
    },
    pushEvent: (method, params) => {
      if (activeSocket && activeSocket.readyState === activeSocket.OPEN) {
        activeSocket.send(JSON.stringify({ method, params }));
      }
    },
    close: async () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

// ---------------------------------------------------------------------------
// 1. Concurrent captureThumbnail + captureOnce + capturePng Serialization
// ---------------------------------------------------------------------------

test("BUG-AIB-STAGE-001a: CdpSession serializes concurrent captureThumbnail, captureOnce, and capturePng through a single queue", async () => {
  const server = await startMockCdpServer();
  const session = new CdpSession("ptl-ser-1", "tgt-ser-1", "about:blank");
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    await session.setViewport(1600, 1100, 1);
    // Let the post-setViewport background capture settle before measuring the concurrent burst.
    await waitMs(40);

    server.resetCaptureStats();
    server.setCaptureDelayMs(45);

    const [thumb, frame, png] = await Promise.all([
      session.captureThumbnail(560, 54, 4_000),
      session.captureOnce(true),
      session.capturePng(),
    ]);

    assert.ok(thumb || frame, "Expected thumbnail or live frame from capture burst");
    assert.ok(typeof png === "string" && png.length > 0, "Expected PNG base64 from capturePng()");
    assert.ok(
      server.captureCalls.length >= 2,
      `Expected >= 2 Page.captureScreenshot CDP calls during concurrent burst, got ${server.captureCalls.length}`,
    );
    assert.equal(
      server.getMaxConcurrentCaptures(),
      1,
      `Concurrent captureThumbnail + captureOnce + capturePng must NEVER overlap Page.captureScreenshot calls (observed max concurrency = ${server.getMaxConcurrentCaptures()})`,
    );
  } finally {
    session.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Zero clip.scale < 1 in captureThumbnail (Prevents Emulation Corruption)
// ---------------------------------------------------------------------------

test("BUG-AIB-STAGE-001b: CdpSession.captureThumbnail never passes clip.scale < 1 to Page.captureScreenshot", async () => {
  const server = await startMockCdpServer();
  const session = new CdpSession("ptl-scale-1", "tgt-scale-1", "about:blank");
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    await session.setViewport(1600, 1100, 1);
    await waitMs(40);

    server.resetCaptureStats();
    server.setCaptureDelayMs(25);

    await Promise.all([
      session.captureThumbnail(560, 54, 4_000),
      session.captureOnce(true),
      session.capturePng(),
    ]);

    assert.ok(
      server.captureCalls.length >= 1,
      "Expected at least one Page.captureScreenshot call",
    );

    const downscaledCalls = server.captureCalls.filter((call) => {
      const clip = call.params.clip as { scale?: unknown } | undefined;
      return typeof clip?.scale === "number" && clip.scale < 1;
    });

    assert.equal(
      downscaledCalls.length,
      0,
      `Page.captureScreenshot must NEVER pass clip.scale < 1 (corrupts Chromium Emulation metrics permanently); found ${downscaledCalls.length} offending call(s) with clip=${JSON.stringify(downscaledCalls[0]?.params.clip)}`,
    );
  } finally {
    session.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 3. onScreencastFrame Immutability of Explicit viewportW / viewportH
// ---------------------------------------------------------------------------

test("BUG-AIB-STAGE-001c: CdpSession onScreencastFrame never overwrites explicit viewportW/viewportH with corrupted metadata", async () => {
  const server = await startMockCdpServer();
  const session = new CdpSession("ptl-vp-1", "tgt-vp-1", "about:blank");
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    await session.setViewport(1600, 1100, 1);
    await waitMs(30);

    assert.equal(session.viewportW, 1600);
    assert.equal(session.viewportH, 1100);

    let receivedScreencastFrame: { width: number; height: number } | null = null;
    const unsub = session.onFrame((f) => {
      // Ignore the initial cached frame from setViewport; capture the screencast push.
      if (f.data === FAKE_JPEG_B64 && f.seq > 2) {
        receivedScreencastFrame = { width: f.width, height: f.height };
      }
    });

    try {
      server.pushEvent("Page.screencastFrame", {
        data: FAKE_JPEG_B64,
        sessionId: 77,
        metadata: {
          offsetTop: 0,
          pageScaleFactor: 1,
          deviceWidth: 560,
          deviceHeight: 385,
          scrollOffsetX: 0,
          scrollOffsetY: 0,
        },
      });

      // Wait briefly for the WebSocket frame event to be processed.
      for (let i = 0; i < 20 && !receivedScreencastFrame; i += 1) {
        await waitMs(10);
      }

      assert.equal(
        session.viewportW,
        1600,
        `onScreencastFrame must preserve explicit viewportW=1600 instead of overwriting with corrupted metadata.deviceWidth (${session.viewportW})`,
      );
      assert.equal(
        session.viewportH,
        1100,
        `onScreencastFrame must preserve explicit viewportH=1100 instead of overwriting with corrupted metadata.deviceHeight (${session.viewportH})`,
      );
      if (receivedScreencastFrame) {
        assert.deepEqual(
          receivedScreencastFrame,
          { width: 1600, height: 1100 },
          "Emitted screencast frame metadata must report authoritative viewport dimensions (1600x1100)",
        );
      }
    } finally {
      unsub();
    }
  } finally {
    session.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Cursor Overlay Cleanup on finish / takeover / human click auto-takeover
// ---------------------------------------------------------------------------

class CursorTrackingFakeSession {
  readonly portalId: string;
  readonly targetId: string;
  readonly browserContextId?: string;
  viewportW = 1280;
  viewportH = 820;
  url: string;
  title: string;
  canGoBack = false;
  canGoForward = false;
  closed = false;
  cursorOverlay: BrowserCursorOverlay | null = null;
  cursorOverlayCalls: Array<BrowserCursorOverlay | null> = [];
  private netListeners = new Set<() => void>();

  constructor(portalId: string, targetId: string, url: string, browserContextId?: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = `Title:${url}`;
    this.browserContextId = browserContextId;
  }

  onNetworkChange(cb: () => void): () => void {
    this.netListeners.add(cb);
    return () => this.netListeners.delete(cb);
  }

  getLatestFrame() {
    return null;
  }

  getDialog() {
    return null;
  }

  setCursorOverlay(cursor: BrowserCursorOverlay | null): void {
    this.cursorOverlay = cursor;
    this.cursorOverlayCalls.push(cursor);
  }

  getCursorOverlay(): BrowserCursorOverlay | null {
    return this.cursorOverlay;
  }

  getNetworkCount(): number {
    return 0;
  }

  listNetwork() {
    return [];
  }

  async refreshNavState(): Promise<void> {}

  async captureThumbnail(): Promise<string | null> {
    return null;
  }

  async captureOnce() {
    return null;
  }

  async evalJson<T = unknown>(): Promise<T> {
    return 0 as T;
  }

  async wheelAt(): Promise<void> {}

  async dispatchInput(_input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    return { url: this.url, title: this.title };
  }

  close(): void {
    this.closed = true;
    this.netListeners.clear();
  }
}

class CursorTrackingFakePool {
  sessions = new Map<string, CursorTrackingFakeSession>();
  private nextTargetSeq = 1;

  onPopupCreated(): () => void {
    return () => {};
  }

  onTargetDestroyed(): () => void {
    return () => {};
  }

  async resolveBinaryInfo() {
    return { bin: "/fake/chrome-headless-shell", isHeadlessShell: true, profileDir: "/fake/profile" };
  }

  get(portalId: string): CursorTrackingFakeSession | undefined {
    const s = this.sessions.get(portalId);
    return s && !s.closed ? s : undefined;
  }

  async open(
    portalId: string,
    url: string,
    opts?: { browserContextId?: string; spaceId?: string },
  ): Promise<{ url: string; title: string; targetId: string }> {
    const existing = this.get(portalId);
    if (existing) {
      return { url: existing.url, title: existing.title, targetId: existing.targetId };
    }
    const targetId = `target-${this.nextTargetSeq++}`;
    const sess = new CursorTrackingFakeSession(portalId, targetId, url, opts?.browserContextId);
    this.sessions.set(portalId, sess);
    return { url: sess.url, title: sess.title, targetId };
  }

  close(portalId: string): void {
    const s = this.sessions.get(portalId);
    if (s) {
      s.close();
      this.sessions.delete(portalId);
    }
  }

  closeAll(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }

  shutdown(): void {
    this.closeAll();
  }
}

async function setupAgentSpaceWithActiveCursor(): Promise<{
  dir: string;
  pool: CursorTrackingFakePool;
  engine: InstanceType<typeof AiBrowserEngine>;
  spaceId: string;
  session: CursorTrackingFakeSession;
}> {
  const dir = mkdtempSync(join(tmpdir(), "hp-cursor-cleanup-"));
  const pool = new CursorTrackingFakePool();
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: join(dir, "profile"),
  });

  const opened = await engine.act({
    op: "open",
    actor: "agent",
    agentKey: "agent-cursor-test",
    url: "https://example.com/cursor-demo",
  });
  assert.equal(opened.ok, true);
  assert.ok(opened.spaceId, "Expected spaceId from op=open");

  // Trigger recordCursor(...) via an Agent scroll action.
  const scrolled = await engine.act({
    op: "scroll",
    actor: "agent",
    agentKey: "agent-cursor-test",
    spaceId: opened.spaceId,
    x: 420,
    y: 310,
    deltaY: 240,
    label: "Agent 滚动页面",
  });
  assert.equal(scrolled.ok, true);

  const session = [...pool.sessions.values()][0];
  assert.ok(session, "Expected an active fake CDP session");
  assert.ok(
    session.getCursorOverlay() !== null,
    "Precondition: Agent scroll must install a non-null cursorOverlay on the CDP session",
  );
  const statusBefore = await engine.getStatus();
  const spaceBefore = statusBefore.spaces.find((s) => s.id === opened.spaceId);
  assert.ok(spaceBefore?.cursor, "Precondition: space summary must carry active Agent cursor");

  return { dir, pool, engine, spaceId: opened.spaceId, session };
}

test("BUG-AIB-CURSOR-001 (takeover): AiBrowserEngine clears session setCursorOverlay(null) and sp.cursor on takeover", async () => {
  const { dir, engine, spaceId, session } = await setupAgentSpaceWithActiveCursor();
  try {
    const res = await engine.act({
      op: "takeover",
      actor: "user",
      spaceId,
    });
    assert.equal(res.ok, true);

    assert.equal(
      session.getCursorOverlay(),
      null,
      "op=takeover must call curSess.setCursorOverlay(null) so CDP frames stop carrying stale Agent cursor coordinates",
    );
    assert.equal(
      session.cursorOverlayCalls.at(-1),
      null,
      "Last setCursorOverlay call after takeover must be null",
    );

    const statusAfter = await engine.getStatus();
    const spaceAfter = statusAfter.spaces.find((s) => s.id === spaceId);
    assert.equal(spaceAfter?.cursor, undefined, "sp.cursor must be cleared after takeover");
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BUG-AIB-CURSOR-001 (finish): AiBrowserEngine clears session setCursorOverlay(null) and sp.cursor on finish with kept page", async () => {
  const { dir, engine, spaceId, session } = await setupAgentSpaceWithActiveCursor();
  try {
    const res = await engine.act({
      op: "finish",
      actor: "agent",
      agentKey: "agent-cursor-test",
      spaceId,
      keep: ["p1"],
    });
    assert.equal(res.ok, true);

    assert.equal(
      session.getCursorOverlay(),
      null,
      "op=finish (kept page) must call setCursorOverlay(null) so remaining sessions do not retain a frozen Agent cursor",
    );
    assert.equal(
      session.cursorOverlayCalls.at(-1),
      null,
      "Last setCursorOverlay call after finish must be null",
    );

    const statusAfter = await engine.getStatus();
    const spaceAfter = statusAfter.spaces.find((s) => s.id === spaceId);
    assert.equal(spaceAfter?.cursor, undefined, "sp.cursor must be cleared after finish");
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BUG-AIB-CURSOR-001 (auto-takeover): AiBrowserEngine clears session setCursorOverlay(null) and sp.cursor on human click auto-takeover", async () => {
  const { dir, engine, spaceId, session } = await setupAgentSpaceWithActiveCursor();
  try {
    await engine.dispatchPortalInput(spaceId, {
      type: "pointer",
      action: "click",
      nx: 0.35,
      ny: 0.42,
      button: "left",
    });

    const statusAfter = await engine.getStatus();
    const spaceAfter = statusAfter.spaces.find((s) => s.id === spaceId);
    assert.equal(spaceAfter?.ownership, "user", "Human click must auto-takeover ownership to user");
    assert.equal(
      spaceAfter?.cursor,
      undefined,
      "Human click auto-takeover must clear sp.cursor so ghost pointer disappears immediately",
    );
    assert.equal(
      session.getCursorOverlay(),
      null,
      "Human click auto-takeover must call setCursorOverlay(null) so CDP frames stop emitting stale Agent cursor coordinates",
    );
    assert.equal(
      session.cursorOverlayCalls.at(-1),
      null,
      "Last setCursorOverlay call after human auto-takeover must be null",
    );
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
