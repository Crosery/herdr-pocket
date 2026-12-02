/**
 * Failing-First Regression, Runtime Contract, Real React SSR, and Rust/CEF Seam TDD Suite
 * for Default Automatic Full Chrome Cookie Sync.
 *
 * Every test asserts the EXPECTED TARGET CONTRACT across:
 *   - Protocol & Rust config defaults + master kill-switch enforcement across ALL 5 Rust commands
 *     (`packages/protocol/src/index.ts`, `apps/desktop/src-tauri/src/config.rs`,
 *      `apps/desktop/src-tauri/src/cookies/mod.rs`, `apps/desktop/src-tauri/src/cef_host.rs`)
 *   - Desktop Auto-Sync Controller runtime (`apps/desktop/src/lib/autoCookieSync.ts`):
 *     proactive startup + deferred first-panel recovery, 3-file WAL fingerprint skip,
 *     60s focus throttle, Keychain denial anti-spam latch + manual interactive recovery,
 *     Windows `source_locked` exponential backoff (`5m -> 15m -> 30m`), per-target single-flight
 *     deduplication, privacy toggle OFF / remote-host guard, and zero cookie-value leakage
 *   - Rust/Tauri/Bridge command & profile ranking seams (`cookies/mod.rs`, `lib.rs`,
 *     `bridge.ts`, `native.ts`, `App.tsx`, `WorkbenchView.tsx`)
 *   - CEF session-cookie persistence (`persist_session_cookies = 1`, BUG-H1) and ephemeral
 *     `RequestContext` `CookieManager` isolation (`spaceId` routing, BUG-H2)
 *   - Silent background auto-sync non-disruption (`reload_panels = false`, BUG-H3) and
 *     macOS `WKWebsiteDataStore` retention inside async completion blocks (BUG-H5)
 *   - Real React SSR mounts of `<CookieImportDialog />` and Settings `<BrowserPane />`
 *     verifying Pocket primitives only (`PocketSwitch`, `PocketSelect`, zero raw `<select>` /
 *     `<input type="checkbox">` / emojis) and non-blocking Keychain denial status bar
 *
 * Paired contract & bug ledger:
 *   `tests/bugs/browser-auto-cookie-sync-bugs.md`
 *
 * Run directly from repository root (zero external loader flags required):
 *   node --test tests/bugs/browser-auto-cookie-sync-bugs.test.ts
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
  __hpAutoCookieTestInvoke?: MockInvokeFn;
  __hpAutoCookieTestListen?: MockListenFn;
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
    if (specifier === "@radix-ui/react-portal") {
      return { url: "herdr-autocookie-stub:radix-portal", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-autocookie-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-autocookie-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-autocookie-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-autocookie-stub:asset", shortCircuit: true };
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

    // Bare specifiers imported by workspace code or virtual stubs resolve from apps/desktop/package.json.
    if (
      (parentIsRepo || context.parentURL?.startsWith("herdr-autocookie-stub:")) &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-autocookie-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // Fall through to default resolution.
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-autocookie-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-autocookie-stub:radix-portal") {
      // Inline Portal shim for Node SSR (`renderToStaticMarkup`) so Radix Dialog.Portal
      // renders real PocketModal children directly instead of returning null before hydration.
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import * as React from "react";
          const Portal = React.forwardRef(function InlineSsrPortal(props, ref) {
            const { container: _container, asChild: _asChild, children, ...rest } = props;
            return React.createElement("div", { ...rest, ref }, children);
          });
          export { Portal, Portal as Root };
        `,
      };
    }
    if (url === "herdr-autocookie-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke(cmd, args) {
            const fn = globalThis.__hpAutoCookieTestInvoke;
            if (typeof fn === "function") return fn(cmd, args);
            return null;
          }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-autocookie-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen(event, cb) {
            const fn = globalThis.__hpAutoCookieTestListen;
            if (typeof fn === "function") return fn(event, cb);
            return () => {};
          }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-autocookie-stub:tauri-noop") {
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
    invoke: g.__hpAutoCookieTestInvoke,
    listen: g.__hpAutoCookieTestListen,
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
    hasFocus: () => true,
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
    getComputedStyle: () => ({
      getPropertyValue: () => "",
      overflow: "visible",
      overflowX: "visible",
      overflowY: "visible",
    }),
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
    // Node's global navigator getter may not be writable on some runtimes.
  }

  return () => {
    g.window = prev.window;
    g.document = prev.document;
    g.matchMedia = prev.matchMedia;
    g.ResizeObserver = prev.ResizeObserver;
    g.requestAnimationFrame = prev.requestAnimationFrame;
    g.cancelAnimationFrame = prev.cancelAnimationFrame;
    g.__hpAutoCookieTestInvoke = prev.invoke;
    g.__hpAutoCookieTestListen = prev.listen;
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
// Pinned Contract Types for `apps/desktop/src/lib/autoCookieSync.ts`
// ---------------------------------------------------------------------------

type AutoCookieTarget = "native" | "cef" | "cdp";
type AutoCookieSyncStatus =
  | "synced"
  | "unchanged"
  | "disabled"
  | "remote_skipped"
  | "no_source"
  | "needs_panel"
  | "permission_denied"
  | "source_locked"
  | "throttled"
  | "error";

interface CookieSourceFingerprint {
  sourceId: string;
  browser: string;
  profile: string;
  label: string;
  fingerprint: string;
  latestMtimeMs: number;
}

interface AutoCookieBackendRunReq {
  target: AutoCookieTarget;
  spaceId?: string;
  preferredSource: string;
  lastFingerprint?: string | null;
  interactive: boolean;
  reloadPanels: boolean;
}

interface AutoCookieBackendRunRes {
  status: Exclude<AutoCookieSyncStatus, "disabled" | "remote_skipped" | "throttled">;
  sourceId?: string;
  sourceLabel?: string;
  fingerprint?: string;
  imported?: number;
  domains?: number;
  skipped?: number;
  reason?: string;
}

interface AutoCookieSyncOutcome {
  status: AutoCookieSyncStatus;
  target: AutoCookieTarget;
  targetKey: string;
  sourceId?: string;
  sourceLabel?: string;
  fingerprint?: string;
  imported?: number;
  domains?: number;
  skipped?: number;
  reason?: string;
  syncedAt?: number;
}

interface AutoCookieSyncRecord {
  sourceId: string;
  sourceLabel?: string;
  fingerprint: string;
  syncedAt: number;
  imported: number;
  domains: number;
}

interface AutoCookieSyncState {
  records: Record<string, AutoCookieSyncRecord>;
  permissionDenied: boolean;
  permissionDeniedSource?: string;
  permissionDeniedReason?: string;
  lastOutcome: unknown;
  inFlightTargets: string[];
}

interface AutoCookieSyncController {
  syncTarget(req: {
    target: AutoCookieTarget;
    spaceId?: string;
    isLocalHost?: boolean;
    trigger: "startup" | "first-panel" | "space-open" | "focus" | "manual";
    interactive?: boolean;
    reloadPanels?: boolean;
    force?: boolean;
  }): Promise<AutoCookieSyncOutcome>;
  getState(): AutoCookieSyncState;
  clearPermissionDenied(): void;
  subscribe(cb: () => void): () => void;
}

interface AutoCookieSyncModule {
  AUTO_COOKIE_SYNC_STORAGE_KEY: string;
  makeAutoCookieTargetKey: (target: AutoCookieTarget, spaceId?: string) => string;
  createAutoCookieSyncController: (opts: {
    backend: {
      getSourceFingerprint(preferredSource: string): Promise<CookieSourceFingerprint | null>;
      runAutoSync(req: AutoCookieBackendRunReq): Promise<AutoCookieBackendRunRes>;
    };
    getConfig: () => {
      cookieImport: "ask" | "off";
      autoImportCookies: boolean;
      autoImportSource: string;
    };
    storage?: {
      getItem(k: string): string | null;
      setItem(k: string, v: string): void;
      removeItem?(k: string): void;
    } | null;
    now?: () => number;
    throttleMs?: number;
    backoffScheduleMs?: readonly number[];
  }) => AutoCookieSyncController;
}

// ---------------------------------------------------------------------------
// Shared Helpers & Assertions
// ---------------------------------------------------------------------------

const AUTO_COOKIE_SYNC_REL = "apps/desktop/src/lib/autoCookieSync.ts";
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RAW_SELECT_RE = /<select\b/i;
// Radix Select (`PocketSelect`) emits an internal visually-hidden bubble `<select aria-hidden="true" tabindex="-1">`.
const RADIX_HIDDEN_BUBBLE_SELECT_RE =
  /<select\b[^>]*\baria-hidden=["']true["'][^>]*\btabindex=["']-1["'][^>]*>[\s\S]*?<\/select>/gi;
const RAW_CHECKBOX_RE = /<input\b[^>]*\btype\s*=\s*["']checkbox["']/i;

function repoPath(rel: string): string {
  return path.resolve(REPO_ROOT, rel);
}

function readRepoText(rel: string): string {
  return readFileSync(repoPath(rel), "utf8");
}

function assertPocketUiHtmlClean(html: string, label: string): void {
  const withoutRadixBubbleSelect = html.replace(RADIX_HIDDEN_BUBBLE_SELECT_RE, "");
  assert.equal(
    RAW_SELECT_RE.test(withoutRadixBubbleSelect),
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

/**
 * Extracts a Rust function declaration + body by name while skipping string literals,
 * raw string literals, char literals, and comments so brace depth stays exact.
 */
