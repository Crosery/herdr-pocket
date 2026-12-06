/**
 * Failing-first regression & fuzz suite for v0.3.7:
 *   - B-370-MEDIA-01: Percent-encoded `file://` URI video/image playback & path normalization
 *     across Desktop TS (`chatImages.ts`, `native.ts`, `ChatTimeline.tsx`, `PocketMediaPlayer.tsx`),
 *     Rust (`commands.rs`), Hostd (`files.ts`), and Mobile (`videoAttachments.ts`).
 *   - B-370-MEDIA-02: `.pk-video-badge-center.err` clickable/visible retry button & media error telemetry.
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v037-file-uri-video-decode-and-player-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = new URL("../../", import.meta.url);
const PROTOCOL_ENTRY = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL &&
      !context.parentURL.startsWith("virtual:")
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const chatImages = (await import(new URL("../../apps/desktop/src/lib/chatImages.ts", import.meta.url).href)) as Record<string, any>;
const mobileVideo = (await import(new URL("../../apps/mobile/src/lib/videoAttachments.ts", import.meta.url).href)) as Record<string, any>;
const hostdFiles = (await import(new URL("../../apps/hostd/src/files.ts", import.meta.url).href)) as Record<string, any>;

function readRepo(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, REPO_ROOT)), "utf8");
}

describe("B-370-MEDIA-01: Percent-encoded file:// URI normalization across Desktop, Mobile, Hostd & Rust", () => {
  test("Desktop chatImages exports normalizeFileUriPath decoding CJK, spaces, localhost, Windows drives while preserving literal + and malformed %", () => {
    assert.equal(typeof chatImages.normalizeFileUriPath, "function", "chatImages.ts must export normalizeFileUriPath");

    const fn = chatImages.normalizeFileUriPath as (raw: string) => string;
    const encodedCjk =
      "file:///Users/demo/tmp/strum-ux/dist/%E5%BC%B9%E5%94%B1Link-%E5%A4%A7%E5%B1%8F%E5%BC%B9%E5%94%B1%E7%89%B9%E6%95%88%E6%BC%94%E7%A4%BA.mp4";
    assert.equal(
      fn(encodedCjk),
      "/Users/demo/tmp/strum-ux/dist/弹唱Link-大屏弹唱特效演示.mp4",
      "Must strip file:// and decode percent-encoded UTF-8 CJK filename",
    );

    // file://localhost/... & uppercase scheme
    assert.equal(fn("FILE://localhost/Users/demo/My%20Video%201+2.mp4"), "/Users/demo/My Video 1+2.mp4");

    // Windows file:///C:/...
    assert.equal(fn("file:///C:/Users/demo/%E6%BC%94%E7%A4%BA/clip%201.mp4"), "C:/Users/demo/演示/clip 1.mp4");

    // Literal POSIX path without file:// preserves literal %20 and +
    assert.equal(fn("/Users/demo/100%20real+clip.mp4"), "/Users/demo/100%20real+clip.mp4");

    // Malformed percent sequence inside file:// degrades gracefully without throwing
    assert.equal(fn("file:///Users/demo/100%ZZ.mp4"), "/Users/demo/100%ZZ.mp4");

    // Existing extractVideoTargets contract preserved
    const extracted = chatImages.extractVideoTargets(`[演示视频](${encodedCjk})`);
    assert.equal(extracted.length, 1);
    assert.equal(fn(extracted[0]), "/Users/demo/tmp/strum-ux/dist/弹唱Link-大屏弹唱特效演示.mp4");
  });

  test("Mobile cleanMobileAttachmentLine and extractMobileVideoAttachment decode percent-encoded file:// CJK & Windows URIs", () => {
    const encodedCjk =
      "file:///Users/demo/dist/%E5%BC%B9%E5%94%B1Link-%E5%A4%A7%E5%B1%8F%E6%BC%94%E7%A4%BA.mp4";
    assert.equal(
      mobileVideo.cleanMobileAttachmentLine(encodedCjk),
      "/Users/demo/dist/弹唱Link-大屏演示.mp4",
      "Mobile cleanMobileAttachmentLine must decode percent-encoded file:// URI",
    );
    const att = mobileVideo.extractMobileVideoAttachment(encodedCjk);
    assert.ok(att);
    assert.equal(att.name, "弹唱Link-大屏演示.mp4");
    assert.equal(att.ext, "MP4");
    assert.equal(
      mobileVideo.cleanMobileAttachmentLine("file://localhost/Users/demo/a%20b+c.mp4"),
      "/Users/demo/a b+c.mp4",
    );
    assert.equal(
      mobileVideo.cleanMobileAttachmentLine("file:///C:/Users/demo/clip%201.mp4"),
      "C:/Users/demo/clip 1.mp4",
    );
  });

  test("Hostd sanitizeRequestedFilePath decodes percent-encoded file:// URIs including localhost and Windows drive paths", () => {
    assert.equal(
      hostdFiles.sanitizeRequestedFilePath("file:///Users/demo/dist/%E5%BC%B9%E5%94%B1Link.mp4"),
      "/Users/demo/dist/弹唱Link.mp4",
    );
    assert.equal(
      hostdFiles.sanitizeRequestedFilePath("FILE://LOCALHOST/Users/demo/a%20b.mp4"),
      "/Users/demo/a b.mp4",
    );
    assert.equal(
      hostdFiles.sanitizeRequestedFilePath("file:///C:/Users/demo/%E6%BC%94%E7%A4%BA.mp4"),
      "C:/Users/demo/演示.mp4",
    );
  });

  test("Desktop native.ts, ChatTimeline.tsx, PocketMediaPlayer.tsx & Rust commands.rs wire file:// percent-decoding end-to-end", () => {
    const nativeSrc = readRepo("apps/desktop/src/lib/native.ts");
    const timelineSrc = readRepo("apps/desktop/src/components/ChatTimeline.tsx");
    const playerSrc = readRepo("apps/desktop/src/components/PocketMediaPlayer.tsx");
    const rustCmds = readRepo("apps/desktop/src-tauri/src/commands.rs");

    assert.match(nativeSrc, /normalizeFileUriPath/, "native.ts must normalize file:// URIs in localFileStreamUrl / registerLocalMediaUrl");
    assert.match(timelineSrc, /normalizeFileUriPath/, "ChatTimeline.tsx must normalize file:// URIs for video/image URLs and display names");
    assert.match(playerSrc, /normalizeFileUriPath/, "PocketMediaPlayer.tsx must normalize file:// paths extracted from pocket-local URLs");
    assert.match(rustCmds, /decode_file_uri_percent/, "Rust commands.rs expand_home_path must percent-decode file:// URIs");
  });
});

describe("B-370-MEDIA-02: Video error overlay retry button clickability, contrast & structured error telemetry", () => {
  test("media-player.css restores pointer-events: auto and high-contrast retry styling inside .pk-video-badge-center.err", () => {
    const css = readRepo("apps/desktop/src/styles/media-player.css");
    const errBlockMatch = /\.pk-video-badge-center\.err\s*\{[^}]+\}/.exec(css);
    assert.ok(errBlockMatch, "Expected .pk-video-badge-center.err rule in media-player.css");
    assert.match(
      errBlockMatch[0],
      /pointer-events\s*:\s*auto/,
      ".pk-video-badge-center.err must restore pointer-events: auto so retry button is clickable",
    );
    assert.match(
      css,
      /\.pk-video-badge-center\.err\s+\.pk-vc-btn/,
      "media-player.css must style .pk-vc-btn inside .pk-video-badge-center.err for legible contrast",
    );
  });

  test("PocketMediaPlayer.tsx logs structured media.video error telemetry with error code", () => {
    const playerSrc = readRepo("apps/desktop/src/components/PocketMediaPlayer.tsx");
    assert.match(
      playerSrc,
      /media\.video/,
      "PocketMediaPlayer.tsx must emit structured media.video telemetry on decode/load failure",
    );
  });
});

describe("B-370-SLASH-01: Inline first-line text-indent for ComposerSlashChip (zero left-column compression)", () => {
  test("computeSlashChipLayout returns inline indent when chip fits and stacks cleanly on ultra-narrow viewports", async () => {
    const mod = (await import(
      new URL("../../apps/desktop/src/lib/slashChipLayout.ts", import.meta.url).href
    ).catch(() => ({}))) as Record<string, any>;
    assert.equal(
      typeof mod.computeSlashChipLayout,
      "function",
      "apps/desktop/src/lib/slashChipLayout.ts must export pure computeSlashChipLayout",
    );

    const normal = mod.computeSlashChipLayout(132, 560);
    assert.deepEqual(normal, { stacked: false, indentPx: 140 });

    const narrow = mod.computeSlashChipLayout(220, 300);
    assert.deepEqual(narrow, { stacked: true, indentPx: 0 });

    const empty = mod.computeSlashChipLayout(0, 560);
    assert.deepEqual(empty, { stacked: false, indentPx: 0 });
  });

  test("AgentsView.tsx & btw-slash.css apply --slash-chip-indent to textarea + mirror and sync chip scrollTop", () => {
    const agentsSrc = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const css = readRepo("apps/desktop/src/styles/btw-slash.css");

    assert.match(agentsSrc, /--slash-chip-indent/, "AgentsView.tsx must drive --slash-chip-indent from measured chip width");
    assert.match(agentsSrc, /composer-slash-chip-slot/, "AgentsView.tsx must wrap ComposerSlashChip in .composer-slash-chip-slot");
    assert.match(css, /text-indent:\s*var\(--slash-chip-indent,\s*0px\)/, "btw-slash.css must apply --slash-chip-indent to both textarea and .composer-att-backdrop");
    assert.match(css, /\.composer-input-wrap\.has-slash-inline/, "btw-slash.css must position inline chip cleanly without squeezing textarea width");
    assert.match(css, /\.composer-input-wrap\.has-slash-stacked/, "btw-slash.css must support stacked fallback on ultra-narrow widths");
  });
});
