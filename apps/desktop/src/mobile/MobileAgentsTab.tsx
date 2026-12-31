import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Menu, Plus, Search, Terminal, X } from "lucide-react";
import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { EmptyState, PocketButton, PocketIconButton, PocketInput, useToast } from "../components/PocketUI";
import { copyToClipboard } from "../lib/bridge";
import {
  STATUS_LABEL,
  agentSpace,
  agentTitle,
  allAgents,
  greeting,
  liveStore,
  settingsStore,
  spacedTitle,
  updateSettings,
} from "../lib/store";
import { canUseChatUi } from "../shell/agentInfo";
import { SpaceTileIcon } from "../shell/spaceIcon";
import { AgentRow, CreateAgentModal } from "../views/AgentsView";
import { ExperimentalSessionsHubWeb } from "./ExperimentalSessionsHubWeb";
import { MobileProjectPickerModal } from "./MobileProjectPickerModal";
import { MobileQuickSessionStrip } from "./MobileQuickSessionStrip";
import { MobileSessionFilterBar } from "./MobileSessionFilterBar";
import { MobileSidebarDrawer } from "./MobileSidebarDrawer";
import { MOBILE_SEARCH_PLACEHOLDER, MobileSmartSearchPanel } from "./MobileSmartSearchPanel";
import {
  isEligibleWebQuickSessionAgent,
  isWebPinnedAgentKey,
  toggleWebPinnedAgentKey,
} from "./mobileQuickSessions";
import {
  buildProjectDirectory,
  buildSessionRowSubtitle,
  classifyDisplaySessionGroup,
  classifySessionGroup,
  formatMobileProjectLabel,
  isCompletedSession,
  isQuietGroupFolded,
  isQuietSessionGroup,
  isSpaceDirectoryRowFolded,
  matchesMobileProjectSelection,
  matchesSessionStatusMode,
  shouldAutoCollapseQuietSessions,
  shouldAutoCollapseSpaceDirectory,
  summarizeSessionCounts,
} from "./mobileSessionFilters";
import { usePersistedMobileLocator } from "./usePersistedMobileLocator";

type GroupMode = "space" | "status";
type GroupKey = "blocked" | "working" | "done" | "idle" | "offline";

const GROUPS: Array<{ key: GroupKey; title: string }> = [
  { key: "blocked", title: "需要你" },
  { key: "working", title: "工作中" },
  { key: "done", title: "已完成" },
  { key: "idle", title: "空闲" },
  { key: "offline", title: "离线" },
];

const STATUS_RANK: Record<GroupKey, number> = {
  blocked: 0,
  working: 1,
  done: 2,
  idle: 3,
  offline: 4,
};

const byRecent = (x: Agent, y: Agent) => (y.statusSince ?? y.updatedAt) - (x.statusSince ?? x.updatedAt);

