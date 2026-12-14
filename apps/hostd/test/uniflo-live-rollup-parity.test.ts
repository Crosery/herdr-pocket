import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

// An independent reference using child-to-parent links. Count each descendant
// once per ancestor, and never count a parent as its own descendant in a cycle.
function recount(children: Map<string, UnifloSession>) {
  const counts = new Map<string, [number, number]>();
  for (const child of children.values()) {
    const seen = new Set([child.key]);
    for (let key = child.parent; key && !seen.has(key); key = children.get(key)?.parent) {
      seen.add(key);
      const [total, working] = counts.get(key) ?? [0, 0];
      counts.set(key, [total + 1, working + Number(child.status === "work")]);
    }
  }
  return counts;
}

test("live activations, metadata, cycles and parent changes preserve all descendant counts", () => {
  const adapter = new UnifloAdapter("http://pocket.example.com", "");
  const children = new Map<string, UnifloSession>();
  const pick = seeded(1501);
  const id = (n: number) => `codex:node-${n}`;
  let changes = 0;
  adapter["onChange"] = () => changes++;
  for (let i = 0; i < 1200; i++) {
    const key = id(pick(24));
    const old = children.get(key);
    const previous = changes;
    if (old && pick(4) === 0) {
      const event = { id: `e${i}`, ts: i, session: key, kind: "tool_call", name: "read" };
      adapter["onLiveFrame"](`data: ${JSON.stringify({ type: "event", event })}`);
      children.set(key, { ...old, status: "work" });
      assert.equal(changes - previous, Number(old.status !== "work"));
    } else {
      const parent = old && pick(3) ? old.parent : id(pick(27));
      const session: UnifloSession = {
        key, parent: parent === key ? undefined : parent, harness: "codex", updated_at: i,
        title: `row ${i}`, status: pick(2) ? "work" : "idle",
      };
      adapter["onLiveFrame"](`data: ${JSON.stringify({ type: "session", session })}`);
      if (session.parent) {
        children.set(key, session);
        assert.equal(changes - previous, Number(old?.parent !== session.parent || old?.status !== session.status));
      } else {
        children.delete(key);
      }
    }
    assert.deepEqual(adapter.childCounts, recount(children), `frame ${i}`);
    assert.deepEqual(adapter["subSessionsByKey"], children);
  }
});

test("named aliases receive metadata changes while duplicate frames and invalid payloads remain silent", () => {
  const adapter = new UnifloAdapter("http://pocket.example.com", "");
  const session: UnifloSession = { key: "codex:child", parent: "codex:root", harness: "codex", status: "idle", updated_at: 1 };
  const frame = (s: UnifloSession) => adapter["onLiveFrame"](`data: ${JSON.stringify({ type: "session", session: s })}`);
  frame(session);
  adapter["named"].set("codex:chi", session);
  let changes = 0;
  adapter["onChange"] = () => changes++;
  frame(session);
  adapter["onLiveFrame"]("data: {");
  assert.equal(changes, 0);
  const renamed = { ...session, title: "new title" };
  frame(renamed);
  assert.deepEqual(adapter["named"].get("codex:chi"), renamed);
  assert.equal(changes, 1);
  frame({ ...renamed, parent: session.key });
  assert.equal(changes, 2);
  assert.deepEqual(adapter.childCounts.get(session.parent!), [1, 0]);
});
