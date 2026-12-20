import { useEffect, useMemo, useRef, useState } from "react";
import type { BrowserCursorOverlay, BrowserSpaceOwnership } from "@herdr-pocket/protocol";
import { logCursorEvent } from "../lib/browserDiagTelemetry";
import type { ContainedFrameRect } from "../lib/portalStageCoords";
import "../styles/ai-browser.css";

export const AI_CURSOR_STALE_MS = 5_500;
const MOVE_TELEMETRY_THROTTLE_MS = 500;
const BURST_TELEMETRY_THROTTLE_MS = 250;

export type AiBrowserCursorSurface = "full" | "pip" | "hub";

export type AiBrowserCursorInput = BrowserCursorOverlay & {
  fromX?: number;
  fromY?: number;
};

export interface AiBrowserCursorOverlayProps {
  cursor?: AiBrowserCursorInput;
  ownership?: BrowserSpaceOwnership;
  stageRect: ContainedFrameRect;
  surface: AiBrowserCursorSurface;
  spaceId?: string;
  portalId?: string;
  pageKey?: string;
  hidden?: boolean;
  /** Keep the virtual cursor persistently rendered while `ownership === "agentWorking"` (default `true`). */
  persistWhileWorking?: boolean;
}

export type CursorOpKind = "click" | "dblclick" | "type" | "scroll" | "drag" | "hover" | "move";

