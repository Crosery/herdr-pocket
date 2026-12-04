/**
 * Executable failing-first regression suite for Mobile Slash Command Sync,
 * Extreme Edge-Case Bugs (`CLI-P1-02/07/09/10/11/12/14`, `CLI-P2-01/04`),
 * and ChatUI / Relay correctness.
 *
 * Companion ledger: `tests/bugs/mobile-slash-perf-edge-bugs.md`
 *
 * Run from `apps/mobile`:
 *   cd apps/mobile && node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test ../../tests/bugs/mobile-slash-perf-edge-bugs.test.ts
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

const HOOK_KEY = "__hpMobileSlashPerfEdgeShims__";
const storageMap = new Map<string, string>();
const appStateListeners = new Set<(state: string) => void>();

async function readRepoText(relFromRepoRoot: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { readFileSync } = (await import(fsSpec)) as {
    readFileSync: (p: string, enc: string) => string;
  };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  return readFileSync(fileURLToPath(new URL(`../../${relFromRepoRoot}`, import.meta.url)), "utf8");
}

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  g.__hpMspeStorage = storageMap;
  g.__hpMspeAppStateListeners = appStateListeners;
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
  const protoUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
  const repoRoot = pathMod.resolve(fileURLToPath(new URL("../..", import.meta.url)));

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
          /* try next */
        }
      }
    }
    return null;
  };
  const tsCompiler = resolveTsCompiler();

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `
        export default {
          async getItem(k) { return globalThis.__hpMspeStorage.has(k) ? globalThis.__hpMspeStorage.get(k) : null; },
          async setItem(k, v) { globalThis.__hpMspeStorage.set(k, String(v)); },
          async removeItem(k) { globalThis.__hpMspeStorage.delete(k); },
        };
      `,
    ],
    [
      "react-native",
      `
        export const Platform = { OS: "ios", Version: "18.0", constants: {} };
        export const Linking = { openURL: async () => true, canOpenURL: async () => true };
        export const PermissionsAndroid = {
          PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" },
          RESULTS: { GRANTED: "granted" },
          request: async () => "granted",
        };
        export const AppState = {
          currentState: "active",
          addEventListener(_ev, fn) {
            globalThis.__hpMspeAppStateListeners.add(fn);
            return { remove() { globalThis.__hpMspeAppStateListeners.delete(fn); } };
          },
        };
      `,
    ],
    ["expo-constants", `export default { expoConfig: { version: "0.2.85" }, nativeAppVersion: "0.2.85" };`],
    [
      "expo-secure-store",
      `
        export async function getItemAsync() { return null; }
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
    [
      "react-native-reanimated",
      `
        export const Easing = { bezier: () => (t) => t };
        export function makeMutable(v) { return { value: v }; }
        export function withTiming(v) { return v; }
      `,
    ],
    [
      "@noble/ciphers/chacha.js",
      `
        export function chacha20poly1305() {
          return { encrypt: (b) => b, decrypt: (b) => b };
        }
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
            getItem: async (name) => {
              const raw = await getStorage().getItem(name);
              return raw ? JSON.parse(raw) : null;
            },
            setItem: async (name, value) => {
              await getStorage().setItem(name, JSON.stringify(value));
            },
            removeItem: async (name) => {
              await getStorage().removeItem(name);
            },
          };
        }
        export function persist(initializer, options) {
          return (set, get, api) => {
            const store = initializer(set, get, api);
            api.persist = {
              getOptions: () => options,
              async rehydrate() {
                if (!options?.storage) return;
                const stored = await options.storage.getItem(options.name);
                const persistedState = stored && typeof stored === "object" ? stored.state : undefined;
                const cur = get();
                const merged = options.merge
                  ? options.merge(persistedState, cur)
                  : Object.assign({}, cur, persistedState || {});
                set(merged, true);
                const post = options.onRehydrateStorage?.(get());
                post?.(get(), undefined);
              },
            };
            return store;
          };
        }
      `,
    ],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: protoUrl, shortCircuit: true };
      }
      if (specifier.endsWith("modules/pocket-native")) {
        return { url: "virtual-mspe:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-mspe:${specifier}`, shortCircuit: true };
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
      if (url === "virtual-mspe:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url.startsWith("virtual-mspe:")) {
        return {
          format: "module",
          source: virtualModules.get(url.slice("virtual-mspe:".length))!,
          shortCircuit: true,
        };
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

await ensureShims();

const slashMod = (await import("../../apps/mobile/src/lib/slashCommands.ts")) as typeof import("../../apps/mobile/src/lib/slashCommands.ts") &
  Record<string, unknown>;
const sessionStateMod = (await import("../../apps/mobile/src/lib/chatSessionState.ts")) as typeof import("../../apps/mobile/src/lib/chatSessionState.ts") &
  Record<string, unknown>;
const outboxMod = (await import("../../apps/mobile/src/lib/outbox.ts")) as typeof import("../../apps/mobile/src/lib/outbox.ts") &
  Record<string, unknown>;
const storeMod = (await import("../../apps/mobile/src/lib/store.ts")) as typeof import("../../apps/mobile/src/lib/store.ts") &
  Record<string, unknown>;
const queueMod = (await import("../../apps/mobile/src/lib/chatQueue.ts")) as typeof import("../../apps/mobile/src/lib/chatQueue.ts") &
  Record<string, unknown>;
const relayMod = (await import("../../apps/mobile/src/lib/relay.ts")) as typeof import("../../apps/mobile/src/lib/relay.ts") &
  Record<string, unknown>;
const directMod = (await import("../../apps/mobile/src/lib/direct.ts")) as typeof import("../../apps/mobile/src/lib/direct.ts") &
  Record<string, unknown>;
const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");

async function loadChatFoldMod(): Promise<Record<string, unknown>> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const modUrl = new URL("../../apps/mobile/src/lib/chatFold.ts", import.meta.url);
  assert.ok(existsSync(fileURLToPath(modUrl)), "apps/mobile/src/lib/chatFold.ts must exist");
  return (await import(modUrl.href)) as Record<string, unknown>;
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-1/hc:t1",
    deviceId: "host-1",
    source: "hc",
    localId: "t1",
    harness: "claude",
    status: "idle",
    statusSince: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    isShell: false,
    sessionKey: "claude:s1",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. MOB-SL-01: Mobile Slash Command SSOT Parity
// ---------------------------------------------------------------------------

test("MOB-SL-01: mobile slashCommands.ts backs catalogs from protocol SSOT without 16-harness Claude fallback drift", () => {
  const geminiNames = slashMod.builtinSlashCommands("gemini").map((c) => c.name);
  assert.ok(geminiNames.includes("/model"), "Gemini catalog must include /model");

  const ompNames = slashMod.builtinSlashCommands("omp").map((c) => c.name);
  for (const required of ["/switch", "/effort", "/fresh", "/memory"]) {
    assert.ok(ompNames.includes(required), `OMP catalog must include ${required}`);
  }

  const piNames = slashMod.builtinSlashCommands("pi").map((c) => c.name);
  for (const required of ["/thinking", "/new"]) {
    assert.ok(piNames.includes(required), `Pi catalog must include ${required}`);
  }

  const claudeNames = slashMod.builtinSlashCommands("claude").map((c) => c.name);
  assert.ok(claudeNames.includes("/reset"), "Claude catalog must include /reset");

  // 16 previously Claude-fallback harnesses must resolve to their distinct protocol catalogs, not Claude!
  const cursorNames = slashMod.builtinSlashCommands("cursor").map((c) => c.name);
  assert.ok(cursorNames.includes("/rules"), "Cursor catalog must include /rules instead of Claude fallback");
  assert.equal(cursorNames.includes("/bashes"), false, "Cursor must not inherit Claude-only /bashes");

  const clineNames = slashMod.builtinSlashCommands("cline").map((c) => c.name);
  assert.ok(clineNames.includes("/newtask"), "Cline catalog must include /newtask");
  assert.ok(clineNames.includes("/smol"), "Cline catalog must include /smol");

  const copilotNames = slashMod.builtinSlashCommands("copilot").map((c) => c.name);
  assert.ok(copilotNames.includes("/delegate"), "Copilot catalog must include /delegate");

  const kimiNames = slashMod.builtinSlashCommands("kimi").map((c) => c.name);
  assert.ok(kimiNames.includes("/yolo"), "Kimi catalog must include /yolo");

  const kiroNames = slashMod.builtinSlashCommands("kiro").map((c) => c.name);
  assert.ok(kiroNames.includes("/prompts"), "Kiro catalog must include /prompts");

  const qwenNames = slashMod.builtinSlashCommands("qwen").map((c) => c.name);
  assert.ok(qwenNames.includes("/compress"), "Qwen/Qoder catalog must include /compress");
  assert.equal(qwenNames.includes("/bashes"), false, "Qwen must not fall back to Claude-only commands");

  // Path-like tokens must never trigger slash autocomplete
  assert.equal(slashMod.extractSlashQuery("/src/app.ts"), null);
  assert.equal(slashMod.extractSlashQuery("/foo/bar"), null);
  assert.equal(slashMod.extractSlashQuery("\\Users\\me\\file.ts"), null);

  // Protocol SSOT helpers are re-exported
  assert.equal(typeof slashMod.classifySlashAction, "function");
  assert.equal(typeof slashMod.isPathLikeSlashToken, "function");
  assert.equal(typeof slashMod.matchesOptimisticCommand, "function");
  assert.equal(typeof slashMod.matchesOptimisticCommandInNotes, "function");
  assert.equal(typeof slashMod.getBuiltinSlashCommands, "function");
});

// ---------------------------------------------------------------------------
// 2. MOB-SL-02 & CLI-P1-09: Mobile Slash Popup Dismissal & Full Scroll
// ---------------------------------------------------------------------------

test("CLI-P1-09: mobile slash popup supports dismissal, close button, trailing-space insertion, and no 12-item truncation", async () => {
  const detailSrc = await readRepoText("apps/mobile/src/components/detail.tsx");
  assert.ok(detailSrc.includes("slashDismissedFor"), "detail.tsx must track slashDismissedFor dismissal state");
  assert.equal(
    /slashMatches\.slice\(\s*0\s*,\s*12\s*\)/.test(detailSrc),
    false,
    "detail.tsx must remove hard .slice(0, 12) truncation on slashMatches",
  );
  assert.ok(
    /关闭斜杠命令/.test(detailSrc),
    "detail.tsx slash popup must provide an explicit close button",
  );
  assert.equal(
    /setText\(needsArgs \? `\$\{cmd\.name\} ` : cmd\.name\)/.test(detailSrc),
    false,
    "detail.tsx must insert `${cmd.name} ` (with trailing space) instead of bare cmd.name that traps the popup open",
  );
});

// ---------------------------------------------------------------------------
// 3. MOB-SL-03: /clear, /new, /reset, /fresh Clean Reset & Steer/Attachment Safety
// ---------------------------------------------------------------------------

test("MOB-SL-03: sessionClearedAt transitions cleanly without crash banner and stays strictly idempotent", () => {
  const init = sessionStateMod.createInitialMobileSessionState({
    agentKey: "host-1/hc:t1",
    agentSessionKey: "claude:s1",
    program: "pid:500",
    exitedToShell: false,
  });

  const clearedInput = {
    agentKey: "host-1/hc:t1",
    agentSessionKey: undefined,
    program: "pid:500",
    exitedToShell: false,
    sessionClearedAt: 1_700_000_050_000,
  };
  const tr = sessionStateMod.resolveMobileSessionTransition(init.sessionState, init.sessionEnded, clearedInput) as {
    nextState: Record<string, unknown>;
    nextEnded: boolean;
    nextCleared?: boolean;
    clearedTransition?: boolean;
    session: string | undefined;
    stateChanged: boolean;
    endedChanged: boolean;
  };
  assert.equal(tr.session, undefined, "sessionClearedAt must clear pinned sessionKey");
  assert.equal(tr.nextEnded, false, "clean /clear must NEVER set sessionEnded (crash banner)");
  assert.equal(tr.nextCleared, true, "clean /clear must mark nextCleared = true");
  assert.equal(tr.clearedTransition, true, "clean /clear transition must signal clearedTransition");
  assert.equal(tr.stateChanged, true);

  // Strict fixed-point idempotency on repeated renders with the same sessionClearedAt
  const idem = (sessionStateMod.resolveMobileSessionTransition as Function)(
    tr.nextState,
    tr.nextEnded,
    clearedInput,
    tr.nextCleared,
  ) as {
    stateChanged: boolean;
    endedChanged: boolean;
    clearedChanged?: boolean;
    clearedTransition?: boolean;
  };
  assert.equal(idem.stateChanged, false);
  assert.equal(idem.endedChanged, false);
  assert.equal(idem.clearedChanged, false);
  assert.equal(idem.clearedTransition, false);
});

test("MOB-SL-03: steerMobileComposerNow downgrades slash commands to queue while agent is working (never steers active turn)", async () => {
  const agent = makeAgent({ key: "host-1/hc:steer-slash", status: "working" });
  queueMod.useMobileQueue.setState({ byAgent: {}, pendingSwitchByAgent: {}, steering: {} });
  storeMod.usePending.setState({ byAgent: {} });

  const res = await queueMod.steerMobileComposerNow(agent, "/compact focus on auth", []);
  assert.equal(res.ok, true, "downgraded slash steer should succeed by queueing");
  const queued = queueMod.useMobileQueue.getState().byAgent[agent.key] ?? [];
  assert.equal(queued.length, 1, "slash command must be downgraded into queue instead of steering active turn");
  assert.equal(queued[0]!.text, "/compact focus on auth");
  assert.equal(
    (storeMod.usePending.getState().byAgent[agent.key] ?? []).length,
    0,
    "downgraded slash steer must not push an active optimistic send",
  );
});

test("MOB-SL-03: detail.tsx and chat.tsx wire classifySlashAction, session_reset clean clear, session_cleared/session_replace, and attachment preservation", async () => {
  const detailSrc = await readRepoText("apps/mobile/src/components/detail.tsx");
  const chatSrc = await readRepoText("apps/mobile/src/components/chat.tsx");

  assert.ok(detailSrc.includes("classifySlashAction("), "detail.tsx must classify slash commands via classifySlashAction");
  assert.ok(detailSrc.includes("session_reset"), "detail.tsx must handle session_reset without optimistic user bubble");
  assert.ok(detailSrc.includes("已开启新对话"), "detail.tsx/chat.tsx must show clean 已开启新对话 notice on clear");
  assert.ok(chatSrc.includes("session_cleared"), "chat.tsx must handle session_cleared stream event");
  assert.ok(chatSrc.includes("session_replace"), "chat.tsx must handle session_replace stream event");
  assert.ok(chatSrc.includes("sessionClearedAt"), "chat.tsx must react to agent.sessionClearedAt changes");
  assert.ok(chatSrc.includes("CompactNoticeDivider"), "chat.tsx must render compact_notice with a dedicated divider, not ModelSwitchBanner");
});

// ---------------------------------------------------------------------------
// 4. MOB-SL-04: Zero Stuck Bubbles, TTL.uncertain Cap, Notes/Compact Match, ReplyDots, Interleave/Dedup, pushModelSwitch
// ---------------------------------------------------------------------------

test("MOB-SL-04: outbox followSends caps slash TTL.uncertain, matches compact_notice & tools.notes, suppresses ReplyDots, and re-matches non-user echoes", () => {
  const t0 = 1_700_000_000_000;

  // 1. Slash command in state "uncertain" must expire (NEVER Infinity!)
  const uncertainSlash: storeMod.PendingSend = {
    id: "p-uncertain-slash",
    text: "/status",
    ts: t0,
    state: "uncertain",
  };
  const after20s = outboxMod.followSends([uncertainSlash], [], { status: "idle" }, t0 + 20_000);
  assert.ok(
    after20s.drop.includes("p-uncertain-slash"),
    "uncertain slash send must expire within finite TTL instead of hanging forever (TTL.uncertain = Infinity)",
  );
  assert.equal(after20s.shown.length, 0);

  // 2. Non-turn slash command (/status, /compact, /clear) must suppress ReplyDots (awaiting === false) even before echo!
  const sentCompact: storeMod.PendingSend = {
    id: "p-compact",
    text: "/compact",
    ts: t0,
    sentAt: t0,
    state: "sent",
  };
  const beforeEcho = outboxMod.followSends([sentCompact], [], { status: "idle" }, t0 + 1_000);
  assert.equal(beforeEcho.awaiting, false, "non-turn slash command must not show ReplyDots");

  // 3. Reconcile /compact against compact_notice row
  const compactRow = { type: "compact_notice", id: "ev-cmp-1", summary: "上下文已压缩", ts: t0 + 500 };
  const matchedCompact = outboxMod.followSends([sentCompact], [compactRow], { status: "idle" }, t0 + 1_000);
  assert.equal(matchedCompact.shown.length, 0, "/compact optimistic bubble must reconcile against compact_notice");
  assert.equal(matchedCompact.patches[0]?.patch.echo, "ev-cmp-1");

  // 4. Reconcile slash command against folded notes inside `tools` row via matchesOptimisticCommandInNotes
  const sentStatus: storeMod.PendingSend = {
    id: "p-status",
    text: "/status",
    ts: t0,
    sentAt: t0,
    state: "sent",
  };
  const toolsWithNote = {
    type: "tools",
    id: "g-t1",
    ts: t0 + 200,
    notes: [{ summary: "命令 /status", text: "<command-name>/status</command-name>" }],
  };
  const matchedInNotes = outboxMod.followSends([sentStatus], [toolsWithNote], { status: "idle" }, t0 + 1_000);
  assert.equal(matchedInNotes.shown.length, 0, "slash command must match folded note inside tools group");
  assert.equal(matchedInNotes.patches[0]?.patch.echo, "g-t1");

  // 5. CLI-P2-04: Already-echoed non-user slash command stays claimed in echoes on subsequent renders
  const alreadyEchoed: storeMod.PendingSend = {
    ...sentCompact,
    echo: "ev-cmp-1",
  };
  const reMatched = outboxMod.followSends([alreadyEchoed], [compactRow], { status: "idle" }, t0 + 2_000);
  assert.equal(reMatched.echoes.get("ev-cmp-1")?.id, "p-compact", "already-echoed slash send must stay matched on subsequent renders");

  // 6. CLI-P2-04: Failed later send must not clear awaiting for an earlier sent prompt
  const goodSend: storeMod.PendingSend = {
    id: "p-good",
    text: "hello world",
    ts: t0,
    sentAt: t0,
    state: "sent",
  };
  const failedLater: storeMod.PendingSend = {
    id: "p-fail",
    text: "oops",
    ts: t0 + 500,
    state: "failed",
    error: "offline",
  };
  const awaitingRes = outboxMod.followSends([goodSend, failedLater], [], { status: "idle" }, t0 + 2_000);
  assert.equal(awaitingRes.awaiting, true, "a failed later send must not suppress awaiting for an earlier sent prompt");
});

test("MOB-SL-04: pushModelSwitch never overwrites distinct models within 60s, and interleaveMobileRows orders chronologically & dedups Claude /cost double cards", async () => {
  const cf = await loadChatFoldMod();
  const foldEvents = cf.foldEvents as (events: ConvEvent[], mode?: "standard" | "compact" | "expanded") => Array<Record<string, unknown>>;
  const interleaveMobileRows = cf.interleaveMobileRows as (args: Record<string, unknown>) => Array<Record<string, unknown>>;

  const t0 = 1_700_000_000_000;
  const switchEvents: ConvEvent[] = [
    { id: "s1", session: "c:1", ts: t0, pos: "1", kind: "system", subtype: "model_switch", text: "Set model to claude-sonnet-4" },
    { id: "s2", session: "c:1", ts: t0 + 5_000, pos: "2", kind: "system", subtype: "model_switch", text: "Set model to claude-opus-4" },
  ];
  const foldedSwitches = foldEvents(switchEvents, "standard");
  assert.equal(foldedSwitches.length, 2, "distinct models switched 5s apart must render as 2 separate model_switch pills");
  assert.ok(String(foldedSwitches[0]!.label).includes("claude-sonnet-4"));
  assert.ok(String(foldedSwitches[1]!.label).includes("claude-opus-4"));

  // Chronological interleaving + Claude /cost double-card deduplication
  const folded = [
    { type: "user", id: "u1", text: "first", ts: t0 },
    { type: "assistant", id: "a1", text: "reply 1", ts: t0 + 1_000 },
    { type: "command_result", id: "ev-cost", command: "/cost", text: "Total cost: $0.12", isError: false, ts: t0 + 2_000 },
    { type: "user", id: "u2", text: "second", ts: t0 + 10_000 },
    { type: "assistant", id: "a2", text: "reply 2", ts: t0 + 11_000 },
  ];
  const capturedCommands = [
    { id: "cap-status", agentKey: "host-1/hc:t1", command: "/status", output: "ok", isError: false, panelState: "closed", ts: t0 + 1_500 },
    { id: "cap-cost", agentKey: "host-1/hc:t1", command: "/cost", output: "Total cost: $0.12", isError: false, panelState: "closed", ts: t0 + 1_900 },
  ];
  const invertedRows = interleaveMobileRows({
    folded,
    sends: { shown: [], echoes: new Map(), drop: [], patches: [], awaiting: false },
    agentKey: "host-1/hc:t1",
    capturedCommands,
    terminalQueuedItems: [],
  });
  const chrono = [...invertedRows].reverse();
  const ids = chrono.map((r) => r.id);
  assert.equal(ids.includes("cap-cost"), false, "duplicate captured /cost card must be deduplicated against transcript command_result");
  assert.ok(ids.includes("cap-status"), "non-duplicate captured /status card must be retained");
  assert.ok(
    ids.indexOf("cap-status") > ids.indexOf("a1") && ids.indexOf("cap-status") < ids.indexOf("u2"),
    `captured /status (ts=${t0 + 1_500}) must interleave chronologically between a1 and u2, got order=${JSON.stringify(ids)}`,
  );
});

// ---------------------------------------------------------------------------
// 5. CLI-P1-02 (mobile): No False-Match of Historical Turns Within 60s / ts === 0
// ---------------------------------------------------------------------------

test("CLI-P1-02 (mobile): outbox followSends & ShellChatView do not false-match earlier identical prompts or ts===0 turns", async () => {
  const t0 = 1_700_000_000_000;
  const rows = [
    { type: "user", id: "u0", text: "继续", ts: t0 },
    { type: "assistant", id: "a0", text: "好的，已继续处理", ts: t0 + 2_000 },
  ];

  // Repeated "继续" 25s later (earlier send1 already pruned) must NOT false-match u0!
  const send2: storeMod.PendingSend = {
    id: "p2",
    text: "继续",
    ts: t0 + 25_000,
    sentAt: t0 + 25_000,
    state: "sent",
  };
  const res25s = outboxMod.followSends([send2], rows, { status: "idle" }, t0 + 26_000);
  assert.equal(res25s.shown.length, 1, "new repeated prompt 25s later must stay shown and not false-match u0");
  assert.equal(res25s.patches.length, 0);
  assert.equal(res25s.awaiting, true, "awaiting must stay true until a fresh reply arrives");

  // ts === 0 historical turn must NOT false-match a brand-new send
  const zeroTsRows = [
    { type: "user", id: "u-zero", text: "ok", ts: 0 },
    { type: "assistant", id: "a-zero", text: "done", ts: 0 },
  ];
  const sendZero: storeMod.PendingSend = {
    id: "p-zero",
    text: "ok",
    ts: t0 + 5_000,
    sentAt: t0 + 5_000,
    state: "sent",
  };
  const resZero = outboxMod.followSends([sendZero], zeroTsRows, { status: "idle" }, t0 + 6_000);
  assert.equal(resZero.shown.length, 1, "new send must not false-match historical ts===0 completed turn");

  // baselineIds prevents false-matching an identical image-only send even 2s later!
  const imgRows = [{ type: "user", id: "u-img-0", text: "[Image #1]", ts: t0 + 2_000 }];
  const imgSend: storeMod.PendingSend & { baselineIds?: string[] } = {
    id: "p-img-2",
    text: "",
    pictures: ["data:image/png;base64,AAAA"],
    ts: t0 + 4_000,
    sentAt: t0 + 4_000,
    state: "sent",
    baselineIds: ["u-img-0"],
  };
  const resImg = outboxMod.followSends([imgSend], imgRows, { status: "idle" }, t0 + 5_000);
  assert.equal(resImg.shown.length, 1, "second image-only send must not false-match pre-existing baseline row");

  // ShellChatView reconciliation must respect baseline turn count so re-running `ls` doesn't match old `ls`
  const cf = await loadChatFoldMod();
  const reconcileShellPendingSends = cf.reconcileShellPendingSends as (
    sends: storeMod.PendingSend[],
    turns: Array<{ id: string; command: string; outputLines: string[]; hasNextPrompt: boolean }>,
    baselineTurnCounts: Map<string, number>,
  ) => { matchedIds: string[]; dropIds: string[]; unmatched: storeMod.PendingSend[] };

  const shellTurns = [
    { id: "sh-0", command: "ls", outputLines: ["README.md"], hasNextPrompt: true },
  ];
  const baselines = new Map<string, number>([["p-ls-2", 1]]);
  const shellSend: storeMod.PendingSend = { id: "p-ls-2", text: "ls", ts: t0 + 5_000, state: "sending" };
  const shellBefore = reconcileShellPendingSends([shellSend], shellTurns, baselines);
  assert.deepEqual(shellBefore.matchedIds, [], "re-running ls must not match completed turn before baseline");
  assert.equal(shellBefore.unmatched.length, 1);

  const shellAfter = reconcileShellPendingSends(
    [shellSend],
    [...shellTurns, { id: "sh-1", command: "ls", outputLines: ["README.md"], hasNextPrompt: true }],
    baselines,
  );
  assert.deepEqual(shellAfter.dropIds, ["p-ls-2"], "new ls turn after baseline must reconcile and drop");
});

// ---------------------------------------------------------------------------
// 6. CLI-P1-07 (mobile): Deduplicate `older` on overlapping pagination
// ---------------------------------------------------------------------------

test("CLI-P1-07 (mobile): prependOlderEvents deduplicates overlapping pages to prevent duplicate FlashList keys", async () => {
  const cf = await loadChatFoldMod();
  const prependOlderEvents = cf.prependOlderEvents as (prev: ConvEvent[], incoming: ConvEvent[]) => ConvEvent[];
  const ev = (id: string, pos: string): ConvEvent => ({
    id,
    session: "claude:s1",
    ts: Number(pos) * 1000,
    pos,
    kind: "assistant_message",
    text: `m-${id}`,
  });

  const existing = [ev("e3", "3"), ev("e4", "4")];
  const overlapping = [ev("e1", "1"), ev("e2", "2"), ev("e3", "3"), ev("e2", "2")];
  const merged = prependOlderEvents(existing, overlapping);
  assert.deepEqual(
    merged.map((e) => e.id),
    ["e1", "e2", "e3", "e4"],
    "overlapping older pages must never leave duplicate event ids",
  );
});

// ---------------------------------------------------------------------------
// 7. CLI-P1-10 (mobile): Cancelled/Forgotten Sends Never Fire & Edit Queue Race
// ---------------------------------------------------------------------------

test("CLI-P1-10 (mobile): forget() aborts queued/uploading sends before terminal.send and detail.tsx pops before enqueueing draft", async () => {
  const agent = makeAgent({ key: "host-1/hc:cancel-1" });
  storeMod.usePending.setState({ byAgent: {} });

  // Verify edit-queued-prompt in detail.tsx pops q.id BEFORE enqueueing current draft
  const detailSrc = await readRepoText("apps/mobile/src/components/detail.tsx");
  const editIdx = detailSrc.indexOf("popMobileQueuedPromptForEdit(agent.key, q.id)");
  assert.ok(editIdx >= 0, "expected popMobileQueuedPromptForEdit in detail.tsx");
  const beforeEdit = detailSrc.slice(Math.max(0, editIdx - 260), editIdx);
  assert.equal(
    beforeEdit.includes("enqueueMobilePrompt("),
    false,
    "detail.tsx must call popMobileQueuedPromptForEdit BEFORE enqueueMobilePrompt so missing q.id never duplicates draft",
  );

  // Runtime test: queue two sends on a fake socket where send #1 blocks; forget send #2 while #1 is in flight -> #2 MUST NOT call terminal.send!
  type FakeWs = {
    readyState: number;
    sent: string[];
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
    send: (d: string) => void;
    close: () => void;
  };
  const sockets: FakeWs[] = [];
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    constructor(_url: string) {
      sockets.push(this);
    }
    send(d: string) {
      this.sent.push(d);
    }
    close() {
      this.readyState = 3;
    }
  }
  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  g.WebSocket = FakeWS;
  try {
    relayMod.startLink("https://pocket.example.com", "placeholder-token");
    const ws = sockets[0]!;
    ws.readyState = FakeWS.OPEN;
    ws.onopen?.();

    const p1 = outboxMod.sendOut(agent, "first message");
    const p2 = outboxMod.sendOut(agent, "cancelled second message");
    const list = storeMod.usePending.getState().byAgent[agent.key] ?? [];
    assert.equal(list.length, 2);
    const id2 = list[1]!.id;

    // Cancel #2 while #1 is still awaiting RPC response
    outboxMod.forget(agent.key, [id2]);

    // Flush microtask queue so #1's deliver() dispatches its terminal.send RPC
    await new Promise((r) => setTimeout(r, 0));

    // Now answer #1's terminal.send RPC
    const rpc1 = ws.sent.map((s) => JSON.parse(s) as { type: string; id?: string; method?: string }).find((f) => f.type === "rpc" && f.method === "terminal.send");
    assert.ok(rpc1?.id, "expected first terminal.send RPC");
    ws.onmessage?.({ data: JSON.stringify({ type: "rpc_result", id: rpc1.id, result: { ok: true, position: 0 } }) });

    await p1;
    const r2 = await p2;
    assert.equal(r2.ok, false, "forgotten send must resolve as cancelled (ok: false)");

    const allTerminalSends = ws.sent
      .map((s) => JSON.parse(s) as { type: string; method?: string; params?: { text?: string } })
      .filter((f) => f.type === "rpc" && f.method === "terminal.send");
    assert.equal(allTerminalSends.length, 1, "cancelled send #2 MUST NEVER fire terminal.send to the live agent");
    assert.equal(allTerminalSends[0]!.params?.text, "first message");
  } finally {
    relayMod.stopLink();
    g.WebSocket = origWs;
  }
});

