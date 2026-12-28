import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import {
  REDACTED_SECRET_MARKER,
  type AcpHarnessInfoView,
  type AcpPromptStreamEvent,
  type Agent,
  type Device,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import {
  computeSafeStreamedTextPrefix,
  createAcpBackedLlm,
  parseAcpStructuredToolCalls,
} from "../src/assistant/acpLlmBridge.ts";
import { makeLlm, type LlmRequest, type LlmTarget, type Protocol, type ToolDef } from "../src/assistant/llm.ts";
import { SingleOutboundGateway } from "../src/assistant/outboundGateway.ts";
import { RuntimeVaultInjector } from "../src/assistant/safetyBoundary.ts";
import { parseWakeWithMemories, splitScript, stripMd } from "../src/assistant/speech.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const SAMPLE_TOOLS: ToolDef[] = [
  {
    name: "read_agent",
    description: "读取终端或对话",
    input_schema: { type: "object", properties: { agent: { type: "string" }, what: { type: "string" }, lines: { type: "number" } } },
  },
];

// ---------------------------------------------------------------------------
// T-019: roomOutputFilter deterministic trailing-'5' & overlap regressions
// ---------------------------------------------------------------------------

test("T-019: roomOutputFilter redacts complete secrets ending in '5' (base64 collision) and never truncates marker", () => {
  const vault = new RuntimeVaultInjector();
  const safe = "普通说明：";
  for (const hex of "0123456789abcdef") {
    const secret = `密封-00000000-0000-4000-8000-00000000000${hex}`;
    const key = `k_${hex}`;
    vault.setSecret(key, secret);
    const filter = vault.roomOutputFilter();
    assert.equal(filter(safe + secret.slice(0, -1), true), safe, `incomplete secret ending in ${hex} must stay held`);
    assert.equal(
      filter(safe + secret, true),
      safe + REDACTED_SECRET_MARKER,
      `complete secret ending in ${hex} must redact immediately in partial mode`,
    );
    vault.deleteSecret(key);
    assert.equal(
      filter(safe + secret, true),
      safe + REDACTED_SECRET_MARKER,
      `deleted secret ending in ${hex} remains redacted for in-flight stream`,
    );
  }

  // Secret starting with ']' (last char of REDACTED_SECRET_MARKER) must never chop the marker.
  const bracketVault = new RuntimeVaultInjector();
  bracketVault.setSecret("b", "]secret-tail-99");
  const bracketFilter = bracketVault.roomOutputFilter();
  assert.equal(bracketFilter("ok ]secret-tail-99", true), `ok ${REDACTED_SECRET_MARKER}`);

  // Overlapping secrets: complete secret1 followed by partial tail of secret2 must not leak tail.
  const overlapVault = new RuntimeVaultInjector();
  overlapVault.setSecret("s1", "ABCD");
  overlapVault.setSecret("s2", "CDEFGH");
  const overlapFilter = overlapVault.roomOutputFilter();
  assert.equal(overlapFilter("ok ABCDEFG", true), `ok ${REDACTED_SECRET_MARKER}`);
  assert.equal(overlapFilter("ok ABCDEFGH", false), `ok AB${REDACTED_SECRET_MARKER}`);
});

// ---------------------------------------------------------------------------
// T-040: DSML / XML tool-call parsing, stream gating, stripping & retries
// ---------------------------------------------------------------------------

