import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Agent, SpaceInfo } from "@herdr-pocket/protocol";
import { getAgentByKeyIndex, liveStore } from "../src/lib/store.ts";
import {
  activeTabIdForSpace, openAgentTab, setSelectedSpace, shellStore, visibleTabsForSpace,
} from "../src/shell/shellStore.ts";

const initialLive = liveStore.get();
const initialShell = shellStore.get();
afterEach(() => {
  shellStore.set(initialShell);
  liveStore.set(initialLive);
});

function agent(deviceId: string, localId: string, fields: Partial<Agent> = {}): Agent {
  return {
    key: `${deviceId}/hc:${localId}`, deviceId, localId, source: "hc", harness: "sh",
    status: "idle", isShell: false, updatedAt: 1, ...fields,
  };
}
function space(name: string, active = false): SpaceInfo {
  return { id: "id-" + name, name, tabs: 1, terminals: 1, active };
}
function arrange(agents: Agent[], spaces: Record<string, SpaceInfo[]>) {
  const byHost: Record<string, Agent[]> = {};
  for (const a of agents) (byHost[a.deviceId] ??= []).push(a);
  liveStore.set({ agents: byHost, spaces });
  shellStore.set({ tabs: [], active: null, activeBySpace: {}, selectedSpace: null, navHistoryBySpace: {} });
}

// Use the same live lookup, catalog and active selector as ShellMain. Checking only
// shellStore.active would miss a selected tab filtered out before its pane mounts.
function visible(scope = shellStore.get().selectedSpace) {
  const { agents, spaces } = liveStore.get();
  const index = getAgentByKeyIndex(agents);
  return visibleTabsForSpace(shellStore.get().tabs, scope, k => index.get(k), spaces)
    .map(tab => tab.kind === "agent" ? tab.agentKey : tab.id);
}
function expectActive(a: Agent, scope: string | null) {
  const state = shellStore.get();
  const { agents, spaces } = liveStore.get();
  const index = getAgentByKeyIndex(agents);
  const target = state.tabs.find(tab => tab.kind === "agent" && tab.agentKey === a.key);
  assert.ok(target);
  assert.equal(state.active, target.id);
  assert.equal(state.selectedSpace, scope);
  assert.equal(activeTabIdForSpace(state, k => index.get(k), spaces), target.id, "selected agent must have a mounted foreground tab");
  assert.ok(visible().includes(a.key));
}

test("an agent without location opens in its host's active or first space and stays visible on refocus", () => {
  const a = agent("work", "one", { where: "", cwd: "" });
  for (const catalog of [[space("backend"), space("docs")], [space("docs"), space("backend", true)]]) {
    arrange([a], { work: catalog });
    openAgentTab(a.key, "chat");
    expectActive(a, "work\0backend");
    assert.deepEqual(visible("work\0docs"), []);
    setSelectedSpace("work\0docs");
    assert.equal(shellStore.get().active, null);
    openAgentTab(a.key, "term");
    expectActive(a, "work\0backend");
    assert.equal(shellStore.get().tabs.length, 1);
  }
});

test("same-named spaces on different hosts preserve distinct tabs and remembered selections on return", () => {
  const work = agent("work", "one");
  const other = agent("other", "one");
  const named = agent("work", "two", { where: "backend / topic" });
  arrange([work, other, named], { work: [space("backend")], other: [space("backend")] });
  openAgentTab(named.key);
  openAgentTab(work.key);
  openAgentTab(other.key);
  expectActive(other, "other\0backend");
  assert.deepEqual(visible(), [other.key]);
  setSelectedSpace("work\0backend");
  expectActive(work, "work\0backend");
  assert.deepEqual(visible(), [named.key, work.key]);
  setSelectedSpace("other\0backend");
  expectActive(other, "other\0backend");
});

test("catalog ids and longest legacy space names outrank stale labels, shorter names and the active default", () => {
  const backend = space("backend", true);
  const nested = space("backend / docs");
  const explicit = agent("work", "id", { spaceId: nested.id, spaceName: backend.name, where: "backend / old" });
  const legacy = agent("work", "legacy", { where: "backend / docs / review" });
  const named = agent("work", "name", { spaceName: nested.name });
  arrange([explicit, legacy, named], { work: [backend, nested] });
  for (const a of [explicit, legacy, named]) {
    openAgentTab(a.key);
    expectActive(a, "work\0backend / docs");
  }
  assert.deepEqual(visible("work\0backend"), []);
});

test("an explicitly opened live agent with no catalog or space leaves the old filter without borrowing another host's space", () => {
  const a = agent("work", "one", { where: "backend / main" });
  const unassigned = agent("other", "one");
  arrange([a, unassigned], { work: [space("backend")] });
  openAgentTab(a.key);
  openAgentTab(unassigned.key);
  expectActive(unassigned, null);
  assert.deepEqual(visible("other\0backend"), []);
  setSelectedSpace("work\0backend");
  expectActive(a, "work\0backend");
  assert.deepEqual(visible(), [a.key]);
  openAgentTab(unassigned.key);
  expectActive(unassigned, null);
});

test("unknown keys, pending explicit ownership, disabled follow and passive updates do not clear a selected filter", () => {
  const a = agent("work", "one", { where: "backend / main" });
  const other = agent("other", "one");
  const pending = agent("other", "pending", { spaceId: "pending-space" });
  const cases: [string, Parameters<typeof openAgentTab>[2]][] = [
    ["unknown/hc:missing", undefined], [pending.key, undefined],
    [other.key, { followSpace: false }], [other.key, { activate: false }], [other.key, { trigger: "auto" }],
    [other.key, { docMeta: { docHostId: other.deviceId, docSpaceId: "pending-space" } }],
  ];
  for (const [key, opts] of cases) {
    arrange([a, other, pending], { work: [space("backend")] });
    openAgentTab(a.key);
    openAgentTab(key, "term", opts);
    assert.equal(shellStore.get().selectedSpace, "work\0backend");
    assert.deepEqual(visible(), [a.key]);
  }
});
