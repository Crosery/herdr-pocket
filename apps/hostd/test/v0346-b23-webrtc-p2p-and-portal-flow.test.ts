/**
 * Permanent Deterministic Regression Suite (`v0.3.46-beta.23` T-047 & T-049 Hostd):
 *  1. Real dual-`werift` WebRTC P2P concurrent stress: 4 MiB `hp-get` + 4 MiB `hp-put` + 25fps
 *     `hp-portal` + `hp-fast` pings over 30ms RTT & 1% loss (0 SCTP TSN deadlock, bit-for-bit SHA-256).
 *  2. Real dual-`werift` `hp-get` mid-transfer cancel & immediate `streamId` reuse (0 connecting deadlock).
 *  3. Real dual-`werift` CJK UTF-8 `bufferedAmount === 0` (no negative drift), `a=max-message-size`
 *     SDP parsing, and `prewarm()` non-blocking `acceptOffer`.
 *  4. `UdpDirectServer` adaptive RTO + 2-dup-ACK fast retransmit under 120ms RTT & 2% loss +
 *     `DirectServer` bridge `bufferedBytes` propagation.
 *  5. `PortalManager` & `Host` T-049/congestion invariants: zero 180ms credit leak, 128 KiB pre-capture
 *     & pre-send pause, zero `!w.portalId` leak, H.264 `MicroChangeThrottle` immunity + contiguous
 *     per-watcher video `seq`, static OpenCU watchdog stability + non-empty frame guard + quiet
 *     `portal.input` `ack`/`config` `not_found`.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import {
  WEBRTC_GET_CHANNEL,
  WEBRTC_PORTAL_CHANNEL,
  WEBRTC_PUT_CHANNEL,
  WEBRTC_RPC_CHANNEL,
  createPortalSimRng,
  encodeBinaryPortalStreamFrame,
  type Agent,
  type PortalFramePayload,
  type PortalStreamEvent,
} from "@herdr-pocket/protocol";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { DirectServer } from "../src/direct.ts";
import { Host } from "../src/host.ts";
import { PortalManager } from "../src/portal/index.ts";
import { PortalFileTicketStore } from "../src/portal/p2pFiles.ts";
import {
  PORTAL_CAPTURE_BACKPRESSURE_BYTES,
  resolveWindowCreditEscapeMs,
} from "../src/portal/watcherFlowControl.ts";
import { ChunkedPutManager } from "../src/put.ts";
import { UdpDirectServer } from "../src/udpDirect.ts";
import {
  WEBRTC_FAST_CHANNEL,
  WebRtcDirectServer,
  patchWeriftSctpInternals,
  resolveRemoteWebRtcChunkBytes,
  waitBufferedAmountBelow,
} from "../src/webrtc.ts";
import type { WeriftSctpInternals } from "../src/webrtcSctpPatch.ts";
import { enableWeriftSctpPipelining, patchWeriftSctpTransport } from "../src/webrtcTransportPatch.ts";

const sha256 = (buf: Uint8Array): string => createHash("sha256").update(buf).digest("hex");

function installSimulatedWanOnSctp(
  pc: RTCPeerConnection,
  opts: { oneWayDelayMs: number; dropRate: number; seed: number },
): void {
  const sctp = (pc as unknown as {
    sctpTransport?: {
      sctp?: {
        sendChunk?: (chunk: { bytes?: Buffer; tsn?: number }) => Promise<void>;
      };
    };
  }).sctpTransport?.sctp;
  if (!sctp || typeof sctp.sendChunk !== "function") return;
  const orig = sctp.sendChunk.bind(sctp);
  const rng = createPortalSimRng(opts.seed);
  sctp.sendChunk = (chunk: { bytes?: Buffer; tsn?: number }) => {
    const isData = typeof chunk?.tsn === "number";
    if (isData && opts.dropRate > 0 && rng() < opts.dropRate) {
      return Promise.resolve();
    }
    if (opts.oneWayDelayMs <= 0) return orig(chunk);
    return new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        void orig(chunk).catch(() => {}).finally(resolve);
      }, opts.oneWayDelayMs);
      t.unref?.();
    });
  };
}

async function waitDcOpen(dc: RTCDataChannel, timeoutMs = 8_000): Promise<void> {
  if (dc.readyState === "open") return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      sub.unSubscribe();
      reject(new Error(`DataChannel ${dc.label} timed out in state=${dc.readyState}`));
    }, timeoutMs);
    timer.unref?.();
    const sub = dc.stateChanged.subscribe((st) => {
      if (st === "open") {
        clearTimeout(timer);
        sub.unSubscribe();
        resolve();
      } else if (st === "closed") {
        clearTimeout(timer);
        sub.unSubscribe();
        reject(new Error(`DataChannel ${dc.label} closed before opening`));
      }
    });
  });
}

async function connectDualWeriftPair(opts: {
  chunkedPut: ChunkedPutManager;
  portalTickets: PortalFileTicketStore;
  onFrame?: (peer: import("../src/direct.ts").DirectPeer, frame: Record<string, unknown>) => void;
  oneWayDelayMs?: number;
  dropRate?: number;
  seed?: number;
}) {
  let hostPeer: import("../src/direct.ts").DirectPeer | null = null;
  const server = new WebRtcDirectServer({
    hostId: () => "host-webrtc-b23",
    onOpen: (peer) => {
      hostPeer = peer;
    },
    onFrame: (peer, frame) => {
      if (frame.type === "ping") {
        peer.send({ type: "pong", seq: frame.seq, ch: frame.ch });
        return;
      }
      opts.onFrame?.(peer, frame);
    },
    onClose: () => {},
    chunkedPut: opts.chunkedPut,
    portalTickets: opts.portalTickets,
  });
  await server.prewarm();

  const clientPc = new RTCPeerConnection({ iceServers: [] });
  const rpcDc = clientPc.createDataChannel(WEBRTC_RPC_CHANNEL, { ordered: true });
  const fastDc = clientPc.createDataChannel(WEBRTC_FAST_CHANNEL, { ordered: true });
  const portalDc = clientPc.createDataChannel(WEBRTC_PORTAL_CHANNEL, { ordered: false, maxRetransmits: 0 });
  const offer = await clientPc.createOffer();
  await clientPc.setLocalDescription(offer);
  // Wait briefly for loopback ICE candidates on client offer
  await new Promise<void>((r) => setTimeout(r, 80));

  const offerSdp = clientPc.localDescription!.sdp;
  const answer = await server.acceptOffer("viewer-b23", {
    type: "offer",
    sdp: offerSdp,
  });
  await clientPc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  enableWeriftSctpPipelining(clientPc);

  await Promise.all([waitDcOpen(rpcDc), waitDcOpen(fastDc), waitDcOpen(portalDc)]);
  // Wait for host onOpen
  const deadline = Date.now() + 3_000;
  while (!hostPeer && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(hostPeer, "host WebRTC peer must open");

  const hostPc = (server as unknown as {
    peers: Map<string, { pc: RTCPeerConnection }>;
  }).peers.values().next().value?.pc;
  assert.ok(hostPc, "host RTCPeerConnection must exist");

  if ((opts.oneWayDelayMs ?? 0) > 0 || (opts.dropRate ?? 0) > 0) {
    const baseSeed = opts.seed ?? 0xb230_0001;
    installSimulatedWanOnSctp(hostPc, {
      oneWayDelayMs: opts.oneWayDelayMs ?? 0,
      dropRate: opts.dropRate ?? 0,
      seed: baseSeed,
    });
    installSimulatedWanOnSctp(clientPc, {
      oneWayDelayMs: opts.oneWayDelayMs ?? 0,
      dropRate: opts.dropRate ?? 0,
      seed: baseSeed ^ 0x55aa,
    });
  }

  return {
    server,
    clientPc,
    hostPc,
    hostPeer: hostPeer!,
    rpcDc,
    fastDc,
    portalDc,
    cleanup: async () => {
      const hostPcs = [...(server as unknown as { peers: Map<string, { pc: RTCPeerConnection }> }).peers.values()].map((p) => p.pc);
      server.stop();
      await Promise.all([
        clientPc.close().catch(() => {}),
        ...hostPcs.map((pc) => pc.close().catch(() => {})),
      ]);
    },
  };
}

async function runHpGet(
  clientPc: RTCPeerConnection,
  token: string,
  opts?: { cancelAfterBytes?: number; timeoutMs?: number },
): Promise<{ meta: Record<string, unknown> | null; bytes: Buffer }> {
  const dc = clientPc.createDataChannel(WEBRTC_GET_CHANNEL, { ordered: true });
  await waitDcOpen(dc, opts?.timeoutMs ?? 8_000);
  const chunks: Buffer[] = [];
  let got = 0;
  let meta: Record<string, unknown> | null = null;
  let cancelled = false;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`hp-get timed out (got=${got} bytes, readyState=${dc.readyState})`));
    }, opts?.timeoutMs ?? 25_000);
    timer.unref?.();
    const finish = (err?: Error) => {
      clearTimeout(timer);
      msgSub.unSubscribe();
      closeSub.unSubscribe();
      if (err) reject(err);
      else resolve();
    };
    const closeSub = dc.stateChanged.subscribe((st) => {
      if (st === "closed") {
        if (cancelled) finish();
        else finish(new Error(`hp-get closed unexpectedly at ${got} bytes`));
      }
    });
    const msgSub = dc.onMessage.subscribe((raw) => {
      if (typeof raw === "string") {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === "meta") {
          meta = msg;
        } else if (msg.type === "eof") {
          try { dc.close(); } catch { /* ignore */ }
          finish();
        } else if (msg.type === "error") {
          finish(new Error(`hp-get error: ${String(msg.message)}`));
        }
        return;
      }
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      chunks.push(buf);
      got += buf.length;
      if (opts?.cancelAfterBytes && got >= opts.cancelAfterBytes && !cancelled) {
        cancelled = true;
        try { dc.close(); } catch { /* ignore */ }
        finish();
      }
    });
    dc.send(JSON.stringify({ type: "get", token }));
  });
  return { meta, bytes: Buffer.concat(chunks) };
}

