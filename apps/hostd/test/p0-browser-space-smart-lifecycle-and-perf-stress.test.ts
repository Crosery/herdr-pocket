import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  AiBrowserEngine,
  EPHEMERAL_IDLE_REAP_MS,
  FINISHED_AGENT_IDLE_REAP_MS,
  MAX_ACTIVE_BROWSER_SPACES,
} from "../src/aiBrowserEngine.ts";
import type { CdpBrowserPool, CdpSession, PopupTargetInfo } from "../src/portal/cdpBrowser.ts";

class TrackedFakeSession {
  readonly portalId: string;
  readonly targetId: string;
  readonly browserContextId?: string;
  url: string;
  title: string;
  viewportW = 1280;
  viewportH = 820;
  viewportDpr = 1;
  closed = false;
  canGoBack = false;
  canGoForward = false;
  activeWatchers = false;
  rawCdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  private netListeners = new Set<() => void>();
  private cursor: unknown = null;
  private onListenerDelta: (delta: number) => void;

  constructor(
    portalId: string,
    targetId: string,
    url: string,
    browserContextId: string | undefined,
    onListenerDelta: (delta: number) => void,
  ) {
    this.portalId = portalId;
    this.targetId = targetId;
    this.url = url;
    this.title = `Title · ${url}`;
    this.browserContextId = browserContextId;
    this.onListenerDelta = onListenerDelta;
  }

  onNetworkChange(fn: () => void): () => void {
    this.netListeners.add(fn);
    this.onListenerDelta(1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.netListeners.delete(fn);
      this.onListenerDelta(-1);
    };
  }

  getNetworkCount(): number {
    return 0;
  }

  async navigateTo(url: string): Promise<{ url: string; title: string }> {
    this.url = url;
    this.title = `Title · ${url}`;
    return { url: this.url, title: this.title };
  }

  async refreshNavState(): Promise<void> {}

  async evalJson<T = unknown>(): Promise<T> {
    return null as T;
  }

  async rawCdp(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.rawCdpCalls.push({ method, params });
    if (method === "Network.getCookies") {
      return { cookies: [{ name: "sid", value: "ok", domain: "example.com" }] };
    }
    return {};
  }

  setCursorOverlay(c: unknown): void {
    this.cursor = c;
  }

  getCursorOverlay(): unknown {
    return this.cursor;
  }

  setAuthBlackout(): void {}
  hasActiveWatchers(): boolean {
    return this.activeWatchers;
  }
  getLatestFrame(): null {
    return null;
  }
  async setViewport(w: number, h: number, dpr = 1): Promise<void> {
    this.viewportW = w;
    this.viewportH = h;
    this.viewportDpr = dpr;
  }
  close(): void {
    this.closed = true;
  }
}

class TrackedFakePool {
  readonly activeSessions = new Map<string, TrackedFakeSession>();
  readonly allSessions: TrackedFakeSession[] = [];
  readonly activeContexts = new Set<string>();
  createdContextCount = 0;
  disposedContextCount = 0;
  activeNetworkListeners = 0;
  createContextDelayMs?: (seq: number) => number;
  openDelayMs?: (seq: number) => number;
  private nextTargetSeq = 1;
  private nextCtxSeq = 1;
  private popupListeners = new Set<(info: PopupTargetInfo) => void>();
  private destroyListeners = new Set<(targetId: string) => void>();

  onPopupCreated(fn: (info: PopupTargetInfo) => void): () => void {
    this.popupListeners.add(fn);
    return () => this.popupListeners.delete(fn);
  }

  onTargetDestroyed(fn: (targetId: string) => void): () => void {
    this.destroyListeners.add(fn);
    return () => this.destroyListeners.delete(fn);
  }

  async resolveBinaryInfo(): Promise<{ bin: string; isHeadlessShell: boolean; profileDir: string }> {
    return { bin: "/usr/bin/chromium", isHeadlessShell: true, profileDir: "/tmp/pocket-profile" };
  }

  async createBrowserContext(): Promise<string> {
    const seq = this.nextCtxSeq++;
    const waitMs = this.createContextDelayMs?.(seq) ?? 0;
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const ctxId = `ctx-${seq}`;
    this.activeContexts.add(ctxId);
    this.createdContextCount += 1;
    return ctxId;
  }

