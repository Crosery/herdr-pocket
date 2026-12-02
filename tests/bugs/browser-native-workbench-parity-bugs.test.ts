/**
 * Failing-First Real UI-Mount, Rust/IPC Seam, and Legacy-UA Anti-Poisoning TDD Suite
 * for Native 60fps Built-in Browser (`WebPane`) Workbench Parity.
 *
 * Every test asserts the EXPECTED CORRECT parity & anti-poisoning behavior across:
 *   - Real React SSR mounts (`WebPane`, `BrowserParityToolbar`, `BrowserParityStageOverlays`,
 *     `BrowserMarkupOverlay`, `BrowserAnnotationOverlay`, `BrowserFindBar`)
 *   - Native WKWebView z-order visibility & frozen backdrop contract (`WorkbenchView.tsx`,
 *     `useBrowserParityController.ts`, `BrowserParityStageOverlays.tsx`)
 *   - Native Rust + Tauri + Bridge IPC seam (`apps/desktop/src-tauri/src/browser.rs`,
 *     `apps/desktop/src-tauri/src/lib.rs`, `apps/desktop/src-tauri/Cargo.toml`,
 *     `apps/desktop/src/lib/bridge.ts`, `apps/desktop/src/lib/native.ts`)
 *   - Legacy-UA downgrade URL anti-poisoning & recovery (`browserUx.ts`, `browserSpaces.ts`, `browser.rs`)
 *   - `WebPane` history, omnibox suggestions, shortcuts, and load-error recovery
 *   - `AiBrowserTabPane.tsx` & `ShellWork.tsx` parity & agent handoff fixes
 *
 * Paired contract & bug ledger:
 *   `tests/bugs/browser-native-workbench-parity-bugs.md`
 *
 * Run directly from repository root (zero external loader flags required):
 *   node --test tests/bugs/browser-native-workbench-parity-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

// ---------------------------------------------------------------------------
// Self-contained Desktop Module Loader (works from repo root & clean worktrees)
// ---------------------------------------------------------------------------

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(REPO_ROOT, "apps/desktop/package.json");
  if (existsSync(path.resolve(REPO_ROOT, "apps/desktop/node_modules"))) {
    return localPkg;
  }
  // Support clean git worktrees whose shared main checkout holds installed node_modules.
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) {
          return mainPkg;
        }
      }
    }
  } catch {
    // Fall back to local package.json path.
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

type MockInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type MockListenFn = (event: string, cb: (ev: { payload: unknown }) => void) => Promise<() => void>;

const g = globalThis as unknown as {
  __hpParityTestInvoke?: MockInvokeFn;
  __hpParityTestListen?: MockListenFn;
  window?: Record<string, unknown>;
  document?: Record<string, unknown>;
  navigator?: Record<string, unknown>;
  localStorage?: Storage;
  matchMedia?: (query: string) => unknown;
  ResizeObserver?: new (cb: () => void) => { observe(): void; unobserve(): void; disconnect(): void };
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-parity-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-parity-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-parity-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-parity-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    // Extensionless relative TypeScript/TSX imports inside workspace sources.
    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseUrl = new URL(baseSpec!, context.parentURL);
      const baseFs = fileURLToPath(baseUrl);
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    // Bare specifiers imported by workspace code (react, react-dom/server, lucide-react, @radix-ui/*, etc.)
    // resolve from apps/desktop/package.json so node --test from repo root needs zero extra flags.
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-parity-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // Fall through to default resolution below.
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-parity-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-parity-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke(cmd, args) {
            const fn = globalThis.__hpParityTestInvoke;
            if (typeof fn === "function") return fn(cmd, args);
            return null;
          }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-parity-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen(event, cb) {
            const fn = globalThis.__hpParityTestListen;
            if (typeof fn === "function") return fn(event, cb);
            return () => {};
          }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-parity-stub:tauri-noop") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function openUrl() {}
          export async function isPermissionGranted() { return false; }
          export async function requestPermission() { return "denied"; }
          export function sendNotification() {}
          export default {};
        `,
      };
    }

    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const sourceText = readFileSync(fsPath, "utf8");
          const out = ts.transpileModule(sourceText, {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }

    return nextLoad(url, context);
  },
});

// ---------------------------------------------------------------------------
// Safe SSR DOM / Storage Shims
// ---------------------------------------------------------------------------

function createMemoryStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(seed));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function installDesktopDomShims(opts?: { storageSeed?: Record<string, string>; tauri?: boolean }): () => void {
  const prevLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prev = {
    window: g.window,
    document: g.document,
    matchMedia: g.matchMedia,
    ResizeObserver: g.ResizeObserver,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
  };

  const storage = createMemoryStorage(opts?.storageSeed);
  const matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  });

  const noop = () => {};
  const fakeDoc = {
    hidden: false,
    visibilityState: "visible",
    body: {
      appendChild: noop,
      removeChild: noop,
    },
    documentElement: {
      dataset: {},
      style: { setProperty: noop },
    },
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    createElement: () => ({ style: {}, setAttribute: noop, click: noop }),
  };

  const fakeWin: Record<string, unknown> = {
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 2,
    localStorage: storage,
    document: fakeDoc,
    matchMedia,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => false,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
  };
  if (opts?.tauri !== false) {
    fakeWin.__TAURI_INTERNALS__ = {};
  }

  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  g.document = fakeDoc;
  g.window = fakeWin;
  g.matchMedia = matchMedia;
  g.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  g.requestAnimationFrame = () => 0;
  g.cancelAnimationFrame = noop;

  try {
    Object.defineProperty(globalThis, "navigator", {
      value: { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" },
      configurable: true,
      writable: true,
    });
  } catch {
    // Node's global navigator getter may not be writable on some runtimes; safe to keep default.
  }

  return () => {
    g.window = prev.window;
    g.document = prev.document;
    g.matchMedia = prev.matchMedia;
    g.ResizeObserver = prev.ResizeObserver;
    g.requestAnimationFrame = prev.requestAnimationFrame;
    g.cancelAnimationFrame = prev.cancelAnimationFrame;
    if (prevLocalStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", prevLocalStorageDesc);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
    if (prevNavigatorDesc) {
      try {
        Object.defineProperty(globalThis, "navigator", prevNavigatorDesc);
      } catch {
        // ignore
      }
    }
  };
}

// Install baseline desktop DOM shims before loading React + Desktop UI modules.
installDesktopDomShims({ tauri: true });

const React = (await import("react")) as typeof import("react");
const { renderToStaticMarkup } = (await import("react-dom/server")) as typeof import("react-dom/server");
const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");

// ---------------------------------------------------------------------------
// Shared Helpers & Assertions
// ---------------------------------------------------------------------------

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RAW_SELECT_RE = /<select\b/i;
const RAW_CHECKBOX_RE = /<input\b[^>]*\btype\s*=\s*["']checkbox["']/i;

function repoPath(rel: string): string {
  return path.resolve(REPO_ROOT, rel);
}

function readRepoText(rel: string): string {
  return readFileSync(repoPath(rel), "utf8");
}

function readOptionalRepoText(rel: string): string {
  const abs = repoPath(rel);
  return existsSync(abs) ? readFileSync(abs, "utf8") : "";
}

function assertPocketUiHtmlClean(html: string, label: string): void {
  assert.equal(
    RAW_SELECT_RE.test(html),
    false,
    `${label}: must not render raw native <select> elements (use PocketSelect)`,
  );
  assert.equal(
    RAW_CHECKBOX_RE.test(html),
    false,
    `${label}: must not render raw native <input type="checkbox"> elements (use PocketCheckbox/PocketSwitch)`,
  );
  assert.equal(
    EMOJI_RE.test(html),
    false,
    `${label}: must follow Herdr Pocket no-emoji UI guardrail`,
  );
}

function extractRustFnBlock(source: string, fnName: string): string | null {
  const re = new RegExp(`(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+${fnName}\\b`);
  const match = re.exec(source);
  if (!match) return null;
  const start = match.index;
  const openBrace = source.indexOf("{", start);
  if (openBrace < 0) return null;
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return source.slice(start);
}

function makeSampleGrabPayload(overrides?: { url?: string; selector?: string; tagName?: string }) {
  return {
    page: {
      sanitizedUrl: overrides?.url ?? "https://example.com/dashboard",
      title: "Example Dashboard",
      viewportWidth: 1280,
      viewportHeight: 800,
      scrollX: 0,
      scrollY: 0,
      capturedAt: "2026-12-02T10:00:00.000Z",
    },
    target: {
      tagName: overrides?.tagName ?? "button",
      selector: overrides?.selector ?? "button.cta-primary",
      elementPath: "main > section > button.cta-primary",
      fullPath: "html > body > main > section > button.cta-primary",
      cssClasses: "cta-primary",
      textSnippet: "Submit order",
      selectedText: "",
      htmlSnippet: '<button class="cta-primary">Submit order</button>',
      sourceFile: "src/App.tsx:42",
      reactComponents: "CheckoutForm",
      nearbyElements: ["input#email"],
      isFixed: false,
      attributes: { type: "submit" },
      accessibility: { role: "button", accessibleName: "Submit order" },
      rectViewport: { x: 120, y: 180, width: 140, height: 40 },
      rectPage: { x: 120, y: 180, width: 140, height: 40 },
      computedStyles: { color: "rgb(255, 255, 255)" },
    },
    nearbyText: ["Checkout"],
    ancestorPath: ["main", "section"],
    screenshot: null,
  };
}

// ===========================================================================
// BUG-NAT-001: Real React SSR Mount of <WebPane /> in WorkbenchView.tsx
// ===========================================================================

describe("BUG-NAT-001: Real React SSR mount of <WebPane /> exposes full native 60fps parity toolbar", () => {
  test("BUG-NAT-001a: <WebPane /> mounts via renderToStaticMarkup with all parity toolbar controls and Pocket UI hygiene", async () => {
    const restore = installDesktopDomShims({ tauri: true });
    try {
      const { WebPane } = await import("../../apps/desktop/src/views/WorkbenchView.tsx");
      assert.equal(typeof WebPane, "function", "WorkbenchView.tsx must export WebPane");

      const html = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(WebPane, {
            tab: { id: "w1", url: "https://example.com" },
            active: true,
            onOpenHub: () => {},
            onSplitBeside: () => {},
          }),
        ),
      );

      assert.ok(html.length > 200, "WebPane SSR output should be non-empty rendered markup");

      // Required parity toolbar controls on native 60fps WebPane
      const requiredControls: Array<[string, RegExp]> = [
        ["Element Grab button (抓取页面元素上下文)", /抓取页面元素上下文/],
        ["Design Annotations button (添加设计批注)", /添加设计批注/],
        ["7-Tool Screenshot Markup button (截图涂鸦标注)", /截图涂鸦标注/],
        ["Browser History button (浏览历史)", /浏览历史/],
        ["DevTools button (开发者工具)", /开发者工具/],
        ["Find in Page trigger (页面内查找)", /页面内查找/],
        ["Native 60fps engine pill (原生 60fps)", /原生 60fps/],
        ["Cookie Import control", /导入.*Cookie|导入.*登录态/],
        ["Split beside Agent button", /与 Agent 左右分屏对照/],
        ["More actions menu button (更多浏览器操作)", /更多浏览器操作/],
      ];

      const missing = requiredControls
        .filter(([, re]) => !re.test(html))
        .map(([name]) => name);

      assert.deepEqual(
        missing,
        [],
        `Mounted <WebPane /> is missing required native parity toolbar controls: ${missing.join(", ")}`,
      );

      assertPocketUiHtmlClean(html, "<WebPane /> SSR output");
    } finally {
      restore();
    }
  });

  test("BUG-NAT-001b: shared browser parity architecture modules exist and are wired into WorkbenchView.tsx", () => {
    const requiredModules = [
      "apps/desktop/src/components/BrowserParityToolbar.tsx",
      "apps/desktop/src/components/BrowserParityStageOverlays.tsx",
      "apps/desktop/src/lib/browserEngineAdapter.ts",
      "apps/desktop/src/lib/useBrowserParityController.ts",
    ];

    const missingFiles = requiredModules.filter((rel) => !existsSync(repoPath(rel)));
    assert.deepEqual(
      missingFiles,
      [],
      `Missing required shared browser parity modules: ${missingFiles.join(", ")}`,
    );

    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");
    assert.match(
      wbSrc,
      /BrowserParityToolbar/,
      "WorkbenchView.tsx must wire shared <BrowserParityToolbar /> into WebPane",
    );
    assert.match(
      wbSrc,
      /BrowserParityStageOverlays/,
      "WorkbenchView.tsx must wire shared <BrowserParityStageOverlays /> into WebPane",
    );
    assert.match(
      wbSrc,
      /useBrowserParityController/,
      "WorkbenchView.tsx must use shared useBrowserParityController in WebPane",
    );
  });
});

// ===========================================================================
// BUG-NAT-002: Real React SSR Mount of <BrowserParityToolbar /> & Overlays
// ===========================================================================

describe("BUG-NAT-002: Real React SSR mount of <BrowserParityToolbar /> and shared browser overlays", () => {
  test("BUG-NAT-002a: <BrowserParityToolbar /> mounts via SSR showing zoom 125%, viewport 375x667, annotation badge 3, and clean Pocket UI", async () => {
    const toolbarRel = "apps/desktop/src/components/BrowserParityToolbar.tsx";
    assert.ok(
      existsSync(repoPath(toolbarRel)),
      `${toolbarRel} must exist and export BrowserParityToolbar`,
    );

    const mod = await import("../../apps/desktop/src/components/BrowserParityToolbar.tsx");
    const BrowserParityToolbar = mod.BrowserParityToolbar as React.ComponentType<Record<string, unknown>>;
    assert.equal(
      typeof BrowserParityToolbar,
      "function",
      `${toolbarRel} must export BrowserParityToolbar component`,
    );

    const restore = installDesktopDomShims({ tauri: true });
    try {
      const html = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(BrowserParityToolbar, {
            address: "https://example.com",
            zoom: 1.25,
            viewportPreset: { id: "mobile-m", width: 375, height: 667, mobile: true },
            annotationCount: 3,
            engineLabel: "原生 60fps",
            grabActive: false,
            annotateActive: false,
            markupActive: false,
            historyOpen: false,
            moreOpen: false,
            canGoBack: true,
            canGoForward: false,
            loading: false,
            currentHost: "example.com",
            onAddressChange: () => {},
            onSubmitAddress: () => {},
            onBack: () => {},
            onForward: () => {},
            onReload: () => {},
            onOpenHub: () => {},
            onToggleGrab: () => {},
            onToggleAnnotate: () => {},
            onToggleMarkup: () => {},
            onToggleHistory: () => {},
            onToggleFind: () => {},
            onOpenDevTools: () => {},
            onResetZoom: () => {},
            onResetViewport: () => {},
            onSplitBeside: () => {},
            onToggleMore: () => {},
          }),
        ),
      );

      assert.match(html, /125%/, "BrowserParityToolbar must display active zoom badge 125%");
      assert.match(
        html,
        /375\s*[×x]\s*667/,
        "BrowserParityToolbar must display active viewport badge 375 × 667",
      );
      assert.match(
        html,
        /添加设计批注[\s\S]{0,400}>3</,
        "BrowserParityToolbar must render visible numeric annotation count badge (3) on Annotate control",
      );
      assert.match(html, /抓取页面元素上下文/, "BrowserParityToolbar must expose Element Grab button");
      assert.match(html, /截图涂鸦标注/, "BrowserParityToolbar must expose 7-tool Markup button");
      assert.match(html, /浏览历史/, "BrowserParityToolbar must expose History button");
      assert.match(html, /开发者工具/, "BrowserParityToolbar must expose DevTools button");
      assert.match(html, /页面内查找/, "BrowserParityToolbar must expose Find button");
      assertPocketUiHtmlClean(html, "<BrowserParityToolbar /> SSR output");
    } finally {
      restore();
    }
  });

  test("BUG-NAT-002b: real SSR mount of <BrowserMarkupOverlay />, <BrowserFindBar />, <BrowserAnnotationOverlay />, and <BrowserParityStageOverlays />", async () => {
    const restore = installDesktopDomShims({ tauri: true });
    try {
      // 1. Real SSR mount of <BrowserMarkupOverlay />
      const { BrowserMarkupOverlay } = await import(
        "../../apps/desktop/src/components/BrowserMarkupOverlay.tsx"
      );
      const markupHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(BrowserMarkupOverlay, {
            imageSrc: "data:image/png;base64,iVBORw0KGgo=",
            onConfirm: () => {},
            onClose: () => {},
          }),
        ),
      );

      for (const toolLabel of ["画笔", "荧光笔", "箭头", "矩形", "椭圆", "文字", "橡皮擦"]) {
        assert.ok(
          markupHtml.includes(toolLabel),
          `<BrowserMarkupOverlay /> must render tool "${toolLabel}"`,
        );
      }
      for (const actionLabel of ["撤销", "重做", "清空全部标注", "完成标注"]) {
        assert.ok(
          markupHtml.includes(actionLabel),
          `<BrowserMarkupOverlay /> must render action "${actionLabel}"`,
        );
      }
      assertPocketUiHtmlClean(markupHtml, "<BrowserMarkupOverlay /> SSR output");

      // 2. Real SSR mount of <BrowserFindBar /> ("2 of 5" and "No matches" states)
      const { BrowserFindBar } = await import("../../apps/desktop/src/components/BrowserFindBar.tsx");
      const findMatchHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(BrowserFindBar, {
            state: {
              open: true,
              query: "button",
              debouncedQuery: "button",
              pendingRequestId: 1,
              activeMatch: 2,
              totalMatches: 5,
              hasResult: true,
              guestGeneration: 1,
            },
            onQueryChange: () => {},
            onCommitQuery: () => {},
            onFindNext: () => {},
            onFindPrev: () => {},
            onClose: () => {},
          }),
        ),
      );
      assert.ok(findMatchHtml.includes("2 of 5"), '<BrowserFindBar /> must render "2 of 5" match counter');

      const findEmptyHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(BrowserFindBar, {
            state: {
              open: true,
              query: "nonexistent",
              debouncedQuery: "nonexistent",
              pendingRequestId: 2,
              activeMatch: 0,
              totalMatches: 0,
              hasResult: true,
              guestGeneration: 1,
            },
            onQueryChange: () => {},
            onCommitQuery: () => {},
            onFindNext: () => {},
            onFindPrev: () => {},
            onClose: () => {},
          }),
        ),
      );
      assert.ok(findEmptyHtml.includes("No matches"), '<BrowserFindBar /> must render "No matches" state');
      assertPocketUiHtmlClean(findMatchHtml + findEmptyHtml, "<BrowserFindBar /> SSR output");

      // 3. Real SSR mount of <BrowserAnnotationOverlay /> (armed pick shield, pins 1..3, comment card, tray with PocketSwitch)
      const { BrowserAnnotationOverlay } = await import(
        "../../apps/desktop/src/components/BrowserAnnotationOverlay.tsx"
      );
      const basePayload = makeSampleGrabPayload();
      const annotations = [1, 2, 3].map((idx) => ({
        id: `ann-${idx}`,
        browserPageId: "w1",
        comment: `Review note #${idx}`,
        intent: idx % 2 === 0 ? ("question" as const) : ("change" as const),
        createdAt: "2026-12-02T10:00:00.000Z",
        payload: makeSampleGrabPayload({ selector: `button.cta-${idx}` }),
        imagePaths: [],
      }));

      const annotationHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(
            BrowserAnnotationOverlay as React.ComponentType<Record<string, unknown>>,
            {
              browserPageId: "w1",
              currentUrl: "https://example.com/dashboard",
              stageRect: { x: 0, y: 0, width: 1280, height: 800 },
              viewport: { scrollX: 0, scrollY: 0, viewportWidth: 1280, version: 1 },
              grabState: {
                status: "armed",
                intent: "annotate",
                selectedPayload: null,
                contextMenuOpen: false,
                pendingAnnotation: basePayload,
              },
              annotations,
              limitReached: false,
              defaultTrayOpen: true,
              onPickAtPoint: () => {},
              onAddAnnotation: () => ({ ok: true }),
              onUpdateAnnotation: () => {},
              onDeleteAnnotation: () => {},
              onClearAnnotations: () => {},
              onCancelPending: () => {},
              onCopyGrabContext: () => {},
              onSendToAgent: () => true,
              onDisarm: () => {},
            },
          ),
        ),
      );

      assert.ok(
        annotationHtml.includes('data-testid="browser-annotation-pick-shield"'),
        "<BrowserAnnotationOverlay /> must render armed pick shield",
      );
      for (const pinNum of [1, 2, 3]) {
        assert.ok(
          annotationHtml.includes(`data-testid="annotation-pin-${pinNum}"`),
          `<BrowserAnnotationOverlay /> must render numbered pin #${pinNum}`,
        );
      }
      assert.ok(
        annotationHtml.includes('data-testid="browser-annotation-popover"'),
        "<BrowserAnnotationOverlay /> must render anchored comment card",
      );
      assert.ok(
        annotationHtml.includes('data-testid="browser-annotations-tray"'),
        "<BrowserAnnotationOverlay /> must render annotations summary tray",
      );
      assert.ok(
        annotationHtml.includes('role="switch"'),
        "<BrowserAnnotationOverlay /> expanded tray (via defaultTrayOpen) must render PocketSwitch (role=\"switch\")",
      );
      assertPocketUiHtmlClean(annotationHtml, "<BrowserAnnotationOverlay /> SSR output");

      // 4. Shared <BrowserParityStageOverlays /> component must exist and export BrowserParityStageOverlays
      const stageOverlaysRel = "apps/desktop/src/components/BrowserParityStageOverlays.tsx";
      assert.ok(
        existsSync(repoPath(stageOverlaysRel)),
        `${stageOverlaysRel} must exist and export BrowserParityStageOverlays`,
      );
      const stageMod = await import("../../apps/desktop/src/components/BrowserParityStageOverlays.tsx");
      assert.equal(
        typeof stageMod.BrowserParityStageOverlays,
        "function",
        `${stageOverlaysRel} must export BrowserParityStageOverlays`,
      );
    } finally {
      restore();
    }
  });
});

// ===========================================================================
// BUG-NAT-003: WKWebView Z-Order Visibility & Frozen Backdrop Contract
// ===========================================================================

describe("BUG-NAT-003: WKWebView z-order occlusion fix & frozen backdrop preview contract", () => {
  test("BUG-NAT-003a: WebPane hides native WKWebView whenever More menu, History, Omnibox suggestions, Markup, Annotation card/Grab sheet, LoadFailure, or modal overlays open", () => {
    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");
    const ctrlSrc = readOptionalRepoText("apps/desktop/src/lib/useBrowserParityController.ts");
    const combined = `${wbSrc}\n${ctrlSrc}`;

    assert.match(
      combined,
      /browserSetVisible/,
      "WebPane must control native WKWebView visibility via browserSetVisible",
    );

    // Inspect the actual visibility predicate block(s) (shouldShow / overlayBlocksNativeSurface / browserSetVisible effect)
    // so unrelated `if (!morePos) return;` handlers elsewhere in WorkbenchView.tsx cannot falsely pass.
    const visBlockMatches = [
      ...combined.matchAll(
        /(?:const\s+(?:shouldShow|overlayBlocksNativeSurface|nativeOverlayBlocked|blocksNativeSurface)\s*=\s*[\s\S]{0,900}?;)/g,
      ),
    ].map((m) => m[0]);
    const visibilityScope = visBlockMatches.join("\n");
    assert.ok(
      visibilityScope.length > 0,
      "WorkbenchView.tsx or useBrowserParityController.ts must compute shouldShow / overlayBlocksNativeSurface",
    );

    // Every overlay surface that paints over hostRef must participate in hiding the native WKWebView.
    const requiredVisibilityGates: Array<[string, RegExp]> = [
      ["global overlays > 0", /overlays\s*===\s*0|overlays\s*>\s*0/],
      ["More menu popover (morePos / moreOpen)", /morePos|moreOpen/],
      ["History popover (historyPos / historyOpen)", /historyPos|historyOpen/],
      ["Omnibox suggestions dropdown (urlSuggestionsOpen)", /urlSuggestionsOpen/],
      ["Screenshot Markup overlay (markupOpen / markupActive)", /markupOpen|markupActive/],
      [
        "Annotation comment card or grab confirmation sheet",
        /pendingAnnotation|editingAnnotation|grabSheet|contextMenuOpen|annotationPopoverOpen|commentCardOpen|annotationCardOpen/,
      ],
      ["Load failure retry banner (loadFailure)", /loadFailure/],
    ];

    const missing = requiredVisibilityGates
      .filter(([, re]) => !re.test(visibilityScope))
      .map(([name]) => name);

    assert.deepEqual(
      missing,
      [],
      `Native WKWebView visibility gate is missing overlay blockers (causes WKWebView to paint over menus/popovers): ${missing.join(", ")}`,
    );

    // Explicitly catch the known fe63b16 bug where shouldShow ignored morePos completely.
    assert.equal(
      /const\s+shouldShow\s*=\s*active\s*&&\s*!hidden\s*&&\s*overlays\s*===\s*0\s*&&\s*!localPath\s*&&\s*!isBlankStart\s*;/.test(
        wbSrc,
      ),
      false,
      "WorkbenchView.tsx still has the legacy shouldShow formula that omits morePos/history/suggestions/markup/annotations/loadFailure",
    );
  });

  test("BUG-NAT-003b: WebPane renders frozen backdrop preview <img> when hidden behind overlays and docks Find bar / Annotation tray outside hostRef", () => {
    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");
    const overlaysSrc = readOptionalRepoText("apps/desktop/src/components/BrowserParityStageOverlays.tsx");
    const combined = `${wbSrc}\n${overlaysSrc}`;

    // Frozen backdrop preview image inside the web stage while native WKWebView is hidden
    assert.match(
      combined,
      /<img\b[\s\S]{0,400}(?:backdrop|previewDataUrl|frozenPreview|frozenBackdrop|capturedBackdrop)/i,
      "WebPane / BrowserParityStageOverlays must render a frozen backdrop preview <img> when native WKWebView hides behind overlays",
    );

    // Find bar and docked annotation tray must live outside hostRef so ResizeObserver cleanly shrinks WKWebView bounds.
    const hostIdx = wbSrc.indexOf("ref={hostRef}");
    assert.ok(hostIdx > 0, "WorkbenchView.tsx must keep hostRef container for ResizeObserver bounds");
    const beforeHost = wbSrc.slice(Math.max(0, hostIdx - 3000), hostIdx);
    const afterHost = wbSrc.slice(hostIdx, Math.min(wbSrc.length, hostIdx + 6000));
    const hasDockedFindOrOverlays =
      /BrowserFindBar|BrowserParityStageOverlays/.test(beforeHost) ||
      /BrowserParityStageOverlays/.test(afterHost);
    assert.ok(
      hasDockedFindOrOverlays,
      "WebPane must mount docked Find bar / BrowserParityStageOverlays coordinated with hostRef ResizeObserver",
    );
    assert.match(
      combined,
      /BrowserFindBar/,
      "Native WebPane stack must mount BrowserFindBar",
    );
    assert.match(
      combined,
      /BrowserAnnotationOverlay/,
      "Native WebPane stack must mount BrowserAnnotationOverlay",
    );
  });
});

// ===========================================================================
// BUG-NAT-004: Native Rust browser.rs + lib.rs + Cargo.toml + bridge.ts + native.ts
// ===========================================================================

describe("BUG-NAT-004: Native WKWebView Rust commands, Cargo features, and JS bridge surface", () => {
  const REQUIRED_COMMANDS = [
    "browser_capture_screenshot",
    "browser_eval",
    "browser_grab_set_mode",
    "browser_pins_sync",
    "browser_set_zoom",
    "browser_find",
    "browser_set_color_scheme",
    "browser_open_devtools",
  ] as const;

  test("BUG-NAT-004a: all 8 native browser commands are implemented in browser.rs and registered in lib.rs", () => {
    const browserRs = readRepoText("apps/desktop/src-tauri/src/browser.rs");
    const libRs = readRepoText("apps/desktop/src-tauri/src/lib.rs");

    const missingImpl = REQUIRED_COMMANDS.filter(
      (cmd) => !new RegExp(`#\\[tauri::command\\][\\s\\S]{0,120}\\bfn\\s+${cmd}\\b`).test(browserRs),
    );
    assert.deepEqual(
      missingImpl,
      [],
      `apps/desktop/src-tauri/src/browser.rs is missing #[tauri::command] implementations: ${missingImpl.join(", ")}`,
    );

    const missingReg = REQUIRED_COMMANDS.filter(
      (cmd) => !new RegExp(`browser::${cmd}\\b`).test(libRs),
    );
    assert.deepEqual(
      missingReg,
      [],
      `apps/desktop/src-tauri/src/lib.rs invoke_handler is missing command registrations: ${missingReg.join(", ")}`,
    );
  });

  test("BUG-NAT-004b: bridge.ts and native.ts expose all 8 commands + onBrowserGuestEvent ('browser://guest-event') at runtime", async () => {
    const restore = installDesktopDomShims({ tauri: true });
    const invoked: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
    const listened: string[] = [];

    g.__hpParityTestInvoke = async (cmd, args) => {
      invoked.push({ cmd, args });
      if (cmd === "browser_capture_screenshot") return "data:image/png;base64,iVBORw0KGgo=";
      if (cmd === "browser_find") return { activeMatchOrdinal: 1, matches: 3 };
      if (cmd === "browser_eval") return { ok: true };
      return null;
    };
    g.__hpParityTestListen = async (event) => {
      listened.push(event);
      return () => {};
    };

    try {
      const bridgeMod = (await import("../../apps/desktop/src/lib/bridge.ts")) as Record<string, unknown>;
      const { native } = (await import("../../apps/desktop/src/lib/native.ts")) as {
        native: Record<string, unknown>;
      };

      const expectedExports = [
        "browserCaptureScreenshot",
        "browserEval",
        "browserGrabSetMode",
        "browserPinsSync",
        "browserSetZoom",
        "browserFind",
        "browserSetColorScheme",
        "browserOpenDevtools",
        "onBrowserGuestEvent",
      ] as const;

      const missingBridge = expectedExports.filter((name) => typeof bridgeMod[name] !== "function");
      assert.deepEqual(
        missingBridge,
        [],
        `apps/desktop/src/lib/bridge.ts is missing required exports: ${missingBridge.join(", ")}`,
      );

      const missingNative = expectedExports.filter((name) => typeof native[name] !== "function");
      assert.deepEqual(
        missingNative,
        [],
        `apps/desktop/src/lib/native.ts is missing required native wrappers: ${missingNative.join(", ")}`,
      );

      // Runtime invocation checks against mock Tauri invoke/listen
      await (native.browserCaptureScreenshot as (id: string) => Promise<unknown>)("w1");
      await (native.browserEval as (id: string, js: string) => Promise<unknown>)("w1", "return 1;");
      await (native.browserGrabSetMode as (id: string, mode: string) => Promise<unknown>)("w1", "grab");
      await (native.browserPinsSync as (id: string, pins: unknown[]) => Promise<unknown>)("w1", []);
      await (native.browserSetZoom as (id: string, factor: number) => Promise<unknown>)("w1", 1.25);
      await (native.browserFind as (id: string, q: string, opts?: Record<string, unknown>) => Promise<unknown>)(
        "w1",
        "hello",
        { forward: true },
      );
      await (native.browserSetColorScheme as (id: string, scheme: string) => Promise<unknown>)("w1", "dark");
      await (native.browserOpenDevtools as (id: string) => Promise<unknown>)("w1");
      const unsub = (native.onBrowserGuestEvent as (cb: (ev: unknown) => void) => () => void)(() => {});
      await new Promise((r) => setTimeout(r, 10));
      unsub();

      const calledCmds = new Set(invoked.map((x) => x.cmd));
      for (const cmd of REQUIRED_COMMANDS) {
        assert.ok(calledCmds.has(cmd), `Expected native bridge wrapper to invoke Tauri command "${cmd}"`);
      }
      assert.ok(
        listened.includes("browser://guest-event"),
        'onBrowserGuestEvent must subscribe to Tauri event "browser://guest-event"',
      );
    } finally {
      g.__hpParityTestInvoke = undefined;
      g.__hpParityTestListen = undefined;
      restore();
    }
  });

  test("BUG-NAT-004c: browser_capture_screenshot encodes full-res PNG (not 320pt JPEG) and DevTools is enabled in release builds", () => {
    const browserRs = readRepoText("apps/desktop/src-tauri/src/browser.rs");
    const cargoToml = readRepoText("apps/desktop/src-tauri/Cargo.toml");

    const shotFn = extractRustFnBlock(browserRs, "browser_capture_screenshot");
    assert.ok(shotFn, "browser.rs must implement browser_capture_screenshot");
    assert.match(
      shotFn,
      /NSBitmapImageFileType::PNG/,
      "browser_capture_screenshot must encode lossless PNG via NSBitmapImageFileType::PNG",
    );
    assert.match(
      shotFn,
      /data:image\/png;base64,/,
      "browser_capture_screenshot must return a data:image/png;base64, data URL",
    );
    assert.equal(
      /320\.0|NSBitmapImageFileType::JPEG|data:image\/jpeg;base64,/.test(shotFn),
      false,
      "browser_capture_screenshot must NOT downscale to 320pt or encode JPEG like browser_snapshot",
    );

    // Cargo.toml must enable the tauri "devtools" feature so Webview::open_devtools() works in release builds.
    const tauriDepLine = cargoToml.split("\n").find((line) => /^\s*tauri\s*=\s*\{/.test(line)) ?? "";
    assert.match(
      tauriDepLine,
      /"devtools"/,
      'apps/desktop/src-tauri/Cargo.toml must enable the "devtools" feature on tauri',
    );

    // Child browser panels must enable devtools unconditionally (not gated on cfg!(debug_assertions)).
    const builderFn = extractRustFnBlock(browserRs, "builder");
    assert.ok(builderFn, "browser.rs must contain builder()");
    assert.match(
      builderFn,
      /\.devtools\s*\(\s*true\s*\)/,
      "browser.rs builder() must set .devtools(true) on browser child webviews",
    );
    assert.equal(
      /\.devtools\s*\(\s*cfg!\s*\(\s*debug_assertions\s*\)\s*\)/.test(builderFn),
      false,
      "browser.rs builder() must NOT disable DevTools in release builds via .devtools(cfg!(debug_assertions))",
    );
  });

  test("BUG-NAT-004d: macOS guest IPC uses isolated WKContentWorld::defaultClientWorld + WKScriptMessageHandler with retain-cycle cleanup in browser_close", () => {
    const browserRs = readRepoText("apps/desktop/src-tauri/src/browser.rs");
    const cargoToml = readRepoText("apps/desktop/src-tauri/Cargo.toml");

    assert.match(
      browserRs,
      /browser:\/\/guest-event/,
      'browser.rs must define/emit the "browser://guest-event" event channel',
    );
    assert.match(
      browserRs,
      /WKContentWorld::defaultClientWorld/,
      "browser.rs must isolate guest grab/pin scripts in WKContentWorld::defaultClientWorld on macOS",
    );
    assert.match(
      browserRs,
      /WKScriptMessageHandler/,
      "browser.rs must implement WKScriptMessageHandler for zero-flicker macOS guest -> host push events",
    );
    assert.match(
      browserRs,
      /removeScriptMessageHandlerForName_contentWorld/,
      "browser.rs must call removeScriptMessageHandlerForName_contentWorld on panel close to prevent WKWebView retain cycles",
    );

    const closeFn = extractRustFnBlock(browserRs, "browser_close");
    assert.ok(closeFn, "browser.rs must contain browser_close");
    assert.match(
      closeFn,
      /removeScriptMessageHandlerForName_contentWorld|cleanup_guest_handler|detach_guest_handler|remove_guest_handler/,
      "browser_close must invoke macOS script-message-handler cleanup before/when closing a panel",
    );

    // Non-macOS fallback via on_document_title_changed must also be present.
    assert.match(
      browserRs,
      /on_document_title_changed[\s\S]{0,600}(?:__HP_GUEST__|on_guest_title|guest_event|handle_guest_title)/,
      "browser.rs must keep an on_document_title_changed guest-event fallback for non-macOS platforms",
    );

    // Cargo.toml objc2-web-kit & objc2-app-kit features required by isolated guest IPC & native appearance.
    for (const feat of [
      "WKContentWorld",
      "WKScriptMessage",
      "WKScriptMessageHandler",
      "WKUserContentController",
      "NSAppearance",
    ]) {
      assert.match(
        cargoToml,
        new RegExp(`"${feat}"`),
        `apps/desktop/src-tauri/Cargo.toml must enable "${feat}" feature for native macOS browser parity`,
      );
    }
  });
});

// ===========================================================================
// BUG-NAT-005: Bilibili & Legacy-UA Downgrade URL Anti-Poisoning & Recovery
// ===========================================================================

describe("BUG-NAT-005: Legacy-UA downgrade URL detection, anti-poisoning, and auto-recovery", () => {
  const BILIBILI_DOWNGRADE_URL =
    "https://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html";

  test("BUG-NAT-005a: browserUx.ts detects & recovers Bilibili/legacy-UA downgrade URLs without false positives on normal URLs", async () => {
    const uxMod = (await import("../../apps/desktop/src/lib/browserUx.ts")) as Record<string, unknown>;

    assert.equal(
      typeof uxMod.isLegacyUaDowngradeUrl,
      "function",
      "apps/desktop/src/lib/browserUx.ts must export isLegacyUaDowngradeUrl(rawUrl)",
    );
    assert.equal(
      typeof uxMod.recoverLegacyUaDowngradeUrl,
      "function",
      "apps/desktop/src/lib/browserUx.ts must export recoverLegacyUaDowngradeUrl(rawUrl)",
    );

    const isDowngrade = uxMod.isLegacyUaDowngradeUrl as (rawUrl: string) => boolean;
    const recover = uxMod.recoverLegacyUaDowngradeUrl as (rawUrl: string) => string | null;

    // Known Bilibili downgrade URL and variants must be detected and recovered to Bilibili homepage.
    const positiveCases = [
      BILIBILI_DOWNGRADE_URL,
      "https://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html?spm_id_from=333.1007#top",
      "http://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html",
      "https://bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html",
      "HTTPS://WWW.BILIBILI.COM/blackboard/fe/activity-CjJbuaD7Xw.html",
    ];
    for (const url of positiveCases) {
      assert.equal(isDowngrade(url), true, `Expected isLegacyUaDowngradeUrl("${url}") === true`);
      assert.equal(
        recover(url),
        "https://www.bilibili.com/",
        `Expected recoverLegacyUaDowngradeUrl("${url}") === "https://www.bilibili.com/"`,
      );
    }

    // Normal Bilibili pages and unrelated URLs must NEVER false-positive.
    const negativeCases = [
      "https://www.bilibili.com/",
      "https://www.bilibili.com/video/BV1xx411c7mD",
      "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
      "https://www.bilibili.com/blackboard/activity-normal-event.html",
      "https://www.bilibili.com/opus/12345",
      "https://space.bilibili.com/12345",
      "https://example.com/",
      "about:blank",
      "",
      "not a valid url",
    ];
    for (const url of negativeCases) {
      assert.equal(
        isDowngrade(url),
        false,
        `Normal URL must NOT false-positive as downgrade URL: "${url}"`,
      );
      assert.equal(
        recover(url),
        null,
        `recoverLegacyUaDowngradeUrl must return null for non-downgrade URL: "${url}"`,
      );
    }
  });

  test("BUG-NAT-005b: resolveDowngradeRecoveryAction recovers once with HTTP cache clear and caps retries at maxAttempts", async () => {
    const uxMod = (await import("../../apps/desktop/src/lib/browserUx.ts")) as Record<string, unknown>;

    assert.equal(
      typeof uxMod.resolveDowngradeRecoveryAction,
      "function",
      "apps/desktop/src/lib/browserUx.ts must export resolveDowngradeRecoveryAction(input)",
    );

    const resolveAction = uxMod.resolveDowngradeRecoveryAction as (input: {
      currentUrl: string;
      previousUrl?: string | null;
      attemptCount: number;
      maxAttempts?: number;
    }) => {
      action: "recover" | "none";
      targetUrl?: string;
      clearHttpCache: boolean;
      nextAttemptCount: number;
    };

    // First downgrade bounce with an original target URL -> recover to original target, clear HTTP cache.
    const firstWithPrev = resolveAction({
      currentUrl: BILIBILI_DOWNGRADE_URL,
      previousUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      attemptCount: 0,
      maxAttempts: 1,
    });
    assert.equal(firstWithPrev.action, "recover");
    assert.equal(firstWithPrev.clearHttpCache, true);
    assert.equal(firstWithPrev.nextAttemptCount, 1);
    assert.equal(firstWithPrev.targetUrl, "https://www.bilibili.com/video/BV1xx411c7mD");

    // First downgrade bounce without previousUrl -> recover to canonical origin homepage.
    const firstNoPrev = resolveAction({
      currentUrl: BILIBILI_DOWNGRADE_URL,
      previousUrl: null,
      attemptCount: 0,
    });
    assert.equal(firstNoPrev.action, "recover");
    assert.equal(firstNoPrev.clearHttpCache, true);
    assert.equal(firstNoPrev.nextAttemptCount, 1);
    assert.equal(firstNoPrev.targetUrl, "https://www.bilibili.com/");

    // Second bounce (attemptCount >= maxAttempts) -> MUST stop to prevent infinite reload loops!
    const capped = resolveAction({
      currentUrl: BILIBILI_DOWNGRADE_URL,
      previousUrl: "https://www.bilibili.com/",
      attemptCount: 1,
      maxAttempts: 1,
    });
    assert.equal(capped.action, "none", "Retry loop guard must halt recovery once attemptCount reaches maxAttempts");
    assert.equal(capped.clearHttpCache, false);

    // Normal URL -> no-op.
    const normal = resolveAction({
      currentUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
      previousUrl: "https://www.bilibili.com/",
      attemptCount: 0,
    });
    assert.equal(normal.action, "none");
    assert.equal(normal.clearHttpCache, false);
  });

  test("BUG-NAT-005c: browserSpaces.ts sanitizes poisoned localStorage on load, rejects downgrade bookmarks, and hydrates bookmark titles", async () => {
    const poisonedState = {
      spaces: [
        {
          id: "default",
          name: "默认浏览",
          kind: "user",
          ownership: "user",
          activeTabId: "panel-web",
          tabs: [
            {
              id: "panel-web",
              label: "p1",
              title: "您的浏览器版本过低哦",
              url: BILIBILI_DOWNGRADE_URL,
              openedBy: "user",
            },
          ],
        },
      ],
      activeSpaceId: "default",
      bookmarks: [
        {
          url: BILIBILI_DOWNGRADE_URL,
          title: "https://www.bilibili.com/blackboard/fe/activity-",
        },
        {
          url: "https://example.com/docs",
          title: "Example Docs",
        },
      ],
    };

    const restore = installDesktopDomShims({
      tauri: false,
      storageSeed: {
        "hp-browser-spaces-v1": JSON.stringify(poisonedState),
      },
    });

    try {
      // Cache-busted import forces loadInitial() to execute against seeded poisoned localStorage.
      const freshSpacesMod = await import(
        "../../apps/desktop/src/lib/browserSpaces.ts?tdd-poison-hydrate=1"
      );

      const hydrated = freshSpacesMod.browserSpacesStore.get();
      const firstTab = hydrated.spaces[0]?.tabs[0];
      assert.ok(firstTab, "Hydrated state should retain the user space tab");
      assert.equal(
        firstTab.url,
        "https://www.bilibili.com/",
        "loadInitial() must recover poisoned legacy-UA downgrade tab URLs to https://www.bilibili.com/",
      );
      assert.equal(
        hydrated.bookmarks.some((b: { url: string }) => b.url.includes("activity-CjJbuaD7Xw")),
        false,
        "loadInitial() must sanitize/remove poisoned legacy-UA downgrade URLs from persisted bookmarks",
      );

      // updateBrowserTab must NEVER insert a legacy-UA downgrade URL into bookmarks.
      freshSpacesMod.updateBrowserTab("panel-web", { url: BILIBILI_DOWNGRADE_URL });
      const afterDowngradeUpdate = freshSpacesMod.browserSpacesStore.get();
      assert.equal(
        afterDowngradeUpdate.bookmarks.some((b: { url: string }) => b.url.includes("activity-CjJbuaD7Xw")),
        false,
        "updateBrowserTab() must refuse to insert legacy-UA downgrade URLs into bookmarks",
      );

      // When kind="url" arrives before kind="title", the follow-up title update must replace the truncated raw-URL bookmark label.
      const longVideoUrl =
        "https://www.bilibili.com/video/BV1xx411c7mD/very/long/segment/exceeding/forty-eight/characters";
      freshSpacesMod.updateBrowserTab("panel-web", { url: longVideoUrl });
      freshSpacesMod.updateBrowserTab("panel-web", { title: "哔哩哔哩高清演示视频" });

      const afterTitleUpdate = freshSpacesMod.browserSpacesStore.get();
      const videoBookmark = afterTitleUpdate.bookmarks.find(
        (b: { url: string; title: string }) => b.url === longVideoUrl,
      );
      assert.ok(videoBookmark, "Normal https navigation should record a bookmark entry");
      assert.equal(
        videoBookmark.title,
        "哔哩哔哩高清演示视频",
        "Follow-up title update must replace the truncated 48-char raw-URL label on the matching bookmark",
      );
    } finally {
      restore();
    }
  });

  test("BUG-NAT-005d: browser.rs implements recover_legacy_ua_url, clears WKWebsiteDataTypeFetchCache + re-asserts customUserAgent, and async-chains clear_first", () => {
    const browserRs = readRepoText("apps/desktop/src-tauri/src/browser.rs");

    // 1. Pure downgrade recovery helper in Rust used in open/parse_target and on_page_load.
    assert.match(
      browserRs,
      /\bfn\s+recover_legacy_ua_url\b/,
      "browser.rs must define recover_legacy_ua_url(&Url) -> Option<Url>",
    );
    const parseOrOpen =
      (extractRustFnBlock(browserRs, "parse_target") ?? "") +
      "\n" +
      (extractRustFnBlock(browserRs, "open") ?? "");
    assert.match(
      parseOrOpen,
      /recover_legacy_ua_url/,
      "browser.rs must rewrite known legacy-UA downgrade URLs in open()/parse_target()",
    );
    const builderFn = extractRustFnBlock(browserRs, "builder") ?? "";
    assert.match(
      builderFn,
      /on_page_load[\s\S]{0,1800}recover_legacy_ua_url/,
      "browser.rs on_page_load must detect downgrade landing URLs and trigger guarded 1-shot cache-clear + reload",
    );

    // 2. reset_http_cache_then_load must also clear WKWebsiteDataTypeFetchCache and re-assert customUserAgent.
    const resetFn = extractRustFnBlock(browserRs, "reset_http_cache_then_load");
    assert.ok(resetFn, "browser.rs must contain reset_http_cache_then_load");
    assert.match(
      resetFn,
      /WKWebsiteDataTypeFetchCache/,
      "reset_http_cache_then_load must clear WKWebsiteDataTypeFetchCache in addition to DiskCache & MemoryCache",
    );
    assert.match(
      resetFn,
      /setCustomUserAgent/,
      "reset_http_cache_then_load must re-assert customUserAgent before navigating to target",
    );

    // 3. clear_first in open() must not fire-and-forget w.clear_all_browsing_data() immediately followed by w.navigate(target).
    const openFn = extractRustFnBlock(browserRs, "open") ?? "";
    const clearFirstFireAndForget =
      /if\s+clear_first\s*\{[\s\S]{0,400}clear_all_browsing_data\(\)[\s\S]{0,400}w\.navigate\s*\(\s*target/.test(
        openFn,
      );
    assert.equal(
      clearFirstFireAndForget,
      false,
      "open() clear_first branch must chain target navigation inside the async cache-removal completion handler instead of fire-and-forget clear_all_browsing_data() + immediate w.navigate()",
    );
  });
});

// ===========================================================================
// BUG-NAT-006: WebPane History, Omnibox Suggestions, Shortcuts & Error Recovery
// ===========================================================================

describe("BUG-NAT-006: WebPane integrates shared history, omnibox suggestions, shortcuts, and load-error recovery", () => {
  test("BUG-NAT-006a: WebPane records visits via recordSharedBrowserHistory and uses normalizeBrowserAddress, rankOmniboxSuggestions, and matchBrowserShortcut", () => {
    const combined =
      readRepoText("apps/desktop/src/views/WorkbenchView.tsx") +
      "\n" +
      readOptionalRepoText("apps/desktop/src/lib/useBrowserParityController.ts") +
      "\n" +
      readOptionalRepoText("apps/desktop/src/components/BrowserParityToolbar.tsx");

    const requiredIntegrations: Array<[string, RegExp]> = [
      ["recordSharedBrowserHistory", /\brecordSharedBrowserHistory\b/],
      ["normalizeBrowserAddress", /\bnormalizeBrowserAddress\b/],
      ["rankOmniboxSuggestions", /\brankOmniboxSuggestions\b/],
      ["matchBrowserShortcut", /\bmatchBrowserShortcut\b/],
    ];

    const missing = requiredIntegrations
      .filter(([, re]) => !re.test(combined))
      .map(([name]) => name);

    assert.deepEqual(
      missing,
      [],
      `Native WebPane parity stack is missing required UX integrations: ${missing.join(", ")}`,
    );
  });

  test("BUG-NAT-006b: WebPane classifies browser://event kind === 'error' via classifyBrowserLoadFailure and renders retry recovery banner", () => {
    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");
    const ctrlSrc = readOptionalRepoText("apps/desktop/src/lib/useBrowserParityController.ts");
    const overlaysSrc = readOptionalRepoText("apps/desktop/src/components/BrowserParityStageOverlays.tsx");
    const combined = `${wbSrc}\n${ctrlSrc}\n${overlaysSrc}`;

    assert.match(
      combined,
      /\bclassifyBrowserLoadFailure\b/,
      "WebPane error path must classify e.kind === 'error' via classifyBrowserLoadFailure",
    );
    assert.match(
      combined,
      /\bnextLoadRetryDelayMs\b/,
      "WebPane load-error recovery must schedule exponential retry backoff via nextLoadRetryDelayMs",
    );
    assert.match(
      wbSrc,
      /e\.kind\s*===\s*["']error["']/,
      "WorkbenchView.tsx onBrowserEvent must handle e.kind === 'error' explicitly",
    );
    // Ensure WorkbenchView no longer lumps loaded & error together while dropping e.error.
    assert.equal(
      /if\s*\(\s*e\.kind\s*===\s*["']loaded["']\s*\|\|\s*e\.kind\s*===\s*["']error["']\s*\)\s*\{\s*setLoading\(false\);\s*if\s*\(\s*e\.kind\s*===\s*["']loaded["']/.test(
        wbSrc,
      ),
      false,
      "WorkbenchView.tsx must not silently discard e.kind === 'error' payloads with only setLoading(false)",
    );
  });
});

// ===========================================================================
// BUG-NAT-007: AiBrowserTabPane.tsx & ShellWork.tsx Parity Fixes
// ===========================================================================

describe("BUG-NAT-007: AiBrowserTabPane CEF parity fixes and ShellWork onSendToAgent wiring", () => {
  test("BUG-NAT-007a: AiBrowserTabPane does not blank CEF surface on grab/annotations and does not leave dead void annotationBridgePayload", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");

    // Extract cefSurfaceVisible expression block.
    const visMatch = /const\s+cefSurfaceVisible\s*=\s*Boolean\s*\(([\s\S]*?)\)\s*;/.exec(aibSrc);
    assert.ok(visMatch, "AiBrowserTabPane.tsx must define cefSurfaceVisible");
    const visExpr = visMatch[1]!;

    assert.equal(
      /grabState\.status\s*===\s*["']idle["']/.test(visExpr),
      false,
      'cefSurfaceVisible must NOT hide the live CEF surface just because grabState.status !== "idle"',
    );
    assert.equal(
      /pageAnnotations\.length\s*===\s*0/.test(visExpr),
      false,
      "cefSurfaceVisible must NOT blank the live CEF surface merely because pageAnnotations.length > 0",
    );

    assert.equal(
      /\bvoid\s+annotationBridgePayload\s*;/.test(aibSrc),
      false,
      "AiBrowserTabPane.tsx must NOT leave dead `void annotationBridgePayload;` — sync markers to the guest instead",
    );
  });

  test("BUG-NAT-007b: AiBrowserTabPane supports CEF Find, CEF color-scheme, CEF DOM grab probe, Annotate count badge, and DevTools button", () => {
    const aibSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    const sharedToolbarSrc = readOptionalRepoText("apps/desktop/src/components/BrowserParityToolbar.tsx");
    const aibUsesSharedToolbar = /BrowserParityToolbar/.test(aibSrc);
    const toolbarCombined = aibUsesSharedToolbar ? `${aibSrc}\n${sharedToolbarSrc}` : aibSrc;

    // 1. CEF Find-in-page must not unconditionally return 0/0 when cefTab is active.
    assert.equal(
      /const\s+runFindInPage[\s\S]{0,600}if\s*\(\s*!hasLiveSession\s*\|\|\s*cefTab\s*\)\s*\{[\s\S]{0,260}totalMatches:\s*0/.test(
        aibSrc,
      ),
      false,
      "AiBrowserTabPane runFindInPage must support CEF tabs instead of short-circuiting cefTab to 0/0",
    );

    // 2. CEF per-site color-scheme must not unconditionally no-op on cefTab.
    assert.equal(
      /if\s*\(\s*!currentOrigin\s*\|\|\s*!hasLiveSession\s*\|\|\s*cefTab\s*\)\s*return\s*;/.test(aibSrc),
      false,
      "AiBrowserTabPane per-site color-scheme effect must support CEF tabs instead of returning early on cefTab",
    );

    // 3. CEF DOM element grab probe must not skip probing when cefTab is active.
    assert.equal(
      /const\s+handlePickAtPoint[\s\S]{0,500}if\s*\(\s*hasLiveSession\s*&&\s*!cefTab\s*\)/.test(aibSrc),
      false,
      "AiBrowserTabPane handlePickAtPoint must probe live DOM on CEF tabs instead of falling back to point(x,y)",
    );

    // 4. Annotate toolbar button must render a visible numeric badge when pageAnnotations.length > 0.
    const hasAnnotateBadge =
      /aria-label=["']添加设计批注["'][\s\S]{0,500}(?:pageAnnotations\.length|annotationCount)/.test(
        toolbarCombined,
      );
    assert.ok(
      hasAnnotateBadge,
      "AiBrowserTabPane toolbar Annotate button must render a visible numeric count badge when annotations exist",
    );

    // 5. Toolbar must expose a DevTools button.
    assert.match(
      toolbarCombined,
      /aria-label=["']开发者工具["']/,
      'AiBrowserTabPane toolbar must expose a DevTools button (aria-label="开发者工具")',
    );
  });

  test("BUG-NAT-007c: ShellWork.tsx wires onSendToAgent into BOTH NativeWebSpaceTabHost (-> WebPane) and AiBrowserTabPane", () => {
    const shellSrc = readRepoText("apps/desktop/src/shell/ShellWork.tsx");
    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");

    // 1. <AiBrowserTabPane ... onSendToAgent={...} />
    const aibCallMatch = /<AiBrowserTabPane\b([\s\S]*?)\/>/.exec(shellSrc);
    assert.ok(aibCallMatch, "ShellWork.tsx must render <AiBrowserTabPane />");
    assert.match(
      aibCallMatch[1]!,
      /\bonSendToAgent\s*=/,
      "ShellWork.tsx must pass onSendToAgent into <AiBrowserTabPane />",
    );

    // 2. <NativeWebSpaceTabHost ... onSendToAgent={...} />
    const nativeHostCallMatch = /<NativeWebSpaceTabHost\b([\s\S]*?)\/>/.exec(shellSrc);
    assert.ok(nativeHostCallMatch, "ShellWork.tsx must render <NativeWebSpaceTabHost />");
    assert.match(
      nativeHostCallMatch[1]!,
      /\bonSendToAgent\s*=/,
      "ShellWork.tsx must pass onSendToAgent into <NativeWebSpaceTabHost />",
    );

    // 3. NativeWebSpaceTabHost forwards onSendToAgent to <WebPane />, and WebPane accepts it.
    const nativeHostFnIdx = shellSrc.indexOf("function NativeWebSpaceTabHost");
    assert.ok(nativeHostFnIdx >= 0, "ShellWork.tsx must define NativeWebSpaceTabHost");
    const nativeHostBody = shellSrc.slice(nativeHostFnIdx, nativeHostFnIdx + 4000);
    assert.match(
      nativeHostBody,
      /<WebPane\b[\s\S]*?\bonSendToAgent\s*=/,
      "NativeWebSpaceTabHost must forward onSendToAgent down to <WebPane />",
    );
    assert.match(
      wbSrc,
      /export\s+function\s+WebPane\s*\(\s*\{[\s\S]{0,600}\bonSendToAgent\b/,
      "WorkbenchView.tsx WebPane must accept onSendToAgent prop",
    );
  });
});
