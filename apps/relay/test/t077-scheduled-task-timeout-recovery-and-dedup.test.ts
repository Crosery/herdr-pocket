import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { Device, Notice, ServerFrame, WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import {
  formatCalendarTaskListProgress,
  isScheduledToolWrite,
  prepareTaskTraceForNewOccurrence,
  resolveBlockedWakeOutcome,
} from "../src/assistant/scheduledTaskRecovery.ts";
import { setTimeZone } from "../src/assistant/timezone.ts";
import { Store } from "../src/store.ts";

const tempDirs: string[] = [];

function makeEnv(nowRef: { value: number }, llm: Llm, opts?: {
  devices?: Device[];
  hostCall?: AssistantHost["call"];
  maxRetries?: number;
  backoffMs?: number[];
}) {
  const dir = mkdtempSync(join(tmpdir(), "hp-t077-sched-"));
  tempDirs.push(dir);
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "relay.db.key"));
  const workspace = store.workspace(sealer);
  const notices: Notice[] = [];
  const frames: ServerFrame[] = [];
  const devices: Device[] = opts?.devices ?? [
    { id: "dev-mac-a", name: "Work Mac", kind: "host", online: true, createdAt: nowRef.value, lastSeenAt: nowRef.value },
    { id: "dev-mac-b", name: "Home Mac", kind: "host", online: true, createdAt: nowRef.value, lastSeenAt: nowRef.value },
  ];
  const host: AssistantHost = {
    devices: () => devices,
    agents: () => [],
    call: opts?.hostCall ?? (async (_deviceId, method, params) => {
      if (method === "browser.act") {
        const op = (params as { op?: string })?.op;
        if (op === "spaces") return { ok: true, spaces: [] } as never;
        return { ok: true } as never;
      }
      return { ok: true } as never;
    }),
    toViewers: (frame) => frames.push(frame),
    log: () => {},
  };
  const asst = new Assistant({
    store,
    host,
    workspace,
    llm,
    sealer,
    now: () => nowRef.value,
    reminderTickMs: 60_000,
    scheduledRetry: {
      maxRetries: opts?.maxRetries ?? 2,
      backoffMs: opts?.backoffMs ?? [15, 25],
    },
  });
  asst.onNotice((notice) => notices.push(notice));
  return { store, workspace, asst, notices, frames };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitFor timed out");
}

