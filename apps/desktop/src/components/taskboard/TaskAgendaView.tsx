import { memo, useMemo } from "react";
import { Bot, CalendarCheck2, Clock, Plus, RotateCcw } from "lucide-react";
import type { Agent } from "@herdr-pocket/protocol";
import type { BoardSync, TaskCard, TaskStatus } from "../../lib/taskBoardStore";
import { PocketButton } from "../PocketUI";
import { TaskRowCard } from "./TaskRowCard";
import { buildAgendaGroups } from "./calendarUtils";
import { resolveTaskExecutor } from "./taskCalendarFilter";

export interface TaskAgendaViewProps {
  tasks: readonly TaskCard[];
  todayKey: string;
  selectedTaskId: string | null;
  agentByKey: ReadonlyMap<string, Agent>;
  sync?: BoardSync;
  isDemo: boolean;
  hasActiveFilter: boolean;
  onSelectTask: (taskId: string) => void;
  onStatusChange: (taskId: string, nextStatus: TaskStatus) => void;
  onReschedule: (taskId: string, targetDateKey: string, label: string) => void;
  onCreateOnDate: (dateKey: string) => void;
  onClearFilter: () => void;
}

export const TaskAgendaView = memo(function TaskAgendaView({
  tasks,
  todayKey,
  selectedTaskId,
  agentByKey,
  sync,
  isDemo,
  hasActiveFilter,
  onSelectTask,
  onStatusChange,
  onReschedule,
  onCreateOnDate,
  onClearFilter,
}: TaskAgendaViewProps) {
  const groups = useMemo(() => buildAgendaGroups(tasks, todayKey), [tasks, todayKey]);

  if (groups.length === 0) {
    return (
      <div className="tb-agenda-empty" data-testid="task-agenda-view">
        <div className="tb-agenda-empty-card">
          <CalendarCheck2 size={24} className="tb-agenda-empty-icon" />
          <h3>{hasActiveFilter ? "当前筛选条件下没有任务" : "日程一片清爽"}</h3>
          <p>
            {hasActiveFilter
              ? "尝试切回「全部」或清空关键词，查看其余排期与待办。"
              : "在任意日期新建任务，或让小羊助理帮你从对话中自动排期。"}
          </p>
          <div className="tb-agenda-empty-actions">
            {hasActiveFilter ? (
              <PocketButton size="sm" variant="soft" onClick={onClearFilter}>
                <RotateCcw size={12.5} />
                <span>重置筛选</span>
              </PocketButton>
            ) : null}
            <PocketButton size="sm" variant="primary" onClick={() => onCreateOnDate(todayKey)}>
              <Plus size={13} />
              <span>新建今日任务</span>
            </PocketButton>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="tb-agenda-scroll" data-testid="task-agenda-view" role="region" aria-label="日程清单视图">
      <div className="tb-agenda-inner">
        {groups.map((group) => {
          const doneCount = group.tasks.filter((t) => t.status === "done").length;
          return (
            <section
              key={group.key}
              className={`tb-agenda-group kind-${group.kind}`}
              data-testid={`task-agenda-group-${group.key}`}
            >
              <div className="tb-agenda-date-rail">
                <div className="tb-agenda-date-sticky">
                  <div className="tb-agenda-date-heading">
                    <strong>{group.heading}</strong>
                    <span className="tb-agenda-date-count mono num">
                      {doneCount > 0 ? `${doneCount}/${group.tasks.length}` : group.tasks.length}
                    </span>
                  </div>
                  <div className="tb-agenda-date-sub mono">{group.subHeading}</div>
                  {group.kind === "overdue" ? (
                    <button
                      type="button"
                      className="tb-agenda-postpone-btn"
                      data-testid="task-agenda-move-overdue-today"
                      onClick={() => {
                        for (const t of group.tasks) {
                          onReschedule(t.id, todayKey, "今天");
                        }
                      }}
                    >
                      全部顺延到今天
                    </button>
                  ) : group.kind !== "past" ? (
                    <button
                      type="button"
                      className="tb-agenda-add-btn"
                      data-testid={`task-agenda-add-${group.dateKey}`}
                      onClick={() => onCreateOnDate(group.dateKey)}
                    >
                      <Plus size={11.5} />
                      <span>添加任务</span>
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="tb-agenda-items">
                {group.tasks.map((task) => {
                  const agentKey = task.assigneeAgentKey || task.trace?.sessionSnapshot?.agentKey;
                  const liveAgent = agentKey ? agentByKey.get(agentKey) : undefined;
                  const isAssistant = resolveTaskExecutor(task) === "assistant";
                  return (
                    <div key={task.id} className="tb-agenda-row">
                      <div className="tb-agenda-time-col mono">
                        {task.scheduledTime ? (
                          <span className={`tb-agenda-time-badge${isAssistant ? " is-auto" : ""}`}>
                            {isAssistant ? <Bot size={10.5} /> : <Clock size={10.5} />}
                            <span>{task.scheduledTime}</span>
                          </span>
                        ) : (
                          <span className="tb-agenda-allday">全天</span>
                        )}
                      </div>
                      <div className="tb-agenda-card-col">
                        <TaskRowCard
                          task={task}
                          todayKey={todayKey}
                          liveAgent={liveAgent}
                          sync={sync}
                          isDemo={isDemo}
                          isSelected={selectedTaskId === task.id}
                          variant="agenda"
                          showDateChip={group.kind === "overdue"}
                          onSelect={onSelectTask}
                          onStatusChange={onStatusChange}
                          onReschedule={onReschedule}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
});
