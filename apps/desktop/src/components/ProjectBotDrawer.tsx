/**
 * Desktop Project Bot Overview Strip (`ProjectOverviewStrip`) + Management Drawer (`ProjectBotDrawer`).
 * - Returns `null` when `projects.length === 0` so users without bots never see a floating empty bar.
 * - Deduplicates pending cards already displayed inline via `pbproxy:` bubbles in the conversation thread.
 * - Supports 1-tap preset templates and real Space/Host `PocketSelect` binding (with manual path fallback).
 */
import { memo, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Bot, CheckCircle2, FolderGit2, Pencil, Plus, ShieldCheck, Sparkles, Trash2, Users, X } from "lucide-react";
import { PROJECT_BOT_DEFAULT_COLORS, PROJECT_ITEM_STATUS_LABELS, parseProjectProxyMarker, type BotRoleKind, type BotTemplateId, type ProjectBotRecord } from "@herdr-pocket/protocol";
import { assistantStore } from "../lib/assistant";
import { BOT_PRESET_TEMPLATES, BOT_ROLE_KIND_LABELS, CUSTOM_SPACE_BINDING_VALUE, buildBotBindingPatch, buildSpaceBindingChoices, loadBotRooms, loadNeedsYouSnapshot, matchBotSpaceBindingChoice, openBotActivityPanel } from "../lib/botCollaborationClient";
import { retireBotTopics } from "./collabBotClient";
import {
  closeProjectBotDrawer, createProjectBot, deleteProjectBot, listProjectItems, loadProjectBotOverview,
  openProjectBotDrawer, projectBotStore, requestEnterProjectWorkspace, updateProjectBot, type ExtendedProjectBotRecord,
} from "../lib/projectBotClient";
import { buildNonZeroProjectStats } from "../lib/proxyCardState";
import { liveStore, settingsStore } from "../lib/store";
import { AssistantProjectProxyCard } from "./AssistantProjectProxyCard";
import { FeishuBotBindingCard } from "./FeishuBotBindingCard";
import { PocketBadge, PocketButton, PocketInput, PocketModal, PocketSelect, PocketSwitch, PocketTextarea, fs, useToast, type SelectOption } from "./PocketUI";
import "../styles/bot-collaboration.css";

const DRAWER_PREVIEW_ITEMS_LIMIT = 4;
const DRAWER_ITEM_TITLE_PREVIEW_CHARS = 18;

const COLOR_OPTIONS: SelectOption[] = PROJECT_BOT_DEFAULT_COLORS.map((hex, idx) => ({
  value: hex, label: ["莓红", "琥珀", "翠绿", "钴蓝", "紫罗兰", "青蓝"][idx] || hex, swatches: [hex],
}));

const ROLE_KIND_OPTIONS: SelectOption[] = [
  { value: "project", label: "项目推进" },
  { value: "reviewer", label: "代码审查" },
  { value: "specialist", label: "调研分析" },
  { value: "ops", label: "日常巡检" },
];

interface SettledApprovalReceipt {
  projectId: string;
  botName: string;
  botColor: string;
  itemId: string;
  title: string;
}

/**
 * Inline conversation-flow approval & settled-receipt container inside `AssistantView`.
 * - Renders `null` whenever zero pending `needs_you` approvals and zero settled receipts exist
 *   (0, 1, or 19 idle projects produce zero persistent bar and zero horizontal chip strip).
 * - Deduplicates against inline `pbproxy:` receipts so each `itemId` appears at most once.
 * - Morphs in-place into a compact 1-line working receipt once a displayed approval is resolved.
 */
