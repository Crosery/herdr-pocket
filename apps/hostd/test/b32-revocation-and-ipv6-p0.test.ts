/**
 * Deterministic P0 regression suite for Hostd Zero-Trust Device Revocation
 * (instant Direct/UDP/WebRTC teardown on `device_removed`) and Native IPv6 WebRTC ICE.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { DIRECT_PATH } from "@herdr-pocket/protocol";
import { DirectServer } from "../src/direct.ts";
import { UdpDirectServer, createHostDirectP2pStack } from "../src/udpDirect.ts";
import { WebRtcDirectServer, resolveWebRtcUseIpv6 } from "../src/webrtc.ts";
import { ChunkedPutManager } from "../src/put.ts";
import { PortalFileTicketStore } from "../src/portal/p2pFiles.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("B32 Hostd Revocation Immediate Teardown & IPv6 WebRTC Enablement", () => {
  it("DirectServer.revokeDevice purges pending tickets and immediately disconnects active sockets for the removed device only", async () => {
    const closedDevices: string[] = [];
    const srv = new DirectServer({
      hostId: () => "host-1",
      port: 0,
      onFrame: () => {},
      onClose: (peer) => closedDevices.push(peer.deviceId),
    });
    cleanups.push(() => srv.stop());
    await srv.start();
    const port = srv.port;
    assert.ok(port && port > 0);

    const offerRevoked = srv.offer("viewer-revoked");
    const offerKeep = srv.offer("viewer-keep");
    const offerPending = srv.offer("viewer-revoked"); // unredeemed ticket

    // Connect both viewer-revoked and viewer-keep via real WS direct upgrade
    const connectWs = async (ticket: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${DIRECT_PATH}?ticket=${encodeURIComponent(ticket)}`);
      cleanups.push(() => {
        try { ws.terminate(); } catch { /* noop */ }
      });
      await new Promise<void>((resolveOk, rejectErr) => {
        ws.once("open", () => resolveOk());
        ws.once("error", rejectErr);
      });
      return ws;
    };

    const wsRevoked = await connectWs(offerRevoked.ticket);
    const wsKeep = await connectWs(offerKeep.ticket);
    assert.ok(srv.connected().includes("viewer-revoked"));
    assert.ok(srv.connected().includes("viewer-keep"));

    const revokedClosed = new Promise<void>((done) => {
      if (wsRevoked.readyState === WebSocket.CLOSED) return done();
      wsRevoked.once("close", () => done());
    });

    const count = srv.revokeDevice("viewer-revoked");
    assert.ok(count >= 2, `expected active socket + pending ticket revoked, got ${count}`);
    await revokedClosed;

    assert.equal(srv.connected().includes("viewer-revoked"), false, "revoked device must be disconnected immediately");
    assert.equal(srv.connected().includes("viewer-keep"), true, "unrelated device must remain connected");
    assert.ok(closedDevices.includes("viewer-revoked"));
    assert.equal(wsKeep.readyState, WebSocket.OPEN);

    // Unredeemed pending ticket for viewer-revoked must also be rejected
    await new Promise<void>((done) => {
      const wsRetry = new WebSocket(`ws://127.0.0.1:${port}${DIRECT_PATH}?ticket=${encodeURIComponent(offerPending.ticket)}`);
      wsRetry.once("unexpected-response", (_req, res) => {
        assert.equal(res.statusCode, 401);
        done();
      });
      wsRetry.once("error", () => done());
    });
  });

  it("UdpDirectServer & HostDirectP2pStack revokeDevice immediately destroys UDP sessions for the removed device only", async () => {
    const udp = new UdpDirectServer({ port: 0, host: "127.0.0.1", getStunUrls: () => [] });
    cleanups.push(() => udp.stop());
    const port = await udp.start();
    assert.ok(port > 0);

    const expiresAt = Date.now() + 60_000;
    const offerA = udp.issueOffer("viewer-a", "tick-a", randomBytes(32), expiresAt);
    const offerB = udp.issueOffer("viewer-b", "tick-b", randomBytes(32), expiresAt);
    assert.ok(offerA && offerB);

    assert.equal(udp.revokeDevice("viewer-a"), 1);
    assert.equal(udp.revokeDevice("viewer-a"), 0, "second revoke must be idempotent");

    // viewer-a punch must fail since its session was torn down
    await assert.rejects(
      () =>
        udp.handlePunchRpc("viewer-a", {
          sessionToken: offerA.sessionToken,
          nonce: randomBytes(16).toString("hex"),
          viewerEndpoints: [{ host: "127.0.0.1", port: 40001 }],
        }),
    );

    // viewer-b session survives intact
    const okB = await udp.handlePunchRpc("viewer-b", {
      sessionToken: offerB.sessionToken,
      nonce: randomBytes(16).toString("hex"),
      viewerEndpoints: [{ host: "127.0.0.1", port: 40002 }],
    });
    assert.ok(Array.isArray(okB.hostEndpoints));

    // Stack wrapper delegates revokeDevice cleanly
    const stack = createHostDirectP2pStack({ getDirectTcpPort: () => null });
    assert.equal(typeof stack.revokeDevice, "function");
    assert.equal(stack.revokeDevice("viewer-none"), 0);
    await stack.stop();
  });

  it("WebRtcDirectServer.revokeDevice tears down matching peers immediately and host.ts wires all 3 transports on device_removed", () => {
    const chunkedPut = new ChunkedPutManager({
      filesDir: () => tmpdir(),
      putThroughHc: async () => "",
    });
    cleanups.push(() => chunkedPut.dispose());
    const webrtc = new WebRtcDirectServer({
      hostId: () => "host-rtc",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut,
      portalTickets: new PortalFileTicketStore(),
    });
    cleanups.push(() => webrtc.stop());

    const cleaned: string[] = [];
    const internalPeers = (webrtc as unknown as { peers: Map<string, { deviceId: string; closed: boolean; cleanup: (r?: string) => void }> }).peers;
    internalPeers.set("p1", {
      deviceId: "viewer-revoked",
      closed: false,
      cleanup(reason) {
        this.closed = true;
        cleaned.push(`p1:${reason}`);
        internalPeers.delete("p1");
      },
    });
    internalPeers.set("p2", {
      deviceId: "viewer-keep",
      closed: false,
      cleanup(reason) {
        this.closed = true;
        cleaned.push(`p2:${reason}`);
        internalPeers.delete("p2");
      },
    });

    const closedCount = webrtc.revokeDevice("viewer-revoked");
    assert.equal(closedCount, 1);
    assert.deepEqual(cleaned, ["p1:device revoked"]);
    assert.deepEqual(webrtc.connected(), ["viewer-keep"]);

    const hostSrc = readFileSync(resolve(fileURLToPath(import.meta.url), "../../src/host.ts"), "utf8");
    const removedIdx = hostSrc.indexOf('f.type === "device_removed"');
    assert.ok(removedIdx > 0);
    const removedBlock = hostSrc.slice(removedIdx, removedIdx + 360);
    assert.match(removedBlock, /this\.direct\.revokeDevice\(f\.id\)/);
    assert.match(removedBlock, /this\.directP2p\.revokeDevice\(f\.id\)/);
    assert.match(removedBlock, /this\.webrtc\.revokeDevice\(f\.id\)/);
  });

  it("enables native IPv6 WebRTC ICE by default while respecting explicit option and HERDR_WEBRTC_IPV6 opt-out", () => {
    assert.equal(resolveWebRtcUseIpv6(undefined, {}), true, "IPv6 ICE must default to enabled");
    assert.equal(resolveWebRtcUseIpv6(false, {}), false);
    assert.equal(resolveWebRtcUseIpv6(true, { HERDR_WEBRTC_IPV6: "0" }), true, "explicit option overrides env");
    assert.equal(resolveWebRtcUseIpv6(undefined, { HERDR_WEBRTC_IPV6: "0" }), false);
    assert.equal(resolveWebRtcUseIpv6(undefined, { HERDR_WEBRTC_IPV6: "false" }), false);
    assert.equal(resolveWebRtcUseIpv6(undefined, { HERDR_WEBRTC_IPV6: "off" }), false);
    assert.equal(resolveWebRtcUseIpv6(undefined, { HERDR_WEBRTC_IPV6: "1" }), true);

    const webrtcSrc = readFileSync(resolve(fileURLToPath(import.meta.url), "../../src/webrtc.ts"), "utf8");
    assert.match(webrtcSrc, /iceUseIpv6:\s*this\.iceUseIpv6/);
    assert.doesNotMatch(webrtcSrc, /iceUseIpv6:\s*false\b/);
  });
});
