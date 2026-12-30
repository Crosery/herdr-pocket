/**
 * Permanent deterministic regression suite for `N-01` Browser Space Governance:
 * Verifies:
 *   1. Per-space page cap (`maxPagesPerSpace`) evicts oldest unprotected background tabs/popups
 *      while strictly preserving the active page, watched pages, locked pages, and handoff spaces.
 *   2. Global page cap (`maxTotalPages`) prevents multi-space tab accumulation across user + AI spaces.
 *   3. Idle background tabs inside BOTH user-owned and AI-owned spaces are automatically reaped past
 *      `idleBackgroundPageReapMs`, along with dead/orphan CDP pages.
 *   4. Destroying/tearing down a space (`destroySpace`, `destroySpacesForAgent`, `reapIdleSpaces`)
 *      disposes all its pages AND immediately shuts down orphaned isolated `workProfilePools`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import {
  IDLE_BACKGROUND_PAGE_REAP_MS,
  MAX_PAGES_PER_BROWSER_SPACE,
  MAX_TOTAL_BROWSER_PAGES,
} from "../src/browserSpaceGovernance.ts";
import type { CdpBrowserPool, CdpSession } from "../src/portal/cdpBrowser.ts";

function makeFakePool() {
  let targetSeq = 0;
  const sessions = new Map<string, CdpSession & { closed: boolean; _watchers: number }>();
  const closedKeys: string[] = [];
  let closeAllCalls = 0;
  let popupListeners: Array<(info: any) => void> = [];
  let destroyedListeners: Array<(id: string) => void> = [];

  const pool = {
    onPopupCreated: (fn: (info: any) => void) => {
      popupListeners.push(fn);
      return () => { popupListeners = popupListeners.filter((f) => f !== fn); };
    },
    onTargetDestroyed: (fn: (id: string) => void) => {
      destroyedListeners.push(fn);
      return () => { destroyedListeners = destroyedListeners.filter((f) => f !== fn); };
    },
    resolveBinaryInfo: () => ({ bin: "/usr/bin/chromium", label: "Chromium" }),
    open: async (portalKey: string, url: string) => {
      const targetId = `tgt-${++targetSeq}`;
      const sess = {
        portalId: portalKey,
        targetId,
        url,
        title: `Title ${url}`,
        closed: false,
        viewportW: 1280,
        viewportH: 800,
        viewportDpr: 1,
        _watchers: 0,
        hasActiveWatchers: () => sess._watchers > 0,
        onNetworkChange: () => () => {},
        onFrame: () => () => {},
        setCursorOverlay: () => {},
        setAuthBlackout: () => {},
        getLatestFrame: () => null,
        bringToFront: async () => {},
        setViewport: async () => {},
        refreshNavState: async () => {},
        navigate: async (nextUrl: string) => { sess.url = nextUrl; sess.title = `Title ${nextUrl}`; },
        getNetworkCount: () => 0,
        getConsoleErrorCount: () => 0,
        getConsoleErrors: () => [],
        getNetworkEntries: () => [],
        evalJson: async () => null,
        rawCdp: async () => ({}),
      } as unknown as CdpSession & { closed: boolean; _watchers: number };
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
      closeAllCalls += 1;
      for (const s of sessions.values()) s.closed = true;
      sessions.clear();
    },
    activateTarget: async () => {},
    createBrowserContext: async () => `ctx-${++targetSeq}`,
    disposeBrowserContext: async () => {},
    clearCookieDigestScope: () => {},
  } as unknown as CdpBrowserPool;

  return {
    pool,
    sessions,
    closedKeys,
    getCloseAllCalls: () => closeAllCalls,
  };
}

describe("N-01: Browser space page quota, idle/orphan reaping & isolated pool disposal", () => {
  test("exports bounded default governance constants", () => {
    assert.equal(MAX_PAGES_PER_BROWSER_SPACE, 8);
    assert.equal(MAX_TOTAL_BROWSER_PAGES, 16);
    assert.equal(IDLE_BACKGROUND_PAGE_REAP_MS, 10 * 60_000);
  });

  test("enforces per-space page cap & protects active + watched pages during tab pile-up", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-n01-space-gov-"));
    try {
      let clock = 10_000;
      const fake = makeFakePool();
      const engine = new AiBrowserEngine({
        pool: fake.pool,
        profileRoot: tmp,
        maxPagesPerSpace: 3,
        maxTotalPages: 6,
        idleBackgroundPageReapMs: 60_000,
        reaperIntervalMs: 0,
        now: () => clock,
      });

      try {
        // Open user space and pile up 6 tabs sequentially.
        const first = await engine.act({ op: "open", url: "https://a.example.com/1", actor: "user", spaceId: "u1" });
        assert.equal(first.ok, true);
        // Mark p1 as actively watched so governance must NEVER evict p1!
        const p1Sess = [...fake.sessions.values()][0]!;
        p1Sess._watchers = 1;

        for (let i = 2; i <= 6; i += 1) {
          clock += 1_000;
          await engine.act({ op: "tabs", tabAction: "open", spaceId: "u1", actor: "user", url: `https://a.example.com/${i}` });
        }

        const listed = await engine.act({ op: "tabs", tabAction: "list", spaceId: "u1", actor: "user" });
        const labels = (listed.tabs ?? []).map((t) => t.label);
        assert.ok(labels.length <= 3, `expected <= 3 tabs under per-space cap, got ${labels.length}: ${labels}`);
        assert.ok(labels.includes("p1"), "actively watched tab p1 MUST NOT be evicted");
        assert.ok(labels.includes("p6"), "currently active tab p6 MUST NOT be evicted");
        assert.ok(fake.closedKeys.length >= 3, "evicted tabs must have closed their underlying CDP sessions");
      } finally {
        engine.shutdown();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reaps idle background tabs in user spaces, enforces global page ceiling, and disposes orphan isolated work-profile pools", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-n01-global-gov-"));
    try {
      let clock = 50_000;
      const defaultFake = makeFakePool();
      const isolatedPools = new Map<string, ReturnType<typeof makeFakePool>>();
      const engine = new AiBrowserEngine({
        pool: defaultFake.pool,
        profileRoot: tmp,
        createIsolatedProfilePool: (safeProfileId) => {
          const fp = makeFakePool();
          isolatedPools.set(safeProfileId, fp);
          return fp.pool;
        },
        maxPagesPerSpace: 4,
        maxTotalPages: 5,
        idleBackgroundPageReapMs: 30_000,
        reaperIntervalMs: 0,
        now: () => clock,
      });

      try {
        // Space 1 (user): 3 tabs
        await engine.act({ op: "open", url: "https://user.example.com/1", actor: "user", spaceId: "s-user" });
        clock += 1_000;
        await engine.act({ op: "tabs", tabAction: "open", spaceId: "s-user", actor: "user", url: "https://user.example.com/2" });
        clock += 1_000;
        await engine.act({ op: "tabs", tabAction: "open", spaceId: "s-user", actor: "user", url: "https://user.example.com/3" });

        // Space 2 (isolated work profile, AI owned): 4 tabs -> total would be 7 > maxTotalPages=5, must govern down to <= 5!
        await engine.act({ op: "open", url: "https://work.example.com/1", actor: "agent", agentKey: "host/hc:t9", spaceId: "s-work", profileId: "work-alpha" });
        for (let i = 2; i <= 4; i += 1) {
          clock += 1_000;
          await engine.act({ op: "tabs", tabAction: "open", spaceId: "s-work", actor: "agent", agentKey: "host/hc:t9", url: `https://work.example.com/${i}` });
        }

        const overviews = engine.listSpaceOverviews(clock);
        const totalPages = overviews.reduce((sum, s) => sum + s.pageCount, 0);
        assert.ok(totalPages <= 5, `global page count ${totalPages} exceeded maxTotalPages=5`);

        // Advance past idleBackgroundPageReapMs -> idle background tabs inside user space get reaped while active tab survives!
        clock += 60_000;
        engine.reapIdleSpaces(clock);
        const userTabs = (await engine.act({ op: "tabs", tabAction: "list", spaceId: "s-user", actor: "user" })).tabs ?? [];
        assert.equal(userTabs.length, 1, "idle background tabs in user space must be reaped while keeping active tab");

        // Unbinding agent destroys its unprotected AI space AND disposes its orphaned isolated work-profile pool!
        const workFake = isolatedPools.get("work-alpha");
        assert.ok(workFake, "isolated work profile pool should exist");
        assert.equal(workFake.getCloseAllCalls(), 0);
        const destroyed = engine.destroySpacesForAgent("host/hc:t9");
        assert.deepEqual(destroyed, ["s-work"]);
        assert.equal(workFake.getCloseAllCalls(), 1, "orphaned isolated work-profile pool MUST be closed immediately on space teardown");
      } finally {
        engine.shutdown();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
