/**
 * Cross-Package Contract Test (T-081D):
 * Verifies real Relay `WorkspaceStore(:memory:)` + `Sealer(null)` wire compatibility with
 * mobile calendar task creation, view-only projection field stripping, OCC baseVersion locking,
 * 504 lost-ACK idempotent replay, and tombstone delete non-resurrection.
 *
 * Lives in `tests/contracts/` (full monorepo workspace) so `apps/mobile/test/` remains 100%
 * standalone for isolated Android CI installs while preserving full Relay<->Mobile coverage.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test, { describe } from "node:test";

const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTOCOL_ENTRY_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { WorkspaceStore } = await import("../../apps/relay/src/assistant/workspace.ts");
const { Sealer } = await import("../../apps/relay/src/assistant/configstore.ts");
const {
  applyWorkspaceTaskPatch,
  buildNewWorkspaceTask,
  formatDateKey,
  getProjectedTasksForDate,
} = await import("../../apps/mobile/src/lib/mobileCalendar.ts");

describe("Cross-Package Contract: Mobile Calendar <-> Real Relay WorkspaceStore OCC & Projection Guard", () => {
  test("1. Real Relay WorkspaceStore rejects raw projection fields and accepts stripped mobile task patches", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new WorkspaceStore(db, new Sealer(null));
      const todayKey = formatDateKey(Date.now());
      const task = buildNewWorkspaceTask({
        id: "contract-proj-1",
        title: "周例会同步",
        dateKey: todayKey,
        executor: "human",
      });

      const created = store.write({
        kind: "task",
        id: task.id,
        base: 0,
        mutation: randomUUID(),
        value: task,
      });
      assert.equal(created.receipt.saved, true);
      assert.equal(created.changed, true);

      const projected = getProjectedTasksForDate([task], todayKey, todayKey)[0]!;
      assert.equal(projected.occurrenceState, "scheduled");
      assert.equal(projected.projectedDateKey, todayKey);

      // Raw projected object MUST be rejected by Relay's strict allowlist (400 bad_request)
      assert.throws(() => {
        store.write({
          kind: "task",
          id: task.id,
          base: created.receipt.row!.version,
          mutation: randomUUID(),
          value: { ...projected, status: "done" },
        });
      }, /无效的任务或来源数据/);

      // Stripped patch produced by mobile `applyWorkspaceTaskPatch` passes Relay cleanly
      const cleanPatched = applyWorkspaceTaskPatch(projected, { status: "done" });
      const updated = store.write({
        kind: "task",
        id: task.id,
        base: created.receipt.row!.version,
        mutation: randomUUID(),
        value: cleanPatched,
      });
      assert.equal(updated.receipt.saved, true);
      assert.equal(updated.changed, true);
      assert.ok(updated.receipt.row!.version > created.receipt.row!.version);
      assert.equal(store.getTask(task.id)?.task.status, "done");
    } finally {
      db.close();
    }
  });

  test("2. Real Relay WorkspaceStore enforces OCC baseVersion conflict, idempotent 504 replay, and tombstone non-resurrection", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new WorkspaceStore(db, new Sealer(null));
      const todayKey = formatDateKey(Date.now());
      const task = buildNewWorkspaceTask({
        id: "contract-occ-1",
        title: "初始标题",
        dateKey: todayKey,
        executor: "human",
      });

      const createMut = randomUUID();
      const r1 = store.write({ kind: "task", id: task.id, base: 0, mutation: createMut, value: task });
      assert.equal(r1.receipt.saved, true);
      const v1 = r1.receipt.row!.version;

      // Idempotent 504 lost-ACK replay with same mutation & same value returns saved=true, changed=false
      const replay = store.write({ kind: "task", id: task.id, base: 0, mutation: createMut, value: task });
      assert.equal(replay.receipt.saved, true);
      assert.equal(replay.changed, false);
      assert.equal(replay.receipt.row!.version, v1);

      // Remote concurrent edit advances version to v2
      const remoteEdit = applyWorkspaceTaskPatch(task, { title: "远端修改", priority: "p0" });
      const r2 = store.write({ kind: "task", id: task.id, base: v1, mutation: randomUUID(), value: remoteEdit });
      assert.equal(r2.receipt.saved, true);
      const v2 = r2.receipt.row!.version;
      assert.ok(v2 > v1);

      // Stale client writing against base=v1 is rejected with latest row for conflict UI
      const staleEdit = applyWorkspaceTaskPatch(task, { title: "陈旧本地覆盖" });
      const conflict = store.write({ kind: "task", id: task.id, base: v1, mutation: randomUUID(), value: staleEdit });
      assert.equal(conflict.receipt.saved, false);
      assert.equal(conflict.changed, false);
      assert.equal(conflict.receipt.row?.version, v2);
      assert.equal(store.getTask(task.id)?.task.title, "远端修改");

      // Tombstone delete at v2 advances to v3; stale base=v2 edit cannot resurrect deleted task
      const del = store.write({ kind: "task", id: task.id, base: v2, mutation: randomUUID(), value: null });
      assert.equal(del.receipt.saved, true);
      assert.equal(store.getTask(task.id), null);

      const resurrect = store.write({ kind: "task", id: task.id, base: v2, mutation: randomUUID(), value: staleEdit });
      assert.equal(resurrect.receipt.saved, false);
      assert.equal(resurrect.receipt.row?.value, null);
      assert.equal(store.getTask(task.id), null);
      assert.equal(store.page(0).rows.find((row) => row.id === task.id)?.value, null);
    } finally {
      db.close();
    }
  });
});
