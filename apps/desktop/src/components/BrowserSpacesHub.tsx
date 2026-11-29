import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Columns2,
  Globe,
  Laptop,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { BrowserSpaceOwnership, BrowserSpaceSummary, PortalItem } from "@herdr-pocket/protocol";
import { setConfig, useClientConfig } from "../lib/config";
import { useLocalHostDeviceId } from "../lib/fonts";
import { portalStore } from "../lib/portalClient";
import { rpcCall } from "../lib/relay";
import { createStore, liveStore } from "../lib/store";
import { closeBrowserHub, openAiBrowserTab, shellStore, showPanel } from "../shell/shellStore";
import {
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  overlayStore,
  useToast,
} from "./PocketUI";
import "../styles/browser-hub.css";

export type HubFilter = "all" | "handoff" | "working" | "user";

export interface HubSpaceEntry {
  hostId: string;
  hostName: string;
  isLocalHost: boolean;
  space: BrowserSpaceSummary;
}

export interface BrowserHubCacheState {
  spacesByHost: Record<string, BrowserSpaceSummary[]>;
  enabledByHost: Record<string, boolean>;
  updatedAt: number;
}

export const browserHubCacheStore = createStore<BrowserHubCacheState>({
  spacesByHost: {},
  enabledByHost: {},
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

/** Counts unique AI Browser spaces currently in `agentHandoff` from live portals and a pre-selected handoff key. */
export function countBrowserHandoffFromKey(
  portalItems: Record<string, PortalItem>,
  hubHandoffKey: string,
): number {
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
  let count = 0;
  for (const own of resolvedOwnership.values()) {
    if (own === "agentHandoff") count += 1;
  }
  return count;
}

/** Counts unique AI Browser spaces currently in `agentHandoff` across live portals and cached Hub polls. */
export function countBrowserHandoffSpaces(
  portalItems: Record<string, PortalItem>,
  cache: BrowserHubCacheState,
): number {
  return countBrowserHandoffFromKey(portalItems, selectBrowserHandoffKey(cache));
}

const pollInFlightByKey = new Map<string, Promise<void>>();

/** Drops cached base64 preview images while preserving lightweight space summaries for badges. */
export function releaseBrowserHubPreviews(): void {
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
  const inflightKey = `${includePreviews ? "1" : "0"}:${[...hostIds].sort().join(",")}`;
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
    browserHubCacheStore.set((prev) => {
      const spacesByHost = { ...prev.spacesByHost };
      const enabledByHost = { ...prev.enabledByHost };
      for (const r of results) {
        if (!r.ok) continue;
        enabledByHost[r.hostId] = r.enabled;
        if (!includePreviews) {
          const prevPreviewById = new Map(
            (prev.spacesByHost[r.hostId] ?? [])
              .filter((sp) => Boolean(sp.previewDataUrl))
              .map((sp) => [sp.id, sp.previewDataUrl!] as const),
          );
          spacesByHost[r.hostId] = r.spaces.map((sp) => {
            if (sp.previewDataUrl) return sp;
            const cached = prevPreviewById.get(sp.id);
            return cached ? { ...sp, previewDataUrl: cached } : sp;
          });
        } else {
          spacesByHost[r.hostId] = r.spaces;
        }
      }
      return {
        spacesByHost,
        enabledByHost,
        updatedAt: Date.now(),
      };
    });
  })().finally(() => {
    if (pollInFlightByKey.get(inflightKey) === run) {
      pollInFlightByKey.delete(inflightKey);
    }
  });
  pollInFlightByKey.set(inflightKey, run);
  return run;
}

