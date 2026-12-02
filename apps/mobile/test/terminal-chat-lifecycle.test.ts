/**
 * Failing-first L2 hermetic lifecycle tests for `apps/mobile` (React Native).
 *
 * Covers:
 * - B-MTCL-08: ChatUI clears pinned session/events/liveScreen/latestEventsByAgent on crash/drop/`not_found`
 *              and `agent/[key].tsx` keys MainDetail/ChatView/TerminalView by `agent.key`
 * - B-MTCL-11: `detail.tsx` input queue preserves typed bytes on transient error (no blind `o.queue = ""` wipe)
 *              and guards CJK IME composition / passes `inputId`
 * - B-MTCL-12: cursor visibility retained (`vt.ts` / `termscreen.ts` / `detail.tsx`), `ScrollView` has `onScrollEndDrag`,
 *              and horizontal `ScrollView` tracks cursor in `"read"` mode
 * - B-MTCL-14 (RN): `apps/mobile/src/lib/relay.ts` `ws.onclose` & `reconnectNow` notify `streams.onState` immediately
 * - B-MTCL-16 (RN): `TerminalView` subscribe effect includes `hostOnline` to avoid 30s stall on host return
 *
 * Runs cleanly via:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test apps/mobile/test/terminal-chat-lifecycle.test.ts
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { chunks, typingDiff } from "../src/lib/typing.ts";
import { planStreamRetry } from "../src/lib/streamRetry.ts";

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

const HOOK_KEY = "__hpMobileMtclShimsInstalled";
const storageMap = new Map<string, string>();
const appStateListeners = new Set<(state: string) => void>();

async function readRepoText(relPathFromMobileTest: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { readFileSync } = (await import(fsSpec)) as {
    readFileSync: (p: string, enc: string) => string;
  };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  return readFileSync(fileURLToPath(new URL(relPathFromMobileTest, import.meta.url)), "utf8");
}

async function ensureMobileRuntimeShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  g.__hpMtclStorage = storageMap;
  g.__hpMtclAppStateListeners = appStateListeners;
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

  const resolveTsCompiler = (): {
    transpileModule: (
      input: string,
      opts: { fileName: string; compilerOptions: Record<string, unknown> },
    ) => { outputText: string };
    ModuleKind: { ESNext: number };
    ScriptTarget: { ES2022: number };
  } | null => {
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
      // ignore worktree probe failure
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
          // try next manifest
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
          async getItem(k) { return globalThis.__hpMtclStorage.has(k) ? globalThis.__hpMtclStorage.get(k) : null; },
          async setItem(k, v) { globalThis.__hpMtclStorage.set(k, String(v)); },
          async removeItem(k) { globalThis.__hpMtclStorage.delete(k); },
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
            globalThis.__hpMtclAppStateListeners.add(fn);
            return { remove() { globalThis.__hpMtclAppStateListeners.delete(fn); } };
          },
        };
      `,
    ],
    [
      "expo-constants",
      `export default { expoConfig: { version: "0.2.80" }, nativeAppVersion: "0.2.80" };`,
    ],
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
      "react",
      `
        export function useCallback(fn) { return fn; }
        export function useEffect() {}
        export function useRef(v) { return { current: v }; }
        export function useState(v) { return [typeof v === "function" ? v() : v, () => {}]; }
        export default { useCallback, useEffect, useRef, useState };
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
        export function persist(initializer) {
          return (set, get, api) => initializer(set, get, api);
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
        return { url: "virtual-mtcl:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-mtcl:${specifier}`, shortCircuit: true };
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
      if (url === "virtual-mtcl:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url.startsWith("virtual-mtcl:")) {
        return {
          format: "module",
          source: virtualModules.get(url.slice("virtual-mtcl:".length))!,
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

await ensureMobileRuntimeShims();

const { getMobileSessionEvents, recordMobileSessionEvents } = (await import(
  "../src/lib/chatQueue.ts"
)) as typeof import("../src/lib/chatQueue.ts");
const { TermScreen } = (await import("../src/lib/termscreen.ts")) as typeof import("../src/lib/termscreen.ts");
const { startLink, stopLink, subscribe } = (await import("../src/lib/relay.ts")) as typeof import("../src/lib/relay.ts");
const { Screen: HostVtScreen } = (await import("../../../apps/hostd/src/vt.ts")) as {
  Screen: new (cols: number, rows: number, maxScrollback?: number) => {
    write: (data: string) => void;
    ansiLines: (history?: number) => string[];
    cursor?: { x: number; y: number; visible: boolean };
    cursorX?: number;
    cursorY?: number;
    cursorVisible?: boolean;
  };
};

// ---------------------------------------------------------------------------
// B-MTCL-08: RN ChatUI clears stale session/events/liveScreen & keys views by agent.key
// ---------------------------------------------------------------------------

test("B-MTCL-08a: RN SessionChatView/ShellChatView clear pinned session, liveEvents, older, liveScreen & latestEventsByAgent on drop/not_found", async () => {
  // Preserve protected streamRetry.test.ts behavior: not_found remains a non-tight-retrying terminal code.
  assert.deepEqual(planStreamRetry("not_found", { hostOnline: true, failures: 0 }), {
    retry: false,
    reason: "terminal",
  });

  // Verify runtime latestEventsByAgent clearing contract works cleanly when empty array is recorded.
  const ev: ConvEvent = { id: "e1", session: "claude:old", ts: 1000, pos: "10", kind: "assistant_message", text: "old" };
  recordMobileSessionEvents("host1/hc:t1", [ev]);
  assert.equal(getMobileSessionEvents("host1/hc:t1")?.length, 1);
  recordMobileSessionEvents("host1/hc:t1", []);
  assert.equal(getMobileSessionEvents("host1/hc:t1"), undefined);

  const chatSrc = await readRepoText("../src/components/chat.tsx");

  // 1. On stream `not_found` (crashed/exited session), SessionChatView MUST clear pinned `sessionState.session`,
  //    `liveEvents`, and `older` rather than leaving `noSession = state.code === "not_found" && !sub && !session`
  //    stuck at `false` with frozen stale events!
  const onStateStart = chatSrc.indexOf("const noSession = state.code === \"not_found\"");
  assert.ok(onStateStart >= 0, "expected not_found handling block in chat.tsx");
  const onStateBlock = chatSrc.slice(Math.max(0, onStateStart - 200), onStateStart + 900);
  const clearsOnNotFound =
    /state\.code\s*===\s*["']not_found["'][\s\S]{0,600}(?:setLiveEvents\(\[\]\)|setSessionState\([\s\S]{0,160}session:\s*undefined)/.test(
      onStateBlock,
    );
  assert.equal(
    clearsOnNotFound,
    true,
    "SessionChatView stream onState(not_found) leaves pinned sessionState.session and stale liveEvents/older intact",
  );

  // 2. When `agent.sessionKey` drops to undefined after crash/exit (or exitedToShell), ChatUI must not stay
  //    pinned forever without clearing stale session buffers and showing a crash/ended recovery hint.
  const hasCrashOrEndedRecovery =
    /exitedToShell|sessionEnded|已退出|已结束|已崩溃|恢复会话/.test(chatSrc);
  assert.equal(
    hasCrashOrEndedRecovery,
    true,
    "chat.tsx lacks crash/ended recovery state when session drops or hits not_found",
  );

  // 3. ShellChatView must reset `liveScreen` when `agent.key` changes or stream errors/closes.
  const shellIdx = chatSrc.indexOf("function ShellChatView");
  const sessionIdx = chatSrc.indexOf("function SessionChatView");
  assert.ok(shellIdx >= 0 && sessionIdx > shellIdx, "expected ShellChatView before SessionChatView");
  const shellBody = chatSrc.slice(shellIdx, sessionIdx);
  const resetsLiveScreen = /setLiveScreen\(""\)/.test(shellBody);
  assert.equal(
    resetsLiveScreen,
    true,
    "ShellChatView never resets liveScreen on agent change or stream error, retaining stale terminal output",
  );
});

test("B-MTCL-08b: RN agent/[key].tsx keys MainDetail, ChatView, and TerminalView by agent.key", async () => {
  const routeSrc = await readRepoText("../src/app/agent/[key].tsx");

  assert.equal(
    /<MainDetail\b[^>]*\bkey=\{agent\.key\}/.test(routeSrc),
    true,
    "agent/[key].tsx must pass key={agent.key} to <MainDetail> so agent switches never reuse stale state",
  );
  assert.equal(
    /<ChatView\b[^>]*\bkey=\{agent\.key\}/.test(routeSrc),
    true,
    "agent/[key].tsx must pass key={agent.key} to <ChatView> inside hidden tab wrapper",
  );
  assert.equal(
    /<TerminalView\b[^>]*\bkey=\{agent\.key\}/.test(routeSrc),
    true,
    "agent/[key].tsx must pass key={agent.key} to <TerminalView> inside hidden tab wrapper",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-11: RN detail.tsx input queue preservation & IME composition safety
// ---------------------------------------------------------------------------

test("B-MTCL-11: RN useDirectTyping preserves queued input on transient error, guards IME composition, and sends inputId", async () => {
  // Baseline pure typing helpers still behave deterministically.
  assert.equal(typingDiff("ab", "abc"), "c");
  assert.deepEqual(chunks("hello", 2), ["he", "ll", "o"]);

  const detailSrc = await readRepoText("../src/components/detail.tsx");
  const start = detailSrc.indexOf("function useDirectTyping");
  assert.ok(start >= 0, "expected useDirectTyping in detail.tsx");
  const body = detailSrc.slice(start, start + 3400);

  // 1. Must NOT blindly wipe `o.queue = ""` inside `catch (e)` on every transient error.
  const catchStart = body.indexOf("catch (e)");
  assert.ok(catchStart >= 0, "expected catch (e) in useDirectTyping.flush");
  const catchBlock = body.slice(catchStart, catchStart + 450);
  const blindlyWipesQueue = /catch\s*\(e\)\s*\{\s*o\.queue\s*=\s*""\s*;/.test(catchBlock);
  assert.equal(
    blindlyWipesQueue,
    false,
    "useDirectTyping.flush catch(e) unconditionally wipes o.queue = \"\" on transient error, causing permanent keystroke loss",
  );

  // 2. Must send `inputId` on `terminal.input` RPC for idempotency / retry safety.
  assert.equal(
    /terminal\.input[\s\S]{0,200}\binputId\b/.test(body),
    true,
    "RN terminal.input RPC must include inputId for safe retry/dedup",
  );

  // 3. Must guard IME composition on the hidden RNTextInput (not emit corrupted intermediate typingDiff bursts).
  const hasImeGuard =
    /composing|onCompositionStart|onCompositionEnd|composition|ime/i.test(body);
  assert.equal(
    hasImeGuard,
    true,
    "useDirectTyping lacks IME composition handling on hidden RNTextInput",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-12: Cursor visibility, ScrollView onScrollEndDrag, horizontal cursor tracking
// ---------------------------------------------------------------------------

test("B-MTCL-12: cursor visibility is retained in VtScreen/TermScreen/detail.tsx, vertical ScrollView has onScrollEndDrag, and read-mode tracks cursor horizontally", async () => {
  // 1. Host VT screen must track cursor coordinates and DECTCEM (?25l / ?25h) visibility.
  const vt = new HostVtScreen(40, 6, 20);
  vt.write("$ echo hi\x1b[?25l");
  const hiddenVis = vt.cursor?.visible ?? vt.cursorVisible;
  assert.equal(
    hiddenVis,
    false,
    "VtScreen must track DECTCEM ?25l cursor visibility instead of discarding cursor state",
  );
  vt.write("\x1b[?25h");
  const shownVis = vt.cursor?.visible ?? vt.cursorVisible;
  const cx = vt.cursor?.x ?? vt.cursorX;
  assert.equal(shownVis, true, "VtScreen must expose visible cursor after ?25h");
  assert.equal(cx, 9, "VtScreen must expose current cursor column x=9 after '$ echo hi'");

  // 2. Mobile TermScreen must preserve cursor metadata / visible cursor row on ScreenView.
  const ts = new TermScreen();
  ts.screen({ ansi: "$ " });
  const view = ts.view() as unknown as Record<string, unknown>;
  assert.equal(
    "cursor" in view || "cursor" in (ts as unknown as Record<string, unknown>),
    true,
    "TermScreen/ScreenView must carry cursor position metadata for RN terminal rendering",
  );

  // 3. detail.tsx TerminalView must include onScrollEndDrag and horizontal cursor tracking in read mode.
  const detailSrc = await readRepoText("../src/components/detail.tsx");
  const termStart = detailSrc.indexOf("export function TerminalView");
  const waitingStart = detailSrc.indexOf("// Waiting card", termStart);
  assert.ok(termStart >= 0 && waitingStart > termStart, "expected TerminalView section in detail.tsx");
  const termBody = detailSrc.slice(termStart, waitingStart);

  assert.equal(
    /\bonScrollEndDrag\s*=/.test(termBody),
    true,
    "TerminalView vertical ScrollView is missing onScrollEndDrag, permanently trapping follow=false after slow drags",
  );
  assert.equal(
    /<ScrollView\b[^>]*\bhorizontal\b[^>]*\bref=/.test(termBody),
    true,
    "TerminalView horizontal ScrollView needs a ref to track cursor position in 'read' mode (cols > 100)",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-14 (RN): SocketLink ws.onclose / reconnectNow notifies streams.onState
// ---------------------------------------------------------------------------

test("B-MTCL-14 (RN): SocketLink notifies active stream onState handlers on ws.onclose and reconnectNow", () => {
  type FakeWsInstance = {
    url: string;
    readyState: number;
    sent: string[];
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
    send: (data: string) => void;
    close: () => void;
  };

  const instances: FakeWsInstance[] = [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    url: string;
    readyState = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      instances.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }

  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  g.WebSocket = FakeWebSocket;
  try {
    startLink("https://pocket.example.com", "test-placeholder-token");
    assert.equal(instances.length, 1, "expected SocketLink to create one WebSocket");
    const ws1 = instances[0]!;
    ws1.readyState = FakeWebSocket.OPEN;
    ws1.onopen?.();
    ws1.onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        device: { id: "phone-1", name: "Phone", kind: "mobile", platform: "ios", online: true },
        serverVersion: "0.2.80",
      }),
    });

    const states: Array<{ status?: string; code?: string; message?: string }> = [];
    const unsub = subscribe(
      "host-1",
      "terminal",
      { agent: "host-1/hc:t1", history: 120, rows: true },
      () => {},
      (st) => states.push(st as { status?: string; code?: string; message?: string }),
    );

    const subFrame = ws1.sent
      .map((raw) => JSON.parse(raw) as { type: string; id?: string })
      .find((f) => f.type === "stream_subscribe");
    assert.ok(subFrame?.id, "expected stream_subscribe frame on socket");

    ws1.onmessage?.({
      data: JSON.stringify({ type: "stream_open", id: subFrame.id, result: { kind: "terminal" } }),
    });
    assert.equal(states.length, 1);
    assert.equal(states[0]?.status, "open");

    // Trigger unexpected WebSocket close (mobile network drop).
    ws1.readyState = FakeWebSocket.CLOSED;
    ws1.onclose?.({ code: 1006, reason: "network dropped" });

    assert.ok(
      states.length >= 2 && states[states.length - 1]?.status !== "open",
      `ws.onclose must notify streams.onState so TerminalView leaves "live" and activates polling; got states=${JSON.stringify(states)}`,
    );

    // Also verify reconnectNow via AppState transition notifies active streams on socket teardown.
    for (const fn of appStateListeners) fn("active");
    const ws2 = instances[instances.length - 1]!;
    assert.ok(ws2 && ws2 !== ws1, "expected reconnectNow to open a replacement WebSocket");
    ws2.readyState = FakeWebSocket.OPEN;
    ws2.onopen?.();
    const resubFrame = ws2.sent
      .map((raw) => JSON.parse(raw) as { type: string; id?: string })
      .find((f) => f.type === "stream_subscribe");
    assert.ok(resubFrame?.id, "expected re-subscription on reopened socket");
    ws2.onmessage?.({
      data: JSON.stringify({ type: "stream_open", id: resubFrame.id, result: { kind: "terminal" } }),
    });
    const beforeReconnectCount = states.length;
    ws2.readyState = FakeWebSocket.CLOSED;
    for (const fn of appStateListeners) fn("active");
    assert.ok(
      states.length > beforeReconnectCount && states[states.length - 1]?.status !== "open",
      `reconnectNow() must notify streams.onState when tearing down old socket; got states=${JSON.stringify(states)}`,
    );

    unsub();
  } finally {
    stopLink();
    g.WebSocket = origWs;
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-16 (RN): TerminalView subscribe effect includes hostOnline
// ---------------------------------------------------------------------------

test("B-MTCL-16 (RN): TerminalView tracks hostOnline in its subscribe effect to re-attach immediately when host returns", async () => {
  const detailSrc = await readRepoText("../src/components/detail.tsx");
  const termStart = detailSrc.indexOf("export function TerminalView");
  const waitingStart = detailSrc.indexOf("// Waiting card", termStart);
  assert.ok(termStart >= 0 && waitingStart > termStart, "expected TerminalView section in detail.tsx");
  const termBody = detailSrc.slice(termStart, waitingStart);

  assert.equal(
    /\bhostOnline\b/.test(termBody),
    true,
    "TerminalView must subscribe to hostOnline (devices[agent.deviceId]?.online !== false) like SessionChatView",
  );
  const subEffectDeps = /subscribe\([\s\S]*?\},\s*\[([^\]]+)\]\);/.exec(termBody);
  assert.ok(subEffectDeps?.[1], "expected TerminalView subscribe useEffect dependency array");
  assert.equal(
    /\bhostOnline\b/.test(subEffectDeps[1]),
    true,
    `TerminalView subscribe useEffect deps [${subEffectDeps[1].trim()}] must include hostOnline`,
  );
});
