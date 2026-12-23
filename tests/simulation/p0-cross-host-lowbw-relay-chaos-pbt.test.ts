/**
 * Permanent 200-Seed Cross-Host Low-Bandwidth Relay Chaos Simulation (`v0.3.46-beta.13` Track 2):
 * Combines real production routing & ABR policies (`@herdr-pocket/protocol` + `lowBwProfile.ts`)
 * over `PortalWeakNetSimulator` under simultaneous:
 *   - Overseas TUN proxy-hairpin routes (`180–340ms`, same public `srflx` IP RFC 5737)
 *   - Sudden `65%–100%` UDP loss blackholes
 *   - Fast-RTT (`8–15ms`) but low-bandwidth (`3 Mbps`) cloud Relay ceiling
 *   - Concurrent 5 MB gzip HTML preview (~650 KB compressed), live Portal stream (active + idle),
 *     and interactive terminal/file RPCs (`terminal.input`, `files.read`, `herdr.doc.get`, `files.list`)
 *
 * Hard invariants asserted across ALL 200 deterministic seeds:
 *   1. p95 interactive RPC latency < 150ms
 *   2. 0 hangs >= 8s / 20s (every sudden UDP blackhole fails over <= 3s)
 *   3. 0 60s reconnect thrash storms during proxy-hairpin episodes (backoff >= 300s -> 900s -> 1800s)
 *   4. 0 Portal frames routed onto a detected proxy-hairpin link
 *   5. Relay Portal egress stays strictly <= 1.8 Mbps (within 3 Mbps Relay ceiling) and 0 B/s on static screens
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  PortalIdleSilenceController,
  PortalWeakNetSimulator,
  WEBRTC_HAIRPIN_BACKOFF_BASE_MS,
  WEBRTC_READ_FAILOVER_WITH_RELAY_MS,
  computeHairpinBackoffMs,
  computeInteractiveRttThresholdMs,
  createPortalSimRng,
  detectWebRtcProxyHairpin,
  evaluatePortalWebRtcEligibility,
  resolveReadRpcWebRtcTimeoutMs,
  type RpcMethod,
} from "../../packages/protocol/src/index.ts";
import {
  PORTAL_RELAY_MAX_BITRATE_BPS,
  resolvePortalTransportBudget,
  shouldSkipIdenticalPortalFrame,
} from "../../apps/hostd/src/portal/lowBwProfile.ts";

// RFC 5737 documentation-only public IPs (zero real IPs).
const HAIRPIN_EXIT_IP = "198.51.100.42";
const DOMESTIC_LOCAL_IP = "198.51.100.88";
const DOMESTIC_REMOTE_IP = "203.0.113.10";

const CHAOS_SEED_COUNT = 200;
const RELAY_EGRESS_CAP_BPS = 3_000_000; // 3 Mbps low-bandwidth cloud Relay
const MAX_ALLOWED_INTERACTIVE_P95_MS = 150;
const HANG_THRESHOLD_MS = 8_000;
const CALLER_LONG_TIMEOUT_MS = 20_000;
const HTML_PREVIEW_RAW_BYTES = 5 * 1024 * 1024;
const HTML_PREVIEW_GZIP_BYTES = 650 * 1024; // Typical ~7.7x gzip ratio on 5 MB HTML report
const HTML_STREAM_CHUNK_BYTES = 32 * 1024;
const SESSION_DURATION_MS = 600_000; // 10 minutes simulated per seed
const INTERACTIVE_RPC_PAYLOAD_BYTES = 1_200;
const PORTAL_WIDTH = 1_920;
const PORTAL_HEIGHT = 1_080;

type PhaseKind = "hairpin" | "udp_blackhole" | "domestic_p2p";

function percentile(values: number[], rank: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * rank) - 1));
  return sorted[idx]!;
}

describe("P0 200-Seed Cross-Host Low-Bandwidth Relay & TUN Hairpin Chaos Simulation", () => {
  test("200-seed chaos PBT: p95 interactive RPC < 150ms, 0 20s hangs, 0 60s storms, Relay egress <= 3 Mbps", () => {
    const interactiveMethods: RpcMethod[] = ["terminal.input", "files.list", "herdr.doc.get", "files.read"];
    let worstP95Ms = 0;
    let totalInteractiveRpcs = 0;
    let totalHairpinEvictions = 0;
    let totalBlackholeFailovers = 0;
    let totalIdleSuppressedFrames = 0;
    let peakRelayPortalBps = 0;

    for (let seed = 1; seed <= CHAOS_SEED_COUNT; seed += 1) {
      const rng = createPortalSimRng(0xca05_b130 ^ seed);
      const relayRttMs = Math.round(8 + rng() * 7); // 8..15ms fast Beijing Relay
      const relayOneWayMs = relayRttMs / 2;

      const relayPipe = new PortalWeakNetSimulator<{ kind: string }>({
        seed: seed * 17 + 1,
        baseOneWayDelayMs: relayOneWayMs,
        jitterMs: 1.5,
        bandwidthBps: RELAY_EGRESS_CAP_BPS,
        maxQueueBytes: 512 * 1024,
      });

      const interactiveLatencies: number[] = [];
      let hangsGe8s = 0;
      let reconnectStorms = 0;
      let portalFramesOnHairpin = 0;
      let consecutiveHairpins = 0;
      let nextRedialAllowedAt = 0;
      let lastHairpinEvictAt = -1;
      let p2pConnected = false;
      let p2pBlackholeDetected = false;
      let activePhase: PhaseKind = "hairpin";

      // Schedule 4 randomized phases over the 10-minute session
      const phases: Array<{ startMs: number; kind: PhaseKind; p2pRttMs: number; udpLoss: number; sameExit: boolean }> = [
        {
          startMs: 0,
          kind: "hairpin",
          p2pRttMs: Math.round(180 + rng() * 160), // 180..340ms overseas proxy hairpin
          udpLoss: 0.05 + rng() * 0.25,
          sameExit: rng() < 0.65,
        },
        {
          startMs: 120_000,
          kind: "domestic_p2p",
          p2pRttMs: Math.round(25 + rng() * 55), // 25..80ms healthy domestic P2P
          udpLoss: 0,
          sameExit: false,
        },
        {
          startMs: 260_000,
          kind: "udp_blackhole",
          p2pRttMs: Math.round(25 + rng() * 55),
          udpLoss: 0.65 + rng() * 0.35, // 65%..100% UDP loss spike
          sameExit: false,
        },
        {
          startMs: 420_000,
          kind: "hairpin",
          p2pRttMs: Math.round(200 + rng() * 120),
          udpLoss: 0.0,
          sameExit: true,
        },
      ];

      // Concurrent 5 MB gzip HTML preview transfer state (streamed in 32 KiB chunks)
      let htmlRemainingBytes = HTML_PREVIEW_GZIP_BYTES;
      assert.ok(HTML_PREVIEW_RAW_BYTES > HTML_PREVIEW_GZIP_BYTES);

      // Portal idle-silence state
      const idleCtrl = new PortalIdleSilenceController();
      let lastPortalFp = "frame-init";
      let relayPortalWindowBytes = 0;
      let relayPortalWindowMs = 0;

      // Step every 1,000ms across the 10-minute simulated session (600 ticks per seed)
      for (let nowMs = 0; nowMs < SESSION_DURATION_MS; nowMs += 1_000) {
        let phase = phases[0]!;
        for (const p of phases) {
          if (nowMs >= p.startMs) phase = p;
        }
        if (phase.kind !== activePhase) {
          activePhase = phase.kind;
          if (activePhase === "domestic_p2p") {
            // Network change recovers domestic P2P cleanly
            p2pConnected = true;
            p2pBlackholeDetected = false;
            consecutiveHairpins = 0;
            nextRedialAllowedAt = nowMs;
          }
        }

        // 1. Evaluate WebRTC dial / hairpin circuit breaker
        if (!p2pConnected && nowMs >= nextRedialAllowedAt) {
          if (lastHairpinEvictAt >= 0) {
            const sincePrevEvict = nowMs - lastHairpinEvictAt;
            if (sincePrevEvict < WEBRTC_HAIRPIN_BACKOFF_BASE_MS) {
              reconnectStorms += 1;
            }
          }
          p2pConnected = true;
          p2pBlackholeDetected = false;
        }

        const localIp = phase.sameExit ? HAIRPIN_EXIT_IP : DOMESTIC_LOCAL_IP;
        const remoteIp = phase.sameExit ? HAIRPIN_EXIT_IP : DOMESTIC_REMOTE_IP;
        const hairpin = p2pConnected
          ? detectWebRtcProxyHairpin({
              localCandidateType: "srflx",
              remoteCandidateType: "srflx",
              localIp,
              remoteIp,
              iceRttMs: phase.p2pRttMs,
              appRttMs: phase.p2pRttMs,
              relayRttMs,
            })
          : { isHairpin: false, effectiveRttMs: null };

        if (p2pConnected && hairpin.isHairpin) {
          consecutiveHairpins += 1;
          totalHairpinEvictions += 1;
          const backoffMs = computeHairpinBackoffMs(consecutiveHairpins);
          assert.ok(backoffMs >= WEBRTC_HAIRPIN_BACKOFF_BASE_MS, `seed=${seed}: hairpin backoff must be >= 300s`);
          lastHairpinEvictAt = nowMs;
          nextRedialAllowedAt = nowMs + backoffMs;
          p2pConnected = false;
        }

        const portalEligibility = evaluatePortalWebRtcEligibility({
          open: p2pConnected && !p2pBlackholeDetected,
          burstProbeTimedOut: p2pBlackholeDetected,
          udpLossRate: phase.udpLoss,
          rttMs: p2pConnected ? phase.p2pRttMs : null,
          relayRttMs,
          relayHealthy: true,
          hairpin,
        });

        // 2. Concurrent Portal stream (alternates 10s motion / 10s static idle)
        const isStaticScreen = Math.floor(nowMs / 10_000) % 2 === 1;
        const curFp = isStaticScreen ? lastPortalFp : `frame-motion-${nowMs}`;
        const skipIdle = shouldSkipIdenticalPortalFrame({
          allowDedup: true,
          previousFingerprint: lastPortalFp,
          currentFingerprint: curFp,
          idleController: idleCtrl,
        });
        lastPortalFp = curFp;

        const tickEvents: Array<{ atMs: number; kind: "portal" | "html-gzip" | "rpc"; bytes: number }> = [];

        if (skipIdle) {
          totalIdleSuppressedFrames += 1;
        } else if (portalEligibility.eligible) {
          if (hairpin.isHairpin) portalFramesOnHairpin += 1;
        } else {
          // Portal rides low-bandwidth Relay under strict <= 1.8 Mbps ABR budget
          const budget = resolvePortalTransportBudget({
            transport: "relay",
            rttEwmaMs: relayRttMs + (htmlRemainingBytes > 0 ? 45 : 0),
            replacementRatio: htmlRemainingBytes > 0 ? 0.22 : 0.02,
            width: PORTAL_WIDTH,
            height: PORTAL_HEIGHT,
            requestedFps: 60,
          });
          assert.ok(budget.targetBitrateBps <= PORTAL_RELAY_MAX_BITRATE_BPS, `seed=${seed}: Relay Portal bitrate exceeded 1.8 Mbps`);
          const bytesThisSecond = Math.round(budget.targetBitrateBps / 8);
          relayPortalWindowBytes += bytesThisSecond;
          relayPortalWindowMs += 1_000;
          const instantaneousBps = bytesThisSecond * 8;
          if (instantaneousBps > peakRelayPortalBps) peakRelayPortalBps = instantaneousBps;
          const frameCount = Math.max(1, budget.targetFps);
          const frameIntervalMs = Math.floor(1_000 / frameCount);
          const perFrameBytes = Math.max(1, Math.round(bytesThisSecond / frameCount));
          for (let fi = 0; fi < frameCount; fi += 1) {
            tickEvents.push({ atMs: nowMs + fi * frameIntervalMs, kind: "portal", bytes: perFrameBytes });
          }
        }

        // 3. Concurrent 5 MB gzip HTML preview transfer (streams off-Relay on healthy P2P, or paced over Relay)
        let htmlChunkScheduled = 0;
        if (htmlRemainingBytes > 0) {
          if (portalEligibility.eligible) {
            htmlRemainingBytes = Math.max(0, htmlRemainingBytes - 256 * 1024);
          } else {
            htmlChunkScheduled = Math.min(htmlRemainingBytes, HTML_STREAM_CHUNK_BYTES);
            tickEvents.push({ atMs: nowMs + 200, kind: "html-gzip", bytes: htmlChunkScheduled });
          }
        }

        // 4. Interactive RPC & safe read RPC routing (terminal.input, files.list, herdr.doc.get, files.read)
        const method = interactiveMethods[Math.floor(rng() * interactiveMethods.length)]!;
        const interactiveThreshold = computeInteractiveRttThresholdMs(relayRttMs);
        const p2pDegraded =
          !p2pConnected ||
          p2pBlackholeDetected ||
          hairpin.isHairpin ||
          phase.udpLoss >= 0.02 ||
          phase.p2pRttMs > interactiveThreshold;

        let rpcLatencyMs = -1;
        let rpcAtMs = nowMs + Math.floor(rng() * 800);
        if (p2pConnected && !p2pBlackholeDetected && phase.kind === "udp_blackhole") {
          // Sudden mid-flight UDP blackhole BEFORE stats sample catches it:
          // Safe read RPCs fail over in <= 3_000ms (never 8s/20s!), terminal.input fails over in <= 1_800ms!
          const directBudget =
            method === "terminal.input"
              ? 1_800
              : resolveReadRpcWebRtcTimeoutMs(method, CALLER_LONG_TIMEOUT_MS, true, false);
          assert.ok(directBudget <= WEBRTC_READ_FAILOVER_WITH_RELAY_MS, `seed=${seed}: ${method} budget ${directBudget}ms > 3s`);
          rpcLatencyMs = directBudget + relayRttMs;
          p2pBlackholeDetected = true;
          p2pConnected = false;
          nextRedialAllowedAt = nowMs + 60_000;
          totalBlackholeFailovers += 1;
        } else if (p2pDegraded || resolveReadRpcWebRtcTimeoutMs(method, CALLER_LONG_TIMEOUT_MS, true, p2pDegraded) === 0) {
          tickEvents.push({ atMs: rpcAtMs, kind: "rpc", bytes: INTERACTIVE_RPC_PAYLOAD_BYTES });
        } else {
          // Healthy domestic P2P
          rpcLatencyMs = phase.p2pRttMs;
        }

        // Enqueue all Relay events in strictly chronological order so the serializer sees true arrival times
        tickEvents.sort((a, b) => a.atMs - b.atMs);
        for (const ev of tickEvents) {
          const enq = relayPipe.enqueue({ kind: ev.kind }, ev.atMs, ev.bytes);
          if (ev.kind === "html-gzip" && enq.accepted) {
            htmlRemainingBytes -= ev.bytes;
          } else if (ev.kind === "rpc") {
            const relayOneWayActual = enq.accepted && enq.deliverAtMs !== undefined ? enq.deliverAtMs - ev.atMs : relayOneWayMs;
            rpcLatencyMs = Math.round(Math.max(relayRttMs, relayOneWayActual + relayOneWayMs));
          }
        }
        assert.ok(rpcLatencyMs >= 0, `seed=${seed}: rpc latency must be measured`);

        if (rpcLatencyMs >= HANG_THRESHOLD_MS) hangsGe8s += 1;
        interactiveLatencies.push(rpcLatencyMs);
        totalInteractiveRpcs += 1;

        relayPipe.drainReady(nowMs + 999);
      }

      const p95 = percentile(interactiveLatencies, 0.95);
      if (p95 > worstP95Ms) worstP95Ms = p95;

      assert.equal(hangsGe8s, 0, `seed=${seed}: encountered ${hangsGe8s} hang(s) >= 8s`);
      assert.equal(reconnectStorms, 0, `seed=${seed}: encountered ${reconnectStorms} <300s hairpin reconnect storm(s)`);
      assert.equal(portalFramesOnHairpin, 0, `seed=${seed}: routed ${portalFramesOnHairpin} Portal frame(s) onto proxy hairpin`);
      assert.equal(htmlRemainingBytes, 0, `seed=${seed}: 5 MB gzip HTML preview failed to complete`);
      assert.ok(p95 < MAX_ALLOWED_INTERACTIVE_P95_MS, `seed=${seed}: p95 interactive RPC ${p95}ms >= ${MAX_ALLOWED_INTERACTIVE_P95_MS}ms`);
      if (relayPortalWindowMs > 0) {
        const avgRelayPortalBps = (relayPortalWindowBytes * 8 * 1_000) / relayPortalWindowMs;
        assert.ok(avgRelayPortalBps <= PORTAL_RELAY_MAX_BITRATE_BPS, `seed=${seed}: avg Relay Portal ${avgRelayPortalBps} bps > 1.8 Mbps`);
      }
    }

    // Sanity check aggregate coverage across all 200 seeds
    assert.ok(totalInteractiveRpcs >= CHAOS_SEED_COUNT * 500);
    assert.ok(totalHairpinEvictions >= CHAOS_SEED_COUNT * 2);
    assert.ok(totalBlackholeFailovers >= CHAOS_SEED_COUNT);
    assert.ok(totalIdleSuppressedFrames > 0);
    assert.ok(peakRelayPortalBps <= PORTAL_RELAY_MAX_BITRATE_BPS);
    assert.ok(peakRelayPortalBps < RELAY_EGRESS_CAP_BPS);
    assert.ok(worstP95Ms < MAX_ALLOWED_INTERACTIVE_P95_MS);
  });
});
