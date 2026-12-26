import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import type { ChatRow } from "../lib/chatFold";

export interface TurnRailItem {
  id: string;
  kind: "user" | "peer";
  index: number;
  label: string;
  preview: string;
  responsePreview: string;
}

/** Minimum number of user/peer turns before showing the edge scrubber rail. */
const MIN_TURNS_FOR_RAIL = 2;
/** Character cap for the single-line prompt heading inside the hover tooltip. */
const MAX_PROMPT_PREVIEW_CHARS = 72;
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

function summarizeTurnResponse(rows: readonly ChatRow[], startIdx: number): string {
  const parts: string[] = [];
  let toolCount = 0;
  for (let i = startIdx; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "user" || row.kind === "peer") break;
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

export function extractChatTurnRailItems(rows: readonly ChatRow[]): TurnRailItem[] {
  const out: TurnRailItem[] = [];
  let idx = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.kind === "user") {
      idx += 1;
      out.push({
        id: row.id,
        kind: "user",
        index: idx,
        label: `第 ${idx} 轮`,
        preview: collapsePreview(row.text || "", MAX_PROMPT_PREVIEW_CHARS, "空消息"),
        responsePreview: summarizeTurnResponse(rows, i + 1),
      });
    } else if (row.kind === "peer") {
      idx += 1;
      const latest = row.messages.at(-1)?.text ?? "";
      const alias = row.peer.alias?.trim() || "协作消息";
      out.push({
        id: row.id,
        kind: "peer",
        index: idx,
        label: `协作 · ${alias}`,
        preview: collapsePreview(latest, MAX_PROMPT_PREVIEW_CHARS, "协作消息"),
        responsePreview: summarizeTurnResponse(rows, i + 1),
      });
    }
  }
  return out;
}

export interface ChatTurnRailProps {
  rows: readonly ChatRow[];
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Called immediately before jumping so auto-stick-to-bottom releases cleanly. */
  onBeforeJump?: () => void;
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
  onBeforeJump,
}: ChatTurnRailProps) {
  const turns = useMemo(() => extractChatTurnRailItems(rows), [rows]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [previewCenter, setPreviewCenter] = useState<number>(PREVIEW_EDGE_PAD_PX);
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);

  const navRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const tickRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pointerInsideRef = useRef(false);
  const jumpCancelRef = useRef<(() => void) | null>(null);

  const updateTrackFades = useCallback(() => {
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
  }, []);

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
      let currentId = turns[0]?.id ?? null;
      for (const item of turns) {
        const node = scroller.querySelector<HTMLElement>(`[data-turn-row-id="${CSS.escape(item.id)}"]`);
        if (!node) continue;
        if (node.getBoundingClientRect().top <= topLine) {
          currentId = item.id;
        } else {
          break;
        }
      }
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
  }, [turns, scrollRef]);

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
    if (!tick || !track) return;
    const trackRect = track.getBoundingClientRect();
    const tickRect = tick.getBoundingClientRect();
    if (tickRect.top < trackRect.top + 8) {
      track.scrollTop = Math.max(0, track.scrollTop - (trackRect.top + 8 - tickRect.top));
      updateTrackFades();
    } else if (tickRect.bottom > trackRect.bottom - 8) {
      track.scrollTop += tickRect.bottom - (trackRect.bottom - 8);
      updateTrackFades();
    }
  }, [activeId, updateTrackFades]);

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
      const node = scroller.querySelector<HTMLElement>(selector);
      if (!node) return;

      jumpCancelRef.current?.();
      onBeforeJump?.();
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

      scrollToExact("smooth");
      idleTimer = window.setTimeout(onScrollSettled, JUMP_SCROLL_IDLE_SETTLE_MS);
      maxTimer = window.setTimeout(onScrollSettled, JUMP_SCROLL_MAX_WAIT_MS);
    },
    [onBeforeJump, scrollRef],
  );

  const previewItem = useMemo(
    () => (previewId ? turns.find((t) => t.id === previewId) ?? null : null),
    [previewId, turns],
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
      <div
        ref={trackRef}
        className={`chat-turn-rail-track${fadeTop ? " fade-top" : ""}${fadeBottom ? " fade-bottom" : ""}`}
        onScroll={() => {
          updateTrackFades();
          if (previewId) syncPreviewPosition(previewId);
        }}
      >
        {turns.map((item) => {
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
              className={`chat-turn-tick kind-${item.kind}${isActive ? " is-active" : ""}${isPreview ? " is-preview" : ""}`}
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
              <span className={`chat-turn-dot kind-${previewItem.kind}`} aria-hidden="true" />
              <span className="truncate">{previewItem.label}</span>
            </span>
            <span className="chat-turn-preview-count mono num">
              {previewItem.index}/{turns.length}
            </span>
          </div>
          <div className="chat-turn-preview-prompt">{previewItem.preview}</div>
          {previewItem.responsePreview ? (
            <div className="chat-turn-preview-resp">{previewItem.responsePreview}</div>
          ) : null}
        </div>
      ) : null}
    </nav>
  );
});
