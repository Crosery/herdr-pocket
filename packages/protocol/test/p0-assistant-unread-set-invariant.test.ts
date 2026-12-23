/**
 * Permanent P0 Protocol Regression & Seeded PBT Suite (`TICK-B12-UNREAD-BADGE`):
 * Verifies the shared Assistant unread-notice set reconciliation SSOT:
 * - `isActionableUnreadNotice` filters non-notices, acknowledged notices, and Tier-0 non-urgent noise
 *   while preserving Tier >= 1, urgent Tier-0 overrides, and legacy `triageTier === undefined` notices.
 * - `reconcileAssistantUnreadIds` guarantees at every transition:
 *     `unread === unreadNoticeIds.length <= visibleActionableUnackedNotices.length`
 *   across 200 seeded random event streams (new notices, historical ack replays, cross-device acks,
 *   cap-200 evictions, snapshot refreshes, watch toggles, thread resets, and legacy `{ unread: 0 }` resets).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_INITIAL_SYNC_LIMIT,
  isActionableUnreadNotice,
  isSameUnreadNoticeIds,
  reconcileAssistantUnreadIds,
  type AssistantItem,
  type AssistantTriageTier,
  type Notice,
  type NoticeKind,
  type NoticeVerdict,
} from "../src/index.ts";

const CANONICAL_CAP = 200;
const PBT_SEED_COUNT = 200;
const PBT_STEPS_PER_SEED = 60;

/** Deterministic Mulberry32 PRNG for reproducible property-based testing. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function makeNoticeItem(
  id: string,
  ts: number,
  opts: {
    kind?: NoticeKind;
    verdict?: NoticeVerdict;
    triageTier?: AssistantTriageTier;
    noticeTier?: AssistantTriageTier;
    urgent?: boolean;
    acknowledged?: boolean;
    noticeAcknowledged?: boolean;
    includeNoticeObject?: boolean;
  } = {},
): AssistantItem {
  const includeNotice = opts.includeNoticeObject !== false;
  const notice: Notice | undefined = includeNotice
    ? {
        id: `nt-${id}`,
        kind: opts.kind ?? "done",
        title: `Notice ${id}`,
        body: `Body for ${id}`,
        ts,
        ...(opts.verdict !== undefined ? { verdict: opts.verdict } : {}),
        ...(opts.noticeTier !== undefined ? { triageTier: opts.noticeTier } : {}),
        ...(opts.urgent !== undefined ? { urgent: opts.urgent } : {}),
        ...(opts.noticeAcknowledged !== undefined ? { acknowledged: opts.noticeAcknowledged } : {}),
      }
    : undefined;
  return {
    id,
    ts,
    role: "notice",
    text: `Notice ${id}`,
    ...(opts.triageTier !== undefined ? { triageTier: opts.triageTier } : {}),
    ...(opts.acknowledged !== undefined ? { acknowledged: opts.acknowledged } : {}),
    ...(notice ? { notice } : {}),
  };
}

function capByTime(items: readonly AssistantItem[]): AssistantItem[] {
  return items
    .slice()
    .sort((a, b) => a.ts - b.ts)
    .slice(-CANONICAL_CAP);
}

describe("P0 Protocol: Assistant unread-notice set reconciliation & invariants", () => {
  test("ASSISTANT_INITIAL_SYNC_LIMIT is exported as positive integer SSOT and isSameUnreadNoticeIds compares accurately", () => {
    assert.equal(ASSISTANT_INITIAL_SYNC_LIMIT, 120);
    assert.equal(isSameUnreadNoticeIds([], []), true);
    assert.equal(isSameUnreadNoticeIds(["a", "b"], ["a", "b"]), true);
    assert.equal(isSameUnreadNoticeIds(["a", "b"], ["b", "a"]), false);
    assert.equal(isSameUnreadNoticeIds(["a"], ["a", "b"]), false);
    assert.equal(isSameUnreadNoticeIds(undefined, []), false);
  });

  test("isActionableUnreadNotice enforces role, acknowledged, Tier-0 noise filter, urgent override, and legacy compatibility", () => {
    // Non-notice roles never count even with high tier
    assert.equal(
      isActionableUnreadNotice({ id: "u1", ts: 1, role: "user", text: "hi", triageTier: 2 }),
      false,
    );
    assert.equal(
      isActionableUnreadNotice({ id: "a1", ts: 2, role: "assistant", text: "ok", triageTier: 2 }),
      false,
    );

    // Acknowledged on item OR nested notice never counts, even if urgent Tier 2
    assert.equal(
      isActionableUnreadNotice(makeNoticeItem("ack-top", 10, { triageTier: 2, urgent: true, acknowledged: true })),
      false,
    );
    assert.equal(
      isActionableUnreadNotice(
        makeNoticeItem("ack-nested", 11, { triageTier: 2, urgent: true, noticeAcknowledged: true }),
      ),
      false,
    );

    // Tier 0 non-urgent noise (`done/ok`, `done/progress`, `done/stopped`, `done/undefined`) never counts
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-top", 20, { triageTier: 0 })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-nested", 21, { noticeTier: 0 })), false);
    assert.equal(
      isActionableUnreadNotice(makeNoticeItem("t0-explicit-false", 22, { triageTier: 0, urgent: false })),
      false,
    );
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-done-ok", 221, { triageTier: 0, kind: "done", verdict: "ok" })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-done-progress", 222, { triageTier: 0, kind: "done", verdict: "progress" })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-done-stopped", 223, { triageTier: 0, kind: "done", verdict: "stopped" })), false);

    // Background running/paused streams NEVER count unless urgent === true
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-done-running", 224, { triageTier: 0, kind: "done", verdict: "running" })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-done-paused", 225, { triageTier: 0, kind: "done", verdict: "paused" })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-blocked-paused", 226, { triageTier: 0, kind: "blocked", verdict: "paused" })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-reminder-running", 227, { triageTier: 0, kind: "reminder", verdict: "running" })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t1-done-running", 228, { triageTier: 1, kind: "done", verdict: "running" })), false);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-running-urgent", 229, { triageTier: 0, kind: "done", verdict: "running", urgent: true })), true);

    // Product P0: Tier 0 reminders, calendar tasks, blocked approvals/decisions, and failures MUST count!
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-reminder", 230, { triageTier: 0, kind: "reminder" })), true);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-blocked-decide", 231, { triageTier: 0, kind: "blocked", verdict: "decide" })), true);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-done-failed", 232, { triageTier: 0, kind: "done", verdict: "failed" })), true);

    // Tier 0 with urgent: true DOES count
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t0-urgent", 23, { triageTier: 0, urgent: true })), true);

    // Tier 1, Tier 2, and unspecified legacy notices DO count
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t1", 30, { triageTier: 1 })), true);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t2", 31, { triageTier: 2, urgent: true })), true);
    assert.equal(isActionableUnreadNotice(makeNoticeItem("t1-nested", 32, { noticeTier: 1 })), true);
    assert.equal(
      isActionableUnreadNotice(makeNoticeItem("legacy-bare", 33, { includeNoticeObject: false })),
      true,
      "legacy notice without triageTier or notice payload must remain actionable for protected test parity",
    );
    assert.equal(isActionableUnreadNotice(makeNoticeItem("legacy-with-notice", 34)), true);
  });

  test("reconcileAssistantUnreadIds handles cross-device ack, cap eviction, out-of-window historical replay, watch, reset, and legacy unread=0 reset", () => {
    const n1 = makeNoticeItem("n1", 1000, { triageTier: 1 });
    const n2 = makeNoticeItem("n2", 1001, { triageTier: 2, urgent: true });

    // New actionable notice increments unread
    const s1 = reconcileAssistantUnreadIds({
      prevUnreadIds: [],
      prevUnreadCount: 0,
      nextItems: [n1],
      incomingItem: n1,
      isNewIncoming: true,
      watching: false,
    });
    assert.deepEqual(s1, { unreadNoticeIds: ["n1"], unread: 1 });

    // Updating existing unread notice text does not duplicate its ID
    const n1Updated = { ...n1, text: "Updated body" };
    const s1Update = reconcileAssistantUnreadIds({
      prevUnreadIds: s1.unreadNoticeIds,
      prevUnreadCount: s1.unread,
      nextItems: [n1Updated],
      incomingItem: n1Updated,
      isNewIncoming: false,
      watching: false,
    });
    assert.deepEqual(s1Update, { unreadNoticeIds: ["n1"], unread: 1 });

    // Cross-device ack immediately removes ID and decrements badge to 0
    const n1Acked = makeNoticeItem("n1", 1000, { triageTier: 1, acknowledged: true, noticeAcknowledged: true });
    const sAck = reconcileAssistantUnreadIds({
      prevUnreadIds: s1.unreadNoticeIds,
      prevUnreadCount: s1.unread,
      nextItems: [n1Acked],
      incomingItem: n1Acked,
      isNewIncoming: false,
      watching: false,
    });
    assert.deepEqual(sAck, { unreadNoticeIds: [], unread: 0 });

    // Out-of-window historical replay evicted by cap-200 never increments unread even if unacked
    const windowItems: AssistantItem[] = Array.from({ length: CANONICAL_CAP }, (_, idx) => ({
      id: `m-${idx}`,
      ts: 2000 + idx,
      role: "assistant",
      text: `msg ${idx}`,
    }));
    const evictedHistorical = makeNoticeItem("old-evicted", 50, { triageTier: 2, urgent: true });
    const cappedAfterOld = capByTime([...windowItems, evictedHistorical]);
    assert.equal(
      cappedAfterOld.some((it) => it.id === evictedHistorical.id),
      false,
    );
    const sEvicted = reconcileAssistantUnreadIds({
      prevUnreadIds: [],
      prevUnreadCount: 0,
      nextItems: cappedAfterOld,
      incomingItem: evictedHistorical,
      isNewIncoming: true,
      watching: false,
    });
    assert.deepEqual(sEvicted, { unreadNoticeIds: [], unread: 0 });

    // Out-of-window historical ack replay that still fits under cap (<200) also never increments unread
    const ackReplay = makeNoticeItem("old-acked", 10, {
      triageTier: 1,
      acknowledged: true,
      noticeAcknowledged: true,
    });
    const sAckReplay = reconcileAssistantUnreadIds({
      prevUnreadIds: [],
      prevUnreadCount: 0,
      nextItems: [ackReplay, n1],
      incomingItem: ackReplay,
      isNewIncoming: true,
      watching: false,
    });
    assert.deepEqual(sAckReplay, { unreadNoticeIds: [], unread: 0 });

    // Legacy protected-test direct `{ unread: 0 }` reset ignores stale prevUnreadIds
    const sLegacyReset = reconcileAssistantUnreadIds({
      prevUnreadIds: ["n1"],
      prevUnreadCount: 0,
      nextItems: [n1, n2],
      incomingItem: n2,
      isNewIncoming: true,
      watching: false,
    });
    assert.deepEqual(sLegacyReset, { unreadNoticeIds: ["n2"], unread: 1 });

    // Watching and reset always force zero
    assert.deepEqual(
      reconcileAssistantUnreadIds({
        prevUnreadIds: ["n1", "n2"],
        prevUnreadCount: 2,
        nextItems: [n1, n2],
        watching: true,
      }),
      { unreadNoticeIds: [], unread: 0 },
    );
    assert.deepEqual(
      reconcileAssistantUnreadIds({
        prevUnreadIds: ["n1", "n2"],
        prevUnreadCount: 2,
        nextItems: [n1, n2],
        watching: false,
        isReset: true,
      }),
      { unreadNoticeIds: [], unread: 0 },
    );
  });

  test(`Seeded PBT (${PBT_SEED_COUNT} random event streams x ${PBT_STEPS_PER_SEED} steps): unread invariant holds at EVERY step`, () => {
    for (let seed = 1; seed <= PBT_SEED_COUNT; seed += 1) {
      const rand = mulberry32(seed * 9_973 + 17);
      let items: AssistantItem[] = [];
      let unreadNoticeIds: string[] = [];
      let unread = 0;
      let watching = false;
      let clockTs = 10_000;
      let seq = 0;

      const assertInvariant = (step: number, context: string) => {
        assert.equal(
          unread,
          unreadNoticeIds.length,
          `seed=${seed} step=${step} (${context}): unread must equal unreadNoticeIds.length`,
        );
        const uniqueIds = new Set(unreadNoticeIds);
        assert.equal(
          uniqueIds.size,
          unreadNoticeIds.length,
          `seed=${seed} step=${step} (${context}): unreadNoticeIds must contain unique IDs`,
        );
        const itemMap = new Map(items.map((it) => [it.id, it]));
        for (const id of unreadNoticeIds) {
          const found = itemMap.get(id);
          assert.ok(found, `seed=${seed} step=${step} (${context}): unread ID "${id}" missing from visible items`);
          assert.equal(
            isActionableUnreadNotice(found),
            true,
            `seed=${seed} step=${step} (${context}): unread ID "${id}" is no longer actionable/unacked`,
          );
        }
        const visibleActionableCount = items.filter(isActionableUnreadNotice).length;
        assert.ok(
          unread <= visibleActionableCount,
          `seed=${seed} step=${step} (${context}): unread (${unread}) > visibleActionable (${visibleActionableCount})`,
        );
        if (watching) {
          assert.equal(unread, 0, `seed=${seed} step=${step} (${context}): watching must keep unread === 0`);
        }
      };

      for (let step = 0; step < PBT_STEPS_PER_SEED; step += 1) {
        const roll = rand();
        clockTs += 10;

        if (roll < 0.24) {
          // New notice spanning full kind x verdict x tier x urgency matrix
          const id = `n-${seed}-${++seq}`;
          const kinds: NoticeKind[] = ["done", "blocked", "reminder"];
          const verdicts: Array<NoticeVerdict | undefined> = [
            undefined,
            "ok",
            "running",
            "progress",
            "decide",
            "paused",
            "stopped",
            "failed",
          ];
          const kind = kinds[Math.floor(rand() * kinds.length)]!;
          const verdict = verdicts[Math.floor(rand() * verdicts.length)];
          const tierRoll = rand();
          const item =
            tierRoll < 0.35
              ? makeNoticeItem(id, clockTs, { kind, verdict, triageTier: 0 })
              : tierRoll < 0.48
                ? makeNoticeItem(id, clockTs, { kind, verdict, triageTier: 0, urgent: true })
                : tierRoll < 0.72
                  ? makeNoticeItem(id, clockTs, { kind, verdict, triageTier: 1 })
                  : tierRoll < 0.88
                    ? makeNoticeItem(id, clockTs, { kind, verdict, triageTier: 2, urgent: true })
                    : makeNoticeItem(id, clockTs, { includeNoticeObject: false });
          const expectedActionable = (() => {
            const urgent = item.notice?.urgent === true;
            const k = item.notice?.kind;
            const v = item.notice?.verdict;
            if ((v === "running" || v === "paused") && !urgent) return false;
            const t = item.triageTier ?? item.notice?.triageTier;
            if (t === 0 && !urgent) {
              return k === "reminder" || k === "blocked" || v === "decide" || v === "failed";
            }
            return true;
          })();
          assert.equal(
            isActionableUnreadNotice(item),
            expectedActionable,
            `seed=${seed} step=${step}: independent oracle must agree with isActionableUnreadNotice`,
          );
          const prevUnread = unread;
          const nextItems = capByTime([...items, item]);
          const res = reconcileAssistantUnreadIds({
            prevUnreadIds: unreadNoticeIds,
            prevUnreadCount: unread,
            nextItems,
            incomingItem: item,
            isNewIncoming: true,
            watching,
          });
          items = nextItems;
          unreadNoticeIds = res.unreadNoticeIds;
          unread = res.unread;
          if (!watching && !expectedActionable) {
            assert.ok(unread <= prevUnread, `seed=${seed} step=${step}: non-actionable notice must never increase unread`);
          }
          assertInvariant(step, "new-notice");
        } else if (roll < 0.4) {
          // Out-of-window historical ack replay (ancient ts)
          const id = `hist-ack-${seed}-${++seq}`;
          const replay = makeNoticeItem(id, 1 + (seq % 50), {
            triageTier: rand() < 0.5 ? 1 : 2,
            acknowledged: true,
            noticeAcknowledged: true,
          });
          const prevUnread = unread;
          const nextItems = capByTime([...items, replay]);
          const res = reconcileAssistantUnreadIds({
            prevUnreadIds: unreadNoticeIds,
            prevUnreadCount: unread,
            nextItems,
            incomingItem: replay,
            isNewIncoming: true,
            watching,
          });
          items = nextItems;
          unreadNoticeIds = res.unreadNoticeIds;
          unread = res.unread;
          assert.ok(unread <= prevUnread, `seed=${seed} step=${step}: historical ack replay must never increase unread`);
          assertInvariant(step, "historical-ack-replay");
        } else if (roll < 0.56 && items.length > 0) {
          // Cross-device ack on an existing notice
          const idx = Math.floor(rand() * items.length);
          const target = items[idx]!;
          const acked: AssistantItem = {
            ...target,
            acknowledged: true,
            ...(target.notice ? { notice: { ...target.notice, acknowledged: true } } : {}),
          };
          const nextItems = items.slice();
          nextItems[idx] = acked;
          const res = reconcileAssistantUnreadIds({
            prevUnreadIds: unreadNoticeIds,
            prevUnreadCount: unread,
            nextItems,
            incomingItem: acked,
            isNewIncoming: false,
            watching,
          });
          items = nextItems;
          unreadNoticeIds = res.unreadNoticeIds;
          unread = res.unread;
          assert.equal(unreadNoticeIds.includes(target.id), false);
          assertInvariant(step, "cross-device-ack");
        } else if (roll < 0.72) {
          // Burst of user/assistant items to exercise cap-200 eviction
          const burst = 1 + Math.floor(rand() * 25);
          let nextItems = items;
          for (let b = 0; b < burst; b += 1) {
            clockTs += 1;
            const msg: AssistantItem = {
              id: `msg-${seed}-${++seq}`,
              ts: clockTs,
              role: b % 2 === 0 ? "user" : "assistant",
              text: `turn ${seq}`,
            };
            nextItems = capByTime([...nextItems, msg]);
            const res = reconcileAssistantUnreadIds({
              prevUnreadIds: unreadNoticeIds,
              prevUnreadCount: unread,
              nextItems,
              incomingItem: msg,
              isNewIncoming: true,
              watching,
            });
            items = nextItems;
            unreadNoticeIds = res.unreadNoticeIds;
            unread = res.unread;
          }
          assertInvariant(step, "cap-eviction-burst");
        } else if (roll < 0.82) {
          // Snapshot refresh (GET /v1/assistant) replacing items and randomly acking half
          const snapshot = items.slice(-ASSISTANT_INITIAL_SYNC_LIMIT).map((it) =>
            it.role === "notice" && rand() < 0.5
              ? {
                  ...it,
                  acknowledged: true,
                  ...(it.notice ? { notice: { ...it.notice, acknowledged: true } } : {}),
                }
              : it,
          );
          const res = reconcileAssistantUnreadIds({
            prevUnreadIds: unreadNoticeIds,
            prevUnreadCount: unread,
            nextItems: snapshot,
            watching,
          });
          items = snapshot;
          unreadNoticeIds = res.unreadNoticeIds;
          unread = res.unread;
          assertInvariant(step, "snapshot-refresh");
        } else if (roll < 0.9) {
          // Toggle watching
          watching = !watching;
          const res = reconcileAssistantUnreadIds({
            prevUnreadIds: unreadNoticeIds,
            prevUnreadCount: unread,
            nextItems: items,
            watching,
          });
          unreadNoticeIds = res.unreadNoticeIds;
          unread = res.unread;
          assertInvariant(step, "watch-toggle");
        } else if (roll < 0.95) {
          // Reset clear / remote reset
          const isClear = rand() < 0.5;
          items = isClear ? [] : items;
          const res = reconcileAssistantUnreadIds({
            prevUnreadIds: unreadNoticeIds,
            prevUnreadCount: unread,
            nextItems: items,
            watching,
            isReset: true,
          });
          unreadNoticeIds = res.unreadNoticeIds;
          unread = res.unread;
          assert.equal(unread, 0);
          assertInvariant(step, "thread-reset");
        } else {
          // Legacy direct `{ unread: 0 }` mutation leaving stale unreadNoticeIds
          unread = 0;
          const nextNotice = makeNoticeItem(`post-reset-${seed}-${++seq}`, clockTs, { triageTier: 1 });
          const nextItems = capByTime([...items, nextNotice]);
          const res = reconcileAssistantUnreadIds({
            prevUnreadIds: unreadNoticeIds,
            prevUnreadCount: unread,
            nextItems,
            incomingItem: nextNotice,
            isNewIncoming: true,
            watching,
          });
          items = nextItems;
          unreadNoticeIds = res.unreadNoticeIds;
          unread = res.unread;
          assert.equal(unread, watching ? 0 : 1);
          assertInvariant(step, "legacy-unread-zero-compat");
        }
      }
    }
  });
});
