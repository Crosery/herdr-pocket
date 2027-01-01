/**
 * Left dynamic multi-assistant quick-switch rail (`AssistantQuickRail`).
 *
 * Positioned directly beneath the top-left companion phone ear:
 * - Adaptive density for 1 (minimal), 2–6 (compact glass capsule), and 7–12+ (pinned main +
 *   smooth scrollable specialist track with 24px feather masks + pinned `+` add button).
 * - GPU-composited (`transform`/`opacity` only) spring shared active indicator pill, magnetic
 *   hover cascade (`1.09` / `1.03` / `0.93`), living micro-status rings, portal hover nameplate
 *   card (never clipped by overflow), and native `⌥1..9` / `⌥[` / `⌥]` (`Alt+1..9` on Win/Linux) switching.
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { ContactRound, Plus, RotateCcw, Trash2 } from "lucide-react";
import {
  clampQuickRailHoverCardPos,
  navigateAssistantStage,
  requestActiveBotConfigEdit,
  requestQuickRailCreateAssistant,
  resolveQuickRailHoverSummary,
  resolveQuickRailNextId,
  resolveQuickRailShortcutTarget,
  useAssistantQuickRailModel,
  type AssistantQuickRailItem,
} from "../lib/assistantQuickRail";
import { isImeComposingKeyEvent } from "../lib/composerKeys";
import { formatAltChord } from "../lib/contextualShortcutHints";
import { prefersReducedMotion } from "../lib/pipMotion";
import { BotAvatarImg } from "./BotTeamRosterSection";
import { CollabBotDeleteModal } from "./CollabBotDeleteModal";
import "../styles/assistant-quick-rail.css";
import "../styles/assistant-handoff-motion.css";

interface IndicatorMetrics {
  y: number;
  height: number;
  visible: boolean;
  stretching: boolean;
}

interface HoverCardState {
  item: AssistantQuickRailItem;
  index: number;
  anchorTop: number;
  anchorRight: number;
  anchorHeight: number;
  pinned?: boolean;
}

const HOVER_ENTER_DELAY_MS = 85;
const HOVER_LEAVE_DELAY_MS = 140;
const INDICATOR_STRETCH_MS = 190;
const ESTIMATED_HOVER_CARD_WIDTH = 248;
const ESTIMATED_HOVER_CARD_HEIGHT = 168;

export interface AssistantQuickRailProps {
  /** Hide gracefully when docked companion phone or exclusive right overlay occupies the stage. */
  hidden?: boolean;
  /** Invoked after choosing an assistant so outer stage can close conflicting drawers cleanly. */
  onSwitched?: (targetId: string) => void;
}

