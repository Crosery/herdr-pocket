/**
 * Permanent P0 Regression & Stress Suite (Track 7 - Relay 30s Host Resume Grace Window):
 * 1. Brief host network blip while active streams exist preserves viewer stream subscriptions
 *    across the `HOST_RESUME_GRACE_MS` (30s) window, rebinds streams seamlessly when host
 *    reconnects within grace, sends `host_resumed` notification, and delivers live events.
 * 2. When host does NOT reconnect before grace expires, streams are torn down with `offline`,
 *    agents clear cleanly, and 0 pending timers remain.
 * 3. Direct replacement (`4000 "replaced"`) while an earlier host socket is still live continues
 *    to immediately supersede the old socket and end its streams.
 * 4. 50-concurrent host/viewer blip-and-resume stress test verifies 100% stream preservation,
 *    zero cross-host contamination, and zero timer leaks.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { HOST_RESUME_GRACE_MS } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import {
  HostResumeGraceManager,
  getHostResumeGraceManager,
  setHostResumeGraceMsForRelay,
} from "../src/hostResumeGrace.ts";

const ADMIN = "test-admin-grace-secret";

class WsClient {
  ws: WebSocket;
  queue: Record<string, unknown>[] = [];
  waiters: Array<{ pred: (f: Record<string, unknown>) => boolean; resolve: (f: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];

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

describe("P0 Track 7: Relay 30s Host Resume Grace Window & 50-Host Concurrent Blip Stress", () => {
  test("1. Default grace constant is 30_000ms and live Relay preserves & rebinds active streams across brief host reconnect", async (t) => {
    assert.equal(HOST_RESUME_GRACE_MS, 30_000);
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      getHostResumeGraceManager(relay).disposeAll();
      await relay.close();
    });

    const host = relay.store.createDevice({ name: "grace-mac", kind: "host" });
    const viewer = relay.store.createDevice({ name: "grace-viewer", kind: "viewer" });
    const h1 = await WsClient.open(port, host.token);
    const v1 = await WsClient.open(port, viewer.token);
    t.after(() => { h1.close(); v1.close(); });
    await Promise.all([
      h1.next((f) => f.type === "snapshot"),
      v1.next((f) => f.type === "snapshot"),
    ]);

    // Viewer opens an active portal stream to host (sync first-connect grace, no prior warmup!)
    v1.send({ type: "stream_subscribe", id: "portal-s1", to: host.device.id, stream: "portal", params: { portalId: "p1", fps: 30 } });
    const sub = await h1.next((f) => f.type === "stream_subscribe");
    h1.send({ type: "stream_open", id: String(sub.id), result: { kind: "portal" } });
    const opened = await v1.next((f) => f.type === "stream_open" && f.id === "portal-s1");
    assert.equal(opened.error, undefined);

    // Host socket drops briefly (network blip) -> must stay in 30s grace without closing viewer stream
    h1.ws.terminate();
    await new Promise((r) => setTimeout(r, 80));
    const mgr = getHostResumeGraceManager(relay);
    assert.equal(mgr.hasPendingGrace(host.device.id), true, "host with active stream must enter 30s grace window");
    assert.equal(
      v1.queue.some((f) => f.type === "stream_open" && Boolean(f.error)),
      false,
      "viewer stream must NOT be torn down during 30s grace window",
    );

    // A second viewer joining mid-grace must also be told the host is online when it resumes
    const viewer2 = relay.store.createDevice({ name: "grace-viewer-2", kind: "viewer" });
    const v2 = await WsClient.open(port, viewer2.token);
    t.after(() => v2.close());
    await v2.next((f) => f.type === "snapshot");

    // Host reconnects within grace window -> Relay replays stream_subscribe with original id+params (no zombie stream!)
    const h2 = await WsClient.open(port, host.token);
    t.after(() => h2.close());
    await h2.next((f) => f.type === "snapshot");

    const replayedSub = await h2.next((f) => f.type === "stream_subscribe" && f.id === String(sub.id));
    assert.equal(replayedSub.stream, "portal");
    assert.deepEqual(replayedSub.params, { portalId: "p1", fps: 30 });

    const onlineNotice = await v2.next(
      (f) => f.type === "device" && (f.device as { id?: string; online?: boolean })?.id === host.device.id && (f.device as { online?: boolean }).online === true,
    );
    assert.equal((onlineNotice.device as { online?: boolean }).online, true);

    const resumedEv = await v1.next(
      (f) => f.type === "stream_event" && f.id === "portal-s1" && (f.event as { kind?: string })?.kind === "host_resumed",
    );
    assert.equal((resumedEv.event as { resumed?: boolean }).resumed, true);
    assert.equal(mgr.hasPendingGrace(host.device.id), false, "grace entry must clear upon host resume");

    // Reconnected host receives stream_subscribe and immediately pushes live frames back to viewer!
    h2.send({ type: "stream_event", id: String(sub.id), event: { kind: "portal_frame", seq: 99 } });
    const liveEv = await v1.next(
      (f) => f.type === "stream_event" && f.id === "portal-s1" && (f.event as { kind?: string })?.kind === "portal_frame",
    );
    assert.equal((liveEv.event as { seq?: number }).seq, 99);
  });

  test("2. Grace window expiration cleanly tears down retained streams, clears agents, and leaks zero timers", async (t) => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    setHostResumeGraceMsForRelay(relay, 180);
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      getHostResumeGraceManager(relay).disposeAll();
      await relay.close();
    });

    const host = relay.store.createDevice({ name: "expire-mac", kind: "host" });
    const viewer = relay.store.createDevice({ name: "expire-viewer", kind: "viewer" });
    const h = await WsClient.open(port, host.token);
    const v = await WsClient.open(port, viewer.token);
    t.after(() => { h.close(); v.close(); });
    await Promise.all([h.next((f) => f.type === "snapshot"), v.next((f) => f.type === "snapshot")]);

    h.send({ type: "agents", agents: [{ localId: "a1", source: "hc", name: "worker", status: "idle" }] });
    await v.next((f) => f.type === "agents" && Array.isArray(f.agents) && f.agents.length === 1);

    v.send({ type: "stream_subscribe", id: "exp-s1", to: host.device.id, stream: "portal", params: { portalId: "p-exp", fps: 30 } });
    const sub = await h.next((f) => f.type === "stream_subscribe");
    h.send({ type: "stream_open", id: String(sub.id), result: { kind: "portal" } });
    await v.next((f) => f.type === "stream_open" && f.id === "exp-s1");

    // Host drops and never comes back -> after 180ms grace, viewer receives offline error & empty agents
    h.ws.terminate();
    const errFrame = await v.next((f) => f.type === "stream_open" && f.id === "exp-s1" && Boolean(f.error), 2_000);
    assert.equal((errFrame.error as { code?: string }).code, "offline");
    const clearedAgents = await v.next((f) => f.type === "agents" && f.deviceId === host.device.id && Array.isArray(f.agents) && f.agents.length === 0, 2_000);
    assert.equal((clearedAgents.agents as unknown[]).length, 0);
    assert.equal(getHostResumeGraceManager(relay).pendingCount(), 0);
  });

  test("3. Stress test: 50 concurrent host blips & reconnects preserve 100% of streams with zero leaked timers", () => {
    let clock = 1_000;
    const mgr = new HostResumeGraceManager({ graceMs: 30_000, now: () => clock });
    const hostConns = new Map<string, { ws: { readyState: number; close(): void }; device: { id: string; kind: string; name: string } }>();
    const streams = new Map<string, { caller: typeof hostConns extends Map<string, infer C> ? C : never; callerId: string; target: string; targetConn: typeof hostConns extends Map<string, infer C> ? C : never; stream: string }>();
    const resumedNotices: Array<{ callerId: string; hostId: string }> = [];
    let endedCount = 0;

    const makeConn = (id: string, kind: string) => ({
      ws: { readyState: 1, close: () => {} },
      device: { id, kind, name: id },
    });

    const hooks = {
      hostConns,
      streams,
      isClosing: () => false,
      failPendingForHost: () => {},
      failPendingForCaller: () => {},
      endStreams: () => { endedCount += 1; },
      sendFrame: (c: { device: { id: string } }, f: Record<string, unknown>) => {
        if (f.type === "stream_event" && (f.event as { kind?: string })?.kind === "host_resumed") {
          resumedNotices.push({ callerId: String(f.id), hostId: c.device.id });
        }
      },
      syncHeartbeat: () => {},
      touchDevice: () => {},
      recordEvent: () => {},
      finalizeOfflineBroadcast: () => {},
    };

    const initialHosts = Array.from({ length: 50 }, (_, i) => makeConn(`host-${i}`, "host"));
    for (let i = 0; i < 50; i += 1) {
      const hc = initialHosts[i]!;
      const vc = makeConn(`viewer-${i}`, "viewer");
      mgr.onHostConnect(hc, hooks);
      streams.set(`relay-s-${i}`, {
        caller: vc,
        callerId: `caller-s-${i}`,
        target: hc.device.id,
        targetConn: hc,
        stream: "portal",
      });
    }

    // All 50 hosts blip simultaneously
    for (const hc of initialHosts) {
      const res = mgr.onHostDisconnect(hc, hooks);
      assert.equal(res.heldInGrace, true);
      assert.equal(res.retainedStreams, 1);
    }
    assert.equal(mgr.pendingCount(), 50);
    assert.equal(endedCount, 0, "no active stream may be torn down during grace");

    // All 50 hosts reconnect 5s later within 30s grace
    clock += 5_000;
    for (let i = 0; i < 50; i += 1) {
      const nextHc = makeConn(`host-${i}`, "host");
      const out = mgr.onHostConnect(nextHc, hooks);
      assert.equal(out.resumed, true);
      assert.equal(out.reboundStreams, 1);
      assert.equal(streams.get(`relay-s-${i}`)?.targetConn, nextHc);
    }

    assert.equal(mgr.pendingCount(), 0, "all 50 grace timers must be cleared cleanly");
    assert.equal(resumedNotices.length, 50);
    mgr.disposeAll();
  });

  test("4. Relay.close() and DELETE /v1/devices/:id (revokeDevice) cancel parked host grace immediately (pendingCount === 0)", async (t) => {
    // 4a. Relay.close() must clear parked grace timers automatically without manual disposeAll()
    const rClose = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const pClose = await rClose.listen(0, "127.0.0.1");
    const hc1 = rClose.store.createDevice({ name: "close-mac", kind: "host" });
    const vc1 = rClose.store.createDevice({ name: "close-viewer", kind: "viewer" });
    const wsH1 = await WsClient.open(pClose, hc1.token);
    const wsV1 = await WsClient.open(pClose, vc1.token);
    t.after(() => { wsH1.close(); wsV1.close(); });
    await Promise.all([wsH1.next((f) => f.type === "snapshot"), wsV1.next((f) => f.type === "snapshot")]);
    wsV1.send({ type: "stream_subscribe", id: "cls-s1", to: hc1.device.id, stream: "portal", params: { portalId: "p-cls" } });
    const sub1 = await wsH1.next((f) => f.type === "stream_subscribe");
    wsH1.send({ type: "stream_open", id: String(sub1.id), result: { kind: "portal" } });
    await wsV1.next((f) => f.type === "stream_open" && f.id === "cls-s1");

    wsH1.ws.terminate();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(getHostResumeGraceManager(rClose).pendingCount(), 1);
    await rClose.close();
    assert.equal(getHostResumeGraceManager(rClose).pendingCount(), 0, "Relay.close() must dispose all pending grace timers");

    // 4b. Revoking a parked host via DELETE /v1/devices/:id immediately cancels grace and tears down viewer stream
    const rRevoke = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const pRevoke = await rRevoke.listen(0, "127.0.0.1");
    t.after(() => rRevoke.close());
    const hc2 = rRevoke.store.createDevice({ name: "revoke-mac", kind: "host" });
    const vc2 = rRevoke.store.createDevice({ name: "revoke-viewer", kind: "viewer" });
    const wsH2 = await WsClient.open(pRevoke, hc2.token);
    const wsV2 = await WsClient.open(pRevoke, vc2.token);
    t.after(() => { wsH2.close(); wsV2.close(); });
    await Promise.all([wsH2.next((f) => f.type === "snapshot"), wsV2.next((f) => f.type === "snapshot")]);
    wsV2.send({ type: "stream_subscribe", id: "rev-s1", to: hc2.device.id, stream: "portal", params: { portalId: "p-rev" } });
    const sub2 = await wsH2.next((f) => f.type === "stream_subscribe");
    wsH2.send({ type: "stream_open", id: String(sub2.id), result: { kind: "portal" } });
    await wsV2.next((f) => f.type === "stream_open" && f.id === "rev-s1");

    wsH2.ws.terminate();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(getHostResumeGraceManager(rRevoke).pendingCount(), 1);

    const delRes = await fetch(`http://127.0.0.1:${pRevoke}/v1/devices/${encodeURIComponent(hc2.device.id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ADMIN}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(getHostResumeGraceManager(rRevoke).pendingCount(), 0, "revokeDevice must immediately cancel host grace");
    const errFrame = await wsV2.next((f) => f.type === "stream_open" && f.id === "rev-s1" && Boolean(f.error), 2_000);
    assert.equal((errFrame.error as { code?: string }).code, "offline");
  });

  test("5. Stateful terminal streams immediately receive offline on host disconnect even when portal streams stay in 30s grace", async (t) => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      getHostResumeGraceManager(relay).disposeAll();
      await relay.close();
    });

    // 5a. Terminal-only host disconnect -> zero grace hold, immediate offline error
    const hostA = relay.store.createDevice({ name: "term-only-mac", kind: "host" });
    const viewerA = relay.store.createDevice({ name: "term-only-viewer", kind: "viewer" });
    const hA = await WsClient.open(port, hostA.token);
    const vA = await WsClient.open(port, viewerA.token);
    t.after(() => { hA.close(); vA.close(); });
    await Promise.all([hA.next((f) => f.type === "snapshot"), vA.next((f) => f.type === "snapshot")]);

    vA.send({ type: "stream_subscribe", id: "t-only", to: hostA.device.id, stream: "terminal", params: { agent: "a1" } });
    const subA = await hA.next((f) => f.type === "stream_subscribe");
    hA.send({ type: "stream_open", id: String(subA.id), result: { kind: "terminal" } });
    await vA.next((f) => f.type === "stream_open" && f.id === "t-only");

    hA.ws.terminate();
    const tOnlyErr = await vA.next((f) => f.type === "stream_open" && f.id === "t-only" && Boolean(f.error), 1_500);
    assert.equal((tOnlyErr.error as { code?: string }).code, "offline");
    assert.equal(getHostResumeGraceManager(relay).hasPendingGrace(hostA.device.id), false);

    // 5b. Mixed terminal + portal host disconnect -> terminal gets immediate offline, portal stays held in grace and resumes
    const hostB = relay.store.createDevice({ name: "mixed-mac", kind: "host" });
    const viewerB = relay.store.createDevice({ name: "mixed-viewer", kind: "viewer" });
    const hB1 = await WsClient.open(port, hostB.token);
    const vB = await WsClient.open(port, viewerB.token);
    t.after(() => { hB1.close(); vB.close(); });
    await Promise.all([hB1.next((f) => f.type === "snapshot"), vB.next((f) => f.type === "snapshot")]);

    vB.send({ type: "stream_subscribe", id: "mix-term", to: hostB.device.id, stream: "terminal", params: { agent: "a2" } });
    const subTerm = await hB1.next((f) => f.type === "stream_subscribe" && f.stream === "terminal");
    hB1.send({ type: "stream_open", id: String(subTerm.id), result: { kind: "terminal" } });
    await vB.next((f) => f.type === "stream_open" && f.id === "mix-term");

    vB.send({ type: "stream_subscribe", id: "mix-portal", to: hostB.device.id, stream: "portal", params: { portalId: "p-mix" } });
    const subPortal = await hB1.next((f) => f.type === "stream_subscribe" && f.stream === "portal");
    hB1.send({ type: "stream_open", id: String(subPortal.id), result: { kind: "portal" } });
    await vB.next((f) => f.type === "stream_open" && f.id === "mix-portal");

    hB1.ws.terminate();
    const mixTermErr = await vB.next((f) => f.type === "stream_open" && f.id === "mix-term" && Boolean(f.error), 1_500);
    assert.equal((mixTermErr.error as { code?: string }).code, "offline");
    assert.equal(getHostResumeGraceManager(relay).hasPendingGrace(hostB.device.id), true);

    const hB2 = await WsClient.open(port, hostB.token);
    t.after(() => hB2.close());
    await hB2.next((f) => f.type === "snapshot");
    const replayedPortal = await hB2.next((f) => f.type === "stream_subscribe" && f.id === String(subPortal.id), 1_500);
    assert.equal(replayedPortal.stream, "portal");
    const resumedPortal = await vB.next((f) => f.type === "stream_event" && f.id === "mix-portal" && (f.event as { kind?: string })?.kind === "host_resumed", 1_500);
    assert.equal((resumedPortal.event as { resumed?: boolean }).resumed, true);
  });
});