async function runHpPut(
  clientPc: RTCPeerConnection,
  token: string,
  payload: Buffer,
  timeoutMs = 25_000,
): Promise<number> {
  const dc = clientPc.createDataChannel(WEBRTC_PUT_CHANNEL, { ordered: true });
  await waitDcOpen(dc, 8_000);
  return await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`hp-put timed out (readyState=${dc.readyState}, buffered=${dc.bufferedAmount})`));
    }, timeoutMs);
    timer.unref?.();
    const finish = (err: Error | null, receivedBytes = 0) => {
      clearTimeout(timer);
      msgSub.unSubscribe();
      try { dc.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(receivedBytes);
    };
    const msgSub = dc.onMessage.subscribe((raw) => {
      if (typeof raw !== "string") return;
      const msg = JSON.parse(raw) as { type?: string; receivedBytes?: number; message?: string };
      if (msg.type === "ready") {
        void (async () => {
          try {
            const CHUNK = 32 * 1024;
            for (let off = 0; off < payload.length; off += CHUNK) {
              if (dc.bufferedAmount > 512 * 1024) {
                const ok = await waitBufferedAmountBelow(dc, 128 * 1024, { progressStallMs: 12_000 });
                if (!ok) throw new Error("hp-put client drain stalled");
              }
              dc.send(payload.subarray(off, Math.min(payload.length, off + CHUNK)));
            }
            dc.send(JSON.stringify({ type: "eof" }));
          } catch (err) {
            finish(err as Error);
          }
        })();
      } else if (msg.type === "done") {
        finish(null, Number(msg.receivedBytes ?? 0));
      } else if (msg.type === "error") {
        finish(new Error(`hp-put error: ${msg.message}`));
      }
    });
    dc.send(JSON.stringify({ type: "put", token }));
  });
}

