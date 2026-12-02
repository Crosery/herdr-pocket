/**
 * Pure-logic browser screenshot markup engine.
 *
 * Zero React/JSX imports and zero required DOM globals so both the desktop
 * React overlay and Node test runners can import and execute it directly.
 */

// ---------------------------------------------------------------------------
// Data Types
// ---------------------------------------------------------------------------

export interface MarkupPoint {
  x: number;
  y: number;
}

export interface MarkupRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type MarkupTool =
  | "pen"
  | "highlight"
  | "arrow"
  | "rect"
  | "ellipse"
  | "text"
  | "eraser";

export type MarkupDrawableTool = Exclude<MarkupTool, "eraser">;

export interface PenShape {
  id: string;
  kind: "pen";
  color: string;
  width: number;
  points: MarkupPoint[];
}

export interface HighlightShape {
  id: string;
  kind: "highlight";
  color: string;
  width: number;
  points: MarkupPoint[];
}

export interface ArrowShape {
  id: string;
  kind: "arrow";
  color: string;
  width: number;
  from: MarkupPoint;
  to: MarkupPoint;
}

export interface RectShape {
  id: string;
  kind: "rect";
  color: string;
  width: number;
  from: MarkupPoint;
  to: MarkupPoint;
}

export interface EllipseShape {
  id: string;
  kind: "ellipse";
  color: string;
  width: number;
  from: MarkupPoint;
  to: MarkupPoint;
}

export interface TextShape {
  id: string;
  kind: "text";
  color: string;
  fontSize: number;
  at: MarkupPoint;
  text: string;
}

export type MarkupShape =
  | PenShape
  | HighlightShape
  | ArrowShape
  | RectShape
  | EllipseShape
  | TextShape;

export type MarkupDragShape = Exclude<MarkupShape, TextShape>;

export interface MarkupDocument {
  shapes: MarkupShape[];
  past: MarkupShape[][];
  future: MarkupShape[][];
}

export type MarkupGesture =
  | {
      kind: "draw";
      pointerId: number;
      shape: MarkupDragShape;
    }
  | {
      kind: "erase";
      pointerId: number;
      origin: MarkupPoint;
      phase: "pressed" | "dragging";
      last: MarkupPoint;
      erasedIds: Set<string>;
    };

export interface PendingTextEdit {
  x: number;
  y: number;
  initial: string;
}

export interface MarkupSessionState {
  doc: MarkupDocument;
  gesture: MarkupGesture | null;
  pendingText: PendingTextEdit | null;
}

export type TextInkBoxMeasurer = (shape: TextShape) => MarkupRect | null;

export interface TextInkMetrics {
  actualBoundingBoxLeft: number;
  actualBoundingBoxRight: number;
  actualBoundingBoxAscent: number;
  actualBoundingBoxDescent: number;
}

export interface MarkupCanvas2DContext {
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  strokeStyle: string | CanvasGradient | CanvasPattern;
  fillStyle: string | CanvasGradient | CanvasPattern;
  lineWidth: number;
  globalAlpha: number;
  font: string;
  textBaseline: CanvasTextBaseline;
  save(): void;
  restore(): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  ellipse(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
  ): void;
  stroke(): void;
  fill(): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  strokeText(text: string, x: number, y: number): void;
  fillText(text: string, x: number, y: number): void;
  measureText?(text: string): TextInkMetrics;
}

export interface DownscaledExportParams {
  cssWidth: number;
  cssHeight: number;
  outputScale: number;
  maxPixels?: number;
  maxBytes?: number;
  encodeAtScale: (
    width: number,
    height: number,
    stepFactor: number,
  ) => Promise<string> | string;
}

export interface DownscaledExportResult {
  dataUrl: string;
  mimeType: "image/png";
  width: number;
  height: number;
  byteLength: number;
  stepFactor: number;
}

// ---------------------------------------------------------------------------
// Exported Constants
// ---------------------------------------------------------------------------

export const MARKUP_TOOLS = [
  "pen",
  "highlight",
  "arrow",
  "rect",
  "ellipse",
  "text",
  "eraser",
] as const;

export const MARKUP_COLORS = [
  "#ef4444",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#3b82f6",
  "#111827",
  "#ffffff",
] as const;

export const MARKUP_DEFAULT_COLOR = "#ef4444";

export const MARKUP_STROKE_WIDTHS = [2, 4, 8] as const;

