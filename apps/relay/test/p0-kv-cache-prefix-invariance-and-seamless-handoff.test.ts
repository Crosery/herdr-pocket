import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Agent, Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { resolveLazyChannelToolDefs } from "../src/assistant/channelTools.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  ASSISTANT_PROACTIVE_HANDOFF_THRESHOLD_RATIO,
  HANDOFF_MESSAGE_PREFIX,
} from "../src/assistant/contextHandoff.ts";
import {
  ANTHROPIC_EPHEMERAL_CACHE_CONTROL,
  ANTHROPIC_MIN_CACHEABLE_PROMPT_TOKENS,
  WIRE_VOLATILE_CONTEXT_HEADER,
  formatPromptCacheKey,
  makeLlm,
  splitWireStableSystemAndVolatileContext,
  type LlmRequest,
  type LlmResult,
  type LlmTarget,
  type LlmUsage,
  type Protocol,
  type ToolDef,
} from "../src/assistant/llm.ts";
import { SideAssistant, isZeroTokenNoise, mustReview } from "../src/assistant/sideAssistant.ts";
import { EventLog } from "../src/eventlog.ts";
import { Store } from "../src/store.ts";

const sha256 = (value: unknown): string =>
  createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");

function writeSse(res: ServerResponse, chunks: unknown[], emitDone = true): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.end(emitDone ? "data: [DONE]\n\n" : "");
}

function makeFakeApiKey(): string {
  return ["sk", "kvcache", "test", "0123456789abcdef0123456789abcdef"].join("-");
}

function extractWireSystem(protocol: Protocol, body: Record<string, unknown>): unknown {
  if (protocol === "anthropic") return body.system;
  if (protocol === "openai-responses") return body.instructions;
  if (protocol === "gemini") return body.systemInstruction;
  const msgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  return msgs[0];
}

function extractWireConversationMessages(protocol: Protocol, body: Record<string, unknown>): Array<Record<string, unknown>> {
  if (protocol === "openai-responses") {
    return Array.isArray(body.input) ? (body.input as Array<Record<string, unknown>>) : [];
  }
  if (protocol === "gemini") {
    return Array.isArray(body.contents) ? (body.contents as Array<Record<string, unknown>>) : [];
  }
  const msgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  return protocol === "openai" ? msgs.slice(1) : msgs;
}

/** Strips Anthropic's moving breakpoint marker on `messages[len-2]` so raw message byte-invariance can be verified. */
function stripAnthropicCacheControlFromMessages(msgs: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return msgs.map((m) => {
    const content = m.content;
    if (
      Array.isArray(content) &&
      content.length === 1 &&
      content[0] &&
      typeof content[0] === "object" &&
      (content[0] as Record<string, unknown>).type === "text" &&
      "cache_control" in (content[0] as Record<string, unknown>)
    ) {
      return { role: m.role, content: (content[0] as Record<string, unknown>).text };
    }
    return m;
  });
}

