/**
 * Experimental Sessions Hub for H5 / HarmonyOS (`mobileUiV3`).
 * Mirrors Native `ExperimentalSessionsHub.tsx`:
 * - Clean top bar (`全部会话`, online count, tap-to-reveal search, group toggle, `+`)
 * - Multi-machine filter strip (`全部电脑` | per-host chip + `⋯` Host Action Modal)
 * - Horizontal `协作助理` strip (hidden cleanly when 0 bots)
 * - Attention-first triage: `需要你` pinned top + floating `QueuePill` (`待处理 N`) + `运行中` + `全部会话 / 空闲`
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronDown, ChevronRight, Clock, Folder, Laptop, Monitor, MoreHorizontal, Plus, Search, X } from "lucide-react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { VendorAvatar } from "../components/MascotAndVendor";
import { EmptyState, PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketModal, fs } from "../components/PocketUI";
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
const recentTs = (a: Agent) => a.statusSince ?? a.updatedAt;
const byRecent = (x: Agent, y: Agent) => recentTs(y) - recentTs(x);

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
  const assistantItems = assistantStore.use((s) => s.items);
  const projectOverview = projectBotStore.use((s) => s.overview);
  const remoteNeedsYou = botCollaborationStore.use((s) => s.needsYou);
  const rooms = botCollaborationStore.use((s) => s.rooms);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [groupBySpace, setGroupBySpace] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [showQueuePill, setShowQueuePill] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [hostActionTarget, setHostActionTarget] = useState<Device | null>(null);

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
  const all = useMemo(() => allAgents(agentsMap).filter((a) => showShells || !a.isShell), [agentsMap, showShells]);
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
  }, [pendingActions, remoteNeedsYou, triage.needsYou]);
  const botEntries = projectOverview?.projects ?? [];
  const totalNeedsYou = triage.needsYou.length + extraNeedsYou.length;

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

  const q = query.trim();

  const renderRow = (agent: Agent) => {
    const online = devices[agent.deviceId]?.online ?? false;
    const isBlocked = online && agent.status === "blocked";
    const isWorking = online && (agent.status === "working" || hasWorkingSubagents(agent));
    const badgeCls = !online ? "" : isBlocked ? " is-blocked" : isWorking ? " is-working" : agent.status === "done" ? " is-done" : "";
    const hostName = !hostFilter && hosts.length > 1 ? devices[agent.deviceId]?.name : null;
    const statusWord = agent.status !== "working" && agent.status !== "blocked" && hasWorkingSubagents(agent) ? "后台运行中" : STATUS_LABEL[agent.status];
    const sub = [agentSpace(agent), hostName, agent.preview?.trim() || statusWord].filter(Boolean).join(" · ");
    return (
      <button
        key={agent.key}
        type="button"
        className="mp-v3-task-row"
        onClick={() => openAgent(agent)}
      >
        <span className="mp-v3-avatar-wrap">
          <VendorAvatar harness={agent.harness} isShell={agent.isShell} size={36} />
          <span className={`mp-v3-status-badge${badgeCls}`} />
        </span>
        <span className="grow" style={{ minWidth: 0 }}>
          <span className="between" style={{ gap: 8 }}>
            <span className="mp-v3-task-title truncate">{agentTitle(agent)}</span>
            <span className="mp-v3-task-time num">{relTime(recentTs(agent))}</span>
          </span>
          <span className={`mp-v3-task-sub${isBlocked ? " is-blocked" : ""}`}>
            <span className="truncate">{sub}</span>
          </span>
        </span>
      </button>
    );
  };

  return (
    <div className="mp-exp-hub" data-testid="experimental-sessions-hub-web">
      <div className="mp-exp-topbar">
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="truncate" style={{ fontWeight: 800, fontSize: fs(19), color: "var(--ink)" }}>全部会话</div>
          <div className="row" style={{ gap: 6, fontSize: 12, color: "var(--muted)" }}>
            <span className={`mp-exp-online-dot${onlineHostsCount > 0 ? " is-online" : ""}`} />
            <span>{onlineHostsCount > 0 ? `${onlineHostsCount} 台电脑在线 · ${scoped.length} 个会话` : "等待电脑上线"}</span>
          </div>
        </div>
        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          <PocketIconButton tooltip={searching ? "收起搜索" : "搜索会话"} active={searching || Boolean(q)} onClick={() => setSearching((v) => { if (v) setQuery(""); return !v; })}>
            <Search size={16} />
          </PocketIconButton>
          <PocketIconButton tooltip={groupBySpace ? "按最近分组" : "按空间分组"} active={groupBySpace} onClick={() => setGroupBySpace((v) => !v)}>
            {groupBySpace ? <Folder size={16} /> : <Clock size={16} />}
          </PocketIconButton>
          <button type="button" data-tour="mp-agents-fab" className="mp-topbar-new-btn" aria-label="新建会话" onClick={() => setCreateOpen(true)}>
            <Plus size={16} />
          </button>
        </div>
      </div>

      {searching ? (
        <div className="row" style={{ gap: 6, padding: "0 14px 6px", flexShrink: 0 }}>
          <PocketInput autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={MOBILE_SEARCH_PLACEHOLDER} />
          <PocketIconButton size="sm" tooltip="取消搜索" onClick={() => { setQuery(""); setSearching(false); }}>
            <X size={14} />
          </PocketIconButton>
        </div>
      ) : null}

      {/* Multi-machine filter strip */}
      {hosts.length > 0 ? (
        <div className="mp-exp-host-strip" role="tablist" aria-label="筛选电脑">
          <button
            type="button"
            role="tab"
            aria-selected={!hostFilter}
            className={`mp-exp-host-chip${!hostFilter ? " active" : ""}`}
            onClick={() => updateSettings({ hostFilter: null })}
          >
            <span>全部电脑</span>
            <span className="num faint">{all.length}</span>
          </button>
          {hosts.map((h) => {
            const active = hostFilter === h.id;
            return (
              <div key={h.id} className={`mp-exp-host-chip${active ? " active" : ""}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="mp-exp-host-chip-main"
                  onClick={() => updateSettings({ hostFilter: active ? null : h.id })}
                >
                  <span className={`mp-exp-online-dot${h.online ? " is-online" : ""}`} />
                  <span className="truncate" style={{ maxWidth: 112 }}>{h.name}</span>
                </button>
                <button
                  type="button"
                  className="mp-exp-host-chip-more"
                  aria-label={`${h.name} 电脑操作`}
                  onClick={() => setHostActionTarget(h)}
                >
                  <MoreHorizontal size={14} />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Horizontal 协作助理 strip (hidden cleanly when 0 bots and 0 rooms) */}
      {botEntries.length > 0 || rooms.length > 0 ? (
        <div className="mp-exp-bot-strip" aria-label="协作助理">
          {botEntries.map((entry) => (
            <button
              key={entry.bot.projectId}
              type="button"
              className="mp-exp-bot-chip"
              onClick={() => openProjectBotDrawer(entry.bot.projectId)}
            >
              <span className="mp-exp-bot-dot" />
              <span className="truncate" style={{ maxWidth: 120 }}>{entry.bot.name}</span>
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
              onClick={() => {
                setWebActiveBotRoomId(room.roomId);
                onOpenAssistant?.();
              }}
            >
              <span className="mp-exp-bot-dot" />
              <span className="truncate" style={{ maxWidth: 120 }}>{room.name}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div
        ref={scrollRef}
        className="mp-scroll"
        style={{ paddingTop: 6, position: "relative" }}
        onScroll={(e) => {
          const next = e.currentTarget.scrollTop > QUEUE_PILL_SCROLL_PX;
          setShowQueuePill((prev) => (prev === next ? prev : next));
        }}
      >
        {showQueuePill && totalNeedsYou > 0 ? (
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

        {q ? (
          <MobileSmartSearchPanel
            query={query}
            agents={scoped}
            agentsMap={agentsMap}
            devices={devices}
            hostFilter={hostFilter}
            multiHost={!hostFilter && hosts.length > 1}
            onSelectSpace={(_sp, deviceId) => { updateSettings({ hostFilter: deviceId }); setQuery(""); setSearching(false); }}
            onSelectAgent={(key, tab) => onSelectAgent(key, tab)}
          />
        ) : scoped.length === 0 && extraNeedsYou.length === 0 ? (
          <EmptyState
            mood="hello"
            title={hosts.length === 0 ? "还没有电脑加入" : "还没有运行中的会话"}
            body={hosts.length === 0 ? "前往设置 → 已配对电脑扫码接入开发机。" : "点右上角「+」新建一个会话。"}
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
                  {triage.needsYou.map(renderRow)}
                  {extraNeedsYou.map((item) => {
                    const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.source];
                    const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="mp-v3-task-row"
                        onClick={() => {
                          if (item.agentKey) onSelectAgent(item.agentKey, "chat");
                          else if (item.botId) openProjectBotDrawer(item.botId);
                          else onOpenAssistant?.();
                        }}
                      >
                        <span className="grow" style={{ minWidth: 0 }}>
                          <span className="row" style={{ gap: 6 }}>
                            <PocketBadge tone={item.urgency === "now" ? "warn" : "neutral"}>{sourceLabel}</PocketBadge>
                            <span className="mp-v3-task-title truncate">{item.title}</span>
                          </span>
                          <span className="mp-v3-task-sub is-blocked">
                            <span className="truncate">{item.summary || actionLabel}</span>
                          </span>
                        </span>
                        <span style={{ fontSize: 11.5, color: "var(--accent-text)", flexShrink: 0 }}>{actionLabel}</span>
                        <ChevronRight size={16} className="faint" />
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {triage.working.length > 0 ? (
              <div className="stack" style={{ gap: 6 }}>
                <div className="mp-v3-sec-head"><span>运行中 · {triage.working.length}</span></div>
                <div className="mp-v3-list">{triage.working.map(renderRow)}</div>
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
                          <span className="grow truncate" style={{ fontWeight: 700, fontSize: 13.5, textAlign: "left" }}>{label}</span>
                          <span className="faint num" style={{ fontSize: 12 }}>{g.list.length}</span>
                          {folded ? <ChevronRight size={15} className="faint" /> : <ChevronDown size={15} className="faint" />}
                        </button>
                        {!folded ? g.list.map(renderRow) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="stack" style={{ gap: 6 }}>
                  <div className="mp-v3-sec-head"><span>空闲与全部 · {triage.rest.length}</span></div>
                  <div className="mp-v3-list">{triage.rest.map(renderRow)}</div>
                </div>
              )
            ) : null}
          </div>
        )}
      </div>

      {/* Host Action Modal */}
      <PocketModal
        open={Boolean(hostActionTarget)}
        onOpenChange={(open) => { if (!open) setHostActionTarget(null); }}
        title={hostActionTarget?.name ?? "电脑操作"}
        subtitle={hostActionTarget ? `${hostActionTarget.online ? "在线主机" : "离线主机"}` : undefined}
        width={380}
      >
        {hostActionTarget ? (
          <div className="stack" style={{ gap: 8 }}>
            <PocketButton
              variant="soft"
              disabled={!hostActionTarget.online}
              onClick={() => {
                const h = hostActionTarget;
                setHostActionTarget(null);
                void openPortalSurface(h.id, { kind: "window", title: h.name }).catch(() => {});
              }}
            >
              <Monitor size={15} />
              打开远程桌面
            </PocketButton>
            <PocketButton
              variant="ghost"
              onClick={() => {
                const h = hostActionTarget;
                setHostActionTarget(null);
                updateSettings({ hostFilter: h.id });
              }}
            >
              <Laptop size={15} />
              只看这台电脑的会话
            </PocketButton>
            <PocketButton
              variant="ghost"
              onClick={() => {
                setHostActionTarget(null);
                onOpenDevices();
              }}
            >
              管理设备与组件更新
            </PocketButton>
          </div>
        ) : null}
      </PocketModal>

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
