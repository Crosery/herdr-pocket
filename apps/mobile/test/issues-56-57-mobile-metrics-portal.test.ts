import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

function toBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
}

const nodeModule = "node:module";
const { registerHooks } = await import(nodeModule);

const protocolUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const hooks = registerHooks({
  resolve(id: string, ctx: { parentURL?: string }, next: (id: string, ctx: object) => { url: string }) {
    if (id === "@herdr-pocket/protocol") return next(protocolUrl, ctx);
    if (id.startsWith("./") && ctx.parentURL?.includes("/mobile/src/lib/") && !id.endsWith(".ts")) {
      return next(id + ".ts", ctx);
    }
    return next(id, ctx);
  },
});

const {
  DIRECT_FROM_HOST,
  DirectCipher,
  encodeBinaryPortalStreamFrame,
} = await import("@herdr-pocket/protocol");
const {
  DIRECT_REMOTE_DESKTOP_WINDOW_ID,
  HOST_METRICS_POLL_INTERVAL_MS,
  HostMetricsRequestFence,
  LEGACY_HOST_METRICS_NOTICE,
  buildDirectRemoteDesktopOpenParams,
  evaluateMetricSeverity,
  formatBytesCompact,
  formatBytesPairCompact,
  formatMetricsSummaryLine,
  formatUptimeCompact,
  isUnsupportedMetricsError,
  resolveActiveMetricsSheetHost,
  shouldPollHostMetrics,
} = await import("../src/lib/hostMetricsFormat.ts");
const {
  PORTAL_LONG_PRESS_DRAG_MS,
  PORTAL_ZOOM_MAX,
  PORTAL_ZOOM_MIN,
  PortalGestureClassifier,
  clampPortalViewport,
  computeLandscapeStageGeometry,
  mapTouchToLogicalStage,
  measurePortalFrameBytes,
  resolveMobilePortalFrameUri,
} = await import("../src/lib/portalGestures.ts");
const { DirectLink } = await import("../src/lib/direct.ts");
hooks.deregister();

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

describe("Issue #57: Mobile hostMetricsFormat parity", () => {
  test("formats metrics summary, bytes, uptime, severity, legacy errors, and polling eligibility", () => {
    const sample = {
      sampledAt: 1_797_220_000_000,
      uptimeSec: 86_400 + 3 * 3_600,
      cpu: { cores: 12, model: "Apple M3 Pro", usagePct: 24, loadAvg: [1.8, 1.5, 1.2] as [number, number, number] },
      memory: {
        totalBytes: 36 * GIB,
        usedBytes: 18 * GIB,
        availableBytes: 18 * GIB,
        swapTotalBytes: 2 * GIB,
        swapUsedBytes: 256 * MIB,
      },
      disks: [{ mount: "/", totalBytes: 1000 * GIB, usedBytes: 620 * GIB, availableBytes: 380 * GIB, usagePct: 62 }],
      temperatures: [{ label: "CPU", celsius: 52 }],
      gpus: [{ name: "Apple M3 Pro GPU", usagePct: 20, temperatureC: 48 }],
      batteryPct: 84,
      thermalState: "nominal",
    };

    assert.equal(formatBytesCompact(512 * MIB), "512 MB");
    assert.equal(formatBytesPairCompact(18 * GIB, 36 * GIB), "18.0/36 GB");
    assert.equal(formatUptimeCompact(sample.uptimeSec), "1d 3h");
    assert.equal(formatMetricsSummaryLine(sample), "CPU 24% · 内存 18.0/36 GB · 磁盘 62% · 52°C");
    assert.equal(evaluateMetricSeverity(sample), "normal");
    assert.equal(evaluateMetricSeverity({ ...sample, cpu: { ...sample.cpu, usagePct: 87 } }), "hot");
    assert.equal(evaluateMetricSeverity({ ...sample, temperatures: [{ label: "CPU", celsius: 82 }] }), "hot");
    assert.equal(evaluateMetricSeverity({ ...sample, disks: [{ ...sample.disks[0]!, usagePct: 85 }] }), "warn");

    assert.equal(isUnsupportedMetricsError({ code: "unsupported", message: "unknown method host.metrics" }), true);
    assert.equal(isUnsupportedMetricsError({ code: "offline", message: "device not found" }), false);
    assert.equal(HOST_METRICS_POLL_INTERVAL_MS, 2_500);
    assert.equal(LEGACY_HOST_METRICS_NOTICE, "主机版本较旧，升级 hostd 后可查看实时硬件状态");
    assert.equal(shouldPollHostMetrics({ visible: true, hostOnline: true, unsupported: false }), true);
    assert.equal(shouldPollHostMetrics({ visible: false, hostOnline: true, unsupported: false }), false);
    assert.deepEqual(buildDirectRemoteDesktopOpenParams({ id: "dev_macbook", name: "我的 MacBook" }), {
      kind: "window",
      windowId: DIRECT_REMOTE_DESKTOP_WINDOW_ID,
      title: "我的 MacBook · 主屏幕",
    });
  });
});

