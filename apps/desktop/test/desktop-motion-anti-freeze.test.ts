import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { attachWindowBlurAttribute, computeLowPowerActive, isMotionPausedInEnvironment } from "../src/lib/layout.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

test("computeLowPowerActive does NOT freeze animations merely because a laptop is unplugged on normal battery", () => {
  assert.equal(computeLowPowerActive("auto", { onBattery: true, systemLowPower: false }), false);
  assert.equal(computeLowPowerActive("auto", { onBattery: false, systemLowPower: false }), false);
  assert.equal(computeLowPowerActive("auto", { onBattery: true, systemLowPower: true }), true);
  assert.equal(computeLowPowerActive("auto", { onBattery: false, systemLowPower: true }), true);
  assert.equal(computeLowPowerActive("on", { onBattery: false, systemLowPower: false }), true);
  assert.equal(computeLowPowerActive("off", { onBattery: true, systemLowPower: true }), false);
});

test("attachWindowBlurAttribute recovers from macOS WKWebView lost-focus blur latch on pointerdown and keydown", () => {
  const attrs = new Map<string, string>();
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  let hidden = false;
  let focused = true;

  const mockWin = {
    addEventListener(type: string, fn: () => void) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
  };
  const mockDoc = {
    get hidden() { return hidden; },
    hasFocus: () => focused,
    documentElement: {
      setAttribute(name: string, val: string) { attrs.set(name, val); },
      removeAttribute(name: string) { attrs.delete(name); },
    },
    addEventListener(type: string, fn: () => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };

  const cleanup = attachWindowBlurAttribute(mockWin as never, mockDoc);
  assert.equal(attrs.has("data-blurred"), false);

  // Native menu / sheet fires blur without a subsequent focus event.
  focused = false;
  for (const fn of winListeners.get("blur") ?? []) fn();
  assert.equal(attrs.has("data-blurred"), true);

  // User clicks back inside the visible window -> clears data-blurred immediately.
  for (const fn of winListeners.get("pointerdown") ?? []) fn();
  assert.equal(attrs.has("data-blurred"), false);

  // Blur again, then type -> clears data-blurred immediately.
  for (const fn of winListeners.get("blur") ?? []) fn();
  assert.equal(attrs.has("data-blurred"), true);
  for (const fn of winListeners.get("keydown") ?? []) fn();
  assert.equal(attrs.has("data-blurred"), false);

  // Hidden window interaction does not spuriously clear data-blurred.
  hidden = true;
  for (const fn of winListeners.get("blur") ?? []) fn();
  for (const fn of winListeners.get("pointerdown") ?? []) fn();
  assert.equal(attrs.has("data-blurred"), true);

  cleanup();
});

test("isMotionPausedInEnvironment keeps visible companion avatars animated under user-idle/blur and pauses only on hidden/calm/reduced-motion", () => {
  const prevDoc = globalThis.document;
  const attrs = new Map<string, string>();
  let visibilityState = "visible";
  const dataset: Record<string, string | undefined> = {};

  (globalThis as Record<string, unknown>).document = {
    get visibilityState() { return visibilityState; },
    documentElement: {
      dataset,
      getAttribute(name: string) { return attrs.get(name) ?? null; },
    },
  };

  try {
    assert.equal(isMotionPausedInEnvironment(false), false);
    assert.equal(isMotionPausedInEnvironment(true), true);

    // 45s user-idle, visible-unfocused blur, and data-window-idle must NEVER freeze a visible avatar!
    attrs.set("data-user-idle", "");
    attrs.set("data-blurred", "");
    attrs.set("data-window-idle", "1");
    dataset.appFocused = "false";
    assert.equal(isMotionPausedInEnvironment(false), false);

    // Genuinely hidden / minimized / explicit calm still pauses cleanly.
    attrs.set("data-window-hidden", "1");
    assert.equal(isMotionPausedInEnvironment(false), true);
    attrs.delete("data-window-hidden");

    attrs.set("data-idle", "");
    assert.equal(isMotionPausedInEnvironment(false), true);
    attrs.delete("data-idle");

    attrs.set("data-calm", "");
    assert.equal(isMotionPausedInEnvironment(false), true);
    attrs.delete("data-calm");

    visibilityState = "hidden";
    assert.equal(isMotionPausedInEnvironment(false), true);
  } finally {
    (globalThis as Record<string, unknown>).document = prevDoc;
  }
});

test("DesktopShell and AssistantAvatarChooser recover playback on user interaction without permanent blur freeze", () => {
  const shellSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/DesktopShell.tsx"), "utf8");
  const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
  const statusCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/status-indicator.css"), "utf8");

  assert.match(shellSrc, /window\.addEventListener\("pointerdown",\s*onUserInteract/);
  assert.match(shellSrc, /window\.addEventListener\("keydown",\s*onUserInteract/);
  assert.doesNotMatch(chooserSrc, /dataset\.appFocused !== "false"/);
  assert.match(statusCss, /\.asst-dot-mascot-halo[\s\S]*?animation-play-state:\s*running\s*!important/);
  assert.match(statusCss, /\.t3-live-shine[\s\S]*?animation-play-state:\s*running\s*!important/);
});
