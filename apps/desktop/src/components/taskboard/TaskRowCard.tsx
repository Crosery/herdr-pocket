import { memo, type DragEvent } from "react";
import {
  AlertTriangle,
  Bot,
  CalendarArrowUp,
  Check,
  ChevronRight,
  Clock,
  Cloud,
  CloudOff,
  Repeat,
  Sparkles,
} from "lucide-react";
import {
  formatProjectedTaskOccurrenceBadge,
  type Agent,
  type TaskRecurrenceOccurrenceState,
} from "@herdr-pocket/protocol";
import type { BoardSync, TaskCard, TaskStatus } from "../../lib/taskBoardStore";
import { deriveTaskTraceSyncState } from "../../lib/taskSyncUi";
import { VendorIcon } from "../MascotAndVendor";
import { QuickReschedulePopover } from "./MiniDatePicker";
import {
  CYCLE_NEXT_STATUS,
  PRIORITY_META,
  SOURCE_META,
  STATUS_LABEL,
  TOGGLE_DONE_STATUS,
  formatShortDateChip,
} from "./calendarUtils";
import {
  formatTaskDisplayTitle,
  formatTaskRecurrenceBadge,
  formatTaskSourceBadge,
  isGroupExtractedTask,
  resolveTaskExecutor,
} from "./taskCalendarFilter";

export interface TaskRowCardProps {
  task: TaskCard;
  todayKey: string;
  tomorrowKey?: string;
  liveAgent?: Agent;
  sync?: BoardSync;
  isDemo: boolean;
  isDragging?: boolean;
  isSelected?: boolean;
  variant?: "side" | "week" | "agenda" | "focus";
  showDateChip?: boolean;
  occurrenceState?: TaskRecurrenceOccurrenceState;
  projectedDateKey?: string;
  onSelect: (taskId: string) => void;
  onStatusChange: (taskId: string, nextStatus: TaskStatus) => void;
  onReschedule: (taskId: string, targetDateKey: string, label: string) => void;
  onDragStart?: (e: DragEvent, taskId: string) => void;
  onDragEnd?: () => void;
}

