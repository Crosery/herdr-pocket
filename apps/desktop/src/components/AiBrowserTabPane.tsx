import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  AlertTriangle,
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Clock,
  Code2,
  Columns2,
  Copy,
  Crosshair,
  Download,
  ExternalLink,
  FileText,
  Gauge,
  Globe,
  Hand,
  LayoutGrid,
  MessageSquarePlus,
  Minus,
  Monitor,
  Moon,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Shield,
  Smartphone,
  Sparkles,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type {
  BrowserNetworkBodyResult,
  BrowserNetworkEntry,
  BrowserSpaceSummary,
  PortalFramePayload,
  PortalInputAction,
  PortalItem,
} from "@herdr-pocket/protocol";
import { copyToClipboard, detectPlatform, pickSpaceCefTab } from "../lib/bridge";
import {
  addPageAnnotation,
  buildAnnotationMarkerBridgePayload,
  clearPageAnnotations,
  createAnnotationStoreState,
  createGrabModeState,
  deletePageAnnotation,
  formatGrabContext,
  getPageAnnotations,
  isPageAnnotationLimitReached,
  removeDeliveredAnnotations,
  resolveTargetViewportRect,
  sanitizeAnnotationUrl,
  sanitizeElementGrabPayload,
  transitionGrabMode,
  updatePageAnnotation,
  type AnnotationIntent,
  type ElementGrabPayload,
  type GrabModeState,
  type OverlayViewportState,
} from "../lib/browserAnnotations";
import {
  VIEWPORT_PRESETS,
  aiBrowserViewport,
  applyFindInPageResult,
  clampZoomFactor,
  classifyBrowserLoadFailure,
  closeFindInPage,
  commitDebouncedFindQuery,
  createFindInPageState,
  createToolbarOverflowState,
  formatViewportSizeBadge,
  formatZoomBadge,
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
  stepZoomFactor,
  type BrowserLoadFailureClassification,
  type SiteColorScheme,
} from "../lib/browserUx";
import {
  buildClearFindScript,
  buildColorSchemeScript,
  buildGuestPinsFromAnnotations,
  buildGuestPinsSyncScript,
} from "../lib/browserEngineAdapter";
import {
  formatScenarioReproReport,
  trackBrowserActBreakdown,
  trackBrowserCursorState,
  trackBrowserEngineSelection,
  trackBrowserStageGeometry,
  trackBrowserToolAction,
} from "../lib/browserDiagTelemetry";
import { useDisplayRefreshRate } from "../lib/displayRefreshRate";
import { registerNativeBrowserSurface } from "../lib/aiBrowserPip";
import {
  readPortalAiBrowserPages,
  resolveActiveBrowserPages,
  shouldDispatchSiteColorSchemeSync,
} from "../lib/browserTabBadges";
import { createUserBrowserSpace } from "../lib/browserSpaces";
import {
  detectUnsupportedHtml5PlayerText,
  isProprietaryMediaUrl,
  selectLocalAiBrowserMode,
} from "../lib/browserMediaCompat";
import { autoCookieSync, isBlankEphemeralSpace } from "../lib/autoCookieSync";
import { clientConfigStore, setConfig } from "../lib/config";
import { useLocalHostDeviceId } from "../lib/fonts";
import {
  native,
  type CefDownload,
  type CefJsDialogPrompt,
  type CefRuntimeInstallStatus,
  type CefTabSummary,
} from "../lib/native";
import {
  RESIZE_HYSTERESIS_PX,
  createFrameDimensionGuard,
  shouldCommitResizedMeasurement,
} from "../lib/browserPreviewGuard";
import {
  portalStore,
  selectPortalFrame,
  selectPortalItem,
  subscribeHostPortals,
  subscribePortalFrameDirect,
  subscribePortalFrames,
} from "../lib/portalClient";
import {
  computePortalFrameRect,
  guestRectToStageRect,
  stagePointToGuestPoint,
  type ContainedFrameRect,
  type StageFrameMetrics,
} from "../lib/portalStageCoords";
import { ensureDirectLinkNow, rpcCall } from "../lib/relay";
import {
  extractSingleLineSelection,
  isPaneElementActive,
  PANE_FIND_EVENT,
  registerActivePaneFind,
  type PaneFindEventDetail,
} from "../lib/paneFind";
import { liveStore } from "../lib/store";
import { openBrowserHub, openNativeBrowserSpaceTab } from "../shell/shellStore";
import {
  AiBrowserCursorOverlay,
  isAiCursorOverlayVisible,
  projectCursorToStage,
} from "./AiBrowserCursorOverlay";
import { AiBrowserCursorTrailLayer, CURSOR_TRAIL_EPHEMERAL_HOLD_MS } from "./AiBrowserCursorTrailLayer";
import { BrowserAnnotationOverlay } from "./BrowserAnnotationOverlay";
import { BrowserFindBar } from "./BrowserFindBar";
import {
  BrowserHistoryPopover,
  clearSharedBrowserHistory,
  recordSharedBrowserHistory,
  removeSharedBrowserHistory,
  sharedBrowserHistoryStore,
  undoRemoveSharedBrowserHistory,
} from "./BrowserHistoryPopover";
import { BrowserMarkupOverlay, type BrowserMarkupExport } from "./BrowserMarkupOverlay";
import { browserHubCacheStore } from "./BrowserSpacesHub";
import { BrowserTabIndexStrip } from "./BrowserTabIndexStrip";
import { CookieImportButton } from "./CookieImport";
import {
  PocketBadge,
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketModal,
  fs,
  overlayStore,
  useToast,
} from "./PocketUI";
import { PortalRemoteStage, type StageStreamMetrics } from "./PortalRemoteStage";
import "../styles/ai-browser.css";

type NetFilterTab = "all" | "xhr" | "doc";
type NetDetailTab = "body" | "headers";

/** Host part of a page origin for dialog titles (`https://a.example:8443` -> `a.example:8443`). */
function hostOf(origin?: string): string {
  if (!origin) return "";
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

function formatBytes(n?: number): string {
  if (!n || n <= 0) return "-";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function shortNetPath(rawUrl: string): { path: string; host: string } {
  try {
    const u = new URL(rawUrl);
    return {
      path: `${u.pathname}${u.search}` || "/",
      host: u.host,
    };
  } catch {
    return { path: rawUrl, host: "" };
  }
}

function prettyBody(body: BrowserNetworkBodyResult): string {
  if (body.json !== undefined) {
    try {
      return JSON.stringify(body.json, null, 2);
    } catch {
      // fall through to raw body
    }
  }
  const raw = body.body || "";
  const trimmed = raw.trim();
  if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && trimmed.length < 400_000) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      // not JSON
    }
  }
  return body.base64Encoded ? `[Base64 · ${raw.length} chars]\n${raw.slice(0, 600)}` : raw || "(响应体为空)";
}

const SITE_SCHEMES_STORAGE_KEY = "herdr-pocket:browser-site-schemes:v1";
const AIB_LOCAL_STREAM_MAX_WIDTH = 3840;
const AIB_LOCAL_STREAM_QUALITY = 88;
const AIB_DIRECT_STREAM_FPS = 60;
const AIB_DIRECT_STREAM_MAX_WIDTH = 2560;
const AIB_DIRECT_STREAM_QUALITY = 82;
const AIB_RELAY_STREAM_FPS = 30;
const AIB_RELAY_STREAM_MAX_WIDTH = 1280;
const AIB_RELAY_STREAM_QUALITY = 62;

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

function resolveShortcutPlatform(): "darwin" | "win32" | "linux" {
  const p = detectPlatform();
  if (p === "macos") return "darwin";
  if (p === "windows") return "win32";
  return "linux";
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

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"]'));
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(""));
}

function normalizeImageDataUrl(raw: string | null | undefined, fallbackMime = "image/png"): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(trimmed)) return trimmed;
  if (/^blob:/i.test(trimmed)) return trimmed;
  return `data:${fallbackMime};base64,${trimmed}`;
}

async function copyDataUrlPngToClipboard(dataUrl: string): Promise<boolean> {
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

function triggerPngDownload(dataUrl: string): void {
  if (typeof document === "undefined") return;
  const link = document.createElement("a");
  link.href = dataUrl;
  link.download = `browser-markup-${Date.now()}.png`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function computeCenteredCefBounds(
  rect: { x: number; y: number; width: number; height: number },
  preset: { width: number; height: number } | null,
): { x: number; y: number; width: number; height: number } {
  if (!preset) return rect;
  const w = Math.max(120, Math.min(Math.round(rect.width), preset.width));
  const h = Math.max(120, Math.min(Math.round(rect.height), preset.height));
  const x = Math.round(rect.x + Math.max(0, (rect.width - w) / 2));
  const y = Math.round(rect.y + Math.max(0, (rect.height - h) / 2));
  return { x, y, width: w, height: h };
}

async function cropElementPngDataUrl(
  baseDataUrl: string,
  rectViewport: { x: number; y: number; width: number; height: number } | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
): Promise<string> {
  if (
    !rectViewport ||
    rectViewport.width < 2 ||
    rectViewport.height < 2 ||
    typeof document === "undefined" ||
    typeof Image === "undefined"
  ) {
    return baseDataUrl;
  }
  const canvas = document.createElement("canvas");
  if (!canvas || typeof canvas.getContext !== "function") return baseDataUrl;
  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const iw = img.naturalWidth || img.width;
        const ih = img.naturalHeight || img.height;
        if (iw < 4 || ih < 4) {
          resolve(baseDataUrl);
          return;
        }
        const scaleX = viewportWidth > 0 ? iw / viewportWidth : 1;
        const scaleY = viewportHeight > 0 ? ih / viewportHeight : 1;
        const pad = 8;
        const sx = Math.max(0, Math.floor((rectViewport.x - pad) * scaleX));
        const sy = Math.max(0, Math.floor((rectViewport.y - pad) * scaleY));
        const sw = Math.min(iw - sx, Math.max(4, Math.ceil((rectViewport.width + pad * 2) * scaleX)));
        const sh = Math.min(ih - sy, Math.max(4, Math.ceil((rectViewport.height + pad * 2) * scaleY)));
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(baseDataUrl);
          return;
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        const cropped = canvas.toDataURL("image/png");
        resolve(cropped.startsWith("data:image/png;base64,") ? cropped : baseDataUrl);
      } catch {
        resolve(baseDataUrl);
      }
    };
    img.onerror = () => resolve(baseDataUrl);
    img.src = baseDataUrl;
  });
}

function buildElementProbeScript(px: number, py: number): string {
  return `(() => {
    const el = document.elementFromPoint(${Math.round(px)}, ${Math.round(py)});
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const attrs = {};
    for (const a of Array.from(el.attributes || [])) {
      attrs[a.name] = a.value;
    }
    const buildSel = (node) => {
      if (node.id) return "#" + CSS.escape(node.id);
      const tag = node.tagName.toLowerCase();
      const cls = typeof node.className === "string"
        ? node.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => "." + CSS.escape(c)).join("")
        : "";
      return tag + cls;
    };
    const ancestors = [];
    const fullParts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && fullParts.length < 12) {
      const part = buildSel(cur);
      fullParts.unshift(part);
      if (cur !== el && ancestors.length < 10) ancestors.unshift(part);
      cur = cur.parentElement;
    }
    const nearbyText = [];
    const nearbyElements = [];
    if (el.parentElement) {
      for (const sib of Array.from(el.parentElement.children)) {
        if (sib === el) continue;
        const txt = (sib.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 120);
        if (txt && nearbyText.length < 6) nearbyText.push(txt);
        if (nearbyElements.length < 6) nearbyElements.push(buildSel(sib));
      }
    }
    const selObj = window.getSelection ? window.getSelection() : null;
    return {
      page: {
        sanitizedUrl: window.location.href,
        title: document.title || "",
        viewportWidth: window.innerWidth || 0,
        viewportHeight: window.innerHeight || 0,
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
        capturedAt: new Date().toISOString(),
      },
      target: {
        tagName: el.tagName.toLowerCase(),
        selector: buildSel(el),
        elementPath: fullParts.slice(-4).join(" > "),
        fullPath: fullParts.join(" > "),
        cssClasses: typeof el.className === "string" ? el.className.trim() : "",
        textSnippet: (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 200),
        selectedText: selObj ? String(selObj).trim().slice(0, 500) : "",
        htmlSnippet: (el.outerHTML || "").slice(0, 4096),
        sourceFile: "",
        reactComponents: "",
        nearbyElements,
        isFixed: cs.position === "fixed" || cs.position === "sticky",
        attributes: attrs,
        accessibility: {
          role: el.getAttribute("role") || "",
          accessibleName: el.getAttribute("aria-label") || el.getAttribute("title") || "",
        },
        rectViewport: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        rectPage: {
          x: rect.left + (window.scrollX || 0),
          y: rect.top + (window.scrollY || 0),
          width: rect.width,
          height: rect.height,
        },
        computedStyles: {
          display: cs.display,
          position: cs.position,
          width: cs.width,
          height: cs.height,
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          fontSize: cs.fontSize,
          lineHeight: cs.lineHeight,
        },
      },
      nearbyText,
      ancestorPath: ancestors,
      screenshot: null,
    };
  })()`;
}

function buildFindScript(query: string, stepOffset: number): string {
  const safeQuery = JSON.stringify(query);
  return `(() => {
    const q = ${safeQuery}.toLowerCase();
    if (!q) return { activeMatch: 0, totalMatches: 0 };
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    const hits = [];
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue || "";
      const lower = text.toLowerCase();
      let idx = lower.indexOf(q);
      while (idx !== -1 && hits.length < 500) {
        hits.push({ node, idx });
        idx = lower.indexOf(q, idx + q.length);
      }
    }
    if (hits.length === 0) return { activeMatch: 0, totalMatches: 0 };
    const prevIdx = typeof window.__pocketFindIdx === "number" ? window.__pocketFindIdx : -1;
    const nextIdx = ${stepOffset === 0 ? "0" : `(prevIdx + ${stepOffset} + hits.length) % hits.length`};
    window.__pocketFindIdx = nextIdx;
    const hit = hits[nextIdx];
    try {
      const range = document.createRange();
      range.setStart(hit.node, hit.idx);
      range.setEnd(hit.node, hit.idx + q.length);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (hit.node.parentElement && hit.node.parentElement.scrollIntoView) {
        hit.node.parentElement.scrollIntoView({ block: "center", inline: "nearest" });
      }
    } catch {}
    return { activeMatch: nextIdx + 1, totalMatches: hits.length };
  })()`;
}

function describeLoadFailure(info: BrowserLoadFailureClassification): string {
  switch (info.kind) {
    case "dev-server-not-running":
      return `本地开发服务 ${info.host || "localhost"} 尚未就绪，正在自动重试`;
    case "connection-refused":
      return `无法连接到 ${info.host || "目标服务器"}（连接被拒绝）`;
    case "dns-not-found":
      return `找不到域名 ${info.host || "目标主机"}（DNS 解析失败）`;
    case "offline":
      return "当前处于离线状态，恢复联网后将自动重试";
    case "timeout":
      return `连接 ${info.host || "页面"} 超时，将自动重试`;
    case "connection-reset":
      return `与 ${info.host || "服务器"} 的连接被重置，将自动重试`;
    case "certificate-error":
      return `${info.host || "此站点"} 的 TLS 证书不受信任`;
    case "blocked":
      return "该请求已被安全策略拦截";
    case "guest-crashed":
      return "浏览器渲染进程已异常退出，请刷新恢复";
    default:
      return "页面加载失败，请稍后重试";
  }
}

