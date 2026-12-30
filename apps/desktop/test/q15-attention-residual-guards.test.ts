import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Agent } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".tsx") && !url.includes("/node_modules/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  acknowledgeAgentAttention,
  attentionStore,
  createAttentionTracker,
  disambiguateDeviceLabels,
  isAttentionItemLiveForAgent,
  isRuntimeAgentAttentionDismissed,
  jumpToAttentionAgent,
  jumpToNextAttentionItem,
  reconcileAttentionSnapshot,
  resetAttentionRuntimeForTest,
} = await import("../src/lib/attentionCenter.ts");
type AttentionItem = import("../src/lib/attentionCenter.ts").AttentionItem;
const { PocketDroplet } = await import("../src/components/PocketDroplet.tsx");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");

function makeQuestion(deviceId: string, patch: Partial<Agent> = {}): Agent {
  return {
    key: `${deviceId}/job`,
    deviceId,
    localId: "job",
    source: "uniflo",
    harness: "codex",
    isShell: false,
    name: "校对摘要",
    where: "书稿 / 项目",
    status: "blocked",
    statusKind: "question",
    sessionKey: `${deviceId}-sess-1`,
    programPid: 42,
    turn: 1,
    statusSince: 1_000,
    updatedAt: 1_000,
    interaction: {
      kind: "question",
      source: "structured_tool",
      prompt: "用哪一版？",
      choices: [
        { key: "a", label: "初稿", selected: false },
        { key: "b", label: "终稿", selected: false },
      ],
    },
    ...patch,
  };
}

