import {
  STATUS_INDICATOR_SKINS,
  normalizeStatusIndicatorSkin,
  type StatusIndicatorSkin,
} from "@herdr-pocket/protocol";
import { settingsStore, updateSettings } from "../lib/store";

export type StatusIndicatorKind = "working" | "done" | "blocked" | "error" | "idle" | "offline";

const RADAR_RING_CELLS: ReadonlyArray<{ x: number; y: number; delay: string }> = [
  { x: 6.2, y: 1.0, delay: "0.00s" },
  { x: 10.0, y: 2.4, delay: "0.17s" },
  { x: 11.5, y: 6.2, delay: "0.35s" },
  { x: 10.0, y: 10.0, delay: "0.52s" },
  { x: 6.2, y: 11.5, delay: "0.70s" },
  { x: 2.4, y: 10.0, delay: "0.87s" },
  { x: 1.0, y: 6.2, delay: "1.05s" },
  { x: 2.4, y: 2.4, delay: "1.22s" },
];

function CheckSvgSm() {
  return (
    <svg
      width="9"
      height="9"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 6.3L5 8.8L9.6 3.5" />
    </svg>
  );
}

function renderWorkingGlyph(skin: StatusIndicatorSkin) {
  switch (skin) {
    case "radar":
      return (
        <svg className="si-radar-svg" viewBox="0 0 15 15" fill="currentColor" aria-hidden="true">
          <rect x="6.2" y="6.2" width="2.6" height="2.6" rx="0.7" opacity="0.95" />
          {RADAR_RING_CELLS.map((cell, idx) => (
            <rect
              key={idx}
              className="si-radar-cell"
              x={cell.x}
              y={cell.y}
              width="2.5"
              height="2.5"
              rx="0.6"
              style={{ animationDelay: cell.delay }}
            />
          ))}
        </svg>
      );
    case "beacon":
      return (
        <span className="si-beacon-work" aria-hidden="true">
          <span className="si-beacon-ping" />
          <span className="si-beacon-core" />
        </span>
      );
    case "sector":
      return (
        <svg className="si-sector-work" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.6" strokeOpacity="0.28" />
          <g className="si-sector-rot">
            <path d="M8 1.8 A6.2 6.2 0 0 1 14.2 8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
            <path d="M8 8 L8 3.6 A4.4 4.4 0 0 1 12.4 8 Z" fill="currentColor" fillOpacity="0.9" />
          </g>
        </svg>
      );
    case "arc":
      return <span className="si-arc-ring" aria-hidden="true" />;
    case "spark":
      return (
        <svg className="si-spark-work" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path
            className="si-spark-star"
            d="M8 1.4L9.7 6.3L14.6 8L9.7 9.7L8 14.6L6.3 9.7L1.4 8L6.3 6.3Z"
          />
        </svg>
      );
    case "equalizer":
    default:
      return (
        <span className="si-eq-work" aria-hidden="true">
          <i className="si-eq-bar b1" />
          <i className="si-eq-bar b2" />
          <i className="si-eq-bar b3" />
        </span>
      );
  }
}

