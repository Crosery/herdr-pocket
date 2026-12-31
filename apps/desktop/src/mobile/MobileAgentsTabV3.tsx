import { useCallback, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FolderKanban,
  Laptop,
  Layers,
  List,
  Plus,
  QrCode,
  Radio,
  Search,
  Server,
  Terminal,
  X,
} from "lucide-react";
import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { VendorAvatar } from "../components/MascotAndVendor";
import { EmptyState, PocketBadge, PocketButton, PocketIconButton, PocketInput, useToast } from "../components/PocketUI";
import { copyToClipboard } from "../lib/bridge";
import {
  STATUS_LABEL,
  agentSpace,
  agentTitle,
  allAgents,
  liveStore,
  relTime,
  settingsStore,
  spacedTitle,
  updateSettings,
} from "../lib/store";
import { canUseChatUi } from "../shell/agentInfo";
import { SpaceTileIcon } from "../shell/spaceIcon";
import { CreateAgentModal } from "../views/AgentsView";
import { MobileProjectPickerModal } from "./MobileProjectPickerModal";
import { MobileQuickSessionStrip } from "./MobileQuickSessionStrip";
import { MobileSessionFilterBar } from "./MobileSessionFilterBar";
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
  isQuietSessionGroup,
  isSpaceDirectoryRowFolded,
  matchesMobileProjectSelection,
  matchesSessionStatusMode,
  shouldAutoCollapseQuietSessions,
  shouldAutoCollapseSpaceDirectory,
  summarizeSessionCounts,
} from "./mobileSessionFilters";
import { usePersistedMobileLocator } from "./usePersistedMobileLocator";

type GroupKey = "blocked" | "working" | "done" | "idle" | "offline";
type ViewMode = "active" | "space";

const STATUS_RANK: Record<GroupKey, number> = {
  blocked: 0,
  working: 1,
  done: 2,
  idle: 3,
  offline: 4,
};

const byRecent = (x: Agent, y: Agent) => (y.statusSince ?? y.updatedAt) - (x.statusSince ?? x.updatedAt);

function hostIcon(platform?: string) {
  if (platform === "linux") return Server;
  return Laptop;
}