interface ProjectedCursor {
  nx: number;
  ny: number;
  x: number;
  y: number;
  from?: { nx: number; ny: number; x: number; y: number };
  box?: { left: number; top: number; width: number; height: number };
  opKind: CursorOpKind;
  label: string;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function safeFinite(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function classifyCursorOp(rawOp?: string): CursorOpKind {
  const op = (rawOp ?? "").trim().toLowerCase();
  if (!op) return "move";
  if (op === "dblclick" || op === "double_click" || op === "doubleclick") return "dblclick";
  if (
    op === "click" ||
    op === "mouse_click" ||
    op === "tap" ||
    op === "select" ||
    op === "upload" ||
    op === "perform_secondary_action" ||
    op === "right_click" ||
    op === "secondary"
  ) {
    return "click";
  }
  if (
    op === "fill" ||
    op === "type" ||
    op === "type_text" ||
    op === "input_text" ||
    op === "paste" ||
    op === "inserttext" ||
    op === "press" ||
    op === "press_key" ||
    op === "key" ||
    op === "set_value" ||
    op === "focus"
  ) {
    return "type";
  }
  if (op === "scroll" || op === "wheel") return "scroll";
  if (op === "drag" || op === "drag_and_drop" || op === "draganddrop" || op === "swipe") return "drag";
  if (op === "hover") return "hover";
  return "move";
}

function sanitizeCursorLabel(rawLabel: string | undefined, surface: AiBrowserCursorSurface): string {
  if (!rawLabel || surface === "hub") return "";
  const cleaned = rawLabel.replace(/[\r\n\t\u0000-\u001f]+/g, " ").trim();
  if (!cleaned) return "";
  const maxLen = surface === "pip" ? 18 : 34;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Pure visibility predicate shared between `AiBrowserCursorOverlay`, `AiBrowserTabPane`,
 * and `AiBrowserFloatingPiP`. Strictly permits rendering ONLY in `agentWorking` with a
 * finite, fresh (`<= 5500ms`) cursor payload (or persistently while `persistWhileWorking`
 * is true in `agentWorking`) and `!hidden`.
 */
export function isAiCursorOverlayVisible(args: {
  cursor?: BrowserCursorOverlay;
  ownership?: BrowserSpaceOwnership;
  hidden?: boolean;
  nowMs?: number;
  persistWhileWorking?: boolean;
}): boolean {
  if (args.hidden) return false;
  if (args.ownership !== "agentWorking") return false;
  const c = args.cursor;
  if (!c) return false;
  if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(c.at)) return false;
  if (args.persistWhileWorking) return true;
  const now = args.nowMs ?? Date.now();
  return now - c.at <= AI_CURSOR_STALE_MS;
}

/**
 * Projects a guest cursor payload (and optional spotlight box + drag origin) onto a
 * `ContainedFrameRect` (either `computePortalFrameRect` or `computeCoverFrameRect`).
 */
export function projectCursorToStage(
  cursor: AiBrowserCursorInput,
  stageRect: ContainedFrameRect,
  surface: AiBrowserCursorSurface = "full",
): ProjectedCursor | null {
  if (
    !Number.isFinite(stageRect.width) ||
    !Number.isFinite(stageRect.height) ||
    stageRect.width <= 0 ||
    stageRect.height <= 0
  ) {
    return null;
  }
  const left = safeFinite(stageRect.left, 0);
  const top = safeFinite(stageRect.top, 0);
  const scaleX = Number.isFinite(stageRect.scaleX) && stageRect.scaleX > 0 ? stageRect.scaleX : 1;
  const scaleY = Number.isFinite(stageRect.scaleY) && stageRect.scaleY > 0 ? stageRect.scaleY : 1;

  const vw =
    Number.isFinite(cursor.viewportW) && cursor.viewportW > 0
      ? cursor.viewportW
      : Math.max(1, stageRect.width / scaleX);
  const vh =
    Number.isFinite(cursor.viewportH) && cursor.viewportH > 0
      ? cursor.viewportH
      : Math.max(1, stageRect.height / scaleY);

  const nx = clamp01(safeFinite(cursor.x, 0) / vw);
  const ny = clamp01(safeFinite(cursor.y, 0) / vh);
  const x = left + nx * stageRect.width;
  const y = top + ny * stageRect.height;

  let from: ProjectedCursor["from"];
  if (
    typeof cursor.fromX === "number" &&
    typeof cursor.fromY === "number" &&
    Number.isFinite(cursor.fromX) &&
    Number.isFinite(cursor.fromY)
  ) {
    const fromNx = clamp01(cursor.fromX / vw);
    const fromNy = clamp01(cursor.fromY / vh);
    from = {
      nx: fromNx,
      ny: fromNy,
      x: left + fromNx * stageRect.width,
      y: top + fromNy * stageRect.height,
    };
  }

  let box: ProjectedCursor["box"];
  if (
    cursor.box &&
    Number.isFinite(cursor.box.x) &&
    Number.isFinite(cursor.box.y) &&
    Number.isFinite(cursor.box.width) &&
    Number.isFinite(cursor.box.height) &&
    cursor.box.width > 0 &&
    cursor.box.height > 0
  ) {
    const bx0 = clamp01(cursor.box.x / vw);
    const by0 = clamp01(cursor.box.y / vh);
    const bx1 = clamp01((cursor.box.x + cursor.box.width) / vw);
    const by1 = clamp01((cursor.box.y + cursor.box.height) / vh);
    const minBox = surface === "hub" ? 4 : 8;
    const rawW = (bx1 - bx0) * stageRect.width;
    const rawH = (by1 - by0) * stageRect.height;
    if (rawW > 0 || rawH > 0) {
      box = {
        left: left + bx0 * stageRect.width,
        top: top + by0 * stageRect.height,
        width: Math.max(minBox, rawW),
        height: Math.max(minBox, rawH),
      };
    }
  }

  return {
    nx,
    ny,
    x,
    y,
    ...(from ? { from } : {}),
    ...(box ? { box } : {}),
    opKind: classifyCursorOp(cursor.op),
    label: sanitizeCursorLabel(cursor.label, surface),
  };
}

function telemetrySurface(surface: AiBrowserCursorSurface): "tab" | "pip" | "hub" {
  return surface === "full" ? "tab" : surface;
}

/**
 * Unified Smooth Virtual AI Cursor + Target Spotlight + Click/Type/Scroll Feedback
 * shared across AI Browser (`full` tab pane, `pip` floating window, `hub` preview)
 * and OpenCU Computer Use stages. Renders ONLY the animated virtual pointer and
 * crisp click/action micro-animations (zero trail lines or drag polylines).
 */
export function AiBrowserCursorOverlay({
  cursor,
  ownership,
  stageRect,
  surface,
  spaceId,
  portalId,
  pageKey: _pageKey,
  hidden = false,
  persistWhileWorking = true,
}: AiBrowserCursorOverlayProps) {
  const [docHidden, setDocHidden] = useState<boolean>(
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  // Telemetry & state-transition refs
  const wasVisibleRef = useRef(false);
  const nonWorkingEnteredAtRef = useRef<number | null>(
    ownership && ownership !== "agentWorking" ? Date.now() : null,
  );
  const lastInvalidCursorAtRef = useRef<number>(-1);
  const lastMoveTelemetryAtRef = useRef<number>(0);
  const movesInWindowRef = useRef<number>(0);
  const lastBurstTelemetryAtRef = useRef<number>(0);
  const lastIdentityRef = useRef({ surface, spaceId, portalId });
  lastIdentityRef.current = { surface, spaceId, portalId };

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setDocHidden(Boolean(document.hidden));
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Track non-working transition timestamp for invariant violation telemetry
  useEffect(() => {
    if (ownership === "agentWorking") {
      nonWorkingEnteredAtRef.current = null;
    } else if (nonWorkingEnteredAtRef.current === null) {
      nonWorkingEnteredAtRef.current = Date.now();
    }
  }, [ownership]);

  // Auto-fade expiration timer for cursor freshness (disabled when `persistWhileWorking` keeps cursor visible during active work)
  useEffect(() => {
    if (persistWhileWorking || !cursor || ownership !== "agentWorking" || hidden || docHidden) return;
    const now = Date.now();
    setNowTick(now);
    const elapsed = Math.max(0, now - cursor.at);
    const remaining = AI_CURSOR_STALE_MS - elapsed;
    if (remaining <= 0) return;
    const timer = setTimeout(() => {
      setNowTick(Date.now());
    }, remaining + 32);
    return () => clearTimeout(timer);
  }, [cursor?.at, docHidden, hidden, ownership, persistWhileWorking]);

  const effectiveHidden = hidden || docHidden;
  const visible = isAiCursorOverlayVisible({
    cursor,
    ownership,
    hidden: effectiveHidden,
    nowMs: nowTick,
    persistWhileWorking,
  });

  const projected = useMemo(() => {
    if (!visible || !cursor) return null;
    return projectCursorToStage(cursor, stageRect, surface);
  }, [cursor, stageRect, surface, visible]);

  // Structured throttled telemetry (no-op in SSR)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const tSurface = telemetrySurface(surface);

    // Flag if a fresh cursor payload arrives *after* entering handoff or user takeover
    if (
      cursor &&
      (ownership === "agentHandoff" || ownership === "user") &&
      nonWorkingEnteredAtRef.current !== null &&
      cursor.at > nonWorkingEnteredAtRef.current + 120 &&
      lastInvalidCursorAtRef.current !== cursor.at
    ) {
      lastInvalidCursorAtRef.current = cursor.at;
      logCursorEvent({
        event: "invariant_violation",
        surface: tSurface,
        spaceId,
        portalId,
        ownership,
        count: 0,
        reason: "cursor_received_outside_agent_working",
      });
    }

    const isShowing = Boolean(visible && projected && cursor);
    if (isShowing && projected && cursor) {
      if (!wasVisibleRef.current) {
        wasVisibleRef.current = true;
        movesInWindowRef.current = 0;
        logCursorEvent({
          event: "appear",
          surface: tSurface,
          spaceId,
          portalId,
          op: projected.opKind,
          ownership: ownership ?? "agentWorking",
          x: Math.round(projected.x),
          y: Math.round(projected.y),
          detail: projected.box ? "box=1" : "box=0",
        });
      }

      movesInWindowRef.current += 1;
      const now = Date.now();
      if (now - lastMoveTelemetryAtRef.current >= MOVE_TELEMETRY_THROTTLE_MS) {
        const moves = movesInWindowRef.current;
        movesInWindowRef.current = 0;
        lastMoveTelemetryAtRef.current = now;
        logCursorEvent({
          event: "move",
          surface: tSurface,
          spaceId,
          portalId,
          op: projected.opKind,
          ownership: ownership ?? "agentWorking",
          x: Math.round(projected.x),
          y: Math.round(projected.y),
          count: moves,
          detail: `op=${projected.opKind}`,
        });
      }

      if (
        (projected.opKind === "click" ||
          projected.opKind === "dblclick" ||
          projected.opKind === "type" ||
          projected.opKind === "scroll" ||
          projected.opKind === "drag") &&
        now - lastBurstTelemetryAtRef.current >= BURST_TELEMETRY_THROTTLE_MS
      ) {
        lastBurstTelemetryAtRef.current = now;
        logCursorEvent({
          event: "click_burst",
          surface: tSurface,
          spaceId,
          portalId,
          op: projected.opKind,
          ownership: ownership ?? "agentWorking",
          x: Math.round(projected.x),
          y: Math.round(projected.y),
        });
      }
      return;
    }

    if (wasVisibleRef.current) {
      wasVisibleRef.current = false;
      const reason =
        ownership === "agentHandoff"
          ? "handoff"
          : ownership === "user"
            ? "user_takeover"
            : !cursor
              ? "finish"
              : Date.now() - cursor.at > AI_CURSOR_STALE_MS
                ? "stale_timeout"
                : "finish";
      logCursorEvent({
        event: "clear",
        surface: tSurface,
        spaceId,
        portalId,
        ownership,
        reason,
      });
    }
  }, [cursor, ownership, portalId, projected, spaceId, surface, visible]);

  // Emit clear on unmount if overlay was active
  useEffect(() => {
    return () => {
      if (typeof window === "undefined") return;
      if (wasVisibleRef.current) {
        wasVisibleRef.current = false;
        const id = lastIdentityRef.current;
        logCursorEvent({
          event: "clear",
          surface: telemetrySurface(id.surface),
          spaceId: id.spaceId,
          portalId: id.portalId,
          reason: "unmount",
        });
      }
    };
  }, []);

  // Hard invariant guard: never paint outside agentWorking
  if (!visible || !projected || !cursor || ownership !== "agentWorking") {
    return null;
  }

  const stageLeft = safeFinite(stageRect.left, 0);
  const stageW = stageRect.width;

  const pointerScale = surface === "hub" ? 0.72 : surface === "pip" ? 0.84 : 1;
  const ptrW = Math.round(20 * pointerScale);
  const ptrH = Math.round(22 * pointerScale);
  const flipPillLeft = projected.x > stageLeft + stageW - (surface === "pip" ? 96 : 136);
  const isClickOp = projected.opKind === "click";
  const isDblClickOp = projected.opKind === "dblclick";
  const pointerSvgKey = isClickOp || isDblClickOp ? `ptr-${projected.opKind}-${cursor.at}` : "ptr";

  return (
    <div
      className={`aib-ghost-layer is-surface-${surface}`}
      data-surface={surface}
      data-op={projected.opKind}
      aria-hidden="true"
    >
      {projected.box ? (
        <div
          className="aib-ghost-box"
          style={{
            left: `${projected.box.left}px`,
            top: `${projected.box.top}px`,
            width: `${projected.box.width}px`,
            height: `${projected.box.height}px`,
          }}
        />
      ) : null}

      {isClickOp ? (
        <span
          key={`click-${cursor.at}`}
          className="aib-ghost-click-wrap"
          style={{ left: `${projected.x}px`, top: `${projected.y}px` }}
        >
          <span className="aib-ghost-ripple is-outer" />
          <span className="aib-ghost-ripple is-inner" />
        </span>
      ) : null}

      {isDblClickOp ? (
        <span
          key={`dbl-${cursor.at}`}
          className="aib-ghost-dbl-wrap"
          style={{ left: `${projected.x}px`, top: `${projected.y}px` }}
        >
          <span className="aib-ghost-ripple is-dbl-1" />
          <span className="aib-ghost-ripple is-dbl-2" />
        </span>
      ) : null}

      {projected.opKind === "scroll" ? (
        <span
          key={`scroll-${cursor.at}`}
          className="aib-ghost-scroll"
          style={{ left: `${projected.x}px`, top: `${projected.y}px` }}
        >
          <svg width="14" height="18" viewBox="0 0 14 18" fill="none">
            <path
              d="M3.5 6.5L7 3L10.5 6.5M3.5 11.5L7 15L10.5 11.5"
              stroke="var(--primary)"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      ) : null}

      <div
        className={`aib-ghost-pointer${flipPillLeft ? " is-pill-left" : ""}`}
        style={{
          left: `${projected.x}px`,
          top: `${projected.y}px`,
        }}
      >
        <svg
          key={pointerSvgKey}
          width={ptrW}
          height={ptrH}
          viewBox="0 0 20 22"
          fill="none"
          className={`aib-ghost-svg${isClickOp ? " is-pressing" : ""}${isDblClickOp ? " is-dblpress" : ""}`}
        >
          <path
            d="M2.5 1.8L17.4 10.6L10.3 12.1L7.3 19.2L2.5 1.8Z"
            fill="var(--primary)"
            stroke="var(--surface)"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
        {projected.opKind === "type" ? (
          <span key={`type-${cursor.at}`} className="aib-ghost-typing">
            <span />
            <span />
            <span />
          </span>
        ) : null}
        {projected.label && surface !== "hub" ? (
          <span className="aib-ghost-pill">{projected.label}</span>
        ) : null}
      </div>
    </div>
  );
}
