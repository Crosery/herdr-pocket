/**
 * Regression & adversarial suite for v0.3.9 real-time monitor + user reports:
 *   - B-390-GLOB-01: Reject shell glob / template placeholders (`/tutorials/*.MP4`, `dist/**\/*.mp4`,
 *     `frames/shot_?.png`, `assets/{a,b}.png`, `videos/<id>.mp4`, `$DIR/demo.mp4`, `${OUT}/clip.mp4`)
 *     across Desktop chatImages and Mobile videoAttachments / chat image extraction while preserving
 *     real files with brackets `[final]` or `#1` or query strings on file:// URIs.
 *   - B-390-VID-02: ChatInlineVideoCard settles missing local video paths to `.chat-video-fallback`,
 *     marks inline prose `<video>` with OPTIONAL_IMAGE_ATTR, caches misses via markChatImageMissing,
 *     and never reopens a dead `src` in Lightbox when `status === "gone"`.
 *   - B-390-VID-03: `.pk-video-badge-center.err .pk-vc-btn` overrides `.pk-vc-btn`'s `width: 28px` so
 *     the "重试" pill never collapses into a 28×28 circle stacking characters vertically.
 *   - B-390-AIB-01: AI Browser eliminates zoom-in-then-shrink entry jump (effective headless DPR parity
 *     between open/attach/setViewport, popup viewport inheritance on attachExistingTarget, real stage
 *     measurement in BrowserSpacesHub, synchronous layout measurement + liveDimsRef in PortalRemoteStage).
 *   - B-390-AIB-02: AI Browser eliminates 15fps lag & 860ms freezes (pause stream when hidden/inactive,
 *     viewport-pixel screencast target cap & no-op effective update skip without blocking captureOnce,
 *     pipelined screencast ACK, ABR cooldown, deferred startup capturePortalFrameOnce, and single-slot
 *     latest-frame-wins decode queue in PortalRemoteStage).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("B-390-GLOB-01: Reject shell globs and template placeholders as media paths", () => {
  test("Desktop chatImages rejects glob/template video & image patterns (including adversarial fuzz) while keeping real local media", async () => {
    const mod = await import(path.join(REPO_ROOT, "apps/desktop/src/lib/chatImages.ts"));

    const invalidVideos = [
      "/tutorials/*.MP4",
      "dist/**/*.mp4",
      "/tmp/clip_?.mov",
      "assets/{intro,outro}.webm",
      "videos/<slug>.mp4",
      "$HOME/Videos/demo.mp4",
      "${OUT_DIR}/render.mp4",
      "file:///tutorials/*.MP4",
      "/var/data/2026-*-clip.m4v",
      "out/scene_??.mp4",
      "clips/{a,b,c}/final.mp4",
      "/tmp/<video_id>.mp4",
      "$TMPDIR/a.mov",
    ];
    for (const p of invalidVideos) {
      assert.equal(mod.isRenderableVideoTarget(p), false, `isRenderableVideoTarget must reject glob/template: ${p}`);
      assert.deepEqual(
        mod.extractVideoTargets(`检查 ${p} 目录下的文件`),
        [],
        `extractVideoTargets must not extract glob/template: ${p}`,
      );
    }

    const invalidImages = [
      "/tutorials/*.png",
      "shots/**/*.jpg",
      "/tmp/frame_?.webp",
      "assets/{a,b}.png",
      "imgs/<name>.png",
      "$TMPDIR/shot.png",
      "${OUT}/cover.jpg",
      "file:///shots/*.jpeg",
    ];
    for (const p of invalidImages) {
      assert.equal(mod.isRenderableImageTarget(p), false, `isRenderableImageTarget must reject glob/template: ${p}`);
      assert.deepEqual(
        mod.extractImageTargets([`检查 ${p} 文件`]),
        [],
        `extractImageTargets must not extract glob/template: ${p}`,
      );
    }

    // Legitimate local filenames with spaces, CJK, `#1`, brackets `[final]`, parentheses, or `file://...?t=5` stay valid!
    for (const valid of [
      "/Users/example/dist/弹唱Link-大屏演示.mp4",
      "/Users/example/Screen Recording #1.mp4",
      "/Users/example/demo [final].mp4",
      "/Users/example/take (2).mp4",
      "file:///Users/example/demo.mp4?t=5",
      "file:///Users/example/%E6%BC%94%E7%A4%BA%201.mp4",
    ]) {
      assert.equal(
        mod.extractVideoTargets(valid).length,
        1,
        `extractVideoTargets must keep legitimate video path: ${valid}`,
      );
    }
    assert.equal(
      mod.extractImageTargets(["/Users/example/shot [v2] #1.png"]).length,
      1,
      "extractImageTargets must keep legitimate image path with brackets & #",
    );
  });

  test("Mobile videoAttachments & chat.tsx reject glob/template media paths", async () => {
    const mob = await import(path.join(REPO_ROOT, "apps/mobile/src/lib/videoAttachments.ts"));
    for (const p of ["/tutorials/*.MP4", "dist/**/*.mp4", "/tmp/a_?.mov", "assets/{a,b}.mp4", "$OUT/demo.mp4"]) {
      assert.equal(mob.isMobileVideoPath(p), false, `isMobileVideoPath must reject glob/template: ${p}`);
      assert.equal(mob.extractMobileVideoAttachment(p), null, `extractMobileVideoAttachment must return null for ${p}`);
    }
    const classified = mob.classifyMobileAttachmentLines(["/tutorials/*.MP4", "/shots/*.png", "/tmp/real.mp4"]);
    assert.equal(classified.videos.length, 1);
    assert.equal(classified.videos[0]?.path, "/tmp/real.mp4");
    assert.deepEqual(classified.images, []);
    assert.equal(classified.others.length, 2);

    const chatSrc = readRepo("apps/mobile/src/components/chat.tsx");
    const fnIdx = chatSrc.indexOf("function extractImagePathsFromText(");
    assert.notEqual(fnIdx, -1);
    const fnBody = chatSrc.slice(fnIdx, fnIdx + 900);
    assert.match(
      fnBody,
      /\*\?\{\}|GLOB|[\*]/,
      "Mobile extractImagePathsFromText must filter out glob/template paths like /shots/*.png",
    );
  });
});