  async disposeBrowserContext(ctxId: string): Promise<void> {
    if (this.activeContexts.delete(ctxId)) {
      this.disposedContextCount += 1;
    }
  }

  async open(
    portalKey: string,
    url: string,
    opts?: { browserContextId?: string },
  ): Promise<CdpSession> {
    const seq = this.nextTargetSeq++;
    const waitMs = this.openDelayMs?.(seq) ?? 0;
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const targetId = `target-${seq}`;
    const sess = new TrackedFakeSession(
      portalKey,
      targetId,
      url,
      opts?.browserContextId,
      (delta) => {
        this.activeNetworkListeners += delta;
      },
    );
    this.activeSessions.set(portalKey, sess);
    this.allSessions.push(sess);
    return sess as unknown as CdpSession;
  }

  get(portalKey: string): CdpSession | undefined {
    return this.activeSessions.get(portalKey) as unknown as CdpSession | undefined;
  }

  close(portalKey: string): void {
    const sess = this.activeSessions.get(portalKey);
    if (sess) {
      sess.close();
      this.activeSessions.delete(portalKey);
    }
  }

  closeAll(): void {
    for (const sess of this.activeSessions.values()) sess.close();
    this.activeSessions.clear();
  }

  get listenerCount(): number {
    return this.popupListeners.size + this.destroyListeners.size;
  }
}

