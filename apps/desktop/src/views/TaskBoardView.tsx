import { memo, useEffect, useMemo, useState, type DragEvent } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cloud,
  CloudOff,
  Columns3,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Target,
  Trash2,
} from "lucide-react";
import { TASK_SCHEDULED_TIME_RE, type Agent } from "@herdr-pocket/protocol";
import {
  assignAndDispatchTaskViaHrp,
  buildCalendarDayKeys,
  buildMonthGridDays,
  canArmTaskScheduleWake,
  computeTaskTriggerAt,
  createTaskCard,
  deleteTaskCard,
  ensureDemoTaskSeedIfEmpty,
  evaluateDetailScheduleDraft,
  formatDateKey,
  formatDayColumnLabel,
  hasValidScheduledTimeOrder,
  moveTaskCard,
  recordTaskExecutionResult,
  resolveBoardConflict,
  resolveRetypedWakePreference,
  syncTaskBoard,
  taskBoardStore,
  updateTaskCard,
  validateCreateTaskSchedule,
  type TaskCard,
  type TaskPriority,
  type TaskStatus,
} from "../lib/taskBoardStore";
import {
  adoptRemoteFieldInDraft,
  computeDetailSavePlan,
  createDetailDraft,
  deriveBoardSyncBanner,
  deriveTaskTraceSyncState,
  editDetailDraftField,
  findTaskConflictKey,
  parseConflictKey,
  reconcileDetailDraftOnRemoteUpdate,
  type DetailDraftState,
  type DetailEditableField,
} from "../lib/taskSyncUi";
import { isMockServer } from "../lib/mock";
import { assetUrl } from "../lib/bridge";
import { resolveInkSceneArt } from "../lib/assistantAvatarStore";
import { liveStore, settingsStore } from "../lib/store";
import { openAgentTab } from "../shell/shellStore";
import { VendorIcon } from "../components/MascotAndVendor";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketModal, PocketSelect, PocketSwitch, PocketTextarea, useToast } from "../components/PocketUI";
import {
  TASK_TIME_PRESETS,
  addMinutesClamped,
  buildEndTimeOptions,
  buildStartTimeOptions,
  computeRangeDurationLabel,
  formatTaskTimeRange,
  parseTaskTimeRange,
  toMinutes,
} from "../lib/taskTimeRange";
import "../styles/task-board.css";

type TasksViewMode = "month" | "week";
type SideListTab = "day" | "backlog";

const WEEKDAY_HEADERS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;

const STATUS_LABEL: Readonly<Record<TaskStatus, string>> = {
  todo: "待办",
  doing: "进行中",
  review: "待验收",
  done: "已完成",
};

const NEXT_STATUS: Readonly<Record<TaskStatus, TaskStatus>> = {
  todo: "doing",
  doing: "done",
  review: "done",
  done: "todo",
};

function fmtTraceTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Tasks (`任务`) view:
 * - Default everyday Monthly Calendar layout: left monthly grid + right selected-day & backlog list
 * - Optional switchable Week view preserving multi-day drag-and-drop columns
 * - Clicking any task opens a centered detail modal with Completion Goal & Cloud-Synced Traceability
 *   (preserving linked messages, AI execution results, and session snapshot even after the session exits).
 */
