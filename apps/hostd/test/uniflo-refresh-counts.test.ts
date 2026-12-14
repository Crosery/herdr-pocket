import assert from "node:assert/strict";
import test from "node:test";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

function session(key: string, parent?: string, status: "work" | "idle" = "idle"): UnifloSession {
  return { key, parent, harness: "codex", updated_at: 1, status };
}

function fixture() {
  const adapter = new UnifloAdapter("http://pocket.example.com", "");
  let snapshot: UnifloSession[] = [];
  adapter["get"] = async path => path.endsWith("is:root") ? [session("root")] : snapshot;
  const refresh = async (subagents: UnifloSession[]) => {
    snapshot = subagents;
    adapter["onLiveFrame"]('data: {"type":"lagged"}');
    await adapter.refresh();
    assert.equal(adapter["subSessionsLoaded"], true);
  };
  return { adapter, refresh };
}

test("resync counts a cycle once, preserves insertion order and takes the last duplicate metadata", async () => {
  const { adapter, refresh } = fixture();
  const latest = { ...session("moved", "a", "work"), title: "latest", updated_at: 3 };
  await refresh([
    session("c", "b", "work"), session("a", "c"), session("b", "a"),
    session("e", "b", "work"), session("f", "e"), session("moved", "root"),
    session("moved", "a"), latest, session("self", "self"), session("d", "root"),
  ]);
  assert.deepEqual([...adapter.childCounts], [
    ["b", [5, 3]], ["c", [5, 2]], ["a", [5, 3]], ["e", [1, 0]], ["root", [1, 0]],
  ]);
  assert.deepEqual(adapter["subSessionsByKey"].get("moved"), latest);
  adapter["onLiveFrame"](`data: ${JSON.stringify({ type: "session", session: session("b") })}`);
  assert.deepEqual([...adapter.childCounts], [
    ["b", [5, 3]], ["c", [2, 1]], ["a", [1, 1]], ["e", [1, 0]], ["root", [1, 0]],
  ]);
  adapter["onLiveFrame"](`data: ${JSON.stringify({ type: "session", session: session("moved", "a") })}`);
  assert.deepEqual(adapter.childCounts.get("b"), [5, 2]);
});

test("successive full refreshes replace all graph indexes and retain only the latest snapshot", async () => {
  const { adapter, refresh } = fixture();
  const before = Object.keys(adapter);
  for (let round = 0; round < 32; round++) {
    const length = round % 2 ? 1 : 300;
    const key = (i: number) => `${round}-${i}`;
    const children = Array.from({ length }, (_, i) => session(key(i), i ? key(i - 1) : "root", "work"));
    await refresh(children.reverse());
    assert.deepEqual(adapter.childCounts.get("root"), [length, length]);
    assert.equal(adapter["subSessionsTruncated"], length === 300);
    assert.equal(adapter.childCounts.size, length);
    assert.equal(adapter["parentBySession"].size, length);
    assert.equal(adapter["subSessionsByKey"].size, length);
    assert.equal(adapter["childByParent"].size, length);
    assert.equal(adapter["known"].size, length + 1);
    for (const child of children) assert.equal(adapter["subSessionsByKey"].get(child.key), child);
  }
  await refresh([]);
  assert.deepEqual(Object.keys(adapter), before);
  for (const index of [adapter.childCounts, adapter["childByParent"], adapter["subSessionsByKey"], adapter["parentBySession"]]) {
    assert.equal(index.size, 0);
  }
  assert.deepEqual([...adapter["known"].keys()], ["root"]);
});

test("child order and child-only metadata stay silent, root order and changes during alias reads notify", async () => {
  const { adapter, refresh } = fixture();
  const a = session("a", "root");
  const b = session("b", "a");
  let changes = 0;
  adapter["onChange"] = () => changes++;
  await refresh([a, b]);
  await refresh([{ ...b, title: "new title" }, a]);
  assert.equal(changes, 1);
  assert.equal(adapter["subSessionsByKey"].get("b")?.title, "new title");

  // Keep this a roots-only request independent of machine speed.
  adapter["lastSubRefreshAt"] = Number.MAX_SAFE_INTEGER;
  const roots = [session("root"), session("another")];
  adapter["get"] = async () => roots;
  await adapter.refresh();
  roots.reverse();
  await adapter.refresh();
  assert.equal(changes, 3);

  const named = session("out-of-page");
  adapter["named"].set("alias", named);
  adapter["get"] = async path => {
    if (path.endsWith("is:root")) return roots;
    adapter["onLiveFrame"](`data: ${JSON.stringify({ type: "session", session: { ...b, status: "work" } })}`);
    return named;
  };
  await adapter.refresh();
  assert.equal(changes, 5, "notify once for the live change and once for the changed refresh result");
  assert.deepEqual(adapter.childCounts.get("root"), [2, 1]);
});

test("a parent key containing separators cannot hide changes to other subtree counters", async () => {
  const { adapter, refresh } = fixture();
  let changes = 0;
  adapter["onChange"] = () => changes++;
  await refresh([session("sub-a", "a"), session("sub-b", "b")]);
  assert.equal(changes, 1);
  await refresh([session("sub-a", "a=1/0,b")]);
  assert.deepEqual([...adapter.childCounts], [["a=1/0,b", [1, 0]]]);
  assert.equal(changes, 2, "the two different maps used to serialize to a=1/0,b=1/0");
});
