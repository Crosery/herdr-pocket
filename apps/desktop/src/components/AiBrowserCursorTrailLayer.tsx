import { useEffect, useLayoutEffect, useRef } from "react";
import type { BrowserSpaceOwnership } from "@herdr-pocket/protocol";
import type { ContainedFrameRect } from "../lib/portalStageCoords";
import {
  classifyCursorOp,
  isAiCursorOverlayVisible,
  projectCursorToStage,
  type AiBrowserCursorInput,
  type AiBrowserCursorSurface,
  type CursorOpKind,
} from "./AiBrowserCursorOverlay";

/** Maximum recent cursor waypoints retained in the continuous canvas trail buffer. */
export const CURSOR_TRAIL_MAX_POINTS = 28;
/** Duration (ms) a motion ribbon stays at vivid active opacity before settling into calm resting visibility while working. */
export const CURSOR_TRAIL_HOLD_MS = 2_400;
/** Ephemeral comet-tail fade duration (ms) in live workspace surfaces so stopped cursors clear cleanly to 0 idle CPU. */
export const CURSOR_TRAIL_EPHEMERAL_HOLD_MS = 750;
/** Calm resting opacity floor retained across 3-10s+ LLM thinking gaps while `ownership === "agentWorking"`. */
export const CURSOR_TRAIL_RESTING_FLOOR = 0.34;
/** Duration (ms) for expanding canvas click / double-click ripple rings. */
export const CURSOR_TRAIL_RIPPLE_MS = 520;
/** Backdated timestamp offset (ms) for synthetic drag/click origin hops so segments ease smoothly into the head point. */
const CURSOR_TRAIL_ORIGIN_OFFSET_MS = 60;
/** Stagger delay (ms) between the primary and secondary rings of a double-click ripple. */
const CURSOR_TRAIL_DOUBLE_RING_DELAY_MS = 120;
/** Minimum normalized travel distance required to record an intermediate drag/motion hop. */
const CURSOR_TRAIL_MIN_DELTA = 1e-4;
/** Default Herdr Pocket primary pink accent used when CSS custom properties are unavailable (e.g. offscreen canvas tests). */
const DEFAULT_TRAIL_ACCENT = "#ec4899";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface CursorTrailPoint {
  nx: number;
  ny: number;
  at: number;
  op: CursorOpKind;
}

export interface CursorTrailRipple {
  nx: number;
  ny: number;
  at: number;
  double?: boolean;
}