function shortHostFromUrl(rawUrl?: string): string {
  if (!rawUrl || rawUrl === "about:blank") return "about:blank";
  try {
    const u = new URL(rawUrl);
    return u.host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function normalizeUrlInput(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback || "about:blank";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  if (trimmed.includes(".") && !trimmed.includes(" ")) return `https://${trimmed}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}

const SpacePreviewCard = memo(function SpacePreviewCard({
  entry,
  multiHost,
  closing,
  onOpen,
  onSplitOpen,
  onCloseSpace,
}: {
  entry: HubSpaceEntry;
  multiHost: boolean;
  closing: boolean;
  onOpen: (entry: HubSpaceEntry) => void;
  onSplitOpen: (entry: HubSpaceEntry) => void;
  onCloseSpace: (entry: HubSpaceEntry) => void;
}) {
  const { space, hostName } = entry;
  const portalId = space.portalId || `ptl-aib-${space.id}`;
  // Subscribe only to this card's own screencast frame so live frames never re-render the Hub or sibling cards.
  const frame = portalStore.use((s) => s.framesById[portalId]);
  const liveFrameSrc = frame?.data ? `data:${frame.mime || "image/jpeg"};base64,${frame.data}` : null;
  const [imgFailed, setImgFailed] = useState(false);
  const activePage = space.pages.find((p) => p.active) ?? space.pages[0];
  const imgSrc = !imgFailed
    ? liveFrameSrc || (space.previewDataUrl && space.previewDataUrl.startsWith("data:image/") ? space.previewDataUrl : null)
    : null;

  useEffect(() => {
    setImgFailed(false);
  }, [liveFrameSrc, space.previewDataUrl]);

  const isHandoff = space.ownership === "agentHandoff";
  const isWorking = space.ownership === "agentWorking";
  const isUserTakenOverAi = space.ownership === "user" && space.kind === "ai";
  const profileLabel = space.profileLabel || "Pocket 持久";
  const isEphemeral = Boolean(
    space.profileId?.startsWith("ephemeral") || profileLabel.includes("临时") || profileLabel.includes("无痕"),
  );
  const domain = shortHostFromUrl(activePage?.url);
  const pageTitle = activePage?.title || space.name || "空白标签页";

  return (
    <article
      className={`bhub-card${isHandoff ? " is-handoff" : ""}`}
      data-testid={`browser-space-card-${space.id}`}
    >
      <button
        type="button"
        className="bhub-card-main"
        onClick={() => onOpen(entry)}
      >
        <div className="bhub-preview">
          {imgSrc ? (
            <img
              className="bhub-preview-img"
              src={imgSrc}
              alt={space.name}
              draggable={false}
              onError={() => setImgFailed(true)}
            />
          ) : (
            <div className="bhub-preview-fallback">
              <div className="bhub-preview-chrome">
                <span className="bhub-preview-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span className="bhub-preview-domain mono truncate">{domain}</span>
              </div>
              <div className="bhub-preview-body">
                <div className="bhub-preview-page-title">{pageTitle}</div>
                {activePage?.url && activePage.url !== "about:blank" ? (
                  <div className="bhub-preview-url mono truncate">{activePage.url}</div>
                ) : null}
                {space.handoffReason || space.statusText ? (
                  <div className="bhub-preview-status-note truncate">
                    {space.handoffReason || space.statusText}
                  </div>
                ) : null}
              </div>
            </div>
          )}

          {multiHost ? (
            <span className="bhub-host-tag" title={hostName}>
              <Laptop size={10} />
              <span className="truncate">{hostName}</span>
            </span>
          ) : null}

          {space.pages.length > 1 ? (
            <span className="bhub-pages-chip mono">{space.pages.length} 页</span>
          ) : null}
        </div>

        <div className="bhub-card-foot">
          <div className="bhub-card-foot-left">
            {isHandoff ? (
              <span className="bhub-state-pill is-handoff">需要你处理</span>
            ) : isWorking ? (
              <span className="bhub-state-pill is-working">AI 运行中</span>
            ) : isUserTakenOverAi ? (
              <span className="bhub-state-pill is-user">已接管</span>
            ) : null}
            <span className="bhub-card-name truncate" title={space.name}>
              {space.name}
            </span>
          </div>
          <div className="bhub-card-foot-right">
            <span className={`bhub-profile-tag mono${isEphemeral ? " is-ephemeral" : ""}`}>
              {profileLabel}
            </span>
          </div>
        </div>
      </button>

      <div className="bhub-card-actions">
        <button
          type="button"
          className="bhub-quick-btn"
          title="在当前工作区右侧分屏打开"
          onClick={() => onSplitOpen(entry)}
        >
          <Columns2 size={12} />
          <span>分屏打开</span>
        </button>
        <button
          type="button"
          className="bhub-quick-btn is-danger"
          aria-label={`关闭空间 ${space.name}`}
          title="关闭空间"
          disabled={closing}
          onClick={() => onCloseSpace(entry)}
        >
          <Trash2 size={12} />
        </button>
      </div>
    </article>
  );
});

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
  const panel = shellStore.use((s) => s.panel);
  const homePage = useClientConfig().browser.homePage;
  const cache = browserHubCacheStore.use((s) => s);
  const portalItems = portalStore.use((s) => s.itemsById);

  const [filter, setFilter] = useState<HubFilter>("all");
  const [hostFilter, setHostFilter] = useState<string>("__all__");
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [enablingEngine, setEnablingEngine] = useState(false);
  const [closingKey, setClosingKey] = useState<string | null>(null);

  // Create new space modal & close confirmation modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [closeConfirmTarget, setCloseConfirmTarget] = useState<HubSpaceEntry | null>(null);
  const [createName, setCreateName] = useState("");
  const [createUrl, setCreateUrl] = useState("");
  const [createHostId, setCreateHostId] = useState("");
  const [createProfileMode, setCreateProfileMode] = useState<"persistent" | "ephemeral">("persistent");
  const [creating, setCreating] = useState(false);

  const subModalOpenRef = useRef(false);
  subModalOpenRef.current = createOpen || closeConfirmTarget !== null;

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

  // Keep native WebViews hidden while Hub is open + close on Escape (unless a child modal is open).
  useEffect(() => {
    overlayStore.set((p) => ({ open: p.open + 1 }));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !subModalOpenRef.current) {
        e.preventDefault();
        closeBrowserHub();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, []);

  const doRefresh = useCallback(
    async (silent = false) => {
      if (previewSpaces) return;
      const ids = onlineHostIdsKey ? onlineHostIdsKey.split(",") : [];
      if (!ids.length) return;
      if (!silent) setRefreshing(true);
      try {
        await pollBrowserHubHosts(ids, { includePreviews: true });
      } finally {
        if (!silent) setRefreshing(false);
      }
    },
    [onlineHostIdsKey, previewSpaces],
  );

  useEffect(() => {
    if (previewSpaces) return;
    void doRefresh(false);
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && (document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus()))) {
        return;
      }
      void doRefresh(true);
    }, 15_000);
    const onVisible = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        void doRefresh(true);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      window.clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisible);
      }
      // Free heavy base64 preview strings once the Hub closes; keep lightweight space metadata for badges.
      releaseBrowserHubPreviews();
    };
  }, [doRefresh, previewSpaces]);

  const allEntries = useMemo<HubSpaceEntry[]>(() => {
    if (previewSpaces) return previewSpaces;
    const out: HubSpaceEntry[] = [];
    for (const host of onlineHosts) {
      const list = cache.spacesByHost[host.id] ?? [];
      for (const rawSpace of list) {
        const portalId = rawSpace.portalId || `ptl-aib-${rawSpace.id}`;
        const livePortal = portalItems[portalId];
        const merged: BrowserSpaceSummary = livePortal
          ? {
              ...rawSpace,
              ownership: livePortal.aiBrowserOwnership ?? rawSpace.ownership,
              statusText: livePortal.aiBrowserStatusText ?? rawSpace.statusText,
              activePage: livePortal.aiBrowserPageLabel ?? rawSpace.activePage,
              networkCount: livePortal.aiBrowserNetworkCount ?? rawSpace.networkCount,
            }
          : rawSpace;
        out.push({
          hostId: host.id,
          hostName: host.name,
          isLocalHost: Boolean(localHostId && host.id === localHostId),
          space: merged,
        });
      }
    }
    // Sort attention-needed spaces first, then AI working, then recent updates.
    const rank = (own: BrowserSpaceOwnership) =>
      own === "agentHandoff" ? 0 : own === "agentWorking" ? 1 : 2;
    return out.sort(
      (a, b) =>
        rank(a.space.ownership) - rank(b.space.ownership) ||
        (b.space.updatedAt ?? 0) - (a.space.updatedAt ?? 0),
    );
  }, [cache.spacesByHost, localHostId, onlineHosts, portalItems, previewSpaces]);

  const disabledHosts = useMemo(() => {
    if (disabledHostNames) return disabledHostNames;
    return onlineHosts
      .filter((h) => cache.enabledByHost[h.id] === false)
      .map((h) => h.name);
  }, [cache.enabledByHost, disabledHostNames, onlineHosts]);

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
      if (filter === "handoff" && entry.space.ownership !== "agentHandoff") return false;
      if (filter === "working" && entry.space.ownership !== "agentWorking") return false;
      if (filter === "user" && entry.space.ownership !== "user") return false;
      if (!q) return true;
      if (entry.space.name.toLowerCase().includes(q)) return true;
      if ((entry.space.profileLabel ?? "").toLowerCase().includes(q)) return true;
      if (entry.hostName.toLowerCase().includes(q)) return true;
      return entry.space.pages.some(
        (p) => p.title.toLowerCase().includes(q) || p.url.toLowerCase().includes(q),
      );
    });
  }, [allEntries, filter, hostFilter, query]);

  const defaultCreateHostId = useMemo(() => {
    const spaceHost = selectedSpace?.includes("\u0000") ? selectedSpace.split("\u0000")[0] : "";
    if (hostFilter !== "__all__" && onlineHosts.some((h) => h.id === hostFilter)) return hostFilter;
    if (spaceHost && onlineHosts.some((h) => h.id === spaceHost)) return spaceHost;
    if (localHostId && onlineHosts.some((h) => h.id === localHostId)) return localHostId;
    return onlineHosts[0]?.id ?? "";
  }, [hostFilter, localHostId, onlineHosts, selectedSpace]);

  const openCreateModal = () => {
    if (!onlineHosts.length && !previewSpaces) {
      toast("请先连接至少一台在线电脑或进入演示模式", true);
      return;
    }
    setCreateName("");
    setCreateUrl(homePage && homePage !== "about:blank" ? homePage : "");
    setCreateHostId(defaultCreateHostId);
    setCreateProfileMode("persistent");
    setCreateOpen(true);
  };

  const handleOpenSpace = useCallback(
    (entry: HubSpaceEntry, splitBesideActive = false) => {
      openAiBrowserTab(entry.hostId, entry.space.id, entry.space.name, {
        portalId: entry.space.portalId,
        spaceKey: selectedSpace,
        ...(splitBesideActive ? { splitBesideActive: true } : {}),
      });
      closeBrowserHub();
    },
    [selectedSpace],
  );
  const handleOpenSpaceDefault = useCallback((entry: HubSpaceEntry) => handleOpenSpace(entry, false), [handleOpenSpace]);
  const handleOpenSpaceSplit = useCallback((entry: HubSpaceEntry) => handleOpenSpace(entry, true), [handleOpenSpace]);
  const handleRequestCloseSpace = useCallback((entry: HubSpaceEntry) => setCloseConfirmTarget(entry), []);

  const handleCloseSpace = async (entry: HubSpaceEntry) => {
    const key = `${entry.hostId}:${entry.space.id}`;
    setClosingKey(key);
    try {
      await rpcCall(
        entry.hostId,
        "browser.act",
        {
          op: "finish",
          actor: "user",
          spaceId: entry.space.id,
          keep: [],
        },
        12_000,
      );
      setCloseConfirmTarget(null);
      toast(`已关闭浏览器空间「${entry.space.name}」`);
      await doRefresh(true);
    } catch (err) {
      toast((err as Error)?.message || "关闭浏览器空间失败", true);
    } finally {
      setClosingKey(null);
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

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetHost = createHostId || defaultCreateHostId;
    if (!targetHost) {
      toast("请选择一台在线电脑", true);
      return;
    }
    const label = createName.trim() || "新建浏览器空间";
    const url = normalizeUrlInput(createUrl, homePage || "about:blank");
    setCreating(true);
    try {
      const res = await rpcCall(
        targetHost,
        "browser.act",
        {
          op: "open",
          explicitCreate: true,
          actor: "user",
          label,
          url,
          profileMode: createProfileMode,
        },
        20_000,
      );
      setCreateOpen(false);
      void doRefresh(true);
      openAiBrowserTab(targetHost, res.spaceId, label, {
        portalId: res.portalId,
        spaceKey: selectedSpace,
      });
      closeBrowserHub();
      toast(`已创建浏览器空间「${label}」`);
    } catch (err) {
      toast((err as Error)?.message || "创建浏览器空间失败", true);
    } finally {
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

  const createHostOptions = useMemo(
    () =>
      onlineHosts.map((h) => ({
        value: h.id,
        label: h.id === localHostId ? `${h.name} (本机)` : h.name,
      })),
    [localHostId, onlineHosts],
  );

  const multiHost = onlineHosts.length > 1 || new Set(allEntries.map((e) => e.hostId)).size > 1;

  return (
    <div
      className="bhub-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全局浏览器空间"
      data-testid="browser-spaces-hub"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) closeBrowserHub();
      }}
    >
      <div className="bhub-canvas">
        <header className="bhub-header">
          <div className="bhub-header-left">
            <div className="bhub-title-group">
              <span className="bhub-globe-badge" aria-hidden="true">
                <Globe size={16} />
              </span>
              <h2 className="bhub-title">{allEntries.length} 个浏览器空间</h2>
            </div>

            <div className="bhub-filter-seg" role="tablist" aria-label="按空间状态筛选">
              {(
                [
                  { id: "all", label: "全部", count: 0 },
                  { id: "handoff", label: "需要处理", count: handoffCount },
                  { id: "working", label: "AI 运行中", count: workingCount },
                  { id: "user", label: "自由浏览", count: 0 },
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
                  {item.count > 0 ? <span className="bhub-filter-count mono">{item.count}</span> : null}
                </button>
              ))}
            </div>
          </div>

          <div className="bhub-header-right">
            {onlineHosts.length > 0 ? (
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

            <div className="bhub-search-wrap">
              <span className="bhub-search-icon" aria-hidden="true">
                <Search size={13} />
              </span>
              <PocketInput
                className="bhub-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索空间、标题或网址…"
                aria-label="搜索浏览器空间"
              />
            </div>

            {handoffCount > 0 ? (
              <PocketButton
                size="sm"
                variant={filter === "handoff" ? "primary" : "soft"}
                className="bhub-toolbar-btn bhub-attn-btn"
                onClick={() => setFilter((f) => (f === "handoff" ? "all" : "handoff"))}
              >
                <span className="bhub-attn-dot" aria-hidden="true" />
                <span>{handoffCount} 待处理</span>
              </PocketButton>
            ) : null}

            <PocketButton
              size="sm"
              variant="ghost"
              className="bhub-toolbar-btn"
              title="打开或关闭右侧轻量网页栏"
              onClick={() => {
                closeBrowserHub();
                showPanel(panel === "browser" ? null : "browser");
              }}
            >
              <PanelRight size={13} />
              <span>侧栏网页</span>
            </PocketButton>

            <span className="bhub-toolbar-sep" aria-hidden="true" />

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
              onClick={() => closeBrowserHub()}
            >
              <X size={15} />
            </PocketIconButton>
          </div>
        </header>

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
                  开启后可在任意工作区并行打开多个持久化或隔离浏览器空间，并实时观看与接管 AI 浏览任务。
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

        <div className="bhub-scroll">
          {filteredEntries.length === 0 && allEntries.length > 0 ? (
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
                清除筛选
              </PocketButton>
            </div>
          ) : null}

          <div className="bhub-grid">
            {filteredEntries.map((entry) => {
              const entryKey = `${entry.hostId}:${entry.space.id}`;
              return (
                <SpacePreviewCard
                  key={entryKey}
                  entry={entry}
                  multiHost={multiHost}
                  closing={closingKey === entryKey}
                  onOpen={handleOpenSpaceDefault}
                  onSplitOpen={handleOpenSpaceSplit}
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
              <div className="bhub-new-preview">
                <span className="bhub-new-plus" aria-hidden="true">
                  <Plus size={20} strokeWidth={2.2} />
                </span>
                <span className="bhub-new-label">新建浏览器空间</span>
              </div>
            </button>
          </div>
        </div>
      </div>

      <PocketModal
        open={createOpen}
        onOpenChange={(next) => {
          if (!creating) setCreateOpen(next);
        }}
        title="新建浏览器空间"
        subtitle="创建一个独立的跨平台浏览器空间，并立即加入当前工作区标签栏。"
        width={460}
      >
        <form className="bhub-form" onSubmit={(e) => void handleCreateSubmit(e)}>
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

          <div className="bhub-form-row">
            <div className="bhub-field">
              <span className="bhub-field-label">运行电脑</span>
              <PocketSelect
                value={createHostId || defaultCreateHostId}
                onValueChange={setCreateHostId}
                options={createHostOptions.length ? createHostOptions : [{ value: "", label: "暂无在线电脑" }]}
                disabled={createHostOptions.length === 0}
                ariaLabel="选择目标电脑"
              />
            </div>

            <div className="bhub-field">
              <span className="bhub-field-label">Profile 隔离模式</span>
              <PocketSelect
                value={createProfileMode}
                onValueChange={(v) => setCreateProfileMode(v === "ephemeral" ? "ephemeral" : "persistent")}
                options={[
                  { value: "persistent", label: "Pocket 持久（保留登录态）" },
                  { value: "ephemeral", label: "临时隔离（独立无痕上下文）" },
                ]}
                ariaLabel="选择 Profile 隔离模式"
              />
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
        title="关闭浏览器空间"
        width={440}
      >
        <div className="bhub-confirm-body">
          {closeConfirmTarget
            ? `确认关闭「${closeConfirmTarget.space.name}」？（将关闭该空间下全部 ${closeConfirmTarget.space.pages.length} 个页签，正在运行的 AI 任务或未保存页面将被结束）`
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
            <span>{closingKey !== null ? "正在关闭…" : "确认关闭"}</span>
          </PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}
