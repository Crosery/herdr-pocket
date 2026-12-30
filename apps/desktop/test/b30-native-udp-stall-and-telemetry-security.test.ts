import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { installGlobalActionTelemetry } from "../src/lib/actionTelemetry.ts";
import { installErrorLogging } from "../src/lib/bridge.ts";
import {
  NATIVE_UDP_CHURN_RESET_DURATION_MS,
  NATIVE_UDP_CHURN_WINDOW_MS,
  NATIVE_UDP_PING_FRESH_MAX_AGE_MS,
  NATIVE_UDP_STABLE_RESET_MS,
  computeNativeUdpTransientStallBackoffMs,
  shouldDeferNativeUdpRpcEvictionToPong,
} from "../src/lib/directNativeP2p.ts";
import {
  formatOptionalMs,
  resetGlobalErrorDedupForTest,
} from "../src/lib/globalErrorDedup.ts";
import { logStore, redact } from "../src/lib/log.ts";
import {
  RELAY_STREAM_TICKET_PATH,
  RELAY_WS_AUTH_SUBPROTOCOL_PREFIX,
  RELAY_WS_SUBPROTOCOL,
  RELAY_WS_TICKET_SUBPROTOCOL_PREFIX,
  buildSyncWsConnectPlan,
  buildWsAuthSubprotocols,
  cleanWsUrlFor,
  isServerMarkedLegacyWsAuth,
  requestRelayStreamTicket,
  resetRelayWsAuthStateForTest,
  resolveAsyncWsConnectPlan,
} from "../src/lib/relayWsAuth.ts";

