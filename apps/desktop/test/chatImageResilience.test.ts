import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  clearChatImageMissingCache,
  extractImageTargets,
  isChatImageKnownMissing,
  isRenderableImageTarget,
  markChatImageMissing,
  resourceErrorLevel,
} from "../src/lib/chatImages.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("chat image detection rejects elided, device and API-route paths seen in v0.2.66 logs", () => {
  const text = [
    "二维码接口 /v1/public/wxacode/...png 已返回",
    ".../_pending-xr-chain/01-bot-p2p-direct.png",
    "adb pull /data/local/tmp/x9_1130_base_d1.png",
    "/sdcard/Pictures/shot.png and /storage/emulated/0/DCIM/a.jpg",
    "see /api/v2/render.png",
    "截图 …/foo/bar.png",
  ].join("\n");
  assert.deepEqual(extractImageTargets([text]), []);
});

test("chat image detection keeps ordinary absolute, home and relative image paths", () => {
  const text = "/Users/me/shot.png\n~/Desktop/a.jpg\n./docs/b.webp\n../up/c.png\nassets/architecture.png";
  assert.deepEqual(extractImageTargets([text]), [
    "/Users/me/shot.png",
    "~/Desktop/a.jpg",
    "./docs/b.webp",
    "../up/c.png",
    "assets/architecture.png",
  ]);
  assert.equal(isRenderableImageTarget("file:///Users/me/a.png"), true);
  assert.equal(isRenderableImageTarget("/data/local/tmp/a.png"), false);
  assert.equal(isRenderableImageTarget("a/.../b.png"), false);
});

test("known-missing cache is keyed by cwd and target and bounded", () => {
  clearChatImageMissingCache();
  markChatImageMissing("t1h0/image-3.png", "/repo/a");
  assert.equal(isChatImageKnownMissing("t1h0/image-3.png", "/repo/a"), true);
  assert.equal(isChatImageKnownMissing("t1h0/image-3.png", "/repo/b"), false);
  for (let i = 0; i < 600; i++) markChatImageMissing(`x${i}.png`, "/r");
  assert.equal(isChatImageKnownMissing("t1h0/image-3.png", "/repo/a"), false, "oldest entries evicted");
  assert.equal(isChatImageKnownMissing("x599.png", "/r"), true);
  clearChatImageMissingCache();
});

test("resource error levels: chat fallbacks debug, revoked blobs warn, real assets error", () => {
  assert.equal(resourceErrorLevel("pocket-local://localhost/file?path=a.png", true), "debug");
  assert.equal(resourceErrorLevel("blob:tauri://localhost/76a7ad88", false), "warn");
  assert.equal(resourceErrorLevel("tauri://localhost/assets/logo.svg", false), "error");
});

test("chat thumb marks its <img> optional, consults the missing cache, and never revokes inside a state updater", () => {
  const src = readFileSync(join(here, "../src/components/ChatTimeline.tsx"), "utf8");
  assert.match(src, /\[OPTIONAL_IMAGE_ATTR\]: ""/);
  assert.match(src, /onError=\{markGone\}/);
  assert.match(src, /if \(isChatImageKnownMissing\(target, cwd\)\) return;/);
  assert.doesNotMatch(src, /setRemoteUrl\(\(prev\) => \{\s*if \(prev\) URL\.revokeObjectURL/);
  const bridge = readFileSync(join(here, "../src/lib/bridge.ts"), "utf8");
  assert.match(bridge, /resourceErrorLevel\(src, optional\)/);
});
