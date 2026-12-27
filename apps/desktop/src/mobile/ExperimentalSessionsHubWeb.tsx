/**
 * Experimental Sessions Hub for H5 / HarmonyOS (`mobileUiV3`).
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
import { ArrowUp, Check, ChevronDown, ChevronRight, Clock, Folder, Laptop, Monitor, Plus, Search, X } from "lucide-react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { VendorAvatar } from "../components/MascotAndVendor";
import { EmptyState, PocketBadge, PocketButton, PocketIconButton, PocketInput, fs } from "../components/PocketUI";
import { assistantStore } from "../lib/assistant";
import {
  NEEDS_YOU_DEFAULT_ACTIONS,
  NEEDS_YOU_SOURCE_LABELS,
  botCollaborationStore,
  loadBotRooms,
  loadNeedsYouSnapshot,
  setWebActiveBotRoomId,
  type NeedsYouItem,
} from "../lib/botCollaborationClient";
import { openPortalSurface } from "../lib/portalClient";
import { loadProjectBotOverview, openProjectBotDrawer, projectBotStore } from "../lib/projectBotClient";
import { STATUS_LABEL, agentSpace, agentTitle, allAgents, liveStore, relTime, settingsStore, updateSettings } from "../lib/store";
import { canUseChatUi, hasWorkingSubagents } from "../shell/agentInfo";
import { SpaceTileIcon } from "../shell/spaceIcon";
import { CreateAgentModal } from "../views/AgentsView";
import { MOBILE_SEARCH_PLACEHOLDER, MobileSmartSearchPanel } from "./MobileSmartSearchPanel";

const QUEUE_PILL_SCROLL_PX = 140;
const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
const recentTs = (a: Agent) => a.statusSince ?? a.updatedAt;
const byRecent = (x: Agent, y: Agent) => recentTs(y) - recentTs(x);

export type WebSessionSemanticStatus = "offline" | "error" | "blocked" | "working" | "done" | "idle" | "unknown";

export function resolveWebSessionStatusKey(
  agent: Pick<Agent, "status" | "errored" | "subagentsWorking">,
  online: boolean,
): WebSessionSemanticStatus {
  if (!online) return "offline";
  if (agent.errored) return "error";
  if (agent.status === "blocked") return "blocked";
  if (agent.status === "working" || hasWorkingSubagents(agent)) return "working";
  return agent.status;
}

export interface WebSessionRowMeta {
  statusKey: WebSessionSemanticStatus;
  statusWord: string;
  semanticHead: "出错了" | "需要你" | null;
  statusTrailingOrigin: string;
  plainSub: string;
  ariaLabel: string;
}

/**
 * Pure row metadata builder mirroring Native B2 `MobileSessionRow` (`e48859d6`):
 * - For `error` (`出错了`) or non-`需要你`-section `blocked` (`需要你`), keeps the short status
 *   as a non-shrinking leading segment ahead of yielding `[hostName, spaceName, preview]`.
 * - Preserves complete title + status + origin detail in `ariaLabel` for screen readers.
 */
export function buildWebSessionRowMeta(
  agent: Agent,
  opts: { online: boolean; hostName: string | null; inNeedsYouSection: boolean },
): WebSessionRowMeta {
  const { online, hostName, inNeedsYouSection } = opts;
  const statusKey = resolveWebSessionStatusKey(agent, online);
  const hasSubWorking = agent.status !== "working" && agent.status !== "blocked" && hasWorkingSubagents(agent);
  const statusWord = !online ? "离线" : statusKey === "error" ? "出错了" : hasSubWorking ? "后台运行中" : STATUS_LABEL[agent.status];
  const spaceName = agentSpace(agent) ?? null;
  const previewText = agent.preview?.trim() || "";
  const semanticHead: "出错了" | "需要你" | null =
    statusKey === "error"
      ? "出错了"
      : statusKey === "blocked" && !inNeedsYouSection
        ? "需要你"
        : null;
  const distinctPreview = previewText && previewText !== semanticHead ? previewText : "";
  const statusTrailingOrigin = [hostName, spaceName, distinctPreview].filter(Boolean).join(" · ");
  const plainSubParts =
    statusKey === "blocked" && inNeedsYouSection
      ? [hostName, spaceName, previewText || statusWord]
      : [spaceName, hostName, previewText || statusWord];
  const plainSub = plainSubParts.filter(Boolean).join(" · ") || statusWord;
  const a11yDetail = semanticHead ? statusTrailingOrigin : plainSub !== statusWord ? plainSub : "";
  const ariaLabel = [agentTitle(agent), semanticHead ?? statusWord, a11yDetail].filter(Boolean).join("，");
  return { statusKey, statusWord, semanticHead, statusTrailingOrigin, plainSub, ariaLabel };
}