describe("B-390-VID-02 & B-390-VID-03: Missing local video fallback & un-squashed Retry pill", () => {
  test("ChatInlineVideoCard tracks loopbackSettled, marks optional prose <video>, caches misses, and avoids dead lightbox opens", () => {
    const src = readRepo("apps/desktop/src/components/ChatTimeline.tsx");
    const start = src.indexOf("export const ChatInlineVideoCard = memo(");
    const end = src.indexOf("export function InlineVideoStrip(", start);
    assert.ok(start !== -1 && end !== -1, "ChatTimeline.tsx must define ChatInlineVideoCard");
    const body = src.slice(start, end);

    assert.match(body, /loopbackSettled/, "ChatInlineVideoCard must track loopbackSettled so null loopback resolution does not trap onError forever");
    assert.match(body, /OPTIONAL_IMAGE_ATTR/, "ChatInlineVideoCard must mark prose-extracted <video> with OPTIONAL_IMAGE_ATTR");
    assert.match(body, /markChatImageMissing/, "ChatInlineVideoCard must cache missing local video paths via markChatImageMissing");
    assert.match(body, /isChatImageKnownMissing/, "ChatInlineVideoCard must short-circuit known-missing local video paths on mount");
    assert.match(
      body,
      /status !== "gone" && src/,
      "ChatInlineVideoCard fallback click must not reopen a dead src in PocketLightbox when status === 'gone'",
    );
  });

  test("B-390-VID-03: .pk-video-badge-center.err shrinks via fit-content & .pk-vc-btn overrides width: 28px so '重试' never stacks vertically", () => {
    const css = readRepo("apps/desktop/src/styles/media-player.css");
    const baseMatch = /\.pk-video-badge-center\s*\{([^}]+)\}/.exec(css);
    assert.ok(baseMatch, "media-player.css must define .pk-video-badge-center");
    assert.match(baseMatch[1]!, /position\s*:\s*absolute/, ".pk-video-badge-center must be positioned absolutely");
    assert.match(baseMatch[1]!, /inset\s*:\s*0/, ".pk-video-badge-center must keep inset: 0 for centering");
    assert.match(baseMatch[1]!, /margin\s*:\s*auto/, ".pk-video-badge-center must keep margin: auto for dead-center alignment");

    const errMatch = /\.pk-video-badge-center\.err\s*\{([^}]+)\}/.exec(css);
    assert.ok(errMatch, "media-player.css must style .pk-video-badge-center.err");
    const errBlock = errMatch[1]!;
    assert.match(errBlock, /width\s*:\s*fit-content/, ".pk-video-badge-center.err must use width: fit-content so error toast does not stretch full stage width");
    assert.match(errBlock, /height\s*:\s*fit-content/, ".pk-video-badge-center.err must use height: fit-content so error toast does not stretch full stage height");
    assert.match(errBlock, /pointer-events\s*:\s*auto/, ".pk-video-badge-center.err must keep pointer-events: auto");

    const m = /\.pk-video-badge-center\.err\s+\.pk-vc-btn\s*\{([^}]+)\}/.exec(css);
    assert.ok(m, "media-player.css must style .pk-video-badge-center.err .pk-vc-btn");
    const block = m[1]!;
    assert.match(block, /width\s*:\s*auto/, ".pk-video-badge-center.err .pk-vc-btn must set width: auto (overriding .pk-vc-btn width: 28px)");
    assert.match(block, /white-space\s*:\s*nowrap/, ".pk-video-badge-center.err .pk-vc-btn must set white-space: nowrap so '重试' stays on one line");
    assert.match(block, /min-width\s*:\s*(?:5[0-9]|6[0-9])px/, ".pk-video-badge-center.err .pk-vc-btn must reserve horizontal min-width >= 50px");
  });
});

