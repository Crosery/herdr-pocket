/**
 * Deterministic regression tests for HarmonyOS NEXT back/theme bridge (`harmonyBackBridge.ts`)
 * and ArkTS shell invariants (`Index.ets`, `EntryAbility.ets`, `PocketHarmonyBridge.ets`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";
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

  test("main.tsx installs the real back/theme bridge before the first App render", async () => {
    const desktopEntrypoint = new URL("../src/main.tsx", import.meta.url);
    const { handleHarmonyBackPress } = await import("../src/lib/harmonyBackBridge.ts");
    const g = globalThis as Record<string, unknown>;
    const before = [g.window, g.document, g.requestAnimationFrame];
    const themes: string[] = [];
    const renders: unknown[] = [];
    const root = { render() { renders.push((g.window as Record<string, unknown>).__POCKET_HANDLE_BACK__); } };
    g.window = { PocketHarmony: { setTheme: (v: string) => themes.push(v) } };
    g.document = { getElementById: (id: string) => id === "root" ? root : null,
      documentElement: { getAttribute: (key: string) => key === "data-theme" ? "dark" : null } };
    g.requestAnimationFrame = () => {};
    // Keep startup and its bridge intact. Only terminate the app render, native logging and CSS at the host boundary.
    const stubs = new Map([
      ["react-dom/client", "export const createRoot = mount => mount;"],
      ["./App", "export function App() { return null; }"],
      ["./lib/log", "export const logger = {};"],
      ["./lib/bridge", "export const installErrorLogging = () => {}, appVersion = () => '', detectPlatform = () => 'openharmony';"],
    ]);
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (context.parentURL === desktopEntrypoint.href && (stubs.has(specifier) || specifier.endsWith(".css"))) {
          return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stubs.get(specifier) ?? "export {};") };
        }
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url !== desktopEntrypoint.href) return next(url, context);
        const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          fileName: fileURLToPath(url),
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
        });
        return { format: "module", source: outputText, shortCircuit: true };
      },
    });
    try {
      await import(desktopEntrypoint.href);
      assert.deepEqual(themes, ["dark"]);
      assert.deepEqual(renders, [handleHarmonyBackPress]);
    } finally {
      hooks.deregister();
      [g.window, g.document, g.requestAnimationFrame] = before;
    }
  });

  test("installHarmonyBackBridge restores prior handler on cleanup and syncHarmonyTheme/copyHarmonyText handle bridge errors & non-Harmony hosts safely", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDoc = g.document;
    const customPrevBack = () => true;
    const synced: string[] = [];
    let themeAttr: string | null = "  LIGHT  ";

    g.document = {
      documentElement: {
        getAttribute: (name: string) => (name === "data-theme" ? themeAttr : null),
      },
    };
    g.window = {
      __POCKET_HANDLE_BACK__: customPrevBack,
      PocketHarmony: {
        setTheme(mode: string) {
          synced.push(mode);
          if (mode === "system") throw new Error("bridge busy");
        },
        copyText() {
          throw new Error("pasteboard denied");
        },
      },
    };

    try {
      const { copyHarmonyText, handleHarmonyBackPress, installHarmonyBackBridge, syncHarmonyTheme } = await import(
        "../src/lib/harmonyBackBridge.ts"
      );

      const cleanup = installHarmonyBackBridge();
      assert.equal((g.window as Record<string, unknown>).__POCKET_HANDLE_BACK__, handleHarmonyBackPress);
      assert.deepEqual(synced, ["light"], "must normalize whitespace & case from data-theme");

      themeAttr = "unexpected-value";
      assert.equal(syncHarmonyTheme(), "system", "unknown data-theme must fall back to system without throwing");
      assert.equal(copyHarmonyText("secret"), false, "bridge exception in copyText must return false cleanly");

      cleanup();
      assert.equal((g.window as Record<string, unknown>).__POCKET_HANDLE_BACK__, customPrevBack, "cleanup must restore previous __POCKET_HANDLE_BACK__");

      // Outside HarmonyOS (no PocketHarmony object): safe no-op
      g.window = {};
      assert.equal(syncHarmonyTheme("dark"), "dark");
      assert.equal(copyHarmonyText("hello"), false);
    } finally {
      g.window = prevWindow;
      g.document = prevDoc;
    }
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
    assert.match(indexEts, /Button\([^)]+\)[\s\S]*?onClick\([\s\S]*?manualRetryLoad\(/);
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

    // 7. Foreground theme + avoid-area restore & back callback sequence guard
    assert.match(
      entryEts,
      /onForeground\(\): void \{[\s\S]*?syncWindowChrome\(this\.mainWin,\s*isDark\);[\s\S]*?updateSafeArea\(this\.mainWin\);[\s\S]*?updateKeyboardArea\(this\.mainWin\);/,
    );
    assert.match(indexEts, /private backSeq: number = 0;/);
    assert.match(indexEts, /this\.backSeq !== seq/);
  });

  test("handleHarmonyBackPress targets only the topmost overlay even when focus drifted to a lower layer", async () => {
    const dispatchedIds: string[] = [];
    const overlays: Array<{
      id: string;
      zIndex: string;
      open: boolean;
      getAttribute: (name: string) => string | null;
      hidden: boolean;
      contains: (node: unknown) => boolean;
      dispatchEvent: (ev: { key: string; preventDefault: () => void }) => boolean;
    }> = [];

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

    const makeOverlay = (id: string, zIndex: string) => {
      const ov = {
        id,
        zIndex,
        open: true,
        getAttribute: (name: string) => (name === "data-state" ? (ov.open ? "open" : "closed") : null),
        hidden: false,
        contains: (node: unknown) => node === ov,
        dispatchEvent(ev: { key: string; preventDefault: () => void }) {
          dispatchedIds.push(id);
          if (ev.key === "Escape" && ov.open) {
            ov.open = false;
            ev.preventDefault();
            return false;
          }
          return true;
        },
      };
      return ov;
    };

    const lower = makeOverlay("lower-modal", "100");
    const upper = makeOverlay("upper-popover", "2200");
    const middleLaterDom = makeOverlay("middle-drawer", "200");
    overlays.push(lower, upper, middleLaterDom);

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDoc = g.document;
    const prevKeyboardEvent = g.KeyboardEvent;
    g.KeyboardEvent = FakeKeyboardEvent;
    g.window = {
      KeyboardEvent: FakeKeyboardEvent,
      getComputedStyle: (el: { zIndex?: string }) => ({ zIndex: el.zIndex ?? "auto" }),
    };
    g.document = {
      // Simulate focus stuck inside lower modal while upper popover is visually topmost.
      activeElement: lower,
      querySelectorAll: () => overlays.filter((o) => o.open),
      dispatchEvent() {
        dispatchedIds.push("document");
        return true;
      },
    };

    try {
      const { handleHarmonyBackPress } = await import("../src/lib/harmonyBackBridge.ts");

      // Press 1: must dismiss upper-popover (z=2200), NOT lower-modal (focused) or middle-drawer (later DOM)
      assert.equal(handleHarmonyBackPress(), true);
      assert.deepEqual(dispatchedIds, ["upper-popover"]);
      assert.equal(upper.open, false);
      assert.equal(middleLaterDom.open, true);
      assert.equal(lower.open, true);

      // Press 2: must dismiss middle-drawer (z=200)
      assert.equal(handleHarmonyBackPress(), true);
      assert.deepEqual(dispatchedIds, ["upper-popover", "middle-drawer"]);
      assert.equal(middleLaterDom.open, false);
      assert.equal(lower.open, true);

      // Press 3: must dismiss lower-modal (z=100)
      assert.equal(handleHarmonyBackPress(), true);
      assert.deepEqual(dispatchedIds, ["upper-popover", "middle-drawer", "lower-modal"]);
      assert.equal(lower.open, false);

      // Press 4: no open overlays -> returns false so WebView navigates back / backgrounds
      assert.equal(handleHarmonyBackPress(), false);
      assert.deepEqual(dispatchedIds, ["upper-popover", "middle-drawer", "lower-modal", "lower-modal"]);
    } finally {
      g.window = prevWindow;
      g.document = prevDoc;
      g.KeyboardEvent = prevKeyboardEvent;
    }
  });

  test("handleHarmonyBackPress skips closed/hidden/aria-hidden overlays and breaks equal z-index ties by later portal order", async () => {
    const dispatchedIds: string[] = [];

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

    const makeOverlay = (
      id: string,
      opts: { zIndex: string; dataState?: string; ariaHidden?: string; hidden?: boolean },
    ) => ({
      id,
      zIndex: opts.zIndex,
      hidden: Boolean(opts.hidden),
      getAttribute: (name: string) => {
        if (name === "data-state") return opts.dataState ?? "open";
        if (name === "aria-hidden") return opts.ariaHidden ?? null;
        return null;
      },
      contains: () => false,
      dispatchEvent(ev: { preventDefault: () => void }) {
        dispatchedIds.push(id);
        ev.preventDefault();
        return false;
      },
    });

    const overlays = [
      makeOverlay("portal-a", { zIndex: "1500" }),
      makeOverlay("portal-b-later", { zIndex: "1500" }),
      makeOverlay("closed-high", { zIndex: "9999", dataState: "closed" }),
      makeOverlay("aria-hidden-high", { zIndex: "9999", ariaHidden: "true" }),
      makeOverlay("dom-hidden-high", { zIndex: "9999", hidden: true }),
    ];

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDoc = g.document;
    const prevKeyboardEvent = g.KeyboardEvent;
    g.KeyboardEvent = FakeKeyboardEvent;
    g.window = {
      KeyboardEvent: FakeKeyboardEvent,
      getComputedStyle: (el: { zIndex?: string }) => ({ zIndex: el.zIndex ?? "auto" }),
    };
    g.document = {
      activeElement: null,
      querySelectorAll: () => overlays,
      dispatchEvent() {
        dispatchedIds.push("document");
        return true;
      },
    };

    try {
      const { handleHarmonyBackPress } = await import("../src/lib/harmonyBackBridge.ts");
      assert.equal(handleHarmonyBackPress(), true);
      assert.deepEqual(
        dispatchedIds,
        ["portal-b-later"],
        "must ignore closed/hidden/aria-hidden high-z overlays and pick the later DOM portal among equal z-index layers",
      );
    } finally {
      g.window = prevWindow;
      g.document = prevDoc;
      g.KeyboardEvent = prevKeyboardEvent;
    }
  });
});
