import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { Relay, sendVerdict, CONN_BUFFER_CLOSE_FACTOR } from "../src/server.ts";

interface Client {
  ws: WebSocket;
  deviceId: string;
  token: string;
  frames: any[];
  send: (f: unknown) => void;
  close: () => Promise<void>;
}

async function pairAndConnect(
  baseUrl: string,
  adminToken: string,
  kind: "host" | "viewer",
  name: string,
): Promise<Client> {
  const codeRes = await fetch(`${baseUrl}/v1/pair/codes`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ kind }),
  });
  const { code } = (await codeRes.json()) as { code: string };
  const pairRes = await fetch(`${baseUrl}/v1/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name, kind, platform: "test" }),
  });
  const { token, device } = (await pairRes.json()) as { token: string; device: { id: string } };
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/v1/ws`;
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
  const frames: any[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`welcome timeout for ${name}`)), 5_000);
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString());
      frames.push(f);
      if (f.type === "welcome") {
        clearTimeout(timer);
        resolve();
      }
    });
    ws.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  return {
    ws,
    deviceId: device.id,
    token,
    frames,
    send: (f) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(f));
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once("close", () => resolve());
        ws.close();
      }),
  };
}

describe("CHAOS-REL: Live Relay high-load storm, slow-consumer isolation & weak-network heartbeat torture", () => {
  test("T-REL-01: 100 concurrent RPCs across 8 viewers stay 100% healthy while 4MB JPEG portal bursts hammer a stalled viewer", async () => {
    const adminToken = "chaos-admin-token-1234";
    const relay = new Relay({
      dbPath: ":memory:",
      adminToken,
      connBufferBytes: 64 * 1024, // Tight 64KB buffer to trigger extreme backpressure immediately
      autoSyncUiBundles: false,
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const host = await pairAndConnect(baseUrl, adminToken, "host", "stress-host");
      const viewers = await Promise.all(
        Array.from({ length: 8 }, (_, i) => pairAndConnect(baseUrl, adminToken, "viewer", `viewer-${i}`)),
      );
      for (const v of viewers) v.ws.setMaxListeners(50);
      const stalledViewer = await pairAndConnect(baseUrl, adminToken, "viewer", "stalled-viewer");

      // Host answers every RPC immediately and streams heavy JPEG portal frames to subscribed viewers.
      const bigJpeg = "A".repeat(48 * 1024);
      const streamIds = new Set<string>();
      host.ws.on("message", (raw) => {
        const f = JSON.parse(raw.toString());
        if (f.type === "rpc") {
          host.send({ type: "rpc_result", id: f.id, result: { ok: true, echo: f.params } });
        } else if (f.type === "stream_subscribe") {
          streamIds.add(f.id);
          host.send({ type: "stream_open", id: f.id, result: { kind: "portal" } });
        }
      });

      // Stalled viewer subscribes to portal stream and immediately pauses TCP reads to build server backpressure!
      stalledViewer.send({ type: "stream_subscribe", id: "stalled-p1", to: host.deviceId, stream: "portal", params: {} });
      await new Promise((r) => setTimeout(r, 80));
      const rawSock = (stalledViewer.ws as any)._socket;
      rawSock?.pause?.();

      // Flood 80 heavy 48KB portal_frames (~3.8MB) toward the stalled viewer
      for (let seq = 1; seq <= 80; seq += 1) {
        for (const sid of streamIds) {
          host.send({
            type: "stream_event",
            id: sid,
            event: { kind: "portal_frame", portalId: "p1", seq, mime: "image/jpeg", data: bigJpeg },
          });
        }
      }

      // Simultaneously fire 100 concurrent RPCs across all 8 healthy viewers!
      const rpcPromises: Array<Promise<any>> = [];
      for (let i = 0; i < 100; i += 1) {
        const v = viewers[i % viewers.length]!;
        const id = `rpc-${i}`;
        rpcPromises.push(
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`RPC ${id} timed out under storm`)), 5_000);
            const onMsg = (raw: Buffer) => {
              const f = JSON.parse(raw.toString());
              if (f.type === "rpc_result" && f.id === id) {
                clearTimeout(timer);
                v.ws.off("message", onMsg);
                resolve(f);
              }
            };
            v.ws.on("message", onMsg);
            v.send({ type: "rpc", id, to: host.deviceId, method: "host.info", params: { n: i } });
          }),
        );
      }

      const results = await Promise.all(rpcPromises);
      assert.equal(results.length, 100);
      for (const r of results) {
        assert.equal(r.result?.ok, true, "every healthy viewer RPC must succeed under stalled-viewer JPEG flood");
      }

      // Sanity check sendVerdict hard-cap bound
      assert.equal(sendVerdict(64 * 1024 * CONN_BUFFER_CLOSE_FACTOR, 1, "stream_event", 64 * 1024), "close");

      rawSock?.resume?.();
      await Promise.all([host.close(), stalledViewer.close(), ...viewers.map((v) => v.close())]);
    } finally {
      await relay.close();
    }
  });

  test("T-REL-02: real Relay sweep() survives 1 missed pong, resets on inbound traffic, and terminates genuinely silent dead sockets on 2nd miss", async () => {
    const adminToken = "chaos-admin-hb-5678";
    const relay = new Relay({
      dbPath: ":memory:",
      adminToken,
      autoSyncUiBundles: false,
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const codeRes = await fetch(`${baseUrl}/v1/pair/codes`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ kind: "viewer" }),
      });
      const { code } = (await codeRes.json()) as { code: string };
      const pairRes = await fetch(`${baseUrl}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name: "silent-mobile", kind: "viewer", platform: "ios" }),
      });
      const { token } = (await pairRes.json()) as { token: string };

      // Connect with autoPong: false to simulate 100% dropped pong frames on weak cellular
      const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/v1/ws`, {
        headers: { Authorization: `Bearer ${token}` },
        autoPong: false,
      });
      await new Promise<void>((resolve) => {
        ws.on("message", (d) => {
          if (JSON.parse(d.toString()).type === "welcome") resolve();
        });
      });

      let closed = false;
      ws.once("close", () => {
        closed = true;
      });

      const sweep = () => (relay as unknown as { sweep(): void }).sweep();

      // Sweep 1: missedPongs 0 -> 1 (MUST survive!)
      sweep();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(closed, false, "1st sweep without pong must NOT kill weak-network socket");

      // Inbound app frame resets missedPongs back to 0!
      ws.send(JSON.stringify({ type: "ping", t: Date.now() }));
      await new Promise((r) => setTimeout(r, 40));

      // Sweep 2 (missedPongs 0 -> 1) and Sweep 3 (missedPongs 1 -> 2): STILL survives until 2 full missed intervals!
      sweep();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(closed, false, "socket reset by inbound message must survive sweep 2");
      sweep();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(closed, false, "socket with 1 transient miss must survive sweep 3");

      // Sweep 4 (missedPongs >= 2): dead socket MUST be terminated cleanly!
      sweep();
      await new Promise<void>((resolve, reject) => {
        if (closed) return resolve();
        const t = setTimeout(() => reject(new Error("dead silent socket was not terminated on 2nd consecutive miss")), 2_000);
        ws.once("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
      assert.equal(closed, true);
    } finally {
      await relay.close();
    }
  });
});
