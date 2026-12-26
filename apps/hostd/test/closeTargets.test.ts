import test from "node:test";
import assert from "node:assert/strict";
import { HerdrApp, NoDesktopApp } from "../src/create.ts";
import { closeHerdrPane, type CloseCore } from "../src/closeTargets.ts";
import type { HerdrAdapter } from "../src/herdr.ts";

const target = { id: "target", name: "demo", tabs: [{ root: { content: { terminal: "old" } } }] };
function fixture() {
  const app = new HerdrApp();
  const commands: string[] = [];
  const killed: string[] = [];
  app.command = async (cmd) => { commands.push(cmd); throw new NoDesktopApp(); };
  const hc: CloseCore = {
    terminals: new Map(),
    docGet: async () => ({ version: 1, value: { spaces: [target] } }),
    docSet: async (_name, _doc, version) => version + 1,
    kill: async (id) => { killed.push(id); },
  };
  return { app, hc, killed, commands };
}

test("name resolution pins identity, rebuilds CAS from latest doc and never kills stale children", async () => {
  const { app, hc, killed } = fixture();
  const concurrent = { ...target, id: "new-space", tabs: [] };
  const latest = { ...target, tabs: [{ root: { content: { terminal: "new" } } }] };
  let reads = 0;
  const versions: number[] = [];
  hc.docGet = async () => ({
    version: ++reads,
    value: { activeSpaceId: target.id, spaces: reads === 1 ? [target] : [concurrent, latest] },
  });
  hc.docSet = async (_name, next, version) => {
    versions.push(version);
    if (version === 1) return null;
    assert.deepEqual(next, { activeSpaceId: concurrent.id, spaces: [concurrent] });
    return version + 1;
  };
  const res = await app.deleteSpace({ spaceName: target.name }, hc);
  assert.deepEqual(versions, [1, 2]);
  assert.deepEqual(killed, ["new"]);
  assert.equal(res.closedTerminals, killed.length);
});

test("both null and thrown CAS conflicts exhaust the close retry budget without killing anything", async () => {
  for (const action of ["space", "terminal"]) {
    const { app, hc, killed } = fixture();
    let reads = 0;
    hc.docGet = async () => ({ version: ++reads, value: { spaces: [target] } });
    hc.docSet = async (_name, _doc, version) => {
      if (version === 1) throw new Error("version conflict");
      return null;
    };
    await assert.rejects(action === "space" ? app.deleteSpace({ spaceId: target.id }, hc)
      : app.closeAgentTerminal({ localId: "old" }, hc), { code: "conflict" });
    assert.equal(reads, 3, "close CAS contract permits exactly three attempts");
    assert.deepEqual(killed, []);
  }
});

test("machine and ambiguous spaces reject before dispatch by id or name", async () => {
  const { app, hc, killed, commands } = fixture();
  hc.docGet = async () => ({ version: 1, value: { spaces: [{ ...target, machine: "remote" }] } });
  for (const req of [{ spaceId: target.id }, { spaceName: target.name }]) {
    await assert.rejects(app.deleteSpace(req, hc), { code: "forbidden" });
  }
  hc.docGet = async () => ({ version: 1, value: { spaces: [target, { ...target, id: "other" }] } });
  await assert.rejects(app.deleteSpace({ spaceName: target.name }, hc), { code: "conflict" });
  assert.deepEqual(commands, []);
  assert.deepEqual(killed, []);
});

test("an explicit space id never also deletes a different same-name workspace; rejected kills are failures", async () => {
  const { app, hc } = fixture();
  const calls: string[] = [];
  const herdr = {
    workspaces: [{ id: "other", label: target.name }], agents: [{ workspace_id: "other" }],
    call: async (method: string) => { calls.push(method); throw new Error("rejected"); },
  };
  await app.deleteSpace({ spaceId: target.id, spaceName: target.name }, hc, { herdr });
  assert.deepEqual(calls, []);
  await assert.rejects(app.deleteSpace({ spaceId: "herdr:other" }, hc, { herdr }), { code: "internal" });
  hc.kill = async () => { throw new Error("rejected"); };
  await assert.rejects(app.deleteSpace({ spaceId: target.id }, hc), { code: "internal" });
  await assert.rejects(app.closeAgentTerminal({ localId: "old" }, hc), { code: "internal" });
});

test("pane close falls back to the pane list, removes the exact live row only after acknowledgement", async () => {
  const pane = { pane_id: "pane-a", terminal_id: "terminal-a", workspace_id: "workspace", tab_id: "tab" };
  const other = { ...pane, terminal_id: "terminal-b", pane_id: "pane-b" };
  for (const id of [pane.terminal_id, pane.pane_id]) {
    const adapter: Pick<HerdrAdapter, "agents" | "panes" | "call"> = {
      agents: [{ ...pane, pane_id: "" }, other],
      panes: [pane, other],
      call: async () => { throw new Error("failed"); },
    };
    await assert.rejects(closeHerdrPane(adapter, id), { code: "internal" });
    assert.equal(adapter.panes.length, 2);
    adapter.call = async (method, args) => {
      assert.equal(method, "pane.close");
      assert.deepEqual(args, { pane_id: pane.pane_id });
      return {};
    };
    await closeHerdrPane(adapter, id);
    assert.deepEqual(adapter.panes, [other]);
    assert.deepEqual(adapter.agents, [other]);
  }
});
