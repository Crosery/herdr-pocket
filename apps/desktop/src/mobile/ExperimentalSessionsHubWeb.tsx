/**
 * Sessions Hub for H5 / HarmonyOS.
 * Mirrors Native B2 `ExperimentalSessionsHub.tsx`:
 * - Clean single-row topbar: interactive `全部会话 ⌄` scope trigger (no persistent stats row or horizontal chip walls),
 *   tap-to-reveal search (with scroll-offset restoration on exit), space/recent grouping toggle, and `+` new session.
 * - Real collapsible Scope & Collaboration panel directly under topbar (hidden + inert when collapsed so it consumes
 *   0px and is non-focusable; expands with keyboard roving & Escape/close return to switch hosts, open remote desktop,
 *   or jump directly into project bots & multi-bot rooms).
 * - Preserves user-selected Agent tool badge theme (`VendorAvatar` with `dark` parity) + light corner status badge,
 *   title-first rows, cross-host attribution on pending items, and 1.6× font-scale yield.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowUp, Check, ChevronDown, ChevronRight, Clock, Folder, Laptop, Monitor, Plus, Search, Settings, X } from "lucide-react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { VendorAvatar } from "../components/MascotAndVendor";
import { EmptyState, PocketBadge, PocketButton, PocketIconButton, PocketInput, fs, useToast } from "../components/PocketUI";
import { StatusIndicatorGlyph, type StatusIndicatorKind } from "../components/StatusIndicator";
import { sessionPreview } from "@herdr-pocket/protocol";
import { reviewWebSchedule, useWebSessionInbox } from "./useWebSessionInbox";
import {
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  botCollaborationStore,
  loadBotRooms,
  loadNeedsYouSnapshot,
  setWebActiveBotRoomId,
} from "../lib/botCollaborationClient";
import { openPortalSurface } from "../lib/portalClient";
import { loadProjectBotOverview, openProjectBotDrawer, projectBotStore } from "../lib/projectBotClient";
import { agentSpace, agentTitle, allAgents, liveStore, relTime, settingsStore, updateSettings } from "../lib/store";
import { canUseChatUi } from "../shell/agentInfo";
import { SpaceTileIcon } from "../shell/spaceIcon";
import { CreateAgentModal } from "../views/AgentsView";
import { MobileQuickSessionStrip } from "./MobileQuickSessionStrip";
import { MobileProjectPickerModal } from "./MobileProjectPickerModal";
import { MobileQuotaQuickSwitchSheetWeb, MobileQuotaStatusDotWeb } from "./MobileQuotaQuickSwitchWeb";
import { MOBILE_SEARCH_PLACEHOLDER, MobileSmartSearchPanel } from "./MobileSmartSearchPanel";
import {
  QUEUE_PILL_HIDE_HYSTERESIS_PX,
  QUEUE_PILL_SHOW_HYSTERESIS_PX,
  computeQueuePillCompensatedScrollTop,
  evaluateQueuePillVisibility,
} from "./mobileScrollHysteresis";
import {
  buildWebSessionRowMeta,
  partitionWebSessions,
  resolveWebSessionStatusKey,
  type WebSessionRowMeta,
  type WebSessionSemanticStatus,
} from "./experimentalSessionsTriage";
import {
  buildProjectDirectory,
  formatMobileProjectLabel,
  matchesMobileProjectSelection,
  readWebAgentErrorMeta,
} from "./mobileSessionFilters";
import { usePersistedMobileLocator } from "./usePersistedMobileLocator";
import { applyH5ScopePanelBudget, nextPastQueueState } from "./h5ScopePanelLayout";

export {
  QUEUE_PILL_HIDE_HYSTERESIS_PX,
  QUEUE_PILL_SHOW_HYSTERESIS_PX,
  computeQueuePillCompensatedScrollTop,
  evaluateQueuePillVisibility,
  buildWebSessionRowMeta,
  partitionWebSessions,
  resolveWebSessionStatusKey,
  type WebSessionRowMeta,
  type WebSessionSemanticStatus,
};
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
const recentTs = (a: Agent) => a.statusSince ?? a.updatedAt;

export function ExperimentalSessionsHubWeb({
  onSelectAgent,
  onOpenDevices,
  onOpenAssistant,
  onOpenSettings,
}: {
  onSelectAgent: (key: string, tab?: "chat" | "term") => void;
  onOpenDevices: () => void;
  onOpenAssistant?: () => void;
  onOpenSettings?: () => void;
}) {
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const showShells = settingsStore.use((s) => s.showShells);
  const hostFilterSaved = settingsStore.use((s) => s.hostFilter);
  const foldedGroups = settingsStore.use((s) => s.foldedGroups);
  const defaultAgentMode = settingsStore.use((s) => s.defaultAgentMode ?? "chat");
  const dark = settingsStore.use((s) => s.theme) === "dark";
  const projectOverview = projectBotStore.use((s) => s.overview);
  const toast = useToast();
  const queueRef = useRef<HTMLDivElement>(null);
  const rooms = botCollaborationStore.use((s) => s.rooms);

  const hubRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const queuePillWrapRef = useRef<HTMLDivElement>(null);
  const lastQueuePillHeightRef = useRef(0);
  const prevRenderedQueuePillRef = useRef(false);
  const scopeTriggerRef = useRef<HTMLButtonElement>(null);
  const scopePanelRef = useRef<HTMLDivElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const lastScrollYRef = useRef(0);
  const prevQueryActiveRef = useRef(false);
  const prevSearchingRef = useRef(false);

  const [groupBySpace, setGroupBySpace] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [showQueuePill, setShowQueuePill] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [quotasOpen, setQuotasOpen] = useState(false);

  useEffect(() => {
    void loadProjectBotOverview();
    void loadNeedsYouSnapshot();
    void loadBotRooms();
  }, []);

  const hosts = useMemo(() => {
    const list: Device[] = Object.values(devices).filter((d) => d.kind === "host");
    for (const id of Object.keys(agentsMap)) {
      if (!devices[id]) list.push({ id, name: id, kind: "host", online: false, createdAt: 0, lastSeenAt: 0 });
    }
    return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [agentsMap, devices]);

  const onlineHostsCount = hosts.filter((h) => h.online).length;
  const hostFilter = hostFilterSaved && hosts.some((h) => h.id === hostFilterSaved) ? hostFilterSaved : null;
  const activeHost = hostFilter ? hosts.find((h) => h.id === hostFilter) ?? null : null;
  const scopeOnline = activeHost ? activeHost.online : onlineHostsCount > 0;

  const all = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell), [agentsMap, showShells]);
  const hostCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const a of all) out[a.deviceId] = (out[a.deviceId] ?? 0) + 1;
    return out;
  }, [all]);
  const hostScoped = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const projectDirectory = useMemo(() => buildProjectDirectory(hostScoped, devices), [hostScoped, devices]);
  const { projectSelection, activeProject, selectProject } = usePersistedMobileLocator({
    projects: projectDirectory,
    hasLoadedSnapshot: hostScoped.length > 0,
  });
  const activeSpace = activeProject?.space ?? null;
  const activeProjectLabel = formatMobileProjectLabel(activeProject);
  const scoped = useMemo(
    () =>
      hostScoped.filter((a) =>
        matchesMobileProjectSelection(
          a,
          activeProject ? { space: activeProject.space, deviceId: activeProject.deviceId } : null,
        ),
      ),
    [hostScoped, activeProject],
  );
  const scopeTitle = activeProjectLabel
    ? activeHost && !activeProject?.duplicateAcrossDevices
      ? `${activeHost.name} · ${activeProjectLabel}`
      : activeProjectLabel
    : activeHost
      ? activeHost.name
      : "全部会话";
  const scopeAriaLabel = activeHost ? `${activeHost.name}，切换电脑` : "全部电脑，切换电脑";
  const triage = useMemo(() => partitionWebSessions(scoped, devices), [scoped, devices]);

  const { extras: extraNeedsYou, count: totalNeedsYou } = useWebSessionInbox();
  const visibleExtraNeedsYou = useMemo(() => {
    if (!activeProject) return extraNeedsYou;
    const scopedKeys = new Set(scoped.map((a) => a.key));
    return extraNeedsYou.filter((item) => {
      if (item.agentKey) return scopedKeys.has(item.agentKey);
      if (item.spaceName) {
        return item.spaceName === activeProject.space && (!item.deviceId || item.deviceId === activeProject.deviceId);
      }
      return false;
    });
  }, [activeProject, extraNeedsYou, scoped]);
  const visibleNeedsYouRows = triage.needsYou.length + visibleExtraNeedsYou.length;
  const visibleNeedsYouCount = activeProject
    ? visibleNeedsYouRows
    : visibleNeedsYouRows > 0
      ? Math.max(visibleNeedsYouRows, totalNeedsYou)
      : 0;
  const botEntries = projectOverview?.projects ?? [];
  const multiHost = !hostFilter && hosts.length > 1;

  const spaceGroups = useMemo(() => {
    if (!groupBySpace) return [];
    const map = new Map<string, { id: string; hostId: string; space: string; list: Agent[] }>();
    for (const a of triage.rest) {
      const sp = agentSpace(a) ?? "";
      const id = `space:${a.deviceId}:${sp || "__none__"}`;
      const cur = map.get(id);
      if (cur) cur.list.push(a);
      else map.set(id, { id, hostId: a.deviceId, space: sp, list: [a] });
    }
    return [...map.values()].sort((a, b) => Number(Boolean(b.space)) - Number(Boolean(a.space)) || recentTs(b.list[0]!) - recentTs(a.list[0]!));
  }, [groupBySpace, triage.rest]);

  const toggleFold = useCallback((id: string) => {
    const next = foldedGroups.includes(id) ? foldedGroups.filter((x) => x !== id) : [...foldedGroups, id];
    updateSettings({ foldedGroups: next });
  }, [foldedGroups]);

  const openAgent = useCallback((agent: Agent) => {
    const preferred = !canUseChatUi(agent) ? "term" : defaultAgentMode;
    onSelectAgent(agent.key, preferred);
  }, [defaultAgentMode, onSelectAgent]);

  const closeScopePanel = useCallback((restoreFocus = false) => {
    setScopeOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => scopeTriggerRef.current?.focus());
    }
  }, []);

  const handleScopePanelKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeScopePanel(true);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const panel = scopePanelRef.current;
    if (!panel) return;
    const focusables = [...panel.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
    if (focusables.length === 0) return;
    const idx = focusables.indexOf(document.activeElement as HTMLButtonElement);
    e.preventDefault();
    const nextIdx = e.key === "ArrowDown"
      ? (idx + 1 + focusables.length) % focusables.length
      : (idx - 1 + focusables.length) % focusables.length;
    focusables[nextIdx]?.focus();
  }, [closeScopePanel]);

  const q = query.trim();
  const queuePillRendered = !q && showQueuePill && visibleNeedsYouCount > 0;

  // Synchronously compensate `.mp-scroll` scrollTop before paint when the in-flow queue pill
  // mounts/unmounts so visible anchor rows stay pinned at the exact same viewport Y (0px jump).
  useIsoLayoutEffect(() => {
    const prevRendered = prevRenderedQueuePillRef.current;
    prevRenderedQueuePillRef.current = queuePillRendered;
    const pillEl = queuePillWrapRef.current;
    const measuredH = pillEl ? pillEl.offsetHeight : 0;
    if (measuredH > 0) lastQueuePillHeightRef.current = measuredH;
    if (prevRendered === queuePillRendered) return;
    if (q || searching) return;
    const el = scrollRef.current;
    const deltaH = queuePillRendered ? measuredH : lastQueuePillHeightRef.current;
    if (!el || deltaH <= 0) return;
    const nextTop = computeQueuePillCompensatedScrollTop(prevRendered, queuePillRendered, el.scrollTop, deltaH);
    if (Math.abs(nextTop - el.scrollTop) > 0.5) {
      el.scrollTop = nextTop;
      lastScrollYRef.current = el.scrollTop;
    }
  }, [queuePillRendered, q, searching]);

  // Restore exact prior scroll anchor when exiting search (cancel/Escape/toggle) or clearing query back to the feed.
  useIsoLayoutEffect(() => {
    const queryActive = Boolean(q);
    const wasQueryActive = prevQueryActiveRef.current;
    const wasSearching = prevSearchingRef.current;
    prevQueryActiveRef.current = queryActive;
    prevSearchingRef.current = searching;
    const exitedQuery = wasQueryActive && !queryActive;
    const exitedSearch = wasSearching && !searching;
    if ((exitedQuery || exitedSearch) && lastScrollYRef.current > 0) {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = lastScrollYRef.current;
      setShowQueuePill((prev) => nextPastQueueState(el, queueRef.current, prev));
    }
  }, [q, searching]);

  const exitSearch = useCallback((restoreFocus = false) => {
    setQuery("");
    setSearching(false);
    if (restoreFocus && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => searchToggleRef.current?.focus());
    }
  }, []);

  const renderRow = (agent: Agent, inNeedsYouSection = false) => {
    const online = devices[agent.deviceId]?.online ?? false;
    const hostName = multiHost ? devices[agent.deviceId]?.name ?? agent.deviceId : null;
    const meta = buildWebSessionRowMeta(agent, { online, hostName, inNeedsYouSection });
    const isError = meta.statusKey === "error";
    const isBlocked = meta.statusKey === "blocked";
    const isWorking = meta.statusKey === "working";
    const badgeCls = !online
      ? ""
      : isError
        ? " is-error"
        : isBlocked
          ? " is-blocked"
          : isWorking
            ? " is-working"
            : meta.statusKey === "done"
              ? " is-done"
              : "";
    const errMeta = readWebAgentErrorMeta(agent);
    const glyphKind: StatusIndicatorKind = !online ? "offline" : isError ? "error" : isBlocked ? "blocked" : isWorking ? "working" : meta.statusKey === "done" ? "done" : "idle";
    return (
      <button
        key={agent.key}
        type="button"
        className="mp-v3-task-row"
        data-testid={`mp-exp-session-row-${agent.key}`}
        aria-label={meta.ariaLabel}
        onClick={() => openAgent(agent)}
      >
        <span className="mp-v3-avatar-wrap">
          <VendorAvatar harness={agent.harness} isShell={agent.isShell} dark={dark} size={36} />
          <span className={`mp-v3-status-badge${badgeCls}`} />
        </span>
        <span className="grow" style={{ minWidth: 0 }}>
          <span className="between" style={{ gap: 8 }}>
            <span className="mp-v3-task-title truncate">{sessionPreview(agentTitle(agent))}</span>
            <span className="row" style={{ gap: 6, flexShrink: 0, alignItems: "center" }}>
              {online && errMeta.subagentsFailed > 0 ? (
                <span className="v3-swarm-failed-chip" data-testid="mp-exp-row-swarm-failed" title={errMeta.warningNote || `${errMeta.subagentsFailed} 个子代理失败`}><svg width="9.5" height="9.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg><span className="mono num">{errMeta.subagentsFailed} 失败</span></span>
              ) : null}
              <span data-testid="mp-exp-row-status-glyph" style={{ display: "inline-flex", alignItems: "center" }}>
                <StatusIndicatorGlyph kind={glyphKind} size="sm" compact decorative />
              </span>
              <span className="mp-v3-task-time num">{relTime(recentTs(agent))}</span>
            </span>
          </span>
          {meta.semanticHead ? (
            <span className="mp-v3-task-sub is-semantic">
              <span
                className={`mp-v3-task-status-head${isError ? " is-error" : " is-blocked"}`}
                data-testid="mp-exp-row-status-head"
              >
                {meta.semanticHead}
              </span>
              {meta.statusTrailingOrigin ? (
                <span className="mp-v3-task-status-origin truncate" data-testid="mp-exp-row-status-origin">
                  {`· ${meta.statusTrailingOrigin}`}
                </span>
              ) : null}
            </span>
          ) : (
            <span className={`mp-v3-task-sub${isBlocked ? " is-blocked" : ""}`}>
              <span className="truncate">{meta.plainSub}</span>
            </span>
          )}
        </span>
      </button>
    );
  };

  const tailSectionLabel = hostFilter ? `其他会话 · ${triage.rest.length}` : `空闲与全部 · ${triage.rest.length}`;

  useIsoLayoutEffect(() => {
    const el = hubRef.current;
    if (!el) return;
    applyH5ScopePanelBudget(el);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { applyH5ScopePanelBudget(el); }) : null;
    ro?.observe(el);
    return () => { ro?.disconnect(); };
  }, []);

  return (
    <div ref={hubRef} className="mp-exp-hub" data-testid="experimental-sessions-hub-web">
      <div className="mp-exp-topbar">
        <button
          ref={scopeTriggerRef}
          type="button"
          className={`mp-exp-scope-trigger${scopeOpen ? " is-open" : ""}`}
          data-testid="mp-exp-scope-trigger"
          aria-expanded={scopeOpen}
          aria-controls="mp-exp-scope-panel"
          aria-label={scopeAriaLabel}
          onClick={() => setScopeOpen((v) => !v)}
        >
          <span className={`mp-exp-online-dot${scopeOnline ? " is-online" : ""}`} aria-hidden="true" />
          <span className="mp-exp-scope-title truncate">{scopeTitle}</span>
          <ChevronDown size={16} className="mp-exp-scope-chevron" aria-hidden="true" />
        </button>
        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          {/* Restoring focus on cancel must not put a tooltip over the queue action. */}
          <PocketIconButton
            ref={searchToggleRef}
            aria-label={searching ? "收起搜索" : "搜索会话"}
            active={searching || Boolean(q)}
            data-testid="mp-exp-search-toggle"
            onClick={() => {
              setScopeOpen(false);
              if (!searching) {
                lastScrollYRef.current = scrollRef.current?.scrollTop ?? lastScrollYRef.current;
                setSearching(true);
              } else {
                exitSearch(false);
              }
            }}
          >
            <Search size={16} />
          </PocketIconButton>
          <PocketIconButton
            aria-label={groupBySpace ? "按最近分组" : "按空间分组"}
            active={groupBySpace}
            onClick={() => { setScopeOpen(false); setGroupBySpace((v) => !v); }}
          >
            {groupBySpace ? <Folder size={16} /> : <Clock size={16} />}
          </PocketIconButton>
          <button
            type="button"
            data-tour="mp-agents-fab"
            className="mp-topbar-new-btn"
            aria-label="新建会话"
            onClick={() => { setScopeOpen(false); setCreateOpen(true); }}
          >
            <Plus size={16} />
          </button>
          <MobileQuotaStatusDotWeb testId="experimental-web-sessions-quota-dot" onOpen={() => setQuotasOpen(true)} />
          {onOpenSettings ? (
            <PocketIconButton tooltip="设置" data-testid="phone-sessions-settings" onClick={onOpenSettings}>
              <Settings size={19} />
            </PocketIconButton>
          ) : null}
        </div>
      </div>

      {/* Real collapsible Scope & Collaboration panel (0px + non-focusable when collapsed; real DOM + keyboard roving when expanded) */}
      <div
        ref={scopePanelRef}
        id="mp-exp-scope-panel"
        role="region"
        aria-label="切换电脑与协作入口"
        data-testid="mp-exp-scope-panel"
        className={`mp-exp-scope-panel${scopeOpen ? " is-open" : ""}`}
        hidden={!scopeOpen}
        inert={!scopeOpen}
        onKeyDown={handleScopePanelKeyDown}
      >
        <div className="mp-exp-scope-card">
          <div className="mp-exp-scope-head">
            <span className="mp-exp-scope-sec-label">选择电脑范围</span>
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="mp-exp-scope-close-btn"
              onClick={() => closeScopePanel(true)}
            >
              收起
            </PocketButton>
          </div>
          <div className="mp-exp-scope-list" role="group" aria-label="电脑范围">
            <button
              type="button"
              className={`mp-exp-scope-opt${!hostFilter ? " is-active" : ""}`}
              data-testid="mp-exp-scope-all"
              onClick={() => { updateSettings({ hostFilter: null }); closeScopePanel(true); }}
            >
              <span className={`mp-exp-online-dot${onlineHostsCount > 0 ? " is-online" : ""}`} aria-hidden="true" />
              <span className="grow truncate" style={{ fontWeight: 700 }}>全部电脑</span>
              <span className="num faint" style={{ fontSize: fs(12) }}>{all.length}</span>
              {!hostFilter ? <Check size={14} className="mp-exp-scope-check" aria-hidden="true" /> : null}
            </button>
            {hosts.map((h) => {
              const active = hostFilter === h.id;
              return (
                <div key={h.id} className={`mp-exp-scope-host-row${active ? " is-active" : ""}`}>
                  <button
                    type="button"
                    className="mp-exp-scope-opt-main"
                    data-testid={`mp-exp-scope-host-${h.id}`}
                    onClick={() => { updateSettings({ hostFilter: active ? null : h.id }); closeScopePanel(true); }}
                  >
                    <span className={`mp-exp-online-dot${h.online ? " is-online" : ""}`} aria-hidden="true" />
                    <Laptop size={14} className="faint" aria-hidden="true" />
                    <span className="grow truncate" style={{ fontWeight: 700 }}>{h.name}</span>
                    <span className="num faint" style={{ fontSize: fs(12) }}>{hostCounts[h.id] ?? 0}</span>
                    {active ? <Check size={14} className="mp-exp-scope-check" aria-hidden="true" /> : null}
                  </button>
                  {h.online ? (
                    <PocketIconButton
                      size="sm"
                      tooltip={`打开 ${h.name} 远程桌面`}
                      onClick={() => {
                        closeScopePanel(false);
                        void openPortalSurface(h.id, { kind: "window", title: h.name }).catch(() => {});
                      }}
                    >
                      <Monitor size={14} />
                    </PocketIconButton>
                  ) : null}
                </div>
              );
            })}
          </div>
          {hosts.length > 0 ? (
            <div className="mp-exp-scope-footer">
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="mp-exp-scope-manage-devices"
                onClick={() => { closeScopePanel(false); onOpenDevices(); }}
              >
                管理设备与组件更新
              </PocketButton>
            </div>
          ) : null}

          {scopeOpen ? (
            <MobileQuickSessionStrip agents={all} devices={devices}
              onSelectAgent={(key, mode) => { closeScopePanel(false); onSelectAgent(key, mode); }} />
          ) : null}
          {projectDirectory.length > 0 ? (
            <div className="mp-exp-scope-collab">
              <div className="mp-exp-scope-sec-label">按项目定位</div>
              <button
                type="button"
                className={`mp-exp-scope-opt${activeSpace ? " is-active" : ""}`}
                data-testid="mp-exp-scope-open-projects"
                onClick={() => {
                  closeScopePanel(false);
                  setProjectPickerOpen(true);
                }}
              >
                <Folder size={14} className="faint" aria-hidden="true" />
                <span className="grow truncate" style={{ fontWeight: 700 }}>
                  {activeProjectLabel ? `当前项目：${activeProjectLabel}` : `打开项目目录（${projectDirectory.length} 个项目）`}
                </span>
                <ChevronRight size={14} className="faint" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {botEntries.length > 0 || rooms.length > 0 ? (
            <div className="mp-exp-scope-collab">
              <div className="mp-exp-scope-sec-label">协作助理与房间</div>
              <div className="mp-exp-bot-strip is-in-panel" data-testid="mp-exp-bot-strip" aria-label="协作助理与房间">
                {botEntries.map((entry) => (
                  <button
                    key={entry.bot.projectId}
                    type="button"
                    className="mp-exp-bot-chip"
                    data-testid={`mp-exp-scope-bot-${entry.bot.projectId}`}
                    onClick={() => {
                      closeScopePanel(false);
                      openProjectBotDrawer(entry.bot.projectId);
                    }}
                  >
                    <span className="mp-exp-bot-dot" aria-hidden="true" />
                    <span className="truncate">{entry.bot.name}</span>
                    {(entry.counts.needs_you ?? 0) > 0 ? (
                      <span className="mp-exp-bot-badge num">需要你 {entry.counts.needs_you}</span>
                    ) : null}
                  </button>
                ))}
                {rooms.map((room) => (
                  <button
                    key={room.roomId}
                    type="button"
                    className="mp-exp-bot-chip"
                    data-testid={`mp-exp-scope-room-${room.roomId}`}
                    onClick={() => {
                      closeScopePanel(false);
                      setWebActiveBotRoomId(room.roomId);
                      onOpenAssistant?.();
                    }}
                  >
                    <span className="mp-exp-bot-dot" aria-hidden="true" />
                    <span className="truncate">{room.name}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {searching ? (
        <div className="row" style={{ gap: 6, padding: "0 14px 6px", flexShrink: 0 }}>
          <PocketInput
            autoFocus
            value={query}
            data-testid="mp-exp-search-input"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                exitSearch(true);
              }
            }}
            placeholder={MOBILE_SEARCH_PLACEHOLDER}
          />
          <PocketIconButton size="sm" tooltip="取消搜索" data-testid="mp-exp-search-cancel" onClick={() => exitSearch(true)}>
            <X size={14} />
          </PocketIconButton>
        </div>
      ) : null}

      {activeProject && activeProjectLabel && !searching ? (
        <div className="mp-exp-active-project-bar" data-testid="mp-exp-active-project-bar">
          <span className="row truncate" style={{ gap: 6, minWidth: 0 }}>
            <Folder size={13} aria-hidden="true" />
            <span className="truncate">{activeProjectLabel}</span>
            <span className="num" style={{ opacity: 0.85 }}>({scoped.length})</span>
          </span>
          <span className="mp-exp-active-project-actions">
            <button
              type="button"
              className="mp-exp-active-project-btn"
              data-testid="mp-exp-switch-project-btn"
              onClick={() => setProjectPickerOpen(true)}
            >
              切换项目
            </button>
            <button
              type="button"
              className="mp-exp-active-project-btn"
              data-testid="mp-exp-clear-project-btn"
              onClick={() => selectProject(null)}
            >
              全部项目
            </button>
          </span>
        </div>
      ) : null}

      <div className="mp-exp-scroll-stage">
        {queuePillRendered ? (
          <div ref={queuePillWrapRef} className="mp-exp-queue-pill-wrap">
            <button
              type="button"
              data-testid="experimental-web-queue-pill"
              className="mp-exp-queue-pill"
              onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
            >
              <ArrowUp size={13} />
              <span>待处理 {visibleNeedsYouCount}</span>
            </button>
          </div>
        ) : null}

        <div
          ref={scrollRef}
          className="mp-scroll"
          data-testid="mp-exp-sessions-scroll"
          style={{ paddingTop: 6 }}
          onScroll={(e) => {
            const scrollEl = e.currentTarget;
            const top = scrollEl.scrollTop;
            if (!q && !searching) lastScrollYRef.current = top;
            setShowQueuePill((prev) => {
              const next = nextPastQueueState(scrollEl, queueRef.current, prev);
              return prev === next ? prev : next;
            });
          }}
        >
          {q ? (
            <MobileSmartSearchPanel
              query={query}
              agents={scoped}
              agentsMap={agentsMap}
              devices={devices}
              hostFilter={hostFilter}
              multiHost={multiHost}
              onSelectSpace={(_sp, deviceId) => { lastScrollYRef.current = 0; updateSettings({ hostFilter: deviceId }); exitSearch(false); }}
              onSelectAgent={(key, tab) => onSelectAgent(key, tab)}
            />
          ) : scoped.length === 0 && visibleExtraNeedsYou.length === 0 ? (
          <EmptyState
            mood="hello"
            title={hosts.length === 0 ? "还没有电脑加入" : "还没有运行中的会话"}
            body={hosts.length === 0 ? "前往设置 → 配对设备，连接你的电脑。" : "点右上角「+」新建一个会话。"}
            action={hosts.some((h) => h.online) ? <PocketButton variant="primary" onClick={() => setCreateOpen(true)}>新建会话</PocketButton> : undefined}
          />
        ) : (
          <div className="stack" style={{ gap: 12 }}>
            {visibleNeedsYouCount > 0 ? (
              <div className="stack" style={{ gap: 6 }}>
                <div className="mp-v3-sec-head" style={{ color: "var(--accent-text)" }}>
                  <span>需要你 · {visibleNeedsYouCount}</span>
                </div>
                <div ref={queueRef} className="mp-v3-list" style={{ borderColor: "var(--line-pink)" }}>
                  {triage.needsYou.map((agent) => renderRow(agent, true))}
                  {visibleExtraNeedsYou.map((item) => {
                    const sourceLabel = item.source === "schedule" ? "会话提醒" : NEEDS_YOU_SOURCE_LABELS[item.source];
                    const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
                    const itemHostName = multiHost && item.deviceId ? devices[item.deviceId]?.name ?? item.deviceId : null;
                    const itemSub = [itemHostName, item.spaceName, sessionPreview(item.summary) || actionLabel].filter(Boolean).join(" · ");
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="mp-v3-task-row"
                        data-testid={`mp-exp-needs-row-${item.id}`}
                        onClick={() => {
                          if (item.source === "schedule" && item.agentKey) {
                            // A delayed acknowledgement must never navigate after a later Back.
                            onSelectAgent(item.agentKey, "chat");
                            void reviewWebSchedule(item).then(error => { if (error) toast(error, true); });
                          } else if (item.agentKey && all.some(a => a.key === item.agentKey)) onSelectAgent(item.agentKey, "chat");
                          else if (item.botId) openProjectBotDrawer(item.botId);
                          else onOpenAssistant?.();
                        }}
                      >
                        <span className="grow" style={{ minWidth: 0 }}>
                          <span className="row" style={{ gap: 6, minWidth: 0 }}>
                            <PocketBadge tone={item.urgency === "now" ? "warn" : "neutral"}>{sourceLabel}</PocketBadge>
                            <span className="mp-v3-task-title truncate">{sessionPreview(item.title)}</span>
                          </span>
                          <span className="mp-v3-task-sub is-blocked">
                            <span className="truncate">{itemSub}</span>
                          </span>
                        </span>
                        <span className="mp-exp-needs-action">{actionLabel}</span>
                        <ChevronRight size={16} className="faint" style={{ flexShrink: 0 }} />
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {triage.working.length > 0 ? (
              <div className="stack" style={{ gap: 6 }}>
                <div className="mp-v3-sec-head"><span>运行中 · {triage.working.length}</span></div>
                <div className="mp-v3-list">{triage.working.map((agent) => renderRow(agent, false))}</div>
              </div>
            ) : null}

            {triage.done.length > 0 ? (
              <div className="stack" style={{ gap: 6 }} data-testid="mp-exp-done-section">
                <div className="mp-v3-sec-head" style={{ color: "var(--mint-text)" }}><span>已完成 · {triage.done.length}</span></div>
                <div className="mp-v3-list">{triage.done.map((agent) => renderRow(agent, false))}</div>
              </div>
            ) : null}

            {triage.rest.length > 0 ? (
              groupBySpace ? (
                <div className="stack" style={{ gap: 8 }}>
                  <div className="mp-v3-sec-head"><span>全部会话 · 按空间</span></div>
                  {spaceGroups.map((g) => {
                    const folded = foldedGroups.includes(g.id);
                    const label = g.space || "未分空间";
                    return (
                      <div key={g.id} className="mp-v3-list">
                        <button type="button" className="mp-v3-space-row" style={{ width: "100%", border: 0, background: "transparent", cursor: "pointer", color: "var(--ink)" }} onClick={() => toggleFold(g.id)}>
                          <SpaceTileIcon spaceKey={`${g.hostId}\u0000${label}`} name={label} size="sm" />
                          <span className="grow truncate" style={{ fontWeight: 700, fontSize: fs(13.5), textAlign: "left" }}>{label}</span>
                          <span className="faint num" style={{ fontSize: fs(12) }}>{g.list.length}</span>
                          {folded ? <ChevronRight size={15} className="faint" /> : <ChevronDown size={15} className="faint" />}
                        </button>
                        {!folded ? g.list.map((agent) => renderRow(agent, false)) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="stack" style={{ gap: 6 }}>
                  <div className="mp-v3-sec-head" data-testid="mp-exp-tail-sec-head"><span>{tailSectionLabel}</span></div>
                  <div className="mp-v3-list">{triage.rest.map((agent) => renderRow(agent, false))}</div>
                </div>
              )
            ) : null}
          </div>
          )}
        </div>
      </div>

      <MobileProjectPickerModal
        open={projectPickerOpen}
        onOpenChange={setProjectPickerOpen}
        projects={projectDirectory}
        totalSessions={hostScoped.length}
        activeSelection={activeProject ? { space: activeProject.space, deviceId: activeProject.deviceId } : projectSelection}
        multiHost={multiHost}
        onSelectProject={selectProject}
      />

      <CreateAgentModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        hosts={hosts}
        defaultHost={activeProject?.deviceId ?? hostFilter}
        defaultSpace={activeSpace}
        preferNewSpace={!activeSpace}
        onCreated={(info) => onSelectAgent(info.agentKey, defaultAgentMode)}
      />
      <MobileQuotaQuickSwitchSheetWeb open={quotasOpen} onOpenChange={setQuotasOpen} />
    </div>
  );
}