export function MobileAgentsTab({
  onSelectAgent,
  onOpenDevices,
  onOpenSettings,
  onOpenAssistant,
}: {
  onSelectAgent: (key: string, tab?: "chat" | "term") => void;
  onOpenDevices: () => void;
  onOpenSettings: () => void;
  onOpenAssistant?: () => void;
}) {
  const toast = useToast();
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const showShells = settingsStore.use((s) => s.showShells);
  const hostFilterSaved = settingsStore.use((s) => s.hostFilter);
  const mobileUiV3 = settingsStore.use((s) => s.mobileUiV3);
  const dark = settingsStore.use((s) => s.theme) === "dark";

  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [collapseAllSpaces, setCollapseAllSpaces] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createTarget, setCreateTarget] = useState<{ host: string | null; space: string | null; preferNewSpace?: boolean }>({ host: null, space: null });
  const [menu, setMenu] = useState<Agent | null>(null);
  const [foldedHosts, setFoldedHosts] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("herdr-pocket-mp-folded-hosts");
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const [manualSpaceDirFold, setManualSpaceDirFold] = useState<Record<string, boolean>>({});
  const [manualGroupFold, setManualGroupFold] = useState<Partial<Record<GroupKey, boolean>>>({});
  const [manualQuietSpaces, setManualQuietSpaces] = useState<Record<string, boolean>>({});
  const toggleFoldHost = useCallback((deviceId: string) => {
    setFoldedHosts((prev) => {
      const next = prev.includes(deviceId) ? prev.filter((x) => x !== deviceId) : [...prev, deviceId];
      try {
        localStorage.setItem("herdr-pocket-mp-folded-hosts", JSON.stringify(next));
      } catch {
        // ignore storage restrictions
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const onTourCommand = (ev: Event) => {
      const cmd = (ev as CustomEvent<{ action?: string }>).detail?.action;
      if (cmd === "closeModals") {
        setCreateOpen(false);
        setDrawerOpen(false);
        setMenu(null);
      }
    };
    window.addEventListener("pocket:tour-command", onTourCommand);
    return () => window.removeEventListener("pocket:tour-command", onTourCommand);
  }, []);

  const hosts = useMemo(() => {
    const list: Device[] = Object.values(devices).filter((d) => d.kind === "host");
    for (const id of Object.keys(agentsMap)) {
      if (!devices[id]) {
        list.push({ id, name: id, kind: "host", online: false, createdAt: 0, lastSeenAt: 0 });
      }
    }
    return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [devices, agentsMap]);

  const hostFilter = hostFilterSaved && hosts.some((h) => h.id === hostFilterSaved) ? hostFilterSaved : null;
  const isOnline = useCallback((a: Agent) => devices[a.deviceId]?.online ?? false, [devices]);

  const all = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell), [agentsMap, showShells]);
  const hostCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const a of all) out[a.deviceId] = (out[a.deviceId] ?? 0) + 1;
    return out;
  }, [all]);

  const onHost = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const spaceFilterChips = useMemo(() => buildProjectDirectory(onHost, devices), [onHost, devices]);
  const spaces = useMemo(() => spaceFilterChips.map((s) => [s.space, s.count] as [string, number]), [spaceFilterChips]);

  const {
    projectSelection,
    activeProject,
    activeOnly,
    setActiveOnly,
    statusFilter,
    setStatusFilter,
    groupMode,
    setGroupMode,
    selectProject,
    toggleProjectEntry,
    resetAllFilters,
  } = usePersistedMobileLocator({
    projects: spaceFilterChips,
    hasLoadedSnapshot: onHost.length > 0,
  });
  const activeSpace = activeProject?.space ?? null;
  const activeProjectLabel = formatMobileProjectLabel(activeProject);
  const inScope = useMemo(
    () =>
      onHost.filter((a) =>
        matchesMobileProjectSelection(
          a,
          activeProject ? { space: activeProject.space, deviceId: activeProject.deviceId } : null,
        ),
      ),
    [onHost, activeProject],
  );

  const groupOf = useCallback((a: Agent): GroupKey => classifyDisplaySessionGroup(a, devices), [devices]);
  const counts = useMemo(() => summarizeSessionCounts(inScope, devices), [inScope, devices]);
  const hostCountsSummary = useMemo(() => summarizeSessionCounts(onHost, devices), [onHost, devices]);

  const q = query.trim().toLowerCase();
  const hasFilter = Boolean(statusFilter || activeOnly || activeSpace);
  const autoCollapseQuiet = shouldAutoCollapseQuietSessions({
    totalCount: inScope.length,
    activeCount: counts.active,
    hasSearch: Boolean(q),
    hasFilter,
  });
  const autoCollapseSpaces = shouldAutoCollapseSpaceDirectory({
    spaceCount: spaceFilterChips.length,
    totalCount: inScope.length,
    hasSearch: Boolean(q),
    hasFilter,
  });

  const spaceGroups = useMemo(() => {
    const byDevice = new Map<string, Map<string, Agent[]>>();
    for (const a of inScope) {
      if (q && ![spacedTitle(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q))) continue;
      if (!matchesSessionStatusMode(groupOf(a), { activeOnly, statusFilter })) continue;
      const perSpace = byDevice.get(a.deviceId) ?? new Map<string, Agent[]>();
      const sp = agentSpace(a) ?? "";
      perSpace.set(sp, [...(perSpace.get(sp) ?? []), a]);
      byDevice.set(a.deviceId, perSpace);
    }
    return [...byDevice.entries()]
      .map(([deviceId, perSpace]) => {
        const groups = [...perSpace.entries()]
          .map(([space, list]) => {
            list.sort((x, y) => STATUS_RANK[groupOf(x)] - STATUS_RANK[groupOf(y)] || byRecent(x, y));
            const tally = { blocked: 0, working: 0, done: 0, unreadDone: 0 };
            for (const a of list) {
              const g = groupOf(a);
              if (g === "blocked" || g === "working" || g === "done") tally[g]++;
              if (classifySessionGroup(a, devices) === "done" && !a.isShell && !a.dormant && !a.exitedToShell) tally.unreadDone++;
            }
            const id = `${deviceId}:${space}`;
            return {
              id,
              space,
              list,
              tally,
              folded: isSpaceDirectoryRowFolded({
                blocked: tally.blocked,
                working: tally.working,
                unreadDone: tally.unreadDone,
                autoCollapseDirectory: autoCollapseSpaces,
                collapseAllSpaces,
                manualOverride: manualSpaceDirFold[id],
                hasSearchOrFilter: Boolean(q || statusFilter || activeOnly || activeSpace),
              }),
            };
          })
          .sort((a, b) => Number(Boolean(b.space)) - Number(Boolean(a.space)) || byRecent(a.list[0]!, b.list[0]!));
        const dev = devices[deviceId];
        const tally = { blocked: 0, working: 0, done: 0 };
        for (const g of groups) {
          tally.blocked += g.tally.blocked;
          tally.working += g.tally.working;
          tally.done += g.tally.done;
        }
        return {
          deviceId,
          name: dev?.name ?? deviceId,
          online: dev?.online ?? false,
          count: groups.reduce((n, g) => n + g.list.length, 0),
          tally,
          folded: !q && !statusFilter && !activeOnly && foldedHosts.includes(deviceId),
          groups,
        };
      })
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [activeOnly, activeSpace, autoCollapseSpaces, collapseAllSpaces, devices, foldedHosts, groupOf, inScope, manualSpaceDirFold, q, statusFilter]);

  const sections = useMemo(() => {
    const by: Record<GroupKey, Agent[]> = { blocked: [], working: [], done: [], idle: [], offline: [] };
    for (const a of inScope) {
      if (q && ![spacedTitle(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q))) continue;
      by[groupOf(a)].push(a);
    }
    return GROUPS.filter(
      (g) => by[g.key].length && matchesSessionStatusMode(g.key, { activeOnly, statusFilter }),
    ).map((g) => {
      const folded = isQuietGroupFolded({
        group: g.key,
        autoCollapseQuiet,
        manualFoldOverride: manualGroupFold[g.key],
        hasSearchOrFilter: Boolean(q || statusFilter || activeOnly),
      });
      return {
        key: g.key,
        title: g.title,
        count: by[g.key].length,
        folded,
        data: folded ? [] : by[g.key].sort(byRecent),
      };
    });
  }, [activeOnly, autoCollapseQuiet, groupOf, inScope, manualGroupFold, q, statusFilter]);

  const openCreate = (host: string | null, space: string | null, preferNewSpace = !space) => {
    setCreateTarget({ host, space, preferNewSpace });
    setCreateOpen(true);
  };

  const scopeLabel = activeProjectLabel || (hostFilter ? devices[hostFilter]?.name ?? "当前电脑" : "全部电脑");
  const headline = `${scopeLabel} · ${inScope.length} 个会话${counts.blocked ? ` · ${counts.blocked} 个需要你` : ""}`;

  const rowFor = (agent: Agent, showSpace: boolean) => {
    const offline = !isOnline(agent);
    const displayAgent =
      isCompletedSession(agent, devices) && agent.status !== "done"
        ? { ...agent, status: "done" as const }
        : agent;
    const sub = buildSessionRowSubtitle(agent, {
      showSpace,
      hostName: groupMode === "status" ? devices[agent.deviceId]?.name : null,
      includePreview: true,
    });
    return (
      <AgentRow
        key={agent.key}
        agent={displayAgent}
        offline={offline}
        selected={false}
        dark={dark}
        sub={sub}
        onOpen={() => onSelectAgent(agent.key, agent.isShell ? "term" : "chat")}
        onMenu={() => setMenu(agent)}
      />
    );
  };

  if (mobileUiV3) {
    return (
      <ExperimentalSessionsHubWeb
        onSelectAgent={onSelectAgent}
        onOpenDevices={onOpenDevices}
        onOpenAssistant={onOpenAssistant}
      />
    );
  }

  return (
    <>
      <div className="mp-agents-topbar">
        <div className="row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
          <span data-tour="mp-agents-drawer-btn" style={{ display: "inline-flex", flexShrink: 0 }}>
            <PocketIconButton tooltip="筛选电脑与空间" onClick={() => setDrawerOpen(true)}>
              <Menu size={18} />
            </PocketIconButton>
          </span>
          <span className="truncate" style={{ fontWeight: 800, fontSize: 15.5, color: "var(--mp-ink)" }}>
            {scopeLabel}
          </span>
        </div>
        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          <PocketIconButton
            tooltip="搜索"
            active={searching}
            onClick={() =>
              setSearching((v) => {
                if (v) setQuery("");
                return !v;
              })
            }
          >
            <Search size={16} />
          </PocketIconButton>
          <PocketIconButton
            tooltip={showShells ? "隐藏普通终端" : "显示普通终端"}
            active={showShells}
            onClick={() => updateSettings({ showShells: !showShells })}
          >
            <Terminal size={16} />
          </PocketIconButton>
          <button
            type="button"
            data-tour="mp-agents-fab"
            className="mp-topbar-new-btn"
            aria-label="新建 Agent"
            onClick={() => openCreate(activeProject?.deviceId ?? hostFilter, activeSpace)}
          >
            <Plus size={16} />
            <span>新建</span>
          </button>
        </div>
      </div>

      <div className="mp-scroll" style={{ paddingTop: 8 }}>
        <div className="stack" style={{ gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <h1 className="cute-font mp-page-title" style={{ fontSize: 22 }}>{greeting()}</h1>
            <div className="mp-page-sub truncate">{headline}</div>
          </div>

          {searching ? (
            <div className="row" style={{ gap: 6 }}>
              <PocketInput
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={MOBILE_SEARCH_PLACEHOLDER}
              />
              {query ? (
                <PocketIconButton size="sm" tooltip="清除搜索" onClick={() => setQuery("")}>
                  <X size={14} />
                </PocketIconButton>
              ) : null}
            </div>
          ) : null}

          {q ? (
            <MobileSmartSearchPanel
              query={query}
              agents={onHost}
              agentsMap={agentsMap}
              devices={devices}
              hostFilter={hostFilter}
              multiHost={!hostFilter && hosts.length > 1}
              onSelectSpace={(sp, deviceId) => {
                selectProject({ space: sp, deviceId });
                setQuery("");
                setSearching(false);
              }}
              onSelectAgent={onSelectAgent}
            />
          ) : (
            <>
          <MobileQuickSessionStrip agents={all} devices={devices} onSelectAgent={onSelectAgent} />
          <MobileSessionFilterBar
            totalCount={onHost.length}
            activeCount={hostCountsSummary.active}
            blockedCount={hostCountsSummary.blocked}
            doneCount={hostCountsSummary.done}
            activeOnly={activeOnly}
            doneOnly={!activeOnly && statusFilter === "done"}
            hasStatusFilter={Boolean(statusFilter)}
            activeProject={activeProject}
            spaces={spaceFilterChips}
            onOpenProjectPicker={() => setProjectPickerOpen(true)}
            onClearSpace={() => selectProject(null)}
            onResetAll={resetAllFilters}
            onToggleActiveOnly={() => {
              setStatusFilter(null);
              setActiveOnly((v) => !v);
            }}
            onToggleDoneOnly={() => {
              setActiveOnly(false);
              setStatusFilter((prev) => (prev === "done" ? null : "done"));
            }}
            onToggleProject={toggleProjectEntry}
          />

          <div className="mp-stat-row">
            {(
              [
                { key: "blocked", label: STATUS_LABEL.blocked },
                { key: "working", label: STATUS_LABEL.working },
                { key: "done", label: STATUS_LABEL.done },
              ] as const
            ).map((s) => {
              const active = !activeOnly && statusFilter === s.key;
              return (
                <button
                  key={s.key}
                  type="button"
                  className={`mp-stat-pill${active ? " active" : ""}`}
                  onClick={() => {
                    setActiveOnly(false);
                    setStatusFilter(active ? null : s.key);
                  }}
                >
                  <span className="mp-stat-label">{s.label}</span>
                  <span className="mp-stat-num num">{counts[s.key]}</span>
                </button>
              );
            })}
          </div>

          <div className="between" style={{ gap: 8 }}>
            <div className="mp-seg grow" role="tablist" aria-label="分组方式">
              <button
                type="button"
                role="tab"
                aria-selected={groupMode === "space"}
                className={`mp-seg-btn${groupMode === "space" ? " active" : ""}`}
                onClick={() => setGroupMode("space")}
              >
                按空间
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={groupMode === "status"}
                className={`mp-seg-btn${groupMode === "status" ? " active" : ""}`}
                onClick={() => setGroupMode("status")}
              >
                按状态
              </button>
            </div>
            {groupMode === "space" && !activeSpace && spaceFilterChips.length >= 6 ? (
              <button
                type="button"
                className={`mp-collapse-all-btn${collapseAllSpaces ? " is-active" : ""}`}
                data-testid="mp-toggle-collapse-all-spaces"
                onClick={() => {
                  setCollapseAllSpaces((v) => !v);
                  setManualSpaceDirFold({});
                }}
              >
                {collapseAllSpaces ? "展开活跃" : "全部收起"}
              </button>
            ) : null}
          </div>

          {hosts.length > 1 ? (
            <div className="mp-host-pills" role="tablist" aria-label="筛选电脑">
              <button
                type="button"
                role="tab"
                aria-selected={!hostFilter}
                className={`mp-host-pill${!hostFilter ? " active" : ""}`}
                onClick={() => updateSettings({ hostFilter: null })}
              >
                <span>全部电脑</span>
                <span className="num">{all.length}</span>
              </button>
              {hosts.map((h) => {
                const selected = hostFilter === h.id;
                return (
                  <button
                    key={h.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`mp-host-pill${selected ? " active" : ""}${h.online ? "" : " dim"}`}
                    onClick={() => updateSettings({ hostFilter: selected ? null : h.id })}
                  >
                    <span className={`status-pip${h.online ? " ok" : ""}`} />
                    <span className="truncate">{h.name}</span>
                    <span className="num">{hostCounts[h.id] ?? 0}</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {inScope.length === 0 ? (
            <EmptyState
              mood="hello"
              title="还没有运行的 Agent"
              body={hosts.some((h) => h.online) ? "点右上角“+ 新建”在电脑上启动一个 Agent。" : "先在电脑上运行 atma up 并连上同一个中转服务器。"}
              action={
                hosts.some((h) => h.online) ? (
                  <PocketButton variant="primary" onClick={() => openCreate(hostFilter, activeSpace)}>
                    新建 Agent
                  </PocketButton>
                ) : undefined
              }
            />
          ) : (groupMode === "space" ? spaceGroups.length === 0 : sections.length === 0) ? (
            <EmptyState
              mood="hello"
              title="当前筛选下没有匹配的会话"
              body="点击下方按钮切回全部会话查看。"
              action={
                <PocketButton
                  variant="primary"
                  onClick={() => {
                    setActiveOnly(false);
                    setStatusFilter(null);
                  }}
                >
                  查看全部会话
                </PocketButton>
              }
            />
          ) : groupMode === "space" ? (
            <div className="stack" style={{ gap: 12 }}>
              {spaceGroups.map((dev) => {
                const canToggleHost = !q && !statusFilter && !activeOnly;
                return (
                  <div key={dev.deviceId} className="stack" style={{ gap: 8 }}>
                    <button
                      type="button"
                      disabled={!canToggleHost}
                      aria-expanded={!dev.folded}
                      className={`mp-host-head${dev.folded ? " is-folded" : ""}`}
                      onClick={() => toggleFoldHost(dev.deviceId)}
                    >
                      <span className="row" style={{ gap: 6, minWidth: 0 }}>
                        <span className={`status-pip${dev.online ? " ok" : ""}`} />
                        <span className="truncate" style={{ fontWeight: 800, color: "var(--mp-ink)" }}>{dev.name}</span>
                        <span className="faint num" style={{ fontSize: 11.5 }}>
                          {dev.online ? `${dev.groups.length} 空间 · ${dev.count}` : `离线 · ${dev.count}`}
                        </span>
                      </span>
                      <span className="row" style={{ gap: 5, flexShrink: 0 }}>
                        {dev.tally.blocked > 0 ? <span className="mp-host-dot is-blocked num">{dev.tally.blocked}</span> : null}
                        {dev.tally.working > 0 ? <span className="mp-host-dot is-working num">{dev.tally.working}</span> : null}
                        {canToggleHost ? (
                          dev.folded ? <ChevronRight size={15} /> : <ChevronDown size={15} />
                        ) : null}
                      </span>
                    </button>
                    {dev.folded
                      ? null
                      : dev.groups.map((g) => {
                          const label = g.space || "未分空间";
                          const collapseSpaceQuiet = autoCollapseQuiet && !manualQuietSpaces[g.id];
                          const visibleRows = collapseSpaceQuiet
                            ? g.list.filter((a) => !isQuietSessionGroup(groupOf(a)))
                            : g.list;
                          const hiddenQuietCount = g.list.length - visibleRows.length;
                          return (
                            <div key={g.id} className="stack" style={{ gap: 8 }}>
                              <div className="between" style={{ padding: "0 2px" }}>
                                <button
                                  type="button"
                                  className="row"
                                  data-testid={`mp-space-toggle-${g.id}`}
                                  aria-expanded={!g.folded}
                                  style={{ border: 0, background: "transparent", padding: 0, cursor: "pointer", gap: 8, color: "var(--mp-ink)" }}
                                  onClick={() =>
                                    setManualSpaceDirFold((prev) => ({ ...prev, [g.id]: !g.folded }))
                                  }
                                >
                                  <SpaceTileIcon spaceKey={`${dev.deviceId}\u0000${label}`} name={label} blocked={g.tally.blocked > 0} size="md" />
                                  <span style={{ fontWeight: 800, fontSize: 13.5 }}>{label}</span>
                                  <span className="faint num" style={{ fontSize: 12 }}>{g.list.length}</span>
                                  {g.folded ? <span className="mp-quiet-fold-hint">已收起</span> : null}
                                  {g.folded ? <ChevronRight size={14} className="faint" /> : <ChevronDown size={14} className="faint" />}
                                </button>
                                {g.space && dev.online ? (
                                  <PocketIconButton size="sm" tooltip={`在 ${g.space} 新建`} onClick={() => openCreate(dev.deviceId, g.space)}>
                                    <Plus size={14} />
                                  </PocketIconButton>
                                ) : null}
                              </div>
                              {g.folded ? null : (
                                <>
                                  {visibleRows.map((agent) => rowFor(agent, false))}
                                  {hiddenQuietCount > 0 ? (
                                    <button
                                      type="button"
                                      className="mp-quiet-fold-btn"
                                      data-testid={`mp-quiet-fold-${g.id}`}
                                      onClick={() => setManualQuietSpaces((prev) => ({ ...prev, [g.id]: true }))}
                                    >
                                      <span>空闲/离线 · {hiddenQuietCount} 个</span>
                                      <span className="mp-quiet-fold-hint">展开</span>
                                    </button>
                                  ) : null}
                                </>
                              )}
                            </div>
                          );
                        })}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="stack" style={{ gap: 10 }}>
              {sections.map((sec) => (
                <div key={sec.key} className="stack" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="between"
                    data-testid={`mp-status-section-${sec.key}`}
                    aria-expanded={!sec.folded}
                    style={{ border: 0, background: "transparent", padding: "2px 4px", cursor: "pointer", color: "var(--mp-muted)", fontWeight: 800, fontSize: 13 }}
                    onClick={() =>
                      setManualGroupFold((prev) => ({ ...prev, [sec.key]: !sec.folded }))
                    }
                  >
                    <span>{sec.title} · {sec.count}</span>
                    <span className="row" style={{ gap: 4 }}>
                      {sec.folded ? <span className="mp-quiet-fold-hint">已收起</span> : null}
                      {sec.folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                    </span>
                  </button>
                  {sec.data.map((agent) => rowFor(agent, true))}
                </div>
              ))}
            </div>
          )}
            </>
          )}
        </div>
      </div>

      {menu ? (
        <div className="sheet-backdrop" onPointerDown={(e) => e.target === e.currentTarget && setMenu(null)}>
          <div className="action-sheet" role="menu" aria-label={agentTitle(menu)}>
            <div className="action-sheet-title truncate">{agentTitle(menu)}</div>
            {canUseChatUi(menu) ? (
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  const key = menu.key;
                  setMenu(null);
                  onSelectAgent(key, "chat");
                }}
              >
                打开对话
              </button>
            ) : null}
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                const key = menu.key;
                setMenu(null);
                onSelectAgent(key, "term");
              }}
            >
              打开终端
            </button>
            {isEligibleWebQuickSessionAgent(menu) ? (
              <button
                type="button"
                className="menu-item"
                data-testid="mobile-menu-toggle-pin"
                onClick={() => {
                  const key = menu.key;
                  const pinned = toggleWebPinnedAgentKey(key);
                  setMenu(null);
                  toast(pinned ? "已置顶到快捷栏" : "已取消置顶");
                }}
              >
                {isWebPinnedAgentKey(menu.key) ? "取消置顶" : "置顶到快捷栏"}
              </button>
            ) : null}
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                const target = menu;
                setMenu(null);
                openCreate(target.deviceId, agentSpace(target) ?? null);
              }}
            >
              {agentSpace(menu) ? `在「${agentSpace(menu)}」再开一个` : "在这台电脑再开一个"}
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={!menu.cwd}
              onClick={() => {
                const path = menu.cwd;
                setMenu(null);
                if (path) void copyToClipboard(path).then((ok) => toast(ok ? "路径已复制" : "复制失败", !ok));
              }}
            >
              复制工作路径
            </button>
            <button type="button" className="menu-item action-sheet-cancel" onClick={() => setMenu(null)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      <MobileSidebarDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        hosts={hosts}
        hostCounts={hostCounts}
        allCount={all.length}
        hostFilter={hostFilter}
        onSelectHost={(id) => updateSettings({ hostFilter: id })}
        spaces={spaces}
        scopeCount={onHost.length}
        spaceFilter={activeSpace}
        onSelectSpace={(sp) => selectProject(sp ? { space: sp, deviceId: hostFilter } : null)}
        onNewInSpace={(space) => openCreate(activeProject?.deviceId ?? hostFilter, space, false)}
        onNewSpace={() => openCreate(activeProject?.deviceId ?? hostFilter, null, true)}
        onOpenDevices={onOpenDevices}
        onOpenSettings={onOpenSettings}
      />

      <MobileProjectPickerModal
        open={projectPickerOpen}
        onOpenChange={setProjectPickerOpen}
        projects={spaceFilterChips}
        totalSessions={onHost.length}
        activeSelection={activeProject ? { space: activeProject.space, deviceId: activeProject.deviceId } : projectSelection}
        multiHost={!hostFilter && hosts.length > 1}
        onSelectProject={selectProject}
      />

      <CreateAgentModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        hosts={hosts}
        defaultHost={createTarget.host ?? activeProject?.deviceId ?? hostFilter}
        defaultSpace={createTarget.preferNewSpace ? null : (createTarget.space ?? activeSpace)}
        preferNewSpace={Boolean(createTarget.preferNewSpace || !(createTarget.space ?? activeSpace))}
        onCreated={(info) => onSelectAgent(info.agentKey, "chat")}
      />
    </>
  );
}
