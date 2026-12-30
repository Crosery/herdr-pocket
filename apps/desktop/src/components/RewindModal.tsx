import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, GitBranch, History, Info, RotateCcw, Search, Terminal, Undo2 } from "lucide-react";
import {
  buildRewindReplayPrompt,
  captureRewindTarget,
  createRewindGuard,
  type RewindTarget,
  extractRewindTurns,
  rewindSelection,
  rewindUndoBlocked,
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
  initialTarget?: RewindTarget | null;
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
  turns: liveTurns,
  initialEventId,
  initialTarget,
  initialQuery = "",
  isTurnBusy,
  onRewindComplete,
  onSwitchToTerminal,
}: RewindModalProps) {
  const toast = useToast();
  const capInfo = useMemo(() => getRewindCapabilityInfo(agent.harness, agyVersion), [agent.harness, agyVersion]);
  const [target, setTarget] = useState<RewindTarget | null>(null);
  const [guard] = useState(createRewindGuard);
  const turns = guard.turns(liveTurns);
  useEffect(() => () => guard.drop(), [guard]);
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
    setTarget(initialTarget ?? captureRewindTarget(agent, latestTurns.current, initialEventId, initialQuery));
    setSearchQuery(initialQuery);
    setIncludePriorContext(false);
    setSubmitting(null);
  }, [agent, initialEventId, initialQuery, initialTarget, open]);

  const visible = useMemo(() => rewindSelection(turns, searchQuery, target?.eventId ?? null), [turns, searchQuery, target]);
  const { visible: filteredTurns, selected: selectedTurn, priorCount: priorTurnCount, stepsBack, noMatch, reason, ownerChanged } =
    guard.review(open, target, agent, turns, visible);
  const canReset = isKnownAgentHarness(agent.harness) && !noMatch;
  const undoBlocked = rewindUndoBlocked(turns.length, priorTurnCount, capInfo.supportsUndoSteps);
  const choose = (eventId: string) => {
    if (guard.busy || ownerChanged) return;
    setTarget(captureRewindTarget(agent, turns, eventId));
    setIncludePriorContext(false);
  };
  const updateQuery = (query: string) => {
    if (guard.busy || ownerChanged) return;
    setSearchQuery(query);
    const next = rewindSelection(turns, query, target?.eventId ?? null).selected;
    if (!reason && next) choose(next.eventId);
  };

  const runContextResetReplay = async () => {
    if (!canReset || !selectedTurn || isTurnBusy || submitting || !guard.begin(target, turns)) return;
    setSubmitting("context_reset_replay");
    const localReplayText = buildRewindReplayPrompt(turns, selectedTurn.eventId, includePriorContext && priorTurnCount > 0);
    try {
      const res = await rpcCall(
        agent.deviceId,
        "session.rewind",
        {
          agent: agent.key,
          mode: "context_reset_replay",
          ...(agent.sessionKey ? { expectedSessionKey: agent.sessionKey } : {}),
          ...(typeof agent.programPid === "number" && agent.programPid > 0 ? { expectedProgramPid: agent.programPid } : {}),
          messageText: localReplayText, targetEventId: selectedTurn.eventId,
        },
        15_000,
      );
      if (!guard.accepts(target)) return;
      onOpenChange(false);
      onRewindComplete({
        mode: "context_reset_replay",
        restoredText: localReplayText,
        command: res.command ?? capInfo.resetCommand,
        boundaryTs: res.boundaryTs ?? Date.now(),
      });
      toast(`已重置上下文（${res.command ?? capInfo.resetCommand}），${includePriorContext && priorTurnCount > 0 ? "含前文摘要已" : "原消息已"}放回输入框`);
    } catch (err) {
      toast((err as Error)?.message || "回退会话失败", true);
    } finally {
      if (guard.finish(target)) setSubmitting(null);
    }
  };

  const runNativeMode = async (mode: "native_tui" | "native_tree" | "native_undo" | "native_restore") => {
    if (isTurnBusy || submitting || noMatch || (mode === "native_undo" && undoBlocked) || !guard.begin(target, turns)) return;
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
      if (!guard.accepts(target)) return;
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
      if (guard.finish(target)) setSubmitting(null);
    }
  };

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => {
        if (!next && !guard.busy) onOpenChange(false);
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

        {reason && <div role="alert" className="rwm-busy-warn"><AlertTriangle size={14} /><span>{reason}</span></div>}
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
              disabled={submitting !== null || ownerChanged}
              onChange={(e) => updateQuery(e.target.value)}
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
                  disabled={submitting !== null || ownerChanged}
                  onClick={() => choose(turn.eventId)}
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
                disabled={submitting !== null}
                onCheckedChange={(next) => { if (!guard.busy) setIncludePriorContext(next); }}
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
                disabled={isTurnBusy || submitting !== null || noMatch}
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
                disabled={isTurnBusy || submitting !== null || noMatch}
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
                disabled={isTurnBusy || submitting !== null || noMatch || Boolean(undoBlocked)}
                onClick={() => void runNativeMode("native_undo")}
              >
                <Undo2 size={13} />
                <span>
                  {undoBlocked ?? (submitting === "native_undo"
                    ? "撤销中…"
                    : capInfo.supportsUndoSteps && stepsBack > 1
                      ? `原生 /undo ${stepsBack}`
                      : `原生 ${capInfo.undoCommand}`)}
                </span>
              </PocketButton>
            ) : null}
            {capInfo.restoreCommand ? (
              <PocketButton
                size="sm"
                variant="soft"
                disabled={isTurnBusy || submitting !== null || noMatch}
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
              onClick={() => { if (!guard.busy) onOpenChange(false); }}
            >
              取消
            </PocketButton>
            {canReset && (
              <PocketButton size="sm" variant="soft" disabled={isTurnBusy || submitting !== null || noMatch} onClick={() => void runContextResetReplay()}>
                <RotateCcw size={13} />
                {submitting === "context_reset_replay" ? "正在重置…" : `重置对话 ${capInfo.resetCommand}`}
              </PocketButton>
            )}
            <PocketButton size="sm" variant="primary" disabled={!selectedTurn || submitting !== null} onClick={() => {
              if (!selectedTurn || !guard.ready(target)) return;
              onOpenChange(false);
              onRewindComplete({mode: "draft", restoredText: selectedTurn.text});
            }}>仅带回文字</PocketButton>
          </div>
        </div>
      </div>
    </PocketModal>
  );
}
