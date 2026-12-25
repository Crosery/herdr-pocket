/**
 * Desktop Project Manager Overview Bar (`ProjectOverviewStrip`) + Management Drawer (`ProjectBotDrawer`).
 * - Height-bounded scrollable pending-decision container (auto-collapsed summary strip when >1 card).
 * - Deduplicates pending cards already displayed inline via `pbproxy:` bubbles in the conversation thread.
 * - Highlights `overview.activeProjectId` and defensively guards against malformed/partial payloads.
 */
import { memo, useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Briefcase,
  ChevronDown,
  ChevronUp,
  FolderGit2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  PROJECT_BOT_DEFAULT_COLORS,
  PROJECT_BOT_ROLE_LABEL,
  PROJECT_ITEM_STATUS_LABELS,
  parseProjectProxyMarker,
  type ProjectBotRecord,
} from "@herdr-pocket/protocol";
import { assistantStore } from "../lib/assistant";
import {
  closeProjectBotDrawer,
  createProjectBot,
  deleteProjectBot,
  listProjectItems,
  loadProjectBotOverview,
  openProjectBotDrawer,
  projectBotStore,
  requestEnterProjectWorkspace,
  updateProjectBot,
} from "../lib/projectBotClient";
import { liveStore, settingsStore } from "../lib/store";
import { AssistantProjectProxyCard } from "./AssistantProjectProxyCard";
import {
  PocketBadge,
  PocketButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  PocketSwitch,
  PocketTextarea,
  fs,
  useToast,
} from "./PocketUI";

const OVERVIEW_CARDS_MAX_HEIGHT_PX = 340;
const OVERVIEW_AUTO_EXPAND_MAX_CARDS = 1;
const DRAWER_PREVIEW_ITEMS_LIMIT = 4;
const DRAWER_ITEM_TITLE_PREVIEW_CHARS = 18;

const COLOR_OPTIONS = PROJECT_BOT_DEFAULT_COLORS.map((hex, idx) => ({
  value: hex,
  label: ["莓红", "琥珀", "翠绿", "钴蓝", "紫罗兰", "青蓝"][idx] || hex,
  swatches: [hex],
}));

