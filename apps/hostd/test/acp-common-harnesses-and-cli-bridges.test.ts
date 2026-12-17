import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  ACP_DEFAULT_LIMITS,
  ACP_HARNESSES,
  AcpAssistantRunner,
} from "../src/acpAssistantRunner.ts";

const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
const ONE_YEAR_MS = 365 * ONE_DAY_MS;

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

describe("ACP full-spectrum common harnesses & built-in zero-bridge CLI adapters", () => {
  test("registers all commonly used coding agent harnesses in ACP_HARNESSES with named timeout constants", () => {
    const expectedIds = [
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
      "qwen",
      "goose",
      "antigravity",
    ];
    for (const id of expectedIds) {
      assert.ok(
        ACP_HARNESSES.some((h) => h.id === id),
        `ACP_HARNESSES must include common harness "${id}"`,
      );
    }
    assert.ok(
      ACP_DEFAULT_LIMITS.probeTimeoutMs >= 15_000,
      "ACP_DEFAULT_LIMITS.probeTimeoutMs must accommodate cold-start ACP servers without bare magic numbers",
    );
  });

  test("discovers and runs claude, codex, and pi via built-in ACP bridges when external *-acp wrappers are absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-bridges-"));
    const codexHome = join(dir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), 'model = "mox/gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n', "utf8");

    // Fake `claude` CLI speaking `--output-format stream-json` without `claude-agent-acp`
    writeFakeExecutable(
      dir,
      "claude",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version") || args.includes("-v")) {
        console.log("2.1.330 (Claude Code)");
        process.exit(0);
      }
      const modelIdx = args.indexOf("--model");
      const model = modelIdx >= 0 ? args[modelIdx + 1] : "claude-sonnet-4-6";
      const resumeIdx = args.indexOf("--resume");
      const sidIdx = args.indexOf("--session-id");
      const sid = (resumeIdx >= 0 ? args[resumeIdx + 1] : null) || (sidIdx >= 0 ? args[sidIdx + 1] : "claude-sess-1");
      const prompt = args[args.length - 1] || "";
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid, model }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "assistant",
        session_id: sid,
        message: { content: [{ type: "thinking", thinking: "思考中" }, { type: "text", text: "Claude桥接:" + model + ":" + prompt }] }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: sid, result: "Claude桥接:" + model + ":" + prompt }) + "\\n");
      `,
    );

    // Fake `codex` CLI speaking `codex exec --json` & `codex exec resume <id> --json` without `codex-acp`
    writeFakeExecutable(
      dir,
      "codex",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version") || args.includes("-V")) {
        console.log("codex-cli 0.118.0");
        process.exit(0);
      }
      const isResume = args[0] === "exec" && args[1] === "resume";
      const modelIdx = args.indexOf("-m");
      const model = modelIdx >= 0 ? args[modelIdx + 1] : "mox/gpt-6.3-astra";
      const tid = isResume ? args[2] : "thread-codex-42";
      const prompt = args[args.length - 1] || "";
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: tid }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "reasoning", text: "推理步骤" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "Codex桥接:" + tid + ":" + model + ":" + prompt } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      `,
    );

    // Fake `pi` CLI speaking `pi -p --mode json`
    writeFakeExecutable(
      dir,
      "pi",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version") || args.includes("-v")) {
        console.log("0.62.0");
        process.exit(0);
      }
      const prompt = args[args.length - 1] || "";
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Pi桥接:" + prompt } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      `,
    );

    let nowMs = 1_760_000_000_000;
    const runner = new AcpAssistantRunner({
      env: {
        PATH: dir,
        HOME: dir,
        CODEX_HOME: codexHome,
      },
      now: () => nowMs,
      harnesses: ACP_HARNESSES.filter((h) => ["claude", "codex", "pi", "omp"].includes(h.id)),
    });

    try {
      const discovered = await runner.discoverAcpHarnesses({ cwd: dir });
      const byId = new Map(discovered.map((d) => [d.id, d]));
      assert.equal(byId.get("claude")?.available, true, "claude CLI must be available via built-in ACP bridge");
      assert.equal(byId.get("codex")?.available, true, "codex CLI must be available via built-in ACP bridge");
      assert.equal(byId.get("pi")?.available, true, "pi CLI must be available via built-in ACP bridge");
      assert.equal(byId.get("omp")?.available, false, "uninstalled omp must swiftly report available=false");
      assert.ok(
        byId.get("codex")?.models?.some((m) => m.id === "mox/gpt-6.3-astra"),
        "codex built-in bridge must surface user's configured default model from config.toml",
      );

      // Run multi-turn prompt on claude built-in bridge + test ±24h and ±1y clock skew resilience
      const r1 = await runner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "asst-main",
        cwd: dir,
        model: "claude-opus-4-6",
        prompt: "第一轮",
      });
      assert.equal(r1.ok, true);
      assert.match(r1.text, /Claude桥接:claude-opus-4-6:第一轮/);

      // Jump clock backward -24h and forward +1y: active session and turn correlation must never break
      nowMs -= ONE_DAY_MS;
      const r2 = await runner.runPromptWithFallback({
        harness: "codex",
        sessionKey: "asst-codex",
        cwd: dir,
        prompt: "第二轮",
      });
      assert.equal(r2.ok, true);
      assert.match(r2.text, /Codex桥接:thread-codex-42:mox\/gpt-6.3-astra:第二轮/);

      nowMs += ONE_YEAR_MS;
      const r3 = await runner.runPromptWithFallback({
        harness: "codex",
        sessionKey: "asst-codex",
        cwd: dir,
        prompt: "续接会话",
      });
      assert.equal(r3.ok, true);
      assert.match(r3.text, /Codex桥接:thread-codex-42:/, "codex built-in bridge must resume the existing thread_id");

      const r4 = await runner.runPromptWithFallback({
        harness: "pi",
        sessionKey: "asst-pi",
        cwd: dir,
        prompt: "你好Pi",
      });
      assert.equal(r4.ok, true);
      assert.match(r4.text, /Pi桥接:你好Pi/);
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