// ---------------------------------------------------------------------------
// 8. CLI-P1-11: Rehydration Immutability, Pre-Hydration Merge & Corrupt Storage Safety
// ---------------------------------------------------------------------------

test("CLI-P1-11: usePending and useMobileQueue merge pre-hydration actions immutably and survive null/corrupt storage", async () => {
  const storeSrc = await readRepoText("apps/mobile/src/lib/store.ts");
  assert.equal(
    /storage:\s*createJSONStorage\(\(\)\s*=>\s*AsyncStorage\)/.test(storeSrc),
    false,
    "useSettings must use safeAsyncStorage, not raw AsyncStorage",
  );
  assert.equal(
    /state\.byAgent\s*=\s*rehydratePendingByAgent/.test(storeSrc),
    false,
    "usePending must not mutate state.byAgent in place inside onRehydrateStorage",
  );

  // 1. usePending custom merge preserves pre-hydration sends AND converts persisted "sending" -> "uncertain" immutably
  storageMap.set(
    "hp.mobile.pending.v1",
    JSON.stringify({
      state: {
        byAgent: {
          "host-1/hc:a1": [
            { id: "old-1", text: "persisted sending", ts: 1000, state: "sending" },
            null,
          ],
        },
      },
      version: 0,
    }),
  );
  storeMod.usePending.setState({ byAgent: {} });
  const preId = storeMod.usePending.getState().add("host-1/hc:a1", "brand new pre-hydration send");

  let observedStates: Array<string | undefined> = [];
  const unsub = storeMod.usePending.subscribe((s) => {
    observedStates.push(s.byAgent["host-1/hc:a1"]?.find((x) => x.id === "old-1")?.state);
  });
  await (storeMod.usePending as unknown as { persist: { rehydrate: () => Promise<void> } }).persist.rehydrate();
  unsub();

  const mergedPending = storeMod.usePending.getState().byAgent["host-1/hc:a1"] ?? [];
  assert.ok(mergedPending.some((x) => x.id === preId), "pre-hydration send must survive AsyncStorage rehydration");
  assert.equal(
    mergedPending.find((x) => x.id === "old-1")?.state,
    "uncertain",
    "persisted sending entry must rehydrate as uncertain",
  );
  assert.ok(
    observedStates.includes("uncertain"),
    "subscribers must receive the sanitized uncertain state on rehydration commit (not in-place post-commit mutation)",
  );

  // 2. useMobileQueue survives corrupt null byAgent & null elements, and preserves pre-hydration queued prompt
  storageMap.set("hp.mobile.queue.v1", JSON.stringify({ state: { byAgent: null, pendingSwitchByAgent: null }, version: 0 }));
  queueMod.useMobileQueue.setState({ byAgent: {}, pendingSwitchByAgent: {}, steering: {} });
  const qItem = queueMod.enqueueMobilePrompt({ key: "host-1/hc:q1", deviceId: "host-1" }, "pre-hydration queued");
  await (queueMod.useMobileQueue as unknown as { persist: { rehydrate: () => Promise<void> } }).persist.rehydrate();
  assert.equal(
    queueMod.useMobileQueue.getState().byAgent["host-1/hc:q1"]?.[0]?.id,
    qItem.id,
    "useMobileQueue must survive null persisted byAgent and keep pre-hydration item",
  );

  storageMap.set(
    "hp.mobile.queue.v1",
    JSON.stringify({
      state: {
        byAgent: {
          "host-1/hc:q1": [
            null,
            { id: "mq-1000-42", agentKey: "host-1/hc:q1", deviceId: "host-1", text: "from disk", pictures: null, createdAt: 1000 },
          ],
        },
      },
      version: 0,
    }),
  );
  await (queueMod.useMobileQueue as unknown as { persist: { rehydrate: () => Promise<void> } }).persist.rehydrate();
  const qList = queueMod.useMobileQueue.getState().byAgent["host-1/hc:q1"] ?? [];
  assert.ok(qList.some((x) => x.id === qItem.id), "pre-hydration queue entry preserved across valid merge");
  assert.ok(qList.some((x) => x.id === "mq-1000-42"), "valid persisted queue entry merged cleanly");
  assert.ok(
    Array.isArray(qList.find((x) => x.id === "mq-1000-42")?.pictures),
    "corrupt pictures: null must be normalized to []",
  );
});

