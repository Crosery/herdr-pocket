/**
 * Permanent P0 Desktop Regression Suite (`TICK-B12-UNREAD-BADGE`):
 * End-to-end verification of `apps/desktop/src/lib/assistant.ts` unread badge integrity:
 * - Booting from `applyAssistantState` (120 items) followed by out-of-window historical
 *   `acknowledged: true` replay storm (reproducing the production "83 Bug") keeps `unread === 0`.
 * - Actionable Tier-1 notice increments unread to `1`, and remote cross-device ack decrements to `0`.
 * - Tier-0 non-urgent silent notices produce `0` unread increments; Tier-0 `urgent: true`, Tier-2,
 *   and legacy `triageTier === undefined` notices increment cleanly.
 * - `reset-clear`, `remote-reset`, `server-switch`, and `onAssistantFrame({ type: "assistant_reset" })`
 *   all clear `unread === 0` and `unreadNoticeIds === []`.
 * - Direct protected-test `{ unread: 0 }` reset compatibility never resurrects stale IDs.
 * - Cap-200 eviction and snapshot ack reconciliation maintain `unread === unreadNoticeIds.length`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_INITIAL_SYNC_LIMIT,
  isActionableUnreadNotice,
  type AssistantItem,
  type AssistantState,
  type AssistantTriageTier,
  type Notice,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import {
  ackAssistantIncident,
  acquireAssistantWatch,
  applyAssistantState,
  assistantStore,
  getAssistantWatchRefCount,
  onAssistantFrame,
  resetAssistantThreadFences,
  setAssistantWatching,
  upsertAssistantItem,
} from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";

const HISTORICAL_REPLAY_BURST = 83;
const CANONICAL_HISTORY_CAP = 200;
const BASE_TS = 1_700_100_000_000;

function makeNotice(
  id: string,
  ts: number,
  opts: {
    triageTier?: AssistantTriageTier;
    noticeTier?: AssistantTriageTier;
    urgent?: boolean;
    acknowledged?: boolean;
    noticeAcknowledged?: boolean;
    incidentKey?: string;
    includeNotice?: boolean;
  } = {},
): AssistantItem {
  const notice: Notice | undefined =
    opts.includeNotice === false
      ? undefined
      : {
          id: `nt-${id}`,
          kind: "done",
          title: `Notice ${id}`,
          body: `Body ${id}`,
          ts,
          ...(opts.noticeTier !== undefined ? { triageTier: opts.noticeTier } : {}),
          ...(opts.urgent !== undefined ? { urgent: opts.urgent } : {}),
          ...(opts.noticeAcknowledged !== undefined ? { acknowledged: opts.noticeAcknowledged } : {}),
          ...(opts.incidentKey ? { incidentKey: opts.incidentKey } : {}),
        };
  return {
    id,
    ts,
    role: "notice",
    text: `Notice ${id}`,
    ...(opts.triageTier !== undefined ? { triageTier: opts.triageTier } : {}),
    ...(opts.acknowledged !== undefined ? { acknowledged: opts.acknowledged } : {}),
    ...(opts.incidentKey ? { incidentKey: opts.incidentKey } : {}),
    ...(notice ? { notice } : {}),
  };
}

function makeState(items: AssistantItem[]): AssistantState {
  return {
    items,
    busy: false,
    ready: true,
    voice: false,
    model: "test-model",
    reminders: [],
  };
}

function drainWatchers(): void {
  while (getAssistantWatchRefCount() > 0) {
    setAssistantWatching(false);
  }
}

function assertStoreInvariant(label: string): void {
  const s = assistantStore.get();
  assert.equal(s.unread, s.unreadNoticeIds.length, `${label}: unread must equal unreadNoticeIds.length`);
  const visibleActionable = s.items.filter(isActionableUnreadNotice).length;
  assert.ok(
    s.unread <= visibleActionable,
    `${label}: unread (${s.unread}) must never exceed visible actionable notices (${visibleActionable})`,
  );
}

describe("P0 Desktop: Assistant unread badge zero-drift & cross-device Ack-Stop reconciliation", () => {
  test("120-item boot + 83 historical acknowledged replays + cap-evicted old unacked replay produce zero badge drift", () => {
    const prevAssistant = assistantStore.get();
    const prevServer = settingsStore.get().server;
    try {
      drainWatchers();
      settingsStore.set({ server: null });
      resetAssistantThreadFences("server-switch");

      const initial120: AssistantItem[] = Array.from({ length: ASSISTANT_INITIAL_SYNC_LIMIT }, (_, idx) =>
        makeNotice(`boot-${idx}`, BASE_TS + idx * 1_000, {
          triageTier: idx % 2 === 0 ? 0 : 1,
          acknowledged: idx % 3 === 0,
          noticeAcknowledged: idx % 3 === 0,
        }),
      );
      applyAssistantState(makeState(initial120));
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);

      // Replays of 83 out-of-window historical already-acknowledged notices (exact production 83 Bug pattern)
      for (let i = 0; i < HISTORICAL_REPLAY_BURST; i += 1) {
        const replay = makeNotice(`hist-ack-${i}`, BASE_TS - (HISTORICAL_REPLAY_BURST - i) * 1_000, {
          triageTier: 1,
          acknowledged: true,
          noticeAcknowledged: true,
        });
        onAssistantFrame({ type: "assistant_item", item: replay } as ServerFrame);
        assert.equal(assistantStore.get().unread, 0, `historical replay #${i} must keep unread === 0`);
        assertStoreInvariant(`historical-ack-${i}`);
      }

      // Even an ancient unacknowledged Tier-2 notice that is immediately evicted by cap-200 keeps unread === 0
      const fullWindow: AssistantItem[] = Array.from({ length: CANONICAL_HISTORY_CAP }, (_, idx) => ({
        id: `recent-${idx}`,
        ts: BASE_TS + 500_000 + idx * 1_000,
        role: "assistant",
        text: `Recent ${idx}`,
      }));
      applyAssistantState(makeState(fullWindow));
      const ancientUnacked = makeNotice("ancient-unacked", BASE_TS - 999_000, { triageTier: 2, urgent: true });
      upsertAssistantItem(ancientUnacked);
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);
      assertStoreInvariant("cap-evicted-ancient-unacked");
    } finally {
      drainWatchers();
      settingsStore.set({ server: prevServer });
      assistantStore.set(prevAssistant);
    }
  });

  test("Tier-1 arrival -> remote cross-device ack clears unread; Tier-0 silent skipped while Tier-0 urgent, Tier-2, and legacy undefined increment", () => {
    const prevAssistant = assistantStore.get();
    const prevServer = settingsStore.get().server;
    try {
      drainWatchers();
      settingsStore.set({ server: null });
      resetAssistantThreadFences("server-switch");
      applyAssistantState(makeState([]));

      // 1. Tier-1 notice arrives while unwatched -> unread = 1
      const t1 = makeNotice("n-tier1", BASE_TS + 1_000, { triageTier: 1, incidentKey: "inc-t1" });
      onAssistantFrame({ type: "assistant_item", item: t1 } as ServerFrame);
      assert.equal(assistantStore.get().unread, 1);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, ["n-tier1"]);

      // Remote cross-device ack arrives -> unread immediately decrements to 0
      const t1Acked = makeNotice("n-tier1", BASE_TS + 1_000, {
        triageTier: 1,
        incidentKey: "inc-t1",
        acknowledged: true,
        noticeAcknowledged: true,
      });
      onAssistantFrame({ type: "assistant_item", item: t1Acked } as ServerFrame);
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);

      // 2. Tier-0 non-urgent notices (top-level or nested) do NOT increment unread
      upsertAssistantItem(makeNotice("n-tier0-a", BASE_TS + 2_000, { triageTier: 0 }));
      upsertAssistantItem(makeNotice("n-tier0-b", BASE_TS + 2_500, { noticeTier: 0, urgent: false }));
      assert.equal(assistantStore.get().unread, 0);

      // 3. Tier-0 WITH urgent: true -> unread = 1
      upsertAssistantItem(makeNotice("n-tier0-urgent", BASE_TS + 3_000, { triageTier: 0, urgent: true }));
      assert.equal(assistantStore.get().unread, 1);

      // 4. Tier-2 notice -> unread = 2
      upsertAssistantItem(makeNotice("n-tier2", BASE_TS + 4_000, { triageTier: 2, urgent: true }));
      assert.equal(assistantStore.get().unread, 2);

      // 5. Legacy notice with triageTier === undefined -> unread = 3
      upsertAssistantItem(makeNotice("n-legacy", BASE_TS + 5_000, { includeNotice: false }));
      assert.equal(assistantStore.get().unread, 3);
      assertStoreInvariant("tier-filtering");

      // Acquiring watch clears both unread and unreadNoticeIds
      const release = acquireAssistantWatch();
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);
      release();
    } finally {
      drainWatchers();
      settingsStore.set({ server: prevServer });
      assistantStore.set(prevAssistant);
    }
  });

  test("reset-clear, remote-reset, server-switch, protected-test set({ unread: 0 }), cap eviction, snapshot ack, and ackAssistantIncident rollback all preserve invariants", async () => {
    const prevAssistant = assistantStore.get();
    const prevServer = settingsStore.get().server;
    const origFetch = globalThis.fetch;
    try {
      drainWatchers();
      settingsStore.set({ server: null });
      resetAssistantThreadFences("server-switch");

      // reset-clear clears unread
      upsertAssistantItem(makeNotice("r1", BASE_TS + 1_000, { triageTier: 1 }));
      assert.equal(assistantStore.get().unread, 1);
      resetAssistantThreadFences("reset-clear");
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);

      // remote-reset (and assistant_reset WS frame) clears unread
      upsertAssistantItem(makeNotice("r2", BASE_TS + 2_000, { triageTier: 1 }));
      assert.equal(assistantStore.get().unread, 1);
      onAssistantFrame({ type: "assistant_reset" } as ServerFrame);
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);

      // Protected-test direct `{ unread: 0 }` reset compatibility
      upsertAssistantItem(makeNotice("compat-1", BASE_TS + 3_000, { triageTier: 1 }));
      assert.equal(assistantStore.get().unread, 1);
      assistantStore.set({ unread: 0 });
      upsertAssistantItem(makeNotice("compat-2", BASE_TS + 4_000, { triageTier: 1 }));
      assert.equal(assistantStore.get().unread, 1);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, ["compat-2"]);

      // Snapshot refresh acknowledging compat-2 clears unread to 0
      applyAssistantState(
        makeState([
          makeNotice("compat-2", BASE_TS + 4_000, { triageTier: 1, acknowledged: true, noticeAcknowledged: true }),
        ]),
      );
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);

      // Cap-200 eviction automatically removes evicted unread notice
      const evictedNotice = makeNotice("evict-me", BASE_TS + 5_000, { triageTier: 1 });
      upsertAssistantItem(evictedNotice);
      assert.equal(assistantStore.get().unread, 1);
      for (let i = 0; i < CANONICAL_HISTORY_CAP; i += 1) {
        upsertAssistantItem({
          id: `push-${i}`,
          ts: BASE_TS + 10_000 + i * 100,
          role: "user",
          text: `msg ${i}`,
        });
      }
      assert.equal(assistantStore.get().unread, 0);
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);
      assertStoreInvariant("after-cap-eviction");

      // Optimistic ackAssistantIncident clears unread while unwatched and restores on HTTP 500 rollback
      settingsStore.set({ server: "https://pocket.example.com" });
      resetAssistantThreadFences("reset-clear");
      upsertAssistantItem(makeNotice("ack-local", BASE_TS + 50_000, { triageTier: 2, incidentKey: "inc-local" }));
      assert.equal(assistantStore.get().unread, 1);
      globalThis.fetch = (async () => new Response("error", { status: 500 })) as typeof fetch;
      const failedAck = await ackAssistantIncident("inc-local", "app");
      assert.equal(failedAck.ok, false);
      assert.equal(assistantStore.get().unread, 1, "failed ack rollback must restore unread notice cleanly");
      assert.deepEqual(assistantStore.get().unreadNoticeIds, ["ack-local"]);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const okAck = await ackAssistantIncident("inc-local", "app");
      assert.equal(okAck.ok, true);
      assert.equal(assistantStore.get().unread, 0, "successful local ack must clear unread badge");
      assert.deepEqual(assistantStore.get().unreadNoticeIds, []);
    } finally {
      globalThis.fetch = origFetch;
      drainWatchers();
      settingsStore.set({ server: prevServer });
      assistantStore.set(prevAssistant);
    }
  });
});
