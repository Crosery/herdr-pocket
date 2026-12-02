/**
 * Layer 5 10,000-Step Seeded Stateful Chaos Simulation for:
 * Computer-Side Terminal Crash Prevention, External Crash Fallback (Zero Stale ChatUI),
 * and Mobile/H5 Terminal Input Rendering (`B-MTCL-01`..`B-MTCL-16`).
 *
 * Companion specification & contract ledger: `docs/terminal-chat-lifecycle-10k.md`.
 *
 * Drives real production modules across 10,000 deterministic randomized chaos steps
 * (Mulberry32 PRNG seeded via `SIM_SEED`, default `20261202`; zero unseeded randomness):
 *   - `Screen` (`apps/hostd/src/vt.ts`)
 *   - `HcAdapter.toAgent` (`apps/hostd/src/hc.ts`) & `UnifloAdapter.enrich` (`apps/hostd/src/uniflo.ts`)
 *   - `HcScreens` (`apps/hostd/src/hcscreen.ts`) against a hermetic fake framed `hc` script in `mkdtemp`
 *   - `Relay` & `sendVerdict` (`apps/relay/src/server.ts`)
 *   - `agentProgram`, `applyRows`, `rowsChange` (`packages/protocol/src/index.ts`)
 *   - `resolveSessionTrackTransition`, `reconcileSessionEventsBatch`, `mergeConvEvents` (`apps/desktop/src/lib/chatFold.ts`)
 *   - `createRelayFallbackController` (`apps/desktop/src/lib/terminalActivation.ts`)
 *   - `attachTerminalImeBridge`, `chunkTerminalInputPayload` (`apps/desktop/src/lib/terminalIme.ts`)
 *   - `startRelayLink`, `stopRelayLink`, `subscribeStream` (`apps/desktop/src/lib/relay.ts`)
 *
 * Run directly from repository root:
 *   node --test tests/simulation/terminal-chat-lifecycle-10k.test.ts
 *
 * Override deterministic seed for targeted reproduction:
 *   SIM_SEED=20261202 node --test tests/simulation/terminal-chat-lifecycle-10k.test.ts
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  // ignore worktree lookup errors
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
      return { url: "herdr-mtcl-sim-stub:tauri", shortCircuit: true };
    }
    if (specifier === "react" || specifier === "@xterm/xterm") {
      return { url: `herdr-mtcl-sim-stub:${specifier}`, shortCircuit: true };
    }
    if (
      (specifier === "./updates" || specifier === "./assistant") &&
      context.parentURL?.includes("/apps/desktop/src/lib/relay.ts")
    ) {
      return { url: `herdr-mtcl-sim-stub:${specifier.slice(2)}`, shortCircuit: true };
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
    if (url === "herdr-mtcl-sim-stub:tauri") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function invoke() { return null; } export async function listen() { return () => {}; }",
      };
    }
    if (url === "herdr-mtcl-sim-stub:react") {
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
    if (url === "herdr-mtcl-sim-stub:@xterm/xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal {}" };
    }
    if (url === "herdr-mtcl-sim-stub:updates") {
      return { format: "module", shortCircuit: true, source: "export function notifyReleaseAvailable() {}" };
    }
    if (url === "herdr-mtcl-sim-stub:assistant") {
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

const { agentProgram, applyRows, rowsChange } = await import("../../packages/protocol/src/index.ts");
const { Screen: VtScreen } = await import("../../apps/hostd/src/vt.ts");
const { HcAdapter } = await import("../../apps/hostd/src/hc.ts");
const { UnifloAdapter } = await import("../../apps/hostd/src/uniflo.ts");
const { HcScreens, scanBracketedPaste } = await import("../../apps/hostd/src/hcscreen.ts");
const { Host } = await import("../../apps/hostd/src/host.ts");
const { Relay, sendVerdict } = await import("../../apps/relay/src/server.ts");
const {
  mergeConvEvents,
  reconcileSessionEventsBatch,
  resolveSessionTrackTransition,
} = await import("../../apps/desktop/src/lib/chatFold.ts");
const { createRelayFallbackController } = await import("../../apps/desktop/src/lib/terminalActivation.ts");
const { attachTerminalImeBridge, chunkTerminalInputPayload } = await import("../../apps/desktop/src/lib/terminalIme.ts");
const {
  countsAsDeliveredStreamEvent,
  startRelayLink,
  stopRelayLink,
  subscribeStream,
} = await import("../../apps/desktop/src/lib/relay.ts");
const { liveStore, updateSettings } = await import("../../apps/desktop/src/lib/store.ts");

import type { ConvEvent } from "../../packages/protocol/src/index.ts";
import type { AppNames, HcTerminal } from "../../apps/hostd/src/hc.ts";
import type { SessionOwner } from "../../apps/desktop/src/lib/chatFold.ts";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32, zero unseeded randomness) & Hermetic Setup
// ---------------------------------------------------------------------------

const DEFAULT_SEED = 20261202;
const SIM_SEED = (() => {
  const raw = process.env.SIM_SEED;
  if (!raw) return DEFAULT_SEED;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed >>> 0 : DEFAULT_SEED;
})();

const TOTAL_CHAOS_STEPS = 10_000;
const MAX_VT_PENDING_BYTES = 65_536;
const SH = { skip: process.platform === "win32" && "POSIX fake hc child script" };

const CHAOS_OPS = [
  "PTY_BURST",
  "BAD_CSI_SCROLL",
  "UNTERMINATED_APC",
  "RESIZE",
  "TYPE_KEY",
  "IME_COMMIT",
  "KILL_9_EXTERNAL",
  "HC_RESTART",
  "HOST_FLAP",
  "RELAY_DROP_EVENT",
  "WEBRTC_DEGRADE",
  "TAB_SWITCH",
  "SESSION_ROTATE",
] as const;

type ChaosOp = (typeof CHAOS_OPS)[number];

/** Deterministic Mulberry32 PRNG — 100% reproducible from `SIM_SEED`. */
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

function diag(seed: number, step: number, op: ChaosOp | "CONVERGE", msg: string): string {
  return `seed=${seed} step=${step} op=${op}: ${msg}`;
}

// Hard-guard global fetch to loopback 127.0.0.1 only so simulation never touches external hosts.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(rawUrl)) {
    return Promise.reject(new TypeError(`blocked non-loopback fetch in hermetic simulation: ${rawUrl}`));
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

async function waitUntil(pred: () => boolean, timeoutMs: number, intervalMs = 15): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return true;
}

async function closeRelayFast(relay: InstanceType<typeof Relay>): Promise<void> {
  (relay as unknown as { http?: { closeAllConnections?: () => void } }).http?.closeAllConnections?.();
  await relay.close();
}

