/**
 * Permanent Deterministic Regression Suite (Track P1 / T-077):
 * 1. Mobile WebRTC `hp-put` / `hp-get` resilience (`mobileRtcFileTransfer.ts`):
 *    - Idempotent `sendPutHeader` / `sendGetRequest` guards prevent duplicate `"put"`/`"get"` when
 *      an already-open channel also emits `onopen`.
 *    - `executeMobileRtcPutFile` drains `bufferedAmount <= LOW_WATER` BEFORE sending `"eof"`,
 *      extends timeout cleanly during slow cellular progress, and fails fast on 0-progress SCTP stall.
 * 2. Mobile Portal tap/render responsiveness (`mobilePortalFastStart.ts`, `portalCursorMath.ts`):
 *    - `buildMobileTransportSignature` stays identical when transport state is unchanged (eliminating
 *      wasted 1Hz full-modal re-renders) and changes immediately on any link/RTT change.
 *    - `stepMobileTrackpadCursor` with real `dtMs` keeps 60Hz and 120Hz trackpad velocity parity.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { MobileRtcDynamicChannel } from "../src/lib/mobileRtcFileTransfer.ts";

const moduleName = "node:module";
const { registerHooks } = await import(moduleName);
const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hooks = registerHooks({
  resolve(id: string, ctx: { parentURL?: string }, next: (id: string, ctx: object) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
    if (id.startsWith("./") && ctx.parentURL?.includes("/mobile/src/lib/") && !id.endsWith(".ts")) {
      return next(`${id}.ts`, ctx);
    }
    return next(id, ctx);
  },
});
const {
  MOBILE_WEBRTC_DC_HIGH_WATER,
  MOBILE_WEBRTC_DC_LOW_WATER,
  executeMobileRtcGetFile,
  executeMobileRtcPutFile,
} = await import("../src/lib/mobileRtcFileTransfer.ts");
const { buildMobileTransportSignature } = await import("../src/lib/mobilePortalFastStart.ts");
const { stepMobileTrackpadCursor } = await import("../src/lib/portalCursorMath.ts");
hooks.deregister();

function makeMockMobileChannel(label: string, initialState: "connecting" | "open" = "open") {
  const sentTexts: string[] = [];
  const sentBinaries: number[] = [];
  const dc: MobileRtcDynamicChannel = {
    label,
    readyState: initialState,
    bufferedAmount: 0,
    onopen: null,
    onmessage: null,
    onbufferedamountlow: null,
    onclose: null,
    onerror: null,
    sendText(text: string) {
      sentTexts.push(text);
    },
    sendBinary(_payload, byteLength = 0) {
      sentBinaries.push(byteLength);
      this.bufferedAmount += byteLength;
    },
    close() {
      this.readyState = "closed";
    },
  };
  return { dc, sentTexts, sentBinaries };
}

describe("Track P1 (T-077): Mobile WebRTC File Transfer & Portal Responsiveness", () => {
  test("1. executeMobileRtcPutFile & executeMobileRtcGetFile guard against duplicate onopen commands and drain before eof", async () => {
    // 1A: `hp-put` already open + duplicate `onopen` sends `put` ONCE and drains bufferedAmount <= LOW_WATER before `eof`
    const put = makeMockMobileChannel("hp-put", "open");
    const totalBytes = 400 * 1024; // > MOBILE_WEBRTC_DC_LOW_WATER (256 KiB)
    const putPromise = executeMobileRtcPutFile(
      () => put.dc,
      "tok-put",
      {
        bytes: totalBytes,
        readChunkBase64: async (_off, len) => "A".repeat(Math.ceil(len / 3) * 4),
      },
      { openTimeoutMs: 5_000, idleTimeoutMs: 5_000, drainStallMs: 1_000 },
    );

    // Fire redundant onopen on already-open channel
    put.dc.onopen?.();
    assert.equal(put.sentTexts.length, 1, "put init header MUST be sent exactly once");
    assert.deepEqual(JSON.parse(put.sentTexts[0]!), { type: "put", token: "tok-put" });

    // Respond `ready` -> uploads 400 KiB; bufferedAmount reaches 400 KiB > LOW_WATER (256 KiB) -> MUST wait before `eof`!
    put.dc.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(put.sentTexts.length, 1, "eof MUST NOT be sent while bufferedAmount > LOW_WATER");
    assert.ok(put.dc.bufferedAmount > MOBILE_WEBRTC_DC_LOW_WATER);

    // Drain below LOW_WATER -> eof is now sent -> respond `done`
    put.dc.bufferedAmount = MOBILE_WEBRTC_DC_LOW_WATER - 1024;
    put.dc.onbufferedamountlow?.();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(put.sentTexts.length, 2);
    assert.deepEqual(JSON.parse(put.sentTexts[1]!), { type: "eof" });

    put.dc.onmessage?.({ data: JSON.stringify({ type: "done", receivedBytes: totalBytes }) });
    assert.equal(await putPromise, true);

    // 1B: `hp-get` already open + duplicate `onopen` sends `get` ONCE
    const get = makeMockMobileChannel("hp-get", "open");
    const getPromise = executeMobileRtcGetFile(() => get.dc, { token: "tok-get" }, { openTimeoutMs: 2_000 });
    get.dc.onopen?.();
    assert.equal(get.sentTexts.length, 1, "get command MUST be sent exactly once");
    get.dc.onmessage?.({ data: JSON.stringify({ type: "meta", mime: "text/plain", size: 3, start: 0, end: 2 }) });
    get.dc.onmessage?.({ data: Uint8Array.from([65, 66, 67]) });
    get.dc.onmessage?.({ data: JSON.stringify({ type: "eof", bytes: 3 }) });
    const got = await getPromise;
    assert.ok(got);
    assert.equal(got.loadedBytes, 3);
  });

  test("2. executeMobileRtcPutFile fails fast on 0-progress SCTP stall for clean Relay failover", async () => {
    const put = makeMockMobileChannel("hp-put", "open");
    const totalBytes = MOBILE_WEBRTC_DC_HIGH_WATER + 128 * 1024;
    const started = Date.now();
    const putPromise = executeMobileRtcPutFile(
      () => put.dc,
      "tok-stall",
      {
        bytes: totalBytes,
        readChunkBase64: async (_off, len) => "A".repeat(Math.ceil(len / 3) * 4),
      },
      { openTimeoutMs: 5_000, idleTimeoutMs: 5_000, drainStallMs: 120 },
    );
    put.dc.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
    const ok = await putPromise;
    const elapsed = Date.now() - started;
    assert.equal(ok, false, "stalled SCTP buffer with zero progress MUST abort cleanly for Relay fallback");
    assert.ok(elapsed < 1_000, `expected fast stall abort (~120ms), took ${elapsed}ms`);
  });

  test("3. buildMobileTransportSignature deduplicates unchanged 1Hz polls and 120Hz dtMs preserves trackpad velocity parity", () => {
    const s1 = buildMobileTransportSignature({ kind: "lan-p2p", isDirect: true, label: "局域网直连", rttMs: 12.4 });
    const s2 = buildMobileTransportSignature({ kind: "lan-p2p", isDirect: true, label: "局域网直连", rttMs: 12.1 });
    const s3 = buildMobileTransportSignature({ kind: "lan-p2p", isDirect: true, label: "局域网直连", rttMs: 15.0 });
    const s4 = buildMobileTransportSignature({ kind: "relay", isDirect: false, label: "中继", rttMs: 12.0 });
    assert.equal(s1, s2, "identical transport & rounded RTT must yield identical signature (zero wasted re-renders)");
    assert.notEqual(s1, s3, "RTT change must update signature");
    assert.notEqual(s1, s4, "route kind change must update signature");

    // Equal physical finger speed (600 px/s): 10px per 16.67ms (60Hz) vs 2 steps of 5px per 8.33ms (120Hz)
    const step60 = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 10, 0, 360, 240, 1, 16.67);
    const step120a = stepMobileTrackpadCursor({ nx: 0.5, ny: 0.5 }, 5, 0, 360, 240, 1, 8.335);
    const step120b = stepMobileTrackpadCursor(step120a, 5, 0, 360, 240, 1, 8.335);
    assert.ok(
      Math.abs((step120b.nx - 0.5) - (step60.nx - 0.5)) < 1e-4,
      `120Hz two-step delta (${step120b.nx - 0.5}) must match 60Hz single-step delta (${step60.nx - 0.5})`,
    );
  });
});
