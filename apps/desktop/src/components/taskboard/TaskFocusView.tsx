import { memo, useMemo, useState } from "react";
import {
  AlertCircle,
  Bot,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Plus,
  UserCheck,
} from "lucide-react";
import {
  projectCalendarTasksForDate,
  summarizeAssistantScheduleMix,
  type Agent,
} from "@herdr-pocket/protocol";
import { addDaysToDateKey, type BoardSync, type TaskCard, type TaskStatus } from "../../lib/taskBoardStore";
import { PocketButton } from "../PocketUI";
import { TaskRowCard } from "./TaskRowCard";
import { PRIORITY_META, formatDateFriendly, sortTasksForDay } from "./calendarUtils";
import {
  classifyTaskCategory,
  formatTaskDisplayTitle,
  partitionTasksByExecutor,
  resolveTaskExecutor,
  sortFocusHumanTasks,
  type TaskCalendarCategory,
} from "./taskCalendarFilter";

const MAX_TOMORROW_PREVIEW_ITEMS = 5;

export interface TaskFocusViewProps {
  /** Tasks already filtered by priority & search query (including completed items for accurate progress & folded done list). */
  tasks: readonly TaskCard[];
  todayKey: string;
  filterCategory: TaskCalendarCategory;
  hideDone: boolean;
  selectedTaskId: string | null;
  agentByKey: ReadonlyMap<string, Agent>;
  sync?: BoardSync;
  isDemo: boolean;
  onSelectTask: (taskId: string) => void;
  onStatusChange: (taskId: string, nextStatus: TaskStatus) => void;
  onReschedule: (taskId: string, targetDateKey: string, label: string) => void;
  onQuickCreateTodayHuman: (title: string) => void;
  onCreateOnDate: (dateKey: string) => void;
  onToggleHideDone: () => void;
  onResetFilters: () => void;
}

