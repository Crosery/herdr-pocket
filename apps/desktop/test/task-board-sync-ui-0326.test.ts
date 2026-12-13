import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deriveBoardSyncBanner, deriveTaskTraceSyncState } from "../src/lib/taskSyncUi";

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
    sync: { pending: 0, conflicts: ["task-1", "task-2"], storageFailed: false },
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

  const conflict = deriveTaskTraceSyncState({
    task: unsavedTask,
    sync: { pending: 0, conflicts: ["t-offline"], storageFailed: false },
    isDemo: false,
  });
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.hasConflict, true);
  assert.match(conflict.modalHeading, /冲突/);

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

test("TaskBoardView wires sync status, retry, conflict resolution, and avoids unqualified cloud trace copy", () => {
  const src = readFileSync(new URL("../src/views/TaskBoardView.tsx", import.meta.url), "utf8");
  assert.match(src, /syncTaskBoard/, "TaskBoardView must expose manual sync/retry via syncTaskBoard");
  assert.match(src, /resolveBoardConflict/, "TaskBoardView must expose conflict resolution via resolveBoardConflict");
  assert.match(src, /task-sync-status/, "TaskBoardView must render honest header sync status pill");
  assert.match(src, /task-sync-conflicts/, "TaskBoardView must render conflict resolution banner");
  assert.match(src, /task-sync-retry-btn/, "TaskBoardView must render retry button on storageFailed/error");
  assert.doesNotMatch(src, /<strong>云端执行追溯<\/strong>/, "Must not render unqualified 云端执行追溯 header without receipt");
  assert.doesNotMatch(src, /title="已云端同步追溯记录"/, "Must not hardcode unqualified 已云端同步追溯记录 tooltip");
});
