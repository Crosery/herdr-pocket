import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { countBrowserTopbarSummary } from "../src/lib/browserTabBadges.ts";
import {
  acquireWebglSlot,
  getActiveWebglPoolCount,
  markWebglSlotInactive,
  releaseInactiveWebglOnHide,
  releaseWebglSlot,
} from "../src/lib/terminalWebglPool.ts";

describe("B-PCT-02: exact fractional terminal cell width eliminates initial cols overestimate", () => {
  test("computeExactTerminalGrid uses real measured fractional cellW instead of Math.round(fs * 0.6)", async () => {
    const {
      computeExactTerminalGrid,
      recordMeasuredTerminalCellCss,
      resetMeasuredTerminalCellCss,
    } = await import("../src/lib/terminalGrid.ts");

    resetMeasuredTerminalCellCss();
    // Without measurement, fallback uses accurate fractional 0.605 * fontSize (not Math.round(14 * 0.6) = 8).
    const fallback = computeExactTerminalGrid({
      availWidthPx: 1040,
      availHeightPx: 640,
      fontSize: 14,
      lineHeightRatio: 1.15,
    });
    // 1040 / (14 * 0.6) = 123.8 -> 123; naive Math.round(8.4)=8 gave 130 (7 cols too wide -> wraps zsh %).
    assert.ok(fallback.cols <= 124, `fallback cols (${fallback.cols}) must not overestimate like rounded 8px cellW (130)`);

    // Once TerminalSurface records actual fractional glyph metrics (e.g. 8.43px x 16.1px), grid matches FitAddon to ±0 cols.
    recordMeasuredTerminalCellCss(14, 1.15, 8.43, 16.1);
    const exact = computeExactTerminalGrid({
      availWidthPx: 1040,
      availHeightPx: 640,
      fontSize: 14,
      lineHeightRatio: 1.15,
    });
    assert.equal(exact.cols, Math.floor(1040 / 8.43));
    assert.equal(exact.rows, Math.floor(640 / 16.1));

    // Font size change invalidates stale measurement so a new fontSize doesn't reuse old cellW.
    const differentFont = computeExactTerminalGrid({
      availWidthPx: 1040,
      availHeightPx: 640,
      fontSize: 18,
      lineHeightRatio: 1.15,
    });
    assert.ok(differentFont.cols < exact.cols, "changing fontSize must not reuse stale smaller cellW");
    resetMeasuredTerminalCellCss();
  });
});

