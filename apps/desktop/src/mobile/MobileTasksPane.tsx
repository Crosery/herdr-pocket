import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  RefreshCw,
  UserCheck,
  X,
} from "lucide-react";
import {
  WORKSPACE_PATH,
  type WorkspaceReceipt,
  type WorkspaceTask,
  type WorkspaceWrite,
} from "@herdr-pocket/protocol";
import { PocketButton, PocketCheckbox, PocketIconButton, useToast } from "../components/PocketUI";
import { PRIORITY_META, STATUS_LABEL, sortTasksForDay } from "../components/taskboard/calendarUtils";
import { formatTaskDisplayTitle, isRoutineTask } from "../components/taskboard/taskCalendarFilter";
import { isMockServer } from "../lib/mock";
import { getActiveToken, restRequest } from "../lib/relay";
import { liveStore, settingsStore } from "../lib/store";
import { extractWritebackErrorMeta, isAmbiguousWritebackError } from "../lib/taskWritebackOutcome";
import {
  addDaysToDateKey,
  formatDateKey,
  getTaskSyncMeta,
  syncTaskBoard,
  taskBoardStore,
  updateTaskCard,
  type TaskCard,
  type TaskStatus,
} from "../lib/taskBoardStore";
import {
  computeMsUntilNextLocalMidnight,
  formatMobileTaskDayHeading,
  reconcileMobileTasksCalendarDay,
  type MobileTasksCalendarState,
} from "./mobileTasksCalendar";
import {
  consumePendingTasksFocusId,
  resolveTasksFocusTarget,
  tasksPageStore,
} from "../shell/standaloneTasksNav";

export type MobileTasksFilter = "all" | "human" | "assistant";
export {
  computeMsUntilNextLocalMidnight,
  formatMobileTaskDayHeading,
  reconcileMobileTasksCalendarDay,
  type MobileTasksCalendarState,
};

function makeMutationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sameDisplayedTaskContent(rendered: TaskCard, current: WorkspaceTask): boolean {
  return (
    rendered.title === current.title &&
    rendered.status === current.status &&
    (rendered.goal ?? "") === (current.goal ?? "") &&
    (rendered.notes ?? "") === (current.notes ?? "") &&
    rendered.dateKey === current.dateKey &&
    (rendered.scheduledTime ?? "") === (current.scheduledTime ?? "") &&
    rendered.priority === current.priority
  );
}

function toWorkspaceTaskDocument(task: TaskCard, nextStatus: TaskStatus): WorkspaceTask {
  let trace = task.trace;
  if (trace) {
    const { cloudSyncedAt: _synced, ...cleanTrace } = trace;
    if (task.status === "done" && nextStatus !== "done" && "completionReceipt" in cleanTrace) {
      const { completionReceipt: _stale, ...reopenedTrace } = cleanTrace;
      trace = reopenedTrace;
    } else {
      trace = cleanTrace;
    }
  }
  const { trace: _origTrace, ...rest } = task;
  return {
    ...rest,
    ...(trace ? { trace } : {}),
    status: nextStatus,
    updatedAt: Date.now(),
  };
}

function formatWriteError(err: unknown): string {
  const msg = err instanceof Error ? err.message.trim() : "";
  return msg || "网络异常或服务暂不可用";
}

function MobileTaskRow({
  task,
  renderedVersion,
  effectiveStatus,
  busy,
  highlighted = false,
  onToggle,
}: {
  task: TaskCard;
  renderedVersion: number;
  effectiveStatus: TaskStatus;
  busy: boolean;
  highlighted?: boolean;
  onToggle: (task: TaskCard, renderedVersion: number, nextDone: boolean) => void;
}) {
  const isDone = effectiveStatus === "done";
  const routine = isRoutineTask(task);
  const title = formatTaskDisplayTitle(task) || task.title;
  const notePreview = (task.notes || task.goal || "").trim();

  return (
    <div
      className={`mp-task-card${isDone ? " is-done" : ""}${busy ? " is-busy" : ""}${highlighted ? " is-focus-highlight" : ""}`}
      data-testid={`mobile-task-row-${task.id}`}
      data-executor={routine ? "assistant" : "human"}
      data-status={effectiveStatus}
    >
      <span
        className="mp-task-check-hit"
        data-testid={`mobile-task-toggle-${task.id}`}
        onClick={() => {
          if (!busy) onToggle(task, renderedVersion, !isDone);
        }}
      >
        <PocketCheckbox
          checked={isDone}
          disabled={busy}
          ariaLabel={isDone ? `撤销完成：${title}` : `完成任务：${title}`}
          onCheckedChange={(nextChecked) => onToggle(task, renderedVersion, nextChecked)}
        />
      </span>
      <div className="mp-task-main">
        <div className="mp-task-title">{title}</div>
        <div className="mp-task-meta">
          <span className={`mp-task-tag ${routine ? "is-assistant" : "is-human"}`}>
            {routine ? <Bot size={11} aria-hidden /> : <UserCheck size={11} aria-hidden />}
            <span>{routine ? "助理定时" : "我来做"}</span>
          </span>
          {task.scheduledTime ? (
            <span className="mp-task-tag mono">
              <Clock size={11} aria-hidden />
              <span>{task.scheduledTime}</span>
            </span>
          ) : null}
          {task.priority === "p0" ? (
            <span className="mp-task-tag is-p0">{PRIORITY_META.p0.code}</span>
          ) : null}
          <span>{STATUS_LABEL[effectiveStatus]}</span>
        </div>
        {notePreview ? <div className="mp-task-notes truncate">{notePreview}</div> : null}
      </div>
    </div>
  );
}

