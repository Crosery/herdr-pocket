import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { WebSocket as WsType } from "ws";
import type { Agent, ConvEvent, ServerFrame } from "../../packages/protocol/src/index.ts";
import { Host } from "../../apps/hostd/src/host.ts";
import type { HcTerminal } from "../../apps/hostd/src/hc.ts";
import { InputWaits } from "../../apps/hostd/src/waiting.ts";
import { CONN_BUFFER_CLOSE_FACTOR, Relay, sendVerdict } from "../../apps/relay/src/server.ts";
import { hashToken, Store } from "../../apps/relay/src/store.ts";

// Resolve `ws` from apps/relay's workspace dependencies (pnpm strict layout, zero new deps).
const relayRequire = createRequire(new URL("../../apps/relay/package.json", import.meta.url));
const { WebSocket } = relayRequire("ws") as { WebSocket: typeof WsType };

const ADMIN = "sim-admin-token-0123456789abcdef";

/** Deterministic Mulberry32 PRNG — fully seeded, zero unseeded randomness. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function waitFor(pred: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function apiJson(base: string, path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: {
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function pair(base: string, kind: "host" | "viewer", name: string) {
  const code = await apiJson(base, "/v1/pair/codes", { token: ADMIN, body: { kind } });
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
    timeoutMs = 4000,
  ): Promise<Extract<ServerFrame, { type: T }>> {
    const idx = this.frames.findIndex((f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>));
    if (idx >= 0) {
      const [hit] = this.frames.splice(idx, 1);
      return Promise.resolve(hit as Extract<ServerFrame, { type: T }>);
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
      this.waiters.push({
        pred: (f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>),
        resolve: (f) => {
          clearTimeout(t);
          const pos = this.frames.indexOf(f);
          if (pos >= 0) this.frames.splice(pos, 1);
          resolve(f as Extract<ServerFrame, { type: T }>);
        },
      });
    });
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  sendRaw(raw: string | Buffer): void {
    this.ws.send(raw);
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

/** Creates an in-memory Host wired with stubbed hc/uniflo (zero real agents, zero subprocesses). */
function createHermeticHost(opts: {
  server: string;
  token: string;
  deviceId: string;
  name: string;
  screenLines: () => string[];
  sessionEvents?: () => ConvEvent[];
}): { host: Host; connect: () => void; emitScreen: (lines: string[]) => void } {
  const host = new Host({
    config: { server: opts.server, token: opts.token, deviceId: opts.deviceId, name: opts.name, direct: false },
    log: () => {},
  });
  host.sources = ["hc", "uniflo"];
  const fakeTerm: HcTerminal = {
    address: "term_sim_1",
    cwd: "/tmp/sim-workspace",
    status: { state: "idle", app: "claude" },
    labels: { where: "SimSpace / Main" },
    created_ms: 1_700_000_000_000,
  };
  host.hc.terminals.set(fakeTerm.address, fakeTerm);
  host.hc.read = async () => ({ text: opts.screenLines().join("\n"), ansi: opts.screenLines().join("\n") });
  host.hc.snapshotWithMeta = async () => ({ text: opts.screenLines().join("\n"), altScreen: false });
  host.hc.snapshotText = async () => opts.screenLines().join("\n");

  const listeners = new Set<(paint: { lines: string[]; text: string; cols: number; rows: number }) => void>();
  host.hc.watch = async (_id, _history, onPaint) => {
    listeners.add(onPaint);
    const lines = opts.screenLines();
    onPaint({ lines, text: lines.join("\n"), cols: 80, rows: 24 });
    return () => {
      listeners.delete(onPaint);
    };
  };

  // Stub uniflo in-memory session data (zero external daemon access).
  host.uniflo.enrich = (agents) => agents.map((a) => ({ ...a, sessionKey: "claude:sim-session-1" }));
  host.uniflo.events = async () => ({
    events: opts.sessionEvents ? opts.sessionEvents() : [],
    more: false,
    nextBefore: null,
  });
  host.uniflo.onEvents = () => () => {};

  return {
    host,
    connect: () => (host as unknown as { connect(): void }).connect(),
    emitScreen: (lines: string[]) => {
      for (const fn of listeners) fn({ lines, text: lines.join("\n"), cols: 80, rows: 24 });
    },
  };
}

