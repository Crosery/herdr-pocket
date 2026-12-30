/**
 * Engine-agnostic browser adapter unifying native 60fps WKWebView (`WebPane`)
 * and AI/CEF browser sessions (`AiBrowserTabPane`) behind a single contract.
 */
import {
  buildAnnotationPinMarkers,
  type AnnotationRect,
  type BrowserAnnotation,
} from "./browserAnnotations";
import {
  isBrowserPanelClosedError,
  runNativeBrowserOpWithRecovery,
} from "./browserPanelHibernation";
import {
  clampZoomFactor,
  isLegacyUaDowngradeUrl,
  recoverLegacyUaDowngradeUrl,
  resolveDowngradeRecoveryAction,
  type BrowserLoadFailureClassification,
  type DowngradeRecoveryInput,
  type DowngradeRecoveryOutput,
  type SiteColorScheme,
  type ViewportPreset,
} from "./browserUx";
import { native, type CefTabSummary } from "./native";
import { rpcCall } from "./relay";

export interface BrowserGuestPin {
  id: string;
  badge: number;
  selector: string;
  rectPage: { x: number; y: number; width: number; height: number };
  isFixed?: boolean;
  commentPreview?: string;
  intent?: string;
  active?: boolean;
}

export interface BrowserFindOptions {
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
  clear?: boolean;
}

export interface BrowserFindResult {
  activeMatchOrdinal: number;
  matches: number;
}

export type BrowserGrabMode = "off" | "grab" | "annotate";

export type BrowserGuestEvent =
  | {
      id: string;
      kind: "grab-hover";
      rect?: AnnotationRect;
      tagName?: string;
      selector?: string;
      payload?: unknown;
    }
  | {
      id: string;
      kind: "grab-pick";
      viaContextMenu?: boolean;
      payload?: unknown;
    }
  | { id: string; kind: "grab-cancel" }
  | { id: string; kind: "pin-click"; annotationId: string }
  | {
      id: string;
      kind: "viewport";
      scrollX?: number;
      scrollY?: number;
      viewportWidth?: number;
    }
  | { id: string; kind: "shortcut"; command?: string; key?: string };

export interface BrowserEngineCapabilities {
  canCapturePng: boolean;
  canEvalDom: boolean;
  canZoom: boolean;
  canColorScheme: boolean;
  canViewport: boolean;
  canDevTools: boolean;
  canFind: boolean;
  isNativeOverlay: boolean;
}

export interface BrowserEngineAdapter {
  readonly kind: "native-wkwebview" | "ai-browser";
  readonly capabilities: BrowserEngineCapabilities;
  navigate(url: string): Promise<void>;
  back(): Promise<void>;
  forward(): Promise<void>;
  reload(hard?: boolean): Promise<void>;
  stop(): Promise<void>;
  captureScreenshotPng(): Promise<string | null>;
  evalJson<T = unknown>(js: string): Promise<T | null>;
  setGrabMode(mode: BrowserGrabMode): Promise<void>;
  syncGuestPins(pins: BrowserGuestPin[]): Promise<void>;
  findInPage(query: string, opts?: BrowserFindOptions): Promise<BrowserFindResult>;
  clearFind(): Promise<void>;
  setZoom(factor: number): Promise<void>;
  setColorScheme(scheme: SiteColorScheme): Promise<void>;
  setViewportPreset(preset: ViewportPreset | null): Promise<void>;
  openDevTools(): Promise<void>;
  setNativeOverlayVisible(visible: boolean): Promise<void>;
  onGuestEvent?(cb: (ev: BrowserGuestEvent) => void): () => void;
}

type OptionalCefEvalBridge = typeof native & {
  cefTabEval?: <T = unknown>(tabId: string, js: string) => Promise<T>;
};

export function checkLegacyUaDowngradeUrl(rawUrl: string): boolean {
  return isLegacyUaDowngradeUrl(rawUrl);
}

export function recoverLegacyUaUrl(rawUrl: string): string | null {
  return recoverLegacyUaDowngradeUrl(rawUrl);
}

