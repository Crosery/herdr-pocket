/**
 * Unfakeable deterministic subprocess regression suite for v0.3.46-beta.31 P0 ACP fix:
 *  1. Real subprocess ACP peer reproducing `agy acp` v1.6.6 wire timing deterministically:
 *     `RESP #3 (model=gemini-helium)` returns first, while `#3`'s async `PUSH config_option_update`
 *     (`[model=gemini-helium, thought_level=high]`) arrives DURING `#4 (thought_level=low|xhigh)`
 *     before `RESP #4 ([model=gemini-helium, thought_level=low|xhigh])`.
 *  2. Delayed initial-default push (`[model=gemini-4-neon, thought_level=high]`) arriving during
 *     or right after `configure()` never clobbers confirmed model/effort.
 *  3. Single-candidate execution (`candidates.length === 1`) NEVER self-locks into 5m cooldown.
 *  4. Background `assistant:wake:*` cooldown NEVER locks out foreground `assistant:main`.
 *  5. Sanitized failure stage + `buildAcpPromptFailureEvent` observability with zero prompt leakage.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { AcpAssistantRunner, type AcpHarnessConfig } from "../src/acpAssistantRunner.ts";
import { buildAcpPromptFailureEvent, resolveConfigWriteReceipt, shouldIgnoreStaleConfigPush } from "../src/acpConfigReceipt.ts";

const DELAYED_PUSH_PEER_SCRIPT = `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
const mode = process.argv[2] || "delayed-push";
const markerFile = process.argv[3] || "";
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let sessionId = "";
let currentModel = "gemini-4-neon";
let currentEffort = "high";
let heldModelPush = null;

function makeConfig(m, e) {
  return [
    {
      id: "model",
      category: "model",
      currentValue: m,
      options: [
        { value: "gemini-4-neon", label: "Gemini Neon" },
        { value: "gemini-helium", label: "Gemini Helium" },
      ],
    },
    {
      id: "thought_level",
      category: "thought_level",
      currentValue: e,
      options: [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "XHigh" },
      ],
    },
  ];
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  const p = params || {};

  if (method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-agy", version: "1.6.6" },
        agentCapabilities: { sessionCapabilities: { load: true, close: true } },
      },
    });
  }

  if (method === "session/new") {
    sessionId = "sess-" + process.pid;
    return send({
      jsonrpc: "2.0",
      id,
      result: { sessionId, configOptions: makeConfig(currentModel, currentEffort) },
    });
  }

  if (method === "session/set_config_option") {
    if (mode === "fail-first-model" && p.configId === "model" && markerFile && !fs.existsSync(markerFile)) {
      fs.writeFileSync(markerFile, "1", "utf8");
      return send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Unknown ACP model temporarily" },
      });
    }
    if (mode === "always-refuse-effort" && p.configId === "thought_level") {
      return send({
        jsonrpc: "2.0",
        id,
        result: { configOptions: makeConfig(currentModel, "medium") },
      });
    }

    if (p.configId === "model") {
      currentModel = String(p.value);
      if (mode === "delayed-init-push") {
        // Delayed initial-default push arrives in flight BEFORE model RESP.
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions: makeConfig("gemini-4-neon", "high") },
          },
        });
      }
      // Return RESP #3 immediately, and HOLD #3's async PUSH until #4 arrives (exact agy v1.6.6 barrier!).
      heldModelPush = makeConfig(currentModel, currentEffort);
      return send({ jsonrpc: "2.0", id, result: { configOptions: makeConfig(currentModel, currentEffort) } });
    }

    if (p.configId === "thought_level") {
      // Deterministic barrier: flush #3's stale async PUSH right in the middle of #4's flight!
      if (heldModelPush) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions: heldModelPush },
          },
        });
        heldModelPush = null;
      }
      if (mode === "delayed-init-push") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions: makeConfig("gemini-4-neon", "high") },
          },
        });
      }
      currentEffort = String(p.value);
      send({ jsonrpc: "2.0", id, result: { configOptions: makeConfig(currentModel, currentEffort) } });
      if (mode === "post-configure-stale-push") {
        // Stale pre-write push arrives right AFTER #4 RESP returned!
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions: makeConfig("gemini-4-neon", "high") },
          },
        });
      }
      return;
    }

    return send({ jsonrpc: "2.0", id, result: { configOptions: makeConfig(currentModel, currentEffort) } });
  }

  if (method === "session/prompt") {
    const promptText = Array.isArray(p.prompt) ? p.prompt.map((b) => b.text || "").join("") : "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "OK|" + currentModel + "|" + currentEffort + "|" + promptText },
        },
      },
    });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }

  if (method === "session/close") {
    return send({ jsonrpc: "2.0", id, result: {} });
  }

  return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
});
`;

function createFixture(t: TestContext, mode: string, extraHarnesses: AcpHarnessConfig[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "hp-b31-acp-delayed-"));
  const scriptPath = join(dir, "fake-agy-peer.cjs");
  writeFileSync(scriptPath, DELAYED_PUSH_PEER_SCRIPT, "utf8");
  const primary: AcpHarnessConfig = {
    id: "antigravity",
    label: "Antigravity",
    command: process.execPath,
    args: [scriptPath, mode],
  };
  let nowMs = 1_700_000_000_000;
  const runner = new AcpAssistantRunner({
    harnesses: [primary, ...extraHarnesses],
    now: () => nowMs,
  });
  t.after(async () => {
    await runner.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  return { runner, cwd: dir, scriptPath, advanceClock: (ms: number) => { nowMs += ms; } };
}

describe("B31-ACP: Delayed config_option_update causal confirmation & cooldown isolation", () => {
  test("real subprocess barrier: delayed #3 PUSH arriving during #4 (low & xhigh) NEVER causes false model_unavailable", async (t) => {
    for (const effort of ["low", "xhigh"] as const) {
      const { runner, cwd } = createFixture(t, "delayed-push");
      const res = await runner.runPromptWithFallback({
        sessionKey: `assistant:main:${effort}`,
        harness: "antigravity",
        model: "gemini-helium",
        effort,
        cwd,
        prompt: "你好啊",
      });
      assert.equal(res.ok, true, `effort=${effort} must succeed despite delayed #3 push; got ${JSON.stringify(res)}`);
      assert.equal(res.usedModel, "gemini-helium");
      assert.equal(res.usedEffort, effort);
      assert.equal(res.text, `OK|gemini-helium|${effort}|你好啊`);
    }
  });

  test("delayed initial-default PUSH during or right after configure() never clobbers confirmed model/effort", async (t) => {
    for (const mode of ["delayed-init-push", "post-configure-stale-push"] as const) {
      const { runner, cwd } = createFixture(t, mode);
      const res = await runner.runPromptWithFallback({
        sessionKey: `assistant:main:${mode}`,
        harness: "antigravity",
        model: "gemini-helium",
        effort: "low",
        cwd,
        prompt: "hi",
      });
      assert.equal(res.ok, true, `mode=${mode} must succeed`);
      assert.equal(res.usedModel, "gemini-helium");
      assert.equal(res.usedEffort, "low");
    }
  });

  test("genuine effort refusal still fails closed with explicit stage=configure_effort_mismatch and single-candidate NEVER self-locks into 5m cooldown", async (t) => {
    const { runner, cwd } = createFixture(t, "always-refuse-effort");
    const first = await runner.runPromptWithFallback({
      sessionKey: "assistant:main",
      harness: "antigravity",
      model: "gemini-helium",
      effort: "xhigh",
      cwd,
      prompt: "secret-user-prompt-must-not-leak",
    });
    assert.equal(first.ok, false);
    if (!first.ok) {
      assert.equal(first.reason, "model_unavailable");
      assert.equal(first.stage, "configure_effort_mismatch");
      assert.equal(first.attempted[0]?.cooldownUntil, undefined, "single-candidate failure must NEVER write 5m cooldown");
      const diag = buildAcpPromptFailureEvent({
        harness: "antigravity",
        model: "gemini-helium",
        effort: "xhigh",
        sessionKey: "assistant:main",
        res: first,
        ms: 42,
      });
      assert.equal(diag.reason, "model_unavailable");
      assert.equal(diag.stage, "configure_effort_mismatch");
      assert.equal(JSON.stringify(diag).includes("secret-user-prompt"), false);
    }

    // Immediate retry with single candidate MUST execute (not 1ms cooldown_skip!).
    const retry = await runner.runPromptWithFallback({
      sessionKey: "assistant:main",
      harness: "antigravity",
      model: "gemini-helium",
      effort: "medium",
      cwd,
      prompt: "retry",
    });
    assert.equal(retry.ok, true, "single-candidate retry must not be blocked by self-lock cooldown");
    assert.equal(retry.usedEffort, "medium");
  });

  test("background woken cooldown NEVER locks out foreground assistant:main on the same harness+model", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b31-acp-bg-iso-"));
    const scriptPath = join(dir, "fake-peer.cjs");
    writeFileSync(scriptPath, DELAYED_PUSH_PEER_SCRIPT, "utf8");
    const markerFile = join(dir, "failed-once.flag");
    const primary: AcpHarnessConfig = {
      id: "antigravity",
      label: "Antigravity",
      command: process.execPath,
      args: [scriptPath, "fail-first-model", markerFile],
    };
    const backup: AcpHarnessConfig = {
      id: "codex",
      label: "Codex",
      command: process.execPath,
      args: [scriptPath, "delayed-push"],
    };
    const runner = new AcpAssistantRunner({ harnesses: [primary, backup] });
    t.after(async () => {
      await runner.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    // Background woken turn has a fallback candidate -> primary fails once and enters BG cooldown, falling back to codex.
    const bg = await runner.runPromptWithFallback({
      sessionKey: "assistant:woken",
      harness: "antigravity",
      model: "gemini-helium",
      effort: "low",
      fallbacks: [{ harness: "codex", model: "gemini-helium" }],
      cwd: dir,
      prompt: "wake check",
    });
    assert.equal(bg.ok, true);
    assert.equal(bg.usedHarness, "codex");
    assert.equal(bg.attempted[0]?.status, "failed");
    assert.ok(bg.attempted[0]?.cooldownUntil, "multi-candidate background failure records BG cooldown");

    // Foreground assistant:main immediately uses primary antigravity/gemini-helium (isolated from BG cooldown!).
    const fg = await runner.runPromptWithFallback({
      sessionKey: "assistant:main",
      harness: "antigravity",
      model: "gemini-helium",
      effort: "low",
      fallbacks: [{ harness: "codex", model: "gemini-helium" }],
      cwd: dir,
      prompt: "你好啊",
    });
    assert.equal(fg.ok, true);
    assert.equal(fg.usedHarness, "antigravity", "foreground assistant:main must NEVER be locked out by background wake cooldown");
    assert.equal(fg.attempted[0]?.status, "ok");
  });

  test("pure resolveConfigWriteReceipt preserves confirmed RESP priority while falling back to push for alias & empty-config peers", () => {
    const confirmed = resolveConfigWriteReceipt({
      result: { configOptions: [{ id: "model", currentValue: "gemini-helium" }, { id: "thought_level", currentValue: "low" }] },
      pushedDuringCall: [{ id: "model", currentValue: "gemini-helium" }, { id: "thought_level", currentValue: "high" }],
      expect: { kind: "effort", value: "low", expectedModel: "gemini-helium" },
    });
    assert.equal(confirmed.authoritativeConfirmed, true);
    assert.equal(confirmed.effort, "low");

    const aliasPush = resolveConfigWriteReceipt({
      result: { configOptions: [{ id: "vendorModel", category: "model", currentValue: "stale-name" }] },
      pushedDuringCall: [{ id: "vendorModel", category: "model", currentValue: "canonical-name" }],
      expect: { kind: "model", value: "alias" },
    });
    assert.equal(aliasPush.authoritativeConfirmed, false);
    assert.equal(aliasPush.model, "canonical-name");

    const emptyRespPush = resolveConfigWriteReceipt({
      result: { configOptions: [] },
      pushedDuringCall: [{ id: "reasoning_effort", category: "thought_level", currentValue: "high" }],
      expect: { kind: "effort", value: "high" },
    });
    assert.equal(emptyRespPush.effort, "high");

    // P2 #3: delayed push carrying confirmed.previousModel is ignored within the guard window.
    assert.equal(
      shouldIgnoreStaleConfigPush(
        [{ id: "model", currentValue: "gemini-old" }, { id: "thought_level", currentValue: "high" }],
        { model: "gemini-helium", previousModel: "gemini-old", effort: "low", confirmedAtMs: 1_000 },
        1_500,
      ),
      true,
    );
  });
});
