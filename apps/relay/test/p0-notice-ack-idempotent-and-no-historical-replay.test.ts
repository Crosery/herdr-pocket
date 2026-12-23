/**
 * Permanent P0 Relay Regression Suite (`TICK-B12-UNREAD-BADGE`):
 * Verifies Relay `onUpdateNoticeAck` idempotent Ack-Stop & sync-window broadcast fencing:
 * 1. With 250 historical notices seeded beyond `ASSISTANT_INITIAL_SYNC_LIMIT` (120) sharing an
 *    `incidentKey`, the first `acknowledgeIncident` persists all 250 items cleanly in memory + SQLite
 *    but broadcasts ONLY items inside the active 120-item client initial sync window (0 out-of-window
 *    historical replay storms).
 * 2. A second `acknowledgeIncident` on the same `incidentKey` is strictly idempotent and emits **0**
 *    `assistant_item` frames.
 * 3. Every in-window ack broadcast carries `acknowledged: true` & `notice.acknowledged: true` and
 *    produces **0** unread increments on an unwatched client initialized from `state()`, while
 *    immediately decrementing an unread live Tier-1 notice to `0`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_INITIAL_SYNC_LIMIT,
  reconcileAssistantUnreadIds,
  type AssistantItem,
  type Notice,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

const TOTAL_SEEDED_NOTICES = 250;
const BASE_TS = 1_700_000_000_000;
const SHARED_INCIDENT_KEY = "inc-build-pipeline-01";
const ORDINARY_INCIDENT_KEY = "inc-ordinary-item-02";

function makePersistedNoticeItem(index: number, incidentKey: string, alreadyAcked = false): AssistantItem {
  const ts = BASE_TS + index * 1_000;
  const notice: Notice = {
    id: `notice-hist-${index}`,
    kind: "blocked",
    verdict: "decide",
    title: `Build alert #${index}`,
    body: `Pipeline checkpoint ${index} awaiting decision`,
    triageTier: 1,
    incidentKey,
    dedupKey: incidentKey,
    ...(alreadyAcked ? { acknowledged: true, acknowledgedAt: ts + 50, acknowledgedBy: "Herdr Pocket" } : {}),
    ts,
  };
  return {
    id: `item-hist-${index}`,
    ts,
    role: "notice",
    text: notice.body,
    triageTier: 1,
    incidentKey,
    ...(alreadyAcked ? { acknowledged: true, acknowledgedAt: ts + 50, acknowledgedBy: "Herdr Pocket" } : {}),
    notice,
  };
}

function createHarness(store: Store, frames: ServerFrame[]): Assistant {
  return new Assistant({
    store,
    host: {
      devices: () => [],
      agents: () => [],
      toViewers: (frame) => {
        frames.push(frame);
      },
      log: () => {},
      logs: () => [],
      call: (async () => ({})) as never,
    },
    llm: async () => ({
      model: "test-model",
      content: [{ type: "text" as const, text: "收到。" }],
      stopReason: "end_turn",
    }),
  });
}

describe("P0 Relay: Idempotent Notice Ack-Stop & No Out-Of-Window Historical Replay", () => {
  test("250 historical notices: first ack skips out-of-window broadcasts, second ack emits 0 frames, unwatched client stays at unread=0", () => {
    const store = new Store(":memory:");
    const frames: ServerFrame[] = [];

    // Seed 250 notices sharing SHARED_INCIDENT_KEY (0..129 are older than the 120-item client window;
    // 130..249 are inside the client initial sync window; mark index 245 pre-acknowledged to verify skip).
    const preAckedInWindowIdx = TOTAL_SEEDED_NOTICES - 5;
    for (let i = 0; i < TOTAL_SEEDED_NOTICES; i += 1) {
      const item = makePersistedNoticeItem(i, SHARED_INCIDENT_KEY, i === preAckedInWindowIdx);
      store.putAssistantItem(item.id, item.ts, item);
      if (item.notice) {
        store.putNotice(item.notice.id, item.notice.ts, item.notice);
      }
    }

    const asst = createHarness(store, frames);
    try {
      const initialState = asst.state();
      assert.equal(initialState.items.length, ASSISTANT_INITIAL_SYNC_LIMIT);
      const windowStart = TOTAL_SEEDED_NOTICES - ASSISTANT_INITIAL_SYNC_LIMIT;
      assert.equal(initialState.items[0]!.id, `item-hist-${windowStart}`);
      assert.equal(initialState.items[initialState.items.length - 1]!.id, `item-hist-${TOTAL_SEEDED_NOTICES - 1}`);

      // Simulate an unwatched client booted from GET /v1/assistant
      let clientItems: AssistantItem[] = initialState.items.slice();
      let clientUnreadIds: string[] = [];
      let clientUnread = 0;

      // Clear any startup frames before triggering first ack
      frames.length = 0;

      const firstAck = asst.acknowledgeIncident(SHARED_INCIDENT_KEY, { channel: "app", actor: "Owner" });
      assert.equal(firstAck.acknowledged, true);

      const firstItemFrames = frames.filter(
        (f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item",
      );

      // Must NEVER broadcast out-of-window historical notices (index < windowStart)
      for (const frame of firstItemFrames) {
        const numericIdx = Number(frame.item.id.replace("item-hist-", ""));
        assert.ok(
          numericIdx >= windowStart,
          `Relay broadcast out-of-window historical item ${frame.item.id} (windowStart=${windowStart})`,
        );
        assert.notEqual(
          numericIdx,
          preAckedInWindowIdx,
          "Relay must skip already-acknowledged in-window item during first ack",
        );
        assert.equal(frame.item.acknowledged, true, "Broadcast ack frame must carry item.acknowledged=true");
        assert.equal(frame.item.notice?.acknowledged, true, "Broadcast ack frame must carry notice.acknowledged=true");
      }

      // Exact count: 120 in-window items minus 1 already-acknowledged item = 119 broadcasts
      assert.equal(firstItemFrames.length, ASSISTANT_INITIAL_SYNC_LIMIT - 1);

      // Feed every single broadcast frame into an unwatched client reconciler -> strictly 0 unread drift
      for (const frame of firstItemFrames) {
        const idx = clientItems.findIndex((x) => x.id === frame.item.id);
        const isNew = idx < 0;
        const nextItems = isNew
          ? [...clientItems, frame.item].sort((a, b) => a.ts - b.ts).slice(-200)
          : clientItems.map((x, i) => (i === idx ? frame.item : x));
        const reconciled = reconcileAssistantUnreadIds({
          prevUnreadIds: clientUnreadIds,
          prevUnreadCount: clientUnread,
          nextItems,
          incomingItem: frame.item,
          isNewIncoming: isNew,
          watching: false,
        });
        clientItems = nextItems;
        clientUnreadIds = reconciled.unreadNoticeIds;
        clientUnread = reconciled.unread;
        assert.equal(clientUnread, 0, "Ack broadcast must never increment unwatched client badge");
      }

      // Out-of-window historical items WERE silently persisted as acknowledged in SQLite
      const allPersisted = store.listAssistantItems<AssistantItem>(TOTAL_SEEDED_NOTICES);
      assert.equal(allPersisted.length, TOTAL_SEEDED_NOTICES);
      const oldestPersisted = allPersisted[0]!;
      assert.equal(oldestPersisted.id, "item-hist-0");
      assert.equal(oldestPersisted.acknowledged, true);
      assert.equal(oldestPersisted.notice?.acknowledged, true);

      // Second acknowledgeIncident on the exact same incidentKey -> STRICTLY 0 broadcast frames!
      frames.length = 0;
      const secondAck = asst.acknowledgeIncident(SHARED_INCIDENT_KEY, { channel: "app", actor: "Owner" });
      assert.equal(secondAck.acknowledged, true);
      const secondItemFrames = frames.filter((f) => f.type === "assistant_item");
      assert.equal(secondItemFrames.length, 0, "Second ack on already-acknowledged incident must emit 0 broadcasts");
    } finally {
      asst.close();
      store.close();
    }
  });

  test("In-window live Tier-1 notice ack decrements unwatched client unread from 1 to 0, and ordinary incident items obey the same window + idempotency", () => {
    const store = new Store(":memory:");
    const frames: ServerFrame[] = [];

    // Seed 130 filler + 1 old ordinary item (out of 120-item window) + 1 fresh ordinary item + 1 fresh Tier-1 notice
    const oldOrdinary: AssistantItem = {
      id: "ord-old",
      ts: BASE_TS,
      role: "assistant",
      text: "Old ordinary incident summary",
      incidentKey: ORDINARY_INCIDENT_KEY,
    };
    store.putAssistantItem(oldOrdinary.id, oldOrdinary.ts, oldOrdinary);

    for (let i = 1; i <= ASSISTANT_INITIAL_SYNC_LIMIT + 5; i += 1) {
      const filler: AssistantItem = {
        id: `filler-${i}`,
        ts: BASE_TS + i * 1_000,
        role: "assistant",
        text: `Filler ${i}`,
      };
      store.putAssistantItem(filler.id, filler.ts, filler);
    }

    const freshOrdinary: AssistantItem = {
      id: "ord-fresh",
      ts: BASE_TS + 200_000,
      role: "assistant",
      text: "Recent ordinary incident summary",
      incidentKey: ORDINARY_INCIDENT_KEY,
    };
    store.putAssistantItem(freshOrdinary.id, freshOrdinary.ts, freshOrdinary);

    const liveNoticeKey = "inc-live-tier1";
    const liveNotice = makePersistedNoticeItem(999, liveNoticeKey, false);
    liveNotice.ts = BASE_TS + 210_000;
    liveNotice.notice!.ts = liveNotice.ts;
    store.putAssistantItem(liveNotice.id, liveNotice.ts, liveNotice);
    store.putNotice(liveNotice.notice!.id, liveNotice.notice!.ts, liveNotice.notice!);

    const asst = createHarness(store, frames);
    try {
      // Unwatched client received liveNotice and currently shows unread === 1
      let clientItems = asst.state().items;
      const beforeAck = reconcileAssistantUnreadIds({
        prevUnreadIds: [],
        prevUnreadCount: 0,
        nextItems: clientItems,
        incomingItem: liveNotice,
        isNewIncoming: true,
        watching: false,
      });
      assert.equal(beforeAck.unread, 1);
      assert.deepEqual(beforeAck.unreadNoticeIds, [liveNotice.id]);

      // Acknowledge liveNoticeKey -> broadcasts the single in-window notice with acknowledged: true
      frames.length = 0;
      asst.acknowledgeIncident(liveNoticeKey, { channel: "feishu", actor: "Owner" });
      const liveAckFrames = frames.filter(
        (f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item",
      );
      assert.equal(liveAckFrames.length, 1);
      assert.equal(liveAckFrames[0]!.item.id, liveNotice.id);
      assert.equal(liveAckFrames[0]!.item.acknowledged, true);

      const ackedItem = liveAckFrames[0]!.item;
      clientItems = clientItems.map((it) => (it.id === ackedItem.id ? ackedItem : it));
      const afterAck = reconcileAssistantUnreadIds({
        prevUnreadIds: beforeAck.unreadNoticeIds,
        prevUnreadCount: beforeAck.unread,
        nextItems: clientItems,
        incomingItem: ackedItem,
        isNewIncoming: false,
        watching: false,
      });
      assert.equal(afterAck.unread, 0);
      assert.deepEqual(afterAck.unreadNoticeIds, []);

      // Ordinary items: out-of-window `ord-old` is silently persisted (NOT broadcast); `ord-fresh` IS broadcast once
      frames.length = 0;
      asst.acknowledgeIncident(ORDINARY_INCIDENT_KEY, { channel: "app", actor: "Owner" });
      const ordFrames1 = frames.filter(
        (f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item",
      );
      assert.deepEqual(
        ordFrames1.map((f) => f.item.id),
        ["ord-fresh"],
      );
      const persistedOld = store.listAssistantItems<AssistantItem>(200).find((x) => x.id === "ord-old");
      assert.equal(persistedOld?.acknowledged, true);

      // Repeat ack on ordinary incident -> 0 frames
      frames.length = 0;
      asst.acknowledgeIncident(ORDINARY_INCIDENT_KEY, { channel: "app", actor: "Owner" });
      assert.equal(
        frames.filter((f) => f.type === "assistant_item").length,
        0,
      );
    } finally {
      asst.close();
      store.close();
    }
  });
});