test("Track 11C-01: op='spaces' returns full overview & implicit agent open reuses same-domain space while never hijacking user or handoff spaces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-11c-smart-"));
  const pool = new TrackedFakePool();
  let clockMs = 1_700_000_000_000;
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: dir,
    reaperIntervalMs: 0,
    now: () => clockMs,
  });

  try {
    // 1) Open a human-owned space and a login-handoff space
    const userSp = await engine.act({
      op: "open",
      url: "https://docs.example.com/manual",
      actor: "user",
      explicitCreate: true,
    });
    assert.equal(userSp.ok, true);
    assert.equal(userSp.ownership, "user");

    const handoffSp = await engine.act({
      op: "open",
      url: "https://auth.example.com/login",
      agentKey: "agent-login",
      explicitCreate: true,
    });
    assert.equal(handoffSp.ok, true);
    const ho = await engine.act({
      op: "handoff",
      spaceId: handoffSp.spaceId,
      agentKey: "agent-login",
      reason: "请完成登录验证",
    });
    assert.equal(ho.ok, true);
    assert.equal(ho.ownership, "agentHandoff");

    clockMs += 2_500;
    const overview1 = await engine.act({ op: "spaces" });
    assert.equal(overview1.ok, true);
    assert.equal(overview1.spaces?.length, 2);
    const userEntry = overview1.spaces?.find((s) => s.spaceId === userSp.spaceId);
    assert.ok(userEntry);
    assert.equal(userEntry.domain, "docs.example.com");
    assert.equal(userEntry.url, "https://docs.example.com/manual");
    assert.equal(userEntry.ownership, "user");
    assert.equal(userEntry.profileMode, "persistent");
    assert.equal(userEntry.profileId, "default");
    assert.equal(userEntry.pageCount, 1);
    assert.ok(userEntry.idleMs >= 2_500);
    assert.ok(userEntry.createdAt > 0);

    // 2) Implicit agent open (no spaceId) MUST NOT hijack active handoff or user space; isolates cleanly
    const news1 = await engine.act({
      op: "open",
      url: "https://news.example.com/home",
      agentKey: "agent-news",
    });
    assert.equal(news1.ok, true);
    assert.notEqual(news1.spaceId, userSp.spaceId);
    assert.notEqual(news1.spaceId, handoffSp.spaceId);
    assert.equal(news1.ownership, "agentWorking");

    // 3) Second implicit open on the SAME domain MUST smartly reuse `news1.spaceId`
    const news2 = await engine.act({
      op: "open",
      url: "https://news.example.com/article-42",
      agentKey: "agent-news",
    });
    assert.equal(news2.ok, true);
    assert.equal(news2.spaceId, news1.spaceId);
    assert.equal(news2.url, "https://news.example.com/article-42");

    // Verify user & handoff spaces remain 100% untouched
    const overview2 = await engine.act({ op: "spaces" });
    assert.equal(overview2.spaces?.length, 3);
    assert.equal(
      overview2.spaces?.find((s) => s.spaceId === userSp.spaceId)?.url,
      "https://docs.example.com/manual",
    );
    assert.equal(
      overview2.spaces?.find((s) => s.spaceId === handoffSp.spaceId)?.ownership,
      "agentHandoff",
    );
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 11C-02: op='finish' supports save_and_close (flushes cookies + returns savedState + destroys), destroy, and keep_for_user", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-11c-finish-"));
  const pool = new TrackedFakePool();
  const closedSpaceIds: string[] = [];
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: dir,
    reaperIntervalMs: 0,
    hooks: { onSpaceClosed: (id) => closedSpaceIds.push(id) },
  });

  try {
    // 1) Persistent save_and_close
    const pSpace = await engine.act({
      op: "open",
      url: "https://portal.example.com/dashboard",
      agentKey: "agent-a",
      explicitCreate: true,
    });
    const pSess = pool.activeSessions.get(`ai-${pSpace.spaceId}-p1`);
    assert.ok(pSess);

    const savedFinish = await engine.act({
      op: "finish",
      spaceId: pSpace.spaceId,
      agentKey: "agent-a",
      disposition: "save_and_close",
      saveState: true,
    });
    assert.equal(savedFinish.ok, true);
    assert.equal(savedFinish.spaceDestroyed, true);
    assert.ok(savedFinish.savedState, "save_and_close MUST return savedState receipt");
    assert.equal(savedFinish.savedState.domain, "portal.example.com");
    assert.equal(savedFinish.savedState.url, "https://portal.example.com/dashboard");
    assert.equal(savedFinish.savedState.profileId, "default");
    assert.equal(savedFinish.savedState.cookiesPersisted, true);
    assert.ok(savedFinish.savedState.savedAt > 0);
    assert.ok(
      pSess.rawCdpCalls.some((c) => c.method === "Network.getCookies"),
      "save_and_close MUST flush cookies via Network.getCookies before teardown",
    );
    assert.equal(pool.activeSessions.size, 0);
    assert.equal(pool.activeNetworkListeners, 0);
    assert.deepEqual(closedSpaceIds, [pSpace.spaceId]);

    // 2) Ephemeral destroy disposes browserContextId with 0 leaks
    const eSpace = await engine.act({
      op: "open",
      url: "https://search.example.com/q=1",
      agentKey: "agent-b",
      profileMode: "ephemeral",
    });
    assert.equal(pool.activeContexts.size, 1);
    const eFinish = await engine.act({
      op: "finish",
      spaceId: eSpace.spaceId,
      agentKey: "agent-b",
      disposition: "destroy",
    });
    assert.equal(eFinish.ok, true);
    assert.equal(eFinish.spaceDestroyed, true);
    assert.equal(pool.activeSessions.size, 0);
    assert.equal(pool.activeContexts.size, 0);
    assert.equal(pool.activeNetworkListeners, 0);

    // 3) keep_for_user hands active page to human without destroying space
    const kSpace = await engine.act({
      op: "open",
      url: "https://report.example.com/view",
      agentKey: "agent-c",
      explicitCreate: true,
    });
    const kFinish = await engine.act({
      op: "finish",
      spaceId: kSpace.spaceId,
      agentKey: "agent-c",
      disposition: "keep_for_user",
    });
    assert.equal(kFinish.ok, true);
    assert.equal(kFinish.spaceDestroyed, false);
    assert.equal(kFinish.ownership, "user");
    const afterKeep = await engine.act({ op: "spaces" });
    assert.equal(afterKeep.spaces?.length, 1);
    assert.equal(afterKeep.spaces?.[0]?.ownership, "user");
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 11C-03: Deterministic idle auto-reaper reaps expired ephemeral & idle AI spaces while strictly protecting user and agentHandoff spaces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-11c-reaper-"));
  const pool = new TrackedFakePool();
  let clockMs = 1_700_100_000_000;
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: dir,
    ephemeralIdleReapMs: 5_000,
    finishedAgentIdleReapMs: 15_000,
    reaperIntervalMs: 0,
    now: () => clockMs,
  });

  try {
    assert.equal(MAX_ACTIVE_BROWSER_SPACES, 6);
    assert.ok(EPHEMERAL_IDLE_REAP_MS > 0);
    assert.ok(FINISHED_AGENT_IDLE_REAP_MS >= EPHEMERAL_IDLE_REAP_MS);

    const userSp = await engine.act({ op: "open", url: "https://user.example.com", actor: "user", explicitCreate: true });
    const handoffSp = await engine.act({ op: "open", url: "https://bank.example.com", agentKey: "a1", explicitCreate: true });
    await engine.act({ op: "handoff", spaceId: handoffSp.spaceId, agentKey: "a1", reason: "2FA" });
    const ephSp = await engine.act({ op: "open", url: "https://temp.example.com", agentKey: "a2", profileMode: "ephemeral" });
    const idleAiSp = await engine.act({ op: "open", url: "https://feed.example.com", agentKey: "a3", explicitCreate: true });

    // Advance past ephemeral threshold only
    clockMs += 5_500;
    const reaped1 = engine.reapIdleSpaces();
    assert.deepEqual(reaped1, [ephSp.spaceId]);
    assert.equal(pool.activeContexts.size, 0, "reaped ephemeral context MUST be disposed");

    // Advance past persistent idle AI threshold
    clockMs += 15_500;
    const reaped2 = engine.reapIdleSpaces();
    assert.deepEqual(reaped2, [idleAiSp.spaceId]);

    // Advance by 24 hours — user & agentHandoff MUST NEVER be reaped!
    clockMs += 24 * 60 * 60_000;
    const reaped3 = engine.reapIdleSpaces();
    assert.deepEqual(reaped3, []);
    const remaining = await engine.act({ op: "spaces" });
    assert.deepEqual(
      remaining.spaces?.map((s) => s.spaceId).sort(),
      [userSp.spaceId, handoffSp.spaceId].sort(),
    );
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 11C-04: 50-round high-stress concurrent open/reuse/ephemeral/finish/LRU quota eviction storm meets all quantitative SLOs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-11c-stress-"));
  const pool = new TrackedFakePool();
  let clockMs = 1_700_200_000_000;
  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: dir,
    maxActiveSpaces: MAX_ACTIVE_BROWSER_SPACES,
    reaperIntervalMs: 0,
    now: () => clockMs,
  });

  try {
    // Seed 1 protected user space + 1 protected handoff space that MUST survive all 50 rounds
    const protectedUser = await engine.act({
      op: "open",
      url: "https://workspace.example.com/main",
      actor: "user",
      explicitCreate: true,
    });
    const protectedHandoff = await engine.act({
      op: "open",
      url: "https://sso.example.com/verify",
      agentKey: "sso-agent",
      explicitCreate: true,
    });
    await engine.act({
      op: "handoff",
      spaceId: protectedHandoff.spaceId,
      agentKey: "sso-agent",
      reason: "请完成 SSO 登录",
    });

    const heapBefore = process.memoryUsage().heapUsed;
    const destroyLatenciesMs: number[] = [];
    let maxObservedSpaces = 0;

    for (let round = 0; round < 50; round += 1) {
      clockMs += 1_000;
      const mode = round % 4;
      if (mode === 0) {
        // Ephemeral burst + immediate destroy
        const res = await engine.act({
          op: "open",
          url: `https://ephemeral-${round}.example.com/item`,
          agentKey: `worker-${round}`,
          profileMode: "ephemeral",
        });
        assert.equal(res.ok, true);
        const t0 = performance.now();
        const fin = await engine.act({
          op: "finish",
          spaceId: res.spaceId,
          agentKey: `worker-${round}`,
          disposition: "destroy",
        });
        destroyLatenciesMs.push(performance.now() - t0);
        assert.equal(fin.ok, true);
        assert.equal(fin.spaceDestroyed, true);
      } else if (mode === 1) {
        // Same-domain smart reuse across two opens then save_and_close
        const o1 = await engine.act({
          op: "open",
          url: `https://shared-domain-${round % 3}.example.com/list`,
          agentKey: "reuse-agent",
        });
        const o2 = await engine.act({
          op: "open",
          url: `https://shared-domain-${round % 3}.example.com/detail/${round}`,
          agentKey: "reuse-agent",
        });
        assert.equal(o1.spaceId, o2.spaceId, "same-domain implicit open MUST reuse space");
        const t0 = performance.now();
        const fin = await engine.act({
          op: "finish",
          spaceId: o2.spaceId,
          agentKey: "reuse-agent",
          disposition: "save_and_close",
          saveState: true,
        });
        destroyLatenciesMs.push(performance.now() - t0);
        assert.equal(fin.ok, true);
        assert.equal(fin.spaceDestroyed, true);
        assert.equal(fin.savedState?.cookiesPersisted, true);
      } else if (mode === 2) {
        // Deliberate quota overflow burst (leaves disposable spaces open so LRU quota eviction kicks in)
        const opened = await Promise.all([
          engine.act({
            op: "open",
            url: `https://burst-a-${round}.example.com`,
            agentKey: `burst-a-${round}`,
            profileMode: "ephemeral",
          }),
          engine.act({
            op: "open",
            url: `https://burst-b-${round}.example.com`,
            agentKey: `burst-b-${round}`,
            explicitCreate: true,
          }),
        ]);
        assert.equal(opened[0]!.ok, true);
        assert.equal(opened[1]!.ok, true);
      } else {
        // Concurrent read-only overview + ephemeral open
        const [ov, opened] = await Promise.all([
          engine.act({ op: "spaces" }),
          engine.act({
            op: "open",
            url: `https://quick-${round}.example.com`,
            agentKey: `quick-${round}`,
            profileMode: "ephemeral",
          }),
        ]);
        assert.equal(ov.ok, true);
        assert.equal(opened.ok, true);
      }

      const snap = await engine.act({ op: "spaces" });
      const count = snap.spaces?.length ?? 0;
      if (count > maxObservedSpaces) maxObservedSpaces = count;
      // SLO 1: Bounded active spaces
      assert.ok(
        count <= MAX_ACTIVE_BROWSER_SPACES,
        `Round ${round}: active spaces ${count} exceeded MAX_ACTIVE_BROWSER_SPACES (${MAX_ACTIVE_BROWSER_SPACES})`,
      );
      // SLO 2: Zero evictions of protected user/handoff spaces
      assert.ok(
        snap.spaces?.some((s) => s.spaceId === protectedUser.spaceId && s.ownership === "user"),
        `Round ${round}: protected user space was evicted or altered!`,
      );
      assert.ok(
        snap.spaces?.some((s) => s.spaceId === protectedHandoff.spaceId && s.ownership === "agentHandoff"),
        `Round ${round}: protected handoff space was evicted or altered!`,
      );
    }

    // SLO 3: Destroy latency < 100ms (max & p99)
    assert.ok(destroyLatenciesMs.length >= 25);
    const maxDestroyMs = Math.max(...destroyLatenciesMs);
    assert.ok(maxDestroyMs < 100, `max finish destroy latency ${maxDestroyMs.toFixed(2)}ms exceeded 100ms SLO`);

    // Close all remaining spaces cleanly and verify ZERO leaks across targets, contexts, listeners
    const finalSpaces = (await engine.act({ op: "spaces" })).spaces ?? [];
    for (const s of finalSpaces) {
      const closed = await engine.act({ op: "finish", spaceId: s.spaceId, actor: "user" });
      assert.equal(closed.ok, true);
      assert.equal(closed.spaceDestroyed, true);
    }
    assert.equal(pool.activeSessions.size, 0, "0 leaked CDP targets allowed");
    assert.equal(pool.activeContexts.size, 0, "0 leaked ephemeral BrowserContexts allowed");
    assert.equal(pool.activeNetworkListeners, 0, "0 leaked network listeners allowed");
    assert.equal(pool.createdContextCount, pool.disposedContextCount, "every created BrowserContext MUST be disposed");

    // SLO 4: Bounded heap growth
    const heapDeltaMiB = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
    assert.ok(heapDeltaMiB < 64, `Heap growth ${heapDeltaMiB.toFixed(2)} MiB exceeded 64 MiB SLO`);
  } finally {
    engine.shutdown();
    assert.equal(pool.listenerCount, 0, "shutdown MUST unregister all pool listeners");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Track 11C-05 (P1-3 & P2-4 regression): active stream watchers never reaped/evicted, 10 staggered concurrent opens never exceed MAX_ACTIVE_BROWSER_SPACES=6, and implicit user open never hijacks agentWorking", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-11c-p1-3-"));
  const pool = new TrackedFakePool();
  let clockMs = 1_700_300_000_000;
  // Staggered async latencies to stress concurrent quota allocation races
  pool.createContextDelayMs = (seq) => (seq % 4) * 8;
  pool.openDelayMs = (seq) => (seq % 3) * 6;

  const engine = new AiBrowserEngine({
    pool: pool as unknown as CdpBrowserPool,
    profileRoot: dir,
    maxActiveSpaces: MAX_ACTIVE_BROWSER_SPACES,
    ephemeralIdleReapMs: 5_000,
    finishedAgentIdleReapMs: 10_000,
    reaperIntervalMs: 0,
    now: () => clockMs,
  });

  try {
    // 1) Watched space MUST NEVER be reaped or LRU-evicted
    const watchedSp = await engine.act({
      op: "open",
      url: "https://live.example.com/stream",
      agentKey: "stream-agent",
      profileMode: "ephemeral",
    });
    const watchedSess = pool.activeSessions.get(`ai-${watchedSp.spaceId}-p1`);
    assert.ok(watchedSess);
    watchedSess.activeWatchers = true;

    clockMs += 60_000; // far beyond ephemeralIdleReapMs (5s)
    assert.deepEqual(engine.reapIdleSpaces(), [], "actively watched space MUST NOT be idle-reaped");

    // 2) Implicit user open (no spaceId) MUST NOT hijack an active agentWorking space
    const aiWorkSp = await engine.act({
      op: "open",
      url: "https://agent-task.example.com/run",
      agentKey: "worker-1",
      explicitCreate: true,
    });
    const implicitUserSp = await engine.act({
      op: "open",
      url: "https://human-browse.example.com/read",
      actor: "user",
    });
    assert.equal(implicitUserSp.ok, true);
    assert.equal(implicitUserSp.ownership, "user");
    assert.notEqual(implicitUserSp.spaceId, aiWorkSp.spaceId, "implicit user open MUST isolate instead of hijacking agentWorking");

    // 3) 10 staggered concurrent opens MUST NEVER exceed MAX_ACTIVE_BROWSER_SPACES (6) at any point
    let maxDuringStorm = 0;
    const pollSpaces = () => {
      const count = engine.listSpaceOverviews().length;
      if (count > maxDuringStorm) maxDuringStorm = count;
    };
    const storm = Array.from({ length: 10 }, (_, idx) =>
      engine
        .act({
          op: "open",
          url: `https://stagger-${idx}.example.com/p`,
          agentKey: `stagger-agent-${idx}`,
          profileMode: "ephemeral",
        })
        .then((res) => {
          pollSpaces();
          return res;
        }),
    );
    const results = await Promise.all(storm);
    pollSpaces();
    for (const r of results) assert.equal(r.ok, true);
    assert.ok(
      maxDuringStorm <= MAX_ACTIVE_BROWSER_SPACES,
      `10 staggered concurrent opens hit ${maxDuringStorm} spaces (ceiling=${MAX_ACTIVE_BROWSER_SPACES})`,
    );
    const finalList = engine.listSpaceOverviews();
    assert.ok(finalList.length <= MAX_ACTIVE_BROWSER_SPACES);
    assert.ok(
      finalList.some((s) => s.spaceId === watchedSp.spaceId),
      "actively watched space MUST survive 10-way quota eviction storm",
    );
    assert.ok(
      finalList.some((s) => s.spaceId === implicitUserSp.spaceId && s.ownership === "user"),
      "user space MUST survive 10-way quota eviction storm",
    );
  } finally {
    engine.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
