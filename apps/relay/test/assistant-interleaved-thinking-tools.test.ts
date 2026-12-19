import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type {
  AcpPromptStreamEvent,
  AssistantItem,
  Device,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
} from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

function makeTempWorkspace(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(null);
  const workspace = store.workspace(sealer);
  return { dir, store, workspace };
}

describe("Relay chronological interleaved thinking + tool traceSteps parity (Custom Model & External ACP)", () => {
  test("Custom Model mode emits chronological [think_1, tool_1, tool_2, think_2, tool_3, think_3] while preserving legacy fullThinking", async () => {
    const { dir, store, workspace } = makeTempWorkspace("hp-interleaved-custom-");
    let asst: Assistant | undefined;

    try {
      const hostDevice: Device = {
        id: "host-1",
        name: "Studio Mac",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      const frames: ServerFrame[] = [];
      let round = 0;

      asst = new Assistant({
        store,
        workspace,
        promptEpoch: 0,
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          call: async <M extends RpcMethod>(
            _deviceId: string,
            _method: M,
            _params: RpcParams<M>,
          ): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
          toViewers: (frame) => frames.push(structuredClone(frame)),
          log: () => {},
        },
        llm: async (req) => {
          round += 1;
          if (round === 1) {
            req.onReasoning?.("第一轮先核查在线电脑");
            req.onReasoning?.("和当前活跃智能体。");
            return {
              content: [
                { type: "tool_use", id: "c1", name: "list_devices", input: {} },
                { type: "tool_use", id: "c2", name: "list_agents", input: {} },
              ],
              stopReason: "tool_use",
              model: "custom-reasoning-model",
            };
          }
          if (round === 2) {
            req.onReasoning?.("第二轮看到设备在线，再确认一次在线状态细节。");
            return {
              content: [{ type: "tool_use", id: "c3", name: "list_devices", input: {} }],
              stopReason: "tool_use",
              model: "custom-reasoning-model",
            };
          }
          req.onReasoning?.("第三轮数据全部齐备，整理最终答复。");
          req.onText?.("已核查完毕，设备正常在线。");
          return {
            content: [{ type: "text", text: "已核查完毕，设备正常在线。" }],
            stopReason: "end_turn",
            model: "custom-reasoning-model",
          };
        },
      });

      asst.say("帮我分步检查设备和智能体", { id: "v1", name: "Desktop" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const assistantItems = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant");

      assert.ok(assistantItems.length >= 6, `Expected live streaming drafts + final item, got ${assistantItems.length}`);

      // Verify think_1 was actively running while streaming, then closed to done before c1 started
      const think1RunningDraft = assistantItems.find((it) =>
        it.traceSteps?.some((s) => s.id === "think_1" && s.kind === "thinking" && s.status === "running"),
      );
      assert.ok(think1RunningDraft, "Must emit live draft with think_1 status='running' during reasoning stream");

      const tool1RunningDraft = assistantItems.find((it) =>
        it.traceSteps?.some((s) => s.id === "relay_0_c1" && s.status === "running"),
      );
      assert.ok(tool1RunningDraft, "Must emit live draft when first tool starts");
      assert.equal(
        tool1RunningDraft.traceSteps?.[0]?.id,
        "think_1",
        "think_1 must remain at index 0 before relay_0_c1",
      );
      assert.equal(
        tool1RunningDraft.traceSteps?.[0]?.status,
        "done",
        "think_1 must transition to status='done' BEFORE tool_1 starts",
      );

      const finalItem = assistantItems[assistantItems.length - 1]!;
      assert.equal(finalItem.streaming, false);
      const trace = finalItem.traceSteps ?? [];
      assert.deepEqual(
        trace.map((s) => ({ id: s.id, kind: s.kind, status: s.status })),
        [
          { id: "think_1", kind: "thinking", status: "done" },
          { id: "relay_0_c1", kind: "tool", status: "done" },
          { id: "relay_0_c2", kind: "tool", status: "done" },
          { id: "think_2", kind: "thinking", status: "done" },
          { id: "relay_1_c3", kind: "tool", status: "done" },
          { id: "think_3", kind: "thinking", status: "done" },
        ],
        "Custom Model traceSteps must preserve exact chronological interleaved thinking + tool sequence",
      );
      assert.equal(trace[0]?.title, "思考过程");
      assert.equal(trace[0]?.content, "第一轮先核查在线电脑和当前活跃智能体。");
      assert.ok(trace[0]?.detail?.includes("第一轮先核查在线电脑"));
      assert.equal(trace[3]?.content, "第二轮看到设备在线，再确认一次在线状态细节。");
      assert.equal(trace[5]?.content, "第三轮数据全部齐备，整理最终答复。");

      // Legacy flat thinking field remains populated for backward compatibility
      assert.ok(finalItem.thinking?.includes("第一轮先核查在线电脑"));
      assert.ok(finalItem.thinking?.includes("第二轮看到设备在线"));
      assert.ok(finalItem.thinking?.includes("第三轮数据全部齐备"));
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("External ACP Agent mode emits IDENTICAL chronological [think_1, acp_tool_1, think_2, acp_tool_2, think_3] and ignores late completion updates on earlier tools", async () => {
    const { dir, store, workspace } = makeTempWorkspace("hp-interleaved-acp-");
    let asst: Assistant | undefined;

    try {
      const hostDevice: Device = {
        id: "host-acp",
        name: "MacBook Pro",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: Date.now(),
      };
      const frames: ServerFrame[] = [];

      asst = new Assistant({
        store,
        workspace,
        executionMode: "acp",
        acp: {
          deviceId: "host-acp",
          harness: "omp",
          model: "google-ai-ultra/gemini-4-hydrogen",
          effort: "high",
          fallbackToModel: false,
          permissionMode: "auto",
        },
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: (frame) => frames.push(structuredClone(frame)),
          log: () => {},
          call: async <M extends RpcMethod>(
            deviceId: string,
            method: M,
            params: RpcParams<M>,
          ): Promise<RpcResult<M>> => {
            assert.equal(method, "acp.prompt");
            const p = params as RpcParams<"acp.prompt">;
            const streamId = p.streamId!;
            const emit = (event: AcpPromptStreamEvent) => asst!.handleAcpStream(deviceId, streamId, event);

            emit({ kind: "reasoning", delta: "先联网搜索最新动态，" });
            emit({ kind: "reasoning", delta: "筛选高相关来源。" });
            emit({
              kind: "tool",
              toolCallId: "acp_tc_1",
              title: "联网搜索 · 开源项目更新",
              toolKind: "search",
              status: "in_progress",
            });
            emit({
              kind: "tool",
              toolCallId: "acp_tc_1",
              title: "联网搜索 · 开源项目更新",
              toolKind: "search",
              status: "completed",
            });
            emit({ kind: "reasoning", delta: "拿到搜索结果后，接下来读取目标页面正文。" });
            // Simulate a late metadata completion update for already-recorded acp_tc_1 while think_2 is live:
            // must NOT split think_2 into two fragments!
            emit({
              kind: "tool",
              toolCallId: "acp_tc_1",
              title: "联网搜索 · 开源项目更新",
              toolKind: "search",
              status: "completed",
              detail: "命中 4 条有效来源",
            });
            emit({ kind: "reasoning", delta: "继续核对关键字段。" });
            emit({
              kind: "tool",
              toolCallId: "acp_tc_2",
              title: "读取页面 · 发布说明",
              toolKind: "browser",
              status: "in_progress",
            });
            emit({
              kind: "tool",
              toolCallId: "acp_tc_2",
              title: "读取页面 · 发布说明",
              toolKind: "browser",
              status: "completed",
            });
            emit({ kind: "reasoning", delta: "证据已核对完成，汇总结论。" });
            emit({ kind: "delta", delta: "已经帮你核对完最新动态与发布说明。" });

            return {
              ok: true,
              text: "已经帮你核对完最新动态与发布说明。",
              reasoning: "",
              steps: ["联网搜索 · 开源项目更新", "读取页面 · 发布说明"],
            } as unknown as RpcResult<M>;
          },
        },
      });

      asst.say("帮我查一下最近更新并总结", { id: "v1", name: "Desktop" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const assistantItems = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant");

      const finalItem: AssistantItem = assistantItems[assistantItems.length - 1]!;
      const trace = finalItem.traceSteps ?? [];

      assert.deepEqual(
        trace.map((s) => ({ id: s.id, kind: s.kind, status: s.status })),
        [
          { id: "think_1", kind: "thinking", status: "done" },
          { id: "acp_tc_1", kind: "search", status: "done" },
          { id: "think_2", kind: "thinking", status: "done" },
          { id: "acp_tc_2", kind: "browser", status: "done" },
          { id: "think_3", kind: "thinking", status: "done" },
        ],
        "External ACP traceSteps must match Custom Model chronological interleaved format 1-to-1",
      );
      assert.equal(trace[0]?.content, "先联网搜索最新动态，筛选高相关来源。");
      assert.equal(trace[2]?.content, "拿到搜索结果后，接下来读取目标页面正文。继续核对关键字段。");
      assert.equal(trace[4]?.content, "证据已核对完成，汇总结论。");
      assert.ok(finalItem.thinking?.includes("先联网搜索最新动态"));
      assert.ok(finalItem.thinking?.includes("证据已核对完成"));
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Non-streamed out.reasoning fallback and error/abort paths still produce finalized interleaved thinking segments", async () => {
    const { dir, store, workspace } = makeTempWorkspace("hp-interleaved-fallback-");
    let asst: Assistant | undefined;

    try {
      const frames: ServerFrame[] = [];
      let round = 0;
      asst = new Assistant({
        store,
        workspace,
        promptEpoch: 0,
        host: {
          devices: () => [],
          agents: () => [],
          call: async <M extends RpcMethod>() => ({ ok: true } as unknown as RpcResult<M>),
          toViewers: (frame) => frames.push(structuredClone(frame)),
          log: () => {},
        },
        llm: async () => {
          round += 1;
          if (round === 1) {
            return {
              reasoning: "非流式推理第一段：先列出在线设备。",
              content: [{ type: "tool_use", id: "ns_1", name: "list_devices", input: {} }],
              stopReason: "tool_use",
              model: "non-stream-model",
            };
          }
          return {
            reasoning: "非流式推理第二段：设备列表为空，直接说明情况。",
            content: [{ type: "text", text: "目前没有在线设备。" }],
            stopReason: "end_turn",
            model: "non-stream-model",
          };
        },
      });

      asst.say("看看在线设备", { id: "v1", name: "Desktop" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const finalItem = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant")
        .at(-1)!;

      assert.deepEqual(
        (finalItem.traceSteps ?? []).map((s) => ({ id: s.id, kind: s.kind, status: s.status })),
        [
          { id: "think_1", kind: "thinking", status: "done" },
          { id: "relay_0_ns_1", kind: "tool", status: "done" },
          { id: "think_2", kind: "thinking", status: "done" },
        ],
      );
      assert.equal(finalItem.traceSteps?.[0]?.content, "非流式推理第一段：先列出在线设备。");
      assert.equal(finalItem.traceSteps?.[2]?.content, "非流式推理第二段：设备列表为空，直接说明情况。");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PBT: across 40 randomized ACP reasoning/tool interleaving sequences, chronological order and segment integrity always hold", async () => {
    const seqGen = makeGen((rng) => {
      const turnSegments = rng.int(1, 5);
      const events: Array<{ type: "think"; chunks: string[] } | { type: "tool"; id: string; title: string }> = [];
      let toolIdx = 0;
      for (let i = 0; i < turnSegments; i += 1) {
        if (rng.bool() || i === 0) {
          const chunkCount = rng.int(1, 3);
          const chunks = Array.from({ length: chunkCount }, (_, c) => `段${i + 1}块${c + 1}分析内容`);
          events.push({ type: "think", chunks });
        }
        const toolCount = rng.int(1, 2);
        for (let t = 0; t < toolCount; t += 1) {
          toolIdx += 1;
          events.push({ type: "tool", id: `tc_${toolIdx}`, title: `检查步骤_${toolIdx}` });
        }
      }
      events.push({ type: "think", chunks: ["最终收尾分析"] });
      return { value: events, children: () => [] };
    });

    await assertProperty(
      seqGen,
      async (events) => {
        const { dir, store, workspace } = makeTempWorkspace("hp-pbt-interleave-");
        let asst: Assistant | undefined;
        try {
          const frames: ServerFrame[] = [];
          asst = new Assistant({
            store,
            workspace,
            executionMode: "acp",
            acp: {
              deviceId: "host-pbt",
              harness: "omp",
              model: "test/model",
              effort: "medium",
              fallbackToModel: false,
              permissionMode: "auto",
            },
            host: {
              devices: () => [
                { id: "host-pbt", name: "Host", kind: "host", online: true, createdAt: 1, lastSeenAt: Date.now() },
              ],
              agents: () => [],
              toViewers: (frame) => frames.push(structuredClone(frame)),
              log: () => {},
              call: async <M extends RpcMethod>(deviceId: string, _method: M, params: RpcParams<M>) => {
                const streamId = (params as RpcParams<"acp.prompt">).streamId!;
                for (const ev of events) {
                  if (ev.type === "think") {
                    for (const chunk of ev.chunks) {
                      asst!.handleAcpStream(deviceId, streamId, { kind: "reasoning", delta: chunk });
                    }
                  } else {
                    asst!.handleAcpStream(deviceId, streamId, {
                      kind: "tool",
                      toolCallId: ev.id,
                      title: ev.title,
                      toolKind: "read",
                      status: "in_progress",
                    });
                    asst!.handleAcpStream(deviceId, streamId, {
                      kind: "tool",
                      toolCallId: ev.id,
                      title: ev.title,
                      toolKind: "read",
                      status: "completed",
                    });
                  }
                }
                asst!.handleAcpStream(deviceId, streamId, { kind: "delta", delta: "已完成检查。" });
                return { ok: true, text: "已完成检查。", reasoning: "", steps: [] } as unknown as RpcResult<M>;
              },
            },
          });

          asst.say("执行随机顺序测试", { id: "v1", name: "Desktop" });
          await (asst as unknown as { chain: Promise<unknown> }).chain;

          const finalItem = frames
            .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
            .map((f) => f.item)
            .filter((it) => it.role === "assistant")
            .at(-1)!;

          const trace = finalItem.traceSteps ?? [];
          assert.equal(trace.length, events.length, "Every thinking and tool segment must map 1-to-1 in chronological order");
          for (let i = 0; i < events.length; i += 1) {
            const expected = events[i]!;
            const actual = trace[i]!;
            assert.equal(actual.status, "done");
            if (expected.type === "think") {
              assert.equal(actual.kind, "thinking");
              assert.equal(actual.content, expected.chunks.join(""));
            } else {
              assert.notEqual(actual.kind, "thinking");
              assert.equal(actual.id, expected.id);
            }
          }
        } finally {
          asst?.close();
          store.close();
          rmSync(dir, { recursive: true, force: true });
        }
      },
      { name: "relay-interleaved-thinking-tools-chronology", runs: 40 },
    );
  });
});
