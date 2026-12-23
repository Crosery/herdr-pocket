import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, test } from "node:test";
import {
  AcpAssistantRunner,
  CLAUDE_ACP_SILENT_ENV_DEFAULTS,
  applyClaudeAcpSilentEnvDefaults,
  type AcpRunnerDeps,
} from "../src/acpAssistantRunner.ts";
import {
  CLAUDE_BRIDGE_SILENT_ENV_DEFAULTS,
  buildBuiltinBridgeChildEnv,
} from "../src/acpBuiltinBridges.ts";

// Minimal in-process ACP peer that echoes received silent env vars back as agent_message_chunk.
const ENV_ECHO_PEER = String.raw`
const { createInterface } = require('node:readline');
const lines = createInterface({ input: process.stdin });
const write = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
let sessionId = 'env-echo-session';
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    return write({
      id: frame.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'env-echo', version: '1.0.0' },
        agentCapabilities: { loadSession: false, sessionCapabilities: {} },
      },
    });
  }
  if (frame.method === 'session/new') {
    return write({ id: frame.id, result: { sessionId } });
  }
  if (frame.method === 'session/prompt') {
    const payload = JSON.stringify({
      silentTurn: process.env.CLAUDE_CODE_SILENT_TURN_REMINDER ?? null,
      todoReminder: process.env.CLAUDE_CODE_TODO_REMINDER_MODE ?? null,
    });
    write({
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: payload } },
      },
    });
    return write({ id: frame.id, result: { stopReason: 'end_turn' } });
  }
  if (frame.id !== undefined) {
    return write({ id: frame.id, result: {} });
  }
});
lines.on('close', () => process.exit(0));
`;

