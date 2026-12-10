/**
 * Layer 5 — Deterministic Seeded Decision-Tree State-Machine Chaos Suite.
 *
 * Exercises core state machines across all harnesses in `HARNESS_REGISTRY` using a
 * deterministic Mulberry32 PRNG and an automatic delta-debugging 1-minimal counterexample
 * shrinker (`shrinkCounterexample`).
 *
 * Coverage (12,000 default deterministic transitions across 4 seeds; scalable via env vars):
 *   1. Seeded PRNG & Delta-Debugging Minimal Counterexample Shrinker self-tests.
 *   2. Engine A — Model Status Parsing (`modelsMeta.ts`) + `ObservedModels` Oracle
 *      across all harnesses in `HARNESS_REGISTRY`.
 *   3. Engine B — Unified `TodoProjection` + `extractTodoListFromEvents` +
 *      `extractClientFallbackTodoList` + `reconcileAgentTodoList` Oracle.
 *   4. Engine C — Split-Tree (`splitTree.ts`) + Hot-Tab Cap (`ShellWork.tsx`) +
 *      WebGL LRU Pool (`terminalWebglPool.ts`) + Linux WebKit / Memory-Pressure Chaos.
 *   5. Engine D — Hostd OSC Title Stream Filter (`isPureOscTitleChunk`) 2,000-chunk Chaos.
 *
 * Run directly from repository root:
 *   node --test tests/simulation/seeded-decision-tree-chaos.test.ts
 *   node --import ./scripts/verify/workspace-resolve-hook.mjs --test tests/simulation/seeded-decision-tree-chaos.test.ts
 *
 * Scale or reproduce a specific seed:
 *   CHAOS_SEED=40 CHAOS_STEPS=20000 node --test tests/simulation/seeded-decision-tree-chaos.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Self-Contained Module Loader Hooks (main checkout, worktrees, nightly & CI)
// ---------------------------------------------------------------------------

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "../..");

function resolveMainRepoRoot(): string {
  try {
    const dotGit = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDir = path.join(gitDir, "commondir");
        return existsSync(commonDir)
          ? path.resolve(gitDir, readFileSync(commonDir, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
      }
    }
  } catch {
    // ignore worktree metadata errors
  }
  return REPO_ROOT;
}

const MAIN_REPO_ROOT = resolveMainRepoRoot();
const FALLBACK_PKG_URLS = [
  "apps/desktop/package.json",
  "apps/hostd/package.json",
  "apps/relay/package.json",
  "packages/protocol/package.json",
  "package.json",
]
  .flatMap((rel) => {
    const local = path.resolve(REPO_ROOT, rel);
    const main = path.resolve(MAIN_REPO_ROOT, rel);
    return local === main ? [local] : [local, main];
  })
  .filter((p) => existsSync(p))
  .map((p) => pathToFileURL(p).href);

function loadTsCompiler(): {
  transpileModule: (
    src: string,
    opts: { fileName: string; compilerOptions: Record<string, unknown> },
  ) => { outputText: string };
  ModuleKind: { ESNext: number };
  ScriptTarget: { ES2022: number };
  JsxEmit: { ReactJSX: number };
} | null {
  for (const root of REPO_ROOT === MAIN_REPO_ROOT ? [REPO_ROOT] : [REPO_ROOT, MAIN_REPO_ROOT]) {
    for (const rel of [
      "apps/desktop/package.json",
      "packages/protocol/package.json",
      "apps/hostd/package.json",
      "package.json",
    ]) {
      const pkgPath = path.resolve(root, rel);
      if (!existsSync(pkgPath)) continue;
      try {
        const req = nodeModule.createRequire(pkgPath);
        return req("typescript");
      } catch {
        // try next workspace package
      }
    }
  }
  return null;
}

const tsCompiler = loadTsCompiler();

function ensureMemoryStorage(prop: "localStorage" | "sessionStorage"): void {
  if (typeof globalThis[prop] !== "undefined") return;
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, prop, {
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

ensureMemoryStorage("localStorage");
ensureMemoryStorage("sessionStorage");

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@herdr-pocket/")) {
        const pkgName = specifier.slice("@herdr-pocket/".length).split("/")[0]!;
        const pkgEntry = path.join(REPO_ROOT, "packages", pkgName, "src/index.ts");
        if (existsSync(pkgEntry)) {
          return { url: pathToFileURL(pkgEntry).href, shortCircuit: true };
        }
      }
      if (specifier.startsWith("@tauri-apps/")) {
        return { url: `chaos-sim:tauri:${specifier}`, shortCircuit: true };
      }
      if (specifier.startsWith("@xterm/")) {
        return { url: `chaos-sim:xterm:${specifier}`, shortCircuit: true };
      }
      if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
        return { url: "chaos-sim:asset", shortCircuit: true };
      }

      const parentIsRepo =
        typeof context.parentURL === "string" &&
        context.parentURL.startsWith("file://") &&
        !context.parentURL.includes("/node_modules/");

      if (parentIsRepo && (specifier.startsWith("./") || specifier.startsWith("../"))) {
        const [baseSpec, queryPart] = specifier.split("?");
        const suffix = queryPart ? `?${queryPart}` : "";
        if (/\.js$/i.test(baseSpec!)) {
          const tsFs = fileURLToPath(new URL(baseSpec!.replace(/\.js$/i, ".ts"), context.parentURL));
          if (existsSync(tsFs)) {
            return { url: `${pathToFileURL(tsFs).href}${suffix}`, shortCircuit: true };
          }
        }
        if (!/\.[a-z0-9]+$/i.test(baseSpec!)) {
          const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
          for (const candidate of [
            `${baseFs}.ts`,
            `${baseFs}.tsx`,
            path.join(baseFs, "index.ts"),
            path.join(baseFs, "index.tsx"),
          ]) {
            if (existsSync(candidate)) {
              return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
            }
          }
        }
      }

      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          !specifier.startsWith("node:") &&
          !specifier.startsWith(".") &&
          !specifier.startsWith("/") &&
          !specifier.startsWith("file:") &&
          !specifier.startsWith("chaos-sim:")
        ) {
          for (const parentURL of FALLBACK_PKG_URLS) {
            try {
              return nextResolve(specifier, { ...context, parentURL });
            } catch {
              // try next package manifest
            }
          }
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === "chaos-sim:asset") {
        return { format: "module", shortCircuit: true, source: 'export default "";' };
      }
      if (url.startsWith("chaos-sim:tauri:")) {
        return {
          format: "module",
          shortCircuit: true,
          source: `export async function invoke() { return null; }
                   export function convertFileSrc(p) { return String(p ?? ""); }
                   export async function listen() { return () => {}; }
                   export async function emit() {}
                   export default {};`,
        };
      }
      if (url.startsWith("chaos-sim:xterm:")) {
        return {
          format: "module",
          shortCircuit: true,
          source:
            "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
        };
      }
      if (url.startsWith("file://") && !url.includes("/node_modules/")) {
        const cleanUrl = url.split("?")[0]!.split("#")[0]!;
        if (cleanUrl.endsWith(".tsx")) {
          const fsPath = path.resolve(fileURLToPath(cleanUrl));
          const raw = readFileSync(fsPath, "utf8");
          if (!tsCompiler) {
            throw new Error(`TypeScript compiler required to load ${fsPath}`);
          }
          const out = tsCompiler.transpileModule(raw, {
            fileName: fsPath,
            compilerOptions: {
              module: tsCompiler.ModuleKind.ESNext,
              target: tsCompiler.ScriptTarget.ES2022,
              jsx: tsCompiler.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
      return nextLoad(url, context);
    },
  });
}

// ---------------------------------------------------------------------------
// Production Module Imports
// ---------------------------------------------------------------------------

import type {
  Agent,
  AgentModelOption,
  AgentTodoItem,
  AgentTodoList,
  ConvEvent,
} from "../../packages/protocol/src/index.ts";
import type { SplitDirection, SplitNode } from "../../apps/desktop/src/shell/splitTree.ts";

const { HARNESS_REGISTRY, compareConvEvents } = await import("@herdr-pocket/protocol");
const { parseTerminalModelAndThinking } = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages/protocol/src/modelsMeta.ts")).href
);
const {
  TODO_PROJECTION_MAX_ITEMS,
  TodoProjection,
  extractTodoListFromEvents,
  isAntigravityHarness,
  summarizeTodoItems,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages/protocol/src/todoProjection.ts")).href
);
const {
  ObservedModels,
  preserveProviderQualifiedModel,
  reconcilePostSwitchObservedModel,
  sameModelLeaf,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/observedModels.ts")).href
);
const { isPureOscTitleChunk } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/hostd/src/host.ts")).href
);
const {
  clientFallbackTodoStore,
  publishClientFallbackTodoList,
  reconcileAgentTodoList,
  resetFloatingDockForTest,
  selectClientFallbackTodoForAgent,
  syncClientFallbackTodoScope,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/lib/floatingDock.ts")).href
);
const { extractClientFallbackTodoList } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/components/ChatRuntimePinBar.tsx")).href
);
const {
  computeSplitLayout,
  equalizeSplitWeights,
  findLeaf,
  findPaneInDirection,
  insertSplitLeaf,
  listLeaves,
  moveSplitLeaf,
  normalizeSplitNode,
  rebalanceSplitNode,
  removeSplitLeaf,
  resizeSplitPair,
  swapSplitLeaves,
  updateLeafContent,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/shell/splitTree.ts")).href
);
const {
  MAX_LINUX_WEBKIT_WEBGL_POOL,
  MAX_WEBGL_POOL,
  acquireWebglSlot,
  getActiveWebglPoolCount,
  isLinuxWebKitUserAgent,
  markWebglSlotInactive,
  releaseInactiveWebglOnHide,
  releaseWebglSlot,
  resetWebglPoolForTest,
  resolveIdleWarmWebglCap,
  resolveWebglPoolLimit,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/lib/terminalWebglPool.ts")).href
);
const {
  MAX_HOT_MOUNTED_AGENT_TABS,
  MAX_HOT_MOUNTED_NON_AGENT_TABS,
  MAX_LINUX_WEBKIT_HOT_AGENT_TABS,
  MEMORY_PRESSURE_HOT_AGENT_TABS,
  resolveHotAgentTabCap,
  selectHotMountedTabIds,
} = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/desktop/src/shell/ShellWork.tsx")).href
);

// ---------------------------------------------------------------------------
// 1. Exported Deterministic Seeded PRNG (Mulberry32) + 1-Minimal Shrinker
// ---------------------------------------------------------------------------

/**
 * Deterministic 32-bit Mulberry32 PRNG yielding uniform floats in `[0, 1)`.
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Automatic delta-debugging (`ddmin`) 1-minimal counterexample shrinker.
 *
 * Given an action trace where `fails(actions)` returns a non-null invariant violation
 * reason, deterministically shrinks the trace to a minimal failing subsequence where
 * removing any single action causes `fails(...)` to return `null`.
 */
