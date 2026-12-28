import { isTauri, openExternalUrl } from "./bridge";
import { browserSpacesStore, createUserBrowserSpace, openBrowserTab } from "./browserSpaces";
import { isSafeLinkUrl } from "./markdownHtmlAst";
import { openAssistantInlineBrowser, openWebTab, shellStore } from "../shell/shellStore";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_PREFIX_RE = /^([a-z][a-z0-9+.-]*):/i;
const SAFE_TEL_RE = /^tel:[0-9+*#().\-\s]+$/i;
const MAX_TAB_TITLE_CHARS = 80;

/** Shared tooltip copy for links that default to the built-in browser with an external escape hatch. */
export const IN_APP_LINK_TITLE_HINT = "点击在内置浏览器打开 · 按住 Alt 或 Shift 点击可在系统浏览器打开";

export interface LinkClickModifiers {
  altKey?: boolean;
  shiftKey?: boolean;
}

export type LinkUrlClassification =
  | { kind: "http"; url: string; host: string }
  | { kind: "external_scheme"; url: string; scheme: "mailto" | "tel" }
  | { kind: "blocked"; reason: "empty" | "invalid_url" | "unsafe_protocol"; rawUrl: string };

export type LinkRouteDecision =
  | { action: "blocked"; reason: "empty" | "invalid_url" | "unsafe_protocol"; rawUrl: string }
  | { action: "in_app"; url: string; title: string; mode: "work_tab" | "assistant_inline" }
  | {
      action: "external";
      url: string;
      reason: "modifier" | "force_external" | "non_http_scheme" | "no_in_app_browser" | "explicit_callback";
    };

export interface OpenChatOrDocUrlOptions {
  /** Optional readable tab title (falls back to URL host when omitted or equal to raw URL). */
  title?: string;
  /** Optional workspace scope for `openWebTab`; defaults to `shellStore.get().selectedSpace`. */
  spaceKey?: string | null;
  /** Force opening in the external system browser (e.g. explicit "在系统浏览器打开" action). */
  forceExternal?: boolean;
  /** Click modifier state; holding Alt/Option or Shift opens externally as an escape hatch. */
  event?: LinkClickModifiers | null;
  /** Explicit legacy/test external opener callback; respected verbatim when supplied. */
  onOpenExternal?: (url: string) => void | Promise<void>;
  /** Override capability check (used by deterministic tests). */
  inAppAvailable?: boolean;
  /** Override active workbench mode (used by deterministic tests). */
  workbenchMode?: "work" | "assistant";
}

export interface InAppLinkRouterDeps {
  isInAppAvailable: () => boolean;
  getWorkbenchMode: () => "work" | "assistant";
  getSelectedSpace: () => string | null;
  openWorkWebTab: (url: string, title?: string, opts?: { spaceKey?: string | null }) => void;
  openAssistantWebView: (url: string, title: string) => void;
  openExternal: (url: string) => void | Promise<void>;
}

/** True when the user holds Alt/Option or Shift to force opening a link in the system browser. */
export function hasExternalOpenModifier(ev?: LinkClickModifiers | null): boolean {
  return Boolean(ev?.altKey || ev?.shiftKey);
}

/**
 * True when the embedded native desktop browser is available and mounted.
 * Returns false in H5 web, HarmonyOS, and mobile-narrow shell layouts so links gracefully
 * fall back to `openExternalUrl` instead of opening an unsupported placeholder tab.
 */
export function canUseInAppBrowser(): boolean {
  if (!isTauri()) return false;
  if (typeof document !== "undefined") {
    const inMobileOnlyShell = Boolean(document.querySelector(".mp-shell")) && !document.querySelector(".v3");
    if (inMobileOnlyShell) return false;
  }
  return true;
}

/**
 * Validates and classifies a link URL fail-closed:
 * - Allows only safe `http://` / `https://` for built-in browser routing.
 * - Allows safe `mailto:` / `tel:` strictly for external OS handoff.
 * - Rejects `javascript:`, `data:`, `vbscript:`, `blob:`, `file:`, control-char injection, and malformed URLs.
 */
export function classifyLinkUrl(rawUrl: string): LinkUrlClassification {
  const raw = typeof rawUrl === "string" ? rawUrl : "";
  const trimmed = raw.trim();
  if (!trimmed) {
    return { kind: "blocked", reason: "empty", rawUrl: raw };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { kind: "blocked", reason: "unsafe_protocol", rawUrl: raw };
  }
  const schemeMatch = SCHEME_PREFIX_RE.exec(trimmed);
  if (!schemeMatch) {
    return { kind: "blocked", reason: "invalid_url", rawUrl: raw };
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme === "http" || scheme === "https") {
    if (!isSafeLinkUrl(trimmed)) {
      return { kind: "blocked", reason: "unsafe_protocol", rawUrl: raw };
    }
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
        return { kind: "blocked", reason: "invalid_url", rawUrl: raw };
      }
      return { kind: "http", url: trimmed, host: parsed.host || parsed.hostname };
    } catch {
      return { kind: "blocked", reason: "invalid_url", rawUrl: raw };
    }
  }
  if (scheme === "mailto") {
    const body = trimmed.slice("mailto:".length).trim();
    if (!body || /\s/.test(body)) {
      return { kind: "blocked", reason: "invalid_url", rawUrl: raw };
    }
    return { kind: "external_scheme", url: trimmed, scheme: "mailto" };
  }
  if (scheme === "tel") {
    if (!SAFE_TEL_RE.test(trimmed) || !/\d/.test(trimmed)) {
      return { kind: "blocked", reason: "invalid_url", rawUrl: raw };
    }
    return { kind: "external_scheme", url: trimmed, scheme: "tel" };
  }
  return { kind: "blocked", reason: "unsafe_protocol", rawUrl: raw };
}

