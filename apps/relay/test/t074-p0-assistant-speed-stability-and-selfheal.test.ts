import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AcpHarnessInfoView,
  AcpPromptStreamEvent,
  Agent,
  Device,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
} from "@herdr-pocket/protocol";
import { classifyCloudTurnEffort } from "../src/assistant/adaptiveEffort.ts";
import { AcpDeviceRouter, poolHealthyAcpCandidates } from "../src/assistant/acpDeviceRouter.ts";
import { createAcpBackedLlm } from "../src/assistant/acpLlmBridge.ts";
import { filterRealAcpToolSteps, isAcpStatusNoteStep } from "../src/assistant/acpStreamDeadline.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { evaluateHumanLikeness } from "../src/assistant/humanLikeness.ts";
import { normalizeMemoryTemporalKind } from "../src/assistant/memoryPolicy.ts";
import { MemoryMeshStore } from "../src/assistant/memoryStore.ts";
import { EventLog } from "../src/eventlog.ts";
import { Store } from "../src/store.ts";

function makeHost(id: string, name: string, online = true): Device {
  return { id, name, kind: "host", platform: "darwin", online, createdAt: 1, lastSeenAt: 1 };
}

function makeHarness(id: string, health: "healthy" | "auth_required" | "quota_exhausted" = "healthy", model = "provider/m1"): AcpHarnessInfoView {
  const available = health === "healthy";
  return {
    id,
    label: id,
    command: id,
    args: [],
    available,
    health,
    models: available ? [{ id: model }] : [],
    supportsModelSelect: available,
    supportsSessionResume: true,
  };
}

