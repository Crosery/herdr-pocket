import assert from "node:assert/strict";
import test from "node:test";
import { isLinuxWebKitPlatform, resolveDocumentPlatformAttr } from "../src/lib/bridge.ts";
import { attachWindowBlurAttribute } from "../src/lib/layout.ts";

test("resolveDocumentPlatformAttr tags Linux Tauri / WebKit2GTK as linux-webkit without altering macOS/Windows/Chromium", () => {
  assert.equal(isLinuxWebKitPlatform("linux", true, ""), true);
  assert.equal(resolveDocumentPlatformAttr("linux", true, ""), "linux-webkit");

  // Non-Tauri Linux WebKit (e.g. WebKitGTK embedded browser) also maps to linux-webkit.
  assert.equal(
    resolveDocumentPlatformAttr(
      "linux",
      false,
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    ),
    "linux-webkit",
  );

  // Linux Chromium / Chrome H5 stays "linux" (no unnecessary WebKit2GTK downgrade).
  assert.equal(
    resolveDocumentPlatformAttr(
      "linux",
      false,
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    ),
    "linux",
  );

  // macOS, Windows, OpenHarmony, and mobile platforms keep their exact platform strings.
  assert.equal(resolveDocumentPlatformAttr("macos", true, ""), "macos");
  assert.equal(resolveDocumentPlatformAttr("windows", true, ""), "windows");
  assert.equal(resolveDocumentPlatformAttr("openharmony", false, ""), "openharmony");
  assert.equal(resolveDocumentPlatformAttr("web", false, ""), "web");
});

test("attachWindowBlurAttribute keeps data-window-inactive=\"true\" synchronized across blur, hide, focus, and pointer/key recovery", () => {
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
    get hidden() {
      return hidden;
    },
    hasFocus: () => focused,
    documentElement: {
      setAttribute(name: string, val: string) {
        attrs.set(name, val);
      },
      removeAttribute(name: string) {
        attrs.delete(name);
      },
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
  assert.equal(attrs.has("data-window-inactive"), false);

  focused = false;
  for (const fn of winListeners.get("blur") ?? []) fn();
  assert.equal(attrs.get("data-window-inactive"), "true");

  // Pointer/keyboard interaction while visible recovers active state immediately.
  for (const fn of winListeners.get("pointerdown") ?? []) fn();
  assert.equal(attrs.has("data-window-inactive"), false);

  // Hidden document keeps data-window-inactive="true" even if spurious interaction fires.
  hidden = true;
  for (const fn of docListeners.get("visibilitychange") ?? []) fn();
  assert.equal(attrs.get("data-window-inactive"), "true");
  for (const fn of winListeners.get("keydown") ?? []) fn();
  assert.equal(attrs.get("data-window-inactive"), "true");

  // Restoring visibility & focus clears data-window-inactive cleanly.
  hidden = false;
  focused = true;
  for (const fn of docListeners.get("visibilitychange") ?? []) fn();
  assert.equal(attrs.has("data-window-inactive"), false);

  cleanup();
});
