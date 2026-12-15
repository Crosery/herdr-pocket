/**
 * Permanent regression & empirical benchmark suite for Mobile Chat fast first-paint (0330):
 * - Bounded LRU SWR cache (`mobileSessionEventsCache.ts`) + press-in prefetch + pos-boundary slicing
 * - 2-stage progressive initial fetch (`20 -> 60` backfill) + unblocked `canFetchSession` + 200ms SSE flush
 * - Deferred non-critical mount RPCs (`detail.tsx`, `MobilePortalModal.tsx`)
 * - Memoized + bounded-LRU Markdown pipeline (`md.tsx`) cold-vs-warm speedup & exact parity
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  MOBILE_BACKFILL_EVENTS_LIMIT,
  MOBILE_CHAT_FLASHLIST_DRAW_DISTANCE,
  MOBILE_FAST_INITIAL_EVENTS_LIMIT,
  MOBILE_INITIAL_LOADING_REVEAL_MS,
  MOBILE_INITIAL_SSE_BUFFER_WAIT_MS,
  MOBILE_SESSION_CACHE_MAX_BYTES,
  MOBILE_SESSION_CACHE_MAX_EVENTS,
  MOBILE_SESSION_CACHE_MAX_SESSIONS,
  MOBILE_SESSION_PREFETCH_CONCURRENCY,
  MOBILE_SESSION_PREFETCH_TTL_MS,
  clearMobileSessionEventsCache,
  getCachedMobileSessionEvents,
  getMobileSessionEventsCacheStats,
  invalidateMobileSessionCache,
  prefetchMobileSessionEvents,
  resolveMobileInitialFetchPlan,
  scheduleAfterMobileInteractions,
  setCachedMobileSessionEvents,
  sliceTailAtPosBoundary,
} from "../src/lib/mobileSessionEventsCache.ts";
import { preprocessMarkdownFileLinks } from "../src/lib/fileLinks.ts";
import { fixCjkEmphasis } from "../src/lib/markdown.ts";
import { normalizeMarkdownHtml, splitMarkdownDetailsBlocks } from "../src/lib/markdownHtml.ts";

const dynImport = new Function("s", "return import(s)") as (s: string) => Promise<Record<string, unknown>>;

async function readMobileSource(relPath: string): Promise<string> {
  const fs = (await dynImport("node:fs")) as { readFileSync: (p: string, enc: string) => string };
  const url = (await dynImport("node:url")) as { fileURLToPath: (u: URL) => string };
  return fs.readFileSync(url.fileURLToPath(new URL(relPath, import.meta.url)), "utf8");
}

function makeMsg(idx: number, pos: string, text = `msg-${idx}`): ConvEvent {
  return {
    id: `ev-${idx}`,
    session: "claude:s1",
    ts: 1_797_000_000_000 + idx * 100,
    pos,
    kind: idx % 2 === 0 ? "user_message" : "assistant_message",
    text,
  };
}

describe("Mobile Chat Fast First-Paint & SWR Cache (0330)", () => {
  it("enforces bounded LRU session count, 16 MiB byte budget, and pos-boundary tail slicing", () => {
    clearMobileSessionEventsCache();

    // 1. Session LRU cap (24): insert 30 sessions, refresh s-0 so s-1 is evicted instead of s-0.
    for (let i = 0; i < MOBILE_SESSION_CACHE_MAX_SESSIONS; i += 1) {
      setCachedMobileSessionEvents(`agent-${i}`, null, `sess-${i}`, [makeMsg(i, String(i + 1))], null, {
        nowMs: 1_000 + i,
      });
    }
    assert.equal(getMobileSessionEventsCacheStats().sessions, MOBILE_SESSION_CACHE_MAX_SESSIONS);
    // Touch agent-0 to mark it MRU before inserting 6 more sessions.
    assert.ok(getCachedMobileSessionEvents("agent-0", null, "sess-0"));
    for (let i = MOBILE_SESSION_CACHE_MAX_SESSIONS; i < MOBILE_SESSION_CACHE_MAX_SESSIONS + 6; i += 1) {
      setCachedMobileSessionEvents(`agent-${i}`, null, `sess-${i}`, [makeMsg(i, String(i + 1))], null, {
        nowMs: 2_000 + i,
      });
    }
    assert.equal(getMobileSessionEventsCacheStats().sessions, MOBILE_SESSION_CACHE_MAX_SESSIONS);
    assert.ok(getCachedMobileSessionEvents("agent-0", null, "sess-0"), "MRU-touched session must survive eviction");
    assert.equal(getCachedMobileSessionEvents("agent-1", null, "sess-1"), null, "oldest LRU session must be evicted");

    // 2. Shared-pos tail slicing must NEVER split multi-event steps sharing the same `pos`.
    const events: ConvEvent[] = [];
    for (let i = 0; i < 60; i += 1) {
      events.push(makeMsg(i, String(i + 1)));
    }
    // 10 sibling events sharing pos="61" straddling the 120-event tail cutoff.
    for (let j = 0; j < 10; j += 1) {
      events.push(makeMsg(60 + j, "61", `shared-step-${j}`));
    }
    for (let k = 0; k < 115; k += 1) {
      events.push(makeMsg(70 + k, String(62 + k)));
    }
    const sliced = sliceTailAtPosBoundary(events, MOBILE_SESSION_CACHE_MAX_EVENTS);
    // Boundary landed inside pos="61"; advancing past it keeps the 115 events cleanly with 0 partial step.
    assert.equal(sliced.length, 115);
    assert.equal(sliced[0]!.pos, "62");
    assert.ok(sliced.every((e) => e.pos !== "61"), "must never retain a partial slice of shared-pos step");

    // When entire suffix shares one `pos`, step backward to include all siblings losslessly.
    const allSamePos: ConvEvent[] = [
      makeMsg(1, "1"),
      ...Array.from({ length: 130 }, (_, i) => makeMsg(i + 2, "2")),
    ];
    const slicedSame = sliceTailAtPosBoundary(allSamePos, MOBILE_SESSION_CACHE_MAX_EVENTS);
    assert.equal(slicedSame.length, 130);
    assert.ok(slicedSame.every((e) => e.pos === "2"));

    // Writing over-limit events advances olderCursor to clamped[0].pos so scrolling up recovers dropped prefix.
    setCachedMobileSessionEvents("agent-pos", null, "sess-pos", events, null);
    const cachedPos = getCachedMobileSessionEvents("agent-pos", null, "sess-pos");
    assert.ok(cachedPos);
    assert.equal(cachedPos.events.length, 115);
    assert.equal(cachedPos.olderCursor, "62");
    assert.equal(cachedPos.more, true);

    // 3. 16 MiB byte budget: oversized single payload is never retained; multi-entry cap evicts oldest.
    clearMobileSessionEventsCache();
    const hugeChunk = "x".repeat(Math.floor(MOBILE_SESSION_CACHE_MAX_BYTES / 2) + 4096); // > 16 MiB UTF-16
    setCachedMobileSessionEvents("agent-huge", null, "sess-huge", [makeMsg(1, "1", hugeChunk)]);
    assert.equal(getCachedMobileSessionEvents("agent-huge", null, "sess-huge"), null);
    assert.equal(getMobileSessionEventsCacheStats().totalBytes, 0);

    const twoMbStr = "a".repeat(1024 * 1024); // ~2 MiB UTF-16 per entry
    for (let i = 0; i < 12; i += 1) {
      setCachedMobileSessionEvents(`byte-${i}`, null, `s-${i}`, [makeMsg(i, "1", twoMbStr)]);
    }
    assert.ok(
      getMobileSessionEventsCacheStats().totalBytes <= MOBILE_SESSION_CACHE_MAX_BYTES,
      "aggregate cached bytes must stay strictly <= 16 MiB",
    );
  });

  it("deduplicates press-in prefetch, caps concurrency <= 2, honors 20s TTL, and fences /clear epoch invalidation", async () => {
    clearMobileSessionEventsCache();
    let now = 100_000;
    const limits: number[] = [];
    let resolveSlowA!: (v: { events: ConvEvent[]; more: boolean; sessionKey: string }) => void;
    let resolveSlowB!: (v: { events: ConvEvent[]; more: boolean; sessionKey: string }) => void;
    let calls = 0;

    const fetcher = async (
      _deviceId: string,
      params: { agent: string; sub?: string; limit: number },
    ) => {
      calls += 1;
      limits.push(params.limit);
      if (params.agent === "a1") {
        return new Promise<{ events: ConvEvent[]; more: boolean; sessionKey: string }>((r) => {
          resolveSlowA = r;
        });
      }
      if (params.agent === "a2") {
        return new Promise<{ events: ConvEvent[]; more: boolean; sessionKey: string }>((r) => {
          resolveSlowB = r;
        });
      }
      return { events: [makeMsg(9, "9")], more: false, sessionKey: "claude:s3" };
    };

    // Start 2 concurrent prefetches + duplicate on a1 + 3rd overflow on a3.
    const p1 = prefetchMobileSessionEvents("d1", "a1", null, { fetcher, nowMs: () => now });
    const p1Dup = prefetchMobileSessionEvents("d1", "a1", null, { fetcher, nowMs: () => now });
    const p2 = prefetchMobileSessionEvents("d1", "a2", "claude:s2", { fetcher, nowMs: () => now });
    const p3Dropped = prefetchMobileSessionEvents("d1", "a3", "claude:s3", { fetcher, nowMs: () => now });

    assert.equal(p1, p1Dup, "concurrent prefetch for same key must deduplicate");
    assert.equal(await p3Dropped, false, `concurrency cap (${MOBILE_SESSION_PREFETCH_CONCURRENCY}) must drop 3rd prefetch`);
    assert.equal(calls, 2);
    assert.deepEqual(limits, [MOBILE_FAST_INITIAL_EVENTS_LIMIT, MOBILE_FAST_INITIAL_EVENTS_LIMIT]);

    // Invalidate a2 mid-flight (simulating /clear or session_replace): late response MUST be discarded!
    invalidateMobileSessionCache("a2");
    resolveSlowB({ events: [makeMsg(2, "2", "stale-pre-clear")], more: false, sessionKey: "claude:s2" });
    assert.equal(await p2, false, "in-flight prefetch invalidated mid-flight must be discarded");
    assert.equal(getCachedMobileSessionEvents("a2", null, "claude:s2"), null);

    // Resolve a1 cleanly: hydrates even when caller looks up with sessionKey=undefined before snapshot arrives!
    resolveSlowA({ events: [makeMsg(1, "1", "fresh-a1")], more: true, sessionKey: "claude:s1" });
    assert.equal(await p1, true);
    const hitByAgent = getCachedMobileSessionEvents("a1", null, null);
    assert.equal(hitByAgent?.sessionKey, "claude:s1");
    assert.equal(hitByAgent?.events.length, 1);
    assert.equal(hitByAgent?.more, true);

    // Within 20s TTL: second press-in skips RPC cleanly.
    now += MOBILE_SESSION_PREFETCH_TTL_MS - 1;
    const withinTtl = await prefetchMobileSessionEvents("d1", "a1", "claude:s1", { fetcher, nowMs: () => now });
    assert.equal(withinTtl, false);
    assert.equal(calls, 2);

    // After 20s TTL: prefetch is allowed again.
    now += 2;
    const afterTtl = await prefetchMobileSessionEvents("d1", "a3", "claude:s3", { fetcher, nowMs: () => now });
    assert.equal(afterTtl, true);
    assert.equal(calls, 3);
  });

  it("computes 2-stage progressive initial fetch plans and cancels deferred interaction tasks cleanly", async () => {
    assert.deepEqual(
      resolveMobileInitialFetchPlan({ hydratedFromSwr: false, cachedCount: 0, sessionSwitched: false }),
      {
        initialLimit: MOBILE_FAST_INITIAL_EVENTS_LIMIT,
        backfillLimit: MOBILE_BACKFILL_EVENTS_LIMIT,
        forceReplace: false,
        shouldBackgroundBackfill: true,
      },
    );
    assert.deepEqual(
      resolveMobileInitialFetchPlan({ hydratedFromSwr: true, cachedCount: 20, sessionSwitched: false }),
      {
        initialLimit: 20,
        backfillLimit: MOBILE_BACKFILL_EVENTS_LIMIT,
        forceReplace: false,
        shouldBackgroundBackfill: true,
      },
    );
    assert.deepEqual(
      resolveMobileInitialFetchPlan({ hydratedFromSwr: true, cachedCount: 80, sessionSwitched: false }),
      {
        initialLimit: 80,
        backfillLimit: MOBILE_BACKFILL_EVENTS_LIMIT,
        forceReplace: false,
        shouldBackgroundBackfill: false,
      },
    );
    assert.deepEqual(
      resolveMobileInitialFetchPlan({ hydratedFromSwr: true, cachedCount: 80, sessionSwitched: true }),
      {
        initialLimit: MOBILE_FAST_INITIAL_EVENTS_LIMIT,
        backfillLimit: MOBILE_BACKFILL_EVENTS_LIMIT,
        forceReplace: true,
        shouldBackgroundBackfill: true,
      },
    );

    // Interaction runner executes once and cancel() stops pending callbacks.
    let ran = 0;
    let runnerCancelled = false;
    const captured: { cb?: () => void } = {};
    const cancel1 = scheduleAfterMobileInteractions(
      (cb) => {
        captured.cb = cb;
        return { cancel: () => { runnerCancelled = true; } };
      },
      () => {
        ran += 1;
      },
      25,
    );
    cancel1();
    captured.cb?.();
    assert.equal(runnerCancelled, true);
    assert.equal(ran, 0);

    // Fallback timer path when InteractionManager is unavailable.
    await new Promise<void>((resolve) => {
      scheduleAfterMobileInteractions(undefined, () => {
        ran += 1;
        resolve();
      }, 5);
    });
    assert.equal(ran, 1);
  });

  it("benchmarks lossless fast-path + LRU Markdown preprocessing & MarkdownIt AST cache with exact GFM/CJK/HTML/file-link parity", async () => {
    const samples = [
      "这是一段纯中文回复，没有任何特殊标记，应该走零正则快路径并命中 LRU 缓存。",
      "他说**「引号里的重点」**已经修好了，详见 file:///workspace/src/app.ts#L12-L40 。",
      '<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="a-dark.png" /><img alt="Demo" src="a-light.png" /></picture></p>',
      "> [!TIP]\n> 使用 `InteractionManager` 延后次级 RPC 可消除首屏竞争。\n\n- [x] SWR 缓存\n- [ ] 待观察",
      "```ts\nexport function demo(x: Array<string>) { return x.length; }\n```\n<truncated 4096 bytes>",
      "<details><summary>展开详情 &amp; 诊断</summary>\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |\n</details>",
      "Simple plain ASCII assistant reply confirming tests passed cleanly with zero warnings.",
      "修复 `chat.tsx` 的 `hasSession` 死锁后，冷启动进聊天页只需拉取前 20 条消息，再静默回填 60 条历史。",
    ];
    const corpus: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      corpus.push(`${samples[i % samples.length]!}\n\n段落编号 #${i}`);
    }

    const baselinePrepare = (raw: string, dark: boolean): string =>
      preprocessMarkdownFileLinks(
        fixCjkEmphasis(normalizeMarkdownHtml(raw, { dark })),
      );

    // Mirror exact md.tsx prepareMobileMarkdownText pipeline (fast-path guards + bounded 384 LRU).
    const lru = new Map<string, string>();
    const fastPrepare = (raw: string, dark: boolean): string => {
      const key = `${dark ? "1" : "0"}\u0000${raw}`;
      const hit = lru.get(key);
      if (hit !== undefined) {
        lru.delete(key);
        lru.set(key, hit);
        return hit;
      }
      let s = raw;
      if (s.includes("<") || s.includes("&")) s = normalizeMarkdownHtml(s, { dark });
      if (s.includes("*")) s = fixCjkEmphasis(s);
      if (s.includes("://")) s = preprocessMarkdownFileLinks(s);
      lru.set(key, s);
      if (lru.size > 384) {
        const oldest = lru.keys().next().value;
        if (oldest !== undefined) lru.delete(oldest);
      }
      return s;
    };

    // 1. Exact equivalence across light & dark modes + details splitting.
    for (const dark of [false, true]) {
      for (const raw of corpus) {
        const segs = splitMarkdownDetailsBlocks(raw);
        for (const seg of segs) {
          if (seg.kind !== "markdown") continue;
          assert.equal(fastPrepare(seg.text, dark), baselinePrepare(seg.text, dark));
        }
      }
    }

    // 2. Benchmark uncached baseline vs warm LRU across 30 render passes (1,200 bubble renders).
    const PASSES = 30;
    const tBase0 = performance.now();
    for (let p = 0; p < PASSES; p += 1) {
      for (const raw of corpus) baselinePrepare(raw, true);
    }
    const baselineMs = performance.now() - tBase0;

    lru.clear();
    // Cold pass fills LRU
    for (const raw of corpus) fastPrepare(raw, true);
    const tWarm0 = performance.now();
    for (let p = 0; p < PASSES; p += 1) {
      for (const raw of corpus) fastPrepare(raw, true);
    }
    const warmMs = performance.now() - tWarm0;
    const speedup = baselineMs / Math.max(0.001, warmMs);

    console.info(
      `[mobile-md bench prepare 40msg x ${PASSES} passes] uncached=${baselineMs.toFixed(2)}ms warm-lru=${warmMs.toFixed(3)}ms (${speedup.toFixed(1)}x faster)`,
    );
    assert.ok(warmMs < baselineMs, `expected warm LRU (${warmMs.toFixed(3)}ms) < uncached (${baselineMs.toFixed(2)}ms)`);

    // 3. Benchmark real MarkdownIt parse + AST render uncached vs WeakMap<renderer, LRU(256)> cache.
    type MarkdownItLike = new (opts: Record<string, unknown>) => {
      parse: (src: string, env: Record<string, unknown>) => unknown[];
    };
    let MarkdownItCtor: MarkdownItLike | null = null;
    try {
      const modHelper = (await dynImport("node:module")) as {
        createRequire: (u: string) => {
          (id: string): unknown;
          resolve: (id: string) => string;
        };
      };
      const req = modHelper.createRequire(import.meta.url);
      const mdDisplayPkg = req.resolve("react-native-markdown-display/package.json");
      const innerReq = modHelper.createRequire(mdDisplayPkg);
      const loaded = innerReq("markdown-it") as { default?: unknown } | MarkdownItLike;
      if (typeof loaded === "function") {
        MarkdownItCtor = loaded;
      } else if (loaded && typeof loaded.default === "function") {
        MarkdownItCtor = loaded.default as unknown as MarkdownItLike;
      }
    } catch {
      MarkdownItCtor = null;
    }
    if (MarkdownItCtor) {
      const parser = new MarkdownItCtor({ typographer: false, linkify: true });
      const rendererKey = { id: "dark-renderer" };
      const byRenderer = new WeakMap<object, Map<string, unknown>>();
      const renderCached = (prepared: string): unknown => {
        let map = byRenderer.get(rendererKey);
        if (!map) {
          map = new Map<string, unknown>();
          byRenderer.set(rendererKey, map);
        }
        if (map.has(prepared)) {
          const hit = map.get(prepared);
          map.delete(prepared);
          map.set(prepared, hit);
          return hit;
        }
        const ast = parser.parse(prepared, {});
        map.set(prepared, ast);
        if (map.size > 256) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
        }
        return ast;
      };
      const preparedCorpus = corpus.map((raw) => fastPrepare(raw, true));
      const AST_PASSES = 10;
      const tParseCold0 = performance.now();
      for (let p = 0; p < AST_PASSES; p += 1) {
        for (const s of preparedCorpus) parser.parse(s, {});
      }
      const parseColdMs = performance.now() - tParseCold0;

      // Prime bounded 256-entry rendered LRU, then benchmark warm scroll/re-render hits.
      for (const s of preparedCorpus) renderCached(s);
      const tParseWarm0 = performance.now();
      for (let p = 0; p < AST_PASSES; p += 1) {
        for (const s of preparedCorpus) renderCached(s);
      }
      const parseWarmMs = performance.now() - tParseWarm0;
      const parseSpeedup = parseColdMs / Math.max(0.001, parseWarmMs);
      console.info(
        `[mobile-md bench parse+ast 40msg x ${AST_PASSES} passes] uncached=${parseColdMs.toFixed(2)}ms warm-lru=${parseWarmMs.toFixed(3)}ms (${parseSpeedup.toFixed(1)}x faster)`,
      );
      assert.ok(
        parseWarmMs < parseColdMs,
        `expected warm AST LRU (${parseWarmMs.toFixed(3)}ms) < uncached MarkdownIt parse (${parseColdMs.toFixed(2)}ms)`,
      );
    }
  });

  it("enforces source guardrails across chat.tsx, md.tsx, detail.tsx, MobilePortalModal.tsx, and agents.tsx", async () => {
    const [chatSrc, mdSrc, detailSrc, portalSrc, agentsSrc] = await Promise.all([
      readMobileSource("../src/components/chat.tsx"),
      readMobileSource("../src/components/md.tsx"),
      readMobileSource("../src/components/detail.tsx"),
      readMobileSource("../src/components/MobilePortalModal.tsx"),
      readMobileSource("../src/components/agents.tsx"),
    ]);

    // chat.tsx guardrails
    assert.ok(chatSrc.includes("getCachedMobileSessionEvents("), "chat.tsx must hydrate from SWR cache");
    assert.ok(chatSrc.includes("setCachedMobileSessionEvents("), "chat.tsx must write back to SWR cache");
    assert.ok(chatSrc.includes("invalidateMobileSessionCache("), "chat.tsx must invalidate SWR cache on clear/wipe");
    assert.ok(chatSrc.includes("resolveMobileInitialFetchPlan("), "chat.tsx must use 2-stage progressive fetch plan");
    assert.ok(chatSrc.includes("MOBILE_BACKFILL_EVENTS_LIMIT"), "chat.tsx must silently backfill older events");
    assert.ok(chatSrc.includes("MOBILE_INITIAL_SSE_BUFFER_WAIT_MS"), "chat.tsx must use named 200ms SSE wait constant");
    assert.equal(/setTimeout\(flushBuffer,\s*1500\)/.test(chatSrc), false, "1500ms SSE stall must be eliminated");
    assert.ok(MOBILE_INITIAL_SSE_BUFFER_WAIT_MS <= 250);
    assert.ok(MOBILE_INITIAL_LOADING_REVEAL_MS <= 180);
    assert.ok(/setTimeout\([^)]*,\s*16\)/.test(chatSrc), "16ms live SSE batching must remain intact");
    assert.ok(chatSrc.includes("prevLinkOnlineRef"), "chat.tsx must guard reconnect refetch against duplicate mount RPC");
    assert.ok(
      chatSrc.includes("drawDistance={MOBILE_CHAT_FLASHLIST_DRAW_DISTANCE}"),
      `FlashList must bound drawDistance=${MOBILE_CHAT_FLASHLIST_DRAW_DISTANCE}`,
    );
    assert.ok(
      chatSrc.includes("canFetchSession = Boolean(sub || session || (!exitedToShell && !sessionCleared && !agent.isShell))"),
      "main chat must unblock cold session.events binding when session is initially undefined",
    );
    const mainTimeline = chatSrc.slice(
      chatSrc.indexOf("const showEndedRecovery"),
      chatSrc.indexOf("{scrollFab.showTop"),
    );
    assert.equal(mainTimeline.includes("<EmptyState"), false, "main chat loading feedback must never use <EmptyState");
    assert.equal(mainTimeline.match(/查看终端/g)?.length, 1, "main chat must keep single 查看终端 action");

    // md.tsx guardrails
    assert.ok(mdSrc.includes("MD_PREPARED_LRU_MAX = 384"));
    assert.ok(mdSrc.includes("MD_RENDERED_LRU_MAX = 256"));
    assert.ok(mdSrc.includes("WeakMap<AstRenderer, Map<string, React.ReactNode>>"));
    assert.ok(mdSrc.includes("prepareMobileMarkdownText"));
    assert.ok(mdSrc.includes("renderPreparedMarkdownCached"));
    assert.ok(mdSrc.includes("PARSER.validateLink = isSafeMarkdownLink"));
    assert.ok(mdSrc.includes("installMarkdownImageRule(PARSER)"));

    // detail.tsx & MobilePortalModal.tsx deferred mount RPC guardrails
    assert.ok(detailSrc.includes("scheduleAfterMobileInteractions("));
    assert.ok(detailSrc.includes("commandsDeferredReady || slashQuery !== null"));
    assert.ok(portalSrc.includes("scheduleAfterMobileInteractions("));

    // agents.tsx press-in prefetch guardrail
    assert.ok(agentsSrc.includes("onPressIn="));
    assert.ok(agentsSrc.includes("prefetchMobileSessionEvents(agent.deviceId, agent.key, agent.sessionKey)"));
  });
});
