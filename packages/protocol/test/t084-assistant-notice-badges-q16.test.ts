import test from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_CLIENT_HISTORY_LIMIT,
  ASSISTANT_INITIAL_SYNC_LIMIT,
  collectMissedSnapshotUnreadNotices,
  didNoticeUpgradeToActionable,
  preserveConfirmedNoticeAck,
  reconcileAssistantUnreadIds,
  rollbackFailedIncidentAckItems,
  syncIncidentAckAcrossItems,
  type AssistantItem,
} from "../src/index.ts";

const makeNotice = (id: string, patch: Partial<AssistantItem> = {}, noticePatch: Record<string, unknown> = {}): AssistantItem => ({
  id,
  ts: 1_700_000_000_000,
  role: "notice",
  text: "需要确认摘要",
  triageTier: 2,
  incidentKey: "inc-q16",
  ...patch,
  notice: {
    id: `n-${id}`,
    ts: 1_700_000_000_000,
    kind: "blocked",
    verdict: "decide",
    title: "待确认",
    body: "需要确认摘要",
    urgent: true,
    triageTier: 2,
    incidentKey: "inc-q16",
    ...noticePatch,
  },
});

test("Q16 protocol: snapshot missed notices, in-place actionable upgrade, monotonic ack preservation, and remote-ack-safe rollback", () => {
  assert.equal(ASSISTANT_INITIAL_SYNC_LIMIT, 120);
  assert.equal(ASSISTANT_CLIENT_HISTORY_LIMIT, 200);

  const p0: AssistantItem = { id: "body-0", ts: 1_700_000_000_001, role: "assistant", text: "校对记录" };
  const n1 = makeNotice("item-n1");

  // Cold boot (not loaded or empty baseline) does NOT badge historical boot notices
  assert.equal(collectMissedSnapshotUnreadNotices([], [n1], false), undefined);
  assert.equal(collectMissedSnapshotUnreadNotices([], [n1], true), undefined);

  // Post-hydration reconnect snapshot detects newly arrived actionable notice missed while offline
  const added = collectMissedSnapshotUnreadNotices([p0], [p0, n1], true);
  assert.deepEqual(added?.map((x) => x.id), ["item-n1"]);
  const rec = reconcileAssistantUnreadIds({
    prevUnreadIds: [],
    prevUnreadCount: 0,
    nextItems: [p0, n1],
    snapshotAddedItems: added,
    watching: false,
  });
  assert.deepEqual(rec, { unreadNoticeIds: ["item-n1"], unread: 1 });

  // Same-id upgrade from Tier-0 running -> Tier-2 blocker promotes to unread; stale replay after ack does NOT
  const silent = makeNotice("item-u", { triageTier: 0 }, { urgent: false, verdict: "running", triageTier: 0 });
  const urgent = makeNotice("item-u");
  assert.equal(didNoticeUpgradeToActionable(silent, urgent), true);
  const acked = makeNotice("item-u", { acknowledged: true, acknowledgedAt: 2, acknowledgedBy: "Other" }, { acknowledged: true, acknowledgedAt: 2, acknowledgedBy: "Other" });
  assert.equal(didNoticeUpgradeToActionable(acked, urgent), false);
  const mergedStale = preserveConfirmedNoticeAck(acked, urgent);
  assert.equal(mergedStale.acknowledged, true);
  assert.equal(mergedStale.notice?.acknowledged, true);

  // Local ack rollback preserves newer server-confirmed remote ack while rolling back unconfirmed local ack
  const priorById = new Map<string, AssistantItem>([["item-n1", n1]]);
  const seqMap = new Map<string, number>([["item-n1", 5]]);
  const localOnly = rollbackFailedIncidentAckItems({
    currentItems: [{ ...n1, acknowledged: true, acknowledgedBy: "Herdr Pocket" }],
    priorById,
    itemMutationSeqById: seqMap,
    seqBeforeAck: 5,
    priorAckedUnreadIds: ["item-n1"],
  });
  assert.equal(localOnly.nextItems[0]!.acknowledged, undefined);
  assert.deepEqual(localOnly.restoredUnreadIds, ["item-n1"]);

  seqMap.set("item-n1", 6);
  const afterRemote = rollbackFailedIncidentAckItems({
    currentItems: [{ ...n1, acknowledged: true, acknowledgedBy: "Other client", notice: { ...n1.notice!, acknowledged: true, acknowledgedBy: "Other client" } }],
    priorById,
    itemMutationSeqById: seqMap,
    seqBeforeAck: 5,
    priorAckedUnreadIds: ["item-n1"],
  });
  assert.equal(afterRemote.nextItems[0]!.acknowledged, true);
  assert.equal(afterRemote.nextItems[0]!.acknowledgedBy, "Other client");
  assert.deepEqual(afterRemote.restoredUnreadIds, []);

  // Out-of-window (121..200) incident ack sync propagates from in-window sibling/same-notice while keeping in-window item-level semantics
  const n2 = makeNotice("item-n2", { ts: 1_700_000_000_000 });
  const inWindowAcked = makeNotice("item-n1", { acknowledged: true, acknowledgedAt: 1_700_000_000_001, acknowledgedBy: "Other" }, { acknowledged: true, acknowledgedAt: 1_700_000_001, acknowledgedBy: "Other" });
  const inWindowResult = syncIncidentAckAcrossItems([n1, n2], inWindowAcked);
  assert.equal(inWindowResult[1]!.acknowledged, undefined, "in-window (len<=120) MUST keep item-level ack semantics");

  const longThread: AssistantItem[] = [
    n1,
    ...Array.from({ length: ASSISTANT_INITIAL_SYNC_LIMIT - 1 }, (_, i) => ({ id: `body-${i}`, ts: 1_700_000_000_001 + i, role: "assistant" as const, text: "校对" })),
    { id: "sib-120", ts: 1_700_000_000_200, role: "assistant", text: "校对", incidentKey: "inc-q16", acknowledged: true, acknowledgedAt: 1_700_000_000_201, acknowledgedBy: "合成确认" },
  ];
  const touched: string[] = [];
  const synced = syncIncidentAckAcrossItems(longThread, longThread.at(-1)!, (id) => touched.push(id));
  assert.equal(synced[0]!.acknowledged, true, "out-of-window notice at idx 0 MUST sync ack from in-window sibling");
  assert.equal(synced[0]!.notice?.acknowledged, true);
  assert.deepEqual(touched, ["item-n1"]);
});