export const TaskRowCard = memo(function TaskRowCard({
  task,
  todayKey,
  tomorrowKey,
  liveAgent,
  sync,
  isDemo,
  isDragging = false,
  isSelected = false,
  variant = "side",
  showDateChip = false,
  occurrenceState,
  projectedDateKey,
  onSelect,
  onStatusChange,
  onReschedule,
  onDragStart,
  onDragEnd,
}: TaskRowCardProps) {
  const isDone = task.status === "done";
  const isProjectedCopy = occurrenceState !== undefined && occurrenceState !== "scheduled";
  const isOverdue = !isDone && !isProjectedCopy && task.dateKey !== "backlog" && task.dateKey < todayKey;
  const executor = resolveTaskExecutor(task);
  const isAssistant = executor === "assistant";
  const isGroup = isGroupExtractedTask(task);
  const displayTitle = formatTaskDisplayTitle(task);
  const traceUi = deriveTaskTraceSyncState({ task, sync, isDemo });
  const priMeta = PRIORITY_META[task.priority];
  const srcMeta = SOURCE_META[task.source];
  const nextCycleStatus = CYCLE_NEXT_STATUS[task.status];
  const recurrenceBadge = isAssistant ? formatTaskRecurrenceBadge(task) : null;
  const effectiveDateKey = projectedDateKey ?? task.dateKey;
  const occurrenceBadge = isAssistant
    ? formatProjectedTaskOccurrenceBadge(task, effectiveDateKey, todayKey, occurrenceState)
    : null;
  const isCompletedToday = occurrenceBadge?.state === "completed_today";
  const isProjectedFuture = occurrenceState === "projected_future";
  const displaySourceLabel = formatTaskSourceBadge(task, srcMeta.label);
  const showTomorrowAction =
    variant === "focus" && !isAssistant && !isDone && Boolean(tomorrowKey) && task.dateKey === todayKey;

  return (
    <div
      draggable={Boolean(onDragStart) && !isProjectedCopy}
      data-testid="task-board-card"
      data-task-id={task.id}
      data-status={task.status}
      data-priority={task.priority}
      data-executor={executor}
      data-occurrence-state={occurrenceBadge?.state ?? occurrenceState ?? "scheduled"}
      data-projected={isProjectedCopy ? "true" : undefined}
      className={`tb-day-item variant-${variant} status-${task.status} pri-${task.priority}${isAssistant ? " is-assistant" : " is-human"}${isCompletedToday ? " is-completed-today" : ""}${isProjectedFuture ? " is-projected-future" : ""}${isDragging ? " is-dragging" : ""}${isSelected ? " is-active" : ""}${traceUi.hasConflict ? " is-conflict" : ""}${isOverdue ? " is-overdue" : ""}`}
      onDragStart={onDragStart && !isProjectedCopy ? (e) => onDragStart(e, task.id) : undefined}
      onDragEnd={onDragEnd}
      onClick={() => onSelect(task.id)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(task.id);
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={`查看任务详情：${displayTitle}`}
    >
      <div className="tb-day-item-head">
        {isProjectedCopy ? (
          <button
            type="button"
            className={`tb-check-btn is-projected-indicator pri-${task.priority}${isCompletedToday ? " is-completed-today" : " is-projected-future"}`}
            aria-label={isCompletedToday ? "今日已执行，点击查看任务详情" : "循环投影排期，点击查看任务详情"}
            title={isCompletedToday ? "今日已执行，点击查看或调整排期" : "循环投影排期，点击查看或调整排期"}
            data-testid={`task-projected-indicator-${task.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(task.id);
            }}
          >
            {isCompletedToday ? <Check size={11} strokeWidth={2.75} /> : <Repeat size={10} strokeWidth={2.3} />}
          </button>
        ) : (
          <button
            type="button"
            className={`tb-check-btn pri-${task.priority}${isDone ? " is-done" : ""}${isAssistant ? " is-assistant" : ""}`}
            aria-label={isDone ? "标记为未完成" : "标记为已完成"}
            data-testid={`task-toggle-done-${task.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onStatusChange(task.id, TOGGLE_DONE_STATUS[task.status]);
            }}
          >
            {isDone ? (
              <Check size={11} strokeWidth={2.75} />
            ) : isAssistant ? (
              recurrenceBadge ? (
                <Repeat size={10} strokeWidth={2.3} />
              ) : (
                <Clock size={10} strokeWidth={2.3} />
              )
            ) : null}
          </button>
        )}

        <strong className="tb-day-item-title truncate" data-testid={`task-card-title-${task.id}`}>
          {displayTitle}
        </strong>

        <div className="tb-day-item-actions" onClick={(e) => e.stopPropagation()}>
          {showTomorrowAction && tomorrowKey ? (
            <button
              type="button"
              className="tb-row-tomorrow-btn"
              data-testid={`task-focus-tomorrow-${task.id}`}
              title="改期到明天"
              onClick={() => onReschedule(task.id, tomorrowKey, "明天")}
            >
              <CalendarArrowUp size={11} />
              <span>改到明天</span>
            </button>
          ) : null}
          {!isProjectedCopy ? (
            <QuickReschedulePopover
              currentDateKey={task.dateKey}
              todayKey={todayKey}
              testId={`task-resched-${task.id}`}
              onReschedule={(dateKey, label) => onReschedule(task.id, dateKey, label)}
            />
          ) : null}
          <span className="tb-row-open-cue" aria-hidden="true">
            <ChevronRight size={12.5} />
          </span>
        </div>
      </div>

      <div className="tb-day-item-content">
        {task.goal ? (
          <div className="tb-day-item-goal truncate" title={task.goal}>
            {task.goal}
          </div>
        ) : task.notes ? (
          <div className="tb-day-item-notes truncate" title={task.notes}>
            {task.notes}
          </div>
        ) : null}

        <div className="tb-day-item-meta">
          {!isProjectedCopy ? (
            <button
              type="button"
              className={`tb-status-mini status-${task.status}`}
              data-testid={`task-status-cycle-${task.id}`}
              title={`当前：${STATUS_LABEL[task.status]}，点击切换为「${STATUS_LABEL[nextCycleStatus]}」`}
              onClick={(e) => {
                e.stopPropagation();
                onStatusChange(task.id, nextCycleStatus);
              }}
            >
              {STATUS_LABEL[task.status]}
            </button>
          ) : null}

          {task.priority !== "p1" ? (
            <span className={`tb-pri-chip pri-${task.priority} mono`}>{priMeta.code}</span>
          ) : null}

          {showDateChip ? (
            <span className={`tb-date-chip mono${isOverdue ? " is-overdue" : ""}`}>
              {formatShortDateChip(task.dateKey, todayKey)}
            </span>
          ) : null}

          {isAssistant ? (
            <>
              <span
                className="tb-exec-badge is-assistant"
                data-testid="task-card-executor-badge"
                title="由助理按计划或到点自动执行"
              >
                <Bot size={10} />
                <span>助理定时</span>
              </span>

              {recurrenceBadge ? (
                <>
                  <span
                    className={`tb-sched-mini is-routine${task.triggerAssistant !== false && !task.recurrence?.paused ? " is-auto" : ""}`}
                    data-testid="task-card-recurrence-badge"
                    title={recurrenceBadge}
                  >
                    <Repeat size={10} />
                    <span>{recurrenceBadge}</span>
                  </span>
                  {occurrenceBadge ? (
                    <span
                      className={`tb-occ-badge is-${occurrenceBadge.state.replace(/_/g, "-")}`}
                      data-testid="task-card-occurrence-badge"
                      data-occurrence-state={occurrenceBadge.state}
                      title={occurrenceBadge.label}
                    >
                      {occurrenceBadge.state === "completed_today" ? (
                        <Check size={9.5} strokeWidth={2.5} />
                      ) : occurrenceBadge.state === "pending_today" ? (
                        <Clock size={9.5} />
                      ) : null}
                      <span>{occurrenceBadge.label}</span>
                    </span>
                  ) : null}
                </>
              ) : (
                <span
                  className="tb-sched-mini is-auto is-one-off"
                  data-testid="task-card-schedule-pill"
                  data-occurrence-state="one_off"
                  title="仅此一次，到点由助理自动执行并汇报"
                >
                  <Sparkles size={10} />
                  <span data-testid="task-card-occurrence-badge" data-occurrence-state="one_off">
                    {occurrenceBadge?.label ?? `仅此一次 · ${task.scheduledTime || "定时"} 自动执行`}
                  </span>
                </span>
              )}
            </>
          ) : task.scheduledTime ? (
            <span
              className="tb-sched-mini is-human-time"
              data-testid="task-card-schedule-pill"
              title="日程提醒时段"
            >
              <Clock size={10} />
              <span className="mono">{task.scheduledTime}</span>
            </span>
          ) : null}

          {task.assigneeLabel ? (
            <span className="tb-agent-mini truncate">
              <VendorIcon
                harness={liveAgent?.harness || task.trace?.sessionSnapshot?.harness || "agent"}
                isShell={false}
                size={10.5}
              />
              <span className="truncate">{task.assigneeLabel}</span>
            </span>
          ) : !isAssistant && (isGroup || task.source === "upstream") ? (
            <span className="tb-src-mini truncate">{displaySourceLabel}</span>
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
});
