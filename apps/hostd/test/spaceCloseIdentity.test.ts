import test from "node:test";
import assert from "node:assert/strict";
import { HerdrApp, NoDesktopApp } from "../src/create.ts";
import type { CloseCore } from "../src/closeTargets.ts";
import type { HcTerminal } from "../src/hc.ts";

const tab = (terminal: string) => ({ id: `tab-${terminal}`, root: { children: [{ content: { terminal } }] } });
const target = { id: "core-id", name: "notes", tabs: [tab("local")] };
const other = { id: "other-id", name: "other", tabs: [tab("other")] };
const alias = { spaceId: target.name, spaceName: target.name };
const explicit = { spaceId: target.id, spaceName: target.name };
const terminal = (address: string, space?: string, parent?: string): HcTerminal => ({
  address, parent, labels: space ? { "herdr.space": space } : {},
});

function fixture(initial: unknown[]) {
  const app = new HerdrApp();
  const commands: unknown[] = [];
  const killed: string[] = [];
  const labeled: string[] = [];
  const removed: string[] = [];
  const commits: unknown[] = [];
  const terminals = new Map<string, HcTerminal>();
  const state = { spaces: initial, version: 1 };
  app.spaces = async () => [];
  app.spacesFromDocs = () => [];
  app.command = async (cmd, args) => {
    commands.push([cmd, args]);
    throw new NoDesktopApp();
  };
  const core: CloseCore = {
    terminals,
    docGet: async () => ({ version: state.version, value: { spaces: state.spaces } }),
    docSet: async (_, doc, version) => {
      commits.push(doc);
      return version + 1;
    },
    label: async addr => { labeled.push(addr); },
    kill: async addr => { killed.push(addr); },
    rm: async addr => { removed.push(addr); },
  };
  const herdr = {
    agents: [] as Array<{ workspace_id: string }>,
    workspaces: [] as Array<{ id: string; label: string }>,
    call: async (method: string, args: unknown) => { commands.push([method, args]); return { ok: true }; },
  };
  const close = (input: { spaceId?: string; spaceName?: string }) => app.deleteSpace(input, core, { herdr });
  const untouched = () => assert.deepEqual([...commands, ...commits, ...labeled, ...killed, ...removed], []);
  return { app, state, core, terminals, commands, killed, labeled, removed, commits, herdr, close, untouched };
}

test("a legacy ID copied from a unique display name resolves to the real ID, never a raw command", async () => {
  for (const name of [target.name, "herdr:literal"]) {
    const f = fixture([{ ...target, name }, other]);
    assert.deepEqual(await f.close({ spaceId: name, spaceName: name }), { closedTerminals: 1, spaceId: target.id });
    assert.deepEqual(f.commands, [["space.close", { id: target.id, confirmed: true }]]);
    assert.deepEqual(f.commits, [{ spaces: [other] }]);
    assert.deepEqual(f.killed, ["local"]);
  }
});

test("an ID/name collision or unknown ID cannot redirect deletion or cause a speculative close", async () => {
  const collision = { ...other, id: target.name };
  for (const { spaces, request, code } of [
    { spaces: [target, collision], request: alias, code: "conflict" },
    { spaces: [collision], request: alias, code: "conflict" },
    { spaces: [target, other], request: { ...explicit, spaceName: other.name }, code: "conflict" },
    { spaces: [target, { ...other, name: target.name }], request: alias, code: "conflict" },
    { spaces: [{ ...target, machine: "remote" }], request: alias, code: "forbidden" },
    { spaces: [other], request: explicit, code: "not_found" },
    { spaces: [other], request: { spaceId: target.id }, code: "not_found" },
  ]) {
    const f = fixture(spaces);
    await assert.rejects(f.close(request), { code });
    f.untouched();
  }
});

test("a workspace prefix is not authority: exact ID + label, no stale or ambiguous TUI routing", async () => {
  const f = fixture([target]);
  const ws = { id: "workspace", label: target.name };
  f.herdr.workspaces.push(ws);
  const spaceId = `herdr:${ws.id}`;
  await assert.rejects(f.close(alias), { code: "conflict" });
  await assert.rejects(f.close({ spaceName: target.name }), { code: "conflict" });
  await assert.rejects(f.close({ spaceId, spaceName: spaceId }), { code: "conflict" });
  await assert.rejects(f.close({ spaceId, spaceName: other.name }), { code: "conflict" });
  await assert.rejects(f.close({ spaceId: "herdr:missing" }), { code: "not_found" });
  f.untouched();
  assert.deepEqual(await f.close({ spaceId, spaceName: ws.label }), { closedTerminals: 0, spaceId });
  assert.deepEqual(f.commands, [["workspace.close", { workspace_id: ws.id, close_group: true }]]);
  assert.deepEqual(f.killed, []);
});

test("legacy standalone rows resolve live owners, deny ambiguous labels and never dispatch a display ID", async () => {
  const f = fixture([]);
  f.terminals.set("owner", { address: "owner", labels: { where: `${target.name} / shell` } });
  f.terminals.set("different", { address: "different", labels: { "herdr.space": target.name, where: other.name } });
  await assert.rejects(f.close(alias), { code: "conflict" });
  f.untouched();
  f.terminals.delete("different");
  assert.deepEqual(await f.close(alias), { closedTerminals: 1 });
  assert.deepEqual(f.killed, ["owner"]);
  assert.deepEqual(f.commands, []);
});