export function partitionWebSessions(agents: readonly Agent[], devices: Record<string, Device>) {
  const needsYou: Agent[] = [];
  const working: Agent[] = [];
  const rest: Agent[] = [];
  for (const a of agents) {
    if (!devices[a.deviceId]?.online) { rest.push(a); continue; }
    if (a.status === "blocked") needsYou.push(a);
    else if (a.status === "working" || hasWorkingSubagents(a)) working.push(a);
    else rest.push(a);
  }
  needsYou.sort(byRecent);
  working.sort(byRecent);
  rest.sort(byRecent);
  return { needsYou, working, rest };
}

export function ExperimentalSessionsHubWeb({
  onSelectAgent,
  onOpenDevices,
  onOpenAssistant,
}: {
  onSelectAgent: (key: string, tab?: "chat" | "term") => void;
  onOpenDevices: () => void;
  onOpenAssistant?: () => void;
}) {
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const showShells = settingsStore.use((s) => s.showShells);
  const hostFilterSaved = settingsStore.use((s) => s.hostFilter);
  const foldedGroups = settingsStore.use((s) => s.foldedGroups);
  const defaultAgentMode = settingsStore.use((s) => s.defaultAgentMode ?? "chat");
  const dark = settingsStore.use((s) => s.theme) === "dark";
  const assistantItems = assistantStore.use((s) => s.items);
  const projectOverview = projectBotStore.use((s) => s.overview);
  const remoteNeedsYou = botCollaborationStore.use((s) => s.needsYou);
  const rooms = botCollaborationStore.use((s) => s.rooms);

  const scrollRef = useRef<HTMLDivElement>(null);
  const scopeTriggerRef = useRef<HTMLButtonElement>(null);
  const scopePanelRef = useRef<HTMLDivElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);
  const lastScrollYRef = useRef(0);
  const prevQueryActiveRef = useRef(false);
  const prevSearchingRef = useRef(false);

  const [groupBySpace, setGroupBySpace] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [showQueuePill, setShowQueuePill] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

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
  const scopeTitle = activeHost ? activeHost.name : "全部会话";
  const scopeAriaLabel = activeHost ? `${activeHost.name}，切换电脑` : "全部电脑，切换电脑";
  const scopeOnline = activeHost ? activeHost.online : onlineHostsCount > 0;

  const all = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell), [agentsMap, showShells]);
  const hostCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const a of all) out[a.deviceId] = (out[a.deviceId] ?? 0) + 1;
    return out;
  }, [all]);
  const scoped = useMemo(() => all.filter((a) => !hostFilter || a.deviceId === hostFilter), [all, hostFilter]);
  const triage = useMemo(() => partitionWebSessions(scoped, devices), [scoped, devices]);

  const pendingActions = useMemo(
    () => assistantItems.filter((it) => it.action?.state === "pending"),
    [assistantItems],
  );
  const extraNeedsYou = useMemo<NeedsYouItem[]>(() => {
    const blockedKeys = new Set(triage.needsYou.map((a) => a.key));
    const map = new Map<string, NeedsYouItem>();
    for (const item of remoteNeedsYou?.items ?? []) {
      if (item.source === "agent_blocked" && item.agentKey && blockedKeys.has(item.agentKey)) continue;
      if (hostFilter && item.deviceId && item.deviceId !== hostFilter) continue;
      map.set(item.id, item);
    }
    for (const it of pendingActions) {
      const aid = it.action?.id;
      if (!aid) continue;
      const key = `approval:${aid}`;
      if (!map.has(key)) {
        const ts = it.action?.createdAt ?? it.ts ?? Date.now();
        map.set(key, {
          id: key, urgency: "now", source: "approval",
          title: it.action?.summary || "助理待确认操作", summary: it.text || "点按前往助理确认执行",
          createdAt: ts, updatedAt: ts, itemId: it.id, actionLabel: NEEDS_YOU_DEFAULT_ACTIONS.approval,
        });
      }
    }
    return [...map.values()].sort((a, b) => Number(a.urgency !== "now") - Number(b.urgency !== "now") || b.createdAt - a.createdAt);
  }, [hostFilter, pendingActions, remoteNeedsYou, triage.needsYou]);
  const botEntries = projectOverview?.projects ?? [];
  const totalNeedsYou = triage.needsYou.length + extraNeedsYou.length;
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
      setShowQueuePill(el.scrollTop > QUEUE_PILL_SCROLL_PX);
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
            <span className="mp-v3-task-title truncate">{agentTitle(agent)}</span>
            <span className="mp-v3-task-time num">{relTime(recentTs(agent))}</span>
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

  return (
    <div className="mp-exp-hub" data-testid="experimental-sessions-hub-web">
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
          <PocketIconButton
            ref={searchToggleRef}
            tooltip={searching ? "收起搜索" : "搜索会话"}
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
            tooltip={groupBySpace ? "按最近分组" : "按空间分组"}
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

      <div className="mp-exp-scroll-stage">
        {!q && showQueuePill && totalNeedsYou > 0 ? (
          <div className="mp-exp-queue-pill-wrap">
            <button
              type="button"
              data-testid="experimental-web-queue-pill"
              className="mp-exp-queue-pill"
              onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
            >
              <ArrowUp size={13} />
              <span>待处理 {totalNeedsYou}</span>
            </button>
          </div>
        ) : null}

        <div
          ref={scrollRef}
          className="mp-scroll"
          data-testid="mp-exp-sessions-scroll"
          style={{ paddingTop: 6 }}
          onScroll={(e) => {
            const top = e.currentTarget.scrollTop;
            if (!q && !searching) lastScrollYRef.current = top;
            const next = top > QUEUE_PILL_SCROLL_PX;
            setShowQueuePill((prev) => (prev === next ? prev : next));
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
          ) : scoped.length === 0 && extraNeedsYou.length === 0 ? (
          <EmptyState
            mood="hello"
            title={hosts.length === 0 ? "还没有电脑加入" : "还没有运行中的会话"}
            body={hosts.length === 0 ? "前往设置 → 已配对电脑接入开发机。" : "点右上角「+」新建一个会话。"}
            action={hosts.some((h) => h.online) ? <PocketButton variant="primary" onClick={() => setCreateOpen(true)}>新建会话</PocketButton> : undefined}
          />
        ) : (
          <div className="stack" style={{ gap: 12 }}>
            {totalNeedsYou > 0 ? (
              <div className="stack" style={{ gap: 6 }}>
                <div className="mp-v3-sec-head" style={{ color: "var(--accent-text)" }}>
                  <span>需要你 · {totalNeedsYou}</span>
                </div>
                <div className="mp-v3-list" style={{ borderColor: "var(--line-pink)" }}>
                  {triage.needsYou.map((agent) => renderRow(agent, true))}
                  {extraNeedsYou.map((item) => {
                    const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.source];
                    const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
                    const itemHostName = multiHost && item.deviceId ? devices[item.deviceId]?.name ?? item.deviceId : null;
                    const itemSub = [itemHostName, item.spaceName, item.summary || actionLabel].filter(Boolean).join(" · ");
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="mp-v3-task-row"
                        data-testid={`mp-exp-needs-row-${item.id}`}
                        onClick={() => {
                          if (item.agentKey) onSelectAgent(item.agentKey, "chat");
                          else if (item.botId) openProjectBotDrawer(item.botId);
                          else onOpenAssistant?.();
                        }}
                      >
                        <span className="grow" style={{ minWidth: 0 }}>
                          <span className="row" style={{ gap: 6, minWidth: 0 }}>
                            <PocketBadge tone={item.urgency === "now" ? "warn" : "neutral"}>{sourceLabel}</PocketBadge>
                            <span className="mp-v3-task-title truncate">{item.title}</span>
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

      <CreateAgentModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        hosts={hosts}
        defaultHost={hostFilter}
        defaultSpace={null}
        onCreated={(info) => onSelectAgent(info.agentKey, defaultAgentMode)}
      />
    </div>
  );
}
