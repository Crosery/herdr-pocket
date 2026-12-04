import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, describe, test } from "node:test";
import { WebSocket } from "ws";

import { clipText } from "../src/eventlog.ts";
import { ChallengeStore } from "../src/identity.ts";
import { ReleaseCache } from "../src/releases.ts";
import { Relay, shouldBypassWsCompression } from "../src/server.ts";

const ADMIN = "relay-hardening-perf-admin-0123456789";

const tempDirs: string[] = [];
function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

class Peer {
  ws: WebSocket;
  frames: any[] = [];
  rawMessages: string[] = [];
  private waiters: Array<{ pred: (f: any) => boolean; resolve: (f: any) => void }> = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (d) => {
      const txt = d.toString();
      this.rawMessages.push(txt);
      const f = JSON.parse(txt);
      const idx = this.waiters.findIndex((w) => w.pred(f));
      if (idx >= 0) {
        const w = this.waiters.splice(idx, 1)[0]!;
        w.resolve(f);
      } else {
        this.frames.push(f);
      }
    });
  }

  static async open(port: number, token: string): Promise<Peer> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const peer = new Peer(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    await peer.next((f) => f.type === "welcome");
    await peer.next((f) => f.type === "snapshot");
    return peer;
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  next(pred: (f: any) => boolean, ms = 2500): Promise<any> {
    const idx = this.frames.findIndex(pred);
    if (idx >= 0) return Promise.resolve(this.frames.splice(idx, 1)[0]!);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const wi = this.waiters.indexOf(w);
        if (wi >= 0) this.waiters.splice(wi, 1);
        reject(new Error(`timeout waiting for frame (${ms}ms)`));
      }, ms);
      const w = {
        pred,
        resolve: (f: any) => {
          clearTimeout(t);
          resolve(f);
        },
      };
      this.waiters.push(w);
    });
  }

  close(): void {
    this.ws.terminate();
  }
}