test("CAS retry recomputes ownership and preserves moved, referenced and detached subtrees", async () => {
  const before = ["root", "moved", "reassigned", "released", "doc-only", "flat"];
  const f = fixture([{ ...target, tabs: before.map(tab) }, other]);
  for (const addr of before) f.terminals.set(addr, terminal(addr, target.id));
  f.terminals.set("descendant", terminal("descendant", undefined, "root"));
  f.terminals.set("kept", { ...terminal("kept", undefined, "root"), keep: true });
  f.terminals.set("retained-child", terminal("retained-child", undefined, "root"));
  f.terminals.set("retained-grandchild", terminal("retained-grandchild", undefined, "retained-child"));
  f.terminals.set("stale-grandchild", terminal("stale-grandchild", target.id, "moved"));
  f.terminals.set("tab-only", { ...terminal("tab-only", undefined, "root"), labels: { "herdr.tab": "survivor" } });
  const latest = { ...target, tabs: ["root", "reassigned", "new", "doc-only"].map(tab) };
  const survivor = { ...other, tabs: [
    tab("moved"), tab("doc-only"), tab("retained-child"),
    { id: "survivor", terminals: [{ id: "flat" }] },
  ] };
  const attempts: number[] = [];
  f.core.docSet = async (_key, doc, version) => {
    attempts.push(version);
    if (version === 1) {
      f.terminals.get("moved")!.labels!["herdr.space"] = other.id;
      f.state.spaces = [latest, survivor];
      f.state.version++;
      return null;
    }
    // A live label can change even while the successful CAS is in flight.
    f.terminals.get("reassigned")!.labels!["herdr.space"] = other.id;
    f.commits.push(doc);
    return version + 1;
  };
  const result = await f.close(explicit);
  assert.deepEqual(attempts, [1, 2]);
  assert.deepEqual(f.commits, [{ spaces: [survivor] }]);
  for (const log of [f.labeled, f.killed, f.removed]) assert.deepEqual(log.sort(), ["descendant", "new", "root"]);
  assert.equal(result.closedTerminals, f.killed.length);
});

test("CAS retries cannot retarget a replacement or a renamed space, even when ID equals the old name", async () => {
  for (const next of [target, { ...other, id: target.name }]) {
    const f = fixture([{ ...target, id: target.name }]);
    f.core.docSet = async () => { f.state.spaces = [next]; f.state.version++; return null; };
    await assert.rejects(f.close(alias), { code: "conflict" });
    assert.deepEqual(f.commands, [["space.close", { id: target.name, confirmed: true }]]);
    assert.deepEqual([...f.killed, ...f.removed, ...f.labeled], []);
  }
});

test("when the window already removed the target, retained references still veto stale labels", async () => {
  const f = fixture([target, other]);
  f.terminals.set("local", terminal("local", target.id));
  f.app.command = async () => {
    f.state.spaces = [{ ...other, tabs: target.tabs }];
    return null;
  };
  const result = await f.close(explicit);
  assert.equal(result.closedTerminals, 0);
  assert.deepEqual([...f.killed, ...f.removed, ...f.labeled, ...f.commits], []);
});

test("pane CAS retries recompute detached children before pruning and again before teardown", async () => {
  const f = fixture([target, other]);
  f.terminals.set("local", terminal("local", target.id));
  for (const child of ["moved", "doc-only", "label-only", "late", "dependent"]) {
    f.terminals.set(child, terminal(child, undefined, "local"));
  }
  f.terminals.set("nested", terminal("nested", undefined, "moved"));
  const survivor = { ...other, tabs: [tab("moved"), tab("doc-only")] };
  f.core.docSet = async (_key, doc, version) => {
    if (version === 1) {
      f.terminals.get("moved")!.labels!["herdr.space"] = other.id;
      f.terminals.get("label-only")!.labels!["herdr.space"] = other.id;
      f.state.spaces = [target, survivor];
      f.state.version++;
      return null;
    }
    f.terminals.get("late")!.labels!["herdr.space"] = other.id;
    f.commits.push(doc);
    return version + 1;
  };
  const result = await f.app.closeAgentTerminal({ localId: "local" }, f.core);
  assert.deepEqual(f.commits, [{ spaces: [{ ...target, tabs: [] }, survivor] }]);
  assert.equal(result.closedTab, true);
  assert.equal(result.closedTerminals, 2);
  for (const log of [f.labeled, f.killed, f.removed]) assert.deepEqual(log.sort(), ["dependent", "local"]);
});

test("space.delete forgets only the verified identity, including legacy and name-only home orphans", async () => {
  const { Host } = await import("../src/host.ts");
  const host = new Host({
    config: { server: "https://pocket.example.com", deviceId: "host", name: "fixture", token: "fixture" },
    log: () => {},
  });
  const calls: unknown[] = [];
  host.sessionRestorer.forgetSpace = (id, name) => { calls.push([id, name]); };
  const instance = host as unknown as {
    handlers: { "space.delete": (params: { spaceId?: string; spaceName?: string }, from: string) => Promise<unknown> };
    dismissedDefaultHomeSpace: boolean;
  };
  const f = fixture([]);
  Object.assign(host, {
    hc: { ...f.core, list: async () => {} }, app: f.app, herdr: f.herdr,
    refreshNames: async () => {}, publishNow: () => {},
  });
  const close = instance.handlers["space.delete"];
  f.terminals.set("orphan", { address: "orphan", labels: { where: "notes / shell" } });
  await close(alias, "viewer");
  f.terminals.set("home", { address: "home", labels: { where: "~ / shell" } });
  await close({ spaceName: "~" }, "viewer");
  assert.equal(instance.dismissedDefaultHomeSpace, true);
  f.state.spaces = [target];
  await close(alias, "viewer");
  assert.deepEqual(calls, [[undefined, "notes"], [undefined, "~"], [target.id, undefined]]);
});
