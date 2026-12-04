/**
 * Layer 5 Deterministic Seeded Chaos Simulation & Adversarial Fuzzing Suite:
 * Slash Command Sync, Multi-Hop Session Rotation, SWR Cache Isolation, Mobile Outbox,
 * Linear Local-Command Tag Parsing, KittyHost CJK/Emoji Chunking, and SessionHints/Uniflo Binding.
 *
 * Drives real production modules across 6,000 stateful chaos operations (3 deterministic seeds x 2,000 ops)
 * plus 3,600+ adversarial fuzz cases with zero external dependencies, zero unseeded randomness,
 * zero real agents, and zero wall-clock sleeps.
 *
 * Run via nightly gate or directly from repository root:
 *   node --import ./scripts/verify/workspace-resolve-hook.mjs --test tests/simulation/slash-session-rotation-chaos.test.ts
 *   node --test tests/simulation/slash-session-rotation-chaos.test.ts
 *
 * Override base seed for targeted reproduction:
 *   SIM_SEED=20261204 node --import ./scripts/verify/workspace-resolve-hook.mjs --test tests/simulation/slash-session-rotation-chaos.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Self-Contained Module Loader Hooks (main checkout, worktrees, nightly & CI)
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
    // ignore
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
const simMobileStorage = new Map<string, string>();
(globalThis as Record<string, unknown>).__hpSlashSimStorage = simMobileStorage;

const VIRTUAL_SHIMS = new Map<string, string>([
  [
    "@react-native-async-storage/async-storage",
    `export default {
      async getItem(k) { return globalThis.__hpSlashSimStorage.has(k) ? globalThis.__hpSlashSimStorage.get(k) : null; },
      async setItem(k, v) { globalThis.__hpSlashSimStorage.set(k, String(v)); },
      async removeItem(k) { globalThis.__hpSlashSimStorage.delete(k); },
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
      if (specifier.startsWith("@tauri-apps/")) return { url: "slash-sim:tauri", shortCircuit: true };
      if (specifier.endsWith("modules/pocket-native")) return { url: "slash-sim:pocket-native", shortCircuit: true };
      if (VIRTUAL_SHIMS.has(specifier)) return { url: `slash-sim:${specifier}`, shortCircuit: true };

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
      if (url === "slash-sim:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url === "slash-sim:tauri") {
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
      if (url.startsWith("slash-sim:")) {
        return {
          format: "module",
          source: VIRTUAL_SHIMS.get(url.slice("slash-sim:".length))!,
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
// Production Module Imports
// ---------------------------------------------------------------------------

import type { Agent, ConvEvent } from "../../packages/protocol/src/index.ts";
import type { IncrementalFoldCache, SessionOwner } from "../../apps/desktop/src/lib/chatFold.ts";
import type { OutgoingSendLike } from "../../apps/desktop/src/lib/chatQueueLogic.ts";
import type { PendingSend } from "../../apps/mobile/src/lib/store.ts";

const {
  classifySlashAction,
  parseLocalCommandOutputTag,
} = await import("@herdr-pocket/protocol");

const { SessionHints } = await import("../../apps/hostd/src/sessionhint.ts");
const { UnifloAdapter } = await import("../../apps/hostd/src/uniflo.ts");
const { KittyHostStream } = await import("../../apps/hostd/src/kittyHost.ts");

const {
  foldConvEvents,
  foldConvEventsIncremental,
  mergeConvEvents,
  reconcileSessionEventsBatch,
  resolveSessionTrackTransition,
} = await import("../../apps/desktop/src/lib/chatFold.ts");
const {
  dedupeCapturedAgainstRows,
  reconcileOutgoingSends,
} = await import("../../apps/desktop/src/lib/chatQueueLogic.ts");
const {
  clearSessionEventsCache,
  createSessionPrefetcher,
  getCachedSessionEvents,
  invalidateCachedSession,
  setCachedSessionEvents,
} = await import("../../apps/desktop/src/lib/sessionEventsCache.ts");

const {
  createInitialMobileSessionState,
  resolveMobileQuerySessionSync,
  resolveMobileSessionTransition,
} = await import("../../apps/mobile/src/lib/chatSessionState.ts");
const {
  combineOlderAndLiveEvents,
  foldEvents: foldMobileEvents,
  interleaveMobileRows,
  mergeEvents: mergeMobileEvents,
  prependOlderEvents,
} = await import("../../apps/mobile/src/lib/chatFold.ts");
const {
  followSends,
  forget,
  forgetAllForAgent,
  useCapturedCommands,
} = await import("../../apps/mobile/src/lib/outbox.ts");
const {
  clearMobileSessionResetNotice,
  triggerMobileSessionReset,
} = await import("../../apps/mobile/src/lib/sessionReset.ts");
const { usePending } = await import("../../apps/mobile/src/lib/store.ts");

// ---------------------------------------------------------------------------
// Deterministic Mulberry32 PRNG (Zero Unseeded Randomness) & Hermetic Temp Dirs
// ---------------------------------------------------------------------------

const DEFAULT_BASE_SEED = 20261204;
const BASE_SEED = (() => {
  const raw = process.env.SIM_SEED;
  if (!raw) return DEFAULT_BASE_SEED;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed >>> 0 : DEFAULT_BASE_SEED;
})();

const CHAOS_SEEDS = [
  BASE_SEED,
  (BASE_SEED ^ 0x9e3779b9) >>> 0,
  (BASE_SEED + 7_919_101) >>> 0,
] as const;

const OPS_PER_SEED = 2_000; // 3 seeds x 2,000 = 6,000 deterministic stateful chaos operations

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  clearSessionEventsCache();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function createHermeticUniflo(): InstanceType<typeof UnifloAdapter> {
  const uniflo = new UnifloAdapter("http://127.0.0.1:1");
  (uniflo as unknown as { asyncTranscriptMeta: boolean }).asyncTranscriptMeta = true;
  (uniflo as unknown as { get: (u: string) => Promise<unknown> }).get = async () => {
    throw new Error("hermetic-offline");
  };
  return uniflo;
}

function writeClaudePidFile(homeDir: string, pid: number, sessionId: string, trailing = ""): void {
  const sessDir = path.join(homeDir, ".claude", "sessions");
  mkdirSync(sessDir, { recursive: true });
  const target = path.join(sessDir, `${pid}.json`);
  const tmp = path.join(sessDir, `.${pid}.json.tmp`);
  writeFileSync(tmp, `${JSON.stringify({ pid, sessionId })}${trailing}`, "utf8");
  renameSync(tmp, target);
}

// ---------------------------------------------------------------------------
// Suite 1: 6,000-Op Multi-Seed Stateful Chaos Simulation
// ---------------------------------------------------------------------------

const CHAOS_OPS = [
  "SLASH_RESET",
  "MULTI_HOP_ROTATE",
  "SLASH_COMPACT",
  "SLASH_MODEL_EFFORT",
  "SLASH_VIEWER",
  "SLASH_PICKER_OR_SWITCH",
  "NORMAL_TURN",
  "OUT_OF_ORDER_POLL",
  "OUT_OF_ORDER_OLDER",
  "SSE_FRAME",
  "COLD_PREFETCH_RACE",
  "MOBILE_OUTBOX_OP",
  "GENUINE_CRASH_RELAUNCH",
] as const;

type ChaosOp = (typeof CHAOS_OPS)[number];

const RESET_CMDS = ["/clear", "/new", "/reset", "/fresh"] as const;
const COMPACT_CMDS = ["/compact", "/compact focus on sync", "/compress"] as const;
const MODEL_EFFORT_CMDS = [
  "/model gpt-5",
  "/model",
  "/effort high",
  "/effort",
  "/reasoning-effort xhigh",
  "/thinking max",
  "/switch openai/o3:high",
] as const;
const VIEWER_CMDS = ["/status", "/cost", "/context", "/help"] as const;
const PICKER_SWITCH_CMDS = ["/resume", "/rewind", "/resume s-prev", "/rewind 1"] as const;

describe(`L5 Slash & Session-Rotation Chaos Simulation (base SIM_SEED=${BASE_SEED})`, () => {
  test(`SIM-SLASH-6K: ${CHAOS_SEEDS.length * OPS_PER_SEED} deterministic stateful chaos operations across ${CHAOS_SEEDS.length} seeds uphold all Safety & Liveness invariants`, async () => {
    let totalOpsExecuted = 0;

    for (const seed of CHAOS_SEEDS) {
      const rng = createMulberry32(seed);
      const fakeHome = makeTempDir(`slash-sim-${seed}-`);
      const hints = new SessionHints(fakeHome);
      const uniflo = createHermeticUniflo();
      clearSessionEventsCache();

      const agentKey = `sim-host/hc:t_${seed}`;
      const deviceId = "sim-host";
      const cwd = "/tmp/slash-chaos-ws";
      let pid = 30_000 + (seed % 1000);
      let startupResumeId = `sess_${seed}_0001`;
      let argv = ["claude", "--resume", startupResumeId];
      let sessionCounter = 1;
      let virtualNow = 1_760_000_000_000;
      let eventSeq = 0;

      // Ground-truth host / Uniflo state
      let currentSessionKey: string | null = `claude:${startupResumeId}`;
      const retiredSessions: string[] = [];
      let sessionClearedAt: number | undefined = undefined;
      let clearedSessionsMap = new Map<string, { at: number; prevSessionKey?: string }>();
      let genuinelyCrashed = false;
      let agentStatus: Agent["status"] = "idle";

      const unifloSessions: Array<{
        key: string;
        harness: string;
        cwd: string;
        title: string;
        pid: number;
        started_at: number;
        updated_at: number;
        status: string;
      }> = [
        {
          key: currentSessionKey,
          harness: "claude",
          cwd,
          title: "Initial session",
          pid,
          started_at: virtualNow - 10_000,
          updated_at: virtualNow,
          status: "idle",
        },
      ];
      writeClaudePidFile(fakeHome, pid, startupResumeId);

      // Desktop state (mirroring AgentsView + chatFold + chatQueueLogic + sessionEventsCache)
      let deskTrack: SessionOwner = { agentKey, sessionKey: currentSessionKey, program: `pid:${pid}` };
      let deskOwner: SessionOwner = { agentKey, sessionKey: currentSessionKey, program: `pid:${pid}` };
      let deskEvents: ConvEvent[] = [];
      let deskFoldCache: IncrementalFoldCache | null = null;
      let deskOutgoing: OutgoingSendLike[] = [];
      let deskCaptured: Array<{ id: string; command: string; output: string; ts: number }> = [];

      // Mobile state (mirroring chatSessionState + chatFold + outbox + sessionReset)
      const initMob = createInitialMobileSessionState({
        agentKey,
        agentSessionKey: currentSessionKey,
        program: `pid:${pid}`,
        exitedToShell: false,
      });
      let mobState = initMob.sessionState;
      let mobEnded = initMob.sessionEnded;
      let mobCleared = initMob.sessionCleared;
      let mobOlderEvents: ConvEvent[] = [];
      let mobLiveEvents: ConvEvent[] = [];
      let mobResetNotice: ReturnType<typeof triggerMobileSessionReset> | null = null;
      let lastNonPromptSlashCmd: string | null = null;

      forgetAllForAgent(agentKey);
      useCapturedCommands.getState().clearAgent(agentKey);
      clearMobileSessionResetNotice(agentKey);

      // Prefetcher with manually controlled deferred promises for deterministic cold-cache race testing
      const deferredPrefetches: Array<{
        sessionKey: string;
        events: ConvEvent[];
        resolve: (val: { sessionKey: string; events: ConvEvent[]; more: boolean; nextBefore: null }) => void;
      }> = [];
      const prefetcher = createSessionPrefetcher(
        (_dev, _ak, _lim) =>
          new Promise((resolve) => {
            const snapKey = currentSessionKey ?? retiredSessions[retiredSessions.length - 1] ?? `claude:${startupResumeId}`;
            const snapEvents = [makeSessionEvent(snapKey, "user_message", `prefetched-${eventSeq}`, virtualNow)];
            deferredPrefetches.push({ sessionKey: snapKey, events: snapEvents, resolve });
          }),
        { concurrency: 2, ttlMs: 1_000, now: () => virtualNow },
      );

      function makeSessionEvent(
        sk: string,
        kind: ConvEvent["kind"],
        text: string,
        ts: number,
        extra?: Partial<ConvEvent>,
      ): ConvEvent {
        eventSeq += 1;
        const pos = String(1000 + eventSeq * 20);
        if (kind === "user_message") {
          return { id: `${sk}:u:${eventSeq}`, session: sk, kind: "user_message", text, ts, pos, ...(extra as object) } as ConvEvent;
        }
        if (kind === "assistant_message") {
          return { id: `${sk}:a:${eventSeq}`, session: sk, kind: "assistant_message", text, ts, pos, ...(extra as object) } as ConvEvent;
        }
        if (kind === "system") {
          return { id: `${sk}:s:${eventSeq}`, session: sk, kind: "system", text, ts, pos, ...(extra as object) } as ConvEvent;
        }
        if (kind === "tool_call") {
          return {
            id: `${sk}:tc:${eventSeq}`,
            session: sk,
            kind: "tool_call",
            call_id: `call-${eventSeq}`,
            name: "Read",
            input: { file_path: "src/index.ts" },
            ts,
            pos,
            ...(extra as object),
          } as ConvEvent;
        }
        if (kind === "tool_result") {
          return {
            id: `${sk}:tr:${eventSeq}`,
            session: sk,
            kind: "tool_result",
            call_id: `call-${eventSeq}`,
            output: text,
            ts,
            pos,
            ...(extra as object),
          } as ConvEvent;
        }
        return { id: `${sk}:te:${eventSeq}`, session: sk, kind: "turn_end", ts, pos } as ConvEvent;
      }

      const failDiag = (step: number, op: ChaosOp, msg: string) =>
        `seed=${seed} step=${step} op=${op} cur=${String(currentSessionKey)} owner=${String(deskOwner.sessionKey)}: ${msg}`;

      const applyDesktopSessionCleared = (cmd: string, boundaryTs: number, nextSk: string | null) => {
        invalidateCachedSession(agentKey);
        const tr = resolveSessionTrackTransition(deskTrack, deskOwner, agentKey, nextSk, `pid:${pid}`);
        deskTrack = tr.nextTrack;
        deskOwner = tr.nextOwner;
        deskEvents = [];
        deskFoldCache = null;
        deskOutgoing = [];
        deskCaptured = [];
        void cmd;
        void boundaryTs;
      };

      const applyMobileSnapshot = (
        step: number,
        op: ChaosOp,
        nextSk: string | undefined,
        prog: string | undefined,
        exited: boolean,
        clearedTs: number | undefined,
      ) => {
        const input = {
          agentKey,
          agentSessionKey: nextSk,
          program: prog,
          exitedToShell: exited,
          sessionClearedAt: clearedTs,
        };
        const res = resolveMobileSessionTransition(mobState, mobEnded, input, mobCleared);
        mobState = res.nextState;
        mobEnded = res.nextEnded;
        mobCleared = res.nextCleared;
        if (res.clearedTransition || res.shellExited) {
          mobOlderEvents = [];
          mobLiveEvents = [];
        }
        // Strict idempotence invariant on every single Mobile transition
        const idem = resolveMobileSessionTransition(mobState, mobEnded, input, mobCleared);
        assert.equal(idem.stateChanged, false, failDiag(step, op, "resolveMobileSessionTransition not idempotent (stateChanged)"));
        assert.equal(idem.endedChanged, false, failDiag(step, op, "resolveMobileSessionTransition not idempotent (endedChanged)"));
        assert.equal(idem.clearedChanged, false, failDiag(step, op, "resolveMobileSessionTransition not idempotent (clearedChanged)"));
        assert.equal(idem.clearedTransition, false, failDiag(step, op, "resolveMobileSessionTransition not idempotent (clearedTransition)"));
      };

      const rotateToNewSession = (step: number, op: ChaosOp, withUnifloLag: boolean): string => {
        sessionCounter += 1;
        const newId = `sess_${seed}_${String(sessionCounter).padStart(4, "0")}`;
        const newSk = `claude:${newId}`;
        if (currentSessionKey && !retiredSessions.includes(currentSessionKey)) {
          retiredSessions.push(currentSessionKey);
        }
        writeClaudePidFile(fakeHome, pid, newId);
        hints.invalidatePid(pid);
        uniflo.clearNamedNegativeCache();

        const rawAgent: Agent = {
          key: agentKey,
          localId: `t_${seed}`,
          source: "hc",
          deviceId,
          name: "SimAgent",
          harness: "claude-code",
          cwd,
          status: "idle",
          isShell: false,
          programPid: pid,
          updatedAt: virtualNow,
        };
        const hintKey = hints.key("claude", argv, pid, { agentKey });
        assert.equal(hintKey, newSk, failDiag(step, op, `SessionHints.key expected ${newSk}, got ${String(hintKey)}`));

        if (withUnifloLag) {
          // Hint points to newSk BEFORE Uniflo has indexed newSk -> enrich MUST NOT fall back to old session!
          (uniflo as unknown as { sessions: unknown[] }).sessions = unifloSessions;
          const [lagEnriched] = uniflo.enrich(
            [rawAgent],
            new Map([[agentKey, pid]]),
            new Map([[agentKey, newSk]]),
            new Map([[agentKey, virtualNow - 20_000]]),
            new Map(),
            undefined,
            clearedSessionsMap,
          );
          assert.equal(
            lagEnriched!.sessionKey,
            undefined,
            failDiag(step, op, `Uniflo hint-miss fell back to stale sessionKey=${String(lagEnriched!.sessionKey)}`),
          );
        }

        // Now Uniflo indexes the rotated session
        unifloSessions.push({
          key: newSk,
          harness: "claude",
          cwd,
          title: `Session ${sessionCounter}`,
          pid,
          started_at: virtualNow,
          updated_at: virtualNow + 10,
          status: "idle",
        });
        uniflo.clearNamedNegativeCache();
        (uniflo as unknown as { sessions: unknown[] }).sessions = unifloSessions;
        const [bound] = uniflo.enrich(
          [rawAgent],
          new Map([[agentKey, pid]]),
          new Map([[agentKey, newSk]]),
          new Map([[agentKey, virtualNow - 20_000]]),
          new Map(),
          undefined,
          clearedSessionsMap,
        );
        assert.equal(bound!.sessionKey, newSk, failDiag(step, op, `Uniflo failed to bind newly indexed session ${newSk}`));

        currentSessionKey = newSk;
        // Desktop & Mobile rotate cleanly
        invalidateCachedSession(agentKey);
        const tr = resolveSessionTrackTransition(deskTrack, deskOwner, agentKey, newSk, `pid:${pid}`);
        deskTrack = tr.nextTrack;
        deskOwner = tr.nextOwner;
        if (tr.switched) {
          deskEvents = [];
          deskFoldCache = null;
        }
        mobOlderEvents = [];
        mobLiveEvents = [];
        applyMobileSnapshot(step, op, newSk, `pid:${pid}`, false, sessionClearedAt);
        return newSk;
      };

      const checkAllInvariants = (step: number, op: ChaosOp) => {
        // Invariant 1: Zero SWR cache poisoning & zero cross-session event leak in Desktop timeline
        if (deskOwner.sessionKey) {
          for (const ev of deskEvents) {
            assert.equal(
              ev.session,
              deskOwner.sessionKey,
              failDiag(step, op, `SWR/timeline cross-session leak: event from ${ev.session} in owner ${deskOwner.sessionKey}`),
            );
          }
          const cached = getCachedSessionEvents(agentKey, deskOwner.sessionKey);
          if (cached) {
            for (const ev of cached.events) {
              assert.equal(
                ev.session,
                deskOwner.sessionKey,
                failDiag(step, op, `SWR cache entry for ${deskOwner.sessionKey} poisoned with ${ev.session}`),
              );
            }
          }
        } else {
          assert.equal(deskEvents.length, 0, failDiag(step, op, "cleared/null owner must have 0 displayed events"));
        }

        // Invariant 2: Zero sessionEnded crash state when NOT genuinely crashed!
        if (!genuinelyCrashed) {
          assert.equal(
            mobEnded,
            false,
            failDiag(step, op, "clean slash reset/rotation falsely triggered Mobile sessionEnded crash banner"),
          );
        }

        // Invariant 3: Zero stuck awaitingReply / awaiting when newest send is non-prompt slash command
        const deskRows = foldConvEvents(deskEvents, "standard");
        const deskRec = reconcileOutgoingSends(deskOutgoing, deskRows, agentStatus, virtualNow);
        const latestDesk = deskOutgoing
          .filter((s) => s.state !== "failed")
          .reduce<OutgoingSendLike | undefined>((best, cur) => (!best || cur.ts > best.ts ? cur : best), undefined);
        if (latestDesk) {
          const parsedLatest = classifySlashAction(latestDesk.text, "claude", {
            hasAttachments: latestDesk.attachedCount > 0,
          });
          if (parsedLatest && !parsedLatest.expectsAssistantReply) {
            assert.equal(
              deskRec.awaitingReply,
              false,
              failDiag(step, op, `Desktop awaitingReply=true for non-prompt slash "${latestDesk.text}"`),
            );
          }
        }

        const mobAllEvents = combineOlderAndLiveEvents(mobOlderEvents, mobLiveEvents);
        const mobFolded = foldMobileEvents(mobAllEvents, "standard");
        const mobPendingList = usePending.getState().byAgent[agentKey] ?? [];
        const mobFollow = followSends(mobPendingList, mobFolded, { status: agentStatus, harness: "claude" }, virtualNow);
        const latestMob = mobPendingList
          .filter((s) => s.state !== "failed")
          .reduce<PendingSend | undefined>((best, cur) => (!best || cur.ts > best.ts ? cur : best), undefined);
        if (latestMob) {
          const parsedMob = classifySlashAction(latestMob.text, "claude", {
            hasAttachments: Boolean(latestMob.pictures?.length),
          });
          if (parsedMob && !parsedMob.expectsAssistantReply) {
            assert.equal(
              mobFollow.awaiting,
              false,
              failDiag(step, op, `Mobile followSends.awaiting=true for non-prompt slash "${latestMob.text}"`),
            );
          }
        }

        // Invariant 4: Mobile cleared query gate suppresses stale React Query data
        if (!mobState.session && retiredSessions.length > 0) {
          const staleKey = retiredSessions[retiredSessions.length - 1]!;
          const qGate = resolveMobileQuerySessionSync({
            agentKey,
            session: mobState.session,
            hasSession: Boolean(mobState.session),
            shellExited: genuinelyCrashed,
            queryData: {
              sessionKey: staleKey,
              events: [makeSessionEvent(staleKey, "user_message", "zombie-query-event", virtualNow - 5000)],
            },
          });
          assert.equal(qGate.effectivePageData, undefined, failDiag(step, op, "Mobile query gate leaked stale queryData after clear"));
          assert.equal(qGate.pageEvents, undefined, failDiag(step, op, "Mobile query gate leaked stale pageEvents after clear"));
        }

        // Invariant 5: Incremental desktop fold exact structural parity with full fold
        if (step % 25 === 0) {
          const inc = foldConvEventsIncremental(deskFoldCache, deskEvents, "standard");
          deskFoldCache = inc.cache;
          assert.deepEqual(inc.rows, deskRows, failDiag(step, op, "foldConvEventsIncremental diverged from foldConvEvents"));
        }
        void lastNonPromptSlashCmd;
      };

      for (let step = 0; step < OPS_PER_SEED; step++) {
        totalOpsExecuted += 1;
        virtualNow += randInt(rng, 250, 2_500);
        const op = pick(rng, CHAOS_OPS);

        // If crashed from an earlier GENUINE_CRASH_RELAUNCH, relaunch on next non-crash op
        if (genuinelyCrashed && op !== "GENUINE_CRASH_RELAUNCH") {
          genuinelyCrashed = false;
          pid += 1;
          sessionCounter += 1;
          const relaunchId = `sess_${seed}_${String(sessionCounter).padStart(4, "0")}`;
          const relaunchSk = `claude:${relaunchId}`;
          startupResumeId = relaunchId;
          argv = ["claude", "--resume", relaunchId];
          writeClaudePidFile(fakeHome, pid, relaunchId);
          unifloSessions.push({
            key: relaunchSk,
            harness: "claude",
            cwd,
            title: "Relaunched",
            pid,
            started_at: virtualNow,
            updated_at: virtualNow,
            status: "idle",
          });
          currentSessionKey = relaunchSk;
          sessionClearedAt = undefined;
          clearedSessionsMap.clear();
          const tr = resolveSessionTrackTransition(deskTrack, deskOwner, agentKey, relaunchSk, `pid:${pid}`);
          deskTrack = tr.nextTrack;
          deskOwner = tr.nextOwner;
          deskEvents = [];
          deskFoldCache = null;
          mobOlderEvents = [];
          mobLiveEvents = [];
          applyMobileSnapshot(step, op, relaunchSk, `pid:${pid}`, false, undefined);
        }

        switch (op) {
          case "SLASH_RESET": {
            const cmd = pick(rng, RESET_CMDS);
            const parsed = classifySlashAction(cmd, "claude");
            assert.equal(parsed?.actionKind, "session_reset");
            assert.equal(parsed?.expectsAssistantReply, false);
            assert.equal(parsed?.isClearBoundary, true);

            const prevSk = currentSessionKey ?? undefined;
            if (prevSk && !retiredSessions.includes(prevSk)) retiredSessions.push(prevSk);
            sessionClearedAt = virtualNow;
            clearedSessionsMap.set(agentKey, { at: virtualNow, prevSessionKey: prevSk });
            hints.markSessionReset(agentKey, pid, argv);
            uniflo.clearNamedNegativeCache();
            currentSessionKey = null;

            // Remove old pid file briefly to ensure startup `--resume <old>` pin is suppressed!
            rmSync(path.join(fakeHome, ".claude", "sessions", `${pid}.json`), { force: true });
            assert.equal(
              hints.key("claude", argv, pid, { agentKey }),
              undefined,
              failDiag(step, op, "startup --resume argv pin leaked after markSessionReset"),
            );

            // Desktop & Mobile reset cleanly
            applyDesktopSessionCleared(cmd, virtualNow, null);
            mobResetNotice = triggerMobileSessionReset(agentKey, {
              command: cmd,
              boundaryTs: virtualNow,
              notice: "已开启新对话",
              nextSessionKey: null,
            });
            mobOlderEvents = [];
            mobLiveEvents = [];
            applyMobileSnapshot(step, op, undefined, `pid:${pid}`, false, sessionClearedAt);

            // Immediate post-reset checks: ZERO stuck optimistic bubbles!
            assert.equal(deskOutgoing.length, 0, failDiag(step, op, "Desktop leaked optimistic sends across reset"));
            assert.equal(usePending.getState().byAgent[agentKey]?.length ?? 0, 0, failDiag(step, op, "Mobile leaked usePending across reset"));
            assert.equal(mobEnded, false, failDiag(step, op, "clean reset set Mobile sessionEnded=true"));
            assert.equal(mobCleared, true, failDiag(step, op, "clean reset did not set Mobile sessionCleared=true"));

            // In 60% of resets, rotate to a brand-new session immediately (with or without Uniflo lag)
            if (rng() < 0.6) {
              rotateToNewSession(step, op, rng() < 0.5);
            }
            break;
          }

          case "MULTI_HOP_ROTATE": {
            // Execute 2-hop S_a -> S_b -> S_c rotation (with hint-miss lag on hop 1)
            const hops = randInt(rng, 2, 3);
            const hoppedKeys: string[] = [];
            for (let h = 0; h < hops; h += 1) {
              virtualNow += 50;
              hoppedKeys.push(rotateToNewSession(step, op, h === 0));
            }
            const latestKey = hoppedKeys[hoppedKeys.length - 1]!;
            const staleHopKey = hoppedKeys[0]!;
            // Populate latest session with 1 fresh event & SWR cache
            const freshEv = makeSessionEvent(latestKey, "user_message", `hop-fresh-${step}`, virtualNow);
            deskEvents = mergeConvEvents([], [freshEv]);
            setCachedSessionEvents(agentKey, latestKey, deskEvents, null, virtualNow);
            mobLiveEvents = mergeMobileEvents([], [freshEv]);

            // Late poll from earlier hop MUST be discarded and never poison latestKey
            const staleHopRes = reconcileSessionEventsBatch({
              kind: "poll",
              prevEvents: deskEvents,
              owner: deskOwner,
              track: deskTrack,
              requestAgentKey: agentKey,
              requestSessionKey: staleHopKey,
              responseSessionKey: staleHopKey,
              responseEvents: [makeSessionEvent(staleHopKey, "user_message", "stale-hop", virtualNow - 100)],
            });
            assert.equal(staleHopRes.action, "discard", failDiag(step, op, "multi-hop stale poll was not discarded"));
            break;
          }

          case "SLASH_COMPACT": {
            if (!currentSessionKey) rotateToNewSession(step, op, false);
            const sk = currentSessionKey!;
            const cmd = pick(rng, COMPACT_CMDS);
            const parsed = classifySlashAction(cmd, "claude");
            assert.equal(parsed?.actionKind, "session_compact");
            assert.equal(parsed?.expectsAssistantReply, false);
            lastNonPromptSlashCmd = cmd;

            const sendId = `cmp-${step}`;
            const baselineIds = mobLiveEvents
              .filter((e) => e.kind === "user_message" || e.kind === "system")
              .slice(-64)
              .map((e) => e.id);
            deskOutgoing.push({ id: sendId, text: cmd, attachedCount: 0, harness: "claude", ts: virtualNow, state: "sent" });
            usePending.getState().add(agentKey, cmd, [], baselineIds);
            const mobAdded = usePending.getState().byAgent[agentKey]!;
            const latestAdded = mobAdded[mobAdded.length - 1]!;
            usePending.getState().update(agentKey, latestAdded.id, { state: "sent", sentAt: virtualNow, ts: virtualNow });

            if (rng() < 0.7) {
              const cmpEv = makeSessionEvent(sk, "system", "Context compacted", virtualNow + 20, {
                subtype: "compact_boundary",
                summary: "上下文已压缩",
              });
              deskEvents = mergeConvEvents(deskEvents, [cmpEv]);
              mobLiveEvents = mergeMobileEvents(mobLiveEvents, [cmpEv]);
              setCachedSessionEvents(agentKey, sk, deskEvents, null, virtualNow);
              const rec = reconcileOutgoingSends(deskOutgoing, foldConvEvents(deskEvents), "idle", virtualNow + 40);
              assert.ok(rec.matchedIds.includes(sendId), failDiag(step, op, `Desktop failed to match ${cmd} against compact_notice`));
              deskOutgoing = rec.unmatched;
              const mobFollow = followSends(
                usePending.getState().byAgent[agentKey] ?? [],
                foldMobileEvents(combineOlderAndLiveEvents(mobOlderEvents, mobLiveEvents)),
                { status: "idle", harness: "claude" },
                virtualNow + 40,
              );
              assert.equal(mobFollow.shown.some((x) => x.id === latestAdded.id), false, failDiag(step, op, "Mobile failed to match compact_notice"));
              forget(agentKey, [latestAdded.id]);
            } else {
              // Verify TTL liveness: advancing virtual clock 9s clears compact bubble (either matched a recent compact_notice within 10s slack or expired via 8s slash TTL)
              const hasRecentCompact = deskEvents.some(
                (e) => e.kind === "system" && e.subtype === "compact_boundary" && e.ts >= virtualNow - 10_000,
              );
              const recExp = reconcileOutgoingSends(deskOutgoing, foldConvEvents(deskEvents), "idle", virtualNow + 9_000);
              if (!hasRecentCompact) {
                assert.ok(recExp.expiredIds.includes(sendId), failDiag(step, op, "Desktop slash compact did not expire after 8s TTL"));
              } else {
                assert.ok(
                  recExp.expiredIds.includes(sendId) || recExp.matchedIds.includes(sendId),
                  failDiag(step, op, "Desktop slash compact stayed stuck after 8s TTL"),
                );
              }
              assert.equal(recExp.unmatched.some((s) => s.id === sendId), false);
              assert.equal(recExp.awaitingReply, false);
              deskOutgoing = recExp.unmatched;
              const mobExp = followSends(
                usePending.getState().byAgent[agentKey] ?? [],
                foldMobileEvents(mobLiveEvents),
                { status: "idle", harness: "claude" },
                virtualNow + 9_000,
              );
              assert.ok(mobExp.drop.includes(latestAdded.id), failDiag(step, op, "Mobile slash compact did not expire after 8s TTL"));
              assert.equal(mobExp.shown.some((x) => x.id === latestAdded.id), false);
              forget(agentKey, mobExp.drop);
            }
            break;
          }

          case "SLASH_MODEL_EFFORT": {
            if (!currentSessionKey) rotateToNewSession(step, op, false);
            const sk = currentSessionKey!;
            const cmd = pick(rng, MODEL_EFFORT_CMDS);
            const parsed = classifySlashAction(cmd, "omp");
            assert.ok(parsed);
            assert.equal(parsed.blocksSteer, true);
            assert.equal(parsed.expectsAssistantReply, false);
            lastNonPromptSlashCmd = cmd;

            const sendId = `mod-${step}`;
            deskOutgoing.push({ id: sendId, text: cmd, attachedCount: 0, harness: "omp", ts: virtualNow, state: "sent" });
            const swEv = makeSessionEvent(sk, "system", cmd, virtualNow + 10, {
              subtype: "model_switch",
              summary: cmd.includes("effort") || cmd.includes("thinking") || cmd.includes("reasoning") ? "思考等级：高" : "模型：gpt-5",
            });
            deskEvents = mergeConvEvents(deskEvents, [swEv]);
            mobLiveEvents = mergeMobileEvents(mobLiveEvents, [swEv]);
            setCachedSessionEvents(agentKey, sk, deskEvents, null, virtualNow);

            const rec = reconcileOutgoingSends(deskOutgoing, foldConvEvents(deskEvents), "idle", virtualNow + 30);
            assert.equal(rec.awaitingReply, false);
            deskOutgoing = rec.unmatched.filter((s) => s.id !== sendId);
            break;
          }

          case "SLASH_VIEWER": {
            if (!currentSessionKey) rotateToNewSession(step, op, false);
            const sk = currentSessionKey!;
            const cmd = pick(rng, VIEWER_CMDS);
            const parsed = classifySlashAction(cmd, "claude");
            assert.equal(parsed?.actionKind, "viewer");
            assert.equal(parsed?.expectsAssistantReply, false);
            lastNonPromptSlashCmd = cmd;

            const cap = { id: `cap-${step}`, command: cmd, output: `Output for ${cmd} #${step}`, ts: virtualNow };
            deskCaptured.push(cap);
            const outEv = makeSessionEvent(
              sk,
              "system",
              `<local-command-stdout>${cap.output}</local-command-stdout>`,
              virtualNow + 15,
              { subtype: "command_output", summary: cmd },
            );
            deskEvents = mergeConvEvents(deskEvents, [outEv]);
            mobLiveEvents = mergeMobileEvents(mobLiveEvents, [outEv]);
            setCachedSessionEvents(agentKey, sk, deskEvents, null, virtualNow);

            // Dedupe must prevent duplicate command cards on both Desktop and Mobile
            const survivingDeskCaps = dedupeCapturedAgainstRows(deskCaptured, foldConvEvents(deskEvents));
            assert.equal(
              survivingDeskCaps.some((c) => c.id === cap.id),
              false,
              failDiag(step, op, `Desktop failed to deduplicate captured ${cmd}`),
            );
            deskCaptured = survivingDeskCaps;

            const mobRows = interleaveMobileRows({
              folded: foldMobileEvents(combineOlderAndLiveEvents(mobOlderEvents, mobLiveEvents)),
              sends: followSends([], [], { status: "idle", harness: "claude" }, virtualNow + 20),
              agentKey,
              capturedCommands: [{ id: cap.id, agentKey, command: cmd, output: cap.output, isError: false, panelState: "none", ts: virtualNow }],
              clearedNotice: mobResetNotice,
            });
            assert.equal(
              mobRows.filter((r) => r.type === "command_result" && r.text === cap.output).length,
              1,
              failDiag(step, op, `Mobile rendered duplicate command_result card for ${cmd}`),
            );
            break;
          }

          case "SLASH_PICKER_OR_SWITCH": {
            if (!currentSessionKey) rotateToNewSession(step, op, false);
            const sk = currentSessionKey!;
            const cmd = pick(rng, PICKER_SWITCH_CMDS);
            const parsed = classifySlashAction(cmd, "claude");
            assert.ok(parsed);
            assert.equal(parsed.expectsAssistantReply, false);
            lastNonPromptSlashCmd = cmd;

            if (cmd.startsWith("/rewind") && deskEvents.length > 2) {
              // Simulate `session_replace` frame from in-place truncation/rewind
              const rewound = deskEvents.slice(0, Math.max(1, Math.floor(deskEvents.length / 2)));
              const rep = reconcileSessionEventsBatch({
                kind: "reopened",
                prevEvents: deskEvents,
                owner: deskOwner,
                track: deskTrack,
                requestAgentKey: agentKey,
                requestSessionKey: sk,
                responseSessionKey: sk,
                responseEvents: rewound,
                forceReplace: true,
              });
              assert.equal(rep.action, "replace");
              deskEvents = rep.events;
              deskFoldCache = null;
              setCachedSessionEvents(agentKey, sk, deskEvents, null, virtualNow);
              mobOlderEvents = [];
              mobLiveEvents = [...rewound];
            }
            break;
          }

          case "NORMAL_TURN": {
            if (!currentSessionKey) rotateToNewSession(step, op, false);
            const sk = currentSessionKey!;
            const prompt = `Implement feature step ${step}`;
            const sendId = `u-${step}`;
            deskOutgoing.push({ id: sendId, text: prompt, attachedCount: 0, harness: "claude", ts: virtualNow, state: "sent" });
            const uEv = makeSessionEvent(sk, "user_message", prompt, virtualNow + 10);
            const aEv = makeSessionEvent(sk, "assistant_message", `Done step ${step}`, virtualNow + 25);
            const teEv = makeSessionEvent(sk, "turn_end", "", virtualNow + 30);
            deskEvents = mergeConvEvents(deskEvents, [uEv, aEv, teEv]);
            mobLiveEvents = mergeMobileEvents(mobLiveEvents, [uEv, aEv, teEv]);
            setCachedSessionEvents(agentKey, sk, deskEvents, null, virtualNow);

            const rec = reconcileOutgoingSends(deskOutgoing, foldConvEvents(deskEvents), "idle", virtualNow + 40);
            assert.ok(rec.matchedIds.includes(sendId), failDiag(step, op, "normal user turn did not reconcile"));
            deskOutgoing = rec.unmatched;
            break;
          }

          case "OUT_OF_ORDER_POLL": {
            // Fire a stale poll from a retired session (or unkeyed null) against current Desktop state
            const staleSk = retiredSessions.length > 0 ? pick(rng, retiredSessions) : `claude:retired_${seed}`;
            const unkeyed = rng() < 0.3;
            const staleEv = makeSessionEvent(staleSk, "user_message", `late-poll-${step}`, virtualNow - 20_000);
            const res = reconcileSessionEventsBatch({
              kind: pick(rng, ["poll", "initial", "recovery"] as const),
              prevEvents: deskEvents,
              owner: deskOwner,
              track: deskTrack,
              requestAgentKey: agentKey,
              requestSessionKey: staleSk,
              responseSessionKey: unkeyed ? null : staleSk,
              responseEvents: [staleEv],
            });
            assert.equal(
              res.action,
              "discard",
              failDiag(step, op, `stale poll (req=${staleSk}, res=${unkeyed ? "null" : staleSk}) was NOT discarded`),
            );
            assert.equal(res.events, deskEvents);
            break;
          }

          case "OUT_OF_ORDER_OLDER": {
            // Fire a late `loadOlder` batch: if cleared or mismatched session -> MUST discard; if matching -> merge cleanly
            const targetSk =
              !deskOwner.sessionKey || rng() < 0.65
                ? (retiredSessions.length > 0 ? pick(rng, retiredSessions) : `claude:retired_${seed}`)
                : deskOwner.sessionKey;
            const olderEv = makeSessionEvent(targetSk, "user_message", `older-${step}`, virtualNow - 100_000 - step);
            const res = reconcileSessionEventsBatch({
              kind: "older",
              prevEvents: deskEvents,
              owner: deskOwner,
              track: deskTrack,
              requestAgentKey: agentKey,
              requestSessionKey: targetSk,
              responseSessionKey: targetSk,
              responseEvents: [olderEv],
              more: true,
              nextBefore: `cur-${step}`,
              beforeCursor: `cur-${step - 1}`,
            });
            if (!deskOwner.sessionKey || targetSk !== deskOwner.sessionKey) {
              assert.equal(res.action, "discard", failDiag(step, op, "late loadOlder resurrected cleared or mismatched session"));
            } else {
              assert.equal(res.action, "merge");
              deskEvents = res.events;
              deskFoldCache = null;
              // Also verify Mobile prependOlderEvents deduplication
              mobOlderEvents = prependOlderEvents(mobOlderEvents, [olderEv, olderEv]);
              const ids = mobOlderEvents.map((e) => e.id);
              assert.equal(new Set(ids).size, ids.length, failDiag(step, op, "Mobile prependOlderEvents produced duplicate IDs"));
            }
            break;
          }

          case "SSE_FRAME": {
            const frameType = pick(rng, ["session", "session_cleared", "session_replace"] as const);
            if (frameType === "session_cleared") {
              const prevSk = currentSessionKey ?? undefined;
              if (prevSk && !retiredSessions.includes(prevSk)) retiredSessions.push(prevSk);
              sessionClearedAt = virtualNow;
              clearedSessionsMap.set(agentKey, { at: virtualNow, prevSessionKey: prevSk });
              currentSessionKey = null;
              applyDesktopSessionCleared("/clear", virtualNow, null);
              mobResetNotice = triggerMobileSessionReset(agentKey, { command: "/clear", boundaryTs: virtualNow });
              mobOlderEvents = [];
              mobLiveEvents = [];
              applyMobileSnapshot(step, op, undefined, `pid:${pid}`, false, sessionClearedAt);
            } else if (frameType === "session_replace") {
              if (!currentSessionKey) rotateToNewSession(step, op, false);
              const sk = currentSessionKey!;
              const replacedEv = makeSessionEvent(sk, "assistant_message", `replaced-${step}`, virtualNow);
              deskEvents = mergeConvEvents([], [replacedEv]);
              deskFoldCache = null;
              setCachedSessionEvents(agentKey, sk, deskEvents, null, virtualNow);
              mobOlderEvents = [];
              mobLiveEvents = [replacedEv];
            } else {
              if (!currentSessionKey) rotateToNewSession(step, op, false);
              const sk = currentSessionKey!;
              const liveEv = makeSessionEvent(sk, "assistant_message", `sse-live-${step}`, virtualNow);
              deskEvents = mergeConvEvents(deskEvents, [liveEv]);
              mobLiveEvents = mergeMobileEvents(mobLiveEvents, [liveEv]);
              setCachedSessionEvents(agentKey, sk, deskEvents, null, virtualNow);
            }
            break;
          }

          case "COLD_PREFETCH_RACE": {
            // Start prefetch on cold cache for current session -> invalidate & clear/rotate -> resolve stale prefetch!
            if (!currentSessionKey) rotateToNewSession(step, op, false);
            const victimSk = currentSessionKey!;
            invalidateCachedSession(agentKey); // Ensure cold cache
            assert.equal(getCachedSessionEvents(agentKey, victimSk), null);

            const prefetchPromise = prefetcher.prefetch(deviceId, agentKey, victimSk);
            assert.ok(deferredPrefetches.length > 0, failDiag(step, op, "prefetcher did not start cold-cache fetch"));
            const inflight = deferredPrefetches.pop()!;

            // Race: /clear + invalidateCachedSession(agentKey) while prefetch is still in flight!
            invalidateCachedSession(agentKey);
            if (!retiredSessions.includes(victimSk)) retiredSessions.push(victimSk);
            sessionClearedAt = virtualNow;
            clearedSessionsMap.set(agentKey, { at: virtualNow, prevSessionKey: victimSk });
            currentSessionKey = null;
            applyDesktopSessionCleared("/clear", virtualNow, null);
            applyMobileSnapshot(step, op, undefined, `pid:${pid}`, false, sessionClearedAt);

            // Now resolve the stale prefetch response -> MUST NOT poison SWR cache!
            inflight.resolve({
              sessionKey: inflight.sessionKey,
              events: inflight.events,
              more: false,
              nextBefore: null,
            });
            await prefetchPromise;

            assert.equal(
              getCachedSessionEvents(agentKey, victimSk),
              null,
              failDiag(step, op, `cold-cache prefetch race poisoned SWR cache for invalidated ${victimSk}`),
            );
            break;
          }

          case "MOBILE_OUTBOX_OP": {
            const subOp = pick(rng, ["add_slash_sent", "add_slash_uncertain", "add_failed", "ttl_sweep"] as const);
            if (subOp === "add_slash_sent" || subOp === "add_slash_uncertain") {
              const cmd = pick(rng, ["/status", "/cost", "/compact", "/effort high"] as const);
              const baselineIds = mobLiveEvents
                .filter((e) => e.kind === "user_message" || e.kind === "system")
                .slice(-64)
                .map((e) => e.id);
              const id = usePending.getState().add(agentKey, cmd, [], baselineIds);
              usePending.getState().update(agentKey, id, {
                state: subOp === "add_slash_sent" ? "sent" : "uncertain",
                ts: virtualNow,
                sentAt: virtualNow,
              });
              const ttlCheckNow = virtualNow + (subOp === "add_slash_sent" ? 8_500 : 15_500);
              const exp = followSends(
                usePending.getState().byAgent[agentKey] ?? [],
                foldMobileEvents(mobLiveEvents),
                { status: "idle", harness: "claude" },
                ttlCheckNow,
              );
              assert.ok(exp.drop.includes(id), failDiag(step, op, `Mobile ${subOp} slash "${cmd}" did not expire within slash TTL`));
              assert.equal(exp.shown.some((x) => x.id === id), false);
              assert.equal(exp.awaiting, false);
              forget(agentKey, exp.drop);
            } else if (subOp === "add_failed") {
              const id = usePending.getState().add(agentKey, "failed normal msg", []);
              usePending.getState().update(agentKey, id, { state: "failed", ts: virtualNow, error: "net err" });
              const f = followSends(
                usePending.getState().byAgent[agentKey] ?? [],
                foldMobileEvents(mobLiveEvents),
                { status: "idle", harness: "claude" },
                virtualNow + 100,
              );
              assert.equal(f.awaiting, false, failDiag(step, op, "failed send must never set Mobile awaiting=true"));
              forget(agentKey, [id]);
            } else {
              const cur = usePending.getState().byAgent[agentKey] ?? [];
              const swept = followSends(cur, foldMobileEvents(mobLiveEvents), { status: "idle", harness: "claude" }, virtualNow + 20_000);
              if (swept.drop.length) forget(agentKey, swept.drop);
            }
            break;
          }

          case "GENUINE_CRASH_RELAUNCH": {
            if (!genuinelyCrashed && currentSessionKey) {
              genuinelyCrashed = true;
              if (!retiredSessions.includes(currentSessionKey)) retiredSessions.push(currentSessionKey);
              currentSessionKey = null;
              const tr = resolveSessionTrackTransition(deskTrack, deskOwner, agentKey, undefined, "shell");
              deskTrack = tr.nextTrack;
              deskOwner = tr.nextOwner;
              deskEvents = [];
              deskFoldCache = null;
              applyMobileSnapshot(step, op, undefined, "shell", true, sessionClearedAt);
              assert.equal(mobEnded, true, failDiag(step, op, "genuine exitedToShell crash must set Mobile sessionEnded=true"));
            }
            break;
          }
        }

        // Flush any stale deferred prefetches safely
        while (deferredPrefetches.length > 0) {
          const d = deferredPrefetches.pop()!;
          d.resolve({ sessionKey: d.sessionKey, events: d.events, more: false, nextBefore: null });
        }

        checkAllInvariants(step, op);
      }

      // Cleanup per-seed store state
      forgetAllForAgent(agentKey);
      useCapturedCommands.getState().clearAgent(agentKey);
      clearMobileSessionResetNotice(agentKey);
      clearSessionEventsCache();
    }

    assert.equal(totalOpsExecuted, CHAOS_SEEDS.length * OPS_PER_SEED);
    assert.ok(totalOpsExecuted >= 5_000, `expected >= 5,000 chaos ops, ran ${totalOpsExecuted}`);
  });

  // -------------------------------------------------------------------------
  // Suite 2: Adversarial Fuzzing of parseLocalCommandOutputTag (Linear O(n))
  // -------------------------------------------------------------------------

  test("FUZZ-LOCAL-TAG: parseLocalCommandOutputTag handles 1,000+ mixed & adversarial repeated payloads in strictly linear < 5ms time", () => {
    const rng = createMulberry32((BASE_SEED ^ 0x51a5_1a6) >>> 0);

    // 1. Adversarial ReDoS regression payloads (unclosed & repeated open tags)
    for (const repeatCount of [30, 100, 500, 2000]) {
      const adversarialUnclosed = `${"<local-command-stdout>".repeat(repeatCount)}trailing-no-close`;
      const t0 = performance.now();
      const resUnclosed = parseLocalCommandOutputTag(adversarialUnclosed);
      const dtUnclosed = performance.now() - t0;
      assert.equal(resUnclosed, null, `unclosed repeated stdout (n=${repeatCount}) must return null`);
      assert.ok(dtUnclosed < 5, `EB-05 ReDoS regression: unclosed n=${repeatCount} took ${dtUnclosed.toFixed(2)}ms (>= 5ms)`);

      const adversarialMixedClosed = Array.from({ length: repeatCount }, (_, i) =>
        i % 2 === 0
          ? `<local-command-stdout>ok-${i}</local-command-stdout>`
          : `<local-command-stderr>err-${i}</local-command-stderr>`,
      ).join("\n");
      const t1 = performance.now();
      const resClosed = parseLocalCommandOutputTag(adversarialMixedClosed);
      const dtClosed = performance.now() - t1;
      assert.ok(resClosed, `closed mixed n=${repeatCount} must parse`);
      assert.equal(resClosed.isError, true, `mixed stdout+stderr n=${repeatCount} must flag isError=true`);
      assert.ok(resClosed.body.includes("ok-0") && resClosed.body.includes(`err-${repeatCount - 1}`));
      assert.ok(dtClosed < 5, `EB-05 perf regression: closed n=${repeatCount} took ${dtClosed.toFixed(2)}ms (>= 5ms)`);
    }

    // 2. 1,000 seeded randomized mixed stdout/stderr fuzz payloads
    const bodySnippets = [
      "Total cost: $0.12",
      "\x1b[32mSynced OK\x1b[0m",
      "原生Git 状态正常",
      "🚀 Deploy ready",
      "line1\nline2",
      "   ",
    ];
    for (let i = 0; i < 1_000; i += 1) {
      const blockCount = randInt(rng, 1, 8);
      const parts: string[] = [];
      const expectedLines: string[] = [];
      let expectedStderr = false;
      for (let b = 0; b < blockCount; b += 1) {
        const isErr = rng() < 0.35;
        if (isErr) expectedStderr = true;
        const snippet = pick(rng, bodySnippets);
        const tag = isErr ? "local-command-stderr" : "local-command-stdout";
        parts.push(`<${tag}>${snippet}</${tag}>`);
        const clean = snippet.replace(/\x1b\[[0-9;]*m/g, "").trim();
        if (clean) expectedLines.push(clean);
      }
      const sep = pick(rng, ["", " ", "\n", "\r\n  "] as const);
      const payload = parts.join(sep);

      const tStart = performance.now();
      const parsed = parseLocalCommandOutputTag(payload);
      const dt = performance.now() - tStart;
      assert.ok(dt < 5, `fuzz case ${i} exceeded 5ms (${dt.toFixed(2)}ms)`);
      assert.ok(parsed, `fuzz case ${i} failed to parse valid mixed blocks`);
      assert.equal(parsed.body, expectedLines.join("\n"), `fuzz case ${i} body mismatch`);
      if (expectedStderr) {
        assert.equal(parsed.isError, true, `fuzz case ${i} with stderr must have isError=true`);
      }

      // Malformed variant (drop last closing tag) must return null fast
      const malformed = `${payload}<local-command-stdout>unterminated`;
      assert.equal(parseLocalCommandOutputTag(malformed), null, `fuzz case ${i} malformed tail must return null`);
    }
  });

  // -------------------------------------------------------------------------
  // Suite 3: Adversarial KittyHostStream CJK / 4-Byte Emoji + 'G' Chunking Fuzz
  // -------------------------------------------------------------------------

  test("FUZZ-KITTY-CJK: KittyHostStream preserves CJK ('原生Git'/'系统Git'), 2-byte, and 4-byte emoji + 'G' across 2,000+ random & boundary chunk splits", () => {
    const rng = createMulberry32((BASE_SEED ^ 0x4b17_7702) >>> 0);

    // Every one of these phrases puts UTF-8 continuation byte 0x9F immediately before ASCII 'G' (0x47)
    // or embeds 4-byte emoji bytes containing 0x9F near 'G'.
    const trickyText = [
      "原生Git",
      "系统Git",
      "真实Git",
      "生成Git",
      "传统Git",
      "总统Git",
      "ßGit",
      "џGit",
      "😀Git",
      "🚀Git",
      "🎉Git",
      "𐐟Git",
      "🀟Git",
      "🟟Git",
      "🪨Git",
    ].join(" | ");

    const kittyQuery = "\x1b_Ga=q,i=42,s=1,v=1,f=24;AAAA\x1b\\";
    const expectedQueryReply = "\x1b_Gi=42;OK\x1b\\";
    const expectedQueryOut = "\x1b_Ga=q,i=42,s=1,v=1,f=24,q=2;AAAA\x1b\\";

    // 1. Exhaustive 1-byte and 2-byte splits over trickyText + real Kitty APC + trickyText
    const combinedStr = `${trickyText}\r\n${kittyQuery}\r\n${trickyText}`;
    const combinedBuf = Buffer.from(combinedStr, "utf8");
    const expectedCombinedStr = `${trickyText}\r\n${expectedQueryOut}\r\n${trickyText}`;

    for (const chunkSize of [1, 2, 3, 4, 5, 7]) {
      const stream = new KittyHostStream();
      const outChunks: Buffer[] = [];
      const replies: Buffer[] = [];
      for (let off = 0; off < combinedBuf.length; off += chunkSize) {
        const res = stream.push(combinedBuf.subarray(off, Math.min(combinedBuf.length, off + chunkSize)));
        if (res.outBytes.length) outChunks.push(res.outBytes);
        replies.push(...res.autoReplies);
      }
      const decoded = Buffer.concat(outChunks).toString("utf8");
      assert.equal(decoded.includes("\uFFFD"), false, `chunkSize=${chunkSize} produced UTF-8 replacement corruption`);
      assert.equal(decoded, expectedCombinedStr, `chunkSize=${chunkSize} corrupted CJK/emoji or Kitty APC output`);
      assert.equal(replies.length, 1, `chunkSize=${chunkSize} missed Kitty a=q autoReply`);
      assert.equal(replies[0]!.toString("utf8"), expectedQueryReply);
    }

    // 2. Single-split sweep at EVERY possible byte offset in `combinedBuf`
    for (let splitAt = 1; splitAt < combinedBuf.length; splitAt += 1) {
      const stream = new KittyHostStream();
      const r1 = stream.push(combinedBuf.subarray(0, splitAt));
      const r2 = stream.push(combinedBuf.subarray(splitAt));
      const decoded = Buffer.concat([r1.outBytes, r2.outBytes]).toString("utf8");
      assert.equal(decoded, expectedCombinedStr, `single-split at byte ${splitAt} corrupted stream`);
      const allReplies = [...r1.autoReplies, ...r2.autoReplies];
      assert.equal(allReplies.length, 1, `single-split at byte ${splitAt} dropped autoReply`);
      assert.equal(allReplies[0]!.toString("utf8"), expectedQueryReply);
    }

    // 3. 2,000 seeded random multi-chunk splits with random combinations of CJK/emoji + Kitty APCs
    const fragments = [
      "原生Git",
      "系统Git",
      "真实Git",
      "ßGit",
      "😀Git",
      "🚀Git",
      "𐐟Git",
      "🀟Git",
      "plain ascii G ",
      "\x1b[36m彩色原生Git\x1b[0m",
    ];

    for (let trial = 0; trial < 2_000; trial += 1) {
      const stream = new KittyHostStream();
      const qId = 100 + trial;
      const prefixText = `${pick(rng, fragments)}-${pick(rng, fragments)}`;
      const suffixText = `${pick(rng, fragments)}-${pick(rng, fragments)}`;
      const includeApc = rng() < 0.7;
      const apcIn = includeApc ? `\x1b_Ga=q,i=${qId},s=1,v=1,f=24;AAAA\x1b\\` : "";
      const apcOut = includeApc ? `\x1b_Ga=q,i=${qId},s=1,v=1,f=24,q=2;AAAA\x1b\\` : "";
      const fullIn = Buffer.from(`${prefixText}${apcIn}${suffixText}`, "utf8");
      const fullExpected = `${prefixText}${apcOut}${suffixText}`;

      const outParts: Buffer[] = [];
      const replies: Buffer[] = [];
      let pos = 0;
      while (pos < fullIn.length) {
        const stepBytes = randInt(rng, 1, 9);
        const next = Math.min(fullIn.length, pos + stepBytes);
        const res = stream.push(fullIn.subarray(pos, next));
        if (res.outBytes.length) outParts.push(res.outBytes);
        replies.push(...res.autoReplies);
        pos = next;
      }

      const decoded = Buffer.concat(outParts).toString("utf8");
      assert.equal(decoded.includes("\uFFFD"), false, `kitty fuzz trial=${trial} emitted U+FFFD`);
      assert.equal(decoded, fullExpected, `kitty fuzz trial=${trial} corrupted CJK/emoji bytes`);
      if (includeApc) {
        assert.equal(replies.length, 1, `kitty fuzz trial=${trial} missing autoReply`);
        assert.equal(replies[0]!.toString("utf8"), `\x1b_Gi=${qId};OK\x1b\\`);
      } else {
        assert.equal(replies.length, 0);
      }
    }
  });

  // -------------------------------------------------------------------------
  // Suite 4: Adversarial SessionHints & Uniflo Hint-Miss No-Fallback Fuzzing
  // -------------------------------------------------------------------------

  test("FUZZ-HINTS-UNIFLO: SessionHints & UnifloAdapter uphold hint-miss no-fallback, EB-12 atomic-ino/truncated recovery, and argv-pin suppression across 600 seeded ops", () => {
    const rng = createMulberry32((BASE_SEED ^ 0x111f_1042) >>> 0);
    const fakeHome = makeTempDir("slash-hints-fuzz-");
    const sessDir = path.join(fakeHome, ".claude", "sessions");
    mkdirSync(sessDir, { recursive: true });

    const hints = new SessionHints(fakeHome);
    const uniflo = createHermeticUniflo();
    const agentKey = "fuzz-host/hc:t1";
    const pid = 55_123;
    const cwd = "/tmp/hints-fuzz-ws";
    const initialId = "aaaabbbb00000001";
    const argv = ["claude", "--resume", initialId];

    let liveSeq = 1;
    let currentFileId: string | undefined = initialId;
    let resetActive = false;
    let now = 1_760_100_000_000;
    const fixedDate = new Date(1_760_100_000_000);

    const sessions: Array<{
      key: string;
      harness: string;
      cwd: string;
      title: string;
      pid: number;
      started_at: number;
      updated_at: number;
      status: string;
    }> = [
      {
        key: `claude:${initialId}`,
        harness: "claude",
        cwd,
        title: "Initial",
        pid,
        started_at: now - 5_000,
        updated_at: now,
        status: "work",
      },
    ];
    writeClaudePidFile(fakeHome, pid, initialId);

    for (let step = 0; step < 600; step += 1) {
      now += 100;
      const mode = pick(rng, [
        "ROTATE_UNINDEXED",
        "INDEX_LATEST",
        "ATOMIC_SAME_MTIME_SAME_SIZE",
        "MID_WRITE_TRUNCATED_THEN_RECOVER",
        "TRAILING_BRACE_GARBAGE",
        "RESET_SUPPRESS_ARGV_PIN",
      ] as const);

      const agent: Agent = {
        key: agentKey,
        localId: "t1",
        source: "hc",
        deviceId: "fuzz-host",
        name: "Claude",
        harness: "claude-code",
        cwd,
        status: "idle",
        isShell: false,
        programPid: pid,
        updatedAt: now,
      };

      switch (mode) {
        case "ROTATE_UNINDEXED": {
          liveSeq += 1;
          const nextId = `aaaabbbb${String(liveSeq).padStart(8, "0")}`;
          currentFileId = nextId;
          writeClaudePidFile(fakeHome, pid, nextId);
          const hintKey = hints.key("claude", argv, pid, { agentKey });
          assert.equal(hintKey, `claude:${nextId}`, `step=${step}: SessionHints must read rotated id ${nextId}`);

          // Uniflo does NOT know about nextId yet -> enrich MUST return undefined (NO fallback to older PID/cwd session!)
          (uniflo as unknown as { sessions: unknown[] }).sessions = sessions;
          const [enriched] = uniflo.enrich(
            [agent],
            new Map([[agentKey, pid]]),
            new Map([[agentKey, hintKey!]]),
            new Map([[agentKey, now - 10_000]]),
          );
          assert.equal(
            enriched!.sessionKey,
            undefined,
            `step=${step}: Uniflo fell back to old session ${String(enriched!.sessionKey)} on explicit hint miss ${hintKey}`,
          );
          break;
        }

        case "INDEX_LATEST": {
          if (currentFileId && !sessions.some((s) => s.key === `claude:${currentFileId}`)) {
            sessions.push({
              key: `claude:${currentFileId}`,
              harness: "claude",
              cwd,
              title: `Sess ${liveSeq}`,
              pid,
              started_at: now,
              updated_at: now,
              status: "idle",
            });
          }
          uniflo.clearNamedNegativeCache();
          (uniflo as unknown as { sessions: unknown[] }).sessions = sessions;
          const hintKey = hints.key("claude", argv, pid, { agentKey });
          if (hintKey) {
            const [enriched] = uniflo.enrich(
              [agent],
              new Map([[agentKey, pid]]),
              new Map([[agentKey, hintKey]]),
              new Map([[agentKey, now - 10_000]]),
            );
            assert.equal(enriched!.sessionKey, hintKey, `step=${step}: Uniflo failed to bind indexed hint ${hintKey}`);
          }
          break;
        }

        case "ATOMIC_SAME_MTIME_SAME_SIZE": {
          // EB-12: Two equal-length IDs written via atomic rename with identical mtimeMs & size -> MUST detect via `ino`!
          liveSeq += 1;
          const nextId = `aaaabbbb${String(liveSeq).padStart(8, "0")}`;
          currentFileId = nextId;
          const tmp = path.join(sessDir, `.atomic-${step}.tmp`);
          const target = path.join(sessDir, `${pid}.json`);
          writeFileSync(tmp, JSON.stringify({ pid, sessionId: nextId }), "utf8");
          utimesSync(tmp, fixedDate, fixedDate);
          renameSync(tmp, target);
          assert.equal(
            hints.claudeSession(pid),
            nextId,
            `step=${step}: EB-12 same-mtime/same-size atomic rename returned stale cached id`,
          );
          break;
        }

        case "MID_WRITE_TRUNCATED_THEN_RECOVER": {
          // EB-12: Truncated mid-write JSON must NOT cache parse failure; immediate completion must recover!
          const target = path.join(sessDir, `${pid}.json`);
          writeFileSync(target, '{"pid":55123,"sessionId":"trunc', "utf8");
          assert.equal(hints.claudeSession(pid), undefined, `step=${step}: truncated JSON must return undefined`);
          liveSeq += 1;
          const recoveredId = `aaaabbbb${String(liveSeq).padStart(8, "0")}`;
          currentFileId = recoveredId;
          writeClaudePidFile(fakeHome, pid, recoveredId);
          assert.equal(
            hints.claudeSession(pid),
            recoveredId,
            `step=${step}: EB-12 failed to recover immediately after truncated write`,
          );
          break;
        }

        case "TRAILING_BRACE_GARBAGE": {
          liveSeq += 1;
          const nextId = `aaaabbbb${String(liveSeq).padStart(8, "0")}`;
          currentFileId = nextId;
          writeClaudePidFile(fakeHome, pid, nextId, "}}}trailing");
          assert.equal(
            hints.claudeSession(pid),
            nextId,
            `step=${step}: firstJsonObject failed to parse session file with trailing stray braces`,
          );
          break;
        }

        case "RESET_SUPPRESS_ARGV_PIN": {
          resetActive = true;
          hints.markSessionReset(agentKey, pid, argv);
          rmSync(path.join(sessDir, `${pid}.json`), { force: true });
          currentFileId = undefined;
          assert.equal(
            hints.key("claude", argv, pid, { agentKey }),
            undefined,
            `step=${step}: startup --resume ${initialId} leaked after markSessionReset`,
          );
          break;
        }
      }

      if (resetActive && !currentFileId) {
        assert.equal(hints.key("claude", argv, pid, { agentKey }), undefined);
      }
    }
  });
});
