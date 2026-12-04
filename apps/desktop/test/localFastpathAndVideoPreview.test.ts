import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "" };
    }
    if (/\.(?:png|webp|svg|jpg|jpeg)$/.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  extractVideoTargets,
  parseMessageVideoSegments,
  parseOutgoingMessageSegments,
} = await import("../src/lib/chatImages.ts");
const { DirectLink, isLoopbackAddr } = await import("../src/lib/direct.ts");
const {
  MAX_INLINE_VIDEO_PREVIEW_BYTES,
  hydrateAttachment,
  serializeAttachment,
  shouldSkipVideoPreview,
} = await import("../src/lib/dropPreview.ts");
const { stageOsDraggedItems } = await import("../src/lib/finderDrop.ts");
const { localHostIdStore } = await import("../src/lib/fonts.ts");
const { directRetryBackoffMs } = await import("../src/lib/relay.ts");
const { classifyUploadMode, formatUploadProgressLabel } = await import("../src/lib/uploadLargeFile.ts");
const { previewsInLightbox } = await import("../src/components/DropRail.tsx");
const { ChatInlineVideoCard, ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");
import type { ChatRow } from "../src/lib/chatFold.ts";

test("local loopback & local host NEVER classify as remote P2P or show (P2P直连)", () => {
  assert.equal(isLoopbackAddr("127.0.0.1"), true);
  assert.equal(isLoopbackAddr("localhost"), true);
  assert.equal(isLoopbackAddr("::1"), true);
  assert.equal(isLoopbackAddr("[::1]"), true);
  assert.equal(isLoopbackAddr("192.168.1.25"), false);
  assert.equal(isLoopbackAddr("10.0.0.5"), false);

  assert.equal(classifyUploadMode({ isLocalHost: true, viaDirect: true }), "local");
  assert.equal(classifyUploadMode({ isLocalHost: false, isLoopbackEndpoint: true, viaDirect: true }), "local");
  assert.equal(classifyUploadMode({ isLocalHost: false, isLoopbackEndpoint: false, viaDirect: true }), "p2p");
  assert.equal(classifyUploadMode({ isLocalHost: false, isLoopbackEndpoint: false, viaDirect: false }), "relay");

  const localLabel = formatUploadProgressLabel("recording.mp4", 99, "local");
  assert.ok(localLabel.includes("本机直传"), `expected 本机直传, got ${localLabel}`);
  assert.equal(localLabel.includes("P2P"), false, "local upload must NEVER mention P2P");

  assert.equal(formatUploadProgressLabel("recording.mp4", 64, "p2p"), "正在上传 recording.mp4 · 64% (P2P直连)");
  assert.equal(formatUploadProgressLabel("recording.mp4", 42, "relay"), "正在上传 recording.mp4 · 42% (中继上传)");
});

test("DirectLink.open with preferLoopback never falls through to WebRTC STUN when offer is null", async () => {
  let webrtcSignaled = false;
  await assert.rejects(
    () =>
      DirectLink.open(
        "host-local-1",
        null,
        {
          onStream: () => {},
          onClose: () => {},
        },
        {
          preferLoopback: true,
          signalWebRtc: async () => {
            webrtcSignaled = true;
            return { type: "answer", sdp: "" };
          },
        },
      ),
    /本机直连引导不可用/,
  );
  assert.equal(webrtcSignaled, false, "preferLoopback must never invoke WebRTC STUN signaling");

  // Local backoff starts fast (200ms) and caps at 5s; remote starts at 5s and caps at 60s.
  assert.equal(directRetryBackoffMs(1, true), 200);
  assert.equal(directRetryBackoffMs(2, true), 400);
  assert.equal(directRetryBackoffMs(10, true), 5_000);
  assert.equal(directRetryBackoffMs(1, false), 5_000);
  assert.equal(directRetryBackoffMs(10, false), 60_000);
});

test("152 MB local Mac video keeps pocket-local previewUrl across staging, hydration, and lightbox preview", () => {
  // 2-arg contract remains intact for non-streamable callers
  assert.equal(shouldSkipVideoPreview("video", MAX_INLINE_VIDEO_PREVIEW_BYTES + 1), true);
  assert.equal(shouldSkipVideoPreview("video", 159_311_882, { streamable: true }), false);

  const staged = stageOsDraggedItems(
    [],
    [
      {
        path: "/tmp/demo-capture-152mb.mp4",
        name: "demo-capture-152mb.mp4",
        isDir: false,
        size: 159_311_882,
      },
    ],
    6,
  );
  assert.equal(staged.added.length, 1);
  const item = staged.added[0]!;
  assert.equal(item.kind, "video");
  assert.equal(item.hostRef, "/tmp/demo-capture-152mb.mp4");
  assert.equal(
    item.previewUrl,
    "pocket-local://localhost/file?path=%2Ftmp%2Fdemo-capture-152mb.mp4",
  );
  // Clicking local OS-picked/Finder-dropped video opens PocketLightbox instead of dead-clicking
  assert.equal(previewsInLightbox(item, true), true);

  // Serializing & hydrating restores pocket-local:// previewUrl for videos too
  const hydrated = hydrateAttachment(serializeAttachment(item));
  assert.equal(hydrated.kind, "video");
  assert.equal(
    hydrated.previewUrl,
    "pocket-local://localhost/file?path=%2Ftmp%2Fdemo-capture-152mb.mp4",
  );
});

test("chatImages extracts local video targets, respects fences/filters, and parses outgoing video segments", () => {
  const mixed = [
    "看下这段录屏 /tmp/demo-video.mp4 和 `assets/clip.webm`",
    '还有带空格的 "/tmp/Screen Recording 2026.mov"',
    "```bash",
    "ffmpeg -i /tmp/inside-code-fence.mp4 out.mp4",
    "```",
    "忽略外链 https://pocket.example.com/demo.mp4 和 /api/v1/stream.mp4 和 .../elided.mp4",
  ].join("\n");

  const targets = extractVideoTargets(mixed);
  assert.deepEqual(targets, [
    "/tmp/demo-video.mp4",
    "assets/clip.webm",
    "/tmp/Screen Recording 2026.mov",
  ]);

  const segs = parseMessageVideoSegments("前面文案\n/tmp/demo-video.mp4\n后面说明", {
    respectCodeFences: true,
    splitInlinePaths: true,
  });
  assert.equal(segs.hasInlineVideos, true);
  assert.deepEqual(segs.segments, [
    { kind: "text", text: "前面文案" },
    { kind: "videos", targets: ["/tmp/demo-video.mp4"], replacedLine: true },
    { kind: "text", text: "后面说明" },
  ]);

  const outgoing = parseOutgoingMessageSegments(
    "请分析这个视频\n[视频 #1]",
    [
      {
        id: "att-vid-1",
        name: "capture.mp4",
        kind: "video",
        size: 159_311_882,
        hostRef: "/tmp/capture.mp4",
        previewUrl: "pocket-local://localhost/file?path=%2Ftmp%2Fcapture.mp4",
        placeholder: "[视频 #1]",
      },
    ],
  );
  assert.equal(outgoing.hasInlineVideos, true);
  assert.equal(outgoing.consumedAttachmentIds.has("att-vid-1"), true);
  assert.equal(outgoing.segments.length, 2);
  assert.equal(outgoing.segments[1]!.kind, "videos");
});

test("ChatTimelineRows and ChatInlineVideoCard render real <video> controls for local & outgoing videos", () => {
  const prevLocal = localHostIdStore.get();
  const prevWin = (globalThis as { window?: unknown }).window;
  try {
    localHostIdStore.set("host-local-1");
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {},
      addEventListener() {},
      removeEventListener() {},
    };

    const rows: ChatRow[] = [
      {
        kind: "user",
        id: "u-vid-1",
        text: "帮我看看这段录屏",
        ts: 1_700_000_000_000,
        attachedLines: ["/tmp/recording-152mb.mp4"],
        attachedCount: 1,
      },
      {
        kind: "assistant",
        id: "a-vid-1",
        text: "已导出演示视频 /tmp/rendered-demo.webm 请查收。",
        ts: 1_700_000_005_000,
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, {
        rows,
        subs: [],
        agentKey: "host-local-1/hc:t1",
        deviceId: "host-local-1",
        cwd: "/tmp",
      }),
    );

    assert.match(html, /<video\b[^>]*class="chat-video-el"/, "must render inline <video> element");
    assert.match(html, /controls=""/, "video must expose playback controls");
    assert.match(html, /playsInline=""|playsinline=""/i, "video must set playsInline");
    assert.match(html, /preload="metadata"/, "video must preload metadata only (no full 152 MB fetch)");
    assert.match(
      html,
      /pocket-local:\/\/localhost\/file\?path=%2Ftmp%2Frecording-152mb\.mp4/,
      "local Mac video must stream straight from pocket-local://",
    );
    assert.match(
      html,
      /pocket-local:\/\/localhost\/file\?path=%2Ftmp%2Frendered-demo\.webm/,
      "assistant video path must also render inline <video>",
    );
    assert.match(html, /recording-152mb\.mp4/);
    assert.match(html, /MP4/);
    assert.match(html, /放大播放 recording-152mb\.mp4/);
    assert.doesNotMatch(html, /已附带 1 个文件/, "video must not downgrade to generic paperclip fallback");

    // Outgoing preview card with blob/local previewUrl renders <video> + size badge immediately
    const outgoingHtml = renderToStaticMarkup(
      React.createElement(ChatInlineVideoCard, {
        target: "/tmp/capture.mov",
        name: "capture.mov",
        previewUrl: "blob:local-capture-preview",
        sizeBytes: 159_311_882,
        deviceId: "host-local-1",
      }),
    );
    assert.match(outgoingHtml, /<video\b[^>]*src="blob:local-capture-preview"/);
    assert.match(outgoingHtml, /MOV/);
    assert.match(outgoingHtml, /152 MB/);

    // Also works when localHostIdStore is set without __TAURI_INTERNALS__ (SSR / pre-bridge render)
    (globalThis as { window?: unknown }).window = {
      addEventListener() {},
      removeEventListener() {},
    };
    const ssrNoBridgeHtml = renderToStaticMarkup(
      React.createElement(ChatTimelineRows, {
        rows,
        subs: [],
        agentKey: "host-local-1/hc:t1",
        deviceId: "host-local-1",
        cwd: "/tmp",
      }),
    );
    assert.match(ssrNoBridgeHtml, /<video\b[^>]*class="chat-video-el"/);
    assert.match(ssrNoBridgeHtml, /pocket-local:\/\/localhost\/file\?path=%2Ftmp%2Frecording-152mb\.mp4/);

    // Remote/offline fallback without previewUrl or agentKey degrades safely to clickable video card
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(ChatInlineVideoCard, {
        target: "/remote/clip.mp4",
        deviceId: "host-remote-2",
        onOpenFile: () => {},
      }),
    );
    assert.match(fallbackHtml, /chat-video-fallback/);
    assert.match(fallbackHtml, /clip\.mp4/);

    // CSS guardrail: Pocket tokenized, focus-visible ring, reduced-motion, no hard-coded pure white/black
    const css = readFileSync(new URL("../src/styles/chat-video.css", import.meta.url), "utf8");
    assert.match(css, /var\(--ring-focus\)/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    assert.doesNotMatch(css, /#fff\b|#ffffff\b|#000\b|#000000\b/i);
  } finally {
    localHostIdStore.set(prevLocal);
    if (prevWin === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWin;
    }
  }
});
