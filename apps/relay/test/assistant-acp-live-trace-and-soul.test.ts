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
import { Assistant } from "../src/assistant/assistant.ts";
import {
  buildAcpSystemWithRelayToolProtocol,
  computeSafeStreamedTextPrefix,
  formatAcpRoundPrompt,
} from "../src/assistant/acpLlmBridge.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { evaluateHumanLikeness } from "../src/assistant/humanLikeness.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

describe("Assistant ACP de-jargonization, sub-100ms live thinking/step streaming, and soul projection", () => {
  test("buildAcpSystemWithRelayToolProtocol never injects forbidden '主人' or ACP jargon and preserves human likeness >= 85", () => {
    const sys = buildAcpSystemWithRelayToolProtocol("你是小羊，说话自然真诚。", [
      {
        name: "list_devices",
        description: "列出当前在线电脑设备",
        input_schema: { type: "object", properties: {} },
      },
    ]);
    assert.ok(!sys.includes("主人"), "Relay tool bridge prompt must never instruct calling the user '主人'");

    const evalRes = evaluateHumanLikeness(
      "我看了一下，家里的 Mac 和你手头这台 MacBook 现在都在线，浏览器标签页也还开着。你要我现在帮你把那个页面切过去吗？",
    );
    assert.equal(evalRes.violations.length, 0);
    assert.ok(evalRes.score >= 85, `expected humanLikeness >= 85, got ${evalRes.score}`);
  });

  test("formatAcpRoundPrompt preserves multiline structure on fresh turns and skips redundant history replay on stateful sessions", () => {
    const messages = [
      { role: "user" as const, content: "第一行需求\n第二行约束：保留多行代码块\n第三行路径 ~/workspace/demo" },
      { role: "assistant" as const, content: "收到，我已经记下这三行约束。" },
      { role: "user" as const, content: "现在继续下一步" },
    ];

    const freshPrompt = formatAcpRoundPrompt(messages, 0, "auto", { statefulSession: false });
    assert.ok(
      freshPrompt.includes("第一行需求\n第二行约束：保留多行代码块"),
      "Fresh session round-0 prompt must preserve multiline user context instead of crushing with oneLine()",
    );

    const statefulPrompt = formatAcpRoundPrompt(messages, 0, "auto", { statefulSession: true });
    assert.equal(
      statefulPrompt,
      "现在继续下一步",
      "Stateful ACP session continuation must send only the new user turn without re-prepending prior turns",
    );
  });

  test("streams thinking deltas, running->done traceSteps, and clean text deltas before acp.prompt resolves while suppressing raw tool_calls JSON and ACP busy labels", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-stream-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const hostDevice: Device = {
        id: "host-mac",
        name: "MacBook",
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
          deviceId: "host-mac",
          harness: "omp",
          model: "google-ai-ultra/gemini-4-hydrogen",
          effort: "high",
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
            if (method !== "acp.prompt") {
              throw new Error(`unexpected rpc ${method}`);
            }
            const p = params as RpcParams<"acp.prompt">;
            const streamId = p.streamId;
            assert.ok(streamId, "acp.prompt must pass a streamId for live host->relay streaming");
            round += 1;

            const emit = (event: AcpPromptStreamEvent) => {
              asst!.handleAcpStream(deviceId, streamId, event);
            };

            if (round === 1) {
              emit({ kind: "reasoning", delta: "先确认在线电脑列表，看看家里的 Mac 是否在线。" });
              emit({
                kind: "tool",
                toolCallId: "omp_tc_1",
                title: "检查工作区状态",
                toolKind: "read",
                status: "in_progress",
              });

              const midAssistantItems = viewerFrames
                .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
                .map((f) => f.item)
                .filter((it) => it.role === "assistant");
              assert.ok(
                midAssistantItems.length > 0,
                "Must push live assistant_item draft immediately on reasoning/tool stream before acp.prompt finishes",
              );
              const latestMid: AssistantItem = midAssistantItems.at(-1)!;
              assert.ok(
                latestMid.thinking?.includes("先确认在线电脑列表"),
                "In-flight draft item must carry live thinking text",
              );
              assert.equal(
                latestMid.traceSteps?.some((s) => s.id === "omp_tc_1" && s.status === "running"),
                true,
                "In-flight draft item must carry running traceStep",
              );

              emit({
                kind: "tool",
                toolCallId: "omp_tc_1",
                title: "检查工作区状态",
                toolKind: "read",
                status: "completed",
              });
              // Stream a Relay structured tool_calls envelope: draft text must NOT flash raw JSON!
              emit({ kind: "delta", delta: '{"tool_calls":[{"name":"list_devices",' });
              emit({ kind: "delta", delta: '"input":{}}]}' });

              return {
                ok: true,
                text: '{"tool_calls":[{"name":"list_devices","input":{}}]}',
                usedHarness: "omp",
                usedModel: "google-ai-ultra/gemini-4-hydrogen",
                steps: ["检查工作区状态"],
              } as RpcResult<M>;
            }

            emit({ kind: "reasoning", delta: "已经拿到在线电脑清单，整理自然口语回复。" });
            emit({ kind: "delta", delta: "刚帮你看过了，" });
            emit({ kind: "delta", delta: "MacBook 现在在线，随时可以干活。" });

            return {
              ok: true,
              text: "刚帮你看过了，MacBook 现在在线，随时可以干活。",
              usedHarness: "omp",
              usedModel: "google-ai-ultra/gemini-4-hydrogen",
              steps: [],
            } as RpcResult<M>;
          },
        },
      });

      asst.say("帮我看看现在哪台电脑在线", { id: "v1", name: "Mac" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const busyLabels = viewerFrames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_busy" }> => f.type === "assistant_busy")
        .map((f) => f.label ?? "")
        .filter(Boolean);

      for (const lbl of busyLabels) {
        assert.ok(!/\bACP\b/i.test(lbl), `busyLabel must never leak 'ACP': got "${lbl}"`);
        assert.ok(
          !lbl.includes("omp/google-ai-ultra"),
          `busyLabel must never leak raw harness/provider/model path: got "${lbl}"`,
        );
      }

      const draftTexts = viewerFrames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant")
        .map((it) => it.text);

      for (const t of draftTexts) {
        assert.ok(
          !t.includes('"tool_calls"'),
          `Streaming draft text must never flash raw Relay tool_calls JSON: got "${t}"`,
        );
      }

      const finalItem = asst.state().items.filter((i) => i.role === "assistant").at(-1);
      assert.ok(finalItem, "final assistant message must exist");
      assert.equal(finalItem.text, "刚帮你看过了，MacBook 现在在线，随时可以干活。");
      assert.ok(finalItem.thinking?.includes("先确认在线电脑列表"));
      assert.equal(finalItem.thinkingStreaming, false);
      assert.ok(
        (finalItem.traceSteps?.length ?? 0) >= 2,
        "Final assistant item must retain both ACP tool step and Relay list_devices step in traceSteps",
      );
      assert.ok(
        finalItem.traceSteps?.every((s) => s.status === "done"),
        "All completed traceSteps must end in status='done'",
      );
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PBT (300 runs): computeSafeStreamedTextPrefix never leaks tool_calls JSON across arbitrary chunk splits", () => {
    const prefixes = ["", "我先帮你查一下。", "稍等，看眼浏览器。\n"] as const;
    const fences = [
      '{"tool_calls":[{"name":"list_devices","input":{}}]}',
      '```json\n{"tool_calls":[{"name":"read_agent","input":{"agent":"a1"}}]}\n```',
    ] as const;
    const genCase = makeGen((rng) => {
      const pfx = rng.pick(prefixes);
      const fnc = rng.pick(fences);
      const full = `${pfx}${fnc}`;
      const cut = rng.int(1, full.length);
      return {
        value: { full, cut, cleanPrefix: pfx.trimEnd() },
        children: () => [],
      };
    });
    assertProperty(
      genCase,
      ({ full, cut, cleanPrefix }) => {
        const partial = full.slice(0, cut);
        const safe = computeSafeStreamedTextPrefix(partial);
        assert.ok(!safe.includes('"tool_calls"'), `leaked tool_calls in "${safe}"`);
        assert.ok(!safe.includes("```json"), `leaked fence in "${safe}"`);
        assert.ok(cleanPrefix.startsWith(safe.trimEnd()), `unexpected prefix "${safe}" vs "${cleanPrefix}"`);
      },
      { name: "safe-streamed-text-prefix", runs: 300 },
    );
  });
});
