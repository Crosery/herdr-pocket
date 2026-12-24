/**
 * Permanent P0 regression suite for TICK-B15 Track 3 Relay multi-host ACP smart default routing.
 *
 * Verifies:
 * 1. When `deviceId` is omitted on `/v1/assistant/acp/harnesses` & `/v1/assistant/acp/models`,
 *    Relay prefers the configured ACP device (`cfg.acp.deviceId`), or the online host with
 *    installed/cached harness models, instead of blindly picking `onlineHosts[0]`.
 * 2. Even on a cold Relay restart, implicit `/v1/assistant/acp/models?harness=antigravity`
 *    falls through from a remote host lacking `antigravity` to the local host with 28 models
 *    and caches that readiness for future requests.
 * 3. Explicit `?deviceId=` is always honored strictly without silent host switching.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AcpHarnessInfoView, AcpModelOptionView } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { selectDefaultAcpHost, type RelayCachedDeviceHarnesses } from "../src/assistant/acpHostRouting.ts";

function build28Models(): AcpModelOptionView[] {
  return Array.from({ length: 28 }, (_, i) => ({
    id: i === 0 ? "gemini-4-neon" : `agy-model-${i}`,
    label: i === 0 ? "Gemini 4 Neon" : `AGY Model ${i}`,
    thinkingLevels: ["low", "medium", "high"],
  }));
}

describe("TICK-B15 Track 3: Relay multi-host smart default ACP routing", () => {
  test("selectDefaultAcpHost ranks explicit deviceId > configured deviceId > cached target harness models > onlineHosts[0]", () => {
    const hosts = [
      { id: "remote-sleep", name: "Remote Box", kind: "host", online: true },
      { id: "local-mac", name: "Local Mac", kind: "host", online: true },
      { id: "backup-linux", name: "Backup Linux", kind: "host", online: true },
    ];
    const cache = new Map<string, RelayCachedDeviceHarnesses>([
      [
        "remote-sleep",
        {
          deviceId: "remote-sleep",
          deviceName: "Remote Box",
          updatedAt: 200,
          harnesses: [{ id: "antigravity", label: "Antigravity", command: "agy", args: [], available: false, probeStatus: "missing_binary", supportsModelSelect: false, supportsSessionResume: false }],
        },
      ],
      [
        "local-mac",
        {
          deviceId: "local-mac",
          deviceName: "Local Mac",
          updatedAt: 100,
          harnesses: [{ id: "antigravity", label: "Antigravity", command: "agy", args: [], available: true, probeStatus: "installed" as const, supportsModelSelect: true, supportsSessionResume: true, models: build28Models() }],
        },
      ],
    ]);

    // 1. No deviceId, no configuredDeviceId -> picks local-mac (28 models) over remote-sleep (onlineHosts[0])!
    assert.equal(
      selectDefaultAcpHost({ onlineHosts: hosts, cachedByDevice: cache, preferredHarness: "antigravity" })?.id,
      "local-mac",
    );
    // 2. Configured deviceId wins when online
    assert.equal(
      selectDefaultAcpHost({ configuredDeviceId: "backup-linux", onlineHosts: hosts, cachedByDevice: cache, preferredHarness: "antigravity" })?.id,
      "backup-linux",
    );
    // 3. Explicit requestedDeviceId overrides configuredDeviceId
    assert.equal(
      selectDefaultAcpHost({ requestedDeviceId: "remote-sleep", configuredDeviceId: "backup-linux", onlineHosts: hosts, cachedByDevice: cache, preferredHarness: "antigravity" })?.id,
      "remote-sleep",
    );
  });

  test("Relay HTTP /v1/assistant/acp/models & /harnesses fall through empty remote host[0] to local host with 28 models and cache preference", async () => {
    const srv = new Relay({
      dbPath: ":memory:",
      adminToken: "admin-secret-token",
      log: () => {},
    });
    const agy28 = build28Models();
    const remoteHarnesses: AcpHarnessInfoView[] = [
      { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"], available: false, probeStatus: "missing_binary", supportsModelSelect: false, supportsSessionResume: false },
    ];
    const macHarnesses: AcpHarnessInfoView[] = [
      { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"], available: true, probeStatus: "installed", supportsModelSelect: true, supportsSessionResume: true, models: agy28 },
    ];

    const srvAny = srv as unknown as {
      devices: () => Array<{ id: string; name: string; kind: "host"; online: boolean }>;
      callHost: (deviceId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
    };
    // Remote host without antigravity is onlineHosts[0]; local Mac with 28 models is onlineHosts[1]!
    srvAny.devices = () => [
      { id: "remote-0", name: "Remote Sleep Mac", kind: "host", online: true },
      { id: "mac-1", name: "Local Dev Mac", kind: "host", online: true },
    ];
    const rpcLog: Array<{ deviceId: string; method: string }> = [];
    srvAny.callHost = async (deviceId, method, params) => {
      rpcLog.push({ deviceId, method });
      if (method === "acp.harnesses") {
        return { harnesses: deviceId === "mac-1" ? macHarnesses : remoteHarnesses };
      }
      if (method === "acp.models") {
        return { harness: String(params.harness), models: deviceId === "mac-1" ? agy28 : [] };
      }
      throw new Error(`unexpected rpc ${method}`);
    };

    try {
      const port = await srv.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const headers = { Authorization: "Bearer admin-secret-token" };

      // 1. Cold implicit /v1/assistant/acp/models?harness=antigravity skips empty remote-0 and returns mac-1's 28 models!
      const mRes = await fetch(`${base}/v1/assistant/acp/models?harness=antigravity`, { headers });
      assert.equal(mRes.status, 200);
      const mJson = (await mRes.json()) as { deviceId: string; models: AcpModelOptionView[] };
      assert.equal(mJson.deviceId, "mac-1");
      assert.equal(mJson.models.length, 28);

      // 2. Subsequent implicit /v1/assistant/acp/harnesses goes directly to mac-1 (known cached models)!
      rpcLog.length = 0;
      const hRes = await fetch(`${base}/v1/assistant/acp/harnesses`, { headers });
      assert.equal(hRes.status, 200);
      const hJson = (await hRes.json()) as { deviceId: string; harnesses: AcpHarnessInfoView[] };
      assert.equal(hJson.deviceId, "mac-1");
      assert.equal(hJson.harnesses[0]?.models?.length, 28);
      assert.deepEqual(rpcLog, [{ deviceId: "mac-1", method: "acp.harnesses" }]);

      // 3. Explicit ?deviceId=remote-0 strictly queries remote-0 without silent host switching
      rpcLog.length = 0;
      const explicitRes = await fetch(`${base}/v1/assistant/acp/models?harness=antigravity&deviceId=remote-0`, { headers });
      const explicitJson = (await explicitRes.json()) as { deviceId: string; models: AcpModelOptionView[] };
      assert.equal(explicitJson.deviceId, "remote-0");
      assert.equal(explicitJson.models.length, 0);
      assert.deepEqual(rpcLog, [{ deviceId: "remote-0", method: "acp.models" }]);
    } finally {
      await srv.close();
    }
  });
});
