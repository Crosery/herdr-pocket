import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  ATTENTION_DISMISSED_STORAGE_KEY, acknowledgeAgentAttention, attentionIncidentSignature, attentionStore,
  clearAllAttentionItems, createAttentionTracker, dismissAttentionItem, dismissAttentionPeek, isRuntimeAgentAttentionDismissed,
  jumpToAttentionAgent, jumpToNextAttentionItem, reconcileAttentionSnapshot, resetAttentionRuntimeForTest,
  type AttentionItem,
} from "../src/lib/attentionCenter.ts";
import { liveStore } from "../src/lib/store.ts";
import { shellStore } from "../src/shell/shellStore.ts";

function question(deviceId = "A"): Agent {
  return {
    key: deviceId + "/job", deviceId, localId: "job", source: "uniflo", harness: "codex", isShell: false,
    name: "校对摘要", where: "书稿 / 项目", status: "blocked", statusKind: "question",
    sessionKey: "private-session", programPid: 42, turn: 1, statusSince: 100, updatedAt: 101,
    interaction: { kind: "question", source: "structured_tool", prompt: "保留这段完整说明。".repeat(15) + "选择甲？",
      choices: [{ key: "a", label: "初稿" }, { key: "b", label: "终稿" }] },
  };
}
const original = question();
const variants = [
  { turn: 2 }, { statusSince: 102 }, { sessionKey: "replacement" }, { sessionClearedAt: 88 },
  { programPid: 43 }, { localId: "other" }, { source: "hc" as const }, { harness: "other" },
  { interaction: { ...original.interaction!, multiSelect: true } },
  { interaction: { ...original.interaction!, source: "terminal" as const } },
  { interaction: { ...original.interaction!, choices: [{ key: "a", label: "第一章" }] } },
  { interaction: { ...original.interaction!, choices: original.interaction!.choices!.toReversed() } },
  { interaction: { ...original.interaction!, prompt: original.interaction!.prompt!.replace("选择甲", "选择乙") } },
].map(delta => ({ ...original, ...delta }));
const queue = (agents: Agent[]) => reconcileAttentionSnapshot(createAttentionTracker(), [], agents, new Set(), false, 102).items;
const publish = (agents: Agent[], items: AttentionItem[]) => {
  liveStore.set({ agents: Object.groupBy(agents, a => a.deviceId) as Record<string, Agent[]> });
  attentionStore.set({ items, peek: items[0] ?? null });
};

function isolated(fn: (saved: Map<string, string>) => void) {
  const map = new Map<string, string>();
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (k: string) => map.get(k) ?? null, removeItem: (k: string) => map.delete(k),
    setItem: (k: string, v: string) => map.set(k, v),
  } });
  try { resetAttentionRuntimeForTest(); fn(map); }
  finally {
    resetAttentionRuntimeForTest(); liveStore.set({ agents: {} });
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

test("seen identity covers the full prompt, choices and terminal incarnation but not a title or cursor update", () => {
  const sig = (a: Agent) => attentionIncidentSignature(a, "question");
  for (const next of variants) assert.notEqual(sig(next), sig(original));
  assert.equal(sig({ ...original, title: "renamed", updatedAt: 888 }), sig(original));
  const legacy = { ...original, sessionKey: undefined, programPid: undefined };
  assert.notEqual(sig(legacy), sig({ ...legacy, turn: 2 }));
  assert.notEqual(sig({ ...legacy, statusNote: "a".repeat(130) + "A" }), sig({ ...legacy, statusNote: "a".repeat(130) + "B" }));
  assert.equal(sig(original).includes("private-session"), false);
});

test("exact repeats stay quiet through reload, but replacements at the same public key surface", () => isolated(saved => {
  for (const method of ["dismiss", "clear", "peek", "ack"]) {
    resetAttentionRuntimeForTest();
    const items = queue([original]);
    publish([original], items);
    if (method === "dismiss") dismissAttentionItem(items[0]!.id);
    if (method === "clear") clearAllAttentionItems(items);
    if (method === "peek") dismissAttentionPeek(items[0]);
    if (method === "ack") acknowledgeAgentAttention(original.key, original);
    assert.equal(attentionStore.get().items.length, 0);
    const stored = saved.get(ATTENTION_DISMISSED_STORAGE_KEY);
    assert.ok(stored && !/保留这段|终稿|private-session/.test(stored));
    resetAttentionRuntimeForTest({ keepStorage: true });
    assert.equal(isRuntimeAgentAttentionDismissed(original), true);
    for (const next of variants) assert.equal(isRuntimeAgentAttentionDismissed(next), false);
  }
}));

test("a stale click, ignore, filtered read, keyboard jump or phone acknowledgement cannot consume a replacement", () => isolated(() => {
  const old = queue([original])[0]!;
  for (const next of variants) {
    const newer = queue([next])[0]!;
    assert.notEqual(old.id, newer.id);
    const before = shellStore.get();
    publish([next], [old]);
    assert.equal(jumpToAttentionAgent(old.agentKey, old), false);
    assert.equal(jumpToNextAttentionItem([old]), false);
    assert.equal(shellStore.get(), before);
    assert.equal(acknowledgeAgentAttention(original.key, original), false);
    dismissAttentionItem(old.id);
    assert.equal(isRuntimeAgentAttentionDismissed(next), false);
    publish([next], [newer]);
    dismissAttentionItem(old.id);
    dismissAttentionPeek(old);
    clearAllAttentionItems([old]);
    assert.equal(jumpToAttentionAgent(old.agentKey, old), false);
    assert.deepEqual(attentionStore.get().items, [newer]);
    assert.equal(attentionStore.get().peek, newer);
    assert.equal(isRuntimeAgentAttentionDismissed(next), false);
  }
  publish([], [old]);
  assert.equal(jumpToAttentionAgent(old.agentKey, old), false);
}));

test("same title on two devices has explicit ownership and a filtered clear affects only displayed rows", () => isolated(() => {
  const b = question("B");
  const approval: Agent = { ...b, interaction: { kind: "permission", source: "terminal", prompt: "先阅读？" } };
  const cards = queue([original, approval]);
  assert.equal(cards[0]?.title, cards[1]?.title);
  assert.notEqual(cards[0]?.deviceLabel, cards[1]?.deviceLabel);
  publish([original, approval], cards);
  clearAllAttentionItems(cards.filter(c => c.category === "approval"));
  assert.deepEqual(attentionStore.get().items.map(i => i.agentKey), [original.key]);
  assert.equal(isRuntimeAgentAttentionDismissed(original), false);
  assert.equal(isRuntimeAgentAttentionDismissed(approval), true);
}));
