/**
 * Regression tests for `archiveAssistantThread` snapshot & fallback isolation:
 * 1. Archiving active Thread A snapshots A's live items safely, switches active thread to B,
 *    restores B's original items into `assistantStore`, and prevents subsequent
 *    `syncLiveAssistantThread("main")` from overwriting B's history or metadata.
 * 2. Archiving the final remaining non-archived thread automatically creates a clean active
 *    thread instead of stranding the user in an archived thread.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { assistantStore } from "../src/lib/assistant.ts";
import {
  archiveAssistantThread,
  assistantThreadStore,
  seedAssistantThreadsForPreview,
  selectAssistantThread,
  syncLiveAssistantThread,
} from "../src/lib/assistantThreadStore.ts";
import { settingsStore } from "../src/lib/store.ts";

function makeItem(id: string, role: "user" | "assistant", text: string, ts: number): AssistantItem {
  return { id, role, text, ts };
}

describe("assistantThreadStore archive isolation regression", () => {
  test("archiving active thread A preserves B's history and A's archived snapshot across syncLiveAssistantThread", () => {
    const now = 1_767_300_000_000;
    settingsStore.set({ server: "https://pocket.example.com", deviceId: "viewer-archive-test" });

    const itemsA: AssistantItem[] = [
      makeItem("a-1", "user", "排查支付回调超时", now - 20_000),
      makeItem("a-2", "assistant", "已定位到上游重试队列积压。", now - 10_000),
    ];
    const itemsB: AssistantItem[] = [
      makeItem("b-1", "user", "整理本周发布清单", now - 60_000),
      makeItem("b-2", "assistant", "本周发布清单共 5 项核心交付。", now - 50_000),
    ];

    seedAssistantThreadsForPreview(
      [
        {
          id: "thr_a",
          assistantId: "main",
          title: "支付回调排查",
          preview: "已定位到上游重试队列积压。",
          pinned: false,
          status: "idle",
          unreadCount: 0,
          messageCount: 2,
          lastActiveAt: now - 10_000,
          createdAt: now - 30_000,
        },
        {
          id: "thr_b",
          assistantId: "main",
          title: "本周发布清单",
          preview: "本周发布清单共 5 项核心交付。",
          pinned: false,
          status: "idle",
          unreadCount: 0,
          messageCount: 2,
          lastActiveAt: now - 50_000,
          createdAt: now - 70_000,
        },
      ],
      {
        activeThreadId: "thr_a",
        itemsByThreadId: { thr_a: itemsA, thr_b: itemsB },
      },
    );

    // Simulate live stage currently displaying A with an unsaved newer turn
    const liveItemsA = [...itemsA, makeItem("a-3", "user", "补充一条最新日志", now - 2_000)];
    assistantStore.set((prev) => ({ ...prev, items: liveItemsA, busy: false }));

    const resetSeqBefore = assistantStore.get().resetSeq;
    archiveAssistantThread("thr_a", true, "main");

    // Active thread switched to B and assistantStore immediately restored B's items
    assert.equal(assistantThreadStore.get().activeThreadIdByAssistant.main, "thr_b");
    assert.deepEqual(
      assistantStore.get().items.map((x) => x.id),
      ["b-1", "b-2"],
    );
    assert.ok(assistantStore.get().resetSeq > resetSeqBefore);

    // Next-frame sync must NOT overwrite B with A's messages
    syncLiveAssistantThread("main");
    const afterSync = assistantThreadStore.get();
    assert.deepEqual(
      afterSync.itemsByThreadId.thr_b?.map((x) => x.id),
      ["b-1", "b-2"],
    );
    assert.deepEqual(
      afterSync.itemsByThreadId.thr_a?.map((x) => x.id),
      ["a-1", "a-2", "a-3"],
    );
    const recB = afterSync.threadsByAssistant.main?.find((t) => t.id === "thr_b")!;
    assert.equal(recB.title, "本周发布清单");
    assert.equal(recB.preview, "本周发布清单共 5 项核心交付。");

    // Restoring A later brings back A's complete snapshotted items
    selectAssistantThread("thr_a", "main");
    assert.deepEqual(
      assistantStore.get().items.map((x) => x.id),
      ["a-1", "a-2", "a-3"],
    );
  });

  test("archiving the only active thread spawns a fresh active thread with empty items", () => {
    const now = 1_767_300_100_000;
    settingsStore.set({ server: "https://pocket.example.com", deviceId: "viewer-archive-all" });

    const onlyItems = [makeItem("only-1", "user", "唯一会话消息", now - 5_000)];
    seedAssistantThreadsForPreview(
      [
        {
          id: "thr_only",
          assistantId: "main",
          title: "唯一话题",
          preview: "唯一会话消息",
          pinned: false,
          status: "idle",
          unreadCount: 0,
          messageCount: 1,
          lastActiveAt: now - 5_000,
          createdAt: now - 10_000,
        },
      ],
      { activeThreadId: "thr_only", itemsByThreadId: { thr_only: onlyItems } },
    );
    assistantStore.set((prev) => ({ ...prev, items: onlyItems, busy: false }));

    archiveAssistantThread("thr_only", true, "main");

    const st = assistantThreadStore.get();
    const activeId = st.activeThreadIdByAssistant.main!;
    assert.notEqual(activeId, "thr_only");
    const activeRec = st.threadsByAssistant.main?.find((t) => t.id === activeId);
    assert.ok(activeRec, "fresh active thread must be created");
    assert.equal(activeRec.status, "idle");
    assert.deepEqual(assistantStore.get().items, []);
    assert.deepEqual(
      st.itemsByThreadId.thr_only?.map((x) => x.id),
      ["only-1"],
    );
  });
});
