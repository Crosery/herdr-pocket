import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTaskCard, deleteTaskCard, recordTaskExecutionResult, taskBoardStore } from "../src/lib/taskBoardStore";
import {
  adoptRemoteFieldInDraft,
  computeDetailSavePlan,
  createDetailDraft,
  deriveBoardSyncBanner,
  deriveTaskTraceSyncState,
  editDetailDraftField,
  findTaskConflictKey,
  parseConflictKey,
  reconcileDetailDraftOnRemoteUpdate,
  sourceConflictKey,
  taskConflictKey,
} from "../src/lib/taskSyncUi";

test("deriveBoardSyncBanner reports pending, offline, storageFailed, error, conflicts, and synced honestly", () => {
  const demo = deriveBoardSyncBanner({ online: false, isDemo: true });
  assert.equal(demo.kind, "demo");
  assert.equal(demo.retryable, false);
  assert.doesNotMatch(demo.label, /已云端同步/);

  const pendingOffline = deriveBoardSyncBanner({
    sync: { pending: 2, conflicts: [], storageFailed: false },
    online: false,
    isDemo: false,
  });
  assert.equal(pendingOffline.kind, "pending_offline");
  assert.match(pendingOffline.label, /待同步 2/);
  assert.equal(pendingOffline.retryable, true);

  const storageFailed = deriveBoardSyncBanner({
    sync: { pending: 1, conflicts: [], storageFailed: true, error: "QuotaExceededError" },
    online: false,
    isDemo: false,
  });
  assert.equal(storageFailed.kind, "storage_failed");
  assert.equal(storageFailed.tone, "danger");

  const failed = deriveBoardSyncBanner({
    sync: { pending: 1, conflicts: [], storageFailed: false, error: "503 Service Unavailable" },
    online: true,
    isDemo: false,
  });
  assert.equal(failed.kind, "error");
  assert.match(failed.label, /同步失败/);
  assert.equal(failed.detail, "503 Service Unavailable");

  const conflicts = deriveBoardSyncBanner({
    sync: { pending: 0, conflicts: ["task:task-1", "source:src-2"], storageFailed: false },
    online: true,
    isDemo: false,
  });
  assert.equal(conflicts.kind, "conflict");
  assert.match(conflicts.label, /同步冲突 2/);

  const synced = deriveBoardSyncBanner({
    sync: { pending: 0, conflicts: [], storageFailed: false },
    online: true,
    isDemo: false,
  });
  assert.equal(synced.kind, "synced");
  assert.equal(synced.tone, "mint");
});

test("composite conflict keys (task:<id> and source:<id>) parse cleanly and match task conflict state while preserving composite key for resolve", () => {
  assert.deepEqual(parseConflictKey("task:card-42"), { kind: "task", id: "card-42", rawKey: "task:card-42" });
  assert.deepEqual(parseConflictKey("source:src-99"), { kind: "source", id: "src-99", rawKey: "source:src-99" });
  assert.equal(taskConflictKey("card-42"), "task:card-42");
  assert.equal(taskConflictKey("task:card-42"), "task:card-42");
  assert.equal(sourceConflictKey("src-99"), "source:src-99");

  const conflicts = ["task:card-42", "source:src-99"];
  assert.equal(findTaskConflictKey("card-42", conflicts), "task:card-42");
  assert.equal(findTaskConflictKey("card-other", conflicts), undefined);

  const traceConflict = deriveTaskTraceSyncState({
    task: {
      id: "card-42",
      trace: { messages: [{ id: "m1", role: "result", text: "local", ts: 1000 }], executionResult: "local" },
    },
    sync: { pending: 0, conflicts, storageFailed: false },
    isDemo: false,
  });
  assert.equal(traceConflict.status, "conflict");
  assert.equal(traceConflict.hasConflict, true);
  assert.match(traceConflict.modalHeading, /冲突/);
});

