import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { ScriptTarget, transpile } from "typescript";
import { foldConvEvents, mergeConvEvents, reconcileSessionEventsBatch } from "../src/lib/chatFold.ts";
import {
  canFailoverDirectToRelayNow,
  computeLocalDirectWaitCapMs,
  fetchOlderHistoryPageWithRetry,
  isTransientOlderHistoryError,
  LOCAL_DIRECT_OFFLINE_WAIT_MS,
  LOCAL_DIRECT_ONLINE_WAIT_MS,
  OLDER_HISTORY_AUTOFILL_LIMITS,
  OLDER_HISTORY_MANUAL_LIMITS,
} from "../src/lib/olderHistoryResilience.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

describe("T-028 Desktop: older-history bounded retry, page-size step-down & zero-server offline loopback resilience", () => {
  test("classifies transient timeout/busy errors separately from permanent/gone/offline errors", () => {
    for (const transient of [
      makeCodedError("timeout", "直连响应超时"),
      makeCodedError("busy", "hostd busy"),
      makeCodedError("rate_limited", "too many requests"),
      makeCodedError("unavailable", "service unavailable"),
      new Error("RPC timeout after 5000ms"),
      new Error("电脑久久没有响应"),
      new Error("HTTP 503 Service Unavailable"),
      new Error("HTTP 504 Gateway Timeout"),
      new Error("socket hang up"),
      new Error("ECONNRESET"),
    ]) {
      assert.equal(isTransientOlderHistoryError(transient), true, `expected transient: ${transient.message}`);
    }

    for (const permanent of [
      new Error("offline"),
      makeCodedError("offline", "当前未连上服务器"),
      makeCodedError("not_found", "session_not_found"),
      makeCodedError("unauthorized", "token expired"),
      makeCodedError("forbidden", "access denied"),
      makeCodedError("bad_request", "invalid cursor"),
      makeCodedError("unsupported", "unknown method"),
      new Error("session_not_found: archived"),
      new Error("aborted"),
      null,
      undefined,
    ]) {
      assert.equal(isTransientOlderHistoryError(permanent), false, `expected non-retryable: ${String(permanent)}`);
    }
  });

  test("fetchOlderHistoryPageWithRetry steps down page size (300 -> 120 -> 60 / 200 -> 120 -> 60), respects backoff, and halts cleanly on permanent or stale epoch", async () => {
    // 1) Auto-fill: fails twice with timeout at 300 & 120, succeeds on 3rd attempt at 60
    const autofillLimits: number[] = [];
    const sleeps: number[] = [];
    const autofillRes = await fetchOlderHistoryPageWithRetry({
      isAutoFill: true,
      isStale: () => false,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchPage: async (limit, attempt) => {
        autofillLimits.push(limit);
        if (attempt < 2) throw makeCodedError("timeout", "直连响应超时");
        return { ok: true, limit };
      },
    });
    assert.deepEqual(autofillLimits, [...OLDER_HISTORY_AUTOFILL_LIMITS]);
    assert.deepEqual(sleeps, [180, 420]);
    assert.equal(autofillRes.stale, false);
    if (!autofillRes.stale) {
      assert.equal(autofillRes.attempts, 3);
      assert.equal(autofillRes.finalLimit, 60);
      assert.deepEqual(autofillRes.result, { ok: true, limit: 60 });
    }

    // 2) Manual scroll: fails once with 503 at 200, succeeds at 120
    const manualLimits: number[] = [];
    const manualRes = await fetchOlderHistoryPageWithRetry({
      isAutoFill: false,
      isStale: () => false,
      sleep: async () => {},
      fetchPage: async (limit, attempt) => {
        manualLimits.push(limit);
        if (attempt === 0) throw new Error("503 Service Unavailable");
        return { ok: true, limit };
      },
    });
    assert.deepEqual(manualLimits, [OLDER_HISTORY_MANUAL_LIMITS[0], OLDER_HISTORY_MANUAL_LIMITS[1]]);
    assert.equal(manualRes.stale, false);
    if (!manualRes.stale) {
      assert.equal(manualRes.attempts, 2);
      assert.equal(manualRes.finalLimit, 120);
    }

    // 3) Exhausted bounded retries throw final error without looping infinitely
    let totalTries = 0;
    await assert.rejects(
      () =>
        fetchOlderHistoryPageWithRetry({
          isAutoFill: true,
          isStale: () => false,
          sleep: async () => {},
          fetchPage: async () => {
            totalTries += 1;
            throw makeCodedError("timeout", "still busy");
          },
        }),
      /still busy/,
    );
    assert.equal(totalTries, 3);

    // 4) Non-retryable error (e.g. session_not_found or bare "offline") fails immediately on attempt 1
    let permanentTries = 0;
    await assert.rejects(
      () =>
        fetchOlderHistoryPageWithRetry({
          isAutoFill: false,
          isStale: () => false,
          sleep: async () => {},
          fetchPage: async () => {
            permanentTries += 1;
            throw new Error("offline");
          },
        }),
      /offline/,
    );
    assert.equal(permanentTries, 1);

    // 5) Epoch change during backoff sleep immediately returns { stale: true } with zero extra RPCs
    let epoch = 1;
    let staleTries = 0;
    const staleRes = await fetchOlderHistoryPageWithRetry({
      isAutoFill: true,
      isStale: () => epoch !== 1,
      sleep: async () => {
        epoch = 2; // simulate session switch while waiting to retry
      },
      fetchPage: async () => {
        staleTries += 1;
        throw makeCodedError("timeout", "slow loopback");
      },
    });
    assert.deepEqual(staleRes, { stale: true });
    assert.equal(staleTries, 1);
  });

  test("production AgentsView loadOlderEvents recovers seamlessly from transient timeouts via step-down retry and never flashes error when page 0 already succeeded", async () => {
    const view = readFileSync(resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8");
    const start = view.indexOf("const loadOlderEvents = useCallback(");
    const end = view.indexOf("const loadOlderEventsRef =", start);
    assert.ok(start > 0 && end > start);
    const callbackCode = transpile(view.slice(start, end), { target: ScriptTarget.ES2022 });

    const runScenario = (rpcImpl: (params: { before: string; limit: number }) => Promise<unknown>) => {
      const agent = { key: "dev/hc:t1", sessionKey: "codex:s1", deviceId: "dev" };
      const owner = { agentKey: agent.key, sessionKey: agent.sessionKey };
      let cursor: string | null = "cursor-100";
      const loadErrors: boolean[] = [];
      const toasts: string[] = [];
      const committedBatches: number[] = [];
      const refs = {
        olderCursorRef: { current: cursor as string | null },
        inFlightCursorRef: { current: null as string | null },
        stickRef: { current: false },
        historyInputRef: { current: true },
        chatScrollRef: { current: null },
        sessionEpochRef: { current: 1 },
        eventsOwnerRef: { current: owner },
        sessionTrackRef: { current: owner },
      };
      const noop = () => {};
      const context = {
        ...refs,
        agent,
        olderCursor: cursor,
        chatDisplayMode: "compact",
        useCallback: (fn: unknown) => fn,
        foldConvEvents,
        mergeConvEvents,
        reconcileSessionEventsBatch,
        advanceChatThread: (prev: unknown[], _sk: string | null, pageEvents: unknown[]) => {
          committedBatches.push(pageEvents.length);
          return [...pageEvents, ...prev];
        },
        fetchOlderHistoryPageWithRetry: <T,>(opts: Parameters<typeof fetchOlderHistoryPageWithRetry<T>>[0]) =>
          fetchOlderHistoryPageWithRetry({ ...opts, sleep: async () => {} }),
        syncReadingPosition: noop,
        setAtBottom: noop,
        setLoadOlderError: (v: boolean) => loadErrors.push(v),
        setHasLoadedOlder: noop,
        setEventsState: (updater: (prev: unknown[]) => unknown[]) => {
          updater([]);
        },
        setLoadingOlder: noop,
        toast: (msg: string) => toasts.push(msg),
        setOlderCursor: (v: string | null) => {
          cursor = v;
        },
        rpcCall: (_device: string, _method: string, params: { before: string; limit: number }) => rpcImpl(params),
      };
      const fn = new Function(...Object.keys(context), `${callbackCode}\nreturn loadOlderEvents;`)(
        ...Object.values(context),
      ) as (opts?: { autoFill?: boolean }) => Promise<void>;
      return { fn, refs, loadErrors, toasts, committedBatches, getCursor: () => cursor };
    };

    // Scenario A: autoFill hits timeout on 300, steps down to 120, recovers cleanly with 0 error banners
    const seenA: Array<{ before: string; limit: number }> = [];
    const scA = runScenario(async (params) => {
      seenA.push({ before: params.before, limit: params.limit });
      if (params.limit === 300) throw makeCodedError("timeout", "直连响应超时");
      return {
        sessionKey: "codex:s1",
        more: false,
        nextBefore: null,
        events: Array.from({ length: 12 }, (_, idx) => ({
          id: `ev-${idx}`,
          ts: idx + 1,
          kind: "assistant_message",
          text: `msg-${idx}`,
          session: "codex:s1",
        })),
      };
    });
    await scA.fn({ autoFill: true });
    assert.deepEqual(seenA, [
      { before: "cursor-100", limit: 300 },
      { before: "cursor-100", limit: 120 },
    ]);
    assert.equal(scA.loadErrors.includes(true), false, "recovered retry must never flip loadOlderError=true");
    assert.deepEqual(scA.toasts, []);
    assert.deepEqual(scA.committedBatches, [12]);
    assert.equal(scA.refs.inFlightCursorRef.current, null);

    // Scenario B: autoFill page 0 succeeds (committing 2 events -> needs page 1), page 1 exhausts all retries ->
    // keeps page 0 events & next cursor intact without flashing scary red loadOlderError banner!
    const seenB: Array<{ before: string; limit: number }> = [];
    const scB = runScenario(async (params) => {
      seenB.push({ before: params.before, limit: params.limit });
      if (params.before === "cursor-100") {
        return {
          sessionKey: "codex:s1",
          more: true,
          nextBefore: "cursor-50",
          events: [
            { id: "p0-1", ts: 1, kind: "assistant_message", text: "first", session: "codex:s1" },
          ],
        };
      }
      throw makeCodedError("timeout", "still saturated");
    });
    await scB.fn({ autoFill: true });
    assert.deepEqual(seenB, [
      { before: "cursor-100", limit: 300 },
      { before: "cursor-50", limit: 300 },
      { before: "cursor-50", limit: 120 },
      { before: "cursor-50", limit: 60 },
    ]);
    assert.deepEqual(scB.committedBatches, [1]);
    assert.equal(scB.getCursor(), "cursor-50");
    assert.equal(scB.loadErrors.includes(true), false, "partial autoFill success must not flash loadOlderError");
    assert.deepEqual(scB.toasts, []);

    // Scenario C: all 3 manual retry attempts fail on page 0 -> surfaces loadOlderError=true for explicit retry
    const seenC: Array<{ before: string; limit: number }> = [];
    const scC = runScenario(async (params) => {
      seenC.push({ before: params.before, limit: params.limit });
      throw makeCodedError("timeout", "loopback still stalled");
    });
    await scC.fn();
    assert.deepEqual(seenC, [
      { before: "cursor-100", limit: 200 },
      { before: "cursor-100", limit: 120 },
      { before: "cursor-100", limit: 60 },
    ]);
    assert.equal(scC.loadErrors.at(-1), true);
    assert.deepEqual(scC.toasts, ["loopback still stalled"]);
    assert.equal(scC.refs.inFlightCursorRef.current, null);
  });

  test("offline / zero-server loopback routing never overwrites DirectError with offline Relay error and grants generous local dial wait", () => {
    // Online relay keeps snappy 350ms local-wait cap
    assert.equal(
      computeLocalDirectWaitCapMs({ relayReady: true, localOnly: false, timeoutMs: 15_000 }),
      LOCAL_DIRECT_ONLINE_WAIT_MS,
    );
    assert.equal(computeLocalDirectWaitCapMs({ relayReady: true, localOnly: false, timeoutMs: 800 }), 200);

    // Offline relay or localOnly mode waits up to 2.5s for 127.0.0.1 loopback instead of failing into offline relay
    assert.equal(
      computeLocalDirectWaitCapMs({ relayReady: false, localOnly: false, timeoutMs: 15_000 }),
      LOCAL_DIRECT_OFFLINE_WAIT_MS,
    );
    assert.equal(
      computeLocalDirectWaitCapMs({ relayReady: false, localOnly: true, timeoutMs: 15_000 }),
      LOCAL_DIRECT_OFFLINE_WAIT_MS,
    );
    assert.equal(computeLocalDirectWaitCapMs({ relayReady: false, localOnly: true, timeoutMs: 3_000 }), 1_000);

    // Failover to Relay is strictly gated on live Relay connectivity & !localOnly
    assert.equal(canFailoverDirectToRelayNow({ relayReady: false, localOnly: false, shouldFailover: true }), false);
    assert.equal(canFailoverDirectToRelayNow({ relayReady: true, localOnly: true, shouldFailover: true }), false);
    assert.equal(canFailoverDirectToRelayNow({ relayReady: true, localOnly: false, shouldFailover: false }), false);
    assert.equal(canFailoverDirectToRelayNow({ relayReady: true, localOnly: false, shouldFailover: true }), true);

    // Verify production wiring in relay.ts and App.tsx
    const relaySrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/relay.ts"), "utf8");
    assert.match(relaySrc, /computeLocalDirectWaitCapMs\(/);
    assert.match(relaySrc, /canFailoverDirectToRelayNow\(/);

    const appSrc = readFileSync(resolve(DESKTOP_ROOT, "src/App.tsx"), "utf8");
    const autoPairIdx = appSrc.indexOf("await pairWithLocalHostWithin(");
    const localStartBeforeAutoIdx = appSrc.lastIndexOf("startLocalDirectOnly()", autoPairIdx);
    assert.ok(
      autoPairIdx > 0 && localStartBeforeAutoIdx > 0 && autoPairIdx - localStartBeforeAutoIdx < 220,
      "App.tsx must start local direct loopback in parallel before pairWithLocalHostWithin waits on remote relay",
    );
  });
});
