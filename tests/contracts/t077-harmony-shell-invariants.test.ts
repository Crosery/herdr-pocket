/**
 * Contract & runtime tests for HarmonyOS NEXT shell P0/P1 invariants:
 * - P0 #3: `module.json5` splits Home launcher skill & browsable dual-scheme OAuth deep-link skill (`herdrpocket` + `atmamis`).
 * - P0 #4: WebView renderer recovery detaches URL listener and re-queues OAuth callbacks without silent drop.
 * - P1 #5: 3-button virtual nav bar safe-area (`Math.max(navArea, sysArea)`) + `TYPE_KEYBOARD` avoid-area + `pwa.ts` Harmony keyboard tracking.
 * - P1 #6: `.mp4` / `.webmanifest` MIME + HTTP `Range` (`206 Partial Content`) + `WebDownloadDelegate` + honest notification permission & `pref.flush().catch(...)`.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const readRepo = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTOCOL_ENTRY_URL, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL?.startsWith("file://")
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const candidate = new URL(base.href + ext);
        if (existsSync(fileURLToPath(candidate))) {
          return { url: candidate.href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

describe("HarmonyOS NEXT Shell — P0 Launcher & Dual-Scheme OAuth Deep-Link Manifest", () => {
  test("module.json5 declares two independent skills: Home icon (no uris) and Browsable (herdrpocket + atmamis)", () => {
    const raw = readRepo("apps/harmony/entry/src/main/module.json5");
    const parsed = JSON.parse(raw) as {
      module: {
        abilities: Array<{
          name: string;
          skills: Array<{ entities?: string[]; actions?: string[]; uris?: Array<{ scheme?: string }> }>;
        }>;
      };
    };
    const entry = parsed.module.abilities.find((a) => a.name === "EntryAbility");
    assert.ok(entry, "EntryAbility must exist");
    assert.equal(entry.skills.length, 2, "skills must be split into 2 independent entries");

    const homeSkill = entry.skills.find((s) => s.entities?.includes("entity.system.home"));
    assert.ok(homeSkill, "home launcher skill must exist");
    assert.deepEqual(homeSkill.entities, ["entity.system.home"]);
    assert.deepEqual(homeSkill.actions, ["action.system.home"]);
    assert.equal(homeSkill.uris, undefined, "home launcher skill must NOT carry uris");

    const browsableSkill = entry.skills.find((s) => s.entities?.includes("entity.system.browsable"));
    assert.ok(browsableSkill, "browsable deep-link skill must exist");
    assert.deepEqual(browsableSkill.entities, ["entity.system.browsable"]);
    assert.deepEqual(browsableSkill.actions, ["ohos.want.action.viewData"]);
    const schemes = (browsableSkill.uris ?? []).map((u) => u.scheme).sort();
    assert.deepEqual(schemes, ["atmamis", "herdrpocket"]);
  });
});

describe("HarmonyOS NEXT Shell — P0 Renderer Recovery OAuth Callback Preservation", () => {
  test("Index.ets & PocketHarmonyBridge.ets detach listeners in scheduleWebRecovery, re-queue on !pageReady, and drain on onPageEnd", () => {
    const indexEts = readRepo("apps/harmony/entry/src/main/ets/pages/Index.ets");
    const bridgeEts = readRepo("apps/harmony/entry/src/main/ets/bridge/PocketHarmonyBridge.ets");

    assert.match(indexEts, /private scheduleWebRecovery\(\): void \{[\s\S]*?this\.pageReady = false;[\s\S]*?this\.bridge\.setOpenUrlListener\(null\);/);
    assert.match(indexEts, /private pushOpenUrl\(url: string\): void \{[\s\S]*?if \(!this\.pageReady\) \{[\s\S]*?this\.bridge\.setOpenUrlListener\(null\);[\s\S]*?this\.bridge\.setPendingOpenUrl\(url\);[\s\S]*?return;/);
    assert.match(indexEts, /\.onPageEnd\(\(\) => \{[\s\S]*?this\.bridge\.takePendingOpenUrl\(\);/);
    assert.match(bridgeEts, /takePendingOpenUrl\(\): string \{/);
    assert.match(bridgeEts, /consumePendingOpenUrl\(\): string \{[\s\S]*?return this\.takePendingOpenUrl\(\);/);

    // Deterministic behavioral simulation of the exact recovery -> OAuth callback -> onPageEnd lifecycle
    let pendingUrl = "";
    let urlListener: ((url: string) => void) | null = null;
    let pageReady = true;
    const deliveredToWeb: string[] = [];

    const bridge = {
      setOpenUrlListener(l: ((url: string) => void) | null) {
        urlListener = l;
        if (l && pendingUrl) {
          const u = this.takePendingOpenUrl();
          if (u) l(u);
        }
      },
      setPendingOpenUrl(u: string) {
        if (urlListener) urlListener(u);
        else pendingUrl = u;
      },
      takePendingOpenUrl() {
        const u = pendingUrl;
        pendingUrl = "";
        return u;
      },
    };
    const pushOpenUrl = (u: string) => {
      if (!pageReady) {
        bridge.setOpenUrlListener(null);
        bridge.setPendingOpenUrl(u);
        return;
      }
      deliveredToWeb.push(u);
    };

    // Initial load registers listener
    bridge.setOpenUrlListener(pushOpenUrl);
    // Renderer exits -> scheduleWebRecovery
    pageReady = false;
    bridge.setOpenUrlListener(null);
    // OAuth callback arrives via onNewWant during renderer recovery
    const callbackUrl = "herdrpocket://auth/callback#sessionToken=tok_1&provider=github&tenantId=t1&expiresAt=9999999999999&state=st1";
    bridge.setPendingOpenUrl(callbackUrl);
    assert.equal(deliveredToWeb.length, 0, "must buffer until WebView page is ready");
    // Recovery completes -> onPageEnd fires
    pageReady = true;
    bridge.setOpenUrlListener(pushOpenUrl);
    const tail = bridge.takePendingOpenUrl();
    if (tail) pushOpenUrl(tail);
    assert.deepEqual(deliveredToWeb, [callbackUrl], "OAuth callback must be delivered exactly once after recovery");
  });
});

describe("HarmonyOS NEXT Shell — P1 Nav-Bar Safe Area, Soft Keyboard Avoidance, Live Avatar MP4 Range, Downloads & Honest Notifications", () => {
  test("EntryAbility.ets covers 3-button nav bar and TYPE_KEYBOARD; Index.ets serves MP4 Range 206 + WebDownloadDelegate; Bridge handles real notify & flush.catch", () => {
    const entryEts = readRepo("apps/harmony/entry/src/main/ets/entryability/EntryAbility.ets");
    const indexEts = readRepo("apps/harmony/entry/src/main/ets/pages/Index.ets");
    const bridgeEts = readRepo("apps/harmony/entry/src/main/ets/bridge/PocketHarmonyBridge.ets");
    const kbCss = readRepo("apps/desktop/src/styles/harmony-keyboard.css");

    // 1. 3-button virtual nav bar + TYPE_KEYBOARD
    assert.match(entryEts, /Math\.max\(navArea\.bottomRect\.height,\s*sysArea\.bottomRect\.height\)/);
    assert.match(entryEts, /AvoidAreaType\.TYPE_KEYBOARD/);
    assert.match(entryEts, /setKeyboard\(/);
    assert.match(kbCss, /html\[data-client="harmony"\]\[data-kb-open="true"\]/);

    // 2. Live Avatar .mp4 + .webmanifest + HTTP Range 206 + Accept-Ranges + Content-Range + 416
    assert.match(indexEts, /lower\.endsWith\('\.mp4'\)[\s\S]*?mime:\s*'video\/mp4'/);
    assert.match(indexEts, /lower\.endsWith\('\.webmanifest'\)[\s\S]*?mime:\s*'application\/manifest\+json'/);
    assert.match(indexEts, /Accept-Ranges/);
    assert.match(indexEts, /Content-Range/);
    assert.match(indexEts, /setResponseCode\(206\)/);
    assert.match(indexEts, /setResponseCode\(416\)/);

    // 3. WebDownloadDelegate mounted for blob: downloads
    assert.match(indexEts, /new webview\.WebDownloadDelegate\(\)/);
    assert.match(indexEts, /setDownloadDelegate\(/);
    assert.match(indexEts, /onBeforeDownload\(/);

    // 4. Honest notification permission + pref.flush().catch
    assert.match(bridgeEts, /notificationManager\.isNotificationEnabled\(\)/);
    assert.match(bridgeEts, /notificationManager\.requestEnableNotification\(this\.context\)/);
    const flushMatches = bridgeEts.match(/this\.pref\.flush\(\)\.catch\(/g) ?? [];
    assert.equal(flushMatches.length, 2, "both setPref and deletePref must catch pref.flush() rejections");
    assert.match(indexEts, /PROXY_ASYNC_METHODS[\s\S]*?'notify'/);
  });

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
      const { initH5Pwa } = await import("../../apps/desktop/src/lib/pwa.ts");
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
      const { pushSystemNotification, resetNotificationDedupForTest } = await import("../../apps/desktop/src/lib/bridge.ts");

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
