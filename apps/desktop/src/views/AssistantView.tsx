import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  Bot,
  CalendarPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Flag,
  Hand,
  Mic,
  MicOff,
  Minimize2,
  Moon,
  PauseCircle,
  Phone,
  PhoneOff,
  Send,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import type { Agent, AssistantItem, Notice } from "@herdr-pocket/protocol";
import { EmptyState, PocketBadge, PocketButton, PocketCard, PocketIconButton, PocketModal, PocketSelect, fs, useToast } from "../components/PocketUI";
import { XiaoyangOrb, resolveCallMascotMood } from "../components/MascotAndVendor";
import {
  acquireAssistantWatch,
  assistantStore,
  clearAssistantThread,
  decideAssistantAction,
  deleteAssistantReminder,
  loadAssistant,
  sendToAssistant,
} from "../lib/assistant";
import {
  appendAgentDriverNotice,
  assistantDriverStore,
  clearAgentDriverThread,
  sendViaAgentDriver,
  setAssistantDriverAgent,
  setAssistantDriverMode,
} from "../lib/assistantDriver";
import {
  createTaskFromAssistant,
  parseAssistantQuickTaskCommand,
} from "../lib/taskBoardStore";
import { RichMarkdown } from "../lib/markdown";
import { dismissVoiceMessage, hangupVoiceCall, setVoiceMuted, startVoiceCall, voiceCallStore, type VoiceCallState } from "../lib/voiceCall";
import { useComposerInput } from "../lib/composerKeys";
import { isMockServer } from "../lib/mock";
import { liveStore, settingsStore } from "../lib/store";
import "../styles/assistant-call.css";

const SUGGESTIONS = ["谁在等我？", "大家都在忙什么？", "最近谁跑完了，结果怎么样？", "10 分钟后提醒我看一下进度"];

export type CallStateView = VoiceCallState & { startedAt?: number | null };

let fallbackCallStartedAt: number | null = null;

/** Resolve call answer timestamp from VoiceCallState (or track ready-state start locally across drawer toggles). */
export function resolveCallStartedAt(state: { status: VoiceCallState["status"]; startedAt?: number | null }, now = Date.now()): number | null {
  if (typeof state.startedAt === "number" && Number.isFinite(state.startedAt)) {
    fallbackCallStartedAt = state.startedAt;
    return state.startedAt;
  }
  if (state.status === "ready") {
    if (fallbackCallStartedAt === null) fallbackCallStartedAt = now;
    return fallbackCallStartedAt;
  }
  if (state.status === "idle") {
    fallbackCallStartedAt = null;
  }
  return null;
}

voiceCallStore.subscribe(() => {
  resolveCallStartedAt(voiceCallStore.get() as CallStateView);
});

/** Visual tone, pulse animation, and semantic icon for proactive wake/reminder notice pills. */
export function noticeBadgeVisual(n: Pick<Notice, "kind" | "verdict">): {
  tone: "pink" | "lav" | "mint" | "sky" | "blush" | "warn" | "neutral";
  pulse: boolean;
  icon: ReactElement;
} {
  const verdict = n.verdict ?? (n.kind === "blocked" ? "decide" : n.kind === "done" ? "ok" : undefined);
  switch (verdict) {
    case "ok":
      return { tone: "mint", pulse: false, icon: <CheckCircle2 size={12} /> };
    case "running":
      return { tone: "sky", pulse: true, icon: <Sparkles size={12} /> };
    case "progress":
      return { tone: "pink", pulse: false, icon: <Flag size={12} /> };
    case "decide":
      return { tone: "warn", pulse: false, icon: <Hand size={12} /> };
    case "paused":
      return { tone: "lav", pulse: false, icon: <Moon size={12} /> };
    case "stopped":
      return { tone: "neutral", pulse: false, icon: <PauseCircle size={12} /> };
    case "failed":
      return { tone: "blush", pulse: false, icon: <AlertTriangle size={12} /> };
    default:
      return { tone: "lav", pulse: false, icon: <Bell size={12} /> };
  }
}

