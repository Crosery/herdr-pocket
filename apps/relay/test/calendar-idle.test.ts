import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { Notice, WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { setTimeZone, timeZone } from "../src/assistant/timezone.ts";
import { WorkspaceStore } from "../src/assistant/workspace.ts";
import { Store } from "../src/store.ts";

const start = Date.parse("2026-12-14T00:00Z");
function task(id: string, triggerAt: number): WorkspaceTask {
  return {
    id, title: id, dateKey: "2026-12-14", status: "todo", priority: "p1", source: "manual",
    triggerAssistant: true, triggerAt, createdAt: start, updatedAt: start,
  };
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "relay-calendar-"));
  const path = join(dir, "relay.db");
  const store = new Store(path);
  const sealer = new Sealer(null);
  const workspace = store.workspace(sealer);
  const other = new DatabaseSync(path);
  const notices: Notice[] = [];
  const clock = { now: start };
  const assistant = new Assistant({
    store, workspace, now: () => clock.now,
    host: { devices: () => [], agents: () => [], call: async () => assert.fail("unexpected RPC"), toViewers() {}, log() {} },
  });
  assistant.onNotice(n => notices.push(n));
  t.after(() => {
    assistant.close();
    other.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tick = async () => (await Promise.all(assistant.tickCalendarTasks())).length;
  return { store, workspace, sealer, assistant, other, notices, clock, tick };
}

test("unchanged sealed tasks sleep until the first due instant, even with unrelated relay writes and clock jumps", async t => {
  const { store, workspace, sealer, clock, tick, notices, assistant } = setup(t);
  const due = start + 86_400_000;
  workspace.upsertTask(task("first", due));
  workspace.upsertTask(task("later", due + 1));
  workspace.upsertTask({ ...task("done", start), status: "done" });
  const open = t.mock.method(sealer, "open");
  assert.equal(await tick(), 0);
  for (let i = 0; i < 64; i++) {
    store.putSetting("unrelated", i);
    clock.now = i % 2 ? due - 1 : start - 365 * 86_400_000;
    assert.equal(await tick(), 0);
  }
  assert.equal(open.mock.callCount(), 3, "one decryption per row, no repeated reads before the deadline");
  clock.now = due;
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  clock.now = due + 1;
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  assert.deepEqual(notices.map(n => [n.title, n.ts]), [["日历任务 · first", due], ["日历任务 · later", due + 1]]);
  assistant.close();
  workspace.upsertTask(task("closed", start));
  assert.equal(await tick(), 0);
});

test("calendar sees local and external writes, including a second connection rewriting an older row in place", async t => {
  const { store, workspace, sealer, other, tick, notices } = setup(t);
  const external = new WorkspaceStore(other, sealer);
  assert.equal(await tick(), 0);
  store.workspace(sealer).upsertTask(task("local", start));
  assert.equal(await tick(), 1);
  const old = workspace.upsertTask(task("old", start + 1));
  workspace.upsertTask(task("newer", start + 2));
  assert.equal(await tick(), 0);
  const doc = JSON.stringify({ kind: "task", id: "old", mutation: "edited", value: task("old", start) });
  other.prepare("UPDATE assistant_workspace SET payload = ?, size = ? WHERE version = ?")
    .run(JSON.stringify(sealer.seal(doc)), Buffer.byteLength(doc), old.version);
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  external.upsertTask(task("external", start));
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  assert.deepEqual(notices.map(n => n.title), ["日历任务 · local", "日历任务 · old", "日历任务 · external"]);
});

test("timezone changes, a failed watermark and an in-flight task cannot suppress a retry", async t => {
  const { workspace, assistant, tick, notices } = setup(t);
  const original = timeZone();
  t.after(() => setTimeZone(original));
  setTimeZone("UTC");
  workspace.upsertTask({ ...task("wall", start), triggerAt: undefined, scheduledTime: "08:00" });
  assert.equal(await tick(), 0);
  setTimeZone("Asia/Shanghai");
  assistant["activeCalendarTriggers"].add("wall");
  assert.equal(await tick(), 0);
  assistant["activeCalendarTriggers"].delete("wall");
  const write = t.mock.method(workspace, "upsertTask", () => { throw new Error("busy"); });
  assert.equal(await tick(), 0);
  assert.equal(write.mock.callCount(), 1);
  write.mock.restore();
  assert.equal(await tick(), 1);
  assert.equal(await tick(), 0);
  assert.equal(notices.length, 1);
});
