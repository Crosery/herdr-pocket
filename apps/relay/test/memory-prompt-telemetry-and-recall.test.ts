import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { EventInput } from "../src/eventlog.ts";
import { Store } from "../src/store.ts";

const now = Date.parse("2026-12-14T09:30:00+08:00");

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(process.cwd(), ".memory-test-"));
  const path = join(dir, "relay.db");
  const store = new Store(path);
  const sealer = new Sealer(`${path}.key`);
  const mesh = store.memoryMesh(sealer, { now: () => now });
  const workspace = store.workspace(sealer);
  const events: EventInput[] = [];
  const prompts: string[] = [];
  const assistant = new Assistant({
    store, workspace, memoryMesh: mesh, now: () => now, promptEpoch: 0,
    host: {
      devices: () => [], agents: () => [], toViewers() {}, log() {},
      call: async () => { throw new Error("unexpected RPC"); },
      event(e) { if (e.kind === "assistant.memory") events.push(e); },
    },
    llm: async (req) => {
      prompts.push(JSON.stringify(req.messages));
      return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "检查完成。" }] };
    },
  });
  t.after(() => {
    assistant.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, sealer, mesh, workspace, assistant, events, prompts };
}

test("core exposure persists once per valid ID without changing evidence or linking unrelated nodes", (t) => {
  const { mesh, path, sealer } = fixture(t);
  const a = mesh.create({ fact: "Use short replies", authority: "owner" }, { skipAutoLinks: true }).node;
  const b = mesh.create({ fact: "Morning tea", pinned: true }, { skipAutoLinks: true }).node;
  assert.equal(mesh.recordCoreExposure(["missing"]), 0);
  assert.equal(mesh.recordCoreExposure([a.id, b.id, a.id, "missing"], now + 1), 2);
  const reader = new Store(path);
  try {
    for (const source of [mesh, reader.memoryMesh(sealer)]) {
      for (const original of [a, b]) {
        const node = source.get(original.id, now + 1)!;
        assert.equal(node.recallCount, original.recallCount + 1);
        assert.equal(node.lastRecalledAt, now + 1);
        for (const key of ["confidence", "sourceCount", "updatedAt", "authority", "pinned", "validity"] as const) {
          assert.equal(node[key], original[key]);
        }
      }
      assert.equal(source.list({ nowMs: now + 1 }).edges.some((e) => e.relation === "co_recalled"), false);
    }
  } finally {
    reader.close();
  }
});

test("prompt telemetry separates core from query hits and counts overlapping memories only once", (t) => {
  const { mesh, assistant, events } = fixture(t);
  const core = mesh.create({ fact: "orchid privateCore", authority: "owner" }, { skipAutoLinks: true }).node;
  const extra = mesh.create({ fact: "orchid privateExtra", authority: "inferred", temporalKind: "recent_pattern" }, { skipAutoLinks: true }).node;
  assert.equal(mesh.search("orchid").hits.length, 2);
  for (const recordRecall of [false, true]) {
    const block = assistant["userMemoryPromptBlock"](" orchid ", recordRecall, "text");
    assert.match(block, /privateCore/);
    assert.match(block, /privateExtra/);
    const event = events.shift();
    assert.equal(event?.level, "info");
    assert.deepEqual(event.data, {
      occasion: "text", totalNodes: 2, coreCount: 1, recalledCount: 1,
      coreIds: [core.id], recalledIds: [extra.id], queryLen: 6, recordRecall,
    });
    assert.doesNotMatch(JSON.stringify(event), /orchid|privateCore|privateExtra/);
    for (const node of [core, extra]) assert.equal(mesh.get(node.id)?.recallCount, Number(recordRecall));
  }
  assistant["userMemoryPromptBlock"]("", true, "call");
  assert.equal(mesh.get(core.id)?.recallCount, 2);
  assert.equal(mesh.get(extra.id)?.recallCount, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.data?.occasion, "call");
});

test("scheduled prompts limit long-term writes and prefer updating existing memories", async (t) => {
  const { workspace, assistant, prompts } = fixture(t);
  workspace.upsertTask({
    id: "inspection", title: "巡检", dateKey: "2026-12-14", scheduledTime: "09:30", triggerAt: now,
    triggerAssistant: true, status: "todo", priority: "p0", source: "manual", createdAt: now - 1, updatedAt: now - 1,
  });
  await Promise.all(assistant.tickCalendarTasks());
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /不要.*一次性巡检快照.*额度数字.*每日状态日志.*长期记忆/);
  assert.match(prompts[0]!, /只.*持久的用户偏好.*长期项目规则.*明确承诺/);
  assert.match(prompts[0]!, /优先.*update_memory.*不要.*remember_about_user.*重复/);
});