/** Format elapsed call time as mm:ss once the call is active. */
export function formatCallDuration(startedAt: number | null | undefined, now = Date.now()): string {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return "";
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const mins = String(Math.floor(totalSeconds / 60)).padStart(2, "0");
  const secs = String(totalSeconds % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

export function formatCallMiniSub(state: Pick<CallStateView, "status" | "muted">, duration: string): string {
  if (state.status === "connecting") return "正在接通…";
  const label = state.muted ? "已静音" : "点此回到通话";
  return duration ? `${duration} · ${label}` : label;
}

export function formatCallOverlayStatus(state: Pick<VoiceCallState, "status" | "task" | "assistant" | "muted">): string {
  if (state.status === "connecting") return "正在接通小羊…";
  const task = state.task?.trim();
  if (task) return `正在处理：${task}`;
  if (state.assistant === "speaking") return "小羊正在说…";
  if (state.assistant === "thinking") return "小羊在想…";
  if (state.muted) return "麦克风已静音";
  return "我在听，直接说话就行";
}

function useCallClock(status: VoiceCallState["status"], startedAtRaw: number | null | undefined, enabled = true): string {
  const startedAt = enabled ? resolveCallStartedAt({ status, startedAt: startedAtRaw }) : null;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled || startedAt === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled, startedAt]);

  return enabled ? formatCallDuration(startedAt, now) : "";
}

