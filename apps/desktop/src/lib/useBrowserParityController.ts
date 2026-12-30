/**
 * Shared workbench browser parity controller hook used by native 60fps `WebPane`
 * (and compatible with `AiBrowserTabPane`).
 *
 * Manages: omnibox suggestions & address normalization, shared browser history,
 * find-in-page, zoom ladder, viewport presets, per-site color scheme, responsive
 * toolbar overflow hysteresis, element grab + DOM annotations + guest pins,
 * 7-tool screenshot markup, frozen backdrop preview, load-failure recovery with
 * exponential backoff, native WKWebView z-order blocking state, and keyboard shortcuts.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { browserPanelZoom, copyToClipboard, detectPlatform, onBrowserEvent } from "./bridge";
import { createBrowserZoom } from "./browserPanelZoom";
import {
  addPageAnnotation,
  clearPageAnnotations,
  createAnnotationStoreState,
  createGrabModeState,
  deletePageAnnotation,
  formatGrabContext,
  getPageAnnotations,
  isPageAnnotationLimitReached,
  mergeOverlayViewportState,
  removeDeliveredAnnotations,
  sanitizeAnnotationUrl,
  sanitizeElementGrabPayload,
  transitionGrabMode,
  updatePageAnnotation,
  type AnnotationIntent,
  type AnnotationStoreState,
  type BrowserAnnotation,
  type ElementGrabPayload,
  type GrabModeState,
  type OverlayViewportState,
} from "./browserAnnotations";
import {
  buildElementProbeScript,
  buildGuestPinsFromAnnotations,
  checkLegacyUaDowngradeUrl,
  type BrowserEngineAdapter,
  type BrowserGuestEvent,
} from "./browserEngineAdapter";
import {
  applyFindInPageResult,
  classifyBrowserLoadFailure,
  closeFindInPage,
  commitDebouncedFindQuery,
  createFindInPageState,
  createToolbarOverflowState,
  getCollapsedToolbarStages,
  getSiteColorScheme,
  isImeComposingEvent,
  matchBrowserShortcut,
  nextLoadRetryDelayMs,
  normalizeBrowserAddress,
  openFindInPage,
  rankOmniboxSuggestions,
  resolveViewportPreset,
  setFindQuery,
  setSiteColorScheme,
  stepToolbarOverflow,
  type BrowserLoadFailureClassification,
  type BrowserSearchEngine,
  type FindInPageState,
  type OmniboxSuggestion,
  type SiteColorScheme,
  type ToolbarOverflowState,
  type ViewportPreset,
} from "./browserUx";
import {
  clearSharedBrowserHistory,
  recordSharedBrowserHistory,
  removeSharedBrowserHistory,
  sharedBrowserHistoryStore,
  undoRemoveSharedBrowserHistory,
} from "../components/BrowserHistoryPopover";
import type { BrowserMarkupExport } from "../components/BrowserMarkupOverlay";
import { trackBrowserToolAction } from "./browserDiagTelemetry";

const SITE_SCHEMES_STORAGE_KEY = "herdr-pocket:browser-site-schemes:v1";

function loadSiteColorSchemes(): Record<string, SiteColorScheme> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(SITE_SCHEMES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, SiteColorScheme> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === "light" || v === "dark") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveSiteColorSchemes(map: Record<string, SiteColorScheme>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SITE_SCHEMES_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function originOfUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl === "about:blank") return "";
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.origin;
  } catch {
    return "";
  }
}

function resolveShortcutPlatform(): "darwin" | "win32" | "linux" {
  const p = detectPlatform();
  if (p === "macos") return "darwin";
  if (p === "windows") return "win32";
  return "linux";
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"]'));
}

async function copyPngDataUrlToClipboard(dataUrl: string): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }
  try {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
}

function downloadPngDataUrl(dataUrl: string): void {
  if (typeof document === "undefined") return;
  const link = document.createElement("a");
  link.href = dataUrl;
  link.download = `browser-markup-${Date.now()}.png`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export interface BrowserLoadFailureState {
  info: BrowserLoadFailureClassification;
  url: string;
  attempt: number;
}

export interface UseBrowserParityControllerOptions {
  pageId: string;
  currentUrl: string;
  currentTitle?: string;
  initialAddress?: string;
  searchEngine?: BrowserSearchEngine;
  openTabs?: ReadonlyArray<{ tabId: string; url: string; title: string }>;
  adapter: BrowserEngineAdapter;
  active: boolean;
  disabled?: boolean;
  overlays: number;
  cachedPreviewDataUrl?: string | null;
  onNavigateUrl: (url: string, opts?: { rawInput?: string }) => void | Promise<void>;
  onSelectOpenTab?: (tabId: string) => void;
  onSelectSubTabIndex?: (oneBasedIndex: number) => void;
  onSendToAgent?: (
    text: string,
    opts?: { imageDataUrl?: string },
  ) => Promise<boolean> | boolean | void;
  onToast?: (msg: string, isError?: boolean) => void;
  rootRef?: RefObject<HTMLDivElement | null>;
  barRef?: RefObject<HTMLDivElement | null>;
  urlFormRef?: RefObject<HTMLFormElement | null>;
}

export interface BrowserParityController {
  // Omnibox
  address: string;
  setAddress: (val: string) => void;
  urlFocused: boolean;
  setUrlFocused: (val: boolean) => void;
  omniboxActiveIdx: number;
  setOmniboxActiveIdx: (val: number | ((prev: number) => number)) => void;
  omniboxSuggestions: OmniboxSuggestion[];
  urlSuggestionsOpen: boolean;
  submitAddress: (rawInput: string) => void;

  // History
  historyState: ReturnType<typeof sharedBrowserHistoryStore.get>;
  historyPos: { left: number; top: number } | null;
  setHistoryPos: (pos: { left: number; top: number } | null) => void;
  historyBtnRef: RefObject<HTMLButtonElement | null>;
  toggleHistoryPopover: () => void;
  removeHistoryEntry: (url: string) => void;
  undoRemoveHistory: () => void;
  clearHistory: typeof clearSharedBrowserHistory;

  // More menu
  morePos: { left: number; top: number } | null;
  setMorePos: (pos: { left: number; top: number } | null) => void;
  moreBtnRef: RefObject<HTMLButtonElement | null>;
  moreMenuRef: RefObject<HTMLDivElement | null>;
  toggleMoreMenu: () => void;

  // Find in page
  findState: FindInPageState;
  openFind: () => void;
  toggleFind: () => void;
  closeFind: () => void;
  setFindQueryText: (q: string) => void;
  commitFindQuery: (q: string) => Promise<void>;
  findNext: () => Promise<void>;
  findPrev: () => Promise<void>;

  // Zoom, viewport, per-site color scheme, toolbar overflow
  zoom: number;
  applyZoom: (direction: "in" | "out" | "reset") => void;
  viewportPresetId: string;
  setViewportPresetId: (id: string) => void;
  activeViewportPreset: ViewportPreset | null;
  currentOrigin: string;
  activeSiteColorScheme: SiteColorScheme;
  setSiteColorSchemeMode: (scheme: SiteColorScheme) => void;
  toolbarOverflow: ToolbarOverflowState;
  collapsedStages: Set<string>;

  // Grab & Annotations
  grabState: GrabModeState;
  hoveredPayload: ElementGrabPayload | null;
  annotationStore: AnnotationStoreState;
  pageAnnotations: BrowserAnnotation[];
  annotationLimitReached: boolean;
  editingAnnotationId: string | null;
  setEditingAnnotationId: (id: string | null) => void;
  trayExpanded: boolean;
  setTrayExpanded: (open: boolean | ((prev: boolean) => boolean)) => void;
  overlayViewport: OverlayViewportState;
  toggleGrabIntent: (intent: "copy" | "annotate") => void;
  disarmGrab: () => void;
  handlePickAtPoint: (pt: { x: number; y: number; viaContextMenu: boolean }) => Promise<void>;
  handleAddAnnotation: (input: {
    comment: string;
    intent: AnnotationIntent;
    payload: ElementGrabPayload;
    imagePaths?: string[];
  }) => { ok: boolean; reason?: "limit-reached" | "empty-comment" };
  handleUpdateAnnotation: (
    annotationId: string,
    patch: { comment?: string; intent?: AnnotationIntent; imagePaths?: string[] },
  ) => void;
  handleDeleteAnnotation: (annotationId: string) => void;
  handleClearAnnotations: () => void;
  handleCancelPending: () => void;
  handleCopyGrabContext: (payload: ElementGrabPayload) => void;
  handleCopyGrabScreenshot: (payload: ElementGrabPayload) => Promise<void>;
  handleAttachGrabToAgent: (payload: ElementGrabPayload) => Promise<void>;
  handleSendAnnotationsToAgent: (markdown: string, deliveredIds: string[]) => Promise<boolean>;

  // 7-Tool Screenshot Markup
  markupOpen: boolean;
  markupImageSrc: string | null;
  markupCapturing: boolean;
  markupCaptureError: string | null;
  toggleMarkup: () => void;
  closeMarkup: () => void;
  retryMarkupCapture: () => Promise<void>;
  handleConfirmMarkup: (exported: BrowserMarkupExport) => Promise<void>;

  // DevTools
  openDevTools: () => Promise<void>;

  // Load Failure & Recovery
  loadFailure: BrowserLoadFailureState | null;
  reportLoadError: (input: {
    errorCode?: number;
    errorDescription?: string;
    url?: string;
    attempt?: number;
  }) => void;
  clearLoadFailure: () => void;
  retryLoadFailure: () => void;

  // Z-order occlusion & Frozen backdrop
  annotationCardOpen: boolean;
  grabSheetOpen: boolean;
  overlayBlocksNativeSurface: boolean;
  frozenBackdropSrc: string | null;
  captureBackdropNow: () => Promise<string | null>;
  resyncGuestOverlays: () => void;
}

export function useBrowserParityController(
  opts: UseBrowserParityControllerOptions,
): BrowserParityController {
  const {
    pageId,
    currentUrl,
    currentTitle = "",
    initialAddress,
    searchEngine = "bing",
    openTabs = [],
    adapter,
    active,
    disabled = false,
    overlays,
    cachedPreviewDataUrl = null,
    onNavigateUrl,
    onSelectOpenTab,
    onSelectSubTabIndex,
    onSendToAgent,
    onToast,
    rootRef,
    barRef,
    urlFormRef,
  } = opts;

  const toast = useCallback(
    (msg: string, isError?: boolean) => {
      onToast?.(msg, isError);
    },
    [onToast],
  );

  // Omnibox state
  const [address, setAddress] = useState(
    () => initialAddress ?? (currentUrl === "about:blank" ? "" : currentUrl),
  );
  const [urlFocused, setUrlFocused] = useState(false);
  const [omniboxActiveIdx, setOmniboxActiveIdx] = useState(0);

  // History
  const historyState = sharedBrowserHistoryStore.use((s) => s);
  const [historyPos, setHistoryPos] = useState<{ left: number; top: number } | null>(null);
  const historyBtnRef = useRef<HTMLButtonElement | null>(null);

  // More menu
  const [morePos, setMorePos] = useState<{ left: number; top: number } | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  // Find in page
  const [findState, setFindState] = useState<FindInPageState>(() => createFindInPageState(0));
  const findSeqRef = useRef(0);

  // Zoom, viewport preset, site color scheme, toolbar overflow
  const zoomSession = useMemo(
    () => createBrowserZoom(pageId, adapter, { read: browserPanelZoom, listen: onBrowserEvent }),
    [pageId, adapter],
  );
  const zoom = useSyncExternalStore(zoomSession.subscribe, zoomSession.value, zoomSession.value);
  const applyZoom = zoomSession.step;
  useEffect(() => {
    if (active && !disabled) return zoomSession.connect();
  }, [active, disabled, zoomSession]);
  const [viewportPresetId, setViewportPresetId] = useState("default");
  const [siteColorSchemes, setSiteColorSchemes] = useState<Record<string, SiteColorScheme>>(
    loadSiteColorSchemes,
  );
  const [toolbarOverflow, setToolbarOverflow] = useState<ToolbarOverflowState>(
    createToolbarOverflowState,
  );

  // Element Grab & Annotations
  const [grabState, setGrabState] = useState<GrabModeState>(createGrabModeState);
  const [hoveredPayload, setHoveredPayload] = useState<ElementGrabPayload | null>(null);
  const [annotationStore, setAnnotationStore] = useState<AnnotationStoreState>(
    createAnnotationStoreState,
  );
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [trayExpanded, setTrayExpanded] = useState(false);
  const [overlayViewport, setOverlayViewport] = useState<OverlayViewportState>({
    scrollX: 0,
    scrollY: 0,
    viewportWidth: 960,
    version: 0,
  });
  const annotationSeqRef = useRef(0);

  // 7-tool Screenshot Markup
  const [markupOpen, setMarkupOpen] = useState(false);
  const [markupImageSrc, setMarkupImageSrc] = useState<string | null>(null);
  const [markupCapturing, setMarkupCapturing] = useState(false);
  const [markupCaptureError, setMarkupCaptureError] = useState<string | null>(null);
  const markupSeqRef = useRef(0);

  // Frozen backdrop preview when hiding WKWebView behind floating popovers/cards
  const [capturedBackdrop, setCapturedBackdrop] = useState<string | null>(null);
  const backdropBusyRef = useRef(false);

  // Load-failure classification & retry backoff
  const [loadFailure, setLoadFailure] = useState<BrowserLoadFailureState | null>(null);

  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;
  const currentTitleRef = useRef(currentTitle);
  currentTitleRef.current = currentTitle;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const findStateRef = useRef(findState);
  findStateRef.current = findState;
  const siteColorSchemesRef = useRef(siteColorSchemes);
  siteColorSchemesRef.current = siteColorSchemes;
  const grabStateRef = useRef(grabState);
  grabStateRef.current = grabState;
  const loadFailureRef = useRef(loadFailure);
  loadFailureRef.current = loadFailure;
  const pickSeqRef = useRef(0);

  useEffect(() => {
    pickSeqRef.current += 1;
    return () => {
      pickSeqRef.current += 1;
    };
  }, [pageId]);

  const activeViewportPreset = useMemo(
    () => resolveViewportPreset(viewportPresetId),
    [viewportPresetId],
  );
  const collapsedStages = useMemo(
    () => getCollapsedToolbarStages(toolbarOverflow),
    [toolbarOverflow],
  );
  const currentOrigin = useMemo(() => originOfUrl(currentUrl), [currentUrl]);
  const activeSiteColorScheme = useMemo(
    () => (currentOrigin ? getSiteColorScheme(siteColorSchemes, currentOrigin) : "match"),
    [currentOrigin, siteColorSchemes],
  );

  const pageAnnotations = getPageAnnotations(annotationStore, pageId);
  const annotationLimitReached = isPageAnnotationLimitReached(annotationStore, pageId);

  const omniboxSuggestions = useMemo(() => {
    if (!urlFocused || !address.trim()) return [];
    return rankOmniboxSuggestions({
      query: address,
      openTabs,
      history: historyState.entries,
      searchEngine,
      limit: 6,
    });
  }, [address, historyState.entries, openTabs, searchEngine, urlFocused]);
  const urlSuggestionsOpen = urlFocused && omniboxSuggestions.length > 0;

  // Keep native WKWebView strictly hidden behind every popover/menu/overlay surface.
  const annotationCardOpen = Boolean(
    grabState.pendingAnnotation ||
      editingAnnotationId ||
      grabState.contextMenuOpen ||
      trayExpanded,
  );
  const grabSheetOpen = Boolean(
    grabState.status === "confirming" &&
      grabState.intent === "copy" &&
      grabState.selectedPayload &&
      !grabState.pendingAnnotation,
  );
  const overlayBlocksNativeSurface = Boolean(
    overlays > 0 ||
      Boolean(morePos) ||
      Boolean(historyPos) ||
      urlSuggestionsOpen ||
      markupOpen ||
      annotationCardOpen ||
      grabSheetOpen ||
      Boolean(loadFailure),
  );

  const frozenBackdropSrc = capturedBackdrop || cachedPreviewDataUrl || null;

  const captureBackdropNow = useCallback(async (): Promise<string | null> => {
    if (disabledRef.current || backdropBusyRef.current) return null;
    backdropBusyRef.current = true;
    try {
      const shot = await adapterRef.current.captureScreenshotPng();
      if (shot && shot.startsWith("data:image/")) {
        setCapturedBackdrop(shot);
        return shot;
      }
      return null;
    } catch {
      return null;
    } finally {
      backdropBusyRef.current = false;
    }
  }, []);

  // Reset per-navigation state & record real visits in shared history
  const lastRecordedKeyRef = useRef("");
  const prevUrlForGenRef = useRef(currentUrl);
  useEffect(() => {
    if (prevUrlForGenRef.current !== currentUrl) {
      prevUrlForGenRef.current = currentUrl;
      setOverlayViewport((prev) => ({
        scrollX: 0,
        scrollY: 0,
        viewportWidth: prev.viewportWidth,
        version: 0,
      }));
      setFindState((prev) => ({
        ...prev,
        guestGeneration: prev.guestGeneration + 1,
        hasResult: false,
        activeMatch: 0,
        totalMatches: 0,
      }));
    }
    if (!currentUrl || currentUrl === "about:blank" || disabled) return;
    if (!/^https?:\/\//i.test(currentUrl)) return;
    if (checkLegacyUaDowngradeUrl(currentUrl)) return;
    const titleVal = currentTitle?.trim() || currentUrl;
    const key = `${currentUrl}\u0000${titleVal}`;
    if (lastRecordedKeyRef.current === key) return;
    lastRecordedKeyRef.current = key;
    recordSharedBrowserHistory({ url: currentUrl, title: titleVal });
  }, [currentTitle, currentUrl, disabled]);

  // Clear stale editingAnnotationId if deleted/delivered
  useEffect(() => {
    if (editingAnnotationId && !pageAnnotations.some((a) => a.id === editingAnnotationId)) {
      setEditingAnnotationId(null);
    }
  }, [editingAnnotationId, pageAnnotations]);

  // Re-measure each collapsed stage before paint: hiding buttons changes the
  // space available to the address field, not the observed toolbar width.
  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const bar = barRef?.current;
    if (!bar) return;
    const measure = () => {
      const form = urlFormRef?.current;
      const addressWidth = form ? form.getBoundingClientRect().width : bar.clientWidth;
      const overflow = Math.max(0, bar.scrollWidth - bar.clientWidth);
      setToolbarOverflow((prev) => stepToolbarOverflow(prev, { addressWidth, overflow }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [barRef, urlFormRef, toolbarOverflow.level]);

  // Close More menu on outside click / Escape / resize
  useEffect(() => {
    if (!morePos) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (moreMenuRef.current?.contains(target) || moreBtnRef.current?.contains(target)) return;
      setMorePos(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (e.key === "Escape") setMorePos(null);
    };
    const onCloseAll = () => setMorePos(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onCloseAll);
    window.addEventListener("pocket:close-popovers", onCloseAll);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onCloseAll);
      window.removeEventListener("pocket:close-popovers", onCloseAll);
    };
  }, [morePos]);

  // Sync per-site color scheme to engine
  useEffect(() => {
    if (!active || disabled || !currentOrigin) return;
    void adapterRef.current.setColorScheme(activeSiteColorScheme);
  }, [active, activeSiteColorScheme, currentOrigin, disabled]);

  // Sync viewport preset to engine
  useEffect(() => {
    void adapterRef.current.setViewportPreset(activeViewportPreset);
  }, [activeViewportPreset]);

  // Sync live guest numbered pin badges
  const resyncGuestOverlays = useCallback(() => {
    if (disabledRef.current) return;
    const pins = buildGuestPinsFromAnnotations(
      pageAnnotations,
      currentUrlRef.current || null,
      editingAnnotationId,
    );
    void adapterRef.current.syncGuestPins(pins);
    const mode =
      grabState.status === "armed"
        ? grabState.intent === "annotate"
          ? "annotate"
          : "grab"
        : "off";
    void adapterRef.current.setGrabMode(mode);
    if (adapterRef.current.kind !== "native-wkwebview" && Math.abs(zoom - 1) > 0.005) {
      void adapterRef.current.setZoom(zoom);
    }
    if (currentOrigin) {
      void adapterRef.current.setColorScheme(activeSiteColorScheme);
    }
  }, [
    activeSiteColorScheme,
    currentOrigin,
    editingAnnotationId,
    grabState.intent,
    grabState.status,
    pageAnnotations,
    zoom,
  ]);

  useEffect(() => {
    if (disabled) return;
    const pins = buildGuestPinsFromAnnotations(
      pageAnnotations,
      currentUrl || null,
      editingAnnotationId,
    );
    void adapterRef.current.syncGuestPins(pins);
  }, [currentUrl, disabled, editingAnnotationId, pageAnnotations]);

  useEffect(() => {
    if (disabled) return;
    const mode =
      grabState.status === "armed"
        ? grabState.intent === "annotate"
          ? "annotate"
          : "grab"
        : "off";
    void adapterRef.current.setGrabMode(mode);
  }, [disabled, grabState.intent, grabState.status]);

  // Subscribe to native guest events (grab hover/pick/cancel, pin click, viewport scroll)
  useEffect(() => {
    if (!adapter.onGuestEvent) return;
    return adapter.onGuestEvent((ev: BrowserGuestEvent) => {
      if (ev.kind === "grab-hover") {
        const payload = ev.payload ? sanitizeElementGrabPayload(ev.payload) : null;
        if (payload) setHoveredPayload(payload);
        return;
      }
      if (ev.kind === "grab-cancel") {
        setHoveredPayload(null);
        setGrabState((prev) => transitionGrabMode(prev, { type: "reset" }).state);
        return;
      }
      if (ev.kind === "pin-click" && ev.annotationId) {
        void captureBackdropNow().finally(() => {
          setEditingAnnotationId(ev.annotationId);
        });
        return;
      }
      if (ev.kind === "viewport") {
        setOverlayViewport((prev) =>
          mergeOverlayViewportState(prev, {
            scrollX: typeof ev.scrollX === "number" ? ev.scrollX : prev.scrollX,
            scrollY: typeof ev.scrollY === "number" ? ev.scrollY : prev.scrollY,
            ...(typeof ev.viewportWidth === "number" ? { viewportWidth: ev.viewportWidth } : {}),
          }),
        );
        return;
      }
      if (ev.kind === "grab-pick") {
        const payload = sanitizeElementGrabPayload(ev.payload);
        if (!payload) return;
        setHoveredPayload(null);
        void captureBackdropNow().finally(() => {
          setGrabState((prev) => {
            const tr = transitionGrabMode(prev, {
              type: "picked",
              payload,
              viaContextMenu: Boolean(ev.viaContextMenu),
            });
            return tr.state;
          });
        });
      }
    });
  }, [adapter, captureBackdropNow]);

  // Submit omnibox address via normalizeBrowserAddress
  const submitAddress = useCallback(
    (rawInput: string) => {
      const trimmed = rawInput.trim();
      if (!trimmed) return;
      setUrlFocused(false);
      setLoadFailure(null);
      // Let local paths pass straight through to the pane's local viewer handler.
      if (
        /^file:\/\//i.test(trimmed) ||
        trimmed.startsWith("/") ||
        trimmed.startsWith("~/") ||
        /^[A-Za-z]:[\\/]/.test(trimmed)
      ) {
        void onNavigateUrl(trimmed, { rawInput: trimmed });
        return;
      }
      const normalized = normalizeBrowserAddress(trimmed, searchEngine);
      if (!normalized) return;
      setAddress(normalized.url);
      void onNavigateUrl(normalized.url, { rawInput: trimmed });
    },
    [onNavigateUrl, searchEngine],
  );

  // Toggle More menu (captures frozen backdrop before hiding WKWebView)
  const toggleMoreMenu = useCallback(() => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    if (morePos) {
      setMorePos(null);
      trackBrowserToolAction({ engine, tool: "more", phase: "ok", detail: "close" });
      return;
    }
    setHistoryPos(null);
    setUrlFocused(false);
    const btn = moreBtnRef.current;
    const r = btn?.getBoundingClientRect();
    const menuW = 248;
    const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const winH = typeof window !== "undefined" ? window.innerHeight : 800;
    const left = r ? Math.max(10, Math.min(winW - menuW - 10, r.right - menuW)) : Math.max(10, winW - menuW - 14);
    const top = r ? Math.max(10, Math.min(winH - 380, r.bottom + 6)) : 48;
    void captureBackdropNow();
    setMorePos({ left, top });
    trackBrowserToolAction({ engine, tool: "more", phase: "ok", detail: "open" });
  }, [captureBackdropNow, morePos]);

  // Toggle History popover
  const toggleHistoryPopover = useCallback(() => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    if (historyPos) {
      setHistoryPos(null);
      trackBrowserToolAction({ engine, tool: "history", phase: "ok", detail: "close" });
      return;
    }
    setMorePos(null);
    setUrlFocused(false);
    const btn = historyBtnRef.current ?? moreBtnRef.current;
    const r = btn?.getBoundingClientRect();
    const popW = 360;
    const winW = typeof window !== "undefined" ? window.innerWidth : 1280;
    const winH = typeof window !== "undefined" ? window.innerHeight : 800;
    const left = r ? Math.max(10, Math.min(winW - popW - 10, r.right - popW)) : Math.max(10, winW - popW - 14);
    const top = r ? Math.max(10, Math.min(winH - 460, r.bottom + 6)) : 48;
    void captureBackdropNow();
    setHistoryPos({ left, top });
    trackBrowserToolAction({ engine, tool: "history", phase: "ok", detail: "open" });
  }, [captureBackdropNow, historyPos]);

  // Find-in-page handlers
  const openFind = useCallback(() => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    setMorePos(null);
    setHistoryPos(null);
    setFindState((prev) => openFindInPage(prev));
    trackBrowserToolAction({ engine, tool: "find", phase: "ok", detail: "open" });
  }, []);

  const closeFind = useCallback(() => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    setFindState((prev) => closeFindInPage(prev));
    void adapterRef.current.clearFind();
    trackBrowserToolAction({ engine, tool: "find", phase: "ok", detail: "close" });
  }, []);

  const toggleFind = useCallback(() => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    if (findStateRef.current.open) {
      setFindState((prev) => closeFindInPage(prev));
      void adapterRef.current.clearFind();
      trackBrowserToolAction({ engine, tool: "find", phase: "ok", detail: "close" });
    } else {
      setMorePos(null);
      setHistoryPos(null);
      setFindState((prev) => openFindInPage(prev));
      trackBrowserToolAction({ engine, tool: "find", phase: "ok", detail: "open" });
    }
  }, []);

  const setFindQueryText = useCallback((q: string) => {
    setFindState((prev) => setFindQuery(prev, q));
    if (!q.trim()) {
      void adapterRef.current.clearFind();
    }
  }, []);

  const executeFind = useCallback(
    async (query: string, optsArg: { forward: boolean; findNext: boolean }) => {
      const trimmed = query.trim();
      if (!trimmed) {
        await adapterRef.current.clearFind();
        return;
      }
      const reqId = ++findSeqRef.current;
      const gen = findState.guestGeneration;
      setFindState((prev) => commitDebouncedFindQuery(prev, reqId));
      try {
        const res = await adapterRef.current.findInPage(trimmed, {
          forward: optsArg.forward,
          findNext: optsArg.findNext,
        });
        setFindState((prev) =>
          applyFindInPageResult(prev, {
            requestId: reqId,
            activeMatch: res.activeMatchOrdinal,
            totalMatches: res.matches,
            guestGeneration: gen,
          }),
        );
      } catch {
        setFindState((prev) =>
          applyFindInPageResult(prev, {
            requestId: reqId,
            activeMatch: 0,
            totalMatches: 0,
            guestGeneration: gen,
          }),
        );
      }
    },
    [findState.guestGeneration],
  );

  const commitFindQuery = useCallback(
    (q: string) => executeFind(q, { forward: true, findNext: false }),
    [executeFind],
  );

  const findNext = useCallback(
    () => executeFind(findState.query, { forward: true, findNext: true }),
    [executeFind, findState.query],
  );

  const findPrev = useCallback(
    () => executeFind(findState.query, { forward: false, findNext: true }),
    [executeFind, findState.query],
  );

  // Per-site color scheme
  const setSiteColorSchemeMode = useCallback(
    (scheme: SiteColorScheme) => {
      if (!currentOrigin) return;
      const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
      const next = setSiteColorScheme(siteColorSchemesRef.current, currentOrigin, scheme);
      siteColorSchemesRef.current = next;
      setSiteColorSchemes(next);
      saveSiteColorSchemes(next);
      trackBrowserToolAction({ engine, tool: "color-scheme", phase: "ok", detail: scheme });
      void adapterRef.current.setColorScheme(scheme);
    },
    [currentOrigin],
  );

  // Element Grab & Annotations
  const handleCopyGrabContext = useCallback(
    (payload: ElementGrabPayload) => {
      void copyToClipboard(formatGrabContext(payload));
      toast("已复制元素上下文");
    },
    [toast],
  );

  const handleCopyGrabScreenshot = useCallback(
    async (payload: ElementGrabPayload) => {
      const dataUrl = payload.screenshot?.dataUrl ?? (await adapterRef.current.captureScreenshotPng());
      if (dataUrl) {
        const copied = await copyPngDataUrlToClipboard(dataUrl);
        if (copied) {
          toast("已复制元素截图到剪贴板");
          return;
        }
        void copyToClipboard(dataUrl);
        toast("已复制截图数据");
        return;
      }
      void copyToClipboard(formatGrabContext(payload));
      toast("当前页面无法截取元素图片，已复制元素上下文");
    },
    [toast],
  );

  const handleAttachGrabToAgent = useCallback(
    async (payload: ElementGrabPayload) => {
      const text = formatGrabContext(payload);
      if (onSendToAgent) {
        const res = await onSendToAgent(text, {
          imageDataUrl: payload.screenshot?.dataUrl,
        });
        if (res !== false) {
          setGrabState((prev) => transitionGrabMode(prev, { type: "reset" }).state);
          return;
        }
      }
      void copyToClipboard(text);
      toast("已复制元素上下文，可直接粘贴给 Agent");
      setGrabState((prev) => transitionGrabMode(prev, { type: "reset" }).state);
    },
    [onSendToAgent, toast],
  );

  const toggleGrabIntent = useCallback((intent: "copy" | "annotate") => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    setMorePos(null);
    setHistoryPos(null);
    setEditingAnnotationId(null);
    setTrayExpanded(false);
    setGrabState((prev) => {
      const next = transitionGrabMode(prev, { type: "toggle", intent }).state;
      trackBrowserToolAction({
        engine,
        tool: intent === "annotate" ? "annotate" : "grab",
        phase: "ok",
        detail: next.status === "armed" ? "arm" : "disarm",
      });
      return next;
    });
  }, []);

  const disarmGrab = useCallback(() => {
    setHoveredPayload(null);
    setGrabState((prev) => transitionGrabMode(prev, { type: "reset" }).state);
  }, []);

  const handlePickAtPoint = useCallback(
    async ({ x, y, viaContextMenu }: { x: number; y: number; viaContextMenu: boolean }) => {
      const seq = ++pickSeqRef.current;
      const safeUrl = sanitizeAnnotationUrl(currentUrlRef.current || "about:blank") || "about:blank";
      let probed: ElementGrabPayload | null = null;
      const raw = await adapterRef.current.evalJson<unknown>(buildElementProbeScript(x, y));
      if (pickSeqRef.current !== seq) return;
      if (raw) {
        probed = sanitizeElementGrabPayload(raw);
      }
      const payload =
        probed ??
        sanitizeElementGrabPayload({
          page: {
            sanitizedUrl: safeUrl,
            title: currentTitleRef.current || "Browser",
            viewportWidth: overlayViewport.viewportWidth ?? 960,
            viewportHeight: 600,
            scrollX: overlayViewport.scrollX,
            scrollY: overlayViewport.scrollY,
            capturedAt: new Date().toISOString(),
          },
          target: {
            tagName: "element",
            selector: `point(${x}, ${y})`,
            elementPath: `viewport > point(${x}, ${y})`,
            fullPath: `viewport > point(${x}, ${y})`,
            cssClasses: "",
            textSnippet: "",
            selectedText: "",
            htmlSnippet: "",
            sourceFile: "",
            reactComponents: "",
            nearbyElements: [],
            isFixed: false,
            attributes: {},
            accessibility: { role: "", accessibleName: "" },
            rectViewport: { x: Math.max(0, x - 24), y: Math.max(0, y - 16), width: 48, height: 32 },
            rectPage: {
              x: Math.max(0, x - 24) + overlayViewport.scrollX,
              y: Math.max(0, y - 16) + overlayViewport.scrollY,
              width: 48,
              height: 32,
            },
            computedStyles: {},
          },
          nearbyText: [],
          ancestorPath: [],
          screenshot: null,
        });
      if (!payload) return;
      await captureBackdropNow();
      if (pickSeqRef.current !== seq) return;
      const tr = transitionGrabMode(grabStateRef.current, { type: "picked", payload, viaContextMenu });
      grabStateRef.current = tr.state;
      setGrabState(tr.state);
      if (tr.effect === "copy-context" && tr.effectPayload && !adapterRef.current.capabilities.isNativeOverlay) {
        handleCopyGrabContext(tr.effectPayload);
      }
    },
    [captureBackdropNow, handleCopyGrabContext, overlayViewport.scrollX, overlayViewport.scrollY, overlayViewport.viewportWidth],
  );

  const handleAddAnnotation = useCallback(
    (input: {
      comment: string;
      intent: AnnotationIntent;
      payload: ElementGrabPayload;
      imagePaths?: string[];
    }) => {
      const id = `ann-${Date.now()}-${++annotationSeqRef.current}`;
      const res = addPageAnnotation(annotationStore, {
        id,
        browserPageId: pageId,
        comment: input.comment,
        intent: input.intent,
        createdAt: new Date().toISOString(),
        payload: input.payload,
        imagePaths: input.imagePaths,
      });
      if (res.ok) {
        setAnnotationStore(res.state);
        setGrabState((prev) => transitionGrabMode(prev, { type: "commit-annotation" }).state);
        toast("已添加页面批注");
      }
      return { ok: res.ok, reason: res.reason };
    },
    [annotationStore, pageId, toast],
  );

  const handleUpdateAnnotation = useCallback(
    (
      annotationId: string,
      patch: { comment?: string; intent?: AnnotationIntent; imagePaths?: string[] },
    ) => {
      setAnnotationStore((prev) => updatePageAnnotation(prev, pageId, annotationId, patch));
    },
    [pageId],
  );

  const handleDeleteAnnotation = useCallback(
    (annotationId: string) => {
      setAnnotationStore((prev) => deletePageAnnotation(prev, pageId, annotationId));
    },
    [pageId],
  );

  const handleClearAnnotations = useCallback(() => {
    setAnnotationStore((prev) => clearPageAnnotations(prev, pageId));
    setEditingAnnotationId(null);
    setTrayExpanded(false);
  }, [pageId]);

  const handleCancelPending = useCallback(() => {
    setGrabState((prev) => transitionGrabMode(prev, { type: "cancel-annotation" }).state);
  }, []);

  const handleSendAnnotationsToAgent = useCallback(
    async (markdown: string, deliveredIds: string[]): Promise<boolean> => {
      if (!markdown.trim()) return false;
      if (deliveredIds.length === 0) {
        void copyToClipboard(markdown);
        toast("已复制批注 Markdown");
        return true;
      }
      if (onSendToAgent) {
        const ok = await onSendToAgent(markdown);
        if (ok !== false) {
          setAnnotationStore((prev) => removeDeliveredAnnotations(prev, pageId, deliveredIds));
          setTrayExpanded(false);
          setEditingAnnotationId(null);
          return true;
        }
        return false;
      }
      void copyToClipboard(markdown);
      setAnnotationStore((prev) => removeDeliveredAnnotations(prev, pageId, deliveredIds));
      setTrayExpanded(false);
      toast(`已复制 ${deliveredIds.length} 条批注 Markdown，可直接粘贴给 Agent`);
      return true;
    },
    [onSendToAgent, pageId, toast],
  );

  // 7-tool Screenshot Markup
  const startMarkupCapture = useCallback(async () => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    trackBrowserToolAction({ engine, tool: "markup", phase: "start" });
    const seq = ++markupSeqRef.current;
    setMarkupCapturing(true);
    setMarkupCaptureError(null);
    setMarkupImageSrc(null);
    // Capture BEFORE hiding WKWebView so macOS takeSnapshot captures live frame cleanly!
    const captured = await adapterRef.current.captureScreenshotPng();
    if (seq !== markupSeqRef.current) return;
    setMarkupCapturing(false);
    setMarkupOpen(true);
    const dur = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    if (captured) {
      setCapturedBackdrop(captured);
      setMarkupImageSrc(captured);
      trackBrowserToolAction({ engine, tool: "markup", phase: "ok", durationMs: dur });
    } else {
      setMarkupCaptureError("未能截取当前浏览器画面，请确认页面已加载后重试");
      trackBrowserToolAction({ engine, tool: "markup", phase: "warn", detail: "capture_empty", durationMs: dur });
    }
  }, []);

  const closeMarkup = useCallback(() => {
    markupSeqRef.current += 1;
    setMarkupCapturing(false);
    setMarkupCaptureError(null);
    setMarkupImageSrc(null);
    setMarkupOpen(false);
  }, []);

  const toggleMarkup = useCallback(() => {
    if (markupOpen || markupCapturing) {
      closeMarkup();
      return;
    }
    setMorePos(null);
    setHistoryPos(null);
    setUrlFocused(false);
    setEditingAnnotationId(null);
    setTrayExpanded(false);
    setFindState((prev) => (prev.open ? closeFindInPage(prev) : prev));
    setGrabState((prev) => (prev.status !== "idle" ? transitionGrabMode(prev, { type: "reset" }).state : prev));
    void startMarkupCapture();
  }, [closeMarkup, markupCapturing, markupOpen, startMarkupCapture]);

  const handleConfirmMarkup = useCallback(
    async (exported: BrowserMarkupExport) => {
      if (onSendToAgent) {
        const safeUrl = sanitizeAnnotationUrl(currentUrlRef.current) || "about:blank";
        const pageTitle = currentTitleRef.current || safeUrl;
        const markdown = [
          "## 浏览器标注截图",
          `- 页面：${pageTitle} (${safeUrl})`,
          `- 尺寸：${exported.width}×${exported.height} · 标注数：${exported.shapeCount}`,
          "",
          `![标注截图](${exported.dataUrl})`,
        ].join("\n");
        const ok = await onSendToAgent(markdown, { imageDataUrl: exported.dataUrl });
        if (ok !== false) {
          closeMarkup();
        }
        return;
      }
      const copied = await copyPngDataUrlToClipboard(exported.dataUrl);
      if (copied) {
        toast("已复制标注截图，可直接粘贴给 Agent");
        closeMarkup();
        return;
      }
      downloadPngDataUrl(exported.dataUrl);
      toast("已保存标注 PNG");
      closeMarkup();
    },
    [closeMarkup, onSendToAgent, toast],
  );

  // Escape while capturing or showing markup capture error
  useEffect(() => {
    if (!markupOpen || markupImageSrc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeMarkup();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeMarkup, markupImageSrc, markupOpen]);

  // DevTools
  const openDevTools = useCallback(async () => {
    const engine = adapterRef.current.kind === "native-wkwebview" ? "native" : "ai";
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    trackBrowserToolAction({ engine, tool: "devtools", phase: "start" });
    try {
      await adapterRef.current.openDevTools();
      const dur = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      trackBrowserToolAction({ engine, tool: "devtools", phase: "ok", durationMs: dur });
    } catch (err) {
      const dur = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
      const msg = (err as Error)?.message || "打开开发者工具失败";
      trackBrowserToolAction({ engine, tool: "devtools", phase: "error", detail: msg, durationMs: dur });
      toast(msg, true);
    }
  }, [toast]);

  // Load-error classification & automatic exponential backoff retry
  const reportLoadError = useCallback(
    (input: {
      errorCode?: number;
      errorDescription?: string;
      url?: string;
      attempt?: number;
    }) => {
      const targetUrl = input.url || currentUrlRef.current || "";
      const info = classifyBrowserLoadFailure({
        errorCode: input.errorCode,
        errorDescription: input.errorDescription,
        url: targetUrl,
      });
      setLoadFailure((prev) => ({
        info,
        url: targetUrl,
        attempt: input.attempt ?? (prev && prev.url === targetUrl ? prev.attempt : 0),
      }));
    },
    [],
  );

  const clearLoadFailure = useCallback(() => {
    setLoadFailure(null);
  }, []);

  const retryLoadFailure = useCallback(() => {
    const prev = loadFailureRef.current;
    if (!prev) return;
    loadFailureRef.current = null;
    setLoadFailure(null);
    const targetUrl = prev.url;
    if (targetUrl && targetUrl !== "about:blank") {
      void Promise.resolve(onNavigateUrl(targetUrl)).catch(() => {});
    } else {
      void adapterRef.current.reload(true).catch(() => {});
    }
  }, [onNavigateUrl]);

  useEffect(() => {
    if (!loadFailure || !loadFailure.info.autoRetryable || loadFailure.attempt >= 5) return;
    const delayMs = nextLoadRetryDelayMs(loadFailure.attempt);
    const timer = window.setTimeout(() => {
      const targetUrl = loadFailure.url;
      setLoadFailure((prev) =>
        prev && prev.url === targetUrl ? { ...prev, attempt: prev.attempt + 1 } : prev,
      );
      if (targetUrl && targetUrl !== "about:blank") {
        void adapterRef.current.navigate(targetUrl).catch(() => {});
      } else {
        void adapterRef.current.reload(true).catch(() => {});
      }
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [loadFailure]);

  // Unified cross-platform keyboard shortcuts
  useEffect(() => {
    if (!active || disabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      const root = rootRef?.current;
      const target = e.target as Node | null;
      const insideRoot = Boolean(root && target && root.contains(target));
      const targetIsBody = typeof document !== "undefined" && (target === document.body || target === document.documentElement);
      if (!insideRoot && !targetIsBody) return;

      // Grab mode C / S / Escape shortcuts
      if (!markupOpen && grabState.status !== "idle") {
        const lower = e.key.toLowerCase();
        if (
          (e.key === "Escape" || (!e.metaKey && !e.ctrlKey && !e.altKey && (lower === "c" || lower === "s"))) &&
          !isEditableKeyboardTarget(e.target)
        ) {
          const shortcutKey: "c" | "s" | "Escape" =
            e.key === "Escape" ? "Escape" : lower === "c" ? "c" : "s";
          const tr = transitionGrabMode(grabState, {
            type: "shortcut",
            key: shortcutKey,
            hoveredPayload,
          });
          if (tr.effect !== "none" || tr.state !== grabState) {
            e.preventDefault();
            e.stopPropagation();
            setGrabState(tr.state);
            if (tr.effect === "copy-context" && tr.effectPayload) {
              handleCopyGrabContext(tr.effectPayload);
            } else if (tr.effect === "copy-screenshot" && tr.effectPayload) {
              void handleCopyGrabScreenshot(tr.effectPayload);
            }
            return;
          }
        }
      }

      const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
      const hasNonCollapsedSelection = Boolean(sel && !sel.isCollapsed && sel.toString().length > 0);
      const cmd = matchBrowserShortcut(
        {
          key: e.key,
          code: e.code,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          repeat: e.repeat,
          isEditableTarget: isEditableKeyboardTarget(e.target),
          hasNonCollapsedSelection,
          markupActive: markupOpen,
        },
        resolveShortcutPlatform(),
      );
      if (!cmd) return;

      e.preventDefault();
      e.stopPropagation();
      if (cmd.startsWith("browser.selectSubTab:")) {
        const idx = Number.parseInt(cmd.slice("browser.selectSubTab:".length), 10);
        if (Number.isFinite(idx) && idx >= 1) {
          if (onSelectSubTabIndex) {
            onSelectSubTabIndex(idx);
          } else {
            const targetTab = openTabs[idx - 1];
            if (targetTab && onSelectOpenTab) {
              onSelectOpenTab(targetTab.tabId);
            }
          }
        }
        return;
      }
      switch (cmd) {
        case "browser.focusAddressBar": {
          const input = urlFormRef?.current?.querySelector("input");
          input?.focus();
          input?.select();
          break;
        }
        case "browser.find":
          openFind();
          break;
        case "browser.reload":
          void adapterRef.current.reload(false).catch(() => {});
          break;
        case "browser.hardReload":
          void adapterRef.current.reload(true).catch(() => {});
          break;
        case "browser.back":
          void adapterRef.current.back().catch(() => {});
          break;
        case "browser.forward":
          void adapterRef.current.forward().catch(() => {});
          break;
        case "browser.showHistory":
          toggleHistoryPopover();
          break;
        case "browser.zoomIn":
          applyZoom("in");
          break;
        case "browser.zoomOut":
          applyZoom("out");
          break;
        case "browser.zoomReset":
          applyZoom("reset");
          break;
        case "browser.grabElement":
          toggleGrabIntent("copy");
          break;
        case "browser.annotateElement":
          toggleGrabIntent("annotate");
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    applyZoom,
    disabled,
    grabState,
    handleCopyGrabContext,
    handleCopyGrabScreenshot,
    hoveredPayload,
    markupOpen,
    onSelectOpenTab,
    onSelectSubTabIndex,
    openFind,
    openTabs,
    rootRef,
    toggleGrabIntent,
    toggleHistoryPopover,
    urlFormRef,
  ]);

  // Expose helper to select an open tab suggestion
  useEffect(() => {
    void onSelectOpenTab;
  }, [onSelectOpenTab]);

  return {
    address,
    setAddress,
    urlFocused,
    setUrlFocused,
    omniboxActiveIdx,
    setOmniboxActiveIdx,
    omniboxSuggestions,
    urlSuggestionsOpen,
    submitAddress,

    historyState,
    historyPos,
    setHistoryPos,
    historyBtnRef,
    toggleHistoryPopover,
    removeHistoryEntry: removeSharedBrowserHistory,
    undoRemoveHistory: undoRemoveSharedBrowserHistory,
    clearHistory: clearSharedBrowserHistory,

    morePos,
    setMorePos,
    moreBtnRef,
    moreMenuRef,
    toggleMoreMenu,

    findState,
    openFind,
    toggleFind,
    closeFind,
    setFindQueryText,
    commitFindQuery,
    findNext,
    findPrev,

    zoom,
    applyZoom,
    viewportPresetId,
    setViewportPresetId,
    activeViewportPreset,
    currentOrigin,
    activeSiteColorScheme,
    setSiteColorSchemeMode,
    toolbarOverflow,
    collapsedStages,

    grabState,
    hoveredPayload,
    annotationStore,
    pageAnnotations,
    annotationLimitReached,
    editingAnnotationId,
    setEditingAnnotationId,
    trayExpanded,
    setTrayExpanded,
    overlayViewport,
    toggleGrabIntent,
    disarmGrab,
    handlePickAtPoint,
    handleAddAnnotation,
    handleUpdateAnnotation,
    handleDeleteAnnotation,
    handleClearAnnotations,
    handleCancelPending,
    handleCopyGrabContext,
    handleCopyGrabScreenshot,
    handleAttachGrabToAgent,
    handleSendAnnotationsToAgent,

    markupOpen,
    markupImageSrc,
    markupCapturing,
    markupCaptureError,
    toggleMarkup,
    closeMarkup,
    retryMarkupCapture: startMarkupCapture,
    handleConfirmMarkup,

    openDevTools,

    loadFailure,
    reportLoadError,
    clearLoadFailure,
    retryLoadFailure,

    annotationCardOpen,
    grabSheetOpen,
    overlayBlocksNativeSurface,
    frozenBackdropSrc,
    captureBackdropNow,
    resyncGuestOverlays,
  };
}
