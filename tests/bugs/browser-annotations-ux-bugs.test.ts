/**
 * Failing-first TDD specification for built-in browser element-grab, DOM
 * design-feedback annotations, numbered pin markers, viewport anchoring,
 * Markdown/agent serialization, and browser UX parity.
 *
 * Target pure-TypeScript modules:
 *   - `apps/desktop/src/lib/browserAnnotations.ts`
 *   - `apps/desktop/src/lib/browserUx.ts`
 *
 * Paired contract & bug ledger:
 *   - `tests/bugs/browser-annotations-ux-bugs.md`
 *
 * Run standalone from repository root (no external loader required):
 *   node --test tests/bugs/browser-annotations-ux-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

// Extensionless relative TypeScript import hook so target modules in `apps/desktop/src/lib/`
// load cleanly under plain `node --test` without Vite or external loaders.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (mulberry32) — fully reproducible
// ---------------------------------------------------------------------------

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Module Loader Contracts (fail strictly on ERR_ASSERTION before implementation)
// ---------------------------------------------------------------------------

interface AnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ElementGrabPayload {
  page: {
    sanitizedUrl: string;
    title: string;
    viewportWidth: number;
    viewportHeight: number;
    scrollX: number;
    scrollY: number;
    capturedAt: string;
  };
  target: {
    tagName: string;
    selector: string;
    elementPath: string;
    fullPath: string;
    cssClasses: string;
    textSnippet: string;
    selectedText: string;
    htmlSnippet: string;
    sourceFile: string;
    reactComponents: string;
    nearbyElements: string[];
    isFixed: boolean;
    attributes: Record<string, string>;
    accessibility: {
      role: string;
      accessibleName: string;
    };
    rectViewport: AnnotationRect;
    rectPage: AnnotationRect;
    computedStyles: Record<string, string | undefined>;
  };
  nearbyText: string[];
  ancestorPath: string[];
  screenshot: { dataUrl: string; width: number; height: number } | null;
}

interface BrowserAnnotation {
  id: string;
  browserPageId: string;
  comment: string;
  intent: "change" | "question";
  createdAt: string;
  payload: ElementGrabPayload;
  imagePaths: string[];
}

interface BrowserAnnotationsModule {
  ANNOTATION_LIMITS: {
    textSnippetMaxLength: number;
    nearbyTextEntryMaxLength: number;
    nearbyTextMaxEntries: number;
    htmlSnippetMaxLength: number;
    ancestorPathMaxEntries: number;
    nearbyElementsMaxEntries: number;
    nearbyElementMaxLength: number;
    selectorMaxLength: number;
    pathMaxLength: number;
    cssClassesMaxLength: number;
    selectedTextMaxLength: number;
    sourceFileMaxLength: number;
    reactComponentsMaxLength: number;
    annotationCommentMaxLength: number;
    annotationsMaxPerPage: number;
    markersMaxPerPage: number;
    screenshotMaxBytes: number;
  };
  ANNOTATION_INTENTS: readonly ("change" | "question")[];
  ANNOTATION_VIEWPORT_BRIDGE_PREFIX: string;
  sanitizeAnnotationUrl: (rawUrl: string) => string;
  sanitizeElementGrabPayload: (raw: unknown) => ElementGrabPayload | null;
  createAnnotationStoreState: () => { byPageId: Record<string, BrowserAnnotation[]> };
  getPageAnnotations: (
    state: { byPageId: Record<string, BrowserAnnotation[]> },
    browserPageId: string,
  ) => BrowserAnnotation[];
  isPageAnnotationLimitReached: (
    state: { byPageId: Record<string, BrowserAnnotation[]> },
    browserPageId: string,
  ) => boolean;
  addPageAnnotation: (
    state: { byPageId: Record<string, BrowserAnnotation[]> },
    input: {
      id: string;
      browserPageId: string;
      comment: string;
      intent: "change" | "question";
      createdAt: string;
      payload: ElementGrabPayload;
      imagePaths?: string[];
    },
  ) => {
    state: { byPageId: Record<string, BrowserAnnotation[]> };
    ok: boolean;
    reason?: "limit-reached" | "empty-comment";
    annotation?: BrowserAnnotation;
  };
  updatePageAnnotation: (
    state: { byPageId: Record<string, BrowserAnnotation[]> },
    browserPageId: string,
    annotationId: string,
    patch: { comment?: string; intent?: "change" | "question"; imagePaths?: string[] },
  ) => { byPageId: Record<string, BrowserAnnotation[]> };
  deletePageAnnotation: (
    state: { byPageId: Record<string, BrowserAnnotation[]> },
    browserPageId: string,
    annotationId: string,
  ) => { byPageId: Record<string, BrowserAnnotation[]> };
  clearPageAnnotations: (
    state: { byPageId: Record<string, BrowserAnnotation[]> },
    browserPageId: string,
  ) => { byPageId: Record<string, BrowserAnnotation[]> };
  removeDeliveredAnnotations: (
    state: { byPageId: Record<string, BrowserAnnotation[]> },
    browserPageId: string,
    deliveredIds: readonly string[],
  ) => { byPageId: Record<string, BrowserAnnotation[]> };
  isValidViewportBridgeToken: (token: unknown) => boolean;
  parseAnnotationViewportMessage: (
    message: unknown,
    expectedToken: string,
  ) => { scrollX: number; scrollY: number; viewportWidth?: number; target?: AnnotationRect } | null;
  mergeOverlayViewportState: (
    prev: { scrollX: number; scrollY: number; viewportWidth?: number; target?: AnnotationRect; version: number },
    next: { scrollX: number; scrollY: number; viewportWidth?: number; target?: AnnotationRect },
  ) => { scrollX: number; scrollY: number; viewportWidth?: number; target?: AnnotationRect; version: number };
  resolveTargetViewportRect: (
    payload: ElementGrabPayload,
    viewport: { scrollX: number; scrollY: number; viewportWidth?: number; target?: AnnotationRect; version: number },
  ) => AnnotationRect;
  resolveAnnotationAnchor: (args: {
    payload: ElementGrabPayload;
    containerRect: AnnotationRect;
    webviewRect: AnnotationRect;
    viewport: { scrollX: number; scrollY: number; viewportWidth?: number; target?: AnnotationRect; version: number };
    popoverHeight?: number | null;
    popoverWidth?: number | null;
  }) => { x: number; y: number; side: "bottom" | "top" | "right" | "left" };
  urlsMatchIgnoringQueryAndHash: (a: string, b: string) => boolean;
  buildAnnotationPinMarkers: (
    annotations: readonly BrowserAnnotation[],
    currentDocumentUrl: string | null,
  ) => Array<{
    id: string;
    index: number;
    badge: number;
    isFixed: boolean;
    rectPage: AnnotationRect;
    rectViewport: AnnotationRect;
  }>;
  buildAnnotationMarkerBridgePayload: (args: {
    annotations: readonly BrowserAnnotation[];
    currentDocumentUrl: string | null;
    pendingPayload: ElementGrabPayload | null;
    surfaceActive: boolean;
    token: string;
  }) => {
    enabled: boolean;
    emitViewport: boolean;
    markers: Array<{
      id: string;
      index: number;
      badge: number;
      isFixed: boolean;
      rectPage: AnnotationRect;
      rectViewport: AnnotationRect;
    }>;
    selectionId?: string;
    token: string;
  };
  formatAnnotationsMarkdown: (
    annotations: readonly BrowserAnnotation[],
    options?: { includeDiagnostics?: boolean },
  ) => string;
  formatGrabContext: (payload: ElementGrabPayload) => string;
  createGrabModeState: () => {
    status: "idle" | "armed" | "confirming" | "error";
    intent: "copy" | "annotate";
    pendingAnnotation: ElementGrabPayload | null;
    selectedPayload: ElementGrabPayload | null;
    contextMenuOpen: boolean;
    error: string | null;
  };
  transitionGrabMode: (
    state: {
      status: "idle" | "armed" | "confirming" | "error";
      intent: "copy" | "annotate";
      pendingAnnotation: ElementGrabPayload | null;
      selectedPayload: ElementGrabPayload | null;
      contextMenuOpen: boolean;
      error: string | null;
    },
    action:
      | { type: "toggle"; intent: "copy" | "annotate" }
      | { type: "picked"; payload: ElementGrabPayload; viaContextMenu?: boolean }
      | { type: "shortcut"; key: "c" | "s" | "Escape"; hoveredPayload?: ElementGrabPayload | null }
      | { type: "commit-annotation" }
      | { type: "cancel-annotation" }
      | { type: "error"; message: string }
      | { type: "reset" },
  ) => {
    state: {
      status: "idle" | "armed" | "confirming" | "error";
      intent: "copy" | "annotate";
      pendingAnnotation: ElementGrabPayload | null;
      selectedPayload: ElementGrabPayload | null;
      contextMenuOpen: boolean;
      error: string | null;
    };
    effect:
      | "none"
      | "copy-context"
      | "copy-screenshot"
      | "open-annotation-popover"
      | "open-context-menu"
      | "disarm";
    effectPayload?: ElementGrabPayload | null;
  };
}

interface BrowserUxModule {
  FIND_IN_PAGE_DEBOUNCE_MS: number;
  createFindInPageState: (guestGeneration?: number) => {
    open: boolean;
    query: string;
    debouncedQuery: string;
    pendingRequestId: number | null;
    activeMatch: number;
    totalMatches: number;
    hasResult: boolean;
    guestGeneration: number;
  };
  openFindInPage: (state: ReturnType<BrowserUxModule["createFindInPageState"]>) => ReturnType<BrowserUxModule["createFindInPageState"]>;
  setFindQuery: (
    state: ReturnType<BrowserUxModule["createFindInPageState"]>,
    query: string,
  ) => ReturnType<BrowserUxModule["createFindInPageState"]>;
  commitDebouncedFindQuery: (
    state: ReturnType<BrowserUxModule["createFindInPageState"]>,
    requestId: number,
  ) => ReturnType<BrowserUxModule["createFindInPageState"]>;
  applyFindInPageResult: (
    state: ReturnType<BrowserUxModule["createFindInPageState"]>,
    result: { requestId: number; activeMatch: number; totalMatches: number; guestGeneration?: number },
  ) => ReturnType<BrowserUxModule["createFindInPageState"]>;
  handleFindKeyAction: (
    state: ReturnType<BrowserUxModule["createFindInPageState"]>,
    event: { key: string; shiftKey?: boolean },
  ) => { action: "close" | "next" | "prev" | "none"; nextState: ReturnType<BrowserUxModule["createFindInPageState"]> };
  closeFindInPage: (
    state: ReturnType<BrowserUxModule["createFindInPageState"]>,
  ) => ReturnType<BrowserUxModule["createFindInPageState"]>;
  formatFindMatchCounter: (state: ReturnType<BrowserUxModule["createFindInPageState"]>) => string | null;
  BROWSER_ZOOM_LEVELS: readonly number[];
  clampZoomFactor: (factor: number) => number;
  stepZoomFactor: (current: number, direction: "in" | "out" | "reset") => number;
  formatZoomBadge: (factor: number) => string;
  VIEWPORT_PRESETS: ReadonlyArray<{
    id: string;
    width: number;
    height: number;
    mobile: boolean;
  }>;
  resolveViewportPreset: (
    presetId: string | null | undefined,
  ) => { id: string; width: number; height: number; mobile: boolean } | null;
  formatViewportSizeBadge: (preset: { width: number; height: number }) => string;
  normalizeSiteColorScheme: (value: unknown) => "match" | "light" | "dark";
  setSiteColorScheme: (
    map: Record<string, "match" | "light" | "dark">,
    siteOrigin: string,
    scheme: "match" | "light" | "dark",
  ) => Record<string, "match" | "light" | "dark">;
  getSiteColorScheme: (
    map: Record<string, "match" | "light" | "dark">,
    siteOrigin: string,
  ) => "match" | "light" | "dark";
  createBrowserHistoryState: (
    initial?: Array<{ url: string; title: string; visitedAt: number; visitCount: number; faviconUrl?: string | null }>,
  ) => {
    entries: Array<{ url: string; title: string; visitedAt: number; visitCount: number; faviconUrl?: string | null }>;
    lastRemoved: { url: string; title: string; visitedAt: number; visitCount: number; faviconUrl?: string | null } | null;
  };
  recordHistoryVisit: (
    state: ReturnType<BrowserUxModule["createBrowserHistoryState"]>,
    visit: { url: string; title?: string; visitedAt: number; faviconUrl?: string | null },
    maxEntries?: number,
  ) => ReturnType<BrowserUxModule["createBrowserHistoryState"]>;
  searchHistoryEntries: (
    state: ReturnType<BrowserUxModule["createBrowserHistoryState"]>,
    query: string,
  ) => ReturnType<BrowserUxModule["createBrowserHistoryState"]>["entries"];
  groupHistoryEntriesByDay: (
    entries: ReturnType<BrowserUxModule["createBrowserHistoryState"]>["entries"],
    nowMs: number,
    tzOffsetMinutes?: number,
  ) => Array<{
    group: "today" | "yesterday" | "older";
    entries: ReturnType<BrowserUxModule["createBrowserHistoryState"]>["entries"];
  }>;
  removeHistoryEntry: (
    state: ReturnType<BrowserUxModule["createBrowserHistoryState"]>,
    url: string,
  ) => ReturnType<BrowserUxModule["createBrowserHistoryState"]>;
  undoRemoveHistoryEntry: (
    state: ReturnType<BrowserUxModule["createBrowserHistoryState"]>,
  ) => ReturnType<BrowserUxModule["createBrowserHistoryState"]>;
  clearHistoryRange: (
    state: ReturnType<BrowserUxModule["createBrowserHistoryState"]>,
    range: "last-hour" | "today" | "all",
    nowMs: number,
    tzOffsetMinutes?: number,
  ) => ReturnType<BrowserUxModule["createBrowserHistoryState"]>;
  normalizeBrowserAddress: (
    input: string,
    searchEngine?: "bing" | "google" | "baidu" | "duckduckgo",
  ) => { url: string; kind: "navigate" | "search" } | null;
  rankOmniboxSuggestions: (args: {
    query: string;
    openTabs: ReadonlyArray<{ tabId: string; url: string; title: string }>;
    history: ReturnType<BrowserUxModule["createBrowserHistoryState"]>["entries"];
    searchEngine?: "bing" | "google" | "baidu" | "duckduckgo";
    limit?: number;
  }) => Array<{
    kind: "open-tab" | "history" | "navigate" | "search";
    url: string;
    title: string;
    tabId?: string;
    score: number;
  }>;
  DEFAULT_TOOLBAR_OVERFLOW_STAGES: readonly string[];
  TOOLBAR_MIN_ADDRESS_WIDTH: number;
  createToolbarOverflowState: () => {
    level: number;
    measuredWidths: Record<number, number>;
    pendingMeasurement: { level: number; addressWidth: number; overflow: number } | null;
  };
  stepToolbarOverflow: (
    state: ReturnType<BrowserUxModule["createToolbarOverflowState"]>,
    measurement: { addressWidth: number; overflow: number },
    stages?: readonly string[],
  ) => ReturnType<BrowserUxModule["createToolbarOverflowState"]>;
  getCollapsedToolbarStages: (
    state: ReturnType<BrowserUxModule["createToolbarOverflowState"]>,
    stages?: readonly string[],
  ) => Set<string>;
  LOAD_RETRY_BACKOFF_MS: readonly number[];
  classifyBrowserLoadFailure: (input: {
    errorCode?: number;
    errorDescription?: string;
    url?: string;
  }) => {
    kind:
      | "dev-server-not-running"
      | "connection-refused"
      | "dns-not-found"
      | "offline"
      | "timeout"
      | "connection-reset"
      | "certificate-error"
      | "blocked"
      | "guest-crashed"
      | "unknown";
    autoRetryable: boolean;
    canProceedUnsafe: boolean;
    host: string;
  };
  nextLoadRetryDelayMs: (attemptIndex: number) => number;
  matchBrowserShortcut: (
    event: {
      key: string;
      code?: string;
      metaKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      repeat?: boolean;
      isEditableTarget?: boolean;
      hasNonCollapsedSelection?: boolean;
      markupActive?: boolean;
    },
    platform: "darwin" | "win32" | "linux",
  ) => string | null;
}

const moduleCache = new Map<string, unknown>();

async function loadTargetModule<T>(relPath: string): Promise<T> {
  if (moduleCache.has(relPath)) {
    return moduleCache.get(relPath) as T;
  }
  const url = new URL(`../../${relPath}`, import.meta.url);
  assert.ok(
    existsSync(fileURLToPath(url)),
    `Missing required module ${relPath} — implement pure-TS contract documented in tests/bugs/browser-annotations-ux-bugs.md`,
  );
  const mod = (await import(url.href)) as T;
  moduleCache.set(relPath, mod);
  return mod;
}

async function loadAnnotations(): Promise<BrowserAnnotationsModule> {
  const mod = await loadTargetModule<BrowserAnnotationsModule>("apps/desktop/src/lib/browserAnnotations.ts");
  assert.equal(typeof mod.sanitizeElementGrabPayload, "function", "browserAnnotations.ts must export sanitizeElementGrabPayload");
  assert.equal(typeof mod.addPageAnnotation, "function", "browserAnnotations.ts must export addPageAnnotation");
  assert.equal(typeof mod.resolveAnnotationAnchor, "function", "browserAnnotations.ts must export resolveAnnotationAnchor");
  assert.equal(typeof mod.buildAnnotationPinMarkers, "function", "browserAnnotations.ts must export buildAnnotationPinMarkers");
  assert.equal(typeof mod.formatAnnotationsMarkdown, "function", "browserAnnotations.ts must export formatAnnotationsMarkdown");
  assert.equal(typeof mod.formatGrabContext, "function", "browserAnnotations.ts must export formatGrabContext");
  assert.equal(typeof mod.transitionGrabMode, "function", "browserAnnotations.ts must export transitionGrabMode");
  return mod;
}

async function loadBrowserUx(): Promise<BrowserUxModule> {
  const mod = await loadTargetModule<BrowserUxModule>("apps/desktop/src/lib/browserUx.ts");
  assert.equal(typeof mod.createFindInPageState, "function", "browserUx.ts must export createFindInPageState");
  assert.equal(typeof mod.stepZoomFactor, "function", "browserUx.ts must export stepZoomFactor");
  assert.equal(typeof mod.resolveViewportPreset, "function", "browserUx.ts must export resolveViewportPreset");
  assert.equal(typeof mod.recordHistoryVisit, "function", "browserUx.ts must export recordHistoryVisit");
  assert.equal(typeof mod.rankOmniboxSuggestions, "function", "browserUx.ts must export rankOmniboxSuggestions");
  assert.equal(typeof mod.stepToolbarOverflow, "function", "browserUx.ts must export stepToolbarOverflow");
  assert.equal(typeof mod.classifyBrowserLoadFailure, "function", "browserUx.ts must export classifyBrowserLoadFailure");
  assert.equal(typeof mod.matchBrowserShortcut, "function", "browserUx.ts must export matchBrowserShortcut");
  return mod;
}

function makeSamplePayload(overrides?: {
  url?: string;
  tagName?: string;
  selector?: string;
  accessibleName?: string;
  textSnippet?: string;
  selectedText?: string;
  reactComponents?: string;
  sourceFile?: string;
  htmlSnippet?: string;
  isFixed?: boolean;
  rectViewport?: AnnotationRect;
  rectPage?: AnnotationRect;
  scrollX?: number;
  scrollY?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  capturedAt?: string;
  screenshot?: { dataUrl: string; width: number; height: number } | null;
}): ElementGrabPayload {
  const rv = overrides?.rectViewport ?? { x: 200, y: 150, width: 160, height: 40 };
  const sx = overrides?.scrollX ?? 0;
  const sy = overrides?.scrollY ?? 0;
  const rp = overrides?.rectPage ?? { x: rv.x + sx, y: rv.y + sy, width: rv.width, height: rv.height };
  return {
    page: {
      sanitizedUrl: overrides?.url ?? "https://app.example.test/dashboard/settings",
      title: "Settings",
      viewportWidth: overrides?.viewportWidth ?? 1280,
      viewportHeight: overrides?.viewportHeight ?? 800,
      scrollX: sx,
      scrollY: sy,
      capturedAt: overrides?.capturedAt ?? "2026-01-15T10:00:00.000Z",
    },
    target: {
      tagName: overrides?.tagName ?? "button",
      selector: overrides?.selector ?? "#save-btn",
      elementPath: "main > section.form > button#save-btn",
      fullPath: "html > body > div#root > main > section.form > button#save-btn",
      cssClasses: "pk-btn primary",
      textSnippet: overrides?.textSnippet ?? "Save changes",
      selectedText: overrides?.selectedText ?? "",
      htmlSnippet: overrides?.htmlSnippet ?? '<button id="save-btn" class="pk-btn primary">Save changes</button>',
      sourceFile: overrides?.sourceFile ?? "src/views/SettingsForm.tsx:42",
      reactComponents: overrides?.reactComponents ?? "SettingsPage > SaveButton",
      nearbyElements: ["input#display-name", "button#cancel-btn"],
      isFixed: overrides?.isFixed ?? false,
      attributes: {
        id: "save-btn",
        class: "pk-btn primary",
        role: "button",
        "aria-label": "Save profile settings",
      },
      accessibility: {
        role: "button",
        accessibleName: overrides?.accessibleName ?? "Save profile settings",
      },
      rectViewport: rv,
      rectPage: rp,
      computedStyles: {
        display: "flex",
        position: "relative",
        width: "160px",
        height: "40px",
        color: "rgb(255, 255, 255)",
        backgroundColor: "rgb(236, 72, 153)",
        fontSize: "14px",
        margin: "auto",
        lineHeight: "normal",
      },
    },
    nearbyText: ["Display name", "Cancel"],
    ancestorPath: ["main", "section.form", "div.actions"],
    screenshot: overrides?.screenshot ?? null,
  };
}

// ===========================================================================
// SECTION 1: DOM Element-Grab Payload Sanitization & Bounds
// ===========================================================================

describe("1. DOM Element-Grab Payload Sanitization & Bounds (browserAnnotations.ts)", () => {
  test("BUG-BA-001: enforces exact truncation bounds for every extracted DOM text, path, HTML, and array field", async () => {
    const mod = await loadAnnotations();

    assert.equal(mod.ANNOTATION_LIMITS.textSnippetMaxLength, 200);
    assert.equal(mod.ANNOTATION_LIMITS.nearbyTextEntryMaxLength, 200);
    assert.equal(mod.ANNOTATION_LIMITS.nearbyTextMaxEntries, 10);
    assert.equal(mod.ANNOTATION_LIMITS.htmlSnippetMaxLength, 4096);
    assert.equal(mod.ANNOTATION_LIMITS.ancestorPathMaxEntries, 10);
    assert.equal(mod.ANNOTATION_LIMITS.nearbyElementsMaxEntries, 6);
    assert.equal(mod.ANNOTATION_LIMITS.nearbyElementMaxLength, 160);
    assert.equal(mod.ANNOTATION_LIMITS.selectorMaxLength, 700);
    assert.equal(mod.ANNOTATION_LIMITS.pathMaxLength, 900);
    assert.equal(mod.ANNOTATION_LIMITS.cssClassesMaxLength, 500);
    assert.equal(mod.ANNOTATION_LIMITS.selectedTextMaxLength, 500);
    assert.equal(mod.ANNOTATION_LIMITS.sourceFileMaxLength, 500);
    assert.equal(mod.ANNOTATION_LIMITS.reactComponentsMaxLength, 500);

    const oversized = {
      page: {
        sanitizedUrl: "https://app.example.test/projects/1?tab=overview#top",
        title: "Projects",
        viewportWidth: 1440,
        viewportHeight: 900,
        scrollX: Number.NaN,
        scrollY: Number.POSITIVE_INFINITY,
        capturedAt: "2026-01-15T10:00:00.000Z",
      },
      target: {
        tagName: "div",
        selector: `div.${"s".repeat(1200)}`,
        elementPath: `main > ${"p".repeat(1300)}`,
        fullPath: `html > body > ${"f".repeat(1500)}`,
        cssClasses: "cls-".repeat(250),
        textSnippet: "T".repeat(450),
        selectedText: "S".repeat(900),
        htmlSnippet: `<div>${"x".repeat(6000)}</div>`,
        sourceFile: `src/${"dir/".repeat(200)}Widget.tsx:12`,
        reactComponents: "App > ".repeat(160),
        nearbyElements: Array.from({ length: 14 }, (_, i) => `item-${i}-${"e".repeat(220)}`),
        isFixed: false,
        attributes: { id: "card-1" },
        accessibility: { role: "region", accessibleName: "Main panel" },
        rectViewport: { x: 10, y: 20, width: -50, height: Number.NaN },
        rectPage: { x: 10, y: 20, width: 100, height: 40 },
        computedStyles: { display: "block" },
      },
      nearbyText: Array.from({ length: 18 }, (_, i) => `nearby-${i}-${"n".repeat(280)}`),
      ancestorPath: Array.from({ length: 16 }, (_, i) => `div.level-${i}`),
      screenshot: null,
    };

    const sanitized = mod.sanitizeElementGrabPayload(oversized);
    assert.ok(sanitized, "valid oversized payload should sanitize rather than return null");

    assert.equal(sanitized.page.sanitizedUrl, "https://app.example.test/projects/1");
    assert.equal(sanitized.page.scrollX, 0, "NaN scrollX must normalize to 0");
    assert.equal(sanitized.page.scrollY, 0, "Infinity scrollY must normalize to 0");
    assert.equal(sanitized.target.rectViewport.width, 0, "negative width must clamp to >= 0");
    assert.equal(sanitized.target.rectViewport.height, 0, "NaN height must normalize to 0");

    assert.ok(sanitized.target.textSnippet.length <= 200);
    assert.ok(sanitized.target.htmlSnippet.length <= 4096);
    assert.ok(sanitized.target.selector.length <= 700);
    assert.ok(sanitized.target.elementPath.length <= 900);
    assert.ok(sanitized.target.fullPath.length <= 900);
    assert.ok(sanitized.target.cssClasses.length <= 500);
    assert.ok(sanitized.target.selectedText.length <= 500);
    assert.ok(sanitized.target.sourceFile.length <= 500);
    assert.ok(sanitized.target.reactComponents.length <= 500);

    assert.equal(sanitized.nearbyText.length, 10);
    for (const entry of sanitized.nearbyText) {
      assert.ok(entry.length <= 200, `nearbyText entry exceeded 200 chars: ${entry.length}`);
    }
    assert.equal(sanitized.ancestorPath.length, 10);
    assert.equal(sanitized.target.nearbyElements.length, 6);
    for (const el of sanitized.target.nearbyElements) {
      assert.ok(el.length <= 160, `nearbyElement exceeded 160 chars: ${el.length}`);
    }
  });

  test("BUG-BA-002: strips URL query/hash, blocks unsafe schemes, redacts sensitive values, and keeps safe + aria-* attributes", async () => {
    const mod = await loadAnnotations();

    assert.equal(
      mod.sanitizeAnnotationUrl("https://pocket.example.com/auth/cb?access_token=dummy-token-1#frag"),
      "https://pocket.example.com/auth/cb",
    );
    assert.equal(mod.sanitizeAnnotationUrl("http://localhost:5173/app?debug=1#s"), "http://localhost:5173/app");
    assert.equal(mod.sanitizeAnnotationUrl("file:///tmp/preview.html?v=1#sec"), "file:///tmp/preview.html");
    assert.equal(mod.sanitizeAnnotationUrl("about:blank"), "about:blank");
    assert.equal(mod.sanitizeAnnotationUrl("javascript:alert(1)"), "");
    assert.equal(mod.sanitizeAnnotationUrl("data:text/html,<h1>x</h1>"), "");
    assert.equal(mod.sanitizeAnnotationUrl("about:srcdoc"), "");
    assert.equal(mod.sanitizeAnnotationUrl("not a url"), "");

    const raw = makeSamplePayload({
      url: "https://pocket.example.com/profile?session_id=placeholder-sess#billing",
    });
    raw.target.attributes = {
      ID: "account-link",
      class: "nav-link active",
      role: "link",
      HREF: "https://pocket.example.com/orders/9?utm=1#items",
      src: "javascript:void(0)",
      action: "https://pocket.example.com/submit?csrf=placeholder-csrf",
      title: "api_key=placeholder-key-val",
      placeholder: "Enter password=dummy-pass",
      alt: "User avatar",
      "ARIA-LABEL": "Account menu",
      "aria-describedby": "token=fake-token-desc",
      "aria-expanded": "true",
      "aria-controls": "authorization=sample-auth",
      "aria-details": "secret=dummy-secret-val",
      "aria-roledescription": "session_id=test-session-val",
      "aria-description": "oauth_state=dummy-state-1",
      "aria-errormessage": "client_secret=placeholder-cs",
      "aria-keyshortcuts": "x-amz-signature=dummy-sig",
      "data-internal-secret": "must-be-dropped",
      authorization: "Bearer dummy-header-val",
      onclick: "steal()",
    };

    const sanitized = mod.sanitizeElementGrabPayload(raw);
    assert.ok(sanitized);
    const attrs = sanitized.target.attributes;

    // Safe allowlisted & aria-* preserved (normalized to lowercase keys)
    assert.equal(attrs.id, "account-link");
    assert.equal(attrs.class, "nav-link active");
    assert.equal(attrs.role, "link");
    assert.equal(attrs.alt, "User avatar");
    assert.equal(attrs["aria-label"], "Account menu");
    assert.equal(attrs["aria-expanded"], "true");

    // URL attrs stripped of query/hash or dropped if unsafe scheme
    assert.equal(attrs.href, "https://pocket.example.com/orders/9");
    assert.equal(attrs.src, "");

    // Sensitive substrings redacted to "[redacted]"
    assert.equal(attrs.action, "[redacted]");
    assert.equal(attrs.title, "[redacted]");
    assert.equal(attrs.placeholder, "[redacted]");
    assert.equal(attrs["aria-describedby"], "[redacted]");
    assert.equal(attrs["aria-controls"], "[redacted]");
    assert.equal(attrs["aria-details"], "[redacted]");
    assert.equal(attrs["aria-roledescription"], "[redacted]");
    assert.equal(attrs["aria-description"], "[redacted]");
    assert.equal(attrs["aria-errormessage"], "[redacted]");
    assert.equal(attrs["aria-keyshortcuts"], "[redacted]");

    // Non-allowlisted attributes dropped entirely
    assert.equal("data-internal-secret" in attrs, false);
    assert.equal("authorization" in attrs, false);
    assert.equal("onclick" in attrs, false);

    // Rejects invalid / null inputs and oversized screenshots (> 2 MiB)
    assert.equal(mod.sanitizeElementGrabPayload(null), null);
    assert.equal(mod.sanitizeElementGrabPayload({ page: {} }), null);

    const hugeB64 = "A".repeat(Math.ceil((mod.ANNOTATION_LIMITS.screenshotMaxBytes + 4096) * 4 / 3));
    const withHugeShot = makeSamplePayload({
      screenshot: { dataUrl: `data:image/png;base64,${hugeB64}`, width: 100, height: 100 },
    });
    const cleanedShot = mod.sanitizeElementGrabPayload(withHugeShot);
    assert.ok(cleanedShot);
    assert.equal(cleanedShot.screenshot, null, "screenshots exceeding 2 MiB must be stripped");
  });
});

// ===========================================================================
// SECTION 2: Per-Page Annotation Store & Limits
// ===========================================================================

describe("2. Per-Page Annotation Store & Limits (browserAnnotations.ts)", () => {
  test("BUG-BA-003: supports add, edit, delete, clear per browserPageId while enforcing 20/page and 2000-char limits", async () => {
    const mod = await loadAnnotations();
    assert.equal(mod.ANNOTATION_LIMITS.annotationsMaxPerPage, 20);
    assert.equal(mod.ANNOTATION_LIMITS.annotationCommentMaxLength, 2000);
    assert.deepEqual([...mod.ANNOTATION_INTENTS], ["change", "question"]);

    let store = mod.createAnnotationStoreState();
    const basePayload = makeSamplePayload({
      screenshot: { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 100, height: 40 },
    });

    // Whitespace-only comment rejected
    const blankRes = mod.addPageAnnotation(store, {
      id: "ann-blank",
      browserPageId: "page-1",
      comment: "   \n\t  ",
      intent: "change",
      createdAt: "2026-01-15T10:00:00.000Z",
      payload: basePayload,
    });
    assert.equal(blankRes.ok, false);
    assert.equal(blankRes.reason, "empty-comment");
    assert.equal(mod.getPageAnnotations(blankRes.state, "page-1").length, 0);

    // Over-length comment clamped to 2000 chars and stored payload strips screenshot
    const longRes = mod.addPageAnnotation(store, {
      id: "ann-1",
      browserPageId: "page-1",
      comment: "C".repeat(2600),
      intent: "change",
      createdAt: "2026-01-15T10:00:01.000Z",
      payload: basePayload,
      imagePaths: ["/tmp/ref-1.png"],
    });
    assert.equal(longRes.ok, true);
    assert.ok(longRes.annotation);
    assert.equal(longRes.annotation.comment.length, 2000);
    assert.equal(longRes.annotation.payload.screenshot, null, "stored annotations must strip heavy base64 screenshots");
    assert.deepEqual(longRes.annotation.imagePaths, ["/tmp/ref-1.png"]);
    store = longRes.state;

    // Fill page-1 up to exact cap of 20
    for (let i = 2; i <= 20; i += 1) {
      const res = mod.addPageAnnotation(store, {
        id: `ann-${i}`,
        browserPageId: "page-1",
        comment: `Feedback item ${i}`,
        intent: i % 2 === 0 ? "question" : "change",
        createdAt: `2026-01-15T10:00:${String(i).padStart(2, "0")}.000Z`,
        payload: makeSamplePayload({ selector: `#el-${i}` }),
      });
      assert.equal(res.ok, true);
      store = res.state;
    }

    assert.equal(mod.isPageAnnotationLimitReached(store, "page-1"), true);
    assert.equal(mod.isPageAnnotationLimitReached(store, "page-2"), false);

    // 21st annotation on page-1 must be rejected cleanly
    const overflowRes = mod.addPageAnnotation(store, {
      id: "ann-21",
      browserPageId: "page-1",
      comment: "Should be blocked by cap",
      intent: "change",
      createdAt: "2026-01-15T10:01:00.000Z",
      payload: basePayload,
    });
    assert.equal(overflowRes.ok, false);
    assert.equal(overflowRes.reason, "limit-reached");
    assert.equal(mod.getPageAnnotations(overflowRes.state, "page-1").length, 20);

    // Different page-2 remains independent
    const page2Res = mod.addPageAnnotation(store, {
      id: "ann-p2-1",
      browserPageId: "page-2",
      comment: "Page 2 note",
      intent: "question",
      createdAt: "2026-01-15T10:01:05.000Z",
      payload: basePayload,
    });
    assert.equal(page2Res.ok, true);
    store = page2Res.state;
    assert.equal(mod.getPageAnnotations(store, "page-2").length, 1);

    // Delete single item frees a slot; clear removes only target page
    store = mod.deletePageAnnotation(store, "page-1", "ann-2");
    assert.equal(mod.getPageAnnotations(store, "page-1").length, 19);
    assert.equal(mod.isPageAnnotationLimitReached(store, "page-1"), false);

    store = mod.clearPageAnnotations(store, "page-1");
    assert.equal(mod.getPageAnnotations(store, "page-1").length, 0);
    assert.equal(mod.getPageAnnotations(store, "page-2").length, 1, "clearing page-1 must not affect page-2");
  });

  test("BUG-BA-004: preserves/updates image attachments on edit and removes delivered annotations atomically", async () => {
    const mod = await loadAnnotations();
    let store = mod.createAnnotationStoreState();

    for (const [id, imgs] of [
      ["a1", ["/tmp/shot-1.png", "/tmp/shot-2.png"]],
      ["a2", ["/tmp/shot-3.png"]],
      ["a3", []],
    ] as const) {
      const res = mod.addPageAnnotation(store, {
        id,
        browserPageId: "page-x",
        comment: `Initial ${id}`,
        intent: "change",
        createdAt: "2026-01-15T10:00:00.000Z",
        payload: makeSamplePayload({ selector: `#${id}` }),
        imagePaths: [...imgs],
      });
      assert.equal(res.ok, true);
      store = res.state;
    }

    // Editing comment & intent without passing imagePaths MUST preserve existing images
    store = mod.updatePageAnnotation(store, "page-x", "a1", {
      comment: "Updated a1 copy",
      intent: "question",
    });
    let a1 = mod.getPageAnnotations(store, "page-x").find((a) => a.id === "a1");
    assert.ok(a1);
    assert.equal(a1.comment, "Updated a1 copy");
    assert.equal(a1.intent, "question");
    assert.deepEqual(a1.imagePaths, ["/tmp/shot-1.png", "/tmp/shot-2.png"]);

    // Explicitly removing one image & attaching another updates imagePaths
    const beforeEditSnapshot = mod.getPageAnnotations(store, "page-x");
    store = mod.updatePageAnnotation(store, "page-x", "a1", {
      imagePaths: ["/tmp/shot-2.png", "/tmp/shot-4.png"],
    });
    assert.deepEqual(
      beforeEditSnapshot.find((a) => a.id === "a1")?.imagePaths,
      ["/tmp/shot-1.png", "/tmp/shot-2.png"],
      "store updates must be immutable",
    );
    a1 = mod.getPageAnnotations(store, "page-x").find((a) => a.id === "a1");
    assert.deepEqual(a1?.imagePaths, ["/tmp/shot-2.png", "/tmp/shot-4.png"]);

    // Whitespace-only edited comment is ignored; over-length edited comment clamps to 2000
    store = mod.updatePageAnnotation(store, "page-x", "a1", { comment: "   " });
    assert.equal(mod.getPageAnnotations(store, "page-x").find((a) => a.id === "a1")?.comment, "Updated a1 copy");
    store = mod.updatePageAnnotation(store, "page-x", "a1", { comment: "E".repeat(2500) });
    assert.equal(mod.getPageAnnotations(store, "page-x").find((a) => a.id === "a1")?.comment.length, 2000);

    // Updating non-existent ID is a safe no-op
    const unchanged = mod.updatePageAnnotation(store, "page-x", "does-not-exist", { comment: "noop" });
    assert.equal(mod.getPageAnnotations(unchanged, "page-x").length, 3);

    // Atomic delivery removal: removes delivered snapshot [a1, a2] while preserving concurrent a3
    store = mod.removeDeliveredAnnotations(store, "page-x", ["a1", "a2"]);
    assert.deepEqual(
      mod.getPageAnnotations(store, "page-x").map((a) => a.id),
      ["a3"],
    );
  });
});

// ===========================================================================
// SECTION 3: Viewport / Scroll / DPR / Zoom Anchoring & Bridge Messages
// ===========================================================================

describe("3. Viewport, Scroll, DPR/Zoom Anchoring & Bridge Parsing (browserAnnotations.ts)", () => {
  test("BUG-BA-005: resolves best popover side (bottom/top/right/left), clamps 12px margins, and scales across container/viewport ratio", async () => {
    const mod = await loadAnnotations();

    const containerRect: AnnotationRect = { x: 100, y: 50, width: 1000, height: 700 };
    const webviewRect: AnnotationRect = { x: 100, y: 90, width: 1000, height: 660 };

    // Room below -> picks "bottom"
    const topEl = makeSamplePayload({
      rectViewport: { x: 400, y: 80, width: 120, height: 40 },
      viewportWidth: 1000,
    });
    const bottomAnchor = mod.resolveAnnotationAnchor({
      payload: topEl,
      containerRect,
      webviewRect,
      viewport: { scrollX: 0, scrollY: 0, version: 0 },
      popoverHeight: 240,
    });
    assert.equal(bottomAnchor.side, "bottom");
    assert.equal(bottomAnchor.x, 460); // 400 + 120/2
    assert.equal(bottomAnchor.y, 160); // (90 - 50) + 80 + 40

    // Near bottom edge -> flips to "top"
    const bottomEl = makeSamplePayload({
      rectViewport: { x: 400, y: 580, width: 120, height: 40 },
      viewportWidth: 1000,
    });
    const topAnchor = mod.resolveAnnotationAnchor({
      payload: bottomEl,
      containerRect,
      webviewRect,
      viewport: { scrollX: 0, scrollY: 0, version: 0 },
      popoverHeight: 240,
    });
    assert.equal(topAnchor.side, "top");

    // Tall element filling vertical space on left -> picks "right"
    const leftTallEl = makeSamplePayload({
      rectViewport: { x: 20, y: 40, width: 180, height: 560 },
      viewportWidth: 1000,
    });
    const rightAnchor = mod.resolveAnnotationAnchor({
      payload: leftTallEl,
      containerRect,
      webviewRect,
      viewport: { scrollX: 0, scrollY: 0, version: 0 },
      popoverHeight: 240,
    });
    assert.equal(rightAnchor.side, "right");

    // Tall element on right -> picks "left"
    const rightTallEl = makeSamplePayload({
      rectViewport: { x: 800, y: 40, width: 180, height: 560 },
      viewportWidth: 1000,
    });
    const leftAnchor = mod.resolveAnnotationAnchor({
      payload: rightTallEl,
      containerRect,
      webviewRect,
      viewport: { scrollX: 0, scrollY: 0, version: 0 },
      popoverHeight: 240,
    });
    assert.equal(leftAnchor.side, "left");

    // Container/viewport zoom ratio scaling (webview 500px wide displaying 1000px viewport => 0.5x)
    const scaledAnchor = mod.resolveAnnotationAnchor({
      payload: makeSamplePayload({
        rectViewport: { x: 400, y: 100, width: 200, height: 60 },
        viewportWidth: 1000,
      }),
      containerRect: { x: 0, y: 0, width: 500, height: 600 },
      webviewRect: { x: 0, y: 0, width: 500, height: 600 },
      viewport: { scrollX: 0, scrollY: 0, viewportWidth: 1000, version: 1 },
      popoverHeight: 200,
    });
    assert.equal(scaledAnchor.side, "bottom");
    assert.equal(scaledAnchor.x, 250); // (400 + 100) * 0.5
    assert.equal(scaledAnchor.y, 80); // (100 + 60) * 0.5

    // Seeded fuzz across 80 geometries: anchor ALWAYS clamped inside [12, width - 12] x [12, height - 12]
    const rng = createSeededRng(0x5eed1234);
    for (let i = 0; i < 80; i += 1) {
      const cw = 200 + Math.floor(rng() * 1400);
      const ch = 160 + Math.floor(rng() * 900);
      const rx = -300 + rng() * (cw + 600);
      const ry = -300 + rng() * (ch + 600);
      const rw = 10 + rng() * 400;
      const rh = 10 + rng() * 400;
      const anchor = mod.resolveAnnotationAnchor({
        payload: makeSamplePayload({
          rectViewport: { x: rx, y: ry, width: rw, height: rh },
          viewportWidth: 640 + Math.floor(rng() * 1280),
        }),
        containerRect: { x: 0, y: 0, width: cw, height: ch },
        webviewRect: { x: 0, y: 38, width: cw, height: ch - 38 },
        viewport: { scrollX: Math.floor(rng() * 500), scrollY: Math.floor(rng() * 1200), version: 1 },
      });
      assert.ok(anchor.x >= 12 && anchor.x <= cw - 12, `x=${anchor.x} out of [12, ${cw - 12}]`);
      assert.ok(anchor.y >= 12 && anchor.y <= ch - 12, `y=${anchor.y} out of [12, ${ch - 12}]`);
      assert.ok(["bottom", "top", "right", "left"].includes(anchor.side));
    }
  });

  test("BUG-BA-006: tracks isFixed vs scrolled rectPage vs live target rect and rejects malformed or wrong-token viewport messages", async () => {
    const mod = await loadAnnotations();

    // Scrollable element shifts with scrollX/scrollY once viewport updates (version > 0)
    const flowPayload = makeSamplePayload({
      isFixed: false,
      rectViewport: { x: 100, y: 200, width: 80, height: 30 },
      rectPage: { x: 100, y: 500, width: 80, height: 30 },
      scrollX: 0,
      scrollY: 300,
    });
    assert.deepEqual(
      mod.resolveTargetViewportRect(flowPayload, { scrollX: 20, scrollY: 420, version: 1 }),
      { x: 80, y: 80, width: 80, height: 30 },
    );

    // Fixed element ignores page scroll
    const fixedPayload = makeSamplePayload({
      isFixed: true,
      rectViewport: { x: 16, y: 12, width: 120, height: 36 },
      rectPage: { x: 16, y: 912, width: 120, height: 36 },
      scrollY: 900,
    });
    assert.deepEqual(
      mod.resolveTargetViewportRect(fixedPayload, { scrollX: 50, scrollY: 1400, version: 2 }),
      { x: 16, y: 12, width: 120, height: 36 },
    );

    // Live tracked target rect supersedes static math
    const liveRect = { x: 310, y: 45, width: 92, height: 34 };
    assert.deepEqual(
      mod.resolveTargetViewportRect(flowPayload, { scrollX: 0, scrollY: 0, target: liveRect, version: 3 }),
      liveRect,
    );

    // Token validation & viewport bridge parsing
    const validToken = "bridge_token_0123456789abcdef";
    assert.equal(mod.isValidViewportBridgeToken(validToken), true);
    assert.equal(mod.isValidViewportBridgeToken("short"), false);
    assert.equal(mod.isValidViewportBridgeToken("bad token with spaces!"), false);

    const goodMsg = `${mod.ANNOTATION_VIEWPORT_BRIDGE_PREFIX}${validToken}:${JSON.stringify({
      scrollX: 12,
      scrollY: 240,
      viewportWidth: 1280,
      target: { x: 50, y: 60, width: 100, height: 30 },
    })}`;
    const parsed = mod.parseAnnotationViewportMessage(goodMsg, validToken);
    assert.deepEqual(parsed, {
      scrollX: 12,
      scrollY: 240,
      viewportWidth: 1280,
      target: { x: 50, y: 60, width: 100, height: 30 },
    });

    // Wrong token, wrong prefix, malformed JSON, negative rect dimensions rejected
    assert.equal(mod.parseAnnotationViewportMessage(goodMsg, "other_token_0123456789abcdef"), null);
    assert.equal(mod.parseAnnotationViewportMessage("unrelated console log", validToken), null);
    assert.equal(
      mod.parseAnnotationViewportMessage(`${mod.ANNOTATION_VIEWPORT_BRIDGE_PREFIX}${validToken}:{bad-json`, validToken),
      null,
    );
    const badRectMsg = `${mod.ANNOTATION_VIEWPORT_BRIDGE_PREFIX}${validToken}:${JSON.stringify({
      scrollX: 0,
      scrollY: 0,
      target: { x: 10, y: 10, width: -5, height: 20 },
    })}`;
    const parsedBadRect = mod.parseAnnotationViewportMessage(badRectMsg, validToken);
    assert.ok(parsedBadRect);
    assert.equal(parsedBadRect.target, undefined, "invalid negative-width target rect must be ignored");

    // Version merge deduplicates identical states to avoid render loops
    const v0 = { scrollX: 12, scrollY: 240, viewportWidth: 1280, version: 0 };
    const v1 = mod.mergeOverlayViewportState(v0, { scrollX: 12, scrollY: 240, viewportWidth: 1280 });
    assert.equal(v1.version, 1);
    const v1Again = mod.mergeOverlayViewportState(v1, { scrollX: 12, scrollY: 240, viewportWidth: 1280 });
    assert.equal(v1Again, v1, "identical viewport snapshot should preserve reference");
  });
});

// ===========================================================================
// SECTION 4: Numbered Pin Marker Sync
// ===========================================================================

describe("4. Numbered Pin Marker Sync (browserAnnotations.ts)", () => {
  test("BUG-BA-007: filters markers by URL ignoring query/hash, caps <= 50, maps 0..N-1 -> 1..N, and tears down on navigation/close", async () => {
    const mod = await loadAnnotations();

    assert.equal(
      mod.urlsMatchIgnoringQueryAndHash(
        "https://app.example.test/items/42?sort=asc#details",
        "https://app.example.test/items/42?sort=desc#reviews",
      ),
      true,
    );
    assert.equal(
      mod.urlsMatchIgnoringQueryAndHash("https://app.example.test/items/42", "https://app.example.test/items/43"),
      false,
    );

    const annotations: BrowserAnnotation[] = [];
    for (let i = 0; i < 55; i += 1) {
      annotations.push({
        id: `m-${i}`,
        browserPageId: "page-1",
        comment: `Pin ${i + 1}`,
        intent: "change",
        createdAt: "2026-01-15T10:00:00.000Z",
        payload: makeSamplePayload({
          url: i === 2 ? "https://app.example.test/other" : "https://app.example.test/board",
          isFixed: i === 0,
          rectViewport: { x: 10 + i, y: 20 + i, width: 40, height: 20 },
        }),
        imagePaths: [],
      });
    }

    const markers = mod.buildAnnotationPinMarkers(annotations, "https://app.example.test/board?filter=mine#top");
    assert.equal(markers.length, 50, "pin markers must be capped at 50 per page");
    assert.equal(markers.some((m) => m.id === "m-2"), false, "annotations from other URLs must be excluded");
    assert.equal(markers[0]!.index, 0);
    assert.equal(markers[0]!.badge, 1);
    assert.equal(markers[0]!.isFixed, true);
    assert.equal(markers[49]!.index, 49);
    assert.equal(markers[49]!.badge, 50);

    const token = "marker_bridge_token_1234567890";
    // Active page with markers enables bridge
    const activeBridge = mod.buildAnnotationMarkerBridgePayload({
      annotations: annotations.slice(0, 3),
      currentDocumentUrl: "https://app.example.test/board",
      pendingPayload: null,
      surfaceActive: true,
      token,
    });
    assert.equal(activeBridge.enabled, true);
    assert.equal(activeBridge.emitViewport, false);
    assert.equal(activeBridge.markers.length, 2);

    // Navigation to unmatched URL or close (null) disables overlay & clears markers cleanly
    const navigatedAway = mod.buildAnnotationMarkerBridgePayload({
      annotations: annotations.slice(0, 3),
      currentDocumentUrl: "https://app.example.test/unrelated",
      pendingPayload: null,
      surfaceActive: true,
      token,
    });
    assert.equal(navigatedAway.enabled, false);
    assert.deepEqual(navigatedAway.markers, []);

    const closed = mod.buildAnnotationMarkerBridgePayload({
      annotations: annotations.slice(0, 3),
      currentDocumentUrl: null,
      pendingPayload: null,
      surfaceActive: false,
      token,
    });
    assert.equal(closed.enabled, false);
    assert.deepEqual(closed.markers, []);

    // Pending annotation popover with 0 saved markers still enables viewport emission
    const pendingPayload = makeSamplePayload({ capturedAt: "2026-01-15T12:34:56.000Z" });
    const pendingBridge = mod.buildAnnotationMarkerBridgePayload({
      annotations: [],
      currentDocumentUrl: "https://app.example.test/empty",
      pendingPayload,
      surfaceActive: true,
      token,
    });
    assert.equal(pendingBridge.enabled, true);
    assert.equal(pendingBridge.emitViewport, true);
    assert.equal(pendingBridge.selectionId, "2026-01-15T12:34:56.000Z");
    assert.deepEqual(pendingBridge.markers, []);
  });
});

// ===========================================================================
// SECTION 5: Markdown & Grab Context Serializers + Grab Mode Transitions
// ===========================================================================

describe("5. Markdown, Grab Context Serializers & Mode Transitions (browserAnnotations.ts)", () => {
  test("BUG-BA-008: formats compact vs diagnostic Markdown, groups multi-page annotations, and safely escapes backticks in HTML/selectors", async () => {
    const mod = await loadAnnotations();

    assert.equal(mod.formatAnnotationsMarkdown([]), "");

    const ann1: BrowserAnnotation = {
      id: "a1",
      browserPageId: "tab-7",
      comment: "Align button   with   header",
      intent: "change",
      createdAt: "2026-01-15T10:00:00.000Z",
      payload: makeSamplePayload({
        url: "https://app.example.test/billing",
        selector: "button[data-code=`triple```]",
        htmlSnippet: "<pre>```ts\nconst x = 1;\n```</pre>",
        selectedText: "Upgrade plan",
      }),
      imagePaths: ["/tmp/mockup-a.png"],
    };

    // Compact mode (includeDiagnostics: false)
    const compact = mod.formatAnnotationsMarkdown([ann1], { includeDiagnostics: false });
    assert.match(compact, /^## Design Feedback: \/billing/m);
    assert.match(compact, /\*\*URL:\*\* https:\/\/app\.example\.test\/billing/);
    assert.match(compact, /### 1\. SettingsPage > SaveButton button "Save profile settings"/);
    assert.match(compact, /\*\*Intent:\*\* change/);
    assert.match(compact, /\*\*Selector:\*\* ````button\[data-code=`triple```\]````/);
    assert.match(compact, /\*\*Source:\*\* src\/views\/SettingsForm\.tsx:42/);
    assert.match(compact, /\*\*Selected text:\*\* "Upgrade plan"/);
    assert.match(compact, /\*\*Feedback:\*\* Align button with header/);
    assert.match(compact, /\*\*Images \(open these files\):\*\*/);
    assert.doesNotMatch(compact, /\*\*Computed styles:\*\*/);
    assert.doesNotMatch(compact, /\*\*HTML:\*\*/);

    // Diagnostics mode (includeDiagnostics: true) with safe backtick fence escaping
    const detailed = mod.formatAnnotationsMarkdown([ann1], { includeDiagnostics: true });
    assert.match(detailed, /\*\*Browser tab id:\*\* tab-7/);
    assert.match(detailed, /\*\*Viewport:\*\* 1280x800/);
    assert.match(detailed, /\*\*Bounds:\*\* x=200, y=150, 160x40/);
    assert.match(detailed, /\*\*Computed styles:\*\*/);
    assert.match(detailed, /- display: flex/);
    assert.doesNotMatch(detailed, /- margin: auto/, "default 'auto' styles should be omitted");
    assert.doesNotMatch(detailed, /- line-height: normal/, "default 'normal' styles should be omitted");
    // HTML contains ``` so fence must use >= 4 backticks to prevent premature fence close
    assert.match(detailed, /````html\n<pre>```ts\nconst x = 1;\n```<\/pre>\n````/);

    // Multi-page grouping keeps global sequential numbering
    const ann2: BrowserAnnotation = {
      id: "a2",
      browserPageId: "tab-7",
      comment: "Clarify empty state copy",
      intent: "question",
      createdAt: "2026-01-15T10:01:00.000Z",
      payload: makeSamplePayload({
        url: "https://app.example.test/invoices",
        accessibleName: "Invoice table",
      }),
      imagePaths: [],
    };
    const multi = mod.formatAnnotationsMarkdown([ann1, ann2], { includeDiagnostics: false });
    assert.match(multi, /^## Design Feedback across pages/m);
    assert.match(multi, /## Design Feedback: \/billing/);
    assert.match(multi, /## Design Feedback: \/invoices/);
    assert.match(multi, /### 1\./);
    assert.match(multi, /### 2\./);
  });

  test("BUG-BA-009: formats plain-text Grab context and handles copy vs annotate transitions and C/S/Escape shortcuts", async () => {
    const mod = await loadAnnotations();

    const payload = makeSamplePayload({
      url: "https://app.example.test/editor",
      screenshot: { dataUrl: "data:image/png;base64,iVBORw0KGgo=", width: 160, height: 40 },
    });

    const grabText = mod.formatGrabContext(payload);
    assert.match(grabText, /^Attached browser context from https:\/\/app\.example\.test\/editor/m);
    assert.match(grabText, /Selected element:\nbutton/);
    assert.match(grabText, /Accessible name: "Save profile settings"/);
    assert.match(grabText, /Role: button/);
    assert.match(grabText, /Selector: #save-btn/);
    assert.match(grabText, /Dimensions: 160x40/);
    assert.match(grabText, /Ancestor path: main > section\.form > div\.actions/);
    assert.match(grabText, /Full DOM path: html > body > div#root > main > section\.form > button#save-btn/);

    // Copy mode flow: arm -> left click copies context -> S copies screenshot -> Escape disarms
    let st = mod.createGrabModeState();
    assert.equal(st.status, "idle");

    let tr = mod.transitionGrabMode(st, { type: "toggle", intent: "copy" });
    st = tr.state;
    assert.equal(st.status, "armed");
    assert.equal(st.intent, "copy");

    tr = mod.transitionGrabMode(st, { type: "picked", payload, viaContextMenu: false });
    st = tr.state;
    assert.equal(st.status, "confirming");
    assert.equal(tr.effect, "copy-context");

    tr = mod.transitionGrabMode(st, { type: "shortcut", key: "s" });
    assert.equal(tr.effect, "copy-screenshot");
    assert.equal(tr.effectPayload, payload);

    // Right-click opens context menu instead of auto-copy
    const armedCopy = mod.transitionGrabMode(mod.createGrabModeState(), { type: "toggle", intent: "copy" }).state;
    const rc = mod.transitionGrabMode(armedCopy, { type: "picked", payload, viaContextMenu: true });
    assert.equal(rc.state.contextMenuOpen, true);
    assert.equal(rc.effect, "open-context-menu");

    // Hover + C directly copies hovered payload without prior click
    const hoverCopy = mod.transitionGrabMode(armedCopy, { type: "shortcut", key: "c", hoveredPayload: payload });
    assert.equal(hoverCopy.effect, "copy-context");
    assert.equal(hoverCopy.effectPayload, payload);

    // Annotate mode flow: click opens popover; C/S shortcuts do NOT fire in annotate mode; Escape closes popover then re-arms
    let annState = mod.transitionGrabMode(armedCopy, { type: "toggle", intent: "annotate" }).state;
    assert.equal(annState.status, "armed");
    assert.equal(annState.intent, "annotate");

    const pickedAnn = mod.transitionGrabMode(annState, { type: "picked", payload });
    annState = pickedAnn.state;
    assert.equal(pickedAnn.effect, "open-annotation-popover");
    assert.equal(annState.pendingAnnotation, payload);

    const ignoredC = mod.transitionGrabMode(annState, { type: "shortcut", key: "c" });
    assert.equal(ignoredC.effect, "none", "C shortcut must not trigger grab copy in annotate mode");
    const ignoredS = mod.transitionGrabMode(annState, { type: "shortcut", key: "s" });
    assert.equal(ignoredS.effect, "none", "S shortcut must not trigger grab screenshot in annotate mode");

    // First Escape cancels pending annotation popover and re-arms; second Escape disarms to idle
    const esc1 = mod.transitionGrabMode(annState, { type: "shortcut", key: "Escape" });
    assert.equal(esc1.state.pendingAnnotation, null);
    assert.equal(esc1.state.status, "armed");
    const esc2 = mod.transitionGrabMode(esc1.state, { type: "shortcut", key: "Escape" });
    assert.equal(esc2.state.status, "idle");
    assert.equal(esc2.effect, "disarm");

    // Committing an annotation clears pendingAnnotation and re-arms for multi-annotation workflow
    const committed = mod.transitionGrabMode(annState, { type: "commit-annotation" });
    assert.equal(committed.state.status, "armed");
    assert.equal(committed.state.pendingAnnotation, null);

    // Toggling the already-active intent disarms cleanly
    const disarmed = mod.transitionGrabMode(armedCopy, { type: "toggle", intent: "copy" });
    assert.equal(disarmed.state.status, "idle");
    assert.equal(disarmed.effect, "disarm");
  });
});

// ===========================================================================
// SECTION 6: Browser UX Parity (browserUx.ts)
// ===========================================================================

describe("6. Browser UX Parity (browserUx.ts)", () => {
  test("BUG-BUX-001: Find-in-page handles debounce, match counters, stale requestId filtering, and Enter/Shift+Enter/Escape", async () => {
    const ux = await loadBrowserUx();
    assert.equal(ux.FIND_IN_PAGE_DEBOUNCE_MS, 200);

    let st = ux.createFindInPageState(1);
    st = ux.openFindInPage(st);
    assert.equal(st.open, true);
    assert.equal(ux.formatFindMatchCounter(st), null);

    st = ux.setFindQuery(st, "button");
    st = ux.commitDebouncedFindQuery(st, 101);
    assert.equal(st.debouncedQuery, "button");
    assert.equal(st.pendingRequestId, 101);

    // Stale requestId or mismatched guestGeneration must be ignored
    const afterStale = ux.applyFindInPageResult(st, { requestId: 99, activeMatch: 1, totalMatches: 5, guestGeneration: 1 });
    assert.equal(afterStale.hasResult, false);
    const afterWrongGen = ux.applyFindInPageResult(st, { requestId: 101, activeMatch: 1, totalMatches: 5, guestGeneration: 2 });
    assert.equal(afterWrongGen.hasResult, false);

    // Matching requestId updates counter
    st = ux.applyFindInPageResult(st, { requestId: 101, activeMatch: 2, totalMatches: 7, guestGeneration: 1 });
    assert.equal(ux.formatFindMatchCounter(st), "2 of 7");

    // Zero matches displays "No matches"
    st = ux.setFindQuery(st, "zzzz");
    st = ux.commitDebouncedFindQuery(st, 102);
    st = ux.applyFindInPageResult(st, { requestId: 102, activeMatch: 0, totalMatches: 0, guestGeneration: 1 });
    assert.equal(ux.formatFindMatchCounter(st), "No matches");

    // Clearing query resets match counts; Enter on empty query is a no-op
    const cleared = ux.setFindQuery(st, "");
    assert.equal(cleared.hasResult, false);
    assert.equal(cleared.totalMatches, 0);
    assert.equal(ux.handleFindKeyAction(cleared, { key: "Enter" }).action, "none");

    // Enter -> next, Shift+Enter -> prev, Escape -> close & clear
    assert.equal(ux.handleFindKeyAction(st, { key: "Enter" }).action, "next");
    assert.equal(ux.handleFindKeyAction(st, { key: "Enter", shiftKey: true }).action, "prev");
    const esc = ux.handleFindKeyAction(st, { key: "Escape" });
    assert.equal(esc.action, "close");
    assert.equal(esc.nextState.open, false);
    assert.equal(esc.nextState.totalMatches, 0);
    assert.equal(esc.nextState.pendingRequestId, null);
  });

  test("BUG-BUX-002: Zoom levels clamp [25%, 500%], step monotonically, reset cleanly, and format badge percentages", async () => {
    const ux = await loadBrowserUx();

    assert.equal(ux.clampZoomFactor(Number.NaN), 1);
    assert.equal(ux.clampZoomFactor(0.05), 0.25);
    assert.equal(ux.clampZoomFactor(9), 5);

    const up1 = ux.stepZoomFactor(1, "in");
    const up2 = ux.stepZoomFactor(up1, "in");
    assert.ok(up1 > 1 && up2 > up1);
    assert.equal(ux.stepZoomFactor(5, "in"), 5);

    const down1 = ux.stepZoomFactor(1, "out");
    assert.ok(down1 < 1);
    assert.equal(ux.stepZoomFactor(0.25, "out"), 0.25);
    assert.equal(ux.stepZoomFactor(1.75, "reset"), 1);

    assert.equal(ux.formatZoomBadge(1), "100%");
    assert.equal(ux.formatZoomBadge(1.25), "125%");
    assert.equal(ux.formatZoomBadge(0.67), "67%");
  });

  test("BUG-BUX-003: Viewport presets match exact dimensions (mobile-s..desktop + default) and per-site color scheme handles match/light/dark", async () => {
    const ux = await loadBrowserUx();

    const expected: Array<[string, number, number, boolean]> = [
      ["mobile-s", 320, 568, true],
      ["mobile-m", 375, 667, true],
      ["mobile-l", 425, 812, true],
      ["tablet", 768, 1024, true],
      ["laptop", 1024, 768, false],
      ["laptop-l", 1440, 900, false],
      ["desktop", 1920, 1080, false],
    ];
    assert.equal(ux.VIEWPORT_PRESETS.length, expected.length);
    for (const [id, w, h, mobile] of expected) {
      const p = ux.resolveViewportPreset(id);
      assert.deepEqual(p, { id, width: w, height: h, mobile });
      assert.equal(ux.formatViewportSizeBadge(p!), `${w} × ${h}`);
    }
    assert.equal(ux.resolveViewportPreset("default"), null);
    assert.equal(ux.resolveViewportPreset(null), null);
    assert.equal(ux.resolveViewportPreset("unknown-preset"), null);

    // Per-site color scheme
    assert.equal(ux.normalizeSiteColorScheme("dark"), "dark");
    assert.equal(ux.normalizeSiteColorScheme("light"), "light");
    assert.equal(ux.normalizeSiteColorScheme("system"), "match");
    assert.equal(ux.normalizeSiteColorScheme(null), "match");

    let schemes: Record<string, "match" | "light" | "dark"> = {};
    schemes = ux.setSiteColorScheme(schemes, "https://app.example.test", "dark");
    assert.equal(ux.getSiteColorScheme(schemes, "https://app.example.test"), "dark");
    assert.equal(ux.getSiteColorScheme(schemes, "https://other.example.test"), "match");
    schemes = ux.setSiteColorScheme(schemes, "https://app.example.test", "match");
    assert.equal(ux.getSiteColorScheme(schemes, "https://app.example.test"), "match");
    assert.equal("https://app.example.test" in schemes, false, "setting 'match' should delete explicit override entry");
  });

  test("BUG-BUX-004: History store deduplicates, searches, groups Today/Yesterday/Older, supports remove+undo, and clears by time range", async () => {
    const ux = await loadBrowserUx();

    // Deterministic UTC anchor: 2026-06-10T15:00:00.000Z
    const now = Date.UTC(2026, 5, 10, 15, 0, 0);
    const twentyMinAgo = now - 20 * 60 * 1000;
    const threeHoursAgo = now - 3 * 60 * 60 * 1000;
    const yesterday = Date.UTC(2026, 5, 9, 18, 30, 0);
    const lastWeek = Date.UTC(2026, 5, 3, 12, 0, 0);

    let hist = ux.createBrowserHistoryState();
    // about:blank ignored
    hist = ux.recordHistoryVisit(hist, { url: "about:blank", title: "Blank", visitedAt: now });
    assert.equal(hist.entries.length, 0);

    hist = ux.recordHistoryVisit(hist, { url: "https://docs.example.test/start", title: "Docs", visitedAt: lastWeek });
    hist = ux.recordHistoryVisit(hist, { url: "https://app.example.test/pr/1", title: "PR #1", visitedAt: yesterday });
    hist = ux.recordHistoryVisit(hist, { url: "https://app.example.test/home", title: "Home", visitedAt: threeHoursAgo });
    hist = ux.recordHistoryVisit(hist, { url: "https://app.example.test/home", title: "Home Updated", visitedAt: twentyMinAgo });

    // Dedup incremented visitCount and moved entry to front
    assert.equal(hist.entries.length, 3);
    assert.equal(hist.entries[0]!.url, "https://app.example.test/home");
    assert.equal(hist.entries[0]!.title, "Home Updated");
    assert.equal(hist.entries[0]!.visitCount, 2);

    // Search filters by title & url case-insensitively
    assert.deepEqual(
      ux.searchHistoryEntries(hist, "docs").map((e) => e.url),
      ["https://docs.example.test/start"],
    );

    // Day grouping (UTC offset 0)
    const groups = ux.groupHistoryEntriesByDay(hist.entries, now, 0);
    assert.deepEqual(
      groups.map((g) => [g.group, g.entries.length]),
      [
        ["today", 1],
        ["yesterday", 1],
        ["older", 1],
      ],
    );

    // Remove + Undo restores removed entry in chronological order
    hist = ux.removeHistoryEntry(hist, "https://app.example.test/pr/1");
    assert.equal(hist.entries.length, 2);
    assert.equal(hist.lastRemoved?.url, "https://app.example.test/pr/1");
    hist = ux.undoRemoveHistoryEntry(hist);
    assert.equal(hist.entries.length, 3);
    assert.equal(hist.lastRemoved, null);
    assert.equal(hist.entries[1]!.url, "https://app.example.test/pr/1");

    // Time-range clears: last-hour -> today -> all
    const withEarlierToday = ux.recordHistoryVisit(hist, {
      url: "https://app.example.test/morning",
      title: "Morning",
      visitedAt: threeHoursAgo,
    });
    const afterHour = ux.clearHistoryRange(withEarlierToday, "last-hour", now, 0);
    assert.equal(afterHour.entries.some((e) => e.url === "https://app.example.test/home"), false);
    assert.equal(afterHour.entries.some((e) => e.url === "https://app.example.test/morning"), true);

    const afterToday = ux.clearHistoryRange(withEarlierToday, "today", now, 0);
    assert.equal(afterToday.entries.some((e) => e.url === "https://app.example.test/morning"), false);
    assert.equal(afterToday.entries.some((e) => e.url === "https://app.example.test/pr/1"), true);

    const afterAll = ux.clearHistoryRange(withEarlierToday, "all", now, 0);
    assert.equal(afterAll.entries.length, 0);
  });

  test("BUG-BUX-005: Omnibox normalizes URLs/searches safely and ranks open tabs above history without duplicates", async () => {
    const ux = await loadBrowserUx();

    assert.equal(ux.normalizeBrowserAddress("   "), null);
    assert.deepEqual(ux.normalizeBrowserAddress("localhost:5173/dev"), {
      url: "http://localhost:5173/dev",
      kind: "navigate",
    });
    assert.deepEqual(ux.normalizeBrowserAddress("pocket.example.com"), {
      url: "https://pocket.example.com/",
      kind: "navigate",
    });
    const searchRes = ux.normalizeBrowserAddress("rust async runtime", "google");
    assert.equal(searchRes?.kind, "search");
    assert.match(searchRes?.url ?? "", /^https:\/\/www\.google\.com\/search\?q=/);

    // Unsafe schemes never become navigate targets
    const jsAttempt = ux.normalizeBrowserAddress("javascript:alert(1)", "bing");
    assert.notEqual(jsAttempt?.kind, "navigate");
    assert.doesNotMatch(jsAttempt?.url ?? "", /^javascript:/i);

    const suggestions = ux.rankOmniboxSuggestions({
      query: "app.example.test",
      openTabs: [{ tabId: "t-1", url: "https://app.example.test/dashboard", title: "Dashboard" }],
      history: [
        { url: "https://app.example.test/dashboard", title: "Dashboard", visitedAt: 2000, visitCount: 5 },
        { url: "https://app.example.test/settings", title: "Settings", visitedAt: 3000, visitCount: 1 },
        { url: "https://unrelated.example.org/", title: "Other", visitedAt: 4000, visitCount: 9 },
      ],
    });

    assert.ok(suggestions.length >= 2);
    // Open tab ranked before duplicate history entry and deduplicated
    assert.equal(suggestions[0]!.kind, "open-tab");
    assert.equal(suggestions[0]!.tabId, "t-1");
    assert.equal(
      suggestions.filter((s) => s.url === "https://app.example.test/dashboard").length,
      1,
      "duplicate open-tab/history URL must appear once",
    );
    assert.equal(suggestions.some((s) => s.url === "https://app.example.test/settings"), true);
    assert.equal(suggestions.some((s) => s.url === "https://unrelated.example.org/"), false);
  });

  test("BUG-BUX-006: Responsive toolbar overflow collapses when narrow and applies hysteresis to prevent restore oscillation", async () => {
    const ux = await loadBrowserUx();
    assert.equal(ux.TOOLBAR_MIN_ADDRESS_WIDTH, 120);
    assert.deepEqual([...ux.DEFAULT_TOOLBAR_OVERFLOW_STAGES], [
      "import-label",
      "import",
      "external",
      "devtools",
      "draw",
      "grab",
      "annotate",
    ]);

    let st = ux.createToolbarOverflowState();
    assert.equal(st.level, 0);
    assert.equal(ux.getCollapsedToolbarStages(st).size, 0);

    // Address bar narrows to 80px (deficit 40px) -> collapses stage 0 ("import-label")
    st = ux.stepToolbarOverflow(st, { addressWidth: 80, overflow: 0 });
    assert.equal(st.level, 1);
    assert.equal(ux.getCollapsedToolbarStages(st).has("import-label"), true);

    // After collapse, address bar grows to 140px (reclaimed 60px -> measuredWidths[0] = 60).
    // Headroom is 140 - 120 = 20px < 60px -> MUST NOT oscillate back to level 0!
    st = ux.stepToolbarOverflow(st, { addressWidth: 140, overflow: 0 });
    assert.equal(st.level, 1, "hysteresis must hold level 1 until headroom >= reclaimed width (60px)");

    // Once address bar reaches 185px (headroom 65px >= 60px) -> cleanly restores to level 0
    st = ux.stepToolbarOverflow(st, { addressWidth: 185, overflow: 0 });
    assert.equal(st.level, 0);
    assert.equal(ux.getCollapsedToolbarStages(st).size, 0);

    // Seeded stress test: rapid width jitter never produces out-of-range levels
    const rng = createSeededRng(0xbeef42);
    for (let i = 0; i < 60; i += 1) {
      const addr = 40 + Math.floor(rng() * 320);
      const ovf = rng() < 0.25 ? Math.floor(rng() * 80) : 0;
      st = ux.stepToolbarOverflow(st, { addressWidth: addr, overflow: ovf });
      assert.ok(st.level >= 0 && st.level <= ux.DEFAULT_TOOLBAR_OVERFLOW_STAGES.length);
    }
  });

  test("BUG-BUX-007: Classifies load errors accurately (dev server, DNS, refused, offline, timeout, cert) and computes retry backoff", async () => {
    const ux = await loadBrowserUx();
    assert.deepEqual([...ux.LOAD_RETRY_BACKOFF_MS], [1000, 1000, 2000, 3000, 5000]);
    assert.equal(ux.nextLoadRetryDelayMs(0), 1000);
    assert.equal(ux.nextLoadRetryDelayMs(1), 1000);
    assert.equal(ux.nextLoadRetryDelayMs(2), 2000);
    assert.equal(ux.nextLoadRetryDelayMs(3), 3000);
    assert.equal(ux.nextLoadRetryDelayMs(4), 5000);
    assert.equal(ux.nextLoadRetryDelayMs(12), 5000, "backoff clamps at 5000ms");

    const localDev = ux.classifyBrowserLoadFailure({
      errorCode: -102,
      errorDescription: "ERR_CONNECTION_REFUSED",
      url: "http://localhost:5173/",
    });
    assert.equal(localDev.kind, "dev-server-not-running");
    assert.equal(localDev.autoRetryable, true);
    assert.equal(localDev.canProceedUnsafe, false);

    const remoteRefused = ux.classifyBrowserLoadFailure({
      errorCode: -102,
      errorDescription: "ERR_CONNECTION_REFUSED",
      url: "https://down.example.test/",
    });
    assert.equal(remoteRefused.kind, "connection-refused");
    assert.equal(remoteRefused.autoRetryable, false);

    const dns = ux.classifyBrowserLoadFailure({
      errorCode: -105,
      errorDescription: "ERR_NAME_NOT_RESOLVED",
      url: "https://missing.example.test/",
    });
    assert.equal(dns.kind, "dns-not-found");

    const offline = ux.classifyBrowserLoadFailure({
      errorCode: -106,
      errorDescription: "ERR_INTERNET_DISCONNECTED",
      url: "https://app.example.test/",
    });
    assert.equal(offline.kind, "offline");
    assert.equal(offline.autoRetryable, true);

    const timeout = ux.classifyBrowserLoadFailure({
      errorCode: -118,
      errorDescription: "ERR_CONNECTION_TIMED_OUT",
      url: "https://slow.example.test/",
    });
    assert.equal(timeout.kind, "timeout");
    assert.equal(timeout.autoRetryable, true);

    const cert = ux.classifyBrowserLoadFailure({
      errorCode: -202,
      errorDescription: "ERR_CERT_AUTHORITY_INVALID",
      url: "https://selfsigned.example.test/",
    });
    assert.equal(cert.kind, "certificate-error");
    assert.equal(cert.autoRetryable, false);
    assert.equal(cert.canProceedUnsafe, true);

    const ipv4Dev = ux.classifyBrowserLoadFailure({
      errorCode: -102,
      errorDescription: "ERR_CONNECTION_REFUSED",
      url: "http://127.0.0.1:3000/",
    });
    assert.equal(ipv4Dev.kind, "dev-server-not-running");
    assert.equal(ipv4Dev.autoRetryable, true);

    const reset = ux.classifyBrowserLoadFailure({
      errorCode: -101,
      errorDescription: "ERR_CONNECTION_RESET",
      url: "https://api.example.test/",
    });
    assert.equal(reset.kind, "connection-reset");
    assert.equal(reset.autoRetryable, true);

    const crashed = ux.classifyBrowserLoadFailure({
      errorCode: -10000,
      errorDescription: "GUEST_CRASHED",
      url: "https://app.example.test/",
    });
    assert.equal(crashed.kind, "guest-crashed");
    assert.equal(crashed.autoRetryable, false);
  });

  test("BUG-BUX-008: Keyboard shortcut matcher respects macOS vs Win/Linux bindings, editable suppression, and Mod+C selection guard", async () => {
    const ux = await loadBrowserUx();

    // macOS bindings
    assert.equal(ux.matchBrowserShortcut({ key: "l", metaKey: true }, "darwin"), "browser.focusAddressBar");
    assert.equal(ux.matchBrowserShortcut({ key: "f", metaKey: true }, "darwin"), "browser.find");
    assert.equal(ux.matchBrowserShortcut({ key: "r", metaKey: true }, "darwin"), "browser.reload");
    assert.equal(ux.matchBrowserShortcut({ key: "r", metaKey: true, shiftKey: true }, "darwin"), "browser.hardReload");
    assert.equal(ux.matchBrowserShortcut({ key: "[", metaKey: true }, "darwin"), "browser.back");
    assert.equal(ux.matchBrowserShortcut({ key: "]", metaKey: true }, "darwin"), "browser.forward");
    assert.equal(ux.matchBrowserShortcut({ key: "y", metaKey: true }, "darwin"), "browser.showHistory");
    assert.equal(ux.matchBrowserShortcut({ key: "=", metaKey: true }, "darwin"), "browser.zoomIn");
    assert.equal(ux.matchBrowserShortcut({ key: "-", metaKey: true }, "darwin"), "browser.zoomOut");
    assert.equal(ux.matchBrowserShortcut({ key: "0", metaKey: true }, "darwin"), "browser.zoomReset");
    assert.equal(ux.matchBrowserShortcut({ key: "c", metaKey: true }, "darwin"), "browser.grabElement");
    assert.equal(ux.matchBrowserShortcut({ key: "c", metaKey: true, shiftKey: true }, "darwin"), "browser.annotateElement");

    // Windows / Linux bindings
    assert.equal(ux.matchBrowserShortcut({ key: "l", ctrlKey: true }, "win32"), "browser.focusAddressBar");
    assert.equal(ux.matchBrowserShortcut({ key: "h", ctrlKey: true }, "win32"), "browser.showHistory");
    assert.equal(ux.matchBrowserShortcut({ key: "h", ctrlKey: true }, "linux"), "browser.showHistory");
    assert.equal(ux.matchBrowserShortcut({ key: "ArrowLeft", altKey: true }, "win32"), "browser.back");
    assert.equal(ux.matchBrowserShortcut({ key: "ArrowRight", altKey: true }, "linux"), "browser.forward");
    assert.equal(ux.matchBrowserShortcut({ key: "n", altKey: true, shiftKey: true }, "win32"), "browser.annotateElement");
    assert.equal(ux.matchBrowserShortcut({ key: "n", altKey: true, shiftKey: true }, "linux"), "browser.annotateElement");
    assert.equal(ux.matchBrowserShortcut({ key: "c", ctrlKey: true }, "win32"), "browser.grabElement");

    // Suppressed inside <input>/<textarea>/contentEditable
    assert.equal(
      ux.matchBrowserShortcut({ key: "c", metaKey: true, isEditableTarget: true }, "darwin"),
      null,
    );
    assert.equal(
      ux.matchBrowserShortcut({ key: "r", ctrlKey: true, isEditableTarget: true }, "win32"),
      null,
    );

    // Mod+C suppressed when user has non-collapsed text selection (native copy wins!)
    assert.equal(
      ux.matchBrowserShortcut({ key: "c", metaKey: true, hasNonCollapsedSelection: true }, "darwin"),
      null,
    );
    assert.equal(
      ux.matchBrowserShortcut({ key: "c", ctrlKey: true, hasNonCollapsedSelection: true }, "linux"),
      null,
    );

    // Grab/annotate shortcuts suppressed on key repeat or while screenshot markup is active
    assert.equal(
      ux.matchBrowserShortcut({ key: "c", metaKey: true, repeat: true }, "darwin"),
      null,
    );
    assert.equal(
      ux.matchBrowserShortcut({ key: "c", metaKey: true, shiftKey: true, markupActive: true }, "darwin"),
      null,
    );

    // Case-insensitive keys, macOS ArrowLeft/ArrowRight navigation, Zoom "+" key, and wrong-platform modifier rejection
    assert.equal(ux.matchBrowserShortcut({ key: "R", metaKey: true, shiftKey: true }, "darwin"), "browser.hardReload");
    assert.equal(ux.matchBrowserShortcut({ key: "ArrowLeft", metaKey: true }, "darwin"), "browser.back");
    assert.equal(ux.matchBrowserShortcut({ key: "ArrowRight", metaKey: true }, "darwin"), "browser.forward");
    assert.equal(ux.matchBrowserShortcut({ key: "+", metaKey: true }, "darwin"), "browser.zoomIn");
    assert.equal(ux.matchBrowserShortcut({ key: "l", ctrlKey: true }, "darwin"), null, "Ctrl+L must not match Mod+L on darwin");
    assert.equal(ux.matchBrowserShortcut({ key: "l", metaKey: true }, "win32"), null, "Meta+L must not match Mod+L on win32");
  });
});
