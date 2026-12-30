/**
 * Permanent behavioral & decoded-PNG regression suite for Mobile demo-mode Portal
 * (`apps/mobile/src/lib/mockDemoPortalFrame.ts` + `apps/mobile/src/lib/mock.ts`).
 *
 * Verifies:
 *  1. First-screen PNG is genuinely 480x300 (verified via IHDR + zlib inflate), multi-color
 *     (never 1x1 solid red), and honestly labeled as a local simulation.
 *  2. Clicking buttons (+1 counter, theme toggle, tab switch, reset), scrolling (wheel + buttons),
 *     dragging the slider, and typing text all mutate real state and produce visibly different pixels.
 *  3. RPC (`portal.frame`) and stream (`subscribe("portal")`) stay byte-identical from one shared
 *     state engine, push fresh frames on every input, and keep window/browser switching working.
 *  4. Zero fake OAuth titles/URLs and zero hardcoded 38ms fake relay RTT in demo mode.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  PortalFramePayload,
  PortalItem,
  PortalStreamEvent,
  RemoteWindowInfo,
} from "@herdr-pocket/protocol";
import { assertProperty, makeGen, roseLeaf } from "../../../tests/_pbt.ts";
import {
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({
  namespace: "t077-demo-portal",
  transpileTs: true,
  stubs: {
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "@react-native-async-storage/async-storage": `
      const store = new Map();
      export default {
        getItem: async (k) => (store.has(k) ? store.get(k) : null),
        setItem: async (k, v) => { store.set(k, String(v)); },
        removeItem: async (k) => { store.delete(k); },
      };
    `,
    "react-native": `
      export const Platform = { OS: "android", select: (o) => o.android ?? o.default };
    `,
    "expo-secure-store": `
      export const getItemAsync = async () => null;
      export const setItemAsync = async () => {};
      export const deleteItemAsync = async () => {};
    `,
  },
});

const {
  DEMO_PORTAL_DEFAULT_ID,
  DEMO_PORTAL_HEIGHT,
  DEMO_PORTAL_MAX_SCROLL,
  DEMO_PORTAL_TARGETS,
  DEMO_PORTAL_WIDTH,
  DemoPortalEngine,
} = await import("../src/lib/mockDemoPortalFrame.ts");
const { isMockServer, mockLink } = await import("../src/lib/mock");
const { useLive, useSettings } = await import("../src/lib/store");

const MOBILE_DEMO_SERVER_URL = "mock://demo";

interface DecodedIndexedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  paletteCount: number;
  pixels: Uint8Array;
  distinctColors: number;
}

function readU32BE(buf: Uint8Array, off: number): number {
  return (((buf[off]! << 24) >>> 0) + (buf[off + 1]! << 16) + (buf[off + 2]! << 8) + buf[off + 3]!) >>> 0;
}

function readAscii(buf: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i += 1) out += String.fromCharCode(buf[i]!);
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function adler32Check(data: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < data.length; i += 1) {
    s1 = (s1 + data[i]!) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

/** Validates RFC 1950 zlib header, stored RFC 1951 deflate blocks, and trailing Adler-32 checksum. */
function inflateStoredZlib(zlibBytes: Uint8Array): Uint8Array {
  assert.ok(zlibBytes.length >= 11, "zlib stream too short");
  assert.equal(((zlibBytes[0]! << 8) | zlibBytes[1]!) % 31, 0, "invalid zlib header FCHECK");
  const blocks: Uint8Array[] = [];
  let pos = 2;
  let total = 0;
  let sawFinal = false;
  while (pos < zlibBytes.length - 4) {
    const hdr = zlibBytes[pos++]!;
    assert.equal(hdr & 0x06, 0, "expected stored deflate block (BTYPE=00)");
    const len = zlibBytes[pos]! | (zlibBytes[pos + 1]! << 8);
    const nlen = zlibBytes[pos + 2]! | (zlibBytes[pos + 3]! << 8);
    assert.equal((len ^ nlen) & 0xffff, 0xffff, "invalid stored block NLEN complement");
    pos += 4;
    blocks.push(zlibBytes.subarray(pos, pos + len));
    pos += len;
    total += len;
    if ((hdr & 0x01) !== 0) {
      sawFinal = true;
      break;
    }
  }
  assert.equal(sawFinal, true, "missing final deflate block");
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.length;
  }
  const expectedAdler = readU32BE(zlibBytes, pos);
  assert.equal(adler32Check(out), expectedAdler, "zlib Adler-32 mismatch");
  return out;
}

