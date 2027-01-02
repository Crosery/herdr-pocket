/**
 * Deterministic unit + real Headless Chromium E2E regression suite for universal
 * media/file click handling, full-path display/copy, and consistent "外部打开" +
 * "在访达中显示" (Reveal in Finder) across all built-in media & file viewers.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_MEDIA_FILE_EXTS,
  MAX_INLINE_MATERIALIZE_BYTES,
  classifyMediaFileKind,
  deriveMediaFileName,
  isExtendedAudioPath,
  isExtendedImagePath,
  isExtendedVideoPath,
  isRasterImagePath,
  openFileExternally,
  resolveDisplayFullPath,
  revealFileInFolder,
  type UniversalMediaActionDeps,
} from "../src/lib/mediaFileActions.ts";
import { looksLikeClickableFilePath, parseFileTarget } from "../src/lib/openFileTarget.ts";
import { extractImageTargets, extractVideoTargets } from "../src/lib/chatImages.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

test("media extension registry and chat path extractors cover full image/video/audio formats", () => {
  const imageSamples = [
    "/workspace/demo/photo.png",
    "/workspace/demo/shot.heic",
    "/workspace/demo/live.HEIF",
    "/workspace/demo/scan.tiff",
    "/workspace/demo/preview.tif",
    "/workspace/demo/asset.jxl",
    "/workspace/demo/diagram.svg",
  ];
  const videoSamples = [
    "/workspace/demo/clip.mp4",
    "/workspace/demo/screen.mov",
    "/workspace/demo/demo.mkv",
    "/workspace/demo/reel.m4v",
    "/workspace/demo/capture.avi",
    "/workspace/demo/legacy.flv",
    "/workspace/demo/deck.wmv",
    "/workspace/demo/mobile.3gp",
  ];
  const audioSamples = [
    "/workspace/demo/voice.mp3",
    "/workspace/demo/lossless.flac",
    "/workspace/demo/note.ogg",
    "/workspace/demo/call.aac",
    "/workspace/demo/stream.opus",
    "/workspace/demo/memo.caf",
    "/workspace/demo/track.wma",
  ];

  for (const p of imageSamples) {
    assert.equal(isExtendedImagePath(p), true, `expected image: ${p}`);
    assert.equal(classifyMediaFileKind(p), "image", `expected kind=image: ${p}`);
    assert.equal(looksLikeClickableFilePath(p), true, `expected clickable: ${p}`);
    assert.ok(parseFileTarget(p, "/workspace/demo"), `expected parsed target: ${p}`);
  }
  assert.equal(isRasterImagePath("/workspace/demo/diagram.svg"), false);
  assert.equal(isRasterImagePath("/workspace/demo/shot.heic"), true);

  for (const p of videoSamples) {
    assert.equal(isExtendedVideoPath(p), true, `expected video: ${p}`);
    assert.equal(classifyMediaFileKind(p), "video", `expected kind=video: ${p}`);
    assert.equal(looksLikeClickableFilePath(p), true, `expected clickable: ${p}`);
    assert.ok(parseFileTarget(p, "/workspace/demo"), `expected parsed target: ${p}`);
  }

  for (const p of audioSamples) {
    assert.equal(isExtendedAudioPath(p), true, `expected audio: ${p}`);
    assert.equal(classifyMediaFileKind(p), "audio", `expected kind=audio: ${p}`);
    assert.equal(looksLikeClickableFilePath(p), true, `expected clickable: ${p}`);
    assert.ok(parseFileTarget(p, "/workspace/demo"), `expected parsed target: ${p}`);
  }

  assert.equal(classifyMediaFileKind("/workspace/demo/report.pdf"), "pdf");
  assert.equal(classifyMediaFileKind("/workspace/demo/notes.txt"), "other");
  assert.ok(ALL_MEDIA_FILE_EXTS.includes("heic"));
  assert.ok(ALL_MEDIA_FILE_EXTS.includes("mkv"));
  assert.ok(ALL_MEDIA_FILE_EXTS.includes("flv"));
  assert.ok(ALL_MEDIA_FILE_EXTS.includes("flac"));

  // Chat extractors recognize newly covered image & video extensions
  assert.deepEqual(extractImageTargets(["已保存 /workspace/demo/shot.heic 和 /workspace/demo/scan.tiff"]), [
    "/workspace/demo/shot.heic",
    "/workspace/demo/scan.tiff",
  ]);
  assert.deepEqual(extractVideoTargets(["导出了 /workspace/demo/clip.flv 与 /workspace/demo/demo.3gp"]), [
    "/workspace/demo/clip.flv",
    "/workspace/demo/demo.3gp",
  ]);
});

test("resolveDisplayFullPath and deriveMediaFileName normalize relative, file://, and absolute paths", () => {
  assert.equal(
    resolveDisplayFullPath({ path: "renders/final.mp4", agentCwd: "/workspace/demo" }),
    "/workspace/demo/renders/final.mp4",
  );
  assert.equal(
    resolveDisplayFullPath({ path: "../shared/clip.mkv", agentCwd: "/workspace/demo/sub" }),
    "/workspace/demo/shared/clip.mkv",
  );
  assert.equal(
    resolveDisplayFullPath({
      path: "renders/final.mp4",
      resolvedPath: "/workspace/demo/real/final.mp4",
      agentCwd: "/workspace/demo",
    }),
    "/workspace/demo/real/final.mp4",
  );
  assert.equal(
    resolveDisplayFullPath({ path: "file:///workspace/demo/my%20video.mov" }),
    "/workspace/demo/my video.mov",
  );
  assert.equal(
    resolveDisplayFullPath({ path: "~/Videos/demo.mp4" }),
    "~/Videos/demo.mp4",
  );
  assert.equal(
    deriveMediaFileName({ path: "/workspace/demo/renders/demo.mp4" }),
    "demo.mp4",
  );
  assert.equal(
    deriveMediaFileName({ fileName: "custom.mov", path: "/workspace/demo/raw.mp4" }),
    "custom.mov",
  );
});

function createMockDeps(overrides: Partial<UniversalMediaActionDeps> = {}) {
  const calls = {
    openLocal: [] as Array<{ path: string; agentCwd?: string }>,
    revealLocal: [] as Array<{ path: string; agentCwd?: string }>,
    materialized: [] as Array<{ fileName: string; bytesBase64: string; revealOnly: boolean }>,
    fetchedRemote: [] as Array<{ deviceId?: string; path: string; mediaUrl?: string | null }>,
    externalUrls: [] as string[],
    copied: [] as string[],
    toasts: [] as Array<{ msg: string; isErr?: boolean }>,
  };
  const deps: UniversalMediaActionDeps = {
    isNativeAvailable: () => true,
    getLocalHostId: async () => "host-local",
    openLocal: async (target) => { calls.openLocal.push({ path: target.path, agentCwd: target.agentCwd }); },
    revealLocal: async (target) => { calls.revealLocal.push({ path: target.path, agentCwd: target.agentCwd }); },
    materializeAndOpen: async (params) => {
      calls.materialized.push(params);
      return `/tmp/atmamis-media-open/${params.fileName}`;
    },
    fetchRemoteBytes: async (opts) => {
      calls.fetchedRemote.push({ deviceId: opts.deviceId, path: opts.path, mediaUrl: opts.mediaUrl });
      return new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    },
    openExternal: async (url) => { calls.externalUrls.push(url); },
    copyPath: async (text) => { calls.copied.push(text); return true; },
    detectPlatform: () => "macos",
    ...overrides,
  };
  const notify = (msg: string, isErr?: boolean) => { calls.toasts.push({ msg, isErr }); };
  return { deps, calls, notify };
}

test("openFileExternally & revealFileInFolder handle local cold-start, remote materialization, oversized limit, and Web/H5 fallback", async () => {
  // 1. Local file on cold start (`localHostId: null` -> eagerly resolved via getLocalHostId)
  {
    const { deps, calls, notify } = createMockDeps();
    const resOpen = await openFileExternally(
      { path: "videos/demo.mp4", agentCwd: "/workspace/demo", deviceId: "host-local", localHostId: null, notify },
      deps,
    );
    assert.equal(resOpen.ok, true);
    assert.equal(resOpen.mode, "local");
    assert.equal(calls.openLocal.length, 1);
    assert.equal(calls.openLocal[0]?.path, "videos/demo.mp4");
    assert.equal(calls.openLocal[0]?.agentCwd, "/workspace/demo");

    const resReveal = await revealFileInFolder(
      { path: "videos/demo.mp4", agentCwd: "/workspace/demo", deviceId: "host-local", localHostId: null, notify },
      deps,
    );
    assert.equal(resReveal.ok, true);
    assert.equal(resReveal.mode, "local");
    assert.equal(calls.revealLocal.length, 1);
    assert.equal(calls.revealLocal[0]?.path, "videos/demo.mp4");
  }

  // 2. Remote computer file on Tauri desktop -> fetches remote bytes & materializes to local temp for OS open / Finder reveal
  {
    const { deps, calls, notify } = createMockDeps();
    const resOpen = await openFileExternally(
      {
        path: "output/clip.mkv",
        agentCwd: "/remote/work",
        deviceId: "host-remote-2",
        agentKey: "host-remote-2/hc:t1",
        notify,
      },
      deps,
    );
    assert.equal(resOpen.ok, true);
    assert.equal(resOpen.mode, "remote_materialized");
    assert.equal(calls.materialized.length, 1);
    assert.equal(calls.materialized[0]?.fileName, "clip.mkv");
    assert.equal(calls.materialized[0]?.revealOnly, false);

    const resReveal = await revealFileInFolder(
      {
        path: "output/clip.mkv",
        agentCwd: "/remote/work",
        deviceId: "host-remote-2",
        agentKey: "host-remote-2/hc:t1",
        notify,
      },
      deps,
    );
    assert.equal(resReveal.ok, true);
    assert.equal(resReveal.mode, "remote_materialized");
    assert.equal(calls.materialized.length, 2);
    assert.equal(calls.materialized[1]?.revealOnly, true);
    assert.ok(calls.toasts.some((t) => t.msg.includes("在访达中显示")));
  }

  // 3. In-memory mediaUrl (blob:/data:) on desktop without local disk path -> fetches URL bytes & reveals in Finder
  {
    const { deps, calls, notify } = createMockDeps();
    const res = await revealFileInFolder(
      { mediaUrl: "data:image/png;base64,iVBORw0KGgo=", fileName: "assistant-shot.png", notify },
      deps,
    );
    assert.equal(res.ok, true);
    assert.equal(res.mode, "remote_materialized");
    assert.equal(calls.materialized[0]?.fileName, "assistant-shot.png");
    assert.equal(calls.materialized[0]?.revealOnly, true);
    assert.equal(calls.fetchedRemote[0]?.mediaUrl, "data:image/png;base64,iVBORw0KGgo=");
  }

  // 4. Oversized remote payload (> MAX_INLINE_MATERIALIZE_BYTES) fails honestly and falls back to copying full path
  {
    const { deps, calls, notify } = createMockDeps({
      fetchRemoteBytes: async () => new Uint8Array(MAX_INLINE_MATERIALIZE_BYTES + 1),
    });
    const res = await openFileExternally(
      {
        path: "renders/giant.mov",
        agentCwd: "/remote/work",
        deviceId: "host-remote-2",
        agentKey: "host-remote-2/hc:t1",
        notify,
      },
      deps,
    );
    assert.equal(res.ok, true);
    assert.equal(res.mode, "copied_path");
    assert.equal(calls.materialized.length, 0);
    assert.deepEqual(calls.copied, ["/remote/work/renders/giant.mov"]);
    assert.ok(calls.toasts.some((t) => t.msg.includes("已复制完整路径")));
  }

  // 5. Web / H5 non-Tauri runtime -> opens mediaUrl externally or copies full path with honest toast (zero silent failure)
  {
    const { deps, calls, notify } = createMockDeps({
      isNativeAvailable: () => false,
      detectPlatform: () => "web",
    });
    const resOpen = await openFileExternally(
      { path: "/workspace/demo/clip.mp4", mediaUrl: "https://pocket.example.com/media/clip.mp4", notify },
      deps,
    );
    assert.equal(resOpen.ok, true);
    assert.equal(resOpen.mode, "browser_fallback");
    assert.deepEqual(calls.externalUrls, ["https://pocket.example.com/media/clip.mp4"]);

    const resReveal = await revealFileInFolder(
      { path: "renders/clip.mp4", agentCwd: "/workspace/demo", notify },
      deps,
    );
    assert.equal(resReveal.ok, true);
    assert.equal(resReveal.mode, "copied_path");
    assert.deepEqual(calls.copied, ["/workspace/demo/renders/clip.mp4"]);
  }
});

test("real Headless Chromium (Light + Dark, Wide + Narrow): PocketLightbox, PocketVideoPlayer error, MediaExternalActionButtons, ChatDeliverableCard & ChatInlineVideoCard have zero clipping, zero occlusion, full path & real clicks", async (t) => {
  const sampleSvgDataUri =
    "data:image/svg+xml;charset=utf-8," +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#f472b6"/></svg>');

  const probeEntry = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import "/src/styles/tokens.css";
    import "/src/styles/app.css";
    import "/src/styles/lightbox.css";
    import "/src/styles/media-player.css";
    import "/src/styles/chat-video.css";
    import "/src/styles/chat-deliverables.css";
    import { PocketLightbox } from "/src/components/PocketLightbox.tsx";
    import { PocketVideoPlayer } from "/src/components/PocketMediaPlayer.tsx";
    import { MediaExternalActionButtons, MediaFullPathPill } from "/src/components/MediaExternalActions.tsx";
    import { ChatDeliverableCard } from "/src/components/ChatDeliverableCard.tsx";
    import { ChatInlineVideoCard } from "/src/components/ChatTimeline.tsx";

    window.__events = {
      lbOpenExternal: 0,
      lbRevealFinder: 0,
      lbOpenTab: 0,
      vidErrOpenExternal: 0,
      vidErrRevealFinder: 0,
      delivReveal: 0,
      delivOpen: [],
      inlineVideoOpen: [],
    };

    function Harness() {
      const [lbMode, setLbMode] = useState("closed");
      const lbItems = lbMode === "image"
        ? [{
            id: "img-1",
            name: "demo-render.png",
            fullPath: "/workspace/demo/shots/demo-render.png",
            sizeLabel: "240 KB",
            imageSrc: ${JSON.stringify(sampleSvgDataUri)},
            onOpenInTab: () => { window.__events.lbOpenTab++; },
            onOpenExternal: () => { window.__events.lbOpenExternal++; },
            onRevealInFolder: () => { window.__events.lbRevealFinder++; },
          }]
        : lbMode === "video"
          ? [{
              id: "vid-1",
              name: "demo-clip.mkv",
              fullPath: "/workspace/demo/renders/demo-clip.mkv",
              sizeLabel: "42 MB",
              onOpenInTab: () => { window.__events.lbOpenTab++; },
              onOpenExternal: () => { window.__events.lbOpenExternal++; },
              onRevealInFolder: () => { window.__events.lbRevealFinder++; },
              content: React.createElement(
                "div",
                { className: "chat-video-lightbox-stage" },
                React.createElement(PocketVideoPlayer, {
                  src: "data:video/mp4;base64,AAAA",
                  title: "demo-clip.mkv",
                  onOpenExternal: () => { window.__events.vidErrOpenExternal++; },
                  onRevealInFolder: () => { window.__events.vidErrRevealFinder++; },
                  revealLabel: "在访达中显示",
                }),
              ),
            }]
          : [];

      window.__setLbMode = (m) => setLbMode(m);

      return React.createElement(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: "16px", width: "100%", padding: "16px", overflow: "auto" } },
        React.createElement(
          "div",
          { className: "viewer-head", "data-testid": "harness-viewer-head" },
          React.createElement(MediaFullPathPill, { fullPath: "/workspace/demo/renders/demo-clip.mkv", className: "grow" }),
          React.createElement(MediaExternalActionButtons, {
            target: { path: "renders/demo-clip.mkv", agentCwd: "/workspace/demo", fileName: "demo-clip.mkv" },
            variant: "compact",
          }),
        ),
        React.createElement(ChatInlineVideoCard, {
          target: "renders/demo-clip.mkv",
          cwd: "/workspace/demo",
          deviceId: "host-remote-2",
          onOpenFile: (p) => window.__events.inlineVideoOpen.push(p),
        }),
        React.createElement(ChatDeliverableCard, {
          item: {
            kind: "file",
            id: "deliv-vid-1",
            version: 1,
            sessionKey: "codex:demo",
            createdAt: 1735689600000,
            token: "tok-media-demo",
            path: "renders/demo-clip.mkv",
            fileName: "demo-clip.mkv",
            mime: "video/x-matroska",
            sizeBytes: 44_040_192,
            title: "成品演示视频",
          },
          cwd: "/workspace/demo",
          onOpenFile: (p) => window.__events.delivOpen.push(p),
          onRevealPath: () => { window.__events.delivReveal++; },
        }),
        lbItems.length > 0
          ? React.createElement(PocketLightbox, {
              items: lbItems,
              index: 0,
              onIndexChange: () => {},
              onClose: () => setLbMode("closed"),
            })
          : null,
      );
    }

    window.run = () => {
      const mount = document.getElementById("test");
      mount.style.display = "block";
      mount.style.width = "100%";
      mount.style.height = "100vh";
      createRoot(mount).render(React.createElement(Harness));
      return true;
    };
  `;

  await runRendererProbe(
    t,
    {
      entry: probeEntry,
      entries: [
        "src/components/PocketLightbox.tsx",
        "src/components/PocketMediaPlayer.tsx",
        "src/components/MediaExternalActions.tsx",
        "src/components/ChatDeliverableCard.tsx",
        "src/components/ChatTimeline.tsx",
      ],
    },
    async (page) => {
      await page.setViewport(1280, 820);
      await page.evalJson("window.run()");
      await page.waitFor(`Boolean(document.querySelector('[data-testid="media-full-path-copy"]'))`);

      const inspectVisibleButtons = async (selector: string) =>
        page.evalJson<
          Array<{ id: string; text: string; inViewport: boolean; unoccluded: boolean; width: number; height: number }>
        >(`(() => {
          const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
          return nodes.map((btn) => {
            const r = btn.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            return {
              id: btn.getAttribute("data-testid") || btn.getAttribute("aria-label") || (btn.textContent || "").trim(),
              text: (btn.textContent || "").trim(),
              inViewport: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
              unoccluded: Boolean(hit && (btn === hit || btn.contains(hit))),
              width: Math.round(r.width),
              height: Math.round(r.height),
            };
          });
        })()`);

      // Check inline surfaces across Light + Dark and Wide + Narrow viewports
      for (const [vw, vh] of [
        [1280, 820],
        [520, 760],
      ] as const) {
        await page.setViewport(vw, vh);
        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
          const checks = await inspectVisibleButtons(
            '[data-testid="media-full-path-copy"], [data-testid="media-open-external-btn"], [data-testid="media-reveal-finder-btn"], [data-testid="chat-video-open-external-btn"], [data-testid="chat-video-reveal-finder-btn"], [data-testid="chat-deliverable-open-external-btn"], [data-testid="chat-deliverable-locate-btn"]',
          );
          assert.ok(checks.length >= 7, `${vw}x${vh} ${theme}: expected all 7 media action controls`);
          for (const c of checks) {
            assert.equal(c.inViewport, true, `${vw}x${vh} ${theme}: ${c.id} must not be clipped`);
            assert.equal(c.unoccluded, true, `${vw}x${vh} ${theme}: ${c.id} must not be occluded`);
            assert.ok(c.width > 0 && c.height > 0, `${vw}x${vh} ${theme}: ${c.id} must have non-zero size`);
          }
          const bodyText = await page.evalJson<string>(`document.getElementById("test")?.innerText || ""`);
          assert.equal(EMOJI_RE.test(bodyText), false, `${vw}x${vh} ${theme}: zero emoji allowed`);
          assert.ok(bodyText.includes("/workspace/demo/renders/demo-clip.mkv"), `${vw}x${vh} ${theme}: full path must be visible`);
        }
      }

      // Open image PocketLightbox across Light & Dark and verify full path + 外部打开 + 在访达中显示 + 内置打开 clicks
      await page.setViewport(1280, 820);
      await page.evalJson(`window.__setLbMode("image")`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="lightbox-open-external-btn"]'))`);
      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
        const lbChecks = await inspectVisibleButtons(
          '[data-testid="lightbox-full-path"], [data-testid="lightbox-open-tab-btn"], [data-testid="lightbox-open-external-btn"], [data-testid="lightbox-reveal-finder-btn"]',
        );
        assert.equal(lbChecks.length, 4, `${theme}: expected 4 lightbox media path/action controls`);
        for (const c of lbChecks) {
          assert.equal(c.inViewport, true, `${theme}: lightbox ${c.id} must not be clipped`);
          assert.equal(c.unoccluded, true, `${theme}: lightbox ${c.id} must not be occluded`);
        }
      }
      await page.evalJson(`document.querySelector('[data-testid="lightbox-open-external-btn"]').click()`);
      await page.evalJson(`document.querySelector('[data-testid="lightbox-reveal-finder-btn"]').click()`);
      await page.evalJson(`document.querySelector('[data-testid="lightbox-open-tab-btn"]').click()`);
      const afterImageLb = await page.evalJson<{ lbOpenExternal: number; lbRevealFinder: number; lbOpenTab: number }>(`window.__events`);
      assert.equal(afterImageLb.lbOpenExternal, 1);
      assert.equal(afterImageLb.lbRevealFinder, 1);
      assert.equal(afterImageLb.lbOpenTab, 1);

      // Switch to video PocketLightbox with undecodable data URI -> verify PocketVideoPlayer error overlay renders clickable External Open & Finder buttons
      await page.evalJson(`window.__setLbMode("video")`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="video-error-open-external"]'))`);
      const errChecks = await inspectVisibleButtons(
        '[data-testid="video-error-open-external"], [data-testid="video-error-reveal-finder"], [data-testid="lightbox-open-external-btn"], [data-testid="lightbox-reveal-finder-btn"]',
      );
      assert.equal(errChecks.length, 4);
      for (const c of errChecks) {
        assert.equal(c.inViewport, true, `video error ${c.id} must not be clipped`);
        assert.equal(c.unoccluded, true, `video error ${c.id} must not be occluded`);
      }
      await page.evalJson(`document.querySelector('[data-testid="video-error-open-external"]').click()`);
      await page.evalJson(`document.querySelector('[data-testid="video-error-reveal-finder"]').click()`);
      await page.evalJson(`window.__setLbMode("closed")`);
      await page.waitFor(`!document.querySelector('.pk-lb-backdrop')`);

      // Click fallback inline video card & deliverable card locate button
      await page.evalJson(`document.querySelector('.chat-video-fallback').click()`);
      await page.evalJson(`document.querySelector('[data-testid="chat-deliverable-locate-btn"]').click()`);
      const finalEvents = await page.evalJson<{
        vidErrOpenExternal: number;
        vidErrRevealFinder: number;
        delivReveal: number;
        inlineVideoOpen: string[];
      }>(`window.__events`);
      assert.equal(finalEvents.vidErrOpenExternal, 1);
      assert.equal(finalEvents.vidErrRevealFinder, 1);
      assert.equal(finalEvents.delivReveal, 1);
      assert.deepEqual(finalEvents.inlineVideoOpen, ["renders/demo-clip.mkv"]);
    },
  );
});
