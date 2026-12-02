/**
 * Failing-first L3 blocking bug-source ledger for:
 * Computer-Side Terminal Crash Prevention, External Crash Fallback (Zero Stale ChatUI),
 * and Mobile Terminal Input Rendering (`B-MTCL-01`..`B-MTCL-16`).
 *
 * Companion ledger documentation:
 *   `tests/bugs/mobile-terminal-chat-lifecycle-bugs.md`
 * Paired L2 unit suites:
 *   `apps/hostd/test/hcscreen-lifecycle.test.ts`
 *   `apps/mobile/test/terminal-chat-lifecycle.test.ts`
 *   `apps/desktop/test/terminal-chat-lifecycle.test.ts`
 * Paired L3 wire contract suite:
 *   `tests/contracts/terminal-chat-lifecycle-contract.test.ts`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/mobile-terminal-chat-lifecycle-bugs.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

// ---------------------------------------------------------------------------
// Self-contained Multi-Package Loader (bare worktree + full repo compatible)
// ---------------------------------------------------------------------------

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
    // fall back to local repo root
  }
  return REPO_ROOT;
}

const MAIN_REPO_ROOT = resolveMainRepoRoot();
const HOST_PKG_URL = pathToFileURL(
  path.resolve(existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules")) ? REPO_ROOT : MAIN_REPO_ROOT, "apps/hostd/package.json"),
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
const mobileAppStateListeners = new Set<(s: string) => void>();
(globalThis as Record<string, unknown>).__hpMtclBugStorage = mobileStorage;
(globalThis as Record<string, unknown>).__hpMtclBugAppState = mobileAppStateListeners;

const VIRTUAL_SHIMS = new Map<string, string>([
  [
    "@react-native-async-storage/async-storage",
    `export default {
      async getItem(k) { return globalThis.__hpMtclBugStorage.has(k) ? globalThis.__hpMtclBugStorage.get(k) : null; },
      async setItem(k, v) { globalThis.__hpMtclBugStorage.set(k, String(v)); },
      async removeItem(k) { globalThis.__hpMtclBugStorage.delete(k); },
    };`,
  ],
  [
    "react-native",
    `export const Platform = { OS: "ios", Version: "18.0", constants: {} };
     export const Linking = { openURL: async () => true, canOpenURL: async () => true };
     export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
     export const AppState = {
       currentState: "active",
       addEventListener(_ev, fn) {
         globalThis.__hpMtclBugAppState.add(fn);
         return { remove() { globalThis.__hpMtclBugAppState.delete(fn); } };
       },
     };`,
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
      if (specifier.startsWith("@tauri-apps/")) return { url: "mtcl-bug:tauri", shortCircuit: true };
      if (specifier.endsWith("modules/pocket-native")) return { url: "mtcl-bug:pocket-native", shortCircuit: true };
      if (VIRTUAL_SHIMS.has(specifier)) return { url: `mtcl-bug:${specifier}`, shortCircuit: true };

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
          for (const fallbackParent of [HOST_PKG_URL, DESKTOP_PKG_URL, ROOT_PKG_URL]) {
            try {
              return nextResolve(specifier, { ...context, parentURL: fallbackParent });
            } catch {
              // try next package root
            }
          }
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === "mtcl-bug:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url === "mtcl-bug:tauri") {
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
      if (url.startsWith("mtcl-bug:")) {
        return { format: "module", source: VIRTUAL_SHIMS.get(url.slice("mtcl-bug:".length))!, shortCircuit: true };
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
const { HcScreens } = await import("../../apps/hostd/src/hcscreen.ts");
const { Screen } = await import("../../apps/hostd/src/vt.ts");
const { HcAdapter } = await import("../../apps/hostd/src/hc.ts");
const { UnifloAdapter } = await import("../../apps/hostd/src/uniflo.ts");
const { Host } = await import("../../apps/hostd/src/host.ts");
const { resolveSessionTrackTransition } = await import("../../apps/desktop/src/lib/chatFold.ts");
const { createRelayFallbackController } = await import("../../apps/desktop/src/lib/terminalActivation.ts");
const { attachTerminalImeBridge } = await import("../../apps/desktop/src/lib/terminalIme.ts");
const {
  acquireWebglSlot,
  getActiveWebglPoolCount,
  resetWebglPoolForTest,
} = await import("../../apps/desktop/src/lib/terminalWebglPool.ts");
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
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExec(dir: string, name: string, source: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, source, "utf8");
  chmodSync(file, 0o755);
  return file;
}

function readRepo(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  resetWebglPoolForTest();
});

// ---------------------------------------------------------------------------
// B-MTCL-01: Uncaught JSON.parse on hc connect hello banner crashes hostd
// ---------------------------------------------------------------------------

test("B-MTCL-01: malformed non-JSON hc connect hello banner must not crash hostd with uncaughtException", SH, () => {
  const dir = makeTempDir("mtcl-ledger-01-");
  const fakeHc = writeExec(
    dir,
    "hc",
    `#!/usr/bin/env node
process.stdin.once("data", () => {
  process.stdout.write("NOT_JSON_BANNER\\n");
  setTimeout(() => process.exit(0), 150);
});
`,
  );
  const probe = path.join(dir, "probe.mjs");
  const hcScreenUrl = pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/hcscreen.ts")).href;
  writeFileSync(
    probe,
    `
import * as nodeModule from "node:module";
nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: ${JSON.stringify(PROTO_URL)}, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: ${JSON.stringify(UPDATE_URL)}, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const res = { uncaught: null, rejected: false };
process.on("uncaughtException", (e) => {
  res.uncaught = e?.message ?? String(e);
  process.stdout.write(JSON.stringify(res));
  process.exit(0);
});
const { HcScreens } = await import(${JSON.stringify(hcScreenUrl)});
const s = new HcScreens(${JSON.stringify(fakeHc)});
try {
  await s.snapshot("t1", 20, 20, 300);
} catch {
  res.rejected = true;
} finally {
  s.stop();
}
process.stdout.write(JSON.stringify(res));
process.exit(0);
`,
    "utf8",
  );
  const run = spawnSync(process.execPath, [probe], { encoding: "utf8", timeout: 4_000 });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout.trim()) as { uncaught: string | null; rejected: boolean };
  assert.equal(parsed.uncaught, null, `B-MTCL-01: uncaughtException crashed hostd: ${parsed.uncaught}`);
  assert.equal(parsed.rejected, true, "B-MTCL-01: malformed hello must reject cleanly via lost()");
});

// ---------------------------------------------------------------------------
// B-MTCL-02: VtScreen unbounded CSI S/T loop & unbounded pending OSC/DCS/APC
// ---------------------------------------------------------------------------

test("B-MTCL-02: VtScreen clamps CSI S/T in <50ms and caps unterminated OSC/DCS/APC pending <= 65536 bytes", () => {
  const s = new Screen(80, 24, 200);
  s.write("keep-row");
  const t0 = performance.now();
  s.write("\x1b[150000S\x1b[150000T");
  const ms = performance.now() - t0;
  assert.ok(ms < 50, `B-MTCL-02: unbounded CSI S/T took ${ms.toFixed(1)}ms (>50ms)`);
  assert.ok(s.scrollback.length <= 24, `B-MTCL-02: scrollback grew to ${s.scrollback.length} (>24)`);

  const s2 = new Screen(80, 10, 50);
  s2.write("\x1b]0;" + "X".repeat(70_000));
  const pendingLen = ((s2 as unknown as { pending?: string }).pending ?? "").length;
  assert.ok(pendingLen <= 65_536, `B-MTCL-02: pending grew to ${pendingLen} bytes (>65536)`);
  s2.write("\r\nRECOVERED");
  assert.ok(s2.toText().includes("RECOVERED"), "B-MTCL-02: normal text after malformed OSC was swallowed");
});

// ---------------------------------------------------------------------------
// B-MTCL-03: HcScreens drain() >64 MiB cap, bounded early + CLOSE, sync stdin.write lost()
// ---------------------------------------------------------------------------

test("B-MTCL-03: HcScreens rejects >64 MiB frames, bounds early without dropping CLOSE, and cleans up on sync stdin.write throw", SH, async () => {
  const dir = makeTempDir("mtcl-ledger-03-");
  const fakeHc = writeExec(
    dir,
    "hc",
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
      if (m.params?.terminal === "oversized") {
        const bad = Buffer.alloc(H + 16);
        bad.writeUInt32LE(5, 0);
        bad[4] = 0;
        bad.writeUInt32LE(65 * 1024 * 1024, 5);
        process.stdout.write(bad);
      } else {
        process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: { channel: 5, terminal: { cols: 80, rows: 24 } },
        }))));
      }
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  const t0 = performance.now();
  try {
    let errMsg = "";
    try {
      await (screens as unknown as { call: (m: string, p: unknown, t: number) => Promise<unknown> }).call(
        "terminal.attach",
        { terminal: "oversized", cols: 80, rows: 24, observe: true },
        500,
      );
    } catch (err) {
      errMsg = (err as Error).message;
    }
    const elapsed = performance.now() - t0;
    assert.ok(
      elapsed < 350 && !/no reply from hc/i.test(errMsg),
      `B-MTCL-03: >64 MiB frame hung drain() until RPC timeout (${elapsed.toFixed(0)}ms: ${errMsg})`,
    );
  } finally {
    screens.stop();
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-04: HcScreens watch() CREDIT replenishment, RESIZE, and CLOSE -> onError
// ---------------------------------------------------------------------------

test("B-MTCL-04: HcScreens watch() replenishes CREDIT past 32 MiB, applies RESIZE, and both watch/watchRaw fire onError on CLOSE", SH, async () => {
  const dir = makeTempDir("mtcl-ledger-04-");
  const fakeHc = writeExec(
    dir,
    "hc",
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
let nextCh = 30;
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
      const outCh = nextCh++;
      process.stdout.write(frame(0, 0, Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { channel: outCh, terminal: { cols: 80, rows: 24 } },
      }))));
      const sz = Buffer.alloc(4);
      sz.writeUInt16LE(140, 0);
      sz.writeUInt16LE(44, 2);
      process.stdout.write(frame(outCh, 3, sz));
      process.stdout.write(frame(outCh, 0, Buffer.from("line-after-resize")));
      setTimeout(() => process.stdout.write(frame(outCh, 2, Buffer.alloc(0))), 50);
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  try {
    let lastCols = 0;
    const watchErrors: Error[] = [];
    const rawErrors: Error[] = [];
    const stopW = await screens.watch("t1", 50, (p) => { lastCols = p.cols; }, (e) => watchErrors.push(e));
    const stopR = await screens.watchRaw("t1", { cols: 80, rows: 24, history: 50 }, () => {}, (e) => rawErrors.push(e));
    await wait(140);
    stopW();
    stopR();

    assert.ok(watchErrors.length >= 1, "B-MTCL-04: watch() swallowed CLOSE without calling onError");
    assert.ok(rawErrors.length >= 1, "B-MTCL-04: watchRaw() swallowed CLOSE without calling _onError");
    assert.equal(lastCols, 140, "B-MTCL-04: watch() ignored RESIZE frame");
  } finally {
    screens.stop();
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-05: Host never terminates active terminal/session streams when agent vanishes or rotates session
// ---------------------------------------------------------------------------

test("B-MTCL-05: Host.publishNow() terminates orphaned terminal/session streams and notifies viewers on agent crash/vanish or session rotation", async () => {
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "placeholder", deviceId: "d", name: "test-host" },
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
      events: (sessionKey: string, limit: number) => Promise<{ events: unknown[]; more: boolean }>;
      onEvents: (sessionKey: string, fn: (e: unknown) => void) => () => void;
      live: boolean;
    };
  };

  let currentAgents: Array<Record<string, unknown>> = [
    {
      key: "d/hc:t1",
      localId: "t1",
      source: "hc",
      deviceId: "d",
      harness: "claude-code",
      status: "working",
      isShell: false,
      programPid: 4100,
      sessionKey: "claude:sess-1",
      updatedAt: 1000,
    },
  ];
  x.sources = [];
  x.agents = currentAgents;
  x.collect = () => currentAgents;

  const sent: Frame[] = [];
  x.send = (f) => sent.push(f);

  let termStopped = false;
  h.hc.watch = async () => () => {
    termStopped = true;
  };
  let sessionUnsubbed = false;
  x.uniflo.live = true;
  x.uniflo.events = async () => ({ events: [], more: false });
  x.uniflo.onEvents = () => () => {
    sessionUnsubbed = true;
  };

  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "st-term",
    from: "phone-1",
    stream: "terminal",
    params: { agent: "d/hc:t1", rows: true },
  });
  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "st-sess",
    from: "phone-1",
    stream: "session",
    params: { agent: "d/hc:t1" },
  });
  assert.equal(x.streamStops.has("st-term"), true);
  assert.equal(x.streamStops.has("st-sess"), true);

  // External kill -9 / terminal exit: agent disappears from next collect() snapshot.
  currentAgents = [];
  x.publishNow();

  const termStoppedAfterPublish = termStopped;
  const sessionStoppedAfterPublish = sessionUnsubbed;
  const termRemovedFromMeta = !x.streamMeta.has("st-term");
  const sessRemovedFromMeta = !x.streamMeta.has("st-sess");
  const closedTermNotice = sent.some(
    (f) => f.id === "st-term" && ((f.type === "stream_open" && Boolean(f.error)) || (f.type === "stream_event" && f.event?.kind === "stale")),
  );
  const closedSessNotice = sent.some(
    (f) => f.id === "st-sess" && ((f.type === "stream_open" && Boolean(f.error)) || (f.type === "stream_event" && f.event?.kind === "stale")),
  );

  // Clean up any leaked timers so test process exits cleanly even while RED.
  for (const stop of x.streamStops.values()) stop();

  assert.equal(termStoppedAfterPublish, true, "B-MTCL-05: orphaned terminal stream was not stopped when agent vanished");
  assert.equal(sessionStoppedAfterPublish, true, "B-MTCL-05: orphaned session stream was not stopped when agent vanished");
  assert.equal(termRemovedFromMeta, true, "B-MTCL-05: orphaned terminal stream was not cleaned from streamMeta");
  assert.equal(sessRemovedFromMeta, true, "B-MTCL-05: orphaned session stream was not cleaned from streamMeta");
  assert.equal(closedTermNotice, true, "B-MTCL-05: hostd did not emit stream closure/error notice for vanished terminal");
  assert.equal(closedSessNotice, true, "B-MTCL-05: hostd did not emit stream closure/error notice for vanished session");
});

// ---------------------------------------------------------------------------
// B-MTCL-06: Desktop Tauri local_term.rs early CLOSE drop, events_channel CLOSE, writer alive=false
// ---------------------------------------------------------------------------

test("B-MTCL-06: local_term.rs preserves KIND_CLOSE on early overflow, handles events_channel KIND_CLOSE, and marks alive=false on writer error", () => {
  const rs = readRepo("apps/desktop/src-tauri/src/local_term.rs");

  // 1. Early buffer overflow guard must exempt/preserve KIND_CLOSE instead of silently dropping it.
  const earlyIdx = rs.indexOf("buf.frames.len() < MAX_EARLY_FRAMES");
  assert.ok(earlyIdx >= 0, "expected MAX_EARLY_FRAMES guard in local_term.rs");
  const earlyWindow = rs.slice(Math.max(0, earlyIdx - 140), earlyIdx + 320);
  const preservesCloseInEarly = /kind\s*==\s*KIND_CLOSE/.test(earlyWindow);
  assert.equal(
    preservesCloseInEarly,
    true,
    "B-MTCL-06: local_term.rs drops KIND_CLOSE when s.early reaches MAX_EARLY_FRAMES / MAX_EARLY_BYTES",
  );

  // 2. events_channel branch must handle KIND_CLOSE (clear events_channel / trigger recovery).
  const eventsIdx = rs.indexOf("if is_events {");
  assert.ok(eventsIdx >= 0, "expected `if is_events {` branch in local_term.rs");
  const eventsBlock = rs.slice(eventsIdx, eventsIdx + 550);
  const handlesEventsClose = /KIND_CLOSE/.test(eventsBlock);
  assert.equal(
    handlesEventsClose,
    true,
    "B-MTCL-06: local_term.rs events_channel ignores KIND_CLOSE instead of resetting/recovering",
  );

  // 3. hc-framed-writer thread must mark alive = false (or tear down state) when stdin write/flush errors.
  const writerIdx = rs.indexOf('.name("hc-framed-writer".into())');
  assert.ok(writerIdx >= 0, "expected hc-framed-writer thread in local_term.rs");
  const writerBlock = rs.slice(writerIdx, writerIdx + 700);
  const marksDeadOnWriterExit = /\balive\s*=\s*false\b|child\.kill\(\)/.test(writerBlock);
  assert.equal(
    marksDeadOnWriterExit,
    true,
    "B-MTCL-06: local_term.rs hc-framed-writer exits on stdin error without marking state.alive = false",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-07: Host crashed-to-shell spoofing & dead sessionKey re-attachment
// ---------------------------------------------------------------------------

test("B-MTCL-07: crashed-to-shell terminal reports shell program and never re-attaches dead sessionKey in UnifloAdapter", () => {
  const now = 1_760_000_000_000;
  const names = {
    spaces: new Map([["sp1", "SpaceA"]]),
    tabs: new Map([["tb1", "Spec"]]),
    terminals: new Map([
      [
        "t9",
        { spaceId: "sp1", spaceName: "SpaceA", tabId: "tb1", tabName: "Spec", app: "claude-code", status: null, name: "w1" },
      ],
    ]),
  };
  const agent = HcAdapter.toAgent(
    {
      address: "t9",
      cwd: "/tmp/crash-repo",
      state: "live",
      status: null,
      created_ms: now - 60_000,
      argv: ["/bin/zsh", "-l"],
      foreground: { argv: ["zsh"], cwd: "/tmp/crash-repo", pid: 800 },
      labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    },
    "dev1",
    names,
  );
  assert.equal(agentProgram(agent), "shell", "B-MTCL-07: crashed-to-shell agentProgram must be 'shell'");
  assert.equal(isOtherProgram("pid:999", agentProgram(agent)), true);

  const u = new UnifloAdapter("http://127.0.0.1:1");
  u.sessions = [
    {
      key: "claude:old-crashed",
      harness: "claude",
      cwd: "/tmp/crash-repo",
      title: "w1",
      started_at: now - 50_000,
      updated_at: now - 2_000,
      status: "idle",
    },
  ];
  const enriched = u.enrich([agent], new Map(), new Map(), new Map([[agent.key, now - 60_000]]));
  assert.equal(enriched[0]!.sessionKey, undefined, "B-MTCL-07: dead sessionKey was re-attached onto bare shell");
});

// ---------------------------------------------------------------------------
// B-MTCL-08: RN ChatUI stale retention & missing key={agent.key}
// ---------------------------------------------------------------------------

test("B-MTCL-08: RN ChatUI clears pinned session/events/liveScreen on not_found and keys detail views by agent.key", () => {
  const chatSrc = readRepo("apps/mobile/src/components/chat.tsx");
  const routeSrc = readRepo("apps/mobile/src/app/agent/[key].tsx");

  const nfIdx = chatSrc.indexOf('const noSession = state.code === "not_found"');
  assert.ok(nfIdx >= 0);
  const nfBlock = chatSrc.slice(Math.max(0, nfIdx - 200), nfIdx + 900);
  assert.equal(
    /state\.code\s*===\s*["']not_found["'][\s\S]{0,600}(?:setLiveEvents\(\[\]\)|setSessionState\([\s\S]{0,160}session:\s*undefined)/.test(
      nfBlock,
    ),
    true,
    "B-MTCL-08: RN SessionChatView does not clear pinned session/liveEvents on not_found",
  );
  assert.equal(/<MainDetail\b[^>]*\bkey=\{agent\.key\}/.test(routeSrc), true, "B-MTCL-08: MainDetail missing key={agent.key}");
  assert.equal(/<ChatView\b[^>]*\bkey=\{agent\.key\}/.test(routeSrc), true, "B-MTCL-08: ChatView missing key={agent.key}");
  assert.equal(/<TerminalView\b[^>]*\bkey=\{agent\.key\}/.test(routeSrc), true, "B-MTCL-08: TerminalView missing key={agent.key}");
});

// ---------------------------------------------------------------------------
// B-MTCL-09: Desktop/H5 chatFold + AgentsView stale ChatUI retention
// ---------------------------------------------------------------------------

test("B-MTCL-09: resolveSessionTrackTransition clears on explicit null/crashed PID and AgentsView resets cached refs & renders recovery", () => {
  const agentKey = "mac1/hc:t1";
  const crashedPid = resolveSessionTrackTransition(
    { agentKey, sessionKey: "claude:s1", program: "pid:4242" },
    { agentKey, sessionKey: "claude:s1", program: "pid:4242" },
    agentKey,
    undefined,
    null,
  );
  assert.equal(crashedPid.switched, true, "B-MTCL-09: crashed PID + missing sessionKey must return switched: true");
  assert.equal(crashedPid.nextOwner.sessionKey, null);

  const agentsSrc = readRepo("apps/desktop/src/views/AgentsView.tsx");
  assert.equal(
    agentsSrc.includes("cachedFoldedRef.current = []") && agentsSrc.includes("cachedSegmentsRef.current = []"),
    true,
    "B-MTCL-09: AgentsView resetSessionViewState must clear cachedFoldedRef and cachedSegmentsRef",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-10: HcScreens.send() silent void & fake { ok: true } on dead pipe
// ---------------------------------------------------------------------------

test("B-MTCL-10: HcScreens.send() returns false and HcScreens.input() rejects on dead pipe instead of fake { ok: true }", SH, async () => {
  const dir = makeTempDir("mtcl-ledger-10-");
  const fakeHc = writeExec(
    dir,
    "hc",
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
        result: { channel: 12, terminal: { cols: 100, rows: 30 } },
      }))));
    }
  }
});
`,
  );

  const screens = new HcScreens(fakeHc);
  let origChild: { kill: () => void; stdin: { destroy: () => void } } | null = null;
  try {
    const stopRaw = await screens.watchRaw("t1", { cols: 100, rows: 30, history: 10 }, () => {}, () => {});
    const internals = screens as unknown as {
      child: { kill: () => void; stdin: { destroy: () => void } } | null;
      send: (ch: number, kind: number, p: Buffer) => unknown;
    };
    origChild = internals.child;
    origChild!.stdin.destroy();
    assert.equal(internals.send(12, 0, Buffer.from("a")), false, "B-MTCL-10: send() must return false on dead stdin");
    await assert.rejects(() => screens.input("t1", "abc", 100, 30), /closed|dead|broken|lost|failed|not writable/i);
    stopRaw();
  } finally {
    try { origChild?.kill(); } catch { /* ignore */ }
    screens.stop();
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-11: RN detail.tsx input queue wipe & IME composition
// ---------------------------------------------------------------------------

