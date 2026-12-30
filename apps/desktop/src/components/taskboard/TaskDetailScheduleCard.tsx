import { memo } from "react";
import { Clock } from "lucide-react";
import { evaluateDetailScheduleDraft, type TaskCard } from "../../lib/taskBoardStore";
import {
  TASK_TIME_PRESETS,
  addMinutesClamped,
  buildEndTimeOptions,
  buildStartTimeOptions,
  computeRangeDurationLabel,
  formatTaskTimeRange,
  parseTaskTimeRange,
  toMinutes,
} from "../../lib/taskTimeRange";
import {
  stageDetailTxProps,
  stageDetailTxSchedule,
  type DetailTransactionState,
} from "../../lib/taskDetailTransaction";
import { PocketInput, PocketSelect, PocketSwitch } from "../PocketUI";
import { formatTimestampShort } from "./calendarUtils";

const DEFAULT_START_TIME = "09:30";
const DEFAULT_TIME_RANGE = "09:30-10:30";
const DEFAULT_RANGE_STEP_MINUTES = 60;

export interface TaskDetailScheduleCardProps {
  task: TaskCard;
  tx: DetailTransactionState;
  onUpdateTx: (updater: (base: DetailTransactionState) => DetailTransactionState) => void;
  onWarn: (msg: string) => void;
}

/**
 * Pure transactional schedule & auto-wake editor for the Task Detail Drawer.
 * All edits stage into `DetailTransactionState` with zero premature DB writes.
 */
export const TaskDetailScheduleCard = memo(function TaskDetailScheduleCard({
  task,
  tx,
  onUpdateTx,
  onWarn,
}: TaskDetailScheduleCardProps) {
  const detailExecutor = tx.props.executor;
  const detailScheduleDraft = tx.props.scheduledTime;
  const detailRangeEnabled = tx.rangeEnabled;
  const detailSchedState = evaluateDetailScheduleDraft({
    dateKey: tx.props.dateKey,
    draftTime: detailScheduleDraft,
    triggerAssistant: detailExecutor === "assistant" && tx.props.triggerAssistant,
    lastTriggeredLabel: task.lastTriggeredAt ? formatTimestampShort(task.lastTriggeredAt) : undefined,
  });
  const canArmDetailWake = detailSchedState.canArmWake;
  const parsedDetailRange = parseTaskTimeRange(detailScheduleDraft);
  const detailDuration = computeRangeDurationLabel(parsedDetailRange.start, parsedDetailRange.end);

  const applyScheduleValue = (val: string, opts?: { rangeEnabled?: boolean }) => {
    let warning: string | undefined;
    onUpdateTx((base) => {
      const res = stageDetailTxSchedule(base, val, opts);
      warning = res.warning;
      return res.tx;
    });
    if (warning) onWarn(warning);
  };

  const wakeArmed = detailExecutor === "assistant" && canArmDetailWake && tx.props.triggerAssistant;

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
            if (!on) applyScheduleValue("", { rangeEnabled: false });
            else
              applyScheduleValue(
                detailScheduleDraft.trim() ||
                  (detailExecutor === "assistant" ? DEFAULT_START_TIME : DEFAULT_TIME_RANGE),
                { rangeEnabled: true },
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
                onClick={() => applyScheduleValue(preset.value)}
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
                  applyScheduleValue(formatTaskTimeRange(nextStart, nextEnd));
                }}
              />
            </label>
            <span className="tb-time-range-sep" aria-hidden="true">→</span>
            <label className="tb-field">
              <span>结束时间（可选）</span>
              <PocketSelect
                ariaLabel="结束时间（可选）"
                value={parsedDetailRange.end}
                options={buildEndTimeOptions(parsedDetailRange.start, parsedDetailRange.end)}
                onValueChange={(nextEnd) => {
                  const baseStart = parsedDetailRange.start || DEFAULT_START_TIME;
                  applyScheduleValue(formatTaskTimeRange(baseStart, nextEnd));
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
              onChange={(e) => applyScheduleValue(e.target.value)}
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
                {task.lastTriggeredAt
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
              onUpdateTx((base) =>
                stageDetailTxProps(
                  base,
                  checked
                    ? { executor: "assistant", triggerAssistant: true }
                    : { executor: "human", triggerAssistant: false },
                  { wakePref: checked },
                ),
              );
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
});
