import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, ConvEvent, Device, ServerFrame, WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant, type AssistantOptions } from "../src/assistant/assistant.ts";
import type { EventInput } from "../src/eventlog.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { LlmError, makeLlm, type Llm, type LlmRequest } from "../src/assistant/llm.ts";
import { SideAssistant } from "../src/assistant/sideAssistant.ts";
import { parseWakeWithMemories } from "../src/assistant/speech.ts";
import {
  evaluateOneOffCalendarTriggerCompletion,
  extractBracketTags,
  extractTaskCodes,
  isRecurringWorkspaceTask,
  matchConversationalTaskCompletions,
  matchOpenTasksForAgentCompletion,
} from "../src/assistant/taskCompletion.ts";
import { Store } from "../src/store.ts";

function makeTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "pocket-v0341-task-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "secret.key"));
  const workspace = store.workspace(sealer);
  const memoryMesh = store.memoryMesh(sealer);
  return {
    dir,
    sealer,
    store,
    workspace,
    memoryMesh,
    cleanup() {
      try {
        store.close();
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function mkTask(overrides: Partial<WorkspaceTask> & { id: string; title: string }): WorkspaceTask {
  return {
    dateKey: "2026-12-17",
    status: "todo",
    priority: "p1",
    source: "manual",
    createdAt: 1_766_000_000_000,
    updatedAt: 1_766_000_000_000,
    ...overrides,
  };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("v0.3.41 Track 3: Task Completion Matcher, Wake Parser, LLM 404 Circuit-Breaker & SideAssistant", () => {
  test("extractTaskCodes & extractBracketTags parse T-codes and Y-codes without false-matching versions or models", () => {
    assert.deepEqual(extractTaskCodes("T01 首店开业与包体对齐 + [Y-04] 移除首页搜索栏上的语音按钮"), ["T01", "Y-04"]);
    assert.deepEqual(extractTaskCodes("发版 v0.3.41 用 gpt-6.1-terra 跑 1080p 测试"), []);
    assert.deepEqual(extractBracketTags("[自助酒馆] [Y-04] 首店包体对齐 [AI工具链]"), ["自助酒馆", "AI工具链"]);
  });

  test("parseWakeWithMemories parses ---task-done ids cleanly alongside ---memory", () => {
    const raw = [
      "成了",
      "首页搜索栏语音按钮已彻底移除并通过验证。",
      "---",
      "- 删除了 HomeSearchBar 语音入口与无用图标引用",
      "- 单测全部通过",
      "---task-done",
      "taproom-20261218-y04",
      "---memory",
      '{"fact":"首页搜索栏已统一移除语音按钮","category":"project","temporalKind":"current_state","topicKey":"project:taproom-search"}',
    ].join("\n");
    const parsed = parseWakeWithMemories(raw);
    assert.equal(parsed.verdict, "ok");
    assert.match(parsed.say, /语音按钮/);
    assert.deepEqual(parsed.taskDoneIds, ["taproom-20261218-y04"]);
    assert.equal(parsed.memories.length, 1);
    assert.doesNotMatch(parsed.details, /taproom-20261218-y04/);
  });

  test("matchOpenTasksForAgentCompletion resolves assigned, code-matched, and semantic tasks while blocking non-ok, recurring, negated, and ambiguous tasks", () => {
    const tasks: WorkspaceTask[] = [
      mkTask({
        id: "t-y04",
        title: "[Y-04] 移除首页搜索栏上的语音按钮",
        goal: "[自助酒馆] 删除首页顶部搜索栏麦克风按钮并通过回归测试",
      }),
      mkTask({
        id: "t-t40",
        title: "T40 Herdr Pocket分支收口",
        goal: "[AI工具链] Herdr Pocket v0.3.41 闪烁修复与任务划掉闭环",
      }),
      mkTask({
        id: "t-dup-1",
        title: "整理周报",
      }),
      mkTask({
        id: "t-dup-2",
        title: "整理周报",
      }),
      mkTask({
        id: "t-recur",
        title: "每日早间待办与项目速览",
        recurrence: { kind: "daily" },
      }),
    ];

    // 1) Code match [Y-04] with verdict === "ok"
    const hitCode = matchOpenTasksForAgentCompletion(tasks, {
      verdict: "ok",
      agentKey: "mac/hc:tap1",
      spaceName: "自助酒馆",
      agentTitle: "taproom-ui",
      askedText: "帮我把 Y-04 首页搜索栏上的语音按钮移除掉",
      saidText: "已经移除首页搜索栏语音按钮并跑通全部测试。",
      wakeSummary: "首页搜索栏语音按钮已移除。",
    });
    assert.deepEqual(hitCode.map((m) => m.task.id), ["t-y04"]);

    // 2) Non-ok verdict ("progress" / "failed" / "decide") NEVER strikes off
    for (const verdict of ["progress", "running", "decide", "paused", "failed", "stopped", "skip"] as const) {
      const none = matchOpenTasksForAgentCompletion(tasks, {
        verdict,
        agentKey: "mac/hc:tap1",
        askedText: "帮我把 Y-04 首页搜索栏上的语音按钮移除掉",
        wakeSummary: "Y-04 还在推进中",
      });
      assert.equal(none.length, 0, `verdict=${verdict} must never mark task done`);
    }

    // 3) Recurring task NEVER strikes off even if explicitly named
    assert.equal(
      matchOpenTasksForAgentCompletion(tasks, {
        verdict: "ok",
        agentKey: "mac/hc:1",
        askedText: "每日早间待办与项目速览",
        wakeSummary: "每日早间待办与项目速览已生成。",
        explicitDoneTaskIds: ["t-recur"],
      }).length,
      0,
    );

    // 4) Ambiguous duplicate title NEVER guesses
    assert.equal(
      matchOpenTasksForAgentCompletion(tasks, {
        verdict: "ok",
        agentKey: "mac/hc:2",
        askedText: "整理周报",
        wakeSummary: "整理周报做完了。",
      }).length,
      0,
    );

    // 5) Project bracket fence prevents cross-project false match
    assert.equal(
      matchOpenTasksForAgentCompletion(tasks, {
        verdict: "ok",
        agentKey: "mac/hc:guitar",
        spaceName: "智能吉他",
        askedText: "移除搜索栏上的语音按钮",
        wakeSummary: "搜索栏语音按钮已移除。",
      }).length,
      0,
    );
  });

  test("evaluateOneOffCalendarTriggerCompletion completes one-off briefings while keeping recurring and blocked gates open", () => {
    const oneOff = mkTask({
      id: "task-morning",
      title: "每日早间待办与项目速览",
      dateKey: "2026-12-16",
      scheduledTime: "09:30",
      triggerAssistant: true,
    });
    assert.equal(
      evaluateOneOffCalendarTriggerCompletion(oneOff, "12月16日早间速览：当前无阻塞会话，今日重点推进首店收口。").shouldMarkDone,
      true,
    );
    assert.equal(
      evaluateOneOffCalendarTriggerCompletion(
        oneOff,
        "核查结论：由于缺少真机回归证据，当前还不能算完成，需补齐截图后再验收。",
      ).shouldMarkDone,
      false,
    );
    const recurring = mkTask({
      ...oneOff,
      id: "task-recurring",
      recurrence: { kind: "daily" },
    });
    assert.equal(
      evaluateOneOffCalendarTriggerCompletion(recurring, "12月16日早间速览已完成。").shouldMarkDone,
      false,
    );
  });

  test("matchConversationalTaskCompletions supports multi-code & core-title strike-off with zero false positives on questions/negations", () => {
    const tasks: WorkspaceTask[] = [
      mkTask({ id: "t1", title: "T01 首店开业与包体对齐" }),
      mkTask({ id: "t2", title: "[Y-04] 移除首页搜索栏上的语音按钮" }),
      mkTask({ id: "t3", title: "整理网关超时埋点报告" }),
    ];

    assert.deepEqual(
      matchConversationalTaskCompletions(tasks, "T01 和 Y-04 都已经做完上线了，帮我划掉").map((t) => t.id),
      ["t1", "t2"],
    );
    assert.deepEqual(
      matchConversationalTaskCompletions(tasks, "移除首页搜索栏上的语音按钮已经搞定了").map((t) => t.id),
      ["t2"],
    );
    // Negations and questions must return []
    assert.deepEqual(matchConversationalTaskCompletions(tasks, "T01 做完了吗？"), []);
    assert.deepEqual(matchConversationalTaskCompletions(tasks, "T01 还没做完，先别划掉"), []);
    assert.deepEqual(matchConversationalTaskCompletions(tasks, "如果 Y-04 搞定了告诉我"), []);
  });

  test("makeLlm cools down HTTP 404 model_not_found targets immediately so dead fallback models are skipped on subsequent turns", async () => {
    const calls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("dead-host")) {
        return new Response(
          JSON.stringify({ error: { message: 'magpie knows no model "k3.1-pro-highspeed"', type: "invalid_request_error" } }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      }
      const sse = [
        'data: {"choices":[{"delta":{"content":"好"},"finish_reason":null}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    try {
      const llm = makeLlm({
        targets: [
          { provider: "dead", protocol: "openai", baseUrl: "http://dead-host/v1", apiKey: "k", model: "k3.1-pro-highspeed" },
          { provider: "live", protocol: "openai", baseUrl: "http://live-host/v1", apiKey: "k", model: "gpt-6.1-terra" },
        ],
      });
      const r1 = await llm({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
      assert.equal(r1.model, "gpt-6.1-terra");
      assert.equal(calls.filter((u) => u.includes("dead-host")).length, 1);

      // Second call within cooldown window MUST skip dead-host completely!
      const r2 = await llm({ system: "s", messages: [{ role: "user", content: "hi again" }], tools: [] });
      assert.equal(r2.model, "gpt-6.1-terra");
      assert.equal(calls.filter((u) => u.includes("dead-host")).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("SideAssistant strikes off tasks from code-referenced owner chat, verified agent_notice, and deterministic fallback on 404 model failure", async () => {
    const env = makeTempWorkspace();
    try {
      env.workspace.upsertTask(mkTask({ id: "t-01", title: "T01 首店开业与包体对齐" }));
      env.workspace.upsertTask(mkTask({ id: "t-y04", title: "[Y-04] 移除首页搜索栏上的语音按钮" }));

      // 1) Even if side.model fails with HTTP 404, unambiguous owner completion still strikes off T01 deterministically!
      const failingSide = new SideAssistant({
        memoryMesh: env.memoryMesh,
        workspace: env.workspace,
        debounceMs: 0,
        llm: async () => {
          throw new LlmError('HTTP 404 {"error":{"message":"magpie knows no model"}}');
        },
      });
      const audit1 = await failingSide.enqueue({
        sourceKind: "user_chat",
        dedupKey: "chat-t01-done",
        speaker: "owner",
        text: "T01 已经做完了，帮我划掉",
        replied: true,
        reply: "好，已记录。",
      });
      assert.equal(env.workspace.getTask("t-01")?.task.status, "done");
      assert.equal(audit1.calendarOps.some((op) => op.taskId === "t-01"), true);

      // 2) Verified agent_notice ("· 成了") strikes off [Y-04] without throwing untrusted-calendar-source
      const audit2 = await failingSide.enqueue({
        sourceKind: "agent_notice",
        dedupKey: "notice-y04-done",
        speaker: "system",
        sourceAgentKey: "mac/hc:tap",
        alreadySurfaced: true,
        text: "taproom · 成了\n[Y-04] 移除首页搜索栏上的语音按钮已完成并通过全部单测。",
      });
      assert.equal(env.workspace.getTask("t-y04")?.task.status, "done");
      assert.equal(audit2.calendarOps.some((op) => op.taskId === "t-y04"), true);
    } finally {
      env.cleanup();
    }
  });

  test("Assistant end-to-end: agent onStopped(ok) auto-completes open task, one-off calendar trigger marks done, and snapshot surfaces overdue/backlog open tasks", async () => {
    const env = makeTempWorkspace();
    try {
      let nowMs = Date.parse("2026-12-18T10:00:00+08:00");
      const broadcasts: Array<{ type: string; version?: number }> = [];
      const telemetry: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
      const agent: Agent = {
        key: "mac/hc:t40",
        deviceId: "mac",
        localId: "hc:t40",
        harness: "codex",
        sessionKey: "codex:s-t40",
        title: "herdr-pocket",
        cwd: "/Users/crosery/work_file/herdr-pocket",
        source: "herdr",
        isShell: false,
        status: "working",
        statusSince: nowMs - 30_000,
        updatedAt: nowMs - 30_000,
      };
      const devices: Device[] = [{ id: "mac", name: "MacBook", kind: "host", online: true, createdAt: nowMs, lastSeenAt: nowMs }];
      const sessionEvents: ConvEvent[] = [
        { id: "e1", session: "codex:s-t40", kind: "user_message", text: "请把 T40 Herdr Pocket分支收口 并补齐测试", ts: nowMs - 25_000 },
        { id: "e2", session: "codex:s-t40", kind: "assistant_message", text: "已完成 T40 Herdr Pocket分支收口，所有测试均通过。", ts: nowMs - 2_000 },
      ];

      env.workspace.upsertTask(
        mkTask({
          id: "task-t40",
          title: "T40 Herdr Pocket分支收口",
          dateKey: "2026-12-16",
          goal: "[AI工具链] Herdr Pocket 分支合并与测试收口",
        }),
      );
      env.workspace.upsertTask(
        mkTask({
          id: "task-oneoff-brief",
          title: "午间构建健康度巡检",
          dateKey: "2026-12-18",
          scheduledTime: "09:55",
          triggerAt: nowMs - 1_000,
          triggerAssistant: true,
        }),
      );

      let lastSystemPrompt = "";
      const fakeLlm: Llm = async (req: LlmRequest) => {
        lastSystemPrompt = req.system;
        const userText = typeof req.messages[0]?.content === "string" ? req.messages[0].content : "";
        if (req.system.includes("刚停下来") || userText.includes("T40")) {
          return {
            model: "gpt-6.1-terra",
            stopReason: "end_turn",
            content: [
              {
                type: "text",
                text: "成了\nT40 Herdr Pocket 分支已完成合并与测试收口。\n---\n- 分支合并完成\n- 回归测试全部通过\n---task-done\ntask-t40",
              },
            ],
          };
        }
        return {
          model: "gpt-6.1-terra",
          stopReason: "end_turn",
          content: [{ type: "text", text: "午间构建健康度巡检已完成：主干 CI 全绿，无异常阻塞。" }],
        };
      };

      let liveAgents: Agent[] = [{ ...agent }];
      const host: AssistantOptions["host"] = {
        devices: () => devices,
        agents: () => liveAgents,
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events: sessionEvents, total: sessionEvents.length };
          if (method === "terminal.read") return { text: "" };
          return {};
        }) as AssistantOptions["host"]["call"],
        toViewers: (msg: ServerFrame) => {
          broadcasts.push(msg as { type: string; version?: number });
        },
        log: () => {},
        event: (e: EventInput) => {
          telemetry.push({ kind: e.kind, msg: e.msg, ...(e.data ? { data: e.data } : {}) });
        },
      };

      const assistant = new Assistant({
        store: env.store,
        workspace: env.workspace,
        host,
        llm: fakeLlm,
        now: () => nowMs,
        doneDelayMs: 10,
        minTurnMs: 10,
      });

      try {
        // Trigger agent working -> done transition
        assistant.onAgents("mac", liveAgents);
        nowMs += 60_000;
        liveAgents = [{ ...agent, status: "done", statusSince: nowMs }];
        assistant.onAgents("mac", liveAgents);
        await new Promise((r) => setTimeout(r, 80));

        const afterWake = env.workspace.getTask("task-t40")?.task;
        assert.equal(afterWake?.status, "done", "open task T40 must be automatically marked done when agent wake verdict is ok");
        assert.match(afterWake?.trace?.executionResult ?? "", /T40/);
        assert.equal(telemetry.some((e) => e.kind === "task.auto_complete"), true);
        assert.equal(broadcasts.some((b) => b.type === "assistant_workspace"), true);

        // Add a backlog open task and verify foreground snapshot includes overdue/backlog open tasks
        env.workspace.upsertTask(
          mkTask({
            id: "task-backlog-1",
            title: "T01 首店开业与包体对齐",
            dateKey: "backlog",
          }),
        );

        // Trigger due one-off calendar task
        await Promise.all(assistant.tickCalendarTasks());
        const afterCal = env.workspace.getTask("task-oneoff-brief")?.task;
        assert.equal(afterCal?.status, "done", "completed non-recurring one-off scheduled task must transition to done");
        // Trigger foreground answer once so lastSystemPrompt captures the updated open-task snapshot including backlog
        assistant.say("帮我看下还有什么待办");
        await new Promise((r) => setTimeout(r, 40));
        assert.match(lastSystemPrompt, /T01 首店开业与包体对齐/, "backendBoard snapshot must expose backlog/overdue open tasks");
      } finally {
        assistant.close();
      }
    } finally {
      env.cleanup();
    }
  });

  test("300-run seeded PBT: task completion engine maintains 100% zero-false-positive safety across non-ok verdicts, recurrences, negations, questions, and duplicate-title collisions", () => {
    const rand = mulberry32(20261218);
    const codes = ["T01", "T09", "T40", "Y-02", "Y-04", "Y-06", "BUG-17"];
    const titles = [
      "首店开业与包体对齐",
      "移除首页搜索栏上的语音按钮",
      "网关超时熔断与日志埋点",
      "液态玻璃顶部切换胶囊",
      "桌面端蓝色背景闪烁治理",
      "定时巡检结果自动归档",
    ];
    const nonOkVerdicts = ["progress", "running", "decide", "paused", "failed", "stopped", "skip"] as const;
    const negTemplates = [
      (c: string) => `${c} 还没做完，继续跟进`,
      (c: string) => `${c} 做完了吗？`,
      (c: string) => `先别划掉 ${c}，还有个问题`,
      (c: string) => `如果 ${c} 完成了再通知我`,
      (c: string) => `${c} 尚未完成验收`,
    ];
    const posTemplates = [
      (c: string) => `${c} 已经做完了，帮我划掉`,
      (c: string) => `${c} 已经合并上线，搞定了`,
      (c: string) => `把 ${c} 标记完成吧，测试都过了`,
    ];

    for (let run = 0; run < 300; run += 1) {
      const code = codes[Math.floor(rand() * codes.length)]!;
      const baseTitle = titles[Math.floor(rand() * titles.length)]!;
      const isRecurring = rand() < 0.25;
      const hasDuplicate = !isRecurring && rand() < 0.2;

      const primary = mkTask({
        id: `pbt-${run}-a`,
        title: hasDuplicate ? baseTitle : `${code} ${baseTitle}`,
        ...(isRecurring ? { recurrence: { kind: "daily" as const } } : {}),
      });
      const list: WorkspaceTask[] = [primary];
      if (hasDuplicate) {
        list.push(mkTask({ id: `pbt-${run}-b`, title: baseTitle }));
      }

      // Invariant 1: Any non-ok verdict NEVER completes any task
      const badVerdict = nonOkVerdicts[Math.floor(rand() * nonOkVerdicts.length)]!;
      assert.equal(
        matchOpenTasksForAgentCompletion(list, {
          verdict: badVerdict,
          agentKey: "dev/hc:1",
          askedText: primary.title,
          wakeSummary: `${primary.title} 已完成`,
          explicitDoneTaskIds: [primary.id],
        }).length,
        0,
      );

      // Invariant 2: Recurring tasks NEVER auto-complete
      if (isRecurring) {
        assert.equal(
          matchOpenTasksForAgentCompletion(list, {
            verdict: "ok",
            agentKey: "dev/hc:1",
            askedText: primary.title,
            wakeSummary: `${primary.title} 已完成`,
            explicitDoneTaskIds: [primary.id],
          }).length,
          0,
        );
      }

      // Invariant 3: Ambiguous duplicate titles without distinct ID/assignment NEVER guess
      if (hasDuplicate) {
        assert.equal(
          matchConversationalTaskCompletions(list, `${baseTitle} 已经做完了`).length,
          0,
        );
      }

      // Invariant 4: Negated / interrogative / conditional utterances NEVER complete
      const negText = negTemplates[Math.floor(rand() * negTemplates.length)]!(code);
      assert.equal(matchConversationalTaskCompletions(list, negText).length, 0);

      // Invariant 5: Unambiguous non-recurring code completion ALWAYS resolves to exact task
      if (!isRecurring && !hasDuplicate) {
        const posText = posTemplates[Math.floor(rand() * posTemplates.length)]!(code);
        const hits = matchConversationalTaskCompletions(list, posText);
        assert.deepEqual(hits.map((h) => h.id), [primary.id]);
      }
    }
  });
});