function createRunnerWithCapturedEnv(baseEnv: NodeJS.ProcessEnv): {
  runner: AcpAssistantRunner;
  capturedEnvs: NodeJS.ProcessEnv[];
} {
  const capturedEnvs: NodeJS.ProcessEnv[] = [];
  const deps: AcpRunnerDeps = {
    env: baseEnv,
    harnesses: [
      { id: "claude", label: "Claude", command: process.execPath, args: ["-e", ENV_ECHO_PEER] },
      { id: "codex", label: "Codex", command: process.execPath, args: ["-e", ENV_ECHO_PEER] },
    ],
    spawn: (bin, args, options) => {
      capturedEnvs.push({ ...(options.env ?? {}) });
      return spawn(bin, args, {
        ...options,
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    },
  };
  const runner = new AcpAssistantRunner(deps);
  return { runner, capturedEnvs };
}

describe("Track 2 P0: Hostd Claude ACP silent env defaults & explicit user override preservation", () => {
  test("applyClaudeAcpSilentEnvDefaults injects default silent/todo env vars and respects explicit overrides", () => {
    assert.equal(CLAUDE_ACP_SILENT_ENV_DEFAULTS.CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
    assert.equal(CLAUDE_ACP_SILENT_ENV_DEFAULTS.CLAUDE_CODE_TODO_REMINDER_MODE, "off");

    const defaulted = applyClaudeAcpSilentEnvDefaults({ PATH: "/usr/bin" });
    assert.equal(defaulted.CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
    assert.equal(defaulted.CLAUDE_CODE_TODO_REMINDER_MODE, "off");
    assert.equal(defaulted.PATH, "/usr/bin");

    // Explicit user overrides (including non-default or empty string) must never be clobbered
    const overridden = applyClaudeAcpSilentEnvDefaults({
      CLAUDE_CODE_SILENT_TURN_REMINDER: "1",
      CLAUDE_CODE_TODO_REMINDER_MODE: "verbose",
    });
    assert.equal(overridden.CLAUDE_CODE_SILENT_TURN_REMINDER, "1");
    assert.equal(overridden.CLAUDE_CODE_TODO_REMINDER_MODE, "verbose");

    const emptyOverride = applyClaudeAcpSilentEnvDefaults({
      CLAUDE_CODE_SILENT_TURN_REMINDER: "",
      CLAUDE_CODE_TODO_REMINDER_MODE: "",
    });
    assert.equal(emptyOverride.CLAUDE_CODE_SILENT_TURN_REMINDER, "");
    assert.equal(emptyOverride.CLAUDE_CODE_TODO_REMINDER_MODE, "");
  });

  test("buildBuiltinBridgeChildEnv applies Claude silent defaults ONLY to claude-cli and preserves explicit overrides", () => {
    assert.equal(CLAUDE_BRIDGE_SILENT_ENV_DEFAULTS.CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
    assert.equal(CLAUDE_BRIDGE_SILENT_ENV_DEFAULTS.CLAUDE_CODE_TODO_REMINDER_MODE, "off");

    const claudeEnv = buildBuiltinBridgeChildEnv("claude-cli", { PATH: "/usr/bin" });
    assert.equal(claudeEnv.CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
    assert.equal(claudeEnv.CLAUDE_CODE_TODO_REMINDER_MODE, "off");

    const claudeCustom = buildBuiltinBridgeChildEnv("claude-cli", {
      CLAUDE_CODE_SILENT_TURN_REMINDER: "1",
      CLAUDE_CODE_TODO_REMINDER_MODE: "on",
    });
    assert.equal(claudeCustom.CLAUDE_CODE_SILENT_TURN_REMINDER, "1");
    assert.equal(claudeCustom.CLAUDE_CODE_TODO_REMINDER_MODE, "on");

    // Non-Claude bridges must not receive Claude-specific env injections
    const codexEnv = buildBuiltinBridgeChildEnv("codex-cli", { PATH: "/usr/bin" });
    assert.equal(codexEnv.CLAUDE_CODE_SILENT_TURN_REMINDER, undefined);
    assert.equal(codexEnv.CLAUDE_CODE_TODO_REMINDER_MODE, undefined);

    const piEnv = buildBuiltinBridgeChildEnv("pi-cli", { PATH: "/usr/bin" });
    assert.equal(piEnv.CLAUDE_CODE_SILENT_TURN_REMINDER, undefined);
    assert.equal(piEnv.CLAUDE_CODE_TODO_REMINDER_MODE, undefined);
  });

  test("AcpAssistantRunner live spawn passes Claude silent defaults to child process and respects explicit user overrides", async () => {
    // 1. Default Claude harness launch injects both silent knobs into the spawned child process
    const { runner: defaultRunner, capturedEnvs: defaultEnvs } = createRunnerWithCapturedEnv({
      PATH: process.env.PATH ?? "/usr/bin",
    });
    try {
      const res = await defaultRunner.runPromptWithFallback({
        sessionKey: "test:claude:default-env",
        prompt: "hello",
        harness: "claude",
      });
      assert.equal(res.ok, true);
      assert.ok(defaultEnvs.length >= 1);
      assert.equal(defaultEnvs[0]!.CLAUDE_CODE_SILENT_TURN_REMINDER, "0");
      assert.equal(defaultEnvs[0]!.CLAUDE_CODE_TODO_REMINDER_MODE, "off");
      const echoed = JSON.parse(res.text) as { silentTurn: string | null; todoReminder: string | null };
      assert.equal(echoed.silentTurn, "0");
      assert.equal(echoed.todoReminder, "off");
    } finally {
      await defaultRunner.dispose();
    }

    // 2. Explicit user override in env is faithfully forwarded untouched
    const { runner: customRunner, capturedEnvs: customEnvs } = createRunnerWithCapturedEnv({
      PATH: process.env.PATH ?? "/usr/bin",
      CLAUDE_CODE_SILENT_TURN_REMINDER: "1",
      CLAUDE_CODE_TODO_REMINDER_MODE: "on",
    });
    try {
      const res = await customRunner.runPromptWithFallback({
        sessionKey: "test:claude:custom-env",
        prompt: "hello",
        harness: "claude",
      });
      assert.equal(res.ok, true);
      assert.equal(customEnvs[0]!.CLAUDE_CODE_SILENT_TURN_REMINDER, "1");
      assert.equal(customEnvs[0]!.CLAUDE_CODE_TODO_REMINDER_MODE, "on");
      const echoed = JSON.parse(res.text) as { silentTurn: string | null; todoReminder: string | null };
      assert.equal(echoed.silentTurn, "1");
      assert.equal(echoed.todoReminder, "on");
    } finally {
      await customRunner.dispose();
    }

    // 3. Non-Claude harness (codex) does NOT receive Claude-specific silent env defaults
    const { runner: codexRunner, capturedEnvs: codexEnvs } = createRunnerWithCapturedEnv({
      PATH: process.env.PATH ?? "/usr/bin",
    });
    try {
      const res = await codexRunner.runPromptWithFallback({
        sessionKey: "test:codex:no-claude-env",
        prompt: "hello",
        harness: "codex",
      });
      assert.equal(res.ok, true);
      assert.equal(codexEnvs[0]!.CLAUDE_CODE_SILENT_TURN_REMINDER, undefined);
      assert.equal(codexEnvs[0]!.CLAUDE_CODE_TODO_REMINDER_MODE, undefined);
    } finally {
      await codexRunner.dispose();
    }
  });
});
