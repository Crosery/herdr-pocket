import { memo, useCallback, useEffect, useMemo, useState, type DragEvent } from "react";
import {
  AlertTriangle,
  Bot,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cloud,
  CloudOff,
  Columns3,
  EyeOff,
  Flame,
  ListTodo,
  Plus,
  RefreshCw,
  Search,
  Sun,
  User,
  X,
} from "lucide-react";
import {
  TASK_SCHEDULED_TIME_RE,
  formatProjectedTaskOccurrenceBadge,
  projectCalendarTasksForDate,
  summarizeAssistantScheduleMix,
  type Agent,
  type ProjectedCalendarTask,
} from "@herdr-pocket/protocol";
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
  type TaskExecutor,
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
import {
  PocketButton,
  PocketIconButton,
  PocketInput,
  PocketModal,
  PocketSelect,
  PocketSwitch,
  PocketTextarea,
  useToast,
} from "../components/PocketUI";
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
import {
  MAX_MONTH_CELL_PILLS,
  STATUS_LABEL,
  WEEKDAY_HEADERS,
  formatTimestampShort,
  sortTasksForDay,
  summarizeDayDensity,
  type TasksViewMode,
} from "../components/taskboard/calendarUtils";
import {
  CALENDAR_CATEGORY_OPTIONS,
  DEFAULT_CALENDAR_FILTER_STATE,
  countCalendarCategories,
  countHiddenDoneTasks,
  filterCalendarTasks,
  formatTaskDisplayTitle,
  formatTaskRecurrenceBadge,
  partitionDayTasksForLayering,
  resolveTaskExecutor,
  type TaskCalendarCategory,
  type TaskPriorityFilter,
} from "../components/taskboard/taskCalendarFilter";
import { MiniDatePicker } from "../components/taskboard/MiniDatePicker";
import { useMonthSelection } from "../components/taskboard/useMonthSelection";
import { TaskRowCard } from "../components/taskboard/TaskRowCard";
import { TaskAgendaView } from "../components/taskboard/TaskAgendaView";
import { TaskFocusView } from "../components/taskboard/TaskFocusView";
import { TaskDetailDrawer } from "../components/taskboard/TaskDetailDrawer";
import "../styles/task-board.css";

type SideListTab = "day" | "backlog";

const VIEW_MODE_STORAGE_KEY = "herdr-pocket-task-view-mode-v1";
const DEFAULT_TIME_RANGE = "09:30-10:30";
const DEFAULT_START_TIME = "09:30";
const DEFAULT_RANGE_STEP_MINUTES = 60;

function loadInitialViewMode(): TasksViewMode {
  try {
    const saved = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (saved === "focus" || saved === "month" || saved === "week" || saved === "agenda") {
      return saved;
    }
  } catch {
    // ignore unavailable storage
  }
  return "month";
}

/**
 * Tasks (`任务`) view:
 * - Clean Month / Week / Agenda view switch with filter chips, search, quick-add per day, and drag-and-drop
 * - Fast inline status cycling, completion toggling, and 1-click quick rescheduling
 * - Spacious slide-over Task Detail Drawer with editable title, structured goal, Markdown notes,
 *   custom mini date picker, auto-wake assistant controls, and full chronological AI execution timeline.
 */
/**
 * Builds a deterministic structural signature of dispatchable online non-shell agents so
 * `TaskBoardView` ignores unrelated liveStore heartbeats, token usage ticks, and terminal pulses.
 */
export function selectTaskBoardOnlineAgentSig(state: {
  agents: Record<string, Agent[]>;
  devices: Record<string, { online?: boolean; name?: string }>;
}): string {
  const parts: string[] = [];
  for (const arr of Object.values(state.agents)) {
    for (const a of arr) {
      if (a.isShell || a.exitedToShell) continue;
      const dev = state.devices[a.deviceId];
      if (dev?.online === false) continue;
      parts.push(
        `${a.key}\u0001${a.status}\u0001${a.title ?? ""}\u0001${a.localId}\u0001${a.deviceId}\u0001${dev?.name ?? ""}`,
      );
    }
  }
  parts.sort();
  return parts.join("\u0002");
}