test("deriveTaskTraceSyncState never claims cloud sync without a server receipt", () => {
  const unsavedTask = {
    id: "t-offline",
    trace: {
      messages: [{ id: "m1", role: "result" as const, text: "done locally", ts: 1000 }],
      executionResult: "ok locally",
    },
  };

  const pending = deriveTaskTraceSyncState({
    task: unsavedTask,
    sync: { pending: 1, conflicts: [], storageFailed: false },
    isDemo: false,
  });
  assert.equal(pending.status, "pending");
  assert.equal(pending.hasCloudReceipt, false);
  assert.doesNotMatch(pending.modalHeading, /已云端同步/);
  assert.doesNotMatch(pending.archivedSessionNote, /云端快照仍可追溯/);

  const storageFail = deriveTaskTraceSyncState({
    task: unsavedTask,
    sync: { pending: 1, conflicts: [], storageFailed: true },
    isDemo: false,
  });
  assert.equal(storageFail.status, "storage_failed");
  assert.doesNotMatch(storageFail.modalHeading, /已云端同步/);

  const ackedTask = {
    id: "t-acked",
    trace: {
      ...unsavedTask.trace,
      cloudSyncedAt: 1_765_600_000_000,
    },
  };
  const synced = deriveTaskTraceSyncState({
    task: ackedTask,
    sync: { pending: 0, conflicts: [], storageFailed: false },
    isDemo: false,
  });
  assert.equal(synced.status, "synced");
  assert.equal(synced.hasCloudReceipt, true);
  assert.match(synced.modalHeading, /已云端同步/);
});

test("open detail modal preserves remote updates to untouched fields when saving only user-edited fields (QA 685fd854 regression)", () => {
  const initialTask = {
    id: "t-collab",
    goal: "G0",
    notes: "N0",
    trace: { messages: [], executionResult: "R0" },
  };
  // Client B opens modal
  let draftB = createDetailDraft(initialTask);

  // Client A remotely updates goal -> G1 and executionResult -> R1
  const afterRemoteA = {
    id: "t-collab",
    goal: "G1-from-A",
    notes: "N0",
    trace: { messages: [], executionResult: "R1-from-A" },
  };
  draftB = reconcileDetailDraftOnRemoteUpdate(draftB, afterRemoteA);
  // Untouched fields in B's open modal refresh to A's latest values
  assert.equal(draftB.values.goal, "G1-from-A");
  assert.equal(draftB.values.executionResult, "R1-from-A");
  assert.equal(draftB.dirty.goal, false);
  assert.equal(draftB.dirty.executionResult, false);

  // Client B edits ONLY notes and saves
  draftB = editDetailDraftField(draftB, "notes", "N1-from-B");
  const plan = computeDetailSavePlan(draftB, afterRemoteA);
  assert.deepEqual(plan.blockedByConcurrentFields, []);
  assert.equal(plan.hasCardPatch, true);
  assert.deepEqual(plan.cardPatch, { notes: "N1-from-B" });
  assert.equal("goal" in plan.cardPatch, false, "untouched goal must never be patched back to stale snapshot");
  assert.equal(plan.executionResultUpdate, undefined, "untouched executionResult must never be overwritten");
});