export function AiBrowserTabPane({
  hostId,
  spaceId,
  portalId,
  title,
  active = true,
  onSplitBeside,
  onClosedSpace,
  onSendToAgent,
  onMarkupConfirm,
  markupActive: markupActiveProp,
  onRequestMarkup,
  renderMarkupSlot,
}: {
  hostId: string;
  spaceId: string;
  portalId?: string;
  title: string;
  /** Whether this pane's tab is currently visible & active (gates native CEF NSView occlusion). */
  active?: boolean;
  onSplitBeside?: () => void;
  onClosedSpace?: () => void;
  /** Optional callback delivering formatted annotation Markdown or markup directly to the paired agent composer. */
  onSendToAgent?: (markdown: string, opts?: { imageDataUrl?: string }) => Promise<boolean> | boolean;
  /** Optional callback receiving the composited PNG markup export when user confirms in the default overlay. */
  onMarkupConfirm?: (result: BrowserMarkupExport) => Promise<boolean> | boolean | void;
  /** Clean post-merge slot: indicates when screenshot markup overlay is active so shortcuts pause. */
  markupActive?: boolean;
  /** Clean post-merge callback to toggle the screenshot markup overlay. */
  onRequestMarkup?: () => void;
  /** Clean post-merge render slot inside the browser stage for the screenshot markup overlay. */
  renderMarkupSlot?: ReactNode;
}) {
  const toast = useToast();
  const localHostId = useLocalHostDeviceId();
  const resolvedPortalId = portalId || `ptl-aib-${spaceId}`;
  // Subscribe only to lightweight metadata — never to `framesById`, so high-FPS frames cause zero React re-renders.
  const portalItem = portalStore.use((s) => selectPortalItem(s, hostId, resolvedPortalId));
  const livePageLabel = portalItem?.aiBrowserPageLabel;
  const livePageLabelRef = useRef(livePageLabel);
  livePageLabelRef.current = livePageLabel;
  const isDirectLink = liveStore.use((s) => Boolean(s.direct[hostId]));
  const directLinkKind = liveStore.use((s) => s.directMeta[hostId]?.linkKind ?? null);
  const isStrictLocalHost = Boolean(localHostId && hostId === localHostId);
  const isLocalHost = Boolean(isStrictLocalHost || directLinkKind === "local");
  const isRemoteHost = Boolean(localHostId && hostId !== localHostId && directLinkKind !== "local");
  const overlays = overlayStore.use((s) => s.open);
  const statusSeqRef = useRef(0);
  const netListSeqRef = useRef(0);
  const bodySeqRef = useRef(0);
  const pickSeqRef = useRef(0);
  const busyOpCountRef = useRef(0);

  useEffect(() => {
    statusSeqRef.current += 1;
    netListSeqRef.current += 1;
    bodySeqRef.current += 1;
    pickSeqRef.current += 1;
    return () => {
      statusSeqRef.current += 1;
      netListSeqRef.current += 1;
      bodySeqRef.current += 1;
      pickSeqRef.current += 1;
    };
  }, [hostId, spaceId]);

  // Standalone CEF 158 native engine state (Desktop local host only)
  const [cefStatus, setCefStatus] = useState<CefRuntimeInstallStatus | null>(null);
  const [cefTab, setCefTab] = useState<CefTabSummary | null>(null);
  const displayHz = useDisplayRefreshRate();
  const lastEngineSelectDiagRef = useRef("");
  const [cefSurfaceAttached, setCefSurfaceAttached] = useState(false);
  const [cefInstalling, setCefInstalling] = useState(false);
  const [cefBackdropSrc, setCefBackdropSrc] = useState<string | null>(null);
  const cefBackdropBusyRef = useRef(false);
  const [docHidden, setDocHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));
  const cefTabIdRef = useRef<string | null>(null);
  cefTabIdRef.current = cefTab?.tabId ?? null;
  const cefTabRef = useRef<CefTabSummary | null>(null);
  cefTabRef.current = cefTab;
  const lastCefGeomDiagRef = useRef("");
  const lastAibCursorDiagRef = useRef("");
  const [navSeq, setNavSeq] = useState(0);
  const [remoteCursorStyle, setRemoteCursorStyle] = useState<string>("default");
  const lastCursorProbeAtRef = useRef(0);
  const cursorProbeInFlightRef = useRef(false);
  // A page dialog (alert/confirm/prompt/leave page) waiting for the person, and the tab's downloads.
  const [cefDialog, setCefDialog] = useState<CefJsDialogPrompt | null>(null);
  const [cefDialogText, setCefDialogText] = useState("");
  const cefDialogIdRef = useRef<number | null>(null);
  const [cefDownloads, setCefDownloads] = useState<CefDownload[]>([]);
  const [seenDownloadId, setSeenDownloadId] = useState<number | null>(null);

  // Immediately establish local loopback direct link so local AI Chromium streams at full 45fps without relay bottleneck.
  useEffect(() => {
    if (isLocalHost && !isDirectLink) {
      ensureDirectLinkNow(hostId);
    }
  }, [hostId, isDirectLink, isLocalHost]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Probe & auto-start local CEF 158 engine when installed; re-attach existing tab for this spaceId.
  useEffect(() => {
    if (!isLocalHost || !native.cefSupported()) return;
    let alive = true;
    const boot = async () => {
      let st = await native.cefEngineStatus().catch(() => null);
      if (!alive || !st) return;
      // Avoid spawning a codec-less standalone CEF process when hostd System Chrome (with H.264/AAC)
      // is already enabled; keep auto-start when CEF ships proprietary codecs or hostd AI browser is off.
      const hostdAiEnabled = Boolean(clientConfigStore.get().config.plugins.aiBrowser);
      if (st.installed && !st.running && (st.proprietaryCodecs !== false || !hostdAiEnabled)) {
        st = await native.cefEngineStart().catch(() => st);
      }
      if (!alive || !st) return;
      setCefStatus(st);
      if (st.running) {
        if (!clientConfigStore.get().config.plugins.aiBrowser) {
          void setConfig("plugins.aiBrowser", true).catch(() => undefined);
        }
        const tabs = await native.cefTabList().catch(() => []);
        if (!alive) return;
        const existing = pickSpaceCefTab(tabs, spaceId, livePageLabelRef.current);
        if (existing) {
          setCefTab(existing);
          if (existing.url && existing.url !== "about:blank") {
            setUrlDraft(existing.url);
          }
        }
      }
    };
    void boot();
    const offProgress = native.onCefProgress((ev) => {
      if (!alive) return;
      setCefStatus((prev) =>
        prev
          ? {
              ...prev,
              downloading: ev.downloading,
              progress: ev.progress,
              stage: ev.stage,
              error: ev.error,
            }
          : prev,
      );
      if (!ev.downloading) {
        void native.cefEngineStatus().then((st) => {
          if (alive && st) setCefStatus(st);
        });
      }
    });
    return () => {
      alive = false;
      offProgress();
    };
  }, [isLocalHost, spaceId]);

  // Detach native macOS NSView surface on unmount (tab stays alive in CEF for instant switch-back).
  useEffect(() => {
    return () => {
      const tid = cefTabIdRef.current;
      if (tid && native.cefSupported()) {
        void native.cefSurfaceDetach(tid);
      }
    };
  }, []);

  const [space, setSpace] = useState<BrowserSpaceSummary | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [urlFocused, setUrlFocused] = useState(false);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [showStreamStats, setShowStreamStats] = useState(false);
  const [streamMetrics, setStreamMetrics] = useState<StageStreamMetrics>({ fps: 0, kbps: 0 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [morePos, setMorePos] = useState<{ left: number; top: number } | null>(null);
  const [finishConfirmOpen, setFinishConfirmOpen] = useState(false);

  // Browser UX parity state: find-in-page, viewport preset, per-site color scheme, history, overflow, load recovery
  const historyState = sharedBrowserHistoryStore.use((s) => s);
  const [historyPos, setHistoryPos] = useState<{ left: number; top: number } | null>(null);
  const [findState, setFindState] = useState(() => createFindInPageState(0));
  const findRegId = useId();
  const findRequestSeqRef = useRef(0);
  const [viewportPresetId, setViewportPresetId] = useState<string>("default");
  const [siteColorSchemes, setSiteColorSchemes] = useState<Record<string, SiteColorScheme>>(loadSiteColorSchemes);
  const [toolbarOverflow, setToolbarOverflow] = useState(createToolbarOverflowState);
  const [loadFailure, setLoadFailure] = useState<{
    info: BrowserLoadFailureClassification;
    url: string;
    attempt: number;
  } | null>(null);
  const [omniboxActiveIdx, setOmniboxActiveIdx] = useState(0);

  // Element Grab & DOM Design-Feedback Annotations state
  const [annotationStore, setAnnotationStore] = useState(createAnnotationStoreState);
  const [grabState, setGrabState] = useState<GrabModeState>(createGrabModeState);
  const [hoveredPayload, setHoveredPayload] = useState<ElementGrabPayload | null>(null);
  const hoverProbeSeqRef = useRef(0);
  const lastHoverProbeAtRef = useRef(0);
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [overlayViewport, setOverlayViewport] = useState<OverlayViewportState>({
    scrollX: 0,
    scrollY: 0,
    version: 0,
  });
  const annotationBridgeTokenRef = useRef(`pocket_ann_${spaceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24)}_0123456789abcdef`);
  const annotationIdSeqRef = useRef(0);

  // Screenshot Markup overlay state (supports both controlled `markupActive` and default self-managed mode)
  const isMarkupControlled = markupActiveProp !== undefined;
  const [internalMarkupOpen, setInternalMarkupOpen] = useState(false);
  const effectiveMarkupActive = isMarkupControlled ? Boolean(markupActiveProp) : internalMarkupOpen;
  const hasCustomMarkupSlot = renderMarkupSlot !== undefined && renderMarkupSlot !== null;
  const shouldRenderDefaultMarkup = effectiveMarkupActive && !hasCustomMarkupSlot;
  const [markupImageSrc, setMarkupImageSrc] = useState<string | null>(null);
  const [markupCapturing, setMarkupCapturing] = useState(false);
  const [markupCaptureError, setMarkupCaptureError] = useState<string | null>(null);
  const markupCaptureSeqRef = useRef(0);
  const markupClosingRef = useRef(false);

  // Network Inspector state
  const [netOpen, setNetOpen] = useState(false);
  const [netTab, setNetTab] = useState<NetFilterTab>("all");
  const [netSearch, setNetSearch] = useState("");
  const [netEntries, setNetEntries] = useState<BrowserNetworkEntry[]>([]);
  const [netTotal, setNetTotal] = useState(0);
  const [netLoading, setNetLoading] = useState(false);
  const [selectedReqId, setSelectedReqId] = useState<string | null>(null);
  const [netDetailTab, setNetDetailTab] = useState<NetDetailTab>("body");
  const [selectedBody, setSelectedBody] = useState<BrowserNetworkBodyResult | null>(null);
  const [bodyLoading, setBodyLoading] = useState(false);

  // Stage size & window-relative rect measurement for ghost cursor, viewport sync, and native CEF NSView overlay
  const rootRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const urlFormRef = useRef<HTMLFormElement | null>(null);
  const historyBtnRef = useRef<HTMLButtonElement | null>(null);
  const stageWrapRef = useRef<HTMLDivElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const [stageBox, setStageBox] = useState({ width: 960, height: 540 });
  const [stageRect, setStageRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const lastViewportRef = useRef<{ width: number; height: number; dpr: number } | null>(null);
  const lastPushedViewportRef = useRef<{ width: number; height: number; dpr: number } | null>(null);
  const frameGuardRef = useRef<ReturnType<typeof createFrameDimensionGuard>>(createFrameDimensionGuard());
  const frameGuardPortalKeyRef = useRef<string>(`${hostId}\u0000${resolvedPortalId}`);
  const stableFrameRef = useRef<PortalFramePayload | null>(null);
  const [stablePortalDims, setStablePortalDims] = useState<{ width: number; height: number } | null>(null);
  if (frameGuardPortalKeyRef.current !== `${hostId}\u0000${resolvedPortalId}`) {
    frameGuardPortalKeyRef.current = `${hostId}\u0000${resolvedPortalId}`;
    frameGuardRef.current.reset();
    stableFrameRef.current = null;
    lastPushedViewportRef.current = null;
  }
  const [nowTick, setNowTick] = useState(() => Date.now());

  // Responsive toolbar overflow observer with hysteresis
  useEffect(() => {
    const bar = barRef.current;
    const form = urlFormRef.current;
    if (!bar || !form || typeof ResizeObserver === "undefined") return;
    const measureToolbar = () => {
      const addressWidth = form.getBoundingClientRect().width;
      const overflow = Math.max(0, bar.scrollWidth - bar.clientWidth);
      setToolbarOverflow((prev) => stepToolbarOverflow(prev, { addressWidth, overflow }));
    };
    measureToolbar();
    const ro = new ResizeObserver(measureToolbar);
    ro.observe(bar);
    ro.observe(form);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = stageWrapRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setStageRect((prev) => {
        if (
          prev &&
          Math.abs(Math.round(r.left) - Math.round(prev.x)) < RESIZE_HYSTERESIS_PX &&
          Math.abs(Math.round(r.top) - Math.round(prev.y)) < RESIZE_HYSTERESIS_PX &&
          !shouldCommitResizedMeasurement(
            { width: prev.width, height: prev.height },
            { width: r.width, height: r.height },
            RESIZE_HYSTERESIS_PX,
          )
        ) {
          return prev;
        }
        return { x: r.left, y: r.top, width: r.width, height: r.height };
      });
      if (r.width > 0 && r.height > 0) {
        setStageBox((prev) =>
          shouldCommitResizedMeasurement(prev, { width: r.width, height: r.height }, RESIZE_HYSTERESIS_PX)
            ? { width: Math.round(r.width), height: Math.round(r.height) }
            : prev,
        );
      }
    };
    measure();
    window.addEventListener("resize", measure);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, netOpen, portalItem?.aiBrowserPageLabel, space?.pages.length]);

  // Dismiss "⋯" popover on outside click, Escape, window resize, or global popover-close signal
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

  const refreshStatus = useCallback(async () => {
    const seq = ++statusSeqRef.current;
    try {
      const st = await rpcCall(hostId, "browser.status", {}, 8_000);
      if (statusSeqRef.current !== seq) return;
      const found = st.spaces.find((sp) => sp.id === spaceId) ?? null;
      setSpace(found);
      if (found) {
        const activePg = found.pages.find((p) => p.active) ?? found.pages[0];
        if (activePg?.url && !urlFocused) setUrlDraft(activePg.url);
      }
    } catch {
      // ignore transient errors while reconnecting
    }
  }, [hostId, spaceId, urlFocused]);

  // Keep host portals & browser status fresh (slow fallback poll; live portal events push updates immediately).
  useEffect(() => {
    const stopHost = subscribeHostPortals(hostId);
    if (!active || docHidden) return stopHost;
    void refreshStatus();
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshStatus();
    }, 45_000);
    return () => {
      stopHost();
      clearInterval(timer);
    };
  }, [active, docHidden, hostId, refreshStatus]);

  // Trigger fast status refresh whenever portal metadata changes (activePage, ownership, url)
  useEffect(() => {
    if (!portalItem) return;
    void refreshStatus();
  }, [
    portalItem?.aiBrowserPageLabel,
    portalItem?.aiBrowserOwnership,
    portalItem?.url,
    refreshStatus,
  ]);

  const cefReady = Boolean(isLocalHost && native.cefSupported() && cefStatus?.installed && cefStatus?.running);
  const cefNativeActive = Boolean(cefReady && cefStatus?.nativeSurfaceSupported && cefTab && !cefTab.windowed);

  // Follow the CEF tab hostd shares with the agent (or a locally created CEF tab): it can appear after this pane
  // mounted, and the agent can switch the space to another page. Only the shown tab keeps a native surface.
  useEffect(() => {
    if (!cefReady) return;
    let alive = true;
    void native
      .cefTabList()
      .catch(() => [])
      .then((tabs) => {
        if (!alive) return;
        const picked = pickSpaceCefTab(tabs, spaceId, livePageLabel);
        if (!picked || picked.tabId === cefTabIdRef.current) return;
        const prev = cefTabIdRef.current;
        if (prev) void native.cefSurfaceDetach(prev).catch(() => {});
        setCefTab(picked);
      });
    return () => {
      alive = false;
    };
  }, [cefReady, livePageLabel, Boolean(portalItem), spaceId]);
  const hasLiveSession = Boolean(cefTab || space?.pages.length || portalItem);
  const hasLiveSessionRef = useRef(hasLiveSession);
  hasLiveSessionRef.current = hasLiveSession;

  const hasSpacePages = Boolean(space?.pages.length);

  // Subscribe live CDP frames — skipped when local native CEF 158 SHM surface is presenting directly,
  // or when the tab / window is hidden (prevents nonstop background CPU burn when viewing Chat tabs).
  // Local loopback follows the display's full uncapped native refresh rate (60/75/120/144/165/240Hz+ @ 4K);
  // remote P2P streams up to 60fps; remote relay caps at 30fps.
  useEffect(() => {
    if (cefTab) return;
    if (active === false || docHidden) return;
    if (!portalItem && !hasSpacePages) return;
    const localFps = Math.max(60, displayHz);
    const opts = isLocalHost
      ? { fps: localFps, maxWidth: AIB_LOCAL_STREAM_MAX_WIDTH, quality: AIB_LOCAL_STREAM_QUALITY, showCursor: true }
      : isDirectLink
        ? {
            fps: AIB_DIRECT_STREAM_FPS,
            maxWidth: AIB_DIRECT_STREAM_MAX_WIDTH,
            quality: AIB_DIRECT_STREAM_QUALITY,
            showCursor: true,
          }
        : {
            fps: AIB_RELAY_STREAM_FPS,
            maxWidth: AIB_RELAY_STREAM_MAX_WIDTH,
            quality: AIB_RELAY_STREAM_QUALITY,
            showCursor: true,
          };
    return subscribePortalFrames(hostId, resolvedPortalId, opts);
  }, [active, cefTab, displayHz, docHidden, hasSpacePages, hostId, isDirectLink, isLocalHost, portalItem?.id, resolvedPortalId]);

  const activeRef = useRef(active);
  activeRef.current = active;
  const activeViewportPresetRef = useRef<ReturnType<typeof resolveViewportPreset>>(null);

  const pushViewportToHost = useCallback(
    (vp: { width: number; height: number; dpr: number }, opts?: { force?: boolean }) => {
      const clamped = aiBrowserViewport(vp, isLocalHost, isDirectLink);
      if (!hasLiveSessionRef.current) return;
      if (
        !opts?.force &&
        !shouldCommitResizedMeasurement(lastPushedViewportRef.current, clamped, RESIZE_HYSTERESIS_PX)
      ) {
        return;
      }
      lastPushedViewportRef.current = clamped;
      frameGuardRef.current.setExpectedTarget({ width: clamped.width, height: clamped.height });
      void rpcCall(
        hostId,
        "portal.input",
        {
          portalId: resolvedPortalId,
          input: { type: "viewport", width: clamped.width, height: clamped.height, dpr: clamped.dpr },
        },
        4_000,
      ).catch(() => {
        // Ignore transient viewport sync errors without imposing a global blackout.
      });
    },
    [hostId, isDirectLink, isLocalHost, resolvedPortalId],
  );

  const syncViewportToHost = useCallback(
    (vp: { width: number; height: number; dpr: number }) => {
      // Retain the measurement, not a relay-capped value, while loopback is still connecting.
      lastViewportRef.current = vp;
      if (!activeRef.current || activeViewportPresetRef.current) return;
      pushViewportToHost(vp);
    },
    [pushViewportToHost],
  );

  // Sync stage viewport when a space becomes live, active page switches, or ownership transitions.
  useEffect(() => {
    const activePreset = resolveViewportPreset(viewportPresetId);
    if (!active || !hasLiveSession || !lastViewportRef.current || activePreset) return;
    const clamped = aiBrowserViewport(lastViewportRef.current, isLocalHost, isDirectLink);
    lastPushedViewportRef.current = clamped;
    frameGuardRef.current.setExpectedTarget({ width: clamped.width, height: clamped.height });
    void rpcCall(
      hostId,
      "portal.input",
      {
        portalId: resolvedPortalId,
        input: { type: "viewport", width: clamped.width, height: clamped.height, dpr: clamped.dpr },
      },
      4_000,
    ).catch(() => {});
  }, [active, livePageLabel, hasLiveSession, hostId, isDirectLink, isLocalHost, portalItem?.aiBrowserOwnership, portalItem?.id, resolvedPortalId, space?.ownership, viewportPresetId]);

  // Guard incoming direct portal frames against 1-frame aspect/scale echoes (zero per-frame React re-renders).
  useEffect(() => {
    setStablePortalDims(null);
    return subscribePortalFrameDirect(hostId, resolvedPortalId, (incoming) => {
      const incomingW = incoming.logicalWidth && incoming.logicalWidth > 0 ? incoming.logicalWidth : incoming.width;
      const incomingH = incoming.logicalHeight && incoming.logicalHeight > 0 ? incoming.logicalHeight : incoming.height;
      const decision = frameGuardRef.current.evaluate({ width: incomingW, height: incomingH });
      if (decision.accept || !stableFrameRef.current) {
        stableFrameRef.current = incoming;
      }
      if (decision.committed) {
        const nextW = decision.committed.width;
        const nextH = decision.committed.height;
        setStablePortalDims((prev) =>
          prev && prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
        );
      }
    });
  }, [hostId, resolvedPortalId]);

  const cachedHubSpace = browserHubCacheStore.use(
    (s) => (s.spacesByHost[hostId] ?? []).find((sp) => sp.id === spaceId) ?? null,
  );
  const portalPages = useMemo(() => readPortalAiBrowserPages(portalItem), [portalItem]);
  const { pages, activePage } = useMemo(
    () =>
      resolveActiveBrowserPages({
        portalPages,
        portalActiveLabel: portalItem?.aiBrowserPageLabel,
        spacePages: space?.pages,
        cachedPages: cachedHubSpace?.pages,
      }),
    [cachedHubSpace?.pages, portalItem?.aiBrowserPageLabel, portalPages, space?.pages],
  );
  const activePageLabelRef = useRef<string | undefined>(undefined);
  activePageLabelRef.current = activePage?.label;

  const currentUrl = cefTab?.url || portalItem?.url || activePage?.url || "";
  const currentUrlHost = useMemo(() => {
    if (!currentUrl || currentUrl === "about:blank") return undefined;
    try {
      const u = new URL(currentUrl);
      return u.protocol === "http:" || u.protocol === "https:" ? u.hostname : undefined;
    } catch {
      return undefined;
    }
  }, [currentUrl]);
  useEffect(() => {
    if (!urlFocused && currentUrl && currentUrl !== "about:blank") {
      setUrlDraft(currentUrl);
    }
  }, [currentUrl, urlFocused]);

  // Ghost cursor freshness: never resurrect stale space.cursor once portalItem cleared it;
  // keep virtual cursor persistently visible while ownership === "agentWorking".
  const activeCursor = portalItem !== undefined ? portalItem.aiBrowserCursor : space?.cursor;
  useEffect(() => {
    if (!activeCursor) return;
    setNowTick(Date.now());
  }, [activeCursor?.at]);

  // Network Inspector polling when drawer is open
  const fetchNetworkList = useCallback(async () => {
    if (!space?.pages.length && !portalItem) return;
    const seq = ++netListSeqRef.current;
    setNetLoading(true);
    try {
      const resourceTypes =
        netTab === "xhr" ? ["XHR", "Fetch"] : netTab === "doc" ? ["Document"] : undefined;
      const res = await rpcCall(
        hostId,
        "browser.net",
        {
          spaceId,
          page: activePage?.label,
          action: "list",
          ...(netSearch.trim() ? { filter: netSearch.trim() } : {}),
          ...(resourceTypes ? { resourceTypes } : {}),
          limit: 160,
        },
        8_000,
      );
      if (netListSeqRef.current !== seq) return;
      setNetEntries(res.requests ?? []);
      setNetTotal(res.total ?? (res.requests?.length ?? 0));
    } catch {
      // ignore if page is navigating
    } finally {
      if (netListSeqRef.current === seq) {
        setNetLoading(false);
      }
    }
  }, [activePage?.label, hostId, netSearch, netTab, portalItem, space?.pages.length, spaceId]);

  useEffect(() => {
    if (!netOpen || !active || docHidden) return;
    void fetchNetworkList();
    const timer = setInterval(() => void fetchNetworkList(), 1_600);
    return () => clearInterval(timer);
  }, [active, docHidden, fetchNetworkList, netOpen]);

  // Load selected response body lazily
  const selectRequest = useCallback(
    async (entry: BrowserNetworkEntry) => {
      const seq = ++bodySeqRef.current;
      setSelectedReqId(entry.requestId);
      setSelectedBody(null);
      setBodyLoading(true);
      try {
        const res = await rpcCall(
          hostId,
          "browser.net",
          {
            spaceId,
            page: activePage?.label,
            action: "body",
            requestId: entry.requestId,
          },
          10_000,
        );
        if (bodySeqRef.current !== seq) return;
        setSelectedBody(res.body ?? null);
      } catch (err) {
        if (bodySeqRef.current !== seq) return;
        setSelectedBody({
          requestId: entry.requestId,
          url: entry.url,
          status: entry.status,
          mimeType: entry.mimeType,
          base64Encoded: false,
          body: `无法读取响应体：${(err as Error)?.message || "响应体未缓存或已被清理"}`,
        });
      } finally {
        if (bodySeqRef.current === seq) {
          setBodyLoading(false);
        }
      }
    },
    [activePage?.label, hostId, spaceId],
  );

  const runAct = useCallback(
    async (
      opLabel: string,
      params: Parameters<typeof rpcCall<"browser.act">>[2],
      successMsg?: string,
    ) => {
      busyOpCountRef.current += 1;
      setBusyOp(opLabel);
      const startedAt = Date.now();
      try {
        const res = await rpcCall(hostId, "browser.act", { spaceId, actor: "user", ...params }, 30_000);
        trackBrowserActBreakdown({
          engine: cefTabRef.current ? "cef" : "cdp",
          op: params.op,
          ms: Date.now() - startedAt,
          ok: Boolean(res?.ok),
          fastOpen: Boolean(params.fastOpen),
          direct: isDirectLink || isLocalHost,
          spaceId,
        });
        if (res?.ok && successMsg) {
          toast(successMsg);
        } else if (res && !res.ok) {
          toast(res.note || "浏览器操作未成功", true);
        }
        if (res?.ok && (params.op === "reload" || params.op === "back" || params.op === "forward" || params.op === "navigate" || params.op === "open")) {
          setNavSeq((n) => n + 1);
        }
        await refreshStatus();
        return res;
      } catch (err) {
        trackBrowserActBreakdown({
          engine: cefTabRef.current ? "cef" : "cdp",
          op: params.op,
          ms: Date.now() - startedAt,
          ok: false,
          fastOpen: Boolean(params.fastOpen),
          direct: isDirectLink || isLocalHost,
          spaceId,
        });
        toast((err as Error)?.message || "浏览器操作失败", true);
        return null;
      } finally {
        busyOpCountRef.current = Math.max(0, busyOpCountRef.current - 1);
        if (busyOpCountRef.current === 0) {
          setBusyOp(null);
        }
      }
    },
    [hostId, isDirectLink, isLocalHost, refreshStatus, spaceId, toast],
  );

  // Attach native macOS Retina 2x CEF surface when tab has SHM path and stage rect is known.
  useEffect(() => {
    if (!cefReady || !cefStatus?.nativeSurfaceSupported || !cefTab || cefTab.windowed || !cefTab.shmPath) {
      setCefSurfaceAttached(false);
      return;
    }
    if (!stageRect || stageRect.width < 20 || stageRect.height < 20) return;
    let alive = true;
    void native
      .cefSurfaceAttach(cefTab.tabId, cefTab.shmPath, stageRect)
      .then((ok) => {
        if (alive) setCefSurfaceAttached(ok);
      })
      .catch(() => {
        if (alive) setCefSurfaceAttached(false);
      });
    return () => {
      alive = false;
    };
  }, [cefReady, cefStatus?.nativeSurfaceSupported, cefTab?.tabId, cefTab?.shmPath, cefTab?.windowed, Boolean(stageRect && stageRect.width >= 20)]);

  // Page dialogs show only while this pane is on screen; unseen ones are cancelled by the engine.
  const cefOnScreen = Boolean(cefNativeActive && !docHidden && stageRect && stageRect.width >= 20 && stageRect.height >= 20);
  const cefDialogOpen = Boolean(cefDialog && cefOnScreen);

  // Notify workspace-level floating PiP when an OS-native CEF surface occupies the stage (without touching overlayStore).
  useEffect(() => {
    if (!active || !cefOnScreen || !cefSurfaceAttached || overlays > 0 || cefDialogOpen) return;
    return registerNativeBrowserSurface();
  }, [active, cefDialogOpen, cefOnScreen, cefSurfaceAttached, overlays]);

  const activeBrowserPageId = `${spaceId}:${activePage?.label ?? cefTab?.tabId ?? "p1"}`;
  const pageAnnotations = getPageAnnotations(annotationStore, activeBrowserPageId);
  const annotationLimitReached = isPageAnnotationLimitReached(annotationStore, activeBrowserPageId);
  const activeViewportPreset = useMemo(() => resolveViewportPreset(viewportPresetId), [viewportPresetId]);
  activeViewportPresetRef.current = activeViewportPreset;
  const collapsedStages = useMemo(() => getCollapsedToolbarStages(toolbarOverflow), [toolbarOverflow]);
  const currentOrigin = useMemo(() => originOfUrl(currentUrl), [currentUrl]);
  const activeSiteColorScheme = useMemo(
    () => (currentOrigin ? getSiteColorScheme(siteColorSchemes, currentOrigin) : "match"),
    [currentOrigin, siteColorSchemes],
  );
  const omniboxSuggestions = useMemo(() => {
    if (!urlFocused || !urlDraft.trim()) return [];
    const openTabs = (space?.pages ?? []).map((pg) => ({
      tabId: pg.label,
      url: pg.url || "",
      title: pg.title || pg.label,
    }));
    return rankOmniboxSuggestions({
      query: urlDraft,
      openTabs,
      history: historyState.entries,
      limit: 6,
    });
  }, [historyState.entries, space?.pages, urlDraft, urlFocused]);
  const urlSuggestionsOpen = urlFocused && omniboxSuggestions.length > 0;

  const captureCefFrozenBackdrop = useCallback(async () => {
    const currentCef = cefTabRef.current;
    if (!currentCef || !native.cefSupported() || cefBackdropBusyRef.current) return;
    cefBackdropBusyRef.current = true;
    try {
      const png = await native.cefTabFramePng(currentCef.tabId);
      const normalized = normalizeImageDataUrl(png, "image/png");
      if (normalized) setCefBackdropSrc(normalized);
    } catch {
      // ignore transient capture errors
    } finally {
      cefBackdropBusyRef.current = false;
    }
  }, []);

  // Keep native CEF NSView hidden when a blocking modal/popover/card or armed element-pick shield
  // covers the stage (backed by a frozen PNG frame from cefTabFramePng so hiding never flashes blank).
  const annotationBlockingOverlay = Boolean(
    grabState.status === "armed" ||
      grabState.pendingAnnotation ||
      editingAnnotationId ||
      grabState.contextMenuOpen ||
      (grabState.status === "confirming" && grabState.intent === "copy" && grabState.selectedPayload),
  );
  const cefSurfaceVisible = Boolean(
    active &&
      cefNativeActive &&
      cefSurfaceAttached &&
      !cefDialogOpen &&
      overlays === 0 &&
      !morePos &&
      !historyPos &&
      !urlSuggestionsOpen &&
      !effectiveMarkupActive &&
      !hasCustomMarkupSlot &&
      !annotationBlockingOverlay &&
      !loadFailure &&
      !finishConfirmOpen &&
      !docHidden &&
      stageRect &&
      stageRect.width >= 20 &&
      stageRect.height >= 20,
  );
  const showCefFrozenBackdrop = Boolean(
    active && cefNativeActive && cefSurfaceAttached && !cefSurfaceVisible && !docHidden && cefBackdropSrc,
  );

  const prevCefSurfaceVisibleRef = useRef(cefSurfaceVisible);
  useEffect(() => {
    const wasVisible = prevCefSurfaceVisibleRef.current;
    prevCefSurfaceVisibleRef.current = cefSurfaceVisible;
    if (!cefTab || !cefSurfaceAttached) return;
    if (!cefSurfaceVisible && (wasVisible || !cefBackdropSrc) && active && !docHidden) {
      void captureCefFrozenBackdrop();
    }
    void native.cefSurfaceSetVisible(cefTab.tabId, cefSurfaceVisible);
  }, [active, captureCefFrozenBackdrop, cefBackdropSrc, cefSurfaceAttached, cefSurfaceVisible, cefTab?.tabId, docHidden]);

  // Sync NSView frame immediately (centering active viewport presets) and debounce CEF off-screen resize.
  useEffect(() => {
    if (!cefTab || !cefSurfaceVisible || !stageRect) return;
    const targetBounds = computeCenteredCefBounds(stageRect, activeViewportPreset);
    void native.cefSurfaceSetBounds(cefTab.tabId, targetBounds);
    const w = activeViewportPreset ? activeViewportPreset.width : Math.max(240, Math.round(targetBounds.width));
    const h = activeViewportPreset ? activeViewportPreset.height : Math.max(180, Math.round(targetBounds.height));
    const dpr = typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 2) : 2;
    const geomKey = `${Math.round(stageRect.width)}x${Math.round(stageRect.height)}:${targetBounds.width}x${targetBounds.height}:${w}x${h}:${zoom.toFixed(2)}`;
    if (lastCefGeomDiagRef.current !== geomKey) {
      lastCefGeomDiagRef.current = geomKey;
      trackBrowserStageGeometry({
        engine: "cef",
        stageWidth: Math.round(stageRect.width),
        stageHeight: Math.round(stageRect.height),
        frameWidth: targetBounds.width,
        frameHeight: targetBounds.height,
        viewportWidth: w,
        viewportHeight: h,
        dpr,
        zoom,
      });
    }
    const t = setTimeout(() => {
      void native
        .cefTabResize(cefTab.tabId, w, h, dpr)
        .then((next) => setCefTab(next))
        .catch(() => {});
    }, 90);
    return () => clearTimeout(t);
  }, [
    activeViewportPreset,
    cefSurfaceVisible,
    cefTab?.tabId,
    stageRect?.x,
    stageRect?.y,
    stageRect?.width,
    stageRect?.height,
    zoom,
  ]);

  // Apply zoom factor directly to standalone CEF tabs via native.cefTabSetZoom.
  useEffect(() => {
    if (!cefTab || !native.cefSupported()) return;
    void native.cefTabSetZoom(cefTab.tabId, zoom);
  }, [cefTab?.tabId, zoom]);

  // Lightweight loopback status sync while CEF tab is active (keeps URL, title, back/forward fresh).
  useEffect(() => {
    if (!cefTab || !active || docHidden) return;
    let alive = true;
    let pending = false;
    const poll = () => {
      if (pending) return;
      if (typeof document !== "undefined" && document.hidden) return;
      pending = true;
      void native
        .cefTabList()
        .then((list) => {
          if (!alive) return;
          const match = list.find((t) => t.tabId === cefTab.tabId) ?? null;
          if (match) {
            setCefTab(match);
          } else {
            setCefTab(null);
            setCefSurfaceAttached(false);
          }
        })
        .catch(() => {})
        .finally(() => { pending = false; });
    };
    const timer = setInterval(poll, 1200);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [active, cefTab?.tabId, docHidden]);

  // Follow the tab's page dialogs and downloads (pushed by the desktop host from the engine).
  useEffect(() => {
    const tabId = cefTab?.tabId;
    if (!tabId || !native.cefSupported()) {
      cefDialogIdRef.current = null;
      setCefDialog(null);
      setCefDownloads([]);
      return;
    }
    let alive = true;
    const applyDialog = (p: CefJsDialogPrompt | null) => {
      if ((p?.id ?? null) === cefDialogIdRef.current) return;
      cefDialogIdRef.current = p?.id ?? null;
      setCefDialog(p);
      if (p) setCefDialogText(p.defaultText ?? "");
    };
    const mine = (list: CefDownload[] | null | undefined) => (list ?? []).filter((d) => d.tabId === tabId);
    void native.cefTabUi(tabId).then((st) => {
      if (!alive || !st) return;
      setCefDownloads(mine(st.downloads));
      applyDialog(st.prompt?.kind === "jsDialog" ? (st.prompt as unknown as CefJsDialogPrompt) : null);
    });
    const offDialog = native.onCefDialog((ev) => {
      if (alive && ev.tabId === tabId) applyDialog(ev.prompt);
    });
    const offDownloads = native.onCefDownloads((ev) => {
      if (alive && ev.tabId === tabId) setCefDownloads(mine(ev.downloads));
    });
    return () => {
      alive = false;
      offDialog();
      offDownloads();
    };
  }, [cefTab?.tabId]);

  // Claim a dialog once it is on screen so the engine keeps it open until answered.
  useEffect(() => {
    if (cefDialogOpen && cefDialog && cefTab) void native.cefTabUi(cefTab.tabId, true);
  }, [cefDialogOpen, cefDialog?.id, cefTab?.tabId]);

  const answerCefDialog = useCallback(
    (accept: boolean) => {
      if (!cefDialog || !cefTab) return;
      const body = {
        id: cefDialog.id,
        accept,
        text: cefDialog.dialogType === "prompt" && accept ? cefDialogText : undefined,
      };
      cefDialogIdRef.current = null;
      setCefDialog(null);
      void native.cefTabUiResolve(cefTab.tabId, body).catch(() => {});
    },
    [cefDialog, cefDialogText, cefTab],
  );

  const latestDownload = cefDownloads.length ? cefDownloads[cefDownloads.length - 1] : null;
  const showDownloadChip = Boolean(latestDownload && latestDownload.id !== seenDownloadId);

  const openOrNavigateCef = useCallback(
    async (targetUrl: string) => {
      setBusyOp("navigate");
      try {
        if (cefTab) {
          const next = await native.cefTabNavigate(cefTab.tabId, { url: targetUrl });
          setCefTab(next);
          return;
        }
        const r = stageWrapRef.current?.getBoundingClientRect();
        const w = Math.max(320, Math.round(r?.width || stageBox.width || 1100));
        const h = Math.max(240, Math.round(r?.height || stageBox.height || 700));
        const dpr = typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 2) : 2;
        const created = await native.cefTabCreate({
          tabId: spaceId,
          spaceId,
          url: targetUrl,
          width: w,
          height: h,
          dpr,
          frameRate: Math.max(60, displayHz),
          ephemeral: Boolean(space?.profileId?.startsWith("ephemeral")),
        });
        setCefTab(created);
        if (created.shmPath && r && r.width >= 20 && r.height >= 20 && cefStatus?.nativeSurfaceSupported) {
          const ok = await native.cefSurfaceAttach(created.tabId, created.shmPath, {
            x: r.left,
            y: r.top,
            width: r.width,
            height: r.height,
          });
          setCefSurfaceAttached(ok);
        }
      } catch (err) {
        toast((err as Error)?.message || "CEF 打开页面失败", true);
      } finally {
        setBusyOp(null);
      }
    },
    [cefStatus?.nativeSurfaceSupported, cefTab, displayHz, space?.profileId, space?.profileLabel, spaceId, stageBox.height, stageBox.width, toast],
  );

  const handleCefNav = useCallback(
    async (opLabel: string, op: { back?: boolean; forward?: boolean; reload?: boolean }) => {
      if (!cefTab) return;
      setBusyOp(opLabel);
      try {
        const next = await native.cefTabNavigate(cefTab.tabId, op);
        setCefTab(next);
        setNavSeq((n) => n + 1);
      } catch (err) {
        toast((err as Error)?.message || "浏览器操作失败", true);
      } finally {
        setBusyOp(null);
      }
    },
    [cefTab, toast],
  );

  const handleCefPopout = useCallback(async () => {
    if (!cefReady) return;
    setBusyOp("popout");
    try {
      if (cefTab) {
        await native.cefSurfaceDetach(cefTab.tabId).catch(() => {});
        setCefSurfaceAttached(false);
        const popped = await native.cefTabPopout(cefTab.tabId);
        setCefTab(popped);
        toast("已在独立 Chromium 窗口打开");
        return;
      }
      const target = currentUrl && currentUrl !== "about:blank" ? currentUrl : "https://www.bing.com";
      const created = await native.cefTabCreate({
        tabId: spaceId,
        spaceId,
        url: target,
        windowed: true,
      });
      setCefTab(created);
      toast("已在独立 Chromium 窗口打开");
    } catch (err) {
      toast((err as Error)?.message || "打开独立窗口失败", true);
    } finally {
      setBusyOp(null);
    }
  }, [cefReady, cefTab, currentUrl, spaceId, toast]);

  const handleInstallCefInline = useCallback(async () => {
    setCefInstalling(true);
    try {
      const st = await native.cefEngineInstall();
      setCefStatus(st);
      if ((st.installed || st.running) && !clientConfigStore.get().config.plugins.aiBrowser) {
        void setConfig("plugins.aiBrowser", true).catch(() => undefined);
      }
      toast(st.running ? "CEF 158 内核已就绪" : "CEF 158 内核已安装");
    } catch (err) {
      toast((err as Error)?.message || "下载 CEF 158 内核失败", true);
    } finally {
      setCefInstalling(false);
    }
  }, [toast]);

  const ownership = portalItem?.aiBrowserOwnership ?? space?.ownership ?? "user";
  const isAiAssociated = Boolean(
    space?.kind === "ai" ||
      space?.ownerAgentId ||
      space?.handoffReason ||
      ownership === "agentWorking" ||
      ownership === "agentHandoff",
  );

  // Record visited URLs into shared browser history & reset per-page overlay viewport scroll on navigation
  const lastRecordedUrlRef = useRef<string>("");
  useEffect(() => {
    setOverlayViewport({ scrollX: 0, scrollY: 0, viewportWidth: stageBox.width, version: 0 });
    if (!currentUrl || currentUrl === "about:blank") return;
    const pageTitle = cefTab?.title || activePage?.title || portalItem?.title || currentUrl;
    if (lastRecordedUrlRef.current === `${currentUrl}\u0000${pageTitle}`) return;
    lastRecordedUrlRef.current = `${currentUrl}\u0000${pageTitle}`;
    recordSharedBrowserHistory({ url: currentUrl, title: pageTitle });
  }, [activePage?.title, cefTab?.title, currentUrl, portalItem?.title, stageBox.width]);

  // Apply viewport preset dimensions to remote CDP stage, and restore live stageBox when reset to "default".
  const hadViewportPresetRef = useRef(false);
  useEffect(() => {
    if (activeViewportPreset) {
      hadViewportPresetRef.current = true;
      pushViewportToHost({
        width: activeViewportPreset.width,
        height: activeViewportPreset.height,
        dpr: activeViewportPreset.mobile ? 2 : 1,
      }, { force: true });
      trackBrowserToolAction({
        engine: cefTab ? "cef" : "cdp",
        tool: "viewport",
        phase: "ok",
        detail: `${activeViewportPreset.width}x${activeViewportPreset.height}`,
      });
      return;
    }
    if (hadViewportPresetRef.current) {
      hadViewportPresetRef.current = false;
      const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
      pushViewportToHost({
        width: Math.max(320, Math.round(stageBox.width)),
        height: Math.max(240, Math.round(stageBox.height)),
        dpr,
      }, { force: true });
      trackBrowserToolAction({
        engine: cefTab ? "cef" : "cdp",
        tool: "viewport",
        phase: "ok",
        detail: "default",
      });
    }
  }, [activeViewportPreset, cefTab, pushViewportToHost, stageBox.height, stageBox.width]);

  const evalActiveGuest = useCallback(
    async <T = unknown,>(
      expression: string,
      opts?: { readOnly?: boolean },
    ): Promise<T | null> => {
      const currentCef = cefTabRef.current;
      if (currentCef && native.cefSupported()) {
        try {
          return await native.cefTabEval<T>(currentCef.tabId, expression);
        } catch {
          // fall through to hostd browser.act eval when available
        }
      }
      if (!hasLiveSession) return null;
      try {
        const evalParams = {
          spaceId,
          actor: "user" as const,
          op: "eval" as const,
          page: activePage?.label ?? "p1",
          expression,
          ...(opts?.readOnly ? { readOnly: true } : {}),
        } as Parameters<typeof rpcCall<"browser.act">>[2];
        const res = await rpcCall(hostId, "browser.act", evalParams, 6_000);
        return (res?.value as T | undefined) ?? null;
      } catch {
        return null;
      }
    },
    [activePage?.label, hasLiveSession, hostId, spaceId],
  );

  const captureMarkupBaseImage = useCallback(async (): Promise<string | null> => {
    const currentCefTab = cefTabRef.current;
    if (currentCefTab && native.cefSupported()) {
      try {
        const png = await native.cefTabFramePng(currentCefTab.tabId);
        const normalized = normalizeImageDataUrl(png, "image/png");
        if (normalized) return normalized;
      } catch {
        // fall through to portal / stage canvas fallbacks
      }
    }

    if (hasLiveSessionRef.current && !currentCefTab) {
      try {
        const res = await rpcCall(
          hostId,
          "browser.act",
          {
            spaceId,
            actor: "user",
            op: "screenshot",
            page: activePageLabelRef.current,
          },
          12_000,
        );
        if (res?.ok && res.screenshotBase64) {
          const normalized = normalizeImageDataUrl(res.screenshotBase64, "image/png");
          if (normalized) return normalized;
        }
      } catch {
        // fall through to cached portal frame / stage canvas
      }
    }

    const frame = stableFrameRef.current ?? selectPortalFrame(portalStore.get(), hostId, resolvedPortalId);
    if (frame) {
      const mime = frame.mime || "image/jpeg";
      if (frame.data) {
        const normalized = normalizeImageDataUrl(frame.data, mime);
        if (normalized) return normalized;
      }
      if (frame.rawBytes && frame.rawBytes.byteLength > 0 && typeof btoa === "function") {
        try {
          return `data:${mime};base64,${uint8ArrayToBase64(frame.rawBytes)}`;
        } catch {
          // fall through to canvas snapshot
        }
      }
    }

    const stageCanvas = stageWrapRef.current?.querySelector<HTMLCanvasElement>("canvas.portal-stage-canvas");
    if (stageCanvas && stageCanvas.width > 0 && stageCanvas.height > 0) {
      try {
        const url = stageCanvas.toDataURL("image/png");
        if (url && url.startsWith("data:image/png;base64,")) return url;
      } catch {
        // ignore unavailable or tainted canvas
      }
    }

    return null;
  }, [hostId, resolvedPortalId, spaceId]);

  const guardedPortalDims = useMemo(() => {
    if (stablePortalDims) return stablePortalDims;
    if (portalItem?.width && portalItem?.height && portalItem.width > 0 && portalItem.height > 0) {
      const decision = frameGuardRef.current.evaluate({
        width: portalItem.width,
        height: portalItem.height,
      });
      if (decision.committed) return decision.committed;
    }
    return null;
  }, [portalItem?.height, portalItem?.width, stablePortalDims]);

  const cdpStageMetrics: StageFrameMetrics = useMemo(
    () => ({
      stageWidth: Math.max(1, stageBox.width),
      stageHeight: Math.max(1, stageBox.height),
      contentWidth: Math.max(
        1,
        guardedPortalDims?.width ?? portalItem?.width ?? activeViewportPreset?.width ?? Math.round(stageBox.width),
      ),
      contentHeight: Math.max(
        1,
        guardedPortalDims?.height ?? portalItem?.height ?? activeViewportPreset?.height ?? Math.round(stageBox.height),
      ),
      zoom,
      panX: pan.x,
      panY: pan.y,
    }),
    [
      activeViewportPreset?.height,
      activeViewportPreset?.width,
      guardedPortalDims?.height,
      guardedPortalDims?.width,
      pan.x,
      pan.y,
      portalItem?.height,
      portalItem?.width,
      stageBox.height,
      stageBox.width,
      zoom,
    ],
  );

  const mapStagePointToGuest = useCallback(
    (stageX: number, stageY: number): { x: number; y: number; inside: boolean } => {
      if (cefTabRef.current) {
        if (activeViewportPreset && stageRect) {
          const bounds = computeCenteredCefBounds(stageRect, activeViewportPreset);
          const ox = bounds.x - stageRect.x;
          const oy = bounds.y - stageRect.y;
          const inside =
            stageX >= ox && stageX <= ox + bounds.width && stageY >= oy && stageY <= oy + bounds.height;
          const sx = activeViewportPreset.width / Math.max(1, bounds.width);
          const sy = activeViewportPreset.height / Math.max(1, bounds.height);
          return {
            x: Math.max(0, Math.min(activeViewportPreset.width, (stageX - ox) * sx)),
            y: Math.max(0, Math.min(activeViewportPreset.height, (stageY - oy) * sy)),
            inside,
          };
        }
        const inside =
          stageX >= 0 && stageY >= 0 && stageX <= stageBox.width && stageY <= stageBox.height;
        return { x: stageX, y: stageY, inside };
      }
      return stagePointToGuestPoint(stageX, stageY, cdpStageMetrics);
    },
    [activeViewportPreset, cdpStageMetrics, stageBox.height, stageBox.width, stageRect],
  );

  const mapGuestRectToStage = useCallback(
    (rect: { x: number; y: number; width: number; height: number }) => {
      if (cefTabRef.current) {
        if (activeViewportPreset && stageRect) {
          const bounds = computeCenteredCefBounds(stageRect, activeViewportPreset);
          const ox = bounds.x - stageRect.x;
          const oy = bounds.y - stageRect.y;
          const sx = bounds.width / Math.max(1, activeViewportPreset.width);
          const sy = bounds.height / Math.max(1, activeViewportPreset.height);
          return {
            x: ox + rect.x * sx,
            y: oy + rect.y * sy,
            width: rect.width * sx,
            height: rect.height * sy,
          };
        }
        return rect;
      }
      return guestRectToStageRect(rect, cdpStageMetrics);
    },
    [activeViewportPreset, cdpStageMetrics, stageRect],
  );

  const projectPayloadToStage = useCallback(
    (payload: ElementGrabPayload): ElementGrabPayload => {
      const guestRect = resolveTargetViewportRect(payload, overlayViewport);
      const stageTargetRect = mapGuestRectToStage(guestRect);
      return {
        ...payload,
        target: {
          ...payload.target,
          rectViewport: stageTargetRect,
          rectPage: stageTargetRect,
        },
      };
    },
    [mapGuestRectToStage, overlayViewport],
  );

  const resolveCanonicalPayload = useCallback(
    (candidate: ElementGrabPayload): ElementGrabPayload => {
      const matches = (p: ElementGrabPayload | null | undefined) =>
        Boolean(
          p &&
            p.target.selector === candidate.target.selector &&
            p.page.capturedAt === candidate.page.capturedAt,
        );
      if (matches(grabState.pendingAnnotation)) return grabState.pendingAnnotation!;
      if (matches(grabState.selectedPayload)) return grabState.selectedPayload!;
      const ann = pageAnnotations.find((a) => matches(a.payload));
      return ann ? ann.payload : candidate;
    },
    [grabState.pendingAnnotation, grabState.selectedPayload, pageAnnotations],
  );

  const projectedOverlayViewport = useMemo(
    () => ({
      scrollX: 0,
      scrollY: 0,
      viewportWidth: stageBox.width,
      version: overlayViewport.version,
    }),
    [overlayViewport.version, stageBox.width],
  );

  const projectedPageAnnotations = useMemo(
    () =>
      pageAnnotations.map((ann) => ({
        ...ann,
        payload: projectPayloadToStage(ann.payload),
      })),
    [pageAnnotations, projectPayloadToStage],
  );

  const projectedGrabState = useMemo(
    () => ({
      ...grabState,
      selectedPayload: grabState.selectedPayload ? projectPayloadToStage(grabState.selectedPayload) : null,
      pendingAnnotation: grabState.pendingAnnotation
        ? projectPayloadToStage(grabState.pendingAnnotation)
        : null,
    }),
    [grabState, projectPayloadToStage],
  );

  const projectedHoveredPayload = useMemo(
    () => (hoveredPayload ? projectPayloadToStage(hoveredPayload) : null),
    [hoveredPayload, projectPayloadToStage],
  );

  // Track live guest scrollX/scrollY so annotation pins & highlights follow page scrolling accurately.
  useEffect(() => {
    if (!hasLiveSession || !active || docHidden) return;
    if (pageAnnotations.length === 0 && grabState.status === "idle") return;
    let alive = true;
    let scrollProbeInFlight = false;
    const pollScroll = async () => {
      if (!alive || scrollProbeInFlight) return;
      scrollProbeInFlight = true;
      try {
        const res = await evalActiveGuest<{
          scrollX?: number;
          scrollY?: number;
          viewportWidth?: number;
        }>(
          "(() => ({ scrollX: Math.round(window.scrollX || document.documentElement.scrollLeft || 0), scrollY: Math.round(window.scrollY || document.documentElement.scrollTop || 0), viewportWidth: Math.round(window.innerWidth || 0) }))()",
          { readOnly: true },
        );
        if (!alive || !res) return;
        const nextScrollX = typeof res.scrollX === "number" && Number.isFinite(res.scrollX) ? res.scrollX : 0;
        const nextScrollY = typeof res.scrollY === "number" && Number.isFinite(res.scrollY) ? res.scrollY : 0;
        const nextVw =
          typeof res.viewportWidth === "number" && res.viewportWidth > 0 ? res.viewportWidth : stageBox.width;
        setOverlayViewport((prev) =>
          prev.scrollX === nextScrollX && prev.scrollY === nextScrollY && prev.viewportWidth === nextVw
            ? prev
            : { scrollX: nextScrollX, scrollY: nextScrollY, viewportWidth: nextVw, version: prev.version + 1 },
        );
      } catch {
        // ignore transient scroll probe failures
      } finally {
        scrollProbeInFlight = false;
      }
    };
    void pollScroll();
    const timer = window.setInterval(() => void pollScroll(), 450);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [active, docHidden, evalActiveGuest, grabState.status, hasLiveSession, pageAnnotations.length, stageBox.width]);

  // Live hover element highlight while element-grab / annotate mode is armed (single-flight + pending-latest coalescing).
  useEffect(() => {
    if (grabState.status !== "armed" || !hasLiveSession || !active || docHidden) {
      setHoveredPayload(null);
      return;
    }
    const el = stageWrapRef.current;
    if (!el) return;
    let alive = true;
    let hoverProbeInFlight = false;
    let pendingHoverPt: { x: number; y: number } | null = null;
    const runHoverProbe = (pt: { x: number; y: number }) => {
      hoverProbeInFlight = true;
      const seq = ++hoverProbeSeqRef.current;
      void evalActiveGuest<unknown>(buildElementProbeScript(pt.x, pt.y), { readOnly: true })
        .then((raw) => {
          if (!alive || seq !== hoverProbeSeqRef.current) return;
          setHoveredPayload(raw ? sanitizeElementGrabPayload(raw) : null);
        })
        .catch(() => {})
        .finally(() => {
          hoverProbeInFlight = false;
          if (!alive) return;
          const nextPt = pendingHoverPt;
          pendingHoverPt = null;
          if (nextPt) {
            lastHoverProbeAtRef.current = Date.now();
            runHoverProbe(nextPt);
          }
        });
    };
    const onPointerMove = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      const guestPt = mapStagePointToGuest(e.clientX - r.left, e.clientY - r.top);
      if (!guestPt.inside) {
        pendingHoverPt = null;
        setHoveredPayload(null);
        return;
      }
      if (hoverProbeInFlight) {
        pendingHoverPt = { x: guestPt.x, y: guestPt.y };
        return;
      }
      const now = Date.now();
      if (now - lastHoverProbeAtRef.current < 140) {
        pendingHoverPt = { x: guestPt.x, y: guestPt.y };
        return;
      }
      lastHoverProbeAtRef.current = now;
      runHoverProbe({ x: guestPt.x, y: guestPt.y });
    };
    const onPointerLeave = () => {
      pendingHoverPt = null;
      hoverProbeSeqRef.current += 1;
      setHoveredPayload(null);
    };
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerleave", onPointerLeave);
    return () => {
      alive = false;
      pendingHoverPt = null;
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerleave", onPointerLeave);
    };
  }, [active, docHidden, evalActiveGuest, grabState.status, hasLiveSession, mapStagePointToGuest]);

  // Resolve remote CSS hover cursor (pointer/text/grab/default) while hovering the CDP stage.
  const handleStagePointerHover = useCallback(
    (pt: { guestX: number; guestY: number; inside: boolean } | null) => {
      if (!pt || !pt.inside) {
        setRemoteCursorStyle("default");
        return;
      }
      if (!hasLiveSessionRef.current || cefTabRef.current) return;
      const now = Date.now();
      if (cursorProbeInFlightRef.current || now - lastCursorProbeAtRef.current < 160) return;
      lastCursorProbeAtRef.current = now;
      cursorProbeInFlightRef.current = true;
      const gx = Math.round(pt.guestX);
      const gy = Math.round(pt.guestY);
      void evalActiveGuest<string>(
        `(() => { const el = document.elementFromPoint(${gx}, ${gy}); if (!el) return "default"; const c = window.getComputedStyle(el).cursor || "auto"; if (c === "auto") { const tag = el.tagName; if (tag === "A" || tag === "BUTTON" || el.closest("a,button,[role=button]")) return "pointer"; if (tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable) return "text"; return "default"; } return c; })()`,
        { readOnly: true },
      )
        .then((cur) => {
          if (typeof cur === "string" && cur.trim()) {
            setRemoteCursorStyle(cur.trim());
          }
        })
        .catch(() => {})
        .finally(() => {
          cursorProbeInFlightRef.current = false;
        });
    },
    [evalActiveGuest],
  );

  // Apply per-site prefers-color-scheme override over CDP and CEF only when explicitly configured
  // (or reverting back to "match"), deduplicated per (page, url, scheme, navSeq).
  const hadSiteColorOverrideRef = useRef(false);
  const lastSiteColorSyncKeyRef = useRef("");
  useEffect(() => {
    if (!currentOrigin || !hasLiveSession) return;
    const targetPage = activePage?.label ?? "p1";
    const decision = shouldDispatchSiteColorSchemeSync({
      scheme: activeSiteColorScheme,
      pageLabel: targetPage,
      url: currentUrl,
      navSeq,
      hadOverride: hadSiteColorOverrideRef.current,
      lastDispatchedKey: lastSiteColorSyncKeyRef.current,
    });
    hadSiteColorOverrideRef.current = decision.nextHadOverride;
    lastSiteColorSyncKeyRef.current = decision.nextDispatchedKey;
    if (!decision.shouldDispatch) return;
    const features =
      activeSiteColorScheme === "match"
        ? []
        : [{ name: "prefers-color-scheme", value: activeSiteColorScheme }];
    if (!cefTab) {
      void rpcCall(
        hostId,
        "browser.act",
        {
          spaceId,
          actor: "user",
          op: "cdp",
          page: targetPage,
          cdpMethod: "Emulation.setEmulatedMedia",
          cdpParams: { features },
        },
        4_000,
      ).catch(() => {});
    }
    void evalActiveGuest(buildColorSchemeScript(activeSiteColorScheme));
  }, [activePage?.label, activeSiteColorScheme, cefTab, currentOrigin, currentUrl, evalActiveGuest, hasLiveSession, hostId, navSeq, spaceId]);

  // Keep annotation marker bridge payload actively synced to guest page pins (both CDP and CEF)
  const annotationBridgePayload = useMemo(
    () =>
      buildAnnotationMarkerBridgePayload({
        annotations: pageAnnotations,
        currentDocumentUrl: currentUrl || null,
        pendingPayload: grabState.pendingAnnotation,
        surfaceActive: hasLiveSession && !docHidden,
        token: annotationBridgeTokenRef.current,
      }),
    [currentUrl, docHidden, grabState.pendingAnnotation, hasLiveSession, pageAnnotations],
  );

  useEffect(() => {
    if (!hasLiveSession) return;
    const guestPins = buildGuestPinsFromAnnotations(
      pageAnnotations,
      currentUrl || null,
      editingAnnotationId,
    );
    if (!annotationBridgePayload.enabled && guestPins.length === 0) return;
    void evalActiveGuest(buildGuestPinsSyncScript(guestPins, annotationBridgePayload.token));
  }, [
    annotationBridgePayload.enabled,
    annotationBridgePayload.token,
    currentUrl,
    editingAnnotationId,
    evalActiveGuest,
    hasLiveSession,
    pageAnnotations,
  ]);

  const hostdAiBrowserEnabled = clientConfigStore.use((s) => s.config.plugins.aiBrowser);
  const cachedHostEnabled = browserHubCacheStore.use((s) => s.enabledByHost[hostId]);
  const cefProprietaryCodecs = Boolean(
    (cefStatus as (CefRuntimeInstallStatus & { proprietaryCodecs?: boolean }) | null)?.proprietaryCodecs,
  );
  const hasHostdSession = Boolean(space?.pages.length || portalItem);
  const hostdEnabled = Boolean(hostdAiBrowserEnabled || cachedHostEnabled === true || hasHostdSession);
  const [cefHtml5Unsupported, setCefHtml5Unsupported] = useState(false);
  const [dismissedMediaCompatUrl, setDismissedMediaCompatUrl] = useState<string | null>(null);

  const openCurrentUrlInNative60fps = useCallback(() => {
    const targetUrl = currentUrl && currentUrl !== "about:blank" ? currentUrl : "about:blank";
    const created = createUserBrowserSpace(space?.name || title || "原生视图", targetUrl);
    openNativeBrowserSpaceTab(created.id, targetUrl, created.name, {
      webId: created.activeTabId,
    });
    toast("已切到原生浏览器打开");
  }, [currentUrl, space?.name, title, toast]);

  // Probe active codec-less CEF tabs for unsupported HTML5 player banners (e.g. H.264/AAC missing).
  useEffect(() => {
    setCefHtml5Unsupported(false);
    if (!cefTab || cefProprietaryCodecs || !active || docHidden || !currentUrl || currentUrl === "about:blank") {
      return;
    }
    let alive = true;
    const probeUnsupportedPlayer = async () => {
      if (!alive || !cefTabRef.current) return;
      try {
        const snippet = await evalActiveGuest<string>(
          "(() => ((document.body && document.body.innerText) || '').slice(0, 2400))()",
          { readOnly: true },
        );
        if (!alive) return;
        if (detectUnsupportedHtml5PlayerText(snippet)) {
          setCefHtml5Unsupported(true);
        }
      } catch {
        // ignore transient eval errors while page is loading
      }
    };
    const initialTimer = window.setTimeout(() => void probeUnsupportedPlayer(), 1200);
    const retryTimer = window.setTimeout(() => void probeUnsupportedPlayer(), 3500);
    return () => {
      alive = false;
      window.clearTimeout(initialTimer);
      window.clearTimeout(retryTimer);
    };
  }, [active, cefProprietaryCodecs, cefTab?.tabId, currentUrl, docHidden, evalActiveGuest, navSeq]);

  const cefNeedsVideoRecovery = Boolean(
    cefTab &&
      !cefProprietaryCodecs &&
      currentUrl &&
      currentUrl !== "about:blank" &&
      dismissedMediaCompatUrl !== currentUrl &&
      (cefHtml5Unsupported || isProprietaryMediaUrl(currentUrl)),
  );

  const navigateToUrl = useCallback(
    async (rawInput: string, attempt = 0) => {
      const normalized = normalizeBrowserAddress(rawInput, "bing");
      if (!normalized) return;
      const target = normalized.url;
      setUrlFocused(false);
      setUrlDraft(target);
      setLoadFailure(null);

      const localMode =
        isLocalHost && cefReady && cefStatus?.nativeSurfaceSupported
          ? selectLocalAiBrowserMode({
              cefReady,
              cefProprietaryCodecs,
              hostdEnabled,
              hasHostdSession,
              url: target,
            })
          : "hostd-cdp";

      const shouldUseCef = Boolean(
        cefReady &&
          cefStatus?.nativeSurfaceSupported &&
          !isAiAssociated &&
          localMode !== "hostd-cdp" &&
          (cefTab || localMode === "cef" || localMode === "native-webview-recommended"),
      );

      const selectionEngine = shouldUseCef ? "cef" : "cdp";
      const selectionReason = shouldUseCef
        ? cefProprietaryCodecs
          ? "local-cef-full-codecs"
          : "local-cef-hostd-unavailable"
        : !cefProprietaryCodecs && isLocalHost
          ? "local-system-chrome-codecs"
          : isLocalHost
            ? "local-hostd-cdp"
            : "remote-hostd-cdp";
      const selectionKey = `${selectionEngine}:${selectionReason}:${displayHz}`;
      if (lastEngineSelectDiagRef.current !== selectionKey) {
        lastEngineSelectDiagRef.current = selectionKey;
        trackBrowserEngineSelection({
          engine: selectionEngine,
          reason: selectionReason,
          spaceId,
          hostId,
          proprietaryCodecs: cefProprietaryCodecs,
          displayHz,
        });
      }

      if (shouldUseCef) {
        try {
          await openOrNavigateCef(target);
          setNavSeq((n) => n + 1);
        } catch (err) {
          const msg = (err as Error)?.message || "";
          setLoadFailure({
            info: classifyBrowserLoadFailure({ errorDescription: msg, url: target }),
            url: target,
            attempt,
          });
        }
        return;
      }

      if (cefTab && !cefProprietaryCodecs && localMode === "hostd-cdp") {
        await native.cefSurfaceDetach(cefTab.tabId).catch(() => {});
        await native.cefTabClose(cefTab.tabId).catch(() => {});
        setCefSurfaceAttached(false);
        setCefTab(null);
      }

      const hasPages = Boolean(space?.pages.length);
      const rect = stageWrapRef.current?.getBoundingClientRect();
      const stageW = Math.max(320, Math.round(rect?.width || stageBox.width || 0));
      const stageH = Math.max(240, Math.round(rect?.height || stageBox.height || 0));
      const viewport = aiBrowserViewport(
        { width: stageW, height: stageH, dpr: window.devicePixelRatio },
        isLocalHost,
        isDirectLink,
      );
      const res = await runAct("navigate", {
        op: hasPages ? "navigate" : "open",
        url: target,
        page: activePage?.label ?? "p1",
        fastOpen: true,
        ...(!hasPages ? { viewport } : {}),
      });
      if (res?.ok) {
        setNavSeq((n) => n + 1);
      }
      if (res && !res.ok && res.note) {
        setLoadFailure({
          info: classifyBrowserLoadFailure({ errorDescription: res.note, url: target }),
          url: target,
          attempt,
        });
      }
    },
    [
      activePage?.label,
      cefProprietaryCodecs,
      cefReady,
      cefStatus?.nativeSurfaceSupported,
      cefTab,
      displayHz,
      hasHostdSession,
      hostId,
      hostdEnabled,
      isAiAssociated,
      isDirectLink,
      isLocalHost,
      openOrNavigateCef,
      runAct,
      space?.pages.length,
      spaceId,
      stageBox.height,
      stageBox.width,
    ],
  );

  // Automatic exponential backoff retry for auto-retryable load failures (e.g. local dev server starting)
  useEffect(() => {
    if (!loadFailure || !loadFailure.info.autoRetryable || loadFailure.attempt >= 5) return;
    const delayMs = nextLoadRetryDelayMs(loadFailure.attempt);
    const timer = window.setTimeout(() => {
      void navigateToUrl(loadFailure.url, loadFailure.attempt + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [loadFailure, navigateToUrl]);

  const handleNavigateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await navigateToUrl(urlDraft);
  };

  // Zoom controls using browserUx zoom ladder
  const applyZoomDirection = useCallback((direction: "in" | "out" | "reset") => {
    setZoom((prev) => {
      const next = stepZoomFactor(prev, direction);
      trackBrowserToolAction({
        engine: cefTabRef.current ? "cef" : "cdp",
        tool: "zoom",
        phase: "ok",
        detail: `${direction}:${Math.round(next * 100)}%`,
      });
      return next;
    });
    if (direction === "reset") {
      setPan({ x: 0, y: 0 });
    }
  }, []);

  // Per-site color scheme setter
  const handleSiteColorSchemeChange = useCallback(
    (scheme: SiteColorScheme) => {
      if (!currentOrigin) return;
      setSiteColorSchemes((prev) => {
        const next = setSiteColorScheme(prev, currentOrigin, scheme);
        saveSiteColorSchemes(next);
        return next;
      });
      trackBrowserToolAction({
        engine: cefTabRef.current ? "cef" : "cdp",
        tool: "color-scheme",
        phase: "ok",
        detail: scheme,
      });
    },
    [currentOrigin],
  );

  // History popover toggle
  const toggleHistoryPopover = useCallback(() => {
    if (historyPos) {
      setHistoryPos(null);
      return;
    }
    if (cefTabRef.current) void captureCefFrozenBackdrop();
    setMorePos(null);
    const btn = historyBtnRef.current ?? moreBtnRef.current;
    const r = btn?.getBoundingClientRect();
    const popW = 360;
    const left = r
      ? Math.max(10, Math.min(window.innerWidth - popW - 10, r.right - popW))
      : Math.max(10, window.innerWidth - popW - 14);
    const top = r ? Math.min(window.innerHeight - 480, r.bottom + 6) : 52;
    setHistoryPos({ left, top });
  }, [captureCefFrozenBackdrop, historyPos]);

  const handleCloseFind = useCallback(() => {
    setFindState((prev) => closeFindInPage(prev));
    if (hasLiveSessionRef.current) {
      void evalActiveGuest(buildClearFindScript());
    }
    trackBrowserToolAction({
      engine: cefTabRef.current ? "cef" : "cdp",
      tool: "find",
      phase: "ok",
      detail: "close",
    });
  }, [evalActiveGuest]);

  // Find in page execution (supports both CDP and CEF tabs via live guest evaluation)
  const runFindInPage = useCallback(
    async (query: string, stepOffset: number) => {
      const trimmed = query.trim();
      if (!trimmed) {
        if (hasLiveSessionRef.current) {
          void evalActiveGuest(buildClearFindScript());
        }
        return;
      }
      const reqId = ++findRequestSeqRef.current;
      const gen = findState.guestGeneration;
      const startedAt = Date.now();
      setFindState((prev) => commitDebouncedFindQuery(prev, reqId));

      if (!hasLiveSession) {
        setFindState((prev) =>
          applyFindInPageResult(prev, {
            requestId: reqId,
            activeMatch: 0,
            totalMatches: 0,
            guestGeneration: gen,
          }),
        );
        return;
      }

      try {
        const val = await evalActiveGuest<{ activeMatch?: number; totalMatches?: number }>(
          buildFindScript(trimmed, stepOffset),
        );
        const total = typeof val?.totalMatches === "number" ? val.totalMatches : 0;
        const activeMatch = typeof val?.activeMatch === "number" ? val.activeMatch : 0;
        setFindState((prev) =>
          applyFindInPageResult(prev, {
            requestId: reqId,
            activeMatch,
            totalMatches: total,
            guestGeneration: gen,
          }),
        );
        trackBrowserToolAction({
          engine: cefTabRef.current ? "cef" : "cdp",
          tool: "find",
          phase: "ok",
          detail: `${activeMatch}/${total}`,
          durationMs: Date.now() - startedAt,
        });
      } catch {
        setFindState((prev) =>
          applyFindInPageResult(prev, {
            requestId: reqId,
            activeMatch: 0,
            totalMatches: 0,
            guestGeneration: gen,
          }),
        );
        trackBrowserToolAction({
          engine: cefTabRef.current ? "cef" : "cdp",
          tool: "find",
          phase: "error",
          detail: "eval_failed",
          durationMs: Date.now() - startedAt,
        });
      }
    },
    [evalActiveGuest, findState.guestGeneration, hasLiveSession],
  );

  // Element Grab & Annotation handlers
  const handleCopyGrabContext = useCallback(
    (payload: ElementGrabPayload) => {
      const canonical = resolveCanonicalPayload(payload);
      const text = formatGrabContext(canonical);
      void copyToClipboard(text);
      toast("已复制元素上下文");
      trackBrowserToolAction({
        engine: cefTabRef.current ? "cef" : "cdp",
        tool: "grab",
        phase: "ok",
        detail: "copy_context",
      });
    },
    [resolveCanonicalPayload, toast],
  );

  const handleCopyGrabScreenshot = useCallback(
    async (payload: ElementGrabPayload) => {
      const canonical = resolveCanonicalPayload(payload);
      const engine = cefTabRef.current ? "cef" : "cdp";
      const startedAt = Date.now();
      trackBrowserToolAction({ engine, tool: "grab", phase: "start", detail: "copy_screenshot" });
      let pngDataUrl: string | null = canonical.screenshot?.dataUrl ?? null;
      if (!pngDataUrl) {
        const baseImg = await captureMarkupBaseImage();
        if (baseImg) {
          const guestRect = resolveTargetViewportRect(canonical, overlayViewport);
          const vpW = canonical.page.viewportWidth || cdpStageMetrics.contentWidth || stageBox.width;
          const vpH = canonical.page.viewportHeight || cdpStageMetrics.contentHeight || stageBox.height;
          pngDataUrl = await cropElementPngDataUrl(baseImg, guestRect, vpW, vpH);
        }
      }
      if (pngDataUrl) {
        const copied = await copyDataUrlPngToClipboard(pngDataUrl);
        if (copied) {
          toast("已复制元素截图 PNG");
        } else {
          triggerPngDownload(pngDataUrl);
          toast("已保存元素截图 PNG");
        }
        trackBrowserToolAction({
          engine,
          tool: "grab",
          phase: "ok",
          detail: copied ? "clipboard_png" : "download_png",
          durationMs: Date.now() - startedAt,
        });
        return;
      }
      void copyToClipboard(formatGrabContext(canonical));
      toast("未能截取元素画面，已复制元素结构上下文", true);
      trackBrowserToolAction({
        engine,
        tool: "grab",
        phase: "error",
        detail: "capture_unavailable",
        durationMs: Date.now() - startedAt,
      });
    },
    [
      captureMarkupBaseImage,
      cdpStageMetrics.contentHeight,
      cdpStageMetrics.contentWidth,
      overlayViewport,
      resolveCanonicalPayload,
      stageBox.height,
      stageBox.width,
      toast,
    ],
  );

  const handleToggleGrabIntent = useCallback(
    (intent: "copy" | "annotate") => {
      if (cefTabRef.current) void captureCefFrozenBackdrop();
      setGrabState((prev) => {
        const tr = transitionGrabMode(prev, { type: "toggle", intent });
        trackBrowserToolAction({
          engine: cefTabRef.current ? "cef" : "cdp",
          tool: intent === "annotate" ? "annotate" : "grab",
          phase: "start",
          detail: tr.state.status,
        });
        return tr.state;
      });
    },
    [captureCefFrozenBackdrop],
  );

  const handlePickAtPoint = useCallback(
    async ({ x, y, viaContextMenu }: { x: number; y: number; viaContextMenu: boolean }) => {
      const seq = ++pickSeqRef.current;
      const guestPt = mapStagePointToGuest(x, y);
      if (!guestPt.inside) return;
      const gx = Math.round(guestPt.x);
      const gy = Math.round(guestPt.y);
      const vw = cefTab
        ? Math.max(1, activeViewportPreset?.width ?? Math.round(stageBox.width))
        : Math.max(1, Math.round(cdpStageMetrics.contentWidth));
      const vh = cefTab
        ? Math.max(1, activeViewportPreset?.height ?? Math.round(stageBox.height))
        : Math.max(1, Math.round(cdpStageMetrics.contentHeight));
      const safeUrl = sanitizeAnnotationUrl(currentUrl || "about:blank") || "about:blank";
      let probed: ElementGrabPayload | null = null;

      if (hasLiveSession) {
        try {
          const rawVal = await evalActiveGuest<unknown>(buildElementProbeScript(gx, gy), {
            readOnly: true,
          });
          if (pickSeqRef.current !== seq) return;
          if (rawVal) {
            probed = sanitizeElementGrabPayload(rawVal);
          }
        } catch {
          // fall back to coordinate payload below
        }
      }
      if (pickSeqRef.current !== seq) return;

      const payload =
        probed ??
        sanitizeElementGrabPayload({
          page: {
            sanitizedUrl: safeUrl,
            title: cefTab?.title || activePage?.title || title || "Browser",
            viewportWidth: vw,
            viewportHeight: vh,
            scrollX: overlayViewport.scrollX,
            scrollY: overlayViewport.scrollY,
            capturedAt: new Date().toISOString(),
          },
          target: {
            tagName: "element",
            selector: `point(${gx}, ${gy})`,
            elementPath: `viewport > point(${gx}, ${gy})`,
            fullPath: `viewport > point(${gx}, ${gy})`,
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
            rectViewport: { x: Math.max(0, gx - 24), y: Math.max(0, gy - 16), width: 48, height: 32 },
            rectPage: {
              x: Math.max(0, gx - 24) + overlayViewport.scrollX,
              y: Math.max(0, gy - 16) + overlayViewport.scrollY,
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
      setHoveredPayload(null);

      setGrabState((prev) => {
        const tr = transitionGrabMode(prev, { type: "picked", payload, viaContextMenu });
        if (tr.effect === "copy-context" && tr.effectPayload) {
          handleCopyGrabContext(tr.effectPayload);
        }
        return tr.state;
      });
      trackBrowserToolAction({
        engine: cefTab ? "cef" : "cdp",
        tool: grabState.intent === "annotate" ? "annotate" : "grab",
        phase: "ok",
        detail: payload.target.selector,
      });
    },
    [
      activePage?.title,
      activeViewportPreset?.height,
      activeViewportPreset?.width,
      cdpStageMetrics.contentHeight,
      cdpStageMetrics.contentWidth,
      cefTab,
      currentUrl,
      evalActiveGuest,
      grabState.intent,
      handleCopyGrabContext,
      hasLiveSession,
      mapStagePointToGuest,
      overlayViewport.scrollX,
      overlayViewport.scrollY,
      stageBox.height,
      stageBox.width,
      title,
    ],
  );

  const handleAddAnnotation = useCallback(
    (input: {
      comment: string;
      intent: AnnotationIntent;
      payload: ElementGrabPayload;
      imagePaths?: string[];
    }) => {
      const canonicalPayload = resolveCanonicalPayload(input.payload);
      const id = `ann-${Date.now()}-${++annotationIdSeqRef.current}`;
      const res = addPageAnnotation(annotationStore, {
        id,
        browserPageId: activeBrowserPageId,
        comment: input.comment,
        intent: input.intent,
        createdAt: new Date().toISOString(),
        payload: canonicalPayload,
        imagePaths: input.imagePaths,
      });
      if (res.ok) {
        setAnnotationStore(res.state);
        setGrabState((prev) => transitionGrabMode(prev, { type: "commit-annotation" }).state);
        toast("已添加页面批注");
        trackBrowserToolAction({
          engine: cefTabRef.current ? "cef" : "cdp",
          tool: "annotate",
          phase: "ok",
          detail: "commit",
        });
      }
      return { ok: res.ok, reason: res.reason };
    },
    [activeBrowserPageId, annotationStore, resolveCanonicalPayload, toast],
  );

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
        if (ok) {
          setAnnotationStore((prev) =>
            removeDeliveredAnnotations(prev, activeBrowserPageId, deliveredIds),
          );
          toast(`已发送 ${deliveredIds.length} 条批注给 Agent`);
        }
        return ok;
      }
      void copyToClipboard(markdown);
      setAnnotationStore((prev) =>
        removeDeliveredAnnotations(prev, activeBrowserPageId, deliveredIds),
      );
      toast(`已复制并整理 ${deliveredIds.length} 条批注 Markdown，可直接粘贴给 Agent`);
      return true;
    },
    [activeBrowserPageId, onSendToAgent, toast],
  );

  // Screenshot Markup capture, lifecycle & Send-to-Agent handlers
  useEffect(() => {
    markupClosingRef.current = false;
  }, [effectiveMarkupActive]);

  useEffect(() => {
    markupCaptureSeqRef.current += 1;
    setInternalMarkupOpen(false);
    setMarkupImageSrc(null);
    setMarkupCapturing(false);
    setMarkupCaptureError(null);
  }, [spaceId]);

  const startMarkupCapture = useCallback(async () => {
    const seq = ++markupCaptureSeqRef.current;
    const startedAt = Date.now();
    setMarkupCapturing(true);
    setMarkupCaptureError(null);
    setMarkupImageSrc(null);
    const captured = await captureMarkupBaseImage();
    if (seq !== markupCaptureSeqRef.current) return;
    setMarkupCapturing(false);
    if (captured) {
      setMarkupImageSrc(captured);
      trackBrowserToolAction({
        engine: cefTabRef.current ? "cef" : "cdp",
        tool: "markup",
        phase: "ok",
        detail: "capture",
        durationMs: Date.now() - startedAt,
      });
    } else {
      setMarkupCaptureError("当前暂无可截取的浏览器画面，请确认页面已加载后重试");
      trackBrowserToolAction({
        engine: cefTabRef.current ? "cef" : "cdp",
        tool: "markup",
        phase: "warn",
        detail: "capture_unavailable",
        durationMs: Date.now() - startedAt,
      });
    }
  }, [captureMarkupBaseImage]);

  useEffect(() => {
    if (!shouldRenderDefaultMarkup) {
      markupCaptureSeqRef.current += 1;
      setMarkupCapturing(false);
      setMarkupCaptureError(null);
      setMarkupImageSrc(null);
      return;
    }
    setMorePos(null);
    setHistoryPos(null);
    setFindState((prev) => {
      if (prev.open && hasLiveSessionRef.current) {
        void evalActiveGuest(buildClearFindScript());
      }
      return prev.open ? closeFindInPage(prev) : prev;
    });
    setGrabState((prev) => (prev.status !== "idle" ? transitionGrabMode(prev, { type: "reset" }).state : prev));
    void startMarkupCapture();
  }, [evalActiveGuest, shouldRenderDefaultMarkup, startMarkupCapture]);

  const handleCloseMarkup = useCallback(() => {
    markupCaptureSeqRef.current += 1;
    setMarkupCapturing(false);
    setMarkupCaptureError(null);
    setMarkupImageSrc(null);
    if (!isMarkupControlled) {
      setInternalMarkupOpen(false);
      return;
    }
    if (effectiveMarkupActive && !markupClosingRef.current) {
      markupClosingRef.current = true;
      onRequestMarkup?.();
    }
  }, [effectiveMarkupActive, isMarkupControlled, onRequestMarkup]);

  const handleRequestMarkup = useCallback(() => {
    if (isMarkupControlled) {
      onRequestMarkup?.();
      return;
    }
    setInternalMarkupOpen((v) => !v);
    onRequestMarkup?.();
  }, [isMarkupControlled, onRequestMarkup]);

  // Allow Escape to cancel while the screenshot base image is capturing or showing a capture error
  useEffect(() => {
    if (!shouldRenderDefaultMarkup || markupImageSrc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      handleCloseMarkup();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCloseMarkup, markupImageSrc, shouldRenderDefaultMarkup]);

  const handleConfirmMarkup = useCallback(
    async (exported: BrowserMarkupExport) => {
      if (onMarkupConfirm) {
        const res = await onMarkupConfirm(exported);
        if (res === false) return;
        handleCloseMarkup();
        return;
      }

      if (onSendToAgent) {
        const safeUrl = sanitizeAnnotationUrl(currentUrl) || "about:blank";
        const pageTitle = cefTab?.title || activePage?.title || title || "Browser";
        const markdown = [
          "## 浏览器标注截图",
          `- 页面：${pageTitle} (${safeUrl})`,
          `- 尺寸：${exported.width}×${exported.height} · 标注数：${exported.shapeCount}`,
          "",
          `![标注截图](${exported.dataUrl})`,
        ].join("\n");
        const ok = await onSendToAgent(markdown, { imageDataUrl: exported.dataUrl });
        if (ok) {
          toast("已发送标注截图给 Agent");
          handleCloseMarkup();
        } else {
          toast("发送标注截图给 Agent 失败", true);
        }
        return;
      }

      const copied = await copyDataUrlPngToClipboard(exported.dataUrl);
      if (copied) {
        toast("已复制标注截图，可直接粘贴给 Agent");
        handleCloseMarkup();
        return;
      }
      triggerPngDownload(exported.dataUrl);
      toast("已保存标注 PNG，可拖入 Agent 对话框发送");
      handleCloseMarkup();
    },
    [activePage?.title, cefTab?.title, currentUrl, handleCloseMarkup, onMarkupConfirm, onSendToAgent, title, toast],
  );

  // Cross-platform keyboard shortcuts + Grab C/S/Escape transitions scoped to this browser pane
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      // Grab mode C / S / Escape shortcuts
      if (!effectiveMarkupActive && grabState.status !== "idle") {
        const lower = e.key.toLowerCase();
        if (
          (e.key === "Escape" || (!e.metaKey && !e.ctrlKey && !e.altKey && (lower === "c" || lower === "s"))) &&
          !isEditableKeyboardTarget(e.target)
        ) {
          const shortcutKey: "c" | "s" | "Escape" =
            e.key === "Escape" ? "Escape" : lower === "c" ? "c" : "s";
          const tr = transitionGrabMode(grabState, { type: "shortcut", key: shortcutKey });
          if (tr.effect !== "none" || tr.state !== grabState) {
            e.preventDefault();
            e.stopPropagation();
            setGrabState(tr.state);
            if (tr.effect === "copy-context" && tr.effectPayload) {
              handleCopyGrabContext(tr.effectPayload);
            } else if (tr.effect === "copy-screenshot" && tr.effectPayload) {
              handleCopyGrabScreenshot(tr.effectPayload);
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
          markupActive: effectiveMarkupActive,
        },
        resolveShortcutPlatform(),
      );
      if (!cmd) return;

      e.preventDefault();
      e.stopPropagation();
      if (cmd.startsWith("browser.selectSubTab:")) {
        const idx = Number.parseInt(cmd.slice("browser.selectSubTab:".length), 10);
        const targetPage = Number.isFinite(idx) && idx >= 1 ? pages[idx - 1] : undefined;
        if (targetPage && !targetPage.active) {
          void runAct("switch", { op: "tabs", tabAction: "switch", page: targetPage.label });
        }
        return;
      }
      switch (cmd) {
        case "browser.focusAddressBar": {
          const input = urlFormRef.current?.querySelector("input");
          input?.focus();
          input?.select();
          break;
        }
        case "browser.find": {
          const seed = extractSingleLineSelection();
          setFindState((prev) => {
            const opened = openFindInPage(prev);
            return seed ? setFindQuery(opened, seed) : opened;
          });
          requestAnimationFrame(() => {
            const input = rootRef.current?.querySelector<HTMLInputElement>('[data-testid="browser-find-bar"] input');
            input?.focus();
            input?.select();
          });
          break;
        }
        case "browser.reload":
        case "browser.hardReload":
          if (cefTab) void handleCefNav("reload", { reload: true });
          else void runAct("reload", { op: "reload", page: activePage?.label, fastOpen: true });
          break;
        case "browser.back":
          if (cefTab) void handleCefNav("back", { back: true });
          else void runAct("back", { op: "back", page: activePage?.label, fastOpen: true });
          break;
        case "browser.forward":
          if (cefTab) void handleCefNav("forward", { forward: true });
          else void runAct("forward", { op: "forward", page: activePage?.label, fastOpen: true });
          break;
        case "browser.showHistory":
          toggleHistoryPopover();
          break;
        case "browser.zoomIn":
          applyZoomDirection("in");
          break;
        case "browser.zoomOut":
          applyZoomDirection("out");
          break;
        case "browser.zoomReset":
          applyZoomDirection("reset");
          break;
        case "browser.grabElement":
          handleToggleGrabIntent("copy");
          break;
        case "browser.annotateElement":
          handleToggleGrabIntent("annotate");
          break;
      }
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [
    activePage?.label,
    applyZoomDirection,
    cefTab,
    grabState,
    handleCefNav,
    handleCopyGrabContext,
    handleCopyGrabScreenshot,
    handleToggleGrabIntent,
    effectiveMarkupActive,
    pages,
    runAct,
    toggleHistoryPopover,
  ]);

  // Register active browser find bar globally so Mod+G / Mod+Shift+G step page matches.
  useEffect(() => {
    if (!findState.open) return;
    return registerActivePaneFind(`ai-browser:${findRegId}`);
  }, [findRegId, findState.open]);

  const activePaneRef = useRef(active);
  activePaneRef.current = active;
  const markupActiveRef = useRef(effectiveMarkupActive);
  markupActiveRef.current = effectiveMarkupActive;
  const findStateRef = useRef(findState);
  findStateRef.current = findState;
  const runFindInPageRef = useRef(runFindInPage);
  runFindInPageRef.current = runFindInPage;
  const handleCloseFindRef = useRef(handleCloseFind);
  handleCloseFindRef.current = handleCloseFind;

  // Listen to unified PANE_FIND_EVENT when this browser pane is visible/active so Cmd/Ctrl+F
  // works without focus traps (e.g. when focus sits on neutral body or a native CEF surface).
  useEffect(() => {
    const onPaneFind = (ev: Event) => {
      const detail = (ev as CustomEvent<PaneFindEventDetail>).detail;
      if (!detail) return;
      if (!activePaneRef.current || markupActiveRef.current) return;
      if (!isPaneElementActive(rootRef.current)) return;
      if (detail.action === "open") {
        setFindState((prev) => {
          const opened = openFindInPage(prev);
          return detail.seedQuery ? setFindQuery(opened, detail.seedQuery) : opened;
        });
        requestAnimationFrame(() => {
          const input = rootRef.current?.querySelector<HTMLInputElement>('[data-testid="browser-find-bar"] input');
          input?.focus();
          input?.select();
        });
      } else if (detail.action === "next") {
        if (findStateRef.current.open && findStateRef.current.query.trim()) {
          void runFindInPageRef.current(findStateRef.current.query, 1);
        }
      } else if (detail.action === "prev") {
        if (findStateRef.current.open && findStateRef.current.query.trim()) {
          void runFindInPageRef.current(findStateRef.current.query, -1);
        }
      } else if (detail.action === "close") {
        if (findStateRef.current.open) {
          handleCloseFindRef.current();
        }
      }
    };
    window.addEventListener(PANE_FIND_EVENT, onPaneFind);
    return () => window.removeEventListener(PANE_FIND_EVENT, onPaneFind);
  }, []);

  const inputQueueRef = useRef<Promise<void>>(Promise.resolve());
  const handleSendInput = useCallback(
    async (input: PortalInputAction) => {
      const isDiscrete =
        (input.type === "pointer" &&
          (input.action === "down" || input.action === "up" || input.action === "click" || input.action === "dblclick")) ||
        input.type === "key" ||
        input.type === "text" ||
        input.type === "navigate";
      const dispatchNow = async () => {
        try {
          await rpcCall(hostId, "portal.input", { portalId: resolvedPortalId, input }, 6_000);
        } catch {
          // ignore transient pointer errors
        }
      };
      if (!isDiscrete) {
        await dispatchNow();
        return;
      }
      const next = inputQueueRef.current.then(dispatchNow, dispatchNow);
      inputQueueRef.current = next.catch(() => {});
      await next;
    },
    [hostId, resolvedPortalId],
  );

  const statusText =
    portalItem?.aiBrowserStatusText ??
    space?.statusText ??
    (ownership === "agentHandoff"
      ? space?.handoffReason || "AI 需要你协助完成后再继续"
      : ownership === "agentWorking"
        ? "AI 正在操控页面"
        : isAiAssociated
          ? "你已接管，完成后可交还 AI"
          : "自由浏览");
  const networkCount = portalItem?.aiBrowserNetworkCount ?? space?.networkCount ?? netTotal;

  const syntheticItem: PortalItem = useMemo(
    () =>
      portalItem
        ? guardedPortalDims &&
          (portalItem.width !== guardedPortalDims.width || portalItem.height !== guardedPortalDims.height)
          ? {
              ...portalItem,
              width: guardedPortalDims.width,
              height: guardedPortalDims.height,
            }
          : portalItem
        : {
            id: resolvedPortalId,
            hostId,
            kind: "browser",
            title: space?.name || title || "浏览器空间",
            url: currentUrl || "about:blank",
            canInteract: true,
            width: Math.max(320, Math.round(stageBox.width)),
            height: Math.max(240, Math.round(stageBox.height)),
            createdAt: space?.createdAt ?? Date.now(),
            updatedAt: space?.updatedAt ?? Date.now(),
            aiBrowserSpaceId: spaceId,
            aiBrowserPageLabel: activePage?.label ?? "p1",
            aiBrowserOwnership: ownership,
          },
    [
      activePage?.label,
      currentUrl,
      guardedPortalDims,
      hostId,
      ownership,
      portalItem,
      resolvedPortalId,
      space,
      spaceId,
      stageBox.height,
      stageBox.width,
      title,
    ],
  );

  const showGhostCursor = isAiCursorOverlayVisible({
    cursor: activeCursor,
    ownership,
    hidden: !hasLiveSession || cefNativeActive,
    nowMs: nowTick,
    persistWhileWorking: true,
  });

  const ghostOverlayGeometry = useMemo(() => {
    if (!showGhostCursor || !activeCursor) return null;
    const imgW = syntheticItem.width ?? 1280;
    const imgH = syntheticItem.height ?? 820;
    const vw = Math.max(1, activeCursor.viewportW || imgW);
    const vh = Math.max(1, activeCursor.viewportH || imgH);
    const frame = computePortalFrameRect({
      stageWidth: Math.max(1, stageBox.width),
      stageHeight: Math.max(1, stageBox.height),
      contentWidth: vw,
      contentHeight: vh,
      zoom,
      panX: pan.x,
      panY: pan.y,
    });
    return projectCursorToStage(activeCursor, frame, "full");
  }, [
    activeCursor,
    pan.x,
    pan.y,
    showGhostCursor,
    stageBox.height,
    stageBox.width,
    syntheticItem.height,
    syntheticItem.width,
    zoom,
  ]);

  const renderStageCursorOverlay = useCallback(
    (stageRect: ContainedFrameRect) => (
      <>
        <AiBrowserCursorTrailLayer
          cursor={activeCursor}
          ownership={ownership}
          stageRect={stageRect}
          surface="full"
          spaceId={spaceId}
          portalId={resolvedPortalId}
          pageKey={activePage?.label ?? livePageLabel}
          hidden={!hasLiveSession || cefNativeActive || active === false}
          persistWhileWorking={false}
          trailHoldMs={CURSOR_TRAIL_EPHEMERAL_HOLD_MS}
        />
        <AiBrowserCursorOverlay
          cursor={activeCursor}
          ownership={ownership}
          stageRect={stageRect}
          surface="full"
          spaceId={spaceId}
          portalId={resolvedPortalId}
          pageKey={activePage?.label ?? livePageLabel}
          hidden={!hasLiveSession || cefNativeActive || active === false}
          persistWhileWorking
        />
      </>
    ),
    [
      active,
      activeCursor,
      activePage?.label,
      cefNativeActive,
      hasLiveSession,
      livePageLabel,
      ownership,
      resolvedPortalId,
      spaceId,
    ],
  );

  useEffect(() => {
    // Only emit cursor ownership telemetry from AiBrowserTabPane for CEF tabs — CDP tabs
    // mount PortalRemoteStage which already owns cursor telemetry with real hover state,
    // avoiding duplicate conflicting owner=user <-> owner=none oscillations.
    if (!hasLiveSession || cefNativeActive || !cefTab) return;
    const owner: "agent" | "user" | "none" = ghostOverlayGeometry
      ? "agent"
      : ownership === "agentWorking"
        ? "agent"
        : "user";
    const overlayCount = ghostOverlayGeometry ? 1 : 0;
    const key = `${owner}:${overlayCount}:${Math.round(ghostOverlayGeometry?.x ?? -1)}:${Math.round(ghostOverlayGeometry?.y ?? -1)}`;
    if (lastAibCursorDiagRef.current === key) return;
    lastAibCursorDiagRef.current = key;
    trackBrowserCursorState({
      engine: "cef",
      owner,
      overlayCount,
      hovering: false,
      x: ghostOverlayGeometry ? Math.round(ghostOverlayGeometry.x) : undefined,
      y: ghostOverlayGeometry ? Math.round(ghostOverlayGeometry.y) : undefined,
    });
  }, [cefNativeActive, cefTab, ghostOverlayGeometry, hasLiveSession, ownership]);

  const selectedEntry = useMemo(
    () => netEntries.find((e) => e.requestId === selectedReqId) ?? null,
    [netEntries, selectedReqId],
  );

  const profileLabel = space?.profileLabel || "Pocket 持久";
  const isEphemeralProfile = Boolean(
    space?.profileId?.startsWith("ephemeral") || profileLabel.includes("临时") || profileLabel.includes("无痕"),
  );
  // Keep the 30px tab strip stable from the first page so opening a 2nd tab never shifts stage height (1314 <-> 1284 jitter).
  const showMultiTabs = pages.length >= 1;

  // Auto-hydrate local AI/CEF browser spaces on mount while strictly skipping remote hosts
  // (strictly requires `localHostId === hostId` so LAN peers never receive automatic cookie dumps)
  // and isolating ephemeral CEF contexts via `spaceId`.
  useEffect(() => {
    if (!isStrictLocalHost || !native.cookieImportSupported() || isBlankEphemeralSpace(spaceId)) return;
    if (cefTab) {
      const ephemeral = Boolean(cefTab.ephemeral || isEphemeralProfile);
      void autoCookieSync.syncTarget({
        target: "cef",
        ...(ephemeral ? { spaceId } : {}),
        isLocalHost: isStrictLocalHost,
        localHostId,
        targetHostId: hostId,
        trigger: "space-open",
        reloadPanels: false,
      });
      return;
    }
    void autoCookieSync.syncTarget({
      target: "cdp",
      spaceId,
      isLocalHost: isStrictLocalHost,
      localHostId,
      targetHostId: hostId,
      trigger: "space-open",
      reloadPanels: false,
    });
  }, [cefTab, hostId, isEphemeralProfile, isStrictLocalHost, localHostId, spaceId]);

  const handleOpenDevTools = useCallback(async () => {
    const currentCef = cefTabRef.current;
    trackBrowserToolAction({
      engine: currentCef ? "cef" : "cdp",
      tool: "devtools",
      phase: "start",
    });
    if (currentCef && native.cefSupported()) {
      try {
        await native.cefTabDevtools(currentCef.tabId);
        trackBrowserToolAction({ engine: "cef", tool: "devtools", phase: "ok" });
      } catch (err) {
        trackBrowserToolAction({ engine: "cef", tool: "devtools", phase: "error", detail: String(err) });
        toast((err as Error)?.message || "打开开发者工具失败", true);
      }
      return;
    }
    setNetOpen((v) => !v);
    trackBrowserToolAction({ engine: "cdp", tool: "devtools", phase: "ok" });
  }, [toast]);

  const handleAttachGrabToAgent = useCallback(
    async (payload: ElementGrabPayload) => {
      const canonical = resolveCanonicalPayload(payload);
      const text = formatGrabContext(canonical);
      if (onSendToAgent) {
        const ok = await onSendToAgent(text, {
          imageDataUrl: canonical.screenshot?.dataUrl,
        });
        if (ok) {
          setGrabState((prev) => transitionGrabMode(prev, { type: "reset" }).state);
          return;
        }
      }
      void copyToClipboard(text);
      toast("已复制元素上下文，可直接粘贴给 Agent");
      setGrabState((prev) => transitionGrabMode(prev, { type: "reset" }).state);
    },
    [onSendToAgent, resolveCanonicalPayload, toast],
  );

  const handleCopyReproReport = useCallback(() => {
    const activeTool = effectiveMarkupActive
      ? "markup"
      : grabState.status !== "idle"
        ? grabState.intent === "annotate"
          ? "annotate"
          : "grab"
        : findState.open
          ? "find"
          : "none";
    const report = formatScenarioReproReport({
      engine: cefTab ? "cef" : "cdp",
      url: currentUrl || undefined,
      stageRect: { width: Math.round(stageBox.width), height: Math.round(stageBox.height) },
      viewport: activeViewportPreset
        ? { width: activeViewportPreset.width, height: activeViewportPreset.height }
        : { width: Math.round(cdpStageMetrics.contentWidth), height: Math.round(cdpStageMetrics.contentHeight) },
      cursorOwner: ghostOverlayGeometry ? "agent" : ownership === "agentWorking" ? "agent" : "user",
      annotationCount: pageAnnotations.length,
      activeTool,
    });
    void copyToClipboard(report);
    toast("已复制场景复现报告");
  }, [
    activeViewportPreset,
    cdpStageMetrics.contentHeight,
    cdpStageMetrics.contentWidth,
    cefTab,
    currentUrl,
    effectiveMarkupActive,
    findState.open,
    ghostOverlayGeometry,
    grabState.intent,
    grabState.status,
    ownership,
    pageAnnotations.length,
    stageBox.height,
    stageBox.width,
    toast,
  ]);

  const toggleMoreMenu = () => {
    if (morePos) {
      setMorePos(null);
      return;
    }
    if (cefTabRef.current) void captureCefFrozenBackdrop();
    const btn = moreBtnRef.current;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const menuW = 248;
    const left = Math.max(10, Math.min(window.innerWidth - menuW - 10, r.right - menuW));
    const top = Math.max(10, Math.min(window.innerHeight - 380, r.bottom + 6));
    setMorePos({ left, top });
  };

  return (
    <div ref={rootRef} tabIndex={-1} className="aib-root" data-testid="ai-browser-tab-pane">
      {/* Row 1 (38px): Single primary toolbar */}
      <div ref={barRef} className="aib-bar">
        <div className="aib-nav-group">
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="浏览器空间总览"
            aria-label="空间总览"
            onClick={() => openBrowserHub()}
          >
            <LayoutGrid size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="后退"
            aria-label="后退"
            disabled={busyOp !== null || !hasLiveSession || (cefTab !== null && !cefTab.canGoBack)}
            onClick={() => {
              if (cefTab) {
                void handleCefNav("back", { back: true });
              } else {
                void runAct("back", { op: "back", page: activePage?.label, fastOpen: true });
              }
            }}
          >
            <ArrowLeft size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="前进"
            aria-label="前进"
            disabled={busyOp !== null || !hasLiveSession || (cefTab !== null && !cefTab.canGoForward)}
            onClick={() => {
              if (cefTab) {
                void handleCefNav("forward", { forward: true });
              } else {
                void runAct("forward", { op: "forward", page: activePage?.label, fastOpen: true });
              }
            }}
          >
            <ArrowRight size={14} />
          </PocketIconButton>
          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            tooltip="刷新页面"
            aria-label="刷新页面"
            disabled={busyOp !== null || !hasLiveSession}
            onClick={() => {
              if (cefTab) {
                void handleCefNav("reload", { reload: true });
              } else {
                void runAct("reload", { op: "reload", page: activePage?.label, fastOpen: true });
              }
            }}
          >
            <RotateCw size={13.5} className={busyOp === "reload" || cefTab?.loading ? "pk-spin" : undefined} />
          </PocketIconButton>
        </div>

        <form ref={urlFormRef} className="aib-url-form" onSubmit={(e) => void handleNavigateSubmit(e)}>
          <span
            className={`aib-url-status-dot ${
              ownership === "agentHandoff"
                ? "is-handoff"
                : ownership === "agentWorking"
                  ? "is-working"
                  : "is-user"
            }`}
            title={statusText}
            aria-label={statusText}
          />
          <PocketInput
            mono
            className={`aib-url-input has-engine${showStreamStats && streamMetrics.fps > 0 ? " has-fps" : ""}`}
            value={urlDraft}
            placeholder="输入网址或搜索词并按 Enter"
            aria-label="AI 浏览器地址栏"
            onFocus={() => {
              if (cefTabRef.current) void captureCefFrozenBackdrop();
              setUrlFocused(true);
              setOmniboxActiveIdx(0);
            }}
            onBlur={() => {
              window.setTimeout(() => setUrlFocused(false), 120);
            }}
            onChange={(e) => {
              setUrlDraft(e.target.value);
              setOmniboxActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return;
              if (!urlSuggestionsOpen) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setOmniboxActiveIdx((i) => (i + 1) % omniboxSuggestions.length);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setOmniboxActiveIdx((i) => (i - 1 + omniboxSuggestions.length) % omniboxSuggestions.length);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setUrlFocused(false);
              } else if (e.key === "Enter" && omniboxActiveIdx > 0) {
                const picked = omniboxSuggestions[omniboxActiveIdx];
                if (picked) {
                  e.preventDefault();
                  if (picked.kind === "open-tab" && picked.tabId) {
                    setUrlFocused(false);
                    void runAct("switch", { op: "tabs", tabAction: "switch", page: picked.tabId });
                  } else {
                    void navigateToUrl(picked.url);
                  }
                }
              }
            }}
          />
          <div className="aib-url-trail">
            {activeViewportPreset ? (
              <button
                type="button"
                className="aib-fps-pill mono"
                style={{ pointerEvents: "auto", cursor: "pointer" }}
                title="点击恢复默认自适应视口"
                onClick={() => setViewportPresetId("default")}
              >
                {formatViewportSizeBadge(activeViewportPreset)}
              </button>
            ) : null}
            {Math.abs(zoom - 1) > 0.005 ? (
              <button
                type="button"
                className="aib-fps-pill mono"
                style={{ pointerEvents: "auto", cursor: "pointer" }}
                title="点击重置缩放至 100%"
                onClick={() => applyZoomDirection("reset")}
              >
                {formatZoomBadge(zoom)}
              </button>
            ) : null}
            {isEphemeralProfile ? (
              <span className="aib-ephemeral-pill mono" title="无痕空间">
                <Shield size={11} />
                <span className="aib-ephemeral-text">无痕</span>
              </span>
            ) : cefTab ? (
              <span className="aib-engine-pill is-cef mono" title="CEF 内核">
                CEF
              </span>
            ) : isRemoteHost ? (
              <span
                className="aib-engine-pill is-remote mono"
                title={isDirectLink ? "远端直连" : "远端中继"}
              >
                远程
              </span>
            ) : (
              <span className="aib-engine-pill is-ai" title="AI 浏览器">
                AI 引擎
              </span>
            )}
            {showStreamStats && streamMetrics.fps > 0 && !cefNativeActive ? (
              <span className="aib-fps-pill mono" title={`画面传输速率：${streamMetrics.fps} fps · ${streamMetrics.kbps} KB/s`}>
                {streamMetrics.fps} fps
              </span>
            ) : null}
          </div>

          {urlSuggestionsOpen ? (
            <div
              role="listbox"
              aria-label="地址栏建议"
              data-testid="browser-omnibox-suggestions"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: "calc(100% + 4px)",
                zIndex: 60,
                padding: 4,
                borderRadius: 10,
                border: "1px solid var(--divider)",
                background: "var(--surface)",
                boxShadow: "var(--shadow-lg)",
                display: "flex",
                flexDirection: "column",
                gap: 2,
              }}
            >
              {omniboxSuggestions.map((item, idx) => (
                <button
                  key={`${item.kind}:${item.url}:${item.tabId ?? ""}`}
                  type="button"
                  role="option"
                  aria-selected={idx === omniboxActiveIdx}
                  className={`aib-menu-item${idx === omniboxActiveIdx ? " is-active" : ""}`}
                  style={{
                    background: idx === omniboxActiveIdx ? "var(--accent-soft)" : undefined,
                  }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    if (item.kind === "open-tab" && item.tabId) {
                      setUrlFocused(false);
                      void runAct("switch", { op: "tabs", tabAction: "switch", page: item.tabId });
                    } else {
                      void navigateToUrl(item.url);
                    }
                  }}
                >
                  <span className="aib-menu-icon is-page">
                    {item.kind === "search" ? (
                      <Search size={12} />
                    ) : item.kind === "history" ? (
                      <Clock size={12} />
                    ) : (
                      <Globe size={12} />
                    )}
                  </span>
                  <span className="aib-menu-label">{item.title || item.url}</span>
                  <span className="aib-menu-meta mono">
                    {item.kind === "open-tab"
                      ? "已打开"
                      : item.kind === "history"
                        ? "历史"
                        : item.kind === "search"
                          ? "搜索"
                          : "访问"}
                  </span>
                </button>
              ))}
            </div>
          ) : null}
        </form>

        <div className="aib-end-group">
          {pages.length > 0 ? (
            <BrowserTabIndexStrip
              pages={pages}
              maxVisible={6}
              aiWorking={ownership === "agentWorking" || ownership === "agentHandoff"}
              compact
              onSelectPage={(pg) => {
                if (!pg.active || pg.label !== livePageLabel || pages.length > 1) {
                  void runAct("switch", { op: "tabs", tabAction: "switch", page: pg.label });
                }
              }}
            />
          ) : null}
          {showDownloadChip && latestDownload ? (
            <PocketButton
              size="sm"
              variant="soft"
              className="aib-ctrl-btn aib-download-chip"
              title={`${latestDownload.name}\n${latestDownload.path}`}
              onClick={() => {
                setSeenDownloadId(latestDownload.id);
                if (latestDownload.path) void native.localRevealInFolder({ path: latestDownload.path }).catch(() => {});
              }}
            >
              <Download size={13} />
              <span className="aib-ctrl-label">
                {latestDownload.state === "progress"
                  ? latestDownload.percent >= 0
                    ? `${latestDownload.percent}%`
                    : "下载中"
                  : latestDownload.state === "complete"
                    ? "已下载"
                    : "下载失败"}
              </span>
            </PocketButton>
          ) : null}
          {hasLiveSession && ownership === "agentWorking" ? (
            <PocketButton
              size="sm"
              variant="soft"
              className="aib-ctrl-btn"
              title="暂停 AI 并由你直接操作页面"
              disabled={busyOp !== null}
              onClick={() => void runAct("takeover", { op: "takeover" }, "已切换为你接管")}
            >
              <Hand size={13} />
              <span className="aib-ctrl-label">接管</span>
            </PocketButton>
          ) : hasLiveSession && ownership === "user" && isAiAssociated ? (
            <PocketButton
              size="sm"
              variant="primary"
              className="aib-ctrl-btn"
              title="交还控制权给 AI 继续执行"
              disabled={busyOp !== null}
              onClick={() => void runAct("resume", { op: "resume" }, "已交还 AI 继续执行")}
            >
              <Play size={13} />
              <span className="aib-ctrl-label">交还 AI</span>
            </PocketButton>
          ) : null}

          <PocketIconButton
            size="sm"
            className="aib-icon-btn"
            active={findState.open}
            disabled={!hasLiveSession}
            tooltip="页面内查找"
            aria-label="页面内查找"
            onClick={() => {
              if (findState.open) {
                handleCloseFind();
              } else {
                setFindState((prev) => openFindInPage(prev));
              }
            }}
          >
            <Search size={14} />
          </PocketIconButton>

          {!collapsedStages.has("grab") ? (
            <PocketIconButton
              size="sm"
              className="aib-icon-btn"
              active={grabState.status !== "idle" && grabState.intent === "copy"}
              tooltip="抓取页面元素上下文"
              aria-label="抓取页面元素上下文"
              onClick={() => handleToggleGrabIntent("copy")}
            >
              <Crosshair size={14} />
            </PocketIconButton>
          ) : null}

          {!collapsedStages.has("annotate") ? (
            <PocketIconButton
              size="sm"
              className="aib-icon-btn bp-annotate-btn"
              active={grabState.status !== "idle" && grabState.intent === "annotate"}
              tooltip={
                pageAnnotations.length > 0
                  ? `页面批注（已有 ${pageAnnotations.length} 条）`
                  : "添加设计批注"
              }
              aria-label="添加设计批注"
              onClick={() => handleToggleGrabIntent("annotate")}
            >
              {pageAnnotations.length > 0 ? (
                <span className="bp-count-badge mono" data-testid="browser-annotate-count">
                  {pageAnnotations.length}
                </span>
              ) : null}
              <MessageSquarePlus size={14} />
            </PocketIconButton>
          ) : null}

          {!collapsedStages.has("draw") ? (
            <PocketIconButton
              size="sm"
              className="aib-icon-btn"
              active={effectiveMarkupActive}
              disabled={!effectiveMarkupActive && !hasLiveSession && !cefTab}
              tooltip={
                effectiveMarkupActive
                  ? "退出截图涂鸦标注"
                  : !hasLiveSession && !cefTab
                    ? "打开页面后可截图涂鸦标注"
                    : "截图涂鸦标注"
              }
              aria-label="截图涂鸦标注"
              onClick={handleRequestMarkup}
            >
              <Pencil size={13.5} />
            </PocketIconButton>
          ) : null}

          <PocketIconButton
            ref={historyBtnRef}
            size="sm"
            className="aib-icon-btn"
            active={historyPos !== null}
            aria-label="浏览历史"
            aria-expanded={historyPos !== null}
            tooltip={historyPos ? "关闭浏览历史" : "浏览历史"}
            onClick={toggleHistoryPopover}
          >
            <Clock size={14} />
          </PocketIconButton>

          {!collapsedStages.has("devtools") ? (
            <PocketIconButton
              size="sm"
              className="aib-icon-btn"
              active={netOpen && !cefTab}
              disabled={!hasLiveSession && !cefTab}
              tooltip="开发者工具"
              aria-label="开发者工具"
              onClick={() => void handleOpenDevTools()}
            >
              <Code2 size={14} />
            </PocketIconButton>
          ) : null}

          {cefReady && !cefTab?.windowed && !collapsedStages.has("external") ? (
            <PocketIconButton
              size="sm"
              className="aib-icon-btn"
              tooltip="独立 Chromium 窗口"
              aria-label="独立 Chromium 窗口"
              disabled={busyOp !== null}
              onClick={() => void handleCefPopout()}
            >
              <AppWindow size={14} />
            </PocketIconButton>
          ) : null}

          {isLocalHost && native.cookieImportSupported() && !collapsedStages.has("import") ? (
            <CookieImportButton
              compact
              currentHost={currentUrlHost}
              cdpTarget={{
                hostId,
                spaceId,
                useCefDirect: Boolean(cefTab),
                ephemeral: Boolean(cefTab?.ephemeral || isEphemeralProfile),
                onImported: () => {
                  if (cefTab) {
                    void handleCefNav("reload", { reload: true });
                  } else {
                    void refreshStatus();
                  }
                },
              }}
            />
          ) : null}

          {onSplitBeside ? (
            <PocketIconButton
              size="sm"
              className="aib-icon-btn"
              tooltip="与 Agent 左右分屏对照"
              aria-label="与 Agent 左右分屏对照"
              onClick={onSplitBeside}
            >
              <Columns2 size={14} />
            </PocketIconButton>
          ) : null}

          <PocketIconButton
            ref={moreBtnRef}
            size="sm"
            className="aib-icon-btn"
            active={morePos !== null}
            aria-label="更多浏览器操作"
            aria-haspopup="menu"
            aria-expanded={morePos !== null}
            tooltip={morePos ? "关闭更多操作" : "更多操作"}
            onClick={toggleMoreMenu}
          >
            <MoreHorizontal size={15} />
          </PocketIconButton>
        </div>
      </div>

      {/* Row 2 (28px, conditional): Sub-tabs strip — ONLY shown when space has >= 2 pages */}
      {showMultiTabs ? (
        <div className="aib-subtabs-row" data-testid="ai-browser-subtabs">
          <div className="aib-subtabs-list" role="tablist" aria-label="浏览器空间子标签页">
            {pages.map((pg, idx) => (
              <div
                key={pg.label}
                role="tab"
                tabIndex={0}
                aria-selected={Boolean(pg.active)}
                className={`aib-subtab${pg.active ? " is-active" : ""}`}
                title={`${pg.title || pg.url || "新标签页"} (${pg.label})`}
                onClick={() => {
                  if (!pg.active || pg.label !== livePageLabel || pages.length > 1) {
                    void runAct("switch", { op: "tabs", tabAction: "switch", page: pg.label });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (!pg.active || pg.label !== livePageLabel || pages.length > 1) {
                      void runAct("switch", { op: "tabs", tabAction: "switch", page: pg.label });
                    }
                  }
                }}
              >
                <span className="aib-subtab-idx mono">{idx + 1}</span>
                <span className="aib-subtab-title">{pg.title || pg.url || "新标签页"}</span>
                <button
                  type="button"
                  className="aib-subtab-x"
                  aria-label={`关闭页面 ${pg.title || pg.label}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void runAct("closeTab", { op: "tabs", tabAction: "close", page: pg.label });
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
          <PocketIconButton
            size="sm"
            className="aib-subtab-add"
            tooltip="新建标签页"
            aria-label="新建标签页"
            disabled={busyOp !== null}
            onClick={() =>
              void runAct("newTab", {
                op: "tabs",
                tabAction: "open",
                url: "about:blank",
              })
            }
          >
            <Plus size={13} />
          </PocketIconButton>
        </div>
      ) : null}

      {/* Row 3 (conditional): Actionable handoff alert — ONLY shown when AI explicitly asks human to step in */}
      {ownership === "agentHandoff" ? (
        <div className="aib-handoff-banner inline-alert" role="status" data-testid="ai-browser-handoff-banner">
          <div className="aib-handoff-copy">
            <span className="aib-pulse-dot is-handoff" aria-hidden />
            <span className="aib-handoff-text truncate" title={space?.handoffReason || statusText}>
              AI 需要你协助：{space?.handoffReason || statusText}
            </span>
          </div>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={busyOp !== null}
            onClick={() => void runAct("takeover", { op: "takeover" }, "已接管，完成后点击「交还 AI」")}
          >
            <Hand size={12} />
            <span>开始处理</span>
          </PocketButton>
        </div>
      ) : null}

      {/* Row 3b (conditional): Inline HTML5 video compatibility bar for codec-less CEF tabs */}
      {cefNeedsVideoRecovery ? (
        <div
          className="aib-handoff-banner inline-alert"
          role="status"
          data-testid="ai-browser-media-compat-banner"
        >
          <div className="aib-handoff-copy">
            <AlertTriangle size={14} style={{ color: "var(--warn-text)", flex: "none" }} />
            <span className="aib-handoff-text truncate">
              {cefHtml5Unsupported
                ? "当前内核不支持此视频播放，可切到原生浏览器"
                : "当前内核缺少部分视频解码，可切到原生浏览器播放"}
            </span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none" }}>
            <PocketButton
              size="sm"
              variant="primary"
              onClick={openCurrentUrlInNative60fps}
            >
              <Play size={12} />
              <span>切到原生浏览器</span>
            </PocketButton>
            <PocketIconButton
              size="sm"
              aria-label="暂时忽略视频兼容提示"
              onClick={() => setDismissedMediaCompatUrl(currentUrl)}
            >
              <X size={12} />
            </PocketIconButton>
          </div>
        </div>
      ) : null}

      {/* Docked Find-in-page strip outside stageWrapRef so CEF NSView resizes cleanly without blanking */}
      {findState.open ? (
        <div className="web-docked-find" data-testid="aib-docked-find">
          <BrowserFindBar
            state={findState}
            onQueryChange={(q) => {
              setFindState((prev) => setFindQuery(prev, q));
              if (!q.trim() && hasLiveSessionRef.current) {
                void evalActiveGuest(buildClearFindScript());
              }
            }}
            onCommitQuery={(q) => void runFindInPage(q, 0)}
            onFindNext={() => void runFindInPage(findState.query, 1)}
            onFindPrev={() => void runFindInPage(findState.query, -1)}
            onClose={handleCloseFind}
          />
        </div>
      ) : null}

      {/* Main Stage + Optional Network Inspector */}
      <div className="aib-body">
        <div
          className={`aib-stage-wrap${
            hasLiveSession && ownership === "agentWorking"
              ? " is-working"
              : hasLiveSession && ownership === "agentHandoff"
                ? " is-handoff"
                : hasLiveSession && ownership === "user"
                  ? " is-user"
                  : ""
          }`}
          ref={stageWrapRef}
          data-ownership={hasLiveSession ? ownership : "idle"}
        >
          {hasLiveSession && !cefNativeActive && ownership === "agentWorking" ? (
            <div className="aib-stage-aura" aria-hidden="true" />
          ) : null}
          {cefTab?.windowed ? (
            <div className="aib-empty">
              <div className="aib-empty-card">
                <div className="aib-empty-head">
                  <span className="aib-empty-icon">
                    <AppWindow size={18} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: "calc(14px * var(--ts, 1))" }}>
                      独立 Chromium 窗口运行中
                    </div>
                    <div className="mono truncate" style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)", marginTop: 2 }}>
                      {cefTab.url || "about:blank"}
                    </div>
                  </div>
                </div>
                <div className="aib-empty-presets">
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    onClick={async () => {
                      await native.cefTabClose(cefTab.tabId).catch(() => {});
                      setCefTab(null);
                    }}
                  >
                    关闭独立窗口
                  </PocketButton>
                </div>
              </div>
            </div>
          ) : cefNativeActive ? (
            <div
              className="aib-empty"
              aria-label="CEF 158 原生渲染视口"
              data-testid="ai-browser-cef-stage"
            >
              {showCefFrozenBackdrop && cefBackdropSrc ? (
                <img
                  src={cefBackdropSrc}
                  alt="CEF 冻结背景帧"
                  className="bp-frozen-backdrop"
                  data-testid="ai-browser-cef-backdrop"
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    objectFit: "contain",
                    pointerEvents: "none",
                    userSelect: "none",
                  }}
                />
              ) : null}
              {!cefSurfaceAttached ? (
                <div className="aib-empty-card">
                  <div className="aib-empty-head">
                    <span className="aib-empty-icon">
                      <Globe size={18} />
                    </span>
                    <div style={{ fontWeight: 700, fontSize: "calc(13.5px * var(--ts, 1))" }}>
                      正在连接 CEF 158 渲染画面…
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          ) : hasLiveSession && (!active || docHidden) ? null : hasLiveSession ? (
            <PortalRemoteStage
              item={syntheticItem}
              controlMode="pointer"
              showRemoteCursor
              hasExternalGhostPointer={showGhostCursor}
              agentCursorActive={showGhostCursor}
              remoteCursorStyle={remoteCursorStyle}
              zoom={zoom}
              pan={pan}
              onPanChange={setPan}
              onZoomChange={(nextZoom) => setZoom(clampZoomFactor(nextZoom))}
              latchedMods={[]}
              onConsumeLatchedMods={() => {}}
              onSendInput={handleSendInput}
              onViewportChange={syncViewportToHost}
              onMetricsChange={showStreamStats ? setStreamMetrics : undefined}
              onStagePointerHover={handleStagePointerHover}
              renderStageOverlay={renderStageCursorOverlay}
              placeholder={
                <div className="aib-empty">
                  <div className="aib-empty-card">
                    <div className="aib-empty-head">
                      <span className="aib-empty-icon">
                        <Sparkles size={18} />
                      </span>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: "calc(13.5px * var(--ts, 1))" }}>
                          正在连接浏览器画面…
                        </div>
                        <div style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)", marginTop: 2 }}>
                          支持直接点击、滚轮、中文输入法与 AI 接管协作。
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              }
            />
          ) : (
            <div className="aib-empty">
              <div className="aib-empty-card">
                <div className="aib-empty-head">
                  <span className="aib-empty-icon">
                    <Globe size={18} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: "calc(14px * var(--ts, 1))" }}>
                      浏览器空间已就绪
                    </div>
                    <div style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)", marginTop: 2 }}>
                      在上方输入网址开始浏览，或让 AI 接管执行自动化任务。
                    </div>
                  </div>
                </div>
                <div className="aib-empty-presets">
                  {[
                    { label: "Bing", url: "https://www.bing.com" },
                    { label: "B 站", url: "https://www.bilibili.com" },
                    { label: "GitHub", url: "https://github.com" },
                  ].map((p) => (
                    <PocketButton
                      key={p.url}
                      size="sm"
                      variant="soft"
                      disabled={busyOp !== null}
                      onClick={() => {
                        void navigateToUrl(p.url);
                      }}
                    >
                      <Globe size={12} />
                      <span>{p.label}</span>
                    </PocketButton>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Element Grab & DOM Design-Feedback Annotations overlay */}
          <BrowserAnnotationOverlay
            browserPageId={activeBrowserPageId}
            currentUrl={currentUrl}
            stageRect={stageRect}
            viewport={projectedOverlayViewport}
            grabState={projectedGrabState}
            hoveredPayload={projectedHoveredPayload}
            annotations={projectedPageAnnotations}
            limitReached={annotationLimitReached}
            selectedAnnotationId={editingAnnotationId}
            onSelectedAnnotationChange={setEditingAnnotationId}
            showGrabConfirmationSheet
            onPickAtPoint={(pt) => void handlePickAtPoint(pt)}
            onAddAnnotation={handleAddAnnotation}
            onUpdateAnnotation={(annotationId, patch) =>
              setAnnotationStore((prev) =>
                updatePageAnnotation(prev, activeBrowserPageId, annotationId, patch),
              )
            }
            onDeleteAnnotation={(annotationId) =>
              setAnnotationStore((prev) =>
                deletePageAnnotation(prev, activeBrowserPageId, annotationId),
              )
            }
            onClearAnnotations={() =>
              setAnnotationStore((prev) => clearPageAnnotations(prev, activeBrowserPageId))
            }
            onCancelPending={() =>
              setGrabState((prev) => transitionGrabMode(prev, { type: "cancel-annotation" }).state)
            }
            onCopyGrabContext={handleCopyGrabContext}
            onCopyGrabScreenshot={(p) => void handleCopyGrabScreenshot(p)}
            onAttachGrabToAgent={(p) => void handleAttachGrabToAgent(p)}
            onSendToAgent={handleSendAnnotationsToAgent}
            onDisarm={() => setGrabState((prev) => transitionGrabMode(prev, { type: "reset" }).state)}
          />

          {/* Load-error classification & backoff recovery banner */}
          {loadFailure ? (
            <div
              role="alert"
              data-testid="browser-load-failure-banner"
              style={{
                position: "absolute",
                left: 12,
                right: 12,
                bottom: 12,
                zIndex: 26,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "8px 12px",
                borderRadius: 10,
                border: "1px solid var(--line-pink)",
                background: "var(--surface)",
                boxShadow: "var(--shadow)",
                color: "var(--ink)",
                fontSize: fs(12),
              }}
            >
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <AlertTriangle size={15} style={{ color: "var(--warn-text)", flex: "none" }} />
                <span className="truncate">{describeLoadFailure(loadFailure.info)}</span>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none" }}>
                <PocketButton
                  size="sm"
                  variant="soft"
                  onClick={() => void navigateToUrl(loadFailure.url, loadFailure.attempt + 1)}
                >
                  立即重试
                </PocketButton>
                <PocketIconButton size="sm" aria-label="忽略提示" onClick={() => setLoadFailure(null)}>
                  <X size={12} />
                </PocketIconButton>
              </div>
            </div>
          ) : null}

          {/* Screenshot markup overlay (custom renderMarkupSlot overrides default BrowserMarkupOverlay) */}
          {hasCustomMarkupSlot ? (
            renderMarkupSlot
          ) : shouldRenderDefaultMarkup ? (
            markupImageSrc ? (
              <BrowserMarkupOverlay
                imageSrc={markupImageSrc}
                initialWidth={Math.max(320, Math.round(stageBox.width || 960))}
                initialHeight={Math.max(240, Math.round(stageBox.height || 540))}
                confirmLabel="发送给 Agent"
                onConfirm={handleConfirmMarkup}
                onClose={handleCloseMarkup}
              />
            ) : (
              <div
                role="region"
                aria-label="截图画板标注"
                data-testid={markupCaptureError ? "browser-markup-error" : "browser-markup-loading"}
                style={{
                  position: "absolute",
                  inset: 0,
                  zIndex: 40,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: 16,
                  background: "var(--page)",
                  color: "var(--ink)",
                }}
              >
                <div className="aib-empty-card">
                  <div className="aib-empty-head">
                    <span className="aib-empty-icon">
                      {markupCaptureError ? (
                        <AlertTriangle size={18} />
                      ) : (
                        <Camera size={18} />
                      )}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: fs(13.5) }}>
                        {markupCaptureError ? "无法截取当前页面画面" : "正在截取当前页面画面…"}
                      </div>
                      <div style={{ fontSize: fs(12), color: "var(--muted)", marginTop: 2 }}>
                        {markupCaptureError ?? "截取完成后即可使用画笔、箭头、矩形、文字等工具标注并发送给 Agent。"}
                      </div>
                    </div>
                  </div>
                  <div className="aib-empty-presets">
                    {markupCaptureError ? (
                      <PocketButton
                        size="sm"
                        variant="primary"
                        disabled={markupCapturing}
                        onClick={() => void startMarkupCapture()}
                      >
                        <RefreshCw size={12} className={markupCapturing ? "pk-spin" : undefined} />
                        <span>重新截取</span>
                      </PocketButton>
                    ) : null}
                    <PocketButton size="sm" variant="ghost" onClick={handleCloseMarkup}>
                      <X size={12} />
                      <span>取消</span>
                    </PocketButton>
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>

        {/* Collapsible Network Inspector Drawer */}
        {netOpen ? (
          <div className="aib-net-drawer" data-testid="ai-browser-net-drawer">
            <div className="aib-net-head">
              <div className="aib-net-filters">
                <div className="segmented" role="tablist" aria-label="抓包过滤类型">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "xhr", label: "Fetch/XHR" },
                      { id: "doc", label: "文档" },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={netTab === t.id}
                      className={netTab === t.id ? "active" : undefined}
                      onClick={() => setNetTab(t.id)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <PocketInput
                  mono
                  className="aib-net-search"
                  value={netSearch}
                  placeholder="按 URL / 接口路径筛选…"
                  aria-label="按 URL 筛选网络请求"
                  onChange={(e) => setNetSearch(e.target.value)}
                />
                <PocketBadge tone="neutral">
                  <span className="mono">{netEntries.length} / {netTotal}</span>
                </PocketBadge>
              </div>
              <div className="aib-net-actions">
                <PocketIconButton
                  size="sm"
                  tooltip="刷新抓包列表"
                  aria-label="刷新抓包列表"
                  disabled={netLoading}
                  onClick={() => void fetchNetworkList()}
                >
                  <RefreshCw size={13} className={netLoading ? "pk-spin" : undefined} />
                </PocketIconButton>
                <PocketIconButton
                  size="sm"
                  tooltip="清空抓包"
                  aria-label="清空抓包"
                  onClick={async () => {
                    try {
                      await rpcCall(hostId, "browser.net", {
                        spaceId,
                        page: activePage?.label,
                        action: "clear",
                      });
                      setNetEntries([]);
                      setNetTotal(0);
                      setSelectedReqId(null);
                      setSelectedBody(null);
                    } catch (err) {
                      toast((err as Error)?.message || "清空失败", true);
                    }
                  }}
                >
                  <Trash2 size={13} />
                </PocketIconButton>
                <PocketIconButton size="sm" tooltip="收起网络抓包" aria-label="收起网络抓包" onClick={() => setNetOpen(false)}>
                  <X size={13} />
                </PocketIconButton>
              </div>
            </div>

            <div className="aib-net-body">
              <div className="aib-net-list">
                {netEntries.length === 0 ? (
                  <div className="aib-net-empty">
                    {netLoading ? "正在读取抓包记录…" : "暂无匹配的 HTTP 请求（打开或操作网页后将自动记录）"}
                  </div>
                ) : (
                  netEntries.map((entry) => {
                    const { path, host } = shortNetPath(entry.url);
                    const statusTone =
                      entry.failed || (entry.status !== undefined && entry.status >= 400)
                        ? "is-err"
                        : entry.status !== undefined && entry.status >= 200 && entry.status < 300
                          ? "is-ok"
                          : "is-mid";
                    return (
                      <button
                        key={entry.requestId}
                        type="button"
                        className={`aib-net-row${selectedReqId === entry.requestId ? " is-selected" : ""}`}
                        onClick={() => void selectRequest(entry)}
                      >
                        <span className="aib-net-method mono">{entry.method}</span>
                        <span className={`aib-net-status mono ${statusTone}`}>
                          {entry.failed ? "ERR" : entry.status ?? "…"}
                        </span>
                        <span className="truncate mono" title={entry.url}>
                          {path}
                          {host ? <span style={{ color: "var(--faint)", marginLeft: 6 }}>{host}</span> : null}
                        </span>
                        <span className="mono" style={{ color: "var(--muted)", textAlign: "right" }}>
                          {entry.durationMs !== undefined ? `${entry.durationMs}ms` : "-"}
                        </span>
                        <span className="mono" style={{ color: "var(--faint)", textAlign: "right" }}>
                          {formatBytes(entry.encodedDataLength)}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="aib-net-detail">
                {selectedEntry ? (
                  <>
                    <div className="aib-net-detail-head">
                      <div className="segmented" role="tablist" aria-label="请求详情视图">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={netDetailTab === "body"}
                          className={netDetailTab === "body" ? "active" : undefined}
                          onClick={() => setNetDetailTab("body")}
                        >
                          响应体
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={netDetailTab === "headers"}
                          className={netDetailTab === "headers" ? "active" : undefined}
                          onClick={() => setNetDetailTab("headers")}
                        >
                          Headers
                        </button>
                      </div>
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const text =
                            netDetailTab === "body"
                              ? selectedBody
                                ? prettyBody(selectedBody)
                                : ""
                              : JSON.stringify(
                                  {
                                    url: selectedEntry.url,
                                    method: selectedEntry.method,
                                    status: selectedEntry.status,
                                    requestHeaders: selectedEntry.requestHeaders ?? {},
                                    responseHeaders: selectedEntry.responseHeaders ?? {},
                                  },
                                  null,
                                  2,
                                );
                          void copyToClipboard(text);
                          toast("已复制到剪贴板");
                        }}
                      >
                        <Copy size={12} />
                        <span>复制</span>
                      </PocketButton>
                    </div>
                    <div className="aib-net-detail-url mono">
                      <strong>{selectedEntry.method}</strong> {selectedEntry.url}
                    </div>
                    {netDetailTab === "body" ? (
                      <pre className="aib-net-code mono">
                        {bodyLoading
                          ? "正在读取响应体…"
                          : selectedBody
                            ? prettyBody(selectedBody)
                            : "点击左侧任意请求查看响应体 JSON/文本"}
                      </pre>
                    ) : (
                      <pre className="aib-net-code mono">
                        {JSON.stringify(
                          {
                            status: selectedEntry.status,
                            statusText: selectedEntry.statusText,
                            resourceType: selectedEntry.resourceType,
                            mimeType: selectedEntry.mimeType,
                            durationMs: selectedEntry.durationMs,
                            fromCache: selectedEntry.fromCache,
                            requestHeaders: selectedEntry.requestHeaders ?? {},
                            responseHeaders: selectedEntry.responseHeaders ?? {},
                            ...(selectedEntry.postData ? { postData: selectedEntry.postData } : {}),
                          },
                          null,
                          2,
                        )}
                      </pre>
                    )}
                  </>
                ) : (
                  <div className="aib-net-empty">点击左侧任意请求查看响应体 JSON 与请求头</div>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* Semantic "⋯ 更多" popover menu */}
      {morePos && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={moreMenuRef}
              className="aib-more-menu"
              role="menu"
              aria-label="更多浏览器操作"
              data-testid="ai-browser-more-menu"
              style={{
                left: morePos.left,
                top: morePos.top,
                width: 248,
                maxHeight: "calc(100vh - 24px)",
                overflowY: "auto",
              }}
            >
              <div className="aib-menu-group-label">页面</div>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={busyOp !== null}
                onClick={() => {
                  setMorePos(null);
                  void runAct("newTab", { op: "tabs", tabAction: "open", url: "about:blank" });
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Plus size={13} />
                </span>
                <span className="aib-menu-label">新建标签页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={busyOp !== null || !hasLiveSession}
                onClick={async () => {
                  setMorePos(null);
                  const res = await runAct("screenshot", { op: "screenshot", page: activePage?.label });
                  if (res?.ok && res.screenshotPath) {
                    toast(`截图已保存：${res.screenshotPath}`);
                  }
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Camera size={13} />
                </span>
                <span className="aib-menu-label">保存页面截图</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={!currentUrl || currentUrl === "about:blank"}
                onClick={() => {
                  setMorePos(null);
                  if (currentUrl) {
                    void copyToClipboard(currentUrl);
                    toast("已复制当前网址");
                  }
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Copy size={13} />
                </span>
                <span className="aib-menu-label">复制当前网址</span>
              </button>

              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                onClick={() => {
                  setMorePos(null);
                  setFindState((prev) => openFindInPage(prev));
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Search size={13} />
                </span>
                <span className="aib-menu-label">页面内查找</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                onClick={() => {
                  setMorePos(null);
                  toggleHistoryPopover();
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Clock size={13} />
                </span>
                <span className="aib-menu-label">浏览历史</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                onClick={() => {
                  setMorePos(null);
                  handleToggleGrabIntent("copy");
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Crosshair size={13} />
                </span>
                <span className="aib-menu-label">抓取页面元素</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                onClick={() => {
                  setMorePos(null);
                  handleToggleGrabIntent("annotate");
                }}
              >
                <span className="aib-menu-icon is-page">
                  <MessageSquarePlus size={13} />
                </span>
                <span className="aib-menu-label">添加设计批注</span>
                {pageAnnotations.length > 0 ? (
                  <span className="aib-menu-meta mono">{pageAnnotations.length}</span>
                ) : null}
              </button>
              <button
                type="button"
                role="menuitem"
                className={`aib-menu-item${effectiveMarkupActive ? " is-active" : ""}`}
                disabled={!effectiveMarkupActive && !hasLiveSession && !cefTab}
                onClick={() => {
                  setMorePos(null);
                  handleRequestMarkup();
                }}
              >
                <span className="aib-menu-icon is-page">
                  <Pencil size={13} />
                </span>
                <span className="aib-menu-label">截图涂鸦标注</span>
                {effectiveMarkupActive ? <Check size={13} className="aib-menu-check" /> : null}
              </button>

              <div className="aib-menu-sep" />
              <div className="aib-menu-group-label">视图与缩放</div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  padding: "4px 8px",
                }}
              >
                <span style={{ fontSize: fs(11.5), color: "var(--muted)" }}>缩放</span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <PocketIconButton size="sm" aria-label="缩小" onClick={() => applyZoomDirection("out")}>
                    <Minus size={12} />
                  </PocketIconButton>
                  <button
                    type="button"
                    className="aib-menu-meta mono"
                    style={{ cursor: "pointer" }}
                    title="重置缩放至 100%"
                    onClick={() => applyZoomDirection("reset")}
                  >
                    {formatZoomBadge(zoom)}
                  </button>
                  <PocketIconButton size="sm" aria-label="放大" onClick={() => applyZoomDirection("in")}>
                    <Plus size={12} />
                  </PocketIconButton>
                </div>
              </div>
              <div style={{ padding: "4px 8px", display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: fs(11), color: "var(--muted)" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    {activeViewportPreset?.mobile ? <Smartphone size={11} /> : <Monitor size={11} />}
                    <span>视口尺寸</span>
                  </span>
                  <span className="mono" style={{ fontSize: fs(10.5) }}>
                    {activeViewportPreset ? formatViewportSizeBadge(activeViewportPreset) : "自适应"}
                  </span>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                  <button
                    type="button"
                    className={`pk-btn ${viewportPresetId === "default" ? "primary" : "ghost"} sm`}
                    style={{ height: 22, padding: "0 7px", fontSize: fs(10.5) }}
                    onClick={() => setViewportPresetId("default")}
                  >
                    自适应
                  </button>
                  {VIEWPORT_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`pk-btn ${viewportPresetId === p.id ? "primary" : "ghost"} sm mono`}
                      style={{ height: 22, padding: "0 6px", fontSize: fs(10) }}
                      title={`${p.id} (${formatViewportSizeBadge(p)})`}
                      onClick={() => setViewportPresetId(p.id)}
                    >
                      {p.width}
                    </button>
                  ))}
                </div>
              </div>
              {currentOrigin ? (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "4px 8px",
                  }}
                >
                  <span style={{ fontSize: fs(11.5), color: "var(--muted)" }}>站点外观</span>
                  <div className="segmented" role="tablist" aria-label="站点配色模式">
                    {(
                      [
                        { id: "match", label: "自动", icon: Monitor },
                        { id: "light", label: "浅", icon: Sun },
                        { id: "dark", label: "深", icon: Moon },
                      ] as const
                    ).map((opt) => {
                      const Icon = opt.icon;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="tab"
                          aria-selected={activeSiteColorScheme === opt.id}
                          className={activeSiteColorScheme === opt.id ? "active" : undefined}
                          onClick={() => handleSiteColorSchemeChange(opt.id)}
                        >
                          <Icon size={11} />
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="aib-menu-sep" />
              <div className="aib-menu-group-label">窗口</div>
              {onSplitBeside ? (
                <button
                  type="button"
                  role="menuitem"
                  className="aib-menu-item"
                  onClick={() => {
                    setMorePos(null);
                    onSplitBeside();
                  }}
                >
                  <span className="aib-menu-icon is-window">
                    <Columns2 size={13} />
                  </span>
                  <span className="aib-menu-label">与 Agent 分屏对照</span>
                </button>
              ) : null}
              {cefReady ? (
                <button
                  type="button"
                  role="menuitem"
                  className="aib-menu-item"
                  disabled={busyOp !== null}
                  onClick={() => {
                    setMorePos(null);
                    void handleCefPopout();
                  }}
                >
                  <span className="aib-menu-icon is-window">
                    <AppWindow size={13} />
                  </span>
                  <span className="aib-menu-label">独立 Chromium 窗口</span>
                </button>
              ) : null}
              {isLocalHost && native.cefSupported() && cefStatus && (!cefStatus.installed || cefStatus.needsUpdate) ? (
                <button
                  type="button"
                  role="menuitem"
                  className="aib-menu-item"
                  disabled={cefInstalling || cefStatus.downloading}
                  onClick={() => {
                    setMorePos(null);
                    void handleInstallCefInline();
                  }}
                >
                  <span className="aib-menu-icon is-window">
                    <Download size={13} />
                  </span>
                  <span className="aib-menu-label">
                    {cefInstalling || cefStatus.downloading
                      ? "正在下载 CEF 158 内核…"
                      : cefStatus.needsUpdate
                        ? "更新 CEF 158 内核"
                        : "下载 CEF 158 原生内核"}
                  </span>
                </button>
              ) : null}
              {isLocalHost && native.browserSupported() ? (
                <button
                  type="button"
                  role="menuitem"
                  className="aib-menu-item"
                  onClick={() => {
                    setMorePos(null);
                    openCurrentUrlInNative60fps();
                  }}
                >
                  <span className="aib-menu-icon is-window">
                    <Globe size={13} />
                  </span>
                  <span className="aib-menu-label">用原生浏览器打开当前页</span>
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                disabled={busyOp !== null || !hasLiveSession}
                onClick={() => {
                  setMorePos(null);
                  void runAct(
                    "popout",
                    { op: "popout", url: currentUrl || undefined },
                    "已在系统浏览器打开该链接",
                  );
                }}
              >
                <span className="aib-menu-icon is-window">
                  <ExternalLink size={13} />
                </span>
                <span className="aib-menu-label">在系统浏览器打开链接</span>
              </button>

              <div className="aib-menu-sep" />
              <div className="aib-menu-group-label">调试</div>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={netOpen}
                className={`aib-menu-item${netOpen ? " is-active" : ""}`}
                onClick={() => {
                  setMorePos(null);
                  setNetOpen((v) => !v);
                }}
              >
                <span className="aib-menu-icon is-debug">
                  <Activity size={13} />
                </span>
                <span className="aib-menu-label">网络抓包</span>
                <span className="aib-menu-meta mono">{networkCount}</span>
                {netOpen ? <Check size={13} className="aib-menu-check" /> : null}
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showStreamStats}
                className={`aib-menu-item${showStreamStats ? " is-active" : ""}`}
                onClick={() => {
                  setMorePos(null);
                  setShowStreamStats((v) => !v);
                }}
              >
                <span className="aib-menu-icon is-debug">
                  <Gauge size={13} />
                </span>
                <span className="aib-menu-label">显示串流帧率</span>
                {showStreamStats ? <Check size={13} className="aib-menu-check" /> : null}
              </button>
              <button
                type="button"
                role="menuitem"
                className="aib-menu-item"
                onClick={() => {
                  setMorePos(null);
                  handleCopyReproReport();
                }}
              >
                <span className="aib-menu-icon is-debug">
                  <FileText size={13} />
                </span>
                <span className="aib-menu-label">复制场景复现报告</span>
              </button>

              {hasLiveSession ? (
                <>
                  <div className="aib-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="aib-menu-item is-danger"
                    disabled={busyOp !== null}
                    onClick={() => {
                      setMorePos(null);
                      setFinishConfirmOpen(true);
                    }}
                  >
                    <span className="aib-menu-icon is-danger">
                      <Trash2 size={13} />
                    </span>
                    <span className="aib-menu-label">删除此浏览器空间</span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}

      {/* Browser History Popover */}
      <BrowserHistoryPopover
        open={historyPos !== null}
        anchorPos={historyPos}
        historyState={historyState}
        onNavigate={(url) => void navigateToUrl(url)}
        onRemoveEntry={removeSharedBrowserHistory}
        onUndoRemove={undoRemoveSharedBrowserHistory}
        onClearRange={clearSharedBrowserHistory}
        onClose={() => setHistoryPos(null)}
      />

      {/* A dialog the page opened (alert / confirm / prompt / leave page) */}
      <PocketModal
        open={cefDialogOpen}
        onOpenChange={(next) => {
          if (!next) answerCefDialog(false);
        }}
        title={
          cefDialog?.dialogType === "beforeunload"
            ? cefDialog.isReload
              ? "重新加载此网站？"
              : "离开此网站？"
            : `${hostOf(cefDialog?.origin) || "网页"} 显示`
        }
        width={440}
      >
        <div className="aib-confirm-body aib-dialog-message">
          {cefDialog?.dialogType === "beforeunload"
            ? cefDialog.message || "系统可能不会保存你所做的更改。"
            : cefDialog?.message}
        </div>
        {cefDialog?.dialogType === "prompt" ? (
          <PocketInput
            autoFocus
            value={cefDialogText}
            aria-label="网页输入"
            onChange={(e) => setCefDialogText(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposingEvent(e)) return;
              if (e.key === "Enter") answerCefDialog(true);
            }}
          />
        ) : null}
        <div className="aib-confirm-actions">
          {cefDialog?.dialogType === "alert" ? null : (
            <PocketButton variant="ghost" onClick={() => answerCefDialog(false)}>
              取消
            </PocketButton>
          )}
          <PocketButton variant="primary" onClick={() => answerCefDialog(true)}>
            {cefDialog?.dialogType === "beforeunload" ? (cefDialog.isReload ? "重新加载" : "离开") : "确定"}
          </PocketButton>
        </div>
      </PocketModal>

      {/* Confirmation modal for deleting the browser space */}
      <PocketModal
        open={finishConfirmOpen}
        onOpenChange={(next) => {
          if (!next && busyOp !== "finish") setFinishConfirmOpen(false);
        }}
        title="删除浏览器空间"
        width={420}
      >
        <div className="aib-confirm-body">
          确认删除「{space?.name || title || "当前浏览器空间"}」？该空间下的全部标签页与正在执行的 AI 浏览任务将被关闭。
        </div>
        <div className="aib-confirm-actions">
          <PocketButton
            variant="ghost"
            disabled={busyOp === "finish"}
            onClick={() => setFinishConfirmOpen(false)}
          >
            取消
          </PocketButton>
          <PocketButton
            variant="danger"
            disabled={busyOp === "finish"}
            onClick={async () => {
              if (cefTab) {
                await native.cefTabClose(cefTab.tabId).catch(() => {});
                setCefTab(null);
                setCefSurfaceAttached(false);
              }
              const res = await runAct("finish", { op: "finish", keep: [] }, "已删除浏览器空间");
              setFinishConfirmOpen(false);
              if (res?.ok || cefTab) onClosedSpace?.();
            }}
          >
            <Trash2 size={13} />
            <span>{busyOp === "finish" ? "正在删除…" : "确认删除"}</span>
          </PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}
