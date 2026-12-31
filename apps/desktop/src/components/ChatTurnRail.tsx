import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { activeTurnAt, MIN_TURNS_FOR_RAIL, tickRange } from "../lib/chatTurnGeometry";
import { peerLabel, resolvePeerAgent, TURN_DIFF_MINUS_SIGN, type Agent, type TurnDiffSummary } from "@herdr-pocket/protocol";
import type { ChatRow } from "../lib/chatFold";
import { peerPane } from "../lib/peerPane";
import type { SplitNode } from "../shell/splitTree";
import { computeDesktopTurnDiffMap, TurnDiffBadge, TurnDiffDrawer } from "./TurnDiffBadgeDrawer";

export type TurnRailAgentsInput = Record<string, Agent[]> | readonly Agent[];

export interface ExtractChatTurnRailOptions {
  /** Optional live agents map (`liveStore.agents`) or flat list used to resolve friendly HRP names. */
  agents?: TurnRailAgentsInput;
  /** Current agent key (`agent.key`) used as origin for peer resolution and split-pane direction hints. */
  origin?: string;
  /** Active split tree root (omit when zoomed or unsplit) to annotate relative pane direction. */
  splitRoot?: SplitNode;
}

export interface TurnRailItem {
  id: string;
  kind: "user" | "peer";
  /** 1-based ordinal within its own kind (human turns 1..userTotal; HRP collab items 1..peerTotal). */
  index: number;
  /** Explicit alias of `index` for independent human-turn / collab-item numbering. */
  turnNumber: number;
  /** Total items of the same kind (`userTotal` for human turns, `peerTotal` for HRP collab items). */
  totalInKind: number;
  /** Top-right counter text in the hover preview (e.g. `2/2 轮` or `协作 3/11`). */
  counterText: string;
  /** True when this peer row is an automatic `peer_reply` receipt rather than an initial dispatch. */
  isPeerReply?: boolean;
  label: string;
  preview: string;
  responsePreview: string;
  /** Zero-RPC per-turn code diff summary when this turn modified workspace files. */
  diffSummary?: TurnDiffSummary;
}

/** Character cap for the 2-line prompt heading inside the hover tooltip. */
const MAX_PROMPT_PREVIEW_CHARS = 96;
/** Character cap for the 3-line response excerpt inside the hover tooltip. */
const MAX_RESPONSE_PREVIEW_CHARS = 180;
/** Vertical offset from scroller top used to decide which turn is currently active. */
const VIEWPORT_ANCHOR_OFFSET_PX = 88;
/** Minimum clearance from the top/bottom edges of the rail band when clamping the tooltip. */
const PREVIEW_EDGE_PAD_PX = 36;
/** Threshold (px) below which scroll overflow edges are considered flush. */
const SCROLL_EDGE_EPSILON_PX = 2;
/** Target top padding (px) inside the chat scroll container when jumping to a turn. */
const JUMP_TOP_INSET_PX = 16;
/** Acceptable landing delta (px) before running a post-layout settle pass for content-visibility:auto. */
const JUMP_SETTLE_TOLERANCE_PX = 24;
/** Idle window (ms) after the last scroll event used as scrollend fallback before post-layout settle. */
const JUMP_SCROLL_IDLE_SETTLE_MS = 140;
/** Safety upper bound (ms) to release scroll-settle listeners if no scroll event fires. */
const JUMP_SCROLL_MAX_WAIT_MS = 750;
const ACTION_REQUIRED_PREFIX_RE = /^\s*action\s+required\s*[|｜:：]\s*/i;