describe("Track 6: KV-Cache Prefix Invariance, 4-Protocol Usage & Compatibility Downgrade, and Seamless Handoff Loop", () => {
  let server: Server;
  let baseUrl: string;
  const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
  let customHandler: ((path: string, body: Record<string, unknown>, res: ServerResponse) => boolean) | null = null;

  before(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer | string) => {
        chunks.push(typeof c === "string" ? Buffer.from(c) : c);
      });
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const path = req.url ?? "";
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        captured.push({ path, body });
        if (customHandler?.(path, body, res)) return;

        if (path.startsWith("/anthropic/")) {
          writeSse(res, [
            {
              type: "message_start",
              message: {
                usage: {
                  input_tokens: 180,
                  cache_read_input_tokens: 9_620,
                  cache_creation_input_tokens: 200,
                  output_tokens: 1,
                },
              },
            },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "收到，状态正常。" } },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
          ]);
          return;
        }
        if (path.startsWith("/responses/")) {
          writeSse(res, [
            { type: "response.output_text.delta", delta: "收到，状态正常。" },
            {
              type: "response.completed",
              response: {
                usage: {
                  input_tokens: 10_000,
                  input_tokens_details: { cached_tokens: 9_400 },
                  output_tokens: 14,
                },
              },
            },
          ]);
          return;
        }
        if (path.startsWith("/gemini/")) {
          writeSse(
            res,
            [
              {
                candidates: [{ content: { parts: [{ text: "收到，状态正常。" }] }, finishReason: "STOP" }],
                usageMetadata: {
                  promptTokenCount: 10_000,
                  cachedContentTokenCount: 9_150,
                  candidatesTokenCount: 11,
                  thoughtsTokenCount: 5,
                },
              },
            ],
            false,
          );
          return;
        }
        // OpenAI Chat
        writeSse(res, [
          { choices: [{ index: 0, delta: { content: "收到，状态正常。" } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 10_000,
              prompt_tokens_details: { cached_tokens: 9_300 },
              completion_tokens: 13,
            },
          },
        ]);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  test("20-minute + 50-turn simulation across all 4 cloud protocols keeps wire system + tools + history prefix [0..k-1] 100% SHA-256 byte-identical", async (t) => {
    customHandler = null;
    const protocols: Array<{ protocol: Protocol; pathPrefix: string; model: string }> = [
      { protocol: "anthropic", pathPrefix: "/anthropic", model: "claude-sonnet-4-6" },
      { protocol: "openai", pathPrefix: "/openai/v1", model: "gpt-6.1-terra" },
      { protocol: "openai-responses", pathPrefix: "/responses/v1", model: "gpt-5.4" },
      { protocol: "gemini", pathPrefix: "/gemini", model: "gemini-2.5-pro" },
    ];

    for (const spec of protocols) {
      captured.length = 0;
      const dir = mkdtempSync(join(tmpdir(), `hp-kv-50t-${spec.protocol}-`));
      const store = new Store(join(dir, "relay.db"));
      const sealer = new Sealer(null);
      const workspace = store.workspace(sealer);
      const mesh = store.memoryMesh(sealer, { now: () => 1_797_760_000_000 });
      t.after(() => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });

      // Seed frozen core memory + distinct archival memories that recall differently per topic!
      mesh.create(
        {
          fact: "汇报结论先行，不要堆叠客套废话",
          category: "沟通",
          temporalKind: "stable_preference",
          authority: "owner",
          pinned: true,
        },
        { nowMs: 1_797_760_000_000, skipAutoLinks: true },
      );
      const archivalTopics = [
        "关于音频转写管线：采用流式分段处理提升吞吐",
        "关于曲谱渲染服务：静态产物统一走七牛直链加速",
        "关于门店核销网关：保持幂等去重避免重复扣减",
        "关于桌面构建产物：签名后统一归档校验哈希",
      ];
      for (const fact of archivalTopics) {
        mesh.create(
          { fact, category: "项目", temporalKind: "episodic", authority: "inferred" },
          { nowMs: 1_797_760_000_000, skipAutoLinks: true },
        );
      }

      // 50 turns spread across > 20 minutes (26s per turn -> 21.6 minutes total!)
      let virtualClock = Date.parse("2026-12-21T10:00:00+08:00");
      let turnIndex = 0;
      const hostDevice: Device = {
        id: "host-sim-1",
        name: "Studio Mac",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: virtualClock,
      };
      const statusCycle: Agent["status"][] = ["working", "blocked", "done", "idle"];
      const host: AssistantHost = {
        devices: () => [hostDevice],
        agents: () => [
          {
            key: "host-sim-1/hc:a1",
            deviceId: "host-sim-1",
            localId: "a1",
            source: "hc",
            harness: "claude-code",
            status: statusCycle[turnIndex % statusCycle.length]!,
            title: `巡检任务-${turnIndex % 5}`,
            statusSince: virtualClock - (turnIndex + 1) * 15_000,
            isShell: false,
            updatedAt: virtualClock,
          },
        ],
        call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
        toViewers: () => {},
        log: () => {},
      };

      const llm = makeLlm({
        targets: [
          {
            provider: "sim",
            protocol: spec.protocol,
            baseUrl: `${baseUrl}${spec.pathPrefix}`,
            apiKey: makeFakeApiKey(),
            model: spec.model,
          },
        ],
      });

      const asst = new Assistant({
        store,
        workspace,
        memoryMesh: mesh,
        host,
        llm,
        model: spec.model,
        // Keep window large so all 50 turns stay inside one single append-only epoch for strict prefix invariance proof
        contextWindowTokens: 400_000,
        practicalInputTokenBudget: 400_000,
        promptEpoch: 0,
        reminderTickMs: 600_000,
        now: () => virtualClock,
      });
      t.after(() => asst.close());

      const queryCycle = [
        "音频转写管线现在怎么样",
        "曲谱渲染服务直链正常吗",
        "门店核销网关幂等怎么配的",
        "桌面构建产物哈希校验过了吗",
      ];

      let baselineSystemHash = "";
      let baselineToolsHash = "";
      let prevMsgsNormalized: Array<Record<string, unknown>> = [];

      for (let i = 0; i < 50; i += 1) {
        turnIndex = i;
        virtualClock += 26_000; // +26s per turn -> crosses 20+ minute boundaries!

        // Trigger and acknowledge an urgent incident mid-session (turns 12..18) to prove tools stay 100% invariant!
        if (i === 12) {
          await (asst as unknown as { outboundGateway: { notifyOwner: (req: unknown) => Promise<unknown> } }).outboundGateway.notifyOwner({
            urgency: "urgent",
            dedupKey: `sim:inc:${spec.protocol}`,
            title: "模拟告警波动",
            summary: "测试活跃告警波动期间工具集合保持不变。",
          });
        } else if (i === 18) {
          (asst as unknown as { outboundGateway: { acknowledge: (k: string, o: unknown) => unknown } }).outboundGateway.acknowledge(
            `sim:inc:${spec.protocol}`,
            { channel: "app", actor: "主人" },
          );
        }

        const beforeCap = captured.length;
        const viewerDevice = i % 2 === 0 ? { id: "v-mac", name: "Desktop", platform: "macos" } : { id: "v-ios", name: "Phone", platform: "ios" };
        asst.say(`第${i + 1}轮：${queryCycle[i % queryCycle.length]}`, viewerDevice);
        await (asst as unknown as { chain: Promise<unknown> }).chain;

        assert.equal(captured.length, beforeCap + 1, `${spec.protocol} turn ${i + 1}: expected 1 HTTP call`);
        const body = captured[beforeCap]!.body;

        // 1. System prompt MUST be 100% SHA-256 byte-identical across all 50 turns (> 20 minutes)
        const wireSystem = extractWireSystem(spec.protocol, body);
        const sysHash = sha256(wireSystem);
        const sysStr = JSON.stringify(wireSystem);
        assert.equal(sysStr.includes("# 现况"), false, `${spec.protocol} turn ${i + 1}: # 现况 leaked into wire system!`);
        assert.equal(sysStr.includes("当前话题联想到的记忆"), false, `${spec.protocol} turn ${i + 1}: recalled memory leaked into wire system!`);
        assert.equal(sysStr.includes("[当前消息发送设备"), false, `${spec.protocol} turn ${i + 1}: sender device leaked into wire system!`);
        if (i === 0) {
          baselineSystemHash = sysHash;
        } else {
          assert.equal(sysHash, baselineSystemHash, `${spec.protocol} turn ${i + 1}: wire system SHA-256 drifted!`);
        }

        // 2. Tools list MUST be deterministically sorted by name & 100% SHA-256 byte-identical across all 50 turns
        const toolsHash = sha256(body.tools);
        if (i === 0) {
          baselineToolsHash = toolsHash;
        } else {
          assert.equal(toolsHash, baselineToolsHash, `${spec.protocol} turn ${i + 1}: wire tools SHA-256 drifted!`);
        }

        // 3. Protocol-specific cache controls & routing keys
        if (spec.protocol === "anthropic") {
          assert.ok(Array.isArray(body.system), "Anthropic real prompt (>2048 tokens) must serialize system as cache_control text block array");
          assert.deepEqual((body.system as Array<Record<string, unknown>>)[0]?.cache_control, ANTHROPIC_EPHEMERAL_CACHE_CONTROL);
          const anTools = body.tools as Array<Record<string, unknown>>;
          assert.ok(anTools.length > 5);
          assert.deepEqual(anTools[anTools.length - 1]?.cache_control, ANTHROPIC_EPHEMERAL_CACHE_CONTROL);
          const names = anTools.map((x) => String(x.name));
          assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
          if (i >= 1) {
            const rawMsgs = extractWireConversationMessages("anthropic", body);
            const secondToLast = rawMsgs[rawMsgs.length - 2]!;
            assert.ok(Array.isArray(secondToLast.content), "Anthropic second-to-last message must carry cache_control breakpoint");
            const lastBlk = (secondToLast.content as Array<Record<string, unknown>>).at(-1);
            assert.deepEqual(lastBlk?.cache_control, ANTHROPIC_EPHEMERAL_CACHE_CONTROL);
          }
        } else if (spec.protocol === "openai") {
          assert.equal(body.prompt_cache_key, formatPromptCacheKey("main", 0));
          assert.deepEqual(body.stream_options, { include_usage: true });
          const oaTools = body.tools as Array<{ function: { name: string } }>;
          const names = oaTools.map((x) => x.function.name);
          assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
        } else if (spec.protocol === "openai-responses") {
          assert.equal(body.prompt_cache_key, formatPromptCacheKey("main", 0));
          const respTools = body.tools as Array<{ name: string }>;
          const names = respTools.map((x) => x.name);
          assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
        } else if (spec.protocol === "gemini") {
          const decls = ((body.tools as Array<{ functionDeclarations: Array<{ name: string }> }>)[0]!).functionDeclarations;
          const names = decls.map((x) => x.name);
          assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
        }

        // 4. Historical messages [0..k-1] MUST be strictly append-only (0 slice(-30) eviction!) and 100% SHA-256 identical
        const rawMsgs = extractWireConversationMessages(spec.protocol, body);
        const normalizedMsgs = spec.protocol === "anthropic" ? stripAnthropicCacheControlFromMessages(rawMsgs) : rawMsgs;
        const lastMsgStr = JSON.stringify(normalizedMsgs[normalizedMsgs.length - 1]);
        assert.ok(lastMsgStr.includes(WIRE_VOLATILE_CONTEXT_HEADER), `${spec.protocol} turn ${i + 1}: volatile context missing on last user msg`);
        assert.ok(lastMsgStr.includes("# 现况（"), `${spec.protocol} turn ${i + 1}: live snapshot missing on last user msg`);

        // Confirm historical messages [0..len-2] NEVER contain volatile snapshots
        const historyBeforeCurrent = normalizedMsgs.slice(0, -1);
        assert.equal(
          JSON.stringify(historyBeforeCurrent).includes(WIRE_VOLATILE_CONTEXT_HEADER),
          false,
          `${spec.protocol} turn ${i + 1}: volatile context must NEVER pollute historical messages [0..k-1]`,
        );

        // On Turn i (i >= 2), the entire historical prefix [0 .. prevLen - 2] MUST be 100% SHA-256 identical to Turn i-1!
        if (i >= 2) {
          const prevStableCount = prevMsgsNormalized.length - 1;
          assert.ok(normalizedMsgs.length > prevMsgsNormalized.length, `${spec.protocol} turn ${i + 1}: append-only message list must strictly grow without slice(-30) eviction`);
          assert.equal(
            sha256(normalizedMsgs.slice(0, prevStableCount)),
            sha256(prevMsgsNormalized.slice(0, prevStableCount)),
            `${spec.protocol} turn ${i + 1}: historical prefix [0..${prevStableCount - 1}] SHA-256 mismatch!`,
          );
        }
        prevMsgsNormalized = normalizedMsgs;
      }

      // After 50 turns (> 100 messages!), verify zero head eviction occurred!
      assert.ok(prevMsgsNormalized.length >= 99, `${spec.protocol}: expected >= 99 append-only messages after 50 turns, got ${prevMsgsNormalized.length}`);
    }
  });

  test("40+ messages never trigger slice(-30) head eviction; reaching 70% real upstream inputTokens triggers 1 clean Handoff jump, refreshes prompt_cache_key epoch, distills via SideAssistant, rotates ACP & preserves continuous timeline", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-kv-handoff-40-"));
    const store = new Store(join(dir, "relay.db"));
    const eventLog = new EventLog(store);
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    const mesh = store.memoryMesh(sealer);
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const sideEvents: Array<{ userText: string; dedupKey?: string; alreadySurfaced?: boolean }> = [];
    const seenReqs: Array<{
      msgCount: number;
      firstMsg: string;
      promptCacheKey?: string;
      forceNewSession?: boolean;
    }> = [];
    let turnNum = 0;
    let now = Date.parse("2026-12-21T11:00:00+08:00");

    // Simulate real upstream usage: stays below 70% of 100,000 (=70,000) through Turn 22 (44 items, well past old slice(-30)!),
    // then Turn 22 returns real inputTokens = 71,500 (> 70%) so Turn 23 executes 1 clean Handoff jump!
    const llm = async (req: LlmRequest): Promise<LlmResult> => {
      turnNum += 1;
      const firstContent = typeof req.messages[0]?.content === "string" ? req.messages[0].content : JSON.stringify(req.messages[0]?.content);
      seenReqs.push({
        msgCount: req.messages.length,
        firstMsg: firstContent,
        promptCacheKey: req.promptCacheKey,
        forceNewSession: req.forceNewSession,
      });
      const reportedInput =
        turnNum < 22 ? 4_000 + turnNum * 2_000 : turnNum === 22 ? 71_500 : 8_000 + (turnNum - 22) * 1_500;
      const reportedCached = turnNum === 1 || req.forceNewSession ? 0 : Math.round(reportedInput * 0.92);
      const usage: LlmUsage = {
        inputTokens: reportedInput,
        cachedTokens: reportedCached,
        cacheCreationTokens: 0,
        outputTokens: 64,
        cacheHitPct: reportedInput > 0 ? Math.round((reportedCached / reportedInput) * 1000) / 10 : 0,
      };
      return {
        model: "gpt-6.1-terra",
        stopReason: "end_turn",
        content: [{ type: "text", text: `第 ${turnNum} 轮收到并记录完成。` }],
        usage,
      };
    };

    const asst = new Assistant({
      store,
      workspace,
      memoryMesh: mesh,
      host: {
        devices: () => [],
        agents: () => [],
        call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
        toViewers: () => {},
        log: () => {},
        event: (e) => eventLog.record(e),
        logs: (q) => eventLog.query(q),
      },
      llm,
      model: "gpt-6.1-terra",
      contextWindowTokens: 100_000,
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => (now += 10_000),
    });
    asst.setSideAssistantHook((ev) => {
      sideEvents.push({ userText: ev.userText, dedupKey: ev.dedupKey, alreadySurfaced: ev.alreadySurfaced });
    });
    t.after(() => asst.close());

    assert.equal(ASSISTANT_PROACTIVE_HANDOFF_THRESHOLD_RATIO, 0.7);

    // Send 25 sequential turns (= 50 timeline items!)
    for (let i = 1; i <= 25; i += 1) {
      const constraint = i === 1 ? "严禁修改测试文件，必须先跑通全量门禁。" : `常规推进步骤 #${i}`;
      asst.say(`任务消息-${i}：${constraint}`, { id: "v1", name: "Desktop" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
    }

    // 1. Turns 1..22 (up to 43 messages in thread, well past old 30-item sliding window!) NEVER evict head message!
    for (let idx = 0; idx < 22; idx += 1) {
      const r = seenReqs[idx]!;
      assert.equal(r.msgCount, idx * 2 + 1, `Turn ${idx + 1} must be strictly append-only (expected ${idx * 2 + 1} msgs, got ${r.msgCount})`);
      assert.ok(r.firstMsg.includes("任务消息-1"), `Turn ${idx + 1} must retain Turn 1 at index 0 (no slice(-30) eviction!)`);
      assert.equal(r.promptCacheKey, formatPromptCacheKey("main", 0), `Turn ${idx + 1} must keep epoch 0 prompt_cache_key`);
      assert.notEqual(r.forceNewSession, true);
    }

    // 2. Turn 23 (immediately after Turn 22 reported real 71,500 >= 70% of 100,000) executes 1 clean Handoff jump!
    const handoffReq = seenReqs[22]!;
    assert.ok(handoffReq.firstMsg.startsWith(HANDOFF_MESSAGE_PREFIX), "Turn 23 must start with structured Handoff Packet");
    assert.ok(handoffReq.firstMsg.includes("严禁修改测试文件"), "Handoff Packet must preserve Turn 1 user constraint");
    assert.equal(handoffReq.forceNewSession, true, "Handoff jump must set forceNewSession=true to rotate local ACP session");
    assert.equal(handoffReq.promptCacheKey, formatPromptCacheKey("main", 1), "Handoff jump must refresh prompt_cache_key to epoch 1");

    // 3. Turns 24 & 25 continue strictly append-only on epoch 1 with ZERO additional handoffs!
    assert.equal(seenReqs[23]!.promptCacheKey, formatPromptCacheKey("main", 1));
    assert.equal(seenReqs[24]!.promptCacheKey, formatPromptCacheKey("main", 1));
    assert.notEqual(seenReqs[23]!.forceNewSession, true);
    assert.notEqual(seenReqs[24]!.forceNewSession, true);
    assert.ok(seenReqs[24]!.msgCount === seenReqs[23]!.msgCount + 2, "post-handoff turns must grow append-only");
    assert.equal(seenReqs[23]!.firstMsg, seenReqs[24]!.firstMsg, "post-handoff packet prefix must stay byte-identical");

    // 4. SideAssistant hook triggered for handoff distillation with alreadySurfaced=true
    const handoffSideEvent = sideEvents.find((e) => e.dedupKey?.startsWith("handoff:e1:"));
    assert.ok(handoffSideEvent, "Handoff jump must trigger SideAssistant memory distillation");
    assert.equal(handoffSideEvent.alreadySurfaced, true, "Handoff distillation must never loop-wake main assistant");
    assert.ok(handoffSideEvent.userText.includes("严禁修改测试文件"));

    // 5. Frontend timeline stays 100% continuous (all 50 items preserved, never cleared!)
    const timelineItems = asst.state().items;
    assert.equal(timelineItems.length, 50, "Frontend timeline must retain all 25 user + 25 assistant items continuously");
    assert.ok(timelineItems[0]!.text.includes("任务消息-1"));

    // 6. Telemetry logs include real inputTokens / cachedTokens / cacheHitPct on assistant.turn and llm.round!
    const turnLogs = eventLog.query({ kind: "assistant.turn", limit: 30 });
    const turn21Log = turnLogs.find((r) => r.msg.includes("任务消息-21"));
    assert.ok(turn21Log, "expected assistant.turn log for turn 21");
    assert.equal(turn21Log.data?.inputTokens, 46_000);
    assert.equal(turn21Log.data?.cachedTokens, Math.round(46_000 * 0.92));
    assert.equal(turn21Log.data?.cacheHitPct, 92);

    const handoffLogs = eventLog.query({ kind: "assistant.context_handoff", limit: 10 });
    assert.equal(handoffLogs.length, 1, "must trigger strictly ONE proactive handoff across 25 turns");
    assert.equal(handoffLogs[0]!.data?.epoch, 1);

    const traces = asst.recentTraces(5);
    assert.ok(traces.length > 0);
  });

  test("4-protocol real SSE usage & cacheHitPct parsing + HTTP 400 auto-downgrade with per-baseUrl capability memory", async () => {
    // Part A: Exact 4-protocol usage parsing
    customHandler = null;
    const usageCases: Array<{
      protocol: Protocol;
      pathPrefix: string;
      model: string;
      expected: LlmUsage;
    }> = [
      {
        protocol: "anthropic",
        pathPrefix: "/anthropic",
        model: "claude-sonnet-4-6",
        expected: { inputTokens: 10_000, cachedTokens: 9_620, cacheCreationTokens: 200, outputTokens: 12, cacheHitPct: 96.2 },
      },
      {
        protocol: "openai",
        pathPrefix: "/openai/v1",
        model: "gpt-6.1-terra",
        expected: { inputTokens: 10_000, cachedTokens: 9_300, cacheCreationTokens: 0, outputTokens: 13, cacheHitPct: 93 },
      },
      {
        protocol: "openai-responses",
        pathPrefix: "/responses/v1",
        model: "gpt-5.4",
        expected: { inputTokens: 10_000, cachedTokens: 9_400, cacheCreationTokens: 0, outputTokens: 14, cacheHitPct: 94 },
      },
      {
        protocol: "gemini",
        pathPrefix: "/gemini",
        model: "gemini-2.5-pro",
        expected: { inputTokens: 10_000, cachedTokens: 9_150, cacheCreationTokens: 0, outputTokens: 16, cacheHitPct: 91.5 },
      },
    ];
    for (const c of usageCases) {
      const llm = makeLlm({
        targets: [
          {
            provider: `usage-${c.protocol}`,
            protocol: c.protocol,
            baseUrl: `${baseUrl}${c.pathPrefix}`,
            apiKey: makeFakeApiKey(),
            model: c.model,
          },
        ],
      });
      const res = await llm({
        system: "固定系统提示",
        messages: [{ role: "user", content: "你好" }],
        tools: [],
        promptCacheKey: formatPromptCacheKey("usage-test", 0),
      });
      assert.deepEqual(res.usage, c.expected, `${c.protocol} usage parsing mismatch`);
    }

    // Part B: HTTP 400 auto-downgrade & per-baseUrl capability memory across Anthropic, OpenAI Chat, and OpenAI Responses!
    const longSystem = "你是专业私人助理，严格遵循所有约定与规范。".repeat(260);
    assert.ok(longSystem.length > ANTHROPIC_MIN_CACHEABLE_PROMPT_TOKENS);
    const sampleTools: ToolDef[] = [
      { name: "z_tool", description: "z", input_schema: { type: "object", properties: {} } },
      { name: "a_tool", description: "a", input_schema: { type: "object", properties: {} } },
    ];

    // B1. Anthropic proxy rejecting cache_control with HTTP 400 -> auto-retries without cache_control & remembers baseUrl!
    captured.length = 0;
    customHandler = (path, body, res) => {
      if (!path.startsWith("/strict-an/")) return false;
      if (JSON.stringify(body).includes("cache_control")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown field cache_control" } }));
        return true;
      }
      writeSse(res, [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "降级成功" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" } },
      ]);
      return true;
    };
    const anLlm = makeLlm({
      targets: [
        {
          provider: "strict-an",
          protocol: "anthropic",
          baseUrl: `${baseUrl}/strict-an`,
          apiKey: makeFakeApiKey(),
          model: "claude-sonnet-4-6",
        },
      ],
    });
    const an1 = await anLlm({
      system: longSystem,
      messages: [
        { role: "user", content: "第一句" },
        { role: "assistant", content: "收到" },
        { role: "user", content: "第二句" },
      ],
      tools: sampleTools,
    });
    assert.equal((an1.content[0] as { text: string }).text, "降级成功");
    assert.equal(captured.length, 2, "Turn 1: 1st request rejected 400, 2nd downgraded request succeeded");
    assert.ok(JSON.stringify(captured[0]!.body).includes("cache_control"));
    assert.equal(JSON.stringify(captured[1]!.body).includes("cache_control"), false);
    // Turn 2 against same normalized baseUrl skips cache_control immediately (0 wasted 400!)
    const an2 = await anLlm({
      system: longSystem,
      messages: [{ role: "user", content: "第三句" }],
      tools: sampleTools,
    });
    assert.equal((an2.content[0] as { text: string }).text, "降级成功");
    assert.equal(captured.length, 3, "Turn 2 must remember baseUrl capability and send 0 cache_control on 1st try");
    assert.equal(JSON.stringify(captured[2]!.body).includes("cache_control"), false);

    // B2. OpenAI Chat proxy rejecting stream_options & prompt_cache_key with HTTP 400 -> auto-downgrades & remembers baseUrl!
    captured.length = 0;
    customHandler = (path, body, res) => {
      if (!path.startsWith("/strict-oa/")) return false;
      if ("stream_options" in body || "prompt_cache_key" in body) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "extra fields stream_options / prompt_cache_key not allowed" } }));
        return true;
      }
      writeSse(res, [
        { choices: [{ index: 0, delta: { content: "OA降级成功" }, finish_reason: "stop" }] },
      ]);
      return true;
    };
    const oaLlm = makeLlm({
      targets: [
        {
          provider: "strict-oa",
          protocol: "openai",
          baseUrl: `${baseUrl}/strict-oa/v1`,
          apiKey: makeFakeApiKey(),
          model: "custom-compat",
        },
      ],
    });
    const oa1 = await oaLlm({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: sampleTools,
      promptCacheKey: formatPromptCacheKey("main", 0),
    });
    assert.equal((oa1.content[0] as { text: string }).text, "OA降级成功");
    assert.equal(captured.length, 2);
    assert.equal("stream_options" in captured[1]!.body, false);
    assert.equal("prompt_cache_key" in captured[1]!.body, false);
    // Turn 2 remembers baseUrl capability (1 request, 0 wasted 400)
    await oaLlm({
      system: "sys",
      messages: [{ role: "user", content: "hi2" }],
      tools: sampleTools,
      promptCacheKey: formatPromptCacheKey("main", 0),
    });
    assert.equal(captured.length, 3);
    assert.equal("stream_options" in captured[2]!.body, false);
    assert.equal("prompt_cache_key" in captured[2]!.body, false);

    // B3. OpenAI Responses proxy rejecting prompt_cache_key -> auto-downgrades & remembers baseUrl!
    captured.length = 0;
    customHandler = (path, body, res) => {
      if (!path.startsWith("/strict-resp/")) return false;
      if ("prompt_cache_key" in body) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown parameter prompt_cache_key" } }));
        return true;
      }
      writeSse(res, [
        { type: "response.output_text.delta", delta: "Resp降级成功" },
        { type: "response.completed" },
      ]);
      return true;
    };
    const respLlm = makeLlm({
      targets: [
        {
          provider: "strict-resp",
          protocol: "openai-responses",
          baseUrl: `${baseUrl}/strict-resp/v1`,
          apiKey: makeFakeApiKey(),
          model: "gpt-5.4",
        },
      ],
    });
    const r1 = await respLlm({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      promptCacheKey: formatPromptCacheKey("main", 0),
    });
    assert.equal((r1.content[0] as { text: string }).text, "Resp降级成功");
    assert.equal(captured.length, 2);
    await respLlm({
      system: "sys",
      messages: [{ role: "user", content: "hi2" }],
      tools: [],
      promptCacheKey: formatPromptCacheKey("main", 0),
    });
    assert.equal(captured.length, 3, "Turn 2 must skip prompt_cache_key without extra 400");
    customHandler = null;
  });

  test("splitWireStableSystemAndVolatileContext strips [来源渠道] & Tier 2 routing lines, ack_incident stays stable, and SideAssistant / woken use lightweight tier + zero-token noise filtering", async (t) => {
    // 1. Wire system split strips [来源渠道], [当前消息发送设备], Tier 2 directive, # 现况, and recalled memories
    const sys = [
      "你是小羊。",
      "",
      "# 现况（11:03 的快照）",
      "现在：2026-12-21 11:03（UTC+8）",
      "电脑：Mac（在线）",
      "",
      "[当前消息发送设备：桌面端 · Mac]",
      "",
      "[来源渠道：飞书私聊 | 发件人：老板]",
      "## 自主优先三级分流与真人助理沟通规范",
      "- Tier 0 规则",
      "- **本轮已检测到 Tier 2 紧急信号（故障）**：立刻调用 notify_owner。",
      "",
      "# 关于你我记着的事",
      "【核心偏好与习惯】",
      "- 结论先行",
      "当前话题联想到的记忆：",
      "- [直连] 临时联想",
      "使用边界：当前说的话优先。",
    ].join("\n");
    const split = splitWireStableSystemAndVolatileContext(sys);
    assert.equal(split.stableSystem.includes("# 现况"), false);
    assert.equal(split.stableSystem.includes("[来源渠道"), false);
    assert.equal(split.stableSystem.includes("[当前消息发送设备"), false);
    assert.equal(split.stableSystem.includes("本轮已检测到 Tier 2"), false);
    assert.equal(split.stableSystem.includes("当前话题联想到的记忆"), false);
    assert.ok(split.stableSystem.includes("结论先行"));
    assert.ok(split.stableSystem.includes("## 自主优先三级分流与真人助理沟通规范"));
    assert.ok(split.volatileContext.includes("# 现况（11:03 的快照）"));
    assert.ok(split.volatileContext.includes("[来源渠道：飞书私聊 | 发件人：老板]"));
    assert.ok(split.volatileContext.includes("[当前消息发送设备：桌面端 · Mac]"));
    assert.ok(split.volatileContext.includes("本轮已检测到 Tier 2"));
    assert.ok(split.volatileContext.includes("临时联想"));

    // 2. ack_incident stays mounted whether active incidents exist or not (0 tool-list cache busting!)
    const noInc = resolveLazyChannelToolDefs({ hasActiveIncidents: false }).map((d) => d.name);
    const withInc = resolveLazyChannelToolDefs({ hasActiveIncidents: true }).map((d) => d.name);
    assert.deepEqual(noInc, withInc);
    assert.ok(noInc.includes("ack_incident"));

    // 3. SideAssistant expanded zero-token noise filter drops filler at 0 LLM calls and passes lightweight + promptCacheKey on real review
    for (const filler of ["测试", "test", "辛苦了", "辛苦啦", "没问题", "好的好的", "收到收到", "lgtm", "got it", "123"]) {
      assert.equal(isZeroTokenNoise(filler), true, `expected zero-token noise: ${filler}`);
    }
    assert.equal(mustReview({ sourceKind: "user_chat", dedupKey: "k1", text: "记住以后每天9点提醒我" }), true);

    const db = new Store(":memory:");
    const sealer = new Sealer(null);
    const sideReqs: LlmRequest[] = [];
    const side = new SideAssistant({
      memoryMesh: db.memoryMesh(sealer),
      workspace: db.workspace(sealer),
      debounceMs: 0,
      llm: async (req) => {
        sideReqs.push(req);
        return { model: "main-fallback", stopReason: "end_turn", content: [{ type: "text", text: "{}" }] };
      },
    });
    t.after(async () => {
      await side.close();
      db.close();
    });
    const skipped = await side.enqueue({ sourceKind: "user_chat", speaker: "owner", dedupKey: "n1", text: "辛苦了！" });
    assert.equal(skipped.skippedReason, "noise");
    assert.equal(sideReqs.length, 0);

    await side.enqueue({ sourceKind: "user_chat", speaker: "owner", dedupKey: "r1", text: "记住我喜欢用深色主题" });
    assert.equal(sideReqs.length, 1);
    assert.equal(sideReqs[0]!.adaptiveLightweightEffort, true, "SideAssistant fallback must request lightweight reasoning tier");
    assert.equal(sideReqs[0]!.promptCacheKey, formatPromptCacheKey("side", 1));
  });
});
