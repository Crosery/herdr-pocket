import { memo, useEffect, useMemo, useState, type DragEvent } from "react";
import {
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Columns3,
  ExternalLink,
  Plus,
  RefreshCw,
  Rss,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { Agent } from "@herdr-pocket/protocol";
import {
  addUpstreamFeed,
  assignAndDispatchTaskViaHrp,
  buildCalendarDayKeys,
  createTaskCard,
  deleteTaskCard,
  ensureDemoTaskSeedIfEmpty,
  formatDateKey,
  formatDayColumnLabel,
  importUpstreamItemToBoard,
  moveTaskCard,
  removeUpstreamFeed,
  syncUpstreamFeed,
  taskBoardStore,
  updateTaskCard,
  type TaskCard,
  type TaskPriority,
  type TaskSource,
  type TaskStatus,
  type UpstreamFeedKind,
} from "../lib/taskBoardStore";
import { liveStore } from "../lib/store";
import { openAgentTab } from "../shell/shellStore";
import { VendorIcon } from "../components/MascotAndVendor";
import { PocketButton, PocketIconButton, PocketInput, PocketModal, PocketSelect, PocketTextarea, useToast } from "../components/PocketUI";
import "../styles/task-board.css";

type BoardViewMode = "calendar" | "status";

const STATUS_COLUMNS: ReadonlyArray<{ id: TaskStatus; label: string }> = [
  { id: "todo", label: "待办" },
  { id: "doing", label: "进行中" },
  { id: "review", label: "待验收" },
  { id: "done", label: "已完成" },
];

const STATUS_LABEL: Readonly<Record<TaskStatus, string>> = {
  todo: "待办",
  doing: "进行中",
  review: "待验收",
  done: "已完成",
};

const NEXT_STATUS: Readonly<Record<TaskStatus, TaskStatus>> = {
  todo: "doing",
  doing: "review",
  review: "done",
  done: "todo",
};

const SOURCE_LABEL: Readonly<Record<TaskSource, string>> = {
  manual: "手动",
  assistant: "小羊",
  hrp: "HRP",
  upstream: "上游",
};

export const TaskBoardView = memo(function TaskBoardView() {
  const toast = useToast();
  const tasks = taskBoardStore.use((s) => s.tasks);
  const feeds = taskBoardStore.use((s) => s.feeds);
  const agentsMap = liveStore.use((s) => s.agents);
  const devicesMap = liveStore.use((s) => s.devices);

  useEffect(() => {
    ensureDemoTaskSeedIfEmpty();
  }, []);

  const [viewMode, setViewMode] = useState<BoardViewMode>("calendar");
  const [weekOffset, setWeekOffset] = useState(0);
  const [sourceFilter, setSourceFilter] = useState<"all" | TaskSource>("all");
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [dropColKey, setDropColKey] = useState<string | null>(null);
  const [inlineDraftByCol, setInlineDraftByCol] = useState<Record<string, string>>({});

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [newDateKey, setNewDateKey] = useState(() => formatDateKey());
  const [newPriority, setNewPriority] = useState<TaskPriority>("p1");
  const [newAssigneeKey, setNewAssigneeKey] = useState<string>("");

  // Dispatch modal state
  const [dispatchTask, setDispatchTask] = useState<TaskCard | null>(null);
  const [dispatchAgentKey, setDispatchAgentKey] = useState<string>("");
  const [dispatchBusy, setDispatchBusy] = useState(false);

  // Upstream subscriptions modal state
  const [feedsOpen, setFeedsOpen] = useState(false);
  const [feedName, setFeedName] = useState("");
  const [feedKind, setFeedKind] = useState<UpstreamFeedKind>("github-issues");
  const [feedTarget, setFeedTarget] = useState("");
  const [syncingFeedId, setSyncingFeedId] = useState<string | null>(null);

  const onlineAgents = useMemo<Agent[]>(() => {
    const list: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (!a.isShell && !a.exitedToShell && devicesMap[a.deviceId]?.online !== false) {
          list.push(a);
        }
      }
    }
    return list.sort((a, b) => (a.status === "working" ? -1 : 1) - (b.status === "working" ? -1 : 1));
  }, [agentsMap, devicesMap]);

  const agentByKey = useMemo(() => new Map(onlineAgents.map((a) => [a.key, a])), [onlineAgents]);

  const todayKey = useMemo(() => formatDateKey(), []);
  const dayKeys = useMemo(() => buildCalendarDayKeys(weekOffset), [weekOffset]);

  const filteredTasks = useMemo(
    () => (sourceFilter === "all" ? tasks : tasks.filter((t) => t.source === sourceFilter)),
    [sourceFilter, tasks],
  );

  const calendarColumns = useMemo(() => ["backlog", ...dayKeys], [dayKeys]);

  const weekRangeLabel = useMemo(() => {
    const first = dayKeys[0] ?? "";
    const last = dayKeys[dayKeys.length - 1] ?? "";
    return `${first.slice(5).replace("-", "/")} – ${last.slice(5).replace("-", "/")}`;
  }, [dayKeys]);

  const handleCardDragStart = (e: DragEvent, taskId: string) => {
    setDraggedTaskId(taskId);
    e.dataTransfer.setData("text/plain", taskId);
    e.dataTransfer.effectAllowed = "move";
  };

  const handleColumnDragOver = (e: DragEvent, colKey: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropColKey !== colKey) setDropColKey(colKey);
  };

  const handleColumnDrop = (e: DragEvent, colKey: string) => {
    e.preventDefault();
    const id = draggedTaskId || e.dataTransfer.getData("text/plain");
    setDraggedTaskId(null);
    setDropColKey(null);
    if (!id) return;
    if (viewMode === "calendar") {
      moveTaskCard(id, { dateKey: colKey });
      toast(colKey === "backlog" ? "已移入待排期" : `已改期至 ${colKey.slice(5)}`);
    } else {
      moveTaskCard(id, { status: colKey as TaskStatus });
      toast(`状态已更新为「${STATUS_LABEL[colKey as TaskStatus]}」`);
    }
  };

  const handleInlineAdd = (colKey: string) => {
    const raw = (inlineDraftByCol[colKey] ?? "").trim();
    if (!raw) return;
    if (viewMode === "calendar") {
      createTaskCard({ title: raw, dateKey: colKey, source: "manual" });
    } else {
      createTaskCard({ title: raw, dateKey: todayKey, status: colKey as TaskStatus, source: "manual" });
    }
    setInlineDraftByCol((prev) => ({ ...prev, [colKey]: "" }));
  };

  const handleSubmitCreate = async () => {
    const title = newTitle.trim();
    if (!title) return;
    const assignedAgent = newAssigneeKey ? agentByKey.get(newAssigneeKey) : undefined;
    const created = createTaskCard({
      title,
      notes: newNotes,
      dateKey: newDateKey || todayKey,
      priority: newPriority,
      assigneeAgentKey: assignedAgent?.key,
      assigneeLabel: assignedAgent ? assignedAgent.title || assignedAgent.localId : undefined,
      source: assignedAgent ? "hrp" : "manual",
    });
    if (assignedAgent) {
      const res = await assignAndDispatchTaskViaHrp(created.id, assignedAgent);
      toast(res.ok ? `已创建并通过 HRP 派发给 ${assignedAgent.title || assignedAgent.localId}` : `已创建（HRP 派发失败：${res.error}）`, !res.ok);
    } else {
      toast("已加入日历看板");
    }
    setCreateOpen(false);
    setNewTitle("");
    setNewNotes("");
    setNewAssigneeKey("");
  };

  const handleConfirmDispatch = async () => {
    if (!dispatchTask || !dispatchAgentKey) return;
    const target = agentByKey.get(dispatchAgentKey);
    if (!target) {
      toast("目标 Agent 当前离线", true);
      return;
    }
    setDispatchBusy(true);
    try {
      const res = await assignAndDispatchTaskViaHrp(dispatchTask.id, target);
      if (res.ok) {
        toast(`已通过 HRP 派发给 ${target.title || target.localId}`);
        setDispatchTask(null);
      } else {
        toast(res.error || "HRP 派发失败", true);
      }
    } finally {
      setDispatchBusy(false);
    }
  };

  const handleSyncFeed = async (feedId: string) => {
    setSyncingFeedId(feedId);
    try {
      const res = await syncUpstreamFeed(feedId);
      toast(res.ok ? `已同步 ${res.count} 条上游动态` : `同步失败：${res.error}`, !res.ok);
    } finally {
      setSyncingFeedId(null);
    }
  };

  const renderTaskCard = (task: TaskCard) => {
    const liveAssignee = task.assigneeAgentKey ? agentByKey.get(task.assigneeAgentKey) : undefined;
    return (
      <article
        key={task.id}
        draggable
        data-testid="task-board-card"
        data-task-id={task.id}
        className={`tb-card status-${task.status}${draggedTaskId === task.id ? " is-dragging" : ""}`}
        onDragStart={(e) => handleCardDragStart(e, task.id)}
        onDragEnd={() => {
          setDraggedTaskId(null);
          setDropColKey(null);
        }}
      >
        <div className="tb-card-top">
          <span className={`tb-pri pri-${task.priority}`} title={`优先级 ${task.priority.toUpperCase()}`}>
            {task.priority.toUpperCase()}
          </span>
          <button
            type="button"
            className={`tb-status-pill status-${task.status}`}
            title="点击切换任务状态"
            onClick={() => updateTaskCard(task.id, { status: NEXT_STATUS[task.status] })}
          >
            {task.status === "done" ? <CheckCircle2 size={10.5} /> : null}
            <span>{STATUS_LABEL[task.status]}</span>
          </button>
          <span className={`tb-src-tag src-${task.source}`}>
            {task.source === "assistant" ? <Sparkles size={9.5} /> : null}
            {task.source === "upstream" ? <Rss size={9.5} /> : null}
            <span>{SOURCE_LABEL[task.source]}</span>
          </span>
          <button
            type="button"
            className="tb-card-del"
            aria-label="删除任务"
            title="删除任务"
            onClick={() => deleteTaskCard(task.id)}
          >
            <Trash2 size={11} />
          </button>
        </div>

        <div className="tb-card-title">{task.title}</div>
        {task.notes ? <div className="tb-card-notes">{task.notes}</div> : null}

        <div className="tb-card-foot">
          {task.assigneeAgentKey ? (
            <button
              type="button"
              className="tb-assignee-chip"
              title={`跳转到 ${task.assigneeLabel || task.assigneeAgentKey}`}
              onClick={() => openAgentTab(task.assigneeAgentKey!, "chat")}
            >
              <VendorIcon harness={liveAssignee?.harness || "agent"} isShell={false} size={11} />
              <span className="truncate">{task.assigneeLabel || task.assigneeAgentKey}</span>
              <ArrowUpRight size={10} />
            </button>
          ) : (
            <span className="tb-unassigned">未分配</span>
          )}

          <button
            type="button"
            className="tb-dispatch-btn"
            data-testid="task-card-hrp-dispatch"
            title="分配并通过 HRP 派发给在线 Agent"
            onClick={() => {
              setDispatchTask(task);
              setDispatchAgentKey(task.assigneeAgentKey || onlineAgents[0]?.key || "");
            }}
          >
            <Send size={10} />
            <span>HRP</span>
          </button>
        </div>
      </article>
    );
  };

  return (
    <div className="tb-root" data-testid="task-board-view">
      {/* Top command & calendar controls */}
      <header className="tb-head">
        <div className="tb-head-left">
          <div className="tb-title-group">
            <Calendar size={15} />
            <h2>日历任务看板</h2>
            <span className="tb-count mono num">{filteredTasks.length}</span>
          </div>

          <div className="tb-seg" role="tablist" aria-label="看板视图">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "calendar"}
              className={`tb-seg-btn${viewMode === "calendar" ? " is-active" : ""}`}
              data-testid="task-board-view-calendar"
              onClick={() => setViewMode("calendar")}
            >
              <Calendar size={12} />
              <span>日历排期</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "status"}
              className={`tb-seg-btn${viewMode === "status" ? " is-active" : ""}`}
              data-testid="task-board-view-status"
              onClick={() => setViewMode("status")}
            >
              <Columns3 size={12} />
              <span>状态泳道</span>
            </button>
          </div>

          {viewMode === "calendar" ? (
            <div className="tb-week-nav">
              <PocketIconButton size="sm" aria-label="上一周" onClick={() => setWeekOffset((w) => w - 1)}>
                <ChevronLeft size={14} />
              </PocketIconButton>
              <button
                type="button"
                className="tb-week-label mono num"
                title="回到本周"
                onClick={() => setWeekOffset(0)}
              >
                {weekOffset === 0 ? `本周 · ${weekRangeLabel}` : weekRangeLabel}
              </button>
              <PocketIconButton size="sm" aria-label="下一周" onClick={() => setWeekOffset((w) => w + 1)}>
                <ChevronRight size={14} />
              </PocketIconButton>
            </div>
          ) : null}

          <PocketButton
            size="sm"
            variant="primary"
            data-testid="task-board-new-btn"
            onClick={() => {
              setNewDateKey(todayKey);
              setCreateOpen(true);
            }}
          >
            <Plus size={13} />
            <span>新建任务</span>
          </PocketButton>

          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="task-board-feeds-btn"
            onClick={() => setFeedsOpen(true)}
          >
            <Rss size={13} />
            <span>上游订阅 ({feeds.length})</span>
          </PocketButton>
        </div>

        <div className="tb-head-right">
          <div className="tb-filter-pills" role="group" aria-label="按来源筛选">
            {(["all", "hrp", "assistant", "upstream"] as const).map((src) => (
              <button
                key={src}
                type="button"
                className={`tb-filter-pill${sourceFilter === src ? " is-on" : ""}`}
                onClick={() => setSourceFilter(src)}
              >
                {src === "all" ? "全部" : SOURCE_LABEL[src]}
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* Channel columns grid */}
      <div className="tb-columns" role="region" aria-label="任务频道列">
        {viewMode === "calendar"
          ? calendarColumns.map((colKey) => {
              const colInfo = formatDayColumnLabel(colKey, todayKey);
              const colTasks = filteredTasks.filter((t) => t.dateKey === colKey);
              const isDrop = dropColKey === colKey;
              return (
                <section
                  key={colKey}
                  data-testid={`task-col-${colKey}`}
                  className={`tb-col${colInfo.isToday ? " is-today" : ""}${colKey === "backlog" ? " is-backlog" : ""}${isDrop ? " is-drop-target" : ""}`}
                  onDragOver={(e) => handleColumnDragOver(e, colKey)}
                  onDragLeave={() => setDropColKey((cur) => (cur === colKey ? null : cur))}
                  onDrop={(e) => handleColumnDrop(e, colKey)}
                >
                  <div className="tb-col-head">
                    <span className="tb-col-primary">{colInfo.primary}</span>
                    <span className="tb-col-secondary mono">{colInfo.secondary}</span>
                    <span className="tb-col-count mono num">{colTasks.length}</span>
                  </div>
                  <div className="tb-col-list">
                    {colTasks.map(renderTaskCard)}
                  </div>
                  <form
                    className="tb-inline-add"
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleInlineAdd(colKey);
                    }}
                  >
                    <input
                      type="text"
                      className="tb-inline-input"
                      placeholder="+ 速记任务，回车加入…"
                      value={inlineDraftByCol[colKey] ?? ""}
                      onChange={(e) => setInlineDraftByCol((prev) => ({ ...prev, [colKey]: e.target.value }))}
                    />
                  </form>
                </section>
              );
            })
          : STATUS_COLUMNS.map((col) => {
              const colTasks = filteredTasks.filter((t) => t.status === col.id);
              const isDrop = dropColKey === col.id;
              return (
                <section
                  key={col.id}
                  data-testid={`task-col-${col.id}`}
                  className={`tb-col status-${col.id}${isDrop ? " is-drop-target" : ""}`}
                  onDragOver={(e) => handleColumnDragOver(e, col.id)}
                  onDragLeave={() => setDropColKey((cur) => (cur === col.id ? null : cur))}
                  onDrop={(e) => handleColumnDrop(e, col.id)}
                >
                  <div className="tb-col-head">
                    <span className="tb-col-primary">{col.label}</span>
                    <span className="tb-col-count mono num">{colTasks.length}</span>
                  </div>
                  <div className="tb-col-list">
                    {colTasks.map(renderTaskCard)}
                  </div>
                  <form
                    className="tb-inline-add"
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleInlineAdd(col.id);
                    }}
                  >
                    <input
                      type="text"
                      className="tb-inline-input"
                      placeholder={`+ 添加到「${col.label}」…`}
                      value={inlineDraftByCol[col.id] ?? ""}
                      onChange={(e) => setInlineDraftByCol((prev) => ({ ...prev, [col.id]: e.target.value }))}
                    />
                  </form>
                </section>
              );
            })}
      </div>

      {/* Create Task Modal */}
      <PocketModal open={createOpen} onOpenChange={setCreateOpen} title="新建日历任务" width={440}>
        <div className="stack" style={{ gap: 10 }}>
          <PocketInput
            placeholder="任务标题（如：排查移动端重连状态）"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            autoFocus
          />
          <PocketTextarea
            rows={3}
            placeholder="补充上下文、验收标准或关联路径（可选）"
            value={newNotes}
            onChange={(e) => setNewNotes(e.target.value)}
          />
          <div className="tb-modal-grid">
            <label className="tb-field">
              <span>排期日期</span>
              <PocketSelect
                value={newDateKey}
                onValueChange={setNewDateKey}
                options={[
                  { value: "backlog", label: "待排期 (Backlog)" },
                  ...dayKeys.map((dk) => {
                    const info = formatDayColumnLabel(dk, todayKey);
                    return { value: dk, label: `${info.primary} · ${info.secondary}` };
                  }),
                ]}
              />
            </label>
            <label className="tb-field">
              <span>优先级</span>
              <PocketSelect
                value={newPriority}
                onValueChange={(v) => setNewPriority(v as TaskPriority)}
                options={[
                  { value: "p0", label: "P0 · 紧急" },
                  { value: "p1", label: "P1 · 常规" },
                  { value: "p2", label: "P2 · 后续" },
                ]}
              />
            </label>
          </div>
          <label className="tb-field">
            <span>立即通过 HRP 分配给在线 Agent（可选）</span>
            <PocketSelect
              value={newAssigneeKey}
              onValueChange={setNewAssigneeKey}
              options={[
                { value: "", label: "暂不分配（仅记录在看板）" },
                ...onlineAgents.map((a) => ({
                  value: a.key,
                  label: `${a.title || a.localId} (${a.harness || "agent"})`,
                })),
              ]}
            />
          </label>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <PocketButton variant="ghost" onClick={() => setCreateOpen(false)}>取消</PocketButton>
            <PocketButton variant="primary" disabled={!newTitle.trim()} onClick={() => void handleSubmitCreate()}>
              创建任务
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      {/* HRP Dispatch Modal */}
      <PocketModal
        open={Boolean(dispatchTask)}
        onOpenChange={(v) => {
          if (!v) setDispatchTask(null);
        }}
        title="HRP 任务分配与派发"
        subtitle={dispatchTask?.title}
        width={420}
      >
        <div className="stack" style={{ gap: 10 }}>
          <label className="tb-field">
            <span>选择接收任务的在线 Agent</span>
            <PocketSelect
              value={dispatchAgentKey}
              onValueChange={setDispatchAgentKey}
              options={
                onlineAgents.length > 0
                  ? onlineAgents.map((a) => ({
                      value: a.key,
                      label: `${a.title || a.localId} · ${a.harness || "agent"}`,
                    }))
                  : [{ value: "", label: "暂无在线 Agent" }]
              }
            />
          </label>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <PocketButton variant="ghost" onClick={() => setDispatchTask(null)}>取消</PocketButton>
            <PocketButton
              variant="primary"
              disabled={!dispatchAgentKey || dispatchBusy}
              onClick={() => void handleConfirmDispatch()}
            >
              <Send size={13} />
              <span>{dispatchBusy ? "派发中…" : "HRP 立即派发"}</span>
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      {/* Upstream Subscriptions Modal */}
      <PocketModal
        open={feedsOpen}
        onOpenChange={setFeedsOpen}
        title="上游任务订阅源"
        subtitle="订阅 GitHub Issues / Releases 或 RSS/Atom 源，一键纳入日历看板并用 HRP 派发"
        width={540}
      >
        <div className="stack" style={{ gap: 12 }}>
          <div className="tb-feed-add">
            <PocketSelect
              value={feedKind}
              onValueChange={(v) => setFeedKind(v as UpstreamFeedKind)}
              options={[
                { value: "github-issues", label: "GitHub Issues" },
                { value: "github-releases", label: "GitHub Releases" },
                { value: "rss", label: "RSS / Atom" },
              ]}
            />
            <PocketInput
              placeholder={feedKind === "rss" ? "https://example.com/feed.xml" : "owner/repo"}
              value={feedTarget}
              onChange={(e) => setFeedTarget(e.target.value)}
            />
            <PocketInput
              placeholder="名称（可选）"
              value={feedName}
              onChange={(e) => setFeedName(e.target.value)}
            />
            <PocketButton
              size="sm"
              variant="primary"
              disabled={!feedTarget.trim()}
              onClick={() => {
                const created = addUpstreamFeed({
                  name: feedName.trim() || feedTarget.trim(),
                  kind: feedKind,
                  target: feedTarget.trim(),
                });
                setFeedName("");
                setFeedTarget("");
                void handleSyncFeed(created.id);
              }}
            >
              <Plus size={13} />
              <span>订阅</span>
            </PocketButton>
          </div>

          <div className="tb-feed-list">
            {feeds.length === 0 ? (
              <div className="muted" style={{ padding: "12px 0", textAlign: "center" }}>
                尚未添加上游订阅源
              </div>
            ) : (
              feeds.map((feed) => (
                <div key={feed.id} className="tb-feed-card">
                  <div className="tb-feed-head">
                    <Rss size={13} />
                    <strong>{feed.name}</strong>
                    <span className="mono faint">{feed.target}</span>
                    <div className="row" style={{ marginLeft: "auto", gap: 4 }}>
                      <PocketIconButton
                        size="sm"
                        tooltip="立即同步"
                        disabled={syncingFeedId === feed.id}
                        onClick={() => void handleSyncFeed(feed.id)}
                      >
                        <RefreshCw size={12} className={syncingFeedId === feed.id ? "pk-spin" : undefined} />
                      </PocketIconButton>
                      <PocketIconButton
                        size="sm"
                        tooltip="移除订阅"
                        onClick={() => removeUpstreamFeed(feed.id)}
                      >
                        <Trash2 size={12} />
                      </PocketIconButton>
                    </div>
                  </div>
                  {feed.lastError ? <div className="tb-feed-err">{feed.lastError}</div> : null}
                  {feed.items.length > 0 ? (
                    <div className="tb-feed-items">
                      {feed.items.slice(0, 5).map((item) => (
                        <div key={item.id} className="tb-feed-item">
                          <div className="tb-feed-item-txt">
                            <span className="truncate">{item.title}</span>
                            {item.url ? (
                              <a href={item.url} target="_blank" rel="noreferrer" className="tb-feed-link" title="打开源链接">
                                <ExternalLink size={11} />
                              </a>
                            ) : null}
                          </div>
                          {item.importedTaskId ? (
                            <span className="tb-feed-imported">已纳入</span>
                          ) : (
                            <PocketButton
                              size="sm"
                              variant="soft"
                              onClick={() => {
                                importUpstreamItemToBoard(feed.id, item.id, todayKey);
                                toast("已纳入今日日历排期");
                              }}
                            >
                              纳入今日
                            </PocketButton>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </div>
      </PocketModal>
    </div>
  );
});
