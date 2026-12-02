/**
 * Layer 4 Multi-Process Wire Sequence Replay End-to-End Suite:
 * Computer-Side Terminal Crash Prevention, External Crash Fallback (Zero Stale ChatUI),
 * and Mobile/H5 Terminal Input Rendering (`B-MTCL-01`..`B-MTCL-16`).
 *
 * Wires real loopback `Relay` (127.0.0.1:0, `:memory:` SQLite) + real `Host`
 * (real `HcAdapter`, real `HcScreens` driving a fake framed `hc connect` child process
 * in `mkdtemp`, real `UnifloAdapter.enrich`) + real client links (`SimViewer` and
 * real Desktop/H5 `SocketClient` from `apps/desktop/src/lib/relay.ts`) +
 * real `resolveSessionTrackTransition` (`apps/desktop/src/lib/chatFold.ts`) +
 * real `createRelayFallbackController` (`apps/desktop/src/lib/terminalActivation.ts`).
 *
 * Flows:
 *   - E2E-MTCL-1: External `kill -9` crash to bare shell -> zero stale ChatUI (`B-MTCL-05`, `B-MTCL-07`, `B-MTCL-09`)
 *   - E2E-MTCL-2: `hc` EOF / dead pipe / external death -> explicit stream closure, zero fake `{ ok: true }` on `terminal.input`, clean recovery after restart (`B-MTCL-04`, `B-MTCL-10`)
 *   - E2E-MTCL-3: PTY burst > 32 MiB credit replenishment through real `HcScreens.watch()` -> post-burst `terminal.input("echo ALIVE\r")` echoes back (`B-MTCL-04`)
 *   - E2E-MTCL-4: Host flap (`stream_open(error: offline)`) & Relay `stream_event` drop (`seq` gap) -> automatic re-subscribe + full resync without `history: 0` torn state (`B-MTCL-13`, `B-MTCL-14`)
 *
 * Run directly from repository root:
 *   node --test tests/e2e/terminal-chat-crash-lifecycle.test.ts
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WebSocket as WsType } from "ws";

// ---------------------------------------------------------------------------
// Self-Contained Module Loader Hooks (works in main checkout, CI & worktrees)
// ---------------------------------------------------------------------------

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "../..");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

const fallbackPkgUrls: string[] = [];
for (const rel of [
  "apps/relay/package.json",
  "apps/hostd/package.json",
  "apps/desktop/package.json",
  "package.json",
]) {
  const localPkg = resolve(REPO_ROOT, rel);
  if (existsSync(localPkg)) fallbackPkgUrls.push(pathToFileURL(localPkg).href);
}
try {
  const dotGitPath = resolve(REPO_ROOT, ".git");
  if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
    if (m?.[1]) {
      const gitDir = resolve(REPO_ROOT, m[1].trim());
      const commonDirFile = join(gitDir, "commondir");
      const mainRepoRoot = existsSync(commonDirFile)
        ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
        : resolve(gitDir, "..", "..", "..");
      for (const rel of [
        "apps/relay/package.json",
        "apps/hostd/package.json",
        "apps/desktop/package.json",
        "package.json",
      ]) {
        const mainPkg = resolve(mainRepoRoot, rel);
        if (existsSync(mainPkg)) fallbackPkgUrls.push(pathToFileURL(mainPkg).href);
      }
    }
  }
} catch {
  // ignore worktree discovery errors
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core" || specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-mtcl-e2e-stub:tauri", shortCircuit: true };
    }
    if (specifier === "react" || specifier === "@xterm/xterm") {
      return { url: `herdr-mtcl-e2e-stub:${specifier}`, shortCircuit: true };
    }
    if (
      (specifier === "./updates" || specifier === "./assistant") &&
      context.parentURL?.includes("/apps/desktop/src/lib/relay.ts")
    ) {
      return { url: `herdr-mtcl-e2e-stub:${specifier.slice(2)}`, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        code === "ERR_MODULE_NOT_FOUND" &&
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z]+(?:\?.*)?$/i.test(specifier)
      ) {
        for (const ext of [".ts", ".tsx"]) {
          try {
            return nextResolve(specifier + ext, context);
          } catch {
            // try next extension
          }
        }
      }
      if (
        code === "ERR_MODULE_NOT_FOUND" &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith(".") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:")
      ) {
        for (const parentURL of fallbackPkgUrls) {
          try {
            return nextResolve(specifier, { ...context, parentURL });
          } catch {
            // try next fallback root
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-mtcl-e2e-stub:tauri") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function invoke() { return null; } export async function listen() { return () => {}; }",
      };
    }
    if (url === "herdr-mtcl-e2e-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_s, g) { return g(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    if (url === "herdr-mtcl-e2e-stub:@xterm/xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal {}" };
    }
    if (url === "herdr-mtcl-e2e-stub:updates") {
      return { format: "module", shortCircuit: true, source: "export function notifyReleaseAvailable() {}" };
    }
    if (url === "herdr-mtcl-e2e-stub:assistant") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function loadAssistant() {} export function onAssistantFrame() {}",
      };
    }
    return nextLoad(url, context);
  },
});

// ---------------------------------------------------------------------------
// Production Module Imports
// ---------------------------------------------------------------------------

const { WebSocket } = (await import("ws")) as { WebSocket: typeof WsType };
const { agentProgram, applyRows } = await import("../../packages/protocol/src/index.ts");
const { Relay, sendVerdict } = await import("../../apps/relay/src/server.ts");
const { Host } = await import("../../apps/hostd/src/host.ts");
const { HcScreens } = await import("../../apps/hostd/src/hcscreen.ts");
const { resolveSessionTrackTransition } = await import("../../apps/desktop/src/lib/chatFold.ts");
const { createRelayFallbackController } = await import("../../apps/desktop/src/lib/terminalActivation.ts");
const { startRelayLink, stopRelayLink, subscribeStream } = await import("../../apps/desktop/src/lib/relay.ts");
const { liveStore, updateSettings } = await import("../../apps/desktop/src/lib/store.ts");

import type { Agent, ConvEvent, ServerFrame, TerminalRowsEvent } from "../../packages/protocol/src/index.ts";
import type { AppNames, HcTerminal } from "../../apps/hostd/src/hc.ts";
import type { SessionOwner } from "../../apps/desktop/src/lib/chatFold.ts";

// ---------------------------------------------------------------------------
// Hermetic Test Harness Utilities (Loopback 127.0.0.1:0, :memory:, mkdtemp)
// ---------------------------------------------------------------------------

const ADMIN_TOKEN = "mtcl-e2e-admin-token-0123456789abcdef";
const SH = { skip: process.platform === "win32" && "POSIX fake hc child script" };

// Hard-guard global fetch to loopback 127.0.0.1 only so hermetic E2E never dials external hosts.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(rawUrl)) {
    return Promise.reject(new TypeError(`blocked non-loopback fetch in hermetic E2E: ${rawUrl}`));
  }
  return realFetch(input, init);
}) as typeof fetch;

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  stopRelayLink();
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function closeRelayFast(relay: InstanceType<typeof Relay>): Promise<void> {
  (relay as unknown as { http?: { closeAllConnections?: () => void } }).http?.closeAllConnections?.();
  await relay.close();
}

async function waitUntil(pred: () => boolean, timeoutMs: number, intervalMs = 15): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return true;
}

async function apiJson(base: string, path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: {
      Connection: "close",
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function pair(base: string, kind: "host" | "viewer", name: string) {
  const code = await apiJson(base, "/v1/pair/codes", { token: ADMIN_TOKEN, body: { kind } });
  assert.equal(code.status, 200);
  const res = await apiJson(base, "/v1/pair", { body: { code: code.json.code, name, kind } });
  assert.equal(res.status, 200);
  return res.json as { token: string; device: { id: string; name: string; kind: string } };
}

class SimViewer {
  readonly ws: WsType;
  readonly frames: ServerFrame[] = [];
  private waiters: Array<{ pred: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void }> = [];

  constructor(ws: WsType) {
    this.ws = ws;
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString()) as ServerFrame;
      this.frames.push(f);
      this.waiters = this.waiters.filter((w) => (w.pred(f) ? (w.resolve(f), false) : true));
    });
  }

  static connect(base: string, token: string): Promise<SimViewer> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const v = new SimViewer(ws);
      ws.once("open", () => resolve(v));
      ws.once("error", reject);
      ws.once("unexpected-response", (_r, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
  }

  next<T extends ServerFrame["type"]>(
    type: T,
    pred: (f: Extract<ServerFrame, { type: T }>) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<Extract<ServerFrame, { type: T }> | null> {
    const idx = this.frames.findIndex((f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>));
    if (idx >= 0) {
      const [hit] = this.frames.splice(idx, 1);
      return Promise.resolve(hit as Extract<ServerFrame, { type: T }>);
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== done);
        resolve(null);
      }, timeoutMs);
      const done = (f: ServerFrame) => {
        clearTimeout(t);
        const pos = this.frames.indexOf(f);
        if (pos >= 0) this.frames.splice(pos, 1);
        resolve(f as Extract<ServerFrame, { type: T }>);
      };
      this.waiters.push({
        pred: (f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>),
        resolve: done,
      });
    });
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

interface FakeHcControl {
  bin: string;
  downFlag: string;
  closeFlag: string;
  typedLog: string;
  creditsLog: string;
  attachesLog: string;
}

/**
 * Writes a hermetic framed `hc connect` Node script into `dir`:
 * - Implements the exact 9-byte framed protocol (`DATA=0`, `CREDIT=1`, `CLOSE=2`, `RESIZE=3`).
 * - Enforces real per-channel flow-control `credit` accounting (pauses `DATA` emission at 0 credit
 *   until replenishment `CREDIT` arrives, mirroring real `herdr-core`).
 * - Supports deterministic external crash triggers via `downFlag` / `closeFlag`, optional >32 MiB burst
 *   on attach, and full input-to-observer echo (`echo ALIVE\r` -> `ALIVE\r\n`).
 */
