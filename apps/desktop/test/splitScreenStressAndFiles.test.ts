/**
 * Brutal Split-Screen Chaos, FilesPanel Target Resolution, FileTree Concurrent Race Torture,
 * and Real Headless Chromium Multi-Pane Layout Stress Suite.
 *
 * Covers:
 *  1. 10,000-step deterministic split-tree chaos simulation across `shellStore` + `splitTree`
 *     (splitTabPane, splitActivePaneWithContent, focusTabPane, closeTabPane, unsplitTabToTabs,
 *      toggleZoomTabPane, resizeSplitPair, commitTabSplitRoot, moveTabPaneToEdge, reconcileHostHerdrDoc).
 *  2. 2,000-step `resolveFilesTarget` + `resolveGitTarget` stress test under rapid split-open
 *     optimistic agents, 4-pane focus bounce, dead-agent teardown, host offline flap & cross-space switch.
 *  3. 100-tick concurrent `FileTree` load race torture via real `createFileTreeLoadController`
 *     (same-cwd agent bounces, interleaved out-of-order responses, slow `not_found`, optimistic->confirmed
 *      promotion, bounded retries, workspace switch & unmount cancellation).
 *  4. Real Headless Chromium split-screen multi-pane (1 -> 2 -> 3 -> 4 panes + sash resize +
 *     zoom + unsplit + narrow viewport) + `FilesPanel` DOM geometry & row integrity check.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent, HerdrDoc, RpcResult, SpaceInfo } from "@herdr-pocket/protocol";
import type { PaneContent, SplitBranchNode, SplitDirection, SplitNode } from "../src/shell/splitTree.ts";

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return mem.size;
      },
      clear() {
        mem.clear();
      },
      getItem(k: string) {
        return mem.has(k) ? mem.get(k)! : null;
      },
      key(i: number) {
        return Array.from(mem.keys())[i] ?? null;
      },
      removeItem(k: string) {
        mem.delete(k);
      },
      setItem(k: string, v: string) {
        mem.set(k, String(v));
      },
    } satisfies Storage,
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  clearOptimisticAgent,
  clearOptimisticAgentsForTest,
  getOptimisticAgentsVersion,
  isOptimisticAgentKey,
  mergeOptimisticAgents,
  registerOptimisticAgent,
  subscribeOptimisticAgents,
} = await import("../src/lib/optimisticAgents.ts");
const { RelayError } = await import("../src/lib/relay.ts");
const { liveStore } = await import("../src/lib/store.ts");
const {
  closeTab,
  closeTabPane,
  commitTabSplitRoot,
  computeSplitLayout,
  equalizeSplitWeights,
  focusedLeafOfTab,
  focusTabPane,
  listLeaves,
  moveTabPaneToEdge,
  openAgentTab,
  reconcileHostHerdrDoc,
  resizeSplitPair,
  resizeTabSplit,
  shellStore,
  splitActivePaneWithContent,
  splitTabPane,
  swapSplitLeaves,
  tabLeaves,
  tabRootNode,
  toggleZoomTabPane,
  unsplitTabToTabs,
} = await import("../src/shell/shellStore.ts");
const { resolveFilesTarget, resolveGitTarget } = await import("../src/shell/ShellWork.tsx");
const { createFileTreeLoadController, FileTree } = await import("../src/views/WorkbenchView.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

type Listing = RpcResult<"files.list">;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  const localId = overrides.localId ?? overrides.key.split(":").pop() ?? "t1";
  return {
    source: "hc",
    localId,
    harness: overrides.isShell ? "zsh" : "claude-code",
    title: overrides.isShell ? "终端" : `Agent ${localId}`,
    where: "work / main",
    cwd: "/Users/demo/project-alpha",
    status: "idle",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function resetStores(): void {
  clearOptimisticAgentsForTest();
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: null,
    panelWidth: 368,
    subagentAside: null,
    settings: null,
    settingsSubTab: null,
    palette: false,
    peek: null,
    browserHubOpen: false,
    recoveryOpen: false,
  });
  liveStore.set({
    link: "online",
    devices: {},
    agents: {},
    spaces: {},
    hasSnapshot: true,
    rev: 1,
  });
}

afterEach(() => {
  resetStores();
});

function evalCssSpanPx(expr: string, containerPx: number): number {
  const s = expr.trim();
  if (s.endsWith("%")) return (parseFloat(s) / 100) * containerPx;
  if (s.endsWith("px")) return parseFloat(s);
  const m = /^calc\(\s*(-?\d+(?:\.\d+)?)%\s*([+-])\s*(-?\d+(?:\.\d+)?)px\s*\)$/.exec(s);
  if (!m) return Number.NaN;
  const pct = parseFloat(m[1]!);
  const sign = m[2] === "+" ? 1 : -1;
  const px = parseFloat(m[3]!);
  return (pct / 100) * containerPx + sign * px;
}

function collectBranches(node: SplitNode, out: SplitBranchNode[] = []): SplitBranchNode[] {
  if (node.type === "split") {
    out.push(node);
    for (const c of node.children) collectBranches(c, out);
  }
  return out;
}

function assertSplitTreeInvariants(
  root: SplitNode,
  focusedPaneId: string,
  zoomedPaneId: string | null | undefined,
  label: string,
): void {
  const seenLeafIds = new Set<string>();
  const seenSplitIds = new Set<string>();

  const walk = (node: SplitNode, parentAxis?: "row" | "column") => {
    assert.ok(Number.isFinite(node.weight) && node.weight >= 0.08 - 1e-6 && node.weight <= 20 + 1e-6, `${label}: invalid weight ${node.weight}`);
    if (node.type === "leaf") {
      assert.ok(typeof node.id === "string" && node.id.length > 0, `${label}: empty leaf id`);
      assert.equal(seenLeafIds.has(node.id), false, `${label}: duplicate leaf id ${node.id}`);
      seenLeafIds.add(node.id);
      return;
    }
    assert.ok(typeof node.id === "string" && node.id.length > 0, `${label}: empty split id`);
    assert.equal(seenSplitIds.has(node.id), false, `${label}: duplicate split id ${node.id}`);
    seenSplitIds.add(node.id);
    assert.ok(node.children.length >= 2, `${label}: degenerate split ${node.id} with ${node.children.length} children`);
    if (parentAxis) {
      assert.notEqual(node.axis, parentAxis, `${label}: unflattened same-axis nested split ${node.id}`);
    }
    for (const child of node.children) walk(child, node.axis);
  };
  walk(root);

  assert.ok(seenLeafIds.has(focusedPaneId), `${label}: focusedPaneId ${focusedPaneId} missing from leaves`);
  if (zoomedPaneId) {
    assert.ok(seenLeafIds.has(zoomedPaneId), `${label}: zoomedPaneId ${zoomedPaneId} missing from leaves`);
  }

  const layout = computeSplitLayout(root, zoomedPaneId ?? null);
  assert.equal(layout.leaves.length, seenLeafIds.size, `${label}: layout leaf count mismatch`);

  if (zoomedPaneId) {
    assert.equal(layout.sashes.length, 0, `${label}: zoomed tab must have 0 sashes`);
    const visible = layout.leaves.filter((x) => x.visible);
    assert.equal(visible.length, 1, `${label}: zoomed tab must have 1 visible leaf`);
    assert.equal(visible[0]!.leaf.id, zoomedPaneId);
    assert.deepEqual(visible[0]!.unit, { x: 0, y: 0, w: 1, h: 1 });
    return;
  }

  let totalArea = 0;
  const stageW = 1440;
  const stageH = 900;
  for (const item of layout.leaves) {
    assert.equal(item.visible, true, `${label}: unzoomed leaf must be visible`);
    const { x, y, w, h } = item.unit;
    assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h), `${label}: NaN/Inf unit rect`);
    assert.ok(x >= -1e-5 && y >= -1e-5 && w > 0 && h > 0 && x + w <= 1 + 1e-4 && y + h <= 1 + 1e-4, `${label}: out-of-bounds unit rect ${JSON.stringify(item.unit)}`);
    totalArea += w * h;

    const pxL = evalCssSpanPx(item.css.left, stageW);
    const pxT = evalCssSpanPx(item.css.top, stageH);
    const pxW = evalCssSpanPx(item.css.width, stageW);
    const pxH = evalCssSpanPx(item.css.height, stageH);
    assert.ok(Number.isFinite(pxL) && Number.isFinite(pxT) && Number.isFinite(pxW) && Number.isFinite(pxH), `${label}: NaN css ${JSON.stringify(item.css)}`);
    assert.ok(pxL >= -1 && pxT >= -1, `${label}: negative origin ${pxL},${pxT}`);
    assert.ok(pxW > 1 && pxH > 1, `${label}: collapsed <=1px pane ${pxW}x${pxH}`);
  }
  assert.ok(Math.abs(totalArea - 1) < 1e-3, `${label}: unit area sum drift ${totalArea}`);

  for (let i = 0; i < layout.leaves.length; i += 1) {
    const a = layout.leaves[i]!.unit;
    for (let j = i + 1; j < layout.leaves.length; j += 1) {
      const b = layout.leaves[j]!.unit;
      const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
      const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
      assert.ok(ox * oy < 1e-6, `${label}: overlapping leaves ${layout.leaves[i]!.leaf.id} & ${layout.leaves[j]!.leaf.id}`);
    }
  }

  for (const sash of layout.sashes) {
    assert.ok(Number.isFinite(sash.branchSpanScale) && sash.branchSpanScale > 0 && sash.branchSpanScale <= 1 + 1e-5, `${label}: invalid sash scale ${sash.branchSpanScale}`);
    assert.ok(!sash.css.left.includes("NaN") && !sash.css.top.includes("NaN") && !sash.css.width.includes("NaN") && !sash.css.height.includes("NaN"), `${label}: NaN sash css`);
  }
}

// ---------------------------------------------------------------------------
// 1. 10,000-step deterministic split-tree chaos simulation
// ---------------------------------------------------------------------------

describe("1. 10,000-step deterministic split-tree chaos simulation", () => {
  test("survives 10,000 mixed split/focus/close/unsplit/zoom/resize/commit/move/herdrDoc mutations with 0 invariant violations", () => {
    resetStores();
    const rng = mulberry32(0x5a17c0de);
    const dirs: SplitDirection[] = ["left", "right", "up", "down"];

    const hostA = "host-alpha";
    const agents: Agent[] = Array.from({ length: 12 }, (_, idx) =>
      makeAgent({
        key: `${hostA}/hc:t${idx + 1}`,
        deviceId: hostA,
        localId: `t${idx + 1}`,
        where: idx < 6 ? "alpha / main" : "beta / worker",
        cwd: idx < 6 ? "/Users/demo/project-alpha" : "/Users/demo/project-beta",
        isShell: idx % 3 === 0,
      }),
    );
    liveStore.set({
      link: "online",
      devices: { [hostA]: { id: hostA, name: "workstation", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 2 } },
      agents: { [hostA]: agents },
      spaces: {
        [hostA]: [
          { id: "sp-alpha", name: "alpha", folder: "/Users/demo/project-alpha", tabs: 1, terminals: 6, active: true },
          { id: "sp-beta", name: "beta", folder: "/Users/demo/project-beta", tabs: 1, terminals: 6, active: false },
        ],
      },
      hasSnapshot: true,
      rev: 1,
    });

    openAgentTab(agents[0]!.key);

    const pickContent = (step: number): PaneContent => {
      const r = rng();
      if (r < 0.45) {
        const a = agents[Math.floor(rng() * agents.length)]!;
        return { kind: "agent", agentKey: a.key, mode: rng() < 0.5 ? "term" : "chat" };
      }
      if (r < 0.7) {
        const a = agents[Math.floor(rng() * agents.length)]!;
        return { kind: "file", agentKey: a.key, path: `src/mod-${step % 20}.ts`, title: `mod-${step % 20}.ts` };
      }
      if (r < 0.85) {
        return { kind: "web", webId: `w-${step}`, url: "https://pocket.example.com", title: `Web ${step}` };
      }
      return {
        kind: "diff",
        deviceId: hostA,
        agentKey: agents[0]!.key,
        cwd: "/Users/demo/project-alpha",
        path: `src/diff-${step % 10}.ts`,
        staged: step % 2 === 0,
        title: `diff-${step % 10}.ts`,
      };
    };

    const opCounts: Record<string, number> = {
      splitTabPane: 0,
      splitActivePaneWithContent: 0,
      focusTabPane: 0,
      closeTabPane: 0,
      unsplitTabToTabs: 0,
      toggleZoomTabPane: 0,
      resizeSplitPair: 0,
      commitTabSplitRoot: 0,
      moveTabPaneToEdge: 0,
      reconcileHostHerdrDoc: 0,
    };

    const t0 = performance.now();
    const STEPS = 10_000;
    let maxLeavesObserved = 1;
    let verifiedTwoChildRatioBounds = 0;

    for (let step = 0; step < STEPS; step += 1) {
      let st = shellStore.get();
      if (st.tabs.length === 0) {
        openAgentTab(agents[step % agents.length]!.key);
        st = shellStore.get();
      }
      // Keep tab list bounded so unsplit bursts don't bloat tab count while still exercising multi-tab transitions.
      while (st.tabs.length > 10) {
        const victim = st.tabs.find((t) => t.id !== st.active) ?? st.tabs[0]!;
        closeTab(victim.id);
        st = shellStore.get();
      }

      const tab = st.tabs[Math.floor(rng() * st.tabs.length)]!;
      const root = tabRootNode(tab);
      const leaves = listLeaves(root);
      const dir = dirs[Math.floor(rng() * dirs.length)]!;
      const roll = rng();

      if (roll < 0.22 && leaves.length < 10) {
        const target = leaves[Math.floor(rng() * leaves.length)]!;
        splitTabPane(tab.id, target.id, dir, pickContent(step), { dedupeOtherTabs: rng() < 0.35 });
        opCounts.splitTabPane! += 1;
      } else if (roll < 0.34 && leaves.length < 10) {
        splitActivePaneWithContent(dir, pickContent(step));
        opCounts.splitActivePaneWithContent! += 1;
      } else if (roll < 0.46) {
        const target = leaves[Math.floor(rng() * leaves.length)]!;
        focusTabPane(tab.id, target.id);
        opCounts.focusTabPane! += 1;
      } else if (roll < 0.62) {
        const target = leaves[Math.floor(rng() * leaves.length)]!;
        closeTabPane(tab.id, target.id);
        opCounts.closeTabPane! += 1;
      } else if (roll < 0.68 && leaves.length >= 2) {
        unsplitTabToTabs(tab.id);
        opCounts.unsplitTabToTabs! += 1;
      } else if (roll < 0.76 && leaves.length >= 2) {
        const target = leaves[Math.floor(rng() * leaves.length)]!;
        toggleZoomTabPane(tab.id, rng() < 0.7 ? target.id : undefined);
        opCounts.toggleZoomTabPane! += 1;
      } else if (roll < 0.86 && leaves.length >= 2) {
        const branches = collectBranches(root);
        if (branches.length > 0) {
          const b = branches[Math.floor(rng() * branches.length)]!;
          const idx = Math.floor(rng() * (b.children.length - 1));
          // Inject both valid drags and hostile NaN/Infinity/huge deltas.
          const delta =
            step % 19 === 0
              ? Number.NaN
              : step % 23 === 0
                ? Number.POSITIVE_INFINITY
                : step % 29 === 0
                  ? -99
                  : step % 31 === 0
                    ? 99
                    : (rng() - 0.5) * 1.4;
          const next = resizeSplitPair(root, b.id, idx, delta);
          // Assert strict [0.1, 0.9] ratio bounds on any 2-child branch resized by resizeSplitPair.
          const resizedBranch = collectBranches(next).find((x) => x.id === b.id);
          if (resizedBranch && resizedBranch.children.length === 2) {
            const w0 = resizedBranch.children[0]!.weight;
            const w1 = resizedBranch.children[1]!.weight;
            const ratio0 = w0 / (w0 + w1);
            const ratio1 = w1 / (w0 + w1);
            assert.ok(ratio0 >= 0.1 - 1e-6 && ratio0 <= 0.9 + 1e-6, `step ${step}: 2-child ratio0 out of [0.1,0.9]: ${ratio0}`);
            assert.ok(ratio1 >= 0.1 - 1e-6 && ratio1 <= 0.9 + 1e-6, `step ${step}: 2-child ratio1 out of [0.1,0.9]: ${ratio1}`);
            verifiedTwoChildRatioBounds += 1;
          }
          resizeTabSplit(tab.id, b.id, idx, delta);
          opCounts.resizeSplitPair! += 1;
        }
      } else if (roll < 0.92 && leaves.length >= 2) {
        // Test commitTabSplitRoot with swaps, equalizes, and hostile degenerate wrapper / duplicate IDs.
        const a = leaves[Math.floor(rng() * leaves.length)]!;
        const b = leaves[Math.floor(rng() * leaves.length)]!;
        let mutated: SplitNode = rng() < 0.5 ? swapSplitLeaves(root, a.id, b.id) : equalizeSplitWeights(root);
        if (step % 17 === 0) {
          mutated = { type: "split", id: "dup-wrap", axis: "row", weight: 1, children: [mutated] };
        }
        commitTabSplitRoot(tab.id, mutated);
        opCounts.commitTabSplitRoot! += 1;
      } else if (roll < 0.97 && leaves.length >= 2) {
        const a = leaves[Math.floor(rng() * leaves.length)]!;
        const b = leaves[Math.floor(rng() * leaves.length)]!;
        moveTabPaneToEdge(tab.id, a.id, b.id, dir);
        opCounts.moveTabPaneToEdge! += 1;
      } else {
        // Sync a multi-pane HerdrDoc with random split topology (including duplicate block IDs to verify healing).
        const t1 = `t${(step % 6) + 1}`;
        const t2 = `t${((step + 1) % 6) + 1}`;
        const t3 = `t${((step + 2) % 6) + 1}`;
        const doc: HerdrDoc = {
          activeSpaceId: "sp-alpha",
          activeTabId: "tb-sync",
          spaces: [
            {
              id: "sp-alpha",
              name: "alpha",
              folder: "/Users/demo/project-alpha",
              activeTabId: "tb-sync",
              tabs: [
                {
                  id: "tb-sync",
                  name: "main",
                  root:
                    step % 2 === 0
                      ? {
                          id: "r1",
                          type: "row",
                          children: [
                            { id: "blk-1", type: "block", size: { weight: 1 }, content: { terminal: t1 } },
                            {
                              id: "c1",
                              type: "column",
                              size: { weight: 1 },
                              children: [
                                { id: "blk-2", type: "block", size: { weight: 1 }, content: { terminal: t2 } },
                                { id: "blk-2", type: "block", size: { weight: 1 }, content: { terminal: t3 } },
                              ],
                            },
                          ],
                        }
                      : {
                          id: "r1",
                          type: "row",
                          children: [
                            { id: "blk-1", type: "block", size: { weight: 1 }, content: { terminal: t1 } },
                            { id: "blk-2", type: "block", size: { weight: 1 }, content: { terminal: t2 } },
                          ],
                        },
                },
              ],
            },
          ],
        };
        reconcileHostHerdrDoc(hostA, doc);
        opCounts.reconcileHostHerdrDoc! += 1;
      }

      // Verify ALL invariants across EVERY tab in shellStore after EVERY step.
      const after = shellStore.get();
      if (after.active !== null) {
        assert.ok(after.tabs.some((t) => t.id === after.active), `step ${step}: active tab ${after.active} missing`);
      }
      for (const curTab of after.tabs) {
        const curRoot = tabRootNode(curTab);
        const curLeaves = listLeaves(curRoot);
        if (curLeaves.length > maxLeavesObserved) maxLeavesObserved = curLeaves.length;
        const focused = focusedLeafOfTab(curTab);
        if (curTab.split) {
          assert.ok(curLeaves.length >= 2, `step ${step}: tab ${curTab.id} has split field with <2 leaves`);
          assert.equal(focused.id, curTab.split.focusedPaneId, `step ${step}: focusedLeaf mismatch`);
        }
        assertSplitTreeInvariants(curRoot, focused.id, curTab.split?.zoomedPaneId, `step=${step} tab=${curTab.id}`);
      }
    }

    const elapsedMs = performance.now() - t0;
    const stepsPerSec = Math.round((STEPS / elapsedMs) * 1000);
    assert.ok(verifiedTwoChildRatioBounds > 200, `expected >200 2-child ratio checks, got ${verifiedTwoChildRatioBounds}`);
    for (const [op, count] of Object.entries(opCounts)) {
      assert.ok(count > 100, `chaos op ${op} under-exercised (${count})`);
    }
    assert.ok(elapsedMs < 15_000, `10,000-step chaos sim too slow: ${elapsedMs.toFixed(1)}ms`);
    console.log(
      `[split-chaos] 10,000 steps passed in ${elapsedMs.toFixed(1)}ms (${stepsPerSec} steps/s), maxLeaves=${maxLeavesObserved}, 2-child ratio checks=${verifiedTwoChildRatioBounds}, ops=${JSON.stringify(opCounts)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. 2,000-step resolveFilesTarget & resolveGitTarget stress test
// ---------------------------------------------------------------------------

describe("2. 2,000-step resolveFilesTarget & resolveGitTarget stress test", () => {
  test("never selects an unconfirmed optimistic agent while a confirmed same-cwd/space sibling exists, and never flickers undefined", () => {
    resetStores();
    const rng = mulberry32(0x2026f11e);
    const hostA = "host-local";
    const hostB = "host-remote";

    const confirmedAlpha1 = makeAgent({
      key: `${hostA}/hc:t1`,
      deviceId: hostA,
      where: "alpha / main",
      cwd: "/Users/demo/alpha",
      isShell: false,
    });
    const confirmedAlpha2 = makeAgent({
      key: `${hostA}/hc:t2`,
      deviceId: hostA,
      where: "alpha / shell",
      cwd: "/Users/demo/alpha/",
      isShell: true,
    });
    const confirmedBeta = makeAgent({
      key: `${hostA}/hc:t3`,
      deviceId: hostA,
      where: "beta / main",
      cwd: "/Users/demo/beta",
      isShell: false,
    });
    const confirmedRemote = makeAgent({
      key: `${hostB}/hc:r1`,
      deviceId: hostB,
      where: "gamma / main",
      cwd: "/home/demo/gamma",
      isShell: false,
    });

    const spacesMap: Record<string, SpaceInfo[]> = {
      [hostA]: [
        { id: "sp-a", name: "alpha", folder: "/Users/demo/alpha", tabs: 1, terminals: 2, active: true },
        { id: "sp-b", name: "beta", folder: "/Users/demo/beta", tabs: 1, terminals: 1, active: false },
      ],
      [hostB]: [
        { id: "sp-g", name: "gamma", folder: "/home/demo/gamma", tabs: 1, terminals: 1, active: true },
      ],
    };

    let versionBumps = 0;
    const unsub = subscribeOptimisticAgents(() => {
      versionBumps += 1;
    });

    const STEPS = 2_000;
    let lastAgentKey: string | null = confirmedAlpha1.key;
    let optimisticSplitsTested = 0;
    let webDiffBounces = 0;
    let deadAgentRecoveries = 0;
    let crossSpaceSwitches = 0;

    try {
      for (let step = 0; step < STEPS; step += 1) {
        clearOptimisticAgentsForTest();
        const optKey = `${hostA}/hc:opt-${step}`;
        const optHasCwd = step % 5 !== 0;
        const optAgent = makeAgent({
          key: optKey,
          deviceId: hostA,
          localId: `opt-${step}`,
          where: "alpha / split",
          cwd: optHasCwd ? "/Users/demo/alpha" : undefined,
          isShell: true,
        });
        registerOptimisticAgent(optAgent, 8_000, 1_000_000);
        assert.equal(isOptimisticAgentKey(optKey, 1_000_000), true);

        const hostBOnline = step % 7 !== 0;
        const devices = {
          [hostA]: { online: true },
          [hostB]: { online: hostBOnline },
        };

        // Prepend optimistic agent at index 0 (exact real DesktopShell.tsx behavior!).
        const liveAgents: Agent[] = [optAgent, confirmedAlpha1, confirmedAlpha2, confirmedBeta, confirmedRemote];
        const scenario = step % 6;

        let selectedSpace: string | null = `${hostA}\u0000alpha`;
        let tabAgentKey: string | null = optKey;
        let siblingKeys: string[] = [confirmedAlpha1.key];
        let focusedContent: PaneContent | null = { kind: "agent", agentKey: optKey, mode: "term" };

        if (scenario === 0) {
          // Exact live telemetry bug: user opens a new split terminal -> optimistic agent focused immediately.
          selectedSpace = `${hostA}\u0000alpha`;
          tabAgentKey = optKey;
          siblingKeys = [confirmedAlpha1.key, confirmedAlpha2.key];
          optimisticSplitsTested += 1;
        } else if (scenario === 1) {
          // Focus bounces across 4 split panes: web / diff (no agentKey) / file / optimistic agent.
          selectedSpace = rng() < 0.5 ? `${hostA}\u0000alpha` : null;
          const paneKind = step % 4;
          if (paneKind === 0) {
            tabAgentKey = null;
            focusedContent = { kind: "web", webId: "w1", url: "https://pocket.example.com", title: "Web" };
          } else if (paneKind === 1) {
            tabAgentKey = null;
            focusedContent = { kind: "diff", deviceId: hostA, cwd: "/Users/demo/alpha", path: "a.ts", staged: false, title: "a.ts" };
          } else if (paneKind === 2) {
            tabAgentKey = optKey;
            focusedContent = { kind: "file", agentKey: optKey, path: "a.ts", title: "a.ts" };
          } else {
            tabAgentKey = confirmedAlpha2.key;
            focusedContent = { kind: "agent", agentKey: confirmedAlpha2.key, mode: "term" };
          }
          siblingKeys = [confirmedAlpha1.key, optKey];
          webDiffBounces += 1;
        } else if (scenario === 2) {
          // Dead agent teardown: focused leaf points to a deleted key not in liveAgents!
          selectedSpace = rng() < 0.5 ? `${hostA}\u0000alpha` : null;
          tabAgentKey = `${hostA}/hc:dead-${step}`;
          siblingKeys = [confirmedAlpha2.key];
          deadAgentRecoveries += 1;
        } else if (scenario === 3) {
          // Cross-space switch: selectedSpace is beta, while active tabAgentKey still briefly points to alpha or optKey!
          selectedSpace = `${hostA}\u0000beta`;
          tabAgentKey = rng() < 0.5 ? optKey : confirmedAlpha1.key;
          siblingKeys = [];
          crossSpaceSwitches += 1;
        } else if (scenario === 4) {
          // All Spaces mode (selectedSpace = null) with optimistic agent focused on same cwd.
          selectedSpace = null;
          tabAgentKey = optKey;
          siblingKeys = [confirmedAlpha1.key];
          optimisticSplitsTested += 1;
        } else {
          // Remote host offline while focused on remote agent (selectedSpace = null): fallback to online confirmed agent!
          selectedSpace = null;
          tabAgentKey = confirmedRemote.key;
          siblingKeys = [confirmedAlpha1.key];
        }

        const filesRes = resolveFilesTarget({
          allAgents: liveAgents,
          devices,
          selectedSpace,
          tabAgentKey,
          tabSiblingAgentKeys: siblingKeys,
          lastAgentKey,
          isOptimistic: (k) => isOptimisticAgentKey(k, 1_000_000),
        });

        assert.ok(filesRes.agent, `step ${step} (scenario=${scenario}): bogus undefined agent flicker`);
        assert.equal(
          isOptimisticAgentKey(filesRes.agent.key, 1_000_000),
          false,
          `step ${step} (scenario=${scenario}): selected unconfirmed optimistic agent ${filesRes.agent.key} despite confirmed sibling!`,
        );

        if (scenario === 0 || scenario === 4) {
          assert.equal(filesRes.agent.deviceId, hostA);
          assert.equal(filesRes.agent.cwd?.replace(/\/+$/, ""), "/Users/demo/alpha");
        }
        if (scenario === 3) {
          assert.equal(filesRes.agent.key, confirmedBeta.key, `step ${step}: cross-space switch leaked into ${filesRes.agent.key}`);
        }
        if (scenario === 5 && !hostBOnline) {
          assert.equal(filesRes.agent.deviceId, hostA, `step ${step}: offline remote focus should fall back to online confirmed sibling`);
        }

        const gitRes = resolveGitTarget({
          filesTarget: filesRes,
          focusedContent,
          selectedSpace,
          spacesMap,
          devices,
          isOptimistic: (k) => isOptimisticAgentKey(k, 1_000_000),
        });
        assert.ok(gitRes.cwd, `step ${step}: gitTarget lost cwd`);
        if (gitRes.agent) {
          assert.equal(isOptimisticAgentKey(gitRes.agent.key, 1_000_000), false, `step ${step}: gitTarget bound optimistic agent`);
        }

        lastAgentKey = filesRes.agent.key;

        // Verify promotion via mergeOptimisticAgents immediately clears optimistic status.
        if (step % 50 === 0) {
          const vBefore = getOptimisticAgentsVersion();
          mergeOptimisticAgents(hostA, [optAgent, confirmedAlpha1], 1_000_010);
          assert.equal(isOptimisticAgentKey(optKey, 1_000_010), false);
          assert.ok(getOptimisticAgentsVersion() > vBefore);
        }
      }

      // Sole-optimistic brand-new space: no confirmed sibling exists -> returns optimistic agent for Files (so FileTree shows loading+retry),
      // while GitTarget keeps cwd and leaves agent undefined until confirmed!
      clearOptimisticAgentsForTest();
      const soleOpt = makeAgent({
        key: `${hostA}/hc:sole-opt`,
        deviceId: hostA,
        where: "brandnew / main",
        cwd: "/Users/demo/brandnew",
        isShell: true,
      });
      registerOptimisticAgent(soleOpt, 8_000, 2_000_000);
      const soleFiles = resolveFilesTarget({
        allAgents: [soleOpt],
        devices: { [hostA]: { online: true } },
        selectedSpace: `${hostA}\u0000brandnew`,
        tabAgentKey: soleOpt.key,
        isOptimistic: (k) => isOptimisticAgentKey(k, 2_000_000),
      });
      assert.equal(soleFiles.agent?.key, soleOpt.key);
      const soleGit = resolveGitTarget({
        filesTarget: soleFiles,
        focusedContent: { kind: "agent", agentKey: soleOpt.key, mode: "term" },
        selectedSpace: `${hostA}\u0000brandnew`,
        spacesMap: {},
        devices: { [hostA]: { online: true } },
        isOptimistic: (k) => isOptimisticAgentKey(k, 2_000_000),
      });
      assert.equal(soleGit.cwd, "/Users/demo/brandnew");
      assert.equal(soleGit.agent, undefined);

      // TTL expiry check on isOptimisticAgentKey
      assert.equal(isOptimisticAgentKey(soleOpt.key, 2_009_000), false);
      clearOptimisticAgent(soleOpt.key);
      assert.ok(versionBumps >= STEPS);
      console.log(
        `[files-target-stress] 2,000 steps passed: optimisticSplits=${optimisticSplitsTested}, webDiffBounces=${webDiffBounces}, deadRecoveries=${deadAgentRecoveries}, crossSpace=${crossSpaceSwitches}`,
      );
    } finally {
      unsub();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. 100-tick concurrent FileTree load race torture
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeListing(root: string, relPath: string, version: number): Listing {
  if (relPath === "") {
    return {
      root,
      path: "",
      entries: [
        { name: "src", path: "src", kind: "dir", private: false },
        { name: `README-v${version}.md`, path: `README-v${version}.md`, kind: "file", size: 42, private: false },
      ],
      truncated: false,
    };
  }
  if (relPath === "src") {
    return {
      root,
      path: "src",
      entries: [
        { name: "shell", path: "src/shell", kind: "dir", private: false },
        { name: `index-v${version}.ts`, path: `src/index-v${version}.ts`, kind: "file", size: 128, private: false },
      ],
      truncated: false,
    };
  }
  return {
    root,
    path: relPath,
    entries: [{ name: `pane-v${version}.tsx`, path: `${relPath}/pane-v${version}.tsx`, kind: "file", size: 256, private: false }],
    truncated: false,
  };
}

describe("3. 100-tick concurrent FileTree load race torture", () => {
  test("zero red error flashes over healthy lists, zero folder-collapse wipes, zero stale overwrites, and bounded retries", async () => {
    resetStores();
    const hostA = "host-local";
    const confirmedA = makeAgent({ key: `${hostA}/hc:a1`, deviceId: hostA, cwd: "/Users/demo/proj" });
    const confirmedB = makeAgent({ key: `${hostA}/hc:a2`, deviceId: hostA, cwd: "/Users/demo/proj/" });
    const optAgent = makeAgent({ key: `${hostA}/hc:opt1`, deviceId: hostA, cwd: "/Users/demo/proj", isShell: true });
    const otherWsAgent = makeAgent({ key: `${hostA}/hc:b1`, deviceId: hostA, cwd: "/Users/demo/other-proj" });

    let fakeNow = 10_000;
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();
    const scheduleTimer = (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: fakeNow + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const cancelTimer = (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    };
    const advanceTimers = async (deltaMs: number) => {
      fakeNow += deltaMs;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.fireAt <= fakeNow)
          .sort((a, b) => a[1].fireAt - b[1].fireAt)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].fn();
        await Promise.resolve();
        await Promise.resolve();
      }
    };

    const optimisticSet = new Set<string>([optAgent.key]);
    const inFlight: Array<{
      id: number;
      agentKey: string;
      path: string;
      deferred: Deferred<Listing>;
    }> = [];
    let rpcSeq = 0;
    const warnings: string[] = [];
    const observedErrorsOnHealthyRoot: string[] = [];
    let rootEverLoaded = false;

    const ctrl = createFileTreeLoadController(confirmedA, false, false, {
      callFilesList: (_deviceId, params) => {
        const id = ++rpcSeq;
        const deferred = makeDeferred<Listing>();
        inFlight.push({ id, agentKey: params.agent, path: params.path, deferred });
        return deferred.promise;
      },
      isOptimistic: (k) => optimisticSet.has(k),
      onStateChange: (snap) => {
        const rootSlot = snap.lists[""];
        if (rootSlot && rootSlot !== "loading" && !("error" in rootSlot)) {
          rootEverLoaded = true;
        }
        if (rootEverLoaded && rootSlot && rootSlot !== "loading" && "error" in rootSlot) {
          observedErrorsOnHealthyRoot.push(rootSlot.error);
        }
      },
      onWarn: (m) => warnings.push(m),
      scheduleTimer,
      cancelTimer,
      now: () => fakeNow,
    });

    ctrl.activate();
    ctrl.syncTarget(confirmedA, false, false);
    assert.equal(inFlight.length, 1);

    // Resolve initial root listing (v1), then expand `src` and `src/shell`.
    inFlight.shift()!.deferred.resolve(makeListing("/Users/demo/proj", "", 1));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(rootEverLoaded, true);

    ctrl.toggleDir("src");
    assert.equal(inFlight.length, 1);
    inFlight.shift()!.deferred.resolve(makeListing("/Users/demo/proj", "src", 1));
    await Promise.resolve();

    ctrl.toggleDir("src/shell");
    assert.equal(inFlight.length, 1);
    inFlight.shift()!.deferred.resolve(makeListing("/Users/demo/proj", "src/shell", 1));
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual([...ctrl.getState().open].sort(), ["", "src", "src/shell"]);
    const rpcsBeforeSameCwdBounce = rpcSeq;

    // Part A: 100 ticks of rapid split focus switches + interleaved out-of-order responses + slow failing not_found!
    let highestCommittedRootVer = 1;
    const rng = mulberry32(0x10071c45);

    for (let tick = 1; tick <= 100; tick += 1) {
      fakeNow += 15;
      const target = tick % 3 === 0 ? optAgent : tick % 2 === 0 ? confirmedB : confirmedA;
      ctrl.syncTarget(target, false, false);

      // Same-cwd agent switch MUST NEVER collapse expanded folders or wipe lists!
      assert.deepEqual([...ctrl.getState().open].sort(), ["", "src", "src/shell"], `tick ${tick}: expanded folders collapsed!`);
      const curRoot = ctrl.getState().lists[""];
      assert.ok(curRoot && curRoot !== "loading" && !("error" in curRoot), `tick ${tick}: healthy root wiped/errored!`);

      // On every 10th tick, fire two overlapping refreshes (slow failing/stale req + newer succeeding req)
      // and resolve them OUT OF ORDER!
      if (tick % 10 === 0) {
        const staleVer = tick * 10;
        const freshVer = tick * 10 + 1;
        // Request 1 (older, on optimistic agent -> will fail slow with not_found or resolve stale)
        ctrl.syncTarget(optAgent, false, false);
        const pSlow = ctrl.load("", { silent: true });
        const slowReq = inFlight.pop()!;
        // Request 2 (newer, on confirmed agent -> succeeds first)
        ctrl.syncTarget(confirmedA, false, false);
        const pFast = ctrl.load("", { silent: true });
        const fastReq = inFlight.pop()!;

        fastReq.deferred.resolve(makeListing("/Users/demo/proj", "", freshVer));
        await pFast;
        highestCommittedRootVer = freshVer;

        // Now settle the older request AFTER the newer one already committed!
        if (rng() < 0.5) {
          slowReq.deferred.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
        } else {
          slowReq.deferred.resolve(makeListing("/Users/demo/proj", "", staleVer));
        }
        await pSlow;

        const afterRoot = ctrl.getState().lists[""];
        assert.ok(afterRoot && afterRoot !== "loading" && !("error" in afterRoot), `tick ${tick}: out-of-order req corrupted root`);
        assert.equal(
          afterRoot.entries[1]!.name,
          `README-v${highestCommittedRootVer}.md`,
          `tick ${tick}: stale response overwrote newer version!`,
        );
      }

      // On every 25th tick, simulate an in-flight `not_found` arriving directly on an already-loaded root
      // when NO newer request superseded it (optimistic/split race against healthy listing).
      if (tick % 25 === 0) {
        ctrl.syncTarget(optAgent, false, false);
        const pRace = ctrl.load("", { silent: true });
        const raceReq = inFlight.pop()!;
        raceReq.deferred.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
        await pRace;
        const afterRace = ctrl.getState().lists[""];
        assert.ok(afterRace && afterRace !== "loading" && !("error" in afterRace), `tick ${tick}: optimistic not_found replaced healthy root with error!`);
      }
    }

    assert.deepEqual(observedErrorsOnHealthyRoot, [], "must have 0 red error flashes over healthy root");
    // Only the 10*2=20 overlapping refresh calls + 4 direct race calls = 24 RPCs; the other 86 pure agent-switch ticks fired 0 RPCs!
    assert.equal(rpcSeq - rpcsBeforeSameCwdBounce, 24, `expected exactly 24 explicit torture RPCs (0 from agent switches), got ${rpcSeq - rpcsBeforeSameCwdBounce}`);

    // Part B: Brand-new workspace with sole optimistic agent -> not_found -> stays "loading" -> instant recovery on promotion!
    const soleOpt = makeAgent({ key: `${hostA}/hc:brand-new-opt`, deviceId: hostA, cwd: "/Users/demo/fresh-ws", isShell: true });
    optimisticSet.add(soleOpt.key);
    rootEverLoaded = false;
    ctrl.syncTarget(soleOpt, false, false);
    assert.equal(ctrl.getState().lists[""], "loading");
    assert.equal(inFlight.length, 1);

    // Attempt 0 fails with not_found -> MUST stay "loading" and schedule 250ms retry (NO red error!).
    inFlight.shift()!.deferred.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.getState().lists[""], "loading", "optimistic root not_found must keep showing loading, not error");
    assert.equal(ctrl.getPendingRetryCount(), 1);

    // Promote soleOpt -> confirmed BEFORE 250ms elapses -> must cancel retry timer and recover immediately!
    optimisticSet.delete(soleOpt.key);
    ctrl.syncTarget(soleOpt, false, false);
    assert.equal(ctrl.getPendingRetryCount(), 0, "pending retry timer should be cancelled on instant promotion");
    assert.equal(inFlight.length, 1);
    inFlight.shift()!.deferred.resolve(makeListing("/Users/demo/fresh-ws", "", 99));
    await Promise.resolve();
    await Promise.resolve();
    const promotedRoot = ctrl.getState().lists[""];
    assert.ok(promotedRoot && promotedRoot !== "loading" && !("error" in promotedRoot));
    assert.equal(promotedRoot.entries[1]!.name, "README-v99.md");

    // Part C: Permanently dead optimistic agent -> retries strictly bounded (250ms, 600ms, max 2 retries = 3 total attempts) -> surfaces error cleanly.
    const deadOpt = makeAgent({ key: `${hostA}/hc:dead-opt`, deviceId: hostA, cwd: "/Users/demo/dead-ws", isShell: true });
    optimisticSet.add(deadOpt.key);
    const seqBeforeDead = rpcSeq;
    ctrl.syncTarget(deadOpt, false, false);
    assert.equal(inFlight.length, 1);

    // Attempt 0 fails -> schedules 250ms
    inFlight.shift()!.deferred.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.getState().lists[""], "loading");
    assert.equal(ctrl.getPendingRetryCount(), 1);

    // Advance 250ms -> Attempt 1 fires and fails -> schedules 600ms
    await advanceTimers(250);
    assert.equal(inFlight.length, 1);
    inFlight.shift()!.deferred.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.getState().lists[""], "loading");
    assert.equal(ctrl.getPendingRetryCount(), 1);

    // Advance 600ms -> Attempt 2 fires and fails -> retries exhausted -> surfaces error, 0 pending timers!
    await advanceTimers(600);
    assert.equal(inFlight.length, 1);
    inFlight.shift()!.deferred.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
    await Promise.resolve();
    await Promise.resolve();
    const deadSlot = ctrl.getState().lists[""];
    assert.ok(deadSlot && deadSlot !== "loading" && "error" in deadSlot);
    assert.equal(ctrl.getPendingRetryCount(), 0);
    assert.equal(rpcSeq - seqBeforeDead, 3, "bounded retries must stop after initial + 2 retries (3 total attempts)");

    // Part D: Workspace switch & unmount mid-retry cancels timers and fences stale in-flight promises.
    const cancelOpt = makeAgent({ key: `${hostA}/hc:cancel-opt`, deviceId: hostA, cwd: "/Users/demo/cancel-ws", isShell: true });
    optimisticSet.add(cancelOpt.key);
    ctrl.syncTarget(cancelOpt, false, false);
    inFlight.shift()!.deferred.reject(new RelayError("not_found", "找不到这个 agent，可能已经关掉了"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ctrl.getPendingRetryCount(), 1);

    ctrl.syncTarget(otherWsAgent, false, false);
    assert.equal(ctrl.getPendingRetryCount(), 0, "workspace change must cancel pending retry timers");
    const otherReq = inFlight.shift()!;

    // Part E: Cross-workspace & filter-flip stale response fencing + genuine deleted subdirectory error preservation.
    const wsFlipA = makeAgent({ key: `${hostA}/hc:flipA`, deviceId: hostA, cwd: "/Users/demo/ws-a" });
    const wsFlipB = makeAgent({ key: `${hostA}/hc:flipB`, deviceId: hostA, cwd: "/Users/demo/ws-b" });
    ctrl.syncTarget(wsFlipA, false, false);
    const reqFlipA = inFlight.pop()!;
    ctrl.syncTarget(wsFlipB, false, false);
    const reqFlipB = inFlight.pop()!;
    reqFlipB.deferred.resolve(makeListing("/Users/demo/ws-b", "", 77));
    await Promise.resolve();
    await Promise.resolve();
    // Stale workspace A response arrives AFTER workspace B committed -> MUST be dropped!
    reqFlipA.deferred.resolve(makeListing("/Users/demo/ws-a", "", 11));
    await Promise.resolve();
    await Promise.resolve();
    const afterFlip = ctrl.getState().lists[""];
    assert.ok(afterFlip && afterFlip !== "loading" && !("error" in afterFlip));
    assert.equal(afterFlip.root, "/Users/demo/ws-b", "stale workspace A response must not overwrite workspace B");

    // Filter flip (showHidden: false -> true) fences old showHidden=false response.
    ctrl.syncTarget(wsFlipB, true, false);
    const reqHiddenTrue = inFlight.pop()!;
    reqHiddenTrue.deferred.resolve(makeListing("/Users/demo/ws-b", "", 88));
    await Promise.resolve();
    await Promise.resolve();
    // Earlier otherReq resolves way late -> dropped by workspaceGen!
    otherReq.deferred.resolve(makeListing("/Users/demo/other-proj", "", 500));
    await Promise.resolve();
    const afterFilter = ctrl.getState().lists[""];
    assert.ok(afterFilter && afterFilter !== "loading" && !("error" in afterFilter));
    assert.equal(afterFilter.entries[1]!.name, "README-v88.md");

    // Genuine deleted subdirectory (after fresh-switch grace window, non-optimistic, non-agent-missing message) MUST surface error.
    fakeNow += 5_000;
    ctrl.toggleDir("src/gone");
    const reqGone = inFlight.pop()!;
    reqGone.deferred.reject(new RelayError("not_found", "没有这个文件或目录"));
    await Promise.resolve();
    await Promise.resolve();
    const goneSlot = ctrl.getState().lists["src/gone"];
    assert.ok(goneSlot && goneSlot !== "loading" && "error" in goneSlot, "genuine deleted subdir should display error");
    assert.match(goneSlot.error, /找不到了/);

    ctrl.deactivate();
    assert.equal(ctrl.getPendingRetryCount(), 0);

    // SSR smoke check on real <FileTree> React component (must render clean loading state with zero crash)
    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(FileTree, { agent: confirmedA, onOpen: () => {} }),
      ),
    );
    assert.match(html, /读取中…/);
    assert.equal(html.includes("tree-note err"), false);
  });
});

// ---------------------------------------------------------------------------
// 4. Real Headless Chromium split-screen multi-pane + FilesPanel layout stress
// ---------------------------------------------------------------------------

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  const home = os.homedir();
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class MinimalCdpBrowser {
  private proc: ChildProcess;
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private userDataDir: string;

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-split-geom-"));
    const proc = spawn(
      bin,
      ["--headless", "--disable-gpu", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for headless Chrome DevTools URL")), 10_000);
      let stderr = "";
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
      });
    });

    const port = /ws:\/\/127\.0\.0\.1:(\d+)/.exec(wsUrl)?.[1];
    assert.ok(port, `missing DevTools port in ${wsUrl}`);
    const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, "no CDP page target");

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP ws open failed")), { once: true });
    });

    const browser = new MinimalCdpBrowser(proc, ws, userDataDir);
    await browser.send("Page.enable");
    await browser.send("Runtime.enable");
    return browser;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async setContent(html: string): Promise<void> {
    const { frameTree } = (await this.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    await this.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "CDP eval failed");
    }
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, 1500);
      t.unref?.();
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try {
      this.proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    this.proc.stdout?.destroy();
    this.proc.stderr?.destroy();
    this.proc.unref();
    await exitP;
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

describe("4. Real Headless Chromium split-screen multi-pane + FilesPanel layout stress", () => {
  test("1 -> 2 -> 3 -> 4 panes + sash resize + zoom + unsplit keeps 0 collapsed/clipped panes and intact FilesPanel rows", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No headless Chromium binary found in environment");
      return;
    }

    const appCss = fs.readFileSync(path.join(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
    const shellCss = fs.readFileSync(path.join(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");

    // Build real split layouts using production shellStore + computeSplitLayout!
    resetStores();
    openAgentTab("host-local/hc:t1");
    const tabId = shellStore.get().active!;

    const snapshotLayout = (name: string) => {
      const tab = shellStore.get().tabs.find((x) => x.id === tabId)!;
      const root = tabRootNode(tab);
      const layout = computeSplitLayout(root, tab.split?.zoomedPaneId ?? null);
      return {
        name,
        focusedId: focusedLeafOfTab(tab).id,
        zoomedId: tab.split?.zoomedPaneId ?? null,
        leaves: layout.leaves.map((l) => ({
          id: l.leaf.id,
          visible: l.visible,
          css: l.css,
          title: l.leaf.content.kind === "agent" ? l.leaf.content.agentKey : l.leaf.content.kind,
        })),
        sashes: layout.sashes.map((s) => ({ id: s.id, axis: s.axis, css: s.css })),
      };
    };

    const stages = [];
    stages.push(snapshotLayout("1-pane"));

    // 1 -> 2 panes (split right)
    const p2 = splitTabPane(tabId, null, "right", { kind: "agent", agentKey: "host-local/hc:t2", mode: "term" })!;
    stages.push(snapshotLayout("2-panes-right"));

    // 2 -> 3 panes (split down on p2)
    const p3 = splitTabPane(tabId, p2, "down", { kind: "agent", agentKey: "host-local/hc:t3", mode: "term" })!;
    stages.push(snapshotLayout("3-panes-nested"));

    // 3 -> 4 panes (split down on primary leaf -> 2x2 grid)
    const firstLeaf = tabLeaves(shellStore.get().tabs.find((x) => x.id === tabId)!)[0]!;
    splitTabPane(tabId, firstLeaf.id, "down", { kind: "file", agentKey: "host-local/hc:t1", path: "src/index.ts", title: "index.ts" });
    stages.push(snapshotLayout("4-panes-grid"));

    // Sash resize across both outer row and inner column branches
    const root4 = tabRootNode(shellStore.get().tabs.find((x) => x.id === tabId)!);
    const branches4 = collectBranches(root4);
    let resizedRoot = root4;
    for (const br of branches4) {
      resizedRoot = resizeSplitPair(resizedRoot, br.id, 0, br.axis === "row" ? 0.22 : -0.18);
    }
    commitTabSplitRoot(tabId, resizedRoot);
    stages.push(snapshotLayout("4-panes-sash-resized"));

    // Extreme sash drag clamped cleanly
    let extremeRoot = resizedRoot;
    for (const br of branches4) {
      extremeRoot = resizeSplitPair(extremeRoot, br.id, 0, -5);
    }
    commitTabSplitRoot(tabId, extremeRoot);
    stages.push(snapshotLayout("4-panes-sash-clamped"));

    // Zoom pane 3 -> unzoom -> unsplit back to standalone tabs!
    toggleZoomTabPane(tabId, p3);
    stages.push(snapshotLayout("4-panes-zoomed"));

    toggleZoomTabPane(tabId, p3);
    unsplitTabToTabs(tabId);
    const remainingFirstTab = shellStore.get().tabs.find((x) => x.id === tabId)!;
    assert.equal(tabLeaves(remainingFirstTab).length, 1);
    stages.push(snapshotLayout("unsplit-1-pane"));

    const browser = await MinimalCdpBrowser.launch(chromeBin);
    try {
      const viewports = [
        { width: 1440, height: 900 },
        { width: 1024, height: 680 },
      ];

      const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
${appCss}
${shellCss}
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
.harness-root { display: flex; flex-direction: column; width: 100vw; height: 100vh; }
.v3-body { display: flex; flex: 1; min-height: 0; min-width: 0; gap: 8px; padding: 8px; box-sizing: border-box; }
.v3-main { flex: 1; min-width: 0; min-height: 0; display: flex; position: relative; }
.v3-panel { width: 320px; flex-shrink: 0; display: flex; flex-direction: column; min-height: 0; border: 1px solid #ddd; border-radius: 10px; overflow: hidden; }
.v3-panel-body { flex: 1; min-height: 0; overflow: auto; }
.v3-files { display: flex; flex-direction: column; height: 100%; }
</style>
</head>
<body>
  <div class="harness-root">
    <div class="v3-body">
      <div class="v3-main">
        <div id="stage" class="v3-split-stage" data-sash-dragging="false"></div>
      </div>
      <aside id="files-panel" class="v3-panel" aria-label="文件">
        <div class="v3-pane-head"><span class="v3-pane-name grow">文件</span></div>
        <div class="v3-pane-body v3-panel-body files">
          <div class="v3-files">
            <div class="tree" id="file-tree">
              <div class="tree-root-row"><div class="tree-root mono truncate">/Users/demo/project-alpha</div></div>
              <div class="tree-row" data-path="src" style="padding-left: 8px"><span class="truncate">src</span></div>
              <div class="tree-row" data-path="src/shell" style="padding-left: 22px"><span class="truncate">shell</span></div>
              <div class="tree-row" data-path="src/shell/ShellWork.tsx" style="padding-left: 36px"><span class="truncate">ShellWork.tsx</span></div>
              <div class="tree-row" data-path="package.json" style="padding-left: 8px"><span class="truncate">package.json</span></div>
              <div class="tree-row" data-path="README.md" style="padding-left: 8px"><span class="truncate">README.md</span></div>
            </div>
          </div>
        </div>
      </aside>
    </div>
  </div>
</body>
</html>`;

      await browser.setContent(html);

      for (const vp of viewports) {
        await browser.setViewport(vp.width, vp.height);
        for (const st of stages) {
          const report = await browser.evaluate<{
            stageRect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
            panelRect: { width: number; height: number };
            slots: Array<{ id: string; visible: boolean; left: number; top: number; right: number; bottom: number; width: number; height: number }>;
            treeRows: Array<{ path: string; width: number; height: number }>;
            errCount: number;
          }>(`(() => {
            const st = ${JSON.stringify(st)};
            const stage = document.getElementById("stage");
            stage.innerHTML = "";
            for (const item of st.leaves) {
              const slot = document.createElement("div");
              slot.className = "v3-split-slot";
              slot.dataset.leafId = item.id;
              slot.style.left = item.css.left;
              slot.style.top = item.css.top;
              slot.style.width = item.css.width;
              slot.style.height = item.css.height;
              if (!item.visible) slot.style.display = "none";
              const pane = document.createElement("section");
              pane.className = "v3-pane" + (st.leaves.length > 1 ? " is-split" : "") + (item.id === st.focusedId ? " is-focused" : "");
              pane.innerHTML = '<div class="v3-pane-head"><span class="truncate">' + item.title + '</span></div><div class="v3-pane-body">pane</div>';
              slot.appendChild(pane);
              stage.appendChild(slot);
            }
            for (const sh of st.sashes) {
              const sash = document.createElement("div");
              sash.className = "v3-split-sash " + sh.axis;
              sash.style.left = sh.css.left;
              sash.style.top = sh.css.top;
              sash.style.width = sh.css.width;
              sash.style.height = sh.css.height;
              stage.appendChild(sash);
            }
            const sr = stage.getBoundingClientRect();
            const pr = document.getElementById("files-panel").getBoundingClientRect();
            const slots = Array.from(stage.querySelectorAll(".v3-split-slot")).map((el) => {
              const r = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              return {
                id: el.dataset.leafId,
                visible: cs.display !== "none",
                left: r.left,
                top: r.top,
                right: r.right,
                bottom: r.bottom,
                width: r.width,
                height: r.height,
              };
            });
            const treeRows = Array.from(document.querySelectorAll("#file-tree .tree-row")).map((el) => {
              const r = el.getBoundingClientRect();
              return { path: el.dataset.path, width: r.width, height: r.height };
            });
            const errCount = document.querySelectorAll("#file-tree .tree-note.err").length;
            return {
              stageRect: { left: sr.left, top: sr.top, right: sr.right, bottom: sr.bottom, width: sr.width, height: sr.height },
              panelRect: { width: pr.width, height: pr.height },
              slots,
              treeRows,
              errCount,
            };
          })()`);

          assert.equal(report.errCount, 0, `${vp.width}x${vp.height} ${st.name}: unexpected error node in FilesPanel`);
          assert.ok(report.panelRect.width >= 300 && report.panelRect.height >= 400, `${vp.width}x${vp.height} ${st.name}: FilesPanel collapsed`);
          assert.equal(report.treeRows.length, 5, `${vp.width}x${vp.height} ${st.name}: FilesPanel rows disappeared`);
          for (const row of report.treeRows) {
            assert.ok(row.width > 120 && row.height >= 16, `${vp.width}x${vp.height} ${st.name}: tree row ${row.path} collapsed (${row.width}x${row.height})`);
          }

          const visibleSlots = report.slots.filter((s) => s.visible);
          const expectedVisible = st.zoomedId ? 1 : st.leaves.length;
          assert.equal(visibleSlots.length, expectedVisible, `${vp.width}x${vp.height} ${st.name}: visible slot count mismatch`);

          for (const s of visibleSlots) {
            assert.ok(s.width >= 60 && s.height >= 60, `${vp.width}x${vp.height} ${st.name}: pane ${s.id} collapsed (${s.width}x${s.height})`);
            assert.ok(
              s.left >= report.stageRect.left - 1.5 &&
                s.top >= report.stageRect.top - 1.5 &&
                s.right <= report.stageRect.right + 1.5 &&
                s.bottom <= report.stageRect.bottom + 1.5,
              `${vp.width}x${vp.height} ${st.name}: pane ${s.id} clipped outside stage (${JSON.stringify(s)} vs ${JSON.stringify(report.stageRect)})`,
            );
          }

          // Zero overlapping visible panes in real rendered Chromium pixels!
          for (let i = 0; i < visibleSlots.length; i += 1) {
            const a = visibleSlots[i]!;
            for (let j = i + 1; j < visibleSlots.length; j += 1) {
              const b = visibleSlots[j]!;
              const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
              const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
              assert.ok(ox * oy < 1, `${vp.width}x${vp.height} ${st.name}: overlapping panes ${a.id} & ${b.id} (${ox}x${oy})`);
            }
          }
        }
      }
      console.log(`[chromium-split-layout] verified ${stages.length} split stages across ${viewports.length} viewports with 0 collapsed/clipped/overlapping panes and 100% intact FilesPanel rows`);
    } finally {
      await browser.close();
    }
  });
});
