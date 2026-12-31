import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  Clock,
  Laptop,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { BrowserSpaceOwnership, BrowserSpaceSummary, PortalItem } from "@herdr-pocket/protocol";
import {
  browserSpacesStore,
  closeBrowserTab,
  createUserBrowserSpace,
  deleteBrowserSpace,
  getCachedPreviewQuality,
  setCachedPreviewQuality,
  toggleBrowserSpacePinned,
  useBrowserSpaces,
  type BrowserSpace,
} from "../lib/browserSpaces";
import { useBrowserHubPreviews } from "../lib/useBrowserHubPreviews";
import { evictBrowserHubSpace as evictBrowserHubSpaceFromStore } from "../lib/browserHubEvict";
import {
  clearBrowserSpaceDeleted,
  getDeletedBrowserSpaceKeys,
  isBrowserSpaceDeleted,
  markBrowserSpaceDeleted,
} from "../lib/deletionTombstones";
import {
  browserPanelHibernation,
  cleanupIdleAndExcessBrowserTabs,
  hibernateNativePanels,
  planDuplicateTabCleanupIds,
  refreshBrowserPanelGovernanceSnapshot,
  useBrowserPanelGovernance,
} from "../lib/browserPanelHibernation";
import {
  classifySpaceLifecycle,
  computeBrowserHubSummary,
} from "../lib/browserSpaceDisplay";
import { readPortalAiBrowserPages } from "../lib/browserTabBadges";
import { aiBrowserViewport, normalizeBrowserAddress } from "../lib/browserUx";
import {
  autoCookieSync,
  markBlankEphemeralSpace,
  readBrowserAutoCookieConfig,
} from "../lib/autoCookieSync";
import { setConfig, useClientConfig } from "../lib/config";
import { useLocalHostDeviceId } from "../lib/fonts";
import { native, type CefTabSummary, type CookieSource } from "../lib/native";
import {
  makePortalKey,
  portalStore,
  reconcileHostAiBrowserPortals,
  removeAiBrowserSpacePortals,
} from "../lib/portalClient";
import { rpcCall } from "../lib/relay";
import { createStore, liveStore } from "../lib/store";
import {
  closeBrowserHub,
  closeBrowserSpaceTabs,
  closeTab,
  closeTabPane,
  flushShellPersistenceNow,
  openAiBrowserTab,
  openAssistantInlineBrowser,
  openNativeBrowserSpaceTab,
  setActiveTab,
  shellStore,
  tabLeaves,
} from "../shell/shellStore";
import { BrowserHubCard, type BrowserHubCardProps, type HubEngineKind, type HubSpaceEntry } from "./BrowserHubCard";
import { analyzePreviewPixels, isValidPreviewDimensions } from "../lib/browserPreviewGuard";
import { trackBrowserThumbQuality } from "../lib/browserDiagTelemetry";
import { BrowserHubGovernanceStrip, type HubQuickStatFilter } from "./BrowserHubGovernanceStrip";
import {
  BrowserHistoryPopover,
  clearSharedBrowserHistory,
  removeSharedBrowserHistory,
  sharedBrowserHistoryStore,
  undoRemoveSharedBrowserHistory,
} from "./BrowserHistoryPopover";
import {
  PocketButton,
  PocketCheckbox,
  PocketIconButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  useToast,
} from "./PocketUI";
import { BrowserRecentlyClosed, filterRecentlyClosed } from "./BrowserRecentlyClosed";
import "../styles/browser-hub.css";

function nativeHubEntry(sp: BrowserSpace, localHostKey: string, localHostName: string): HubSpaceEntry {
  const activeTab = sp.tabs.find((t) => t.id === sp.activeTabId) ?? sp.tabs[0];
  return {
    hostId: localHostKey,
    hostName: localHostName,
    isLocalHost: true,
    engineKind: "native",
    nativeSpace: sp,
    space: {
      id: sp.id,
      name: sp.name,
      kind: sp.kind,
      ownership: sp.ownership,
      owner: sp.kind === "ai" ? "ai" : "user",
      ...(sp.pinned ? { pinned: true } : {}),
      statusText: sp.statusText,
      handoffReason: sp.handoffReason,
      ...(sp.previewDataUrl ? { previewDataUrl: sp.previewDataUrl } : {}),
      activePage: activeTab?.label ?? "p1",
      pages: sp.tabs.map((t, idx) => ({
        label: t.label || `p${idx + 1}`,
        title: t.title || "新标签页",
        url: t.url || "about:blank",
        active: t.id === sp.activeTabId,
      })),
    },
  };
}

export type HubFilter = HubQuickStatFilter;
export type { HubEngineKind, HubSpaceEntry };
export type CreateSpaceEngineMode = "native" | "persistent" | "ephemeral";

export interface BrowserHubCacheState {
  spacesByHost: Record<string, BrowserSpaceSummary[]>;
  enabledByHost: Record<string, boolean>;
  polledHosts?: Record<string, true>;
  deletedVersion?: number;
  updatedAt: number;
}

export const browserHubCacheStore = createStore<BrowserHubCacheState>({
  spacesByHost: {},
  enabledByHost: {},
  polledHosts: {},
  deletedVersion: 0,
  updatedAt: 0,
});

/** Stable primitive selector for topbar badges so 15s Hub polls don't re-render the tab bar. */
export function selectBrowserHandoffKey(cache: BrowserHubCacheState): string {
  const keys: string[] = [];
  for (const [hostId, list] of Object.entries(cache.spacesByHost)) {
    for (const sp of list) {
      if (sp.ownership === "agentHandoff") keys.push(`${hostId}:${sp.id}`);
    }
  }
  keys.sort();
  return keys.join("\u0001");
}

/** Counts unique Browser spaces currently in `agentHandoff` from live portals and a pre-selected handoff key. */
export function countBrowserHandoffFromKey(
  portalItems: Record<string, PortalItem>,
  hubHandoffKey: string,
): number {
  return countBrowserAgentSpacesFromKey(portalItems, hubHandoffKey).handoff;
}

/**
 * Topbar badge numbers: `running` counts AI browser spaces an agent is driving or waiting on the user for;
 * `handoff` is the subset waiting on the user. Live portal items carry each space's current ownership; cached
 * Hub polls only add handoffs (a cached "working" may be stale once the agent finishes while the Hub is closed).
 */
export function countBrowserAgentSpacesFromKey(
  portalItems: Record<string, PortalItem>,
  hubHandoffKey: string,
): { running: number; handoff: number } {
  const resolvedOwnership = new Map<string, BrowserSpaceOwnership>();
  if (hubHandoffKey) {
    for (const k of hubHandoffKey.split("\u0001")) {
      if (k) resolvedOwnership.set(k, "agentHandoff");
    }
  }
  for (const item of Object.values(portalItems)) {
    if (!item.aiBrowserSpaceId || !item.aiBrowserOwnership) continue;
    resolvedOwnership.set(`${item.hostId}:${item.aiBrowserSpaceId}`, item.aiBrowserOwnership);
  }
  let running = 0;
  let handoff = 0;
  for (const own of resolvedOwnership.values()) {
    if (own === "agentHandoff") handoff += 1;
    if (own === "agentHandoff" || own === "agentWorking") running += 1;
  }
  return { running, handoff };
}

/** Counts unique AI Browser spaces currently in `agentHandoff` across live portals and cached Hub polls. */
export function countBrowserHandoffSpaces(
  portalItems: Record<string, PortalItem>,
  cache: BrowserHubCacheState,
): number {
  return countBrowserHandoffFromKey(portalItems, selectBrowserHandoffKey(cache));
}

let previewGeneration = 0;
const pollInFlightByKey = new Map<string, Promise<void>>();

/** Drops cached base64 preview images while preserving lightweight space summaries for badges. */
export function releaseBrowserHubPreviews(): void {
  previewGeneration++;
  browserHubCacheStore.set((prev) => {
    let changed = false;
    const spacesByHost: Record<string, BrowserSpaceSummary[]> = {};
    for (const [hostId, list] of Object.entries(prev.spacesByHost)) {
      spacesByHost[hostId] = list.map((sp) => {
        if (!sp.previewDataUrl) return sp;
        changed = true;
        const { previewDataUrl: _drop, ...rest } = sp;
        return rest;
      });
    }
    return changed ? { ...prev, spacesByHost } : prev;
  });
}

/** Polls `browser.status` across all supplied online host IDs and updates `browserHubCacheStore`. */
export async function pollBrowserHubHosts(
  hostIds: readonly string[],
  opts?: { includePreviews?: boolean },
): Promise<void> {
  if (!hostIds.length) return;
  const includePreviews = opts?.includePreviews === true;
  const generation = previewGeneration;
  const inflightKey = `${includePreviews ? `thumbs-${generation}` : "0"}:${[...hostIds].sort().join(",")}`;
  const existing = pollInFlightByKey.get(inflightKey);
  if (existing) return existing;
  const run = (async () => {
    const results = await Promise.all(
      hostIds.map(async (hostId) => {
        try {
          const res = await rpcCall(
            hostId,
            "browser.status",
            includePreviews ? { includePreviews: true } : {},
            6_000,
          );
          return {
            hostId,
            ok: true as const,
            enabled: Boolean(res?.enabled),
            spaces: Array.isArray(res?.spaces) ? res.spaces : [],
          };
        } catch {
          return { hostId, ok: false as const, enabled: true, spaces: [] as BrowserSpaceSummary[] };
        }
      }),
    );
    if (includePreviews && generation !== previewGeneration) return;
    browserHubCacheStore.set((prev) => {
      const spacesByHost = { ...prev.spacesByHost };
      const enabledByHost = { ...prev.enabledByHost };
      const polledHosts = { ...(prev.polledHosts ?? {}) };
      for (const r of results) {
        if (!r.ok) continue;
        polledHosts[r.hostId] = true;
        enabledByHost[r.hostId] = r.enabled;
        const liveSpaces = r.spaces.filter((sp) => !isHubSpaceDeleted(r.hostId, sp.id));
        if (!includePreviews) {
          const prevPreviewById = new Map(
            (prev.spacesByHost[r.hostId] ?? [])
              .filter((sp) => Boolean(sp.previewDataUrl))
              .map((sp) => [sp.id, sp.previewDataUrl!] as const),
          );
          spacesByHost[r.hostId] = liveSpaces.map((sp) => {
            if (sp.previewDataUrl) return sp;
            const cached = prevPreviewById.get(sp.id);
            return cached ? { ...sp, previewDataUrl: cached } : sp;
          });
        } else {
          spacesByHost[r.hostId] = liveSpaces;
        }
      }
      return {
        ...prev,
        spacesByHost,
        enabledByHost,
        polledHosts,
        updatedAt: Date.now(),
      };
    });
    for (const r of results) {
      if (!r.ok) continue;
      const liveIds = new Set(r.spaces.filter((sp) => !isHubSpaceDeleted(r.hostId, sp.id)).map((sp) => sp.id));
      reconcileHostAiBrowserPortals(r.hostId, liveIds);
    }
  })().finally(() => {
    if (pollInFlightByKey.get(inflightKey) === run) {
      pollInFlightByKey.delete(inflightKey);
    }
  });
  pollInFlightByKey.set(inflightKey, run);
  return run;
}