test("T-040: acpLlmBridge gates streaming DSML, parses allowed calls, and strips disallowed calls / toolChoice=none", async () => {
  const hostDev: Device = { id: "host-1", kind: "host", name: "Mac", online: true, createdAt: 1, lastSeenAt: 1 };
  const allowedDsml =
    '<｜DSML｜calls><｜DSML｜invoke name="read_agent"><｜DSML｜parameter name="agent" string="true">host-1/hc:vod</｜DSML｜parameter><｜DSML｜parameter name="what" string="true">term</｜DSML｜parameter><｜DSML｜parameter name="lines" string="false">40</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>';
  const disallowedDsml =
    '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="skill_list">\n\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';

  const parsed = parseAcpStructuredToolCalls(allowedDsml, new Set(["read_agent"]), "r0");
  assert.equal(parsed.calls.length, 1);
  assert.deepEqual(parsed.calls[0]?.input, { agent: "host-1/hc:vod", what: "term", lines: 40 });
  assert.equal(parsed.cleanText, "");

  assert.equal(computeSafeStreamedTextPrefix("准备查看\n<｜｜DSML"), "准备查看\n");
  assert.equal(computeSafeStreamedTextPrefix("准备查看\n<｜DSML｜calls>"), "准备查看\n");

  let streamHandler: ((ev: AcpPromptStreamEvent) => void) | undefined;
  let nextReply = allowedDsml;
  const bridge = createAcpBackedLlm({
    sessionKey: "assistant:test",
    timeoutMs: 5_000,
    getAcpConfig: () => ({ harness: "codebuddy", model: "deepseek-v4.1-flash", fallbackToModel: false }),
    resolveHostDevice: () => hostDev,
    registerStream: (_id, _dev, onEvent) => {
      streamHandler = onEvent;
      return () => { streamHandler = undefined; };
    },
    callAcpPrompt: async () => {
      for (const ch of nextReply) {
        streamHandler?.({ kind: "delta", delta: ch });
      }
      return { ok: true, text: nextReply, usedHarness: "codebuddy", usedModel: "deepseek-v4.1-flash" };
    },
  });

  // 1. Allowed DSML streams zero raw markup and converts into structured tool_use
  const streamed1: string[] = [];
  const res1 = await bridge({
    system: "sys",
    messages: [{ role: "user", content: "看看终端" }],
    tools: SAMPLE_TOOLS,
    onText: (d) => streamed1.push(d),
  });
  assert.equal(streamed1.join(""), "");
  assert.equal(res1.stopReason, "tool_use");
  assert.equal(res1.content[0]?.type, "tool_use");
  assert.deepEqual(res1.content[0]?.type === "tool_use" ? res1.content[0].input : null, {
    agent: "host-1/hc:vod",
    what: "term",
    lines: 40,
  });

  // 2. Disallowed DSML (skill_list) streams zero raw markup and returns empty content (never raw tags)
  nextReply = disallowedDsml;
  const streamed2: string[] = [];
  const res2 = await bridge({
    system: "sys",
    messages: [{ role: "user", content: "快速操作看看" }],
    tools: SAMPLE_TOOLS,
    onText: (d) => streamed2.push(d),
  });
  assert.equal(streamed2.join(""), "");
  assert.deepEqual(res2.content, []);

  // 3. toolChoice === "none" strips DSML while preserving real prose
  nextReply = `已完成检查。\n${allowedDsml}`;
  const streamed3: string[] = [];
  const res3 = await bridge({
    system: "sys",
    messages: [{ role: "user", content: "总结" }],
    tools: SAMPLE_TOOLS,
    toolChoice: "none",
    onText: (d) => streamed3.push(d),
  });
  assert.doesNotMatch(streamed3.join(""), /DSML/);
  assert.equal(res3.stopReason, "end_turn");
  assert.deepEqual(res3.content, [{ type: "text", text: "已完成检查。" }]);
});