describe("Deliverable A.1: Fast/Slow Effort Tiering (Cloud + ACP + Expired Pending Actions)", () => {
  test("short greetings & casual chitchat converge xhigh -> low while deep/code/tool turns stay xhigh", () => {
    for (const q of ["你好啊", "你好呀！", "[语音] 你好啊", "今天星期几", "现在几点了", "晚饭吃啥", "你好你好", "最近忙吗"]) {
      const d = classifyCloudTurnEffort({ occasion: "text", userQuery: q, round: 0, configuredEffort: "xhigh" });
      assert.equal(d.isLightweight, true, `expected lightweight for ${q}`);
      assert.equal(d.converged, true, `expected converged for ${q}`);
      assert.equal(d.effectiveEffort, "low", `expected low for ${q}`);
      assert.equal(d.reasoningEffortOverride, "low");
    }

    for (const deep of [
      "重构 server.ts 的心跳超时并补回归测试",
      "检查三台电脑的 agent 运行状态",
      "为什么报错 502",
      "对比 SQLite WAL 和 PostgreSQL 锁机制",
    ]) {
      const d = classifyCloudTurnEffort({ occasion: "text", userQuery: deep, round: 0, configuredEffort: "xhigh" });
      assert.equal(d.converged, false, `deep prompt must stay xhigh: ${deep}`);
      assert.equal(d.effectiveEffort, "xhigh");
      assert.equal(d.reasoningEffortOverride, undefined);
    }
  });

  test("ACP mode converges '你好啊' from xhigh to low even with expired historical pending action, while keeping xhigh for deep coding tasks", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t074-effort-acp-"));
    const store = new Store(join(dir, "relay.db"));
    const eventLog = new EventLog(store);
    const hostDev = makeHost("host-mac", "Mac Studio");
    const sentParams: RpcParams<"acp.prompt">[] = [];

    let nowMs = 1_770_000_000_000;
    const asst = new Assistant({
      store,
      workspace: store.workspace(new Sealer(null)),
      executionMode: "acp",
      autoFailover: true,
      acp: { harness: "agy", model: "gemini-3-pro", effort: "xhigh", deviceId: hostDev.id, fallbackToModel: false },
      now: () => nowMs,
      host: {
        devices: () => [hostDev],
        agents: () => [],
        acpHarnesses: () => [makeHarness("agy", "healthy", "gemini-3-pro")],
        toViewers: () => {},
        log: () => {},
        event: (e) => eventLog.record(e),
        logs: (q) => eventLog.query(q),
        call: async <M extends RpcMethod>(_id: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
          if (method === "acp.harnesses") {
            return { harnesses: [makeHarness("agy", "healthy", "gemini-3-pro")] } as RpcResult<M>;
          }
          if (method === "acp.prompt") {
            sentParams.push(params as RpcParams<"acp.prompt">);
            return { ok: true, text: "在呢，有什么事直接说。", usedHarness: "agy", usedModel: "gemini-3-pro" } as RpcResult<M>;
          }
          return {} as RpcResult<M>;
        },
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Seed an OLD expired pending action (> 15 min ago) to verify it does NOT poison future greeting turns!
    store.putAssistantItem("item-old-expired", nowMs - 20 * 60_000, {
      id: "item-old-expired",
      ts: nowMs - 20 * 60_000,
      role: "assistant",
      text: "",
      action: {
        id: "act_expired_1",
        kind: "send",
        summary: "旧的过期动作",
        state: "pending",
        createdAt: nowMs - 20 * 60_000,
        expiresAt: nowMs - 10 * 60_000,
      },
    });
    // Push into live items via internal state check (simulate restart load by constructing second instance or testing directly)
    (asst as unknown as { items: unknown[] }).items.push({
      id: "item-old-expired",
      ts: nowMs - 20 * 60_000,
      role: "assistant",
      text: "",
      action: {
        id: "act_expired_1",
        kind: "send",
        summary: "旧的过期动作",
        state: "pending",
        createdAt: nowMs - 20 * 60_000,
        expiresAt: nowMs - 10 * 60_000,
      },
    });

    asst.say("你好啊", { id: "v1", name: "Phone" });
    await (asst as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(sentParams.length, 1);
    assert.equal(sentParams[0]!.effort, "low", "ACP greeting '你好啊' must downgrade xhigh -> low");

    const greetingTurnEv = eventLog.query({ kind: "assistant.turn", limit: 10 }).at(-1);
    assert.equal(greetingTurnEv?.data?.configuredEffort, "xhigh");
    assert.equal(greetingTurnEv?.data?.effectiveEffort, "low");

    nowMs += 2_000;
    asst.say("帮我分析一下 relay.ts 里的并发竞态问题", { id: "v1", name: "Phone" });
    await (asst as unknown as { chain: Promise<unknown> }).chain;
    assert.equal(sentParams.length, 2);
    assert.equal(sentParams[1]!.effort, "xhigh", "ACP deep coding task must retain xhigh");
  });
});

describe("Deliverable A.2: Empty-Reply Retry, Status-Note Filtering & Reply Quality Scorer", () => {
  test("excludes model-switch status notes from completedStepLabels and retries healthy fallback on round-0 empty reply", async () => {
    assert.equal(isAcpStatusNoteStep("自动切换至 Mimo v2.6"), true);
    assert.equal(isAcpStatusNoteStep("已切换至备用模型 Claude"), true);
    assert.equal(isAcpStatusNoteStep("读取文件 · server.ts"), false);
    assert.deepEqual(
      filterRealAcpToolSteps(["自动切换至 Mimo v2.6", "已切换至备用模型 GPT", "读取文件 · a.ts", "读取文件 · a.ts"]),
      ["读取文件 · a.ts"],
    );

    const hostDev = makeHost("h1", "MacBook");
    const attemptedHarnesses: string[] = [];
    let httpFallbackCalled = 0;

    // Case 1: Primary switched to Mimo and returned empty text with 0 real tools -> retries next ACP fallback!
    const llmWithAcpBackup = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({
        harness: "agy",
        fallbacks: [{ harness: "mimo" }, { harness: "claude", model: "claude-sonnet" }],
        fallbackToModel: true,
      }),
      resolveHostDevice: () => hostDev,
      callAcpPrompt: async (_devId, params) => {
        attemptedHarnesses.push(params.harness);
        if (params.harness === "agy") {
          return { ok: true, text: "", fellBack: true, usedHarness: "mimo", usedModel: "mimo-v2.6", steps: [] };
        }
        return { ok: true, text: "已查到结果，一切正常。", usedHarness: params.harness, usedModel: params.model };
      },
      fallbackLlm: async () => {
        httpFallbackCalled += 1;
        return { model: "cloud-backup", stopReason: "end_turn", content: [{ type: "text", text: "cloud" }] };
      },
    });

    const out1 = await llmWithAcpBackup({
      system: "sys",
      messages: [{ role: "user", content: "帮我看看状态" }],
      tools: [],
    });
    assert.deepEqual(attemptedHarnesses, ["agy", "claude"]);
    assert.equal(httpFallbackCalled, 0);
    const out1Text = out1.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    assert.equal(out1Text, "已查到结果，一切正常。");
    assert.doesNotMatch(out1Text, /已完成操作|没有额外输出文字|自动切换至/);

    // Case 2: All ACP candidates return empty with 0 real tools -> falls back to healthy HTTP fallbackLlm!
    const llmWithHttpFallback = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "agy", fallbackToModel: true }),
      resolveHostDevice: () => hostDev,
      callAcpPrompt: async () => ({
        ok: true,
        text: "   ",
        fellBack: true,
        usedHarness: "mimo",
        usedModel: "mimo-v2.6",
        steps: ["自动切换至 Mimo v2.6"],
      }),
      fallbackLlm: async () => {
        httpFallbackCalled += 1;
        return { model: "cloud-backup", stopReason: "end_turn", content: [{ type: "text", text: "这是备用模型返回的真实内容。" }] };
      },
    });

    const out2 = await llmWithHttpFallback({
      system: "sys",
      messages: [{ role: "user", content: "帮我查一下" }],
      tools: [],
    });
    assert.equal(httpFallbackCalled, 1);
    const out2Text = out2.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    assert.equal(out2Text, "这是备用模型返回的真实内容。");

    // Case 3: No fallback available -> rejects explicitly with empty_reply instead of robotic placeholder
    const llmNoFallback = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "agy", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      callAcpPrompt: async () => ({ ok: true, text: "", fellBack: true, usedHarness: "mimo", usedModel: "mimo-v2.6" }),
    });
    await assert.rejects(
      () => llmNoFallback({ system: "sys", messages: [{ role: "user", content: "你好" }], tools: [] }),
      /empty_reply|空回复/,
    );
  });

  test("evaluateHumanLikeness NEVER scores empty or placeholder fallback replies at 100 and marks passed: false", () => {
    const badReplies = [
      "",
      "   ",
      "已完成操作（自动切换至 Mimo v2.6），没有额外输出文字。",
      "已完成操作（自动切换至备用模型），没有额外输出文字。",
      "刚才的操作已经执行完了，没有额外补充说明。",
      "刚才没有返回文字结果，可以再说一声我重新跑一遍。",
      "自动切换至 Mimo v2.6",
    ];
    for (const reply of badReplies) {
      const report = evaluateHumanLikeness(reply);
      assert.equal(report.passed, false, `expected passed=false for "${reply}"`);
      assert.ok(report.score < 50, `expected score < 50 for "${reply}", got ${report.score}`);
      assert.ok(
        report.violations.some((v) => v.kind === "empty_or_placeholder_fallback"),
        `expected empty_or_placeholder_fallback violation for "${reply}"`,
      );
    }

    const goodReport = evaluateHumanLikeness("看了一眼，三台电脑都在线，刚刚那个脚本也跑完了，日志里没有报错。");
    assert.equal(goodReport.passed, true);
    assert.ok(goodReport.score >= 85);
  });
});

