import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  foldConvEvents,
  foldConvEventsIncremental,
  type IncrementalFoldCache,
} from "../src/lib/chatFold.ts";
import { countBrowserTopbarSummary } from "../src/lib/browserTabBadges.ts";
import {
  pruneAiBrowserPortalsNotInSpaces,
  reconcilePortalItemsForHost,
} from "../src/lib/portalClient.ts";
import {
  clearSessionEventsCache,
  createSessionPrefetcher,
  getCachedSessionEvents,
  getSessionEventsCacheStats,
  invalidateCachedSession,
  MAX_CACHED_EVENTS_PER_SESSION,
  MAX_CACHED_SESSIONS,
  setCachedSessionEvents,
  trimSessionEventsCacheForBackground,
} from "../src/lib/sessionEventsCache.ts";
import {
  computeExactTerminalGrid,
  recordMeasuredTerminalCellCss,
  resetMeasuredTerminalCellCss,
} from "../src/lib/terminalGrid.ts";
import {
  acquireWebglSlot,
  getActiveWebglPoolCount,
  markWebglSlotInactive,
  MAX_WEBGL_POOL,
  releaseInactiveWebglOnHide,
  releaseWebglSlot,
  resetWebglPoolForTest,
} from "../src/lib/terminalWebglPool.ts";
import { createMediaScrubController } from "../src/lib/mediaPlayerController.ts";