describe("B-BGT-01: Topbar browser badge 2-vs-0 ghost count bug & 200-step state-machine SSOT", () => {
  test("reproduces user bug: browser.status=[] on polled host with 2 stale zombie portals MUST return totalSpaces=0 (never 2)", () => {
    const zombiePortals = [
      { id: "ptl-aib-sp1", hostId: "h1", aiBrowserSpaceId: "sp1", aiBrowserOwnership: "user", aiBrowserPages: [{ label: "p1", url: "https://example.com", active: true }] },
      { id: "ptl-aib-sp2", hostId: "h1", aiBrowserSpaceId: "sp2", aiBrowserOwnership: "agentWorking", aiBrowserPages: [{ label: "p1", url: "https://example.org", active: true }] },
    ];
    const hubSpacesByHost = { h1: [] };
    const summary = countBrowserTopbarSummary(zombiePortals, hubSpacesByHost, [], [], {
      onlineHostIds: new Set(["h1"]),
      polledHostIds: new Set(["h1"]),
      deletedSpaceKeys: new Set(),
    });
    assert.deepEqual(summary, { totalSpaces: 0, totalPages: 0, running: 0, handoff: 0 });
  });

  test("offline hosts and deleted tombstones are strictly excluded from topbar badge", () => {
    const portals = [
      { id: "ptl-aib-off", hostId: "h-offline", aiBrowserSpaceId: "sp-off", aiBrowserOwnership: "agentHandoff" },
      { id: "ptl-aib-del", hostId: "h-online", aiBrowserSpaceId: "sp-del", aiBrowserOwnership: "user" },
      { id: "ptl-aib-live", hostId: "h-online", aiBrowserSpaceId: "sp-live", aiBrowserOwnership: "user" },
    ];
    const hubSpacesByHost = {
      "h-offline": [{ id: "sp-off", ownership: "agentHandoff", pages: [{ label: "p1" }] }],
      "h-online": [
        { id: "sp-del", ownership: "user", pages: [{ label: "p1" }] },
        { id: "sp-live", ownership: "user", pages: [{ label: "p1" }] },
      ],
    };
    const summary = countBrowserTopbarSummary(portals, hubSpacesByHost, [], [], {
      onlineHostIds: new Set(["h-online"]),
      polledHostIds: new Set(["h-online"]),
      deletedSpaceKeys: new Set(["h-online:sp-del"]),
    });
    assert.equal(summary.totalSpaces, 1);
    assert.equal(summary.running, 0);
    assert.equal(summary.handoff, 0);
  });

  test("portalClient reconciliation prunes disappeared items on stream_open live and browser.status=[]", async () => {
    const {
      reconcilePortalItemsForHost,
      pruneAiBrowserPortalsNotInSpaces,
    } = await import("../src/lib/portalClient.ts");

    const initial: Record<string, any> = {
      "ptl-aib-1": { id: "ptl-aib-1", hostId: "h1", aiBrowserSpaceId: "sp1", updatedAt: 10 },
      "ptl-aib-2": { id: "ptl-aib-2", hostId: "h1", aiBrowserSpaceId: "sp2", updatedAt: 20 },
      "ptl-win-1": { id: "ptl-win-1", hostId: "h1", kind: "window", updatedAt: 30 },
      "ptl-aib-h2": { id: "ptl-aib-h2", hostId: "h2", aiBrowserSpaceId: "sp9", updatedAt: 40 },
    };

    // Host h1 reports 0 live AI browser spaces -> both h1 AI browser portals pruned, non-browser window & h2 untouched.
    const afterBrowserStatus = pruneAiBrowserPortalsNotInSpaces(initial, "h1", new Set());
    assert.equal(afterBrowserStatus["ptl-aib-1"], undefined);
    assert.equal(afterBrowserStatus["ptl-aib-2"], undefined);
    assert.ok(afterBrowserStatus["ptl-win-1"], "non-AI-browser window portal must stay intact");
    assert.ok(afterBrowserStatus["ptl-aib-h2"], "other host portals must stay intact");

    // Host h1 stream_open live reports items: [] -> ALL h1 portals pruned, h2 untouched.
    const afterStreamOpenEmpty = reconcilePortalItemsForHost(initial, "h1", []);
    assert.equal(Object.keys(afterStreamOpenEmpty).length, 1);
    assert.ok(afterStreamOpenEmpty["ptl-aib-h2"]);
  });

  test("200-step deterministic randomized state machine: topbar totalSpaces ALWAYS equals Hub visible entry count", () => {
    let seed = 0x51a7e123;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const hosts = ["h1", "h2", "h3"];
    const online = new Set<string>(["h1", "h2"]);
    const polled = new Set<string>(["h1", "h2"]);
    const deleted = new Set<string>();
    const hubByHost: Record<string, Array<{ id: string; ownership: string; pages: Array<{ label: string }> }>> = {
      h1: [],
      h2: [],
      h3: [],
    };
    const portals: Array<Record<string, unknown>> = [];
    const tabs: Array<Record<string, unknown>> = [];
    let spaceSeq = 1;

    for (let step = 0; step < 200; step += 1) {
      const op = Math.floor(nextRand() * 7);
      const h = hosts[Math.floor(nextRand() * hosts.length)]!;
      if (op === 0) {
        // Create space on host (may also emit portal)
        const sid = `sp-${spaceSeq++}`;
        const own = nextRand() < 0.3 ? "agentWorking" : nextRand() < 0.5 ? "agentHandoff" : "user";
        hubByHost[h]!.push({ id: sid, ownership: own, pages: [{ label: "p1" }] });
        if (nextRand() < 0.8) {
          portals.push({ id: `ptl-aib-${sid}`, hostId: h, aiBrowserSpaceId: sid, aiBrowserOwnership: own });
        }
      } else if (op === 1 && hubByHost[h]!.length > 0) {
        // Host closes space (browser.status drops it, zombie portal may linger!)
        const removed = hubByHost[h]!.pop()!;
        if (nextRand() < 0.5) {
          deleted.add(`${h}:${removed.id}`);
        }
      } else if (op === 2) {
        // Toggle host online/offline
        if (online.has(h)) online.delete(h);
        else online.add(h);
      } else if (op === 3) {
        // Inject zombie portal for a non-existent space on a polled host
        portals.push({
          id: `ptl-aib-zombie-${step}`,
          hostId: h,
          aiBrowserSpaceId: `zombie-${step}`,
          aiBrowserOwnership: nextRand() < 0.5 ? "agentWorking" : "user",
        });
      } else if (op === 4 && hubByHost[h]!.length > 0) {
        // Open workbench ai-browser tab for an existing space
        const sp = hubByHost[h]![0]!;
        tabs.push({ id: `tab-${step}`, kind: "ai-browser", hostId: h, spaceId: sp.id });
      } else if (op === 5 && tabs.length > 0) {
        tabs.pop();
      } else if (op === 6) {
        deleted.clear();
      }

      // Compute Hub canonical set (exact Mirror of BrowserSpacesHub.allEntries logic):
      const expectedRemoteKeys = new Set<string>();
      for (const hid of online) {
        for (const sp of hubByHost[hid] ?? []) {
          if (deleted.has(`${hid}:${sp.id}`)) continue;
          expectedRemoteKeys.add(`${hid}:${sp.id}`);
        }
      }
      for (const t of tabs) {
        const key = `${String(t.hostId)}:${String(t.spaceId)}`;
        if (deleted.has(key)) continue;
        expectedRemoteKeys.add(key);
      }

      const summary = countBrowserTopbarSummary(portals, hubByHost, [], tabs, {
        onlineHostIds: online,
        polledHostIds: polled,
        deletedSpaceKeys: deleted,
      });

      assert.equal(
        summary.totalSpaces,
        expectedRemoteKeys.size,
        `step ${step}: topbar badge (${summary.totalSpaces}) diverged from Hub count (${expectedRemoteKeys.size})`,
      );
    }
  });
});

