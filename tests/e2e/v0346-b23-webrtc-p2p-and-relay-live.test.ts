/**
 * Live End-to-End Real-Process & Real-Network Verification Suite (v0.3.46-beta.23 / T-047 & T-049):
 * Zero fake DataChannels, zero mocked sockets, zero hardcoded paths/domains/ports.
 *
 * Covers:
 *   1. Real `apps/hostd` `WebRtcDirectServer` (`werift`) <-> real peer `werift` `RTCPeerConnection`
 *      over real UDP ICE / DTLS / SCTP: bidirectional 4 MiB & 16 MiB random binary transfers via
 *      real `PortalFileTicketStore` (`hp-get`) and `ChunkedPutManager` (`hp-put`) with byte-for-byte
 *      SHA-256 verification + concurrent 8 MiB get/put + 30fps `hp-portal` + `hp-fast` control.
 *   2. Real WAN-impaired WebRTC P2P (50ms RTT + 1% UDP packet loss via bidirectional `dgram` proxy):
 *      bidirectional 4 MiB transfer + 20fps `hp-portal` + `hp-rpc` heartbeat without `hp-fast`,
 *      UTF-8 multibyte `dc.bufferedAmount` non-negative backpressure integrity, and `hp-get` cancel
 *      + SCTP `streamId` reuse deadlock check.
 *   3. Real `apps/relay` `Relay` server behind a real 400 KB/s + 120ms RTT `ThrottledTcpProxy`:
 *      continuous 30fps Portal streaming (both binary `PKV2` and JSON `stream_event` `portal_frame`)
 *      with concurrent `portal.input`, `direct.offer`, `ping`, and `session.events` proving Relay
 *      never reaches 16 MiB HOL blocking and keeps zero timeouts & zero disconnects.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  MIB,
  RELAY_ACCEPTANCE_BINARY_BUFFER_PEAK_BYTES,
  RELAY_ACCEPTANCE_JSON_BUFFER_PEAK_BYTES,
  RELAY_HOL_DANGER_BYTES,
  WEBRTC_ACCEPTANCE_CONTROL_P95_MS,
  WEBRTC_ACCEPTANCE_MIN_CONCURRENT_PORTAL_FRAMES,
  runSingleRelayStressScenario,
  runWebRtcP2pLiveSuite,
  runWebRtcWanAndEdgeLiveSuite,
} from "../../scripts/verify/bench-p2p-portal-live.mjs";

const LIVE_TEST_TIMEOUT_MS = 120_000;

describe("Live Real-Process WebRTC P2P & Throttled Relay E2E Verification", () => {
  test(
    "WebRTC P2P: real werift bidirectional 4 MiB & 16 MiB hp-get/hp-put SHA-256 parity + concurrent 30fps portal & control RPCs",
    { timeout: LIVE_TEST_TIMEOUT_MS },
    async () => {
      const res = await runWebRtcP2pLiveSuite();

      assert.equal(res.hostDisconnects, 0, "host WebRTC peer must never disconnect during bidirectional file transfers");
      assert.equal(res.clientDisconnects, 0, "client WebRTC peer must never disconnect during bidirectional file transfers");
      assert.equal(res.transfers.length, 4, "must execute 4 MiB get/put and 16 MiB get/put transfers");

      for (const transfer of res.transfers) {
        assert.equal(
          transfer.sha256Match,
          true,
          `${transfer.label} (${transfer.direction}) SHA-256 mismatch or truncated (${transfer.bytes}/${transfer.expectedBytes})`,
        );
        assert.equal(transfer.bytes, transfer.expectedBytes, `${transfer.label} byte count must match exactly`);
        assert.ok(transfer.throughputMBs > 0, `${transfer.label} throughput must be positive`);
        assert.ok(transfer.ttfbMs !== null && transfer.ttfbMs >= 0, `${transfer.label} must record valid TTFB`);
      }

      // Concurrent 8 MiB download + 8 MiB upload + 30fps hp-portal + hp-fast ping & portal.input
      const c = res.concurrent;
      assert.equal(
        c.hpGet.sha256Match,
        true,
        `concurrent hp-get 8 MiB must match SHA-256 byte-for-byte (error=${c.hpGet.error ?? "none"})`,
      );
      assert.equal(
        c.hpPut.sha256Match,
        true,
        `concurrent hp-put 8 MiB must match SHA-256 byte-for-byte (error=${c.hpPut.error ?? "none"})`,
      );
      assert.ok(
        c.portalFramesDuringOverlap >= WEBRTC_ACCEPTANCE_MIN_CONCURRENT_PORTAL_FRAMES,
        `30fps hp-portal must keep flowing during concurrent file saturation (got ${c.portalFramesDuringOverlap}, need >= ${WEBRTC_ACCEPTANCE_MIN_CONCURRENT_PORTAL_FRAMES})`,
      );
      assert.equal(c.ping.timeouts, 0, `hp-fast ping must have 0 timeouts during concurrent saturation (got ${c.ping.timeouts})`);
      assert.equal(
        c.portalInput.timeouts,
        0,
        `hp-fast portal.input must have 0 timeouts during concurrent saturation (got ${c.portalInput.timeouts})`,
      );
      assert.ok(
        (c.portalInput.p95Ms ?? Infinity) <= WEBRTC_ACCEPTANCE_CONTROL_P95_MS,
        `hp-fast portal.input P95 must stay <= ${WEBRTC_ACCEPTANCE_CONTROL_P95_MS}ms (got ${c.portalInput.p95Ms}ms)`,
      );
    },
  );

  test(
    "WebRTC WAN (50ms RTT + 1% loss): real 4 MiB hp-get/hp-put + concurrent 20fps portal + hp-rpc heartbeat + zero UTF-8 drift & zero streamId reuse deadlock",
    { timeout: LIVE_TEST_TIMEOUT_MS },
    async () => {
      const wan = await runWebRtcWanAndEdgeLiveSuite();

      assert.equal(wan.hostDisconnects, 0, "host must not disconnect under 50ms RTT + 1% UDP loss");
      assert.equal(wan.clientDisconnects, 0, "client must not disconnect under 50ms RTT + 1% UDP loss");
      assert.ok(wan.udpPacketsDropped > 0, "real WAN UDP proxy must genuinely drop >=1 packet at 1% loss");
      assert.equal(
        wan.wanGet.sha256Match,
        true,
        `WAN 4 MiB hp-get must match SHA-256 byte-for-byte (bytes=${wan.wanGet.bytes}/${wan.wanGet.expectedBytes}, error=${wan.wanGet.error ?? "none"})`,
      );
      assert.equal(
        wan.wanPut.sha256Match,
        true,
        `WAN 4 MiB hp-put must match SHA-256 byte-for-byte (bytes=${wan.wanPut.bytes}/${wan.wanPut.expectedBytes}, error=${wan.wanPut.error ?? "none"})`,
      );
      assert.ok(wan.wanPortalFramesReceived > 0, "concurrent WAN hp-portal must deliver frames during 4 MiB transfers");
      assert.equal(
        wan.wanRpcPing.timeouts,
        0,
        `hp-rpc heartbeat (no hp-fast) must have 0 timeouts under WAN file + portal saturation (got ${wan.wanRpcPing.timeouts})`,
      );
      assert.ok(
        wan.hostRpcBufferedAfterUtf8 !== null && wan.hostRpcBufferedAfterUtf8 >= 0,
        `host hp-rpc dc.bufferedAmount must never drift negative after multibyte UTF-8 JSON (got ${wan.hostRpcBufferedAfterUtf8})`,
      );
      assert.equal(
        wan.streamReuse.ok,
        true,
        `hp-get #2 reusing closed SCTP streamId=${wan.streamReuse.reusedStreamId} must not deadlock (leftover dcQ=${wan.streamReuse.hostLeftoverDcQueue}, outQ=${wan.streamReuse.hostLeftoverOutboundQueue}, state=${wan.streamReuse.get2State}, rx=${wan.streamReuse.receivedBytes}/${wan.streamReuse.expectedBytes}, reason=${wan.streamReuse.reason ?? "none"})`,
      );
    },
  );

  test(
    "Throttled Relay (400 KB/s + 120ms RTT): binary PKV2 30fps portal stays bounded with GOP integrity and zero control timeouts/disconnects",
    { timeout: LIVE_TEST_TIMEOUT_MS },
    async () => {
      const s = await runSingleRelayStressScenario({ mode: "binary" });

      assert.equal(s.totalDisconnects, 0, `binary relay stress must have 0 disconnects (host=${s.hostDisconnects}, viewer=${s.viewerDisconnects})`);
      assert.equal(s.hit16MbLogCount, 0, "binary relay stream must never hit 16 MiB HOL warning");
      assert.equal(s.relayCloseLogCount, 0, "binary relay stream must never force-terminate viewer socket");
      assert.ok(
        s.relayBufferPeakBytes <= RELAY_ACCEPTANCE_BINARY_BUFFER_PEAK_BYTES,
        `binary Relay buffer peak must stay <= ${Math.round(RELAY_ACCEPTANCE_BINARY_BUFFER_PEAK_BYTES / 1024)} KiB (got ${Math.round(s.relayBufferPeakBytes / 1024)} KiB)`,
      );
      assert.equal(s.orphanDeltaAfterGap, 0, `binary PKV2 stream must preserve GOP integrity (got ${s.orphanDeltaAfterGap} orphan P-frames after drop)`);
      assert.equal(s.totalTimeouts, 0, `all concurrent control probes must have 0 timeouts (got ${s.totalTimeouts})`);
      assert.ok(s.controls.portalInput.ok > 0, "portal.input must complete successfully under binary stream load");
      assert.ok(
        (s.controls.portalInput.p95Ms ?? Infinity) <= s.portalInputP95BudgetMs,
        `portal.input P95 must stay <= ${s.portalInputP95BudgetMs}ms (got ${s.controls.portalInput.p95Ms}ms; kernel loopback buf=${s.kernelLoopbackBufferKiB} KiB)`,
      );
    },
  );

  test(
    "Throttled Relay (400 KB/s + 120ms RTT): JSON portal_frame 30fps never builds 16 MiB HOL backlog and keeps zero control timeouts/disconnects",
    { timeout: LIVE_TEST_TIMEOUT_MS },
    async () => {
      const s = await runSingleRelayStressScenario({ mode: "json" });

      assert.equal(s.totalDisconnects, 0, `JSON relay stress must have 0 disconnects (host=${s.hostDisconnects}, viewer=${s.viewerDisconnects})`);
      assert.equal(s.hit16MbLogCount, 0, `JSON portal_frame stream must never log 16 MiB behind (got ${s.hit16MbLogCount})`);
      assert.equal(s.relayCloseLogCount, 0, "JSON portal_frame stream must never force-terminate viewer socket");
      assert.ok(
        s.relayBufferPeakBytes < RELAY_HOL_DANGER_BYTES && s.relayBufferPeakBytes <= RELAY_ACCEPTANCE_JSON_BUFFER_PEAK_BYTES,
        `JSON portal_frame Relay buffer peak must stay <= ${(RELAY_ACCEPTANCE_JSON_BUFFER_PEAK_BYTES / MIB).toFixed(2)} MiB and << 16 MiB HOL (got ${s.relayBufferPeakMB} MiB)`,
      );
      assert.equal(
        s.totalTimeouts,
        0,
        `portal.input / direct.offer / ping / session.events must have 0 timeouts (got total=${s.totalTimeouts}: input=${s.controls.portalInput.timeouts}, offer=${s.controls.directOffer.timeouts}, ping=${s.controls.ping.timeouts}, events=${s.controls.sessionEvents.timeouts})`,
      );
      assert.ok(s.controls.portalInput.ok > 0, "portal.input must succeed under JSON portal_frame load");
      assert.ok(
        (s.controls.portalInput.p95Ms ?? Infinity) <= s.portalInputP95BudgetMs,
        `portal.input P95 must stay <= ${s.portalInputP95BudgetMs}ms (got ${s.controls.portalInput.p95Ms}ms; kernel loopback buf=${s.kernelLoopbackBufferKiB} KiB)`,
      );
    },
  );
});
