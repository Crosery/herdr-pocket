import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { Relay } from "../src/server.ts";
import {
  HOST_PRESENCE_GRACE_MS,
  getHostResumeGraceManager,
  setHostResumeGraceMsForRelay,
} from "../src/hostResumeGrace.ts";
import {
  HOST_EVENTS_BREAKER_COOLDOWN_MS,
  HOST_EVENTS_BREAKER_THRESHOLD,
  HostEventsCircuitBreaker,
} from "../src/assistant/hostRpcBreaker.ts";

const ADMIN = "test-admin-b32-presence-grace";

class WsClient {
  ws: WebSocket;
  queue: Record<string, unknown>[] = [];
  waiters: Array<{
    pred: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const f = JSON.parse(String(raw)) as Record<string, unknown>;
      const idx = this.waiters.findIndex((w) => w.pred(f));
      if (idx >= 0) {
        const w = this.waiters.splice(idx, 1)[0]!;
        clearTimeout(w.timer);
        w.resolve(f);
      } else {
        this.queue.push(f);
      }
    });
  }

  static async open(port: number, token: string): Promise<WsClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { Authorization: `Bearer ${token}` } });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new WsClient(ws);
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  next(pred: (f: Record<string, unknown>) => boolean, timeoutMs = 4_000): Promise<Record<string, unknown>> {
    const idx = this.queue.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.queue.splice(idx, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error("timeout waiting for WS frame"));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  close(): void {
    this.ws.close();
  }
}

