import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RpcMethod } from "@herdr-pocket/protocol";
import {
  WEBRTC_FAST_LANE_METHODS,
  WEBRTC_LONG_SERVER_METHODS,
  WS_BIDIRECTIONAL_STALE_MS,
  WS_LONG_RPC_HEALTHY_BUFFER_BYTES,
  isWebRtcInteractiveInputMethod,
  shouldFailoverDirectErrorToRelay,
  shouldSkipWsStallPenaltyForLongRpc,
} from "../src/lib/direct.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

const LOCAL_HEAVY_READ_METHODS: RpcMethod[] = [
  "agent.runtime",
  "agent.usage",
  "agent.commands",
  "session.events",
  "session.children",
  "spaces.list",
  "host.usage",
  "agent.models",
];

test("LOOPBACK-STALL-01: healthy 127.0.0.1 loopback & WS links never suffer false stall eviction on slow backend read RPCs", () => {
  for (const method of LOCAL_HEAVY_READ_METHODS) {
    assert.equal(WEBRTC_LONG_SERVER_METHODS.has(method), true, `${method} must be classified as long server RPC`);
  }
  // agent.runtime stays on hp-fast for WebRTC routing without triggering interactive 1.8s eviction
  assert.equal(WEBRTC_FAST_LANE_METHODS.has("agent.runtime"), true);
  assert.equal(isWebRtcInteractiveInputMethod("agent.runtime"), false);

  const healthyLoopback = {
    transportKind: "ws" as const,
    linkKind: "local" as const,
    method: "agent.runtime" as RpcMethod,
    wsOpen: true,
    missedPongs: 0,
    bufferedBytes: 0,
    startedAt: 1_000_000,
    firedAt: 1_008_000,
    lastBidirectionalRxAt: 1_006_000,
    lastRealBidirectionalRxAt: 1_005_000,
    lastPongAt: 1_006_000,
  };

  for (const method of LOCAL_HEAVY_READ_METHODS) {
    assert.equal(
      shouldSkipWsStallPenaltyForLongRpc({ ...healthyLoopback, method }),
      true,
      `healthy 127.0.0.1 loopback must not evict on slow ${method}`,
    );
  }

  // Healthy LAN WS link with fresh pong also keeps open on slow backend read
  assert.equal(
    shouldSkipWsStallPenaltyForLongRpc({ ...healthyLoopback, linkKind: "lan", method: "agent.usage" }),
    true,
  );

  // Interactive writes/input MUST never skip stall detection
  for (const interactive of ["terminal.send", "terminal.input", "terminal.keys", "terminal.interrupt", "portal.list"] as RpcMethod[]) {
    assert.equal(
      shouldSkipWsStallPenaltyForLongRpc({ ...healthyLoopback, method: interactive }),
      false,
      `interactive/probe method ${interactive} must keep strict stall detection`,
    );
  }

  // Genuine socket stalls / closures / missed pongs / congestion MUST still trigger eviction
  assert.equal(shouldSkipWsStallPenaltyForLongRpc({ ...healthyLoopback, wsOpen: false }), false);
  assert.equal(shouldSkipWsStallPenaltyForLongRpc({ ...healthyLoopback, missedPongs: 1 }), false);
  assert.equal(
    shouldSkipWsStallPenaltyForLongRpc({
      ...healthyLoopback,
      bufferedBytes: WS_LONG_RPC_HEALTHY_BUFFER_BYTES + 1,
    }),
    false,
  );
  assert.equal(
    shouldSkipWsStallPenaltyForLongRpc({
      ...healthyLoopback,
      lastBidirectionalRxAt: healthyLoopback.firedAt - WS_BIDIRECTIONAL_STALE_MS - 1,
      lastPongAt: healthyLoopback.firedAt - WS_BIDIRECTIONAL_STALE_MS - 1,
    }),
    false,
  );
  assert.equal(shouldSkipWsStallPenaltyForLongRpc({ ...healthyLoopback, transportKind: "webrtc" }), false);
  // Zombie loopback socket with zero pong and zero real bidirectional RPC replies MUST still evict
  assert.equal(
    shouldSkipWsStallPenaltyForLongRpc({
      ...healthyLoopback,
      lastPongAt: 0,
      lastRealBidirectionalRxAt: 0,
    }),
    false,
  );

  // High-load storm test: 1,000 concurrent/burst read timeouts across 24h uptime on healthy loopback
  // produce 0 false evictions, while injected missedPong or socket close immediately detects stall.
  let falseEvictions = 0;
  for (let i = 0; i < 1_000; i += 1) {
    const t0 = 1_700_000_000_000 + i * 86_400;
    const method = LOCAL_HEAVY_READ_METHODS[i % LOCAL_HEAVY_READ_METHODS.length]!;
    const skip = shouldSkipWsStallPenaltyForLongRpc({
      transportKind: "ws",
      linkKind: "local",
      method,
      wsOpen: true,
      missedPongs: 0,
      bufferedBytes: i % 1024,
      startedAt: t0,
      firedAt: t0 + 8_000,
      lastBidirectionalRxAt: t0 + 6_500,
      lastRealBidirectionalRxAt: t0 + 4_000,
      lastPongAt: t0 + 6_500,
    });
    if (!skip) falseEvictions += 1;
  }
  assert.equal(falseEvictions, 0, "1,000 slow read timeouts on healthy loopback must produce 0 false evictions");
});

