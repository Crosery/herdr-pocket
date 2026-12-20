import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  COMMON_ACP_HARNESS_CATALOG,
  mergeAcpHarnessModelChoices,
  resolveAcpModelThinkingLevels,
} from "@herdr-pocket/protocol";
import {
  ACP_HARNESSES,
  AcpAssistantRunner,
  readAcpCatalogDiskCache,
  resolveAcpCatalogCachePath,
  writeAcpCatalogDiskCache,
  type AcpModelOption,
} from "../src/acpAssistantRunner.ts";
import { getAgentModels } from "../src/models.ts";

const REAL_18_CODEBUDDY_MODELS: ReadonlyArray<{
  modelId: string;
  name: string;
  description: string;
  efforts: readonly string[];
}> = [
  { modelId: "hy4std", name: "Hy4", description: "x0.29 credits", efforts: ["high"] },
  { modelId: "hy4flash-free", name: "Hy4 flash", description: "x0.00 credits", efforts: ["high"] },
  { modelId: "hy4flash", name: "Hy4 flash", description: "x0.03 credits", efforts: ["high"] },
  { modelId: "minimax-m4", name: "MiniMax-M4", description: "x0.35 credits", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { modelId: "minimax-m4-highspeed", name: "MiniMax-M4-Highspeed", description: "x0.7 credits", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { modelId: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", description: "x0.11 credits", efforts: ["low", "high", "max"] },
  { modelId: "glm-5.4", name: "GLM-5.4", description: "x0.69 credits", efforts: ["low", "high", "max"] },
  { modelId: "glm-5.3", name: "GLM-5.3", description: "x0.69 credits", efforts: ["low", "high", "max"] },
  { modelId: "glm-5.3-flash", name: "GLM-5.3-Flash", description: "x0.08 credits", efforts: ["low", "high", "max"] },
  { modelId: "glm-5.2", name: "GLM-5.2", description: "x0.79 credits", efforts: ["low", "medium", "high", "xhigh"] },
  { modelId: "space-bunny", name: "Space-Bunny", description: "x0.08 credits", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { modelId: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", description: "x0.08 credits", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { modelId: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", description: "x0.97 credits", efforts: ["low", "high", "max"] },
  { modelId: "kimi-k3-1", name: "Kimi-K3", description: "x1.62 credits", efforts: ["low", "medium", "high", "xhigh"] },
  { modelId: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", description: "x0.77 credits", efforts: ["low", "high", "max"] },
  { modelId: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", description: "x0.51 credits", efforts: ["low", "medium", "high", "xhigh"] },
  { modelId: "step-5", name: "Step-5", description: "x0.33 credits", efforts: ["low", "medium", "high"] },
  { modelId: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6-Pro", description: "x0.13 credits", efforts: ["low", "medium", "high", "xhigh"] },
];

function writeFakeExecutable(dir: string, name: string, jsBody: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, jsBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(
      cmdPath,
      `@ECHO off\r\nSET "dp0=%~dp0"\r\n"${process.execPath}" "%dp0%\\${name}.mjs" %*\r\n`,
      "utf8",
    );
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/usr/bin/env node\nimport ${JSON.stringify(jsPath)};\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

describe("CodeBuddy & WorkBuddy real 18-model offline seeds and atomic disk capability cache", () => {
  test("offline seeds for codebuddy and workbuddy expose all 18 real models (15/18 multi-level) and never collapse default to hy4std fixed high", () => {
    const cbEntry = COMMON_ACP_HARNESS_CATALOG.find((c) => c.id === "codebuddy");
    const wbEntry = COMMON_ACP_HARNESS_CATALOG.find((c) => c.id === "workbuddy");
    assert.ok(cbEntry, "codebuddy must exist in COMMON_ACP_HARNESS_CATALOG");
    assert.ok(wbEntry, "workbuddy must exist in COMMON_ACP_HARNESS_CATALOG");

    assert.equal(cbEntry.seedModels.length, 18, "codebuddy offline seed catalog must contain all 18 real models");
    assert.ok(wbEntry.seedModels.length >= 18, "workbuddy offline seed catalog must contain all 18 real models");

    const cbMultiLevel = cbEntry.seedModels.filter((m) => (m.thinkingLevels?.length ?? 0) >= 2);
    assert.equal(cbMultiLevel.length, 15, "15 of 18 CodeBuddy models must expose multi-level thinkingLevels");

    const cbById = new Map(cbEntry.seedModels.map((m) => [m.id, m]));
    const wbById = new Map(wbEntry.seedModels.map((m) => [m.id, m]));
    for (const expected of REAL_18_CODEBUDDY_MODELS) {
      assert.deepEqual(
        cbById.get(expected.modelId)?.thinkingLevels,
        expected.efforts,
        `codebuddy seed mismatch for ${expected.modelId}`,
      );
      assert.deepEqual(
        wbById.get(expected.modelId)?.thinkingLevels,
        expected.efforts,
        `workbuddy seed mismatch for ${expected.modelId}`,
      );
    }

    // Default CodeBuddy seed must NOT collapse to hy4std fixed ["high"]
    const cbChoices = mergeAcpHarnessModelChoices("codebuddy", []);
    const defaultCbLevels = resolveAcpModelThinkingLevels({
      harnessId: "codebuddy",
      modelId: "",
      models: cbChoices,
    });
    assert.deepEqual(
      defaultCbLevels,
      ["low", "high", "max"],
      "CodeBuddy offline default must be deepseek-v4.1-flash [low, high, max], not hy4std fixed high",
    );
    assert.deepEqual(
      resolveAcpModelThinkingLevels({ harnessId: "codebuddy", modelId: "hy4std", models: cbChoices }),
      ["high"],
      "Explicitly choosing hy4std still accurately reports fixed [high]",
    );
  });

  test("writeAcpCatalogDiskCache / readAcpCatalogDiskCache perform atomic isolated round-trip under HERDR_POCKET_HOME and tolerate corruption", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-cb-disk-cache-"));
    try {
      const env: NodeJS.ProcessEnv = { HERDR_POCKET_HOME: dir };
      const cachePath = resolveAcpCatalogCachePath("codebuddy", env);
      assert.ok(cachePath.startsWith(dir), "disk cache must isolate under HERDR_POCKET_HOME");
      assert.equal(readAcpCatalogDiskCache("codebuddy", env), null);

      const sampleModels: AcpModelOption[] = REAL_18_CODEBUDDY_MODELS.map((m) => ({
        id: m.modelId,
        label: m.name,
        description: m.description,
        isDefault: m.modelId === "deepseek-v4.1-flash",
        thinkingLevels: [...m.efforts],
      }));
      sampleModels.push({
        id: "custom-local:mox/codex-auto-review",
        label: "codex-auto-review",
        reasoning: false,
        thinkingLevels: [],
      });

      writeAcpCatalogDiskCache(
        "codebuddy",
        { models: sampleModels, supportsEffort: true, version: "2.67.1", updatedAt: 1_760_000_000_000 },
        env,
      );

      assert.equal(existsSync(cachePath), true);
      const filesInCacheDir = readdirSync(dirname(cachePath));
      assert.equal(
        filesInCacheDir.some((f) => f.endsWith(".tmp")),
        false,
        "atomic write must leave zero orphan .tmp files",
      );

      const loaded = readAcpCatalogDiskCache("codebuddy", env);
      assert.ok(loaded, "must read back written capability cache");
      assert.equal(loaded.models.length, 19);
      assert.equal(loaded.supportsEffort, true);
      assert.equal(loaded.version, "2.67.1");
      assert.deepEqual(
        loaded.models.find((m) => m.id === "minimax-m4")?.thinkingLevels,
        ["low", "medium", "high", "xhigh", "max"],
      );
      assert.deepEqual(
        loaded.models.find((m) => m.id === "custom-local:mox/codex-auto-review")?.thinkingLevels,
        [],
      );
      assert.equal(loaded.models.find((m) => m.id === "custom-local:mox/codex-auto-review")?.reasoning, false);

      // Corrupted JSON returns null without throwing
      writeFileSync(cachePath, "{not valid json", "utf8");
      assert.equal(readAcpCatalogDiskCache("codebuddy", env), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AcpAssistantRunner persists live 18-model CodeBuddy & WorkBuddy probes to atomic disk cache and hydrates fastScan after restart (even with no ~/.codebuddy/models.json)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-cb-wb-runner-cache-"));
    const binDir = join(dir, "bin");
    const homeDir = join(dir, "home");
    const pocketHome = join(dir, "pocket-home");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(homeDir, ".workbuddy"), { recursive: true });
    mkdirSync(pocketHome, { recursive: true });

    const serializedModels = JSON.stringify(REAL_18_CODEBUDDY_MODELS);
    writeFakeExecutable(
      binDir,
      "codebuddy",
      `
      import { createInterface } from "node:readline";
      const MODELS = ${serializedModels};
      const mode = process.env.FAKE_CB_MODE || "ok";
      const rl = createInterface({ input: process.stdin });
      const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...pkt }) + "\\n");
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          return write({
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: "codebuddy", version: "2.67.1" },
              agentCapabilities: { loadSession: true },
            },
          });
        }
        if (msg.method === "session/new") {
          if (mode === "slow_fail") {
            return write({ id: msg.id, error: { code: -32000, message: "transient probe hiccup" } });
          }
          const availableModels = MODELS.map((m) => ({
            modelId: m.modelId,
            name: m.name,
            description: m.description,
            _meta: {
              supportsReasoning: true,
              effortOptions: m.efforts.map((e) => ({ value: e, name: e })),
            },
          }));
          return write({
            id: msg.id,
            result: {
              sessionId: "cb-sess-1",
              models: { currentModelId: "deepseek-v4.1-flash", availableModels },
              configOptions: [
                {
                  type: "select",
                  id: "model",
                  category: "model",
                  currentValue: "deepseek-v4.1-flash",
                  options: availableModels.map((m) => ({
                    value: m.modelId,
                    name: m.name,
                    description: m.description,
                    _meta: m._meta,
                  })),
                },
                {
                  type: "select",
                  id: "thought_level",
                  category: "thought_level",
                  currentValue: "max",
                  options: [{ value: "low" }, { value: "high" }, { value: "max" }, { value: "enabled" }],
                },
              ],
            },
          });
        }
        write({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      });
      `,
    );

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: binDir,
      ...(process.platform === "win32" ? { Path: binDir } : {}),
      HOME: homeDir,
      USERPROFILE: homeDir,
      HERDR_POCKET_HOME: pocketHome,
    };
    const harnesses = ACP_HARNESSES.filter((h) => h.id === "codebuddy" || h.id === "workbuddy");

    const runner1 = new AcpAssistantRunner({ env: baseEnv, harnesses });
    try {
      // Confirm ~/.codebuddy/models.json does NOT exist
      assert.equal(existsSync(join(homeDir, ".codebuddy", "models.json")), false);

      // 1. Live probe populates all 18 models for both codebuddy and workbuddy and writes atomic disk caches
      const cbLive = await runner1.probeHarness("codebuddy", { cwd: dir, refresh: true });
      const wbLive = await runner1.probeHarness("workbuddy", { cwd: dir, refresh: true });

      assert.equal(cbLive?.available, true);
      assert.equal(cbLive?.supportsEffort, true);
      assert.equal(cbLive?.models?.length, 18);
      assert.deepEqual(
        cbLive?.models?.find((m) => m.id === "minimax-m4")?.thinkingLevels,
        ["low", "medium", "high", "xhigh", "max"],
      );
      assert.deepEqual(
        cbLive?.models?.find((m) => m.id === "deepseek-v4.1-flash")?.thinkingLevels,
        ["low", "high", "max"],
      );
      assert.equal(wbLive?.available, true);
      assert.equal(wbLive?.models?.length, 18);

      assert.equal(existsSync(resolveAcpCatalogCachePath("codebuddy", baseEnv)), true);
      assert.equal(existsSync(resolveAcpCatalogCachePath("workbuddy", baseEnv)), true);
    } finally {
      await runner1.close();
    }

    // 2. Simulate hostd restart: brand-new runner with fastScan MUST immediately hydrate all 18 cached models
    const runner2 = new AcpAssistantRunner({
      env: { ...baseEnv, FAKE_CB_MODE: "slow_fail" },
      harnesses,
    });
    try {
      const cbFast = await runner2.probeHarness("codebuddy", { cwd: dir, fastScan: true });
      const wbFast = await runner2.probeHarness("workbuddy", { cwd: dir, fastScan: true });

      assert.equal(cbFast?.available, true);
      assert.equal(cbFast?.supportsEffort, true);
      assert.equal(cbFast?.models?.length, 18, "fastScan after restart must hydrate all 18 cached CodeBuddy models");
      assert.deepEqual(
        cbFast?.models?.find((m) => m.id === "minimax-m4")?.thinkingLevels,
        ["low", "medium", "high", "xhigh", "max"],
      );
      assert.deepEqual(
        cbFast?.models?.find((m) => m.id === "step-5")?.thinkingLevels,
        ["low", "medium", "high"],
      );
      assert.equal(wbFast?.models?.length, 18, "fastScan after restart must hydrate all 18 cached WorkBuddy models");

      // 3. Even if live session/new transiently fails, disk cache keeps all 18 models alive
      const cbTransient = await runner2.probeHarness("codebuddy", { cwd: dir, refresh: true });
      assert.equal(cbTransient?.available, true);
      assert.equal(cbTransient?.models?.length, 18, "transient session/new failure must preserve disk-cached 18 models");
    } finally {
      await runner2.close();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup on Windows
      }
    }
  });

  test("Agent ChatUI getAgentModels exposes multi-level thinkingLevels for CodeBuddy and WorkBuddy sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-models-cb-"));
    try {
      const cbRes = await getAgentModels(
        {
          key: "dev-1/hc:t1",
          localId: "t1",
          deviceId: "dev-1",
          title: "CodeBuddy",
          harness: "codebuddy",
          model: "minimax-m4",
          source: "hc",
          status: "idle",
          isShell: false,
          updatedAt: Date.now(),
        },
        { homeDir: dir },
      );
      assert.equal(cbRes.canSwitchThinking, true);
      assert.deepEqual(cbRes.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);
      assert.ok(cbRes.models.some((m) => m.id === "deepseek-v4.1-flash"));
      assert.ok(cbRes.models.some((m) => m.id === "glm-5.4"));
      assert.ok(cbRes.models.some((m) => m.id === "step-5"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