test("T-040: llm.ts centrally gates streaming & parses/strips DSML across all 5 HTTP wire protocols", async (t: TestContext) => {
  const protocols: Protocol[] = ["openai", "openai-responses", "anthropic", "gemini", "ollama"];
  let mode: "allowed_dsml" | "disallowed_dsml" | "benign_lt" = "allowed_dsml";
  const dsmlAllowed =
    '先读取：\n<｜DSML｜calls><｜DSML｜invoke name="read_agent"><｜DSML｜parameter name="agent" string="true">a1</｜DSML｜parameter><｜DSML｜parameter name="lines" string="false">20</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>';
  const dsmlDenied =
    '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="skill_list">\n\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';

  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const url = req.url ?? "";
    const payloadText = mode === "allowed_dsml" ? dsmlAllowed : mode === "disallowed_dsml" ? dsmlDenied : "结果 1 <";
    const chunks = Array.from(payloadText);

    if (url.includes("/api/chat")) {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      for (const ch of chunks) res.write(`${JSON.stringify({ message: { role: "assistant", content: ch }, done: false })}\n`);
      res.end(`${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop" })}\n`);
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (url.includes("/v1/messages")) {
      res.write(`data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
      for (const ch of chunks) {
        res.write(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ch } })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`);
      res.end();
      return;
    }
    if (url.includes(":streamGenerateContent")) {
      for (const ch of chunks) {
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: ch }] } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] })}\n\n`);
      res.end();
      return;
    }
    if (url.includes("/responses")) {
      for (const ch of chunks) {
        res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: ch })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`);
      res.end();
      return;
    }
    for (const ch of chunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: ch } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://localhost:${addr.port}`;

  for (const protocol of protocols) {
    const target: LlmTarget = { provider: `p_${protocol}`, protocol, baseUrl, auth: "none", model: "demo-model" };
    const llm = makeLlm({ targets: [target] });

    mode = "allowed_dsml";
    const streamedAllowed: string[] = [];
    const r1 = await llm({
      system: "sys",
      messages: [{ role: "user", content: "查终端" }],
      tools: SAMPLE_TOOLS,
      onText: (d) => streamedAllowed.push(d),
    });
    assert.doesNotMatch(streamedAllowed.join(""), /DSML/, `${protocol}: raw DSML leaked during stream`);
    assert.equal(r1.stopReason, "tool_use", `${protocol}: expected tool_use`);
    const callBlock = r1.content.find((b) => b.type === "tool_use");
    assert.ok(callBlock && callBlock.type === "tool_use", `${protocol}: expected parsed tool_use`);
    assert.equal(callBlock.name, "read_agent");
    assert.deepEqual(callBlock.input, { agent: "a1", lines: 20 });

    mode = "disallowed_dsml";
    const streamedDenied: string[] = [];
    await assert.rejects(
      () =>
        llm({
          system: "sys",
          messages: [{ role: "user", content: "执行" }],
          tools: SAMPLE_TOOLS,
          onText: (d) => streamedDenied.push(d),
        }),
      /empty answer/,
      `${protocol}: disallowed DSML must be rejected as empty instead of returned raw`,
    );
    assert.equal(streamedDenied.join(""), "", `${protocol}: disallowed DSML leaked to onText`);

    mode = "benign_lt";
    const streamedBenign: string[] = [];
    const r3 = await llm({
      system: "sys",
      messages: [{ role: "user", content: "对比" }],
      tools: SAMPLE_TOOLS,
      onText: (d) => streamedBenign.push(d),
    });
    assert.equal(streamedBenign.join(""), "结果 1 <", `${protocol}: trailing benign '<' must flush at EOF`);
    assert.deepEqual(r3.content, [{ type: "text", text: "结果 1 <" }]);
  }
});