export function MobileTasksPane({ onBack }: { onBack: () => void }) {
  const toast = useToast();
  const board = taskBoardStore.use((s) => s);
  const link = liveStore.use((s) => s.link);
  const server = settingsStore.use((s) => s.server);
  const deviceId = settingsStore.use((s) => s.deviceId);

  const [calendar, setCalendar] = useState<MobileTasksCalendarState>(() => {
    const initialToday = formatDateKey(new Date());
    return { todayKey: initialToday, dayKey: initialToday, followToday: true };
  });
  const { todayKey, dayKey } = calendar;
  const [filter, setFilter] = useState<MobileTasksFilter>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [dismissedSyncError, setDismissedSyncError] = useState<string | null>(null);
  const [optimisticStatusById, setOptimisticStatusById] = useState<Record<string, TaskStatus>>({});
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);
  const pendingFocusTaskId = tasksPageStore.use((s) => s.focusTaskId);
  const pendingFocusSeq = tasksPageStore.use((s) => s.focusSeq);
  const busyIdsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);

  useEffect(() => {
    if (!pendingFocusTaskId) return;
    const hit = resolveTasksFocusTarget(board.tasks, pendingFocusTaskId);
    if (!hit) return;
    setFilter("all");
    if (!hit.isBacklog && hit.targetDateKey) {
      setCalendar((prev) => ({
        ...prev,
        dayKey: hit.targetDateKey!,
        followToday: hit.targetDateKey === prev.todayKey,
      }));
    }
    setHighlightedTaskId(hit.task.id);
    consumePendingTasksFocusId(hit.task.id);
    if (typeof requestAnimationFrame === "function" && typeof document !== "undefined") {
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-testid="mobile-task-row-${CSS.escape(hit.task.id)}"]`);
        if (el instanceof HTMLElement) el.scrollIntoView({ block: "nearest" });
      });
    }
  }, [board.tasks, pendingFocusSeq, pendingFocusTaskId]);

  const syncLocalToday = useCallback(() => {
    const freshToday = formatDateKey(new Date());
    setCalendar((prev) => reconcileMobileTasksCalendarDay(prev, freshToday));
    return freshToday;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(syncLocalToday, computeMsUntilNextLocalMidnight(new Date()));
    const onWake = () => {
      if (document.visibilityState !== "hidden") syncLocalToday();
    };
    window.addEventListener("focus", onWake);
    window.addEventListener("pageshow", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("pageshow", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, [todayKey, syncLocalToday]);

  const stepDay = useCallback((deltaDays: number) => {
    const freshToday = formatDateKey(new Date());
    setCalendar((prev) => {
      const reconciled = reconcileMobileTasksCalendarDay(prev, freshToday);
      const nextDay = addDaysToDateKey(reconciled.dayKey, deltaDays);
      return { todayKey: freshToday, dayKey: nextDay, followToday: nextDay === freshToday };
    });
  }, []);

  const jumpToToday = useCallback(() => {
    const freshToday = formatDateKey(new Date());
    setCalendar({ todayKey: freshToday, dayKey: freshToday, followToday: true });
  }, []);

  const refreshFromServer = useCallback(async (manual = false) => {
    syncLocalToday();
    if (manual) {
      setActionError(null);
      setDismissedSyncError(null);
    }
    setRefreshing(true);
    try {
      await syncTaskBoard();
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [syncLocalToday]);

  useEffect(() => {
    void refreshFromServer(false);
  }, [refreshFromServer, server, deviceId, link]);

  const effectiveStatusOf = useCallback(
    (task: TaskCard): TaskStatus => optimisticStatusById[task.id] ?? task.status,
    [optimisticStatusById],
  );

  const dayTasks = useMemo(() => {
    const filtered = board.tasks.filter((t) => t.dateKey === dayKey);
    return sortTasksForDay(filtered);
  }, [board.tasks, dayKey]);

  const humanTasks = useMemo(() => dayTasks.filter((t) => !isRoutineTask(t)), [dayTasks]);
  const assistantTasks = useMemo(() => dayTasks.filter((t) => isRoutineTask(t)), [dayTasks]);

  const backlogTasks = useMemo(() => {
    if (dayKey !== todayKey) return [];
    const list = sortTasksForDay(board.tasks.filter((t) => t.dateKey === "backlog"));
    if (filter === "human") return list.filter((t) => !isRoutineTask(t));
    if (filter === "assistant") return list.filter((t) => isRoutineTask(t));
    return list;
  }, [board.tasks, dayKey, todayKey, filter]);

  const setRowBusy = useCallback((taskId: string, busy: boolean) => {
    const next = new Set(busyIdsRef.current);
    if (busy) next.add(taskId);
    else next.delete(taskId);
    busyIdsRef.current = next;
    if (mountedRef.current) setBusyIds(next);
  }, []);

  const clearOptimistic = useCallback((taskId: string) => {
    if (!mountedRef.current) return;
    setOptimisticStatusById((prev) => {
      if (!(taskId in prev)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
  }, []);

  const handleToggleTask = useCallback(
    async (task: TaskCard, renderedVersion: number, nextChecked: boolean) => {
      if (busyIdsRef.current.has(task.id)) return;
      syncLocalToday();
      const nextStatus: TaskStatus = nextChecked ? "done" : "todo";
      setActionError(null);
      setDismissedSyncError(null);

      if (isMockServer(server)) {
        updateTaskCard(task.id, { status: nextStatus });
        toast(nextChecked ? "已标记完成" : "已重开任务");
        return;
      }

      const token = getActiveToken(server);
      if (!server || !token || !deviceId) {
        const msg = "尚未连接服务器，无法更新任务状态";
        setActionError(msg);
        toast(msg, true);
        return;
      }

      setRowBusy(task.id, true);
      setOptimisticStatusById((prev) => ({ ...prev, [task.id]: nextStatus }));
      try {
        let meta = getTaskSyncMeta(task.id);
        if (meta?.dirty || (taskBoardStore.get().sync?.pending ?? 0) > 0) {
          await syncTaskBoard();
          const flushSync = taskBoardStore.get().sync;
          if (flushSync?.error || (flushSync?.pending ?? 0) > 0) {
            throw new Error(flushSync?.error || "任务尚未同步到服务器");
          }
          meta = getTaskSyncMeta(task.id);
        }

        if (!meta || !meta.value) {
          clearOptimistic(task.id);
          const delMsg = "该任务已在其他设备删除，已同步最新列表";
          if (mountedRef.current) setActionError(delMsg);
          toast(delMsg, true);
          return;
        }
        const expectedBase = renderedVersion > 0 ? renderedVersion : meta.version;
        if (
          (renderedVersion > 0 && meta.version !== renderedVersion) ||
          !sameDisplayedTaskContent(task, meta.value)
        ) {
          clearOptimistic(task.id);
          const driftMsg = "该任务已在其他设备更新，已同步最新状态，请重试";
          if (mountedRef.current) setActionError(driftMsg);
          toast(driftMsg, true);
          return;
        }

        const latest = taskBoardStore.get().tasks.find((t) => t.id === task.id) ?? task;
        const writeBody: WorkspaceWrite = {
          kind: "task",
          id: task.id,
          base: expectedBase,
          mutation: makeMutationId(),
          value: toWorkspaceTaskDocument(latest, nextStatus),
        };
        const receipt = await restRequest<WorkspaceReceipt>(server, WORKSPACE_PATH, {
          token,
          method: "POST",
          body: JSON.stringify(writeBody),
        });

        if (!receipt || receipt.saved !== true || receipt.row?.kind !== "task" || receipt.row.id !== task.id) {
          clearOptimistic(task.id);
          await syncTaskBoard();
          const deletedRemotely = receipt?.row?.kind === "task" && receipt.row.value === null;
          const conflictMsg = deletedRemotely
            ? "该任务已在其他设备删除，已同步最新列表"
            : "该任务已在其他设备更新，已同步最新状态，请重试";
          if (mountedRef.current) setActionError(conflictMsg);
          toast(conflictMsg, true);
          return;
        }

        await syncTaskBoard();
        const postSyncError = taskBoardStore.get().sync?.error;
        const confirmed = taskBoardStore.get().tasks.find((t) => t.id === task.id);
        clearOptimistic(task.id);
        if (postSyncError || confirmed?.status !== nextStatus) {
          const errMsg = `同步最新任务状态失败：${postSyncError || "请点击刷新重试"}`;
          if (mountedRef.current) setActionError(errMsg);
          toast(errMsg, true);
          return;
        }
        toast(nextChecked ? "已标记完成" : "已重开任务");
      } catch (err) {
        if (extractWritebackErrorMeta(err).httpStatus === 409) {
          clearOptimistic(task.id);
          await syncTaskBoard();
          const conflictMsg = "该任务已在其他设备更新，已同步最新状态，请重试";
          if (mountedRef.current) setActionError(conflictMsg);
          toast(conflictMsg, true);
          return;
        }
        if (isAmbiguousWritebackError(err)) {
          await syncTaskBoard();
          const postSyncError = taskBoardStore.get().sync?.error;
          const confirmed = taskBoardStore.get().tasks.find((t) => t.id === task.id);
          clearOptimistic(task.id);
          if (!postSyncError && confirmed?.status === nextStatus) {
            if (mountedRef.current) {
              setActionError(null);
              setDismissedSyncError(null);
            }
            toast("云端回执超时，已核对确认状态已更新");
            return;
          }
          const uncMsg = "更新任务状态回执未确认，请先核对后再试";
          if (mountedRef.current) setActionError(uncMsg);
          toast(uncMsg, true);
          return;
        }
        clearOptimistic(task.id);
        const errMsg = `更新任务状态失败：${formatWriteError(err)}`;
        if (mountedRef.current) setActionError(errMsg);
        toast(errMsg, true);
      } finally {
        setRowBusy(task.id, false);
      }
    },
    [server, deviceId, setRowBusy, clearOptimistic, syncLocalToday, toast],
  );

  const syncError = board.sync?.error && board.sync.error !== dismissedSyncError ? board.sync.error : null;
  const displayError = actionError || syncError;
  const showHuman = filter === "all" || filter === "human";
  const showAssistant = filter === "all" || filter === "assistant";
  const visibleCount =
    (showHuman ? humanTasks.length : 0) + (showAssistant ? assistantTasks.length : 0);

  return (
    <div className="mp-tasks-root" data-testid="mobile-tasks-pane">
      <div className="mp-detail-header">
        <div className="mp-detail-top">
          <PocketIconButton
            size="sm"
            tooltip="返回"
            data-testid="mobile-tasks-back-btn"
            onClick={onBack}
          >
            <ChevronLeft size={18} />
          </PocketIconButton>
          <div className="grow truncate" style={{ fontWeight: 800 }}>
            任务
          </div>
          <PocketIconButton
            size="sm"
            tooltip="刷新任务"
            data-testid="mobile-tasks-refresh-btn"
            disabled={refreshing}
            onClick={() => void refreshFromServer(true)}
          >
            <RefreshCw size={15} className={refreshing ? "mp-tasks-spin" : undefined} />
          </PocketIconButton>
        </div>
      </div>

      <div className="mp-tasks-controls">
        <div className="mp-tasks-daybar">
          <PocketIconButton
            size="sm"
            tooltip="前一天"
            data-testid="mobile-tasks-prev-day"
            onClick={() => stepDay(-1)}
          >
            <ChevronLeft size={16} />
          </PocketIconButton>
          <div className="mp-tasks-day-label" data-testid="mobile-tasks-day-label">
            <CalendarDays size={14} aria-hidden />
            <span className="truncate">{formatMobileTaskDayHeading(dayKey, todayKey)}</span>
          </div>
          <PocketIconButton
            size="sm"
            tooltip="后一天"
            data-testid="mobile-tasks-next-day"
            onClick={() => stepDay(1)}
          >
            <ChevronRight size={16} />
          </PocketIconButton>
          {dayKey !== todayKey ? (
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="mobile-tasks-today-btn"
              onClick={jumpToToday}
            >
              回今天
            </PocketButton>
          ) : null}
        </div>

        <div className="mp-tasks-filter-row" role="tablist" aria-label="任务归属筛选">
          {(
            [
              { id: "all", label: "全部" },
              { id: "human", label: "我来做" },
              { id: "assistant", label: "助理定时" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={filter === item.id}
              data-testid={`mobile-tasks-filter-${item.id}`}
              className={`mp-tasks-filter-pill${filter === item.id ? " active" : ""}`}
              onClick={() => setFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mp-tasks-body">
        {displayError ? (
          <div className="mp-tasks-alert" role="alert" data-testid="mobile-tasks-error">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden />
            <div className="mp-tasks-alert-msg">{displayError}</div>
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="mobile-tasks-error-retry"
              onClick={() => void refreshFromServer(true)}
            >
              重试
            </PocketButton>
            <PocketIconButton
              size="sm"
              tooltip="关闭提示"
              onClick={() => {
                setActionError(null);
                if (board.sync?.error) setDismissedSyncError(board.sync.error);
              }}
            >
              <X size={13} />
            </PocketIconButton>
          </div>
        ) : null}

        {visibleCount === 0 ? (
          <div className="mp-tasks-empty" data-testid="mobile-tasks-empty">
            <strong>
              {filter === "human"
                ? "这一天没有「我来做」待办"
                : filter === "assistant"
                  ? "这一天没有「助理定时」任务"
                  : dayKey === todayKey
                    ? "今天暂无任务"
                    : "这一天暂无任务"}
            </strong>
            <p>可直接切换前后日期查看，或返回助理页用「记任务」随时记录。</p>
          </div>
        ) : null}

        {showHuman && humanTasks.length > 0 ? (
          <section className="mp-tasks-section" data-testid="mobile-tasks-section-human" aria-label="我来做">
            <div className="mp-tasks-section-head">
              <span className="mp-tasks-section-title">
                <UserCheck size={13} aria-hidden />
                <span>我来做</span>
              </span>
              <span className="mp-tasks-section-count num">{humanTasks.length}</span>
            </div>
            <div className="mp-tasks-list">
              {humanTasks.map((task) => (
                <MobileTaskRow
                  key={task.id}
                  task={task}
                  renderedVersion={getTaskSyncMeta(task.id)?.version ?? 0}
                  effectiveStatus={effectiveStatusOf(task)}
                  busy={busyIds.has(task.id)}
                  highlighted={highlightedTaskId === task.id}
                  onToggle={(t, ver, nextDone) => void handleToggleTask(t, ver, nextDone)}
                />
              ))}
            </div>
          </section>
        ) : null}

        {showAssistant && assistantTasks.length > 0 ? (
          <section className="mp-tasks-section" data-testid="mobile-tasks-section-assistant" aria-label="助理定时">
            <div className="mp-tasks-section-head">
              <span className="mp-tasks-section-title is-assistant">
                <Bot size={13} aria-hidden />
                <span>助理定时</span>
              </span>
              <span className="mp-tasks-section-count num">{assistantTasks.length}</span>
            </div>
            <div className="mp-tasks-list">
              {assistantTasks.map((task) => (
                <MobileTaskRow
                  key={task.id}
                  task={task}
                  renderedVersion={getTaskSyncMeta(task.id)?.version ?? 0}
                  effectiveStatus={effectiveStatusOf(task)}
                  busy={busyIds.has(task.id)}
                  highlighted={highlightedTaskId === task.id}
                  onToggle={(t, ver, nextDone) => void handleToggleTask(t, ver, nextDone)}
                />
              ))}
            </div>
          </section>
        ) : null}

        {backlogTasks.length > 0 ? (
          <section className="mp-tasks-section" data-testid="mobile-tasks-section-backlog" aria-label="待排期">
            <div className="mp-tasks-section-head">
              <span className="mp-tasks-section-title">
                <CalendarDays size={13} aria-hidden />
                <span>待排期</span>
              </span>
              <span className="mp-tasks-section-count num">{backlogTasks.length}</span>
            </div>
            <div className="mp-tasks-list">
              {backlogTasks.map((task) => (
                <MobileTaskRow
                  key={task.id}
                  task={task}
                  renderedVersion={getTaskSyncMeta(task.id)?.version ?? 0}
                  effectiveStatus={effectiveStatusOf(task)}
                  busy={busyIds.has(task.id)}
                  highlighted={highlightedTaskId === task.id}
                  onToggle={(t, ver, nextDone) => void handleToggleTask(t, ver, nextDone)}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