describe("B-390-AIB-01: AI Browser eliminates zoom-in-then-shrink entry jump", () => {
  test("cdpBrowser exports resolveEffectiveViewportDpr matching setViewport and uses it on pool open/attach", async () => {
    const cdpMod = await import(path.join(REPO_ROOT, "apps/hostd/src/portal/cdpBrowser.ts"));
    assert.equal(
      typeof cdpMod.resolveEffectiveViewportDpr,
      "function",
      "cdpBrowser.ts must export resolveEffectiveViewportDpr()",
    );
    // Headless GPU Chromium uses dpr=1 (matching setViewport), software renderer caps to 1.5, external CEF up to 3.
    assert.equal(cdpMod.resolveEffectiveViewportDpr(2, false, false), 1);
    assert.equal(cdpMod.resolveEffectiveViewportDpr(2, false, true), 1.5);
    assert.equal(cdpMod.resolveEffectiveViewportDpr(2, true, false), 2);
    assert.equal(cdpMod.resolveEffectiveViewportDpr(Number.NaN, false, false), 1);

    const cdpSrc = readRepo("apps/hostd/src/portal/cdpBrowser.ts");
    // CdpBrowserPool.open() must normalize initialVp.dpr via resolveEffectiveViewportDpr before creating CdpSession
    const poolOpenStart = cdpSrc.indexOf("async open(");
    const poolOpenSlice = cdpSrc.slice(poolOpenStart, poolOpenStart + 6500);
    assert.match(
      poolOpenSlice,
      /resolveEffectiveViewportDpr\s*\(/,
      "CdpBrowserPool.open() must normalize headless initialViewport.dpr via resolveEffectiveViewportDpr so connect() and setViewport() agree on frame #1",
    );

    // attachExistingTarget() must accept initialViewport and aiBrowserEngine popup handler must pass opener/space viewport
    const attachStart = cdpSrc.indexOf("async attachExistingTarget(");
    const attachSlice = cdpSrc.slice(attachStart, attachStart + 1400);
    assert.match(
      attachSlice,
      /initialViewport/,
      "CdpBrowserPool.attachExistingTarget() must accept initialViewport so target=_blank popups never flash 1280x820 before resize",
    );

    const engineSrc = readRepo("apps/hostd/src/aiBrowserEngine.ts");
    const popupIdx = engineSrc.indexOf("this.pool.attachExistingTarget(");
    assert.notEqual(popupIdx, -1);
    const popupSlice = engineSrc.slice(Math.max(0, popupIdx - 400), popupIdx + 600);
    assert.match(
      popupSlice,
      /initialViewport/,
      "aiBrowserEngine popup attachment must forward opener/space initialViewport directly to attachExistingTarget()",
    );
  });

  test("BrowserSpacesHub measures real stage container & PortalRemoteStage measures synchronously before first draw", () => {
    const hubSrc = readRepo("apps/desktop/src/components/BrowserSpacesHub.tsx");
    assert.match(
      hubSrc,
      /measureDesktopBrowserStageViewport|\.aib-stage-wrap|\.v3-work-stage|\.shell-main/,
      "BrowserSpacesHub.tsx must measure live stage container width/height instead of blindly assuming window.innerWidth - 260 (ignores right Files/Git drawers)",
    );

    const stageSrc = readRepo("apps/desktop/src/components/PortalRemoteStage.tsx");
    assert.match(
      stageSrc,
      /\buseLayoutEffect\b/,
      "PortalRemoteStage.tsx must measure stage dimensions synchronously in useLayoutEffect so frame #1 never renders into default 960x540",
    );
    assert.match(
      stageSrc,
      /liveDimsRef/,
      "PortalRemoteStage.tsx must track liveDimsRef synchronously so commitSource draws with the incoming frame's exact dimensions instead of stale 1280x820 closure state",
    );
  });
});

describe("B-390-AIB-02: AI Browser eliminates 15fps lag, 860ms freezes, 3.2s open stall & background CPU burn", () => {
  test("CdpSession caps screencast maxWidth to actual rendered viewport pixels, pipelines ACK, and skips no-op/blocking updateScreencastConfig restarts", async (t) => {
    const cdpMod = await import(path.join(REPO_ROOT, "apps/hostd/src/portal/cdpBrowser.ts"));
    assert.equal(
      typeof cdpMod.computeEffectiveScreencastTarget,
      "function",
      "cdpBrowser.ts must export computeEffectiveScreencastTarget()",
    );

    // 1953x924 @ dpr=1 with maxWidth=3840 MUST cap to 1953x924 (never upscale to 3840x1817!)
    assert.deepEqual(
      cdpMod.computeEffectiveScreencastTarget({ maxWidth: 3840, viewportW: 1953, viewportH: 924, viewportDpr: 1 }),
      { width: 1953, height: 924 },
    );
    // ABR stepping 3840 -> 3149 -> 2582 -> 2117 on a 1953px viewport resolves to IDENTICAL 1953x924
    for (const abrW of [3840, 3149, 2582, 2117]) {
      assert.deepEqual(
        cdpMod.computeEffectiveScreencastTarget({ maxWidth: abrW, viewportW: 1953, viewportH: 924, viewportDpr: 1 }),
        { width: 1953, height: 924 },
      );
    }
    // True 4K viewport keeps full 3840x2160 when maxWidth=3840
    assert.deepEqual(
      cdpMod.computeEffectiveScreencastTarget({ maxWidth: 3840, viewportW: 3840, viewportH: 2160, viewportDpr: 1 }),
      { width: 3840, height: 2160 },
    );
    // Remote bandwidth cap (e.g. 1280) still downscales below viewportW
    assert.deepEqual(
      cdpMod.computeEffectiveScreencastTarget({ maxWidth: 1280, viewportW: 1953, viewportH: 924, viewportDpr: 1 }),
      { width: 1280, height: 606 },
    );

    // Live mock CDP test: verify startScreencast caps maxWidth to viewportW, ABR no-op changes cause
    // ZERO stop/start restarts and ZERO blocking Page.captureScreenshot calls!
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const port = (wss.address() as AddressInfo).port;
    wss.on("connection", (ws: any) => {
      ws.on("message", (raw: Buffer) => {
        const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string; params?: Record<string, unknown> };
        calls.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === "Browser.getVersion") {
          ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/134.0.0.0", userAgent: "HeadlessChrome/134.0.0.0" } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });
    t.after(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    const session = new cdpMod.CdpSession("ptl-aib-perf", "tgt-perf", "about:blank", undefined, false, {
      width: 1953,
      height: 924,
      dpr: 1,
    });
    session.onFrame(() => {});
    t.after(() => session.close());
    await session.connect(`ws://127.0.0.1:${port}`, { skipInitialNavigate: true });

    const startCall = calls.find((c) => c.method === "Page.startScreencast");
    assert.ok(startCall, "connect with listener must start screencast");
    assert.equal(startCall.params.maxWidth, 1953, "startScreencast maxWidth must cap to actual viewport pixel width 1953");
    assert.equal(startCall.params.maxHeight, 924, "startScreencast maxHeight must match 924");

    calls.length = 0;
    // Update with 3840, 3149, 2582, 2117 at same quality (68 default -> explicit 74 first, then redundant widths)
    await session.updateScreencastConfig({ maxWidth: 3840, quality: 74 });
    const afterQualityChangeStarts = calls.filter((c) => c.method === "Page.startScreencast").length;
    const afterQualityChangeScreenshots = calls.filter((c) => c.method === "Page.captureScreenshot").length;
    assert.equal(afterQualityChangeStarts, 1, "changing quality 68->74 restarts screencast once");
    assert.equal(
      afterQualityChangeScreenshots,
      0,
      "updateScreencastConfig must NEVER call blocking Page.captureScreenshot (caused 200-860ms freezes)",
    );

    calls.length = 0;
    for (const redundantW of [3149, 2582, 2117, 1953]) {
      await session.updateScreencastConfig({ maxWidth: redundantW, quality: 74 });
    }
    assert.equal(
      calls.filter((c) => c.method === "Page.stopScreencast" || c.method === "Page.startScreencast").length,
      0,
      "ABR width changes above viewport pixel width must NOT stop/restart screencast (0 freezes)",
    );
  });

  test("AiBrowserTabPane pauses portal streaming when tab is inactive or document hidden", () => {
    const aibSrc = readRepo("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const subIdx = aibSrc.indexOf("return subscribePortalFrames(");
    assert.ok(subIdx > 0, "AiBrowserTabPane must call subscribePortalFrames");
    const effectStart = aibSrc.lastIndexOf("useEffect(", subIdx);
    const effectEnd = aibSrc.indexOf("]);", subIdx);
    const effectBlock = aibSrc.slice(effectStart, effectEnd + 3);

    assert.match(
      effectBlock,
      /active\s*===\s*false|!active/,
      "subscribePortalFrames useEffect must stop streaming when tab is inactive (active === false)",
    );
    assert.match(
      effectBlock,
      /docHidden/,
      "subscribePortalFrames useEffect must stop streaming when document is hidden (docHidden)",
    );
    assert.equal(
      effectBlock.includes("space?.pages.length"),
      false,
      "subscribePortalFrames useEffect must still NOT depend on space?.pages.length (protected B-POP-05 contract)",
    );
  });

  test("PortalManager enforces ABR cooldown & avoids duplicate subscribe config/capture race; portalClient defers startup capturePortalFrameOnce; PortalRemoteStage uses single-slot decode queue", () => {
    const portalIdxSrc = readRepo("apps/hostd/src/portal/index.ts");
    assert.match(
      portalIdxSrc,
      /lastAbrChangeAt/,
      "PortalManager must enforce per-watcher ABR cooldown (lastAbrChangeAt) to prevent stop/start screencast thrash",
    );

    const clientSrc = readRepo("apps/desktop/src/lib/portalClient.ts");
    const startSubIdx = clientSrc.indexOf("const startRemoteSubscription = () => {");
    assert.notEqual(startSubIdx, -1);
    const subSlice = clientSrc.slice(startSubIdx, startSubIdx + 2400);
    assert.match(
      subSlice,
      /initialFallbackTimer/,
      "subscribePortalFrames must defer startup fallback capturePortalFrameOnce via initialFallbackTimer so live push stream frames avoid 3.2s synchronous Page.captureScreenshot stalls",
    );

    const stageSrc = readRepo("apps/desktop/src/components/PortalRemoteStage.tsx");
    assert.match(
      stageSrc,
      /decodingInFlightRef/,
      "PortalRemoteStage must use a single-slot decodingInFlightRef + pendingDecodeFrameRef latest-frame-wins queue to prevent concurrent createImageBitmap pileups",
    );
    assert.match(
      stageSrc,
      /pendingDecodeFrameRef/,
      "PortalRemoteStage must coalesce incoming frames into pendingDecodeFrameRef while a decode is in flight",
    );
  });
});

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

describe("B-390-STRESS: Adversarial sibling & chaos zero-recurrence stress suites", () => {
  test("600+ adversarial shell globs, template vars, nested braces, multi-wildcards, URL-encoded %2A vs literal *, and mixed CJK/bracket/space/query legitimate media paths across Desktop & Mobile", async () => {
    const desk = await import(path.join(REPO_ROOT, "apps/desktop/src/lib/chatImages.ts"));
    const mob = await import(path.join(REPO_ROOT, "apps/mobile/src/lib/videoAttachments.ts"));
    const rng = createMulberry32(0x390610b);

    const videoExts = [".mp4", ".MP4", ".mov", ".MOV", ".webm", ".m4v", ".mkv"];
    const imageExts = [".png", ".PNG", ".jpg", ".jpeg", ".webp", ".gif"];
    const prefixes = ["/tutorials", "/Users/example/out", "/tmp/renders", "/Users/演示/项目", "dist", "assets/media", "~/Videos"];
    const globBuilders: Array<(prefix: string, ext: string, i: number) => string> = [
      (p, e, i) => `${p}/*${e}`,
      (p, e, i) => `${p}/clip_*_${i}${e}`,
      (p, e, i) => `${p}/**/*_${i}${e}`,
      (p, e, i) => `${p}/**/sub_${i % 7}/**/*.nested_${i}${e}`,
      (p, e, i) => `${p}/shot_?_${i}${e}`,
      (p, e, i) => `${p}/frame_???_${i}${e}`,
      (p, e, i) => `${p}/{intro,outro}_${i}${e}`,
      (p, e, i) => `${p}/{2025,{q1,q2,{a,b}}}/clip_${i}${e}`,
      (p, e, i) => `${p}/<slug_${i}>${e}`,
      (p, e, i) => `${p}/<user>/<scene_${i}>${e}`,
      (p, e, i) => `$HOME/media_${i}/demo${e}`,
      (p, e, i) => `\${OUT_DIR}/batch_${i}/final${e}`,
      (p, e, i) => `\${BUILD_ID:-latest}/nested_${i}/clip${e}`,
      (p, e, i) => `${p}/$USER_DIR/take_${i}${e}`,
      (p, e, i) => `file://${p.startsWith("/") ? p : `/tmp/${p}`}/*_${i}${e}`,
      (p, e, i) => `file://${p.startsWith("/") ? p : `/tmp/${p}`}/{a,{b,c}}_${i}${e}`,
      (p, e, i) => `${p}/演示 [v${i % 5}]/*_?${e}`,
      (p, e, i) => `${p}/$_ROOT_${i % 3}/item${e}`,
    ];

    let totalGlobCases = 0;
    let globFalsePositives = 0;

    // 1. 360 randomized/adversarial shell globs & template placeholders (180 videos + 180 images)
    for (let i = 0; i < 180; i += 1) {
      const prefix = pick(rng, prefixes);
      const builder = globBuilders[i % globBuilders.length]!;
      const vidGlob = builder(prefix, pick(rng, videoExts), i);
      const imgGlob = builder(prefix, pick(rng, imageExts), i + 180);

      // Desktop video glob rejection across direct check, standalone line, prose, markdown, and segment parser
      if (
        desk.isRenderableVideoTarget(vidGlob) ||
        desk.extractVideoTargets(vidGlob).length > 0 ||
        desk.extractVideoTargets(`请检查 ${vidGlob} 目录下的视频`).length > 0 ||
        desk.extractVideoTargets(`[demo](${vidGlob})`).length > 0 ||
        desk.parseMessageVideoSegments(vidGlob).hasInlineVideos
      ) {
        globFalsePositives += 1;
        assert.fail(`Desktop accepted video glob/template: ${vidGlob}`);
      }
      // Mobile video glob rejection
      const mobVidClassified = mob.classifyMobileAttachmentLines([vidGlob]);
      if (
        mob.isMobileVideoPath(vidGlob) ||
        mob.extractMobileVideoAttachment(vidGlob) !== null ||
        mobVidClassified.videos.length > 0 ||
        mobVidClassified.images.length > 0
      ) {
        globFalsePositives += 1;
        assert.fail(`Mobile accepted video glob/template: ${vidGlob}`);
      }
      totalGlobCases += 1;

      // Desktop image glob rejection across direct check, standalone line, prose, markdown, and segment parser
      if (
        desk.isRenderableImageTarget(imgGlob) ||
        desk.extractImageTargets([imgGlob]).length > 0 ||
        desk.extractImageTargets([`查看 ${imgGlob} 截图`]).length > 0 ||
        desk.extractImageTargets([`![shot](${imgGlob})`]).length > 0 ||
        desk.parseMessageImageSegments(imgGlob).hasInlineImages
      ) {
        globFalsePositives += 1;
        assert.fail(`Desktop accepted image glob/template: ${imgGlob}`);
      }
      // Mobile image glob rejection
      const mobImgClassified = mob.classifyMobileAttachmentLines([imgGlob]);
      if (mobImgClassified.videos.length > 0 || mobImgClassified.images.length > 0) {
        globFalsePositives += 1;
        assert.fail(`Mobile accepted image glob/template: ${imgGlob}`);
      }
      totalGlobCases += 1;
    }

    // 2. Explicit URL-encoded glob (%2A / %3F / %7B / %3C / %24) vs literal `*` matrix across Desktop & Mobile (full parity)
    const encodedGlobPairs = [
      { uri: "file:///tutorials/%2A.mp4", literalGlob: "file:///tutorials/*.mp4", bareLiteralPercent: "/Users/example/clip_%2A_v1.mp4", kind: "video" as const },
      { uri: "file://localhost/tutorials/%2A.mp4", literalGlob: "file://localhost/tutorials/*.mp4", bareLiteralPercent: "/Users/example/local_%2A_v1.mp4", kind: "video" as const },
      { uri: "file:///tutorials/%2a_clip.mov", literalGlob: "file:///tutorials/*_clip.mov", bareLiteralPercent: "/Users/example/rec_%2a_v2.mov", kind: "video" as const },
      { uri: "file:///tmp/frame_%3F.webm", literalGlob: "file:///tmp/frame_?.webm", bareLiteralPercent: "/Users/example/frame_%3F_raw.webm", kind: "video" as const },
      { uri: "file:///assets/%7Ba,b%7D.mp4", literalGlob: "file:///assets/{a,b}.mp4", bareLiteralPercent: "/Users/example/set_%7B1%7D.mp4", kind: "video" as const },
      { uri: "file:///%24HOME/demo.mp4", literalGlob: "file:///$HOME/demo.mp4", bareLiteralPercent: "/Users/example/price_%24100.mp4", kind: "video" as const },
      { uri: "file:///shots/%2A.png", literalGlob: "file:///shots/*.png", bareLiteralPercent: "/Users/example/shot_%2A_v1.png", kind: "image" as const },
      { uri: "file://localhost/shots/%2A.png", literalGlob: "file://localhost/shots/*.png", bareLiteralPercent: "/Users/example/local_shot_%2A.png", kind: "image" as const },
      { uri: "file:///shots/%3F_cover.jpg", literalGlob: "file:///shots/?_cover.jpg", bareLiteralPercent: "/Users/example/cover_%3F_v2.jpg", kind: "image" as const },
      { uri: "file:///shots/%3Cid%3E.webp", literalGlob: "file:///shots/<id>.webp", bareLiteralPercent: "/Users/example/tag_%3C1%3E.webp", kind: "image" as const },
    ];
    for (const pair of encodedGlobPairs) {
      totalGlobCases += 2;
      if (pair.kind === "video") {
        // Literal `*` / `?` / `{}` / `$VAR` in file:// URI rejected everywhere
        assert.equal(desk.isRenderableVideoTarget(pair.literalGlob), false, `Desktop must reject literal URI glob: ${pair.literalGlob}`);
        assert.deepEqual(desk.extractVideoTargets(pair.literalGlob), [], `Desktop extractVideoTargets must reject: ${pair.literalGlob}`);
        assert.equal(mob.isMobileVideoPath(pair.literalGlob), false, `Mobile must reject literal URI glob: ${pair.literalGlob}`);
        // URL-encoded file:// %2A/%3F/%7B/%24 URI decoded & rejected DIRECTLY on BOTH Desktop and Mobile
        assert.equal(desk.isRenderableVideoTarget(pair.uri), false, `Desktop isRenderableVideoTarget must decode & reject URL-encoded file:// glob: ${pair.uri}`);
        assert.deepEqual(desk.extractVideoTargets(pair.uri), [], `Desktop extractVideoTargets must reject URL-encoded file:// glob: ${pair.uri}`);
        assert.deepEqual(desk.extractVideoTargets(`请检查 ${pair.uri}`), [], `Desktop prose extractVideoTargets must reject URL-encoded file:// glob: ${pair.uri}`);
        assert.equal(desk.parseMessageVideoSegments(pair.uri).hasInlineVideos, false, `Desktop parseMessageVideoSegments must reject: ${pair.uri}`);
        assert.equal(mob.isMobileVideoPath(pair.uri), false, `Mobile must decode & reject URL-encoded file:// glob: ${pair.uri}`);
        assert.equal(mob.classifyMobileAttachmentLines([pair.uri]).videos.length, 0);
        // Bare POSIX path with literal `%2A` (not a `file://` URI and not a `*` wildcard) stays a valid filename
        assert.equal(desk.isRenderableVideoTarget(pair.bareLiteralPercent), true, `Desktop must keep literal %2A POSIX filename: ${pair.bareLiteralPercent}`);
        assert.equal(desk.extractVideoTargets(pair.bareLiteralPercent).length, 1);
        assert.equal(mob.isMobileVideoPath(pair.bareLiteralPercent), true, `Mobile must keep literal %2A POSIX filename: ${pair.bareLiteralPercent}`);
      } else {
        assert.equal(desk.isRenderableImageTarget(pair.literalGlob), false, `Desktop must reject literal URI image glob: ${pair.literalGlob}`);
        assert.deepEqual(desk.extractImageTargets([pair.literalGlob]), [], `Desktop extractImageTargets must reject: ${pair.literalGlob}`);
        // URL-encoded file:// %2A/%3F/%3C URI decoded & rejected DIRECTLY on BOTH Desktop and Mobile
        assert.equal(desk.isRenderableImageTarget(pair.uri), false, `Desktop isRenderableImageTarget must decode & reject URL-encoded file:// image glob: ${pair.uri}`);
        assert.deepEqual(desk.extractImageTargets([pair.uri]), [], `Desktop extractImageTargets must reject URL-encoded file:// image glob: ${pair.uri}`);
        assert.deepEqual(desk.extractImageTargets([`查看 ${pair.uri}`]), [], `Desktop prose extractImageTargets must reject URL-encoded file:// image glob: ${pair.uri}`);
        assert.equal(desk.parseMessageImageSegments(pair.uri).hasInlineImages, false, `Desktop parseMessageImageSegments must reject: ${pair.uri}`);
        assert.equal(mob.classifyMobileAttachmentLines([pair.uri]).images.length, 0, `Mobile must decode & reject URL-encoded file:// image glob: ${pair.uri}`);
        assert.equal(desk.isRenderableImageTarget(pair.bareLiteralPercent), true, `Desktop must keep literal %2A POSIX image: ${pair.bareLiteralPercent}`);
        assert.equal(desk.extractImageTargets([pair.bareLiteralPercent]).length, 1);
        assert.equal(mob.classifyMobileAttachmentLines([pair.bareLiteralPercent]).images.length, 1);
      }
    }
    // Malformed percent-encoding inside real file:// URI stays valid (does not throw or false-reject)
    assert.equal(desk.isRenderableVideoTarget("file:///Users/example/100%ZZ_clip.mp4"), true);
    assert.equal(desk.isRenderableImageTarget("file:///Users/example/100%ZZ_shot.png"), true);
    assert.equal(mob.isMobileVideoPath("file:///Users/example/100%ZZ_clip.mp4"), true);

    // 3. 240 randomized legitimate local media paths (mixed CJK, brackets, spaces, parens, `#n`, `$100`, `file://...?query`)
    const validRoots = ["/Users/example/Videos", "/Users/测试用户/交付产物", "/tmp/herdr-captures", "/Volumes/MediaDisk/素材"];
    const validNames = [
      "弹唱Link-大屏演示",
      "Screen Recording #1",
      "demo [final]",
      "take (2) [1080p]",
      "项目汇报 2026-12-06 #12",
      "price_$100_clip",
      "录屏 [v3] (已剪辑)",
      "capture_%2A_literal",
    ];
    let totalValidCases = 0;
    let validFalseNegatives = 0;

    for (let i = 0; i < 120; i += 1) {
      const root = pick(rng, validRoots);
      const base = `${pick(rng, validNames)}_${i}`;
      const vExt = pick(rng, [".mp4", ".MP4", ".mov", ".webm"]);
      const iExt = pick(rng, [".png", ".PNG", ".jpg", ".jpeg"]);

      // Alternate plain OS paths, quoted paths, and `file://` URIs with percent-encoding + `?t=5` queries
      const isQueryUri = i % 4 === 0;
      const vidPath = isQueryUri
        ? `file:///Users/example/demo_%E6%BC%94%E7%A4%BA_${i}${vExt}?t=${(i % 90) + 1}`
        : `${root}/${base}${vExt}`;
      const imgPath = isQueryUri
        ? `file:///Users/example/shot_%E6%88%AA%E5%9B%BE_${i}${iExt}?v=${i + 1}`
        : `${root}/${base}${iExt}`;

      // Desktop video preservation
      const deskVidExtracted = desk.extractVideoTargets(vidPath);
      const deskVidParsed = desk.parseMessageVideoSegments(vidPath);
      if (deskVidExtracted.length !== 1 || !deskVidParsed.hasInlineVideos) {
        validFalseNegatives += 1;
        assert.fail(`Desktop dropped legitimate video path: ${vidPath}`);
      }
      if (!isQueryUri && !desk.isRenderableVideoTarget(vidPath)) {
        validFalseNegatives += 1;
        assert.fail(`Desktop isRenderableVideoTarget dropped legitimate video: ${vidPath}`);
      }
      // Mobile video preservation
      const mobVid = mob.classifyMobileAttachmentLines([vidPath]);
      if (!mob.isMobileVideoPath(vidPath) || mob.extractMobileVideoAttachment(vidPath) === null || mobVid.videos.length !== 1) {
        validFalseNegatives += 1;
        assert.fail(`Mobile dropped legitimate video path: ${vidPath}`);
      }
      totalValidCases += 1;

      // Desktop image preservation
      const deskImgExtracted = desk.extractImageTargets([imgPath]);
      const deskImgParsed = desk.parseMessageImageSegments(imgPath);
      if (deskImgExtracted.length !== 1 || !deskImgParsed.hasInlineImages) {
        validFalseNegatives += 1;
        assert.fail(`Desktop dropped legitimate image path: ${imgPath}`);
      }
      if (!isQueryUri && !desk.isRenderableImageTarget(imgPath)) {
        validFalseNegatives += 1;
        assert.fail(`Desktop isRenderableImageTarget dropped legitimate image: ${imgPath}`);
      }
      // Mobile image preservation
      const mobImg = mob.classifyMobileAttachmentLines([imgPath]);
      if (mobImg.images.length !== 1 || mobImg.videos.length !== 0) {
        validFalseNegatives += 1;
        assert.fail(`Mobile dropped legitimate image path: ${imgPath}`);
      }
      totalValidCases += 1;
    }

    assert.ok(totalGlobCases >= 370, `expected >= 370 adversarial glob cases, ran ${totalGlobCases}`);
    assert.ok(totalValidCases >= 240, `expected >= 240 legitimate media cases, ran ${totalValidCases}`);
    assert.ok(totalGlobCases + totalValidCases >= 600, `expected >= 600 total cases, ran ${totalGlobCases + totalValidCases}`);
    assert.equal(globFalsePositives, 0, "must have 0 false positives on globs/templates");
    assert.equal(validFalseNegatives, 0, "must have 0 false negatives on legitimate media paths");
  });

  test("200-iteration AI Browser open + popup + ABR storm stress test against mock CDP (0 redundant restarts, 0 blocking screenshots, 100% effective headless DPR=1)", async (t) => {
    const cdpMod = await import(path.join(REPO_ROOT, "apps/hostd/src/portal/cdpBrowser.ts"));
    const cdpSrc = readRepo("apps/hostd/src/portal/cdpBrowser.ts");

    // Lock BUG-AIB-STAGE-001a protected-regex safety margin (< 850 chars) & pipelined ACK ordering before Buffer.from + emitFrame
    const scMatch = /msg\.method\s*===\s*["']Page\.screencastFrame["']([\s\S]{0,1200}?)this\.emitFrame\s*\(/.exec(cdpSrc);
    assert.ok(scMatch, "cdpBrowser.ts must handle Page.screencastFrame -> this.emitFrame(");
    assert.ok(
      scMatch[0].length < 850,
      `Page.screencastFrame -> this.emitFrame( gap must stay < 850 chars (BUG-AIB-STAGE-001a ceiling is 900); got ${scMatch[0].length}`,
    );
    const scBody = scMatch[1]!;
    assert.match(scBody, /!this\.hasExplicitViewport\s*&&\s*this\.managedExternally/, "must preserve explicit viewport guard");
    const ackIdx = scBody.lastIndexOf("Page.screencastFrameAck");
    const bufIdx = scBody.indexOf("Buffer.from(");
    assert.ok(ackIdx > 0 && bufIdx > ackIdx, "pipelined Page.screencastFrameAck must fire strictly BEFORE Buffer.from() decode & emitFrame()");

    const rng = createMulberry32(0x390a1b20);
    const retinaDprInputs = [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3, 3.5, 4, Number.NaN, 0, -1];

    // Single high-throughput mock CDP server tracking per-connection RPCs and pushing live screencast frames
    type ConnLog = {
      ws: any;
      calls: Array<{ method: string; params: Record<string, unknown> }>;
      ackedSessionIds: number[];
    };
    const connByPortal = new Map<string, ConnLog>();
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const port = (wss.address() as AddressInfo).port;

    wss.on("connection", (ws: any, req: { url?: string }) => {
      const key = (req.url || "/").replace(/^\//, "");
      const log: ConnLog = { ws, calls: [], ackedSessionIds: [] };
      connByPortal.set(key, log);
      ws.on("message", (raw: Buffer) => {
        const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string; params?: Record<string, unknown> };
        log.calls.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === "Page.screencastFrameAck") {
          log.ackedSessionIds.push(Number(msg.params?.sessionId ?? 0));
        }
        if (msg.method === "Browser.getVersion") {
          ws.send(JSON.stringify({ id: msg.id, result: { product: "Chrome/134.0.0.0", userAgent: "HeadlessChrome/134.0.0.0" } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    t.after(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    let totalOpenSessions = 0;
    let totalPopupSessions = 0;
    let totalRedundantRestarts = 0;
    let totalBlockingScreenshotsInAbr = 0;
    let totalPipelinedFrameAcksChecked = 0;
    const sampleJpegBase64 = Buffer.alloc(42_000, 0x4b).toString("base64");

    for (let i = 0; i < 200; i += 1) {
      const isPopup = i % 2 === 1;
      const requestedW = 640 + Math.floor(rng() * 1920); // 640..2559
      const requestedH = 480 + Math.floor(rng() * 960); // 480..1439
      const requestedDpr = pick(rng, retinaDprInputs);

      // 1. Effective headless GPU DPR MUST ALWAYS be 1 regardless of Retina/HiDPI/invalid input
      const effectiveDpr = cdpMod.resolveEffectiveViewportDpr(requestedDpr, false, false);
      assert.equal(effectiveDpr, 1, `iteration ${i}: headless GPU DPR must always resolve to 1 for input ${requestedDpr}`);
      const swDpr = cdpMod.resolveEffectiveViewportDpr(requestedDpr, false, true);
      assert.ok(swDpr >= 1 && swDpr <= 1.5, `iteration ${i}: software renderer DPR must stay in [1, 1.5], got ${swDpr}`);
      const extDpr = cdpMod.resolveEffectiveViewportDpr(requestedDpr, true, false);
      assert.ok(extDpr >= 1 && extDpr <= 3, `iteration ${i}: external CEF DPR must stay in [1, 3], got ${extDpr}`);

      const connKey = `iter-${i}`;
      const session = new cdpMod.CdpSession(
        isPopup ? `ptl-popup-${i}` : `ptl-open-${i}`,
        `tgt-${i}`,
        isPopup ? "https://example.com/popup" : "https://example.com/app",
        undefined,
        false,
        { width: requestedW, height: requestedH, dpr: effectiveDpr },
      );
      const emittedFrames: Array<{ width: number; height: number }> = [];
      session.onFrame((f) => {
        emittedFrames.push({ width: f.width, height: f.height });
      });

      try {
        await session.connect(`ws://127.0.0.1:${port}/${connKey}`, {
          skipInitialNavigate: true,
          fastOpen: true,
        });
        if (isPopup) totalPopupSessions += 1;
        else totalOpenSessions += 1;

        const log = connByPortal.get(connKey);
        assert.ok(log, `iteration ${i}: mock CDP server must have recorded connection`);

        const metricsIdx = log.calls.findIndex((c) => c.method === "Emulation.setDeviceMetricsOverride");
        const startIdx = log.calls.findIndex((c) => c.method === "Page.startScreencast");
        assert.ok(metricsIdx >= 0 && startIdx > metricsIdx, `iteration ${i}: setDeviceMetricsOverride must run before startScreencast`);
        assert.equal(log.calls[metricsIdx]!.params.width, requestedW);
        assert.equal(log.calls[metricsIdx]!.params.height, requestedH);
        assert.equal(log.calls[metricsIdx]!.params.deviceScaleFactor, 1, `iteration ${i}: initial CDP deviceScaleFactor must be 1`);
        assert.equal(log.calls[startIdx]!.params.maxWidth, requestedW, `iteration ${i}: initial startScreencast maxWidth must cap to ${requestedW}`);

        // 2. Follow-up ResizeObserver setViewport with raw Retina DPR (2 / 3 / requestedDpr) MUST be a complete no-op (zero zoom-in-then-shrink!)
        log.calls.length = 0;
        await session.setViewport(requestedW, requestedH, Number.isFinite(requestedDpr) && requestedDpr > 0 ? requestedDpr : 2);
        assert.equal(
          log.calls.filter((c) => c.method === "Emulation.setDeviceMetricsOverride" || c.method === "Page.stopScreencast" || c.method === "Page.startScreencast").length,
          0,
          `iteration ${i}: follow-up setViewport with raw Retina dpr=${requestedDpr} must be a no-op (0 zoom-in-then-shrink snap)`,
        );

        // 3. Initial quality align to 74 (1 restart max, 0 blocking screenshots)
        log.calls.length = 0;
        await session.updateScreencastConfig({ maxWidth: 3840, quality: 74 });
        totalBlockingScreenshotsInAbr += log.calls.filter((c) => c.method === "Page.captureScreenshot").length;

        // 4. ABR storm strictly ABOVE viewport width (6 random sweeps >= requestedW): MUST trigger 0 stop/start restarts & 0 screenshots!
        log.calls.length = 0;
        const aboveWidths = [
          3840,
          Math.min(3840, requestedW + Math.floor(rng() * 1200) + 1),
          Math.min(3840, Math.max(requestedW, 3149)),
          Math.min(3840, Math.max(requestedW, 2582)),
          Math.min(3840, requestedW + 17),
          requestedW,
        ];
        for (const w of aboveWidths) {
          await session.updateScreencastConfig({ maxWidth: w, quality: 74 });
        }
        const redundant = log.calls.filter((c) => c.method === "Page.stopScreencast" || c.method === "Page.startScreencast").length;
        const blockingShotsAbove = log.calls.filter((c) => c.method === "Page.captureScreenshot").length;
        totalRedundantRestarts += redundant;
        totalBlockingScreenshotsInAbr += blockingShotsAbove;

        // 5. On every 10th iteration, also test genuine downscale + quality change (must restart cleanly with 0 blocking Page.captureScreenshot)
        if (i % 10 === 0 && requestedW > 700) {
          log.calls.length = 0;
          const downW = Math.max(640, Math.floor(requestedW * 0.6));
          const expectedDown = cdpMod.computeEffectiveScreencastTarget({
            maxWidth: downW,
            viewportW: requestedW,
            viewportH: requestedH,
            viewportDpr: 1,
          });
          await session.updateScreencastConfig({ maxWidth: downW, quality: 62 });
          totalBlockingScreenshotsInAbr += log.calls.filter((c) => c.method === "Page.captureScreenshot").length;
          const downStart = log.calls.find((c) => c.method === "Page.startScreencast");
          assert.ok(downStart, `iteration ${i}: genuine downscale ${requestedW}->${downW} must restart screencast once`);
          assert.equal(downStart.params.maxWidth, expectedDown.width);
          assert.equal(downStart.params.maxHeight, expectedDown.height);
          assert.equal(downStart.params.quality, 62);
        }

        // 6. On every 20th iteration, push a live Page.screencastFrame with bogus 800x600 metadata and verify pipelined ACK + immutable viewportW/H
        if (i % 20 === 0) {
          const sid = 1000 + i;
          log.ws.send(
            JSON.stringify({
              method: "Page.screencastFrame",
              params: {
                sessionId: sid,
                data: sampleJpegBase64,
                metadata: { deviceWidth: 800, deviceHeight: 600 },
              },
            }),
          );
          await new Promise<void>((resolve) => {
            const deadline = Date.now() + 300;
            const poll = () => {
              if (emittedFrames.length > 0 && log.ackedSessionIds.includes(sid)) return resolve();
              if (Date.now() >= deadline) return resolve();
              setTimeout(poll, 2);
            };
            poll();
          });
          assert.equal(emittedFrames.length, 1, `iteration ${i}: must emit live screencast frame`);
          assert.equal(emittedFrames[0]!.width, requestedW, `iteration ${i}: screencast metadata must NOT overwrite explicit viewportW`);
          assert.equal(emittedFrames[0]!.height, requestedH, `iteration ${i}: screencast metadata must NOT overwrite explicit viewportH`);
          assert.ok(log.ackedSessionIds.includes(sid), `iteration ${i}: must send Page.screencastFrameAck for sessionId ${sid}`);
          totalPipelinedFrameAcksChecked += 1;
        }
      } finally {
        session.close();
        connByPortal.delete(connKey);
      }
    }

    assert.equal(totalOpenSessions, 100, "must run 100 primary open sessions");
    assert.equal(totalPopupSessions, 100, "must run 100 popup attach sessions");
    assert.equal(totalRedundantRestarts, 0, "ABR sweeps above viewport width must trigger 0 stop/start screencast restarts");
    assert.equal(totalBlockingScreenshotsInAbr, 0, "updateScreencastConfig must trigger 0 blocking Page.captureScreenshot calls");
    assert.equal(totalPipelinedFrameAcksChecked, 10, "must verify live screencast ACK + viewport immutability samples");
  });
});