test("T-040: speech.ts & outboundGateway strip DSML before markdown stripping; assistant normalizes read_agent term, nudges disallowed DSML, and suppresses empty wakes", async (t: TestContext) => {
  const dsmlRaw = '<｜DSML｜calls><｜DSML｜invoke name="read_agent"><｜DSML｜parameter name="agent" string="true">x</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>';
  assert.equal(stripMd(dsmlRaw), "");
  assert.equal(parseWakeWithMemories(dsmlRaw).say, "");
  assert.equal(splitScript(`${dsmlRaw}\n正常一句话`).say, "正常一句话");

  const delivered: string[] = [];
  const gateway = new SingleOutboundGateway({
    adapters: {
      phone_push: async (p) => { delivered.push(`${p.title}|${p.text}`); return { ok: true }; },
    },
  });
  await gateway.notifyOwner({
    urgency: "normal",
    channels: ["phone_push"],
    dedupKey: "dsml-check",
    title: `状态同步 ${dsmlRaw}`,
    summary: `全部完成 ${dsmlRaw}`,
  });
  assert.equal(delivered.length, 1);
  assert.doesNotMatch(delivered[0]!, /DSML|read_agent/);
  assert.match(delivered[0]!, /全部完成/);

  // Assistant runtime tests: read_agent what="term", foreground disallowed DSML single retry, and look() empty-say suppression
  const store = new Store(":memory:");
  t.after(() => store.close());
  const device: Device = { id: "mac-1", kind: "host", name: "Mac", online: true, createdAt: 1, lastSeenAt: 1 };
  const agent: Agent = {
    key: "mac-1/hc:vod",
    deviceId: "mac-1",
    source: "herdr",
    localId: "hc:vod",
    harness: "codex",
    isShell: false,
    sessionKey: "sess-1",
    title: "VOD dev",
    status: "idle",
    cwd: "/workspace/vod",
    updatedAt: Date.now(),
  };
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  const host: AssistantHost = {
    devices: () => [device],
    agents: () => [agent],
    call: (async <M extends RpcMethod>(_id: string, method: M, params: RpcParams<M>) => {
      rpcCalls.push({ method, params });
      if (method === "terminal.read") return { text: "BUILD OK 40 lines" } as RpcResult<M>;
      if (method === "session.events") return { session: { key: "sess-1", tool: "codex" }, events: [], more: false } as unknown as RpcResult<M>;
      return {} as RpcResult<M>;
    }) as AssistantHost["call"],
    toViewers: () => {},
    log: () => {},
  };

  let fgAttempt = 0;
  const fgPrompts: LlmRequest[] = [];
  const asst = new Assistant({
    store,
    host,
    executionMode: "model",
    llm: async (req) => {
      fgPrompts.push(req);
      fgAttempt += 1;
      if (fgAttempt === 1) {
        // Simulates ACP/HTTP returning empty content after disallowed DSML strip
        return { model: "codebuddy/deepseek-v4.1-flash", stopReason: "end_turn", content: [] };
      }
      if (fgAttempt === 2) {
        return {
          model: "codebuddy/deepseek-v4.1-flash",
          stopReason: "tool_use",
          content: [{ type: "tool_use", id: "c1", name: "read_agent", input: { agent: "mac-1/hc:vod", what: "term", lines: 40 } }],
        };
      }
      return {
        model: "codebuddy/deepseek-v4.1-flash",
        stopReason: "end_turn",
        content: [{ type: "text", text: "终端显示构建已经正常完成。" }],
      };
    },
  });
  t.after(() => asst.close());

  await asst.say("帮我看下 VOD dev 的终端");
  await (asst as unknown as { chain: Promise<void> }).chain;
  assert.equal(rpcCalls.some((c) => c.method === "terminal.read"), true, 'read_agent what="term" must dispatch terminal.read');
  assert.equal(fgAttempt, 3, "disallowed empty DSML should trigger 1 clean nudge before succeeding");
  const lastMsg = asst.state().items.filter((i) => i.role === "assistant").at(-1)?.text ?? "";
  assert.equal(lastMsg, "终端显示构建已经正常完成。");

  // look() with pure DSML output must return null (never publish a garbled notice)
  asst.useModels({
    name: "小羊",
    voice: false,
    llm: async () => ({ model: "demo", stopReason: "end_turn", content: [{ type: "text", text: dsmlRaw }] }),
  });
  const wakeOut = await (asst as unknown as { look: (m: string, o?: object) => Promise<unknown> }).look("agent 停下了", { tools: false });
  assert.equal(wakeOut, null);
});

// ---------------------------------------------------------------------------
// T-041: Collab Bot follow_main 100% Main Assistant ACP parity
// ---------------------------------------------------------------------------