describe("Issue #56: Mobile binaryFrames decoding & DirectLink LAN WS PKF1 delivery", () => {
  test("resolveMobilePortalFrameUri handles rawBytes, legacy base64 data, and empty frames safely", () => {
    const raw = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const binUri = resolveMobilePortalFrameUri({ mime: "image/jpeg", data: "", rawBytes: raw });
    assert.equal(binUri, `data:image/jpeg;base64,${toBase64(raw)}`);
    assert.equal(measurePortalFrameBytes({ rawBytes: raw, data: "" }), raw.byteLength);

    const b64Uri = resolveMobilePortalFrameUri({ mime: "image/png", data: "iVBORw0KGgo=" });
    assert.equal(b64Uri, "data:image/png;base64,iVBORw0KGgo=");
    assert.equal(measurePortalFrameBytes({ data: "iVBORw0KGgo=" }), 9);

    assert.equal(resolveMobilePortalFrameUri({ mime: "image/jpeg", data: "" }), null);
    assert.equal(resolveMobilePortalFrameUri(null), null);
  });

  test("DirectLink LAN WebSocket decodes encrypted PKF1 binary portal frames into rawBytes and requests binaryFrames", async () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => (i + 7) & 0xff);
    const aead = {
      seal: (k: Uint8Array, n: Uint8Array, p: Uint8Array) => chacha20poly1305(k, n).encrypt(p),
      open: (k: Uint8Array, n: Uint8Array, s: Uint8Array) => {
        try {
          return chacha20poly1305(k, n).decrypt(s);
        } catch {
          return null;
        }
      },
    };
    const hostCipher = new DirectCipher(aead, key, DIRECT_FROM_HOST);
    const sentFrames: unknown[] = [];
    const receivedStreams: Array<{ type: string; id?: string; event?: any }> = [];
    const prevWs = globalThis.WebSocket;
    let activeSocket: FakeWs | null = null;

    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string) {
        activeSocket = this;
      }
      send(buf: ArrayBuffer) {
        const plain = hostCipher.open(new Uint8Array(buf));
        if (plain) sentFrames.push(JSON.parse(plain));
      }
      close() {
        this.readyState = 3;
      }
    }

    Object.assign(globalThis, { WebSocket: FakeWs });
    try {
      const openPromise = DirectLink.open(
        "host-lan",
        {
          key: toBase64(key),
          port: 7421,
          addrs: ["192.0.2.10"],
          ticket: "t1",
          expiresAt: Date.now() + 60_000,
        },
        {
          onStream: (f) => receivedStreams.push(f),
          onClose: () => {},
        },
      );
      assert.ok(activeSocket, "expected FakeWs instance");
      const sock = activeSocket as FakeWs;
      sock.onmessage?.({ data: hostCipher.seal(JSON.stringify({ type: "welcome", device: "host-lan" })) });
      const link = await openPromise;
      try {
        assert.equal(link.subscribe("sub-1", "portal", { portalId: "p1", fps: 60 }), true);
        const subFrame = sentFrames.find((f: any) => f?.type === "stream_subscribe") as
          | { params?: { binaryFrames?: boolean } }
          | undefined;
        assert.equal(subFrame?.params?.binaryFrames, true, "DirectLink LAN WS must request binaryFrames");

        const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0x11, 0x22, 0x33, 0xff, 0xd9]);
        const pkt = encodeBinaryPortalStreamFrame(
          "sub-1",
          { portalId: "p1", seq: 42, mime: "image/jpeg", width: 1280, height: 720, at: 12345 },
          jpegBytes,
        );
        sock.onmessage?.({ data: hostCipher.sealBytes(pkt) });

        assert.equal(receivedStreams.length, 1);
        const ev = receivedStreams[0]!.event;
        assert.equal(ev.kind, "portal_frame");
        assert.equal(ev.portalId, "p1");
        assert.equal(ev.seq, 42);
        assert.equal(ev.data, "");
        assert.deepEqual(Array.from(ev.rawBytes as Uint8Array), Array.from(jpegBytes));
        assert.equal(
          resolveMobilePortalFrameUri(ev),
          `data:image/jpeg;base64,${toBase64(jpegBytes)}`,
        );
      } finally {
        link.close();
      }
    } finally {
      Object.assign(globalThis, { WebSocket: prevWs });
    }
  });
});

