/**
 * Permanent Regression & Chaos Suite (`v0.3.46-beta.9` Track 1 / `TICK-B9-XFER` Hostd):
 * 1. `ChunkedPutManager` concurrent out-of-order 32-chunk upload + duplicate retransmit + zero-hole rejection + SHA-256 parity.
 * 2. `bundleHtmlForRelay` & `sanitizeBundledHtmlTitle` multiline `<title>` control-char stripping.
 * 3. `WebRtcDirectServer` `BulkLane` 1 MiB saturation: `hp-fast` / `hp-rpc` `pong` zero-block priority + decoupled interactive `queueBytes`.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { LARGE_PUT_LIMITS, WEBRTC_RPC_CHANNEL } from "@herdr-pocket/protocol";
import { ChunkedPutManager } from "../src/put.ts";
import { bundleHtmlForRelay, sanitizeBundledHtmlTitle } from "../src/portal/p2pFiles.ts";
import {
  WEBRTC_BULK_CHANNEL,
  WEBRTC_FAST_CHANNEL,
  WebRtcDirectServer,
  patchWeriftSctpTransport,
} from "../src/webrtc.ts";

describe("TICK-B9-XFER Hostd: ChunkedPutManager concurrency, HTML title sanitization, and WebRTC bulk/pong isolation", () => {
  test("ChunkedPutManager handles 32 concurrent out-of-order chunks + duplicate retransmits with 100% SHA-256 parity and rejects holes", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "hp-chunked-put-concurrent-"));
    const mgr = new ChunkedPutManager({
      filesDir: () => root,
      putThroughHc: async (_id, file) => file,
    });
    t.after(() => {
      mgr.dispose();
      rmSync(root, { recursive: true, force: true });
    });

    // Use 32 chunks at host's exact chunk size? Wait: 32 x 2 MiB = 64 MiB is fast in memory,
    // OR we can override session.chunkBytes to 32 KiB on a 32-chunk (1 MiB) payload for blazing fast deterministic CI!
    const chunkCount = 32;
    const customChunkBytes = 32 * 1024;
    const totalBytes = (chunkCount - 1) * customChunkBytes + 17_777;
    const payload = Buffer.alloc(totalBytes);
    for (let i = 0; i < totalBytes; i += 1) {
      payload[i] = (i * 131 + 29) & 0xff;
    }

    const begin = await mgr.begin({
      agentKey: "d/herdr:t1",
      source: "herdr",
      localId: "t1",
      name: "concurrent-32.bin",
      mime: "application/octet-stream",
      totalBytes,
    });
    const session = (mgr as unknown as { sessions: Map<string, { chunkBytes: number }> }).sessions.get(begin.uploadId)!;
    assert.equal(session.chunkBytes, LARGE_PUT_LIMITS.chunkBytes);
    session.chunkBytes = customChunkBytes;

    // Shuffle indices deterministically so chunks arrive completely out of order in parallel
    const indices = Array.from({ length: chunkCount }, (_, i) => i);
    for (let i = indices.length - 1; i > 0; i -= 1) {
      const j = (i * 7 + 3) % (i + 1);
      [indices[i], indices[j]] = [indices[j]!, indices[i]!];
    }

    // Write all 32 chunks concurrently + inject duplicate retransmits of chunks 0, 15, 31!
    const duplicateIndices = [0, 15, 31];
    await Promise.all([
      ...indices.map(async (idx) => {
        const start = idx * customChunkBytes;
        const end = Math.min(totalBytes, start + customChunkBytes);
        const res = await mgr.writeChunk(begin.uploadId, idx, payload.subarray(start, end).toString("base64"));
        assert.ok(res.receivedBytes > 0 && res.receivedBytes <= totalBytes);
      }),
      ...duplicateIndices.map(async (idx) => {
        const start = idx * customChunkBytes;
        const end = Math.min(totalBytes, start + customChunkBytes);
        await mgr.writeChunk(begin.uploadId, idx, payload.subarray(start, end).toString("base64"));
      }),
    ]);

    // Retransmit chunk 15 one more time after all landed and verify exact receivedBytes === totalBytes (no overcounting!)
    const dupRes = await mgr.writeChunk(
      begin.uploadId,
      15,
      payload.subarray(15 * customChunkBytes, 16 * customChunkBytes).toString("base64"),
    );
    assert.equal(dupRes.receivedBytes, totalBytes, "duplicate retransmit must preserve exact receivedBytes");

    const fin = await mgr.finish(begin.uploadId);
    const onDisk = readFileSync(fin.path);
    assert.equal(onDisk.byteLength, totalBytes);
    assert.equal(
      createHash("sha256").update(onDisk).digest("hex"),
      createHash("sha256").update(payload).digest("hex"),
      "concurrent 32-chunk file must match source SHA-256 bit-for-bit",
    );

    // Hole detection: upload chunks 0..31 EXCEPT chunk 17 -> even though chunk 31 extends file size to totalBytes,
    // finish() MUST reject the missing chunk instead of committing a sparse-zero corrupt file!
    const holeBegin = await mgr.begin({
      agentKey: "d/herdr:t1",
      source: "herdr",
      localId: "t1",
      name: "hole-test.bin",
      mime: "application/octet-stream",
      totalBytes,
    });
    const holeSession = (mgr as unknown as { sessions: Map<string, { chunkBytes: number }> }).sessions.get(holeBegin.uploadId)!;
    holeSession.chunkBytes = customChunkBytes;

    await Promise.all(
      indices
        .filter((idx) => idx !== 17)
        .map(async (idx) => {
          const start = idx * customChunkBytes;
          const end = Math.min(totalBytes, start + customChunkBytes);
          await mgr.writeChunk(holeBegin.uploadId, idx, payload.subarray(start, end).toString("base64"));
        }),
    );
    await assert.rejects(
      () => mgr.finish(holeBegin.uploadId),
      /缺失|不完整/,
      "finish() MUST reject uploads with missing interior chunk holes",
    );

    // [QA P1-1] Exact chunk length guard: reject oversized/shortened middle & tail chunks BEFORE write
    // so an oversized chunk #0 can NEVER overwrite chunk #1 and silently commit a corrupted file!
    const exactBegin = await mgr.begin({
      agentKey: "d/herdr:t1",
      source: "herdr",
      localId: "t1",
      name: "exact-len-guard.bin",
      mime: "application/octet-stream",
      totalBytes: customChunkBytes * 2 + 1234, // 3 chunks: 32 KiB, 32 KiB, 1234 B
    });
    const exactSession = (mgr as unknown as { sessions: Map<string, { chunkBytes: number }> }).sessions.get(exactBegin.uploadId)!;
    exactSession.chunkBytes = customChunkBytes;

    const c0Valid = Buffer.alloc(customChunkBytes, 0x11);
    const c1Valid = Buffer.alloc(customChunkBytes, 0x22);
    const c2Valid = Buffer.alloc(1234, 0x33);

    // Upload chunk #1 first
    await mgr.writeChunk(exactBegin.uploadId, 1, c1Valid.toString("base64"));

    // Oversized middle chunk #0 (would spill into chunk #1 bytes if written!) MUST be rejected
    const c0Oversized = Buffer.alloc(customChunkBytes + 512, 0xee);
    await assert.rejects(
      () => mgr.writeChunk(exactBegin.uploadId, 0, c0Oversized.toString("base64")),
      /长度不匹配/,
      "oversized middle chunk #0 MUST be rejected before touching disk",
    );

    // Truncated middle chunk #0 MUST be rejected
    const c0Short = Buffer.alloc(customChunkBytes - 1, 0xdd);
    await assert.rejects(
      () => mgr.writeChunk(exactBegin.uploadId, 0, c0Short.toString("base64")),
      /长度不匹配/,
      "shortened middle chunk #0 MUST be rejected",
    );

    // Oversized tail chunk #2 MUST be rejected
    await assert.rejects(
      () => mgr.writeChunk(exactBegin.uploadId, 2, Buffer.alloc(1235, 0xcc).toString("base64")),
      /长度不匹配/,
      "oversized tail chunk MUST be rejected",
    );

    // Truncated tail chunk #2 MUST be rejected
    await assert.rejects(
      () => mgr.writeChunk(exactBegin.uploadId, 2, Buffer.alloc(1233, 0xbb).toString("base64")),
      /长度不匹配/,
      "truncated tail chunk MUST be rejected",
    );

    // Supply valid chunk #0 and #2 -> finish succeeds and chunk #1 is 100% uncorrupted (all 0x22)!
    await mgr.writeChunk(exactBegin.uploadId, 0, c0Valid.toString("base64"));
    await mgr.writeChunk(exactBegin.uploadId, 2, c2Valid.toString("base64"));
    const exactFin = await mgr.finish(exactBegin.uploadId);
    const exactDisk = readFileSync(exactFin.path);
    const exactExpected = Buffer.concat([c0Valid, c1Valid, c2Valid]);
    assert.equal(exactDisk.byteLength, exactExpected.byteLength);
    assert.equal(
      createHash("sha256").update(exactDisk).digest("hex"),
      createHash("sha256").update(exactExpected).digest("hex"),
      "rejected oversized chunk #0 must leave chunk #1 completely intact",
    );
  });

  test("bundleHtmlForRelay & sanitizeBundledHtmlTitle strip multiline \\r\\n\\t and control chars from <title>", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-html-title-sanitize-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const html = [
      "<!doctype html>",
      "<html><head>",
      "<title>\n\t  Herdr Pocket\r\n  v0.3.46\tDelivery Report\x00\x1f  \n</title>",
      "</head><body><h1>OK</h1></body></html>",
    ].join("\n");
    writeFileSync(join(dir, "report.html"), html, "utf8");

    const bundled = await bundleHtmlForRelay(dir, { path: "report.html" }, {});
    assert.equal(bundled.title, "Herdr Pocket v0.3.46 Delivery Report");
    assert.equal(/[\u0000-\u001f\u007f]/.test(bundled.title), false, "bundled title must contain zero control chars");

    assert.equal(sanitizeBundledHtmlTitle("\r\n\t\x00", "fallback\nname.html"), "fallback name.html");
    assert.equal(sanitizeBundledHtmlTitle("  \t ", "\r\n"), "preview.html");
  });

  test("WebRTC BulkLane 1 MiB saturation: hp-fast pong bypasses bulkLane with zero block and isolates interactive queueBytes", async () => {
    // 1. Verify `ensureControlPeer` isolates `bufferedBytes` (interactive) from `bulkQueueBytes` (bulkLane + hp-bulk + hp-portal)
    //    and routes `pong` straight to `hp-fast` ahead of a 1 MiB queued bulk RPC payload.
    const server = new WebRtcDirectServer({
      hostId: () => "host-bulk-iso",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: {} as never,
      portalTickets: {} as never,
    });

    const sentFast: string[] = [];
    const sentBulk: string[] = [];
    const sentRpc: string[] = [];

    const makeFakeDc = (label: string, sink: string[], bufferedAmount = 0) => ({
      label,
      readyState: "open",
      bufferedAmount,
      bufferedAmountLowThreshold: 0,
      bufferedAmountLow: { subscribe: () => ({ unSubscribe: () => {} }) },
      send: (data: string) => {
        sink.push(data);
      },
      close: () => {},
    });

    const fastDc = makeFakeDc(WEBRTC_FAST_CHANNEL, sentFast, 0);
    const rpcDc = makeFakeDc(WEBRTC_RPC_CHANNEL, sentRpc, 0);
    // Simulate saturated hp-bulk (768 KiB bufferedAmount so BulkLane pauses waiting for low-water!)
    const bulkDc = makeFakeDc(WEBRTC_BULK_CHANNEL, sentBulk, 768 * 1024);

    const active = {
      peerId: "p-iso",
      deviceId: "viewer-1",
      pc: {},
      rpcDc,
      fastDc,
      bulkDc,
      portalDc: null,
      fastRpcIds: new Set<string>(),
      closed: false,
      cleanup: () => {},
    };

    const peer = (
      server as unknown as { ensureControlPeer: (a: unknown, onDone: () => void) => import("../src/direct.ts").DirectPeer }
    ).ensureControlPeer(active, () => {});

    // Enqueue a 1.2 MiB bulk RPC response -> enters BulkLane and blocks on hp-bulk high-water
    peer.send({
      type: "rpc_result",
      id: "r-heavy",
      result: { html: "X".repeat(1200 * 1024) },
    });

    const stats = peer.queueStats?.();
    assert.ok(stats);
    assert.equal(stats.bufferedBytes, 0, "interactive bufferedBytes MUST stay 0 while 1.2 MiB is queued in BulkLane/hp-bulk");
    assert.ok(
      (stats.bulkQueueBytes ?? 0) >= 1200 * 1024,
      `bulkQueueBytes must reflect >=1.2 MiB bulk queue, got ${stats.bulkQueueBytes}`,
    );

    // Send a `pong` while BulkLane is saturated -> MUST immediately flush over `hp-fast` synchronously!
    peer.send({ type: "pong", t: 4242, queueBytes: stats.bufferedBytes, bulkQueueBytes: stats.bulkQueueBytes });
    assert.equal(sentFast.length, 1, "pong MUST send immediately on hp-fast without entering BulkLane");
    const pongMsg = JSON.parse(sentFast[0]!) as { type: string; t: number; queueBytes: number; bulkQueueBytes: number };
    assert.equal(pongMsg.type, "pong");
    assert.equal(pongMsg.t, 4242);
    assert.equal(pongMsg.queueBytes, 0);
    assert.ok(pongMsg.bulkQueueBytes >= 1200 * 1024);

    server.stop();

    // 2. Verify `patchWeriftSctpTransport` safeFlush prioritizes BOTH `hp-fast` AND `hp-rpc` pong frames
    //    ahead of paused bulk chunks even when `outboundQueue` exceeds `HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS`!
    const flushedStreams: Array<{ streamId: number; payload: string }> = [];
    const sctpTransport: Record<string, unknown> = {
      dataChannelId: 1,
      dataChannels: {},
      dataChannelQueue: [
        [{ label: WEBRTC_BULK_CHANNEL, id: 5, ordered: true, addBufferedAmount: () => {} }, 51, Buffer.from("BULK_PAYLOAD")],
        [{ label: WEBRTC_RPC_CHANNEL, id: 1, ordered: true, addBufferedAmount: () => {} }, 51, Buffer.from('{"type":"pong","t":111}')],
        [{ label: WEBRTC_FAST_CHANNEL, id: 3, ordered: true, addBufferedAmount: () => {} }, 51, Buffer.from('{"type":"pong","t":222}')],
      ],
      sctp: {
        associationState: 4, // ESTABLISHED
        outboundQueue: Array.from({ length: 128 }, () => ({})), // bulkPaused = true!
        send: async (streamId: number, _ppid: number, userData: Buffer) => {
          flushedStreams.push({ streamId, payload: userData.toString("utf8") });
        },
      },
      dataChannelFlush: async () => {},
    };

    patchWeriftSctpTransport(sctpTransport as never);
    await (sctpTransport.dataChannelFlush as () => Promise<void>)();

    assert.equal(flushedStreams.length, 2, "both hp-rpc pong and hp-fast pong must bypass bulkPaused");
    assert.ok(flushedStreams.some((f) => f.payload.includes('"t":111')), "hp-rpc pong must bypass bulkPaused");
    assert.ok(flushedStreams.some((f) => f.payload.includes('"t":222')), "hp-fast pong must bypass bulkPaused");
    assert.equal(
      (sctpTransport.dataChannelQueue as unknown[]).length,
      1,
      "bulk chunk stays cleanly paused while pongs bypass immediately",
    );
  });
});