function decodePngBase64(b64: string): DecodedIndexedPng {
  const bytes = base64ToBytes(b64);
  assert.ok(bytes.length > 64, `PNG too small (${bytes.length} bytes)`);
  assert.deepEqual(Array.from(bytes.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], "invalid PNG signature");

  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let paletteCount = 0;
  const idatChunks: Uint8Array[] = [];
  let idatTotal = 0;
  let sawIend = false;

  while (off + 12 <= bytes.length) {
    const len = readU32BE(bytes, off);
    const type = readAscii(bytes, off + 4, off + 8);
    const data = bytes.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === "IHDR") {
      width = readU32BE(data, 0);
      height = readU32BE(data, 4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === "PLTE") {
      paletteCount = Math.floor(data.length / 3);
    } else if (type === "IDAT") {
      idatChunks.push(data);
      idatTotal += data.length;
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
  }

  assert.equal(sawIend, true, "PNG missing IEND chunk");
  assert.ok(width > 1 && height > 1, `PNG dimensions must exceed 1x1, got ${width}x${height}`);
  assert.equal(colorType, 3, "expected indexed-palette PNG");
  assert.equal(bitDepth, 8);
  assert.ok(paletteCount >= 8, `expected rich palette, got ${paletteCount}`);

  const mergedIdat = new Uint8Array(idatTotal);
  let iOff = 0;
  for (const chunk of idatChunks) {
    mergedIdat.set(chunk, iOff);
    iOff += chunk.length;
  }
  const inflated = inflateStoredZlib(mergedIdat);
  const stride = width + 1;
  assert.equal(inflated.length, height * stride, "inflated scanline length mismatch");
  const pixels = new Uint8Array(width * height);
  const seen = new Set<number>();
  for (let y = 0; y < height; y += 1) {
    assert.equal(inflated[y * stride], 0, "expected filter type 0");
    for (let x = 0; x < width; x += 1) {
      const idx = inflated[y * stride + 1 + x]!;
      pixels[y * width + x] = idx;
      seen.add(idx);
    }
  }
  return { width, height, bitDepth, colorType, paletteCount, pixels, distinctColors: seen.size };
}

function countDiffPixels(a: Uint8Array, b: Uint8Array): number {
  assert.equal(a.length, b.length);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) diff += 1;
  }
  return diff;
}

