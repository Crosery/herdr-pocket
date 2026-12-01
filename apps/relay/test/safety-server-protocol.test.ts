import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import type { Agent, ServerFrame } from "@herdr-pocket/protocol";
import { CONN_BUFFER_CLOSE_FACTOR, DEFAULT_CONN_BUFFER_BYTES, Relay, sendVerdict } from "../src/server.ts";

const ADMIN = "safety-admin-token-0123456789abcdef";

class WsPeer {
  readonly ws: WebSocket;
  readonly frames: ServerFrame[] = [];
  closeInfo: { code: number; reason: string } | null = null;
  private waiters: Array<{ pred: (f: ServerFrame) => boolean; resolve: (f: ServerFrame) => void }> = [];
  private closeWaiters: Array<(info: { code: number; reason: string }) => void> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString()) as ServerFrame;
      this.frames.push(f);
      this.waiters = this.waiters.filter((w) => (w.pred(f) ? (w.resolve(f), false) : true));
    });
    ws.on("close", (code, reason) => {
      const info = { code, reason: reason.toString() };
      this.closeInfo = info;
      for (const fn of this.closeWaiters.splice(0)) fn(info);
    });
  }

  static connect(base: string, token: string, path = "/v1/ws"): Promise<WsPeer> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const peer = new WsPeer(ws);
      ws.once("open", () => resolve(peer));
      ws.once("error", reject);
      ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
  }

  next<T extends ServerFrame["type"]>(
    type: T,
    pred: (f: Extract<ServerFrame, { type: T }>) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<Extract<ServerFrame, { type: T }>> {
    const idx = this.frames.findIndex((f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>));
    if (idx >= 0) {
      const [hit] = this.frames.splice(idx, 1);
      return Promise.resolve(hit as Extract<ServerFrame, { type: T }>);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
      this.waiters.push({
        pred: (f) => f.type === type && pred(f as Extract<ServerFrame, { type: T }>),
        resolve: (f) => {
          clearTimeout(timer);
          const pos = this.frames.indexOf(f);
          if (pos >= 0) this.frames.splice(pos, 1);
          resolve(f as Extract<ServerFrame, { type: T }>);
        },
      });
    });
  }

  waitClose(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for ws close")), timeoutMs);
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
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

describe("Relay sendVerdict boundary transitions", () => {
  test("exact off-by-one thresholds around limit and CONN_BUFFER_CLOSE_FACTOR * limit", () => {
    const L = DEFAULT_CONN_BUFFER_BYTES;
    const closeAt = L * CONN_BUFFER_CLOSE_FACTOR;

    // Below, at, and above `limit`.
    assert.equal(sendVerdict(L - 10, 9, "stream_event", L), "send");
    assert.equal(sendVerdict(L - 10, 10, "stream_event", L), "send");
    assert.equal(sendVerdict(L - 10, 11, "stream_event", L), "drop");
    // Non-stream control frames stay "send" between limit and closeAt.
    assert.equal(sendVerdict(L - 10, 11, "rpc_result", L), "send");
    assert.equal(sendVerdict(closeAt - 10, 10, "rpc_result", L), "send");
    assert.equal(sendVerdict(closeAt - 10, 10, "stream_event", L), "drop");
    // Strictly above closeAt closes any socket regardless of frame type.
    assert.equal(sendVerdict(closeAt - 10, 11, "rpc_result", L), "close");
    assert.equal(sendVerdict(closeAt - 10, 11, "stream_event", L), "close");
  });
});

describe("Relay security isolation, ownership rewrite, multiplexing, and rate limits", () => {
  let relay: Relay;
  let base: string;

  before(async () => {
    relay = new Relay({
      dbPath: ":memory:",
      adminToken: ADMIN,
      publicUrl: "https://pocket.example.com",
      trustProxy: true,
      rpcTimeoutMs: 1200,
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await relay.close();
  });

  async function api(
    path: string,
    opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) {
    const res = await fetch(`${base}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers: {
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json: json as Record<string, unknown> };
  }

  async function pairDevice(kind: "host" | "viewer", name: string, ip = "203.0.113.10") {
    const code = await api("/v1/pair/codes", { token: ADMIN, body: { kind } });
    assert.equal(code.status, 200);
    const paired = await api("/v1/pair", {
      body: { code: code.json.code, name, kind },
      headers: { "X-Forwarded-For": ip },
    });
    assert.equal(paired.status, 200);
    return paired.json as { token: string; device: { id: string; kind: string; name: string } };
  }

  test("device-role isolation blocks hosts from viewer/admin endpoints and viewers from admin/host actions", async () => {
    const host = await pairDevice("host", "IsoHost");
    const viewer = await pairDevice("viewer", "IsoViewer");

    // Unauthenticated rejected everywhere protected.
    for (const p of ["/v1/devices", "/v1/logs", "/v1/admin/overview", "/v1/assistant", "/v1/transcribe", "/v1/tutorial", "/v1/voiceprint"]) {
      assert.equal((await api(p)).status, 401, `expected 401 without token on ${p}`);
    }

    // Host rejected from viewer-only and admin endpoints.
    assert.equal((await api("/v1/assistant", { token: host.token })).status, 401);
    assert.equal((await api("/v1/transcribe", { token: host.token })).status, 401);
    assert.equal((await api("/v1/identity/passkey/options", { method: "POST", token: host.token, body: {} })).status, 401);
    assert.equal((await api("/v1/admin/overview", { token: host.token })).status, 401);
    await assert.rejects(WsPeer.connect(base, host.token, "/v1/notify"), /HTTP 403/);
    await assert.rejects(WsPeer.connect(base, host.token, "/v1/assistant/live"), /HTTP 403/);

    // Viewer rejected from admin overview.
    assert.equal((await api("/v1/admin/overview", { token: viewer.token })).status, 401);

    // Admin rejected from device-only endpoints (WS and log upload).
    await assert.rejects(WsPeer.connect(base, ADMIN, "/v1/ws"), /HTTP 401/);
    assert.equal((await api("/v1/logs", { token: ADMIN, body: { entries: [{ msg: "x" }] } })).status, 400);
    assert.equal((await api("/v1/admin/overview", { token: ADMIN })).status, 200);
  });

  test("ownership rewriting, MAX_AGENTS cap, cross-host spoof rejection, and multi-viewer stream ID multiplexing", async () => {
    const hostA = await pairDevice("host", "HostA");
    const hostB = await pairDevice("host", "HostB");
    const viewer1 = await pairDevice("viewer", "Viewer1");
    const viewer2 = await pairDevice("viewer", "Viewer2");

    const ha = await WsPeer.connect(base, hostA.token);
    const hb = await WsPeer.connect(base, hostB.token);
    const v1 = await WsPeer.connect(base, viewer1.token);
    const v2 = await WsPeer.connect(base, viewer2.token);
    try {
      await Promise.all([ha.next("snapshot"), hb.next("snapshot"), v1.next("snapshot"), v2.next("snapshot")]);

      // Host A sends 2010 agents including forged ownership and invalid entries -> capped at 2000, invalid dropped, ownership rewritten.
      const crafted: unknown[] = [
        null,
        { localId: 123, source: "hc" },
        { localId: "missing-source" },
        ...Array.from({ length: 2010 }, (_, i) => ({
          key: `${hostB.device.id}/hc:t${i}`,
          deviceId: hostB.device.id,
          source: "hc",
          localId: `t${i}`,
          harness: "codex",
          status: "idle",
          isShell: false,
          updatedAt: 1,
        } satisfies Partial<Agent>)),
      ];
      ha.send({ type: "agents", agents: crafted });
      const pub = await v1.next("agents", (f) => f.deviceId === hostA.device.id);
      assert.equal(pub.agents.length, 1997, "3 invalid entries inside first 2000 slice are filtered out");
      assert.ok(pub.agents.every((a) => a.deviceId === hostA.device.id && a.key.startsWith(`${hostA.device.id}/hc:`)));

      // Cross-host RPC spoof: Viewer 1 calls Host A; Host B tries to answer with the relay RPC id -> ignored.
      v1.send({ type: "rpc", id: "req-1", to: hostA.device.id, method: "host.info", params: {} });
      const rpcAtA = await ha.next("rpc");
      hb.send({ type: "rpc_result", id: rpcAtA.id, result: { spoofed: true } });
      ha.send({ type: "rpc_result", id: rpcAtA.id, result: { genuine: true } });
      const res1 = await v1.next("rpc_result", (f) => f.id === "req-1");
      assert.deepEqual(res1.result, { genuine: true });

      // Two viewers subscribe with identical caller stream id "s1" to Host A -> relay namespaces relayId cleanly.
      v1.send({ type: "stream_subscribe", id: "s1", to: hostA.device.id, stream: "terminal", params: { agent: "t0" } });
      const sub1 = await ha.next("stream_subscribe");
      v2.send({ type: "stream_subscribe", id: "s1", to: hostA.device.id, stream: "terminal", params: { agent: "t0" } });
      const sub2 = await ha.next("stream_subscribe");
      assert.notEqual(sub1.id, sub2.id, "duplicate caller stream ids across viewers must get distinct relay ids");

      // Host B cannot spoof stream_event for Host A's stream.
      hb.send({ type: "stream_event", id: sub1.id, event: { kind: "terminal", spoofed: true } });
      ha.send({ type: "stream_open", id: sub1.id, result: { kind: "terminal", owner: "v1" } });
      ha.send({ type: "stream_open", id: sub2.id, result: { kind: "terminal", owner: "v2" } });
      assert.deepEqual((await v1.next("stream_open")).result, { kind: "terminal", owner: "v1" });
      assert.deepEqual((await v2.next("stream_open")).result, { kind: "terminal", owner: "v2" });

      // Unsubscribing Viewer 1 leaves Viewer 2's stream delivering events cleanly.
      v1.send({ type: "stream_unsubscribe", id: "s1" });
      const unsubAtA = await ha.next("stream_unsubscribe");
      assert.equal(unsubAtA.id, sub1.id);
      ha.send({ type: "stream_event", id: sub2.id, event: { kind: "alive", at: 42 } });
      const ev2 = await v2.next("stream_event");
      assert.equal(ev2.id, "s1");
      assert.deepEqual(ev2.event, { kind: "alive", at: 42 });

      // Malformed non-JSON WS frame returns bad_request without dropping connection; unknown type is ignored.
      v1.ws.send("{not-valid-json");
      const badErr = await v1.next("error");
      assert.equal(badErr.error.code, "bad_request");
      v1.send({ type: "future_extension_frame", foo: 1 });
      v1.send({ type: "ping", t: 777 });
      const pong = await v1.next("pong");
      assert.equal(pong.t, 777);
    } finally {
      ha.close();
      hb.close();
      v1.close();
      v2.close();
    }
  });

  test("viewer connection cap (8) evicts oldest with 4000, and device revocation closes with 4001 & fails in-flight RPCs", async () => {
    const viewer = await pairDevice("viewer", "MultiTab");
    const conns: WsPeer[] = [];
    try {
      for (let i = 0; i < 8; i++) {
        const c = await WsPeer.connect(base, viewer.token);
        await c.next("welcome");
        conns.push(c);
      }
      // 9th connection must evict conns[0] with 4000 "replaced".
      const ninth = await WsPeer.connect(base, viewer.token);
      await ninth.next("welcome");
      conns.push(ninth);
      const evicted = await conns[0]!.waitClose();
      assert.equal(evicted.code, 4000);
      assert.equal(evicted.reason, "replaced");
    } finally {
      for (const c of conns) c.close();
    }

    // Revoking a host with an in-flight RPC closes its socket (4001) and fails the caller with "offline".
    const host = await pairDevice("host", "RevokeHost");
    const v = await pairDevice("viewer", "RevokeCaller");
    const hc = await WsPeer.connect(base, host.token);
    const vc = await WsPeer.connect(base, v.token);
    try {
      await Promise.all([hc.next("snapshot"), vc.next("snapshot")]);
      vc.send({ type: "rpc", id: "rev-1", to: host.device.id, method: "host.info", params: {} });
      await hc.next("rpc");

      const del = await api(`/v1/devices/${host.device.id}`, { method: "DELETE", token: ADMIN });
      assert.equal(del.status, 200);

      const [closed, rpcErr] = await Promise.all([hc.waitClose(), vc.next("rpc_result", (f) => f.id === "rev-1")]);
      assert.equal(closed.code, 4001);
      assert.equal(rpcErr.error?.code, "offline");
      assert.equal((await api("/v1/devices", { token: host.token })).status, 401);
    } finally {
      hc.close();
      vc.close();
    }
  });

  test("HTTP pairing/join rate limits, tutorial monotonicity/reset, and voiceprint validation", async () => {
    // 10 bad pair attempts from same client IP -> 11th returns 429.
    const bruteIp = "198.51.100.77";
    for (let i = 0; i < 10; i++) {
      const r = await api("/v1/pair", {
        body: { code: "MEOW-0000", name: "Attacker", kind: "viewer" },
        headers: { "X-Forwarded-For": bruteIp },
      });
      assert.equal(r.status, 401);
    }
    const blocked = await api("/v1/pair", {
      body: { code: "MEOW-0000", name: "Attacker", kind: "viewer" },
      headers: { "X-Forwarded-For": bruteIp },
    });
    assert.equal(blocked.status, 429);

    // Join cap: max 5 pending requests per IP -> 6th returns 429.
    const joinIp = "198.51.100.88";
    for (let i = 0; i < 5; i++) {
      const jr = await api("/v1/join", {
        body: { name: `Joiner ${i}`, kind: "viewer" },
        headers: { "X-Forwarded-For": joinIp },
      });
      assert.equal(jr.status, 200);
    }
    const joinBlocked = await api("/v1/join", {
      body: { name: "Joiner 6", kind: "viewer" },
      headers: { "X-Forwarded-For": joinIp },
    });
    assert.equal(joinBlocked.status, 429);

    // Tutorial state: monotonic without reset, allows downgrade with reset: true.
    const viewer = await pairDevice("viewer", "TutorialViewer", "203.0.113.55");
    assert.equal((await api("/v1/tutorial", { method: "PUT", token: viewer.token, body: { status: 3 } })).status, 400);
    assert.equal((await api("/v1/tutorial", { method: "PUT", token: viewer.token, body: { status: 2 } })).json.status, 2);
    assert.equal((await api("/v1/tutorial", { method: "PUT", token: viewer.token, body: { status: 1 } })).json.status, 2);
    assert.equal((await api("/v1/tutorial", { method: "PUT", token: viewer.token, body: { status: 0, reset: true } })).json.status, 0);

    // Voiceprint: embedding <64 rejected (400), >=64 stored and deletable.
    assert.equal(
      (await api("/v1/voiceprint", { method: "PUT", token: viewer.token, body: { voiceprint: { embedding: new Array(63).fill(0.1) } } })).status,
      400,
    );
    assert.equal(
      (await api("/v1/voiceprint", { method: "PUT", token: viewer.token, body: { voiceprint: { embedding: new Array(64).fill(0.1) }, sampleBase64: "AA==" } })).status,
      200,
    );
    const vpGet = await api("/v1/voiceprint", { token: viewer.token });
    assert.equal(vpGet.status, 200);
    assert.equal(vpGet.json.sampleBase64, "AA==");
    assert.equal((await api("/v1/voiceprint", { method: "DELETE", token: viewer.token })).status, 200);
    assert.equal((await api("/v1/voiceprint", { token: viewer.token })).json.voiceprint, null);
  });
});