function renderDoneGlyph(skin: StatusIndicatorSkin) {
  switch (skin) {
    case "radar":
      return (
        <svg className="si-radar-done" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.38" />
          <path
            d="M5.1 8.2L7.1 10.2L11 5.9"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "beacon":
      return (
        <span className="si-beacon-done" aria-hidden="true">
          <span className="si-beacon-done-core" />
        </span>
      );
    case "sector":
      return (
        <svg className="si-sector-done" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="currentColor" />
          <path
            d="M5.2 8.2L7.1 10.1L11.1 5.9"
            stroke="var(--si-on-solid)"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "arc":
      return (
        <span className="si-arc-done" aria-hidden="true">
          <CheckSvgSm />
        </span>
      );
    case "spark":
      return (
        <span className="si-spark-done" aria-hidden="true">
          <CheckSvgSm />
        </span>
      );
    case "equalizer":
    default:
      return (
        <span className="si-eq-done" aria-hidden="true">
          <CheckSvgSm />
        </span>
      );
  }
}

function renderBlockedGlyph(skin: StatusIndicatorSkin, compact: boolean) {
  switch (skin) {
    case "radar":
      return (
        <span className="si-radar-need" aria-hidden="true">
          !
        </span>
      );
    case "beacon":
      return (
        <span className="si-beacon-need" aria-hidden="true">
          <span className="si-beacon-need-core" />
        </span>
      );
    case "sector":
      return (
        <svg className="si-sector-need" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.4" />
          <path d="M8 4.8V8.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="8" cy="11.2" r="1" fill="currentColor" />
        </svg>
      );
    case "arc":
      return (
        <span className="si-arc-need" aria-hidden="true">
          ?
        </span>
      );
    case "spark":
      return (
        <span className="si-spark-need" aria-hidden="true">
          !
        </span>
      );
    case "equalizer":
    default:
      return (
        <span className={`si-eq-need${compact ? " is-compact" : ""}`} aria-hidden="true">
          {compact ? "!" : "待确认"}
        </span>
      );
  }
}

function renderIdleGlyph(skin: StatusIndicatorSkin) {
  switch (skin) {
    case "beacon":
      return <span className="si-beacon-idle" aria-hidden="true" />;
    case "sector":
      return (
        <svg className="si-sector-idle" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="5.6" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.4 2.2" />
        </svg>
      );
    case "arc":
      return <span className="si-arc-idle" aria-hidden="true" />;
    case "equalizer":
    case "radar":
    case "spark":
    default:
      return <span className="si-idle-ring" aria-hidden="true" />;
  }
}

function defaultAriaLabel(kind: StatusIndicatorKind, subagentOnly: boolean): string {
  if (kind === "working") return subagentOnly ? "子 Agent 运行中" : "运行中";
  if (kind === "error") return "出错了";
  if (kind === "blocked") return "需要你";
  if (kind === "done") return "已完成";
  if (kind === "offline") return "离线";
  return "空闲";
}

export interface StatusIndicatorGlyphProps {
  kind: StatusIndicatorKind;
  skin?: StatusIndicatorSkin;
  compact?: boolean;
  size?: "md" | "sm";
  subagentOnly?: boolean;
  label?: string;
  decorative?: boolean;
  className?: string;
}

/** Settle window (ms) before flushing offscreen `data-motion-clipped` toggles after scroll stops. */
export const STATUS_CLIP_SETTLE_MS = 90;

// One observer for all clipped working glyphs. The glyph is still present
// (including keyboard/assistive names); only its offscreen motion is removed.
// Initial visibility applies synchronously; subsequent scroll-time transitions are
// coalesced in memory and flushed once scrolling settles (0 DOM mutations mid-scroll).
let motionObserver: IntersectionObserver | null = null;
const watchedGlyphs = new Set<Element>();
const initializedGlyphs = new WeakSet<Element>();
const pendingClipState = new Map<Element, boolean>();
let clipFlushTimer: ReturnType<typeof setTimeout> | null = null;

function applyMotionClipped(target: Element, clipped: boolean): void {
  if (!watchedGlyphs.has(target)) return;
  if (target.hasAttribute("data-motion-clipped") !== clipped) {
    target.toggleAttribute("data-motion-clipped", clipped);
  }
}

function flushPendingMotionClipped(): void {
  clipFlushTimer = null;
  if (!pendingClipState.size) return;
  for (const [target, clipped] of pendingClipState) {
    applyMotionClipped(target, clipped);
  }
  pendingClipState.clear();
}

function watchWorkingGlyph(node: HTMLSpanElement | null) {
  if (!node || typeof IntersectionObserver === "undefined") return;
  motionObserver ??= new IntersectionObserver((entries) => {
    let deferred = false;
    for (const { target, isIntersecting } of entries) {
      if (!watchedGlyphs.has(target)) continue;
      const clipped = !isIntersecting;
      if (!initializedGlyphs.has(target)) {
        initializedGlyphs.add(target);
        applyMotionClipped(target, clipped);
        continue;
      }
      pendingClipState.set(target, clipped);
      deferred = true;
    }
    if (deferred) {
      if (clipFlushTimer !== null) clearTimeout(clipFlushTimer);
      clipFlushTimer = setTimeout(flushPendingMotionClipped, STATUS_CLIP_SETTLE_MS);
    }
  });
  watchedGlyphs.add(node);
  motionObserver.observe(node);
  return () => {
    watchedGlyphs.delete(node);
    pendingClipState.delete(node);
    motionObserver?.unobserve(node);
    node.removeAttribute("data-motion-clipped");
    if (!watchedGlyphs.size) {
      if (clipFlushTimer !== null) {
        clearTimeout(clipFlushTimer);
        clipFlushTimer = null;
      }
      pendingClipState.clear();
      motionObserver?.disconnect();
      motionObserver = null;
    }
  };
}

export function StatusIndicatorGlyph({
  kind,
  skin,
  compact = false,
  size = "md",
  subagentOnly = false,
  label,
  decorative = false,
  className = "",
}: StatusIndicatorGlyphProps) {
  const storeSkin = settingsStore.use((s) => s.statusIndicatorSkin);
  const activeSkin = normalizeStatusIndicatorSkin(skin ?? storeSkin);
  const resolvedLabel = label ?? defaultAriaLabel(kind, subagentOnly);

  const compatClasses =
    kind === "working"
      ? `si-work v3-spinner v3-status-working${size === "sm" ? " small" : ""}`
      : kind === "done"
        ? "si-done v3-dot done"
        : kind === "error"
          ? `si-error v3-error${compact ? " small" : ""}`
          : kind === "blocked"
            ? `si-need v3-need${compact ? " small" : ""}`
            : `si-idle v3-ring${kind === "offline" ? " off is-offline" : ""}`;

  const classes = [
    "si-root",
    `si-skin-${activeSkin}`,
    compatClasses,
    size === "sm" ? "is-sm" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const content =
    kind === "working"
      ? renderWorkingGlyph(activeSkin)
      : kind === "done"
        ? renderDoneGlyph(activeSkin)
        : kind === "error"
          ? compact
            ? <span className="si-error-dot" aria-hidden="true" />
            : (
                <>
                  <span className="si-error-dot" aria-hidden="true" />
                  <span>出错了</span>
                </>
              )
          : kind === "blocked"
            ? renderBlockedGlyph(activeSkin, compact)
            : renderIdleGlyph(activeSkin);

  return (
    <span
      className={classes}
      data-status-skin={activeSkin}
      ref={kind === "working" ? watchWorkingGlyph : undefined}
      data-status-kind={kind}
      aria-hidden={decorative ? "true" : undefined}
      aria-label={decorative ? undefined : resolvedLabel}
      title={decorative ? undefined : resolvedLabel}
    >
      {content}
    </span>
  );
}

/**
 * Nameless 3x2 visual swatch grid inside Appearance settings (`状态样式`).
 * Displays ONLY the 4 live visual glyphs per selectable skin card — ZERO visible scheme names.
 */
export function StatusIndicatorSkinPicker() {
  const activeSkin = settingsStore.use((s) => s.statusIndicatorSkin);

  return (
    <div className="si-picker-block" data-testid="status-indicator-skin-picker">
      <div className="si-picker-head">
        <div className="set-title">状态样式</div>
        <div className="faint set-about">选择侧栏与标签页的状态动画样式，改完即时生效</div>
      </div>
      <div className="si-picker-grid" role="radiogroup" aria-label="状态样式">
        {STATUS_INDICATOR_SKINS.map((skin, idx) => {
          const selected = activeSkin === skin;
          return (
            <button
              key={skin}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={`状态样式 ${idx + 1}`}
              data-testid={`status-skin-option-${skin}`}
              data-status-skin-option={skin}
              className={`si-skin-tile${selected ? " is-selected" : ""}`}
              onClick={() => updateSettings({ statusIndicatorSkin: skin })}
            >
              <span className="si-skin-slot">
                <StatusIndicatorGlyph kind="working" skin={skin} decorative />
              </span>
              <span className="si-skin-slot">
                <StatusIndicatorGlyph kind="done" skin={skin} decorative />
              </span>
              <span className="si-skin-slot">
                <StatusIndicatorGlyph kind="blocked" skin={skin} compact decorative />
              </span>
              <span className="si-skin-slot">
                <StatusIndicatorGlyph kind="idle" skin={skin} decorative />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