export const AssistantQuickRail = memo(function AssistantQuickRail({
  hidden = false,
  onSwitched,
}: AssistantQuickRailProps) {
  const { items, activeAssistantId, density } = useAssistantQuickRailModel();
  const railRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const slotRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hoverCardRef = useRef<HTMLDivElement>(null);

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [hoverCard, setHoverCard] = useState<HoverCardState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);
  const [indicator, setIndicator] = useState<IndicatorMetrics>({
    y: 0,
    height: 20,
    visible: false,
    stretching: false,
  });

  const enterTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const stretchTimerRef = useRef<number | null>(null);
  const prevActiveRef = useRef<string>(activeAssistantId);
  const pointerInCardRef = useRef(false);

  const orderedIds = useMemo(() => items.map((it) => it.id), [items]);
  const mainItem = items[0]!;
  const botItems = useMemo(() => items.slice(1), [items]);

  const clearHoverTimers = useCallback(() => {
    if (enterTimerRef.current !== null) {
      window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearHoverTimers();
    if (stretchTimerRef.current !== null) window.clearTimeout(stretchTimerRef.current);
  }, [clearHoverTimers]);

  // Dismiss hover card whenever rail hides (e.g. phone docks open).
  useEffect(() => {
    if (!hidden) return;
    clearHoverTimers();
    setHoverCard(null);
    setHoveredIdx(null);
  }, [hidden, clearHoverTimers]);

  const selectAssistant = useCallback(
    (item: AssistantQuickRailItem, opts?: { roomId?: string | null; keyboard?: boolean }) => {
      clearHoverTimers();
      pointerInCardRef.current = false;
      setHoverCard(null);
      const targetRoomId = opts?.roomId !== undefined ? opts.roomId : item.targetRoomId ?? null;
      navigateAssistantStage(item.id, {
        topicRoomId: targetRoomId,
        orderedIds,
        keyboard: opts?.keyboard ?? false,
      });
      onSwitched?.(item.id);
    },
    [clearHoverTimers, orderedIds, onSwitched],
  );

  // Measure active slot relative to rail container for GPU-composited spring indicator.
  const measureIndicator = useCallback((withStretch: boolean) => {
    const railEl = railRef.current;
    const activeBtn = slotRefs.current.get(activeAssistantId);
    if (!railEl || !activeBtn) {
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const railRect = railEl.getBoundingClientRect();
    const btnRect = activeBtn.getBoundingClientRect();
    if (btnRect.height <= 0 || railRect.height <= 0) return;

    // Hide indicator smoothly if active specialist is scrolled completely outside the feather zone.
    const scrollEl = scrollRef.current;
    if (scrollEl && activeAssistantId !== "main") {
      const sr = scrollEl.getBoundingClientRect();
      const centerY = btnRect.top + btnRect.height / 2;
      if (centerY < sr.top + 4 || centerY > sr.bottom - 4) {
        setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
    }

    const pillH = Math.max(16, Math.round(btnRect.height * 0.52));
    const nextY = Math.round(btnRect.top - railRect.top + (btnRect.height - pillH) / 2);
    const animateStretch = withStretch && !prefersReducedMotion();

    setIndicator((prev) => {
      if (prev.visible && prev.y === nextY && prev.height === pillH && !animateStretch) return prev;
      return { y: nextY, height: pillH, visible: true, stretching: animateStretch };
    });

    if (animateStretch) {
      if (stretchTimerRef.current !== null) window.clearTimeout(stretchTimerRef.current);
      stretchTimerRef.current = window.setTimeout(() => {
        setIndicator((prev) => (prev.stretching ? { ...prev, stretching: false } : prev));
      }, INDICATOR_STRETCH_MS);
    }
  }, [activeAssistantId]);

  const syncScrollFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setFadeTop(false);
      setFadeBottom(false);
      return;
    }
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 2) {
      setFadeTop(false);
      setFadeBottom(false);
      return;
    }
    setFadeTop(el.scrollTop > 4);
    setFadeBottom(el.scrollTop < maxScroll - 4);
  }, []);

  useLayoutEffect(() => {
    if (hidden) return;
    const changed = prevActiveRef.current !== activeAssistantId;
    prevActiveRef.current = activeAssistantId;

    // Ensure newly selected specialist stays visible inside scrollable track.
    if (changed && activeAssistantId !== "main") {
      const btn = slotRefs.current.get(activeAssistantId);
      if (btn && scrollRef.current?.contains(btn)) {
        btn.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }
    }

    measureIndicator(changed);
    syncScrollFades();

    const railEl = railRef.current;
    if (!railEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      measureIndicator(false);
      syncScrollFades();
    });
    ro.observe(railEl);
    if (scrollRef.current) ro.observe(scrollRef.current);
    return () => ro.disconnect();
  }, [hidden, activeAssistantId, items.length, density, measureIndicator, syncScrollFades]);

  // Global keyboard shortcuts: Alt+1..9, Alt+[, Alt+]
  useEffect(() => {
    if (hidden || items.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.defaultPrevented || isImeComposingKeyEvent(e)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;

      let targetId: string | null = null;
      if (e.code === "BracketLeft" || e.key === "[") {
        targetId = resolveQuickRailNextId(items, activeAssistantId, -1);
      } else if (e.code === "BracketRight" || e.key === "]") {
        targetId = resolveQuickRailNextId(items, activeAssistantId, 1);
      } else if (/^Digit[1-9]$/.test(e.code)) {
        const digit = Number(e.code.slice(5));
        targetId = resolveQuickRailShortcutTarget(items, digit);
      }
      if (!targetId) return;
      const target = items.find((it) => it.id === targetId);
      if (!target) return;
      e.preventDefault();
      selectAssistant(target, { keyboard: true });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hidden, items, activeAssistantId, selectAssistant]);

  const scheduleShowHoverCard = useCallback(
    (item: AssistantQuickRailItem, index: number, el: HTMLButtonElement, pinned = false) => {
      clearHoverTimers();
      const openNow = () => {
        const rect = el.getBoundingClientRect();
        setHoverCard({
          item,
          index,
          anchorTop: rect.top,
          anchorRight: rect.right,
          anchorHeight: rect.height,
          pinned,
        });
      };
      if (pinned || hoverCard) {
        openNow();
        return;
      }
      enterTimerRef.current = window.setTimeout(openNow, HOVER_ENTER_DELAY_MS);
    },
    [clearHoverTimers, hoverCard],
  );

  const scheduleHideHoverCard = useCallback(() => {
    clearHoverTimers();
    leaveTimerRef.current = window.setTimeout(() => {
      if (!pointerInCardRef.current) {
        setHoverCard((prev) => (prev?.pinned ? prev : null));
        setHoveredIdx(null);
      }
    }, HOVER_LEAVE_DELAY_MS);
  }, [clearHoverTimers]);

  // Dismiss a right-click pinned quick-action card on outside click or Escape.
  useEffect(() => {
    if (!hoverCard?.pinned) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (hoverCardRef.current?.contains(target) || railRef.current?.contains(target))) return;
      setHoverCard(null);
      setHoveredIdx(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setHoverCard(null);
        setHoveredIdx(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [hoverCard?.pinned]);

  const registerSlotRef = useCallback(
    (id: string) => (node: HTMLButtonElement | null) => {
      if (node) slotRefs.current.set(id, node);
      else slotRefs.current.delete(id);
    },
    [],
  );

  const renderSlot = (item: AssistantQuickRailItem, index: number) => {
    const active = item.id === activeAssistantId;
    const mag =
      hoveredIdx === null
        ? undefined
        : hoveredIdx === index
          ? "self"
          : Math.abs(hoveredIdx - index) === 1
            ? "near"
            : undefined;
    const shortcutLabel = index < 9 ? formatAltChord(String(index + 1)) : null;
    const ariaLabel = `${item.name}（${item.roleLabel}）· ${item.statusText}${shortcutLabel ? ` · ${shortcutLabel}` : ""}`;

    return (
      <button
        key={item.id}
        ref={registerSlotRef(item.id)}
        type="button"
        className={`aqr-slot${active ? " is-active" : ""}`}
        data-testid={`quick-rail-item-${item.id}`}
        data-assistant-id={item.id}
        data-status={item.status}
        data-mag={mag}
        aria-current={active ? "page" : undefined}
        aria-label={ariaLabel}
        onClick={() => selectAssistant(item)}
        onContextMenu={(e) => {
          if (item.kind !== "bot") return;
          e.preventDefault();
          setHoveredIdx(index);
          scheduleShowHoverCard(item, index, e.currentTarget, true);
        }}
        onMouseEnter={(e) => {
          setHoveredIdx(index);
          scheduleShowHoverCard(item, index, e.currentTarget);
        }}
        onMouseLeave={() => {
          scheduleHideHoverCard();
        }}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) {
            setHoveredIdx(index);
            scheduleShowHoverCard(item, index, e.currentTarget);
          }
        }}
        onBlur={() => {
          scheduleHideHoverCard();
        }}
      >
        <span className="aqr-avatar-wrap">
          {item.status === "working" ? <span className="aqr-working-ring" aria-hidden="true" /> : null}
          {item.kind === "main" ? (
            <span className="aqr-main-plate">
              <img
                src={item.avatarSrc}
                alt=""
                className="aqr-main-img"
                width={32}
                height={32}
                draggable={false}
                decoding="async"
              />
            </span>
          ) : (
            <BotAvatarImg bot={item.avatarSubject} size={32} status="idle" alt="" className="aqr-bot-img" />
          )}
          {item.unreadCount > 0 ? (
            <span className="aqr-badge num" data-testid={`quick-rail-badge-${item.id}`} aria-hidden="true">
              {item.unreadCount > 99 ? "99+" : item.unreadCount}
            </span>
          ) : item.status === "error" ? (
            <span className="aqr-status-dot is-error" data-testid={`quick-rail-error-${item.id}`} aria-hidden="true" />
          ) : item.status === "working" ? (
            <span className="aqr-status-dot is-working" aria-hidden="true" />
          ) : null}
        </span>
      </button>
    );
  };

  if (hidden) return null;

  // Keep hover card strictly inside viewport coordinates.
  const hoverCardStyle: CSSProperties | undefined = (() => {
    if (!hoverCard || typeof window === "undefined") return undefined;
    const measuredW = hoverCardRef.current?.offsetWidth || ESTIMATED_HOVER_CARD_WIDTH;
    const measuredH = hoverCardRef.current?.offsetHeight || ESTIMATED_HOVER_CARD_HEIGHT;
    const pos = clampQuickRailHoverCardPos({
      anchorTop: hoverCard.anchorTop,
      anchorRight: hoverCard.anchorRight,
      anchorHeight: hoverCard.anchorHeight,
      cardWidth: measuredW,
      cardHeight: measuredH,
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
    });
    return {
      left: `${pos.left}px`,
      top: `${pos.top}px`,
    };
  })();

  const liveHoverItem = hoverCard ? items.find((it) => it.id === hoverCard.item.id) ?? hoverCard.item : null;

  return (
    <>
      <nav
        ref={railRef}
        className="asst-quick-rail"
        data-testid="assistant-quick-rail"
        data-density={density}
        data-count={items.length}
        aria-label="多助理快切轨"
        onMouseLeave={() => {
          setHoveredIdx(null);
          scheduleHideHoverCard();
        }}
      >
        <span
          className={`aqr-active-indicator${indicator.visible ? " is-visible" : ""}${indicator.stretching ? " is-stretching" : ""}`}
          data-testid="quick-rail-active-indicator"
          data-indicator-y={indicator.y}
          aria-hidden="true"
          style={
            {
              height: `${indicator.height}px`,
              "--aqr-ind-y": `${indicator.y}px`,
            } as CSSProperties
          }
        />

        <div className="aqr-pinned-head">{renderSlot(mainItem, 0)}</div>

        {botItems.length > 0 ? (
          <>
            <span className="aqr-divider" aria-hidden="true" />
            <div
              ref={scrollRef}
              className="aqr-scroll-zone"
              data-testid="quick-rail-scroll-zone"
              data-fade-top={fadeTop ? "1" : "0"}
              data-fade-bottom={fadeBottom ? "1" : "0"}
              onScroll={() => {
                syncScrollFades();
                measureIndicator(false);
                if (hoverCard) setHoverCard(null);
              }}
            >
              {botItems.map((botItem, i) => renderSlot(botItem, i + 1))}
            </div>
          </>
        ) : null}

        <span className="aqr-divider is-footer" aria-hidden="true" />
        <button
          type="button"
          className="aqr-add-btn"
          data-testid="quick-rail-add-btn"
          aria-label="新建协作助理"
          title="新建协作助理"
          onClick={() => requestQuickRailCreateAssistant()}
          onMouseEnter={() => {
            setHoveredIdx(null);
            setHoverCard(null);
          }}
        >
          <Plus size={16} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </nav>

      {liveHoverItem && hoverCard && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={hoverCardRef}
              className="aqr-hover-card"
              role="tooltip"
              data-testid="quick-rail-hover-card"
              data-assistant-id={liveHoverItem.id}
              data-status={liveHoverItem.status}
              style={hoverCardStyle}
              onMouseEnter={() => {
                pointerInCardRef.current = true;
                clearHoverTimers();
              }}
              onMouseLeave={() => {
                pointerInCardRef.current = false;
                scheduleHideHoverCard();
              }}
            >
              <div className="aqr-hover-head">
                {liveHoverItem.kind === "main" ? (
                  <span className="aqr-main-plate is-sm">
                    <img src={liveHoverItem.avatarSrc} alt="" className="aqr-main-img" width={28} height={28} />
                  </span>
                ) : (
                  <BotAvatarImg bot={liveHoverItem.avatarSubject} size={28} status="idle" alt="" />
                )}
                <div className="aqr-hover-titles">
                  <div className="aqr-hover-name-row">
                    <strong data-testid="quick-rail-hover-name" title={liveHoverItem.name}>{liveHoverItem.name}</strong>
                    {hoverCard.index < 9 ? (
                      <kbd className="aqr-hover-kbd mono" data-testid="quick-rail-hover-kbd">{formatAltChord(String(hoverCard.index + 1))}</kbd>
                    ) : null}
                  </div>
                  <span className={`aqr-hover-status is-${liveHoverItem.status}`} data-testid="quick-rail-hover-status">{liveHoverItem.statusText}</span>
                </div>
              </div>
              {liveHoverItem.roleLabel ? (
                <p className="aqr-hover-role-line" data-testid="quick-rail-hover-role" title={liveHoverItem.roleLabel}>
                  {liveHoverItem.roleLabel}
                </p>
              ) : null}
              {(() => {
                const summaryText = resolveQuickRailHoverSummary(liveHoverItem);
                return summaryText ? (
                  <p className="aqr-hover-summary" data-testid="quick-rail-hover-summary">
                    {summaryText}
                  </p>
                ) : null;
              })()}
              {liveHoverItem.status === "error" ? (
                <button
                  type="button"
                  className="aqr-hover-retry-btn"
                  data-testid="quick-rail-hover-retry-btn"
                  onClick={() => {
                    pointerInCardRef.current = false;
                    setHoverCard(null);
                    selectAssistant(liveHoverItem, { roomId: liveHoverItem.failedRoomId ?? liveHoverItem.targetRoomId });
                  }}
                >
                  <RotateCcw size={12.5} aria-hidden="true" />
                  <span>查看并重试</span>
                </button>
              ) : null}
              {liveHoverItem.kind === "bot" ? (
                <div className="aqr-hover-actions" data-testid="quick-rail-hover-actions">
                  <button
                    type="button"
                    className="aqr-hover-action-btn"
                    data-testid={`quick-rail-hover-profile-${liveHoverItem.id}`}
                    aria-label={`编辑${liveHoverItem.name}的能力档案`}
                    onClick={() => {
                      pointerInCardRef.current = false;
                      setHoverCard(null);
                      if (liveHoverItem.id !== activeAssistantId) selectAssistant(liveHoverItem);
                      requestActiveBotConfigEdit(liveHoverItem.id);
                    }}
                  >
                    <ContactRound size={12.5} aria-hidden="true" />
                    <span>档案</span>
                  </button>
                  <button
                    type="button"
                    className="aqr-hover-action-btn is-danger"
                    data-testid={`quick-rail-hover-delete-${liveHoverItem.id}`}
                    aria-label={`删除${liveHoverItem.name}`}
                    onClick={() => {
                      pointerInCardRef.current = false;
                      setHoverCard(null);
                      setDeleteTarget({ id: liveHoverItem.id, name: liveHoverItem.name });
                    }}
                  >
                    <Trash2 size={12.5} aria-hidden="true" />
                    <span>删除</span>
                  </button>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
      {deleteTarget ? (
        <CollabBotDeleteModal
          botId={deleteTarget.id}
          botName={deleteTarget.name}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}
    </>
  );
});