function collapsePreview(raw: string, maxChars: number, fallback: string): string {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/(?:^|\n)\s*#{1,6}\s+/g, " ")
    .replace(/[>*_`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function stripTransientActionPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(ACTION_REQUIRED_PREFIX_RE, "").trim();
  return stripped || trimmed;
}

function normalizeAgentsMap(agents: TurnRailAgentsInput | undefined): Record<string, Agent[]> | undefined {
  if (!agents) return undefined;
  if (!Array.isArray(agents)) return agents as Record<string, Agent[]>;
  const byHost: Record<string, Agent[]> = {};
  for (const agent of agents) {
    const host = agent.deviceId || agent.key.split("/")[0] || "local";
    const list = byHost[host];
    if (list) list.push(agent);
    else byHost[host] = [agent];
  }
  return byHost;
}

function isPeerReplyRow(row: Extract<ChatRow, { kind: "peer" }>): boolean {
  if (row.peer.isReply) return true;
  if (typeof row.peer.id === "string" && row.peer.id.startsWith("peer_reply:")) return true;
  const lastMsgId = row.messages.at(-1)?.id;
  if (typeof lastMsgId === "string" && lastMsgId.startsWith("peer_reply:")) return true;
  if (typeof row.peer.channelLabel === "string" && row.peer.channelLabel.includes("回复")) return true;
  return false;
}

function resolvePeerTurnDisplay(
  row: Extract<ChatRow, { kind: "peer" }>,
  agentsMap: Record<string, Agent[]> | undefined,
  origin: string | undefined,
  splitRoot: SplitNode | undefined,
): { label: string; isPeerReply: boolean } {
  const isPeerReply = isPeerReplyRow(row);
  const sender = row.peer.sender;
  const target = agentsMap && sender ? resolvePeerAgent(sender, agentsMap, origin) : undefined;
  let displayName: string;
  if (agentsMap && sender) {
    const localId = sender.agent.split(":").at(-1)?.trim();
    const rawAlias = row.peer.alias?.trim();
    // Wire envelopes stamp `peer.alias` with the raw localId (e.g. `t5rw`); drop that bare ID when a
    // live target exists so `peerLabel` resolves to `target.name` / `target.title` instead of raw IDs.
    const peerForLabel =
      target && rawAlias && (rawAlias === localId || rawAlias === target.localId || rawAlias === sender.agent)
        ? { ...row.peer, alias: undefined }
        : row.peer;
    displayName = stripTransientActionPrefix(peerLabel(peerForLabel, agentsMap, origin)) || "协作消息";
  } else {
    displayName = stripTransientActionPrefix(row.peer.alias?.trim() || "") || "协作消息";
  }
  const resolvedSenderKey = target?.key ?? sender?.agent;
  const pane = splitRoot && origin && resolvedSenderKey ? peerPane(splitRoot, origin, resolvedSenderKey) : undefined;
  const paneSuffix = pane ? `（${pane.side}）` : "";
  const prefix = isPeerReply ? "HRP 回复" : "协作";
  return {
    label: `${prefix} · ${displayName}${paneSuffix}`,
    isPeerReply,
  };
}

function summarizeTurnResponse(rows: readonly ChatRow[], startIdx: number, stopAtPeer: boolean): string {
  const parts: string[] = [];
  let toolCount = 0;
  for (let i = startIdx; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "user") break;
    if (row.kind === "peer") {
      if (stopAtPeer) break;
      continue;
    }
    if (row.kind === "assistant" && row.text.trim()) {
      parts.push(row.text.trim());
    } else if (row.kind === "activity_group") {
      toolCount += row.tools.length;
    } else if (row.kind === "tool") {
      toolCount += 1;
    }
  }
  if (parts.length > 0) {
    return collapsePreview(parts.join(" "), MAX_RESPONSE_PREVIEW_CHARS, "");
  }
  if (toolCount > 0) {
    return `执行了 ${toolCount} 项工具步骤`;
  }
  return "";
}

export function extractChatTurnRailItems(
  rows: readonly ChatRow[],
  opts?: ExtractChatTurnRailOptions,
): TurnRailItem[] {
  let userTotal = 0;
  let peerTotal = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const kind = rows[i]!.kind;
    if (kind === "user") userTotal += 1;
    else if (kind === "peer") peerTotal += 1;
  }
  const agentsMap = normalizeAgentsMap(opts?.agents);
  const diffMap = computeDesktopTurnDiffMap(rows);
  const out: TurnRailItem[] = [];
  let userIdx = 0;
  let peerIdx = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "user") {
      userIdx += 1;
      const diffSummary = diffMap.get(row.id);
      out.push({
        id: row.id,
        kind: "user",
        index: userIdx,
        turnNumber: userIdx,
        totalInKind: userTotal,
        counterText: `${userIdx}/${userTotal} 轮`,
        label: `第 ${userIdx} 轮`,
        preview: collapsePreview(row.text || "", MAX_PROMPT_PREVIEW_CHARS, "空消息"),
        responsePreview: summarizeTurnResponse(rows, i + 1, false),
        ...(diffSummary ? { diffSummary } : {}),
      });
    } else if (row.kind === "peer") {
      peerIdx += 1;
      const latest = row.messages.at(-1)?.text ?? "";
      const { label, isPeerReply } = resolvePeerTurnDisplay(row, agentsMap, opts?.origin, opts?.splitRoot);
      const diffSummary = diffMap.get(row.id);
      out.push({
        id: row.id,
        kind: "peer",
        index: peerIdx,
        turnNumber: peerIdx,
        totalInKind: peerTotal,
        counterText: `协作 ${peerIdx}/${peerTotal}`,
        isPeerReply,
        label,
        preview: collapsePreview(latest, MAX_PROMPT_PREVIEW_CHARS, "协作消息"),
        responsePreview: summarizeTurnResponse(rows, i + 1, true),
        ...(diffSummary ? { diffSummary } : {}),
      });
    }
  }
  return out;
}

export interface ChatTurnRailProps {
  rows: readonly ChatRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Nearest turn in the omitted prefix and synchronous reveal for a ruler jump. */
  preceding?: string | null;
  onRevealTurn?: (id: string) => void;
  /** Called immediately before jumping so auto-stick-to-bottom releases cleanly. */
  onBeforeJump?: () => void;
  /** Optional live agents map/list used to resolve friendly HRP sender titles. */
  agents?: TurnRailAgentsInput;
  /** Current agent key (`agent.key`) used as origin for peer resolution and split direction hints. */
  origin?: string;
  /** Active tab split root (omit when zoomed/unsplit) to annotate left/right/top/bottom peer side. */
  splitRoot?: SplitNode;
  /** Optional handler to jump to a changed file from the turn diff drawer. */
  onOpenFile?: (path: string) => void;
}

/**
 * Right-edge clickable turn scrubber.
 * - Sits in a dedicated right gutter so ticks NEVER overlap chat prose (even in 3-pane splits).
 * - Every tick is an individual clickable <button> with right-anchored hairline growth.
 * - Hovering or keyboard-focusing a tick glides a single non-blocking (`pointer-events: none`)
 *   prompt + response preview card alongside the hovered mark.
 * - Long sessions scroll smoothly inside the rail track with gradient fade masks.
 */
export const ChatTurnRail = memo(function ChatTurnRail({
  rows,
  scrollRef,
  preceding,
  onRevealTurn,
  onBeforeJump,
  agents,
  origin,
  splitRoot,
  onOpenFile,
}: ChatTurnRailProps) {
  const turns = useMemo(
    () => extractChatTurnRailItems(rows, { agents, origin, splitRoot }),
    [agents, origin, rows, splitRoot],
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [drawerTurnId, setDrawerTurnId] = useState<string | null>(null);
  const [previewCenter, setPreviewCenter] = useState<number>(PREVIEW_EDGE_PAD_PX);
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);

  const navRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const tickRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pointerInsideRef = useRef(false);
  const jumpCancelRef = useRef<(() => void) | null>(null);

  const [viewport, setViewport] = useState({ step: 0, height: 0, top: 0 });
  const range = tickRange(turns.length, viewport.step, viewport.height, viewport.top);
  const syncRange = useCallback(() => {
    const track = trackRef.current;
    const step = track?.querySelector<HTMLButtonElement>(".chat-turn-tick")?.offsetHeight;
    if (!track || !step || !track.clientHeight) return;
    const height = track.clientHeight, top = track.scrollTop;
    setViewport(prev => prev.step === step && prev.height === height && prev.top === top
      ? prev : { step, height, top });
  }, []);
  useLayoutEffect(syncRange, [syncRange, turns.length]);


  const updateTrackFades = useCallback(() => {
    syncRange();
    const track = trackRef.current;
    if (!track) return;
    const maxScroll = track.scrollHeight - track.clientHeight;
    if (maxScroll <= SCROLL_EDGE_EPSILON_PX) {
      setFadeTop(false);
      setFadeBottom(false);
      return;
    }
    setFadeTop(track.scrollTop > SCROLL_EDGE_EPSILON_PX);
    setFadeBottom(track.scrollTop < maxScroll - SCROLL_EDGE_EPSILON_PX);
  }, [syncRange]);

  const syncPreviewPosition = useCallback((id: string) => {
    const nav = navRef.current;
    const tick = tickRefs.current.get(id);
    if (!nav || !tick) return;
    const navRect = nav.getBoundingClientRect();
    const tickRect = tick.getBoundingClientRect();
    const rawCenter = tickRect.top - navRect.top + tickRect.height / 2;
    const minCenter = PREVIEW_EDGE_PAD_PX;
    const maxCenter = Math.max(minCenter, navRect.height - PREVIEW_EDGE_PAD_PX);
    setPreviewCenter(Math.min(maxCenter, Math.max(minCenter, rawCenter)));
  }, []);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || turns.length < MIN_TURNS_FOR_RAIL) return;

    let rafId = 0;
    const syncActive = () => {
      rafId = 0;
      const topLine = scroller.getBoundingClientRect().top + VIEWPORT_ANCHOR_OFFSET_PX;
      const anchors = scroller.querySelectorAll<HTMLElement>("[data-turn-row-id]");
      const currentId = activeTurnAt(anchors, topLine, preceding ?? turns[0]?.id ?? null);
      setActiveId((prev) => (prev === currentId ? prev : currentId));
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(syncActive);
    };

    syncActive();
    scroller.addEventListener("scroll", scheduleSync, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleSync);
      ro.observe(scroller);
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener("scroll", scheduleSync);
      ro?.disconnect();
    };
  }, [turns, scrollRef, preceding]);

  useEffect(() => {
    updateTrackFades();
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    // Reading the track during observer delivery forces layout of the adjacent
    // lazy transcript too. Coalesce resize notifications outside that pass.
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateTrackFades();
      });
    });
    ro.observe(track);
    return () => {
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [turns.length, updateTrackFades]);

  useEffect(() => {
    if (!activeId || pointerInsideRef.current) return;
    const tick = tickRefs.current.get(activeId);
    const track = trackRef.current;
    if (!track) return;
    if (!tick && viewport.step) {
      const index = turns.findIndex(item => item.id === activeId);
      if (index < 0) return;
      // A large history jump can cross the entire mounted tick window.
      track.scrollTop = Math.max(0, index * viewport.step - track.clientHeight / 2);
      syncRange();
      return;
    }
    if (!tick) return;
    const trackRect = track.getBoundingClientRect();
    const tickRect = tick.getBoundingClientRect();
    if (tickRect.top < trackRect.top + 8) {
      track.scrollTop = Math.max(0, track.scrollTop - (trackRect.top + 8 - tickRect.top));
      updateTrackFades();
    } else if (tickRect.bottom > trackRect.bottom - 8) {
      track.scrollTop += tickRect.bottom - (trackRect.bottom - 8);
      updateTrackFades();
    }
  }, [activeId, turns, updateTrackFades, viewport.step, syncRange]);

  useEffect(() => {
    if (previewId && !turns.some((t) => t.id === previewId)) {
      setPreviewId(null);
    }
  }, [previewId, turns]);

  useEffect(() => () => {
    jumpCancelRef.current?.();
  }, []);

  const jumpToTurn = useCallback(
    (id: string) => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      const selector = `[data-turn-row-id="${CSS.escape(id)}"]`;
      const outside = !scroller.querySelector<HTMLElement>(selector);
      if (outside && !onRevealTurn) return;
      jumpCancelRef.current?.();
      onBeforeJump?.();
      if (outside) {
        onRevealTurn?.(id);
        if (!scroller.querySelector<HTMLElement>(selector)) return;
      }
      setActiveId(id);

      let canceled = false;
      let idleTimer: number | null = null;
      let maxTimer: number | null = null;
      const clearTimers = () => {
        if (idleTimer !== null) { window.clearTimeout(idleTimer); idleTimer = null; }
        if (maxTimer !== null) { window.clearTimeout(maxTimer); maxTimer = null; }
      };
      const cancel = () => {
        canceled = true;
        clearTimers();
        scroller.removeEventListener("scroll", onScrollProgress);
        scroller.removeEventListener("scrollend", onScrollSettled);
        scroller.removeEventListener("wheel", cancel);
        scroller.removeEventListener("pointerdown", cancel);
        scroller.removeEventListener("touchstart", cancel);
      };
      const scrollToExact = (behavior: ScrollBehavior) => {
        const target = scroller.querySelector<HTMLElement>(selector);
        if (!target) return;
        const scrollerRect = scroller.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const nextTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - JUMP_TOP_INSET_PX);
        scroller.scrollTo({ top: nextTop, behavior });
      };
      const onScrollSettled = () => {
        if (canceled) return;
        const target = scroller.querySelector<HTMLElement>(selector);
        if (target) {
          const delta = Math.abs(
            target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - JUMP_TOP_INSET_PX,
          );
          if (delta > JUMP_SETTLE_TOLERANCE_PX) {
            scrollToExact("auto");
          }
        }
        cancel();
      };
      const onScrollProgress = () => {
        if (canceled) return;
        if (idleTimer !== null) window.clearTimeout(idleTimer);
        idleTimer = window.setTimeout(onScrollSettled, JUMP_SCROLL_IDLE_SETTLE_MS);
      };
      jumpCancelRef.current = cancel;
      scroller.addEventListener("scroll", onScrollProgress, { passive: true });
      scroller.addEventListener("scrollend", onScrollSettled, { once: true });
      scroller.addEventListener("wheel", cancel, { passive: true, once: true });
      scroller.addEventListener("pointerdown", cancel, { passive: true, once: true });
      scroller.addEventListener("touchstart", cancel, { passive: true, once: true });

      scrollToExact(outside ? "instant" : "smooth");
      idleTimer = window.setTimeout(onScrollSettled, JUMP_SCROLL_IDLE_SETTLE_MS);
      maxTimer = window.setTimeout(onScrollSettled, JUMP_SCROLL_MAX_WAIT_MS);
    },
    [onBeforeJump, onRevealTurn, scrollRef],
  );

  const previewItem = useMemo(
    () => (previewId ? turns.find((t) => t.id === previewId) ?? null : null),
    [previewId, turns],
  );
  const railDiffTurn = useMemo(() => {
    const activeTurn = activeId ? turns.find((t) => t.id === activeId) : undefined;
    if (activeTurn?.diffSummary?.hasChanges) return activeTurn;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.diffSummary?.hasChanges) return turns[i]!;
    }
    return null;
  }, [activeId, turns]);
  const drawerTurn = useMemo(
    () => (drawerTurnId ? turns.find((t) => t.id === drawerTurnId) ?? null : null),
    [drawerTurnId, turns],
  );

  if (turns.length < MIN_TURNS_FOR_RAIL) return null;

  const previewStyle = {
    "--turn-preview-center": `${previewCenter}px`,
  } as CSSProperties;

  return (
    <nav
      ref={navRef}
      className={`chat-turn-rail${previewItem ? " is-open" : ""}`}
      aria-label="对话轮次导航"
      data-testid="chat-turn-rail"
      onPointerEnter={() => {
        pointerInsideRef.current = true;
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false;
        setPreviewId(null);
      }}
    >
      {railDiffTurn?.diffSummary ? (
        <TurnDiffBadge
          summary={railDiffTurn.diffSummary}
          className="turn-diff-rail-trigger"
          testId="chat-turn-rail-diff-badge"
          onClick={() => setDrawerTurnId(railDiffTurn.id)}
        />
      ) : null}
      <div
        ref={trackRef}
        className={`chat-turn-rail-track${fadeTop ? " fade-top" : ""}${fadeBottom ? " fade-bottom" : ""}`}
        onScroll={() => {
          updateTrackFades();
          if (previewId) syncPreviewPosition(previewId);
        }}
      >
        {range.start > 0 && <div aria-hidden="true" style={{ height: range.start * viewport.step }} />}
        {turns.slice(range.start, range.end).map((item) => {
          const isActive = activeId === item.id;
          const isPreview = previewId === item.id;
          return (
            <button
              key={item.id}
              ref={(el) => {
                if (el) tickRefs.current.set(item.id, el);
                else tickRefs.current.delete(item.id);
              }}
              type="button"
              className={`chat-turn-tick kind-${item.kind}${item.isPeerReply ? " is-reply" : ""}${isActive ? " is-active" : ""}${isPreview ? " is-preview" : ""}`}
              data-turn-kind={item.kind}
              data-turn-counter={item.counterText}
              aria-label={`跳转到${item.label}：${item.preview}`}
              aria-current={isActive ? "step" : undefined}
              onClick={() => jumpToTurn(item.id)}
              onMouseEnter={() => {
                setPreviewId(item.id);
                syncPreviewPosition(item.id);
              }}
              onFocus={() => {
                setPreviewId(item.id);
                syncPreviewPosition(item.id);
              }}
              onBlur={() => {
                setPreviewId((cur) => (cur === item.id ? null : cur));
              }}
            />
          );
        })}
        {range.end < turns.length && <div aria-hidden="true" style={{ height: (turns.length - range.end) * viewport.step }} />}
      </div>

      {previewItem ? (
        <div
          className="chat-turn-preview"
          role="tooltip"
          style={previewStyle}
          data-testid="chat-turn-preview"
        >
          <div className="chat-turn-preview-head">
            <span className="chat-turn-preview-meta">
              <span
                className={`chat-turn-dot kind-${previewItem.kind}${previewItem.isPeerReply ? " is-reply" : ""}`}
                aria-hidden="true"
              />
              <span className="truncate">{previewItem.label}</span>
            </span>
            <span className="chat-turn-preview-count mono num">
              {previewItem.counterText}
            </span>
          </div>
          <div className="chat-turn-preview-prompt">{previewItem.preview}</div>
          {previewItem.responsePreview ? (
            <div className="chat-turn-preview-resp">{previewItem.responsePreview}</div>
          ) : null}
          {previewItem.diffSummary?.hasChanges ? (
            <div className="turn-diff-preview-stat mono" data-testid="chat-turn-preview-diff">
              <span className="turn-diff-badge-add">+{previewItem.diffSummary.added}</span>
              {previewItem.diffSummary.deleted > 0 ? (
                <span className="turn-diff-badge-del">
                  {TURN_DIFF_MINUS_SIGN}
                  {previewItem.diffSummary.deleted}
                </span>
              ) : null}
              <span className="turn-diff-badge-files">· {previewItem.diffSummary.fileCount} 文件</span>
            </div>
          ) : null}
        </div>
      ) : null}
      <TurnDiffDrawer
        open={Boolean(drawerTurn?.diffSummary)}
        summary={drawerTurn?.diffSummary ?? null}
        turnLabel={drawerTurn?.label}
        onClose={() => setDrawerTurnId(null)}
        onOpenFile={onOpenFile}
      />
    </nav>
  );
});