describe("T-08-Demo: Pure DemoPortalEngine PNG & Interaction State Machine", () => {
  test("renders non-monochrome 480x300 PNG and updates both state & pixels across tap, toggle, scroll, drag, tabs, and reset", () => {
    const engine = new DemoPortalEngine();
    const item: PortalItem = {
      id: DEMO_PORTAL_DEFAULT_ID,
      hostId: "host-demo",
      kind: "browser",
      title: "本地演示示例页 · 非真实远程流",
      url: "demo://interactive-sandbox/overview",
      canInteract: true,
      width: DEMO_PORTAL_WIDTH,
      height: DEMO_PORTAL_HEIGHT,
      createdAt: 1000,
      updatedAt: 1000,
    };

    const f0 = engine.getCurrentFrame(item);
    assert.equal(f0.width, DEMO_PORTAL_WIDTH);
    assert.equal(f0.height, DEMO_PORTAL_HEIGHT);
    const d0 = decodePngBase64(f0.data);
    assert.equal(d0.width, DEMO_PORTAL_WIDTH);
    assert.equal(d0.height, DEMO_PORTAL_HEIGHT);
    assert.ok(d0.distinctColors >= 8, `first frame must be multi-color, got ${d0.distinctColors}`);

    // 1. Tap "+1 COUNT" button
    const afterInc = engine.applyInput(item, {
      type: "pointer",
      action: "click",
      nx: DEMO_PORTAL_TARGETS.btnIncrement.nx,
      ny: DEMO_PORTAL_TARGETS.btnIncrement.ny,
    });
    assert.equal(afterInc.state.counter, 1);
    assert.equal(afterInc.state.taps, 1);
    const dInc = decodePngBase64(afterInc.frame.data);
    assert.ok(countDiffPixels(d0.pixels, dInc.pixels) > 80, "clicking +1 must visibly redraw frame");

    // 2. Tap Theme Toggle button (huge surface redraw)
    const afterToggle = engine.applyInput(item, {
      type: "pointer",
      action: "click",
      nx: DEMO_PORTAL_TARGETS.btnToggle.nx,
      ny: DEMO_PORTAL_TARGETS.btnToggle.ny,
    });
    assert.equal(afterToggle.state.darkSurface, true);
    const dToggle = decodePngBase64(afterToggle.frame.data);
    assert.ok(countDiffPixels(dInc.pixels, dToggle.pixels) > 30_000, "toggling theme must transform surface pixels");

    // 3. Scroll via wheel
    const afterScroll = engine.applyInput(item, {
      type: "wheel",
      nx: DEMO_PORTAL_TARGETS.listCenter.nx,
      ny: DEMO_PORTAL_TARGETS.listCenter.ny,
      deltaX: 0,
      deltaY: 240,
    });
    assert.ok(afterScroll.state.scrollOffset > 0);
    const dScroll = decodePngBase64(afterScroll.frame.data);
    assert.ok(countDiffPixels(dToggle.pixels, dScroll.pixels) > 100, "scrolling list must visibly move thumb & rows");

    // 3b. Direct pointer drag on listArea without preceding `down` must preserve scrollOffset (no jump to 0)
    const scrollBeforeDirectDrag = afterScroll.state.scrollOffset;
    const afterDirectDragStart = engine.applyInput(item, {
      type: "pointer",
      action: "drag",
      nx: DEMO_PORTAL_TARGETS.listCenter.nx,
      ny: DEMO_PORTAL_TARGETS.listCenter.ny,
    });
    assert.equal(
      afterDirectDragStart.state.scrollOffset,
      scrollBeforeDirectDrag,
      "first drag on listArea without down must anchor to current scrollOffset without resetting to 0",
    );
    const afterDirectDragUp = engine.applyInput(item, {
      type: "pointer",
      action: "drag",
      nx: DEMO_PORTAL_TARGETS.listCenter.nx,
      ny: Math.max(0.35, DEMO_PORTAL_TARGETS.listCenter.ny - 0.16),
    });
    assert.ok(
      afterDirectDragUp.state.scrollOffset > scrollBeforeDirectDrag,
      "subsequent upward drag on listArea must scroll forward relative to anchor",
    );
    engine.applyInput(item, {
      type: "pointer",
      action: "up",
      nx: DEMO_PORTAL_TARGETS.listCenter.nx,
      ny: DEMO_PORTAL_TARGETS.listCenter.ny,
    });

    // 3c. Direct engine ACK and non-visual config return frameChanged=false without bumping seq
    const seqBeforeNoop = engine.getCurrentFrame(item).seq;
    const ackRes = engine.applyInput(item, { type: "ack", seq: seqBeforeNoop });
    assert.equal(ackRes.frameChanged, false);
    assert.equal(ackRes.frame.seq, seqBeforeNoop);
    const cfgNoop = engine.applyInput(item, { type: "config", fps: 20, quality: 75 });
    assert.equal(cfgNoop.frameChanged, false);
    assert.equal(cfgNoop.frame.seq, seqBeforeNoop);

    // 4. Drag slider from left to right
    engine.applyInput(item, {
      type: "pointer",
      action: "down",
      nx: DEMO_PORTAL_TARGETS.sliderTrackLeft.nx,
      ny: DEMO_PORTAL_TARGETS.sliderTrackLeft.ny,
    });
    const afterDrag = engine.applyInput(item, {
      type: "pointer",
      action: "drag",
      nx: DEMO_PORTAL_TARGETS.sliderTrackRight.nx,
      ny: DEMO_PORTAL_TARGETS.sliderTrackRight.ny,
    });
    engine.applyInput(item, {
      type: "pointer",
      action: "up",
      nx: DEMO_PORTAL_TARGETS.sliderTrackRight.nx,
      ny: DEMO_PORTAL_TARGETS.sliderTrackRight.ny,
    });
    assert.ok(afterDrag.state.sliderPct >= 80, `expected sliderPct >= 80 after rightward drag, got ${afterDrag.state.sliderPct}`);
    const dDrag = decodePngBase64(afterDrag.frame.data);
    assert.ok(countDiffPixels(dScroll.pixels, dDrag.pixels) > 100, "dragging slider must move bar & knob");

    // 5. Switch tab to DESKTOP & navigate back
    const afterTab = engine.applyInput(item, {
      type: "pointer",
      action: "click",
      nx: DEMO_PORTAL_TARGETS.tabDesktop.nx,
      ny: DEMO_PORTAL_TARGETS.tabDesktop.ny,
    });
    assert.equal(afterTab.state.tab, "desktop");
    assert.equal(afterTab.itemChanged, true);
    assert.equal(afterTab.frame.canGoBack, true);
    const afterBack = engine.applyInput(item, { type: "navigate", action: "back" });
    assert.equal(afterBack.state.tab, "overview");
    assert.equal(afterBack.frame.canGoForward, true);

    // 6. Type text & backspace
    engine.applyInput(item, { type: "text", text: "TEST" });
    const afterKey = engine.applyInput(item, { type: "key", key: "Backspace" });
    assert.equal(afterKey.state.typedText, "TES");

    // 7. Tap RESET button -> clean reset
    const afterReset = engine.applyInput(item, {
      type: "pointer",
      action: "click",
      nx: DEMO_PORTAL_TARGETS.btnReset.nx,
      ny: DEMO_PORTAL_TARGETS.btnReset.ny,
    });
    assert.equal(afterReset.state.counter, 0);
    assert.equal(afterReset.state.darkSurface, false);
    assert.equal(afterReset.state.scrollOffset, 0);
    assert.equal(afterReset.state.sliderPct, 40);
    assert.equal(afterReset.state.typedText, "");
    const dReset = decodePngBase64(afterReset.frame.data);
    assert.ok(countDiffPixels(dToggle.pixels, dReset.pixels) > 30_000, "reset must restore light surface & clean state");
  });

  test("seeded PBT: random sequences of pointer/wheel/key/navigate inputs always emit valid 480x300 multi-color PNGs", () => {
    const engine = new DemoPortalEngine();
    const item: PortalItem = {
      id: "ptl-pbt",
      hostId: "host-demo",
      kind: "browser",
      title: "本地演示",
      url: "demo://interactive-sandbox/overview",
      canInteract: true,
      width: DEMO_PORTAL_WIDTH,
      height: DEMO_PORTAL_HEIGHT,
      createdAt: 1000,
      updatedAt: 1000,
    };

    assertProperty(
      makeGen((rng) =>
        roseLeaf({
          kind: rng.int(0, 4),
          nx: rng.int(0, 100) / 100,
          ny: rng.int(0, 100) / 100,
          dy: rng.int(-300, 300),
        }),
      ),
      ({ kind, nx, ny, dy }) => {
        const res =
          kind === 0
            ? engine.applyInput(item, { type: "pointer", action: "click", nx, ny })
            : kind === 1
              ? engine.applyInput(item, { type: "pointer", action: "move", nx, ny })
              : kind === 2
                ? engine.applyInput(item, { type: "wheel", nx, ny, deltaX: 0, deltaY: dy })
                : kind === 3
                  ? engine.applyInput(item, { type: "pointer", action: "drag", nx, ny })
                  : engine.applyInput(item, { type: "key", key: dy >= 0 ? "ArrowDown" : "ArrowUp" });

        const decoded = decodePngBase64(res.frame.data);
        assert.equal(decoded.width, DEMO_PORTAL_WIDTH);
        assert.equal(decoded.height, DEMO_PORTAL_HEIGHT);
        assert.ok(decoded.distinctColors >= 6);
        assert.ok(res.state.scrollOffset >= 0 && res.state.scrollOffset <= DEMO_PORTAL_MAX_SCROLL);
        assert.ok(res.state.sliderPct >= 0 && res.state.sliderPct <= 100);
        assert.ok(res.state.cursorX >= 0 && res.state.cursorX <= 1);
        assert.ok(res.state.cursorY >= 0 && res.state.cursorY <= 1);
      },
      { runs: 25, seed: 20261230 },
    );
  });
});

