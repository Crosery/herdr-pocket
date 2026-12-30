import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, GitBranch, History, Info, RotateCcw, Search, Terminal, Undo2 } from "lucide-react";
import {
  buildRewindReplayPrompt,
  extractRewindTurns,
  rewindSelection,
  getRewindCapabilityInfo,
  isKnownAgentHarness,
  type Agent,
  type ConvEvent,
  type RewindMode,
  type RewindTurnSummary,
} from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { PocketButton, PocketCheckbox, PocketInput, PocketModal, useToast } from "./PocketUI";
import "../styles/rewind-modal.css";

export type RewindTurnOption = RewindTurnSummary;

/** Extracts rewindable user turns from a conversation event timeline (excluding synthetic & control-only slash blocks). */
export function extractRewindTurnsFromEvents(events: readonly ConvEvent[]): RewindTurnOption[] {
  return extractRewindTurns(events);
}

export interface RewindModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agent: Agent;
  agyVersion?: string;
  turns: RewindTurnOption[];
  initialEventId?: string | null;
  initialQuery?: string;
  isTurnBusy: boolean;
  onRewindComplete: (result: {
    mode: RewindMode | "draft";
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
  agyVersion,
  turns,
  initialEventId,
  initialQuery = "",
  isTurnBusy,
  onRewindComplete,
  onSwitchToTerminal,
}: RewindModalProps) {
  const toast = useToast();
  const capInfo = useMemo(() => getRewindCapabilityInfo(agent.harness, agyVersion), [agent.harness, agyVersion]);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [includePriorContext, setIncludePriorContext] = useState(false);
  const [submitting, setSubmitting] = useState<RewindMode | null>(null);

  const latestTurns = useRef(turns);
  latestTurns.current = turns;

  // One-shot initialization ONLY when transitioning closed -> open, so live background
  // conversation polling never resets user selection, search text, or in-flight state.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const latestList = latestTurns.current;
    if (initialEventId && latestList.some((t) => t.eventId === initialEventId)) {
      setSelectedEventId(initialEventId);
    } else {
      setSelectedEventId(latestList.at(-1)?.eventId ?? null);
    }
    setSearchQuery(initialQuery);
    setIncludePriorContext(false);
    setSubmitting(null);
  }, [initialEventId, initialQuery, open]);

  const { visible: filteredTurns, selected: selectedTurn, priorCount: priorTurnCount, stepsBack, noMatch } = useMemo(
    () => rewindSelection(turns, searchQuery, selectedEventId), [turns, searchQuery, selectedEventId],
  );
  const canReset = isKnownAgentHarness(agent.harness) && !noMatch;

  const runContextResetReplay = async () => {
    if (!canReset || isTurnBusy || submitting) return;
    setSubmitting("context_reset_replay");
    const replayText = selectedTurn
      ? buildRewindReplayPrompt(turns, selectedTurn.eventId, includePriorContext && priorTurnCount > 0)
      : undefined;
    const localReplayText = selectedTurn ? (replayText ?? selectedTurn.text) : undefined;
    try {
      const res = await rpcCall(
        agent.deviceId,
        "session.rewind",
        {
          agent: agent.key,
          mode: "context_reset_replay",
          ...(agent.sessionKey ? { expectedSessionKey: agent.sessionKey } : {}),
          ...(typeof agent.programPid === "number" && agent.programPid > 0 ? { expectedProgramPid: agent.programPid } : {}),
          ...(selectedTurn ? { messageText: localReplayText, targetEventId: selectedTurn.eventId } : {}),
        },
        15_000,
      );
      onOpenChange(false);
      onRewindComplete({
        mode: "context_reset_replay",
        restoredText: localReplayText ?? res.restoredText,
        command: res.command ?? capInfo.resetCommand,
        boundaryTs: res.boundaryTs ?? Date.now(),
      });
      toast(
        selectedTurn
          ? `已重置上下文（${res.command ?? capInfo.resetCommand}），${includePriorContext && priorTurnCount > 0 ? "含前文摘要已" : "原消息已"}放回输入框`
          : `已重置上下文（${res.command ?? capInfo.resetCommand}）`,
      );
    } catch (err) {
      toast((err as Error)?.message || "回退会话失败", true);
    } finally {
      setSubmitting(null);
    }
  };

  const runNativeMode = async (mode: "native_tui" | "native_tree" | "native_undo" | "native_restore") => {
    if (isTurnBusy || submitting || (mode === "native_undo" && noMatch)) return;
    setSubmitting(mode);
    try {
      const res = await rpcCall(
        agent.deviceId,
        "session.rewind",
        {
          agent: agent.key,
          mode,
          ...(agent.sessionKey ? { expectedSessionKey: agent.sessionKey } : {}),
          ...(typeof agent.programPid === "number" && agent.programPid > 0 ? { expectedProgramPid: agent.programPid } : {}),
          ...(mode === "native_tui" && agyVersion ? { agyVersion } : {}),
          ...(mode === "native_undo" && capInfo.supportsUndoSteps ? { undoSteps: stepsBack } : {}),
        },
        15_000,
      );
      onOpenChange(false);
      if (mode !== "native_undo" || res.panelState === "interactive_open") {
        onSwitchToTerminal?.();
      }
      onRewindComplete({
        mode,
        command: res.command,
        boundaryTs: res.boundaryTs,
      });
      toast(res.panelState === "interactive_open" ? "已打开终端选择器，请在终端确认" : `已发送 ${res.command ?? mode}，请查看终端`);
    } catch (err) {
      toast((err as Error)?.message || "执行原生回退命令失败", true);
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
      title="历史消息"
      subtitle={agent.harness}
      width={620}
    >
      <div className="rwm-root" data-testid="rewind-modal">
        <div className="rwm-notice" role="note">
          <Info size={14} className="rwm-notice-ic" />
          <div className="rwm-notice-copy">
            带回文字会保留草稿。{canReset && "重置会开启新对话，文件保持原样。"}
            {capInfo.restoreCommand ? "文件还原需在终端确认。" : "还原文件请使用 Git 或原生检查点。"}
          </div>
        </div>

        {isTurnBusy ? (
          <div className="rwm-busy-warn" role="alert">
            <AlertTriangle size={14} />
            <span>Agent 正在运行当前轮，请等待完成或先点击停止后再执行回退。</span>
          </div>
        ) : null}

        {turns.length > 5 || !!searchQuery ? (
          <div className="rwm-search">
            <Search size={13} className="rwm-search-ic" />
            <PocketInput
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`搜索全部 ${turns.length} 条历史用户消息（支持关键字或 #轮次）`}
            />
          </div>
        ) : null}

        <div className="rwm-list" role="listbox" aria-label="历史用户消息">
          {filteredTurns.length > 0 ? (
            filteredTurns.map((turn) => {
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
          ) : turns.length > 0 ? (
            <div className="rwm-empty">没有匹配「{searchQuery}」的历史消息，清空搜索可查看全部 {turns.length} 轮。</div>
          ) : (
            <div className="rwm-empty">暂无历史消息</div>
          )}
        </div>

        {canReset && priorTurnCount > 0 ? (
          <div className="rwm-prior-opt">
            <label className="row" style={{ gap: 8, cursor: "pointer", fontSize: "calc(12.5px * var(--ts, 1))" }}>
              <PocketCheckbox
                checked={includePriorContext}
                onCheckedChange={setIncludePriorContext}
                ariaLabel={`重置上下文时附带前 ${Math.min(6, priorTurnCount)} 轮简要背景摘要`}
              />
              <span>重置时附上前 {Math.min(6, priorTurnCount)} 轮摘要</span>
            </label>
          </div>
        ) : null}

        <div className="rwm-footer">
          <div className="rwm-native-group">
            {capInfo.supportsNativeTui ? (
              <PocketButton
                size="sm"
                variant="soft"
                disabled={isTurnBusy || submitting !== null}
                onClick={() => void runNativeMode("native_tui")}
              >
                <Terminal size={13} />
                <span>{submitting === "native_tui" ? "打开中…" : "打开 /rewind"}</span>
              </PocketButton>
            ) : null}
            {capInfo.treeCommand ? (
              <PocketButton
                size="sm"
                variant="soft"
                disabled={isTurnBusy || submitting !== null}
                onClick={() => void runNativeMode("native_tree")}
              >
                <GitBranch size={13} />
                <span>{submitting === "native_tree" ? "打开中…" : `分支树 ${capInfo.treeCommand}`}</span>
              </PocketButton>
            ) : null}
            {!noMatch && capInfo.undoCommand ? (
              <PocketButton
                size="sm"
                variant="soft"
                disabled={isTurnBusy || submitting !== null}
                onClick={() => void runNativeMode("native_undo")}
              >
                <Undo2 size={13} />
                <span>
                  {submitting === "native_undo"
                    ? "撤销中…"
                    : capInfo.supportsUndoSteps && stepsBack > 1
                      ? `原生 /undo ${stepsBack}`
                      : `原生 ${capInfo.undoCommand}`}
                </span>
              </PocketButton>
            ) : null}
            {capInfo.restoreCommand ? (
              <PocketButton
                size="sm"
                variant="soft"
                disabled={isTurnBusy || submitting !== null}
                onClick={() => void runNativeMode("native_restore")}
              >
                <History size={13} />
                <span>{submitting === "native_restore" ? "打开中…" : `文件检查点 ${capInfo.restoreCommand}`}</span>
              </PocketButton>
            ) : null}
          </div>

          <div className="rwm-footer-right">
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={submitting !== null}
              onClick={() => onOpenChange(false)}
            >
              取消
            </PocketButton>
            {canReset && (
              <PocketButton size="sm" variant="soft" disabled={isTurnBusy || submitting !== null} onClick={() => void runContextResetReplay()}>
                <RotateCcw size={13} />
                {submitting === "context_reset_replay" ? "正在重置…" : `重置对话 ${capInfo.resetCommand}`}
              </PocketButton>
            )}
            <PocketButton size="sm" variant="primary" disabled={!selectedTurn || submitting !== null} onClick={() => {
              if (!selectedTurn) return;
              onOpenChange(false);
              onRewindComplete({mode: "draft", restoredText: selectedTurn.text});
            }}>仅带回文字</PocketButton>
          </div>
        </div>
      </div>
    </PocketModal>
  );
}
