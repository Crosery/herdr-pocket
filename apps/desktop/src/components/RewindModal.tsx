import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, GitBranch, Info, RotateCcw, Terminal } from "lucide-react";
import { getRewindCapabilityInfo, type Agent, type ConvEvent } from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { PocketBadge, PocketButton, PocketModal, useToast } from "./PocketUI";
import "../styles/rewind-modal.css";

export interface RewindTurnOption {
  eventId: string;
  text: string;
  ts: number;
  turnIndex: number;
}

/** Extracts rewindable user turns from a conversation event timeline (excluding synthetic harness blocks). */
export function extractRewindTurnsFromEvents(events: readonly ConvEvent[]): RewindTurnOption[] {
  const out: RewindTurnOption[] = [];
  let turnIndex = 0;
  for (const ev of events) {
    if (ev.kind !== "user_message" || ev.synthetic) continue;
    const text = ev.text.trim();
    if (!text) continue;
    turnIndex += 1;
    out.push({
      eventId: ev.id,
      text,
      ts: ev.ts,
      turnIndex,
    });
  }
  return out;
}

export interface RewindModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent: Agent;
  turns: RewindTurnOption[];
  initialEventId?: string | null;
  isTurnBusy: boolean;
  onRewindComplete: (result: {
    mode: "native_tui" | "context_reset_replay";
    restoredText?: string;
    command?: string;
    boundaryTs?: number;
  }) => void;
  onSwitchToTerminal?: () => void;
}

