import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { PortalManager } from "../src/portal/index.ts";
import {
  CdpSession,
  shouldFilterBackingSurfaceEchoFrame,
} from "../src/portal/cdpBrowser.ts";
import type { CaptureWindowResult } from "../src/portal/osCapture.ts";
import type { Agent, PortalFramePayload } from "@herdr-pocket/protocol";

const HOSTD_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const readHostd = (rel: string) => readFileSync(resolve(HOSTD_ROOT, rel), "utf8");

function makeFakeAgent(key = "h1/hc:a1"): Agent {
  return {
    key,
    deviceId: "h1",
    id: "a1",
    name: "a1",
    harness: "claude",
    status: "working",
    cwd: "/tmp",
    updatedAt: Date.now(),
  } as unknown as Agent;
}

function makePortalDeps(overrides: Partial<ConstructorParameters<typeof PortalManager>[0]> = {}) {
  return {
    hostId: () => "h1",
    getAgents: () => [makeFakeAgent()],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({ roots: ["/tmp"] }) as never,
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false,
    onPortalEvent: () => {},
    ...overrides,
  };
}

describe("Bug #10 regression (hostd): EGO/AI browser window & frame sizing stays strictly stable across small-window, expanded, and enlarged modes", () => {
  test("macOS ScreenCaptureKit helper sets scalesToFit=true, resolves true display scaleFactor, queries live window bounds, and discards mismatched buffers on reconfiguration", () => {
    const osCaptureSrc = readHostd("src/portal/osCapture.ts");
    const swiftStart = osCaptureSrc.indexOf("const MAC_SWIFT_SRC =");
    assert.ok(swiftStart >= 0, "expected MAC_SWIFT_SRC in osCapture.ts");
    const swiftEnd = osCaptureSrc.indexOf("`;", swiftStart);
    const swiftSrc = osCaptureSrc.slice(swiftStart, swiftEnd);

    // 1. Independent window capture MUST set cfg.scalesToFit = true so windows smaller than maxDim
    //    never shrink inside black borders when expanding/maximizing (e.g. 960 -> 1440 -> 1600 -> 2240).
    assert.match(
      swiftSrc,
      /cfg\.scalesToFit\s*=\s*true/,
      "SCStreamConfiguration must set cfg.scalesToFit = true for desktopIndependentWindow captures",
    );

    // 2. Window capture branch in resolveFilterAndBounds must resolve display scaleFactor dynamically
    //    from activeDisplays() instead of hardcoding 2.0, and fetch fresh live bounds via CGWindowListCopyWindowInfo.
    const resolveFnStart = swiftSrc.indexOf("private func resolveFilterAndBounds(");
    const resolveFnEnd = swiftSrc.indexOf("func capture(", resolveFnStart);
    const resolveFn = swiftSrc.slice(resolveFnStart, resolveFnEnd);
    assert.doesNotMatch(
      resolveFn,
      /return\s*\(\s*f\s*,\s*win\.frame\s*,\s*2\.0\s*\)/,
      "resolveFilterAndBounds must not hardcode 2.0 scaleFactor or stale win.frame for windows",
    );
    assert.match(
      resolveFn,
      /CGWindowListCopyWindowInfo/,
      "resolveFilterAndBounds must read live window bounds via CGWindowListCopyWindowInfo",
    );
    assert.match(
      resolveFn,
      /activeDisplays\(\)/,
      "resolveFilterAndBounds must resolve window display scaleFactor from activeDisplays()",
    );

    // 3. Reconfiguring StreamSlot (e.g. maxDim or bounds change) must clear stale buffers and verify
    //    decoded CVPixelBuffer dimensions match the configured (outW, outH) before encoding.
    const updateIdx = swiftSrc.indexOf("curSlot.stream.updateConfiguration(cfg)");
    assert.ok(updateIdx > 0, "expected updateConfiguration(cfg) in Swift capture");
    const updateSlice = swiftSrc.slice(updateIdx - 260, updateIdx + 900);
    assert.match(
      updateSlice,
      /receiver\.clear\(\)/,
      "StreamSlot reconfiguration must clear stale receiver buffer before returning a frame",
    );
    assert.match(
      updateSlice,
      /CVPixelBufferGetWidth\(pxBuf\)/,
      "StreamSlot must validate pixel buffer dimensions against requested outW/outH",
    );
    assert.match(
      updateSlice,
      /abs\(w\s*-\s*outW\)\s*<=\s*2/,
      "StreamSlot must reject stale mismatched-dimension pixel buffers after updateConfiguration",
    );
  });

  test("Seeded property loop (120 scenarios): PortalManager.captureFrame keeps canonical logicalWidth/logicalHeight invariant across PiP/Tab/Modal/ABR maxWidth transitions when cap.bounds is present", async () => {
    // Deterministic xorshift32 PRNG for async multi-step property verification
    let seed = 0x51a7_946a;
    const nextInt = (min: number, max: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return min + ((seed >>> 0) % (max - min + 1));
    };

    const maxWidths = [720, 960, 1440, 1600, 2240, 800, 1280, 960];
    const tmp = mkdtempSync(join(tmpdir(), "hp-bug10-geom-"));
    try {
      const mgr = new PortalManager(makePortalDeps({ stateDir: tmp }));
      let curBounds = { x: 40, y: 60, width: 1200, height: 800 };
      const captureObj = (mgr as unknown as {
        capture: {
          listWindows: () => Promise<Array<{ id: string; title: string; appName: string; bounds: typeof curBounds }>>;
          captureWindow: (_wid: string, opts?: { maxWidth?: number }) => Promise<CaptureWindowResult>;
          checkPermissionNote: () => Promise<string | null>;
        };
      }).capture;
      captureObj.listWindows = async () => [
        { id: "win-ego-1", title: "Ego Lite", appName: "ego lite", bounds: { ...curBounds } },
      ];
      captureObj.captureWindow = async (_wid, opts) => {
        const maxDim = opts?.maxWidth ?? 1600;
        const longest = Math.max(curBounds.width, curBounds.height);
        const scale = Math.min(2, maxDim / longest);
        const w = Math.max(2, Math.round(curBounds.width * scale) & ~1);
        const h = Math.max(2, Math.round(curBounds.height * scale) & ~1);
        return {
          mime: "image/jpeg",
          data: "/9j/fake",
          width: w,
          height: h,
          bounds: { ...curBounds },
        };
      };
      captureObj.checkPermissionNote = async () => null;

      try {
        const { item } = await mgr.openPortal({
          agentKey: "h1/hc:a1",
          kind: "window",
          windowId: "win-ego-1",
          title: "EG 空间 · Test",
        });

        for (let run = 0; run < 120; run += 1) {
          const logicalW = nextInt(480, 1920);
          const logicalH = nextInt(360, 1200);
          curBounds = { x: 40, y: 60, width: logicalW, height: logicalH };

          for (const mw of maxWidths) {
            const res = await mgr.captureFrame(item.id, { maxWidth: mw, quality: 68 });
            assert.ok(res.frame, `expected frame for run=${run} maxWidth=${mw}`);
            assert.equal(
              res.frame.logicalWidth,
              logicalW,
              `logicalWidth must stay locked at ${logicalW} across maxWidth=${mw} (got ${res.frame.logicalWidth})`,
            );
            assert.equal(
              res.frame.logicalHeight,
              logicalH,
              `logicalHeight must stay locked at ${logicalH} across maxWidth=${mw} (got ${res.frame.logicalHeight})`,
            );
            assert.equal(res.item?.logicalWidth, logicalW);
            assert.equal(res.item?.logicalHeight, logicalH);
          }
        }
      } finally {
        mgr.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("PortalManager Ego space sync preserves pagePreview and windowId when queryEgoTaskSpaces transiently returns empty []", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-bug10-ego-"));
    const binDir = join(tmp, "bin");
    let returnEmpty = false;
    try {
      const fakeAgent = makeFakeAgent("h1/hc:ego1");
      const mgr = new PortalManager(
        makePortalDeps({
          stateDir: tmp,
          getAgents: () => [fakeAgent],
          captureDeps: {
            platform: "darwin",
            binDir,
            hasCmd: (c) => c === "swiftc",
            execBin: async (cmd, args) => {
              if (cmd === "swiftc") {
                const outIdx = args.indexOf("-o");
                if (outIdx >= 0 && args[outIdx + 1]) writeFileSync(args[outIdx + 1]!, "mock-bin");
                return { code: 0, stderr: "", stdout: Buffer.alloc(0) };
              }
              if (args[0] === "list") {
                return {
                  code: 0,
                  stderr: "",
                  stdout: Buffer.from(
                    JSON.stringify([
                      {
                        id: "win-ego-42",
                        appName: "ego lite",
                        title: "Checkout — ego lite",
                        pid: 4242,
                        bounds: { x: 0, y: 0, width: 1280, height: 820 },
                      },
                    ]),
                  ),
                };
              }
              if (args[0] === "capture") {
                return {
                  code: 0,
                  stderr: "dims:1280x820\nbounds:0,0,1280,820\n",
                  stdout: Buffer.from("/9j/fake", "base64"),
                };
              }
              return { code: 0, stderr: "", stdout: Buffer.from("{}") };
            },
          },
          queryEgoTaskSpaces: async () =>
            returnEmpty
              ? []
              : [
                  {
                    id: 42,
                    name: "ego-checkout",
                    taskId: "task-42",
                    createdBy: "agent",
                    ownership: "agent",
                    recentTabTitles: ["Checkout"],
                  },
                ],
        }),
      );
      try {
        mgr.inspectToolCallForPortal(fakeAgent, "run_command", {
          CommandLine: 'ego-browser nodejs -e "const s = await taskSpace(42); await s.page(\'main\').goto(\'https://example.com\')"',
        });
        for (let i = 0; i < 40 && !mgr.listPortals(fakeAgent.key).some((p) => p.egoSpace?.pagePreview === true); i += 1) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const initial = mgr.listPortals(fakeAgent.key).find((p) => Boolean(p.egoSpace));
        assert.ok(initial, "expected ego portal");
        assert.equal(initial.egoSpace?.pagePreview, true);
        assert.equal(initial.windowId, "win-ego-42");

        // Simulate transient empty queryEgoTaskSpaces() CLI hiccup
        returnEmpty = true;
        await (
          mgr as unknown as {
            syncEgoSpaceForAgent: (a: Agent, opts?: { forceRefreshFrame?: boolean }) => Promise<unknown>;
          }
        ).syncEgoSpaceForAgent(fakeAgent);
        const afterGlitch = mgr.listPortals(fakeAgent.key).find((p) => p.id === initial.id);
        assert.ok(afterGlitch, "ego portal must remain alive on transient empty query");
        assert.equal(
          afterGlitch.egoSpace?.pagePreview,
          true,
          "transient empty queryEgoTaskSpaces must NOT flip pagePreview from true to false",
        );
        assert.equal(
          afterGlitch.windowId,
          "win-ego-42",
          "transient empty queryEgoTaskSpaces must NOT clear windowId",
        );
      } finally {
        mgr.stop();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("PBT (300 runs): shouldFilterBackingSurfaceEchoFrame rejects 1/4-size echoes after setViewport, during isLoading, at odd rounding (±1px), and without magic time windows (+24h)", () => {
    const gen = makeGen((rng) => {
      const viewportW = rng.int(321, 1921);
      const viewportH = rng.int(241, 1201);
      const backingScale = 2 as const;
      const viewportDpr = rng.pick([1, 1.5]);
      const scale = viewportDpr / backingScale;
      const roundMode = rng.pick(["floor", "round", "ceil"] as const);
      const echoW =
        roundMode === "floor"
          ? Math.floor(viewportW * scale)
          : roundMode === "ceil"
            ? Math.ceil(viewportW * scale)
            : Math.round(viewportW * scale);
      const echoH =
        roundMode === "floor"
          ? Math.floor(viewportH * scale)
          : roundMode === "ceil"
            ? Math.ceil(viewportH * scale)
            : Math.round(viewportH * scale);
      return {
        value: {
          viewportW,
          viewportH,
          viewportDpr,
          backingScale,
          echoW,
          echoH,
          isLoading: rng.bool(),
          lastCastMatchedViewport: rng.bool(),
          hasExplicitViewport: true,
          screenshotActiveCount: rng.pick([0, 1]),
          awaitingPostScreenshotViewportFrame: true,
        },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      (c) => {
        const dropEcho = shouldFilterBackingSurfaceEchoFrame({
          meta: { deviceWidth: c.echoW, deviceHeight: c.echoH },
          viewportW: c.viewportW,
          viewportH: c.viewportH,
          viewportDpr: c.viewportDpr,
          backingScale: c.backingScale,
          hasSharpenedJpeg: false,
          screenshotActiveCount: c.screenshotActiveCount,
          awaitingPostScreenshotViewportFrame: c.awaitingPostScreenshotViewportFrame,
          lastCastMatchedViewport: c.lastCastMatchedViewport,
          hasExplicitViewport: c.hasExplicitViewport,
          managedExternally: false,
          isLoading: c.isLoading,
        });
        assert.equal(
          dropEcho,
          true,
          `Expected 1/4-size echo ${c.echoW}x${c.echoH} for viewport ${c.viewportW}x${c.viewportH}@${c.viewportDpr} (loading=${c.isLoading}, matched=${c.lastCastMatchedViewport}) to be dropped`,
        );

        const dropGenuine = shouldFilterBackingSurfaceEchoFrame({
          meta: { deviceWidth: c.viewportW, deviceHeight: c.viewportH },
          viewportW: c.viewportW,
          viewportH: c.viewportH,
          viewportDpr: c.viewportDpr,
          backingScale: c.backingScale,
          hasSharpenedJpeg: false,
          screenshotActiveCount: c.screenshotActiveCount,
          awaitingPostScreenshotViewportFrame: c.awaitingPostScreenshotViewportFrame,
          lastCastMatchedViewport: c.lastCastMatchedViewport,
          hasExplicitViewport: c.hasExplicitViewport,
          managedExternally: false,
          isLoading: c.isLoading,
        });
        assert.equal(dropGenuine, false, "Genuine full-viewport screencast frame must NEVER be dropped");
      },
      { name: "cdp-backing-surface-echo-structural-filter", runs: 300 },
    );

    // Non-echo exact integer boundary (960x601 is NOT a backing-surface echo of 1280x800@1.5 -> 960x600)
    assert.equal(
      shouldFilterBackingSurfaceEchoFrame({
        meta: { deviceWidth: 960, deviceHeight: 601 },
        viewportW: 1280,
        viewportH: 800,
        viewportDpr: 1.5,
        backingScale: 2,
        hasSharpenedJpeg: false,
        screenshotActiveCount: 0,
        awaitingPostScreenshotViewportFrame: true,
        lastCastMatchedViewport: true,
        hasExplicitViewport: true,
        managedExternally: false,
        isLoading: false,
      }),
      false,
      "1px non-matching height on exact integer scaling must NOT be misclassified as backing-surface echo",
    );

    // External CEF / managedExternally sessions never apply local backing-surface filter
    assert.equal(
      shouldFilterBackingSurfaceEchoFrame({
        meta: { deviceWidth: 640, deviceHeight: 400 },
        viewportW: 1280,
        viewportH: 800,
        viewportDpr: 1,
        backingScale: 2,
        hasSharpenedJpeg: false,
        screenshotActiveCount: 1,
        awaitingPostScreenshotViewportFrame: true,
        lastCastMatchedViewport: true,
        hasExplicitViewport: true,
        managedExternally: true,
        isLoading: false,
      }),
      false,
    );
  });

  test("CdpSession drops 1/4-size backing-surface screencast echo emitted right after setViewport() + captureOnce(true) before first matching screencast frame", async () => {
    const emitted: PortalFramePayload[] = [];
    const { WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolveListening) => wss.once("listening", () => resolveListening()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");
    const wsUrl = `ws://127.0.0.1:${addr.port}`;

    wss.on("connection", (sock) => {
      sock.on("message", (buf) => {
        const msg = JSON.parse(String(buf)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "Page.captureScreenshot") {
          // 1) In-flight 1/4-size echo frame (floor rounding on 1137x721 @ dpr=1, backingScale=2 -> 568x360)
          sock.send(
            JSON.stringify({
              method: "Page.screencastFrame",
              params: {
                sessionId: 101,
                data: Buffer.from("echo-quarter-inflight").toString("base64"),
                metadata: { deviceWidth: 568, deviceHeight: 360, timestamp: Date.now() / 1000 },
              },
            }),
          );
          sock.send(
            JSON.stringify({
              id: msg.id,
              result: { data: Buffer.from("real-screenshot-frame").toString("base64") },
            }),
          );
          // 2) Post-screenshot delayed 1/4-size echo frame
          setTimeout(() => {
            if (sock.readyState !== 1) return;
            sock.send(
              JSON.stringify({
                method: "Page.screencastFrame",
                params: {
                  sessionId: 102,
                  data: Buffer.from("echo-quarter-post").toString("base64"),
                  metadata: { deviceWidth: 568, deviceHeight: 360, timestamp: Date.now() / 1000 + 0.05 },
                },
              }),
            );
            // 3) Genuine full-viewport frame (1137x721)
            setTimeout(() => {
              if (sock.readyState !== 1) return;
              sock.send(
                JSON.stringify({
                  method: "Page.screencastFrame",
                  params: {
                    sessionId: 103,
                    data: Buffer.from("real-live-viewport-frame").toString("base64"),
                    metadata: { deviceWidth: 1137, deviceHeight: 721, timestamp: Date.now() / 1000 + 0.1 },
                  },
                }),
              );
            }, 25);
          }, 25);
          return;
        }
        sock.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const liveSess = new CdpSession("p-ego-live", "t-live", "https://example.com", undefined, false, null, 2);
    try {
      await liveSess.connect(wsUrl, { skipInitialNavigate: true, fastOpen: true });
      const off = liveSess.onFrame((f) => emitted.push(f));
      await liveSess.setViewport(1137, 721, 1);
      await new Promise((r) => setTimeout(r, 150));
      off();

      const decodedPayloads = emitted.map((f) => Buffer.from(f.data, "base64").toString("utf8"));
      assert.ok(
        !decodedPayloads.some((p) => p.includes("echo-quarter")),
        `1/4-size backing-surface echo leaked after setViewport(): ${JSON.stringify(decodedPayloads)}`,
      );
      assert.ok(
        decodedPayloads.includes("real-live-viewport-frame"),
        `Genuine full-viewport frame must still be emitted: ${JSON.stringify(decodedPayloads)}`,
      );
    } finally {
      liveSess.close();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});
