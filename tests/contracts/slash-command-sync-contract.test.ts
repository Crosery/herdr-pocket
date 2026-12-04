/**
 * Layer 3 Cross-Package Contract Suite: Slash Command SSOT Sync, Wire Effects,
 * Session Rotation, and Client Optimistic Reconciliation.
 *
 * Proves cross-package parity across:
 *   - `@herdr-pocket/protocol` (`packages/protocol/src/slash.ts`, `index.ts`, `harnessRegistry.ts`)
 *   - `apps/hostd` (`slashCapture.ts`, `host.ts`, `uniflo.ts`, `sessionhint.ts`)
 *   - `apps/desktop` (`slashCommands.ts`, `chatFold.ts`, `chatQueueLogic.ts`)
 *   - `apps/mobile` (`slashCommands.ts`, `chatSessionState.ts`, `outbox.ts`, `chatFold.ts`, `sessionReset.ts`)
 *
 * Runs cleanly under both plain `node --test` (`pr.mjs` & CI `server` job) and
 * `node --import ./scripts/verify/workspace-resolve-hook.mjs --test`.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Self-Contained Cross-Package Module Hooks (works in main checkout, worktrees & CI)
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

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
    // ignore worktree lookup errors
  }
  return REPO_ROOT;
}

const MAIN_REPO_ROOT = resolveMainRepoRoot();
const FALLBACK_PKG_URLS = [
  "apps/hostd/package.json",
  "apps/relay/package.json",
  "packages/protocol/package.json",
  "apps/desktop/package.json",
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
} | null {
  for (const root of REPO_ROOT === MAIN_REPO_ROOT ? [REPO_ROOT] : [REPO_ROOT, MAIN_REPO_ROOT]) {
    for (const rel of [
      "packages/protocol/package.json",
      "apps/hostd/package.json",
      "apps/desktop/package.json",
      "apps/mobile/package.json",
      "package.json",
    ]) {
      const pkgPath = path.resolve(root, rel);
      if (!existsSync(pkgPath)) continue;
      try {
        const req = nodeModule.createRequire(pkgPath);
        return req("typescript") as {
          transpileModule: (
            src: string,
            opts: { fileName: string; compilerOptions: Record<string, unknown> },
          ) => { outputText: string };
          ModuleKind: { ESNext: number };
          ScriptTarget: { ES2022: number };
        };
      } catch {
        // try next manifest
      }
    }
  }
  return null;
}

const tsCompiler = loadTsCompiler();
const mobileStorage = new Map<string, string>();
(globalThis as Record<string, unknown>).__hpSlashContractStorage = mobileStorage;

const VIRTUAL_SHIMS = new Map<string, string>([
  [
    "@react-native-async-storage/async-storage",
    `export default {
      async getItem(k) { return globalThis.__hpSlashContractStorage.has(k) ? globalThis.__hpSlashContractStorage.get(k) : null; },
      async setItem(k, v) { globalThis.__hpSlashContractStorage.set(k, String(v)); },
      async removeItem(k) { globalThis.__hpSlashContractStorage.delete(k); },
    };`,
  ],
  [
    "react-native",
    `export const Platform = { OS: "ios", Version: "18.0", constants: {} };
     export const Linking = { openURL: async () => true, canOpenURL: async () => true };
     export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
     export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };`,
  ],
  ["expo-constants", `export default { expoConfig: { version: "0.2.85" }, nativeAppVersion: "0.2.85" };`],
  [
    "expo-secure-store",
    `export async function getItemAsync() { return null; }
     export async function setItemAsync() {}
     export async function deleteItemAsync() {}`,
  ],
  [
    "expo-router",
    `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
     export function useFocusEffect() {}`,
  ],
  [
    "react-native-reanimated",
    `export const Easing = { bezier: () => (t) => t };
     export function makeMutable(v) { return { value: v }; }
     export function withTiming(v) { return v; }`,
  ],
  [
    "@noble/ciphers/chacha.js",
    `export function chacha20poly1305() { return { encrypt: (b) => b, decrypt: (b) => b }; }`,
  ],
  [
    "zustand",
    `function createImpl(initializer) {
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
     }`,
  ],
  [
    "zustand/middleware",
    `export function createJSONStorage(getStorage) {
       return {
         getItem: async (name) => { const raw = await getStorage().getItem(name); return raw ? JSON.parse(raw) : null; },
         setItem: async (name, value) => { await getStorage().setItem(name, JSON.stringify(value)); },
         removeItem: async (name) => { await getStorage().removeItem(name); },
       };
     }
     export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }`,
  ],
  [
    "react",
    `export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }
     export function useState(init) { return [typeof init === "function" ? init() : init, () => {}]; }
     export function useEffect() {}
     export function useRef(init) { return { current: init }; }
     export function useCallback(fn) { return fn; }
     export function useMemo(fn) { return fn(); }
     export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };`,
  ],
]);

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
      if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
      if (specifier.startsWith("@tauri-apps/")) return { url: "slash-contract:tauri", shortCircuit: true };
      if (specifier.endsWith("modules/pocket-native")) return { url: "slash-contract:pocket-native", shortCircuit: true };
      if (VIRTUAL_SHIMS.has(specifier)) return { url: `slash-contract:${specifier}`, shortCircuit: true };

      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL?.startsWith("file://") &&
        !context.parentURL.includes("/node_modules/")
      ) {
        const fsBase = fileURLToPath(new URL(specifier, context.parentURL));
        for (const ext of [".ts", ".tsx"]) {
          if (existsSync(fsBase + ext)) {
            return { url: pathToFileURL(fsBase + ext).href, shortCircuit: true };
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
          !specifier.startsWith("file:")
        ) {
          for (const parentURL of FALLBACK_PKG_URLS) {
            try {
              return nextResolve(specifier, { ...context, parentURL });
            } catch {
              // try next workspace package manifest
            }
          }
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === "slash-contract:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url === "slash-contract:tauri") {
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
      if (url.startsWith("slash-contract:")) {
        return {
          format: "module",
          source: VIRTUAL_SHIMS.get(url.slice("slash-contract:".length))!,
          shortCircuit: true,
        };
      }
      if (url.startsWith("file://") && !url.includes("/node_modules/") && url.includes("/apps/mobile/src/")) {
        const clean = url.split("?")[0]!.split("#")[0]!;
        if (clean.endsWith(".ts") || clean.endsWith(".tsx")) {
          const fsPath = path.resolve(fileURLToPath(clean));
          if (fsPath !== THIS_FILE) {
            const raw = readFileSync(fsPath, "utf8");
            const source = tsCompiler
              ? tsCompiler.transpileModule(raw, {
                  fileName: fsPath,
                  compilerOptions: {
                    module: tsCompiler.ModuleKind.ESNext,
                    target: tsCompiler.ScriptTarget.ES2022,
                  },
                }).outputText
              : nodeModule.stripTypeScriptTypes(raw, { mode: "transform" });
            return { format: "module", source, shortCircuit: true };
          }
        }
      }
      return nextLoad(url, context);
    },
  });
}

// ---------------------------------------------------------------------------
// Production Imports Across All 4 Client/Backend/Protocol Packages
// ---------------------------------------------------------------------------

import type {
  Agent,
  ConvEvent,
  SlashCommandActionKind,
  TerminalSendResult,
} from "../../packages/protocol/src/index.ts";
import type { TerminalCaptureTransport } from "../../apps/hostd/src/slashCapture.ts";
import type { ChatRow, SessionOwner } from "../../apps/desktop/src/lib/chatFold.ts";
import type { PendingSend } from "../../apps/mobile/src/lib/store.ts";

const protocol = await import("@herdr-pocket/protocol");
const {
  ALL_BUILTIN_SLASH_COMMANDS,
  ALL_KNOWN_HARNESS_IDS,
  BUILTIN_SLASH_CATALOGS,
  classifySlashAction,
  getBuiltinSlashCommands,
  isDestructiveSlashCommand,
  isPathLikeSlashToken,
  isSlashCommandAutoSendSafe,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  normalizeLeadingBackslashCommand,
  normalizeSlashHarnessId,
} = protocol;

const { executeSlashCommand, classifySlashCommand } = await import("../../apps/hostd/src/slashCapture.ts");
const { Host } = await import("../../apps/hostd/src/host.ts");

const desktopSlash = await import("../../apps/desktop/src/lib/slashCommands.ts");
const {
  foldConvEvents,
  reconcileSessionEventsBatch,
  resolveSessionTrackTransition,
} = await import("../../apps/desktop/src/lib/chatFold.ts");
const {
  dedupeCapturedAgainstRows,
  reconcileOutgoingSends,
} = await import("../../apps/desktop/src/lib/chatQueueLogic.ts");

const mobileSlash = await import("../../apps/mobile/src/lib/slashCommands.ts");
const {
  createInitialMobileSessionState,
  resolveMobileQuerySessionSync,
  resolveMobileSessionTransition,
} = await import("../../apps/mobile/src/lib/chatSessionState.ts");
const {
  followSends,
  forgetAllForAgent,
  sendOut,
  useCapturedCommands,
} = await import("../../apps/mobile/src/lib/outbox.ts");
const {
  foldEvents: foldMobileEvents,
  interleaveMobileRows,
} = await import("../../apps/mobile/src/lib/chatFold.ts");
const {
  clearMobileSessionResetNotice,
  getMobileSessionReset,
  triggerMobileSessionReset,
} = await import("../../apps/mobile/src/lib/sessionReset.ts");
const {
  clearMobileQueueForAgent,
  steerMobileComposerNow,
  useMobileQueue,
} = await import("../../apps/mobile/src/lib/chatQueue.ts");
const { startLink: startMobileLink, stopLink: stopMobileLink } = await import("../../apps/mobile/src/lib/relay.ts");
const { usePending } = await import("../../apps/mobile/src/lib/store.ts");

// ---------------------------------------------------------------------------
// Contract 1: Desktop & Mobile Built-in Slash Catalogs Match Protocol SSOT 100%
// ---------------------------------------------------------------------------

test("contract 1: Desktop and Mobile built-in slash catalogs match protocol SSOT 100% across all 24+ harnesses & aliases", () => {
  const catalogKeys = Object.keys(BUILTIN_SLASH_CATALOGS);
  assert.ok(catalogKeys.length >= 24, `expected >= 24 built-in harness catalogs, got ${catalogKeys.length}`);

  const aliasesToVerify = [
    "claude-code",
    "Claude Code",
    "codex-cli",
    "gemini-cli",
    "agy",
    "oh-my-pi",
    "pi-mono",
    "deepseek",
    "opencode-cli",
    "kilocode",
    "crush-cli",
    "cursor-agent",
    "qodercli",
    "qwen-code",
    "work-buddy",
    "cbc",
    "mcode",
    ".mcode-launcher",
    "mimo",
    "droid",
    "roocode",
    "github-copilot",
    "kimi-code",
    "unknown-future-harness",
    "",
  ];

  const allHarnesses = [...new Set([...catalogKeys, ...ALL_KNOWN_HARNESS_IDS, ...aliasesToVerify])];
  assert.ok(allHarnesses.length >= 55);

  for (const harness of allHarnesses) {
    const protoItems = getBuiltinSlashCommands(harness, false);
    const desktopItems = desktopSlash.builtinSlashCommands(harness, false);
    const mobileItems = mobileSlash.builtinSlashCommands(harness, false);

    assert.ok(protoItems.length > 0, `protocol catalog for "${harness}" must be non-empty`);
    assert.deepEqual(desktopItems, protoItems, `Desktop built-in catalog drifted from protocol SSOT for "${harness}"`);
    assert.deepEqual(mobileItems, protoItems, `Mobile built-in catalog drifted from protocol SSOT for "${harness}"`);

    // Every item must carry a valid actionKind and unique lowercase command name.
    const seen = new Set<string>();
    for (const item of protoItems) {
      assert.ok(item.name.startsWith("/"), `builtin command must start with "/": ${item.name}`);
      assert.ok(item.actionKind, `builtin command missing actionKind: ${harness} -> ${item.name}`);
      const lower = item.name.toLowerCase();
      assert.equal(seen.has(lower), false, `duplicate builtin command ${item.name} in ${harness}`);
      seen.add(lower);
    }

    // Shell mode must return empty catalogs across protocol, Desktop, and Mobile.
    assert.deepEqual(getBuiltinSlashCommands(harness, true), []);
    assert.deepEqual(desktopSlash.builtinSlashCommands(harness, true), []);
    assert.deepEqual(mobileSlash.builtinSlashCommands(harness, true), []);
  }

  // Global union parity
  assert.deepEqual(desktopSlash.BUILTIN_SLASH, ALL_BUILTIN_SLASH_COMMANDS);
  assert.deepEqual(mobileSlash.BUILTIN_SLASH, ALL_BUILTIN_SLASH_COMMANDS);

  // Spot-check critical harness-specific commands that previously drifted between platforms
  const namesOf = (h: string) => new Set(getBuiltinSlashCommands(h).map((item) => item.name));

  // Gemini must expose /model
  assert.ok(namesOf("gemini").has("/model"), "Gemini catalog must include /model");
  assert.ok(namesOf("gemini").has("/compress"), "Gemini catalog must include /compress");
  assert.ok(namesOf("gemini").has("/chat"), "Gemini catalog must include /chat");

  // OMP must expose /switch, /effort, /fresh, /memory
  const ompNames = namesOf("omp");
  for (const cmd of ["/switch", "/effort", "/fresh", "/memory", "/shake", "/handoff", "/model", "/new", "/clear"]) {
    assert.ok(ompNames.has(cmd), `OMP catalog must include ${cmd}`);
  }

  // Pi must expose /thinking, /new
  const piNames = namesOf("pi");
  for (const cmd of ["/thinking", "/new", "/clear", "/compact", "/tree", "/branch", "/fork", "/model"]) {
    assert.ok(piNames.has(cmd), `Pi catalog must include ${cmd}`);
  }

  // Claude must expose /reset
  assert.ok(namesOf("claude").has("/reset"), "Claude catalog must include /reset");
  assert.ok(namesOf("claude-code").has("/reset"), "claude-code alias must resolve to Claude catalog with /reset");

  // 16 former Claude-fallback harnesses must NOT blindly inherit Claude-only commands (/pr-comments, /security-review)
  const formerClaudeFallbackHarnesses: Array<{ harness: string; expected: string[]; notClaudeOnly: string }> = [
    { harness: "qoder", expected: ["/compress", "/memory", "/quit"], notClaudeOnly: "/pr-comments" },
    { harness: "qwen", expected: ["/compress", "/memory", "/quit"], notClaudeOnly: "/pr-comments" },
    { harness: "iflow", expected: ["/compress", "/memory", "/quit"], notClaudeOnly: "/pr-comments" },
    { harness: "cursor", expected: ["/rules", "/commands", "/compress"], notClaudeOnly: "/pr-comments" },
    { harness: "cline", expected: ["/newtask", "/smol", "/mode", "/newrule"], notClaudeOnly: "/pr-comments" },
    { harness: "roo", expected: ["/newtask", "/smol", "/mode", "/newrule"], notClaudeOnly: "/pr-comments" },
    { harness: "kodu", expected: ["/newtask", "/smol", "/mode", "/newrule"], notClaudeOnly: "/pr-comments" },
    { harness: "mimocode", expected: ["/init", "/plan", "/skills"], notClaudeOnly: "/pr-comments" },
    { harness: "minimax", expected: ["/init", "/plan", "/skills"], notClaudeOnly: "/pr-comments" },
    { harness: "zcode", expected: ["/init", "/plan", "/skills"], notClaudeOnly: "/pr-comments" },
    { harness: "factory", expected: ["/compress", "/settings", "/skills"], notClaudeOnly: "/pr-comments" },
    { harness: "copilot", expected: ["/delegate", "/cwd", "/user"], notClaudeOnly: "/pr-comments" },
    { harness: "kiro", expected: ["/prompts", "/tools", "/quit"], notClaudeOnly: "/pr-comments" },
    { harness: "kimi", expected: ["/setup", "/yolo", "/exit"], notClaudeOnly: "/pr-comments" },
    { harness: "devin", expected: ["/new", "/reset", "/effort"], notClaudeOnly: "/pr-comments" },
    { harness: "craft", expected: ["/new", "/reset", "/effort"], notClaudeOnly: "/pr-comments" },
    { harness: "openclaw", expected: ["/new", "/reset", "/effort"], notClaudeOnly: "/pr-comments" },
  ];

  for (const spec of formerClaudeFallbackHarnesses) {
    const deskSet = new Set(desktopSlash.builtinSlashCommands(spec.harness).map((i) => i.name));
    const mobSet = new Set(mobileSlash.builtinSlashCommands(spec.harness).map((i) => i.name));
    for (const cmd of spec.expected) {
      assert.ok(deskSet.has(cmd), `Desktop ${spec.harness} missing ${cmd}`);
      assert.ok(mobSet.has(cmd), `Mobile ${spec.harness} missing ${cmd}`);
    }
    assert.equal(deskSet.has(spec.notClaudeOnly), false, `Desktop ${spec.harness} still fell back to Claude-only ${spec.notClaudeOnly}`);
    assert.equal(mobSet.has(spec.notClaudeOnly), false, `Mobile ${spec.harness} still fell back to Claude-only ${spec.notClaudeOnly}`);
  }

  // Desktop & Mobile extractSlashQuery path-rejection parity
  for (const pathToken of ["/src/a.ts", "/Users/x/y", "//server/share", "./local.ts", "../parent.ts", "~/notes.md", "/clear extra"]) {
    assert.equal(desktopSlash.extractSlashQuery(pathToken), null, `Desktop extractSlashQuery must reject "${pathToken}"`);
    assert.equal(mobileSlash.extractSlashQuery(pathToken), null, `Mobile extractSlashQuery must reject "${pathToken}"`);
  }
  assert.equal(desktopSlash.extractSlashQuery("/cle"), "cle");
  assert.equal(mobileSlash.extractSlashQuery("/cle"), "cle");
  assert.equal(desktopSlash.extractSlashQuery("\\cle"), "cle");
  assert.equal(mobileSlash.extractSlashQuery("\\cle"), "cle");
});

// ---------------------------------------------------------------------------
// Contract 2: classifySlashAction 11-Category Matrix, Path/Attachment/Steer/Destructive Rules
// ---------------------------------------------------------------------------

test("contract 2: classifySlashAction enforces all 11 action kinds, path rejection, attachment degradation, steer blocking, and destructive rules", () => {
  const cases: Array<{
    input: string;
    harness?: string;
    opts?: { hasThinkingLevels?: boolean; normalizeBackslash?: boolean };
    expectedKind: SlashCommandActionKind;
    expectClearBoundary?: boolean;
    expectSuppressBubble?: boolean;
    expectDestructiveNoArg?: boolean;
  }> = [
    // 1. local_ui
    { input: "/model", harness: "claude", expectedKind: "local_ui", expectSuppressBubble: true },
    { input: "/switch", harness: "omp", expectedKind: "local_ui", expectSuppressBubble: true },
    { input: "/effort", harness: "claude", opts: { hasThinkingLevels: true }, expectedKind: "local_ui", expectSuppressBubble: true },
    { input: "/thinking", harness: "pi", opts: { hasThinkingLevels: true }, expectedKind: "local_ui", expectSuppressBubble: true },
    { input: "/reasoning", harness: "hermes", opts: { hasThinkingLevels: true }, expectedKind: "local_ui", expectSuppressBubble: true },
    { input: "/reasoning-effort", harness: "aider", opts: { hasThinkingLevels: true }, expectedKind: "local_ui", expectSuppressBubble: true },
    { input: "/usage", harness: "claude", expectedKind: "local_ui", expectSuppressBubble: true },
    { input: "/usage-limits", harness: "claude", expectedKind: "local_ui", expectSuppressBubble: true },
    // 2. side_channel
    { input: "/btw quick side question", harness: "claude", expectedKind: "side_channel", expectSuppressBubble: true },
    { input: "/btw", harness: "codex", expectedKind: "side_channel", expectSuppressBubble: true },
    // 3. model_switch
    { input: "/model gpt-5", harness: "codex", expectedKind: "model_switch", expectSuppressBubble: true },
    { input: "/switch openai/o3:high", harness: "omp", expectedKind: "model_switch", expectSuppressBubble: true },
    { input: "/effort high", harness: "claude", expectedKind: "model_switch", expectSuppressBubble: true },
    { input: "/thinking max", harness: "pi", expectedKind: "model_switch", expectSuppressBubble: true },
    { input: "/reasoning high", harness: "hermes", expectedKind: "model_switch", expectSuppressBubble: true },
    { input: "/reasoning-effort medium", harness: "aider", expectedKind: "model_switch", expectSuppressBubble: true },
    { input: "/think-tokens 8k", harness: "aider", expectedKind: "model_switch", expectSuppressBubble: true },
    // 4. session_reset
    { input: "/clear", harness: "claude", expectedKind: "session_reset", expectClearBoundary: true, expectSuppressBubble: true, expectDestructiveNoArg: true },
    { input: "/new", harness: "codex", expectedKind: "session_reset", expectClearBoundary: true, expectSuppressBubble: true, expectDestructiveNoArg: true },
    { input: "/reset", harness: "claude", expectedKind: "session_reset", expectClearBoundary: true, expectSuppressBubble: true, expectDestructiveNoArg: true },
    { input: "/fresh", harness: "omp", expectedKind: "session_reset", expectClearBoundary: true, expectSuppressBubble: true, expectDestructiveNoArg: true },
    { input: "/newtask", harness: "cline", expectedKind: "session_reset", expectClearBoundary: true, expectSuppressBubble: true, expectDestructiveNoArg: false },
    // 5. session_compact
    { input: "/compact", harness: "claude", expectedKind: "session_compact", expectSuppressBubble: false },
    { input: "/compact focus on auth", harness: "claude", expectedKind: "session_compact", expectSuppressBubble: false },
    { input: "/compress", harness: "gemini", expectedKind: "session_compact", expectSuppressBubble: false },
    { input: "/smol", harness: "cline", expectedKind: "session_compact", expectSuppressBubble: false },
    { input: "/shake", harness: "omp", expectedKind: "session_compact", expectSuppressBubble: false },
    { input: "/handoff", harness: "omp", expectedKind: "session_compact", expectSuppressBubble: false },
    // 6. session_switch
    { input: "/undo", harness: "opencode", expectedKind: "session_switch", expectDestructiveNoArg: true },
    { input: "/redo", harness: "opencode", expectedKind: "session_switch" },
    { input: "/rollback", harness: "hermes", expectedKind: "session_switch", expectDestructiveNoArg: true },
    { input: "/fork", harness: "claude", expectedKind: "session_switch" },
    { input: "/branch", harness: "omp", expectedKind: "session_switch" },
    { input: "/resume s-1234", harness: "claude", expectedKind: "session_switch", expectDestructiveNoArg: false },
    { input: "/rewind 2", harness: "claude", expectedKind: "session_switch", expectDestructiveNoArg: false },
    // 7. mode_toggle
    { input: "/fast", harness: "claude", expectedKind: "mode_toggle", expectSuppressBubble: true },
    { input: "/fast on", harness: "codex", expectedKind: "mode_toggle", expectSuppressBubble: true },
    { input: "/plan", harness: "claude", expectedKind: "mode_toggle", expectSuppressBubble: true },
    { input: "/plan off", harness: "claude", expectedKind: "mode_toggle", expectSuppressBubble: true },
    { input: "/vim", harness: "claude", expectedKind: "mode_toggle", expectSuppressBubble: true },
    { input: "/yolo", harness: "hermes", expectedKind: "mode_toggle", expectSuppressBubble: true },
    // 8. viewer
    { input: "/help", harness: "claude", expectedKind: "viewer", expectSuppressBubble: false },
    { input: "/status", harness: "claude", expectedKind: "viewer", expectSuppressBubble: false },
    { input: "/cost", harness: "claude", expectedKind: "viewer", expectSuppressBubble: false },
    { input: "/context", harness: "claude", expectedKind: "viewer", expectSuppressBubble: false },
    { input: "/diff", harness: "claude", expectedKind: "viewer", expectSuppressBubble: false },
    { input: "/memory show", harness: "gemini", expectedKind: "viewer", expectSuppressBubble: false },
    { input: "/mcp list", harness: "claude", expectedKind: "viewer", expectSuppressBubble: false },
    { input: "/usage details", harness: "claude", expectedKind: "viewer", expectSuppressBubble: false },
    // 9. interactive_picker
    { input: "/resume", harness: "claude", expectedKind: "interactive_picker", expectSuppressBubble: false },
    { input: "/rewind", harness: "claude", expectedKind: "interactive_picker", expectDestructiveNoArg: true },
    { input: "/config", harness: "claude", expectedKind: "interactive_picker" },
    { input: "/permissions", harness: "claude", expectedKind: "interactive_picker" },
    { input: "/mcp", harness: "claude", expectedKind: "interactive_picker" },
    { input: "/memory", harness: "claude", expectedKind: "interactive_picker" },
    { input: "/review", harness: "codex", expectedKind: "interactive_picker" },
    { input: "/effort", harness: "claude", opts: { hasThinkingLevels: false }, expectedKind: "interactive_picker" },
    // 10. lifecycle_exit
    { input: "/exit", harness: "claude", expectedKind: "lifecycle_exit", expectSuppressBubble: true, expectDestructiveNoArg: true },
    { input: "/quit", harness: "gemini", expectedKind: "lifecycle_exit", expectSuppressBubble: true, expectDestructiveNoArg: true },
    { input: "/logout", harness: "claude", expectedKind: "lifecycle_exit", expectSuppressBubble: true, expectDestructiveNoArg: true },
    { input: "/leave", harness: "claude", expectedKind: "lifecycle_exit", expectSuppressBubble: true },
    // 11. prompt_turn
    { input: "/review", harness: "claude", expectedKind: "prompt_turn", expectSuppressBubble: false },
    { input: "/review pr-42", harness: "codex", expectedKind: "prompt_turn", expectSuppressBubble: false },
    { input: "/init", harness: "claude", expectedKind: "prompt_turn", expectSuppressBubble: false },
    { input: "/plan design new sync layer", harness: "claude", expectedKind: "prompt_turn", expectSuppressBubble: false },
    { input: "/newtask build report", harness: "cline", expectedKind: "prompt_turn", expectSuppressBubble: false },
    { input: "/custom:deploy staging", harness: "claude", expectedKind: "prompt_turn", expectSuppressBubble: false },
  ];

  const coveredKinds = new Set<SlashCommandActionKind>();
  for (const c of cases) {
    const parsed = classifySlashAction(c.input, c.harness, c.opts);
    assert.ok(parsed, `expected non-null classification for "${c.input}" (${c.harness ?? "generic"})`);
    coveredKinds.add(parsed.actionKind);
    assert.equal(parsed.actionKind, c.expectedKind, `actionKind mismatch for "${c.input}" (${c.harness ?? "generic"})`);
    assert.equal(parsed.blocksSteer, true, `blocksSteer must be true for "${c.input}"`);
    assert.equal(parsed.autoSendSafe, false, `autoSendSafe must be false for "${c.input}"`);
    assert.equal(isSlashCommandAutoSendSafe(parsed.command), false);
    assert.equal(
      parsed.expectsAssistantReply,
      c.expectedKind === "prompt_turn",
      `expectsAssistantReply invariant violated for "${c.input}" (${parsed.actionKind})`,
    );
    if (c.expectClearBoundary !== undefined) {
      assert.equal(parsed.isClearBoundary, c.expectClearBoundary, `isClearBoundary mismatch for "${c.input}"`);
    }
    if (c.expectSuppressBubble !== undefined) {
      assert.equal(parsed.suppressesOptimisticBubble, c.expectSuppressBubble, `suppressesOptimisticBubble mismatch for "${c.input}"`);
    }
    if (c.expectDestructiveNoArg !== undefined) {
      assert.equal(parsed.isDestructiveNoArg, c.expectDestructiveNoArg, `isDestructiveNoArg mismatch for "${c.input}"`);
    }
  }
  assert.equal(coveredKinds.size, 11, `must cover all 11 SlashCommandActionKind categories, got ${[...coveredKinds].join(", ")}`);

  // Universal invariant over every built-in slash command across all harnesses
  for (const item of ALL_BUILTIN_SLASH_COMMANDS) {
    const p = classifySlashAction(item.name);
    assert.ok(p, `ALL_BUILTIN_SLASH_COMMANDS entry ${item.name} must classify`);
    assert.equal(p.blocksSteer, true, `${item.name} must block steer`);
    assert.equal(p.expectsAssistantReply, p.actionKind === "prompt_turn", `${item.name} expectsAssistantReply invariant`);
    assert.equal(p.autoSendSafe, false, `${item.name} autoSendSafe must be false`);
  }

  // Path-like token rejection (MUST return null from classifySlashAction and true from isPathLikeSlashToken)
  const pathTokens = [
    "/src/a.ts",
    "/Users/x/y",
    "/Users/x/repo/file.ts explain this",
    "/etc/hosts",
    "//server/share/doc.md",
    "./scripts/run.mjs",
    "../shared/types.ts",
    "~/notes/todo.md",
    "C:\\Users\\x\\file.txt",
    "c:/repo/index.ts",
    "\\Users\\x\\notes.md",
  ];
  for (const tok of pathTokens) {
    assert.equal(isPathLikeSlashToken(tok), true, `isPathLikeSlashToken must accept "${tok}"`);
    assert.equal(classifySlashAction(tok, "claude"), null, `classifySlashAction must reject path "${tok}"`);
    assert.equal(
      classifySlashAction(tok, "claude", { normalizeBackslash: true }),
      null,
      `classifySlashAction(normalizeBackslash) must reject path "${tok}"`,
    );
  }
  for (const nonSlash of ["", "   ", "/", "/   ", "hello /clear", "explain /src/a.ts"]) {
    assert.equal(classifySlashAction(nonSlash, "claude"), null, `non-slash "${nonSlash}" must return null`);
  }

  // IME backslash normalization works for known commands, ignores paths
  assert.equal(normalizeLeadingBackslashCommand("\\clear"), "/clear");
  assert.equal(normalizeLeadingBackslashCommand("\\Users\\x\\file"), "\\Users\\x\\file");
  const bsClear = classifySlashAction("\\clear", "claude", { normalizeBackslash: true });
  assert.equal(bsClear?.actionKind, "session_reset");
  assert.equal(bsClear?.command, "/clear");

  // Attachment safety: control commands MUST degrade to prompt_turn when hasAttachments === true
  const attachmentDegraded = [
    "/clear",
    "/new",
    "/reset",
    "/fresh",
    "/compact",
    "/compress",
    "/usage",
    "/exit",
    "/quit",
    "/model",
    "/model gpt-5",
    "/switch openai/o3",
    "/effort high",
    "/thinking max",
    "/reasoning high",
    "/reasoning-effort low",
  ];
  for (const cmd of attachmentDegraded) {
    const withAtt = classifySlashAction(cmd, "claude", { hasAttachments: true });
    assert.ok(withAtt);
    assert.equal(withAtt.suppressedByAttachments, true, `"${cmd}" must degrade under hasAttachments: true`);
    assert.equal(withAtt.actionKind, "prompt_turn", `"${cmd}" must degrade to prompt_turn`);
    assert.notEqual(withAtt.baseActionKind, "prompt_turn", `"${cmd}" must retain original baseActionKind`);
    assert.equal(withAtt.expectsAssistantReply, true);
    assert.equal(withAtt.isClearBoundary, false);
    assert.equal(withAtt.isDestructiveNoArg, false);
    assert.equal(withAtt.suppressesOptimisticBubble, false);
    assert.equal(withAtt.blocksSteer, true);
  }
  const btwWithAtt = classifySlashAction("/btw look at this image", "claude", { hasAttachments: true });
  assert.equal(btwWithAtt?.actionKind, "side_channel");
  assert.equal(btwWithAtt?.suppressedByAttachments, false);

  // Destructive slash command predicate
  for (const d of ["/clear", "clear", "/NEW", "/reset", "/fresh", "/exit", "/quit", "/logout", "/rewind", "/undo", "/rollback", "/archive", "/delete"]) {
    assert.equal(isDestructiveSlashCommand(d), true, `"${d}" must be destructive`);
  }
  for (const safe of ["/status", "/help", "/cost", "/context", "/compact", "/model", "/effort", "/plan", "/btw"]) {
    assert.equal(isDestructiveSlashCommand(safe), false, `"${safe}" must not be destructive`);
  }
});

// ---------------------------------------------------------------------------
// Contract 3: hostd executeSlashCommand + Host stream rotation <-> Desktop & Mobile Consumption
// ---------------------------------------------------------------------------

test("contract 3a: hostd executeSlashCommand emits exact commandEffect on both hc and herdr (interactive pickers keep open, zero Esc)", async () => {
  const agentClaude: Pick<Agent, "harness" | "isShell"> = { harness: "claude-code", isShell: false };
  const agentCodex: Pick<Agent, "harness" | "isShell"> = { harness: "codex", isShell: false };
  const agentOmp: Pick<Agent, "harness" | "isShell"> = { harness: "omp", isShell: false };

  const makeTransport = (mode: "hc" | "herdr", panelScreen = "") => {
    const sent: Array<{ id: string; text: string; enter?: boolean; clearPrompt?: boolean }> = [];
    const keys: Array<{ id: string; keys: string[] }> = [];
    let snapIdx = 0;
    const before = "❯ ";
    const transport: TerminalCaptureTransport = {
      ...(mode === "hc"
        ? {
            snapshotText: async () => {
              snapIdx += 1;
              return snapIdx === 1 ? before : panelScreen || `${before}\nUpdated status`;
            },
          }
        : {}),
      send: async (id, text, enter, opts) => {
        sent.push({ id, text, enter, clearPrompt: opts?.clearPrompt });
      },
      keys: async (id, k) => {
        keys.push({ id, keys: k });
      },
    };
    return { transport, sent, keys };
  };

  for (const mode of ["hc", "herdr"] as const) {
    const captureScreen = mode === "hc";
    const fastOpts = {
      captureScreen,
      keepInteractivePickersOpen: true,
      prevSessionKey: "claude:s1",
      pollDelaysMs: [0, 0],
      loadingPollDelaysMs: [0],
    };

    // 1. session_reset (/clear, /new, /reset, /fresh)
    for (const [cmd, ag] of [
      ["/clear", agentClaude],
      ["/new", agentCodex],
      ["/reset", agentClaude],
      ["/fresh", agentOmp],
    ] as const) {
      const t = makeTransport(mode);
      const res = await executeSlashCommand(t.transport, "t1", ag, cmd, fastOpts);
      assert.equal(res.commandEffect?.kind, "session_cleared", `${mode} ${cmd} must emit session_cleared`);
      assert.equal(res.commandEffect?.command, cmd);
      assert.equal(res.commandEffect?.prevSessionKey, "claude:s1");
      assert.equal(res.commandEffect?.nextSessionKey, null);
      assert.ok((res.commandEffect?.boundaryTs ?? 0) > 0);
      assert.equal(t.keys.length, 0, `${mode} ${cmd} must send zero Esc keys`);
    }

    // 2. session_compact (/compact)
    {
      const t = makeTransport(mode);
      const res = await executeSlashCommand(t.transport, "t1", agentClaude, "/compact keep auth", fastOpts);
      assert.equal(res.commandEffect?.kind, "session_compacted", `${mode} /compact must emit session_compacted`);
      assert.equal(res.commandEffect?.prevSessionKey, "claude:s1");
      assert.equal(t.keys.length, 0);
    }

    // 3. interactive_picker (/resume, /rewind, /permissions, Codex /review) -> interactive_open & ZERO Esc!
    const pickerPanel = "╭────────────────────────────╮\n│ Select a session to resume │\n│ ❯ s1  main                 │\n│ Esc to cancel              │\n╰────────────────────────────╯";
    for (const [cmd, ag] of [
      ["/resume", agentClaude],
      ["/rewind", agentClaude],
      ["/permissions", agentClaude],
      ["/review", agentCodex],
    ] as const) {
      const t = makeTransport(mode, pickerPanel);
      const res = await executeSlashCommand(t.transport, "t1", ag, cmd, fastOpts);
      assert.equal(res.commandCapture?.panelState, "interactive_open", `${mode} ${cmd} must keep panelState=interactive_open`);
      assert.equal(res.commandEffect?.kind, "interactive_open", `${mode} ${cmd} must emit commandEffect interactive_open`);
      assert.equal(t.keys.length, 0, `${mode} ${cmd} must NEVER inject Esc`);
    }

    // 4. mode_toggle (/fast on)
    {
      const t = makeTransport(mode, "❯ /fast on\nFast mode enabled");
      const res = await executeSlashCommand(t.transport, "t1", agentClaude, "/fast on", fastOpts);
      assert.equal(res.commandEffect?.kind, "mode_toggled", `${mode} /fast on must emit mode_toggled`);
      assert.equal(t.keys.length, 0);
    }

    // 5. lifecycle_exit (/exit)
    {
      const t = makeTransport(mode);
      const res = await executeSlashCommand(t.transport, "t1", agentClaude, "/exit", fastOpts);
      assert.equal(res.commandEffect?.kind, "exited", `${mode} /exit must emit exited`);
      assert.equal(res.commandEffect?.prevSessionKey, "claude:s1");
      assert.equal(t.keys.length, 0);
    }
  }

  // EB-16 Hard Veto: viewer command on hc with dismissSubscreens returning "none" or "blocked" MUST NOT inject raw Esc.
  for (const veto of ["none", "blocked"] as const) {
    const keys: string[][] = [];
    let snapCount = 0;
    const transport: TerminalCaptureTransport = {
      snapshotText: async () => {
        snapCount += 1;
        return snapCount === 1
          ? "❯ "
          : "╭──────────────╮\n│ Status Panel │\n│ Esc to close │\n╰──────────────╯";
      },
      send: async () => {},
      keys: async (_id, k) => {
        keys.push(k);
      },
      dismissSubscreens: async () => veto,
    };
    const res = await executeSlashCommand(transport, "t1", agentClaude, "/status", {
      captureScreen: true,
      pollDelaysMs: [0, 0],
      loadingPollDelaysMs: [0],
    });
    assert.equal(keys.length, 0, `dismissSubscreens="${veto}" must never fall back to raw Esc`);
    assert.equal(res.commandCapture?.panelState, "interactive_open");
  }

  // Hostd classifySlashCommand parity for key classes
  assert.equal(classifySlashCommand("claude", "/status"), "viewer");
  assert.equal(classifySlashCommand("claude", "/resume"), "interactive");
  assert.equal(classifySlashCommand("codex", "/review"), "interactive");
  assert.equal(classifySlashCommand("claude", "/review"), "normal");
  assert.equal(classifySlashCommand("claude", "/model gpt-5"), "normal");
});

test("contract 3b: hostd Host session_cleared & session rotation -> Desktop (chatFold + chatQueueLogic) & Mobile (chatSessionState + outbox) consume cleanly", async () => {
  // 1. Verify Host emits session_cleared on /clear and rebinds on rotation WITHOUT stream_open(error: not_found)
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "placeholder-slash-contract", deviceId: "host1", name: "Host" },
    log: () => {},
  });
  type HostFrame = {
    type: string;
    id?: string;
    error?: { code?: string; message?: string };
    event?: { kind?: string; prevSessionKey?: string; nextSessionKey?: string | null; command?: string; boundaryTs?: number };
  };
  const hx = h as unknown as {
    agents: Agent[];
    sources: string[];
    collect: () => Agent[];
    send: (f: HostFrame) => void;
    publishNow: () => void;
    handleStreamSubscribe: (f: unknown) => Promise<void>;
    handleRpc: (frame: unknown, out: (res: unknown) => void) => Promise<void>;
    streamStops: Map<string, () => void>;
    hc: {
      send: (id: string, text: string, enter?: boolean) => Promise<void>;
      keys: (id: string, keys: string[]) => Promise<void>;
      snapshotText: (id: string, lines?: number) => Promise<string>;
      terminals: Map<string, { address: string; foreground?: { pid?: number; argv?: string[] } }>;
    };
    uniflo: {
      live: boolean;
      events: (k: string, l: number) => Promise<{ events: ConvEvent[]; more: boolean }>;
      onEvents: (k: string, fn: (e: ConvEvent) => void) => () => void;
      clearNamedNegativeCache: () => void;
      triggerRefreshSoon: (force?: boolean) => void;
    };
  };

  const agentKey = "host1/hc:t1";
  let currentAgents: Agent[] = [
    {
      key: agentKey,
      localId: "t1",
      source: "hc",
      deviceId: "host1",
      name: "Claude",
      harness: "claude-code",
      cwd: "/tmp/slash-contract",
      status: "idle",
      isShell: false,
      programPid: 4200,
      sessionKey: "claude:s1",
      updatedAt: 1_760_000_000_000,
    },
  ];
  hx.sources = [];
  hx.agents = currentAgents;
  hx.collect = () => currentAgents;
  hx.hc.terminals.set("t1", { address: "t1", foreground: { pid: 4200, argv: ["claude", "--resume", "s1"] } });
  hx.hc.send = async () => {};
  hx.hc.keys = async () => {};
  hx.hc.snapshotText = async () => "❯ ";
  hx.uniflo.live = true;
  hx.uniflo.events = async () => ({ events: [], more: false });
  const boundSessions: string[] = [];
  hx.uniflo.onEvents = (sk) => {
    boundSessions.push(sk);
    return () => {};
  };
  hx.uniflo.triggerRefreshSoon = () => {};

  const frames: HostFrame[] = [];
  hx.send = (f) => frames.push(f);

  try {
    await hx.handleStreamSubscribe({
      type: "stream_subscribe",
      id: "sub-clear-1",
      from: "client-1",
      stream: "session",
      params: { agent: agentKey },
    });

    // Execute `/clear` RPC through Host
    const rpcReplies: Array<{ result?: TerminalSendResult; error?: unknown }> = [];
    await hx.handleRpc(
      {
        type: "rpc",
        id: "rpc-clear-1",
        from: "client-1",
        method: "terminal.send",
        params: { agent: agentKey, text: "/clear", enter: true },
      },
      (r) => rpcReplies.push(r as { result?: TerminalSendResult; error?: unknown }),
    );
    assert.equal(rpcReplies.length, 1);
    assert.equal(rpcReplies[0]!.error, undefined);
    const sendResult = rpcReplies[0]!.result!;
    assert.equal(sendResult.commandEffect?.kind, "session_cleared");
    assert.equal(sendResult.commandEffect?.nextSessionKey, null);
    const boundaryTs = sendResult.commandEffect!.boundaryTs;

    // Stream MUST have received `session_cleared` and ZERO `not_found` crash errors!
    const clearedFrames = frames.filter((f) => f.type === "stream_event" && f.event?.kind === "session_cleared");
    const errorFrames = frames.filter((f) => f.type === "stream_open" && Boolean(f.error));
    assert.ok(clearedFrames.length >= 1, "hostd must emit session_cleared on active session stream");
    assert.equal(clearedFrames[0]!.event?.prevSessionKey, "claude:s1");
    assert.equal(clearedFrames[0]!.event?.nextSessionKey, null);
    assert.equal(errorFrames.length, 0, "clean /clear must NEVER emit stream_open(error: not_found)");

    // Next publish drops sessionKey while carrying sessionClearedAt -> stream stays open (still zero errors)
    currentAgents = [
      { ...currentAgents[0]!, sessionKey: undefined, sessionClearedAt: boundaryTs, updatedAt: boundaryTs + 10 },
    ];
    hx.publishNow();
    assert.equal(
      frames.filter((f) => f.type === "stream_open" && Boolean(f.error)).length,
      0,
      "session drop with sessionClearedAt must NOT crash stream",
    );

    // Rotation arrives on same live PID -> hostd rebinds stream to claude:s2 in place!
    currentAgents = [
      { ...currentAgents[0]!, sessionKey: "claude:s2", sessionClearedAt: boundaryTs, updatedAt: boundaryTs + 50 },
    ];
    hx.publishNow();
    assert.ok(boundSessions.includes("claude:s2"), "hostd must rebind session stream in place to claude:s2");
    assert.equal(
      frames.some((f) => f.type === "stream_event" && f.event?.kind === "session_cleared" && f.event?.nextSessionKey === "claude:s2"),
      true,
      "hostd must emit session_cleared with nextSessionKey=claude:s2 on rotation",
    );

    // 2. Desktop consumes exact hostd transition & commandEffect without stuck bubbles or stale S1 events
    const prevOwner: SessionOwner = { agentKey, sessionKey: "claude:s1", program: "pid:4200" };
    const trClear = resolveSessionTrackTransition(prevOwner, prevOwner, agentKey, null, "pid:4200");
    assert.equal(trClear.switched, true);
    assert.equal(trClear.nextOwner.sessionKey, null);

    // Late S1 poll arriving after clear MUST be discarded
    const latePollAfterClear = reconcileSessionEventsBatch({
      kind: "poll",
      prevEvents: [],
      owner: trClear.nextOwner,
      track: trClear.nextTrack,
      requestAgentKey: agentKey,
      requestSessionKey: "claude:s1",
      responseSessionKey: "claude:s1",
      responseEvents: [{ id: "old-1", session: "claude:s1", kind: "user_message", text: "stale", ts: boundaryTs - 5000 }],
    });
    assert.equal(latePollAfterClear.action, "discard");
    assert.equal(latePollAfterClear.events.length, 0);

    // Desktop folds synthetic session_reset & compact_notice events cleanly
    const desktopRows = foldConvEvents([
      { id: "sys-clr", session: "claude:s2", kind: "system", subtype: "session_cleared", summary: "已清空上下文，开启新对话", text: "/clear", ts: boundaryTs },
      { id: "sys-cmp", session: "claude:s2", kind: "system", subtype: "compact_boundary", summary: "上下文已压缩", text: "compacted", ts: boundaryTs + 1000 },
      { id: "sys-cost", session: "claude:s2", kind: "system", subtype: "command_output", summary: "/cost", text: "<local-command-stdout>Total cost: $0.04</local-command-stdout>", ts: boundaryTs + 2000 },
    ]);
    assert.equal(desktopRows[0]?.kind, "session_reset");
    assert.equal(desktopRows[1]?.kind, "compact_notice");
    assert.equal(desktopRows[2]?.kind, "command_result");

    // Desktop optimistic reconciliation: non-prompt slash sends NEVER set awaitingReply = true & expire cleanly
    const deskSlashRec = reconcileOutgoingSends(
      [
        { id: "o-clear", text: "/clear", attachedCount: 0, harness: "claude", ts: boundaryTs, state: "sent" },
        { id: "o-compact", text: "/compact", attachedCount: 0, harness: "claude", ts: boundaryTs + 900, state: "sent" },
        { id: "o-status", text: "/status", attachedCount: 0, harness: "claude", ts: boundaryTs + 2500, state: "sent" },
      ],
      desktopRows,
      "idle",
      boundaryTs + 3000,
    );
    assert.ok(deskSlashRec.matchedIds.includes("o-clear"), "Desktop must reconcile /clear against session_reset row");
    assert.ok(deskSlashRec.matchedIds.includes("o-compact"), "Desktop must reconcile /compact against compact_notice row");
    assert.equal(deskSlashRec.awaitingReply, false, "Desktop must NEVER set awaitingReply=true for /status viewer command");

    // After 8s TTL, unmatched /status expires cleanly instead of sticking for 3 minutes
    const deskExpired = reconcileOutgoingSends(
      [{ id: "o-status", text: "/status", attachedCount: 0, harness: "claude", ts: boundaryTs + 2500, state: "sent" }],
      desktopRows,
      "idle",
      boundaryTs + 11_000,
    );
    assert.deepEqual(deskExpired.expiredIds, ["o-status"]);
    assert.equal(deskExpired.unmatched.length, 0);
    assert.equal(deskExpired.awaitingReply, false);

    // Desktop dedupes ephemeral /cost capture card against transcript command_result row
    const dedupedDesktop = dedupeCapturedAgainstRows(
      [{ id: "cap-1", command: "/cost", output: "Total cost: $0.04", ts: boundaryTs + 2050 }],
      desktopRows,
    );
    assert.equal(dedupedDesktop.length, 0, "Desktop must deduplicate captured /cost card against transcript command_result");

    // 3. Mobile consumes exact hostd sessionClearedAt & commandEffect without crash banner or stuck bubbles
    const initMob = createInitialMobileSessionState({
      agentKey,
      agentSessionKey: "claude:s1",
      program: "pid:4200",
      exitedToShell: false,
    });
    assert.equal(initMob.sessionEnded, false);
    assert.equal(initMob.sessionCleared, false);

    // Clean /clear snapshot (same live PID, sessionClearedAt bumped, sessionKey undefined) -> ZERO crash banner!
    const clearInput = {
      agentKey,
      agentSessionKey: undefined,
      program: "pid:4200",
      exitedToShell: false,
      sessionClearedAt: boundaryTs,
    };
    const mobAfterClear = resolveMobileSessionTransition(initMob.sessionState, initMob.sessionEnded, clearInput, initMob.sessionCleared);
    assert.equal(mobAfterClear.nextEnded, false, "Mobile clean /clear MUST NOT trigger sessionEnded crash banner");
    assert.equal(mobAfterClear.nextCleared, true);
    assert.equal(mobAfterClear.clearedTransition, true);
    assert.equal(mobAfterClear.session, undefined);

    // Strict idempotence check (zero render-loop ping-pong)
    const mobAfterClearAgain = resolveMobileSessionTransition(
      mobAfterClear.nextState,
      mobAfterClear.nextEnded,
      clearInput,
      mobAfterClear.nextCleared,
    );
    assert.equal(mobAfterClearAgain.stateChanged, false);
    assert.equal(mobAfterClearAgain.endedChanged, false);
    assert.equal(mobAfterClearAgain.clearedChanged, false);
    assert.equal(mobAfterClearAgain.clearedTransition, false);

    // React Query stale S1 cache MUST be suppressed while cleared (!hasSession)
    const mobQuerySuppressed = resolveMobileQuerySessionSync({
      agentKey,
      session: mobAfterClear.session,
      hasSession: Boolean(mobAfterClear.session),
      shellExited: mobAfterClear.shellExited,
      queryData: { sessionKey: "claude:s1", events: [{ id: "old-s1", session: "claude:s1", kind: "user_message", text: "old", ts: boundaryTs - 1000 }] },
    });
    assert.equal(mobQuerySuppressed.effectivePageData, undefined);
    assert.equal(mobQuerySuppressed.pageEvents, undefined);

    // Rotation to claude:s2 recovers cleanly
    const mobAfterRotate = resolveMobileSessionTransition(
      mobAfterClear.nextState,
      mobAfterClear.nextEnded,
      { agentKey, agentSessionKey: "claude:s2", program: "pid:4200", exitedToShell: false, sessionClearedAt: boundaryTs },
      mobAfterClear.nextCleared,
    );
    assert.equal(mobAfterRotate.nextEnded, false);
    assert.equal(mobAfterRotate.nextCleared, false);
    assert.equal(mobAfterRotate.session, "claude:s2");

    // Genuine crash (exitedToShell: true, program: "shell") STILL triggers sessionEnded = true
    const mobCrash = resolveMobileSessionTransition(
      mobAfterRotate.nextState,
      mobAfterRotate.nextEnded,
      { agentKey, agentSessionKey: undefined, program: "shell", exitedToShell: true, sessionClearedAt: boundaryTs },
      mobAfterRotate.nextCleared,
    );
    assert.equal(mobCrash.nextEnded, true);
    assert.equal(mobCrash.nextCleared, false);

    // Mobile outbox followSends: slash commands NEVER trigger awaiting ReplyDots and expire cleanly
    const mobPending: PendingSend[] = [
      { id: "mp-status", text: "/status", ts: boundaryTs + 1000, sentAt: boundaryTs + 1000, state: "sent" },
    ];
    const mobFollowed = followSends(mobPending, [], { status: "idle", harness: "claude" }, boundaryTs + 2000);
    assert.equal(mobFollowed.awaiting, false, "Mobile followSends must NEVER set awaiting=true for /status");
    const mobFollowedExpired = followSends(mobPending, [], { status: "idle", harness: "claude" }, boundaryTs + 10_000);
    assert.deepEqual(mobFollowedExpired.drop, ["mp-status"], "Mobile /status must expire after 8s TTL");

    // Mobile triggerMobileSessionReset clears pending + captured and renders clean session_cleared divider
    usePending.getState().add(agentKey, "old msg", []);
    useCapturedCommands.getState().add({
      id: "cap-old",
      agentKey,
      command: "/status",
      output: "old status",
      isError: false,
      panelState: "none",
      ts: boundaryTs - 100,
    });
    const resetNotice = triggerMobileSessionReset(agentKey, {
      command: "/clear",
      boundaryTs,
      notice: "已开启新对话",
      nextSessionKey: null,
    });
    assert.equal(usePending.getState().byAgent[agentKey] ?? undefined, undefined);
    assert.equal(useCapturedCommands.getState().byAgent[agentKey] ?? undefined, undefined);
    assert.equal(getMobileSessionReset(agentKey)?.command, "/clear");

    const mobRows = interleaveMobileRows({
      folded: foldMobileEvents([
        { id: "m-cost", session: "claude:s2", kind: "system", subtype: "command_output", summary: "/cost", text: "<local-command-stdout>Total cost: $0.04</local-command-stdout>", ts: boundaryTs + 500 },
      ]),
      sends: followSends([], [], { status: "idle", harness: "claude" }, boundaryTs + 600),
      agentKey,
      capturedCommands: [{ id: "cap-dup", agentKey, command: "/cost", output: "Total cost: $0.04", isError: false, panelState: "none", ts: boundaryTs + 520 }],
      clearedNotice: resetNotice,
    });
    assert.equal(mobRows.filter((r) => r.type === "session_cleared").length, 1, "Mobile must render clean session_cleared divider");
    assert.equal(mobRows.filter((r) => r.type === "command_result").length, 1, "Mobile must deduplicate captured /cost card");
    clearMobileSessionResetNotice(agentKey);
  } finally {
    h.stop();
    for (const stop of hx.streamStops.values()) stop();
    forgetAllForAgent(agentKey);
    useCapturedCommands.getState().clearAgent(agentKey);
  }
});

test("contract 3c: Mobile outbox.sendOut consumes hostd TerminalSendResult commandEffect & interactive_open end-to-end without stuck pending sends", async () => {
  const agentKey = "host-m/hc:t9";
  const agent: Agent = {
    key: agentKey,
    localId: "t9",
    source: "hc",
    deviceId: "host-m",
    name: "Claude",
    harness: "claude-code",
    cwd: "/tmp/mob-contract",
    status: "idle",
    isShell: false,
    programPid: 8800,
    sessionKey: "claude:m1",
    updatedAt: 1_760_000_000_000,
  };

  const responses = new Map<string, TerminalSendResult>([
    [
      "/clear",
      {
        ok: true,
        position: 0,
        waiting: false,
        commandEffect: {
          kind: "session_cleared",
          command: "/clear",
          boundaryTs: 1_760_000_010_000,
          prevSessionKey: "claude:m1",
          nextSessionKey: null,
          notice: "已开启新对话",
        },
      },
    ],
    [
      "/resume",
      {
        ok: true,
        position: 0,
        waiting: false,
        commandCapture: { command: "/resume", output: "Select a session", panelState: "interactive_open" },
        commandEffect: {
          kind: "interactive_open",
          command: "/resume",
          boundaryTs: 1_760_000_020_000,
          notice: "已在终端打开 /resume 面板",
        },
      },
    ],
    [
      "/fast on",
      {
        ok: true,
        position: 0,
        waiting: false,
        commandEffect: {
          kind: "mode_toggled",
          command: "/fast on",
          boundaryTs: 1_760_000_030_000,
          notice: "已切换 /fast",
        },
      },
    ],
    [
      "/exit",
      {
        ok: true,
        position: 0,
        waiting: false,
        commandEffect: {
          kind: "exited",
          command: "/exit",
          boundaryTs: 1_760_000_040_000,
          prevSessionKey: "claude:m1",
          notice: "已执行 /exit",
        },
      },
    ],
  ]);

  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  const origFetch = g.fetch;
  let activeWs: {
    readyState: number;
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
    send: (raw: string) => void;
    close: () => void;
  } | null = null;

  class FakeRelayWs {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    constructor() {
      activeWs = this;
    }
    send(raw: string) {
      const msg = JSON.parse(raw) as { type: string; id?: string; method?: string; params?: { text?: string } };
      if (msg.type === "rpc" && msg.method === "terminal.send") {
        const res = responses.get(msg.params?.text ?? "") ?? { ok: true };
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: msg.id, result: res }) });
        });
      }
    }
    close() {
      this.readyState = 3;
    }
  }

  g.WebSocket = FakeRelayWs;
  g.fetch = async () => new Response(JSON.stringify({ items: [], state: {} }), { status: 200 });

  try {
    startMobileLink("https://pocket.example.com", "placeholder-mobile-slash-contract");
    assert.ok(activeWs);
    activeWs!.onopen?.();
    activeWs!.onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        device: { id: "mob-1", name: "Phone", kind: "mobile", platform: "ios", online: true },
        serverVersion: "0.2.85",
      }),
    });

    // 1. /clear -> triggers reset, zero pending bubbles
    const rClear = await sendOut(agent, "/clear");
    assert.equal(rClear.ok, true);
    assert.equal(usePending.getState().byAgent[agentKey]?.length ?? 0, 0, "/clear must leave zero pending bubbles");
    assert.equal(getMobileSessionReset(agentKey)?.command, "/clear");

    // 2. /resume -> adds interactive_open captured card, forgets optimistic bubble
    const rResume = await sendOut(agent, "/resume");
    assert.equal(rResume.ok, true);
    assert.equal(usePending.getState().byAgent[agentKey]?.length ?? 0, 0, "/resume must forget optimistic bubble");
    const caps = useCapturedCommands.getState().byAgent[agentKey] ?? [];
    assert.equal(caps.length, 1);
    assert.equal(caps[0]!.panelState, "interactive_open");

    // 3. /fast on -> forgets optimistic bubble cleanly
    const rFast = await sendOut(agent, "/fast on");
    assert.equal(rFast.ok, true);
    assert.equal(usePending.getState().byAgent[agentKey]?.length ?? 0, 0, "/fast on must forget optimistic bubble");

    // 4. /exit -> clears pending & captured cleanly
    const rExit = await sendOut(agent, "/exit");
    assert.equal(rExit.ok, true);
    assert.equal(usePending.getState().byAgent[agentKey]?.length ?? 0, 0);
    assert.equal(useCapturedCommands.getState().byAgent[agentKey]?.length ?? 0, 0);
  } finally {
    stopMobileLink();
    forgetAllForAgent(agentKey);
    useCapturedCommands.getState().clearAgent(agentKey);
    clearMobileSessionResetNotice(agentKey);
    g.WebSocket = origWs;
    g.fetch = origFetch;
  }
});

test("contract 3d: Mobile chatQueue steerMobileComposerNow honors protocol blocksSteer by queueing slash commands while working", async () => {
  const agentKey = "host-q/hc:t10";
  const workingAgent: Agent = {
    key: agentKey,
    localId: "t10",
    source: "hc",
    deviceId: "host-q",
    name: "Claude",
    harness: "claude-code",
    cwd: "/tmp/mob-queue-contract",
    status: "working",
    isShell: false,
    programPid: 9100,
    sessionKey: "claude:q1",
    updatedAt: 1_760_000_000_000,
  };
  try {
    clearMobileQueueForAgent(agentKey);
    for (const cmd of ["/clear", "/compact", "/status", "\\clear"]) {
      const res = await steerMobileComposerNow(workingAgent, cmd);
      assert.equal(res.ok, true, `steerMobileComposerNow("${cmd}") while working must downgrade cleanly to queue`);
    }
    const queued = useMobileQueue.getState().byAgent[agentKey] ?? [];
    assert.deepEqual(
      queued.map((q) => q.text),
      ["/clear", "/compact", "/status", "/clear"],
      "slash commands must be queued (with backslash normalized) instead of steered mid-turn",
    );
    assert.equal(usePending.getState().byAgent[agentKey]?.length ?? 0, 0, "queued slash commands must not create pending outbox sends");
  } finally {
    clearMobileQueueForAgent(agentKey);
    forgetAllForAgent(agentKey);
  }
});

// ---------------------------------------------------------------------------
// Contract 4: matchesOptimisticCommand & matchesOptimisticCommandInNotes
// ---------------------------------------------------------------------------

test("contract 4: matchesOptimisticCommand & matchesOptimisticCommandInNotes cover compact_notice, /reasoning, /reasoning-effort, session_reset, and folded Desktop/Mobile notes", () => {
  // 1. compact_notice matching
  for (const cmd of ["/compact", "/compact keep auth details", "/compress", "/smol", "/shake", "/handoff"]) {
    assert.equal(matchesOptimisticCommand(cmd, { kind: "compact_notice", summary: "上下文已压缩" }), true, `${cmd} -> compact_notice`);
    assert.equal(matchesOptimisticCommand(cmd, { kind: "system", subtype: "compact_boundary", text: "compacted" }), true, `${cmd} -> compact_boundary`);
    assert.equal(matchesOptimisticCommand(cmd, { kind: "system", subtype: "checkpoint", text: "checkpoint" }), true, `${cmd} -> checkpoint`);
  }
  assert.equal(matchesOptimisticCommand("/status", { kind: "compact_notice", summary: "上下文已压缩" }), false);
  assert.equal(matchesOptimisticCommand("/clear", { kind: "compact_notice", summary: "上下文已压缩" }), false);

  // 2. /reasoning, /reasoning-effort, /effort, /thinking, /model, /switch matching model_switch
  for (const [cmd, label] of [
    ["/reasoning high", "思考等级：高"],
    ["/reasoning-effort medium", "思考等级：中"],
    ["/effort xhigh", "思考等级：超高"],
    ["/thinking max", "思考等级：最大"],
    ["/model gpt-5", "模型：gpt-5"],
    ["/switch openai/o3", "模型：openai/o3"],
  ] as const) {
    assert.equal(
      matchesOptimisticCommand(cmd, { kind: "model_switch", label }),
      true,
      `${cmd} must match model_switch(${label})`,
    );
    assert.equal(
      matchesOptimisticCommand(cmd, { kind: "system", subtype: "model_switch", summary: label }),
      true,
      `${cmd} must match system(subtype=model_switch)`,
    );
  }
  assert.equal(matchesOptimisticCommand("/cost", { kind: "model_switch", label: "思考等级：高" }), false);

  // 3. session_reset matching
  for (const cmd of ["/clear", "/new", "/reset", "/fresh", "/newtask"]) {
    assert.equal(matchesOptimisticCommand(cmd, { kind: "session_reset", summary: "已开启新对话" }), true, `${cmd} -> session_reset`);
    assert.equal(matchesOptimisticCommand(cmd, { kind: "system", subtype: "session_reset" }), true, `${cmd} -> subtype session_reset`);
  }
  assert.equal(matchesOptimisticCommand("/compact", { kind: "session_reset" }), false);
  assert.equal(matchesOptimisticCommand("/cost", { kind: "session_reset" }), false);

  // 4. matchesOptimisticCommandInNotes (direct + folded Desktop activity_group + folded Mobile tools)
  assert.equal(matchesOptimisticCommandInNotes("/compact", []), false);
  assert.equal(matchesOptimisticCommandInNotes("/compact", null), false);
  assert.equal(matchesOptimisticCommandInNotes("plain prose", [{ summary: "/cost", text: "ok" }]), false);
  assert.equal(
    matchesOptimisticCommandInNotes("/cost", [
      { summary: "其他通知", text: "unrelated" },
      { summary: "命令 /cost", text: "<command-name>/cost</command-name>" },
    ]),
    true,
  );
  assert.equal(
    matchesOptimisticCommandInNotes("/reasoning-effort high", [
      { kind: "system", summary: "命令 /reasoning-effort", text: "<command-name>reasoning-effort</command-name><command-args>high</command-args>" },
    ]),
    true,
  );

  // Folded Desktop `activity_group.notes` -> reconcileOutgoingSends matches & drops optimistic bubble
  const baseTs = 1_760_000_100_000;
  const sharedEvents: ConvEvent[] = [
    { id: "tc-1", session: "claude:s9", kind: "tool_call", call_id: "c1", name: "Read", input: { file_path: "a.ts" }, ts: baseTs },
    { id: "tr-1", session: "claude:s9", kind: "tool_result", call_id: "c1", output: "ok", ts: baseTs + 50 },
    { id: "sys-note", session: "claude:s9", kind: "system", summary: "命令 /status", text: "<command-name>/status</command-name>", ts: baseTs + 100 },
    { id: "tc-2", session: "claude:s9", kind: "tool_call", call_id: "c2", name: "Read", input: { file_path: "b.ts" }, ts: baseTs + 150 },
    { id: "tr-2", session: "claude:s9", kind: "tool_result", call_id: "c2", output: "ok", ts: baseTs + 200 },
  ];

  const deskFolded: ChatRow[] = foldConvEvents(sharedEvents, "standard");
  const deskGroup = deskFolded.find((r): r is Extract<ChatRow, { kind: "activity_group" }> => r.kind === "activity_group");
  assert.ok(deskGroup, "Desktop must fold tool+system run into activity_group");
  assert.equal(matchesOptimisticCommandInNotes("/status", deskGroup.notes), true);

  const deskReconciled = reconcileOutgoingSends(
    [{ id: "ds-1", text: "/status", attachedCount: 0, harness: "claude", ts: baseTs + 90, state: "sent" }],
    deskFolded,
    "idle",
    baseTs + 500,
  );
  assert.deepEqual(deskReconciled.matchedIds, ["ds-1"], "Desktop reconcileOutgoingSends must match folded activity_group.notes");
  assert.equal(deskReconciled.unmatched.length, 0);
  assert.equal(deskReconciled.awaitingReply, false);

  // Folded Mobile `tools.notes` -> followSends matches & clears optimistic bubble
  const mobFolded = foldMobileEvents(sharedEvents, "standard");
  const mobGroup = mobFolded.find((r) => r.type === "tools");
  assert.ok(mobGroup && mobGroup.type === "tools", "Mobile must fold tool+system run into tools group");
  assert.equal(matchesOptimisticCommandInNotes("/status", mobGroup.notes), true);

  const mobReconciled = followSends(
    [{ id: "ms-1", text: "/status", ts: baseTs + 90, sentAt: baseTs + 90, state: "sent" }],
    mobFolded,
    { status: "idle", harness: "claude" },
    baseTs + 500,
  );
  assert.equal(mobReconciled.shown.length, 0, "Mobile followSends must match folded tools.notes");
  assert.equal(mobReconciled.echoes.get(mobGroup.id)?.id, "ms-1");
  assert.equal(mobReconciled.awaiting, false);
});
