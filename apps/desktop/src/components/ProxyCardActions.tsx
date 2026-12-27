/**
 * Action bar and in-place Pocket-style "更多" disclosure tray for `AssistantProjectProxyCard`.
 * - Mutable items (`needs_you` / `waiting` / `planned`): single primary CTA (`全采纳` when 6/6,
 *   `补充要点` otherwise) + quiet text actions + in-place `更多` (`移交接管`, `进入项目`, `收起`).
 * - Historical `working` items: displays `已采纳执行中` explicitly `disabled` (zero fake re-dispatch)
 *   plus read-only Advisor / `进入项目`.
 * - Terminal `done` / `canceled` items: read-only details + `进入项目` only (zero 409-prone `全采纳`).
 * - Opening/closing `更多` preserves the scroll anchor so the action bar & tray remain visible.
 */
import { memo, useEffect, useRef, type RefObject } from "react";
import { ArrowUpRight, Check, Edit3, Forward, MoreHorizontal, Scale } from "lucide-react";
import type { ProxyCardActivePanel, ProxyDecisionMode } from "../lib/proxyCardState";
import { PocketButton } from "./PocketUI";

export interface ProxyCardActionBarProps {
  actionBarRef: RefObject<HTMLDivElement | null>;
  moreTrayRef: RefObject<HTMLDivElement | null>;
  decisionMode: ProxyDecisionMode;
  isCompleteServerSpec: boolean;
  advisorEnabled: boolean;
  activePanel: ProxyCardActivePanel;
  /** Confirming write in-flight (`accept` | `reply` | `handover`): locks destructive/switching controls. */
  writeBusy: "accept" | "reply" | "handover" | null;
  /** Read-only Advisor consultation in-flight: disables only duplicate Advisor requests, never locks draft editing. */
  advisorBusy: boolean;
  moreOpen: boolean;
  handoverDone: boolean;
  onAcceptAll: () => void;
  onToggleReply: () => void;
  onConsultAdvisor: () => void;
  onToggleMore: (nextOpen: boolean) => void;
  onHandToBot: () => void;
  onEnterProject: () => void;
}

