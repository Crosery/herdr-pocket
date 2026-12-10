/**
 * Permanent regression & adversarial stress suite for Issue #40 & A1/A2:
 * - Part 2 (OMP model parsing & stability): elapsed turn timers, icons, progress gauges,
 *   effort tokens, provider-prefix preservation across 5,000 alternating scans, post-switch
 *   echo reconciliation, and idle OMP false-working recovery with strict active vetoes.
 * - Part 1 & A1 (Linux WebKit2GTK memory/CPU & fast attach): WebGL pool & idle eviction caps,
 *   hot agent tab caps, compact local attach history, pure OSC title spinner throttling, and
 *   Rust/Desktop memory-pressure & visibility guardrails.
 * - A2 (Unified TodoProjection & native todo lifecycle): protocol-level TodoProjection /
 *   extractTodoListFromEvents Antigravity turn/compaction retirement, reverse-tail
 *   CHECKPOINT/USER_INPUT barrier (zero zombie resurrection), and Claude ~/.claude/tasks/*.json
 *   numeric-sorted, deleted-filtered, symlink-safe, newest-mtime loading.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, AgentModelOption, ConvEvent } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const TEST_DIR = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-i40-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-i40-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-i40-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "@xterm/xterm") {
      return { url: "herdr-i40-stub:xterm", shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/addon-")) {
      return { url: "herdr-i40-stub:xterm-addon", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-i40-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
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

    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        if (
          parentIsRepo &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("./") &&
          !specifier.startsWith("../") &&
          !specifier.startsWith("/") &&
          !specifier.startsWith("file:") &&
          !specifier.startsWith("herdr-i40-stub:")
        ) {
          try {
            return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
          } catch {
            // fall through to require.resolve
          }
          try {
            const resolved = desktopRequire.resolve(specifier);
            return { url: pathToFileURL(resolved).href, shortCircuit: true };
          } catch {
            // fall through
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-i40-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-i40-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-i40-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-i40-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url === "herdr-i40-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal { constructor() {} }" };
    }
    if (url === "herdr-i40-stub:xterm-addon") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".tsx") || cleanUrl.endsWith(".ts")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }
    return nextLoad(url, context);
  },
});

const protocolMod = await import("@herdr-pocket/protocol");
const { parseTerminalModelAndThinking } = protocolMod;

const {
  ObservedModels,
  preserveProviderQualifiedModel,
  reconcilePostSwitchObservedModel,
} = await import("../../apps/hostd/src/observedModels.ts");

const {
  detectScreenInteraction,
  isFalseAntigravityWorkingState,
  isFalseOmpWorkingState,
  isFalseWorkingState,
} = await import("../../apps/hostd/src/hc.ts");

const {
  OSC_ONLY_TITLE_MIN_INTERVAL_MS,
  isPureOscTitleChunk,
} = await import("../../apps/hostd/src/host.ts");

const {
  nativeTodoEvent,
  readAntigravityLatestStepsEvent,
} = await import("../../apps/hostd/src/nativeTodo.ts");

const {
  MAX_LINUX_WEBKIT_WEBGL_POOL,
  isLinuxWebKitUserAgent,
  resolveIdleWarmWebglCap,
  resolveWebglPoolLimit,
} = await import("../../apps/desktop/src/lib/terminalWebglPool.ts");

const {
  MAX_HOT_MOUNTED_AGENT_TABS,
  MAX_LINUX_WEBKIT_HOT_AGENT_TABS,
  MEMORY_PRESSURE_HOT_AGENT_TABS,
  resolveHotAgentTabCap,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx")).href
)) as typeof import("../../apps/desktop/src/shell/ShellWork");

const { resolveInitialLocalAttachHistory } = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/components/TerminalSurface.tsx")).href
)) as typeof import("../../apps/desktop/src/components/TerminalSurface");

const LINUX_WEBKIT_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const MAC_WEBKIT_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const LINUX_CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ANDROID_MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev-1/hc:t1",
    deviceId: "dev-1",
    harness: "omp",
    name: "omp-worker",
    status: "idle",
    programPid: 4242,
    sessionKey: "omp:sess-1",
    cwd: "/workspace/demo",
    updatedAt: 1_760_000_000_000,
    ...overrides,
  } as Agent;
}

// ============================================================================
// 1. Issue #40 Part 2 — OMP Elapsed Timer, Icons, Progress Gauge & Effort
// ============================================================================

test("I40-01: parseTerminalModelAndThinking strips OMP elapsed timers, spinner/decor icons, and progress gauges accurately", () => {
  const argon = parseTerminalModelAndThinking("omp", "⠴ 3m > ⬢ Gemini 4 Argon · ◉ max ▶──45%──┃──1M ×1─");
  assert.deepEqual(argon, { currentModel: "gemini-4-argon", currentThinking: "max" });
  assert.notEqual(argon.currentModel, "3m-gemini-4-argon");

  const carbon = parseTerminalModelAndThinking("omp", "⠸ 3h > ⬢ Gemini 4 Carbon · ◉ high ▶──12%──┃──1M ×1─");
  assert.deepEqual(carbon, { currentModel: "gemini-4-carbon", currentThinking: "high" });

  const opus = parseTerminalModelAndThinking("omp", "⠋ 1h20m > ⬢ Claude Opus 4.6 · ◉ xhigh ▶──88%──┃──200K");
  assert.deepEqual(opus, { currentModel: "claude-opus-4.6", currentThinking: "xhigh" });

  const sonnet = parseTerminalModelAndThinking("omp", "π > ⬢ Claude Sonnet 4.6 · ◉ medium ▶──8%──┃──200K");
  assert.deepEqual(sonnet, { currentModel: "claude-sonnet-4.6", currentThinking: "medium" });

  // Catalog match resolves exact provider-qualified ID + effort token.
  const catalog: AgentModelOption[] = [
    { id: "zz-local/gemini-4-argon", label: "Gemini 4 Argon" },
    { id: "zz-local/gemini-4-carbon", label: "Gemini 4 Carbon" },
    { id: "zz-local/claude-opus-4.6", label: "Claude Opus 4.6" },
  ];
  const qualified = parseTerminalModelAndThinking(
    "omp",
    "⠴ 3m > ⬢ Gemini 4 Argon · ◉ max ▶──45%──┃──1M ×1─",
    catalog,
  );
  assert.deepEqual(qualified, { currentModel: "zz-local/gemini-4-argon", currentThinking: "max" });

  // ANSI escapes and full multi-line terminal screens still extract the active bottom bar cleanly.
  const ansiScreen = [
    "Previous reply mentioned 2h and Gemini 4 Carbon earlier.",
    "────────────────────────────────────────────────────────",
    "> ",
    "╰───────────────────────────────────────────────────────",
    "\x1b[35m⠋ 1h20m > \x1b[1m⬢ Gemini 4 Argon\x1b[0m · \x1b[33m◉ max\x1b[0m ▶──45%──┃──1M ×1─",
  ].join("\n");
  assert.deepEqual(parseTerminalModelAndThinking("omp", ansiScreen, catalog), {
    currentModel: "zz-local/gemini-4-argon",
    currentThinking: "max",
  });
  assert.deepEqual(parseTerminalModelAndThinking("pi", "⠧ 45s > ⬢ Gemini 4 Argon · ◉ low ▶──5%──┃──1M"), {
    currentModel: "gemini-4-argon",
    currentThinking: "low",
  });
});

// ============================================================================
// 2. Issue #40 Part 2 — ObservedModels Stability, Post-Switch Reconcile & False Working
// ============================================================================

test("I40-02a: ObservedModels preserves provider-qualified model & thinking across 5,000 alternating scans with 0 flips", () => {
  assert.equal(preserveProviderQualifiedModel("gemini-4-argon", "zz-local/gemini-4-argon"), "zz-local/gemini-4-argon");
  assert.equal(
    preserveProviderQualifiedModel("other-prov/gemini-4-argon", "zz-local/gemini-4-argon"),
    "other-prov/gemini-4-argon",
  );
  assert.equal(preserveProviderQualifiedModel("claude-sonnet-4-6", "zz-local/gemini-4-argon"), "claude-sonnet-4-6");
  assert.equal(preserveProviderQualifiedModel(undefined, "zz-local/gemini-4-argon"), "zz-local/gemini-4-argon");

  const obs = new ObservedModels();
  const baseAgent = makeAgent({
    model: "zz-local/gemini-4-argon",
    thinkingLevel: "max",
  });
  obs.project(baseAgent);

  // Initial lock from catalog-aware observation.
  const locked = obs.observe(baseAgent, {
    currentModel: "zz-local/gemini-4-argon",
    currentThinking: "max",
  });
  assert.equal(locked, true);
  const lockedGen = obs.version(baseAgent);
  assert.ok(lockedGen, "expected generation symbol after initial lock");

  // 5,000 alternating observations mixing provider-qualified catalog ID and bare leaf without thinking.
  let flips = 0;
  for (let i = 0; i < 5_000; i += 1) {
    const changed =
      i % 2 === 0
        ? obs.observe(baseAgent, { currentModel: "gemini-4-argon", currentThinking: undefined })
        : obs.observe(baseAgent, { currentModel: "zz-local/gemini-4-argon", currentThinking: "max" });
    if (changed) flips += 1;
  }

  assert.equal(flips, 0, "alternating provider/slug and bare slug must produce 0 flips");
  assert.equal(obs.version(baseAgent), lockedGen, "generation must not churn when model leaf matches");
  assert.deepEqual(obs.selection(baseAgent), {
    currentModel: "zz-local/gemini-4-argon",
    currentThinking: "max",
  });

  // Bare raw metadata snapshot must not strip provider prefix or wipe thinking.
  const projectedBare = obs.project({ ...baseAgent, model: "gemini-4-argon" });
  assert.equal(projectedBare.model, "zz-local/gemini-4-argon");
  assert.equal(projectedBare.thinkingLevel, "max");

  // Genuine switch to a different model MUST succeed cleanly.
  assert.equal(obs.observe(baseAgent, { currentModel: "claude-sonnet-4-6" }), true);
  assert.equal(obs.selection(baseAgent)?.currentModel, "claude-sonnet-4-6");
  assert.equal(obs.selection(baseAgent)?.currentThinking, undefined);

  // Genuine switch to a different provider for the same leaf MUST succeed cleanly.
  assert.equal(
    obs.observe(baseAgent, { currentModel: "other-prov/gemini-4-argon", currentThinking: "high" }),
    true,
  );
  assert.deepEqual(obs.selection(baseAgent), {
    currentModel: "other-prov/gemini-4-argon",
    currentThinking: "high",
  });
});

test("I40-02b: reconcilePostSwitchObservedModel drops stale pre-switch echoes and upgrades bare confirmed leaves", () => {
  // 1. Stale pre-switch footer echo right after switch is dropped cleanly.
  const staleEcho = reconcilePostSwitchObservedModel({
    observed: { currentModel: "gemini-4-argon", currentThinking: "max" },
    requestedModel: "zz-local/claude-sonnet-4.6",
    requestedThinking: "medium",
    previousModel: "zz-local/gemini-4-argon",
    previousThinking: "max",
  });
  assert.deepEqual(staleEcho, {});

  // 2. Bare observed leaf matching requested provider/slug is upgraded cleanly.
  const upgraded = reconcilePostSwitchObservedModel({
    observed: { currentModel: "claude-sonnet-4.6", currentThinking: "medium" },
    requestedModel: "zz-local/claude-sonnet-4.6",
    requestedThinking: "medium",
    previousModel: "zz-local/gemini-4-argon",
    previousThinking: "max",
  });
  assert.deepEqual(upgraded, {
    currentModel: "zz-local/claude-sonnet-4.6",
    currentThinking: "medium",
  });

  // 3. Real confirmed switch to another model is preserved untouched.
  const realConfirmed = reconcilePostSwitchObservedModel({
    observed: { currentModel: "zz-local/gemini-4-carbon", currentThinking: "high" },
    requestedModel: "zz-local/claude-sonnet-4.6",
    previousModel: "zz-local/gemini-4-argon",
    previousThinking: "max",
  });
  assert.deepEqual(realConfirmed, {
    currentModel: "zz-local/gemini-4-carbon",
    currentThinking: "high",
  });

  // 4. Thinking-only change drops stale previous thinking echo while upgrading the leaf model.
  const thinkingSwitchStale = reconcilePostSwitchObservedModel({
    observed: { currentModel: "gemini-4-argon", currentThinking: "max" },
    requestedModel: "zz-local/gemini-4-argon",
    requestedThinking: "low",
    previousModel: "zz-local/gemini-4-argon",
    previousThinking: "max",
  });
  assert.deepEqual(thinkingSwitchStale, {
    currentModel: "zz-local/gemini-4-argon",
  });
});

test("I40-02c: isFalseOmpWorkingState recovers idle OMP cleanly with hard vetoes, keeping isFalseAntigravityWorkingState scoped", () => {
  const idleOmpScreen = [
    "Done updating files.",
    "──────────────────────────────────────────────",
    "> ",
    "╰─────────────────────────────────────────────",
    "π > ⬢ Gemini 4 Argon · ◉ max ▶──18%──┃──1M",
  ].join("\n");

  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "working", screen: idleOmpScreen }), true);
  assert.equal(isFalseOmpWorkingState({ harness: "pi", status: "working", screen: idleOmpScreen }), true);
  assert.equal(isFalseWorkingState({ harness: "omp", status: "working", screen: idleOmpScreen }), true);
  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "idle", screen: idleOmpScreen }), false);

  // Hard veto 1: active braille spinner + elapsed timer (`⠴ 3m >`).
  const activeSpinnerScreen = [
    "──────────────────────────────────────────────",
    "> ",
    "╰─────────────────────────────────────────────",
    "⠴ 3m > ⬢ Gemini 4 Argon · ◉ max ▶──45%──┃──1M",
  ].join("\n");
  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "working", screen: activeSpinnerScreen }), false);
  assert.equal(isFalseWorkingState({ harness: "omp", status: "working", screen: activeSpinnerScreen }), false);

  // Hard veto 2: interrupt symbol `⎋` visible even alongside `π >`.
  const interruptIconScreen = [
    "Running command  ⎋",
    "──────────────────────────────────────────────",
    "> ",
    "╰─────────────────────────────────────────────",
    "π > ⬢ Gemini 4 Argon · ◉ max",
  ].join("\n");
  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "working", screen: interruptIconScreen }), false);

  // Hard veto 3: `esc to interrupt` hint visible.
  const escInterruptScreen = [
    "Streaming tool output (esc to interrupt)",
    "──────────────────────────────────────────────",
    "> ",
    "╰─────────────────────────────────────────────",
    "π > ⬢ Gemini 4 Argon · ◉ max",
  ].join("\n");
  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "working", screen: escInterruptScreen }), false);

  // Hard veto 4: interactive choice menu active (`detectScreenInteraction` returns non-null).
  const interactiveMenuScreen = [
    "Choose an action:",
    "❯ 1. Apply changes",
    "  2. Abort",
    "╰─────────────────────────────────────────────",
    "π > ⬢ Gemini 4 Argon · ◉ max",
  ].join("\n");
  assert.ok(
    detectScreenInteraction(interactiveMenuScreen, { harness: "omp" }),
    "fixture must trigger detectScreenInteraction",
  );
  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "working", screen: interactiveMenuScreen }), false);

  // Protected test compatibility: isFalseAntigravityWorkingState returns false for omp/claude-code.
  const idleAgyScreen = [
    "Task completed.",
    "──────────────────────────────────────────────",
    "> ",
    "──────────────────────────────────────────────",
    "auto · Gemini 4 Argon · 14% ctx · idle",
  ].join("\n");
  assert.equal(isFalseAntigravityWorkingState({ harness: "omp", status: "working", screen: idleAgyScreen }), false);
  assert.equal(
    isFalseAntigravityWorkingState({ harness: "claude-code", status: "working", screen: idleAgyScreen }),
    false,
  );
  assert.equal(
    isFalseAntigravityWorkingState({ harness: "antigravity", status: "working", screen: idleAgyScreen }),
    true,
  );
  assert.equal(isFalseWorkingState({ harness: "antigravity", status: "working", screen: idleAgyScreen }), true);
});

// ============================================================================
// 3. Issue #40 Part 1 & A1 — Linux WebKit2GTK Caps, OSC Throttle, Fast Attach
// ============================================================================

test("I40-03a: Linux WebKit2GTK UA detection, WebGL pool limit, and zero idle warm slots", () => {
  assert.equal(isLinuxWebKitUserAgent(LINUX_WEBKIT_UA), true);
  assert.equal(isLinuxWebKitUserAgent(MAC_WEBKIT_UA), false);
  assert.equal(isLinuxWebKitUserAgent(LINUX_CHROME_UA), false);
  assert.equal(isLinuxWebKitUserAgent(ANDROID_MOBILE_UA), false);

  assert.equal(MAX_LINUX_WEBKIT_WEBGL_POOL, 2);
  assert.equal(resolveIdleWarmWebglCap(1, true), 0);
  assert.equal(resolveIdleWarmWebglCap(3, true), 0);
  assert.equal(resolveIdleWarmWebglCap(0, false), 0);
  assert.ok(resolveIdleWarmWebglCap(2, false) >= 1, "macOS/non-Linux active desktop keeps warm slots");

  // Verify resolveWebglPoolLimit() respects Linux WebKit2GTK UA cleanly.
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: LINUX_WEBKIT_UA, platform: "Linux x86_64", maxTouchPoints: 0 },
    });
    assert.equal(resolveWebglPoolLimit(), MAX_LINUX_WEBKIT_WEBGL_POOL);
  } finally {
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
});

test("I40-03b: ShellWork hot agent tab caps and TerminalSurface compact initial local attach history", () => {
  assert.equal(MAX_LINUX_WEBKIT_HOT_AGENT_TABS, 3);
  assert.equal(MEMORY_PRESSURE_HOT_AGENT_TABS, 1);
  assert.equal(MAX_HOT_MOUNTED_AGENT_TABS, 10);

  assert.equal(resolveHotAgentTabCap({ userAgent: LINUX_WEBKIT_UA }), 3);
  assert.equal(resolveHotAgentTabCap({ userAgent: LINUX_WEBKIT_UA, memoryPressure: true }), 1);
  assert.equal(resolveHotAgentTabCap({ userAgent: MAC_WEBKIT_UA, memoryPressure: true }), 1);
  assert.equal(resolveHotAgentTabCap({ userAgent: MAC_WEBKIT_UA }), 10);

  // Compact visible-screen-first initial local attach history (strictly < 1200).
  for (const rows of [24, 40, 72, 200, 10_000]) {
    const desktopHistory = resolveInitialLocalAttachHistory(rows, { linuxWebKit: false });
    assert.ok(
      desktopHistory > 0 && desktopHistory <= 400 && desktopHistory < 1200,
      `desktop rows=${rows} -> expected 1..400, got ${desktopHistory}`,
    );
    const linuxHistory = resolveInitialLocalAttachHistory(rows, { linuxWebKit: true });
    assert.ok(
      linuxHistory > 0 && linuxHistory <= 200 && linuxHistory < 1200,
      `linux rows=${rows} -> expected 1..200, got ${linuxHistory}`,
    );
    assert.ok(linuxHistory <= desktopHistory);
  }

  // Adversarial invalid row values degrade safely without NaN or throwing.
  for (const badRows of [0, -1, -999, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const d = resolveInitialLocalAttachHistory(badRows, { linuxWebKit: false });
    const l = resolveInitialLocalAttachHistory(badRows, { linuxWebKit: true });
    assert.ok(Number.isInteger(d) && d > 0 && d <= 400, `bad desktop rows=${badRows} -> ${d}`);
    assert.ok(Number.isInteger(l) && l > 0 && l <= 200, `bad linux rows=${badRows} -> ${l}`);
  }
});

test("I40-03c: host.ts isPureOscTitleChunk matches only complete OSC 0/1/2 title sequences and never swallows real PTY output", () => {
  assert.ok(OSC_ONLY_TITLE_MIN_INTERVAL_MS >= 500, "OSC title throttle interval must be >= 500ms");

  const enc = (s: string) => Buffer.from(s, "utf8");

  // Pure OSC 0/1/2 title sequences (BEL and ST terminators, single and concatenated).
  assert.equal(isPureOscTitleChunk(enc("\x1b]0;⠋ working\x07")), true);
  assert.equal(isPureOscTitleChunk(enc("\x1b]1;tab title\x07")), true);
  assert.equal(isPureOscTitleChunk(enc("\x1b]2;title\x1b\\")), true);
  assert.equal(isPureOscTitleChunk(enc("\x1b]0;⠋ step 1\x07\x1b]2;step 2\x1b\\")), true);

  // Real PTY output, mixed title+text, CSI cursor moves, non-title OSC, or malformed/unterminated sequences.
  assert.equal(isPureOscTitleChunk(enc("")), false);
  assert.equal(isPureOscTitleChunk(enc("hello world\r\n")), false);
  assert.equal(isPureOscTitleChunk(enc("\x1b]0;⠋ working\x07real output")), false);
  assert.equal(isPureOscTitleChunk(enc("prefix\x1b]0;⠋ working\x07")), false);
  assert.equal(isPureOscTitleChunk(enc("\x1b[2J\x1b[H")), false);
  assert.equal(isPureOscTitleChunk(enc("\x1b]0;⠋ working\x07\x1b[32mok\x1b[0m")), false);
  assert.equal(isPureOscTitleChunk(enc("\x1b]8;;https://example.com\x07")), false);
  assert.equal(isPureOscTitleChunk(enc("\x1b]52;c;YWJj\x07")), false);
  assert.equal(isPureOscTitleChunk(enc("\x1b]0;unterminated title")), false);
  assert.equal(isPureOscTitleChunk(enc("\x1b]0;bad\x1b[31m\x07")), false);
});

test("I40-03d: Structural guardrails for Linux malloc tune, /proc descendant WebView tracking, memory-pressure wiring, and hidden modelMeta gate", () => {
  const mainRs = readFileSync(path.resolve(REPO_ROOT, "apps/desktop/src-tauri/src/main.rs"), "utf8");
  assert.match(mainRs, /MALLOC_MMAP_THRESHOLD_/);

  const resourcesRs = readFileSync(path.resolve(REPO_ROOT, "apps/desktop/src-tauri/src/resources.rs"), "utf8");
  assert.match(resourcesRs, /fn\s+parse_proc_stat_fields\b/);
  assert.match(resourcesRs, /fn\s+sum_linux_descendant_webview_usage\b/);
  assert.match(resourcesRs, /"pocket:memory-pressure"/);

  const desktopShellTsx = readFileSync(path.resolve(REPO_ROOT, "apps/desktop/src/shell/DesktopShell.tsx"), "utf8");
  assert.match(desktopShellTsx, /!document\.hasFocus\(\)/);
  assert.match(desktopShellTsx, /"pocket:memory-pressure"/);

  const agentsViewTsx = readFileSync(path.resolve(REPO_ROOT, "apps/desktop/src/views/AgentsView.tsx"), "utf8");
  assert.match(agentsViewTsx, /enabled:\s*chatVisited\s*&&\s*visible\b/);
});

// ============================================================================
// 4. A2 — Unified Protocol TodoProjection, Antigravity Boundaries & Claude Tasks
// ============================================================================

test("I40-04a: Unified protocol TodoProjection & extractTodoListFromEvents retire Antigravity lists on compact/user_message and recover on next update_steps", async () => {
  const todoMod =
    typeof (protocolMod as Record<string, unknown>).TodoProjection === "function" &&
    typeof (protocolMod as Record<string, unknown>).extractTodoListFromEvents === "function"
      ? protocolMod
      : await import("../../packages/protocol/src/todoProjection.ts");

  const { TodoProjection, extractTodoListFromEvents } = todoMod as {
    TodoProjection: typeof import("../../packages/protocol/src/todoProjection.ts").TodoProjection;
    extractTodoListFromEvents: typeof import("../../packages/protocol/src/todoProjection.ts").extractTodoListFromEvents;
  };
  assert.equal(typeof TodoProjection, "function");
  assert.equal(typeof extractTodoListFromEvents, "function");

  const session = "antigravity:sess-retire";
  const stepCall = (pos: number, ts: number, steps: Array<{ title: string; status: string }>): ConvEvent => ({
    id: `ev-${pos}`,
    session,
    ts,
    pos: String(pos),
    kind: "tool_call",
    call_id: `call-${pos}`,
    name: "update_steps",
    input: { steps },
  });

  // Scenario A: Antigravity update_steps followed by system(subtype: "compact") retires list into empty tombstone.
  const compactBoundaryTs = 1_760_000_200_000;
  const compactEvents: ConvEvent[] = [
    stepCall(1, 1_760_000_100_000, [
      { title: "Audit memory", status: "done" },
      { title: "Patch renderer", status: "in_progress" },
    ]),
    {
      id: "ev-2",
      session,
      ts: compactBoundaryTs,
      pos: "2",
      kind: "system",
      subtype: "compact",
      text: "Context compacted at checkpoint",
    },
  ];

  const compactProj = new TodoProjection(session, "antigravity");
  assert.equal(compactProj.observe(compactEvents[0]!), true);
  assert.equal(compactProj.list?.items.length, 2);
  assert.equal(compactProj.hasTurnBoundary(), false);

  assert.equal(compactProj.observe(compactEvents[1]!), true);
  assert.deepEqual(compactProj.list?.items, []);
  assert.equal(compactProj.list?.updatedAt, compactBoundaryTs);
  assert.equal(compactProj.list?.summary.total, 0);
  assert.equal(compactProj.hasTurnBoundary(), true);

  const compactExtracted = extractTodoListFromEvents(compactEvents, "antigravity", { preserveEmptyClear: true });
  assert.ok(compactExtracted, "preserveEmptyClear must surface retired empty tombstone");
  assert.deepEqual(compactExtracted.items, []);
  assert.equal(compactExtracted.updatedAt, compactBoundaryTs);

  // Subsequent update_steps in new turn clears boundary and displays new steps.
  const nextTurnEv = stepCall(3, 1_760_000_300_000, [{ title: "Verify new turn", status: "in_progress" }]);
  assert.equal(compactProj.observe(nextTurnEv), true);
  assert.equal(compactProj.hasTurnBoundary(), false);
  assert.equal(compactProj.list?.items.length, 1);
  assert.equal(compactProj.list?.items[0]?.content, "Verify new turn");

  const afterNewTurnExtracted = extractTodoListFromEvents([...compactEvents, nextTurnEv], "antigravity", {
    preserveEmptyClear: true,
  });
  assert.equal(afterNewTurnExtracted?.items.length, 1);
  assert.equal(afterNewTurnExtracted?.items[0]?.content, "Verify new turn");

  // Scenario B: Antigravity update_steps followed by user_message also retires old list into empty tombstone.
  const userBoundaryTs = 1_760_000_400_000;
  const userMsgEvents: ConvEvent[] = [
    stepCall(10, 1_760_000_350_000, [{ title: "Previous turn checklist", status: "done" }]),
    {
      id: "ev-11",
      session,
      ts: userBoundaryTs,
      pos: "11",
      kind: "user_message",
      text: "Move on to the next task",
    },
  ];

  const userProj = new TodoProjection(session, "antigravity");
  assert.equal(userProj.observe(userMsgEvents[0]!), true);
  assert.equal(userProj.hasTurnBoundary(), false);
  assert.equal(userProj.observe(userMsgEvents[1]!), true);
  assert.deepEqual(userProj.list?.items, []);
  assert.equal(userProj.list?.updatedAt, userBoundaryTs);
  assert.equal(userProj.hasTurnBoundary(), true);

  const userExtracted = extractTodoListFromEvents(userMsgEvents, "antigravity", { preserveEmptyClear: true });
  assert.ok(userExtracted);
  assert.deepEqual(userExtracted.items, []);
  assert.equal(userExtracted.updatedAt, userBoundaryTs);

  const freshAfterUser = stepCall(12, 1_760_000_450_000, [
    { title: "Fresh step 1", status: "in_progress" },
    { title: "Fresh step 2", status: "pending" },
  ]);
  assert.equal(userProj.observe(freshAfterUser), true);
  assert.equal(userProj.hasTurnBoundary(), false);
  assert.equal(userProj.list?.items.length, 2);
  assert.equal(userProj.list?.items[0]?.content, "Fresh step 1");
});

test("I40-04b: readAntigravityLatestStepsEvent stops at CHECKPOINT and USER_INPUT boundaries with zero zombie resurrection", async () => {
  const tmpHome = mkdtempSync(path.join(tmpdir(), "herdr-i40-agy-steps-"));
  try {
    const logsDir = path.join(tmpHome, ".gemini", "antigravity-cli", "brain", "sess-agy", ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const compactPath = path.join(logsDir, "transcript.jsonl");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");

    const buildTranscript = (opts: { includeCheckpoint: boolean; includeUserInput: boolean; includeFreshAfter: boolean }) => {
      const lines: string[] = [];
      for (let i = 1; i <= 350; i += 1) {
        if (i === 100) {
          lines.push(
            JSON.stringify({
              step_index: 100,
              type: "PLANNER_RESPONSE",
              created_at: "2026-12-10T03:00:00Z",
              tool_calls: [
                {
                  name: "update_steps",
                  args: {
                    steps: [
                      { status: "done", title: "Zombie Old Step 1" },
                      { status: "in_progress", title: "Zombie Old Step 2" },
                    ],
                  },
                },
              ],
            }),
          );
        } else if (i === 200 && opts.includeCheckpoint) {
          lines.push(
            JSON.stringify({
              step_index: 200,
              type: "CHECKPOINT",
              created_at: "2026-12-10T03:10:00Z",
            }),
          );
        } else if (i === 300 && opts.includeUserInput) {
          lines.push(
            JSON.stringify({
              step_index: 300,
              type: "USER_INPUT",
              created_at: "2026-12-10T03:20:00Z",
              content: "Start the next user turn",
            }),
          );
        } else if (i === 320 && opts.includeFreshAfter) {
          lines.push(
            JSON.stringify({
              step_index: 320,
              type: "PLANNER_RESPONSE",
              created_at: "2026-12-10T03:25:00Z",
              tool_calls: [
                {
                  name: "update_steps",
                  args: {
                    steps: [
                      { status: "in_progress", title: "Fresh Active Step" },
                      { status: "pending", title: "Fresh Pending Step" },
                    ],
                  },
                },
              ],
            }),
          );
        } else {
          lines.push(
            JSON.stringify({
              step_index: i,
              type: "TOOL_RESPONSE",
              created_at: "2026-12-10T03:30:00Z",
              output: "ok",
            }),
          );
        }
      }
      writeFileSync(compactPath, lines[0]! + "\n", "utf8");
      writeFileSync(fullPath, lines.join("\n") + "\n", "utf8");
    };

    // 1. update_steps at line 100, CHECKPOINT at line 200, USER_INPUT at line 300 -> undefined (zero zombie!).
    buildTranscript({ includeCheckpoint: true, includeUserInput: true, includeFreshAfter: false });
    assert.equal(
      await readAntigravityLatestStepsEvent("antigravity:sess-agy", compactPath, tmpHome),
      undefined,
      "must NOT resurrect update_steps before CHECKPOINT + USER_INPUT",
    );

    // 2. CHECKPOINT alone still blocks resurrection of older update_steps.
    buildTranscript({ includeCheckpoint: true, includeUserInput: false, includeFreshAfter: false });
    assert.equal(
      await readAntigravityLatestStepsEvent("antigravity:sess-agy", compactPath, tmpHome),
      undefined,
      "must NOT resurrect update_steps before CHECKPOINT",
    );

    // 3. USER_INPUT alone still blocks resurrection of older update_steps.
    buildTranscript({ includeCheckpoint: false, includeUserInput: true, includeFreshAfter: false });
    assert.equal(
      await readAntigravityLatestStepsEvent("antigravity:sess-agy", compactPath, tmpHome),
      undefined,
      "must NOT resurrect update_steps before USER_INPUT",
    );

    // 4. Fresh update_steps AFTER the latest USER_INPUT / CHECKPOINT IS returned cleanly.
    buildTranscript({ includeCheckpoint: true, includeUserInput: true, includeFreshAfter: true });
    const freshEv = await readAntigravityLatestStepsEvent("antigravity:sess-agy", compactPath, tmpHome);
    assert.ok(freshEv, "update_steps after latest USER_INPUT/CHECKPOINT must be returned");
    assert.equal(freshEv.kind, "tool_call");
    assert.equal(freshEv.name, "update_steps");

    const { TodoProjection } = await import("../../packages/protocol/src/todoProjection.ts");
    const proj = new TodoProjection("antigravity:sess-agy", "antigravity");
    assert.equal(proj.observe(freshEv), true);
    assert.deepEqual(
      proj.list?.items.map((item) => [item.content, item.status]),
      [
        ["Fresh Active Step", "in_progress"],
        ["Fresh Pending Step", "pending"],
      ],
    );
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("I40-04c: nativeTodoEvent reads Claude ~/.claude/tasks/<session>/*.json with numeric sort, deleted filtering, symlink refusal, and newest-mtime precedence", async () => {
  const { TodoProjection } = await import("../../packages/protocol/src/todoProjection.ts");
  const tmpHome = mkdtempSync(path.join(tmpdir(), "herdr-i40-claude-tasks-"));
  try {
    const tasksDir = path.join(tmpHome, ".claude", "tasks", "sess123");
    const todosDir = path.join(tmpHome, ".claude", "todos");
    mkdirSync(tasksDir, { recursive: true });
    mkdirSync(todosDir, { recursive: true });

    const f1 = path.join(tasksDir, "1.json");
    const f2 = path.join(tasksDir, "2.json");
    const f3 = path.join(tasksDir, "3.json");
    const f10 = path.join(tasksDir, "10.json");

    writeFileSync(f10, JSON.stringify({ id: "10", subject: "Tenth task", status: "pending" }), "utf8");
    writeFileSync(
      f2,
      JSON.stringify({ id: "2", subject: "Second task", status: "in_progress", activeForm: "Working on second" }),
      "utf8",
    );
    writeFileSync(f3, JSON.stringify({ id: "3", subject: "Deleted task", status: "deleted" }), "utf8");
    writeFileSync(f1, JSON.stringify({ id: "1", subject: "First task", status: "completed" }), "utf8");

    // 1. Reads tasks/<session>/*.json, skips status:"deleted", sorts numerically (1, 2, 10 — not 1, 10, 2).
    const tasksOnlyEv = await nativeTodoEvent("claude:sess123", tmpHome);
    assert.ok(tasksOnlyEv, "expected nativeTodoEvent to read ~/.claude/tasks/sess123/*.json");
    assert.equal(tasksOnlyEv.kind, "tool_call");
    const proj1 = new TodoProjection("claude:sess123", "claude");
    assert.equal(proj1.observe(tasksOnlyEv), true);
    assert.deepEqual(
      proj1.list?.items.map((item) => [item.id, item.content, item.status]),
      [
        ["1", "First task", "completed"],
        ["2", "Second task", "in_progress"],
        ["10", "Tenth task", "pending"],
      ],
    );

    // 2. Refuses file symlinks inside tasks/<session>/ and refuses symlinked session directory.
    const outsideFile = path.join(tmpHome, "outside-task.json");
    writeFileSync(outsideFile, JSON.stringify({ id: "4", subject: "Leaked outside secret", status: "pending" }), "utf8");
    const symTaskFile = path.join(tasksDir, "4.json");
    symlinkSync(outsideFile, symTaskFile);

    const afterFileSymlinkEv = await nativeTodoEvent("claude:sess123", tmpHome);
    assert.ok(afterFileSymlinkEv);
    const projSymFile = new TodoProjection("claude:sess123", "claude");
    assert.equal(projSymFile.observe(afterFileSymlinkEv), true);
    assert.equal(
      projSymFile.list?.items.some((item) => item.content.includes("Leaked outside secret")),
      false,
      "symlinked task file MUST be refused",
    );
    rmSync(symTaskFile);

    const outsideDir = path.join(tmpHome, "outside-tasks-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      path.join(outsideDir, "1.json"),
      JSON.stringify({ id: "1", subject: "Escaped dir task", status: "pending" }),
      "utf8",
    );
    symlinkSync(outsideDir, path.join(tmpHome, ".claude", "tasks", "sess-sym"));
    assert.equal(
      await nativeTodoEvent("claude:sess-sym", tmpHome),
      undefined,
      "symlinked tasks/<session> directory MUST be refused",
    );

    // 3. Prefers whichever of tasks/ vs todos/ has newer mtime.
    const todosFile = path.join(todosDir, "sess123.json");
    writeFileSync(
      todosFile,
      JSON.stringify([{ id: "legacy-1", content: "Legacy todos item", status: "in_progress" }]),
      "utf8",
    );

    const tOld = 1_760_000_000;
    const tMid = 1_760_000_120;
    const tNew = 1_760_000_240;

    // Case 3a: tasks/ newer than todos/ -> prefers tasks/.
    utimesSync(todosFile, tOld, tOld);
    for (const p of [f1, f2, f3, f10, tasksDir]) utimesSync(p, tMid, tMid);
    const preferTasksEv = await nativeTodoEvent("claude:sess123", tmpHome);
    assert.ok(preferTasksEv);
    const projTasksWin = new TodoProjection("claude:sess123", "claude");
    assert.equal(projTasksWin.observe(preferTasksEv), true);
    assert.equal(projTasksWin.list?.items[0]?.content, "First task");

    // Case 3b: todos/ newer than tasks/ -> prefers todos/.
    utimesSync(todosFile, tNew, tNew);
    const preferTodosEv = await nativeTodoEvent("claude:sess123", tmpHome);
    assert.ok(preferTodosEv);
    const projTodosWin = new TodoProjection("claude:sess123", "claude");
    assert.equal(projTodosWin.observe(preferTodosEv), true);
    assert.deepEqual(
      projTodosWin.list?.items.map((item) => [item.id, item.content, item.status]),
      [["legacy-1", "Legacy todos item", "in_progress"]],
    );

    // Case 3c: tasks/ updated even newer than todos/ -> switches back to tasks/.
    const tNewest = 1_760_000_360;
    utimesSync(f2, tNewest, tNewest);
    utimesSync(tasksDir, tNewest, tNewest);
    const preferTasksAgainEv = await nativeTodoEvent("claude:sess123", tmpHome);
    assert.ok(preferTasksAgainEv);
    const projTasksAgain = new TodoProjection("claude:sess123", "claude");
    assert.equal(projTasksAgain.observe(preferTasksAgainEv), true);
    assert.equal(projTasksAgain.list?.items[0]?.content, "First task");
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});