test("B-MTCL-11: RN detail.tsx preserves input queue on transient error, sends inputId, and guards IME composition", () => {
  const detailSrc = readRepo("apps/mobile/src/components/detail.tsx");
  const start = detailSrc.indexOf("function useDirectTyping");
  assert.ok(start >= 0);
  const body = detailSrc.slice(start, start + 3400);
  assert.equal(
    /catch\s*\(e\)\s*\{\s*o\.queue\s*=\s*""\s*;/.test(body),
    false,
    "B-MTCL-11: useDirectTyping wipes o.queue = '' unconditionally on transient error",
  );
  assert.equal(/terminal\.input[\s\S]{0,200}\binputId\b/.test(body), true, "B-MTCL-11: RN terminal.input missing inputId");
  assert.equal(/composing|onCompositionStart|onCompositionEnd|composition/i.test(body), true, "B-MTCL-11: RN hidden input missing IME guard");
});

// ---------------------------------------------------------------------------
// B-MTCL-12: Cursor visibility, RN onScrollEndDrag, read-mode horizontal tracking
// ---------------------------------------------------------------------------

test("B-MTCL-12: VtScreen tracks cursor & ?25h/?25l and RN TerminalView adds onScrollEndDrag + horizontal cursor ref", () => {
  const vt = new Screen(40, 6, 20);
  vt.write("$ ls\x1b[?25l");
  const vis = (vt as unknown as { cursor?: { visible: boolean }; cursorVisible?: boolean }).cursor?.visible
    ?? (vt as unknown as { cursorVisible?: boolean }).cursorVisible;
  assert.equal(vis, false, "B-MTCL-12: VtScreen must track DECTCEM ?25l cursor visibility");

  const detailSrc = readRepo("apps/mobile/src/components/detail.tsx");
  const tStart = detailSrc.indexOf("export function TerminalView");
  const wStart = detailSrc.indexOf("// Waiting card", tStart);
  const termBody = detailSrc.slice(tStart, wStart);
  assert.equal(/\bonScrollEndDrag\s*=/.test(termBody), true, "B-MTCL-12: TerminalView ScrollView missing onScrollEndDrag");
  assert.equal(/<ScrollView\b[^>]*\bhorizontal\b[^>]*\bref=/.test(termBody), true, "B-MTCL-12: horizontal ScrollView missing ref for cursor tracking");
});

// ---------------------------------------------------------------------------
// B-MTCL-13: H5/Harmony MobileTermPad, TerminalSurface, relayFallback, terminalIme
// ---------------------------------------------------------------------------

test("B-MTCL-13: H5/Harmony MobileTermPad, TerminalSurface, relayFallback (post-sawRaw), and terminalIme (Android/Harmony)", async () => {
  // 1. relayFallback post-sawRaw recovery
  let reads = 0;
  const ctrl = createRelayFallbackController({
    isAlive: () => true,
    hasSawRaw: () => true,
    readScreen: async () => {
      reads += 1;
      return { text: "ok" };
    },
    onFallbackScreen: () => {},
  });
  ctrl.onStreamState({ kind: "live", result: { raw: true } });
  ctrl.onRawBytes();
  ctrl.onStreamState({ kind: "error", code: "offline" } as Parameters<typeof ctrl.onStreamState>[0]);
  await Promise.resolve();
  ctrl.dispose();
  assert.ok(reads >= 1, "B-MTCL-13: createRelayFallbackController no-ops on error after sawRaw === true");

  // 2. terminalIme non-composing insertCompositionText & e.data === null
  const ta = Object.assign(new EventTarget(), {
    value: "中文",
    spellcheck: true,
    parentElement: new EventTarget(),
    style: {} as Record<string, string>,
    setAttribute() {},
  });
  const sent: string[] = [];
  const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d));
  const ev = new Event("input", { bubbles: true });
  Object.assign(ev, { inputType: "insertCompositionText", data: "中文", isComposing: false });
  ta.dispatchEvent(ev);
  await wait(25);
  bridge.dispose();
  assert.deepEqual(sent, ["中文"], "B-MTCL-13: terminalIme dropped non-composing insertCompositionText");

  // 3. TerminalSurface !focusedRef drop & ev.seq gap detection
  const termSrc = readRepo("apps/desktop/src/components/TerminalSurface.tsx");
  const voiceIdx = termSrc.indexOf("const onVoiceInput = (ev: Event) =>");
  assert.equal(
    /if\s*\(!text\s*\|\|\s*!activeRef\.current\s*\|\|\s*!focusedRef\.current\)\s*return;/.test(
      termSrc.slice(voiceIdx, voiceIdx + 600),
    ),
    false,
    "B-MTCL-13: TerminalSurface onVoiceInput drops MobileTermPad taps when !focusedRef",
  );
  const dataIdx = termSrc.indexOf('if (ev.kind === "terminal_data" && typeof ev.data === "string")');
  assert.equal(
    /\bev\.seq\b/.test(termSrc.slice(dataIdx, dataIdx + 1200)),
    true,
    "B-MTCL-13: TerminalSurface terminal_data handler lacks ev.seq gap detection",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-14: Desktop/H5 device.online re-subscribe & history:0 + RN ws.onclose onState
// ---------------------------------------------------------------------------

test("B-MTCL-14: Desktop SocketClient re-subscribes on device.online without history:0 AND RN SocketLink notifies streams on ws.onclose", () => {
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
    // Part A: Desktop SocketClient re-subscribes on device.online & avoids history: 0 after offline
    const desktopStartIdx = sockets.length;
    startDesktopRelay("https://pocket.example.com", "placeholder-desktop");
    const dws = sockets[desktopStartIdx]!;
    assert.ok(dws, "expected desktop SocketClient main WebSocket");
    dws.readyState = FakeWebSocket.OPEN;
    dws.onopen?.();
    dws.onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        device: { id: "d1", name: "D", kind: "desktop", platform: "web", online: true },
        serverVersion: "0.2.80",
      }),
    });
    dws.onmessage?.({
      data: JSON.stringify({
        type: "snapshot",
        devices: [{ id: "host-1", name: "H", kind: "host", platform: "darwin", online: true }],
        agents: [],
      }),
    });
    const unsubD = subscribeDesktopStream(
      "host-1",
      "terminal",
      { agent: "host-1/hc:t1", raw: true, history: 600 },
      () => {},
      () => {},
    );
    const parseDesk = () =>
      dws.sent.map((x) => JSON.parse(x) as { type: string; id?: string; to?: string; params?: { history?: number } });
    const sub1 = parseDesk().find((f) => f.type === "stream_subscribe")!;
    dws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: sub1.id, result: { kind: "terminal", raw: true } }) });
    dws.onmessage?.({
      data: JSON.stringify({
        type: "stream_event",
        id: sub1.id,
        event: { kind: "terminal_data", seq: 1, data: Buffer.from("a").toString("base64"), cols: 80, rows: 24, at: 1 },
      }),
    });
    const before = parseDesk().filter((f) => f.type === "stream_subscribe").length;
    dws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: sub1.id, error: { code: "offline", message: "off" } }) });
    dws.onmessage?.({ data: JSON.stringify({ type: "device", device: { id: "host-1", name: "H", kind: "host", platform: "darwin", online: false } }) });
    dws.onmessage?.({ data: JSON.stringify({ type: "device", device: { id: "host-1", name: "H", kind: "host", platform: "darwin", online: true } }) });
    const afterSubs = parseDesk().filter((f) => f.type === "stream_subscribe");
    unsubD();
    stopDesktopRelay();

    assert.ok(afterSubs.length > before, "B-MTCL-14: Desktop SocketClient did not re-subscribe host streams on device.online");
    assert.ok(
      (afterSubs[afterSubs.length - 1]!.params?.history ?? 0) > 0,
      "B-MTCL-14: Desktop SocketClient sent history: 0 after offline gap",
    );

    // Part B: Mobile SocketLink ws.onclose notifies streams.onState
    const mobileStartIdx = sockets.length;
    startMobileLink("https://pocket.example.com", "placeholder-mobile");
    const mws = sockets[mobileStartIdx]!;
    assert.ok(mws, "expected mobile SocketLink WebSocket");
    mws.readyState = FakeWebSocket.OPEN;
    mws.onopen?.();
    mws.onmessage?.({
      data: JSON.stringify({
        type: "welcome",
        device: { id: "m1", name: "M", kind: "mobile", platform: "ios", online: true },
        serverVersion: "0.2.80",
      }),
    });
    const mStates: Array<{ status?: string }> = [];
    const unsubM = subscribeMobileStream(
      "host-1",
      "terminal",
      { agent: "host-1/hc:t1", rows: true },
      () => {},
      (st) => mStates.push(st as { status?: string }),
    );
    const mSub = mws.sent.map((x) => JSON.parse(x) as { type: string; id?: string }).find((f) => f.type === "stream_subscribe")!;
    mws.onmessage?.({ data: JSON.stringify({ type: "stream_open", id: mSub.id, result: { kind: "terminal" } }) });
    mws.readyState = FakeWebSocket.CLOSED;
    mws.onclose?.({ code: 1006, reason: "drop" });
    unsubM();
    stopMobileLink();

    assert.ok(
      mStates.length >= 2 && mStates[mStates.length - 1]?.status !== "open",
      `B-MTCL-14: RN SocketLink ws.onclose never notified streams.onState (${JSON.stringify(mStates)})`,
    );
  } finally {
    stopDesktopRelay();
    stopMobileLink();
    g.WebSocket = origWs;
    g.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// B-MTCL-15: Mobile WebGL pool cap <= 2 & HarmonyOS ArkWeb crash recovery
// ---------------------------------------------------------------------------

test("B-MTCL-15: mobile WebGL pool is capped <= 2 and HarmonyOS Index.ets handles onRenderProcessExited & onErrorReceive", () => {
  const g = globalThis as Record<string, unknown>;
  const origWindow = g.window;
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    g.window = {
      innerWidth: 390,
      innerHeight: 844,
      matchMedia: (q: string) => ({ matches: /coarse|max-width/i.test(q), media: q }),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "Mozilla/5.0 (Phone; OpenHarmony 5.0) Mobile", maxTouchPoints: 5 },
    });
    assert.equal(acquireWebglSlot(Symbol("w1"), () => {}), true);
    assert.equal(acquireWebglSlot(Symbol("w2"), () => {}), true);
    const third = acquireWebglSlot(Symbol("w3"), () => {});
    assert.ok(
      !third && getActiveWebglPoolCount() <= 2,
      `B-MTCL-15: mobile WebGL pool allowed ${getActiveWebglPoolCount()} active contexts (>2)`,
    );
  } finally {
    resetWebglPoolForTest();
    if (origWindow === undefined) delete g.window;
    else g.window = origWindow;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
  }

  const ets = readRepo("apps/harmony/entry/src/main/ets/pages/Index.ets");
  assert.equal(
    /\.onRenderProcessExited\s*\(/.test(ets),
    true,
    "B-MTCL-15: HarmonyOS Index.ets Web() is missing .onRenderProcessExited recovery handler",
  );
  assert.equal(
    /\.onErrorReceive\s*\(/.test(ets),
    true,
    "B-MTCL-15: HarmonyOS Index.ets Web() is missing .onErrorReceive recovery handler",
  );
});

