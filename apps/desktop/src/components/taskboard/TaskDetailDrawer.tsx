import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle, ArrowUpRight, Bot, Check, CheckCircle2, Clock, Cloud, CloudOff, Copy, Edit3, ExternalLink,
  Eye, FileText, GitBranch, Hash, RefreshCw, Send, Sparkles, Target, Trash2, User, X,
} from "lucide-react";
import type { Agent, Device, GovernanceItemSummary, TaskExecutor } from "@herdr-pocket/protocol";
import { copyToClipboard, openExternalUrl } from "../../lib/bridge";
import { fetchTaskGovernanceSummary } from "../../lib/governanceClient";
import { RichMarkdown } from "../../lib/markdown";
import type { BoardSync, TaskCard, TaskPriority, TaskStatus } from "../../lib/taskBoardStore";
import { type DetailDraftState, type DetailEditableField, type TaskTraceSyncPresentation } from "../../lib/taskSyncUi";
import { VendorIcon } from "../MascotAndVendor";
import { PocketBadge, PocketButton, PocketIconButton, PocketInput, PocketModal, PocketSelect, PocketTextarea, useToast } from "../PocketUI";
import { GovernanceAuditBadge } from "./GovernanceAuditBadge";
import { MiniDatePicker } from "./MiniDatePicker";
import {
  DEFAULT_VISIBLE_TRACE_MESSAGES, PRIORITY_META, SOURCE_META, STATUS_LABEL, STATUS_ORDER, TOGGLE_DONE_STATUS,
  buildTaskTimelineEntries, computeQuickRescheduleTargets, formatTimestampFull, formatTimestampShort,
} from "./calendarUtils";
import { formatTaskDetailSourceRef, resolveTaskExecutor } from "./taskCalendarFilter";

const COPY_FEEDBACK_MS = 1600;
const PRIORITY_LIST: readonly TaskPriority[] = ["p0", "p1", "p2"] as const;

function isRedundantCompletionReceiptText(
  text: string,
  receipt: NonNullable<NonNullable<TaskCard["trace"]>["completionReceipt"]> | undefined,
): boolean {
  if (!receipt) return false;
  const cleanText = text.trim();
  const cleanSummary = receipt.summary.trim();
  if (!cleanText || !cleanSummary) return false;
  return (
    cleanText === cleanSummary ||
    (cleanText.startsWith("自动核销 · 来自") && cleanText.includes(cleanSummary)) ||
    (cleanText.startsWith("已划掉日历事项。") && cleanText.includes(cleanSummary))
  );
}

export interface TaskDetailDrawerProps {
  task: TaskCard | null;
  todayKey: string;
  draft: DetailDraftState | null;
  sync?: BoardSync;
  isDemo: boolean;
  syncBusy: boolean;
  traceUi: TaskTraceSyncPresentation | null;
  activeConflictKey?: string;
  liveAgent?: Agent;
  onlineAgents: readonly Agent[];
  devicesMap: Readonly<Record<string, Device>>;
  dispatchAgentKey: string;
  dispatchBusy: boolean;
  scheduleBlock: ReactNode;
  governanceSummary?: GovernanceItemSummary | null;
  governanceBusy?: boolean;
  onRefreshGovernance?: () => void;
  onClose: () => void;
  onUpdateTask: (patch: Partial<Omit<TaskCard, "id" | "createdAt">>) => void;
  onExecutorChange?: (executor: TaskExecutor) => void;
  onReschedule: (targetDateKey: string, label: string) => void;
  onFieldChange: (field: DetailEditableField, value: string) => void;
  onAdoptRemoteField: (field: DetailEditableField) => void;
  onSaveEdits: (forceOverwrite?: boolean) => boolean;
  onDiscardDraft: () => void;
  onDeleteTask: (taskId: string) => void;
  onOpenAgentSession: (agentKey: string) => void;
  onDispatchAgentChange: (key: string) => void;
  onDispatchHrp: () => void;
  onResolveConflict: (key: string, choice: "local" | "remote") => void;
  onManualSync: () => void;
}

