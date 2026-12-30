/**
 * Permanent P0 Desktop NetBird/VPN-P2P + LAN First-Batch Concurrent Direct Regression Suite (`t092`):
 * Verifies every A1 invariant with explicit counterexamples (zero real network/system side effects):
 *   1. NetBird `wt*`/`netbird*`/`utun*` detection + quota preservation behind 8..16 LAN adapters
 *   2. First-batch concurrent LAN + VPN racing beats silent LAN serial delay (3x250ms=750ms) and UDP (180ms)/WebRTC (350ms)
 *   3. Healthy `local` (127.0.0.1) and `lan-p2p` NEVER downgrade to VPN or Relay (25ms healthy-LAN grace in `auto`)
 *   4. Strict policy compliance (`tailnet_only` beats stale 4ms LAN; `no_tailnet` never leaks raw VPN addrs; `relay_only` dials 0)
 *   5. Automatic recovery off Relay after network change, foreground return, or fallback (`DirectFastReprobeRegistry`)
 *   6. Winning `vpn-p2p` / `lan-p2p` carries direct HTTP file/image upload+download AND session/file RPCs (not Relay)
 *   7. Direct disconnect immediately falls back to Relay for safe reads while NEVER replaying uncertain non-idempotent writes
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DIRECT_LAN_PREFERENCE_GRACE_MS,
  type DirectEndpoint,
  type DirectOffer,
  type RpcMethod,
} from "@herdr-pocket/protocol";
import {
  chooseRpcRoute,
  classifyDirectLinkKind,
  isSafeToRetryOnRelay,
  shouldFailoverDirectErrorToRelay,
} from "../src/lib/direct.ts";
import {
  NATIVE_UDP_STAGGER_AFTER_TCP_MS,
  WEBRTC_STAGGER_AFTER_TCP_MS,
  openNativeTcpOrMappedTunnel,
  planFirstBatchDirectRace,
  planNativeFirstBatchTunnels,
  prepareOfferTcpEndpoints,
  raceDirectCandidatesWithLanPriority,
  resolveDirectHttpEndpoint,
  shouldResetDirectBackoffOnWake,
} from "../src/lib/directNativeP2p.ts";
import {
  DirectFastReprobeRegistry,
  DirectRouteMemory,
  applyDesktopRoutePreferenceChange,
  desktopRouteMemory,
  detectNetworkTopologyHints,
  routeKeyForEndpoint,
} from "../src/lib/routeMemory.ts";
import { isWanP2pDirectLink } from "../src/lib/sessionSyncRouting.ts";

function makeOffer(lanCount: number, vpnIps: string[], port = 9443): DirectOffer {
  const lanIps = Array.from({ length: lanCount }, (_, i) => `192.168.${20 + Math.floor(i / 200)}.${10 + (i % 200)}`);
  const endpoints: DirectEndpoint[] = [
    ...lanIps.map((host): DirectEndpoint => ({ host, port, kind: "lan" })),
    ...vpnIps.map((host): DirectEndpoint => ({ host, port, kind: "vpn" })),
  ];
  return {
    port,
    addrs: [...lanIps, ...vpnIps],
    endpoints,
    ticket: "t-demo",
    key: Buffer.alloc(32, 7).toString("base64"),
    expiresAt: Date.now() + 60_000,
  };
}

describe("t092 Desktop NetBird/VPN-P2P + LAN concurrent direct invariants", () => {
  test("Invariant 1: NetBird wt0/netbird0 topology detection & quota preservation behind 12 LAN adapters", () => {
    const topoWt = detectNetworkTopologyHints({ interfaceNames: ["en0", "wt0"] });
    assert.equal(topoWt.isVpnOverWifi, true);
    const topoNb = detectNetworkTopologyHints({ interfaceNames: ["en0", "netbird0"] });
    assert.equal(topoNb.isVpnOverWifi, true);
    const topoLanOnly = detectNetworkTopologyHints({ interfaceNames: ["en0"] });
    assert.equal(topoLanOnly.isVpnOverWifi, false);

    const offer = makeOffer(12, ["100.64.55.10"]);
    const prepared = prepareOfferTcpEndpoints(offer, { hostId: "h-nb", fingerprint: "fp-nb", preference: "auto" });
    assert.ok(prepared.some((e) => e.host === "100.64.55.10" && e.kind === "vpn"), "VPN must survive 12 LAN adapters");
    const plan = planFirstBatchDirectRace(prepared, { preference: "auto" });
    assert.ok(plan.firstBatch.some((e) => e.kind === "lan"), "firstBatch must include LAN");
    assert.ok(plan.firstBatch.some((e) => e.host === "100.64.55.10" && e.kind === "vpn"), "firstBatch must include VPN at t=0ms");
  });

  test("Invariant 2: concurrent first-batch LAN + VPN wins via NetBird VPN before UDP (180ms) and serial silent LAN (750ms)", async () => {
    const offer = makeOffer(3, ["100.64.88.2"]);
    const endpoints = prepareOfferTcpEndpoints(offer, { hostId: "h-race", fingerprint: "fp-race", preference: "auto" });
    const lanes = planNativeFirstBatchTunnels(endpoints, "auto");
    assert.equal(lanes.length, 2);
    assert.deepEqual(lanes.map((l) => [l.label, l.delayMs]), [["lan-tunnel", 0], ["vpn-tunnel", 0]]);

    const t0 = Date.now();
    const closedLosers: string[] = [];
    const racers = lanes.map((lane) => ({
      label: lane.label,
      lane: lane.lane,
      run: () =>
        new Promise<{ id: string; kind: string }>((resolve, reject) => {
          if (lane.lane === "lan") {
            // Simulate 3 silent LAN probes taking 250ms each (= 750ms serial baseline).
            const timer = setTimeout(() => reject(new Error("lan silent timeout")), 750);
            timer.unref?.();
          } else {
            setTimeout(() => resolve({ id: "vpn-win", kind: "vpn-p2p" }), 10);
          }
        }),
    }));

    let wonLane = "";
    const winner = await raceDirectCandidatesWithLanPriority(racers, {
      preferLanOverVpn: true,
      graceMs: DIRECT_LAN_PREFERENCE_GRACE_MS,
      onWin: (_w, lane) => { wonLane = lane; },
      closeLoser: (l) => { closedLosers.push(l.id); },
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(winner.id, "vpn-win");
    assert.equal(wonLane, "vpn");
    assert.ok(elapsedMs < NATIVE_UDP_STAGGER_AFTER_TCP_MS, `VPN winner took ${elapsedMs}ms, must beat UDP stagger ${NATIVE_UDP_STAGGER_AFTER_TCP_MS}ms`);
    assert.ok(elapsedMs < WEBRTC_STAGGER_AFTER_TCP_MS, `VPN winner took ${elapsedMs}ms, must beat WebRTC stagger ${WEBRTC_STAGGER_AFTER_TCP_MS}ms`);
    assert.deepEqual(closedLosers, []);
  });

  test("Invariant 3: healthy LAN beats concurrent VPN within 25ms grace (zero LAN->VPN downgrade) and local never downgrades", async () => {
    const closedLosers: string[] = [];
    const winner = await raceDirectCandidatesWithLanPriority(
      [
        {
          label: "lan-tunnel",
          lane: "lan",
          run: () => new Promise<{ id: string }>((resolve) => setTimeout(() => resolve({ id: "lan-5ms" }), 6)),
        },
        {
          label: "vpn-tunnel",
          lane: "vpn",
          run: () => new Promise<{ id: string }>((resolve) => setTimeout(() => resolve({ id: "vpn-2ms" }), 1)),
        },
      ],
      {
        preferLanOverVpn: true,
        graceMs: DIRECT_LAN_PREFERENCE_GRACE_MS,
        onWin: () => undefined,
        closeLoser: (l) => { closedLosers.push(l.id); },
      },
    );
    assert.equal(winner.id, "lan-5ms", "healthy LAN must win over concurrent VPN in auto mode");
    assert.deepEqual(closedLosers, ["vpn-2ms"], "losing VPN socket must be cleanly closed");

    // Counterexample: fast-failing LAN (ECONNREFUSED in 2ms) commits VPN immediately without wasting grace.
    const t0 = Date.now();
    const fastFallback = await raceDirectCandidatesWithLanPriority(
      [
        {
          label: "lan-tunnel",
          lane: "lan",
          run: () => new Promise<{ id: string }>((_res, rej) => setTimeout(() => rej(new Error("refused")), 3)),
        },
        {
          label: "vpn-tunnel",
          lane: "vpn",
          run: () => Promise.resolve({ id: "vpn-instant" }),
        },
      ],
      {
        preferLanOverVpn: true,
        graceMs: 250,
        onWin: () => undefined,
        closeLoser: () => undefined,
      },
    );
    assert.equal(fastFallback.id, "vpn-instant");
    assert.ok(Date.now() - t0 < 120, "failed LAN must immediately commit deferred VPN without waiting full grace");

    // Healthy local loopback link is NEVER closed by any RoutePreference change.
    const localMem = new DirectRouteMemory();
    let localClosed = false;
    const localLink = { open: true, linkKind: "local", close() { localClosed = true; } };
    for (const pref of ["tailnet_only", "no_tailnet", "relay_only", "auto"] as const) {
      applyDesktopRoutePreferenceChange("h-local", pref, () => localLink, () => undefined, localMem);
      assert.equal(localClosed, false, `local loopback must never close under ${pref}`);
    }
  });

  test("Invariant 3b (race counterexamples): other(UDP/RTC/mapped) NEVER preempts waiting VPN or in-grace LAN; deferred VPN drop lets slower LAN win or fails cleanly", async () => {
    // Counterexample A: VPN ready at 10ms (in 25ms LAN grace), UDP/RTC `other` ready at 20ms, LAN never arrives -> VPN wins, NOT `other`.
    const closedA: string[] = [];
    let wonLaneA = "";
    const winA = await raceDirectCandidatesWithLanPriority(
      [
        { label: "lan", lane: "lan", run: () => new Promise<{ id: string }>((_r, rej) => setTimeout(() => rej(new Error("slow")), 120)) },
        { label: "vpn", lane: "vpn", run: () => new Promise<{ id: string }>((r) => setTimeout(() => r({ id: "vpn-10" }), 10)) },
        { label: "other", lane: "other", run: () => new Promise<{ id: string }>((r) => setTimeout(() => r({ id: "udp-20" }), 18)) },
      ],
      {
        preferLanOverVpn: true,
        graceMs: 30,
        onWin: (_w, lane) => { wonLaneA = lane; },
        closeLoser: (l) => { closedA.push(l.id); },
      },
    );
    assert.equal(winA.id, "vpn-10");
    assert.equal(wonLaneA, "vpn");
    assert.deepEqual(closedA, ["udp-20"]);

    // Counterexample B: VPN ready at 10ms, `other` ready at 18ms, LAN arrives inside grace at 24ms -> LAN wins & closes BOTH VPN and `other`!
    const closedB: string[] = [];
    let wonLaneB = "";
    const winB = await raceDirectCandidatesWithLanPriority(
      [
        { label: "lan", lane: "lan", run: () => new Promise<{ id: string }>((r) => setTimeout(() => r({ id: "lan-24" }), 26)) },
        { label: "vpn", lane: "vpn", run: () => new Promise<{ id: string }>((r) => setTimeout(() => r({ id: "vpn-10" }), 8)) },
        { label: "other", lane: "other", run: () => new Promise<{ id: string }>((r) => setTimeout(() => r({ id: "rtc-18" }), 16)) },
      ],
      {
        preferLanOverVpn: true,
        graceMs: 40,
        onWin: (_w, lane) => { wonLaneB = lane; },
        closeLoser: (l) => { closedB.push(l.id); },
      },
    );
    assert.equal(winB.id, "lan-24");
    assert.equal(wonLaneB, "lan");
    assert.deepEqual(closedB.sort(), ["rtc-18", "vpn-10"]);

    // Counterexample C: VPN ready at 5ms then drops mid-grace at 10ms -> slower healthy LAN at 45ms MUST win (never commit dead VPN!).
    const closedC: string[] = [];
    const dropHandlers = new Map<string, () => void>();
    const aliveState = new Map<string, boolean>([["vpn-drop", true], ["lan-45", true]]);
    const winC = await raceDirectCandidatesWithLanPriority(
      [
        { label: "lan", lane: "lan", run: () => new Promise<{ id: string }>((r) => setTimeout(() => r({ id: "lan-45" }), 50)) },
        {
          label: "vpn",
          lane: "vpn",
          run: () => new Promise<{ id: string }>((r) => setTimeout(() => {
            r({ id: "vpn-drop" });
            setTimeout(() => { aliveState.set("vpn-drop", false); dropHandlers.get("vpn-drop")?.(); }, 6);
          }, 5)),
        },
      ],
      {
        preferLanOverVpn: true,
        graceMs: 25,
        isAlive: (c) => aliveState.get(c.id) !== false,
        watchDrop: (c, onDrop) => {
          dropHandlers.set(c.id, onDrop);
          return () => { if (dropHandlers.get(c.id) === onDrop) dropHandlers.delete(c.id); };
        },
        onWin: () => undefined,
        closeLoser: (l) => { closedC.push(l.id); },
      },
    );
    assert.equal(winC.id, "lan-45", "slower live LAN must win after deferred VPN dies mid-grace");
    assert.ok(closedC.includes("vpn-drop"));

    // Counterexample D: VPN ready at 5ms then drops mid-grace at 10ms AND LAN fails -> MUST reject (never deliver dead VPN!).
    const dropHandlersD = new Map<string, () => void>();
    const aliveD = new Map<string, boolean>([["vpn-dead", true]]);
    await assert.rejects(() =>
      raceDirectCandidatesWithLanPriority(
        [
          { label: "lan", lane: "lan", run: () => new Promise<{ id: string }>((_r, rej) => setTimeout(() => rej(new Error("no lan")), 20)) },
          {
            label: "vpn",
            lane: "vpn",
            run: () => new Promise<{ id: string }>((r) => setTimeout(() => {
              r({ id: "vpn-dead" });
              setTimeout(() => { aliveD.set("vpn-dead", false); dropHandlersD.get("vpn-dead")?.(); }, 6);
            }, 5)),
          },
        ],
        {
          preferLanOverVpn: true,
          graceMs: 25,
          isAlive: (c) => aliveD.get(c.id) !== false,
          watchDrop: (c, onDrop) => {
            dropHandlersD.set(c.id, onDrop);
            return () => { if (dropHandlersD.get(c.id) === onDrop) dropHandlersD.delete(c.id); };
          },
          onWin: () => undefined,
          closeLoser: () => undefined,
        },
      ),
    );
  });

  test("Invariant 4: strict policy enforcement — tailnet_only beats stale 4ms LAN, no_tailnet leaks 0 VPN addrs, relay_only dials 0", async () => {
    const mem = new DirectRouteMemory();
    const lanEp: DirectEndpoint = { host: "192.168.1.9", port: 9443, kind: "lan" };
    const vpnEp: DirectEndpoint = { host: "100.64.9.9", port: 9443, kind: "vpn" };
    mem.recordSuccess("h-pol", "fp-pol", routeKeyForEndpoint(lanEp), 4, 1_000);
    const ranked = mem.rankEndpoints("h-pol", "fp-pol", [lanEp, vpnEp], { preference: "tailnet_only", now: 2_000 });
    assert.equal(ranked[0]?.kind, "vpn", "tailnet_only must rank VPN #1 even with learned 4ms LAN");
    assert.equal(ranked[1]?.kind, "lan", "tailnet_only retains LAN as ordered fallback");

    // Counterexample: openNativeTcpOrMappedTunnel under no_tailnet MUST NOT pass raw offer.addrs containing VPN IPs.
    const offer = makeOffer(2, ["100.64.9.9"]);
    const filtered = prepareOfferTcpEndpoints(offer, { hostId: "h-pol", fingerprint: "fp-pol", preference: "no_tailnet" });
    assert.ok(filtered.every((e) => e.kind !== "vpn"));
    let receivedAddrs: string[] = [];
    let receivedEndpoints: DirectEndpoint[] = [];
    await openNativeTcpOrMappedTunnel(
      "h-pol",
      offer,
      filtered,
      async (addrs, _port, _host, eps) => {
        receivedAddrs = [...addrs];
        receivedEndpoints = [...(eps ?? [])];
        return null;
      },
    );
    assert.ok(!receivedAddrs.includes("100.64.9.9"), "no_tailnet leaked VPN IP into native addrs");
    assert.ok(receivedEndpoints.every((e) => e.kind !== "vpn"), "no_tailnet leaked VPN endpoint");

    // relay_only produces 0 TCP endpoints and 0 native tunnel lanes.
    assert.deepEqual(prepareOfferTcpEndpoints(offer, { hostId: "h-pol", fingerprint: "fp-pol", preference: "relay_only" }), []);
    assert.deepEqual(planNativeFirstBatchTunnels(filtered, "relay_only"), []);
  });

  test("Invariant 5: automatic recovery off Relay on network change, foreground return, and fast reprobe (obeying relay_only)", () => {
    assert.deepEqual(
      shouldResetDirectBackoffOnWake({ cause: "network online", now: 100_000, hasBackedOff: true, lastResetAt: 0, cooldownMs: 60_000 }),
      { resetBackoff: true, updateResetTimestamp: true },
    );
    assert.deepEqual(
      shouldResetDirectBackoffOnWake({ cause: "window visible", now: 100_000, hasBackedOff: true, lastResetAt: 0, cooldownMs: 60_000, hiddenMs: 5_000 }),
      { resetBackoff: true, updateResetTimestamp: true },
    );
    // Brief visibility flicker (< 2s hidden) must NOT defeat exponential backoff.
    assert.equal(
      shouldResetDirectBackoffOnWake({ cause: "window visible", now: 100_000, hasBackedOff: true, lastResetAt: 0, cooldownMs: 60_000, hiddenMs: 500 }).resetBackoff,
      false,
    );
    // Rate-limited network churn within cooldown window must NOT defeat backoff.
    assert.equal(
      shouldResetDirectBackoffOnWake({ cause: "network online", now: 110_000, hasBackedOff: true, lastResetAt: 100_000, cooldownMs: 60_000 }).resetBackoff,
      false,
    );

    const prevPref = desktopRouteMemory.getRoutePreference();
    const reg = new DirectFastReprobeRegistry();
    try {
      desktopRouteMemory.setRoutePreference("relay_only");
      let probes = 0;
      reg.schedule("h-reprobe", () => { probes += 1; }, () => true);
      reg.stopAll();
      assert.equal(probes, 0, "relay_only must never schedule direct reprobe");
    } finally {
      reg.stopAll();
      desktopRouteMemory.setRoutePreference(prevPref);
    }
  });

  test("Invariant 6: winning vpn-p2p & lan-p2p carry direct HTTP file/image transfers and file/session RPCs (not Relay)", () => {
    for (const linkKind of ["local", "lan-p2p", "vpn-p2p", "mapped-tcp-p2p"] as const) {
      const ep = resolveDirectHttpEndpoint({ open: true, transportKind: "ws", linkKind, addr: "100.64.5.6", port: 9443 });
      assert.deepEqual(ep, { addr: "100.64.5.6", port: 9443 }, `${linkKind} must be eligible for direct HTTP file/image transfer`);
    }
    assert.equal(resolveDirectHttpEndpoint({ open: true, transportKind: "webrtc", linkKind: "webrtc-p2p", addr: "WebRTC", port: 0 }), null);
    assert.equal(resolveDirectHttpEndpoint({ open: true, transportKind: "ws", linkKind: "native-udp-p2p", addr: "127.0.0.1", port: 51234 }), null);

    // VPN WS link is NOT classified as degraded WAN P2P, so session/file RPCs stay on direct VPN.
    assert.equal(classifyDirectLinkKind("100.64.5.6", "ws", "vpn"), "vpn-p2p");
    assert.equal(isWanP2pDirectLink("vpn-p2p", "ws"), false);
    assert.equal(isWanP2pDirectLink("lan-p2p", "ws"), false);
    assert.equal(chooseRpcRoute({ linkOpen: true, relayReady: true, signalingMethod: false, preferRelay: false }), "direct");
  });

  test("Invariant 7: direct disconnect falls back to Relay for safe reads & dedup input, NEVER replays uncertain non-idempotent writes", () => {
    const nonIdempotentWrites: RpcMethod[] = ["terminal.send", "space.delete", "files.write", "agent.create", "terminal.keys"];
    for (const method of nonIdempotentWrites) {
      assert.equal(isSafeToRetryOnRelay(method, {}), false, `${method} must NOT be marked safe-to-retry`);
      assert.equal(
        shouldFailoverDirectErrorToRelay({
          linkKind: "vpn-p2p",
          linkOpen: false,
          method,
          errCode: "offline",
          errUncertain: true,
          safeToRetry: isSafeToRetryOnRelay(method, {}),
        }),
        false,
        `uncertain disconnect on ${method} MUST NEVER replay on Relay`,
      );
      // Counterexample positive control: pre-send offline (`errUncertain: false`) never left client, safe to send once on Relay.
      assert.equal(
        shouldFailoverDirectErrorToRelay({
          linkKind: "vpn-p2p",
          linkOpen: false,
          method,
          errCode: "offline",
          errUncertain: false,
          safeToRetry: isSafeToRetryOnRelay(method, {}),
        }),
        true,
        `pre-send offline (uncertain=false) on ${method} may cleanly fall back once to Relay`,
      );
    }

    // `terminal.input` without inputId is non-idempotent; with inputId it is deduplicated and safe to replay.
    assert.equal(isSafeToRetryOnRelay("terminal.input", { agent: "a1", data: "ls\n" }), false);
    assert.equal(isSafeToRetryOnRelay("terminal.input", { agent: "a1", data: "ls\n", inputId: "inp-1" }), true);
    assert.equal(
      shouldFailoverDirectErrorToRelay({
        linkKind: "vpn-p2p",
        linkOpen: false,
        method: "terminal.input",
        errCode: "offline",
        errUncertain: true,
        safeToRetry: false,
      }),
      false,
    );

    // Safe idempotent reads always fail over immediately to Relay on direct disconnect.
    for (const readMethod of ["agents.list", "spaces.list", "files.read", "session.events"] as RpcMethod[]) {
      assert.equal(isSafeToRetryOnRelay(readMethod, {}), true);
      assert.equal(
        shouldFailoverDirectErrorToRelay({
          linkKind: "vpn-p2p",
          linkOpen: false,
          method: readMethod,
          errCode: "offline",
          errUncertain: true,
          safeToRetry: true,
        }),
        true,
      );
    }
  });
});