export function MobileAgentsTabV3({
  onSelectAgent,
  onOpenDevices,
}: {
  onSelectAgent: (key: string, tab?: "chat" | "term") => void;
  onOpenDevices: () => void;
}) {
  const toast = useToast();
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const direct = liveStore.use((s) => s.direct);
  const showShells = settingsStore.use((s) => s.showShells);
  const hostFilterSaved = settingsStore.use((s) => s.hostFilter);
  const dark = settingsStore.use((s) => s.theme) === "dark";

  const [viewMode, setViewMode] = useState<ViewMode>("active");
  const [manualQuietExpanded, setManualQuietExpanded] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [collapseAllSpaces, setCollapseAllSpaces] = useState(false);
  const [manualSpaceDirFold, setManualSpaceDirFold] = useState<Record<string, boolean>>({});
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createTarget, setCreateTarget] = useState<{ host: string | null; space: string | null; preferNewSpace?: boolean }>({ host: null, space: null });
  const [menu, setMenu] = useState<Agent | null>(null);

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
  const groupOf = useCallback((a: Agent): GroupKey => classifyDisplaySessionGroup(a, devices), [devices]);

  const all = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell), [agentsMap, showShells]);
  const hostCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const a of all) out[a.deviceId] = (out[a.deviceId] ?? 0) + 1;
    return out;
  }, [all]);
  const hostBlockedCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const a of all) {
      if (isOnline(a) && groupOf(a) === "blocked") {
        out[a.deviceId] = (out[a.deviceId] ?? 0) + 1;
      }
    }
    return out;
  }, [all, groupOf, isOnline]);

  const onHost = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const spaceFilterChips = useMemo(() => buildProjectDirectory(onHost, devices), [onHost, devices]);

  const {
    projectSelection,
    activeProject,
    activeOnly,
    setActiveOnly,
    statusFilter,
    setStatusFilter,
    selectProject,
    toggleProjectEntry,
    resetAllFilters,
  } = usePersistedMobileLocator({
    projects: spaceFilterChips,
    hasLoadedSnapshot: onHost.length > 0,
  });
  const activeSpace = activeProject?.space ?? null;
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
  const visibleAgents = useMemo(() => {
    return inScope
      .filter((a) => {
        if (q && ![spacedTitle(a), a.harness, a.where, a.cwd, a.preview].some((s) => s?.toLowerCase().includes(q))) {
          return false;
        }
        if (!matchesSessionStatusMode(groupOf(a), { activeOnly, statusFilter })) return false;
        return true;
      })
      .sort((x, y) => STATUS_RANK[groupOf(x)] - STATUS_RANK[groupOf(y)] || byRecent(x, y));
  }, [activeOnly, groupOf, inScope, q, statusFilter]);
  const primaryVisibleAgents = useMemo(
    () =>
      autoCollapseQuiet && !manualQuietExpanded
        ? visibleAgents.filter((a) => !isQuietSessionGroup(groupOf(a)))
        : visibleAgents,
    [autoCollapseQuiet, groupOf, manualQuietExpanded, visibleAgents],
  );
  const hiddenQuietAgentsCount = visibleAgents.length - primaryVisibleAgents.length;

  const spaceGroups = useMemo(() => {
    const map = new Map<
      string,
      { id: string; label: string; deviceId: string; list: Agent[]; blocked: number; working: number; unreadDone: number }
    >();
    for (const a of visibleAgents) {
      const sp = agentSpace(a) ?? "";
      const key = `${a.deviceId}\u0000${sp}`;
      const cur = map.get(key) ?? {
        id: key,
        label: sp || "未分空间",
        deviceId: a.deviceId,
        list: [],
        blocked: 0,
        working: 0,
        unreadDone: 0,
      };
      cur.list.push(a);
      const g = groupOf(a);
      if (isOnline(a) && g === "blocked") cur.blocked += 1;
      else if (isOnline(a) && g === "working") cur.working += 1;
      if (classifySessionGroup(a, devices) === "done" && !a.isShell && !a.dormant && !a.exitedToShell) cur.unreadDone += 1;
      map.set(key, cur);
    }
    return [...map.values()]
      .map((g) => ({
        ...g,
        folded: isSpaceDirectoryRowFolded({
          blocked: g.blocked,
          working: g.working,
          unreadDone: g.unreadDone,
          autoCollapseDirectory: autoCollapseSpaces,
          collapseAllSpaces,
          manualOverride: manualSpaceDirFold[g.id],
          hasSearchOrFilter: Boolean(q || statusFilter || activeOnly || activeSpace),
        }),
      }))
      .sort(
        (a, b) =>
          b.blocked - a.blocked ||
          Number(b.label !== "未分空间") - Number(a.label !== "未分空间") ||
          byRecent(a.list[0]!, b.list[0]!),
      );
  }, [activeOnly, activeSpace, autoCollapseSpaces, collapseAllSpaces, devices, groupOf, isOnline, manualSpaceDirFold, q, statusFilter, visibleAgents]);

  const openCreate = (host: string | null, space: string | null, preferNewSpace = !space) => {
    setCreateTarget({ host, space, preferNewSpace });
    setCreateOpen(true);
  };

  const onlineHostCount = hosts.filter((h) => h.online).length;
  const scopeTitle = hostFilter ? devices[hostFilter]?.name ?? hostFilter : "全部电脑";
  const scopeOnline = hostFilter ? Boolean(devices[hostFilter]?.online) : onlineHostCount > 0;

  const renderTaskRow = (agent: Agent, showSpaceName: boolean) => {
    const g = groupOf(agent);
    const offline = !isOnline(agent);
    const ports = agent.listeningPorts ?? [];
    const subText = buildSessionRowSubtitle(agent, {
      showSpace: showSpaceName,
      hostName: !hostFilter && hosts.length > 1 ? devices[agent.deviceId]?.name : null,
      statusWord: offline ? "离线" : agent.errored ? "出错了" : STATUS_LABEL[g === "offline" ? "idle" : g],
      includePreview: true,
    });

    return (
      <button
        key={agent.key}
        type="button"
        className="mp-v3-task-row"
        onClick={() => onSelectAgent(agent.key, agent.isShell ? "term" : "chat")}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu(agent);
        }}
      >
        <span className="mp-v3-avatar-wrap">
          <VendorAvatar harness={agent.harness} isShell={agent.isShell} dark={dark} size={34} />
          <span
            className={`mp-v3-status-badge${
              offline ? "" : g === "blocked" ? " is-blocked" : g === "working" ? " is-working" : g === "done" ? " is-done" : ""
            }`}
          />
        </span>
        <div className="grow" style={{ minWidth: 0, overflow: "hidden" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <div className="mp-v3-task-title truncate" style={{ flex: 1, minWidth: 0 }}>
              {agentTitle(agent)}
            </div>
            <span className="mp-v3-task-time num">{relTime(agent.statusSince ?? agent.updatedAt)}</span>
          </div>
          <div className={`mp-v3-task-sub${g === "blocked" && !offline ? " is-blocked" : ""}`}>
            <span className="truncate">{subText}</span>
          </div>
          {ports.length > 0 || (agent.subagents && agent.subagents > 0) ? (
            <div className="mp-v3-task-badges">
              {ports.length > 0 ? (
                <span className="v3-port-chip" style={{ maxWidth: "100%" }}>
                  <Radio size={9} aria-hidden />
                  <span>
                    :{ports[0]!.port}
                    {ports.length > 1 ? ` +${ports.length - 1}` : ""}
                  </span>
                </span>
              ) : null}
              {agent.subagents && agent.subagents > 0 ? (
                <span className="faint num" style={{ fontSize: 11, maxWidth: "100%" }}>
                  {agent.subagentsWorking ? `子任务 ${agent.subagentsWorking}/${agent.subagents} 运行中` : `${agent.subagents} 子任务`}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
      </button>
    );
  };

  return (
    <div className="mp-v3-root" data-testid="mobile-agents-v3">
      <div className="mp-v3-topbar">
        <button
          type="button"
          className={`mp-v3-scope-btn${hostSheetOpen ? " is-open" : ""}`}
          aria-expanded={hostSheetOpen}
          aria-label={`当前电脑范围：${scopeTitle}`}
          onClick={() => setHostSheetOpen((v) => !v)}
        >
          <span className={`status-pip${scopeOnline ? " ok" : ""}`} />
          <span className="truncate">{scopeTitle}</span>
          <span className="mp-v3-scope-count num">{onHost.length}</span>
          <ChevronDown size={14} />
        </button>

        <div className="grow" />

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
        <PocketIconButton tooltip="新建 Agent" onClick={() => openCreate(hostFilter, activeSpace)}>
          <Plus size={17} />
        </PocketIconButton>
      </div>

      {hostSheetOpen ? (
        <div className="mp-v3-host-backdrop" onClick={() => setHostSheetOpen(false)}>
          <div className="mp-v3-host-sheet" role="menu" aria-label="切换电脑" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className={`mp-v3-host-opt${!hostFilter ? " active" : ""}`}
              onClick={() => {
                updateSettings({ hostFilter: null });
                setHostSheetOpen(false);
              }}
            >
              <span className="mp-v3-host-ic">
                <Layers size={16} />
                <span className={`mp-v3-host-ic-dot${onlineHostCount > 0 ? " online" : ""}`} />
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: 14 }}>全部电脑</div>
                <div className="faint" style={{ fontSize: 11.5 }}>{onlineHostCount} / {hosts.length} 台在线</div>
              </div>
              <span className="faint num" style={{ fontSize: 12.5, fontWeight: 700 }}>{all.length}</span>
              {!hostFilter ? <Check size={15} style={{ color: "var(--primary)" }} /> : null}
            </button>

            {hosts.map((h) => {
              const Icon = hostIcon(h.platform);
              const selected = hostFilter === h.id;
              const blockedN = hostBlockedCounts[h.id] ?? 0;
              const isDirect = Boolean(direct[h.id]);
              return (
                <button
                  key={h.id}
                  type="button"
                  className={`mp-v3-host-opt${selected ? " active" : ""}`}
                  onClick={() => {
                    updateSettings({ hostFilter: selected ? null : h.id });
                    setHostSheetOpen(false);
                  }}
                >
                  <span className="mp-v3-host-ic">
                    <Icon size={16} />
                    <span className={`mp-v3-host-ic-dot${h.online ? " online" : ""}`} />
                  </span>
                  <div className="grow" style={{ minWidth: 0 }}>
                    <div className="truncate" style={{ fontWeight: 700, fontSize: 14 }}>{h.name}</div>
                    <div className="faint" style={{ fontSize: 11.5 }}>
                      {h.online ? (isDirect ? "在线 · 局域网直连" : "在线 · 中转") : "离线"}
                    </div>
                  </div>
                  {blockedN > 0 ? <PocketBadge tone="pink">{blockedN} 待批准</PocketBadge> : null}
                  <span className="faint num" style={{ fontSize: 12.5, fontWeight: 700 }}>{hostCounts[h.id] ?? 0}</span>
                  {selected ? <Check size={15} style={{ color: "var(--primary)" }} /> : null}
                </button>
              );
            })}

            <div className="mp-v3-host-footer">
              <button
                type="button"
                className="mp-v3-host-opt"
                onClick={() => {
                  setHostSheetOpen(false);
                  onOpenDevices();
                }}
              >
                <span className="mp-v3-host-ic">
                  <QrCode size={15} />
                </span>
                <span className="grow" style={{ fontWeight: 700, fontSize: 13.5 }}>管理设备与扫码配对</span>
                <span className="faint" style={{ fontSize: 12 }}>前往 ›</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="mp-scroll" style={{ paddingTop: 4 }}>
        <div className="stack" style={{ gap: 10 }}>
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

          <div className="mp-v3-filter-bar">
            <div className="mp-v3-filters" role="tablist" aria-label="按状态筛选">
              <button
                type="button"
                role="tab"
                aria-selected={!activeOnly && statusFilter === null}
                className={`mp-v3-fpill${!activeOnly && statusFilter === null ? " active" : ""}`}
                onClick={() => {
                  setActiveOnly(false);
                  setStatusFilter(null);
                }}
              >
                <span>全部</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={!activeOnly && statusFilter === "blocked"}
                className={`mp-v3-fpill${!activeOnly && statusFilter === "blocked" ? " active" : ""}`}
                onClick={() => {
                  setActiveOnly(false);
                  setStatusFilter(statusFilter === "blocked" ? null : "blocked");
                }}
              >
                <span>需要你</span>
                {counts.blocked > 0 ? <span className="c-attn num">{counts.blocked}</span> : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={!activeOnly && statusFilter === "working"}
                className={`mp-v3-fpill${!activeOnly && statusFilter === "working" ? " active" : ""}`}
                onClick={() => {
                  setActiveOnly(false);
                  setStatusFilter(statusFilter === "working" ? null : "working");
                }}
              >
                <span>工作中</span>
                {counts.working > 0 ? <span className="c-run num">{counts.working}</span> : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={!activeOnly && statusFilter === "done"}
                className={`mp-v3-fpill${!activeOnly && statusFilter === "done" ? " active" : ""}`}
                onClick={() => {
                  setActiveOnly(false);
                  setStatusFilter(statusFilter === "done" ? null : "done");
                }}
              >
                <span>已完成</span>
                {counts.done > 0 ? <span className="faint num">{counts.done}</span> : null}
              </button>
            </div>

            <button
              type="button"
              className="mp-v3-mode-chip"
              aria-label={viewMode === "active" ? "切换为按空间分组" : "切换为按最近活跃"}
              onClick={() => setViewMode((m) => (m === "active" ? "space" : "active"))}
            >
              {viewMode === "active" ? <FolderKanban size={13} /> : <List size={13} />}
              <span>{viewMode === "active" ? "按空间" : "最近"}</span>
            </button>
          </div>

          {visibleAgents.length === 0 ? (
            <EmptyState
              mood="hello"
              title={activeOnly || statusFilter || q ? "没有匹配的任务" : "还没有运行的 Agent"}
              body={
                activeOnly || statusFilter || q
                  ? "换个状态或关键词试试。"
                  : hosts.some((h) => h.online)
                    ? "点右上角“+”在电脑上启动一个 Agent。"
                    : "先在电脑上运行 atma up 并连上同一个中转服务器。"
              }
              action={
                activeOnly || statusFilter ? (
                  <PocketButton
                    variant="primary"
                    onClick={() => {
                      setActiveOnly(false);
                      setStatusFilter(null);
                    }}
                  >
                    查看全部会话
                  </PocketButton>
                ) : hosts.some((h) => h.online) ? (
                  <PocketButton variant="primary" onClick={() => openCreate(hostFilter, activeSpace)}>
                    新建 Agent
                  </PocketButton>
                ) : undefined
              }
            />
          ) : viewMode === "active" ? (
            <>
              <div className="mp-v3-sec-head">
                <span>最近活跃</span>
                <span className="num">{primaryVisibleAgents.length}</span>
              </div>
              <div className="mp-v3-list">{primaryVisibleAgents.map((a) => renderTaskRow(a, true))}</div>
              {hiddenQuietAgentsCount > 0 ? (
                <button
                  type="button"
                  className="mp-quiet-fold-btn"
                  data-testid="mp-v3-quiet-fold-btn"
                  onClick={() => setManualQuietExpanded(true)}
                >
                  <span>空闲/离线 · {hiddenQuietAgentsCount} 个</span>
                  <span className="mp-quiet-fold-hint">展开</span>
                </button>
              ) : null}

              {!activeSpace && spaceFilterChips.length > 0 ? (
                <>
                  <div className="mp-v3-sec-head">
                    <span>工作空间</span>
                    <span className="num">{spaceFilterChips.length}</span>
                  </div>
                  <div className="mp-v3-list">
                    {spaceFilterChips.map((sp) => (
                      <div key={sp.id} className="mp-v3-space-row">
                        <button
                          type="button"
                          className="row grow"
                          style={{ border: 0, background: "transparent", padding: 0, gap: 10, cursor: "pointer", minWidth: 0, textAlign: "left", color: "var(--mp-ink)" }}
                          onClick={() => selectProject({ space: sp.space, deviceId: sp.deviceId })}
                        >
                          <SpaceTileIcon spaceKey={`${sp.deviceId}\u0000${sp.space}`} name={sp.space} blocked={sp.blocked > 0} size="md" />
                          <span className="truncate grow" style={{ fontWeight: 700, fontSize: 14 }}>{formatMobileProjectLabel(sp)}</span>
                          {sp.blocked > 0 ? (
                            <span style={{ fontSize: 12, fontWeight: 700, color: "var(--mp-accent-text)" }}>{sp.blocked} 待批准</span>
                          ) : (
                            <span className="faint num" style={{ fontSize: 12 }}>{sp.count} 个任务</span>
                          )}
                        </button>
                        <PocketIconButton size="sm" tooltip={`在 ${sp.space} 新建`} onClick={() => openCreate(sp.deviceId, sp.space)}>
                          <Plus size={14} />
                        </PocketIconButton>
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
            </>
          ) : (
            <div className="stack" style={{ gap: 10 }}>
              {!activeSpace && spaceFilterChips.length >= 6 ? (
                <div className="between" style={{ padding: "0 2px" }}>
                  <span className="faint num" style={{ fontSize: 12 }}>共 {spaceGroups.length} 个项目</span>
                  <button
                    type="button"
                    className={`mp-collapse-all-btn${collapseAllSpaces ? " is-active" : ""}`}
                    data-testid="mp-v3-toggle-collapse-all-spaces"
                    onClick={() => {
                      setCollapseAllSpaces((v) => !v);
                      setManualSpaceDirFold({});
                    }}
                  >
                    {collapseAllSpaces ? "展开活跃" : "全部收起"}
                  </button>
                </div>
              ) : null}
              {spaceGroups.map((g) => (
                <div key={g.id} className="stack" style={{ gap: 6 }}>
                  <div className="between" style={{ padding: "2px 4px" }}>
                    <button
                      type="button"
                      className="row"
                      aria-expanded={!g.folded}
                      style={{ border: 0, background: "transparent", padding: 0, gap: 8, minWidth: 0, cursor: "pointer", color: "var(--mp-ink)" }}
                      onClick={() => setManualSpaceDirFold((prev) => ({ ...prev, [g.id]: !g.folded }))}
                    >
                      <SpaceTileIcon spaceKey={g.id} name={g.label} blocked={g.blocked > 0} size="md" />
                      <span className="truncate" style={{ fontWeight: 800, fontSize: 13.5 }}>{g.label}</span>
                      <span className="faint num" style={{ fontSize: 12 }}>{g.list.length}</span>
                      {g.folded ? <span className="mp-quiet-fold-hint">已收起</span> : null}
                      {g.folded ? <ChevronRight size={14} className="faint" /> : <ChevronDown size={14} className="faint" />}
                    </button>
                    {g.label !== "未分空间" && devices[g.deviceId]?.online ? (
                      <PocketIconButton size="sm" tooltip={`在 ${g.label} 新建`} onClick={() => openCreate(g.deviceId, g.label)}>
                        <Plus size={14} />
                      </PocketIconButton>
                    ) : null}
                  </div>
                  {g.folded ? null : <div className="mp-v3-list">{g.list.map((a) => renderTaskRow(a, false))}</div>}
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
              <button type="button" className="menu-item" onClick={() => { const k = menu.key; setMenu(null); onSelectAgent(k, "chat"); }}>打开对话</button>
            ) : null}
            <button type="button" className="menu-item" onClick={() => { const k = menu.key; setMenu(null); onSelectAgent(k, "term"); }}>打开终端</button>
            {isEligibleWebQuickSessionAgent(menu) ? (
              <button
                type="button"
                className="menu-item"
                data-testid="mobile-v3-menu-toggle-pin"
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
            <button type="button" className="menu-item action-sheet-cancel" onClick={() => setMenu(null)}>取消</button>
          </div>
        </div>
      ) : null}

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
    </div>
  );
}
