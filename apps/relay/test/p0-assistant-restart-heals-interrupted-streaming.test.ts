/**
 * Permanent regression test for TICK-B6-7:
 * Verifies that Relay restarts, graceful `assistant.close()` + immediate `store.close()`,
 * and hard crashes (OOM / SIGKILL leaving `streaming: true` or `running` traceSteps in SQLite)
 * never leave zombie forever-spinning streaming bubbles in assistant history.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { AssistantItem, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

const EXPECTED_SHUTDOWN_NOTE =
  "服务刚才重启，这轮处理在执行到一半时被中断了，需要继续的话再发我一句即可。";

function makeHost(broadcasts: unknown[] = []): AssistantHost {
  return {
    agents: () => [],
    devices: () => [],
    call: async <M extends RpcMethod>(
      _device: string,
      _method: M,
      _params: RpcParams<M>,
    ): Promise<RpcResult<M>> => ({}) as RpcResult<M>,
    toViewers: (frame) => {
      broadcasts.push(frame);
    },
    log: () => {},
    logs: () => [],
  };
}

describe("TICK-B6-7: Relay restart & close settles interrupted streaming items", () => {
  test("close() synchronously finalizes an active streaming draft BEFORE store.close() with empty text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b6-7-close-empty-"));
    const dbPath = join(dir, "relay.db");
    const keyPath = join(dir, "relay.db.key");
    const now = 1_766_376_635_000;

    let draftPersisted!: () => void;
    const draftPersistedReady = new Promise<void>((resolve) => {
      draftPersisted = resolve;
    });
    let llmAborted = false;
    let releaseLlm!: () => void;
    const llmDone = new Promise<void>((resolve) => {
      releaseLlm = resolve;
    });

    const store1 = new Store(dbPath);
    const assistant1 = new Assistant({
      store: store1,
      workspace: store1.workspace(new Sealer(keyPath)),
      host: makeHost(),
      confirm: "never",
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => now,
      llm: async (req: LlmRequest): Promise<LlmResult> => {
        req.onReasoning?.("先分析当前界面，准备继续执行第 6 步操作...");
        draftPersisted();
        return await new Promise<LlmResult>((_resolve, reject) => {
          const onAbort = () => {
            llmAborted = true;
            releaseLlm();
            reject(new Error("aborted by shutdown"));
          };
          if (req.signal?.aborted) onAbort();
          else req.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    });

    try {
      assistant1.say("帮我继续玩这一关");
      await draftPersistedReady;

      const midFlight = store1
        .listAssistantItems<AssistantItem>(50)
        .find((item) => item.role === "assistant" && item.streaming === true);
      assert.ok(midFlight, "active turn should have persisted a streaming:true draft");
      assert.equal(midFlight.text, "");

      // Mirror server.ts graceful shutdown: assistant.close() immediately followed by synchronous store.close().
      assistant1.close();
      store1.close();

      await llmDone;
      // Allow any aborted catch/finally microtasks to flush — must NOT throw against closed SQLite.
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(llmAborted, true);

      const verifyStore = new Store(dbPath);
      try {
        const persisted = verifyStore
          .listAssistantItems<AssistantItem>(50)
          .find((item) => item.id === midFlight.id);
        assert.ok(persisted, "draft item must remain persisted after shutdown");
        assert.equal(persisted.streaming, false);
        assert.equal(persisted.thinkingStreaming, false);
        assert.equal(persisted.text, EXPECTED_SHUTDOWN_NOTE);
        for (const step of persisted.traceSteps ?? []) {
          assert.notEqual(step.status, "running");
        }
      } finally {
        verifyStore.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("close() preserves already-streamed partial text when settling an active foreground draft", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b6-7-close-partial-"));
    const dbPath = join(dir, "relay.db");
    const keyPath = join(dir, "relay.db.key");
    const now = 1_766_376_640_000;

    let draftPersisted!: () => void;
    const draftPersistedReady = new Promise<void>((resolve) => {
      draftPersisted = resolve;
    });
    const partialReply = "已经帮你打开主界面并完成了前 5 步检查，接下来准备进入关卡。";

    const store1 = new Store(dbPath);
    const assistant1 = new Assistant({
      store: store1,
      workspace: store1.workspace(new Sealer(keyPath)),
      host: makeHost(),
      confirm: "never",
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => now,
      llm: async (req: LlmRequest): Promise<LlmResult> => {
        req.onText?.(partialReply);
        draftPersisted();
        return await new Promise<LlmResult>((_resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          if (req.signal?.aborted) onAbort();
          else req.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    });

    try {
      assistant1.say("继续执行");
      await draftPersistedReady;

      const midFlight = store1
        .listAssistantItems<AssistantItem>(50)
        .find((item) => item.role === "assistant" && item.streaming === true);
      assert.ok(midFlight, "partial text draft should be persisted with streaming:true");

      assistant1.close();
      store1.close();
      await new Promise((r) => setTimeout(r, 20));

      const verifyStore = new Store(dbPath);
      try {
        const persisted = verifyStore
          .listAssistantItems<AssistantItem>(50)
          .find((item) => item.id === midFlight.id);
        assert.ok(persisted);
        assert.equal(persisted.streaming, false);
        assert.equal(persisted.thinkingStreaming, false);
        assert.equal(persisted.text, partialReply);
      } finally {
        verifyStore.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("constructor() heals zombie streaming/thinkingStreaming/running-traceStep rows after SIGKILL and is strictly idempotent on second restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b6-7-hard-crash-heal-"));
    const dbPath = join(dir, "relay.db");
    const keyPath = join(dir, "relay.db.key");
    const now = 1_766_376_650_000;

    // Seed SQLite directly to simulate SIGKILL / OOM kill leaving zombie rows behind.
    const seedStore = new Store(dbPath);
    try {
      const zombieEmpty: AssistantItem = {
        id: "amxy6pstt325651",
        ts: now - 120_000,
        role: "assistant",
        text: "",
        streaming: true,
        thinkingStreaming: true,
        traceSteps: [
          { id: "st-1", kind: "tool", title: "查看屏幕截图", status: "done", startedAt: now - 119_000 },
          { id: "st-2", kind: "thinking", title: "深度推演中", status: "running", startedAt: now - 117_000 },
        ],
      };
      const zombiePartial: AssistantItem = {
        id: "amxy6pstt325652",
        ts: now - 90_000,
        role: "assistant",
        text: "前面 3 步已经查好了，我马上汇总。",
        streaming: true,
        thinkingStreaming: false,
      };
      const zombieRunningStepOnly: AssistantItem = {
        id: "amxy6pstt325653",
        ts: now - 60_000,
        role: "assistant",
        text: "",
        streaming: false,
        thinkingStreaming: false,
        traceSteps: [
          { id: "st-3", kind: "tool", title: "等待工具返回", status: "running", startedAt: now - 59_000 },
        ],
      };
      const healthyFinished: AssistantItem = {
        id: "amxy6pstt325654",
        ts: now - 30_000,
        role: "assistant",
        text: "正常已完成的回复。",
        streaming: false,
        thinkingStreaming: false,
        traceSteps: [
          { id: "st-4", kind: "tool", title: "读取状态", status: "done", startedAt: now - 30_000 },
        ],
      };
      seedStore.putAssistantItem(zombieEmpty.id, zombieEmpty.ts, zombieEmpty);
      seedStore.putAssistantItem(zombiePartial.id, zombiePartial.ts, zombiePartial);
      seedStore.putAssistantItem(zombieRunningStepOnly.id, zombieRunningStepOnly.ts, zombieRunningStepOnly);
      seedStore.putAssistantItem(healthyFinished.id, healthyFinished.ts, healthyFinished);
    } finally {
      seedStore.close();
    }

    // Restart #1: constructor heals all 3 interrupted rows and persists them, leaving the healthy row untouched.
    const store1 = new Store(dbPath);
    const writesOnFirstRestart: string[] = [];
    const origPut1 = store1.putAssistantItem.bind(store1);
    store1.putAssistantItem = (id: string, ts: number, item: unknown) => {
      writesOnFirstRestart.push(id);
      return origPut1(id, ts, item);
    };
    const assistant1 = new Assistant({
      store: store1,
      workspace: store1.workspace(new Sealer(keyPath)),
      host: makeHost(),
      confirm: "never",
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => now,
      llm: async (): Promise<LlmResult> => ({ content: [], stopReason: "end_turn", model: "test" }),
    });

    try {
      assert.deepEqual(writesOnFirstRestart, ["amxy6pstt325651", "amxy6pstt325652", "amxy6pstt325653"]);

      const byId = new Map(assistant1.state().items.map((item) => [item.id, item]));
      const healedEmpty = byId.get("amxy6pstt325651")!;
      assert.equal(healedEmpty.streaming, false);
      assert.equal(healedEmpty.thinkingStreaming, false);
      assert.equal(healedEmpty.text, EXPECTED_SHUTDOWN_NOTE);
      assert.deepEqual(
        healedEmpty.traceSteps?.map((s) => s.status),
        ["done", "done"],
      );

      const healedPartial = byId.get("amxy6pstt325652")!;
      assert.equal(healedPartial.streaming, false);
      assert.equal(healedPartial.thinkingStreaming, false);
      assert.equal(healedPartial.text, "前面 3 步已经查好了，我马上汇总。");

      const healedStepOnly = byId.get("amxy6pstt325653")!;
      assert.equal(healedStepOnly.streaming, false);
      assert.equal(healedStepOnly.thinkingStreaming, false);
      assert.equal(healedStepOnly.text, EXPECTED_SHUTDOWN_NOTE);
      assert.deepEqual(
        healedStepOnly.traceSteps?.map((s) => s.status),
        ["done"],
      );

      const untouched = byId.get("amxy6pstt325654")!;
      assert.equal(untouched.text, "正常已完成的回复。");
      assert.equal(untouched.streaming, false);
    } finally {
      assistant1.close();
      store1.close();
    }

    // Restart #2: strictly idempotent — 0 writes to SQLite!
    const store2 = new Store(dbPath);
    const writesOnSecondRestart: string[] = [];
    const origPut2 = store2.putAssistantItem.bind(store2);
    store2.putAssistantItem = (id: string, ts: number, item: unknown) => {
      writesOnSecondRestart.push(id);
      return origPut2(id, ts, item);
    };
    const assistant2 = new Assistant({
      store: store2,
      workspace: store2.workspace(new Sealer(keyPath)),
      host: makeHost(),
      confirm: "never",
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => now + 5_000,
      llm: async (): Promise<LlmResult> => ({ content: [], stopReason: "end_turn", model: "test" }),
    });
    try {
      assert.deepEqual(
        writesOnSecondRestart,
        [],
        "second restart must be 100% idempotent with zero SQLite rewrites",
      );
      const persistedEmpty = assistant2.state().items.find((item) => item.id === "amxy6pstt325651");
      assert.equal(persistedEmpty?.streaming, false);
      assert.equal(persistedEmpty?.text, EXPECTED_SHUTDOWN_NOTE);
    } finally {
      assistant2.close();
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
