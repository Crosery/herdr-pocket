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
import {
  RELAY_ACP_HARNESS_CACHE_MAX_DEVICES,
  selectDefaultAcpHost,
  setBoundedRelayAcpCache,
  type RelayCachedDeviceHarnesses,
} from "../src/assistant/acpHostRouting.ts";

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

  test("QA P0-3 (all 3 boundaries): explicit offline deviceId never switches host, offline cfg.acp.deviceId does not block fallback, and /harnesses falls back across hosts", async () => {
    const srv = new Relay({
      dbPath: ":memory:",
      adminToken: "admin-secret-token",
      log: () => {},
    });
    const agy28 = build28Models();
    const macHarnesses: AcpHarnessInfoView[] = [
      { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"], available: true, probeStatus: "installed", supportsModelSelect: true, supportsSessionResume: true, models: agy28 },
    ];
    const emptyHostHarnesses: AcpHarnessInfoView[] = [
      { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"], available: false, probeStatus: "missing_binary", supportsModelSelect: false, supportsSessionResume: false },
    ];

    const srvAny = srv as unknown as {
      devices: () => Array<{ id: string; name: string; kind: "host"; online: boolean }>;
      callHost: (deviceId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
      eff: { acp: { deviceId?: string; harness: string } };
      lastAcpHarnessesByDevice: Map<string, RelayCachedDeviceHarnesses>;
    };

    // Pre-seed stale cache for an offline host
    setBoundedRelayAcpCache(srvAny.lastAcpHarnessesByDevice, "offline-cached", {
      deviceId: "offline-cached",
      deviceName: "Sleeping Mac",
      updatedAt: 100,
      harnesses: [{ id: "antigravity", label: "Antigravity", command: "agy", args: [], available: true, supportsModelSelect: true, supportsSessionResume: true, models: agy28.slice(0, 3) }],
    });

    // Host 0 throws / lacks antigravity; Host 1 has antigravity with 28 models; configured device is OFFLINE!
    srvAny.eff.acp.deviceId = "offline-configured-box";
    srvAny.eff.acp.harness = "antigravity";
    let host0Mode: "throw" | "empty" | "missing_target" = "throw";
    srvAny.devices = () => [
      { id: "remote-0", name: "Remote Box", kind: "host", online: true },
      { id: "mac-1", name: "Dev Mac", kind: "host", online: true },
    ];
    const rpcLog: Array<{ deviceId: string; method: string }> = [];
    srvAny.callHost = async (deviceId, method, params) => {
      rpcLog.push({ deviceId, method });
      if (deviceId === "remote-0") {
        if (host0Mode === "throw") throw new Error("remote_timeout");
        if (method === "acp.harnesses") return { harnesses: host0Mode === "empty" ? [] : emptyHostHarnesses };
        return { harness: String(params.harness), models: [] };
      }
      if (method === "acp.harnesses") return { harnesses: macHarnesses };
      return { harness: String(params.harness), models: agy28 };
    };

    try {
      const port = await srv.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const headers = { Authorization: "Bearer admin-secret-token" };

      // 1a. Explicit ?deviceId=offline-cached -> MUST NOT switch to mac-1; returns offline-cached stale cache + host_offline!
      rpcLog.length = 0;
      const offCachedH = await (await fetch(`${base}/v1/assistant/acp/harnesses?deviceId=offline-cached`, { headers })).json() as { deviceId: string; harnesses: AcpHarnessInfoView[]; stale?: boolean; error?: string };
      assert.equal(offCachedH.deviceId, "offline-cached");
      assert.equal(offCachedH.stale, true);
      assert.equal(offCachedH.error, "host_offline");
      assert.equal(offCachedH.harnesses[0]?.models?.length, 3);
      assert.deepEqual(rpcLog, [], "explicit offline deviceId must NOT call any other online host");

      const offCachedM = await (await fetch(`${base}/v1/assistant/acp/models?harness=antigravity&deviceId=offline-cached`, { headers })).json() as { deviceId: string; models: AcpModelOptionView[]; stale?: boolean; error?: string };
      assert.equal(offCachedM.deviceId, "offline-cached");
      assert.equal(offCachedM.stale, true);
      assert.equal(offCachedM.error, "host_offline");
      assert.equal(offCachedM.models.length, 3);

      // 1b. Explicit ?deviceId=offline-uncached -> empty + host_offline (never switches host!)
      const offUncachedM = await (await fetch(`${base}/v1/assistant/acp/models?harness=antigravity&deviceId=offline-uncached`, { headers })).json() as { deviceId: string; models: AcpModelOptionView[]; error?: string };
      assert.equal(offUncachedM.deviceId, "offline-uncached");
      assert.equal(offUncachedM.models.length, 0);
      assert.equal(offUncachedM.error, "host_offline");
      assert.deepEqual(rpcLog, []);

      // 2 & 3. Offline cfg.acp.deviceId MUST NOT lock fallback, and GET /harnesses falls back on throw / empty / missing_target!
      for (const mode of ["throw", "empty", "missing_target"] as const) {
        host0Mode = mode;
        srvAny.lastAcpHarnessesByDevice.delete("mac-1");
        srvAny.lastAcpHarnessesByDevice.delete("remote-0");
        const hRes = await (await fetch(`${base}/v1/assistant/acp/harnesses`, { headers })).json() as { deviceId: string; harnesses: AcpHarnessInfoView[] };
        assert.equal(hRes.deviceId, "mac-1", `GET /harnesses must fall back to mac-1 when host[0] mode=${mode}`);
        assert.equal(hRes.harnesses[0]?.models?.length, 28);
      }

      // Offline cfg.acp.deviceId also allows /models multi-host fallback!
      host0Mode = "missing_target";
      srvAny.lastAcpHarnessesByDevice.delete("mac-1");
      const mRes = await (await fetch(`${base}/v1/assistant/acp/models?harness=antigravity`, { headers })).json() as { deviceId: string; models: AcpModelOptionView[] };
      assert.equal(mRes.deviceId, "mac-1");
      assert.equal(mRes.models.length, 28);
    } finally {
      await srv.close();
    }
  });

  test("QA P1-2: Relay single-flight deduplicates concurrent /harnesses & /models (isolated by refresh), bounds cache LRU & cleans up on removeDevice", async () => {
    const srv = new Relay({
      dbPath: ":memory:",
      adminToken: "admin-secret-token",
      log: () => {},
    });
    const agy28 = build28Models();
    const srvAny = srv as unknown as {
      devices: () => Array<{ id: string; name: string; kind: "host"; online: boolean }>;
      callHost: (deviceId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
      lastAcpHarnessesByDevice: Map<string, RelayCachedDeviceHarnesses>;
      removeDevice: (id: string, why: string) => boolean;
      store: { deleteDevice: (id: string) => boolean };
    };
    srvAny.devices = () => [{ id: "mac-1", name: "Dev Mac", kind: "host", online: true }];

    let harnessNormalCalls = 0;
    let harnessRefreshCalls = 0;
    let modelNormalCalls = 0;
    let modelRefreshCalls = 0;
    srvAny.callHost = async (_deviceId, method, params) => {
      await new Promise((r) => setTimeout(r, 80));
      if (method === "acp.harnesses") {
        if (params.refresh) harnessRefreshCalls += 1;
        else harnessNormalCalls += 1;
        return { harnesses: [{ id: "antigravity", label: "Antigravity", command: "agy", args: [], available: true, supportsModelSelect: true, supportsSessionResume: true, models: agy28 }] };
      }
      if (params.refresh) modelRefreshCalls += 1;
      else modelNormalCalls += 1;
      return { harness: String(params.harness), models: agy28 };
    };

    try {
      const port = await srv.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const headers = { Authorization: "Bearer admin-secret-token" };

      // 8 concurrent refresh=false + 2 concurrent refresh=true -> strictly 1 normal + 1 refresh RPC!
      const hResults = await Promise.all([
        ...Array.from({ length: 8 }, () => fetch(`${base}/v1/assistant/acp/harnesses`, { headers }).then((r) => r.json())),
        ...Array.from({ length: 2 }, () => fetch(`${base}/v1/assistant/acp/harnesses?refresh=1`, { headers }).then((r) => r.json())),
      ]);
      assert.equal(hResults.length, 10);
      assert.equal(harnessNormalCalls, 1, "8 concurrent /harnesses refresh=false requests must coalesce to 1 RPC");
      assert.equal(harnessRefreshCalls, 1, "refresh=1 must NOT reuse in-flight refresh=false and must coalesce its own burst to 1 RPC");

      const mResults = await Promise.all([
        ...Array.from({ length: 8 }, () => fetch(`${base}/v1/assistant/acp/models?harness=antigravity`, { headers }).then((r) => r.json())),
        ...Array.from({ length: 2 }, () => fetch(`${base}/v1/assistant/acp/models?harness=antigravity&refresh=1`, { headers }).then((r) => r.json())),
      ]);
      assert.equal(mResults.length, 10);
      assert.equal(modelNormalCalls, 1, "8 concurrent /models refresh=false requests must coalesce to 1 RPC");
      assert.equal(modelRefreshCalls, 1, "refresh=1 /models must NOT reuse refresh=false and must coalesce to 1 RPC");

      // Bounded LRU cap verification
      const bounded = new Map<string, RelayCachedDeviceHarnesses>();
      for (let i = 0; i < RELAY_ACP_HARNESS_CACHE_MAX_DEVICES + 25; i += 1) {
        setBoundedRelayAcpCache(bounded, `dev-${i}`, { deviceId: `dev-${i}`, deviceName: `Dev ${i}`, harnesses: [], updatedAt: i });
      }
      assert.equal(bounded.size, RELAY_ACP_HARNESS_CACHE_MAX_DEVICES);
      assert.equal(bounded.has("dev-0"), false, "oldest LRU entries must be evicted");
      assert.equal(bounded.has(`dev-${RELAY_ACP_HARNESS_CACHE_MAX_DEVICES + 24}`), true);

      // removeDevice cleans up cached ACP harnesses
      assert.equal(srvAny.lastAcpHarnessesByDevice.has("mac-1"), true);
      const origDelete = srvAny.store.deleteDevice.bind(srvAny.store);
      srvAny.store.deleteDevice = () => true;
      try {
        srvAny.removeDevice("mac-1", "test-revoke");
      } finally {
        srvAny.store.deleteDevice = origDelete;
      }
      assert.equal(srvAny.lastAcpHarnessesByDevice.has("mac-1"), false, "removeDevice must evict device from lastAcpHarnessesByDevice");
    } finally {
      await srv.close();
    }
  });
});
