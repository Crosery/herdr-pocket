import { memo, type ReactNode } from "react";
import { Check, Copy, Edit3, Eye, Send, Target } from "lucide-react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { PocketButton, PocketSelect, PocketTextarea } from "../PocketUI";

export const TaskDetailGoalSection = memo(function TaskDetailGoalSection({
  goalValue,
  editing,
  copied,
  remoteHint,
  onToggleEdit,
  onCopy,
  onChange,
}: {
  goalValue: string;
  editing: boolean;
  copied: boolean;
  remoteHint: ReactNode;
  onToggleEdit: (next: boolean) => void;
  onCopy: () => void;
  onChange: (value: string) => void;
}) {
  return (
    <section className="tb-detail-section" data-testid="task-detail-goal-section">
      <div className="tb-detail-section-head">
        <span className="tb-detail-section-title">
          <Target size={13} />
          <strong>完成目标</strong>
        </span>
        <div className="tb-detail-section-tools">
          {goalValue.trim() ? (
            <button
              type="button"
              className="tb-mini-tool-btn"
              data-testid="task-detail-goal-copy"
              onClick={onCopy}
            >
              {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="tb-mini-tool-btn"
            data-testid="task-detail-goal-edit-toggle"
            onClick={() => onToggleEdit(!editing)}
          >
            {editing ? <Eye size={11.5} /> : <Edit3 size={11.5} />}
            <span>{editing ? "预览" : "编辑"}</span>
          </button>
        </div>
      </div>

      {editing ? (
        <div className="tb-detail-edit-wrap">
          <PocketTextarea
            rows={2}
            data-testid="task-detail-goal-input"
            value={goalValue}
            onChange={(e) => onChange(e.target.value)}
            placeholder="明确这项任务做到什么程度算完成…"
            autoFocus
          />
        </div>
      ) : goalValue.trim() ? (
        <div
          className="tb-goal-callout"
          data-testid="task-detail-goal-rendered"
          onClick={() => onToggleEdit(true)}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter") onToggleEdit(true);
          }}
        >
          {goalValue}
        </div>
      ) : (
        <button
          type="button"
          className="tb-empty-field-btn"
          onClick={() => onToggleEdit(true)}
        >
          点击补充完成目标与验收标准…
        </button>
      )}
      {remoteHint}
    </section>
  );
});

export const TaskDetailRemotePropConflictBanner = memo(function TaskDetailRemotePropConflictBanner({
  labels,
  onAdoptRemoteProps,
}: {
  labels: readonly string[];
  onAdoptRemoteProps?: () => void;
}) {
  if (labels.length === 0) return null;
  return (
    <div className="tb-field-remote-warn" data-testid="task-prop-remote-warn">
      <span className="truncate">
        另一设备已更新「{labels.join("、")}」，当前本地未保存修改已保留
      </span>
      {onAdoptRemoteProps ? (
        <button
          type="button"
          className="tb-trace-retry-link"
          data-testid="task-prop-adopt-remote"
          onClick={onAdoptRemoteProps}
        >
          采用云端属性
        </button>
      ) : null}
    </div>
  );
});

export const TaskDetailDispatchRow = memo(function TaskDetailDispatchRow({
  dispatchAgentKey,
  dispatchBusy,
  onlineAgents,
  devicesMap,
  onDispatchAgentChange,
  onDispatchHrp,
}: {
  dispatchAgentKey: string;
  dispatchBusy: boolean;
  onlineAgents: readonly Agent[];
  devicesMap: Readonly<Record<string, Device>>;
  onDispatchAgentChange: (key: string) => void;
  onDispatchHrp: () => void;
}) {
  return (
    <div className="tb-trace-dispatch">
      <div style={{ flex: 1, minWidth: 0 }}>
        <PocketSelect
          ariaLabel="选择派发 Agent"
          size="sm"
          value={dispatchAgentKey || onlineAgents[0]?.key || ""}
          onValueChange={onDispatchAgentChange}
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
        onClick={onDispatchHrp}
      >
        <Send size={12} />
        <span>{dispatchBusy ? "派发中…" : "Atma 派发"}</span>
      </PocketButton>
    </div>
  );
});