export function deriveInAppTabTitle(url: string, explicitTitle?: string, fallbackHost?: string): string {
  const cleanTitle = explicitTitle?.trim().replace(/\s+/g, " ") ?? "";
  if (cleanTitle && !/^https?:\/\//i.test(cleanTitle)) {
    return cleanTitle.length > MAX_TAB_TITLE_CHARS ? `${cleanTitle.slice(0, MAX_TAB_TITLE_CHARS - 1)}…` : cleanTitle;
  }
  if (fallbackHost?.trim()) return fallbackHost.trim();
  try {
    const parsed = new URL(url);
    if (parsed.host) return parsed.host;
  } catch {
    // fallback below
  }
  return url;
}

function openInAssistantInlineBrowser(url: string, title: string): void {
  const curInline = shellStore.get().assistantInlineBrowser;
  if (
    curInline?.kind === "native-browser" &&
    browserSpacesStore.get().spaces.some((sp) => sp.id === curInline.browserSpaceId)
  ) {
    const webId = openBrowserTab(curInline.browserSpaceId, url, title);
    openAssistantInlineBrowser({
      kind: "native-browser",
      browserSpaceId: curInline.browserSpaceId,
      webId,
      url,
      title,
      fromPip: false,
    });
    return;
  }
  const created = createUserBrowserSpace(title, url);
  openAssistantInlineBrowser({
    kind: "native-browser",
    browserSpaceId: created.id,
    webId: created.activeTabId,
    url,
    title: created.name,
    fromPip: false,
  });
}

const DEFAULT_DEPS: InAppLinkRouterDeps = {
  isInAppAvailable: canUseInAppBrowser,
  getWorkbenchMode: () => shellStore.get().workbenchMode,
  getSelectedSpace: () => shellStore.get().selectedSpace,
  openWorkWebTab: (url, title, opts) => openWebTab(url, title, opts),
  openAssistantWebView: openInAssistantInlineBrowser,
  openExternal: openExternalUrl,
};

/** Pure routing decision for chat, markdown, assistant notice, file preview, and terminal links. */
export function resolveLinkRouteDecision(
  rawUrl: string,
  opts?: OpenChatOrDocUrlOptions,
  depsOverride?: Partial<InAppLinkRouterDeps>,
): LinkRouteDecision {
  const classified = classifyLinkUrl(rawUrl);
  if (classified.kind === "blocked") {
    return { action: "blocked", reason: classified.reason, rawUrl: classified.rawUrl };
  }
  if (classified.kind === "external_scheme") {
    return { action: "external", url: classified.url, reason: "non_http_scheme" };
  }
  if (opts?.onOpenExternal) {
    return { action: "external", url: classified.url, reason: "explicit_callback" };
  }
  if (opts?.forceExternal) {
    return { action: "external", url: classified.url, reason: "force_external" };
  }
  if (hasExternalOpenModifier(opts?.event)) {
    return { action: "external", url: classified.url, reason: "modifier" };
  }
  const inAppAvailable =
    opts?.inAppAvailable !== undefined
      ? opts.inAppAvailable
      : (depsOverride?.isInAppAvailable ?? DEFAULT_DEPS.isInAppAvailable)();
  if (!inAppAvailable) {
    return { action: "external", url: classified.url, reason: "no_in_app_browser" };
  }
  const mode =
    opts?.workbenchMode ??
    (depsOverride?.getWorkbenchMode ?? DEFAULT_DEPS.getWorkbenchMode)();
  const title = deriveInAppTabTitle(classified.url, opts?.title, classified.host);
  return {
    action: "in_app",
    url: classified.url,
    title,
    mode: mode === "assistant" ? "assistant_inline" : "work_tab",
  };
}

/**
 * Single authoritative link router for chat prose, assistant notices, markdown/code links,
 * document previews, and terminal URLs:
 * - Safe `http://` / `https://` URLs open inside the built-in browser by default.
 * - Alt/Shift-click, `forceExternal`, `mailto:`/`tel:`, explicit `onOpenExternal` callbacks,
 *   and non-Tauri (H5/Harmony/mobile) environments route to `openExternalUrl`.
 * - Unsafe protocols (`javascript:`, `data:`, `file:`, etc.) are rejected fail-closed.
 */
export function openChatOrDocUrl(
  rawUrl: string,
  opts?: OpenChatOrDocUrlOptions,
  depsOverride?: Partial<InAppLinkRouterDeps>,
): LinkRouteDecision {
  const deps: InAppLinkRouterDeps = depsOverride ? { ...DEFAULT_DEPS, ...depsOverride } : DEFAULT_DEPS;
  const decision = resolveLinkRouteDecision(rawUrl, opts, deps);
  if (decision.action === "blocked") {
    return decision;
  }
  if (decision.action === "external") {
    const opener = opts?.onOpenExternal ?? deps.openExternal;
    void Promise.resolve(opener(decision.url)).catch(() => {});
    return decision;
  }
  try {
    if (decision.mode === "assistant_inline") {
      deps.openAssistantWebView(decision.url, decision.title);
    } else {
      const spaceKey = opts?.spaceKey !== undefined ? opts.spaceKey : deps.getSelectedSpace();
      deps.openWorkWebTab(decision.url, decision.title, { spaceKey });
    }
    return decision;
  } catch {
    void Promise.resolve(deps.openExternal(decision.url)).catch(() => {});
    return { action: "external", url: decision.url, reason: "no_in_app_browser" };
  }
}
