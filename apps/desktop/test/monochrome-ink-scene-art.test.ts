import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import {
  ASSISTANT_AVATAR_OPTIONS,
  INK_SCENE_ART,
  getAssistantAvatarOption,
  resolveAssistantAvatarAsset,
  resolveInkSceneArt,
  setAssistantAvatarId,
  type InkSceneKey,
} from "../src/lib/assistantAvatarStore.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
const devicesViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/DevicesView.tsx"), "utf8");
const taskBoardViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/TaskBoardView.tsx"), "utf8");
const pluginsPaneSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/PluginsPane.tsx"), "utf8");

function isValidWebpFile(absPath: string): boolean {
  const buf = readFileSync(absPath);
  return (
    buf.length > 4_000 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

test("FEAT-INK-SCENE-01: all 6 monochrome ink Xiaoyang scene illustrations exist as valid WebP assets with unique paths", () => {
  const expectedKeys: InkSceneKey[] = ["command", "workbench", "browser", "calendar", "telemetry", "mobile"];
  const seenAssets = new Set<string>();
  for (const key of expectedKeys) {
    const entry = resolveInkSceneArt(key);
    assert.equal(entry.key, key);
    assert.ok(entry.label.length >= 2, `scene ${key} must have a concise label`);
    assert.ok(entry.alt.length >= 4, `scene ${key} must have descriptive alt text`);
    assert.ok(!seenAssets.has(entry.asset), `duplicate scene asset: ${entry.asset}`);
    seenAssets.add(entry.asset);

    const fullPath = resolve(DESKTOP_ROOT, "public/assets", entry.asset);
    assert.ok(existsSync(fullPath), `missing monochrome ink scene asset: ${entry.asset}`);
    assert.ok(statSync(fullPath).size > 4_000, `scene asset too small: ${entry.asset}`);
    assert.ok(isValidWebpFile(fullPath), `scene asset must be valid RIFF/WEBP: ${entry.asset}`);
  }
  assert.equal(Object.keys(INK_SCENE_ART).length, expectedKeys.length);
});

test("FEAT-INK-SCENE-02: expressive monochrome ink Xiaoyang poses are selectable in the rolling avatar catalog and replace legacy mascot/call art", () => {
  const expectedPoseIds = [
    "xiaoyang-ink",
    "xiaoyang-ink-command",
    "xiaoyang-ink-workbench",
    "xiaoyang-ink-browser",
    "xiaoyang-ink-calendar",
    "xiaoyang-ink-telemetry",
    "xiaoyang-ink-mobile",
  ];
  const catalogIds = new Set(ASSISTANT_AVATAR_OPTIONS.map((o) => o.id));
  assert.equal(catalogIds.has("xiaoyang-geek"), false, "legacy purple xiaoyang-geek must be removed");
  assert.equal(catalogIds.has("xiaoyang-night"), false, "legacy purple xiaoyang-night must be removed");
  for (const id of expectedPoseIds) {
    assert.ok(catalogIds.has(id), `expected ink avatar pose in catalog: ${id}`);
    const picked = setAssistantAvatarId(id);
    assert.equal(picked.id, id);
    assert.equal(getAssistantAvatarOption().id, id);
    const asset = resolveAssistantAvatarAsset(id, false);
    const fullPath = resolve(DESKTOP_ROOT, "public/assets", asset);
    assert.ok(isValidWebpFile(fullPath), `avatar ${id} asset must be valid WebP: ${asset}`);
  }
  for (const rel of [
    "mascot/default.webp",
    "mascot/hello.webp",
    "mascot/working.webp",
    "mascot/waiting.webp",
    "mascot/sleepy.webp",
    "mascot/yay.webp",
    "call/idle.webp",
    "call/connecting.webp",
    "call/listening.webp",
    "call/thinking.webp",
    "call/speaking.webp",
    "call/muted.webp",
  ]) {
    const fullPath = resolve(DESKTOP_ROOT, "public/assets", rel);
    assert.ok(isValidWebpFile(fullPath), `replaced monochrome mascot/call asset must be valid WebP: ${rel}`);
  }
  // Reset default selection so later tests stay deterministic
  setAssistantAvatarId("xiaoyang");
});

test("FEAT-INK-SCENE-03: Devices, Tasks, and Extensions views mount distinct ink-line Xiaoyang badges with dark-mode medallion CSS", () => {
  assert.match(devicesViewSrc, /resolveInkSceneArt\("telemetry"\)/);
  assert.match(devicesViewSrc, /resolveInkSceneArt\("mobile"\)/);
  assert.match(devicesViewSrc, /ink-scene-badge/);

  assert.match(taskBoardViewSrc, /resolveInkSceneArt\("calendar"\)/);
  assert.match(taskBoardViewSrc, /ink-scene-badge/);

  assert.match(pluginsPaneSrc, /resolveInkSceneArt\("command"\)/);
  assert.match(pluginsPaneSrc, /resolveInkSceneArt\("browser"\)/);
  assert.match(pluginsPaneSrc, /ext-detail-head has-ink/);

  assert.match(appCss, /\.ink-scene-badge\s*\{/);
  assert.match(appCss, /:root\[data-theme="dark"\]\s+\.ink-scene-badge\s*\{/);
  assert.match(appCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.ink-scene-badge/);
  // Ensure the new badge rules avoid hardcoded pure hex literals and unsupported :has() selectors
  const badgeSection = appCss.slice(appCss.indexOf(".ink-scene-badge {"));
  assert.doesNotMatch(badgeSection, /#(?:fff|ffffff|000|000000)\b/i);
  assert.doesNotMatch(badgeSection, /:has\(/);
});

function countWebpAnmfFrames(absPath: string): { hasAnimChunk: boolean; anmfCount: number } {
  const buf = readFileSync(absPath);
  if (
    buf.length < 16 ||
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return { hasAnimChunk: false, anmfCount: 0 };
  }
  let hasAnimChunk = false;
  let anmfCount = 0;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.subarray(offset, offset + 4).toString("ascii");
    const size = buf.readUInt32LE(offset + 4);
    if (fourcc === "ANIM") hasAnimChunk = true;
    else if (fourcc === "ANMF") anmfCount += 1;
    offset += 8 + size + (size % 2);
  }
  return { hasAnimChunk, anmfCount };
}

test("BUG-INK-PACK-MOTION-01: animated mascot/call WebP surfaces preserve multi-frame motion, unique digests, and valid README generator asset paths", () => {
  const repoRoot = resolve(DESKTOP_ROOT, "../..");

  // 1) README SVG generator must point to an existing shipped monochrome asset (never deleted docs/brand/stickers/)
  const generatorSrc = readFileSync(resolve(repoRoot, "docs/readme/build/generate.mjs"), "utf8");
  assert.doesNotMatch(generatorSrc, /docs\/brand\/stickers\//);
  const mascotMatch = generatorSrc.match(/const\s+MASCOT\s*=\s*webp\(path\.join\(ROOT,\s*"([^"]+)"\)/);
  assert.ok(mascotMatch, "expected MASCOT path declaration in docs/readme/build/generate.mjs");
  const mascotSrcPath = resolve(repoRoot, mascotMatch[1]!);
  assert.ok(existsSync(mascotSrcPath), `missing generate.mjs MASCOT source on disk: ${mascotMatch[1]}`);

  // 2) All 31 active animated WebP paths across desktop, mobile, admin, and relay must remain multi-frame animated WebPs
  const animatedRelPaths = [
    "apps/mobile/assets/mascot/anim/idle.webp",
    "apps/mobile/assets/mascot/anim/tap.webp",
    "apps/mobile/assets/mascot/anim/working.webp",
    "apps/desktop/public/assets/mascot/working.webp",
    "apps/admin/public/admin-assets/mascot/working.webp",
    "apps/relay/src/admin/dist/admin-assets/mascot/working.webp",
    "apps/relay/src/web/dist/assets/mascot/working.webp",
    ...["idle", "connecting", "listening", "thinking", "speaking", "muted"].flatMap((s) => [
      `apps/desktop/public/assets/call/${s}.webp`,
      `apps/mobile/assets/mascot/call/${s}.webp`,
      `apps/relay/src/web/dist/assets/call/${s}.webp`,
    ]),
    ...["idle", "listening", "speaking"].flatMap((s) => [
      `apps/admin/public/admin-assets/call/${s}.webp`,
      `apps/relay/src/admin/dist/admin-assets/call/${s}.webp`,
    ]),
  ];
  assert.equal(animatedRelPaths.length, 31);
  for (const rel of animatedRelPaths) {
    const abs = resolve(repoRoot, rel);
    assert.ok(existsSync(abs), `missing animated WebP: ${rel}`);
    const { hasAnimChunk, anmfCount } = countWebpAnmfFrames(abs);
    assert.equal(hasAnimChunk, true, `expected ANIM chunk in ${rel}`);
    assert.ok(anmfCount >= 12, `expected >= 12 frames in ${rel}, got ${anmfCount}`);
  }

  // 3) Distinct mascot moods (especially waiting vs sleepy) and distinct call states must never collapse to identical bytes
  const mascotHashes = new Set<string>();
  for (const mood of ["default", "hello", "working", "waiting", "sleepy", "yay"]) {
    const hash = createHash("sha256")
      .update(readFileSync(resolve(DESKTOP_ROOT, "public/assets/mascot", `${mood}.webp`)))
      .digest("hex");
    assert.ok(!mascotHashes.has(hash), `duplicate mascot bytes detected for mood=${mood}`);
    mascotHashes.add(hash);
  }
  const callHashes = new Set<string>();
  for (const state of ["idle", "connecting", "listening", "thinking", "speaking", "muted"]) {
    const hash = createHash("sha256")
      .update(readFileSync(resolve(DESKTOP_ROOT, "public/assets/call", `${state}.webp`)))
      .digest("hex");
    assert.ok(!callHashes.has(hash), `duplicate call bytes detected for state=${state}`);
    callHashes.add(hash);
  }
});