export function resolveLegacyUaRecovery(input: DowngradeRecoveryInput): DowngradeRecoveryOutput {
  return resolveDowngradeRecoveryAction(input);
}

export function describeBrowserLoadFailure(info: BrowserLoadFailureClassification): string {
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

export function buildElementProbeScript(px: number, py: number): string {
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

export function buildFindScript(query: string, stepOffset: number): string {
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

export function buildClearFindScript(): string {
  return `(() => {
    try {
      window.__pocketFindIdx = -1;
      if (window.CSS && CSS.highlights) {
        CSS.highlights.delete("hp-find");
        CSS.highlights.delete("hp-find-active");
      }
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel && !sel.isCollapsed) sel.removeAllRanges();
    } catch {}
    return { activeMatch: 0, totalMatches: 0 };
  })()`;
}

export function buildColorSchemeScript(scheme: SiteColorScheme): string {
  const safe = JSON.stringify(scheme);
  return `(() => {
    const id = "__hp_cs__";
    const existing = document.getElementById(id);
    if (${safe} === "match") {
      if (existing) existing.remove();
      return true;
    }
    const style = existing || document.createElement("style");
    style.id = id;
    style.textContent = ":root { color-scheme: " + ${safe} + "; }";
    if (!existing && (document.head || document.documentElement)) {
      (document.head || document.documentElement).appendChild(style);
    }
    return true;
  })()`;
}

export function buildGuestPinsSyncScript(
  pins: readonly BrowserGuestPin[],
  token?: string,
): string {
  const safePins = JSON.stringify(pins);
  const safeToken = JSON.stringify(token ?? "");
  return `(() => {
    const hostId = "__hp_guest_pins_root__";
    const pins = ${safePins};
    let host = document.getElementById(hostId);
    if (!pins.length) {
      if (host) host.remove();
      return { synced: 0, token: ${safeToken} };
    }
    if (!host) {
      host = document.createElement("div");
      host.id = hostId;
      host.style.cssText = "position:fixed;inset:0;z-index:2147483645;pointer-events:none;";
      (document.body || document.documentElement).appendChild(host);
    }
    const root = host.shadowRoot || host.attachShadow({ mode: "open" });
    root.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = ".hp-pin{position:fixed;width:22px;height:22px;border-radius:999px;background:#f27ba6;color:#fff;border:2px solid #fff;font:700 11px/1 ui-monospace,monospace;display:grid;place-items:center;transform:translate(-50%,-50%);box-shadow:0 2px 8px rgba(0,0,0,.22);}";
    root.appendChild(style);
    const sx = window.scrollX || 0;
    const sy = window.scrollY || 0;
    for (const p of pins) {
      let x = (p.rectPage?.x || 0) + (p.rectPage?.width || 0) - (p.isFixed ? 0 : sx);
      let y = (p.rectPage?.y || 0) - (p.isFixed ? 0 : sy);
      if (p.selector) {
        try {
          const el = document.querySelector(p.selector);
          if (el) {
            const r = el.getBoundingClientRect();
            x = r.right;
            y = r.top;
          }
        } catch {}
      }
      const el = document.createElement("div");
      el.className = "hp-pin";
      el.textContent = String(p.badge);
      el.style.left = Math.max(12, Math.min((window.innerWidth || 1280) - 12, x)) + "px";
      el.style.top = Math.max(12, Math.min((window.innerHeight || 800) - 12, y)) + "px";
      root.appendChild(el);
    }
    return { synced: pins.length, token: ${safeToken} };
  })()`;
}

export function buildGuestPinsFromAnnotations(
  annotations: readonly BrowserAnnotation[],
  currentUrl: string | null,
  activeAnnotationId?: string | null,
): BrowserGuestPin[] {
  const markers = buildAnnotationPinMarkers(annotations, currentUrl);
  const byId = new Map(annotations.map((ann) => [ann.id, ann]));
  const pins: BrowserGuestPin[] = [];
  for (const m of markers) {
    const ann = byId.get(m.id);
    if (!ann) continue;
    pins.push({
      id: ann.id,
      badge: m.badge,
      selector: ann.payload.target.selector || "",
      rectPage: { ...m.rectPage },
      isFixed: m.isFixed,
      commentPreview: ann.comment.slice(0, 60),
      intent: ann.intent,
      active: activeAnnotationId === ann.id,
    });
  }
  return pins;
}

export function createNativeWebviewAdapter(
  tabId: string,
  opts?: {
    onViewportPreset?: (preset: ViewportPreset | null) => void;
    /** Called when a native panel reports closed/hibernated so the adapter transparently reopens it. */
    ensureOpen?: () => Promise<boolean>;
    /** Soft error hook replacing unhandled promise rejections on closed/failed native nav ops. */
    onNavError?: (err: unknown, op: string) => void;
  },
): BrowserEngineAdapter {
  const supported = native.browserSupported();
  const runNav = async (op: string, fn: () => Promise<void>, retryAfterReopen: boolean): Promise<void> => {
    if (!native.browserSupported()) return;
    await runNativeBrowserOpWithRecovery({
      op,
      run: fn,
      ensureOpen: opts?.ensureOpen,
      retryAfterReopen,
      onError: (err, name) => {
        opts?.onNavError?.(err, name);
      },
    });
  };
  return {
    kind: "native-wkwebview",
    capabilities: {
      canCapturePng: supported,
      canEvalDom: supported,
      canZoom: supported,
      canColorScheme: supported,
      canViewport: supported,
      canDevTools: supported,
      canFind: supported,
      isNativeOverlay: true,
    },

    async navigate(url: string): Promise<void> {
      await runNav("navigate", () => native.browserNavigate(tabId, { url }), true);
    },

    async back(): Promise<void> {
      await runNav("back", () => native.browserNavigate(tabId, { back: true }), false);
    },

    async forward(): Promise<void> {
      await runNav("forward", () => native.browserNavigate(tabId, { forward: true }), false);
    },

    async reload(): Promise<void> {
      // On panel-closed recovery, reopening already loads the current URL so do not double-reload.
      await runNav("reload", () => native.browserNavigate(tabId, { reload: true }), false);
    },

    async stop(): Promise<void> {
      if (!native.browserSupported()) return;
      try {
        await native.browserNavigate(tabId, { stop: true });
      } catch (err) {
        if (!isBrowserPanelClosedError(err)) {
          opts?.onNavError?.(err, "stop");
        }
      }
    },

    async captureScreenshotPng(): Promise<string | null> {
      if (!native.browserSupported()) return null;
      try {
        const png = await native.browserCaptureScreenshot(tabId);
        if (png && png.startsWith("data:image/")) return png;
      } catch {
        // fall through to snapshot fallback
      }
      try {
        const snap = await native.browserSnapshot(tabId);
        return snap && snap.startsWith("data:image/") ? snap : null;
      } catch {
        return null;
      }
    },

    async evalJson<T = unknown>(js: string): Promise<T | null> {
      if (!native.browserSupported()) return null;
      try {
        return await native.browserEval<T>(tabId, js);
      } catch {
        return null;
      }
    },

    async setGrabMode(mode: BrowserGrabMode): Promise<void> {
      if (!native.browserSupported()) return;
      await native.browserGrabSetMode(tabId, mode).catch(() => {});
    },

    async syncGuestPins(pins: BrowserGuestPin[]): Promise<void> {
      if (!native.browserSupported()) return;
      await native.browserPinsSync(tabId, pins).catch(() => {});
    },

    async findInPage(query: string, findOpts?: BrowserFindOptions): Promise<BrowserFindResult> {
      if (!native.browserSupported()) return { activeMatchOrdinal: 0, matches: 0 };
      try {
        const res = await native.browserFind(tabId, query, findOpts);
        if (res && typeof res.matches === "number") return res;
      } catch {
        // fall through to eval fallback
      }
      if (findOpts?.clear || !query.trim()) {
        await native.browserEval(tabId, buildClearFindScript()).catch(() => {});
        return { activeMatchOrdinal: 0, matches: 0 };
      }
      const step = findOpts?.findNext ? (findOpts.forward === false ? -1 : 1) : 0;
      const val = await native
        .browserEval<{ activeMatch?: number; totalMatches?: number }>(
          tabId,
          buildFindScript(query, step),
        )
        .catch(() => null);
      return {
        activeMatchOrdinal: typeof val?.activeMatch === "number" ? val.activeMatch : 0,
        matches: typeof val?.totalMatches === "number" ? val.totalMatches : 0,
      };
    },

    async clearFind(): Promise<void> {
      if (!native.browserSupported()) return;
      await native.browserFind(tabId, "", { clear: true }).catch(async () => {
        await native.browserEval(tabId, buildClearFindScript()).catch(() => {});
      });
    },

    async setZoom(factor: number): Promise<void> {
      if (!native.browserSupported()) return;
      await native.browserSetZoom(tabId, clampZoomFactor(factor)).catch(() => {});
    },

    async setColorScheme(scheme: SiteColorScheme): Promise<void> {
      if (!native.browserSupported()) return;
      await native.browserSetColorScheme(tabId, scheme).catch(async () => {
        await native.browserEval(tabId, buildColorSchemeScript(scheme)).catch(() => {});
      });
    },

    async setViewportPreset(preset: ViewportPreset | null): Promise<void> {
      opts?.onViewportPreset?.(preset);
    },

    async openDevTools(): Promise<void> {
      await runNav("devtools", () => native.browserOpenDevtools(tabId), true);
    },

    async setNativeOverlayVisible(visible: boolean): Promise<void> {
      if (!native.browserSupported()) return;
      try {
        await native.browserSetVisible(tabId, visible);
      } catch (err) {
        if (visible && isBrowserPanelClosedError(err) && opts?.ensureOpen) {
          await opts.ensureOpen().catch(() => {});
          return;
        }
        if (!isBrowserPanelClosedError(err)) {
          opts?.onNavError?.(err, "setVisible");
        }
      }
    },

    onGuestEvent(cb: (ev: BrowserGuestEvent) => void): () => void {
      return native.onBrowserGuestEvent((ev) => {
        if (!ev || ev.id !== tabId) return;
        switch (ev.kind) {
          case "grab-hover":
            cb({
              id: ev.id,
              kind: "grab-hover",
              rect: ev.rect,
              tagName: ev.tagName,
              selector: ev.selector,
              payload: ev.payload,
            });
            break;
          case "grab-pick":
            cb({
              id: ev.id,
              kind: "grab-pick",
              viaContextMenu: ev.viaContextMenu,
              payload: ev.payload,
            });
            break;
          case "grab-cancel":
            cb({ id: ev.id, kind: "grab-cancel" });
            break;
          case "pin-click":
            if (ev.annotationId) {
              cb({ id: ev.id, kind: "pin-click", annotationId: ev.annotationId });
            }
            break;
        }
      });
    },
  };
}

export interface AiBrowserAdapterDeps {
  hostId: string;
  spaceId: string;
  getPageLabel: () => string;
  getCefTab: () => CefTabSummary | null;
  hasLiveSession: () => boolean;
  onNavigateUrl: (url: string) => Promise<void>;
  onCefNav: (opLabel: string, op: { back?: boolean; forward?: boolean; reload?: boolean }) => Promise<void>;
  onCdpAct: (opLabel: string, params: Record<string, unknown>) => Promise<unknown>;
  captureBaseImage: () => Promise<string | null>;
  onViewportPreset?: (preset: ViewportPreset | null) => void;
  onToggleNetDrawer?: () => void;
}

export function createAiBrowserAdapter(deps: AiBrowserAdapterDeps): BrowserEngineAdapter {
  const evalRemoteOrCef = async <T = unknown>(js: string): Promise<T | null> => {
    const cef = deps.getCefTab();
    const cefEval = (native as OptionalCefEvalBridge).cefTabEval;
    if (cef && typeof cefEval === "function") {
      try {
        return await cefEval<T>(cef.tabId, js);
      } catch {
        // fall through to hostd browser.act eval when available
      }
    }
    if (!deps.hasLiveSession()) return null;
    try {
      const res = await rpcCall(
        deps.hostId,
        "browser.act",
        {
          spaceId: deps.spaceId,
          actor: "user",
          op: "eval",
          page: deps.getPageLabel(),
          expression: js,
        },
        6_000,
      );
      return (res?.value as T | undefined) ?? null;
    } catch {
      return null;
    }
  };

  return {
    kind: "ai-browser",
    capabilities: {
      canCapturePng: true,
      canEvalDom: true,
      canZoom: true,
      canColorScheme: true,
      canViewport: true,
      canDevTools: true,
      canFind: true,
      isNativeOverlay: Boolean(deps.getCefTab()),
    },

    async navigate(url: string): Promise<void> {
      await deps.onNavigateUrl(url);
    },

    async back(): Promise<void> {
      if (deps.getCefTab()) await deps.onCefNav("back", { back: true });
      else await deps.onCdpAct("back", { op: "back", page: deps.getPageLabel() });
    },

    async forward(): Promise<void> {
      if (deps.getCefTab()) await deps.onCefNav("forward", { forward: true });
      else await deps.onCdpAct("forward", { op: "forward", page: deps.getPageLabel() });
    },

    async reload(): Promise<void> {
      if (deps.getCefTab()) await deps.onCefNav("reload", { reload: true });
      else await deps.onCdpAct("reload", { op: "reload", page: deps.getPageLabel() });
    },

    async stop(): Promise<void> {
      // CDP/CEF stop is handled via reload toggle when active.
    },

    async captureScreenshotPng(): Promise<string | null> {
      return deps.captureBaseImage();
    },

    async evalJson<T = unknown>(js: string): Promise<T | null> {
      return evalRemoteOrCef<T>(js);
    },

    async setGrabMode(_mode: BrowserGrabMode): Promise<void> {
      // AiBrowserTabPane handles grab capture overlay via React pick shield + DOM probe.
    },

    async syncGuestPins(pins: BrowserGuestPin[]): Promise<void> {
      await evalRemoteOrCef(buildGuestPinsSyncScript(pins));
    },

    async findInPage(query: string, opts?: BrowserFindOptions): Promise<BrowserFindResult> {
      if (opts?.clear || !query.trim()) {
        await evalRemoteOrCef(buildClearFindScript());
        return { activeMatchOrdinal: 0, matches: 0 };
      }
      const stepOffset = opts?.findNext ? (opts.forward === false ? -1 : 1) : 0;
      const val = await evalRemoteOrCef<{ activeMatch?: number; totalMatches?: number }>(
        buildFindScript(query, stepOffset),
      );
      return {
        activeMatchOrdinal: typeof val?.activeMatch === "number" ? val.activeMatch : 0,
        matches: typeof val?.totalMatches === "number" ? val.totalMatches : 0,
      };
    },

    async clearFind(): Promise<void> {
      await evalRemoteOrCef(buildClearFindScript());
    },

    async setZoom(_factor: number): Promise<void> {
      // Zoom state is managed reactively by the pane stage.
    },

    async setColorScheme(scheme: SiteColorScheme): Promise<void> {
      const features =
        scheme === "match" ? [] : [{ name: "prefers-color-scheme", value: scheme }];
      if (deps.hasLiveSession()) {
        await rpcCall(
          deps.hostId,
          "browser.act",
          {
            spaceId: deps.spaceId,
            actor: "user",
            op: "cdp",
            page: deps.getPageLabel(),
            cdpMethod: "Emulation.setEmulatedMedia",
            cdpParams: { features },
          },
          4_000,
        ).catch(() => {});
      }
      await evalRemoteOrCef(buildColorSchemeScript(scheme));
    },

    async setViewportPreset(preset: ViewportPreset | null): Promise<void> {
      deps.onViewportPreset?.(preset);
    },

    async openDevTools(): Promise<void> {
      const cef = deps.getCefTab();
      if (cef && native.cefSupported()) {
        await native.cefTabDevtools(cef.tabId);
        return;
      }
      deps.onToggleNetDrawer?.();
    },

    async setNativeOverlayVisible(visible: boolean): Promise<void> {
      const cef = deps.getCefTab();
      if (cef && native.cefSupported()) {
        await native.cefSurfaceSetVisible(cef.tabId, visible);
      }
    },
  };
}