test("open detail modal guards concurrent same-field edits until user adopts remote or explicitly forces overwrite", () => {
  const initialTask = {
    id: "t-race",
    goal: "G0",
    notes: "N0",
    trace: { messages: [], executionResult: "R0" },
  };
  // Client B opens modal and edits goal locally
  let draftB = createDetailDraft(initialTask);
  draftB = editDetailDraftField(draftB, "goal", "G-local-B");

  // Meanwhile Client A remotely updates the SAME goal field to G-remote-A
  const afterRemoteA = {
    id: "t-race",
    goal: "G-remote-A",
    notes: "N0",
    trace: { messages: [], executionResult: "R0" },
  };
  draftB = reconcileDetailDraftOnRemoteUpdate(draftB, afterRemoteA);
  assert.equal(draftB.values.goal, "G-local-B", "local edit must not be silently discarded");
  assert.equal(draftB.remoteChanged.goal, "G-remote-A", "concurrent remote change on dirty field must be surfaced");

  // Normal save is blocked instead of silently clobbering A's goal
  const blockedPlan = computeDetailSavePlan(draftB, afterRemoteA);
  assert.deepEqual(blockedPlan.blockedByConcurrentFields, ["goal"]);
  assert.equal(blockedPlan.hasCardPatch, false);

  // User can explicitly force overwrite
  const forcedPlan = computeDetailSavePlan(draftB, afterRemoteA, { forceOverwrite: true });
  assert.deepEqual(forcedPlan.blockedByConcurrentFields, []);
  assert.deepEqual(forcedPlan.cardPatch, { goal: "G-local-B" });

  // Or user can adopt remote value cleanly
  const adopted = adoptRemoteFieldInDraft(draftB, "goal", afterRemoteA);
  assert.equal(adopted.values.goal, "G-remote-A");
  assert.equal(adopted.dirty.goal, false);
  assert.equal(adopted.remoteChanged.goal, null);
});

test("recordTaskExecutionResult distinguishes explicit clearResult from message-only append (QA d13e4a2c regression)", () => {
  const created = createTaskCard({ title: "clear-result-regression", dateKey: "2026-12-14" });
  try {
    const withResult = recordTaskExecutionResult(created.id, "Initial AI result", {
      role: "result",
      messageText: "first note",
    });
    assert.equal(withResult?.trace?.executionResult, "Initial AI result");
    assert.equal(withResult?.trace?.messages.length, 1);

    // Appending a message with empty resultText WITHOUT clearResult must preserve existing executionResult
    const afterAppend = recordTaskExecutionResult(created.id, "", {
      role: "hrp",
      messageText: "follow-up message",
    });
    assert.equal(afterAppend?.trace?.executionResult, "Initial AI result");
    assert.equal(afterAppend?.trace?.messages.length, 2);

    // Explicit clear from detail modal MUST clear executionResult while keeping trace messages
    const afterClear = recordTaskExecutionResult(created.id, "", { clearResult: true });
    assert.equal(afterClear?.trace?.executionResult, undefined);
    assert.equal(afterClear?.trace?.messages.length, 2);
    const reread = taskBoardStore.get().tasks.find((t) => t.id === created.id);
    assert.equal(reread?.trace?.executionResult, undefined);
  } finally {
    deleteTaskCard(created.id);
  }
});

test("TaskBoardView wires composite conflict keys, dirty-field detail save plan, retry, and avoids unqualified cloud trace copy", () => {
  const src = readFileSync(new URL("../src/views/TaskBoardView.tsx", import.meta.url), "utf8");
  assert.match(src, /syncTaskBoard/, "TaskBoardView must expose manual sync/retry via syncTaskBoard");
  assert.match(src, /resolveBoardConflict/, "TaskBoardView must expose conflict resolution via resolveBoardConflict");
  assert.match(src, /parseConflictKey/, "TaskBoardView must parse composite task:/source: conflict keys");
  assert.match(src, /findTaskConflictKey/, "TaskBoardView must preserve exact composite key when resolving task conflicts");
  assert.match(src, /computeDetailSavePlan/, "TaskBoardView must save only user-dirtied fields");
  assert.match(src, /reconcileDetailDraftOnRemoteUpdate/, "TaskBoardView must reconcile open modal draft against remote updates");
  assert.match(src, /task-sync-status/, "TaskBoardView must render honest header sync status pill");
  assert.match(src, /task-sync-conflicts/, "TaskBoardView must render conflict resolution banner");
  assert.match(src, /task-sync-retry-btn/, "TaskBoardView must render retry button on storageFailed/error");
  assert.doesNotMatch(src, /<strong>云端执行追溯<\/strong>/, "Must not render unqualified 云端执行追溯 header without receipt");
  assert.doesNotMatch(src, /title="已云端同步追溯记录"/, "Must not hardcode unqualified 已云端同步追溯记录 tooltip");
});
