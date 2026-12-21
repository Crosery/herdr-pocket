/**
 * Permanent P0 Relay Regression Suite (Track 13 — P0-4 & P1-3):
 * - Verifies `POST /v1/host/tasks` preserves `existing.executor` across updates omitting `executor`
 *   and NEVER persists contradictory `{ executor: "human", triggerAssistant: true }`.
 * - Verifies `tickCalendarTasks()` NEVER fires LLM or writes watermarks for `executor: "human"`
 *   tasks (even if `triggerAssistant: true` is stored) OR legacy human work-block ranges (`T24 14:00-16:00`),
 *   while continuing to fire legitimate assistant scheduled tasks deterministically.
 * - Verifies LLM tools (`create_calendar_task` / `update_calendar_task`) refuse contradictory
 *   `{ executor: "human", triggerAssistant: true }` state.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { HOST_TASKS_PATH, type WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmResult } from "../src/assistant/llm.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const CLEANUP_MAX_RETRIES = 10;
const CLEANUP_RETRY_DELAY_MS = 80;

describe("P0 Track 13 Relay: HostTasks Executor Preservation, Zero Contradictory State & tickCalendarTasks Human Guard", () => {
  test("POST /v1/host/tasks preserves existing.executor when omitted and enforces executor='human' => triggerAssistant=false", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "relay-t13-host-tasks-"));
    const dbPath = join(dir, "relay.db");
    const relay = new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    });

    const host = relay.store.createDevice({ kind: "host", name: "dev-mac" });
    const post = async (body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${HOST_TASKS_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as any };
    };

    // 1. Human task with scheduledTime (default wake omitted AND explicit wake:true) MUST force triggerAssistant: false
    const humanDefault = await post({
      id: "hrp-human-1",
      title: "T24 Tier1进度与防盗链",
      dateKey: "2026-12-21",
      scheduledTime: "14:00",
      executor: "human",
    });
    assert.equal(humanDefault.status, 200);
    assert.equal(humanDefault.body.task.executor, "human");
    assert.equal(humanDefault.body.task.triggerAssistant, false);

    const humanForced = await post({
      id: "hrp-human-2",
      title: "人工排期不可矛盾唤醒",
      dateKey: "2026-12-21",
      scheduledTime: "15:00",
      executor: "human",
      triggerAssistant: true,
    });
    assert.equal(humanForced.status, 200);
    assert.equal(humanForced.body.task.executor, "human");
    assert.equal(humanForced.body.task.triggerAssistant, false);

    // 2. Assistant task updated WITHOUT re-sending executor MUST preserve existing.executor === "assistant"
    const asstCreate = await post({
      id: "hrp-asst-1",
      title: "晨报巡检",
      dateKey: "2026-12-21",
      scheduledTime: "08:30",
      executor: "assistant",
      triggerAssistant: true,
    });
    assert.equal(asstCreate.status, 200);
    assert.equal(asstCreate.body.task.executor, "assistant");
    assert.equal(asstCreate.body.task.triggerAssistant, true);

    const asstUpdate = await post({
      id: "hrp-asst-1",
      title: "晨报巡检（补充目标）",
      dateKey: "2026-12-21",
      scheduledTime: "08:30",
      goal: "新增关键指标",
    });
    assert.equal(asstUpdate.status, 200);
    assert.equal(asstUpdate.body.task.executor, "assistant", "updating host task without executor must preserve existing executor");
    assert.equal(asstUpdate.body.task.triggerAssistant, true);

    // 3. Human task updated WITHOUT re-sending executor MUST preserve existing.executor === "human" AND triggerAssistant === false
    const humanUpdate = await post({
      id: "hrp-human-1",
      title: "T24 Tier1进度与防盗链（改时间）",
      dateKey: "2026-12-21",
      scheduledTime: "14:30",
    });
    assert.equal(humanUpdate.status, 200);
    assert.equal(humanUpdate.body.task.executor, "human");
    assert.equal(humanUpdate.body.task.triggerAssistant, false);
  });

  test("tickCalendarTasks skips explicit executor='human' and legacy T24 work-block ranges while firing assistant scheduled tasks", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "relay-t13-tick-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    const dueMs = Date.parse("2026-12-21T14:00:00+08:00");
    let llmCalls = 0;
    const firedPrompts: string[] = [];

    const llm: Llm = async (req): Promise<LlmResult> => {
      llmCalls += 1;
      firedPrompts.push(JSON.stringify(req.messages));
      return {
        model: "test",
        stopReason: "end_turn",
        content: [{ type: "text", text: "巡检已完成，无异常。" }],
      };
    };

    const asst = new Assistant({
      store,
      workspace,
      llm,
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => dueMs,
      host: {
        devices: () => [],
        agents: () => [],
        call: async () => assert.fail("unexpected rpc"),
        toViewers: () => {},
        log: () => {},
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    });

    const base = { dateKey: "2026-12-21", status: "todo" as const, priority: "p1" as const, createdAt: dueMs - 60_000, updatedAt: dueMs - 60_000 };

    // Case 1: Explicit executor="human" even with legacy/rogue triggerAssistant=true -> MUST NOT fire!
    const explicitHuman: WorkspaceTask = {
      ...base,
      id: "tick-explicit-human",
      title: "显式人类任务禁止唤醒",
      scheduledTime: "14:00",
      triggerAt: dueMs,
      triggerAssistant: true,
      executor: "human",
      source: "manual",
    };
    // Case 2: Legacy production T24 work-block range (14:00-16:00, triggerAssistant=true, executor=undefined) -> MUST NOT fire!
    const legacyT24: WorkspaceTask = {
      ...base,
      id: "tick-legacy-t24",
      title: "T24 Tier1进度与防盗链",
      scheduledTime: "14:00-16:00",
      triggerAt: dueMs,
      triggerAssistant: true,
      source: "manual",
    };
    // Case 3: Legitimate assistant scheduled task -> MUST fire once!
    const assistantTask: WorkspaceTask = {
      ...base,
      id: "tick-assistant-ok",
      title: "助理巡检任务",
      scheduledTime: "14:00",
      triggerAt: dueMs,
      triggerAssistant: true,
      executor: "assistant",
      source: "assistant",
    };

    workspace.upsertTask(explicitHuman);
    workspace.upsertTask(legacyT24);
    workspace.upsertTask(assistantTask);

    const jobs = asst.tickCalendarTasks();
    assert.equal(jobs.length, 1, "only assistant-owned task may trigger");
    await Promise.all(jobs);

    assert.equal(llmCalls, 1);
    assert.match(firedPrompts[0]!, /助理巡检任务/);
    assert.equal(workspace.getTask("tick-explicit-human")?.task.lastTriggeredAt, undefined);
    assert.equal(workspace.getTask("tick-legacy-t24")?.task.lastTriggeredAt, undefined);
    assert.equal(workspace.getTask("tick-assistant-ok")?.task.lastTriggeredAt, dueMs);
  });

  test("create_calendar_task and update_calendar_task never persist contradictory { executor: 'human', triggerAssistant: true }", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "relay-t13-tools-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    const now = Date.parse("2026-12-21T08:00:00+08:00");
    let step = 0;

    const llm: Llm = async (): Promise<LlmResult> => {
      step += 1;
      if (step === 1) {
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "create_calendar_task",
              input: {
                title: "人工处理工单",
                date_key: "2026-12-21",
                scheduled_time: "14:00",
                executor: "human",
                trigger_assistant: true,
              },
            },
          ],
        };
      }
      if (step === 2) {
        const createdId = workspace.listTasks()[0]!.task.id;
        return {
          model: "test",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "t2",
              name: "update_calendar_task",
              input: {
                id: createdId,
                executor: "human",
                trigger_assistant: true,
              },
            },
          ],
        };
      }
      return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "已记录为人工日程。" }] };
    };

    const asst = new Assistant({
      store,
      workspace,
      llm,
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => now,
      host: {
        devices: () => [],
        agents: () => [],
        call: async () => assert.fail("unexpected rpc"),
        toViewers: () => {},
        log: () => {},
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    });

    asst.say("记一下今天14点我要处理工单", { id: "v1", name: "Mac" });
    await new Promise((r) => setTimeout(r, 80));

    const tasks = workspace.listTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.task.executor, "human");
    assert.equal(tasks[0]!.task.triggerAssistant, false, "executor='human' must never persist triggerAssistant=true");
  });
});
