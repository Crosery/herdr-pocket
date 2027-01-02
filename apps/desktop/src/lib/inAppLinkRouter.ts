import * as React from "react";
import type { ReactNode } from "react";
const { createContext, createElement, useContext, useMemo, useState } = React;
const useSafeLayoutEffect = React.useLayoutEffect ?? React.useEffect;
import type { Agent, PortalItem } from "@herdr-pocket/protocol";
import { localHostIdStore } from "./fonts";
import {
  beginPendingRemoteLinkTab,
  promotePendingRemoteLinkTab,
  rollbackPendingRemoteLinkTab,
} from "./remoteLinkPending";
import { ensureDirectLinkNow } from "./relay";
import { findAgent, liveStore, settingsStore } from "./store";
import { openAgentFileTarget, parseFileTarget } from "./openFileTarget";
import {
  normalizeRemoteAddress, notifyRemoteFailure, openSourceBrowser,
  type RemoteLinkIssue, type RemoteLinkRuntime, type RemoteLinkSource,
} from "./remoteLinkRouter";
import { isTauri, openExternalUrl, copyToClipboard } from "./bridge";
import { browserSpacesStore, createUserBrowserSpace, openBrowserTab } from "./browserSpaces";
import { isSafeLinkUrl } from "./markdownHtmlAst";
import { workspace } from "./workspaceAccess";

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
  | { action: "remote"; url: string; source: RemoteLinkSource }
  | { action: "blocked"; reason: "empty" | "invalid_url" | "unsafe_protocol"; rawUrl: string }
  | { action: "in_app"; url: string; title: string; mode: "work_tab" | "assistant_inline" }
  | {
      action: "external";
      url: string;
      reason: "modifier" | "force_external" | "non_http_scheme" | "no_in_app_browser" | "explicit_callback";
    };

export interface OpenChatOrDocUrlOptions {
  source?: RemoteLinkSource | null;
  /** Optional readable tab title (falls back to URL host when omitted or equal to raw URL). */
  title?: string;
  /** Optional workspace scope for `openWebTab`; defaults to `workspace().store.get().selectedSpace`. */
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
  workbenchMode?: "work" | "assistant" | "tasks";
}

