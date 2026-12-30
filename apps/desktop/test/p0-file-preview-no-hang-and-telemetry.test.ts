/**
 * Permanent Regression & Chaos Suite (`v0.3.46-beta.15` Track 2):
 * 1. P2P 3.5s first-byte blackhole -> deterministic breaker trip + seamless Relay HTTP stream fallback (zero hang);
 * 2. Truncated Relay HTTP stream (`X-Pocket-Raw-Size` mismatch) -> seamless fallback to concurrent Relay chunks;
 * 3. Continuous JS lag drift tracker (`makeLagTracker`): >= 400ms emits `perf.freeze`, pauses when hidden, ignores sleep jumps;
 * 4. 30 consecutive large-image tab open/close cycles in real Vite + Headless Chrome asserting 100% matched `URL.revokeObjectURL`
 *    (0 leaked blob URLs!), real `files.preview.*` lifecycle telemetry, zero clipping, zero `elementFromPoint` occlusion, zero console errors.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS,
  FILE_PREVIEW_STALL_WARN_MS,
  JS_LAG_FREEZE_THRESHOLD_MS,
  type PortalFileTicket,
} from "@herdr-pocket/protocol";
import {
  DIRECT_PREVIEW_BREAKER_COOLDOWN_MS,
  createBlobUrlPool,
  createFilePreviewTrace,
  isDirectPreviewBreakerOpen,
  raceWithFirstByteTimeout,
  resetDirectPreviewBreakersForTest,
  tripDirectPreviewBreaker,
} from "../src/lib/filePreviewTelemetry.ts";
import {
  getWatchdogRuntimeContext,
  makeLagTracker,
  reportDesktopJsLagFreeze,
  resetWatchdogClientForTest,
  setActivePreviewContext,
  setActiveUploadContext,
} from "../src/lib/freezeWatchdogClient.ts";
import { logStore } from "../src/lib/log.ts";
import {
  PORTAL_STREAM_RAW_SIZE_HEADER,
  REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES,
  fetchRemoteHtmlBundleWithFallback,
  resolveRemoteP2pFilePreview,
} from "../src/lib/remoteFileFetch.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

function makeTicket(overrides: Partial<PortalFileTicket> = {}): PortalFileTicket {
  return {
    token: "tkt_dummy_placeholder_1234",
    entryPath: "photo.png",
    name: "photo.png",
    mime: "image/png",
    size: 2 * 1024 * 1024,
    isDir: false,
    port: 19222,
    addrs: ["198.51.100.10"],
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

describe("p0-file-preview-no-hang-and-telemetry", () => {
  test("P2P first-byte blackhole deterministically trips breaker and falls back to Relay HTTP stream without hanging", async () => {
    assert.equal(FILE_DIRECT_FIRST_BYTE_TIMEOUT_MS, 3_500);
    const stages: Array<{ stage: string; route: string; reason?: string }> = [];
    const tripped: Array<{ route: string; reason: string }> = [];
    let lanAborted = false;
    let webrtcAborted = false;

    const startedAt = Date.now();
    const resolved = await resolveRemoteP2pFilePreview({
      ticket: makeTicket({ name: "clip.mp4", entryPath: "clip.mp4", mime: "video/mp4", size: 8 * 1024 * 1024 }),
      fallbackTitle: "clip.mp4",
      isDirectStreamMedia: true,
      isDirectFetchBinary: false,
      isHtml: false,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      directFirstByteTimeoutMs: 120,
      buildLanHttpUrl: () => "http://198.51.100.10:19222/v1/portal-fs/tkt_dummy/clip.mp4",
      fetchFn: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            lanAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        })) as typeof fetch,
      fetchWebRtcFile: (_ticket, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            webrtcAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
      requestRelayStreamUrl: async () => "https://pocket.example.com/v1/portal-fs/stream/tok_ok/clip.mp4",
      onTripDirectBreaker: (route, reason) => tripped.push({ route, reason }),
      onStage: (stage, route, meta) => stages.push({ stage, route, reason: meta?.reason }),
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(resolved.kind, "stream-url");
    assert.equal(resolved.via, "relay-stream");
    assert.ok(lanAborted, "hung LAN HTTP probe must be aborted by first-byte watchdog");
    assert.ok(webrtcAborted, "hung WebRTC hp-get must be aborted by first-byte watchdog");
    assert.ok(elapsedMs < 1_500, `fallback must finish promptly without hanging (took ${elapsedMs}ms)`);
    assert.ok(
      tripped.some((t) => t.route === "http-p2p" && t.reason === "first_byte_timeout"),
      "LAN direct breaker must trip on first_byte_timeout",
    );
    assert.ok(
      tripped.some((t) => t.route === "webrtc" && t.reason === "first_byte_timeout"),
      "WebRTC breaker must trip on first_byte_timeout",
    );
    assert.ok(
      stages.some((s) => s.stage === "fallback" && s.reason === "first_byte_timeout"),
      "fallback stage event must record first_byte_timeout",
    );
    assert.ok(
      stages.some((s) => s.stage === "first_byte" && s.route === "relay-stream"),
      "relay-stream first_byte stage must be emitted",
    );

    // Verify probeLanHttpUrl receives AbortSignal and aborts hung LAN HEAD immediately on 3.5s timeout,
    // plus user abort suppresses false `webrtc_failed` / `fallback` telemetry, plus direct breaker cooldown!
    let customProbeAborted = false;
    await resolveRemoteP2pFilePreview({
      ticket: makeTicket({ name: "lan.png", entryPath: "lan.png", mime: "image/png" }),
      fallbackTitle: "lan.png",
      isDirectStreamMedia: true,
      isDirectFetchBinary: false,
      isHtml: false,
      nativeAvailable: true,
      hasHealthyWebRtc: false,
      directFirstByteTimeoutMs: 60,
      buildLanHttpUrl: () => "http://198.51.100.10:19222/v1/portal-fs/tkt_dummy/lan.png",
      probeLanHttpUrl: (_url, sig) =>
        new Promise<boolean>((_resolve, reject) => {
          sig?.addEventListener("abort", () => {
            customProbeAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
      fetchWebRtcFile: async () => null,
      requestRelayStreamUrl: async () => "https://pocket.example.com/v1/portal-fs/stream/tok_lan/lan.png",
    });
    assert.equal(customProbeAborted, true, "probeLanHttpUrl MUST receive child AbortSignal and abort on first-byte timeout");

    // P0-2: healthy >3.5s large P2P transfer whose first byte arrives promptly MUST NOT be killed!
    const healthyTripped: string[] = [];
    const healthyLarge = await resolveRemoteP2pFilePreview({
      ticket: makeTicket({ name: "large.png", entryPath: "large.png", mime: "image/png", size: 20 * 1024 * 1024 }),
      fallbackTitle: "large.png",
      isDirectStreamMedia: true,
      isDirectFetchBinary: false,
      isHtml: false,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      directFirstByteTimeoutMs: 80,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: async (_ticket, _sig, onFirstByte) => {
        await new Promise((r) => setTimeout(r, 20));
        onFirstByte?.();
        await new Promise((r) => setTimeout(r, 150));
        return { blob: new Blob([new Uint8Array(64)], { type: "image/png" }), mime: "image/png", size: 20 * 1024 * 1024 };
      },
      requestRelayStreamUrl: async () => {
        throw new Error("healthy P2P must never fall back to Relay");
      },
      onTripDirectBreaker: (rt) => healthyTripped.push(rt),
    });
    assert.equal(healthyLarge.kind, "media-blob");
    assert.equal(healthyLarge.via, "webrtc");
    assert.equal(healthyTripped.length, 0);

    // P0-3: user abort/cancel MUST NOT emit false `webrtc_failed` / `fallback` stage.
    const cancelCtrl = new AbortController();
    const cancelStages: Array<{ stage: string; reason?: string }> = [];
    const cancelPromise = resolveRemoteP2pFilePreview({
      ticket: makeTicket(),
      fallbackTitle: "photo.png",
      isDirectStreamMedia: true,
      isDirectFetchBinary: false,
      isHtml: false,
      nativeAvailable: true,
      hasHealthyWebRtc: true,
      directFirstByteTimeoutMs: 1_000,
      signal: cancelCtrl.signal,
      buildLanHttpUrl: () => null,
      fetchWebRtcFile: (_tkt, sig) =>
        new Promise((resolve) => {
          sig?.addEventListener("abort", () => resolve(null), { once: true });
        }),
      requestRelayStreamUrl: async () => null,
      onStage: (stage, _rt, meta) => cancelStages.push({ stage, reason: meta?.reason }),
    });
    await new Promise((r) => setTimeout(r, 20));
    cancelCtrl.abort();
    await cancelPromise;
    assert.equal(
      cancelStages.some((s) => s.stage === "fallback" || s.reason === "webrtc_failed"),
      false,
      "user-aborted fetch must never emit false fallback/webrtc_failed telemetry",
    );

    // P0-3: per-device+route direct circuit breaker cooldown works deterministically.
    resetDirectPreviewBreakersForTest();
    assert.equal(isDirectPreviewBreakerOpen("dev-a", "webrtc", 1_000), false);
    tripDirectPreviewBreaker("dev-a", "webrtc", 1_000);
    assert.equal(isDirectPreviewBreakerOpen("dev-a", "webrtc", 1_000 + DIRECT_PREVIEW_BREAKER_COOLDOWN_MS - 1), true);
    assert.equal(isDirectPreviewBreakerOpen("dev-a", "http-p2p", 2_000), false);
    assert.equal(isDirectPreviewBreakerOpen("dev-a", "webrtc", 1_000 + DIRECT_PREVIEW_BREAKER_COOLDOWN_MS), false);

    // P1-5: concurrent split-pane activePreview/activeUpload Map/Set never clobber sibling traces.
    resetWatchdogClientForTest();
    setActivePreviewContext({ traceId: "pv_pane_1", ext: "png" });
    setActivePreviewContext({ traceId: "pv_pane_2", ext: "html" });
    setActivePreviewContext(null, "pv_pane_1");
    assert.equal(getWatchdogRuntimeContext().activePreview?.traceId, "pv_pane_2");
    setActivePreviewContext(null, "pv_pane_2");
    assert.equal(getWatchdogRuntimeContext().activePreview, null);
    setActiveUploadContext("up_1");
    setActiveUploadContext("up_2");
    setActiveUploadContext(null, "up_1");
    assert.equal(getWatchdogRuntimeContext().activeUploadId, "up_2");
    setActiveUploadContext(null, "up_2");
    assert.equal(getWatchdogRuntimeContext().activeUploadId, null);

    // Also verify markFirstByte cancels timeout so active streams survive beyond timeoutMs.
    const survived = await raceWithFirstByteTimeout<string>({
      timeoutMs: 80,
      run: async (_sig, markFirstByte) => {
        await new Promise((r) => setTimeout(r, 20));
        markFirstByte();
        await new Promise((r) => setTimeout(r, 120));
        return "complete";
      },
    });
    assert.equal(survived.timedOut, false);
    assert.equal(survived.value, "complete");
  });

  test("truncated Relay HTTP stream falls back cleanly to concurrent chunks with 100% intact HTML", async () => {
    const htmlBody = `<!doctype html><html><head><title>Large Report</title></head><body>${"x".repeat(REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES + 64 * 1024)}</body></html>`;
    const fullBytes = new TextEncoder().encode(htmlBody);
    const truncatedBytes = fullBytes.slice(0, 32 * 1024);
    const stages: Array<{ stage: string; route: string; reason?: string }> = [];

    const result = await fetchRemoteHtmlBundleWithFallback({
      fallbackTitle: "report.html",
      knownSize: fullBytes.byteLength,
      prefetchedTicket: makeTicket({ name: "report.html", entryPath: "report.html", mime: "text/html", size: fullBytes.byteLength }),
      hasHealthyWebRtc: false,
      onStage: (stage, route, meta) => stages.push({ stage, route, reason: meta?.reason }),
      callBundleHtml: async () => {
        throw new Error("should not call bundleHtml for >512KiB HTML");
      },
      callFileTicket: async () => makeTicket({ size: fullBytes.byteLength }),
      requestRelayStreamUrl: async () => "https://pocket.example.com/v1/portal-fs/stream/tok/report.html",
      fetchFn: (async () =>
        new Response(truncatedBytes, {
          status: 200,
          headers: {
            "content-type": "text/html;charset=utf-8",
            [PORTAL_STREAM_RAW_SIZE_HEADER]: String(fullBytes.byteLength),
          },
        })) as typeof fetch,
      readChunk: async (offset, length) => {
        const slice = fullBytes.subarray(offset, Math.min(fullBytes.byteLength, offset + length));
        const b64 = Buffer.from(slice).toString("base64");
        return {
          base64: b64,
          bytes: slice.byteLength,
          offset,
          size: fullBytes.byteLength,
          eof: offset + slice.byteLength >= fullBytes.byteLength,
        };
      },
    });

    assert.equal(result.via, "relay-chunks");
    assert.equal(result.html, htmlBody);
    assert.ok(
      stages.some((s) => s.stage === "fallback" && s.route === "relay-stream" && s.reason === "truncated"),
      "truncated Relay HTTP stream must emit fallback stage",
    );
  });

  test("continuous JS lag tracker fires >= 400ms freeze, pauses when hidden, and ignores sleep jumps", () => {
    resetWatchdogClientForTest();
    let mono = 1_000;
    let wall = 1_700_000_000_000;
    let hidden = false;
    const freezes: number[] = [];

    const tracker = makeLagTracker({
      intervalMs: 250,
      thresholdMs: JS_LAG_FREEZE_THRESHOLD_MS,
      monotonicNowMs: () => mono,
      wallNowMs: () => wall,
      isHidden: () => hidden,
      onFreeze: (blockMs) => freezes.push(blockMs),
    });
    try {
      // Smooth tick (260ms elapsed -> 10ms drift): no freeze.
      mono += 260;
      wall += 260;
      assert.equal(tracker.tickNow(), 10);
      assert.equal(freezes.length, 0);

      // Blocked main thread (720ms elapsed -> 470ms block >= 400ms): fires freeze immediately!
      mono += 720;
      wall += 720;
      assert.equal(tracker.tickNow(), 470);
      assert.deepEqual(freezes, [470]);

      // OS sleep jump (mono +250ms, wall +60_000ms): excluded!
      mono += 250;
      wall += 60_000;
      assert.equal(tracker.tickNow(), 0);
      assert.equal(freezes.length, 1);

      // Hidden tab: returns 0 without firing.
      hidden = true;
      mono += 900;
      wall += 900;
      assert.equal(tracker.tickNow(), 0);
      assert.equal(freezes.length, 1);

      // Regression: desktop JS lag freeze emits `perf.freeze` at `warn` (immediate flush to disk/relay)
      // without polluting `console.error` during real-browser hydration or heavy dev builds.
      const beforeEntries = logStore.get().entries.length;
      const origConsoleError = console.error;
      const consoleErrs: unknown[][] = [];
      console.error = (...args: unknown[]) => {
        consoleErrs.push(args);
      };
      try {
        reportDesktopJsLagFreeze(520, { pagePath: "/assistant", totalTabs: 3 });
      } finally {
        console.error = origConsoleError;
      }
      const added = logStore.get().entries.slice(beforeEntries);
      assert.ok(
        added.some((e) => e.scope === "perf.freeze" && e.level === "warn" && e.data?.source === "js_lag_tracker" && e.data?.blockMs === 520),
        "reportDesktopJsLagFreeze must record warn-level perf.freeze with source=js_lag_tracker",
      );
      assert.equal(consoleErrs.length, 0, "JS lag perf.freeze telemetry must never call console.error");
    } finally {
      tracker.stop();
    }
  });

  test("file preview trace emits full sanitized lifecycle and stall warning with zero path/token leaks", async () => {
    assert.equal(FILE_PREVIEW_STALL_WARN_MS, 4_000);
    const before = logStore.get().entries.length;
    const secretPath = "/Users/alice/private-docs/board-deck.png?token=hp_placeholder_secret_999999";
    const trace = createFilePreviewTrace({
      pathOrName: secretPath,
      bytes: 2 * 1024 * 1024,
      isLocal: false,
      hasDirect: true,
      stallWarnMs: 60,
    });
    trace.stage("ticket", "http-p2p");
    await new Promise((r) => setTimeout(r, 95));
    trace.stage("fallback", "http-p2p", { reason: "first_byte_timeout" });
    trace.stage("first_byte", "relay-stream", { bytes: 2 * 1024 * 1024 });
    trace.ready("relay-stream", { bytes: 2 * 1024 * 1024 });

    const emitted = logStore.get().entries.slice(before);
    const scopes = emitted.map((e) => e.scope);
    assert.ok(scopes.includes("files.preview.start"));
    assert.ok(scopes.includes("files.preview.stage"));
    assert.ok(scopes.includes("files.preview.stall"));
    assert.ok(scopes.includes("files.preview.ready"));
    const json = JSON.stringify(emitted);
    assert.ok(!json.includes("alice") && !json.includes("private-docs") && !json.includes("999999"));
  });

  test("30 consecutive large-image open/close cycles in real Vite + Headless Chrome leak 0 blob URLs and pass layout hit-test", async () => {
    // Pure BlobUrlPool stress check (30 cycles)
    const created: string[] = [];
    const revoked: string[] = [];
    let seq = 0;
    const pool = createBlobUrlPool({
      createObjectURL: () => {
        const u = `blob:mock/${++seq}`;
        created.push(u);
        return u;
      },
      revokeObjectURL: (u) => {
        revoked.push(u);
      },
    });
    for (let i = 0; i < 30; i += 1) {
      const u = pool.create(new Blob([new Uint8Array(64 * 1024)], { type: "image/png" }));
      assert.equal(pool.activeCount(), 1);
      pool.revoke(u);
      assert.equal(pool.activeCount(), 0);
    }
    assert.equal(created.length, 30);
    assert.equal(revoked.length, 30);

    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome binary is required for real-browser acceptance test");

    const harnessHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>File Preview No-Hang & Blob Cleanup Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/__harness__.tsx"></script>
  </body>
</html>`;

    const harnessTsx = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PocketImageViewer } from "/src/components/FilePreviewRenderers.tsx";
import { createFilePreviewTrace, formatPreviewRouteBadge } from "/src/lib/filePreviewTelemetry.ts";
import { logStore } from "/src/lib/log.ts";

const origCreate = URL.createObjectURL.bind(URL);
const origRevoke = URL.revokeObjectURL.bind(URL);
const activeBlobs = new Set<string>();
let createdCount = 0;
let revokedCount = 0;
let doubleRevokeCount = 0;
URL.createObjectURL = (obj: Blob | MediaSource) => {
  const u = origCreate(obj);
  createdCount += 1;
  activeBlobs.add(u);
  return u;
};
URL.revokeObjectURL = (u: string) => {
  if (activeBlobs.delete(u)) revokedCount += 1;
  else if (u.startsWith("blob:")) doubleRevokeCount += 1;
  origRevoke(u);
};

// Minimal valid 1x1 PNG padded with harmless trailing comment chunks to simulate larger payloads.
const PNG_1X1 = new Uint8Array([
  137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137,
  0,0,0,13,73,68,65,84,120,156,99,248,207,192,240,31,0,5,0,1,255,137,153,61,29,0,0,0,0,73,69,78,68,174,66,96,130,
]);

let capturedUnmountedImg: HTMLImageElement | null = null;

function Harness() {
  const [tabIdx, setTabIdx] = useState<number | null>(0);
  const [active, setActive] = useState(true);
  const [src, setSrc] = useState<string | null>(null);
  const [loadedSeq, setLoadedSeq] = useState(0);
  const [showError, setShowError] = useState(false);

  useEffect(() => {
    if (tabIdx === null || !active) {
      setSrc(null);
      return;
    }
    const trace = createFilePreviewTrace({
      pathOrName: "/workspace/demo/shot-" + tabIdx + ".png",
      bytes: 256 * 1024,
      isLocal: false,
      hasDirect: true,
    });
    trace.stage("fetch_start", "http-p2p", { bytes: 256 * 1024 });
    const padded = new Uint8Array(256 * 1024);
    padded.set(PNG_1X1, 0);
    const url = URL.createObjectURL(new Blob([padded], { type: "image/png" }));
    trace.stage("first_byte", "http-p2p", { bytes: padded.byteLength });
    setSrc(url);
    return () => {
      trace.cancel();
      URL.revokeObjectURL(url);
    };
  }, [tabIdx, active]);

  useEffect(() => {
    (window as unknown as Record<string, unknown>).__HARNESS__ = {
      openTab: (i: number) => { setShowError(false); setActive(true); setTabIdx(i); },
      closeTab: () => setTabIdx(null),
      setInactive: (a: boolean) => setActive(a),
      captureLiveImg: () => {
        capturedUnmountedImg = document.querySelector(".pk-img-stage img");
        return Boolean(capturedUnmountedImg);
      },
      unmountedImgReleased: () => ({
        hasNode: Boolean(capturedUnmountedImg),
        srcAttr: capturedUnmountedImg ? capturedUnmountedImg.getAttribute("src") : "missing",
        srcset: capturedUnmountedImg ? capturedUnmountedImg.srcset : "missing",
      }),
      triggerError: () => setShowError(true),
      stats: () => ({
        createdCount,
        revokedCount,
        doubleRevokeCount,
        activeBlobCount: activeBlobs.size,
        loadedSeq,
        events: logStore.get().entries.map((e) => ({ scope: e.scope, level: e.level, data: e.data })),
      }),
    };
  }, [loadedSeq]);

  return (
    <div style={{ width: 960, height: 640, padding: 12, boxSizing: "border-box" }}>
      {showError ? (
        <div data-testid="file-viewer-error-banner" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span>预览超时</span>
          <span data-testid="file-viewer-route-badge">{formatPreviewRouteBadge("relay-stream")}</span>
          <button type="button" data-testid="retry-preview-btn" onClick={() => setShowError(false)}>重试</button>
        </div>
      ) : src ? (
        <PocketImageViewer
          src={src}
          alt={"shot-" + tabIdx + ".png"}
          active={active}
          onLoadReady={() => {
            setLoadedSeq((n) => n + 1);
            const t = createFilePreviewTrace({ pathOrName: "shot.png", isLocal: false, hasDirect: true });
            t.ready("http-p2p", { bytes: 256 * 1024 });
          }}
        />
      ) : (
        <div data-testid="closed-state">已关闭</div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
`;

    const virtualHarnessId = path.join(DESKTOP_ROOT, "src", "__p0_file_preview_harness__.tsx");
    const virtualPlugin: Plugin = {
      name: "p0-file-preview-harness",
      resolveId(id) {
        if (id === "/__harness__.tsx" || id === virtualHarnessId) return virtualHarnessId;
        return null;
      },
      load(id) {
        if (id === virtualHarnessId) return harnessTsx;
        return null;
      },
      configureServer(srv) {
        srv.middlewares.use((req, res, next) => {
          if (req.url === "/__harness__.html") {
            void srv
              .transformIndexHtml(req.url, harnessHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch(next);
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-file-preview-"));
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port, strictPort: true, watch: { ignored: ["**/*"] } },
      logLevel: "error",
    });

    const cdp = await HeadlessCdpSession.launch(chromeBin);
    try {
      await vite.listen();
      await cdp.setViewport(1024, 720);
      await cdp.goto(`http://127.0.0.1:${port}/__harness__.html`);
      await cdp.waitFor("Boolean(window.__HARNESS__)", 15_000);
      await cdp.waitFor("window.__HARNESS__.stats().loadedSeq >= 1", 10_000);

      // Run 29 more open -> wait load -> close cycles (total 30 consecutive large-image cycles).
      for (let i = 1; i < 30; i += 1) {
        await cdp.evalJson(`window.__HARNESS__.openTab(${i})`);
        await cdp.waitFor(`window.__HARNESS__.stats().loadedSeq >= ${i + 1}`, 5_000);
        if (i === 1) {
          // P1-2: snapshot live <img> DOM element BEFORE closing/unmounting and verify unmount actually clears its src!
          const captured = await cdp.evalJson("window.__HARNESS__.captureLiveImg()");
          assert.equal(captured, true, "must capture mounted <img> node");
        }
        await cdp.evalJson("window.__HARNESS__.closeTab()");
        await cdp.waitFor("window.__HARNESS__.stats().activeBlobCount === 0", 5_000);
        if (i === 1) {
          const released = (await cdp.evalJson("window.__HARNESS__.unmountedImgReleased()")) as {
            hasNode: boolean;
            srcAttr: string | null;
            srcset: string;
          };
          assert.equal(released.hasNode, true);
          assert.equal(released.srcAttr, null, "unmounted <img> MUST have its src attribute cleared (not a null-ref no-op)");
          assert.equal(released.srcset, "");
        }
      }

      // P0-1: active true -> false -> true round-trip restores image cleanly with 0 double revoke and 0 leaks.
      await cdp.evalJson("window.__HARNESS__.openTab(99)");
      await cdp.waitFor("window.__HARNESS__.stats().loadedSeq >= 31", 5_000);
      await cdp.evalJson("window.__HARNESS__.setInactive(false)");
      await cdp.waitFor("window.__HARNESS__.stats().activeBlobCount === 0", 5_000);
      await cdp.evalJson("window.__HARNESS__.setInactive(true)");
      await cdp.waitFor("window.__HARNESS__.stats().loadedSeq >= 32", 5_000);
      await cdp.evalJson("window.__HARNESS__.closeTab()");
      await cdp.waitFor("window.__HARNESS__.stats().activeBlobCount === 0", 5_000);

      const finalStats = (await cdp.evalJson("window.__HARNESS__.stats()")) as {
        createdCount: number;
        revokedCount: number;
        doubleRevokeCount: number;
        activeBlobCount: number;
        loadedSeq: number;
        events: Array<{ scope: string; level: string; data?: Record<string, unknown> }>;
      };
      assert.equal(finalStats.createdCount, 32, "expected 30 cycles + 2 active round-trip blob URLs created");
      assert.equal(finalStats.revokedCount, 32, "expected 100% matched URL.revokeObjectURL (0 leaks)");
      assert.equal(finalStats.doubleRevokeCount, 0, "expected 0 duplicate revokeObjectURL calls");
      assert.equal(finalStats.activeBlobCount, 0, "0 blob URLs may remain live after closing all tabs");

      const scopes = new Set(finalStats.events.map((e) => e.scope));
      assert.ok(scopes.has("files.preview.start"), "real browser must emit files.preview.start");
      assert.ok(scopes.has("files.preview.stage"), "real browser must emit files.preview.stage");
      assert.ok(scopes.has("files.preview.ready"), "real browser must emit files.preview.ready");

      // Verify retry button & route badge geometry + zero occlusion hit-test + click transition.
      await cdp.evalJson("window.__HARNESS__.triggerError()");
      await cdp.waitFor('Boolean(document.querySelector("[data-testid=retry-preview-btn]"))', 5_000);
      const hitCheck = (await cdp.evalJson(`(() => {
        const btn = document.querySelector("[data-testid=retry-preview-btn]");
        const badge = document.querySelector("[data-testid=file-viewer-route-badge]");
        const r = btn.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return {
          inBounds: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
          hitsSelf: hit === btn || btn.contains(hit),
          badgeText: badge?.textContent || "",
        };
      })()`)) as { inBounds: boolean; hitsSelf: boolean; badgeText: string };
      assert.equal(hitCheck.inBounds, true, "retry button must lie strictly within viewport bounds");
      assert.equal(hitCheck.hitsSelf, true, "retry button must not be occluded");
      assert.equal(hitCheck.badgeText, "中继流式");

      await cdp.evalJson('document.querySelector("[data-testid=retry-preview-btn]").click()');
      await cdp.waitFor('!document.querySelector("[data-testid=retry-preview-btn]")', 5_000);
      assert.equal(cdp.consoleErrors.length, 0, `unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
      assert.equal(cdp.pageErrors.length, 0, `unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    } finally {
      await cdp.close().catch(() => {});
      await vite.close().catch(() => {});
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test("real <FileViewer> P2P media-blob active true -> false -> true round-trip never deadlocks on loading and has 0 double-revoke", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome binary is required for real <FileViewer> test");

    const fvHtml = `<!doctype html><html><head><meta charset="utf-8" /><title>Real FileViewer P2P Roundtrip</title></head><body><div id="root"></div><script type="module" src="/__fv_harness__.tsx"></script></body></html>`;
    const fvTsx = `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { FileViewer } from "/src/views/WorkbenchView.tsx";
import { liveStore, settingsStore } from "/src/lib/store.ts";

const origCreate = URL.createObjectURL.bind(URL);
const origRevoke = URL.revokeObjectURL.bind(URL);
const activeBlobs = new Set<string>();
let createdCount = 0;
let revokedCount = 0;
let doubleRevokeCount = 0;
URL.createObjectURL = (obj: Blob | MediaSource) => {
  const u = origCreate(obj);
  createdCount += 1;
  activeBlobs.add(u);
  return u;
};
URL.revokeObjectURL = (u: string) => {
  if (activeBlobs.delete(u)) revokedCount += 1;
  else if (u.startsWith("blob:")) doubleRevokeCount += 1;
  origRevoke(u);
};

const fakeAgent = {
  key: "dev-remote/ag-1",
  deviceId: "dev-remote",
  id: "ag-1",
  title: "Demo",
  cwd: "/workspace/demo",
  status: "idle",
  isShell: false,
} as unknown as Parameters<typeof FileViewer>[0]["agent"];

settingsStore.set({ server: "https://pocket.example.com" });
liveStore.set({
  devices: { "dev-remote": { id: "dev-remote", name: "RemoteMac", kind: "host", online: true } as never },
  direct: { "dev-remote": "webrtc:dev-remote" },
  agents: { "dev-remote": [fakeAgent!] },
});

function App() {
  const [mounted, setMounted] = useState(true);
  const [active, setActive] = useState(true);
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__FV__ = {
      setActive: (v: boolean) => setActive(v),
      unmount: () => setMounted(false),
      stats: () => ({
        createdCount,
        revokedCount,
        doubleRevokeCount,
        activeBlobCount: activeBlobs.size,
        hasImg: Boolean(document.querySelector(".pk-img-stage img")),
        imgLoaded: Boolean(
          document.querySelector(".pk-img-stage img") &&
            (document.querySelector(".pk-img-stage img") as HTMLImageElement).naturalWidth > 0,
        ),
        loadingText: document.querySelector("[data-testid=file-loading-progress]")?.textContent || "",
        loadingRouteBadge: document.querySelector("[data-testid=file-loading-route-badge]")?.textContent || "",
      }),
    };
  }, []);
  return (
    <ToastProvider>
      <div style={{ width: 960, height: 640 }}>
        {mounted ? (
          <FileViewer
            tab={{ id: "fv-1", kind: "file", agent: "dev-remote/ag-1", deviceId: "dev-remote", path: "photo.png", title: "photo.png" }}
            agent={fakeAgent}
            active={active}
          />
        ) : null}
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`;

    const mockPortalClient = `
const PNG_1X1 = new Uint8Array([
  137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1,8,6,0,0,0,31,21,196,137,
  0,0,0,13,73,68,65,84,120,156,99,248,207,192,240,31,0,5,0,1,255,137,153,61,29,0,0,0,0,73,69,78,68,174,66,96,130,
]);
export function buildPortalP2pUrl() { return null; }
export async function requestDesktopRelayPortalStreamUrl() { return null; }
export async function fetchPortalFileP2p(_hostId, _ticket, opts) {
  await new Promise((r) => {
    (window as any).__FV_RELEASE_P2P__ = r;
  });
  opts?.onProgress?.(PNG_1X1.byteLength, PNG_1X1.byteLength);
  return { blob: new Blob([PNG_1X1], { type: "image/png" }), mime: "image/png", size: PNG_1X1.byteLength, via: "webrtc" };
}
`;

    const mockRelay = `
export class RelayError extends Error { code; constructor(code, msg) { super(msg); this.code = code; } }
export async function restRequest() { return {}; }
export const readCoalescer = { run: (_t, _m, _p, fn) => fn() };
export function getActiveToken() { return "hp_placeholder_token_fv"; }
export function getDirectEndpoint() { return { addr: "webrtc:dev-remote", port: 0 }; }
export function getDirectLink() {
  return { open: true, transportKind: "webrtc", isDegradedForFileTransfer: () => false };
}
export function nudgeDirectForPortal() { return true; }
export function isDirectConnected() { return true; }
export function ensureDirectLinkNow() {}
export function normalizeServer(input = "") { return String(input).trim().replace(/\\/+$/, ""); }
export async function rpcCall(_dev, method) {
  if (method === "portal.fileTicket") {
    await new Promise((r) => setTimeout(r, 60));
    return { token: "tkt_fv", entryPath: "photo.png", name: "photo.png", mime: "image/png", size: 68, isDir: false, port: 0, addrs: [], expiresAt: Date.now() + 60_000 };
  }
  return { path: "photo.png", size: 68, mtime: Date.now(), binary: true, kind: "image", truncated: false, offset: 0, bytes: 68, mime: "image/png" };
}
`;

    const fvHarnessId = path.join(DESKTOP_ROOT, "src", "__fv_roundtrip_harness__.tsx");
    const portalAbs = path.join(DESKTOP_ROOT, "src", "lib", "portalClient.ts");
    const relayAbs = path.join(DESKTOP_ROOT, "src", "lib", "relay.ts");
    const fvPlugin: Plugin = {
      name: "p0-real-fileviewer-harness",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "/__fv_harness__.tsx" || id === fvHarnessId) return fvHarnessId;
        if (importer && (id.endsWith("/portalClient") || id.endsWith("/portalClient.ts") || id === "./portalClient" || id === "../lib/portalClient")) {
          return portalAbs;
        }
        if (importer && (id.endsWith("/relay") || id.endsWith("/relay.ts") || id === "./relay" || id === "../lib/relay")) {
          return relayAbs;
        }
        return null;
      },
      load(id) {
        if (id === fvHarnessId) return fvTsx;
        if (id === portalAbs) return mockPortalClient;
        if (id === relayAbs) return mockRelay;
        return null;
      },
      configureServer(srv) {
        srv.middlewares.use((req, res, next) => {
          if (req.url === "/__fv_harness__.html") {
            void srv.transformIndexHtml(req.url, fvHtml).then((html) => {
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(html);
            }).catch(next);
            return;
          }
          next();
        });
      },
    };

    const port = await reserveLoopbackPort();
    const fvCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-fv-roundtrip-"));
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: fvCacheDir,
      configFile: false,
      plugins: [fvPlugin, react()],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: { "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts") },
      },
      server: { host: "127.0.0.1", port, strictPort: true, watch: { ignored: ["**/*"] } },
      logLevel: "error",
    });

    const cdp = await HeadlessCdpSession.launch(chromeBin);
    try {
      await vite.listen();
      await cdp.setViewport(1024, 720);
      await cdp.goto(`http://127.0.0.1:${port}/__fv_harness__.html`);
      await cdp.waitFor("Boolean(window.__FV__)", 15_000);

      // P1-1: Loading indicator shows live route badge ("P2P 直连") BEFORE P2P download finishes!
      await cdp.waitFor('Boolean(window.__FV_RELEASE_P2P__) && window.__FV__.stats().loadingRouteBadge.length > 0', 10_000);
      const whileLoading = (await cdp.evalJson("window.__FV__.stats()")) as { loadingRouteBadge: string };
      assert.equal(whileLoading.loadingRouteBadge, "P2P 直连", "Desktop loading progress MUST show live route badge");
      await cdp.evalJson("window.__FV_RELEASE_P2P__()");

      // Real P2P image renders cleanly after release.
      await cdp.waitFor("window.__FV__.stats().imgLoaded === true", 15_000);
      const afterLoad = (await cdp.evalJson("window.__FV__.stats()")) as {
        createdCount: number; revokedCount: number; doubleRevokeCount: number; activeBlobCount: number; imgLoaded: boolean;
      };
      assert.equal(afterLoad.imgLoaded, true);
      assert.equal(afterLoad.activeBlobCount, 1);
      assert.equal(afterLoad.doubleRevokeCount, 0);

      // P0-1: Toggle active=false -> revokes blob URL ONCE (0 double revoke, 0 live blobs).
      await cdp.evalJson("window.__FV__.setActive(false)");
      await cdp.waitFor("window.__FV__.stats().activeBlobCount === 0", 5_000);
      const whileBg = (await cdp.evalJson("window.__FV__.stats()")) as {
        revokedCount: number; doubleRevokeCount: number; activeBlobCount: number;
      };
      assert.equal(whileBg.revokedCount, 1, "backgrounding FileViewer must revoke blob URL once");
      assert.equal(whileBg.doubleRevokeCount, 0, "backgrounding FileViewer must NEVER double-revoke");

      // P0-1: Toggle active=true -> MUST restore image immediately without deadlocking on "读取中…"
      await cdp.evalJson("window.__FV__.setActive(true)");
      await cdp.waitFor("window.__FV__.stats().imgLoaded === true", 5_000);
      const afterReturn = (await cdp.evalJson("window.__FV__.stats()")) as {
        createdCount: number; activeBlobCount: number; loadingText: string; doubleRevokeCount: number;
      };
      assert.equal(afterReturn.loadingText, "", "returning to active tab must NOT stall on loading spinner");
      assert.equal(afterReturn.activeBlobCount, 1);
      assert.equal(afterReturn.doubleRevokeCount, 0);

      // Close/unmount -> 0 leaked blobs, 0 double revokes!
      await cdp.evalJson("window.__FV__.unmount()");
      await cdp.waitFor("window.__FV__.stats().activeBlobCount === 0", 5_000);
      const afterClose = (await cdp.evalJson("window.__FV__.stats()")) as {
        createdCount: number; revokedCount: number; doubleRevokeCount: number; activeBlobCount: number;
      };
      assert.equal(afterClose.createdCount, afterClose.revokedCount, "100% matched createObjectURL/revokeObjectURL");
      assert.equal(afterClose.doubleRevokeCount, 0);
      assert.equal(afterClose.activeBlobCount, 0);
      assert.equal(cdp.consoleErrors.length, 0, `unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
      assert.equal(cdp.pageErrors.length, 0, `unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    } finally {
      await cdp.close().catch(() => {});
      await vite.close().catch(() => {});
      fs.rmSync(fvCacheDir, { recursive: true, force: true });
    }
  });
});
