/**
 * Permanent deterministic regression, guardrail, fuzz & stress suite for v0.3.18:
 *
 * - B-318-CSS-01: Static `:has()` elimination & GPU idle/hidden animation shutdown guardrails across
 *   all `apps/desktop/src/styles/*.css` files and `DesktopShell.tsx`.
 * - B-318-MEM-01: macOS WKWebView RSS/CPU Rust telemetry (`resources.rs`), dual-tier soft/hard
 *   memory-pressure hysteresis, `ShellWork.tsx` subscription slicing & hidden `memo(TabStage)` freeze,
 *   plus 1,000-step pressure oscillation stress test on `resolveHotAgentTabCap` / `resolveHotTotalPaneCap`
 *   / `selectHotMountedTabIds`.
 * - B-318-PERF-01: Single-line zero-reflow composer typing (`resizeComposerTextarea` 500-keystroke
 *   stress test with 0 forced `scrollHeight` reads + exact recalculation on slow paths) and bounded
 *   foreground/hidden DOM event window (`computeBoundedChatTailWindow` 1,000-step stress test +
 *   shared-`pos` atomicity + `CHAT_DOM_HIBERNATE_*` preservation).
 * - B-318-ATT-01: Inline attachment reconciliation (`reconcileAttachmentsWithComposerText`) across
 *   all deletion/mutation gestures + 2,000-step deterministic fuzz + `AgentsView.tsx` wiring check.
 * - B-318-CODEX-01: Codex multi-segment footer parsing (`parseCodexFooterThreadName`), Markdown-stripped
 *   screen dialogue anchors (`extractCodexScreenAnchors`), and temp-dir `SessionHints.codexScreenSession`
 *   deterministic same-name root vs `forked_from_id` fork disambiguation + `/clear` isolation.
 * - B-318-WEBRTC-01: Hostd VM/container virtual bridge ICE & SDP filtering, physical-over-VPN ranking,
 *   desktop slow-read RPC stall-eviction immunity, Portal P2P preference, 2-sample post-warmup recovery,
 *   Portal direct reprobe cooldown, and `summarizeDirectOpenErrors` race error aggregation.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConvEvent, RpcMethod } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const TEST_DIR = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const HOSTD_PKG_PATH = path.resolve(REPO_ROOT, "apps/hostd/package.json");
const HOSTD_PKG_URL = pathToFileURL(HOSTD_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const STYLES_DIR = path.resolve(DESKTOP_ROOT, "src/styles");

const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const hostdRequire = createRequire(HOSTD_PKG_PATH);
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
      return { url: "herdr-v318-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-v318-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-v318-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "@xterm/xterm") {
      return { url: "herdr-v318-stub:xterm", shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/addon-")) {
      return { url: "herdr-v318-stub:xterm-addon", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v318-stub:asset", shortCircuit: true };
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
      if (
        (err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" &&
        parentIsRepo &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:") &&
        !specifier.startsWith("herdr-v318-stub:")
      ) {
        for (const [pkgUrl, req] of [
          [DESKTOP_PKG_URL, desktopRequire],
          [HOSTD_PKG_URL, hostdRequire],
        ] as const) {
          try {
            return nextResolve(specifier, { ...context, parentURL: pkgUrl });
          } catch {
            // fall through
          }
          try {
            const resolved = req.resolve(specifier);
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
    if (url === "herdr-v318-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-v318-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v318-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v318-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url === "herdr-v318-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal { constructor() {} }" };
    }
    if (url === "herdr-v318-stub:xterm-addon") {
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

const {
  MAX_HOT_MOUNTED_AGENT_TABS,
  MAX_HOT_MOUNTED_TOTAL_PANES,
  MEMORY_PRESSURE_HOT_AGENT_TABS,
  MEMORY_PRESSURE_HOT_TOTAL_PANES,
  SOFT_MEMORY_PRESSURE_HOT_AGENT_TABS,
  SOFT_MEMORY_PRESSURE_HOT_TOTAL_PANES,
  resolveHotAgentTabCap,
  resolveHotTotalPaneCap,
  selectHotMountedTabIds,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx")).href
)) as typeof import("../../apps/desktop/src/shell/ShellWork");

const {
  invalidateComposerTextareaCache,
  reconcileAttachmentsWithComposerText,
  resizeComposerTextarea,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/composerKeys.ts")).href
)) as typeof import("../../apps/desktop/src/lib/composerKeys");

const {
  CHAT_FOREGROUND_KEEP_EVENTS,
  CHAT_FOREGROUND_MAX_EVENTS,
  CHAT_HIDDEN_TRIM_DELAY_MS,
  CHAT_HIDDEN_TRIM_KEEP_EVENTS,
  CHAT_HIDDEN_TRIM_MAX_EVENTS,
  computeBoundedChatTailWindow,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx")).href
)) as typeof import("../../apps/desktop/src/views/AgentsView");

const {
  SessionHints,
  extractCodexScreenAnchors,
  parseCodexFooterThreadName,
} = await import("../../apps/hostd/src/sessionhint.ts");

const {
  collectVirtualBridgeAddresses,
  directAddrs,
  isVirtualBridgeInterface,
  rankDirectInterfacePriority,
} = await import("../../apps/hostd/src/direct.ts");

const {
  isAllowedWebRtcCandidateLine,
  sanitizeWebRtcSdp,
  selectWebRtcIceInterfaceAddresses,
  shouldAllowWebRtcIceAddress,
} = await import("../../apps/hostd/src/webrtc.ts");

const {
  DirectError,
  WEBRTC_BIDIRECTIONAL_STALE_MS,
  WEBRTC_LONG_SERVER_METHODS,
  WEBRTC_RECOVERY_HEALTHY_SAMPLES,
  canPortalUseWebRtc,
  canStreamUseDirectTransport,
  computeWebRtcStreamRttBudgetMs,
  isCleanWebRtcRecoverySample,
  shouldSkipWebRtcStallPenaltyForLongRpc,
  summarizeDirectOpenErrors,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/direct.ts")).href
)) as typeof import("../../apps/desktop/src/lib/direct");

const {
  PORTAL_DIRECT_REPROBE_COOLDOWN_MS,
  shouldNudgeDirectForPortal,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/relay.ts")).href
)) as typeof import("../../apps/desktop/src/lib/relay");

const MAC_WEBKIT_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const LINUX_WEBKIT_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)";

/** Deterministic Mulberry32 PRNG (zero Math.random usage for strict test hygiene). */
function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function stripLineAndBlockComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function makeConvEvent(id: string, pos?: string, text = "msg"): ConvEvent {
  return {
    id,
    kind: "assistant",
    text,
    ts: 1_760_000_000_000,
    ...(pos !== undefined ? { pos } : {}),
  } as ConvEvent;
}

// ============================================================================
// 1. B-318-CSS-01 — Static :has() & GPU Idle/Hidden Animation Pause Guardrails
// ============================================================================

describe("B-318-CSS-01: static :has() elimination & GPU idle/hidden pause guardrails", () => {
  test("zero unanchored :has(), zero .v3-main:has(, zero .chat-pane-layer...:has( across ALL desktop styles/*.css", () => {
    const cssFiles = readdirSync(STYLES_DIR)
      .filter((f) => f.endsWith(".css"))
      .sort((a, b) => a.localeCompare(b));
    assert.ok(cssFiles.length >= 5, `expected desktop CSS stylesheets in ${STYLES_DIR}`);

    const unanchoredViolations: string[] = [];
    const mainHasViolations: string[] = [];
    const chatLayerHasViolations: string[] = [];

    const unanchoredHasRe = /(?:^|[\s>+~,]):has\(/m;
    const v3MainHasRe = /\.v3-main:has\(/;
    const chatLayerHasRe = /\.chat-pane-layer[^\n{]*:has\(/;

    for (const file of cssFiles) {
      const stripped = stripCssComments(readFileSync(path.join(STYLES_DIR, file), "utf8"));
      const lines = stripped.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (unanchoredHasRe.test(line)) {
          unanchoredViolations.push(`${file}:${i + 1}: ${line.trim()}`);
        }
        if (v3MainHasRe.test(line)) {
          mainHasViolations.push(`${file}:${i + 1}: ${line.trim()}`);
        }
        if (chatLayerHasRe.test(line)) {
          chatLayerHasViolations.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      }
    }

    assert.deepEqual(unanchoredViolations, [], `unanchored :has() found:\n${unanchoredViolations.join("\n")}`);
    assert.deepEqual(mainHasViolations, [], `.v3-main:has( found:\n${mainHasViolations.join("\n")}`);
    assert.deepEqual(
      chatLayerHasViolations,
      [],
      `.chat-pane-layer...:has( found:\n${chatLayerHasViolations.join("\n")}`,
    );
  });

  test("explicit class-based replacement selectors exist in app.css, ai-browser-pip.css, terminal.css & chat-tools.css", () => {
    const appCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "app.css"), "utf8"));
    const pipCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "ai-browser-pip.css"), "utf8"));
    const termCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "terminal.css"), "utf8"));
    const chatToolsCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "chat-tools.css"), "utf8"));

    assert.ok(appCss.includes(".term-pane-layer.has-term-search"), "app.css must define .term-pane-layer.has-term-search");
    assert.ok(
      appCss.includes(".chat-pane-layer.is-active.has-rt-pin"),
      "app.css must define .chat-pane-layer.is-active.has-rt-pin",
    );
    assert.ok(appCss.includes(".has-ask-deck"), "app.css must define .has-ask-deck");
    assert.ok(appCss.includes(".has-queue"), "app.css must define .has-queue");
    assert.ok(appCss.includes(".has-overlay-pop"), "app.css must define .has-overlay-pop");
    assert.ok(pipCss.includes(".v3-main.has-term-search"), "ai-browser-pip.css must define .v3-main.has-term-search");
    assert.ok(
      termCss.includes(".v3-main.has-floating-aib-pip"),
      "terminal.css must define .v3-main.has-floating-aib-pip",
    );
    assert.ok(chatToolsCss.includes(".has-pane-find"), "chat-tools.css must define .has-pane-find");
  });

  test('data-window-hidden="1" and data-window-idle="1" GPU pause/disable rules exist in styles and are wired in DesktopShell.tsx', () => {
    const appCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "app.css"), "utf8"));
    const pipCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "ai-browser-pip.css"), "utf8"));
    const chatToolsCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "chat-tools.css"), "utf8"));
    const runtimeDockCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "runtime-dock.css"), "utf8"));
    const desktopShellSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/shell/DesktopShell.tsx"), "utf8"),
    );

    assert.match(
      appCss,
      /:root\[data-window-hidden="1"\]\s*\*[^{]*\{[^}]*animation:\s*none\s*!important/s,
      'app.css must disable animations under :root[data-window-hidden="1"]',
    );
    assert.match(
      appCss,
      /:root\[data-window-idle="1"\]\s*\*[^{]*\{[^}]*animation-play-state:\s*paused\s*!important/s,
      'app.css must pause animations under :root[data-window-idle="1"]',
    );
    assert.ok(pipCss.includes(':root[data-window-hidden="1"]'), "ai-browser-pip.css must handle data-window-hidden");
    assert.ok(pipCss.includes(':root[data-window-idle="1"]'), "ai-browser-pip.css must handle data-window-idle");
    assert.ok(chatToolsCss.includes(':root[data-window-hidden="1"]'), "chat-tools.css must handle data-window-hidden");
    assert.ok(chatToolsCss.includes(':root[data-window-idle="1"]'), "chat-tools.css must handle data-window-idle");
    assert.ok(runtimeDockCss.includes(':root[data-window-hidden="1"]'), "runtime-dock.css must handle data-window-hidden");
    assert.ok(runtimeDockCss.includes(':root[data-window-idle="1"]'), "runtime-dock.css must handle data-window-idle");

    assert.ok(
      desktopShellSrc.includes('document.documentElement.dataset.windowHidden = "1"'),
      "DesktopShell.tsx must set dataset.windowHidden",
    );
    assert.ok(
      desktopShellSrc.includes("delete document.documentElement.dataset.windowHidden"),
      "DesktopShell.tsx must clear dataset.windowHidden",
    );
    assert.ok(
      desktopShellSrc.includes('document.documentElement.dataset.windowIdle = "1"'),
      "DesktopShell.tsx must set dataset.windowIdle",
    );
    assert.ok(
      desktopShellSrc.includes("delete document.documentElement.dataset.windowIdle"),
      "DesktopShell.tsx must clear dataset.windowIdle",
    );
    assert.ok(
      desktopShellSrc.includes('"pocket:window-idle"'),
      "DesktopShell.tsx must dispatch pocket:window-idle",
    );
  });
});

