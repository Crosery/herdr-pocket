import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantMemoryNode, AssistantState } from "@herdr-pocket/protocol";
import {
  applyAssistantState,
  assistantMemoryStore,
  assistantStore,
  clearAssistantMemorySearch,
  createAssistantMemory,
  createAssistantMemoryEdge,
  deleteAssistantMemory,
  deleteAssistantMemoryEdge,
  loadAssistantMemories,
  onAssistantFrame,
  searchAssistantMemories,
  updateAssistantMemory,
} from "../src/lib/assistant.ts";
import {
  computeMemoryMeshLayout,
  computeMeshNeighborhood,
  filterMemoryNodes,
  formatEngineLabel,
  formatHopLabel,
  LAYOUT_CANVAS_HEIGHT,
  LAYOUT_CANVAS_WIDTH,
  LAYOUT_PADDING_X,
  LAYOUT_PADDING_Y,
} from "../src/lib/assistantMemoryGraph.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import { settingsStore } from "../src/lib/store.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantMemoryPane } = await import("../src/views/settings/AssistantMemoryPane.tsx");
const { MobileAssistantConfigPanel } = await import("../src/components/AssistantPhoneConfigSubPages.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function resetDemoEnv(): void {
  mockApi.resetAssistantMemories();
  settingsStore.set({ server: DEMO_URL });
  clearAssistantMemorySearch();
}

test("MEMORY-MESH-0330-01: demo dataset has 12 interconnected nodes, 16 edges, evolution history, and disputed memory", async () => {
  resetDemoEnv();
  const res = await loadAssistantMemories();
  assert.ok(res, "loadAssistantMemories must resolve in demo mode");
  assert.equal(res.nodes.length, 12, "demo memory mesh must have 12 nodes");
  assert.equal(res.edges.length, 16, "demo memory mesh must have 16 edges");
  assert.equal(res.stats.totalNodes, 12);
  assert.equal(res.stats.totalEdges, 16);
  assert.equal(res.stats.engine, "rust-wasm");

  // Every node in the demo mesh participates in at least 1 edge (zero orphans)
  const degree = new Map<string, number>();
  for (const e of res.edges) {
    degree.set(e.sourceId, (degree.get(e.sourceId) ?? 0) + 1);
    degree.set(e.targetId, (degree.get(e.targetId) ?? 0) + 1);
  }
  for (const n of res.nodes) {
    assert.ok((degree.get(n.id) ?? 0) >= 1, `demo node ${n.id} must be connected in mesh`);
  }

  // At least 1 evolution history & at least 1 disputed node (non-owner, non-pinned)
  const evolved = res.nodes.filter((n) => (n.evolution?.length ?? 0) > 0);
  assert.ok(evolved.length >= 1, "demo mesh must contain at least one memory with evolution history");
  const disputed = res.nodes.filter((n) => n.validity === "disputed");
  assert.ok(disputed.length >= 1, "demo mesh must contain at least one disputed memory");
  for (const d of disputed) {
    assert.notEqual(d.authority, "owner", "owner rules must not be disputed");
    assert.equal(d.pinned, false, "pinned memories must not be disputed");
  }

  // assistantState exposes live memorySummary matching mesh counts
  const st = mockApi.assistantState();
  assert.ok(st.memorySummary);
  assert.equal(st.memorySummary.totalNodes, 12);
  assert.equal(st.memorySummary.totalEdges, 16);
  assert.ok(st.memorySummary.hotCount > 0);
  assert.ok(st.memorySummary.pinnedCount > 0);
});

test("MEMORY-MESH-0330-02: associative search returns 0/1/2-hop leaps with breakdown and never inflates confidence", async () => {
  resetDemoEnv();
  await loadAssistantMemories();
  const beforeConf = new Map(assistantMemoryStore.get().nodes.map((n) => [n.id, n.confidence]));
  const beforeSources = new Map(assistantMemoryStore.get().nodes.map((n) => [n.id, n.sourceCount]));

  const searchRes = await searchAssistantMemories("咖啡");
  assert.ok(searchRes);
  assert.ok(searchRes.hits.length >= 4, "query '咖啡' should activate multi-hop neighborhood");

  const hops = new Set(searchRes.hits.map((h) => h.hop));
  assert.ok(hops.has(0), "must include 0-hop direct hit");
  assert.ok(hops.has(1), "must include 1-hop associative hit");
  assert.ok(hops.has(2), "must include 2-hop associative hit");

  for (const hit of searchRes.hits) {
    if (hit.hop === 0) {
      assert.ok(hit.lexicalScore > 0);
      assert.equal(formatHopLabel(hit.hop), "直连");
    } else {
      assert.ok(hit.graphScore > 0, `hop ${hit.hop} hit must have graphScore > 0`);
      assert.ok(hit.viaNodeIds.length >= hit.hop, `hop ${hit.hop} hit must record viaNodeIds path`);
      assert.ok(hit.viaEdgeIds.length >= hit.hop, `hop ${hit.hop} hit must record viaEdgeIds path`);
    }
    assert.equal(hit.node.confidence, beforeConf.get(hit.node.id), "search must never inflate confidence");
    assert.equal(hit.node.sourceCount, beforeSources.get(hit.node.id), "search must never inflate sourceCount");
  }

  assert.equal(formatHopLabel(0), "直连");
  assert.equal(formatHopLabel(1), "1跳联想");
  assert.equal(formatHopLabel(2), "2跳联想");
  assert.match(formatEngineLabel(searchRes.stats), /^Rust 引擎 · \d+\.\d{2} ms$/);
});