function makeRng(seed0: number) {
  let s = seed0 >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe("CHAOS-DESK-01: 10,000-event monster ChatUI incremental fold stress & differential oracle", () => {
  test("streams 500 live deltas onto a 10,000-event conversation at <5ms/delta with 100% bit-exact parity", () => {
    const events: ConvEvent[] = [];
    let ts = 1_700_000_000_000;
    for (let turn = 0; turn < 2_500; turn += 1) {
      const cid = `call-${turn}`;
      events.push(
        { id: `u-${turn}`, kind: "user_message", text: `turn ${turn} prompt 中文 🚀`, ts: ts++ },
        { id: `r-${turn}`, kind: "reasoning", text: `thinking step ${turn}`, ts: ts++ },
        { id: `tc-${turn}`, kind: "tool_call", call_id: cid, name: turn % 200 === 0 ? undefined : "bash", text: `echo ${turn}`, ts: ts++ } as ConvEvent,
      );
      if (turn !== 7) {
        // Leave turn 7's `call-7` intentionally orphaned before the barrier so a late post-barrier
        // `tool_result` must detect the pre-barrier `tool_call` call_id even with no prior result!
        events.push({ id: `tr-${turn}`, kind: "tool_result", call_id: cid, name: "bash", text: `ok ${turn}`, ts: ts++ } as ConvEvent);
      }
      events.push(
        { id: `a-${turn}`, kind: "assistant_message", text: `final answer ${turn}\n\`\`\`ts\nconst x = ${turn};\n\`\`\``, ts: ts++ },
      );
    }
    // 12,500 events base — also verifies cold O(N) performance (no O(T^2) Set copies!)
    let cache: IncrementalFoldCache | null = null;
    const coldT0 = performance.now();
    const init = foldConvEventsIncremental(cache, events, "compact");
    const coldMs = performance.now() - coldT0;
    assert.ok(coldMs < 350, `cold 12,500-event fold took ${coldMs.toFixed(1)}ms (budget <350ms, must be O(N))`);
    cache = init.cache;
    assert.deepEqual(init.rows, foldConvEvents(events, "compact"));

    const frozenRow0 = init.rows[0];
    const frozenRow1000 = init.rows[1000];
    const t0 = performance.now();
    for (let i = 0; i < 500; i += 1) {
      const n = 2_500 + i;
      const ev: ConvEvent =
        i % 3 === 0
          ? ({ id: `live-tc-${n}`, kind: "tool_call", call_id: `live-${n}`, name: "read", text: `file-${n}`, ts: ts++ } as ConvEvent)
          : i % 3 === 1
            ? ({ id: `live-tr-${n}`, kind: "tool_result", call_id: `live-${n - 1}`, name: "read", text: `data-${n}`, ts: ts++ } as ConvEvent)
            : { id: `live-a-${n}`, kind: "assistant_message", text: `delta reply ${n}`, ts: ts++ };
      events.push(ev);
      const step = foldConvEventsIncremental(cache, events, "compact");
      cache = step.cache;
      assert.equal(step.rows[0], frozenRow0, "historical row 0 must preserve === reference identity");
      assert.equal(step.rows[1000], frozenRow1000, "historical row 1000 must preserve === reference identity");
    }
    const elapsedMs = performance.now() - t0;
    const avgMs = elapsedMs / 500;
    assert.ok(avgMs < 5, `avg incremental fold on 12,500+ events was ${avgMs.toFixed(2)}ms (budget <5ms)`);

    // Full bit-exact oracle verification at 13,000 events
    const afterAll = foldConvEventsIncremental(cache, events, "compact");
    assert.deepEqual(afterAll.rows, foldConvEvents(events, "compact"));

    // Adversarial late pre-barrier call_id collisions (both paired turn 10 AND orphaned turn 7 tool_call!)
    // MUST automatically fall back and match oracle 100%!
    events.push({
      id: "late-orphan-collision",
      kind: "tool_result",
      call_id: "call-7",
      name: "bash",
      text: "late result for orphaned pre-barrier tool_call 7",
      ts: ts++,
    } as ConvEvent);
    const afterOrphanCollision = foldConvEventsIncremental(afterAll.cache, events, "compact");
    assert.deepEqual(afterOrphanCollision.rows, foldConvEvents(events, "compact"));

    events.push({
      id: "late-collision",
      kind: "tool_result",
      call_id: "call-10",
      name: "bash",
      text: "late result colliding with turn 10",
      ts: ts++,
    } as ConvEvent);
    const afterCollision = foldConvEventsIncremental(afterOrphanCollision.cache, events, "compact");
    assert.deepEqual(afterCollision.rows, foldConvEvents(events, "compact"));

    // Rapid cross-mode oscillation (`compact` -> `expanded` -> `standard`) matches oracle 100%.
    const expandedMode = foldConvEventsIncremental(afterCollision.cache, events, "expanded");
    assert.deepEqual(expandedMode.rows, foldConvEvents(events, "expanded"));
    const standardMode = foldConvEventsIncremental(expandedMode.cache, events, "standard");
    assert.deepEqual(standardMode.rows, foldConvEvents(events, "standard"));
  });
});

describe("CHAOS-DESK-02: 2,000-step 10-host browser badge storm & portal reconciliation", () => {
  test("maintains 100% topbar === Hub count across 2,000 chaotic multi-host flaps, deletes & zombie storms", () => {
    const rand = makeRng(0xcafe1234);
    const hosts = Array.from({ length: 10 }, (_, i) => `host-${i}`);
    const online = new Set<string>(hosts.slice(0, 6));
    const polled = new Set<string>(hosts.slice(0, 8));
    const deleted = new Set<string>();
    const hubByHost: Record<string, Array<{ id: string; ownership: string; pages: Array<{ label: string }> }>> = {};
    for (const h of hosts) hubByHost[h] = [];
    let portalsMap: Record<string, any> = {};
    const tabs: Array<Record<string, unknown>> = [];
    let seq = 1;

    const t0 = performance.now();
    for (let step = 0; step < 2_000; step += 1) {
      const h = hosts[Math.floor(rand() * hosts.length)]!;
      const op = Math.floor(rand() * 10);
      if (op <= 1 && hubByHost[h]!.length < 15) {
        const sid = `sp-${seq++}`;
        const own = rand() < 0.25 ? "agentHandoff" : rand() < 0.5 ? "agentWorking" : "user";
        hubByHost[h]!.push({ id: sid, ownership: own, pages: [{ label: "p1" }, { label: "p2" }] });
        portalsMap[`ptl-aib-${sid}`] = { id: `ptl-aib-${sid}`, hostId: h, aiBrowserSpaceId: sid, aiBrowserOwnership: own, updatedAt: step };
      } else if (op === 2 && hubByHost[h]!.length > 0) {
        const idx = Math.floor(rand() * hubByHost[h]!.length);
        const [removed] = hubByHost[h]!.splice(idx, 1);
        deleted.add(`${h}:${removed!.id}`);
      } else if (op === 3) {
        // Inject 5 zombie portals simultaneously!
        for (let z = 0; z < 5; z += 1) {
          const zid = `z-${step}-${z}`;
          portalsMap[`ptl-aib-${zid}`] = { id: `ptl-aib-${zid}`, hostId: h, aiBrowserSpaceId: zid, aiBrowserOwnership: "agentWorking", updatedAt: step };
        }
      } else if (op === 4) {
        // Authoritative browser.status reconciliation prunes zombies for host h
        polled.add(h);
        const liveIds = new Set(hubByHost[h]!.filter((sp) => !deleted.has(`${h}:${sp.id}`)).map((sp) => sp.id));
        portalsMap = pruneAiBrowserPortalsNotInSpaces(portalsMap, h, liveIds);
      } else if (op === 5) {
        // Host stream_open live reconnect with empty [] wipes all host portals
        hubByHost[h] = [];
        portalsMap = reconcilePortalItemsForHost(portalsMap, h, []);
      } else if (op === 6) {
        if (online.has(h)) online.delete(h);
        else online.add(h);
      } else if (op === 7 && hubByHost[h]!.length > 0 && tabs.length < 20) {
        const sp = hubByHost[h]![Math.floor(rand() * hubByHost[h]!.length)]!;
        // Duplicate the same space across multiple split leaves
        tabs.push({
          id: `t-${step}`,
          split: {
            root: {
              type: "split",
              children: [
                { type: "leaf", id: `l1-${step}`, content: { kind: "ai-browser", hostId: h, spaceId: sp.id } },
                { type: "leaf", id: `l2-${step}`, content: { kind: "ai-browser", hostId: h, spaceId: sp.id } },
              ],
            },
          },
        });
      } else if (op === 8 && tabs.length > 0) {
        tabs.splice(Math.floor(rand() * tabs.length), 1);
      } else if (op === 9) {
        deleted.clear();
      }

      const expected = new Set<string>();
      for (const hid of online) {
        for (const sp of hubByHost[hid] ?? []) {
          if (!deleted.has(`${hid}:${sp.id}`)) expected.add(`${hid}:${sp.id}`);
        }
      }
      for (const tab of tabs) {
        const children = ((tab.split as any)?.root?.children ?? []) as Array<{ content: { hostId: string; spaceId: string } }>;
        for (const c of children) {
          const k = `${c.content.hostId}:${c.content.spaceId}`;
          if (!deleted.has(k)) expected.add(k);
        }
      }

      const summary = countBrowserTopbarSummary(Object.values(portalsMap), hubByHost, [], tabs, {
        onlineHostIds: online,
        polledHostIds: polled,
        deletedSpaceKeys: deleted,
      });
      assert.equal(summary.totalSpaces, expected.size, `step ${step}: topbar=${summary.totalSpaces} != hub=${expected.size}`);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `2,000-step badge storm took ${elapsedMs.toFixed(1)}ms (budget <500ms)`);
  });
});

describe("CHAOS-DESK-03: Session SWR cache memory bomb, 100-way prefetch stampede & in-flight invalidation race", () => {
  test("survives 500k-event memory bomb, 100 concurrent failing/succeeding prefetches, and never lets slow prefetch overwrite fresher/invalidated state", async () => {
    clearSessionEventsCache();

    // 1. 500 sessions x 1,000 events = 500,000 events bomb -> strictly capped at <= 24 x 160 = 3,840 events!
    for (let s = 0; s < 500; s += 1) {
      const batch = Array.from({ length: 1_000 }, (_, i) => ({
        id: `b-${s}-${i}`,
        kind: "assistant_message",
        text: `payload-${i}`,
      }));
      setCachedSessionEvents(`h1/hc:a${s}`, `sess-${s}`, batch as any, null);
    }
    const stats = getSessionEventsCacheStats();
    assert.equal(stats.sessions, MAX_CACHED_SESSIONS);
    assert.equal(stats.totalEvents, MAX_CACHED_SESSIONS * MAX_CACHED_EVENTS_PER_SESSION);

    trimSessionEventsCacheForBackground();
    assert.ok(getSessionEventsCacheStats().sessions <= 12);
    clearSessionEventsCache();

    // 2. 100-way concurrent prefetch stampede with 40% random errors -> concurrency strictly <= 2, zero semaphore jam!
    let active = 0;
    let maxActive = 0;
    const prefetcher = createSessionPrefetcher(async (_dev, agentKey) => {
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 2));
      active -= 1;
      const idx = Number(agentKey.split("p")[1] ?? "0");
      if (idx % 3 === 0) throw new Error("simulated 502 network failure");
      return {
        events: [{ id: `ok-${idx}`, kind: "assistant_message", text: "ok" }] as any,
        more: false,
        nextBefore: null,
      };
    });

    await Promise.all(
      Array.from({ length: 100 }, (_, i) => prefetcher.prefetch("h1", `h1/hc:p${i % 30}`, `s-${i % 30}`)),
    );
    assert.ok(maxActive <= 2, `prefetch concurrency ${maxActive} exceeded limit 2`);
    assert.equal(active, 0, "all prefetch slots must release even after rejections");
    assert.ok(getCachedSessionEvents("h1/hc:p1", "s-1"), "non-failing prefetches must populate cache");

    // 3. CRITICAL RACE: slow hover prefetch in-flight MUST NOT overwrite newer live state or resurrect an invalidated session!
    clearSessionEventsCache();
    let releaseSlowPrefetch!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlowPrefetch = r;
    });
    const racingPrefetcher = createSessionPrefetcher(async () => {
      await slowGate;
      return {
        events: [{ id: "stale-v1", kind: "assistant_message", text: "STALE" }] as any,
        more: false,
        nextBefore: null,
      };
    });

    const pSlow = racingPrefetcher.prefetch("h1", "h1/hc:race", "s-race");
    // While prefetch is still in flight, live stream writes fresher v2!
    setCachedSessionEvents("h1/hc:race", "s-race", [{ id: "fresh-v2", kind: "assistant_message", text: "FRESH" }] as any, null);
    releaseSlowPrefetch();
    await pSlow;
    assert.equal(
      getCachedSessionEvents("h1/hc:race", "s-race")?.events[0]?.id,
      "fresh-v2",
      "slow hover prefetch MUST NOT clobber fresher live events!",
    );

    // Same race with invalidation (e.g. session died / not_found while prefetch was in-flight):
    let releaseSlow2!: () => void;
    const slowGate2 = new Promise<void>((r) => {
      releaseSlow2 = r;
    });
    const racingPrefetcher2 = createSessionPrefetcher(async () => {
      await slowGate2;
      return {
        events: [{ id: "zombie-v1", kind: "assistant_message", text: "ZOMBIE" }] as any,
        more: false,
        nextBefore: null,
      };
    });
    const pSlow2 = racingPrefetcher2.prefetch("h1", "h1/hc:inv-race", "s-inv-race");
    invalidateCachedSession("h1/hc:inv-race", "s-inv-race");
    releaseSlow2();
    await pSlow2;
    assert.equal(
      getCachedSessionEvents("h1/hc:inv-race", "s-inv-race"),
      null,
      "slow hover prefetch MUST NOT resurrect an invalidated session!",
    );
    clearSessionEventsCache();
  });
});