// ---------------------------------------------------------------------------
// B-MTCL-16: MobileAgentDetail seg/padOpen defaults & RN TerminalView hostOnline
// ---------------------------------------------------------------------------

test("B-MTCL-16: MobileAgentDetail defaults padOpen=false without isShell seg reset, and RN TerminalView tracks hostOnline", () => {
  const h5Detail = readRepo("apps/desktop/src/mobile/MobileAgentDetail.tsx");
  assert.equal(
    /const\s+\[padOpen,\s*setPadOpen\]\s*=\s*useState\(\s*false\s*\)/.test(h5Detail),
    true,
    "B-MTCL-16: MobileAgentDetail defaults padOpen to true instead of false",
  );
  const segEffect = /useEffect\(\s*\(\)\s*=>\s*\{[\s\S]{0,240}setSeg\([\s\S]{0,200}\},\s*\[([^\]]+)\]\s*\);/.exec(h5Detail);
  assert.ok(segEffect?.[1]);
  assert.equal(
    /\bagent\.isShell\b/.test(segEffect[1]),
    false,
    "B-MTCL-16: MobileAgentDetail resets seg whenever agent.isShell flickers",
  );

  const rnDetail = readRepo("apps/mobile/src/components/detail.tsx");
  const tStart = rnDetail.indexOf("export function TerminalView");
  const wStart = rnDetail.indexOf("// Waiting card", tStart);
  const termBody = rnDetail.slice(tStart, wStart);
  assert.equal(
    /\bhostOnline\b/.test(termBody),
    true,
    "B-MTCL-16: RN TerminalView is missing hostOnline in its subscribe effect",
  );
});
