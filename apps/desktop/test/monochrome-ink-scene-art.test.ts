import assert from "node:assert/strict";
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