export const ProxyCardActionBar = memo(function ProxyCardActionBar({
  actionBarRef,
  moreTrayRef,
  decisionMode,
  isCompleteServerSpec,
  advisorEnabled,
  activePanel,
  writeBusy,
  advisorBusy,
  moreOpen,
  handoverDone,
  onAcceptAll,
  onToggleReply,
  onConsultAdvisor,
  onToggleMore,
  onHandToBot,
  onEnterProject,
}: ProxyCardActionBarProps) {
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const onToggleMoreRef = useRef(onToggleMore);
  onToggleMoreRef.current = onToggleMore;

  useEffect(() => {
    if (!moreOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onToggleMoreRef.current(false);
      moreBtnRef.current?.focus({ preventScroll: true });
    };
    const onDocDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!moreTrayRef.current?.contains(t) && !moreBtnRef.current?.contains(t)) {
        onToggleMoreRef.current(false);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onDocDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onDocDown);
    };
  }, [moreOpen, moreTrayRef]);

  const writeLocked = writeBusy !== null;

  // Terminal (`done` / `canceled`): strictly read-only — zero 409-prone decision CTAs.
  if (decisionMode === "terminal_readonly") {
    return (
      <div ref={actionBarRef} className="asst-proxy-card-actions is-readonly">
        <button
          type="button"
          className="asst-proxy-text-act"
          data-testid="proxy-enter-project-btn"
          onClick={onEnterProject}
        >
          <ArrowUpRight size={12.5} aria-hidden="true" />
          <span>进入项目</span>
        </button>
      </div>
    );
  }

  return (
    <div ref={actionBarRef} className="asst-proxy-card-actions">
      {decisionMode === "working_readonly" ? (
        <PocketButton
          size="sm"
          variant="soft"
          data-testid="proxy-accept-all-btn"
          data-action-mode="working_readonly"
          disabled
        >
          <Check size={12.5} aria-hidden="true" />
          <span>已采纳执行中</span>
        </PocketButton>
      ) : isCompleteServerSpec ? (
        <>
          <PocketButton
            size="sm"
            variant="primary"
            data-testid="proxy-accept-all-btn"
            data-action-mode="accept_all"
            disabled={writeLocked}
            onClick={onAcceptAll}
          >
            <Check size={12.5} aria-hidden="true" />
            <span>{writeBusy === "accept" ? "提交中…" : "全采纳"}</span>
          </PocketButton>
          <button
            type="button"
            className={`asst-proxy-text-act${activePanel === "reply" ? " is-active" : ""}`}
            data-testid="proxy-custom-reply-btn"
            aria-label={activePanel === "reply" ? "收起回复" : "自定义回复"}
            title={activePanel === "reply" ? "收起回复" : "自定义回复"}
            disabled={writeLocked}
            onClick={onToggleReply}
          >
            <Edit3 size={12.5} aria-hidden="true" />
            <span className="asst-proxy-label-full">{activePanel === "reply" ? "收起回复" : "自定义回复"}</span>
            <span className="asst-proxy-label-compact" aria-hidden="true">{activePanel === "reply" ? "收起" : "回复"}</span>
          </button>
        </>
      ) : (
        <PocketButton
          size="sm"
          variant="primary"
          data-testid="proxy-accept-all-btn"
          data-action-mode="fill_alignment"
          disabled={writeLocked}
          onClick={onToggleReply}
        >
          <Edit3 size={12.5} aria-hidden="true" />
          <span>{activePanel === "reply" ? "收起补充" : "补充要点"}</span>
        </PocketButton>
      )}

      {advisorEnabled ? (
        <button
          type="button"
          className={`asst-proxy-text-act${activePanel === "advisor" ? " is-active" : ""}`}
          data-testid="proxy-consult-advisor-btn"
          aria-label={advisorBusy ? "顾问对比中" : activePanel === "advisor" ? "收起顾问对比" : "请顾问对比"}
          title={advisorBusy ? "顾问对比中…" : activePanel === "advisor" ? "收起顾问对比" : "请顾问对比"}
          disabled={writeLocked || advisorBusy}
          onClick={onConsultAdvisor}
        >
          <Scale size={12.5} aria-hidden="true" />
          <span className="asst-proxy-label-full">
            {advisorBusy
              ? "顾问对比中…"
              : activePanel === "advisor"
                ? "顾问对比"
                : "请顾问对比"}
          </span>
          <span className="asst-proxy-label-compact" aria-hidden="true">
            {advisorBusy ? "对比中…" : "顾问"}
          </span>
        </button>
      ) : null}

      <div className="asst-proxy-more-wrap">
        <button
          ref={moreBtnRef}
          type="button"
          className={`asst-proxy-text-act asst-proxy-more-btn${moreOpen ? " is-active" : ""}`}
          data-testid="proxy-more-actions-btn"
          aria-label="更多协作操作"
          title="更多协作操作"
          aria-expanded={moreOpen}
          aria-haspopup="true"
          disabled={writeLocked}
          onClick={() => onToggleMore(!moreOpen)}
        >
          <MoreHorizontal size={13} aria-hidden="true" />
          <span className="asst-proxy-more-label">更多</span>
        </button>
        {moreOpen ? (
          <div
            ref={moreTrayRef}
            className="asst-proxy-more-tray"
            data-testid="proxy-more-actions-tray"
            role="group"
            aria-label="更多协作操作"
          >
            {decisionMode === "mutable" ? (
              <button
                type="button"
                className="asst-proxy-more-item"
                data-testid="proxy-hand-to-bot-btn"
                disabled={writeLocked}
                onClick={onHandToBot}
              >
                <Forward size={12.5} aria-hidden="true" />
                <span>{handoverDone ? "已移交接管" : "移交接管"}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="asst-proxy-more-item"
              data-testid="proxy-enter-project-btn"
              onClick={onEnterProject}
            >
              <ArrowUpRight size={12.5} aria-hidden="true" />
              <span>进入项目</span>
            </button>
            <button
              type="button"
              className="asst-proxy-more-item is-dismiss"
              data-testid="proxy-more-close-btn"
              onClick={() => {
                onToggleMore(false);
                moreBtnRef.current?.focus({ preventScroll: true });
              }}
            >
              <span>收起</span>
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
});
