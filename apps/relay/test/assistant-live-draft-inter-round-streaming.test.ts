import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { AssistantItem, Device, RpcMethod, RpcParams, RpcResult, ServerFrame } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

function deferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Relay live draft lifecycle across multi-step inter-round gaps", () => {
  test("emits streaming:true on every draft update (including after tools finish before next LLM round) and descriptive inter-round busy label, flipping streaming:false ONLY on final reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-live-draft-gap-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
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
      const round2Entered = deferred();
      const releaseRound2 = deferred();
      let llmRound = 0;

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
          toViewers: (frame) => frames.push(frame),
          log: () => {},
        },
        llm: async (req) => {
          llmRound += 1;
          if (llmRound === 1) {
            return {
              content: [{ type: "tool_use", id: "call_1", name: "list_devices", input: {} }],
              stopReason: "tool_use",
              model: "test-model",
            };
          }
          if (llmRound === 2) {
            // Pause right inside the inter-round gap AFTER tool #1 finished and BEFORE round #2 returns
            round2Entered.resolve();
            await releaseRound2.promise;
            return {
              content: [{ type: "tool_use", id: "call_2", name: "list_agents", input: {} }],
              stopReason: "tool_use",
              model: "test-model",
            };
          }
          req.onText?.("全部排查完了，两台设备都正常在线。");
          return {
            content: [{ type: "text", text: "全部排查完了，两台设备都正常在线。" }],
            stopReason: "end_turn",
            model: "test-model",
          };
        },
      });

      asst.say("帮我连续排查一下设备和智能体", { id: "v1", name: "Desktop" });
      await round2Entered.promise;

      // Inspect frames emitted during the inter-round planning gap!
      const gapDrafts = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant");

      assert.ok(gapDrafts.length >= 2, `Expected running + done drafts before round 2, got ${gapDrafts.length}`);
      for (const draft of gapDrafts) {
        assert.equal(
          draft.streaming,
          true,
          `Every mid-turn draft MUST keep streaming:true (failed on draft text="${draft.text}")`,
        );
      }
      const latestGapDraft = gapDrafts[gapDrafts.length - 1]!;
      assert.equal(latestGapDraft.streaming, true, "Inter-round gap draft must keep streaming:true");
      assert.ok(
        (latestGapDraft.traceSteps?.length ?? 0) >= 1 &&
          latestGapDraft.traceSteps!.every((s) => s.status === "done"),
        "Inter-round gap draft has all prior traceSteps marked done (0 running) while turn is still streaming",
      );

      const gapBusyFrames = frames.filter(
        (f): f is Extract<ServerFrame, { type: "assistant_busy" }> => f.type === "assistant_busy",
      );
      const latestGapBusy = gapBusyFrames[gapBusyFrames.length - 1];
      assert.equal(latestGapBusy?.busy, true);
      assert.equal(
        latestGapBusy?.label,
        "正在分析结果，规划下一步…",
        `Expected descriptive inter-round busy label, got "${latestGapBusy?.label}"`,
      );

      // Release round 2 and wait for turn completion
      releaseRound2.resolve();
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const allAssistantItems = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant");

      assert.ok(allAssistantItems.length >= 4);
      const intermediates = allAssistantItems.slice(0, -1);
      const finalItem = allAssistantItems[allAssistantItems.length - 1]!;

      for (const draft of intermediates) {
        assert.equal(draft.streaming, true, "All pre-final drafts must remain streaming:true");
      }
      assert.equal(finalItem.streaming, false, "Final committed reply must flip streaming:false");
      assert.equal(finalItem.thinkingStreaming, false);
      assert.equal(finalItem.text, "全部排查完了，两台设备都正常在线。");
      assert.equal(finalItem.traceSteps?.length, 2);
      assert.ok(finalItem.traceSteps?.every((s) => s.status === "done"));

      const lastBusy = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_busy" }> => f.type === "assistant_busy")
        .at(-1);
      assert.equal(lastBusy?.busy, false);
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("error commit after mid-turn streaming draft explicitly clears streaming:false and thinkingStreaming:false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-live-draft-err-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let asst: Assistant | undefined;

    try {
      const frames: ServerFrame[] = [];
      let llmRound = 0;

      asst = new Assistant({
        store,
        workspace,
        promptEpoch: 0,
        host: {
          devices: () => [],
          agents: () => [],
          call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
          toViewers: (frame) => frames.push(frame),
          log: () => {},
        },
        llm: async () => {
          llmRound += 1;
          if (llmRound === 1) {
            return {
              content: [{ type: "tool_use", id: "call_err_1", name: "list_devices", input: {} }],
              stopReason: "tool_use",
              model: "test-model",
            };
          }
          throw new Error("upstream 429 rate_limit");
        },
      });

      asst.say("查一下设备", { id: "v1", name: "Desktop" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const assistantItems: AssistantItem[] = frames
        .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
        .map((f) => f.item)
        .filter((it) => it.role === "assistant");

      assert.ok(assistantItems.length >= 2);
      assert.equal(assistantItems[0]!.streaming, true, "Initial draft before failure must be streaming:true");
      const finalErr = assistantItems[assistantItems.length - 1]!;
      assert.equal(finalErr.error, true);
      assert.equal(finalErr.streaming, false, "Committed error item must explicitly set streaming:false");
      assert.equal(finalErr.thinkingStreaming, false, "Committed error item must explicitly set thinkingStreaming:false");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
