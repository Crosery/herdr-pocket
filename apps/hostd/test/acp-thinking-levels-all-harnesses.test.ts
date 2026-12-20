import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  ACP_HARNESSES,
  AcpAssistantRunner,
  buildDshModelPatchYaml,
  parseAcpModelCatalog,
  parseBuddyModelsJson,
  parseDshSettingsYamlModels,
  parseOmpModelsJsonOutput,
  parseOpencodeVerboseModelsOutput,
  resolveAcpEffortConfigValue,
  type AcpHarnessConfig,
  type AcpToolStep,
} from "../src/acpAssistantRunner.ts";
import {
  parseClaudeControlListModelsOutput,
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

describe("ACP thinking levels across all harnesses, built-in bridges & anti-cross-talk switching", () => {
  test("parseAcpModelCatalog extracts WorkBuddy/CodeBuddy _meta.effortOptions and honors _meta.supportsReasoning: false", () => {
    const workbuddyModelConfig = {
      id: "model",
      category: "model",
      currentValue: "custom-local:claude-opus-5-5",
      options: [
        {
          value: "hy4std",
          name: "Hy4",
          description: "x0.29 credits",
          _meta: { supportsReasoning: true, effortOptions: [{ value: "high", name: "High" }] },
        },
        {
          value: "deepseek-v4.1-flash",
          name: "DeepSeek-V4.1-Flash",
          description: "x0.11 credits",
          _meta: {
            supportsReasoning: true,
            effortOptions: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
              { value: "max", name: "Max" },
            ],
          },
        },
        {
          value: "minimax-m4",
          name: "MiniMax-M4",
          description: "x0.35 credits",
          _meta: {
            supportsReasoning: true,
            effortOptions: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "X-High" },
              { value: "max", name: "Max" },
            ],
          },
        },
        {
          value: "custom-local:mox/codex-auto-review",
          name: "codex-auto-review",
          _meta: {
            supportsReasoning: false,
            effortOptions: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
          },
        },
      ],
    };
    const workbuddyThought = {
      id: "thought_level",
      category: "thought_level",
      currentValue: "enabled",
      options: [
        { value: "disabled", name: "Off" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
        { value: "enabled", name: "On (default)" },
      ],
    };

    const parsed = parseAcpModelCatalog({}, workbuddyModelConfig, 500, workbuddyThought);
    const byId = new Map(parsed.map((m) => [m.id, m]));

    assert.deepEqual(byId.get("hy4std")?.thinkingLevels, ["high"]);
    assert.deepEqual(byId.get("deepseek-v4.1-flash")?.thinkingLevels, ["low", "high", "max"]);
    assert.deepEqual(byId.get("minimax-m4")?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(
      byId.get("custom-local:mox/codex-auto-review")?.thinkingLevels,
      [],
      "supportsReasoning: false must produce explicit thinkingLevels: [] even if _meta.effortOptions is populated",
    );
    assert.deepEqual(
      byId.get("custom-local:claude-opus-5-5")?.thinkingLevels,
      ["off", "low", "high", "max"],
      "disabled normalizes to off and enabled sentinel is omitted from UI stops",
    );
  });

  test("parseAcpModelCatalog handles Antigravity orchestrators ([]), MiMo slash effort variants, and Kimi no-thought configOptions ([])", () => {
    const agyParsed = parseAcpModelCatalog(
      {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
          { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
          { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      {
        id: "model",
        category: "model",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      200,
      {
        id: "thought_level",
        category: "thought_level",
        options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
      },
    );
    const agyMap = new Map(agyParsed.map((m) => [m.id, m]));
    assert.deepEqual(agyMap.get("claude-opus-5-5")?.thinkingLevels, ["low", "medium", "high"]);
    assert.deepEqual(agyMap.get("claude-opus-5-5-high")?.thinkingLevels, ["low", "medium", "high"]);
    assert.deepEqual(agyMap.get("gemini-pro-orchestrator")?.thinkingLevels, []);
    assert.deepEqual(agyMap.get("gemini-pro-orchestrator-neon")?.thinkingLevels, []);

    // Kimi: configOptions has model + mode, NO thought_level -> all models explicitly marked []
    const kimiParsed = parseAcpModelCatalog(
      {},
      {
        id: "model",
        category: "model",
        currentValue: "kimi-k2.5",
        options: [{ value: "kimi-k2.5", name: "Kimi K2.5" }],
      },
      100,
      undefined,
      { hasConfigOptionsWithoutThought: true },
    );
    assert.deepEqual(kimiParsed[0]?.thinkingLevels, []);

    // MiMo Code: slash-suffixed effort variants keep levels; sibling non-variant models are explicitly marked []
    const mimoParsed = parseAcpModelCatalog(
      {},
      {
        id: "model",
        category: "model",
        currentValue: "google/gemini-pro-latest",
        options: [
          { value: "google/gemini-pro-latest", name: "Google/Gemini Pro Latest" },
          { value: "google/gemini-pro-latest/low", name: "Google/Gemini Pro Latest (low)" },
          { value: "google/gemini-pro-latest/high", name: "Google/Gemini Pro Latest (high)" },
          { value: "mimo-v2.5-asr", name: "MiMo V2.5 ASR" },
        ],
      },
      100,
      undefined,
      { hasConfigOptionsWithoutThought: true },
    );
    const mimoMap = new Map(mimoParsed.map((m) => [m.id, m]));
    assert.deepEqual(mimoMap.get("google/gemini-pro-latest")?.thinkingLevels, ["low", "high"]);
    assert.deepEqual(mimoMap.get("google/gemini-pro-latest/high")?.thinkingLevels, ["low", "high"]);
    assert.deepEqual(mimoMap.get("mimo-v2.5-asr")?.thinkingLevels, []);
    assert.equal(mimoMap.get("mimo-v2.5-asr")?.reasoning, false);
  });

  test("local config & CLI parsers emit explicit [] for non-reasoning models across Buddy, DSH, OpenCode, OMP, Claude, Pi", () => {
    const buddy = parseBuddyModelsJson(
      JSON.stringify([
        { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", supportsReasoning: true, effortOptions: [{ value: "low" }, { value: "high" }, { value: "max" }] },
        { id: "mox/codex-auto-review", name: "codex-auto-review", supportsReasoning: false },
      ]),
      100,
    );
    assert.deepEqual(buddy[0]?.thinkingLevels, ["low", "high", "max"]);
    assert.deepEqual(buddy[1]?.thinkingLevels, []);

    const dsh = parseDshSettingsYamlModels(
      [
        "llm-pi-ai:",
        "  providers:",
        "    magpie:",
        "      models:",
        "        - id: trae-cn/Doubao_1_6",
        "          name: Seed-Code",
        "        - id: trae-cn/Doubao-Seed-Evolving",
        "          name: Seed Evolving",
        "          reasoningEfforts:",
        '            "off": none',
        "            low: low",
        "            high: high",
        "            max: max",
      ].join("\n"),
      100,
    );
    assert.deepEqual(dsh[0]?.thinkingLevels, []);
    assert.deepEqual(dsh[1]?.thinkingLevels, ["low", "high", "max"]);

    const oc = parseOpencodeVerboseModelsOutput(
      [
        "google/gemini-2.5-flash-preview-tts",
        JSON.stringify({ id: "gemini-2.5-flash-preview-tts", name: "Gemini TTS", capabilities: { reasoning: false }, variants: {} }),
      ].join("\n"),
    );
    assert.deepEqual(oc[0]?.thinkingLevels, []);

    const omp = parseOmpModelsJsonOutput(
      JSON.stringify({
        models: [
          { provider: "openai", kind: "chat", id: "gpt-4o", selector: "openai/gpt-4o", name: "GPT-4o", reasoning: false },
        ],
      }),
    );
    assert.deepEqual(omp[0]?.thinkingLevels, []);

    const claude = parseClaudeControlListModelsOutput(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          response: {
            models: [
              { value: "haiku-plain", displayName: "Haiku Plain", supportsEffort: false },
              { value: "claude-opus-5-5", displayName: "Opus 5.5", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
            ],
          },
        },
      }),
    );
    assert.deepEqual(claude.find((m) => m.value === "haiku-plain")?.thinkingLevels, []);
    assert.deepEqual(claude.find((m) => m.value === "claude-opus-5-5")?.thinkingLevels, ["low", "medium", "high", "xhigh", "max"]);

    const piRpc = parsePiRpcAvailableModels({
      type: "response",
      command: "get_available_models",
      data: {
        models: [
          { provider: "openai", id: "gpt-4o", name: "GPT-4o", reasoning: false },
          { provider: "crosery", id: "claude-opus-5-5", name: "Opus 5.5", reasoning: true },
        ],
      },
    });
    assert.deepEqual(piRpc[0]?.thinkingLevels, []);
    assert.ok(piRpc[1]?.thinkingLevels?.includes("xhigh"));

    const piTable = parsePiListModelsTable("provider model context max-out thinking images\nopenai gpt-4o 128k 16k no yes\n");
    assert.deepEqual(piTable[0]?.thinkingLevels, []);

    // resolveAcpEffortConfigValue handles disabled <-> off and "" -> enabled
    const cbOpt = {
      id: "thought_level",
      options: [{ value: "disabled" }, { value: "low" }, { value: "high" }, { value: "max" }, { value: "enabled" }],
    };
    assert.equal(resolveAcpEffortConfigValue(cbOpt, "off"), "disabled");
    assert.equal(resolveAcpEffortConfigValue(cbOpt, ""), "enabled");
    assert.equal(resolveAcpEffortConfigValue(cbOpt, "medium"), "high");
    assert.equal(resolveAcpEffortConfigValue(cbOpt, "max"), "max");
  });

  test("built-in claude/codex/pi bridges expose full effort ranges and forward real CLI flags (including pi --thinking) without clamping xhigh/max to high", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-bridge-effort-"));
    const argvLog = join(dir, "argv.log");

    writeFakeExecutable(
      dir,
      "claude",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.352"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "claude", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "ok-claude" }) + "\\n");
      `,
    );
    writeFakeExecutable(
      dir,
      "codex",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "codex", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t1" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "ok-codex" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      `,
    );
    writeFakeExecutable(
      dir,
      "pi",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("1.10.0"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "pi", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok-pi" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      `,
    );

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir, CODEX_HOME: join(dir, ".codex") },
      harnesses: ACP_HARNESSES.filter((h) => ["claude", "codex", "pi"].includes(h.id)),
    });

    try {
      const rClaude = await runner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "s-claude",
        cwd: dir,
        model: "claude-opus-5-5",
        effort: "max",
        prompt: "hi",
      });
      assert.equal(rClaude.ok, true);

      const rCodex = await runner.runPromptWithFallback({
        harness: "codex",
        sessionKey: "s-codex",
        cwd: dir,
        model: "gpt-5.4",
        effort: "xhigh",
        prompt: "hi",
      });
      assert.equal(rCodex.ok, true);

      const rPi = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "s-pi",
        cwd: dir,
        model: "crosery/claude-opus-5-5",
        effort: "xhigh",
        prompt: "hi",
      });
      assert.equal(rPi.ok, true);

      const rows = readFileSync(argvLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { cli: string; args: string[] });

      const claudeCall = rows.find((r) => r.cli === "claude")!;
      assert.equal(claudeCall.args[claudeCall.args.indexOf("--effort") + 1], "max", "claude bridge must pass --effort max without clamping to high");

      const codexCall = rows.find((r) => r.cli === "codex")!;
      assert.ok(codexCall.args.includes('model_reasoning_effort="xhigh"'), "codex bridge must pass xhigh without clamping to high");

      const piCall = rows.find((r) => r.cli === "pi")!;
      assert.equal(piCall.args[piCall.args.indexOf("--thinking") + 1], "xhigh", "pi bridge must pass --thinking xhigh");
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("switching harness/model never cross-talks, skips effort RPC when model drops thought_level, and resets default model/effort on warm sessions", async () => {
    const PEER_SCRIPT = String.raw`
      const { createInterface } = require("node:readline");
      const [harnessName] = process.argv.slice(1);
      const rl = createInterface({ input: process.stdin });
      let model = harnessName === "omp" ? "google-ai-ultra/gemini-4-hydrogen" : "custom-local:claude-opus-5-5";
      let effort = "enabled";
      const setHistory = [];
      const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...pkt }) + "\n");
      const buildConfig = () => {
        const opts = [
          {
            id: "model",
            category: "model",
            currentValue: model,
            options:
              harnessName === "omp"
                ? [{ value: "google-ai-ultra/gemini-4-hydrogen" }, { value: "google-ai-ultra/gemini-4-carbon" }]
                : [{ value: "custom-local:claude-opus-5-5" }, { value: "deepseek-v4.1-flash" }, { value: "no-think-model" }],
          },
        ];
        if (model !== "no-think-model") {
          opts.push({
            id: "thought_level",
            category: "thought_level",
            currentValue: effort,
            options:
              model === "deepseek-v4.1-flash"
                ? [{ value: "low" }, { value: "high" }, { value: "max" }, { value: "enabled" }]
                : [{ value: "off" }, { value: "auto" }, { value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
          });
        }
        return opts;
      };
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          return write({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: harnessName, version: "1.0.0" }, agentCapabilities: { loadSession: true } } });
        }
        if (msg.method === "session/new") {
          return write({ id: msg.id, result: { sessionId: harnessName + "-sid-1", configOptions: buildConfig() } });
        }
        if (msg.method === "session/set_config_option") {
          setHistory.push({ configId: msg.params.configId, value: msg.params.value });
          if (msg.params.configId === "model") {
            model = msg.params.value;
            return write({ id: msg.id, result: { configOptions: buildConfig() } });
          }
          if (msg.params.configId === "thought_level" && model !== "no-think-model") {
            effort = msg.params.value;
            return write({ id: msg.id, result: { configOptions: buildConfig() } });
          }
          return write({ id: msg.id, error: { code: -32602, message: "Unsupported config option: " + msg.params.configId } });
        }
        if (msg.method === "session/prompt") {
          const reply = JSON.stringify({ harnessName, model, effort, setHistory });
          write({ method: "session/update", params: { sessionId: msg.params.sessionId, _meta: msg.params._meta, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
          return write({ id: msg.id, result: { stopReason: "end_turn" } });
        }
        write({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      });
    `;

    const live = new Set<ChildProcessWithoutNullStreams>();
    const makeCfg = (id: string): AcpHarnessConfig => ({
      id,
      label: id,
      command: process.execPath,
      args: ["-e", PEER_SCRIPT, "--", id],
    });
    const runner = new AcpAssistantRunner({
      harnesses: [makeCfg("omp"), makeCfg("workbuddy")],
      spawn(cmd, args, opts) {
        const child = spawn(cmd, args, opts);
        live.add(child);
        child.once("close", () => live.delete(child));
        return child;
      },
    });

    try {
      // Turn 1: OMP + Gemini 4 Hydrogen
      const t1 = await runner.runPromptWithFallback({
        harness: "omp",
        sessionKey: "assistant:main",
        model: "google-ai-ultra/gemini-4-hydrogen",
        effort: "xhigh",
        prompt: "turn 1",
      });
      assert.equal(t1.ok, true);
      const p1 = JSON.parse(t1.text) as { harnessName: string; model: string; effort: string };
      assert.equal(p1.harnessName, "omp");
      assert.equal(p1.model, "google-ai-ultra/gemini-4-hydrogen");
      assert.equal(p1.effort, "xhigh");

      // Turn 2: Switch to WorkBuddy + DeepSeek-V4.1-Flash + max -> must close OMP and run WorkBuddy cleanly
      const t2 = await runner.runPromptWithFallback({
        harness: "workbuddy",
        sessionKey: "assistant:main",
        model: "deepseek-v4.1-flash",
        effort: "max",
        prompt: "turn 2",
      });
      assert.equal(t2.ok, true);
      const p2 = JSON.parse(t2.text) as { harnessName: string; model: string; effort: string };
      assert.equal(p2.harnessName, "workbuddy");
      assert.equal(p2.model, "deepseek-v4.1-flash");
      assert.equal(p2.effort, "max");

      // Turn 3: Switch to non-reasoning model on same warm WorkBuddy session even with stale effort="high" -> must NOT fail!
      const t3 = await runner.runPromptWithFallback({
        harness: "workbuddy",
        sessionKey: "assistant:main",
        model: "no-think-model",
        effort: "high",
        prompt: "turn 3",
      });
      assert.equal(t3.ok, true, "switching to a model whose configOptions omits thought_level must not fail with unsupported configId");
      const p3 = JSON.parse(t3.text) as { harnessName: string; model: string };
      assert.equal(p3.model, "no-think-model");

      // Turn 4: Clear model override (model: undefined) & clear effort (effort: undefined) -> warm session resets to defaultModel & default effort!
      const t4 = await runner.runPromptWithFallback({
        harness: "workbuddy",
        sessionKey: "assistant:main",
        prompt: "turn 4",
      });
      assert.equal(t4.ok, true);
      const p4 = JSON.parse(t4.text) as { model: string; effort: string };
      assert.equal(p4.model, "custom-local:claude-opus-5-5", "clearing model to undefined must reset warm session to defaultModel");
      assert.equal(p4.effort, "auto", "clearing effort to undefined must reset warm session to auto/default effort");
    } finally {
      await runner.close();
      assert.equal(live.size, 0);
    }
  });

  test("P0-1: warm session effort='' resets cleanly on built-in bridge (claude-cli max -> '') and native ACP without auto/enabled (antigravity xhigh -> defaultEffort / restart)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-effort-reset-"));
    const argvLog = join(dir, "claude-argv.log");
    writeFakeExecutable(
      dir,
      "claude",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.352"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "ok" }) + "\\n");
      `,
    );

    const AGY_PEER = String.raw`
      const { createInterface } = require("node:readline");
      const rl = createInterface({ input: process.stdin });
      let effort = "medium";
      let setCalls = [];
      const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...pkt }) + "\n");
      const cfg = () => [
        { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] },
        { id: "thought_level", category: "thought_level", currentValue: effort, options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
      ];
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") return write({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "agy", version: "1.0" }, agentCapabilities: { loadSession: true } } });
        if (msg.method === "session/new") return write({ id: msg.id, result: { sessionId: "agy-1", configOptions: cfg() } });
        if (msg.method === "session/set_config_option") {
          setCalls.push({ configId: msg.params.configId, value: msg.params.value });
          if (msg.params.configId === "thought_level") effort = msg.params.value;
          return write({ id: msg.id, result: { configOptions: cfg() } });
        }
        if (msg.method === "session/prompt") {
          write({ method: "session/update", params: { sessionId: msg.params.sessionId, _meta: msg.params._meta, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ effort, setCalls }) } } } });
          return write({ id: msg.id, result: { stopReason: "end_turn" } });
        }
        write({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      });
    `;

    const builtinRunner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir },
      harnesses: ACP_HARNESSES.filter((h) => h.id === "claude"),
    });
    const agyRunner = new AcpAssistantRunner({
      harnesses: [{ id: "antigravity", label: "Antigravity", command: process.execPath, args: ["-e", AGY_PEER] }],
      spawn: (cmd, args, opts) => spawn(cmd, args, opts),
    });

    try {
      const c1 = await builtinRunner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "s-reset-claude",
        cwd: dir,
        model: "claude-opus-5-5",
        effort: "max",
        prompt: "turn 1",
      });
      assert.equal(c1.ok, true);
      const c2 = await builtinRunner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "s-reset-claude",
        cwd: dir,
        model: "claude-opus-5-5",
        effort: "",
        prompt: "turn 2",
      });
      assert.equal(c2.ok, true);
      const claudeArgvs = readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
      assert.equal(claudeArgvs.length, 2);
      assert.equal(claudeArgvs[0]!.includes("--effort"), true);
      assert.equal(claudeArgvs[1]!.includes("--effort"), false, "claude-cli turn 2 with effort='' must NOT keep stale --effort max");

      const a1 = await agyRunner.runPromptWithFallback({
        harness: "antigravity",
        sessionKey: "s-reset-agy",
        model: "gemini-4-neon",
        effort: "xhigh",
        prompt: "turn 1",
      });
      assert.equal(a1.ok, true);
      assert.equal((JSON.parse(a1.text) as { effort: string }).effort, "xhigh");

      const a2 = await agyRunner.runPromptWithFallback({
        harness: "antigravity",
        sessionKey: "s-reset-agy",
        model: "gemini-4-neon",
        effort: "",
        prompt: "turn 2",
      });
      assert.equal(a2.ok, true);
      const p2 = JSON.parse(a2.text) as { effort: string; setCalls: Array<{ configId: string; value: string }> };
      assert.equal(p2.effort, "medium", "native ACP without auto/enabled must reset warm session back to initial defaultEffort");
      assert.equal(p2.setCalls.at(-1)?.value, "medium");
    } finally {
      await builtinRunner.close();
      await agyRunner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P0-2: codex-cli bidirectional leaf match blocks illegal ultra on mox/gpt-6-luna, and pi-cli probeLive=false blocks --thinking on nova-lite / cached non-reasoning models", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-p02-"));
    const argvLog = join(dir, "argv.log");
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(
      join(dir, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6-luna", display_name: "GPT-6 Luna", supported_reasoning_levels: ["low", "medium", "high"] },
        ],
      }),
      "utf8",
    );
    const cacheFile = join(dir, "pi-catalog-cache.json");
    writeFileSync(
      cacheFile,
      JSON.stringify({
        options: [
          { value: "openrouter/amazon/nova-lite-v1", name: "Nova Lite", thinkingLevels: [] },
        ],
      }),
      "utf8",
    );

    writeFakeExecutable(
      dir,
      "codex",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "codex", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t1" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "ok" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      `,
    );
    writeFakeExecutable(
      dir,
      "pi",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("1.10.0"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "pi", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      `,
    );

    const runner = new AcpAssistantRunner({
      env: {
        PATH: dir,
        HOME: dir,
        CODEX_HOME: join(dir, ".codex"),
        HERDR_POCKET_BRIDGE_CATALOG_CACHE: cacheFile,
      },
      harnesses: ACP_HARNESSES.filter((h) => h.id === "codex" || h.id === "pi"),
    });

    try {
      const rCodex = await runner.runPromptWithFallback({
        harness: "codex",
        sessionKey: "s-codex-prefix",
        cwd: dir,
        model: "mox/gpt-6-luna",
        effort: "ultra",
        prompt: "hi",
      });
      assert.equal(rCodex.ok, true);

      const rPi = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "s-pi-nova",
        cwd: dir,
        model: "openrouter/amazon/nova-lite-v1",
        effort: "high",
        prompt: "hi",
      });
      assert.equal(rPi.ok, true);

      const rows = readFileSync(argvLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { cli: string; args: string[] });
      const codexArgs = rows.find((r) => r.cli === "codex")!.args;
      assert.equal(
        codexArgs.includes('model_reasoning_effort="ultra"'),
        false,
        "mox/gpt-6-luna matched against bare models_cache slug gpt-6-luna must NOT pass unsupported ultra",
      );
      const piArgs = rows.find((r) => r.cli === "pi")!.args;
      assert.equal(
        piArgs.includes("--thinking"),
        false,
        "pi-cli probeLive=false must NOT pass --thinking for non-reasoning openrouter/amazon/nova-lite-v1",
      );
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("built-in bridges (probeLive=false): pi-cli skips --thinking for local non-reasoning models, codex-cli preserves ultra/max, and claude/pi/codex emit real tool kinds + completed/failed (zero stuck running)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-bridge-tools-"));
    const argvLog = join(dir, "argv.log");
    mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          openai: {
            models: [
              { id: "gpt-4o", name: "GPT-4o", reasoning: false },
              { id: "o3", name: "o3", reasoning: true },
            ],
          },
        },
      }),
      "utf8",
    );

    writeFakeExecutable(
      dir,
      "claude",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.352"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "claude", args }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "assistant",
        message: {
          id: "m1",
          content: [
            { type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "pwd" } },
            { type: "tool_use", id: "tu-edit", name: "Edit", input: { path: "a.ts" } },
          ],
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "tu-bash", is_error: false, content: "/tmp" },
            { type: "tool_result", tool_use_id: "tu-edit", is_error: true, content: "denied" },
          ],
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "claude-done" }) + "\\n");
      `,
    );

    writeFakeExecutable(
      dir,
      "codex",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "codex", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t-codex" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.updated", item: { id: "r1", type: "reasoning", text: "Step 1" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "Step 1 and Step 2" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.started", item: { id: "cmd1", type: "command_execution", command: "ls -la" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "ls -la", exit_code: 0 } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "a1", type: "agent_message", text: "codex-done" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      `,
    );

    writeFakeExecutable(
      dir,
      "pi",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("1.10.0"); process.exit(0); }
      appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ cli: "pi", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "pi-1", toolName: "bash", args: { cmd: "echo hi" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "pi-1", toolName: "bash", isError: false }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "pi-2", toolName: "grep", args: { q: "foo" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pi-done" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      `,
    );

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir, CODEX_HOME: join(dir, ".codex") },
      harnesses: ACP_HARNESSES.filter((h) => ["claude", "codex", "pi"].includes(h.id)),
    });

    try {
      const claudeSteps: AcpToolStep[] = [];
      const rClaude = await runner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "s-tools-claude",
        cwd: dir,
        model: "claude-opus-5-5",
        prompt: "check tools",
        onToolStep: (s) => claudeSteps.push(s),
      });
      assert.equal(rClaude.ok, true);
      const bashFinal = claudeSteps.filter((s) => s.toolCallId === "tu-bash").at(-1);
      const editFinal = claudeSteps.filter((s) => s.toolCallId === "tu-edit").at(-1);
      assert.equal(bashFinal?.status, "completed");
      assert.equal(bashFinal?.kind, "execute");
      assert.equal(editFinal?.status, "failed");
      assert.equal(editFinal?.kind, "edit");

      const codexSteps: AcpToolStep[] = [];
      const codexThoughts: string[] = [];
      const rCodex = await runner.runPromptWithFallback({
        harness: "codex",
        sessionKey: "s-tools-codex",
        cwd: dir,
        model: "gpt-5.4",
        effort: "ultra",
        prompt: "check codex",
        onToolStep: (s) => codexSteps.push(s),
        onReasoning: (t) => codexThoughts.push(t),
      });
      assert.equal(rCodex.ok, true);
      assert.equal(codexThoughts.join(""), "Step 1 and Step 2", "codex incremental reasoning must stream without duplication");
      assert.equal(codexSteps.filter((s) => s.toolCallId === "cmd1").at(-1)?.status, "completed");

      const piSteps: AcpToolStep[] = [];
      const rPiNonReasoning = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "s-tools-pi",
        cwd: dir,
        model: "openai/gpt-4o",
        effort: "high",
        prompt: "check pi non-reasoning",
        onToolStep: (s) => piSteps.push(s),
      });
      assert.equal(rPiNonReasoning.ok, true);
      assert.equal(piSteps.filter((s) => s.toolCallId === "pi-1").at(-1)?.status, "completed");
      assert.equal(piSteps.filter((s) => s.toolCallId === "pi-1").at(-1)?.kind, "execute");
      assert.equal(piSteps.filter((s) => s.toolCallId === "pi-2").at(-1)?.status, "completed", "unclosed pi tool must flush completed on agent_end");
      assert.equal(piSteps.filter((s) => s.toolCallId === "pi-2").at(-1)?.kind, "search");

      const rows = readFileSync(argvLog, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { cli: string; args: string[] });
      const codexCall = rows.find((r) => r.cli === "codex")!;
      assert.ok(codexCall.args.includes('model_reasoning_effort="ultra"'), "codex bridge in real chat (probeLive=false) must preserve ultra");
      const piCall = rows.find((r) => r.cli === "pi")!;
      assert.equal(piCall.args.includes("--thinking"), false, "pi bridge must NOT pass --thinking for reasoning:false model openai/gpt-4o");
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("DSH default-model effort patch omits empty model line while writing reasoningEffort", () => {
    const patchOnlyEffort = buildDshModelPatchYaml("", "high");
    assert.match(patchOnlyEffort, /reasoningEffort: "high"/);
    assert.doesNotMatch(patchOnlyEffort, /\bmodel:/);
  });
});