describe("L5 Fault Simulation: Relay <-> Hostd resilience, recovery, and safety invariants", () => {
  test("relay restart never strands a host: host reconnects, re-publishes snapshot, and resumes RPCs", async () => {
    const dir = makeTempDir("pocket-sim-restart-");
    const dbPath = join(dir, "relay.db");
    let relay = new Relay({ dbPath, adminToken: ADMIN, rpcTimeoutMs: 1200, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    let currentLines = ["boot-line-1"];
    let hostBundle: ReturnType<typeof createHermeticHost> | null = null;
    let viewer1: SimViewer | null = null;
    let viewer2: SimViewer | null = null;

    try {
      const hostCred = await pair(base, "host", "SimMac");
      const viewerCred = await pair(base, "viewer", "SimPhone");

      hostBundle = createHermeticHost({
        server: base,
        token: hostCred.token,
        deviceId: hostCred.device.id,
        name: "SimMac",
        screenLines: () => currentLines,
      });
      hostBundle.connect();
      await waitFor(() => hostBundle!.host.connected, 3000, "initial host connect");

      viewer1 = await SimViewer.connect(base, viewerCred.token);
      const snap1 = await viewer1.next("snapshot");
      assert.equal(snap1.agents.length, 1);
      assert.equal(snap1.agents[0]!.deviceId, hostCred.device.id);
      assert.equal(snap1.agents[0]!.key, `${hostCred.device.id}/hc:term_sim_1`);

      // RPC works before restart.
      viewer1.send({ type: "rpc", id: "pre-1", to: hostCred.device.id, method: "terminal.read", params: { agent: "term_sim_1" } });
      const preRes = await viewer1.next("rpc_result", (f) => f.id === "pre-1");
      assert.equal((preRes.result as { text: string }).text, "boot-line-1");

      // Simulate full Relay process restart on the SAME SQLite DB and port.
      viewer1.close();
      viewer1 = null;
      await relay.close();
      await waitFor(() => !hostBundle!.host.connected, 2000, "host detects relay shutdown");

      currentLines = ["after-restart-line-2"];
      relay = new Relay({ dbPath, adminToken: ADMIN, rpcTimeoutMs: 1200, log: () => {} });
      const restartedPort = await relay.listen(port, "127.0.0.1");
      assert.equal(restartedPort, port);

      // Liveness judge: host reconnects on its own without manual intervention (1s initial backoff).
      await waitFor(() => hostBundle!.host.connected, 4500, "host automatic reconnect after relay restart");

      viewer2 = await SimViewer.connect(base, viewerCred.token);
      const snap2 = await viewer2.next("snapshot");
      // Snapshot may arrive just before or after host's agents frame; wait for host's agents if not yet in snapshot.
      const agentsAfter = snap2.agents.length
        ? snap2.agents
        : (await viewer2.next("agents", (f) => f.deviceId === hostCred.device.id && f.agents.length > 0)).agents;
      assert.equal(agentsAfter.length, 1);
      assert.equal(agentsAfter[0]!.deviceId, hostCred.device.id);

      // RPC succeeds post-restart with updated terminal state.
      viewer2.send({ type: "rpc", id: "post-1", to: hostCred.device.id, method: "terminal.read", params: { agent: "term_sim_1" } });
      const postRes = await viewer2.next("rpc_result", (f) => f.id === "post-1");
      assert.equal((postRes.result as { text: string }).text, "after-restart-line-2");
    } finally {
      viewer1?.close();
      viewer2?.close();
      hostBundle?.host.stop();
      await relay.close();
    }
  });

  test("stream drop recovers cleanly via RPC polling fallback without losing terminal or session state", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, rpcTimeoutMs: 1200, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    let screen = ["frame-1"];
    let conv: ConvEvent[] = [{ id: "e1", kind: "assistant_text", text: "first reply", ts: 1000 }];
    let hostBundle: ReturnType<typeof createHermeticHost> | null = null;
    let viewer: SimViewer | null = null;

    try {
      const hostCred = await pair(base, "host", "StreamHost");
      const viewerCred = await pair(base, "viewer", "StreamViewer");

      hostBundle = createHermeticHost({
        server: base,
        token: hostCred.token,
        deviceId: hostCred.device.id,
        name: "StreamHost",
        screenLines: () => screen,
        sessionEvents: () => conv,
      });
      hostBundle.connect();
      await waitFor(() => hostBundle!.host.connected, 3000, "host connected");

      viewer = await SimViewer.connect(base, viewerCred.token);
      await viewer.next("snapshot");

      // Open live terminal stream & receive initial + updated paint.
      viewer.send({ type: "stream_subscribe", id: "ts1", to: hostCred.device.id, stream: "terminal", params: { agent: "term_sim_1" } });
      const opened = await viewer.next("stream_open", (f) => f.id === "ts1");
      assert.equal(opened.error, undefined);
      const ev1 = await viewer.next("stream_event", (f) => f.id === "ts1");
      assert.equal((ev1.event as { screen: { text: string } }).screen.text, "frame-1");

      // Simulate stream unsubscribe / drop while new terminal & conversation data arrives on host.
      viewer.send({ type: "stream_unsubscribe", id: "ts1" });
      screen = ["frame-1", "frame-2-missed-during-drop"];
      conv = [
        { id: "e1", kind: "assistant_text", text: "first reply", ts: 1000 },
        { id: "e2", kind: "assistant_text", text: "second reply during drop", ts: 2000 },
      ];
      hostBundle.emitScreen(screen);

      // Recovery path: viewer falls back to RPC polling (`terminal.read` + `session.events`) and catches up completely.
      viewer.send({ type: "rpc", id: "poll-t", to: hostCred.device.id, method: "terminal.read", params: { agent: "term_sim_1" } });
      viewer.send({ type: "rpc", id: "poll-s", to: hostCred.device.id, method: "session.events", params: { agent: "term_sim_1" } });

      const tRes = await viewer.next("rpc_result", (f) => f.id === "poll-t");
      const sRes = await viewer.next("rpc_result", (f) => f.id === "poll-s");
      assert.equal((tRes.result as { text: string }).text, "frame-1\nframe-2-missed-during-drop");
      assert.equal((sRes.result as { events: ConvEvent[] }).events.length, 2);
      assert.equal((sRes.result as { events: ConvEvent[] }).events[1]!.id, "e2");
    } finally {
      viewer?.close();
      hostBundle?.host.stop();
      await relay.close();
    }
  });

  test("seeded fault storm: duplicate/out-of-order/malformed WS frames, reconnect flaps, and RPC timeout preserve safety & liveness", async () => {
    const SEED = 0x51a7f00d;
    const rng = createRng(SEED);
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, rpcTimeoutMs: 120, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;

    const hostCred = await pair(base, "host", "StormHost");
    const viewerCred = await pair(base, "viewer", "StormViewer");
    const peersToClose: SimViewer[] = [];

    try {
      let hostWs = await SimViewer.connect(base, hostCred.token);
      let viewerWs = await SimViewer.connect(base, viewerCred.token);
      peersToClose.push(hostWs, viewerWs);
      await Promise.all([hostWs.next("snapshot"), viewerWs.next("snapshot")]);

      // Wave 1: 40 seeded fault injections (truncated JSON, binary junk, unknown types, duplicate frames, spoofed ownership).
      for (let step = 0; step < 40; step++) {
        const pick = Math.floor(rng() * 6);
        if (pick === 0) {
          viewerWs.sendRaw("{truncated-" + step);
        } else if (pick === 1) {
          viewerWs.sendRaw(Buffer.from([0xde, 0xad, 0xbe, 0xef, step]));
        } else if (pick === 2) {
          viewerWs.send({ type: `unknown_op_${step}`, seq: step });
        } else if (pick === 3) {
          // Host sends agent list with forged deviceId & key; relay MUST rewrite ownership every time.
          hostWs.send({
            type: "agents",
            agents: [
              {
                key: `forged-${step}/hc:a${step}`,
                deviceId: `forged-${step}`,
                source: "hc",
                localId: `a${step}`,
                harness: "codex",
                status: "idle",
                isShell: false,
                updatedAt: step,
              } satisfies Partial<Agent>,
            ],
          });
          const seen = await viewerWs.next("agents", (f) => f.deviceId === hostCred.device.id);
          assert.equal(seen.agents[0]!.deviceId, hostCred.device.id, `ownership leak at seed=${SEED} step=${step}`);
          assert.equal(seen.agents[0]!.key, `${hostCred.device.id}/hc:a${step}`);
        } else if (pick === 4) {
          // Duplicate stream_unsubscribe & unknown rpc_result (out-of-order / replay).
          viewerWs.send({ type: "stream_unsubscribe", id: `ghost-${step}` });
          hostWs.send({ type: "rpc_result", id: `orphan-rpc-${step}`, result: { stale: true } });
        } else {
          // Duplicate stream_subscribe with same id returns bad_request on second subscribe without crashing.
          const sid = `dup-${step}`;
          viewerWs.send({ type: "stream_subscribe", id: sid, to: hostCred.device.id, stream: "terminal", params: { agent: "a0" } });
          await hostWs.next("stream_subscribe");
          viewerWs.send({ type: "stream_subscribe", id: sid, to: hostCred.device.id, stream: "terminal", params: { agent: "a0" } });
          const dupErr = await viewerWs.next("stream_open", (f) => f.id === sid && Boolean(f.error));
          assert.equal(dupErr.error?.code, "bad_request");
          viewerWs.send({ type: "stream_unsubscribe", id: sid });
          await hostWs.next("stream_unsubscribe");
        }
      }

      // Wave 2: RPC timeout when host drops frame silently (120ms timeout).
      viewerWs.send({ type: "rpc", id: "timeout-1", to: hostCred.device.id, method: "host.info", params: {} });
      await hostWs.next("rpc");
      const timedOut = await viewerWs.next("rpc_result", (f) => f.id === "timeout-1");
      assert.equal(timedOut.error?.code, "timeout");

      // Wave 3: Rapid host disconnect/reconnect flap storm (5 cycles) -> verify no ghost agents and full liveness.
      for (let cycle = 0; cycle < 5; cycle++) {
        hostWs.send({
          type: "agents",
          agents: [{ localId: `c${cycle}`, source: "hc", harness: "claude", status: "working", isShell: false, updatedAt: cycle }],
        });
        await viewerWs.next("agents", (f) => f.deviceId === hostCred.device.id && f.agents[0]?.localId === `c${cycle}`);

        hostWs.close();
        // Safety judge: offline host clears its agents from all viewers.
        const cleared = await viewerWs.next("agents", (f) => f.deviceId === hostCred.device.id && f.agents.length === 0);
        assert.deepEqual(cleared.agents, []);

        hostWs = await SimViewer.connect(base, hostCred.token);
        peersToClose.push(hostWs);
        await hostWs.next("snapshot");
      }

      // Liveness judge: after the entire fault storm, normal RPC roundtrip succeeds cleanly.
      viewerWs.send({ type: "rpc", id: "heal-1", to: hostCred.device.id, method: "host.info", params: {} });
      const fwd = await hostWs.next("rpc");
      hostWs.send({ type: "rpc_result", id: fwd.id, result: { healed: true } });
      const healed = await viewerWs.next("rpc_result", (f) => f.id === "heal-1");
      assert.deepEqual(healed.result, { healed: true });
    } finally {
      for (const p of peersToClose) p.close();
      await relay.close();
    }
  });

  test("discrete-event virtual-clock DST: 250 seeded ticks verify backpressure, wait-queue convergence, and token rotation invariants", async () => {
    const SEED = 0x20261201;
    const rng = createRng(SEED);
    const store = new Store(":memory:");
    const waits = new InputWaits({ idleGraceMs: 2000, sessionGraceMs: 4000, landMs: 500, maxAgeMs: 12_000 });

    try {
      // Seed devices & verify hash/rotation safety across virtual ticks.
      const hostDev = store.createDevice({ name: "DstHost", kind: "host" });
      let activeToken = hostDev.token;
      const revokedTokens = new Set<string>();

      let virtualNow = 100_000;
      let socketBuffered = 0;
      const bufferLimit = 64 * 1024;
      let sentCount = 0;
      let droppedStreams = 0;
      let closedCount = 0;
      const agentKey = `${hostDev.device.id}/hc:dst1`;
      let status: Agent["status"] = "working";

      for (let tick = 0; tick < 250; tick++) {
        virtualNow += 100 + Math.floor(rng() * 400);
        const op = Math.floor(rng() * 5);

        if (op === 0) {
          // Enqueue waiting input while working.
          status = "working";
          waits.add(agentKey, `q-${tick}`, `command ${tick}`, virtualNow);
        } else if (op === 1) {
          // Flip status & settle with virtual clock.
          status = rng() < 0.5 ? "idle" : "working";
          const ag: Agent = {
            key: agentKey,
            deviceId: hostDev.device.id,
            source: "hc",
            localId: "dst1",
            harness: "codex",
            status,
            isShell: false,
            updatedAt: virtualNow,
          };
          await waits.settle([ag], async () => [], virtualNow);
        } else if (op === 2) {
          // Simulate congested backpressure burst & slow drain on relay socket using real `sendVerdict`.
          const frameBytes = 16_384 + Math.floor(rng() * 65_536);
          const frameType = rng() < 0.5 ? "stream_event" : "rpc_result";
          const verdict = sendVerdict(socketBuffered, frameBytes, frameType, bufferLimit);
          if (verdict === "send") {
            assert.ok(
              socketBuffered + frameBytes <= bufferLimit * CONN_BUFFER_CLOSE_FACTOR,
              `sendVerdict violated upper cap at seed=${SEED} tick=${tick}`,
            );
            socketBuffered += frameBytes;
            sentCount++;
          } else if (verdict === "drop") {
            assert.equal(frameType, "stream_event", "only stream_event frames may be dropped");
            droppedStreams++;
          } else {
            assert.ok(socketBuffered + frameBytes > bufferLimit * CONN_BUFFER_CLOSE_FACTOR);
            closedCount++;
            socketBuffered = 0; // reconnect resets socket buffer
          }
          // Congested link drains slowly each tick so drop and close thresholds are both exercised.
          socketBuffered = Math.max(0, socketBuffered - Math.floor(rng() * 12_000));
        } else if (op === 3) {
          // Rotate device token & assert safety judge: old token dead, new token valid & hashed differently.
          const prev = activeToken;
          const next = store.rotateDeviceToken(hostDev.device.id);
          assert.ok(next);
          assert.equal(next.device.id, hostDev.device.id);
          assert.notEqual(hashToken(next.token), hashToken(prev));
          revokedTokens.add(prev);
          activeToken = next.token;
          assert.equal(store.deviceByToken(prev), null, `revoked token remained valid at tick=${tick}`);
          assert.equal(store.deviceByToken(activeToken)?.id, hostDev.device.id);
        } else {
          // Audit all previously revoked tokens remain dead.
          for (const dead of revokedTokens) {
            assert.equal(store.deviceByToken(dead), null);
          }
        }
      }

      // Liveness convergence judge: jump virtual clock past maxAgeMs and verify waits drain completely to 0.
      virtualNow += 30_000;
      const finalAgent: Agent = {
        key: agentKey,
        deviceId: hostDev.device.id,
        source: "hc",
        localId: "dst1",
        harness: "codex",
        status: "idle",
        isShell: false,
        updatedAt: virtualNow,
      };
      await waits.settle([finalAgent], async () => [], virtualNow);
      assert.equal(waits.list(agentKey).length, 0, "waiting queue must converge to empty after virtual time advance");
      assert.ok(sentCount > 0, `expected backpressure DST to send frames, got ${sentCount}`);
      assert.ok(droppedStreams > 0, `expected backpressure DST to exercise stream drops, got ${droppedStreams}`);
      assert.ok(closedCount > 0, `expected backpressure DST to exercise slow-consumer close, got ${closedCount}`);
    } finally {
      store.close();
    }
  });
});