describe("b32 Relay presence grace & Assistant session.events circuit breaker", () => {
  test("abnormal host drop without portal streams preserves agents snapshot for 25s grace and resumes cleanly without agents:[] wipe", async (t) => {
    assert.ok(HOST_PRESENCE_GRACE_MS >= 25_000 && HOST_PRESENCE_GRACE_MS <= 30_000);
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      getHostResumeGraceManager(relay).disposeAll();
      await relay.close();
    });

    const host = relay.store.createDevice({ name: "studio-mac", kind: "host" });
    const viewer = relay.store.createDevice({ name: "phone-viewer", kind: "viewer" });
    const h1 = await WsClient.open(port, host.token);
    const v1 = await WsClient.open(port, viewer.token);
    t.after(() => { h1.close(); v1.close(); });
    await Promise.all([h1.next((f) => f.type === "snapshot"), v1.next((f) => f.type === "snapshot")]);

    h1.send({
      type: "agents",
      agents: [
        { localId: "a1", source: "hc", name: "agent-alpha", status: "working" },
        { localId: "a2", source: "hc", name: "agent-beta", status: "idle" },
      ],
    });
    const pub = await v1.next((f) => f.type === "agents" && Array.isArray(f.agents) && f.agents.length === 2);
    assert.equal((pub.agents as unknown[]).length, 2);

    // Unplanned drop (code 1006 via terminate) with zero portal streams -> enters presence grace!
    h1.ws.terminate();
    const reconnecting = await v1.next(
      (f) => f.type === "device" && (f.device as { id?: string; connectionState?: string })?.id === host.device.id && (f.device as { connectionState?: string }).connectionState === "reconnecting",
      2_000,
    );
    const dev = reconnecting.device as { online?: boolean; connectionState?: string; graceExpiresAt?: number };
    assert.equal(dev.online, true, "device must remain visible as reconnecting during presence grace");
    assert.equal(dev.connectionState, "reconnecting");
    assert.ok(typeof dev.graceExpiresAt === "number" && dev.graceExpiresAt > Date.now());

    const mgr = getHostResumeGraceManager(relay);
    assert.equal(mgr.hasPresenceGrace(host.device.id), true);
    assert.equal(mgr.hasPendingGrace(host.device.id), false, "portal stream grace contract remains separate");
    assert.equal(
      v1.queue.some((f) => f.type === "agents" && f.deviceId === host.device.id && Array.isArray(f.agents) && f.agents.length === 0),
      false,
      "Relay MUST NOT broadcast agents:[] wipe during presence grace",
    );

    // Host reconnects within grace window -> returns to online with zero agents:[] wipe ever broadcast.
    const h2 = await WsClient.open(port, host.token);
    t.after(() => h2.close());
    await h2.next((f) => f.type === "snapshot");
    const backOnline = await v1.next(
      (f) => f.type === "device" && (f.device as { id?: string; connectionState?: string })?.id === host.device.id && (f.device as { connectionState?: string }).connectionState === "online",
      2_000,
    );
    assert.equal((backOnline.device as { online?: boolean }).online, true);
    assert.equal(mgr.hasPresenceGrace(host.device.id), false);
    assert.equal(
      v1.queue.some((f) => f.type === "agents" && f.deviceId === host.device.id && Array.isArray(f.agents) && f.agents.length === 0),
      false,
    );
  });

  test("presence grace expires cleanly to offline + agents:[] when host never returns", async (t) => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    setHostResumeGraceMsForRelay(relay, 160);
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      getHostResumeGraceManager(relay).disposeAll();
      await relay.close();
    });

    const host = relay.store.createDevice({ name: "gone-mac", kind: "host" });
    const viewer = relay.store.createDevice({ name: "gone-viewer", kind: "viewer" });
    const h = await WsClient.open(port, host.token);
    const v = await WsClient.open(port, viewer.token);
    t.after(() => { h.close(); v.close(); });
    await Promise.all([h.next((f) => f.type === "snapshot"), v.next((f) => f.type === "snapshot")]);

    h.send({ type: "agents", agents: [{ localId: "g1", source: "hc", name: "worker", status: "idle" }] });
    await v.next((f) => f.type === "agents" && Array.isArray(f.agents) && f.agents.length === 1);

    h.ws.terminate();
    await v.next(
      (f) => f.type === "device" && (f.device as { connectionState?: string })?.connectionState === "reconnecting",
      2_000,
    );
    const cleared = await v.next(
      (f) => f.type === "agents" && f.deviceId === host.device.id && Array.isArray(f.agents) && f.agents.length === 0,
      2_000,
    );
    assert.equal((cleared.agents as unknown[]).length, 0);
    const off = await v.next(
      (f) => f.type === "device" && (f.device as { id?: string; online?: boolean })?.id === host.device.id && (f.device as { online?: boolean }).online === false,
      2_000,
    );
    assert.equal((off.device as { connectionState?: string }).connectionState, "offline");
    assert.equal(getHostResumeGraceManager(relay).presencePendingCount(), 0);
  });

  test("HostEventsCircuitBreaker opens for 30s after 2 consecutive timeouts per host and resets on success", () => {
    assert.equal(HOST_EVENTS_BREAKER_THRESHOLD, 2);
    assert.equal(HOST_EVENTS_BREAKER_COOLDOWN_MS, 30_000);

    const breaker = new HostEventsCircuitBreaker();
    let now = 100_000;

    // 1st timeout does not open breaker yet.
    const r1 = breaker.recordError("host-a", Object.assign(new Error("timed out"), { code: "timeout" }), now);
    assert.equal(r1.opened, false);
    assert.equal(breaker.check("host-a", now).open, false);

    // Non-timeout error (e.g. bad_request) does not advance timeout breaker.
    const rNon = breaker.recordError("host-a", Object.assign(new Error("invalid agent"), { code: "bad_request" }), now);
    assert.equal(rNon.opened, false);

    // 2nd consecutive timeout opens 30s circuit for host-a only.
    now += 1_000;
    const r2 = breaker.recordError("host-a", new Error("电脑端没有及时回应"), now);
    assert.equal(r2.opened, true);
    assert.equal(breaker.check("host-a", now + 5_000).open, true);
    assert.equal(breaker.check("host-a", now + 5_000).remainingMs, 25_000);
    assert.equal(breaker.check("host-b", now + 5_000).open, false, "other hosts remain isolated");

    // After 30s cooldown, half-open probe is permitted and success resets completely.
    now += HOST_EVENTS_BREAKER_COOLDOWN_MS + 1;
    assert.equal(breaker.check("host-a", now).open, false);
    breaker.recordSuccess("host-a");
    assert.equal(breaker.check("host-a", now).consecutiveTimeouts, 0);
  });
});