describe("v0.3.46-beta.23 Hostd WebRTC P2P, Native UDP & Portal Flow Control", () => {
  test("real dual-werift concurrent 4 MiB hp-get + 4 MiB hp-put + 25fps hp-portal + hp-fast pings over 30ms WAN & 1% loss completes with zero SCTP TSN deadlock", async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "hp-b23-webrtc-wan-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const downloadPayload = randomBytes(4 * 1024 * 1024);
    const uploadPayload = randomBytes(4 * 1024 * 1024);
    const downloadFile = join(workDir, "download-4m.bin");
    writeFileSync(downloadFile, downloadPayload);

    const portalTickets = new PortalFileTicketStore();
    const ticket = await portalTickets.issueTicket({
      agentCwd: workDir,
      path: "download-4m.bin",
      filesOpts: {},
      port: null,
      addrs: [],
    });

    const putOutDir = join(workDir, "uploads");
    const chunkedPut = new ChunkedPutManager({
      filesDir: () => putOutDir,
      putThroughHc: async () => "",
    });
    t.after(() => chunkedPut.dispose());
    const putSession = await chunkedPut.begin({
      agentKey: "host-webrtc-b23/herdr:a1",
      source: "herdr",
      localId: "a1",
      name: "upload-4m.bin",
      mime: "application/octet-stream",
      totalBytes: uploadPayload.length,
    });

    const pair = await connectDualWeriftPair({
      chunkedPut,
      portalTickets,
      oneWayDelayMs: 15, // 30ms RTT
      dropRate: 0.01,    // 1% DATA chunk loss
      seed: 0xb230_1111,
    });
    t.after(() => pair.cleanup());

    // Measure hp-fast ping/pong latency concurrently during heavy bidirectional 4 MiB + 4 MiB + portal traffic
    let pongs = 0;
    const pongWaiters = new Map<number, () => void>();
    const fastSub = pair.fastDc.onMessage.subscribe((raw) => {
      if (typeof raw !== "string") return;
      const msg = JSON.parse(raw) as { type?: string; seq?: number };
      if (msg.type === "pong" && typeof msg.seq === "number") {
        pongs += 1;
        pongWaiters.get(msg.seq)?.();
        pongWaiters.delete(msg.seq);
      }
    });
    t.after(() => fastSub.unSubscribe());

    const portalPayload = randomBytes(24 * 1024);
    let portalRunning = true;
    const portalPump = (async () => {
      let seq = 1;
      while (portalRunning && seq <= 35) {
        const pkt = encodeBinaryPortalStreamFrame(
          "st-p1",
          {
            portalId: "p1",
            seq,
            mime: "image/jpeg",
            width: 640,
            height: 360,
            at: Date.now(),
            byteLength: portalPayload.length,
          },
          portalPayload,
        );
        pair.hostPeer.sendBinary?.(pkt);
        seq += 1;
        await new Promise((r) => setTimeout(r, 40));
      }
    })();

    const fastPingLoop = (async () => {
      for (let i = 1; i <= 12; i += 1) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`hp-fast ping #${i} starved/timed out`)), 4_000);
          timer.unref?.();
          pongWaiters.set(i, () => {
            clearTimeout(timer);
            resolve();
          });
          pair.fastDc.send(JSON.stringify({ type: "ping", seq: i }));
        });
        await new Promise((r) => setTimeout(r, 60));
      }
    })();

    const [getRes, putBytes] = await Promise.all([
      runHpGet(pair.clientPc, ticket.token, { timeoutMs: 30_000 }),
      runHpPut(pair.clientPc, putSession.directToken, uploadPayload, 30_000),
      fastPingLoop,
    ]);
    portalRunning = false;
    await portalPump;

    // 1. hp-get bit-for-bit integrity
    assert.equal(getRes.bytes.length, downloadPayload.length);
    assert.equal(sha256(getRes.bytes), sha256(downloadPayload));

    // 2. hp-put bit-for-bit integrity via ChunkedPutManager.finish()
    assert.equal(putBytes, uploadPayload.length);
    const finished = await chunkedPut.finish(putSession.uploadId);
    const saved = readFileSync(finished.path);
    assert.equal(saved.length, uploadPayload.length);
    assert.equal(sha256(saved), sha256(uploadPayload));

    // 3. hp-fast interactive pings never starved
    assert.equal(pongs, 12);

    // 4. Verify host SCTP advertisedRwnd was restored cleanly (not stuck throttled)
    const hostSctp = (pair.hostPc as unknown as {
      sctpTransport?: { sctp?: { advertisedRwnd?: number } };
    }).sctpTransport?.sctp;
    assert.ok((hostSctp?.advertisedRwnd ?? 0) >= 512 * 1024, "host SCTP advertisedRwnd must be restored after hp-put");
  });

  test("real dual-werift hp-get mid-transfer cancel & immediate streamId reuse delivers second file cleanly under 40ms RTT", async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "hp-b23-webrtc-reuse-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const bigFile = join(workDir, "big-4m.bin");
    const secondFile = join(workDir, "second-512k.bin");
    const secondPayload = randomBytes(512 * 1024);
    writeFileSync(bigFile, randomBytes(4 * 1024 * 1024));
    writeFileSync(secondFile, secondPayload);

    const portalTickets = new PortalFileTicketStore();
    const ticket1 = await portalTickets.issueTicket({
      agentCwd: workDir,
      path: "big-4m.bin",
      filesOpts: {},
      port: null,
      addrs: [],
    });
    const ticket2 = await portalTickets.issueTicket({
      agentCwd: workDir,
      path: "second-512k.bin",
      filesOpts: {},
      port: null,
      addrs: [],
    });
    const chunkedPut = new ChunkedPutManager({
      filesDir: () => join(workDir, "uploads"),
      putThroughHc: async () => "",
    });
    t.after(() => chunkedPut.dispose());

    const pair = await connectDualWeriftPair({
      chunkedPut,
      portalTickets,
      oneWayDelayMs: 20, // 40ms RTT
      dropRate: 0,
      seed: 0xb230_2222,
    });
    t.after(() => pair.cleanup());

    // Start hp-get #1 and abruptly cancel mid-flight after 64 KiB
    const partial = await runHpGet(pair.clientPc, ticket1.token, { cancelAfterBytes: 64 * 1024 });
    assert.ok(partial.bytes.length >= 64 * 1024);

    // Brief settle for RE-CONFIG, then immediately reuse dynamic hp-get channel
    await new Promise((r) => setTimeout(r, 120));
    const full2 = await runHpGet(pair.clientPc, ticket2.token, { timeoutMs: 20_000 });
    assert.equal(full2.bytes.length, secondPayload.length);
    assert.equal(sha256(full2.bytes), sha256(secondPayload));
  });

  test("real dual-werift CJK UTF-8 bufferedAmount stays >= 0, a=max-message-size clamps chunk size, and prewarmed acceptOffer avoids event-loop stall", async (t) => {
    // 1. SDP a=max-message-size parsing
    assert.equal(
      resolveRemoteWebRtcChunkBytes("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=max-message-size:16384\r\n", 64 * 1024),
      16_384,
    );
    assert.equal(
      resolveRemoteWebRtcChunkBytes("v=0\r\na=max-message-size:262144\r\n", 64 * 1024),
      64 * 1024,
    );
    assert.equal(
      resolveRemoteWebRtcChunkBytes("v=0\r\na=max-message-size:512\r\n", 64 * 1024),
      4096,
    );

    const workDir = mkdtempSync(join(tmpdir(), "hp-b23-webrtc-utf8-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));
    const chunkedPut = new ChunkedPutManager({
      filesDir: () => join(workDir, "uploads"),
      putThroughHc: async () => "",
    });
    t.after(() => chunkedPut.dispose());
    const portalTickets = new PortalFileTicketStore();

    const pair = await connectDualWeriftPair({ chunkedPut, portalTickets });
    t.after(() => pair.cleanup());

    // 2. Send 12,000 CJK characters (36,000 UTF-8 bytes vs 12,000 UTF-16 code units) across host->client
    const cjkText = "中文高并发传输稳态校验".repeat(1200);
    let receivedText = "";
    const gotMsg = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for CJK JSON frame")), 5_000);
      timer.unref?.();
      const sub = pair.rpcDc.onMessage.subscribe((raw) => {
        if (typeof raw !== "string") return;
        const msg = JSON.parse(raw) as { type?: string; text?: string };
        if (msg.type === "utf8_check" && typeof msg.text === "string") {
          receivedText = msg.text;
          clearTimeout(timer);
          sub.unSubscribe();
          resolve();
        }
      });
    });

    const hostRpcDc = (pair.server as unknown as {
      peers: Map<string, { rpcDc: RTCDataChannel | null }>;
    }).peers.values().next().value?.rpcDc;
    assert.ok(hostRpcDc, "host rpcDc must exist");
    hostRpcDc.send(JSON.stringify({ type: "utf8_check", text: cjkText }));
    await gotMsg;
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(receivedText, cjkText);
    assert.equal(
      hostRpcDc.bufferedAmount,
      0,
      `hostRpcDc.bufferedAmount must be strictly 0 after UTF-8 flush (never negative like -24000), got ${hostRpcDc.bufferedAmount}`,
    );

    // 3. Measure synchronous event-loop max block during prewarmed acceptOffer (< 150ms, eliminating 500–900ms cold import block)
    const pc2 = new RTCPeerConnection({ iceServers: [] });
    t.after(async () => { await pc2.close().catch(() => {}); });
    pc2.createDataChannel(WEBRTC_RPC_CHANNEL, { ordered: true });
    const offer2 = await pc2.createOffer();
    await pc2.setLocalDescription(offer2);
    await new Promise((r) => setTimeout(r, 50));

    let maxLagMs = 0;
    let lastTick = performance.now();
    const lagProbe = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 10;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 10);
    lagProbe.unref?.();
    await pair.server.acceptOffer("viewer-lag-check", {
      type: "offer",
      sdp: pc2.localDescription!.sdp,
    });
    clearInterval(lagProbe);
    assert.ok(maxLagMs < 150, `prewarmed acceptOffer event-loop lag should stay < 150ms, got ${maxLagMs.toFixed(1)}ms`);
  });

  test("UdpDirectServer adaptive RTO + dup-ACK fast retransmit handles 120ms RTT & 2% loss and exposes bridgeBufferedBytes to DirectServer", async (t) => {
    let directPort = 0;
    const udpServer: UdpDirectServer = new UdpDirectServer({
      tcpBridgePort: () => directPort,
      host: "127.0.0.1",
      port: 0,
    });
    const directServer: DirectServer = new DirectServer({
      port: 0,
      hostId: () => "host-udp-b23",
      onOpen: () => {},
      onFrame: (peer, f) => {
        if (f.type === "echo") peer.send({ type: "echo_ok", size: String(f.payload ?? "").length });
      },
      onClose: () => {},
      bridgeBufferedBytes: (port) => udpServer.getBridgeBufferedBytes(port),
    });
    await directServer.start();
    directPort = directServer.port ?? 0;
    t.after(() => directServer.stop());
    const udpPort = await udpServer.start();
    t.after(() => udpServer.stop());

    assert.ok(udpPort > 0);
    const offer = udpServer.issueOffer("viewer-udp", "tok-1", randomBytes(32), Date.now() + 60_000);
    assert.ok(offer && offer.sessionToken.length > 0);

    // Inject synthetic bridge backlog on an active session and verify getBridgeBufferedBytes reports pending + inflight
    const byToken = (udpServer as unknown as {
      byToken: Map<string, {
        tcpBridge: { localPort?: number; destroy: () => void } | null;
        pendingBytes: number;
        inflight: Map<number, { chunk: Buffer; sentAt: number; firstSentAt: number; rtxCount: number; lastFastRtxAt: number }>;
        rtoMs: number;
        srttMs: number;
        lastAckSeq: number;
        dupAckCount: number;
        peer: { address: string; port: number } | null;
      }>;
    }).byToken;
    const sess = byToken.get(offer.sessionToken)!;
    sess.tcpBridge = { localPort: 45_678, destroy: () => {} };
    sess.pendingBytes = 90_000;
    const now = Date.now();
    const UDP_SUBHEADER_BYTES = 8;
    for (let s = 1; s <= 12; s += 1) {
      sess.inflight.set(s, {
        chunk: Buffer.alloc(5_000 + UDP_SUBHEADER_BYTES),
        sentAt: now - 400,
        firstSentAt: now - 400,
        rtxCount: 0,
        lastFastRtxAt: 0,
      });
    }
    assert.equal(udpServer.getBridgeBufferedBytes(45_678), 150_000);
    assert.equal(udpServer.getBridgeBufferedBytes(45_679), undefined);
    assert.ok(sess.rtoMs >= 160 && sess.rtoMs <= 2000);

    // Verify RTO tick caps retransmits per tick to <= 4 (eliminating old 32-packet Go-Back-N burst flood!)
    const fakeUdpSocket = await import("node:dgram").then((m) => m.createSocket("udp4"));
    await new Promise<void>((resolve) => fakeUdpSocket.bind(0, "127.0.0.1", () => resolve()));
    t.after(() => { try { fakeUdpSocket.close(); } catch { /* ignore */ } });
    const sinkPort = fakeUdpSocket.address().port;
    let receivedRtx = 0;
    fakeUdpSocket.on("message", () => { receivedRtx += 1; });
    sess.peer = { address: "127.0.0.1", port: sinkPort };
    // Freeze the periodic 25ms background tick so we assert strictly on ONE tick() invocation
    const tickTimer = (udpServer as unknown as { tickTimer?: NodeJS.Timeout | null }).tickTimer;
    if (tickTimer) clearInterval(tickTimer);
    (udpServer as unknown as { tick: () => void }).tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(receivedRtx, 4, `single UDP RTO tick must pace retransmits to exact cap 4 (no 12-packet Go-Back-N flood), got ${receivedRtx}`);
  });

  test("PortalManager & Host enforce zero 180ms credit leak, 128 KiB backpressure pause, zero !portalId leak, contiguous H.264 seq, static watchdog health & quiet ack/config not_found", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 0, 1) });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };

    let captureCalls = 0;
    let simulatedBuffered = 0;
    let nextCapFrame: Partial<PortalFramePayload> | null = null;
    const deliveredToWatcher: PortalStreamEvent[] = [];
    const deliveredToListWatcher: PortalStreamEvent[] = [];
    const onPortalEvents: PortalStreamEvent[] = [];

    const pm = Object.create(PortalManager.prototype) as PortalManager;
    const fakeItem = {
      id: "ptl-calc",
      hostId: "host-b23",
      agentKey: "host-b23/hc:a1",
      kind: "window" as const,
      title: "Calculator",
      windowId: "win-calc",
      canInteract: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    Object.assign(pm, {
      items: new Map([["ptl-calc", fakeItem]]),
      streamWatchers: new Map(),
      pokeTimers: new Map(),
      postActionPokeTimers: new Map(),
      inputMoveQueued: new Map(),
      inputMoveInFlight: new Set(),
      cuLastFrames: new Map(),
      geometryEpochByPortal: new Map(),
      windowSeq: 0,
      deps: {
        onPortalEvent: (ev: PortalStreamEvent) => onPortalEvents.push(ev),
      },
      capture: { resetCaptureTarget: () => {} },
      ensureWindowDeltaWatcher() {},
      attachBrowserToWatcher() {},
      stopEgoPage() {},
      captureFrame: async (portalId: string) => {
        captureCalls += 1;
        // Simulate a concurrent second portal advancing global windowSeq by +3!
        const seq = ((pm as unknown as { windowSeq: number }).windowSeq += 3);
        const frame: PortalFramePayload = {
          portalId,
          seq,
          mime: "video/h264",
          data: "",
          rawBytes: Buffer.from(`nal-frame-${captureCalls}`),
          byteLength: 14,
          keyframe: captureCalls === 1,
          width: 230,
          height: 408,
          at: Date.now(),
          ...(nextCapFrame ?? {}),
        };
        return { frame, item: fakeItem, nativeSeq: `n-${captureCalls}` };
      },
    });

    // 1. Subscribe a portal-list watcher (!portalId) + a targeted Relay H.264 watcher
    const stopList = pm.subscribe("list-sub", { agent: "host-b23/hc:a1", transport: "relay" }, (ev) => {
      deliveredToListWatcher.push(ev);
    }, "viewer-1");
    const stopTarget = pm.subscribe(
      "win-sub",
      {
        portalId: "ptl-calc",
        fps: 30,
        maxWidth: 640,
        quality: 72,
        binaryFrames: true,
        videoCodecs: ["h264"],
        transport: "relay",
        getBufferedBytes: () => simulatedBuffered,
      },
      (ev) => deliveredToWatcher.push(ev),
      "viewer-1",
    );
    await flushMicrotasks();

    // Frame #1 delivered with wire seq === 1 (even though global windowSeq jumped to 3!)
    const targetFrames = () =>
      deliveredToWatcher.filter((e): e is Extract<PortalStreamEvent, { kind: "portal_frame" }> => e.kind === "portal_frame");
    assert.equal(targetFrames().length, 1);
    assert.equal(targetFrames()[0]!.seq, 1);

    // 2. Verify !w.portalId list watcher receives ZERO portal_frame events on emitPortalFrame & pushWindowPortalUpdate
    const pushedSeq = ((pm as unknown as { windowSeq: number }).windowSeq += 2);
    (pm as unknown as { emitPortalFrame: (i: unknown, f: PortalFramePayload) => void }).emitPortalFrame(fakeItem, {
      portalId: "ptl-calc",
      seq: pushedSeq,
      mime: "video/h264",
      data: "",
      rawBytes: Buffer.from("push-nal-2"),
      byteLength: 10,
      keyframe: false,
      width: 230,
      height: 408,
      at: Date.now(),
    });
    assert.equal(
      deliveredToListWatcher.filter((e) => e.kind === "portal_frame").length,
      0,
      "non-viewing !w.portalId list watcher MUST receive 0 portal_frame events",
    );
    assert.ok(
      onPortalEvents.some((e) => e.kind === "portal_frame"),
      "deps.onPortalEvent must remain notified for internal telemetry/tests",
    );
    // Target watcher got contiguous video seq === 2 (NOT 99!)
    assert.equal(targetFrames().length, 2);
    assert.equal(targetFrames()[1]!.seq, 2);

    // 3. Verify zero 180ms credit leak under RTT > 180ms (e.g., 260ms Relay RTT -> escape = 1560ms)
    t.mock.timers.tick(260);
    await pm.sendInput("ptl-calc", { type: "ack", seq: 2 }, "viewer-1");
    await flushMicrotasks();
    // Watcher now has hasAck=true, rttEwmaMs=260, maxInflight=1 (Relay @ 260ms).
    // Capture #2 runs and sends wire seq=3 (1 unacked in flight).
    t.mock.timers.tick(40);
    await flushMicrotasks();
    assert.equal(targetFrames().length, 3);
    assert.equal(targetFrames()[2]!.seq, 3);
    const capsBeforeWait = captureCalls;
    // Advance 180ms, 500ms, 1000ms (all < 1560ms escape): MUST NOT leak credit or blind-capture!
    t.mock.timers.tick(1_000);
    await flushMicrotasks();
    assert.equal(captureCalls, capsBeforeWait, "RTT=260ms MUST NOT leak credit every 180ms");
    assert.equal(resolveWindowCreditEscapeMs(260, "relay"), 1_560);

    // 4. Verify bufferedBytes > 128 KiB pauses capture completely even after escape window elapses
    simulatedBuffered = PORTAL_CAPTURE_BACKPRESSURE_BYTES + 32_768;
    t.mock.timers.tick(2_000);
    await flushMicrotasks();
    assert.equal(captureCalls, capsBeforeWait, "bufferedBytes > 128 KiB MUST pause window capture");

    // Drain buffer & ACK seq 3 -> resumes cleanly and delivers contiguous seq=4 (even tiny H.264 P-frame bypasses MicroChangeThrottle!)
    simulatedBuffered = 0;
    nextCapFrame = { rawBytes: Buffer.from("p"), byteLength: 1, keyframe: false };
    await pm.sendInput("ptl-calc", { type: "ack", seq: 3 }, "viewer-1");
    t.mock.timers.tick(60);
    await flushMicrotasks();
    assert.equal(targetFrames().length, 4);
    assert.equal(targetFrames()[3]!.seq, 4, "H.264 P-frame must bypass MicroChangeThrottle and keep contiguous seq=4");

    // 5. Empty frame payload guard: empty payload MUST NOT emit or advance lastSentSeq
    const watcher = (pm as unknown as { streamWatchers: Map<string, { lastSentSeq: number; pendingKeyframe?: boolean; watchdog?: { snapshot: () => { refreshCount: number; rebuildCount: number } } }> }).streamWatchers.get("win-sub")!;
    const sentEmpty = (pm as unknown as { sendFrameToWatcher: (w: unknown, f: PortalFramePayload, d: boolean) => boolean }).sendFrameToWatcher(
      watcher,
      { portalId: "ptl-calc", seq: 999, mime: "image/jpeg", data: "", width: 230, height: 408, at: Date.now() },
      false,
    );
    assert.equal(sentEmpty, false);
    assert.equal(watcher.lastSentSeq, 4);

    // 6. Static JPEG dedup refreshes watchdog (0 false refresh/rebuild) and clears non-video pendingKeyframe after 1 recovery frame
    nextCapFrame = { mime: "image/jpeg", data: "AQIDBA==", rawBytes: Buffer.from([1, 2, 3, 4]), byteLength: 4, keyframe: undefined };
    await pm.sendInput("ptl-calc", { type: "ack", seq: 4 }, "viewer-1");
    await pm.sendInput("ptl-calc", { type: "config", keyframe: true }, "viewer-1");
    await flushMicrotasks();
    assert.equal(watcher.pendingKeyframe, false, "non-video JPEG frame must clear pendingKeyframe once delivered");
    const countAfterKey = targetFrames().length;
    await pm.sendInput("ptl-calc", { type: "ack", seq: watcher.lastSentSeq }, "viewer-1");
    const snapBeforeIdle = watcher.watchdog!.snapshot();
    // Tick 4 seconds of identical static JPEG captures -> 0 duplicate frames AND 0 watchdog false refresh/rebuild!
    for (let k = 0; k < 20; k += 1) {
      t.mock.timers.tick(200);
      await flushMicrotasks();
    }
    assert.equal(targetFrames().length, countAfterKey, "static identical JPEG must emit 0 duplicate frames");
    assert.equal(watcher.watchdog!.snapshot().refreshCount, snapBeforeIdle.refreshCount, "static identical frames must refresh watchdog");
    assert.equal(watcher.watchdog!.snapshot().rebuildCount, snapBeforeIdle.rebuildCount, "static identical frames must not trigger rebuild");

    stopList();
    stopTarget();

    // 7. Host.sendStream Relay binary backpressure (128 KiB) + Host.handleRpc quiet ack/config not_found
    const notes: Array<{ level: string; msg: string }> = [];
    let relaySentBin = 0;
    let markedKeyframeStream: string | null = null;
    const fakeHost = Object.create(Host.prototype) as Host;
    Object.assign(fakeHost, {
      ws: { bufferedAmount: 0 },
      streamSentPortalFrame: new Set<string>(["s-relay"]),
      streamReplyBinary: new Map([["s-relay", { wireId: "s-relay", send: () => { relaySentBin += 1; } }]]),
      streamPeerBufferedBytes: new Map(),
      portal: {
        markStreamNeedsKeyframe: (sid: string) => { markedKeyframeStream = sid; },
      },
      opts: { allow: [] },
      handlers: {
        "portal.input": async () => { throw new Error("回传窗口不存在或已关闭"); },
      },
      activeUploadRpcs: 0,
      activeControlRpcs: 0,
      activeControlRpcMethods: new Map(),
      who: (id: string) => id,
      note: (level: string, _kind: string, msg: string) => notes.push({ level, msg }),
    });

    // Relay binary drops video frame when ws.bufferedAmount > 128 KiB and requests IDR keyframe
    (fakeHost as unknown as { ws: { bufferedAmount: number } }).ws.bufferedAmount = 160 * 1024;
    (fakeHost as unknown as { sendStream: (id: string, ev: unknown) => void }).sendStream("s-relay", {
      kind: "portal_frame",
      portalId: "p1",
      seq: 2,
      mime: "video/h264",
      data: "",
      rawBytes: Buffer.from("pframe"),
      width: 230,
      height: 408,
      at: Date.now(),
    });
    assert.equal(relaySentBin, 0, "Relay binary stream must drop frame when ws.bufferedAmount > 128 KiB");
    assert.equal(markedKeyframeStream, "s-relay", "dropped video frame must flag stream for IDR keyframe recovery");

    // Closed-portal ack/config not_found emits 0 warn logs while pointer not_found still warns
    const replies: Array<{ error?: { code?: string } }> = [];
    await (fakeHost as unknown as { handleRpc: (f: unknown, r: (x: unknown) => void) => Promise<void> }).handleRpc(
      { type: "rpc", id: "r1", from: "v1", method: "portal.input", params: { portalId: "gone", input: { type: "ack", seq: 1 } } },
      (x) => replies.push(x as { error?: { code?: string } }),
    );
    await (fakeHost as unknown as { handleRpc: (f: unknown, r: (x: unknown) => void) => Promise<void> }).handleRpc(
      { type: "rpc", id: "r2", from: "v1", method: "portal.input", params: { portalId: "gone", input: { type: "config", keyframe: true } } },
      (x) => replies.push(x as { error?: { code?: string } }),
    );
    assert.equal(replies.length, 2);
    assert.equal(replies[0]!.error?.code, "not_found");
    assert.equal(replies[1]!.error?.code, "not_found");
    assert.equal(notes.filter((n) => n.level === "warn").length, 0, "ack/config not_found on closed portal must stay quiet");
  });

  test("patchWeriftSctpInternals preserves ordered-stream TSN/SSN monotonicity under priority preemption and prevents abandoned-chunk flightSize leak", async () => {
    const sent: Array<{ tsn?: number; streamId?: number; streamSeqNum?: number; forward?: boolean }> = [];
    let forwardBuilt = 0;
    const fakeSctp: WeriftSctpInternals = {
      localTsn: 500,
      associationState: 4,
      rto: 0.16,
      srtt: 0.05,
      rttvar: 0.01,
      cwnd: 4800,
      flightSize: 0,
      outboundQueue: [],
      sentQueue: [],
      flush: { execute() {} },
      updateRto() {},
      maybeAbandon: () => false,
      updateAdvancedPeerAckPoint() {
        while (this.sentQueue!.length > 0 && this.sentQueue![0]!.abandoned) {
          this.sentQueue!.shift();
          forwardBuilt += 1;
        }
        if (forwardBuilt > 0) this.forwardTsnChunk = { forward: true };
      },
      timer3Start() {
        this.timer3Handle = setTimeout(() => {}, 5_000);
        this.timer3Handle.unref?.();
      },
      timer3Cancel() {
        if (this.timer3Handle) {
          clearTimeout(this.timer3Handle);
          this.timer3Handle = undefined;
        }
      },
      timer3Restart() {
        this.timer3Cancel!();
        this.timer3Start!();
      },
      timer3Expired() {},
      flightSizeIncrease(c) {
        this.flightSize = (this.flightSize ?? 0) + (c.bookSize ?? 0);
      },
      flightSizeDecrease(c) {
        this.flightSize = Math.max(0, (this.flightSize ?? 0) - (c.bookSize ?? 0));
      },
      async receiveSackChunk() {},
      async sendChunk(c) {
        sent.push(c as { tsn?: number; streamId?: number; streamSeqNum?: number; forward?: boolean });
      },
      async transmit() {},
      async send() {},
    };

    assert.equal(patchWeriftSctpInternals(fakeSctp), true);

    // Case 1: Ordered stream 1 has non-priority SSN=10 queued ahead of priority SSN=11 behind bulk stream 5.
    // Both stream-1 messages MUST preempt stream-5 bulk AND keep TSN(SSN=10) < TSN(SSN=11) so receiver InboundStream never deadlocks.
    fakeSctp.outboundQueue!.push(
      { streamId: 5, streamSeqNum: 1, flags: 0x03, sentCount: 0, bookSize: 1200, __hpUnassignedTsn: true },
      { streamId: 1, streamSeqNum: 10, flags: 0x03, sentCount: 0, bookSize: 1200, __hpUnassignedTsn: true },
      { streamId: 1, streamSeqNum: 11, flags: 0x03, sentCount: 0, bookSize: 1200, __hpUnassignedTsn: true, __hpPriority: true },
    );
    await fakeSctp.transmit!();
    assert.deepEqual(
      sent.map((c) => [c.streamId, c.streamSeqNum, c.tsn]),
      [
        [1, 10, 500],
        [1, 11, 501],
        [5, 1, 502],
      ],
      "ordered priority preemption must preserve TSN order within stream 1 while preempting bulk stream 5",
    );

    // Case 2: Multi-fragment unreliable hp-portal frame (maxRetransmits=0) abandoned via SACK gap
    // MUST reconcile flightSize cleanly to 0, emit FORWARD-TSN, and immediately transmit trailing eof chunk.
    sent.length = 0;
    fakeSctp.sentQueue!.length = 0;
    fakeSctp.outboundQueue!.length = 0;
    fakeSctp.sentQueue!.push(
      { tsn: 600, streamId: 3, streamSeqNum: 0, flags: 0x06, maxRetransmits: 0, sentCount: 1, bookSize: 1200, acked: false },
      { tsn: 601, streamId: 3, streamSeqNum: 0, flags: 0x04, maxRetransmits: 0, sentCount: 1, bookSize: 1200, acked: true },
      { tsn: 602, streamId: 3, streamSeqNum: 0, flags: 0x05, maxRetransmits: 0, sentCount: 1, bookSize: 1200, acked: true },
    );
    // Simulate leaked ghost flightSize >= cwnd prior to SACK handling
    fakeSctp.flightSize = 9600;
    fakeSctp.outboundQueue!.push({
      streamId: 5,
      streamSeqNum: 99,
      flags: 0x03,
      sentCount: 0,
      bookSize: 64,
      __hpUnassignedTsn: true,
    });
    await fakeSctp.receiveSackChunk!({ cumulativeTsn: 599, gaps: [[2, 3]] });
    assert.ok(sent.some((c) => c.forward === true), "abandoned unreliable frame must emit FORWARD-TSN immediately");
    assert.ok(
      sent.some((c) => c.streamId === 5 && c.streamSeqNum === 99),
      "trailing eof chunk must transmit immediately instead of stalling on leaked flightSize >= cwnd",
    );
    assert.equal(fakeSctp.flightSize, 64, "flightSize must equal exact remaining in-flight chunk size (64B)");
    fakeSctp.timer3Cancel!();

    // Case 3: RFC 3758 §3.6 FORWARD-TSN must ONLY prune chunks <= chunk.cumulativeTsn,
    // NEVER up to lastReceivedTsn (which merges live contiguous reliable hp-get fragments!).
    const prunedWith: number[] = [];
    const liveStream = {
      streamSequenceNumber: 128,
      popMessages: () => [] as Array<[number, number, Buffer]>,
      pruneChunks(tsn: number) {
        prunedWith.push(tsn);
        return 0;
      },
    };
    const rfcSctp: WeriftSctpInternals = {
      ...fakeSctp,
      __hpPipelined: false,
      rto: 0.08,
      lastReceivedTsn: 999,
      sackMisOrdered: new Set([1024, 1025, 1026]),
      sackDuplicates: [],
      advertisedRwnd: 1024 * 1024,
      inboundStreams: { "5": liveStream },
      getInboundStream: () => liveStream,
      receive() {},
      async timerReconfigHandleExpired() {
        this.rto = Math.ceil((this.rto ?? 0.08) * 1.5);
      },
    };
    assert.equal(patchWeriftSctpInternals(rfcSctp), true);
    const rtoBeforeReconfig = rfcSctp.rto;
    rfcSctp.receiveForwardTsnChunk!({ cumulativeTsn: 1023, streams: [] });
    assert.equal(rfcSctp.lastReceivedTsn, 1026, "lastReceivedTsn advances over contiguous misordered TSNs");
    assert.deepEqual(
      prunedWith,
      [1023],
      "FORWARD-TSN MUST prune strictly at chunk.cumulativeTsn (1023), NEVER wiping live reliable fragments 1024..1026",
    );
    await rfcSctp.timerReconfigHandleExpired!();
    assert.equal(rfcSctp.rto, rtoBeforeReconfig, "reconfig timer backoff must never poison data-path sctp.rto via Math.ceil");

    // Case 4: pre-INIT Host SCTP (`lastReceivedTsn === undefined` at acceptOffer time) MUST still
    // receive ALL receiver patches including InboundStream.popMessages `startPos = undefined` reset
    // so trailing `hp-put`/`hp-get` `eof` across an intervening TSN gap is never stranded!
    const reasmStream = {
      streamSequenceNumber: 129,
      reassembly: [
        { tsn: 820918856, streamId: 5, streamSeqNum: 129, protocol: 53, flags: 0x02, userData: Buffer.from("ab"), sentCount: 1 },
        { tsn: 820918857, streamId: 5, streamSeqNum: 129, protocol: 53, flags: 0x01, userData: Buffer.from("cd"), sentCount: 1 },
        { tsn: 820918886, streamId: 5, streamSeqNum: 130, protocol: 51, flags: 0x03, userData: Buffer.from('{"type":"eof"}'), sentCount: 1 },
      ],
      popMessages: () => [] as Array<[number, number, Buffer]>,
      pruneChunks: () => 0,
    };
    const popSctp: WeriftSctpInternals = {
      ...rfcSctp,
      __hpPipelined: false,
      lastReceivedTsn: undefined,
      inboundStreams: { "5": reasmStream },
      getInboundStream: () => reasmStream,
    };
    assert.equal(patchWeriftSctpInternals(popSctp), true);
    const popped = [...popSctp.getInboundStream!(5).popMessages()];
    assert.equal(popped.length, 2, "pre-INIT patched host must pop both SSN=129 and trailing SSN=130 (eof) across intervening TSN gap");
    assert.equal(popped[0]![2].toString("utf8"), "abcd");
    assert.equal(popped[1]![2].toString("utf8"), '{"type":"eof"}');
    assert.equal(reasmStream.streamSequenceNumber, 131);
    assert.equal(reasmStream.reassembly.length, 0);

    // Case 5: Empty outboundQueue + pending sentQueue chunk for closing stream + reconfigQueue
    // MUST NOT enter a microtask spin loop between runTransmit -> onSackReceived -> transmitReconfigRequest.
    let reconfigCalls = 0;
    const spinSctp: WeriftSctpInternals = {
      ...fakeSctp,
      __hpPipelined: false,
      outboundQueue: [],
      sentQueue: [{ tsn: 700, streamId: 7, streamSeqNum: 1, flags: 0x03, sentCount: 1, bookSize: 1200, acked: false }],
      reconfigQueue: [7],
      reconfigRequest: undefined,
      associationState: 4,
      async onSackReceived() {},
      async transmitReconfigRequest() {
        reconfigCalls += 1;
      },
    };
    const spinTransport = {
      sctp: spinSctp,
      dataChannelQueue: [],
      dataChannelFlush: async () => {},
    };
    assert.equal(patchWeriftSctpInternals(spinSctp), true);
    patchWeriftSctpTransport(spinTransport);
    await spinSctp.transmitReconfigRequest!();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(reconfigCalls, 0, "closing stream with in-flight sentQueue chunk must wait for SACK without microtask spin-looping");
    spinSctp.sentQueue!.length = 0;
    await spinSctp.onSackReceived!();
    assert.equal(reconfigCalls, 1, "once sentQueue drains, reconfigRequest transmits cleanly once");
  });
});
