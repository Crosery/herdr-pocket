import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Device } from "@herdr-pocket/protocol";
import { Store } from "../src/store.ts";
import { Assistant, formatUserFacingAssistantError } from "../src/assistant/assistant.ts";
import { formatAcpRoundPrompt } from "../src/assistant/acpLlmBridge.ts";
import {
  CONTEXT_HANDOFF_THRESHOLD_RATIO,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  HANDOFF_MESSAGE_PREFIX,
  buildStructuredHandoffPacket,
  estimateMessagesContextUsage,
  isContextOverflowError,
  scrubHandoffText,
} from "../src/assistant/contextHandoff.ts";
import type { LlmRequest, LlmResult, Msg } from "../src/assistant/llm.ts";

function makeTempStore(t: { after: (fn: () => void) => void }): { store: Store; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "hp-track10b-handoff-"));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  t.after(() => {
    try {
      store.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, dbPath };
}

function makeHostDevice(): Device {
  return {
    id: "dev-host-1",
    name: "Studio Mac",
    kind: "host",
    platform: "darwin",
    online: true,
    createdAt: 1_000,
    lastSeenAt: 1_000,
  };
}

async function waitForChain(assistant: Assistant): Promise<void> {
  await (assistant as unknown as { chain: Promise<unknown> }).chain;
}

describe("Track 10B: Percentage-based structured context handoff compression & emergency retry", () => {
  test("estimator triggers >= 75% on 42 historical base64 screenshots and structured Handoff Packet strips them while preserving constraints, paths & latest turn image", () => {
    const fakeScreenshotBase64 = "A".repeat(48_000);
    const messages: Msg[] = [
      {
        role: "user",
        content:
          "请帮我把 /workspace/demo/apps/relay/src/server.ts 的发布流程整理好，不要改 ShellSidebar.tsx，必须先跑完测试门禁。不要泄露 sk-secret1234567890 和 AIzaSyB1234567890abcdefghijk。",
      },
      {
        role: "assistant",
        content: "已确认 /workspace/demo/apps/relay/src/server.ts 位于 release/v0.3.45 分支，token Bearer secret_token_xyz123 已处理。",
      },
    ];
    // Simulate a bloated 42-screenshot session (matching the real 2.9 MB incident)
    for (let i = 0; i < 42; i += 1) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: `历史截图步骤 #${i + 1}` },
          { type: "image", mimeType: "image/jpeg", data: fakeScreenshotBase64 },
        ],
      });
      messages.push({ role: "assistant", content: `已查看步骤 #${i + 1} 截图并核实状态。` });
    }
    const freshCurrentImage = "B".repeat(256);
    messages.push({
      role: "user",
      content: [
        { type: "text", text: "现在帮我看下这张最新截图有没有错位？" },
        { type: "image", mimeType: "image/png", data: freshCurrentImage },
      ],
    });

    const usage = estimateMessagesContextUsage(messages, {
      contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
    });
    assert.equal(CONTEXT_HANDOFF_THRESHOLD_RATIO, 0.75);
    assert.equal(usage.imageCount, 43);
    assert.equal(usage.shouldHandoff, true, `expected 43 screenshots to exceed 75% budget (got ${usage.usagePct}%)`);
    assert.ok(usage.usagePct >= 75);

    const packet = buildStructuredHandoffPacket(messages, { usagePct: usage.usagePct });
    assert.ok(packet.summary.includes("## 当前目标与待办"));
    assert.ok(packet.summary.includes("## 用户约束与已定决策"));
    assert.ok(packet.summary.includes("## 已核实的关键路径、设备与结论"));
    assert.ok(packet.summary.includes("## 下一步动作"));
    assert.ok(packet.summary.includes("不要改 ShellSidebar.tsx"));
    assert.ok(packet.summary.includes("/workspace/demo/apps/relay/src/server.ts"));
    // Zero secret leakage
    assert.ok(!packet.summary.includes("sk-secret1234567890"));
    assert.ok(!packet.summary.includes("AIzaSyB1234567890abcdefghijk"));
    assert.ok(!packet.summary.includes("secret_token_xyz123"));
    // Stripped all 42 historical screenshots while keeping the brand-new final user turn image
    assert.equal(packet.strippedImages, 42);
    assert.ok(packet.approxBytesAfter < packet.approxBytesBefore / 20);
    assert.match(packet.traceLabel, /上下文已达 \d+%，已自动交接至新会话继续/);

    let retainedImages = 0;
    for (const m of packet.nextMessages) {
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b.type === "image") {
            retainedImages += 1;
            assert.equal(b.data, freshCurrentImage);
          }
        }
      }
    }
    assert.equal(retainedImages, 1, "only the brand-new current user message image may survive handoff");
    assert.ok(
      typeof packet.nextMessages[0]?.content === "string" &&
        packet.nextMessages[0].content.startsWith(HANDOFF_MESSAGE_PREFIX),
    );
  });

  test("Assistant proactive >= 75% handoff emits transparent trace step, persists SQLite checkpoint across restarts, and resets on clear()", async (t) => {
    const { store, dbPath } = makeTempStore(t);
    const seenRequests: LlmRequest[] = [];
    const llm = async (req: LlmRequest): Promise<LlmResult> => {
      seenRequests.push(req);
      return {
        model: "test-model",
        stopReason: "end_turn",
        content: [{ type: "text", text: `已收到并继续（共 ${req.messages.length} 条消息）` }],
      };
    };

    let now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const host = {
      agents: () => [],
      devices: () => [],
      call: async () => ({}) as never,
      toViewers: () => {},
      log: () => {},
    };

    const assistant = new Assistant({
      store,
      host,
      llm,
      executionMode: "model",
      contextWindowTokens: 4_096,
      handoffThresholdRatio: 0.75,
      now: () => (now += 1_000),
    });
    t.after(() => assistant.close());

    // Seed enough conversation history to push context above 75% of 4,096 tokens (~3,072 tokens)
    const heavyBlock = "这是很长的一段历史背景与排查记录，包含 /workspace/demo/src/app.ts 约束：严禁改动左侧空间栏。".repeat(28);
    for (let i = 0; i < 6; i += 1) {
      store.putAssistantItem(`u-${i}`, (now += 1_000), {
        id: `u-${i}`,
        ts: now,
        role: "user",
        text: `第 ${i + 1} 轮需求：${heavyBlock}`,
      });
      store.putAssistantItem(`a-${i}`, (now += 1_000), {
        id: `a-${i}`,
        ts: now,
        role: "assistant",
        text: `第 ${i + 1} 轮回复：已核实 /workspace/demo/src/app.ts 并完成步骤 ${i + 1}。`,
      });
    }

    // Boot fresh Assistant reading those stored items and send a new chat turn
    const a1 = new Assistant({
      store,
      host,
      llm,
      executionMode: "model",
      contextWindowTokens: 4_096,
      handoffThresholdRatio: 0.75,
      now: () => (now += 1_000),
    });
    t.after(() => a1.close());
    a1.say("请接着上一步继续检查", { id: "v1", name: "Desktop" });
    await waitForChain(a1);
    a1.close();

    assert.equal(seenRequests.length, 1);
    const firstMsg = seenRequests[0]!.messages[0];
    assert.ok(
      typeof firstMsg?.content === "string" && firstMsg.content.startsWith(HANDOFF_MESSAGE_PREFIX),
      "proactive handoff must start LLM payload with structured Handoff Packet",
    );
    assert.equal(seenRequests[0]!.forceNewSession, true);

    const lastReply = a1.state().items.at(-1);
    assert.equal(lastReply?.role, "assistant");
    assert.ok(
      lastReply?.traceSteps?.some((s) => /上下文已达 \d+%，已自动交接至新会话继续/.test(s.title)),
      `expected transparent handoff trace step, got: ${JSON.stringify(lastReply?.traceSteps)}`,
    );

    // Simulate Relay restart: new Store + new Assistant on same SQLite DB
    store.close();
    const store2 = new Store(dbPath);
    t.after(() => {
      try {
        store2.close();
      } catch {}
    });
    const a2 = new Assistant({
      store: store2,
      host,
      llm,
      executionMode: "model",
      contextWindowTokens: 4_096,
      handoffThresholdRatio: 0.75,
      now: () => (now += 1_000),
    });
    t.after(() => a2.close());
    a2.say("下一轮新问题", { id: "v1", name: "Desktop" });
    await waitForChain(a2);

    assert.equal(seenRequests.length, 2);
    const turn2Msgs = seenRequests[1]!.messages;
    assert.ok(
      typeof turn2Msgs[0]?.content === "string" && turn2Msgs[0].content.startsWith(HANDOFF_MESSAGE_PREFIX),
      "restarted Assistant must restore persisted SQLite handoff checkpoint",
    );
    // Must NOT resend the raw heavy pre-checkpoint turns (`heavyBlock` is gone; only compact summary + post-checkpoint turns remain)
    const turn2Joined = JSON.stringify(turn2Msgs);
    assert.ok(!turn2Joined.includes(heavyBlock), "raw heavy historical turns must be sliced after persisted checkpoint");
    assert.ok(turn2Msgs.length <= 6, `expected compact message count after checkpoint slice, got ${turn2Msgs.length}`);
    assert.ok(turn2Joined.includes("下一轮新问题"));

    // Clearing thread must wipe checkpoint too
    a2.clear();
    a2.say("全新对话第一句", { id: "v1", name: "Desktop" });
    await waitForChain(a2);
    a2.close();
    assistant.close();
    assert.equal(seenRequests.length, 3);
    assert.ok(!JSON.stringify(seenRequests[2]!.messages).includes(HANDOFF_MESSAGE_PREFIX));
    void assistant;
  });

  test("emergency handoff retries cleanly ONCE on upstream context_length_exceeded and never loops infinitely", async (t) => {
    const { store } = makeTempStore(t);
    let now = Date.UTC(2026, 11, 20, 12, 30, 0);
    let callCount = 0;
    const capturedForceNew: Array<boolean | undefined> = [];

    const assistant = new Assistant({
      store,
      host: {
        agents: () => [],
        devices: () => [],
        call: async () => ({}) as never,
        toViewers: () => {},
        log: () => {},
      },
      llm: async (req: LlmRequest): Promise<LlmResult> => {
        callCount += 1;
        capturedForceNew.push(req.forceNewSession);
        if (callCount === 1) {
          throw new Error("400 context_length_exceeded: maximum context length reached");
        }
        return {
          model: "test-model",
          stopReason: "end_turn",
          content: [{ type: "text", text: "交接压缩后已成功恢复答复" }],
        };
      },
      executionMode: "model",
      now: () => (now += 1_000),
    });
    t.after(() => assistant.close());

    assistant.say("请继续分析前面的问题", { id: "v1", name: "Desktop" });
    await waitForChain(assistant);
    assistant.close();

    assert.equal(callCount, 2, "must execute exactly 1 emergency retry");
    assert.deepEqual(capturedForceNew, [undefined, true]);
    const reply = assistant.state().items.at(-1);
    assert.equal(reply?.error, undefined);
    assert.ok(reply?.text.includes("交接压缩后已成功恢复答复"));
    assert.ok(
      reply?.traceSteps?.some((s) => s.title.includes("上下文超限，已自动压缩交接至新会话重试")),
      `expected emergency handoff trace step, got: ${JSON.stringify(reply?.traceSteps)}`,
    );

    // If even the emergency retry overflows, it must stop after 1 retry (never loop) and emit friendly Chinese copy
    let persistentCalls = 0;
    const { store: store2 } = makeTempStore(t);
    const aFail = new Assistant({
      store: store2,
      host: {
        agents: () => [],
        devices: () => [],
        call: async () => ({}) as never,
        toViewers: () => {},
        log: () => {},
      },
      llm: async (): Promise<LlmResult> => {
        persistentCalls += 1;
        throw new Error("prompt is too long: token limit exceeded");
      },
      executionMode: "model",
      now: () => (now += 1_000),
    });
    t.after(() => aFail.close());
    aFail.say("还是超长", { id: "v1", name: "Desktop" });
    await waitForChain(aFail);
    aFail.close();
    assert.equal(persistentCalls, 2, "emergency retry must be strictly bounded to 1 attempt");
    const errBubble = aFail.state().items.at(-1);
    assert.equal(errBubble?.error, true);
    assert.ok(errBubble?.text.includes("上下文内容过长"));
    assert.equal(isContextOverflowError(new Error("prompt is too long")), true);
    assert.ok(formatUserFacingAssistantError(new Error("context_length_exceeded")).includes("上下文内容过长"));
  });

  test("stale stateful ACP session hitting first_token_timeout triggers emergency handoff retry ONCE with forceNewSession=true", async (t) => {
    const { store } = makeTempStore(t);
    let now = Date.UTC(2026, 11, 20, 12, 45, 0);
    const hostDev = makeHostDevice();
    const acpCalls: Array<{ forceNewSession?: boolean; prompt: string }> = [];

    const assistant = new Assistant({
      store,
      host: {
        agents: () => [],
        devices: () => [hostDev],
        call: (async (_devId: string, method: string, params: Record<string, unknown>) => {
          if (method === "acp.prompt") {
            acpCalls.push({
              forceNewSession: params.forceNewSession as boolean | undefined,
              prompt: String(params.prompt ?? ""),
            });
            // Turn 1 establishes stateful ACP session
            if (acpCalls.length === 1) {
              return { ok: true, text: "第一轮回复成功", usedHarness: "omp", usedModel: "gemini-4-hydrogen", steps: [] };
            }
            // Turn 2 attempt 1 stalls with first_token_timeout on stale session
            if (acpCalls.length === 2) {
              return {
                ok: false,
                text: "",
                reason: "first_token_timeout",
                error: "first_token_timeout",
                fallbackToModelMode: false,
                steps: [],
              };
            }
            // Turn 2 emergency retry with forceNewSession=true succeeds cleanly
            return {
              ok: true,
              text: "新会话交接后秒回成功",
              usedHarness: "omp",
              usedModel: "gemini-4-hydrogen",
              sessionRotated: true,
              sessionRotationReason: "relay_handoff",
              steps: [],
            };
          }
          return {};
        }) as never,
        toViewers: () => {},
        log: () => {},
      },
      executionMode: "acp",
      acp: {
        harness: "omp",
        deviceId: hostDev.id,
        model: "gemini-4-hydrogen",
        fallbackToModel: false,
      },
      now: () => (now += 1_000),
    });
    t.after(() => assistant.close());

    assistant.say("第一轮先记住目标：不要改左侧栏", { id: "v1", name: "Desktop" });
    await waitForChain(assistant);
    assert.equal(acpCalls.length, 1);

    assistant.say("你好啊", { id: "v1", name: "Desktop" });
    await waitForChain(assistant);
    assistant.close();

    assert.equal(acpCalls.length, 3, "Turn 2 must fail once then perform 1 emergency fresh-session retry");
    assert.equal(acpCalls[1]!.forceNewSession, undefined);
    assert.equal(acpCalls[2]!.forceNewSession, true);
    assert.ok(acpCalls[2]!.prompt.includes(HANDOFF_MESSAGE_PREFIX), "emergency ACP retry must include Handoff Packet");
    const lastReply = assistant.state().items.at(-1);
    assert.equal(lastReply?.error, undefined);
    assert.ok(lastReply?.text.includes("新会话交接后秒回成功"));
    assert.ok(
      lastReply?.traceSteps?.some((s) => s.title.includes("旧会话加载超时，已自动交接上下文至新会话重试")),
      `expected stale ACP timeout trace step, got: ${JSON.stringify(lastReply?.traceSteps)}`,
    );
  });

  test("P1-A1: default fallbackToModel=true prioritizes fresh-session ACP handoff retry before cloud fallback and never double-hits dead cloud", async (t) => {
    const hostDev = makeHostDevice();

    // Case A: stale ACP first_token_timeout -> retries fresh ACP with forceNewSession=true -> succeeds with 0 cloud fallback calls
    {
      const { store } = makeTempStore(t);
      let now = Date.UTC(2026, 11, 20, 13, 0, 0);
      const acpCalls: Array<{ forceNewSession?: boolean; prompt: string }> = [];
      let cloudCalls = 0;
      const assistant = new Assistant({
        store,
        host: {
          agents: () => [],
          devices: () => [hostDev],
          call: (async (_devId: string, method: string, params: Record<string, unknown>) => {
            if (method === "acp.prompt") {
              acpCalls.push({
                forceNewSession: params.forceNewSession as boolean | undefined,
                prompt: String(params.prompt ?? ""),
              });
              if (acpCalls.length === 1) {
                return { ok: true, text: "首轮建立会话成功", usedHarness: "omp", usedModel: "gemini-4-hydrogen", steps: [] };
              }
              if (acpCalls.length === 2) {
                return {
                  ok: false,
                  text: "",
                  reason: "first_token_timeout",
                  error: "first_token_timeout",
                  fallbackToModelMode: true,
                  steps: [],
                };
              }
              return { ok: true, text: "新会话 ACP 重试秒回", usedHarness: "omp", usedModel: "gemini-4-hydrogen", steps: [] };
            }
            return {};
          }) as never,
          toViewers: () => {},
          log: () => {},
        },
        llm: async () => {
          cloudCalls += 1;
          throw new TypeError("fetch failed");
        },
        executionMode: "acp",
        acp: { harness: "omp", deviceId: hostDev.id, model: "gemini-4-hydrogen", fallbackToModel: true },
        now: () => (now += 1_000),
      });
      t.after(() => assistant.close());

      assistant.say("记住目标 A", { id: "v1", name: "Desktop" });
      await waitForChain(assistant);
      assistant.say("你好啊", { id: "v1", name: "Desktop" });
      await waitForChain(assistant);

      assert.equal(acpCalls.length, 3);
      assert.equal(acpCalls[2]!.forceNewSession, true);
      assert.ok(acpCalls[2]!.prompt.includes(HANDOFF_MESSAGE_PREFIX));
      assert.equal(cloudCalls, 0, "fresh ACP handoff retry succeeded so dead cloud must NOT be touched");
      const last = assistant.state().items.at(-1);
      assert.equal(last?.error, undefined);
      assert.ok(last?.text.includes("新会话 ACP 重试秒回"));
    }

    // Case B: stale ACP times out -> fresh ACP retry ALSO times out -> dead cloud called STRICTLY ONCE (never 2x) with dual-cause diagnostic
    {
      const { store } = makeTempStore(t);
      let now = Date.UTC(2026, 11, 20, 13, 10, 0);
      const acpCalls: Array<{ forceNewSession?: boolean }> = [];
      let cloudCalls = 0;
      const assistant = new Assistant({
        store,
        host: {
          agents: () => [],
          devices: () => [hostDev],
          call: (async (_devId: string, method: string, params: Record<string, unknown>) => {
            if (method === "acp.prompt") {
              acpCalls.push({ forceNewSession: params.forceNewSession as boolean | undefined });
              if (acpCalls.length === 1) {
                return { ok: true, text: "首轮成功", usedHarness: "omp", usedModel: "gemini-4-hydrogen", steps: [] };
              }
              return {
                ok: false,
                text: "",
                reason: "first_token_timeout",
                error: "first_token_timeout",
                fallbackToModelMode: true,
                steps: [],
              };
            }
            return {};
          }) as never,
          toViewers: () => {},
          log: () => {},
        },
        llm: async () => {
          cloudCalls += 1;
          throw new TypeError("fetch failed");
        },
        executionMode: "acp",
        acp: { harness: "omp", deviceId: hostDev.id, model: "gemini-4-hydrogen", fallbackToModel: true },
        now: () => (now += 1_000),
      });
      t.after(() => assistant.close());

      assistant.say("第一轮", { id: "v1", name: "Desktop" });
      await waitForChain(assistant);
      assistant.say("第二轮", { id: "v1", name: "Desktop" });
      await waitForChain(assistant);

      assert.equal(acpCalls.length, 3, "must attempt stale ACP then 1 fresh forceNewSession ACP retry");
      assert.equal(acpCalls[2]!.forceNewSession, true);
      assert.equal(cloudCalls, 1, "dead backup cloud must be hit strictly ONCE, never twice");
      const errBubble = assistant.state().items.at(-1);
      assert.equal(errBubble?.error, true);
      assert.match(errBubble?.text ?? "", /响应超时.*备用 API 模型时网络连接失败/);
    }
  });

  test("P1-A2: formatAcpRoundPrompt preserves full 3,600-char Handoff Packet past >=8 messages and keeps toolChoice on mid-turn forceNewSession", () => {
    const tailMarker = "TAIL_DECISION_PRESERVED_3200";
    const bigHandoff = `${HANDOFF_MESSAGE_PREFIX} · 原上下文已达 82%]\n## 当前目标与待办\n- ${"约束正文内容".repeat(420)}\n- ${tailMarker}`;
    assert.ok(bigHandoff.length > 2_400 && bigHandoff.length < 3_600);

    const msgs: Msg[] = [
      { role: "user", content: bigHandoff },
      { role: "assistant", content: "已承接交接摘要。" },
    ];
    for (let i = 0; i < 4; i += 1) {
      msgs.push({ role: "user", content: `后续对话 ${i}` });
      msgs.push({ role: "assistant", content: `回复 ${i}` });
    }
    msgs.push({ role: "user", content: "当前最新问题" });

    const round0Prompt = formatAcpRoundPrompt(msgs, 0, "auto", { statefulSession: false, forceNewSession: true });
    assert.ok(round0Prompt.includes(HANDOFF_MESSAGE_PREFIX), "Handoff Packet must NOT be dropped when messages.length >= 8");
    assert.ok(round0Prompt.includes(tailMarker), "3,200-char Handoff Packet must NOT be truncated at 1,200 chars");
    assert.ok(round0Prompt.includes("[当前用户消息]"));

    const midTurnMsgs: Msg[] = [
      ...msgs.slice(0, -1),
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "list_agents", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "2 agents online" }] },
    ];
    const midPrompt = formatAcpRoundPrompt(midTurnMsgs, 2, "none", {
      statefulSession: false,
      forceNewSession: true,
      disableNativeTools: false,
    });
    assert.ok(midPrompt.includes(HANDOFF_MESSAGE_PREFIX), "mid-turn forceNewSession must carry Handoff Packet");
    assert.ok(midPrompt.includes(tailMarker), "mid-turn forceNewSession must keep full Handoff Packet");
    assert.ok(midPrompt.includes("不要再输出 tool_calls JSON"), "mid-turn forceNewSession must preserve toolChoice='none' suffix");
  });

  test("P1-A3: scrubHandoffText and Handoff Packet redact embedded URL passwords and truncated PEM private keys", () => {
    const rawUrl = "已连接 https://alice:SuperSecretPass99@db.internal:5432/v1/api 与 postgres://admin:dbPass88@10.0.0.1/db";
    const pemHeader = ["-----BEGIN", "RSA PRIVATE", "KEY-----"].join(" ");
    const truncatedPem = `${pemHeader}\nMIIEowIBAAKCAQEA1234567890SECRETKEYBODYWITHOUTEND`;
    const scrubbedUrl = scrubHandoffText(rawUrl);
    assert.ok(!scrubbedUrl.includes("SuperSecretPass99"), `URL password leaked: ${scrubbedUrl}`);
    assert.ok(!scrubbedUrl.includes("dbPass88"), `postgres URL password leaked: ${scrubbedUrl}`);
    assert.ok(scrubbedUrl.includes("https://***:***@db.internal:5432/v1/api"));

    const scrubbedPem = scrubHandoffText(truncatedPem);
    assert.ok(!scrubbedPem.includes("MIIEowIBAAKCAQEA"), `truncated PEM leaked: ${scrubbedPem}`);
    assert.ok(scrubbedPem.includes("[PRIVATE_KEY_REDACTED]"));

    const packet = buildStructuredHandoffPacket(
      [
        { role: "user", content: `请检查 ${rawUrl} 并保留配置` },
        { role: "assistant", content: `发现密钥片段：\n${truncatedPem}` },
        { role: "user", content: "现在继续" },
      ],
      { usagePct: 80 },
    );
    assert.ok(!packet.summary.includes("SuperSecretPass99"));
    assert.ok(!packet.summary.includes("dbPass88"));
    assert.ok(!packet.summary.includes("MIIEowIBAAKCAQEA"));
  });
});
