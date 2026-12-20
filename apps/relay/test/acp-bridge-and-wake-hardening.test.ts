import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type {
  Agent,
  AssistantItem,
  ConvEvent,
  Device,
  Notice,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
  WorkspaceTask,
} from "@herdr-pocket/protocol";
import {
  HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION,
  buildAcpSystemWithRelayToolProtocol,
  createAcpBackedLlm,
  formatAcpRoundPrompt,
  parseAcpStructuredToolCalls,
  shouldDisableAcpNativeTools,
} from "../src/assistant/acpLlmBridge.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmResult, ToolDef } from "../src/assistant/llm.ts";
import {
  WEB_SEARCH_USER_AGENT,
  fetchWebpageSmart,
  runWebSearch,
} from "../src/assistant/websearch.ts";
import { Store } from "../src/store.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function textResult(text: string): LlmResult {
  return { content: [{ type: "text", text }], stopReason: "end_turn", model: "test" };
}

function makeDevice(id = "mac-1", name = "MacBook"): Device {
  return { id, name, kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { localId: string }): Agent {
  const deviceId = overrides.deviceId ?? "mac-1";
  const source = overrides.source ?? "hc";
  return {
    key: overrides.key ?? `${deviceId}/${source}:${overrides.localId}`,
    deviceId,
    source,
    localId: overrides.localId,
    harness: overrides.harness ?? "claude-code",
    title: overrides.title ?? "发布检查",
    status: overrides.status ?? "idle",
    isShell: false,
    updatedAt: overrides.updatedAt ?? 1,
    sessionKey: overrides.sessionKey,
    statusSince: overrides.statusSince,
    preview: overrides.preview,
    cwd: overrides.cwd ?? "/workspace/demo",
  };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("ACP Bridge, Stop/Clear, WebSearch & H4 Proactive Wake Hardening (v0.3.45-beta.2 QA)", () => {
  test("P0 #1: disableNativeTools is strictly narrowed to workbuddy/codebuddy — never kills native tools on claude/codex/omp/antigravity/pi/opencode", async () => {
    assert.deepEqual([...HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION].sort(), ["codebuddy", "workbuddy"]);
    assert.equal(shouldDisableAcpNativeTools("workbuddy", true), true);
    assert.equal(shouldDisableAcpNativeTools("codebuddy", true), true);
    assert.equal(shouldDisableAcpNativeTools("workbuddy", false), false);

    const preservedHarnesses = ["claude", "codex", "omp", "antigravity", "pi", "opencode", "cursor", "gemini", "kimi"];
    for (const h of preservedHarnesses) {
      assert.equal(
        shouldDisableAcpNativeTools(h, true),
        false,
        `${h} must NOT set disableNativeTools=true`,
      );
    }

    const hostDev = makeDevice("host-narrow", "MacStudio");
    const sampleTools: ToolDef[] = [
      {
        name: "browser_act",
        description: "操控浏览器",
        input_schema: { type: "object", properties: { op: { type: "string" } }, required: ["op"] },
      },
    ];

    for (const harness of [...preservedHarnesses, "workbuddy", "codebuddy"]) {
      let sentParams: RpcParams<"acp.prompt"> | undefined;
      const bridge = createAcpBackedLlm({
        sessionKey: `s-${harness}`,
        timeoutMs: 5_000,
        getAcpConfig: () => ({ harness, fallbackToModel: false }),
        resolveHostDevice: () => hostDev,
        callAcpPrompt: async (_devId, params) => {
          sentParams = params;
          return { ok: true, text: "收到。", usedHarness: harness, steps: [] };
        },
      });
      await bridge({
        system: "你是小羊。",
        messages: [{ role: "user", content: "用 lark-cli 查一下消息" }],
        tools: sampleTools,
      });
      const expected = harness === "workbuddy" || harness === "codebuddy" ? true : undefined;
      assert.equal(
        sentParams?.disableNativeTools,
        expected,
        `harness=${harness} disableNativeTools mismatch`,
      );
      if (expected === undefined) {
        assert.doesNotMatch(
          sentParams?.system ?? "",
          /严格禁止调用你自身内置的任何本机 Shell/,
          `Non-isolated harness ${harness} prompt must not forbid local native skills`,
        );
      }
    }

    // Direct helper check for non-isolated vs isolated prompt guidance
    const nonIsoSys = buildAcpSystemWithRelayToolProtocol("基础", sampleTools, { disableNativeTools: false });
    assert.doesNotMatch(nonIsoSys, /严格禁止调用你自身内置/);
    assert.match(nonIsoSys, /lark-cli|git/);
    const nonIsoRound = formatAcpRoundPrompt(
      [
        { role: "user", content: "查一下" },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ],
      1,
      "auto",
      { disableNativeTools: false },
    );
    assert.doesNotMatch(nonIsoRound, /禁止调用内置/);
  });

  test("P0 #2: late ACP stream events arriving after stopActiveTurn NEVER re-lock busy=true or mutate settled draft", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-late-acp-stream-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev = makeDevice("host-late", "MacBook");
    const frames: ServerFrame[] = [];
    let capturedStreamId = "";
    let promptStarted = false;

    const asst = new Assistant({
      store,
      workspace,
      executionMode: "acp",
      acp: { harness: "claude", deviceId: hostDev.id, fallbackToModel: false, permissionMode: "auto" },
      host: {
        devices: () => [hostDev],
        agents: () => [],
        toViewers: (f) => frames.push(structuredClone(f)),
        log: () => {},
        call: (async (_devId: string, method: RpcMethod, params: RpcParams<RpcMethod>) => {
          if (method === "acp.prompt") {
            capturedStreamId = (params as RpcParams<"acp.prompt">).streamId ?? "";
            promptStarted = true;
            return await new Promise<never>(() => {});
          }
          if (method === "acp.cancel") return { ok: true };
          return {};
        }) as AssistantHost["call"],
      },
    });
    t.after(() => asst.close());

    asst.say("帮我查一下今天的日志");
    await waitUntil(() => promptStarted && Boolean(capturedStreamId));
    assert.equal(asst.state().busy, true);

    // Stop the active turn
    const stopRes = asst.stopActiveTurn();
    assert.equal(stopRes.stopped, true);
    await waitUntil(() => asst.state().busy === false);

    const frameCountAfterStop = frames.length;
    const itemsAfterStop = structuredClone(asst.state().items);

    // Inject late ACP stream frames AFTER stop (tool running, tool done, reasoning, text delta)
    asst.handleAcpStream(hostDev.id, capturedStreamId, {
      kind: "tool",
      toolCallId: "late-tc-1",
      title: "bash",
      toolKind: "execute",
      status: "in_progress",
      detail: "git status",
    });
    asst.handleAcpStream(hostDev.id, capturedStreamId, {
      kind: "tool",
      toolCallId: "late-tc-1",
      title: "bash",
      toolKind: "execute",
      status: "completed",
    });
    asst.handleAcpStream(hostDev.id, capturedStreamId, { kind: "reasoning", delta: "晚到的思考" });
    asst.handleAcpStream(hostDev.id, capturedStreamId, { kind: "delta", delta: "晚到的正文" });

    assert.equal(asst.state().busy, false, "Late ACP stream events must NEVER flip busy back to true");
    const postStopBusyFrames = frames
      .slice(frameCountAfterStop)
      .filter((f) => f.type === "assistant_busy" && f.busy === true);
    assert.equal(postStopBusyFrames.length, 0, "Zero assistant_busy(true) frames may be emitted after Stop");
    assert.deepEqual(asst.state().items, itemsAfterStop, "Late ACP stream events must not overwrite settled items");
  });

  test("P1 #4: clear() while busy (both answer() and askFromChannel()) leaves ZERO ghost '已停止当前回复。' bubbles", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-clear-while-busy-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev = makeDevice("host-clr", "MacBook");
    const frames: ServerFrame[] = [];
    let llmEntered = 0;
    const llmHolder: { release?: (mode: "resolve" | "reject") => void } = {};

    const llm: Llm = async (req): Promise<LlmResult> => {
      llmEntered += 1;
      req.onText?.("部分输出...");
      return await new Promise<LlmResult>((resolve, reject) => {
        llmHolder.release = (mode) => {
          if (mode === "resolve") resolve(textResult("晚到结果"));
          else reject(new Error("cancelled"));
        };
      });
    };

    const asst = new Assistant({
      store,
      workspace,
      llm,
      host: {
        devices: () => [hostDev],
        agents: () => [],
        toViewers: (f) => frames.push(structuredClone(f)),
        log: () => {},
        call: (async () => ({})) as AssistantHost["call"],
      },
    });
    t.after(() => asst.close());

    // Case A: foreground say() cleared while busy (unwinds via reject)
    asst.say("第一个问题");
    await waitUntil(() => llmEntered === 1);
    assert.equal(asst.state().busy, true);

    asst.clear();
    const resetIdxA = frames.map((f) => f.type).lastIndexOf("assistant_reset");
    assert.ok(resetIdxA >= 0);
    llmHolder.release?.("reject");
    await (asst as unknown as { chain: Promise<void> }).chain;
    await sleep(25);

    assert.equal(asst.state().busy, false);
    assert.equal(asst.state().items.length, 0, "clear() while answer() busy must leave 0 items (no ghost bubble)");
    assert.equal(store.listAssistantItems<AssistantItem>(50).length, 0, "SQLite must also have 0 ghost bubbles");
    const itemsAfterResetA = frames.slice(resetIdxA + 1).filter((f) => f.type === "assistant_item");
    assert.equal(itemsAfterResetA.length, 0, "Zero assistant_item frames may be emitted after assistant_reset");

    // Case B: askFromChannel() cleared while busy (unwinds via resolve)
    const chPromise = asst.askFromChannel({ channel: "飞书", text: "第二个频道问题" });
    await waitUntil(() => llmEntered === 2);
    asst.clear();
    const resetIdxB = frames.map((f) => f.type).lastIndexOf("assistant_reset");
    llmHolder.release?.("resolve");
    const chReply = await chPromise;
    await sleep(25);

    assert.equal(chReply, "", "Cleared askFromChannel turn must return empty string");
    assert.equal(asst.state().busy, false);
    assert.equal(asst.state().items.length, 0, "clear() while askFromChannel() busy must leave 0 items");
    assert.equal(store.listAssistantItems<AssistantItem>(50).length, 0);
    const itemsAfterResetB = frames.slice(resetIdxB + 1).filter((f) => f.type === "assistant_item");
    assert.equal(itemsAfterResetB.length, 0, "Zero ghost assistant_item frames after channel clear()");
  });

  test("P0 #3: H4 proactive wake covers ALL 7 paths (no premature deletion, scheduleStopped dedup, null fallback, calendar patrols, lookAtMany, sideWake, tickReminders, emit backstop & SQLite restart persistence)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-h4-all-paths-"));
    const dbPath = join(dir, "relay.db");
    const store1 = new Store(dbPath);
    const sealer = new Sealer(null);
    const workspace1 = store1.workspace(sealer);
    let asst1Closed = false;
    let store1Closed = false;
    t.after(() => {
      if (!asst1Closed) asst1.close();
      if (!store1Closed) store1.close();
      rmSync(dir, { recursive: true, force: true });
    });

    let nowMs = Date.parse("2026-12-20T09:00:00+08:00");
    let currentAgents: Agent[] = [];
    const terminalByKey = new Map<string, string>();
    const eventsByKey = new Map<string, ConvEvent[]>();
    let llmCalls = 0;
    let nextLlmBehavior: () => Promise<LlmResult> = async () => textResult("等恢复\n额度用完，等恢复。");
    const notices1: Notice[] = [];

    const makeHost = (): AssistantHost => ({
      devices: () => [makeDevice("mac-1", "MacBook")],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      call: (async (_dev: string, method: string, params: Record<string, unknown>) => {
        const key = String(params?.agent ?? "");
        if (method === "session.events") return { events: eventsByKey.get(key) ?? [] };
        if (method === "terminal.read") return { text: terminalByKey.get(key) ?? "" };
        return {};
      }) as AssistantHost["call"],
    });

    const asst1 = new Assistant({
      store: store1,
      workspace: workspace1,
      memoryMesh: store1.memoryMesh(sealer),
      host: makeHost(),
      llm: async () => {
        llmCalls += 1;
        return await nextLlmBehavior();
      },
      now: () => nowMs,
      blockedDelayMs: 10,
      doneDelayMs: 25,
      minTurnMs: 0,
      batchSize: 4,
      batchWindowMs: 5_000,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    asst1.onNotice((n) => notices1.push(n));

    // --- 3A. Premature deletion fixed: look() throwing or timing out preserves prior fingerprint ---
    const blkKey = "mac-1/hc:blk1";
    eventsByKey.set(blkKey, [
      { id: "be1", session: "claude:blk1", ts: nowMs - 10_000, kind: "tool_call", call_id: "c1", name: "Bash", input: { command: "pnpm deploy" } },
    ]);
    terminalByKey.set(blkKey, "Allow Bash: pnpm deploy [y/N] nonce-A");
    currentAgents = [makeAgent({ localId: "blk1", title: "部署任务", status: "blocked", sessionKey: "claude:blk1" })];
    asst1.onAgents("mac-1", currentAgents);
    nextLlmBehavior = async () => textResult("要你定\n部署任务等你确认 pnpm deploy。");
    const onBlocked1 = (asst1 as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked.bind(asst1);
    await onBlocked1(blkKey);
    assert.equal(notices1.length, 1);

    // Poll 2: terminal drifts (misses pre-LLM exact match) AND look() throws!
    terminalByKey.set(blkKey, "Allow Bash: pnpm deploy [y/N] nonce-B");
    nextLlmBehavior = async () => {
      throw new Error("transient upstream 502");
    };
    await onBlocked1(blkKey).catch(() => {});
    assert.equal(notices1.length, 1, "Failed look() must not emit fallback notice when prior fingerprint exists");

    // Poll 3: terminal reverts to nonce-A -> prior fingerprint MUST STILL be intact (0 extra LLM calls!)
    terminalByKey.set(blkKey, "Allow Bash: pnpm deploy [y/N] nonce-A");
    const callsBeforeRevert = llmCalls;
    nextLlmBehavior = async () => textResult("要你定\n不应被调用");
    await onBlocked1(blkKey);
    assert.equal(llmCalls, callsBeforeRevert, "Prior fingerprint must survive failed look() without premature deletion");
    assert.equal(notices1.length, 1);

    // --- 3B. scheduleStopped deduplicates a.key on rapid working<->done flickers ---
    const flickKey = "mac-1/hc:flick";
    eventsByKey.set(flickKey, [
      { id: "fe1", session: "claude:flick", ts: nowMs, kind: "assistant_message", text: "额度耗尽，暂停。" },
    ]);
    nextLlmBehavior = async () => textResult("等恢复\n额度耗尽，先等恢复。");
    const callsBeforeFlick = llmCalls;
    for (let i = 0; i < 4; i += 1) {
      currentAgents = [makeAgent({ localId: "flick", title: "抖动任务", status: "working", sessionKey: "claude:flick" })];
      asst1.onAgents("mac-1", currentAgents);
      currentAgents = [makeAgent({ localId: "flick", title: "抖动任务", status: "done", sessionKey: "claude:flick" })];
      asst1.onAgents("mac-1", currentAgents);
    }
    const stopsQueue = (asst1 as unknown as { stops: Array<{ key: string }> }).stops;
    assert.equal(
      stopsQueue.filter((s) => s.key === flickKey).length,
      1,
      "scheduleStopped must deduplicate queued Stop entries by agent key",
    );
    await sleep(60);
    assert.equal(llmCalls, callsBeforeFlick + 1, "Deduplicated flicker queue must invoke LLM once");
    assert.equal(notices1.length, 2);

    // --- 3C. finished === null fallback "停了" is gated across polls (+24h / +1y) ---
    const blindKey = "mac-1/hc:blind";
    eventsByKey.set(blindKey, []);
    terminalByKey.set(blindKey, "");
    const noticesBeforeBlind = notices1.length;
    for (const jumpMs of [0, 24 * 3_600_000, 365 * 86_400_000]) {
      nowMs += jumpMs;
      currentAgents = [makeAgent({ localId: "blind", title: "无材料任务", status: "working" })];
      asst1.onAgents("mac-1", currentAgents);
      currentAgents = [makeAgent({ localId: "blind", title: "无材料任务", status: "done" })];
      asst1.onAgents("mac-1", currentAgents);
      await sleep(50);
    }
    assert.equal(
      notices1.length,
      noticesBeforeBlind + 1,
      "finished===null fallback '停了' must emit once and suppress unchanged repeats even across +1y",
    );

    // --- 3D. runCalendarTaskTrigger periodic patrol delta-gating ---
    const calTask: WorkspaceTask = {
      id: "cal-patrol-1",
      title: "定时巡检额度状态",
      goal: "检查当前所有智能体是否还在等恢复",
      dateKey: "2026-12-20",
      scheduledTime: "09:15",
      triggerAt: Date.parse("2026-12-20T09:15:00+08:00"),
      triggerAssistant: true,
      recurrence: { kind: "daily", times: ["09:15", "09:30", "09:45"], tzOffsetMinutes: 480 },
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
    };
    workspace1.upsertTask(calTask);
    currentAgents = [makeAgent({ localId: "patrol-a", title: "巡检目标", status: "done", preview: "[09:15] Quota exhausted" })];
    asst1.onAgents("mac-1", currentAgents);

    const noticesBeforeCal = notices1.length;
    nowMs = Date.parse("2026-12-20T09:15:00+08:00");
    nextLlmBehavior = async () => textResult("09:15 巡检结果：巡检目标仍在等额度恢复，没有新进展。");
    await Promise.all(asst1.tickCalendarTasks());
    assert.equal(notices1.length, noticesBeforeCal + 1, "First periodic calendar patrol must emit");
    assert.equal(workspace1.getTask("cal-patrol-1")?.task.scheduledTime, "09:30", "Recurrence must advance to 09:30");

    // Second slot (09:30): same agent snapshot (only clock tick changed) + same normalized output -> SILENT, recurrence STILL advances!
    nowMs = Date.parse("2026-12-20T09:30:00+08:00");
    currentAgents = [makeAgent({ localId: "patrol-a", title: "巡检目标", status: "done", preview: "[09:30] Quota exhausted" })];
    asst1.onAgents("mac-1", currentAgents);
    nextLlmBehavior = async () => textResult("09:30 巡检结果：巡检目标仍在等额度恢复，没有新进展。");
    await Promise.all(asst1.tickCalendarTasks());
    assert.equal(notices1.length, noticesBeforeCal + 1, "Unchanged periodic calendar patrol MUST stay silent");
    assert.equal(workspace1.getTask("cal-patrol-1")?.task.scheduledTime, "09:45", "Recurrence must still advance after suppression");

    // Third slot (09:45): genuine state + output change -> EMITS immediately!
    nowMs = Date.parse("2026-12-20T09:45:00+08:00");
    currentAgents = [makeAgent({ localId: "patrol-a", title: "巡检目标", status: "working", preview: "Running tests" })];
    asst1.onAgents("mac-1", currentAgents);
    nextLlmBehavior = async () => textResult("09:45 巡检结果：额度已恢复，巡检目标已经开始跑测试。");
    await Promise.all(asst1.tickCalendarTasks());
    assert.equal(notices1.length, noticesBeforeCal + 2, "Genuine calendar patrol state change must emit immediately");

    // --- 3E. lookAtMany batch stop delta-gating + per-agent fingerprint propagation ---
    const batchAgents = [1, 2, 3, 4].map((i) => {
      const k = `mac-1/hc:b${i}`;
      eventsByKey.set(k, [{ id: `bev-${i}`, session: `claude:b${i}`, ts: nowMs, kind: "assistant_message", text: "额度耗尽" }]);
      return makeAgent({ localId: `b${i}`, title: `批任务${i}`, status: "done", sessionKey: `claude:b${i}` });
    });
    currentAgents = batchAgents;
    asst1.onAgents("mac-1", currentAgents);
    const lookAtMany1 = (asst1 as unknown as {
      lookAtMany: (g: Array<{ key: string; at: number; ranMs: number; desk: boolean }>) => Promise<void>;
    }).lookAtMany.bind(asst1);
    const group = batchAgents.map((a) => ({ key: a.key, at: nowMs, ranMs: 60_000, desk: false }));
    const noticesBeforeBatch = notices1.length;
    const llmBeforeBatch = llmCalls;
    nextLlmBehavior = async () => textResult("等恢复\n4 个任务同时撞上额度上限，等恢复。");
    await lookAtMany1(group);
    assert.equal(notices1.length, noticesBeforeBatch + 1, "Initial batch stop emits 1 notice");
    assert.equal(llmCalls, llmBeforeBatch + 1);

    // Repeat batch poll with unchanged state -> 0 LLM calls and 0 notices!
    await lookAtMany1(group);
    assert.equal(llmCalls, llmBeforeBatch + 1, "Unchanged repeat lookAtMany must skip LLM");
    assert.equal(notices1.length, noticesBeforeBatch + 1, "Unchanged repeat lookAtMany must emit 0 notices");

    // --- 3F. emitSideWakeNotice deduplication ---
    const noticesBeforeSide = notices1.length;
    asst1.emitSideWakeNotice({
      topic: "磁盘告警",
      reason: "[09:15] 可用空间不足 2GB",
      urgency: "high",
      body: "[09:15] 磁盘剩余不足 2GB，需要清理",
    });
    asst1.emitSideWakeNotice({
      topic: "磁盘告警",
      reason: "[09:30] 可用空间不足 2GB",
      urgency: "high",
      body: "[09:30] 磁盘剩余不足 2GB，需要清理",
    });
    await sleep(10);
    assert.equal(notices1.length, noticesBeforeSide + 1, "Duplicate side-wake notices must be deduplicated");

    // --- 3G. tickReminders race prevention ---
    const remId = "rem-once-1";
    const remDue = nowMs - 1_000;
    const rem = { id: remId, text: "提醒我看发布日志", dueAt: remDue, createdAt: remDue - 10_000 };
    store1.putReminder(remId, rem);
    (asst1 as unknown as { reminders: Array<typeof rem> }).reminders.push(rem);
    const noticesBeforeRem = notices1.length;
    const tickRem1 = (asst1 as unknown as { tickReminders: () => void }).tickReminders.bind(asst1);
    tickRem1();
    tickRem1();
    await sleep(10);
    assert.equal(notices1.length, noticesBeforeRem + 1, "Concurrent/repeat tickReminders must fire reminder exactly once");

    // --- 3H. Central emit() backstop ---
    const noticesBeforeEmit = notices1.length;
    const emit1 = (asst1 as unknown as { emit: (n: Omit<Notice, "id" | "ts">) => Promise<Notice> }).emit.bind(asst1);
    await emit1({ kind: "done", title: "巡检卡片", body: "[09:15] 一切正常", targetIdentity: "custom:scope-1" });
    await emit1({ kind: "done", title: "巡检卡片", body: "[09:45] 一切正常", targetIdentity: "custom:scope-1" });
    assert.equal(notices1.length, noticesBeforeEmit + 1, "Central emit() backstop must drop identical normalized notices");

    // --- 3I. Restart persistence in SQLite (survives relay restart!) ---
    // Simulate a crash where rem-once-1 remained in SQLite before restart
    store1.putReminder(remId, rem);
    asst1.close();
    asst1Closed = true;
    store1.close();
    store1Closed = true;

    const store2 = new Store(dbPath);
    const workspace2 = store2.workspace(sealer);
    const notices2: Notice[] = [];
    let llmCallsAfterRestart = 0;
    const asst2 = new Assistant({
      store: store2,
      workspace: workspace2,
      memoryMesh: store2.memoryMesh(sealer),
      host: makeHost(),
      llm: async () => {
        llmCallsAfterRestart += 1;
        return textResult("要你定\n重启后不应重复播报");
      },
      now: () => nowMs,
      blockedDelayMs: 10,
      doneDelayMs: 10,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst2.close();
      store2.close();
    });
    asst2.onNotice((n) => notices2.push(n));

    // Re-poll previously reported blocked agent, batch stop, side-wake, reminder, and emit() after restart!
    currentAgents = [
      makeAgent({ localId: "blk1", title: "部署任务", status: "blocked", sessionKey: "claude:blk1" }),
      ...batchAgents,
    ];
    asst2.onAgents("mac-1", currentAgents);
    await (asst2 as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked(blkKey);
    await (asst2 as unknown as {
      lookAtMany: (g: Array<{ key: string; at: number; ranMs: number; desk: boolean }>) => Promise<void>;
    }).lookAtMany(group);
    asst2.emitSideWakeNotice({
      topic: "磁盘告警",
      reason: "[10:00] 可用空间不足 2GB",
      urgency: "high",
      body: "[10:00] 磁盘剩余不足 2GB，需要清理",
    });
    (asst2 as unknown as { tickReminders: () => void }).tickReminders();
    await (asst2 as unknown as { emit: (n: Omit<Notice, "id" | "ts">) => Promise<Notice> }).emit({
      kind: "done",
      title: "巡检卡片",
      body: "[10:15] 一切正常",
      targetIdentity: "custom:scope-1",
    });
    await sleep(20);

    assert.equal(llmCallsAfterRestart, 0, "Persisted fingerprints across restart must skip LLM for unchanged states");
    assert.equal(notices2.length, 0, "Restart must emit 0 duplicate proactive notices across all paths");
  });

  test("P1 #8: acpLlmBridge (toolChoice=none, balanced-brace scanner, stringified args, empty ok text), websearch UA & conditional base.md webfetch", async () => {
    const allowed = new Set(["browser_act", "send_to_agent"]);

    // 1. Balanced-brace scanner survives trailing prose containing `}` and string-escaped braces/quotes
    const withTrailingBrace =
      '我先看下页面。\n{"tool_calls":[{"name":"browser_act","input":{"op":"snapshot","selector":"div.card"}}]}\n说明：结果不要写成 {raw} 格式。';
    const p1 = parseAcpStructuredToolCalls(withTrailingBrace, allowed, "scan");
    assert.equal(p1.calls.length, 1);
    assert.equal(p1.calls[0]!.name, "browser_act");
    assert.deepEqual(p1.calls[0]!.input, { op: "snapshot", selector: "div.card" });
    assert.match(p1.cleanText, /我先看下页面/);
    assert.match(p1.cleanText, /\{raw\}/);

    // 2. Stringified JSON `arguments` + escaped quotes & closing braces inside string values
    const withStringArgs =
      '{"tool_calls":[{"name":"send_to_agent","arguments":"{\\"text\\":\\"fix \\\\\\"x\\\\\\" } bug\\"}"}]} tail } prose';
    const p2 = parseAcpStructuredToolCalls(withStringArgs, allowed, "strarg");
    assert.equal(p2.calls.length, 1);
    assert.equal(p2.calls[0]!.name, "send_to_agent");
    assert.deepEqual(p2.calls[0]!.input, { text: 'fix "x" } bug' });

    // 3. toolChoice === "none" must NOT inject Relay JSON tool protocol into system prompt
    const hostDev = makeDevice("host-tc", "MacBook");
    const sampleTools: ToolDef[] = [
      { name: "browser_act", description: "操控浏览器", input_schema: { type: "object", properties: { op: { type: "string" } } } },
    ];
    let seenSystemForNone = "";
    const bridge = createAcpBackedLlm({
      sessionKey: "s-none",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "claude", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      callAcpPrompt: async (_devId, params) => {
        seenSystemForNone = params.system ?? "";
        return { ok: true, text: "", usedHarness: "claude", steps: ["执行命令 · git status"] };
      },
    });

    // 4. Empty text with ok=true after completed tool steps must return graceful end_turn (NOT throw!)
    const res = await bridge({
      system: "基础系统提示",
      messages: [{ role: "user", content: "汇总一下" }],
      tools: sampleTools,
      toolChoice: "none",
    });
    assert.equal(seenSystemForNone, "基础系统提示", "toolChoice=none must NOT inject Relay Tool Bridge protocol");
    assert.doesNotMatch(seenSystemForNone, /Relay Tool Bridge|tool_calls/);
    assert.equal(res.stopReason, "end_turn");
    assert.equal(res.content[0]?.type, "text");
    assert.match(
      res.content[0]?.type === "text" ? res.content[0].text : "",
      /已完成操作.*git status/,
      "Empty ok response after tool steps must synthesize calm completion text instead of crashing",
    );

    // 5. websearch.ts uses realistic standard browser User-Agent (not bare HerdrPocketAssistant/1.0)
    assert.match(WEB_SEARCH_USER_AGENT, /^Mozilla\/5\.0 .*Chrome\/\d+.*Safari\//);
    assert.doesNotMatch(WEB_SEARCH_USER_AGENT, /HerdrPocketAssistant/);
    const seenUAs: string[] = [];
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenUAs.push(headers.get("user-agent") ?? "");
      return new Response(
        '<html><body><a class="result__a" href="https://docs.example.org/guide">Guide</a><span class="result__snippet">Snippet</span></body></html>',
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }) as typeof fetch;
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    await runWebSearch("herdr guide", {
      config: { order: ["duckduckgo"], fetchMode: "direct", keys: {} },
      fetchImpl: mockFetch,
      lookup: publicLookup,
    });
    await fetchWebpageSmart("https://docs.example.org/guide", {
      config: { order: ["duckduckgo"], fetchMode: "direct", keys: {} },
      fetchImpl: mockFetch,
      lookup: publicLookup,
    });
    assert.equal(seenUAs.length, 2);
    for (const ua of seenUAs) {
      assert.equal(ua, WEB_SEARCH_USER_AGENT);
    }

    // 6. base.md conditions web_search / fetch_webpage on tool availability
    const baseMd = readFileSync(new URL("../src/assistant/prompts/base.md", import.meta.url), "utf8");
    assert.match(baseMd, /若当前可用工具中已提供 `web_search` \/ `fetch_webpage`/);
    assert.match(baseMd, /未提供联网检索工具时不要凭空调用/);
  });
});