test("T-041: follow_main mirrors Main Assistant healthy host routing, ACP autoFailover, fallbackLlm, effort & room isolation", async (t: TestContext) => {
  const relay = new Relay({
    dbPath: ":memory:",
    adminToken: randomUUID(),
    releasePollIntervalMs: 0,
    autoSyncUiBundles: false,
    pluginModelSyncIntervalMs: 0,
    log: () => {},
  });
  t.after(() => relay.close());
  const app = relay.assistant;
  const runtime = app.projectBots;
  const c = runtime.collaboration;
  const store = c.store;

  const hostUnhealthy: Device = { id: "host-a", kind: "host", name: "主机A", online: true, createdAt: 1, lastSeenAt: 1 };
  const hostHealthy: Device = { id: "host-b", kind: "host", name: "主机B", online: true, createdAt: 2, lastSeenAt: 2 };
  const mkHarness = (id: string, label: string, models?: Array<{ id: string; label: string }>): AcpHarnessInfoView => ({
    id, label, command: id, args: [], available: true, health: "healthy",
    supportsModelSelect: true, supportsSessionResume: true, ...(models ? { models } : {}),
  });
  const harnessMap: Record<string, AcpHarnessInfoView[]> = {
    "host-a": [mkHarness("antigravity", "Antigravity")],
    "host-b": [
      mkHarness("codebuddy", "CodeBuddy", [{ id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" }]),
      mkHarness("antigravity", "Antigravity", [{ id: "gemini-helium", label: "Gemini Helium" }]),
    ],
  };

  const rpcLog: Array<{ deviceId: string; params: RpcParams<"acp.prompt"> }> = [];
  let acpBehavior: "failover_ok" | "fallback_to_cloud" = "failover_ok";
  const host = (app as unknown as { host: AssistantHost }).host;
  Object.assign(host, {
    devices: () => [hostUnhealthy, hostHealthy],
    acpHarnesses: (id: string) => harnessMap[id],
    resolveAcpHarnesses: async (id: string) => harnessMap[id] ?? [],
    call: async (deviceId: string, method: string, params: RpcParams<"acp.prompt">) => {
      assert.equal(method, "acp.prompt");
      rpcLog.push({ deviceId, params });
      if (acpBehavior === "failover_ok") {
        return {
          ok: true,
          text: "已由备用引擎 antigravity 回复",
          fellBack: true,
          usedHarness: "antigravity",
          usedModel: "gemini-helium",
          fallbackReason: "rate_limit",
        };
      }
      return {
        ok: false,
        reason: "rate_limit",
        error: "429",
        fallbackToModelMode: true,
      };
    },
  });

  const cloudFallbacks: LlmRequest[] = [];
  app.useModels({
    name: "小羊",
    voice: false,
    executionMode: "acp",
    autoFailover: true,
    acp: {
      harness: "codebuddy",
      model: "deepseek-v4.1-flash",
      effort: "high",
      permissionMode: "auto",
      fallbackToModel: true,
    },
    llm: async (req) => {
      cloudFallbacks.push(req);
      return { model: "cloud-backup", stopReason: "end_turn", content: [{ type: "text", text: "云端备用模型兜底成功" }] };
    },
  });

  const bot = runtime.createBot({ projectId: "tester", name: "测试", repoPath: "/workspace/tester" });
  const room = c.openDirectRoom(bot.projectId);

  // 1. Healthy host routing (picks host-b over host-a) + autoFailover fallbacks + accepts receipt.fellBack + inherits Main effort + room isolation
  c.postRoomMessage(room.roomId, "你好", randomUUID());
  await c.bridge.engine.waitForIdle();
  assert.equal(rpcLog.length, 1);
  assert.equal(rpcLog[0]?.deviceId, "host-b", "follow_main must route to healthy host via AcpDeviceRouter");
  assert.equal(rpcLog[0]?.params.harness, "codebuddy");
  assert.equal(rpcLog[0]?.params.model, "deepseek-v4.1-flash");
  assert.equal(rpcLog[0]?.params.effort, "high", "bot effort='default' must inherit Main Assistant effort");
  assert.equal(rpcLog[0]?.params.disableNativeTools, true);
  assert.equal(rpcLog[0]?.params.forceNewSession, true);
  assert.match(rpcLog[0]?.params.sessionKey ?? "", /^assistant:collab:/);
  assert.ok((rpcLog[0]?.params.fallbacks?.length ?? 0) >= 1, "follow_main must pass Main Assistant autoFailover candidates");
  assert.equal(rpcLog[0]?.params.fallbacks?.[0]?.harness, "antigravity");
  assert.equal(store.listMessages(room.roomId).at(-1)?.text, "已由备用引擎 antigravity 回复");

  // 2. Bot explicit effort overrides only itself while still following Main Assistant ACP
  runtime.updateBot(bot.projectId, { thinkingEffort: "low" });
  c.postRoomMessage(room.roomId, "再试一次", randomUUID());
  await c.bridge.engine.waitForIdle();
  assert.equal(rpcLog[1]?.params.effort, "low");

  // 3. ACP fallbackToModelMode -> falls back cleanly to Main Assistant's cloud fallbackLlm
  acpBehavior = "fallback_to_cloud";
  c.postRoomMessage(room.roomId, "额度受限时测试云端兜底", randomUUID());
  await c.bridge.engine.waitForIdle();
  assert.equal(cloudFallbacks.length, 1);
  assert.equal(cloudFallbacks[0]?.reasoningEffortOverride, "low");
  assert.equal(store.listMessages(room.roomId).at(-1)?.text, "云端备用模型兜底成功");
});
