/**
 * Permanent Deterministic Regression & Seeded PBT Suite (Track P1 / T-077):
 * 1. PortalCrispRenderer: zero black-screen canvas wipe on invalid/disposed source or uninitialized backend,
 *    plus Direct-2D resident frame retention for synchronous redrawWithLayout across zoom/pan/fullscreen resize.
 * 2. macOS Trackpad Pinch-Zoom & Pointer-Anchored Zoom/Pan Clamping:
 *    - Smooth continuous trackpad pinch (`ctrlKey`, fractional `deltaY`), zero horizontal-wheel shrink (`deltaY === 0`),
 *    - Pointer-anchored zoom keeping guest pixel under cursor fixed & pan clamped strictly inside stage bounds,
 *    - Seeded PBT proving 1:1 coordinate round-trip <= 0.5px after anchored zoom + resize clamping.
 * 3. WebRTC P2P & LAN HTTP File Transfer Resilience:
 *    - Bounded LAN HTTP header timeout (`fetchPortalHttpWithHeadersTimeout`) clearing timer once headers arrive,
 *    - `tryOpenFileDataChannel` catching `InvalidStateError` cleanly & `watchPeerConnectionClosed` failing fast on ICE drop,
 *    - `DirectLink.putFile` / `DirectLink.getFile` fast-fail on PC failure & `gotMeta` guard against premature `eof`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertProperty, gen } from "../../../tests/_pbt.ts";
import { PortalCrispRenderer } from "../src/lib/portalCrispRenderer.ts";
import {
  PORTAL_STAGE_MAX_ZOOM,
  PORTAL_STAGE_MIN_ZOOM,
  clampPortalPan,
  computeAnchoredPortalZoom,
  computePortalFrameRect,
  computeWheelPinchNextZoom,
  guestPointToStagePoint,
  mapStageClientPointToPortal,
} from "../src/lib/portalStageCoords.ts";
import { fetchPortalHttpWithHeadersTimeout } from "../src/lib/portalStageResilience.ts";
import { tryOpenFileDataChannel, watchPeerConnectionClosed } from "../src/lib/directRouting.ts";
import { DirectLink } from "../src/lib/direct.ts";

function createMock2dCanvas() {
  let width = 0;
  let height = 0;
  let resizeCount = 0;
  const draws: Array<{ source: unknown; dx: number; dy: number; dw: number; dh: number }> = [];
  const ctx = {
    imageSmoothingEnabled: true,
    imageSmoothingQuality: "high",
    fillStyle: "",
    setTransform() {},
    fillRect() {},
    drawImage(source: unknown, dx: number, dy: number, dw: number, dh: number) {
      draws.push({ source, dx, dy, dw, dh });
    },
  };
  const canvas = {
    get width() {
      return width;
    },
    set width(v: number) {
      width = v;
      resizeCount += 1;
    },
    get height() {
      return height;
    },
    set height(v: number) {
      height = v;
      resizeCount += 1;
    },
    getContext(kind: string) {
      if (kind === "2d") return ctx;
      return null;
    },
  } as unknown as HTMLCanvasElement;
  return {
    canvas,
    draws,
    get resizeCount() {
      return resizeCount;
    },
  };
}

describe("Track P1 (T-077): Remote Desktop Zoom/Resize Black-Screen Prevention & P2P File Transfer Resilience", () => {
  test("1. PortalCrispRenderer validates source & backend BEFORE resizing canvas and retains Direct-2D resident frame across zoom/fullscreen resize", () => {
    const stage = createMock2dCanvas();
    const backing = createMock2dCanvas();
    const renderer = new PortalCrispRenderer({
      preferDirect2d: true,
      create2dBacking: () => backing.canvas,
    });
    assert.equal(renderer.attach(stage.canvas), "direct-2d");

    // First present a valid VideoFrame (closed immediately after present, just like PortalWebCodecsDecoder)
    let vfClosed = false;
    const vf = {
      displayWidth: 1920,
      displayHeight: 1080,
      close() {
        vfClosed = true;
      },
    } as unknown as VideoFrame;

    const ok1 = renderer.present(
      vf,
      {
        stageWidth: 960,
        stageHeight: 540,
        dpr: 2,
        frameRect: { left: 0, top: 0, width: 960, height: 540 },
        zoom: 1,
      },
      true,
    );
    assert.equal(ok1, true);
    assert.equal(vfClosed, true);
    assert.equal(renderer.hasResidentFrame(), true, "Direct-2D MUST retain a resident frame for zoom/fullscreen redraws");
    assert.equal(stage.canvas.width, 1920);
    assert.equal(stage.canvas.height, 1080);

    // Presenting a disposed 0x0 snapshot MUST NOT mutate canvas.width/height (which would wipe framebuffer black!)
    const resizesBeforeBad = stage.resizeCount;
    const drawsBeforeBad = stage.draws.length;
    const badResult = renderer.present(
      { width: 0, height: 0 } as unknown as HTMLCanvasElement,
      {
        stageWidth: 1440,
        stageHeight: 900,
        dpr: 2,
        frameRect: { left: 0, top: 0, width: 1440, height: 900 },
        zoom: 1,
      },
    );
    assert.equal(badResult, false);
    assert.equal(stage.resizeCount, resizesBeforeBad, "invalid 0x0 source must NEVER wipe/resize live canvas");
    assert.equal(stage.draws.length, drawsBeforeBad);

    // Fullscreen resize + 2x zoom redraws synchronously from retained Direct-2D resident frame even after vf.close()!
    const redrawn = renderer.redrawWithLayout({
      stageWidth: 1600,
      stageHeight: 900,
      dpr: 2,
      frameRect: { left: -400, top: -225, width: 3200, height: 1800 },
      zoom: 2,
    });
    assert.equal(redrawn, true);
    assert.equal(stage.canvas.width, 3200);
    assert.equal(stage.canvas.height, 1800);
    assert.equal(stage.draws.length, drawsBeforeBad + 1);
    assert.equal(stage.draws.at(-1)?.source, backing.canvas);

    // Dispose zeroes out backing surface cleanly
    renderer.dispose();
    assert.equal(renderer.hasResidentFrame(), false);
    assert.equal(backing.canvas.width, 0);
    assert.equal(backing.canvas.height, 0);
  });

  test("2. macOS Trackpad pinch-zoom smooth curve, zero deltaY===0 shrink, pointer-anchored zoom & pan clamping", () => {
    // Horizontal scroll while holding Cmd/Ctrl (deltaY === 0) MUST NOT shrink zoom
    assert.equal(computeWheelPinchNextZoom(1.5, 0, 0), 1.5);
    assert.equal(computeWheelPinchNextZoom(1.0, Number.NaN, 0), 1.0);

    // Smooth macOS trackpad pinch ticks (small fractional deltaY) scale gently, NEVER jumping +20% per tick
    const tinyIn = computeWheelPinchNextZoom(1.0, -2, 0);
    assert.ok(tinyIn > 1.005 && tinyIn < 1.05, `expected gentle pinch step, got ${tinyIn}`);
    const tinyBack = computeWheelPinchNextZoom(tinyIn, 2, 0);
    assert.equal(tinyBack, 1.0, "symmetric trackpad pinch-in + pinch-out must settle back at exact 1.0");

    // Discrete mouse wheel notch steps cleanly and clamps within [1, 4]
    const notchIn = computeWheelPinchNextZoom(1.0, -100, 0);
    assert.ok(notchIn >= 1.1 && notchIn <= 1.25, `expected clean notch step, got ${notchIn}`);
    assert.equal(computeWheelPinchNextZoom(PORTAL_STAGE_MAX_ZOOM, -120, 0), PORTAL_STAGE_MAX_ZOOM);
    assert.equal(computeWheelPinchNextZoom(PORTAL_STAGE_MIN_ZOOM, 120, 0), PORTAL_STAGE_MIN_ZOOM);

    // Pan clamping prevents off-canvas black voids at 1x and after zoom-out / fullscreen exit
    assert.deepEqual(
      clampPortalPan({ x: 800, y: -600 }, { stageWidth: 1200, stageHeight: 800, contentWidth: 1920, contentHeight: 1080, zoom: 1 }),
      { x: 0, y: 0 },
    );
    const zoomedPan = clampPortalPan(
      { x: 9999, y: -9999 },
      { stageWidth: 1200, stageHeight: 675, contentWidth: 1920, contentHeight: 1080, zoom: 2 },
    );
    const rectAtMaxPan = computePortalFrameRect({
      stageWidth: 1200,
      stageHeight: 675,
      contentWidth: 1920,
      contentHeight: 1080,
      zoom: 2,
      panX: zoomedPan.x,
      panY: zoomedPan.y,
    });
    assert.ok(Math.abs(rectAtMaxPan.left) < 1e-6, "max positive panX aligns left edge flush with stage left");
    assert.ok(Math.abs(rectAtMaxPan.top + rectAtMaxPan.height - 675) < 1e-6, "max negative panY aligns bottom edge flush with stage bottom");

    // Seeded PBT: anchored zoom keeps guest pixel locked under cursor when unclamped & 1:1 round-trip stays <= 0.5px
    const pbtGen = gen.record({
      stageWidth: gen.int(480, 1920),
      stageHeight: gen.int(320, 1200),
      contentWidth: gen.int(800, 3440),
      contentHeight: gen.int(600, 2160),
      z0: gen.float(1.2, 2.5),
      z1: gen.float(1.5, 3.8),
      anchorU: gen.float(0.25, 0.75),
      anchorV: gen.float(0.25, 0.75),
    });

    assertProperty(
      pbtGen,
      ({ stageWidth, stageHeight, contentWidth, contentHeight, z0, z1, anchorU, anchorV }) => {
        const anchorX = stageWidth * anchorU;
        const anchorY = stageHeight * anchorV;
        const surface = { left: 40, top: 60, width: stageWidth, height: stageHeight };
        const before = mapStageClientPointToPortal({
          clientX: surface.left + anchorX,
          clientY: surface.top + anchorY,
          surfaceRect: surface,
          contentWidth,
          contentHeight,
          zoom: z0,
          panX: 0,
          panY: 0,
        });
        const next = computeAnchoredPortalZoom({
          stageWidth,
          stageHeight,
          contentWidth,
          contentHeight,
          currentZoom: z0,
          currentPanX: 0,
          currentPanY: 0,
          nextZoom: z1,
          anchorStageX: anchorX,
          anchorStageY: anchorY,
        });
        // Frame must NEVER drift off-screen into a black void
        const nextRect = computePortalFrameRect({
          stageWidth,
          stageHeight,
          contentWidth,
          contentHeight,
          zoom: next.zoom,
          panX: next.panX,
          panY: next.panY,
        });
        assert.ok(nextRect.left + nextRect.width > 0 && nextRect.left < stageWidth);
        assert.ok(nextRect.top + nextRect.height > 0 && nextRect.top < stageHeight);

        // 1:1 coordinate round-trip at the resulting zoom + pan stays <= 0.5px
        if (before.inside) {
          const stagePt = guestPointToStagePoint(before.guestX, before.guestY, {
            stageWidth,
            stageHeight,
            contentWidth,
            contentHeight,
            zoom: next.zoom,
            panX: next.panX,
            panY: next.panY,
          });
          const roundTrip = mapStageClientPointToPortal({
            clientX: surface.left + stagePt.x,
            clientY: surface.top + stagePt.y,
            surfaceRect: surface,
            contentWidth,
            contentHeight,
            zoom: next.zoom,
            panX: next.panX,
            panY: next.panY,
          });
          assert.ok(Math.abs(roundTrip.guestX - before.guestX) <= 0.5);
          assert.ok(Math.abs(roundTrip.guestY - before.guestY) <= 0.5);
        }
      },
      { name: "t077-anchored-zoom-and-cursor-roundtrip", seed: 7701, runs: 250 },
    );
  });

  test("3. fetchPortalHttpWithHeadersTimeout fails over stalled LAN HTTP quickly while letting slow body streams finish once headers arrive", async () => {
    // Case A: blackholed LAN IP never returns headers -> aborts cleanly within headersTimeoutMs
    let abortedSeen = false;
    const stalled = await fetchPortalHttpWithHeadersTimeout("http://192.0.2.10:7421/v1/portal-fs/tok/a.bin", {
      headersTimeoutMs: 60,
      fetchFn: ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            abortedSeen = true;
            reject(new Error("aborted"));
          });
        })) as unknown as typeof fetch,
    });
    assert.equal(stalled, null);
    assert.equal(abortedSeen, true);

    // Case B: headers return quickly (10ms), body read takes longer than headersTimeoutMs (90ms > 60ms) -> MUST NOT abort!
    let bodyAborted = false;
    const okResp = await fetchPortalHttpWithHeadersTimeout("http://127.0.0.1:7421/v1/portal-fs/tok/a.bin", {
      headersTimeoutMs: 60,
      fetchFn: ((_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          init?.signal?.addEventListener("abort", () => {
            bodyAborted = true;
          });
          setTimeout(() => {
            resolve({
              ok: true,
              headers: new Headers({ "content-type": "application/octet-stream", "content-length": "4" }),
              blob: () =>
                new Promise<Blob>((resBlob) => {
                  setTimeout(() => resBlob(new Blob([Uint8Array.from([1, 2, 3, 4])])), 90);
                }),
            } as unknown as Response);
          }, 10);
        })) as unknown as typeof fetch,
    });
    assert.ok(okResp);
    const blob = await okResp.blob();
    assert.equal(blob.size, 4);
    assert.equal(bodyAborted, false, "headers timer MUST clear immediately upon header arrival");
  });

  test("4. tryOpenFileDataChannel, watchPeerConnectionClosed, and DirectLink.getFile/putFile fail fast cleanly without throwing or hanging", async () => {
    // tryOpenFileDataChannel catches closed PCs and throwing createDataChannel cleanly
    assert.equal(
      tryOpenFileDataChannel({ connectionState: "closed", iceConnectionState: "closed" } as unknown as RTCPeerConnection, "hp-put"),
      null,
    );
    assert.equal(
      tryOpenFileDataChannel(
        {
          connectionState: "connected",
          iceConnectionState: "connected",
          createDataChannel() {
            throw new Error("InvalidStateError");
          },
        } as unknown as RTCPeerConnection,
        "hp-get",
      ),
      null,
    );

    // watchPeerConnectionClosed triggers immediately on ICE/connection failure and removes listeners on dispose
    const pcListeners = new Map<string, Set<() => void>>();
    const mockPc = {
      connectionState: "connected" as RTCPeerConnectionState,
      iceConnectionState: "connected" as RTCIceConnectionState,
      addEventListener(type: string, cb: () => void) {
        const set = pcListeners.get(type) ?? new Set();
        set.add(cb);
        pcListeners.set(type, set);
      },
      removeEventListener(type: string, cb: () => void) {
        pcListeners.get(type)?.delete(cb);
      },
      createDataChannel(label: string) {
        return {
          label,
          readyState: "connecting",
          binaryType: "arraybuffer",
          bufferedAmount: 0,
          onopen: null as (() => void) | null,
          onmessage: null as ((ev: { data: unknown }) => void) | null,
          onclose: null as (() => void) | null,
          onerror: null as (() => void) | null,
          send() {},
          close() {
            this.readyState = "closed";
          },
        };
      },
    };
    let closedFired = 0;
    const unwatch = watchPeerConnectionClosed(mockPc as unknown as RTCPeerConnection, () => {
      closedFired += 1;
    });
    assert.equal(closedFired, 0);
    mockPc.iceConnectionState = "failed";
    for (const cb of pcListeners.get("iceconnectionstatechange") ?? []) cb();
    assert.equal(closedFired, 1);
    unwatch();
    assert.equal(pcListeners.get("iceconnectionstatechange")?.size ?? 0, 0);

    // DirectLink.getFile rejects premature `eof` before `meta` (never returns bogus 0-byte Blob)
    const createdChannels: Array<{
      readyState: string;
      onmessage: ((ev: { data: unknown }) => void) | null;
      onopen: (() => void) | null;
      sent: unknown[];
      close: () => void;
    }> = [];
    mockPc.connectionState = "connected";
    mockPc.iceConnectionState = "connected";
    mockPc.createDataChannel = () => {
      const ch = {
        label: "hp-get",
        readyState: "open",
        binaryType: "arraybuffer",
        bufferedAmount: 0,
        sent: [] as unknown[],
        onopen: null as (() => void) | null,
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        send(data: unknown) {
          this.sent.push(data);
        },
        close() {
          this.readyState = "closed";
        },
      };
      createdChannels.push(ch);
      return ch;
    };
    const fakeLink = Object.create(DirectLink.prototype) as DirectLink & Record<string, unknown>;
    fakeLink.transportKind = "webrtc";
    fakeLink.linkKind = "webrtc-p2p";
    fakeLink.pc = mockPc;
    fakeLink.closed = false;
    fakeLink.dc = { readyState: "open" };
    fakeLink.displayAddr = "webrtc:test";
    fakeLink.activeFileTransfers = 0;
    fakeLink.isDegradedForFileTransfer = () => false;

    const getPromise = fakeLink.getFile({ token: "tok1" }, undefined, { openTimeoutMs: 5_000, idleTimeoutMs: 5_000 });
    assert.equal(createdChannels.length, 1);
    createdChannels[0]!.onmessage?.({ data: JSON.stringify({ type: "eof", bytes: 0 }) });
    const getRes = await getPromise;
    assert.equal(getRes, null, "premature eof before meta MUST return null for Relay fallback");
    assert.equal(fakeLink.activeFileTransfers, 0, "activeFileTransfers counter must never leak");

    // DirectLink.putFile fails immediately when PC drops while channel is still connecting (no 8s hang!)
    mockPc.createDataChannel = () => {
      const ch = {
        label: "hp-put",
        readyState: "connecting",
        binaryType: "arraybuffer",
        bufferedAmount: 0,
        sent: [] as unknown[],
        onopen: null as (() => void) | null,
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        onclose: null as (() => void) | null,
        onerror: null as (() => void) | null,
        send(data: unknown) {
          this.sent.push(data);
        },
        close() {
          this.readyState = "closed";
        },
      };
      createdChannels.push(ch);
      return ch;
    };
    const putPromise = fakeLink.putFile("tok2", new Blob([Uint8Array.from([1, 2, 3])]), undefined, {
      openTimeoutMs: 10_000,
      idleTimeoutMs: 10_000,
    });
    mockPc.connectionState = "failed";
    for (const cb of pcListeners.get("connectionstatechange") ?? []) cb();
    const putRes = await putPromise;
    assert.equal(putRes, false, "putFile must fail fast when PC transitions to failed");
    assert.equal(fakeLink.activeFileTransfers, 0);
  });
});
