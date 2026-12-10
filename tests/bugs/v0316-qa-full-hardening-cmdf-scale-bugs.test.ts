/**
 * Permanent regression, adversarial boundary, and scale/soak suite for v0.3.16 Wave 2–4:
 *
 * 1. Relay CRITICAL Crash & Flood Guards (`apps/relay/src/server.ts`):
 *    - Live in-process Relay WebSocket crash resistance against `{ toString: null }` RPC ids,
 *      `terminal.keys` hostile arrays, and `stream_subscribe` hostile ids, verifying clean error
 *      frames and subsequent valid ping/RPC delivery.
 *    - `MAX_GLOBAL_SNAPSHOT_AGENTS` (4,000) and `MAX_PAIR_FAIL_ENTRIES` (10,000) flood caps.
 * 2. Protocol UTF-8 Streaming, Prototype Pollution & Perf (`packages/protocol/src/*`):
 *    - `createRotatingUtf8StreamDecoder(4)` 1-byte chunk decoding of `"孵d🔥!"` (zero dropped lead bytes).
 *    - `withConfigValue({}, "__proto__.polluted", true)` prototype-pollution prevention.
 *    - `TodoProjection` OMP `init`/`done` array targets, parallel Claude `TaskCreate` same-`pos`
 *      reverse-id `tool_result` acceptance, DSH `tool_result(ts=1001)` -> `tool_call(ts=1005)` same-`pos`
 *      causal acceptance, 5,000 non-todo `tool_call` zero-`JSON.parse` fast skip (<50ms), and
 *      `modelsMeta` O(1) indexed catalog matching perf.
 * 3. Desktop/Mobile Sync, Direct & Scale Caps (`apps/desktop/src/**`, `apps/mobile/src/lib/relay.ts`):
 *    - `shallowEqualAgent` field coverage (`exitedToShell`, `sessionClearedAt`, `preview`, `deviceId`,
 *      `localId`) even with identical `updatedAt`.
 *    - `splitTree.ts` 500 alternating splits cap (`MAX_SPLIT_LEAVES_PER_TAB = 16`, `MAX_SPLIT_DEPTH = 6`)
 *      and 2,000-depth corrupt persisted split tree safe parse (zero `RangeError`).
 *    - `shellStore.ts` 260 tab opens capped at `MAX_OPEN_TABS = 200` preserving active tab.
 *    - `terminalWebglPool.ts` 200 LRU evictions with zero leaked decay timers.
 *    - `uiTelemetry.ts` `FocusFlipTracker` 20,000 flips in <50ms.
 *    - `spaceSync.ts` 130,000 agents in one space with zero call-stack overflow.
 *    - `browserSpaces.ts` & `store.ts` 1,000 rapid toggles coalescing into <=5 `localStorage.setItem` writes,
 *      plus `paletteAgents.ts`, `floatingDock.ts`, and `sidebarTopology.ts` scale bounds.
 *    - `assistant.ts` `acquireAssistantWatch` ref-counting and idempotent release.
 * 4. Unified `Cmd+F` & Chat Search (`apps/desktop/src/lib/paneFind.ts`, `chatSearch.ts`, `terminalSearch.ts`):
 *    - `buildSafeSearchMatcher` (`caseSensitive`, `wholeWord`, `regex`, invalid & overlong rejection).
 *    - `searchChatEvents` across messages, reasoning, tool input/output, system; `resolveInitialChatMatchIndex`;
 *      5,000-event search in <50ms.
 *    - `searchTerminalBuffer` `{ caseSensitive, wholeWord, regex }` + exact default behavior.
 *    - `registerActivePaneFind` / `isAnyPaneFindOpen` / `setPendingChatJump` / `consumePendingChatJump`.
 * 5. Hostd HC & SessionHints (`apps/hostd/src/hc.ts`, `apps/hostd/src/sessionhint.ts`):
 *    - `HcAdapter.setAll` resets `turn` & stale `herdr.seen` on `foreground.pid` change even when new PID
 *      first arrives `working` with `turn: undefined`.
 *    - `isFalseAntigravityWorkingState` & `isFalseOmpWorkingState` survive `\x1b[2K` CSI erase-line sequences.
 *    - `SessionHints` recognizes `pi` FD paths, `codex --model gpt-5 -C /repo resume <uuid>`, and
 *      `opencode -s <session>`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, AgentModelOption, ConvEvent, Device, ServerFrame } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const TEST_DIR = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const RELAY_PKG_PATH = path.resolve(REPO_ROOT, "apps/relay/package.json");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const relayRequire = createRequire(RELAY_PKG_PATH);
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
      return { url: "herdr-v316f-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-v316f-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-v316f-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "@xterm/xterm") {
      return { url: "herdr-v316f-stub:xterm", shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/addon-")) {
      return { url: "herdr-v316f-stub:xterm-addon", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v316f-stub:asset", shortCircuit: true };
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
          !specifier.startsWith("herdr-v316f-stub:")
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
    if (url === "herdr-v316f-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-v316f-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v316f-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v316f-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url === "herdr-v316f-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal { constructor() {} }" };
    }
    if (url === "herdr-v316f-stub:xterm-addon") {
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

const { WebSocket } = relayRequire("ws") as typeof import("ws");

const [
  relayServerMod,
  protocolMod,
  desktopRelayMod,
  webglPoolMod,
  uiTelemetryMod,
  splitTreeMod,
  shellStoreMod,
  spaceSyncMod,
  sidebarTopologyMod,
  paletteAgentsMod,
  browserSpacesMod,
  floatingDockMod,
  storeMod,
  assistantMod,
  paneFindMod,
  chatSearchMod,
  terminalSearchMod,
  hcMod,
  sessionHintMod,
] = await Promise.all([
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/relay/src/server.ts")).href),
  import("@herdr-pocket/protocol"),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/relay.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/terminalWebglPool.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/uiTelemetry.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/shell/splitTree.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/shell/shellStore.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/shell/spaceSync.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/shell/sidebarTopology.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/shell/paletteAgents.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/browserSpaces.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/floatingDock.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/store.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/assistant.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/paneFind.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/chatSearch.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/terminalSearch.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/hc.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/sessionhint.ts")).href),
]);

const { Relay } = relayServerMod;
const {
  TodoProjection,
  createRotatingUtf8StreamDecoder,
  getConfigValue,
  parseTerminalModelAndThinking,
  utf8Encode,
  withConfigValue,
} = protocolMod;
const { shallowEqualAgent } = desktopRelayMod;
const {
  MAX_WEBGL_POOL,
  acquireWebglSlot,
  markWebglSlotInactive,
  releaseInactiveWebglOnHide,
  releaseWebglSlot,
  resetWebglPoolForTest,
} = webglPoolMod;
const { FocusFlipTracker } = uiTelemetryMod;
const {
  MAX_SPLIT_DEPTH,
  MAX_SPLIT_LEAVES_PER_TAB,
  getSplitTreeDepth,
  insertSplitLeaf,
  listLeaves,
  parsePersistedSplitState,
} = splitTreeMod;
const { MAX_OPEN_TABS, openAgentTab, shellStore } = shellStoreMod;
const { buildHostSpaces } = spaceSyncMod;
const { buildSidebarAgentSections } = sidebarTopologyMod;
const { MAX_PALETTE_RESULTS, rankPaletteItems } = paletteAgentsMod;
const {
  createUserBrowserSpace,
  flushBrowserSpacesPersistNow,
  selectBrowserSpace,
} = browserSpacesMod;
const {
  MAX_DOCK_AGENT_ENTRIES,
  floatingDockStore,
  flushFloatingDockPersistNow,
  resetFloatingDockForTest,
  setAgentFloatingTucked,
} = floatingDockMod;
const { flushSettingsPersistenceNow, settingsStore, updateSettings } = storeMod;
const {
  acquireAssistantWatch,
  assistantStore,
  getAssistantWatchRefCount,
  isAssistantWatching,
  upsertAssistantItem,
} = assistantMod;
const {
  MAX_SAFE_REGEX_PATTERN_CHARS,
  buildSafeSearchMatcher,
  clearPaneFindStateForTest,
  consumePendingChatJump,
  isAnyPaneFindOpen,
  registerActivePaneFind,
  setPendingChatJump,
} = paneFindMod;
const {
  DEFAULT_CHAT_SEARCH_MAX_MATCHES,
  resolveInitialChatMatchIndex,
  searchChatEvents,
} = chatSearchMod;
const { searchTerminalBuffer } = terminalSearchMod;
const { HcAdapter, isFalseAntigravityWorkingState, isFalseOmpWorkingState } = hcMod;
const { SessionHints, argvSessionId, parseLsofFdOutput } = sessionHintMod;

// ---------------------------------------------------------------------------
// Shared lightweight helpers
// ---------------------------------------------------------------------------

class WsFrameClient {
  frames: ServerFrame[] = [];
  private waiters: Array<{ pred: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void }> = [];
  readonly ws: InstanceType<typeof WebSocket>;

  constructor(ws: InstanceType<typeof WebSocket>) {
    this.ws = ws;
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString()) as ServerFrame;
      for (let i = 0; i < this.waiters.length; i += 1) {
        const w = this.waiters[i]!;
        if (w.pred(f)) {
          this.waiters.splice(i, 1);
          w.resolve(f);
          return;
        }
      }
      this.frames.push(f);
    });
  }

  static open(wsUrl: string): Promise<WsFrameClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const client = new WsFrameClient(ws);
      ws.once("open", () => resolve(client));
      ws.once("error", reject);
    });
  }

  next<T extends ServerFrame["type"]>(
    type: T,
    pred: (f: Extract<ServerFrame, { type: T }>) => boolean = () => true,
  ): Promise<Extract<ServerFrame, { type: T }>> {
    const idx = this.frames.findIndex((f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>));
    if (idx >= 0) {
      const hit = this.frames.splice(idx, 1)[0]!;
      return Promise.resolve(hit as Extract<ServerFrame, { type: T }>);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for WS frame ${type}`)), 3_000);
      timer.unref?.();
      this.waiters.push({
        pred: (f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>),
        resolve: (f) => {
          clearTimeout(timer);
          resolve(f as Extract<ServerFrame, { type: T }>);
        },
      });
    });
  }

  sendRaw(payload: unknown): void {
    this.ws.send(JSON.stringify(payload));
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const deviceId = overrides.deviceId ?? "h1";
  const localId = overrides.localId ?? "t1";
  return {
    key: overrides.key ?? `${deviceId}/hc:${localId}`,
    deviceId,
    source: "hc",
    localId,
    harness: "claude",
    status: "idle",
    title: "Test Agent",
    where: "workspace",
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeTerminalBuffer(lines: Array<{ text: string; isWrapped?: boolean }>) {
  const nullCell = { getChars: () => "", getWidth: () => 0 };
  const rows = lines.map((entry) => {
    const chars = Array.from(entry.text);
    const cells: Array<{ ch: string; w: number }> = [];
    for (const ch of chars) {
      const wide = ch.codePointAt(0)! > 0x2e80;
      cells.push({ ch, w: wide ? 2 : 1 });
      if (wide) cells.push({ ch: "", w: 0 });
    }
    return {
      isWrapped: Boolean(entry.isWrapped),
      length: cells.length,
      getCell(x: number) {
        const c = cells[x];
        if (!c) return undefined;
        return { getChars: () => c.ch, getWidth: () => c.w };
      },
    };
  });
  return {
    length: rows.length,
    getNullCell: () => nullCell,
    getLine: (y: number) => rows[y],
  };
}

function makeStorageStub() {
  const data = new Map<string, string>();
  let setCalls = 0;
  return {
    get setCalls() {
      return setCalls;
    },
    resetCount() {
      setCalls = 0;
    },
    storage: {
      get length() {
        return data.size;
      },
      key(index: number) {
        return [...data.keys()][index] ?? null;
      },
      getItem(k: string) {
        return data.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        setCalls += 1;
        data.set(k, String(v));
      },
      removeItem(k: string) {
        data.delete(k);
      },
      clear() {
        data.clear();
      },
    } as Storage,
  };
}

// ===========================================================================
// 1. Relay CRITICAL Crash & Flood Guards
// ===========================================================================

test("W-RELAY-01: live Relay WebSocket survives hostile { toString: null } RPC id & terminal.keys without crashing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pocket-v316f-relay-"));
  const adminToken = "test-admin-token-placeholder-0123456789";
  const relay = new Relay({
    dbPath: path.join(dir, "relay.db"),
    adminToken,
    rpcTimeoutMs: 1_500,
    log: () => {},
  });
  const clients: WsFrameClient[] = [];
  try {
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    const pair = async (kind: "host" | "viewer", name: string) => {
      const codeRes = await fetch(`${base}/v1/pair/codes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ kind }),
      });
      assert.equal(codeRes.status, 200);
      const { code } = (await codeRes.json()) as { code: string };
      const pairRes = await fetch(`${base}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name, kind }),
      });
      assert.equal(pairRes.status, 200);
      return (await pairRes.json()) as { token: string; device: { id: string } };
    };

    const hostCreds = await pair("host", "host-alpha");
    const viewerCreds = await pair("viewer", "viewer-alpha");

    const host = await WsFrameClient.open(`${wsBase}/v1/ws?token=${encodeURIComponent(hostCreds.token)}`);
    clients.push(host);
    await host.next("welcome");
    await host.next("snapshot");

    // Host answers valid RPCs and rejects invalid terminal.keys cleanly.
    host.ws.on("message", (raw) => {
      const f = JSON.parse(raw.toString()) as ServerFrame;
      if (f.type === "rpc") {
        if (f.method === "host.info") {
          host.sendRaw({ type: "rpc_result", id: f.id, result: { ok: true } });
        } else if (f.method === "terminal.keys") {
          host.sendRaw({
            type: "rpc_result",
            id: f.id,
            error: { code: "bad_request", message: "keys must be strings" },
          });
        }
      }
    });

    const viewer = await WsFrameClient.open(`${wsBase}/v1/ws?token=${encodeURIComponent(viewerCreds.token)}`);
    clients.push(viewer);
    await viewer.next("welcome");
    await viewer.next("snapshot");

    // Hostile #1: non-string RPC id with null toString (previously threw TypeError in String(frame.id)).
    viewer.sendRaw({ type: "rpc", id: { toString: null }, to: "h1", method: "host.info" });
    const err1 = await viewer.next("rpc_result");
    assert.equal(err1.id, "");
    assert.equal(err1.error?.code, "bad_request");

    // Hostile #2a: terminal.keys with { toString: null } element against offline "h1" (exercises rpcSummary).
    viewer.sendRaw({
      type: "rpc",
      id: "r2",
      to: "h1",
      method: "terminal.keys",
      params: { keys: [{ toString: null }] },
    });
    const err2a = await viewer.next("rpc_result", (f) => f.id === "r2");
    assert.equal(err2a.error?.code, "offline");

    // Hostile #2b: terminal.keys with { toString: null } element against ONLINE host (exercises full RPC + audit path).
    viewer.sendRaw({
      type: "rpc",
      id: "r2-online",
      to: hostCreds.device.id,
      method: "terminal.keys",
      params: { keys: [{ toString: null }] },
    });
    const err2b = await viewer.next("rpc_result", (f) => f.id === "r2-online");
    assert.equal(err2b.error?.code, "bad_request");

    // Hostile #3: stream_subscribe with { toString: null } id.
    viewer.sendRaw({
      type: "stream_subscribe",
      id: { toString: null },
      to: hostCreds.device.id,
      stream: "terminal",
      params: {},
    });
    const err3 = await viewer.next("stream_open");
    assert.equal(err3.id, "");
    assert.equal(err3.error?.code, "bad_request");

    // Subsequent valid ping & valid RPC on the exact same connection succeed with zero crash.
    viewer.sendRaw({ type: "ping", t: 424242 });
    const pong = await viewer.next("pong");
    assert.equal(pong.t, 424242);

    viewer.sendRaw({ type: "rpc", id: "r-valid", to: hostCreds.device.id, method: "host.info" });
    const ok = await viewer.next("rpc_result", (f) => f.id === "r-valid");
    assert.deepEqual(ok.result, { ok: true });
  } finally {
    for (const c of clients) c.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W-RELAY-02: MAX_GLOBAL_SNAPSHOT_AGENTS (4,000) and MAX_PAIR_FAIL_ENTRIES (10,000) flood caps enforced", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pocket-v316f-caps-"));
  const adminToken = "test-admin-token-placeholder-9876543210";
  const relay = new Relay({
    dbPath: path.join(dir, "relay.db"),
    adminToken,
    rpcTimeoutMs: 1_500,
    log: () => {},
  });
  const clients: WsFrameClient[] = [];
  try {
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    const pair = async (kind: "host" | "viewer", name: string) => {
      const codeRes = await fetch(`${base}/v1/pair/codes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ kind }),
      });
      const { code } = (await codeRes.json()) as { code: string };
      const pairRes = await fetch(`${base}/v1/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name, kind }),
      });
      return (await pairRes.json()) as { token: string; device: { id: string } };
    };

    // 3 hosts x 1,600 agents = 4,800 published agents -> global snapshot must cap at 4,000.
    for (let h = 0; h < 3; h += 1) {
      const creds = await pair("host", `host-cap-${h}`);
      const client = await WsFrameClient.open(`${wsBase}/v1/ws?token=${encodeURIComponent(creds.token)}`);
      clients.push(client);
      await client.next("welcome");
      await client.next("snapshot");
      const batch: Agent[] = [];
      for (let i = 0; i < 1_600; i += 1) {
        batch.push(makeAgent({ deviceId: creds.device.id, localId: `h${h}-a${i}`, title: `A-${i}` }));
      }
      client.sendRaw({ type: "agents", agents: batch });
    }

    // Connect a fresh viewer after all 3 hosts publish and verify snapshot cap.
    // Wait briefly until relay has processed all 3 host publish frames.
    const relayAgentsMap = (relay as unknown as { agents: Map<string, Agent[]> }).agents;
    const deadline = Date.now() + 2_000;
    while (relayAgentsMap.size < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(relayAgentsMap.size, 3);

    const viewerCreds = await pair("viewer", "viewer-cap");
    const viewer = await WsFrameClient.open(`${wsBase}/v1/ws?token=${encodeURIComponent(viewerCreds.token)}`);
    clients.push(viewer);
    await viewer.next("welcome");
    const snap = await viewer.next("snapshot");
    assert.equal(snap.agents.length, 4_000, "global snapshot must enforce MAX_GLOBAL_SNAPSHOT_AGENTS = 4,000");

    // Verify MAX_PAIR_FAIL_ENTRIES = 10,000 FIFO cap under distinct-client failure flood.
    const relayInternal = relay as unknown as {
      pairFailed: (ip: string) => void;
      pairFails: Map<string, { n: number; since: number }>;
    };
    for (let i = 0; i < 10_500; i += 1) {
      relayInternal.pairFailed(`client-flood-${i}`);
    }
    assert.equal(relayInternal.pairFails.size, 10_000, "pairFails map must cap at MAX_PAIR_FAIL_ENTRIES = 10,000");
    assert.equal(relayInternal.pairFails.has("client-flood-0"), false, "oldest entry must be evicted");
    assert.equal(relayInternal.pairFails.has("client-flood-10499"), true, "newest entry must be retained");
  } finally {
    for (const c of clients) c.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Protocol UTF-8 Multi-Chunk Streaming, Prototype Pollution & Perf
// ===========================================================================

test("W-PROTO-01: createRotatingUtf8StreamDecoder(4) decodes '孵d🔥!' split into 1-byte chunks with zero dropped lead bytes", () => {
  const sample = "孵d🔥!";
  const bytes = utf8Encode(sample);
  assert.deepEqual(Array.from(bytes.slice(4, 8)), [0xf0, 0x9f, 0x94, 0xa5]);

  const dec = createRotatingUtf8StreamDecoder(4);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += dec.decode(bytes.subarray(i, i + 1));
  }
  assert.equal(out, sample);
  assert.equal(out.includes("\uFFFD"), false);

  // Extended multi-byte rotation torture: 60 mixed CJK + 4-byte emoji chars at 1-byte chunks.
  const longText = "孵d🔥!中文🚀边界🧪测试".repeat(8);
  const longBytes = utf8Encode(longText);
  const dec3 = createRotatingUtf8StreamDecoder(3);
  let longOut = "";
  for (let i = 0; i < longBytes.length; i += 1) {
    longOut += dec3.decode(longBytes.subarray(i, i + 1));
  }
  assert.equal(longOut, longText);
});

test("W-PROTO-02: withConfigValue never pollutes Object.prototype on __proto__ / constructor / prototype keys", () => {
  const r1 = withConfigValue({}, "__proto__.polluted", true as unknown as string);
  const r2 = withConfigValue({}, "constructor.prototype", "evil");
  const r3 = withConfigValue({}, "prototype.polluted", true as unknown as string);
  const r4 = withConfigValue(
    JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"relay":{}}'),
    "__proto__.polluted",
    true as unknown as string,
  );

  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"), false);
  assert.equal(Object.hasOwn(r1, "__proto__"), false);
  assert.equal(Object.hasOwn(r2, "constructor"), false);
  assert.equal(Object.hasOwn(r3, "prototype"), false);
  assert.equal(Object.hasOwn(r4, "__proto__"), false);
  assert.equal(Object.hasOwn(r4, "constructor"), false);
  assert.equal(getConfigValue({} as never, "__proto__.polluted"), undefined);
  assert.equal(getConfigValue({} as never, "constructor.prototype"), undefined);
});

test("W-PROTO-03: TodoProjection OMP items+empty list, array done, parallel Claude TaskCreate reverse-id, & DSH same-pos ordering", () => {
  // 1) OMP init with items + empty list:[] preserves ["A","B"], and done with task:["A","B"] completes both.
  const omp = new TodoProjection("sess-omp", "omp");
  assert.equal(
    omp.observe({
      id: "omp-1",
      session: "sess-omp",
      ts: 1_000,
      pos: "10",
      kind: "tool_call",
      call_id: "c-omp-1",
      name: "todo",
      input: JSON.stringify({ op: "init", items: ["A", "B"], list: [] }),
    }),
    true,
  );
  assert.deepEqual(
    omp.list?.items.map((i) => i.content),
    ["A", "B"],
  );
  assert.equal(
    omp.observe({
      id: "omp-2",
      session: "sess-omp",
      ts: 1_001,
      pos: "11",
      kind: "tool_call",
      call_id: "c-omp-2",
      name: "todo",
      input: JSON.stringify({ op: "done", task: ["A", "B"] }),
    }),
    true,
  );
  assert.deepEqual(
    omp.list?.items.map((i) => i.status),
    ["completed", "completed"],
  );
  assert.equal(omp.list?.summary.completed, 2);

  // 2) Parallel Claude TaskCreate tool_result sharing same pos with r2.id < r1.id accepts BOTH tasks.
  const claude = new TodoProjection("sess-claude", "claude");
  assert.equal(
    claude.observe({
      id: "tc-1",
      session: "sess-claude",
      ts: 2_000,
      pos: "100",
      kind: "tool_call",
      call_id: "call-1",
      name: "TaskCreate",
      input: { subject: "Task Alpha" },
    }),
    false,
  );
  assert.equal(
    claude.observe({
      id: "tc-2",
      session: "sess-claude",
      ts: 2_000,
      pos: "100",
      kind: "tool_call",
      call_id: "call-2",
      name: "TaskCreate",
      input: { subject: "Task Beta" },
    }),
    false,
  );
  assert.equal(
    claude.observe({
      id: "zzz-res-1",
      session: "sess-claude",
      ts: 2_001,
      pos: "101",
      kind: "tool_result",
      call_id: "call-1",
      output: "Task #1 created",
      is_error: false,
    }),
    true,
  );
  assert.equal(
    claude.observe({
      id: "aaa-res-2", // lexicographically smaller than "zzz-res-1" at identical pos & ts!
      session: "sess-claude",
      ts: 2_001,
      pos: "101",
      kind: "tool_result",
      call_id: "call-2",
      output: "Task #2 created",
      is_error: false,
    }),
    true,
  );
  assert.deepEqual(
    claude.list?.items.map((i) => ({ id: i.id, content: i.content })),
    [
      { id: "1", content: "Task Alpha" },
      { id: "2", content: "Task Beta" },
    ],
  );

  // 3) DSH tool_result(ts=1001) -> tool_call(ts=1005) sharing same pos accepts the later tool_call.
  const dsh = new TodoProjection("sess-dsh", "dsh");
  dsh.observe({
    id: "dsh-tc-1",
    session: "sess-dsh",
    ts: 1_000,
    pos: "200",
    kind: "tool_call",
    call_id: "dsh-c1",
    name: "TaskCreate",
    input: { subject: "Initial Step" },
  });
  assert.equal(
    dsh.observe({
      id: "dsh-tr-1",
      session: "sess-dsh",
      ts: 1_001,
      pos: "200",
      kind: "tool_result",
      call_id: "dsh-c1",
      output: "Task #1 created",
      is_error: false,
    }),
    true,
  );
  assert.equal(
    dsh.observe({
      id: "dsh-tc-2",
      session: "sess-dsh",
      ts: 1_005,
      pos: "200",
      kind: "tool_call",
      call_id: "dsh-c2",
      name: "TodoWrite",
      input: {
        todos: [
          { id: "1", content: "Initial Step", status: "completed" },
          { id: "2", content: "Follow-up Step", status: "in_progress" },
        ],
      },
    }),
    true,
  );
  assert.equal(dsh.list?.items.length, 2);
  assert.equal(dsh.list?.items[1]?.content, "Follow-up Step");
});

test("W-PROTO-04: TodoProjection skips JSON.parse on 5,000 non-todo tool_calls (<50ms) and modelsMeta catalog index stays sub-50ms", () => {
  const proj = new TodoProjection("sess-perf", "claude");
  const payload = JSON.stringify({ command: "echo " + "a".repeat(256), timeout: 5_000 });
  const events: ConvEvent[] = [];
  for (let i = 0; i < 5_000; i += 1) {
    events.push({
      id: `nt-${i}`,
      session: "sess-perf",
      ts: 10_000 + i,
      pos: String(i + 1),
      kind: "tool_call",
      call_id: `call-nt-${i}`,
      name: i % 3 === 0 ? "Bash" : i % 3 === 1 ? "Read" : "Grep",
      input: payload,
    });
  }

  const origParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls += 1;
    return origParse(...args);
  }) as typeof JSON.parse;

  const t0 = performance.now();
  try {
    for (let i = 0; i < events.length; i += 1) {
      assert.equal(proj.observe(events[i]!), false);
    }
  } finally {
    JSON.parse = origParse;
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(parseCalls, 0, "non-todo tool_calls must skip JSON.parse completely");
  assert.ok(elapsedMs < 50, `expected 5,000 non-todo tool_calls < 50ms, got ${elapsedMs.toFixed(2)}ms`);

  // Verify modelsMeta WeakMap catalog index across 500 parses against a 1,000-model catalog.
  const catalog: AgentModelOption[] = [];
  for (let i = 0; i < 1_000; i += 1) {
    catalog.push({
      id: `prov-${i % 10}/model-family-${i}`,
      label: `Model Family ${i}`,
      provider: `prov-${i % 10}`,
    });
  }
  catalog.push({
    id: "custom-prov/gemini-4-argon",
    label: "Gemini 4 Argon",
    provider: "custom-prov",
  });
  const screen = "╰──────────────────────────╯\nπ > gemini-4-argon · high · 42%";
  const m0 = performance.now();
  let lastParsed: { currentModel?: string; currentThinking?: string } = {};
  for (let i = 0; i < 500; i += 1) {
    lastParsed = parseTerminalModelAndThinking("omp", screen, catalog);
  }
  const modelElapsedMs = performance.now() - m0;
  assert.equal(lastParsed.currentModel, "custom-prov/gemini-4-argon");
  assert.equal(lastParsed.currentThinking, "high");
  assert.ok(modelElapsedMs < 50, `expected 500 indexed catalog parses < 50ms, got ${modelElapsedMs.toFixed(2)}ms`);
});

// ===========================================================================
// 3. Desktop/Mobile Sync, Direct & Scale Caps
// ===========================================================================

test("W-SYNC-01: shallowEqualAgent detects exitedToShell, sessionClearedAt, preview, deviceId, localId with identical updatedAt", () => {
  const base = makeAgent({
    deviceId: "h1",
    localId: "t1",
    preview: "initial preview",
    sessionClearedAt: 1_000,
    exitedToShell: false,
    updatedAt: 1_700_000_000_000,
  });

  assert.equal(shallowEqualAgent(base, { ...base }), true);
  assert.equal(shallowEqualAgent(base, { ...base, exitedToShell: true }), false);
  assert.equal(shallowEqualAgent(base, { ...base, sessionClearedAt: 2_000 }), false);
  assert.equal(shallowEqualAgent(base, { ...base, preview: "updated preview" }), false);
  assert.equal(shallowEqualAgent(base, { ...base, deviceId: "h2" }), false);
  assert.equal(shallowEqualAgent(base, { ...base, localId: "t2" }), false);

  // Source parity guard: mobile relay shallowEqualAgent tracks the same lifecycle & runtime fields.
  const mobileRelaySrc = readFileSync(path.resolve(REPO_ROOT, "apps/mobile/src/lib/relay.ts"), "utf8");
  for (const field of ["exitedToShell", "sessionClearedAt", "preview", "deviceId", "localId", "runtimeRevision"]) {
    assert.ok(
      mobileRelaySrc.includes(`a.${field} !== b.${field}`),
      `mobile shallowEqualAgent must compare ${field}`,
    );
  }
});

test("W-SCALE-01: splitTree caps 500 alternating splits at 16 leaves / depth 6 and safely parses 2,000-depth corrupt tree", () => {
  let root = {
    type: "leaf" as const,
    id: "p0",
    weight: 1,
    content: { kind: "agent" as const, agentKey: "h1/hc:a0", mode: "chat" as const },
  };
  const dirs = ["right", "down", "left", "up"] as const;
  let targetId = "p0";

  for (let i = 1; i <= 500; i += 1) {
    const newId = `p${i}`;
    root = insertSplitLeaf(root, targetId, dirs[i % dirs.length]!, {
      type: "leaf",
      id: newId,
      weight: 1,
      content: { kind: "agent", agentKey: `h1/hc:a${i}`, mode: "chat" },
    });
    const leaves = listLeaves(root);
    assert.ok(leaves.length <= MAX_SPLIT_LEAVES_PER_TAB, `leaf count exceeded cap at iter ${i}: ${leaves.length}`);
    assert.ok(getSplitTreeDepth(root) <= MAX_SPLIT_DEPTH, `split depth exceeded cap at iter ${i}`);
    targetId = leaves[leaves.length - 1]!.id;
  }
  assert.equal(MAX_SPLIT_LEAVES_PER_TAB, 16);
  assert.equal(MAX_SPLIT_DEPTH, 6);
  assert.equal(listLeaves(root).length, MAX_SPLIT_LEAVES_PER_TAB);
  assert.ok(getSplitTreeDepth(root) <= MAX_SPLIT_DEPTH);

  // Build a 2,000-depth corrupt persisted split tree (would throw RangeError without depth guard).
  let deep: Record<string, unknown> = {
    type: "leaf",
    id: "leaf-deep",
    weight: 1,
    content: { kind: "agent", agentKey: "h1/hc:deep" },
  };
  for (let d = 0; d < 2_000; d += 1) {
    deep = {
      type: "split",
      id: `s-${d}`,
      axis: d % 2 === 0 ? "row" : "column",
      weight: 1,
      children: [deep],
    };
  }
  assert.doesNotThrow(() => {
    const parsed = parsePersistedSplitState({ root: deep, focusedPaneId: "leaf-deep" });
    assert.equal(parsed, undefined);
  });

  // Corrupt 2,000-depth sibling next to two valid shallow leaves parses safely and retains both valid leaves.
  const mixed = {
    type: "split",
    id: "s-root",
    axis: "row",
    weight: 1,
    children: [
      {
        type: "leaf",
        id: "leaf-ok-1",
        weight: 1,
        content: { kind: "agent", agentKey: "h1/hc:ok-1" },
      },
      {
        type: "leaf",
        id: "leaf-ok-2",
        weight: 1,
        content: { kind: "agent", agentKey: "h1/hc:ok-2" },
      },
      deep,
    ],
  };
  const parsedMixed = parsePersistedSplitState({ root: mixed, focusedPaneId: "leaf-ok-1" });
  assert.ok(parsedMixed);
  assert.deepEqual(
    listLeaves(parsedMixed.root).map((l) => l.id),
    ["leaf-ok-1", "leaf-ok-2"],
  );
});

test("W-SCALE-02: shellStore opening 260 tabs caps tabs.length <= MAX_OPEN_TABS (200) while preserving active tab", () => {
  const prevState = shellStore.get();
  try {
    shellStore.set({
      ...prevState,
      tabs: [],
      active: null,
      activeBySpace: {},
      navHistoryBySpace: {},
      peekReturnByTab: {},
    });
    assert.equal(MAX_OPEN_TABS, 200);

    for (let i = 0; i < 260; i += 1) {
      openAgentTab(`h1/hc:scale-tab-${i}`, "chat", {
        followSpace: false,
        lookupAgent: () => undefined,
        spacesMap: {},
      });
    }

    const after = shellStore.get();
    assert.ok(after.tabs.length <= MAX_OPEN_TABS, `expected <= ${MAX_OPEN_TABS} tabs, got ${after.tabs.length}`);
    assert.equal(after.tabs.length, MAX_OPEN_TABS);
    assert.ok(after.active, "active tab must be preserved");
    const activeTab = after.tabs.find((t) => t.id === after.active);
    assert.ok(activeTab, "active tab id must exist inside capped tabs list");
    assert.equal(activeTab.kind === "agent" ? activeTab.agentKey : "", "h1/hc:scale-tab-259");
  } finally {
    shellStore.set(prevState);
  }
});

test("W-SCALE-03: terminalWebglPool 200 LRU evictions leave zero leaked idle decay timers", () => {
  resetWebglPoolForTest();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const liveDecayTimers = new Set<ReturnType<typeof setTimeout>>();

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = origSetTimeout(fn, delay, ...args);
    if (typeof delay === "number" && delay >= 1_000) {
      liveDecayTimers.add(handle);
    }
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    liveDecayTimers.delete(handle);
    return origClearTimeout(handle);
  }) as typeof clearTimeout;

  try {
    let prevKey: symbol | null = null;
    const totalRounds = MAX_WEBGL_POOL + 205;
    for (let i = 0; i < totalRounds; i += 1) {
      const key = Symbol(`term-${i}`);
      const ok = acquireWebglSlot(key, () => {});
      assert.equal(ok, true);
      if (prevKey) {
        markWebglSlotInactive(prevKey);
      }
      prevKey = key;
      assert.ok(
        liveDecayTimers.size <= MAX_WEBGL_POOL,
        `decay timers must never exceed pool size ${MAX_WEBGL_POOL}, got ${liveDecayTimers.size} at round ${i}`,
      );
    }

    // Releasing all inactive warm slots + final active slot leaves zero live decay timers.
    releaseInactiveWebglOnHide();
    if (prevKey) releaseWebglSlot(prevKey);
    assert.equal(liveDecayTimers.size, 0, "zero leaked decay timers allowed after 200+ LRU evictions");
  } finally {
    resetWebglPoolForTest();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("W-SCALE-04: uiTelemetry FocusFlipTracker handles 20,000 flips in <50ms with O(1) bounded ring", () => {
  const tracker = new FocusFlipTracker();
  const baseTs = 1_700_000_000_000;
  let warns = 0;

  const t0 = performance.now();
  for (let i = 0; i < 20_000; i += 1) {
    if (tracker.recordBlurOrFlip(baseTs + i)) warns += 1;
  }
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 50, `expected 20,000 FocusFlipTracker flips < 50ms, got ${elapsedMs.toFixed(2)}ms`);
  assert.ok(warns >= 3, "must still trigger throttled warnings across 20s span");
  assert.ok(tracker.recentCount(baseTs + 19_999) <= 1_024, "ring buffer must stay bounded <= 1,024");
  assert.equal(tracker.recentCount(baseTs + 30_000), 0, "expired entries must prune cleanly");
});

test("W-SCALE-05: spaceSync buildHostSpaces handles 130,000 agents in one space with zero stack overflow", () => {
  const hostId = "h-mega";
  const count = 130_000;
  const agents = new Array<Agent>(count);
  const baseTs = 1_700_000_000_000;
  for (let i = 0; i < count; i += 1) {
    agents[i] = {
      key: `${hostId}/hc:a${i}`,
      deviceId: hostId,
      source: "hc",
      localId: `a${i}`,
      harness: "claude",
      status: i === 42 || i === 99_999 ? "blocked" : "idle",
      title: `A${i}`,
      where: "mega-space",
      updatedAt: baseTs + i,
    };
  }
  const devices: Record<string, Device> = {
    [hostId]: { id: hostId, name: "Mega Host", kind: "host", online: true },
  };

  // Named space path
  const named = buildHostSpaces(hostId, [{ id: "sp-mega", name: "mega-space" }], agents, devices);
  assert.equal(named.length, 1);
  assert.equal(named[0]!.count, count);
  assert.equal(named[0]!.blocked, 2);
  assert.equal(named[0]!.best, "blocked");
  assert.equal(named[0]!.latest, baseTs + count - 1);

  // Orphan space path (also previously used Math.max(...list.map(lastChange)))
  const orphan = buildHostSpaces(hostId, [], agents, devices);
  assert.equal(orphan.length, 1);
  assert.equal(orphan[0]!.count, count);
  assert.equal(orphan[0]!.latest, baseTs + count - 1);
});

test("W-SCALE-06: browserSpaces & store coalesce 1,000 rapid toggles into <=5 localStorage writes (+ palette/dock/sidebar caps)", () => {
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const stub = makeStorageStub();
  const sessStub = makeStorageStub();
  Object.defineProperty(globalThis, "localStorage", { value: stub.storage, configurable: true, writable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: sessStub.storage, configurable: true, writable: true });

  try {
    flushBrowserSpacesPersistNow();
    flushSettingsPersistenceNow();
    resetFloatingDockForTest();

    // 1) browserSpaces.ts: 1,000 rapid space toggles coalesce to <= 5 localStorage.setItem writes.
    const spA = createUserBrowserSpace("Space A");
    const spB = createUserBrowserSpace("Space B");
    flushBrowserSpacesPersistNow();
    stub.resetCount();

    for (let i = 0; i < 1_000; i += 1) {
      selectBrowserSpace(i % 2 === 0 ? spA.id : spB.id);
    }
    const browserSyncWrites = stub.setCalls;
    flushBrowserSpacesPersistNow();
    assert.ok(browserSyncWrites <= 5, `expected <= 5 sync writes for 1,000 browserSpace toggles, got ${browserSyncWrites}`);
    assert.ok(stub.setCalls <= 5, `expected <= 5 total writes after flush, got ${stub.setCalls}`);

    // 2) store.ts: 1,000 rapid setting toggles coalesce to <= 5 localStorage.setItem writes.
    stub.resetCount();
    const initialShowShells = settingsStore.get().showShells;
    for (let i = 0; i < 1_000; i += 1) {
      updateSettings({ showShells: i % 2 === 0 });
    }
    const storeSyncWrites = stub.setCalls;
    flushSettingsPersistenceNow();
    assert.ok(storeSyncWrites <= 5, `expected <= 5 sync writes for 1,000 store toggles, got ${storeSyncWrites}`);
    assert.ok(stub.setCalls <= 5, `expected <= 5 total store writes after flush, got ${stub.setCalls}`);
    updateSettings({ showShells: initialShowShells });
    flushSettingsPersistenceNow();

    // 3) floatingDock.ts: LRU cap (MAX_DOCK_AGENT_ENTRIES = 128) + coalesced sessionStorage writes.
    sessStub.resetCount();
    for (let i = 0; i < 300; i += 1) {
      setAgentFloatingTucked(`h1/hc:dock-${i}`, i % 2 === 0);
    }
    flushFloatingDockPersistNow();
    assert.ok(
      Object.keys(floatingDockStore.get().tuckedByAgent).length <= MAX_DOCK_AGENT_ENTRIES,
      "floatingDock tuckedByAgent must enforce MAX_DOCK_AGENT_ENTRIES = 128",
    );
    assert.ok(sessStub.setCalls <= 10, `floatingDock should coalesce rapid writes, got ${sessStub.setCalls}`);

    // 4) paletteAgents.ts: rankPaletteItems stays capped at MAX_PALETTE_RESULTS (200) on 2,000 items.
    const palettePool = Array.from({ length: 2_000 }, (_, i) => ({
      id: `item-${i}`,
      kind: "agent" as const,
      group: "工作",
      label: `Agent Worker ${i}`,
      hint: `workspace-${i % 10}`,
    }));
    const ranked = rankPaletteItems(palettePool, "jump", "agent");
    assert.equal(ranked.length, MAX_PALETTE_RESULTS);

    // 5) sidebarTopology.ts: buildSidebarAgentSections handles multi-host agent lists via loop push cleanly.
    const devs: Record<string, Device> = {
      h1: { id: "h1", name: "Host One", kind: "host", online: true },
      h2: { id: "h2", name: "Host Two", kind: "host", online: true },
    };
    const sideAgents = Array.from({ length: 400 }, (_, i) =>
      makeAgent({ deviceId: i % 2 === 0 ? "h1" : "h2", localId: `s-${i}`, where: "proj" }),
    );
    const sections = buildSidebarAgentSections({
      agents: sideAgents,
      devices: devs,
      grouping: "status",
      topology: { bySpace: new Map(), byAgent: new Map(), tabSpaceById: new Map() },
    });
    const totalItems = sections.reduce((sum, sec) => sum + sec.items.length, 0);
    assert.equal(totalItems, 400);
  } finally {
    flushBrowserSpacesPersistNow();
    flushSettingsPersistenceNow();
    resetFloatingDockForTest();
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevSessionStorage) Object.defineProperty(globalThis, "sessionStorage", prevSessionStorage);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
  }
});

test("W-SYNC-02: assistant acquireAssistantWatch ref-counting and idempotent release", () => {
  const prevState = assistantStore.get();
  try {
    assistantStore.set({ ...prevState, unread: 0, items: [] });
    assert.equal(getAssistantWatchRefCount(), 0);
    assert.equal(isAssistantWatching(), false);

    const releaseA = acquireAssistantWatch();
    const releaseB = acquireAssistantWatch();
    assert.equal(getAssistantWatchRefCount(), 2);
    assert.equal(isAssistantWatching(), true);

    // Calling releaseA multiple times must be strictly idempotent and not drop releaseB's lease.
    releaseA();
    releaseA();
    releaseA();
    assert.equal(getAssistantWatchRefCount(), 1);
    assert.equal(isAssistantWatching(), true);

    // While watched, incoming notice does not increment unread.
    upsertAssistantItem({ id: "n-watched", role: "notice", text: "watched notice", ts: 1_000 });
    assert.equal(assistantStore.get().unread, 0);

    // Releasing B twice drops refCount cleanly to 0 without underflow.
    releaseB();
    releaseB();
    assert.equal(getAssistantWatchRefCount(), 0);
    assert.equal(isAssistantWatching(), false);

    // Unwatched notice increments unread; acquiring watch clears unread.
    upsertAssistantItem({ id: "n-unwatched", role: "notice", text: "unwatched notice", ts: 2_000 });
    assert.equal(assistantStore.get().unread, 1);

    const releaseC = acquireAssistantWatch();
    assert.equal(assistantStore.get().unread, 0);
    releaseC();
    assert.equal(getAssistantWatchRefCount(), 0);
  } finally {
    assistantStore.set(prevState);
  }
});

// ===========================================================================
// 4. Unified Cmd+F & Chat Search
// ===========================================================================

test("W-CMDF-01: buildSafeSearchMatcher supports caseSensitive, wholeWord, regex, and safely rejects invalid/overlong regexes", () => {
  const ci = buildSafeSearchMatcher("Alpha", { caseSensitive: false });
  assert.ok(ci.regex);
  assert.equal("alpha ALPHA".match(ci.regex)?.length, 2);

  const cs = buildSafeSearchMatcher("Alpha", { caseSensitive: true });
  assert.ok(cs.regex);
  assert.equal("alpha Alpha ALPHA".match(cs.regex)?.length, 1);

  const ww = buildSafeSearchMatcher("cat", { wholeWord: true });
  assert.ok(ww.regex);
  assert.equal("cat scatter _cat cat!".match(ww.regex)?.length, 2);

  const rx = buildSafeSearchMatcher("err-\\d+", { regex: true });
  assert.ok(rx.regex);
  assert.deepEqual("err-12 err-abc err-99".match(rx.regex), ["err-12", "err-99"]);

  const bad = buildSafeSearchMatcher("[unclosed(", { regex: true });
  assert.equal(bad.regex, null);
  assert.ok(typeof bad.error === "string" && bad.error.length > 0);

  const overlong = buildSafeSearchMatcher("a".repeat(MAX_SAFE_REGEX_PATTERN_CHARS + 1), { regex: true });
  assert.equal(overlong.regex, null);
  assert.ok(typeof overlong.error === "string" && overlong.error.length > 0);
});

test("W-CMDF-02: searchChatEvents searches all event kinds, resolveInitialChatMatchIndex targets eventId, & 5,000 events <50ms", () => {
  const sampleEvents: ConvEvent[] = [
    { id: "e-user", session: "s1", ts: 1, kind: "user_message", text: "Check TokenNeedle in prompt" },
    { id: "e-reason", session: "s1", ts: 2, kind: "reasoning", text: "Thinking about TokenNeedle carefully" },
    {
      id: "e-call",
      session: "s1",
      ts: 3,
      kind: "tool_call",
      call_id: "c1",
      name: "Search",
      input: { query: "TokenNeedle", limit: 10 },
    },
    { id: "e-res", session: "s1", ts: 4, kind: "tool_result", call_id: "c1", output: "Found TokenNeedle at line 7" },
    { id: "e-sys", session: "s1", ts: 5, kind: "system", subtype: "notice", text: "System TokenNeedle event" },
    { id: "e-asst", session: "s1", ts: 6, kind: "assistant_message", text: "Done with TokenNeedle." },
  ];

  const res = searchChatEvents(sampleEvents, "tokenneedle");
  assert.equal(res.error, undefined);
  assert.equal(res.matches.length, 6);
  assert.deepEqual(
    res.matches.map((m) => m.field),
    ["text", "reasoning", "tool_input", "tool_output", "system", "text"],
  );
  assert.equal(resolveInitialChatMatchIndex(res.matches, "e-res"), 3);
  assert.equal(resolveInitialChatMatchIndex(res.matches, "nonexistent"), 0);
  assert.equal(resolveInitialChatMatchIndex(res.matches), 0);

  // 5,000-event search latency benchmark (<50ms).
  const bulk: ConvEvent[] = [];
  for (let i = 0; i < 5_000; i += 1) {
    bulk.push({
      id: `bulk-${i}`,
      session: "s-bulk",
      ts: 1_000 + i,
      kind: i % 2 === 0 ? "assistant_message" : "tool_result",
      ...(i % 2 === 0
        ? { text: i % 100 === 0 ? `Milestone needle-${i} verified cleanly` : `Regular transcript log entry ${i}` }
        : { call_id: `c-${i}`, output: `Command output line ${i} ok` }),
    } as ConvEvent);
  }

  const t0 = performance.now();
  const bulkRes = searchChatEvents(bulk, "needle-");
  const elapsedMs = performance.now() - t0;

  assert.equal(bulkRes.matches.length, 50);
  assert.ok(bulkRes.matches.length <= DEFAULT_CHAT_SEARCH_MAX_MATCHES);
  assert.ok(elapsedMs < 50, `expected 5,000-event searchChatEvents < 50ms, got ${elapsedMs.toFixed(2)}ms`);
});

test("W-CMDF-03: searchTerminalBuffer honors caseSensitive, wholeWord, regex while preserving exact default behavior", () => {
  const buf = makeTerminalBuffer([
    { text: "Error in module and error in" },
    { text: " wrapped err-42 errorCode", isWrapped: true },
    { text: "second Error line err-7" },
  ]);

  // Default behavior: case-insensitive substring across soft-wrapped paragraph.
  const defHits = searchTerminalBuffer(buf, "error", 40);
  assert.equal(defHits.length, 4);
  assert.deepEqual(defHits[0], { row0: 0, col0: 0, length: 5 });

  // caseSensitive: only capitalized "Error"
  const csHits = searchTerminalBuffer(buf, "Error", 40, { caseSensitive: true });
  assert.equal(csHits.length, 2);
  assert.deepEqual(
    csHits.map((m) => ({ row0: m.row0, col0: m.col0 })),
    [
      { row0: 0, col0: 0 },
      { row0: 2, col0: 7 },
    ],
  );

  // wholeWord: excludes "errorCode"
  const wwHits = searchTerminalBuffer(buf, "error", 40, { wholeWord: true });
  assert.equal(wwHits.length, 3);

  // regex: matches err-42 and err-7, and returns [] safely on malformed regex
  const rxHits = searchTerminalBuffer(buf, "err-\\d+", 40, { regex: true });
  assert.equal(rxHits.length, 2);
  assert.deepEqual(searchTerminalBuffer(buf, "[invalid", 40, { regex: true }), []);
});

test("W-CMDF-04: registerActivePaneFind, isAnyPaneFindOpen, and setPendingChatJump / consumePendingChatJump lifecycle", () => {
  clearPaneFindStateForTest();
  try {
    assert.equal(isAnyPaneFindOpen(), false);

    const unregChat = registerActivePaneFind("chat");
    const unregTerm = registerActivePaneFind("term");
    assert.equal(isAnyPaneFindOpen(), true);

    // Idempotent unregister for "chat" keeps "term" active.
    unregChat();
    unregChat();
    assert.equal(isAnyPaneFindOpen(), true);

    unregTerm();
    unregTerm();
    assert.equal(isAnyPaneFindOpen(), false);

    // One-shot pending chat jump handoff.
    setPendingChatJump("h1/hc:a1", { query: "needle", eventId: "ev-42" });
    assert.deepEqual(consumePendingChatJump("h1/hc:a1"), { query: "needle", eventId: "ev-42" });
    assert.equal(consumePendingChatJump("h1/hc:a1"), null);

    // Bounded LRU eviction (>32 keys drops oldest while keeping newest).
    for (let i = 0; i < 40; i += 1) {
      setPendingChatJump(`h1/hc:j-${i}`, { query: `q-${i}` });
    }
    assert.equal(consumePendingChatJump("h1/hc:j-0"), null);
    assert.deepEqual(consumePendingChatJump("h1/hc:j-39"), { query: "q-39" });
  } finally {
    clearPaneFindStateForTest();
  }
});

// ===========================================================================
// 5. Hostd HC & SessionHints
// ===========================================================================

test("W-HOSTD-01: HcAdapter.setAll resets turn & stale herdr.seen on foreground.pid change even if new PID arrives working with turn: undefined", () => {
  const hc = new HcAdapter("nonexistent-hc-bin-for-unit-test");
  const setAll = (hc as unknown as { setAll: (list: unknown[]) => void }).setAll.bind(hc);

  // Old agent PID 2001 finished turn 7 and user saw turn 7 -> idle.
  setAll([
    {
      address: "term-1",
      pid: 1000,
      created_ms: 100,
      foreground: { pid: 2001, argv: ["claude"] },
      status: { app: "claude", state: "done" },
      turn: 7,
      labels: { "herdr.seen": "7" },
    },
  ]);
  assert.equal(HcAdapter.status(hc.terminals.get("term-1")!), "idle");

  // New agent PID 2002 launches inside the same terminal (same root pid & app) and is first
  // sampled while working with `turn: undefined` and stale `herdr.seen: "7"`.
  setAll([
    {
      address: "term-1",
      pid: 1000,
      created_ms: 100,
      foreground: { pid: 2002, argv: ["claude"] },
      status: { app: "claude", state: "working" },
      turn: undefined,
      labels: { "herdr.seen": "7" },
    },
  ]);
  const duringWork = hc.terminals.get("term-1")!;
  assert.equal(duringWork.turn, undefined, "new foreground.pid must NOT inherit old turn=7");
  assert.equal(duringWork.labels?.["herdr.seen"], undefined, "stale herdr.seen must be stripped on PID change");

  // New agent PID 2002 completes turn 1 while herdr-core still echoes stale label `herdr.seen: "7"`.
  setAll([
    {
      address: "term-1",
      pid: 1000,
      created_ms: 100,
      foreground: { pid: 2002, argv: ["claude"] },
      status: { app: "claude", state: "done" },
      turn: 1,
      labels: { "herdr.seen": "7" },
    },
  ]);
  const afterDone = hc.terminals.get("term-1")!;
  assert.equal(afterDone.turn, 1);
  assert.equal(HcAdapter.status(afterDone), "done", "new agent turn-1 done must not be swallowed by stale herdr.seen=7");
});

test("W-HOSTD-02: isFalseAntigravityWorkingState & isFalseOmpWorkingState survive \\x1b[2K CSI erase-line sequences", () => {
  const agyIdleScreen = [
    "\x1b[2K\x1b[1GPrevious assistant reply finished.",
    "\x1b[2K────────────────────────────────────────",
    "\x1b[2K\x1b[38;5;244m> \x1b[0m",
    "\x1b[2K────────────────────────────────────────",
    "\x1b[2K  gemini-4-argon · 25% ctx · idle",
  ].join("\n");
  assert.equal(
    isFalseAntigravityWorkingState({ harness: "antigravity", status: "working", screen: agyIdleScreen }),
    true,
  );

  // Veto still fires even when spinner is wrapped in \x1b[2K.
  const agyBusyScreen = [
    "\x1b[2K⠴ Thinking… esc to interrupt",
    "\x1b[2K────────────────────────────────────────",
    "\x1b[2K> ",
    "\x1b[2K────────────────────────────────────────",
    "\x1b[2K  gemini-4-argon · 25% ctx · idle",
  ].join("\n");
  assert.equal(
    isFalseAntigravityWorkingState({ harness: "antigravity", status: "working", screen: agyBusyScreen }),
    false,
  );

  const ompIdleScreen = [
    "\x1b[2K\x1b[1GAll checks passed.",
    "\x1b[2K╰──────────────────────────────────────╯",
    "\x1b[2K\x1b[32mπ > custom/gemini-4-argon (high) · 18%\x1b[0m",
  ].join("\n");
  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "working", screen: ompIdleScreen }), true);

  const ompBusyScreen = [
    "\x1b[2K⠋ Running tests · esc to interrupt",
    "\x1b[2K╰──────────────────────────────────────╯",
    "\x1b[2Kπ > custom/gemini-4-argon (high) · 18%",
  ].join("\n");
  assert.equal(isFalseOmpWorkingState({ harness: "omp", status: "working", screen: ompBusyScreen }), false);
});

test("W-HOSTD-03: SessionHints recognizes pi FD paths, codex --model gpt-5 -C /repo resume <uuid>, and opencode -s <session>", () => {
  const codexUuid = "11111111-2222-3333-4444-555555555555";
  assert.equal(
    argvSessionId(["codex", "--model", "gpt-5", "-C", "/repo", "resume", codexUuid], "codex"),
    codexUuid,
  );
  assert.equal(
    argvSessionId(["/usr/local/bin/codex", "--model=gpt-5", "--full-auto", "-C", "/repo", "resume", codexUuid]),
    codexUuid,
  );
  assert.equal(argvSessionId(["opencode", "-s", "ses_opencode_12345"], "opencode"), "ses_opencode_12345");
  assert.equal(argvSessionId(["opencode", "-s=ses_opencode_67890"]), "ses_opencode_67890");

  // Linux /proc/<pid>/fd recognition for `pi` transcripts & session-owner locks (ignoring subagents).
  const fdTargets: Record<string, string> = {
    "/proc/4242/fd/3": "/home/dev/.pi/agent/sessions/2026-01-01T00-00-00Z_pi-sess-root0001.jsonl",
    "/proc/4242/fd/4": "/home/dev/.pi/agent/sessions/subagents/2026-01-01T00-00-01Z_pi-sub-ignored99.jsonl",
    "/proc/4243/fd/3": "/home/dev/.pi/agent/sessions/2026-01-01T00-00-00Z_pi-sess-other002.jsonl",
    "/proc/4243/fd/5": "/home/dev/.pi/run/session-owners/pi-lock-owner003.lock",
  };
  const hints = new SessionHints("/home/dev", {
    platform: "linux",
    procRoot: "/proc",
    readdirSync: (dir: string) => (dir === "/proc/4242/fd" ? ["3", "4"] : dir === "/proc/4243/fd" ? ["3", "5"] : []),
    readlinkSync: (p: string) => {
      const target = fdTargets[p];
      if (!target) throw new Error("ENOENT");
      return target;
    },
    statSync: () => ({ mtimeMs: 1_700_000_000_000 }),
  });

  assert.equal(hints.fdSession("pi", 4242), "pi-sess-root0001");
  assert.equal(hints.fdSession("pi", 4243), "pi-lock-owner003");

  // Also verify lsof parser picks up `pi` session paths cleanly.
  const lsofOut = "p5150\nf7\nn/home/dev/.pi/agent/sessions/2026-01-01T00-00-00Z_pi-darwin-sess88.jsonl\n";
  const parsed = parseLsofFdOutput(lsofOut);
  assert.equal(parsed.get(5150)?.[0]?.target.includes(".pi/agent/sessions/"), true);
});

test("W-POLISH-01: compareConvEvents DSH shared-pos causality, TodoProjection same-second s<step> tie-break, and Antigravity task.md boundary guard", () => {
  const { compareConvEvents } = protocolMod;
  const prevRes: ConvEvent = {
    id: "call_49b6:res",
    session: "dsh:s1",
    ts: 1_794_279_703_778,
    pos: "34472",
    kind: "tool_result",
    call_id: "call_49b6",
    output: "ok",
    is_error: false,
  };
  const nextCall: ConvEvent = {
    id: "call_3b91",
    session: "dsh:s1",
    ts: 1_794_279_703_779,
    pos: "34472",
    kind: "tool_call",
    call_id: "call_3b91",
    name: "edit",
    input: {},
  };
  assert.ok(compareConvEvents(prevRes, nextCall) < 0, "earlier tool_result must sort before later tool_call on same pos");
  assert.ok(compareConvEvents(nextCall, prevRes) > 0, "antisymmetry must hold for shared-pos tool_call vs tool_result");

  // Same-second cursorless Antigravity step-id tie-breaker: s47:c0 must never roll back s48:c0.
  const proj = new TodoProjection("antigravity:tie-1", "antigravity");
  const secTs = Date.parse("2026-12-10T14:07:26.000Z");
  assert.equal(
    proj.observe({
      id: "s48:c0",
      session: "antigravity:tie-1",
      ts: secTs,
      kind: "tool_call",
      call_id: "s48:0",
      name: "update_steps",
      input: { steps: [{ title: "Ship release", status: "done" }] },
    }),
    true,
  );
  assert.equal(
    proj.observe({
      id: "s47:c0",
      session: "antigravity:tie-1",
      ts: secTs,
      kind: "tool_call",
      call_id: "s47:0",
      name: "update_steps",
      input: { steps: [{ title: "Ship release", status: "in_progress" }] },
    }),
    false,
  );
  assert.equal(proj.list?.summary.completed, 1);

  // Antigravity task.md APFS sub-ms mtimeMs (.450ms) in same 1s ISO second as Turn 2 user_message (.000ms)
  // must NOT resurrect retired Turn 1 todos or clear turnBoundarySeen.
  const agy = new TodoProjection("antigravity:bndry-1", "antigravity");
  agy.observe({
    id: "s1:c0",
    session: "antigravity:bndry-1",
    ts: secTs - 1_000,
    pos: "100",
    kind: "tool_call",
    call_id: "s1:0",
    name: "update_steps",
    input: { steps: [{ title: "Turn 1 step", status: "done" }] },
  });
  agy.observe({
    id: "s2:u",
    session: "antigravity:bndry-1",
    ts: secTs,
    pos: "200",
    kind: "user_message",
    text: "Start Turn 2",
  });
  assert.equal(agy.hasTurnBoundary(), true);
  assert.equal(agy.list?.items.length, 0);
  const resurrected = agy.observe({
    id: "file:task.md",
    session: "antigravity:bndry-1",
    ts: secTs + 450,
    kind: "tool_call",
    call_id: "file:task.md",
    name: "TodoWrite",
    input: { todos: [{ id: "1", content: "Turn 1 step", status: "completed" }] },
  });
  assert.equal(resurrected, false);
  assert.equal(agy.hasTurnBoundary(), true);
  assert.equal(agy.list?.items.length, 0);
});

test("W-POLISH-02: UnifloAdapter SSE local-command coalescing shares id with HTTP coalesceLocalCommandEvents (1 card, not 2)", async () => {
  const [unifloMod, chatFoldMod] = await Promise.all([
    import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/uniflo.ts")).href),
    import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/chatFold.ts")).href),
  ]);
  const rawCmd = {
    id: "cmd1",
    session: "claude:s1",
    ts: 2_000,
    pos: "100",
    kind: "user_message",
    text: "<command-name>/cost</command-name>",
  };
  const rawOut = {
    id: "out2",
    session: "claude:s1",
    ts: 2_001,
    pos: "110",
    kind: "user_message",
    text: "<local-command-stdout>Total cost: $0.42</local-command-stdout>",
  };
  const adapter = new unifloMod.UnifloAdapter("http://127.0.0.1:0");
  const sseEvents: ConvEvent[] = [];
  adapter.onEvents("claude:s1", (ev: ConvEvent | undefined) => {
    if (ev) sseEvents.push(ev);
  });
  (adapter as unknown as { onLiveFrame: (frame: string) => void }).onLiveFrame(
    `data: ${JSON.stringify({ type: "event", event: rawCmd })}`,
  );
  (adapter as unknown as { onLiveFrame: (frame: string) => void }).onLiveFrame(
    `data: ${JSON.stringify({ type: "event", event: rawOut })}`,
  );
  const httpEvents = unifloMod.coalesceLocalCommandEvents(
    [rawCmd, rawOut].map((x) => unifloMod.toConvEvent(x)).filter(Boolean),
  );
  const merged = chatFoldMod.mergeConvEvents(sseEvents, httpEvents);
  const rows = chatFoldMod.foldConvEvents(merged, "standard");
  const cmdCards = rows.filter((r: { kind: string }) => r.kind === "command_result");
  assert.equal(cmdCards.length, 1);
  adapter.stop();
});

test("W-POLISH-03: ObservedModels preserves screen-observed model across initial undefined -> rawModel catch-up", async () => {
  const observedMod = await import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/observedModels.ts")).href);
  const observed = new observedMod.ObservedModels();
  const a0: Agent = {
    key: "dev1/hc:obs-polish",
    deviceId: "dev1",
    localId: "obs-polish",
    source: "hc",
    harness: "claude",
    programPid: 42,
    sessionKey: "claude:e1",
    status: "working",
    isShell: false,
    updatedAt: 1_000,
  };
  observed.project(a0);
  observed.observe(a0, { currentModel: "claude-sonnet-4-6", currentThinking: "xhigh" });
  const afterObs = observed.project(a0);
  assert.equal(afterObs.model, "claude-sonnet-4-6");
  assert.equal(afterObs.thinkingLevel, "xhigh");

  // Initial rawModel catch-up from previous turn must not wipe observed screen model/thinking.
  const afterCatchUp = observed.project({ ...a0, model: "claude-opus-4-6" });
  assert.equal(afterCatchUp.model, "claude-sonnet-4-6");
  assert.equal(afterCatchUp.thinkingLevel, "xhigh");

  // A genuine subsequent rawModel change still takes effect.
  const afterNewTurn = observed.project({ ...a0, model: "claude-haiku-4-5" });
  assert.equal(afterNewTurn.model, "claude-haiku-4-5");
});

test("W-POLISH-04: Desktop mid-turn optimistic send stays below Turn 1 reply and filterTerminalQueuedItems strips attachment preview suffix", async () => {
  const queueLogicMod = await import(
    pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/chatQueueLogic.ts")).href
  );
  const baseNow = 1_796_900_000_000;
  const rows = [
    { kind: "user", id: "u1", text: "分析架构", ts: baseNow - 5_000, pos: "100", attachedCount: 0, attachedLines: [] },
    { kind: "tool", id: "t1", ts: baseNow - 1_000, pos: "300", step: { id: "t1", name: "read", running: false, summary: "" } },
    { kind: "tool", id: "t2", ts: baseNow + 500, pos: "450", step: { id: "t2", name: "grep", running: false, summary: "" } },
    { kind: "assistant", id: "a1", text: "Turn 1 回复结果", ts: baseNow + 1_200, pos: "600", partial: false },
    { kind: "turn_end", id: "te1", ts: baseNow + 1_300, pos: "700" },
  ];
  const steerSend = {
    id: "out-steer",
    text: "顺便检查下内存泄漏",
    attachedCount: 0,
    ts: baseNow,
    state: "sent" as const,
    baselinePos: 300,
    baselineEventId: "t1",
    baselineRowIds: ["u1", "t1"],
    hostTs: baseNow,
  };
  const rec = queueLogicMod.reconcileOutgoingSends([steerSend], rows, "working", baseNow + 1_500);
  const inter = queueLogicMod.interleaveOptimisticSends(rows, rec.unmatched, rec.claimedRowIds);
  const steerIdx = inter.findIndex((x: { kind: string }) => x.kind === "outgoing");
  const a1Idx = inter.findIndex((x: { kind: string; row?: { id: string } }) => x.kind === "row" && x.row?.id === "a1");
  assert.ok(steerIdx > a1Idx, `expected mid-turn send (${steerIdx}) after Turn 1 reply (${a1Idx})`);

  // Preview suffix ` · 图片 ×1` must match unmatched outgoing text `"看一下"` without dual display.
  const filtered = queueLogicMod.filterTerminalQueuedItems(
    ["看一下 · 图片 ×1", "检查日志 · 附件 ×2"],
    [
      { id: "o1", text: "看一下", attachedCount: 1, ts: baseNow, state: "sent" },
      { id: "o2", text: "检查日志", attachedCount: 2, ts: baseNow, state: "sent" },
    ],
    [],
    new Set(),
    [],
  );
  assert.deepEqual(filtered, []);
});
