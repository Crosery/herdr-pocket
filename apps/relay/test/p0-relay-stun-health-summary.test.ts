/**
 * Permanent P0 Relay `/v1/health` STUN Diagnostics Suite (`TICK-B17-NATIVE-P2P-FAST-DIRECT`):
 * - Reports `{ stun: { enabled: false } }` when STUN reflector is disabled
 * - Reports `{ stun: { enabled: true, port } }` when enabled, with zero private/bind IPs leaked
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Relay } from "../src/server.ts";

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
});