afterEach(() => {
  setTimeZone("Asia/Shanghai");
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P0-A: Scheduled task timeout recovery, side-effect fence & priority-aware alerts", () => {
  test("P2 recurring briefing hitting read-only round-2 timeout preserves partial findings, retries in-place without skipping tomorrow, and recovers cleanly", async () => {
    setTimeZone("Asia/Shanghai");
    const dueMs = Date.parse("2026-12-29T21:30:00+08:00");
    const nowRef = { value: dueMs + 1_000 };
    let attempt = 0;
    let roundInAttempt = 0;

    const llm: Llm = async (_req: LlmRequest): Promise<LlmResult> => {
      if (attempt === 0) {
        if (roundInAttempt === 0) {
          roundInAttempt += 1;
          return {
            model: "test",
            stopReason: "tool_use",
            content: [{ type: "tool_use", id: "t1", name: "list_devices", input: {} }],
          };
        }
        if (roundInAttempt === 1) {
          roundInAttempt += 1;
          return {
            model: "test",
            stopReason: "tool_use",
            content: [{ type: "tool_use", id: "t2", name: "list_calendar_tasks", input: {} }],
          };
        }
        attempt += 1;
        roundInAttempt = 0;
        throw new Error("first_token_timeout");
      }
      // Retry attempt succeeds!
      attempt += 1;
      return {
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "今日晚报：全部服务运行稳定，已完成巡检。" }],
      };
    };

    const env = makeEnv(nowRef, llm, { maxRetries: 2, backoffMs: [35, 50] });
    try {
      const yesterdaySummary = "12/28 昨日晚报旧结论";
      const task: WorkspaceTask = {
        id: "evening-briefing-p2",
        title: "晚报",
        goal: "汇总今日项目与服务动态",
        dateKey: "2026-12-29",
        scheduledTime: "21:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p2",
        source: "manual",
        recurrence: { kind: "daily", times: ["21:30"] },
        trace: { executionResult: yesterdaySummary, messages: [] },
        createdAt: dueMs - 86_400_000,
        updatedAt: dueMs - 86_400_000,
      };
      env.workspace.upsertTask(task);

      const jobs = env.asst.tickCalendarTasks();
      assert.equal(jobs.length, 1);
      await Promise.all(jobs);

      // Immediately after attempt 1 timeout:
      // 1) Must NOT jump recurrence to tomorrow (still 2026-12-29 while retry is pending)
      // 2) Must NOT fire an `[紧急]` alert or noisy failure notice while auto-retry is pending
      // 3) Must record structured timed_out status + partial findings + failedStage without fabricating today's executionResult
      const afterAttempt1 = env.workspace.getTask(task.id)!.task;
      assert.equal(afterAttempt1.dateKey, "2026-12-29", "must not skip to tomorrow before retry runs");
      assert.equal(afterAttempt1.trace?.lastRunStatus, "timed_out");
      assert.equal(afterAttempt1.trace?.recoverable, true);
      assert.equal(afterAttempt1.trace?.retryCount, 1);
      assert.match(afterAttempt1.trace?.failedStage ?? "", /round_2_timeout/);
      assert.ok(afterAttempt1.trace?.partialSummary, "partial read-only findings must be retained");
      assert.equal(afterAttempt1.trace?.executionResult, yesterdaySummary, "must not overwrite executionResult with error");
      assert.equal(env.notices.length, 0, "transient read-only timeout with pending retry must not spam an alert");

      // Wait for bounded retry to fire and succeed
      await waitFor(() => env.workspace.getTask(task.id)?.task.trace?.lastRunStatus === "ok");

      const afterRecovery = env.workspace.getTask(task.id)!.task;
      assert.equal(afterRecovery.dateKey, "2026-12-30", "recurrence advances only after recovery completes");
      assert.equal(afterRecovery.trace?.lastRunStatus, "ok");
      assert.equal(afterRecovery.trace?.recoverable, false);
      assert.equal(afterRecovery.trace?.failedStage, undefined, "stale failedStage cleared on recovery");
      assert.match(afterRecovery.trace?.executionResult ?? "", /今日晚报/);
      assert.equal(env.notices.length, 1);
      assert.equal(env.notices[0]!.verdict, "ok");
      assert.equal(env.notices[0]!.urgent, undefined);
    } finally {
      env.asst.close();
      env.store.close();
    }
  });

  test("P2 recurring task exhausting all read-only retries emits ONE non-urgent notice with partial findings and advances schedule", async () => {
    setTimeZone("Asia/Shanghai");
    const dueMs = Date.parse("2026-12-29T21:30:00+08:00");
    const nowRef = { value: dueMs + 1_000 };
    let llmCalls = 0;

    const llm: Llm = async (): Promise<LlmResult> => {
      llmCalls += 1;
      if (llmCalls === 1) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [{ type: "tool_use", id: "r0", name: "list_devices", input: {} }],
        };
      }
      throw new Error("acp_stream_idle_timeout");
    };

    const env = makeEnv(nowRef, llm, { maxRetries: 1, backoffMs: [20] });
    try {
      env.workspace.upsertTask({
        id: "evening-exhaust-p2",
        title: "晚报",
        dateKey: "2026-12-29",
        scheduledTime: "21:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p2",
        source: "manual",
        recurrence: { kind: "daily", times: ["21:30"] },
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      const jobs = env.asst.tickCalendarTasks();
      await Promise.all(jobs);
      await waitFor(() => env.workspace.getTask("evening-exhaust-p2")?.task.dateKey === "2026-12-30");

      const finalTask = env.workspace.getTask("evening-exhaust-p2")!.task;
      assert.equal(finalTask.trace?.recoverable, false);
      assert.ok(finalTask.trace?.lastRunStatus === "timed_out" || finalTask.trace?.lastRunStatus === "partial");
      assert.equal(env.notices.length, 1, "must emit exactly one final notice after retry exhaustion");
      const n = env.notices[0]!;
      assert.equal(n.verdict, "failed");
      assert.equal(n.triageTier, 1, "P2 failure must stay Tier 1");
      assert.notEqual(n.urgent, true, "P2 failure must NEVER escalate to urgent");
      assert.doesNotMatch(n.body, /round_\d|请手动查看|已停止重试|timeout/i, "user-facing copy must stay natural without raw diagnostics");
    } finally {
      env.asst.close();
      env.store.close();
    }
  });

  test("Task that already performed a write side effect before timing out is marked unverified with ZERO automatic retries", async () => {
    setTimeZone("Asia/Shanghai");
    const dueMs = Date.parse("2026-12-29T21:30:00+08:00");
    const nowRef = { value: dueMs + 1_000 };
    let writeExecutions = 0;
    let calls = 0;

    const llm: Llm = async (): Promise<LlmResult> => {
      calls += 1;
      if (calls === 1) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [{
            type: "tool_use",
            id: "w1",
            name: "create_calendar_task",
            input: { title: "衍生写操作", date_key: "2026-12-30", priority: "p2" },
          }],
        };
      }
      throw new Error("first_token_timeout");
    };

    const env = makeEnv(nowRef, llm, {
      maxRetries: 2,
      backoffMs: [15, 25],
    });
    try {
      env.workspace.upsertTask({
        id: "write-then-timeout",
        title: "含写操作定时任务",
        dateKey: "2026-12-29",
        scheduledTime: "21:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p1",
        source: "manual",
        recurrence: { kind: "daily", times: ["21:30"] },
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      const jobs = env.asst.tickCalendarTasks();
      await Promise.all(jobs);
      // Wait well past retry backoff to prove ZERO retries fire.
      await new Promise((r) => setTimeout(r, 80));

      writeExecutions = env.workspace.listTasks().filter((e) => e.task.title === "衍生写操作").length;
      assert.equal(writeExecutions, 1, "write tool must execute exactly once and never be replayed");
      assert.equal(calls, 2, "must not re-invoke LLM for a retry after write side effect");

      const task = env.workspace.getTask("write-then-timeout")!.task;
      assert.equal(task.trace?.lastRunStatus, "unverified");
      assert.equal(task.trace?.recoverable, false);
      assert.match(task.trace?.failedStage ?? "", /unverified/);
      assert.equal(env.notices.length, 1);
      assert.notEqual(env.notices[0]!.urgent, true, "P1 unverified task must not escalate to urgent");
      assert.match(env.notices[0]!.body, /更改后意外中断|避免重复操作|没有自动重跑/);
      assert.doesNotMatch(env.notices[0]!.body, /round_\d|请手动查看|unverified/i);
    } finally {
      env.asst.close();
      env.store.close();
    }
  });

  test("P0 critical scheduled task failure legitimately escalates to urgent Tier 2", async () => {
    setTimeZone("Asia/Shanghai");
    const dueMs = Date.parse("2026-12-29T21:30:00+08:00");
    const nowRef = { value: dueMs + 1_000 };

    const llm: Llm = async (): Promise<LlmResult> => {
      throw new Error("fatal permission denied");
    };

    const env = makeEnv(nowRef, llm, { maxRetries: 0 });
    try {
      env.workspace.upsertTask({
        id: "critical-p0-check",
        title: "核心资金告警巡检",
        dateKey: "2026-12-29",
        scheduledTime: "21:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p0",
        source: "manual",
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      const jobs = env.asst.tickCalendarTasks();
      await Promise.all(jobs);

      assert.equal(env.notices.length, 1);
      assert.equal(env.notices[0]!.triageTier, 2);
      assert.equal(env.notices[0]!.urgent, true);
      const task = env.workspace.getTask("critical-p0-check")!.task;
      assert.equal(task.trace?.lastRunStatus, "failed");
      assert.equal(task.trace?.recoverable, false);
    } finally {
      env.asst.close();
      env.store.close();
    }
  });

  test("read-only vs write tool boundary (tabs sub-actions & browser_net body/clear), progress formatting & unsubstantive blocked wake", () => {
    assert.equal(isScheduledToolWrite("browser_act", { op: "spaces" }), false);
    assert.equal(isScheduledToolWrite("browser_act", { op: "snapshot" }), false);
    assert.equal(isScheduledToolWrite("browser_act", { op: "tabs", tabAction: "list" }), false);
    assert.equal(isScheduledToolWrite("browser_act", { op: "tabs", tabAction: "open" }), true);
    assert.equal(isScheduledToolWrite("browser_act", { op: "tabs", tabAction: "switch" }), true);
    assert.equal(isScheduledToolWrite("browser_act", { op: "tabs", tabAction: "close" }), true);
    assert.equal(isScheduledToolWrite("browser_net", { action: "list" }), false);
    assert.equal(isScheduledToolWrite("browser_net", { action: "body" }), false);
    assert.equal(isScheduledToolWrite("browser_net", { action: "clear" }), true);
    assert.equal(isScheduledToolWrite("browser_act", { op: "click" }), true);
    assert.equal(isScheduledToolWrite("create_calendar_task", {}), true);
    assert.equal(isScheduledToolWrite("list_devices", {}), false);

    // Stale executionResult must never masquerade as today's success when lastRunStatus !== "ok"
    const staleListLine = formatCalendarTaskListProgress({
      messages: [],
      executionResult: "昨日核对：服务正常",
      lastRunStatus: "timed_out",
      recoverable: true,
    });
    assert.match(staleListLine, /本次超时（待重试）/);
    assert.match(staleListLine, /上次成功进展：昨日核对：服务正常/);

    // New occurrence strips previous day's partialSummary/failedStage/retryCount while keeping messages & executionResult
    const nextTrace = prepareTaskTraceForNewOccurrence({
      messages: [{ id: "m1", role: "assistant", text: "history", ts: 1 }],
      executionResult: "昨日结论",
      lastRunStatus: "partial",
      partialSummary: "昨日部分成果",
      failedStage: "round_1_timeout",
      retryCount: 2,
      recoverable: false,
    });
    assert.equal(nextTrace?.partialSummary, undefined);
    assert.equal(nextTrace?.failedStage, undefined);
    assert.equal(nextTrace?.retryCount, undefined);
    assert.equal(nextTrace?.executionResult, "昨日结论");
    assert.equal(nextTrace?.messages.length, 1);

    const silentOut = resolveBlockedWakeOutcome({
      handle: "codex-worker-1",
      told: null,
      isErroredAgent: false,
      delegatedCompleted: false,
      hasExplicitBlockedWatcher: false,
      verdictTitle: { ok: "跑完了", running: "还在跑", progress: "有进展", decide: "等你", paused: "等恢复", stopped: "已停下", failed: "出错了" },
    });
    assert.equal(silentOut.silent, true, "blocked wake with no concrete decision must stay silent");

    const watchedOut = resolveBlockedWakeOutcome({
      handle: "codex-worker-1",
      told: null,
      isErroredAgent: false,
      delegatedCompleted: false,
      hasExplicitBlockedWatcher: true,
      verdictTitle: { ok: "跑完了", running: "还在跑", progress: "有进展", decide: "等你", paused: "等恢复", stopped: "已停下", failed: "出错了" },
    });
    assert.equal(watchedOut.silent, false);
    assert.equal(watchedOut.verdict, "paused");
    assert.equal(watchedOut.localOnly, true);
    assert.doesNotMatch(watchedOut.title, /codex-worker-1 · 等你/);
  });

  test("paused task never fires, inflight pause aborts write tool, capability-blocked web task marks failed, and empty recurring reply emits one terminal notice", async () => {
    setTimeZone("Asia/Shanghai");
    const dueMs = Date.parse("2026-12-29T21:30:00+08:00");
    const nowRef = { value: dueMs };
    let emptyCalls = 0;

    const llm: Llm = async (req: LlmRequest): Promise<LlmResult> => {
      const prompt = typeof req.messages[0]?.content === "string" ? req.messages[0].content : "";
      if (prompt.includes("无网页能力任务")) {
        return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "没有网页工具，今天无法查看，也没法完成。" }] };
      }
      if (prompt.includes("空回任务")) {
        emptyCalls += 1;
        return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "" }] };
      }
      return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "ok" }] };
    };

    const env = makeEnv(nowRef, llm, { maxRetries: 2, backoffMs: [15, 20] });
    try {
      // 1) Paused recurring task must NOT fire on tick
      env.workspace.upsertTask({
        id: "paused-task",
        title: "已暂停任务",
        dateKey: "2026-12-29",
        scheduledTime: "21:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p2",
        source: "manual",
        recurrence: { kind: "daily", times: ["21:30"], paused: true },
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      // 2) Web task without browser/webfetch plugins reporting cannot execute must NOT be marked ok
      env.workspace.upsertTask({
        id: "no-web-cap",
        title: "无网页能力任务",
        goal: "查阅公开网页快讯",
        sourceUrl: "https://pocket.example.com/news",
        dateKey: "2026-12-29",
        scheduledTime: "21:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p2",
        source: "manual",
        recurrence: { kind: "daily", times: ["21:30"] },
        trace: { messages: [], executionResult: "昨日结论" },
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      // 3) Recurring empty reply must emit exactly 1 terminal notice after retries exhaust
      env.workspace.upsertTask({
        id: "empty-rec",
        title: "空回任务",
        dateKey: "2026-12-29",
        scheduledTime: "21:30",
        triggerAssistant: true,
        status: "todo",
        priority: "p2",
        source: "manual",
        recurrence: { kind: "daily", times: ["21:30"] },
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      });

      const jobs = env.asst.tickCalendarTasks();
      assert.equal(jobs.length, 2, "paused task must be skipped");
      await Promise.all(jobs);
      await waitFor(() => env.workspace.getTask("empty-rec")?.task.dateKey === "2026-12-30");

      const webAfter = env.workspace.getTask("no-web-cap")!.task;
      assert.equal(webAfter.trace?.lastRunStatus, "failed");
      assert.equal(webAfter.trace?.executionResult, "昨日结论");

      const emptyNotices = env.notices.filter((n) => n.taskId === "empty-rec");
      assert.equal(emptyCalls, 3);
      assert.equal(emptyNotices.length, 1, "recurring empty reply must emit exactly one terminal notice");
    } finally {
      env.asst.close();
      env.store.close();
    }
  });
});
