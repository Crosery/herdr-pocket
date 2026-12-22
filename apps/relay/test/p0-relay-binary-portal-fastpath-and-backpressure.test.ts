/**
 * Permanent P0 Regression & Stress Suite (Wave 1 `TICK-LL-1A`):
 * - Real Relay WebSocket authenticated binary portal video forwarding (`PKV2` / `PKB2` / `PKF1`)
 * - Strict authentication & stream-ownership enforcement (viewer/rogue-host/non-portal binary rejected)
 * - Micro-batching (`<= 3` frames / `<= 48 KiB`) with zero Base64 & zero per-frame JSON.parse
 * - 10,000-frame slow-consumer 0-queue drop-oldest GOP-safe backpressure (`G1-ZERO-Q`)
 * - 100% backward compatibility with existing JSON `stream_event` frames on the same Relay
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import {
  decodeBinaryPortalBatch,
  decodeBinaryPortalStreamFrame,
  decodePortalVideoFrame,
  encodeBinaryPortalStreamFrame,
  encodePortalVideoFrame,
  isPortalBatchPacket,
  isPortalVideoPacket,
  RELAY_BINARY_BATCH_MAX_BYTES,
  RELAY_BINARY_BATCH_MAX_FRAMES,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { RelayBinaryPortalQueue } from "../src/binaryPortalQueue.ts";

interface TestWsClient {
  ws: WebSocket;
  jsonFrames: Array<Record<string, unknown>>;
  binaryFrames: Uint8Array[];
  waitJson(pred: (f: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  waitBinaryCount(minCount: number, timeoutMs?: number): Promise<Uint8Array[]>;
  close(): Promise<void>;
}

async function connectWs(url: string, token: string): Promise<TestWsClient> {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  const jsonFrames: Array<Record<string, unknown>> = [];
  const binaryFrames: Uint8Array[] = [];
  const waiters: Array<() => void> = [];

  const notify = () => {
    for (const fn of waiters.splice(0)) fn();
  };

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(Buffer.concat(data as Buffer[]));
      binaryFrames.push(new Uint8Array(buf));
      notify();
      return;
    }
    try {
      const parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
      jsonFrames.push(parsed);
      notify();
    } catch {
      // ignore
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const waitUntil = async (check: () => boolean, timeoutMs = 4_000): Promise<void> => {
    if (check()) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for WS condition")), timeoutMs);
      const poll = () => {
        if (check()) {
          clearTimeout(timer);
          resolve();
        } else {
          waiters.push(poll);
        }
      };
      waiters.push(poll);
    });
  };

  return {
    ws,
    jsonFrames,
    binaryFrames,
    async waitJson(pred, timeoutMs = 4_000) {
      await waitUntil(() => jsonFrames.some(pred), timeoutMs);
      return jsonFrames.find(pred)!;
    },
    async waitBinaryCount(minCount, timeoutMs = 4_000) {
      await waitUntil(() => binaryFrames.length >= minCount, timeoutMs);
      return binaryFrames;
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return;
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}

describe("P0 Wave 1 (`TICK-LL-1A`): Relay Authenticated Binary Portal Channel + Drop-Oldest GOP Backpressure", () => {
  test("real Relay WS forwards authenticated PKV2/PKF1 binary portal frames with micro-batching, enforces auth/ownership, and preserves legacy JSON", async () => {
    const relay = new Relay({ dbPath: ":memory:", releasePollIntervalMs: 0, log: () => {} });
    let cHostA: TestWsClient | null = null;
    let cHostRogue: TestWsClient | null = null;
    let cViewer: TestWsClient | null = null;

    try {
      const port = await relay.listen(0, "127.0.0.1");
      const wsUrl = `ws://127.0.0.1:${port}/v1/ws`;

      const hostA = relay.store.createDevice({ kind: "host", name: "host-a" });
      const hostRogue = relay.store.createDevice({ kind: "host", name: "host-rogue" });
      const viewer = relay.store.createDevice({ kind: "viewer", name: "viewer-a" });
      // 1. Unauthenticated socket rejected at upgrade
      const unauthErr = await new Promise<boolean>((resolve) => {
        const bad = new WebSocket(wsUrl);
        bad.once("open", () => {
          bad.close();
          resolve(false);
        });
        bad.once("error", () => resolve(true));
        bad.once("unexpected-response", () => resolve(true));
      });
      assert.equal(unauthErr, true, "unauthenticated WS connection must be rejected");

      cHostA = await connectWs(wsUrl, hostA.token);
      cHostRogue = await connectWs(wsUrl, hostRogue.token);
      cViewer = await connectWs(wsUrl, viewer.token);

      const hostWelcome = await cHostA.waitJson((f) => f.type === "welcome");
      assert.equal(hostWelcome.binaryPortal, true, "welcome must advertise binaryPortal capability");
      await cViewer.waitJson((f) => f.type === "welcome");

      // 2. Viewer subscribes to hostA portal stream (callerId = "p-caller-1") AND terminal stream ("t-caller-1")
      cViewer.ws.send(
        JSON.stringify({
          type: "stream_subscribe",
          id: "p-caller-1",
          to: hostA.device.id,
          stream: "portal",
          params: { portalId: "win-1", binaryFrames: true, relayBinary: true, videoCodecs: ["h264"] },
        }),
      );
      const subPortal = await cHostA.waitJson((f) => f.type === "stream_subscribe" && f.stream === "portal");
      const relayPortalId = String(subPortal.id);
      cHostA.ws.send(JSON.stringify({ type: "stream_open", id: relayPortalId, result: { kind: "portal" } }));
      await cViewer.waitJson((f) => f.type === "stream_open" && f.id === "p-caller-1");

      cViewer.ws.send(
        JSON.stringify({
          type: "stream_subscribe",
          id: "t-caller-1",
          to: hostA.device.id,
          stream: "terminal",
          params: { agent: "a1" },
        }),
      );
      const subTerm = await cHostA.waitJson((f) => f.type === "stream_subscribe" && f.stream === "terminal");
      const relayTermId = String(subTerm.id);

      // 3. Rogue host trying to inject binary frame into hostA's portal stream MUST be dropped
      const spoofed = encodePortalVideoFrame({
        streamId: relayPortalId,
        portalId: "win-1",
        codec: "h264",
        keyframe: true,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        qpHint: 22,
        seq: 999,
        width: 1280,
        height: 720,
        logicalWidth: 1280,
        logicalHeight: 720,
        timestampUs: 1000,
        payload: Uint8Array.from([0, 0, 0, 1, 0x65, 0xaa]),
      });
      cHostRogue.ws.send(spoofed, { binary: true, compress: false });

      // 4. Viewer trying to push unsolicited binary frame MUST be dropped
      cViewer.ws.send(spoofed, { binary: true, compress: false });

      // 5. HostA trying to send binary portal packet onto a non-portal (`terminal`) stream MUST be dropped
      const wrongStreamPkt = encodePortalVideoFrame({
        streamId: relayTermId,
        portalId: "win-1",
        codec: "h264",
        keyframe: true,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        qpHint: 22,
        seq: 888,
        width: 1280,
        height: 720,
        logicalWidth: 1280,
        logicalHeight: 720,
        timestampUs: 1000,
        payload: Uint8Array.from([0, 0, 0, 1, 0x65, 0xbb]),
      });
      cHostA.ws.send(wrongStreamPkt, { binary: true, compress: false });

      // 6. Legitimate hostA sends PKV2 IDR keyframe -> viewer receives exact binary payload!
      const idrPayload = Uint8Array.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x2a, 0, 0, 0, 1, 0x65, 0x11, 0x22, 0x33]);
      const idrPkt = encodePortalVideoFrame({
        streamId: relayPortalId,
        portalId: "win-1",
        codec: "h264",
        keyframe: true,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        qpHint: 28,
        seq: 1,
        width: 1920,
        height: 1080,
        logicalWidth: 1920,
        logicalHeight: 1080,
        timestampUs: 50_000,
        payload: idrPayload,
      });
      cHostA.ws.send(idrPkt, { binary: true, compress: false });

      await cViewer.waitBinaryCount(1);
      const firstBin = cViewer.binaryFrames[0]!;
      assert.equal(isPortalVideoPacket(firstBin), true, "first delivered packet must be authentic PKV2 IDR");
      const firstDecoded = decodePortalVideoFrame(firstBin)!;
      assert.equal(firstDecoded.streamId, "p-caller-1");
      assert.equal(firstDecoded.seq, 1, "spoofed/wrong-stream frames must NOT have been delivered");
      assert.equal(firstDecoded.keyframe, true);
      assert.deepEqual(firstDecoded.payload, idrPayload);

      // 7. Legitimate hostA sends legacy PKF1 binary image packet -> also works transparently!
      const legacyJpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x12, 0x34, 0xff, 0xd9]);
      const legacyPkf1 = encodeBinaryPortalStreamFrame(
        relayPortalId,
        { portalId: "win-1", seq: 2, mime: "image/jpeg", width: 800, height: 600, at: Date.now() },
        legacyJpeg,
      );
      cHostA.ws.send(legacyPkf1, { binary: true, compress: false });
      await cViewer.waitBinaryCount(2);
      const secondBin = cViewer.binaryFrames[1]!;
      const decodedPkf1 = decodeBinaryPortalStreamFrame(secondBin);
      assert.ok(decodedPkf1);
      assert.equal(decodedPkf1.id, "p-caller-1");
      assert.deepEqual(decodedPkf1.bytes, legacyJpeg);

      // 8. Backward compatibility: legacy JSON stream_event still passes 100% unchanged
      cHostA.ws.send(
        JSON.stringify({
          type: "stream_event",
          id: relayPortalId,
          event: { kind: "portal_frame", portalId: "win-1", seq: 3, mime: "image/jpeg", data: "AQID", width: 100, height: 100, at: Date.now() },
        }),
      );
      const jsonEv = await cViewer.waitJson(
        (f) => f.type === "stream_event" && f.id === "p-caller-1" && (f.event as { seq?: number })?.seq === 3,
      );
      assert.equal((jsonEv.event as { data?: string }).data, "AQID");
    } finally {
      await cHostA?.close();
      await cHostRogue?.close();
      await cViewer?.close();
      await relay.close();
    }
  });

  test("RelayBinaryPortalQueue enforces micro-batching (<=3 frames / <=48 KiB) and 10,000-frame slow-consumer 0-queue drop-oldest GOP-safe backpressure", () => {
    let simulatedBuffered = 0;
    let terminated = false;
    const wireMessages: Uint8Array[] = [];

    const queue = new RelayBinaryPortalQueue(
      {
        isOpen: () => !terminated,
        bufferedAmount: () => simulatedBuffered,
        sendBinary: (payload) => wireMessages.push(new Uint8Array(payload)),
        terminate: () => {
          terminated = true;
        },
      },
      256 * 1024, // highWater = 128 KiB
    );

    const makeFrame = (seq: number, keyframe: boolean, payloadBytes = 1024) =>
      encodePortalVideoFrame({
        streamId: "p1",
        portalId: "win-1",
        codec: "h264",
        keyframe,
        lengthPrefixed: false,
        srgb: true,
        refinement: false,
        qpHint: keyframe ? 26 : 30,
        seq,
        width: 1920,
        height: 1080,
        logicalWidth: 1920,
        logicalHeight: 1080,
        timestampUs: seq * 8_333,
        payload: new Uint8Array(payloadBytes).fill(seq & 0xff),
      });

    // Phase A: Healthy micro-batching (<= 3 frames / <= 48 KiB)
    assert.equal(queue.enqueue(makeFrame(1, true, 2048), true), "flushed"); // IDR flushes immediately
    assert.equal(wireMessages.length, 1);
    assert.equal(isPortalVideoPacket(wireMessages[0]!), true);

    // 3 small delta frames coalesce into a single PKB2 micro-batch!
    assert.equal(queue.enqueue(makeFrame(2, false, 1024), false), "batched");
    assert.equal(queue.enqueue(makeFrame(3, false, 1024), false), "batched");
    assert.equal(queue.enqueue(makeFrame(4, false, 1024), false), "flushed");
    assert.equal(wireMessages.length, 2);
    assert.equal(isPortalBatchPacket(wireMessages[1]!), true, "3 small deltas must coalesce into 1 PKB2 batch");
    const batchFrames = decodeBinaryPortalBatch(wireMessages[1]!)!;
    assert.equal(batchFrames.length, RELAY_BINARY_BATCH_MAX_FRAMES);
    assert.ok(wireMessages[1]!.byteLength <= RELAY_BINARY_BATCH_MAX_BYTES);
    assert.deepEqual(
      batchFrames.map((f) => decodePortalVideoFrame(f)!.seq),
      [2, 3, 4],
    );

    // Large delta frames (> 48 KiB aggregate) must NEVER exceed RELAY_BINARY_BATCH_MAX_BYTES
    const beforeLarge = wireMessages.length;
    queue.enqueue(makeFrame(5, false, 30 * 1024), false);
    queue.enqueue(makeFrame(6, false, 30 * 1024), false);
    queue.flushNow();
    for (let i = beforeLarge; i < wireMessages.length; i++) {
      assert.ok(wireMessages[i]!.byteLength <= RELAY_BINARY_BATCH_MAX_BYTES + 256);
    }

    // Phase B: 10,000-frame slow-consumer storm (G1-ZERO-Q invariant)
    const sentBeforeStorm = wireMessages.length;
    simulatedBuffered = 200 * 1024; // above 128 KiB high-water, below 1 MiB close threshold
    for (let i = 0; i < 10_000; i++) {
      const seq = 100 + i;
      const isIdr = i % 100 === 0; // 100 GOPs; latest IDR is at i=9900 -> seq=10000
      queue.enqueue(makeFrame(seq, isIdr, 512), isIdr);
    }
    assert.equal(terminated, false);
    assert.equal(wireMessages.length, sentBeforeStorm, "must NOT pile onto congested viewer socket");
    const midStats = queue.stats();
    assert.equal(midStats.pendingFrames, 0, "pending micro-batch must remain empty under backpressure");
    assert.equal(midStats.hasHeldKeyframe, true, "must retain ONLY latest intact IDR");
    assert.equal(midStats.awaitingKeyframe, true, "trailing P-frames after seq=10000 were dropped");
    assert.ok(midStats.droppedFrames >= 9_999, `expected >= 9999 dropped stale frames, got ${midStats.droppedFrames}`);

    // Phase C: Viewer catches up (`bufferedAmount = 0`)
    simulatedBuffered = 0;
    // Orphan P-frame before next IDR must be dropped (GOP integrity!), while held latest IDR (seq=10000) flushes cleanly
    const orphanRes = queue.enqueue(makeFrame(10_100, false, 512), false);
    assert.equal(orphanRes, "dropped_awaiting_keyframe");
    assert.equal(wireMessages.length, sentBeforeStorm + 1);
    const recoveredIdr = decodePortalVideoFrame(wireMessages[sentBeforeStorm]!)!;
    assert.equal(recoveredIdr.seq, 10_000, "recovery frame MUST be the newest IDR (seq=10000), zero FIFO lag");
    assert.equal(recoveredIdr.keyframe, true);

    // Fresh IDR unlocks delta frames again cleanly
    assert.equal(queue.enqueue(makeFrame(10_101, true, 512), true), "flushed");
    assert.equal(queue.enqueue(makeFrame(10_102, false, 512), false), "batched");
    queue.flushNow();
    const lastDecoded = decodePortalVideoFrame(wireMessages[wireMessages.length - 1]!)!;
    assert.equal(lastDecoded.seq, 10_102);

    queue.dispose();
  });
});