export const MARKUP_DEFAULT_STROKE_WIDTH = 4;

export const MARKUP_FONT_SIZES = [14, 18, 24, 32, 48] as const;

export const MARKUP_DEFAULT_FONT_SIZE = 18;

export const MARKUP_HIGHLIGHT_ALPHA = 0.35;

export const MARKUP_HIGHLIGHT_WIDTH_MULTIPLIER = 4;

export const MARKUP_ARROW_HEAD_ANGLE_RAD = 0.45;

export const MARKUP_ERASER_HIT_RADIUS = 8;

export const MARKUP_ERASER_DRAG_THRESHOLD = 4;

export const MARKUP_DPR_MIN = 1;

export const MARKUP_DPR_MAX = 4;

export const MARKUP_DOWNSCALE_STEPS = [1, 0.85, 0.7, 0.55, 0.4, 0.3] as const;

export const MARKUP_FONT_FAMILY =
  'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

// ---------------------------------------------------------------------------
// Internal Clone & Geometry Helpers
// ---------------------------------------------------------------------------

function clonePoint(pt: MarkupPoint): MarkupPoint {
  return { x: pt.x, y: pt.y };
}

function cloneShape<T extends MarkupShape>(shape: T): T {
  switch (shape.kind) {
    case "pen":
    case "highlight":
      return {
        ...shape,
        points: shape.points.map(clonePoint),
      } as T;
    case "arrow":
    case "rect":
    case "ellipse":
      return {
        ...shape,
        from: clonePoint(shape.from),
        to: clonePoint(shape.to),
      } as T;
    case "text":
      return {
        ...shape,
        at: clonePoint(shape.at),
      } as T;
  }
}

function isFinitePoint(pt: MarkupPoint): boolean {
  return Number.isFinite(pt.x) && Number.isFinite(pt.y);
}

function pointToSegmentDistance(p: MarkupPoint, a: MarkupPoint, b: MarkupPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

function orient2d(p: MarkupPoint, q: MarkupPoint, r: MarkupPoint): number {
  return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
}

function onCollinearSegment(p: MarkupPoint, q: MarkupPoint, r: MarkupPoint): boolean {
  return (
    q.x >= Math.min(p.x, r.x) &&
    q.x <= Math.max(p.x, r.x) &&
    q.y >= Math.min(p.y, r.y) &&
    q.y <= Math.max(p.y, r.y)
  );
}

function segmentsIntersect(
  a1: MarkupPoint,
  a2: MarkupPoint,
  b1: MarkupPoint,
  b2: MarkupPoint,
): boolean {
  const o1 = orient2d(a1, a2, b1);
  const o2 = orient2d(a1, a2, b2);
  const o3 = orient2d(b1, b2, a1);
  const o4 = orient2d(b1, b2, a2);

  if (
    ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) &&
    ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))
  ) {
    return true;
  }
  if (o1 === 0 && onCollinearSegment(a1, b1, a2)) return true;
  if (o2 === 0 && onCollinearSegment(a1, b2, a2)) return true;
  if (o3 === 0 && onCollinearSegment(b1, a1, b2)) return true;
  if (o4 === 0 && onCollinearSegment(b1, a2, b2)) return true;
  return false;
}

function segmentToSegmentDistance(
  a1: MarkupPoint,
  a2: MarkupPoint,
  b1: MarkupPoint,
  b2: MarkupPoint,
): number {
  if (segmentsIntersect(a1, a2, b1, b2)) {
    return 0;
  }
  return Math.min(
    pointToSegmentDistance(a1, b1, b2),
    pointToSegmentDistance(a2, b1, b2),
    pointToSegmentDistance(b1, a1, a2),
    pointToSegmentDistance(b2, a1, a2),
  );
}

function hitTestPolyline(
  points: readonly MarkupPoint[],
  a: MarkupPoint,
  b: MarkupPoint,
  radius: number,
  closed = false,
): boolean {
  if (points.length === 0) return false;
  if (points.length === 1) {
    return pointToSegmentDistance(points[0]!, a, b) <= radius;
  }
  for (let i = 0; i < points.length - 1; i += 1) {
    if (segmentToSegmentDistance(a, b, points[i]!, points[i + 1]!) <= radius) {
      return true;
    }
  }
  if (closed && points.length >= 3) {
    if (segmentToSegmentDistance(a, b, points[points.length - 1]!, points[0]!) <= radius) {
      return true;
    }
  }
  return false;
}

