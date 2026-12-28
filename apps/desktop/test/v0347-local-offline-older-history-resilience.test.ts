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

    // Verify production wiring in relay.ts
    const relaySrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/relay.ts"), "utf8");
    assert.match(relaySrc, /computeLocalDirectWaitCapMs\(/);
    assert.match(relaySrc, /canFailoverDirectToRelayNow\(/);
  });
});