function formatClock(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function RewindModal({
  open,
  onOpenChange,
  agent,
  turns,
  initialEventId,
  isTurnBusy,
  onRewindComplete,
  onSwitchToTerminal,
}: RewindModalProps) {
  const toast = useToast();
  const capInfo = useMemo(() => getRewindCapabilityInfo(agent.harness), [agent.harness]);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<"replay" | "native" | null>(null);

  const orderedTurns = useMemo(() => [...turns].reverse(), [turns]);

  useEffect(() => {
    if (!open) return;
    if (initialEventId && orderedTurns.some((t) => t.eventId === initialEventId)) {
      setSelectedEventId(initialEventId);
    } else {
      setSelectedEventId(orderedTurns[0]?.eventId ?? null);
    }
    setSubmitting(null);
  }, [initialEventId, open, orderedTurns]);

  const selectedTurn = useMemo(
    () => orderedTurns.find((t) => t.eventId === selectedEventId) ?? orderedTurns[0] ?? null,
    [orderedTurns, selectedEventId],
  );

  const capabilityLabel =
    capInfo.capability === "native_tui_rewind"
      ? "支持原生 /rewind 与重置重发"
      : capInfo.capability === "native_tree_branch"
        ? "支持 /tree 分支与重置重发"
        : `重置上下文（${capInfo.resetCommand}）并带回输入框`;

  const runContextResetReplay = async () => {
    if (isTurnBusy || submitting) return;
    setSubmitting("replay");
    try {
      const res = await rpcCall(
        agent.deviceId,
        "session.rewind",
        {
          agent: agent.key,
          mode: "context_reset_replay",
          ...(selectedTurn ? { messageText: selectedTurn.text, targetEventId: selectedTurn.eventId } : {}),
        },
        15_000,
      );
      onOpenChange(false);
      onRewindComplete({
        mode: "context_reset_replay",
        restoredText: res.restoredText ?? selectedTurn?.text,
        command: res.command ?? capInfo.resetCommand,
        boundaryTs: res.boundaryTs ?? Date.now(),
      });
      toast(
        selectedTurn
          ? `已重置上下文（${res.command ?? capInfo.resetCommand}），原消息已放回输入框`
          : `已重置上下文（${res.command ?? capInfo.resetCommand}）`,
      );
    } catch (err) {
      toast((err as Error)?.message || "回退会话失败", true);
    } finally {
      setSubmitting(null);
    }
  };

  const runNativeTuiRewind = async () => {
    if (isTurnBusy || submitting || !capInfo.supportsNativeTui) return;
    setSubmitting("native");
    try {
      const res = await rpcCall(
        agent.deviceId,
        "session.rewind",
        {
          agent: agent.key,
          mode: "native_tui",
          ...(selectedTurn ? { messageText: selectedTurn.text, targetEventId: selectedTurn.eventId } : {}),
        },
        15_000,
      );
      onOpenChange(false);
      onSwitchToTerminal?.();
      onRewindComplete({
        mode: "native_tui",
        restoredText: res.restoredText ?? selectedTurn?.text,
        command: res.command ?? "/rewind",
      });
      toast("已在终端打开原生 /rewind 检查点面板");
    } catch (err) {
      toast((err as Error)?.message || "打开原生 /rewind 失败", true);
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => {
        if (!next && submitting === null) onOpenChange(false);
      }}
      title="回退对话检查点（Rewind）"
      subtitle="选择一条历史消息，将它带回输入框修改后重新发送。"
      width={600}
    >
      <div className="rwm-root" data-testid="rewind-modal">
        <div className="rwm-notice" role="note">
          <Info size={14} className="rwm-notice-ic" />
          <div className="rwm-notice-copy">
            <strong>仅回退对话上下文，不自动撤销磁盘文件：</strong>
            本次操作会清空当前上下文（执行 <span className="mono">{capInfo.resetCommand}</span>）并将选中消息带回输入框，已有草稿会一并保留。如需还原代码文件改动，请在右侧 Git 面板中处理。
          </div>
        </div>

        {isTurnBusy ? (
          <div className="rwm-busy-warn" role="alert">
            <AlertTriangle size={14} />
            <span>Agent 正在运行当前轮，请等待完成或先点击停止后再执行回退。</span>
          </div>
        ) : null}

        <div className="rwm-cap-bar">
          <div className="rwm-cap-left">
            <PocketBadge tone="neutral" className="mono">
              {agent.harness}
            </PocketBadge>
            <PocketBadge tone={capInfo.supportsNativeTui ? "pink" : "lav"}>
              {capabilityLabel}
            </PocketBadge>
          </div>
          {capInfo.capability === "native_tree_branch" ? (
            <span className="rwm-cap-left">
              <GitBranch size={12} />
              <span>终端亦可使用 <span className="mono">/tree</span> 切换分支</span>
            </span>
          ) : null}
        </div>

        <div className="rwm-list" role="listbox" aria-label="最近的用户消息">
          {orderedTurns.length > 0 ? (
            orderedTurns.slice(0, 20).map((turn) => {
              const active = selectedTurn?.eventId === turn.eventId;
              return (
                <button
                  key={turn.eventId}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`rwm-turn${active ? " is-selected" : ""}`}
                  onClick={() => setSelectedEventId(turn.eventId)}
                >
                  <div className="rwm-turn-head">
                    <span className="rwm-turn-idx mono">第 {turn.turnIndex} 轮用户消息</span>
                    <span className="mono">{formatClock(turn.ts)}</span>
                  </div>
                  <div className="rwm-turn-text">{turn.text}</div>
                </button>
              );
            })
          ) : (
            <div className="rwm-empty">当前对话尚无历史用户消息，仍可执行重置上下文（{capInfo.resetCommand}）。</div>
          )}
        </div>

        <div className="rwm-footer">
          {capInfo.supportsNativeTui ? (
            <PocketButton
              size="sm"
              variant="soft"
              disabled={isTurnBusy || submitting !== null}
              onClick={() => void runNativeTuiRewind()}
            >
              <Terminal size={13} />
              <span>{submitting === "native" ? "正在打开…" : "在终端打开原生 /rewind"}</span>
            </PocketButton>
          ) : (
            <span />
          )}

          <div className="rwm-footer-right">
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={submitting !== null}
              onClick={() => onOpenChange(false)}
            >
              取消
            </PocketButton>
            <PocketButton
              size="sm"
              variant="primary"
              disabled={isTurnBusy || submitting !== null}
              onClick={() => void runContextResetReplay()}
            >
              <RotateCcw size={13} />
              <span>
                {submitting === "replay"
                  ? "正在回退…"
                  : selectedTurn
                    ? "重置上下文并带回输入框"
                    : `重置上下文（${capInfo.resetCommand}）`}
              </span>
            </PocketButton>
          </div>
        </div>
      </div>
    </PocketModal>
  );
}