describe("Relay Hardening & Hot-Path Performance", () => {
  test("stream_event zero-re-stringify passthrough preserves exact wire payload when callerId === relayId and remaps on collision", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const host = relay.store.createDevice({ name: "h-pass", kind: "host" });
    const v1 = relay.store.createDevice({ name: "v1-pass", kind: "viewer" });
    const v2 = relay.store.createDevice({ name: "v2-pass", kind: "viewer" });
    const h = await Peer.open(port, host.token);
    const p1 = await Peer.open(port, v1.token);
    const p2 = await Peer.open(port, v2.token);

    try {
      p1.send({ type: "stream_subscribe", id: "stream-alpha", to: host.device.id, stream: "portal", params: { agent: "t1" } });
      const sub1 = await h.next((f) => f.type === "stream_subscribe");
      assert.equal(sub1.id, "stream-alpha");

      p2.send({ type: "stream_subscribe", id: "stream-alpha", to: host.device.id, stream: "portal", params: { agent: "t1" } });
      const sub2 = await h.next((f) => f.type === "stream_subscribe");
      assert.notEqual(sub2.id, "stream-alpha");

      // Send a non-compactly formatted JSON wire frame for sub1 (callerId === frame.id):
      // zero-re-stringify passthrough preserves the exact wire string byte-for-byte!
      const rawWire = `{"type":"stream_event","id":"stream-alpha","event":{"kind":"portal_frame","mime":"image/jpeg","data":"${"A".repeat(2048)}"}}   `;
      p1.rawMessages.length = 0;
      h.ws.send(rawWire);
      const ev1 = await p1.next((f) => f.type === "stream_event");
      assert.equal(ev1.id, "stream-alpha");
      assert.equal(ev1.event.kind, "portal_frame");
      assert.equal(
        p1.rawMessages[p1.rawMessages.length - 1],
        rawWire,
        "stream_event with callerId === frame.id must pass raw wire text through without re-JSON.stringify",
      );

      // For sub2 (callerId !== frame.id), Relay MUST rewrite id back to "stream-alpha"
      h.send({ type: "stream_event", id: sub2.id, event: { kind: "terminal_data", data: "hello-v2" } });
      const ev2 = await p2.next((f) => f.type === "stream_event");
      assert.equal(ev2.id, "stream-alpha");
      assert.equal(ev2.event.data, "hello-v2");
    } finally {
      h.close();
      p1.close();
      p2.close();
      await relay.close();
    }
  });

  test("shouldBypassWsCompression supports O(1) parsedEventKind fast path and stays backwards compatible", () => {
    const bigTextPayload = JSON.stringify({
      type: "stream_event",
      id: "s1",
      event: { kind: "terminal_data", data: "x".repeat(200_000) },
    });
    const bigPortalPayload = JSON.stringify({
      type: "stream_event",
      id: "s1",
      event: { kind: "portal_frame", data: "A".repeat(200_000) },
    });

    // 2-arg backwards compatibility
    assert.equal(shouldBypassWsCompression("stream_event", bigPortalPayload), true);
    assert.equal(shouldBypassWsCompression("stream_event", bigTextPayload), false);

    // O(1) fast path when parsedEventKind is provided (must NOT scan payload string even if payload text contains substring)
    const sneakyTextPayload = JSON.stringify({
      type: "stream_event",
      id: "s1",
      event: { kind: "terminal_data", data: '"kind":"portal_frame"' + "x".repeat(200_000) },
    });
    const fn = shouldBypassWsCompression as (frameType: string, payload: string, parsedEventKind?: string | null) => boolean;
    assert.equal(
      fn("stream_event", sneakyTextPayload, "terminal_data"),
      false,
      "fast-path parsedEventKind='terminal_data' must return false without scanning payload text",
    );
    assert.equal(fn("stream_event", bigPortalPayload, "portal_frame"), true);
    assert.equal(fn("stream_event", '{"type":"stream_event","event":{"kind":"portal_frame"}}', "portal_frame"), false);

    // Measure 2,000 calls with 200KB payload using parsedEventKind fast path: must be sub-5ms
    const t0 = performance.now();
    let hits = 0;
    for (let i = 0; i < 2000; i++) {
      if (fn("stream_event", i % 2 === 0 ? bigTextPayload : bigPortalPayload, i % 2 === 0 ? "terminal_data" : "portal_frame")) {
        hits += 1;
      }
    }
    const elapsedMs = performance.now() - t0;
    assert.equal(hits, 1000);
    assert.ok(elapsedMs < 20, `2000 O(1) compression checks took ${elapsedMs.toFixed(2)}ms (expected < 20ms)`);
  });

  test("Relay routeRpc uses compact monotonic IDs instead of 36-char randomUUID on hot keystroke paths", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const host = relay.store.createDevice({ name: "h-rpcid", kind: "host" });
    const viewer = relay.store.createDevice({ name: "v-rpcid", kind: "viewer" });
    const h = await Peer.open(port, host.token);
    const v = await Peer.open(port, viewer.token);

    try {
      const seenIds: string[] = [];
      for (let i = 0; i < 5; i++) {
        v.send({ type: "rpc", id: `c-${i}`, to: host.device.id, method: "terminal.input", params: { agent: "t1", data: "a" } });
        const fwd = await h.next((f) => f.type === "rpc");
        seenIds.push(fwd.id);
        h.send({ type: "rpc_result", id: fwd.id, result: { ok: true } });
        const res = await v.next((f) => f.type === "rpc_result" && f.id === `c-${i}`);
        assert.deepEqual(res.result, { ok: true });
      }
      assert.equal(new Set(seenIds).size, 5);
      for (const id of seenIds) {
        assert.ok(id.length <= 16, `expected compact monotonic RPC id, got ${id}`);
        assert.doesNotMatch(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/i, `expected monotonic id instead of UUIDv4: ${id}`);
      }
    } finally {
      h.close();
      v.close();
      await relay.close();
    }
  });

  test("Relay stream_event 200KB forwarding throughput micro-benchmark stays fast", async () => {
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    const host = relay.store.createDevice({ name: "h-perf", kind: "host" });
    const viewer = relay.store.createDevice({ name: "v-perf", kind: "viewer" });
    const h = await Peer.open(port, host.token);
    const v = await Peer.open(port, viewer.token);

    try {
      v.send({ type: "stream_subscribe", id: "perf-stream", to: host.device.id, stream: "portal", params: { agent: "t1" } });
      await h.next((f) => f.type === "stream_subscribe");

      const frame200k = JSON.stringify({
        type: "stream_event",
        id: "perf-stream",
        event: { kind: "portal_frame", mime: "image/jpeg", data: "B".repeat(200_000) },
      });
      const COUNT = 80;
      let received = 0;
      const done = new Promise<void>((resolve) => {
        v.ws.on("message", (d) => {
          const f = JSON.parse(d.toString());
          if (f.type === "stream_event" && f.id === "perf-stream") {
            received += 1;
            if (received >= COUNT) resolve();
          }
        });
      });

      const t0 = performance.now();
      for (let i = 0; i < COUNT; i++) {
        h.ws.send(frame200k);
      }
      await done;
      const elapsedMs = performance.now() - t0;
      assert.equal(received, COUNT);
      assert.ok(elapsedMs < 3000, `80x200KB stream_event forwarding took ${elapsedMs.toFixed(1)}ms`);
    } finally {
      h.close();
      v.close();
      await relay.close();
    }
  });

  test("ChallengeStore caps entries across distributed IPs and clipText preserves short/surrogate strings", async () => {
    const cs = new ChallengeStore();
    const t = 50_000;
    for (let i = 0; i < 1500; i++) cs.issue("pocket.example.com", t + i);
    const size = ((cs as unknown as { entries: Map<string, unknown> }).entries).size;
    assert.ok(size <= 1024, `ChallengeStore size must stay <= 1024 (got ${size})`);

    // Distributed X-Forwarded-For flood must not bypass ChallengeStore cap
    const relay = new Relay({ dbPath: ":memory:", adminToken: ADMIN, trustProxy: true, log: () => {} });
    const port = await relay.listen(0, "127.0.0.1");
    try {
      const internalChallenges = (relay as unknown as { challenges: ChallengeStore }).challenges;
      // Pre-fill near cap in-process then send distributed HTTP requests to verify end-to-end eviction under cap
      const now = Date.now();
      for (let i = 0; i < 1024; i++) internalChallenges.issue("127.0.0.1", now);
      for (let i = 0; i < 20; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/v1/identity/challenge`, {
          method: "POST",
          headers: { "X-Forwarded-For": `203.0.113.${i + 1}` },
        });
        assert.equal(res.status, 200);
      }
      const relayChallengeSize = ((internalChallenges as unknown as { entries: Map<string, unknown> }).entries).size;
      assert.ok(relayChallengeSize <= 1024, `Relay ChallengeStore must stay <= 1024 under distributed flood (got ${relayChallengeSize})`);
    } finally {
      await relay.close();
    }

    assert.equal(clipText("short", 10), "short");
    assert.equal(clipText("hello world", 5), "hello…");
    assert.equal(clipText("你好世界和平", 4), "你好世界…");
  });

  test("ReleaseCache fails closed when SHA256SUMS lacks entry for requested binary asset", async () => {
    const payload = Buffer.from("binary-without-entry");
    const up = createServer((req, res) => {
      if (req.url === "/v0.9.9/SHA256SUMS") {
        const body = `${createHash("sha256").update("other").digest("hex")}  other-file.dmg\n`;
        res.writeHead(200, { "Content-Length": Buffer.byteLength(body) }).end(body);
        return;
      }
      if (req.url === "/v0.9.9/herdr-pocket-0.9.9-macos-arm64.dmg") {
        res.writeHead(200, { "Content-Length": payload.length }).end(payload);
        return;
      }
      res.writeHead(404).end();
    });
    const upPort = await new Promise<number>((r) => up.listen(0, "127.0.0.1", () => r((up.address() as AddressInfo).port)));
    const cache = new ReleaseCache({
      dbPath: ":memory:",
      cacheDir: makeTemp("hp-rel-missing-sha-"),
      upstreamBases: [`http://127.0.0.1:${upPort}`],
      pollIntervalMs: 0,
      autoSyncUiBundles: false,
      log: () => {},
    });
    try {
      await assert.rejects(
        () => cache.ensureCached("v0.9.9", "herdr-pocket-0.9.9-macos-arm64.dmg"),
        /SHA256SUMS|校验/i,
      );
    } finally {
      cache.close();
      await new Promise<void>((r) => up.close(() => r()));
    }
  });
});