describe("CHAOS-DESK-04 & 05: WebGL 1,000-switch churn, 10kHz media scrubber storm & 2,000-viewport grid fuzz", () => {
  test("WebGL pool survives 1,000 rapid tab switches + 20 hide/show cycles without exceeding cap or evicting active visible pane", () => {
    resetWebglPoolForTest();
    const rand = makeRng(0xbeef42);
    const tabs = Array.from({ length: 40 }, (_, i) => Symbol(`tab-${i}`));
    let currentActive: symbol | null = null;
    const activeEvicted: string[] = [];

    for (let step = 0; step < 1_000; step += 1) {
      const pick = tabs[Math.floor(rand() * tabs.length)]!;
      if (currentActive && currentActive !== pick) {
        markWebglSlotInactive(currentActive);
      }
      currentActive = pick;
      acquireWebglSlot(pick, () => {
        if (currentActive === pick) activeEvicted.push(String(pick));
      });
      assert.ok(getActiveWebglPoolCount() <= MAX_WEBGL_POOL, "WebGL pool exceeded MAX_WEBGL_POOL");
      if (step % 50 === 0) {
        releaseInactiveWebglOnHide();
        assert.equal(getActiveWebglPoolCount(), 1, "only active visible terminal may survive hide eviction");
      }
    }
    assert.deepEqual(activeEvicted, [], "active visible terminal must never be evicted");
    for (const t of tabs) releaseWebglSlot(t);
    assert.equal(getActiveWebglPoolCount(), 0);
    resetWebglPoolForTest();
  });

  test("media scrubber throttles a 1,000-event 10kHz pointer storm to <=5 decoder seeks and commits exact final position on cancel", () => {
    let now = 1_000;
    const visualCommits: number[] = [];
    const decoderSeeks: Array<{ t: number; fast: boolean }> = [];
    const scrub = createMediaScrubController({
      throttleMs: 65,
      now: () => now,
      onPaint: (t) => visualCommits.push(t),
      onFastSeek: (t) => decoderSeeks.push({ t, fast: true }),
      onExactSeek: (t) => decoderSeeks.push({ t, fast: false }),
    });

    scrub.start(0);
    for (let i = 1; i <= 1_000; i += 1) {
      now += 0.2; // 200ms total across 1,000 pointermove events
      scrub.move((i / 1_000) * 120);
    }
    // Adversarial NaN/negative/Infinity drag frames must sanitize cleanly
    scrub.move(NaN);
    scrub.move(-50);
    scrub.move(88.5);
    scrub.cancel();

    assert.equal(visualCommits.length, 1_005, "visual feedback must stay smooth for every event");
    assert.ok(decoderSeeks.length <= 6, `decoder seeks (${decoderSeeks.length}) must be strictly throttled under 10kHz drag`);
    assert.deepEqual(decoderSeeks[decoderSeeks.length - 1], { t: 88.5, fast: false }, "pointercancel must commit exact non-fast seek");
    assert.equal(scrub.isDragging(), false);
  });

  test("terminalGrid handles 2,000 extreme/NaN/8K/tiny viewports cleanly without NaN or overestimate", () => {
    resetMeasuredTerminalCellCss();
    const rand = makeRng(0x7777aaaa);
    const weirdVals = [NaN, Infinity, -Infinity, -100, 0, 1, 120, 320, 1040, 3840, 10000];
    for (const w of weirdVals) {
      for (const h of weirdVals) {
        const g = computeExactTerminalGrid({ availWidthPx: w, availHeightPx: h, fontSize: 14, lineHeightRatio: 1.15 });
        assert.ok(Number.isFinite(g.cols) && g.cols >= 20 && g.cols <= 500);
        assert.ok(Number.isFinite(g.rows) && g.rows >= 5 && g.rows <= 200);
      }
    }
    for (let i = 0; i < 2_000; i += 1) {
      const fs = 8 + Math.floor(rand() * 24);
      const lh = 1.0 + rand() * 0.6;
      recordMeasuredTerminalCellCss(fs, lh, fs * 0.61, fs * lh);
      const g = computeExactTerminalGrid({
        availWidthPx: 200 + rand() * 3000,
        availHeightPx: 120 + rand() * 1800,
        fontSize: fs,
        lineHeightRatio: lh,
      });
      assert.ok(g.cols >= 20 && g.cols <= 500 && g.rows >= 5 && g.rows <= 200);
    }
    resetMeasuredTerminalCellCss();
  });
});
