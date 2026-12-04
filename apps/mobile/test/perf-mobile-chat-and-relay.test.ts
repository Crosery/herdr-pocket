/**
 * Hermetic performance regression tests for Mobile Chat folding/merging (`M1`)
 * and Relay `reconcileAgentList` / FlashList render stability (`M2`).
 *
 * Run from `apps/mobile`:
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";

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

const HOOK_KEY = "__hpMobilePerfChatRelayShims__";

async function readRepoText(relFromMobileTest: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { readFileSync } = (await import(fsSpec)) as {
    readFileSync: (p: string, enc: string) => string;
  };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  return readFileSync(fileURLToPath(new URL(relFromMobileTest, import.meta.url)), "utf8");
}

async function ensurePerfShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const pathSpec = "node:path";
  const urlSpec = "node:url";
  const { createRequire, registerHooks } = (await import(modSpec)) as RegisterHooksApi & {
    createRequire: (p: string) => (id: string) => unknown;
  };
  const { existsSync, readFileSync, statSync } = (await import(fsSpec)) as {
    existsSync: (p: string) => boolean;
    readFileSync: (p: string, enc: string) => string;
    statSync: (p: string) => { isFile: () => boolean };
  };
  const pathMod = (await import(pathSpec)) as {
    join: (...parts: string[]) => string;
    resolve: (...parts: string[]) => string;
  };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  const repoRoot = pathMod.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

  const resolveTsCompiler = () => {
    const roots = [repoRoot];
    try {
      const dotGit = pathMod.resolve(repoRoot, ".git");
      if (existsSync(dotGit) && statSync(dotGit).isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
        if (m?.[1]) {
          const gitDir = pathMod.resolve(repoRoot, m[1].trim());
          const commonDir = pathMod.join(gitDir, "commondir");
          const mainRoot = existsSync(commonDir)
            ? pathMod.resolve(gitDir, readFileSync(commonDir, "utf8").trim(), "..")
            : pathMod.resolve(gitDir, "..", "..", "..");
          if (mainRoot !== repoRoot) roots.push(mainRoot);
        }
      }
    } catch {
      /* ignore */
    }
    for (const root of roots) {
      for (const rel of ["apps/mobile/package.json", "apps/desktop/package.json", "package.json"]) {
        const pkgPath = pathMod.resolve(root, rel);
        if (!existsSync(pkgPath)) continue;
        try {
          const req = createRequire(pkgPath);
          return req("typescript") as {
            transpileModule: (
              input: string,
              opts: { fileName: string; compilerOptions: Record<string, unknown> },
            ) => { outputText: string };
            ModuleKind: { ESNext: number };
            ScriptTarget: { ES2022: number };
          };
        } catch {
          /* next */
        }
      }
    }
    return null;
  };
  const tsCompiler = resolveTsCompiler();

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    ],
    [
      "react-native",
      `
        export const Platform = { OS: "ios", Version: "18.0", constants: {} };
        export const Linking = { openURL: async () => true, canOpenURL: async () => true };
        export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
        export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
      `,
    ],
    ["expo-constants", `export default { expoConfig: { version: "0.2.85" }, nativeAppVersion: "0.2.85" };`],
    ["expo-secure-store", `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`],
    ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t }; export function makeMutable(v) { return { value: v }; } export function withTiming(v) { return v; }`],
    ["@noble/ciphers/chacha.js", `export function chacha20poly1305() { return { encrypt: (b) => b, decrypt: (b) => b }; }`],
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
            state = replace ? next : Object.assign({}, state, next);
            for (const l of listeners) l(state);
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
        return { url: "virtual-perf:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-perf:${specifier}`, shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-perf:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url.startsWith("virtual-perf:")) {
        return { format: "module", source: virtualModules.get(url.slice("virtual-perf:".length))!, shortCircuit: true };
      }
      if (tsCompiler && url.startsWith("file://") && !url.includes("/node_modules/")) {
        const clean = url.split("?")[0]!.split("#")[0]!;
        if (clean.endsWith(".ts") || clean.endsWith(".tsx")) {
          const fsPath = fileURLToPath(new URL(clean));
          const sourceText = readFileSync(fsPath, "utf8");
          const out = tsCompiler.transpileModule(sourceText, {
            fileName: fsPath,
            compilerOptions: {
              module: tsCompiler.ModuleKind.ESNext,
              target: tsCompiler.ScriptTarget.ES2022,
            },
          });
          return { format: "module", source: out.outputText, shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
}

await ensurePerfShims();

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const relayMod = (await import("../src/lib/relay.ts")) as typeof import("../src/lib/relay.ts") & Record<string, unknown>;

async function loadChatFold() {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const modUrl = new URL("../src/lib/chatFold.ts", import.meta.url);
  assert.ok(existsSync(fileURLToPath(modUrl)), "apps/mobile/src/lib/chatFold.ts must exist");
  return (await import(modUrl.href)) as {
    foldEvents: (events: ConvEvent[], mode?: "standard" | "compact" | "expanded") => Array<Record<string, unknown>>;
    foldEventsWithStats: (
      events: ConvEvent[],
      mode?: "standard" | "compact" | "expanded",
    ) => { rows: Array<Record<string, unknown>>; fallbackScans: number; fallbackSteps: number };
    mergeEvents: (old: ConvEvent[], add: ConvEvent[]) => ConvEvent[];
    combineOlderAndLiveEvents: (older: ConvEvent[], live: ConvEvent[]) => ConvEvent[];
  };
}

// ---------------------------------------------------------------------------
// M1: O(N) foldEvents (1,500 tool pairs < 2ms, 0 wasted fallback scans) + drifted ask_question preserved
// ---------------------------------------------------------------------------

test("M1-01: foldEvents handles 1,500 normal tool_call/tool_result pairs in O(N) with 0 fallback scans and < 2ms median", async () => {
  const { foldEventsWithStats } = await loadChatFold();
  const events: ConvEvent[] = [];
  for (let i = 0; i < 1_500; i += 1) {
    const callId = `call-${i}`;
    events.push({
      id: `tc-${i}`,
      session: "claude:perf",
      ts: 1_700_000_000_000 + i * 2,
      pos: String(i * 2 + 1),
      kind: "tool_call",
      call_id: callId,
      name: i % 2 === 0 ? "read_file" : "bash",
      input: { path: `src/file-${i}.ts` },
    });
    events.push({
      id: `tr-${i}`,
      session: "claude:perf",
      ts: 1_700_000_000_000 + i * 2 + 1,
      pos: String(i * 2 + 2),
      kind: "tool_result",
      call_id: callId,
      output: "ok",
      is_error: false,
    });
  }

  // Warmup JIT
  for (let w = 0; w < 5; w += 1) {
    foldEventsWithStats(events, "standard");
  }

  const times: number[] = [];
  let lastResult = foldEventsWithStats(events, "standard");
  for (let r = 0; r < 9; r += 1) {
    const t0 = performance.now();
    lastResult = foldEventsWithStats(events, "standard");
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const medianMs = times[Math.floor(times.length / 2)]!;

  assert.equal(lastResult.fallbackScans, 0, "1,500 matched normal tool pairs must execute 0 fallback scans");
  assert.equal(lastResult.fallbackSteps, 0, "1,500 matched normal tool pairs must execute 0 fallback loop iterations");
  assert.equal(lastResult.rows.length, 1, "1,500 consecutive tool calls fold into 1 tools group");
  assert.equal((lastResult.rows[0]!.items as unknown[]).length, 1_500);
  assert.ok(medianMs < 2.0, `expected 1,500-pair fold median < 2ms, got ${medianMs.toFixed(3)}ms`);

  // Verify drifted ask_question recovery STILL works when call_id misses and openQuestionCount > 0!
  const drifted: ConvEvent[] = [
    {
      id: "q-tc",
      session: "claude:q",
      ts: 1_000,
      pos: "1",
      kind: "tool_call",
      call_id: "ask-orig",
      name: "AskUserQuestion",
      input: { questions: [{ question: "Proceed with migration?", options: ["Yes", "No"] }] },
    },
    {
      id: "q-tr",
      session: "claude:q",
      ts: 2_000,
      pos: "2",
      kind: "tool_result",
      call_id: "ask-drifted-id",
      output: 'User has answered your questions: "Proceed with migration?"="Yes"',
      is_error: false,
    },
  ];
  const driftedRes = foldEventsWithStats(drifted, "standard");
  assert.equal(driftedRes.fallbackScans, 1, "drifted ask_question must engage fallback scan once");
  const qRow = driftedRes.rows[0] as { type: string; result?: { id: string } };
  assert.equal(qRow.type, "tool");
  assert.equal(qRow.result?.id, "q-tr", "drifted ask_question tool_result must still attach to open question call");
});

// ---------------------------------------------------------------------------
// M1-02: mergeEvents tail fast path + combineOlderAndLiveEvents short-circuit
// ---------------------------------------------------------------------------

test("M1-02: mergeEvents tail fast path matches full Map+sort equivalence and runs 60 ticks on 4,000 events in < 5ms", async () => {
  const { mergeEvents, combineOlderAndLiveEvents } = await loadChatFold();

  const refMerge = (old: ConvEvent[], add: ConvEvent[]): ConvEvent[] => {
    const byId = new Map(old.map((e) => [e.id, e]));
    for (const e of add) byId.set(e.id, e);
    return [...byId.values()].sort(protocol.compareConvEvents).slice(-4000);
  };

  let cur: ConvEvent[] = [];
  for (let i = 0; i < 4_000; i += 1) {
    cur.push({
      id: `e-${i}`,
      session: "claude:m1",
      ts: 1_700_000_000_000 + i * 10,
      pos: String(i + 1),
      kind: i % 2 === 0 ? "user_message" : "assistant_message",
      text: `msg-${i}`,
    });
  }

  // Verify exact equivalence across: tail partial update, tail append, and out-of-order backfill
  const tailMsg = cur[cur.length - 1] as Extract<ConvEvent, { kind: "assistant_message" }>;
  const tailUpdate: ConvEvent = {
    ...tailMsg,
    text: "streamed chunk 1",
    partial: true,
  };
  assert.deepEqual(mergeEvents(cur, [tailUpdate]), refMerge(cur, [tailUpdate]));

  const tailAppend: ConvEvent = {
    id: "e-4000",
    session: "claude:m1",
    ts: 1_700_000_050_000,
    pos: "4001",
    kind: "assistant_message",
    text: "newest",
  };
  assert.deepEqual(mergeEvents(cur, [tailAppend]), refMerge(cur, [tailAppend]));

  const outOfOrder: ConvEvent = {
    id: "e-mid",
    session: "claude:m1",
    ts: 1_700_000_000_055,
    pos: "5",
    kind: "system",
    text: "mid",
  };
  assert.deepEqual(mergeEvents(cur, [outOfOrder]), refMerge(cur, [outOfOrder]));

  // Warmup & measure 60 streaming tail-update ticks on 4,000 events
  let bench = cur;
  for (let w = 0; w < 10; w += 1) {
    const last = bench[bench.length - 1] as Extract<ConvEvent, { kind: "assistant_message" }>;
    bench = mergeEvents(bench, [{ ...last, text: `warm-${w}`, partial: true }]);
  }
  const t0 = performance.now();
  for (let tick = 0; tick < 60; tick += 1) {
    const last = bench[bench.length - 1] as Extract<ConvEvent, { kind: "assistant_message" }>;
    bench = mergeEvents(bench, [{ ...last, text: `tok-${tick}`, partial: true }]);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 5.0, `60 streaming tail-update ticks on 4,000 events expected < 5ms, got ${elapsedMs.toFixed(3)}ms`);

  // combineOlderAndLiveEvents zero-allocation short-circuit when older.length === 0
  assert.equal(combineOlderAndLiveEvents([], cur), cur, "empty older must return exact liveEvents reference");
});

// ---------------------------------------------------------------------------
// M2: reconcileAgentList structural sharing + FlashList / memo / SSE batching guards
// ---------------------------------------------------------------------------

test("M2-01: mobile relay reconcileAgentList preserves strict === identity for unchanged agents", () => {
  const reconcileAgentList = relayMod.reconcileAgentList as (
    prev: Agent[] | undefined,
    next: Agent[],
  ) => Agent[];
  assert.equal(typeof reconcileAgentList, "function", "apps/mobile/src/lib/relay.ts must export reconcileAgentList");

  const a1: Agent = {
    key: "h1/hc:t1",
    deviceId: "h1",
    source: "hc",
    localId: "t1",
    harness: "claude",
    status: "idle",
    statusSince: 1_000,
    updatedAt: 1_000,
    isShell: false,
    sessionKey: "claude:s1",
    contextTokens: 12_000,
  };
  const a2: Agent = {
    key: "h1/hc:t2",
    deviceId: "h1",
    source: "hc",
    localId: "t2",
    harness: "codex",
    status: "working",
    statusSince: 2_000,
    updatedAt: 2_000,
    isShell: false,
    sessionKey: "codex:s2",
    contextTokens: 30_000,
  };

  const prev = [a1, a2];
  // Identical clone -> exact prev array identity returned
  const sameClone = reconcileAgentList(prev, [{ ...a1 }, { ...a2 }]);
  assert.equal(sameClone, prev, "identical agent list must return exact prev array reference");

  // Sibling a2 updates contextTokens -> a1 MUST preserve exact === reference!
  const siblingUpdated = reconcileAgentList(prev, [{ ...a1 }, { ...a2, contextTokens: 35_000 }]);
  assert.ok(siblingUpdated !== prev, "updated list must allocate a new array");
  assert.equal(siblingUpdated[0], a1, "unchanged sibling agent must retain exact === object reference");
  assert.ok(siblingUpdated[1] !== a2, "changed agent must yield a new reference");
  assert.equal(siblingUpdated[1]!.contextTokens, 35_000);

  // sessionClearedAt change MUST NOT be falsely treated as equal!
  const cleared = reconcileAgentList(prev, [{ ...a1, sessionClearedAt: 5_000, sessionKey: undefined }, { ...a2 }]);
  assert.ok(cleared[0] !== a1, "sessionClearedAt change must yield a new agent reference");
  assert.equal(cleared[0]!.sessionClearedAt, 5_000);
  assert.equal(cleared[1], a2);
});

test("M2-02: chat.tsx hoists noisy constants, batches SSE at 16ms, stabilizes subCtx without FlashList extraData storm, and wraps row components in memo()", async () => {
  const chatSrc = await readRepoText("../src/components/chat.tsx");

  // No FlashList extraData={subCtx} full-list storm
  assert.equal(
    /extraData=\{subCtx\}/.test(chatSrc),
    false,
    "FlashList must not pass extraData={subCtx} (causes full-list re-render storm)",
  );

  // subCtx deps must NOT include raw mutable `agent` object
  const subCtxIdx = chatSrc.indexOf("const subCtx = useMemo(");
  assert.ok(subCtxIdx >= 0, "expected subCtx useMemo in chat.tsx");
  const subCtxBlock = chatSrc.slice(subCtxIdx, subCtxIdx + 700);
  assert.equal(
    /\},\s*\[[^\]]*\bagent\b\s*(?:,|\])/.test(subCtxBlock),
    false,
    "subCtx useMemo deps must use primitive agent fields instead of raw agent object reference",
  );

  // 16ms SSE batching present in SessionChatView
  assert.ok(
    /setTimeout\([^)]*,\s*16\)/.test(chatSrc),
    "SessionChatView must coalesce live SSE events in a 16ms batch buffer",
  );

  // Row components wrapped in memo()
  for (const name of ["FoldChip", "ThinkingPill", "ToolCard", "ToolGroup", "ModelSwitchBanner", "MobileCommandCard"]) {
    assert.ok(
      new RegExp(`const\\s+${name}\\s*=\\s*memo\\(`).test(chatSrc),
      `${name} must be wrapped in React.memo()`,
    );
  }
});