// ============================================================================
// 2. B-318-MEM-01 — macOS WebKit Rust Telemetry, Dual-Tier Pressure & ShellWork
// ============================================================================

describe("B-318-MEM-01: macOS WebKit RSS/CPU telemetry, dual-tier memory pressure & ShellWork slicing", () => {
  test("resources.rs structural guardrail: guarded WKWebView PIDs, rusage/timebase, dual-tier thresholds, zero _networkProcessIdentifier calls", () => {
    const rawRust = readFileSync(path.join(DESKTOP_ROOT, "src-tauri/src/resources.rs"), "utf8");
    const rustCode = stripLineAndBlockComments(rawRust);

    assert.ok(rustCode.includes("_webProcessIdentifier"), "resources.rs must query _webProcessIdentifier");
    assert.ok(rustCode.includes("_gpuProcessIdentifier"), "resources.rs must query _gpuProcessIdentifier");
    assert.ok(rustCode.includes("respondsToSelector"), "resources.rs must guard private ObjC selectors with respondsToSelector");
    assert.ok(rustCode.includes("proc_pid_rusage"), "resources.rs must collect macOS helper rusage via proc_pid_rusage");
    assert.ok(rustCode.includes("mach_timebase_info"), "resources.rs must convert Mach ticks via mach_timebase_info");
    assert.match(rustCode, /const\s+WEBVIEW_MEMORY_SOFT_PRESSURE_MB\s*:\s*u64\s*=\s*500\s*;/);
    assert.match(rustCode, /const\s+WEBVIEW_MEMORY_PRESSURE_MB\s*:\s*u64\s*=\s*700\s*;/);
    assert.match(rustCode, /const\s+WEBVIEW_MEMORY_RECOVER_MB\s*:\s*u64\s*=\s*420\s*;/);
    assert.ok(rustCode.includes('"pocket:memory-pressure"'), "resources.rs must emit pocket:memory-pressure");
    assert.ok(rustCode.includes('"pocket:memory-pressure-clear"'), "resources.rs must emit pocket:memory-pressure-clear");
    assert.equal(
      rustCode.includes("_networkProcessIdentifier"),
      false,
      "resources.rs must NEVER call _networkProcessIdentifier (SIGTRAP hazard in WebKit)",
    );
  });

  test("ShellWork.tsx & DesktopShell.tsx structural guardrails: zero full-map liveStore subscriptions, memo(TabStage) hidden freeze & pressure-clear forwarding", () => {
    const shellWorkCode = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8"),
    );
    const desktopShellCode = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/shell/DesktopShell.tsx"), "utf8"),
    );

    const fullMapSubRe =
      /liveStore\.use\(\s*\(\s*(\w+)\s*\)\s*=>\s*(?:\{\s*return\s+)?\1\.(agents|devices|spaces)\b\s*(?:;\s*\})?\s*\)/g;
    const fullMapMatches = [...shellWorkCode.matchAll(fullMapSubRe)].map((m) => m[0]);
    assert.deepEqual(
      fullMapMatches,
      [],
      `ShellWork.tsx must not subscribe directly to full liveStore maps: ${fullMapMatches.join(", ")}`,
    );

    assert.match(shellWorkCode, /const\s+TabStage\s*=\s*memo\(/, "ShellWork.tsx must wrap TabStage in React.memo");
    assert.ok(
      shellWorkCode.includes("if (!prev.tabActive && !next.tabActive) return true;"),
      "memo(TabStage) comparator must freeze hidden tabs",
    );
    assert.ok(
      shellWorkCode.includes('"pocket:memory-pressure-clear"'),
      "ShellWork.tsx must listen for pocket:memory-pressure-clear",
    );
    assert.ok(
      desktopShellCode.includes('listen("pocket:memory-pressure-clear"') &&
        desktopShellCode.includes('new CustomEvent("pocket:memory-pressure-clear"'),
      "DesktopShell.tsx must forward Tauri pocket:memory-pressure-clear to window",
    );
  });

  test("resolveHotAgentTabCap, resolveHotTotalPaneCap & selectHotMountedTabIds: platform caps + 1,000-step pressure oscillation stress test", () => {
    assert.equal(MAX_HOT_MOUNTED_AGENT_TABS, 10);
    assert.equal(MAX_HOT_MOUNTED_TOTAL_PANES, 16);
    assert.equal(SOFT_MEMORY_PRESSURE_HOT_AGENT_TABS, 3);
    assert.equal(SOFT_MEMORY_PRESSURE_HOT_TOTAL_PANES, 6);
    assert.equal(MEMORY_PRESSURE_HOT_AGENT_TABS, 1);
    assert.equal(MEMORY_PRESSURE_HOT_TOTAL_PANES, 1);

    // macOS normal / soft / hard / hard-overrides-soft
    assert.equal(resolveHotAgentTabCap({ userAgent: MAC_WEBKIT_UA, platform: "MacIntel" }), 10);
    assert.equal(resolveHotTotalPaneCap({ userAgent: MAC_WEBKIT_UA, platform: "MacIntel" }), 16);
    assert.equal(
      resolveHotAgentTabCap({ userAgent: MAC_WEBKIT_UA, platform: "MacIntel", softMemoryPressure: true }),
      3,
    );
    assert.equal(
      resolveHotTotalPaneCap({ userAgent: MAC_WEBKIT_UA, platform: "MacIntel", softMemoryPressure: true }),
      6,
    );
    assert.equal(
      resolveHotAgentTabCap({ userAgent: MAC_WEBKIT_UA, platform: "MacIntel", memoryPressure: true }),
      1,
    );
    assert.equal(
      resolveHotTotalPaneCap({ userAgent: MAC_WEBKIT_UA, platform: "MacIntel", memoryPressure: true }),
      1,
    );
    assert.equal(
      resolveHotAgentTabCap({
        userAgent: MAC_WEBKIT_UA,
        platform: "MacIntel",
        softMemoryPressure: true,
        memoryPressure: true,
      }),
      1,
    );

    // Linux WebKit normal / soft / hard
    assert.equal(resolveHotAgentTabCap({ userAgent: LINUX_WEBKIT_UA, platform: "Linux x86_64" }), 3);
    assert.equal(resolveHotTotalPaneCap({ userAgent: LINUX_WEBKIT_UA, platform: "Linux x86_64" }), 6);
    assert.equal(
      resolveHotAgentTabCap({ userAgent: LINUX_WEBKIT_UA, platform: "Linux x86_64", softMemoryPressure: true }),
      3,
    );
    assert.equal(
      resolveHotTotalPaneCap({ userAgent: LINUX_WEBKIT_UA, platform: "Linux x86_64", softMemoryPressure: true }),
      6,
    );
    assert.equal(
      resolveHotAgentTabCap({ userAgent: LINUX_WEBKIT_UA, platform: "Linux x86_64", memoryPressure: true }),
      1,
    );
    assert.equal(
      resolveHotTotalPaneCap({ userAgent: LINUX_WEBKIT_UA, platform: "Linux x86_64", memoryPressure: true }),
      1,
    );

    // 1,000-step deterministic oscillation stress test
    const rng = createSeededRng(0x318_0002);
    const allAgentTabs = Array.from({ length: 24 }, (_, i) => `agent-tab-${i}`);
    const allNonAgentTabs = Array.from({ length: 8 }, (_, i) => `file-tab-${i}`);
    const agentSet = new Set(allAgentTabs);
    const nonAgentSet = new Set(allNonAgentTabs);
    const pressureStates = [
      { memoryPressure: false, softMemoryPressure: false },
      { memoryPressure: false, softMemoryPressure: true },
      { memoryPressure: true, softMemoryPressure: false },
      { memoryPressure: true, softMemoryPressure: true },
    ] as const;

    for (let step = 0; step < 1_000; step += 1) {
      const isLinux = step % 2 === 1;
      const ua = isLinux ? LINUX_WEBKIT_UA : MAC_WEBKIT_UA;
      const platform = isLinux ? "Linux x86_64" : "MacIntel";
      const pState = pressureStates[Math.floor(rng() * pressureStates.length)]!;
      const agentCap = resolveHotAgentTabCap({ userAgent: ua, platform, ...pState });
      const paneCap = resolveHotTotalPaneCap({ userAgent: ua, platform, ...pState });

      const paneCountByTab = new Map<string, number>();
      for (const id of allAgentTabs) {
        paneCountByTab.set(id, 1 + Math.floor(rng() * 4));
      }
      for (const id of allNonAgentTabs) {
        paneCountByTab.set(id, 1 + Math.floor(rng() * 2));
      }

      const activeFromAgents = rng() < 0.85;
      const activeId = activeFromAgents
        ? allAgentTabs[Math.floor(rng() * allAgentTabs.length)]!
        : allNonAgentTabs[Math.floor(rng() * allNonAgentTabs.length)]!;

      const mounted = selectHotMountedTabIds({
        activeId,
        bootHydrated: true,
        keptAgentIds: allAgentTabs,
        keptNonAgentIds: allNonAgentTabs,
        maxHotAgentTabs: agentCap,
        paneCountByTab,
        maxHotTotalPanes: paneCap,
      });

      assert.ok(mounted.has(activeId), `step ${step}: active tab ${activeId} must always stay mounted`);

      let mountedAgents = 0;
      let mountedNonAgents = 0;
      let totalPanes = 0;
      for (const id of mounted) {
        if (agentSet.has(id)) mountedAgents += 1;
        if (nonAgentSet.has(id)) mountedNonAgents += 1;
        totalPanes += paneCountByTab.get(id) ?? 1;
      }

      const activePanes = paneCountByTab.get(activeId) ?? 1;
      assert.ok(
        mountedAgents <= agentCap,
        `step ${step}: mountedAgents=${mountedAgents} exceeded agentCap=${agentCap}`,
      );
      assert.ok(
        mountedNonAgents <= 6,
        `step ${step}: mountedNonAgents=${mountedNonAgents} exceeded 6`,
      );
      assert.ok(
        totalPanes <= Math.max(paneCap, activePanes),
        `step ${step}: totalPanes=${totalPanes} exceeded max(paneCap=${paneCap}, activePanes=${activePanes})`,
      );
      if (pState.memoryPressure) {
        assert.equal(mounted.size, 1, `step ${step}: hard memory pressure must mount only activeId`);
      }
    }
  });
});