function pointInRect(pt: MarkupPoint, rect: MarkupRect): boolean {
  return (
    pt.x >= rect.x &&
    pt.x <= rect.x + rect.width &&
    pt.y >= rect.y &&
    pt.y <= rect.y + rect.height
  );
}

function rectPerimeterPoints(rect: MarkupRect): [MarkupPoint, MarkupPoint, MarkupPoint, MarkupPoint] {
  return [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x + rect.width, y: rect.y + rect.height },
    { x: rect.x, y: rect.y + rect.height },
  ];
}

// ---------------------------------------------------------------------------
// Geometry, Styling & Canvas2D Rendering Functions
// ---------------------------------------------------------------------------

export function normalizeRect(from: MarkupPoint, to: MarkupPoint): MarkupRect {
  return {
    x: Math.min(from.x, to.x),
    y: Math.min(from.y, to.y),
    width: Math.abs(to.x - from.x),
    height: Math.abs(to.y - from.y),
  };
}

export function arrowHeadLength(strokeWidth: number): number {
  return Math.max(10, strokeWidth * 3.5);
}

export function computeArrowHead(
  from: MarkupPoint,
  to: MarkupPoint,
  strokeWidth: number,
): { tip: MarkupPoint; left: MarkupPoint; right: MarkupPoint } | null {
  if (from.x === to.x && from.y === to.y) {
    return null;
  }
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const len = arrowHeadLength(strokeWidth);
  const leftAngle = angle + Math.PI - MARKUP_ARROW_HEAD_ANGLE_RAD;
  const rightAngle = angle + Math.PI + MARKUP_ARROW_HEAD_ANGLE_RAD;
  return {
    tip: { x: to.x, y: to.y },
    left: {
      x: to.x + Math.cos(leftAngle) * len,
      y: to.y + Math.sin(leftAngle) * len,
    },
    right: {
      x: to.x + Math.cos(rightAngle) * len,
      y: to.y + Math.sin(rightAngle) * len,
    },
  };
}

export function highlightStrokeWidth(strokeWidth: number): number {
  return strokeWidth * MARKUP_HIGHLIGHT_WIDTH_MULTIPLIER;
}

export function dotRadius(strokeWidth: number): number {
  return Math.max(strokeWidth / 2, 1);
}

export function textHaloWidth(fontSize: number): number {
  return Math.max(fontSize / 6, 2);
}

export function textHaloColor(fillColor: string): string {
  return fillColor.trim().toLowerCase() === "#ffffff"
    ? "rgba(0,0,0,0.65)"
    : "rgba(255,255,255,0.85)";
}

export function computeTextInkBox(shape: TextShape, metrics: TextInkMetrics): MarkupRect {
  const halo = textHaloWidth(shape.fontSize);
  return {
    x: shape.at.x - metrics.actualBoundingBoxLeft - halo / 2,
    y: shape.at.y - metrics.actualBoundingBoxAscent - halo / 2,
    width: metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight + halo,
    height: metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent + halo,
  };
}

export function createCanvasTextInkBoxMeasurer(ctx: MarkupCanvas2DContext): TextInkBoxMeasurer {
  return (shape: TextShape): MarkupRect | null => {
    if (!ctx.measureText || shape.text.trim().length === 0) return null;
    ctx.save();
    try {
      ctx.font = `600 ${shape.fontSize}px ${MARKUP_FONT_FAMILY}`;
      ctx.textBaseline = "top";
      const metrics = ctx.measureText(shape.text);
      return computeTextInkBox(shape, metrics);
    } finally {
      ctx.restore();
    }
  };
}

export function isZeroSizeShape(shape: MarkupShape): boolean {
  switch (shape.kind) {
    case "pen":
    case "highlight":
      return shape.points.length === 0;
    case "text":
      return shape.text.trim().length === 0;
    case "arrow":
    case "rect":
    case "ellipse":
      return shape.from.x === shape.to.x && shape.from.y === shape.to.y;
  }
}

