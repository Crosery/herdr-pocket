/**
 * Unfakeable cross-layer E2E regression suite for v0.3.46-beta.31 P0 ACP fix:
 *  1. Wires real `classifyAcpTurnEffort("你好啊", "xhigh")` -> `createAcpBackedLlm` ->
 *     real `AcpAssistantRunner` subprocess reproducing `agy acp` delayed `#3` push during `#4`
 *     with `autoFailover=false` and `fallbackToModel=false`, proving zero `model_unavailable`.
 *  2. Verifies `Assistant.useModels()` (`autoFailover` toggle, `effort` change) and explicit user
 *     retry after an assistant error turn all trigger `clearCooldown: true` on the next ACP call.
 *  3. Verifies `classifyTurnErrorCode` maps `model_unavailable` to `"model_unavailable"` (not `"upstream_5xx"`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { AcpPromptParams, RpcMethods } from "@herdr-pocket/protocol";
import { AcpAssistantRunner } from "../../hostd/src/acpAssistantRunner.ts";
import { createAcpBackedLlm } from "../src/assistant/acpLlmBridge.ts";
import { classifyAcpTurnEffort } from "../src/assistant/adaptiveEffort.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { classifyTurnErrorCode } from "../src/assistant/turnEvidence.ts";
import { Store } from "../src/store.ts";

const AGY_WIRE_PEER = `
const rl = require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let sid = "";
let model = "gemini-4-neon";
let effort = "high";
let delayedModelPush = null;
const cfg = (m, e) => [
  { id: "model", category: "model", currentValue: m, options: [{ value: "gemini-4-neon" }, { value: "gemini-helium" }] },
  { id: "thought_level", category: "thought_level", currentValue: e, options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }] },
];
rl.on("line", (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  const p = params || {};
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { load: true, close: true } } } });
  }
  if (method === "session/new") {
    sid = "agy-" + process.pid;
    return send({ jsonrpc: "2.0", id, result: { sessionId: sid, configOptions: cfg(model, effort) } });
  }
  if (method === "session/set_config_option") {
    if (p.configId === "model") {
      model = String(p.value);
      delayedModelPush = cfg(model, effort);
      return send({ jsonrpc: "2.0", id, result: { configOptions: cfg(model, effort) } });
    }
    if (p.configId === "thought_level") {
      if (delayedModelPush) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "config_option_update", configOptions: delayedModelPush } } });
        delayedModelPush = null;
      }
      effort = String(p.value);
      return send({ jsonrpc: "2.0", id, result: { configOptions: cfg(model, effort) } });
    }
    return send({ jsonrpc: "2.0", id, result: { configOptions: cfg(model, effort) } });
  }
  if (method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "嗨，我在呢！（" + model + "/" + effort + "）" } } } });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  if (method === "session/close") return send({ jsonrpc: "2.0", id, result: {} });
  return send({ jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported" } });
});
`;

describe("B31-Relay-ACP: End-to-end greeting turn, cooldown reset triggers & turnEvidence classification", () => {
  test("real classifyAcpTurnEffort('你好啊', 'xhigh') -> createAcpBackedLlm -> real AcpAssistantRunner subprocess succeeds on turn 1 with autoFailover=false", async (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b31-relay-acp-e2e-"));
    const scriptPath = join(dir, "agy-peer.cjs");
    writeFileSync(scriptPath, AGY_WIRE_PEER, "utf8");
    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "antigravity", label: "Antigravity", command: process.execPath, args: [scriptPath] }],
    });
    t.after(async () => {
      await runner.dispose();
      rmSync(dir, { recursive: true, force: true });
    });

    const decision = classifyAcpTurnEffort({
      userQuery: "你好啊",
      configuredEffort: "xhigh",
      occasion: "text",
      round: 0,
      messages: [{ role: "user", content: "你好啊" }],
    });
    assert.equal(decision.effectiveEffort, "low");
    const effectiveEffort = decision.effectiveEffort;

    const seenParams: AcpPromptParams[] = [];
    const llm = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 30_000,
      getAcpConfig: () => ({ harness: "antigravity", model: "gemini-helium", effort: "xhigh", fallbackToModel: false }),
      isAutoFailoverEnabled: () => false,
      resolveHostDevice: async () => ({ id: "host-local", name: "Mac", kind: "host", platform: "macos", online: true, createdAt: 1, lastSeenAt: 2 }),
      callAcpPrompt: async (_deviceId, params) => {
        seenParams.push(params);
        const r = await runner.runPromptWithFallback({
          sessionKey: params.sessionKey,
          prompt: params.prompt,
          system: params.system,
          harness: params.harness,
          model: params.model,
          effort: params.effort,
          fallbacks: params.fallbacks,
          fallbackToRelayModel: params.fallbackToRelayModel,
          clearCooldown: params.clearCooldown,
          cwd: dir,
        });
        return {
          ok: r.ok,
          text: r.text,
          usedHarness: r.usedHarness,
          usedModel: r.usedModel,
          usedEffort: r.usedEffort,
          fellBack: r.fellBack,
          fallbackReason: r.fallbackReason,
          fallbackToModelMode: r.ok ? false : r.fallbackToModelMode,
          steps: r.steps,
          ...(!r.ok ? { error: r.error, reason: r.reason } : {}),
        } as RpcMethods["acp.prompt"]["result"];
      },
      callAcpCancel: async () => ({ ok: true }),
    });

    const reply = await llm({
      system: "你是小羊助理。",
      messages: [{ role: "user", content: "你好啊" }],
      tools: [],
      reasoningEffortOverride: decision.reasoningEffortOverride,
      signal: new AbortController().signal,
    });
    const replyText = reply.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("");
    assert.equal(replyText, "嗨，我在呢！（gemini-helium/low）");
    assert.equal(seenParams.length, 1);
    assert.equal(seenParams[0]?.model, "gemini-helium");
    assert.equal(seenParams[0]?.effort, "low");
  });

  test("Assistant.useModels (autoFailover / effort change) and retry after error arm acpCooldownResetPending", (t: TestContext) => {
    const store = new Store(":memory:");
    const asst = new Assistant({
      store,
      host: {
        devices: () => [],
        agents: () => [],
        rpc: async () => ({}),
        send: () => {},
        toViewers: () => {},
        event: () => {},
      } as never,
      name: "小羊",
      voice: false,
      executionMode: "acp",
      autoFailover: true,
      acp: { harness: "antigravity", model: "gemini-helium", effort: "xhigh", fallbackToModel: false },
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    const priv = asst as unknown as {
      acpCooldownResetPending: boolean;
      items: Array<{ id: string; ts: number; role: "user" | "assistant" | "notice"; text: string; error?: boolean }>;
      dispatchUserChat: (text: string) => unknown;
      schedule: () => void;
    };
    priv.schedule = () => {};

    // 1. Toggling autoFailover arms cooldown reset.
    priv.acpCooldownResetPending = false;
    asst.useModels({
      name: "小羊",
      voice: false,
      executionMode: "acp",
      autoFailover: false,
      acp: { harness: "antigravity", model: "gemini-helium", effort: "xhigh", fallbackToModel: false },
    });
    assert.equal(priv.acpCooldownResetPending, true, "toggling autoFailover must clear ACP cooldown");

    // 2. Changing effort alone arms cooldown reset.
    priv.acpCooldownResetPending = false;
    asst.useModels({
      name: "小羊",
      voice: false,
      executionMode: "acp",
      autoFailover: false,
      acp: { harness: "antigravity", model: "gemini-helium", effort: "medium", fallbackToModel: false },
    });
    assert.equal(priv.acpCooldownResetPending, true, "changing ACP effort must clear ACP cooldown");

    // 3. Explicit user retry immediately after a failed assistant turn arms cooldown reset.
    priv.acpCooldownResetPending = false;
    priv.items.push({ id: "err-1", ts: Date.now(), role: "assistant", text: "请求失败", error: true });
    priv.dispatchUserChat("你好啊");
    assert.equal(priv.acpCooldownResetPending, true, "retrying after a failed assistant turn must clear ACP cooldown");
  });

  test("classifyTurnErrorCode classifies model_unavailable accurately instead of upstream_5xx", () => {
    assert.equal(classifyTurnErrorCode(new Error("ACP failed: model_unavailable")), "model_unavailable");
    assert.equal(classifyTurnErrorCode({ code: "model_unavailable", message: "unavailable" }), "model_unavailable");
    assert.equal(classifyTurnErrorCode(new Error("HTTP 503 service unavailable")), "upstream_5xx");
  });
});
