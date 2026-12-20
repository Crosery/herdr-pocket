import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SILENT_USAGE_SAMPLE_TIMEOUT_MS, type AcpHarnessInfoView } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";

describe("Host acp.harnesses silent historical recommendation ranking", () => {
  test("silently ranks ready & authenticated harnesses by local session history + live agents without exposing raw counters", async () => {
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "test", deviceId: "dev-rank-1", name: "Test Mac" },
      autoStartUniflo: false,
      log: () => {},
    });
    const priv = host as unknown as {
      sources: string[];
      agents: Array<{ harness?: string; isShell?: boolean; exitedToShell?: boolean; updatedAt: number }>;
      uniflo: { list: (q: string | undefined, limit: number) => Promise<Array<{ harness: string; updatedAt: number }>> };
      acpRunner: { discoverAcpHarnesses: () => Promise<AcpHarnessInfoView[]> };
      handlers: Record<string, (p: unknown) => Promise<{ harnesses: AcpHarnessInfoView[] }>>;
    };

    priv.sources = ["hc", "uniflo"];
    priv.agents = [
      { harness: "shell", isShell: true, updatedAt: 99_999 },
      { harness: "codex", isShell: false, updatedAt: 50_000 },
    ];
    priv.uniflo.list = async () => [
      { harness: "gemini", updatedAt: 90_000 },
      { harness: "gemini", updatedAt: 89_000 },
      { harness: "gemini", updatedAt: 88_000 },
      { harness: "codex", updatedAt: 70_000 },
      { harness: "codex", updatedAt: 69_000 },
      { harness: "claude-code", updatedAt: 60_000 },
    ];
    priv.acpRunner.discoverAcpHarnesses = async () => [
      { id: "claude", label: "Claude Code", command: "claude", args: [], available: true, supportsModelSelect: true, supportsSessionResume: true },
      { id: "codex", label: "Codex", command: "codex", args: ["exec"], available: true, supportsModelSelect: true, supportsSessionResume: true },
      { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"], available: false, authRequired: true, supportsModelSelect: true, supportsSessionResume: true },
    ];

    const res = await priv.handlers["acp.harnesses"]!({ refresh: false });
    assert.equal(res.harnesses[0]?.id, "codex", "most-used READY & authenticated engine must rank first");
    assert.equal(res.harnesses[0]?.recommended, true);
    assert.equal(res.harnesses.filter((h) => h.recommended === true).length, 1);
    assert.equal(res.harnesses.find((h) => h.id === "gemini")?.recommended, undefined);
    // Verify no raw counter fields are leaked on wire
    for (const h of res.harnesses) {
      assert.equal("count" in h, false);
      assert.equal("usageCount" in h, false);
    }
  });

  test("degrades cleanly without hanging when local history query rejects or times out", async () => {
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "test", deviceId: "dev-rank-2", name: "Test Mac" },
      autoStartUniflo: false,
      log: () => {},
    });
    const priv = host as unknown as {
      sources: string[];
      agents: Array<{ harness?: string; isShell?: boolean; updatedAt: number }>;
      uniflo: { list: () => Promise<never[]> };
      acpRunner: { discoverAcpHarnesses: () => Promise<AcpHarnessInfoView[]> };
      handlers: Record<string, (p: unknown) => Promise<{ harnesses: AcpHarnessInfoView[] }>>;
    };

    priv.sources = ["uniflo"];
    priv.agents = [{ harness: "omp", isShell: false, updatedAt: 10_000 }];
    priv.uniflo.list = () => new Promise(() => {});
    priv.acpRunner.discoverAcpHarnesses = async () => [
      { id: "claude", label: "Claude Code", command: "claude", args: [], available: true, supportsModelSelect: true, supportsSessionResume: true },
      { id: "omp", label: "OMP", command: "omp", args: ["acp"], available: true, supportsModelSelect: true, supportsSessionResume: true },
    ];

    const t0 = Date.now();
    const res = await priv.handlers["acp.harnesses"]!({});
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < SILENT_USAGE_SAMPLE_TIMEOUT_MS + 1_000, `Expected bounded timeout, took ${elapsed}ms`);
    assert.equal(res.harnesses[0]?.id, "omp", "live agent signal must still rank omp first when history times out");
    assert.equal(res.harnesses[0]?.recommended, true);
  });
});