// ============================================================================
// 3. B-318-PERF-01 — Zero-Reflow Single-Line Typing & Bounded DOM Event Window
// ============================================================================

describe("B-318-PERF-01: single-line zero-reflow typing & bounded foreground/hidden DOM window", () => {
  test("resizeComposerTextarea: 500 single-line ASCII/CJK keystrokes trigger 0 scrollHeight reads; slow paths recalculate cleanly", () => {
    let scrollHeightReads = 0;
    let computedStyleCalls = 0;
    let cssMaxHeight = "200px";
    let cssMinHeight = "36px";
    const cssFontSize = "14px";
    const cssPadX = "8px";

    const estimateScrollHeight = (value: string, clientWidth: number): number => {
      const avail = Math.max(40, clientWidth - 16);
      let totalLines = 0;
      for (const segment of value.split("\n")) {
        let px = 0;
        let segLines = 1;
        for (let i = 0; i < segment.length; i += 1) {
          const code = segment.charCodeAt(i);
          const w = code <= 0x7f ? 8.4 : 14;
          if (px + w > avail) {
            segLines += 1;
            px = w;
          } else {
            px += w;
          }
        }
        totalLines += segLines;
      }
      return Math.max(36, 16 + totalLines * 20);
    };

    const mockEl = {
      value: "",
      clientWidth: 600,
      clientHeight: 36,
      scrollTop: 0,
      scrollLeft: 0,
      style: { height: "", overflowY: "" },
      get scrollHeight(): number {
        scrollHeightReads += 1;
        return estimateScrollHeight(this.value, this.clientWidth);
      },
    };
    const ta = mockEl as unknown as HTMLTextAreaElement;

    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      getComputedStyle: () => {
        computedStyleCalls += 1;
        return {
          minHeight: cssMinHeight,
          maxHeight: cssMaxHeight,
          fontSize: cssFontSize,
          paddingLeft: cssPadX,
          paddingRight: cssPadX,
          textIndent: "0px",
        };
      },
    };

    try {
      // Initial measurement primes style & geometry cache on empty composer.
      resizeComposerTextarea(ta, false);
      assert.equal(mockEl.style.height, "36px");
      assert.equal(mockEl.style.overflowY, "hidden");
      assert.equal(computedStyleCalls, 1);
      assert.equal(scrollHeightReads, 0);

      // Reset counters and simulate 500 single-line ASCII & short CJK keystrokes.
      scrollHeightReads = 0;
      computedStyleCalls = 0;
      let asciiBuf = "";
      for (let i = 0; i < 300; i += 1) {
        if (asciiBuf.length >= 36) asciiBuf = "";
        asciiBuf += String.fromCharCode(97 + (i % 26));
        mockEl.value = asciiBuf;
        resizeComposerTextarea(ta, false);
      }
      let cjkBuf = "";
      const cjkChars = "测试单行输入零回流性能校验快速响应稳定可靠";
      for (let i = 0; i < 200; i += 1) {
        if (cjkBuf.length >= 24) cjkBuf = "";
        cjkBuf += cjkChars[i % cjkChars.length]!;
        mockEl.value = cjkBuf;
        resizeComposerTextarea(ta, false);
      }

      assert.equal(
        scrollHeightReads,
        0,
        `500 single-line ASCII/CJK keystrokes must cause 0 scrollHeight reflows, saw ${scrollHeightReads}`,
      );
      assert.equal(
        computedStyleCalls,
        0,
        `500 single-line keystrokes must cause 0 getComputedStyle reads, saw ${computedStyleCalls}`,
      );
      assert.equal(mockEl.style.height, "36px");
      assert.equal(mockEl.style.overflowY, "hidden");

      // 1) Inserting newline (\n) MUST trigger exact scrollHeight measurement and grow.
      mockEl.value = "line one\nline two\nline three";
      resizeComposerTextarea(ta, false);
      assert.equal(scrollHeightReads, 1, "newline must trigger scrollHeight read");
      assert.equal(mockEl.style.height, "76px");
      assert.equal(mockEl.style.overflowY, "hidden");

      // 2) Shrinking multi-line back to 1 line MUST recalculate height back to 36px, then resume 0-reflow fast path.
      mockEl.value = "single line again";
      resizeComposerTextarea(ta, false);
      assert.equal(scrollHeightReads, 2, "shrinking from multi-line to single-line must measure scrollHeight");
      assert.equal(mockEl.style.height, "36px");

      mockEl.value = "single line again!";
      resizeComposerTextarea(ta, false);
      assert.equal(scrollHeightReads, 2, "after shrinking back to 1 line, single-line typing returns to 0 reflows");

      // 3) Crossing ASCII wrap width MUST measure scrollHeight.
      mockEl.value = "x".repeat(80);
      resizeComposerTextarea(ta, false);
      assert.equal(scrollHeightReads, 3, "ASCII wrap overflow must measure scrollHeight");
      assert.notEqual(mockEl.style.height, "36px");

      // Return to 1 line first.
      mockEl.value = "ok";
      resizeComposerTextarea(ta, false);
      assert.equal(scrollHeightReads, 4);
      assert.equal(mockEl.style.height, "36px");

      // 4) Wide CJK overflow (40 chars: 40*12.6=504 <= 560 ASCII check, but 40*16.8=672 > 560 wide check!) MUST measure.
      mockEl.value = "中".repeat(40);
      resizeComposerTextarea(ta, false);
      assert.equal(scrollHeightReads, 5, "wide CJK overflow must bypass single-line fast path and measure");

      // 5) Width resize + invalidateComposerTextareaCache + compact CSS maxHeight clamp MUST re-read style & measure.
      cssMaxHeight = "84px";
      mockEl.clientWidth = 240;
      invalidateComposerTextareaCache(ta);
      mockEl.value = "row1\nrow2\nrow3\nrow4\nrow5\nrow6";
      resizeComposerTextarea(ta, false);
      assert.equal(computedStyleCalls, 1, "invalidateComposerTextareaCache must re-read computed styles");
      assert.equal(scrollHeightReads, 6, "resize after invalidation must re-measure scrollHeight");
      assert.equal(mockEl.style.height, "84px", "height must clamp to updated CSS maxHeight");
      assert.equal(mockEl.style.overflowY, "auto", "overflowY must become auto when scrollHeight exceeds maxHeight");
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    }
  });

  test("computeBoundedChatTailWindow: foreground/hidden caps, shared-pos atomicity, cursor guard, hibernate constants & 1,000-step stress", () => {
    assert.equal(CHAT_FOREGROUND_MAX_EVENTS, 240);
    assert.equal(CHAT_FOREGROUND_KEEP_EVENTS, 180);
    assert.equal(CHAT_HIDDEN_TRIM_MAX_EVENTS, 100);
    assert.equal(CHAT_HIDDEN_TRIM_KEEP_EVENTS, 80);
    assert.equal(CHAT_HIDDEN_TRIM_DELAY_MS, 15_000);

    // Existing DOM hibernation constants must remain untouched.
    const agentsViewCode = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8"),
    );
    assert.match(agentsViewCode, /const\s+CHAT_DOM_HIBERNATE_MIN_EVENTS\s*=\s*120\s*;/);
    assert.match(agentsViewCode, /const\s+CHAT_DOM_HIBERNATE_IDLE_MS\s*=\s*300_000\s*;/);

    // Foreground boundary: <= 240 untouched, > 240 trimmed to 180.
    const fg240 = Array.from({ length: 240 }, (_, i) => makeConvEvent(`e-${i}`, `pos-${i}`));
    const fgNoTrim = computeBoundedChatTailWindow(
      fg240,
      CHAT_FOREGROUND_MAX_EVENTS,
      CHAT_FOREGROUND_KEEP_EVENTS,
      "prev-cursor",
    );
    assert.equal(fgNoTrim.trimmed, false);
    assert.equal(fgNoTrim.events.length, 240);
    assert.equal(fgNoTrim.olderCursor, "prev-cursor");

    const fg245 = Array.from({ length: 245 }, (_, i) => makeConvEvent(`e-${i}`, `pos-${i}`));
    const fgTrimmed = computeBoundedChatTailWindow(
      fg245,
      CHAT_FOREGROUND_MAX_EVENTS,
      CHAT_FOREGROUND_KEEP_EVENTS,
      "prev-cursor",
    );
    assert.equal(fgTrimmed.trimmed, true);
    assert.equal(fgTrimmed.events.length, 180);
    assert.equal(fgTrimmed.olderCursor, "pos-65");
    assert.equal(fgTrimmed.events[0]?.pos, "pos-65");

    // Hidden boundary: <= 100 untouched, > 100 trimmed to 80.
    const hid105 = Array.from({ length: 105 }, (_, i) => makeConvEvent(`h-${i}`, `hpos-${i}`));
    const hidTrimmed = computeBoundedChatTailWindow(
      hid105,
      CHAT_HIDDEN_TRIM_MAX_EVENTS,
      CHAT_HIDDEN_TRIM_KEEP_EVENTS,
      undefined,
    );
    assert.equal(hidTrimmed.trimmed, true);
    assert.equal(hidTrimmed.events.length, 80);
    assert.equal(hidTrimmed.olderCursor, "hpos-25");

    // Shared-pos boundary atomicity: indices 65..74 share "shared-step", keep=180 cuts at 70 -> must advance to 75.
    const sharedBoundary = Array.from({ length: 250 }, (_, i) => {
      const pos = i >= 65 && i <= 74 ? "shared-step" : `uniq-${i}`;
      return makeConvEvent(`s-${i}`, pos);
    });
    const sharedRes = computeBoundedChatTailWindow(
      sharedBoundary,
      CHAT_FOREGROUND_MAX_EVENTS,
      CHAT_FOREGROUND_KEEP_EVENTS,
      undefined,
    );
    assert.equal(sharedRes.trimmed, true);
    assert.equal(sharedRes.events[0]?.pos, "uniq-75");
    assert.equal(sharedRes.olderCursor, "uniq-75");
    assert.equal(sharedRes.events.length, 175);
    assert.equal(
      sharedRes.events.some((ev) => ev.pos === "shared-step"),
      false,
      "shared-pos group at boundary must not be split",
    );

    // Refuses to drop events when boundary has no valid non-empty pos cursor.
    const noPosEvents = Array.from({ length: 260 }, (_, i) => makeConvEvent(`np-${i}`, undefined));
    const noPosRes = computeBoundedChatTailWindow(
      noPosEvents,
      CHAT_FOREGROUND_MAX_EVENTS,
      CHAT_FOREGROUND_KEEP_EVENTS,
      "existing-cursor",
    );
    assert.equal(noPosRes.trimmed, false);
    assert.equal(noPosRes.events.length, 260);
    assert.equal(noPosRes.olderCursor, "existing-cursor");

    // All events sharing a single pos -> refuses to drop.
    const allSamePos = Array.from({ length: 260 }, (_, i) => makeConvEvent(`sp-${i}`, "only-pos"));
    const allSameRes = computeBoundedChatTailWindow(
      allSamePos,
      CHAT_FOREGROUND_MAX_EVENTS,
      CHAT_FOREGROUND_KEEP_EVENTS,
      "old-c",
    );
    assert.equal(allSameRes.trimmed, false);
    assert.equal(allSameRes.events.length, 260);
    assert.equal(allSameRes.olderCursor, "old-c");

    // 1,000-step deterministic streaming + foreground/hidden switching stress test.
    const rng = createSeededRng(0x318_0003);
    let stream: ConvEvent[] = [];
    let olderCursor: string | undefined = undefined;
    let nextPosSeq = 1;
    let nextIdSeq = 1;

    for (let step = 0; step < 1_000; step += 1) {
      // Append 1..8 events, sometimes sharing the same pos (multi-tool turn step).
      const batchLen = 1 + Math.floor(rng() * 8);
      const shareBatchPos = rng() < 0.35;
      const batchPos = `turn-${nextPosSeq++}`;
      for (let k = 0; k < batchLen; k += 1) {
        const pos = shareBatchPos ? batchPos : `turn-${nextPosSeq++}`;
        stream.push(makeConvEvent(`ev-${nextIdSeq++}`, pos));
      }

      const hidden = rng() < 0.25;
      const maxEv = hidden ? CHAT_HIDDEN_TRIM_MAX_EVENTS : CHAT_FOREGROUND_MAX_EVENTS;
      const keepEv = hidden ? CHAT_HIDDEN_TRIM_KEEP_EVENTS : CHAT_FOREGROUND_KEEP_EVENTS;
      const before = stream;
      const res = computeBoundedChatTailWindow(before, maxEv, keepEv, olderCursor);

      if (res.trimmed) {
        assert.ok(res.events.length < before.length, `step ${step}: trimmed window must shrink`);
        assert.ok(res.olderCursor && res.olderCursor.length > 0, `step ${step}: trimmed window must produce valid cursor`);
        assert.equal(res.olderCursor, res.events[0]?.pos?.trim());
        const droppedCount = before.length - res.events.length;
        const lastDroppedPos = before[droppedCount - 1]?.pos?.trim();
        const firstKeptPos = res.events[0]?.pos?.trim();
        assert.notEqual(
          lastDroppedPos,
          firstKeptPos,
          `step ${step}: shared-pos step ${firstKeptPos} was split across trim boundary`,
        );
      } else {
        assert.equal(res.events.length, before.length);
        assert.equal(res.olderCursor, olderCursor);
      }

      stream = res.events;
      olderCursor = res.olderCursor;
    }
  });
});

