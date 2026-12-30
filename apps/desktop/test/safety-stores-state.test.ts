/**
 * L2 Hermetic Safety-Net Suite: Split Trees, Herdr Doc Sync, Chat Fold/Queue,
 * AskQuestion, Composer/Slash, Attention Center, Sidebar Topology & Shortcuts.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import type { Agent, ConvEvent, Device, SlashCommandItem, SpaceInfo } from "@herdr-pocket/protocol";
import type { PaneContent, SplitNode } from "../src/shell/splitTree.ts";

// Allow running in bare worktrees without node_modules while deferring to real react when installed.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
        return { url: "herdr-test-stub:react", shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-test-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useLayoutEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

const {
  computeSplitLayout,
  directionToAxis,
  equalizeSplitWeights,
  findLeaf,
  findPaneInDirection,
  insertSplitLeaf,
  listLeaves,
  moveSplitLeaf,
  normalizeSplitNode,
  parsePersistedSplitState,
  removeSplitLeaf,
  resizeSplitPair,
  swapSplitLeaves,
  updateLeafContent,
} = await import("../src/shell/splitTree.ts");
const {
  cleanLiveTabTitle,
  extractHcTerminalId,
  extractHostHerdrDoc,
  formatHerdrTabLabel,
  freshHerdrId,
  herdrRootToSplitNode,
  isPathLikeTitle,
  makeHcAgentKey,
  splitNodeToHerdrRoot,
  syncedHerdrTabId,
} = await import("../src/shell/herdrDoc.ts");
const { buildHostSpaces, spaceColorVars } = await import("../src/shell/spaceSync.ts");
const {
  GROUP_RANK,
  homeFolder,
  lastChange,
  listGroup,
  shortAgo,
  tileLetter,
  toneIndex,
} = await import("../src/shell/agentInfo.ts");
const {
  buildPaletteAgentEntries,
  cwdTail,
  filterPaletteItems,
  paletteMatches,
  paletteQueryWords,
} = await import("../src/shell/paletteAgents.ts");
const {
  IS_MAC,
  chordIncludesPrefix,
  chordOfKeys,
  matchesCombo,
  nextModifierSteps,
  remainingSuffixChip,
} = await import("../src/shell/shortcuts.ts");
const {
  foldConvEvents,
  mergeConvEvents,
  prettyMaybeJson,
  reconcileSessionEventsBatch,
  resolveSessionTrackTransition,
  toolCategory,
  toolInputFilePath,
  toolInputSummary,
} = await import("../src/lib/chatFold.ts");
const {
  filterTerminalQueuedItems,
  interleaveOptimisticSends,
  isAgentTurnBusy,
  reconcileOutgoingSends,
  shouldAutoDrainQueue,
} = await import("../src/lib/chatQueueLogic.ts");
const {
  buildAskQuestionDeck,
  extractTerminalChoicePrompt,
  findOpenQuestionToolCallWithId,
} = await import("../src/lib/askQuestion.ts");
const {
  IME_GUARD_MS,
  MIN_TEXTAREA_PX,
  composerEnterAction,
  createImeGate,
  resizeComposerTextarea,
} = await import("../src/lib/composerKeys.ts");
const {
  clearComposerDraft,
  getComposerDraft,
  resetComposerDraftsForTest,
  setComposerDraftAttachments,
  setComposerDraftText,
  subscribeComposerDrafts,
} = await import("../src/lib/composerDrafts.ts");
const {
  builtinSlashCommands,
  canonicalHarnessId,
  extractSlashQuery,
  matchSlashCommands,
  mergeSlashCommands,
  parseLeadingSlashToken,
  slashCommandIconKind,
} = await import("../src/lib/slashCommands.ts");
const {
  classifyAttentionCategory,
  createAttentionTracker,
  reconcileAttentionSnapshot,
  sortAttentionItems,
} = await import("../src/lib/attentionCenter.ts");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeLeaf(id: string, key = `h1/hc:${id}`): SplitNode {
  return { type: "leaf", id, weight: 1, content: { kind: "agent", agentKey: key } };
}

function assertSplitTreeInvariants(root: SplitNode): void {
  // 1. Structural normalization invariants: no unary branches, no nested same-axis branches, unique leaf IDs.
  const leafIds = new Set<string>();
  const walk = (node: SplitNode, parentAxis?: "row" | "column") => {
    if (node.type === "leaf") {
      assert.equal(leafIds.has(node.id), false, `duplicate leaf id ${node.id}`);
      leafIds.add(node.id);
      assert.ok(Number.isFinite(node.weight) && node.weight > 0);
      return;
    }
    assert.ok(node.children.length >= 2, "branch must have >= 2 children");
    if (parentAxis) assert.notEqual(node.axis, parentAxis, "no nested same-axis branch");
    for (const c of node.children) walk(c, node.axis);
  };
  walk(root);

  // 2. Layout conservation law: all leaf unit rects cover exact unit area = 1.0 with zero overlap.
  const layout = computeSplitLayout(root);
  assert.equal(layout.leaves.length, leafIds.size);
  let totalArea = 0;
  for (let i = 0; i < layout.leaves.length; i += 1) {
    const a = layout.leaves[i]!.unit;
    assert.ok(a.x >= -1e-9 && a.y >= -1e-9 && a.w > 0 && a.h > 0);
    assert.ok(a.x + a.w <= 1 + 1e-6 && a.y + a.h <= 1 + 1e-6);
    totalArea += a.w * a.h;
    for (let j = i + 1; j < layout.leaves.length; j += 1) {
      const b = layout.leaves[j]!.unit;
      const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      assert.ok(overlapW <= 1e-6 || overlapH <= 1e-6, "leaves must never overlap");
    }
  }
  assert.ok(Math.abs(totalArea - 1) < 1e-5, `total area ${totalArea} !== 1`);
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "h1/hc:1",
    deviceId: "h1",
    source: "hc",
    localId: "1",
    name: "agent-1",
    title: "agent-1",
    status: "idle",
    cwd: "/workspace/project",
    where: "main",
    updatedAt: 100_000,
    ...overrides,
  };
}

function makeDevice(overrides: Partial<Device> = {}): Device {
  return { id: "h1", name: "DevBox", kind: "host", platform: "darwin", online: true, ...overrides };
}

describe("splitTree: structural & geometric conservation invariants (seeded PBT)", () => {
  test("200 seeded random mutations preserve unit-area conservation, non-overlap & normalization", () => {
    const rng = mulberry32(0x5b1177ee);
    const dirs = ["left", "right", "up", "down"] as const;
    let seq = 1;
    let root: SplitNode = makeLeaf("p0");
    assertSplitTreeInvariants(root);

    for (let step = 0; step < 200; step += 1) {
      const leaves = listLeaves(root);
      const op = rng();
      if (op < 0.42 && leaves.length < 7) {
        const target = leaves[Math.floor(rng() * leaves.length)]!;
        const dir = dirs[Math.floor(rng() * dirs.length)]!;
        const newId = `p${seq++}`;
        root = insertSplitLeaf(root, target.id, dir, {
          type: "leaf",
          id: newId,
          weight: 1,
          content: { kind: "agent", agentKey: `h1/hc:${newId}` },
        });
      } else if (op < 0.65 && leaves.length > 1) {
        const target = leaves[Math.floor(rng() * leaves.length)]!;
        root = removeSplitLeaf(root, target.id) ?? root;
      } else if (op < 0.78 && leaves.length >= 2) {
        const a = leaves[Math.floor(rng() * leaves.length)]!;
        const b = leaves[Math.floor(rng() * leaves.length)]!;
        if (a.id !== b.id) {
          root = moveSplitLeaf(root, a.id, b.id, dirs[Math.floor(rng() * dirs.length)]!);
        }
      } else if (op < 0.88 && leaves.length >= 2) {
        const a = leaves[Math.floor(rng() * leaves.length)]!;
        const b = leaves[Math.floor(rng() * leaves.length)]!;
        if (a.id !== b.id) root = swapSplitLeaves(root, a.id, b.id);
      } else if (op < 0.95 && root.type === "branch") {
        root = resizeSplitPair(root, root.id, 0, (rng() - 0.5) * 0.4);
      } else {
        root = equalizeSplitWeights(root);
      }
      assertSplitTreeInvariants(root);
    }

    // Normalization idempotence.
    assert.deepEqual(normalizeSplitNode(normalizeSplitNode(root)), normalizeSplitNode(root));
  });

  test("directional navigation, content update & corrupt persisted state sanitization", () => {
    assert.equal(directionToAxis("left"), "row");
    assert.equal(directionToAxis("down"), "column");

    const base = makeLeaf("a");
    const root = insertSplitLeaf(base, "a", "right", {
      type: "leaf",
      id: "b",
      weight: 1,
      content: { kind: "agent", agentKey: "h1/hc:b" },
    });
    const layout = computeSplitLayout(root);
    assert.equal(findPaneInDirection(layout.leaves, "a", "right"), "b");
    assert.equal(findPaneInDirection(layout.leaves, "b", "left"), "a");
    assert.equal(findPaneInDirection(layout.leaves, "a", "left"), null);

    const updated = updateLeafContent(root, "b", (c: PaneContent) =>
      c.kind === "agent" ? { ...c, agentKey: "h1/hc:b2" } : c,
    );
    assert.equal(findLeaf(updated, "b")?.content.kind === "agent" && findLeaf(updated, "b")?.content.agentKey, "h1/hc:b2");

    // Corrupt / adversarial persisted split states return undefined cleanly.
    assert.equal(parsePersistedSplitState(null), undefined);
    assert.equal(parsePersistedSplitState("bad"), undefined);
    assert.equal(parsePersistedSplitState({ root: { type: "branch", id: "s1", axis: "diag", children: [] } }), undefined);
    const parsed = parsePersistedSplitState({ root, focusedPaneId: "b", focusHistory: ["b", "missing"] });
    assert.ok(parsed);
    assert.equal(parsed.focusedPaneId, "b");
  });
});

describe("herdrDoc, spaceSync, agentInfo, paletteAgents & shortcuts", () => {
  test("herdrDoc roundtrips split trees, formats labels & parses host doc metadata", () => {
    assert.equal(extractHcTerminalId("h1", "h1/hc:term-7"), "term-7");
    assert.equal(extractHcTerminalId("h1", "h2/hc:term-7"), null);
    assert.equal(makeHcAgentKey("h1", "term-7"), "h1/hc:term-7");
    assert.equal(syncedHerdrTabId("h1", "sp1", "t1"), "ht:h1:sp1:t1");
    assert.equal(freshHerdrId("t", new Set(["t1", "t2"])), "t3");

    assert.equal(isPathLikeTitle("/Users/dev/project"), true);
    assert.equal(isPathLikeTitle("Review PR"), false);
    assert.equal(cleanLiveTabTitle("  claude  ", "Claude Code"), "Claude Code");
    assert.equal(cleanLiveTabTitle("zsh", "zsh"), "");
    assert.equal(cleanLiveTabTitle("Fix bug", "codex"), "Fix bug");
    assert.equal(
      formatHerdrTabLabel({ name: "" }, { liveTitle: "Build", programName: "codex" }),
      "Build",
    );
    assert.equal(formatHerdrTabLabel({ name: "CustomTab" }, { liveTitle: "Ignored" }, true), "CustomTab Z");

    const docRoot = {
      type: "row" as const,
      id: "s1",
      children: [
        { type: "block" as const, id: "p1", size: { weight: 2 }, content: { terminal: "t1" } },
        { type: "block" as const, id: "p2", size: { weight: 3 }, content: { terminal: "t2" } },
      ],
    };
    const split = herdrRootToSplitNode("h1", docRoot);
    assert.ok(split);
    assertSplitTreeInvariants(split);
    const back = splitNodeToHerdrRoot("h1", split);
    assert.equal(back.type, "row");

    const hostDoc = extractHostHerdrDoc(
      "h1",
      [{ id: "tab1", kind: "agent", agentKey: "h1/hc:t1", title: "Main", split: { root: split, focusedPaneId: "p1", focusHistory: ["p1"] } }],
      { spaces: [{ id: "sp1", name: "App", folder: "/repo", tabs: [] }] },
      [{ id: "sp1", name: "App", folder: "/repo" }],
      () => ({ deviceId: "h1", where: "App", cwd: "/repo" }),
    );
    assert.ok(hostDoc);
    assert.equal(hostDoc.spaces.length, 1);
    assert.equal(hostDoc.spaces[0]!.tabs.length, 1);
  });

  test("spaceSync, agentInfo, paletteAgents & shortcuts invariants", () => {
    assert.equal(spaceColorVars(""), null);
    assert.equal(spaceColorVars("not-a-color"), null);
    assert.equal(spaceColorVars("ansi2")?.fg, "#10b981");
    assert.equal(spaceColorVars("#ff55aa")?.fg, "#ff55aa");

    const devices = { h1: makeDevice({ id: "h1", online: true }) };
    const spaces: SpaceInfo[] = [
      { id: "sp-home", name: "~" },
      { id: "sp-app", name: "App", color: "ansi4" },
    ];
    const agents = [
      makeAgent({
        key: "h1/hc:1",
        where: "App",
        status: "blocked",
        interaction: { kind: "permission", source: "terminal", prompt: "Allow action?" },
        updatedAt: 500,
      }),
      makeAgent({ key: "h1/hc:2", where: "Orphan", status: "working", updatedAt: 600 }),
    ];
    const built = buildHostSpaces("h1", spaces, agents, devices);
    // Ghost `~` suppressed because named space `App` exists and `~` has no non-shell agents.
    assert.deepEqual(
      built.map((s) => s.name),
      ["App", "Orphan"],
    );
    assert.equal(built[0]!.blocked, 1);
    assert.equal(built[0]!.best, "blocked");

    // agentInfo
    assert.equal(GROUP_RANK.blocked < GROUP_RANK.working && GROUP_RANK.working < GROUP_RANK.offline, true);
    assert.equal(listGroup(agents[0]!, devices), "blocked");
    assert.equal(listGroup(agents[0]!, { h1: makeDevice({ online: false }) }), "offline");
    assert.equal(lastChange(makeAgent({ updatedAt: 100, statusSince: 250 })), 250);
    assert.equal(shortAgo(10_000, 20_000), "刚刚");
    assert.equal(shortAgo(0, 5 * 60_000), "5分钟");
    assert.equal(shortAgo(0, 3 * 3600_000), "3小时");
    assert.equal(shortAgo(0, 2 * 86_400_000), "2天");
    assert.equal(homeFolder("/Users/dev/work/app"), "~/work/app");
    assert.equal(homeFolder("C:\\Users\\dev\\work"), "~\\work");
    assert.ok(toneIndex("App") >= 0 && toneIndex("App") <= 4);
    assert.equal(tileLetter("pocket"), "P");
    assert.equal(tileLetter(""), "?");

    // paletteAgents
    assert.equal(cwdTail("/a/b/c/d", 2), "c/d");
    assert.equal(paletteMatches("alpha beta gamma", paletteQueryWords("GAM alp")), true);
    assert.equal(paletteMatches("alpha beta", paletteQueryWords("alpha delta")), false);
    const entries = buildPaletteAgentEntries(agents, devices);
    assert.equal(entries.length, 2);
    const filterable = entries.map((e) => ({
      id: e.id,
      group: e.group,
      label: e.meta.title,
      terms: e.terms,
      kind: "agent" as const,
    }));
    const filtered = filterPaletteItems(filterable, "jump", "orphan");
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.id, "agent:h1/hc:2");

    // shortcuts
    assert.equal(chordOfKeys(["Mod", "Shift", "P"]), "Mod+Shift");
    assert.equal(chordOfKeys(["Escape"]), null);
    assert.equal(chordIncludesPrefix("Mod+Alt+Shift", "Mod"), true);
    assert.equal(chordIncludesPrefix("Mod+Shift", "Mod+Alt"), false);
    assert.equal(remainingSuffixChip(["Mod", "Shift", "P"], "Mod", true), "⇧P");
    assert.equal(
      nextModifierSteps("Mod", true).some((s) => s.targetChord === "Mod+Shift"),
      true,
    );
    assert.equal(
      matchesCombo(
        { key: "k", code: "KeyK", metaKey: IS_MAC, ctrlKey: !IS_MAC, altKey: false, shiftKey: false } as KeyboardEvent,
        ["Mod", "K"],
      ),
      true,
    );
    assert.equal(
      matchesCombo(
        { key: "k", code: "KeyK", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false } as KeyboardEvent,
        ["Mod", "K"],
      ),
      false,
    );
  });
});

describe("chatFold, chatQueueLogic & askQuestion", () => {
  test("mergeConvEvents idempotence, session transition & stale-batch discard", () => {
    const e1: ConvEvent = { id: "e1", kind: "user_message", text: "hi", ts: 100, pos: 1 };
    const e2: ConvEvent = { id: "e2", kind: "assistant_message", text: "hello", ts: 200, pos: 2 };
    const mergedOnce = mergeConvEvents([e1], [e2, e1]);
    const mergedTwice = mergeConvEvents(mergedOnce, [e2, e1]);
    assert.deepEqual(mergedTwice, mergedOnce);
    assert.equal(mergedOnce.length, 2);

    // Cross-program transition resets session ownership.
    const trans = resolveSessionTrackTransition(
      { agentKey: "a1", sessionKey: "s1", program: "claude" },
      { agentKey: "a1", sessionKey: "s1", program: "claude" },
      "a1",
      null,
      "codex",
    );
    assert.equal(trans.switched, true);
    assert.equal(trans.nextOwner.sessionKey, null);

    // Stale `older` response from a different session is discarded cleanly.
    const rec = reconcileSessionEventsBatch({
      kind: "older",
      prevEvents: [e1],
      owner: { agentKey: "a1", sessionKey: "s2" },
      track: { agentKey: "a1", sessionKey: "s2" },
      requestAgentKey: "a1",
      requestSessionKey: "s1",
      responseSessionKey: "s1",
      responseEvents: [e2],
    });
    assert.equal(rec.action, "discard");

    // tool helpers & foldConvEvents across display modes.
    assert.equal(toolCategory("Read"), "read");
    assert.equal(toolCategory("Bash"), "run");
    assert.equal(toolInputFilePath({ file_path: "src/app.ts" }), "src/app.ts");
    assert.ok(toolInputSummary({ command: "pnpm test" }, "Bash").includes("pnpm test"));
    assert.equal(prettyMaybeJson('{"a":1}'), '{\n  "a": 1\n}');

    const folded = foldConvEvents(
      [
        e1,
        { id: "c1", kind: "tool_call", call_id: "call-1", name: "Read", input: { file_path: "a.ts" }, ts: 150, pos: 1.5 },
        { id: "r1", kind: "tool_result", call_id: "call-1", output: "ok", ts: 160, pos: 1.6 },
        e2,
      ],
      "standard",
    );
    assert.ok(folded.some((r) => r.kind === "user"));
    assert.ok(folded.some((r) => r.kind === "assistant"));
  });

  test("chatQueueLogic exact 12s orphan boundary, reconciliation, interleaving & 3500ms drain cooldown", () => {
    const runningRow = {
      kind: "tool" as const,
      id: "t1",
      ts: 10_000,
      step: { id: "t1", callId: "c1", name: "Bash", category: "run" as const, running: true, ts: 10_000 },
    };
    // Exact boundary around ORPHAN_RUNNING_ROW_MAX_AGE_MS = 12_000ms (`now - ts > 12_000`).
    assert.equal(isAgentTurnBusy("idle", [runningRow], { now: 22_000 }), true);
    assert.equal(isAgentTurnBusy("idle", [runningRow], { now: 22_001 }), false);
    assert.equal(isAgentTurnBusy("blocked", [runningRow], { now: 10_500 }), false);

    // reconcileOutgoingSends removes matched sends and expires old TTL sends.
    const outgoing = [
      { id: "o1", text: "deploy now", ts: 1_000, state: "sent" as const, attachedCount: 0 },
      { id: "o2", text: "still pending", ts: 5_000, state: "sending" as const, attachedCount: 0 },
    ];
    const rows = [{ kind: "user" as const, id: "u1", text: "deploy now", ts: 1_100 }];
    const rec = reconcileOutgoingSends(outgoing, rows, "working", 6_000);
    assert.deepEqual(rec.matchedIds, ["o1"]);
    assert.deepEqual(
      rec.unmatched.map((x) => x.id),
      ["o2"],
    );

    const timeline = interleaveOptimisticSends(rows, rec.unmatched);
    assert.equal(timeline.length, 2);

    // filterTerminalQueuedItems strips duplicates already represented in optimistic sends or queuedTexts.
    const filteredQueue = filterTerminalQueuedItems(["still pending", "queued dup", "another task"], rec.unmatched, [
      "queued dup",
    ]);
    assert.deepEqual(filteredQueue, ["another task"]);

    // shouldAutoDrainQueue exact 3500ms cooldown boundary.
    assert.equal(shouldAutoDrainQueue("idle", true, 10_000, false, 13_499), false);
    assert.equal(shouldAutoDrainQueue("idle", true, 10_000, false, 13_500), true);
    assert.equal(shouldAutoDrainQueue("working", true, 10_000, false, 20_000), false);
    assert.equal(shouldAutoDrainQueue("idle", false, 10_000, false, 20_000), false);
    assert.equal(shouldAutoDrainQueue("done", true, 10_000, true, 20_000), false);
  });

  test("askQuestion detects open question calls, closes on tool_result/assistant & respects dismissal", () => {
    assert.equal(
      extractTerminalChoicePrompt(["? Pick a deploy target", "❯ 1. staging", "  2. production"]),
      "Pick a deploy target",
    );

    const openCall: ConvEvent = {
      id: "ev1",
      kind: "tool_call",
      call_id: "q-1",
      name: "ask_user_question",
      input: {
        questions: [{ question: "Mode?", options: [{ label: "Fast" }, { label: "Safe" }] }],
      },
      ts: 100,
    };
    assert.equal(findOpenQuestionToolCallWithId([openCall])?.callId, "q-1");
    // Answered by matching tool_result -> closed.
    assert.equal(
      findOpenQuestionToolCallWithId([openCall, { id: "ev2", kind: "tool_result", call_id: "q-1", output: "Fast", ts: 110 }]),
      null,
    );
    // Superseded by assistant message -> closed.
    assert.equal(
      findOpenQuestionToolCallWithId([openCall, { id: "ev3", kind: "assistant_message", text: "Done", ts: 120 }]),
      null,
    );

    // buildAskQuestionDeck respects dismissedCallId and blocks zombie decks on "done" status.
    assert.ok(buildAskQuestionDeck({ events: [openCall], choiceLines: [], choices: [], agentStatus: "blocked" }));
    assert.equal(
      buildAskQuestionDeck({
        events: [openCall],
        choiceLines: [],
        choices: [],
        agentStatus: "blocked",
        dismissedCallId: "q-1",
      }),
      null,
    );
    assert.equal(buildAskQuestionDeck({ events: [openCall], choiceLines: [], choices: [], agentStatus: "done" }), null);
  });
});

describe("composerKeys, composerDrafts, slashCommands & attentionCenter", () => {
  test("composerEnterAction exact 80ms IME guard boundary & modifier truth table", () => {
    const enter = { key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };
    const gate = createImeGate();
    assert.equal(composerEnterAction(enter, gate, 1_000, false), "submit");
    assert.equal(composerEnterAction({ ...enter, shiftKey: true }, gate, 1_000, false), "pass");
    assert.equal(composerEnterAction({ ...enter, isComposing: true }, gate, 1_000, false), "pass");
    assert.equal(composerEnterAction({ ...enter, keyCode: 229 }, gate, 1_000, false), "pass");

    // Exact IME_GUARD_MS (80ms) boundary: 79 -> swallow, 80 -> submit.
    gate.compositionEndedAt = 1_000;
    assert.equal(composerEnterAction(enter, gate, 1_000 + IME_GUARD_MS - 1, false), "swallow");
    assert.equal(composerEnterAction(enter, gate, 1_000 + IME_GUARD_MS, false), "submit");

    // Steer vs submit modifiers.
    assert.equal(composerEnterAction({ ...enter, altKey: true }, createImeGate(), 2_000, false), "swallow");
    assert.equal(composerEnterAction({ ...enter, altKey: true }, createImeGate(), 2_000, true), "steer");
    assert.equal(composerEnterAction({ ...enter, metaKey: true }, createImeGate(), 2_000, true), "steer");
    assert.equal(composerEnterAction({ ...enter, metaKey: true }, createImeGate(), 2_000, false), "submit");
    assert.equal(composerEnterAction({ ...enter, repeat: true }, createImeGate(), 2_000, false), "swallow");

    // Empty textarea resets cleanly to MIN_TEXTAREA_PX.
    const fakeTextarea = {
      value: "",
      scrollLeft: 5,
      scrollTop: 10,
      style: { height: "120px", overflowY: "auto" },
    } as unknown as HTMLTextAreaElement;
    resizeComposerTextarea(fakeTextarea, false);
    assert.equal(fakeTextarea.style.height, `${MIN_TEXTAREA_PX}px`);
    assert.equal(fakeTextarea.style.overflowY, "hidden");
    assert.equal(fakeTextarea.scrollLeft, 0);
  });

  test("composerDrafts CRUD, attachments, clear & clean reset", () => {
    resetComposerDraftsForTest();
    const unsub = subscribeComposerDrafts(() => {});
    setComposerDraftText("h1/hc:1", "hello draft");
    assert.equal(getComposerDraft("h1/hc:1").text, "hello draft");
    assert.equal(getComposerDraft("h1/hc:other").text, "");

    setComposerDraftAttachments("h1/hc:1", [
      { id: "att-1", sig: "s1", name: "a.txt", mime: "text/plain", size: 5, kind: "text" },
    ]);
    assert.equal(getComposerDraft("h1/hc:1").attachments.length, 1);

    clearComposerDraft("h1/hc:1");
    assert.equal(getComposerDraft("h1/hc:1").text, "");
    assert.equal(getComposerDraft("h1/hc:1").attachments.length, 0);
    unsub();
    resetComposerDraftsForTest();
  });

  test("slashCommands canonicalization, merge, query extraction, leading token & ranking", () => {
    assert.equal(canonicalHarnessId("Claude Code"), "claude");
    assert.equal(canonicalHarnessId("codex-cli"), "codex");
    assert.ok(builtinSlashCommands("claude").length > 0);
    assert.equal(builtinSlashCommands("claude", true).length, 0);

    const builtins: SlashCommandItem[] = [
      { name: "/model", description: "Switch model", category: "model", source: "builtin" },
      { name: "/compact", description: "Compact history", category: "session", source: "builtin" },
    ];
    const merged = mergeSlashCommands(builtins, [
      { name: "/model", description: "Override desc", category: "model", source: "agent" },
      { name: "/my-skill", description: "Custom skill", category: "skill", source: "user" },
    ]);
    assert.equal(merged.length, 3);
    assert.equal(merged.find((c) => c.name === "/model")?.description, "Override desc");
    assert.equal(slashCommandIconKind(merged[2]!), "skill");

    assert.equal(extractSlashQuery("  /mod"), "mod");
    assert.equal(extractSlashQuery("/model gpt"), null);
    assert.equal(extractSlashQuery("hello"), null);

    const parsed = parseLeadingSlashToken("\\btw check logs", builtins);
    assert.ok(parsed);
    assert.equal(parsed.rawToken, "/btw");
    assert.equal(parsed.rest, "check logs");

    const ranked = matchSlashCommands(merged, "mod");
    assert.equal(ranked[0]!.name, "/model");
  });

  test("attentionCenter classifies categories, sorts by priority & tracks transitions without focused noise", () => {
    assert.equal(classifyAttentionCategory({ status: "blocked", statusKind: "permission" }), "approval");
    assert.equal(classifyAttentionCategory({ status: "blocked", statusNote: "Need confirmation" }), "question");
    assert.equal(classifyAttentionCategory({ status: "idle", errored: true }), "error");
    assert.equal(classifyAttentionCategory({ status: "done" }), "completed");
    assert.equal(classifyAttentionCategory({ status: "working" }), null);

    const sorted = sortAttentionItems([
      { id: "1", agentKey: "a1", deviceId: "h1", title: "A1", subtitle: "", category: "completed", ts: 300 },
      { id: "2", agentKey: "a2", deviceId: "h1", title: "A2", subtitle: "", category: "approval", ts: 100 },
      { id: "3", agentKey: "a3", deviceId: "h1", title: "A3", subtitle: "", category: "error", ts: 200 },
    ]);
    assert.deepEqual(
      sorted.map((i) => i.category),
      ["approval", "error", "completed"],
    );

    const tracker = createAttentionTracker();
    const workingAgent = makeAgent({ key: "h1/hc:1", status: "working", statusSince: 1_000, updatedAt: 1_000 });
    // First snapshot seeds tracker without firing alerts.
    const r1 = reconcileAttentionSnapshot(tracker, [], [workingAgent], new Set(), false, 1_000);
    assert.equal(r1.systemAlerts.length, 0);

    // Transition working -> blocked (unfocused) raises attention item + system alert.
    const blockedAgent = {
      ...workingAgent,
      status: "blocked" as const,
      statusKind: "permission" as const,
      interaction: { kind: "permission" as const, source: "terminal" as const, prompt: "Allow action?" },
      updatedAt: 5_000,
    };
    const r2 = reconcileAttentionSnapshot(tracker, r1.items, [blockedAgent], new Set(), false, 5_000);
    assert.equal(r2.items.length, 1);
    assert.equal(r2.items[0]!.category, "approval");
    assert.equal(r2.systemAlerts.length, 1);
  });
});
