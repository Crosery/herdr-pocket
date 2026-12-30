import assert from "node:assert/strict";
import { test } from "node:test";
import { noticeIdentity, type Agent, type Device } from "@herdr-pocket/protocol";
import { isOnlySubagentsWorking, listGroup } from "../src/shell/agentInfo.ts";
import { buildHostSpaces } from "../src/shell/spaceSync.ts";
import { computeWorkspaceTopology } from "../src/shell/sidebarTopology.ts";
import { createAttentionTracker, reconcileAttentionSnapshot, clearAllAttentionInTracker, type AttentionItem } from "../src/lib/attentionCenter.ts";
import { adjudicateRelayNotice, resetSoundEventGateForTest } from "../src/lib/soundEventGate.ts";
import { liveStore } from "../src/lib/store.ts";

const device: Device = { id: "host", name: "测试主机", kind: "host", online: true, createdAt: 0, lastSeenAt: 0 };
const devices = { [device.id]: device };
const base: Agent = {
  key: "host/hc:review", deviceId: device.id, source: "hc", localId: "review", harness: "example",
  where: "演示 / 检查", status: "blocked", updatedAt: 0, statusKind: "permission", statusNote: "允许执行？",
};
const real: Agent = { ...base, interaction: { kind: "permission", source: "terminal", prompt: "允许执行？" } };
const empty: Agent = { ...base, interaction: { kind: "permission", source: "terminal", prompt: " " } };

function pageFor(agent: Agent) {
  const tab = { id: "page", kind: "agent" as const, agentKey: agent.key };
  const topology = computeWorkspaceTopology([tab], tab.id, () => agent, {}, [agent]);
  const page = [...topology.bySpace.values()][0]?.pages[0];
  assert.ok(page);
  return page;
}

test("sidebar group, workspace and pane counters use the same live evidence, without changing the source snapshot", () => {
  for (const a of [base, empty, { ...real, dormant: true }, { ...real, subscreen: "pager" as const }, real]) {
    const valid = a === real;
    const status = valid ? "blocked" : "idle";
    assert.equal(listGroup(a, devices), status);
    assert.equal(buildHostSpaces(device.id, [], [a], devices)[0]?.blocked, Number(valid));
    const page = pageFor(a);
    assert.equal(page.panes[0]?.status, status);
    assert.equal(page.hasBlocked, valid);
    assert.equal(a.status, "blocked");
    assert.equal(listGroup(a, {}), "offline");
  }
  const childActive = { ...empty, subagentsWorking: 1 };
  assert.equal(listGroup(childActive, devices), "working");
  assert.equal(isOnlySubagentsWorking(childActive), true);
  assert.equal(pageFor(childActive).hasWorking, true);
  assert.equal(listGroup({ ...real, subagentsWorking: 1 }, devices), "blocked");
});

test("bare labels and empty interactions neither seed, alert nor consume a later real prompt; withdrawal clears stale items", () => {
  for (const invalid of [base, empty, { ...real, exitedToShell: true }, { ...real, dormant: true }]) {
    const tracker = createAttentionTracker();
    let items: AttentionItem[] = [];
    const push = (a: Agent, focused = false) => {
      const result = reconcileAttentionSnapshot(tracker, items, [a], new Set([a.key]), focused);
      items = result.items;
      return result;
    };
    assert.deepEqual(push(invalid).items, []);
    clearAllAttentionInTracker(tracker, items, [invalid]);
    assert.equal(tracker.dismissedSigByKey.size, 0);
    push({ ...base, status: "working" });
    const quiet = push(invalid, true);
    assert.deepEqual(quiet.items, []);
    assert.deepEqual(quiet.chimes, []);
    assert.deepEqual(quiet.systemAlerts, []);
    assert.equal(quiet.newPeek, null);
    assert.equal(quiet.focusedTransitions, undefined);
    const entered = push(real);
    assert.equal(entered.newPeek?.category, "approval");
    assert.equal(entered.systemAlerts.length, 1);
    assert.equal(entered.chimes.length, 1);
    assert.equal(push(real).chimes.length, 0);
    assert.deepEqual(push(invalid).items, []);
    assert.equal(push(real).chimes.length, 1);
  }
});

test("an errored snapshot wins over retained prompt text, and a genuine question may arrive while working", () => {
  const tracker = createAttentionTracker();
  const seeded = reconcileAttentionSnapshot(tracker, [], [{ ...base, status: "idle" }], new Set(), false);
  const failed = reconcileAttentionSnapshot(tracker, seeded.items, [{ ...real, errored: true }], new Set(), false);
  assert.deepEqual(failed.items.map(i => i.category), ["error"]);
  assert.equal(failed.systemAlerts[0]?.category, "error");
  const choice: Agent = {
    ...base, status: "working", statusKind: "question",
    interaction: { kind: "question", source: "structured_tool", choices: [{ key: "a", label: "继续", selected: false }] },
  };
  const ask = reconcileAttentionSnapshot(tracker, failed.items, [choice], new Set(), false);
  assert.deepEqual(ask.items.map(i => i.category), ["question"]);
  assert.equal(ask.newPeek?.category, "question");
  assert.deepEqual(reconcileAttentionSnapshot(tracker, ask.items, [{ ...choice, status: "blocked" }], new Set(), false).chimes, []);
});

test("a speculative relay notice cannot play or reserve the real prompt's alert identity", t => {
  const prior = liveStore.get().agents;
  resetSoundEventGateForTest();
  t.after(() => { liveStore.set({ agents: prior }); resetSoundEventGateForTest(); });
  const check = (a: Agent) => {
    liveStore.set({ agents: { [device.id]: [a] } });
    return adjudicateRelayNotice({ id: "review", kind: "blocked", verdict: "decide", title: "检查", body: "允许执行？", agent: a.key }, {
      windowFocused: false, settings: { notifications: true, alertChimeOnlyLongTasks: true, notifySuppressWhenFocused: true },
    });
  };
  for (const a of [base, empty]) assert.equal(check(a).suppressedReason, "unconfirmed_prompt");
  assert.equal(check(real).allowed, true);
});

test("independent decisions and failures still ring, but an old target must not reopen a closed turn", t => {
  const prior = liveStore.get().agents;
  resetSoundEventGateForTest();
  t.after(() => { liveStore.set({ agents: prior }); resetSoundEventGateForTest(); });
  const opts = { windowFocused: false, settings: { notifications: true, alertChimeOnlyLongTasks: true, notifySuppressWhenFocused: true } };
  const notice = { id: "independent", kind: "blocked", verdict: "decide", title: "检查", body: "需要选择", agent: base.key };
  liveStore.set({ agents: {} });
  assert.equal(adjudicateRelayNotice(notice, opts).allowed, true);
  resetSoundEventGateForTest();
  const before = { ...real, turn: 0, sessionKey: "review" };
  const done: Agent = { ...before, status: "done", turn: 1, interaction: undefined };
  liveStore.set({ agents: { [device.id]: [done] } });
  const expired = { ...notice, targetIdentity: noticeIdentity(before) };
  assert.equal(adjudicateRelayNotice(expired, opts).suppressedReason, "unconfirmed_prompt");
  const current = { ...notice, targetIdentity: noticeIdentity(done) };
  assert.equal(adjudicateRelayNotice(current, opts).allowed, true);
  liveStore.set({ agents: { [device.id]: [{ ...empty, errored: true }] } });
  const failure = adjudicateRelayNotice({ ...notice, id: "failed", verdict: "failed" }, opts);
  assert.equal(failure.soundCategory, "error");
  assert.equal(failure.allowed, true);
});