// ============================================================================
// 4. B-318-ATT-01 — Inline Attachment Reconciliation & 2,000-Step Fuzz
// ============================================================================

describe("B-318-ATT-01: inline attachment reconciliation across all deletion gestures & 2,000-step fuzz", () => {
  interface MockAtt {
    id: string;
    placeholder?: string;
  }

  test("handles Cmd+A delete, box-select, Cmd+X cut, Cmd/Opt+Backspace, paste-over, partial corruption, Cmd+Z undo, pendingTokens & non-placeholder attachments", () => {
    const a1: MockAtt = { id: "att-1", placeholder: "[图片 #1]" };
    const a2: MockAtt = { id: "att-2", placeholder: "[图片 #2]" };
    const a3: MockAtt = { id: "att-3", placeholder: "[图片 #3]" };
    const noTok: MockAtt = { id: "att-file" };

    // 1. Cmd+A + Backspace/Delete -> removes all inline-placeholder attachments, keeps non-placeholder attachments.
    const cmdA = reconcileAttachmentsWithComposerText(
      "check [图片 #1] and [图片 #2]",
      "",
      [a1, a2, noTok],
    );
    assert.deepEqual(cmdA.kept.map((x) => x.id), ["att-file"]);
    assert.deepEqual(cmdA.removed.map((x) => x.id), ["att-1", "att-2"]);

    // Whitespace-only clear also counts as clearedAll.
    const wsClear = reconcileAttachmentsWithComposerText("[图片 #1] hi", "   \n ", [a1, a2]);
    assert.deepEqual(wsClear.kept, []);
    assert.deepEqual(wsClear.removed.map((x) => x.id), ["att-1", "att-2"]);

    // 2. Box-select deleting 1 of 3 tokens.
    const boxSel = reconcileAttachmentsWithComposerText(
      "see [图片 #1] [图片 #2] [图片 #3] end",
      "see [图片 #1]  [图片 #3] end",
      [a1, a2, a3],
    );
    assert.deepEqual(boxSel.kept.map((x) => x.id), ["att-1", "att-3"]);
    assert.deepEqual(boxSel.removed.map((x) => x.id), ["att-2"]);

    // 3. Cmd+X cut removing 2 tokens at once.
    const cut = reconcileAttachmentsWithComposerText(
      "alpha [图片 #1] mid [图片 #2] tail [图片 #3]",
      "alpha  tail [图片 #3]",
      [a1, a2, a3],
    );
    assert.deepEqual(cut.kept.map((x) => x.id), ["att-3"]);
    assert.deepEqual(cut.removed.map((x) => x.id), ["att-1", "att-2"]);

    // 4. Cmd+Backspace line clear (first line wiped, second line survives).
    const cmdBs = reconcileAttachmentsWithComposerText(
      "first [图片 #1]\nsecond [图片 #2]",
      "\nsecond [图片 #2]",
      [a1, a2],
    );
    assert.deepEqual(cmdBs.kept.map((x) => x.id), ["att-2"]);
    assert.deepEqual(cmdBs.removed.map((x) => x.id), ["att-1"]);

    // 5. Opt+Backspace word delete eating token tail.
    const optBs = reconcileAttachmentsWithComposerText(
      "inspect [图片 #1]",
      "inspect [图片 ",
      [a1],
    );
    assert.deepEqual(optBs.kept, []);
    assert.deepEqual(optBs.removed.map((x) => x.id), ["att-1"]);

    // 6. Paste-over-selection replacing [图片 #1] with plain text.
    const pasteOver = reconcileAttachmentsWithComposerText(
      "before [图片 #1] after [图片 #2]",
      "before pasted text after [图片 #2]",
      [a1, a2],
    );
    assert.deepEqual(pasteOver.kept.map((x) => x.id), ["att-2"]);
    assert.deepEqual(pasteOver.removed.map((x) => x.id), ["att-1"]);

    // 7. Partial token corruptions: missing right bracket, missing left bracket, and numeric suffix mutation (#1 -> #10).
    for (const corrupted of ["x [图片 #1 y", "x 图片 #1] y", "x [图片 #10] y"]) {
      const res = reconcileAttachmentsWithComposerText("x [图片 #1] y", corrupted, [a1]);
      assert.deepEqual(res.kept, [], `corruption "${corrupted}" must remove [图片 #1]`);
      assert.deepEqual(res.removed.map((x) => x.id), ["att-1"]);
    }

    // 8. Cmd+Z undo reverting back to pre-attachment text.
    const undo = reconcileAttachmentsWithComposerText(
      "hello [图片 #1] ",
      "hello ",
      [a1],
    );
    assert.deepEqual(undo.kept, []);
    assert.deepEqual(undo.removed.map((x) => x.id), ["att-1"]);

    // 9. pendingTokens IME/deferred-insert protection: protected token survives even clearedAll!
    const pending = new Set<string>(["[图片 #2]"]);
    const imeProtected = reconcileAttachmentsWithComposerText(
      "old [图片 #1]",
      "",
      [a1, a2, noTok],
      pending,
    );
    assert.deepEqual(imeProtected.kept.map((x) => x.id), ["att-2", "att-file"]);
    assert.deepEqual(imeProtected.removed.map((x) => x.id), ["att-1"]);

    // 10. Non-cleared edit preserves newly staged attachment whose token was not yet in prevText.
    const preInsert = reconcileAttachmentsWithComposerText(
      "typing",
      "typing more",
      [a2],
    );
    assert.deepEqual(preInsert.kept.map((x) => x.id), ["att-2"]);
    assert.deepEqual(preInsert.removed, []);

    // 11. Identical text transition is a strict no-op.
    const noop = reconcileAttachmentsWithComposerText("same [图片 #1]", "same [图片 #1]", [a1]);
    assert.deepEqual(noop.kept.map((x) => x.id), ["att-1"]);
    assert.deepEqual(noop.removed, []);
  });

  test("2,000-step randomized fuzz guarantees zero orphan thumbnails and zero false revocations", () => {
    const rng = createSeededRng(0x318_0004);
    let text = "";
    let nextAttNum = 1;
    let attachments: Array<{ id: string; placeholder?: string }> = [
      { id: "fixed-no-placeholder-1" },
      { id: "fixed-no-placeholder-2", placeholder: "" },
    ];
    const pendingTokens = new Set<string>();
    const words = ["hello", "world", "中文", "测试", "patch", "line\nnext", " "];

    for (let step = 0; step < 2_000; step += 1) {
      const prevText = text;
      const op = rng();

      if (op < 0.22 && attachments.length < 10) {
        // Stage a new inline attachment (either immediately inserted or queued in pendingTokens during IME).
        const tok = `[图片 #${nextAttNum}]`;
        const id = `att-${nextAttNum}`;
        nextAttNum += 1;
        attachments = [...attachments, { id, placeholder: tok }];
        if (rng() < 0.35) {
          pendingTokens.add(tok);
        } else {
          const pos = Math.floor(rng() * (text.length + 1));
          text = `${text.slice(0, pos)}${tok} ${text.slice(pos)}`;
        }
      } else if (op < 0.34 && pendingTokens.size > 0) {
        // Flush a pending IME token into composer text.
        const firstTok = pendingTokens.values().next().value as string;
        pendingTokens.delete(firstTok);
        const pos = Math.floor(rng() * (text.length + 1));
        text = `${text.slice(0, pos)}${firstTok} ${text.slice(pos)}`;
      } else if (op < 0.56) {
        // Type random text at random caret position.
        const w = words[Math.floor(rng() * words.length)]!;
        const pos = Math.floor(rng() * (text.length + 1));
        text = `${text.slice(0, pos)}${w}${text.slice(pos)}`;
      } else if (op < 0.78 && text.length > 0) {
        // Delete random selection slice (box-select / cut / Backspace / Opt+Backspace / partial token corruption).
        const a = Math.floor(rng() * text.length);
        const b = Math.min(text.length, a + 1 + Math.floor(rng() * Math.min(20, text.length - a)));
        text = `${text.slice(0, a)}${text.slice(b)}`;
      } else if (op < 0.90 && text.length > 0) {
        // Paste replacement text over a random selection range.
        const a = Math.floor(rng() * text.length);
        const b = Math.min(text.length, a + 1 + Math.floor(rng() * Math.min(18, text.length - a)));
        text = `${text.slice(0, a)}pasted${text.slice(b)}`;
      } else {
        // Cmd+A clear all.
        text = "";
      }

      const beforeIds = new Set(attachments.map((x) => x.id));
      const { kept, removed } = reconcileAttachmentsWithComposerText(prevText, text, attachments, pendingTokens);

      // Partition invariant.
      assert.equal(kept.length + removed.length, attachments.length, `step ${step}: partition mismatch`);
      const afterIds = new Set([...kept.map((x) => x.id), ...removed.map((x) => x.id)]);
      assert.equal(afterIds.size, beforeIds.size, `step ${step}: duplicate or lost attachment id`);

      // Zero orphan thumbnails: every kept attachment whose placeholder existed in prevText (and isn't pending) MUST exist in text.
      for (const att of kept) {
        if (att.placeholder && !pendingTokens.has(att.placeholder) && prevText.includes(att.placeholder)) {
          assert.ok(
            text.includes(att.placeholder),
            `step ${step}: orphan thumbnail ${att.id} (${att.placeholder}) survived deletion`,
          );
        }
      }

      // Zero false revocations: every removed attachment MUST have a placeholder, not be pending, and not be present in text.
      for (const att of removed) {
        assert.ok(att.placeholder && att.placeholder.length > 0, `step ${step}: non-placeholder ${att.id} was removed`);
        assert.equal(pendingTokens.has(att.placeholder), false, `step ${step}: pending token ${att.placeholder} was revoked`);
        assert.equal(text.includes(att.placeholder), false, `step ${step}: still-present token ${att.placeholder} was revoked`);
      }

      // Non-placeholder attachments must NEVER be removed.
      assert.ok(kept.some((x) => x.id === "fixed-no-placeholder-1"));
      assert.ok(kept.some((x) => x.id === "fixed-no-placeholder-2"));

      attachments = kept;
    }
  });

  test("AgentsView.tsx & composerKeys.ts structural wiring: onValueChange/onCompositionEnd reconciliation & explicit pane modifier classes", () => {
    const agentsViewSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8"),
    );
    const composerKeysSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/lib/composerKeys.ts"), "utf8"),
    );
    const terminalSurfaceSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/components/TerminalSurface.tsx"), "utf8"),
    );

    assert.ok(
      agentsViewSrc.includes("reconcileAttachmentsWithComposerText(prevInput, nextInput, current, pendingTokens)"),
      "AgentsView.tsx must call reconcileAttachmentsWithComposerText",
    );
    assert.ok(
      agentsViewSrc.includes("reconcileComposerAttachments(prevInputVal, nextInputVal)"),
      "AgentsView.tsx must reconcile attachments in useComposerInput onValueChange",
    );
    assert.match(
      composerKeysSrc,
      /const\s+onCompositionEnd\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?onValueChangeRef\.current\?\.\(el\.value\)/,
      "useComposerInput onCompositionEnd must invoke onValueChange so committed IME edits reconcile attachments",
    );

    assert.ok(agentsViewSrc.includes('className="term-pane-layer"'), "AgentsView.tsx must render .term-pane-layer");
    assert.ok(
      terminalSurfaceSrc.includes('el.classList.add("has-term-search")') &&
        terminalSurfaceSrc.includes('closest(".term-pane-layer")'),
      "TerminalSurface.tsx must toggle .has-term-search on .term-pane-layer",
    );
    for (const cls of ["has-rt-pin", "has-ask-deck", "has-queue", "has-overlay-pop", "has-pane-find"]) {
      assert.ok(
        agentsViewSrc.includes(cls),
        `AgentsView.tsx must wire explicit .chat-pane-layer modifier class ${cls}`,
      );
    }
  });
});

