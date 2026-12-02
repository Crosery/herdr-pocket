/**
 * Failing-first L3 cross-package wire-contract tests locking:
 * 1. `agentProgram` & crashed-to-shell invariants (`protocol` <-> `hostd` <-> `desktop` `chatFold`)
 * 2. `terminal_data` `seq` monotonicity, Relay backpressure drop & gap-recovery contract (`hostd` <-> `relay` <-> `desktop`)
 * 3. `stream_open(error)` closure & reconnect semantics (`hostd` <-> `relay` <-> `desktop` & `mobile`)
 * 4. `terminal.input` truthful delivery RPC contract (`hostd` `HcScreens` <-> `Host.handleRpc`)
 *
 * Run standalone from repository root:
 *   node --test tests/contracts/terminal-chat-lifecycle-contract.test.ts
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
const HOST_PKG_URL = pathToFileURL(
  path.resolve(existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules")) ? REPO_ROOT : MAIN_REPO_ROOT, "apps/hostd/package.json"),
).href;
const RELAY_PKG_URL = pathToFileURL(
  path.resolve(existsSync(path.resolve(REPO_ROOT, "apps/relay/node_modules")) ? REPO_ROOT : MAIN_REPO_ROOT, "apps/relay/package.json"),
).href;
const DESKTOP_PKG_URL = pathToFileURL(
  path.resolve(existsSync(path.resolve(REPO_ROOT, "apps/desktop/node_modules")) ? REPO_ROOT : MAIN_REPO_ROOT, "apps/desktop/package.json"),
).href;
const ROOT_PKG_URL = pathToFileURL(
  path.resolve(existsSync(path.resolve(REPO_ROOT, "node_modules")) ? REPO_ROOT : MAIN_REPO_ROOT, "package.json"),
).href;

function loadTsCompiler(): {
  transpileModule: (
    src: string,
    opts: { fileName: string; compilerOptions: Record<string, unknown> },
  ) => { outputText: string };
  ModuleKind: { ESNext: number };
  ScriptTarget: { ES2022: number };
} | null {
  for (const root of [REPO_ROOT, MAIN_REPO_ROOT]) {
    for (const rel of ["apps/desktop/package.json", "apps/mobile/package.json", "package.json"]) {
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
(globalThis as Record<string, unknown>).__hpContractStorage = mobileStorage;

const VIRTUAL_SHIMS = new Map<string, string>([
  [
    "@react-native-async-storage/async-storage",
    `export default {
      async getItem(k) { return globalThis.__hpContractStorage.has(k) ? globalThis.__hpContractStorage.get(k) : null; },
      async setItem(k, v) { globalThis.__hpContractStorage.set(k, String(v)); },
      async removeItem(k) { globalThis.__hpContractStorage.delete(k); },
    };`,
  ],
  [
    "react-native",
    `export const Platform = { OS: "ios", Version: "18.0", constants: {} };
     export const Linking = { openURL: async () => true, canOpenURL: async () => true };
     export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
     export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };`,
  ],
  ["expo-constants", `export default { expoConfig: { version: "0.2.80" }, nativeAppVersion: "0.2.80" };`],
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
      if (specifier.startsWith("@tauri-apps/")) return { url: "mtcl-contract:tauri", shortCircuit: true };
      if (specifier.endsWith("modules/pocket-native")) return { url: "mtcl-contract:pocket-native", shortCircuit: true };
      if (VIRTUAL_SHIMS.has(specifier)) return { url: `mtcl-contract:${specifier}`, shortCircuit: true };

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
          for (const parentURL of [HOST_PKG_URL, RELAY_PKG_URL, DESKTOP_PKG_URL, ROOT_PKG_URL]) {
            try {
              return nextResolve(specifier, { ...context, parentURL });
            } catch {
              // try next manifest
            }
          }
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === "mtcl-contract:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url === "mtcl-contract:tauri") {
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
      if (url.startsWith("mtcl-contract:")) {
        return { format: "module", source: VIRTUAL_SHIMS.get(url.slice("mtcl-contract:".length))!, shortCircuit: true };
      }
      if (
        tsCompiler &&
        url.startsWith("file://") &&
        !url.includes("/node_modules/") &&
        url.includes("/apps/mobile/src/")
      ) {
        const clean = url.split("?")[0]!.split("#")[0]!;
        if (clean.endsWith(".ts") || clean.endsWith(".tsx")) {
          const fsPath = path.resolve(fileURLToPath(clean));
          if (fsPath !== THIS_FILE) {
            const out = tsCompiler.transpileModule(readFileSync(fsPath, "utf8"), {
              fileName: fsPath,
              compilerOptions: {
                module: tsCompiler.ModuleKind.ESNext,
                target: tsCompiler.ScriptTarget.ES2022,
              },
            });
            return { format: "module", source: out.outputText, shortCircuit: true };
          }
        }
      }
      return nextLoad(url, context);
    },
  });
}

const { agentProgram, isOtherProgram } = await import("@herdr-pocket/protocol");
const { HcAdapter } = await import("../../apps/hostd/src/hc.ts");
const { HcScreens } = await import("../../apps/hostd/src/hcscreen.ts");
const { UnifloAdapter } = await import("../../apps/hostd/src/uniflo.ts");
const { Host } = await import("../../apps/hostd/src/host.ts");
const { DEFAULT_CONN_BUFFER_BYTES, sendVerdict } = await import("../../apps/relay/src/server.ts");
const { resolveSessionTrackTransition } = await import("../../apps/desktop/src/lib/chatFold.ts");
const {
  startRelayLink: startDesktopRelay,
  stopRelayLink: stopDesktopRelay,
  subscribeStream: subscribeDesktopStream,
} = await import("../../apps/desktop/src/lib/relay.ts");
const {
  startLink: startMobileLink,
  stopLink: stopMobileLink,
  subscribe: subscribeMobileStream,
} = await import("../../apps/mobile/src/lib/relay.ts");

const SH = { skip: process.platform === "win32" && "POSIX executable fake hc scripts" };
const tempDirs: string[] = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function readRepo(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

// ---------------------------------------------------------------------------
// Contract 1: agentProgram / crashed-to-shell cross-package invariant
// ---------------------------------------------------------------------------

test("contract: agentProgram & crashed-to-shell snapshot clear client ChatUI without breaking older-host or Herdr-tab invariants", () => {
  const now = 1_760_000_000_000;
  // Older hosts omit programPid on non-shell agents -> remains null (unknown, not a program change).
  assert.equal(agentProgram({ isShell: false }), null);

  const names = {
    spaces: new Map([["sp1", "SpaceA"]]),
    tabs: new Map([["tb1", "Spec"]]),
    terminals: new Map([
      [
        "t9",
        { spaceId: "sp1", spaceName: "SpaceA", tabId: "tb1", tabName: "Spec", app: "claude-code", status: null, name: "worker-1" },
      ],
    ]),
  };

  // Live agent phase
  const liveAgent = HcAdapter.toAgent(
    {
      address: "t9",
      cwd: "/tmp/contract-proj",
      state: "live",
      status: { app: "claude-code", state: "working" },
      created_ms: now - 60_000,
      foreground: { argv: ["claude"], cwd: "/tmp/contract-proj", pid: 5100 },
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    },
    "host1",
    names,
  );
  const liveProg = agentProgram(liveAgent);
  assert.equal(liveProg, "pid:5100");

  const uniflo = new UnifloAdapter("http://127.0.0.1:1");
  uniflo.sessions = [
    {
      key: "claude:contract-s1",
      harness: "claude",
      cwd: "/tmp/contract-proj",
      title: "worker-1",
      pid: 5100,
      started_at: now - 55_000,
      updated_at: now - 1_000,
      status: "work",
    },
  ];
  const [enrichedLive] = uniflo.enrich([liveAgent], new Map([[liveAgent.key, 5100]]), new Map(), new Map([[liveAgent.key, now - 60_000]]));
  assert.equal(enrichedLive!.sessionKey, "claude:contract-s1");

  // External kill -9 -> terminal falls back to bare zsh with t.status = null while docs.json still remembers meta.app = "claude-code".
  const crashedAgent = HcAdapter.toAgent(
    {
      address: "t9",
      cwd: "/tmp/contract-proj",
      state: "live",
      status: null,
      created_ms: now - 60_000,
      argv: ["/bin/zsh", "-l"],
      foreground: { argv: ["zsh"], cwd: "/tmp/contract-proj", pid: 800 },
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    },
    "host1",
    names,
  );

  // Preserves protected match.test.ts:243-244 placement fields while publishing shell program state.
  assert.equal(crashedAgent.harness, "claude-code");
  const crashedProg = agentProgram(crashedAgent);
  assert.equal(crashedProg, "shell", "crashed-to-shell agent must resolve to agentProgram === 'shell'");
  assert.equal(isOtherProgram(liveProg, crashedProg), true);

  const [enrichedCrashed] = uniflo.enrich([crashedAgent], new Map(), new Map(), new Map([[crashedAgent.key, now - 60_000]]));
  assert.equal(enrichedCrashed!.sessionKey, undefined, "crashed-to-shell agent must not re-attach old dead sessionKey");

  // Desktop chatFold transition using the host snapshot MUST switch & clear stale ChatUI owner.
  const prevOwner = { agentKey: enrichedLive!.key, sessionKey: enrichedLive!.sessionKey!, program: liveProg };
  const transition = resolveSessionTrackTransition(prevOwner, prevOwner, enrichedCrashed!.key, enrichedCrashed!.sessionKey, crashedProg);
  assert.equal(transition.switched, true);
  assert.equal(transition.nextOwner.sessionKey, null);
});

// ---------------------------------------------------------------------------
// Contract 2: terminal_data seq monotonicity, Relay backpressure drop & gap resync
// ---------------------------------------------------------------------------

test("contract: hostd terminal_data emits monotonic seq, Relay drop creates a wire seq gap, and client detects gaps + avoids history: 0 resync", async () => {
  // 1. Host emits strictly monotonic seq = 1, 2, 3 on raw terminal stream.
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "placeholder", deviceId: "d", name: "host" },
    log: () => {},
  });
  type Frame = { type: string; id?: string; event?: { kind?: string; seq?: number } };
  const x = h as unknown as {
    agents: Array<Record<string, unknown>>;
    send: (f: Frame) => void;
    handleStreamSubscribe: (f: unknown) => Promise<void>;
    stopStream: (id: string) => void;
  };
  x.agents = [{ key: "d/hc:t1", localId: "t1", source: "hc", deviceId: "d", status: "idle" }];
  const sent: Frame[] = [];
  x.send = (f) => sent.push(f);
  let emitRaw!: (chunk: Buffer, cols: number, rows: number) => void;
  h.hc.watchRaw = async (_id, _opts, onData) => {
    emitRaw = onData;
    return () => {};
  };
  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "raw-seq",
    from: "desk-1",
    stream: "terminal",
    params: { agent: "d/hc:t1", raw: true, cols: 80, rows: 24 },
  });
  emitRaw(Buffer.from("chunk-1"), 80, 24);
  emitRaw(Buffer.from("chunk-2"), 80, 24);
  emitRaw(Buffer.from("chunk-3"), 80, 24);
  x.stopStream("raw-seq");

  const seqs = sent
    .filter((f) => f.type === "stream_event" && f.event?.kind === "terminal_data")
    .map((f) => f.event!.seq);
  assert.deepEqual(seqs, [1, 2, 3], "hostd raw terminal_data must emit strictly monotonic seq");

  // 2. Relay sendVerdict drops stream_event above DEFAULT_CONN_BUFFER_BYTES (producing a real seq gap 1 -> 3 on slow links).
  assert.equal(sendVerdict(DEFAULT_CONN_BUFFER_BYTES, 1024, "stream_event", DEFAULT_CONN_BUFFER_BYTES), "drop");
  assert.equal(sendVerdict(DEFAULT_CONN_BUFFER_BYTES, 1024, "stream_open", DEFAULT_CONN_BUFFER_BYTES), "send");

  // 3. Desktop TerminalSurface MUST detect ev.seq gaps on terminal_data to trigger full resync instead of ANSI corruption.
  const termSrc = readRepo("apps/desktop/src/components/TerminalSurface.tsx");
  const dataIdx = termSrc.indexOf('if (ev.kind === "terminal_data" && typeof ev.data === "string")');
  assert.ok(dataIdx >= 0);
  assert.equal(
    /\bev\.seq\b/.test(termSrc.slice(dataIdx, dataIdx + 1200)),
    true,
    "TerminalSurface must detect terminal_data ev.seq gaps caused by Relay backpressure drops",
  );
});

// ---------------------------------------------------------------------------
// Contract 3: stream_open(error) closure & host-flap recovery across hostd, relay, desktop & mobile
// ---------------------------------------------------------------------------

test("contract: stream_open(error) closure semantics propagate end-to-end across hostd, relay, desktop, and mobile", async () => {
  // 1. Hostd closes orphaned streams on session rotation (claude:s1 -> claude:s2) & agent vanish.
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "placeholder", deviceId: "d", name: "host" },
    log: () => {},
  });
  type Frame = { type: string; id?: string; error?: { code?: string }; event?: { kind?: string } };
  const x = h as unknown as {
    agents: Array<Record<string, unknown>>;
    sources: string[];
    collect: () => Array<Record<string, unknown>>;
    send: (f: Frame) => void;
    publishNow: () => void;
    handleStreamSubscribe: (f: unknown) => Promise<void>;
    streamMeta: Map<string, unknown>;
    streamStops: Map<string, () => void>;
    uniflo: {
      events: (k: string, l: number) => Promise<{ events: unknown[]; more: boolean }>;
      onEvents: (k: string, fn: (e: unknown) => void) => () => void;
      live: boolean;
    };
  };
  let curAgents: Array<Record<string, unknown>> = [
    { key: "d/hc:t1", localId: "t1", source: "hc", deviceId: "d", harness: "claude-code", status: "working", isShell: false, programPid: 7001, sessionKey: "claude:s1", updatedAt: 1 },
  ];
  x.sources = [];
  x.agents = curAgents;
  x.collect = () => curAgents;
  const hostFrames: Frame[] = [];
  x.send = (f) => hostFrames.push(f);
  let sessionStopped = false;
  x.uniflo.live = true;
  x.uniflo.events = async () => ({ events: [], more: false });
  x.uniflo.onEvents = () => () => { sessionStopped = true; };

  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "sess-rot",
    from: "phone-1",
    stream: "session",
    params: { agent: "d/hc:t1" },
  });

  // Session rotates to a brand-new sessionKey after crash/restart.
  curAgents = [
    { key: "d/hc:t1", localId: "t1", source: "hc", deviceId: "d", harness: "claude-code", status: "working", isShell: false, programPid: 7002, sessionKey: "claude:s2", updatedAt: 2 },
  ];
  x.publishNow();

  const stoppedOnRotate = sessionStopped;
  const notifiedOnRotate = hostFrames.some(
    (f) => f.id === "sess-rot" && ((f.type === "stream_open" && Boolean(f.error)) || (f.type === "stream_event" && f.event?.kind === "stale")),
  );
  for (const stop of x.streamStops.values()) stop();

  assert.equal(stoppedOnRotate, true, "hostd must close old session stream when agent rotates sessionKey/programPid");
  assert.equal(notifiedOnRotate, true, "hostd must notify viewer when closing rotated session stream");

  // 2. Relay endStreams() contract check: host disconnect emits stream_open(error: offline).
  const relaySrc = readRepo("apps/relay/src/server.ts");
  assert.match(relaySrc, /type:\s*"stream_open",\s*id:\s*s\.callerId,\s*error:\s*\{\s*code:\s*"offline"/);

  // 3. Desktop & Mobile client recovery on stream_open(offline) / ws.onclose / device.online.
  type FakeWs = {
    url: string;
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
      sockets.push(this);
    }
    send(d: string) { this.sent.push(d); }
    close() { this.readyState = 3; }
  }

  const g = globalThis as Record<string, unknown>;
  const origWs = g.WebSocket;
  const origFetch = g.fetch;
  g.WebSocket = FakeWebSocket;
  g.fetch = async () => new Response(JSON.stringify({ items: [], state: {} }), { status: 200 });
  try {
    const dIdx = sockets.length;
    startDesktopRelay("https://pocket.example.com", "placeholder-contract-d");
    const dws = sockets[dIdx]!;
    dws.readyState = FakeWebSocket.OPEN;
    dws.onopen?.();
    dws.onmessage?.({ data: JSON.stringify({ type: "welcome", device: { id: "d1", name: "D", kind: "desktop", platform: "web", online: true }, serverVersion: "0.2.80" }) });
    const unsubD = subscribeDesktopStream("host-1", "terminal", { agent: "host-1/hc:t1", raw: true, history: 600 }, () => {}, () => {});
    const parseDesk = () => dws.sent.map((r) => JSON.parse(r) as { type: string; id?: string; params?: { history?: number } });
    const subId = parseDesk().find((f) => f.type === "stream_subscribe")!.id!;
    dws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: subId, result: { kind: "terminal", raw: true } }) });
    dws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: subId, error: { code: "offline", message: "off" } }) });
    const before = parseDesk().filter((f) => f.type === "stream_subscribe").length;
    dws.onmessage?.({ data: JSON.stringify({ type: "device", device: { id: "host-1", name: "H", kind: "host", platform: "darwin", online: true } }) });
    assert.ok(parseDesk().filter((f) => f.type === "stream_subscribe").length > before, "Desktop must re-subscribe on device.online");
    unsubD();
    stopDesktopRelay();

    const mIdx = sockets.length;
    startMobileLink("https://pocket.example.com", "placeholder-contract-m");
    const mws = sockets[mIdx]!;
    mws.readyState = FakeWebSocket.OPEN;
    mws.onopen?.();
    mws.onmessage?.({ data: JSON.stringify({ type: "welcome", device: { id: "m1", name: "M", kind: "mobile", platform: "ios", online: true }, serverVersion: "0.2.80" }) });
    const mStates: Array<{ status?: string }> = [];
    const unsubM = subscribeMobileStream("host-1", "terminal", { agent: "host-1/hc:t1", rows: true }, () => {}, (st) => mStates.push(st as { status?: string }));
    const mSubId = mws.sent.map((r) => JSON.parse(r) as { type: string; id?: string }).find((f) => f.type === "stream_subscribe")!.id!;
    mws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: mSubId, result: { kind: "terminal" } }) });
    mws.readyState = FakeWebSocket.CLOSED;
    mws.onclose?.({ code: 1006, reason: "drop" });
    unsubM();
    stopMobileLink();
    assert.ok(mStates.length >= 2 && mStates[mStates.length - 1]?.status !== "open", "Mobile must notify onState on ws.onclose");
  } finally {
    stopDesktopRelay();
    stopMobileLink();
    g.WebSocket = origWs;
    g.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// Contract 4: terminal.input RPC never returns fake { ok: true } when hc pipe is dead
// ---------------------------------------------------------------------------

test("contract: Host terminal.input RPC returns error (never fake { ok: true }) when HcScreens pipe is dead", SH, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mtcl-contract-input-"));
  tempDirs.push(dir);
  const bin = path.join(dir, "hc");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const H = 9;
const frame = (ch, kind, p) => {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(p.length, 5);
  return Buffer.concat([h, p]);
};
let buf = Buffer.alloc(0);
let framed = false;
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = buf.subarray(H, H + len);
    buf = buf.subarray(H + len);
    if (ch === 0 && kind === 0) {
      const m = JSON.parse(p.toString());
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: 21, terminal: { cols: 100, rows: 30 } },
      }))));
    }
  }
});
`,
    "utf8",
  );
  chmodSync(bin, 0o755);

  const screens = new HcScreens(bin);
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "placeholder", deviceId: "d", name: "host" },
    log: () => {},
  });
  let origChild: { kill: () => void; stdin: { destroy: () => void } } | null = null;
  try {
    const stopRaw = await screens.watchRaw("t1", { cols: 100, rows: 30, history: 10 }, () => {}, () => {});
    const internals = screens as unknown as { child: { kill: () => void; stdin: { destroy: () => void } } | null };
    origChild = internals.child;
    origChild!.stdin.destroy();

    const hx = h as unknown as {
      agents: Array<Record<string, unknown>>;
      hc: { screens: HcScreens; terminals: Map<string, unknown>; input: (id: string, data: string, auto?: boolean) => Promise<void> };
      handleRpc: (frame: unknown, out: (res: unknown) => void) => Promise<void>;
    };
    hx.agents = [{ key: "d/hc:t1", localId: "t1", source: "hc", deviceId: "d", status: "idle" }];
    hx.hc.screens = screens;
    hx.hc.terminals.set("t1", { address: "t1", cols: 100, rows: 30 });
    hx.hc.input = (id, data, auto) => screens.input(id, data, 100, 30, Boolean(auto));

    const replies: Array<{ error?: { code?: string; message?: string }; result?: unknown }> = [];
    await hx.handleRpc(
      { type: "rpc", id: "r1", from: "phone-1", method: "terminal.input", params: { agent: "d/hc:t1", data: "echo hi\r", inputId: "inp-1" } },
      (res) => replies.push(res as { error?: { code?: string; message?: string }; result?: unknown }),
    );
    stopRaw();

    assert.equal(replies.length, 1);
    assert.ok(
      Boolean(replies[0]!.error),
      `terminal.input returned fake success ${JSON.stringify(replies[0])} when hc pipe was destroyed`,
    );
  } finally {
    try { origChild?.kill(); } catch { /* ignore */ }
    screens.stop();
  }
});