export interface AiBrowserCursorTrailLayerProps {
  cursor?: AiBrowserCursorInput;
  ownership?: BrowserSpaceOwnership;
  stageRect: ContainedFrameRect;
  surface: AiBrowserCursorSurface;
  spaceId?: string;
  portalId?: string;
  pageKey?: string;
  /** Optional active page URL; changing URL clears stale cross-page trails cleanly even within the same tab label. */
  pageUrl?: string;
  hidden?: boolean;
  /**
   * When false, renders a motion-only ephemeral comet tail that fades smoothly to opacity 0
   * once the cursor stops moving (stopping rAF completely at rest) while the ghost pointer stays visible.
   * Defaults to `true` for standalone legacy component callers.
   */
  persistWhileWorking?: boolean;
  /** Optional override for the motion comet tail hold/fade duration (ms). */
  trailHoldMs?: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

/**
 * Pure helper appending a new cursor waypoint (and optional drag/click origin) into a bounded
 * waypoint ring while retaining the recent motion polyline throughout `agentWorking` thinking gaps.
 */
export function pushCursorTrailWaypoint(
  prevPoints: readonly CursorTrailPoint[],
  next: {
    nx: number;
    ny: number;
    fromNx?: number;
    fromNy?: number;
    at: number;
    op: CursorOpKind;
  },
  nowMs = next.at,
  opts?: { persistWhileWorking?: boolean; trailHoldMs?: number },
): CursorTrailPoint[] {
  const persistWhileWorking = opts?.persistWhileWorking ?? true;
  const effectiveHoldMs =
    typeof opts?.trailHoldMs === "number" && Number.isFinite(opts.trailHoldMs) && opts.trailHoldMs > 0
      ? opts.trailHoldMs
      : CURSOR_TRAIL_HOLD_MS;
  const nx = clamp01(next.nx);
  const ny = clamp01(next.ny);
  const at = Number.isFinite(next.at) ? next.at : nowMs;
  const retained = persistWhileWorking
    ? prevPoints
    : prevPoints.filter((pt) => nowMs - pt.at <= effectiveHoldMs);
  const out = [...retained];

  if (
    typeof next.fromNx === "number" &&
    typeof next.fromNy === "number" &&
    Number.isFinite(next.fromNx) &&
    Number.isFinite(next.fromNy)
  ) {
    const fnx = clamp01(next.fromNx);
    const fny = clamp01(next.fromNy);
    const last = out[out.length - 1];
    const farFromLast =
      !last || Math.hypot(fnx - last.nx, fny - last.ny) > CURSOR_TRAIL_MIN_DELTA;
    const farFromNext = Math.hypot(nx - fnx, ny - fny) > CURSOR_TRAIL_MIN_DELTA;
    if (farFromLast && farFromNext) {
      out.push({ nx: fnx, ny: fny, at: Math.max(0, at - CURSOR_TRAIL_ORIGIN_OFFSET_MS), op: "move" });
    }
  }

  const tail = out[out.length - 1];
  const samePos =
    tail !== undefined && Math.hypot(nx - tail.nx, ny - tail.ny) <= CURSOR_TRAIL_MIN_DELTA;
  if (samePos && tail) {
    out[out.length - 1] = { nx, ny, at, op: next.op };
  } else {
    out.push({ nx, ny, at, op: next.op });
  }

  if (out.length > CURSOR_TRAIL_MAX_POINTS) {
    return out.slice(out.length - CURSOR_TRAIL_MAX_POINTS);
  }
  return out;
}

/**
 * Computes segment opacity for a trail ribbon segment based on age and position along the path.
 * When `persistWhileWorking` is true (default), smoothly eases from vivid active opacity down
 * to `CURSOR_TRAIL_RESTING_FLOOR` so the bounded recent polyline stays calmly visible across
 * 3-10s+ LLM thinking gaps without vanishing.
 */
export function resolveTrailSegmentAlpha(
  ageMs: number,
  progress01: number,
  persistWhileWorking = true,
  trailHoldMs = CURSOR_TRAIL_HOLD_MS,
): number {
  const holdMs = Number.isFinite(trailHoldMs) && trailHoldMs > 0 ? trailHoldMs : CURSOR_TRAIL_HOLD_MS;
  const safeAge = Math.max(0, Number.isFinite(ageMs) ? ageMs : holdMs);
  const decayProgress = Math.min(1, safeAge / holdMs);
  const timeFactor = persistWhileWorking
    ? CURSOR_TRAIL_RESTING_FLOOR + (1 - CURSOR_TRAIL_RESTING_FLOOR) * (1 - decayProgress)
    : Math.pow(Math.max(0, 1 - decayProgress), 1.6);
  const tailFactor = 0.16 + 0.84 * clamp01(progress01);
  return Math.max(0, Math.min(1, timeFactor * tailFactor));
}

function resolvePrimaryCssColor(canvas: HTMLCanvasElement): string {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") {
    return DEFAULT_TRAIL_ACCENT;
  }
  try {
    const raw = getComputedStyle(canvas).getPropertyValue("--primary").trim();
    if (raw) return raw;
    const rootRaw = getComputedStyle(document.documentElement).getPropertyValue("--primary").trim();
    if (rootRaw) return rootRaw;
  } catch {
    // ignore
  }
  return DEFAULT_TRAIL_ACCENT;
}

/**
 * Pure Canvas 2D renderer for the continuous AI cursor motion ribbon, live anchor halo,
 * and expanding click/dblclick ripple rings. Returns `true` when additional animation frames
 * are still active (e.g. active decay ramp or expanding ripple).
 */