function shortHostFromUrl(rawUrl?: string): string {
  if (!rawUrl || rawUrl === "about:blank") return "起始页";
  try {
    const u = new URL(rawUrl);
    return u.host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function canonicalCefSpaceId(tab: CefTabSummary): string {
  const rawSpace = (tab.spaceId || "").trim();
  const rawTab = (tab.tabId || "").trim();
  const match = /^ai-(.+)-p\d+$/.exec(rawSpace || rawTab);
  if (match?.[1]) return match[1];
  return rawSpace || rawTab;
}

function isBlankOrLocalPreviewUrl(rawUrl?: string): boolean {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return lower === "about:blank" || lower.startsWith("about:") || lower.startsWith("file://");
}

/**
 * Immediately evicts a closed or deleted space from `browserHubCacheStore.spacesByHost`
 * and emits `browser.hub.cache_evict` telemetry so topbar badges never linger at stale counts.
 */
export function evictBrowserHubSpace(
  hostId: string,
  spaceId: string,
  trigger: "portal_closed" | "user_delete" | "host_offline" | "poll_reconcile" = "portal_closed",
): boolean {
  return evictBrowserHubSpaceFromStore(browserHubCacheStore, hostId, spaceId, {
    reason: trigger,
  }).existed;
}

/** Persisted deletion tombstones (`hostId:spaceId`) so reloads and 15s polls cannot resurrect deleted cards. */
export function markHubSpaceDeleted(hostId: string, spaceId: string): void {
  markBrowserSpaceDeleted(hostId, spaceId);
  removeAiBrowserSpacePortals(hostId, spaceId);
  browserHubCacheStore.set((prev) => {
    const existing = prev.spacesByHost[hostId];
    return {
      ...prev,
      deletedVersion: (prev.deletedVersion ?? 0) + 1,
      ...(existing ? { spacesByHost: { ...prev.spacesByHost, [hostId]: existing.filter((sp) => sp.id !== spaceId) } } : {}),
    };
  });
}

/** Returns all active `${hostId}:${spaceId}` deletion tombstones (backed by persisted `localStorage`). */
export function getDeletedHubSpaceKeys(): Set<string> {
  return getDeletedBrowserSpaceKeys(Date.now(), Object.keys(browserHubCacheStore.get().spacesByHost));
}

function isHubSpaceDeleted(hostId: string, spaceId: string): boolean {
  return isBrowserSpaceDeleted(hostId, spaceId);
}

function normalizeUrlInput(raw: string, fallback: string): string {
  const normalized = normalizeBrowserAddress(raw, "bing");
  if (normalized) return normalized.url;
  return fallback || "about:blank";
}

/**
 * Measure the actual live workspace stage container (respecting collapsed left rails and open
 * right Files/Git drawers) before falling back to window heuristics so frame #1 matches 1:1.
 */
function measureDesktopBrowserStageViewport(local: boolean): { width: number; height: number; dpr: number } | undefined {
  if (typeof window === "undefined" || window.innerWidth < 480 || window.innerHeight < 360) {
    return undefined;
  }
  const stageEl =
    typeof document !== "undefined"
      ? (document.querySelector(".aib-stage-wrap") ??
          document.querySelector(".v3-pane-body") ??
          document.querySelector(".v3-work-stage") ??
          document.querySelector(".shell-main"))
      : null;
  const rect = stageEl?.getBoundingClientRect();
  const isDirectStage = Boolean(stageEl?.classList.contains("aib-stage-wrap"));
  const rawW = rect && rect.width >= 320 ? rect.width : window.innerWidth - 260;
  const rawH =
    rect && rect.height >= 240
      ? isDirectStage
        ? rect.height
        : Math.max(240, rect.height - 76)
      : window.innerHeight - 130;
  return aiBrowserViewport(
    { width: Math.max(640, rawW), height: Math.max(420, rawH), dpr: window.devicePixelRatio },
    local,
    false,
  );
}

export function BrowserSpacesHub({
  previewSpaces,
  disabledHostNames,
}: {
  /** Optional static spaces override for unit tests / SSR snapshots. */
  previewSpaces?: HubSpaceEntry[];
  /** Optional disabled host names override for unit tests / SSR snapshots. */
  disabledHostNames?: string[];
} = {}) {
  const toast = useToast();
  const devices = liveStore.use((s) => s.devices);
  const localHostId = useLocalHostDeviceId();
  const selectedSpace = shellStore.use((s) => s.selectedSpace);
  const shellTabs = shellStore.use((s) => s.tabs);
  const clientCfg = useClientConfig();
  const clientBrowserCfg = clientCfg.browser;
  const localAiBrowserCfgEnabled = Boolean(clientCfg.plugins.aiBrowser);
  const homePage = clientBrowserCfg.homePage;
  const autoCookieCfg = readBrowserAutoCookieConfig(clientBrowserCfg);
  const defaultInheritCookies = autoCookieCfg.cookieImport !== "off" && autoCookieCfg.autoImportCookies;
  const cache = browserHubCacheStore.use((s) => s);
  const portalItems = portalStore.use((s) => s.itemsByKey);
  const localNativeState = useBrowserSpaces();
  const nativeSupported = native.browserSupported();
  const cefSupported = native.cefSupported();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [filter, setFilter] = useState<HubFilter>("all");
  const [hostFilter, setHostFilter] = useState<string>("__all__");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [enablingEngine, setEnablingEngine] = useState(false);
  const [closingKey, setClosingKey] = useState<string | null>(null);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [cleaningIdle, setCleaningIdle] = useState(false);
  const [previewOverrides, setPreviewOverrides] = useState<{
    pinned: Record<string, boolean>;
    hibernated: Record<string, boolean>;
    removed: Record<string, true>;
  }>({ pinned: {}, hibernated: {}, removed: {} });
  const govSnapshot = useBrowserPanelGovernance();
  useEffect(() => {
    refreshBrowserPanelGovernanceSnapshot(localNativeState.spaces);
  }, [localNativeState.spaces]);
  const [liveCefRunning, setLiveCefRunning] = useState(false);
  const [liveCefTabs, setLiveCefTabs] = useState<CefTabSummary[]>([]);
  const [docHidden, setDocHidden] = useState<boolean>(
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );

  // Create new space modal, history popover & close confirmation modal state
  const historyState = sharedBrowserHistoryStore.use((s) => s);
  const [historyPos, setHistoryPos] = useState<{ left: number; top: number } | null>(null);
  const historyBtnRef = useRef<HTMLButtonElement | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [closeConfirmTarget, setCloseConfirmTarget] = useState<HubSpaceEntry | null>(null);
  const [createName, setCreateName] = useState("");
  const [createUrl, setCreateUrl] = useState("");
  const [createHostId, setCreateHostId] = useState("");
  const [createEngineMode, setCreateEngineMode] = useState<CreateSpaceEngineMode>(
    nativeSupported ? "native" : "persistent",
  );
  const [cookieSources, setCookieSources] = useState<CookieSource[]>([]);
  const [inheritCookies, setInheritCookies] = useState<boolean>(defaultInheritCookies);
  const [ephemeralInheritCookies, setEphemeralInheritCookies] = useState<boolean>(defaultInheritCookies);
  const [inheritCookieSourceId, setInheritCookieSourceId] = useState<string>(autoCookieCfg.autoImportSource || "auto");
  const [creating, setCreating] = useState(false);

  const importableCookieSources = useMemo(
    () => cookieSources.filter((s) => s.importable),
    [cookieSources],
  );
  const inheritCookieSourceOptions = useMemo(() => {
    const opts = [
      { value: "auto", label: "自动（最近使用的本机浏览器）" },
      { value: "chrome", label: "优先 Google Chrome" },
      ...importableCookieSources.map((s) => ({ value: s.id, label: s.label })),
    ];
    if (inheritCookieSourceId && !opts.some((o) => o.value === inheritCookieSourceId)) {
      opts.push({ value: inheritCookieSourceId, label: inheritCookieSourceId });
    }
    return opts;
  }, [importableCookieSources, inheritCookieSourceId]);

  const subModalOpenRef = useRef(false);
  subModalOpenRef.current = createOpen || closeConfirmTarget !== null || historyPos !== null;

  const onlineHosts = useMemo(
    () =>
      Object.values(devices)
        .filter((d) => d.kind === "host" && d.online)
        .sort(
          (a, b) =>
            Number(b.id === localHostId) - Number(a.id === localHostId) ||
            a.name.localeCompare(b.name),
        ),
    [devices, localHostId],
  );
  const onlineHostIdsKey = useMemo(() => onlineHosts.map((h) => h.id).join(","), [onlineHosts]);

  const allEntries = useMemo<HubSpaceEntry[]>(() => {
    if (previewSpaces) {
      return previewSpaces
        .filter((e) => !previewOverrides.removed[`${e.hostId}:${e.space.id}`])
        .map((e) => {
          const k = `${e.hostId}:${e.space.id}`;
          const pinnedOverride = previewOverrides.pinned[k];
          const hibOverride = previewOverrides.hibernated[k];
          if (pinnedOverride === undefined && hibOverride === undefined) return e;
          return {
            ...e,
            space: {
              ...e.space,
              ...(pinnedOverride !== undefined ? { pinned: pinnedOverride } : {}),
              ...(hibOverride !== undefined ? { hibernated: hibOverride } : {}),
            },
          };
        });
    }
    const out: HubSpaceEntry[] = [];
    const seenRemoteKeys = new Set<string>();
    const seenLocalHostdIds = new Set<string>();
    const seenNativeIds = new Set<string>();

    const localDev = localHostId ? devices[localHostId] : undefined;
    const localHostName = localDev?.name || "本机";
    const localHostKey = localHostId || "__local__";

    // Index non-popup local CEF tabs by canonical space ID.
    const cefTabsBySpaceId = new Map<string, CefTabSummary[]>();
    for (const ct of liveCefTabs) {
      if (ct.openerTabId) continue;
      const sid = canonicalCefSpaceId(ct);
      if (!sid) continue;
      const bucket = cefTabsBySpaceId.get(sid);
      if (bucket) bucket.push(ct);
      else cefTabsBySpaceId.set(sid, [ct]);
    }

    const pushNativeSpace = (sp: BrowserSpace) => {
      if (seenNativeIds.has(sp.id)) return;
      seenNativeIds.add(sp.id);
      out.push(nativeHubEntry(sp, localHostKey, localHostName));
    };

    // 1. Hostd AI / Remote browser spaces
    for (const host of onlineHosts) {
      const list = cache.spacesByHost[host.id] ?? [];
      const isLocal = Boolean(localHostId && host.id === localHostId);
      for (const rawSpace of list) {
        if (isHubSpaceDeleted(host.id, rawSpace.id)) continue;
        const remoteKey = `${host.id}:${rawSpace.id}`;
        if (seenRemoteKeys.has(remoteKey)) continue;
        seenRemoteKeys.add(remoteKey);
        if (isLocal) seenLocalHostdIds.add(rawSpace.id);
        const portalId = rawSpace.portalId || `ptl-aib-${rawSpace.id}`;
        const livePortal = portalItems[makePortalKey(host.id, portalId)];
        const merged: BrowserSpaceSummary = livePortal
          ? {
              ...rawSpace,
              ownership: livePortal.aiBrowserOwnership ?? rawSpace.ownership,
              statusText: livePortal.aiBrowserStatusText ?? rawSpace.statusText,
              activePage: livePortal.aiBrowserPageLabel ?? rawSpace.activePage,
              networkCount: livePortal.aiBrowserNetworkCount ?? rawSpace.networkCount,
              cursor: livePortal.aiBrowserCursor,
            }
          : rawSpace;
        out.push({
          hostId: host.id,
          hostName: host.name,
          isLocalHost: isLocal,
          engineKind: isLocal ? "ai" : "remote",
          space: merged,
        });
      }
    }

    // 2. Local Native 60fps WebView browser spaces (persistent login state, zero screencast overhead)
    const includeNative =
      nativeSupported ||
      localNativeState.spaces.some(
        (sp) => sp.id !== "default" || sp.tabs.some((t) => Boolean(t.url && t.url !== "about:blank")),
      );
    const nativeSpaceById = new Map(localNativeState.spaces.map((sp) => [sp.id, sp] as const));
    if (includeNative) {
      for (const sp of localNativeState.spaces) {
        if (isHubSpaceDeleted(localHostKey, sp.id)) continue;
        if (sp.kind === "ai" && seenLocalHostdIds.has(sp.id)) continue;
        pushNativeSpace(sp);
      }
    }

    // 3. Open workbench browser tabs & split leaves (strict 1:1 canonical dedup; never '0 个浏览器空间' while open)
    for (const tab of shellTabs) {
      for (const leaf of tabLeaves(tab)) {
        const c = leaf.content;
        if (c.kind === "ai-browser") {
          const spaceId = c.spaceId?.trim();
          if (!spaceId) continue;
          const hostId = c.hostId?.trim() || localHostKey;
          if (isHubSpaceDeleted(hostId, spaceId)) continue;
          const remoteKey = `${hostId}:${spaceId}`;
          if (seenRemoteKeys.has(remoteKey)) continue;
          seenRemoteKeys.add(remoteKey);

          const dev = devices[hostId];
          const isLocal = Boolean(hostId === "__local__" || (localHostId && hostId === localHostId));
          if (isLocal) seenLocalHostdIds.add(spaceId);
          const hostName = dev?.name || (isLocal ? "本机" : hostId);
          const portalId = c.portalId || `ptl-aib-${spaceId}`;
          const livePortal = portalItems[makePortalKey(hostId, portalId)];
          const portalPages = readPortalAiBrowserPages(livePortal);
          const localCefList = isLocal ? cefTabsBySpaceId.get(spaceId) : undefined;
          const pages =
            portalPages.length > 0
              ? portalPages.map((p, idx) => ({
                  label: p.label || `p${idx + 1}`,
                  title: p.title || c.title || "AI 浏览器",
                  url: p.url || "about:blank",
                  active: Boolean(p.active),
                }))
              : localCefList && localCefList.length > 0
                ? localCefList.map((ct, idx) => ({
                    label: `p${idx + 1}`,
                    title: ct.title || c.title || shortHostFromUrl(ct.url),
                    url: ct.url || "about:blank",
                    active: idx === 0,
                  }))
                : [
                    {
                      label: "p1",
                      title: c.title || "AI 浏览器",
                      url: livePortal?.url || "about:blank",
                      active: true,
                    },
                  ];

          out.push({
            hostId,
            hostName,
            isLocalHost: isLocal,
            engineKind: isLocal ? "ai" : "remote",
            space: {
              id: spaceId,
              name: c.title || livePortal?.title || spaceId,
              kind: "ai",
              ownership: livePortal?.aiBrowserOwnership ?? "user",
              ...(livePortal?.aiBrowserStatusText ? { statusText: livePortal.aiBrowserStatusText } : {}),
              ...(livePortal?.aiBrowserCursor ? { cursor: livePortal.aiBrowserCursor } : {}),
              portalId,
              activePage: livePortal?.aiBrowserPageLabel ?? pages[0]?.label ?? "p1",
              pages,
            },
          });
        } else if (c.kind === "web") {
          const boundId = c.browserSpaceId?.trim() || "";
          const canonicalId = boundId || `web:${c.webId?.trim() || tab.id}`;
          if (seenNativeIds.has(canonicalId)) continue;
          const matchedNative = boundId ? nativeSpaceById.get(boundId) : undefined;
          if (matchedNative) {
            pushNativeSpace(matchedNative);
            continue;
          }
          seenNativeIds.add(canonicalId);
          const pageUrl = c.url || "about:blank";
          const pageTitle = c.title || (pageUrl === "about:blank" ? "新标签页" : shortHostFromUrl(pageUrl));
          out.push({
            hostId: localHostKey,
            hostName: localHostName,
            isLocalHost: true,
            engineKind: "native",
            space: {
              id: canonicalId,
              name: c.title || shortHostFromUrl(pageUrl),
              kind: "user",
              ownership: "user",
              activePage: "p1",
              pages: [
                {
                  label: "p1",
                  title: pageTitle,
                  url: pageUrl,
                  active: true,
                },
              ],
            },
          });
        }
      }
    }

    // 4. Live non-popup local CEF tabs not yet represented by hostd cache or open workbench tabs
    for (const [spaceId, cefTabs] of cefTabsBySpaceId) {
      if (isHubSpaceDeleted(localHostKey, spaceId)) continue;
      const remoteKey = `${localHostKey}:${spaceId}`;
      if (seenRemoteKeys.has(remoteKey)) continue;
      seenRemoteKeys.add(remoteKey);
      seenLocalHostdIds.add(spaceId);
      const primary = cefTabs[0]!;
      const portalId = `ptl-aib-${spaceId}`;
      const livePortal = portalItems[makePortalKey(localHostKey, portalId)];
      out.push({
        hostId: localHostKey,
        hostName: localHostName,
        isLocalHost: true,
        engineKind: "ai",
        space: {
          id: spaceId,
          name: livePortal?.title || primary.title || shortHostFromUrl(primary.url) || spaceId,
          kind: "ai",
          ownership: livePortal?.aiBrowserOwnership ?? "user",
          ...(livePortal?.aiBrowserStatusText ? { statusText: livePortal.aiBrowserStatusText } : {}),
          ...(livePortal?.aiBrowserCursor ? { cursor: livePortal.aiBrowserCursor } : {}),
          ...(primary.ephemeral ? { profileId: `ephemeral-${spaceId}`, profileLabel: "临时隔离" } : {}),
          portalId,
          activePage: livePortal?.aiBrowserPageLabel ?? "p1",
          pages: cefTabs.map((ct, idx) => ({
            label: `p${idx + 1}`,
            title: ct.title || shortHostFromUrl(ct.url),
            url: ct.url || "about:blank",
            active: idx === 0,
          })),
        },
      });
    }

    // Sort attention-needed spaces first, then AI working, then native/user spaces.
    const rank = (e: HubSpaceEntry) => {
      if (e.space.ownership === "agentHandoff") return 0;
      if (e.space.ownership === "agentWorking") return 1;
      if (e.engineKind === "native") return 2;
      return 3;
    };
    return out.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (b.space.updatedAt ?? 0) - (a.space.updatedAt ?? 0),
    );
  }, [
    cache.spacesByHost,
    devices,
    liveCefTabs,
    localHostId,
    localNativeState.spaces,
    nativeSupported,
    onlineHosts,
    portalItems,
    previewOverrides,
    previewSpaces,
    shellTabs,
  ]);

  const hostsWithOpenAiTab = useMemo(() => {
    const ids = new Set<string>();
    for (const tab of shellTabs) {
      for (const leaf of tabLeaves(tab)) {
        if (leaf.content.kind === "ai-browser") {
          const hid = leaf.content.hostId?.trim();
          if (hid) ids.add(hid);
        }
      }
    }
    return ids;
  }, [shellTabs]);

  const disabledHosts = useMemo(() => {
    if (disabledHostNames) return disabledHostNames;
    return onlineHosts
      .filter((h) => {
        if (cache.enabledByHost[h.id] !== false) return false;
        if (hostsWithOpenAiTab.has(h.id)) return false;
        const isLocal = Boolean(localHostId && h.id === localHostId);
        if (isLocal && (localAiBrowserCfgEnabled || liveCefRunning)) return false;
        return true;
      })
      .map((h) => h.name);
  }, [
    cache.enabledByHost,
    disabledHostNames,
    hostsWithOpenAiTab,
    liveCefRunning,
    localAiBrowserCfgEnabled,
    localHostId,
    onlineHosts,
  ]);

  const handoffCount = useMemo(
    () => allEntries.filter((e) => e.space.ownership === "agentHandoff").length,
    [allEntries],
  );
  const workingCount = useMemo(
    () => allEntries.filter((e) => e.space.ownership === "agentWorking").length,
    [allEntries],
  );

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allEntries.filter((entry) => {
      if (hostFilter !== "__all__" && entry.hostId !== hostFilter) return false;
      const flags = classifySpaceLifecycle(entry, govSnapshot);
      if (filter === "handoff" && !flags.isHandoff) return false;
      if (filter === "working" && !flags.isWorking) return false;
      if (filter === "active" && !flags.isActiveLive) return false;
      if (filter === "hibernated" && !flags.isHibernated) return false;
      if (filter === "ai_temp" && !flags.isAiTemp) return false;
      if (filter === "pinned" && !flags.isPinned) return false;
      if (!q) return true;
      if (entry.space.name.toLowerCase().includes(q)) return true;
      if ((entry.space.profileLabel ?? "").toLowerCase().includes(q)) return true;
      if (entry.hostName.toLowerCase().includes(q)) return true;
      return entry.space.pages.some(
        (p) => p.title.toLowerCase().includes(q) || p.url.toLowerCase().includes(q),
      );
    });
  }, [allEntries, filter, govSnapshot, hostFilter, query]);

  const cleanableNativeCount = useMemo(() => {
    if (previewSpaces) return 0;
    const idleNative = browserPanelHibernation.planManualIdleEvictions().length;
    let duplicateTabs = 0;
    for (const sp of localNativeState.spaces) {
      duplicateTabs += planDuplicateTabCleanupIds(sp.tabs, sp.activeTabId).length;
    }
    return idleNative + duplicateTabs;
  }, [govSnapshot.rev, localNativeState.spaces, previewSpaces]);

  const hubSummary = useMemo(
    () => computeBrowserHubSummary(allEntries, govSnapshot, cleanableNativeCount),
    [allEntries, cleanableNativeCount, govSnapshot],
  );

  const panelKey = filteredEntries.map(({ nativeSpace: sp }) => sp?.activeTabId ?? "").join("|");
  const { scroll: hubScrollRef, refresh: refreshNative } = useBrowserHubPreviews(nativeSupported && !previewSpaces, panelKey);

  const doRefresh = useCallback(
    async (silent = false) => {
      if (previewSpaces) return;
      const ids = onlineHostIdsKey ? onlineHostIdsKey.split(",") : [];
      if (!silent) setRefreshing(true);
      try {
        const tasks: Array<Promise<unknown>> = [];
        if (ids.length) {
          tasks.push(pollBrowserHubHosts(ids, { includePreviews: true }));
        }
        if (nativeSupported) tasks.push(refreshNative());
        if (cefSupported) {
          tasks.push(
            native
              .cefEngineStatus()
              .then(async (st) => {
                if (!mountedRef.current) return;
                const running = Boolean(st?.running);
                setLiveCefRunning(running);
                if (!running) {
                  setLiveCefTabs([]);
                  return;
                }
                const list = await native.cefTabList().catch(() => null);
                if (mountedRef.current && Array.isArray(list)) {
                  setLiveCefTabs(list);
                }
              })
              .catch(() => undefined),
          );
        }
        await Promise.all(tasks);
      } finally {
        if (!silent && mountedRef.current) setRefreshing(false);
      }
    },
    [cefSupported, nativeSupported, onlineHostIdsKey, previewSpaces, refreshNative],
  );

  useEffect(() => {
    if (previewSpaces) return;
    // Defer heavy IPC / thumbnail capture by one animation frame so the Hub modal paints on frame 1 (<16ms).
    let rafId: number | null = null;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (mountedRef.current) void doRefresh(false);
      });
    } else {
      void doRefresh(false);
    }
    const timer = window.setInterval(() => {
      if (
        typeof document !== "undefined" &&
        (document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus()))
      ) {
        return;
      }
      void doRefresh(true);
    }, 30_000);
    const onVisible = () => {
      if (typeof document !== "undefined") {
        setDocHidden(Boolean(document.hidden));
        if (!document.hidden) {
          void doRefresh(true);
        }
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      window.clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisible);
      }
      // Free heavy base64 preview strings once the Hub closes; keep lightweight space metadata for badges.
      releaseBrowserHubPreviews();
    };
  }, [doRefresh, previewSpaces]);

  const defaultCreateHostId = useMemo(() => {
    const spaceHost = selectedSpace?.includes("\u0000") ? selectedSpace.split("\u0000")[0] : "";
    if (hostFilter !== "__all__" && onlineHosts.some((h) => h.id === hostFilter)) return hostFilter;
    if (localHostId && onlineHosts.some((h) => h.id === localHostId)) return localHostId;
    if (spaceHost && onlineHosts.some((h) => h.id === spaceHost)) return spaceHost;
    return onlineHosts[0]?.id ?? "__local__";
  }, [hostFilter, localHostId, onlineHosts, selectedSpace]);

  const effectiveCreateHostId = createHostId || defaultCreateHostId;
  const createTargetIsLocal =
    effectiveCreateHostId === "__local__" ||
    Boolean(localHostId && effectiveCreateHostId === localHostId);
  const createTargetIsStrictLocalHost = Boolean(localHostId && effectiveCreateHostId === localHostId);
  const canCreateNative = nativeSupported && createTargetIsLocal;

  useEffect(() => {
    if (!canCreateNative && createEngineMode === "native") {
      setCreateEngineMode("persistent");
    }
  }, [canCreateNative, createEngineMode]);

  const openCreateModal = () => {
    if (!nativeSupported && !onlineHosts.length && !previewSpaces) {
      toast("请先连接至少一台在线电脑或进入演示模式", true);
      return;
    }
    const targetHost = defaultCreateHostId;
    const isLocal = targetHost === "__local__" || !localHostId || targetHost === localHostId;
    setCreateName("");
    setCreateUrl(homePage && homePage !== "about:blank" ? homePage : "");
    setCreateHostId(targetHost);
    setCreateEngineMode(nativeSupported && isLocal ? "native" : "persistent");
    setInheritCookies(defaultInheritCookies);
    setEphemeralInheritCookies(defaultInheritCookies);
    setInheritCookieSourceId(autoCookieCfg.autoImportSource || "auto");
    setCreateOpen(true);
    if (native.cookieImportSupported() && autoCookieCfg.cookieImport !== "off") {
      void native.listCookieSources().then((list) => {
        setCookieSources(list);
      }).catch(() => {});
    }
  };

  const handleOpenSpace = useCallback(
    (entry: HubSpaceEntry, splitBesideActive = false, pageLabel?: string) => {
      const inAssistantMode = shellStore.get().workbenchMode === "assistant";
      if (inAssistantMode) {
        if (entry.engineKind === "native") {
          const sp = entry.nativeSpace;
          const matchedTab = pageLabel
            ? sp?.tabs.find((t) => t.id === pageLabel)
            : undefined;
          const activeTab =
            matchedTab ??
            (sp ? (sp.tabs.find((t) => t.id === sp.activeTabId) ?? sp.tabs[0]) : undefined);
          openAssistantInlineBrowser({
            kind: "native-browser",
            browserSpaceId: entry.space.id,
            webId: activeTab?.id || `ws-${entry.space.id}`,
            url: activeTab?.url || entry.space.pages[0]?.url || "about:blank",
            title: entry.space.name,
            fromPip: false,
          });
          closeBrowserHub("explicit");
          return;
        }
        if (pageLabel) {
          void rpcCall(entry.hostId, "browser.act", {
            op: "tabs",
            tabAction: "switch",
            actor: "user",
            spaceId: entry.space.id,
            page: pageLabel,
          }).catch(() => {});
        }
        openAssistantInlineBrowser({
          kind: "ai-browser",
          hostId: entry.hostId,
          spaceId: entry.space.id,
          portalId: entry.space.portalId,
          title: entry.space.name,
          fromPip: false,
        });
        closeBrowserHub("explicit");
        return;
      }
      if (entry.engineKind === "native") {
        if (entry.space.id.startsWith("web:") && !entry.nativeSpace && !splitBesideActive) {
          const legacyKey = entry.space.id.slice("web:".length);
          const existingTab = shellStore.get().tabs.find(
            (t) =>
              t.id === legacyKey ||
              tabLeaves(t).some((l) => l.content.kind === "web" && l.content.webId === legacyKey),
          );
          if (existingTab) {
            setActiveTab(existingTab.id);
            closeBrowserHub("explicit");
            return;
          }
        }
        const sp = entry.nativeSpace;
        const activeTab = sp ? (sp.tabs.find((t) => t.id === sp.activeTabId) ?? sp.tabs[0]) : undefined;
        openNativeBrowserSpaceTab(
          entry.space.id,
          activeTab?.url || entry.space.pages[0]?.url || "about:blank",
          entry.space.name,
          {
            webId: activeTab?.id,
            spaceKey: selectedSpace,
            ...(splitBesideActive ? { splitBesideActive: true } : {}),
          },
        );
        closeBrowserHub("explicit");
        return;
      }
      if (pageLabel) {
        void rpcCall(entry.hostId, "browser.act", {
          op: "tabs",
          tabAction: "switch",
          actor: "user",
          spaceId: entry.space.id,
          page: pageLabel,
        }).catch(() => {});
      }
      openAiBrowserTab(entry.hostId, entry.space.id, entry.space.name, {
        portalId: entry.space.portalId,
        spaceKey: selectedSpace,
        ...(splitBesideActive ? { splitBesideActive: true } : {}),
      });
      closeBrowserHub("explicit");
    },
    [selectedSpace],
  );
  const handleOpenSpaceDefault = useCallback(
    (entry: HubSpaceEntry, pageLabel?: string) => handleOpenSpace(entry, false, pageLabel),
    [handleOpenSpace],
  );
  const handleOpenSpaceSplit = useCallback((entry: HubSpaceEntry) => handleOpenSpace(entry, true), [handleOpenSpace]);
  const handleRequestCloseSpace = useCallback((entry: HubSpaceEntry) => setCloseConfirmTarget(entry), []);

  const handleTogglePinSpace = useCallback(
    async (entry: HubSpaceEntry) => {
      const key = `${entry.hostId}:${entry.space.id}`;
      const flags = classifySpaceLifecycle(entry, govSnapshot);
      const nextPinned = !flags.isPinned;
      if (previewSpaces) {
        setPreviewOverrides((prev) => ({
          ...prev,
          pinned: { ...prev.pinned, [key]: nextPinned },
        }));
        toast(nextPinned ? `已固定「${entry.space.name}」（免受自动回收）` : `已取消固定「${entry.space.name}」`);
        return;
      }
      if (entry.engineKind === "native") {
        const applied = toggleBrowserSpacePinned(entry.space.id, nextPinned);
        for (const t of entry.nativeSpace?.tabs ?? []) {
          browserPanelHibernation.registerOrTouch({ id: t.id, spaceId: entry.space.id, pinned: applied });
        }
        refreshBrowserPanelGovernanceSnapshot(browserSpacesStore.get().spaces);
        toast(applied ? `已固定「${entry.space.name}」（免受自动回收）` : `已取消固定「${entry.space.name}」`);
        return;
      }
      setBusyActionKey(key);
      try {
        await rpcCall(
          entry.hostId,
          "browser.act",
          { op: "pin", actor: "user", spaceId: entry.space.id, pinned: nextPinned },
          8_000,
        );
        browserHubCacheStore.set((prev) => {
          const list = prev.spacesByHost[entry.hostId];
          if (!list) return prev;
          return {
            ...prev,
            spacesByHost: {
              ...prev.spacesByHost,
              [entry.hostId]: list.map((sp) => (sp.id === entry.space.id ? { ...sp, pinned: nextPinned } : sp)),
            },
          };
        });
        toast(nextPinned ? `已固定「${entry.space.name}」（免受自动回收）` : `已取消固定「${entry.space.name}」`);
      } catch (err) {
        toast((err as Error)?.message || "更新固定状态失败", true);
      } finally {
        if (mountedRef.current) setBusyActionKey(null);
      }
    },
    [govSnapshot, previewSpaces, toast],
  );

  const handleHibernateSpace = useCallback(
    async (entry: HubSpaceEntry) => {
      const key = `${entry.hostId}:${entry.space.id}`;
      if (previewSpaces) {
        setPreviewOverrides((prev) => ({
          ...prev,
          hibernated: { ...prev.hibernated, [key]: true },
        }));
        toast(`已休眠「${entry.space.name}」以释放内存（点击空间随时恢复）`);
        return;
      }
      if (entry.engineKind === "native") {
        const panelIds = (entry.nativeSpace?.tabs ?? []).map((t) => t.id);
        for (const t of entry.nativeSpace?.tabs ?? []) {
          browserPanelHibernation.registerOrTouch({ id: t.id, spaceId: entry.space.id, url: t.url, title: t.title, live: true });
        }
        await hibernateNativePanels(panelIds, "manual_cleanup");
        refreshBrowserPanelGovernanceSnapshot(browserSpacesStore.get().spaces);
        toast(`已休眠「${entry.space.name}」以释放内存（点击空间随时恢复）`);
        return;
      }
      setBusyActionKey(key);
      try {
        const res = await rpcCall(
          entry.hostId,
          "browser.act",
          { op: "hibernate", actor: "user", spaceId: entry.space.id },
          10_000,
        );
        if (res?.ok === false) {
          toast(res.note || "休眠失败", true);
          return;
        }
        browserHubCacheStore.set((prev) => {
          const list = prev.spacesByHost[entry.hostId];
          if (!list) return prev;
          return {
            ...prev,
            spacesByHost: {
              ...prev.spacesByHost,
              [entry.hostId]: list.map((sp) =>
                sp.id === entry.space.id
                  ? { ...sp, hibernated: true, hibernatedAt: Date.now(), previewDataUrl: undefined }
                  : sp,
              ),
            },
          };
        });
        toast(`已休眠「${entry.space.name}」以释放内存（点击空间随时恢复）`);
      } catch (err) {
        toast((err as Error)?.message || "休眠浏览器空间失败", true);
      } finally {
        if (mountedRef.current) setBusyActionKey(null);
      }
    },
    [previewSpaces, toast],
  );

  const handleCleanIdleSpaces = useCallback(async () => {
    if (cleaningIdle) return;
    setCleaningIdle(true);
    try {
      if (previewSpaces) {
        const victims: string[] = [];
        for (const entry of allEntries) {
          const flags = classifySpaceLifecycle(entry, govSnapshot);
          if (
            entry.engineKind !== "native" &&
            !flags.isPinned &&
            !flags.isHandoff &&
            entry.space.ownership !== "user" &&
            entry.space.owner !== "user"
          ) {
            victims.push(`${entry.hostId}:${entry.space.id}`);
          }
        }
        if (victims.length === 0) {
          toast("当前无闲置 AI 浏览器空间（已保留固定与用户空间）");
          return;
        }
        setPreviewOverrides((prev) => {
          const nextRemoved = { ...prev.removed };
          for (const k of victims) nextRemoved[k] = true;
          return { ...prev, removed: nextRemoved };
        });
        toast(`已清理 ${victims.length} 个闲置 AI 浏览器空间（已保留固定与正在查看的空间）`);
        return;
      }

      let cleanedAiCount = 0;
      let protectedCount = 0;
      const hostIdsToClean = new Set<string>();
      for (const h of onlineHosts) hostIdsToClean.add(h.id);
      for (const entry of allEntries) {
        if (entry.engineKind !== "native" && entry.hostId && entry.hostId !== "__local__") {
          hostIdsToClean.add(entry.hostId);
        }
      }
      for (const hostId of hostIdsToClean) {
        try {
          const res = await rpcCall(hostId, "browser.act", { op: "clean_idle", actor: "user" }, 12_000);
          if (res?.ok && Array.isArray(res.cleanedSpaceIds)) {
            cleanedAiCount += res.cleanedSpaceIds.length;
            protectedCount += typeof res.skippedProtectedCount === "number" ? res.skippedProtectedCount : 0;
            for (const sid of res.cleanedSpaceIds) {
              evictBrowserHubSpace(hostId, sid, "user_delete");
              closeBrowserSpaceTabs({ kind: "ai", hostId, spaceId: sid });
            }
          }
        } catch {
          // Non-fatal: older hostd or offline host skipped cleanly.
        }
      }

      const nativeRes = await cleanupIdleAndExcessBrowserTabs({
        spaces: browserSpacesStore.get().spaces,
        closeSpaceTab: (sid, tid) => closeBrowserTab(sid, tid),
      });
      const parts: string[] = [];
      if (cleanedAiCount > 0) parts.push(`清理 ${cleanedAiCount} 个闲置 AI 空间`);
      if (nativeRes.hibernatedCount > 0) parts.push(`休眠 ${nativeRes.hibernatedCount} 个后台页`);
      if (nativeRes.deduplicatedCount > 0) parts.push(`去重 ${nativeRes.deduplicatedCount} 个重复页`);
      if (nativeRes.orphansClosedCount > 0) parts.push(`回收 ${nativeRes.orphansClosedCount} 个残留页`);
      if (parts.length > 0) {
        toast(`已${parts.join("，")}${protectedCount > 0 ? `（已保留 ${protectedCount} 个固定/查看中空间）` : ""}`);
      } else {
        toast("当前无闲置 AI 或重复浏览器空间");
      }
      void doRefresh(true);
    } finally {
      if (mountedRef.current) setCleaningIdle(false);
    }
  }, [allEntries, cleaningIdle, doRefresh, govSnapshot, onlineHosts, previewSpaces, toast]);

  const handleCloseSpace = async (entry: HubSpaceEntry) => {
    if (entry.engineKind === "native") {
      if (entry.space.id.startsWith("web:") && !entry.nativeSpace) {
        const legacyKey = entry.space.id.slice("web:".length);
        const hits: Array<{ tabId: string; paneId: string }> = [];
        for (const tab of shellStore.get().tabs) {
          for (const leaf of tabLeaves(tab)) {
            if (
              leaf.content.kind === "web" &&
              !leaf.content.browserSpaceId &&
              (tab.id === legacyKey || leaf.content.webId === legacyKey)
            ) {
              hits.push({ tabId: tab.id, paneId: leaf.id });
            }
          }
        }
        const closedTabs = new Set<string>();
        for (const h of hits) {
          if (closedTabs.has(h.tabId)) continue;
          const latest = shellStore.get().tabs.find((t) => t.id === h.tabId);
          if (!latest) continue;
          if (tabLeaves(latest).length <= 1) {
            closedTabs.add(h.tabId);
            closeTab(h.tabId);
          } else {
            closeTabPane(h.tabId, h.paneId);
          }
        }
        void native.browserClose(legacyKey).catch(() => undefined);
      } else {
        deleteBrowserSpace(entry.space.id);
        markHubSpaceDeleted(entry.hostId, entry.space.id);
        closeBrowserSpaceTabs({ kind: "native", browserSpaceId: entry.space.id });
      }
      flushShellPersistenceNow();
      setCloseConfirmTarget(null);
      toast(`已删除浏览器空间「${entry.space.name}」`);
      return;
    }
    const key = `${entry.hostId}:${entry.space.id}`;
    const inHostdCache = (cache.spacesByHost[entry.hostId] ?? []).some((sp) => sp.id === entry.space.id);
    setClosingKey(key);
    try {
      if (inHostdCache || (entry.hostId && entry.hostId !== "__local__")) {
        try {
          await rpcCall(
            entry.hostId,
            "browser.act",
            { op: "finish", actor: "user", spaceId: entry.space.id, keep: [] },
            12_000,
          );
        } catch (err) {
          const rec = err as { code?: string; httpStatus?: number; status?: number } | null;
          const alreadyGone = !inHostdCache && (rec?.code === "not_found" || rec?.httpStatus === 404 || rec?.status === 404);
          if (!alreadyGone) throw err;
        }
      }
      if (entry.isLocalHost && cefSupported) {
        const primaryIds = new Set(
          liveCefTabs
            .filter((ct) => !ct.openerTabId && canonicalCefSpaceId(ct) === entry.space.id)
            .map((ct) => ct.tabId),
        );
        const matchingCef = liveCefTabs.filter(
          (ct) =>
            primaryIds.has(ct.tabId) ||
            (Boolean(ct.openerTabId) && primaryIds.has(ct.openerTabId!)),
        );
        if (matchingCef.length > 0) {
          await Promise.all(
            matchingCef.map((ct) => native.cefTabClose(ct.tabId).catch(() => undefined)),
          );
          const closedCefIds = new Set(matchingCef.map((ct) => ct.tabId));
          if (mountedRef.current) {
            setLiveCefTabs((prev) => prev.filter((ct) => !closedCefIds.has(ct.tabId)));
          }
        }
      }
      markHubSpaceDeleted(entry.hostId, entry.space.id);
      if (entry.isLocalHost) deleteBrowserSpace(entry.space.id, { hostId: entry.hostId });
      closeBrowserSpaceTabs({ kind: "ai", hostId: entry.hostId, spaceId: entry.space.id });
      flushShellPersistenceNow();
      setCloseConfirmTarget(null);
      toast(`已删除浏览器空间「${entry.space.name}」`);
      void doRefresh(true);
    } catch (err) {
      toast((err as Error)?.message || "删除浏览器空间失败", true);
    } finally {
      if (mountedRef.current) setClosingKey(null);
    }
  };

  const handleEnableEngine = async () => {
    setEnablingEngine(true);
    try {
      await setConfig("plugins.aiBrowser", true);
      toast("已开启 AI 浏览器引擎");
      await doRefresh(false);
    } catch (err) {
      toast((err as Error)?.message || "开启 AI 浏览器引擎失败", true);
    } finally {
      setEnablingEngine(false);
    }
  };

  const creatingRef = useRef(false);
  const historyNavigatingRef = useRef(false);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingRef.current || creating) return;
    creatingRef.current = true;
    const label = createName.trim() || "新建浏览器空间";
    const url = normalizeUrlInput(createUrl, homePage || "about:blank");

    if (createEngineMode === "native" && canCreateNative) {
      try {
        const created = createUserBrowserSpace(label, url);
        clearBrowserSpaceDeleted(created.id);
        setCreateOpen(false);
        if (shellStore.get().workbenchMode === "assistant") {
          openAssistantInlineBrowser({
            kind: "native-browser",
            browserSpaceId: created.id,
            webId: created.activeTabId,
            url,
            title: created.name,
            fromPip: false,
          });
        } else {
          openNativeBrowserSpaceTab(created.id, url, created.name, {
            webId: created.activeTabId,
            spaceKey: selectedSpace,
          });
        }
        closeBrowserHub("explicit");
        toast(`已创建原生浏览器空间「${created.name}」`);
      } finally {
        creatingRef.current = false;
      }
      return;
    }

    const targetHost = effectiveCreateHostId;
    if (!targetHost || targetHost === "__local__") {
      creatingRef.current = false;
      toast("请选择一台在线电脑", true);
      return;
    }
    setCreating(true);
    try {
      const isEphemeral = createEngineMode === "ephemeral";
      const shouldInherit =
        createTargetIsStrictLocalHost &&
        autoCookieCfg.cookieImport !== "off" &&
        native.cookieImportSupported() &&
        (isEphemeral ? ephemeralInheritCookies : inheritCookies);
      const explicitCookieSource =
        shouldInherit &&
        inheritCookieSourceId &&
        inheritCookieSourceId !== "auto" &&
        inheritCookieSourceId !== "chrome"
          ? importableCookieSources.find((s) => s.id === inheritCookieSourceId) ?? null
          : null;
      // Ensure installed standalone CEF 158 (when shipped with proprietary codecs) is running before
      // hostd opens a local AI space; skip spawning codec-less CEF when System Chrome serves H.264/AAC.
      if (createTargetIsStrictLocalHost && native.cefSupported()) {
        try {
          const cefSt = await native.cefEngineStatus();
          if (cefSt?.installed && !cefSt.running && cefSt.proprietaryCodecs !== false) {
            await native.cefEngineStart();
          }
        } catch {
          // Non-fatal: fall back to hostd headless Chromium if CEF fails to start.
        }
      }
      const initialViewport = measureDesktopBrowserStageViewport(createTargetIsStrictLocalHost);
      // When syncing local browser cookies into a fresh local space, open at about:blank first,
      // hydrate full ["*"] cookies strictly over local loopback from Rust, then navigate.
      const initialOpenUrl = shouldInherit && url !== "about:blank" ? "about:blank" : url;
      const res = await rpcCall(
        targetHost,
        "browser.act",
        {
          op: "open",
          explicitCreate: true,
          actor: "user",
          label,
          url: initialOpenUrl,
          profileMode: isEphemeral ? "ephemeral" : "persistent",
          fastOpen: true,
          ...(initialViewport ? { viewport: initialViewport } : {}),
        },
        20_000,
      );
      if (isEphemeral && !ephemeralInheritCookies && res?.spaceId) {
        markBlankEphemeralSpace(res.spaceId);
      }
      // Close modal and open the live tab immediately after spaceId allocation so creation feels instant,
      // then run cookie injection strictly before initial navigation in the background.
      setCreateOpen(false);
      if (shellStore.get().workbenchMode === "assistant") {
        openAssistantInlineBrowser({
          kind: "ai-browser",
          hostId: targetHost,
          spaceId: res.spaceId,
          portalId: res.portalId,
          title: label,
          fromPip: false,
        });
      } else {
        openAiBrowserTab(targetHost, res.spaceId, label, {
          portalId: res.portalId,
          spaceKey: selectedSpace,
        });
      }
      closeBrowserHub("explicit");
      void doRefresh(true);

      if (shouldInherit && res?.spaceId) {
        const spaceId = res.spaceId;
        const targetIsStrictLocal = createTargetIsStrictLocalHost;
        void (async () => {
          let importedNote = "";
          try {
            if (explicitCookieSource) {
              const imported = await native.injectCookiesToLocalCdpSpace({
                sourceId: explicitCookieSource.id,
                domains: ["*"],
                includeSession: true,
                spaceId,
                sourceLabel: explicitCookieSource.label,
              });
              if (imported.imported > 0) {
                importedNote = `（已从 ${explicitCookieSource.label} 同步 ${imported.imported} 个 Cookie）`;
              } else if (imported.note) {
                toast(imported.note);
              }
            } else {
              const synced = await autoCookieSync.syncTarget({
                target: "cdp",
                spaceId,
                isLocalHost: targetIsStrictLocal,
                localHostId,
                targetHostId: targetHost,
                trigger: "space-open",
                reloadPanels: false,
              });
              if (synced.status === "synced" && (synced.imported ?? 0) > 0) {
                importedNote = `（已从 ${synced.sourceLabel || "本机浏览器"} 自动同步 ${synced.imported} 个 Cookie）`;
              }
            }
          } catch (cookieErr) {
            toast(
              `空间已创建，但同步本机浏览器登录态失败：${(cookieErr as Error)?.message || "请检查钥匙串授权"}`,
              true,
            );
          }
          if (url !== "about:blank") {
            try {
              await rpcCall(
                targetHost,
                "browser.act",
                { op: "navigate", actor: "user", spaceId, url, fastOpen: true },
                15_000,
              );
            } catch (navErr) {
              toast(`空间已创建，但自动打开网址失败：${(navErr as Error)?.message || url}`, true);
            }
          }
          toast(`已创建浏览器空间「${label}」${importedNote}`);
        })();
      } else {
        toast(`已创建浏览器空间「${label}」`);
      }
    } catch (err) {
      toast((err as Error)?.message || "创建浏览器空间失败", true);
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const hostSelectOptions = useMemo(
    () => [
      { value: "__all__", label: "全部电脑" },
      ...onlineHosts.map((h) => ({
        value: h.id,
        label: h.id === localHostId ? `${h.name} (本机)` : h.name,
      })),
    ],
    [localHostId, onlineHosts],
  );

  const createHostOptions = useMemo(() => {
    if (onlineHosts.length > 0) {
      return onlineHosts.map((h) => ({
        value: h.id,
        label: h.id === localHostId ? `${h.name} (本机)` : h.name,
      }));
    }
    return nativeSupported ? [{ value: "__local__", label: "本机（原生浏览）" }] : [];
  }, [localHostId, nativeSupported, onlineHosts]);

  const showHostSelect = onlineHosts.length > 1;
  const showLocal = !previewSpaces && filter === "all" && nativeSupported &&
    (hostFilter === "__all__" || hostFilter === (localHostId || "__local__"));
  const recent = useMemo(() => showLocal ? filterRecentlyClosed(localNativeState.recent, query) : [],
    [localNativeState.recent, query, showLocal]);
  const localCount = showLocal ? (localNativeState.recent?.length ?? 0) : 0;
  const showSearch = allEntries.length + localCount >= 8 || query.length > 0;
  const showFilterSeg = allEntries.length >= 2 || handoffCount > 0 || workingCount > 0 || filter !== "all";

  // Adaptive centered modal width matching clean 4-column proportion without crowding the header.
  const totalCards = filteredEntries.length + 1;
  const modalWidth =
    totalCards >= 4 || allEntries.length >= 8
      ? 1140
      : totalCards === 3
        ? 880
        : totalCards === 2 || disabledHosts.length > 0 || showHostSelect || showSearch || recent.length > 0
          ? 640
          : 560;

  const gridClass =
    totalCards === 1
      ? "bhub-grid is-single"
      : totalCards === 2
        ? "bhub-grid is-two"
        : totalCards === 3
          ? "bhub-grid is-three"
          : "bhub-grid ego-grid-4";

  const canCycleFilter = handoffCount > 0 || workingCount > 0 || filter !== "all";

  const cycleFilter = () => {
    if (filter === "all") {
      if (handoffCount > 0) setFilter("handoff");
      else if (workingCount > 0) setFilter("working");
    } else if (filter === "handoff") {
      setFilter(workingCount > 0 ? "working" : "all");
    } else {
      setFilter("all");
    }
  };

  const centerTitleLabel =
    filter === "handoff"
      ? `${filteredEntries.length} 个待处理空间`
      : filter === "working"
        ? `${filteredEntries.length} 个 AI 运行中空间`
        : filter === "hibernated"
          ? `${filteredEntries.length} 个已休眠空间`
          : filter === "pinned"
            ? `${filteredEntries.length} 个已固定空间`
            : filter === "ai_temp"
              ? `${filteredEntries.length} 个 AI 临时空间`
              : filter === "active"
                ? `${filteredEntries.length} 个运行中空间`
                : `${allEntries.length} 个浏览器空间`;

  const hubContent = (
    <div className="bhub-shell" data-testid="browser-spaces-hub">
      <header className="ego-hub-head" data-header-dense={showFilterSeg && showHostSelect ? "1" : undefined}>
        <div className="ego-hub-brand-row">
          <div className="ego-hub-center">
            {canCycleFilter ? (
              <button
                type="button"
                className="ego-hub-title-btn"
                title="点击切换空间筛选视图"
                onClick={cycleFilter}
              >
                <h2 className="bhub-title">{centerTitleLabel}</h2>
                <ChevronDown size={13} />
              </button>
            ) : (
              <h2 className="bhub-title">{centerTitleLabel}</h2>
            )}
          </div>

          {showFilterSeg || showHostSelect ? (
            <div className="ego-hub-left">
              {showFilterSeg ? (
                <div className="bhub-filter-seg" role="tablist" aria-label="按空间状态筛选">
                  {(
                    [
                      { id: "all", label: "全部" },
                      { id: "handoff", label: "待处理" },
                      { id: "working", label: "AI 中" },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={filter === item.id}
                      className={`bhub-filter-btn${filter === item.id ? " is-active" : ""}`}
                      onClick={() => setFilter(item.id)}
                    >
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {showHostSelect ? (
                <PocketSelect
                  size="sm"
                  className="bhub-host-select-trigger"
                  prefixIcon={<Laptop size={13} />}
                  value={hostFilter}
                  onValueChange={setHostFilter}
                  options={hostSelectOptions}
                  ariaLabel="按电脑筛选浏览器空间"
                />
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="ego-hub-right">
          {showSearch ? (
            <div className="bhub-search-wrap">
              <span className="bhub-search-icon" aria-hidden="true">
                <Search size={13} />
              </span>
              <PocketInput
                className="bhub-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索空间或网址…"
                aria-label="搜索浏览器空间"
              />
            </div>
          ) : null}

          {handoffCount > 0 ? (
            <button
              type="button"
              className={`ego-attn-circle mono${filter === "handoff" ? " active" : ""}`}
              title="只看需要你处理的浏览器空间"
              aria-label={`${handoffCount} 个浏览器空间需要处理`}
              aria-pressed={filter === "handoff"}
              onClick={() => setFilter((prev) => (prev === "handoff" ? "all" : "handoff"))}
            >
              {handoffCount}
            </button>
          ) : null}

          <button
            ref={historyBtnRef}
            type="button"
            className={`pk-icon-btn sm bhub-toolbar-icon${historyPos ? " active" : ""}`}
            title="浏览历史"
            aria-label="浏览历史"
            aria-expanded={historyPos !== null}
            onClick={() => {
              if (historyPos) {
                setHistoryPos(null);
                return;
              }
              const r = historyBtnRef.current?.getBoundingClientRect();
              const popW = 360;
              const left = r
                ? Math.max(10, Math.min(window.innerWidth - popW - 10, r.right - popW))
                : Math.max(10, window.innerWidth - popW - 14);
              const top = r ? Math.min(window.innerHeight - 480, r.bottom + 6) : 56;
              setHistoryPos({ left, top });
            }}
          >
            <Clock size={14} />
          </button>

          <PocketIconButton
            size="sm"
            className="bhub-toolbar-icon"
            tooltip="刷新浏览器空间"
            aria-label="刷新浏览器空间"
            disabled={refreshing}
            onClick={() => void doRefresh(false)}
          >
            <RefreshCw size={14} className={refreshing ? "pk-spin" : undefined} />
          </PocketIconButton>

          <PocketIconButton
            size="sm"
            className="bhub-toolbar-icon"
            tooltip="关闭（Esc）"
            aria-label="关闭浏览器空间总览"
            onClick={() => closeBrowserHub("explicit")}
          >
            <X size={15} />
          </PocketIconButton>
        </div>
      </header>

      <BrowserHubGovernanceStrip
        summary={hubSummary}
        activeFilter={filter}
        cleaning={cleaningIdle}
        onSelectFilter={setFilter}
        onCleanIdle={() => void handleCleanIdleSpaces()}
      />

      {disabledHosts.length > 0 ? (
        <div className="bhub-enable-banner" role="region" aria-label="AI 浏览器引擎未开启">
          <div className="bhub-enable-copy">
            <span className="bhub-enable-icon" aria-hidden="true">
              <Sparkles size={17} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="bhub-enable-title">
                {disabledHosts.join("、")} 尚未开启 AI 浏览器引擎
              </div>
              <div className="bhub-enable-sub">
                原生浏览器可直接使用，开启 AI 引擎可支持 AI 操控与抓包。
              </div>
            </div>
          </div>
          <PocketButton
            size="sm"
            variant="primary"
            disabled={enablingEngine}
            onClick={() => void handleEnableEngine()}
          >
            <Sparkles size={13} />
            <span>{enablingEngine ? "正在开启…" : "开启 AI 浏览器引擎"}</span>
          </PocketButton>
        </div>
      ) : null}

      <div className="bhub-scroll" ref={hubScrollRef}>
        {filteredEntries.length + recent.length === 0 && allEntries.length + localCount > 0 ? (
          <div className="bhub-empty-hint">
            <span>当前筛选条件下没有匹配的浏览器空间。</span>
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() => {
                setFilter("all");
                setHostFilter("__all__");
                setQuery("");
              }}
            >
              显示全部
            </PocketButton>
          </div>
        ) : null}

        <div className={gridClass}>
          {filteredEntries.map((entry, idx) => {
            const entryKey = `${entry.engineKind ?? "ai"}:${entry.hostId}:${entry.space.id}`;
            const actionKey = `${entry.hostId}:${entry.space.id}`;
            return (
              <SpacePreviewCard
                key={entryKey}
                index={idx}
                entry={entry}
                closing={closingKey === actionKey}
                busyAction={busyActionKey === actionKey}
                docHidden={docHidden}
                previewMode={Boolean(previewSpaces)}
                onOpen={handleOpenSpaceDefault}
                onSplitOpen={handleOpenSpaceSplit}
                onHibernateSpace={(target) => void handleHibernateSpace(target)}
                onTogglePinSpace={(target) => void handleTogglePinSpace(target)}
                onCloseSpace={handleRequestCloseSpace}
              />
            );
          })}

          <button
            type="button"
            className="bhub-new-card"
            data-testid="browser-hub-add-card"
            onClick={openCreateModal}
          >
            <div className="ego-hub-card-ring">
              <div className="bhub-new-preview">
                <span className="bhub-new-plus" aria-hidden="true">
                  <Plus size={20} strokeWidth={2.2} />
                </span>
                <span className="bhub-new-label">新建浏览器空间</span>
              </div>
            </div>
          </button>
        </div>
        <BrowserRecentlyClosed
          key={query}
          entries={recent}
          onRestore={(sp) =>
            handleOpenSpaceDefault(nativeHubEntry(sp, localHostId || "__local__", "本机"))
          }
          onCleared={(count) => {
            if (count > 0) toast(`已清空 ${count} 条最近关闭记录`);
          }}
        />
      </div>

      <PocketModal
        open={createOpen}
        onOpenChange={(next) => {
          if (!creating) setCreateOpen(next);
        }}
        title="新建浏览器空间"
        width={500}
        overlayClassName="bhub-sub-overlay"
        className="bhub-sub-dialog"
      >
        <form className="bhub-form" onSubmit={(e) => void handleCreateSubmit(e)}>
          <div className="bhub-form-row">
            <div className="bhub-field">
              <label className="bhub-field-label" htmlFor="bhub-create-name">
                空间名称
              </label>
              <PocketInput
                id="bhub-create-name"
                autoFocus
                maxLength={60}
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                placeholder="例如：B 站调研 / 本地调试"
              />
            </div>

            <div className="bhub-field">
              <span className="bhub-field-label">运行电脑</span>
              <PocketSelect
                value={effectiveCreateHostId}
                onValueChange={(nextHost) => {
                  setCreateHostId(nextHost);
                  const isLocal = nextHost === "__local__" || !localHostId || nextHost === localHostId;
                  if (nativeSupported && isLocal) setCreateEngineMode("native");
                  else if (!isLocal && createEngineMode === "native") setCreateEngineMode("persistent");
                }}
                options={createHostOptions.length ? createHostOptions : [{ value: "", label: "暂无在线电脑" }]}
                disabled={createHostOptions.length === 0}
                ariaLabel="选择目标电脑"
              />
            </div>
          </div>

          <div className="bhub-field">
            <label className="bhub-field-label" htmlFor="bhub-create-url">
              初始网址
            </label>
            <PocketInput
              id="bhub-create-url"
              mono
              value={createUrl}
              onChange={(e) => setCreateUrl(e.target.value)}
              placeholder="https://..."
            />
          </div>

          <div className="bhub-field">
            <span className="bhub-field-label">模式</span>
            <div className="bhub-engine-choices" role="radiogroup" aria-label="选择浏览器模式">
              {canCreateNative ? (
                <button
                  type="button"
                  role="radio"
                  aria-checked={createEngineMode === "native"}
                  className={`bhub-engine-choice${createEngineMode === "native" ? " is-selected" : ""}`}
                  onClick={() => setCreateEngineMode("native")}
                >
                  <span className="bhub-engine-radio" aria-hidden="true" />
                  <div className="bhub-engine-copy">
                    <div className="bhub-engine-title">原生浏览器</div>
                    <div className="bhub-engine-desc">系统原生渲染，保留登录态</div>
                  </div>
                </button>
              ) : null}

              <button
                type="button"
                role="radio"
                aria-checked={createEngineMode === "persistent"}
                className={`bhub-engine-choice${createEngineMode === "persistent" ? " is-selected" : ""}`}
                onClick={() => setCreateEngineMode("persistent")}
              >
                <span className="bhub-engine-radio" aria-hidden="true" />
                <div className="bhub-engine-copy">
                  <div className="bhub-engine-title">
                    {createTargetIsLocal ? "AI 浏览器" : "远端浏览器"}
                  </div>
                  <div className="bhub-engine-desc">
                    {createTargetIsLocal
                      ? "支持 AI 操控、抓包与同步登录态"
                      : "在远端电脑运行并回传画面"}
                  </div>
                </div>
              </button>

              {createEngineMode === "persistent" &&
              createTargetIsStrictLocalHost &&
              autoCookieCfg.cookieImport !== "off" &&
              native.cookieImportSupported() ? (
                <div className="bhub-cookie-inherit" data-testid="bhub-cookie-inherit">
                  <label className="bhub-cookie-inherit-row">
                    <PocketCheckbox
                      checked={inheritCookies}
                      onCheckedChange={setInheritCookies}
                      ariaLabel="同步本机浏览器登录态"
                    />
                    <span className="bhub-cookie-inherit-label">同步本机浏览器登录态</span>
                  </label>
                  {inheritCookies ? (
                    <PocketSelect
                      size="sm"
                      value={inheritCookieSourceId || "auto"}
                      onValueChange={setInheritCookieSourceId}
                      options={inheritCookieSourceOptions}
                      ariaLabel="选择同步登录态的浏览器"
                    />
                  ) : null}
                </div>
              ) : null}

              <button
                type="button"
                role="radio"
                aria-checked={createEngineMode === "ephemeral"}
                className={`bhub-engine-choice${createEngineMode === "ephemeral" ? " is-selected" : ""}`}
                onClick={() => setCreateEngineMode("ephemeral")}
              >
                <span className="bhub-engine-radio" aria-hidden="true" />
                <div className="bhub-engine-copy">
                  <div className="bhub-engine-title">无痕空间</div>
                  <div className="bhub-engine-desc">独立隔离，关闭后自动清理</div>
                </div>
              </button>

              {createEngineMode === "ephemeral" &&
              createTargetIsStrictLocalHost &&
              autoCookieCfg.cookieImport !== "off" &&
              native.cookieImportSupported() ? (
                <div className="bhub-cookie-inherit" data-testid="bhub-ephemeral-cookie-inherit">
                  <label className="bhub-cookie-inherit-row">
                    <PocketCheckbox
                      checked={ephemeralInheritCookies}
                      onCheckedChange={setEphemeralInheritCookies}
                      ariaLabel="同步本机登录态到此无痕空间"
                    />
                    <span className="bhub-cookie-inherit-label">同步本机登录态到此无痕空间</span>
                  </label>
                  {ephemeralInheritCookies ? (
                    <PocketSelect
                      size="sm"
                      value={inheritCookieSourceId || "auto"}
                      onValueChange={setInheritCookieSourceId}
                      options={inheritCookieSourceOptions}
                      ariaLabel="选择同步登录态的浏览器"
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="bhub-form-actions">
            <PocketButton
              variant="ghost"
              disabled={creating}
              onClick={() => setCreateOpen(false)}
            >
              取消
            </PocketButton>
            <PocketButton
              type="submit"
              variant="primary"
              disabled={creating || !createHostOptions.length}
            >
              <Plus size={14} />
              <span>{creating ? "正在创建…" : "创建并打开"}</span>
            </PocketButton>
          </div>
        </form>
      </PocketModal>

      <PocketModal
        open={closeConfirmTarget !== null}
        onOpenChange={(next) => {
          if (!next && !closingKey) setCloseConfirmTarget(null);
        }}
        title="删除浏览器空间"
        width={440}
        overlayClassName="bhub-sub-overlay"
        className="bhub-sub-dialog"
      >
        <div className="bhub-confirm-body">
          {closeConfirmTarget
            ? `确认删除「${closeConfirmTarget.space.name}」？（将移除该空间并关闭其全部 ${closeConfirmTarget.space.pages.length} 个页签${closeConfirmTarget.engineKind === "native" ? "" : "，正在运行的 AI 任务或未保存页面将被结束"}）`
            : ""}
        </div>
        <div className="bhub-form-actions">
          <PocketButton
            variant="ghost"
            disabled={closingKey !== null}
            onClick={() => setCloseConfirmTarget(null)}
          >
            取消
          </PocketButton>
          <PocketButton
            variant="danger"
            disabled={closingKey !== null || !closeConfirmTarget}
            onClick={() => {
              if (closeConfirmTarget) void handleCloseSpace(closeConfirmTarget);
            }}
          >
            <Trash2 size={13} />
            <span>{closingKey !== null ? "正在删除…" : "确认删除"}</span>
          </PocketButton>
        </div>
      </PocketModal>
      <BrowserHistoryPopover
        open={historyPos !== null}
        anchorPos={historyPos}
        historyState={historyState}
        onNavigate={(url) => {
          if (historyNavigatingRef.current || !historyPos) return;
          historyNavigatingRef.current = true;
          setHistoryPos(null);
          try {
            const created = createUserBrowserSpace(shortHostFromUrl(url), url);
            if (shellStore.get().workbenchMode === "assistant") {
              openAssistantInlineBrowser({
                kind: "native-browser",
                browserSpaceId: created.id,
                webId: created.activeTabId,
                url,
                title: created.name,
                fromPip: false,
              });
            } else {
              openNativeBrowserSpaceTab(created.id, url, created.name, {
                webId: created.activeTabId,
                spaceKey: selectedSpace,
              });
            }
            closeBrowserHub("explicit");
          } finally {
            historyNavigatingRef.current = false;
          }
        }}
        onRemoveEntry={removeSharedBrowserHistory}
        onUndoRemove={undoRemoveSharedBrowserHistory}
        onClearRange={clearSharedBrowserHistory}
        onClose={() => setHistoryPos(null)}
      />
    </div>
  );

  // In Node SSR unit tests (no DOM for Radix Portal), render the dialog surface directly.
  if (typeof document === "undefined") {
    return (
      <div
        className="pk-dialog bhub-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局浏览器空间"
        style={{ maxWidth: modalWidth }}
      >
        {hubContent}
      </div>
    );
  }

  return (
    <PocketModal
      open
      onOpenChange={(next) => {
        if (!next && !subModalOpenRef.current) closeBrowserHub("dismiss");
      }}
      title="全局浏览器空间"
      subtitle="查看、分屏和创建浏览器空间"
      hideHeader
      width={modalWidth}
      className="bhub-dialog"
      overlayClassName="bhub-overlay"
    >
      {hubContent}
    </PocketModal>
  );
}

const SpacePreviewCard = memo(function SpacePreviewCard(props: BrowserHubCardProps) {
  const { index, entry } = props;
  const { space } = entry;
  const [, setImgFailed] = useState(false);
  return (
    <BrowserHubCard
      {...props}
      indexBadge={<span className="bhub-space-idx mono" title={`浏览器空间 #${index + 1}`}>{index + 1}</span>}
      renderPreviewImg={({ imgSrc, isLiveFrame, alt, onFailed }) => (
        <img
          className="bhub-preview-img"
          src={imgSrc}
          alt={alt}
          draggable={false}
          onError={() => { setImgFailed(true); onFailed(); }}
          onLoad={(e) => {
            if (isLiveFrame || typeof document === "undefined") return;
            const srcKey = space.previewDataUrl || "";
            const cached = srcKey ? getCachedPreviewQuality(srcKey) : null;
            if (cached) { if (!cached.valid) { setImgFailed(true); onFailed(); } return; }
            const img = e.currentTarget;
            const nw = img.naturalWidth || img.width || 0;
            const nh = img.naturalHeight || img.height || 0;
            if (nw > 0 && nh > 0 && !isValidPreviewDimensions(nw, nh)) {
              const bad = { valid: false, width: nw, height: nh, maxChannelStd: 0, dominantRatio: 1, reason: "invalid_dimensions" as const };
              if (srcKey) setCachedPreviewQuality(srcKey, bad);
              trackBrowserThumbQuality({ spaceId: space.id, ...bad, accepted: false });
              setImgFailed(true); onFailed(); return;
            }
            try {
              const canvas = document.createElement("canvas");
              canvas.width = 32; canvas.height = 20;
              const ctx = canvas.getContext("2d");
              if (!ctx) return;
              ctx.drawImage(img, 0, 0, 32, 20);
              const { data } = ctx.getImageData(0, 0, 32, 20);
              const q = analyzePreviewPixels(data, 32, 20);
              const rec = { valid: q.valid, width: nw || 32, height: nh || 20, maxChannelStd: q.maxChannelStd, dominantRatio: q.dominantRatio, ...(q.reason ? { reason: q.reason } : {}) };
              if (srcKey) setCachedPreviewQuality(srcKey, rec);
              trackBrowserThumbQuality({ spaceId: space.id, ...rec, accepted: q.valid });
              if (!q.valid) { setImgFailed(true); onFailed(); }
            } catch { /* ignore cross-origin canvas */ }
          }}
        />
      )}
    />
  );
});