export const TaskDetailDrawer = memo(function TaskDetailDrawer({
  task,
  todayKey,
  draft,
  isDemo,
  syncBusy,
  traceUi,
  activeConflictKey,
  liveAgent,
  onlineAgents,
  devicesMap,
  dispatchAgentKey,
  dispatchBusy,
  scheduleBlock,
  governanceSummary,
  governanceBusy,
  onRefreshGovernance,
  onClose,
  onUpdateTask,
  onExecutorChange,
  onReschedule,
  onFieldChange,
  onAdoptRemoteField,
  onSaveEdits,
  onDiscardDraft,
  onDeleteTask,
  onOpenAgentSession,
  onDispatchAgentChange,
  onDispatchHrp,
  onResolveConflict,
  onManualSync,
}: TaskDetailDrawerProps) {
  const toast = useToast();
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingGoal, setEditingGoal] = useState(false);
  const [editingNotes, setEditingNotes] = useState(false);
  const [editingResult, setEditingResult] = useState(false);
  const [showAllTimeline, setShowAllTimeline] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [unsavedConfirmOpen, setUnsavedConfirmOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [fetchedGov, setFetchedGov] = useState<{ taskId: string; summary: GovernanceItemSummary | null } | null>(null);
  const [govLoading, setGovLoading] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  const loadGovernanceSummary = useCallback(async (targetId: string) => {
    setGovLoading(true);
    const next = await fetchTaskGovernanceSummary(targetId, { isDemo });
    setFetchedGov({ taskId: targetId, summary: next });
    setGovLoading(false);
  }, [isDemo]);

  useEffect(() => {
    if (!task || governanceSummary !== undefined || isDemo) return;
    let alive = true;
    setGovLoading(true);
    void fetchTaskGovernanceSummary(task.id, { isDemo }).then((next) => {
      if (!alive) return;
      setFetchedGov({ taskId: task.id, summary: next });
      setGovLoading(false);
    });
    return () => { alive = false; };
  }, [task?.id, governanceSummary, isDemo]);

  useEffect(() => {
    setEditingTitle(false);
    setEditingGoal(false);
    setEditingNotes(false);
    setEditingResult(false);
    setShowAllTimeline(false);
    setDeleteConfirmOpen(false);
    setUnsavedConfirmOpen(false);
    setTitleDraft(task?.title ?? "");
  }, [task?.id]);

  useEffect(() => {
    if (!editingTitle && task) {
      setTitleDraft(task.title);
    }
  }, [task?.title, editingTitle]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const hasDirtyText = Boolean(
    draft && (draft.dirty.goal || draft.dirty.notes || draft.dirty.executionResult),
  );

  // Cmd/Ctrl+S saves active detail edits cleanly
  useEffect(() => {
    if (!task) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (editingTitle) {
          const trimmed = titleDraft.trim();
          if (trimmed && trimmed !== task.title) onUpdateTask({ title: trimmed });
          setEditingTitle(false);
        }
        if (hasDirtyText) {
          const ok = onSaveEdits(false);
          if (ok) {
            setEditingGoal(false);
            setEditingNotes(false);
            setEditingResult(false);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [task, editingTitle, titleDraft, hasDirtyText, onUpdateTask, onSaveEdits]);

  const visibleCompletionReceipt =
    task?.status === "done" ? task.trace?.completionReceipt : undefined;
  const quickTargets = useMemo(() => computeQuickRescheduleTargets(todayKey), [todayKey]);
  const timelineEntries = useMemo(() => {
    if (!task) return [];
    const all = buildTaskTimelineEntries(task);
    if (!visibleCompletionReceipt) return all;
    return all.filter((entry) => !isRedundantCompletionReceiptText(entry.text, visibleCompletionReceipt));
  }, [task, visibleCompletionReceipt]);

  const handleCopy = async (key: string, text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (!ok) {
      toast("复制失败，请检查剪贴板权限", true);
      return;
    }
    setCopiedKey(key);
    toast(`已复制${label}`);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), COPY_FEEDBACK_MS);
  };

  const commitTitleEdit = () => {
    if (!task) return;
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (!trimmed) {
      setTitleDraft(task.title);
      toast("任务标题不能为空", true);
      return;
    }
    if (trimmed !== task.title) {
      onUpdateTask({ title: trimmed });
      toast("标题已更新");
    }
  };

  const requestClose = () => {
    if (deleteConfirmOpen || unsavedConfirmOpen) return;
    if (editingTitle && task) {
      const trimmed = titleDraft.trim();
      if (trimmed && trimmed !== task.title) {
        onUpdateTask({ title: trimmed });
      }
      setEditingTitle(false);
    }
    if (hasDirtyText) {
      setUnsavedConfirmOpen(true);
      return;
    }
    onClose();
  };

  const handleSaveAndExitEdit = (forceOverwrite = false) => {
    const ok = onSaveEdits(forceOverwrite);
    if (ok) {
      setEditingGoal(false);
      setEditingNotes(false);
      setEditingResult(false);
    }
  };

  const activeDraft = draft && task && draft.taskId === task.id ? draft : null;
  const concurrentFields: DetailEditableField[] = activeDraft
    ? (["goal", "notes", "executionResult"] as DetailEditableField[]).filter(
        (f) => activeDraft.remoteChanged[f] !== null,
      )
    : [];

  const renderRemoteHint = (field: DetailEditableField) => {
    if (!activeDraft) return null;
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
          onClick={() => onAdoptRemoteField(field)}
        >
          采用云端值
        </button>
      </div>
    );
  };

  const visibleTimeline = showAllTimeline
    ? timelineEntries
    : timelineEntries.slice(-DEFAULT_VISIBLE_TRACE_MESSAGES);

  const renderSourceIcon = (source: TaskCard["source"]) => {
    if (source === "assistant") return <Sparkles size={11.5} />;
    if (source === "hrp") return <Bot size={11.5} />;
    if (source === "upstream") return <GitBranch size={11.5} />;
    return <User size={11.5} />;
  };

  const safeExternalUrl =
    task?.sourceUrl && /^https?:\/\//i.test(task.sourceUrl.trim()) ? task.sourceUrl.trim() : null;

  return (
    <>
      <PocketModal
        open={task !== null}
        onOpenChange={(open) => {
          if (!open) requestClose();
        }}
        title={task?.title || "任务详情"}
        subtitle={
          task
            ? `${task.dateKey === "backlog" ? "待排期" : task.dateKey} · ${STATUS_LABEL[task.status]}`
            : undefined
        }
        width={680}
        hideHeader
        className="tb-detail-sheet"
        overlayClassName="tb-detail-overlay"
      >
        {task && activeDraft && traceUi ? (
          <div className="tb-drawer-shell" data-testid="task-detail-modal">
            <div className="tb-drawer-topbar" data-testid="task-detail-drawer">
              <div className="tb-drawer-topbar-left">
                <span className={`tb-detail-source src-${task.source}`} data-testid="task-detail-source-badge">
                  {renderSourceIcon(task.source)}
                  <span>{SOURCE_META[task.source].label}</span>
                  {(() => {
                    const detailSourceRef = formatTaskDetailSourceRef(task, SOURCE_META[task.source].label);
                    return detailSourceRef ? (
                      <span className="tb-detail-source-ref" data-testid="task-detail-source-ref">· {detailSourceRef}</span>
                    ) : null;
                  })()}
                </span>

                {safeExternalUrl ? (
                  <button
                    type="button"
                    className="tb-detail-ext-link"
                    onClick={() => openExternalUrl(safeExternalUrl)}
                    title={safeExternalUrl}
                  >
                    <ExternalLink size={11.5} />
                    <span>打开来源</span>
                  </button>
                ) : null}

                {hasDirtyText ? (
                  <span className="tb-detail-dirty-pill" data-testid="task-detail-dirty-badge">
                    未保存修改
                  </span>
                ) : null}
              </div>

              <div className="tb-drawer-topbar-right">
                <PocketIconButton
                  size="sm"
                  aria-label="关闭任务详情"
                  data-testid="task-detail-close-btn"
                  onClick={requestClose}
                >
                  <X size={16} />
                </PocketIconButton>
              </div>
            </div>

            <div className="tb-drawer-scroll">
              {/* Hero: Editable Title + Status Pills + Priority Pills */}
              <section className="tb-detail-hero">
                {editingTitle ? (
                  <div className="tb-detail-title-edit">
                    <PocketInput
                      data-testid="task-detail-title-input"
                      value={titleDraft}
                      autoFocus
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onBlur={commitTitleEdit}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitTitleEdit();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setTitleDraft(task.title);
                          setEditingTitle(false);
                        }
                      }}
                    />
                  </div>
                ) : (
                  <button
                    type="button"
                    className={`tb-detail-title-btn${task.status === "done" ? " is-done" : ""}`}
                    data-testid="task-detail-title"
                    title="点击编辑任务标题"
                    onClick={() => {
                      setTitleDraft(task.title);
                      setEditingTitle(true);
                    }}
                  >
                    <span>{task.title}</span>
                    <Edit3 size={14} className="tb-detail-title-pencil" />
                  </button>
                )}

                <div className="tb-detail-prop-grid">
                  <div className="tb-detail-prop-row">
                    <span className="tb-detail-prop-label">状态</span>
                    <div
                      className="tb-pill-group"
                      role="group"
                      aria-label="任务状态"
                      data-testid="task-detail-status-group"
                    >
                      {STATUS_ORDER.map((st) => {
                        const active = task.status === st;
                        return (
                          <button
                            key={st}
                            type="button"
                            aria-pressed={active}
                            data-testid={`task-detail-status-${st}`}
                            className={`tb-status-choice status-${st}${active ? " is-active" : ""}`}
                            onClick={() => onUpdateTask({ status: st })}
                          >
                            {st === "done" && active ? <Check size={11.5} strokeWidth={2.75} /> : null}
                            <span>{STATUS_LABEL[st]}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="tb-detail-prop-row">
                    <span className="tb-detail-prop-label">优先级</span>
                    <div
                      className="tb-pill-group"
                      role="group"
                      aria-label="任务优先级"
                      data-testid="task-detail-priority-group"
                    >
                      {PRIORITY_LIST.map((pri) => {
                        const active = task.priority === pri;
                        return (
                          <button
                            key={pri}
                            type="button"
                            aria-pressed={active}
                            data-testid={`task-detail-priority-${pri}`}
                            className={`tb-pri-choice pri-${pri}${active ? " is-active" : ""}`}
                            onClick={() => onUpdateTask({ priority: pri })}
                          >
                            <span className="mono">{PRIORITY_META[pri].code}</span>
                            <span>{PRIORITY_META[pri].short}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="tb-detail-prop-row">
                    <span className="tb-detail-prop-label">执行方</span>
                    <div
                      className="tb-executor-seg"
                      role="group"
                      aria-label="任务执行方"
                      data-testid="task-detail-executor-group"
                    >
                      {(() => {
                        const effectiveExecutor = resolveTaskExecutor(task);
                        const handlePick = (nextExec: TaskExecutor) => {
                          if (onExecutorChange) onExecutorChange(nextExec);
                          else onUpdateTask({ executor: nextExec });
                        };
                        return (
                          <>
                            <button
                              type="button"
                              aria-pressed={effectiveExecutor === "human"}
                              data-testid="task-detail-executor-human"
                              className={`tb-executor-opt is-human${effectiveExecutor === "human" ? " is-active" : ""}`}
                              onClick={() => handlePick("human")}
                            >
                              <User size={11.5} />
                              <span>我来做</span>
                            </button>
                            <button
                              type="button"
                              aria-pressed={effectiveExecutor === "assistant"}
                              data-testid="task-detail-executor-assistant"
                              className={`tb-executor-opt is-assistant${effectiveExecutor === "assistant" ? " is-active" : ""}`}
                              onClick={() => handlePick("assistant")}
                            >
                              <Bot size={11.5} />
                              <span>助理自动做</span>
                            </button>
                          </>
                        );
                      })()}
                    </div>
                  </div>
                </div>
              </section>

              {/* Schedule & Quick Reschedule Section */}
              <section className="tb-detail-section">
                <div className="tb-detail-section-head">
                  <span className="tb-detail-section-title">
                    <Clock size={13} />
                    <strong>排期与自动唤醒</strong>
                  </span>
                  <div className="tb-detail-quick-dates" aria-label="快捷改期">
                    {quickTargets
                      .filter((t) => t.id !== "next-week")
                      .map((target) => (
                        <button
                          key={target.id}
                          type="button"
                          data-testid={`task-detail-quick-date-${target.id}`}
                          className={`tb-quick-date-chip${task.dateKey === target.dateKey ? " is-active" : ""}`}
                          onClick={() => onReschedule(target.dateKey, target.label)}
                        >
                          {target.shortLabel}
                        </button>
                      ))}
                  </div>
                </div>

                <div className="tb-detail-date-row">
                  <MiniDatePicker
                    value={task.dateKey}
                    todayKey={todayKey}
                    testId="task-detail-date-picker"
                    ariaLabel="排期日期"
                    onChange={(nextKey) =>
                      onReschedule(nextKey, nextKey === "backlog" ? "待排期" : nextKey.slice(5))
                    }
                  />
                </div>

                {scheduleBlock}
              </section>

              {/* Structured Goal Section */}
              <section className="tb-detail-section" data-testid="task-detail-goal-section">
                <div className="tb-detail-section-head">
                  <span className="tb-detail-section-title">
                    <Target size={13} />
                    <strong>完成目标</strong>
                  </span>
                  <div className="tb-detail-section-tools">
                    {activeDraft.values.goal.trim() ? (
                      <button
                        type="button"
                        className="tb-mini-tool-btn"
                        data-testid="task-detail-goal-copy"
                        onClick={() => void handleCopy("goal", activeDraft.values.goal, "完成目标")}
                      >
                        {copiedKey === "goal" ? <Check size={11.5} /> : <Copy size={11.5} />}
                        <span>{copiedKey === "goal" ? "已复制" : "复制"}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="tb-mini-tool-btn"
                      data-testid="task-detail-goal-edit-toggle"
                      onClick={() => setEditingGoal((v) => !v)}
                    >
                      {editingGoal ? <Eye size={11.5} /> : <Edit3 size={11.5} />}
                      <span>{editingGoal ? "预览" : "编辑"}</span>
                    </button>
                  </div>
                </div>

                {editingGoal ? (
                  <div className="tb-detail-edit-wrap">
                    <PocketTextarea
                      rows={2}
                      data-testid="task-detail-goal-input"
                      value={activeDraft.values.goal}
                      onChange={(e) => onFieldChange("goal", e.target.value)}
                      placeholder="明确这项任务做到什么程度算完成…"
                      autoFocus
                    />
                  </div>
                ) : activeDraft.values.goal.trim() ? (
                  <div
                    className="tb-goal-callout"
                    data-testid="task-detail-goal-rendered"
                    onClick={() => setEditingGoal(true)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") setEditingGoal(true);
                    }}
                  >
                    {activeDraft.values.goal}
                  </div>
                ) : (
                  <button
                    type="button"
                    className="tb-empty-field-btn"
                    onClick={() => setEditingGoal(true)}
                  >
                    点击补充完成目标与验收标准…
                  </button>
                )}
                {renderRemoteHint("goal")}
              </section>

              {/* Rich Notes Section (Markdown read mode + comfortable edit mode) */}
              <section className="tb-detail-section" data-testid="task-detail-notes-section">
                <div className="tb-detail-section-head">
                  <span className="tb-detail-section-title">
                    <FileText size={13} />
                    <strong>详细说明</strong>
                  </span>
                  <div className="tb-detail-section-tools">
                    {activeDraft.values.notes.trim() ? (
                      <button
                        type="button"
                        className="tb-mini-tool-btn"
                        data-testid="task-detail-notes-copy"
                        onClick={() => void handleCopy("notes", activeDraft.values.notes, "详细说明")}
                      >
                        {copiedKey === "notes" ? <Check size={11.5} /> : <Copy size={11.5} />}
                        <span>{copiedKey === "notes" ? "已复制" : "复制"}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="tb-mini-tool-btn"
                      data-testid="task-detail-notes-edit-toggle"
                      onClick={() => setEditingNotes((v) => !v)}
                    >
                      {editingNotes ? <Eye size={11.5} /> : <Edit3 size={11.5} />}
                      <span>{editingNotes ? "预览" : "编辑"}</span>
                    </button>
                  </div>
                </div>

                {editingNotes ? (
                  <div className="tb-detail-edit-wrap">
                    <PocketTextarea
                      rows={6}
                      data-testid="task-detail-notes-input"
                      value={activeDraft.values.notes}
                      onChange={(e) => onFieldChange("notes", e.target.value)}
                      placeholder="支持 Markdown 格式：补充背景、检查清单、约束条件或参考链接…"
                      autoFocus
                    />
                  </div>
                ) : activeDraft.values.notes.trim() ? (
                  <div
                    className="tb-notes-prose"
                    data-testid="task-detail-notes-rendered"
                  >
                    <RichMarkdown text={activeDraft.values.notes} variant="chat" />
                  </div>
                ) : (
                  <button
                    type="button"
                    className="tb-empty-field-btn"
                    onClick={() => setEditingNotes(true)}
                  >
                    点击编写任务说明或粘贴 Markdown 笔记…
                  </button>
                )}
                {renderRemoteHint("notes")}
              </section>

              <GovernanceAuditBadge
                itemId={task.id}
                summary={governanceSummary !== undefined ? governanceSummary : (fetchedGov?.taskId === task.id ? fetchedGov.summary : null)}
                busy={governanceBusy ?? govLoading}
                onRefresh={onRefreshGovernance ?? (governanceSummary === undefined && !isDemo ? () => void loadGovernanceSummary(task.id) : undefined)}
              />

              {/* AI Execution Trace & Timeline Card */}
              <section
                className="tb-trace-box"
                data-testid="task-cloud-trace"
                data-trace-sync-status={traceUi.status}
              >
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
                  {traceUi.status === "synced" && task.trace?.cloudSyncedAt ? (
                    <span className="tb-trace-sync faint mono">
                      <Clock size={11} />
                      <span>{formatTimestampShort(task.trace.cloudSyncedAt)}</span>
                    </span>
                  ) : !isDemo &&
                    (traceUi.status === "pending" ||
                      traceUi.status === "failed" ||
                      traceUi.status === "storage_failed") ? (
                    <button
                      type="button"
                      className="tb-trace-retry-link"
                      data-testid="task-trace-retry-btn"
                      disabled={syncBusy}
                      onClick={onManualSync}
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
                        onClick={() => onResolveConflict(activeConflictKey, "local")}
                      >
                        保留本机
                      </PocketButton>
                      <PocketButton
                        size="sm"
                        variant="primary"
                        data-testid="task-detail-conflict-remote"
                        onClick={() => onResolveConflict(activeConflictKey, "remote")}
                      >
                        采用云端
                      </PocketButton>
                    </div>
                  </div>
                ) : null}

                {task.trace?.sessionSnapshot || task.assigneeAgentKey ? (
                  <div className="tb-trace-session">
                    <VendorIcon
                      harness={liveAgent?.harness || task.trace?.sessionSnapshot?.harness || "agent"}
                      isShell={false}
                      size={15}
                    />
                    <div className="tb-trace-session-meta">
                      <strong className="truncate">
                        {task.trace?.sessionSnapshot?.title || task.assigneeLabel || task.assigneeAgentKey}
                      </strong>
                      <small className="mono truncate">
                        {liveAgent ? "会话在线" : traceUi.archivedSessionNote}
                        {task.trace?.sessionSnapshot?.deviceName
                          ? ` · ${task.trace.sessionSnapshot.deviceName}`
                          : ""}
                      </small>
                    </div>
                    {liveAgent ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        onClick={() => onOpenAgentSession(liveAgent.key)}
                      >
                        <span>打开会话</span>
                        <ArrowUpRight size={12} />
                      </PocketButton>
                    ) : (
                      <PocketBadge tone="neutral">已归档</PocketBadge>
                    )}
                  </div>
                ) : null}

                {visibleCompletionReceipt ? (
                  <div className="tb-trace-result-block" data-testid="task-detail-completion-receipt">
                    <div className="tb-detail-section-head">
                      <span className="tb-trace-sub-label">完成回执</span>
                      <PocketBadge tone="mint">
                        {formatTimestampFull(visibleCompletionReceipt.completedAt)}
                      </PocketBadge>
                    </div>
                    <div className="tb-trace-result-card">
                      <small className="mono">
                        来源：
                        {[visibleCompletionReceipt.deviceName, visibleCompletionReceipt.sessionTitle]
                          .filter(Boolean)
                          .join(" / ") || "在线会话"}
                      </small>
                      <p style={{ margin: "4px 0 0", overflowWrap: "anywhere" }}>
                        {visibleCompletionReceipt.summary}
                      </p>
                    </div>
                  </div>
                ) : null}

                {/* AI Execution Result sub-card (suppressed when identical to rendered completion receipt) */}
                {editingResult ||
                !isRedundantCompletionReceiptText(activeDraft.values.executionResult, visibleCompletionReceipt) ? (
                <div className="tb-trace-result-block">
                  <div className="tb-detail-section-head">
                    <span className="tb-trace-sub-label">AI 执行结论</span>
                    <div className="tb-detail-section-tools">
                      {activeDraft.values.executionResult.trim() ? (
                        <button
                          type="button"
                          className="tb-mini-tool-btn"
                          onClick={() =>
                            void handleCopy("result", activeDraft.values.executionResult, "AI 执行结论")
                          }
                        >
                          {copiedKey === "result" ? <Check size={11.5} /> : <Copy size={11.5} />}
                          <span>{copiedKey === "result" ? "已复制" : "复制"}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="tb-mini-tool-btn"
                        data-testid="task-detail-result-edit-toggle"
                        onClick={() => setEditingResult((v) => !v)}
                      >
                        {editingResult ? <Eye size={11.5} /> : <Edit3 size={11.5} />}
                        <span>{editingResult ? "预览" : "编辑"}</span>
                      </button>
                    </div>
                  </div>

                  {editingResult ? (
                    <PocketTextarea
                      rows={3}
                      data-testid="task-detail-result-input"
                      value={activeDraft.values.executionResult}
                      onChange={(e) => onFieldChange("executionResult", e.target.value)}
                      placeholder="记录 AI 执行结果、产出结论或提交哈希（会话结束后仍保留）"
                      autoFocus
                    />
                  ) : activeDraft.values.executionResult.trim() ? (
                    <div className="tb-trace-result-card" data-testid="task-detail-result-rendered">
                      <RichMarkdown text={activeDraft.values.executionResult} variant="chat" />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="tb-empty-field-btn is-subtle"
                      onClick={() => setEditingResult(true)}
                    >
                      暂无执行结论，点击记录 AI 产出或验证结论…
                    </button>
                  )}
                  {renderRemoteHint("executionResult")}
                </div>
                ) : null}

                {/* Chronological Timeline */}
                {timelineEntries.length > 0 ? (
                  <div className="tb-trace-timeline-wrap" data-testid="task-detail-trace-timeline">
                    <div className="tb-detail-section-head">
                      <span className="tb-trace-sub-label">
                        执行时间线（{timelineEntries.length}）
                      </span>
                      {timelineEntries.length > DEFAULT_VISIBLE_TRACE_MESSAGES ? (
                        <button
                          type="button"
                          className="tb-trace-retry-link"
                          data-testid="task-trace-toggle-msgs"
                          onClick={() => setShowAllTimeline((v) => !v)}
                        >
                          {showAllTimeline
                            ? `仅看最近 ${DEFAULT_VISIBLE_TRACE_MESSAGES} 条`
                            : `查看全部 ${timelineEntries.length} 条`}
                        </button>
                      ) : null}
                    </div>

                    <ol className="tb-timeline-list">
                      {visibleTimeline.map((entry) => (
                        <li key={entry.id} className={`tb-timeline-item kind-${entry.kind}`}>
                          <span className="tb-timeline-dot" aria-hidden="true" />
                          <div className="tb-timeline-card">
                            <div className="tb-timeline-meta">
                              <span className={`tb-timeline-role kind-${entry.kind}`}>
                                {entry.roleLabel}
                              </span>
                              <span className="tb-timeline-ts mono">
                                {formatTimestampShort(entry.ts)}
                              </span>
                            </div>
                            <div className="tb-timeline-body">{entry.text}</div>
                          </div>
                        </li>
                      ))}
                    </ol>
                  </div>
                ) : null}

                {/* Dispatch via HRP */}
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
              </section>

              {/* Metadata Footer */}
              <footer className="tb-detail-meta-footer" data-testid="task-detail-meta-footer">
                <span className="mono">创建于 {formatTimestampFull(task.createdAt)}</span>
                <span className="tb-meta-sep" aria-hidden="true">·</span>
                <span className="mono">更新于 {formatTimestampFull(task.updatedAt)}</span>
                <button
                  type="button"
                  className="tb-meta-id-btn mono"
                  data-testid="task-detail-copy-id"
                  title="点击复制完整任务 ID"
                  onClick={() => void handleCopy("id", task.id, "任务 ID")}
                >
                  <Hash size={10.5} />
                  <span>{task.id}</span>
                  {copiedKey === "id" ? <Check size={10.5} /> : <Copy size={10.5} />}
                </button>
              </footer>
            </div>

            {/* Sticky Bottom Action Bar */}
            <div className="tb-drawer-footer">
              <PocketButton
                size="sm"
                variant="danger"
                data-testid="task-detail-delete-btn"
                onClick={() => setDeleteConfirmOpen(true)}
              >
                <Trash2 size={12.5} />
                <span>删除</span>
              </PocketButton>

              <div className="tb-drawer-footer-right">
                <PocketButton
                  size="sm"
                  variant="ghost"
                  data-testid="task-detail-toggle-complete-btn"
                  onClick={() => onUpdateTask({ status: TOGGLE_DONE_STATUS[task.status] })}
                >
                  <CheckCircle2 size={12.5} />
                  <span>{task.status === "done" ? "重新打开" : "标记完成"}</span>
                </PocketButton>

                {concurrentFields.length > 0 ? (
                  <PocketButton
                    size="sm"
                    variant="danger"
                    data-testid="task-detail-force-save"
                    onClick={() => handleSaveAndExitEdit(true)}
                  >
                    仍覆盖保存
                  </PocketButton>
                ) : hasDirtyText ? (
                  <PocketButton
                    size="sm"
                    variant="primary"
                    data-testid="task-detail-save-btn"
                    onClick={() => handleSaveAndExitEdit(false)}
                  >
                    保存更改
                  </PocketButton>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </PocketModal>

      {/* Safe Delete Confirmation PocketModal (never window.confirm) */}
      <PocketModal
        open={deleteConfirmOpen && task !== null}
        onOpenChange={setDeleteConfirmOpen}
        title="确认删除任务"
        subtitle="删除后将同步移除该任务卡片及关联排期记录，此操作不可撤销。"
        width={420}
        className="tb-confirm-dialog"
        overlayClassName="tb-confirm-overlay"
      >
        <div className="tb-confirm-body" data-testid="task-delete-confirm-modal">
          {task ? (
            <div className="tb-confirm-preview">
              <strong>{task.title}</strong>
              <span className="mono faint">
                {task.dateKey === "backlog" ? "待排期" : task.dateKey}
                {task.scheduledTime ? ` · ${task.scheduledTime}` : ""}
              </span>
            </div>
          ) : null}
          <div className="tb-confirm-actions">
            <PocketButton size="sm" variant="ghost" onClick={() => setDeleteConfirmOpen(false)}>
              取消
            </PocketButton>
            <PocketButton
              size="sm"
              variant="danger"
              data-testid="task-delete-confirm-submit"
              onClick={() => {
                if (!task) return;
                setDeleteConfirmOpen(false);
                onDeleteTask(task.id);
              }}
            >
              <Trash2 size={12.5} />
              <span>确认删除</span>
            </PocketButton>
          </div>
        </div>
      </PocketModal>

      {/* Unsaved Edits Protection PocketModal */}
      <PocketModal
        open={unsavedConfirmOpen && task !== null}
        onOpenChange={setUnsavedConfirmOpen}
        title="有未保存的编辑内容"
        subtitle="是否先保存对完成目标、详细说明或执行结论的修改？"
        width={420}
        className="tb-confirm-dialog"
        overlayClassName="tb-confirm-overlay"
      >
        <div className="tb-confirm-body" data-testid="task-unsaved-confirm-modal">
          <div className="tb-confirm-actions">
            <PocketButton
              size="sm"
              variant="ghost"
              onClick={() => {
                setUnsavedConfirmOpen(false);
                onDiscardDraft();
                onClose();
              }}
            >
              放弃修改
            </PocketButton>
            <PocketButton
              size="sm"
              variant="soft"
              onClick={() => setUnsavedConfirmOpen(false)}
            >
              继续编辑
            </PocketButton>
            <PocketButton
              size="sm"
              variant="primary"
              onClick={() => {
                setUnsavedConfirmOpen(false);
                const ok = onSaveEdits(false);
                if (ok) onClose();
              }}
            >
              保存并关闭
            </PocketButton>
          </div>
        </div>
      </PocketModal>
    </>
  );
});