test("LOOPBACK-STALL-02: slow read timeouts on an open local loopback link never amplify via remote Relay", () => {
  // Open 127.0.0.1 loopback + timeout on heavy backend read -> do NOT duplicate over remote Relay
  for (const method of LOCAL_HEAVY_READ_METHODS) {
    assert.equal(
      shouldFailoverDirectErrorToRelay({
        linkKind: "local",
        linkOpen: true,
        method,
        errCode: "timeout",
        errUncertain: true,
        safeToRetry: true,
      }),
      false,
      `open loopback timeout on ${method} must not self-DDoS local hostd through remote Relay`,
    );
  }

  // When loopback actually closes or drops offline -> DO fail over cleanly
  assert.equal(
    shouldFailoverDirectErrorToRelay({
      linkKind: "local",
      linkOpen: false,
      method: "session.events",
      errCode: "timeout",
      errUncertain: true,
      safeToRetry: true,
    }),
    true,
  );
  assert.equal(
    shouldFailoverDirectErrorToRelay({
      linkKind: "local",
      linkOpen: true,
      method: "session.events",
      errCode: "offline",
      errUncertain: true,
      safeToRetry: true,
    }),
    true,
  );

  // Remote direct links (LAN / WebRTC) retain Relay failover for safe read timeouts
  for (const linkKind of ["lan", "webrtc"] as const) {
    assert.equal(
      shouldFailoverDirectErrorToRelay({
        linkKind,
        linkOpen: true,
        method: "session.events",
        errCode: "timeout",
        errUncertain: true,
        safeToRetry: true,
      }),
      true,
    );
  }

  // Interactive writes: only fail over if guaranteed unsent (errUncertain === false)
  assert.equal(
    shouldFailoverDirectErrorToRelay({
      linkKind: "local",
      linkOpen: true,
      method: "terminal.send",
      errCode: "timeout",
      errUncertain: true,
      safeToRetry: false,
    }),
    false,
  );
  assert.equal(
    shouldFailoverDirectErrorToRelay({
      linkKind: "local",
      linkOpen: true,
      method: "terminal.send",
      errCode: "offline",
      errUncertain: false,
      safeToRetry: false,
    }),
    true,
  );
});

test("AUTOFILL-VOID-01: loadOlderEvents flushes each autoFill page incrementally inside the burst loop and direct/relay wire guards", () => {
  const agentsViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8");
  const loadOlderStart = agentsViewSrc.indexOf("const loadOlderEvents = useCallback(");
  assert.ok(loadOlderStart > 0, "loadOlderEvents must exist in AgentsView.tsx");
  const loadOlderBody = agentsViewSrc.slice(loadOlderStart, loadOlderStart + 4800);
  const loopIdx =
    loadOlderBody.indexOf("for (let page = 0; page < maxBurstPages") >= 0
      ? loadOlderBody.indexOf("for (let page = 0; page < maxBurstPages")
      : loadOlderBody.indexOf("while (curCursor && loadedPages < maxBurstPages");
  const setEventsIdx = loadOlderBody.indexOf("setEventsState((prev) =>");
  const breakIdx = loadOlderBody.indexOf("if (!isAutoFill || !curCursor || foldConvEvents(accumulated");
  assert.ok(loopIdx > 0 && setEventsIdx > loopIdx && setEventsIdx < breakIdx,
    "loadOlderEvents must flush setEventsState incrementally inside the burst loop before looping to the next page");

  const directSrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/direct.ts"), "utf8");
  const relaySrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/relay.ts"), "utf8");
  assert.match(directSrc, /shouldSkipWsStallPenaltyForLongRpc\(/);
  assert.match(relaySrc, /shouldFailoverDirectErrorToRelay\(/);
});