export const TaskFocusView = memo(function TaskFocusView({
  tasks,
  todayKey,
  filterCategory,
  hideDone,
  selectedTaskId,
  agentByKey,
  sync,
  isDemo,
  onSelectTask,
  onStatusChange,
  onReschedule,
  onQuickCreateTodayHuman,
  onCreateOnDate,
  onToggleHideDone,
  onResetFilters,
}: TaskFocusViewProps) {
  const [quickTitle, setQuickTitle] = useState("");
  const doneExpanded = !hideDone;

  const tomorrowKey = useMemo(() => addDaysToDateKey(todayKey, 1), [todayKey]);

  const showHumanLane = filterCategory !== "routine";
  const showAssistantLane = filterCategory === "all" || filterCategory === "routine";
  const showTomorrowPreview = filterCategory !== "routine";

  const {
    overdueHumanTasks,
    todayHumanPending,
    todayHumanDone,
    todayHighPriCount,
    todayAssistantTasks,
    tomorrowHumanTasks,
    progressPct,
  } = useMemo(() => {
    const matchesHumanLayer = (task: TaskCard): boolean => {
      if (resolveTaskExecutor(task) !== "human") return false;
      if (filterCategory === "mine") return classifyTaskCategory(task) === "mine";
      if (filterCategory === "group") return classifyTaskCategory(task) === "group";
      return true;
    };

    const overdue: TaskCard[] = [];
    const tomorrowHuman: TaskCard[] = [];

    for (const task of tasks) {
      if (task.dateKey === tomorrowKey) {
        if (task.status !== "done" && matchesHumanLayer(task)) {
          tomorrowHuman.push(task);
        }
      } else if (task.dateKey !== "backlog" && task.dateKey < todayKey && task.status !== "done") {
        if (matchesHumanLayer(task)) {
          overdue.push(task);
        }
      }
    }

    const todayProjected = projectCalendarTasksForDate(tasks, todayKey, todayKey);
    const { human: todayHumanRaw, assistant: todayAssistantRaw } = partitionTasksByExecutor(todayProjected);
    const todayHumanScoped = todayHumanRaw.filter(matchesHumanLayer);
    const pendingHuman = sortFocusHumanTasks(todayHumanScoped.filter((t) => t.status !== "done"));
    const doneHuman = sortTasksForDay(todayHumanScoped.filter((t) => t.status === "done"));
    const highPri = pendingHuman.filter((t) => t.priority === "p0" || t.priority === "p1").length;
    const totalHuman = todayHumanScoped.length;
    const pct = totalHuman > 0 ? Math.round((doneHuman.length / totalHuman) * 100) : 0;
    const assistantVisible = hideDone
      ? todayAssistantRaw.filter((t) => t.status !== "done")
      : todayAssistantRaw;

    return {
      overdueHumanTasks: sortFocusHumanTasks(overdue),
      todayHumanPending: pendingHuman,
      todayHumanDone: doneHuman,
      todayHighPriCount: highPri,
      todayAssistantTasks: sortTasksForDay(assistantVisible),
      tomorrowHumanTasks: sortFocusHumanTasks(tomorrowHuman),
      progressPct: pct,
    };
  }, [tasks, todayKey, tomorrowKey, filterCategory, hideDone]);

  const assistantScheduleMix = useMemo(
    () => summarizeAssistantScheduleMix(todayAssistantTasks),
    [todayAssistantTasks],
  );

  const totalHumanToday = todayHumanPending.length + todayHumanDone.length;
  const humanLaneTitle =
    filterCategory === "group"
      ? "今日群聊提炼"
      : filterCategory === "mine"
        ? "今天我要做的事"
        : "今天我要做的事";

  const handleQuickSubmit = () => {
    const clean = quickTitle.trim();
    if (!clean) return;
    onQuickCreateTodayHuman(clean);
    setQuickTitle("");
  };

  const resolveAgent = (task: TaskCard) => {
    const key = task.assigneeAgentKey || task.trace?.sessionSnapshot?.agentKey;
    return key ? agentByKey.get(key) : undefined;
  };

  return (
    <div className="tb-focus-scroll" data-testid="task-focus-view" role="region" aria-label="今日聚焦视图">
      <div className="tb-focus-inner">
        {/* Top Daily Focus Strip — reserves top-right floating PiP safe lane */}
        <div className="tb-focus-hero-band">
          <section className="tb-focus-hero" data-testid="task-focus-hero">
            <div className="tb-focus-hero-top">
              <div className="tb-focus-date-block">
                <strong className="tb-focus-date-title">{formatDateFriendly(todayKey, todayKey)}</strong>
                <div className="tb-focus-stats" data-testid="task-focus-summary">
                  <span className="tb-focus-stat is-human">
                    我今日待办 <strong className="mono num">{todayHumanPending.length}</strong> 项
                  </span>
                  <span className="tb-focus-stat-dot" aria-hidden="true">·</span>
                  <span className="tb-focus-stat">
                    高优 P0/P1 <strong className="mono num">{todayHighPriCount}</strong> 项
                  </span>
                  <span className="tb-focus-stat-dot" aria-hidden="true">·</span>
                  <span className="tb-focus-stat is-assistant">
                    助理定时 <strong className="mono num">{todayAssistantTasks.length}</strong> 项
                  </span>
                </div>
              </div>

              <div
                className="tb-focus-progress-wrap"
                data-testid="task-focus-progress"
                aria-label={`今日完成进度 ${progressPct}%`}
              >
                <div className="tb-focus-progress-meta">
                  <span>今日完成进度</span>
                  <span className="mono num">
                    {todayHumanDone.length}/{totalHumanToday} ({progressPct}%)
                  </span>
                </div>
                <div className="tb-focus-progress-track">
                  <div className="tb-focus-progress-fill" style={{ width: `${progressPct}%` }} />
                </div>
              </div>
            </div>

            <div className="tb-focus-hero-actions">
              <form
                className="tb-focus-quick-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  handleQuickSubmit();
                }}
              >
                <input
                  type="text"
                  className="tb-inline-input tb-focus-quick-input"
                  data-testid="task-focus-quick-input"
                  placeholder="+ 记一条今天我要做的事，回车加入…"
                  value={quickTitle}
                  onChange={(e) => setQuickTitle(e.target.value)}
                />
                <PocketButton
                  size="sm"
                  variant="soft"
                  type="submit"
                  data-testid="task-focus-quick-submit"
                  disabled={!quickTitle.trim()}
                >
                  <Plus size={12.5} />
                  <span>加入今日</span>
                </PocketButton>
              </form>
              <PocketButton
                size="sm"
                variant="ghost"
                data-testid="task-focus-new-detail-btn"
                onClick={() => onCreateOnDate(todayKey)}
              >
                详细新建
              </PocketButton>
            </div>

            {showHumanLane && overdueHumanTasks.length > 0 ? (
              <div className="tb-focus-overdue-bar" data-testid="task-focus-overdue-banner" role="status">
                <div className="tb-focus-overdue-copy">
                  <AlertCircle size={13.5} />
                  <span>
                    有 <strong className="mono num">{overdueHumanTasks.length}</strong> 项往期未完成的人工待办（
                    {overdueHumanTasks
                      .slice(0, 2)
                      .map((t) => formatTaskDisplayTitle(t))
                      .join("、")}
                    {overdueHumanTasks.length > 2 ? " 等" : ""}）
                  </span>
                </div>
                <button
                  type="button"
                  className="tb-focus-postpone-btn"
                  data-testid="task-focus-postpone-overdue"
                  onClick={() => {
                    for (const task of overdueHumanTasks) {
                      onReschedule(task.id, todayKey, "今天");
                    }
                  }}
                >
                  全部顺延到今日
                </button>
              </div>
            ) : null}
          </section>
        </div>

        {/* Calm Focus Workspace: ~64% Human Action Lane | ~36% Assistant Automated Rail */}
        <div className={`tb-focus-grid${!showHumanLane ? " is-single-col" : ""}`}>
          {showHumanLane ? (
            <section
              className="tb-focus-lane is-human"
              data-testid="task-focus-human-lane"
              aria-label={humanLaneTitle}
            >
              <header className="tb-focus-lane-head">
                <div className="tb-focus-lane-title">
                  <UserCheck size={14} />
                  <h3>{humanLaneTitle}</h3>
                  <span className="tb-focus-lane-cnt mono num">{todayHumanPending.length}</span>
                </div>
                <span className="tb-focus-lane-sub">按 P0 → P1 → 时间 → P2 排序</span>
              </header>

              {todayHumanPending.length === 0 ? (
                <div className="tb-focus-empty" data-testid="task-focus-human-empty">
                  <CheckCircle2 size={22} className="tb-focus-empty-ico" />
                  <strong>
                    {todayHumanDone.length > 0 ? "今天自己的待办已全部完成" : "当前筛选下今日暂无待办"}
                  </strong>
                  <span>
                    {filterCategory !== "all"
                      ? "可切换上方分类标签或重置筛选查看今日全部安排。"
                      : "可在上方输入框快速记一条，专注于当下最重要的一件事。"}
                  </span>
                  {filterCategory !== "all" ? (
                    <button type="button" className="tb-side-reset-btn" onClick={onResetFilters}>
                      查看全部任务
                    </button>
                  ) : null}
                </div>
              ) : (
                <div className="tb-focus-list">
                  {todayHumanPending.map((task) => (
                    <TaskRowCard
                      key={task.id}
                      task={task}
                      todayKey={todayKey}
                      tomorrowKey={tomorrowKey}
                      liveAgent={resolveAgent(task)}
                      sync={sync}
                      isDemo={isDemo}
                      isSelected={selectedTaskId === task.id}
                      variant="focus"
                      onSelect={onSelectTask}
                      onStatusChange={onStatusChange}
                      onReschedule={onReschedule}
                    />
                  ))}
                </div>
              )}

              {todayHumanDone.length > 0 ? (
                <div className="tb-focus-done-section" data-testid="task-focus-done-section">
                  <button
                    type="button"
                    className="tb-focus-done-toggle"
                    data-testid="task-focus-done-toggle"
                    aria-expanded={doneExpanded}
                    onClick={onToggleHideDone}
                  >
                    <span className="tb-focus-done-toggle-left">
                      <CheckCircle2 size={12.5} />
                      <span>今日已完成</span>
                      <span className="tb-focus-lane-cnt mono num">{todayHumanDone.length}</span>
                    </span>
                    {doneExpanded ? <ChevronDown size={13.5} /> : <ChevronRight size={13.5} />}
                  </button>
                  {doneExpanded ? (
                    <div className="tb-focus-done-list" data-testid="task-focus-done-list">
                      {todayHumanDone.map((task) => (
                        <TaskRowCard
                          key={task.id}
                          task={task}
                          todayKey={todayKey}
                          liveAgent={resolveAgent(task)}
                          sync={sync}
                          isDemo={isDemo}
                          isSelected={selectedTaskId === task.id}
                          variant="focus"
                          onSelect={onSelectTask}
                          onStatusChange={onStatusChange}
                          onReschedule={onReschedule}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          ) : null}

          {showAssistantLane || showTomorrowPreview ? (
            <aside className="tb-focus-rail">
              {showAssistantLane ? (
                <section
                  className="tb-focus-lane is-assistant"
                  data-testid="task-focus-assistant-lane"
                  aria-label="助理今日定时自动运行"
                >
                  <header className="tb-focus-lane-head">
                    <div className="tb-focus-lane-title">
                      <Bot size={14} />
                      <h3>助理今日定时 · 自动运行</h3>
                      <span className="tb-focus-lane-cnt mono num">{todayAssistantTasks.length}</span>
                    </div>
                    <span className="tb-focus-lane-sub" data-testid="task-focus-assistant-sub">
                      {assistantScheduleMix.focusLead}
                    </span>
                  </header>

                  {todayAssistantTasks.length === 0 ? (
                    <div className="tb-focus-empty is-compact">
                      <span>今日暂无助理自动定时任务</span>
                    </div>
                  ) : (
                    <div className="tb-focus-list">
                      {todayAssistantTasks.map((task) => (
                        <TaskRowCard
                          key={task.id}
                          task={task}
                          todayKey={todayKey}
                          liveAgent={resolveAgent(task)}
                          sync={sync}
                          isDemo={isDemo}
                          isSelected={selectedTaskId === task.id}
                          variant="focus"
                          occurrenceState={task.occurrenceState}
                          projectedDateKey={todayKey}
                          onSelect={onSelectTask}
                          onStatusChange={onStatusChange}
                          onReschedule={onReschedule}
                        />
                      ))}
                    </div>
                  )}
                </section>
              ) : null}

              {showTomorrowPreview ? (
                <section
                  className="tb-focus-tomorrow"
                  data-testid="task-focus-tomorrow-preview"
                  aria-label="明日预告"
                >
                  <header className="tb-focus-tomorrow-head">
                    <span className="tb-focus-lane-title">
                      <CalendarDays size={13.5} />
                      <strong>明日预告</strong>
                      <span className="tb-focus-lane-cnt mono num">{tomorrowHumanTasks.length}</span>
                    </span>
                    <span className="tb-focus-lane-sub mono">{tomorrowKey.slice(5)}</span>
                  </header>

                  {tomorrowHumanTasks.length === 0 ? (
                    <div className="tb-focus-tomorrow-empty">明天暂未排入人工待办</div>
                  ) : (
                    <div className="tb-focus-tomorrow-list">
                      {tomorrowHumanTasks.slice(0, MAX_TOMORROW_PREVIEW_ITEMS).map((task) => (
                        <button
                          key={task.id}
                          type="button"
                          className="tb-focus-tomorrow-item"
                          data-testid={`task-focus-tomorrow-item-${task.id}`}
                          onClick={() => onSelectTask(task.id)}
                        >
                          <span className="truncate">{formatTaskDisplayTitle(task)}</span>
                          <span className="tb-focus-tomorrow-meta">
                            {task.scheduledTime ? (
                              <span className="tb-focus-tomorrow-time mono">
                                <Clock size={9.5} />
                                {task.scheduledTime}
                              </span>
                            ) : null}
                            {task.priority !== "p1" ? (
                              <span className={`tb-pri-chip pri-${task.priority} mono`}>
                                {PRIORITY_META[task.priority].code}
                              </span>
                            ) : null}
                          </span>
                        </button>
                      ))}
                      {tomorrowHumanTasks.length > MAX_TOMORROW_PREVIEW_ITEMS ? (
                        <div className="tb-focus-tomorrow-more">
                          还有 {tomorrowHumanTasks.length - MAX_TOMORROW_PREVIEW_ITEMS} 项待办
                        </div>
                      ) : null}
                    </div>
                  )}
                </section>
              ) : null}
            </aside>
          ) : null}
        </div>
      </div>
    </div>
  );
});
