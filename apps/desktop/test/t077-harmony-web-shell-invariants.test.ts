/**
 * Desktop-scoped runtime tests for HarmonyOS NEXT web shell bridges (`pwa.ts` + `bridge.ts`).
 * Split from `tests/contracts/t077-harmony-shell-invariants.test.ts` so root contract tests
 * execute hermetically without `apps/desktop/node_modules`, while desktop CI runs every assertion.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

describe("HarmonyOS NEXT Web Shell — pwa.ts & bridge.ts Runtime Invariants", () => {
  test("pwa.ts enables Harmony visualViewport + native __POCKET_SET_KEYBOARD__ tracking and skips SW registration", async () => {
    const attrs = new Map<string, string>();
    const styleProps = new Map<string, string>();
    const appendedHead: Array<{ id?: string; textContent?: string }> = [];
    const vvListeners = new Map<string, Set<() => void>>();
    let swRegistered = false;

    const fakeStyle = {
      setProperty(k: string, v: string) { styleProps.set(k, v); },
      removeProperty(k: string) { styleProps.delete(k); },
    };
    const fakeRoot = {
      style: fakeStyle,
      setAttribute(k: string, v: string) { attrs.set(k, v); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      removeAttribute(k: string) { attrs.delete(k); },
    };
    const fakeHead = {
      appendChild(el: { id?: string; textContent?: string }) { appendedHead.push(el); },
    };
    const fakeDoc = {
      documentElement: fakeRoot,
      head: fakeHead,
      body: { appendChild() {} },
      activeElement: { tagName: "TEXTAREA", readOnly: false, disabled: false, classList: { contains: () => false } },
      visibilityState: "visible",
      getElementById(id: string) { return appendedHead.find((e) => e.id === id) ?? null; },
      createElement(tag: string) { return { tagName: tag.toUpperCase(), id: "", textContent: "", style: { cssText: "" }, remove() {} }; },
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeVisualViewport = {
      height: 840,
      offsetTop: 0,
      addEventListener(ev: string, fn: () => void) {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
        vvListeners.get(ev)!.add(fn);
      },
      removeEventListener(ev: string, fn: () => void) {
        vvListeners.get(ev)?.delete(fn);
      },
    };
    const fakeWindow: Record<string, unknown> = {
      PocketHarmony: {
        platform: () => "openharmony",
        getKeyboardHeight: () => 0,
      },
      innerWidth: 390,
      innerHeight: 840,
      scrollY: 0,
      isSecureContext: true,
      visualViewport: fakeVisualViewport,
      scrollTo() {},
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
    };
    const fakeNav = {
      userAgent: "Mozilla/5.0 (OpenHarmony; ArkWeb)",
      serviceWorker: {
        register() {
          swRegistered = true;
          return Promise.resolve({});
        },
      },
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDoc = g.document;
    const prevNav = Object.getOwnPropertyDescriptor(g, "navigator");
    g.window = fakeWindow;
    g.document = fakeDoc;
    Object.defineProperty(g, "navigator", { value: fakeNav, configurable: true, writable: true });

    try {
      const { initH5Pwa } = await import("../src/lib/pwa.ts");
      const cleanup = initH5Pwa();
      assert.equal(appendedHead.some((el) => el.id === "pocket-harmony-keyboard-css"), true, "Harmony keyboard CSS must be injected");
      assert.equal(typeof fakeWindow.__POCKET_SET_KEYBOARD__, "function", "Harmony native keyboard bridge callback must be registered");
      assert.equal(swRegistered, false, "Harmony rawfile shell must NOT register H5 Service Worker");

      // 1. Native TYPE_KEYBOARD open -> sets data-kb-open and CSS vars
      (fakeWindow.__POCKET_SET_KEYBOARD__ as (h: number, open: boolean) => void)(300, true);
      assert.equal(attrs.get("data-kb-open"), "true");
      assert.equal(styleProps.get("--harmony-kb-height"), "300px");
      assert.equal(styleProps.get("--h5-vv-height"), "540px");

      // 2. Native TYPE_KEYBOARD close -> clears data-kb-open
      (fakeWindow.__POCKET_SET_KEYBOARD__ as (h: number, open: boolean) => void)(0, false);
      assert.equal(attrs.get("data-kb-open"), undefined);

      // 3. visualViewport shrink also triggers data-kb-open on Harmony
      fakeVisualViewport.height = 520;
      for (const fn of vvListeners.get("resize") ?? []) fn();
      assert.equal(attrs.get("data-kb-open"), "true");
      assert.equal(styleProps.get("--h5-vv-height"), "520px");

      cleanup();
      assert.equal(fakeWindow.__POCKET_SET_KEYBOARD__, undefined);
    } finally {
      g.window = prevWindow;
      g.document = prevDoc;
      if (prevNav) Object.defineProperty(g, "navigator", prevNav);
    }
  });

  test("bridge.ts pushSystemNotification reports honest Harmony permission denied / granted / error states", async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;

    try {
      const { pushSystemNotification, resetNotificationDedupForTest } = await import("../src/lib/bridge.ts");

      // 1. Permission denied -> MUST NOT fabricate ok:true / granted
      resetNotificationDedupForTest();
      g.window = {
        PocketHarmony: {
          notify: async () => JSON.stringify({ ok: false, status: "denied", permission: "denied", detail: "系统未授予通知权限" }),
        },
      };
      const denied = await pushSystemNotification("提醒", "需要你确认", { skipDedup: true });
      assert.equal(denied.ok, false);
      assert.equal(denied.status, "denied");
      assert.equal(denied.permission, "denied");
      assert.equal(denied.backend, "harmony");
      assert.equal(denied.soundPlayed, false);

      // 2. Permission granted -> reports sent + granted
      g.window = {
        PocketHarmony: {
          notify: async () => JSON.stringify({ ok: true, status: "sent", permission: "granted" }),
        },
      };
      const granted = await pushSystemNotification("提醒", "任务完成", { skipDedup: true, osSound: "default" });
      assert.equal(granted.ok, true);
      assert.equal(granted.status, "sent");
      assert.equal(granted.permission, "granted");
      assert.equal(granted.backend, "harmony");
      assert.equal(granted.soundPlayed, true);

      // 3. Native throw -> reports error, never falls through to fake granted
      g.window = {
        PocketHarmony: {
          notify: async () => { throw new Error("IPC failed"); },
        },
      };
      const errored = await pushSystemNotification("提醒", "异常测试", { skipDedup: true });
      assert.equal(errored.ok, false);
      assert.equal(errored.status, "error");
      assert.equal(errored.backend, "harmony");
    } finally {
      g.window = prevWindow;
    }
  });
});
