import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, GitBranch, History, Info, RotateCcw, Search, Terminal, Undo2 } from "lucide-react";
import {
  buildRewindReplayPrompt,
  extractRewindTurns,
  getRewindCapabilityInfo,
  type Agent,
  type ConvEvent,
  type RewindMode,
  type RewindTurnSummary,
} from "@herdr-pocket/protocol";
import { rpcCall } from "../lib/relay";
import { PocketBadge, PocketButton, PocketCheckbox, PocketInput, PocketModal, useToast } from "./PocketUI";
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
  turns: RewindTurnOption[];
  initialEventId?: string | null;
  initialQuery?: string;
  isTurnBusy: boolean;
  onRewindComplete: (result: {
    mode: RewindMode;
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
  initialQuery = "",
  isTurnBusy,
  onRewindComplete,
  onSwitchToTerminal,
}: RewindModalProps) {
  const toast = useToast();
  const capInfo = useMemo(() => getRewindCapabilityInfo(agent.harness), [agent.harness]);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [includePriorContext, setIncludePriorContext] = useState(false);
  const [submitting, setSubmitting] = useState<RewindMode | null>(null);

  const orderedTurns = useMemo(() => [...turns].reverse(), [turns]);
  const orderedTurnsRef = useRef(orderedTurns);
  orderedTurnsRef.current = orderedTurns;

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
    const latestList = orderedTurnsRef.current;
    if (initialEventId && latestList.some((t) => t.eventId === initialEventId)) {
      setSelectedEventId(initialEventId);
    } else {
      setSelectedEventId(latestList[0]?.eventId ?? null);
    }
    setSearchQuery(initialQuery);
    setIncludePriorContext(false);
    setSubmitting(null);
  }, [initialEventId, initialQuery, open]);

  const filteredTurns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return orderedTurns;
    return orderedTurns.filter(
      (t) => t.text.toLowerCase().includes(q) || `第 ${t.turnIndex} 轮`.includes(q) || `#${t.turnIndex}` === q,
    );
  }, [orderedTurns, searchQuery]);

  const selectedTurn = useMemo(
    () =>
      orderedTurns.find((t) => t.eventId === selectedEventId) ??
      filteredTurns[0] ??
      orderedTurns[0] ??
      null,
    [filteredTurns, orderedTurns, selectedEventId],
  );

  const selectedChronIndex = useMemo(
    () => (selectedTurn ? turns.findIndex((t) => t.eventId === selectedTurn.eventId) : -1),
    [selectedTurn, turns],
  );
  const stepsBack = useMemo(() => {
    if (selectedChronIndex < 0) return 1;
    return Math.max(1, Math.min(50, turns.length - selectedChronIndex));
  }, [selectedChronIndex, turns.length]);
  const priorTurnCount = Math.max(0, selectedChronIndex);

  const capabilityBadges = useMemo(() => {
    const tags: string[] = [];
    if (capInfo.supportsNativeTui) tags.push("原生 /rewind");
    if (capInfo.treeCommand) tags.push(`分支树 ${capInfo.treeCommand}`);
    if (capInfo.undoCommand) tags.push(capInfo.supportsUndoSteps ? "多步 /undo N" : "原生 /undo");
    if (capInfo.restoreCommand) tags.push(`文件检查点 ${capInfo.restoreCommand}`);
    tags.push(`重置 ${capInfo.resetCommand}`);
    return tags;
  }, [capInfo]);

  const runContextResetReplay = async () => {
    if (isTurnBusy || submitting) return;
    setSubmitting("context_reset_replay");
    const replayText = selectedTurn
      ? buildRewindReplayPrompt(turns, selectedTurn.eventId, includePriorContext && priorTurnCount > 0)
      : undefined;
    try {
      const res = await rpcCall(
        agent.deviceId,
        "session.rewind",
        {
          agent: agent.key,
          mode: "context_reset_replay",
          ...(selectedTurn ? { messageText: replayText ?? selectedTurn.text, targetEventId: selectedTurn.eventId } : {}),
        },
        15_000,
      );
      onOpenChange(false);
      onRewindComplete({
        mode: "context_reset_replay",
        restoredText: res.restoredText ?? replayText ?? selectedTurn?.text,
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
    if (isTurnBusy || submitting) return;
    setSubmitting(mode);
    try {
      const res = await rpcCall(
        agent.deviceId,
        "session.rewind",
        {
          agent: agent.key,
          mode,
          ...(selectedTurn ? { messageText: selectedTurn.text, targetEventId: selectedTurn.eventId } : {}),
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
        restoredText: mode === "native_undo" ? undefined : res.restoredText ?? selectedTurn?.text,
        command: res.command,
        boundaryTs: res.boundaryTs,
      });
      toast(`已执行 ${res.command ?? mode}`);
    } catch (err) {
      toast((err as Error)?.message || "执行原生回退命令失败", true);
    } finally {
      setSubmitting(null);
    }
  };

  const hasNativeActions = Boolean(
    capInfo.supportsNativeTui || capInfo.treeCommand || capInfo.undoCommand || capInfo.restoreCommand,
  );

  return (
    <PocketModal
      open={open}
      onOpenChange={(next) => {
        if (!next && submitting === null) onOpenChange(false);
      }}
      title="回退对话检查点（Rewind）"
      subtitle="选择任意历史轮次，使用原生检查点/分支树/撤销，或安全重置上下文并带回输入框。"
      width={620}
    >
      <div className="rwm-root" data-testid="rewind-modal">
        <div className="rwm-notice" role="note">
          <Info size={14} className="rwm-notice-ic" />
          <div className="rwm-notice-copy">
            <strong>仅回退对话上下文，不自动撤销磁盘文件：</strong>
            「重置上下文」会执行 <span className="mono">{capInfo.resetCommand}</span> 并把选中消息放回输入框，已有草稿会一并保留。
            {capInfo.restoreCommand ? (
              <> 如需还原代码文件，可点下方 <span className="mono">{capInfo.restoreCommand}</span> 或使用右侧 Git 面板。</>
            ) : (
              <> 如需还原代码文件改动，请使用原生检查点或右侧 Git 面板。</>
            )}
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
            {capabilityBadges.map((tag, i) => (
              <PocketBadge key={tag} tone={i === 0 && hasNativeActions ? "pink" : "lav"}>
                {tag}
              </PocketBadge>
            ))}
          </div>
        </div>

        {orderedTurns.length > 5 ? (
          <div className="rwm-search">
            <Search size={13} className="rwm-search-ic" />
            <PocketInput
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={`搜索全部 ${orderedTurns.length} 条历史用户消息（支持关键字或 #轮次）`}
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
          ) : orderedTurns.length > 0 ? (
            <div className="rwm-empty">没有匹配「{searchQuery}」的历史消息，清空搜索可查看全部 {orderedTurns.length} 轮。</div>
          ) : (
            <div className="rwm-empty">当前对话尚无历史用户消息，仍可执行重置上下文（{capInfo.resetCommand}）。</div>
          )}
        </div>

        {priorTurnCount > 0 ? (
          <div className="rwm-prior-opt">
            <label className="row" style={{ gap: 8, cursor: "pointer", fontSize: "calc(12.5px * var(--ts, 1))" }}>
              <PocketCheckbox
                checked={includePriorContext}
                onCheckedChange={setIncludePriorContext}
                ariaLabel={`重置上下文时附带前 ${Math.min(6, priorTurnCount)} 轮简要背景摘要`}
              />
              <span>重置上下文时附带前 {Math.min(6, priorTurnCount)} 轮简要背景摘要（避免丢失前序意图）</span>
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
                <span>{submitting === "native_tui" ? "打开中…" : "原生 /rewind"}</span>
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
            {capInfo.undoCommand ? (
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
                <span>{submitting === "native_restore" ? "打开中…" : `文件回滚 ${capInfo.restoreCommand}`}</span>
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
            <PocketButton
              size="sm"
              variant="primary"
              disabled={isTurnBusy || submitting !== null}
              onClick={() => void runContextResetReplay()}
            >
              <RotateCcw size={13} />
              <span>
                {submitting === "context_reset_replay"
                  ? "正在重置…"
                  : selectedTurn
                    ? `重置（${capInfo.resetCommand}）并带回输入框`
                    : `重置上下文（${capInfo.resetCommand}）`}
              </span>
            </PocketButton>
          </div>
        </div>
      </div>
    </PocketModal>
  );
}