describe("B-CHAT-01 & B-QOS-02: Session SWR LRU cache, hover prefetch & WebGL idle hide release", () => {
  test("sessionEventsCache hydrates synchronously, caps sessions/events, invalidates on switch, and deduplicates hover prefetch", async () => {
    const {
      clearSessionEventsCache,
      createSessionPrefetcher,
      getCachedSessionEvents,
      getSessionEventsCacheStats,
      invalidateCachedSession,
      setCachedSessionEvents,
      trimSessionEventsCacheForBackground,
      MAX_CACHED_SESSIONS,
      MAX_CACHED_EVENTS_PER_SESSION,
    } = await import("../src/lib/sessionEventsCache.ts");

    clearSessionEventsCache();

    // Event cap enforcement per session
    const bigBatch = Array.from({ length: MAX_CACHED_EVENTS_PER_SESSION + 50 }, (_, i) => ({
      id: `e-${i}`,
      kind: "assistant_message",
      text: `msg ${i}`,
      ts: i + 1,
    }));
    setCachedSessionEvents("h1/hc:a1", "sess-1", bigBatch as any, "cursor-1");
    const hit = getCachedSessionEvents("h1/hc:a1", "sess-1");
    assert.ok(hit, "must return cached session synchronously");
    assert.equal(hit.events.length, MAX_CACHED_EVENTS_PER_SESSION);
    assert.equal(hit.events[0]?.id, "e-50", "must retain most recent tail events");
    assert.equal(hit.olderCursor, "cursor-1");

    // Different sessionKey on same agentKey must NOT bleed stale session data
    assert.equal(getCachedSessionEvents("h1/hc:a1", "sess-2"), null);

    // LRU cap enforcement across sessions
    for (let i = 0; i < MAX_CACHED_SESSIONS + 6; i += 1) {
      setCachedSessionEvents(`h1/hc:lru-${i}`, `s-${i}`, [{ id: `m-${i}`, kind: "user_message", text: "hi" }] as any, null);
    }
    assert.equal(getSessionEventsCacheStats().sessions, MAX_CACHED_SESSIONS);
    assert.equal(getCachedSessionEvents("h1/hc:a1", "sess-1"), null, "oldest LRU session must be evicted");

    // Background memory trim drops cache to <= 12 sessions
    trimSessionEventsCacheForBackground();
    assert.ok(getSessionEventsCacheStats().sessions <= 12);

    // Invalidation clears entry immediately
    setCachedSessionEvents("h1/hc:inv", "s-inv", [{ id: "x", kind: "user_message", text: "x" }] as any, null);
    invalidateCachedSession("h1/hc:inv", "s-inv");
    assert.equal(getCachedSessionEvents("h1/hc:inv", "s-inv"), null);

    // Prefetcher deduplicates concurrent calls, respects concurrency <= 2, and caches result
    let maxActive = 0;
    let active = 0;
    let calls = 0;
    const prefetcher = createSessionPrefetcher(async (_deviceId, agentKey) => {
      calls += 1;
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return {
        events: [{ id: `pf-${agentKey}`, kind: "assistant_message", text: "ready" }] as any,
        nextBefore: null,
        more: false,
      };
    });

    await Promise.all([
      prefetcher.prefetch("h1", "h1/hc:p1", "sp1"),
      prefetcher.prefetch("h1", "h1/hc:p1", "sp1"), // duplicate -> must coalesce
      prefetcher.prefetch("h1", "h1/hc:p2", "sp2"),
      prefetcher.prefetch("h1", "h1/hc:p3", "sp3"),
    ]);
    assert.equal(calls, 3, "duplicate in-flight prefetch must coalesce into 1 RPC");
    assert.ok(maxActive <= 2, `prefetch concurrency (${maxActive}) must stay <= 2`);
    assert.equal(getCachedSessionEvents("h1/hc:p1", "sp1")?.events[0]?.id, "pf-h1/hc:p1");

    // Second prefetch within TTL is skipped (already warm)
    await prefetcher.prefetch("h1", "h1/hc:p1", "sp1");
    assert.equal(calls, 3, "freshly prefetched session must not re-fetch within TTL");
    clearSessionEventsCache();
  });

  test("releaseInactiveWebglOnHide evicts inactive warm contexts while keeping active visible terminal intact", () => {
    const activeKey = Symbol("active-term");
    const idle1 = Symbol("idle-term-1");
    const idle2 = Symbol("idle-term-2");
    const evicted: string[] = [];

    assert.equal(acquireWebglSlot(activeKey, () => evicted.push("active")), true);
    assert.equal(acquireWebglSlot(idle1, () => evicted.push("idle1")), true);
    assert.equal(acquireWebglSlot(idle2, () => evicted.push("idle2")), true);
    markWebglSlotInactive(idle1);
    markWebglSlotInactive(idle2);

    const released = releaseInactiveWebglOnHide();
    assert.equal(released, 2);
    assert.deepEqual(evicted.sort(), ["idle1", "idle2"]);
    assert.equal(getActiveWebglPoolCount(), 1);

    releaseWebglSlot(activeKey);
    assert.equal(getActiveWebglPoolCount(), 0);
  });
});
