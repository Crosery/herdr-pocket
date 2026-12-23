/**
 * Permanent Regression & Real-Browser Suite (`v0.3.46-beta.10` / `TICK-B10-SPEED` Desktop):
 *   1. Regression 1 [P0-3] (Real Vite + Headless Chrome CDP mounting real `FileViewer`):
 *      Opens a 5.2 MB HTML under pure Relay (`direct=undefined`), then dynamically toggles
 *      `liveStore.direct[hostId]` (`undefined -> "WebRTC P2P" -> undefined -> "WebRTC P2P"`) both
 *      after load and mid-download -> verifies 0 blank flashes, 0 `htmlResult` clears, 0 duplicate
 *      downloads, and 0 `portal.bundleHtml` calls.
 *   2. Regression 2 [P0-2]:
 *      Verifies `REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES = 512 KiB`: `5.2 MB` HTML uses WebRTC `hp-get`
 *      when healthy or independent Relay HTTP `/v1/portal-fs/stream` (with streaming gzip +
 *      `X-Pocket-Raw-Size` progress) when on pure Relay (`portal.bundleHtml` calls === 0), falls
 *      back to 4-lane `256 KiB` chunks on legacy Relays, keeps `<= 512 KiB` HTML on `portal.bundleHtml`,
 *      and routes `> 256 KiB` remote text/code over Relay HTTP stream.
 *   3. Regression 3 [P0-4 + `08:14:38` Live-Log Increment]:
 *      Verifies `WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS = 750`, `MAX = 1_200`, `DEFAULT = 900`,
 *      `INITIAL_LIVENESS_MIN_MS = 350`, 320ms/520ms cold-start jitter survival on `relayRtt = 13ms`,
 *      `isPageHidden()` background guard (before and mid-probe -> `transportFailed: false`), and
 *      `computeWebRtcStallEvictionBackoffMs` capping 0%-loss sampled burst-probe evictions at 300s
 *      (`DIRECT_STALL_BACKOFF_MAX_MS`), never 1800s.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createGzip } from "node:zlib";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  RELAY_PORTAL_STREAM_PREFIX,
  RELAY_PORTAL_STREAM_SESSION_PATH,
  type PortalFileTicket,
} from "@herdr-pocket/protocol";
import {
  DirectLink,
  WEBRTC_BURST_PROBE_INITIAL_LIVENESS_MIN_MS,
  WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS,
  WEBRTC_BURST_PROBE_TIMEOUT_MAX_MS,
  WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS,
  WEBRTC_FAST_CHANNEL,
} from "../src/lib/direct.ts";
import {
  DIRECT_STALL_BACKOFF_MAX_MS,
  WEBRTC_STALL_BACKOFF_STEPS_MS,
  computeWebRtcStallEvictionBackoffMs,
} from "../src/lib/relay.ts";
import {
  RELAY_SAFE_CHUNK_BYTES,
  REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES,
  WEBRTC_LARGE_TEXT_P2P_MIN_BYTES,
  fetchRelayHttpStreamBytes,
  fetchRemoteHtmlBundleWithFallback,
  loadRemoteTextFileConcurrent,
  resolveActiveHtmlPreview,
  resolveLockedRemotePreviewState,
  resolveRemoteP2pFilePreview,
} from "../src/lib/remoteFileFetch.ts";
import { hasLocalRelativeHtmlAssets } from "../src/lib/htmlPreview.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const REPORT_HTML_BYTES = 5_452_595; // Exact 5.2 MB production report size
const RELATIVE_ASSET_LARGE_HTML_BYTES = 640 * 1024; // >512 KiB streamed HTML referencing local relative assets
const SMALL_HTML_BYTES = 128 * 1024;
const LARGE_TEXT_BYTES = 768 * 1024;
const EXPECTED_INLINE_BUNDLE_MAX_BYTES = 512 * 1024;
const EXPECTED_RELAY_SAFE_CHUNK_BYTES = 256 * 1024;
const EXPECTED_PROBE_INITIAL_MIN_MS = 350;
const EXPECTED_PROBE_MIN_MS = 750;
const EXPECTED_PROBE_MAX_MS = 1_200;
const EXPECTED_PROBE_DEFAULT_MS = 900;
const COLD_START_FIRST_PING_JITTER_MS = 310;
const COLD_START_SECOND_PING_JITTER_MS = 520;
const FAST_LAN_RELAY_RTT_MS = 13;

function buildHtmlOfExactBytes(targetBytes: number, marker: string): string {
  const head = `<!doctype html><html><head><meta charset="utf-8"><title>${marker}</title></head><body><h1 data-marker="${marker}">${marker}</h1>`;
  const tail = "</body></html>";
  const bodyBudget = targetBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
  assert.ok(bodyBudget > 0);
  const chunk = `<p>HerdrPocket-B10-Stream-Verify-0123456789abcdef</p>`;
  const body = chunk.repeat(Math.ceil(bodyBudget / chunk.length)).slice(0, bodyBudget);
  const html = `${head}${body}${tail}`;
  assert.equal(Buffer.byteLength(html, "utf8"), targetBytes);
  return html;
}

async function startGzipHtmlHttpServer(
  htmlContent: string,
  opts?: { chunkDelayMs?: number; streamToken?: string; extraFiles?: Record<string, string> },
): Promise<{
  baseUrl: string;
  sessionCalls: () => number;
  streamGetCalls: () => number;
  close: () => Promise<void>;
}> {
  const defaultBuf = Buffer.from(htmlContent, "utf8");
  const token = opts?.streamToken ?? "opaque_b10_stream_token_0123456789abcdef01234";
  const streamPath = `${RELAY_PORTAL_STREAM_PREFIX}/${token}/report.html`;
  const extraByToken = new Map<string, { buf: Buffer; name: string; streamPath: string }>();
  if (opts?.extraFiles) {
    let idx = 0;
    for (const [keyPath, content] of Object.entries(opts.extraFiles)) {
      const fileName = keyPath.split("/").pop() || `extra-${idx}.html`;
      const extraTok = `opaque_b10_extra_token_${String(++idx).padStart(2, "0")}_0123456789abcdef`;
      extraByToken.set(keyPath, {
        buf: Buffer.from(content, "utf8"),
        name: fileName,
        streamPath: `${RELAY_PORTAL_STREAM_PREFIX}/${extraTok}/${fileName}`,
      });
    }
  }
  let sessionCalls = 0;
  let streamGetCalls = 0;

  const srv = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Range");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, Content-Encoding, X-Pocket-Raw-Size",
    );
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === RELAY_PORTAL_STREAM_SESSION_PATH) {
      sessionCalls += 1;
      const bodyChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => bodyChunks.push(c));
      req.on("end", () => {
        let reqPath = "";
        try {
          const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as { path?: string };
          reqPath = parsed.path ?? "";
        } catch {
          // empty body uses default file
        }
        let targetBuf = defaultBuf;
        let targetStreamPath = streamPath;
        let targetName = "report.html";
        for (const [k, entry] of extraByToken.entries()) {
          if (reqPath.endsWith(k)) {
            targetBuf = entry.buf;
            targetStreamPath = entry.streamPath;
            targetName = entry.name;
            break;
          }
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            streamUrl: targetStreamPath,
            size: targetBuf.byteLength,
            mime: "text/html; charset=utf-8",
            name: targetName,
            expiresAt: Date.now() + 600_000,
          }),
        );
      });
      return;
    }
    if (req.method === "GET") {
      let rawBuf: Buffer | null = url.pathname === streamPath ? defaultBuf : null;
      let fileName = "report.html";
      if (!rawBuf) {
        for (const entry of extraByToken.values()) {
          if (url.pathname === entry.streamPath) {
            rawBuf = entry.buf;
            fileName = entry.name;
            break;
          }
        }
      }
      if (rawBuf) {
        streamGetCalls += 1;
        const wantsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
        const headers: Record<string, string> = {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${fileName}"`,
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "X-Pocket-Raw-Size": String(rawBuf.byteLength),
          "Cache-Control": "no-store",
          ...(wantsGzip
            ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" }
            : { "Content-Length": String(rawBuf.byteLength) }),
        };
        res.writeHead(200, headers);
        const sliceBytes = 256 * 1024;
        const delayMs = opts?.chunkDelayMs ?? 0;
        const sink = wantsGzip ? createGzip({ level: 1 }) : null;
        if (sink) sink.pipe(res);
        const bufToSend = rawBuf;
        void (async () => {
          try {
            for (let off = 0; off < bufToSend.byteLength; off += sliceBytes) {
              if (res.destroyed) break;
              const part = bufToSend.subarray(off, Math.min(bufToSend.byteLength, off + sliceBytes));
              if (sink) sink.write(part);
              else res.write(part);
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            }
            if (sink) sink.end();
            else if (!res.writableEnded) res.end();
          } catch {
            if (sink && !sink.destroyed) sink.destroy();
          }
        })();
        return;
      }
    }
    res.writeHead(404).end("not found");
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    sessionCalls: () => sessionCalls,
    streamGetCalls: () => streamGetCalls,
    close: async () => {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

class MockRTCDataChannel {
  label: string;
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  binaryType: BinaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  onSend?: (payload: string | ArrayBuffer) => void;

  constructor(label: string) {
    this.label = label;
  }

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== "open") throw new Error("channel not open");
    this.sent.push(data);
    this.onSend?.(data);
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
}

class MockRTCPeerConnection {
  static onCreated?: (pc: MockRTCPeerConnection) => void;
  static statsMap?: () => Map<string, Record<string, unknown>>;

  connectionState: RTCPeerConnectionState = "connected";
  iceConnectionState: RTCIceConnectionState = "connected";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: RTCSessionDescriptionInit | null = {
    type: "offer",
    sdp: "v=0\r\na=candidate:1 1 udp 1 198.51.100.1 5000 typ srflx\r\n",
  };
  onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  channels = new Map<string, MockRTCDataChannel>();

  constructor() {
    MockRTCPeerConnection.onCreated?.(this);
  }

  createDataChannel(label: string): MockRTCDataChannel {
    const ch = new MockRTCDataChannel(label);
    this.channels.set(label, ch);
    return ch;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return this.localDescription!;
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
    queueMicrotask(() => this.onicecandidate?.({ candidate: null }));
  }

  async setRemoteDescription(_desc: RTCSessionDescriptionInit): Promise<void> {
    queueMicrotask(() => {
      for (const ch of this.channels.values()) {
        ch.readyState = "open";
        ch.onopen?.();
      }
      const rpc = this.channels.get("hp-rpc");
      rpc?.onmessage?.({
        data: JSON.stringify({
          type: "welcome",
          device: "host-probe-b10",
          channels: ["hp-rpc", WEBRTC_FAST_CHANNEL, "hp-bulk"],
        }),
      });
    });
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return MockRTCPeerConnection.statsMap ? MockRTCPeerConnection.statsMap() : new Map();
  }

  close(): void {
    this.connectionState = "closed";
    this.iceConnectionState = "closed";
    for (const ch of this.channels.values()) ch.readyState = "closed";
  }
}

describe("TICK-B10-SPEED Desktop: Zero Re-Download on P2P Toggle, HTTP Gzip HTML Stream & Burst-Probe Resilience", () => {
  test("Regression 2 [P0-2]: 5.2 MB HTML bypasses portal.bundleHtml via WebRTC hp-get or Relay HTTP gzip stream with X-Pocket-Raw-Size progress, small <=512 KiB stays on bundleHtml, and >256 KiB text uses Relay HTTP stream", async (t) => {
    assert.equal(REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES, EXPECTED_INLINE_BUNDLE_MAX_BYTES);
    assert.equal(RELAY_SAFE_CHUNK_BYTES, EXPECTED_RELAY_SAFE_CHUNK_BYTES);
    assert.equal(WEBRTC_LARGE_TEXT_P2P_MIN_BYTES, 256 * 1024);

    const html52Mb = buildHtmlOfExactBytes(REPORT_HTML_BYTES, "B10-5.2MB-Report");
    const html52MbBuf = Buffer.from(html52Mb, "utf8");
    const html52MbSha = createHash("sha256").update(html52MbBuf).digest("hex");

    const httpSrv = await startGzipHtmlHttpServer(html52Mb);
    t.after(() => httpSrv.close());

    const ticket52Mb: PortalFileTicket = {
      token: "tkt-52mb-html",
      entryPath: "docs/reports/v0.3.46-delivery-report.html",
      port: null,
      addrs: [],
      expiresAt: Date.now() + 600_000,
      mime: "text/html; charset=utf-8",
      size: REPORT_HTML_BYTES,
      isDir: false,
    };

    // (a) With healthy WebRTC P2P open: 5.2 MB HTML (> 512 KiB!) goes directly via WebRTC hp-get, 0 bundleHtml calls!
    let hpGetCalls = 0;
    const webrtcPreview = await resolveRemoteP2pFilePreview({
      ticket: ticket52Mb,
      fallbackTitle: "report.html",
      isDirectStreamMedia: false,
      isDirectFetchBinary: false,
      isHtml: true,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: async () => {
        hpGetCalls += 1;
        return {
          blob: new Blob([html52MbBuf], { type: "text/html" }),
          mime: "text/html",
          size: REPORT_HTML_BYTES,
        };
      },
      requestRelayStreamUrl: async () => {
        throw new Error("should not call relay stream when WebRTC hp-get succeeds");
      },
    });
    assert.equal(webrtcPreview.kind, "p2p-html");
    assert.equal(hpGetCalls, 1);
    assert.equal(webrtcPreview.size, REPORT_HTML_BYTES);

    // (b) Pure Relay (no P2P): 5.2 MB HTML probes lightweight fileTicket -> skips portal.bundleHtml (0 calls!)
    //     -> mints Relay HTTP stream URL -> downloads gzipped stream -> reports X-Pocket-Raw-Size progress!
    let bundleCalls52Mb = 0;
    let ticketCalls52Mb = 0;
    const progressLog: Array<[number, number]> = [];
    const relayStreamHtml = await fetchRemoteHtmlBundleWithFallback({
      fallbackTitle: "report.html",
      probeSizeFirst: true,
      hasHealthyWebRtc: false,
      onProgress: (loaded, total) => progressLog.push([loaded, total]),
      callBundleHtml: async () => {
        bundleCalls52Mb += 1;
        throw new Error("portal.bundleHtml MUST NEVER be called for 5.2 MB (>512 KiB) HTML!");
      },
      callFileTicket: async () => {
        ticketCalls52Mb += 1;
        return ticket52Mb;
      },
      requestRelayStreamUrl: async () => {
        const resp = await fetch(`${httpSrv.baseUrl}${RELAY_PORTAL_STREAM_SESSION_PATH}`, { method: "POST" });
        const body = (await resp.json()) as { streamUrl: string };
        return `${httpSrv.baseUrl}${body.streamUrl}`;
      },
      readChunk: async () => {
        throw new Error("readChunk should not be needed when Relay HTTP stream succeeds");
      },
    });
    assert.equal(bundleCalls52Mb, 0, "portal.bundleHtml call count MUST be strictly 0 for 5.2 MB HTML");
    assert.equal(ticketCalls52Mb, 1);
    assert.equal(relayStreamHtml.via, "relay-stream");
    assert.equal(relayStreamHtml.size, REPORT_HTML_BYTES);
    assert.equal(createHash("sha256").update(relayStreamHtml.html, "utf8").digest("hex"), html52MbSha);
    assert.ok(progressLog.length >= 2, `expected live ReadableStream progress updates, got ${progressLog.length}`);
    assert.equal(
      progressLog.at(-1)?.[1],
      REPORT_HTML_BYTES,
      "progress total MUST match X-Pocket-Raw-Size (5,452,595)",
    );
    assert.equal(progressLog.at(-1)?.[0], REPORT_HTML_BYTES);
    assert.equal(httpSrv.sessionCalls(), 1);
    assert.equal(httpSrv.streamGetCalls(), 1);

    // (c) Small HTML (<= 512 KiB): STILL uses portal.bundleHtml in 1 RTT so relative assets inline!
    const smallHtml = buildHtmlOfExactBytes(SMALL_HTML_BYTES, "Small-Inline-HTML");
    let smallBundleCalls = 0;
    let smallRelayStreamCalls = 0;
    const smallRes = await fetchRemoteHtmlBundleWithFallback({
      fallbackTitle: "small.html",
      probeSizeFirst: true,
      hasHealthyWebRtc: false,
      callBundleHtml: async () => {
        smallBundleCalls += 1;
        return { html: smallHtml, title: "Small-Inline-HTML" };
      },
      callFileTicket: async () => ({
        ...ticket52Mb,
        entryPath: "small.html",
        size: SMALL_HTML_BYTES,
      }),
      requestRelayStreamUrl: async () => {
        smallRelayStreamCalls += 1;
        return null;
      },
      readChunk: async () => {
        throw new Error("not needed");
      },
    });
    assert.equal(smallBundleCalls, 1, "<=512 KiB HTML must still use portal.bundleHtml");
    assert.equal(smallRelayStreamCalls, 0);
    assert.equal(smallRes.via, "bundle");
    assert.equal(smallRes.html.length, smallHtml.length);

    // (d) Legacy Relay fallback (stream-session returns null / 404): uses 4-concurrent 256 KiB readChunk!
    const mediumHtml = buildHtmlOfExactBytes(1024 * 1024, "Legacy-Relay-1MiB");
    const mediumBuf = Buffer.from(mediumHtml, "utf8");
    let maxRequestedChunkLen = 0;
    let legacyBundleCalls = 0;
    const legacyRes = await fetchRemoteHtmlBundleWithFallback({
      fallbackTitle: "legacy.html",
      probeSizeFirst: true,
      hasHealthyWebRtc: false,
      callBundleHtml: async () => {
        legacyBundleCalls += 1;
        throw new Error("must not call bundleHtml for 1 MiB HTML");
      },
      callFileTicket: async () => ({ ...ticket52Mb, entryPath: "legacy.html", size: mediumBuf.byteLength }),
      requestRelayStreamUrl: async () => null,
      readChunk: async (offset, length) => {
        if (length > maxRequestedChunkLen) maxRequestedChunkLen = length;
        const slice = mediumBuf.subarray(offset, Math.min(mediumBuf.byteLength, offset + length));
        return {
          offset,
          bytes: slice.byteLength,
          size: mediumBuf.byteLength,
          mtime: 1_750_000_000_000,
          mime: "text/html",
          base64: slice.toString("base64"),
          eof: offset + slice.byteLength >= mediumBuf.byteLength,
        };
      },
    });
    assert.equal(legacyBundleCalls, 0);
    assert.equal(legacyRes.via, "relay-chunks");
    assert.ok(
      maxRequestedChunkLen <= RELAY_SAFE_CHUNK_BYTES,
      `legacy Relay HTML chunk fallback must stay <= 256 KiB, observed ${maxRequestedChunkLen}`,
    );
    assert.equal(legacyRes.html, mediumHtml);

    // (e) >256 KiB remote large text/code under pure Relay uses independent Relay HTTP stream (0 WS readChunk calls!)
    const largeCode = `// B10 large TS file\n${"export const line = '0123456789abcdef';\n".repeat(19_000)}`.slice(
      0,
      LARGE_TEXT_BYTES,
    );
    const codeSrv = await startGzipHtmlHttpServer(largeCode, {
      streamToken: "opaque_b10_code_token_0123456789abcdef012345",
    });
    t.after(() => codeSrv.close());

    let codeReadChunkCalls = 0;
    const codeProgress: Array<[number, number]> = [];
    const loadedCode = await loadRemoteTextFileConcurrent({
      totalSize: Buffer.byteLength(largeCode, "utf8"),
      encoding: "utf-8",
      hasDirectLink: false,
      onProgress: (loaded, total) => codeProgress.push([loaded, total]),
      requestRelayStreamUrl: async () => {
        const resp = await fetch(`${codeSrv.baseUrl}${RELAY_PORTAL_STREAM_SESSION_PATH}`, { method: "POST" });
        const body = (await resp.json()) as { streamUrl: string };
        return `${codeSrv.baseUrl}${body.streamUrl}`;
      },
      readChunk: async () => {
        codeReadChunkCalls += 1;
        throw new Error("should stream over independent HTTP instead of WS readChunk");
      },
    });
    assert.equal(loadedCode.via, "relay-stream");
    assert.equal(loadedCode.complete, true);
    assert.equal(loadedCode.text, largeCode);
    assert.equal(codeReadChunkCalls, 0);
    assert.ok(codeProgress.length >= 1);

    // (f) [QA P1-1] Truncated HTTP stream (body shorter than declared `X-Pocket-Raw-Size`) MUST return null
    //     from `fetchRelayHttpStreamBytes` (both ReadableStream reader & arrayBuffer branches) and trigger
    //     automatic 4-lane `files.readChunk` fallback returning the exact complete HTML!
    const fullTruncTestHtml = buildHtmlOfExactBytes(700 * 1024, "Truncated-Stream-Fallback");
    const fullTruncTestBuf = Buffer.from(fullTruncTestHtml, "utf8");
    const truncatedHalfBuf = fullTruncTestBuf.subarray(0, 320 * 1024);

    // Reader branch mismatch -> null
    const readerTruncated = await fetchRelayHttpStreamBytes({
      url: "https://pocket.example.com/v1/portal-fs/stream/tok/trunc.html",
      expectedSize: fullTruncTestBuf.byteLength,
      maxBytes: 32 * 1024 * 1024,
      fetchFn: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(truncatedHalfBuf));
              controller.close();
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "X-Pocket-Raw-Size": String(fullTruncTestBuf.byteLength),
            },
          },
        )) as typeof fetch,
    });
    assert.equal(readerTruncated, null, "truncated ReadableStream with mismatched X-Pocket-Raw-Size MUST return null");

    // arrayBuffer() fallback branch mismatch -> null
    const arrayBufTruncated = await fetchRelayHttpStreamBytes({
      url: "https://pocket.example.com/v1/portal-fs/stream/tok/trunc-ab.html",
      expectedSize: fullTruncTestBuf.byteLength,
      maxBytes: 32 * 1024 * 1024,
      fetchFn: (async () =>
        ({
          ok: true,
          headers: new Headers({
            "Content-Type": "application/octet-stream",
            "X-Pocket-Raw-Size": String(fullTruncTestBuf.byteLength),
          }),
          body: null,
          arrayBuffer: async () =>
            truncatedHalfBuf.buffer.slice(
              truncatedHalfBuf.byteOffset,
              truncatedHalfBuf.byteOffset + truncatedHalfBuf.byteLength,
            ),
        }) as unknown as Response) as typeof fetch,
    });
    assert.equal(arrayBufTruncated, null, "truncated arrayBuffer() response with mismatched X-Pocket-Raw-Size MUST return null");

    // End-to-end outer loader fallback on truncated HTTP stream -> recovers full 700 KiB HTML via 4-lane readChunk!
    let fallbackChunkCalls = 0;
    const recoveredFromTruncated = await fetchRemoteHtmlBundleWithFallback({
      fallbackTitle: "trunc.html",
      probeSizeFirst: true,
      hasHealthyWebRtc: false,
      callBundleHtml: async () => {
        throw new Error("must not call bundleHtml for 700 KiB HTML");
      },
      callFileTicket: async () => ({
        ...ticket52Mb,
        entryPath: "trunc.html",
        size: fullTruncTestBuf.byteLength,
      }),
      requestRelayStreamUrl: async () => "https://pocket.example.com/v1/portal-fs/stream/tok/trunc.html",
      fetchFn: (async () =>
        new Response(truncatedHalfBuf, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Pocket-Raw-Size": String(fullTruncTestBuf.byteLength),
          },
        })) as typeof fetch,
      readChunk: async (offset, length) => {
        fallbackChunkCalls += 1;
        const slice = fullTruncTestBuf.subarray(offset, Math.min(fullTruncTestBuf.byteLength, offset + length));
        return {
          offset,
          bytes: slice.byteLength,
          size: fullTruncTestBuf.byteLength,
          mtime: 1_750_000_000_000,
          mime: "text/html",
          base64: slice.toString("base64"),
          eof: offset + slice.byteLength >= fullTruncTestBuf.byteLength,
        };
      },
    });
    assert.equal(recoveredFromTruncated.via, "relay-chunks");
    assert.ok(fallbackChunkCalls >= 3, "must recover full payload via concurrent files.readChunk");
    assert.equal(recoveredFromTruncated.html, fullTruncTestHtml);
  });

  test("Regression 2b [QA P1-3 & Product P1-4]: activeHtml/cold-start resolver guards and O(N) hasLocalRelativeHtmlAssets detection", () => {
    // (a) [QA P1-3] resolveActiveHtmlPreview: streamError or non-null htmlKey mismatch NEVER returns stale htmlResult!
    const sampleHtmlRes = {
      url: "blob:http://127.0.0.1/abc",
      size: REPORT_HTML_BYTES,
      capHtmlResolvedFor: "key-cwd-a",
      scopeKey: "scope-1",
    };
    assert.equal(
      resolveActiveHtmlPreview({
        htmlResult: sampleHtmlRes,
        htmlKey: "key-cwd-a",
        streamError: false,
        fileIdentityScopeKey: "scope-1",
        loadedHtmlScopeKey: "scope-1",
      }),
      sampleHtmlRes,
    );
    assert.equal(
      resolveActiveHtmlPreview({
        htmlResult: sampleHtmlRes,
        htmlKey: null,
        streamError: false,
        fileIdentityScopeKey: "scope-1",
        loadedHtmlScopeKey: "scope-1",
      }),
      sampleHtmlRes,
      "temporary htmlKey=null while healthy & same loaded scope preserves activeHtml",
    );
    assert.equal(
      resolveActiveHtmlPreview({
        htmlResult: sampleHtmlRes,
        htmlKey: null,
        streamError: true,
        fileIdentityScopeKey: "scope-1",
        loadedHtmlScopeKey: "scope-1",
      }),
      null,
      "streamError=true MUST immediately clear activeHtml so broken LAN/revoked blob URL never renders",
    );
    assert.equal(
      resolveActiveHtmlPreview({
        htmlResult: sampleHtmlRes,
        htmlKey: "key-cwd-b",
        streamError: false,
        fileIdentityScopeKey: "scope-1",
        loadedHtmlScopeKey: "scope-1",
      }),
      null,
      "agentCwd/directHtmlUrl change producing a different non-null htmlKey MUST NOT reuse stale htmlResult",
    );

    // (b) [QA P1-3] resolveLockedRemotePreviewState: frame-1 cold start before relay auth hydrates upgrades
    //     pure-Relay media one-way (false -> true), while staying 100% immune to any hasDirectRoute toggle!
    const frame1Media = resolveLockedRemotePreviewState({
      prev: null,
      scopeKey: "media-scope",
      checkingOwner: false,
      isLocalOwner: false,
      streamError: false,
      hasDirectRoute: false,
      hasRelayStreamAuth: false,
      isDirectStreamMedia: true,
      wantsResolverNow: false,
    });
    assert.equal(frame1Media.active, false);
    const frame2MediaAuthReady = resolveLockedRemotePreviewState({
      prev: frame1Media.next,
      scopeKey: "media-scope",
      checkingOwner: false,
      isLocalOwner: false,
      streamError: false,
      hasDirectRoute: false,
      hasRelayStreamAuth: true,
      isDirectStreamMedia: true,
      wantsResolverNow: true,
    });
    assert.equal(frame2MediaAuthReady.active, true, "cold-start auth hydration must enable pure-Relay media streaming");
    // Subsequent background P2P toggle must keep active=true (0 re-download)
    const frame3MediaP2pUp = resolveLockedRemotePreviewState({
      prev: frame2MediaAuthReady.next,
      scopeKey: "media-scope",
      checkingOwner: false,
      isLocalOwner: false,
      streamError: false,
      hasDirectRoute: true,
      hasRelayStreamAuth: true,
      isDirectStreamMedia: true,
      wantsResolverNow: true,
    });
    assert.equal(frame3MediaP2pUp.active, true);

    // Pure-Relay HTML stays strictly immune to hasDirectRoute false -> true even if frame-1 had no auth yet!
    const frame1Html = resolveLockedRemotePreviewState({
      prev: null,
      scopeKey: "html-scope",
      checkingOwner: false,
      isLocalOwner: false,
      streamError: false,
      hasDirectRoute: false,
      hasRelayStreamAuth: false,
      isDirectStreamMedia: false,
      wantsResolverNow: false,
    });
    const frame2HtmlP2pUp = resolveLockedRemotePreviewState({
      prev: frame1Html.next,
      scopeKey: "html-scope",
      checkingOwner: false,
      isLocalOwner: false,
      streamError: false,
      hasDirectRoute: true,
      hasRelayStreamAuth: true,
      isDirectStreamMedia: false,
      wantsResolverNow: true,
    });
    assert.equal(frame2HtmlP2pUp.active, false, "HTML must stay 100% immune to background hasDirectRoute connect");

    // (c) [Product P1-4] hasLocalRelativeHtmlAssets: self-contained -> false, relative assets -> true, O(N) linear!
    const selfContainedDoc = [
      "<!doctype html><html><head>",
      '<link rel="icon" href="./favicon.ico">',
      '<link rel="stylesheet" href="https://cdn.example.com/app.css">',
      '<link rel="stylesheet" href="http://cdn.example.com/a.css">',
      '<link rel="stylesheet" href="//cdn.example.com/b.css">',
      '<link rel="stylesheet" href="data:text/css,body{}">',
      "<style>body { background: url(./bg.png); }</style>",
      "<script>const tpl = '<img src=\"relative-inside-script.png\"><link rel=\"stylesheet\" href=\"./x.css\">';</script>",
      "</head><body>",
      '<!-- <img src="commented-out.png"> -->',
      '<img src="data:image/png;base64,iVBORw0KGgo=">',
      '<img src="https://example.com/hero.png">',
      '<img src="blob:https://example.com/123">',
      '<img src="about:blank">',
      '<a href="./other.html">link</a>',
      "</body></html>",
    ].join("\n");
    assert.equal(hasLocalRelativeHtmlAssets(selfContainedDoc), false, "self-contained HTML must return false");

    assert.equal(hasLocalRelativeHtmlAssets('<link rel="stylesheet" href="./app.css">'), true);
    assert.equal(hasLocalRelativeHtmlAssets('<link rel="preload stylesheet" href="styles/theme.css">'), true);
    assert.equal(hasLocalRelativeHtmlAssets('<img alt="logo" src="assets/logo.png">'), true);
    assert.equal(hasLocalRelativeHtmlAssets('<script defer src="/static/main.js"></script>'), true);
    assert.equal(hasLocalRelativeHtmlAssets("<script src='../lib.js'></script>"), true);
    assert.equal(hasLocalRelativeHtmlAssets("<img src=images/pic.webp>"), true);
    assert.equal(hasLocalRelativeHtmlAssets('<script src="javascript:void(0)"></script>'), false);
    assert.equal(hasLocalRelativeHtmlAssets('<link rel="stylesheet" href="#hash">'), false);
    assert.equal(hasLocalRelativeHtmlAssets('<link rel="stylesheet" href="mailto:test@example.com">'), false);

    // Adversarial ReDoS / unclosed-tag O(N) check (2 MiB malformed tags must finish well under 100ms).
    const hostileInput = '<img alt="x" src="data:image/png;base64,a" '.repeat(50_000) + '<img src="unclosed';
    const tScan0 = performance.now();
    const hostileResult = hasLocalRelativeHtmlAssets(hostileInput);
    const scanMs = performance.now() - tScan0;
    assert.equal(hostileResult, false);
    assert.ok(scanMs < 150, `hasLocalRelativeHtmlAssets must remain strictly O(N) linear; took ${scanMs.toFixed(1)}ms`);
  });

  test("Regression 1 [P0-3] (Real Vite + Headless Chrome CDP): FileViewer renders 5.2 MB HTML over Relay HTTP stream with 0 bundleHtml calls and 0 blank/redownload when liveStore.direct toggles post-load AND mid-flight", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const html52Mb = buildHtmlOfExactBytes(REPORT_HTML_BYTES, "B10-CDP-5.2MB");
    const relHead =
      '<!doctype html><html><head><meta charset="utf-8"><title>Relative Assets Doc</title><link rel="stylesheet" href="./app.css"></head><body><img src="assets/logo.png">';
    const relTail = "</body></html>";
    const relPadLen = RELATIVE_ASSET_LARGE_HTML_BYTES - Buffer.byteLength(relHead + relTail, "utf8");
    const relChunk = "<p>Relative-Asset-HTML-Line-0123456789</p>";
    const htmlRelativeLarge = `${relHead}${relChunk.repeat(Math.ceil(relPadLen / relChunk.length)).slice(0, relPadLen)}${relTail}`;
    assert.equal(Buffer.byteLength(htmlRelativeLarge, "utf8"), RELATIVE_ASSET_LARGE_HTML_BYTES);

    const httpSrv = await startGzipHtmlHttpServer(html52Mb, {
      chunkDelayMs: 6,
      extraFiles: {
        "docs/reports/relative-assets-page.html": htmlRelativeLarge,
      },
    });
    const vitePort = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-b10-noredownload-"));

    let vite: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    t.after(async () => {
      if (cdp) {
        cdp.proc?.stdout?.removeAllListeners();
        cdp.proc?.stdout?.destroy();
        cdp.proc?.stderr?.removeAllListeners();
        cdp.proc?.stderr?.destroy();
        await cdp.close();
        cdp.proc?.unref?.();
        cdp = null;
      }
      if (vite) {
        await vite.close();
        vite = null;
      }
      await httpSrv.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    });

    const harnessEntry = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/file-editor.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { FileViewer } from "./src/views/WorkbenchView";
      import { liveStore, settingsStore } from "./src/lib/store";
      import { startRelayLink, stopRelayLink } from "./src/lib/relay";

      const HOST_ID = "host-macbook-b10";
      const AGENT_KEY = HOST_ID + "/hc:1";
      const RELAY_SERVER = ${JSON.stringify(httpSrv.baseUrl)};
      const REPORT_SIZE = ${REPORT_HTML_BYTES};
      const w = window as unknown as Record<string, unknown>;

      const rpcCounts: Record<string, number> = {};
      const blobUrlsCreated: string[] = [];
      let midFlightToggled = false;
      w.__RPC_COUNTS__ = rpcCounts;
      w.__BLOB_URLS__ = blobUrlsCreated;
      w.__LIVE_STORE__ = liveStore;

      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        const u = origCreateObjectURL(obj);
        blobUrlsCreated.push(u);
        return u;
      };

      // Fake Relay WS inside browser page so FileViewer's real rpcCall/getActiveToken/liveStore run end-to-end.
      class HarnessRelayWs {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = HarnessRelayWs.OPEN;
        binaryType = "arraybuffer";
        onopen: (() => void) | null = null;
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        onclose: ((ev: { code: number }) => void) | null = null;
        onerror: (() => void) | null = null;

        constructor(_url: string) {
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({
              data: JSON.stringify({
                type: "welcome",
                serverVersion: "0.3.46-beta.10",
                device: { id: "viewer-mac2", name: "Mac 2", kind: "viewer", platform: "darwin", online: true },
              }),
            });
            this.onmessage?.({
              data: JSON.stringify({
                type: "snapshot",
                devices: [
                  { id: HOST_ID, name: "Remote MacBook", kind: "host", platform: "darwin", online: true },
                ],
                agents: [
                  {
                    key: AGENT_KEY,
                    deviceId: HOST_ID,
                    localId: "1",
                    source: "hc",
                    name: "agent-1",
                    cwd: "/workspace/demo",
                    status: "idle",
                  },
                ],
              }),
            });
          });
        }

        send(raw: string) {
          const f = JSON.parse(raw) as { type?: string; id?: string; method?: string; t?: number };
          if (f.type === "ping") {
            queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) }));
            return;
          }
          if (f.type === "rpc" && f.id && f.method) {
            rpcCounts[f.method] = (rpcCounts[f.method] ?? 0) + 1;
            if (f.method === "direct.offer") {
              queueMicrotask(() =>
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    error: { code: "offline", message: "no direct offer in pure-relay test" },
                  }),
                }),
              );
              return;
            }
            if (f.method === "portal.fileTicket") {
              const params = (f as { params?: { path?: string } }).params;
              const isRelPage = Boolean(params?.path?.includes("relative-assets-page.html"));
              queueMicrotask(() => {
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    result: {
                      token: isRelPage ? "tkt-cdp-rel-640k" : "tkt-cdp-52mb",
                      entryPath: isRelPage
                        ? "docs/reports/relative-assets-page.html"
                        : "docs/reports/v0.3.46-delivery-report.html",
                      port: null,
                      addrs: [],
                      expiresAt: Date.now() + 600_000,
                      mime: "text/html; charset=utf-8",
                      size: isRelPage ? ${RELATIVE_ASSET_LARGE_HTML_BYTES} : REPORT_SIZE,
                      isDir: false,
                    },
                  }),
                });
              });
              return;
            }
            if (f.method === "portal.bundleHtml") {
              queueMicrotask(() =>
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    error: { code: "internal", message: "portal.bundleHtml MUST NOT be called for 5.2 MB HTML" },
                  }),
                }),
              );
              return;
            }
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({ type: "rpc_result", id: f.id, result: { spaces: [] } }),
              }),
            );
          }
        }

        close() {
          this.readyState = HarnessRelayWs.CLOSED;
        }
      }

      // Intercept fetch once during the 2nd test tab to trigger mid-flight P2P connect while streaming!
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await origFetch(input, init);
        const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (w.__TOGGLE_DIRECT_MIDFLIGHT__ && !midFlightToggled && urlStr.includes("/v1/portal-fs/stream/")) {
          midFlightToggled = true;
          setTimeout(() => {
            liveStore.set((prev) => ({
              ...prev,
              direct: { ...prev.direct, [HOST_ID]: "WebRTC P2P" },
            }));
          }, 25);
        }
        return res;
      };

      (window as unknown as { WebSocket: typeof HarnessRelayWs }).WebSocket = HarnessRelayWs;
      settingsStore.set({ server: RELAY_SERVER });
      startRelayLink(RELAY_SERVER, "tok-cdp-b10-secret");

      function Harness() {
        const [tabPath, setTabPath] = useState("docs/reports/v0.3.46-delivery-report.html");
        const [blankDrops, setBlankDrops] = useState(0);
        const [sawRenderedState, setSawRenderedState] = useState(false);
        w.__SET_TAB_PATH__ = setTabPath;
        w.__BLANK_DROPS__ = blankDrops;
        w.__SAW_RENDERED__ = sawRenderedState;
        w.__STOP_RELAY__ = stopRelayLink;

        useEffect(() => {
          let sawRendered = false;
          setSawRenderedState(false);
          const checkDom = () => {
            const hasPreview = Boolean(
              document.querySelector(".viewer-html-safe-guard, [data-testid='html-heavy-safe-preview-card'], .viewer-html-frame") ||
                document.body.textContent?.includes("5.20 MB"),
            );
            const isLoading = Boolean(
              document.querySelector("[data-testid='file-loading-progress']") ||
                document.body.textContent?.includes("读取中…"),
            );
            if (hasPreview) {
              sawRendered = true;
              setSawRenderedState(true);
            } else if (sawRendered && isLoading) {
              setBlankDrops((n) => n + 1);
            }
          };
          checkDom();
          const observer = new MutationObserver(checkDom);
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
          return () => observer.disconnect();
        }, [tabPath]);

        const agent = liveStore.use((s) => s.agents[HOST_ID]?.[0]);

        return (
          <ToastProvider>
            <div style={{ width: 1180, height: 740, display: "flex", flexDirection: "column" }}>
              {agent ? (
                <FileViewer
                  tab={{
                    id: "tab-" + tabPath,
                    kind: "file",
                    agent: AGENT_KEY,
                    agentKey: AGENT_KEY,
                    deviceId: HOST_ID,
                    path: tabPath,
                    absPath: "/workspace/demo/" + tabPath,
                    title: tabPath.split("/").pop() || "report.html",
                  }}
                  agent={agent}
                  isTabActive={true}
                />
              ) : (
                <div>booting...</div>
              )}
            </div>
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<Harness />);
      w.__B10_HARNESS_READY__ = true;
    `;

    const virtualFile = path.join(DESKTOP_ROOT, "__p0_b10_no_redownload_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-b10-no-redownload-harness",
      resolveId(id) {
        if (id === "/__p0_b10_no_redownload_harness.tsx" || id === virtualFile) return virtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__p0_b10_no_redownload_harness.html") {
            const rawHtml =
              '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_b10_no_redownload_harness.tsx"></script></body></html>';
            void server
              .transformIndexHtml("/__p0_b10_no_redownload_harness.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
            return;
          }
          next();
        });
      },
    };

    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();

    cdp = await HeadlessCdpSession.launch(chromeBin);
    await cdp.setViewport(1280, 800);
    await cdp.goto(`http://127.0.0.1:${vitePort}/__p0_b10_no_redownload_harness.html`);
    await cdp.waitFor(
      "window.__B10_HARNESS_READY__ === true && window.__BLOB_URLS__.length >= 1 && window.__SAW_RENDERED__ === true && !document.querySelector('[data-testid=\"file-loading-progress\"]')",
    );

    const beforeToggle = await cdp.evalJson<{
      bundleCalls: number;
      ticketCalls: number;
      blobCount: number;
      blankDrops: number;
      sawRendered: boolean;
      hasRelativeHint: boolean;
    }>(`({
      bundleCalls: window.__RPC_COUNTS__['portal.bundleHtml'] || 0,
      ticketCalls: window.__RPC_COUNTS__['portal.fileTicket'] || 0,
      blobCount: window.__BLOB_URLS__.length,
      blankDrops: window.__BLANK_DROPS__ || 0,
      sawRendered: Boolean(window.__SAW_RENDERED__),
      hasRelativeHint: Boolean(document.querySelector('[data-testid="html-relative-assets-hint"]')),
    })`);
    assert.equal(beforeToggle.sawRendered, true, "MutationObserver must observe the actual rendered 5.20 MB preview DOM");
    assert.equal(beforeToggle.bundleCalls, 0, "5.2 MB HTML must NEVER call portal.bundleHtml");
    assert.equal(beforeToggle.ticketCalls, 1, "5.2 MB HTML must call portal.fileTicket exactly once");
    assert.equal(beforeToggle.blobCount, 1, "exactly 1 Blob URL created for 5.2 MB HTML");
    assert.equal(beforeToggle.hasRelativeHint, false, "self-contained 5.2 MB report MUST NOT show relative-assets hint banner");
    assert.equal(httpSrv.sessionCalls(), 1, "exactly 1 Relay stream-session minted");
    assert.equal(httpSrv.streamGetCalls(), 1, "exactly 1 Relay HTTP stream GET executed");

    // Reproducing `08:09:20 -> 08:09:22`: flip liveStore.direct[hostId] undefined -> WebRTC P2P -> undefined -> WebRTC P2P!
    await cdp.evalJson(`(() => {
      window.__LIVE_STORE__.set((prev) => ({ ...prev, direct: { 'host-macbook-b10': 'WebRTC P2P' } }));
    })()`);
    await new Promise((r) => setTimeout(r, 180));
    await cdp.evalJson(`(() => {
      window.__LIVE_STORE__.set((prev) => ({ ...prev, direct: {} }));
    })()`);
    await new Promise((r) => setTimeout(r, 180));
    await cdp.evalJson(`(() => {
      window.__LIVE_STORE__.set((prev) => ({ ...prev, direct: { 'host-macbook-b10': 'WebRTC P2P' } }));
    })()`);
    await new Promise((r) => setTimeout(r, 180));

    const afterToggle = await cdp.evalJson<{
      bundleCalls: number;
      ticketCalls: number;
      blobCount: number;
      blankDrops: number;
      sawRendered: boolean;
    }>(`({
      bundleCalls: window.__RPC_COUNTS__['portal.bundleHtml'] || 0,
      ticketCalls: window.__RPC_COUNTS__['portal.fileTicket'] || 0,
      blobCount: window.__BLOB_URLS__.length,
      blankDrops: window.__BLANK_DROPS__ || 0,
      sawRendered: Boolean(window.__SAW_RENDERED__),
    })`);
    assert.equal(afterToggle.sawRendered, true, "preview must remain rendered across all P2P route toggles");
    assert.equal(afterToggle.bundleCalls, 0, "0 portal.bundleHtml calls after P2P route toggles");
    assert.equal(afterToggle.ticketCalls, 1, "0 duplicate portal.fileTicket calls after P2P route toggles");
    assert.equal(afterToggle.blobCount, 1, "0 duplicate HTML Blob registrations after P2P route toggles");
    assert.equal(afterToggle.blankDrops, 0, "0 blank/loading flashes after P2P route toggles");
    assert.equal(httpSrv.sessionCalls(), 1, "0 duplicate stream-session mints after P2P route toggles");
    assert.equal(httpSrv.streamGetCalls(), 1, "0 duplicate HTTP downloads after P2P route toggles");

    // Now test MID-FLIGHT P2P connect: reset direct={}, open a 2nd 5.2 MB HTML tab, and connect WebRTC P2P
    // while the Relay HTTP stream is actively downloading -> MUST finish cleanly with 0 abort & 0 restart!
    await cdp.evalJson(`(() => {
      window.__LIVE_STORE__.set((prev) => ({ ...prev, direct: {} }));
      window.__TOGGLE_DIRECT_MIDFLIGHT__ = true;
      window.__SET_TAB_PATH__('docs/reports/v0.3.46-delivery-report-2.html');
    })()`);
    await cdp.waitFor(
      "window.__BLOB_URLS__.length >= 2 && window.__LIVE_STORE__.get().direct['host-macbook-b10'] === 'WebRTC P2P' && window.__SAW_RENDERED__ === true && !document.querySelector('[data-testid=\"file-loading-progress\"]')",
    );
    await new Promise((r) => setTimeout(r, 150));

    const afterMidFlight = await cdp.evalJson<{
      bundleCalls: number;
      ticketCalls: number;
      blobCount: number;
      blankDrops: number;
    }>(`({
      bundleCalls: window.__RPC_COUNTS__['portal.bundleHtml'] || 0,
      ticketCalls: window.__RPC_COUNTS__['portal.fileTicket'] || 0,
      blobCount: window.__BLOB_URLS__.length,
      blankDrops: window.__BLANK_DROPS__ || 0,
    })`);
    assert.equal(afterMidFlight.bundleCalls, 0);
    assert.equal(afterMidFlight.ticketCalls, 2, "mid-flight P2P connect must NOT re-trigger portal.fileTicket");
    assert.equal(afterMidFlight.blobCount, 2, "mid-flight P2P connect must finish the 1 in-flight download cleanly");
    assert.equal(afterMidFlight.blankDrops, 0);
    assert.equal(httpSrv.sessionCalls(), 2, "mid-flight P2P connect must NOT re-mint stream-session");
    assert.equal(httpSrv.streamGetCalls(), 2, "mid-flight P2P connect must NOT re-download HTML");

    // [Product P1-4] Open a >512 KiB streamed HTML referencing local relative assets (`./app.css`, `assets/logo.png`)
    // -> monochrome hint banner MUST render with exact Chinese copy + clickable「下载」button (within viewport & zero occlusion)!
    await cdp.evalJson(`(() => {
      window.__LIVE_STORE__.set((prev) => ({ ...prev, direct: {} }));
      window.__SET_TAB_PATH__('docs/reports/relative-assets-page.html');
    })()`);
    await cdp.waitFor(
      "window.__BLOB_URLS__.length >= 3 && Boolean(document.querySelector('[data-testid=\"html-relative-assets-hint\"]'))",
    );
    const relHintAudit = await cdp.evalJson<{
      text: string;
      btnText: string;
      inBounds: boolean;
      hitSelf: boolean;
    }>(`(() => {
      const hint = document.querySelector('[data-testid="html-relative-assets-hint"]');
      const btn = document.querySelector('[data-testid="html-relative-assets-download-btn"]');
      if (!hint || !btn) return { text: '', btnText: '', inBounds: false, hitSelf: false };
      const r = btn.getBoundingClientRect();
      const inBounds = r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const hitSelf = Boolean(hit && (hit === btn || btn.contains(hit)));
      return {
        text: hint.querySelector('.viewer-html-web-hint-text')?.textContent?.trim() || '',
        btnText: btn.textContent?.trim() || '',
        inBounds,
        hitSelf,
      };
    })()`);
    assert.equal(
      relHintAudit.text,
      "此大体积 HTML 引用了本地相对资源，跨机流式预览仅加载主文件；如需完整样式与图片请下载到本地或用局域网直连查看",
    );
    assert.equal(relHintAudit.btnText, "下载");
    assert.equal(relHintAudit.inBounds, true, "relative-assets hint download button must lie within viewport");
    assert.equal(relHintAudit.hitSelf, true, "relative-assets hint download button must pass elementFromPoint hit-test");

    await cdp.evalJson("window.__STOP_RELAY__()");
    assert.deepEqual(cdp.pageErrors, [], `unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });

  test("Regression 3 [P0-4 + 08:14:38 increment]: cold-start jitter survival, hidden-page guard, and 300s backoff cap for 0%-loss sampled burst-probe", async () => {
    assert.equal(WEBRTC_BURST_PROBE_INITIAL_LIVENESS_MIN_MS, EXPECTED_PROBE_INITIAL_MIN_MS);
    assert.equal(WEBRTC_BURST_PROBE_TIMEOUT_MIN_MS, EXPECTED_PROBE_MIN_MS);
    assert.equal(WEBRTC_BURST_PROBE_TIMEOUT_MAX_MS, EXPECTED_PROBE_MAX_MS);
    assert.equal(WEBRTC_BURST_PROBE_TIMEOUT_DEFAULT_MS, EXPECTED_PROBE_DEFAULT_MS);
    assert.equal(DIRECT_STALL_BACKOFF_MAX_MS, 300_000);
    assert.deepEqual([...WEBRTC_STALL_BACKOFF_STEPS_MS], [60_000, 300_000, 900_000, 1_800_000]);

    const savedPc = (globalThis as Record<string, unknown>).RTCPeerConnection;
    const savedDoc = (globalThis as Record<string, unknown>).document;
    let fakeVisibility: "visible" | "hidden" = "visible";
    const visListeners = new Set<() => void>();
    const dispatchVisChange = () => {
      for (const fn of [...visListeners]) fn();
    };
    (globalThis as Record<string, unknown>).document = {
      get visibilityState() {
        return fakeVisibility;
      },
      addEventListener(ev: string, fn: () => void) {
        if (ev === "visibilitychange") visListeners.add(fn);
      },
      removeEventListener(ev: string, fn: () => void) {
        if (ev === "visibilitychange") visListeners.delete(fn);
      },
    };
    (globalThis as Record<string, unknown>).RTCPeerConnection = MockRTCPeerConnection;
    MockRTCPeerConnection.statsMap = () => new Map();

    try {
      // (a) Reproducing `08:03:40`: relayRtt=13ms + 310ms cold-start ping #0 + 520ms ping #1 (0% loss)
      //     MUST NOT report transportFailed or degrade/evict healthy direct link!
      {
        let pc: MockRTCPeerConnection | null = null;
        MockRTCPeerConnection.onCreated = (inst) => {
          pc = inst;
        };
        const degradedReasons: string[] = [];
        const link = await DirectLink.open(
          "host-probe-b10",
          null,
          {
            onStream: () => {},
            onClose: () => {},
            onDegraded: (_l, r) => degradedReasons.push(r),
          },
          { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "peer-jitter" }) },
        );
        try {
          const rpcDc = pc!.channels.get("hp-rpc")!;
          const delays = [COLD_START_FIRST_PING_JITTER_MS, COLD_START_SECOND_PING_JITTER_MS, 25];
          let idx = 0;
          rpcDc.onSend = (raw) => {
            if (typeof raw !== "string") return;
            const f = JSON.parse(raw) as { type?: string; t?: number };
            if (f.type === "ping") {
              const d = delays[Math.min(idx++, delays.length - 1)]!;
              setTimeout(() => {
                if (rpcDc.readyState === "open") {
                  rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now() }) });
                }
              }, d);
            }
          };
          const probe = await link.runBurstHealthProbe(FAST_LAN_RELAY_RTT_MS, 3);
          assert.equal(probe.transportFailed, false, `cold-start jitter must NOT trigger transportFailed: ${JSON.stringify(probe)}`);
          assert.equal(probe.lossRate, 0);
          assert.ok(probe.p95Ms !== null && probe.p95Ms >= COLD_START_FIRST_PING_JITTER_MS - 40);
          assert.equal(link.open, true);
          assert.equal(link.getLastBurstProbeP95Ms(), probe.p95Ms);
          assert.equal(link.getUdpLossRate(), 0);
          assert.deepEqual(degradedReasons, [], "0%-loss jitter must not fire burst-probe-failed alert");
        } finally {
          link.close();
        }
      }

      // (b) Reproducing `08:14:38` background hidden guard (both pre-hidden and mid-probe transition to hidden):
      //     MUST NEVER return transportFailed=true or set burstProbeTimedOut=true!
      {
        let pc: MockRTCPeerConnection | null = null;
        MockRTCPeerConnection.onCreated = (inst) => {
          pc = inst;
        };
        const degradedReasons: string[] = [];
        const link = await DirectLink.open(
          "host-probe-b10",
          null,
          {
            onStream: () => {},
            onClose: () => {},
            onDegraded: (_l, r) => degradedReasons.push(r),
          },
          { signalWebRtc: async () => ({ sdp: "v=0\r\n", peerId: "peer-hidden" }) },
        );
        try {
          // Case 1: Page already hidden before burst probe starts
          fakeVisibility = "hidden";
          const hiddenBefore = await link.runBurstHealthProbe(FAST_LAN_RELAY_RTT_MS, 3);
          assert.equal(hiddenBefore.ok, false);
          assert.equal(hiddenBefore.transportFailed, false, "hidden page MUST NEVER report transportFailed");
          assert.equal(hiddenBefore.lossRate, 0);
          assert.equal(link.isDegradedForInteractive(FAST_LAN_RELAY_RTT_MS), false);
          assert.deepEqual(degradedReasons, []);

          // Case 2: Page visible on ping #0 (replies in 15ms), then macOS hides window before ping #1!
          fakeVisibility = "visible";
          const rpcDc = pc!.channels.get("hp-rpc")!;
          let pingNum = 0;
          rpcDc.onSend = (raw) => {
            if (typeof raw !== "string") return;
            const f = JSON.parse(raw) as { type?: string; t?: number };
            if (f.type === "ping") {
              pingNum += 1;
              if (pingNum === 1) {
                setTimeout(() => {
                  rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now() }) });
                  // Window goes hidden right after ping #0 returns!
                  fakeVisibility = "hidden";
                }, 15);
              }
            }
          };
          const hiddenMid = await link.runBurstHealthProbe(FAST_LAN_RELAY_RTT_MS, 3);
          assert.equal(hiddenMid.ok, false);
          assert.equal(hiddenMid.transportFailed, false, "mid-probe hidden transition MUST NEVER report transportFailed");
          assert.equal(hiddenMid.lossRate, 0);
          assert.ok(hiddenMid.p95Ms !== null && hiddenMid.p95Ms > 0);
          assert.equal(link.isDegradedForInteractive(FAST_LAN_RELAY_RTT_MS), false);
          assert.deepEqual(degradedReasons, []);

          // Case 3 [QA P1-2]: Transient `visible -> hidden -> visible` (macOS App Nap brief hide/unhide)
          // while ping #1 is in flight! By the time ping #1 times out, document is visible again —
          // the temporary `visibilitychange` listener MUST have latched hiddenDuringProbe=true AND removed itself!
          fakeVisibility = "visible";
          pingNum = 0;
          rpcDc.onSend = (raw) => {
            if (typeof raw !== "string") return;
            const f = JSON.parse(raw) as { type?: string; t?: number };
            if (f.type === "ping") {
              pingNum += 1;
              if (pingNum === 1) {
                setTimeout(() => {
                  rpcDc.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t ?? Date.now() }) });
                }, 15);
              } else if (pingNum === 2) {
                // Transient hide -> unhide while ping #1 (2nd ping) is in flight and drops!
                setTimeout(() => {
                  fakeVisibility = "hidden";
                  dispatchVisChange();
                }, 40);
                setTimeout(() => {
                  fakeVisibility = "visible";
                  dispatchVisChange();
                }, 90);
              }
            }
          };
          const transientHidden = await link.runBurstHealthProbe(FAST_LAN_RELAY_RTT_MS, 3);
          assert.equal(fakeVisibility, "visible", "page returned to visible before timeout completed");
          assert.equal(transientHidden.ok, false);
          assert.equal(
            transientHidden.transportFailed,
            false,
            "transient visible->hidden->visible during in-flight ping MUST NEVER report transportFailed",
          );
          assert.equal(transientHidden.lossRate, 0);
          assert.equal(link.isDegradedForInteractive(FAST_LAN_RELAY_RTT_MS), false);
          assert.equal(visListeners.size, 0, "visibilitychange listener MUST be removed unconditionally in finally");
          assert.deepEqual(degradedReasons, []);
        } finally {
          fakeVisibility = "visible";
          link.close();
        }
      }

      // (c) Reproducing `08:14:38` relay.ts backoff cap: 0%-loss burst-probe with valid RTT sample
      //     MUST cap at DIRECT_STALL_BACKOFF_MAX_MS (300s), NEVER escalating to 900s or 1800s!
      assert.equal(
        computeWebRtcStallEvictionBackoffMs({
          nextEvictions: 1,
          hasProvenHealthyTraffic: false,
          lastEvictReason: "burst-probe-failed",
          udpLossRate: 0,
          rttMs: 44,
          lastBurstProbeP95Ms: 169,
        }),
        60_000,
      );
      for (const evictions of [2, 3, 4, 8]) {
        assert.equal(
          computeWebRtcStallEvictionBackoffMs({
            nextEvictions: evictions,
            hasProvenHealthyTraffic: false,
            lastEvictReason: "burst-probe-failed",
            udpLossRate: 0,
            rttMs: 44,
            lastBurstProbeP95Ms: 169,
          }),
          DIRECT_STALL_BACKOFF_MAX_MS,
          `0%-loss sampled burst-probe eviction #${evictions} MUST cap at 300s (never 1800s)`,
        );
      }
      // Even if link.rttMs was still null, a valid lastBurstProbeP95Ms sample triggers the 300s cap.
      assert.equal(
        computeWebRtcStallEvictionBackoffMs({
          nextEvictions: 4,
          hasProvenHealthyTraffic: false,
          lastEvictReason: "burst-probe-failed",
          udpLossRate: 0,
          rttMs: null,
          lastBurstProbeP95Ms: 169,
        }),
        DIRECT_STALL_BACKOFF_MAX_MS,
      );
      // True total UDP blackhole (0 RTT samples) or lossy path (>0% UDP loss) preserves full 1800s ceiling!
      assert.equal(
        computeWebRtcStallEvictionBackoffMs({
          nextEvictions: 4,
          hasProvenHealthyTraffic: false,
          lastEvictReason: "burst-probe-failed",
          udpLossRate: 0,
          rttMs: null,
          lastBurstProbeP95Ms: null,
        }),
        1_800_000,
        "total UDP blackhole (0 RTT samples) must still escalate to 1800s",
      );
      assert.equal(
        computeWebRtcStallEvictionBackoffMs({
          nextEvictions: 4,
          hasProvenHealthyTraffic: false,
          lastEvictReason: "burst-probe-failed",
          udpLossRate: 0.15,
          rttMs: 44,
          lastBurstProbeP95Ms: 44,
        }),
        1_800_000,
        "lossy WebRTC link (15% UDP loss) must still escalate to 1800s",
      );
    } finally {
      if (savedPc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
      else (globalThis as Record<string, unknown>).RTCPeerConnection = savedPc;
      if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDoc;
    }
  });
});
