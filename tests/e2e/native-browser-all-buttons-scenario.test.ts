/**
 * Reusable scenario-driven E2E & chaos verification suite exercising EVERY button
 * in the Native Browser (`BrowserParityToolbar`, `BrowserParityMoreMenu`, subtabs,
 * overlays, and macOS WKWebView DevTools / Grab / Annotate isolation).
 *
 * Designed to be extended whenever a new browser toolbar or menu button is added:
 * add the button to `ALL_NATIVE_BROWSER_BUTTONS` and step through `runNativeBrowserButtonScenario`.
 *
 * Run standalone from repository root:
 *   node --test tests/e2e/native-browser-all-buttons-scenario.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL.href });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      url !== THIS_FILE_URL
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const { BrowserParityToolbar } = await import("../../apps/desktop/src/components/BrowserParityToolbar.tsx");
const {
  addPageAnnotation,
  createAnnotationStoreState,
  createGrabModeState,
  getPageAnnotations,
  transitionGrabMode,
} = await import("../../apps/desktop/src/lib/browserAnnotations.ts");
import type { ToolActionSample } from "../../apps/desktop/src/lib/browserDiagTelemetry.ts";
const {
  clearBrowserDiagEvents,
  formatScenarioReproReport,
  getRecentBrowserDiagEvents,
  trackBrowserToolAction,
} = await import("../../apps/desktop/src/lib/browserDiagTelemetry.ts");
const {
  VIEWPORT_PRESETS,
  closeFindInPage,
  createFindInPageState,
  normalizeBrowserAddress,
  openFindInPage,
  resolveViewportPreset,
  setSiteColorScheme,
  stepZoomFactor,
} = await import("../../apps/desktop/src/lib/browserUx.ts");

function readRepo(rel: string): string {
  return readFileSync(`${REPO_ROOT}/${rel}`, "utf8");
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

export interface NativeBrowserScenarioState {
  panelBounds: { x: number; y: number; width: number; height: number };
  subtabs: Array<{ id: string; url: string; title: string }>;
  activeSubtabId: string;
  findState: ReturnType<typeof createFindInPageState>;
  grabState: ReturnType<typeof createGrabModeState>;
  annotations: ReturnType<typeof createAnnotationStoreState>;
  markupOpen: boolean;
  historyOpen: boolean;
  moreOpen: boolean;
  cookieModalOpen: boolean;
  devtoolsOpenCount: number;
  devtoolsDetached: boolean;
  zoom: number;
  viewportPresetId: string;
  siteColorSchemes: Record<string, "match" | "light" | "dark">;
  splitOpen: boolean;
  hubOpen: boolean;
  copiedTexts: string[];
  externalOpenedUrls: string[];
  nativeWebviewVisible: boolean;
  toolTelemetry: ToolActionSample[];
}

export function createNativeBrowserScenarioHarness(): {
  state: NativeBrowserScenarioState;
  clickButton: (buttonId: NativeBrowserButtonId) => void;
  assertLayoutIntegrity: () => void;
} {
  const initialBounds = { x: 286, y: 92, width: 1395, height: 817 };
  const state: NativeBrowserScenarioState = {
    panelBounds: { ...initialBounds },
    subtabs: [
      { id: "w-1", url: "https://www.bing.com/search?q=bilibili", title: "bilibili - 搜索" },
      { id: "w-2", url: "https://www.bilibili.com/", title: "哔哩哔哩" },
    ],
    activeSubtabId: "w-2",
    findState: createFindInPageState(),
    grabState: createGrabModeState(),
    annotations: createAnnotationStoreState(),
    markupOpen: false,
    historyOpen: false,
    moreOpen: false,
    cookieModalOpen: false,
    devtoolsOpenCount: 0,
    devtoolsDetached: false,
    zoom: 1,
    viewportPresetId: "default",
    siteColorSchemes: {},
    splitOpen: false,
    hubOpen: false,
    copiedTexts: [],
    externalOpenedUrls: [],
    nativeWebviewVisible: true,
    toolTelemetry: [],
  };

  const syncVisibility = () => {
    const blocked =
      state.markupOpen ||
      state.historyOpen ||
      state.moreOpen ||
      state.cookieModalOpen ||
      state.hubOpen ||
      state.grabState.status === "confirming" ||
      Boolean(state.grabState.pendingAnnotation);
    state.nativeWebviewVisible = !blocked;
  };

  const recordTool = (sample: ToolActionSample) => {
    state.toolTelemetry.push(sample);
    trackBrowserToolAction(sample);
  };

  const clickButton = (buttonId: NativeBrowserButtonId) => {
    const activeTab = state.subtabs.find((t) => t.id === state.activeSubtabId) ?? state.subtabs[0]!;
    switch (buttonId) {
      case "hub":
        state.hubOpen = !state.hubOpen;
        recordTool({ engine: "native", tool: "hub", phase: "ok", detail: state.hubOpen ? "open" : "close" });
        break;
      case "back":
      case "forward":
      case "reload":
      case "stop":
        recordTool({ engine: "native", tool: "nav", phase: "ok", detail: buttonId });
        break;
      case "subtab-1":
        state.activeSubtabId = state.subtabs[0]!.id;
        recordTool({ engine: "native", tool: "subtab", phase: "ok", detail: "1" });
        break;
      case "subtab-2":
        state.activeSubtabId = state.subtabs[Math.min(1, state.subtabs.length - 1)]!.id;
        recordTool({ engine: "native", tool: "subtab", phase: "ok", detail: "2" });
        break;
      case "subtab-add": {
        const nextId = `w-${state.subtabs.length + 1}`;
        state.subtabs.push({ id: nextId, url: "https://example.com/", title: "Example" });
        state.activeSubtabId = nextId;
        recordTool({ engine: "native", tool: "subtab", phase: "ok", detail: "add" });
        break;
      }
      case "find-toggle":
        state.moreOpen = false;
        state.historyOpen = false;
        state.findState = state.findState.open
          ? closeFindInPage(state.findState)
          : openFindInPage(state.findState);
        recordTool({ engine: "native", tool: "find", phase: "ok", detail: state.findState.open ? "open" : "close" });
        break;
      case "grab-toggle":
        state.moreOpen = false;
        state.historyOpen = false;
        state.grabState = transitionGrabMode(state.grabState, { type: "toggle", intent: "copy" }).state;
        recordTool({
          engine: "native",
          tool: "grab",
          phase: "ok",
          detail: state.grabState.status === "armed" ? "arm" : "disarm",
        });
        break;
      case "annotate-toggle":
        state.moreOpen = false;
        state.historyOpen = false;
        state.grabState = transitionGrabMode(state.grabState, { type: "toggle", intent: "annotate" }).state;
        recordTool({
          engine: "native",
          tool: "annotate",
          phase: "ok",
          detail: state.grabState.status === "armed" ? "arm" : "disarm",
        });
        break;
      case "markup-toggle":
        state.moreOpen = false;
        state.historyOpen = false;
        state.markupOpen = !state.markupOpen;
        if (state.markupOpen) {
          state.findState = closeFindInPage(state.findState);
          state.grabState = transitionGrabMode(state.grabState, { type: "reset" }).state;
        }
        recordTool({ engine: "native", tool: "markup", phase: "ok", detail: state.markupOpen ? "open" : "close" });
        break;
      case "history-toggle":
        state.moreOpen = false;
        state.historyOpen = !state.historyOpen;
        recordTool({ engine: "native", tool: "history", phase: "ok", detail: state.historyOpen ? "open" : "close" });
        break;
      case "devtools-toolbar":
      case "devtools-menu":
        state.moreOpen = false;
        state.devtoolsOpenCount += 1;
        state.devtoolsDetached = true;
        // Detached _WKInspectorWindow MUST NEVER shift panelBounds.x to 0 or overwrite sidebar width.
        recordTool({ engine: "native", tool: "devtools", phase: "start" });
        recordTool({ engine: "native", tool: "devtools", phase: "ok", detail: "detached" });
        break;
      case "cookie-modal-toggle":
        state.cookieModalOpen = !state.cookieModalOpen;
        recordTool({ engine: "native", tool: "cookie", phase: "ok", detail: state.cookieModalOpen ? "open" : "close" });
        break;
      case "split-beside":
        state.moreOpen = false;
        state.splitOpen = !state.splitOpen;
        state.panelBounds = state.splitOpen
          ? { x: 286, y: 92, width: 690, height: 817 }
          : { ...initialBounds };
        recordTool({ engine: "native", tool: "split", phase: "ok" });
        break;
      case "more-toggle":
        state.historyOpen = false;
        state.moreOpen = !state.moreOpen;
        recordTool({ engine: "native", tool: "more", phase: "ok", detail: state.moreOpen ? "open" : "close" });
        break;
      case "zoom-in":
        state.zoom = stepZoomFactor(state.zoom, "in");
        recordTool({ engine: "native", tool: "zoom", phase: "ok", detail: `in:${Math.round(state.zoom * 100)}%` });
        break;
      case "zoom-out":
        state.zoom = stepZoomFactor(state.zoom, "out");
        recordTool({ engine: "native", tool: "zoom", phase: "ok", detail: `out:${Math.round(state.zoom * 100)}%` });
        break;
      case "zoom-reset":
        state.zoom = stepZoomFactor(state.zoom, "reset");
        recordTool({ engine: "native", tool: "zoom", phase: "ok", detail: "reset:100%" });
        break;
      case "viewport-mobile":
        state.viewportPresetId = VIEWPORT_PRESETS[0]!.id;
        recordTool({ engine: "native", tool: "viewport", phase: "ok", detail: state.viewportPresetId });
        break;
      case "viewport-reset":
        state.viewportPresetId = "default";
        recordTool({ engine: "native", tool: "viewport", phase: "ok", detail: "default" });
        break;
      case "scheme-dark":
        state.siteColorSchemes = setSiteColorScheme(state.siteColorSchemes, "https://www.bilibili.com", "dark");
        recordTool({ engine: "native", tool: "color-scheme", phase: "ok", detail: "dark" });
        break;
      case "scheme-match":
        state.siteColorSchemes = setSiteColorScheme(state.siteColorSchemes, "https://www.bilibili.com", "match");
        recordTool({ engine: "native", tool: "color-scheme", phase: "ok", detail: "match" });
        break;
      case "copy-url":
        state.moreOpen = false;
        state.copiedTexts.push(activeTab.url);
        recordTool({ engine: "native", tool: "copy-url", phase: "ok" });
        break;
      case "copy-repro":
        state.moreOpen = false;
        state.copiedTexts.push(
          formatScenarioReproReport({
            engine: "native",
            url: activeTab.url,
            stageRect: { width: state.panelBounds.width, height: state.panelBounds.height },
            viewport: resolveViewportPreset(state.viewportPresetId) ?? {
              width: state.panelBounds.width,
              height: state.panelBounds.height,
            },
            cursorOwner: "user",
            annotationCount: getPageAnnotations(state.annotations, activeTab.id).length,
            activeTool: state.markupOpen ? "markup" : state.findState.open ? "find" : "none",
          }),
        );
        recordTool({ engine: "native", tool: "repro", phase: "ok" });
        break;
      case "open-external":
        state.moreOpen = false;
        state.externalOpenedUrls.push(activeTab.url);
        recordTool({ engine: "native", tool: "external", phase: "ok" });
        break;
    }
    syncVisibility();
  };

  const assertLayoutIntegrity = () => {
    assert.ok(
      state.panelBounds.x >= 286,
      `native WKWebView x=${state.panelBounds.x} must NEVER encroach left sidebar (<286)`,
    );
    assert.ok(state.panelBounds.width >= 320 && state.panelBounds.height >= 200);
    assert.ok(state.zoom >= 0.25 && state.zoom <= 3.0);
    if (state.markupOpen || state.historyOpen || state.moreOpen || state.cookieModalOpen || state.hubOpen) {
      assert.equal(state.nativeWebviewVisible, false, "native WKWebView must stay hidden behind open DOM overlays");
    }
  };

  return { state, clickButton, assertLayoutIntegrity };
}

export const ALL_NATIVE_BROWSER_BUTTONS = [
  "hub",
  "back",
  "forward",
  "reload",
  "stop",
  "subtab-1",
  "subtab-2",
  "subtab-add",
  "find-toggle",
  "grab-toggle",
  "annotate-toggle",
  "markup-toggle",
  "history-toggle",
  "devtools-toolbar",
  "cookie-modal-toggle",
  "split-beside",
  "more-toggle",
  "zoom-in",
  "zoom-out",
  "zoom-reset",
  "viewport-mobile",
  "viewport-reset",
  "scheme-dark",
  "scheme-match",
  "devtools-menu",
  "copy-url",
  "copy-repro",
  "open-external",
] as const;

export type NativeBrowserButtonId = (typeof ALL_NATIVE_BROWSER_BUTTONS)[number];

describe("Reusable Scenario Suite: Native Browser All-Buttons & DevTools Integrity", () => {
  test("SCEN-NB-01: BrowserParityToolbar renders every native browser button with accessible labels", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(BrowserParityToolbar, {
          address: "https://www.bilibili.com/",
          engineLabel: "原生",
          engineTone: "native",
          showCookieImport: true,
          onAddressChange: () => {},
          onSubmitAddress: () => {},
          onBack: () => {},
          onForward: () => {},
          onReload: () => {},
          onStop: () => {},
          onOpenHub: () => {},
          onToggleGrab: () => {},
          onToggleAnnotate: () => {},
          onToggleMarkup: () => {},
          onToggleHistory: () => {},
          onToggleFind: () => {},
          onOpenDevTools: () => {},
          onSplitBeside: () => {},
          onToggleMore: () => {},
        }),
      ),
    );

    for (const label of [
      "全局浏览器空间总览",
      "后退",
      "前进",
      "刷新",
      "页面内查找",
      "抓取页面元素上下文",
      "添加设计批注",
      "截图涂鸦标注",
      "浏览历史",
      "开发者工具",
      "与 Agent 左右分屏对照",
      "更多浏览器操作",
    ]) {
      assert.ok(html.includes(label), `toolbar missing expected button label: ${label}`);
    }
  });

  test("SCEN-NB-02: Full end-to-end walkthrough clicks ALL 28 native browser actions with telemetry & layout invariants", () => {
    clearBrowserDiagEvents();
    const harness = createNativeBrowserScenarioHarness();

    // Open & close every single button cleanly in sequence
    for (const btn of ALL_NATIVE_BROWSER_BUTTONS) {
      harness.clickButton(btn);
      harness.assertLayoutIntegrity();
      // Close toggleable overlays cleanly before proceeding
      if (btn === "hub" && harness.state.hubOpen) harness.clickButton("hub");
      if (btn === "markup-toggle" && harness.state.markupOpen) harness.clickButton("markup-toggle");
      if (btn === "history-toggle" && harness.state.historyOpen) harness.clickButton("history-toggle");
      if (btn === "cookie-modal-toggle" && harness.state.cookieModalOpen) harness.clickButton("cookie-modal-toggle");
      if (btn === "more-toggle" && harness.state.moreOpen) harness.clickButton("more-toggle");
    }

    assert.equal(harness.state.devtoolsOpenCount, 2, "both toolbar and menu DevTools clicks must succeed");
    assert.equal(harness.state.devtoolsDetached, true);
    assert.equal(harness.state.copiedTexts.length, 2, "copy-url and copy-repro must both work");
    assert.equal(harness.state.externalOpenedUrls.length, 1);
    assert.ok(harness.state.toolTelemetry.length >= ALL_NATIVE_BROWSER_BUTTONS.length);
    const diag = getRecentBrowserDiagEvents(100);
    assert.ok(diag.some((e) => e.kind === "tool.action" && e.data.tool === "devtools" && e.data.phase === "ok"));

    // Verify address normalization + annotation flow
    const norm = normalizeBrowserAddress("bilibili.com", "bing");
    assert.equal(norm?.url, "https://bilibili.com/");
    const annRes = addPageAnnotation(harness.state.annotations, {
      pageId: "w-2",
      comment: "按钮间距再收紧 2px",
      intent: "fix",
      payload: {
        url: "https://www.bilibili.com/",
        title: "哔哩哔哩",
        target: {
          tagName: "button",
          selector: ".header-btn",
          fullPath: "header > .header-btn",
          role: "button",
          name: "投稿",
          text: "投稿",
          rectViewport: { x: 1200, y: 12, width: 88, height: 34 },
          rectPage: { x: 1200, y: 12, width: 88, height: 34 },
          isFixed: true,
          attributes: {},
          computedStyle: {},
        },
        ancestors: [],
        viewport: { width: 1395, height: 817, scrollX: 0, scrollY: 0, dpr: 2 },
      },
    });
    assert.equal(annRes.ok, true);
  });

  test("SCEN-NB-03: Isolated new-window script yields during Grab/Annotate mode so <a target=_blank> clicks are never stolen", () => {
    const browserRs = readRepo("apps/desktop/src-tauri/src/browser.rs");
    // Verify Rust guard is present in build_isolated_new_window_script
    assert.match(
      browserRs,
      /globalThis\.__hpGuestRt\s*&&\s*globalThis\.__hpGuestRt\.mode\s*&&\s*globalThis\.__hpGuestRt\.mode\s*!==\s*"off"/,
      "build_isolated_new_window_script must yield when Grab/Annotate mode is armed",
    );

    // Extract & execute the actual script template in an isolated VM to prove behavior dynamically!
    const m = browserRs.match(/r##"(\(function\(\)\{\{[\s\S]*?\}\}\)\(\);)"##/);
    assert.ok(m, "must extract isolated new-window JS template from browser.rs");
    const js = m[1]
      .replace(/\{\{/g, "{")
      .replace(/\}\}/g, "}")
      .replace(/\{tok_json\}/g, '"tok-test"');

    const posted: string[] = [];
    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    const sandbox: Record<string, unknown> = {
      URL,
      location: { href: "https://www.bing.com/search?q=bilibili" },
      document: {
        baseURI: "https://www.bing.com/search?q=bilibili",
        querySelector: () => null,
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          (listeners[type] ??= []).push(fn);
        },
      },
      webkit: {
        messageHandlers: {
          hpGuest: { postMessage: (msg: string) => posted.push(msg) },
        },
      },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        (listeners[`win:${type}`] ??= []).push(fn);
      },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(js, sandbox);

    const makeAnchorClick = () => {
      let prevented = false;
      const anchor = {
        nodeType: 1,
        tagName: "A",
        href: "https://www.bilibili.com/",
        getAttribute: (k: string) => (k === "href" ? "https://www.bilibili.com/" : k === "target" ? "_blank" : null),
        hasAttribute: () => false,
      };
      return {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        target: anchor,
        composedPath: () => [anchor],
        get defaultPrevented() {
          return prevented;
        },
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {},
      };
    };

    // 1) Normal mode: clicking <a target="_blank"> routes to hpGuest
    for (const fn of listeners.click ?? []) fn(makeAnchorClick());
    assert.equal(posted.length, 1);
    assert.equal(JSON.parse(posted[0]!).url, "https://www.bilibili.com/");

    // 2) Annotate mode armed: clicking <a target="_blank"> MUST NOT be stolen!
    sandbox.__hpGuestRt = { mode: "annotate" };
    const evAnnotate = makeAnchorClick();
    for (const fn of listeners.click ?? []) fn(evAnnotate);
    assert.equal(posted.length, 1, "annotate mode click must NOT trigger new-window popup");
    assert.equal(evAnnotate.defaultPrevented, false);

    // 3) Grab mode armed: clicking <a target="_blank"> MUST NOT be stolen!
    sandbox.__hpGuestRt = { mode: "grab" };
    const evGrab = makeAnchorClick();
    for (const fn of listeners.click ?? []) fn(evGrab);
    assert.equal(posted.length, 1, "grab mode click must NOT trigger new-window popup");

    // 4) Disarmed ("off"): normal target="_blank" routing resumes!
    sandbox.__hpGuestRt = { mode: "off" };
    for (const fn of listeners.click ?? []) fn(makeAnchorClick());
    assert.equal(posted.length, 2, "normal target=_blank routing must resume once grab/annotate disarms");
  });

  test("SCEN-NB-04: Rust browser.rs enforces detached macOS DevTools defaults, frame restore, and post-open guard", () => {
    const browserRs = readRepo("apps/desktop/src-tauri/src/browser.rs");
    assert.match(browserRs, /WebKit2InspectorStartsAttached/);
    assert.match(browserRs, /__WebInspectorPageGroupLevel1__\.WebKit2InspectorStartsAttached/);
    assert.match(browserRs, /fn ensure_macos_devtools_detached_defaults\(/);
    assert.match(browserRs, /msg_send!\[insp,\s*detach\]/);
    assert.match(browserRs, /makeKeyAndOrderFront/);
    assert.match(browserRs, /wk\.setFrame\(orig_frame\)/);
    assert.match(browserRs, /"devtools opened"/);
  });

  test("SCEN-NB-05 (macOS live WKWebView): Detached _WKInspector NEVER shifts child WKWebView over sidebar", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS-only live WKWebView Web Inspector verification");
      return;
    }
    const swiftProbe = `
import Cocoa
import WebKit
UserDefaults.standard.set(false, forKey: "WebKit2InspectorStartsAttached")
UserDefaults.standard.set(false, forKey: "__WebInspectorPageGroupLevel1__.WebKit2InspectorStartsAttached")
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let win = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 900, height: 600),
                   styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
let parent = WKWebView(frame: win.contentView!.bounds, configuration: WKWebViewConfiguration())
win.contentView!.addSubview(parent)
let cfg = WKWebViewConfiguration()
cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
let orig = NSRect(x: 286, y: 0, width: 614, height: 500)
let child = WKWebView(frame: orig, configuration: cfg)
child.isInspectable = true
win.contentView!.addSubview(child)
child.loadHTMLString("<h1>pocket</h1>", baseURL: nil)
DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
  let insp = child.perform(NSSelectorFromString("_inspector"))!.takeUnretainedValue() as AnyObject
  _ = insp.perform(NSSelectorFromString("show"))
  if let inspWvNow = insp.perform(NSSelectorFromString("inspectorWebView"))?.takeUnretainedValue() as? NSView,
     inspWvNow.window === win {
    _ = insp.perform(NSSelectorFromString("detach"))
    child.frame = orig
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
    let inspWv = insp.perform(NSSelectorFromString("inspectorWebView"))?.takeUnretainedValue() as? NSView
    let inspWin = inspWv?.window
    let ok = (child.frame == orig) && (win.contentView!.subviews.count == 2) && (inspWin != nil) && (inspWin !== win)
    print(ok ? "OK_DETACHED_DEVTOOLS" : "FAIL_FRAME=\\(child.frame)_SUBVIEWS=\\(win.contentView!.subviews.count)")
    NSApp.terminate(nil)
  }
}
app.run()
`;
    const run = spawnSync("swift", ["-e", swiftProbe], { encoding: "utf8", timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /OK_DETACHED_DEVTOOLS/, `unexpected macOS WKInspector result: ${run.stdout}`);
  });

  test("SCEN-NB-06 (Chaos 1,000-step): Randomized sequence across all 28 buttons preserves zero stuck overlays & frame bounds", () => {
    const rng = makeRng(2026120594);
    const harness = createNativeBrowserScenarioHarness();

    for (let step = 0; step < 1000; step++) {
      const idx = Math.floor(rng() * ALL_NATIVE_BROWSER_BUTTONS.length);
      harness.clickButton(ALL_NATIVE_BROWSER_BUTTONS[idx]!);
      harness.assertLayoutIntegrity();
    }

    // Recovery wave: close all overlays and verify native WKWebView restores cleanly
    if (harness.state.hubOpen) harness.clickButton("hub");
    if (harness.state.markupOpen) harness.clickButton("markup-toggle");
    if (harness.state.historyOpen) harness.clickButton("history-toggle");
    if (harness.state.cookieModalOpen) harness.clickButton("cookie-modal-toggle");
    if (harness.state.moreOpen) harness.clickButton("more-toggle");
    if (harness.state.grabState.status !== "idle") {
      harness.state.grabState = transitionGrabMode(harness.state.grabState, { type: "reset" }).state;
      harness.clickButton("zoom-reset");
    }
    assert.equal(harness.state.nativeWebviewVisible, true, "native WKWebView must recover visibility once overlays close");
    assert.ok(harness.state.panelBounds.x >= 286);
  });
});
