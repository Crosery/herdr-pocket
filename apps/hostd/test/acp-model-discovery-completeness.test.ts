import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, test } from "node:test";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  ACP_HARNESSES,
  AcpAssistantRunner,
  parseAcpModelCatalog,
  parseAgyModelsOutput,
  parseCursorListAvailableModelsResult,
  parseCursorModelsTextOutput,
  parseGeminiModelsJsonOutput,
  parseOmpModelsJsonOutput,
  parseOpencodeVerboseModelsOutput,
  type AcpHarnessConfig,
  type AcpRunnerDeps,
} from "../src/acpAssistantRunner.ts";
import {
  parseClaudeControlListModelsOutput,
  parseCodexAppServerModelPages,
  parsePiListModelsTable,
  parsePiRpcAvailableModels,
} from "../src/acpBuiltinBridges.ts";

function writeFakeExecutable(dir: string, name: string, jsBody: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, jsBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/usr/bin/env node\nimport ${JSON.stringify(jsPath)};\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

const ANTIGRAVITY_FIXTURE_CONFIG_OPTIONS = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-helium", name: "Gemini Helium" },
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
  },
];

const ANTIGRAVITY_FIXTURE_AVAILABLE_MODELS = [
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
  { modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
  { modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
  { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
];

describe("ACP model discovery completeness across all harnesses, built-in bridges & edge cases", () => {
  test("antigravity fixture surfaces all 29 unique models (8 base + 23 available union) with per-family thinkingLevels", () => {
    const models = parseAcpModelCatalog(
      { currentModelId: "gemini-4-neon-high", availableModels: ANTIGRAVITY_FIXTURE_AVAILABLE_MODELS },
      ANTIGRAVITY_FIXTURE_CONFIG_OPTIONS[0],
      2048,
      ANTIGRAVITY_FIXTURE_CONFIG_OPTIONS[1],
    );
    assert.equal(models.length, 29, "8 base models + 21 non-overlapping effort variants = 29 unique models");
    const byId = new Map(models.map((m) => [m.id, m]));
    assert.equal(byId.get("gemini-4-neon")?.isDefault, true);
    assert.deepEqual(byId.get("gemini-4-neon")?.thinkingLevels, ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(byId.get("gemini-4-carbon")?.thinkingLevels, ["low", "medium", "high"]);
    assert.deepEqual(byId.get("claude-opus-5-5")?.thinkingLevels, ["low", "medium", "high"]);
    assert.deepEqual(byId.get("claude-sonnet-5-5")?.thinkingLevels, ["low", "medium", "high"]);
    assert.ok(byId.has("claude-opus-5-5-high"));
    assert.ok(byId.has("gemini-pro-orchestrator-neon"));

    const cliText = ANTIGRAVITY_FIXTURE_AVAILABLE_MODELS.map((m) => `${m.modelId}\t${m.name}`).join("\n");
    const cliParsed = parseAgyModelsOutput(cliText);
    assert.equal(cliParsed.length, 23, "agy models CLI fallback must preserve all 23 lines");
  });

  test("built-in CLI bridges enumerate 100% of live models for claude (control_request), codex (paginated app-server), and pi (RPC 510 incl. slash collisions)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-full-bridges-"));
    const codexHome = join(dir, ".codex");
    const claudeDir = join(dir, ".claude");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), 'model = "custom-gw/gpt-6.3-astra"\n', "utf8");
    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({ modelPicker: { options: [{ id: "custom/claude-picker-1", label: "Custom Picker" }] } }),
      "utf8",
    );

    // Fake `claude` supporting `control_request: list_models`
    writeFakeExecutable(
      dir,
      "claude",
      `
      import { createInterface } from "node:readline";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.352 (Claude Code)"); process.exit(0); }
      if (args.includes("--input-format")) {
        const rl = createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          const msg = JSON.parse(line);
          if (msg.type === "control_request" && msg.request?.subtype === "list_models") {
            process.stdout.write(JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: msg.request_id,
                response: {
                  models: [
                    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Use default", supportsEffort: true, supportedEffortLevels: ["low","medium","high","xhigh","max"] },
                    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Custom Opus", supportsEffort: true, supportedEffortLevels: ["low","medium","high","xhigh","max"] },
                    { value: "fable", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Custom Fable", supportsEffort: true, supportedEffortLevels: ["low","medium","high","xhigh","max"] },
                    { value: "sonnet", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Custom Sonnet", supportsEffort: true, supportedEffortLevels: ["low","medium","high","xhigh","max"] },
                    { value: "haiku", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Custom Haiku", supportsEffort: true, supportedEffortLevels: ["low","medium","high","xhigh","max"] },
                    { value: "disabled-x", displayName: "Disabled", disabled: true }
                  ]
                }
              }
            }) + "\\n");
          }
        });
      }
      `,
    );

    // Fake `codex` supporting `codex app-server` paginated `model/list` (2 pages = 30 visible + 2 hidden)
    writeFakeExecutable(
      dir,
      "codex",
      `
      import { createInterface } from "node:readline";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
      if (args[0] === "app-server") {
        const page1 = Array.from({ length: 15 }, (_, i) => ({
          id: i === 0 ? "gpt-6.3-astra" : "gpt-6-" + i,
          model: i === 0 ? "gpt-6.3-astra" : "gpt-6-" + i,
          displayName: i === 0 ? "GPT-6.3-Astra" : "GPT-6 " + i,
          isDefault: i === 0,
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }, { reasoningEffort: "persistent" }]
        }));
        page1.push({ id: "hidden-internal", model: "hidden-internal", displayName: "Hidden", hidden: true });
        const page2 = Array.from({ length: 15 }, (_, i) => ({
          id: i === 14 ? "custom-gw/gpt-6.3-astra" : "custom-gw/model-" + i,
          model: i === 14 ? "custom-gw/gpt-6.3-astra" : "custom-gw/model-" + i,
          displayName: i === 14 ? "GPT-6.3 Astra · custom-gw" : "Model " + i + " · custom-gw",
          isDefault: false,
          hidden: false,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, { reasoningEffort: "ultra" }]
        }));
        const rl = createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "codex" } } }) + "\\n");
          } else if (msg.method === "model/list") {
            const isSecond = msg.params?.cursor === "page-2";
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: isSecond ? { data: page2, nextCursor: null } : { data: page1, nextCursor: "page-2" }
            }) + "\\n");
          }
        });
      }
      `,
    );

    // Fake `pi` supporting `pi --mode rpc --no-session` returning 510 models including `openrouter` + `auto` AND `openrouter` + `openrouter/auto`
    writeFakeExecutable(
      dir,
      "pi",
      `
      import { createInterface } from "node:readline";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("1.10.0"); process.exit(0); }
      if (args.includes("rpc")) {
        const models = [
          { provider: "openrouter", id: "auto", name: "Auto", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: null } },
          { provider: "openrouter", id: "openrouter/auto", name: "Auto Router", reasoning: true },
          { provider: "openrouter", id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true },
          { provider: "acme-gw", id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true },
        ];
        for (let i = 4; i < 510; i++) {
          models.push({ provider: i % 2 === 0 ? "acme-gw" : "google", id: "model-" + i, name: "Model " + i, reasoning: i % 3 === 0 });
        }
        const rl = createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.type === "get_available_models") {
            process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_available_models", success: true, data: { models } }) + "\\n");
          }
        });
      }
      `,
    );

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir, CODEX_HOME: codexHome },
      harnesses: ACP_HARNESSES.filter((h) => ["claude", "codex", "pi"].includes(h.id)),
    });

    try {
      const discovered = await runner.discoverAcpHarnesses({ cwd: dir, refresh: true });
      const byId = new Map(discovered.map((h) => [h.id, h]));

      // Claude: 5 live (claude-opus-5-5 + 4 aliases) + 1 settings modelPicker = 6 (disabled skipped)
      const claudeModels = byId.get("claude")?.models ?? [];
      assert.equal(claudeModels.length, 6, `expected 6 claude models, got ${claudeModels.length}`);
      assert.equal(claudeModels[0]?.id, "claude-opus-5-5");
      assert.equal(claudeModels[0]?.isDefault, true);
      assert.deepEqual(claudeModels[0]?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);
      assert.ok(claudeModels.some((m) => m.id === "fable" && m.label?.includes("(fable)")));
      assert.ok(claudeModels.some((m) => m.id === "custom/claude-picker-1"));
      assert.equal(claudeModels.some((m) => m.id === "disabled-x"), false);

      // Codex: 30 visible models across 2 pages, hidden skipped, config.toml default pinned first
      const codexModels = byId.get("codex")?.models ?? [];
      assert.equal(codexModels.length, 30, `expected 30 codex models across 2 pages, got ${codexModels.length}`);
      assert.equal(codexModels[0]?.id, "custom-gw/gpt-6.3-astra");
      assert.equal(codexModels[0]?.isDefault, true);
      assert.equal(codexModels.some((m) => m.id === "hidden-internal"), false);
      assert.deepEqual(
        codexModels.find((m) => m.id === "gpt-6.3-astra")?.thinkingLevels,
        ["low", "medium", "high", "xhigh", "persistent"],
      );

      // Pi: 510/510 models preserved with zero slash collisions
      const piModels = byId.get("pi")?.models ?? [];
      assert.equal(piModels.length, 510, `expected 510/510 pi models, got ${piModels.length}`);
      const piIds = new Set(piModels.map((m) => m.id));
      assert.ok(piIds.has("openrouter/auto"));
      assert.ok(piIds.has("openrouter/openrouter/auto"));
      assert.ok(piIds.has("openrouter/anthropic/claude-opus-5-5"));
      assert.ok(piIds.has("acme-gw/anthropic/claude-opus-5-5"));
      assert.deepEqual(
        piModels.find((m) => m.id === "openrouter/auto")?.thinkingLevels,
        ["off", "minimal", "low", "medium", "high"],
      );
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("codex built-in bridge stops immediately on cyclic or repeating nextCursor without spinning all 20 pages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-codex-cycle-"));
    const logPath = join(dir, "model-list-calls.log");
    writeFakeExecutable(
      dir,
      "codex",
      `
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
      if (args[0] === "app-server") {
        const rl = createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "codex" } } }) + "\\n");
          } else if (msg.method === "model/list") {
            const cur = msg.params?.cursor ?? "FIRST";
            appendFileSync(${JSON.stringify(logPath)}, cur + "\\n");
            // Return page-a -> page-b -> page-a (cycle!)
            const nextCursor = cur === "FIRST" ? "page-a" : cur === "page-a" ? "page-b" : "page-a";
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { data: [{ id: "m-" + cur, model: "m-" + cur, displayName: "Model " + cur, hidden: false }], nextCursor }
            }) + "\\n");
          }
        });
      }
      `,
    );

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir, CODEX_HOME: join(dir, ".codex") },
      harnesses: ACP_HARNESSES.filter((h) => h.id === "codex"),
    });
    try {
      const discovered = await runner.discoverAcpHarnesses({ cwd: dir, refresh: true });
      const codex = discovered.find((h) => h.id === "codex");
      assert.deepEqual(codex?.models?.map((m) => m.id), ["m-FIRST", "m-page-a", "m-page-b"]);
      const calls = readFileSync(logPath, "utf8").trim().split("\n");
      assert.deepEqual(calls, ["FIRST", "page-a", "page-b"], "cyclic nextCursor must stop immediately without re-fetching seen cursor");
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ACP probe uses probeBudgetMs for session/new, never caches transient session/new failures for 5m, and wires cursor/list_available_models + auth_required availability", async () => {
    const PEER = String.raw`
      const { createInterface } = require("node:readline");
      const [mode] = process.argv.slice(1);
      const rl = createInterface({ input: process.stdin });
      const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...pkt }) + "\n");
      rl.on("line", (line) => {
        const f = JSON.parse(line);
        if (f.method === "initialize") {
          return write({ id: f.id, result: { protocolVersion: 1, agentInfo: { name: mode, version: "1.0.0" }, agentCapabilities: { loadSession: true } } });
        }
        if (f.method === "cursor/list_available_models") {
          if (mode === "cursor-ok") {
            return write({ id: f.id, result: { models: [
              { value: "claude-4.6-sonnet", name: "Claude 4.6 Sonnet", configOptions: [{ id: "thought_level", category: "thought_level", options: [{ value: "low" }, { value: "high" }] }] },
              { value: "gpt-5.4", name: "GPT-5.4" }
            ] } });
          }
          if (mode === "cursor-auth") {
            return write({ id: f.id, error: { code: -32000, message: "Authentication required" } });
          }
          return write({ id: f.id, error: { code: -32601, message: "Method not found" } });
        }
        if (f.method === "session/new") {
          if (mode === "cursor-ok") process.exit(99); // Must NOT create a session when cursor/list_available_models succeeded
          if (mode === "slow-new") {
            return setTimeout(() => write({ id: f.id, result: { sessionId: "s-slow", models: { currentModelId: "slow-m1", availableModels: [{ modelId: "slow-m1", name: "Slow Model" }] } } }), 140);
          }
          if (mode === "flaky-new" && process.env.TEST_FLAKY_NEW === "1") {
            return write({ id: f.id, error: { code: -32603, message: "temporary upstream outage" } });
          }
          if (mode === "auth-on-new") {
            return write({ id: f.id, error: { code: -32000, message: "Authentication required" } });
          }
          return write({ id: f.id, result: { sessionId: "s-ok", models: { currentModelId: "ok-m1", availableModels: [{ modelId: "ok-m1", name: "OK Model" }] } } });
        }
      });
    `;

    const makePeer = (id: string, mode: string): AcpHarnessConfig => ({
      id,
      label: id,
      command: process.execPath,
      args: ["-e", PEER, "--", mode],
    });

    const live = new Set<ChildProcessWithoutNullStreams>();
    const deps: AcpRunnerDeps = {
      harnesses: [
        makePeer("cursor", "cursor-ok"),
        makePeer("slow-open", "slow-new"),
        makePeer("flaky-open", "flaky-new"),
        makePeer("auth-new", "auth-on-new"),
      ],
      spawn(cmd, args, opts) {
        const child = spawn(cmd, args, opts);
        live.add(child);
        child.once("close", () => live.delete(child));
        return child;
      },
      // rpcTimeoutMs (80ms) < slow-new delay (140ms) < probeTimeoutMs (800ms):
      // proves session/new uses probeBudgetMs rather than the shorter rpcTimeoutMs!
      limits: { rpcTimeoutMs: 80, probeTimeoutMs: 800, catalogTtlMs: 300_000, transientProbeTtlMs: 0 },
    };

    const prevFlag = process.env.TEST_FLAKY_NEW;
    process.env.TEST_FLAKY_NEW = "1";
    const runner = new AcpAssistantRunner(deps);
    try {
      const first = await runner.discoverAcpHarnesses();
      const byId = new Map(first.map((h) => [h.id, h]));

      // Cursor extension RPC populates models + efforts without calling session/new
      const cursorInfo = byId.get("cursor");
      assert.equal(cursorInfo?.available, true);
      assert.deepEqual(cursorInfo?.models?.map((m) => m.id), ["claude-4.6-sonnet", "gpt-5.4"]);
      assert.deepEqual(cursorInfo?.models?.[0]?.thinkingLevels, ["low", "high"]);

      // Slow session/new > rpcTimeoutMs still succeeds within probeTimeoutMs
      assert.equal(byId.get("slow-open")?.available, true);
      assert.deepEqual(byId.get("slow-open")?.models?.map((m) => m.id), ["slow-m1"]);

      // session/new auth_required marks available=false (consistent with initialize auth_required)
      assert.equal(byId.get("auth-new")?.available, false);
      assert.equal(byId.get("auth-new")?.authRequired, true);
      assert.equal(byId.get("auth-new")?.probeStatus, "auth_required");

      // Transient session/new error returns empty models AND is NOT poisoned into the 5-minute catalog cache
      assert.equal(byId.get("flaky-open")?.models?.length, 0);
      process.env.TEST_FLAKY_NEW = "0";
      const retried = await runner.probeHarness("flaky-open");
      assert.deepEqual(
        retried?.models?.map((m) => m.id),
        ["ok-m1"],
        "transient session/new failure with 0 models must NEVER be cached for 5 minutes",
      );
    } finally {
      if (prevFlag === undefined) delete process.env.TEST_FLAKY_NEW;
      else process.env.TEST_FLAKY_NEW = prevFlag;
      await runner.close();
      assert.equal(live.size, 0);
    }
  });

  test("pure CLI parsers handle opencode/mimo verbose blocks, gemini json, omp chat filtering, cursor text, pi table, and codex pages", () => {
    const ocRaw = [
      "opencode/big-pickle",
      JSON.stringify({ id: "big-pickle", name: "Big Pickle", variants: { low: {}, high: {} } }, null, 2),
      "openrouter/anthropic/claude-opus-5-5",
      JSON.stringify({ id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5" }),
    ].join("\n");
    const oc = parseOpencodeVerboseModelsOutput(ocRaw);
    assert.deepEqual(oc.map((m) => m.id), ["opencode/big-pickle", "openrouter/anthropic/claude-opus-5-5"]);
    assert.deepEqual(oc[0]?.thinkingLevels, ["low", "high"]);

    const gemRaw = JSON.stringify([
      { modelId: "auto", displayName: "Auto", description: "Router" },
      { modelId: "gemini-3.8-flash", displayName: "gemini-3.8-flash" },
    ]);
    assert.deepEqual(parseGeminiModelsJsonOutput(gemRaw).map((m) => m.id), ["auto", "gemini-3.8-flash"]);

    const ompRaw = JSON.stringify({
      models: [
        { provider: "google-ai-ultra", kind: "chat", id: "gemini-4-neon", selector: "google-ai-ultra/gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, thinking: ["low", "high", "xhigh"] },
        { provider: "local", kind: "stt", id: "whisper", selector: "stt:local/whisper", name: "Whisper" },
      ],
    });
    const omp = parseOmpModelsJsonOutput(ompRaw);
    assert.deepEqual(omp.map((m) => m.id), ["google-ai-ultra/gemini-4-neon"]);
    assert.deepEqual(omp[0]?.thinkingLevels, ["low", "high", "xhigh"]);

    const piTable = [
      "provider   model                      context  max-out  thinking  images",
      "openrouter auto                       1M       64K      yes       yes",
      "openrouter openrouter/auto            1M       64K      yes       yes",
      "acme-gw    anthropic/claude-opus-5-5  1M       128K     yes       yes",
    ].join("\n");
    const piRows = parsePiListModelsTable(piTable);
    assert.deepEqual(piRows.map((m) => m.value), [
      "openrouter/auto",
      "openrouter/openrouter/auto",
      "acme-gw/anthropic/claude-opus-5-5",
    ]);

    const cursorRpc = parseCursorListAvailableModelsResult({
      models: [{ value: "sonnet", name: "Sonnet", configOptions: [{ category: "thought_level", options: [{ value: "medium" }] }] }],
    });
    assert.equal(cursorRpc.length, 1);
    assert.deepEqual(cursorRpc[0]?.thinkingLevels, ["medium"]);

    const cursorTxt = parseCursorModelsTextOutput("Available models:\n* claude-4.6 - Claude 4.6 (default)\n* gpt-5.4 - GPT-5.4\n");
    assert.deepEqual(cursorTxt.map((m) => [m.id, Boolean(m.isDefault)]), [["claude-4.6", true], ["gpt-5.4", false]]);

    const claudeNdjson = JSON.stringify({
      type: "control_response",
      response: { subtype: "success", response: { models: [{ value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "high"] }] } },
    });
    assert.equal(parseClaudeControlListModelsOutput(claudeNdjson)[0]?.value, "claude-opus-5-5");

    const codexParsed = parseCodexAppServerModelPages([{ data: [{ model: "gpt-6.3-astra", displayName: "GPT-6.3", isDefault: true }] }], "custom-gw/custom");
    assert.equal(codexParsed[0]?.value, "custom-gw/custom");
    assert.equal(codexParsed[1]?.value, "gpt-6.3-astra");

    const piRpcParsed = parsePiRpcAvailableModels({
      type: "response",
      command: "get_available_models",
      data: { models: [{ provider: "openrouter", id: "openrouter/auto", name: "Auto Router", reasoning: true }] },
    });
    assert.equal(piRpcParsed[0]?.value, "openrouter/openrouter/auto");
  });

  test("PBT: parseAcpModelCatalog handles deeply nested groups, duplicate IDs, provider prefixes, and >550 models without loss or duplicates", () => {
    const payloadGen = makeGen((rng) => {
      const groupCount = rng.int(1, 5);
      const options: unknown[] = [];
      const expectedIds = new Set<string>();
      for (let g = 0; g < groupCount; g++) {
        const items: unknown[] = [];
        const n = rng.int(1, 8);
        for (let i = 0; i < n; i++) {
          const prefix = rng.pick(["google", "openrouter/anthropic", "acme-gw", ""]);
          const rawSlug = rng.pick([`model-${g}-${i}`, `shared-model-${i}`, `gemini-4-neon`]);
          const id = prefix ? `${prefix}/${rawSlug}` : rawSlug;
          expectedIds.add(id);
          // Deliberately reuse display names across groups to exercise group disambiguation
          const name = rng.pick(["Shared Name", `Model ${i}`]);
          items.push({ value: id, name, ...(i % 2 === 0 ? { description: `desc-${i}` } : {}) });
        }
        // Nest some groups 2 levels deep
        if (g % 2 === 0) {
          options.push({ name: `Outer-${g}`, options: [{ name: `Group-${g}`, options: items }] });
        } else {
          options.push({ group: `Group-${g}`, options: items });
        }
      }
      const availCount = rng.int(0, 10);
      const availableModels: unknown[] = [];
      for (let i = 0; i < availCount; i++) {
        const id = rng.pick(["gemini-4-neon-low", "gemini-4-neon-high", "gemini-4-neon-xhigh", `extra/m-${i}`]);
        expectedIds.add(id);
        availableModels.push({ modelId: id, name: `Avail ${id}`, description: `d-${i}` });
      }
      const current = rng.pick([...expectedIds, "explicit/current-model"]);
      expectedIds.add(current);
      return { value: { options, availableModels, current, expectedIds }, children: () => [] };
    });

    assertProperty(
      payloadGen,
      ({ options, availableModels, current, expectedIds }) => {
        const parsed = parseAcpModelCatalog(
          { currentModelId: current, availableModels },
          { id: "model", category: "model", currentValue: current, options },
          2048,
        );
        const ids = parsed.map((m) => m.id);
        assert.equal(new Set(ids).size, ids.length, "must never emit duplicate model IDs");
        for (const exp of expectedIds) {
          assert.ok(ids.includes(exp), `missing expected model id ${exp}`);
        }
        assert.equal(parsed.find((m) => m.id === current)?.isDefault, true, "current model must be marked isDefault");
      },
      { name: "acp-parse-model-catalog-pbt", runs: 300 },
    );

    // Explicit >550 models scale check
    const bigAvail = Array.from({ length: 620 }, (_, i) => ({
      modelId: `provider-${i % 7}/family/model-${i}`,
      name: `Provider ${i % 7}/Model ${i}`,
    }));
    const t0 = performance.now();
    const bigParsed = parseAcpModelCatalog({ currentModelId: bigAvail[0]!.modelId, availableModels: bigAvail }, undefined, 2048);
    assert.equal(bigParsed.length, 620);
    assert.ok(performance.now() - t0 < 250, "parsing 620 models must stay well under 250ms");
  });
});
