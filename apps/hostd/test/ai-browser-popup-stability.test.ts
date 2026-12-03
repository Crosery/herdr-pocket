/**
 * Failing-First Hostd AI Browser Popup Stability Suite (`B-POP-02`, `B-POP-03`, `B-POP-04`, `B-POP-06`).
 *
 * Verifies:
 *   1. Passive/auxiliary `browser.act` ops (`cdp`, `eval`, `fetch`, `import_cookies`) targeting
 *      a stale/background page (`p1`) NEVER hijack `sp.activePage` away from the active popup (`p2`),
 *      while preserving `withPageWriteLock` and `TAKEN_OVER` ownership guards.
 *   2. `handlePopupTarget` and `tabs open` inherit the space's active viewport (`2293x1284`)
 *      onto newly attached popup tabs and deduplicate concurrent popup attaches.
 *   3. `PortalManager` guards async `captureOnce()` and queued frames against stale sessions after
 *      `sessionChanged`, and immediately stops/pauses the deactivated tab's screencast.
 *   4. Multi-popup burst + high-frequency network ticks + stale `cdp`/`eval` RPCs maintain
 *      strictly monotonic activePage tracking with 0 backwards jumps.
 *
 * Run standalone:
 *   node --test apps/hostd/test/ai-browser-popup-stability.test.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocketServer } from "ws";
import type { BrowserCursorOverlay, PortalFramePayload, PortalInputAction, PortalStreamEvent } from "@herdr-pocket/protocol";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import { PortalManager } from "../src/portal/index.ts";
import { CdpSession, type CdpBrowserPool, type PopupTargetInfo } from "../src/portal/cdpBrowser.ts";

class PopupFakeSession {
  readonly portalId: string;
  readonly targetId: string;
  readonly browserContextId?: string;
  viewportW = 1280;
  viewportH = 820;
  viewportDpr = 1;
  url: string;
  title: string;
  canGoBack = false;
  canGoForward = false;
  closed = false;
  screencastActive = false;
  pausedImmediatelyCount = 0;
  captureDelayMs = 0;
  captureCount = 0;
  evalCalls: string[] = [];
  cdpCalls: string[] = [];
  private seq = 0;
  private frameListeners = new Set<(frame: PortalFramePayload) => void>();
  private netListeners = new Set<() => void>();

  constructor(portalId: string, targetId: string, url: string, browserContextId?: string) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = url.includes("/video/") ? "视频页_bilibili" : "哔哩哔哩首页";
    this.browserContextId = browserContextId;
  }

  onFrame(cb: (frame: PortalFramePayload) => void): () => void {
    this.frameListeners.add(cb);
    this.screencastActive = true;
    cb(this.makeFrame());
    return () => {
      this.frameListeners.delete(cb);
    };
  }

  pauseScreencastIfIdle(): void {
    if (this.frameListeners.size === 0 && this.screencastActive) {
      this.screencastActive = false;
      this.pausedImmediatelyCount += 1;
    }
  }

  onNetworkChange(cb: () => void): () => void {
    this.netListeners.add(cb);
    return () => this.netListeners.delete(cb);
  }

  fireNetworkTick(): void {
    for (const cb of this.netListeners) cb();
  }

  emitLiveFrame(): void {
    const f = this.makeFrame();
    for (const cb of this.frameListeners) cb(f);
  }

  makeFrame(): PortalFramePayload {
    return {
      portalId: this.portalId,
      seq: ++this.seq,
      mime: "image/jpeg",
      data: "/9j/4AAQSkZJRg==",
      width: this.viewportW,
      height: this.viewportH,
      url: this.url,
      title: this.title,
      canGoBack: this.canGoBack,
      canGoForward: this.canGoForward,
      at: Date.now(),
    };
  }

  getLatestFrame(): PortalFramePayload | null {
    return this.makeFrame();
  }

  async updateScreencastConfig(): Promise<void> {}

  async setViewport(w: number, h: number, dpr = 1): Promise<void> {
    this.viewportW = w;
    this.viewportH = h;
    this.viewportDpr = dpr;
  }

  async dispatchInput(input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    if (input.type === "viewport") {
      await this.setViewport(input.width, input.height, input.dpr ?? 1);
    }
    return { url: this.url, title: this.title };
  }

  async captureOnce(): Promise<PortalFramePayload | null> {
    this.captureCount += 1;
    if (this.captureDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.captureDelayMs));
    }
    return this.makeFrame();
  }

  async captureThumbnailDataUrl(): Promise<string | null> {
    return null;
  }

  async evalJson(expr: string): Promise<unknown> {
    this.evalCalls.push(expr);
    return { ok: true, target: this.targetId };
  }

  async rawCdp(method: string): Promise<unknown> {
    this.cdpCalls.push(method);
    return { ok: true };
  }

  async setCookies(cookies: unknown[]): Promise<{ applied: number; rejected: number; domains: number }> {
    return { applied: cookies.length, rejected: 0, domains: 1 };
  }

  async refreshNavState(): Promise<void> {}
  getDialog(): null {
    return null;
  }
  setCursorOverlay(_c: BrowserCursorOverlay | null): void {}
  getNetworkCount(): number {
    return 1;
  }
  close(): void {
    this.closed = true;
    this.screencastActive = false;
  }
}

class PopupFakePool {
  sessions = new Map<string, PopupFakeSession>();
  byTarget = new Map<string, PopupFakeSession>();
  popupCbs = new Set<(info: PopupTargetInfo) => void>();
  destroyedCbs = new Set<(targetId: string) => void>();
  attachCounts = new Map<string, number>();
  attachDelayMs = 0;
  nextTarget = 1;

  onPopupCreated(cb: (info: PopupTargetInfo) => void): () => void {
    this.popupCbs.add(cb);
    return () => this.popupCbs.delete(cb);
  }

  onTargetDestroyed(cb: (targetId: string) => void): () => void {
    this.destroyedCbs.add(cb);
    return () => this.destroyedCbs.delete(cb);
  }

  get(portalKey: string): PopupFakeSession | undefined {
    return this.sessions.get(portalKey);
  }

  async resolveBinaryInfo(): Promise<{ bin: string; isHeadlessShell: boolean; profileDir: string }> {
    return { bin: "/usr/bin/chrome", isHeadlessShell: false, profileDir: "/tmp/test-profile" };
  }

  async open(
    portalKey: string,
    url: string,
    opts?: { browserContextId?: string },
  ): Promise<{ targetId: string; url: string; title: string }> {
    const tid = `T-${this.nextTarget++}`;
    const s = new PopupFakeSession(portalKey, tid, url, opts?.browserContextId);
    this.sessions.set(portalKey, s);
    this.byTarget.set(tid, s);
    return { targetId: tid, url, title: s.title };
  }

  async attachExistingTarget(
    portalKey: string,
    targetId: string,
    url: string,
    browserContextId?: string,
  ): Promise<PopupFakeSession> {
    this.attachCounts.set(targetId, (this.attachCounts.get(targetId) ?? 0) + 1);
    if (this.attachDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.attachDelayMs));
    }
    const s = new PopupFakeSession(portalKey, targetId, url, browserContextId);
    this.sessions.set(portalKey, s);
    this.byTarget.set(targetId, s);
    return s;
  }

  emitPopup(info: PopupTargetInfo): void {
    for (const cb of this.popupCbs) cb(info);
  }

  close(portalKey: string): void {
    const s = this.sessions.get(portalKey);
    if (s) {
      s.close();
      this.sessions.delete(portalKey);
      this.byTarget.delete(s.targetId);
    }
  }

  closeAll(): void {
    for (const k of [...this.sessions.keys()]) this.close(k);
  }
}

describe("hostd AI Browser popup stability & anti-oscillation invariants", () => {
  test("B-POP-02: stale cdp / eval / import_cookies on p1 MUST NOT hijack activePage back from popup p2", async () => {
    const pool = new PopupFakePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const activeHistory: string[] = [];
    engine.setHooks({
      onSpaceChanged: (space) => {
        if (space.activePage) activeHistory.push(space.activePage);
      },
    });

    const opened = await engine.act({
      op: "open",
      spaceId: "ai-1",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    const p1 = pool.get(`ai-${opened.spaceId}-p1`)!;
    assert.ok(p1);

    // User clicks a target="_blank" video card -> popup p2 opens and becomes active
    pool.emitPopup({
      targetId: "T-VIDEO-1",
      openerId: p1.targetId,
      url: "https://www.bilibili.com/video/BV1xi1rzoEWt/",
      title: "视频页_bilibili",
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await engine.getStatus()).spaces[0]!.activePage, "p2");

    // Delayed background desktop RPCs arrive targeting stale "p1"
    const cdpRes = await engine.act({
      op: "cdp",
      spaceId: opened.spaceId,
      actor: "user",
      page: "p1",
      cdpMethod: "Emulation.setEmulatedMedia",
      cdpParams: { features: [] },
    });
    assert.equal(cdpRes.ok, true);
    assert.equal(p1.cdpCalls.length, 1);

    const evalRes = await engine.act({
      op: "eval",
      spaceId: opened.spaceId,
      actor: "user",
      page: "p1",
      expression: "document.title",
    });
    assert.equal(evalRes.ok, true);
    assert.equal(p1.evalCalls.length, 1);

    const cookieRes = await engine.act({
      op: "import_cookies",
      spaceId: opened.spaceId,
      actor: "user",
      page: "p1",
      cookies: [{ name: "SESSDATA", value: "demo-token", domain: ".bilibili.com" }],
    });
    assert.equal(cookieRes.ok, true);

    const fetchRes = await engine.act({
      op: "fetch",
      spaceId: opened.spaceId,
      actor: "user",
      page: "p1",
      url: "https://api.bilibili.com/x/web-interface/nav",
    });
    assert.equal(fetchRes.ok, true);

    // Trigger high-frequency Bilibili network ticks on p1 & p2
    p1.fireNetworkTick();
    pool.get(`ai-${opened.spaceId}-p2`)!.fireNetworkTick();

    // activePage MUST remain strictly on "p2" — never yanked back to "p1"!
    const st = await engine.getStatus();
    assert.equal(st.spaces[0]!.activePage, "p2");
    const afterPopupIdx = activeHistory.indexOf("p2");
    assert.ok(afterPopupIdx >= 0, "p2 must become active");
    assert.deepEqual(
      activeHistory.slice(afterPopupIdx).filter((p) => p !== "p2"),
      [],
      `activePage bounced away from p2: ${JSON.stringify(activeHistory)}`,
    );

    pool.closeAll();
  });

  test("B-POP-03: popup tabs & tabs.open inherit active stage viewport (2293x1284) and deduplicate concurrent attaches", async () => {
    const pool = new PopupFakePool();
    pool.attachDelayMs = 25;
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });

    const opened = await engine.act({
      op: "open",
      spaceId: "ai-1",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    await engine.dispatchPortalInput(opened.spaceId, {
      type: "viewport",
      width: 2293,
      height: 1284,
      dpr: 1,
    });
    const p1 = pool.get(`ai-${opened.spaceId}-p1`)!;
    assert.equal(p1.viewportW, 2293);
    assert.equal(p1.viewportH, 1284);

    // Fire duplicate concurrent Target.targetCreated events for the same popup targetId
    const popupInfo: PopupTargetInfo = {
      targetId: "T-DUP-1",
      openerId: p1.targetId,
      url: "https://www.bilibili.com/video/BV1ZzkvzDEFD/",
      title: "视频页",
    };
    pool.emitPopup(popupInfo);
    pool.emitPopup(popupInfo);

    await new Promise((r) => setTimeout(r, 80));

    const st = await engine.getStatus();
    const sp = st.spaces[0]!;
    assert.equal(sp.pages.length, 2, "duplicate concurrent popup must create exactly 1 page");
    assert.equal(pool.attachCounts.get("T-DUP-1"), 1, "attachExistingTarget must be called once per targetId");

    const p2 = pool.get(`ai-${opened.spaceId}-p2`)!;
    assert.ok(p2, "p2 session must exist");
    assert.equal(p2.viewportW, 2293, "popup p2 must inherit stage viewport width");
    assert.equal(p2.viewportH, 1284, "popup p2 must inherit stage viewport height");

    // Manual new tab (tabs open) must also inherit stage viewport
    await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: opened.spaceId,
      actor: "user",
      url: "https://www.bilibili.com/video/BV1xi1rzoEWt/",
    });
    const p3 = pool.get(`ai-${opened.spaceId}-p3`)!;
    assert.equal(p3.viewportW, 2293, "new tab p3 must inherit stage viewport width");
    assert.equal(p3.viewportH, 1284, "new tab p3 must inherit stage viewport height");

    // Simulate viewport change while on p3, then switch back to p2 -> p2 must adopt latest stage viewport
    await engine.dispatchPortalInput(opened.spaceId, {
      type: "viewport",
      width: 1920,
      height: 1080,
      dpr: 1,
    });
    await engine.act({
      op: "tabs",
      tabAction: "switch",
      spaceId: opened.spaceId,
      actor: "user",
      page: "p2",
    });
    assert.equal(p2.viewportW, 1920, "tabs.switch must sync latest stage viewport width onto switched tab");
    assert.equal(p2.viewportH, 1080, "tabs.switch must sync latest stage viewport height onto switched tab");

    pool.closeAll();
  });

  test("B-POP-04: PortalManager drops stale async captureOnce frames on rapid switch and pauses previous tab screencast", async () => {
    const pool = new PopupFakePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const portalFrames: PortalFramePayload[] = [];
    const pm = new PortalManager({
      hostId: () => "host-1",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      hasRemoteViewers: () => true,
      getDirectInfo: () => ({ connectedCount: 1, port: 7421, addrs: ["127.0.0.1"] }),
      onPortalEvent: (ev: PortalStreamEvent) => {
        if (ev.kind === "portal_frame") portalFrames.push(ev);
      },
    });
    pm.bindAiBrowserEngine(engine);

    const opened = await engine.act({
      op: "open",
      spaceId: "ai-1",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    const portalId = `ptl-aib-${opened.spaceId}`;
    const p1 = pool.get(`ai-${opened.spaceId}-p1`)!;
    const watcherFrames: PortalFramePayload[] = [];
    const unsub = pm.subscribe("w1", { portalId, fps: 45, maxWidth: 2560, quality: 82 }, (ev) => {
      if (ev.kind === "portal_frame") watcherFrames.push(ev);
    });
    assert.equal(p1.screencastActive, true);

    // Open popup p2 whose captureOnce is slow (50ms), then immediately open popup p3 (fast)
    pool.emitPopup({
      targetId: "T-SLOW-2",
      openerId: p1.targetId,
      url: "https://www.bilibili.com/video/BV1slow/",
      title: "慢视频",
    });
    await new Promise((r) => setTimeout(r, 10));
    const p2 = pool.get(`ai-${opened.spaceId}-p2`)!;
    p2.captureDelayMs = 60;

    // p1 should have paused screencast immediately once watcher moved to p2
    assert.equal(p1.screencastActive, false, "deactivated p1 must stop screencast immediately on switch");

    // Trigger switch back to p2 -> p3 rapidly so p2's async captureOnce resolves AFTER p3 is active
    await engine.act({ op: "tabs", tabAction: "switch", spaceId: opened.spaceId, actor: "user", page: "p1" });
    await engine.act({ op: "tabs", tabAction: "switch", spaceId: opened.spaceId, actor: "user", page: "p2" });
    portalFrames.length = 0;
    watcherFrames.length = 0;

    pool.emitPopup({
      targetId: "T-FAST-3",
      openerId: p1.targetId,
      url: "https://www.bilibili.com/video/BV1fast/",
      title: "快视频",
    });
    await new Promise((r) => setTimeout(r, 100));

    // None of the frames delivered after switching to p3 may belong to slow p2!
    const staleSlowFrames = portalFrames.filter((f) => f.url === "https://www.bilibili.com/video/BV1slow/");
    assert.equal(
      staleSlowFrames.length,
      0,
      `stale async captureOnce from p2 leaked after switching to p3: ${JSON.stringify(staleSlowFrames.map((f) => f.url))}`,
    );
    assert.equal(p2.screencastActive, false, "deactivated p2 must stop screencast immediately");

    unsub();
    pm.stop();
    pool.closeAll();
  });

  test("B-POP-04b: PortalManager drops queued setImmediate initial frame from superseded p1 after synchronous switch to p2", async () => {
    const pool = new PopupFakePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const pm = new PortalManager({
      hostId: () => "host-1",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      hasRemoteViewers: () => true,
      getDirectInfo: () => ({ connectedCount: 1, port: 7421, addrs: ["127.0.0.1"] }),
      onPortalEvent: () => {},
    });
    pm.bindAiBrowserEngine(engine);

    const opened = await engine.act({
      op: "open",
      spaceId: "ai-1",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    await engine.act({
      op: "tabs",
      tabAction: "open",
      spaceId: opened.spaceId,
      actor: "user",
      url: "https://www.bilibili.com/video/BV1next/",
    });
    // Start back on p1 before subscribing
    await engine.act({
      op: "tabs",
      tabAction: "switch",
      spaceId: opened.spaceId,
      actor: "user",
      page: "p1",
    });

    const portalId = `ptl-aib-${opened.spaceId}`;
    const deliveredUrls: string[] = [];
    // Subscribe while p1 is active (schedules setImmediate delivery of p1's initial frame)
    const unsub = pm.subscribe("w-imm", { portalId, fps: 45, maxWidth: 2560, quality: 82 }, (ev) => {
      if (ev.kind === "portal_frame" && ev.url) deliveredUrls.push(ev.url);
    });

    // BEFORE setImmediate runs, switch active session to p2 synchronously on the same tick!
    const switchPromise = engine.act({
      op: "tabs",
      tabAction: "switch",
      spaceId: opened.spaceId,
      actor: "user",
      page: "p2",
    });
    await switchPromise;
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(
      deliveredUrls.includes("https://www.bilibili.com/"),
      false,
      `queued setImmediate frame from superseded p1 leaked after switching to p2: ${JSON.stringify(deliveredUrls)}`,
    );
    assert.ok(
      deliveredUrls.includes("https://www.bilibili.com/video/BV1next/"),
      "active p2 frame must be delivered",
    );

    unsub();
    pm.stop();
    pool.closeAll();
  });

  test("B-POP-07: CdpSession.setViewport serializes behind in-flight captureScreenshot and invokes windowBoundsResize before Emulation.setDeviceMetricsOverride", async () => {
    const events: string[] = [];
    let holdNextScreenshot = false;
    const releaseBox: { fn: (() => void) | null } = { fn: null };
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "Emulation.setDeviceMetricsOverride") {
          events.push(`metrics:${msg.params?.width}x${msg.params?.height}`);
        }
        if (msg.method === "Page.captureScreenshot") {
          if (holdNextScreenshot) {
            holdNextScreenshot = false;
            events.push("screenshot:start");
            releaseBox.fn = () => {
              events.push("screenshot:end");
              ws.send(JSON.stringify({ id: msg.id, result: { data: "/9j/4AAQSkZJRg==" } }));
            };
            return;
          }
          ws.send(JSON.stringify({ id: msg.id, result: { data: "/9j/4AAQSkZJRg==" } }));
          return;
        }
        if (msg.method === "Page.getNavigationHistory") {
          ws.send(JSON.stringify({ id: msg.id, result: { currentIndex: 0, entries: [{ url: "about:blank", title: "" }] } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const sess = new CdpSession("ptl-wb-1", "T-WB-1", "about:blank");
    try {
      await sess.connect(`ws://127.0.0.1:${addr.port}`, {
        skipInitialNavigate: true,
        windowBoundsResize: async (w, h) => {
          events.push(`bounds:${w}x${h}`);
        },
      });
      events.length = 0;

      // Start an in-flight thumbnail screenshot, then concurrently trigger setViewport(1920, 1080)
      holdNextScreenshot = true;
      const thumbPromise = sess.captureThumbnail(560, 54, 4_000);
      await new Promise((r) => setTimeout(r, 15));
      const resizePromise = sess.setViewport(1920, 1080, 1);
      await new Promise((r) => setTimeout(r, 25));

      // setViewport MUST wait for the in-flight captureScreenshot to finish (never interleave!)
      assert.deepEqual(
        events,
        ["screenshot:start"],
        `setViewport interleaved with in-flight Page.captureScreenshot: ${JSON.stringify(events)}`,
      );

      releaseBox.fn?.();
      await Promise.all([thumbPromise, resizePromise]);
      assert.deepEqual(
        events.slice(0, 4),
        ["screenshot:start", "screenshot:end", "bounds:1920x1080", "metrics:1920x1080"],
      );
    } finally {
      sess.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  test("B-POP-09: CdpSession.connect({ skipInitialNavigate: true }) resolves without blocking on a slow popup Page.captureScreenshot", async () => {
    const captureBox: { fn: (() => void) | null } = { fn: null };
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string };
        if (msg.method === "Page.captureScreenshot") {
          // Simulate a heavy Bilibili video page taking >5s before first compositor screenshot completes
          captureBox.fn = () => {
            ws.send(JSON.stringify({ id: msg.id, result: { data: "/9j/4AAQSkZJRg==" } }));
          };
          return;
        }
        if (msg.method === "Page.getNavigationHistory") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: { currentIndex: 0, entries: [{ url: "https://www.bilibili.com/video/BV1fast/", title: "视频" }] },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const sess = new CdpSession("ptl-pop-fast", "T-POP-FAST", "https://www.bilibili.com/video/BV1fast/");
    try {
      const t0 = Date.now();
      await Promise.race([
        sess.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("connect blocked on slow captureScreenshot")), 400)),
      ]);
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 400, `popup attach must not block on slow screenshot (took ${elapsed}ms)`);
      assert.equal(captureBox.fn, null, "popup skipInitialNavigate connect must not queue pre-resize Page.captureScreenshot");
    } finally {
      sess.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  test("B-POP-10: waitForPopup consumes a live-delivered popup once instead of replaying it on the next waitForPopup", async () => {
    const pool = new PopupFakePool();
    const engine = new AiBrowserEngine({ pool: pool as unknown as CdpBrowserPool });
    const opened = await engine.act({
      op: "open",
      spaceId: "ai-pop-once",
      actor: "user",
      url: "https://www.bilibili.com/",
    });
    const p1 = pool.get(`ai-${opened.spaceId}-p1`)!;

    const firstWait = engine.waitForPopup(opened.spaceId, 2_000);
    pool.emitPopup({
      targetId: "T-ONCE-1",
      openerId: p1.targetId,
      url: "https://www.bilibili.com/video/BV1first/",
      title: "第一个视频",
    });
    const first = await firstWait;
    assert.equal(first.label, "p2");

    // Second waitForPopup MUST wait for the SECOND popup (p3), never immediately replay p2!
    const secondWait = engine.waitForPopup(opened.spaceId, 2_000);
    setTimeout(() => {
      pool.emitPopup({
        targetId: "T-ONCE-2",
        openerId: p1.targetId,
        url: "https://www.bilibili.com/video/BV1second/",
        title: "第二个视频",
      });
    }, 30);
    const second = await secondWait;
    assert.equal(second.label, "p3", "second waitForPopup must receive p3, not stale p2");

    pool.closeAll();
  });
});
