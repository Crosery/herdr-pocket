import { test, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import { reserveTerminalSplit, placeTerminalSplit, splitAnchorHost, uncertainSplit, type SplitTarget } from "../src/shell/terminalSplit.ts";
import { shellStore, tabLeaves, tabRootNode, focusedLeafOfTab, type ShellTab } from "../src/shell/shellStore.ts";
import { computeSplitLayout, MAX_SPLIT_LEAVES_PER_TAB } from "../src/shell/splitTree.ts";
import { clearPendingSplitPlacements } from "../src/shell/herdrDocSync.ts";

const initial = shellStore.get();
afterEach(() => {
  clearPendingSplitPlacements();
  shellStore.set(initial);
});

function workbench() {
  const tab: ShellTab = { id: "project", kind: "agent", mode: "chat", agentKey: "host/hc:original" };
  shellStore.set({ workbenchMode: "work", active: tab.id, tabs: [tab] });
  return { tabId: tab.id, paneId: focusedLeafOfTab(tab).id, direction: "right" } satisfies SplitTarget;
}
const current = () => shellStore.get().tabs[0]!;
const slots = () => new Map<string, number>();

test("a split requires a visible workspace and live anchor before spending a host slot", () => {
  const target = workbench(), pending = slots();
  for (const workbenchMode of ["assistant", "tasks"] as const) {
    shellStore.set({ workbenchMode });
    assert.equal(typeof reserveTerminalSplit(target, pending), "string");
  }
  shellStore.set({ workbenchMode: "work" });
  for (const stale of [{ paneId: "closed" }, { tabId: "gone" }]) {
    assert.equal(typeof reserveTerminalSplit({ ...target, ...stale }, pending), "string");
    assert.equal(placeTerminalSplit({ ...target, ...stale }, "host", "host/hc:later", "later"), false);
  }
  assert.equal(pending.size, 0);
  assert.equal(tabLeaves(current()).length, 1);
});

test("late host confirmation, failed placement and duplicate replies never split the wrong pane", () => {
  const target = workbench();
  const add = (id: string, pane: string) => placeTerminalSplit(target, "host", "host/hc:" + id, id, pane);
  assert.equal(add("another", "right"), true);
  assert.equal(add("another", "right"), true);
  assert.equal(add("different", "right"), false);
  const tab = current();
  const [before, after] = computeSplitLayout(tabRootNode(tab)).leaves;
  assert.equal(tabLeaves(tab).length, 2);
  assert.equal(before.leaf.id, target.paneId);
  assert.equal(before.leaf.content.kind === "agent" && before.leaf.content.mode, "chat");
  assert.equal(after.leaf.content.kind === "agent" && after.leaf.content.agentKey, "host/hc:another");
  assert.equal(after.leaf.content.kind === "agent" && after.leaf.content.mode, "term");
  assert.equal(focusedLeafOfTab(tab).id, after.leaf.id);
  assert.ok(before.unit.w > 0 && after.unit.w > 0 && after.unit.x >= before.unit.x + before.unit.w);
  assert.equal(after.unit.y, before.unit.y);
});

test("concurrent requests share the last slot, rejection releases it, and a full tab creates no orphan", () => {
  const target = workbench(), pending = slots();
  for (let n = 1; n < MAX_SPLIT_LEAVES_PER_TAB - 1; n++) {
    const id = "child-" + n;
    assert.ok(placeTerminalSplit(target, "host", "host/hc:" + id, id, "pane-" + n));
  }
  const release = reserveTerminalSplit(target, pending);
  if (typeof release !== "function") assert.fail(release);
  assert.equal(typeof reserveTerminalSplit({ ...target, direction: "down" }, pending), "string");
  release();
  const retry = reserveTerminalSplit(target, pending);
  if (typeof retry !== "function") assert.fail(retry);
  assert.ok(placeTerminalSplit(target, "host", "host/hc:last", "last", "last-pane"));
  retry();
  assert.equal(pending.size, 0);
  assert.equal(typeof reserveTerminalSplit(target, pending), "string");
  assert.equal(tabLeaves(current()).length, MAX_SPLIT_LEAVES_PER_TAB);
});

test("a timeout or uncertain write is not a safe signal to create a second terminal", () => {
  assert.ok(uncertainSplit({ code: "timeout" }));
  assert.ok(uncertainSplit({ uncertain: true, code: "offline" }));
  assert.ok(!uncertainSplit({ code: "not_found" }));
  assert.ok(uncertainSplit(new Error("document changed after terminal creation"), true));
});

test("an offline agent missing from the snapshot still owns its split target", () => {
  assert.equal(splitAnchorHost(undefined, "original/hc:term", "another"), "original");
  assert.equal(splitAnchorHost(undefined, "original/uniflo:session"), "original");
  assert.equal(splitAnchorHost("online", undefined, "another"), "online");
  assert.equal(splitAnchorHost(undefined, undefined, "document"), "document");
  assert.equal(splitAnchorHost(undefined, undefined, undefined), undefined);
});