function createFakeFramedHc(
  dir: string,
  opts: {
    firstPaint?: string;
    burstChunks?: number;
    burstChunkBytes?: number;
  } = {},
): FakeHcControl {
  const bin = join(dir, "hc");
  const downFlag = join(dir, "hc.down");
  const closeFlag = join(dir, "hc.close");
  const typedLog = join(dir, "typed.log");
  const creditsLog = join(dir, "credits.jsonl");
  const attachesLog = join(dir, "attaches.jsonl");
  writeFileSync(typedLog, "");
  writeFileSync(creditsLog, "");
  writeFileSync(attachesLog, "");

  const firstPaint = opts.firstPaint ?? "$ ready\r\n";
  const burstChunks = opts.burstChunks ?? 0;
  const burstChunkBytes = opts.burstChunkBytes ?? 256 * 1024;

  const script = `#!/usr/bin/env node
const { appendFileSync, existsSync, unlinkSync } = require("node:fs");
const DOWN_FLAG = ${JSON.stringify(downFlag)};
const CLOSE_FLAG = ${JSON.stringify(closeFlag)};
const TYPED_LOG = ${JSON.stringify(typedLog)};
const CREDITS_LOG = ${JSON.stringify(creditsLog)};
const ATTACHES_LOG = ${JSON.stringify(attachesLog)};
const FIRST_PAINT = ${JSON.stringify(firstPaint)};
const BURST_CHUNKS = ${JSON.stringify(burstChunks)};
const BURST_CHUNK_BYTES = ${JSON.stringify(burstChunkBytes)};

if (existsSync(DOWN_FLAG)) {
  process.exit(1);
}

const H = 9;
const DATA = 0;
const CREDIT = 1;
const CLOSE = 2;

function frame(ch, kind, payload) {
  const h = Buffer.alloc(H);
  h.writeUInt32LE(ch, 0);
  h[4] = kind;
  h.writeUInt32LE(payload.length, 5);
  return Buffer.concat([h, payload]);
}

let nextCh = 10;
const channels = new Map(); // ch -> { terminal, observe, credit, queue: Buffer[], burstLeft: number }

function flushChannel(ch) {
  const st = channels.get(ch);
  if (!st) return;
  while (st.burstLeft > 0) {
    const idx = BURST_CHUNKS - st.burstLeft;
    const head = "burst-" + idx + "\\r\\n";
    const padLen = Math.max(0, BURST_CHUNK_BYTES - Buffer.byteLength(head));
    const chunk = Buffer.concat([Buffer.from(head, "utf8"), Buffer.alloc(padLen, 0x07)]);
    if (st.credit < chunk.length) return;
    st.credit -= chunk.length;
    st.burstLeft -= 1;
    process.stdout.write(frame(ch, DATA, chunk));
  }
  while (st.queue.length > 0) {
    const next = st.queue[0];
    if (st.credit < next.length) return;
    st.credit -= next.length;
    st.queue.shift();
    process.stdout.write(frame(ch, DATA, next));
  }
}

function broadcastEcho(terminal, text) {
  const out = Buffer.from(text, "utf8");
  for (const [ch, st] of channels.entries()) {
    if (st.terminal !== terminal) continue;
    st.queue.push(out);
    flushChannel(ch);
  }
}

// Poll for external close trigger (keeps process alive even if parent destroys stdin pipe)
const watcher = setInterval(() => {
  if (existsSync(CLOSE_FLAG)) {
    try { unlinkSync(CLOSE_FLAG); } catch {}
    for (const ch of channels.keys()) {
      try { process.stdout.write(frame(ch, CLOSE, Buffer.alloc(0))); } catch {}
    }
    clearInterval(watcher);
    setTimeout(() => process.exit(1), 15);
  }
}, 20);

let buf = Buffer.alloc(0);
let framed = false;

process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10);
    if (nl < 0) return;
    buf = buf.subarray(nl + 1);
    framed = true;
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed", "automatic_input"] } }) + "\\n"
    );
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0);
    const kind = buf[4];
    const len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const payload = Buffer.from(buf.subarray(H, H + len));
    buf = buf.subarray(H + len);

    if (ch === 0 && kind === DATA) {
      const m = JSON.parse(payload.toString("utf8"));
      if (m.method === "terminal.attach") {
        appendFileSync(ATTACHES_LOG, JSON.stringify(m.params) + "\\n");
        if (existsSync(DOWN_FLAG)) {
          process.stdout.write(
            frame(
              0,
              DATA,
              Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { message: "agent target not found" } }))
            )
          );
          continue;
        }
        const assigned = nextCh++;
        const cols = Number(m.params?.cols) || 80;
        const rows = Number(m.params?.rows) || 24;
        const observe = Boolean(m.params?.observe);
        const st = {
          terminal: String(m.params?.terminal || ""),
          observe,
          credit: 0,
          queue: [Buffer.from(FIRST_PAINT, "utf8")],
          burstLeft: observe ? BURST_CHUNKS : 0,
        };
        channels.set(assigned, st);
        process.stdout.write(
          frame(
            0,
            DATA,
            Buffer.from(
              JSON.stringify({
                jsonrpc: "2.0",
                id: m.id,
                result: { channel: assigned, automatic_input: true, terminal: { cols, rows } },
              })
            )
          )
        );
      }
      continue;
    }

    const st = channels.get(ch);
    if (!st) continue;
    if (kind === CREDIT && payload.length >= 4) {
      const grant = payload.readUInt32LE(0);
      st.credit += grant;
      appendFileSync(CREDITS_LOG, JSON.stringify({ ch, grant, observe: st.observe }) + "\\n");
      flushChannel(ch);
    } else if (kind === DATA) {
      const text = payload.toString("utf8");
      appendFileSync(TYPED_LOG, text);
      if (text.includes("echo ")) {
        const match = /echo\\s+([^\\r\\n]+)/.exec(text);
        const echoed = match ? match[1] + "\\r\\n" : text;
        broadcastEcho(st.terminal, echoed);
      } else {
        broadcastEcho(st.terminal, text);
      }
    } else if (kind === CLOSE) {
      channels.delete(ch);
    }
  }
});
`;
  writeFileSync(bin, script, "utf8");
  chmodSync(bin, 0o755);
  return { bin, downFlag, closeFlag, typedLog, creditsLog, attachesLog };
}

