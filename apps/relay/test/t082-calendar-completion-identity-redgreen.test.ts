import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, ConvEvent, Device, ServerFrame, WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { matchOpenTasksForAgentCompletion } from "../src/assistant/taskCompletion.ts";
import { Store } from "../src/store.ts";

const BASE_NOW = Date.parse("2026-12-30T11:00:00+08:00");

function mkTask(overrides: Partial<WorkspaceTask> & { id: string; title: string }): WorkspaceTask {
  return {
    dateKey: "2026-12-30",
    status: "todo",
    priority: "p1",
    source: "manual",
    createdAt: BASE_NOW - 60_000,
    updatedAt: BASE_NOW - 60_000,
    ...overrides,
  };
}

function mkAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  const localId = overrides.localId ?? overrides.key.split(":")[1] ?? "t1";
  return {
    source: "hc",
    localId,
    harness: "codex",
    title: "默认会话",
    status: "idle",
    isShell: false,
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

function mkEv(
  id: string,
  session: string,
  ts: number,
  kind: "user_message" | "assistant_message",
  text: string,
): ConvEvent {
  return { id, session, ts, kind, text };
}

function makeHarness(opts: {
  devices: Device[];
  initialAgents: Agent[];
  eventsByAgent: Map<string, ConvEvent[]>;
  llm?: Llm;
  now?: () => number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-t082-rg-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "secret.key"));
  const workspace = store.workspace(sealer);
  const memoryMesh = store.memoryMesh(sealer);
  let liveAgents = [...opts.initialAgents];
  const viewerFrames: ServerFrame[] = [];

  const host: AssistantHost = {
    devices: () => opts.devices,
    agents: () => liveAgents,
    call: async (_deviceId, method, params) => {
      if (method === "session.events") {
        const key = String((params as { agent?: string })?.agent ?? "");
        return { events: opts.eventsByAgent.get(key) ?? [] } as never;
      }
      if (method === "terminal.read") {
        return { text: "" } as never;
      }
      return {} as never;
    },
    toViewers: (frame) => {
      viewerFrames.push(frame);
    },
    log: () => {},
    event: () => {},
  };

  const assistant = new Assistant({
    store,
    workspace,
    memoryMesh,
    host,
    llm: opts.llm,
    now: opts.now ?? (() => BASE_NOW),
    doneDelayMs: 5,
    minTurnMs: 0,
    deskTurnMs: 0,
  });

  return {
    assistant,
    workspace,
    viewerFrames,
    setAgents(next: Agent[]) {
      liveAgents = [...next];
    },
    cleanup() {
      assistant.close();
      try {
        store.close();
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("T-082 Real-Entry-Point Red->Green: Assistant + WorkspaceStore + taskCompletion", () => {
  test("Case 1 (Path A: onStopped -> woken.md -> Tier-1 explicitDoneTaskIds): home-mac in same-name space must NOT see or strike office-mac task", async () => {
    const devices: Device[] = [
      { id: "office-mac", name: "公司 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
      { id: "home-mac", name: "家里 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
    ];
    const officeAgent = mkAgent({
      key: "office-mac/hc:t1",
      deviceId: "office-mac",
      where: "VOD开发 / 主窗口",
      spaceId: "sp_office_vod",
      tabId: "tb_office_1",
      sessionKey: "codex:office-1",
      status: "idle",
    });
    const homeWorking = mkAgent({
      key: "home-mac/hc:t9",
      deviceId: "home-mac",
      where: "VOD开发 / 终端九",
      spaceId: "sp_home_vod",
      tabId: "tb_home_9",
      sessionKey: "codex:home-9",
      status: "working",
      updatedAt: BASE_NOW - 10_000,
    });
    const homeDone = { ...homeWorking, status: "done" as const, updatedAt: BASE_NOW };

    const seenWakePrompts: string[] = [];
    const llm: Llm = async (req: LlmRequest): Promise<LlmResult> => {
      const prompt = req.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      seenWakePrompts.push(prompt);
      // Even if a wake LLM misbehaves and echoes office-mac's task ID in ---task-done, Tier-1 must block it!
      return {
        model: "stub-wake",
        stopReason: "end_turn",
        content: [
          {
            type: "text",
            text: "成了\n本地分支验证完成，全部单测通过。\n---task-done\n- task-office-tier1",
          },
        ],
      };
    };

    const eventsByAgent = new Map<string, ConvEvent[]>([
      [
        "home-mac/hc:t9",
        [
          mkEv("e1", "codex:home-9", BASE_NOW - 5_000, "user_message", "验证本地播放器分支"),
          mkEv("e2", "codex:home-9", BASE_NOW - 1_000, "assistant_message", "本地播放器音频卡顿分支已完成并跑通单测。"),
        ],
      ],
    ]);

    const h = makeHarness({ devices, initialAgents: [officeAgent, homeWorking], eventsByAgent, llm });
    try {
      h.workspace.upsertTask(
        mkTask({
          id: "task-office-tier1",
          title: "修复播放器音频卡顿",
          spaceKey: "VOD开发",
          assigneeAgentKey: "office-mac/hc:t1",
        }),
      );

      h.assistant.onAgents("office-mac", [officeAgent]);
      h.assistant.onAgents("home-mac", [homeWorking]);
      h.setAgents([officeAgent, homeDone]);
      h.assistant.onAgents("home-mac", [homeDone]);

      // Wait for real doneDelayMs timer + wake completion.
      await new Promise((r) => setTimeout(r, 80));

      assert.ok(seenWakePrompts.length >= 1, "wake prompt should have been executed on real onStopped path");
      assert.equal(
        seenWakePrompts[0]!.includes("task-office-tier1"),
        false,
        "home-mac woken.md linkedTasks must NEVER leak office-mac's task ID",
      );
      const stored = h.workspace.getTask("task-office-tier1");
      assert.equal(stored?.task.status, "todo", "office-mac task must NOT be auto-struck via Tier-1 explicitDoneTaskIds");
    } finally {
      h.cleanup();
    }
  });

  test("Cases 2, 3, 4 (Paths B/C/D: real reconcileOpenCalendarTasksWithSessions): home-mac must NOT strike office-mac tasks via Tier-3 task_code, Tier-4 semantic_title, or Layer-2 LLM judge", async () => {
    const devices: Device[] = [
      { id: "office-mac", name: "公司 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
      { id: "home-mac", name: "家里 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
    ];
    const officeAgent = mkAgent({
      key: "office-mac/hc:t1",
      deviceId: "office-mac",
      where: "VOD开发 / 主窗口",
      spaceId: "sp_office_vod",
      tabId: "tb_office_1",
      sessionKey: "codex:office-1",
    });
    const homeCodeAgent = mkAgent({
      key: "home-mac/hc:t2",
      deviceId: "home-mac",
      where: "VOD开发 / 编号窗",
      spaceId: "sp_home_vod",
      tabId: "tb_home_2",
      sessionKey: "codex:home-2",
      status: "done",
    });
    const homeSemanticAgent = mkAgent({
      key: "home-mac/hc:t3",
      deviceId: "home-mac",
      where: "VOD开发 / 语义窗",
      spaceId: "sp_home_vod",
      tabId: "tb_home_3",
      sessionKey: "codex:home-3",
      status: "done",
    });
    const homeJudgeAgent = mkAgent({
      key: "home-mac/hc:t4",
      deviceId: "home-mac",
      where: "VOD开发 / 裁判窗",
      spaceId: "sp_home_vod",
      tabId: "tb_home_4",
      sessionKey: "codex:home-4",
      status: "done",
    });

    let judgeCalls = 0;
    const stubJudgeLlm: Llm = async (): Promise<LlmResult> => {
      judgeCalls += 1;
      return {
        model: "stub-judge",
        stopReason: "end_turn",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              matches: [{ taskId: "task-office-l2", confidence: 0.94, reason: "已完成音频预热与缓存重构" }],
            }),
          },
        ],
      };
    };

    const eventsByAgent = new Map<string, ConvEvent[]>([
      ["home-mac/hc:t2", [mkEv("c1", "codex:home-2", BASE_NOW, "assistant_message", "T42 修复播放器解码崩溃已完成并测试通过。")]],
      ["home-mac/hc:t3", [mkEv("s1", "codex:home-3", BASE_NOW, "assistant_message", "已修复播放器音画同步卡顿，全部测试通过。")]],
      ["home-mac/hc:t4", [mkEv("j1", "codex:home-4", BASE_NOW, "assistant_message", "已完成音频缓冲架构重构并通过全部测试。")]],
    ]);

    const h = makeHarness({
      devices,
      initialAgents: [officeAgent, homeCodeAgent, homeSemanticAgent, homeJudgeAgent],
      eventsByAgent,
      llm: stubJudgeLlm,
    });
    try {
      h.workspace.upsertTask(
        mkTask({
          id: "task-office-code",
          title: "T42 修复播放器解码崩溃",
          spaceKey: "VOD开发",
          assigneeAgentKey: "office-mac/hc:t1",
        }),
      );
      h.workspace.upsertTask(
        mkTask({
          id: "task-office-semantic",
          title: "修复播放器音画同步卡顿",
          spaceKey: "VOD开发",
          assigneeAgentKey: "office-mac/hc:t1",
        }),
      );
      h.workspace.upsertTask(
        mkTask({
          id: "task-office-l2",
          title: "优化音频预热队列与缓冲架构",
          spaceKey: "VOD开发",
          assigneeAgentKey: "office-mac/hc:t1",
        }),
      );

      const res = await h.assistant.reconcileOpenCalendarTasksWithSessions({
        agentKeys: ["home-mac/hc:t2", "home-mac/hc:t3", "home-mac/hc:t4"],
        allowLlmJudge: true,
        force: true,
      });

      assert.deepEqual(res.completed, [], "home-mac sessions must NEVER auto-strike office-mac tasks");
      assert.equal(judgeCalls, 0, "Layer-2 judge should not even receive out-of-scope office-mac tasks");
      assert.equal(h.workspace.getTask("task-office-code")?.task.status, "todo", "Tier-3 task_code must not cross-device strike");
      assert.equal(h.workspace.getTask("task-office-semantic")?.task.status, "todo", "Tier-4 semantic_title must not cross-device strike");
      assert.equal(h.workspace.getTask("task-office-l2")?.task.status, "todo", "Layer-2 LLM judge must not cross-device strike");
    } finally {
      h.cleanup();
    }
  });

  test("Case 5 (Reverse Rename on real reconcileOpenCalendarTasksWithSessions): renaming space preserves auto-completion for same (deviceId, spaceId) while isolating sibling spaces", async () => {
    const devices: Device[] = [
      { id: "office-mac", name: "公司 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
    ];
    const payBefore = mkAgent({
      key: "office-mac/hc:t1",
      deviceId: "office-mac",
      where: "旧支付服务 / 终端1",
      spaceId: "sp_pay_01",
      tabId: "tb_1",
      cwd: "/workspace/settlement",
      sessionKey: "codex:pay-1",
      status: "working",
      updatedAt: BASE_NOW - 20_000,
    });
    const payAfter = {
      ...payBefore,
      where: "清结算中心 / 终端1",
      status: "done" as const,
      updatedAt: BASE_NOW,
    };
    const siblingOps = mkAgent({
      key: "office-mac/hc:t2",
      deviceId: "office-mac",
      where: "运营后台 / 终端2",
      spaceId: "sp_ops_02",
      tabId: "tb_2",
      cwd: "/workspace/ops",
      sessionKey: "codex:ops-2",
      status: "done",
      updatedAt: BASE_NOW,
    });

    const eventsByAgent = new Map<string, ConvEvent[]>([
      ["office-mac/hc:t1", [mkEv("p1", "codex:pay-1", BASE_NOW, "assistant_message", "已修复手续费结算精度并跑通回归测试。")]],
      ["office-mac/hc:t2", [mkEv("o1", "codex:ops-2", BASE_NOW, "assistant_message", "已修复手续费结算精度并跑通回归测试。")]],
    ]);

    const h = makeHarness({ devices, initialAgents: [payBefore, siblingOps], eventsByAgent });
    try {
      h.workspace.upsertTask(
        mkTask({
          id: "task-pay-rename",
          title: "修复手续费结算精度",
          spaceKey: "旧支付服务",
        }),
      );

      // Record pre-rename snapshot, then rename the space while spaceId stays sp_pay_01.
      h.assistant.onAgents("office-mac", [payBefore, siblingOps]);
      h.setAgents([payAfter, siblingOps]);
      h.assistant.onAgents("office-mac", [payAfter, siblingOps]);

      // 1. Sibling space (different spaceId) MUST NOT strike it.
      const sibRes = await h.assistant.reconcileOpenCalendarTasksWithSessions({
        agentKeys: ["office-mac/hc:t2"],
        allowLlmJudge: false,
        force: true,
      });
      assert.deepEqual(sibRes.completed, [], "different spaceId on same machine must not strike task");
      assert.equal(h.workspace.getTask("task-pay-rename")?.task.status, "todo");

      // 2. Renamed space with identical (office-mac, sp_pay_01) MUST strike genuine completion!
      const payRes = await h.assistant.reconcileOpenCalendarTasksWithSessions({
        agentKeys: ["office-mac/hc:t1"],
        allowLlmJudge: false,
        force: true,
      });
      assert.equal(payRes.completed.length, 1, "genuine completion after space rename must still match via stable spaceId alias");
      assert.equal(payRes.completed[0]!.taskId, "task-pay-rename");
      assert.equal(h.workspace.getTask("task-pay-rename")?.task.status, "done");
    } finally {
      h.cleanup();
    }
  });

  test("Case 6 (Conservative Unowned / Legacy hostd without spaceId): blocks cross-device same-name guessing while preserving unique single-device legacy match", async () => {
    const devices: Device[] = [
      { id: "legacy-office", name: "旧公司 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
      { id: "legacy-home", name: "旧家里 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
    ];
    // Neither host emits spaceId/tabId (old hostd).
    const legacyOffice = mkAgent({
      key: "legacy-office/hc:t1",
      deviceId: "legacy-office",
      where: "VOD开发 / 主窗",
      sessionKey: "codex:lo-1",
      status: "idle",
    });
    const legacyHome = mkAgent({
      key: "legacy-home/hc:t1",
      deviceId: "legacy-home",
      where: "VOD开发 / 主窗",
      sessionKey: "codex:lh-1",
      status: "done",
    });
    const legacySolo = mkAgent({
      key: "legacy-home/hc:t2",
      deviceId: "legacy-home",
      where: "独立工具 / 主窗",
      sessionKey: "codex:lh-2",
      status: "done",
    });

    const eventsByAgent = new Map<string, ConvEvent[]>([
      ["legacy-home/hc:t1", [mkEv("lh1", "codex:lh-1", BASE_NOW, "assistant_message", "补齐播放器弱网重连单测已完成并测试通过。")]],
      ["legacy-home/hc:t2", [mkEv("lh2", "codex:lh-2", BASE_NOW, "assistant_message", "升级离线打包校验脚本已完成并测试通过。")]],
    ]);

    const h = makeHarness({
      devices,
      initialAgents: [legacyOffice, legacyHome, legacySolo],
      eventsByAgent,
    });
    try {
      h.workspace.upsertTask(
        mkTask({
          id: "task-unowned-same-name",
          title: "补齐播放器弱网重连单测",
          spaceKey: "VOD开发",
        }),
      );
      h.workspace.upsertTask(
        mkTask({
          id: "task-legacy-unique",
          title: "升级离线打包校验脚本",
          spaceKey: "独立工具",
        }),
      );

      const res = await h.assistant.reconcileOpenCalendarTasksWithSessions({
        agentKeys: ["legacy-home/hc:t1", "legacy-home/hc:t2"],
        allowLlmJudge: false,
        force: true,
      });

      assert.equal(
        h.workspace.getTask("task-unowned-same-name")?.task.status,
        "todo",
        "unowned task on duplicated cross-device space name must stay conservative (todo) on legacy hostd",
      );
      assert.equal(
        h.workspace.getTask("task-legacy-unique")?.task.status,
        "done",
        "unique single-device legacy space task with genuine completion evidence must still auto-complete",
      );
      assert.deepEqual(
        res.completed.map((c) => c.taskId),
        ["task-legacy-unique"],
      );
    } finally {
      h.cleanup();
    }
  });

  test("Case 7 (Stop !== Completion): bare stop, pause, empty output, or session switch must NEVER mark even an assigned task done", async () => {
    const devices: Device[] = [
      { id: "office-mac", name: "公司 Mac", kind: "host", platform: "darwin", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW },
    ];
    const working = mkAgent({
      key: "office-mac/hc:t1",
      deviceId: "office-mac",
      where: "核心服务 / 主窗",
      spaceId: "sp_core",
      tabId: "tb_core",
      sessionKey: "codex:sess-1",
      status: "working",
      updatedAt: BASE_NOW - 10_000,
    });
    const stopped = { ...working, status: "done" as const, updatedAt: BASE_NOW };

    const wakeStoppedLlm: Llm = async (): Promise<LlmResult> => ({
      model: "stub-wake",
      stopReason: "end_turn",
      content: [{ type: "text", text: "停下了\n中途先停在这里，等待进一步确认。" }],
    });

    const eventsByAgent = new Map<string, ConvEvent[]>([
      ["office-mac/hc:t1", [mkEv("st1", "codex:sess-1", BASE_NOW, "assistant_message", "先停在这里，等你确认方案再继续。")]],
    ]);

    const h = makeHarness({ devices, initialAgents: [working], eventsByAgent, llm: wakeStoppedLlm });
    try {
      const assignedTask = mkTask({
        id: "task-assigned-stop",
        title: "重构核心鉴权流水线",
        spaceKey: "核心服务",
        assigneeAgentKey: "office-mac/hc:t1",
        trace: {
          messages: [],
          sessionSnapshot: {
            agentKey: "office-mac/hc:t1",
            title: "鉴权会话",
            deviceId: "office-mac",
            sessionKey: "codex:sess-1",
            capturedAt: BASE_NOW - 30_000,
          },
        },
      });
      h.workspace.upsertTask(assignedTask);

      h.assistant.onAgents("office-mac", [working]);
      h.setAgents([stopped]);
      h.assistant.onAgents("office-mac", [stopped]);
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(h.workspace.getTask("task-assigned-stop")?.task.status, "todo", "stopped wake verdict must not complete assigned task");

      // Direct matcher guard: even with verdict="ok", bare pause/stop text or zero evidence MUST NOT strike assigned_agent!
      assert.deepEqual(
        matchOpenTasksForAgentCompletion([assignedTask], {
          verdict: "ok",
          agentKey: "office-mac/hc:t1",
          deviceId: "office-mac",
          spaceName: "核心服务",
          wakeSummary: "已暂停，先停在这里等确认",
        }),
        [],
        "pause/stop summary must never auto-strike via Tier-2 assigned_agent",
      );
      assert.deepEqual(
        matchOpenTasksForAgentCompletion([assignedTask], {
          verdict: "ok",
          agentKey: "office-mac/hc:t1",
          deviceId: "office-mac",
          spaceName: "核心服务",
        }),
        [],
        "empty stop with zero completion evidence must never auto-strike via Tier-2 assigned_agent",
      );
      // Session switch on the same terminal key MUST NOT strike previous session's assigned task!
      assert.deepEqual(
        matchOpenTasksForAgentCompletion([assignedTask], {
          verdict: "ok",
          agentKey: "office-mac/hc:t1",
          deviceId: "office-mac",
          spaceName: "核心服务",
          sessionKey: "codex:sess-2",
          saidText: "重构核心鉴权流水线已完成并测试通过。",
        }),
        [],
        "switched sessionKey on same agentKey must not auto-strike prior session's assigned task",
      );
    } finally {
      h.cleanup();
    }
  });
});