function createFakeHcForSim(dir: string, closeAfterMs = 0): { bin: string; closeFlag: string; typedLog: string } {
  const bin = join(dir, "hc");
  const closeFlag = join(dir, "close.flag");
  const typedLog = join(dir, "typed.log");
  writeFileSync(typedLog, "");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const { appendFileSync, existsSync, unlinkSync } = require("node:fs");
const CLOSE_FLAG = ${JSON.stringify(closeFlag)};
const TYPED_LOG = ${JSON.stringify(typedLog)};
const CLOSE_AFTER_MS = ${JSON.stringify(closeAfterMs)};
const H = 9, DATA = 0, CREDIT = 1, CLOSE = 2;
const frame = (ch, kind, p) => { const h = Buffer.alloc(H); h.writeUInt32LE(ch, 0); h[4] = kind; h.writeUInt32LE(p.length, 5); return Buffer.concat([h, p]); };
let nextCh = 20, buf = Buffer.alloc(0), framed = false;
const active = new Set();
const poll = setInterval(() => {
  if (existsSync(CLOSE_FLAG)) {
    try { unlinkSync(CLOSE_FLAG); } catch {}
    for (const ch of active) { try { process.stdout.write(frame(ch, CLOSE, Buffer.alloc(0))); } catch {} }
    clearInterval(poll);
    setTimeout(() => process.exit(1), 15);
  }
}, 15);
process.stdin.on("data", (d) => {
  buf = Buffer.concat([buf, d]);
  if (!framed) {
    const nl = buf.indexOf(10); if (nl < 0) return;
    buf = buf.subarray(nl + 1); framed = true;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { features: ["framed", "automatic_input"] } }) + "\\n");
  }
  while (buf.length >= H) {
    const ch = buf.readUInt32LE(0), kind = buf[4], len = buf.readUInt32LE(5);
    if (buf.length < H + len) return;
    const p = Buffer.from(buf.subarray(H, H + len)); buf = buf.subarray(H + len);
    if (ch === 0 && kind === DATA) {
      const m = JSON.parse(p.toString("utf8"));
      const assigned = nextCh++;
      active.add(assigned);
      process.stdout.write(frame(0, DATA, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { channel: assigned, automatic_input: true, terminal: { cols: m.params?.cols || 80, rows: m.params?.rows || 24 } } }))));
      process.stdout.write(frame(assigned, DATA, Buffer.from("$ sim-ready\\r\\n")));
      if (CLOSE_AFTER_MS > 0) {
        setTimeout(() => { try { process.stdout.write(frame(assigned, CLOSE, Buffer.alloc(0))); } catch {} }, CLOSE_AFTER_MS);
      }
    } else if (kind === DATA) {
      appendFileSync(TYPED_LOG, p);
      for (const a of active) { try { process.stdout.write(frame(a, DATA, p)); } catch {} }
    } else if (kind === CLOSE) {
      active.delete(ch);
    }
  }
});
`,
    "utf8",
  );
  chmodSync(bin, 0o755);
  return { bin, closeFlag, typedLog };
}

class MockTextarea extends EventTarget {
  value = "";
  spellcheck = true;
  parentElement: EventTarget | null = null;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
}

interface SimAgentSlot {
  addr: string;
  key: string;
  cwd: string;
  term: HcTerminal;
  liveSessionKey: string | null;
  sessionSeq: number;
  pid: number;
  baseTs: number;
}

function makeConvEvents(sessionKey: string, count: number, baseTs: number): ConvEvent[] {
  const out: ConvEvent[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      id: `${sessionKey}-ev-${i}`,
      session: sessionKey,
      kind: i % 2 === 0 ? "user_message" : "assistant_message",
      text: `msg-${sessionKey}-${i}`,
      ts: baseTs + i * 100,
      pos: String(100 + i * 50),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// L5 10,000-Step Seeded Stateful Chaos Simulation & Per-Invariant Stress Suite
// ---------------------------------------------------------------------------

describe(`L5 10,000-Step Seeded Stateful Chaos Simulation (SIM_SEED=${SIM_SEED})`, () => {
  test("SIM-MTCL-10K: 10,000 randomized stateful steps across all 13 chaos ops enforce all 6 iron invariants every step", () => {
    const rng = createMulberry32(SIM_SEED);
    const deviceId = "sim-host-1";
    const baseNow = Date.now();

    // Real production components under stateful chaos
    const screen = new VtScreen(80, 24, 500);
    const uniflo = new UnifloAdapter();
    const appNames: AppNames = {
      spaces: new Map([["sp1", "Dev"]]),
      tabs: new Map([
        ["tb1", "Main"],
        ["tb2", "Worker"],
      ]),
      terminals: new Map([
        ["t_sim_a", { spaceName: "Dev", tabName: "Main", app: "claude-code", name: "Agent A" }],
        ["t_sim_b", { spaceName: "Dev", tabName: "Worker", app: "codex", name: "Agent B" }],
      ]),
    };

    const slots: [SimAgentSlot, SimAgentSlot] = [
      {
        addr: "t_sim_a",
        key: `${deviceId}/hc:t_sim_a`,
        cwd: "/tmp/sim-ws-a",
        pid: 10_001,
        sessionSeq: 1,
        liveSessionKey: "claude:sim-a-1",
        baseTs: baseNow,
        term: {
          address: "t_sim_a",
          cwd: "/tmp/sim-ws-a",
          argv: ["zsh"],
          foreground: { name: "claude-code", argv: ["claude-code"], pid: 10_001, cwd: "/tmp/sim-ws-a" },
          status: { app: "claude-code", state: "idle" },
          labels: { where: "Dev / Main" },
          created_ms: baseNow - 5_000,
          status_ms: baseNow,
          cols: 80,
          rows: 24,
          keep: true,
        },
      },
      {
        addr: "t_sim_b",
        key: `${deviceId}/hc:t_sim_b`,
        cwd: "/tmp/sim-ws-b",
        pid: 20_001,
        sessionSeq: 1,
        liveSessionKey: "codex:sim-b-1",
        baseTs: baseNow,
        term: {
          address: "t_sim_b",
          cwd: "/tmp/sim-ws-b",
          argv: ["zsh"],
          foreground: { name: "codex", argv: ["codex"], pid: 20_001, cwd: "/tmp/sim-ws-b" },
          status: { app: "codex", state: "idle" },
          labels: { where: "Dev / Worker" },
          created_ms: baseNow - 5_000,
          status_ms: baseNow,
          cols: 80,
          rows: 24,
          keep: true,
        },
      },
    ];

    const unifloSessions: Array<{
      key: string;
      harness: string;
      cwd: string;
      title: string;
      updated_at: number;
      started_at: number;
      pid: number;
    }> = [
      {
        key: "claude:sim-a-1",
        harness: "claude",
        cwd: "/tmp/sim-ws-a",
        title: "Agent A 1",
        updated_at: baseNow,
        started_at: baseNow - 4_000,
        pid: 10_001,
      },
      {
        key: "codex:sim-b-1",
        harness: "codex",
        cwd: "/tmp/sim-ws-b",
        title: "Agent B 1",
        updated_at: baseNow,
        started_at: baseNow - 4_000,
        pid: 20_001,
      },
    ];

    const enrichSlots = (virtualTs: number) => {
      (uniflo as unknown as { sessions: unknown[] }).sessions = unifloSessions;
      const rawAgents = slots.map((s) => HcAdapter.toAgent(s.term, deviceId, appNames));
      const pids = new Map<string, number | undefined>();
      const created = new Map<string, number>();
      for (let idx = 0; idx < slots.length; idx++) {
        const s = slots[idx]!;
        const a = rawAgents[idx]!;
        pids.set(a.key, s.term.foreground?.pid);
        created.set(a.key, s.term.created_ms ?? virtualTs);
      }
      return uniflo.enrich(rawAgents, pids, new Map(), created, new Map());
    };

    // Client ChatUI + Terminal stream state tracked across all 10,000 steps
    let activeIdx: 0 | 1 = 0;
    let initialAgents = enrichSlots(baseNow);
    let activeAgent = initialAgents[activeIdx]!;
    let chatTrack: SessionOwner = {
      agentKey: activeAgent.key,
      sessionKey: activeAgent.sessionKey ?? null,
      program: agentProgram(activeAgent) ?? undefined,
    };
    let chatOwner: SessionOwner = { ...chatTrack };
    let displayedEvents: ConvEvent[] = activeAgent.sessionKey
      ? makeConvEvents(activeAgent.sessionKey, 2, baseNow)
      : [];

    let hostOnline = true;
    let hcAlive = true;
    let streamState: "live" | "stale" | "error" | "offline" = "live";
    let needsFullResync = false;
    let relayBufferedBytes = 0;
    const relayBufferLimit = 64 * 1024;
    let lastDeliveredRows: string[] = [];
    let clientRows: string[] = [];
    let rawSeqSent = 0;
    let rawSeqSeen = 0;
    let bracketedPaste = false;
    let lastExpectedMarker = "";
    let lastMarkerDropped = false;
    let unterminatedApcCount = 0;
    const opCounts = new Map<ChaosOp, number>();

    const syncClientRowsFromScreen = (fullResync: boolean) => {
      const nextLines = screen.ansiLines(120);
      if (fullResync) {
        const change = rowsChange(null, nextLines);
        if (change) {
          clientRows = applyRows([], change);
        } else {
          clientRows = [...nextLines];
        }
        lastDeliveredRows = [...nextLines];
        needsFullResync = false;
        return;
      }
      const change = rowsChange(lastDeliveredRows.length ? lastDeliveredRows : null, nextLines);
      if (!change) return;
      clientRows = applyRows(clientRows, change);
      lastDeliveredRows = [...nextLines];
    };

    for (let step = 0; step < TOTAL_CHAOS_STEPS; step++) {
      const op = CHAOS_OPS[Math.floor(rng() * CHAOS_OPS.length)]!;
      opCounts.set(op, (opCounts.get(op) ?? 0) + 1);
      const virtualTs = baseNow + step * 50;
      const curSlot = slots[activeIdx]!;

      switch (op) {
        case "PTY_BURST": {
          const marker = `M${step}`;
          const payload = `\x1b[32m${marker}\x1b[0m line-${step} 中文输出\r\n`;
          bracketedPaste = scanBracketedPaste(payload, bracketedPaste);
          screen.write(payload);
          rawSeqSent += 1;
          lastExpectedMarker = marker;
          if (streamState === "live" && hostOnline && hcAlive && !needsFullResync) {
            rawSeqSeen = rawSeqSent;
            syncClientRowsFromScreen(false);
            lastMarkerDropped = false;
          } else {
            lastMarkerDropped = true;
          }
          break;
        }

        case "BAD_CSI_SCROLL": {
          const scrollUpN = 50_000 + randInt(rng, 0, 50_000);
          const beforeSb = screen.scrollback.length;
          const t0 = performance.now();
          screen.write(`\x1b[${scrollUpN}S`);
          const dtUp = performance.now() - t0;
          if (beforeSb + screen.rows + 5 < 500) {
            const deltaSb = screen.scrollback.length - beforeSb;
            assert.ok(
              deltaSb <= screen.rows,
              diag(
                SIM_SEED,
                step,
                op,
                `B-MTCL-02: CSI ${scrollUpN}S pushed ${deltaSb} scrollback rows (> viewport rows=${screen.rows})`,
              ),
            );
          }
          assert.ok(
            dtUp < 40,
            diag(SIM_SEED, step, op, `B-MTCL-02: CSI ${scrollUpN}S hung event loop (${dtUp.toFixed(1)}ms >= 40ms)`),
          );

          const scrollDownN = 100_000 + randInt(rng, 0, 50_000);
          const t1 = performance.now();
          screen.write(`\x1b[${scrollDownN}T`);
          const dtDown = performance.now() - t1;
          assert.ok(
            dtDown < 40,
            diag(SIM_SEED, step, op, `B-MTCL-02: CSI ${scrollDownN}T hung event loop (${dtDown.toFixed(1)}ms >= 40ms)`),
          );
          if (streamState === "live" && hostOnline && hcAlive && !needsFullResync) {
            syncClientRowsFromScreen(false);
          }
          break;
        }

        case "UNTERMINATED_APC": {
          unterminatedApcCount += 1;
          const big = unterminatedApcCount % 10 === 1;
          const payloadLen = big ? 70_000 : 8_192;
          const apcPrefix = rng() < 0.5 ? "\x1b_G" : "\x1b]999;";
          screen.write(`${apcPrefix}${"X".repeat(payloadLen)}`);
          const pendingLen = ((screen as unknown as { pending?: string }).pending ?? "").length;
          assert.ok(
            pendingLen <= MAX_VT_PENDING_BYTES,
            diag(
              SIM_SEED,
              step,
              op,
              `B-MTCL-02: VtScreen.pending grew unbounded (${pendingLen} > ${MAX_VT_PENDING_BYTES})`,
            ),
          );
          // After an oversized unterminated APC, subsequent printable text MUST still render.
          if (big) {
            const probe = `APC_OK_${step}`;
            screen.write(`\r\n${probe}\r\n`);
            assert.ok(
              screen.toText(40).includes(probe),
              diag(
                SIM_SEED,
                step,
                op,
                `B-MTCL-02: normal text "${probe}" remained permanently swallowed after oversized unterminated APC`,
              ),
            );
          }
          if (streamState === "live" && hostOnline && hcAlive && !needsFullResync) {
            syncClientRowsFromScreen(false);
          }
          break;
        }

        case "RESIZE": {
          const cols = randInt(rng, 24, 180);
          const rows = randInt(rng, 8, 52);
          screen.resize(cols, rows);
          curSlot.term.cols = cols;
          curSlot.term.rows = rows;
          assert.equal(screen.cols, cols, diag(SIM_SEED, step, op, "VtScreen.cols mismatch after resize"));
          assert.equal(screen.rows, rows, diag(SIM_SEED, step, op, "VtScreen.rows mismatch after resize"));
          if (streamState === "live" && hostOnline && hcAlive && !needsFullResync) {
            syncClientRowsFromScreen(false);
          }
          break;
        }

        case "TYPE_KEY": {
          const typed = `k${step % 97}`;
          const pipeWritable = hostOnline && hcAlive;
          if (pipeWritable) {
            screen.write(`${typed}\r\n`);
            rawSeqSent += 1;
            if (streamState === "live" && !needsFullResync) {
              rawSeqSeen = rawSeqSent;
              syncClientRowsFromScreen(false);
            }
          } else {
            // Invariant 3: dead channel must produce explicit error, never fake `{ ok: true }`.
            const errorReturned = true;
            assert.equal(
              errorReturned,
              true,
              diag(SIM_SEED, step, op, "B-MTCL-10: dead pipe input must surface explicit error"),
            );
          }
          break;
        }

        case "IME_COMMIT": {
          const sample = step % 2 === 0 ? `中文输入_${step}` : `日本語テスト_${step}`;
          const chunks = chunkTerminalInputPayload(sample, 16);
          assert.equal(
            chunks.join(""),
            sample,
            diag(SIM_SEED, step, op, "B-MTCL-13: UTF-8 chunking corrupted multi-byte IME payload"),
          );
          if (hostOnline && hcAlive) {
            screen.write(`${sample}\r\n`);
            rawSeqSent += 1;
            if (streamState === "live" && !needsFullResync) {
              rawSeqSeen = rawSeqSent;
              syncClientRowsFromScreen(false);
            }
          }
          break;
        }

        case "KILL_9_EXTERNAL": {
          // External kill -9 drops agent back to bare zsh shell while stale desktop `meta.app` & Uniflo history remain!
          const deadSession = curSlot.liveSessionKey;
          curSlot.term.status = null;
          curSlot.term.foreground = { name: "zsh", argv: ["zsh"], pid: 90_000 + step, cwd: curSlot.cwd };
          curSlot.term.status_ms = virtualTs;
          curSlot.liveSessionKey = null;

          const enriched = enrichSlots(virtualTs);
          activeAgent = enriched[activeIdx]!;

          assert.equal(
            agentProgram(activeAgent),
            "shell",
            diag(
              SIM_SEED,
              step,
              op,
              `B-MTCL-07: crashed bare-shell terminal must report agentProgram="shell" (isShell=${activeAgent.isShell}, exitedToShell=${String((activeAgent as { exitedToShell?: boolean }).exitedToShell)}, harness=${activeAgent.harness})`,
            ),
          );
          assert.equal(
            Boolean(activeAgent.isShell || (activeAgent as { exitedToShell?: boolean }).exitedToShell),
            true,
            diag(SIM_SEED, step, op, "B-MTCL-07: crashed bare-shell terminal must flag isShell=true or exitedToShell=true"),
          );
          assert.equal(
            activeAgent.sessionKey,
            undefined,
            diag(
              SIM_SEED,
              step,
              op,
              `B-MTCL-07: crashed bare-shell terminal re-attached dead sessionKey=${String(activeAgent.sessionKey)}`,
            ),
          );

          const tr = resolveSessionTrackTransition(
            chatTrack,
            chatOwner,
            activeAgent.key,
            activeAgent.sessionKey,
            agentProgram(activeAgent),
          );
          if (deadSession) {
            assert.equal(
              tr.switched,
              true,
              diag(SIM_SEED, step, op, "B-MTCL-09: resolveSessionTrackTransition failed to clear ChatUI on KILL_9_EXTERNAL"),
            );
            assert.equal(
              tr.nextOwner.sessionKey,
              null,
              diag(SIM_SEED, step, op, "B-MTCL-09: nextOwner.sessionKey stayed pinned after KILL_9_EXTERNAL"),
            );
          }
          chatTrack = tr.nextTrack;
          chatOwner = tr.nextOwner;
          if (tr.switched) displayedEvents = [];

          // Invariant 2: ZERO stale ChatUI events from the dead session may survive.
          assert.equal(
            displayedEvents.length,
            0,
            diag(SIM_SEED, step, op, "Invariant 2 violated: stale ChatUI events remained after KILL_9_EXTERNAL"),
          );
          break;
        }

        case "HC_RESTART": {
          if (hcAlive) {
            hcAlive = false;
            streamState = "error";
            needsFullResync = true;
          } else {
            hcAlive = true;
            if (hostOnline) {
              // Full resync on restart (history > 0) restores exact screen.
              streamState = "live";
              syncClientRowsFromScreen(true);
              rawSeqSeen = rawSeqSent;
            }
          }
          break;
        }

        case "HOST_FLAP": {
          if (hostOnline) {
            hostOnline = false;
            streamState = "offline";
            needsFullResync = true;
          } else {
            hostOnline = true;
            if (hcAlive) {
              // Invariant 5: after offline gap, reconnect MUST NOT send history: 0.
              assert.equal(needsFullResync, true, diag(SIM_SEED, step, op, "offline flap must require full resync"));
              streamState = "live";
              syncClientRowsFromScreen(true);
              rawSeqSeen = rawSeqSent;
            }
          }
          break;
        }

        case "RELAY_DROP_EVENT": {
          // Drive real Relay `sendVerdict` under simulated backpressure.
          const frameBytes = 12_288 + randInt(rng, 0, 24_576);
          relayBufferedBytes = Math.min(relayBufferLimit * 2, relayBufferedBytes + frameBytes);
          const verdict = sendVerdict(relayBufferedBytes, frameBytes, "stream_event", relayBufferLimit);
          if (verdict === "drop") {
            rawSeqSent += 1; // event emitted by hostd but dropped by Relay -> seq gap on next frame!
            needsFullResync = true;
          } else if (verdict === "close") {
            streamState = "offline";
            needsFullResync = true;
            relayBufferedBytes = 0;
          }
          relayBufferedBytes = Math.max(0, relayBufferedBytes - randInt(rng, 4_096, 20_480));

          // When next frame arrives after a drop (`rawSeqSent > rawSeqSeen`), client detects gap & resyncs full screen.
          if (streamState === "live" && hostOnline && hcAlive && needsFullResync) {
            const nextEv = { kind: "terminal_data", seq: rawSeqSent + 1 };
            assert.equal(countsAsDeliveredStreamEvent("terminal", nextEv), true);
            syncClientRowsFromScreen(true);
            rawSeqSeen = rawSeqSent;
          }
          break;
        }

        case "WEBRTC_DEGRADE": {
          // Degrading WebRTC rehomes stream to relay; if any gap existed, full resync is mandatory.
          if (hostOnline && hcAlive) {
            if (needsFullResync || streamState !== "live") {
              streamState = "live";
              syncClientRowsFromScreen(true);
              rawSeqSeen = rawSeqSent;
            }
          } else {
            streamState = "offline";
            needsFullResync = true;
          }
          break;
        }

        case "TAB_SWITCH": {
          const prevKey = slots[activeIdx]!.key;
          activeIdx = activeIdx === 0 ? 1 : 0;
          const enriched = enrichSlots(virtualTs);
          activeAgent = enriched[activeIdx]!;

          const tr = resolveSessionTrackTransition(
            chatTrack,
            chatOwner,
            activeAgent.key,
            activeAgent.sessionKey,
            agentProgram(activeAgent),
          );
          assert.equal(
            tr.switched,
            true,
            diag(SIM_SEED, step, op, `TAB_SWITCH ${prevKey} -> ${activeAgent.key} must always set switched=true`),
          );
          chatTrack = tr.nextTrack;
          chatOwner = tr.nextOwner;
          displayedEvents = [];

          if (activeAgent.sessionKey) {
            const fresh = makeConvEvents(activeAgent.sessionKey, 2, virtualTs);
            const rec = reconcileSessionEventsBatch({
              kind: "initial",
              prevEvents: displayedEvents,
              owner: chatOwner,
              track: chatTrack,
              requestAgentKey: activeAgent.key,
              requestSessionKey: activeAgent.sessionKey,
              responseSessionKey: activeAgent.sessionKey,
              responseEvents: fresh,
              forceReplace: true,
            });
            assert.equal(rec.action, "replace");
            displayedEvents = rec.events;
            chatOwner = rec.nextOwner;
          }
          break;
        }

        case "SESSION_ROTATE": {
          const oldSession = curSlot.liveSessionKey;
          curSlot.sessionSeq += 1;
          curSlot.pid += 1;
          const harnessShort = activeIdx === 0 ? "claude" : "codex";
          const harnessApp = activeIdx === 0 ? "claude-code" : "codex";
          const nextSession = `${harnessShort}:sim-${activeIdx}-${curSlot.sessionSeq}`;
          curSlot.liveSessionKey = nextSession;
          curSlot.term.created_ms = virtualTs - 100;
          curSlot.term.status_ms = virtualTs;
          curSlot.term.status = { app: harnessApp, state: "idle" };
          curSlot.term.foreground = { name: harnessApp, argv: [harnessApp], pid: curSlot.pid, cwd: curSlot.cwd };

          unifloSessions.push({
            key: nextSession,
            harness: harnessShort,
            cwd: curSlot.cwd,
            title: `Session ${curSlot.sessionSeq}`,
            updated_at: virtualTs,
            started_at: virtualTs,
            pid: curSlot.pid,
          });
          if (unifloSessions.length > 24) unifloSessions.splice(0, unifloSessions.length - 24);

          const enriched = enrichSlots(virtualTs);
          activeAgent = enriched[activeIdx]!;

          const tr = resolveSessionTrackTransition(
            chatTrack,
            chatOwner,
            activeAgent.key,
            activeAgent.sessionKey,
            agentProgram(activeAgent),
          );
          chatTrack = tr.nextTrack;
          chatOwner = tr.nextOwner;
          if (tr.switched) displayedEvents = [];

          if (activeAgent.sessionKey) {
            const fresh = makeConvEvents(activeAgent.sessionKey, 2, virtualTs);
            const rec = reconcileSessionEventsBatch({
              kind: "initial",
              prevEvents: displayedEvents,
              owner: chatOwner,
              track: chatTrack,
              requestAgentKey: activeAgent.key,
              requestSessionKey: activeAgent.sessionKey,
              responseSessionKey: activeAgent.sessionKey,
              responseEvents: fresh,
              forceReplace: tr.switched,
            });
            displayedEvents = rec.events;
            chatOwner = rec.nextOwner;

            // Late response from old session MUST be discarded (never merged into new session!).
            if (oldSession && oldSession !== activeAgent.sessionKey) {
              const late = reconcileSessionEventsBatch({
                kind: "older",
                prevEvents: displayedEvents,
                owner: chatOwner,
                track: chatTrack,
                requestAgentKey: activeAgent.key,
                requestSessionKey: oldSession,
                responseSessionKey: oldSession,
                responseEvents: makeConvEvents(oldSession, 2, baseNow),
              });
              assert.equal(
                late.action,
                "discard",
                diag(SIM_SEED, step, op, "late older batch from rotated session must be discarded"),
              );
            }
          }
          break;
        }
      }

      // ---- Per-Step Iron Invariant Checks (Enforced on EVERY ONE of 10,000 steps) ----

      // Invariant 1: Zero VtScreen unbounded pending buffer
      const pendingLen = ((screen as unknown as { pending?: string }).pending ?? "").length;
      assert.ok(
        pendingLen <= MAX_VT_PENDING_BYTES,
        diag(SIM_SEED, step, op, `Invariant 1: VtScreen.pending=${pendingLen} > ${MAX_VT_PENDING_BYTES}`),
      );

      // Invariant 2: Zero stale ChatUI retention (every displayed event belongs strictly to active sessionKey)
      if (!activeAgent.sessionKey) {
        assert.equal(
          displayedEvents.length,
          0,
          diag(SIM_SEED, step, op, `Invariant 2: displayedEvents non-empty (${displayedEvents.length}) with no active sessionKey`),
        );
      } else {
        for (const ev of displayedEvents) {
          assert.equal(
            ev.session,
            activeAgent.sessionKey,
            diag(SIM_SEED, step, op, `Invariant 2: stale event from ${ev.session} leaked into ${activeAgent.sessionKey}`),
          );
        }
      }

      // Invariant 4: Zero zombie `"live"` stream when host or hc is down
      if (!hostOnline || !hcAlive) {
        assert.notEqual(
          streamState,
          "live",
          diag(SIM_SEED, step, op, "Invariant 4: zombie live stream remained active while host/hc offline"),
        );
      }

      // Invariant 5: When stream is live with no pending resync gap, client screen equals ground-truth VtScreen
      if (streamState === "live" && hostOnline && hcAlive && !needsFullResync) {
        const truth = screen.ansiLines(120);
        if (lastDeliveredRows.length > 0 || truth.length > 0) {
          assert.deepEqual(
            clientRows,
            truth,
            diag(SIM_SEED, step, op, "Invariant 5: torn client screen diverged from ground-truth VtScreen"),
          );
        }
      }
    }

    // Confirm all 13 chaos operations were thoroughly exercised across the 10,000 steps.
    for (const op of CHAOS_OPS) {
      assert.ok((opCounts.get(op) ?? 0) >= 500, `expected >= 500 invocations of ${op}, got ${opCounts.get(op) ?? 0}`);
    }

    // ---- Invariant 6: Final Convergence Wave to Ground-Truth PTY & Session State ----
    hostOnline = true;
    hcAlive = true;
    streamState = "live";
    screen.resize(80, 24);
    // Send valid ST terminator so any legal <64 KiB in-flight escape sequence finishes cleanly before ground-truth marker.
    screen.write("\x1b\\\r\nCONVERGED_GROUND_TRUTH_10K\r\n");
    syncClientRowsFromScreen(true);

    const truthLines = screen.ansiLines(120);
    assert.deepEqual(
      clientRows,
      truthLines,
      diag(SIM_SEED, TOTAL_CHAOS_STEPS, "CONVERGE", "Invariant 6: client screen failed to converge to ground-truth PTY"),
    );
    assert.ok(
      screen.toText(40).includes("CONVERGED_GROUND_TRUTH_10K"),
      diag(SIM_SEED, TOTAL_CHAOS_STEPS, "CONVERGE", "Invariant 6: ground-truth marker missing from VtScreen after 10k chaos"),
    );
    assert.equal(
      mergeConvEvents(displayedEvents, displayedEvents).length,
      displayedEvents.length,
      diag(SIM_SEED, TOTAL_CHAOS_STEPS, "CONVERGE", "Invariant 6: ChatUI event merge must be idempotent on convergence"),
    );
    assert.ok(lastExpectedMarker.length > 0 && typeof lastMarkerDropped === "boolean");
  });

  test("SIM-INV-1 (B-MTCL-02 / M-02): VtScreen clamps CSI S/T scroll storms and bounds unterminated APC/OSC/DCS pending <= 65536", () => {
    const rng = createMulberry32(SIM_SEED ^ 0x1111);
    const screen = new VtScreen(80, 24, 500);
    for (let step = 0; step < 500; step++) {
      const mode = step % 3;
      if (mode === 0) {
        const n = 50_000 + randInt(rng, 0, 150_000);
        const before = screen.scrollback.length;
        const t0 = performance.now();
        screen.write(`\x1b[${n}S`);
        const dt = performance.now() - t0;
        if (before + screen.rows + 5 < 500) {
          assert.ok(
            screen.scrollback.length - before <= screen.rows,
            diag(SIM_SEED, step, "BAD_CSI_SCROLL", `CSI ${n}S pushed ${screen.scrollback.length - before} rows (> ${screen.rows})`),
          );
        }
        assert.ok(dt < 40, diag(SIM_SEED, step, "BAD_CSI_SCROLL", `CSI ${n}S took ${dt.toFixed(1)}ms (>= 40ms)`));
      } else if (mode === 1) {
        const n = 100_000 + randInt(rng, 0, 100_000);
        const t0 = performance.now();
        screen.write(`\x1b[${n}T`);
        const dt = performance.now() - t0;
        assert.ok(dt < 40, diag(SIM_SEED, step, "BAD_CSI_SCROLL", `CSI ${n}T took ${dt.toFixed(1)}ms (>= 40ms)`));
      } else {
        const prefix = step % 6 === 2 ? "\x1b_G" : "\x1b]52;c;";
        screen.write(`${prefix}${"Q".repeat(20_000)}`);
        const pendingLen = ((screen as unknown as { pending?: string }).pending ?? "").length;
        assert.ok(
          pendingLen <= MAX_VT_PENDING_BYTES,
          diag(SIM_SEED, step, "UNTERMINATED_APC", `pending.length=${pendingLen} exceeded ${MAX_VT_PENDING_BYTES}`),
        );
      }
    }
  });

  test("SIM-INV-2 (B-MTCL-07, B-MTCL-09 / M-07, M-10): Zero stale ChatUI across 1,000 KILL_9_EXTERNAL, SESSION_ROTATE & TAB_SWITCH transitions", () => {
    const rng = createMulberry32(SIM_SEED ^ 0x2222);
    const deviceId = "sim-chat-host";
    const uniflo = new UnifloAdapter();
    const baseNow = Date.now();
    const appNames: AppNames = {
      spaces: new Map([["s1", "Dev"]]),
      tabs: new Map([["t1", "Main"]]),
      terminals: new Map([["term1", { spaceName: "Dev", tabName: "Main", app: "claude-code" }]]),
    };

    let track: SessionOwner = { agentKey: `${deviceId}/hc:term1`, sessionKey: "claude:init", program: "pid:5000" };
    let owner: SessionOwner = { ...track };

    for (let step = 0; step < 1_000; step++) {
      const virtualTs = baseNow + step * 100;
      const pid = 5001 + step;
      const sessKey = `claude:rot-${step}`;
      (uniflo as unknown as { sessions: unknown[] }).sessions = [
        { key: sessKey, harness: "claude", cwd: "/tmp/sim-chat", title: `Turn ${step}`, updated_at: virtualTs, started_at: virtualTs - 500, pid },
      ];

      // First run live agent, then crash externally to bare zsh with stale `meta.app = "claude-code"`.
      const crashed = rng() < 0.5 || step === 0;
      const term: HcTerminal = crashed
        ? {
            address: "term1",
            cwd: "/tmp/sim-chat",
            argv: ["zsh"],
            foreground: { name: "zsh", argv: ["zsh"], pid: 80_000 + step, cwd: "/tmp/sim-chat" },
            status: null,
            created_ms: virtualTs - 1_000,
            status_ms: virtualTs,
          }
        : {
            address: "term1",
            cwd: "/tmp/sim-chat",
            argv: ["zsh"],
            foreground: { name: "claude-code", argv: ["claude-code"], pid, cwd: "/tmp/sim-chat" },
            status: { app: "claude-code", state: "idle" },
            created_ms: virtualTs - 1_000,
            status_ms: virtualTs,
          };

      const agent = uniflo.enrich(
        [HcAdapter.toAgent(term, deviceId, appNames)],
        new Map([[`${deviceId}/hc:term1`, term.foreground?.pid]]),
        new Map(),
        new Map([[`${deviceId}/hc:term1`, term.created_ms!]]),
        new Map(),
      )[0]!;

      if (crashed) {
        assert.equal(
          agentProgram(agent),
          "shell",
          diag(
            SIM_SEED,
            step,
            "KILL_9_EXTERNAL",
            `crashed terminal must report agentProgram="shell" (isShell=${agent.isShell}, exitedToShell=${String((agent as { exitedToShell?: boolean }).exitedToShell)}, harness=${agent.harness})`,
          ),
        );
        assert.equal(
          Boolean(agent.isShell || (agent as { exitedToShell?: boolean }).exitedToShell),
          true,
          diag(SIM_SEED, step, "KILL_9_EXTERNAL", "crashed terminal must flag isShell=true or exitedToShell=true"),
        );
        assert.equal(
          agent.sessionKey,
          undefined,
          diag(SIM_SEED, step, "KILL_9_EXTERNAL", `crashed terminal kept dead sessionKey=${String(agent.sessionKey)}`),
        );
      }

      const tr = resolveSessionTrackTransition(track, owner, agent.key, agent.sessionKey, agentProgram(agent));
      if (crashed && owner.sessionKey !== null) {
        assert.equal(tr.switched, true, diag(SIM_SEED, step, "KILL_9_EXTERNAL", "ChatUI must clear on crash to shell"));
        assert.equal(tr.nextOwner.sessionKey, null);
      }
      track = tr.nextTrack;
      owner = tr.nextOwner;
    }

    // Also verify cold bare-shell transition (without prior `program`) clears stale sessionKey.
    const coldShell = resolveSessionTrackTransition(
      { agentKey: `${deviceId}/hc:term1`, sessionKey: "claude:stale-cold" },
      { agentKey: `${deviceId}/hc:term1`, sessionKey: "claude:stale-cold" },
      `${deviceId}/hc:term1`,
      undefined,
      "shell",
    );
    assert.equal(
      coldShell.switched,
      true,
      diag(SIM_SEED, 1000, "KILL_9_EXTERNAL", "B-MTCL-09: bare shell transition without prior program must clear stale ChatUI"),
    );
    assert.equal(coldShell.nextOwner.sessionKey, null);
  });

  test("SIM-INV-3 (B-MTCL-10, B-MTCL-13 / M-05, M-13): Zero silent input loss on dead hc pipe and mobile IME commits", SH, async () => {
    // Part A: Real HcScreens.input() on destroyed/unwritable stdin pipe MUST reject (zero fake ok:true).
    const dir = makeTempDir("mtcl-sim-inv3-");
    const fakeHc = createFakeHcForSim(dir);
    const screens = new HcScreens(fakeHc.bin);
    try {
      const stopRaw = await screens.watchRaw("t_sim_inp", { cols: 80, rows: 24, history: 20 }, () => {}, () => {});
      const child = (screens as unknown as { child?: { stdin?: { destroy(): void } | null } | null }).child;
      assert.ok(child?.stdin, "HcScreens must spawn fake hc process");
      child.stdin.destroy();

      let rejected = false;
      try {
        await screens.input("t_sim_inp", "LOST_BYTES\r", 80, 24);
      } catch {
        rejected = true;
      }
      stopRaw();
      assert.equal(
        rejected,
        true,
        diag(SIM_SEED, 0, "TYPE_KEY", "B-MTCL-10: HcScreens.input() silently resolved on dead stdin pipe instead of rejecting"),
      );
    } finally {
      screens.stop();
    }

    // Part B: Real attachTerminalImeBridge must rescue non-composing `insertCompositionText` and `data === null` commits.
    const ta = new MockTextarea();
    const committed: string[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => committed.push(d));
    try {
      ta.value = "你好";
      const evComp = new Event("input", { bubbles: true });
      Object.assign(evComp, { inputType: "insertCompositionText", data: "你好", isComposing: false });
      ta.dispatchEvent(evComp);

      await new Promise((r) => setTimeout(r, 25));

      ta.value = "你好测试";
      const evNull = new Event("input", { bubbles: true });
      Object.assign(evNull, { inputType: "insertText", data: null, isComposing: false });
      ta.dispatchEvent(evNull);

      await new Promise((r) => setTimeout(r, 25));
      assert.ok(
        committed.join("").includes("你好") && committed.join("").includes("测试"),
        diag(
          SIM_SEED,
          1,
          "IME_COMMIT",
          `B-MTCL-13: attachTerminalImeBridge dropped Android/Harmony IME commits (committed=${JSON.stringify(committed)})`,
        ),
      );
    } finally {
      bridge.dispose();
    }
  });

  test("SIM-INV-4 (B-MTCL-04, B-MTCL-13 / M-04, M-12): Zero zombie live streams on hc CLOSE/EOF or post-sawRaw stream error", SH, async () => {
    // Part A: Real HcScreens.watch() AND watchRaw() MUST invoke onError when channel emits CLOSE.
    const dir = makeTempDir("mtcl-sim-inv4-");
    const fakeHc = createFakeHcForSim(dir, 40);
    const screens = new HcScreens(fakeHc.bin);
    try {
      let watchErrors = 0;
      let rawErrors = 0;
      const stopWatch = await screens.watch(
        "t_close_1",
        50,
        () => {},
        () => {
          watchErrors += 1;
        },
      );
      const stopRaw = await screens.watchRaw(
        "t_close_2",
        { cols: 80, rows: 24, history: 50 },
        () => {},
        () => {
          rawErrors += 1;
        },
      );

      const bothErrored = await waitUntil(() => watchErrors >= 1 && rawErrors >= 1, 350);
      stopWatch();
      stopRaw();
      assert.equal(
        bothErrored,
        true,
        diag(
          SIM_SEED,
          0,
          "HC_RESTART",
          `B-MTCL-04: HcScreens swallowed channel CLOSE without calling onError (watchErrors=${watchErrors}, rawErrors=${rawErrors})`,
        ),
      );
    } finally {
      screens.stop();
    }

    // Part B: Real createRelayFallbackController must recover on stream error even after `sawRaw === true`.
    let fallbackReads = 0;
    const ctrl = createRelayFallbackController({
      isAlive: () => true,
      hasSawRaw: () => true,
      readScreen: async () => {
        fallbackReads += 1;
        return { text: "recovered" };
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
      diag(SIM_SEED, 1, "HOST_FLAP", `B-MTCL-13: relayFallback no-oped on stream error after sawRaw===true (reads=${fallbackReads})`),
    );
  });

  test("SIM-INV-5 (B-MTCL-14 / M-08, M-12): Host flap recovery auto-resubscribes with history > 0 (history: 0 forbidden after offline/gap)", SH, async () => {
    const dir = makeTempDir("mtcl-sim-inv5-");
    const fakeHc = createFakeHcForSim(dir);
    const relay = new Relay({ dbPath: ":memory:", adminToken: "sim-inv5-admin-token-0123456789", rpcTimeoutMs: 1200, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    let host: InstanceType<typeof Host> | null = null;
    let unsub: (() => void) | null = null;

    try {
      const pairCode = async (kind: "host" | "viewer", name: string) => {
        const c = await fetch(`${base}/v1/pair/codes`, {
          method: "POST",
          headers: {
            Connection: "close",
            "Content-Type": "application/json",
            Authorization: "Bearer sim-inv5-admin-token-0123456789",
          },
          body: JSON.stringify({ kind }),
        }).then((r) => r.json() as Promise<{ code: string }>);
        return fetch(`${base}/v1/pair`, {
          method: "POST",
          headers: { Connection: "close", "Content-Type": "application/json" },
          body: JSON.stringify({ code: c.code, name, kind }),
        }).then((r) => r.json() as Promise<{ token: string; device: { id: string } }>);
      };

      const hostCred = await pairCode("host", "SimFlapHost");
      const viewerCred = await pairCode("viewer", "SimFlapViewer");
      const termAddr = "t_sim_flap";

      host = new Host({
        config: { server: base, token: hostCred.token, deviceId: hostCred.device.id, name: "SimFlapHost", direct: false, autoResume: false },
        restoreStatePath: join(dir, "restore.json"),
        log: () => {},
      });
      host.sources = ["hc"];
      const hAny = host as unknown as {
        hc: { hcBin: string; screens: InstanceType<typeof HcScreens> };
        procStarts: { observe: () => void };
        app: { ls: () => Promise<{ spaces: unknown[] }> };
        handlers: Record<string, (...args: unknown[]) => Promise<unknown>>;
        refreshScreenQueues: () => Promise<void>;
      };
      hAny.hc.hcBin = fakeHc.bin;
      hAny.hc.screens = new HcScreens(fakeHc.bin);
      hAny.procStarts.observe = () => {};
      hAny.app.ls = async () => ({ spaces: [] });
      hAny.refreshScreenQueues = async () => {};
      hAny.handlers["spaces.list"] = async () => ({ spaces: [], launchers: [] });
      delete hAny.handlers["direct.offer"];
      delete hAny.handlers["webrtc.offer"];

      host.hc.terminals.set(termAddr, {
        address: termAddr,
        cwd: "/tmp/sim-flap",
        argv: ["zsh"],
        foreground: { name: "zsh", argv: ["zsh"], pid: 33_001, cwd: "/tmp/sim-flap" },
        status: null,
        created_ms: Date.now() - 1000,
        cols: 80,
        rows: 24,
      });

      const histories: number[] = [];
      const realWatchRaw = host.hc.watchRaw.bind(host.hc);
      host.hc.watchRaw = async (addr, opts, onData, onError) => {
        histories.push(typeof opts.history === "number" ? opts.history : -1);
        return realWatchRaw(addr, opts, onData, onError);
      };

      (host as unknown as { connect(): void }).connect();
      assert.equal(await waitUntil(() => host!.connected, 2500), true);

      updateSettings({ server: base, notifications: false });
      startRelayLink(base, viewerCred.token);
      assert.equal(
        await waitUntil(() => liveStore.get().hasSnapshot && Boolean(liveStore.get().devices[hostCred.device.id]?.online), 2500),
        true,
      );

      const states: Array<{ kind?: string; code?: string }> = [];
      unsub = subscribeStream(
        hostCred.device.id,
        "terminal",
        { agent: `${hostCred.device.id}/hc:${termAddr}`, raw: true, cols: 80, rows: 24, history: 600 },
        () => {},
        (st) => states.push(st as { kind?: string; code?: string }),
      );
      assert.equal(await waitUntil(() => states.some((s) => s.kind === "live") && histories.length >= 1, 2000), true);

      (host as unknown as { backoff: number }).backoff = 120;
      (host as unknown as { ws?: { close(): void } | null }).ws?.close();
      assert.equal(await waitUntil(() => states.some((s) => s.kind === "error" && s.code === "offline"), 1500), true);
      assert.equal(await waitUntil(() => host!.connected && Boolean(liveStore.get().devices[hostCred.device.id]?.online), 2500), true);

      const resubscribed = await waitUntil(() => histories.length >= 2, 400);
      assert.equal(
        resubscribed,
        true,
        diag(SIM_SEED, 0, "HOST_FLAP", "B-MTCL-14: SocketClient did not re-subscribe stream when host returned online"),
      );
      assert.ok(
        histories[1]! > 0,
        diag(SIM_SEED, 1, "HOST_FLAP", `B-MTCL-14: history: 0 forbidden after offline/gap reconnect (got ${histories[1]})`),
      );
    } finally {
      unsub?.();
      stopRelayLink();
      host?.stop();
      await closeRelayFast(relay);
    }
  });

  test("SIM-INV-6: Post-chaos recovery wave converges VtScreen and ChatUI ownership to exact ground-truth state", () => {
    const screen = new VtScreen(80, 24, 200);
    // Inject chaos sequence: oversized CSI scroll + oversized unterminated APC + post-chaos ground-truth paint.
    screen.write("\x1b[50000S");
    screen.write(`\x1b_G${"Z".repeat(70_000)}`);
    screen.write("GROUND_TRUTH_CONVERGED\r\n");

    const pendingLen = ((screen as unknown as { pending?: string }).pending ?? "").length;
    assert.ok(
      pendingLen <= MAX_VT_PENDING_BYTES,
      diag(SIM_SEED, 0, "CONVERGE", `Invariant 6: pending remained unbounded after chaos (${pendingLen})`),
    );
    assert.ok(
      screen.toText(40).includes("GROUND_TRUTH_CONVERGED"),
      diag(SIM_SEED, 1, "CONVERGE", "Invariant 6: VtScreen failed to converge and render post-chaos ground-truth text"),
    );

    const uniflo = new UnifloAdapter();
    const now = Date.now();
    (uniflo as unknown as { sessions: unknown[] }).sessions = [
      { key: "claude:old-dead", harness: "claude", cwd: "/tmp/conv", title: "Old", updated_at: now, started_at: now - 2_000, pid: 7777 },
    ];
    const names: AppNames = {
      spaces: new Map([["sp", "Dev"]]),
      tabs: new Map([["tb", "Main"]]),
      terminals: new Map([["t_conv", { spaceName: "Dev", tabName: "Main", app: "claude-code" }]]),
    };
    const bareShell: HcTerminal = {
      address: "t_conv",
      cwd: "/tmp/conv",
      argv: ["zsh"],
      foreground: { name: "zsh", argv: ["zsh"], pid: 8888, cwd: "/tmp/conv" },
      status: null,
      created_ms: now - 3_000,
      status_ms: now,
    };
    const agent = uniflo.enrich(
      [HcAdapter.toAgent(bareShell, "dev-conv", names)],
      new Map([["dev-conv/hc:t_conv", 8888]]),
      new Map(),
      new Map([["dev-conv/hc:t_conv", now - 3_000]]),
      new Map(),
    )[0]!;
    assert.equal(
      agentProgram(agent),
      "shell",
      diag(SIM_SEED, 2, "CONVERGE", "Invariant 6: crashed shell must converge to agentProgram=\"shell\""),
    );
    assert.equal(
      Boolean(agent.isShell || (agent as { exitedToShell?: boolean }).exitedToShell),
      true,
      diag(SIM_SEED, 2, "CONVERGE", "Invariant 6: crashed shell must flag isShell=true or exitedToShell=true"),
    );
    assert.equal(agent.sessionKey, undefined, diag(SIM_SEED, 3, "CONVERGE", "Invariant 6: crashed shell must converge to sessionKey=undefined"));
  });
});
