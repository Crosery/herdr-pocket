import { useEffect, useMemo, useRef, useState } from "react";
import type { BrowserCursorOverlay, BrowserSpaceOwnership } from "@herdr-pocket/protocol";
import { logCursorEvent } from "../lib/browserDiagTelemetry";
import type { ContainedFrameRect } from "../lib/portalStageCoords";
import "../styles/ai-browser.css";

export const AI_CURSOR_STALE_MS = 5_500;
const TRAIL_MAX_POINTS = 5;
const TRAIL_POINT_MAX_AGE_MS = 2_600;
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
}

export type CursorOpKind = "click" | "dblclick" | "type" | "scroll" | "drag" | "hover" | "move";

interface TrailPoint {
  nx: number;
  ny: number;
  at: number;
}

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
  if (op === "click" || op === "mouse_click" || op === "tap" || op === "select" || op === "upload") return "click";
  if (op === "fill" || op === "type" || op === "inserttext" || op === "press" || op === "focus") return "type";
  if (op === "scroll" || op === "wheel") return "scroll";
  if (op === "drag" || op === "drag_and_drop" || op === "draganddrop") return "drag";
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
 * finite, fresh (`<= 5500ms`) cursor payload and `!hidden`.
 */
export function isAiCursorOverlayVisible(args: {
  cursor?: BrowserCursorOverlay;
  ownership?: BrowserSpaceOwnership;
  hidden?: boolean;
  nowMs?: number;
}): boolean {
  if (args.hidden) return false;
  if (args.ownership !== "agentWorking") return false;
  const c = args.cursor;
  if (!c) return false;
  if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(c.at)) return false;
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
 * Unified Virtual AI Cursor + Motion Trail + Target Spotlight + Operation Feedback
 * shared across all 3 AI Browser surfaces (`full` tab pane, `pip` floating window,
 * and `hub` preview cards).
 */