export function shrinkCounterexample<Action>(
  actions: readonly Action[],
  fails: (seq: readonly Action[]) => string | null,
): readonly Action[] {
  if (actions.length === 0) return [];
  if (fails(actions) === null) return actions;
  if (fails([]) !== null) return [];

  let current: Action[] = [...actions];
  let granularity = 2;

  while (current.length >= 2) {
    const chunkSize = Math.ceil(current.length / granularity);
    let reduced = false;

    // Try reducing directly to one failing chunk.
    for (let i = 0; i < current.length; i += chunkSize) {
      const chunk = current.slice(i, i + chunkSize);
      if (chunk.length > 0 && chunk.length < current.length && fails(chunk) !== null) {
        current = chunk;
        granularity = 2;
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    // Try removing one chunk (complement).
    for (let i = 0; i < current.length; i += chunkSize) {
      const complement = current.slice(0, i).concat(current.slice(i + chunkSize));
      if (complement.length > 0 && complement.length < current.length && fails(complement) !== null) {
        current = complement;
        granularity = Math.max(granularity - 1, 2);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;

    if (granularity < current.length) {
      granularity = Math.min(current.length, granularity * 2);
    } else {
      break;
    }
  }

  // Final strict 1-minimal fixpoint pass.
  let changed = true;
  while (changed && current.length > 1) {
    changed = false;
    for (let i = 0; i < current.length; i += 1) {
      const without = current.slice(0, i).concat(current.slice(i + 1));
      if (fails(without) !== null) {
        current = without;
        changed = true;
        break;
      }
    }
  }

  return current;
}

// ---------------------------------------------------------------------------
// Chaos Configuration & Helpers
// ---------------------------------------------------------------------------

const DEFAULT_SEEDS = [40, 1337, 20261210, 99991] as const;

const DEFAULT_STEPS_BY_ENGINE = {
  models: 800,
  todos: 900,
  layoutPool: 800,
  osc: 500,
} as const;

const DEFAULT_TOTAL_STEPS_PER_SEED =
  DEFAULT_STEPS_BY_ENGINE.models +
  DEFAULT_STEPS_BY_ENGINE.todos +
  DEFAULT_STEPS_BY_ENGINE.layoutPool +
  DEFAULT_STEPS_BY_ENGINE.osc;

function resolveChaosSeeds(): number[] {
  const raw = (process.env.CHAOS_SEED ?? process.env.SIM_SEED ?? "").trim();
  if (!raw) return [...DEFAULT_SEEDS];
  const parsed = raw
    .split(/[,\s]+/)
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n))
    .map((n) => n >>> 0);
  return parsed.length > 0 ? parsed : [...DEFAULT_SEEDS];
}

function resolveEngineStepsPerSeed(engine: keyof typeof DEFAULT_STEPS_BY_ENGINE, seedCount: number): number {
  const rawTotal = (process.env.CHAOS_STEPS ?? "").trim();
  if (!rawTotal) return DEFAULT_STEPS_BY_ENGINE[engine];
  const targetTotal = Number.parseInt(rawTotal, 10);
  if (!Number.isFinite(targetTotal) || targetTotal <= 0) return DEFAULT_STEPS_BY_ENGINE[engine];
  const weight = DEFAULT_STEPS_BY_ENGINE[engine] / DEFAULT_TOTAL_STEPS_PER_SEED;
  return Math.max(100, Math.ceil((targetTotal * weight) / Math.max(1, seedCount)));
}

function randInt(rng: () => number, minInclusive: number, maxExclusive: number): number {
  return minInclusive + Math.floor(rng() * (maxExclusive - minInclusive));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[randInt(rng, 0, items.length)]!;
}

function assertChaosTracePasses<Action>(
  suite: string,
  seed: number,
  actions: readonly Action[],
  evaluate: (seq: readonly Action[]) => string | null,
): void {
  const reason = evaluate(actions);
  if (reason !== null) {
    const minimalSteps = shrinkCounterexample(actions, evaluate);
    const minimalReason = evaluate(minimalSteps) ?? reason;
    assert.fail(
      `${suite} invariant violated!\n` +
        JSON.stringify(
          {
            seed,
            reason: minimalReason,
            originalStepCount: actions.length,
            minimalStepCount: minimalSteps.length,
            minimalSteps,
          },
          null,
          2,
        ),
    );
  }
}

// ---------------------------------------------------------------------------
// 2. Engine A — Model Status Parsing + ObservedModels Oracle
// ---------------------------------------------------------------------------

const BRAILLE_SPINNERS = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ELAPSED_TIMERS = ["45s", "3m", "3h", "1h20m", "12m30s", "2d4h", "500ms", "9m"] as const;
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const GAUGE_BARS = [
  "▶──45%──┃──1M ×1─",
  "▶──12%──┃──200k ×1─",
  "▸━━78%━━│━━512k ×2━",
  "▶──3%──┃──1M─",
] as const;

interface ModelFixture {
  readonly provider: string;
  readonly slug: string;
  readonly qualified: string;
  readonly display: string;
}

const MODEL_FIXTURES: readonly ModelFixture[] = [
  { provider: "zz-local", slug: "gemini-4-argon", qualified: "zz-local/gemini-4-argon", display: "Gemini 4 Argon" },
  { provider: "acme", slug: "claude-opus-5-5", qualified: "acme/claude-opus-5-5", display: "Claude Opus 5.5" },
  { provider: "openai", slug: "gpt-6.2-codex", qualified: "openai/gpt-6.2-codex", display: "GPT-6.2-Codex" },
  { provider: "google", slug: "gemini-3.5-flash", qualified: "google/gemini-3.5-flash", display: "Gemini 3.5 Flash" },
  { provider: "deepseek", slug: "deepseek-reasoner", qualified: "deepseek/deepseek-reasoner", display: "DeepSeek Reasoner" },
  { provider: "anthropic", slug: "claude-sonnet-4-6", qualified: "anthropic/claude-sonnet-4-6", display: "Claude Sonnet 4.6" },
];

const SHARED_MODEL_CATALOG: readonly AgentModelOption[] = MODEL_FIXTURES.map((m) => ({
  id: m.qualified,
  label: m.display,
  source: "config",
}));

const ELAPSED_LEAK_RE = /(?:^|\/)(?:\d+(?:\.\d+)?[dhms])+(?:$|-)/i;
const DECOR_GLYPH_LEAK_RE = /[\u2800-\u28FF\u2B21\u2B22\u25C9▶▸┃─━π]/;

type ModelChaosAction =
  | {
      kind: "switch_harness";
      harness: string;
      rawModelIdx: number;
      rawThinking?: string;
    }
  | {
      kind: "parse_footer_and_observe";
      harness: string;
      footerVariant: "omp_active" | "omp_idle" | "antigravity" | "claude_bracket" | "claude_gateway" | "codex_bar" | "codex_changed" | "codex_prompt_veto" | "opencode" | "generic";
      fixtureIdx: number;
      spinner: string;
      timer: string;
      effort?: string;
      gauge: string;
      withCatalog: boolean;
      useBareInFooter: boolean;
    }
  | {
      kind: "observe_qualified";
      fixtureIdx: number;
      thinking?: string;
    }
  | {
      kind: "observe_bare";
      fixtureIdx: number;
      thinking?: string;
    }
  | {
      kind: "observe_stale_version";
      fixtureIdx: number;
      thinking?: string;
    }
  | {
      kind: "project_meta";
      mode: "tick_only" | "bare_same_leaf" | "qualified_same_leaf" | "real_model_switch" | "thinking_update" | "pid_restart";
      fixtureIdx: number;
      thinking?: string;
    }
  | {
      kind: "invalidate";
    }
  | {
      kind: "reconcile_post_switch";
      scenario: "bare_confirms_requested" | "stale_previous_model_echo" | "stale_previous_thinking_echo" | "new_model_and_thinking";
      requestedIdx: number;
      previousIdx: number;
      requestedThinking?: string;
      previousThinking?: string;
    };

function buildFooterScreen(action: Extract<ModelChaosAction, { kind: "parse_footer_and_observe" }>): string {
  const fix = MODEL_FIXTURES[action.fixtureIdx]!;
  const modelToken = action.useBareInFooter ? fix.slug : fix.qualified;
  const eff = action.effort;

  switch (action.footerVariant) {
    case "omp_active": {
      const effSeg = eff ? ` · ◉ ${eff}` : "";
      return [
        "│ Working on request...",
        `╰──────────────────────────────────────────`,
        `${action.spinner} ${action.timer} > ⬢ ${modelToken}${effSeg}  ${action.gauge}`,
      ].join("\n");
    }
    case "omp_idle": {
      const effSeg = eff ? ` · ◉ ${eff}` : "";
      return [
        "│ > ",
        `╰──────────────────────────────────────────`,
        `π > ⬢ ${modelToken}${effSeg}  ${action.gauge}`,
      ].join("\n");
    }
    case "antigravity": {
      const effSeg = eff ? ` · ${eff}` : "";
      return `Planning · ${fix.display}${effSeg} · ${action.timer} · 18%`;
    }
    case "claude_bracket": {
      const bracketInner = eff ? `${fix.display} | ${eff}` : fix.display;
      const lines = [
        `[${bracketInner}] · 1 CLAUDE.md · 4 MCPs · ctx 24%`,
      ];
      if (eff) lines.push(`◉ ${eff} · /effort`);
      return lines.join("\n");
    }
    case "claude_gateway": {
      const effSeg = eff ? ` · effort: ${eff}` : "";
      return `${fix.slug}[1m] · ctx 31%${effSeg}`;
    }
    case "codex_bar": {
      const effSeg = eff ? ` ${eff}` : "";
      return `  ${fix.display}${effSeg} · ~/workspace/demo · ${action.timer}`;
    }
    case "codex_changed": {
      const effSeg = eff ? ` ${eff}` : "";
      return `• Model changed to ${fix.slug}${effSeg}`;
    }
    case "codex_prompt_veto": {
      return `› Ask Codex to do anything\n  ← for agents · ${action.timer}`;
    }
    case "opencode": {
      return `┃  Build · ${fix.display} Acme\n  ~/workspace/demo:main`;
    }
    case "generic": {
      const effSeg = eff ? ` · ◉ ${eff}` : "";
      return `${action.spinner} ${action.timer} > ⬢ ${modelToken}${effSeg}  ${action.gauge}`;
    }
  }
}

function generateModelChaosActions(seed: number, count: number): ModelChaosAction[] {
  const rng = createSeededRng(seed);
  const allHarnesses = HARNESS_REGISTRY.map((h) => h.id);
  const actions: ModelChaosAction[] = [];

  // Guarantee every single harness in HARNESS_REGISTRY is visited at least once.
  for (let i = 0; i < allHarnesses.length; i += 1) {
    const h = allHarnesses[i]!;
    const fixtureIdx = i % MODEL_FIXTURES.length;
    actions.push({
      kind: "switch_harness",
      harness: h,
      rawModelIdx: fixtureIdx,
      rawThinking: pick(rng, EFFORT_LEVELS),
    });
    actions.push({
      kind: "parse_footer_and_observe",
      harness: h,
      footerVariant:
        h === "omp" || h === "pi"
          ? i % 2 === 0
            ? "omp_active"
            : "omp_idle"
          : h === "antigravity"
            ? "antigravity"
            : h === "claude"
              ? "claude_bracket"
              : h === "codex"
                ? "codex_bar"
                : h === "opencode"
                  ? "opencode"
                  : "generic",
      fixtureIdx,
      spinner: pick(rng, BRAILLE_SPINNERS),
      timer: pick(rng, ELAPSED_TIMERS),
      effort: pick(rng, EFFORT_LEVELS),
      gauge: pick(rng, GAUGE_BARS),
      withCatalog: i % 2 === 0,
      useBareInFooter: true,
    });
  }

  let currentHarness: string = "omp";
  const footerVariants: Array<Extract<ModelChaosAction, { kind: "parse_footer_and_observe" }>["footerVariant"]> = [
    "omp_active",
    "omp_idle",
    "antigravity",
    "claude_bracket",
    "claude_gateway",
    "codex_bar",
    "codex_changed",
    "codex_prompt_veto",
    "opencode",
    "generic",
  ];

  while (actions.length < count) {
    const roll = rng();
    if (roll < 0.08) {
      currentHarness = pick(rng, allHarnesses);
      actions.push({
        kind: "switch_harness",
        harness: currentHarness,
        rawModelIdx: randInt(rng, 0, MODEL_FIXTURES.length),
        rawThinking: rng() < 0.7 ? pick(rng, EFFORT_LEVELS) : undefined,
      });
    } else if (roll < 0.42) {
      const variant =
        currentHarness === "omp" || currentHarness === "pi"
          ? rng() < 0.65
            ? "omp_active"
            : "omp_idle"
          : currentHarness === "antigravity"
            ? "antigravity"
            : currentHarness === "claude"
              ? rng() < 0.5
                ? "claude_bracket"
                : "claude_gateway"
              : currentHarness === "codex"
                ? pick(rng, ["codex_bar", "codex_changed", "codex_prompt_veto"] as const)
                : currentHarness === "opencode"
                  ? "opencode"
                  : pick(rng, footerVariants);
      actions.push({
        kind: "parse_footer_and_observe",
        harness: currentHarness,
        footerVariant: variant,
        fixtureIdx: randInt(rng, 0, MODEL_FIXTURES.length),
        spinner: pick(rng, BRAILLE_SPINNERS),
        timer: pick(rng, ELAPSED_TIMERS),
        effort: rng() < 0.75 ? pick(rng, EFFORT_LEVELS) : undefined,
        gauge: pick(rng, GAUGE_BARS),
        withCatalog: rng() < 0.55,
        useBareInFooter: rng() < 0.75,
      });
    } else if (roll < 0.56) {
      actions.push({
        kind: "observe_qualified",
        fixtureIdx: randInt(rng, 0, MODEL_FIXTURES.length),
        thinking: rng() < 0.8 ? pick(rng, EFFORT_LEVELS) : undefined,
      });
    } else if (roll < 0.70) {
      actions.push({
        kind: "observe_bare",
        fixtureIdx: randInt(rng, 0, MODEL_FIXTURES.length),
        thinking: rng() < 0.35 ? pick(rng, EFFORT_LEVELS) : undefined,
      });
    } else if (roll < 0.76) {
      actions.push({
        kind: "observe_stale_version",
        fixtureIdx: randInt(rng, 0, MODEL_FIXTURES.length),
        thinking: pick(rng, EFFORT_LEVELS),
      });
    } else if (roll < 0.88) {
      actions.push({
        kind: "project_meta",
        mode: pick(rng, [
          "tick_only",
          "bare_same_leaf",
          "qualified_same_leaf",
          "real_model_switch",
          "thinking_update",
          "pid_restart",
        ] as const),
        fixtureIdx: randInt(rng, 0, MODEL_FIXTURES.length),
        thinking: pick(rng, EFFORT_LEVELS),
      });
    } else if (roll < 0.92) {
      actions.push({ kind: "invalidate" });
    } else {
      const requestedIdx = randInt(rng, 0, MODEL_FIXTURES.length);
      const previousIdx = (requestedIdx + 1 + randInt(rng, 0, MODEL_FIXTURES.length - 1)) % MODEL_FIXTURES.length;
      actions.push({
        kind: "reconcile_post_switch",
        scenario: pick(rng, [
          "bare_confirms_requested",
          "stale_previous_model_echo",
          "stale_previous_thinking_echo",
          "new_model_and_thinking",
        ] as const),
        requestedIdx,
        previousIdx,
        requestedThinking: pick(rng, EFFORT_LEVELS),
        previousThinking: pick(rng, EFFORT_LEVELS),
      });
    }
  }

  return actions;
}

function makeChaosAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev-box/hc:t1",
    deviceId: "dev-box",
    source: "hc",
    localId: "t1",
    harness: "omp",
    status: "idle",
    programPid: 4201,
    sessionKey: "omp:s1",
    model: MODEL_FIXTURES[0]!.qualified,
    thinkingLevel: "high",
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function evaluateModelChaos(actions: readonly ModelChaosAction[]): string | null {
  const obs = new ObservedModels();
  let pid = 4201;
  let tick = 1_700_000_000_000;
  let agent: Agent = makeChaosAgent({ programPid: pid, updatedAt: tick });
  obs.project(agent);

  for (let step = 0; step < actions.length; step += 1) {
    const act = actions[step]!;
    tick += 250;

    switch (act.kind) {
      case "switch_harness": {
        pid += 1;
        const fix = MODEL_FIXTURES[act.rawModelIdx]!;
        agent = makeChaosAgent({
          harness: act.harness,
          programPid: pid,
          sessionKey: `${act.harness}:s-${pid}`,
          model: fix.qualified,
          thinkingLevel: act.rawThinking,
          updatedAt: tick,
        });
        const projected = obs.project(agent);
        if (projected.model !== fix.qualified) {
          return `step=${step}: fresh harness ${act.harness} did not preserve raw model ${fix.qualified} (got ${projected.model})`;
        }
        break;
      }

      case "parse_footer_and_observe": {
        const screen = buildFooterScreen(act);
        const catalog = act.withCatalog ? SHARED_MODEL_CATALOG : undefined;
        const parsed = parseTerminalModelAndThinking(act.harness, screen, catalog);

        if (act.footerVariant === "codex_prompt_veto" && act.harness === "codex") {
          if (parsed.currentModel) {
            return `step=${step}: codex prompt placeholder leaked into currentModel=${parsed.currentModel}`;
          }
          break;
        }

        if (parsed.currentModel) {
          if (ELAPSED_LEAK_RE.test(parsed.currentModel)) {
            return `step=${step}: elapsed timer leaked into currentModel="${parsed.currentModel}" for harness=${act.harness} screen=${JSON.stringify(screen)}`;
          }
          if (DECOR_GLYPH_LEAK_RE.test(parsed.currentModel)) {
            return `step=${step}: decor/spinner/gauge glyph leaked into currentModel="${parsed.currentModel}" for harness=${act.harness}`;
          }
        }

        // Verify OMP/Pi active & idle footers always recover the exact model leaf and never leak timers.
        if ((act.harness === "omp" || act.harness === "pi") && (act.footerVariant === "omp_active" || act.footerVariant === "omp_idle")) {
          const fix = MODEL_FIXTURES[act.fixtureIdx]!;
          if (!parsed.currentModel) {
            return `step=${step}: OMP footer failed to parse any model (expected ${fix.slug}) from ${JSON.stringify(screen)}`;
          }
          if (act.withCatalog && parsed.currentModel !== fix.qualified) {
            return `step=${step}: OMP catalog scan did not resolve qualified ID ${fix.qualified} (got ${parsed.currentModel})`;
          }
          if (act.useBareInFooter && !sameModelLeaf(parsed.currentModel, fix.qualified)) {
            return `step=${step}: OMP bare footer failed to parse model leaf ${fix.slug} (got ${JSON.stringify(parsed)}) from ${JSON.stringify(screen)}`;
          }
          if (act.effort && parsed.currentThinking !== act.effort) {
            return `step=${step}: OMP footer lost effort=${act.effort} (got ${parsed.currentThinking}) from ${JSON.stringify(screen)}`;
          }
        }

        const beforeModel = obs.project(agent).model;
        const beforeThinking = obs.project(agent).thinkingLevel;
        obs.observe(agent, parsed);
        const after = obs.project(agent);

        // Oracle: provider-qualified model MUST NEVER be stripped to bare leaf by same-leaf bare observation.
        if (
          beforeModel?.includes("/") &&
          parsed.currentModel &&
          !parsed.currentModel.includes("/") &&
          sameModelLeaf(parsed.currentModel, beforeModel)
        ) {
          if (after.model !== beforeModel) {
            return `step=${step}: bare scan stripped provider-qualified model ${beforeModel} -> ${after.model}`;
          }
          if (!parsed.currentThinking && beforeThinking && after.thinkingLevel !== beforeThinking) {
            return `step=${step}: identical-model bare scan wiped currentThinking ${beforeThinking} -> ${after.thinkingLevel}`;
          }
        }
        break;
      }

      case "observe_qualified": {
        const fix = MODEL_FIXTURES[act.fixtureIdx]!;
        obs.observe(agent, {
          currentModel: fix.qualified,
          ...(act.thinking ? { currentThinking: act.thinking } : {}),
        });
        const projected = obs.project(agent);
        if (projected.model !== fix.qualified) {
          return `step=${step}: observe_qualified failed to project ${fix.qualified} (got ${projected.model})`;
        }
        if (act.thinking && projected.thinkingLevel !== act.thinking) {
          return `step=${step}: observe_qualified failed to project thinking=${act.thinking} (got ${projected.thinkingLevel})`;
        }
        break;
      }

      case "observe_bare": {
        const fix = MODEL_FIXTURES[act.fixtureIdx]!;
        const before = obs.project(agent);
        const beforeScreen = obs.selection(agent);
        const preserved = preserveProviderQualifiedModel(fix.slug, before.model);
        if (before.model?.includes("/") && sameModelLeaf(fix.slug, before.model) && preserved !== before.model) {
          return `step=${step}: preserveProviderQualifiedModel stripped ${before.model} on bare ${fix.slug} -> ${preserved}`;
        }

        obs.observe(agent, {
          currentModel: fix.slug,
          ...(act.thinking ? { currentThinking: act.thinking } : {}),
        });
        const after = obs.project(agent);

        if (before.model?.includes("/") && sameModelLeaf(fix.slug, before.model)) {
          if (after.model !== before.model) {
            return `step=${step}: bare observe(${fix.slug}) stripped provider prefix ${before.model} -> ${after.model}`;
          }
          if (!act.thinking && beforeScreen?.currentThinking && after.thinkingLevel !== beforeScreen.currentThinking) {
            return `step=${step}: bare same-leaf observe wiped thinking ${beforeScreen.currentThinking} -> ${after.thinkingLevel}`;
          }
        }
        break;
      }

      case "observe_stale_version": {
        const staleVer = obs.version(agent);
        obs.invalidate(agent);
        const before = obs.project(agent);
        const fix = MODEL_FIXTURES[act.fixtureIdx]!;
        const accepted = obs.observe(
          agent,
          { currentModel: fix.qualified, ...(act.thinking ? { currentThinking: act.thinking } : {}) },
          staleVer,
        );
        if (accepted) {
          return `step=${step}: stale generation token was accepted after invalidate()`;
        }
        const after = obs.project(agent);
        if (after.model !== before.model || after.thinkingLevel !== before.thinkingLevel) {
          return `step=${step}: rejected stale observe mutated projected state`;
        }
        break;
      }

      case "project_meta": {
        const fix = MODEL_FIXTURES[act.fixtureIdx]!;
        const before = obs.project(agent);
        if (act.mode === "tick_only") {
          agent = { ...agent, updatedAt: tick };
          const after = obs.project(agent);
          if (after.model !== before.model || after.thinkingLevel !== before.thinkingLevel) {
            return `step=${step}: tick_only project altered model/thinking (${before.model}/${before.thinkingLevel} -> ${after.model}/${after.thinkingLevel})`;
          }
        } else if (act.mode === "bare_same_leaf") {
          const leaf = (before.model ?? fix.qualified).split("/").pop()!;
          agent = { ...agent, model: leaf, updatedAt: tick };
          const after = obs.project(agent);
          if (before.model?.includes("/") && obs.selection(agent)?.currentModel?.includes("/") && after.model !== before.model) {
            return `step=${step}: bare raw metadata stripped qualified screen model ${before.model} -> ${after.model}`;
          }
        } else if (act.mode === "qualified_same_leaf") {
          const curLeaf = (before.model ?? fix.qualified).split("/").pop()!;
          const matchingFix = MODEL_FIXTURES.find((m) => sameModelLeaf(m.slug, curLeaf)) ?? fix;
          agent = { ...agent, model: matchingFix.qualified, updatedAt: tick };
          const after = obs.project(agent);
          if (!after.model?.includes("/") && sameModelLeaf(after.model, matchingFix.qualified)) {
            return `step=${step}: qualified raw metadata failed to upgrade bare model -> ${matchingFix.qualified} (got ${after.model})`;
          }
        } else if (act.mode === "real_model_switch") {
          const nextFix =
            MODEL_FIXTURES.find(
              (m) => !sameModelLeaf(m.qualified, before.model) && !sameModelLeaf(m.qualified, agent.model),
            ) ?? fix;
          agent = { ...agent, model: nextFix.qualified, updatedAt: tick };
          const after = obs.project(agent);
          if (after.model !== nextFix.qualified) {
            return `step=${step}: real raw model switch did not replace screen override (expected ${nextFix.qualified}, got ${after.model})`;
          }
        } else if (act.mode === "thinking_update") {
          const nextThinking =
            act.thinking && act.thinking !== agent.thinkingLevel
              ? act.thinking
              : agent.thinkingLevel === "high"
                ? "medium"
                : "high";
          agent = { ...agent, thinkingLevel: nextThinking, updatedAt: tick };
          const after = obs.project(agent);
          if (after.thinkingLevel !== nextThinking) {
            return `step=${step}: raw thinking update did not propagate (expected ${nextThinking}, got ${after.thinkingLevel})`;
          }
        } else if (act.mode === "pid_restart") {
          pid += 1;
          agent = { ...agent, programPid: pid, model: fix.qualified, thinkingLevel: act.thinking, updatedAt: tick };
          const after = obs.project(agent);
          if (after.model !== fix.qualified) {
            return `step=${step}: pid_restart carried stale model override (expected ${fix.qualified}, got ${after.model})`;
          }
        }
        break;
      }

      case "invalidate": {
        const prev = obs.version(agent);
        obs.invalidate(agent);
        const next = obs.version(agent);
        if (prev && prev === next) {
          return `step=${step}: invalidate() did not advance generation symbol`;
        }
        break;
      }

      case "reconcile_post_switch": {
        const reqFix = MODEL_FIXTURES[act.requestedIdx]!;
        const prevFix = MODEL_FIXTURES[act.previousIdx]!;
        const reqThink = act.requestedThinking ?? "high";
        const prevThink =
          act.previousThinking === reqThink
            ? reqThink === "low"
              ? "high"
              : "low"
            : (act.previousThinking ?? (reqThink === "low" ? "high" : "low"));

        if (act.scenario === "bare_confirms_requested") {
          const rec = reconcilePostSwitchObservedModel({
            observed: { currentModel: reqFix.slug, currentThinking: reqThink },
            requestedModel: reqFix.qualified,
            requestedThinking: reqThink,
            previousModel: prevFix.qualified,
            previousThinking: prevThink,
          });
          if (rec.currentModel !== reqFix.qualified) {
            return `step=${step}: reconcilePostSwitch failed to upgrade bare ${reqFix.slug} -> ${reqFix.qualified} (got ${rec.currentModel})`;
          }
          if (rec.currentThinking !== reqThink) {
            return `step=${step}: reconcilePostSwitch dropped confirmed thinking ${reqThink} (got ${rec.currentThinking})`;
          }
        } else if (act.scenario === "stale_previous_model_echo") {
          const rec = reconcilePostSwitchObservedModel({
            observed: { currentModel: prevFix.slug, currentThinking: prevThink },
            requestedModel: reqFix.qualified,
            requestedThinking: reqThink,
            previousModel: prevFix.qualified,
            previousThinking: prevThink,
          });
          if (rec.currentModel !== undefined) {
            return `step=${step}: reconcilePostSwitch leaked stale pre-switch model ${rec.currentModel} instead of dropping it`;
          }
          if (rec.currentThinking !== undefined) {
            return `step=${step}: reconcilePostSwitch leaked stale pre-switch thinking ${rec.currentThinking} instead of dropping it`;
          }
        } else if (act.scenario === "stale_previous_thinking_echo") {
          const rec = reconcilePostSwitchObservedModel({
            observed: { currentModel: reqFix.slug, currentThinking: prevThink },
            requestedModel: reqFix.qualified,
            requestedThinking: reqThink,
            previousModel: reqFix.qualified,
            previousThinking: prevThink,
          });
          if (rec.currentModel !== reqFix.qualified) {
            return `step=${step}: reconcilePostSwitch lost same-model qualification ${reqFix.qualified} (got ${rec.currentModel})`;
          }
          if (rec.currentThinking !== undefined) {
            return `step=${step}: reconcilePostSwitch leaked stale thinking ${rec.currentThinking} on same-model thinking switch`;
          }
        } else {
          const rec = reconcilePostSwitchObservedModel({
            observed: { currentModel: reqFix.qualified, currentThinking: reqThink },
            requestedModel: reqFix.qualified,
            requestedThinking: reqThink,
            previousModel: prevFix.qualified,
            previousThinking: prevThink,
          });
          if (rec.currentModel !== reqFix.qualified || rec.currentThinking !== reqThink) {
            return `step=${step}: reconcilePostSwitch corrupted confirmed switch (${JSON.stringify(rec)})`;
          }
        }
        break;
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 3. Engine B — Cross-Harness Unified TodoProjection + Reconcile Oracle
// ---------------------------------------------------------------------------

const PRIMARY_TODO_HARNESSES = [
  "antigravity",
  "agy",
  "claude-code",
  "claude",
  "codex",
  "omp",
  "pi",
  "opencode",
  "gemini",
  "dsh",
] as const;

const TODO_RAW_STATUSES = [
  "pending",
  "in_progress",
  "working",
  "completed",
  "done",
  "cancelled",
  "skipped",
  "failed",
] as const;

const TASK_TITLES = [
  "Audit protocol contract",
  "Fix WebKit pool eviction",
  "Verify OMP footer parser",
  "Retire stale checklist on checkpoint",
  "Validate split pane weights",
  "Throttle OSC title spinner",
  "Check session isolation",
  "Run deterministic chaos suite",
] as const;

type TodoChaosAction =
  | {
      kind: "snapshot_tool";
      tool: "update_steps" | "TodoWrite" | "update_plan" | "write_todos" | "update_todo_list";
      encoding: "object" | "json_string" | "double_json_string" | "markdown";
      items: ReadonlyArray<{ content: string; status: string }>;
    }
  | {
      kind: "empty_clear";
      tool: "update_steps" | "TodoWrite" | "update_plan";
    }
  | {
      kind: "task_create_and_result";
      explicitId?: string;
      resultId: string;
      content: string;
      status?: string;
      isError: boolean;
      resultFormat: "hash" | "json";
    }
  | {
      kind: "task_update";
      id: string;
      content?: string;
      status: string;
      deleteTask: boolean;
    }
  | {
      kind: "omp_todo";
      op: "init" | "append" | "start" | "done" | "drop" | "rm" | "clear" | "view" | "update";
      items?: ReadonlyArray<{ id?: string; content: string; status?: string }>;
      target?: string;
      updateContent?: string;
    }
  | {
      kind: "turn_boundary";
      boundaryKind: "user_message" | "compact" | "compact_boundary" | "checkpoint";
    }
  | {
      kind: "reconnect_stale_replay";
      replayKind: "older_pos" | "duplicate_id" | "foreign_session" | "partial" | "truncated";
    }
  | {
      kind: "session_reset";
      nextHarness: string;
    };

function generateTodoChaosActions(seed: number, count: number): TodoChaosAction[] {
  const rng = createSeededRng(seed);
  const allHarnesses = [
    ...PRIMARY_TODO_HARNESSES,
    ...HARNESS_REGISTRY.map((h) => h.id),
  ];
  const actions: TodoChaosAction[] = [];
  let nextResultNum = 100;
  const knownIds: string[] = ["1", "2", "3"];

  const makeItems = (n: number) =>
    Array.from({ length: n }, () => ({
      content: `${pick(rng, TASK_TITLES)} #${randInt(rng, 1, 99)}`,
      status: pick(rng, TODO_RAW_STATUSES),
    }));

  while (actions.length < count) {
    const roll = rng();
    if (roll < 0.09) {
      actions.push({
        kind: "session_reset",
        nextHarness:
          rng() < 0.65
            ? pick(rng, PRIMARY_TODO_HARNESSES)
            : pick(rng, allHarnesses),
      });
    } else if (roll < 0.31) {
      const tool = pick(rng, [
        "update_steps",
        "TodoWrite",
        "update_plan",
        "write_todos",
        "update_todo_list",
      ] as const);
      const encoding =
        tool === "update_todo_list"
          ? pick(rng, ["object", "json_string", "markdown"] as const)
          : pick(rng, ["object", "json_string", "double_json_string"] as const);
      actions.push({
        kind: "snapshot_tool",
        tool,
        encoding,
        items: makeItems(randInt(rng, 1, 7)),
      });
    } else if (roll < 0.39) {
      actions.push({
        kind: "empty_clear",
        tool: pick(rng, ["update_steps", "TodoWrite", "update_plan"] as const),
      });
    } else if (roll < 0.54) {
      nextResultNum += 1;
      const resultId = String(nextResultNum);
      const explicitId = rng() < 0.35 ? `exp-${nextResultNum}` : undefined;
      knownIds.push(explicitId ?? resultId);
      actions.push({
        kind: "task_create_and_result",
        explicitId,
        resultId,
        content: `${pick(rng, TASK_TITLES)} #${nextResultNum}`,
        status: rng() < 0.5 ? pick(rng, TODO_RAW_STATUSES) : undefined,
        isError: rng() < 0.15,
        resultFormat: rng() < 0.5 ? "hash" : "json",
      });
    } else if (roll < 0.66) {
      const targetId = knownIds.length > 0 ? pick(rng, knownIds) : "1";
      const deleteTask = rng() < 0.3;
      actions.push({
        kind: "task_update",
        id: targetId,
        content: rng() < 0.6 ? `${pick(rng, TASK_TITLES)} updated` : undefined,
        status: deleteTask ? "deleted" : pick(rng, TODO_RAW_STATUSES),
        deleteTask,
      });
    } else if (roll < 0.84) {
      const op = pick(rng, [
        "init",
        "append",
        "start",
        "done",
        "drop",
        "rm",
        "clear",
        "view",
        "update",
      ] as const);
      if (op === "init" || op === "append") {
        actions.push({
          kind: "omp_todo",
          op,
          items: makeItems(randInt(rng, 1, 5)).map((it, idx) => ({
            id: op === "init" ? String(idx + 1) : undefined,
            content: it.content,
            status: it.status,
          })),
        });
      } else if (op === "clear" || op === "view") {
        actions.push({ kind: "omp_todo", op });
      } else {
        actions.push({
          kind: "omp_todo",
          op,
          target: pick(rng, ["1", "2", "3", "4", ...(knownIds.slice(-3))]),
          updateContent: op === "update" ? `${pick(rng, TASK_TITLES)} (omp)` : undefined,
        });
      }
    } else if (roll < 0.93) {
      actions.push({
        kind: "turn_boundary",
        boundaryKind: pick(rng, ["user_message", "compact", "compact_boundary", "checkpoint"] as const),
      });
    } else {
      actions.push({
        kind: "reconnect_stale_replay",
        replayKind: pick(rng, ["older_pos", "duplicate_id", "foreign_session", "partial", "truncated"] as const),
      });
    }
  }

  return actions;
}

function checkTodoSummaryInvariant(list: AgentTodoList | null | undefined, label: string, step: number): string | null {
  if (!list) return null;
  const { items, summary } = list;
  if (summary.total !== items.length) {
    return `step=${step} (${label}): summary.total=${summary.total} !== items.length=${items.length}`;
  }
  if (summary.completed < 0 || summary.inProgress < 0 || summary.pending < 0) {
    return `step=${step} (${label}): negative summary count ${JSON.stringify(summary)}`;
  }
  if (summary.completed + summary.inProgress + summary.pending > summary.total) {
    return `step=${step} (${label}): summary sum exceeds total ${JSON.stringify(summary)}`;
  }
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let cancelled = 0;
  for (const it of items) {
    if (it.status === "completed") completed += 1;
    else if (it.status === "in_progress") inProgress += 1;
    else if (it.status === "pending") pending += 1;
    else if (it.status === "cancelled") cancelled += 1;
    else return `step=${step} (${label}): invalid status ${String(it.status)}`;
  }
  if (
    completed !== summary.completed ||
    inProgress !== summary.inProgress ||
    pending !== summary.pending ||
    completed + inProgress + pending + cancelled !== items.length
  ) {
    return `step=${step} (${label}): summary mismatch expected={c:${completed},ip:${inProgress},p:${pending},x:${cancelled}} got=${JSON.stringify(summary)}`;
  }
  const recomputed = summarizeTodoItems(items);
  if (
    recomputed.total !== summary.total ||
    recomputed.completed !== summary.completed ||
    recomputed.inProgress !== summary.inProgress ||
    recomputed.pending !== summary.pending
  ) {
    return `step=${step} (${label}): summarizeTodoItems diverged from list.summary`;
  }
  return null;
}

function areItemsAndSummaryEqual(a: AgentTodoList | null | undefined, b: AgentTodoList | null | undefined): boolean {
  const aList = a ?? null;
  const bList = b ?? null;
  if (aList === null && bList === null) return true;
  if (aList === null || bList === null) return false;
  if (
    aList.harness !== bList.harness ||
    aList.summary.total !== bList.summary.total ||
    aList.summary.completed !== bList.summary.completed ||
    aList.summary.inProgress !== bList.summary.inProgress ||
    aList.summary.pending !== bList.summary.pending ||
    aList.items.length !== bList.items.length
  ) {
    return false;
  }
  for (let i = 0; i < aList.items.length; i += 1) {
    const ia = aList.items[i]!;
    const ib = bList.items[i]!;
    if (
      ia.id !== ib.id ||
      ia.content !== ib.content ||
      ia.status !== ib.status ||
      ia.priority !== ib.priority ||
      ia.activeForm !== ib.activeForm
    ) {
      return false;
    }
  }
  return true;
}

function buildSnapshotInput(
  tool: Extract<TodoChaosAction, { kind: "snapshot_tool" }>["tool"],
  encoding: Extract<TodoChaosAction, { kind: "snapshot_tool" }>["encoding"],
  items: ReadonlyArray<{ content: string; status: string }>,
): unknown {
  const field = tool === "update_plan" ? "plan" : tool === "update_steps" ? "steps" : "todos";
  if (encoding === "markdown") {
    const md = items
      .map((it) => {
        const box =
          it.status === "completed" || it.status === "done"
            ? "x"
            : it.status === "in_progress" || it.status === "working"
              ? "/"
              : it.status === "cancelled" || it.status === "skipped" || it.status === "failed"
                ? "!"
                : " ";
        return `- [${box}] ${it.content}`;
      })
      .join("\n");
    return { [field]: md };
  }
  const rows = items.map((it, idx) =>
    tool === "update_plan"
      ? { step: it.content, status: it.status }
      : tool === "update_steps"
        ? { title: it.content, status: it.status }
        : { id: String(idx + 1), content: it.content, status: it.status },
  );
  if (encoding === "json_string") {
    return { [field]: JSON.stringify(rows) };
  }
  if (encoding === "double_json_string") {
    return { [field]: JSON.stringify(JSON.stringify(rows)) };
  }
  return { [field]: rows };
}

function evaluateTodoChaos(actions: readonly TodoChaosAction[]): string | null {
  resetFloatingDockForTest();
  const agentKey = "dev-box/hc:todo-chaos";
  let sessionSeq = 1;
  let harness = "antigravity";
  let session = `${harness}:sess-${sessionSeq}`;
  let proj = new TodoProjection(session, harness, { maxItems: TODO_PROJECTION_MAX_ITEMS });
  let canonicalEvents: ConvEvent[] = [];
  let seq = 0;
  let ts = 1_700_000_000_000;
  let lastNonEmptySnapshot: AgentTodoList | null = null;
  let lastEmittedEvent: ConvEvent | null = null;
  let lastAcceptedEvent: ConvEvent | null = null;

  syncClientFallbackTodoScope(agentKey, session);

  const nextPos = () => {
    seq += 1;
    ts += 100;
    return { pos: String(seq), ts, id: `ev-${sessionSeq}-${seq}` };
  };

  try {
    for (let step = 0; step < actions.length; step += 1) {
      const act = actions[step]!;

      if (act.kind === "session_reset") {
        const oldSession = session;
        const oldHarness = harness;
        const hadPrevTodo = Boolean(proj.list && proj.list.items.length > 0);
        if (hadPrevTodo) {
          publishClientFallbackTodoList(agentKey, proj.list, oldSession);
        }

        sessionSeq += 1;
        harness = act.nextHarness;
        session = `${harness}:sess-${sessionSeq}`;

        // Before syncing scope, querying with the NEW sessionKey MUST isolate and return null!
        const leakedBeforeSync = selectClientFallbackTodoForAgent(
          clientFallbackTodoStore.get(),
          agentKey,
          session,
          { harness },
        );
        if (leakedBeforeSync !== null) {
          return `step=${step}: cross-session fallback leak before sync (${oldSession} -> ${session})`;
        }

        // Shell & exitedToShell isolation MUST always return null.
        const leakedShell = selectClientFallbackTodoForAgent(
          clientFallbackTodoStore.get(),
          agentKey,
          oldSession,
          { harness: oldHarness, isShell: true },
        );
        if (leakedShell !== null) {
          return `step=${step}: fallback todo leaked while isShell=true`;
        }

        syncClientFallbackTodoScope(agentKey, session);
        const leakedAfterSync = selectClientFallbackTodoForAgent(
          clientFallbackTodoStore.get(),
          agentKey,
          session,
          { harness },
        );
        if (leakedAfterSync !== null) {
          return `step=${step}: stale todo survived session_reset sync (${oldSession} -> ${session})`;
        }

        proj = new TodoProjection(session, harness, { maxItems: TODO_PROJECTION_MAX_ITEMS });
        canonicalEvents = [];
        seq = 0;
        lastNonEmptySnapshot = null;
        lastEmittedEvent = null;
        lastAcceptedEvent = null;
        continue;
      }

      if (act.kind === "reconnect_stale_replay") {
        const beforeList = proj.list;
        const beforeGen = proj.generation;
        let staleEv: ConvEvent;
        if (act.replayKind === "older_pos") {
          const acceptedPos = lastAcceptedEvent?.pos ? Number.parseInt(lastAcceptedEvent.pos, 10) : 0;
          if (!lastAcceptedEvent || acceptedPos <= 1) continue;
          const olderSeq = acceptedPos - 1;
          const olderTs = Math.max(1, lastAcceptedEvent.ts - 500);
          staleEv = {
            id: `stale-pos-${step}`,
            session,
            pos: String(olderSeq),
            ts: olderTs,
            kind: "tool_call",
            call_id: `stale-c-${step}`,
            name: "update_steps",
            input: { steps: [{ title: "Zombie resurrected step", status: "in_progress" }] },
          };
        } else if (act.replayKind === "duplicate_id") {
          if (!lastAcceptedEvent) continue;
          staleEv = {
            ...lastAcceptedEvent,
            kind: "tool_call",
            call_id: `dup-${step}`,
            name: "TodoWrite",
            input: { todos: [{ id: "z", content: "Duplicate ID overwrite", status: "in_progress" }] },
          };
        } else if (act.replayKind === "foreign_session") {
          const p = nextPos();
          staleEv = {
            id: p.id,
            session: `${harness}:foreign-other`,
            pos: p.pos,
            ts: p.ts,
            kind: "tool_call",
            call_id: `foreign-${step}`,
            name: "TodoWrite",
            input: { todos: [{ id: "f", content: "Foreign session todo", status: "pending" }] },
          };
        } else if (act.replayKind === "partial") {
          const p = nextPos();
          staleEv = {
            id: p.id,
            session,
            pos: p.pos,
            ts: p.ts,
            partial: true,
            kind: "tool_call",
            call_id: `partial-${step}`,
            name: "TodoWrite",
            input: { todos: [{ id: "p", content: "Partial todo", status: "pending" }] },
          };
        } else {
          const p = nextPos();
          staleEv = {
            id: p.id,
            session,
            pos: p.pos,
            ts: p.ts,
            truncated: true,
            kind: "tool_call",
            call_id: `trunc-${step}`,
            name: "TodoWrite",
            input: { todos: [{ id: "tr", content: "Truncated todo", status: "pending" }] },
          };
        }

        const changed = proj.observe(staleEv);
        if (changed || proj.generation !== beforeGen || proj.list !== beforeList) {
          return `step=${step}: reconnect_stale_replay(${act.replayKind}) mutated TodoProjection!`;
        }
        continue;
      }

      const emitted: ConvEvent[] = [];

      if (act.kind === "snapshot_tool") {
        const p = nextPos();
        emitted.push({
          id: p.id,
          session,
          pos: p.pos,
          ts: p.ts,
          kind: "tool_call",
          call_id: `call-${p.id}`,
          name: act.tool,
          input: buildSnapshotInput(act.tool, act.encoding, act.items),
        });
      } else if (act.kind === "empty_clear") {
        const p = nextPos();
        const field = act.tool === "update_plan" ? "plan" : act.tool === "update_steps" ? "steps" : "todos";
        emitted.push({
          id: p.id,
          session,
          pos: p.pos,
          ts: p.ts,
          kind: "tool_call",
          call_id: `call-${p.id}`,
          name: act.tool,
          input: { [field]: [] },
        });
      } else if (act.kind === "task_create_and_result") {
        const p1 = nextPos();
        const callId = `tc-${p1.id}`;
        emitted.push({
          id: p1.id,
          session,
          pos: p1.pos,
          ts: p1.ts,
          kind: "tool_call",
          call_id: callId,
          name: "TaskCreate",
          input: {
            ...(act.explicitId ? { id: act.explicitId } : {}),
            subject: act.content,
            ...(act.status ? { status: act.status } : {}),
          },
        });
        const p2 = nextPos();
        emitted.push({
          id: p2.id,
          session,
          pos: p2.pos,
          ts: p2.ts,
          kind: "tool_result",
          call_id: callId,
          name: "TaskCreate",
          output:
            act.resultFormat === "json"
              ? JSON.stringify({ taskId: act.resultId, ok: !act.isError })
              : `Task #${act.resultId} created successfully`,
          is_error: act.isError,
        });
      } else if (act.kind === "task_update") {
        const p = nextPos();
        emitted.push({
          id: p.id,
          session,
          pos: p.pos,
          ts: p.ts,
          kind: "tool_call",
          call_id: `tu-${p.id}`,
          name: "TaskUpdate",
          input: {
            taskId: act.id,
            ...(act.content ? { subject: act.content } : {}),
            status: act.deleteTask ? "deleted" : act.status,
          },
        });
      } else if (act.kind === "omp_todo") {
        const p = nextPos();
        let input: Record<string, unknown>;
        if (act.op === "init" || act.op === "append") {
          input = {
            op: act.op,
            items: (act.items ?? []).map((it) => ({
              ...(it.id ? { id: it.id } : {}),
              content: it.content,
              ...(it.status ? { status: it.status } : {}),
            })),
          };
        } else if (act.op === "clear" || act.op === "view") {
          input = { op: act.op };
        } else {
          input = {
            op: act.op,
            id: act.target ?? "1",
            ...(act.updateContent ? { content: act.updateContent } : {}),
          };
        }
        emitted.push({
          id: p.id,
          session,
          pos: p.pos,
          ts: p.ts,
          kind: "tool_call",
          call_id: `omp-${p.id}`,
          name: "todo",
          input,
        });
      } else if (act.kind === "turn_boundary") {
        const p = nextPos();
        if (act.boundaryKind === "user_message") {
          emitted.push({
            id: p.id,
            session,
            pos: p.pos,
            ts: p.ts,
            kind: "user_message",
            text: `Next user turn ${step}`,
          });
        } else {
          emitted.push({
            id: p.id,
            session,
            pos: p.pos,
            ts: p.ts,
            kind: "system",
            subtype: act.boundaryKind,
            text: `CHECKPOINT ${act.boundaryKind} at step ${step}`,
          });
        }
      }

      for (const ev of emitted) {
        if (lastEmittedEvent && compareConvEvents(ev, lastEmittedEvent) <= 0) {
          return `step=${step}: test generator emitted non-monotonic event ${ev.pos} <= ${lastEmittedEvent.pos}`;
        }
        const accepted = proj.observe(ev);
        if (accepted || (act.kind === "turn_boundary" && isAntigravityHarness(harness))) {
          lastAcceptedEvent = ev;
        }
        canonicalEvents.push(ev);
        lastEmittedEvent = ev;
      }

      const serverList = proj.list ?? null;
      const clientList = extractTodoListFromEvents(canonicalEvents, harness, {
        preserveEmptyClear: true,
        maxItems: TODO_PROJECTION_MAX_ITEMS,
      });
      const pinBarList = extractClientFallbackTodoList(canonicalEvents, harness, {
        preserveEmptyClear: true,
        maxItems: TODO_PROJECTION_MAX_ITEMS,
      });

      // Oracle 1: Server TodoProjection === Client extractTodoListFromEvents === ChatRuntimePinBar fallback!
      if (!areItemsAndSummaryEqual(serverList, clientList)) {
        return `step=${step} (${harness}): Server TodoProjection diverged from Client extractTodoListFromEvents!\nserver=${JSON.stringify(serverList)}\nclient=${JSON.stringify(clientList)}`;
      }
      if (!areItemsAndSummaryEqual(clientList, pinBarList)) {
        return `step=${step} (${harness}): ChatRuntimePinBar extractClientFallbackTodoList diverged from protocol extractTodoListFromEvents!`;
      }

      // Oracle 4: Summary arithmetic bounds on every projection.
      const errS = checkTodoSummaryInvariant(serverList, "server", step);
      if (errS) return errS;
      const errC = checkTodoSummaryInvariant(clientList, "client", step);
      if (errC) return errC;

      // Oracle 2: Antigravity CHECKPOINT / compact / user_message ALWAYS retires old steps (0 zombies!).
      if (act.kind === "turn_boundary" && isAntigravityHarness(harness)) {
        if (!proj.hasTurnBoundary()) {
          return `step=${step}: Antigravity turn_boundary(${act.boundaryKind}) did not set hasTurnBoundary()=true`;
        }
        if (serverList && serverList.items.length > 0) {
          return `step=${step}: Antigravity turn_boundary(${act.boundaryKind}) left ${serverList.items.length} zombie steps!`;
        }
        if (clientList && clientList.items.length > 0) {
          return `step=${step}: Client extractTodoListFromEvents left ${clientList.items.length} zombie steps on Antigravity ${act.boundaryKind}!`;
        }
        const nonPreservedClient = extractTodoListFromEvents(canonicalEvents, harness, {
          preserveEmptyClear: false,
          maxItems: TODO_PROJECTION_MAX_ITEMS,
        });
        if (nonPreservedClient !== null) {
          return `step=${step}: Antigravity retired list was not hidden when preserveEmptyClear=false`;
        }
      }

      // Oracle 3: reconcileAgentTodoList honors timestamped empty clears [] (and is order-independent).
      if (serverList && serverList.items.length > 0) {
        lastNonEmptySnapshot = serverList;
      } else if (serverList && serverList.items.length === 0 && serverList.updatedAt > 0 && lastNonEmptySnapshot) {
        if (serverList.updatedAt > lastNonEmptySnapshot.updatedAt) {
          const recA = reconcileAgentTodoList(lastNonEmptySnapshot, serverList);
          const recB = reconcileAgentTodoList(serverList, lastNonEmptySnapshot);
          if (!recA || recA.items.length !== 0 || !recB || recB.items.length !== 0) {
            return `step=${step}: stale snapshot resurrected over newer timestamped empty clear (recA=${recA?.items.length}, recB=${recB?.items.length})`;
          }
          const errR = checkTodoSummaryInvariant(recA, "reconciled-clear", step);
          if (errR) return errR;
        }
      }

      // Publish live fallback state and verify same-session readback & foreign-session isolation.
      publishClientFallbackTodoList(agentKey, clientList, session);
      const foreignRead = selectClientFallbackTodoForAgent(
        clientFallbackTodoStore.get(),
        agentKey,
        `${harness}:other-session-never-matched`,
        { harness },
      );
      if (foreignRead !== null) {
        return `step=${step}: selectClientFallbackTodoForAgent leaked across foreign sessionKey`;
      }
      const sameRead = selectClientFallbackTodoForAgent(
        clientFallbackTodoStore.get(),
        agentKey,
        session,
        { harness },
      );
      const expectedCached =
        clientList && (clientList.items.length > 0 || clientList.updatedAt > 0) ? clientList : null;
      if (!areItemsAndSummaryEqual(sameRead, expectedCached)) {
        return `step=${step}: cached fallback todo diverged from published list`;
      }
    }
    return null;
  } finally {
    resetFloatingDockForTest();
  }
}

// ---------------------------------------------------------------------------
// 4. Engine C — Split-Tree + Hot-Tab Cap + WebGL LRU Pool + Memory-Pressure
// ---------------------------------------------------------------------------

const MACOS_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const MACOS_PLATFORM = "MacIntel";

const LINUX_WEBKIT_UA =
  "Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const LINUX_PLATFORM = "Linux x86_64";

const ADVERSARIAL_RESIZE_DELTAS = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -1,
  2,
  -100,
  100,
  0,
] as const;

const ADVERSARIAL_WEIGHTS = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -5,
  0,
  999,
] as const;

const TOTAL_AGENT_TABS = 64;
const TOTAL_NON_AGENT_TABS = 12;
const MAX_SPLIT_LEAVES = 12;
const WEBGL_SLOT_COUNT = 28;
const SPLIT_WEIGHT_MIN = 0.08;
const SPLIT_WEIGHT_MAX = 20;

type LayoutPoolChaosAction =
  | { kind: "split"; direction: SplitDirection; targetIdx: number; agentIdx: number; mode: "chat" | "term" }
  | { kind: "resize"; sashIdx: number; delta: number; adversarial: boolean }
  | { kind: "corrupt_weight_normalize"; leafIdx: number; badWeight: number }
  | { kind: "close_pane"; leafIdx: number }
  | { kind: "focus_direction"; direction: SplitDirection }
  | { kind: "toggle_zoom"; leafIdx: number }
  | { kind: "equalize_or_rebalance"; mode: "equalize" | "rebalance" | "swap" | "move"; aIdx: number; bIdx: number; dir: SplitDirection }
  | { kind: "switch_tab"; tabKind: "agent" | "non_agent"; tabIdx: number; bootHydrated: boolean }
  | { kind: "toggle_pane_mode"; leafIdx: number }
  | { kind: "webgl_op"; op: "acquire" | "inactive" | "release" | "hide"; slotIdx: number }
  | { kind: "switch_ua"; env: "macos" | "linux_webkit" }
  | { kind: "memory_pressure"; active: boolean };

function generateLayoutPoolChaosActions(seed: number, count: number): LayoutPoolChaosAction[] {
  const rng = createSeededRng(seed);
  const dirs: readonly SplitDirection[] = ["left", "right", "up", "down"];
  const actions: LayoutPoolChaosAction[] = [];

  while (actions.length < count) {
    const roll = rng();
    if (roll < 0.14) {
      actions.push({
        kind: "split",
        direction: pick(rng, dirs),
        targetIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
        agentIdx: randInt(rng, 0, TOTAL_AGENT_TABS),
        mode: rng() < 0.5 ? "chat" : "term",
      });
    } else if (roll < 0.28) {
      const adversarial = rng() < 0.4;
      actions.push({
        kind: "resize",
        sashIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
        delta: adversarial ? pick(rng, ADVERSARIAL_RESIZE_DELTAS) : (rng() - 0.5) * 0.9,
        adversarial,
      });
    } else if (roll < 0.34) {
      actions.push({
        kind: "corrupt_weight_normalize",
        leafIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
        badWeight: pick(rng, ADVERSARIAL_WEIGHTS),
      });
    } else if (roll < 0.42) {
      actions.push({
        kind: "close_pane",
        leafIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
      });
    } else if (roll < 0.48) {
      actions.push({
        kind: "focus_direction",
        direction: pick(rng, dirs),
      });
    } else if (roll < 0.52) {
      actions.push({
        kind: "toggle_zoom",
        leafIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
      });
    } else if (roll < 0.58) {
      actions.push({
        kind: "equalize_or_rebalance",
        mode: pick(rng, ["equalize", "rebalance", "swap", "move"] as const),
        aIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
        bIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
        dir: pick(rng, dirs),
      });
    } else if (roll < 0.72) {
      const isAgent = rng() < 0.8;
      actions.push({
        kind: "switch_tab",
        tabKind: isAgent ? "agent" : "non_agent",
        tabIdx: randInt(rng, 0, isAgent ? TOTAL_AGENT_TABS : TOTAL_NON_AGENT_TABS),
        bootHydrated: rng() < 0.9,
      });
    } else if (roll < 0.77) {
      actions.push({
        kind: "toggle_pane_mode",
        leafIdx: randInt(rng, 0, MAX_SPLIT_LEAVES),
      });
    } else if (roll < 0.91) {
      actions.push({
        kind: "webgl_op",
        op: pick(rng, ["acquire", "acquire", "inactive", "release", "hide"] as const),
        slotIdx: randInt(rng, 0, WEBGL_SLOT_COUNT),
      });
    } else if (roll < 0.95) {
      actions.push({
        kind: "switch_ua",
        env: rng() < 0.5 ? "linux_webkit" : "macos",
      });
    } else {
      actions.push({
        kind: "memory_pressure",
        active: rng() < 0.65,
      });
    }
  }

  return actions;
}

function validateSplitTreeAndLayout(root: SplitNode, zoomedPaneId: string | null, step: number): string | null {
  // 1. Validate finite bounded weights on every node in the tree.
  const checkWeights = (node: SplitNode): string | null => {
    if (!Number.isFinite(node.weight) || node.weight < SPLIT_WEIGHT_MIN - 1e-6 || node.weight > SPLIT_WEIGHT_MAX + 1e-6) {
      return `step=${step}: split node ${node.id} has invalid weight=${String(node.weight)}`;
    }
    if (node.type === "split") {
      if (node.children.length < 2) {
        return `step=${step}: split branch ${node.id} has < 2 children (${node.children.length})`;
      }
      for (const child of node.children) {
        const err = checkWeights(child);
        if (err) return err;
      }
    }
    return null;
  };
  const weightErr = checkWeights(root);
  if (weightErr) return weightErr;

  // 2. Validate layout geometry, CSS strings, unique IDs, unit-area conservation, and non-overlap.
  const layout = computeSplitLayout(root, zoomedPaneId);
  const seenIds = new Set<string>();
  const visibleRects: Array<{ id: string; x: number; y: number; w: number; h: number }> = [];
  let visibleArea = 0;

  for (const item of layout.leaves) {
    if (seenIds.has(item.leaf.id)) {
      return `step=${step}: duplicate leaf id ${item.leaf.id}`;
    }
    seenIds.add(item.leaf.id);

    const { x, y, w, h } = item.unit;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
      return `step=${step}: non-finite unit rect for ${item.leaf.id}: ${JSON.stringify(item.unit)}`;
    }
    if (x < -1e-6 || y < -1e-6 || w < -1e-6 || h < -1e-6 || x + w > 1 + 1e-4 || y + h > 1 + 1e-4) {
      return `step=${step}: out-of-bounds unit rect for ${item.leaf.id}: ${JSON.stringify(item.unit)}`;
    }
    for (const cssVal of [item.css.left, item.css.top, item.css.width, item.css.height]) {
      if (cssVal.includes("NaN") || cssVal.includes("Infinity")) {
        return `step=${step}: NaN/Infinity CSS rect for ${item.leaf.id}: ${JSON.stringify(item.css)}`;
      }
    }
    if (item.visible) {
      if (w <= 0 || h <= 0) {
        return `step=${step}: visible leaf ${item.leaf.id} has zero dimension ${JSON.stringify(item.unit)}`;
      }
      visibleArea += w * h;
      visibleRects.push({ id: item.leaf.id, x, y, w, h });
    }
  }

  for (const sash of layout.sashes) {
    if (!Number.isFinite(sash.branchSpanScale) || sash.branchSpanScale <= 0 || sash.branchSpanScale > 1 + 1e-5) {
      return `step=${step}: invalid sash branchSpanScale=${String(sash.branchSpanScale)}`;
    }
    for (const cssVal of [sash.css.left, sash.css.top, sash.css.width, sash.css.height]) {
      if (cssVal.includes("NaN") || cssVal.includes("Infinity")) {
        return `step=${step}: NaN/Infinity CSS sash ${sash.id}: ${JSON.stringify(sash.css)}`;
      }
    }
  }

  if (Math.abs(visibleArea - 1) > 1e-3) {
    return `step=${step}: visible leaf area sum=${visibleArea} !== 1.0`;
  }

  for (let i = 0; i < visibleRects.length; i += 1) {
    const a = visibleRects[i]!;
    for (let j = i + 1; j < visibleRects.length; j += 1) {
      const b = visibleRects[j]!;
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > 1e-4 && oy > 1e-4) {
        return `step=${step}: overlapping visible panes ${a.id} and ${b.id} (overlap=${ox * oy})`;
      }
    }
  }

  return null;
}

function setNodeWeightAtLeafIndex(root: SplitNode, targetLeafId: string, weight: number): SplitNode {
  if (root.type === "leaf") {
    return root.id === targetLeafId ? { ...root, weight } : root;
  }
  return {
    ...root,
    children: root.children.map((c) => setNodeWeightAtLeafIndex(c, targetLeafId, weight)),
  };
}

function evaluateLayoutPoolChaos(actions: readonly LayoutPoolChaosAction[]): string | null {
  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setNavigatorEnv = (userAgent: string, platform: string) => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { userAgent, platform, maxTouchPoints: 0 },
    });
  };

  resetWebglPoolForTest();

  let paneSeq = 1;
  let root: SplitNode = {
    type: "leaf",
    id: `pane-${paneSeq}`,
    weight: 1,
    content: { kind: "agent", agentKey: "dev-box/hc:a0", mode: "chat" },
  };
  let focusedPaneId = root.id;
  let zoomedPaneId: string | null = null;

  let env: "macos" | "linux_webkit" = "macos";
  let memoryPressure = false;
  let activeTabId: string | null = "agent-0";
  let bootHydrated = true;
  let keptAgentIds: string[] = ["agent-0"];
  let keptNonAgentIds: string[] = [];

  const slotSymbols = Array.from({ length: WEBGL_SLOT_COUNT }, (_, i) => Symbol(`term-slot-${i}`));
  const slotState = new Map<symbol, "active" | "inactive">();

  const currentUa = () => (env === "linux_webkit" ? LINUX_WEBKIT_UA : MACOS_DESKTOP_UA);
  const currentPlatform = () => (env === "linux_webkit" ? LINUX_PLATFORM : MACOS_PLATFORM);

  setNavigatorEnv(currentUa(), currentPlatform());

  try {
    for (let step = 0; step < actions.length; step += 1) {
      const act = actions[step]!;

      switch (act.kind) {
        case "split": {
          const leaves = listLeaves(root);
          if (leaves.length < MAX_SPLIT_LEAVES) {
            const target = leaves[act.targetIdx % leaves.length]!;
            paneSeq += 1;
            const newId = `pane-${paneSeq}`;
            root = insertSplitLeaf(root, target.id, act.direction, {
              type: "leaf",
              id: newId,
              weight: 1,
              content: {
                kind: "agent",
                agentKey: `dev-box/hc:a${act.agentIdx}`,
                mode: act.mode,
              },
            });
            focusedPaneId = newId;
            if (zoomedPaneId) zoomedPaneId = null;
          }
          break;
        }

        case "resize": {
          const layout = computeSplitLayout(root, null);
          if (layout.sashes.length > 0) {
            const sash = layout.sashes[act.sashIdx % layout.sashes.length]!;
            root = resizeSplitPair(root, sash.branchId, sash.index, act.delta);
          }
          break;
        }

        case "corrupt_weight_normalize": {
          const leaves = listLeaves(root);
          const target = leaves[act.leafIdx % leaves.length]!;
          const corrupted = setNodeWeightAtLeafIndex(root, target.id, act.badWeight);
          root = normalizeSplitNode(corrupted);
          break;
        }

        case "close_pane": {
          const leaves = listLeaves(root);
          if (leaves.length > 1) {
            const target = leaves[act.leafIdx % leaves.length]!;
            const next = removeSplitLeaf(root, target.id);
            if (!next) {
              return `step=${step}: removeSplitLeaf returned null while ${leaves.length} leaves existed`;
            }
            root = next;
            const remaining = listLeaves(root);
            if (!findLeaf(root, focusedPaneId)) {
              focusedPaneId = remaining[0]!.id;
            }
            if (zoomedPaneId && !findLeaf(root, zoomedPaneId)) {
              zoomedPaneId = null;
            }
          }
          break;
        }

        case "focus_direction": {
          const layout = computeSplitLayout(root, zoomedPaneId);
          const hit = findPaneInDirection(layout.leaves, focusedPaneId, act.direction);
          if (hit) {
            if (!findLeaf(root, hit)) {
              return `step=${step}: findPaneInDirection returned nonexistent pane ${hit}`;
            }
            focusedPaneId = hit;
          }
          break;
        }

        case "toggle_zoom": {
          const leaves = listLeaves(root);
          const target = leaves[act.leafIdx % leaves.length]!;
          zoomedPaneId = zoomedPaneId === target.id ? null : target.id;
          break;
        }

        case "equalize_or_rebalance": {
          const leaves = listLeaves(root);
          if (act.mode === "equalize") {
            root = equalizeSplitWeights(root);
          } else if (act.mode === "rebalance") {
            root = rebalanceSplitNode(root);
          } else if (leaves.length >= 2) {
            const a = leaves[act.aIdx % leaves.length]!;
            const b = leaves[act.bIdx % leaves.length]!;
            if (a.id !== b.id) {
              root =
                act.mode === "swap"
                  ? swapSplitLeaves(root, a.id, b.id)
                  : moveSplitLeaf(root, a.id, b.id, act.dir);
            }
          }
          if (!findLeaf(root, focusedPaneId)) {
            focusedPaneId = listLeaves(root)[0]!.id;
          }
          break;
        }

        case "switch_tab": {
          bootHydrated = act.bootHydrated;
          if (act.tabKind === "agent") {
            const id = `agent-${act.tabIdx}`;
            activeTabId = id;
            keptAgentIds = [id, ...keptAgentIds.filter((x) => x !== id)].slice(0, TOTAL_AGENT_TABS);
          } else {
            const id = `file-${act.tabIdx}`;
            activeTabId = id;
            keptNonAgentIds = [id, ...keptNonAgentIds.filter((x) => x !== id)].slice(0, TOTAL_NON_AGENT_TABS);
          }
          break;
        }

        case "toggle_pane_mode": {
          const leaves = listLeaves(root);
          const target = leaves[act.leafIdx % leaves.length]!;
          root = updateLeafContent(root, target.id, (c) =>
            c.kind === "agent" ? { ...c, mode: c.mode === "term" ? "chat" : "term" } : c,
          );
          const updated = findLeaf(root, target.id);
          if (updated && updated.content.kind === "agent") {
            const sym = slotSymbols[act.leafIdx % WEBGL_SLOT_COUNT]!;
            if (updated.content.mode === "term") {
              const ok = acquireWebglSlot(sym, () => {
                slotState.delete(sym);
              });
              if (ok) slotState.set(sym, "active");
            } else {
              markWebglSlotInactive(sym);
              if (slotState.has(sym)) slotState.set(sym, "inactive");
            }
          }
          break;
        }

        case "webgl_op": {
          const sym = slotSymbols[act.slotIdx]!;
          if (act.op === "acquire") {
            const ok = acquireWebglSlot(sym, () => {
              slotState.delete(sym);
            });
            if (ok) {
              slotState.set(sym, "active");
            }
          } else if (act.op === "inactive") {
            markWebglSlotInactive(sym);
            if (slotState.has(sym)) {
              slotState.set(sym, "inactive");
            }
          } else if (act.op === "release") {
            releaseWebglSlot(sym);
            slotState.delete(sym);
          } else if (act.op === "hide") {
            let expectedInactive = 0;
            for (const st of slotState.values()) {
              if (st === "inactive") expectedInactive += 1;
            }
            const released = releaseInactiveWebglOnHide();
            // After releaseInactiveWebglOnHide(), EVERY inactive slot in the pool must be evicted!
            for (const [k, st] of [...slotState.entries()]) {
              if (st === "inactive") slotState.delete(k);
            }
            const remainingActive = [...slotState.values()].filter((s) => s === "active").length;
            const liveCount = getActiveWebglPoolCount();
            if (liveCount !== remainingActive) {
              return `step=${step}: releaseInactiveWebglOnHide left liveCount=${liveCount} !== remainingActive=${remainingActive} (released=${released}, expectedInactive<=${expectedInactive})`;
            }
          }
          break;
        }

        case "switch_ua": {
          env = act.env;
          setNavigatorEnv(currentUa(), currentPlatform());
          // New OS environment session resets pool state cleanly.
          resetWebglPoolForTest();
          slotState.clear();
          break;
        }

        case "memory_pressure": {
          memoryPressure = act.active;
          if (memoryPressure) {
            if (activeTabId && activeTabId.startsWith("agent-")) {
              keptAgentIds = [activeTabId];
            }
            releaseInactiveWebglOnHide();
            for (const [k, st] of [...slotState.entries()]) {
              if (st === "inactive") slotState.delete(k);
            }
          }
          break;
        }
      }

      // ---- Oracle C1: Split tree & geometry finiteness + conservation ----
      const splitErr = validateSplitTreeAndLayout(root, zoomedPaneId, step);
      if (splitErr) return splitErr;
      if (!findLeaf(root, focusedPaneId)) {
        return `step=${step}: focusedPaneId=${focusedPaneId} missing from split tree`;
      }

      // ---- Oracle C2: Hot-tab cap & active tab always mounted ----
      const isLinuxWk = isLinuxWebKitUserAgent(currentUa(), currentPlatform());
      if (isLinuxWk !== (env === "linux_webkit")) {
        return `step=${step}: isLinuxWebKitUserAgent mismatch for env=${env}`;
      }
      const expectedCap = memoryPressure
        ? MEMORY_PRESSURE_HOT_AGENT_TABS
        : env === "linux_webkit"
          ? MAX_LINUX_WEBKIT_HOT_AGENT_TABS
          : MAX_HOT_MOUNTED_AGENT_TABS;
      const cap = resolveHotAgentTabCap({
        userAgent: currentUa(),
        platform: currentPlatform(),
        memoryPressure,
      });
      if (cap !== expectedCap) {
        return `step=${step}: resolveHotAgentTabCap=${cap} !== expected=${expectedCap} (env=${env}, pressure=${memoryPressure})`;
      }
      if (cap !== (memoryPressure ? 1 : env === "linux_webkit" ? 3 : 10)) {
        return `step=${step}: hot agent cap contract drifted (got ${cap})`;
      }

      const mounted = selectHotMountedTabIds({
        activeId: activeTabId,
        bootHydrated,
        keptAgentIds,
        keptNonAgentIds,
        maxHotAgentTabs: cap,
      });

      if (activeTabId && !mounted.has(activeTabId)) {
        return `step=${step}: activeTabId=${activeTabId} was NOT mounted!`;
      }
      let mountedAgentCount = 0;
      let mountedNonAgentCount = 0;
      for (const id of mounted) {
        if (keptAgentIds.includes(id)) mountedAgentCount += 1;
        else if (keptNonAgentIds.includes(id)) mountedNonAgentCount += 1;
      }
      if (mountedAgentCount > cap) {
        return `step=${step}: mountedAgentCount=${mountedAgentCount} exceeded cap=${cap} (env=${env}, pressure=${memoryPressure})`;
      }
      if (mountedNonAgentCount > MAX_HOT_MOUNTED_NON_AGENT_TABS) {
        return `step=${step}: mountedNonAgentCount=${mountedNonAgentCount} exceeded ${MAX_HOT_MOUNTED_NON_AGENT_TABS}`;
      }

      // ---- Oracle C3: WebGL LRU pool bounds & Linux WebKit idle cap ----
      const expectedLimit = env === "linux_webkit" ? MAX_LINUX_WEBKIT_WEBGL_POOL : MAX_WEBGL_POOL;
      const liveLimit = resolveWebglPoolLimit();
      if (liveLimit !== expectedLimit) {
        return `step=${step}: resolveWebglPoolLimit=${liveLimit} !== expected=${expectedLimit} for env=${env}`;
      }
      if (env === "linux_webkit" && resolveIdleWarmWebglCap(1, true) !== 0) {
        return `step=${step}: Linux WebKit idle warm WebGL cap must be 0`;
      }
      const livePoolSize = getActiveWebglPoolCount();
      if (livePoolSize > liveLimit) {
        return `step=${step}: WebGL pool size ${livePoolSize} exceeded limit ${liveLimit} (env=${env})`;
      }
    }
    return null;
  } finally {
    resetWebglPoolForTest();
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", originalNavigatorDesc);
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Engine D — Hostd OSC Title Stream Filter Chaos (isPureOscTitleChunk)
// ---------------------------------------------------------------------------

type OscChunkKind =
  | "pure_osc_title"
  | "non_title_osc_code"
  | "osc_with_visible_text"
  | "osc_with_csi_sgr"
  | "unterminated_osc"
  | "embedded_esc_in_payload"
  | "raw_random_bytes"
  | "single_byte_mutation";

interface OscChaosAction {
  readonly kind: OscChunkKind;
  readonly bytes: readonly number[];
  readonly mustBeFalse: boolean;
}

const OSC_TITLES_UTF8 = [
  "⠋ Working on task",
  "⠴ 3m · gemini-4-argon",
  "π > oh-my-pi",
  "构建中 · 中文标题 🚀",
  "",
  "build: 100% done (0 errors)",
] as const;

const CSI_SEQS = ["\x1b[31m", "\x1b[0m", "\x1b[2J", "\x1b[?25l", "\x1b[1;1H", "\x1b[K"] as const;
const VISIBLE_SNIPPETS = ["a", " ", "\r\n", "hello", "输出", "🚀", "0", ";"] as const;
const NON_TITLE_OSC_CODES = ["4", "7", "8", "9", "10", "52", "133"] as const;

const utf8Encoder = new TextEncoder();

/**
 * Independent byte-level specification oracle for `isPureOscTitleChunk`:
 * exact language `( 0x1B 0x5D ('0'|'1'|'2') 0x3B [^0x07 0x1B]* (0x07 | 0x1B 0x5C) )+`.
 */
function referenceIsPureOscTitle(buf: Uint8Array): boolean {
  if (buf.length < 5) return false;
  let pos = 0;
  let count = 0;
  while (pos < buf.length) {
    if (pos + 4 >= buf.length) return false;
    if (buf[pos] !== 0x1b || buf[pos + 1] !== 0x5d) return false;
    const code = buf[pos + 2]!;
    if (code !== 0x30 && code !== 0x31 && code !== 0x32) return false;
    if (buf[pos + 3] !== 0x3b) return false;
    pos += 4;
    let terminated = false;
    while (pos < buf.length) {
      const b = buf[pos]!;
      if (b === 0x07) {
        pos += 1;
        terminated = true;
        break;
      }
      if (b === 0x1b) {
        if (pos + 1 < buf.length && buf[pos + 1] === 0x5c) {
          pos += 2;
          terminated = true;
          break;
        }
        return false;
      }
      pos += 1;
    }
    if (!terminated) return false;
    count += 1;
  }
  return count > 0;
}

function makeValidOscSeq(rng: () => number): Uint8Array {
  const code = pick(rng, ["0", "1", "2"] as const);
  const title = pick(rng, OSC_TITLES_UTF8);
  const term = rng() < 0.5 ? "\x07" : "\x1b\\";
  return utf8Encoder.encode(`\x1b]${code};${title}${term}`);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function generateOscChaosActions(seed: number, count: number): OscChaosAction[] {
  const rng = createSeededRng(seed);
  const actions: OscChaosAction[] = [];

  for (let i = 0; i < count; i += 1) {
    const roll = rng();
    if (roll < 0.25) {
      const seqCount = randInt(rng, 1, 6);
      const buf = concatBytes(Array.from({ length: seqCount }, () => makeValidOscSeq(rng)));
      actions.push({ kind: "pure_osc_title", bytes: Array.from(buf), mustBeFalse: false });
    } else if (roll < 0.37) {
      const badCode = pick(rng, NON_TITLE_OSC_CODES);
      const title = pick(rng, OSC_TITLES_UTF8);
      const term = rng() < 0.5 ? "\x07" : "\x1b\\";
      const parts = rng() < 0.5
        ? [makeValidOscSeq(rng), utf8Encoder.encode(`\x1b]${badCode};${title}${term}`)]
        : [utf8Encoder.encode(`\x1b]${badCode};${title}${term}`)];
      actions.push({ kind: "non_title_osc_code", bytes: Array.from(concatBytes(parts)), mustBeFalse: true });
    } else if (roll < 0.54) {
      const vis = utf8Encoder.encode(pick(rng, VISIBLE_SNIPPETS));
      const posChoice = randInt(rng, 0, 3);
      const parts =
        posChoice === 0
          ? [vis, makeValidOscSeq(rng)]
          : posChoice === 1
            ? [makeValidOscSeq(rng), vis, makeValidOscSeq(rng)]
            : [makeValidOscSeq(rng), vis];
      actions.push({ kind: "osc_with_visible_text", bytes: Array.from(concatBytes(parts)), mustBeFalse: true });
    } else if (roll < 0.68) {
      const csi = utf8Encoder.encode(pick(rng, CSI_SEQS));
      const parts = rng() < 0.5 ? [csi, makeValidOscSeq(rng)] : [makeValidOscSeq(rng), csi];
      actions.push({ kind: "osc_with_csi_sgr", bytes: Array.from(concatBytes(parts)), mustBeFalse: true });
    } else if (roll < 0.80) {
      const valid = makeValidOscSeq(rng);
      const cutLen = randInt(rng, 0, valid.length);
      const partial = valid.slice(0, cutLen);
      const buf = rng() < 0.4 ? concatBytes([makeValidOscSeq(rng), partial]) : partial;
      // Only guaranteed false if the sliced tail is non-empty (cutLen > 0) or whole buffer empty.
      const guaranteedFalse = cutLen > 0 || buf.length === 0;
      actions.push({ kind: "unterminated_osc", bytes: Array.from(buf), mustBeFalse: guaranteedFalse });
    } else if (roll < 0.88) {
      const code = pick(rng, ["0", "1", "2"] as const);
      const badPayload = `\x1b]${code};prefix\x1b[31mred\x07`;
      actions.push({
        kind: "embedded_esc_in_payload",
        bytes: Array.from(utf8Encoder.encode(badPayload)),
        mustBeFalse: true,
      });
    } else if (roll < 0.94) {
      const len = randInt(rng, 0, 48);
      const buf = new Uint8Array(len);
      for (let j = 0; j < len; j += 1) {
        buf[j] = randInt(rng, 0, 256);
      }
      actions.push({ kind: "raw_random_bytes", bytes: Array.from(buf), mustBeFalse: false });
    } else {
      const base = Array.from(makeValidOscSeq(rng));
      const idx = randInt(rng, 0, base.length);
      base[idx] = randInt(rng, 0, 256);
      actions.push({ kind: "single_byte_mutation", bytes: base, mustBeFalse: false });
    }
  }

  return actions;
}

function evaluateOscChaos(actions: readonly OscChaosAction[]): string | null {
  for (let step = 0; step < actions.length; step += 1) {
    const act = actions[step]!;
    const u8 = Uint8Array.from(act.bytes);
    const buf = Buffer.from(u8);

    const gotU8 = isPureOscTitleChunk(u8);
    const gotBuf = isPureOscTitleChunk(buf);
    if (gotU8 !== gotBuf) {
      return `step=${step} (${act.kind}): Buffer vs Uint8Array disagreement (${gotBuf} vs ${gotU8})`;
    }

    if (act.mustBeFalse && gotU8) {
      return `step=${step} (${act.kind}): unsafe true classification for bytes=${JSON.stringify(act.bytes)}`;
    }
    if (act.kind === "pure_osc_title" && !gotU8) {
      return `step=${step}: pure_osc_title was rejected for bytes=${JSON.stringify(act.bytes)}`;
    }

    const expected = referenceIsPureOscTitle(u8);
    if (gotU8 !== expected) {
      return `step=${step} (${act.kind}): reference oracle mismatch got=${gotU8} expected=${expected} bytes=${JSON.stringify(act.bytes)}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Test Execution Suites
// ---------------------------------------------------------------------------

describe("Seeded Decision-Tree State-Machine Chaos Suite", () => {
  const seeds = resolveChaosSeeds();

  test("1. createSeededRng determinism & shrinkCounterexample shrinks 200-step synthetic failures to <= 3 minimal steps", () => {
    // PRNG determinism & distribution sanity.
    const r1 = createSeededRng(40);
    const r2 = createSeededRng(40);
    const r3 = createSeededRng(1337);
    const seq1 = Array.from({ length: 128 }, () => r1());
    const seq2 = Array.from({ length: 128 }, () => r2());
    const seq3 = Array.from({ length: 128 }, () => r3());
    assert.deepEqual(seq1, seq2, "Mulberry32 must produce identical output for identical seeds");
    assert.notDeepEqual(seq1, seq3, "Distinct seeds must diverge");
    for (const v of seq1) {
      assert.ok(v >= 0 && v < 1, `PRNG sample out of [0, 1): ${v}`);
    }

    // Synthetic 200-step 3-action causal failure (`INIT -> ARM -> FIRE` with 197 noise actions).
    type SyntheticAction =
      | { op: "noise"; id: number }
      | { op: "init"; token: string }
      | { op: "arm"; token: string }
      | { op: "fire"; token: string }
      | { op: "reset" };

    const evaluateSynthetic3 = (seq: readonly SyntheticAction[]): string | null => {
      let stage: "idle" | "inited" | "armed" = "idle";
      let token = "";
      for (const act of seq) {
        if (act.op === "reset") {
          stage = "idle";
          token = "";
        } else if (act.op === "init") {
          stage = "inited";
          token = act.token;
        } else if (act.op === "arm" && stage === "inited" && act.token === token) {
          stage = "armed";
        } else if (act.op === "fire" && stage === "armed" && act.token === token) {
          return `BOOM:${token}`;
        }
      }
      return null;
    };

    const rng = createSeededRng(20261210);
    const trace200: SyntheticAction[] = Array.from({ length: 200 }, (_, i) => ({
      op: "noise",
      id: i,
    }));
    // Inject competing noise resets before the real causal chain and place the 3 triggers far apart.
    trace200[11] = { op: "reset" };
    trace200[37] = { op: "init", token: "alpha" };
    trace200[72] = { op: "arm", token: "other" };
    trace200[119] = { op: "arm", token: "alpha" };
    trace200[163] = { op: "fire", token: "other" };
    trace200[189] = { op: "fire", token: "alpha" };
    // Ensure deterministic perturbation still triggers failure.
    assert.ok(rng() >= 0);
    assert.equal(evaluateSynthetic3(trace200), "BOOM:alpha");

    const shrunkA = shrinkCounterexample(trace200, evaluateSynthetic3);
    const shrunkB = shrinkCounterexample(trace200, evaluateSynthetic3);
    assert.deepEqual(shrunkA, shrunkB, "shrinkCounterexample must be 100% deterministic");
    assert.ok(shrunkA.length <= 3, `Expected <= 3 minimal steps, got ${shrunkA.length}`);
    assert.deepEqual(shrunkA, [
      { op: "init", token: "alpha" },
      { op: "arm", token: "alpha" },
      { op: "fire", token: "alpha" },
    ]);
    assert.equal(evaluateSynthetic3(shrunkA), "BOOM:alpha");

    // Verify strict 1-minimality: removing ANY single step must stop failing.
    for (let i = 0; i < shrunkA.length; i += 1) {
      const reduced = shrunkA.slice(0, i).concat(shrunkA.slice(i + 1));
      assert.equal(
        evaluateSynthetic3(reduced),
        null,
        `Shrunk counterexample is not 1-minimal (removing index ${i} still failed)`,
      );
    }

    // Edge cases: already-passing trace and empty-failing trace.
    const passingTrace: SyntheticAction[] = [{ op: "noise", id: 1 }, { op: "fire", token: "alpha" }];
    assert.deepEqual(shrinkCounterexample(passingTrace, evaluateSynthetic3), passingTrace);
    assert.deepEqual(
      shrinkCounterexample(passingTrace, () => "always-fails"),
      [],
    );
  });

  test("2. Engine A — Model status parsing & ObservedModels oracle across all HARNESS_REGISTRY harnesses", () => {
    assert.ok(
      HARNESS_REGISTRY.length >= 38,
      `Expected full HARNESS_REGISTRY (>=38 harnesses), got ${HARNESS_REGISTRY.length}`,
    );
    const stepsPerSeed = resolveEngineStepsPerSeed("models", seeds.length);
    let totalTransitions = 0;

    for (const seed of seeds) {
      const actions = generateModelChaosActions(seed ^ 0xa11ce, stepsPerSeed);
      assertChaosTracePasses("Engine A (ModelStatus+ObservedModels)", seed, actions, evaluateModelChaos);
      totalTransitions += actions.length;
    }

    assert.ok(totalTransitions >= stepsPerSeed * seeds.length);
  });

  test("3. Engine B — Cross-harness unified TodoProjection + extractTodoListFromEvents + reconcileAgentTodoList oracle", () => {
    const stepsPerSeed = resolveEngineStepsPerSeed("todos", seeds.length);
    let totalTransitions = 0;

    for (const seed of seeds) {
      const actions = generateTodoChaosActions(seed ^ 0x70d00, stepsPerSeed);
      assertChaosTracePasses("Engine B (TodoProjection+Reconcile)", seed, actions, evaluateTodoChaos);
      totalTransitions += actions.length;
    }

    if (!process.env.CHAOS_STEPS && !process.env.CHAOS_SEED && !process.env.SIM_SEED) {
      assert.ok(totalTransitions >= 3_000, `Expected >= 3,000 todo transitions, ran ${totalTransitions}`);
    }
  });

  test("4. Engine C — Split-Tree + Hot-Tab Cap + WebGL LRU Pool + Linux WebKit & Memory-Pressure chaos", () => {
    const stepsPerSeed = resolveEngineStepsPerSeed("layoutPool", seeds.length);
    let totalTransitions = 0;

    for (const seed of seeds) {
      const actions = generateLayoutPoolChaosActions(seed ^ 0x5b117, stepsPerSeed);
      assertChaosTracePasses("Engine C (SplitTree+HotTab+WebGLPool)", seed, actions, evaluateLayoutPoolChaos);
      totalTransitions += actions.length;
    }

    assert.ok(totalTransitions >= stepsPerSeed * seeds.length);
  });

  test("5. Engine D — Hostd OSC Title Stream Filter (isPureOscTitleChunk) 2,000-chunk chaos", () => {
    const chunksPerSeed = resolveEngineStepsPerSeed("osc", seeds.length);
    let totalChunks = 0;

    for (const seed of seeds) {
      const actions = generateOscChaosActions(seed ^ 0x05c00, chunksPerSeed);
      assertChaosTracePasses("Engine D (isPureOscTitleChunk)", seed, actions, evaluateOscChaos);
      totalChunks += actions.length;
    }

    if (!process.env.CHAOS_STEPS && !process.env.CHAOS_SEED && !process.env.SIM_SEED) {
      assert.ok(totalChunks >= 2_000, `Expected >= 2,000 OSC chunks, ran ${totalChunks}`);
    }
  });
});