export const TaskBoardView = memo(function TaskBoardView() {
  const toast = useToast();
  const tasks = taskBoardStore.use((s) => s.tasks);
  const sources = taskBoardStore.use((s) => s.sources);
  const sync = taskBoardStore.use((s) => s.sync);
  const onlineAgentSig = liveStore.use(selectTaskBoardOnlineAgentSig);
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

  const handleManualSync = useCallback(async () => {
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
  }, [isDemo, syncBusy, isOnline, toast]);

  const todayKey = useMemo(() => formatDateKey(), []);
  const nowDate = useMemo(() => new Date(), []);
  const [viewMode, setViewMode] = useState<TasksViewMode>(loadInitialViewMode);
  const selectViewMode = useCallback((next: TasksViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, next);
    } catch {
      // ignore unavailable storage
    }
  }, []);
  const [filterCategory, setFilterCategory] = useState<TaskCalendarCategory>(DEFAULT_CALENDAR_FILTER_STATE.category);
  const [hideDone, setHideDone] = useState<boolean>(DEFAULT_CALENDAR_FILTER_STATE.hideDone);
  const [priorityFilter, setPriorityFilter] = useState<TaskPriorityFilter>(DEFAULT_CALENDAR_FILTER_STATE.priority);
  const [searchQuery, setSearchQuery] = useState(DEFAULT_CALENDAR_FILTER_STATE.query);
  const [routineGroupOpen, setRoutineGroupOpen] = useState(true);
  const [cursorYear, setCursorYear] = useState(() => nowDate.getFullYear());
  const [cursorMonth0, setCursorMonth0] = useState(() => nowDate.getMonth());
  const { bindDay, revealSelected } = useMonthSelection();
  const [selectedDateKey, setSelectedDateKey] = useState(todayKey);
  const [sideTab, setSideTab] = useState<SideListTab>("day");
  const [weekOffset, setWeekOffset] = useState(0);
  const [draggedTaskId, setDraggedTaskId] = useState<string | null>(null);
  const [dropDateKey, setDropDateKey] = useState<string | null>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [inlineDraftByCol, setInlineDraftByCol] = useState<Record<string, string>>({});

  // Slide-over Task Detail Drawer state (tracks per-field dirty flags + remote conflict reconciliation)
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const detailTask = useMemo(
    () => (detailTaskId ? tasks.find((t) => t.id === detailTaskId) ?? null : null),
    [detailTaskId, tasks],
  );
  const [detailDraft, setDetailDraft] = useState<DetailDraftState | null>(null);
  const [dispatchAgentKey, setDispatchAgentKey] = useState("");
  const [dispatchBusy, setDispatchBusy] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newGoal, setNewGoal] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [newDateKey, setNewDateKey] = useState(todayKey);
  const [newScheduledTime, setNewScheduledTime] = useState("");
  const [newRangeEnabled, setNewRangeEnabled] = useState(false);
  const [newExecutor, setNewExecutor] = useState<TaskExecutor>("human");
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
  }, [detailTask?.id]);

  useEffect(() => {
    if (!detailTask) return;
    setDetailScheduleDraft(detailTask.scheduledTime || "");
    if (detailTask.scheduledTime?.trim()) setDetailRangeEnabled(true);
  }, [detailTask?.scheduledTime]);

  const { onlineAgents, devicesMap } = useMemo(() => {
    void onlineAgentSig;
    const snap = liveStore.get();
    const list: Agent[] = [];
    for (const arr of Object.values(snap.agents)) {
      for (const a of arr) {
        if (!a.isShell && !a.exitedToShell && snap.devices[a.deviceId]?.online !== false) {
          list.push(a);
        }
      }
    }
    list.sort((a, b) => (a.status === "working" ? -1 : 1) - (b.status === "working" ? -1 : 1));
    return { onlineAgents: list, devicesMap: snap.devices };
  }, [onlineAgentSig]);

  const agentByKey = useMemo(() => new Map(onlineAgents.map((a) => [a.key, a])), [onlineAgents]);

  const categoryCounts = useMemo(
    () => countCalendarCategories(tasks, { hideDone, priority: priorityFilter, query: searchQuery }),
    [tasks, hideDone, priorityFilter, searchQuery],
  );
  const hiddenDoneCount = useMemo(
    () => countHiddenDoneTasks(tasks, { category: filterCategory, priority: priorityFilter, query: searchQuery }),
    [tasks, filterCategory, priorityFilter, searchQuery],
  );
  const visibleTasks = useMemo(
    () =>
      filterCalendarTasks(tasks, {
        category: filterCategory,
        hideDone,
        priority: priorityFilter,
        query: searchQuery,
      }),
    [tasks, filterCategory, hideDone, priorityFilter, searchQuery],
  );
  const focusTasks = useMemo(
    () =>
      filterCalendarTasks(tasks, {
        category: "all",
        hideDone: false,
        priority: priorityFilter,
        query: searchQuery,
      }),
    [tasks, priorityFilter, searchQuery],
  );
  const overdueHumanTasks = useMemo(
    () =>
      tasks.filter(
        (t) =>
          t.dateKey !== "backlog" &&
          t.dateKey < todayKey &&
          t.status !== "done" &&
          resolveTaskExecutor(t) === "human",
      ),
    [tasks, todayKey],
  );
  const hasActiveFilter =
    filterCategory !== "all" ||
    priorityFilter !== "all" ||
    searchQuery.trim().length > 0 ||
    (hideDone && hiddenDoneCount > 0);

  const resetFilters = useCallback(() => {
    setFilterCategory("all");
    setPriorityFilter("all");
    setHideDone(false);
    setSearchQuery("");
  }, []);

  const monthCells = useMemo(
    () => buildMonthGridDays(cursorYear, cursorMonth0, todayKey),
    [cursorYear, cursorMonth0, todayKey],
  );

  const tasksByDate = useMemo(() => {
    const map = new Map<string, TaskCard[]>();
    for (const t of visibleTasks) {
      const list = map.get(t.dateKey) ?? [];
      list.push(t);
      map.set(t.dateKey, list);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, sortTasksForDay(list));
    }
    return map;
  }, [visibleTasks]);

  const projectedMonthTasksByDate = useMemo(() => {
    const map = new Map<string, ProjectedCalendarTask<TaskCard>[]>();
    for (const cell of monthCells) {
      map.set(cell.dateKey, sortTasksForDay(projectCalendarTasksForDate(visibleTasks, cell.dateKey, todayKey)));
    }
    return map;
  }, [monthCells, visibleTasks, todayKey]);

  const selectedDayTasks = useMemo(
    () => sortTasksForDay(projectCalendarTasksForDate(visibleTasks, selectedDateKey, todayKey)),
    [visibleTasks, selectedDateKey, todayKey],
  );
  const selectedDaySplit = useMemo(
    () => partitionDayTasksForLayering(selectedDayTasks, filterCategory),
    [selectedDayTasks, filterCategory],
  );
  const selectedRoutineMix = useMemo(
    () =>
      summarizeAssistantScheduleMix(
        filterCategory === "routine" ? selectedDaySplit.primary : selectedDaySplit.routines,
      ),
    [filterCategory, selectedDaySplit],
  );
  const backlogTasks = useMemo(() => tasksByDate.get("backlog") ?? [], [tasksByDate]);
  const dayKeys = useMemo(() => buildCalendarDayKeys(weekOffset), [weekOffset]);
  const weekColumns = useMemo(() => ["backlog", ...dayKeys], [dayKeys]);
  const projectedWeekTasksByDate = useMemo(() => {
    const map = new Map<string, ProjectedCalendarTask<TaskCard>[]>();
    for (const colKey of weekColumns) {
      map.set(colKey, sortTasksForDay(projectCalendarTasksForDate(visibleTasks, colKey, todayKey)));
    }
    return map;
  }, [weekColumns, visibleTasks, todayKey]);

  const openCreateModalForDate = useCallback((targetDateKey: string) => {
    setNewDateKey(targetDateKey || todayKey);
    setNewScheduledTime("");
    setNewRangeEnabled(false);
    setNewExecutor("human");
    setNewTriggerAssistant(false);
    setNewTriggerTouched(false);
    setNewPriority("p1");
    setNewAssigneeKey("");
    setCreateOpen(true);
  }, [todayKey]);

  const stepMonth = (delta: -1 | 1) => {
    const dt = new Date(cursorYear, cursorMonth0 + delta, 1);
    setCursorYear(dt.getFullYear());
    setCursorMonth0(dt.getMonth());
  };
  const jumpToday = () => {
    const d = new Date();
    setCursorYear(d.getFullYear());
    setCursorMonth0(d.getMonth());
    if (selectedDateKey === todayKey) revealSelected();
    setSelectedDateKey(todayKey);
    setWeekOffset(0);
    setSideTab("day");
  };

  const handleCardDragStart = useCallback((e: DragEvent, taskId: string) => {
    setDraggedTaskId(taskId);
    e.dataTransfer.setData("text/plain", taskId);
    e.dataTransfer.effectAllowed = "move";
  }, []);

  const handleCardDragEnd = useCallback(() => {
    setDraggedTaskId(null);
    setDropDateKey(null);
  }, []);

  const handleDropOnDate = (e: DragEvent, targetDateKey: string) => {
    e.preventDefault();
    const id = draggedTaskId || e.dataTransfer.getData("text/plain");
    setDraggedTaskId(null);
    setDropDateKey(null);
    if (!id) return;
    moveTaskCard(id, { dateKey: targetDateKey });
    toast(targetDateKey === "backlog" ? "已移入待排期" : `已排期至 ${targetDateKey.slice(5)}`);
  };

  const handleStatusChange = useCallback((taskId: string, nextStatus: TaskStatus) => {
    updateTaskCard(taskId, { status: nextStatus });
  }, []);

  const handleRescheduleTask = useCallback(
    (taskId: string, targetDateKey: string, label: string) => {
      moveTaskCard(taskId, { dateKey: targetDateKey });
      toast(targetDateKey === "backlog" ? "已移入待排期" : `已改期至 ${label}`);
    },
    [toast],
  );

  const handleQuickAdd = () => {
    const title = quickTitle.trim();
    if (!title) return;
    const dateKey = sideTab === "backlog" ? "backlog" : selectedDateKey;
    createTaskCard({ title, dateKey, source: "manual", executor: "human" });
    setQuickTitle("");
  };

  const handleQuickAddFocusToday = useCallback(
    (title: string) => {
      createTaskCard({ title, dateKey: todayKey, source: "manual", executor: "human" });
      toast("已加入今天我要做的事");
    },
    [todayKey, toast],
  );

  const handleDetailExecutorChange = useCallback(
    (nextExec: TaskExecutor) => {
      if (!detailTask) return;
      if (nextExec === "human") {
        setDetailWakePref(false);
        updateTaskCard(detailTask.id, { executor: "human", triggerAssistant: false });
        toast("已切换为「我来做」");
        return;
      }
      setDetailWakePref(true);
      if (detailTask.dateKey === "backlog") {
        updateTaskCard(detailTask.id, { executor: "assistant" });
        toast("已切换为「助理自动做」，请补充排期日期与执行时间");
        return;
      }
      const nextTime = detailScheduleDraft.trim() || detailTask.scheduledTime || DEFAULT_START_TIME;
      if (!hasValidScheduledTimeOrder(nextTime) || computeTaskTriggerAt(detailTask.dateKey, nextTime) === undefined) {
        updateTaskCard(detailTask.id, { executor: "assistant" });
        toast("已切换为「助理自动做」，请先设置有效执行时间");
        return;
      }
      setDetailRangeEnabled(true);
      setDetailScheduleDraft(nextTime);
      updateTaskCard(detailTask.id, {
        executor: "assistant",
        scheduledTime: nextTime,
        triggerAssistant: true,
      });
      toast("已切换为「助理自动做」，到点将自动执行");
    },
    [detailTask, detailScheduleDraft, toast],
  );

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
    const wantAssistantWake = newExecutor === "assistant" && Boolean(trimmedNewSched) && newTriggerAssistant;
    const schedule = validateCreateTaskSchedule({
      dateKey: effectiveNewDateKey,
      scheduledTime: newScheduledTime,
      triggerAssistant: wantAssistantWake,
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
      executor: newExecutor,
      priority: newPriority,
      assigneeAgentKey: assignedAgent?.key,
      assigneeLabel: assignedAgent ? assignedAgent.title || assignedAgent.localId : undefined,
      source: assignedAgent ? "hrp" : "manual",
    });
    if (schedule.dateKey !== "backlog") {
      setSelectedDateKey(schedule.dateKey);
      const [y, m] = schedule.dateKey.split("-").map(Number);
      if (y && m) {
        setCursorYear(y);
        setCursorMonth0(m - 1);
      }
      setSideTab("day");
    } else {
      setSideTab("backlog");
    }
    if (assignedAgent) {
      const res = await assignAndDispatchTaskViaHrp(created.id, assignedAgent);
      toast(
        res.ok
          ? `已创建并派发给 ${assignedAgent.title || assignedAgent.localId}`
          : `已创建（派发失败：${res.error}）`,
        !res.ok,
      );
    } else {
      toast(resolveTaskExecutor(created) === "assistant" ? "已创建助理定时任务，到点将自动执行" : "已加入我的任务");
    }
    setCreateOpen(false);
    setNewTitle("");
    setNewGoal("");
    setNewNotes("");
    setNewScheduledTime("");
    setNewRangeEnabled(false);
    setNewExecutor("human");
    setNewTriggerAssistant(false);
    setNewTriggerTouched(false);
    setNewAssigneeKey("");
  };

  const handleDetailFieldChange = useCallback(
    (field: DetailEditableField, value: string) => {
      if (!detailTask) return;
      setDetailDraft((prev) => {
        const base = prev && prev.taskId === detailTask.id ? prev : createDetailDraft(detailTask);
        return editDetailDraftField(base, field, value);
      });
    },
    [detailTask],
  );

  const handleAdoptRemoteField = useCallback(
    (field: DetailEditableField) => {
      if (!detailTask) return;
      setDetailDraft((prev) =>
        prev ? adoptRemoteFieldInDraft(prev, field, detailTask) : createDetailDraft(detailTask),
      );
    },
    [detailTask],
  );

  const handleSaveDetailEdits = useCallback(
    (forceOverwrite = false): boolean => {
      if (!detailTask || !detailDraft) return false;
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
        return false;
      }
      const plan = computeDetailSavePlan(detailDraft, detailTask, { forceOverwrite });
      if (plan.blockedByConcurrentFields.length > 0) {
        setDetailDraft((prev) => (prev ? reconcileDetailDraftOnRemoteUpdate(prev, detailTask) : prev));
        const names = plan.blockedByConcurrentFields
          .map((f) => (f === "goal" ? "完成目标" : f === "notes" ? "详细说明" : "AI 执行结果"))
          .join("、");
        toast(`「${names}」已被另一设备更新，请先选择采用云端值或确认覆盖保存`, true);
        return false;
      }
      if (!plan.hasCardPatch && plan.executionResultUpdate === undefined) {
        toast("没有需要保存的本地修改");
        return true;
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
      return true;
    },
    [detailTask, detailDraft, detailScheduleDraft, toast],
  );

  const handleDispatchFromDetail = useCallback(async () => {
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
      toast(
        res.ok ? `已通过 Atma 派发给 ${target.title || target.localId}` : res.error || "派发失败",
        !res.ok,
      );
    } finally {
      setDispatchBusy(false);
    }
  }, [detailTask, dispatchAgentKey, onlineAgents, agentByKey, toast]);

  const selectedDayMeta = formatDayColumnLabel(selectedDateKey, todayKey);
  const selectedDayAllTasks = useMemo(
    () => projectCalendarTasksForDate(tasks, selectedDateKey, todayKey),
    [tasks, selectedDateKey, todayKey],
  );
  const selectedDayDensity = useMemo(
    () => summarizeDayDensity(selectedDayAllTasks),
    [selectedDayAllTasks],
  );
  const weekRangeLabel = `${(dayKeys[0] ?? "").slice(5).replace("-", "/")} – ${(dayKeys[dayKeys.length - 1] ?? "").slice(5).replace("-", "/")}`;

  const detailTraceUi = useMemo(
    () => (detailTask ? deriveTaskTraceSyncState({ task: detailTask, sync, isDemo }) : null),
    [detailTask, sync, isDemo],
  );
  const detailActiveConflictKey = useMemo(
    () => (detailTask ? findTaskConflictKey(detailTask.id, sync?.conflicts) : undefined),
    [detailTask, sync?.conflicts],
  );
  const detailAgentKey = detailTask?.assigneeAgentKey || detailTask?.trace?.sessionSnapshot?.agentKey;
  const detailLiveAgent = detailAgentKey ? agentByKey.get(detailAgentKey) : undefined;

  const detailScheduleBlock = detailTask ? (() => {
    const detailExecutor = resolveTaskExecutor(detailTask);
    const detailSchedState = evaluateDetailScheduleDraft({
      dateKey: detailTask.dateKey,
      draftTime: detailScheduleDraft,
      triggerAssistant: detailExecutor === "assistant" && Boolean(detailTask.triggerAssistant),
      lastTriggeredLabel: detailTask.lastTriggeredAt
        ? formatTimestampShort(detailTask.lastTriggeredAt)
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
          toast("待排期任务没有具体日期，请先选择具体排期日期", true);
          return;
        }
        if (computeTaskTriggerAt(detailTask.dateKey, trimmed) === undefined) {
          toast("该时段在当前时区不存在（如夏令时跳变空窗），请调整时间", true);
          return;
        }
        const nextWake =
          detailExecutor === "assistant"
            ? resolveRetypedWakePreference(detailWakePref, detailTask.triggerAssistant)
            : false;
        updateTaskCard(detailTask.id, {
          scheduledTime: trimmed,
          ...(detailExecutor === "human" ? { executor: "human" as const } : {}),
          triggerAssistant: nextWake,
        });
      }
    };
    const wakeArmed = detailExecutor === "assistant" && canArmDetailWake && Boolean(detailTask.triggerAssistant);
    return (
      <div className="tb-sched-card" data-testid="task-detail-schedule-row">
        <div className="tb-sched-top">
          <div className="tb-sched-top-meta">
            <strong>{detailExecutor === "assistant" ? "助理执行时间" : "指定提醒时间段（可选）"}</strong>
            <small>
              {detailRangeEnabled
                ? detailExecutor === "assistant"
                  ? "到点自动由助理执行并同步结果"
                  : "支持起止时间段或单一准点，仅作本人日程提醒"
                : "未设时段，作为全天任务排期"}
            </small>
          </div>
          <PocketSwitch
            data-testid="task-detail-range-toggle"
            checked={detailRangeEnabled}
            label="为该任务启用起止时段"
            onCheckedChange={(on) => {
              setDetailRangeEnabled(on);
              if (!on) applyDetailScheduleValue("", { commitEmpty: true });
              else
                applyDetailScheduleValue(
                  detailTask.scheduledTime || (detailExecutor === "assistant" ? DEFAULT_START_TIME : DEFAULT_TIME_RANGE),
                );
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
                  value={parsedDetailRange.start || DEFAULT_START_TIME}
                  options={buildStartTimeOptions(parsedDetailRange.start)}
                  onValueChange={(nextStart) => {
                    const sMin = toMinutes(nextStart);
                    const eMin = toMinutes(parsedDetailRange.end);
                    const nextEnd =
                      parsedDetailRange.end && sMin !== null && eMin !== null && eMin <= sMin
                        ? addMinutesClamped(nextStart, DEFAULT_RANGE_STEP_MINUTES)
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
                    const baseStart = parsedDetailRange.start || DEFAULT_START_TIME;
                    applyDetailScheduleValue(formatTaskTimeRange(baseStart, nextEnd));
                  }}
                />
              </label>
              {detailDuration ? <span className="tb-time-dur-pill">{detailDuration}</span> : null}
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
        {detailExecutor === "assistant" ? (
          <div className="tb-sched-wake" data-testid="task-detail-assistant-wake-row">
            <div className="tb-sched-switch-meta">
              <div className="tb-sched-wake-head">
                <strong>到点自动执行</strong>
                <span className={`tb-wake-state-pill${wakeArmed ? " is-armed" : ""}`}>
                  {detailTask.lastTriggeredAt
                    ? "已触发"
                    : wakeArmed
                      ? "助理自动执行中"
                      : "待补齐时间"}
                </span>
              </div>
              <small>{detailSchedState.helperText}</small>
            </div>
            <PocketSwitch
              data-testid="task-detail-trigger-switch"
              checked={wakeArmed}
              disabled={!canArmDetailWake}
              onCheckedChange={(checked) => {
                setDetailWakePref(checked);
                if (!checked) {
                  updateTaskCard(detailTask.id, { executor: "human", triggerAssistant: false });
                } else {
                  updateTaskCard(detailTask.id, { executor: "assistant", triggerAssistant: true });
                }
              }}
              label="到点由助理自动执行"
            />
          </div>
        ) : (
          <div className="tb-sched-human-hint" data-testid="task-detail-human-hint">
            <Clock size={12} />
            <span>当前由「我来做」执行，时段仅作日程提醒；在上方切为「助理自动做」即可到点自动执行。</span>
          </div>
        )}
      </div>
    );
  })() : null;

  return (
    <div className="tb-root" data-testid="task-board-view">
      {/* Crisp editorial header — primary controls sit left-of-center so top-right floating PiPs never occlude them */}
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
              <span className="tb-month-title mono num" data-testid="task-month-title">
                {cursorYear}年 {cursorMonth0 + 1}月
              </span>
              <PocketIconButton size="sm" aria-label="下个月" onClick={() => stepMonth(1)}>
                <ChevronRight size={14} />
              </PocketIconButton>
              <button
                type="button"
                className="tb-today-btn"
                data-testid="task-jump-today"
                onClick={jumpToday}
              >
                今天
              </button>
            </div>
          ) : viewMode === "week" ? (
            <div className="tb-week-nav">
              <PocketIconButton size="sm" aria-label="上一周" onClick={() => setWeekOffset((w) => w - 1)}>
                <ChevronLeft size={14} />
              </PocketIconButton>
              <button
                type="button"
                className="tb-week-label mono num"
                data-testid="task-jump-today"
                onClick={jumpToday}
              >
                {weekOffset === 0 ? `本周 · ${weekRangeLabel}` : weekRangeLabel}
              </button>
              <PocketIconButton size="sm" aria-label="下一周" onClick={() => setWeekOffset((w) => w + 1)}>
                <ChevronRight size={14} />
              </PocketIconButton>
            </div>
          ) : (
            <div className="tb-week-nav">
              <span className="tb-agenda-head-date mono num">{todayKey}</span>
              <button
                type="button"
                className="tb-today-btn"
                data-testid="task-jump-today"
                onClick={() => {
                  jumpToday();
                  setFilterCategory("all");
                  setPriorityFilter("all");
                  setSearchQuery("");
                }}
              >
                今天
              </button>
            </div>
          )}

          <div className="tb-seg" role="tablist" aria-label="日历视图">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "focus"}
              className={`tb-seg-btn${viewMode === "focus" ? " is-active" : ""}`}
              data-testid="task-board-view-focus"
              onClick={() => selectViewMode("focus")}
            >
              <Sun size={12} />
              <span>今日聚焦</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "month"}
              className={`tb-seg-btn${viewMode === "month" ? " is-active" : ""}`}
              data-testid="task-board-view-month"
              onClick={() => selectViewMode("month")}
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
              onClick={() => selectViewMode("week")}
            >
              <Columns3 size={12} />
              <span>周</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "agenda"}
              className={`tb-seg-btn${viewMode === "agenda" ? " is-active" : ""}`}
              data-testid="task-board-view-agenda"
              onClick={() => selectViewMode("agenda")}
            >
              <ListTodo size={12} />
              <span>日程</span>
            </button>
          </div>

          <PocketButton
            size="sm"
            variant="primary"
            data-testid="task-board-new-btn"
            onClick={() => openCreateModalForDate(sideTab === "backlog" ? "backlog" : selectedDateKey || todayKey)}
          >
            <Plus size={13} />
            <span>新建</span>
          </PocketButton>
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
        </div>
      </header>

      {/* Quiet Filter & Search Sub-Bar */}
      <div className="tb-subbar" data-testid="task-filter-bar">
        <div className="tb-filter-pills" role="group" aria-label="任务分类筛选">
          {CALENDAR_CATEGORY_OPTIONS.map((opt) => {
            const active = filterCategory === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                title={opt.hint}
                data-testid={`task-filter-${opt.value}`}
                className={`tb-filter-pill${active ? " is-on" : ""}`}
                onClick={() => setFilterCategory(opt.value)}
              >
                <span>{opt.label}</span>
                <span className="tb-filter-cnt mono num">{categoryCounts[opt.value]}</span>
              </button>
            );
          })}
        </div>

        <span className="tb-subbar-divider" aria-hidden="true" />

        <div className="tb-filter-toggles" role="group" aria-label="噪音与优先级过滤">
          <button
            type="button"
            aria-pressed={hideDone}
            data-testid="task-filter-hide-done"
            title={hideDone ? "当前已隐藏已完成任务，点击显示全部已完成项" : "点击隐藏已完成任务，减少日历干扰"}
            className={`tb-filter-toggle${hideDone ? " is-on" : ""}`}
            onClick={() => setHideDone((v) => !v)}
          >
            <EyeOff size={11.5} />
            <span>隐藏已完成</span>
            {hiddenDoneCount > 0 ? (
              <span className="tb-filter-cnt mono num">{hiddenDoneCount}</span>
            ) : null}
          </button>

          <button
            type="button"
            aria-pressed={priorityFilter === "focus"}
            data-testid="task-filter-priority-focus"
            title="仅显示 P0 紧急与 P1 常规核心任务"
            className={`tb-filter-toggle${priorityFilter === "focus" ? " is-on" : ""}`}
            onClick={() => setPriorityFilter((p) => (p === "focus" ? "all" : "focus"))}
          >
            <Flame size={11.5} />
            <span>P0-P1 聚焦</span>
          </button>
        </div>

        <div className="tb-search-wrap">
          <Search size={12.5} className="tb-search-ico" aria-hidden="true" />
          <input
            type="text"
            className="tb-search-input"
            data-testid="task-board-search"
            placeholder="筛选标题、目标或备注…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery ? (
            <button
              type="button"
              className="tb-search-clear"
              aria-label="清空搜索"
              onClick={() => setSearchQuery("")}
            >
              <X size={11.5} />
            </button>
          ) : null}
        </div>
      </div>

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

      {/* View 0: Today Human Focus View / View 1: Month / View 2: Week / View 3: Agenda */}
      {viewMode === "focus" ? (
        <TaskFocusView
          tasks={focusTasks}
          todayKey={todayKey}
          filterCategory={filterCategory}
          hideDone={hideDone}
          selectedTaskId={detailTaskId}
          agentByKey={agentByKey}
          sync={sync}
          isDemo={isDemo}
          onSelectTask={setDetailTaskId}
          onStatusChange={handleStatusChange}
          onReschedule={handleRescheduleTask}
          onQuickCreateTodayHuman={handleQuickAddFocusToday}
          onCreateOnDate={openCreateModalForDate}
          onToggleHideDone={() => setHideDone((v) => !v)}
          onResetFilters={resetFilters}
        />
      ) : viewMode === "month" ? (
        <div className="tb-month-layout" data-testid="task-month-layout">
          <section className="tb-month-main" aria-label="月历">
            <div className="tb-month-weekdays">
              {WEEKDAY_HEADERS.map((wd, idx) => (
                <div key={wd} className={`tb-month-wd${idx >= 5 ? " is-weekend" : ""}`}>
                  {wd}
                </div>
              ))}
            </div>
            <div className={`tb-month-grid${monthCells.length > 35 ? " is-six-rows" : ""}`}>
              {monthCells.map((cell, idx) => {
                const cellTasks = projectedMonthTasksByDate.get(cell.dateKey) ?? [];
                const cellSplit = partitionDayTasksForLayering(cellTasks, filterCategory);
                const cellPrimary = cellSplit.primary;
                const cellRoutines = cellSplit.routines;
                const density = summarizeDayDensity(cellPrimary.length > 0 ? cellPrimary : cellTasks);
                const isSelected = cell.dateKey === selectedDateKey;
                const isDrop = dropDateKey === cell.dateKey;
                const isWeekend = idx % 7 >= 5;
                const cellRoutineMix = summarizeAssistantScheduleMix(cellRoutines);
                const routineTooltipLead =
                  cellRoutineMix.recurringCount > 0
                    ? `含 ${cellRoutineMix.headerLabel}，点击查看时间表`
                    : `含 ${cellRoutines.length} 项助理定时，点击查看时间表`;
                const routineTooltip = [
                  routineTooltipLead,
                  ...cellRoutines.map((r) => {
                    const occ = formatProjectedTaskOccurrenceBadge(r, cell.dateKey, todayKey, r.occurrenceState);
                    const recLabel = formatTaskRecurrenceBadge(r) ?? r.scheduledTime ?? "助理定时";
                    return `${recLabel}${occ ? ` · ${occ.label}` : ""} · ${formatTaskDisplayTitle(r)}`;
                  }),
                ].join("\n");
                return (
                  <div
                    key={cell.dateKey}
                    ref={isSelected && cell.inMonth ? bindDay : undefined}
                    data-testid={`task-month-cell-${cell.dateKey}`}
                    className={`tb-month-cell${cell.inMonth ? "" : " is-outside"}${cell.isToday ? " is-today" : ""}${isSelected ? " is-selected" : ""}${isDrop ? " is-drop-target" : ""}${isWeekend ? " is-weekend" : ""}`}
                    onClick={() => {
                      setSelectedDateKey(cell.dateKey);
                      setSideTab("day");
                      if (!cell.inMonth) {
                        const [y, m] = cell.dateKey.split("-").map(Number);
                        if (y && m) {
                          setCursorYear(y);
                          setCursorMonth0(m - 1);
                        }
                      }
                    }}
                    onDoubleClick={() => openCreateModalForDate(cell.dateKey)}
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

                      <div className="tb-cell-hd-right">
                        {density.total > 0 ? (
                          <span
                            className="tb-cell-density"
                            aria-label={`${density.pending} 项未完成，共 ${density.total} 项`}
                          >
                            {(cellPrimary.length > 0 ? cellPrimary : cellTasks).slice(0, 4).map((t) => (
                              <i
                                key={t.id}
                                className={`tb-density-dot status-${t.status} pri-${t.priority}`}
                              />
                            ))}
                            {density.total > 4 ? (
                              <span className="tb-cell-cnt mono num">{density.total}</span>
                            ) : null}
                          </span>
                        ) : null}

                        <button
                          type="button"
                          className="tb-cell-add-btn"
                          aria-label={`在 ${cell.dateKey} 新建任务`}
                          data-testid={`task-month-cell-add-${cell.dateKey}`}
                          title={`在 ${cell.dateKey} 新建任务`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedDateKey(cell.dateKey);
                            openCreateModalForDate(cell.dateKey);
                          }}
                        >
                          <Plus size={11.5} />
                        </button>
                      </div>
                    </div>

                    <div className="tb-cell-pills">
                      {cellPrimary.slice(0, MAX_MONTH_CELL_PILLS).map((t) => {
                        const pillIsAssistant = resolveTaskExecutor(t) === "assistant";
                        const pillTitle = formatTaskDisplayTitle(t);
                        return (
                          <button
                            key={t.id}
                            type="button"
                            draggable
                            data-testid={`task-month-pill-${t.id}`}
                            data-executor={pillIsAssistant ? "assistant" : "human"}
                            className={`tb-cell-pill status-${t.status} pri-${t.priority}${pillIsAssistant ? " is-assistant" : " is-human"}${detailTaskId === t.id ? " is-active" : ""}`}
                            title={`${pillIsAssistant ? "助理定时 · " : ""}${formatTaskRecurrenceBadge(t) ?? (t.scheduledTime ? t.scheduledTime : "")}${t.scheduledTime || t.recurrence ? " · " : ""}${pillTitle}`}
                            onDragStart={(e) => handleCardDragStart(e, t.id)}
                            onDragEnd={handleCardDragEnd}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedDateKey(cell.dateKey);
                              setSideTab("day");
                              setDetailTaskId(t.id);
                            }}
                          >
                            {pillIsAssistant ? (
                              <span className="tb-cell-pill-role">助理</span>
                            ) : (
                              <span className={`tb-cell-pill-bar pri-${t.priority} status-${t.status}`} aria-hidden="true" />
                            )}
                            <span className="truncate">{pillTitle}</span>
                            {pillIsAssistant ? (
                              <Bot size={9} className="tb-cell-pill-bot" aria-hidden="true" />
                            ) : null}
                          </button>
                        );
                      })}
                      {cellPrimary.length > MAX_MONTH_CELL_PILLS || cellRoutines.length > 0 ? (
                        <div className="tb-cell-foot">
                          {cellPrimary.length > MAX_MONTH_CELL_PILLS ? (
                            <button
                              type="button"
                              className="tb-cell-more"
                              title={`还有 ${cellPrimary.length - MAX_MONTH_CELL_PILLS} 项任务`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedDateKey(cell.dateKey);
                                setSideTab("day");
                              }}
                            >
                              +{cellPrimary.length - MAX_MONTH_CELL_PILLS}
                            </button>
                          ) : null}
                          {cellRoutines.length > 0 ? (
                            <button
                              type="button"
                              className="tb-cell-routine-chip"
                              data-testid={`task-month-cell-routine-${cell.dateKey}`}
                              aria-label={`${cell.dateKey} 含 ${cellRoutines.length} 项助理定时`}
                              title={routineTooltip}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedDateKey(cell.dateKey);
                                setSideTab("day");
                                setFilterCategory("routine");
                                setRoutineGroupOpen(true);
                              }}
                            >
                              <Bot size={9} className="tb-cell-routine-ico" aria-hidden="true" />
                              <span className="mono num">助理定时 {cellRoutines.length}</span>
                            </button>
                          ) : null}
                        </div>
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
                data-testid="task-side-tab-day"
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
                data-testid="task-side-tab-backlog"
                className={`tb-side-tab${sideTab === "backlog" ? " is-active" : ""}${dropDateKey === "backlog" ? " is-drop-target" : ""}`}
                onClick={() => setSideTab("backlog")}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dropDateKey !== "backlog") setDropDateKey("backlog");
                }}
                onDragLeave={() => setDropDateKey((cur) => (cur === "backlog" ? null : cur))}
                onDrop={(e) => handleDropOnDate(e, "backlog")}
              >
                <span>待排期</span>
                <span className="mono num">{backlogTasks.length}</span>
              </button>
            </div>

            {sideTab === "day" ? (
              <>
                <div className="tb-side-sub">
                  <div className="tb-side-sub-copy">
                    <strong>{selectedDateKey}</strong>
                    <span>
                      {selectedDayMeta.primary} · {selectedDayMeta.secondary}
                      {selectedDayDensity.total > 0
                        ? ` · 已完成 ${selectedDayDensity.done}/${selectedDayDensity.total}`
                        : ""}
                    </span>
                  </div>
                  <PocketIconButton
                    size="sm"
                    aria-label="在当前日期新建详细任务"
                    tooltip="在当前日期新建详细任务"
                    data-testid="task-side-add-detail"
                    onClick={() => openCreateModalForDate(selectedDateKey)}
                  >
                    <Plus size={14} />
                  </PocketIconButton>
                </div>

                <div className="tb-side-focus-strip" data-testid="task-side-focus-strip">
                  <span className="tb-side-focus-chip is-human">
                    我来做 <strong className="mono num">{filterCategory === "routine" ? 0 : selectedDaySplit.primary.length}</strong>
                  </span>
                  <span className="tb-side-focus-chip is-assistant">
                    <Bot size={10.5} />
                    <span>
                      助理定时{" "}
                      <strong className="mono num">
                        {filterCategory === "routine" ? selectedDaySplit.primary.length : selectedDaySplit.routines.length}
                      </strong>
                    </span>
                  </span>
                  {selectedDateKey === todayKey && overdueHumanTasks.length > 0 ? (
                    <button
                      type="button"
                      className="tb-side-overdue-btn"
                      data-testid="task-side-overdue-pill"
                      title="切入今日聚焦一键顺延过期任务"
                      onClick={() => selectViewMode("focus")}
                    >
                      过期未完 {overdueHumanTasks.length}
                    </button>
                  ) : null}
                </div>
              </>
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
                拖拽卡片到左侧月历可排期，或拖入此处移出日历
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
                data-testid="task-side-quick-input"
                placeholder={sideTab === "backlog" ? "+ 添加待排期任务，回车保存…" : "+ 快速记一条当日任务，回车保存…"}
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
              />
            </form>

            <div className="tb-side-list">
              {sideTab === "day" ? (
                selectedDayTasks.length === 0 ? (
                  <div className="tb-side-empty">
                    <div>
                      {hasActiveFilter
                        ? "当前筛选条件下暂无匹配任务"
                        : "这一天暂无安排，可在上方速记、双击月历格，或从待排期拖入"}
                    </div>
                    {hasActiveFilter ? (
                      <button
                        type="button"
                        className="tb-side-reset-btn"
                        data-testid="task-side-reset-filters"
                        onClick={resetFilters}
                      >
                        重置筛选
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <>
                    {filterCategory === "routine" && selectedDaySplit.primary.length > 0 ? (
                      <div className="tb-side-routine-summary" data-testid="task-side-routine-summary">
                        <Bot size={11.5} />
                        <span className="truncate">助理定时 · {selectedRoutineMix.headerLabel}</span>
                      </div>
                    ) : null}

                    {selectedDaySplit.primary.map((task) => (
                      <TaskRowCard
                        key={task.id}
                        task={task}
                        todayKey={todayKey}
                        liveAgent={task.assigneeAgentKey ? agentByKey.get(task.assigneeAgentKey) : undefined}
                        sync={sync}
                        isDemo={isDemo}
                        isDragging={draggedTaskId === task.id}
                        isSelected={detailTaskId === task.id}
                        variant="side"
                        occurrenceState={task.occurrenceState}
                        projectedDateKey={selectedDateKey}
                        onSelect={setDetailTaskId}
                        onStatusChange={handleStatusChange}
                        onReschedule={handleRescheduleTask}
                        onDragStart={handleCardDragStart}
                        onDragEnd={handleCardDragEnd}
                      />
                    ))}

                    {selectedDaySplit.routines.length > 0 ? (
                      <section className="tb-side-routine-group" data-testid="task-side-routine-group">
                        <button
                          type="button"
                          className="tb-side-routine-head"
                          data-testid="task-side-routine-toggle"
                          aria-expanded={routineGroupOpen}
                          onClick={() => setRoutineGroupOpen((open) => !open)}
                        >
                          <span className="tb-side-routine-title">
                            <Bot size={11.5} />
                            <span className="truncate">助理定时 · {selectedRoutineMix.headerLabel}</span>
                            <span className="tb-side-routine-cnt mono num">
                              {selectedDaySplit.routines.length}
                            </span>
                          </span>
                          {routineGroupOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </button>
                        {routineGroupOpen ? (
                          <div className="tb-side-routine-list">
                            {selectedDaySplit.routines.map((task) => (
                              <TaskRowCard
                                key={task.id}
                                task={task}
                                todayKey={todayKey}
                                liveAgent={task.assigneeAgentKey ? agentByKey.get(task.assigneeAgentKey) : undefined}
                                sync={sync}
                                isDemo={isDemo}
                                isDragging={draggedTaskId === task.id}
                                isSelected={detailTaskId === task.id}
                                variant="side"
                                occurrenceState={task.occurrenceState}
                                projectedDateKey={selectedDateKey}
                                onSelect={setDetailTaskId}
                                onStatusChange={handleStatusChange}
                                onReschedule={handleRescheduleTask}
                                onDragStart={handleCardDragStart}
                                onDragEnd={handleCardDragEnd}
                              />
                            ))}
                          </div>
                        ) : null}
                      </section>
                    ) : null}
                  </>
                )
              ) : backlogTasks.length === 0 ? (
                <div className="tb-side-empty">
                  {hasActiveFilter ? "当前筛选条件下暂无待排期任务" : "暂无待排期任务"}
                </div>
              ) : (
                backlogTasks.map((task) => (
                  <TaskRowCard
                    key={task.id}
                    task={task}
                    todayKey={todayKey}
                    liveAgent={
                      task.assigneeAgentKey || task.trace?.sessionSnapshot?.agentKey
                        ? agentByKey.get(task.assigneeAgentKey || task.trace!.sessionSnapshot!.agentKey)
                        : undefined
                    }
                    sync={sync}
                    isDemo={isDemo}
                    isDragging={draggedTaskId === task.id}
                    isSelected={detailTaskId === task.id}
                    variant="side"
                    onSelect={setDetailTaskId}
                    onStatusChange={handleStatusChange}
                    onReschedule={handleRescheduleTask}
                    onDragStart={handleCardDragStart}
                    onDragEnd={handleCardDragEnd}
                  />
                ))
              )}
            </div>
          </aside>
        </div>
      ) : viewMode === "week" ? (
        /* View 2: Multi-Day Week Columns with Drag-and-Drop */
        <div className="tb-columns" data-testid="task-week-layout" role="region" aria-label="周排期视图">
          {weekColumns.map((colKey) => {
            const colInfo = formatDayColumnLabel(colKey, todayKey);
            const colTasks = projectedWeekTasksByDate.get(colKey) ?? [];
            const colSplit = partitionDayTasksForLayering(colTasks, filterCategory);
            const colRoutineMix = summarizeAssistantScheduleMix(colSplit.routines);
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
                  <button
                    type="button"
                    className="tb-col-add-btn"
                    aria-label={`在 ${colInfo.primary} 新建详细任务`}
                    onClick={() => openCreateModalForDate(colKey)}
                  >
                    <Plus size={12} />
                  </button>
                </div>
                <div className="tb-col-list">
                  {colTasks.length === 0 ? (
                    <div className="tb-col-empty">暂无任务</div>
                  ) : (
                    <>
                      {colSplit.primary.map((task) => (
                        <TaskRowCard
                          key={task.id}
                          task={task}
                          todayKey={todayKey}
                          liveAgent={
                            task.assigneeAgentKey || task.trace?.sessionSnapshot?.agentKey
                              ? agentByKey.get(task.assigneeAgentKey || task.trace!.sessionSnapshot!.agentKey)
                              : undefined
                          }
                          sync={sync}
                          isDemo={isDemo}
                          isDragging={draggedTaskId === task.id}
                          isSelected={detailTaskId === task.id}
                          variant="week"
                          occurrenceState={task.occurrenceState}
                          projectedDateKey={colKey}
                          onSelect={setDetailTaskId}
                          onStatusChange={handleStatusChange}
                          onReschedule={handleRescheduleTask}
                          onDragStart={handleCardDragStart}
                          onDragEnd={handleCardDragEnd}
                        />
                      ))}
                      {colSplit.routines.length > 0 ? (
                        <>
                          <div className="tb-col-assistant-divider">
                            <Bot size={10.5} />
                            <span className="truncate">助理定时 · {colRoutineMix.shortLabel}</span>
                          </div>
                          {colSplit.routines.map((task) => (
                            <TaskRowCard
                              key={task.id}
                              task={task}
                              todayKey={todayKey}
                              liveAgent={
                                task.assigneeAgentKey || task.trace?.sessionSnapshot?.agentKey
                                  ? agentByKey.get(task.assigneeAgentKey || task.trace!.sessionSnapshot!.agentKey)
                                  : undefined
                              }
                              sync={sync}
                              isDemo={isDemo}
                              isDragging={draggedTaskId === task.id}
                              isSelected={detailTaskId === task.id}
                              variant="week"
                              occurrenceState={task.occurrenceState}
                              projectedDateKey={colKey}
                              onSelect={setDetailTaskId}
                              onStatusChange={handleStatusChange}
                              onReschedule={handleRescheduleTask}
                              onDragStart={handleCardDragStart}
                              onDragEnd={handleCardDragEnd}
                            />
                          ))}
                        </>
                      ) : null}
                    </>
                  )}
                </div>
                <form
                  className="tb-inline-add"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const raw = (inlineDraftByCol[colKey] ?? "").trim();
                    if (!raw) return;
                    createTaskCard({ title: raw, dateKey: colKey, source: "manual", executor: "human" });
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
      ) : (
        /* View 3: Chronological Agenda View */
        <TaskAgendaView
          tasks={visibleTasks}
          todayKey={todayKey}
          selectedTaskId={detailTaskId}
          agentByKey={agentByKey}
          sync={sync}
          isDemo={isDemo}
          hasActiveFilter={hasActiveFilter}
          onSelectTask={setDetailTaskId}
          onStatusChange={handleStatusChange}
          onReschedule={handleRescheduleTask}
          onCreateOnDate={openCreateModalForDate}
          onClearFilter={resetFilters}
        />
      )}

      {/* Spacious Slide-Over Task Detail Drawer */}
      <TaskDetailDrawer
        task={detailTask}
        todayKey={todayKey}
        draft={detailDraft}
        sync={sync}
        isDemo={isDemo}
        syncBusy={syncBusy}
        traceUi={detailTraceUi}
        activeConflictKey={detailActiveConflictKey}
        liveAgent={detailLiveAgent}
        onlineAgents={onlineAgents}
        devicesMap={devicesMap}
        dispatchAgentKey={dispatchAgentKey}
        dispatchBusy={dispatchBusy}
        scheduleBlock={detailScheduleBlock}
        onClose={() => setDetailTaskId(null)}
        onUpdateTask={(patch) => {
          if (!detailTask) return;
          updateTaskCard(detailTask.id, patch);
        }}
        onExecutorChange={handleDetailExecutorChange}
        onReschedule={(targetDateKey, label) => {
          if (!detailTask) return;
          handleRescheduleTask(detailTask.id, targetDateKey, label);
        }}
        onFieldChange={handleDetailFieldChange}
        onAdoptRemoteField={handleAdoptRemoteField}
        onSaveEdits={handleSaveDetailEdits}
        onDiscardDraft={() => {
          if (detailTask) setDetailDraft(createDetailDraft(detailTask));
        }}
        onDeleteTask={(id) => {
          deleteTaskCard(id);
          setDetailTaskId(null);
          toast("任务已删除");
        }}
        onOpenAgentSession={(agentKey) => {
          setDetailTaskId(null);
          openAgentTab(agentKey, "chat");
        }}
        onDispatchAgentChange={setDispatchAgentKey}
        onDispatchHrp={() => void handleDispatchFromDetail()}
        onResolveConflict={(key, choice) => {
          resolveBoardConflict(key, choice);
          toast(choice === "local" ? "已保留本机版本并重新提交同步" : "已采用云端版本");
        }}
        onManualSync={() => void handleManualSync()}
      />

      {/* Create Task Modal */}
      <PocketModal
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="新建任务"
        subtitle="规划日期与可选起止时段，到点自动唤醒小羊查看、分析或派发 Agent"
        width={600}
      >
        <div className="stack" style={{ gap: 14 }} data-testid="task-create-modal">
          <PocketInput
            data-testid="task-create-title-input"
            placeholder="任务标题"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            autoFocus
          />
          <PocketInput
            data-testid="task-create-goal-input"
            placeholder="完成目标（明确验收标准，可选）"
            value={newGoal}
            onChange={(e) => setNewGoal(e.target.value)}
          />
          <PocketTextarea
            rows={3}
            data-testid="task-create-notes-input"
            placeholder="详细说明或上下文（支持 Markdown，可选）"
            value={newNotes}
            onChange={(e) => setNewNotes(e.target.value)}
          />
          <div className="tb-modal-grid">
            <div className="tb-field">
              <span>排期日期</span>
              <MiniDatePicker
                value={effectiveNewDateKey}
                todayKey={todayKey}
                testId="task-create-date-picker"
                ariaLabel="新建任务排期日期"
                onChange={(nextDate) => {
                  setNewDateKey(nextDate);
                  if (!newTriggerTouched && canArmTaskScheduleWake(nextDate.trim(), newScheduledTime.trim())) {
                    setNewTriggerAssistant(true);
                  }
                }}
              />
            </div>
            <label className="tb-field">
              <span>优先级</span>
              <PocketSelect
                ariaLabel="新建任务优先级"
                value={newPriority}
                onValueChange={(v) => setNewPriority(v as TaskPriority)}
                options={[
                  { value: "p0", label: "P0 · 紧急" },
                  { value: "p1", label: "P1 · 常规" },
                  { value: "p2", label: "P2 · 低优" },
                ]}
              />
            </label>
          </div>
          <div className="tb-field">
            <span>执行方</span>
            <div
              className="tb-executor-seg is-wide"
              role="group"
              aria-label="新建任务执行方"
              data-testid="task-create-executor-group"
            >
              <button
                type="button"
                aria-pressed={newExecutor === "human"}
                data-testid="task-create-executor-human"
                className={`tb-executor-opt is-human${newExecutor === "human" ? " is-active" : ""}`}
                onClick={() => {
                  setNewExecutor("human");
                  setNewTriggerAssistant(false);
                  setNewTriggerTouched(true);
                }}
              >
                <User size={12} />
                <span>我来做</span>
              </button>
              <button
                type="button"
                aria-pressed={newExecutor === "assistant"}
                data-testid="task-create-executor-assistant"
                className={`tb-executor-opt is-assistant${newExecutor === "assistant" ? " is-active" : ""}`}
                onClick={() => {
                  setNewExecutor("assistant");
                  setNewTriggerTouched(true);
                  const nextTime = newScheduledTime.trim() || DEFAULT_START_TIME;
                  if (!newRangeEnabled) setNewRangeEnabled(true);
                  if (!newScheduledTime.trim()) setNewScheduledTime(nextTime);
                  setNewTriggerAssistant(canArmTaskScheduleWake(effectiveNewDateKey, nextTime));
                }}
              >
                <Bot size={12} />
                <span>助理自动做</span>
              </button>
            </div>
          </div>
          {(() => {
            const parsedNewRange = parseTaskTimeRange(newScheduledTime);
            const newDuration = computeRangeDurationLabel(parsedNewRange.start, parsedNewRange.end);
            const applyNewScheduleValue = (v: string) => {
              setNewScheduledTime(v);
              const trimmed = v.trim();
              if (!trimmed) {
                if (newExecutor === "assistant" || !newTriggerTouched) setNewTriggerAssistant(false);
              } else if (newExecutor === "assistant" && canArmTaskScheduleWake(effectiveNewDateKey, trimmed)) {
                setNewTriggerAssistant(true);
              }
            };
            return (
              <div className="tb-sched-card" data-testid="task-create-schedule-card">
                <div className="tb-sched-top">
                  <div className="tb-sched-top-meta">
                    <strong>{newExecutor === "assistant" ? "助理执行时间" : "指定提醒时间段（可选）"}</strong>
                    <small>
                      {newRangeEnabled
                        ? newExecutor === "assistant"
                          ? "到点自动由助理查看、分析并回复"
                          : "选择起止时段或准点，仅作本人日程提醒"
                        : "默认全天排期，开启后可选择时间"}
                    </small>
                  </div>
                  <PocketSwitch
                    data-testid="task-create-range-toggle"
                    checked={newRangeEnabled}
                    label="指定起止时间段"
                    onCheckedChange={(on) => {
                      setNewRangeEnabled(on);
                      if (!on) applyNewScheduleValue("");
                      else
                        applyNewScheduleValue(
                          newScheduledTime.trim() || (newExecutor === "assistant" ? DEFAULT_START_TIME : DEFAULT_TIME_RANGE),
                        );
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
                          value={parsedNewRange.start || DEFAULT_START_TIME}
                          options={buildStartTimeOptions(parsedNewRange.start)}
                          onValueChange={(nextStart) => {
                            const sMin = toMinutes(nextStart);
                            const eMin = toMinutes(parsedNewRange.end);
                            const nextEnd =
                              parsedNewRange.end && sMin !== null && eMin !== null && eMin <= sMin
                                ? addMinutesClamped(nextStart, DEFAULT_RANGE_STEP_MINUTES)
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
                            const baseStart = parsedNewRange.start || DEFAULT_START_TIME;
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
                {newExecutor === "assistant" ? (
                  <div className="tb-sched-wake" data-testid="task-create-assistant-wake-row">
                    <div className="tb-sched-switch-meta">
                      <strong>到点自动执行</strong>
                      <small>{newWakeHelperText}</small>
                    </div>
                    <PocketSwitch
                      data-testid="task-create-trigger-switch"
                      checked={canArmNewWake && newTriggerAssistant}
                      disabled={!canArmNewWake}
                      onCheckedChange={(checked) => {
                        setNewTriggerTouched(true);
                        setNewTriggerAssistant(checked);
                        if (!checked) setNewExecutor("human");
                      }}
                      label="到点由助理自动执行"
                    />
                  </div>
                ) : (
                  <div className="tb-sched-human-hint" data-testid="task-create-human-hint">
                    <Clock size={12} />
                    <span>当前为「我来做」，仅记录你的排期与提醒，不触发助理自动执行。</span>
                  </div>
                )}
              </div>
            );
          })()}
          <label className="tb-field">
            <span>立即指派给 Agent（可选，将通过 Atma 派发）</span>
            <PocketSelect
              ariaLabel="指派 Agent"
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
            <PocketButton variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </PocketButton>
            <PocketButton
              variant="primary"
              data-testid="task-create-submit-btn"
              disabled={!newTitle.trim()}
              onClick={() => void handleSubmitCreate()}
            >
              创建任务
            </PocketButton>
          </div>
        </div>
      </PocketModal>
    </div>
  );
});