// ---------------------------------------------------------------------------
// 9. CLI-P1-12 (mobile relay.ts): Revoked Stop, Detached close(), device_removed Direct Cleanup, Guarded WS
// ---------------------------------------------------------------------------

test("CLI-P1-12 (mobile relay.ts): revoked() never reconnects on AppState resume, close() detaches ws handlers, and bad WS URL does not crash", () => {
  type FakeWs = {
    url: string;
    readyState: number;
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
    send: (d: string) => void;
    close: () => void;
  };
  const instances: FakeWs[] = [];
  let throwOnConstruct = false;
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    url: string;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    constructor(url: string) {
      if (throwOnConstruct) throw new Error("SyntaxError: invalid ws url");
      this.url = url;
      instances.push(this);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  g.WebSocket = FakeWS;
  try {
    // 1. Revoked close (4001) must NOT reconnect on AppState active resume
    relayMod.startLink("https://pocket.example.com", "revoked-placeholder-token");
    assert.equal(instances.length, 1);
    const ws1 = instances[0]!;
    ws1.readyState = FakeWS.CLOSED;
    ws1.onclose?.({ code: 4001, reason: "revoked" });
    assert.equal(storeMod.useLive.getState().link, "unauthorized");

    for (const fn of appStateListeners) fn("active");
    assert.equal(instances.length, 1, "AppState active resume after 4001 revocation must NEVER open a new WebSocket");
    assert.equal(storeMod.useLive.getState().link, "unauthorized");

    // 2. stopLink() / close() detaches ws.onmessage so late buffered frames never flip useLive back to online
    relayMod.startLink("https://pocket.example.com", "live-placeholder-token");
    const ws2 = instances[instances.length - 1]!;
    const savedOnMessage = ws2.onmessage;
    relayMod.stopLink();
    assert.equal(ws2.onmessage, null, "close() must null out ws.onmessage");
    assert.equal(ws2.onopen, null, "close() must null out ws.onopen");
    // Even if a native runtime still invoked a previously captured callback reference:
    savedOnMessage?.({
      data: JSON.stringify({
        type: "welcome",
        device: { id: "p1", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
        serverVersion: "0.2.85",
      }),
    });
    assert.equal(storeMod.useLive.getState().link, "idle", "stale post-close ws frame must never flip useLive to online");

    // 3. Guarded new WebSocket(...) inside open() must not throw synchronously
    throwOnConstruct = true;
    assert.doesNotThrow(() => {
      relayMod.startLink("https://bad url with spaces", "placeholder-token");
    }, "open() must guard new WebSocket(...) with try/catch");
    assert.equal(storeMod.useLive.getState().link, "offline");
  } finally {
    relayMod.stopLink();
    g.WebSocket = origWs;
  }
});

// ---------------------------------------------------------------------------
// 10. CLI-P1-14: Orphaned tool_call Finalization & Bounded latestEventsByAgent LRU
// ---------------------------------------------------------------------------

test("CLI-P1-14: foldEvents finalizes orphaned tool_call spinners on turn end / next user turn, and latestEventsByAgent is LRU-bounded", async () => {
  const cf = await loadChatFoldMod();
  const foldEvents = cf.foldEvents as (events: ConvEvent[], mode?: "standard" | "compact" | "expanded") => Array<Record<string, unknown>>;

  const events: ConvEvent[] = [
    { id: "tc-1", session: "c:1", ts: 1000, pos: "1", kind: "tool_call", call_id: "call-orphan", name: "bash", input: { cmd: "sleep 99" } },
    { id: "te-1", session: "c:1", ts: 2000, pos: "2", kind: "turn_end" },
    { id: "u-2", session: "c:1", ts: 3000, pos: "3", kind: "user_message", text: "next turn" },
    { id: "tc-2", session: "c:1", ts: 4000, pos: "4", kind: "tool_call", call_id: "call-live", name: "read_file", input: { path: "a.ts" } },
  ];
  const rows = foldEvents(events, "standard");
  const orphanRow = rows.find((r) => r.type === "tool" && r.id === "tc-1") as { orphaned?: boolean; result?: unknown } | undefined;
  const liveRow = rows.find((r) => r.type === "tool" && r.id === "tc-2") as { orphaned?: boolean; result?: unknown } | undefined;
  assert.ok(orphanRow, "expected tc-1 tool row");
  assert.equal(orphanRow.orphaned, true, "unmatched tool_call before turn_end/next user turn must be marked orphaned so spinner stops");
  assert.ok(liveRow, "expected tc-2 tool row");
  assert.equal(Boolean(liveRow.orphaned), false, "still-active trailing tool_call remains running (not orphaned)");

  // Bounded latestEventsByAgent LRU
  const maxAgents = (queueMod.MAX_MOBILE_SESSION_EVENTS_AGENTS as number | undefined) ?? 24;
  (queueMod.clearAllMobileSessionEvents as (() => void) | undefined)?.();
  const sampleEv: ConvEvent = { id: "e1", session: "s", ts: 1000, pos: "1", kind: "assistant_message", text: "hi" };
  for (let i = 0; i < maxAgents + 20; i += 1) {
    queueMod.recordMobileSessionEvents(`host-1/hc:lru-${i}`, [sampleEv]);
  }
  assert.equal(
    queueMod.getMobileSessionEvents("host-1/hc:lru-0"),
    undefined,
    "oldest agent must be evicted when latestEventsByAgent exceeds LRU cap",
  );
  assert.ok(
    queueMod.getMobileSessionEvents(`host-1/hc:lru-${maxAgents + 19}`),
    "most recent agent must remain cached in latestEventsByAgent",
  );
  (queueMod.clearAllMobileSessionEvents as (() => void) | undefined)?.();
});

// ---------------------------------------------------------------------------
// 11. CLI-P2-01 (mobile direct.ts): Guarded new WebSocket + IPv6 Bracketing + String Guard
// ---------------------------------------------------------------------------

test("CLI-P2-01 (mobile direct.ts): DirectLink.open survives throwing IPv6 addr and succeeds on next valid IP, avoids double brackets", async () => {
  const createdUrls: string[] = [];
  const sockets: Array<{
    url: string;
    binaryType?: string;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onerror: (() => void) | null;
    onclose: (() => void) | null;
    readyState: number;
    send: (d: unknown) => void;
    close: () => void;
  }> = [];

  class FakeDirectWS {
    static OPEN = 1;
    static CLOSED = 3;
    url: string;
    binaryType = "arraybuffer";
    readyState = 1;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string) {
      createdUrls.push(url);
      if (url.includes("%en0")) throw new Error("SyntaxError: invalid IPv6 zone identifier");
      sockets.push(this);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  g.WebSocket = FakeDirectWS;
  try {
    const keyBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) keyBytes[i] = i + 1;
    const keyB64 = Buffer.from(keyBytes).toString("base64");
    const hostCipher = new protocol.DirectCipher(
      { seal: (_k, _n, p) => p, open: (_k, _n, s) => s },
      keyBytes,
      protocol.DIRECT_FROM_HOST,
    );

    const openPromise = directMod.DirectLink.open(
      "host-1",
      {
        addrs: ["fe80::1%en0", "[::1]", "203.0.113.10"],
        port: 7331,
        ticket: "tkt",
        key: keyB64,
        expiresAt: Date.now() + 30_000,
      },
      { onStream: () => {}, onClose: () => {} },
    );

    assert.equal(createdUrls.length, 3, "throwing first IPv6 addr must not abort trying remaining addresses");
    assert.ok(createdUrls[1]!.startsWith("ws://[::1]:7331"), `already-bracketed IPv6 must not double-bracket, got ${createdUrls[1]}`);
    assert.ok(createdUrls[2]!.startsWith("ws://203.0.113.10:7331"));

    // Answer on the valid IPv4 socket
    const ipv4Sock = sockets[sockets.length - 1]!;
    const welcomeBytes = hostCipher.seal(JSON.stringify({ type: "welcome", device: "host-1" }));
    ipv4Sock.onmessage?.({ data: welcomeBytes.buffer.slice(welcomeBytes.byteOffset, welcomeBytes.byteOffset + welcomeBytes.byteLength) });

    const link = await openPromise;
    assert.equal(link.addr, "203.0.113.10");

    // String frame on DirectLink.onmessage must close cleanly without crashing Uint8Array(string)
    let closedCount = 0;
    const directSrc = await readRepoText("apps/mobile/src/lib/direct.ts");
    assert.ok(/typeof ev\.data === "string"/.test(directSrc), "DirectLink constructor onmessage must guard string frames");
    ipv4Sock.onmessage?.({ data: "unexpected-text-frame" });
    assert.equal(link.open, false, "unexpected string frame on DirectLink must close the link cleanly");
    assert.equal(closedCount, 0);
  } finally {
    g.WebSocket = origWs;
  }
});

// ---------------------------------------------------------------------------
// 12. CLI-P2-04: anchorId Preservation, jumpToStart Unmount Guard, attach() Updater, Terminal Draft Preservation
// ---------------------------------------------------------------------------

test("CLI-P2-04: resolveUnreadAnchor preserves unread count across tool->tools folding and detail/chat source fixes hold", async () => {
  const cf = await loadChatFoldMod();
  const resolveUnreadAnchor = cf.resolveUnreadAnchor as (
    rows: Array<Record<string, unknown>>,
    anchorId: string | null,
  ) => { unread: number; resolvedAnchorId: string | null };

  // Inverted list: index 0 is newest ("a-new"), index 1 is newly folded tools group ("g-t1") containing "t1"
  const rows = [
    { type: "assistant", id: "a-new", text: "new reply", ts: 3000 },
    {
      type: "tools",
      id: "g-t1",
      items: [
        { type: "tool", id: "t1", call: { id: "t1", session: "s", ts: 1000, kind: "tool_call", call_id: "c1", name: "bash", input: {} } },
        { type: "tool", id: "t2", call: { id: "t2", session: "s", ts: 2000, kind: "tool_call", call_id: "c2", name: "bash", input: {} } },
      ],
    },
  ];
  const anchored = resolveUnreadAnchor(rows, "t1");
  assert.equal(anchored.unread, 1, "anchorId 't1' folded into group 'g-t1' must preserve unread=1 instead of dropping to 0");
  assert.equal(anchored.resolvedAnchorId, "g-t1");

  const detailSrc = await readRepoText("apps/mobile/src/components/detail.tsx");
  const attachStart = detailSrc.indexOf("async function attach()");
  assert.ok(attachStart >= 0);
  const attachBlock = detailSrc.slice(attachStart, attachStart + 700);
  assert.ok(
    /setPictures\(\s*\(\s*cur\s*\)\s*=>/.test(attachBlock),
    "attach() must use functional setPictures((cur) => ...) updater to avoid stale closure overwrites",
  );

  const sendStart = detailSrc.indexOf("function send()");
  assert.ok(sendStart >= 0);
  const sendBlock = detailSrc.slice(sendStart, sendStart + 8500);
  assert.ok(
    /mode === "terminal"[\s\S]{0,200}setMobileDraftText\(agent\.key,\s*""\)/.test(sendBlock) ||
      /mode === "chat"[\s\S]{0,260}clearMobileDraft\(agent\.key\)[\s\S]{0,260}setMobileDraftText\(agent\.key,\s*""\)/.test(sendBlock),
    "terminal-mode send must preserve chat photo drafts by clearing only text instead of clearMobileDraft",
  );

  const chatSrc = await readRepoText("apps/mobile/src/components/chat.tsx");
  const jumpStart = chatSrc.indexOf("async function jumpToStart()");
  assert.ok(jumpStart >= 0);
  const jumpBlock = chatSrc.slice(jumpStart, jumpStart + 1300);
  assert.ok(
    /mountedRef\.current/.test(jumpBlock),
    "jumpToStart must check mountedRef.current to stop RPCs and timers after unmount",
  );
});
