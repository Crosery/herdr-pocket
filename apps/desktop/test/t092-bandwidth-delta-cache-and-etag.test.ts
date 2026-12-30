/**
 * T-092 Desktop bandwidth optimization regression tests:
 * 1. `SessionStreamCursorTracker` + `planClientSessionCatchup` delta & unchanged no-op safety (`more: true` never wipes UI).
 * 2. `fullFileReadCache` conditional revalidation (`unchanged: true` restores pixel-exact original), disk-change overwrite,
 *    LRU byte ceiling, and strict `clearFullFileReadCache` on server/link teardown.
 * 3. `assistantStateEtag` viewer-scoped ETag isolation (token rotation/server change invalidates ETag; 304 saves 100% body).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sliceSessionEventsDelta, type AssistantState, type ConvEvent, type RpcResult } from "@herdr-pocket/protocol";
import {
  buildCursorDeltaParams,
  executeSessionStreamCatchup,
  planClientSessionCatchup,
  SESSION_STREAM_CATCHUP_LIMIT,
  SessionStreamCursorTracker,
} from "../src/lib/sessionSyncRouting.ts";
import {
  buildConditionalFileReadParams,
  buildFullFileReadViewerScope,
  clearFullFileReadCache,
  getFullFileReadCacheStats,
  getFullFileReadViewerEpoch,
  resolveConditionalFileReadResult,
  setFullFileReadViewerScope,
} from "../src/lib/fullFileReadCache.ts";
import {
  clearAssistantStateEtagCache,
  fetchAssistantStateConditional,
  getAssistantStateEtag,
} from "../src/lib/assistantStateEtag.ts";

describe("T-092 Desktop session delta catchup, full-image conditional cache, and assistant ETag", () => {
  test("planClientSessionCatchup treats delta+unchanged as noop even when more=true and builds cursor delta params", () => {
    const tracker = new SessionStreamCursorTracker();
    tracker.setSession("s1", "sess-1");
    tracker.observe("s1", { kind: "session", event: { id: "e1", pos: "1", ts: 100, session: "sess-1", text: "hi" } });
    const params = buildCursorDeltaParams(tracker.get("s1"));
    assert.equal(params.afterId, "e1");
    assert.equal(params.afterSessionKey, "sess-1");
    assert.ok(params.afterTailSig && params.afterTailSig.length > 8);

    // Crucial counter-example: delta unchanged with more=true MUST be noop (never replace/wipe!).
    const noopPlan = planClientSessionCatchup(tracker.get("s1"), {
      sessionKey: "sess-1",
      events: [],
      more: true,
      delta: true,
      unchanged: true,
    });
    assert.equal(noopPlan.mode, "noop");

    // Incremental delta with 1 new event -> mode=delta!
    const deltaPlan = planClientSessionCatchup(tracker.get("s1"), {
      sessionKey: "sess-1",
      events: [{ id: "e2", pos: "2", ts: 101, session: "sess-1" }],
      more: true,
      delta: true,
      unchanged: false,
    });
    assert.equal(deltaPlan.mode, "delta");
    if (deltaPlan.mode === "delta") assert.deepEqual(deltaPlan.events.map((e) => e.id), ["e2"]);
  });

  test("SessionStreamCursorTracker + executeSessionStreamCatchup aligns authoritative windows, catches mid/tail/trim/empty/40-partial drift, and guards late races", async () => {
    const mk = (i: number, overrides: Partial<ConvEvent> = {}): ConvEvent =>
      ({
        id: `row-${i}`,
        pos: String(i),
        ts: 1000 + i,
        session: "sess-c",
        kind: "assistant",
        text: `body-${i}`,
        ...overrides,
      }) as unknown as ConvEvent;
    const head = Array.from({ length: 8 }, (_, i) => mk(i));

    const runCase = async (
      base: ConvEvent[],
      source: ConvEvent[],
      opts: { targetSession?: string; mutation?: { kind: "session"; event: ConvEvent } | { kind: "session_replace"; sessionKey: string; events: ConvEvent[] } } = {},
    ) => {
      const tracker = new SessionStreamCursorTracker();
      tracker.observe("sid", { kind: "session_replace", sessionKey: "sess-c", events: structuredClone(base) });
      let actual = structuredClone(base);
      const req = buildCursorDeltaParams(tracker.get("sid"));
      const receive = (raw: unknown) => {
        const ev = raw as { kind: string; events?: ConvEvent[]; event?: ConvEvent };
        if (ev.kind === "session_replace") actual = ev.events ?? [];
        else if (ev.kind === "session" && ev.event) {
          const idx = actual.findIndex((x) => x.id === ev.event!.id);
          if (idx >= 0) actual[idx] = ev.event;
          else actual.push(ev.event);
        }
      };
      let page!: ReturnType<typeof sliceSessionEventsDelta>;
      await executeSessionStreamCatchup({
        subId: "sid",
        cursors: tracker,
        isStillActive: () => true,
        fetchPage: async () => {
          page = sliceSessionEventsDelta(
            { sessionKey: opts.targetSession ?? "sess-c", events: structuredClone(source), more: false, nextBefore: null },
            req,
          );
          if (opts.mutation) {
            tracker.observe("sid", opts.mutation);
            receive(opts.mutation);
          }
          return page;
        },
        onEvent: receive,
      });
      return { actual, page };
    };

    // 1. 120-row warm reconnect -> unchanged:true, 0 events sent!
    const full120 = Array.from({ length: SESSION_STREAM_CATCHUP_LIMIT }, (_, i) => mk(i));
    const warm120 = await runCase(full120, full120);
    assert.equal(warm120.page.delta, true);
    assert.equal(warm120.page.unchanged, true);
    assert.equal(warm120.page.events.length, 0);
    assert.deepEqual(warm120.actual, full120);

    // 2. Mid-hole, tail-change, mid-edit, trim, empty authoritative, 40 partials overflow -> exact alignment!
    assert.deepEqual((await runCase(head.filter((_, i) => i !== 1), head)).actual, head);
    const tailEdit = head.map((e, i) => (i === 7 ? mk(7, { text: "edited-tail" }) : e));
    assert.deepEqual((await runCase(head, tailEdit)).actual, tailEdit);
    const midEdit = head.map((e, i) => (i === 1 ? mk(1, { text: "edited-mid" }) : e));
    assert.deepEqual((await runCase(head, midEdit)).actual, midEdit);
    const trimmed = head.filter((_, i) => i !== 3);
    assert.deepEqual((await runCase(head, trimmed)).actual, trimmed);
    assert.deepEqual((await runCase(head, [])).actual, []);
    const many = Array.from({ length: 50 }, (_, i) => mk(i));
    const fortyPartial = many.map((e, i) => (i < 40 ? ({ ...e, partial: true } as unknown as ConvEvent) : e));
    assert.deepEqual((await runCase(fortyPartial, many)).actual, many);

    // 3. Late catchup after live same-session append MUST preserve live appended row!
    const liveAppend = await runCase(head, head, { mutation: { kind: "session", event: mk(8) } });
    assert.deepEqual(liveAppend.actual, [...head, mk(8)]);

    // 4. Late catchup after session rotate MUST preserve new session!
    const rotated = Array.from({ length: 4 }, (_, i) => mk(i, { session: "sess-next" }));
    const lateRot = await runCase(head, midEdit, { mutation: { kind: "session_replace", sessionKey: "sess-next", events: rotated } });
    assert.deepEqual(lateRot.actual, rotated);
  });

  test("fullFileReadCache isolates by agent/root scope, restores pixel-exact original on unchanged:true, and flags retry on eviction/supersede", () => {
    clearFullFileReadCache();
    const scopeA = { deviceId: "host-a", agentKey: "host-a/hc:a", cwd: "/workspace/root-a" };
    const scopeB = { deviceId: "host-a", agentKey: "host-a/hc:b", cwd: "/workspace/root-b" };
    const fullImg: RpcResult<"files.read"> = {
      path: "shot.png",
      resolvedPath: "/workspace/root-a/shot.png",
      size: 120_000,
      mtime: 1_700_000_000,
      version: "v2:root-a-v1",
      binary: true,
      kind: "image",
      truncated: false,
      offset: 0,
      bytes: 120_000,
      mime: "image/png",
      base64: "AAAA".repeat(1000),
    };
    const r1 = resolveConditionalFileReadResult("host-a", "shot.png", 0, undefined, fullImg, scopeA);
    assert.equal(r1.base64, fullImg.base64);

    // Counter-example: same host + same relative path in DIFFERENT root MUST NOT hit scopeA cache!
    assert.deepEqual(buildConditionalFileReadParams("host-a", "shot.png", 0, undefined, scopeB), {});

    // Second open in scopeA passes strong version + mtime + size hints.
    const cond = buildConditionalFileReadParams("host-a", "shot.png", 0, undefined, scopeA);
    assert.deepEqual(cond, { ifNoneMatchVersion: "v2:root-a-v1", ifNoneMatchMtime: 1_700_000_000, ifNoneMatchSize: 120_000 });

    // Host replies unchanged: true (0 payload bytes) -> cache restores exact full original!
    const r2 = resolveConditionalFileReadResult(
      "host-a",
      "shot.png",
      0,
      undefined,
      { ...fullImg, bytes: 0, base64: undefined, unchanged: true },
      scopeA,
    );
    assert.equal(r2.base64, fullImg.base64);
    assert.equal(r2.bytes, 120_000);
    assert.equal(r2.retry, undefined);

    // Counter-example: cache evicted while unchanged:true was in flight -> MUST return retry:true (never 0-byte file!).
    clearFullFileReadCache();
    const evicted = resolveConditionalFileReadResult(
      "host-a",
      "shot.png",
      0,
      undefined,
      { ...fullImg, bytes: 0, base64: undefined, unchanged: true },
      scopeA,
    );
    assert.equal(evicted.retry, true);

    // Counter-example: cache superseded by newer version v2 while old unchanged:v1 was in flight -> retry:true and newer entry preserved!
    const edited = { ...fullImg, mtime: 1_700_005_000, version: "v2:root-a-v2", base64: "BBBB".repeat(1000) };
    resolveConditionalFileReadResult("host-a", "shot.png", 0, undefined, edited, scopeA);
    const superseded = resolveConditionalFileReadResult(
      "host-a",
      "shot.png",
      0,
      undefined,
      { ...fullImg, bytes: 0, base64: undefined, unchanged: true },
      scopeA,
    );
    assert.equal(superseded.retry, true);
    assert.equal(buildConditionalFileReadParams("host-a", "shot.png", 0, undefined, scopeA).ifNoneMatchVersion, "v2:root-a-v2");

    // Counter-example: viewer/login rotation (A->B and A->B->A) while RPC in flight -> cancels cleanly via AbortError
    // for cold full, conditional unchanged, AND offset>0 continuation reads without retrying under new viewer or polluting cache!
    setFullFileReadViewerScope(buildFullFileReadViewerScope("https://pocket.example.com", "tok-a", "dev-a"));
    const epochA = getFullFileReadViewerEpoch();
    const scopeWithEpochA = { ...scopeA, viewerEpoch: epochA };
    setFullFileReadViewerScope(buildFullFileReadViewerScope("https://pocket.example.com", "tok-b", "dev-b"));
    assert.notEqual(getFullFileReadViewerEpoch(), epochA);
    assert.throws(
      () => resolveConditionalFileReadResult("host-a", "shot.png", 0, undefined, edited, scopeWithEpochA),
      { name: "AbortError" },
    );
    assert.throws(
      () =>
        resolveConditionalFileReadResult(
          "host-a",
          "shot.png",
          0,
          undefined,
          { ...edited, bytes: 0, base64: undefined, unchanged: true },
          scopeWithEpochA,
        ),
      { name: "AbortError" },
    );
    assert.throws(
      () => resolveConditionalFileReadResult("host-a", "shot.png", 1024, undefined, edited, scopeWithEpochA),
      { name: "AbortError" },
    );
    assert.equal(getFullFileReadCacheStats().entries, 0, "late receipts from rotated viewer A must never populate viewer B cache");
    // ABA back to viewer A still rejects old epochA!
    setFullFileReadViewerScope(buildFullFileReadViewerScope("https://pocket.example.com", "tok-a", "dev-a"));
    assert.throws(
      () => resolveConditionalFileReadResult("host-a", "shot.png", 0, undefined, edited, scopeWithEpochA),
      { name: "AbortError" },
    );

    // Disconnect/server switch clears cache completely.
    clearFullFileReadCache();
    assert.equal(getFullFileReadCacheStats().entries, 0);
    assert.deepEqual(buildConditionalFileReadParams("host-a", "shot.png", 0, undefined, scopeA), {});
  });

  test("assistantStateEtag handles 304 Not Modified with 0 bytes and isolates across viewer tokens/servers", async () => {
    clearAssistantStateEtagCache();
    const state = { items: [{ id: "a1", role: "assistant", text: "ok", ts: 1 }], busy: false } as unknown as AssistantState;
    const seenIfNoneMatch: Array<string | null> = [];
    let calls = 0;
    const fetchMock = (async (_url: string, init?: RequestInit) => {
      calls += 1;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      const inm = hdrs["if-none-match"] ?? null;
      seenIfNoneMatch.push(inm);
      if (inm === '"etag-v1"') {
        return { status: 304, ok: false, headers: new Headers({ etag: '"etag-v1"' }) } as unknown as Response;
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers({ etag: '"etag-v1"' }),
        json: async () => state,
      } as unknown as Response;
    }) as typeof fetch;

    const ac = new AbortController();
    const first = await fetchAssistantStateConditional({
      server: "https://pocket.example.com",
      token: "tok-a",
      controller: ac,
      timeoutMs: 5000,
      allowConditional: false,
      fetchImpl: fetchMock,
    });
    assert.equal(first.notModified, false);
    assert.equal(getAssistantStateEtag("https://pocket.example.com", "tok-a"), '"etag-v1"');

    // Second hydrated fetch with same token -> sends If-None-Match -> 304!
    const second = await fetchAssistantStateConditional({
      server: "https://pocket.example.com",
      token: "tok-a",
      controller: ac,
      timeoutMs: 5000,
      allowConditional: true,
      fetchImpl: fetchMock,
    });
    assert.equal(second.notModified, true);
    assert.equal(seenIfNoneMatch[1], '"etag-v1"');

    // Different viewer token -> MUST NOT reuse prior viewer's ETag!
    assert.equal(getAssistantStateEtag("https://pocket.example.com", "tok-b"), null);
    const third = await fetchAssistantStateConditional({
      server: "https://pocket.example.com",
      token: "tok-b",
      controller: ac,
      timeoutMs: 5000,
      allowConditional: true,
      fetchImpl: fetchMock,
    });
    assert.equal(third.notModified, false);
    assert.equal(seenIfNoneMatch[2], null);
    assert.equal(calls, 3);

    // Counter-example 1: 200 with broken JSON body MUST NOT advance ETag!
    clearAssistantStateEtagCache();
    let mode: "ok" | "broken" | "noetag" | "bad304" | "503" = "ok";
    let advCalls = 0;
    const advFetch = (async (_url: string, init?: RequestInit) => {
      advCalls += 1;
      const inm = (init?.headers as Record<string, string>)?.["if-none-match"] ?? null;
      if (mode === "503") return { status: 503, ok: false, headers: new Headers(), json: async () => ({ error: { message: "busy" } }) } as unknown as Response;
      if (mode === "bad304") return { status: 304, ok: false, headers: new Headers({ etag: '"wrong-tag"' }) } as unknown as Response;
      if (mode === "broken") return { status: 200, ok: true, headers: new Headers({ etag: '"etag-v2"' }), json: async () => { throw new Error("truncated"); } } as unknown as Response;
      if (mode === "noetag") return { status: 200, ok: true, headers: new Headers(), json: async () => state } as unknown as Response;
      if (inm === '"etag-v1"') return { status: 304, ok: false, headers: new Headers({ etag: '"etag-v1"' }) } as unknown as Response;
      return { status: 200, ok: true, headers: new Headers({ etag: '"etag-v1"' }), json: async () => state } as unknown as Response;
    }) as typeof fetch;

    await fetchAssistantStateConditional({ server: "https://pocket.example.com", token: "tok-a", controller: ac, timeoutMs: 5000, allowConditional: false, fetchImpl: advFetch });
    mode = "broken";
    await assert.rejects(() => fetchAssistantStateConditional({ server: "https://pocket.example.com", token: "tok-a", controller: ac, timeoutMs: 5000, allowConditional: false, fetchImpl: advFetch }));
    assert.equal(getAssistantStateEtag("https://pocket.example.com", "tok-a"), '"etag-v1"');

    // Counter-example 2: 200 without ETag clears old ETag!
    mode = "noetag";
    await fetchAssistantStateConditional({ server: "https://pocket.example.com", token: "tok-a", controller: ac, timeoutMs: 5000, allowConditional: true, fetchImpl: advFetch });
    assert.equal(getAssistantStateEtag("https://pocket.example.com", "tok-a"), null);

    // Counter-example 3: 304 with wrong validator never accepts 304; 503 fails in exactly 1 request!
    mode = "ok";
    await fetchAssistantStateConditional({ server: "https://pocket.example.com", token: "tok-a", controller: ac, timeoutMs: 5000, allowConditional: false, fetchImpl: advFetch });
    mode = "bad304";
    await assert.rejects(() => fetchAssistantStateConditional({ server: "https://pocket.example.com", token: "tok-a", controller: ac, timeoutMs: 5000, allowConditional: true, fetchImpl: advFetch }));
    mode = "ok";
    await fetchAssistantStateConditional({ server: "https://pocket.example.com", token: "tok-a", controller: ac, timeoutMs: 5000, allowConditional: false, fetchImpl: advFetch });
    const before503 = advCalls;
    mode = "503";
    await assert.rejects(() => fetchAssistantStateConditional({ server: "https://pocket.example.com", token: "tok-a", controller: ac, timeoutMs: 5000, allowConditional: true, fetchImpl: advFetch }));
    assert.equal(advCalls - before503, 1, "503 must not amplify into multiple requests");

    // Counter-example 4: invalid 200 payloads ({}, {ok:false}, non-array items) MUST throw & NEVER advance ETag!
    for (const badBody of [{}, { ok: false, items: [] }, { items: "bad" }]) {
      const prevTag = getAssistantStateEtag("https://pocket.example.com", "tok-a");
      await assert.rejects(() =>
        fetchAssistantStateConditional({
          server: "https://pocket.example.com",
          token: "tok-a",
          controller: ac,
          timeoutMs: 5000,
          allowConditional: false,
          fetchImpl: (async () => ({ status: 200, ok: true, headers: new Headers({ etag: '"bad-etag"' }), json: async () => badBody }) as unknown as Response) as typeof fetch,
        }),
      );
      assert.equal(getAssistantStateEtag("https://pocket.example.com", "tok-a"), prevTag);
    }
    clearAssistantStateEtagCache();
  });
});