function drawFreehandPoints(
  ctx: MarkupCanvas2DContext,
  points: readonly MarkupPoint[],
  strokeWidth: number,
): void {
  if (points.length === 0) return;
  if (points.length === 1) {
    const pt = points[0]!;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, dotRadius(strokeWidth), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const first = points[0]!;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  for (let i = 1; i < points.length; i += 1) {
    const pt = points[i]!;
    ctx.lineTo(pt.x, pt.y);
  }
  ctx.stroke();
}

export function renderShape(ctx: MarkupCanvas2DContext, shape: MarkupShape): void {
  ctx.save();
  try {
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = shape.color;
    ctx.fillStyle = shape.color;

    switch (shape.kind) {
      case "pen": {
        ctx.lineWidth = shape.width;
        drawFreehandPoints(ctx, shape.points, shape.width);
        break;
      }
      case "highlight": {
        const hlWidth = highlightStrokeWidth(shape.width);
        ctx.globalAlpha = MARKUP_HIGHLIGHT_ALPHA;
        ctx.lineWidth = hlWidth;
        drawFreehandPoints(ctx, shape.points, hlWidth);
        break;
      }
      case "arrow": {
        ctx.lineWidth = shape.width;
        ctx.beginPath();
        ctx.moveTo(shape.from.x, shape.from.y);
        ctx.lineTo(shape.to.x, shape.to.y);
        ctx.stroke();

        const head = computeArrowHead(shape.from, shape.to, shape.width);
        if (head) {
          ctx.beginPath();
          ctx.moveTo(head.left.x, head.left.y);
          ctx.lineTo(head.tip.x, head.tip.y);
          ctx.lineTo(head.right.x, head.right.y);
          ctx.stroke();
        }
        break;
      }
      case "rect": {
        ctx.lineWidth = shape.width;
        const r = normalizeRect(shape.from, shape.to);
        ctx.strokeRect(r.x, r.y, r.width, r.height);
        break;
      }
      case "ellipse": {
        ctx.lineWidth = shape.width;
        const r = normalizeRect(shape.from, shape.to);
        ctx.beginPath();
        ctx.ellipse(
          r.x + r.width / 2,
          r.y + r.height / 2,
          r.width / 2,
          r.height / 2,
          0,
          0,
          Math.PI * 2,
        );
        ctx.stroke();
        break;
      }
      case "text": {
        if (shape.text.trim().length === 0) break;
        ctx.font = `600 ${shape.fontSize}px ${MARKUP_FONT_FAMILY}`;
        ctx.textBaseline = "top";
        ctx.lineWidth = textHaloWidth(shape.fontSize);
        ctx.lineJoin = "round";
        ctx.strokeStyle = textHaloColor(shape.color);
        ctx.strokeText(shape.text, shape.at.x, shape.at.y);
        ctx.fillText(shape.text, shape.at.x, shape.at.y);
        break;
      }
    }
  } finally {
    ctx.restore();
  }
}

export function renderShapes(ctx: MarkupCanvas2DContext, shapes: readonly MarkupShape[]): void {
  for (const shape of shapes) {
    renderShape(ctx, shape);
  }
}

// ---------------------------------------------------------------------------
// Eraser Hit-Testing Functions
// ---------------------------------------------------------------------------

export function hitTestShape(
  shape: MarkupShape,
  a: MarkupPoint,
  b: MarkupPoint,
  measureTextInkBox?: TextInkBoxMeasurer,
): boolean {
  switch (shape.kind) {
    case "pen": {
      const radius = dotRadius(shape.width) + MARKUP_ERASER_HIT_RADIUS;
      return hitTestPolyline(shape.points, a, b, radius, false);
    }
    case "highlight": {
      const radius = dotRadius(highlightStrokeWidth(shape.width)) + MARKUP_ERASER_HIT_RADIUS;
      return hitTestPolyline(shape.points, a, b, radius, false);
    }
    case "arrow": {
      const radius = shape.width / 2 + MARKUP_ERASER_HIT_RADIUS;
      if (segmentToSegmentDistance(a, b, shape.from, shape.to) <= radius) {
        return true;
      }
      const head = computeArrowHead(shape.from, shape.to, shape.width);
      if (!head) return false;
      return hitTestPolyline([head.left, head.tip, head.right], a, b, radius, false);
    }
    case "rect": {
      const r = normalizeRect(shape.from, shape.to);
      const radius = shape.width / 2 + MARKUP_ERASER_HIT_RADIUS;
      return hitTestPolyline(rectPerimeterPoints(r), a, b, radius, true);
    }
    case "ellipse": {
      const r = normalizeRect(shape.from, shape.to);
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      const rx = r.width / 2;
      const ry = r.height / 2;
      const approxPerimeter = 2 * Math.PI * Math.sqrt((rx * rx + ry * ry) / 2);
      const segments = Math.max(16, Math.min(512, Math.ceil(approxPerimeter / 12)));
      const pts: MarkupPoint[] = [];
      for (let i = 0; i < segments; i += 1) {
        const theta = (i / segments) * Math.PI * 2;
        pts.push({
          x: cx + Math.cos(theta) * rx,
          y: cy + Math.sin(theta) * ry,
        });
      }
      const radius = shape.width / 2 + MARKUP_ERASER_HIT_RADIUS;
      return hitTestPolyline(pts, a, b, radius, true);
    }
    case "text": {
      const inkBox = measureTextInkBox?.(shape) ?? null;
      if (!inkBox) return false;
      if (pointInRect(a, inkBox) || pointInRect(b, inkBox)) {
        return true;
      }
      return hitTestPolyline(
        rectPerimeterPoints(inkBox),
        a,
        b,
        MARKUP_ERASER_HIT_RADIUS,
        true,
      );
    }
  }
}

export function findTopmostHitShape(
  shapes: readonly MarkupShape[],
  point: MarkupPoint,
  measureTextInkBox?: TextInkBoxMeasurer,
): MarkupShape | undefined {
  for (let i = shapes.length - 1; i >= 0; i -= 1) {
    const shape = shapes[i]!;
    if (hitTestShape(shape, point, point, measureTextInkBox)) {
      return shape;
    }
  }
  return undefined;
}

export function findIntersectingShapes(
  shapes: readonly MarkupShape[],
  a: MarkupPoint,
  b: MarkupPoint,
  measureTextInkBox?: TextInkBoxMeasurer,
): MarkupShape[] {
  const hits: MarkupShape[] = [];
  for (const shape of shapes) {
    if (hitTestShape(shape, a, b, measureTextInkBox)) {
      hits.push(shape);
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Document History, Gesture, Text & Keyboard State Machine
// ---------------------------------------------------------------------------

export function createMarkupDocument(): MarkupDocument {
  return { shapes: [], past: [], future: [] };
}

export function createMarkupSession(): MarkupSessionState {
  return {
    doc: createMarkupDocument(),
    gesture: null,
    pendingText: null,
  };
}

export const MARKUP_MAX_UNDO_HISTORY = 200;

export function commitShapes(doc: MarkupDocument, nextShapes: MarkupShape[]): MarkupDocument {
  const nextPast = [...doc.past, doc.shapes.map(cloneShape)];
  return {
    shapes: nextShapes.map(cloneShape),
    past:
      nextPast.length > MARKUP_MAX_UNDO_HISTORY
        ? nextPast.slice(nextPast.length - MARKUP_MAX_UNDO_HISTORY)
        : nextPast,
    future: [],
  };
}

export function addShape(doc: MarkupDocument, shape: MarkupShape): MarkupDocument {
  return commitShapes(doc, [...doc.shapes, cloneShape(shape)]);
}

export function undoDocument(doc: MarkupDocument): MarkupDocument {
  if (doc.past.length === 0) return doc;
  const previous = doc.past[doc.past.length - 1]!;
  return {
    shapes: previous.map(cloneShape),
    past: doc.past.slice(0, -1),
    future: [...doc.future, doc.shapes.map(cloneShape)],
  };
}

export function redoDocument(doc: MarkupDocument): MarkupDocument {
  if (doc.future.length === 0) return doc;
  const next = doc.future[doc.future.length - 1]!;
  const nextPast = [...doc.past, doc.shapes.map(cloneShape)];
  return {
    shapes: next.map(cloneShape),
    past:
      nextPast.length > MARKUP_MAX_UNDO_HISTORY
        ? nextPast.slice(nextPast.length - MARKUP_MAX_UNDO_HISTORY)
        : nextPast,
    future: doc.future.slice(0, -1),
  };
}

export function clearDocument(doc: MarkupDocument): MarkupDocument {
  if (doc.shapes.length === 0) return doc;
  return commitShapes(doc, []);
}

export function canUndoDocument(doc: MarkupDocument): boolean {
  return doc.past.length > 0;
}

export function canRedoDocument(doc: MarkupDocument): boolean {
  return doc.future.length > 0;
}

export function hasMeaningfulGesture(gesture: MarkupGesture | null): boolean {
  if (!gesture) return false;
  if (gesture.kind === "draw") {
    return !isZeroSizeShape(gesture.shape);
  }
  return gesture.erasedIds.size > 0;
}

function isFiniteDragShape(shape: MarkupDragShape): boolean {
  if (!Number.isFinite(shape.width) || shape.width <= 0) return false;
  if (shape.kind === "pen" || shape.kind === "highlight") {
    return Array.isArray(shape.points) && shape.points.length > 0 && shape.points.every(isFinitePoint);
  }
  return isFinitePoint(shape.from) && isFinitePoint(shape.to);
}

export function startDrawGesture(
  state: MarkupSessionState,
  pointerId: number,
  shape: MarkupDragShape,
): MarkupSessionState {
  if (state.gesture !== null) return state;
  if (!isFiniteDragShape(shape)) return state;
  return {
    ...state,
    gesture: {
      kind: "draw",
      pointerId,
      shape: cloneShape(shape),
    },
  };
}

export function startEraseGesture(
  state: MarkupSessionState,
  pointerId: number,
  origin: MarkupPoint,
  measureTextInkBox?: TextInkBoxMeasurer,
): MarkupSessionState {
  if (state.gesture !== null) return state;
  if (!isFinitePoint(origin)) return state;
  const pt = clonePoint(origin);
  const erasedIds = new Set<string>();
  const topmost = findTopmostHitShape(state.doc.shapes, pt, measureTextInkBox);
  if (topmost) {
    erasedIds.add(topmost.id);
  }
  return {
    ...state,
    gesture: {
      kind: "erase",
      pointerId,
      origin: pt,
      phase: "pressed",
      last: clonePoint(pt),
      erasedIds,
    },
  };
}

export function moveGesture(
  state: MarkupSessionState,
  pointerId: number,
  point: MarkupPoint,
  measureTextInkBox?: TextInkBoxMeasurer,
): MarkupSessionState {
  const gesture = state.gesture;
  if (!gesture || gesture.pointerId !== pointerId) return state;
  if (!isFinitePoint(point)) return state;
  const pt = clonePoint(point);

  if (gesture.kind === "draw") {
    const current = gesture.shape;
    const updatedShape: MarkupDragShape =
      current.kind === "pen" || current.kind === "highlight"
        ? { ...current, points: [...current.points, pt] }
        : { ...current, to: pt };
    return {
      ...state,
      gesture: {
        ...gesture,
        shape: updatedShape,
      },
    };
  }

  if (gesture.phase === "pressed") {
    const dist = Math.hypot(pt.x - gesture.origin.x, pt.y - gesture.origin.y);
    if (dist < MARKUP_ERASER_DRAG_THRESHOLD) {
      return state;
    }
  }

  const hits = findIntersectingShapes(state.doc.shapes, gesture.last, pt, measureTextInkBox);
  const nextErasedIds = new Set<string>(gesture.erasedIds);
  for (const hit of hits) {
    nextErasedIds.add(hit.id);
  }

  return {
    ...state,
    gesture: {
      ...gesture,
      phase: "dragging",
      last: pt,
      erasedIds: nextErasedIds,
    },
  };
}

export function endGesture(state: MarkupSessionState, pointerId: number): MarkupSessionState {
  const gesture = state.gesture;
  if (!gesture || gesture.pointerId !== pointerId) return state;

  if (gesture.kind === "draw") {
    if (isZeroSizeShape(gesture.shape)) {
      return { ...state, gesture: null };
    }
    return {
      ...state,
      doc: addShape(state.doc, gesture.shape),
      gesture: null,
    };
  }

  if (gesture.erasedIds.size === 0) {
    return { ...state, gesture: null };
  }
  const remaining = state.doc.shapes.filter((shape) => !gesture.erasedIds.has(shape.id));
  if (remaining.length === state.doc.shapes.length) {
    return { ...state, gesture: null };
  }
  return {
    ...state,
    doc: commitShapes(state.doc, remaining),
    gesture: null,
  };
}

export function cancelGesture(state: MarkupSessionState, pointerId: number): MarkupSessionState {
  if (!state.gesture || state.gesture.pointerId !== pointerId) return state;
  return {
    ...state,
    gesture: null,
  };
}

export function getVisibleShapes(state: MarkupSessionState): MarkupShape[] {
  if (state.gesture?.kind === "erase" && state.gesture.erasedIds.size > 0) {
    const erased = state.gesture.erasedIds;
    return state.doc.shapes.filter((shape) => !erased.has(shape.id));
  }
  return [...state.doc.shapes];
}

export function getActiveDrawShape(state: MarkupSessionState): MarkupDragShape | null {
  return state.gesture?.kind === "draw" ? state.gesture.shape : null;
}

export function undoSession(state: MarkupSessionState): MarkupSessionState {
  if (hasMeaningfulGesture(state.gesture)) {
    return {
      ...state,
      gesture: null,
    };
  }
  if (!canUndoDocument(state.doc)) {
    return state.gesture === null ? state : { ...state, gesture: null };
  }
  return {
    ...state,
    doc: undoDocument(state.doc),
    gesture: null,
  };
}

export function redoSession(state: MarkupSessionState): MarkupSessionState {
  if (!canRedoDocument(state.doc)) return state;
  return {
    ...state,
    doc: redoDocument(state.doc),
    gesture: null,
  };
}

export function clearSession(state: MarkupSessionState): MarkupSessionState {
  return {
    doc: clearDocument(state.doc),
    gesture: null,
    pendingText: null,
  };
}

export function canUndoSession(state: MarkupSessionState): boolean {
  return hasMeaningfulGesture(state.gesture) || canUndoDocument(state.doc);
}

export function canRedoSession(state: MarkupSessionState): boolean {
  return canRedoDocument(state.doc);
}

export function beginTextEdit(
  state: MarkupSessionState,
  at: MarkupPoint,
  initial = "",
): MarkupSessionState {
  if (state.pendingText !== null) return state;
  if (!isFinitePoint(at)) return state;
  return {
    ...state,
    pendingText: {
      x: at.x,
      y: at.y,
      initial,
    },
  };
}

export function commitTextEdit(
  state: MarkupSessionState,
  rawText: string,
  style: { id: string; color: string; fontSize: number },
): MarkupSessionState {
  if (state.pendingText === null) return state;
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return {
      ...state,
      pendingText: null,
    };
  }
  const shape: TextShape = {
    id: style.id,
    kind: "text",
    color: style.color,
    fontSize: style.fontSize,
    at: { x: state.pendingText.x, y: state.pendingText.y },
    text: trimmed,
  };
  return {
    ...state,
    doc: addShape(state.doc, shape),
    pendingText: null,
  };
}

export function cancelTextEdit(state: MarkupSessionState): MarkupSessionState {
  if (state.pendingText === null) return state;
  return {
    ...state,
    pendingText: null,
  };
}

export function handleTextInputKeyDown(event: {
  key: string;
  isComposing?: boolean;
}): "commit" | "cancel" | "ignore" {
  if (event.key === "Escape") return "cancel";
  if (event.key === "Enter") {
    return event.isComposing ? "ignore" : "commit";
  }
  return "ignore";
}

export function handleMarkupGlobalKeyDown(
  state: MarkupSessionState,
  event: {
    key: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    isMac: boolean;
    isEditableTarget?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
  },
): {
  action: "cancel-text" | "exit-markup" | "undo" | "redo" | "ignore";
  nextState: MarkupSessionState;
} {
  if (
    event.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.isComposing ||
    event.nativeEvent?.keyCode === 229
  ) {
    return { action: "ignore", nextState: state };
  }

  if (event.key === "Escape") {
    if (state.pendingText !== null) {
      return {
        action: "cancel-text",
        nextState: cancelTextEdit(state),
      };
    }
    if (event.isEditableTarget) {
      return { action: "ignore", nextState: state };
    }
    return { action: "exit-markup", nextState: state };
  }

  if (event.isEditableTarget || event.altKey) {
    return { action: "ignore", nextState: state };
  }

  const primaryMod = event.isMac
    ? Boolean(event.metaKey) && !event.ctrlKey
    : Boolean(event.ctrlKey) && !event.metaKey;

  if (!primaryMod) {
    return { action: "ignore", nextState: state };
  }

  const keyLower = event.key.toLowerCase();
  if (keyLower === "z") {
    if (event.shiftKey) {
      return { action: "redo", nextState: redoSession(state) };
    }
    return { action: "undo", nextState: undoSession(state) };
  }

  if (!event.isMac && keyLower === "y" && !event.shiftKey) {
    return { action: "redo", nextState: redoSession(state) };
  }

  return { action: "ignore", nextState: state };
}

// ---------------------------------------------------------------------------
// DPR Scaling, Shape Scaling & Export Downscaling
// ---------------------------------------------------------------------------

export function clampDpr(dpr: number): number {
  if (!Number.isFinite(dpr) || dpr <= 0) {
    return MARKUP_DPR_MIN;
  }
  return Math.min(MARKUP_DPR_MAX, Math.max(MARKUP_DPR_MIN, dpr));
}

export function computeEffectiveScale(
  cssWidth: number,
  cssHeight: number,
  outputScale: number,
  maxPixels?: number,
): number {
  const baseScale = clampDpr(outputScale);
  if (
    maxPixels !== undefined &&
    Number.isFinite(maxPixels) &&
    maxPixels > 0 &&
    Number.isFinite(cssWidth) &&
    Number.isFinite(cssHeight) &&
    cssWidth > 0 &&
    cssHeight > 0
  ) {
    const area = cssWidth * cssHeight;
    if (area * baseScale * baseScale > maxPixels) {
      return Math.sqrt(maxPixels / area);
    }
  }
  return baseScale;
}

export function computeCanvasDimensions(
  cssWidth: number,
  cssHeight: number,
  outputScale: number,
  maxPixels?: number,
): { scale: number; width: number; height: number } {
  const scale = computeEffectiveScale(cssWidth, cssHeight, outputScale, maxPixels);
  const safeW = Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 0;
  const safeH = Number.isFinite(cssHeight) && cssHeight > 0 ? cssHeight : 0;
  const width = Math.max(1, Math.floor(safeW * scale));
  const height = Math.max(1, Math.floor(safeH * scale));
  return { scale, width, height };
}

export function scaleShape<T extends MarkupShape>(shape: T, factor: number): T {
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  switch (shape.kind) {
    case "pen":
    case "highlight":
      return {
        ...shape,
        width: Math.max(1e-6, shape.width * safeFactor),
        points: shape.points.map((pt) => ({ x: pt.x * safeFactor, y: pt.y * safeFactor })),
      } as T;
    case "arrow":
    case "rect":
    case "ellipse":
      return {
        ...shape,
        width: Math.max(1e-6, shape.width * safeFactor),
        from: { x: shape.from.x * safeFactor, y: shape.from.y * safeFactor },
        to: { x: shape.to.x * safeFactor, y: shape.to.y * safeFactor },
      } as T;
    case "text":
      return {
        ...shape,
        fontSize: Math.max(1e-6, shape.fontSize * safeFactor),
        at: { x: shape.at.x * safeFactor, y: shape.at.y * safeFactor },
      } as T;
  }
}

export function estimateBase64Bytes(dataUrl: string): number {
  if (!dataUrl || !dataUrl.startsWith("data:")) return 0;
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return 0;
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  if (!header.includes(";base64")) return 0;
  const payload = dataUrl.slice(commaIdx + 1).replace(/\s+/g, "");
  if (payload.length === 0) return 0;
  let padding = 0;
  if (payload.endsWith("==")) {
    padding = 2;
  } else if (payload.endsWith("=")) {
    padding = 1;
  }
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

export async function selectDownscaledExport(
  params: DownscaledExportParams,
): Promise<DownscaledExportResult> {
  const base = computeCanvasDimensions(
    params.cssWidth,
    params.cssHeight,
    params.outputScale,
    params.maxPixels,
  );
  const maxBytes =
    params.maxBytes !== undefined && Number.isFinite(params.maxBytes) && params.maxBytes > 0
      ? params.maxBytes
      : null;

  let lastResult: DownscaledExportResult | null = null;

  for (const stepFactor of MARKUP_DOWNSCALE_STEPS) {
    const width = Math.max(1, Math.round(base.width * stepFactor));
    const height = Math.max(1, Math.round(base.height * stepFactor));
    const dataUrl = await params.encodeAtScale(width, height, stepFactor);
    const byteLength = estimateBase64Bytes(dataUrl);
    const candidate: DownscaledExportResult = {
      dataUrl,
      mimeType: "image/png",
      width,
      height,
      byteLength,
      stepFactor,
    };
    lastResult = candidate;
    if (maxBytes === null || byteLength <= maxBytes) {
      return candidate;
    }
  }

  return lastResult!;
}