describe("B-09 / M-01 / M-02 / M-03: UDP stall distinction, path/ticket redaction, safe WS auth, and telemetry hygiene", () => {
  test("B-09: shouldDeferNativeUdpRpcEvictionToPong distinguishes buf=0B peer hostd slowness from real UDP stalls", () => {
    const base = {
      linkKind: "native-udp-p2p",
      wsOpen: true,
      bufferedBytes: 0,
      missedPongs: 0,
      staleBidirectional: false,
      startedAt: 10_000,
      firedAt: 13_000,
      lastPongAt: 12_000,
      lastRealBidirectionalRxAt: 9_000,
    };
    // Alive UDP tunnel (buf=0B, missedPongs=0, fresh pong within 10s) -> defer to pong watchdog, do NOT falsely evict!
    assert.equal(shouldDeferNativeUdpRpcEvictionToPong(base), true);
    // Alive via real bidirectional reply since RPC dispatch even without recent pong -> defer!
    assert.equal(
      shouldDeferNativeUdpRpcEvictionToPong({ ...base, lastPongAt: 0, lastRealBidirectionalRxAt: 11_000 }),
      true,
    );
    // Real congestion (buf > 0) -> do NOT defer!
    assert.equal(shouldDeferNativeUdpRpcEvictionToPong({ ...base, bufferedBytes: 128 }), false);
    // Missed pong -> do NOT defer!
    assert.equal(shouldDeferNativeUdpRpcEvictionToPong({ ...base, missedPongs: 1 }), false);
    // Stale bidirectional or expired pong with no reply since start -> real blackhole, do NOT defer!
    assert.equal(
      shouldDeferNativeUdpRpcEvictionToPong({
        ...base,
        lastPongAt: base.firedAt - NATIVE_UDP_PING_FRESH_MAX_AGE_MS - 1,
        lastRealBidirectionalRxAt: base.startedAt - 1,
      }),
      false,
    );
    assert.equal(shouldDeferNativeUdpRpcEvictionToPong({ ...base, staleBidirectional: true }), false);
    assert.equal(shouldDeferNativeUdpRpcEvictionToPong({ ...base, linkKind: "webrtc-p2p" }), false);
  });

  test("B-09: computeNativeUdpTransientStallBackoffMs stops 1-connect-1-evict oscillation under recent churn", () => {
    // Without recent churn, a 30s healthy connection resets escalation to step 1 (15s).
    assert.deepEqual(
      computeNativeUdpTransientStallBackoffMs({
        evictions: 3,
        connectedDurationMs: NATIVE_UDP_STABLE_RESET_MS,
        hasProvenHealthyTraffic: true,
      }),
      { backoffMs: 15_000, effectiveEvictions: 1 },
    );
    // Under recent churn (< 3 min since last eviction), a 35s connection MUST NOT reset to 15s; escalates cleanly.
    assert.deepEqual(
      computeNativeUdpTransientStallBackoffMs({
        evictions: 2,
        connectedDurationMs: NATIVE_UDP_STABLE_RESET_MS + 5_000,
        hasProvenHealthyTraffic: true,
        recentStallEvictGapMs: NATIVE_UDP_CHURN_WINDOW_MS - 30_000,
      }),
      { backoffMs: 45_000, effectiveEvictions: 2 },
    );
    assert.deepEqual(
      computeNativeUdpTransientStallBackoffMs({
        evictions: 3,
        connectedDurationMs: NATIVE_UDP_STABLE_RESET_MS + 5_000,
        hasProvenHealthyTraffic: true,
        recentStallEvictGapMs: 45_000,
      }),
      { backoffMs: 120_000, effectiveEvictions: 3 },
    );
    // After genuinely sustained 5-minute stability, escalation resets back to 15s.
    assert.deepEqual(
      computeNativeUdpTransientStallBackoffMs({
        evictions: 3,
        connectedDurationMs: NATIVE_UDP_CHURN_RESET_DURATION_MS,
        hasProvenHealthyTraffic: true,
        recentStallEvictGapMs: 45_000,
      }),
      { backoffMs: 15_000, effectiveEvictions: 1 },
    );
  });

  test("M-01: log.ts redact() strips plain and URL-encoded /Users, /home, Windows home paths, and M-02 tickets/subprotocols", () => {
    const plain = redact("failed reading /Users/alice/work/a.png and /home/bob/notes.md and C:\\Users\\carol\\doc.txt");
    assert.equal(plain.includes("alice"), false);
    assert.equal(plain.includes("bob"), false);
    assert.equal(plain.includes("carol"), false);
    assert.ok(plain.includes("~/work/a.png"));
    assert.ok(plain.includes("~/notes.md"));

    const encoded = redact(
      "failed to load <img> src=https://pocket.example.com/v1/file?path=%2FUsers%2Falice%2Fproj%2Fa.png&linux=%2fhome%2fbob%2fx&win=C%3A%5CUsers%5Ccarol%5Cz&dbl=%252FUsers%252Fdave%252Fq",
    );
    assert.equal(encoded.includes("alice"), false, encoded);
    assert.equal(encoded.includes("bob"), false, encoded);
    assert.equal(encoded.includes("carol"), false, encoded);
    assert.equal(encoded.includes("dave"), false, encoded);

    const authLeak = redact(
      "ws ?ticket=hst_secretTicket123456 proto herdr-ticket.hst_abc123456789 herdr-auth.hp_liveToken987654",
    );
    assert.equal(authLeak.includes("secretTicket123456"), false, authLeak);
    assert.equal(authLeak.includes("abc123456789"), false, authLeak);
    assert.equal(authLeak.includes("liveToken987654"), false, authLeak);
  });

  test("M-02: Relay WS/Notify auth avoids ?token= via stream-ticket & Sec-WebSocket-Protocol with 404 legacy fallback", async () => {
    resetRelayWsAuthStateForTest();
    const server = "https://pocket.example.com/pocket/";
    const token = "hp_deviceTokenFixture123456";

    assert.equal(cleanWsUrlFor(server, "/v1/ws"), "wss://pocket.example.com/pocket/v1/ws");
    assert.equal(cleanWsUrlFor("http://127.0.0.1:7420", "/v1/notify?since=100"), "ws://127.0.0.1:7420/v1/notify?since=100");
    assert.deepEqual(buildWsAuthSubprotocols({ ticket: "hst_oneTimeTicket99" }), [
      RELAY_WS_SUBPROTOCOL,
      `${RELAY_WS_TICKET_SUBPROTOCOL_PREFIX}hst_oneTimeTicket99`,
    ]);
    assert.deepEqual(buildWsAuthSubprotocols({ token }), [
      RELAY_WS_SUBPROTOCOL,
      `${RELAY_WS_AUTH_SUBPROTOCOL_PREFIX}${token}`,
    ]);

    // Sync zero-RTT connect plan never leaks ?token= in URL query.
    const syncPlan = buildSyncWsConnectPlan(server, "/v1/ws", token);
    assert.equal(syncPlan.url, "wss://pocket.example.com/pocket/v1/ws");
    assert.equal(syncPlan.url.includes("token="), false);
    assert.deepEqual(syncPlan.protocols, [RELAY_WS_SUBPROTOCOL, `${RELAY_WS_AUTH_SUBPROTOCOL_PREFIX}${token}`]);
    assert.equal(syncPlan.authMode, "token_subprotocol");

    // Modern Relay returning 200 on POST /v1/auth/stream-ticket -> clean URL + herdr-ticket.<hst_...>.
    const calls: Array<{ url: string; auth?: string; body?: string }> = [];
    const modernFetch: typeof fetch = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), auth: headers.Authorization, body: String(init?.body ?? "") });
      return new Response(
        JSON.stringify({ ticket: "hst_freshTicket001", expiresAt: Date.now() + 30_000, ttlMs: 30_000, scope: "notify" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const modernPlan = await resolveAsyncWsConnectPlan(server, "/v1/notify?since=42", token, "notify", {
      fetchImpl: modernFetch,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `https://pocket.example.com/pocket${RELAY_STREAM_TICKET_PATH}`);
    assert.equal(calls[0]!.auth, `Bearer ${token}`);
    assert.equal(calls[0]!.body, JSON.stringify({ scope: "notify" }));
    assert.equal(modernPlan.url, "wss://pocket.example.com/pocket/v1/notify?since=42");
    assert.equal(modernPlan.url.includes("token="), false);
    assert.equal(modernPlan.url.includes("ticket="), false);
    assert.deepEqual(modernPlan.protocols, [RELAY_WS_SUBPROTOCOL, `${RELAY_WS_TICKET_SUBPROTOCOL_PREFIX}hst_freshTicket001`]);
    assert.equal(modernPlan.authMode, "ticket_subprotocol");

    // Unauthorized (401) returns unauthorized without putting token into URL query.
    const unauthPlan = await resolveAsyncWsConnectPlan(server, "/v1/ws", token, "ws", {
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    });
    assert.equal(unauthPlan.unauthorized, true);
    assert.equal(unauthPlan.url.includes("token="), false);

    // Transient network failure keeps clean URL + subprotocol (no query downgrade).
    const netErrPlan = await resolveAsyncWsConnectPlan(server, "/v1/ws", token, "ws", {
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    });
    assert.equal(netErrPlan.url.includes("token="), false);
    assert.equal(netErrPlan.authMode, "token_subprotocol");

    // Legacy Relay (<= beta.29) returning 404 caches legacy mode and falls back to ?token=.
    const legacyServer = "https://legacy.pocket.example.com";
    const legacyTicketRes = await requestRelayStreamTicket(legacyServer, token, "ws", {
      fetchImpl: async () => new Response("not found", { status: 404 }),
    });
    assert.deepEqual(legacyTicketRes, { ok: false, reason: "legacy_unsupported", status: 404 });
    assert.equal(isServerMarkedLegacyWsAuth(legacyServer), true);
    const legacyPlan = buildSyncWsConnectPlan(legacyServer, "/v1/ws", token);
    assert.equal(legacyPlan.authMode, "legacy_query");
    assert.equal(legacyPlan.url, `wss://legacy.pocket.example.com/v1/ws?token=${encodeURIComponent(token)}`);

    resetRelayWsAuthStateForTest();
  });

  test("M-03: formatOptionalMs eliminates all n/ams strings and global error listeners log strictly once", () => {
    assert.equal(formatOptionalMs(null), "n/a");
    assert.equal(formatOptionalMs(undefined), "n/a");
    assert.equal(formatOptionalMs(Number.NaN), "n/a");
    assert.equal(formatOptionalMs(12.6), "13ms");
    assert.equal(formatOptionalMs(0), "0ms");

    // Source-level ratchet: zero `${... ?? "n/a"}ms` patterns may remain in desktop telemetry/link modules.
    for (const rel of ["../src/lib/perfTelemetry.ts", "../src/lib/relay.ts", "../src/lib/direct.ts"]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.equal(/\?\?\s*["']n\/a["']\s*\}ms/.test(src), false, `found malformed n/ams in ${rel}`);
    }

    // Deduplication test: bridge.ts + actionTelemetry.ts together log each window error & rejection ONCE.
    resetGlobalErrorDedupForTest();
    const winListeners = new Map<string, Array<(ev: unknown) => void>>();
    const docListeners = new Map<string, Array<(ev: unknown) => void>>();
    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevErrEvent = g.ErrorEvent;

    class MockErrorEvent {
      message: string;
      filename?: string;
      lineno?: number;
      colno?: number;
      error?: unknown;
      target: unknown;
      constructor(message: string, target?: unknown) {
        this.message = message;
        this.target = target;
      }
    }

    const fakeWin = {
      __TAURI_INTERNALS__: {},
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    };
    g.window = fakeWin;
    g.document = {
      visibilityState: "hidden",
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    };
    g.ErrorEvent = MockErrorEvent;

    let disposeAction: (() => void) | null = null;
    try {
      installErrorLogging();
      disposeAction = installGlobalActionTelemetry();
      const baseId = logStore.get().entries.at(-1)?.id ?? 0;

      const errEv = new MockErrorEvent("single uncaught boom", fakeWin);
      for (const fn of winListeners.get("error") ?? []) fn(errEv);

      const rejEv = { reason: new Error("single promise boom"), preventDefault() {} };
      for (const fn of winListeners.get("unhandledrejection") ?? []) fn(rejEv);

      const added = logStore.get().entries.filter((e) => e.id > baseId);
      const errLogs = added.filter((e) => e.msg.includes("single uncaught boom"));
      const rejLogs = added.filter((e) => e.msg.includes("single promise boom"));
      assert.equal(errLogs.length, 1, `expected 1 error log, got ${errLogs.length}`);
      assert.equal(errLogs[0]!.scope, "app.error");
      assert.equal(rejLogs.length, 1, `expected 1 rejection log, got ${rejLogs.length}`);
      assert.equal(rejLogs[0]!.scope, "app.error");
      assert.equal(added.filter((e) => e.scope === "app.js").length, 0, "bridge must not double-write app.js");
    } finally {
      disposeAction?.();
      resetGlobalErrorDedupForTest();
      g.window = prevWin;
      g.document = prevDoc;
      if (prevErrEvent === undefined) delete g.ErrorEvent;
      else g.ErrorEvent = prevErrEvent;
    }
  });
});