function extractRustFnBlock(source: string, fnName: string): string | null {
  const re = new RegExp(`(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+${fnName}\\b`);
  const match = re.exec(source);
  if (!match) return null;
  const start = match.index;
  const openBrace = source.indexOf("{", start);
  if (openBrace < 0) return null;

  let depth = 0;
  let i = openBrace;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      i = nl < 0 ? len : nl + 1;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    // Raw string r#"..."#
    if (ch === "r" && (next === "#" || next === '"')) {
      let hashes = 0;
      let j = i + 1;
      while (j < len && source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const closeToken = `"${"#".repeat(hashes)}`;
        const end = source.indexOf(closeToken, j + 1);
        i = end < 0 ? len : end + closeToken.length;
        continue;
      }
    }
    // Regular string literal
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    // Char literal (skip lifetime tokens like `'a`)
    if (ch === "'" && (source[i + 2] === "'" || (source[i + 1] === "\\" && source[i + 3] === "'"))) {
      i += source[i + 1] === "\\" ? 4 : 3;
      continue;
    }

    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
    i += 1;
  }
  return source.slice(start);
}

/** Extracts all `RcBlock::new(...)` call expressions inside a Rust function block. */
function extractRcBlockBodies(fnBlock: string): string[] {
  const bodies: string[] = [];
  const token = "RcBlock::new(";
  let pos = 0;
  while (pos < fnBlock.length) {
    const idx = fnBlock.indexOf(token, pos);
    if (idx < 0) break;
    let depth = 0;
    let i = idx + token.length - 1;
    while (i < fnBlock.length) {
      const ch = fnBlock[i]!;
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          bodies.push(fnBlock.slice(idx, i + 1));
          pos = i + 1;
          break;
        }
      }
      i += 1;
    }
    if (depth !== 0) break;
  }
  return bodies;
}

async function loadAutoCookieSyncModule(): Promise<AutoCookieSyncModule> {
  assert.ok(
    existsSync(repoPath(AUTO_COOKIE_SYNC_REL)),
    `Missing required auto-cookie sync module: ${AUTO_COOKIE_SYNC_REL}`,
  );
  const mod = (await import("../../apps/desktop/src/lib/autoCookieSync.ts")) as Partial<AutoCookieSyncModule>;
  assert.equal(
    mod.AUTO_COOKIE_SYNC_STORAGE_KEY,
    "hp-auto-cookie-sync-v1",
    `${AUTO_COOKIE_SYNC_REL} must export AUTO_COOKIE_SYNC_STORAGE_KEY = "hp-auto-cookie-sync-v1"`,
  );
  assert.equal(
    typeof mod.makeAutoCookieTargetKey,
    "function",
    `${AUTO_COOKIE_SYNC_REL} must export makeAutoCookieTargetKey(target, spaceId?)`,
  );
  assert.equal(
    typeof mod.createAutoCookieSyncController,
    "function",
    `${AUTO_COOKIE_SYNC_REL} must export createAutoCookieSyncController(opts)`,
  );
  return mod as AutoCookieSyncModule;
}

function makeSampleFingerprint(overrides?: Partial<CookieSourceFingerprint>): CookieSourceFingerprint {
  return {
    sourceId: "chrome:Default",
    browser: "chrome",
    profile: "Default",
    label: "Google Chrome",
    fingerprint: "4096:1700000000000|0:0|0:0",
    latestMtimeMs: 1_700_000_000_000,
    ...overrides,
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Checks whether a Rust function (or a helper it calls within the same or cookies module)
 * enforces the `browser.cookieImport == "off"` master privacy kill-switch.
 */
function hasCookieImportOffGuard(
  fnBlock: string,
  allSources: string,
): boolean {
  const bodyStart = fnBlock.indexOf("{");
  const fnBody = bodyStart >= 0 ? fnBlock.slice(bodyStart) : fnBlock;
  const directGuardRe = /browser_cookie_import(?:\.as_str\(\))?\s*==\s*"off"/;
  if (directGuardRe.test(fnBody)) return true;

  // Allow delegation to a dedicated helper (e.g. `ensure_cookie_import_enabled()`,
  // `cookie_import_disabled()`, or `import(...)`) whose body checks `browser_cookie_import == "off"`.
  const guardHelperRe =
    /(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-zA-Z0-9_]+)\s*\(/g;
  const guardHelperNames = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = guardHelperRe.exec(allSources)) !== null) {
    const helperName = m[1]!;
    const helperBlock = extractRustFnBlock(allSources, helperName);
    if (helperBlock && directGuardRe.test(helperBlock)) {
      guardHelperNames.add(helperName);
    }
  }
  for (const helperName of guardHelperNames) {
    const callRe = new RegExp(`(?<![A-Za-z0-9_])(?:[a-zA-Z0-9_:]+::)?${helperName}\\s*\\(`);
    if (callRe.test(fnBody)) return true;
  }
  return false;
}

// ===========================================================================
// BUG-AUTOCOOKIE-01: Config Defaults & Kill-Switch Enforcement Everywhere
// ===========================================================================