test("MEMORY-MESH-0330-03: CRUD mutations + edge create/delete + evolution recording + WS assistant_memories live sync", async () => {
  resetDemoEnv();
  await loadAssistantMemories();
  assert.equal(assistantMemoryStore.get().nodes.length, 12);

  // Create
  const created = await createAssistantMemory({
    fact: "写技术方案时先画系统边界再展开细节。",
    summary: "技术方案先画边界",
    category: "协作",
    tags: ["架构", "方案"],
    pinned: true,
    authority: "owner",
  });
  assert.equal(assistantMemoryStore.get().nodes.length, 13);
  assert.equal(assistantStore.get().memorySummary?.totalNodes, 13);

  // Update fact -> appends evolution history
  const updated = await updateAssistantMemory(created.node.id, {
    fact: "写技术方案时先画数据流与系统边界，再列风险与回滚路径。",
    evolutionReason: "补充风险与回滚要求",
  });
  assert.equal(updated.node.version, 2);
  assert.equal(updated.node.evolution?.length, 1);
  assert.equal(updated.node.evolution?.[0]?.previousFact, "写技术方案时先画系统边界再展开细节。");
  assert.equal(updated.node.evolution?.[0]?.reason, "补充风险与回滚要求");

  // Create & delete edge
  const edgeRes = await createAssistantMemoryEdge({
    sourceId: created.node.id,
    targetId: "mem-02",
    relation: "support",
    reason: "Pocket 方案遵循边界清晰原则",
  });
  assert.equal(assistantMemoryStore.get().edges.length, 17);
  await deleteAssistantMemoryEdge(edgeRes.edge.id);
  assert.equal(assistantMemoryStore.get().edges.length, 16);

  // Delete node
  await deleteAssistantMemory(created.node.id);
  assert.equal(assistantMemoryStore.get().nodes.length, 12);
  assert.equal(assistantStore.get().memorySummary?.totalNodes, 12);

  // WS frame `assistant_memories` updates activeRevision & triggers live refresh
  applyAssistantState(mockApi.assistantState() as AssistantState);
  const handled = onAssistantFrame({ type: "assistant_memories", revision: 99, by: "mobile" });
  assert.equal(handled, true, "onAssistantFrame must handle assistant_memories");
  assert.equal(assistantMemoryStore.get().activeRevision, 99);
  assert.equal(assistantStore.get().memorySummary?.revision, 99);
});

test("MEMORY-MESH-0330-04: computeMemoryMeshLayout is strictly deterministic under input permutation with zero NaN or out-of-bounds", () => {
  resetDemoEnv();
  const { nodes, edges } = mockApi.listAssistantMemories();
  const a = computeMemoryMeshLayout(nodes, edges);
  const reversedNodes: AssistantMemoryNode[] = [...nodes].reverse();
  const reversedEdges = [...edges].reverse();
  const b = computeMemoryMeshLayout(reversedNodes, reversedEdges);

  assert.equal(a.nodes.length, 12);
  assert.equal(a.edges.length, 16);
  assert.deepEqual(
    a.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, r: n.radius })),
    b.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, r: n.radius })),
    "layout must be 100% invariant to node/edge input order",
  );

  for (const ln of a.nodes) {
    assert.ok(Number.isFinite(ln.x) && Number.isFinite(ln.y) && Number.isFinite(ln.radius));
    assert.ok(ln.x >= LAYOUT_PADDING_X && ln.x <= LAYOUT_CANVAS_WIDTH - LAYOUT_PADDING_X);
    assert.ok(ln.y >= LAYOUT_PADDING_Y && ln.y <= LAYOUT_CANVAS_HEIGHT - LAYOUT_PADDING_Y);
  }

  // Zero overlapping node centers
  for (let i = 0; i < a.nodes.length; i++) {
    for (let j = i + 1; j < a.nodes.length; j++) {
      const dist = Math.hypot(a.nodes[i]!.x - a.nodes[j]!.x, a.nodes[i]!.y - a.nodes[j]!.y);
      assert.ok(dist > 14, `nodes ${a.nodes[i]!.id} and ${a.nodes[j]!.id} overlap too closely (${dist})`);
    }
  }

  // Neighborhood 1-hop & 2-hop calculation
  const hood = computeMeshNeighborhood("mem-01", edges);
  assert.ok(hood.directIds.has("mem-08") && hood.directIds.has("mem-11") && hood.directIds.has("mem-06"));
  assert.ok(hood.secondHopIds.has("mem-07") || hood.secondHopIds.has("mem-09"));

  // Filter helpers cover all 6 chips
  assert.equal(filterMemoryNodes(nodes, "all").length, 12);
  assert.ok(filterMemoryNodes(nodes, "hot").length >= 4);
  assert.ok(filterMemoryNodes(nodes, "warm").length >= 3);
  assert.ok(filterMemoryNodes(nodes, "dormant").length >= 2);
  assert.ok(filterMemoryNodes(nodes, "pinned").length >= 3);
  assert.ok(filterMemoryNodes(nodes, "needs_review").length >= 2);
});

