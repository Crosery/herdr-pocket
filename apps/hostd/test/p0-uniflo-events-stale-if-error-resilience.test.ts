/**
 * Permanent P0 Regression & Concurrency Stress Suite:
 * `UnifloAdapter.events()` stale-if-error resilience (`UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS = 120_000`),
 * transient failure classification, expired/absent strict throwing, silent background recovery,
 * and 50-caller high-concurrency single-flight deduplication.
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS, UnifloAdapter } from "../src/uniflo.ts";
import { isTerminalNotFoundUnifloError, isTransientUnifloEventsError, UnifloEventsResilience } from "../src/unifloEventsResilience.ts";

describe("UnifloAdapter.events() stale-if-error resilience", () => {
  test("exports named 120s stale-if-error cap and classifies transient vs terminal errors accurately", () => {
    assert.equal(UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS, 120_000);

    const timeoutErr = new Error("Request timed out after 5000ms");
    timeoutErr.name = "TimeoutError";
    assert.equal(isTransientUnifloEventsError(timeoutErr), true);
    assert.equal(isTransientUnifloEventsError(Object.assign(new Error("socket closed"), { code: "ECONNRESET" })), true);
    assert.equal(isTransientUnifloEventsError(new Error("uniflo /v1/sessions/demo/events: 503")), true);
    assert.equal(isTransientUnifloEventsError(new Error("uniflo /v1/sessions/demo/events: 500")), true);
    assert.equal(isTransientUnifloEventsError(new Error("uniflo events cooldown (2 failures): HTTP 502")), true);

    assert.equal(isTransientUnifloEventsError(new Error("uniflo /v1/sessions/demo/events: 404")), false);
    assert.equal(isTransientUnifloEventsError(new Error("uniflo /v1/sessions/demo/events: 401")), false);
    assert.equal(isTransientUnifloEventsError(new Error("uniflo /v1/sessions/demo/events: 400")), false);
  });

  test("serves non-expired cached page on timeout/ECONNRESET/5xx, recovers via background refresh, and throws on expired/absent/404", async () => {
    type ServerMode = "ok-v1" | "ok-v2" | "hang" | "reset" | "503" | "404";
    let mode: ServerMode = "ok-v1";
    let hits = 0;
    const pendingKillers: Array<() => void> = [];

    const makeEvents = (version: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `${version}-ev-${idx + 1}`,
        kind: "assistant_message",
        pos: String(idx + 1),
        ts: 1_700_000_000_000 + idx,
        text: `${version} message #${idx + 1}`,
      }));

    const server = http.createServer((req, res) => {
      if (req.url?.includes("/events")) {
        hits += 1;
        if (mode === "hang") {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ events: [], next_before: null }));
            }
          }, 2_000);
          timer.unref?.();
          pendingKillers.push(() => {
            clearTimeout(timer);
            try { res.destroy(); } catch {}
          });
          return;
        }
        if (mode === "reset") {
          res.socket?.destroy();
          return;
        }
        if (mode === "503") {
          res.writeHead(503, { "content-type": "text/plain" });
          res.end("service unavailable");
          return;
        }
        if (mode === "404") {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
          return;
        }
        const version = mode === "ok-v2" ? "v2" : "v1";
        const payload = makeEvents(version, 20);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ events: payload, next_before: "0" }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`);
    uniflo.requestTimeoutMs = 250;
    uniflo.eventsFailureCooldownBaseMs = 250;
    uniflo.staleBackgroundRefreshDelayMs = 40;

    const sessionKey = "antigravity:resilient-session";
    const internalCache = (uniflo as unknown as { eventsCache: Map<string, { at: number }> }).eventsCache;
    const ageCacheEntries = (ageMs: number) => {
      const targetAt = Date.now() - ageMs;
      for (const entry of internalCache.values()) entry.at = targetAt;
    };

    try {
      // 1. Cold session with no cache MUST still throw on transient failure (never fake empty).
      mode = "503";
      await assert.rejects(uniflo.events("antigravity:cold-uncached", 80), /: 503/);

      // 2. Seed warm cache with v1 events.
      mode = "ok-v1";
      const seeded = await uniflo.events(sessionKey, 80);
      assert.equal(seeded.events.length, 20);
      assert.equal(seeded.events[0]?.id, "v1-ev-1");

      // 3. Cache TTL expires (5s old, well inside 120s stale-if-error window), Uniflo times out -> returns v1 stale immediately!
      ageCacheEntries(5_000);
      mode = "hang";
      const onTimeout = await uniflo.events(sessionKey, 80);
      assert.equal(onTimeout.events[0]?.id, "v1-ev-1", "transient timeout must serve stale cached page instead of throwing");

      // 4. ECONNRESET while stale -> also serves v1 stale immediately without throwing!
      ageCacheEntries(10_000);
      mode = "reset";
      const onReset = await uniflo.events(sessionKey, 80);
      assert.equal(onReset.events[0]?.id, "v1-ev-1", "transient ECONNRESET must serve stale cached page");

      // 5. HTTP 503 (even during active cooldown) -> serves v1 stale AND triggers silent background recovery when server comes back!
      ageCacheEntries(15_000);
      mode = "503";
      const on503 = await uniflo.events(sessionKey, 80);
      assert.equal(on503.events[0]?.id, "v1-ev-1");

      // Server recovers to v2; wait briefly for background refresh to update cache silently!
      mode = "ok-v2";
      const deadline = Date.now() + 1_200;
      let sawV2 = false;
      while (Date.now() < deadline) {
        const cur = await uniflo.events(sessionKey, 80);
        if (cur.events[0]?.id === "v2-ev-1") {
          sawV2 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(sawV2, true, "background single-flight refresh must silently update cache to v2 after recovery");

      // 6. Terminal HTTP 404 MUST throw AND evict cached/archived pages so a subsequent 503 NEVER resurrects deleted session!
      ageCacheEntries(5_000);
      mode = "404";
      await assert.rejects(uniflo.events(sessionKey, 80), /: 404/);
      mode = "503";
      await assert.rejects(
        uniflo.events(sessionKey, 80),
        /: 503/,
        "subsequent 503 after 404 eviction must throw instead of resurrecting deleted session cache",
      );

      // 7. Expired cache (> UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS = 120_000ms) MUST throw on transient error.
      mode = "ok-v2";
      await uniflo.events(sessionKey, 80);
      ageCacheEntries(UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS + 5_000);
      mode = "503";
      await assert.rejects(uniflo.events(sessionKey, 80), /: 503/);

      // 7b. Narrow non-expired entry in eventsCache must NOT short-circuit broader staleArchive fallback;
      // only an expired (> maxAgeMs) live cache entry short-circuits.
      const resCoord = new UnifloEventsResilience();
      const nowMs = Date.now();
      const broadEvents = Array.from({ length: 80 }, (_, idx) => ({
        session: "s:broad", id: `b-${idx}`, kind: "assistant_message" as const, pos: String(idx + 1), ts: nowMs + idx, text: `msg ${idx}`,
      }));
      const narrowEvents = broadEvents.slice(-20);
      resCoord.recordSuccess("s:broad", 80, { events: broadEvents, more: true, nextBefore: "0" }, nowMs - 4_000);
      const liveNarrowCache = new Map([
        ["s:broad\u000020", { at: nowMs - 3_000, limit: 20, result: { events: narrowEvents, more: true, nextBefore: "60" } }],
      ]);
      const fromArchive = resCoord.findStaleFallback("s:broad", 80, liveNarrowCache, nowMs, UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS);
      assert.equal(fromArchive?.events.length, 80, "non-expired narrow live entry must fall through to broader staleArchive");
      const liveExpiredCache = new Map([
        ["s:broad\u000020", { at: nowMs - UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS - 1_000, limit: 20, result: { events: narrowEvents, more: true, nextBefore: "60" } }],
      ]);
      const blockedByExpired = resCoord.findStaleFallback("s:broad", 80, liveExpiredCache, nowMs, UNIFLO_EVENTS_STALE_IF_ERROR_MAX_AGE_MS);
      assert.equal(blockedByExpired, null, "expired live cache entry must still short-circuit fallback");
      assert.equal(isTerminalNotFoundUnifloError(new Error("uniflo /v1/sessions/x/events: 410")), true);
      assert.equal(isTerminalNotFoundUnifloError(new Error("uniflo /v1/sessions/x/events: 503")), false);

      // 8. High-concurrency stress: 50 concurrent mixed-limit callers hitting stale cache during transient 503
      // MUST coalesce to 1 upstream HTTP hit and all 50 resolve cleanly with properly sliced stale pages!
      mode = "ok-v2";
      uniflo.invalidateSessionEventsCache(sessionKey);
      await uniflo.events(sessionKey, 80);
      ageCacheEntries(10_000);
      mode = "503";
      const hitsBeforeStorm = hits;
      const limits = [5, 10, 15, 20, 80];
      const stormResults = await Promise.all(
        Array.from({ length: 50 }, (_, i) => uniflo.events(sessionKey, limits[i % limits.length])),
      );
      assert.equal(stormResults.length, 50);
      assert.equal(hits - hitsBeforeStorm, 1, `50 concurrent callers must coalesce to 1 HTTP hit, got ${hits - hitsBeforeStorm}`);
      for (let i = 0; i < stormResults.length; i += 1) {
        const expectedLen = Math.min(20, limits[i % limits.length]!);
        assert.equal(stormResults[i]!.events.length, expectedLen);
        assert.equal(stormResults[i]!.events.at(-1)?.id, "v2-ev-20");
      }
    } finally {
      for (const kill of pendingKillers) kill();
      uniflo.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