describe("BUG-AUTOCOOKIE-01: Config defaults & browser.cookieImport == \"off\" kill-switch everywhere", () => {
  test("BUG-AUTOCOOKIE-01a: protocol and Rust config.rs define browser.autoImportCookies (default true) & browser.autoImportSource (default \"auto\")", async () => {
    const protocol = (await import("@herdr-pocket/protocol")) as {
      CLIENT_CONFIG_KEYS: ReadonlyArray<{ key: string; type: string; default: unknown }>;
      configKeySpec: (key: string) => { key: string; type: string; default: unknown } | undefined;
      defaultClientConfig: () => { browser: Record<string, unknown> };
      parseClientConfig: (raw: Record<string, unknown>) => {
        config: { browser: Record<string, unknown> };
        problems: Array<{ key: string; level: string; message: string }>;
      };
    };

    const autoSpec = protocol.configKeySpec("browser.autoImportCookies");
    assert.ok(
      autoSpec,
      'packages/protocol/src/index.ts must register "browser.autoImportCookies" in CLIENT_CONFIG_KEYS',
    );
    assert.equal(autoSpec.type, "boolean", '"browser.autoImportCookies" must have type "boolean"');
    assert.equal(autoSpec.default, true, '"browser.autoImportCookies" must default to true');

    const sourceSpec = protocol.configKeySpec("browser.autoImportSource");
    assert.ok(
      sourceSpec,
      'packages/protocol/src/index.ts must register "browser.autoImportSource" in CLIENT_CONFIG_KEYS',
    );
    assert.equal(sourceSpec.type, "string", '"browser.autoImportSource" must have type "string"');
    assert.equal(sourceSpec.default, "auto", '"browser.autoImportSource" must default to "auto"');

    const defaults = protocol.defaultClientConfig();
    assert.equal(defaults.browser.cookieImport, "ask");
    assert.equal(defaults.browser.autoImportCookies, true);
    assert.equal(defaults.browser.autoImportSource, "auto");

    const parsed = protocol.parseClientConfig({
      browser: { autoImportCookies: false, autoImportSource: "chrome:Profile 1" },
    });
    assert.deepEqual(parsed.problems, [], "valid autoImportCookies/autoImportSource overrides must parse cleanly");
    assert.equal(parsed.config.browser.autoImportCookies, false);
    assert.equal(parsed.config.browser.autoImportSource, "chrome:Profile 1");

    const configRs = readRepoText("apps/desktop/src-tauri/src/config.rs");
    assert.match(
      configRs,
      /pub\s+browser_auto_import_cookies\s*:\s*bool/,
      "config.rs Native struct must expose pub browser_auto_import_cookies: bool",
    );
    assert.match(
      configRs,
      /browser_auto_import_cookies\s*:\s*true/,
      "config.rs Default for Native must default browser_auto_import_cookies to true",
    );
    assert.match(
      configRs,
      /"browser\.autoImportCookies"/,
      'config.rs Native::from_raw must read "browser.autoImportCookies"',
    );
    assert.match(
      configRs,
      /pub\s+browser_auto_import_source\s*:\s*String/,
      "config.rs Native struct must expose pub browser_auto_import_source: String",
    );
    assert.match(
      configRs,
      /browser_auto_import_source\s*:\s*"auto"\.into\(\)|browser_auto_import_source\s*:\s*String::from\("auto"\)/,
      'config.rs Default for Native must default browser_auto_import_source to "auto"',
    );
    assert.match(
      configRs,
      /"browser\.autoImportSource"/,
      'config.rs Native::from_raw must read "browser.autoImportSource"',
    );
  });

  test("BUG-AUTOCOOKIE-01b: browser.cookieImport == \"off\" kill-switch is enforced across ALL 5 Rust cookie commands (BUG-H4)", () => {
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const combined = `${cookiesRs}\n${cefHostRs}`;

    const checks: Array<{ name: string; src: string }> = [
      { name: "cookie_import", src: cookiesRs },
      { name: "cookie_import_file", src: cookiesRs },
      { name: "cookie_inject_cdp", src: cookiesRs },
      { name: "cef_cookies_import", src: cefHostRs },
      { name: "cookie_auto_sync", src: cookiesRs },
    ];

    const missing: string[] = [];
    const unguarded: string[] = [];

    for (const item of checks) {
      const fnBlock = extractRustFnBlock(item.src, item.name);
      if (!fnBlock) {
        missing.push(item.name);
        continue;
      }
      if (!hasCookieImportOffGuard(fnBlock, combined)) {
        unguarded.push(item.name);
      }
    }

    assert.deepEqual(
      unguarded,
      [],
      `BUG-H4: Rust cookie command(s) bypass browser.cookieImport == "off" kill-switch: ${unguarded.join(", ")}`,
    );
    assert.deepEqual(
      missing,
      [],
      `Missing required Rust cookie command(s): ${missing.join(", ")}`,
    );
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-02: Proactive Startup + Deferred First-Panel Full Import
// ===========================================================================

describe("BUG-AUTOCOOKIE-02: Proactive startup + deferred first-panel full import", () => {
  test("BUG-AUTOCOOKIE-02a: startup syncs native silently; needs_panel retries immediately on first-panel without 60s throttle", async () => {
    const mod = await loadAutoCookieSyncModule();
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    const runCalls: AutoCookieBackendRunReq[] = [];
    let attempt = 0;

    const controller = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          return makeSampleFingerprint({ fingerprint: "fp-startup-v1" });
        },
        async runAutoSync(req) {
          runCalls.push(req);
          attempt += 1;
          if (attempt === 1) {
            return { status: "needs_panel", reason: "请先打开内置浏览器" };
          }
          return {
            status: "synced",
            sourceId: "chrome:Default",
            sourceLabel: "Google Chrome",
            fingerprint: "fp-startup-v1",
            imported: 142,
            domains: 23,
            skipped: 3,
          };
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage,
      now: () => nowMs,
      throttleMs: 60_000,
    });

    // Step 1: Proactive startup on Win/Linux/macOS <14 returns needs_panel
    const startupRes = await controller.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(startupRes.status, "needs_panel");
    assert.equal(startupRes.target, "native");
    assert.equal(startupRes.targetKey, "native");
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0]!.interactive, false, "startup auto-sync must be non-interactive");
    assert.equal(runCalls[0]!.reloadPanels, false, "startup auto-sync must not reload open panels");
    assert.equal(
      controller.getState().records["native"],
      undefined,
      "needs_panel must NOT record a synced fingerprint",
    );

    // Step 2: Only 2 seconds later (inside 60s throttle), first WebPane opens -> must retry immediately!
    nowMs += 2_000;
    const firstPanelRes = await controller.syncTarget({ target: "native", trigger: "first-panel" });
    assert.equal(firstPanelRes.status, "synced", "first-panel after needs_panel must bypass 60s throttle");
    assert.equal(firstPanelRes.imported, 142);
    assert.equal(firstPanelRes.domains, 23);
    assert.equal(runCalls.length, 2);
    assert.equal(runCalls[1]!.interactive, false);
    assert.equal(runCalls[1]!.reloadPanels, false);
    assert.equal(controller.getState().records["native"]?.fingerprint, "fp-startup-v1");
    assert.equal(controller.getState().records["native"]?.imported, 142);

    // Step 3: macOS 14+ proactive startup succeeds immediately on first call
    const macCalls: AutoCookieBackendRunReq[] = [];
    const macController = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          return makeSampleFingerprint({ fingerprint: "fp-mac-v1" });
        },
        async runAutoSync(req) {
          macCalls.push(req);
          return {
            status: "synced",
            sourceId: "chrome:Default",
            sourceLabel: "Google Chrome",
            fingerprint: "fp-mac-v1",
            imported: 210,
            domains: 31,
          };
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage: createMemoryStorage(),
      now: () => nowMs,
    });

    const macRes = await macController.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(macRes.status, "synced");
    assert.equal(macCalls.length, 1);
    assert.equal(macCalls[0]!.interactive, false);
    assert.equal(macCalls[0]!.reloadPanels, false);
  });

  test("BUG-AUTOCOOKIE-02b: App.tsx wires startup auto-sync after config load & WorkbenchView.tsx wires first-panel + focus sync", () => {
    const appSrc = readRepoText("apps/desktop/src/App.tsx");
    assert.match(
      appSrc,
      /autoCookieSync/,
      "App.tsx must import and invoke autoCookieSync after startClientConfig()",
    );
    assert.match(
      appSrc,
      /trigger\s*:\s*["']startup["']/,
      'App.tsx must trigger startup auto-sync (trigger: "startup") after config loads',
    );

    const wbSrc = readRepoText("apps/desktop/src/views/WorkbenchView.tsx");
    assert.match(
      wbSrc,
      /autoCookieSync/,
      "WorkbenchView.tsx must import and use autoCookieSync in WebPane",
    );
    assert.match(
      wbSrc,
      /trigger\s*:\s*["']first-panel["']/,
      'WorkbenchView.tsx must wire deferred first-panel sync (trigger: "first-panel") after native.browserOpen(...)',
    );
    assert.match(
      wbSrc,
      /trigger\s*:\s*["']focus["']/,
      'WorkbenchView.tsx must wire lazy focus/visibility refresh (trigger: "focus")',
    );
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-03: Chrome Profile Ranking & `cookie_source_fingerprint` Bridge
// ===========================================================================

describe("BUG-AUTOCOOKIE-03: Chrome profile ranking & cookie_source_fingerprint / cookie_auto_sync bridge", () => {
  test("BUG-AUTOCOOKIE-03a: cookies/mod.rs ranks Chrome profiles via Local State last_used -> newest mtime -> Default -> fallback and registers commands in lib.rs", () => {
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");
    const libRs = readRepoText("apps/desktop/src-tauri/src/lib.rs");

    assert.match(
      cookiesRs,
      /\/profile\/last_used|"last_used"/,
      'cookies/mod.rs must inspect Chrome Local State "last_used" when resolving "auto" / "chrome" profile',
    );

    const fpFn = extractRustFnBlock(cookiesRs, "cookie_source_fingerprint");
    assert.ok(
      fpFn,
      "cookies/mod.rs must expose #[tauri::command] pub async fn cookie_source_fingerprint",
    );

    const syncFn = extractRustFnBlock(cookiesRs, "cookie_auto_sync");
    assert.ok(
      syncFn,
      "cookies/mod.rs must expose #[tauri::command] pub async fn cookie_auto_sync",
    );

    assert.match(
      libRs,
      /cookies::cookie_source_fingerprint/,
      "apps/desktop/src-tauri/src/lib.rs must register cookies::cookie_source_fingerprint in generate_handler!",
    );
    assert.match(
      libRs,
      /cookies::cookie_auto_sync/,
      "apps/desktop/src-tauri/src/lib.rs must register cookies::cookie_auto_sync in generate_handler!",
    );
  });

  test("BUG-AUTOCOOKIE-03b: bridge.ts and native.ts expose and invoke cookieSourceFingerprint & cookieAutoSync", async () => {
    const restore = installDesktopDomShims({ tauri: true });
    const invoked: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    g.__hpAutoCookieTestInvoke = async (cmd, args) => {
      invoked.push({ cmd, args });
      if (cmd === "cookie_source_fingerprint") {
        return makeSampleFingerprint();
      }
      if (cmd === "cookie_auto_sync") {
        return {
          status: "synced",
          sourceId: "chrome:Default",
          sourceLabel: "Google Chrome",
          fingerprint: "4096:1700000000000|0:0|0:0",
          imported: 50,
          domains: 12,
          skipped: 0,
        };
      }
      return null;
    };

    try {
      const bridge = (await import("../../apps/desktop/src/lib/bridge.ts")) as Record<string, unknown>;
      const nativeMod = (await import("../../apps/desktop/src/lib/native.ts")) as {
        native: Record<string, unknown>;
      };

      assert.equal(
        typeof bridge.cookieSourceFingerprint,
        "function",
        "apps/desktop/src/lib/bridge.ts must export cookieSourceFingerprint",
      );
      assert.equal(
        typeof bridge.cookieAutoSync,
        "function",
        "apps/desktop/src/lib/bridge.ts must export cookieAutoSync",
      );
      assert.equal(
        typeof nativeMod.native.cookieSourceFingerprint,
        "function",
        "apps/desktop/src/lib/native.ts must expose native.cookieSourceFingerprint",
      );
      assert.equal(
        typeof nativeMod.native.cookieAutoSync,
        "function",
        "apps/desktop/src/lib/native.ts must expose native.cookieAutoSync",
      );

      const fp = await (
        nativeMod.native.cookieSourceFingerprint as (preferred?: string) => Promise<CookieSourceFingerprint | null>
      )("auto");
      assert.equal(fp?.sourceId, "chrome:Default");

      const syncRes = await (
        nativeMod.native.cookieAutoSync as (req: AutoCookieBackendRunReq) => Promise<AutoCookieBackendRunRes>
      )({
        target: "native",
        preferredSource: "auto",
        interactive: false,
        reloadPanels: false,
      });
      assert.equal(syncRes.status, "synced");

      assert.ok(
        invoked.some((c) => c.cmd === "cookie_source_fingerprint"),
        'native.cookieSourceFingerprint must invoke Tauri command "cookie_source_fingerprint"',
      );
      assert.ok(
        invoked.some((c) => c.cmd === "cookie_auto_sync"),
        'native.cookieAutoSync must invoke Tauri command "cookie_auto_sync"',
      );
    } finally {
      restore();
    }
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-04: 3-File WAL Fingerprint Skip & 60s Focus Throttle
// ===========================================================================

describe("BUG-AUTOCOOKIE-04: 3-file WAL fingerprint skip & 60s focus throttle", () => {
  test("BUG-AUTOCOOKIE-04a: unchanged fingerprint skips decrypt, rapid focus bursts throttle (<60s), and WAL-only change re-syncs after 60s", async () => {
    const mod = await loadAutoCookieSyncModule();
    let nowMs = 2_000_000;
    let currentFp = "8192:1000|0:0|0:0";
    let fpCalls = 0;
    let runCalls = 0;
    let lastPassedFp: string | null | undefined = undefined;
    const storage = createMemoryStorage();

    const makeBackend = () => ({
      async getSourceFingerprint() {
        fpCalls += 1;
        return makeSampleFingerprint({ fingerprint: currentFp, latestMtimeMs: nowMs });
      },
      async runAutoSync(req: AutoCookieBackendRunReq): Promise<AutoCookieBackendRunRes> {
        runCalls += 1;
        lastPassedFp = req.lastFingerprint;
        return {
          status: "synced",
          sourceId: "chrome:Default",
          sourceLabel: "Google Chrome",
          fingerprint: currentFp,
          imported: 95,
          domains: 16,
        };
      },
    });

    const controller = mod.createAutoCookieSyncController({
      backend: makeBackend(),
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage,
      now: () => nowMs,
      throttleMs: 60_000,
    });

    // Initial startup sync
    const first = await controller.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(first.status, "synced");
    assert.equal(runCalls, 1);

    // Advance past 60s throttle with unchanged fingerprint -> skip runAutoSync completely!
    nowMs += 65_000;
    const unchanged = await controller.syncTarget({ target: "native", trigger: "focus" });
    assert.equal(unchanged.status, "unchanged");
    assert.equal(runCalls, 1, "unchanged fingerprint must incur ZERO Keychain/decrypt runAutoSync calls");

    // WAL-only change happens, but rapid focus bursts inside 60s window MUST throttle with 0 backend calls
    currentFp = "8192:1000|4096:2000|0:0";
    const fpBeforeBurst = fpCalls;
    for (const delta of [5_000, 10_000, 15_000]) {
      nowMs += delta;
      const burst = await controller.syncTarget({ target: "native", trigger: "focus" });
      assert.equal(burst.status, "throttled", "focus trigger inside 60s window must return throttled");
    }
    assert.equal(fpCalls, fpBeforeBurst, "throttled focus bursts must make ZERO getSourceFingerprint calls");
    assert.equal(runCalls, 1, "throttled focus bursts must make ZERO runAutoSync calls");

    // Advance past 60s window -> WAL-only change triggers sync!
    nowMs += 40_000; // total 70s since last check
    const walSynced = await controller.syncTarget({ target: "native", trigger: "focus" });
    assert.equal(walSynced.status, "synced", "WAL-only fingerprint change past 60s must sync");
    assert.equal(runCalls, 2);
    assert.equal(lastPassedFp, "8192:1000|0:0|0:0");
    assert.equal(controller.getState().records["native"]?.fingerprint, "8192:1000|4096:2000|0:0");

    // Simulated app restart rehydrating the same storage skips unchanged DB with 0 runAutoSync calls
    const restarted = mod.createAutoCookieSyncController({
      backend: makeBackend(),
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage,
      now: () => nowMs + 120_000,
      throttleMs: 60_000,
    });
    const afterRestart = await restarted.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(afterRestart.status, "unchanged", "restarted app with persisted fingerprint must skip decrypt");
    assert.equal(runCalls, 2, "restarted app must make ZERO runAutoSync calls when fingerprint is unchanged");
  });

  test("BUG-AUTOCOOKIE-04b: cookies/mod.rs computes 3-file fingerprint over Cookies, Cookies-wal, and Cookies-journal without DB copy or Keychain", () => {
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");
    const fpCmd = extractRustFnBlock(cookiesRs, "cookie_source_fingerprint");
    assert.ok(fpCmd, "cookies/mod.rs must define cookie_source_fingerprint");

    // Verify 3-file fingerprint helper exists outside `copy_db` and inspects -wal & -journal.
    assert.match(
      cookiesRs,
      /fn\s+[a-z0-9_]*fingerprint[a-z0-9_]*\b/i,
      "cookies/mod.rs must define a dedicated fingerprint helper function",
    );
    assert.match(
      cookiesRs,
      /-wal[\s\S]{0,600}-journal|-journal[\s\S]{0,600}-wal/,
      "cookies/mod.rs fingerprint logic must stamp Cookies alongside both -wal and -journal sidecars",
    );
    assert.match(
      cookiesRs,
      /latest_mtime_ms|latestMtimeMs/,
      "cookies/mod.rs fingerprint result must expose latest_mtime_ms (camelCase latestMtimeMs)",
    );
    assert.doesNotMatch(
      fpCmd,
      /get_generic_password|dpapi_unprotect|copy_db/,
      "cookie_source_fingerprint must use cheap metadata stat only (zero DB copy or Keychain access)",
    );
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-05: Keychain Cache + Denial Anti-Spam Latch + Win32 Lock Backoff
// ===========================================================================

describe("BUG-AUTOCOOKIE-05: In-process Keychain key cache, denial anti-spam latch, and Win32 source_locked backoff", () => {
  test("BUG-AUTOCOOKIE-05a: permission_denied latches non-interactive retries until manual interactive retry; source_locked applies 5m -> 15m -> 30m backoff", async () => {
    const mod = await loadAutoCookieSyncModule();

    // Part 1: Keychain denial anti-spam latch + manual interactive recovery
    let nowMs = 3_000_000;
    let denyNext = true;
    let fpCalls = 0;
    let runCalls: AutoCookieBackendRunReq[] = [];

    const controller = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          fpCalls += 1;
          return makeSampleFingerprint({ fingerprint: "fp-kc-1" });
        },
        async runAutoSync(req) {
          runCalls.push(req);
          if (denyNext) {
            return {
              status: "permission_denied",
              sourceId: "chrome:Default",
              sourceLabel: "Google Chrome",
              reason: "你在钥匙串弹窗里没有允许访问",
            };
          }
          return {
            status: "synced",
            sourceId: "chrome:Default",
            sourceLabel: "Google Chrome",
            fingerprint: "fp-kc-1",
            imported: 77,
            domains: 14,
          };
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage: createMemoryStorage(),
      now: () => nowMs,
      throttleMs: 60_000,
    });

    const denied = await controller.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(denied.status, "permission_denied");
    assert.equal(controller.getState().permissionDenied, true);
    assert.equal(runCalls.length, 1);

    // Subsequent non-interactive focus & space-open calls MUST short-circuit with 0 backend calls!
    nowMs += 120_000;
    const fpAfterDeny = fpCalls;
    const focusBlocked = await controller.syncTarget({ target: "native", trigger: "focus" });
    const spaceBlocked = await controller.syncTarget({
      target: "cef",
      spaceId: "sp-1",
      trigger: "space-open",
    });
    assert.equal(focusBlocked.status, "permission_denied");
    assert.equal(spaceBlocked.status, "permission_denied");
    assert.equal(fpCalls, fpAfterDeny, "permission_denied latch must prevent background fingerprint polls");
    assert.equal(runCalls.length, 1, "permission_denied latch must prevent repeated Keychain prompts");

    // Explicit manual interactive retry clears latch and succeeds!
    denyNext = false;
    const manualRecovered = await controller.syncTarget({
      target: "native",
      trigger: "manual",
      interactive: true,
    });
    assert.equal(manualRecovered.status, "synced");
    assert.equal(runCalls.length, 2);
    assert.equal(runCalls[1]!.interactive, true, "manual re-auth must pass interactive: true");
    assert.equal(controller.getState().permissionDenied, false, "successful manual sync must clear denial latch");

    // Verify explicit clearPermissionDenied() clears denial state cleanly
    denyNext = true;
    const controller2 = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          return makeSampleFingerprint({ fingerprint: "fp-kc-2" });
        },
        async runAutoSync() {
          return { status: "permission_denied", sourceId: "chrome:Default", reason: "denied" };
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage: createMemoryStorage(),
      now: () => nowMs,
    });
    await controller2.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(controller2.getState().permissionDenied, true);
    controller2.clearPermissionDenied();
    assert.equal(controller2.getState().permissionDenied, false);

    // Part 2: Windows source_locked exponential backoff (default 5m -> 15m -> 30m)
    let lockNow = 5_000_000;
    let locked = true;
    let lockRunCalls = 0;

    const lockCtrl = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          return makeSampleFingerprint({ fingerprint: "fp-win-1" });
        },
        async runAutoSync() {
          lockRunCalls += 1;
          if (locked) {
            return { status: "source_locked", reason: "Google Chrome 正在运行" };
          }
          return {
            status: "synced",
            sourceId: "chrome:Default",
            sourceLabel: "Google Chrome",
            fingerprint: "fp-win-1",
            imported: 64,
            domains: 9,
          };
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage: createMemoryStorage(),
      now: () => lockNow,
      throttleMs: 60_000,
    });

    // Failure #1 -> 5m backoff
    assert.equal((await lockCtrl.syncTarget({ target: "native", trigger: "startup" })).status, "source_locked");
    assert.equal(lockRunCalls, 1);

    lockNow += 4 * 60_000; // 4m < 5m
    assert.equal((await lockCtrl.syncTarget({ target: "native", trigger: "focus" })).status, "throttled");
    assert.equal(lockRunCalls, 1);

    // Failure #2 at 5m+1s -> 15m backoff
    lockNow += 61_000; // total 5m1s
    assert.equal((await lockCtrl.syncTarget({ target: "native", trigger: "focus" })).status, "source_locked");
    assert.equal(lockRunCalls, 2);

    lockNow += 14 * 60_000; // 14m < 15m
    assert.equal((await lockCtrl.syncTarget({ target: "native", trigger: "focus" })).status, "throttled");
    assert.equal(lockRunCalls, 2);

    // Failure #3 at 15m+1s -> 30m backoff
    lockNow += 61_000; // total 15m1s
    assert.equal((await lockCtrl.syncTarget({ target: "native", trigger: "focus" })).status, "source_locked");
    assert.equal(lockRunCalls, 3);

    lockNow += 29 * 60_000; // 29m < 30m
    assert.equal((await lockCtrl.syncTarget({ target: "native", trigger: "focus" })).status, "throttled");
    assert.equal(lockRunCalls, 3);

    // Past 30m -> unlocked & succeeds
    locked = false;
    lockNow += 61_000; // total 30m1s
    const unlockedRes = await lockCtrl.syncTarget({ target: "native", trigger: "focus" });
    assert.equal(unlockedRes.status, "synced");
    assert.equal(lockRunCalls, 4);
  });

  test("BUG-AUTOCOOKIE-05b: cookies/mod.rs caches derived key in OnceLock<Mutex<...>>, handles -128/-25293/-25308 denial without re-prompting, and maps Win32 code 32 to source_locked", () => {
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");

    assert.match(
      cookiesRs,
      /OnceLock<\s*Mutex</,
      "cookies/mod.rs must cache derived browser decryption keys in-process using OnceLock<Mutex<...>>",
    );
    assert.match(
      cookiesRs,
      /-128[\s\S]{0,80}-25293[\s\S]{0,80}-25308|-25308/,
      "cookies/mod.rs must handle macOS Keychain errSecInteractionNotAllowed (-25308) alongside -128 and -25293",
    );
    assert.match(
      cookiesRs,
      /interactive/,
      "cookies/mod.rs must accept interactive flag to avoid re-prompting Keychain after denial when !interactive",
    );
    assert.match(
      cookiesRs,
      /"permission_denied"/,
      'cookies/mod.rs must emit structured status "permission_denied" on Keychain denial',
    );
    assert.match(
      cookiesRs,
      /raw_os_error\(\)\s*==\s*Some\(32\)/,
      "cookies/mod.rs must detect Windows ERROR_SHARING_VIOLATION (code 32)",
    );
    assert.match(
      cookiesRs,
      /"source_locked"/,
      'cookies/mod.rs must map Windows sharing violation (code 32) to structured status "source_locked"',
    );
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-06: Per-Target Single-Flight Deduplication
// ===========================================================================

describe("BUG-AUTOCOOKIE-06: Per-target single-flight deduplication under concurrent triggers", () => {
  test("BUG-AUTOCOOKIE-06a: 5 concurrent native calls execute runAutoSync strictly ONCE while distinct cef:space-1 runs independently", async () => {
    const mod = await loadAutoCookieSyncModule();

    assert.equal(mod.makeAutoCookieTargetKey("native"), "native");
    assert.equal(mod.makeAutoCookieTargetKey("cef", "space-1"), "cef:space-1");
    assert.equal(mod.makeAutoCookieTargetKey("cdp", "space-2"), "cdp:space-2");
    assert.notEqual(
      mod.makeAutoCookieTargetKey("cef"),
      mod.makeAutoCookieTargetKey("cef", "space-1"),
      "persistent CEF target key must be distinct from ephemeral space target key",
    );

    const nativeGate = createDeferred<AutoCookieBackendRunRes>();
    const cefGate = createDeferred<AutoCookieBackendRunRes>();
    const callsByTarget = new Map<string, number>();
    const activeByTarget = new Map<string, number>();
    const maxConcurrentByTarget = new Map<string, number>();

    const controller = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          return makeSampleFingerprint({ fingerprint: "fp-sf-1" });
        },
        async runAutoSync(req) {
          const key = mod.makeAutoCookieTargetKey(req.target, req.spaceId);
          callsByTarget.set(key, (callsByTarget.get(key) ?? 0) + 1);
          const cur = (activeByTarget.get(key) ?? 0) + 1;
          activeByTarget.set(key, cur);
          maxConcurrentByTarget.set(key, Math.max(maxConcurrentByTarget.get(key) ?? 0, cur));
          try {
            return key === "native" ? await nativeGate.promise : await cefGate.promise;
          } finally {
            activeByTarget.set(key, Math.max(0, (activeByTarget.get(key) ?? 1) - 1));
          }
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage: createMemoryStorage(),
      now: () => 4_000_000,
    });

    const nativePromises = [
      controller.syncTarget({ target: "native", trigger: "startup" }),
      controller.syncTarget({ target: "native", trigger: "first-panel" }),
      controller.syncTarget({ target: "native", trigger: "focus" }),
      controller.syncTarget({ target: "native", trigger: "space-open" }),
      controller.syncTarget({ target: "native", trigger: "focus" }),
    ];
    const cefPromise = controller.syncTarget({
      target: "cef",
      spaceId: "space-1",
      trigger: "space-open",
    });

    // Let microtasks enter backend.runAutoSync
    await Promise.resolve();
    await Promise.resolve();

    const inFlight = controller.getState().inFlightTargets;
    assert.ok(inFlight.includes("native"), 'inFlightTargets must include "native" while running');
    assert.ok(
      inFlight.includes("cef:space-1"),
      'inFlightTargets must include "cef:space-1" concurrently without being blocked by "native"',
    );
    assert.equal(callsByTarget.get("native"), 1, "5 concurrent native syncs must invoke runAutoSync strictly ONCE");
    assert.equal(maxConcurrentByTarget.get("native"), 1);
    assert.equal(callsByTarget.get("cef:space-1"), 1);
    assert.equal(maxConcurrentByTarget.get("cef:space-1"), 1);

    nativeGate.resolve({
      status: "synced",
      sourceId: "chrome:Default",
      sourceLabel: "Google Chrome",
      fingerprint: "fp-sf-1",
      imported: 88,
      domains: 15,
    });
    cefGate.resolve({
      status: "synced",
      sourceId: "chrome:Default",
      sourceLabel: "Google Chrome",
      fingerprint: "fp-sf-1",
      imported: 88,
      domains: 15,
    });

    const results = await Promise.all([...nativePromises, cefPromise]);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(results[i]!.status, "synced");
      assert.equal(results[i]!.targetKey, "native");
      assert.equal(results[i]!.imported, 88);
    }
    assert.equal(results[5]!.status, "synced");
    assert.equal(results[5]!.targetKey, "cef:space-1");
    assert.equal(callsByTarget.get("native"), 1, "total native runAutoSync count must stay strictly 1");
    assert.deepEqual(controller.getState().inFlightTargets, [], "inFlightTargets must drain after completion");
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-07: Privacy Toggle OFF & Remote Host Guard
// ===========================================================================

describe("BUG-AUTOCOOKIE-07: Privacy toggle OFF & remote host guard (zero reads, zero transmission)", () => {
  test("BUG-AUTOCOOKIE-07a: autoImportCookies=false / cookieImport=\"off\" returns disabled (0 calls); isLocalHost=false returns remote_skipped (0 calls)", async () => {
    const mod = await loadAutoCookieSyncModule();
    let fpCalls = 0;
    let runCalls = 0;
    let cfg: { cookieImport: "ask" | "off"; autoImportCookies: boolean; autoImportSource: string } = {
      cookieImport: "ask",
      autoImportCookies: false,
      autoImportSource: "auto",
    };

    const controller = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          fpCalls += 1;
          return makeSampleFingerprint();
        },
        async runAutoSync() {
          runCalls += 1;
          return { status: "synced", sourceId: "chrome:Default", fingerprint: "fp-1", imported: 10, domains: 2 };
        },
      },
      getConfig: () => cfg,
      storage: createMemoryStorage(),
      now: () => 6_000_000,
    });

    // 1. autoImportCookies: false blocks all automatic triggers with 0 backend calls
    for (const trigger of ["startup", "first-panel", "space-open", "focus"] as const) {
      const res = await controller.syncTarget({ target: "native", trigger });
      assert.equal(res.status, "disabled", `autoImportCookies=false must return disabled for ${trigger}`);
    }
    assert.equal(fpCalls, 0);
    assert.equal(runCalls, 0);

    // 2. cookieImport: "off" blocks EVERY trigger including manual + force with 0 backend calls
    cfg = { cookieImport: "off", autoImportCookies: true, autoImportSource: "auto" };
    for (const trigger of ["startup", "space-open", "focus", "manual"] as const) {
      const res = await controller.syncTarget({
        target: "native",
        trigger,
        interactive: trigger === "manual",
        force: trigger === "manual",
      });
      assert.equal(res.status, "disabled", `cookieImport="off" must return disabled for ${trigger}`);
    }
    assert.equal(fpCalls, 0);
    assert.equal(runCalls, 0);

    // 3. Remote host (isLocalHost: false) is strictly skipped with 0 backend calls even on manual/force
    cfg = { cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" };
    for (const req of [
      { target: "cdp" as const, spaceId: "remote-sp-1", isLocalHost: false, trigger: "space-open" as const },
      { target: "cef" as const, spaceId: "remote-sp-2", isLocalHost: false, trigger: "focus" as const },
      { target: "cdp" as const, spaceId: "remote-sp-3", isLocalHost: false, trigger: "manual" as const, interactive: true, force: true },
    ]) {
      const res = await controller.syncTarget(req);
      assert.equal(res.status, "remote_skipped", "isLocalHost=false must return remote_skipped");
    }
    assert.equal(fpCalls, 0, "remote_skipped must incur ZERO getSourceFingerprint calls");
    assert.equal(runCalls, 0, "remote_skipped must incur ZERO runAutoSync calls");
  });

  test("BUG-AUTOCOOKIE-07b: AiBrowserTabPane.tsx and BrowserSpacesHub.tsx gate auto-sync strictly on local host", () => {
    const paneSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    assert.match(
      paneSrc,
      /autoCookieSync/,
      "AiBrowserTabPane.tsx must wire autoCookieSync for local AI/CEF space auto-hydration",
    );
    assert.match(
      paneSrc,
      /isLocalHost[\s\S]{0,400}syncTarget|syncTarget[\s\S]{0,400}isLocalHost/,
      "AiBrowserTabPane.tsx must gate autoCookieSync calls strictly on isLocalHost",
    );

    const hubSrc = readRepoText("apps/desktop/src/components/BrowserSpacesHub.tsx");
    assert.match(
      hubSrc,
      /autoCookieSync|autoImportCookies/,
      "BrowserSpacesHub.tsx must wire automatic cookie sync / browser.autoImportCookies preference",
    );
    assert.match(
      hubSrc,
      /createTargetIsStrictLocalHost|isLocalHost/,
      "BrowserSpacesHub.tsx must gate space cookie auto-hydration strictly on local host",
    );
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-08: CEF Session Persistence, Ephemeral Isolation & Hydration
// ===========================================================================

describe("BUG-AUTOCOOKIE-08: CEF session cookie persistence (BUG-H1), ephemeral CookieManager isolation (BUG-H2), and full local space hydration", () => {
  test("BUG-AUTOCOOKIE-08a: CEF engine main.rs sets persist_session_cookies = 1 (BUG-H1)", () => {
    const cefMainRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/main.rs");
    assert.match(
      cefMainRs,
      /settings\.persist_session_cookies\s*=\s*1\s*;/,
      "BUG-H1: plugins/pocket/ai-browser/cef/engine/src/main.rs must set settings.persist_session_cookies = 1",
    );
  });

  test("BUG-AUTOCOOKIE-08b: CEF /v1/cookies/import accepts spaceId and routes ephemeral spaces to EPHEMERAL_CONTEXTS RequestContext cookie_manager (BUG-H2)", () => {
    const cefIpcRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/ipc.rs");
    const importRouteIdx = cefIpcRs.indexOf('"/v1/cookies/import"');
    assert.ok(importRouteIdx > 0, 'ipc.rs must handle POST "/v1/cookies/import"');
    const importRouteSlice = cefIpcRs.slice(importRouteIdx, importRouteIdx + 1600);
    assert.match(
      importRouteSlice,
      /space_id|spaceId/,
      'BUG-H2: ipc.rs "/v1/cookies/import" handler must accept optional spaceId / space_id',
    );

    const cefEngineRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/engine.rs");
    const importFn = extractRustFnBlock(cefEngineRs, "import_cookies");
    assert.ok(importFn, "engine.rs must define pub fn import_cookies");
    assert.match(
      importFn,
      /space_id/,
      "BUG-H2: engine.rs import_cookies must accept space_id parameter",
    );
    assert.match(
      importFn,
      /EPHEMERAL_CONTEXTS/,
      "BUG-H2: engine.rs import_cookies must resolve ephemeral space RequestContext from EPHEMERAL_CONTEXTS instead of mutating global CookieManager",
    );
    assert.match(
      importFn,
      /cookie_manager\s*\(/,
      "BUG-H2: engine.rs import_cookies must call RequestContext::cookie_manager(...) for ephemeral space isolation",
    );

    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const cefCmd = extractRustFnBlock(cefHostRs, "cef_cookies_import");
    const cefHelper = extractRustFnBlock(cefHostRs, "import_cdp_payloads_to_cef");
    assert.ok(cefCmd && cefHelper, "cef_host.rs must define cef_cookies_import and import_cdp_payloads_to_cef");
    assert.match(
      `${cefCmd}\n${cefHelper}`,
      /space_id|spaceId/,
      "BUG-H2: cef_host.rs must forward optional space_id / spaceId to CEF /v1/cookies/import",
    );
  });

  test("BUG-AUTOCOOKIE-08c: BrowserSpacesHub defaults local space inheritance to full [\"*\"] (not hardcoded false / [targetDomain]) and AiBrowserTabPane isolates ephemeral CEF sync", () => {
    const hubSrc = readRepoText("apps/desktop/src/components/BrowserSpacesHub.tsx");

    assert.doesNotMatch(
      hubSrc,
      /const\s*\[\s*inheritCookies\s*,\s*setInheritCookies\s*\]\s*=\s*useState\(\s*false\s*\)/,
      "BrowserSpacesHub.tsx must NOT hardcode inheritCookies to useState(false); default must follow browser.autoImportCookies",
    );
    assert.match(
      hubSrc,
      /autoImportCookies/,
      "BrowserSpacesHub.tsx must read browser.autoImportCookies to default local space cookie inheritance",
    );
    assert.doesNotMatch(
      hubSrc,
      /domains\s*:\s*\[\s*targetDomain\s*\]/,
      'BrowserSpacesHub.tsx must NOT restrict local space cookie inheritance to single-domain [targetDomain]; use full ["*"] auto-sync',
    );

    const paneSrc = readRepoText("apps/desktop/src/components/AiBrowserTabPane.tsx");
    assert.match(
      paneSrc,
      /autoCookieSync/,
      "AiBrowserTabPane.tsx must auto-hydrate local AI/CEF spaces via autoCookieSync",
    );
    assert.match(
      paneSrc,
      /ephemeral[\s\S]{0,450}(?:spaceId|syncTarget|useCefDirect)|(?:spaceId|syncTarget)[\s\S]{0,450}ephemeral/,
      "BUG-H2: AiBrowserTabPane.tsx must isolate ephemeral CEF spaces by passing spaceId (never leaking ephemeral cookies into global CEF store)",
    );
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-09: No Force-Reload on Silent Auto-Sync + WKWebsiteDataStore Retention
// ===========================================================================

describe("BUG-AUTOCOOKIE-09: Silent background auto-sync reload_panels gate (BUG-H3) & WKWebsiteDataStore retention (BUG-H5)", () => {
  test("BUG-AUTOCOOKIE-09a: cookies/mod.rs gates browser::reload_matching_panels behind reload_panels (false for background, true for manual) (BUG-H3)", async () => {
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");
    const writeFn = extractRustFnBlock(cookiesRs, "write_plains_to_webview");
    assert.ok(writeFn, "cookies/mod.rs must define write_plains_to_webview");

    assert.match(
      writeFn,
      /reload_panels\s*:\s*bool/,
      "BUG-H3: write_plains_to_webview must take a reload_panels: bool parameter",
    );
    assert.match(
      writeFn,
      /if\s+(?:reload_panels\s*&&\s*result\.imported\s*>\s*0|result\.imported\s*>\s*0\s*&&\s*reload_panels)/,
      "BUG-H3: browser::reload_matching_panels must be gated on reload_panels && result.imported > 0",
    );

    const importFn = extractRustFnBlock(cookiesRs, "import");
    assert.ok(importFn, "cookies/mod.rs must define import()");
    assert.match(
      importFn,
      /write_plains_to_webview\([\s\S]*?true\s*\)/,
      "manual import() must keep reload_panels = true so manual imports still reload matching tabs",
    );

    const autoSyncFn = extractRustFnBlock(cookiesRs, "cookie_auto_sync");
    assert.ok(autoSyncFn, "cookies/mod.rs must define cookie_auto_sync");
    assert.match(
      autoSyncFn,
      /reload_panels/,
      "cookie_auto_sync must honor reload_panels (defaulting to false for silent background sync)",
    );

    // Runtime check: controller sends reloadPanels: false for silent triggers
    const mod = await loadAutoCookieSyncModule();
    const received: AutoCookieBackendRunReq[] = [];
    const ctrl = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          return makeSampleFingerprint({ fingerprint: "fp-bg-1" });
        },
        async runAutoSync(req) {
          received.push(req);
          return { status: "synced", sourceId: "chrome:Default", fingerprint: "fp-bg-1", imported: 40, domains: 8 };
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage: createMemoryStorage(),
      now: () => 7_000_000,
    });
    await ctrl.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(received[0]?.reloadPanels, false, "background startup auto-sync must pass reloadPanels: false");
  });

  test("BUG-AUTOCOOKIE-09b: write_macos_persistent_cookies retains data_store inside RcBlock completion handlers (BUG-H5)", () => {
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");
    const macWriteFn = extractRustFnBlock(cookiesRs, "write_macos_persistent_cookies");
    assert.ok(macWriteFn, "cookies/mod.rs must define write_macos_persistent_cookies");

    const blocks = extractRcBlockBodies(macWriteFn);
    assert.ok(
      blocks.length >= 2,
      `write_macos_persistent_cookies should define both plural & singular RcBlock completion handlers (found ${blocks.length})`,
    );

    for (let idx = 0; idx < blocks.length; idx += 1) {
      assert.match(
        blocks[idx]!,
        /data_store/,
        `BUG-H5: RcBlock completion handler #${idx + 1} in write_macos_persistent_cookies must retain data_store until async cookie flush completes`,
      );
    }
  });
});

// ===========================================================================
// BUG-AUTOCOOKIE-10: Real React SSR UI Controls + Zero Cookie-Value Leakage
// ===========================================================================

describe("BUG-AUTOCOOKIE-10: Real React SSR UI controls & zero cookie-value leakage", () => {
  test("BUG-AUTOCOOKIE-10a: Real React SSR mount of <CookieImportDialog /> renders auto-sync PocketSwitch, source PocketSelect, permission_denied retry bar, and clean Pocket UI", async () => {
    const restore = installDesktopDomShims({ tauri: true });
    try {
      const { CookieImportDialog } = await import("../../apps/desktop/src/components/CookieImport.tsx");

      // 1. Default real React SSR mount of <CookieImportDialog /> (exercises inline Radix Portal directly)
      const defaultHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(
            CookieImportDialog as React.ComponentType<Record<string, unknown>>,
            {
              open: true,
              onOpenChange: () => {},
              currentHost: "example.com",
            },
          ),
        ),
      );
      assert.ok(
        defaultHtml.length > 200,
        "CookieImportDialog default SSR markup must be non-empty via inline Portal",
      );
      assert.ok(
        defaultHtml.includes('role="switch"'),
        '<CookieImportDialog /> must render a <PocketSwitch> (role="switch") for browser.autoImportCookies',
      );
      assert.ok(
        defaultHtml.includes("pk-select-trigger") || defaultHtml.includes('role="combobox"'),
        "<CookieImportDialog /> must render a <PocketSelect> source selector for browser.autoImportSource",
      );
      assertPocketUiHtmlClean(defaultHtml, "<CookieImportDialog /> default SSR output");

      // 2. Real React SSR mount with permission_denied controller state -> non-blocking retry bar
      const mod = await loadAutoCookieSyncModule();
      const controller = mod.createAutoCookieSyncController({
        backend: {
          async getSourceFingerprint() {
            return makeSampleFingerprint({ fingerprint: "fp-ssr-1" });
          },
          async runAutoSync() {
            return {
              status: "permission_denied",
              sourceId: "chrome:Default",
              sourceLabel: "Google Chrome",
              reason: "你在钥匙串弹窗里没有允许访问",
            };
          },
        },
        getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
        storage: createMemoryStorage(),
        now: () => 8_000_000,
      });

      const outcome = await controller.syncTarget({ target: "native", trigger: "startup" });
      assert.equal(outcome.status, "permission_denied");
      assert.equal(controller.getState().permissionDenied, true);

      const deniedHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(
            CookieImportDialog as React.ComponentType<Record<string, unknown>>,
            {
              open: true,
              onOpenChange: () => {},
              currentHost: "example.com",
              autoSyncController: controller,
            },
          ),
        ),
      );

      assert.ok(deniedHtml.length > 200, "CookieImportDialog denied SSR markup must be non-empty via inline Portal");
      assert.ok(
        deniedHtml.includes('role="switch"'),
        '<CookieImportDialog /> must render a <PocketSwitch> (role="switch") when permission_denied is active',
      );
      assert.ok(
        deniedHtml.includes("pk-select-trigger") || deniedHtml.includes('role="combobox"'),
        "<CookieImportDialog /> must render a <PocketSelect> source selector when permission_denied is active",
      );
      assert.ok(
        deniedHtml.includes("重新授权并同步"),
        '<CookieImportDialog /> must render a non-blocking permission_denied status bar with "重新授权并同步" button',
      );
      assertPocketUiHtmlClean(deniedHtml, "<CookieImportDialog /> denied SSR output");
    } finally {
      restore();
    }
  });

  test("BUG-AUTOCOOKIE-10b: Real React SSR mount of Settings <BrowserPane /> renders auto-sync PocketSwitch & source PocketSelect with clean Pocket UI", async () => {
    const restore = installDesktopDomShims({ tauri: true });
    try {
      const { BrowserPane } = await import("../../apps/desktop/src/views/settings/Panes.tsx");
      const html = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BrowserPane)),
      );

      assert.ok(html.length > 200, "Settings <BrowserPane /> SSR markup must be non-empty");
      assert.match(
        html,
        /自动(?:导入|同步)/,
        'Settings <BrowserPane /> must display automatic cookie sync setting ("自动导入" / "自动同步")',
      );

      const switchMatches = html.match(/role="switch"/g) ?? [];
      assert.ok(
        switchMatches.length >= 4,
        `Settings <BrowserPane /> must render <PocketSwitch> for browser.autoImportCookies alongside existing switches (found ${switchMatches.length}, expected >= 4)`,
      );

      const selectMatches = html.match(/pk-select-trigger/g) ?? [];
      assert.ok(
        selectMatches.length >= 3,
        `Settings <BrowserPane /> must render <PocketSelect> for browser.autoImportSource alongside searchEngine and cookieImport (found ${selectMatches.length}, expected >= 3)`,
      );

      assertPocketUiHtmlClean(html, "Settings <BrowserPane /> SSR output");
    } finally {
      restore();
    }
  });

  test("BUG-AUTOCOOKIE-10c: localStorage (hp-auto-cookie-sync-v1), getState(), and error reasons NEVER store or leak raw cookie values", async () => {
    const mod = await loadAutoCookieSyncModule();
    const storage = createMemoryStorage();
    const secretValA = "FAKE_COOKIE_VALUE_MUST_NEVER_LEAK_A1B2C3";
    const secretValB = "FAKE_SESSION_COOKIE_MUST_NEVER_LEAK_9988";

    let mode: "sync" | "deny" | "throw" = "sync";
    const controller = mod.createAutoCookieSyncController({
      backend: {
        async getSourceFingerprint() {
          return makeSampleFingerprint({ fingerprint: "fp-sec-1" });
        },
        async runAutoSync() {
          if (mode === "sync") {
            return {
              status: "synced",
              sourceId: "chrome:Default",
              sourceLabel: "Google Chrome",
              fingerprint: "fp-sec-1",
              imported: 33,
              domains: 6,
              reason: `synced ok (Cookie: SESSDATA=${secretValA}; sid=${secretValB})`,
            };
          }
          if (mode === "deny") {
            return {
              status: "permission_denied",
              sourceId: "chrome:Default",
              sourceLabel: "Google Chrome",
              reason: `Keychain denied while reading Set-Cookie: auth=${secretValA}`,
            };
          }
          throw new Error(`sqlite error near cookie=${secretValB} token=${secretValA}`);
        },
      },
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      storage,
      now: () => 9_000_000,
    });

    // 1. Synced metadata in localStorage & getState()
    const okRes = await controller.syncTarget({ target: "native", trigger: "startup" });
    assert.equal(okRes.status, "synced");

    const rawPersisted = storage.getItem(mod.AUTO_COOKIE_SYNC_STORAGE_KEY);
    assert.ok(rawPersisted, `must persist metadata under storage key "${mod.AUTO_COOKIE_SYNC_STORAGE_KEY}"`);
    assert.equal(rawPersisted.includes(secretValA), false, "localStorage must NEVER contain raw cookie values");
    assert.equal(rawPersisted.includes(secretValB), false, "localStorage must NEVER contain raw session values");

    const parsedPersisted = JSON.parse(rawPersisted) as unknown;
    const forbiddenKeys = new Set(["cookies", "cookieValue", "value", "rawCookies", "encrypted_value", "setCookie"]);
    const walkKeys = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        assert.equal(
          forbiddenKeys.has(k),
          false,
          `localStorage "${mod.AUTO_COOKIE_SYNC_STORAGE_KEY}" must never persist cookie payload key "${k}"`,
        );
        walkKeys(v);
      }
    };
    walkKeys(parsedPersisted);

    // 2. Denied reason & thrown error scrubbing
    mode = "deny";
    const denyRes = await controller.syncTarget({ target: "cef", spaceId: "sec-1", trigger: "space-open" });
    assert.equal(denyRes.status, "permission_denied");
    assert.equal(
      (denyRes.reason ?? "").includes(secretValA),
      false,
      "permission_denied reason must scrub raw Set-Cookie/Cookie values",
    );

    mode = "throw";
    const errRes = await controller.syncTarget({
      target: "cdp",
      spaceId: "sec-2",
      trigger: "manual",
      interactive: true,
      force: true,
    });
    assert.equal(errRes.status, "error");
    assert.equal(
      (errRes.reason ?? "").includes(secretValA),
      false,
      "error outcome reason must scrub token=/cookie= secret values",
    );
    assert.equal(
      (errRes.reason ?? "").includes(secretValB),
      false,
      "error outcome reason must scrub cookie= secret values",
    );

    const stateJson = JSON.stringify(controller.getState());
    assert.equal(stateJson.includes(secretValA), false, "getState() must NEVER expose raw cookie values");
    assert.equal(stateJson.includes(secretValB), false, "getState() must NEVER expose raw session values");

    // 3. Rust cookie_auto_sync scrubs error strings through crate::redact
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");
    const autoSyncFn = extractRustFnBlock(cookiesRs, "cookie_auto_sync");
    assert.ok(autoSyncFn, "cookies/mod.rs must define cookie_auto_sync");
    assert.match(
      cookiesRs,
      /redact::(?:text|line|value)/,
      "cookies/mod.rs must scrub error reasons through crate::redact::text/line/value so cookie data can never leak",
    );
  });
});