test("MEMORY-MESH-0330-05: SSR renders calm minimalist AssistantMemoryPane (list default + pill-node graph mode) & 4th '记忆' tab", async () => {
  resetDemoEnv();
  await loadAssistantMemories();

  const paneHtml = renderToStaticMarkup(
    createElement(ToastProvider, null, createElement(AssistantMemoryPane)),
  );
  assert.match(paneHtml, /data-testid="assistant-memory-pane"/);
  assert.match(paneHtml, /12 条记忆/);
  assert.match(paneHtml, /16 关联/);
  assert.match(paneHtml, /data-testid="memory-view-list"/);
  assert.match(paneHtml, /data-testid="memory-view-graph"/);
  assert.match(paneHtml, /data-testid="assistant-memory-list"/);
  assert.match(paneHtml, /data-testid="assistant-memory-detail"/);
  assert.match(paneHtml, /data-testid="memory-salience-confidence"/);
  assert.match(paneHtml, /显著度/);
  assert.match(paneHtml, /可信度/);
  assert.match(paneHtml, /关联记忆/);
  assert.match(paneHtml, /添加关联/);
  // Anti-clutter guardrail: no noisy debug telemetry pill or raw float debug wall in list mode
  assert.doesNotMatch(paneHtml, /amm-engine-pill/, "must not render noisy green telemetry badge in primary header");
  assert.doesNotMatch(paneHtml, /桌面端与移动端实时共享同一张云端记忆网/, "must not render redundant marketing banner");

  // Graph mode renders opaque pill nodes above edge layer (zero giant hollow circles crossing labels)
  const graphHtml = renderToStaticMarkup(
    createElement(ToastProvider, null, createElement(AssistantMemoryPane, { initialView: "graph" })),
  );
  assert.match(graphHtml, /data-testid="assistant-memory-graph"/);
  assert.match(graphHtml, /amm-graph-pill-bg/);
  assert.doesNotMatch(graphHtml, /amm-graph-node-circle/);

  // Also ensure 4th tab "记忆" is wired in MobileAssistantConfigPanel
  const settingsHtml = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(MobileAssistantConfigPanel, { subTab: "memories", onSubTab: () => {} }),
    ),
  );
  assert.match(settingsHtml, /role="tab"[^>]*aria-selected="true"[^>]*>记忆<\/button>/);
  assert.match(settingsHtml, /data-testid="assistant-memory-pane"/);
});

test("MEMORY-MESH-0330-06: source & CSS guardrails (100% Pocket primitives, zero #fff/#000/:has(/emoji, wired shortcuts)", () => {
  const paneSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/AssistantMemoryPane.tsx"), "utf8");
  const cssSrc = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-memory.css"), "utf8");
  const assistantNavSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/assistantSettingsNav.ts"), "utf8");
  const assistantViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
  const relaySrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/relay.ts"), "utf8");

  // Pocket primitives only — no native <select>, checkbox, or window.confirm
  assert.doesNotMatch(paneSrc, /<select\b/i, "must use PocketSelect, never native <select>");
  assert.doesNotMatch(paneSrc, /<input[^>]+type=["']checkbox["']/i, "must use PocketSwitch/PocketCheckbox");
  assert.doesNotMatch(paneSrc, /\bwindow\.(confirm|alert|prompt)\b/, "must use PocketModal, never window.confirm");
  assert.match(paneSrc, /PocketSelect/);
  assert.match(paneSrc, /PocketModal/);
  assert.match(paneSrc, /PocketSwitch/);
  assert.match(paneSrc, /曾觉得「/);
  assert.match(paneSrc, /现在觉得「/);

  // Zero #fff / #ffffff / #000 / #000000 literals and zero :has( in assistant-memory.css
  assert.doesNotMatch(cssSrc, /#(?:fff(?:fff)?|000(?:000)?)\b/i, "CSS must use theme tokens, never #fff/#000");
  assert.doesNotMatch(cssSrc, /:has\(/, "CSS must never use :has()");

  // Zero emojis across new TS/TSX/CSS files
  const emojiRe = /\p{Extended_Pictographic}/u;
  assert.equal(emojiRe.test(paneSrc), false, "AssistantMemoryPane.tsx must contain zero emojis");
  assert.equal(emojiRe.test(cssSrc), false, "assistant-memory.css must contain zero emojis");

  // Wired navigation & live frame routing (routed to Companion Phone OS memo tab)
  assert.match(assistantNavSrc, /target === "memories"/, "assistantSettingsNav must route memories target to Companion Phone OS");
  assert.match(assistantViewSrc, /openAssistantPhoneSettings\("memories"\)/, "AssistantView must wire 记忆 shortcut to Companion Phone OS");
  assert.match(relaySrc, /case "assistant_memories":/, "relay.ts must route assistant_memories frame");
});