function withIsolatedRuntime(fn: () => void) {
  const map = new Map<string, string>();
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevNotif = settingsStore.get().notifications;
  const prevShell = shellStore.get();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => map.set(k, v),
      removeItem: (k: string) => map.delete(k),
    },
  });
  try {
    resetAttentionRuntimeForTest();
    liveStore.set({ agents: {}, devices: {}, spaces: {} });
    fn();
  } finally {
    resetAttentionRuntimeForTest();
    liveStore.set({ agents: {}, devices: {}, spaces: {} });
    settingsStore.set({ notifications: prevNotif });
    shellStore.set(prevShell);
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

test("Q15: disambiguateDeviceLabels handles case/whitespace collisions and upgrades surviving completed cards", () => {
  const labels = disambiguateDeviceLabels(
    new Map([
      ["mac-a", "WorkBook"],
      ["mac-b", " workbook "],
      ["mac-c", "Studio"],
    ]),
  );
  assert.equal(labels.get("mac-a"), "WorkBook · mac-a");
  assert.equal(labels.get("mac-b"), "workbook · mac-b");
  assert.equal(labels.get("mac-c"), "Studio");

  const tracker = createAttentionTracker();
  const workingA = makeQuestion("mac-a", { status: "working", interaction: undefined, statusKind: undefined });
  const seed = reconcileAttentionSnapshot(tracker, [], [workingA], new Set(), false, 1_000, {
    deviceLabels: new Map([["mac-a", "WorkBook"]]),
  });
  const doneA = reconcileAttentionSnapshot(
    tracker,
    seed.items,
    [{ ...workingA, status: "done", updatedAt: 70_000 }],
    new Set(),
    false,
    70_000,
    { deviceLabels: new Map([["mac-a", "WorkBook"]]) },
  );
  assert.equal(doneA.items.length, 1);
  assert.equal(doneA.items[0]?.deviceLabel, "WorkBook");

  // Second same-named host joins -> existing surviving completed card on mac-a upgrades to explicit ownership
  const qB = makeQuestion("mac-b");
  const withB = reconcileAttentionSnapshot(
    tracker,
    doneA.items,
    [{ ...workingA, status: "done", updatedAt: 70_000 }, qB],
    new Set(),
    false,
    75_000,
    { deviceLabels: new Map([["mac-a", "WorkBook"], ["mac-b", "WorkBook"]]) },
  );
  const completedA = withB.items.find((i) => i.agentKey === "mac-a/job");
  const blockedB = withB.items.find((i) => i.agentKey === "mac-b/job");
  assert.equal(completedA?.deviceLabel, "WorkBook · mac-a");
  assert.equal(blockedB?.deviceLabel, "WorkBook · mac-b");
});

test("Q15: jumpToNextAttentionItem skips stale head card without consuming replacement and navigates to live second item", () =>
  withIsolatedRuntime(() => {
    const tracker = createAttentionTracker();
    const aOld = makeQuestion("A");
    const bLive = makeQuestion("B");
    const seeded = reconcileAttentionSnapshot(tracker, [], [aOld, bLive], new Set(), false, 1_000, {
      deviceLabels: new Map([["A", "WorkBook"], ["B", "WorkBook"]]),
    });
    const [cardA, cardB] = seeded.items;
    assert.ok(cardA && cardB);

    // A moves to a new prompt with different options while UI still holds [cardA, cardB]
    const aNew = makeQuestion("A", {
      interaction: {
        kind: "question",
        source: "structured_tool",
        prompt: "用哪一版？",
        choices: [{ key: "a", label: "新版一", selected: false }],
      },
    });
    liveStore.set({ agents: { A: [aNew], B: [bLive] } });
    attentionStore.set({ items: [cardA, cardB], peek: cardA, windowFocused: true });

    // Clicking or jumping skips stale cardA (must NOT dismiss aNew!) and opens live cardB
    assert.equal(jumpToNextAttentionItem([cardA, cardB]), true);
    assert.equal(isRuntimeAgentAttentionDismissed(aNew), false);
    assert.equal(isRuntimeAgentAttentionDismissed(bLive), true);
    assert.equal(attentionStore.get().items.some((i) => i.id === cardB.id), false);

    // When only stale cardA remains, jumpToNextAttentionItem refuses
    assert.equal(jumpToNextAttentionItem([cardA]), false);
    assert.equal(isRuntimeAgentAttentionDismissed(aNew), false);
  }));

test("Q15: PocketDroplet hides stale/deleted/replaced peek cards and excludes stale cards from +N count", () =>
  withIsolatedRuntime(() => {
    settingsStore.set({ notifications: true });
    const tracker = createAttentionTracker();
    const aOld = makeQuestion("A");
    const bLive = makeQuestion("B");
    const seeded = reconcileAttentionSnapshot(tracker, [], [aOld, bLive], new Set(), false, 1_000, {
      deviceLabels: new Map([["A", "WorkBook"], ["B", "WorkBook"]]),
    });
    const cardA = seeded.items.find((i) => i.agentKey === "A/job")!;
    const cardB = seeded.items.find((i) => i.agentKey === "B/job")!;

    // 1. Deleted peek agent -> PocketDroplet renders nothing
    liveStore.set({ agents: { B: [bLive] } });
    attentionStore.set({ items: [cardA, cardB], peek: cardA, windowFocused: true });
    assert.equal(isAttentionItemLiveForAgent(cardA, undefined), false);
    assert.equal(renderToStaticMarkup(React.createElement(PocketDroplet)), "");

    // 2. Replaced prompt on A -> stale peek cardA is hidden; live peek cardB renders without counting stale cardA (+1 absent)
    const aReplaced = makeQuestion("A", { sessionKey: "A-sess-2", turn: 2, programPid: 43 });
    liveStore.set({ agents: { A: [aReplaced], B: [bLive] } });
    attentionStore.set({ items: [cardA, cardB], peek: cardA, windowFocused: true });
    assert.equal(isAttentionItemLiveForAgent(cardA, aReplaced), false);
    assert.equal(renderToStaticMarkup(React.createElement(PocketDroplet)), "");

    attentionStore.set({ items: [cardA, cardB], peek: cardB, windowFocused: true });
    const html = renderToStaticMarkup(React.createElement(PocketDroplet));
    assert.match(html, /WorkBook · B/);
    assert.doesNotMatch(html, /\+1/);
  }));

test("Q15: expected-agent acknowledgement guard and unsigned stale card fence prevent swallowing new incidents", () =>
  withIsolatedRuntime(() => {
    const q1 = makeQuestion("A");
    const q2 = makeQuestion("A", {
      interaction: {
        ...q1.interaction!,
        prompt: "保留完整前文。".repeat(20) + "尾句改成了乙？",
      },
    });
    liveStore.set({ agents: { A: [q2] } });
    // Simulates AgentsView delayed timer firing with captured q1 after liveStore already received q2
    assert.equal(acknowledgeAgentAttention(q1.key, q1), false);
    assert.equal(isRuntimeAgentAttentionDismissed(q2), false);

    // Unsigned stale card cannot match an idle or quiet-restored agent
    const idleA = makeQuestion("A", { status: "idle", interaction: undefined, statusKind: undefined });
    const unsignedCard: AttentionItem = {
      id: "legacy-a",
      agentKey: "A/job",
      category: "question",
      title: "书稿 · 校对摘要",
      subtitle: "旧问题",
      ts: 1_000,
    };
    liveStore.set({ agents: { A: [idleA] } });
    attentionStore.set({ items: [unsignedCard], peek: null, windowFocused: true });
    assert.equal(jumpToAttentionAgent("A/job", unsignedCard), false);
  }));
