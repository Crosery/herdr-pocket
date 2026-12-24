/**
 * Permanent P0 Regression & Adversarial Suite (`TICK-B14-AGENTIC-FOLLOWTHROUGH`):
 * Reproduces and permanently locks all 5 root causes of the delegated follow-through incident:
 *   1. Isolated two-pool WakeBudgetGate so 30/h ambient background storms never starve user-delegated follow-through.
 *   2. `until: "finished"` reminders and persisted `DelegatedCommitment` survive transient `blocked`/quota pauses.
 *   3. Deterministic repeated-notice-body suppression eliminates 4-second 3x identical quota-pause bursts across kinds.
 *   4. Woken multi-source read-only research (`WAKE_TOOLS`: 13 pure-underscore read-only tools, 0 write tools) works in
 *      both `onStopped` and delegated `onBlocked` turns (`list_files` + `read_file` + `search_sessions` + `quotas`).
 *   5. SQLite persistence across restarts, zero forged `role: "user"` bubbles, idempotent `routine:followthrough`
 *      TurnMailbox handoff, explicit `wakesPerHour: 0` contract preservation, and concurrent burst resilience.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, ConvEvent, Device, Notice } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import {
  BACKGROUND_WAKES_PER_HOUR_DEFAULT,
  DelegatedFollowThroughStore,
  FOLLOW_THROUGH_MAILBOX_CHANNEL,
  MAX_DELEGATED_COMMITMENTS,
  MAX_NOTICE_BODY_DEDUP_ENTRIES,
  USER_DELEGATED_WAKES_PER_HOUR,
  WAKE_TOOL_ROUNDS,
  WAKE_WINDOW_DAY_MS,
  WAKE_WINDOW_HOUR_MS,
  WakeBudgetGate,
  enqueueDelegatedFollowUp,
  shouldSuppressRepeatedNoticeBody,
} from "../src/assistant/followThrough.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { READ_ONLY_TOOLS, WAKE_TOOLS } from "../src/assistant/toolRegistry.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const textResult = (t: string): LlmResult => ({
  model: "test",
  stopReason: "end_turn",
  content: [{ type: "text", text: t }],
});

const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const TARGET_TITLE = "封母盘原因分析";
const TARGET_KEY = "mac-1/hc:master-seal";
const REPORT_PATH = "docs/reports/master-seal-root-cause.html";
const QUOTA_NOTE = "Google AI Ultra 额度已耗尽 · 重置：08:35";

function makeDevice(id = "mac-1", name = "WorkMac"): Device {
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
    harness: overrides.harness ?? "antigravity",
    title: overrides.title ?? "后台任务",
    status: overrides.status ?? "idle",
    isShell: false,
    updatedAt: overrides.updatedAt ?? 1,
    sessionKey: overrides.sessionKey,
    statusSince: overrides.statusSince,
    cwd: overrides.cwd ?? "/workspace/demo",
    errored: overrides.errored,
    statusNote: overrides.statusNote,
    preview: overrides.preview,
  };
}

function isWokenRequest(req: LlmRequest): boolean {
  return String(req.system).includes("# 现在：你被叫醒了");
}

function toolResultStrings(req: LlmRequest): string[] {
  const last = req.messages[req.messages.length - 1];
  if (!last || !Array.isArray(last.content)) return [];
  return last.content
    .filter((b): b is { type: "tool_result"; tool_use_id: string; content: string } => b.type === "tool_result")
    .map((b) => b.content);
}

describe("P0 TICK-B14-AGENTIC-FOLLOWTHROUGH: isolated wake pools, persistent commitments, dedup & multi-source research", () => {
  test("1. 30/h background wake storm never starves user-delegated follow-through (no fixed-sentence degradation)", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-24T08:00:00+08:00");
    let currentAgents: Agent[] = [];
    const eventsByKey = new Map<string, ConvEvent[]>();
    const notices: Notice[] = [];
    let bgWakeLlmCalls = 0;
    let delegatedWakeLlmCalls = 0;
    const seenWakePrompts: string[] = [];

    const host: AssistantHost = {
      devices: () => [makeDevice()],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      call: (async (_dev: string, method: string, params: Record<string, unknown>) => {
        if (method === "session.events") {
          return { events: eventsByKey.get(String(params.agent ?? "")) ?? [] };
        }
        if (method === "terminal.read") return { text: "任务状态正常" };
        if (method === "terminal.send") return { ok: true, position: 0 };
        return {};
      }) as AssistantHost["call"],
    };

    let chatRound = 0;
    const llm: Llm = async (req) => {
      if (isWokenRequest(req)) {
        const prompt = String(req.messages[0]?.content ?? "");
        seenWakePrompts.push(prompt);
        if (prompt.includes(TARGET_TITLE)) {
          delegatedWakeLlmCalls += 1;
          return textResult(
            `成了\n封母盘原因分析已经跑完，HTML 报告生成在 ${REPORT_PATH}，根因已定位。`,
          );
        }
        bgWakeLlmCalls += 1;
        return textResult("成了\n后台例行任务跑完了。");
      }
      chatRound += 1;
      const results = toolResultStrings(req);
      if (chatRound === 1 || results[0]?.includes("还没发")) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: `send-${chatRound}`,
              name: "send_to_agent",
              input: {
                agent: TARGET_TITLE,
                text: "分析完把 HTML 报告发给我",
                said: "转达给封母盘原因分析，查完把 HTML 报告发给我",
                watch: true,
              },
            },
          ],
        };
      }
      return textResult("转达过去了，我盯着它，出来后第一时间告诉你。");
    };

    const asst = new Assistant({
      store,
      host,
      llm,
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      minTurnMs: 0,
      batchSize: 99,
      wakesPerHour: BACKGROUND_WAKES_PER_HOUR_DEFAULT,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    // Seed target agent in initial snapshot
    const targetBase = makeAgent({
      localId: "master-seal",
      title: TARGET_TITLE,
      status: "idle",
      sessionKey: "agy:master-seal",
    });
    currentAgents = [targetBase];
    asst.onAgents("mac-1", currentAgents);

    // Exhaust the 30/h background wake pool with 35 unrelated background agents
    const bgStormCount = BACKGROUND_WAKES_PER_HOUR_DEFAULT + 5;
    for (let i = 1; i <= bgStormCount; i += 1) {
      const localId = `bg-${i}`;
      const key = `mac-1/hc:${localId}`;
      eventsByKey.set(key, [
        { id: `bg-u-${i}`, session: `agy:${localId}`, ts: nowMs - 2000, kind: "user_message", text: `后台任务 ${i}` },
        { id: `bg-a-${i}`, session: `agy:${localId}`, ts: nowMs - 1000, kind: "assistant_message", text: `任务 ${i} 跑完了` },
      ]);
      const bgWorking = makeAgent({ localId, title: `后台噪声${i}`, status: "working", sessionKey: `agy:${localId}`, statusSince: nowMs - 60_000 });
      const bgDone = makeAgent({ localId, title: `后台噪声${i}`, status: "done", sessionKey: `agy:${localId}`, statusSince: nowMs });
      currentAgents = [targetBase, bgWorking];
      asst.onAgents("mac-1", currentAgents);
      nowMs += 1_000;
      currentAgents = [targetBase, bgDone];
      asst.onAgents("mac-1", currentAgents);
      await sleep(20);
    }

    assert.equal(bgWakeLlmCalls, BACKGROUND_WAKES_PER_HOUR_DEFAULT, "background pool must cap ambient wakes at 30/h");
    const fixedBgFallbacks = notices.filter((n) => n.body.endsWith("停了。"));
    assert.equal(fixedBgFallbacks.length, 5, "overflowing background agents beyond 30/h must degrade to fixed sentence");

    // User delegates to target agent AFTER background pool is 100% exhausted
    eventsByKey.set(TARGET_KEY, [
      { id: "ms-0", session: "agy:master-seal", ts: nowMs, kind: "assistant_message", text: "准备分析封母盘日志。" },
    ]);
    asst.say("转达给封母盘原因分析，查完把 HTML 报告发给我", { id: "v1", name: "手机" });
    await (asst as unknown as { chain: Promise<void> }).chain;
    assert.equal(asst.state().reminders.length, 1);

    // Target agent runs and finishes while background pool is still completely full
    nowMs += 5_000;
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "working", sessionKey: "agy:master-seal", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);

    nowMs += 10_000;
    eventsByKey.set(TARGET_KEY, [
      { id: "ms-0", session: "agy:master-seal", ts: nowMs - 15_000, kind: "assistant_message", text: "准备分析封母盘日志。" },
      { id: "ms-1", session: "agy:master-seal", ts: nowMs - 10_000, kind: "user_message", text: "分析完把 HTML 报告发给我" },
      { id: "ms-2", session: "agy:master-seal", ts: nowMs, kind: "assistant_message", text: `根因分析完成，已输出 ${REPORT_PATH}` },
    ]);
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "done", sessionKey: "agy:master-seal", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(40);

    assert.equal(delegatedWakeLlmCalls, 1, "user-delegated follow-through MUST wake LLM via isolated user_delegated pool");
    const delivered = notices.find((n) => n.agent === TARGET_KEY);
    assert.ok(delivered, "delegated completion notice must be emitted");
    assert.equal(delivered!.verdict, "ok");
    assert.notEqual(delivered!.body, `${TARGET_TITLE}停了。`, "must NEVER degrade user-delegated follow-through to fixed sentence");
    assert.match(`${delivered!.body}\n${delivered!.details ?? ""}`, /master-seal-root-cause\.html/);

    // Direct WakeBudgetGate boundary check (hour/day rollovers & explicit 0)
    let gateNow = 1_765_000_000_000;
    const gate = new WakeBudgetGate({ now: () => gateNow });
    for (let i = 0; i < BACKGROUND_WAKES_PER_HOUR_DEFAULT; i += 1) assert.equal(gate.tryConsume("background"), true);
    assert.equal(gate.tryConsume("background"), false);
    for (let i = 0; i < USER_DELEGATED_WAKES_PER_HOUR; i += 1) assert.equal(gate.tryConsume("user_delegated"), true);
    assert.equal(gate.tryConsume("user_delegated"), false);
    gateNow += WAKE_WINDOW_HOUR_MS + 1;
    assert.equal(gate.tryConsume("background"), true);
    assert.equal(gate.tryConsume("user_delegated"), true);
    gateNow += WAKE_WINDOW_DAY_MS + 1;
    assert.equal(gate.snapshot().backgroundDay, 0);
    const zeroGate = new WakeBudgetGate({ backgroundPerHour: 0 });
    assert.equal(zeroGate.tryConsume("background"), false);
    assert.equal(zeroGate.tryConsume("user_delegated"), false);
  });

  test("2. until='finished' reminder & DelegatedCommitment survive transient blocked/quota pause and complete on final done", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-24T08:27:00+08:00");
    let currentAgents: Agent[] = [];
    let events: ConvEvent[] = [
      { id: "e0", session: "agy:ms", ts: nowMs, kind: "assistant_message", text: "准备中。" },
    ];
    let terminalText = "";
    const notices: Notice[] = [];
    const wakePrompts: string[] = [];
    let wakePhase: "blocked" | "done" = "blocked";

    const host: AssistantHost = {
      devices: () => [makeDevice()],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      call: (async (_dev: string, method: string) => {
        if (method === "session.events") return { events };
        if (method === "terminal.read") return { text: terminalText };
        if (method === "terminal.send") return { ok: true, position: 0 };
        return {};
      }) as AssistantHost["call"],
    };

    let chatRound = 0;
    const llm: Llm = async (req) => {
      if (isWokenRequest(req)) {
        wakePrompts.push(String(req.messages[0]?.content ?? ""));
        if (wakePhase === "blocked") {
          return textResult(`等恢复\n封母盘原因分析触发额度上限，已暂停，恢复后会继续。`);
        }
        return textResult(`成了\n封母盘原因分析已经完成，HTML 报告输出在 ${REPORT_PATH}。`);
      }
      chatRound += 1;
      const results = toolResultStrings(req);
      if (chatRound === 1 || results[0]?.includes("还没发")) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: `c-${chatRound}`,
              name: "send_to_agent",
              input: {
                agent: TARGET_TITLE,
                text: "分析完发 HTML 报告",
                said: "让封母盘原因分析查完发 HTML 报告给我",
                watch: true,
              },
            },
          ],
        };
      }
      return textResult("已转达并盯上了。");
    };

    const asst = new Assistant({
      store,
      host,
      llm,
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    const base = makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "idle", sessionKey: "agy:ms" });
    currentAgents = [base];
    asst.onAgents("mac-1", currentAgents);

    // Delegate with watch: true (creates until: "finished" reminder + DelegatedCommitment)
    asst.say("让封母盘原因分析查完发 HTML 报告给我", { id: "v1", name: "手机" });
    await (asst as unknown as { chain: Promise<void> }).chain;

    assert.equal(asst.state().reminders.length, 1);
    assert.equal(asst.state().reminders[0]!.until, "finished");
    const ftStore = (asst as unknown as { followThrough: DelegatedFollowThroughStore }).followThrough;
    assert.equal(ftStore.activeForAgent(TARGET_KEY).length, 1);
    assert.equal(ftStore.activeForAgent(TARGET_KEY)[0]!.status, "watching");

    // 08:30:22 Transient quota block
    nowMs += 3 * 60_000;
    currentAgents = [{ ...base, status: "working", statusSince: nowMs - 10_000 }];
    asst.onAgents("mac-1", currentAgents);

    nowMs += 20_000;
    terminalText = "HTTP 429 Google AI Ultra quota exhausted, resets at 08:35";
    events = [
      ...events,
      { id: "e1", session: "agy:ms", ts: nowMs - 15_000, kind: "user_message", text: "分析完发 HTML 报告" },
    ];
    currentAgents = [{ ...base, status: "blocked", errored: true, statusNote: QUOTA_NOTE, statusSince: nowMs }];
    asst.onAgents("mac-1", currentAgents);
    await sleep(40);

    // Crucial assertions: pause notice emitted, BOTH until="finished" reminder and commitment SURVIVED!
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.kind, "reminder");
    assert.equal(asst.state().reminders.length, 1, "until='finished' reminder MUST NOT be deleted on transient blocked/quota pause");
    assert.equal(asst.state().reminders[0]!.until, "finished");
    const pausedCommitments = ftStore.activeForAgent(TARGET_KEY);
    assert.equal(pausedCommitments.length, 1, "DelegatedCommitment MUST survive transient blocked pause");
    assert.equal(pausedCommitments[0]!.status, "paused_blocked");
    assert.equal(pausedCommitments[0]!.pauseCount, 1);

    // 08:36:43 Quota recovers -> working -> done with final HTML report
    wakePhase = "done";
    nowMs += 6 * 60_000;
    currentAgents = [{ ...base, status: "working", errored: false, statusNote: undefined, statusSince: nowMs }];
    asst.onAgents("mac-1", currentAgents);

    nowMs += 20_000;
    events = [
      ...events,
      { id: "e2", session: "agy:ms", ts: nowMs, kind: "assistant_message", text: `根因分析完毕，已生成 ${REPORT_PATH}` },
    ];
    currentAgents = [{ ...base, status: "done", errored: false, statusNote: undefined, statusSince: nowMs }];
    asst.onAgents("mac-1", currentAgents);
    await sleep(40);

    assert.equal(notices.length, 2, "must wake again and deliver final HTML report after quota recovery");
    assert.equal(notices[1]!.kind, "reminder");
    assert.equal(notices[1]!.verdict, "ok");
    assert.match(`${notices[1]!.body}\n${notices[1]!.details ?? ""}`, /master-seal-root-cause\.html/);
    assert.match(wakePrompts.at(-1)!, /此前已因阻塞或额度暂停过 1 次/, "final wake must include pause history context");
    assert.equal(asst.state().reminders.length, 0, "until='finished' reminder must be cleared once genuinely finished");
    assert.equal(ftStore.activeForAgent(TARGET_KEY).length, 0, "DelegatedCommitment must settle to completed after final delivery");
    assert.equal(ftStore.listAll().find((c) => c.agentKey === TARGET_KEY)?.status, "completed");
  });

  test("3. 4-second 3x identical quota-pause burst (reminder/failed + blocked/failed x2) strictly emits only 1 notice", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-24T08:30:22+08:00");
    let currentAgents: Agent[] = [];
    let events: ConvEvent[] = [
      { id: "ev-pause-1", session: "agy:burst", ts: nowMs - 1000, kind: "assistant_message", text: "等待额度恢复" },
    ];
    const notices: Notice[] = [];

    const host: AssistantHost = {
      devices: () => [makeDevice()],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      call: (async (_dev: string, method: string) => {
        if (method === "session.events") return { events };
        if (method === "terminal.read") return { text: "" };
        if (method === "terminal.send") return { ok: true, position: 0 };
        return {};
      }) as AssistantHost["call"],
    };

    let chatRound = 0;
    const llm: Llm = async (req) => {
      if (isWokenRequest(req)) {
        // Simulate wake LLM failure so onBlocked falls back to deterministic statusNote pause sentence
        throw new Error("upstream 503");
      }
      chatRound += 1;
      const results = toolResultStrings(req);
      if (chatRound === 1 || results[0]?.includes("还没发")) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: `b-${chatRound}`,
              name: "send_to_agent",
              input: { agent: TARGET_TITLE, text: "出 HTML 报告", watch: true },
            },
          ],
        };
      }
      return textResult("盯上了。");
    };

    const asst = new Assistant({
      store,
      host,
      llm,
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      noticeGapMs: 0,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    const pausedAgent = makeAgent({
      localId: "master-seal",
      title: TARGET_TITLE,
      status: "blocked",
      errored: true,
      statusNote: QUOTA_NOTE,
      sessionKey: "agy:burst",
    });
    currentAgents = [{ ...pausedAgent, status: "idle", errored: false, statusNote: undefined }];
    asst.onAgents("mac-1", currentAgents);

    asst.say("让封母盘原因分析出 HTML 报告", { id: "v1", name: "手机" });
    await (asst as unknown as { chain: Promise<void> }).chain;

    // 08:30:22, 08:30:24, 08:30:26: 1st via onBlocked (reminder/failed) + 2 rapid blocked/failed bursts with bypassBackstop: true
    currentAgents = [pausedAgent];
    const onBlockedFn = (asst as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked.bind(asst);
    const emitFn = (asst as unknown as {
      emit: (
        n: Omit<Notice, "id" | "ts">,
        dedupOpts?: { scopeKey?: string; stateFingerprint?: string; bypassBackstop?: boolean; lastEventId?: string },
      ) => Promise<Notice>;
    }).emit.bind(asst);

    await onBlockedFn(TARGET_KEY);
    nowMs += 2_000;
    await emitFn(
      {
        kind: "blocked",
        targetIdentity: TARGET_KEY,
        title: `${TARGET_TITLE} · 出错了`,
        body: `${TARGET_TITLE}已暂停：${QUOTA_NOTE}`,
        verdict: "failed",
        agent: TARGET_KEY,
      },
      { scopeKey: `agent:${TARGET_KEY}`, bypassBackstop: true, lastEventId: "ev-pause-1" },
    );
    nowMs += 2_000;
    await emitFn(
      {
        kind: "blocked",
        targetIdentity: TARGET_KEY,
        title: `${TARGET_TITLE} · 出错了`,
        body: `${TARGET_TITLE}已暂停：${QUOTA_NOTE}`,
        verdict: "failed",
        agent: TARGET_KEY,
      },
      { scopeKey: `agent:${TARGET_KEY}`, bypassBackstop: true, lastEventId: "ev-pause-1" },
    );

    assert.equal(notices.length, 1, "4-second 3x identical quota-pause burst MUST emit strictly 1 notice");

    // Positive control: advancing lastEventId immediately allows a fresh notice
    events = [...events, { id: "ev-pause-2", session: "agy:burst", ts: nowMs + 5_000, kind: "assistant_message", text: "已恢复继续" }];
    await emitFn(
      {
        kind: "blocked",
        targetIdentity: TARGET_KEY,
        title: `${TARGET_TITLE} · 出错了`,
        body: `${TARGET_TITLE}已暂停：${QUOTA_NOTE}`,
        verdict: "failed",
        agent: TARGET_KEY,
      },
      { scopeKey: `agent:${TARGET_KEY}`, bypassBackstop: true, lastEventId: "ev-pause-2" },
    );
    assert.equal(notices.length, 2, "advancing lastEventId must immediately allow a new notice");

    // Direct unit check on shouldSuppressRepeatedNoticeBody
    const first = shouldSuppressRepeatedNoticeBody(undefined, {
      scopeKey: "agent:k",
      interactionToken: "tok1",
      lastEventId: "ev1",
      body: "已暂停：Google AI Ultra 额度已耗尽",
    });
    assert.equal(first.suppress, false);
    const dup = shouldSuppressRepeatedNoticeBody(
      {
        scopeKey: "agent:k",
        interactionToken: "tok1",
        lastEventId: "ev1",
        normalizedBodyHash: first.normalizedBodyHash,
        noticeId: "n1",
        updatedAt: nowMs,
      },
      {
        scopeKey: "agent:k",
        interactionToken: "tok1",
        lastEventId: "ev1",
        body: "已暂停：Google AI Ultra 额度已耗尽",
      },
    );
    assert.equal(dup.suppress, true);
    const afterInteraction = shouldSuppressRepeatedNoticeBody(
      {
        scopeKey: "agent:k",
        interactionToken: "tok1",
        lastEventId: "ev1",
        normalizedBodyHash: first.normalizedBodyHash,
        noticeId: "n1",
        updatedAt: nowMs,
      },
      {
        scopeKey: "agent:k",
        interactionToken: "tok2",
        lastEventId: "ev1",
        body: "已暂停：Google AI Ultra 额度已耗尽",
      },
    );
    assert.equal(afterInteraction.suppress, false);
  });

  test("4. Woken multi-source autonomous research executes list_files + read_file + search_sessions + quotas and enforces read-only WAKE_TOOLS invariants", async (t) => {
    // 4A. Structural security & naming invariants on WAKE_TOOLS
    const expectedWakeTools = [
      "read_agent",
      "list_agents",
      "list_devices",
      "list_files",
      "read_file",
      "search_sessions",
      "read_session",
      "read_logs",
      "recall_memories",
      "quotas",
      "alerts",
      "list_calendar_tasks",
      "list_reminders",
    ];
    for (const name of expectedWakeTools) {
      assert.ok(WAKE_TOOLS.has(name), `WAKE_TOOLS must include ${name}`);
    }
    assert.equal(WAKE_TOOLS.size, expectedWakeTools.length);
    for (const name of WAKE_TOOLS) {
      assert.match(name, TOOL_NAME_RE, `WAKE_TOOLS entry ${name} must match strict tool-name pattern`);
      assert.ok(READ_ONLY_TOOLS.has(name), `WAKE_TOOLS entry ${name} must belong to READ_ONLY_TOOLS`);
    }
    const forbiddenWriteTools = [
      "send_to_agent",
      "press_keys",
      "create_agent",
      "create_space",
      "close_agent",
      "interrupt_agent",
      "herdr_do",
      "set_agent_model",
      "resume_session",
      "confirm_action",
      "cancel_action",
      "set_reminder",
      "cancel_reminder",
      "create_calendar_task",
      "update_calendar_task",
      "delete_calendar_task",
      "remember_about_user",
      "update_memory",
      "forget_about_user",
      "computer_act",
      "browser_act",
      "set_ask_first",
    ];
    for (const bad of forbiddenWriteTools) {
      assert.equal(WAKE_TOOLS.has(bad), false, `write tool ${bad} must NEVER enter WAKE_TOOLS`);
    }
    assert.equal(WAKE_TOOL_ROUNDS, 6);

    // 4B. End-to-end woken multi-source research (onBlocked with tools enabled + onStopped multi-tool loop)
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-24T08:36:00+08:00");
    let currentAgents: Agent[] = [];
    let events: ConvEvent[] = [
      { id: "r0", session: "agy:research", ts: nowMs - 10_000, kind: "assistant_message", text: "准备分析" },
    ];
    const notices: Notice[] = [];
    const calledRpcMethods: string[] = [];
    const seenBlockedWakeToolNames: string[][] = [];
    const seenStoppedWakeToolNames: string[][] = [];

    const host: AssistantHost = {
      devices: () => [makeDevice()],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      call: (async (_dev: string, method: string, params: Record<string, unknown>) => {
        calledRpcMethods.push(method);
        if (method === "session.events") return { events };
        if (method === "terminal.read") return { text: "quota paused while writing summary" };
        if (method === "terminal.send") return { ok: true, position: 0 };
        if (method === "files.list") {
          return {
            root: "/workspace/demo",
            path: "docs/reports",
            entries: [{ kind: "file", path: REPORT_PATH, size: 4096 }],
            truncated: false,
          };
        }
        if (method === "files.read") {
          assert.equal(params.path, REPORT_PATH);
          return {
            path: REPORT_PATH,
            size: 128,
            offset: 0,
            bytes: 128,
            truncated: false,
            binary: false,
            text: "<h1>封母盘原因分析</h1><p>根因：签名时间戳与缓存镜像校验顺序错位。</p>",
          };
        }
        if (method === "sessions.search") {
          return {
            total: 1,
            results: [
              {
                session: "agy:prev-seal",
                harness: "antigravity",
                title: "上次封母盘排查",
                cwd: "/workspace/demo",
                updatedAt: nowMs - 3600_000,
                hits: [{ event: "h1", kind: "assistant_message", snippet: "上次也出现过签名校验顺序问题" }],
              },
            ],
          };
        }
        if (method === "host.quotas") {
          return {
            fetchedAt: nowMs,
            accounts: [
              {
                provider: "google",
                label: "Google AI Ultra",
                remainingPct: 85,
                resetAt: "08:35",
              },
            ],
          };
        }
        return {};
      }) as AssistantHost["call"],
    };

    let chatRound = 0;
    let wakeStoppedRound = 0;
    let mode: "blocked" | "stopped" = "blocked";
    const llm: Llm = async (req) => {
      if (isWokenRequest(req)) {
        const toolNames = req.tools.map((tool) => tool.name);
        if (mode === "blocked") {
          seenBlockedWakeToolNames.push(toolNames);
          return textResult("等恢复\n暂时受限等待恢复，但已核查工作区尚未生成最终报告。");
        }
        seenStoppedWakeToolNames.push(toolNames);
        wakeStoppedRound += 1;
        if (wakeStoppedRound === 1) {
          return {
            model: "test",
            stopReason: "tool_use",
            content: [
              { type: "tool_use", id: "wt1", name: "list_files", input: { agent: TARGET_TITLE, path: "docs/reports" } },
              { type: "tool_use", id: "wt2", name: "quotas", input: {} },
            ],
          };
        }
        if (wakeStoppedRound === 2) {
          return {
            model: "test",
            stopReason: "tool_use",
            content: [
              { type: "tool_use", id: "wt3", name: "read_file", input: { agent: TARGET_TITLE, path: REPORT_PATH } },
              { type: "tool_use", id: "wt4", name: "search_sessions", input: { query: "封母盘" } },
            ],
          };
        }
        return textResult(
          `成了\n已核对 ${REPORT_PATH}，根因是签名时间戳与缓存镜像校验顺序错位，与历史排查一致。`,
        );
      }
      chatRound += 1;
      const results = toolResultStrings(req);
      if (chatRound === 1 || results[0]?.includes("还没发")) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: `rs-${chatRound}`,
              name: "send_to_agent",
              input: { agent: TARGET_TITLE, text: "把封母盘原因分析报告写完", watch: true },
            },
          ],
        };
      }
      return textResult("已交代并盯紧。");
    };

    const asst = new Assistant({
      store,
      host,
      llm,
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    const base = makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "idle", sessionKey: "agy:research" });
    currentAgents = [base];
    asst.onAgents("mac-1", currentAgents);

    asst.say("把封母盘原因分析报告写完发我", { id: "v1", name: "手机" });
    await (asst as unknown as { chain: Promise<void> }).chain;

    // Delegated onBlocked MUST expose WAKE_TOOLS (no longer tools = false blindfolded!)
    currentAgents = [{ ...base, status: "working", statusSince: nowMs }];
    asst.onAgents("mac-1", currentAgents);
    nowMs += 2_000;
    currentAgents = [{ ...base, status: "blocked", errored: true, statusNote: QUOTA_NOTE, statusSince: nowMs }];
    asst.onAgents("mac-1", currentAgents);
    await sleep(40);
    assert.equal(seenBlockedWakeToolNames.length, 1);
    assert.ok(seenBlockedWakeToolNames[0]!.includes("list_files"), "delegated onBlocked must expose list_files");
    assert.ok(seenBlockedWakeToolNames[0]!.includes("read_file"), "delegated onBlocked must expose read_file");
    assert.ok(seenBlockedWakeToolNames[0]!.includes("quotas"), "delegated onBlocked must expose quotas");

    // Delegated onStopped autonomously calls list_files + quotas + read_file + search_sessions
    mode = "stopped";
    nowMs += 10_000;
    currentAgents = [{ ...base, status: "working", errored: false, statusNote: undefined, statusSince: nowMs }];
    asst.onAgents("mac-1", currentAgents);
    nowMs += 15_000;
    events = [
      ...events,
      { id: "r1", session: "agy:research", ts: nowMs - 10_000, kind: "user_message", text: "把封母盘原因分析报告写完" },
      { id: "r2", session: "agy:research", ts: nowMs, kind: "assistant_message", text: "写好了，报告已放工作区。" },
    ];
    currentAgents = [{ ...base, status: "done", errored: false, statusNote: undefined, statusSince: nowMs }];
    asst.onAgents("mac-1", currentAgents);
    await sleep(60);

    assert.equal(wakeStoppedRound, 3, "woken LLM must complete multi-round read-only investigation");
    assert.ok(seenStoppedWakeToolNames[0]!.includes("list_files"));
    assert.ok(seenStoppedWakeToolNames[0]!.includes("read_file"));
    assert.ok(seenStoppedWakeToolNames[0]!.includes("search_sessions"));
    assert.ok(seenStoppedWakeToolNames[0]!.includes("quotas"));
    assert.ok(calledRpcMethods.includes("files.list"), "must invoke files.list RPC");
    assert.ok(calledRpcMethods.includes("files.read"), "must invoke files.read RPC");
    assert.ok(calledRpcMethods.includes("sessions.search"), "must invoke sessions.search RPC");
    assert.ok(calledRpcMethods.includes("host.quotas"), "must invoke host.quotas RPC");
    const finalNotice = notices.at(-1)!;
    assert.equal(finalNotice.verdict, "ok");
    assert.match(`${finalNotice.body}\n${finalNotice.details ?? ""}`, /签名时间戳与缓存镜像校验顺序错位/);
  });

  test("5. Cross-restart SQLite persistence, zero forged role:'user' bubbles, idempotent TurnMailbox handoff, wakesPerHour:0 contract, & concurrent storm cap", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-followthrough-"));
    const dbPath = join(dir, "relay.db");
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let nowMs = Date.parse("2026-12-24T08:27:00+08:00");
    let currentAgents: Agent[] = [
      makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "idle", sessionKey: "agy:persist" }),
    ];
    const eventsByKey = new Map<string, ConvEvent[]>([
      [TARGET_KEY, [{ id: "p0", session: "agy:persist", ts: nowMs, kind: "assistant_message", text: "待命中" }]],
    ]);

    const makeHost = (): AssistantHost => ({
      devices: () => [makeDevice()],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      call: (async (_dev: string, method: string, params: Record<string, unknown>) => {
        if (method === "session.events") return { events: eventsByKey.get(String(params.agent ?? "")) ?? [] };
        if (method === "terminal.read") return { text: "" };
        if (method === "terminal.send") return { ok: true, position: 0 };
        return {};
      }) as AssistantHost["call"],
    });

    // Boot #1: send_to_agent WITHOUT watch:true creates lightweight persisted commitment without polluting state.reminders
    const store1 = new Store(dbPath);
    let chatRound = 0;
    const asst1 = new Assistant({
      store: store1,
      host: makeHost(),
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
      llm: async (req) => {
        chatRound += 1;
        const results = toolResultStrings(req);
        if (chatRound === 1 || results[0]?.includes("还没发")) {
          return {
            model: "test",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: `p-${chatRound}`,
                name: "send_to_agent",
                input: {
                  agent: TARGET_TITLE,
                  text: "分析完把 HTML 报告给我",
                  said: "请转达给封母盘原因分析，完成后把 HTML 报告发给我",
                },
              },
            ],
          };
        }
        return textResult("已经发过去了。");
      },
    });
    asst1.onAgents("mac-1", currentAgents);
    asst1.say("请转达给封母盘原因分析，完成后把 HTML 报告发给我", { id: "v1", name: "手机" });
    await (asst1 as unknown as { chain: Promise<void> }).chain;
    assert.equal(asst1.state().reminders.length, 0, "lightweight send_to_agent commitment must not pollute state.reminders");
    asst1.close();
    store1.close();

    // Boot #2 on the SAME SQLite file: commitment survives restart & beats a 32-agent background storm!
    const store2 = new Store(dbPath);
    const notices2: Notice[] = [];
    const seenPrompts2: string[] = [];
    let delegatedWakes2 = 0;
    const asst2 = new Assistant({
      store: store2,
      host: makeHost(),
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      minTurnMs: 0,
      batchSize: 99,
      wakesPerHour: BACKGROUND_WAKES_PER_HOUR_DEFAULT,
      reminderTickMs: 600_000,
      promptEpoch: 0,
      llm: async (req) => {
        const prompt = String(req.messages[0]?.content ?? "");
        seenPrompts2.push(prompt);
        if (prompt.includes(TARGET_TITLE)) {
          delegatedWakes2 += 1;
          return textResult(`成了\n重启后仍完整跟进：封母盘原因分析 HTML 报告已产出在 ${REPORT_PATH}。`);
        }
        return textResult("成了\n后台完成。");
      },
    });
    t.after(() => {
      asst2.close();
      store2.close();
    });
    asst2.onNotice((n) => notices2.push(n));

    const ftStore2 = (asst2 as unknown as { followThrough: DelegatedFollowThroughStore }).followThrough;
    const restored = ftStore2.activeForAgent(TARGET_KEY);
    assert.equal(restored.length, 1, "DelegatedCommitment must survive relay restart via SQLite");
    assert.match(restored[0]!.userOriginalRequest, /HTML 报告发给我/);

    // Register initial snapshot on boot #2 and saturate background pool (32 agents > 30/h)
    const targetIdle = makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "idle", sessionKey: "agy:persist" });
    currentAgents = [targetIdle];
    asst2.onAgents("mac-1", currentAgents);
    for (let i = 1; i <= BACKGROUND_WAKES_PER_HOUR_DEFAULT + 2; i += 1) {
      const localId = `rbg-${i}`;
      const key = `mac-1/hc:${localId}`;
      eventsByKey.set(key, [{ id: `rb-${i}`, session: `agy:${localId}`, ts: nowMs, kind: "assistant_message", text: "done" }]);
      currentAgents = [targetIdle, makeAgent({ localId, title: `后台${i}`, status: "working", sessionKey: `agy:${localId}` })];
      asst2.onAgents("mac-1", currentAgents);
      nowMs += 500;
      currentAgents = [targetIdle, makeAgent({ localId, title: `后台${i}`, status: "done", sessionKey: `agy:${localId}` })];
      asst2.onAgents("mac-1", currentAgents);
      await sleep(15);
    }

    // Target finishes after restart -> wakes via user_delegated pool, delivers report, zero fake role:'user' bubbles!
    nowMs += 10_000;
    currentAgents = [{ ...targetIdle, status: "working", statusSince: nowMs }];
    asst2.onAgents("mac-1", currentAgents);
    nowMs += 10_000;
    eventsByKey.set(TARGET_KEY, [
      { id: "p0", session: "agy:persist", ts: nowMs - 20_000, kind: "assistant_message", text: "待命中" },
      { id: "p1", session: "agy:persist", ts: nowMs - 10_000, kind: "user_message", text: "分析完把 HTML 报告给我" },
      { id: "p2", session: "agy:persist", ts: nowMs, kind: "assistant_message", text: `完成：${REPORT_PATH}` },
    ]);
    currentAgents = [{ ...targetIdle, status: "done", statusSince: nowMs }];
    asst2.onAgents("mac-1", currentAgents);
    await sleep(45);

    assert.equal(delegatedWakes2, 1, "restored commitment must wake LLM via user_delegated pool after restart");
    assert.ok(seenPrompts2.some((p) => p.includes("HTML 报告发给我")), "restored userOriginalRequest must reach wake prompt");
    const delivered = notices2.find((n) => n.agent === TARGET_KEY);
    assert.ok(delivered);
    assert.equal(delivered!.verdict, "ok");
    assert.equal(ftStore2.activeForAgent(TARGET_KEY).length, 0);

    // Strictly ZERO forged role: "user" bubbles (only the single real user prompt from Boot #1)
    const userItems = asst2.state().items.filter((item) => item.role === "user");
    assert.equal(userItems.length, 1, "must NEVER forge synthetic role:'user' bubbles during follow-through");
    assert.equal(asst2.turnMailbox.list({ channel: "main", includeDone: true }).items.length, 0);
    const ftMailboxItems = asst2.turnMailbox.list({ channel: FOLLOW_THROUGH_MAILBOX_CHANNEL, includeDone: true }).items;
    assert.equal(ftMailboxItems.length, 1, "must record durable internal follow-through entry on routine:followthrough");
    assert.equal(ftMailboxItems[0]!.status, "done", "follow-through mailbox entry must be drained & settled to done");
    assert.equal(ftMailboxItems[0]!.meta?.internalSystemFollowThrough, true);
    assert.equal(
      asst2.turnMailbox.list({ channel: FOLLOW_THROUGH_MAILBOX_CHANNEL }).totalQueued,
      0,
      "routine:followthrough totalQueued must be 0 after drain",
    );
    assert.equal(ftStore2.settledAudits().length, 1);

    // Idempotent duplicate enqueue on same (commitment, notice)
    const dupRes = enqueueDelegatedFollowUp({
      turnMailbox: asst2.turnMailbox,
      commitment: ftStore2.listAll().find((c) => c.agentKey === TARGET_KEY)!,
      notice: delivered!,
      summaryText: delivered!.body,
    });
    assert.equal(dupRes.deduplicated, true);
    assert.equal(dupRes.enqueued, false);

    // Explicit wakesPerHour: 0 contract respected by both pools
    const zeroStore = new Store(":memory:");
    let zeroLlmCalls = 0;
    const zeroNotices: Notice[] = [];
    let zeroAgents: Agent[] = [makeAgent({ localId: "z1", title: "零配额测试", status: "idle", sessionKey: "agy:z1" })];
    const zeroAsst = new Assistant({
      store: zeroStore,
      confirm: "never",
      wakesPerHour: 0,
      doneDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
      host: {
        devices: () => [makeDevice()],
        agents: () => zeroAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") {
            return { events: [{ id: "ze1", session: "agy:z1", ts: 1, kind: "assistant_message", text: "done" }] };
          }
          return { ok: true };
        }) as AssistantHost["call"],
      },
      llm: async () => {
        zeroLlmCalls += 1;
        return textResult("成了\n不应该被调用。");
      },
    });
    t.after(() => {
      zeroAsst.close();
      zeroStore.close();
    });
    zeroAsst.onNotice((n) => zeroNotices.push(n));
    zeroAsst.onAgents("mac-1", zeroAgents);
    (zeroAsst as unknown as { followThrough: DelegatedFollowThroughStore }).followThrough.registerCommitment({
      agentKey: "mac-1/hc:z1",
      agentHandle: "零配额测试",
      userOriginalRequest: "盯着零配额测试",
      delegatedText: "跑完告诉我",
    });
    zeroAgents = [makeAgent({ localId: "z1", title: "零配额测试", status: "working", sessionKey: "agy:z1" })];
    zeroAsst.onAgents("mac-1", zeroAgents);
    zeroAgents = [makeAgent({ localId: "z1", title: "零配额测试", status: "done", sessionKey: "agy:z1" })];
    zeroAsst.onAgents("mac-1", zeroAgents);
    await sleep(40);
    assert.equal(zeroLlmCalls, 0, "explicit wakesPerHour: 0 must disable both background and user_delegated LLM wakes");
    assert.equal(zeroNotices.length, 1);

    // Concurrent storm & bounded storage cap stress test
    const capStore = new Store(":memory:");
    t.after(() => capStore.close());
    const bounded = new DelegatedFollowThroughStore(capStore, { now: () => nowMs });
    for (let i = 0; i < MAX_DELEGATED_COMMITMENTS + 40; i += 1) {
      bounded.registerCommitment({
        agentKey: `mac-1/hc:cap-${i}`,
        agentHandle: `任务${i}`,
        userOriginalRequest: `跟进任务 ${i}`,
        delegatedText: `执行 ${i}`,
      });
    }
    assert.ok(
      bounded.listAll().length <= MAX_DELEGATED_COMMITMENTS,
      `commitments must stay bounded <= ${MAX_DELEGATED_COMMITMENTS}`,
    );
    for (let i = 0; i < MAX_NOTICE_BODY_DEDUP_ENTRIES + 60; i += 1) {
      bounded.recordNoticeBodyDedup({
        scopeKey: `agent:cap-${i}`,
        interactionToken: "none",
        lastEventId: `e-${i}`,
        normalizedBodyHash: `hash-${i}`,
        noticeId: `n-${i}`,
      });
    }
    assert.equal(
      bounded.checkNoticeBodyDedup({
        scopeKey: `agent:cap-${MAX_NOTICE_BODY_DEDUP_ENTRIES + 59}`,
        interactionToken: "none",
        lastEventId: `e-${MAX_NOTICE_BODY_DEDUP_ENTRIES + 59}`,
        body: "fresh",
      }).suppress,
      false,
    );
    const persistedDedup = capStore.getSetting<unknown[]>("assistant.notice_body_dedup_v1") ?? [];
    assert.ok(
      persistedDedup.length <= MAX_NOTICE_BODY_DEDUP_ENTRIES,
      `bodyDedup cache must stay bounded <= ${MAX_NOTICE_BODY_DEDUP_ENTRIES}`,
    );
  });

  test("6. Adversarial: 20-way concurrent onBlocked storm, selective until='blocked' vs until='finished' cancellation, and paused->done commitment survival", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-24T09:00:00+08:00");
    let events: ConvEvent[] = [
      { id: "adv-1", session: "agy:adv", ts: nowMs, kind: "assistant_message", text: "额度暂歇，稍后继续" },
    ];
    let currentAgents: Agent[] = [
      makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "blocked", errored: true, statusNote: QUOTA_NOTE, sessionKey: "agy:adv" }),
    ];
    const notices: Notice[] = [];
    let wakeCalls = 0;
    let wakeVerdict = "等恢复\n额度耗尽暂歇，恢复后继续。";

    const asst = new Assistant({
      store,
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: "quota paused" };
          return { ok: true };
        }) as AssistantHost["call"],
      },
      llm: async () => {
        wakeCalls += 1;
        await sleep(15);
        return textResult(wakeVerdict);
      },
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));
    asst.onAgents("mac-1", currentAgents);

    // Seed BOTH an until:"finished" reminder AND an until:"blocked" reminder on the same agent
    const addRem = (asst as unknown as { addReminder: (r: { id: string; text: string; createdAt: number; agent: string; until: "finished" | "blocked" }) => void }).addReminder.bind(asst);
    const ftStore = (asst as unknown as { followThrough: DelegatedFollowThroughStore }).followThrough;
    addRem({ id: "r-fin", text: "跑完交付报告", createdAt: nowMs, agent: TARGET_KEY, until: "finished" });
    addRem({ id: "r-blk", text: "卡住时先说一声", createdAt: nowMs, agent: TARGET_KEY, until: "blocked" });
    ftStore.registerCommitment({
      agentKey: TARGET_KEY,
      agentHandle: TARGET_TITLE,
      userOriginalRequest: "盯着跑完交付报告",
      delegatedText: "输出 HTML 报告",
      reminderId: "r-fin",
    });

    // Fire 20 simultaneous onBlocked() calls on identical quota-paused state (with BOTH r-blk & r-fin present!)
    const onBlockedFn = (asst as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked.bind(asst);
    await Promise.all(Array.from({ length: 20 }, () => onBlockedFn(TARGET_KEY)));

    assert.equal(wakeCalls, 1, "20-way concurrent onBlocked storm with active watcher must single-flight to strictly 1 LLM wake");
    assert.equal(notices.length, 1, "20-way concurrent onBlocked storm must emit strictly 1 notice");
    assert.equal(asst.state().reminders.length, 1, "until:'blocked' must be consumed while until:'finished' survives");
    assert.equal(asst.state().reminders[0]!.id, "r-fin");
    assert.equal(ftStore.activeForAgent(TARGET_KEY).length, 1);

    // Next: agent stops STILL paused on quota (with quota statusNote!) -> BOTH until:'finished' reminder & commitment stay alive!
    nowMs += 60_000;
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "working", sessionKey: "agy:adv", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    nowMs += 5_000;
    events = [...events, { id: "adv-2", session: "agy:adv", ts: nowMs, kind: "assistant_message", text: "仍在等待额度恢复" }];
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "done", errored: true, statusNote: QUOTA_NOTE, sessionKey: "agy:adv", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(45);
    assert.equal(notices.length, 2);
    assert.equal(asst.state().reminders.length, 1, "quota-errored onStopped must keep until:'finished' reminder alive");
    assert.equal(ftStore.activeForAgent(TARGET_KEY).length, 1, "paused onStopped must keep DelegatedCommitment alive");

    // Unchanged repeat stop on adv-2 (even without quota note) must stay suppressed pre-LLM while r-fin survives!
    const wakesBeforeRepeat = wakeCalls;
    nowMs += 60_000;
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "working", sessionKey: "agy:adv", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "done", sessionKey: "agy:adv", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(45);
    assert.equal(wakeCalls, wakesBeforeRepeat, "unchanged paused state with surviving until:'finished' reminder must suppress pre-LLM");
    assert.equal(notices.length, 2);
    assert.equal(asst.state().reminders.length, 1, "until:'finished' reminder stays alive across unchanged paused poll");
    assert.equal(ftStore.activeForAgent(TARGET_KEY).length, 1, "paused verdict still keeps DelegatedCommitment alive");

    // Finally recovers and outputs HTML report -> surviving reminder & commitment wake, deliver, and both settle!
    wakeVerdict = `成了\n最终 HTML 报告已在 ${REPORT_PATH} 生成完毕。`;
    nowMs += 120_000;
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "working", sessionKey: "agy:adv", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    nowMs += 5_000;
    events = [...events, { id: "adv-3", session: "agy:adv", ts: nowMs, kind: "assistant_message", text: `最终报告已生成：${REPORT_PATH}` }];
    currentAgents = [makeAgent({ localId: "master-seal", title: TARGET_TITLE, status: "done", sessionKey: "agy:adv", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(50);

    assert.equal(notices.length, 3, "surviving commitment must wake and deliver final report on recovery");
    assert.equal(notices.at(-1)!.verdict, "ok");
    assert.equal(asst.state().reminders.length, 0, "until:'finished' reminder must clear once final report delivered");
    assert.equal(ftStore.activeForAgent(TARGET_KEY).length, 0, "commitment must complete once final report delivered");
  });

  test("7. Round-2 P0-1: routine:followthrough mailbox drains cleanly under maxQueuedPerChannel=1 and mailbox faults never break fingerprint/memory", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-ft-drain-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    let nowMs = Date.parse("2026-12-24T10:00:00+08:00");
    // Tiny capacity (1 queued slot) proves every completion drains back to totalQueued === 0!
    const mailbox = store.turnMailbox(sealer, { now: () => nowMs, maxQueuedPerChannel: 1 });
    let currentAgents: Agent[] = [];
    const eventsByKey = new Map<string, ConvEvent[]>();
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      turnMailbox: mailbox,
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string, params: Record<string, unknown>) => {
          if (method === "session.events") return { events: eventsByKey.get(String(params.agent ?? "")) ?? [] };
          return { ok: true };
        }) as AssistantHost["call"],
      },
      llm: async () => textResult("成了\n任务全部核对完成并输出交付物。\n---memory\n- 每次封母盘分析输出 HTML 报告 | 流程 | stable_preference | seal-report-fmt"),
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    asst.onNotice((n) => notices.push(n));

    const ftStore = (asst as unknown as { followThrough: DelegatedFollowThroughStore }).followThrough;

    // Run 5 sequential delegated completions through a maxQueuedPerChannel=1 mailbox -> 0 errors, totalQueued=0!
    for (let i = 1; i <= 5; i += 1) {
      const localId = `drain-${i}`;
      const key = `mac-1/hc:${localId}`;
      ftStore.registerCommitment({
        agentKey: key,
        agentHandle: `交付任务${i}`,
        userOriginalRequest: `跟进交付任务 ${i}`,
        delegatedText: `完成任务 ${i}`,
      });
      eventsByKey.set(key, [{ id: `dr-${i}`, session: `agy:${localId}`, ts: nowMs, kind: "assistant_message", text: `完成 ${i}` }]);
      currentAgents = [makeAgent({ localId, title: `交付任务${i}`, status: "working", sessionKey: `agy:${localId}` })];
      asst.onAgents("mac-1", currentAgents);
      nowMs += 2_000;
      currentAgents = [makeAgent({ localId, title: `交付任务${i}`, status: "done", sessionKey: `agy:${localId}` })];
      asst.onAgents("mac-1", currentAgents);
      await sleep(35);
      assert.equal(mailbox.list({ channel: FOLLOW_THROUGH_MAILBOX_CHANNEL }).totalQueued, 0, `turn ${i} must drain totalQueued back to 0`);
    }
    assert.equal(notices.length, 5);
    assert.equal(ftStore.settledAudits().length, 5);
    assert.equal(asst.state().items.filter((x) => x.role === "user").length, 0, "draining routine:followthrough must NEVER forge role:'user' bubbles");

    // Fault injection: throwing TurnMailbox.enqueue MUST NOT abort recordWakeFingerprint or captureAgentTurnMemories!
    const origEnqueue = mailbox.enqueue.bind(mailbox);
    mailbox.enqueue = () => {
      throw new Error("simulated SQLITE_FULL / 429 queue_full");
    };
    const faultKey = "mac-1/hc:fault-1";
    ftStore.registerCommitment({
      agentKey: faultKey,
      agentHandle: "容错测试",
      userOriginalRequest: "验证邮箱异常不中断收尾",
      delegatedText: "执行容错测试",
    });
    eventsByKey.set(faultKey, [{ id: "ft-ev-1", session: "agy:fault-1", ts: nowMs, kind: "assistant_message", text: "完成容错测试" }]);
    currentAgents = [makeAgent({ localId: "fault-1", title: "容错测试", status: "working", sessionKey: "agy:fault-1" })];
    asst.onAgents("mac-1", currentAgents);
    nowMs += 2_000;
    currentAgents = [makeAgent({ localId: "fault-1", title: "容错测试", status: "done", sessionKey: "agy:fault-1" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(40);
    mailbox.enqueue = origEnqueue;

    const fpMap = (asst as unknown as { lastEmittedWakeFingerprint: Map<string, { lastEventId: string }> }).lastEmittedWakeFingerprint;
    assert.equal(fpMap.get(faultKey)?.lastEventId, "ft-ev-1", "recordWakeFingerprint MUST still succeed when mailbox throws");
  });

  test("8. Round-2 Watchdog P0: emit() bodyDedup never swallows Day 2 daily recurring scheduledAction or new lookAtMany batches", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-24T09:00:00+08:00");
    const notices: Notice[] = [];
    const asst = new Assistant({
      store,
      now: () => nowMs,
      reminderTickMs: 600_000,
      promptEpoch: 0,
      host: {
        devices: () => [makeDevice()],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        call: (async () => ({})) as AssistantHost["call"],
      },
      llm: async () => textResult("好"),
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    const emitFn = (asst as unknown as {
      emit: (n: Omit<Notice, "id" | "ts">, dedupOpts?: { scopeKey?: string; stateFingerprint?: string; bypassBackstop?: boolean }) => Promise<Notice>;
    }).emit.bind(asst);

    // 8A. Day 1 and Day 2 daily recurring scheduledAction notices whose body differs ONLY in date/time
    await emitFn(
      {
        kind: "reminder",
        taskId: "daily-standup",
        title: "定时指令已送达 · 每日晨报",
        body: "已按时向「日报助手」投递指令：整理今日进度（2026-12-24 09:00）。",
      },
      { scopeKey: "task:daily-standup", stateFingerprint: "sent:1766538000000:mac-1/hc:daily" },
    );
    nowMs += 24 * 60 * 60_000;
    await emitFn(
      {
        kind: "reminder",
        taskId: "daily-standup",
        title: "定时指令已送达 · 每日晨报",
        body: "已按时向「日报助手」投递指令：整理今日进度（2026-12-25 09:00）。",
      },
      { scopeKey: "task:daily-standup", stateFingerprint: "sent:1766624400000:mac-1/hc:daily" },
    );
    assert.equal(notices.length, 2, "Day 2 recurring scheduledAction with new stateFingerprint MUST NOT be swallowed");

    // 8B. lookAtMany batch 1 -> batch 2 with new batchStateHash & identical normalized prose
    await emitFn(
      {
        kind: "done",
        targetIdentity: "batch:abc123",
        title: "4 个 · 等恢复",
        body: "四个都停了，是额度用完了，稍后恢复。",
        verdict: "paused",
      },
      { scopeKey: "batch:abc123", stateFingerprint: "batch-hash-day1" },
    );
    nowMs += 3600_000;
    await emitFn(
      {
        kind: "done",
        targetIdentity: "batch:abc123",
        title: "4 个 · 等恢复",
        body: "四个都停了，是额度用完了，稍后恢复。",
        verdict: "paused",
      },
      { scopeKey: "batch:abc123", stateFingerprint: "batch-hash-day2" },
    );
    assert.equal(notices.length, 4, "lookAtMany with updated batchStateHash MUST NOT be swallowed");

    // 8C. Non-agent notice with no stateFingerprint skips persisted bodyDedup cleanly
    await emitFn({ kind: "reminder", taskId: "err-1", title: "日历任务出错 · 第1次", body: "定时检查网络超时。" }, { bypassBackstop: true });
    await emitFn({ kind: "reminder", taskId: "err-1", title: "日历任务出错 · 第2次", body: "定时检查网络超时。" }, { bypassBackstop: true });
    assert.equal(notices.length, 6, "non-agent notice without stateFingerprint must not be caught by agent bodyDedup");
  });

  test("9. Round-2 P1-1, P1-2, P1-3 & P2-1: until='finished' respects skip/Ack-Stop in onBlocked, unified onBlocked->onStopped quota dedup, lightweight onBlocked ok settlement, concurrent onStopped single-flight & WakeBudgetGate NTP rewind", async (t) => {
    // 9A. Product P1-1: until='finished' (no until='blocked') respects model '不用说' AND owner Ack-Stop
    {
      const store = new Store(":memory:");
      let nowMs = Date.parse("2026-12-24T11:00:00+08:00");
      let terminalText = "idle prompt >";
      let wakeReply = "不用说";
      let events: ConvEvent[] = [{ id: "p1-e1", session: "agy:p1", ts: nowMs, kind: "assistant_message", text: "还在正常跑" }];
      let currentAgents: Agent[] = [makeAgent({ localId: "p1", title: "常驻编译", status: "blocked", sessionKey: "agy:p1" })];
      const notices: Notice[] = [];
      const asst = new Assistant({
        store,
        now: () => nowMs,
        blockedDelayMs: 5,
        doneDelayMs: 5,
        minTurnMs: 0,
        reminderTickMs: 600_000,
        promptEpoch: 0,
        host: {
          devices: () => [makeDevice()],
          agents: () => currentAgents,
          toViewers: () => {},
          log: () => {},
          call: (async (_dev: string, method: string) => {
            if (method === "session.events") return { events };
            if (method === "terminal.read") return { text: terminalText };
            return {};
          }) as AssistantHost["call"],
        },
        llm: async () => textResult(wakeReply),
      });
      t.after(() => {
        asst.close();
        store.close();
      });
      asst.onNotice((n) => notices.push(n));
      asst.onAgents("mac-1", currentAgents);

      const addRem = (asst as unknown as { addReminder: (r: { id: string; text: string; createdAt: number; agent: string; until: "finished" | "blocked" }) => void }).addReminder.bind(asst);
      addRem({ id: "r-only-fin", text: "编译完叫我", createdAt: nowMs, agent: "mac-1/hc:p1", until: "finished" });
      const onBlockedFn = (asst as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked.bind(asst);

      // Model says "不用说" -> MUST NOT force-emit "常驻编译在等你。"
      await onBlockedFn("mac-1/hc:p1");
      assert.equal(notices.length, 0, "until='finished'-only onBlocked must suppress when model replies 不用说");

      // Genuine blocker emits once; then owner acknowledges ("不再提醒") -> subsequent blocked alert MUST respect Ack-Stop!
      wakeReply = "要你定\n编译脚本问要不要清理缓存。";
      terminalText = "Clean build cache? [y/N]";
      events = [...events, { id: "p1-e2", session: "agy:p1", ts: nowMs + 1000, kind: "tool_call", call_id: "c1", name: "Bash", input: { command: "rm -rf .cache" } }];
      await onBlockedFn("mac-1/hc:p1");
      assert.equal(notices.length, 1);

      // Unnormalized terminal byte drift with unchanged lastEventId & wants -> repeat non-progress guard MUST suppress even with until='finished'!
      nowMs += 5_000;
      terminalText = "Clean build cache? [y/N]\nrender-nonce=beta";
      wakeReply = "要你定\n还是在问要不要清理缓存。";
      await onBlockedFn("mac-1/hc:p1");
      assert.equal(notices.length, 1, "until='finished'-only onBlocked must honor isUnchangedNonProgressRepeat");

      // Owner clicks "不再提醒" / acknowledges the incident -> Ack-Stop MUST NOT be bypassed by surviving until='finished' reminder!
      const gateway = (asst as unknown as { outboundGateway: { acknowledge: (k: string, meta: { channel: "app"; actor?: string }) => unknown } }).outboundGateway;
      gateway.acknowledge("agent:mac-1/hc:p1", { channel: "app", actor: "owner" });
      // Clear local wake fingerprint & dedup caches so SingleOutboundGateway Ack-Stop gate is exercised directly!
      terminalText = "Clean build cache? [y/N]";
      wakeReply = "要你定\n编译脚本问要不要清理缓存。";
      (asst as unknown as { lastEmittedWakeFingerprint: Map<string, unknown> }).lastEmittedWakeFingerprint.clear();
      (asst as unknown as { followThrough: { bodyDedup: Map<string, unknown>; backstopDedup: Map<string, unknown> } }).followThrough.bodyDedup.clear();
      (asst as unknown as { followThrough: { backstopDedup: Map<string, unknown> } }).followThrough.backstopDedup.clear();
      await onBlockedFn("mac-1/hc:p1");
      assert.equal(notices.length, 1, "acknowledged incident must NOT be re-bombarded by surviving until='finished' reminder");
    }

    // 9B. QA P1-2: unified fallback copy deduplicates consecutive onBlocked -> onStopped on same quota pause + preserves until='finished'
    {
      const store = new Store(":memory:");
      let nowMs = Date.parse("2026-12-24T11:30:00+08:00");
      const events: ConvEvent[] = [{ id: "q-ev-1", session: "agy:qpair", ts: nowMs, kind: "assistant_message", text: "额度耗尽" }];
      let currentAgents: Agent[] = [
        makeAgent({ localId: "qpair", title: TARGET_TITLE, status: "blocked", errored: true, statusNote: QUOTA_NOTE, sessionKey: "agy:qpair" }),
      ];
      const notices: Notice[] = [];
      const asst = new Assistant({
        store,
        now: () => nowMs,
        blockedDelayMs: 5,
        doneDelayMs: 5,
        minTurnMs: 0,
        reminderTickMs: 600_000,
        promptEpoch: 0,
        host: {
          devices: () => [makeDevice()],
          agents: () => currentAgents,
          toViewers: () => {},
          log: () => {},
          call: (async (_dev: string, method: string) => {
            if (method === "session.events") return { events };
            if (method === "terminal.read") return { text: "" };
            return {};
          }) as AssistantHost["call"],
        },
        llm: async () => {
          throw new Error("wake llm down");
        },
      });
      t.after(() => {
        asst.close();
        store.close();
      });
      asst.onNotice((n) => notices.push(n));
      asst.onAgents("mac-1", currentAgents);
      const addRem = (asst as unknown as { addReminder: (r: { id: string; text: string; createdAt: number; agent: string; until: "finished" | "blocked" }) => void }).addReminder.bind(asst);
      addRem({ id: "r-qpair", text: "跑完叫我", createdAt: nowMs, agent: "mac-1/hc:qpair", until: "finished" });

      const onBlockedFn = (asst as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked.bind(asst);
      await onBlockedFn("mac-1/hc:qpair");
      assert.equal(notices.length, 1);
      assert.equal(notices[0]!.body, `${TARGET_TITLE}已暂停：${QUOTA_NOTE}`);

      // Immediately transitions to done with the same quota statusNote and same lastEventId
      currentAgents = [
        makeAgent({ localId: "qpair", title: TARGET_TITLE, status: "done", errored: true, statusNote: QUOTA_NOTE, sessionKey: "agy:qpair" }),
      ];
      const onStoppedFn = (asst as unknown as { onStopped: (s: { key: string; at: number; ranMs: number; desk: boolean }) => Promise<void>; stops: unknown[] }).onStopped.bind(asst);
      const stop = { key: "mac-1/hc:qpair", at: nowMs, ranMs: 1000, desk: false };
      (asst as unknown as { stops: unknown[] }).stops.push(stop);
      await onStoppedFn(stop);

      assert.equal(notices.length, 1, "unified onBlocked -> onStopped quota pause fallback must dedup to strictly 1 notice");
      assert.equal(asst.state().reminders.length, 1, "until:'finished' reminder must survive quota-errored onStopped");
    }

    // 9C. QA P1-3 & QA P1-1: lightweight send_to_agent commitment settles on onBlocked verdict='ok', and concurrent onStopped single-flights
    {
      const store = new Store(":memory:");
      const nowMs = Date.parse("2026-12-24T12:00:00+08:00");
      const events: ConvEvent[] = [{ id: "ok-1", session: "agy:okblk", ts: nowMs, kind: "assistant_message", text: `报告已写完：${REPORT_PATH}` }];
      let currentAgents: Agent[] = [makeAgent({ localId: "okblk", title: TARGET_TITLE, status: "blocked", sessionKey: "agy:okblk" })];
      const notices: Notice[] = [];
      let stopWakeCalls = 0;
      const asst = new Assistant({
        store,
        now: () => nowMs,
        blockedDelayMs: 5,
        doneDelayMs: 5,
        minTurnMs: 0,
        reminderTickMs: 600_000,
        promptEpoch: 0,
        host: {
          devices: () => [makeDevice()],
          agents: () => currentAgents,
          toViewers: () => {},
          log: () => {},
          call: (async (_dev: string, method: string) => {
            if (method === "session.events") return { events };
            if (method === "terminal.read") return { text: `Done! Report written to ${REPORT_PATH}` };
            return {};
          }) as AssistantHost["call"],
        },
        llm: async () => {
          stopWakeCalls += 1;
          await sleep(15);
          return textResult(`成了\n核实过工作区，报告 ${REPORT_PATH} 其实已经写完了。`);
        },
      });
      t.after(() => {
        asst.close();
        store.close();
      });
      asst.onNotice((n) => notices.push(n));
      asst.onAgents("mac-1", currentAgents);

      const ftStore = (asst as unknown as { followThrough: DelegatedFollowThroughStore }).followThrough;
      ftStore.registerCommitment({
        agentKey: "mac-1/hc:okblk",
        agentHandle: TARGET_TITLE,
        userOriginalRequest: "出封母盘 HTML 报告",
        delegatedText: "分析完输出 HTML 报告",
      });

      const onBlockedFn = (asst as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked.bind(asst);
      await onBlockedFn("mac-1/hc:okblk");

      assert.equal(notices.length, 1, "lightweight commitment must NOT swallow verdict='ok' during onBlocked");
      assert.equal(notices[0]!.verdict, "ok");
      assert.equal(ftStore.activeForAgent("mac-1/hc:okblk").length, 0, "verdict='ok' during onBlocked must settle commitment to completed");
      assert.equal(asst.turnMailbox.list({ channel: FOLLOW_THROUGH_MAILBOX_CHANNEL }).totalQueued, 0);

      // QA P1-1 concurrent onStopped single-flight with explicit watcher present
      const addRem = (asst as unknown as { addReminder: (r: { id: string; text: string; createdAt: number; agent: string; until: "finished" | "blocked" }) => void }).addReminder.bind(asst);
      addRem({ id: "r-stop-race", text: "并发单飞验证", createdAt: nowMs, agent: "mac-1/hc:stoprace", until: "finished" });
      currentAgents = [makeAgent({ localId: "stoprace", title: "并发单飞任务", status: "done", sessionKey: "agy:stoprace" })];
      asst.onAgents("mac-1", currentAgents);
      stopWakeCalls = 0;
      const stopA = { key: "mac-1/hc:stoprace", at: nowMs, ranMs: 5000, desk: false };
      const stopB = { key: "mac-1/hc:stoprace", at: nowMs + 1, ranMs: 5000, desk: false };
      const stopC = { key: "mac-1/hc:stoprace", at: nowMs + 2, ranMs: 5000, desk: false };
      (asst as unknown as { stops: unknown[] }).stops.push(stopA, stopB, stopC);
      const onStoppedFn = (asst as unknown as { onStopped: (s: typeof stopA) => Promise<void> }).onStopped.bind(asst);
      await Promise.all([onStoppedFn(stopA), onStoppedFn(stopB), onStoppedFn(stopC)]);
      assert.equal(stopWakeCalls, 1, "concurrent onStopped with active watcher must single-flight to strictly 1 LLM wake");
    }

    // 9D. QA P2-1: WakeBudgetGate negative clock-skew defense (NTP 2h rewind discards future timestamps)
    {
      let clock = Date.parse("2026-12-24T12:00:00+08:00");
      const gate = new WakeBudgetGate({ now: () => clock });
      for (let i = 0; i < BACKGROUND_WAKES_PER_HOUR_DEFAULT; i += 1) assert.equal(gate.tryConsume("background"), true);
      for (let i = 0; i < USER_DELEGATED_WAKES_PER_HOUR; i += 1) assert.equal(gate.tryConsume("user_delegated"), true);
      assert.equal(gate.tryConsume("background"), false);
      assert.equal(gate.tryConsume("user_delegated"), false);

      // NTP rewinds system clock backward by 2 hours -> stale future timestamps MUST NOT lock out wake pools!
      clock -= 2 * WAKE_WINDOW_HOUR_MS;
      const snap = gate.snapshot();
      assert.equal(snap.backgroundHour, 0, "future timestamps must be discarded on negative clock skew");
      assert.equal(snap.userDelegatedHour, 0, "future timestamps must be discarded on negative clock skew");
      assert.equal(gate.tryConsume("background"), true, "background pool must recover immediately after NTP rewind");
      assert.equal(gate.tryConsume("user_delegated"), true, "user_delegated pool must recover immediately after NTP rewind");
    }
  });

  test("10. Round-3 QA Probe E: agent without statusNote returning '等恢复' (verdict='paused') preserves until='finished' reminder, suppresses unchanged repeat LLM wake, and clears on real completion", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-24T13:00:00+08:00");
    let events: ConvEvent[] = [
      { id: "pe-0", session: "agy:probe-e", ts: nowMs - 10_000, kind: "assistant_message", text: "准备分析封母盘。" },
    ];
    let currentAgents: Agent[] = [
      makeAgent({ localId: "probe-e", title: TARGET_TITLE, status: "idle", sessionKey: "agy:probe-e" }),
    ];
    const probeKey = "mac-1/hc:probe-e";
    const notices: Notice[] = [];
    let wakeLlmCalls = 0;
    let wakeResponse = "等恢复\n封母盘原因分析遇到上游限流暂歇，等恢复后会自动续跑。";

    let chatRound = 0;
    const asst = new Assistant({
      store,
      confirm: "never",
      now: () => nowMs,
      doneDelayMs: 5,
      blockedDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: "Rate limited, waiting to resume..." };
          if (method === "terminal.send") return { ok: true, position: 0 };
          return {};
        }) as AssistantHost["call"],
      },
      llm: async (req) => {
        if (isWokenRequest(req)) {
          wakeLlmCalls += 1;
          return textResult(wakeResponse);
        }
        chatRound += 1;
        const results = toolResultStrings(req);
        if (chatRound === 1 || results[0]?.includes("还没发")) {
          return {
            model: "test",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: `pe-send-${chatRound}`,
                name: "send_to_agent",
                input: { agent: TARGET_TITLE, text: "跑完把 HTML 报告发给我", watch: true },
              },
            ],
          };
        }
        return textResult("已交代并盯上。");
      },
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));
    asst.onAgents("mac-1", currentAgents);

    asst.say("让封母盘原因分析跑完发 HTML 报告", { id: "v1", name: "手机" });
    await (asst as unknown as { chain: Promise<void> }).chain;
    assert.equal(asst.state().reminders.length, 1);
    assert.equal(asst.state().reminders[0]!.until, "finished");
    const ftStore = (asst as unknown as { followThrough: DelegatedFollowThroughStore }).followThrough;
    assert.equal(ftStore.activeForAgent(probeKey).length, 1);

    // 1. Agent stops WITHOUT statusNote or errored flag, LLM reads terminal/events and replies '等恢复' (paused)
    nowMs += 5_000;
    currentAgents = [makeAgent({ localId: "probe-e", title: TARGET_TITLE, status: "working", sessionKey: "agy:probe-e", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    nowMs += 10_000;
    events = [
      ...events,
      { id: "pe-1", session: "agy:probe-e", ts: nowMs - 8_000, kind: "user_message", text: "跑完把 HTML 报告发给我" },
      { id: "pe-2", session: "agy:probe-e", ts: nowMs, kind: "assistant_message", text: "上游限流暂停，等待恢复。" },
    ];
    currentAgents = [makeAgent({ localId: "probe-e", title: TARGET_TITLE, status: "done", sessionKey: "agy:probe-e", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(45);

    assert.equal(wakeLlmCalls, 1);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.verdict, "paused");
    assert.equal(asst.state().reminders.length, 1, "Probe E: until='finished' reminder MUST survive onStopped verdict='paused' even without statusNote");
    assert.equal(ftStore.activeForAgent(probeKey).length, 1, "Probe E: DelegatedCommitment MUST stay active");

    // 2. Identical unchanged second onStopped on pe-2 MUST suppress pre-LLM (no extra LLM call, no spam!)
    nowMs += 60_000;
    currentAgents = [makeAgent({ localId: "probe-e", title: TARGET_TITLE, status: "working", sessionKey: "agy:probe-e", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "probe-e", title: TARGET_TITLE, status: "done", sessionKey: "agy:probe-e", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(45);

    assert.equal(wakeLlmCalls, 1, "Probe E: unchanged repeat stop with surviving until='finished' reminder must NOT re-invoke LLM");
    assert.equal(notices.length, 1, "Probe E: unchanged repeat stop must emit 0 duplicate notices");
    assert.equal(asst.state().reminders.length, 1);

    // 3. Agent actually finishes with new event pe-3 and verdict='ok' -> delivers final report, clears reminder & settles commitment!
    wakeResponse = `成了\n封母盘原因分析已全部完成，HTML 报告已生成在 ${REPORT_PATH}。`;
    nowMs += 120_000;
    currentAgents = [makeAgent({ localId: "probe-e", title: TARGET_TITLE, status: "working", sessionKey: "agy:probe-e", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    nowMs += 10_000;
    events = [
      ...events,
      { id: "pe-3", session: "agy:probe-e", ts: nowMs, kind: "assistant_message", text: `分析完成，报告输出在 ${REPORT_PATH}` },
    ];
    currentAgents = [makeAgent({ localId: "probe-e", title: TARGET_TITLE, status: "done", sessionKey: "agy:probe-e", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(50);

    assert.equal(wakeLlmCalls, 2);
    assert.equal(notices.length, 2);
    assert.equal(notices[1]!.kind, "reminder");
    assert.equal(notices[1]!.verdict, "ok");
    assert.match(`${notices[1]!.body}\n${notices[1]!.details ?? ""}`, /master-seal-root-cause\.html/);
    assert.equal(asst.state().reminders.length, 0, "Probe E: until='finished' reminder must clear once real verdict='ok' completes");
    assert.equal(ftStore.activeForAgent(probeKey).length, 0, "Probe E: DelegatedCommitment must settle to completed");
  });
});