export function drawCursorTrailFrame(
  ctx: CanvasRenderingContext2D,
  opts: {
    canvasWidth: number;
    canvasHeight: number;
    stageRect: ContainedFrameRect;
    points: readonly CursorTrailPoint[];
    ripples: readonly CursorTrailRipple[];
    nowMs: number;
    accentColor: string;
    surface: AiBrowserCursorSurface;
    persistWhileWorking?: boolean;
    trailHoldMs?: number;
  },
): { needsNextFrame: boolean; drewSegments: number; drewRipples: number } {
  const {
    canvasWidth,
    canvasHeight,
    stageRect,
    points,
    ripples,
    nowMs,
    accentColor,
    surface,
    persistWhileWorking = true,
    trailHoldMs = CURSOR_TRAIL_HOLD_MS,
  } = opts;
  const effectiveHoldMs = Number.isFinite(trailHoldMs) && trailHoldMs > 0 ? trailHoldMs : CURSOR_TRAIL_HOLD_MS;
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);

  if (
    !Number.isFinite(stageRect.width) ||
    !Number.isFinite(stageRect.height) ||
    stageRect.width <= 0 ||
    stageRect.height <= 0
  ) {
    return { needsNextFrame: false, drewSegments: 0, drewRipples: 0 };
  }

  const stageLeft = Number.isFinite(stageRect.left) ? stageRect.left : 0;
  const stageTop = Number.isFinite(stageRect.top) ? stageRect.top : 0;
  const scale = surface === "hub" ? 0.72 : surface === "pip" ? 0.85 : 1;

  const toCanvasPoint = (pt: { nx: number; ny: number }) => ({
    x: stageLeft + clamp01(pt.nx) * stageRect.width,
    y: stageTop + clamp01(pt.ny) * stageRect.height,
  });

  let needsNextFrame = false;
  let drewSegments = 0;
  let drewRipples = 0;

  const activePoints = persistWhileWorking
    ? points
    : points.filter((p) => nowMs - p.at <= effectiveHoldMs);
  const headPoint = persistWhileWorking
    ? (points[points.length - 1] ?? null)
    : (activePoints[activePoints.length - 1] ?? null);

  // 1. Continuous smooth motion comet-tail ribbon across recent waypoints
  if (activePoints.length >= 2) {
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const coords = activePoints.map(toCanvasPoint);
    for (let i = 1; i < coords.length; i += 1) {
      const prev = coords[i - 1]!;
      const curr = coords[i]!;
      const pt = activePoints[i]!;
      const age = Math.max(0, nowMs - pt.at);
      const progress = i / (coords.length - 1);
      const alpha = resolveTrailSegmentAlpha(age, progress, persistWhileWorking, effectiveHoldMs);
      if (alpha <= 0.015) continue;
      if (age < effectiveHoldMs) needsNextFrame = true;

      const midX = (prev.x + curr.x) * 0.5;
      const midY = (prev.y + curr.y) * 0.5;
      const prevMidX = i >= 2 ? (coords[i - 2]!.x + prev.x) * 0.5 : prev.x;
      const prevMidY = i >= 2 ? (coords[i - 2]!.y + prev.y) * 0.5 : prev.y;

      // Soft outer glow stroke (tapered comet tail: thin tail -> vivid head)
      ctx.beginPath();
      ctx.moveTo(prevMidX, prevMidY);
      ctx.quadraticCurveTo(prev.x, prev.y, i === coords.length - 1 ? curr.x : midX, i === coords.length - 1 ? curr.y : midY);
      ctx.strokeStyle = accentColor;
      ctx.globalAlpha = alpha * 0.32;
      ctx.lineWidth = (2.0 + progress * 4.8) * scale;
      ctx.stroke();

      // Vivid inner core ribbon
      ctx.beginPath();
      ctx.moveTo(prevMidX, prevMidY);
      ctx.quadraticCurveTo(prev.x, prev.y, i === coords.length - 1 ? curr.x : midX, i === coords.length - 1 ? curr.y : midY);
      ctx.strokeStyle = accentColor;
      ctx.globalAlpha = Math.min(0.92, alpha * 0.88);
      ctx.lineWidth = (1.0 + progress * 2.2) * scale;
      ctx.stroke();
      drewSegments += 1;
    }
    ctx.restore();
  }

  // 2. Subtle live cursor presence halo at the latest head waypoint
  // In ephemeral mode (`persistWhileWorking === false`), the halo fades cleanly to 0 with the tail so resting frames stay 100% clear.
  if (headPoint) {
    const headAge = Math.max(0, nowMs - headPoint.at);
    const haloFactor = persistWhileWorking ? 1 : Math.pow(Math.max(0, 1 - headAge / effectiveHoldMs), 1.6);
    if (haloFactor > 0.02) {
      if (!persistWhileWorking && headAge < effectiveHoldMs) needsNextFrame = true;
      const head = toCanvasPoint(headPoint);
      const haloRadius = 11 * scale;
      ctx.save();
      const grad = ctx.createRadialGradient(head.x, head.y, 1, head.x, head.y, haloRadius);
      grad.addColorStop(0, accentColor);
      grad.addColorStop(1, "rgba(236, 72, 153, 0)");
      ctx.fillStyle = grad;
      ctx.globalAlpha = 0.28 * haloFactor;
      ctx.beginPath();
      ctx.arc(head.x, head.y, haloRadius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  // 3. Expanding click / double-click ripple rings
  for (const r of ripples) {
    const elapsed = nowMs - r.at;
    if (elapsed < 0 || elapsed > CURSOR_TRAIL_RIPPLE_MS) continue;
    needsNextFrame = true;
    const center = toCanvasPoint(r);
    const ringDelays = r.double ? [0, CURSOR_TRAIL_DOUBLE_RING_DELAY_MS] : [0];
    for (const delay of ringDelays) {
      const localElapsed = elapsed - delay;
      const ringDur = CURSOR_TRAIL_RIPPLE_MS - delay;
      if (localElapsed < 0 || localElapsed > ringDur || ringDur <= 0) continue;
      const t = localElapsed / ringDur;
      const eased = 1 - Math.pow(1 - t, 3);
      const radius = (5 + eased * 21) * scale;
      const alpha = (1 - t) * 0.78;
      ctx.save();
      ctx.strokeStyle = accentColor;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = Math.max(1.2, (2.4 - t * 1.1) * scale);
      ctx.beginPath();
      ctx.arc(center.x, center.y, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
      drewRipples += 1;
    }
  }

  return { needsNextFrame, drewSegments, drewRipples };
}

/**
 * Sibling `<canvas>` layer mounted alongside `<AiBrowserCursorOverlay />` in Floating PiP
 * and full stage `renderStageOverlay`. Continuously records `(nx, ny, at, op)` cursor
 * waypoints while `ownership === "agentWorking"`, retains the bounded recent motion polyline
 * at a calm resting visibility across multi-second LLM thinking gaps, and keeps React 19
 * rendering 100% pure by confining all ref updates and canvas draws strictly to layout effects.
 */
export function AiBrowserCursorTrailLayer({
  cursor,
  ownership,
  stageRect,
  surface,
  spaceId,
  portalId,
  pageKey,
  pageUrl,
  hidden = false,
  persistWhileWorking = true,
  trailHoldMs = CURSOR_TRAIL_HOLD_MS,
}: AiBrowserCursorTrailLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pointsRef = useRef<CursorTrailPoint[]>([]);
  const ripplesRef = useRef<CursorTrailRipple[]>([]);
  const lastIdentityRef = useRef<string>("");
  const lastCursorKeyRef = useRef<string>("");
  const rafRef = useRef<number | null>(null);
  const stageRectRef = useRef<ContainedFrameRect>(stageRect);

  const visible = isAiCursorOverlayVisible({
    cursor,
    ownership,
    hidden,
    persistWhileWorking: true,
  });
  const activeWorking = visible && Boolean(cursor) && ownership === "agentWorking";
  const identity = `${portalId ?? ""}|${spaceId ?? ""}|${pageKey ?? ""}|${pageUrl ?? ""}`;

  useIsomorphicLayoutEffect(() => {
    stageRectRef.current = stageRect;

    const stopRaf = () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
      }
      rafRef.current = null;
    };

    if (lastIdentityRef.current !== identity) {
      lastIdentityRef.current = identity;
      pointsRef.current = [];
      ripplesRef.current = [];
      lastCursorKeyRef.current = "";
    }

    if (!activeWorking || !cursor) {
      pointsRef.current = [];
      ripplesRef.current = [];
      lastCursorKeyRef.current = "";
      stopRaf();
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.dataset.points = "0";
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
      return stopRaf;
    }

    const projected = projectCursorToStage(cursor, stageRect, surface);
    if (projected) {
      const opKind = classifyCursorOp(cursor.op);
      const cursorKey = `${cursor.at}|${projected.nx.toFixed(5)}|${projected.ny.toFixed(5)}|${opKind}`;
      if (lastCursorKeyRef.current !== cursorKey) {
        lastCursorKeyRef.current = cursorKey;
        const now = Date.now();
        pointsRef.current = pushCursorTrailWaypoint(
          pointsRef.current,
          {
            nx: projected.nx,
            ny: projected.ny,
            ...(projected.from ? { fromNx: projected.from.nx, fromNy: projected.from.ny } : {}),
            at: now,
            op: opKind,
          },
          now,
          { persistWhileWorking, trailHoldMs },
        );
        if (opKind === "click" || opKind === "dblclick") {
          ripplesRef.current = [
            ...ripplesRef.current.filter((r) => now - r.at <= CURSOR_TRAIL_RIPPLE_MS),
            { nx: projected.nx, ny: projected.ny, at: now, double: opKind === "dblclick" },
          ];
        }
      }
    }

    if (canvasRef.current) {
      canvasRef.current.dataset.points = String(pointsRef.current.length);
    }

    const paint = () => {
      rafRef.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = stageRectRef.current;
      const cssW = Math.max(
        1,
        Math.round(canvas.clientWidth || (rect.left + rect.width) || 1),
      );
      const cssH = Math.max(
        1,
        Math.round(canvas.clientHeight || (rect.top + rect.height) || 1),
      );
      const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
      const pxW = Math.max(1, Math.round(cssW * dpr));
      const pxH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const now = Date.now();
      ripplesRef.current = ripplesRef.current.filter((r) => now - r.at <= CURSOR_TRAIL_RIPPLE_MS);
      if (!persistWhileWorking) {
        pointsRef.current = pointsRef.current.filter((p) => now - p.at <= trailHoldMs);
        canvas.dataset.points = String(pointsRef.current.length);
      }
      const res = drawCursorTrailFrame(ctx, {
        canvasWidth: cssW,
        canvasHeight: cssH,
        stageRect: rect,
        points: pointsRef.current,
        ripples: ripplesRef.current,
        nowMs: now,
        accentColor: resolvePrimaryCssColor(canvas),
        surface,
        persistWhileWorking,
        trailHoldMs,
      });

      if (res.needsNextFrame && typeof requestAnimationFrame === "function") {
        rafRef.current = requestAnimationFrame(paint);
      }
    };

    stopRaf();
    paint();
    return stopRaf;
  }, [
    activeWorking,
    cursor?.at,
    cursor?.fromX,
    cursor?.fromY,
    cursor?.op,
    cursor?.viewportH,
    cursor?.viewportW,
    cursor?.x,
    cursor?.y,
    identity,
    persistWhileWorking,
    stageRect.height,
    stageRect.left,
    stageRect.scaleX,
    stageRect.scaleY,
    stageRect.top,
    stageRect.width,
    surface,
    trailHoldMs,
  ]);

  if (!activeWorking) {
    return null;
  }

  return (
    <canvas
      ref={canvasRef}
      className="aib-cursor-trail-canvas"
      data-testid="aib-cursor-trail-canvas"
      data-surface={surface}
      data-points={0}
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        zIndex: 5,
      }}
    />
  );
}