export const TaskBoardView = memo(function TaskBoardView() {
  const toast = useToast();
  const tasks = taskBoardStore.use((s) => s.tasks);
  const sources = taskBoardStore.use((s) => s.sources);
  const sync = taskBoardStore.use((s) => s.sync);
  const agentsMap = liveStore.use((s) => s.agents);
  const devicesMap = liveStore.use((s) => s.devices);
  const linkStatus = liveStore.use((s) => s.link);
  const serverUrl = settingsStore.use((s) => s.server);
  const isDemo = isMockServer(serverUrl);
  const isOnline = linkStatus === "online";
  const [syncBusy, setSyncBusy] = useState(false);

  useEffect(() => {
    ensureDemoTaskSeedIfEmpty();
  }, []);

  useEffect(() => {
    if (!isDemo && isOnline) {
      void syncTaskBoard();
    }
  }, [isDemo, isOnline]);

  const syncBanner = useMemo(
    () => deriveBoardSyncBanner({ sync, online: isOnline, isDemo }),
    [sync, isOnline, isDemo],
  );

  const conflictItems = useMemo(() => {
    const keys = sync?.conflicts ?? [];
    if (keys.length === 0) return [];
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    const sourceMap = new Map((sources ?? []).map((s) => [s.id, s]));
    return keys.map((rawKey) => {
      const parsed = parseConflictKey(rawKey);
      const task = parsed.kind === "source" ? undefined : taskMap.get(parsed.id);
      const source = parsed.kind === "task" ? undefined : sourceMap.get(parsed.id);
      const resolvedKind = task ? ("task" as const) : source ? ("source" as const) : parsed.kind;
      return {
        rawKey,
        id: parsed.id,
        kind: resolvedKind,
        label: task?.title || source?.name || parsed.id,
      };
    });
  }, [sync?.conflicts, tasks, sources]);

  const handleManualSync = async () => {
    if (isDemo || syncBusy) return;
    setSyncBusy(true);
    try {
      await syncTaskBoard();
      const latest = taskBoardStore.get().sync;
      if (latest?.error) {
        toast(`同步失败：${latest.error}`, true);
      } else if (latest?.conflicts.length) {
        toast(`存在 ${latest.conflicts.length} 项同步冲突，请确认保留版本`, true);
      } else if (latest?.storageFailed) {
        toast("本机存储写入失败，请检查磁盘空间", true);
      } else if (!isOnline) {
        toast("当前离线，已保留本机修改待恢复后同步");
      } else {
        toast("已完成云端同步检查");
      }
    } finally {
      setSyncBusy(false);
    }
  };

  const todayKey = useMemo(() => formatDateKey(), []);
  const nowDate = useMemo(() => new Date(), []);

  const [viewMode, setViewMode] = useState<TasksViewMode>("month");
  const [cursorYear, setCursorYear] = useState(() => nowDate.getFullYear());
  const [cursorMonth0, setCursorMonth0] = useState(() => nowDate.getMonth());
  const [selectedDateKey, setSelectedDateKey] = useState(todayKey);
  const [sideTab, setSideTab] = useState<SideListTab>("day");
  const [weekOffset, setWeekOffset] = useState(0);

  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [dropDateKey, setDropDateKey] = useState<string | null>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [inlineDraftByCol, setInlineDraftByCol] = useState<Record<string, string>>({});

  // Centered Task Detail Modal state (tracks per-field dirty flags + base snapshot to prevent clobbering concurrent remote updates)
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const detailTask = useMemo(
    () => (detailTaskId ? tasks.find((t) => t.id === detailTaskId) ?? null : null),
    [detailTaskId, tasks],
  );
  const [detailDraft, setDetailDraft] = useState<DetailDraftState | null>(null);
  const [dispatchAgentKey, setDispatchAgentKey] = useState("");
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [showAllTraceMsgs, setShowAllTraceMsgs] = useState(false);

  // Create Task Modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [newDateKey, setNewDateKey] = useState(todayKey);
  const [newScheduledTime, setNewScheduledTime] = useState("");
  const [newRangeEnabled, setNewRangeEnabled] = useState(false);
  const [newTriggerAssistant, setNewTriggerAssistant] = useState(false);
  const [newTriggerTouched, setNewTriggerTouched] = useState(false);
  const [newPriority, setNewPriority] = useState<TaskPriority>("p1");
  const [newAssigneeKey, setNewAssigneeKey] = useState("");
  const [detailScheduleDraft, setDetailScheduleDraft] = useState("");
  const [detailRangeEnabled, setDetailRangeEnabled] = useState(false);
  const [detailWakePref, setDetailWakePref] = useState<boolean | null>(null);

  useEffect(() => {
    if (!detailTask) {
      setDetailDraft(null);
      return;
    }
    setDetailDraft((prev) =>
      prev && prev.taskId === detailTask.id
        ? reconcileDetailDraftOnRemoteUpdate(prev, detailTask)
        : createDetailDraft(detailTask),
    );
  }, [detailTask]);

  useEffect(() => {
    if (!detailTask) {
      setDetailWakePref(null);
      setDetailRangeEnabled(false);
      return;
    }
    setDispatchAgentKey(detailTask.assigneeAgentKey || "");
    setDetailScheduleDraft(detailTask.scheduledTime || "");
    setDetailRangeEnabled(Boolean(detailTask.scheduledTime?.trim()));
    setDetailWakePref(
      typeof detailTask.triggerAssistant === "boolean" ? detailTask.triggerAssistant : null,
    );
    setShowAllTraceMsgs(false);
  }, [detailTask?.id]);

  useEffect(() => {
    if (!detailTask) return;
    setDetailScheduleDraft(detailTask.scheduledTime || "");
    if (detailTask.scheduledTime?.trim()) setDetailRangeEnabled(true);
  }, [detailTask?.scheduledTime]);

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

  const monthCells = useMemo(
    () => buildMonthGridDays(cursorYear, cursorMonth0, todayKey),
    [cursorYear, cursorMonth0, todayKey],
  );

  const tasksByDate = useMemo(() => {
    const map = new Map<string, TaskCard[]>();
    for (const t of tasks) {
      const list = map.get(t.dateKey) ?? [];
      list.push(t);
      map.set(t.dateKey, list);
    }
    return map;
  }, [tasks]);

  const selectedDayTasks = useMemo(
    () => tasksByDate.get(selectedDateKey) ?? [],
    [selectedDateKey, tasksByDate],
  );
  const backlogTasks = useMemo(() => tasksByDate.get("backlog") ?? [], [tasksByDate]);
  const dayKeys = useMemo(() => buildCalendarDayKeys(weekOffset), [weekOffset]);
  const weekColumns = useMemo(() => ["backlog", ...dayKeys], [dayKeys]);

  const stepMonth = (delta: -1 | 1) => {
    const dt = new Date(cursorYear, cursorMonth0 + delta, 1);
    setCursorYear(dt.getFullYear());
    setCursorMonth0(dt.getMonth());
  };

  const jumpToday = () => {
    const d = new Date();
    setCursorYear(d.getFullYear());
    setCursorMonth0(d.getMonth());
    setSelectedDateKey(todayKey);
    setWeekOffset(0);
    setSideTab("day");
  };

  const handleCardDragStart = (e: DragEvent, taskId: string) => {
    setDraggedTaskId(taskId);
    e.dataTransfer.setData("text/plain", taskId);
    e.dataTransfer.effectAllowed = "move";
  };

  const handleDropOnDate = (e: DragEvent, targetDateKey: string) => {
    e.preventDefault();
    const id = draggedTaskId || e.dataTransfer.getData("text/plain");
    setDraggedTaskId(null);
    setDropDateKey(null);
    if (!id) return;
    moveTaskCard(id, { dateKey: targetDateKey });
    toast(targetDateKey === "backlog" ? "已移入待排期" : `已排期至 ${targetDateKey.slice(5)}`);
  };

  const handleQuickAdd = () => {
    const title = quickTitle.trim();
    if (!title) return;
    const dateKey = sideTab === "backlog" ? "backlog" : selectedDateKey;
    createTaskCard({ title, dateKey, source: "manual" });
    setQuickTitle("");
  };

  const effectiveNewDateKey = (newDateKey || selectedDateKey || todayKey).trim();
  const trimmedNewSched = newScheduledTime.trim();
  const canArmNewWake = canArmTaskScheduleWake(effectiveNewDateKey, trimmedNewSched);
  const newWakeHelperText =
    effectiveNewDateKey === "backlog"
      ? "待排期任务需先指定具体日期和时段"
      : !trimmedNewSched
        ? "需先填写触发时段后开启"
        : !TASK_SCHEDULED_TIME_RE.test(trimmedNewSched)
          ? "时段格式应为 HH:MM 或 HH:MM-HH:MM"
          : !hasValidScheduledTimeOrder(trimmedNewSched)
            ? "结束时间必须晚于开始时间"
            : !canArmNewWake
              ? "该日期或时段无效，请调整"
              : newTriggerAssistant
                ? "到点自动查看、分析并回复"
                : "仅记录排期时段，不自动唤醒小羊";

  const handleSubmitCreate = async () => {
    const title = newTitle.trim();
    if (!title) return;
    const schedule = validateCreateTaskSchedule({
      dateKey: effectiveNewDateKey,
      scheduledTime: newScheduledTime,
      triggerAssistant: trimmedNewSched ? newTriggerAssistant : false,
    });
    if (!schedule.ok) {
      toast(schedule.error, true);
      return;
    }
    const assignedAgent = newAssigneeKey ? agentByKey.get(newAssigneeKey) : undefined;
    const created = createTaskCard({
      title,
      goal: newGoal,
      notes: newNotes,
      dateKey: schedule.dateKey,
      ...(schedule.scheduledTime ? { scheduledTime: schedule.scheduledTime } : {}),
      ...(schedule.triggerAssistant !== undefined ? { triggerAssistant: schedule.triggerAssistant } : {}),
      priority: newPriority,
      assigneeAgentKey: assignedAgent?.key,
      assigneeLabel: assignedAgent ? assignedAgent.title || assignedAgent.localId : undefined,
      source: assignedAgent ? "hrp" : "manual",
    });
    if (assignedAgent) {
      const res = await assignAndDispatchTaskViaHrp(created.id, assignedAgent);
      toast(res.ok ? `已创建并派发给 ${assignedAgent.title || assignedAgent.localId}` : `已创建（派发失败：${res.error}）`, !res.ok);
    } else {
      toast(created.triggerAssistant ? "已创建定时任务，到点将唤醒小羊" : "任务已创建");
    }
    setCreateOpen(false);
    setNewTitle("");
    setNewGoal("");
    setNewNotes("");
    setNewScheduledTime("");
    setNewRangeEnabled(false);
    setNewTriggerAssistant(false);
    setNewTriggerTouched(false);
    setNewAssigneeKey("");
  };

  const handleDetailFieldChange = (field: DetailEditableField, value: string) => {
    if (!detailTask) return;
    setDetailDraft((prev) => {
      const base = prev && prev.taskId === detailTask.id ? prev : createDetailDraft(detailTask);
      return editDetailDraftField(base, field, value);
    });
  };

  const handleSaveDetailEdits = (forceOverwrite = false) => {
    if (!detailTask || !detailDraft) return;
    const detailSchedState = evaluateDetailScheduleDraft({
      dateKey: detailTask.dateKey,
      draftTime: detailScheduleDraft,
      triggerAssistant: detailTask.triggerAssistant,
    });
    if (detailSchedState.isInvalid) {
      const bad = detailScheduleDraft.trim();
      toast(
        detailTask.scheduledTime
          ? `触发时段「${bad}」无效（${detailSchedState.helperText}），已恢复为 ${detailTask.scheduledTime}`
          : `触发时段「${bad}」无效：${detailSchedState.helperText}`,
        true,
      );
      setDetailScheduleDraft(detailTask.scheduledTime || "");
      return;
    }
    const plan = computeDetailSavePlan(detailDraft, detailTask, { forceOverwrite });
    if (plan.blockedByConcurrentFields.length > 0) {
      setDetailDraft((prev) => (prev ? reconcileDetailDraftOnRemoteUpdate(prev, detailTask) : prev));
      const names = plan.blockedByConcurrentFields
        .map((f) => (f === "goal" ? "完成目标" : f === "notes" ? "详细说明" : "AI 执行结果"))
        .join("、");
      toast(`「${names}」已被另一设备更新，请先选择采用云端值或确认覆盖保存`, true);
      return;
    }
    if (!plan.hasCardPatch && plan.executionResultUpdate === undefined) {
      toast("没有需要保存的本地修改");
      return;
    }
    let updated: TaskCard | null = detailTask;
    if (plan.hasCardPatch) {
      updated = updateTaskCard(detailTask.id, plan.cardPatch) ?? updated;
    }
    if (plan.executionResultUpdate !== undefined) {
      updated =
        recordTaskExecutionResult(detailTask.id, plan.executionResultUpdate, {
          clearResult: plan.executionResultUpdate === "",
        }) ?? updated;
    }
    const latestTask = taskBoardStore.get().tasks.find((t) => t.id === detailTask.id) ?? updated;
    if (latestTask) {
      setDetailDraft(createDetailDraft(latestTask));
    }
    toast("任务修改已保存");
  };

  const handleDispatchFromDetail = async () => {
    if (!detailTask) return;
    const key = dispatchAgentKey || onlineAgents[0]?.key;
    const target = key ? agentByKey.get(key) : undefined;
    if (!target) {
      toast("请选择在线 Agent", true);
      return;
    }
    setDispatchBusy(true);
    try {
      const res = await assignAndDispatchTaskViaHrp(detailTask.id, target);
      toast(res.ok ? `已通过 HRP 派发给 ${target.title || target.localId}` : res.error || "派发失败", !res.ok);
    } finally {
      setDispatchBusy(false);
    }
  };

  const selectedDayMeta = formatDayColumnLabel(selectedDateKey, todayKey);
  const weekRangeLabel = `${(dayKeys[0] ?? "").slice(5).replace("-", "/")} – ${(dayKeys[dayKeys.length - 1] ?? "").slice(5).replace("-", "/")}`;

  const renderSideTaskItem = (task: TaskCard) => {
    const isDone = task.status === "done";
    const liveAgent = task.assigneeAgentKey ? agentByKey.get(task.assigneeAgentKey) : undefined;
    const traceUi = deriveTaskTraceSyncState({ task, sync, isDemo });
    return (
      <div
        key={task.id}
        draggable
        data-testid="task-board-card"
        data-task-id={task.id}
        className={`tb-day-item status-${task.status}${draggedTaskId === task.id ? " is-dragging" : ""}${traceUi.hasConflict ? " is-conflict" : ""}`}
        onDragStart={(e) => handleCardDragStart(e, task.id)}
        onDragEnd={() => {
          setDraggedTaskId(null);
          setDropDateKey(null);
        }}
        onClick={() => setDetailTaskId(task.id)}
      >
        <button
          type="button"
          className={`tb-check-btn${isDone ? " is-done" : ""}`}
          aria-label={isDone ? "标记为未完成" : "标记为已完成"}
          onClick={(e) => {
            e.stopPropagation();
            updateTaskCard(task.id, { status: isDone ? "todo" : "done" });
          }}
        >
          {isDone ? <Check size={11} /> : null}
        </button>
        <div className="tb-day-item-body">
          <div className="tb-day-item-title-row">
            <span className={`tb-pri-dot pri-${task.priority}`} aria-hidden="true" />
            <strong className="truncate">{task.title}</strong>
          </div>
          {task.goal ? (
            <div className="tb-day-item-goal truncate">
              <Target size={10.5} />
              <span>{task.goal}</span>
            </div>
          ) : task.notes ? (
            <div className="tb-day-item-notes truncate">{task.notes}</div>
          ) : null}
          <div className="tb-day-item-meta">
            <span className={`tb-status-mini status-${task.status}`}>{STATUS_LABEL[task.status]}</span>
            {task.scheduledTime || task.triggerAssistant ? (
              <span
                className={`tb-sched-mini${task.triggerAssistant ? " is-auto" : ""}`}
                data-testid="task-card-schedule-pill"
                title={task.triggerAssistant ? "到点自动唤醒小羊主动查看、分析并回复" : "排期时段"}
              >
                {task.triggerAssistant ? <Sparkles size={10} /> : <Clock size={10} />}
                <span className="mono">{task.scheduledTime || "定时"}</span>
                {task.triggerAssistant ? <span>· 小羊</span> : null}
              </span>
            ) : null}
            {task.assigneeLabel ? (
              <span className="tb-agent-mini truncate">
                <VendorIcon harness={liveAgent?.harness || task.trace?.sessionSnapshot?.harness || "agent"} isShell={false} size={10.5} />
                <span className="truncate">{task.assigneeLabel}</span>
              </span>
            ) : null}
            {traceUi.hasConflict ? (
              <span className="tb-cloud-mini is-conflict" data-testid="task-card-sync-conflict" title={traceUi.cardTitle}>
                <AlertTriangle size={10} />
                <span>冲突</span>
              </span>
            ) : traceUi.status === "synced" ? (
              <span className="tb-cloud-mini is-synced" data-testid="task-card-cloud-synced" title={traceUi.cardTitle}>
                <Cloud size={10} />
              </span>
            ) : traceUi.hasLocalTrace && !isDemo ? (
              <span className="tb-cloud-mini is-pending" data-testid="task-card-sync-pending" title={traceUi.cardTitle}>
                <CloudOff size={10} />
                <span>{traceUi.status === "failed" || traceUi.status === "storage_failed" ? "未同步" : "待同步"}</span>
              </span>
            ) : null}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="tb-root" data-testid="task-board-view">
      {/* Minimal, purposeful header — every control earns its place */}
      <header className="tb-head">
        <div className="tb-head-left">
          <div className="tb-title-group">
            <span className="ink-scene-badge is-sm" aria-hidden="true">
              <img
                src={assetUrl(resolveInkSceneArt("calendar").asset)}
                alt=""
                width={28}
                height={28}
                loading="lazy"
                decoding="async"
              />
            </span>
            <h2>任务</h2>
            <span className="tb-count mono num">{tasks.length}</span>
          </div>

          {viewMode === "month" ? (
            <div className="tb-week-nav">
              <PocketIconButton size="sm" aria-label="上个月" onClick={() => stepMonth(-1)}>
                <ChevronLeft size={14} />
              </PocketIconButton>
              <span className="tb-month-title mono num">
                {cursorYear}年 {cursorMonth0 + 1}月
              </span>
              <PocketIconButton size="sm" aria-label="下个月" onClick={() => stepMonth(1)}>
                <ChevronRight size={14} />
              </PocketIconButton>
              <button type="button" className="tb-today-btn" onClick={jumpToday}>
                今天
              </button>
            </div>
          ) : (
            <div className="tb-week-nav">
              <PocketIconButton size="sm" aria-label="上一周" onClick={() => setWeekOffset((w) => w - 1)}>
                <ChevronLeft size={14} />
              </PocketIconButton>
              <button type="button" className="tb-week-label mono num" onClick={jumpToday}>
                {weekOffset === 0 ? `本周 · ${weekRangeLabel}` : weekRangeLabel}
              </button>
              <PocketIconButton size="sm" aria-label="下一周" onClick={() => setWeekOffset((w) => w + 1)}>
                <ChevronRight size={14} />
              </PocketIconButton>
            </div>
          )}
        </div>

        <div className="tb-head-right">
          <button
            type="button"
            className={`tb-sync-pill tone-${syncBanner.tone}`}
            data-testid="task-sync-status"
            data-sync-kind={syncBanner.kind}
            disabled={!syncBanner.retryable || syncBusy}
            title={syncBanner.detail}
            onClick={() => void handleManualSync()}
          >
            {syncBusy ? (
              <RefreshCw size={11.5} className="spin" />
            ) : syncBanner.kind === "conflict" || syncBanner.kind === "storage_failed" || syncBanner.kind === "error" ? (
              <AlertTriangle size={11.5} />
            ) : syncBanner.kind === "synced" ? (
              <Cloud size={11.5} />
            ) : syncBanner.kind === "pending" ? (
              <Clock size={11.5} />
            ) : (
              <CloudOff size={11.5} />
            )}
            <span>{syncBusy ? "同步中…" : syncBanner.label}</span>
          </button>

          <div className="tb-seg" role="tablist" aria-label="日历视图">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "month"}
              className={`tb-seg-btn${viewMode === "month" ? " is-active" : ""}`}
              data-testid="task-board-view-month"
              onClick={() => setViewMode("month")}
            >
              <Calendar size={12} />
              <span>月</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "week"}
              className={`tb-seg-btn${viewMode === "week" ? " is-active" : ""}`}
              data-testid="task-board-view-week"
              onClick={() => setViewMode("week")}
            >
              <Columns3 size={12} />
              <span>周</span>
            </button>
          </div>

          <PocketButton
            size="sm"
            variant="primary"
            data-testid="task-board-new-btn"
            onClick={() => {
              setNewDateKey(selectedDateKey || todayKey);
              setNewScheduledTime("");
              setNewTriggerAssistant(false);
              setNewTriggerTouched(false);
              setCreateOpen(true);
            }}
          >
            <Plus size={13} />
            <span>新建</span>
          </PocketButton>
        </div>
      </header>

      {!isDemo && (sync?.storageFailed || sync?.error) ? (
        <div className="tb-sync-banner is-error" data-testid="task-sync-alert" role="status">
          <AlertTriangle size={13} />
          <span className="tb-sync-banner-text">
            {sync?.storageFailed ? "本机缓存写入失败：" : "云端同步异常："}
            {sync?.error || "未上传修改可能在退出后丢失"}
          </span>
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="task-sync-retry-btn"
            disabled={syncBusy}
            onClick={() => void handleManualSync()}
          >
            <RefreshCw size={11.5} />
            <span>重试同步</span>
          </PocketButton>
        </div>
      ) : null}

      {conflictItems.length > 0 ? (
        <div className="tb-sync-banner is-conflict" data-testid="task-sync-conflicts" role="alert">
          <div className="tb-sync-conflict-head">
            <AlertTriangle size={13} />
            <strong>存在 {conflictItems.length} 项跨设备同步冲突</strong>
            <span className="faint">请决定保留本机修改或采用云端最新版本</span>
          </div>
          <div className="tb-sync-conflict-list">
            {conflictItems.map((item) => (
              <div key={item.rawKey} className="tb-sync-conflict-row" data-conflict-key={item.rawKey}>
                <span className="truncate">
                  {item.kind === "source" ? "来源 · " : ""}
                  {item.label}
                </span>
                <div className="tb-sync-conflict-actions">
                  {item.kind === "task" ? (
                    <PocketButton size="sm" variant="ghost" onClick={() => setDetailTaskId(item.id)}>
                      查看
                    </PocketButton>
                  ) : null}
                  <PocketButton
                    size="sm"
                    variant="soft"
                    data-testid={`task-conflict-local-${item.rawKey}`}
                    onClick={() => {
                      resolveBoardConflict(item.rawKey, "local");
                      toast("已保留本机版本并重新提交同步");
                    }}
                  >
                    保留本机
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    data-testid={`task-conflict-remote-${item.rawKey}`}
                    onClick={() => {
                      resolveBoardConflict(item.rawKey, "remote");
                      toast("已采用云端版本");
                    }}
                  >
                    采用云端
                  </PocketButton>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Default View: Everyday Monthly Calendar (left) + Selected Date & Backlog (right) */}
      {viewMode === "month" ? (
        <div className="tb-month-layout" data-testid="task-month-layout">
          <section className="tb-month-main" aria-label="月历">
            <div className="tb-month-weekdays">
              {WEEKDAY_HEADERS.map((wd) => (
                <div key={wd} className="tb-month-wd">{wd}</div>
              ))}
            </div>
            <div className={`tb-month-grid${monthCells.length > 35 ? " is-six-rows" : ""}`}>
              {monthCells.map((cell) => {
                const cellTasks = tasksByDate.get(cell.dateKey) ?? [];
                const isSelected = cell.dateKey === selectedDateKey;
                const isDrop = dropDateKey === cell.dateKey;
                return (
                  <div
                    key={cell.dateKey}
                    data-testid={`task-month-cell-${cell.dateKey}`}
                    className={`tb-month-cell${cell.inMonth ? "" : " is-outside"}${cell.isToday ? " is-today" : ""}${isSelected ? " is-selected" : ""}${isDrop ? " is-drop-target" : ""}`}
                    onClick={() => {
                      setSelectedDateKey(cell.dateKey);
                      setSideTab("day");
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dropDateKey !== cell.dateKey) setDropDateKey(cell.dateKey);
                    }}
                    onDragLeave={() => setDropDateKey((cur) => (cur === cell.dateKey ? null : cur))}
                    onDrop={(e) => handleDropOnDate(e, cell.dateKey)}
                  >
                    <div className="tb-cell-hd">
                      <span className={`tb-cell-day mono num${cell.isToday ? " is-today-pill" : ""}`}>
                        {cell.day}
                      </span>
                      {cellTasks.length > 0 ? (
                        <span className="tb-cell-cnt mono num">{cellTasks.length}</span>
                      ) : null}
                    </div>
                    <div className="tb-cell-pills">
                      {cellTasks.slice(0, 3).map((t) => (
                        <button
                          key={t.id}
                          type="button"
                          draggable
                          className={`tb-cell-pill status-${t.status} pri-${t.priority}`}
                          title={t.title}
                          onDragStart={(e) => handleCardDragStart(e, t.id)}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedDateKey(cell.dateKey);
                            setDetailTaskId(t.id);
                          }}
                        >
                          <span className="tb-cell-pill-dot" aria-hidden="true" />
                          <span className="truncate">{t.title}</span>
                        </button>
                      ))}
                      {cellTasks.length > 3 ? (
                        <div className="tb-cell-more">+{cellTasks.length - 3} 项</div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Right Panel: Selected Date Task List & Draggable Backlog */}
          <aside className="tb-month-side" aria-label="当日任务列表">
            <div className="tb-side-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === "day"}
                className={`tb-side-tab${sideTab === "day" ? " is-active" : ""}`}
                onClick={() => setSideTab("day")}
              >
                <span>{selectedDayMeta.isToday ? "今日" : selectedDateKey.slice(5)}</span>
                <span className="mono num">{selectedDayTasks.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sideTab === "backlog"}
                className={`tb-side-tab${sideTab === "backlog" ? " is-active" : ""}`}
                onClick={() => setSideTab("backlog")}
              >
                <span>待排期</span>
                <span className="mono num">{backlogTasks.length}</span>
              </button>
            </div>

            {sideTab === "day" ? (
              <div className="tb-side-sub">
                <strong>{selectedDateKey}</strong>
                <span>{selectedDayMeta.primary} · {selectedDayMeta.secondary}</span>
              </div>
            ) : (
              <div
                className={`tb-side-dropzone${dropDateKey === "backlog" ? " is-drop-target" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dropDateKey !== "backlog") setDropDateKey("backlog");
                }}
                onDragLeave={() => setDropDateKey((cur) => (cur === "backlog" ? null : cur))}
                onDrop={(e) => handleDropOnDate(e, "backlog")}
              >
                拖拽任务卡片到左侧月历即可排期
              </div>
            )}

            <form
              className="tb-side-quick-add"
              onSubmit={(e) => {
                e.preventDefault();
                handleQuickAdd();
              }}
            >
              <input
                type="text"
                className="tb-inline-input"
                placeholder={sideTab === "backlog" ? "+ 添加待排期任务，回车保存…" : "+ 添加当日任务，回车保存…"}
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
              />
            </form>

            <div className="tb-side-list">
              {(sideTab === "day" ? selectedDayTasks : backlogTasks).length === 0 ? (
                <div className="tb-side-empty">
                  {sideTab === "day" ? "这一天暂无安排，可在上方快速记录或从待排期拖入" : "暂无待排期任务"}
                </div>
              ) : (
                (sideTab === "day" ? selectedDayTasks : backlogTasks).map(renderSideTaskItem)
              )}
            </div>
          </aside>
        </div>
      ) : (
        /* Optional Secondary Week View */
        <div className="tb-columns" role="region" aria-label="周排期视图">
          {weekColumns.map((colKey) => {
            const colInfo = formatDayColumnLabel(colKey, todayKey);
            const colTasks = tasksByDate.get(colKey) ?? [];
            const isDrop = dropDateKey === colKey;
            return (
              <section
                key={colKey}
                data-testid={`task-col-${colKey}`}
                className={`tb-col${colInfo.isToday ? " is-today" : ""}${colKey === "backlog" ? " is-backlog" : ""}${isDrop ? " is-drop-target" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dropDateKey !== colKey) setDropDateKey(colKey);
                }}
                onDragLeave={() => setDropDateKey((cur) => (cur === colKey ? null : cur))}
                onDrop={(e) => handleDropOnDate(e, colKey)}
              >
                <div className="tb-col-head">
                  <span className="tb-col-primary">{colInfo.primary}</span>
                  <span className="tb-col-secondary mono">{colInfo.secondary}</span>
                  <span className="tb-col-count mono num">{colTasks.length}</span>
                </div>
                <div className="tb-col-list">{colTasks.map(renderSideTaskItem)}</div>
                <form
                  className="tb-inline-add"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const raw = (inlineDraftByCol[colKey] ?? "").trim();
                    if (!raw) return;
                    createTaskCard({ title: raw, dateKey: colKey, source: "manual" });
                    setInlineDraftByCol((prev) => ({ ...prev, [colKey]: "" }));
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
          })}
        </div>
      )}

      {/* Centered Task Detail & Cloud-Synced Traceability Modal */}
      <PocketModal
        open={detailTask !== null}
        onOpenChange={(open) => {
          if (!open) setDetailTaskId(null);
        }}
        title={detailTask?.title || "任务详情"}
        subtitle={detailTask ? `${detailTask.dateKey === "backlog" ? "待排期" : detailTask.dateKey} · ${STATUS_LABEL[detailTask.status]}` : undefined}
        width={640}
      >
        {detailTask ? (() => {
          const liveAgent = detailTask.assigneeAgentKey ? agentByKey.get(detailTask.assigneeAgentKey) : undefined;
          const snap = detailTask.trace?.sessionSnapshot;
          const traceMessages = detailTask.trace?.messages ?? [];
          const traceUi = deriveTaskTraceSyncState({ task: detailTask, sync, isDemo });
          const activeConflictKey = findTaskConflictKey(detailTask.id, sync?.conflicts);
          const activeDraft =
            detailDraft && detailDraft.taskId === detailTask.id ? detailDraft : createDetailDraft(detailTask);
          const concurrentFields = (["goal", "notes", "executionResult"] as DetailEditableField[]).filter(
            (f) => activeDraft.remoteChanged[f] !== null,
          );
          const renderFieldRemoteHint = (field: DetailEditableField) => {
            const remoteVal = activeDraft.remoteChanged[field];
            if (remoteVal === null) return null;
            return (
              <div className="tb-field-remote-warn" data-testid={`task-field-remote-warn-${field}`}>
                <span className="truncate">
                  另一设备已更新为：{remoteVal ? `「${remoteVal}」` : "（已清空）"}
                </span>
                <button
                  type="button"
                  className="tb-trace-retry-link"
                  data-testid={`task-field-adopt-remote-${field}`}
                  onClick={() =>
                    setDetailDraft((prev) =>
                      prev ? adoptRemoteFieldInDraft(prev, field, detailTask) : createDetailDraft(detailTask),
                    )
                  }
                >
                  采用云端值
                </button>
              </div>
            );
          };
          return (
            <div className="tb-detail-modal" data-testid="task-detail-modal">
              <div className="tb-detail-controls">
                <div className="tb-field">
                  <span>状态</span>
                  <PocketSelect
                    value={detailTask.status}
                    onValueChange={(v) => updateTaskCard(detailTask.id, { status: v as TaskStatus })}
                    options={[
                      { value: "todo", label: "待办" },
                      { value: "doing", label: "进行中" },
                      { value: "review", label: "待验收" },
                      { value: "done", label: "已完成" },
                    ]}
                  />
                </div>
                <div className="tb-field">
                  <span>优先级</span>
                  <PocketSelect
                    value={detailTask.priority}
                    onValueChange={(v) => updateTaskCard(detailTask.id, { priority: v as TaskPriority })}
                    options={[
                      { value: "p0", label: "P0 · 紧急" },
                      { value: "p1", label: "P1 · 正常" },
                      { value: "p2", label: "P2 · 稍后" },
                    ]}
                  />
                </div>
                <div className="tb-field">
                  <span>排期日期</span>
                  <PocketInput
                    mono
                    value={detailTask.dateKey}
                    onChange={(e) => updateTaskCard(detailTask.id, { dateKey: e.target.value.trim() || "backlog" })}
                    placeholder="YYYY-MM-DD 或 backlog"
                  />
                </div>
              </div>

              {(() => {
                const detailSchedState = evaluateDetailScheduleDraft({
                  dateKey: detailTask.dateKey,
                  draftTime: detailScheduleDraft,
                  triggerAssistant: detailTask.triggerAssistant,
                  lastTriggeredLabel: detailTask.lastTriggeredAt
                    ? fmtTraceTime(detailTask.lastTriggeredAt)
                    : undefined,
                });
                const canArmDetailWake = detailSchedState.canArmWake;
                const parsedDetailRange = parseTaskTimeRange(detailScheduleDraft);
                const detailDuration = computeRangeDurationLabel(parsedDetailRange.start, parsedDetailRange.end);
                const applyDetailScheduleValue = (val: string, opts?: { commitEmpty?: boolean }) => {
                  setDetailScheduleDraft(val);
                  const trimmed = val.trim();
                  if (!trimmed) {
                    if (opts?.commitEmpty) {
                      updateTaskCard(detailTask.id, { scheduledTime: "" });
                    }
                    return;
                  }
                  if (hasValidScheduledTimeOrder(trimmed)) {
                    if (detailTask.dateKey === "backlog") {
                      toast("待排期任务没有具体日期，请先填写 YYYY-MM-DD 排期日期", true);
                      return;
                    }
                    if (computeTaskTriggerAt(detailTask.dateKey, trimmed) === undefined) {
                      toast("该时段在当前时区不存在（如夏令时跳变空窗），请调整时间", true);
                      return;
                    }
                    const nextWake = resolveRetypedWakePreference(
                      detailWakePref,
                      detailTask.triggerAssistant,
                    );
                    updateTaskCard(detailTask.id, {
                      scheduledTime: trimmed,
                      triggerAssistant: nextWake,
                    });
                  }
                };
                return (
                  <div className="tb-sched-card" data-testid="task-detail-schedule-row">
                    <div className="tb-sched-top">
                      <div className="tb-sched-top-meta">
                        <strong>指定时间段（可选）</strong>
                        <small>{detailRangeEnabled ? "支持起止时间段或单一准点" : "未设时段，作为全天任务排期"}</small>
                      </div>
                      <PocketSwitch
                        data-testid="task-detail-range-toggle"
                        checked={detailRangeEnabled}
                        label="为该任务启用起止时段"
                        onCheckedChange={(on) => {
                          setDetailRangeEnabled(on);
                          if (!on) applyDetailScheduleValue("", { commitEmpty: true });
                          else applyDetailScheduleValue(detailTask.scheduledTime || "09:30-10:30");
                        }}
                      />
                    </div>
                    {detailRangeEnabled ? (
                      <div className="tb-sched-body">
                        <div className="tb-time-presets">
                          {TASK_TIME_PRESETS.map((preset) => (
                            <button
                              key={preset.value}
                              type="button"
                              className={`tb-time-preset${detailScheduleDraft.trim() === preset.value ? " is-active" : ""}`}
                              onClick={() => applyDetailScheduleValue(preset.value)}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>
                        <div className="tb-time-range-grid">
                          <label className="tb-field">
                            <span>开始时间</span>
                            <PocketSelect
                              ariaLabel="开始时间"
                              value={parsedDetailRange.start || "09:30"}
                              options={buildStartTimeOptions(parsedDetailRange.start)}
                              onValueChange={(nextStart) => {
                                const sMin = toMinutes(nextStart);
                                const eMin = toMinutes(parsedDetailRange.end);
                                const nextEnd =
                                  parsedDetailRange.end && sMin !== null && eMin !== null && eMin <= sMin
                                    ? addMinutesClamped(nextStart, 60)
                                    : parsedDetailRange.end;
                                applyDetailScheduleValue(formatTaskTimeRange(nextStart, nextEnd));
                              }}
                            />
                          </label>
                          <span className="tb-time-range-sep" aria-hidden="true">→</span>
                          <label className="tb-field">
                            <span>结束时间（可选）</span>
                            <PocketSelect
                              ariaLabel="结束时间"
                              value={parsedDetailRange.end}
                              options={buildEndTimeOptions(parsedDetailRange.start, parsedDetailRange.end)}
                              onValueChange={(nextEnd) => {
                                const baseStart = parsedDetailRange.start || "09:30";
                                applyDetailScheduleValue(formatTaskTimeRange(baseStart, nextEnd));
                              }}
                            />
                          </label>
                          {detailDuration ? (
                            <span className="tb-time-dur-pill">{detailDuration}</span>
                          ) : null}
                        </div>
                        <div className="tb-time-custom-row">
                          <span>自定义微调</span>
                          <PocketInput
                            mono
                            aria-invalid={detailSchedState.isInvalid || undefined}
                            value={detailScheduleDraft}
                            onChange={(e) => applyDetailScheduleValue(e.target.value)}
                            onBlur={() => {
                              const trimmed = detailScheduleDraft.trim();
                              if (!trimmed) {
                                if (detailTask.scheduledTime) {
                                  setDetailScheduleDraft(detailTask.scheduledTime);
                                }
                                return;
                              }
                              if (!detailSchedState.isInvalid) return;
                              toast(
                                detailTask.scheduledTime
                                  ? `触发时段「${trimmed}」无效（${detailSchedState.helperText}），已恢复为 ${detailTask.scheduledTime}`
                                  : `触发时段「${trimmed}」无效：${detailSchedState.helperText}`,
                                true,
                              );
                              setDetailScheduleDraft(detailTask.scheduledTime || "");
                            }}
                            placeholder="如 09:30 或 14:00-15:00"
                          />
                        </div>
                      </div>
                    ) : null}
                    <div className="tb-sched-wake">
                      <div className="tb-sched-switch-meta">
                        <strong>到点唤醒小羊</strong>
                        <small>{detailSchedState.helperText}</small>
                      </div>
                      <PocketSwitch
                        data-testid="task-detail-trigger-switch"
                        checked={canArmDetailWake && Boolean(detailTask.triggerAssistant)}
                        disabled={!canArmDetailWake}
                        onCheckedChange={(checked) => {
                          setDetailWakePref(checked);
                          updateTaskCard(detailTask.id, { triggerAssistant: checked });
                        }}
                        label="到点唤醒小羊主动处理"
                      />
                    </div>
                  </div>
                );
              })()}

              <div className="tb-field">
                <span>完成目标</span>
                <PocketInput
                  value={activeDraft.values.goal}
                  onChange={(e) => handleDetailFieldChange("goal", e.target.value)}
                  placeholder="明确这项任务做到什么程度算完成…"
                />
                {renderFieldRemoteHint("goal")}
              </div>

              <div className="tb-field">
                <span>详细说明</span>
                <PocketTextarea
                  rows={3}
                  value={activeDraft.values.notes}
                  onChange={(e) => handleDetailFieldChange("notes", e.target.value)}
                  placeholder="补充背景、约束条件或参考链接…"
                />
                {renderFieldRemoteHint("notes")}
              </div>

              {/* Execution Result & Session Traceability (honest server-receipt status) */}
              <div className="tb-trace-box" data-testid="task-cloud-trace" data-trace-sync-status={traceUi.status}>
                <div className="tb-trace-head">
                  <span className="tb-trace-head-title">
                    {traceUi.hasConflict ? (
                      <AlertTriangle size={13} />
                    ) : traceUi.status === "synced" ? (
                      <Cloud size={13} />
                    ) : traceUi.status === "pending" ? (
                      <Clock size={13} />
                    ) : (
                      <CloudOff size={13} />
                    )}
                    <strong>{traceUi.modalHeading}</strong>
                  </span>
                  {traceUi.status === "synced" && detailTask.trace?.cloudSyncedAt ? (
                    <span className="tb-trace-sync faint mono">
                      <Clock size={11} />
                      <span>{fmtTraceTime(detailTask.trace.cloudSyncedAt)}</span>
                    </span>
                  ) : !isDemo && (traceUi.status === "pending" || traceUi.status === "failed" || traceUi.status === "storage_failed") ? (
                    <button
                      type="button"
                      className="tb-trace-retry-link"
                      data-testid="task-trace-retry-btn"
                      disabled={syncBusy}
                      onClick={() => void handleManualSync()}
                    >
                      <RefreshCw size={11} />
                      <span>{syncBusy ? "同步中…" : "重试同步"}</span>
                    </button>
                  ) : null}
                </div>

                {traceUi.hasConflict && activeConflictKey ? (
                  <div className="tb-trace-conflict-bar" data-testid="task-detail-conflict-bar">
                    <span>此任务在另一台设备上有更新版本，请选择保留：</span>
                    <div className="tb-sync-conflict-actions">
                      <PocketButton
                        size="sm"
                        variant="soft"
                        data-testid="task-detail-conflict-local"
                        onClick={() => {
                          resolveBoardConflict(activeConflictKey, "local");
                          toast("已保留本机版本并重新提交同步");
                        }}
                      >
                        保留本机
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="primary"
                        data-testid="task-detail-conflict-remote"
                        onClick={() => {
                          resolveBoardConflict(activeConflictKey, "remote");
                          toast("已采用云端版本");
                        }}
                      >
                        采用云端
                      </PocketButton>
                    </div>
                  </div>
                ) : null}

                {snap || detailTask.assigneeAgentKey ? (
                  <div className="tb-trace-session">
                    <VendorIcon harness={liveAgent?.harness || snap?.harness || "agent"} isShell={false} size={14} />
                    <div className="tb-trace-session-meta">
                      <strong className="truncate">{snap?.title || detailTask.assigneeLabel || detailTask.assigneeAgentKey}</strong>
                      <small className="mono truncate">
                        {liveAgent ? "会话在线" : traceUi.archivedSessionNote}
                        {snap?.deviceName ? ` · ${snap.deviceName}` : ""}
                      </small>
                    </div>
                    {liveAgent ? (
                      <PocketButton size="sm" variant="soft" onClick={() => {
                        setDetailTaskId(null);
                        openAgentTab(liveAgent.key, "chat");
                      }}>
                        <span>打开会话</span>
                        <ArrowUpRight size={12} />
                      </PocketButton>
                    ) : (
                      <PocketBadge tone="neutral">已归档</PocketBadge>
                    )}
                  </div>
                ) : null}

                <div className="tb-field">
                  <span>AI 执行结果</span>
                  <PocketTextarea
                    rows={2}
                    value={activeDraft.values.executionResult}
                    onChange={(e) => handleDetailFieldChange("executionResult", e.target.value)}
                    placeholder="记录 AI 执行结果、产出结论或提交哈希（会话结束后仍保留）"
                  />
                  {renderFieldRemoteHint("executionResult")}
                </div>

                {traceMessages.length > 0 ? (
                  <div className="tb-trace-msgs">
                    <div className="between" style={{ gap: 8 }}>
                      <span className="faint" style={{ fontSize: 11 }}>关联消息（{traceMessages.length}）</span>
                      {traceMessages.length > 4 ? (
                        <button
                          type="button"
                          className="tb-trace-retry-link"
                          data-testid="task-trace-toggle-msgs"
                          onClick={() => setShowAllTraceMsgs((v) => !v)}
                        >
                          {showAllTraceMsgs ? "仅看最近 4 条" : `查看全部 ${traceMessages.length} 条`}
                        </button>
                      ) : null}
                    </div>
                    {(showAllTraceMsgs ? traceMessages : traceMessages.slice(-4)).map((m) => (
                      <div key={m.id} className="tb-trace-msg-row">
                        <span className="tb-trace-msg-role mono">{m.role}</span>
                        <span className="tb-trace-msg-txt">{m.text}</span>
                        <span className="faint mono" style={{ fontSize: 10, flexShrink: 0 }}>{fmtTraceTime(m.ts)}</span>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* Dispatch via HRP */}
                <div className="tb-trace-dispatch">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <PocketSelect
                      value={dispatchAgentKey || onlineAgents[0]?.key || ""}
                      onValueChange={setDispatchAgentKey}
                      options={
                        onlineAgents.length > 0
                          ? onlineAgents.map((a) => ({
                              value: a.key,
                              label: `${a.title || a.localId} (${devicesMap[a.deviceId]?.name || a.deviceId})`,
                            }))
                          : [{ value: "", label: "暂无在线 Agent" }]
                      }
                    />
                  </div>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={dispatchBusy || onlineAgents.length === 0}
                    onClick={() => void handleDispatchFromDetail()}
                  >
                    <Send size={12} />
                    <span>{dispatchBusy ? "派发中…" : "HRP 派发"}</span>
                  </PocketButton>
                </div>
              </div>

              <div className="between wrap" style={{ gap: 8, paddingTop: 4 }}>
                <PocketButton
                  size="sm"
                  variant="danger"
                  onClick={() => {
                    deleteTaskCard(detailTask.id);
                    setDetailTaskId(null);
                    toast("任务已删除");
                  }}
                >
                  <Trash2 size={12.5} />
                  <span>删除</span>
                </PocketButton>
                <div className="row" style={{ gap: 8 }}>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    onClick={() => updateTaskCard(detailTask.id, { status: NEXT_STATUS[detailTask.status] })}
                  >
                    <CheckCircle2 size={12.5} />
                    <span>{detailTask.status === "done" ? "重新打开" : "标记完成"}</span>
                  </PocketButton>
                  {concurrentFields.length > 0 ? (
                    <PocketButton
                      size="sm"
                      variant="danger"
                      data-testid="task-detail-force-save"
                      onClick={() => handleSaveDetailEdits(true)}
                    >
                      仍覆盖保存
                    </PocketButton>
                  ) : (
                    <PocketButton size="sm" variant="primary" onClick={() => handleSaveDetailEdits(false)}>
                      保存更改
                    </PocketButton>
                  )}
                </div>
              </div>
            </div>
          );
        })() : null}
      </PocketModal>

      {/* Create Task Modal */}
      <PocketModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="新建任务"
        subtitle="规划日期与可选起止时段，到点自动唤醒小羊查看、分析或派发 Agent"
        width={600}
      >
        <div className="stack" style={{ gap: 14 }}>
          <PocketInput
            placeholder="任务标题"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            autoFocus
          />
          <PocketInput
            placeholder="完成目标（明确验收标准，可选）"
            value={newGoal}
            onChange={(e) => setNewGoal(e.target.value)}
          />
          <PocketTextarea
            rows={3}
            placeholder="详细说明或上下文（可选）"
            value={newNotes}
            onChange={(e) => setNewNotes(e.target.value)}
          />
          <div className="tb-modal-grid">
            <label className="tb-field">
              <span>排期日期</span>
              <PocketInput
                mono
                value={newDateKey}
                onChange={(e) => {
                  const nextDate = e.target.value;
                  setNewDateKey(nextDate);
                  if (!newTriggerTouched && canArmTaskScheduleWake(nextDate.trim(), newScheduledTime.trim())) {
                    setNewTriggerAssistant(true);
                  }
                }}
                placeholder="YYYY-MM-DD 或 backlog"
              />
            </label>
            <label className="tb-field">
              <span>优先级</span>
              <PocketSelect
                value={newPriority}
                onValueChange={(v) => setNewPriority(v as TaskPriority)}
                options={[
                  { value: "p0", label: "P0 · 紧急" },
                  { value: "p1", label: "P1 · 正常" },
                  { value: "p2", label: "P2 · 稍后" },
                ]}
              />
            </label>
          </div>
          {(() => {
            const parsedNewRange = parseTaskTimeRange(newScheduledTime);
            const newDuration = computeRangeDurationLabel(parsedNewRange.start, parsedNewRange.end);
            const applyNewScheduleValue = (v: string) => {
              setNewScheduledTime(v);
              const trimmed = v.trim();
              if (!trimmed) {
                if (!newTriggerTouched) setNewTriggerAssistant(false);
              } else if (!newTriggerTouched && canArmTaskScheduleWake(effectiveNewDateKey, trimmed)) {
                setNewTriggerAssistant(true);
              }
            };
            return (
              <div className="tb-sched-card" data-testid="task-create-schedule-card">
                <div className="tb-sched-top">
                  <div className="tb-sched-top-meta">
                    <strong>指定时间段（可选）</strong>
                    <small>{newRangeEnabled ? "选择起止时段，或留空结束时间仅设准点" : "默认全天排期，开启后可选择起止时段"}</small>
                  </div>
                  <PocketSwitch
                    data-testid="task-create-range-toggle"
                    checked={newRangeEnabled}
                    label="指定起止时间段"
                    onCheckedChange={(on) => {
                      setNewRangeEnabled(on);
                      if (!on) applyNewScheduleValue("");
                      else applyNewScheduleValue(newScheduledTime.trim() || "09:30-10:30");
                    }}
                  />
                </div>
                {newRangeEnabled ? (
                  <div className="tb-sched-body">
                    <div className="tb-time-presets">
                      {TASK_TIME_PRESETS.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          className={`tb-time-preset${newScheduledTime.trim() === preset.value ? " is-active" : ""}`}
                          onClick={() => applyNewScheduleValue(preset.value)}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    <div className="tb-time-range-grid">
                      <label className="tb-field">
                        <span>开始时间</span>
                        <PocketSelect
                          ariaLabel="新建任务开始时间"
                          value={parsedNewRange.start || "09:30"}
                          options={buildStartTimeOptions(parsedNewRange.start)}
                          onValueChange={(nextStart) => {
                            const sMin = toMinutes(nextStart);
                            const eMin = toMinutes(parsedNewRange.end);
                            const nextEnd =
                              parsedNewRange.end && sMin !== null && eMin !== null && eMin <= sMin
                                ? addMinutesClamped(nextStart, 60)
                                : parsedNewRange.end;
                            applyNewScheduleValue(formatTaskTimeRange(nextStart, nextEnd));
                          }}
                        />
                      </label>
                      <span className="tb-time-range-sep" aria-hidden="true">→</span>
                      <label className="tb-field">
                        <span>结束时间（可选）</span>
                        <PocketSelect
                          ariaLabel="新建任务结束时间"
                          value={parsedNewRange.end}
                          options={buildEndTimeOptions(parsedNewRange.start, parsedNewRange.end)}
                          onValueChange={(nextEnd) => {
                            const baseStart = parsedNewRange.start || "09:30";
                            applyNewScheduleValue(formatTaskTimeRange(baseStart, nextEnd));
                          }}
                        />
                      </label>
                      {newDuration ? <span className="tb-time-dur-pill">{newDuration}</span> : null}
                    </div>
                    <div className="tb-time-custom-row">
                      <span>自定义微调</span>
                      <PocketInput
                        mono
                        value={newScheduledTime}
                        onChange={(e) => applyNewScheduleValue(e.target.value)}
                        placeholder="如 09:30 或 14:00-15:00"
                      />
                    </div>
                  </div>
                ) : null}
                <div className="tb-sched-wake">
                  <div className="tb-sched-switch-meta">
                    <strong>到点唤醒小羊</strong>
                    <small>{newWakeHelperText}</small>
                  </div>
                  <PocketSwitch
                    data-testid="task-create-trigger-switch"
                    checked={canArmNewWake && newTriggerAssistant}
                    disabled={!canArmNewWake}
                    onCheckedChange={(checked) => {
                      setNewTriggerTouched(true);
                      setNewTriggerAssistant(checked);
                    }}
                    label="到点唤醒小羊主动处理"
                  />
                </div>
              </div>
            );
          })()}
          <label className="tb-field">
            <span>立即指派给 Agent（可选，将通过 HRP 派发）</span>
            <PocketSelect
              value={newAssigneeKey}
              onValueChange={setNewAssigneeKey}
              options={[
                { value: "", label: "暂不指派" },
                ...onlineAgents.map((a) => ({
                  value: a.key,
                  label: `${a.title || a.localId} (${devicesMap[a.deviceId]?.name || a.deviceId})`,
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
    </div>
  );
});
