import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { RTCPeerConnection as WeriftPeerConnection } from "werift";
import { ChunkedPutManager } from "../src/put.ts";
import { PortalFileTicketStore } from "../src/portal/p2pFiles.ts";
import { WebRtcDirectServer } from "../src/webrtc.ts";

test("WebRtcDirectServer with iceServers: [] clears werift default Google STUN fallback and answers without srflx leak", async () => {
  const server = new WebRtcDirectServer({
    hostId: () => "host-no-stun-test",
    iceServers: [],
    onFrame: () => {},
    onClose: () => {},
    chunkedPut: new ChunkedPutManager({
      filesDir: () => tmpdir(),
      putThroughHc: async () => "",
    }),
    portalTickets: new PortalFileTicketStore(),
  });

  const client = new WeriftPeerConnection({
    iceServers: [],
    iceUseIpv4: true,
    iceUseIpv6: false,
  });

  try {
    client.createDataChannel("rpc", { ordered: true });
    const offer = await client.createOffer();
    const sdpOffer = offer.sdp ?? "";
    assert.ok(sdpOffer.includes("v=0"), "expected valid SDP offer");

    const t0 = performance.now();
    const answer = await server.acceptOffer("viewer-no-stun-test", {
      type: "offer",
      sdp: sdpOffer,
    });
    const elapsedMs = performance.now() - t0;

    // Inspect active peer's werift ICE connection: stunServer MUST be cleared (not ["stun.l.google.com", 19302]).
    const peers = (server as unknown as { peers: Map<string, { pc: unknown }> }).peers;
    const active = [...peers.values()][0];
    assert.ok(active, "expected active WebRTC peer after acceptOffer");
    const pcAny = active.pc as {
      iceTransports?: Array<{ connection?: { stunServer?: unknown } }>;
      sctpTransport?: { dtlsTransport?: { iceTransport?: { connection?: { stunServer?: unknown } } } };
    };
    const transports = [
      ...(pcAny.iceTransports ?? []),
      ...(pcAny.sctpTransport?.dtlsTransport?.iceTransport ? [pcAny.sctpTransport.dtlsTransport.iceTransport] : []),
    ];
    assert.ok(transports.length > 0, "expected at least one ICE transport on host peer");
    for (const tr of transports) {
      assert.equal(
        tr.connection?.stunServer,
        undefined,
        `expected werift stunServer to be cleared when iceServers is [], got ${JSON.stringify(tr.connection?.stunServer)}`,
      );
    }

    assert.equal(
      /\styp\s+srflx\b/.test(answer.sdp),
      false,
      "answer SDP must not contain srflx candidates leaked via werift default stun.l.google.com fallback",
    );
    assert.ok(
      elapsedMs < 1500,
      `expected local host-only acceptOffer without external STUN to finish < 1500ms, took ${Math.round(elapsedMs)}ms`,
    );
  } finally {
    await client.close().catch(() => {});
    server.stop();
  }
});