export interface InAppLinkRouterDeps {
  remote?: RemoteLinkRuntime;
  localDeviceId?: () => string | null;
  isInAppAvailable: () => boolean;
  getWorkbenchMode: () => "work" | "assistant" | "tasks";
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
  const curInline = workspace().store.get().assistantInlineBrowser;
  if (
    curInline?.kind === "native-browser" &&
    browserSpacesStore.get().spaces.some((sp) => sp.id === curInline.browserSpaceId)
  ) {
    const webId = openBrowserTab(curInline.browserSpaceId, url, title);
    workspace().openAssistantInlineBrowser({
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
  workspace().openAssistantInlineBrowser({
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
  getWorkbenchMode: () => workspace().store.get().workbenchMode,
  getSelectedSpace: () => workspace().store.get().selectedSpace,
  openWorkWebTab: (url, title, opts) => workspace().openWebTab(url, title, opts),
  openAssistantWebView: openInAssistantInlineBrowser,
  openExternal: openExternalUrl,
};

/** Pure routing decision for chat, markdown, assistant notice, file preview, and terminal links. */
export function resolveLinkRouteDecision(
  rawUrl: string,
  opts?: OpenChatOrDocUrlOptions,
  depsOverride?: Partial<InAppLinkRouterDeps>,
): LinkRouteDecision {
  const source = opts?.source;
  if (source && (source.isCurrent || !source.deviceId || source.deviceId !== (depsOverride?.localDeviceId ?? localHostIdStore.get)())) {
    const url = normalizeRemoteAddress(rawUrl);
    return url ? { action: "remote", source, url } : { action: "blocked", reason: "invalid_url", rawUrl: "" };
  }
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
  if (decision.action === "remote") {
    void launchSourceOnce(decision.source, decision.url, deps.remote ?? defaultRemoteRuntime);
    return decision;
  }
  if (decision.action === "blocked") {
    if (opts?.source) notifyRemoteFailure(opts.source, "invalid");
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

function bindViewer(source: RemoteLinkSource): RemoteLinkSource {
  const { deviceId, server } = settingsStore.get();
  return {
    ...source,
    isCurrent: () => {
      const now = settingsStore.get();
      return now.deviceId === deviceId && now.server === server && source.isCurrent?.() !== false;
    },
  };
}

function validateSource(source: RemoteLinkSource): RemoteLinkIssue | null {
  if (source.isCurrent?.() === false) return "changed";
  const live = liveStore.get();
  const device = live.devices[source.deviceId];
  const direct = live.link !== "unauthorized" && live.direct?.[source.deviceId];
  if (!device || (!direct && (live.link !== "online" || !device.online))) return "offline";
  if (device.id !== source.deviceId || device.kind !== "host") return "changed";
  if (source.agentKey !== undefined && findAgent(source.agentKey)?.deviceId !== source.deviceId) return "changed";
  return null;
}

let portalClientModulePromise: Promise<typeof import("./portalClient")> | null = null;
function loadPortalClientModule(): Promise<typeof import("./portalClient")> {
  if (!portalClientModulePromise) {
    portalClientModulePromise = import("./portalClient").catch((err) => {
      portalClientModulePromise = null;
      throw err;
    });
  }
  return portalClientModulePromise;
}

const defaultRemoteRuntime: RemoteLinkRuntime = {
  validate: validateSource,
  copy: copyToClipboard,
  open: async (host, request, beforePublish, beforeDispatch) => {
    ensureDirectLinkNow(host, false);
    const { openPortalSurface } = await loadPortalClientModule();
    beforeDispatch();
    return openPortalSurface(host, request, beforePublish);
  },
};

// Coalesce only while the identical open is in flight. Never persist the
// address, reuse a portal ticket, or share an in-flight operation across owners.
const pendingLinks = new Map<string, () => boolean>();

function sessionIdentity(key?: string) {
  const agent = key && findAgent(key);
  return agent ? JSON.stringify([agent.deviceId, agent.sessionKey, agent.sessionClearedAt, agent.programPid]) : null;
}

async function launchSourceOnce(origin: RemoteLinkSource, url: string, runtime: RemoteLinkRuntime) {
  const bound = bindViewer(origin);
  const session = sessionIdentity(origin.agentKey);
  const { server, deviceId } = settingsStore.get();
  const key = JSON.stringify([server, deviceId, origin.deviceId, origin.agentKey, origin.sessionScopeKey, session, url]);
  if (pendingLinks.get(key)?.()) return;
  let retired = false;
  const current = () => !retired && bound.isCurrent!() && sessionIdentity(origin.agentKey) === session;
  const source = { ...bound, isCurrent: current };
  pendingLinks.set(key, current);
  // Sample each store notification, including logout → login and host
  // reassignment → restoration between two renders. Ignore cosmetic changes.
  const invalidate = () => {
    if (!current() || runtime.validate(source)) retired = true;
  };
  const offSettings = settingsStore.subscribe(invalidate);
  const offLive = liveStore.subscribe(invalidate);
  try {
    if (await openSourceBrowser(source, url, runtime) && current()) {
      source.notify?.("已在来源电脑打开。");
    }
  } finally {
    offSettings();
    offLive();
    if (pendingLinks.get(key) === current) pendingLinks.delete(key);
  }
}

// Never resolve a file through the mutable focused-agent ref after a tab switch.
// FileViewer owns the file ticket, range transport, playback and retry UI.
export function openRemoteSourceFile(
  source: RemoteLinkSource, raw: string,
): boolean {
  const fail = (reason: RemoteLinkIssue) => {
    notifyRemoteFailure(source, reason, () => copyToClipboard(raw), "复制路径");
    return false;
  };
  const issue = validateSource(source);
  if (issue) return fail(issue);
  const agent = source.agentKey && findAgent(source.agentKey);
  if (!agent || agent.deviceId !== source.deviceId) return fail("changed");
  if (!raw || CONTROL_CHAR_RE.test(raw) || normalizeRemoteAddress(raw) ||
      /^(?:[/\\]{2}|file:\/\/[^/]|(?!file:|[a-z]:[/\\])[a-z][\w+.-]*:\/\/)/i.test(raw) ||
      !parseFileTarget(raw, agent.cwd)) return fail("invalid");
  try {
    return openAgentFileTarget(agent, raw) || fail("failed");
  } catch {
    return fail("failed");
  }
}

const LinkOwner = typeof createContext === "function" ? createContext<RemoteLinkSource | null>(null) : null;
/** The app owns the modal and its lazy chunk; the router owns only the selected source. */
type LinkViewer = React.ComponentType<{
  open: boolean;
  hostId: string;
  agent?: Agent;
  activePortalId: string | null;
  onOpenChange(open: boolean): void;
  onSelectPortalId(id: string | null): void;
}>;
export const LinkViewerContext = typeof createContext === "function" ? createContext<LinkViewer | null>(null) : null;

/** Manual clicks must land on the requested page even when auto-opened
 * previews are normally collapsed. Never expand a different pane's preview. */
export function useSourceViewer(deviceId?: string, agentKey?: string, scopeKey?: string, visible = true) {
  const server = settingsStore.use(s => s.server);
  const viewerId = settingsStore.use(s => s.deviceId);
  const [item, present] = useState<PortalItem | null>(null);
  useSafeLayoutEffect(() => { present(null); }, [server, viewerId, deviceId, agentKey, scopeKey, visible]);
  const LinkPortal = LinkViewerContext && typeof useContext === "function" ? useContext(LinkViewerContext) : null;
  const modal = LinkPortal && visible && item && item.hostId === deviceId && item.agentKey === agentKey
    ? createElement(React.Suspense ?? (({ children }: { children?: ReactNode }) => children ?? null), { fallback: null }, createElement(LinkPortal, {
        open: true, hostId: item.hostId, agent: agentKey ? findAgent(agentKey) : undefined,
        activePortalId: item.id,
        onOpenChange: (open: boolean) => { if (!open) present(null); },
        onSelectPortalId: (id: string | null) => present(prev => prev && id ? { ...prev, id } : null),
      }))
    : null;
  return { present, modal, server, viewerId };
}

/** Context spans the projected chat rows or one document, not the whole shell. */
export function RemoteLinkScope({
  children, deviceId, agentKey, notify, sessionScopeKey, visible = true,
}: {
  children?: ReactNode;
  deviceId?: string;
  agentKey?: string;
  sessionScopeKey?: string;
  notify?: RemoteLinkSource["notify"];
  visible?: boolean;
}) {
  const localId = localHostIdStore.use(id => id);
  const { present, modal, server, viewerId } = useSourceViewer(deviceId, agentKey, sessionScopeKey, visible);
  const owner = useMemo(() => {
    if ((deviceId === undefined && !agentKey) || (deviceId && deviceId === localId)) return null;
    let live = true;
    const source = bindViewer({
      deviceId: deviceId ?? "", agentKey, sessionScopeKey, notify, present,
      onOpening: ({ deviceId: targetHostId, agentKey: targetAgentKey, url }) => {
        ensureDirectLinkNow(targetHostId, false);
        return beginPendingRemoteLinkTab({ hostId: targetHostId, agentKey: targetAgentKey, url })?.id ?? null;
      },
      onOpened: (pendingId, item) => {
        if (!promotePendingRemoteLinkTab(pendingId, item)) {
          present(item);
        }
      },
      onOpenFailed: (pendingId) => {
        rollbackPendingRemoteLinkTab(pendingId);
      },
      isCurrent: () => live && visible,
    });
    return { source, mount: () => { live = true; }, unmount: () => { live = false; } };
  }, [deviceId, agentKey, sessionScopeKey, localId, server, viewerId, notify, present, visible]);
  useSafeLayoutEffect(() => {
    owner?.mount();
    return owner?.unmount;
  }, [owner]);
  return LinkOwner ? createElement(LinkOwner.Provider, { value: owner?.source ?? null }, children, modal) : children ?? null;
}

export function useRemoteLinkSource(): RemoteLinkSource | null {
  return LinkOwner && typeof useContext === "function" ? useContext(LinkOwner) : null;
}