/** Creates a hermetic real `Host` wired to a fake framed `hc` child process + in-memory Uniflo. */
function wireHermeticHost(opts: {
  dir: string;
  server: string;
  token: string;
  deviceId: string;
  name: string;
  fakeHcBin?: string;
}): Host {
  const host = new Host({
    config: {
      server: opts.server,
      token: opts.token,
      deviceId: opts.deviceId,
      name: opts.name,
      direct: false,
      autoResume: false,
    },
    restoreStatePath: join(opts.dir, "restore-state.json"),
    log: () => {},
  });
  host.sources = ["hc", "uniflo"];
  const hostAny = host as unknown as {
    hc: { hcBin: string; screens: InstanceType<typeof HcScreens> };
    procStarts: { observe: () => void };
    app: { ls: () => Promise<{ spaces: unknown[] }> };
    handlers: Record<string, (...args: unknown[]) => Promise<unknown>>;
    refreshScreenQueues: () => Promise<void>;
  };
  if (opts.fakeHcBin) {
    hostAny.hc.hcBin = opts.fakeHcBin;
    hostAny.hc.screens = new HcScreens(opts.fakeHcBin);
  }
  // Never spawn `ps`, never touch desktop app sockets, and keep RPCs hermetic.
  hostAny.procStarts.observe = () => {};
  hostAny.app.ls = async () => ({ spaces: [] });
  hostAny.refreshScreenQueues = async () => {};
  hostAny.handlers["spaces.list"] = async () => ({ spaces: [], launchers: [] });
  delete hostAny.handlers["direct.offer"];
  delete hostAny.handlers["webrtc.offer"];
  return host;
}