export const ProjectOverviewStrip = memo(function ProjectOverviewStrip({
  activeSessionKey, activeAgentKey, onEnterProject,
}: {
  activeSessionKey?: string; activeAgentKey?: string; onEnterProject?: (bot: ProjectBotRecord) => void;
}) {
  const overview = projectBotStore.use((s) => s.overview);
  const threadItems = assistantStore.use((s) => s.items);
  const server = settingsStore.use((s) => s.server);
  const link = liveStore.use((s) => s.link);
  const [settledReceipts, setSettledReceipts] = useState<SettledApprovalReceipt[]>([]);

  useEffect(() => { if (server) void loadProjectBotOverview(); }, [server, link]);

  const inlineProxyItemIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of Array.isArray(threadItems) ? threadItems : []) {
      const parsed = parseProjectProxyMarker(m?.incidentKey);
      if (parsed) ids.add(parsed.itemId);
    }
    return ids;
  }, [threadItems]);

  const projects = useMemo(
    () => (Array.isArray(overview?.projects) ? overview.projects.filter((e) => Boolean(e?.bot?.projectId)) : []),
    [overview],
  );
  const needsYouCards = useMemo(
    () => projects.filter((e) => Boolean(e.latestNeedsYouItem?.itemId) && !inlineProxyItemIds.has(e.latestNeedsYouItem!.itemId)),
    [projects, inlineProxyItemIds],
  );

  // If no pending approval cards and no in-place settled working receipt exist, render ZERO DOM.
  if (!overview || projects.length === 0 || (needsYouCards.length === 0 && settledReceipts.length === 0)) {
    return null;
  }

  const totals = overview.totals;
  const nonZeroStats = buildNonZeroProjectStats(totals);
  const activeProjectId = overview.activeProjectId ?? null;
  const highlightEntry =
    needsYouCards.find((e) => e.bot.projectId === activeProjectId) ??
    needsYouCards[0] ??
    projects.find((e) => e.bot.projectId === activeProjectId) ??
    projects[0]!;

  const handleCardSettled = (bot: ProjectBotRecord, item: { itemId: string; title: string }) => {
    setSettledReceipts((prev) => [
      {
        projectId: bot.projectId,
        botName: bot.name,
        botColor: bot.color || PROJECT_BOT_DEFAULT_COLORS[0],
        itemId: item.itemId,
        title: item.title,
      },
      ...prev.filter((r) => r.itemId !== item.itemId),
    ].slice(0, 3));
  };

  if (needsYouCards.length === 0 && settledReceipts.length > 0) {
    const latest = settledReceipts[0]!;
    const settledStats = nonZeroStats.filter((s) => s.kind !== "needs_you");
    return (
      <div
        data-testid="project-overview-strip"
        data-receipt-state="settled"
        className="asst-project-overview-strip is-settled-receipt"
        role="status"
      >
        <div className="asst-approval-settled-line">
          <CheckCircle2 size={14} className="asst-approval-settled-ic" aria-hidden="true" />
          <span className="asst-approval-settled-copy truncate">
            已交由「{latest.botName}」推进 · {latest.title}
          </span>
          {settledStats.length > 0 ? (
            <span className="asst-overview-stats" aria-label="协作统计">
              {settledStats.map((seg, idx) => (
                <span key={seg.kind} className="asst-overview-stat-wrap">
                  {idx > 0 ? <span className="asst-overview-sep" aria-hidden="true">·</span> : null}
                  <span className="asst-overview-stat">{seg.label}</span>
                </span>
              ))}
            </span>
          ) : null}
          <button
            type="button"
            className="asst-proxy-text-act asst-proxy-manage-act"
            data-testid="overview-manage-project-bots-btn"
            onClick={() => openProjectBotDrawer(latest.projectId)}
          >
            管理
          </button>
          <button
            type="button"
            className="asst-approval-settled-dismiss"
            aria-label="关闭这条工作回执"
            data-testid="overview-dismiss-receipt-btn"
            onClick={() => setSettledReceipts([])}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  // Single pending approval: fuse attribution + non-zero counts + quiet "管理" into the note's own top row (zero double header).
  if (needsYouCards.length === 1) {
    const only = needsYouCards[0]!;
    return (
      <div
        data-testid="project-overview-strip"
        data-receipt-state="pending"
        className="asst-project-overview-strip is-inline-flow is-single-pending"
      >
        <div data-testid="overview-pending-cards-scroll" className="asst-project-overview-cards">
          <AssistantProjectProxyCard
            key={`${only.bot.projectId}:${only.latestNeedsYouItem!.itemId}`}
            bot={only.bot}
            item={only.latestNeedsYouItem!}
            activeSessionKey={activeSessionKey}
            activeAgentKey={activeAgentKey}
            onEnterProject={onEnterProject}
            onSettled={handleCardSettled}
            stripHeader={{
              isActiveProject: activeProjectId === only.bot.projectId,
              stats: nonZeroStats,
              onManage: () => openProjectBotDrawer(only.bot.projectId),
            }}
          />
        </div>
      </div>
    );
  }

  // Multiple pending projects: show aggregate non-zero count header (no single project mislabeling others) + per-card attribution.
  return (
    <div
      data-testid="project-overview-strip"
      data-receipt-state="pending"
      className="asst-project-overview-strip is-inline-flow is-multi-pending"
    >
      <div className="asst-approval-flow-head">
        <div className="asst-project-overview-summary">
          <span className="asst-overview-stats" aria-label="协作统计">
            {nonZeroStats.map((seg, idx) => (
              <span key={seg.kind} className="asst-overview-stat-wrap">
                {idx > 0 ? <span className="asst-overview-sep" aria-hidden="true">·</span> : null}
                <span className={`asst-overview-stat${seg.kind === "needs_you" ? " is-attention" : ""}`}>
                  {seg.label}
                </span>
              </span>
            ))}
          </span>
        </div>
        <div className="asst-project-overview-actions">
          <button
            type="button"
            className="asst-proxy-text-act asst-proxy-manage-act"
            data-testid="overview-manage-project-bots-btn"
            onClick={() => openProjectBotDrawer(highlightEntry.bot.projectId)}
          >
            管理
          </button>
        </div>
      </div>

      <div data-testid="overview-pending-cards-scroll" className="asst-project-overview-cards">
        {needsYouCards.map((entry) => (
          <AssistantProjectProxyCard
            key={`${entry.bot.projectId}:${entry.latestNeedsYouItem!.itemId}`}
            bot={entry.bot}
            item={entry.latestNeedsYouItem!}
            activeSessionKey={activeSessionKey}
            activeAgentKey={activeAgentKey}
            onEnterProject={onEnterProject}
            onSettled={handleCardSettled}
            chipMeta={{ isActiveProject: activeProjectId === entry.bot.projectId }}
          />
        ))}
      </div>
    </div>
  );
});