describe("Issue #56: Mobile remote desktop gestures & landscape rotation math", () => {
  test("clampPortalViewport enforces [1.0, 4.0] zoom bounds and bounded pan", () => {
    assert.deepEqual(clampPortalViewport({ zoom: 0.4, panX: 120, panY: -90 }, 400, 300), {
      zoom: PORTAL_ZOOM_MIN,
      panX: 0,
      panY: 0,
    });
    assert.deepEqual(clampPortalViewport({ zoom: 7.5, panX: 9999, panY: -9999 }, 400, 300), {
      zoom: PORTAL_ZOOM_MAX,
      panX: 600,
      panY: -450,
    });
  });

  test("computeLandscapeStageGeometry & mapTouchToLogicalStage rotate portrait screens 90deg accurately", () => {
    const geom = computeLandscapeStageGeometry({ containerW: 390, containerH: 844, rotatedLandscape: true });
    assert.deepEqual(geom, { width: 844, height: 390, rotateDeg: 90 });

    // Top-right of portrait screen maps to top-left (0, 0) of 90deg CW landscape frame
    assert.deepEqual(
      mapTouchToLogicalStage({ x: 390, y: 0, containerW: 390, containerH: 844, rotateDeg: 90 }),
      { x: 0, y: 0 },
    );
    // Bottom-left of portrait screen maps to bottom-right (844, 390)
    assert.deepEqual(
      mapTouchToLogicalStage({ x: 0, y: 844, containerW: 390, containerH: 844, rotateDeg: 90 }),
      { x: 844, y: 390 },
    );
  });

  test("two-finger pinch-zoom (1.0x..4.0x) and two-finger pan update viewport smoothly", () => {
    const g = new PortalGestureClassifier();
    g.setStageSize(400, 300);
    g.begin(
      [
        { id: 1, x: 150, y: 150 },
        { id: 2, x: 250, y: 150 },
      ],
      1_000,
    );
    // Double spread (100px -> 200px) => 2.0x zoom
    const zoomed = g.move(
      [
        { id: 1, x: 100, y: 150 },
        { id: 2, x: 300, y: 150 },
      ],
      1_050,
    );
    assert.equal(zoomed.kind, "viewport");
    if (zoomed.kind === "viewport") {
      assert.equal(zoomed.viewport.zoom, 2);
    }

    // Massive spread (100px -> 900px) clamps strictly at 4.0x
    const maxZoomed = g.move(
      [
        { id: 1, x: -250, y: 150 },
        { id: 2, x: 650, y: 150 },
      ],
      1_080,
    );
    assert.equal(maxZoomed.kind, "viewport");
    if (maxZoomed.kind === "viewport") {
      assert.equal(maxZoomed.viewport.zoom, PORTAL_ZOOM_MAX);
    }
    assert.equal(g.end(1_120).kind, "none");

    // Now zoomed in, two-finger horizontal pan pans viewport without changing zoom
    g.setViewport({ zoom: 2, panX: 0, panY: 0 });
    g.begin(
      [
        { id: 1, x: 150, y: 150 },
        { id: 2, x: 250, y: 150 },
      ],
      2_000,
    );
    const panned = g.move(
      [
        { id: 1, x: 190, y: 150 },
        { id: 2, x: 290, y: 150 },
      ],
      2_040,
    );
    assert.equal(panned.kind, "viewport");
    if (panned.kind === "viewport") {
      assert.equal(panned.viewport.zoom, 2);
      assert.equal(panned.viewport.panX, 40);
    }
  });

  test("two-finger parallel vertical drag emits wheel scroll events when pinch delta is tiny", () => {
    const g = new PortalGestureClassifier();
    g.setStageSize(400, 300);
    g.begin(
      [
        { id: 1, x: 160, y: 200 },
        { id: 2, x: 240, y: 200 },
      ],
      1_000,
    );
    // Both fingers swipe UP together by 20px, distance stays constant (80px)
    const up = g.move(
      [
        { id: 1, x: 160, y: 180 },
        { id: 2, x: 240, y: 180 },
      ],
      1_030,
    );
    assert.equal(up.kind, "wheel");
    if (up.kind === "wheel") {
      assert.ok(up.deltaY > 0, "swiping fingers up scrolls content down (+deltaY)");
    }
    assert.equal(g.getViewport().zoom, 1, "scroll must not trigger zoom");

    // Reversing direction swipes down -> negative deltaY
    const down = g.move(
      [
        { id: 1, x: 160, y: 210 },
        { id: 2, x: 240, y: 210 },
      ],
      1_060,
    );
    assert.equal(down.kind, "wheel");
    if (down.kind === "wheel") {
      assert.ok(down.deltaY < 0, "swiping fingers down scrolls content up (-deltaY)");
    }
    assert.equal(g.end(1_100).kind, "none");
  });

  test("two-finger quick tap classifies as right-click", () => {
    const g = new PortalGestureClassifier();
    g.setStageSize(400, 300);
    g.begin(
      [
        { id: 1, x: 180, y: 140 },
        { id: 2, x: 220, y: 160 },
      ],
      1_000,
    );
    const tap = g.end(1_120);
    assert.deepEqual(tap, { kind: "right_click", x: 200, y: 150 });
  });

  test("single-finger long-press (~350ms) + drag emits drag_start -> drag_move -> drag_end automatically", () => {
    const g = new PortalGestureClassifier();
    g.setStageSize(400, 300);
    g.begin([{ id: 1, x: 120, y: 100 }], 1_000);

    // Before 350ms -> not dragging yet
    assert.equal(g.checkLongPress(1_000 + PORTAL_LONG_PRESS_DRAG_MS - 1).kind, "none");
    assert.equal(g.isLongPressDragging(), false);

    // At 350ms -> enters drag mode automatically
    const started = g.checkLongPress(1_000 + PORTAL_LONG_PRESS_DRAG_MS);
    assert.deepEqual(started, { kind: "drag_start", x: 120, y: 100 });
    assert.equal(g.isLongPressDragging(), true);

    // Moving finger sends drag_move
    const moved = g.move([{ id: 1, x: 180, y: 145 }], 1_420);
    assert.deepEqual(moved, { kind: "drag_move", x: 180, y: 145, dx: 60, dy: 45 });

    // Releasing sends drag_end
    const ended = g.end(1_500);
    assert.deepEqual(ended, { kind: "drag_end", x: 180, y: 145 });
    assert.equal(g.isLongPressDragging(), false);

    // Moving past slop before 350ms cancels long-press cleanly
    g.begin([{ id: 1, x: 100, y: 100 }], 2_000);
    const moveRes = g.move([{ id: 1, x: 130, y: 100 }], 2_050);
    assert.equal(moveRes.kind, "move");
    assert.equal(g.checkLongPress(2_500).kind, "none");
    assert.equal(g.end(2_520).kind, "none");
  });

  test("adversarial rapid gesture storm keeps viewport bounded with zero NaN/Infinity", () => {
    const g = new PortalGestureClassifier();
    g.setStageSize(390, 844);
    let t = 1_000;
    for (let i = 0; i < 200; i += 1) {
      t += 15;
      g.begin(
        [
          { id: 1, x: 50 + (i % 90), y: 100 + (i % 120) },
          { id: 2, x: 200 + (i % 70), y: 100 + (i % 120) },
        ],
        t,
      );
      g.move(
        [
          { id: 1, x: 10 + (i % 150), y: 60 + ((i * 7) % 200) },
          { id: 2, x: 350 - (i % 80), y: 60 + ((i * 7) % 200) },
        ],
        t + 10,
      );
      g.end(t + 20);
      const vp = g.getViewport();
      assert.ok(Number.isFinite(vp.zoom) && vp.zoom >= PORTAL_ZOOM_MIN && vp.zoom <= PORTAL_ZOOM_MAX);
      assert.ok(Number.isFinite(vp.panX) && Number.isFinite(vp.panY));
    }
  });
});

