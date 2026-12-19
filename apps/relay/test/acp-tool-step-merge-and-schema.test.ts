import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type {
  AcpPromptStreamEvent,
  AssistantItem,
  AssistantTraceStep,
  Device,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import {
  ACP_GENERIC_TOOL_STEP_TITLE,
  buildAcpSystemWithRelayToolProtocol,
  createAcpBackedLlm,
  humanizeAcpToolStep,
  summarizeToolSchema,
} from "../src/assistant/acpLlmBridge.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";
import type { ToolDef } from "../src/assistant/llm.ts";

describe("ACP tool-step relay merge, humanization, upsertTraceStep guard, and tool schema summary", () => {
  test("humanizeAcpToolStep maps raw ACP tool names to readable labels + detail and keeps custom tools identifiable", () => {
    const readRes = humanizeAcpToolStep({
      title: "read",
      toolName: "read",
      toolKind: "read",
      detail: "src/foo.ts",
    });
    assert.equal(readRes.title, "读取文件 · src/foo.ts");
    assert.equal(readRes.detail, "src/foo.ts");
    assert.equal(readRes.kind, "read");

    const bashRes = humanizeAcpToolStep({
      title: "bash",
      toolKind: "execute",
      detail: "git status",
    });
    assert.equal(bashRes.title, "执行命令 · git status");
    assert.equal(bashRes.detail, "git status");

    const searchRes = humanizeAcpToolStep({
      title: "web_search",
      toolKind: "search",
      detail: "蓝色星原 日常攻略",
    });
    assert.equal(searchRes.title, "联网搜索 · 蓝色星原 日常攻略");
    assert.equal(searchRes.detail, "蓝色星原 日常攻略");

    const browserRes = humanizeAcpToolStep({
      toolName: "browser_act",
      detail: "batch (3步: click→fill→press)",
    });
    assert.equal(browserRes.title, "操作浏览器 · batch (3步: click→fill→press)");
    assert.equal(browserRes.kind, "browser");

    // Unknown specific tool name must remain readable instead of collapsing to generic fallback
    const customRes = humanizeAcpToolStep({
      title: "calendar_sync",
      detail: "team-weekly",
    });
    assert.equal(customRes.title, "调用 calendar_sync · team-weekly");
    assert.notEqual(customRes.title, ACP_GENERIC_TOOL_STEP_TITLE);

    // Inline legacy title "bash: pnpm test" splits into action verb + detail
    const inlineRes = humanizeAcpToolStep({ title: "bash: pnpm test" });
    assert.equal(inlineRes.title, "执行命令 · pnpm test");
    assert.equal(inlineRes.detail, "pnpm test");
  });

  test("createAcpBackedLlm merges status-only tool_call_update from legacy hostd with zero generic overwrites", async () => {
    const hostDev: Device = {
      id: "host-legacy",
      name: "Workstation",
      kind: "host",
      online: true,
      createdAt: 1,
      lastSeenAt: 10,
    };
    const handlers = new Map<string, (ev: AcpPromptStreamEvent) => void>();
    const emitted: AssistantTraceStep[] = [];

    const llm = createAcpBackedLlm({
      sessionKey: "legacy-repro",
      timeoutMs: 30_000,
      getAcpConfig: () => ({ harness: "omp", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      registerStream: (streamId, _devId, cb) => {
        handlers.set(streamId, cb);
        return () => handlers.delete(streamId);
      },
      onAcpToolStep: (step) => emitted.push({ ...step }),
      callAcpPrompt: async (_devId, params) => {
        const emit = handlers.get(params.streamId!)!;
        // Reproduce the exact 9-step legacy hostd sequence where tool_call_update omits title/kind/detail
        const legacyCalls: Array<{ id: string; title: string; kind: string }> = [
          { id: "tc1", title: "read", kind: "read" },
          { id: "tc2", title: "grep", kind: "search" },
          { id: "tc3", title: "bash", kind: "execute" },
          { id: "tc4", title: "edit", kind: "edit" },
          { id: "tc5", title: "web_search", kind: "search" },
          { id: "tc6", title: "fetch_webpage", kind: "browser" },
          { id: "tc7", title: "browser_act", kind: "browser" },
          { id: "tc8", title: "lsp", kind: "read" },
          { id: "tc9", title: "python", kind: "execute" },
        ];
        for (const tc of legacyCalls) {
          emit({ kind: "tool", toolCallId: tc.id, title: tc.title, toolKind: tc.kind, status: "in_progress" });
          // Status-only update (exactly what standard ACP + legacy hostd emit)
          emit({ kind: "tool", toolCallId: tc.id, status: "completed" });
        }
        return { ok: true, text: "全部步骤已完成。", usedHarness: "omp", steps: [] };
      },
    });

    const result = await llm({
      system: "你是助手",
      messages: [{ role: "user", content: "检查项目" }],
      tools: [],
    });
    assert.equal(result.stopReason, "end_turn");
    assert.equal(emitted.length, 18);

    const completed = emitted.filter((s) => s.status === "done");
    assert.equal(completed.length, 9);
    for (const step of completed) {
      assert.notEqual(
        step.title,
        ACP_GENERIC_TOOL_STEP_TITLE,
        `Step ${step.id} must never collapse to generic "${ACP_GENERIC_TOOL_STEP_TITLE}"`,
      );
      assert.ok(step.kind, `Step ${step.id} must preserve kind`);
    }
    assert.deepEqual(
      completed.map((s) => s.title),
      [
        "读取文件",
        "搜索代码",
        "执行命令",
        "编辑文件",
        "联网搜索",
        "读取网页",
        "操作浏览器",
        "代码分析",
        "运行脚本",
      ],
    );
  });

  test("Assistant upsertTraceStep preserves real title, kind, and detail against generic or empty updates (new & legacy hostd)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-trace-merge-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);

    let asst: Assistant | undefined;

    try {
      const hostDevice: Device = {
        id: "host-demo",
        name: "DemoHost",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      const viewerFrames: ServerFrame[] = [];

      asst = new Assistant({
        store,
        workspace,
        executionMode: "acp",
        acp: {
          deviceId: "host-demo",
          harness: "omp",
          fallbackToModel: false,
          permissionMode: "auto",
        },
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: (f) => {
            viewerFrames.push(structuredClone(f));
          },
          log: () => {},
          call: async <M extends RpcMethod>(
            deviceId: string,
            method: M,
            params: RpcParams<M>,
          ): Promise<RpcResult<M>> => {
            if (method !== "acp.prompt") throw new Error(`unexpected rpc ${method}`);
            const streamId = (params as RpcParams<"acp.prompt">).streamId!;
            const emit = (event: AcpPromptStreamEvent) => asst!.handleAcpStream(deviceId, streamId, event);

            // Upgraded hostd step with rich detail, followed by adversarial generic fallback title
            emit({
              kind: "tool",
              toolCallId: "step_rich",
              title: "read",
              toolName: "read",
              toolKind: "read",
              detail: "src/foo.ts",
              status: "in_progress",
            });
            emit({
              kind: "tool",
              toolCallId: "step_rich",
              title: ACP_GENERIC_TOOL_STEP_TITLE,
              status: "completed",
            });

            // Legacy hostd step with status-only completion
            emit({
              kind: "tool",
              toolCallId: "step_legacy",
              title: "bash",
              toolKind: "execute",
              detail: "git status",
              status: "in_progress",
            });
            emit({
              kind: "tool",
              toolCallId: "step_legacy",
              status: "completed",
            });

            return {
              ok: true,
              text: "已确认文件与仓库状态。",
              usedHarness: "omp",
              steps: [],
            } as RpcResult<M>;
          },
        },
      });

      asst.say("帮我看看改动", { id: "v1", name: "Viewer" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const finalItems = viewerFrames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it): it is AssistantItem => it.role === "assistant" && !it.streaming);
      assert.ok(finalItems.length > 0, "Expected settled assistant item");
      const finalItem = finalItems.at(-1)!;
      const steps = finalItem.traceSteps ?? [];
      assert.equal(steps.length, 2);

      const rich = steps.find((s) => s.id === "step_rich");
      assert.ok(rich);
      assert.equal(rich.title, "读取文件 · src/foo.ts");
      assert.equal(rich.kind, "read");
      assert.equal(rich.detail, "src/foo.ts");
      assert.equal(rich.status, "done");

      const legacy = steps.find((s) => s.id === "step_legacy");
      assert.ok(legacy);
      assert.equal(legacy.title, "执行命令 · git status");
      assert.equal(legacy.kind, "execute");
      assert.equal(legacy.detail, "git status");
      assert.equal(legacy.status, "done");

      for (const s of steps) {
        assert.notEqual(s.title, ACP_GENERIC_TOOL_STEP_TITLE);
      }
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Assistant upsertTraceStep itself refuses to overwrite a known title/kind/detail when a fresh round emits a bare generic step", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-upsert-guard-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const hostDevice: Device = {
        id: "host-guard",
        name: "GuardHost",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      const viewerFrames: ServerFrame[] = [];
      let round = 0;

      asst = new Assistant({
        store,
        workspace,
        executionMode: "acp",
        acp: {
          deviceId: "host-guard",
          harness: "omp",
          fallbackToModel: false,
          permissionMode: "auto",
        },
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: (f) => {
            viewerFrames.push(structuredClone(f));
          },
          log: () => {},
          call: async <M extends RpcMethod>(
            deviceId: string,
            method: M,
            params: RpcParams<M>,
          ): Promise<RpcResult<M>> => {
            if (method !== "acp.prompt") throw new Error(`unexpected rpc ${method}`);
            const streamId = (params as RpcParams<"acp.prompt">).streamId!;
            const emit = (event: AcpPromptStreamEvent) => asst!.handleAcpStream(deviceId, streamId, event);
            round += 1;

            if (round === 1) {
              emit({
                kind: "tool",
                toolCallId: "cross_round_tc",
                title: "read",
                toolName: "read",
                toolKind: "read",
                detail: "src/app.ts",
                status: "in_progress",
              });
              return {
                ok: true,
                text: '{"tool_calls":[{"name":"list_devices","input":{}}]}',
                usedHarness: "omp",
                steps: [],
              } as RpcResult<M>;
            }

            // Round 2 has a fresh acpLlmBridge seenToolSteps map, so a bare status-only
            // event on the same toolCallId reaches assistant.ts upsertTraceStep with generic title.
            emit({
              kind: "tool",
              toolCallId: "cross_round_tc",
              status: "completed",
            });
            return {
              ok: true,
              text: "检查完毕。",
              usedHarness: "omp",
              steps: [],
            } as RpcResult<M>;
          },
        },
      });

      asst.say("检查在线设备与代码", { id: "v1", name: "Viewer" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const finalItem = viewerFrames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it): it is AssistantItem => it.role === "assistant" && !it.streaming)
        .at(-1);
      assert.ok(finalItem);
      const step = finalItem.traceSteps?.find((s) => s.id === "cross_round_tc");
      assert.ok(step, "Expected cross_round_tc in final traceSteps");
      assert.equal(step.title, "读取文件 · src/app.ts");
      assert.equal(step.kind, "read");
      assert.equal(step.detail, "src/app.ts");
      assert.equal(step.status, "done");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildAcpSystemWithRelayToolProtocol and summarizeToolSchema preserve browser_act chaining params without 14-prop / 110-char truncation", () => {
    const browserActTool: ToolDef = {
      name: "browser_act",
      description:
        "操作已授权的跨平台 Chromium 浏览器。默认使用 snapshot 读页面正文；多步连续操作优先用 op='batch' 传入 actions 数组一次执行并自动等待稳定，支持 screenshotAfter/visualDiffAfter/snapshotAfter 一步拿回结果。",
      input_schema: {
        type: "object",
        properties: {
          device: { type: "string" },
          spaceId: { type: "string" },
          page: { type: "string" },
          op: { type: "string" },
          url: { type: "string" },
          target: { type: "string" },
          value: { type: "string" },
          key: { type: "string" },
          keys: { type: "array" },
          holdMs: { type: "number" },
          button: { type: "string" },
          coordSpace: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          toX: { type: "number" },
          toY: { type: "number" },
          steps: { type: "number" },
          durationMs: { type: "number" },
          deltaX: { type: "number" },
          deltaY: { type: "number" },
          waitKind: { type: "string" },
          loadState: { type: "string" },
          timeoutMs: { type: "number" },
          expect: { type: "object" },
          actions: { type: "array" },
          stopOnError: { type: "boolean" },
          repeat: { type: "number" },
          snapshotAfter: { type: "boolean" },
          screenshotAfter: { type: "boolean" },
          visualDiffAfter: { type: "boolean" },
        },
        required: ["op"],
      },
    };

    const computerActTool: ToolDef = {
      name: "computer_act",
      description: "操控已授权的电脑或手机，支持 list_apps / get_app_state / click / drag / press_key / run_actions 批量执行。",
      input_schema: {
        type: "object",
        properties: {
          device: { type: "string" },
          tool: { type: "string" },
          args: { type: "object" },
          target: { type: "string" },
          session_id: { type: "string" },
          confirmed: { type: "boolean" },
        },
        required: ["tool"],
      },
    };

    const webSearchTool: ToolDef = {
      name: "web_search",
      description: "实时搜索公开互联网资料，返回标题、链接与摘要。",
      input_schema: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    };

    const systemPrompt = buildAcpSystemWithRelayToolProtocol("你是简洁可靠的助理。", [
      browserActTool,
      computerActTool,
      webSearchTool,
    ]);

    const browserLine = summarizeToolSchema(browserActTool);
    const requiredBrowserParams = [
      "op*",
      "keys",
      "holdMs",
      "coordSpace",
      "x",
      "y",
      "toX",
      "toY",
      "durationMs",
      "actions",
      "repeat",
      "snapshotAfter",
      "screenshotAfter",
      "visualDiffAfter",
    ];
    for (const param of requiredBrowserParams) {
      assert.ok(
        browserLine.includes(param) && systemPrompt.includes(param),
        `browser_act schema summary must include "${param}", got: ${browserLine}`,
      );
    }
    assert.ok(browserLine.includes("batch"), "browser_act summary must retain batch chaining guidance");
    assert.ok(systemPrompt.includes("run_actions"), "computer_act description must not be clipped prematurely");
    assert.ok(!systemPrompt.includes("主人"), "System prompt must never inject forbidden salutation");
  });
});