export function AiBrowserCursorOverlay({
  cursor,
  ownership,
  stageRect,
  surface,
  spaceId,
  portalId,
  pageKey,
  hidden = false,
}: AiBrowserCursorOverlayProps) {
  const [docHidden, setDocHidden] = useState<boolean>(
    typeof document !== "undefined" ? Boolean(document.hidden) : false,
  );
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [trail, setTrail] = useState<TrailPoint[]>([]);

  // Telemetry & state-transition refs
  const wasVisibleRef = useRef(false);
  const prevPageKeyRef = useRef(pageKey);
  const prevScopeKeyRef = useRef(`${spaceId ?? ""}\u0000${portalId ?? ""}`);
  const nonWorkingEnteredAtRef = useRef<number | null>(
    ownership && ownership !== "agentWorking" ? Date.now() : null,
  );
  const lastInvalidCursorAtRef = useRef<number>(-1);
  const lastMoveTelemetryAtRef = useRef<number>(0);
  const movesInWindowRef = useRef<number>(0);
  const lastBurstTelemetryAtRef = useRef<number>(0);
  const lastRecordedCursorSigRef = useRef<string>("");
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

  // Auto-fade expiration timer for cursor freshness
  useEffect(() => {
    if (!cursor || ownership !== "agentWorking" || hidden || docHidden) return;
    const now = Date.now();
    setNowTick(now);
    const elapsed = Math.max(0, now - cursor.at);
    const remaining = AI_CURSOR_STALE_MS - elapsed;
    if (remaining <= 0) return;
    const timer = setTimeout(() => {
      setNowTick(Date.now());
    }, remaining + 32);
    return () => clearTimeout(timer);
  }, [cursor?.at, docHidden, hidden, ownership]);

  const effectiveHidden = hidden || docHidden;
  const visible = isAiCursorOverlayVisible({
    cursor,
    ownership,
    hidden: effectiveHidden,
    nowMs: nowTick,
  });

  const projected = useMemo(() => {
    if (!visible || !cursor) return null;
    return projectCursorToStage(cursor, stageRect, surface);
  }, [cursor, stageRect, surface, visible]);

  // Immediately clear trail & suppress on ownership exit, pageKey switch, space switch, or expiry
  useEffect(() => {
    const scopeKey = `${spaceId ?? ""}\u0000${portalId ?? ""}`;
    const pageChanged = prevPageKeyRef.current !== pageKey;
    const scopeChanged = prevScopeKeyRef.current !== scopeKey;
    prevPageKeyRef.current = pageKey;
    prevScopeKeyRef.current = scopeKey;

    if (!visible || !projected || !cursor || pageChanged || scopeChanged) {
      lastRecordedCursorSigRef.current = "";
      setTrail((prev) => (prev.length === 0 ? prev : []));
      if (!visible || !projected || !cursor) return;
    }

    const sig = `${cursor.at}:${projected.nx.toFixed(4)}:${projected.ny.toFixed(4)}:${projected.opKind}`;
    if (lastRecordedCursorSigRef.current === sig) return;
    lastRecordedCursorSigRef.current = sig;

    setTrail((prev) => {
      const base = prev.filter((pt) => cursor.at - pt.at <= TRAIL_POINT_MAX_AGE_MS);
      const next = base.slice();
      if (projected.from) {
        const last = next[next.length - 1];
        if (!last || Math.hypot(last.nx - projected.from.nx, last.ny - projected.from.ny) > 0.004) {
          next.push({ nx: projected.from.nx, ny: projected.from.ny, at: Math.max(0, cursor.at - 120) });
        }
      }
      const tail = next[next.length - 1];
      if (!tail || Math.hypot(tail.nx - projected.nx, tail.ny - projected.ny) >= 0.002) {
        next.push({ nx: projected.nx, ny: projected.ny, at: cursor.at });
      } else {
        next[next.length - 1] = { nx: projected.nx, ny: projected.ny, at: cursor.at };
      }
      return next.length > TRAIL_MAX_POINTS ? next.slice(-TRAIL_MAX_POINTS) : next;
    });
  }, [cursor, pageKey, portalId, projected, spaceId, visible]);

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
          detail: `trail=${trail.length}`,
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
  }, [cursor, ownership, portalId, projected, spaceId, surface, trail.length, visible]);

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
  const stageTop = safeFinite(stageRect.top, 0);
  const stageW = stageRect.width;
  const stageH = stageRect.height;

  // Build projected trail polyline points (prepend drag origin if SSR/first render has no history yet)
  const renderedTrail: Array<{ x: number; y: number }> = [];
  if (trail.length >= 2) {
    for (const pt of trail) {
      renderedTrail.push({
        x: stageLeft + pt.nx * stageW,
        y: stageTop + pt.ny * stageH,
      });
    }
  } else if (projected.from) {
    renderedTrail.push({ x: projected.from.x, y: projected.from.y });
    renderedTrail.push({ x: projected.x, y: projected.y });
  }

  const pointerScale = surface === "hub" ? 0.72 : surface === "pip" ? 0.84 : 1;
  const ptrW = Math.round(20 * pointerScale);
  const ptrH = Math.round(22 * pointerScale);
  const flipPillLeft = projected.x > stageLeft + stageW - (surface === "pip" ? 96 : 136);
  const dragOrigin =
    projected.opKind === "drag"
      ? projected.from ?? (renderedTrail.length >= 2 ? renderedTrail[0] : undefined)
      : undefined;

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

      {renderedTrail.length >= 2 || dragOrigin ? (
        <svg className="aib-ghost-trail" aria-hidden="true">
          {renderedTrail.length >= 2
            ? renderedTrail.slice(1).map((pt, idx) => {
                const prev = renderedTrail[idx]!;
                const t = (idx + 1) / (renderedTrail.length - 1);
                const strokeWidth = (surface === "hub" ? 1.2 : 1.5) + t * (surface === "full" ? 2.1 : 1.4);
                const opacity = Number((0.14 + t * 0.52).toFixed(2));
                const strokeToken =
                  t > 0.66 ? "var(--syn-tag)" : t > 0.33 ? "var(--lav)" : "var(--sky-text)";
                return (
                  <line
                    key={`seg-${idx}`}
                    x1={prev.x}
                    y1={prev.y}
                    x2={pt.x}
                    y2={pt.y}
                    stroke={strokeToken}
                    strokeOpacity={opacity}
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                  />
                );
              })
            : null}
          {renderedTrail.slice(0, -1).map((pt, idx) => {
            const t = (idx + 1) / renderedTrail.length;
            return (
              <circle
                key={`dot-${idx}`}
                cx={pt.x}
                cy={pt.y}
                r={surface === "hub" ? 1.5 : 2 + t * 1.1}
                fill="var(--lav)"
                fillOpacity={Number((0.18 + t * 0.38).toFixed(2))}
              />
            );
          })}
          {dragOrigin ? (
            <>
              <circle
                cx={dragOrigin.x}
                cy={dragOrigin.y}
                r={surface === "hub" ? 2.5 : 3.5}
                fill="var(--surface)"
                stroke="var(--syn-tag)"
                strokeWidth={1.6}
              />
              <line
                className="aib-ghost-drag-line"
                x1={dragOrigin.x}
                y1={dragOrigin.y}
                x2={projected.x}
                y2={projected.y}
                stroke="var(--primary)"
                strokeWidth={surface === "hub" ? 1.4 : 2}
                strokeDasharray="5 4"
                strokeLinecap="round"
              />
            </>
          ) : null}
        </svg>
      ) : null}

      {projected.opKind === "click" ? (
        <span
          key={`click-${cursor.at}`}
          className="aib-ghost-ripple"
          style={{ left: `${projected.x}px`, top: `${projected.y}px` }}
        />
      ) : null}

      {projected.opKind === "dblclick" ? (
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
        <svg width={ptrW} height={ptrH} viewBox="0 0 20 22" fill="none" className="aib-ghost-svg">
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
