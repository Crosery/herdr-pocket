import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AcpHarnessInfoView, AcpModelOptionView } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

describe("Relay ACP model discovery forwarding & stale-cache resilience", () => {
  test("GET /v1/assistant/acp/harnesses and /v1/assistant/acp/models preserve 100% of models (510+ models, descriptions, thinkingLevels, tuple IDs) and fall back to cached models on transient timeout", async () => {
    const srv = new Relay({
      dbPath: ":memory:",
      adminToken: "admin-secret-token",
      log: () => {},
    });

    const agyModels: AcpModelOptionView[] = [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
      ...Array.from({ length: 27 }, (_, i) => ({ id: `agy-variant-${i}`, label: `AGY Variant ${i}` })),
    ];
    const piModels: AcpModelOptionView[] = Array.from({ length: 510 }, (_, i) => ({
      id: i === 0 ? "openrouter/auto" : i === 1 ? "openrouter/openrouter/auto" : `acme-gw/model-${i}`,
      label: `Pi Model ${i}`,
      description: i < 2 ? "openrouter" : "acme-gw",
      ...(i % 2 === 0 ? { thinkingLevels: ["low", "medium", "high"] } : {}),
    }));
    const primeModels: AcpModelOptionView[] = [
      { id: '["google","gemini-2.5-flash"]', label: "Gemini 2.5 Flash (google)" },
      { id: '["gateway-a","acme-gw/gpt-6.2-sol-ultrafast"]', label: "GPT-6.2 Sol (gateway-a)", isDefault: true },
    ];

    const harnessesPayload: AcpHarnessInfoView[] = [
      {
        id: "antigravity",
        label: "Antigravity",
        command: "agy",
        args: ["acp"],
        available: true,
        probeStatus: "installed",
        version: "1.6.0",
        supportsModelSelect: true,
        supportsSessionResume: true,
        models: agyModels,
      },
      {
        id: "pi",
        label: "Pi",
        command: "pi",
        args: ["(builtin-acp)"],
        available: true,
        probeStatus: "installed",
        version: "1.10.0",
        supportsModelSelect: true,
        supportsSessionResume: true,
        models: piModels,
      },
      {
        id: "prime",
        label: "Prime",
        command: "prime-agent",
        args: ["--mode", "acp"],
        available: true,
        probeStatus: "installed",
        version: "0.10.8",
        supportsModelSelect: true,
        supportsSessionResume: true,
        models: primeModels,
      },
    ];

    let failModelsRpc = false;
    const srvAny = srv as unknown as {
      devices: () => Array<{ id: string; name: string; kind: "host"; online: boolean }>;
      callHost: (deviceId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
    };
    srvAny.devices = () => [{ id: "host-1", name: "Test Mac", kind: "host", online: true }];
    srvAny.callHost = async (_deviceId, method, params) => {
      if (method === "acp.harnesses") return { harnesses: harnessesPayload };
      if (method === "acp.models") {
        if (failModelsRpc) throw new Error("rpc timed out");
        const h = harnessesPayload.find((item) => item.id === params.harness);
        return { harness: String(params.harness), models: h?.models ?? [] };
      }
      throw new Error(`unexpected rpc: ${method}`);
    };

    try {
      const port = await srv.listen(0, "127.0.0.1");
      const base = `http://127.0.0.1:${port}`;
      const headers = { Authorization: "Bearer admin-secret-token" };

      const hRes = await fetch(`${base}/v1/assistant/acp/harnesses`, { headers });
      assert.equal(hRes.status, 200);
      const hJson = (await hRes.json()) as { harnesses: AcpHarnessInfoView[] };
      const byId = new Map(hJson.harnesses.map((h) => [h.id, h]));
      assert.equal(byId.get("antigravity")?.models?.length, 29);
      assert.deepEqual(byId.get("antigravity")?.models?.[0]?.thinkingLevels, ["low", "medium", "high", "xhigh"]);
      assert.equal(byId.get("pi")?.models?.length, 510);
      assert.equal(byId.get("prime")?.models?.[0]?.id, '["google","gemini-2.5-flash"]');

      const mRes = await fetch(`${base}/v1/assistant/acp/models?harness=pi`, { headers });
      assert.equal(mRes.status, 200);
      const mJson = (await mRes.json()) as { models: AcpModelOptionView[] };
      assert.equal(mJson.models.length, 510);
      assert.equal(mJson.models[1]?.id, "openrouter/openrouter/auto");

      // Transient timeout on /v1/assistant/acp/models preserves cached models with stale: true instead of wiping to []
      failModelsRpc = true;
      const staleRes = await fetch(`${base}/v1/assistant/acp/models?harness=antigravity`, { headers });
      assert.equal(staleRes.status, 200);
      const staleJson = (await staleRes.json()) as { models: AcpModelOptionView[]; stale?: boolean; error?: string };
      assert.equal(staleJson.models.length, 29, "transient models RPC timeout must preserve cached models");
      assert.equal(staleJson.stale, true);
      assert.ok(staleJson.error);
    } finally {
      await srv.close();
    }
  });
});