// ============================================================================
// 5. B-318-CODEX-01 — Codex Multi-Segment Footer & Same-Name Fork Disambiguation
// ============================================================================

describe("B-318-CODEX-01: Codex multi-segment footer parsing & deterministic same-name fork disambiguation", () => {
  test("parseCodexFooterThreadName handles multi-agent, single-agent, embedded dots, ANSI & rejects invalid inputs", () => {
    const home = "/home/demo";
    const cwd = "/home/demo/workspace/app";

    // Multi-agent footer with trailing `· Main [default]` and `← for agents · ? for shortcuts`.
    const multiAgentScreen = [
      "• Finished checking the stream queue invariants.",
      "────────────────────────────────────────────────",
      "gpt-5.4 high · 68% left · ~/workspace/app · Audit release pipeline · Main [default]",
      "← for agents · ? for shortcuts",
    ].join("\n");
    assert.equal(
      parseCodexFooterThreadName(cwd, "Audit release pipeline", multiAgentScreen, home),
      "Audit release pipeline",
    );
    assert.equal(
      parseCodexFooterThreadName(cwd, "Audit release pipeline | summary", multiAgentScreen, home),
      "Audit release pipeline",
    );

    // Classic single-agent footer (`? for shortcuts` without `← for agents · `).
    const singleAgentScreen = [
      "› Explain the handshake state machine",
      "gpt-5.4 · ~/workspace/app · Handshake audit",
      "? for shortcuts",
    ].join("\n");
    assert.equal(
      parseCodexFooterThreadName(cwd, "Handshake audit", singleAgentScreen, home),
      "Handshake audit",
    );

    // Thread name containing embedded ` · ` separators alongside `· Main [default]`.
    const embeddedDotScreen = [
      "gpt-5.4 · ~/workspace/app · P0 · Core · Fix · Main [default]",
      "← for agents · ? for shortcuts",
    ].join("\n");
    assert.equal(
      parseCodexFooterThreadName(cwd, "P0 · Core · Fix", embeddedDotScreen, home),
      "P0 · Core · Fix",
    );

    // ANSI escape codes in footer are stripped cleanly.
    const ansiScreen = [
      "\x1b[38;5;245mgpt-5.4 · \x1b[1m~/workspace/app\x1b[0m · \x1b[36mAudit release pipeline\x1b[0m · Main [default]",
      "\x1b[2m← for agents · ? for shortcuts\x1b[0m",
    ].join("\n");
    assert.equal(
      parseCodexFooterThreadName(cwd, "Audit release pipeline", ansiScreen, home),
      "Audit release pipeline",
    );

    // Rejections: short (<6) title, wrong cwd, wrong terminal title, missing shortcuts hint.
    const shortScreen = [
      "gpt-5.4 · ~/workspace/app · Short · Main [default]",
      "← for agents · ? for shortcuts",
    ].join("\n");
    assert.equal(parseCodexFooterThreadName(cwd, "Short", shortScreen, home), undefined);
    assert.equal(parseCodexFooterThreadName("/home/demo/other", "Audit release pipeline", multiAgentScreen, home), undefined);
    assert.equal(parseCodexFooterThreadName(cwd, "Unrelated title", multiAgentScreen, home), undefined);
    assert.equal(
      parseCodexFooterThreadName(
        cwd,
        "Audit release pipeline",
        "gpt-5.4 · ~/workspace/app · Audit release pipeline\nplain prompt line",
        home,
      ),
      undefined,
    );
  });

  test("extractCodexScreenAnchors strips chrome, prefers marked dialogue, orders newest-first & normalizes markdown", () => {
    const screen = [
      "OpenAI Codex v0.1.0",
      "Tip: Use /compact when context is high",
      "────────────────────────────────────────",
      "› Please verify the failover backoff table carefully",
      "└ ran pnpm test (14 passed)",
      "▸ Worked for 8s",
      "• Verified exponential backoff across 4 reconnect steps…",
      "• Confirmed **strict** `parseCodexFooterThreadName` behavior.",
      "› Ask Codex to do anything",
      "gpt-5.4 · 74% context left · ~/workspace/app · Audit release pipeline · Main [default]",
      "← for agents · ? for shortcuts",
    ].join("\n");

    const anchors = extractCodexScreenAnchors(screen);
    assert.equal(anchors.length, 3);
    assert.equal(anchors[0], "Confirmed **strict** `parseCodexFooterThreadName` behavior.");
    assert.equal(anchors[1], "Verified exponential backoff across 4 reconnect steps");
    assert.equal(anchors[2], "Please verify the failover backoff table carefully");
  });

  test("SessionHints.codexScreenSession deterministically disambiguates root vs 3 same-name forks and enforces /clear isolation", async () => {
    const fakeHome = mkdtempSync(path.join(tmpdir(), "hp-v0318-codex-"));
    const cwd = path.join(fakeHome, "workspace", "demo-app");
    const codexDir = path.join(fakeHome, ".codex");
    const dayDir = path.join(codexDir, "sessions", "2026", "12", "11");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(dayDir, { recursive: true });

    const rootId = "11111111-1111-4111-8111-111111111111";
    const fork1Id = "22222222-2222-4222-8222-222222222222";
    const fork2Id = "33333333-3333-4333-8333-333333333333";
    const fork3Id = "44444444-4444-4444-8444-444444444444";
    const sharedTitle = "Audit release pipeline";

    try {
      // Write session_index.jsonl with 4 same-name sessions (root + 3 forks).
      writeFileSync(
        path.join(codexDir, "session_index.jsonl"),
        [rootId, fork1Id, fork2Id, fork3Id]
          .map((id) => JSON.stringify({ id, thread_name: sharedTitle }))
          .join("\n") + "\n",
        "utf8",
      );

      const writeRollout = (
        tsStamp: string,
        id: string,
        forkedFromId: string | undefined,
        messages: Array<{ role: "user" | "assistant"; text: string }>,
      ) => {
        const rows = [
          JSON.stringify({
            type: "session_meta",
            payload: {
              id,
              cwd,
              ...(forkedFromId ? { forked_from_id: forkedFromId } : {}),
            },
          }),
          ...messages.map((m) =>
            JSON.stringify({
              type: "response_item",
              payload: {
                type: "message",
                role: m.role,
                content: [{ type: "output_text", text: m.text }],
              },
            }),
          ),
        ];
        writeFileSync(
          path.join(dayDir, `rollout-${tsStamp}-${id}.jsonl`),
          rows.join("\n") + "\n",
          "utf8",
        );
      };

      writeRollout("2026-12-11T10-00-00", rootId, undefined, [
        { role: "user", text: "Start root audit on the telemetry pipeline." },
        {
          role: "assistant",
          text: "Completed **root-only** `telemetry_gate` verification in [architecture guide](https://example.com/arch).",
        },
      ]);
      writeRollout("2026-12-11T10-05-00", fork1Id, rootId, [
        { role: "user", text: "Explore fork one alternative cache eviction strategy." },
        { role: "assistant", text: "Fork-one benchmark confirmed LRU eviction reduced heap retention by 42%." },
      ]);
      writeRollout("2026-12-11T10-10-00", fork2Id, rootId, [
        { role: "assistant", text: "Shared twin fork conclusion about ICE candidate ranking stability." },
      ]);
      writeRollout("2026-12-11T10-15-00", fork3Id, rootId, [
        { role: "assistant", text: "Shared twin fork conclusion about ICE candidate ranking stability." },
      ]);

      const hints = new SessionHints(fakeHome);
      const footer = [
        `gpt-5.4 high · 62% left · ~/workspace/demo-app · ${sharedTitle} · Main [default]`,
        "← for agents · ? for shortcuts",
      ].join("\n");

      // 1) Multi-agent footer + unique root dialogue anchor (Markdown stripped on terminal) -> exact root.
      const rootScreen = [
        "• Completed root-only telemetry_gate verification in architecture guide.",
        footer,
      ].join("\n");
      assert.equal(await hints.codexScreenSession(cwd, sharedTitle, rootScreen), `codex:${rootId}`);

      // 2) Resumed fork dialogue anchor -> exact fork1.
      const fork1Screen = [
        "• Fork-one benchmark confirmed LRU eviction reduced heap retention by 42%.",
        footer,
      ].join("\n");
      assert.equal(await hints.codexScreenSession(cwd, sharedTitle, fork1Screen), `codex:${fork1Id}`);

      // 3) Prompt-only viewport with 1 verified root + 3 proven forks -> sole root.
      const promptOnlyScreen = ["› Ask Codex to do anything", footer].join("\n");
      assert.equal(await hints.codexScreenSession(cwd, sharedTitle, promptOnlyScreen), `codex:${rootId}`);

      // 4) Unrelated screen (0 anchor hits) -> undefined (zero guessing).
      const unrelatedScreen = [
        "• Completely different conversation text that appears in none of the rollout files.",
        footer,
      ].join("\n");
      assert.equal(await hints.codexScreenSession(cwd, sharedTitle, unrelatedScreen), undefined);

      // 5) Ambiguous tie (fork2 & fork3 share identical anchor) -> undefined (zero guessing).
      const tiedScreen = [
        "• Shared twin fork conclusion about ICE candidate ranking stability.",
        footer,
      ].join("\n");
      assert.equal(await hints.codexScreenSession(cwd, sharedTitle, tiedScreen), undefined);

      // 6) /clear (`blockedSessionKeys` contains root) -> undefined (never jumps to sibling fork!).
      const blocked = new Set<string>([`codex:${rootId}`]);
      assert.equal(
        await hints.codexScreenSession(cwd, sharedTitle, promptOnlyScreen, { blockedSessionKeys: blocked }),
        undefined,
      );
      assert.equal(
        await hints.codexScreenSession(cwd, sharedTitle, rootScreen, { blockedSessionKeys: blocked }),
        undefined,
      );
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 6. B-318-WEBRTC-01 — Virtual Bridge Filtering, Slow-Read RPC Survival,
//    Portal P2P Preference, Post-Warmup Recovery & Error Aggregation
// ============================================================================

describe("B-318-WEBRTC-01: VM virtual bridge ICE filtering, slow-read survival, Portal P2P & recovery", () => {
  test("hostd filters virtual VM/container/Apple bridges, ranks physical before VPN, handles virtual-only hosts & sanitizes SDP", () => {
    const blockedIfaces = [
      "bridge100",
      "bridge101",
      "bridge102",
      "bridge103",
      "vmenet0",
      "vmnet8",
      "vboxnet0",
      "docker0",
      "br-1234",
      "virbr0",
      "cni0",
      "flannel.1",
      "awdl0",
      "llw0",
      "anpi0",
      "ap1",
      "veth99",
    ];
    for (const iface of blockedIfaces) {
      assert.equal(isVirtualBridgeInterface(iface), true, `${iface} must be classified as virtual bridge`);
      assert.equal(
        shouldAllowWebRtcIceAddress("192.168.64.1", iface),
        false,
        `${iface} must be rejected by shouldAllowWebRtcIceAddress`,
      );
    }

    const allowedIfaces = ["en0", "eth0", "wlan0", "utun4", "tailscale0", "wg0", "app0"];
    for (const iface of allowedIfaces) {
      assert.equal(isVirtualBridgeInterface(iface), false, `${iface} must NOT be classified as virtual bridge`);
    }

    // Reject fake-IP TUN & link-local addresses even on non-virtual interface names.
    assert.equal(shouldAllowWebRtcIceAddress("198.18.0.1", "utun4"), false);
    assert.equal(shouldAllowWebRtcIceAddress("198.19.12.3", "utun4"), false);
    assert.equal(shouldAllowWebRtcIceAddress("169.254.12.34", "en0"), false);
    assert.equal(shouldAllowWebRtcIceAddress("fe80::1234", "en0"), false);
    assert.equal(shouldAllowWebRtcIceAddress("127.0.0.1", "lo0"), false);

    // Allow physical LAN and VPN CGNAT addresses.
    assert.equal(shouldAllowWebRtcIceAddress("192.168.1.25", "en0"), true);
    assert.equal(shouldAllowWebRtcIceAddress("100.64.2.19", "tailscale0"), true);
    assert.equal(shouldAllowWebRtcIceAddress("100.64.8.7", "utun4"), true);

    // Ranking: physical NIC strictly beats VPN private, VPN CGNAT, and virtual bridges.
    const rPhys = rankDirectInterfacePriority("en0", "192.168.1.25");
    const rVpnPriv = rankDirectInterfacePriority("wg0", "10.0.8.2");
    const rVpnCgnat = rankDirectInterfacePriority("tailscale0", "100.64.2.19");
    const rBridge = rankDirectInterfacePriority("bridge100", "192.168.64.1");
    assert.ok(rPhys < rVpnPriv, `expected physical (${rPhys}) < vpn private (${rVpnPriv})`);
    assert.ok(rVpnPriv < rVpnCgnat, `expected vpn private (${rVpnPriv}) < vpn cgnat (${rVpnCgnat})`);
    assert.ok(rVpnCgnat < rBridge, `expected vpn cgnat (${rVpnCgnat}) < virtual bridge (${rBridge})`);

    const mixedNets = {
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
      bridge100: [{ address: "192.168.64.1", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:01", internal: false, cidr: "192.168.64.1/24" }],
      vmnet8: [{ address: "192.168.177.1", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:02", internal: false, cidr: "192.168.177.1/24" }],
      docker0: [{ address: "172.17.0.1", netmask: "255.255.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:03", internal: false, cidr: "172.17.0.1/16" }],
      utun9: [{ address: "198.18.0.1", netmask: "255.254.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:04", internal: false, cidr: "198.18.0.1/15" }],
      en2: [
        { address: "169.254.10.20", netmask: "255.255.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:05", internal: false, cidr: "169.254.10.20/16" },
        { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6" as const, mac: "00:00:00:00:00:05", internal: false, cidr: "fe80::1/64", scopeid: 4 },
      ],
      tailscale0: [{ address: "100.64.2.19", netmask: "255.192.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:06", internal: false, cidr: "100.64.2.19/10" }],
      wg0: [{ address: "10.0.8.2", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:07", internal: false, cidr: "10.0.8.2/24" }],
      en0: [
        { address: "192.168.1.25", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:08", internal: false, cidr: "192.168.1.25/24" },
        { address: "2001:db8::25", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6" as const, mac: "00:00:00:00:00:08", internal: false, cidr: "2001:db8::25/64", scopeid: 0 },
      ],
    };

    assert.deepEqual(directAddrs(mixedNets), ["192.168.1.25", "10.0.8.2", "100.64.2.19"]);
    assert.deepEqual(selectWebRtcIceInterfaceAddresses(mixedNets), {
      udp4: "192.168.1.25",
      udp6: "2001:db8::25",
    });

    // Virtual-only host returns undefined from selectWebRtcIceInterfaceAddresses (never empty {}).
    const virtualOnlyNets = {
      bridge100: [{ address: "192.168.64.1", family: "IPv4", internal: false }],
      docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
      utun9: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
      en1: [
        { address: "169.254.9.9", family: "IPv4", internal: false },
        { address: "fe80::9", family: "IPv6", internal: false },
      ],
    };
    assert.equal(selectWebRtcIceInterfaceAddresses(virtualOnlyNets), undefined);

    // collectVirtualBridgeAddresses + isAllowedWebRtcCandidateLine + sanitizeWebRtcSdp
    const blockedHostIps = collectVirtualBridgeAddresses(mixedNets);
    assert.ok(blockedHostIps.has("192.168.64.1"));
    assert.ok(blockedHostIps.has("192.168.177.1"));
    assert.ok(blockedHostIps.has("172.17.0.1"));
    assert.equal(blockedHostIps.has("192.168.1.25"), false);
    assert.equal(blockedHostIps.has("100.64.2.19"), false);

    const bridgeHostLine = "a=candidate:1 1 udp 2122260223 192.168.64.1 50001 typ host";
    const fakeIpLine = "a=candidate:2 1 udp 2122260222 198.18.0.1 50002 typ host";
    const linkLocalLine = "a=candidate:3 1 udp 2122260221 169.254.10.20 50003 typ host";
    const ipv6LinkLocalLine = "a=candidate:4 1 udp 2122260220 fe80::1 50004 typ host";
    const physHostLine = "a=candidate:5 1 udp 2122260219 192.168.1.25 50005 typ host";
    const srflxLine = "a=candidate:6 1 udp 1686052607 198.51.100.42 50006 typ srflx raddr 192.168.1.25 rport 50005";
    const relayLine = "a=candidate:7 1 udp 41885439 203.0.113.10 50007 typ relay raddr 198.51.100.42 rport 50006";
    const extraAllowed = "a=candidate:8 1 udp 2122260218 100.64.2.19 50008 typ host";
    const extraBlocked = "a=candidate:9 1 udp 2122260217 172.17.0.1 50009 typ host";

    assert.equal(isAllowedWebRtcCandidateLine(bridgeHostLine, blockedHostIps), false);
    assert.equal(isAllowedWebRtcCandidateLine(fakeIpLine, blockedHostIps), false);
    assert.equal(isAllowedWebRtcCandidateLine(linkLocalLine, blockedHostIps), false);
    assert.equal(isAllowedWebRtcCandidateLine(ipv6LinkLocalLine, blockedHostIps), false);
    assert.equal(isAllowedWebRtcCandidateLine(physHostLine, blockedHostIps), true);
    assert.equal(isAllowedWebRtcCandidateLine(srflxLine, blockedHostIps), true);
    assert.equal(isAllowedWebRtcCandidateLine(relayLine, blockedHostIps), true);

    const rawSdp = [
      "v=0",
      "o=- 1 2 IN IP4 127.0.0.1",
      bridgeHostLine,
      fakeIpLine,
      linkLocalLine,
      ipv6LinkLocalLine,
      physHostLine,
      srflxLine,
      relayLine,
      "a=end-of-candidates",
      "",
    ].join("\r\n");

    const sanitized = sanitizeWebRtcSdp(rawSdp, [extraBlocked, extraAllowed], blockedHostIps);
    assert.equal(sanitized.includes("192.168.64.1"), false, "bridge100 host candidate must be stripped");
    assert.equal(sanitized.includes("198.18.0.1"), false, "fake-IP TUN candidate must be stripped");
    assert.equal(sanitized.includes("169.254.10.20"), false, "IPv4 link-local candidate must be stripped");
    assert.equal(sanitized.includes("fe80::1"), false, "IPv6 link-local candidate must be stripped");
    assert.equal(sanitized.includes("172.17.0.1"), false, "docker0 extra candidate must be stripped");
    assert.ok(sanitized.includes(physHostLine), "physical NIC host candidate must be preserved");
    assert.ok(sanitized.includes(srflxLine), "srflx candidate must be preserved");
    assert.ok(sanitized.includes(relayLine), "relay candidate must be preserved");
    assert.ok(sanitized.includes(extraAllowed), "allowed extra VPN candidate must be inserted");
    assert.ok(
      sanitized.indexOf(extraAllowed) < sanitized.indexOf("a=end-of-candidates"),
      "extra candidate must appear before a=end-of-candidates",
    );
  });

  test("desktop slow-read RPC stall immunity, Portal P2P preference, 2-sample recovery, Portal reprobe cooldown & error aggregation", () => {
    // 1) Slow read RPC stall-eviction immunity on healthy WebRTC link.
    const requiredLongMethods: RpcMethod[] = [
      "session.events",
      "session.children",
      "agent.usage",
      "spaces.list",
      "files.read",
      "git.status",
      "git.diff",
      "portal.frame",
    ];
    for (const method of requiredLongMethods) {
      assert.ok(WEBRTC_LONG_SERVER_METHODS.has(method), `${method} must be in WEBRTC_LONG_SERVER_METHODS`);
    }
    assert.equal(WEBRTC_LONG_SERVER_METHODS.has("terminal.input"), false);
    assert.equal(WEBRTC_LONG_SERVER_METHODS.has("portal.list"), false);

    const healthyTimeoutBase = {
      transportKind: "webrtc" as const,
      method: "session.events" as RpcMethod,
      dcOpen: true,
      burstProbeTimedOut: false,
      missedPongs: 0,
      bufferedBytes: 1024,
      udpLossRate: 0.002,
      startedAt: 100_000,
      firedAt: 112_000,
      lastBidirectionalRxAt: 110_000,
      lastRealBidirectionalRxAt: 109_000,
      lastPongAt: 110_000,
      lastIceStatsAt: 110_500,
      iceRttMs: 42,
    };

    for (const method of requiredLongMethods) {
      assert.equal(
        shouldSkipWebRtcStallPenaltyForLongRpc({ ...healthyTimeoutBase, method }),
        true,
        `${method} on healthy WebRTC must skip stall penalty`,
      );
    }
    // Interactive input or unhealthy/dead transport MUST still trigger stall penalty.
    assert.equal(shouldSkipWebRtcStallPenaltyForLongRpc({ ...healthyTimeoutBase, method: "terminal.input" }), false);
    assert.equal(shouldSkipWebRtcStallPenaltyForLongRpc({ ...healthyTimeoutBase, dcOpen: false }), false);
    assert.equal(shouldSkipWebRtcStallPenaltyForLongRpc({ ...healthyTimeoutBase, burstProbeTimedOut: true }), false);
    assert.equal(shouldSkipWebRtcStallPenaltyForLongRpc({ ...healthyTimeoutBase, missedPongs: 1 }), false);
    assert.equal(shouldSkipWebRtcStallPenaltyForLongRpc({ ...healthyTimeoutBase, bufferedBytes: 128 * 1024 }), false);
    assert.equal(shouldSkipWebRtcStallPenaltyForLongRpc({ ...healthyTimeoutBase, udpLossRate: 0.05 }), false);
    assert.equal(
      shouldSkipWebRtcStallPenaltyForLongRpc({
        ...healthyTimeoutBase,
        lastBidirectionalRxAt: 112_000 - WEBRTC_BIDIRECTIONAL_STALE_MS - 1,
      }),
      false,
    );

    // 2) Portal P2P preference vs non-portal stream gating + RTT budget math.
    assert.equal(computeWebRtcStreamRttBudgetMs(undefined), 250);
    assert.equal(computeWebRtcStreamRttBudgetMs(9), 45);
    assert.ok(Math.abs(computeWebRtcStreamRttBudgetMs(100) - 115) < 1e-6);

    const healthyPortalLink = {
      open: true,
      burstProbeTimedOut: false,
      udpLossRate: 0.005,
      rttMs: 95, // Exceeds 45ms budget vs 9ms relay, but <= 250ms Portal budget
      consecutiveTimeouts: 0,
      bufferedAmount: 2048,
    };
    assert.equal(canPortalUseWebRtc(healthyPortalLink), true);
    assert.equal(
      canStreamUseDirectTransport({
        ...healthyPortalLink,
        stream: "portal",
        transportKind: "webrtc",
        streamProbePassed: false,
        degradedForInteractive: true,
      }),
      true,
      "portal stream must still prefer healthy WebRTC even when streamProbePassed === false against a 9ms relay",
    );
    // Reject portal WebRTC on high loss, >250ms RTT, burst timeout, or closed link.
    assert.equal(canPortalUseWebRtc({ ...healthyPortalLink, rttMs: 251 }), false);
    assert.equal(canPortalUseWebRtc({ ...healthyPortalLink, udpLossRate: 0.02 }), false);
    assert.equal(canPortalUseWebRtc({ ...healthyPortalLink, burstProbeTimedOut: true }), false);
    assert.equal(canPortalUseWebRtc({ ...healthyPortalLink, consecutiveTimeouts: 1 }), false);
    assert.equal(canPortalUseWebRtc({ ...healthyPortalLink, open: false }), false);

    // Non-portal streams stay strictly gated until streamProbePassed && !degradedForInteractive.
    assert.equal(
      canStreamUseDirectTransport({
        ...healthyPortalLink,
        stream: "terminal",
        transportKind: "webrtc",
        streamProbePassed: false,
        degradedForInteractive: false,
      }),
      false,
    );
    assert.equal(
      canStreamUseDirectTransport({
        ...healthyPortalLink,
        stream: "terminal",
        transportKind: "webrtc",
        streamProbePassed: true,
        degradedForInteractive: false,
      }),
      true,
    );
    assert.equal(
      canStreamUseDirectTransport({
        ...healthyPortalLink,
        stream: "terminal",
        transportKind: "ws",
        streamProbePassed: false,
        degradedForInteractive: true,
      }),
      true,
    );

    // 3) Post-warmup recovery requires WEBRTC_RECOVERY_HEALTHY_SAMPLES (2) clean pongs inside budget.
    assert.equal(WEBRTC_RECOVERY_HEALTHY_SAMPLES, 2);
    const cleanSample = {
      open: true,
      rttMs: 40,
      relayRttMs: 9, // budget = 45ms
      udpLossRate: 0.0,
      burstProbeTimedOut: false,
      consecutiveTimeouts: 0,
      interactiveBufferedBytes: 0,
      hostQueueBytes: 0,
      hasSlowInFlightRpc: false,
    };
    assert.equal(isCleanWebRtcRecoverySample(cleanSample), true);
    assert.equal(isCleanWebRtcRecoverySample({ ...cleanSample, rttMs: 46 }), false);
    assert.equal(isCleanWebRtcRecoverySample({ ...cleanSample, hasSlowInFlightRpc: true }), false);
    assert.equal(isCleanWebRtcRecoverySample({ ...cleanSample, udpLossRate: 0.02 }), false);
    assert.equal(isCleanWebRtcRecoverySample({ ...cleanSample, burstProbeTimedOut: true }), false);
    assert.equal(isCleanWebRtcRecoverySample({ ...cleanSample, interactiveBufferedBytes: 64 * 1024 }), false);

    // Simulate consecutive sample promotion counter: dirty sample resets before reaching 2.
    let consecutiveClean = 0;
    let promoted = false;
    for (const s of [
      cleanSample,
      { ...cleanSample, rttMs: 60 }, // dirty -> reset
      cleanSample,
      cleanSample, // 2nd consecutive clean -> promote!
    ]) {
      if (isCleanWebRtcRecoverySample(s)) {
        consecutiveClean += 1;
        if (consecutiveClean >= WEBRTC_RECOVERY_HEALTHY_SAMPLES) promoted = true;
      } else {
        consecutiveClean = 0;
      }
    }
    assert.equal(promoted, true);
    assert.equal(consecutiveClean, 2);

    // 4) Portal direct reprobe cooldown (`PORTAL_DIRECT_REPROBE_COOLDOWN_MS = 15_000`).
    assert.equal(PORTAL_DIRECT_REPROBE_COOLDOWN_MS, 15_000);
    assert.equal(
      shouldNudgeDirectForPortal({
        now: 100_000,
        hasOpenDirect: false,
        busy: false,
        nextAllowedAt: 200_000,
        lastFailAt: 85_001,
        lastStallEvictAt: 0,
        lastPortalNudgeAt: 0,
      }),
      false,
      "must enforce 15s cooldown at 14,999ms after last failure",
    );
    assert.equal(
      shouldNudgeDirectForPortal({
        now: 100_000,
        hasOpenDirect: false,
        busy: false,
        nextAllowedAt: 200_000,
        lastFailAt: 85_000,
        lastStallEvictAt: 80_000,
        lastPortalNudgeAt: 70_000,
      }),
      true,
      "must allow reprobe at exact 15,000ms boundary",
    );
    assert.equal(
      shouldNudgeDirectForPortal({
        now: 100_000,
        hasOpenDirect: true,
        busy: false,
        nextAllowedAt: 0,
        lastFailAt: 0,
        lastStallEvictAt: 0,
        lastPortalNudgeAt: 0,
      }),
      false,
    );
    assert.equal(
      shouldNudgeDirectForPortal({
        now: 100_000,
        hasOpenDirect: false,
        busy: true,
        nextAllowedAt: 0,
        lastFailAt: 0,
        lastStallEvictAt: 0,
        lastPortalNudgeAt: 0,
      }),
      false,
    );
    assert.equal(
      shouldNudgeDirectForPortal({
        now: 100_000,
        hasOpenDirect: false,
        busy: false,
        nextAllowedAt: Infinity,
        lastFailAt: 0,
        lastStallEvictAt: 0,
        lastPortalNudgeAt: 0,
      }),
      false,
    );

    // 5) summarizeDirectOpenErrors aggregates tunnel + WebRTC racer errors & preserves DirectError semantics.
    const agg = summarizeDirectOpenErrors(
      [
        new DirectError("offline", "tunnel connect refused"),
        new DirectError("timeout", "ICE gathering timed out"),
        new Error("cancelled"),
      ],
      ["tunnel", "webrtc", "lan"],
    );
    assert.ok(agg instanceof DirectError);
    assert.equal(agg.code, "timeout", "more specific DirectError code must override generic offline");
    assert.ok(agg.message.includes("tunnel connect refused"), "must retain tunnel error");
    assert.ok(agg.message.includes("webrtc: ICE gathering timed out"), "must retain WebRTC error with label");
    assert.equal(agg.message.includes("cancelled"), false, "cancelled noise must be dropped when real errors exist");

    // Already-labeled WebRTC datachannel error must not be double-prefixed.
    const dcErr = summarizeDirectOpenErrors([new DirectError("timeout", "DataChannel closed early")], ["webrtc"]);
    assert.ok(dcErr instanceof DirectError);
    assert.equal(dcErr.code, "timeout");
    assert.equal(dcErr.message, "DataChannel closed early");
  });
});