/** Top 60-second zero-LLM cross-project overview bar rendered inside `AssistantView`. */
export const ProjectOverviewStrip = memo(function ProjectOverviewStrip({
  activeSessionKey,
  activeAgentKey,
  onEnterProject,
}: {
  activeSessionKey?: string;
  activeAgentKey?: string;
  onEnterProject?: (bot: ProjectBotRecord) => void;
}) {
  const overview = projectBotStore.use((s) => s.overview);
  const loading = projectBotStore.use((s) => s.loading);
  const threadItems = assistantStore.use((s) => s.items);
  const server = settingsStore.use((s) => s.server);
  const link = liveStore.use((s) => s.link);
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);

  useEffect(() => {
    if (server) void loadProjectBotOverview();
  }, [server, link]);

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

  const visibleEntries = useMemo(() => {
    if (!selectedProjectId) return projects;
    return projects.filter((e) => e.bot.projectId === selectedProjectId);
  }, [projects, selectedProjectId]);

  const needsYouCards = useMemo(
    () =>
      visibleEntries.filter(
        (e) => Boolean(e.latestNeedsYouItem?.itemId) && !inlineProxyItemIds.has(e.latestNeedsYouItem!.itemId),
      ),
    [visibleEntries, inlineProxyItemIds],
  );

  const cardsExpanded = userExpanded !== null ? userExpanded : needsYouCards.length <= OVERVIEW_AUTO_EXPAND_MAX_CARDS;
  const totals = overview?.totals;
  const activeProjectId = overview?.activeProjectId ?? null;

  return (
    <div
      data-testid="project-overview-strip"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: "8px 14px 4px",
        width: "100%",
        maxWidth: 920,
        margin: "0 auto",
        boxSizing: "border-box",
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          padding: "7px 10px",
          borderRadius: 12,
          border: "1px solid var(--divider)",
          background: "var(--surface)",
          minWidth: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0 }}>
          <Briefcase size={13.5} style={{ color: "var(--accent-text)", flexShrink: 0 }} />
          <strong style={{ fontSize: fs(12), color: "var(--ink)" }}>项目总览</strong>
          <span style={{ fontSize: fs(11), color: "var(--faint)" }}>60 秒零模型消耗</span>
          {projects.length > 0 ? (
            <>
              <PocketBadge tone={totals && totals.needs_you > 0 ? "warn" : "neutral"}>
                需要你 {totals?.needs_you ?? 0}
              </PocketBadge>
              <PocketBadge tone="pink">工作中 {totals?.working ?? 0}</PocketBadge>
              <PocketBadge tone="mint">已完成 {totals?.done ?? 0}</PocketBadge>
            </>
          ) : (
            <span style={{ fontSize: fs(11.5), color: "var(--muted)" }}>暂无项目经理</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {projects.map((entry) => {
            const isSelected = selectedProjectId === entry.bot.projectId;
            const isActiveProject = activeProjectId === entry.bot.projectId;
            return (
              <PocketButton
                key={entry.bot.projectId}
                size="sm"
                variant={isSelected ? "primary" : "soft"}
                data-testid={`overview-project-chip-${entry.bot.projectId}`}
                data-active-project={isActiveProject ? "true" : "false"}
                style={isActiveProject && !isSelected ? { borderColor: "var(--line-pink)", boxShadow: "inset 0 0 0 1px var(--line-pink)" } : undefined}
                onClick={() => setSelectedProjectId((cur) => (cur === entry.bot.projectId ? null : entry.bot.projectId))}
              >
                <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: 99, background: entry.bot.color, flexShrink: 0 }} />
                <span className="truncate" style={{ maxWidth: 120 }}>{entry.bot.name}</span>
                {isActiveProject ? <span style={{ fontSize: fs(10), opacity: 0.85 }}>当前</span> : null}
              </PocketButton>
            );
          })}
          {needsYouCards.length > 0 ? (
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="overview-toggle-cards-btn"
              onClick={() => setUserExpanded(!cardsExpanded)}
            >
              {cardsExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              <span>{cardsExpanded ? "收起代理卡" : `展开待拍板 (${needsYouCards.length})`}</span>
            </PocketButton>
          ) : null}
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="overview-manage-project-bots-btn"
            onClick={() => openProjectBotDrawer(selectedProjectId)}
          >
            <Plus size={12} />
            <span>管理 / 新建项目经理</span>
          </PocketButton>
          <PocketButton
            size="sm"
            variant="ghost"
            aria-label="刷新项目总览"
            disabled={loading}
            onClick={() => void loadProjectBotOverview()}
          >
            <RefreshCw size={12} />
          </PocketButton>
        </div>
      </div>

      {cardsExpanded && needsYouCards.length > 0 ? (
        <div
          data-testid="overview-pending-cards-scroll"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            minWidth: 0,
            maxHeight: OVERVIEW_CARDS_MAX_HEIGHT_PX,
            overflowY: "auto",
          }}
        >
          {needsYouCards.map((entry) => (
            <AssistantProjectProxyCard
              key={`${entry.bot.projectId}:${entry.latestNeedsYouItem!.itemId}`}
              bot={entry.bot}
              item={entry.latestNeedsYouItem!}
              activeSessionKey={activeSessionKey}
              activeAgentKey={activeAgentKey}
              onEnterProject={onEnterProject}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
});

/** Modal drawer mounted in DesktopShell for creating, switching, and managing per-project PMs. */
export const ProjectBotDrawer = memo(function ProjectBotDrawer() {
  const toast = useToast();
  const open = projectBotStore.use((s) => s.drawerOpen);
  const overview = projectBotStore.use((s) => s.overview);
  const selectedId = projectBotStore.use((s) => s.drawerProjectId);
  const itemsByProject = projectBotStore.use((s) => s.itemsByProject);

  const [name, setName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [color, setColor] = useState<string>(PROJECT_BOT_DEFAULT_COLORS[0]);
  const [soulSummary, setSoulSummary] = useState("");
  const [advisorEnabled, setAdvisorEnabled] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const bots = useMemo(
    () => (Array.isArray(overview?.projects) ? overview.projects.map((p) => p?.bot).filter((b): b is ProjectBotRecord => Boolean(b?.projectId)) : []),
    [overview],
  );
  const activeProjectId = overview?.activeProjectId ?? null;
  const focusedBot = bots.find((b) => b.projectId === selectedId) ?? bots[0] ?? null;

  useEffect(() => {
    if (!open) return;
    void loadProjectBotOverview();
  }, [open]);

  useEffect(() => {
    if (!open || !focusedBot) return;
    void listProjectItems(focusedBot.projectId).catch(() => {});
  }, [open, focusedBot?.projectId]);

  const handleCreate = async () => {
    if (!name.trim() || !repoPath.trim()) {
      toast("请填写项目名称与仓库路径", true);
      return;
    }
    setSubmitting(true);
    try {
      const created = await createProjectBot({
        name: name.trim(),
        repoPath: repoPath.trim(),
        color,
        soulSummary: soulSummary.trim(),
        advisorEnabled,
      });
      setName("");
      setRepoPath("");
      setSoulSummary("");
      projectBotStore.set((prev) => ({ ...prev, drawerProjectId: created.projectId }));
      toast(`已创建「${created.name}」${PROJECT_BOT_ROLE_LABEL}`);
    } catch (err) {
      toast((err as Error).message || "创建项目经理失败", true);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSwitchActive = async (projectId: string) => {
    try {
      await updateProjectBot(projectId, { setActive: true });
      projectBotStore.set((prev) => ({ ...prev, drawerProjectId: projectId }));
      toast("已切换当前项目，并自动清空临时密钥授权");
    } catch (err) {
      toast((err as Error).message || "切换项目失败", true);
    }
  };

  const handleDelete = async (projectId: string) => {
    try {
      await deleteProjectBot(projectId);
      setConfirmDeleteId(null);
      toast("已移除该项目经理");
    } catch (err) {
      toast((err as Error).message || "移除失败", true);
    }
  };

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => { if (!next) closeProjectBotDrawer(); }}
      title="项目经理与只读顾问"
      subtitle="一项目一产品经理，切换项目自动清空临时密钥授权，顾问严格只读不改代码不审批。"
      width={620}
    >
      <div data-testid="project-bot-drawer" style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
        <div
          style={{
            borderRadius: 12,
            border: "1px solid var(--divider)",
            background: "var(--surface-2)",
            padding: 12,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>新建项目经理</strong>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 8 }}>
            <PocketInput value={name} placeholder="项目名称（如：核心网关）" data-testid="project-bot-name-input" onChange={(e) => setName(e.target.value)} />
            <PocketInput mono value={repoPath} placeholder="仓库路径（如：/workspace/demo）" data-testid="project-bot-repo-input" onChange={(e) => setRepoPath(e.target.value)} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div style={{ minWidth: 160 }}>
              <PocketSelect size="sm" ariaLabel="项目色标" value={color} options={COLOR_OPTIONS} onValueChange={setColor} />
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: fs(12), color: "var(--ink)" }}>
              <PocketSwitch checked={advisorEnabled} onCheckedChange={setAdvisorEnabled} label="启用只读参谋顾问" />
              <span>启用只读顾问</span>
            </label>
          </div>
          <PocketTextarea rows={2} value={soulSummary} placeholder="项目边界与职责简述（可选，不塞入主助理上下文）" onChange={(e) => setSoulSummary(e.target.value)} />
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <PocketButton size="sm" variant="primary" disabled={submitting} data-testid="project-bot-create-btn" onClick={() => void handleCreate()}>
              <Plus size={12.5} />
              <span>{submitting ? "创建中…" : "创建项目经理"}</span>
            </PocketButton>
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>已登记项目 ({bots.length})</strong>
            <span style={{ fontSize: fs(11), color: "var(--faint)", display: "inline-flex", alignItems: "center", gap: 4 }}>
              <ShieldCheck size={12} />
              <span>跨项目硬隔离 · 切换清零密钥</span>
            </span>
          </div>
          {bots.length === 0 ? (
            <div style={{ fontSize: fs(12), color: "var(--muted)", padding: "8px 0" }}>
              还没有登记项目经理，创建后即可在主助理流中收发项目代理卡。
            </div>
          ) : (
            bots.map((bot) => {
              const isActive = bot.projectId === activeProjectId;
              const items = Array.isArray(itemsByProject[bot.projectId]) ? itemsByProject[bot.projectId]! : [];
              return (
                <div
                  key={bot.projectId}
                  style={{
                    borderRadius: 10,
                    border: "1px solid var(--divider)",
                    borderLeft: `3px solid ${bot.color}`,
                    background: "var(--surface)",
                    padding: "9px 11px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <FolderGit2 size={13} style={{ color: bot.color, flexShrink: 0 }} />
                      <strong style={{ fontSize: fs(12.5), color: "var(--ink)" }}>{bot.name}</strong>
                      {isActive ? <PocketBadge tone="pink">当前活跃</PocketBadge> : null}
                      <span className="mono truncate" style={{ fontSize: fs(11), color: "var(--faint)", maxWidth: 200 }}>{bot.repoPath}</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                      {!isActive ? (
                        <PocketButton size="sm" variant="soft" onClick={() => void handleSwitchActive(bot.projectId)}>
                          <span>切换为当前项目</span>
                        </PocketButton>
                      ) : null}
                      <PocketButton size="sm" variant="ghost" onClick={() => { closeProjectBotDrawer(); requestEnterProjectWorkspace(bot); }}>
                        <ArrowUpRight size={12} />
                        <span>进入项目</span>
                      </PocketButton>
                      <PocketButton size="sm" variant="ghost" aria-label={`移除 ${bot.name}`} onClick={() => setConfirmDeleteId((cur) => (cur === bot.projectId ? null : bot.projectId))}>
                        <Trash2 size={12} />
                      </PocketButton>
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
                  {confirmDeleteId === bot.projectId ? (
                    <div className="inline-alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontSize: fs(11.5) }}>确认移除「{bot.name}」及其事项？</span>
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