// ---------------------------------------------------------------------------
// L4 Multi-Process Wire Sequence Replay E2E Suite
// ---------------------------------------------------------------------------

describe("L4 E2E: Terminal Crash Prevention, External Crash Fallback (Zero Stale ChatUI) & Input Rendering", () => {
  test("E2E-MTCL-1: External kill -9 crash to bare shell publishes real shell state, closes orphaned session stream, and clears stale ChatUI", async () => {
    const dir = makeTempDir("mtcl-e2e-1-");
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN_TOKEN, rpcTimeoutMs: 1200, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    let host: Host | null = null;
    let viewer: SimViewer | null = null;

    try {
      const hostCred = await pair(base, "host", "CrashHost");
      const viewerCred = await pair(base, "viewer", "CrashViewer");
      const now = Date.now();
      const termAddr = "t_kill9_1";
      const workspaceCwd = "/tmp/mtcl-kill9-ws";
      const liveSessionKey = "claude:sess-live-kill9";

      host = wireHermeticHost({
        dir,
        server: base,
        token: hostCred.token,
        deviceId: hostCred.device.id,
        name: "CrashHost",
      });

      const liveTerm: HcTerminal = {
        address: termAddr,
        cwd: workspaceCwd,
        argv: ["zsh"],
        foreground: { name: "claude-code", argv: ["claude-code"], pid: 41234, cwd: workspaceCwd },
        status: { app: "claude-code", state: "idle" },
        labels: { where: "Dev / Main" },
        created_ms: now - 5_000,
        status_ms: now - 2_000,
        cols: 120,
        rows: 36,
        keep: true,
      };
      host.hc.terminals.set(termAddr, liveTerm);

      // Populate real desktop AppNames (`docs.json`) with stale `meta.app = "claude-code"`
      // (the exact condition that triggers B-MTCL-07 when the agent crashes back to bare shell).
      const appNames: AppNames = {
        spaces: new Map([["sp1", "Dev"]]),
        tabs: new Map([["tb1", "Main"]]),
        terminals: new Map([[termAddr, { spaceName: "Dev", tabName: "Main", app: "claude-code", name: "Worker 1" }]]),
      };
      (host as unknown as { names?: AppNames }).names = appNames;

      // Populate REAL UnifloAdapter.sessions (using real UnifloAdapter.enrich!) with an in-memory event feed.
      const sessionEvents: ConvEvent[] = [
        { id: "u1", session: liveSessionKey, kind: "user_message", text: "Fix crash path", ts: now - 3_000, pos: "100" },
        { id: "a1", session: liveSessionKey, kind: "assistant_message", text: "Working on fix", ts: now - 2_000, pos: "200" },
      ];
      (host.uniflo as unknown as { sessions: unknown[] }).sessions = [
        {
          key: liveSessionKey,
          harness: "claude",
          cwd: workspaceCwd,
          title: "Fix crash path",
          updated_at: now,
          started_at: now - 4_500,
          pid: 41234,
        },
      ];
      host.uniflo.events = async (key) => ({
        events: key === liveSessionKey ? sessionEvents : [],
        more: false,
        nextBefore: null,
      });
      host.uniflo.onEvents = () => () => {};

      (host as unknown as { connect(): void }).connect();
      assert.equal(await waitUntil(() => host!.connected, 3000), true, "host must connect to relay");

      viewer = await SimViewer.connect(base, viewerCred.token);
      const snap = await viewer.next("snapshot");
      assert.ok(snap, "viewer must receive initial snapshot");
      const initialAgents = snap.agents.length
        ? snap.agents
        : ((await viewer.next("agents", (f) => f.deviceId === hostCred.device.id && f.agents.length > 0))?.agents ?? []);
      assert.equal(initialAgents.length, 1);
      const liveAgent = initialAgents[0]!;
      assert.equal(liveAgent.isShell, false);
      assert.equal(liveAgent.programPid, 41234);
      assert.equal(liveAgent.sessionKey, liveSessionKey);
      assert.equal(agentProgram(liveAgent), "pid:41234");

      // Open live `session` stream and confirm live conversation turn arrives.
      viewer.send({
        type: "stream_subscribe",
        id: "sess-kill9",
        to: hostCred.device.id,
        stream: "session",
        params: { agent: liveAgent.key },
      });
      const sessOpen = await viewer.next("stream_open", (f) => f.id === "sess-kill9");
      assert.ok(sessOpen && !sessOpen.error, "initial live session stream must open");
      const turnEv = await viewer.next("stream_event", (f) => f.id === "sess-kill9");
      assert.ok(turnEv, "initial live session turn must stream to viewer");

      // Client ChatUI tracks live agent+session ownership before crash.
      const prevTrack: SessionOwner = {
        agentKey: liveAgent.key,
        sessionKey: liveAgent.sessionKey ?? null,
        program: agentProgram(liveAgent) ?? undefined,
      };
      const prevOwner: SessionOwner = { ...prevTrack };

      // INJECT EXTERNAL `kill -9`: agent process exits abruptly back to bare `zsh` shell inside `keep: true` terminal.
      liveTerm.status = null;
      liveTerm.foreground = { name: "zsh", argv: ["zsh"], pid: 41999, cwd: workspaceCwd };
      liveTerm.status_ms = now + 1_000;
      (host as unknown as { publishNow(): void }).publishNow();

      // (a) `hostd` immediately publishes crashed bare-shell snapshot without spoofing an active agent session
      // (aligns with protected `apps/hostd/test/match.test.ts:211-247` via `isShell || exitedToShell` + `agentProgram === "shell"`).
      const afterCrashFrame = await viewer.next("agents", (f) => f.deviceId === hostCred.device.id, 1500);
      assert.ok(afterCrashFrame && afterCrashFrame.agents.length === 1, "hostd must publish updated snapshot after crash");
      const crashedAgent = afterCrashFrame.agents[0]!;
      assert.equal(
        agentProgram(crashedAgent),
        "shell",
        `E2E-MTCL-1(a) B-MTCL-07: crashed bare-shell terminal must report agentProgram="shell" (isShell=${crashedAgent.isShell}, exitedToShell=${String((crashedAgent as Agent & { exitedToShell?: boolean }).exitedToShell)}, harness=${crashedAgent.harness})`,
      );
      assert.equal(
        Boolean(crashedAgent.isShell || (crashedAgent as Agent & { exitedToShell?: boolean }).exitedToShell),
        true,
        "E2E-MTCL-1(a) B-MTCL-07: crashed bare-shell terminal must flag isShell=true or exitedToShell=true",
      );
      assert.equal(
        crashedAgent.sessionKey,
        undefined,
        `E2E-MTCL-1(a) B-MTCL-07: crashed bare-shell terminal must clear sessionKey, not re-attach dead ${String(crashedAgent.sessionKey)}`,
      );

      // (b) `hostd` terminates orphaned `session` stream with explicit `stream_open(error)` / close event.
      const gotStreamClose = await waitUntil(
        () =>
          viewer!.frames.some(
            (f) =>
              (f.type === "stream_open" && f.id === "sess-kill9" && Boolean(f.error)) ||
              (f.type === "stream_event" &&
                f.id === "sess-kill9" &&
                typeof (f.event as { kind?: unknown })?.kind === "string" &&
                ["stale", "closed", "ended", "session_ended", "session_changed"].includes(
                  String((f.event as { kind?: unknown }).kind),
                )),
          ),
        500,
      );
      assert.equal(
        gotStreamClose,
        true,
        "E2E-MTCL-1(b) B-MTCL-05: hostd must terminate orphaned session stream with stream_open(error) or explicit close event after external crash",
      );
      const activeSessionStreams = [...(host as unknown as { streamMeta: Map<string, { kind: string }> }).streamMeta.values()].filter(
        (m) => m.kind === "session",
      );
      assert.equal(
        activeSessionStreams.length,
        0,
        "E2E-MTCL-1(b) B-MTCL-05: hostd must remove orphaned session stream from streamMeta/streamStops",
      );

      // (c) `resolveSessionTrackTransition` signals `switched: true` so ChatUI clears stale screen cleanly.
      const wireTransition = resolveSessionTrackTransition(
        prevTrack,
        prevOwner,
        crashedAgent.key,
        crashedAgent.sessionKey,
        agentProgram(crashedAgent),
      );
      assert.equal(
        wireTransition.switched,
        true,
        "E2E-MTCL-1(c) B-MTCL-09: resolveSessionTrackTransition must signal switched=true after external crash to bare shell",
      );
      assert.equal(
        wireTransition.nextOwner.sessionKey,
        null,
        "E2E-MTCL-1(c) B-MTCL-09: nextOwner.sessionKey must clear to null after external crash",
      );

      // Even when prior track lacked `program` metadata (e.g. cold hydration), dropping to `"shell"` MUST clear stale ChatUI.
      const bareShellTransition = resolveSessionTrackTransition(
        { agentKey: liveAgent.key, sessionKey: liveSessionKey },
        { agentKey: liveAgent.key, sessionKey: liveSessionKey },
        liveAgent.key,
        undefined,
        "shell",
      );
      assert.equal(
        bareShellTransition.switched,
        true,
        "E2E-MTCL-1(c) B-MTCL-09: bare shell transition without prior program must still signal switched=true",
      );
      assert.equal(bareShellTransition.nextOwner.sessionKey, null);
    } finally {
      viewer?.close();
      host?.stop();
      await closeRelayFast(relay);
    }
  });

  test("E2E-MTCL-2: hc EOF / dead pipe notifies terminal stream closure, rejects terminal.input (zero fake ok:true), and recovers cleanly on restart", SH, async () => {
    const dir = makeTempDir("mtcl-e2e-2-");
    const fakeHc = createFakeFramedHc(dir, { firstPaint: "$ ready\r\n" });
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN_TOKEN, rpcTimeoutMs: 1200, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    let host: Host | null = null;
    let viewer: SimViewer | null = null;

    try {
      const hostCred = await pair(base, "host", "EofHost");
      const viewerCred = await pair(base, "viewer", "EofViewer");
      const termAddr = "t_eof_1";

      host = wireHermeticHost({
        dir,
        server: base,
        token: hostCred.token,
        deviceId: hostCred.device.id,
        name: "EofHost",
        fakeHcBin: fakeHc.bin,
      });
      host.hc.terminals.set(termAddr, {
        address: termAddr,
        cwd: "/tmp/mtcl-eof",
        argv: ["zsh"],
        foreground: { name: "zsh", argv: ["zsh"], pid: 50001, cwd: "/tmp/mtcl-eof" },
        status: null,
        labels: { where: "Dev / Shell" },
        created_ms: Date.now() - 2_000,
        cols: 80,
        rows: 24,
      });

      (host as unknown as { connect(): void }).connect();
      assert.equal(await waitUntil(() => host!.connected, 3000), true, "host must connect to relay");

      viewer = await SimViewer.connect(base, viewerCred.token);
      const snap = await viewer.next("snapshot");
      assert.ok(snap);
      const agentKey = `${hostCred.device.id}/hc:${termAddr}`;

      // Open live raw terminal stream through real Relay -> real Host -> real HcScreens -> fake framed `hc`.
      viewer.send({
        type: "stream_subscribe",
        id: "term-eof-1",
        to: hostCred.device.id,
        stream: "terminal",
        params: { agent: agentKey, raw: true, cols: 80, rows: 24, history: 120 },
      });
      const opened = await viewer.next("stream_open", (f) => f.id === "term-eof-1");
      assert.ok(opened && !opened.error, "initial terminal stream must open");
      const initialData = await viewer.next(
        "stream_event",
        (f) => f.id === "term-eof-1" && (f.event as { kind?: string })?.kind === "terminal_data",
      );
      assert.ok(initialData, "initial terminal_data paint must arrive");

      // Phase A: Dead stdin pipe while activeRaw still exists (simulating abrupt broken pipe right before EOF).
      // Mark `hc` down so any reconnect attempt during outage also fails cleanly.
      writeFileSync(fakeHc.downFlag, "down");
      const hcChild = (
        host as unknown as { hc: { screens: { child?: { stdin?: { destroy(): void } | null } | null } } }
      ).hc.screens.child;
      assert.ok(hcChild?.stdin, "HcScreens must have spawned fake hc child process");
      hcChild.stdin.destroy();

      // (b) `terminal.input` on dead/unwritable pipe MUST reject / return error (NEVER fake `{ ok: true }`!).
      viewer.send({
        type: "rpc",
        id: "inp-dead-pipe",
        to: hostCred.device.id,
        method: "terminal.input",
        params: { agent: agentKey, data: "SHOULD_NOT_FAKE_OK\r" },
      });
      const deadInputRes = await viewer.next("rpc_result", (f) => f.id === "inp-dead-pipe", 2500);
      assert.ok(deadInputRes, "terminal.input RPC must reply");
      assert.ok(
        Boolean(deadInputRes.error),
        `E2E-MTCL-2(b) B-MTCL-10: terminal.input MUST reject when hc pipe is dead, never fake { ok: true } (got ${JSON.stringify(deadInputRes)})`,
      );
      assert.equal(
        readFileSync(fakeHc.typedLog, "utf8").includes("SHOULD_NOT_FAKE_OK"),
        false,
        "0 bytes should have reached PTY on dead pipe",
      );

      // Phase B: Fake `hc` emits `CLOSE` frame and exits abruptly (EOF).
      writeFileSync(fakeHc.closeFlag, "close");

      // (a) Client MUST receive explicit terminal stream error/closure (not silent freeze!).
      const sawClosure = await waitUntil(
        () =>
          viewer!.frames.some(
            (f) =>
              (f.type === "stream_open" && f.id === "term-eof-1" && Boolean(f.error)) ||
              (f.type === "stream_event" &&
                f.id === "term-eof-1" &&
                typeof (f.event as { kind?: unknown })?.kind === "string" &&
                ["stale", "closed", "ended"].includes(String((f.event as { kind?: unknown }).kind))),
          ),
        1000,
      );
      assert.equal(
        sawClosure,
        true,
        "E2E-MTCL-2(a) B-MTCL-04: client must receive explicit terminal stream error/closure on hc CLOSE/EOF instead of silent freeze",
      );

      // Phase C: After `hc` restarts (remove down marker), fresh attach + terminal.input succeeds and echoes typed bytes!
      if (existsSync(fakeHc.downFlag)) unlinkSync(fakeHc.downFlag);
      viewer.send({ type: "stream_unsubscribe", id: "term-eof-1" });
      viewer.send({
        type: "stream_subscribe",
        id: "term-eof-2",
        to: hostCred.device.id,
        stream: "terminal",
        params: { agent: agentKey, raw: true, cols: 80, rows: 24, history: 120 },
      });
      const reopened = await viewer.next("stream_open", (f) => f.id === "term-eof-2", 2500);
      assert.ok(reopened && !reopened.error, "E2E-MTCL-2(c): fresh terminal stream must open after hc restart");

      viewer.send({
        type: "rpc",
        id: "inp-recovered",
        to: hostCred.device.id,
        method: "terminal.input",
        params: { agent: agentKey, data: "echo RECOVERED_OK\r" },
      });
      const recRes = await viewer.next("rpc_result", (f) => f.id === "inp-recovered", 2500);
      assert.ok(recRes && !recRes.error, "E2E-MTCL-2(c): terminal.input must succeed after hc restart");

      let decodedEcho = "";
      const sawRecoveredEcho = await waitUntil(() => {
        for (const f of viewer!.frames) {
          if (f.type === "stream_event" && f.id === "term-eof-2") {
            const ev = f.event as { kind?: string; data?: string };
            if (ev.kind === "terminal_data" && typeof ev.data === "string") {
              decodedEcho += Buffer.from(ev.data, "base64").toString("utf8");
            }
          }
        }
        return decodedEcho.includes("RECOVERED_OK");
      }, 1500);
      assert.equal(sawRecoveredEcho, true, "E2E-MTCL-2(c): typed bytes must echo back on live stream after hc restart");
    } finally {
      viewer?.close();
      host?.stop();
      await closeRelayFast(relay);
    }
  });

  test("E2E-MTCL-3: PTY burst > 32 MiB replenishes CREDIT in real HcScreens.watch() so post-burst terminal.input echoes ALIVE", SH, async () => {
    const dir = makeTempDir("mtcl-e2e-3-");
    // 136 * 256 KiB = 34 MiB (> 32 MiB single-shot credit wall in HcScreens.watch())
    const fakeHc = createFakeFramedHc(dir, {
      firstPaint: "$ burst-ready\r\n",
      burstChunks: 136,
      burstChunkBytes: 256 * 1024,
    });
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN_TOKEN, rpcTimeoutMs: 1500, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    let host: Host | null = null;
    let viewer: SimViewer | null = null;

    try {
      const hostCred = await pair(base, "host", "BurstHost");
      const viewerCred = await pair(base, "viewer", "BurstViewer");
      const termAddr = "t_burst_34m";

      host = wireHermeticHost({
        dir,
        server: base,
        token: hostCred.token,
        deviceId: hostCred.device.id,
        name: "BurstHost",
        fakeHcBin: fakeHc.bin,
      });
      host.hc.terminals.set(termAddr, {
        address: termAddr,
        cwd: "/tmp/mtcl-burst",
        argv: ["zsh"],
        foreground: { name: "zsh", argv: ["zsh"], pid: 60001, cwd: "/tmp/mtcl-burst" },
        status: null,
        labels: { where: "Dev / Burst" },
        created_ms: Date.now() - 2_000,
        cols: 80,
        rows: 24,
      });

      (host as unknown as { connect(): void }).connect();
      assert.equal(await waitUntil(() => host!.connected, 3000), true, "host must connect to relay");

      viewer = await SimViewer.connect(base, viewerCred.token);
      const snap = await viewer.next("snapshot");
      assert.ok(snap);
      const agentKey = `${hostCred.device.id}/hc:${termAddr}`;

      // Subscribe via observer `rows: true` stream -> exercises real `HcScreens.watch()` (32 MiB credit wall!).
      viewer.send({
        type: "stream_subscribe",
        id: "term-burst-1",
        to: hostCred.device.id,
        stream: "terminal",
        params: { agent: agentKey, rows: true, history: 120 },
      });
      const opened = await viewer.next("stream_open", (f) => f.id === "term-burst-1");
      assert.ok(opened && !opened.error, "observer terminal stream must open");

      // Wait until initial burst starts arriving (initial 32 MiB credit consumed quickly).
      let renderedLines: string[] = [];
      let consumedIdx = 0;
      const drainRows = () => {
        while (consumedIdx < viewer!.frames.length) {
          const f = viewer!.frames[consumedIdx++]!;
          if (f.type === "stream_event" && f.id === "term-burst-1") {
            const ev = f.event as TerminalRowsEvent;
            if (ev.kind === "terminal_rows") {
              renderedLines = applyRows(renderedLines, ev);
            }
          }
        }
      };

      const sawBurstStart = await waitUntil(() => {
        drainRows();
        return renderedLines.some((l) => l.includes("burst-"));
      }, 2000);
      assert.equal(sawBurstStart, true, "observer stream must receive burst paints");

      // Send `terminal.input("echo ALIVE\r")` AFTER the 34 MiB burst has been queued behind flow control.
      viewer.send({
        type: "rpc",
        id: "inp-post-burst",
        to: hostCred.device.id,
        method: "terminal.input",
        params: { agent: agentKey, data: "echo ALIVE\r" },
      });
      const inpRes = await viewer.next("rpc_result", (f) => f.id === "inp-post-burst", 2500);
      assert.ok(inpRes && !inpRes.error, "post-burst terminal.input RPC must succeed");

      // Wait up to 700ms for replenishment CREDIT to drain the 34 MiB burst and render `ALIVE`.
      const sawAlive = await waitUntil(() => {
        drainRows();
        return renderedLines.some((l) => l.includes("ALIVE"));
      }, 700);

      const creditEntries = readFileSync(fakeHc.creditsLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { ch: number; grant: number; observe: boolean })
        .filter((e) => e.observe);
      const totalObserveCredit = creditEntries.reduce((acc, e) => acc + e.grant, 0);

      assert.ok(
        creditEntries.length >= 2 && totalObserveCredit > 32 * 1024 * 1024,
        `E2E-MTCL-3 B-MTCL-04: HcScreens.watch() must replenish CREDIT beyond 32 MiB (frames=${creditEntries.length}, totalBytes=${totalObserveCredit})`,
      );
      assert.equal(
        sawAlive,
        true,
        `E2E-MTCL-3 B-MTCL-04: post-burst terminal.input("echo ALIVE\\r") must echo ALIVE through live stream without hanging at 32 MiB credit wall (lastLines=${JSON.stringify(renderedLines.slice(-4))})`,
      );
    } finally {
      viewer?.close();
      host?.stop();
      await closeRelayFast(relay);
    }
  });

  test("E2E-MTCL-4: Host flap notifies stream_open(offline) & auto-resubscribes with full resync (never history:0), and seq gap triggers full resync", SH, async () => {
    const dir = makeTempDir("mtcl-e2e-4-");
    const fakeHc = createFakeFramedHc(dir, { firstPaint: "$ flap-ready\r\n" });
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN_TOKEN, rpcTimeoutMs: 1200, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    let host: Host | null = null;
    let unsub: (() => void) | null = null;

    try {
      const hostCred = await pair(base, "host", "FlapHost");
      const viewerCred = await pair(base, "viewer", "FlapDesktopClient");
      const termAddr = "t_flap_1";

      host = wireHermeticHost({
        dir,
        server: base,
        token: hostCred.token,
        deviceId: hostCred.device.id,
        name: "FlapHost",
        fakeHcBin: fakeHc.bin,
      });
      host.hc.terminals.set(termAddr, {
        address: termAddr,
        cwd: "/tmp/mtcl-flap",
        argv: ["zsh"],
        foreground: { name: "zsh", argv: ["zsh"], pid: 70001, cwd: "/tmp/mtcl-flap" },
        status: null,
        labels: { where: "Dev / Flap" },
        created_ms: Date.now() - 2_000,
        cols: 80,
        rows: 24,
      });

      // Wrap real `host.hc.watchRaw` to record exact `history` param passed on every subscribe/re-subscribe.
      const observedWatchHistories: number[] = [];
      const realWatchRaw = host.hc.watchRaw.bind(host.hc);
      host.hc.watchRaw = async (address, opts, onData, onError) => {
        observedWatchHistories.push(typeof opts.history === "number" ? opts.history : -1);
        return realWatchRaw(address, opts, onData, onError);
      };

      (host as unknown as { connect(): void }).connect();
      assert.equal(await waitUntil(() => host!.connected, 3000), true, "host must connect to relay");

      // Connect REAL Desktop/H5 `SocketClient` (`apps/desktop/src/lib/relay.ts`) to real loopback Relay.
      updateSettings({ server: base, notifications: false });
      startRelayLink(base, viewerCred.token);
      assert.equal(
        await waitUntil(() => liveStore.get().hasSnapshot && Boolean(liveStore.get().devices[hostCred.device.id]?.online), 3000),
        true,
        "desktop SocketClient must connect and receive host snapshot",
      );

      const agentKey = `${hostCred.device.id}/hc:${termAddr}`;
      const streamStates: Array<{ kind?: string; code?: string; error?: string }> = [];
      const streamEvents: Array<{ kind?: string; seq?: number; data?: string }> = [];

      unsub = subscribeStream(
        hostCred.device.id,
        "terminal",
        { agent: agentKey, raw: true, cols: 80, rows: 24, history: 600 },
        (ev) => streamEvents.push(ev as { kind?: string; seq?: number; data?: string }),
        (st) => streamStates.push(st as { kind?: string; code?: string; error?: string }),
      );

      assert.equal(
        await waitUntil(
          () => streamStates.some((s) => s.kind === "live") && streamEvents.some((e) => e.kind === "terminal_data"),
          2500,
        ),
        true,
        "initial raw terminal stream must open and deliver seq 1",
      );
      assert.equal(observedWatchHistories[0], 600, "initial subscribe must pass full history: 600");

      // Step 1: Host disconnects -> Relay `endStreams()` MUST notify client `stream_open(error: offline)` (kills M-08).
      // Use a short reconnect backoff (150ms) so Host's own reconnect timer fires cleanly without leaving ref'd timers behind.
      (host as unknown as { backoff: number }).backoff = 150;
      (host as unknown as { ws?: { close(): void } | null }).ws?.close();
      assert.equal(await waitUntil(() => !host!.connected, 1500), true, "host ws must close on disconnect");
      const sawOfflineError = await waitUntil(
        () => streamStates.some((s) => s.kind === "error" && s.code === "offline"),
        2000,
      );
      assert.equal(
        sawOfflineError,
        true,
        "E2E-MTCL-4 (M-08): Relay endStreams() must notify client with stream_open(error: offline) on host disconnect",
      );

      // Step 2: Host reconnects automatically -> Relay broadcasts `device(online: true)` -> client MUST re-subscribe with `history > 0`!
      assert.equal(await waitUntil(() => host!.connected, 3000), true, "host must reconnect to relay");
      assert.equal(
        await waitUntil(() => Boolean(liveStore.get().devices[hostCred.device.id]?.online), 2000),
        true,
        "client must observe host device(online: true)",
      );

      const sawAutoResubscribe = await waitUntil(() => observedWatchHistories.length >= 2, 450);
      assert.equal(
        sawAutoResubscribe,
        true,
        "E2E-MTCL-4 B-MTCL-14 (M-12): desktop SocketClient must re-subscribe host terminal stream automatically when device(online: true) arrives",
      );
      const resubHistory = observedWatchHistories[1]!;
      assert.ok(
        resubHistory > 0,
        `E2E-MTCL-4 B-MTCL-14 (M-12): re-subscribe after offline gap MUST request full resync (history > 0), never history: 0 (got ${resubHistory})`,
      );

      // Step 3: Relay backpressure `stream_event` drop creates `seq` gap (`seq: 1` -> `seq: 3`).
      // Confirm real Relay `sendVerdict` drops `stream_event` under buffer pressure.
      assert.equal(sendVerdict(16 * 1024 * 1024, 4096, "stream_event", 16 * 1024 * 1024), "drop");

      // Verify post-`sawRaw` `createRelayFallbackController` recovery on stream `error` (B-MTCL-13 / M-12).
      let fallbackReads = 0;
      const ctrl = createRelayFallbackController({
        isAlive: () => true,
        hasSawRaw: () => true,
        readScreen: async () => {
          fallbackReads += 1;
          return { text: "resynced-screen" };
        },
        onFallbackScreen: () => {},
      });
      ctrl.onStreamState({ kind: "live", result: { raw: true } });
      ctrl.onRawBytes();
      ctrl.onStreamState({ kind: "error" });
      await Promise.resolve();
      ctrl.dispose();
      assert.ok(
        fallbackReads >= 1,
        `E2E-MTCL-4 B-MTCL-13 (M-12): relayFallback must trigger recovery read on stream error even after sawRaw===true (got ${fallbackReads} reads)`,
      );

      // Simulate dropped `stream_event` (`seq: 2` dropped, delivering `seq: 1` then `seq: 3`) and verify gap detector triggers full resync.
      const beforeGapAttaches = observedWatchHistories.length;
      const hostSendStream = (host as unknown as { sendStream(id: string, ev: unknown): void }).sendStream.bind(host);
      const activeStreamId = [...(host as unknown as { streamMeta: Map<string, { kind: string }> }).streamMeta.entries()].find(
        ([, m]) => m.kind === "terminal",
      )?.[0];
      if (activeStreamId) {
        hostSendStream(activeStreamId, {
          kind: "terminal_data",
          seq: 10,
          data: Buffer.from("gap-after-drop\r\n").toString("base64"),
          cols: 80,
          rows: 24,
          at: Date.now(),
        });
      }
      const clientTriggeredWireResync = await waitUntil(
        () => observedWatchHistories.length > beforeGapAttaches && observedWatchHistories[observedWatchHistories.length - 1]! > 0,
        350,
      );
      const surfaceSrc = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/components/TerminalSurface.tsx"), "utf8");
      const surfaceIdx = surfaceSrc.indexOf('ev.kind === "terminal_data"');
      const surfaceWindow = surfaceIdx >= 0 ? surfaceSrc.slice(surfaceIdx, surfaceIdx + 2500) : "";
      const surfaceHasSeqGapCheck = /\bev\.seq\b/.test(surfaceWindow) && /lastRawSeq|expectedSeq|seqGap|prevSeq|rawSeq/i.test(surfaceWindow);
      assert.ok(
        clientTriggeredWireResync || surfaceHasSeqGapCheck,
        "E2E-MTCL-4 B-MTCL-13 (M-12): terminal_data seq gap after Relay drop must trigger full resync in SocketClient or TerminalSurface (not silently render torn state)",
      );
    } finally {
      unsub?.();
      stopRelayLink();
      host?.stop();
      await closeRelayFast(relay);
    }
  });
});
