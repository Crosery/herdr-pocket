/**
 * Permanent P0 Relay `/v1/health` STUN Diagnostics Suite (`TICK-B17-NATIVE-P2P-FAST-DIRECT`):
 * - Reports `{ stun: { enabled: false } }` when STUN reflector is disabled
 * - Reports `{ stun: { enabled: true, port } }` when enabled, with zero private/bind IPs leaked
 */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { describe, test } from "node:test";
import { Relay } from "../src/server.ts";
import { STUN_REFLECTOR_RECV_BUFFER_BYTES, StunReflector } from "../src/stunReflector.ts";

describe("P0 Track 1: Relay /v1/health STUN Readiness Diagnostics", () => {
  test("exposes safe stun.enabled & stun.port in /v1/health without leaking bind host or private IPs", async () => {
    const disabledRelay = new Relay({ dbPath: ":memory:", releasePollIntervalMs: 0, stunPort: null, log: () => {} });
    try {
      const httpPort = await disabledRelay.listen(0, "127.0.0.1");
      const health = (await (await fetch(`http://127.0.0.1:${httpPort}/v1/health`)).json()) as {
        stun?: Record<string, unknown>;
      };
      assert.deepEqual(health.stun, { enabled: false });
    } finally {
      await disabledRelay.close();
    }

    const enabledRelay = new Relay({
      dbPath: ":memory:",
      releasePollIntervalMs: 0,
      publicUrl: "https://pocket.example.com",
      stunPort: 0,
      stunHost: "127.0.0.1",
      log: () => {},
    });
    try {
      const httpPort = await enabledRelay.listen(0, "127.0.0.1");
      const stunPort = enabledRelay.stunPort;
      assert.ok(stunPort !== null && stunPort > 0);
      const health = (await (await fetch(`http://127.0.0.1:${httpPort}/v1/health`)).json()) as {
        stun?: Record<string, unknown>;
      };
      assert.deepEqual(health.stun, { enabled: true, port: stunPort });
      assert.equal(Object.keys(health.stun ?? {}).includes("host"), false);
      assert.equal(JSON.stringify(health.stun).includes("127.0.0.1"), false);
    } finally {
      await enabledRelay.close();
    }
  });

  test("enlarges UDP receive buffer safely on start and absorbs 200 loopback fuzz datagrams with zero drops", async () => {
    assert.equal(STUN_REFLECTOR_RECV_BUFFER_BYTES, 1024 * 1024);
    const reflector = new StunReflector({ port: 0, host: "127.0.0.1" });
    const sender = createSocket("udp4");
    try {
      const port = await reflector.start();
      const total = 200;
      const payload = Buffer.from("NOT_STUN_BURST_PAYLOAD");
      for (let i = 0; i < total; i += 1) {
        await new Promise<void>((resolve, reject) =>
          sender.send(payload, port, "127.0.0.1", (err) => (err ? reject(err) : resolve())),
        );
      }
      const deadline = Date.now() + 2_000;
      while (reflector.stats().received < total && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(reflector.stats().received, total);
      assert.equal(reflector.stats().droppedMalformed, total);
    } finally {
      await new Promise<void>((resolve) => sender.close(() => resolve()));
      await reflector.close();
    }
  });
});
