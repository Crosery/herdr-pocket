/**
 * Deterministic regression tests for HarmonyOS NEXT back/theme bridge (`harmonyBackBridge.ts`),
 * `main.tsx` initialization, and ArkTS shell invariants (`Index.ets`, `EntryAbility.ets`, `PocketHarmonyBridge.ets`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const readRepo = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");

describe("b33 harmonyBackBridge runtime invariants", () => {
  test("installHarmonyBackBridge registers __POCKET_HANDLE_BACK__, syncs explicit theme mutations, copies safely, and cleans up", async () => {
    let dispatchedEvents: Array<{ type: string; key: string; code: string; bubbles: boolean; cancelable: boolean }> = [];
    let preventNextEscape = false;
    let openOverlays = 0;
    let closeOverlayOnEscape = false;
    const syncedThemes: string[] = [];
    let observerCallback: (() => void) | null = null;
    let observerDisconnected = false;
    let observedFilter: string[] = [];
    let themeAttr: string | null = "dark";

    class FakeKeyboardEvent {
      type: string;
      key: string;
      code: string;
      bubbles: boolean;
      cancelable: boolean;
      defaultPrevented = false;
      constructor(type: string, init: { key?: string; code?: string; bubbles?: boolean; cancelable?: boolean } = {}) {
        this.type = type;
        this.key = init.key ?? "";
        this.code = init.code ?? "";
        this.bubbles = Boolean(init.bubbles);
        this.cancelable = Boolean(init.cancelable);
      }
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      }
    }

    class FakeMutationObserver {
      constructor(cb: () => void) {
        observerCallback = cb;
      }
      observe(_target: unknown, opts?: { attributeFilter?: string[] }) {
        observedFilter = opts?.attributeFilter ?? [];
      }
      disconnect() {
        observerDisconnected = true;
      }
    }

    const fakeRoot = {
      getAttribute(name: string) {
        return name === "data-theme" ? themeAttr : null;
      },
    };
    const fakeActiveElement = {
      dispatchEvent(ev: FakeKeyboardEvent) {
        dispatchedEvents.push({
          type: ev.type,
          key: ev.key,
          code: ev.code,
          bubbles: ev.bubbles,
          cancelable: ev.cancelable,
        });
        if (preventNextEscape) {
          ev.preventDefault();
          return false;
        }
        if (closeOverlayOnEscape && openOverlays > 0) {
          openOverlays -= 1;
        }
        return true;
      },
    };
    const fakeDoc = {
      documentElement: fakeRoot,
      activeElement: fakeActiveElement,
      querySelectorAll() {
        return Array.from({ length: openOverlays }, () => ({
          getAttribute: () => null,
          hidden: false,
        }));
      },
      dispatchEvent: fakeActiveElement.dispatchEvent,
    };
    const fakeWindow: Record<string, unknown> = {
      PocketHarmony: {
        setTheme(mode: string) {
          syncedThemes.push(mode);
        },
        copyText(text: string) {
          return text.length > 0;
        },
      },
      KeyboardEvent: FakeKeyboardEvent,
      MutationObserver: FakeMutationObserver,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDoc = g.document;
    const prevKeyboardEvent = g.KeyboardEvent;
    const prevObserver = g.MutationObserver;
    g.window = fakeWindow;
    g.document = fakeDoc;
    g.KeyboardEvent = FakeKeyboardEvent;
    g.MutationObserver = FakeMutationObserver;

    try {
      const { copyHarmonyText, handleHarmonyBackPress, installHarmonyBackBridge, syncHarmonyTheme } = await import(
        "../src/lib/harmonyBackBridge.ts"
      );

      const cleanup = installHarmonyBackBridge();
      assert.equal(typeof fakeWindow.__POCKET_HANDLE_BACK__, "function");
      assert.deepEqual(syncedThemes, ["dark"], "initial mount must sync active data-theme");
      assert.deepEqual(observedFilter, ["data-theme"]);

      // Theme change mutation syncs immediately
      themeAttr = "light";
      observerCallback?.();
      assert.deepEqual(syncedThemes, ["dark", "light"]);
      assert.equal(syncHarmonyTheme("system"), "system");
      assert.deepEqual(syncedThemes, ["dark", "light", "system"]);

      // Copy helper returns real boolean result
      assert.equal(copyHarmonyText("hello"), true);
      assert.equal(copyHarmonyText(""), false);

      // No overlay & not prevented -> returns false so WebView can navigate back / background
      dispatchedEvents = [];
      preventNextEscape = false;
      openOverlays = 0;
      closeOverlayOnEscape = false;
      assert.equal(handleHarmonyBackPress(), false);
      assert.equal(dispatchedEvents[0]?.key, "Escape");
      assert.equal(dispatchedEvents[0]?.cancelable, true);

      // defaultPrevented -> returns true (consumed)
      preventNextEscape = true;
      assert.equal(handleHarmonyBackPress(), true);

      // Overlay count dropped after Escape even without preventDefault -> returns true
      preventNextEscape = false;
      openOverlays = 1;
      closeOverlayOnEscape = true;
      assert.equal(handleHarmonyBackPress(), true);

      cleanup();
      assert.equal(observerDisconnected, true);
      assert.equal(fakeWindow.__POCKET_HANDLE_BACK__, undefined);
    } finally {
      g.window = prevWindow;
      g.document = prevDoc;
      g.KeyboardEvent = prevKeyboardEvent;
      g.MutationObserver = prevObserver;
    }
  });

  test("main.tsx wires installHarmonyBackBridge without modifying DesktopShell", () => {
    const mainSrc = readRepo("apps/desktop/src/main.tsx");
    assert.match(mainSrc, /import\s*\{\s*installHarmonyBackBridge\s*\}\s*from\s*"\.\/lib\/harmonyBackBridge";/);
    assert.match(mainSrc, /installHarmonyBackBridge\(\);/);
  });
});

describe("b33 HarmonyOS ArkTS shell security, back-gesture, recovery & bridge invariants", () => {
  test("Index.ets invokes __POCKET_HANDLE_BACK__, tightens mixedMode/CORS/darkMode, shows recovery UI & download banner, and buffers catch URL without detaching listener", () => {
    const indexEts = readRepo("apps/harmony/entry/src/main/ets/pages/Index.ets");
    const entryEts = readRepo("apps/harmony/entry/src/main/ets/entryability/EntryAbility.ets");
    const bridgeEts = readRepo("apps/harmony/entry/src/main/ets/bridge/PocketHarmonyBridge.ets");

    // 1. Back gesture calls JS overlay-dismiss hook before falling back
    assert.match(indexEts, /onBackPress\(\): boolean[\s\S]*?__POCKET_HANDLE_BACK__/);
    assert.match(indexEts, /runBackFallback\(\): void/);

    // 2. Security & theme hardening
    assert.equal(indexEts.includes("MixedMode.All"), false, "must not allow MixedMode.All");
    assert.match(indexEts, /\.mixedMode\(MixedMode\.None\)/);
    assert.equal(indexEts.includes("Access-Control-Allow-Origin"), false, "must not emit wildcard CORS on local assets");
    assert.equal(indexEts.includes("WebDarkMode.Auto"), false, "must not enable WebDarkMode.Auto double-darkening");
    assert.match(indexEts, /\.darkMode\(WebDarkMode\.Off\)/);

    // 3. Renderer crash recovery exhaustion UI with 1-tap retry
    assert.match(indexEts, /recoveryExhausted/);
    assert.match(indexEts, /Button\('重新加载'\)/);
    assert.match(indexEts, /manualRetryLoad\(\)/);

    // 4. Download callbacks give visible user feedback (no empty no-ops)
    assert.match(indexEts, /onDownloadUpdated\(\(item: webview\.WebDownloadItem\) => \{[\s\S]*?showDownloadStatus/);
    assert.match(indexEts, /onDownloadFailed\(\(item: webview\.WebDownloadItem\) => \{[\s\S]*?showDownloadStatus/);
    assert.match(indexEts, /onDownloadFinish\(\(item: webview\.WebDownloadItem\) => \{[\s\S]*?showDownloadStatus/);

    // 5. pushOpenUrl catch buffers directly without detaching urlListener
    const catchIdx = indexEts.indexOf("this.bridge.bufferPendingOpenUrl(url);");
    assert.ok(catchIdx >= 0, "pushOpenUrl catch must use bufferPendingOpenUrl(url)");
    const catchSlice = indexEts.slice(Math.max(0, catchIdx - 200), catchIdx + 80);
    assert.equal(catchSlice.includes("setOpenUrlListener(null)"), false, "catch path must not detach urlListener");

    // 6. Bridge removes stale hardcoded beta version and exposes theme/copy/back helpers
    assert.equal(bridgeEts.includes("0.3.46-beta.32"), false, "PocketHarmonyBridge must not hardcode stale beta.32 version");
    assert.match(bridgeEts, /getBundleInfoForSelfSync/);
    assert.match(bridgeEts, /bufferPendingOpenUrl\(url: string\): void/);
    assert.match(bridgeEts, /setTheme\(mode: string\): void/);
    assert.match(bridgeEts, /copyText\(text: string\): boolean/);
    assert.match(bridgeEts, /moveAppToBackground\(\): void/);
    assert.match(entryEts, /setThemeListener\(/);
  });

  test("mobile outbox has zero Alert.alert and attachment thumbnail strip has >= 12px headroom", () => {
    const outboxSrc = readRepo("apps/mobile/src/components/outbox.tsx");
    assert.equal(outboxSrc.includes("Alert.alert"), false);
    assert.match(outboxSrc, /PocketActionSheet/);

    const indexSrc = readRepo("apps/mobile/src/app/(tabs)/index.tsx");
    const stripMatch = /contentContainerStyle=\{\{\s*gap:\s*space\.md,\s*paddingLeft:\s*padLeft,\s*paddingRight:\s*space\.sm,\s*paddingTop:\s*(\d+)/.exec(indexSrc);
    assert.ok(stripMatch, "attachment thumbnail ScrollView contentContainerStyle must exist");
    assert.ok(Number(stripMatch[1]) >= 12, `expected paddingTop >= 12 for top:-7 remove button, got ${stripMatch[1]}`);
  });
});