describe("Issues #56 & #57: Mobile UI & contract guardrails", () => {
  test("mobile devices, HostMetricsSheet, and MobilePortalModal wire all requirements with zero emojis", () => {
    const devicesSrc = readFileSync(new URL("../src/app/(tabs)/devices.tsx", import.meta.url), "utf8");
    const sheetSrc = readFileSync(new URL("../src/components/HostMetricsSheet.tsx", import.meta.url), "utf8");
    const portalSrc = readFileSync(new URL("../src/components/MobilePortalModal.tsx", import.meta.url), "utf8");
    const mockSrc = readFileSync(new URL("../src/lib/mock.ts", import.meta.url), "utf8");

    for (const [name, src] of [
      ["devices.tsx", devicesSrc],
      ["HostMetricsSheet.tsx", sheetSrc],
      ["MobilePortalModal.tsx", portalSrc],
    ] as const) {
      assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(src), false, `${name} must contain zero emojis`);
    }

    // Mobile devices tab wiring
    assert.match(devicesSrc, /useIsFocused/);
    assert.match(devicesSrc, /AppState/);
    assert.match(devicesSrc, /HostMetricsSheet/);
    assert.match(devicesSrc, /MobilePortalModal/);
    assert.match(devicesSrc, /远程桌面/);
    assert.match(devicesSrc, /实时硬件/);
    assert.match(devicesSrc, /autoOpenScreen/);
    assert.match(devicesSrc, /运行 hrp up/);
    assert.match(devicesSrc, /computeV3TabBarMetrics\(insets\.bottom\)\.scrollBottomPadding \+ space\.lg/);

    // HostMetricsSheet & devices.tsx generation-fenced polling & legacy fallback
    assert.match(devicesSrc, /HostMetricsRequestFence/);
    assert.match(devicesSrc, /metricsFenceRef\.current\.isCurrent\(token,/);
    assert.match(devicesSrc, /metricsFenceRef\.current\.finish\(token\)/);
    assert.match(sheetSrc, /HostMetricsRequestFence/);
    assert.match(sheetSrc, /resolveActiveMetricsSheetHost/);
    assert.match(sheetSrc, /fence\.bump\(hostRef\.current\.id\)/);
    assert.match(sheetSrc, /fenceRef\.current\.isCurrent\(token,/);
    assert.match(sheetSrc, /fenceRef\.current\.finish\(token\)/);

    // Explicit host removal (device_removed) must return null without reusing stale prop or switching hosts
    const hA = {
      id: "host-a",
      name: "Mac A",
      kind: "host" as const,
      online: true,
      version: "0.3.26",
      createdAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_000_000,
    };
    const hB = {
      id: "host-b",
      name: "Mac B",
      kind: "host" as const,
      online: true,
      version: "0.3.26",
      createdAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_000_000,
    };
    assert.deepEqual(resolveActiveMetricsSheetHost(hA, { "host-a": hA, "host-b": hB }, [hA, hB], ""), {
      activeHost: hA,
      removedExplicitHost: false,
    });
    assert.deepEqual(resolveActiveMetricsSheetHost(hA, { "host-b": hB }, [hB], ""), {
      activeHost: null,
      removedExplicitHost: true,
    });
    assert.deepEqual(resolveActiveMetricsSheetHost(null, { "host-b": hB }, [hB], ""), {
      activeHost: hB,
      removedExplicitHost: false,
    });

    // Delayed method_not_found after explicit removal + same-ID same-version return must NEVER poison unsupported or suppress fresh reads
    const rmFence = new HostMetricsRequestFence();
    rmFence.reconcile([hA, hB]);
    const staleBeforeRemove = rmFence.begin(hA.id, `${hA.id}:${hA.version}`);
    assert.ok(staleBeforeRemove);
    assert.deepEqual(rmFence.reconcile([hB]), [hA.id]);
    assert.equal(rmFence.isCurrent(staleBeforeRemove, null), false);
    assert.equal(rmFence.finish(staleBeforeRemove), false);
    // Same-ID same-version returns later
    assert.deepEqual(rmFence.reconcile([hA, hB]), []);
    const freshAfterReturn = rmFence.begin(hA.id, `${hA.id}:${hA.version}`);
    assert.ok(freshAfterReturn, "same-ID same-version return after removal must allow fresh poll immediately");
    assert.equal(rmFence.isCurrent(staleBeforeRemove, hA), false, "delayed method_not_found must not poison returned host");
    assert.equal(rmFence.isCurrent(freshAfterReturn, hA), true);
    assert.equal(rmFence.finish(freshAfterReturn), true);
    assert.match(sheetSrc, /HOST_METRICS_POLL_INTERVAL_MS/);
    assert.match(sheetSrc, /LEGACY_HOST_METRICS_NOTICE/);
    assert.match(sheetSrc, /shouldPollHostMetrics/);
    assert.match(sheetSrc, /AppState/);

    // Behavioral parity for Mobile HostMetricsRequestFence (offline -> reconnect new version -> late 99% ignored)
    const fence = new HostMetricsRequestFence();
    const hOld = { id: "m-host", online: true, version: "0.3.25" };
    fence.reconcile([hOld]);
    const stale = fence.begin("m-host", "m-host:0.3.25");
    assert.ok(stale);
    assert.deepEqual(fence.reconcile([{ id: "m-host", online: false, version: "0.3.25" }]), ["m-host"]);
    const hNew = { id: "m-host", online: true, version: "0.3.26" };
    assert.deepEqual(fence.reconcile([hNew]), ["m-host"]);
    const current = fence.begin("m-host", "m-host:0.3.26");
    assert.ok(current);
    assert.equal(fence.isCurrent(stale, hNew), false);
    assert.equal(fence.finish(stale), false);
    assert.equal(fence.isCurrent(current, hNew), true);
    assert.equal(fence.finish(current), true);

    // MobilePortalModal binaryFrames, fullscreen landscape, gestures & floating shortcut bar
    assert.match(portalSrc, /binaryFrames:\s*true/);
    assert.match(portalSrc, /resolveMobilePortalFrameUri/);
    assert.match(portalSrc, /PortalGestureClassifier/);
    assert.match(portalSrc, /onPanResponderStart:\s*\(evt\)\s*=>/);
    assert.match(portalSrc, /if\s*\(gestureClassifierRef\.current\.getTwoFingerMode\(\)\s*!==\s*null\)\s*return;/);
    assert.match(portalSrc, /landscapeRotated/);

    // Staggered second-finger regression: 1st finger grant -> +16ms 2nd finger start (no MOVE) -> right click & zero long-press drag
    const gStagger = new PortalGestureClassifier();
    gStagger.setStageSize(360, 240);
    assert.equal(gStagger.begin([{ x: 100, y: 120 }], 1000).kind, "none");
    assert.equal(gStagger.getTwoFingerMode(), null);
    assert.equal(gStagger.begin([{ x: 100, y: 120 }, { x: 160, y: 120 }], 1016).kind, "none");
    assert.equal(gStagger.getTwoFingerMode(), "undecided");
    const rightTap = gStagger.end(1080);
    assert.equal(rightTap.kind, "right_click");

    // Staggered second finger held 400ms still without MOVE -> checkLongPress is a no-op and release sends nothing
    const gHold = new PortalGestureClassifier();
    gHold.setStageSize(360, 240);
    gHold.begin([{ x: 100, y: 120 }], 2000);
    gHold.begin([{ x: 100, y: 120 }, { x: 160, y: 120 }], 2016);
    assert.equal(gHold.checkLongPress(2416).kind, "none");
    assert.equal(gHold.end(2416).kind, "none");

    // Active single-finger long-press drag followed by staggered 2nd finger -> emits drag_end to release left button
    const gDragRelease = new PortalGestureClassifier();
    gDragRelease.setStageSize(360, 240);
    gDragRelease.begin([{ x: 120, y: 120 }], 3000);
    assert.equal(gDragRelease.checkLongPress(3400).kind, "drag_start");
    assert.equal(gDragRelease.begin([{ x: 120, y: 120 }, { x: 180, y: 120 }], 3450).kind, "drag_end");
    assert.match(portalSrc, /Ctrl\+C/);
    assert.match(portalSrc, /Cmd\+Tab/);
    assert.match(portalSrc, /Alt\+Tab/);
    assert.match(portalSrc, /退出全屏/);

    // Mobile mock supports host.metrics
    assert.match(mockSrc, /case "host\.metrics":/);
  });
});
