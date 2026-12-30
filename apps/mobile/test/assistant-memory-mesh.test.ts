/**
 * Comprehensive verification suite for Mobile Personal Assistant Cloud Associative
 * Memory Mesh Explorer (`/assistant-config/memories`), REST/WS sync, demo mesh
 * multi-hop recall, epistemic invariants, and UI guardrails (v0.3.30).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  AssistantMemoryEdge,
  AssistantMemoryListResponse,
  AssistantMemoryMeshStats,
  AssistantMemoryNode,
  AssistantMemorySearchResponse,
  ServerFrame,
} from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const virtualModules = new Map<string, string>([
  [
    "react",
    `
      export function useCallback(fn) { return fn; }
      export function useEffect() {}
      export function useMemo(fn) { return fn(); }
      export function useRef(v) { return { current: v }; }
      export function useState(v) { return [typeof v === "function" ? v() : v, () => {}]; }
    `,
  ],
  [
    "react-native",
    `
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
    `,
  ],
  [
    "@react-native-async-storage/async-storage",
    `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
  ],
  [
    "expo-secure-store",
    `
      export async function getItemAsync() { return "test-bearer-token"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  ],
  [
    "expo-router",
    `
      export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
      export function useFocusEffect() {}
    `,
  ],
  ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
  ["expo-constants", `export default { expoConfig: { version: "0.3.30" } };`],
  [
    "expo-crypto",
    `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
  ],
  [
    "expo",
    `
      export function requireOptionalNativeModule() { return null; }
      export function requireNativeView() { return null; }
    `,
  ],
  [
    "zustand",
    `
      function createImpl(initializer) {
        let state;
        const listeners = new Set();
        const getState = () => state;
        const setState = (partial, replace) => {
          const next = typeof partial === "function" ? partial(state) : partial;
          if (next === state) return;
          const prev = state;
          state = replace ? next : Object.assign({}, state, next);
          for (const l of listeners) l(state, prev);
        };
        const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
        const api = { getState, setState, subscribe };
        state = initializer(setState, getState, api);
        const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
        Object.assign(useStore, api);
        return useStore;
      }
      export function create(initializer) {
        return typeof initializer === "function" ? createImpl(initializer) : createImpl;
      }
    `,
  ],
  [
    "zustand/middleware",
    `
      export function createJSONStorage(getStorage) {
        return {
          getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
          setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
          removeItem: async (n) => { await getStorage().removeItem(n); },
        };
      }
      export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-0330:pocket-native", shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-0330:${specifier}`, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (nodeFs.existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-0330:pocket-native") {
      return {
        format: "module",
        source: "export const PocketNative = null; export const PocketAnimatedImageView = null;",
        shortCircuit: true,
      };
    }
    if (url.startsWith("virtual-0330:")) {
      return { format: "module", source: virtualModules.get(url.slice("virtual-0330:".length))!, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { ASSISTANT_MEMORY_LIMITS } = await import("@herdr-pocket/protocol");
const helpers = await import("../src/lib/memoryMeshHelpers.ts");
const configMod = await import("../src/lib/assistantConfig.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const storeMod = await import("../src/lib/store.ts");
const mockMod = await import("../src/lib/mockConfig.ts");

// ---------------------------------------------------------------------------
// 1. Pure Helpers, Labels, Filters & Neighbor Resolution
// ---------------------------------------------------------------------------

describe("0330-1: Mobile memory mesh pure helpers & formatting", () => {
  test("hop badges, stats banner, settings subtitle, tag parsing, and score clamping", () => {
    assert.equal(helpers.formatMemoryHopLabel(0), "直连");
    assert.equal(helpers.formatMemoryHopLabel(1), "1跳联想");
    assert.equal(helpers.formatMemoryHopLabel(2), "2跳联想");

    assert.equal(helpers.formatMemoryScorePercent(-0.5), 0);
    assert.equal(helpers.formatMemoryScorePercent(Number.NaN), 0);
    assert.equal(helpers.formatMemoryScorePercent(0.846), 85);
    assert.equal(helpers.formatMemoryScorePercent(1.9), 100);

    const rustStats: AssistantMemoryMeshStats = {
      totalNodes: 12,
      totalEdges: 16,
      byTier: { hot: 7, warm: 4, cold: 0, dormant: 1 },
      byValidity: { current: 9, needs_review: 1, disputed: 1, historical: 1 },
      pinnedCount: 4,
      revision: 12,
      engine: "rust-wasm",
      indexBuildMs: 0.32,
      lastQueryMs: 0.14,
    };
    assert.equal(helpers.formatMemoryStatsBanner(rustStats), "12 条记忆 · 16 条关联 · Rust 引擎 0.14 ms");
    assert.equal(helpers.formatMemorySettingsLine(rustStats, null), "12 条云端记忆 · 16 条关联 · 2 条待复核");

    const tsStats: AssistantMemoryMeshStats = { ...rustStats, engine: "ts-fallback", lastQueryMs: 12.46 };
    assert.equal(helpers.formatMemoryStatsBanner(tsStats), "12 条记忆 · 16 条关联 · TS 回退 12.5 ms");
    assert.equal(helpers.formatMemorySettingsLine(null, "网络断开"), "网络断开");
    assert.equal(helpers.formatMemorySettingsLine(null, null), "正在读取…");

    assert.deepEqual(helpers.parseTagInput(" #发版，Beta, beta、极简  #测试 "), ["发版", "Beta", "极简", "测试"]);
    const many = Array.from({ length: 20 }, (_, i) => `tag-${i}`).join(",");
    assert.equal(helpers.parseTagInput(many).length, ASSISTANT_MEMORY_LIMITS.maxTagsPerNode);
  });

  test("filterMemoryNodes & resolveMemoryNeighbors sort deterministically and ignore dangling/self edges", () => {
    const mkNode = (id: string, patch: Partial<AssistantMemoryNode>): AssistantMemoryNode => ({
      id,
      fact: `fact-${id}`,
      tags: [],
      temporalKind: "stable_preference",
      authority: "owner",
      validity: "current",
      confidence: 0.9,
      sourceCount: 1,
      attention: 0.5,
      tier: "warm",
      pinned: false,
      version: 1,
      recallCount: 0,
      createdAt: 1000,
      updatedAt: 1000,
      ...patch,
    });

    const nodes = [
      mkNode("n-warm", { attention: 0.45, tier: "warm" }),
      mkNode("n-pinned", { attention: 0.7, tier: "hot", pinned: true }),
      mkNode("n-hot", { attention: 0.92, tier: "hot" }),
      mkNode("n-disputed", { attention: 0.3, tier: "warm", validity: "disputed" }),
      mkNode("n-review", { attention: 0.55, tier: "warm", validity: "needs_review" }),
    ];

    assert.deepEqual(
      helpers.filterMemoryNodes(nodes, "all").map((n) => n.id),
      ["n-pinned", "n-hot", "n-review", "n-warm", "n-disputed"],
    );
    assert.deepEqual(
      helpers.filterMemoryNodes(nodes, "hot").map((n) => n.id),
      ["n-pinned", "n-hot"],
    );
    assert.deepEqual(
      helpers.filterMemoryNodes(nodes, "pinned").map((n) => n.id),
      ["n-pinned"],
    );
    assert.deepEqual(
      helpers.filterMemoryNodes(nodes, "review").map((n) => n.id),
      ["n-review", "n-disputed"],
    );

    const edges: AssistantMemoryEdge[] = [
      { id: "e-self", sourceId: "n-pinned", targetId: "n-pinned", relation: "related", weight: 1, origin: "auto", createdAt: 1, updatedAt: 1 },
      { id: "e-dangling", sourceId: "n-pinned", targetId: "missing", relation: "related", weight: 1, origin: "auto", createdAt: 1, updatedAt: 1 },
      { id: "e-low", sourceId: "n-warm", targetId: "n-pinned", relation: "supplement", weight: 0.4, origin: "assistant", createdAt: 1, updatedAt: 10 },
      { id: "e-high", sourceId: "n-pinned", targetId: "n-hot", relation: "support", weight: 0.9, origin: "owner", createdAt: 1, updatedAt: 20 },
    ];

    const neighbors = helpers.resolveMemoryNeighbors("n-pinned", nodes, edges);
    assert.deepEqual(
      neighbors.map((x) => [x.neighbor.id, x.direction, x.relationLabel]),
      [
        ["n-hot", "out", "印证"],
        ["n-warm", "in", "补充"],
      ],
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Demo Memory Mesh Multi-Hop Search, CRUD & Epistemic Invariants
// ---------------------------------------------------------------------------

describe("0330-2: Demo cloud memory mesh multi-hop recall, CRUD & epistemic invariants", () => {
  test("mock://demo provides 12 interconnected memories + 16 edges, 0/1/2-hop associative leaps, evolution trail, and preserves epistemic invariants", async () => {
    storeMod.useSettings.getState().set({ server: "mock://demo", deviceId: "phone-demo-0330" });
    mockMod.mockConfig.restart();

    const list = await configMod.loadMemories();
    assert.ok(list);
    assert.equal(list.nodes.length, 12);
    assert.equal(list.edges.length, 16);
    assert.equal(list.stats.engine, "rust-wasm");
    assert.ok(list.nodes.some((n) => (n.evolution?.length ?? 0) > 0), "demo mesh must showcase evolution trail");
    assert.ok(list.nodes.some((n) => n.validity === "disputed"), "demo mesh must showcase disputed memory");

    // Multi-hop search: "周末休息" matches `mem-commit-friday` (hop 0) and spreads via edges to hop 1 & hop 2!
    const beforeConfidence = new Map(list.nodes.map((n) => [n.id, n.confidence]));
    const searchRes = await configMod.searchMemories("周末休息");
    assert.ok(searchRes.hits.length >= 3, "associative search must surface direct + multi-hop neighbors");
    assert.ok(searchRes.hits.some((h) => h.hop === 0 && h.node.id === "mem-commit-friday"));
    assert.ok(searchRes.hits.some((h) => h.hop === 1 && h.viaNodeIds.length === 1), "must return 1-hop associative neighbor");
    assert.ok(searchRes.hits.some((h) => h.hop === 2 && h.viaNodeIds.length === 2), "must return 2-hop associative leap");

    // Epistemic invariant: repeated searches NEVER inflate confidence!
    for (let i = 0; i < 15; i += 1) {
      await configMod.searchMemories("发版 Beta");
    }
    const afterRecall = await configMod.loadMemories();
    assert.ok(afterRecall);
    for (const n of afterRecall.nodes) {
      assert.equal(n.confidence, beforeConfidence.get(n.id), `recall must NEVER drift confidence for ${n.id}`);
    }

    // Create memory with shared tags -> auto-links existing related memories
    const created = await configMod.createMemory({
      fact: "每次给手机发 Beta 测试包前都要先过一遍真机兼容检查。",
      category: "发布习惯",
      tags: ["发版", "Beta"],
      temporalKind: "stable_preference",
      pinned: true,
    });
    assert.ok(created.node.id);
    assert.ok(created.edges.length >= 1, "creating a node with shared tags must auto-associate related nodes");
    assert.equal(configMod.useAssistantConfig.getState().memories?.some((m) => m.id === created.node.id), true);

    // Update fact -> appends evolution trail & increments version
    const updated = await configMod.updateMemory(created.node.id, {
      fact: "每次发 Beta 测试包前除了单测，还要跑完模拟器签名升级烟测。",
      evolutionReason: "把真机/模拟器签名校验写进固定门禁",
    });
    assert.equal(updated.node.version, 2);
    assert.equal(updated.node.evolution?.length, 1);
    assert.equal(updated.node.evolution?.[0]?.previousFact, "每次给手机发 Beta 测试包前都要先过一遍真机兼容检查。");

    // Epistemic invariant: `contradict` edge marks non-owner/unpinned node `disputed`, NEVER revokes owner/pinned!
    const ownerNodeBefore = configMod.useAssistantConfig.getState().memories!.find((n) => n.id === "mem-pref-beta")!;
    assert.equal(ownerNodeBefore.authority, "owner");
    assert.equal(ownerNodeBefore.pinned, true);
    await configMod.createMemoryEdge({
      sourceId: created.node.id,
      targetId: ownerNodeBefore.id,
      relation: "contradict",
      origin: "assistant",
    });
    const afterOwnerContradict = await configMod.loadMemories();
    assert.equal(
      afterOwnerContradict?.nodes.find((n) => n.id === ownerNodeBefore.id)?.validity,
      "current",
      "contradict edge must NEVER silently revoke authority === 'owner' / pinned memory",
    );

    const inferredNodeBefore = configMod.useAssistantConfig.getState().memories!.find((n) => n.id === "mem-pattern-night")!;
    assert.equal(inferredNodeBefore.authority, "inferred");
    assert.equal(inferredNodeBefore.pinned, false);
    const contradictEdge = await configMod.createMemoryEdge({
      sourceId: created.node.id,
      targetId: inferredNodeBefore.id,
      relation: "contradict",
      origin: "owner",
    });
    const afterInferredContradict = await configMod.loadMemories();
    assert.equal(
      afterInferredContradict?.nodes.find((n) => n.id === inferredNodeBefore.id)?.validity,
      "disputed",
      "contradict edge must mark non-owner/unpinned target disputed",
    );

    // Delete edge & delete memory cascade cleanly
    await configMod.deleteMemoryEdge(contradictEdge.edge.id);
    assert.equal(configMod.useAssistantConfig.getState().memoryEdges.some((e) => e.id === contradictEdge.edge.id), false);

    await configMod.deleteMemory(created.node.id);
    assert.equal(configMod.useAssistantConfig.getState().memories?.some((n) => n.id === created.node.id), false);
    assert.equal(
      configMod.useAssistantConfig.getState().memoryEdges.some((e) => e.sourceId === created.node.id || e.targetId === created.node.id),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Cloud Relay REST Contract & `assistant_memories` Live WS Sync
// ---------------------------------------------------------------------------

describe("0330-3: Cloud Relay REST contract & assistant_memories WS live sync", () => {
  test("calls exact Relay memory REST endpoints and tracks assistant_memories WS revision staleness", async () => {
    const origFetch = globalThis.fetch;
    storeMod.useSettings.getState().set({ server: "https://pocket.example.com", deviceId: "phone-live-0330" });

    const calls: { method: string; url: string; auth: string | null; body: unknown }[] = [];
    const sampleStats: AssistantMemoryMeshStats = {
      totalNodes: 1,
      totalEdges: 0,
      byTier: { hot: 1, warm: 0, cold: 0, dormant: 0 },
      byValidity: { current: 1, needs_review: 0, disputed: 0, historical: 0 },
      pinnedCount: 1,
      revision: 5,
      engine: "rust-wasm",
      indexBuildMs: 0.21,
      lastQueryMs: 0.09,
    };
    const sampleNode: AssistantMemoryNode = {
      id: "srv-mem-1",
      fact: "偏好先结论后依据",
      tags: ["风格"],
      temporalKind: "stable_preference",
      authority: "owner",
      validity: "current",
      confidence: 0.95,
      sourceCount: 2,
      attention: 0.9,
      tier: "hot",
      pinned: true,
      version: 1,
      recallCount: 3,
      createdAt: 1000,
      updatedAt: 2000,
    };
    const sampleEdge: AssistantMemoryEdge = {
      id: "srv-edge-1",
      sourceId: "srv-mem-1",
      targetId: "srv-mem-2",
      relation: "support",
      weight: 0.85,
      origin: "owner",
      createdAt: 2000,
      updatedAt: 2000,
    };

    globalThis.fetch = ((url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        method,
        url: u,
        auth: headers.authorization ?? null,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });

      if (u.includes("/v1/assistant/memories/search") && method === "POST") {
        const res: AssistantMemorySearchResponse = { query: "风格", hits: [], edges: [], stats: sampleStats };
        return Promise.resolve(new Response(JSON.stringify(res), { status: 200 }));
      }
      if (u.includes("/v1/assistant/memories/edges/") && method === "DELETE") {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, removedId: "srv-edge-1", stats: sampleStats }), { status: 200 }));
      }
      if (u.endsWith("/v1/assistant/memories/edges") && method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ edge: sampleEdge, stats: { ...sampleStats, totalEdges: 1 } }), { status: 200 }));
      }
      if (u.includes("/v1/assistant/memories/srv-mem-1") && method === "PATCH") {
        return Promise.resolve(new Response(JSON.stringify({ node: { ...sampleNode, version: 2 }, edges: [], stats: { ...sampleStats, revision: 6 } }), { status: 200 }));
      }
      if (u.includes("/v1/assistant/memories/srv-mem-1") && method === "DELETE") {
        return Promise.resolve(new Response(JSON.stringify({ ok: true, removedId: "srv-mem-1", stats: { ...sampleStats, totalNodes: 0, revision: 7 } }), { status: 200 }));
      }
      if (u.includes("/v1/assistant/memories") && method === "POST") {
        return Promise.resolve(new Response(JSON.stringify({ node: sampleNode, edges: [], stats: sampleStats }), { status: 200 }));
      }
      const listRes: AssistantMemoryListResponse = { nodes: [sampleNode], edges: [], stats: sampleStats };
      return Promise.resolve(new Response(JSON.stringify(listRes), { status: 200 }));
    }) as typeof fetch;

    try {
      await configMod.loadMemories({ tier: "hot", limit: 50 });
      await configMod.searchMemories("风格", { limit: 10 });
      await configMod.createMemory({ fact: "偏好先结论后依据", pinned: true });
      await configMod.updateMemory("srv-mem-1", { pinned: false });
      await configMod.createMemoryEdge({ sourceId: "srv-mem-1", targetId: "srv-mem-2", relation: "support" });
      await configMod.deleteMemoryEdge("srv-edge-1");
      await configMod.deleteMemory("srv-mem-1");

      assert.equal(calls.length, 7);
      assert.equal(calls[0]!.method, "GET");
      assert.match(calls[0]!.url, /\/v1\/assistant\/memories\?tier=hot&limit=50$/);
      assert.equal(calls[0]!.auth, "Bearer test-bearer-token");
      assert.equal(calls[1]!.method, "POST");
      assert.match(calls[1]!.url, /\/v1\/assistant\/memories\/search$/);
      assert.equal(calls[2]!.method, "POST");
      assert.match(calls[2]!.url, /\/v1\/assistant\/memories$/);
      assert.equal(calls[3]!.method, "PATCH");
      assert.match(calls[3]!.url, /\/v1\/assistant\/memories\/srv-mem-1$/);
      assert.equal(calls[4]!.method, "POST");
      assert.match(calls[4]!.url, /\/v1\/assistant\/memories\/edges$/);
      assert.equal(calls[5]!.method, "DELETE");
      assert.match(calls[5]!.url, /\/v1\/assistant\/memories\/edges\/srv-edge-1$/);
      assert.equal(calls[6]!.method, "DELETE");
      assert.match(calls[6]!.url, /\/v1\/assistant\/memories\/srv-mem-1$/);

      // WS frame revision fencing via onAssistantFrame
      assert.equal(configMod.useAssistantConfig.getState().memoryStats?.revision, 7);
      assert.equal(configMod.useAssistantConfig.getState().memoriesStale, false);

      // Same or older revision -> ignored
      assert.equal(
        assistantMod.onAssistantFrame({ type: "assistant_memories", revision: 7, by: "other-phone" } as ServerFrame),
        true,
      );
      assert.equal(configMod.useAssistantConfig.getState().memoriesStale, false);

      // Newer remote revision while screen not watching -> marks stale cleanly
      assert.equal(
        assistantMod.onAssistantFrame({ type: "assistant_memories", revision: 8, by: "other-phone" } as ServerFrame),
        true,
      );
      assert.equal(configMod.useAssistantConfig.getState().memoriesStale, true);

      // Server switch clears cached memories & edges immediately
      storeMod.useSettings.getState().set({ server: "https://other.example.com" });
      assert.equal(configMod.useAssistantConfig.getState().memories, null);
      assert.deepEqual(configMod.useAssistantConfig.getState().memoryEdges, []);
      assert.equal(configMod.useAssistantConfig.getState().memoryStats, null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Mobile UI Craft, Wiring & Hygiene Guardrails
// ---------------------------------------------------------------------------

describe("0330-4: Mobile Memory Explorer screen, Settings & Assistant header wiring, and hygiene guardrails", () => {
  test("memories.tsx implements stats banner, hop badges, separated Salience vs Confidence meters, evolution, neighbor jumps & Pocket primitives", () => {
    const src = stripComments(readMobileText("src/app/assistant-config/memories.tsx"));
    assert.match(src, /useConfigWatch\("memories"\)/);
    assert.match(src, /formatMemoryStatsBanner/);
    assert.match(src, /formatMemoryHopLabel/);
    assert.match(src, /MEMORY_FILTER_CHIPS/);
    assert.match(src, /显著度 \/ 活跃度/);
    assert.match(src, /可信度/);
    assert.match(src, /召回次数只影响活跃度，不会抬高可信度/);
    assert.match(src, /记忆演化/);
    assert.match(src, /曾觉得「/);
    assert.match(src, /关联记忆/);
    assert.match(src, /添加关联/);
    assert.match(src, /返回上一条/);
    assert.match(src, /<PocketSheet\b/);
    assert.match(src, /<PocketDialog\b/);
    assert.match(src, /<PocketSearch\b/);
    assert.match(src, /<PocketProgress\b/);
    assert.match(src, /<PocketCheck\b/);
  });

  test("settings.tsx places 记忆网 right under 提示词, index.tsx adds header memory shortcut while keeping pure centered avatar, and relay.ts handles assistant_memories", () => {
    const settingsSrc = stripComments(readMobileText("src/app/(tabs)/settings.tsx"));
    const promptsIdx = settingsSrc.indexOf('title="提示词"');
    const memoriesIdx = settingsSrc.indexOf('title="记忆网"');
    const marketIdx = settingsSrc.indexOf('title="扩展市场"');
    assert.ok(promptsIdx > 0 && memoriesIdx > promptsIdx && marketIdx > memoriesIdx, "记忆网 row must sit directly under 提示词 in Settings");
    assert.match(settingsSrc, /useConfigWatch\("memories"\)/);
    assert.match(settingsSrc, /\/assistant-config\/memories/);

    const indexSrc = stripComments(readMobileText("src/app/(tabs)/index.tsx"));
    const defaultHeaderSrc = stripComments(readMobileText("src/components/MobileDefaultHomeHeader.tsx"));
    assert.match(indexSrc + "\n" + defaultHeaderSrc, /accessibilityLabel="备忘录"/);
    assert.match(indexSrc, /\/assistant-config\/memories/);
    // Pure centered avatar contract must remain intact
    const headerStart = indexSrc.indexOf("const AssistantHeaderCompanion = memo(");
    const headerEnd = indexSrc.indexOf("const AssistantChatBody = memo(");
    const headerBody = indexSrc.slice(headerStart, headerEnd);
    assert.equal(headerBody.includes("<Text"), false, "AssistantHeaderCompanion must stay pure avatar-only");

    const relaySrc = stripComments(readMobileText("src/lib/relay.ts"));
    assert.match(relaySrc, /case "assistant_memories":/);
    assert.match(relaySrc, /onAssistantMemoriesFrame/);
  });

  test("ZERO emojis, ZERO bright-green hexes/p.mint, ZERO P2P/豆包/阿墨, ZERO legacy pink hexes across all touched files", () => {
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_HEXES = ["#FEE9F2", "#FF7EA8", "#FFE3EC", "#B8336A", "#1E1A26", "#27212F"];
    const files = [
      "src/lib/memoryMeshHelpers.ts",
      "src/lib/assistantConfig.ts",
      "src/lib/mockConfig.ts",
      "src/app/assistant-config/memories.tsx",
      "src/app/(tabs)/settings.tsx",
      "src/app/(tabs)/index.tsx",
    ];
    for (const rel of files) {
      const code = stripComments(readMobileText(rel));
      assert.equal(EMOJI_RE.test(code), false, `${rel} must contain ZERO emojis`);
      assert.equal(/\bp\.mint\b/.test(code), false, `${rel} must contain ZERO p.mint`);
      assert.equal(/\bp\.almaDotDone\b/.test(code), false, `${rel} must contain ZERO p.almaDotDone`);
      assert.equal(/#(?:15803d|059669|10b981)/i.test(code), false, `${rel} must contain ZERO bright-green hexes`);
      assert.equal(/\bP2P\b/.test(code), false, `${rel} must contain ZERO P2P copy`);
      assert.equal(code.includes("豆包"), false, `${rel} must contain ZERO 豆包`);
      assert.equal(code.includes("阿墨"), false, `${rel} must contain ZERO 阿墨`);
      const upper = code.toUpperCase();
      for (const hex of FORBIDDEN_HEXES) {
        assert.equal(upper.includes(hex), false, `${rel} must contain ZERO legacy pink/plum hex ${hex}`);
      }
    }
  });
});
