/**
 * Permanent deterministic regression suite for AI Browser Space Anti-Accumulation Governance:
 *  1. Reuse-first preference: implicit AI `op="open"` reuses an existing compatible AI space
 *     (same-domain first, then MRU unpinned AI space) even when `activeSpaceId` is user/handoff.
 *  2. Tiered idle auto-GC:
 *     - Tier 1 (`AI_SPACE_IDLE_HIBERNATE_MS` = 2m): unpinned idle AI space auto-hibernates,
 *       releasing CDP page sessions while retaining URL/title metadata and waking transparently on demand.
 *     - Tier 2 (`AI_SPACE_IDLE_CLOSE_MS` = 10m): continuously idle unpinned AI space auto-closes
 *       and disposes its BrowserContext with zero target/listener/context leaks.
 *  3. Active AI concurrency cap (`MAX_CONCURRENT_ACTIVE_AI_SPACES` = 3): opening a 4th concurrent
 *     unpinned AI space LRU-hibernates the oldest unprotected AI space immediately.
 *  4. Strict protection invariants: manually pinned (`op="pin"`), user-owned (`ownership="user"`),
 *     human handoff (`ownership="agentHandoff"`), and actively watched (`hasActiveWatchers()`)
 *     spaces are NEVER auto-hibernated, auto-closed, LRU-evicted, or closed by `op="clean_idle"`.
 *  5. Manual `op="hibernate"`, `op="pin"`, and 1-click `op="clean_idle"` work deterministically.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import {
  AI_SPACE_IDLE_CLOSE_MS,
  AI_SPACE_IDLE_HIBERNATE_MS,
  MAX_CONCURRENT_ACTIVE_AI_SPACES,
} from "../src/browserSpaceGovernance.ts";
import type { CdpBrowserPool, CdpSession } from "../src/portal/cdpBrowser.ts";

interface FakeSession extends CdpSession {
  closed: boolean;
  _watchers: number;
}

function makeFakePool() {
  let targetSeq = 0;
  let ctxSeq = 0;
  const sessions = new Map<string, FakeSession>();
  const activeContexts = new Set<string>();
  const closedKeys: string[] = [];
  let createdContexts = 0;
  let disposedContexts = 0;
  let activeNetListeners = 0;
  let popupListeners: Array<(info: any) => void> = [];
  let destroyedListeners: Array<(id: string) => void> = [];

  const pool = {
    onPopupCreated: (fn: (info: any) => void) => {
      popupListeners.push(fn);
      return () => {
        popupListeners = popupListeners.filter((f) => f !== fn);
      };
    },
    onTargetDestroyed: (fn: (id: string) => void) => {
      destroyedListeners.push(fn);
      return () => {
        destroyedListeners = destroyedListeners.filter((f) => f !== fn);
      };
    },
    resolveBinaryInfo: async () => ({ bin: "/usr/bin/chromium", isHeadlessShell: true, profileDir: "/tmp/pocket" }),
    createBrowserContext: async () => {
      const id = `ctx-${++ctxSeq}`;
      activeContexts.add(id);
      createdContexts += 1;
      return id;
    },
    disposeBrowserContext: async (id: string) => {
      if (activeContexts.delete(id)) disposedContexts += 1;
    },
    open: async (portalKey: string, url: string) => {
      const targetId = `tgt-${++targetSeq}`;
      const sess = {
        portalId: portalKey,
        targetId,
        url,
        title: `Page ${url}`,
        closed: false,
        viewportW: 1280,
        viewportH: 800,
        viewportDpr: 1,
        canGoBack: false,
        canGoForward: false,
        _watchers: 0,
        hasActiveWatchers: () => sess._watchers > 0,
        onNetworkChange: () => {
          activeNetListeners += 1;
          let alive = true;
          return () => {
            if (!alive) return;
            alive = false;
            activeNetListeners -= 1;
          };
        },
        onFrame: () => () => {},
        setCursorOverlay: () => {},
        setAuthBlackout: () => {},
        getLatestFrame: () => null,
        bringToFront: async () => {},
        setViewport: async () => {},
        refreshNavState: async () => {},
        navigateTo: async (nextUrl: string) => {
          sess.url = nextUrl;
          sess.title = `Page ${nextUrl}`;
          return { url: sess.url, title: sess.title };
        },
        getNetworkCount: () => 0,
        getConsoleErrorCount: () => 0,
        getConsoleErrors: () => [],
        getNetworkEntries: () => [],
        evalJson: async () => null,
        rawCdp: async () => ({}),
      } as unknown as FakeSession;
      sessions.set(portalKey, sess);
      return sess;
    },
    get: (portalKey: string) => sessions.get(portalKey),
    close: (portalKey: string) => {
      const s = sessions.get(portalKey);
      if (s) s.closed = true;
      sessions.delete(portalKey);
      closedKeys.push(portalKey);
    },
    closeAll: () => {
      for (const s of sessions.values()) s.closed = true;
      sessions.clear();
    },
    clearCookieDigestScope: () => {},
  } as unknown as CdpBrowserPool;

  return {
    pool,
    sessions,
    activeContexts,
    closedKeys,
    getCreatedContexts: () => createdContexts,
    getDisposedContexts: () => disposedContexts,
    getActiveNetListeners: () => activeNetListeners,
  };
}

describe("AI Browser Space Anti-Accumulation Governance (v0.3.46-beta.32)", () => {
  test("exports documented semantic governance thresholds", () => {
    assert.equal(AI_SPACE_IDLE_HIBERNATE_MS, 2 * 60_000);
    assert.equal(AI_SPACE_IDLE_CLOSE_MS, 10 * 60_000);
    assert.equal(MAX_CONCURRENT_ACTIVE_AI_SPACES, 3);
  });

  test("tiered auto-GC hibernates idle AI space at 2m, wakes transparently on demand, and closes continuously idle AI space at 10m", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-tiered-gc-"));
    const fake = makeFakePool();
    let clock = 1_700_000_000_000;
    const engine = new AiBrowserEngine({
      pool: fake.pool,
      profileRoot: dir,
      reaperIntervalMs: 0,
      now: () => clock,
    });

    try {
      const aiSp = await engine.act({
        op: "open",
        url: "https://docs.example.com/guide",
        agentKey: "agent-docs",
        profileMode: "ephemeral",
      });
      assert.equal(aiSp.ok, true);
      assert.equal(fake.sessions.size, 1);
      assert.equal(fake.activeContexts.size, 1);

      // Advance past Tier 1 (2m) but before Tier 2 (10m) -> auto-hibernates without destroying space metadata.
      clock += AI_SPACE_IDLE_HIBERNATE_MS + 1_000;
      const reapedAt2m = engine.reapIdleSpaces(clock);
      assert.deepEqual(reapedAt2m, [], "2m idle should hibernate, not yet close");
      assert.equal(fake.sessions.size, 0, "hibernation MUST release live CDP page sessions immediately");
      assert.equal(fake.getActiveNetListeners(), 0, "hibernation MUST unsubscribe network listeners");

      const statusAfterHib = await engine.getStatus();
      const hibSummary = statusAfterHib.spaces.find((s) => s.id === aiSp.spaceId);
      assert.ok(hibSummary, "hibernated space metadata MUST remain visible for resume");
      assert.equal(hibSummary.hibernated, true);
      assert.equal(hibSummary.owner, "ai");
      assert.equal(hibSummary.pages[0]?.url, "https://docs.example.com/guide");

      // Re-opening/waking the hibernated space without an explicit URL restores its saved URL transparently.
      clock += 5_000;
      const woken = await engine.act({
        op: "open",
        spaceId: aiSp.spaceId,
        agentKey: "agent-docs",
      });
      assert.equal(woken.ok, true);
      assert.equal(woken.url, "https://docs.example.com/guide");
      assert.equal(fake.sessions.size, 1, "waking a hibernated space must reopen its live CDP session");
      const statusAfterWake = await engine.getStatus();
      assert.equal(statusAfterWake.spaces.find((s) => s.id === aiSp.spaceId)?.hibernated, undefined);

      // Now stay continuously idle past Tier 2 (10m) -> auto-closed and BrowserContext disposed with zero leaks.
      clock += AI_SPACE_IDLE_CLOSE_MS + 1_000;
      const reapedAt10m = engine.reapIdleSpaces(clock);
      assert.deepEqual(reapedAt10m, [aiSp.spaceId]);
      assert.equal(fake.sessions.size, 0);
      assert.equal(fake.activeContexts.size, 0);
      assert.equal(fake.getCreatedContexts(), fake.getDisposedContexts());
      assert.equal(fake.getActiveNetListeners(), 0);
    } finally {
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces max-3 concurrent active AI spaces via LRU hibernation while protecting user, pinned, handoff, and watched spaces", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-cap-protect-"));
    const fake = makeFakePool();
    let clock = 1_700_100_000_000;
    const engine = new AiBrowserEngine({
      pool: fake.pool,
      profileRoot: dir,
      reaperIntervalMs: 0,
      now: () => clock,
    });

    try {
      // Seed protected user space + protected handoff space (neither counts against unpinned disposable AI cap eviction).
      const userSp = await engine.act({ op: "open", url: "https://user.example.com", actor: "user", explicitCreate: true });
      clock += 1_000;
      const handoffSp = await engine.act({ op: "open", url: "https://auth.example.com", agentKey: "a-auth", explicitCreate: true });
      await engine.act({ op: "handoff", spaceId: handoffSp.spaceId, agentKey: "a-auth", reason: "请完成登录验证" });

      // Open 4 concurrent AI spaces; pin the 1st AI space and attach a live viewer to the 2nd.
      clock += 1_000;
      const ai1 = await engine.act({ op: "open", url: "https://one.example.com", agentKey: "a1", explicitCreate: true });
      const pinRes = await engine.act({ op: "pin", spaceId: ai1.spaceId, actor: "user", pinned: true });
      assert.equal(pinRes.ok, true);
      assert.equal(pinRes.pinned, true);

      clock += 1_000;
      const ai2 = await engine.act({ op: "open", url: "https://two.example.com", agentKey: "a2", explicitCreate: true });
      const ai2Sess = fake.sessions.get(`ai-${ai2.spaceId}-p1`);
      assert.ok(ai2Sess);
      ai2Sess._watchers = 1;

      clock += 1_000;
      const ai3 = await engine.act({ op: "open", url: "https://three.example.com", agentKey: "a3", explicitCreate: true });
      clock += 1_000;
      const ai4 = await engine.act({ op: "open", url: "https://four.example.com", agentKey: "a4", explicitCreate: true });

      const overviews = engine.listSpaceOverviews(clock);
      // ai1 (pinned), ai2 (watched), handoffSp (agentHandoff), userSp (user) MUST stay live;
      // ai3 (oldest unprotected AI space) MUST be LRU-hibernated when ai4 pushes live AI spaces above 3!
      assert.equal(overviews.find((s) => s.spaceId === userSp.spaceId)?.hibernated, undefined);
      assert.equal(overviews.find((s) => s.spaceId === handoffSp.spaceId)?.hibernated, undefined);
      assert.equal(overviews.find((s) => s.spaceId === ai1.spaceId)?.hibernated, undefined);
      assert.equal(overviews.find((s) => s.spaceId === ai1.spaceId)?.pinned, true);
      assert.equal(overviews.find((s) => s.spaceId === ai2.spaceId)?.hibernated, undefined);
      assert.equal(overviews.find((s) => s.spaceId === ai3.spaceId)?.hibernated, true, "oldest unpinned AI space MUST LRU-hibernate");
      assert.equal(overviews.find((s) => s.spaceId === ai4.spaceId)?.hibernated, undefined);

      // 1-click clean_idle MUST close only unprotected AI spaces (ai3, ai4) and preserve user, handoff, pinned ai1, and watched ai2!
      const cleaned = await engine.act({ op: "clean_idle", actor: "user" });
      assert.equal(cleaned.ok, true);
      assert.deepEqual([...(cleaned.cleanedSpaceIds ?? [])].sort(), [ai3.spaceId, ai4.spaceId].sort());
      assert.equal(cleaned.skippedProtectedCount, 4);

      // Advance 24h: pinned ai1, watched ai2, handoffSp, and userSp MUST still never be auto-reaped.
      clock += 24 * 60 * 60_000;
      assert.deepEqual(engine.reapIdleSpaces(clock), []);
      const survivors = engine.listSpaceOverviews(clock).map((s) => s.spaceId).sort();
      assert.deepEqual(survivors, [ai1.spaceId, ai2.spaceId, handoffSp.spaceId, userSp.spaceId].sort());
    } finally {
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("implicit AI open prefers reusing existing compatible AI space even when activeSpaceId is user-owned, and supports manual hibernate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-reuse-"));
    const fake = makeFakePool();
    let clock = 1_700_200_000_000;
    const engine = new AiBrowserEngine({
      pool: fake.pool,
      profileRoot: dir,
      reaperIntervalMs: 0,
      now: () => clock,
    });

    try {
      // Create an AI space, then switch activeSpaceId to a user space.
      const aiFirst = await engine.act({ op: "open", url: "https://search.example.com/q=1", agentKey: "assistant" });
      clock += 1_000;
      const userActive = await engine.act({ op: "open", url: "https://portal.example.com", actor: "user", explicitCreate: true });
      assert.notEqual(userActive.spaceId, aiFirst.spaceId);

      // Manual hibernate on the AI space releases its CDP session while keeping metadata.
      const hib = await engine.act({ op: "hibernate", spaceId: aiFirst.spaceId, actor: "user" });
      assert.equal(hib.ok, true);
      assert.equal(hib.hibernated, true);
      assert.equal(fake.sessions.has(`ai-${aiFirst.spaceId}-p1`), false);

      // Next implicit AI open (different domain, activeSpaceId is userActive) MUST reuse aiFirst instead of spawning a new space!
      clock += 1_000;
      const aiSecond = await engine.act({ op: "open", url: "https://news.example.com/top", agentKey: "assistant" });
      assert.equal(aiSecond.ok, true);
      assert.equal(aiSecond.spaceId, aiFirst.spaceId, "implicit AI open MUST reuse existing unpinned AI space instead of piling up");
      assert.equal(aiSecond.url, "https://news.example.com/top");
      assert.equal(engine.listSpaceOverviews(clock).length, 2, "total spaces MUST remain 2 (user + reused AI)");
    } finally {
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces lease, ownership, pin, watcher, and lock isolation on pin / hibernate / clean_idle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-lease-guards-"));
    const fake = makeFakePool();
    let clock = 1_700_300_000_000;
    const engine = new AiBrowserEngine({
      pool: fake.pool,
      profileRoot: dir,
      reaperIntervalMs: 0,
      now: () => clock,
    });

    try {
      const userSp = await engine.act({ op: "open", url: "https://user.example.com", actor: "user", explicitCreate: true });
      const agentASp = await engine.act({ op: "open", url: "https://agent-a.example.com", agentKey: "agent-A", explicitCreate: true });
      const agentBSp = await engine.act({ op: "open", url: "https://agent-b.example.com", agentKey: "agent-B", explicitCreate: true });

      // 1) Cross-agent & user-space `pin` guards
      const agentPinUser = await engine.act({ op: "pin", spaceId: userSp.spaceId, actor: "agent", agentKey: "agent-A", pinned: true });
      assert.equal(agentPinUser.ok, false);
      assert.equal(agentPinUser.code, "TAKEN_OVER");

      const agentBPinA = await engine.act({ op: "pin", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-B", pinned: true });
      assert.equal(agentBPinA.ok, false);
      assert.equal(agentBPinA.code, "SPACE_LEASE_CONFLICT");

      // User pins agentASp -> even agent-A MUST NOT be able to unpin it; user CAN unpin it later.
      const userPinA = await engine.act({ op: "pin", spaceId: agentASp.spaceId, actor: "user", pinned: true });
      assert.equal(userPinA.ok, true);
      assert.equal(userPinA.pinned, true);
      const agentAUnpin = await engine.act({ op: "pin", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-A", pinned: false });
      assert.equal(agentAUnpin.ok, false);
      assert.equal(agentAUnpin.code, "PIN_USER_ONLY");

      // 2) Cross-agent, user-space, pinned, and watched `hibernate` guards
      const agentHibUser = await engine.act({ op: "hibernate", spaceId: userSp.spaceId, actor: "agent", agentKey: "agent-A" });
      assert.equal(agentHibUser.ok, false);
      assert.equal(agentHibUser.code, "TAKEN_OVER");

      const agentBHibA = await engine.act({ op: "hibernate", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-B" });
      assert.equal(agentBHibA.ok, false);
      assert.equal(agentBHibA.code, "SPACE_LEASE_CONFLICT");

      const agentAHibPinned = await engine.act({ op: "hibernate", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-A" });
      assert.equal(agentAHibPinned.ok, false);
      assert.equal(agentAHibPinned.code, "PIN_PROTECTED");

      // Unpin agentASp as user, attach live viewer watcher -> agent-A still MUST NOT hibernate watched space!
      await engine.act({ op: "pin", spaceId: agentASp.spaceId, actor: "user", pinned: false });
      const sessA = fake.sessions.get(`ai-${agentASp.spaceId}-p1`);
      assert.ok(sessA);
      sessA._watchers = 1;
      const agentAHibWatched = await engine.act({ op: "hibernate", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-A" });
      assert.equal(agentAHibWatched.ok, false);
      assert.equal(agentAHibWatched.code, "WATCHER_PROTECTED");
      sessA._watchers = 0;

      // 3) `hibernate` respects `withSpaceLocks` (never tears down CDP session mid-flight during concurrent navigate!)
      let releaseNav!: () => void;
      const navInFlight = new Promise<void>((resolve) => { releaseNav = resolve; });
      let navStarted = false;
      let sessionClosedDuringNav = false;
      sessA.navigateTo = async (nextUrl: string) => {
        navStarted = true;
        await navInFlight;
        sessionClosedDuringNav = sessA.closed;
        sessA.url = nextUrl;
        return { url: nextUrl, title: `Page ${nextUrl}` };
      };
      const navPromise = engine.act({ op: "navigate", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-A", url: "https://agent-a.example.com/step2" });
      while (!navStarted) await new Promise((r) => setTimeout(r, 2));
      const hibPromise = engine.act({ op: "hibernate", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-A" });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(sessA.closed, false, "hibernate MUST wait for in-flight page lock before closing CDP session");
      releaseNav();
      const [navRes, hibRes] = await Promise.all([navPromise, hibPromise]);
      assert.equal(navRes.ok, true);
      assert.equal(sessionClosedDuringNav, false, "CDP session MUST NOT close while navigate is in flight");
      assert.equal(hibRes.ok, true);
      assert.equal(hibRes.hibernated, true);

      // 4) `clean_idle` cross-agent lease isolation + active inter-turn grace for AI callers
      // Wake agent-A space fresh (lastUsedAt = clock) while agent-B space was also just touched (2s ago).
      clock += 2_000;
      await engine.act({ op: "open", spaceId: agentASp.spaceId, actor: "agent", agentKey: "agent-A" });

      // Agent B calling clean_idle MUST NOT tear down Agent A's active space OR its own freshly-used space!
      const agentBCleanEarly = await engine.act({ op: "clean_idle", actor: "agent", agentKey: "agent-B" });
      assert.equal(agentBCleanEarly.ok, true);
      assert.deepEqual(agentBCleanEarly.cleanedSpaceIds, []);
      assert.equal(engine.listSpaceOverviews(clock).length, 3);

      // Advance past AI_SPACE_IDLE_HIBERNATE_MS (2m): Agent B calling clean_idle cleans ONLY Agent B's own idle space,
      // strictly preserving Agent A's space and userSp!
      clock += AI_SPACE_IDLE_HIBERNATE_MS + 1_000;
      const agentBCleanIdle = await engine.act({ op: "clean_idle", actor: "agent", agentKey: "agent-B" });
      assert.equal(agentBCleanIdle.ok, true);
      assert.deepEqual(agentBCleanIdle.cleanedSpaceIds, [agentBSp.spaceId]);
      assert.deepEqual(
        engine.listSpaceOverviews(clock).map((s) => s.spaceId).sort(),
        [agentASp.spaceId, userSp.spaceId].sort(),
      );

      // User calling clean_idle cleans unprotected agentASp while preserving userSp!
      const userClean = await engine.act({ op: "clean_idle", actor: "user" });
      assert.equal(userClean.ok, true);
      assert.deepEqual(userClean.cleanedSpaceIds, [agentASp.spaceId]);
      assert.deepEqual(engine.listSpaceOverviews(clock).map((s) => s.spaceId), [userSp.spaceId]);
    } finally {
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
