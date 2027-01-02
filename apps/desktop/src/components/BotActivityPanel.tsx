/**
 * Multi-bot activity & collaboration panel (`BotActivityPanel`) + calm Assistant header shortcut.
 * - Top-pinned `需要你` decision cards & blocked live sessions.
 * - Bound Space & active sessions with 1-tap jump into Work mode (toasts cleanly if no live agent is running).
 * - Multi-bot rooms never include private topics.
 * - Inline Bot Settings gear button without leaving the panel.
 */
import { memo, useEffect, useMemo, useState } from "react";
import { AlertCircle, ArrowUpRight, FolderGit2, MessagesSquare, Plus, RefreshCw, Settings, SlidersHorizontal, Terminal, Users } from "lucide-react";
import { BOT_OWNER_OPERATIONS, PROJECT_BOT_DEFAULT_COLORS, type Agent, type BotRoleKind } from "@herdr-pocket/protocol";
import { canUseChatUi } from "../shell/agentInfo";
import {
  BOT_ROLE_KIND_LABELS, CUSTOM_SPACE_BINDING_VALUE, NEEDS_YOU_DEFAULT_ACTIONS, NEEDS_YOU_SOURCE_LABELS,
  botCollaborationStore, buildBotBindingPatch, buildSpaceBindingChoices, closeBotActivityPanel, loadBotRooms, loadNeedsYouSnapshot,
  matchBotSpaceBindingChoice, matchLiveAgentsForBot, openBotActivityPanel, setBotActivityPanelTab, type NeedsYouItem,
} from "../lib/botCollaborationClient";
import { listProjectItems, loadProjectBotOverview, observeRemovedBots, openProjectBotDrawer, projectBotStore, updateProjectBot, type ExtendedProjectBotRecord } from "../lib/projectBotClient";
import { assistantStore } from "../lib/assistant";
import { agentSpace, liveStore } from "../lib/store";
import { openAgentTab, setSelectedSpace, setWorkbenchMode } from "../shell/shellStore";
import { AssistantProjectProxyCard } from "./AssistantProjectProxyCard";
import { retireBotTopics } from "./collabBotClient";
import { CollabBotConfigPanel } from "./CollabBotConfigPanel";
import { CollabBotRoster } from "./CollabBotRoster";
import { openBotDirectSideSurface } from "../lib/botLifecycle";
import { CollabGroupStage, isGroup } from "./CollabGroupStage";
import { FluidSegThumb } from "./FluidSegThumb";
import { PocketBadge, PocketButton, PocketInput, PocketModal, PocketSelect, PocketSwitch, PocketTextarea, fs, useToast, type SelectOption } from "./PocketUI";
import "../styles/bot-collaboration.css";

const ROLE_KIND_OPTIONS: SelectOption[] = [
  { value: "project", label: "项目推进" },
  { value: "reviewer", label: "代码审查" },
  { value: "specialist", label: "调研分析" },
  { value: "ops", label: "日常巡检" },
];

const COLOR_OPTIONS: SelectOption[] = PROJECT_BOT_DEFAULT_COLORS.map((hex, idx) => ({
  value: hex, label: ["莓红", "琥珀", "翠绿", "钴蓝", "紫罗兰", "青蓝"][idx] || hex, swatches: [hex],
}));

/** Calm header button rendered next to `记忆` in `AssistantView` (never floating over chat). */
export const AssistantTeamHeaderButton = memo(function AssistantTeamHeaderButton({
  compact = true,
}: {
  compact?: boolean;
}) {
  const overview = projectBotStore.use((s) => s.overview);
  const needsYou = botCollaborationStore.use((s) => s.needsYou);
  const botCount = overview?.projects?.length ?? 0;
  const urgentCount = Math.max(overview?.totals?.needs_you ?? 0, needsYou?.nowCount ?? 0);
  if (botCount === 0 && urgentCount === 0) return null;
  const label = urgentCount > 0 ? "需要你" : "团队";
  if (!compact) {
    return (
      <PocketButton size="sm" variant="soft" data-testid="assistant-team-shortcut" onClick={() => openBotActivityPanel(null, "overview")}>
        <Users size={13} />
        <span>{urgentCount > 0 ? `${label} ${urgentCount}` : `${label} ${botCount}`}</span>
      </PocketButton>
    );
  }
  return (
    <button
      type="button"
      className={`asst-team-shortcut${urgentCount > 0 ? " has-urgent" : ""}`}
      data-testid="assistant-team-shortcut"
      title={urgentCount > 0 ? `查看 ${urgentCount} 项需要你处理的事项` : `打开协作助理团队（${botCount} 位）`}
      onClick={() => openBotActivityPanel(null, "overview")}
    >
      <Users size={13} />
      <span>{label}</span>
      {urgentCount > 0 ? <span className="asst-team-shortcut-count">{urgentCount}</span> : null}
    </button>
  );
});

