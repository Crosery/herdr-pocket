import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  MULTIMODAL_FIRST_BYTE_TIMEOUT_MS,
  MULTIMODAL_TOTAL_TIMEOUT_MS,
  hasMultimodalImageContent,
  resolveEffectiveFirstByteMs,
  resolveEffectiveTotalMs,
  type Llm,
} from "../src/assistant/llm.ts";
import {
  isBackgroundGoalStopRequest,
  parseBackgroundGoalRequest,
} from "../src/assistant/goalLoop.ts";
import { executePluginTool, pluginToolDefs, type AssistantPluginMap } from "../src/assistant/plugins.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

const ALL_PLUGINS: AssistantPluginMap = {
  herdr: false,
  uniflo: false,
  browser: true,
  workspace: false,
  webfetch: false,
  webhooks: false,
};

describe("Multimodal vision timeout, full-spectrum browser_act schema, detached background goals & telemetry", () => {
  test("automatically raises first-byte & total LLM timeout floors on multimodal image turns", () => {
    const textOnlyReq = {
      system: "sys",
      messages: [{ role: "user" as const, content: "你好" }],
      tools: [],
    };
    const visionReq = {
      system: "sys",
      messages: [
        {
          role: "user" as const,
          content: [
            { type: "text" as const, text: "看截图点击开始游戏" },
            { type: "image" as const, mimeType: "image/jpeg", data: "ZmFrZQ==" },
          ],
        },
      ],
      tools: [],
    };

    assert.equal(hasMultimodalImageContent(textOnlyReq.messages), false);
    assert.equal(hasMultimodalImageContent(visionReq.messages), true);
    assert.equal(resolveEffectiveFirstByteMs({ targets: [] }, textOnlyReq), DEFAULT_FIRST_BYTE_TIMEOUT_MS);
    assert.equal(resolveEffectiveTotalMs({ targets: [] }, textOnlyReq), DEFAULT_TOTAL_TIMEOUT_MS);
    assert.equal(resolveEffectiveFirstByteMs({ targets: [] }, visionReq), MULTIMODAL_FIRST_BYTE_TIMEOUT_MS);
    assert.equal(resolveEffectiveTotalMs({ targets: [] }, visionReq), MULTIMODAL_TOTAL_TIMEOUT_MS);
    assert.equal(resolveEffectiveFirstByteMs({ targets: [], firstByteMs: 60_000 }, visionReq), 60_000);
  });

  test("parseBackgroundGoalRequest and isBackgroundGoalStopRequest handle natural Chinese & English intents", () => {
    const bg1 = parseBackgroundGoalRequest("后台帮我肝云蓝色星原每日任务");
    assert.equal(bg1.background, true);
    assert.equal(bg1.goal.active, true);

    const bg2 = parseBackgroundGoalRequest("放后台持续跑完这批检查");
    assert.equal(bg2.background, true);
    assert.equal(bg2.goal.active, true);

    const fg = parseBackgroundGoalRequest("帮我看一下现在的设备列表");
    assert.equal(fg.background, false);
    assert.equal(fg.goal.active, false);

    const stop = parseBackgroundGoalRequest("停止后台任务");
    assert.equal(stop.background, false);
    assert.equal(isBackgroundGoalStopRequest("停止后台任务"), true);
    assert.equal(isBackgroundGoalStopRequest("stop all background goals"), true);
  });

  test("browser_act schema exposes full-spectrum input ops and forwards traceId/goalId + viewport diagnostics", async () => {
    const defs = pluginToolDefs(ALL_PLUGINS, []);
    const browserAct = defs.find((d) => d.name === "browser_act");
    assert.ok(browserAct);
    const props = browserAct!.input_schema.properties as Record<string, { enum?: string[] }>;
    const opEnum = props.op?.enum ?? [];
    for (const op of ["key_down", "key_up", "mouse_down", "mouse_up", "mouse_move"]) {
      assert.ok(opEnum.includes(op), `expected browser_act op enum to include ${op}`);
    }
    for (const key of ["coordSpace", "button", "holdMs", "keys", "steps", "durationMs"]) {
      assert.ok(key in props, `expected browser_act schema property ${key}`);
    }

    const captured: { params: Record<string, unknown> | null } = { params: null };
    const res = await executePluginTool(
      "browser_act",
      {
        op: "click",
        x: 500,
        y: 920,
        coordSpace: "norm1000",
        button: "right",
        holdMs: 300,
      },
      {
        plugins: ALL_PLUGINS,
        webhooks: [],
        resolveDevice: () => "dev-home",
        deviceName: () => "家里的 Mac",
        traceId: "tr_e2e_42",
        goalId: "goal_e2e_42",
        callHost: async (_id, _method, params) => {
          captured.params = params;
          return {
            ok: true,
            spaceId: "ai-2",
            page: "p2",
            ownership: "agentWorking",
            viewport: { width: 1280, height: 720 },
            resolvedPoint: { x: 640, y: 662, coordSpace: "norm1000" },
          } as never;
        },
        requireConfirm: () => null,
      },
    );

    assert.ok(captured.params);
    assert.equal(captured.params.coordSpace, "norm1000");
    assert.equal(captured.params.button, "right");
    assert.equal(captured.params.holdMs, 300);
    assert.equal(captured.params.traceId, "tr_e2e_42");
    assert.equal(captured.params.goalId, "goal_e2e_42");
    assert.match(res!.out, /viewport=1280x720/);
    assert.match(res!.out, /resolved=\(640,662,norm1000\)/);
  });

  test("detached background goal runs off-chain while foreground chat responds concurrently and emits correlated spans", async () => {
    const store = new Store(":memory:");
    const recordedEvents: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
    const viewerMessages: unknown[] = [];

    let releaseBgStep: (() => void) | null = null;
    const bgStepGate = new Promise<void>((resolve) => {
      releaseBgStep = resolve;
    });
    let llmCallCount = 0;

    const llm: Llm = async (req) => {
      llmCallCount += 1;
      const isBg = req.system.includes("持久目标模式");
      if (isBg) {
        if (llmCallCount === 1) {
          await bgStepGate;
          return {
            model: "fake-vision",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "call_1",
                name: "list_devices",
                input: {},
              },
            ],
          };
        }
        return {
          model: "fake-vision",
          stopReason: "end_turn",
          content: [{ type: "text", text: "已核验后台目标完成。" }],
        };
      }
      return {
        model: "fake-fast",
        stopReason: "end_turn",
        content: [{ type: "text", text: "我在呢，前台聊天完全不卡。" }],
      };
    };

    const host: AssistantHost = {
      devices: () => [],
      agents: () => [],
      call: async () => ({}) as never,
      toViewers: (m) => viewerMessages.push(m),
      log: () => {},
      event: (ev) => recordedEvents.push({ kind: ev.kind, msg: ev.msg, data: ev.data }),
    };

    const assistant = new Assistant({ store, host, llm });
    try {
      assistant.say("后台帮我持续巡检并清理状态");
      // Wait briefly for the immediate background launch reply
      for (let i = 0; i < 30 && assistant.getBackgroundGoals().length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const running = assistant.getBackgroundGoals();
      assert.equal(running.length, 1);
      assert.equal(running[0]!.phase, "active");
      const goalId = running[0]!.id;
      const traceId = running[0]!.traceId;

      // Foreground chat must respond IMMEDIATELY even though background goal is still blocked on bgStepGate!
      assistant.say("你现在能回我话吗？");
      let fgReplied = false;
      for (let i = 0; i < 40; i += 1) {
        if (assistant.state().items.some((it) => it.role === "assistant" && (it.text ?? "").includes("前台聊天完全不卡"))) {
          fgReplied = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(fgReplied, true, "foreground chat must NOT block while a background goal is running");

      // Steer the running background goal live, then release it
      const steered = assistant.steerBackgroundGoal("优先检查首页弹窗", goalId);
      assert.ok(steered);
      releaseBgStep!();

      // Wait for background goal completion
      for (let i = 0; i < 60; i += 1) {
        const cur = assistant.getBackgroundGoals().find((g) => g.id === goalId);
        if (cur && cur.phase !== "active") break;
        await new Promise((r) => setTimeout(r, 15));
      }

      const traces = assistant.recentTraces(10);
      const goalTrace = traces.find((t) => t.traceId === traceId);
      assert.ok(goalTrace, "expected completed telemetryTree trace matching background goal traceId");
      assert.ok(goalTrace!.spanCount >= 3, `expected >= 3 spans (root + model + tool), got ${goalTrace!.spanCount}`);
      assert.ok(
        recordedEvents.some((e) => e.kind === "goal.lifecycle" && e.data?.goalId === goalId && e.data?.traceId === traceId),
        "expected goal.lifecycle EventLog entries carrying correlated traceId & goalId",
      );
      assert.ok(
        recordedEvents.some((e) => e.kind === "assistant.tool" && e.data?.goalId === goalId && e.data?.traceId === traceId),
        "expected assistant.tool EventLog entries carrying correlated traceId & goalId",
      );
    } finally {
      assistant.close();
      store.close();
    }
  });
});