/** Shared modal drawer for creating, editing, switching, and removing collaboration bots. */
export const ProjectBotDrawer = memo(function ProjectBotDrawer() {
  const open = projectBotStore.use((s) => s.drawerOpen);
  if (!open) return null;
  return <ProjectBotDrawerBody />;
});

const ProjectBotDrawerBody = memo(function ProjectBotDrawerBody() {
  const toast = useToast();
  const open = true;
  const overview = projectBotStore.use((s) => s.overview);
  const selectedId = projectBotStore.use((s) => s.drawerProjectId);
  const itemsByProject = projectBotStore.use((s) => s.itemsByProject);
  const devices = liveStore.use((s) => s.devices);
  const spaces = liveStore.use((s) => s.spaces);
  const agents = liveStore.use((s) => s.agents);

  const spaceChoices = useMemo(() => buildSpaceBindingChoices(devices, spaces, agents), [devices, spaces, agents]);
  const spaceSelectOptions = useMemo<SelectOption[]>(
    () => spaceChoices.map((c) => ({ value: c.value, label: c.label, group: c.group, badge: c.badge })),
    [spaceChoices],
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState<BotTemplateId | "">(BOT_PRESET_TEMPLATES[0]!.id);
  const [bindingValue, setBindingValue] = useState<string>(CUSTOM_SPACE_BINDING_VALUE);
  const [name, setName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [roleKind, setRoleKind] = useState<BotRoleKind>("project");
  const [specialty, setSpecialty] = useState(BOT_PRESET_TEMPLATES[0]!.specialty);
  const [color, setColor] = useState<string>(PROJECT_BOT_DEFAULT_COLORS[0]);
  const [soulSummary, setSoulSummary] = useState(BOT_PRESET_TEMPLATES[0]!.soulSummary);
  const [advisorEnabled, setAdvisorEnabled] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [bindingDirty, setBindingDirty] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [feishuBotId, setFeishuBotId] = useState<string | null>(null);

  const bots = useMemo<ExtendedProjectBotRecord[]>(
    () =>
      Array.isArray(overview?.projects)
        ? overview.projects.map((p) => p?.bot as ExtendedProjectBotRecord | undefined).filter((b): b is ExtendedProjectBotRecord => Boolean(b?.projectId))
        : [],
    [overview],
  );
  const activeProjectId = overview?.activeProjectId ?? null;
  const focusedBot = bots.find((b) => b.projectId === selectedId) ?? bots[0] ?? null;
  const selectedChoice = spaceChoices.find((c) => c.value === bindingValue) ?? null;

  useEffect(() => { if (open) void loadProjectBotOverview(); }, [open]);
  useEffect(() => { if (open && focusedBot) void listProjectItems(focusedBot.projectId).catch(() => {}); }, [open, focusedBot?.projectId]);

  const resetForm = () => {
    const p = BOT_PRESET_TEMPLATES[0]!;
    setEditingId(null);
    setTemplateId(p.id);
    setBindingValue(spaceChoices.length > 1 ? spaceChoices[0]!.value : CUSTOM_SPACE_BINDING_VALUE);
    setName("");
    setRepoPath(spaceChoices.length > 1 ? spaceChoices[0]!.repoPath : "");
    setRoleKind(p.roleKind);
    setSpecialty(p.specialty);
    setColor(p.color);
    setSoulSummary(p.soulSummary);
    setAdvisorEnabled(true);
    setBindingDirty(false);
  };

  useEffect(() => {
    if (!open || editingId) return;
    if (bindingValue === CUSTOM_SPACE_BINDING_VALUE && !repoPath && spaceChoices.length > 1) {
      setBindingValue(spaceChoices[0]!.value);
      setRepoPath(spaceChoices[0]!.repoPath);
    }
  }, [open, editingId, bindingValue, repoPath, spaceChoices]);

  const applyPreset = (presetId: string) => {
    const preset = BOT_PRESET_TEMPLATES.find((p) => p.id === presetId);
    if (!preset) return;
    setTemplateId(preset.id);
    setRoleKind(preset.roleKind);
    setSpecialty(preset.specialty);
    setColor(preset.color);
    setSoulSummary(preset.soulSummary);
    if (!name.trim()) setName(preset.label);
  };

  const handleSpaceChange = (nextVal: string) => {
    setBindingValue(nextVal);
    setBindingDirty(true);
    const hit = spaceChoices.find((c) => c.value === nextVal);
    if (hit && nextVal !== CUSTOM_SPACE_BINDING_VALUE) {
      setRepoPath(hit.repoPath);
      if (!name.trim() && hit.spaceName) setName(hit.spaceName);
    }
  };

  const startEditBot = (bot: ExtendedProjectBotRecord) => {
    setEditingId(bot.projectId);
    setName(bot.name);
    setRepoPath(bot.repoPath);
    setColor(bot.color || PROJECT_BOT_DEFAULT_COLORS[0]);
    setRoleKind(bot.roleKind || "project");
    setSpecialty(bot.specialty || "");
    setSoulSummary(bot.soulSummary || "");
    setAdvisorEnabled(bot.advisorEnabled !== false);
    setTemplateId(bot.templateId || "");
    const matched = matchBotSpaceBindingChoice(bot, spaceChoices);
    setBindingValue(matched ? matched.value : CUSTOM_SPACE_BINDING_VALUE);
    setBindingDirty(false);
  };

  const handleSubmit = async () => {
    const cleanName = name.trim();
    const cleanPath = (repoPath || selectedChoice?.repoPath || "").trim();
    if (!cleanName || ((!editingId || bindingDirty) && !cleanPath)) { toast("请填写助理名称并选择工作空间或路径", true); return; }
    setSubmitting(true);
    try {
      const bindPatch = buildBotBindingPatch({
        mode: editingId ? "update" : "create",
        choice: selectedChoice,
        repoPath: cleanPath,
        bindingChanged: bindingDirty,
      });
      const basePayload = {
        name: cleanName, color, soulSummary: soulSummary.trim(), advisorEnabled,
        roleKind, specialty: specialty.trim(), ...(templateId ? { templateId } : {}), ...bindPatch,
      };
      if (editingId) {
        await updateProjectBot(editingId, basePayload);
        toast(`已保存「${cleanName}」的设置`);
      } else {
        const created = await createProjectBot({ ...basePayload, repoPath: cleanPath });
        projectBotStore.set((prev) => ({ ...prev, drawerProjectId: created.projectId }));
        toast(`已创建协作助理「${created.name}」`);
      }
      resetForm();
    } catch (err) {
      toast((err as Error).message || (editingId ? "保存助理设置失败" : "创建协作助理失败"), true);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSwitchActive = async (projectId: string) => {
    try {
      await updateProjectBot(projectId, { setActive: true });
      projectBotStore.set((prev) => ({ ...prev, drawerProjectId: projectId }));
      toast("已切换当前默认协作助理");
    } catch (err) { toast((err as Error).message || "切换失败", true); }
  };

  const handleDelete = async (projectId: string) => {
    try {
      await deleteProjectBot(projectId);
      retireBotTopics(projectId);
      void loadBotRooms({ includeDirect: true }).catch(() => {});
      void loadNeedsYouSnapshot().catch(() => {});
      setConfirmDeleteId(null);
      if (editingId === projectId) resetForm();
      toast("已移除该协作助理");
    } catch (err) { toast((err as Error).message || "移除失败", true); }
  };

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => { if (!next) closeProjectBotDrawer(); }}
      title="协作助理管理"
      subtitle="按工作空间创建专属协作助理，独立跟踪事项进展，并可按需启用只读参谋协助方案对比。"
      width={640}
    >
      <div data-testid="project-bot-drawer" style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
        <div style={{ borderRadius: 12, border: "1px solid var(--divider)", background: "var(--surface-2)", padding: 12, display: "flex", flexDirection: "column", gap: 9 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>{editingId ? "编辑协作助理" : "新建协作助理"}</strong>
            {editingId ? <PocketButton size="sm" variant="ghost" onClick={resetForm}>取消编辑</PocketButton> : null}
          </div>
          <div className="bot-preset-pills" role="group" aria-label="快捷角色模板">
            {BOT_PRESET_TEMPLATES.map((tpl) => (
              <button key={tpl.id} type="button" data-testid={`bot-preset-${tpl.id}`} className={`bot-preset-pill${templateId === tpl.id ? " is-selected" : ""}`} onClick={() => applyPreset(tpl.id)}>
                <Sparkles size={11.5} style={{ color: tpl.color }} />
                <span>{tpl.label}</span>
              </button>
            ))}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 8 }}>
            <PocketInput value={name} placeholder="助理名称（如：核心网关推进）" data-testid="project-bot-name-input" onChange={(e) => setName(e.target.value)} />
            <PocketSelect size="sm" ariaLabel="绑定工作空间或主机" placeholder="选择在线空间或手动填写路径" value={bindingValue} options={spaceSelectOptions} onValueChange={handleSpaceChange} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 8 }}>
            <PocketInput mono value={repoPath} placeholder="工作空间路径（如：/workspace/demo）" data-testid="project-bot-repo-input" onChange={(e) => { const next = e.target.value; setRepoPath(next); setBindingDirty(true); if (selectedChoice && selectedChoice.value !== CUSTOM_SPACE_BINDING_VALUE && selectedChoice.repoPath && selectedChoice.repoPath !== next) setBindingValue(CUSTOM_SPACE_BINDING_VALUE); }} />
            <PocketInput value={specialty} placeholder="擅长方向（如：拆分任务、排查边界缺陷）" data-testid="project-bot-specialty-input" onChange={(e) => setSpecialty(e.target.value)} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div style={{ minWidth: 136 }}><PocketSelect size="sm" ariaLabel="助理角色" value={roleKind} options={ROLE_KIND_OPTIONS} onValueChange={(v) => setRoleKind(v as BotRoleKind)} /></div>
            <div style={{ minWidth: 136 }}><PocketSelect size="sm" ariaLabel="助理色标" value={color} options={COLOR_OPTIONS} onValueChange={setColor} /></div>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: fs(12), color: "var(--ink)" }}>
              <PocketSwitch checked={advisorEnabled} onCheckedChange={setAdvisorEnabled} label="启用只读参谋顾问" />
              <span>启用只读参谋</span>
            </label>
          </div>
          <PocketTextarea rows={2} value={soulSummary} placeholder="分工说明与关注重点（可选）" onChange={(e) => setSoulSummary(e.target.value)} />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <PocketButton size="sm" variant="primary" disabled={submitting} data-testid="project-bot-create-btn" onClick={() => void handleSubmit()}>
              <Plus size={12.5} />
              <span>{submitting ? "保存中…" : editingId ? "保存修改" : "创建协作助理"}</span>
            </PocketButton>
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>已有协作助理 ({bots.length})</strong>
            <span style={{ fontSize: fs(11), color: "var(--faint)", display: "inline-flex", alignItems: "center", gap: 4 }}>
              <ShieldCheck size={12} />
              <span>按空间独立隔离，切换互不串话</span>
            </span>
          </div>
          {bots.length === 0 ? (
            <div style={{ fontSize: fs(12), color: "var(--muted)", padding: "8px 0" }}>还没有创建协作助理，选用上方模板即可快速创建一个专属助理。</div>
          ) : (
            bots.map((bot) => {
              const isActive = bot.projectId === activeProjectId;
              const items = Array.isArray(itemsByProject[bot.projectId]) ? itemsByProject[bot.projectId]! : [];
              const roleLabel = bot.roleKind ? (BOT_ROLE_KIND_LABELS[bot.roleKind] ?? bot.roleKind) : null;
              return (
                <div key={bot.projectId} style={{ borderRadius: 10, border: "1px solid var(--divider)", borderLeft: `3px solid ${bot.color}`, background: "var(--surface)", padding: "9px 11px", display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <FolderGit2 size={13} style={{ color: bot.color, flexShrink: 0 }} />
                      <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>{bot.name}</strong>
                      {roleLabel ? <PocketBadge tone="neutral">{roleLabel}</PocketBadge> : null}
                      {isActive ? <PocketBadge tone="pink">当前默认</PocketBadge> : null}
                      <span className="mono truncate" style={{ fontSize: fs(11), color: "var(--faint)", maxWidth: 190 }}>
                        {bot.spaceName ? `${bot.spaceName} · ${bot.repoPath}` : bot.repoPath}
                      </span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                      {!isActive ? <PocketButton size="sm" variant="soft" onClick={() => void handleSwitchActive(bot.projectId)}><span>设为默认</span></PocketButton> : null}
                      <PocketButton size="sm" variant="ghost" onClick={() => { closeProjectBotDrawer(); openBotActivityPanel(bot.projectId, "overview"); }}>
                        <Users size={12} /><span>动态</span>
                      </PocketButton>
                      <PocketButton size="sm" variant="ghost" onClick={() => { closeProjectBotDrawer(); requestEnterProjectWorkspace(bot); }}>
                        <ArrowUpRight size={12} /><span>进空间</span>
                      </PocketButton>
                      <PocketButton size="sm" variant={feishuBotId === bot.projectId ? "primary" : "ghost"} aria-label={`飞书机器人 ${bot.name}`} onClick={() => setFeishuBotId((cur) => (cur === bot.projectId ? null : bot.projectId))}>
                        <Bot size={12} /><span>飞书</span>
                      </PocketButton>
                      <PocketButton size="sm" variant="ghost" aria-label={`编辑 ${bot.name}`} onClick={() => startEditBot(bot)}><Pencil size={12} /></PocketButton>
                      <PocketButton size="sm" variant="ghost" aria-label={`移除 ${bot.name}`} onClick={() => setConfirmDeleteId((cur) => (cur === bot.projectId ? null : bot.projectId))}><Trash2 size={12} /></PocketButton>
                    </div>
                  </div>
                  {items.length > 0 ? (
                    <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                      {items.slice(0, DRAWER_PREVIEW_ITEMS_LIMIT).map((it) => (
                        <PocketBadge key={it.itemId} tone={it.status === "needs_you" ? "warn" : "neutral"}>
                          {PROJECT_ITEM_STATUS_LABELS[it.status] ?? "需要你"} · {(it.title || "").slice(0, DRAWER_ITEM_TITLE_PREVIEW_CHARS)}
                        </PocketBadge>
                      ))}
                    </div>
                  ) : null}
                  {feishuBotId === bot.projectId ? (
                    <FeishuBotBindingCard targetKind="project" botId={bot.projectId} assistantName={bot.name} assistantDesc={bot.specialty || bot.soulSummary} compact />
                  ) : null}
                  {confirmDeleteId === bot.projectId ? (
                    <div className="inline-alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontSize: fs(11.5) }}>确认移除「{bot.name}」及其事项记录？</span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <PocketButton size="sm" variant="ghost" onClick={() => setConfirmDeleteId(null)}>取消</PocketButton>
                        <PocketButton size="sm" variant="danger" onClick={() => void handleDelete(bot.projectId)}>确认移除</PocketButton>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>
    </PocketModal>
  );
});