export const BotActivityPanel = memo(function BotActivityPanel() {
  useEffect(() => observeRemovedBots(retireBotTopics), []);
  const receipt = assistantStore.use(s => {
    const last = s.items.at(-1);
    return last?.role === "assistant" && last.traceSteps?.some(step =>
      step.status === "done" && step.kind === "project" && BOT_OWNER_OPERATIONS.some(id => step.id === id)) ? last.id : undefined;
  });
  useEffect(() => {
    if (!receipt) return;
    void loadProjectBotOverview();
    void loadBotRooms({ includeDirect: true }).catch(() => {});
    void loadNeedsYouSnapshot().catch(() => {});
  }, [receipt]);
  const open = botCollaborationStore.use((s) => s.panelOpen);
  if (!open) return null;
  return <BotActivityPanelBody />;
});

const BotActivityPanelBody = memo(function BotActivityPanelBody() {
  const toast = useToast();
  const open = true;
  const tab = botCollaborationStore.use((s) => s.panelTab);
  const panelBotId = botCollaborationStore.use((s) => s.panelBotId);
  const needsYou = botCollaborationStore.use((s) => s.needsYou);
  const roomsCount = botCollaborationStore.use(s => s.rooms.filter(isGroup).length);
  const [panel, setPanel] = useState<"new" | { id: string }>();
  const enter = (id: string) => {
    setPanel(undefined);
    closeBotActivityPanel();
    setWorkbenchMode("assistant");
    openBotDirectSideSurface(id, "chat");
  };

  const overview = projectBotStore.use((s) => s.overview);
  const itemsByProject = projectBotStore.use((s) => s.itemsByProject);
  const devices = liveStore.use((s) => s.devices);
  const spaces = liveStore.use((s) => s.spaces);
  const agents = liveStore.use((s) => s.agents);

  const bots = useMemo<ExtendedProjectBotRecord[]>(
    () =>
      Array.isArray(overview?.projects)
        ? overview.projects.map((p) => p?.bot as ExtendedProjectBotRecord | undefined).filter((b): b is ExtendedProjectBotRecord => Boolean(b?.projectId))
        : [],
    [overview],
  );
  const focusedBot = useMemo(() => bots.find((b) => b.projectId === panelBotId) ?? bots[0] ?? null, [bots, panelBotId]);
  const focusedEntry = useMemo(() => (focusedBot ? overview?.projects.find((p) => p.bot.projectId === focusedBot.projectId) ?? null : null), [overview, focusedBot]);
  const spaceChoices = useMemo(() => buildSpaceBindingChoices(devices, spaces, agents), [devices, spaces, agents]);
  const spaceSelectOptions = useMemo<SelectOption[]>(() => spaceChoices.map((c) => ({ value: c.value, label: c.label, group: c.group, badge: c.badge })), [spaceChoices]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editName, setEditName] = useState("");
  const [editRoleKind, setEditRoleKind] = useState<BotRoleKind>("project");
  const [editSpecialty, setEditSpecialty] = useState("");
  const [editColor, setEditColor] = useState<string>(PROJECT_BOT_DEFAULT_COLORS[0]);
  const [editBinding, setEditBinding] = useState<string>(CUSTOM_SPACE_BINDING_VALUE);
  const [editRepoPath, setEditRepoPath] = useState("");
  const [editSoul, setEditSoul] = useState("");
  const [editAdvisor, setEditAdvisor] = useState(true);
  const [editBindingDirty, setEditBindingDirty] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  useEffect(() => {
    if (!open) return;
    void loadProjectBotOverview();
    void loadNeedsYouSnapshot();
    void loadBotRooms();
  }, [open]);

  useEffect(() => { if (open && focusedBot) void listProjectItems(focusedBot.projectId).catch(() => {}); }, [open, focusedBot?.projectId]);

  useEffect(() => {
    if (!focusedBot || !settingsOpen) return;
    setEditName(focusedBot.name);
    setEditRoleKind(focusedBot.roleKind || "project");
    setEditSpecialty(focusedBot.specialty || "");
    setEditColor(focusedBot.color || PROJECT_BOT_DEFAULT_COLORS[0]);
    setEditRepoPath(focusedBot.repoPath || "");
    setEditSoul(focusedBot.soulSummary || "");
    setEditAdvisor(focusedBot.advisorEnabled !== false);
    const matched = matchBotSpaceBindingChoice(focusedBot, spaceChoices);
    setEditBinding(matched ? matched.value : CUSTOM_SPACE_BINDING_VALUE);
    setEditBindingDirty(false);
  }, [focusedBot, settingsOpen, spaceChoices]);

  const botNeedsYouItems = useMemo(() => {
    if (!focusedBot) return [];
    const pending = (itemsByProject[focusedBot.projectId] ?? []).filter((it) => it.status === "needs_you");
    return pending.length > 0 ? pending : focusedEntry?.latestNeedsYouItem ? [focusedEntry.latestNeedsYouItem] : [];
  }, [focusedBot, itemsByProject, focusedEntry]);

  const boundAgents = useMemo<Agent[]>(() => (focusedBot ? matchLiveAgentsForBot(focusedBot, agents) : []), [focusedBot, agents]);
  const extraNeedsYouItems = useMemo<NeedsYouItem[]>(() => {
    const shownProxyIds = new Set(botNeedsYouItems.map((it) => it.itemId));
    return (needsYou?.items ?? []).filter(
      (it) => !(it.source === "bot_decision" && it.itemId && shownProxyIds.has(it.itemId)),
    );
  }, [botNeedsYouItems, needsYou]);
  const totalVisibleNeedsYou = botNeedsYouItems.length + extraNeedsYouItems.length;

  const jumpToAgent = (agent: Agent) => {
    setWorkbenchMode("work");
    const sp = agentSpace(agent);
    if (agent.deviceId && sp) setSelectedSpace(`${agent.deviceId}\u0000${sp}`);
    openAgentTab(agent.key, canUseChatUi(agent) ? "chat" : "term");
    closeBotActivityPanel();
  };

  const handleNeedsYouAction = (item: NeedsYouItem) => {
    const liveAgent = item.agentKey ? Object.values(agents).flat().find((a) => a.key === item.agentKey) : undefined;
    if (liveAgent) { jumpToAgent(liveAgent); return; }
    const targetBot = item.botId ? bots.find((b) => b.projectId === item.botId) : undefined;
    if (targetBot) {
      if (focusedBot?.projectId === targetBot.projectId) jumpToBoundSpace(targetBot);
      else botCollaborationStore.set((prev) => ({ ...prev, panelBotId: targetBot.projectId }));
      return;
    }
    closeBotActivityPanel();
  };

  const jumpToBoundSpace = (bot: ExtendedProjectBotRecord) => {
    setWorkbenchMode("work");
    const hitSpace = boundAgents[0] ? agentSpace(boundAgents[0]) : undefined;
    const spaceKey = bot.deviceId && bot.spaceName
      ? `${bot.deviceId}\u0000${bot.spaceName}`
      : boundAgents[0]?.deviceId && hitSpace ? `${boundAgents[0].deviceId}\u0000${hitSpace}` : null;
    if (spaceKey) setSelectedSpace(spaceKey);
    if (boundAgents[0]) {
      openAgentTab(boundAgents[0].key, canUseChatUi(boundAgents[0]) ? "chat" : "term");
      closeBotActivityPanel();
      return;
    }
    closeBotActivityPanel();
    toast(`「${bot.name}」对应空间暂无运行中的会话，已切换到工作台`);
  };

  const handleSaveInlineSettings = async () => {
    if (!focusedBot) return;
    if (!editName.trim() || (editBindingDirty && !editRepoPath.trim())) { toast("请填写助理名称与空间路径", true); return; }
    setSavingSettings(true);
    try {
      const choice = spaceChoices.find((c) => c.value === editBinding);
      await updateProjectBot(focusedBot.projectId, {
        name: editName.trim(), roleKind: editRoleKind, specialty: editSpecialty.trim(),
        color: editColor, soulSummary: editSoul.trim(), advisorEnabled: editAdvisor,
        ...buildBotBindingPatch({ mode: "update", choice, repoPath: editRepoPath, bindingChanged: editBindingDirty }),
      });
      setSettingsOpen(false);
      toast(`已更新「${editName.trim()}」的设置`);
    } catch (err) { toast((err as Error).message || "保存设置失败", true); } finally { setSavingSettings(false); }
  };

  return (
    <PocketModal
      open={open}
      className="cb-activity"
      onOpenChange={(next) => { if (!next) closeBotActivityPanel(); }}
      title="协作助理与多助理房间"
      subtitle="查看待确认事项、进入绑定空间，或邀请多位助理一起讨论。"
      width={720}
    >
      <div className="bot-activity-root" data-testid="bot-activity-panel">
        {panel === "new" && <CollabBotRoster create enter={enter} close={() => setPanel(undefined)} />}
        {panel && panel !== "new" && panel.id === focusedBot?.projectId && <CollabBotConfigPanel key={focusedBot.projectId}
          botId={focusedBot.projectId} onClose={() => setPanel(undefined)} onRemoved={() => setSettingsOpen(false)} />}
        <div className="bot-activity-tabs">
          <div className="v3-mode-switch" data-fluid-thumb="1" role="tablist" aria-label="协作视图切换">
            <FluidSegThumb activeKey={tab} activeSelector=".v3-mode-btn.on" insetPx={0} className="v3-seg-thumb" />
            <button type="button" role="tab" aria-selected={tab === "overview"} data-testid="bot-panel-tab-overview" className={`v3-mode-btn v3-pane-mode-text${tab === "overview" ? " on" : ""}`} onClick={() => setBotActivityPanelTab("overview")}><span>助理动态</span></button>
            <button type="button" role="tab" aria-selected={tab === "rooms"} data-testid="bot-panel-tab-rooms" className={`v3-mode-btn v3-pane-mode-text${tab === "rooms" ? " on" : ""}`} onClick={() => setBotActivityPanelTab("rooms")}><span>协作房间 ({roomsCount})</span></button>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <PocketButton variant="ghost" className="cb-action" onClick={() => setPanel("new")}><Plus size={16} />独立助理</PocketButton>
            <PocketButton size="sm" variant="soft" data-testid="bot-panel-manage-btn" aria-label="新建 / 管理助理" onClick={() => { closeBotActivityPanel(); openProjectBotDrawer(focusedBot?.projectId ?? null); }}>
              <Plus size={12} /><span><span className="cb-manage-prefix">新建 / </span>管理助理</span>
            </PocketButton>
            <PocketButton size="sm" variant="ghost" aria-label="刷新协作状态" onClick={() => { void loadProjectBotOverview(); void loadNeedsYouSnapshot(); void loadBotRooms(); }}>
              <RefreshCw size={12.5} />
            </PocketButton>
          </div>
        </div>

        {tab === "overview" ? (
          <>
            {bots.length > 0 ? (
              <div className="bot-room-chip-bar" role="group" aria-label="选择协作助理">
                {bots.map((bot) => {
                  const pendingCount = overview?.projects.find((p) => p.bot.projectId === bot.projectId)?.counts?.needs_you ?? 0;
                  return (
                    <PocketButton key={bot.projectId} size="sm" variant={focusedBot?.projectId === bot.projectId ? "primary" : "soft"} data-testid={`bot-panel-chip-${bot.projectId}`} onClick={() => { setSettingsOpen(false); botCollaborationStore.set((prev) => ({ ...prev, panelBotId: bot.projectId })); }}>
                      <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: 99, background: bot.color }} />
                      <span className="truncate" style={{ maxWidth: 120 }}>{bot.name}</span>
                      {pendingCount > 0 ? <span className="mono">({pendingCount})</span> : null}
                    </PocketButton>
                  );
                })}
                {focusedBot && <>
                  <PocketButton variant="soft" className="cb-action" onClick={() => enter(focusedBot.projectId)}>
                    <MessagesSquare size={16} />直聊
                  </PocketButton>
                  <PocketButton variant="ghost" className="cb-action" onClick={() => setPanel({ id: focusedBot.projectId })}>
                    <SlidersHorizontal size={16} />能力档案
                  </PocketButton>
                </>}
                {focusedBot ? (
                  <PocketButton size="sm" variant={settingsOpen ? "primary" : "ghost"} data-testid="bot-panel-inline-settings-btn" aria-label="编辑当前助理设置" onClick={() => setSettingsOpen((v) => !v)}>
                    <Settings size={12.5} /><span>设置</span>
                  </PocketButton>
                ) : null}
              </div>
            ) : (
              <div className="bot-activity-section"><div style={{ fontSize: fs(12.5), color: "var(--muted)" }}>还没有协作助理，点击右上角「新建 / 管理助理」即可按工作空间快速创建。</div></div>
            )}

            {focusedBot && settingsOpen ? (
              <div className="bot-activity-section" data-testid="bot-panel-inline-settings-form">
                <div className="bot-activity-section-head">
                  <span className="bot-activity-section-title"><Settings size={13} /><span>编辑「{focusedBot.name}」设置</span></span>
                  <PocketButton size="sm" variant="ghost" onClick={() => setSettingsOpen(false)}>收起</PocketButton>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8 }}>
                  <PocketInput value={editName} placeholder="助理名称" onChange={(e) => setEditName(e.target.value)} />
                  <PocketSelect size="sm" ariaLabel="绑定空间" value={editBinding} options={spaceSelectOptions} onValueChange={(v) => { setEditBinding(v); setEditBindingDirty(true); const hit = spaceChoices.find((c) => c.value === v); if (hit && v !== CUSTOM_SPACE_BINDING_VALUE) setEditRepoPath(hit.repoPath); }} />
                  <PocketInput mono value={editRepoPath} placeholder="空间路径" onChange={(e) => { const next = e.target.value; setEditRepoPath(next); setEditBindingDirty(true); const cur = spaceChoices.find((c) => c.value === editBinding); if (cur && cur.value !== CUSTOM_SPACE_BINDING_VALUE && cur.repoPath && cur.repoPath !== next) setEditBinding(CUSTOM_SPACE_BINDING_VALUE); }} />
                  <PocketInput value={editSpecialty} placeholder="擅长方向" onChange={(e) => setEditSpecialty(e.target.value)} />
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ minWidth: 130 }}><PocketSelect size="sm" ariaLabel="助理角色" value={editRoleKind} options={ROLE_KIND_OPTIONS} onValueChange={(v) => setEditRoleKind(v as BotRoleKind)} /></div>
                  <div style={{ minWidth: 130 }}><PocketSelect size="sm" ariaLabel="助理色标" value={editColor} options={COLOR_OPTIONS} onValueChange={setEditColor} /></div>
                  <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: fs(12), color: "var(--ink)" }}>
                    <PocketSwitch checked={editAdvisor} onCheckedChange={setEditAdvisor} label="启用只读参谋" /><span>启用只读参谋</span>
                  </label>
                </div>
                <PocketTextarea rows={2} value={editSoul} placeholder="职责说明" onChange={(e) => setEditSoul(e.target.value)} />
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                  <PocketButton size="sm" variant="primary" disabled={savingSettings} onClick={() => void handleSaveInlineSettings()}><span>{savingSettings ? "保存中…" : "保存设置"}</span></PocketButton>
                </div>
              </div>
            ) : null}

            <div className="bot-activity-section" data-testid="bot-panel-needs-you-section">
              <div className="bot-activity-section-head">
                <span className="bot-activity-section-title">
                  <AlertCircle size={13.5} style={{ color: "var(--accent-text)" }} />
                  <span>需要你确认</span>
                  <PocketBadge tone={totalVisibleNeedsYou > 0 ? "warn" : "neutral"}>{totalVisibleNeedsYou}</PocketBadge>
                </span>
              </div>
              {focusedBot && botNeedsYouItems.length > 0
                ? botNeedsYouItems.map((it) => <AssistantProjectProxyCard key={`${focusedBot.projectId}:${it.itemId}`} bot={focusedBot} item={it} onEnterProject={(b) => jumpToBoundSpace(b as ExtendedProjectBotRecord)} />)
                : extraNeedsYouItems.length === 0 ? <div style={{ fontSize: fs(12), color: "var(--muted)" }}>当前没有等待你拍板的事项。</div> : null}
              {extraNeedsYouItems.map((item) => {
                const matchedBot = item.botId ? bots.find((b) => b.projectId === item.botId) : undefined;
                const sourceLabel = NEEDS_YOU_SOURCE_LABELS[item.source];
                const actionLabel = item.actionLabel || NEEDS_YOU_DEFAULT_ACTIONS[item.source];
                const metaText = [matchedBot?.name || item.botName, item.spaceName, item.summary].filter(Boolean).join(" · ");
                return (
                  <div key={item.id} className="bot-activity-session-row" data-testid={`bot-needs-you-item-${item.source}`}>
                    <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <PocketBadge tone={item.urgency === "now" ? "warn" : "neutral"}>{sourceLabel}</PocketBadge>
                        <strong className="truncate" style={{ fontSize: fs(12.5), color: "var(--ink)" }}>{item.title}</strong>
                      </div>
                      {metaText ? <span className="truncate" style={{ fontSize: fs(11.5), color: "var(--muted)" }}>{metaText}</span> : null}
                    </div>
                    <PocketButton size="sm" variant="soft" onClick={() => handleNeedsYouAction(item)}>
                      <ArrowUpRight size={12} /><span>{actionLabel}</span>
                    </PocketButton>
                  </div>
                );
              })}
            </div>

            {focusedBot ? (
              <div className="bot-activity-section" data-testid="bot-panel-bound-space-section">
                <div className="bot-activity-section-head">
                  <span className="bot-activity-section-title">
                    <FolderGit2 size={13.5} style={{ color: focusedBot.color }} />
                    <span>绑定空间与活跃会话</span>
                    {focusedBot.roleKind ? <PocketBadge tone="neutral">{BOT_ROLE_KIND_LABELS[focusedBot.roleKind] ?? focusedBot.roleKind}</PocketBadge> : null}
                  </span>
                  <PocketButton size="sm" variant="primary" data-testid="bot-panel-jump-space-btn" onClick={() => jumpToBoundSpace(focusedBot)}>
                    <ArrowUpRight size={12.5} /><span>一键进入空间</span>
                  </PocketButton>
                </div>
                <div className="mono truncate" style={{ fontSize: fs(11.5), color: "var(--muted)" }}>
                  {focusedBot.spaceName ? `${focusedBot.spaceName} · ${focusedBot.repoPath}` : focusedBot.repoPath}
                </div>
                {boundAgents.length === 0 ? (
                  <div style={{ fontSize: fs(12), color: "var(--muted)" }}>该空间暂无运行中的终端会话，点击「一键进入空间」可切回工作台新建会话。</div>
                ) : boundAgents.map((a) => (
                  <div key={a.key} className="bot-activity-session-row">
                    <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <Terminal size={13} style={{ color: "var(--muted)", flexShrink: 0 }} />
                      <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
                        <strong className="truncate" style={{ fontSize: fs(12), color: "var(--ink)" }}>{a.title || a.localId}</strong>
                        <span className="mono truncate" style={{ fontSize: fs(11), color: "var(--faint)" }}>{a.cwd || a.where || agentSpace(a) || ""}</span>
                      </div>
                    </div>
                    <PocketButton size="sm" variant="soft" onClick={() => jumpToAgent(a)}><ArrowUpRight size={12} /><span>直达会话</span></PocketButton>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <CollabGroupStage bots={bots} />
        )}
      </div>
    </PocketModal>
  );
});
