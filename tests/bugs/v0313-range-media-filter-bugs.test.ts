/**
 * Regression & adversarial fuzz suite for v0.3.13 Online P1:
 * `01..08.jpg` numeric/alpha range and mid-path ellipsis media pseudo-path filter parity
 * across Desktop (`apps/desktop/src/lib/chatImages.ts`) and Mobile
 * (`apps/mobile/src/lib/videoAttachments.ts` + `apps/mobile/src/components/chat.tsx`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractImageTargets,
  extractVideoTargets,
  isRenderableImageTarget,
  isRenderableVideoTarget,
  parseMessageImageSegments,
  parseMessageVideoSegments,
} from "../../apps/desktop/src/lib/chatImages.ts";
import {
  classifyMobileAttachmentLines,
  extractMobileAudioAttachment,
  extractMobileVideoAttachment,
  isMobileAudioPath,
  isMobileVideoPath,
  isPseudoMediaPath,
} from "../../apps/mobile/src/lib/videoAttachments.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("v0.3.13 P1: Range (01..08.jpg) & mid-path ellipsis media filter parity", () => {
  test("Desktop chatImages rejects numeric/alpha ranges and mid-path ellipses for images & videos while keeping real files", () => {
    const rejectedImages = [
      "profile/default-avatar/01..08.jpg",
      "/Users/demo/profile/default-avatar/01..08.jpg",
      "file:///Users/demo/profile/default-avatar/01..08.jpg",
      "img_1..5.png",
      "/tmp/img_1..5.png",
      "frames/frame01..frame08.jpg",
      "assets/frame_01..frame_08.webp",
      "shots/shot-1..shot-12.png",
      "icons/a..z.png",
      "/tmp/A..Z.jpg",
      "assets/a...b.png",
      "/tmp/prefix...suffix.webp",
      "shots/clip….jpg",
      "a/.../b.png",
      ".../x.png",
      "…/x.png",
      "avatars/01..08/cover.png",
      "/data/local/tmp/shot.png",
      "/sdcard/DCIM/a.jpg",
      "/storage/emulated/0/Pictures/b.png",
      "/v1/public/avatar.png",
      "/api/render/card.jpg",
    ];
    for (const p of rejectedImages) {
      assert.equal(isRenderableImageTarget(p), false, `Desktop isRenderableImageTarget must reject: ${p}`);
      assert.deepEqual(extractImageTargets([`检查 ${p} 资源`]), [], `extractImageTargets must skip: ${p}`);
      const segs = parseMessageImageSegments(`已上传 ${p} 共8张`);
      assert.equal(segs.hasInlineImages, false, `parseMessageImageSegments must not inline: ${p}`);
    }

    const rejectedVideos = [
      "clips/1..10.mp4",
      "/Users/demo/clips/01..08.mov",
      "file:///Users/demo/frame01..frame08.mp4",
      "videos/a..z.webm",
      "videos/a...b.mp4",
      "videos/demo….mkv",
      "/data/local/tmp/screen.mp4",
      "/sdcard/Movies/rec.mp4",
      "/storage/emulated/0/Movies/rec.mp4",
      "/v1/media/clip.mp4",
      "/api/videos/demo.mp4",
    ];
    for (const p of rejectedVideos) {
      assert.equal(isRenderableVideoTarget(p), false, `Desktop isRenderableVideoTarget must reject: ${p}`);
      assert.deepEqual(extractVideoTargets(`视频 ${p} 已生成`), [], `extractVideoTargets must skip: ${p}`);
      const segs = parseMessageVideoSegments(`生成了 ${p}`);
      assert.equal(segs.hasInlineVideos, false, `parseMessageVideoSegments must not inline: ${p}`);
    }

    // Legitimate paths with `../`, dates/dots, spaces, CJK, brackets, `#1`, and non-range double-dot words MUST stay renderable!
    const validImages = [
      "../up/c.png",
      "../../docs/arch.png",
      "dir1/../2.png",
      "/Users/demo/Screenshot 2026-11-29 at 23.19.png",
      "/Users/demo/v1.2.3/diagram.webp",
      "assets/avatar_01.jpg",
      "profile/default-avatar/01.jpg",
      "/Users/demo/report..final.png",
      "/Users/demo/shot [v2] #1.png",
    ];
    for (const p of validImages) {
      assert.equal(isRenderableImageTarget(p), true, `Desktop isRenderableImageTarget must keep: ${p}`);
    }

    const validVideos = [
      "../clips/demo.mp4",
      "/Users/demo/Screenshot 2026-11-29 at 23.19.mov",
      "/Users/demo/v2.0.1/release-demo.mp4",
      "/Users/demo/Screen Recording #1.mp4",
      "file:///Users/demo/demo.mp4",
      "/Users/demo/report..final.mp4",
    ];
    for (const p of validVideos) {
      assert.equal(isRenderableVideoTarget(p), true, `Desktop isRenderableVideoTarget must keep: ${p}`);
    }
    assert.deepEqual(extractVideoTargets("file:///Users/demo/demo.mp4?t=12"), ["file:///Users/demo/demo.mp4"]);
  });

  test("Mobile videoAttachments.isPseudoMediaPath & chat.tsx enforce full filter parity across video, audio, and inline images", () => {
    const pseudoPaths = [
      "profile/default-avatar/01..08.jpg",
      "/Users/demo/profile/default-avatar/01..08.jpg",
      "img_1..5.png",
      "1..10.mp4",
      "frame01..frame08.jpg",
      "a..z.png",
      "a...b.png",
      "demo….mp4",
      "audio/track01..track08.mp3",
      "audio/1..5.wav",
      "audio/a..f.m4a",
      "audio/a...b.flac",
      "/tutorials/*.MP4",
      "assets/{a,b}.png",
      "$OUT/demo.mp3",
      "/data/local/tmp/rec.mp4",
      "/data/local/tmp/shot.png",
      "/sdcard/DCIM/photo.jpg",
      "/storage/emulated/0/Music/voice.m4a",
      "/v1/public/wxacode.png",
      "/api/v2/media.mp4",
      "/api/audio/tts.mp3",
    ];

    for (const p of pseudoPaths) {
      assert.equal(isPseudoMediaPath(p), true, `isPseudoMediaPath must return true for: ${p}`);
      assert.equal(isMobileVideoPath(p), false, `isMobileVideoPath must reject: ${p}`);
      assert.equal(isMobileAudioPath(p), false, `isMobileAudioPath must reject: ${p}`);
      assert.equal(extractMobileVideoAttachment(p), null, `extractMobileVideoAttachment must reject: ${p}`);
      assert.equal(extractMobileAudioAttachment(p), null, `extractMobileAudioAttachment must reject: ${p}`);
    }

    const validPaths = [
      "../up/c.png",
      "/Users/demo/Screenshot 2026-11-29 at 23.19.png",
      "/Users/demo/profile/default-avatar/01.jpg",
      "/Users/demo/Screen Recording #1.mp4",
      "/tmp/audio/track_01.mp3",
      "file:///tmp/mix%20down.flac?download=1",
      "/Users/demo/v1.2.3/preview.mov",
    ];
    for (const p of validPaths) {
      assert.equal(isPseudoMediaPath(p), false, `isPseudoMediaPath must preserve valid path: ${p}`);
    }

    const classified = classifyMobileAttachmentLines([
      "profile/default-avatar/01..08.jpg",
      "/tmp/1..10.mp4",
      "/tmp/track01..track08.mp3",
      "/sdcard/DCIM/cam.jpg",
      "/v1/public/logo.png",
      "/tmp/real-video.mp4",
      "/tmp/real-audio.mp3",
      "/Users/demo/Screenshot 2026-11-29 at 23.19.png",
    ]);
    assert.deepEqual(
      classified.videos.map((v) => v.path),
      ["/tmp/real-video.mp4"],
    );
    assert.deepEqual(
      classified.audios.map((a) => a.path),
      ["/tmp/real-audio.mp3"],
    );
    assert.deepEqual(classified.images, ["/Users/demo/Screenshot 2026-11-29 at 23.19.png"]);
    assert.equal(classified.others.length, 5);

    // Verify apps/mobile/src/components/chat.tsx imports and invokes isPseudoMediaPath in extractImagePathsFromText
    const chatSrc = readFileSync(resolve(REPO_ROOT, "apps/mobile/src/components/chat.tsx"), "utf8");
    assert.match(
      chatSrc,
      /import\s*\{[^}]*\bisPseudoMediaPath\b[^}]*\}\s*from\s*"\.\.\/lib\/videoAttachments"/,
      "chat.tsx must import shared isPseudoMediaPath from ../lib/videoAttachments",
    );
    const fnIdx = chatSrc.indexOf("function extractImagePathsFromText(");
    assert.ok(fnIdx >= 0);
    const fnBody = chatSrc.slice(fnIdx, fnIdx + 900);
    assert.match(fnBody, /isPseudoMediaPath\s*\(\s*p\s*\)/, "extractImagePathsFromText must call isPseudoMediaPath(p)");
  });

  test("1,000-case seeded Desktop vs Mobile media range/ellipsis adversarial fuzz proves 100% parity", () => {
    const rng = mulberry32(2026031302);
    const dirs = ["profile/default-avatar", "/Users/demo/assets", "~/Pictures", "shots", "media/v2.1"];
    const imgExts = ["jpg", "jpeg", "png", "webp", "gif"];
    const vidExts = ["mp4", "mov", "webm", "mkv"];
    const prefixes = ["", "img_", "frame", "shot-", "ep"];
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;

    for (let i = 0; i < 1_000; i += 1) {
      const dir = pick(dirs);
      const isVideo = i % 3 === 0;
      const ext = isVideo ? pick(vidExts) : pick(imgExts);
      const mode = i % 8;

      let candidate: string;
      let shouldBeRejected: boolean;

      if (mode === 0) {
        // Numeric range (e.g. 01..08, 1..25)
        const a = String(Math.floor(rng() * 50)).padStart(i % 2 === 0 ? 2 : 1, "0");
        const b = String(50 + Math.floor(rng() * 50)).padStart(i % 2 === 0 ? 2 : 1, "0");
        const pref = pick(prefixes);
        candidate = `${dir}/${pref}${a}..${i % 4 === 0 ? pref : ""}${b}.${ext}`;
        shouldBeRejected = true;
      } else if (mode === 1) {
        // Alpha range (e.g. a..z, A..F)
        const lo = String.fromCharCode((i % 2 === 0 ? 97 : 65) + (i % 10));
        const hi = String.fromCharCode((i % 2 === 0 ? 97 : 65) + 10 + (i % 10));
        candidate = `${dir}/${lo}..${hi}.${ext}`;
        shouldBeRejected = true;
      } else if (mode === 2) {
        // Mid-path or segment ellipsis (`...`, `....`, `…`)
        const ell = i % 2 === 0 ? "..." : "…";
        candidate = `${dir}/part${ell}tail.${ext}`;
        shouldBeRejected = true;
      } else if (mode === 3) {
        // Android device paths
        const root = pick(["/data/local/tmp", "/sdcard/DCIM", "/storage/emulated/0/Download"]);
        candidate = `${root}/cap_${i}.${ext}`;
        shouldBeRejected = true;
      } else if (mode === 4) {
        // HTTP API routes
        const root = pick(["/v1/public", "/v2/media", "/api/render"]);
        candidate = `${root}/item_${i}.${ext}`;
        shouldBeRejected = true;
      } else if (mode === 5) {
        // Shell glob / template
        const sym = pick(["*.","?_","{a,b}_","$DIR/"]);
        candidate = `${dir}/${sym}clip_${i}.${ext}`;
        shouldBeRejected = true;
      } else if (mode === 6) {
        // Legitimate parent traversal `../`
        candidate = `../up/sub_${i}/file_${i}.${ext}`;
        shouldBeRejected = false;
      } else {
        // Legitimate timestamp / semver / numbered filename
        candidate = `/Users/demo/Screenshot 2026-11-${String((i % 28) + 1).padStart(2, "0")} at 23.${String(i % 60).padStart(2, "0")}.${ext}`;
        shouldBeRejected = false;
      }

      const desktopOk = isVideo ? isRenderableVideoTarget(candidate) : isRenderableImageTarget(candidate);
      const mobilePseudo = isPseudoMediaPath(candidate);
      const mobileOk = isVideo ? isMobileVideoPath(candidate) : !mobilePseudo;

      assert.equal(
        desktopOk,
        !shouldBeRejected,
        `case #${i} (mode=${mode}): Desktop mismatch for ${JSON.stringify(candidate)}`,
      );
      assert.equal(
        mobileOk,
        !shouldBeRejected,
        `case #${i} (mode=${mode}): Mobile mismatch for ${JSON.stringify(candidate)}`,
      );
      assert.equal(
        desktopOk,
        mobileOk,
        `case #${i} (mode=${mode}): Desktop/Mobile parity mismatch for ${JSON.stringify(candidate)}`,
      );
    }
  });
});
