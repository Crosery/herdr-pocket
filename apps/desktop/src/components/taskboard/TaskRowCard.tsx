import { memo, type DragEvent } from "react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Clock,
  Cloud,
  CloudOff,
  Repeat,
  Sparkles,
  Target,
} from "lucide-react";
import type { Agent } from "@herdr-pocket/protocol";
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
  formatTaskRecurrenceBadge,
  formatTaskSourceBadge,
} from "./taskCalendarFilter";

export interface TaskRowCardProps {
  task: TaskCard;
  todayKey: string;
  liveAgent?: Agent;
  sync?: BoardSync;
  isDemo: boolean;
  isDragging?: boolean;
  isSelected?: boolean;
  variant?: "side" | "week" | "agenda";
  showDateChip?: boolean;
  onSelect: (taskId: string) => void;
  onStatusChange: (taskId: string, nextStatus: TaskStatus) => void;
  onReschedule: (taskId: string, targetDateKey: string, label: string) => void;
  onDragStart?: (e: DragEvent, taskId: string) => void;
  onDragEnd?: () => void;
}

export const TaskRowCard = memo(function TaskRowCard({
  task,
  todayKey,
  liveAgent,
  sync,
  isDemo,
  isDragging = false,
  isSelected = false,
  variant = "side",
  showDateChip = false,
  onSelect,
  onStatusChange,
  onReschedule,
  onDragStart,
  onDragEnd,
}: TaskRowCardProps) {
  const isDone = task.status === "done";
  const isOverdue = !isDone && task.dateKey !== "backlog" && task.dateKey < todayKey;
  const traceUi = deriveTaskTraceSyncState({ task, sync, isDemo });
  const priMeta = PRIORITY_META[task.priority];
  const srcMeta = SOURCE_META[task.source];
  const nextCycleStatus = CYCLE_NEXT_STATUS[task.status];
  const recurrenceBadge = formatTaskRecurrenceBadge(task);
  const displaySourceLabel = formatTaskSourceBadge(task, srcMeta.label);

  return (
    <div
      draggable={Boolean(onDragStart)}
      data-testid="task-board-card"
      data-task-id={task.id}
      data-status={task.status}
      data-priority={task.priority}
      className={`tb-day-item variant-${variant} status-${task.status} pri-${task.priority}${isDragging ? " is-dragging" : ""}${isSelected ? " is-active" : ""}${traceUi.hasConflict ? " is-conflict" : ""}${isOverdue ? " is-overdue" : ""}`}
      onDragStart={onDragStart ? (e) => onDragStart(e, task.id) : undefined}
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
      aria-label={`查看任务详情：${task.title}`}
    >
      <span className={`tb-item-rail pri-${task.priority}`} aria-hidden="true" />

      <button
        type="button"
        className={`tb-check-btn${isDone ? " is-done" : ""}`}
        aria-label={isDone ? "标记为未完成" : "标记为已完成"}
        data-testid={`task-toggle-done-${task.id}`}
        onClick={(e) => {
          e.stopPropagation();
          onStatusChange(task.id, TOGGLE_DONE_STATUS[task.status]);
        }}
      >
        {isDone ? <Check size={10.5} strokeWidth={2.75} /> : null}
      </button>

      <div className="tb-day-item-body">
        <div className="tb-day-item-title-row">
          <strong className="truncate">{task.title}</strong>
          <div className="tb-day-item-actions" onClick={(e) => e.stopPropagation()}>
            <QuickReschedulePopover
              currentDateKey={task.dateKey}
              todayKey={todayKey}
              testId={`task-resched-${task.id}`}
              onReschedule={(dateKey, label) => onReschedule(task.id, dateKey, label)}
            />
            <span className="tb-row-open-cue" aria-hidden="true">
              <ChevronRight size={12.5} />
            </span>
          </div>
        </div>

        {task.goal ? (
          <div className="tb-day-item-goal truncate">
            <Target size={10.5} />
            <span className="truncate">{task.goal}</span>
          </div>
        ) : task.notes ? (
          <div className="tb-day-item-notes truncate">{task.notes}</div>
        ) : null}

        <div className="tb-day-item-meta">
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

          {task.priority !== "p1" ? (
            <span className={`tb-pri-chip pri-${task.priority} mono`}>{priMeta.code}</span>
          ) : null}

          {showDateChip ? (
            <span className={`tb-date-chip mono${isOverdue ? " is-overdue" : ""}`}>
              {formatShortDateChip(task.dateKey, todayKey)}
            </span>
          ) : null}

          {recurrenceBadge ? (
            <span
              className={`tb-sched-mini is-routine${task.triggerAssistant && !task.recurrence?.paused ? " is-auto" : ""}`}
              data-testid="task-card-recurrence-badge"
              title={recurrenceBadge}
            >
              <Repeat size={10} />
              <span>{recurrenceBadge}</span>
            </span>
          ) : task.scheduledTime || task.triggerAssistant ? (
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
              <VendorIcon
                harness={liveAgent?.harness || task.trace?.sessionSnapshot?.harness || "agent"}
                isShell={false}
                size={10.5}
              />
              <span className="truncate">{task.assigneeLabel}</span>
            </span>
          ) : task.source === "assistant" || task.source === "upstream" ? (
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