describe("T-08-Demo: Mobile mock.ts Portal RPC + Stream Parity & Honest Demo Identity", () => {
  test("removes fake 38ms RTT and fake OAuth page, keeps RPC & stream frames byte-identical, and supports live window switching", async () => {
    assert.equal(isMockServer(MOBILE_DEMO_SERVER_URL), true);
    useSettings.setState({ hydrated: true, server: MOBILE_DEMO_SERVER_URL, deviceId: "dev_this_phone" });
    useLive.getState().reset();
    const mock = mockLink();
    try {
      // Wait for mock boot timeout (350ms)
      await new Promise((r) => setTimeout(r, 420));

      // 1. Zero fake hardcoded 38ms RTT before & after ping()
      assert.equal(useLive.getState().rttMs, null, "demo mode must not fabricate 38ms relay RTT");
      mock.ping();
      assert.equal(useLive.getState().rttMs, null, "demo mode ping() must not fabricate random 30-50ms RTT");

      const host = Object.values(useLive.getState().devices).find((d) => d.kind === "host");
      assert.ok(host, "expected demo host");
      const DEMO_RPC_TIMEOUT_MS = 5_000;
      const callRpc = <T,>(method: Parameters<typeof mock.call>[1], params: unknown): Promise<T> =>
        mock.call(host.id, method, params, DEMO_RPC_TIMEOUT_MS) as Promise<T>;

      // 2. portal.list returns honest demo item & simulated windows with zero OAuth residue
      const listed = await callRpc<{
        items: PortalItem[];
        windows?: RemoteWindowInfo[];
      }>("portal.list", { includeWindows: true });
      assert.ok(listed.items.length >= 1);
      const primary = listed.items[0]!;
      assert.equal(primary.id, DEMO_PORTAL_DEFAULT_ID);
      assert.doesNotMatch(`${primary.title} ${primary.subtitle ?? ""} ${primary.url ?? ""}`, /oauth|github|127\.0\.0\.1:8787/i);
      assert.match(primary.title, /本地演示/);
      assert.equal(primary.width, DEMO_PORTAL_WIDTH);
      assert.equal(primary.height, DEMO_PORTAL_HEIGHT);
      assert.equal(primary.transportHint, undefined, "demo portal must not pretend to be P2P");
      assert.ok((listed.windows?.length ?? 0) >= 2, "expected multiple simulated windows for switching");

      // 3. Subscribe stream + query RPC portal.frame -> byte-identical real 480x300 PNG
      const streamFrames: PortalFramePayload[] = [];
      const streamEvents: PortalStreamEvent[] = [];
      const unsub = mock.subscribe(host.id, "portal", { portalId: primary.id }, (ev: PortalStreamEvent) => {
        streamEvents.push(ev);
        if (ev.kind === "portal_frame") {
          streamFrames.push(ev);
        }
      });
      try {
        assert.equal(streamFrames.length, 1, "subscribing must push initial demo frame");
        assert.ok(
          streamEvents.some((e) => e.kind === "portal_heartbeat"),
          "subscribing must push portal_heartbeat to avoid false freeze-watch banner",
        );
        const rpc0 = await callRpc<{
          frame: PortalFramePayload | null;
        }>("portal.frame", { portalId: primary.id });
        assert.ok(rpc0.frame);
        assert.equal(rpc0.frame.data, streamFrames[0]!.data, "RPC and stream initial PNG must be byte-identical");
        assert.equal(rpc0.frame.seq, streamFrames[0]!.seq);
        const decoded0 = decodePngBase64(rpc0.frame.data);
        assert.equal(decoded0.width, DEMO_PORTAL_WIDTH);
        assert.equal(decoded0.height, DEMO_PORTAL_HEIGHT);
        assert.ok(decoded0.distinctColors >= 8);

        // 4. Send click (+1), wheel scroll, drag slider, tab switch, reset via portal.input -> stream pushes & RPC matches
        await callRpc("portal.input", {
          portalId: primary.id,
          input: {
            type: "pointer",
            action: "click",
            nx: DEMO_PORTAL_TARGETS.btnIncrement.nx,
            ny: DEMO_PORTAL_TARGETS.btnIncrement.ny,
          },
        });
        assert.equal(streamFrames.length, 2, "portal.input click must push fresh frame over stream");
        const rpc1 = await callRpc<{
          frame: PortalFramePayload | null;
        }>("portal.frame", { portalId: primary.id });
        assert.equal(rpc1.frame?.data, streamFrames[1]!.data, "RPC and stream must stay byte-identical after click");
        assert.notEqual(streamFrames[1]!.data, streamFrames[0]!.data, "click must visibly change PNG frame");

        await callRpc("portal.input", {
          portalId: primary.id,
          input: {
            type: "wheel",
            nx: DEMO_PORTAL_TARGETS.listCenter.nx,
            ny: DEMO_PORTAL_TARGETS.listCenter.ny,
            deltaX: 0,
            deltaY: 180,
          },
        });
        assert.equal(streamFrames.length, 3);
        assert.notEqual(streamFrames[2]!.data, streamFrames[1]!.data, "scroll must visibly change PNG frame");

        await callRpc("portal.input", {
          portalId: primary.id,
          input: {
            type: "pointer",
            action: "click",
            nx: DEMO_PORTAL_TARGETS.tabBoard.nx,
            ny: DEMO_PORTAL_TARGETS.tabBoard.ny,
          },
        });
        assert.equal(streamFrames.length, 4);
        assert.ok(
          streamEvents.some((e) => e.kind === "portal_event" && e.action === "updated" && e.item.url?.includes("/board")),
          "tab switch must emit updated portal URL",
        );

        await callRpc("portal.input", {
          portalId: primary.id,
          input: {
            type: "pointer",
            action: "click",
            nx: DEMO_PORTAL_TARGETS.btnReset.nx,
            ny: DEMO_PORTAL_TARGETS.btnReset.ny,
          },
        });
        assert.equal(streamFrames.length, 5);
        const rpcAfterReset = await callRpc<{
          frame: PortalFramePayload | null;
        }>("portal.frame", { portalId: primary.id });
        assert.equal(rpcAfterReset.frame?.data, streamFrames[4]!.data);
        assert.match(rpcAfterReset.frame?.url ?? "", /\/overview$/);

        // 4b. Regression: frame ACK and non-visual config (viewerLog / viewerHidden / fps) must NOT
        // re-encode PNG, bump seq, or broadcast a new frame (prevents infinite frame -> ack -> frame loop)
        const seqBeforeAck = rpcAfterReset.frame!.seq;
        const countBeforeAck = streamFrames.length;
        await callRpc("portal.input", {
          portalId: primary.id,
          input: { type: "ack", seq: seqBeforeAck },
        });
        await callRpc("portal.input", {
          portalId: primary.id,
          input: { type: "config", viewerLog: "frame_rendered", viewerHidden: false, fps: 20, quality: 72 },
        });
        await callRpc("portal.input", {
          portalId: primary.id,
          input: { type: "config", showCursor: true },
        });
        assert.equal(streamFrames.length, countBeforeAck, "ack and non-visual config must push 0 frames");
        const rpcAfterAck = await callRpc<{ frame: PortalFramePayload | null }>("portal.frame", {
          portalId: primary.id,
        });
        assert.equal(rpcAfterAck.frame?.seq, seqBeforeAck, "ack and non-visual config must not increment seq");

        // Explicit keyframe config still forces 1 fresh frame
        await callRpc("portal.input", {
          portalId: primary.id,
          input: { type: "config", keyframe: true },
        });
        assert.equal(streamFrames.length, countBeforeAck + 1, "explicit keyframe config must push 1 fresh frame");
        assert.ok(streamFrames[streamFrames.length - 1]!.seq > seqBeforeAck);
      } finally {
        unsub();
      }

      // 5. Open a simulated desktop window & verify distinct 480x300 interactive PNG + close cleanup
      const opened = await callRpc<{ item: PortalItem }>("portal.open", {
        kind: "window",
        windowId: "screen:0",
      });
      assert.equal(opened.item.kind, "window");
      assert.match(opened.item.title, /本地模拟/);
      const winFrame = await callRpc<{
        frame: PortalFramePayload | null;
      }>("portal.frame", { portalId: opened.item.id });
      assert.ok(winFrame.frame);
      const winDecoded = decodePngBase64(winFrame.frame.data);
      assert.equal(winDecoded.width, DEMO_PORTAL_WIDTH);
      assert.equal(winDecoded.height, DEMO_PORTAL_HEIGHT);
      assert.ok(winDecoded.distinctColors >= 8);

      await callRpc("portal.close", { portalId: opened.item.id });
      const closedFrame = await callRpc<{
        frame: PortalFramePayload | null;
      }>("portal.frame", { portalId: opened.item.id });
      assert.equal(closedFrame.frame, null);
    } finally {
      mock.close();
    }
  });
});
