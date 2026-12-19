import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COMMON_ACP_HARNESS_CATALOG } from "@herdr-pocket/protocol";
import {
  ACP_HARNESSES,
  buildDshModelPatchYaml,
  parseBuddyModelsJson,
  parseDshSettingsYamlModels,
  resolveHarnessExecutable,
} from "../src/acpAssistantRunner.ts";

test("ACP_HARNESSES and COMMON_ACP_HARNESS_CATALOG include CodeBuddy, WorkBuddy, DSH, Factory Droid, and common CLI agents", () => {
  const requiredIds = [
    "claude",
    "codex",
    "omp",
    "opencode",
    "gemini",
    "cursor",
    "prime",
    "kimi",
    "mimocode",
    "pi",
    "dsh",
    "codebuddy",
    "workbuddy",
    "droid",
    "amp",
    "kiro",
    "cline",
    "auggie",
    "copilot",
    "iflow",
    "qwen",
    "goose",
    "antigravity",
  ];
  for (const id of requiredIds) {
    assert.ok(ACP_HARNESSES.some((h) => h.id === id), `ACP_HARNESSES must register "${id}"`);
    assert.ok(COMMON_ACP_HARNESS_CATALOG.some((c) => c.id === id), `COMMON_ACP_HARNESS_CATALOG must include "${id}"`);
  }

  const cb = ACP_HARNESSES.find((h) => h.id === "codebuddy")!;
  assert.deepEqual(cb.args, ["--acp"]);
  const wb = ACP_HARNESSES.find((h) => h.id === "workbuddy")!;
  assert.equal(wb.requiresHomeSubdir, ".workbuddy");
  assert.deepEqual(wb.args, ["--acp"]);
  const droid = ACP_HARNESSES.find((h) => h.id === "droid")!;
  assert.deepEqual(droid.args, ["exec", "--output-format", "acp"]);
});

test("WorkBuddy resolves only when ~/.workbuddy exists (never false-positives on CodeBuddy-only machines)", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hp-wb-resolve-"));
  try {
    const binDir = path.join(tmp, "bin");
    const homeDir = path.join(tmp, "home");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    const isWin = process.platform === "win32";
    const fakeBin = path.join(binDir, isWin ? "codebuddy.cmd" : "codebuddy");
    writeFileSync(fakeBin, isWin ? "@echo off\r\nexit /b 0\r\n" : "#!/bin/sh\nexit 0\n", "utf8");
    if (!isWin) chmodSync(fakeBin, 0o755);

    const wb = ACP_HARNESSES.find((h) => h.id === "workbuddy")!;
    const env: NodeJS.ProcessEnv = isWin
      ? { HOME: homeDir, USERPROFILE: homeDir, PATH: binDir, PATHEXT: ".CMD;.EXE;.BAT" }
      : { HOME: homeDir, PATH: binDir };

    assert.equal(resolveHarnessExecutable(wb, { env }, env), null, "Must return null when ~/.workbuddy does not exist");

    mkdirSync(path.join(homeDir, ".workbuddy"), { recursive: true });
    const resolved = resolveHarnessExecutable(wb, { env }, env);
    assert.ok(resolved, "Must resolve once ~/.workbuddy exists");
    assert.equal(resolved.bin, fakeBin);
    assert.deepEqual(resolved.args, ["--acp"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("DSH settings.yaml parser and Cordis --patch generator enumerate models and switch providers cleanly", () => {
  const sampleYaml = [
    "llm-pi-ai:",
    "  providers:",
    "    gateway-a:",
    "      apiKeyEnv: SAMPLE_KEY",
    "      baseURL: https://gateway.example.com/v1",
    "      models:",
    "        - id: deepseek-v4-pro",
    "          name: DeepSeek V4 Pro",
    "          reasoningEfforts:",
    '            "off": none',
    "            low: low",
    "            high: high",
    "        - id: glm-5.3",
    "          name: GLM-5.3",
  ].join("\n");

  const models = parseDshSettingsYamlModels(sampleYaml, 100);
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, "gateway-a/deepseek-v4-pro");
  assert.equal(models[0]?.label, "DeepSeek V4 Pro");
  assert.deepEqual(models[0]?.thinkingLevels, ["low", "high"]);
  assert.equal(models[1]?.id, "gateway-a/glm-5.3");

  const patch = buildDshModelPatchYaml("gateway-a/deepseek-v4-pro", "high");
  assert.match(patch, /- id: acp/);
  assert.match(patch, /provider: "gateway-a"/);
  assert.match(patch, /model: "deepseek-v4-pro"/);
  assert.match(patch, /reasoningEffort: "high"/);
});

test("parseBuddyModelsJson parses CodeBuddy/WorkBuddy models.json without leaking API keys", () => {
  const sample = JSON.stringify([
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      vendor: "ExampleVendor",
      apiKey: "SECRET_SHOULD_NEVER_APPEAR",
      supportsReasoning: true,
      isDefault: true,
    },
    {
      id: "hy4std",
      name: "Hunyuan 4 Standard",
      vendor: "Tencent",
      apiKey: "SECRET_2",
    },
  ]);
  const parsed = parseBuddyModelsJson(sample, 100);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.id, "claude-opus-5-5");
  assert.equal(parsed[0]?.isDefault, true);
  assert.deepEqual(parsed[0]?.thinkingLevels, ["low", "medium", "high"]);
  assert.ok(!JSON.stringify(parsed).includes("SECRET_SHOULD_NEVER_APPEAR"));
});
