/**
 * Centered start composition (header + guidance footer) paired with the single mounted
 * composer entity in AssistantView. Covers all non-active stage states:
 * `connecting_empty`, `load_error_empty`, `no_model_empty`, and `ready_empty`.
 */
import { memo, useEffect, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  History,
  ListTodo,
  Mic,
  MicOff,
  Minimize2,
  PhoneOff,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import type { AssistantExecutionMode, Reminder } from "@herdr-pocket/protocol";
import { assistantActionError } from "../lib/assistant";
import { subscribeSecondTick } from "../lib/energyClock";
import {
  formatCallDuration,
  formatCallMiniSub,
  formatCallOverlayStatus,
  getAssistantReplyErrorRecoveryCopy,
  resolveCallStartedAt,
  resolveStartGuidance,
  type AssistantStageViewModel,
  type CallStateView,
  type StartNeedsYouHint,
  type StartSuggestionItem,
} from "../lib/assistantStageState";
import { voiceCallStore, type VoiceCallState } from "../lib/voiceCall";
import { PocketButton, PocketCard, PocketIconButton, PocketModal } from "./PocketUI";
import { VendorIcon, XiaoyangOrb, resolveCallMascotMood } from "./MascotAndVendor";

const SUGGESTION_ICONS: Record<StartSuggestionItem["id"], typeof ListTodo> = {
  todos: ListTodo,
  resume: History,
  files: FolderOpen,
};

export interface AssistantStartHeaderProps {
  stageState: AssistantStageViewModel;
  assistantName: string;
  isFullDotStage: boolean;
  retryingLoad?: boolean;
  welcomeMascotSlot?: ReactNode;
  onRetryLoad: () => void;
  onPickEngine: () => void;
  onOpenSettings: () => void;
  onOpenOnboarding?: () => void;
}

export const AssistantStartHeader = memo(function AssistantStartHeader({
  stageState,
  assistantName,
  isFullDotStage,
  retryingLoad = false,
  welcomeMascotSlot,
  onRetryLoad,
  onPickEngine,
  onOpenSettings,
  onOpenOnboarding,
}: AssistantStartHeaderProps) {
  const { kind, statusLine } = stageState;

  let title = isFullDotStage ? "今天想一起做什么？" : `认识一下你的${assistantName}`;
  let subtitle: string | null = "说说想做的事，或把文件拖到这里。";
  if (kind === "connecting_empty") {
    title = "可以先写下来";
    subtitle = statusLine || "正在连接中继，内容会先保留在输入框里。";
  } else if (kind === "load_error_empty") {
    title = "暂时没能读取对话";
    subtitle = statusLine
      ? assistantActionError(new Error(statusLine), "读取对话历史失败，请稍后重试。")
      : "读取对话历史失败，请稍后重试。";
  } else if (kind === "no_model_empty") {
    title = "先选一个可用能力";
    subtitle = statusLine || "还没有可用的回复模型，可选择已发现的能力或进入设置。";
  }

  return (
    <div
      className={`asst-dot-welcome asst-start-head is-state-${kind}`}
      data-testid="assistant-dot-welcome"
      data-stage-state={kind}
    >
      {welcomeMascotSlot ?? null}
      <h1 className="asst-dot-welcome-title asst-start-title">{title}</h1>
      {subtitle ? (
        <p
          className={`asst-dot-welcome-sub asst-start-sub${kind === "connecting_empty" ? " is-status" : ""}`}
          data-testid={kind === "connecting_empty" ? "assistant-stage-status-line" : undefined}
        >
          {kind === "load_error_empty" ? (
            <AlertCircle size={14} className="asst-start-inline-icon" aria-hidden="true" />
          ) : null}
          <span>{subtitle}</span>
        </p>
      ) : null}

      {kind === "load_error_empty" ? (
        <div className="asst-start-state-actions" data-testid="assistant-stage-error-actions">
          <PocketButton
            size="sm"
            variant="soft"
            disabled={retryingLoad}
            data-testid="assistant-stage-retry-btn"
            onClick={onRetryLoad}
          >
            <RefreshCw size={13} className={retryingLoad ? "pk-spin" : undefined} />
            <span>{retryingLoad ? "正在重试…" : "重新加载"}</span>
          </PocketButton>
        </div>
      ) : null}

      {kind === "no_model_empty" ? (
        <div className="asst-start-state-actions" data-testid="assistant-stage-no-model-actions">
          <PocketButton
            size="sm"
            variant="soft"
            data-testid="assistant-stage-pick-engine-btn"
            onClick={onPickEngine}
          >
            <SlidersHorizontal size={13} />
            <span>选择可用能力</span>
          </PocketButton>
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="assistant-stage-open-settings-btn"
            onClick={onOpenSettings}
          >
            <Settings size={13} />
            <span>进入设置</span>
          </PocketButton>
          {onOpenOnboarding ? (
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="welcome-open-onboarding-pill"
              onClick={onOpenOnboarding}
            >
              <span>使用引导</span>
            </PocketButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

export interface AssistantStartFooterProps {
  stageState: AssistantStageViewModel;
  hasPriorContext: boolean;
  needsYouItem: StartNeedsYouHint | null;
  readyLocalHarness?: { id: string; label: string } | null;
  showZeroStateHarnessHint: boolean;
  showOnboardingLink: boolean;
  onSelectSuggestion: (draft: string) => void;
  onOpenNeedsYou: (item: StartNeedsYouHint) => void;
  onPickEngine: () => void;
  onOpenOnboarding?: () => void;
}

export const AssistantStartFooter = memo(function AssistantStartFooter({
  stageState,
  hasPriorContext,
  needsYouItem,
  readyLocalHarness,
  showZeroStateHarnessHint,
  showOnboardingLink,
  onSelectSuggestion,
  onOpenNeedsYou,
  onPickEngine,
  onOpenOnboarding,
}: AssistantStartFooterProps) {
  const showGuidance = stageState.kind === "ready_empty" || stageState.kind === "connecting_empty";
  const guidance = showGuidance
    ? resolveStartGuidance({ hasPriorContext, needsYouItem })
    : null;

  return (
    <div className="asst-start-footer-zone" data-testid="assistant-start-footer">
      <div className="asst-start-footer-inner">
        {guidance?.kind === "needs_you" ? (
          <button
            type="button"
            className="asst-start-needs-row"
            data-testid="assistant-start-needs-you-row"
            onClick={() => onOpenNeedsYou(guidance.item)}
          >
            <span className="asst-start-needs-dot" aria-hidden="true" />
            <span className="asst-start-needs-source">{guidance.item.sourceLabel}</span>
            <span className="asst-start-needs-title truncate">{guidance.item.title}</span>
            <span className="asst-start-needs-cta">
              <span>{guidance.item.actionLabel}</span>
              <ChevronRight size={13} aria-hidden="true" />
            </span>
          </button>
        ) : guidance?.kind === "suggestions" ? (
          <div className="asst-start-suggestions" role="group" aria-label="快捷建议" data-testid="assistant-start-suggestions">
            {guidance.items.map((item) => {
              const Icon = SUGGESTION_ICONS[item.id];
              return (
                <button
                  key={item.id}
                  type="button"
                  className="asst-start-suggestion-btn"
                  data-testid={`assistant-start-suggestion-${item.id}`}
                  onClick={() => onSelectSuggestion(item.draft)}
                >
                  <Icon size={14} aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {stageState.kind === "ready_empty" && showZeroStateHarnessHint && readyLocalHarness ? (
          <div className="asst-start-quiet-entry" data-testid="assistant-zero-state-ready-banner">
            <VendorIcon harness={readyLocalHarness.id} isShell={false} size={13} />
            <span>已发现本机 {readyLocalHarness.label}（免填密钥）</span>
            <button
              type="button"
              className="asst-start-quiet-link"
              data-testid="zero-state-switch-engine-btn"
              onClick={onPickEngine}
            >
              <span>切换</span>
              <ChevronDown size={11} aria-hidden="true" />
            </button>
          </div>
        ) : stageState.kind === "ready_empty" && showOnboardingLink && onOpenOnboarding ? (
          <div className="asst-start-quiet-entry">
            <button
              type="button"
              className="asst-start-quiet-link"
              data-testid="welcome-open-onboarding-pill"
              onClick={onOpenOnboarding}
            >
              <span>选择首选智能体（免填密钥）</span>
              <ChevronRight size={12} aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
});

export function useCallClock(
  status: VoiceCallState["status"],
  startedAtRaw: number | null | undefined,
  enabled = true,
): string {
  const startedAt = enabled ? resolveCallStartedAt({ status, startedAt: startedAtRaw }) : null;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled || startedAt === null) return;
    setNow(Date.now());
    return subscribeSecondTick((ts) => setNow(ts));
  }, [enabled, startedAt]);

  return enabled ? formatCallDuration(startedAt, now) : "";
}

export const AssistantReplyErrorRecoveryBar = memo(function AssistantReplyErrorRecoveryBar({
  executionMode,
  onPrimary,
  onSecondary,
}: {
  executionMode?: AssistantExecutionMode;
  onPrimary: (isAcp: boolean) => void;
  onSecondary: (isAcp: boolean) => void;
}) {
  const recovery = getAssistantReplyErrorRecoveryCopy(executionMode);
  return (
    <div
      className="asst-error-recovery-bar"
      data-testid="assistant-reply-error-recovery"
      data-execution-mode={recovery.isAcp ? "acp" : "model"}
    >
      <span className="faint">{recovery.prompt}</span>
      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
        <PocketButton size="sm" variant="soft" onClick={() => onPrimary(recovery.isAcp)}>
          <Sparkles size={12} />
          <span>{recovery.primaryLabel}</span>
        </PocketButton>
        <PocketButton size="sm" variant="ghost" onClick={() => onSecondary(recovery.isAcp)}>
          <Settings size={12} />
          <span>{recovery.secondaryLabel}</span>
        </PocketButton>
      </div>
    </div>
  );
});

export const AssistantRemindersModal = memo(function AssistantRemindersModal({
  open,
  onOpenChange,
  reminders,
  onDeleteReminder,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reminders: readonly Reminder[];
  onDeleteReminder: (id: string) => void;
}) {
  return (
    <PocketModal open={open} onOpenChange={onOpenChange} title="提醒事项" width={460}>
      <div className="stack">
        {reminders.length === 0 ? (
          <div className="muted">目前没有待触发的提醒。</div>
        ) : (
          reminders.map((r) => (
            <PocketCard key={r.id} soft>
              <div className="between">
                <div className="grow">
                  <div style={{ fontWeight: 700 }}>{r.text}</div>
                  <div className="faint">
                    {r.dueAt ? `预计 ${new Date(r.dueAt).toLocaleString("zh-CN")}` : "状态满足时提醒"}
                  </div>
                </div>
                <PocketIconButton size="sm" tooltip="删除提醒" onClick={() => onDeleteReminder(r.id)}>
                  <X size={14} />
                </PocketIconButton>
              </div>
            </PocketCard>
          ))
        )}
      </div>
    </PocketModal>
  );
});

export function CallMiniBar({
  callState: propState,
  duration,
  onExpand,
  onToggleMute,
  onHangup,
}: {
  callState?: CallStateView;
  duration: string;
  onExpand: () => void;
  onToggleMute: () => void;
  onHangup: () => void;
}) {
  const storeStatus = voiceCallStore.use((s) => s.status);
  const storeMuted = voiceCallStore.use((s) => s.muted);
  const storeAssistant = voiceCallStore.use((s) => s.assistant);
  const storeTask = voiceCallStore.use((s) => s.task);
  const storeMicLevel = voiceCallStore.use((s) => s.micLevel);
  const storeOutLevel = voiceCallStore.use((s) => s.outLevel);

  const status = propState ? propState.status : storeStatus;
  const muted = propState ? propState.muted : storeMuted;
  const assistant = propState ? propState.assistant : storeAssistant;
  const task = propState ? propState.task : storeTask;
  const micLevel = propState ? propState.micLevel : storeMicLevel;
  const outLevel = propState ? propState.outLevel : storeOutLevel;

  const subText = formatCallMiniSub({ status, muted }, duration);
  const taskText = task?.trim() || "";
  const speaking = assistant === "speaking" || outLevel > 0.08;
  const listeningActive = !muted && micLevel > 0.08;
  const waveMode =
    status === "connecting"
      ? "connecting"
      : muted && !speaking
        ? "muted"
        : speaking
          ? "speaking"
          : status === "ready" && listeningActive
            ? "active"
            : "idle";
  const mood = resolveCallMascotMood({ status, assistant, muted });

  return (
    <div className="call-mini-bar" onClick={onExpand}>
      <div className="call-mini-head">
        <div className="call-mini-ident">
          <XiaoyangOrb mood={mood} size={32} />
          <div className="call-mini-meta">
            <div className="call-mini-title-row">
              <span className="call-mini-title">和小羊通话中</span>
              <span className={`call-mini-wave ${waveMode}`} aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </div>
            <div className="call-mini-sub num" title={subText}>
              {subText}
            </div>
          </div>
        </div>
        <div className="call-mini-actions" onClick={(e) => e.stopPropagation()}>
          <PocketIconButton
            size="sm"
            active={muted}
            onClick={onToggleMute}
            tooltip={muted ? "取消静音" : "静音"}
          >
            {muted ? <MicOff size={15} /> : <Mic size={15} />}
          </PocketIconButton>
          <PocketButton
            size="sm"
            variant="danger"
            className="call-mini-hangup"
            aria-label="挂断"
            title="挂断"
            onClick={onHangup}
          >
            <PhoneOff size={14} />
            <span className="call-mini-hangup-label">挂断</span>
          </PocketButton>
        </div>
      </div>
      {taskText ? (
        <div className="call-mini-task">
          <span className="status-dot breathe call-mini-task-dot" aria-hidden="true" />
          <span className="call-mini-task-text" title={task ?? taskText}>
            {taskText}
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function CallOverlay({
  onMinimize,
  callState: propState,
  duration: propDuration,
  onToggleMute,
  onHangup,
}: {
  onMinimize: () => void;
  callState?: CallStateView;
  duration?: string;
  onToggleMute?: (muted: boolean) => void;
  onHangup?: () => void;
}) {
  const storeState = voiceCallStore.use((v) => v) as CallStateView;
  const s = propState ?? storeState;
  const liveDuration = useCallClock(s.status, s.startedAt, propDuration === undefined);
  const duration = propDuration ?? liveDuration;
  const mood = resolveCallMascotMood(s);
  const statusText = formatCallOverlayStatus(s);
  const micPct = Math.max(0, Math.min(100, Math.round(s.micLevel * 100)));
  const outPct = Math.max(0, Math.min(100, Math.round(s.outLevel * 100)));

  return (
    <div className="call-overlay">
      <div className="between call-overlay-head">
        <PocketIconButton className="call-overlay-minimize" onClick={onMinimize} tooltip="收起继续看消息">
          <Minimize2 size={17} />
        </PocketIconButton>
        <div className="call-overlay-heading">
          <span className="call-overlay-title">和小羊通话</span>
          {s.status === "ready" && duration ? <span className="call-overlay-clock num">{duration}</span> : null}
        </div>
        <div className="call-overlay-head-spacer" aria-hidden="true" />
      </div>

      <div className="call-overlay-stage">
        <div className="call-overlay-orb">
          <XiaoyangOrb mood={mood} size={136} />
        </div>
        <div className="call-overlay-status-wrap">
          <h3 className="cute-font call-overlay-status" title={statusText}>
            {statusText}
          </h3>
          <div className="call-overlay-meters">
            <div className="call-overlay-meter">
              <span className="faint">麦克风</span>
              <div className="call-overlay-meter-track">
                <div className="call-overlay-meter-fill mic" style={{ width: `${micPct}%` }} />
              </div>
            </div>
            <div className="call-overlay-meter">
              <span className="faint">声音</span>
              <div className="call-overlay-meter-track">
                <div className="call-overlay-meter-fill out" style={{ width: `${outPct}%` }} />
              </div>
            </div>
          </div>
        </div>

        {s.lines.length > 0 ? (
          <div className="stack call-overlay-captions">
            {s.lines.slice(-6).map((l) => (
              <div
                key={l.id}
                className={`call-overlay-caption ${l.role === "user" ? "user" : "assistant"}${l.final ? "" : " interim"}`}
              >
                {l.text}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="row call-overlay-controls">
        <PocketIconButton
          className="call-overlay-mute"
          active={s.muted}
          onClick={() => onToggleMute?.(!s.muted)}
          tooltip={s.muted ? "取消静音" : "静音"}
        >
          {s.muted ? <MicOff size={18} /> : <Mic size={18} />}
        </PocketIconButton>
        <PocketButton className="call-overlay-hangup" variant="danger" size="lg" onClick={() => onHangup?.()}>
          <PhoneOff size={17} />
          <span>挂断</span>
        </PocketButton>
      </div>
    </div>
  );
}