describe("Deliverable A.3: Streaming Heartbeat Timeout Renewal & Cross-Device Healthy ACP Pool", () => {
  test("streaming heartbeats renew idle deadline past idleTimeoutMs, stalled calls expire at idleTimeoutMs, runaway calls stop at hardCeilingMs", async () => {
    const hostDev = makeHost("h-stream", "Mac Studio");
    let activeStreamCb: ((ev: AcpPromptStreamEvent) => void) | null = null;
    const cancelCalls: string[] = [];

    // 1. Active thinking turn sending reasoning deltas every 40ms for 220ms (> 110ms idle timeout!) MUST SUCCEED
    const llmAlive = createAcpBackedLlm({
      sessionKey: "assistant:think",
      timeoutMs: 110,
      idleTimeoutMs: 110,
      hardCeilingMs: 600,
      getAcpConfig: () => ({ harness: "agy", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      registerStream: (_streamId, _devId, cb) => {
        activeStreamCb = cb;
        return () => { activeStreamCb = null; };
      },
      callAcpCancel: async (_id, p) => { cancelCalls.push(p.sessionKey); },
      callAcpPrompt: async () => {
        for (let i = 0; i < 5; i += 1) {
          await delay(42);
          activeStreamCb?.({ kind: "reasoning", delta: `思考步骤 ${i + 1}…` });
        }
        await delay(30);
        return { ok: true, text: "深度思考完成。", usedHarness: "agy" };
      },
    });
    const aliveRes = await llmAlive({ system: "sys", messages: [{ role: "user", content: "深度分析" }], tools: [] });
    assert.equal(aliveRes.content[0]?.type === "text" ? aliveRes.content[0].text : "", "深度思考完成。");
    assert.equal(cancelCalls.length, 0);

    // 2. Truly stalled call with ZERO heartbeats times out at idleTimeoutMs (~90ms) and sends acp.cancel
    const llmStalled = createAcpBackedLlm({
      sessionKey: "assistant:stalled",
      timeoutMs: 90,
      idleTimeoutMs: 90,
      hardCeilingMs: 600,
      getAcpConfig: () => ({ harness: "agy", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      registerStream: (_streamId, _devId, cb) => {
        activeStreamCb = cb;
        return () => { activeStreamCb = null; };
      },
      callAcpCancel: async (_id, p) => { cancelCalls.push(p.sessionKey); },
      callAcpPrompt: async () => {
        await delay(500);
        return { ok: true, text: "too-late" };
      },
    });
    const t0 = Date.now();
    await assert.rejects(
      () => llmStalled({ system: "sys", messages: [{ role: "user", content: "卡死测试" }], tools: [] }),
      /确认/,
    );
    assert.ok(Date.now() - t0 < 350, "stalled turn must expire near idleTimeoutMs");
    assert.deepEqual(cancelCalls, ["assistant:stalled"]);

    // 3. Runaway stream sending heartbeats forever stops cleanly at hardCeilingMs
    let stopHeartbeat = false;
    const llmCeiling = createAcpBackedLlm({
      sessionKey: "assistant:ceiling",
      timeoutMs: 80,
      idleTimeoutMs: 80,
      hardCeilingMs: 180,
      getAcpConfig: () => ({ harness: "agy", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      registerStream: (_streamId, _devId, cb) => {
        activeStreamCb = cb;
        return () => { activeStreamCb = null; stopHeartbeat = true; };
      },
      callAcpCancel: async (_id, p) => { cancelCalls.push(p.sessionKey); },
      callAcpPrompt: async () => {
        while (!stopHeartbeat) {
          await delay(30);
          activeStreamCb?.({ kind: "reasoning", delta: "." });
        }
        return { ok: true, text: "never" };
      },
    });
    const t1 = Date.now();
    await assert.rejects(
      () => llmCeiling({ system: "sys", messages: [{ role: "user", content: "无限流测试" }], tools: [] }),
      /确认/,
    );
    assert.ok(Date.now() - t1 < 450, "runaway stream must stop at hardCeilingMs");
    assert.ok(cancelCalls.includes("assistant:ceiling"));
  });

  test("AcpDeviceRouter falls back to warm cached healthy harnesses on probe timeout AND pools healthy candidates across all online hosts", async () => {
    const hostA = makeHost("host-a", "Busy Mac");
    const hostB = makeHost("host-b", "Idle Mac");
    const warmCache = new Map<string, AcpHarnessInfoView[]>([
      ["host-a", [makeHarness("agy", "healthy", "gemini-3-pro"), makeHarness("codex", "healthy", "gpt-5")]],
      ["host-b", [makeHarness("agy", "healthy", "gemini-3-pro"), makeHarness("claude", "healthy", "claude-4")]],
    ]);

    // Case 1: Only host-a online and its live 2.5s probe times out -> warm cache saves the turn!
    const hostOnlyA: AssistantHost = {
      devices: () => [hostA],
      agents: () => [],
      toViewers: () => {},
      log: () => {},
      acpHarnesses: (id) => warmCache.get(id),
      resolveAcpHarnesses: async () => { throw new Error("acp.harnesses probe timeout 2500ms"); },
      call: async () => { throw new Error("unused"); },
    };
    const routerA = new AcpDeviceRouter(hostOnlyA, true);
    const chosenA = await routerA.resolve({ harness: "agy", model: "gemini-3-pro", fallbackToModel: false });
    assert.ok(chosenA && "id" in chosenA && chosenA.id === "host-a", "must fall back to warm cached healthy harness");
    assert.equal(routerA.directory("host-a")?.length, 2);

    // Case 2: Both host-a (probe times out, warm cache) and host-b (live healthy) online -> live host-b wins AND pool contains BOTH!
    const hostMulti: AssistantHost = {
      devices: () => [hostA, hostB],
      agents: () => [],
      toViewers: () => {},
      log: () => {},
      acpHarnesses: (id) => warmCache.get(id),
      resolveAcpHarnesses: async (id) => {
        if (id === "host-a") return []; // simulated 2.5s timeout returning empty
        return warmCache.get("host-b")!;
      },
      call: async () => { throw new Error("unused"); },
    };
    const routerMulti = new AcpDeviceRouter(hostMulti, true);
    const chosenMulti = await routerMulti.resolve({ harness: "agy", model: "gemini-3-pro", fallbackToModel: false });
    assert.ok(chosenMulti && "id" in chosenMulti && chosenMulti.id === "host-b", "fresh live peer must outrank stale warm-cached host");

    const pool = routerMulti.healthyPool();
    const pooledDeviceIds = new Set(pool.map((p) => p.device.id));
    assert.deepEqual([...pooledDeviceIds].sort(), ["host-a", "host-b"], "healthyPool must span ALL online hosts");
    assert.ok(pool.some((p) => p.device.id === "host-b" && p.harness.id === "claude" && !p.staleCache));
    assert.ok(pool.some((p) => p.device.id === "host-a" && p.harness.id === "codex" && p.staleCache));

    const standalonePool = await poolHealthyAcpCandidates(hostMulti, { preferredHarness: "claude" });
    assert.equal(standalonePool[0]?.device.id, "host-b");
    assert.equal(standalonePool[0]?.harness.id, "claude");
  });
});

describe("Deliverable A.4: Memory temporalKind Self-Heal, Bare Stop-Notice Anti-Noise & SourceDevice Host Default", () => {
  test("MemoryMeshStore normalizes model-hallucinated temporalKind aliases (durable/permanent/long_term/long-term) cleanly", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t074-mem-alias-"));
    const store = new Store(join(dir, "relay.db"));
    const mem = new MemoryMeshStore(store.database(), new Sealer(null));
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    assert.equal(normalizeMemoryTemporalKind("durable"), "stable_preference");
    assert.equal(normalizeMemoryTemporalKind("permanent"), "stable_preference");
    assert.equal(normalizeMemoryTemporalKind("long_term"), "stable_preference");
    assert.equal(normalizeMemoryTemporalKind("long-term"), "stable_preference");
    assert.equal(normalizeMemoryTemporalKind("transient"), "current_state");
    assert.equal(normalizeMemoryTemporalKind("promise"), "commitment");
    assert.equal(normalizeMemoryTemporalKind("knowledge"), "understanding");
    assert.equal(normalizeMemoryTemporalKind("bogus_nonexistent_kind_xyz"), undefined);

    for (const [alias, expected] of [
      ["durable", "stable_preference"],
      ["permanent", "stable_preference"],
      ["long_term", "stable_preference"],
      ["long-term", "stable_preference"],
    ] as const) {
      const created = mem.create({
        fact: `测试记忆-${alias}`,
        temporalKind: alias as unknown as "stable_preference",
      });
      assert.equal(created.node.temporalKind, expected, `create alias ${alias} -> ${expected}`);
      const updated = mem.update(created.node.id, {
        temporalKind: "knowledge" as unknown as "understanding",
      });
      assert.equal(updated.node.temporalKind, "understanding");
    }

    assert.throws(
      () => mem.create({ fact: "无效类型测试", temporalKind: "completely_invalid_kind_xyz" as unknown as "stable_preference" }),
      /无效的记忆类型/,
    );
  });

  test("suppresses bare static '${handle}停了。' from chat timeline when woken summary fails transiently (logs event instead)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t074-bare-stop-"));
    const store = new Store(join(dir, "relay.db"));
    const eventLog = new EventLog(store);
    const hostDev = makeHost("h-wake", "MacBook");
    const frames: ServerFrame[] = [];
    let nowMs = 1_770_000_000_000;

    const agentObj = (status: Agent["status"]): Agent => ({
      key: `${hostDev.id}/hc:a1`,
      deviceId: hostDev.id,
      source: "hc",
      localId: "a1",
      harness: "claude-code",
      title: "后台任务甲",
      status,
      isShell: false,
      updatedAt: nowMs,
      statusSince: status === "working" ? nowMs - 120_000 : nowMs,
    });
    let currentAgents: Agent[] = [];

    const asst = new Assistant({
      store,
      workspace: store.workspace(new Sealer(null)),
      doneDelayMs: 10,
      minTurnMs: 10,
      deskTurnMs: 10,
      wakeTimeoutMs: 200,
      now: () => nowMs,
      llm: async () => { throw new Error("transient upstream 502"); },
      host: {
        devices: () => [hostDev],
        agents: () => currentAgents,
        toViewers: (f) => frames.push(structuredClone(f)),
        log: () => {},
        event: (e) => eventLog.record(e),
        logs: (q) => eventLog.query(q),
        call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ events: [], text: "" } as unknown as RpcResult<M>),
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    currentAgents = [agentObj("working")];
    asst.onAgents(hostDev.id, currentAgents);
    await delay(30);
    nowMs += 60_000;
    currentAgents = [agentObj("done")];
    asst.onAgents(hostDev.id, currentAgents);
    await delay(120);

    const chatTimelineBareStops = asst.state().items.filter((it) => (it.text ?? "").includes("后台任务甲停了。"));
    assert.equal(chatTimelineBareStops.length, 0, "bare static '停了。' must NOT spam chat timeline");

    const wsBareItems = frames.filter(
      (f) => f.type === "assistant_item" && (f.item.text ?? "").includes("后台任务甲停了。"),
    );
    assert.equal(wsBareItems.length, 0, "bare static '停了。' must NOT broadcast assistant_item to chat timeline");

    const wakeEvents = eventLog.query({ kind: "wake", limit: 20 });
    assert.ok(
      wakeEvents.some((e) => /suppressed bare stopped notice from chat timeline/i.test(e.msg)),
      "must record structured wake event when suppressing bare stop notice from chat timeline",
    );
  });

  test("read_file / list_files / browser_act default omitted device to verified sourceDevice.localHostId in multi-host mode", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t074-default-host-"));
    const store = new Store(join(dir, "relay.db"));
    const hostA = makeHost("host-a", "Office Mac");
    const hostB = makeHost("host-b", "Home Mac");
    const calledHosts: Array<{ deviceId: string; method: string }> = [];
    let llmCall = 0;

    const asst = new Assistant({
      store,
      workspace: store.workspace(new Sealer(null)),
      llm: async () => {
        llmCall += 1;
        if (llmCall === 1) {
          return {
            model: "test",
            stopReason: "tool_use",
            content: [
              { type: "tool_use", id: "tc1", name: "list_files", input: { path: "." } },
              { type: "tool_use", id: "tc2", name: "read_file", input: { path: "README.md" } },
              { type: "tool_use", id: "tc3", name: "browser_act", input: { op: "tabs" } },
            ],
          };
        }
        return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "已经查好了。" }] };
      },
      host: {
        devices: () => [hostA, hostB],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        call: async <M extends RpcMethod>(deviceId: string, method: M): Promise<RpcResult<M>> => {
          calledHosts.push({ deviceId, method });
          if (method === "files.list") return { root: "/workspace/demo", path: ".", entries: [{ path: "README.md", kind: "file", size: 12 }], truncated: false } as unknown as RpcResult<M>;
          if (method === "files.read") return { path: "README.md", size: 12, bytes: 12, offset: 0, text: "hello pocket", truncated: false } as unknown as RpcResult<M>;
          if (method === "browser.act") return { ok: true, tabs: [] } as unknown as RpcResult<M>;
          return {} as RpcResult<M>;
        },
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    asst.updateSettings({ plugins: { browser: true } }, "test");
    asst.say(
      "帮我看下当前目录、README 和浏览器标签",
      { id: "v-home", name: "Home Desktop" },
      {
        viewerDeviceId: "v-home",
        viewerDeviceName: "Home Desktop",
        viewerPlatform: "macos",
        clientKind: "desktop",
        localHostId: "host-b",
        localHostName: "Home Mac",
        localHostOnline: true,
      },
    );
    await (asst as unknown as { chain: Promise<unknown> }).chain;

    assert.deepEqual(
      calledHosts.map((c) => `${c.deviceId}:${c.method}`).sort(),
      ["host-b:browser.act", "host-b:files.list", "host-b:files.read"],
      "omitted device must default cleanly to verified sourceDevice.localHostId instead of rejecting with 要指定电脑",
    );
  });
});