function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function AssistantView({
  onOpenAgent,
  initialCallExpanded = true,
  fullStage = false,
}: {
  onOpenAgent: (key: string) => void;
  initialCallExpanded?: boolean;
  fullStage?: boolean;
}) {
  const toast = useToast();
  const items = assistantStore.use((s) => s.items);
  const busy = assistantStore.use((s) => s.busy);
  const busyLabel = assistantStore.use((s) => s.busyLabel);
  const ready = assistantStore.use((s) => s.ready);
  const voice = assistantStore.use((s) => s.voice);
  const loaded = assistantStore.use((s) => s.loaded);
  const reminders = assistantStore.use((s) => s.reminders);
  const link = liveStore.use((s) => s.link);
  const agentsMap = liveStore.use((s) => s.agents);
  const devicesMap = liveStore.use((s) => s.devices);
  const server = settingsStore.use((s) => s.server);
  const callStatus = voiceCallStore.use((s) => s.status);
  const callMuted = voiceCallStore.use((s) => s.muted);
  const callStartedAt = voiceCallStore.use((s) => (s as CallStateView).startedAt ?? null);
  const driverMode = assistantDriverStore.use((s) => s.mode);
  const driverAgentKey = assistantDriverStore.use((s) => s.agentKey);
  const driverMessages = assistantDriverStore.use((s) => s.messages);
  const driverBusy = assistantDriverStore.use((s) => s.busy);

  const onlineAgents = useMemo<Agent[]>(() => {
    const out: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (!a.isShell && !a.exitedToShell && devicesMap[a.deviceId]?.online !== false) {
          out.push(a);
        }
      }
    }
    return out;
  }, [agentsMap, devicesMap]);

  const effectiveDriverAgent = useMemo(
    () => onlineAgents.find((a) => a.key === driverAgentKey) ?? onlineAgents[0] ?? null,
    [driverAgentKey, onlineAgents],
  );

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showReminders, setShowReminders] = useState(false);
  const [callExpanded, setCallExpanded] = useState(initialCallExpanded);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => acquireAssistantWatch(), []);

  useEffect(() => {
    if (link === "online" || isMockServer(server)) {
      const controller = new AbortController();
      void loadAssistant({ signal: controller.signal });
      return () => controller.abort();
    }
  }, [link, server]);

  const displayedItems = useMemo<AssistantItem[]>(() => {
    if (driverMode !== "agent") return items;
    const mapped: AssistantItem[] = driverMessages.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      ts: m.ts,
      ...(m.steps ? { steps: m.steps } : {}),
      ...(m.error ? { error: true } : {}),
    }));
    return [...items, ...mapped].sort((a, b) => a.ts - b.ts);
  }, [driverMessages, driverMode, items]);

  const effectiveBusy = busy || (driverMode === "agent" && driverBusy);

  useEffect(() => {
    const el = listRef.current;
    // An empty thread shows the mascot from the top; pinning it to the bottom cut its head off.
    if (el) el.scrollTop = displayedItems.length || effectiveBusy ? el.scrollHeight : 0;
  }, [displayedItems.length, effectiveBusy]);

  const inCall = callStatus === "connecting" || callStatus === "ready";
  const callDuration = useCallClock(callStatus, callStartedAt, inCall);
  const sendLockRef = useRef(false);
  const lastSendRef = useRef<{ text: string; at: number } | null>(null);
  const clearComposerRef = useRef<() => void>(() => {});

  const send = async (raw: string) => {
    const t = raw.trim();
    const now = Date.now();
    if (!t || sendLockRef.current) return;
    if (lastSendRef.current && lastSendRef.current.text === t && now - lastSendRef.current.at < 500) return;
    sendLockRef.current = true;
    lastSendRef.current = { text: t, at: now };
    setSending(true);
    try {
      // Instant task capture directly from Xiaoyang chat (`/task ...` or natural Chinese)
      const parsedTask = parseAssistantQuickTaskCommand(t);
      if (parsedTask) {
        const created = createTaskFromAssistant(parsedTask.title, {
          dateKey: parsedTask.dateKey,
          priority: parsedTask.priority,
          ...(driverMode === "agent" && effectiveDriverAgent
            ? {
                assigneeAgentKey: effectiveDriverAgent.key,
                assigneeLabel: effectiveDriverAgent.title || effectiveDriverAgent.localId,
              }
            : {}),
        });
        toast(`已放进日历看板：${created.title}`);
        if (driverMode === "agent") {
          appendAgentDriverNotice(
            `好啦，已经帮你把「${created.title}」放到 ${created.dateKey.slice(5)} 的日历看板里了，随时可以去拖拽改期或通过 HRP 派发给对应 Agent。`,
            ["解析任务指令", `写入日历看板 · ${created.dateKey}`],
          );
          setText("");
          clearComposerRef.current();
          return;
        }
      }

      if (driverMode === "agent") {
        if (!effectiveDriverAgent) {
          toast("当前没有可绑定的在线 Agent，请先启动一个 Agent 或切回模型驱动", true);
          return;
        }
        await sendViaAgentDriver(t, effectiveDriverAgent);
      } else {
        await sendToAssistant(t);
      }
      setText("");
      clearComposerRef.current();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      sendLockRef.current = false;
      setSending(false);
    }
  };

  const composer = useComposerInput(text, () => void send(composer.readValue()), undefined, undefined, setText);
  clearComposerRef.current = composer.clearValue;

  const startCall = async () => {
    setCallExpanded(true);
    const err = await startVoiceCall();
    if (err) {
      toast(err, true);
      dismissVoiceMessage();
    }
  };

  const headerSub = effectiveBusy
    ? busyLabel || (driverMode === "agent" ? "Agent 驱动执行中…" : "正在查看并整理…")
    : driverMode === "agent"
      ? effectiveDriverAgent
        ? `Agent 驱动 · ${effectiveDriverAgent.title || effectiveDriverAgent.localId}`
        : "Agent 驱动 · 未绑定在线会话"
      : voice || isMockServer(server)
        ? "模型驱动 · 盯着所有电脑，文字与语音随时可用"
        : "模型驱动 · 盯着所有电脑";
  const showCallBtn = (voice || isMockServer(server)) && !inCall;
  const hasHeaderActions = reminders.length > 0 || showCallBtn || displayedItems.length > 0;

  return (
    <div className={`assistant-pane-root${fullStage ? " is-full-stage" : ""}`}>
      {/* Header */}
      <div className="assistant-pane-header">
        <div className="assistant-pane-meta">
          <div className="row" style={{ gap: 8, alignItems: "center" }}>
            <h2 className="cute-font assistant-pane-title">小羊</h2>
            <div className="asst-driver-seg" role="tablist" aria-label="小羊驱动方式" data-testid="assistant-driver-switcher">
              <button
                type="button"
                role="tab"
                aria-selected={driverMode === "model"}
                className={`asst-driver-pill${driverMode === "model" ? " is-active" : ""}`}
                data-testid="assistant-driver-model"
                onClick={() => setAssistantDriverMode("model")}
              >
                <Cpu size={11} />
                <span>模型驱动</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={driverMode === "agent"}
                className={`asst-driver-pill${driverMode === "agent" ? " is-active" : ""}`}
                data-testid="assistant-driver-agent"
                onClick={() => setAssistantDriverMode("agent", effectiveDriverAgent?.key ?? null)}
              >
                <Bot size={11} />
                <span>Agent 驱动</span>
              </button>
            </div>
          </div>
          <div className="faint assistant-pane-sub" title={headerSub}>
            {headerSub}
          </div>
        </div>
        {hasHeaderActions ? (
          <div className="assistant-pane-actions">
            {reminders.length > 0 ? (
              <PocketButton size="sm" variant="soft" onClick={() => setShowReminders(true)}>
                <Bell size={14} />
                <span>提醒 {reminders.length}</span>
              </PocketButton>
            ) : null}
            {showCallBtn ? (
              <PocketButton size="sm" variant="primary" onClick={() => void startCall()}>
                <Phone size={14} />
                <span>打电话</span>
              </PocketButton>
            ) : null}
            {items.length > 0 ? (
              <PocketIconButton tooltip="清空对话" size="sm" onClick={() => setConfirmClear(true)}>
                <Trash2 size={15} />
              </PocketIconButton>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Orca-style Agent Driver binding bar */}
      {driverMode === "agent" ? (
        <div className="asst-agent-bind-bar" data-testid="assistant-agent-bind-bar">
          <Bot size={13} />
          <span className="asst-bind-label">驱动会话</span>
          <div style={{ flex: 1, minWidth: 140 }}>
            <PocketSelect
              value={effectiveDriverAgent?.key ?? ""}
              onValueChange={(v) => setAssistantDriverAgent(v || null)}
              options={
                onlineAgents.length > 0
                  ? onlineAgents.map((a) => ({
                      value: a.key,
                      label: `${a.title || a.localId} (${a.harness || "agent"})`,
                    }))
                  : [{ value: "", label: "暂无在线 Agent" }]
              }
            />
          </div>
          {effectiveDriverAgent ? (
            <button
              type="button"
              className="asst-bind-jump"
              onClick={() => onOpenAgent(effectiveDriverAgent.key)}
            >
              <span>直达</span>
              <ArrowUpRight size={11} />
            </button>
          ) : null}
        </div>
      ) : null}

      {loaded && !ready && driverMode === "model" && !isMockServer(server) ? (
        <div className="assistant-pane-notice">
          <PocketCard soft>
            <div className="faint">服务器上还没配置助理用的文字模型，可以在「设置 → 小羊助理」里添加，或直接切到上方「Agent 驱动」用本地 Agent 驱动。</div>
          </PocketCard>
        </div>
      ) : null}

      {/* Thread */}
      <div ref={listRef} className="chat-scroll">
        {loaded && displayedItems.length === 0 && !effectiveBusy ? (
          <EmptyState
            mood="hello"
            title="我是小羊"
            body={`你所有电脑上的 agent 我都盯着。直接聊进度、让我帮你派活，或者输入「/task 某件事」直接记进日历看板${voice ? "；点电话按钮也能直接聊" : ""}。`}
            action={
              <div className="row wrap" style={{ justifyContent: "center", marginTop: 8 }}>
                {SUGGESTIONS.map((s) => (
                  <PocketButton key={s} size="sm" variant="ghost" onClick={() => void send(s)}>
                    {s}
                  </PocketButton>
                ))}
              </div>
            }
          />
        ) : (
          displayedItems.map((item) => (
            <AssistantBubble
              key={item.id}
              item={item}
              onOpenAgent={onOpenAgent}
              onSaveTask={(title, notes) => {
                createTaskFromAssistant(title, { notes });
                toast(`已收入今日日历看板：${title}`);
              }}
              onError={(m) => toast(m, true)}
            />
          ))
        )}
        {effectiveBusy ? (
          <div className="bubble-row assistant">
            <div className="bubble assistant row" style={{ gap: 8 }}>
              <span className="status-dot breathe" style={{ color: "var(--accent-text)" }} />
              <span className="muted">{busyLabel || "小羊正在查看并整理…"}</span>
            </div>
          </div>
        ) : null}
      </div>

      {/* Folded Call Bar */}
      {inCall && !callExpanded ? (
        <CallMiniBar
          duration={callDuration}
          onExpand={() => setCallExpanded(true)}
          onToggleMute={() => setVoiceMuted(!callMuted)}
          onHangup={() => hangupVoiceCall()}
        />
      ) : null}

      {/* Composer */}
      <div className="composer-card">
        <div className="composer-input-wrap">
          <textarea
            {...composer.textareaProps}
            placeholder="和小羊说点什么…"
          />
        </div>
        <div className="composer-foot">
          <div className="composer-tools">
            <button
              type="button"
              className="asst-quick-task-chip"
              data-testid="assistant-quick-task-btn"
              title="将当前草稿或 /task 模板快速记入日历任务看板"
              onClick={() => {
                const cur = composer.readValue().trim();
                if (cur) {
                  createTaskFromAssistant(cur.replace(/^\/task\s+/i, ""));
                  setText("");
                  clearComposerRef.current();
                  toast("已快速写入今日日历看板");
                } else {
                  setText("/task ");
                }
              }}
            >
              <CalendarPlus size={12.5} />
              <span>记入看板</span>
            </button>
          </div>
          <div className="composer-actions">
            {!composer.hasText && (voice || isMockServer(server)) && !inCall ? (
              <PocketIconButton active className="composer-send" tooltip="语音通话" onClick={() => void startCall()}>
                <Phone size={15} />
              </PocketIconButton>
            ) : (
              <PocketButton size="sm" className="composer-send" disabled={!composer.hasText || sending} aria-label="发送" onClick={() => void send(composer.readValue())}>
                <Send size={14} />
              </PocketButton>
            )}
          </div>
        </div>
      </div>

      {/* Scoped Call View */}
      {inCall && callExpanded ? (
        <CallOverlay onMinimize={() => setCallExpanded(false)} duration={callDuration} />
      ) : null}

      <PocketModal open={confirmClear} onOpenChange={setConfirmClear} title="开始新对话？" subtitle="聊天记录会清空，已设好的提醒不受影响。" width={380}>
        <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
          <PocketButton variant="ghost" onClick={() => setConfirmClear(false)}>取消</PocketButton>
          <PocketButton
            variant="danger"
            onClick={async () => {
              setConfirmClear(false);
              try {
                await clearAssistantThread();
                clearAgentDriverThread();
                toast("已开始新对话");
              } catch (e) {
                toast((e as Error).message, true);
              }
            }}
          >
            清空
          </PocketButton>
        </div>
      </PocketModal>

      <PocketModal open={showReminders} onOpenChange={setShowReminders} title="提醒事项" width={460}>
        <div className="stack">
          {reminders.length === 0 ? (
            <div className="muted">目前没有待触发的提醒。</div>
          ) : (
            reminders.map((r) => (
              <PocketCard key={r.id} soft>
                <div className="between">
                  <div className="grow">
                    <div style={{ fontWeight: 700 }}>{r.text}</div>
                    <div className="faint">{r.dueAt ? `预计 ${new Date(r.dueAt).toLocaleString("zh-CN")}` : "状态满足时提醒"}</div>
                  </div>
                  <PocketIconButton
                    size="sm"
                    tooltip="删除提醒"
                    onClick={() => void deleteAssistantReminder(r.id).catch((e) => toast((e as Error).message, true))}
                  >
                    <X size={14} />
                  </PocketIconButton>
                </div>
              </PocketCard>
            ))
          )}
        </div>
      </PocketModal>
    </div>
  );
}

function AssistantExecChain({ steps }: { steps: readonly string[] }) {
  const [open, setOpen] = useState(false);
  if (!steps.length) return null;
  const preview = steps.slice(0, 2).join(" · ");
  return (
    <div className={`asst-exec-chain${open ? " is-open" : ""}`} data-testid="assistant-exec-chain">
      <button
        type="button"
        className="asst-exec-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Wrench size={11.5} aria-hidden="true" />
        <span className="asst-exec-title">已执行 {steps.length} 步</span>
        <span className="asst-exec-preview truncate">{preview}</span>
        {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
      </button>
      {open ? (
        <div className="asst-exec-steps">
          {steps.map((s, i) => (
            <div key={i} className="asst-exec-step">
              <span className="asst-exec-dot" aria-hidden="true" />
              <span>{s}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AssistantBubble({
  item,
  onOpenAgent,
  onSaveTask,
  onError,
}: {
  item: AssistantItem;
  onOpenAgent: (key: string) => void;
  onSaveTask?: (title: string, notes?: string) => void;
  onError: (m: string) => void;
}) {
  const [working, setWorking] = useState<"confirm" | "cancel" | null>(null);

  if (item.action) {
    const a = item.action;
    const pending = a.state === "pending";
    const decide = async (d: "confirm" | "cancel") => {
      setWorking(d);
      try {
        await decideAssistantAction(a.id, d);
      } catch (e) {
        onError((e as Error).message);
      } finally {
        setWorking(null);
      }
    };
    return (
      <div className="bubble-row assistant is-card">
        <PocketCard soft>
          <div className="stack" style={{ gap: 8 }}>
            <div style={{ fontWeight: 700 }}>{a.summary}</div>
            {a.said ? <div className="faint">你的原话：{a.said}</div> : null}
            <div className="between wrap" style={{ gap: 6, minWidth: 0, maxWidth: "100%" }}>
              <PocketBadge
                tone={a.state === "done" ? "mint" : a.state === "failed" ? "blush" : "lav"}
                style={{
                  whiteSpace: "normal",
                  overflowWrap: "anywhere",
                  maxWidth: "100%",
                  height: "auto",
                  lineHeight: 1.45,
                  padding: "4px 9px",
                  borderRadius: 10,
                  textAlign: "left",
                }}
              >
                {a.result || (pending ? "等待确认" : a.state)}
              </PocketBadge>
              {pending ? (
                <div className="row" style={{ gap: 6 }}>
                  <PocketButton size="sm" variant="ghost" disabled={Boolean(working)} onClick={() => void decide("cancel")}>取消</PocketButton>
                  <PocketButton size="sm" variant="primary" disabled={Boolean(working)} onClick={() => void decide("confirm")}>
                    <Check size={13} />
                    <span>确认执行</span>
                  </PocketButton>
                </div>
              ) : null}
            </div>
            {a.agent ? (
              <button type="button" className="assistant-card-cta" onClick={() => onOpenAgent(a.agent!)}>
                <span>查看目标 Agent</span>
                <ChevronRight size={13} />
              </button>
            ) : null}
          </div>
        </PocketCard>
      </div>
    );
  }

  if (item.notice) {
    const n = item.notice;
    const vis = noticeBadgeVisual(n);
    return (
      <div className="bubble-row assistant is-card">
        <PocketCard soft>
          <div className="stack" style={{ gap: 6 }}>
            <div className="between" style={{ gap: 8, minWidth: 0 }}>
              <PocketBadge tone={vis.tone} pulse={vis.pulse} style={{ minWidth: 0, maxWidth: "100%", overflow: "hidden" }}>
                <span style={{ flexShrink: 0, display: "inline-flex" }}>{vis.icon}</span>
                <span className="truncate">{n.title}</span>
              </PocketBadge>
              <span className="faint num" style={{ flexShrink: 0 }}>{fmtClock(n.ts)}</span>
            </div>
            <div>{n.body}</div>
            {n.details ? <RichMarkdown text={n.details} /> : null}
            {n.agent ? (
              <button type="button" className="assistant-card-cta" onClick={() => onOpenAgent(n.agent!)}>
                打开相关 Agent →
              </button>
            ) : null}
          </div>
        </PocketCard>
      </div>
    );
  }

  const isUser = item.role === "user";
  const hasVisibleBody = Boolean(item.text?.trim()) || isUser || !item.steps?.length;
  return (
    <div className={`bubble-row ${isUser ? "user" : "assistant"}`}>
      {!isUser && item.steps?.length ? <AssistantExecChain steps={item.steps} /> : null}
      {hasVisibleBody ? (
        <div className={`bubble ${isUser ? "user" : "assistant"}${item.error ? " error" : ""}`}>
          {isUser ? <div style={{ whiteSpace: "pre-wrap" }}>{item.text}</div> : <RichMarkdown text={item.text || "…"} />}
        </div>
      ) : null}
      <div className="asst-msg-meta">
        <span className="faint num" style={{ fontSize: fs(11) }}>{fmtClock(item.ts)}</span>
        {!isUser && item.text && onSaveTask ? (
          <button
            type="button"
            className="asst-save-task-link"
            title="转存为日历看板任务"
            onClick={() => onSaveTask(item.text.split("\n")[0]!.slice(0, 64), item.text.slice(0, 200))}
          >
            <CalendarPlus size={11} />
            <span>存入看板</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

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
}: {
  onMinimize: () => void;
  callState?: CallStateView;
  duration?: string;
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
          onClick={() => setVoiceMuted(!s.muted)}
          tooltip={s.muted ? "取消静音" : "静音"}
        >
          {s.muted ? <MicOff size={18} /> : <Mic size={18} />}
        </PocketIconButton>
        <PocketButton className="call-overlay-hangup" variant="danger" size="lg" onClick={() => hangupVoiceCall()}>
          <PhoneOff size={17} />
          <span>挂断</span>
        </PocketButton>
      </div>
    </div>
  );
}
