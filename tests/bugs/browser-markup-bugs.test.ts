/**
 * Executable Failing-First TDD Suite for Browser Screenshot Markup (`apps/desktop/src/lib/browserMarkup.ts`).
 *
 * Every test asserts the complete contract documented in `tests/bugs/browser-markup-bugs.md`.
 * Uses lazy dynamic import so the suite executes cleanly with zero syntax/loader crashes
 * and fails strictly on `ERR_ASSERTION` until the target pure-TS module is implemented.
 *
 * Run from repository root:
 *   node --test tests/bugs/browser-markup-bugs.test.ts
 *   node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/browser-markup-bugs.test.ts
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

// ---------------------------------------------------------------------------
// Types mirroring the documented contract in tests/bugs/browser-markup-bugs.md
// ---------------------------------------------------------------------------

interface MarkupPoint {
  x: number;
  y: number;
}

interface MarkupRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PenShape {
  id: string;
  kind: "pen";
  color: string;
  width: number;
  points: MarkupPoint[];
}

interface HighlightShape {
  id: string;
  kind: "highlight";
  color: string;
  width: number;
  points: MarkupPoint[];
}

interface ArrowShape {
  id: string;
  kind: "arrow";
  color: string;
  width: number;
  from: MarkupPoint;
  to: MarkupPoint;
}

interface RectShape {
  id: string;
  kind: "rect";
  color: string;
  width: number;
  from: MarkupPoint;
  to: MarkupPoint;
}

interface EllipseShape {
  id: string;
  kind: "ellipse";
  color: string;
  width: number;
  from: MarkupPoint;
  to: MarkupPoint;
}

interface TextShape {
  id: string;
  kind: "text";
  color: string;
  fontSize: number;
  at: MarkupPoint;
  text: string;
}

type MarkupShape =
  | PenShape
  | HighlightShape
  | ArrowShape
  | RectShape
  | EllipseShape
  | TextShape;

type MarkupDragShape = Exclude<MarkupShape, TextShape>;

interface MarkupDocument {
  shapes: MarkupShape[];
  past: MarkupShape[][];
  future: MarkupShape[][];
}

type MarkupGesture =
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

interface PendingTextEdit {
  x: number;
  y: number;
  initial: string;
}

interface MarkupSessionState {
  doc: MarkupDocument;
  gesture: MarkupGesture | null;
  pendingText: PendingTextEdit | null;
}

type TextInkBoxMeasurer = (shape: TextShape) => MarkupRect | null;

interface TextInkMetrics {
  actualBoundingBoxLeft: number;
  actualBoundingBoxRight: number;
  actualBoundingBoxAscent: number;
  actualBoundingBoxDescent: number;
}

interface BrowserMarkupModule {
  MARKUP_TOOLS: readonly string[];
  MARKUP_COLORS: readonly string[];
  MARKUP_DEFAULT_COLOR: string;
  MARKUP_STROKE_WIDTHS: readonly number[];
  MARKUP_DEFAULT_STROKE_WIDTH: number;
  MARKUP_FONT_SIZES: readonly number[];
  MARKUP_DEFAULT_FONT_SIZE: number;
  MARKUP_HIGHLIGHT_ALPHA: number;
  MARKUP_HIGHLIGHT_WIDTH_MULTIPLIER: number;
  MARKUP_ARROW_HEAD_ANGLE_RAD: number;
  MARKUP_ERASER_HIT_RADIUS: number;
  MARKUP_ERASER_DRAG_THRESHOLD: number;
  MARKUP_DPR_MIN: number;
  MARKUP_DPR_MAX: number;
  MARKUP_DOWNSCALE_STEPS: readonly number[];
  MARKUP_FONT_FAMILY: string;

  normalizeRect(from: MarkupPoint, to: MarkupPoint): MarkupRect;
  arrowHeadLength(strokeWidth: number): number;
  computeArrowHead(
    from: MarkupPoint,
    to: MarkupPoint,
    strokeWidth: number,
  ): { tip: MarkupPoint; left: MarkupPoint; right: MarkupPoint } | null;
  highlightStrokeWidth(strokeWidth: number): number;
  dotRadius(strokeWidth: number): number;
  textHaloWidth(fontSize: number): number;
  textHaloColor(fillColor: string): string;
  computeTextInkBox(shape: TextShape, metrics: TextInkMetrics): MarkupRect;
  isZeroSizeShape(shape: MarkupShape): boolean;
  renderShape(ctx: RecordingCanvas2DContext, shape: MarkupShape): void;
  renderShapes(ctx: RecordingCanvas2DContext, shapes: readonly MarkupShape[]): void;

  hitTestShape(
    shape: MarkupShape,
    a: MarkupPoint,
    b: MarkupPoint,
    measureTextInkBox?: TextInkBoxMeasurer,
  ): boolean;
  findTopmostHitShape(
    shapes: readonly MarkupShape[],
    point: MarkupPoint,
    measureTextInkBox?: TextInkBoxMeasurer,
  ): MarkupShape | undefined;
  findIntersectingShapes(
    shapes: readonly MarkupShape[],
    a: MarkupPoint,
    b: MarkupPoint,
    measureTextInkBox?: TextInkBoxMeasurer,
  ): MarkupShape[];

  createMarkupDocument(): MarkupDocument;
  createMarkupSession(): MarkupSessionState;
  commitShapes(doc: MarkupDocument, nextShapes: MarkupShape[]): MarkupDocument;
  addShape(doc: MarkupDocument, shape: MarkupShape): MarkupDocument;
  undoDocument(doc: MarkupDocument): MarkupDocument;
  redoDocument(doc: MarkupDocument): MarkupDocument;
  clearDocument(doc: MarkupDocument): MarkupDocument;
  canUndoDocument(doc: MarkupDocument): boolean;
  canRedoDocument(doc: MarkupDocument): boolean;
  hasMeaningfulGesture(gesture: MarkupGesture | null): boolean;

  startDrawGesture(
    state: MarkupSessionState,
    pointerId: number,
    shape: MarkupDragShape,
  ): MarkupSessionState;
  startEraseGesture(
    state: MarkupSessionState,
    pointerId: number,
    origin: MarkupPoint,
    measureTextInkBox?: TextInkBoxMeasurer,
  ): MarkupSessionState;
  moveGesture(
    state: MarkupSessionState,
    pointerId: number,
    point: MarkupPoint,
    measureTextInkBox?: TextInkBoxMeasurer,
  ): MarkupSessionState;
  endGesture(state: MarkupSessionState, pointerId: number): MarkupSessionState;
  cancelGesture(state: MarkupSessionState, pointerId: number): MarkupSessionState;
  getVisibleShapes(state: MarkupSessionState): MarkupShape[];
  getActiveDrawShape(state: MarkupSessionState): MarkupDragShape | null;
  undoSession(state: MarkupSessionState): MarkupSessionState;
  redoSession(state: MarkupSessionState): MarkupSessionState;
  clearSession(state: MarkupSessionState): MarkupSessionState;
  canUndoSession(state: MarkupSessionState): boolean;
  canRedoSession(state: MarkupSessionState): boolean;

  beginTextEdit(
    state: MarkupSessionState,
    at: MarkupPoint,
    initial?: string,
  ): MarkupSessionState;
  commitTextEdit(
    state: MarkupSessionState,
    rawText: string,
    style: { id: string; color: string; fontSize: number },
  ): MarkupSessionState;
  cancelTextEdit(state: MarkupSessionState): MarkupSessionState;
  handleTextInputKeyDown(event: {
    key: string;
    isComposing?: boolean;
  }): "commit" | "cancel" | "ignore";
  handleMarkupGlobalKeyDown(
    state: MarkupSessionState,
    event: {
      key: string;
      metaKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      isMac: boolean;
      isEditableTarget?: boolean;
    },
  ): {
    action: "cancel-text" | "exit-markup" | "undo" | "redo" | "ignore";
    nextState: MarkupSessionState;
  };

  clampDpr(dpr: number): number;
  computeEffectiveScale(
    cssWidth: number,
    cssHeight: number,
    outputScale: number,
    maxPixels?: number,
  ): number;
  computeCanvasDimensions(
    cssWidth: number,
    cssHeight: number,
    outputScale: number,
    maxPixels?: number,
  ): { scale: number; width: number; height: number };
  scaleShape<T extends MarkupShape>(shape: T, factor: number): T;
  estimateBase64Bytes(dataUrl: string): number;
  selectDownscaledExport(params: {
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
  }): Promise<{
    dataUrl: string;
    mimeType: "image/png";
    width: number;
    height: number;
    byteLength: number;
    stepFactor: number;
  }>;
}

// ---------------------------------------------------------------------------
// Lazy target loader (fails strictly with ERR_ASSERTION before implementation)
// ---------------------------------------------------------------------------

const TARGET_MODULE_SPECIFIER = "../../apps/desktop/src/lib/browserMarkup.ts";
let cachedLoadPromise: Promise<{ mod: BrowserMarkupModule | null; err: unknown }> | null = null;

async function requireMarkupModule(): Promise<BrowserMarkupModule> {
  if (!cachedLoadPromise) {
    cachedLoadPromise = import(TARGET_MODULE_SPECIFIER)
      .then((mod) => ({ mod: mod as unknown as BrowserMarkupModule, err: null }))
      .catch((err: unknown) => ({ mod: null, err }));
  }
  const { mod, err } = await cachedLoadPromise;
  if (!mod) {
    const detail = err instanceof Error ? err.message : String(err);
    assert.fail(
      `Expected pure-logic markup module at apps/desktop/src/lib/browserMarkup.ts to exist and load cleanly (got: ${detail})`,
    );
  }
  return mod;
}

// ---------------------------------------------------------------------------
// Deterministic Canvas2D Recorder (zero DOM / browser dependency)
// ---------------------------------------------------------------------------

interface CanvasStateSnapshot {
  lineCap: string;
  lineJoin: string;
  strokeStyle: string;
  fillStyle: string;
  lineWidth: number;
  globalAlpha: number;
  font: string;
  textBaseline: string;
}

interface CanvasCallRecord {
  op: string;
  args: unknown[];
  state: CanvasStateSnapshot;
}

class RecordingCanvas2DContext {
  lineCap = "butt";
  lineJoin = "miter";
  strokeStyle = "#000000";
  fillStyle = "#000000";
  lineWidth = 1;
  globalAlpha = 1;
  font = "10px sans-serif";
  textBaseline = "alphabetic";

  readonly calls: CanvasCallRecord[] = [];
  private readonly stack: CanvasStateSnapshot[] = [];

  private snap(): CanvasStateSnapshot {
    return {
      lineCap: this.lineCap,
      lineJoin: this.lineJoin,
      strokeStyle: this.strokeStyle,
      fillStyle: this.fillStyle,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      font: this.font,
      textBaseline: this.textBaseline,
    };
  }

  private record(op: string, ...args: unknown[]): void {
    this.calls.push({ op, args, state: this.snap() });
  }

  save(): void {
    this.stack.push(this.snap());
    this.record("save");
  }

  restore(): void {
    const prev = this.stack.pop();
    if (prev) {
      this.lineCap = prev.lineCap;
      this.lineJoin = prev.lineJoin;
      this.strokeStyle = prev.strokeStyle;
      this.fillStyle = prev.fillStyle;
      this.lineWidth = prev.lineWidth;
      this.globalAlpha = prev.globalAlpha;
      this.font = prev.font;
      this.textBaseline = prev.textBaseline;
    }
    this.record("restore");
  }

  beginPath(): void {
    this.record("beginPath");
  }

  moveTo(x: number, y: number): void {
    this.record("moveTo", x, y);
  }

  lineTo(x: number, y: number): void {
    this.record("lineTo", x, y);
  }

  arc(x: number, y: number, r: number, start: number, end: number): void {
    this.record("arc", x, y, r, start, end);
  }

  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    start: number,
    end: number,
  ): void {
    this.record("ellipse", x, y, rx, ry, rot, start, end);
  }

  stroke(): void {
    this.record("stroke");
  }

  fill(): void {
    this.record("fill");
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    this.record("strokeRect", x, y, w, h);
  }

  strokeText(text: string, x: number, y: number): void {
    this.record("strokeText", text, x, y);
  }

  fillText(text: string, x: number, y: number): void {
    this.record("fillText", text, x, y);
  }

  measureText(text: string): TextInkMetrics {
    const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
    const size = m ? Number(m[1]) : 16;
    return {
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: text.length * size * 0.6,
      actualBoundingBoxAscent: 0,
      actualBoundingBoxDescent: size,
    };
  }
}

// ---------------------------------------------------------------------------
// Deterministic Mulberry32 PRNG (strictly zero unseeded randomness)
// ---------------------------------------------------------------------------

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertClose(actual: number, expected: number, eps = 1e-6, label = "value"): void {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} (+/- ${eps}), got ${actual}`,
  );
}

const deterministicTextMeasurer: TextInkBoxMeasurer = (shape) => {
  const halo = Math.max(shape.fontSize / 6, 2);
  return {
    x: shape.at.x - halo / 2,
    y: shape.at.y - halo / 2,
    width: Math.max(1, shape.text.length) * shape.fontSize * 0.6 + halo,
    height: shape.fontSize + halo,
  };
};

// ---------------------------------------------------------------------------
// Failing-First TDD Suite
// ---------------------------------------------------------------------------

describe("Browser Screenshot Markup TDD Suite (failing-first until browserMarkup.ts is implemented)", () => {
  test("BUG-MARKUP-001: exports complete markup tools, 7-color palette, stroke widths, font sizes, and geometry constants", async () => {
    const m = await requireMarkupModule();

    assert.deepEqual(
      [...m.MARKUP_TOOLS],
      ["pen", "highlight", "arrow", "rect", "ellipse", "text", "eraser"],
      "must expose all 7 markup tools in canonical toolbar order",
    );
    assert.deepEqual(
      [...m.MARKUP_COLORS],
      ["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#111827", "#ffffff"],
      "must expose the exact 7-color palette",
    );
    assert.equal(m.MARKUP_DEFAULT_COLOR, "#ef4444");
    assert.deepEqual([...m.MARKUP_STROKE_WIDTHS], [2, 4, 8]);
    assert.equal(m.MARKUP_DEFAULT_STROKE_WIDTH, 4);
    assert.deepEqual([...m.MARKUP_FONT_SIZES], [14, 18, 24, 32, 48]);
    assert.equal(m.MARKUP_DEFAULT_FONT_SIZE, 18);
    assertClose(m.MARKUP_HIGHLIGHT_ALPHA, 0.35, 1e-9, "highlight alpha");
    assert.equal(m.MARKUP_HIGHLIGHT_WIDTH_MULTIPLIER, 4);
    assertClose(m.MARKUP_ARROW_HEAD_ANGLE_RAD, 0.45, 1e-9, "arrow head angle");
    assert.equal(m.MARKUP_ERASER_HIT_RADIUS, 8);
    assert.equal(m.MARKUP_ERASER_DRAG_THRESHOLD, 4);
    assert.equal(m.MARKUP_DPR_MIN, 1);
    assert.equal(m.MARKUP_DPR_MAX, 4);
    assert.deepEqual([...m.MARKUP_DOWNSCALE_STEPS], [1, 0.85, 0.7, 0.55, 0.4, 0.3]);
    assert.equal(
      m.MARKUP_FONT_FAMILY,
      'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    );
  });

  test("BUG-MARKUP-002: pen tool supports single-tap dot, multi-point freehand polyline, and isolated round Canvas2D stroke", async () => {
    const m = await requireMarkupModule();

    // Single-tap pen stroke creates a valid dot (NOT discarded as zero-size)
    const tapPen: PenShape = {
      id: "pen-dot",
      kind: "pen",
      color: "#ef4444",
      width: 4,
      points: [{ x: 40, y: 55 }],
    };
    assert.equal(m.isZeroSizeShape(tapPen), false, "single-tap pen dot must be kept");
    assert.equal(
      m.isZeroSizeShape({ id: "pen-empty", kind: "pen", color: "#ef4444", width: 4, points: [] }),
      true,
      "empty points array must be considered zero-size",
    );
    assert.equal(m.dotRadius(4), 2);
    assert.equal(m.dotRadius(1), 1, "dotRadius must enforce minimum 1px radius");
    assert.equal(m.dotRadius(0), 1);

    let session = m.createMarkupSession();
    session = m.startDrawGesture(session, 1, tapPen);
    session = m.endGesture(session, 1);
    assert.equal(session.doc.shapes.length, 1);
    assert.equal(session.doc.past.length, 1);

    // Multi-point freehand gesture appends points immutably
    const startShape: PenShape = {
      id: "pen-poly",
      kind: "pen",
      color: "#3b82f6",
      width: 8,
      points: [{ x: 10, y: 10 }],
    };
    session = m.startDrawGesture(session, 2, startShape);
    session = m.moveGesture(session, 2, { x: 25, y: 30 });
    session = m.moveGesture(session, 2, { x: 60, y: 45 });
    assert.equal(startShape.points.length, 1, "moveGesture must not mutate original points array");
    const active = m.getActiveDrawShape(session);
    assert.ok(active && active.kind === "pen");
    assert.equal(active.points.length, 3);
    session = m.endGesture(session, 2);
    assert.equal(session.doc.shapes.length, 2);

    // Canvas2D rendering: dot uses arc+fill, polyline uses moveTo+lineTo+stroke with round caps/joins
    const ctx = new RecordingCanvas2DContext();
    m.renderShapes(ctx, session.doc.shapes);

    const arcCall = ctx.calls.find((c) => c.op === "arc");
    assert.ok(arcCall, "single-tap pen must emit arc()");
    assert.deepEqual(arcCall.args.slice(0, 3), [40, 55, 2]);
    assert.equal(arcCall.state.fillStyle, "#ef4444");
    assert.equal(arcCall.state.lineCap, "round");
    assert.equal(arcCall.state.lineJoin, "round");

    const strokeCall = ctx.calls.find((c) => c.op === "stroke");
    assert.ok(strokeCall, "multi-point pen must emit stroke()");
    assert.equal(strokeCall.state.strokeStyle, "#3b82f6");
    assert.equal(strokeCall.state.lineWidth, 8);
    assert.equal(ctx.calls.filter((c) => c.op === "lineTo").length, 2);
    assert.equal(ctx.lineCap, "butt", "renderShape must restore canvas state after drawing");
  });

  test("BUG-MARKUP-003: highlight tool renders 0.35 alpha at 4x stroke width without leaking globalAlpha", async () => {
    const m = await requireMarkupModule();

    assert.equal(m.highlightStrokeWidth(2), 8);
    assert.equal(m.highlightStrokeWidth(4), 16);
    assert.equal(m.highlightStrokeWidth(8), 32);

    const tapHighlight: HighlightShape = {
      id: "hl-dot",
      kind: "highlight",
      color: "#eab308",
      width: 4,
      points: [{ x: 100, y: 120 }],
    };
    assert.equal(m.isZeroSizeShape(tapHighlight), false, "single-tap highlight dot must be kept");

    const dragHighlight: HighlightShape = {
      id: "hl-line",
      kind: "highlight",
      color: "#22c55e",
      width: 2,
      points: [
        { x: 10, y: 20 },
        { x: 110, y: 20 },
      ],
    };
    const followUpPen: PenShape = {
      id: "pen-after",
      kind: "pen",
      color: "#111827",
      width: 2,
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ],
    };

    const ctx = new RecordingCanvas2DContext();
    m.renderShapes(ctx, [tapHighlight, dragHighlight, followUpPen]);

    const dotFill = ctx.calls.find((c) => c.op === "fill");
    assert.ok(dotFill, "single-tap highlight must call fill()");
    assertClose(dotFill.state.globalAlpha, 0.35, 1e-9, "highlight dot globalAlpha");
    const dotArc = ctx.calls.find((c) => c.op === "arc");
    assert.ok(dotArc);
    assert.equal(dotArc.args[2], 8, "highlight dot radius must be (4 * 4) / 2 = 8");

    const strokes = ctx.calls.filter((c) => c.op === "stroke");
    assert.equal(strokes.length, 2);
    assertClose(strokes[0]!.state.globalAlpha, 0.35, 1e-9, "highlight line alpha");
    assert.equal(strokes[0]!.state.lineWidth, 8, "highlight width=2 must render at 8px");
    assertClose(strokes[1]!.state.globalAlpha, 1, 1e-9, "subsequent pen must not inherit 0.35 alpha");
    assertClose(ctx.globalAlpha, 1, 1e-9, "context globalAlpha must be restored to 1");
  });

  test("BUG-MARKUP-004: arrow tool computes symmetric 0.45rad arrowhead wings across all quadrants and discards zero-size drags", async () => {
    const m = await requireMarkupModule();

    // Head length clamping: max(10, 3.5 * w)
    assert.equal(m.arrowHeadLength(2), 10);
    assert.equal(m.arrowHeadLength(4), 14);
    assert.equal(m.arrowHeadLength(8), 28);

    // Zero-length arrow returns null head and is discarded by gesture machine
    assert.equal(m.computeArrowHead({ x: 50, y: 50 }, { x: 50, y: 50 }, 4), null);
    const zeroArrow: ArrowShape = {
      id: "arr-zero",
      kind: "arrow",
      color: "#ef4444",
      width: 4,
      from: { x: 50, y: 50 },
      to: { x: 50, y: 50 },
    };
    assert.equal(m.isZeroSizeShape(zeroArrow), true);

    let session = m.createMarkupSession();
    session = m.startDrawGesture(session, 1, zeroArrow);
    session = m.endGesture(session, 1);
    assert.equal(session.doc.shapes.length, 0, "zero-drag arrow must not commit");
    assert.equal(session.doc.past.length, 0, "zero-drag arrow must not push undo entry");

    // Verify wing symmetry and exact length across all 4 quadrants + horizontal/vertical
    const vectors: Array<[MarkupPoint, MarkupPoint]> = [
      [{ x: 0, y: 0 }, { x: 100, y: 0 }],
      [{ x: 100, y: 0 }, { x: 0, y: 0 }],
      [{ x: 0, y: 0 }, { x: 0, y: 100 }],
      [{ x: 0, y: 100 }, { x: 0, y: 0 }],
      [{ x: 10, y: 20 }, { x: 90, y: 80 }],
      [{ x: 90, y: 80 }, { x: 10, y: 20 }],
      [{ x: 90, y: 20 }, { x: 10, y: 80 }],
      [{ x: 10, y: 80 }, { x: 90, y: 20 }],
    ];
    for (const [from, to] of vectors) {
      const head = m.computeArrowHead(from, to, 4);
      assert.ok(head, "non-zero arrow must produce arrowhead");
      assert.deepEqual(head.tip, to);
      const lenLeft = Math.hypot(head.left.x - head.tip.x, head.left.y - head.tip.y);
      const lenRight = Math.hypot(head.right.x - head.tip.x, head.right.y - head.tip.y);
      assertClose(lenLeft, 14, 1e-6, "left wing length");
      assertClose(lenRight, 14, 1e-6, "right wing length");

      // Both wings must point backward relative to shaft direction at exact cos(0.45)
      const sx = to.x - from.x;
      const sy = to.y - from.y;
      const sLen = Math.hypot(sx, sy);
      const ux = sx / sLen;
      const uy = sy / sLen;
      const dotLeft = ((head.left.x - to.x) * (-ux) + (head.left.y - to.y) * (-uy)) / lenLeft;
      const dotRight = ((head.right.x - to.x) * (-ux) + (head.right.y - to.y) * (-uy)) / lenRight;
      assertClose(dotLeft, Math.cos(0.45), 1e-6, "left wing angle");
      assertClose(dotRight, Math.cos(0.45), 1e-6, "right wing angle");
    }

    // Canvas2D rendering draws both shaft and wings (2 stroke calls)
    const ctx = new RecordingCanvas2DContext();
    m.renderShape(ctx, {
      id: "arr-ok",
      kind: "arrow",
      color: "#f97316",
      width: 4,
      from: { x: 10, y: 20 },
      to: { x: 110, y: 20 },
    });
    assert.equal(ctx.calls.filter((c) => c.op === "stroke").length, 2);
  });

  test("BUG-MARKUP-005: rect tool normalizes bounds across all 4 drag directions and discards zero-size drags", async () => {
    const m = await requireMarkupModule();

    const expected: MarkupRect = { x: 20, y: 30, width: 100, height: 60 };
    assert.deepEqual(m.normalizeRect({ x: 20, y: 30 }, { x: 120, y: 90 }), expected); // TL -> BR
    assert.deepEqual(m.normalizeRect({ x: 120, y: 90 }, { x: 20, y: 30 }), expected); // BR -> TL
    assert.deepEqual(m.normalizeRect({ x: 120, y: 30 }, { x: 20, y: 90 }), expected); // TR -> BL
    assert.deepEqual(m.normalizeRect({ x: 20, y: 90 }, { x: 120, y: 30 }), expected); // BL -> TR

    // Zero-size rect discarded
    const zeroRect: RectShape = {
      id: "rect-zero",
      kind: "rect",
      color: "#ef4444",
      width: 2,
      from: { x: 15, y: 15 },
      to: { x: 15, y: 15 },
    };
    assert.equal(m.isZeroSizeShape(zeroRect), true);
    let session = m.createMarkupSession();
    session = m.startDrawGesture(session, 1, zeroRect);
    session = m.endGesture(session, 1);
    assert.equal(session.doc.shapes.length, 0);
    assert.equal(session.doc.past.length, 0);

    // Reverse drag commits and renders positive width/height
    session = m.startDrawGesture(session, 1, { ...zeroRect, id: "rect-rev", from: { x: 120, y: 90 }, to: { x: 120, y: 90 } });
    session = m.moveGesture(session, 1, { x: 20, y: 30 });
    session = m.endGesture(session, 1);
    assert.equal(session.doc.shapes.length, 1);

    const ctx = new RecordingCanvas2DContext();
    m.renderShape(ctx, session.doc.shapes[0]!);
    const rectCall = ctx.calls.find((c) => c.op === "strokeRect");
    assert.ok(rectCall, "rect must emit strokeRect()");
    assert.deepEqual(rectCall.args, [20, 30, 100, 60]);
  });

  test("BUG-MARKUP-006: ellipse tool normalizes center and radii across all 4 drag directions and discards zero-size drags", async () => {
    const m = await requireMarkupModule();

    const zeroEllipse: EllipseShape = {
      id: "ell-zero",
      kind: "ellipse",
      color: "#22c55e",
      width: 4,
      from: { x: 80, y: 80 },
      to: { x: 80, y: 80 },
    };
    assert.equal(m.isZeroSizeShape(zeroEllipse), true);

    let session = m.createMarkupSession();
    session = m.startDrawGesture(session, 1, zeroEllipse);
    session = m.endGesture(session, 1);
    assert.equal(session.doc.shapes.length, 0);
    assert.equal(session.doc.past.length, 0);

    // All 4 drag corners produce identical center (70, 60) and radii (50, 30)
    const pairs: Array<[MarkupPoint, MarkupPoint]> = [
      [{ x: 20, y: 30 }, { x: 120, y: 90 }],
      [{ x: 120, y: 90 }, { x: 20, y: 30 }],
      [{ x: 120, y: 30 }, { x: 20, y: 90 }],
      [{ x: 20, y: 90 }, { x: 120, y: 30 }],
    ];
    for (const [from, to] of pairs) {
      const ctx = new RecordingCanvas2DContext();
      m.renderShape(ctx, { id: "ell", kind: "ellipse", color: "#22c55e", width: 4, from, to });
      const call = ctx.calls.find((c) => c.op === "ellipse");
      assert.ok(call, "ellipse must call ctx.ellipse()");
      assert.deepEqual(call.args.slice(0, 5), [70, 60, 50, 30, 0]);
      assertClose(call.args[5] as number, 0);
      assertClose(call.args[6] as number, Math.PI * 2);
    }

    // Flat 1D drag (width > 0, height = 0) is NOT zero-size and renders cleanly without NaN
    const flatEllipse: EllipseShape = {
      id: "ell-flat",
      kind: "ellipse",
      color: "#22c55e",
      width: 4,
      from: { x: 10, y: 50 },
      to: { x: 90, y: 50 },
    };
    assert.equal(m.isZeroSizeShape(flatEllipse), false);
    const ctxFlat = new RecordingCanvas2DContext();
    m.renderShape(ctxFlat, flatEllipse);
    const flatCall = ctxFlat.calls.find((c) => c.op === "ellipse");
    assert.ok(flatCall);
    assert.deepEqual(flatCall.args.slice(0, 4), [50, 50, 40, 0]);
  });

  test("BUG-MARKUP-007: text tool trims on commit, ignores empty input, computes halo/ink-box, and strokes halo before fill", async () => {
    const m = await requireMarkupModule();

    // Halo width: max(fontSize / 6, 2)
    assertClose(m.textHaloWidth(14), 14 / 6);
    assertClose(m.textHaloWidth(18), 3);
    assertClose(m.textHaloWidth(48), 8);
    assertClose(m.textHaloWidth(6), 2, 1e-9, "minimum halo width is 2px");

    // Contrasting halo color: white text gets dark halo; dark/colored text gets light halo
    assert.equal(m.textHaloColor("#ffffff"), "rgba(0,0,0,0.65)");
    assert.equal(m.textHaloColor("#FFFFFF"), "rgba(0,0,0,0.65)");
    assert.equal(m.textHaloColor("#111827"), "rgba(255,255,255,0.85)");
    assert.equal(m.textHaloColor("#ef4444"), "rgba(255,255,255,0.85)");

    // Inline text lifecycle
    let session = m.createMarkupSession();
    session = m.beginTextEdit(session, { x: 40, y: 60 });
    assert.deepEqual(session.pendingText, { x: 40, y: 60, initial: "" });

    // Second beginTextEdit while one is already active must NOT clobber existing anchor
    const unchanged = m.beginTextEdit(session, { x: 200, y: 300 }, "clobber");
    assert.deepEqual(unchanged.pendingText, { x: 40, y: 60, initial: "" });

    // Whitespace-only commit clears pendingText without creating shape or undo history
    session = m.commitTextEdit(session, "   \t\n  ", { id: "t-empty", color: "#ef4444", fontSize: 18 });
    assert.equal(session.pendingText, null);
    assert.equal(session.doc.shapes.length, 0);
    assert.equal(session.doc.past.length, 0);

    // Cancel clears pendingText without mutating doc
    session = m.beginTextEdit(session, { x: 10, y: 20 });
    session = m.cancelTextEdit(session);
    assert.equal(session.pendingText, null);
    assert.equal(session.doc.shapes.length, 0);

    // Valid text trims leading/trailing whitespace and commits
    session = m.beginTextEdit(session, { x: 50, y: 75 });
    session = m.commitTextEdit(session, "  Fix alignment  ", {
      id: "t-1",
      color: "#ffffff",
      fontSize: 24,
    });
    assert.equal(session.pendingText, null);
    assert.equal(session.doc.shapes.length, 1);
    const txt = session.doc.shapes[0] as TextShape;
    assert.equal(txt.kind, "text");
    assert.equal(txt.text, "Fix alignment");
    assert.deepEqual(txt.at, { x: 50, y: 75 });

    // Ink box accounts for halo expansion (halo = 24/6 = 4 -> half = 2)
    const inkBox = m.computeTextInkBox(txt, {
      actualBoundingBoxLeft: 1,
      actualBoundingBoxRight: 119,
      actualBoundingBoxAscent: 2,
      actualBoundingBoxDescent: 22,
    });
    assert.deepEqual(inkBox, { x: 47, y: 71, width: 124, height: 28 });

    // Canvas2D rendering strokes contrasting halo BEFORE filling text
    const ctx = new RecordingCanvas2DContext();
    m.renderShape(ctx, txt);
    const strokeIdx = ctx.calls.findIndex((c) => c.op === "strokeText");
    const fillIdx = ctx.calls.findIndex((c) => c.op === "fillText");
    assert.ok(strokeIdx >= 0 && fillIdx > strokeIdx, "halo strokeText must precede fillText");
    assert.equal(ctx.calls[strokeIdx]!.state.strokeStyle, "rgba(0,0,0,0.65)");
    assert.equal(ctx.calls[strokeIdx]!.state.lineWidth, 4);
    assert.equal(ctx.calls[strokeIdx]!.state.textBaseline, "top");
    assert.ok(ctx.calls[strokeIdx]!.state.font.startsWith("600 24px "));
    assert.equal(ctx.calls[fillIdx]!.state.fillStyle, "#ffffff");
    assert.deepEqual(ctx.calls[fillIdx]!.args, ["Fix alignment", 50, 75]);
  });

  test("BUG-MARKUP-008: text input key handler is IME-safe on Enter and cancels on Escape", async () => {
    const m = await requireMarkupModule();

    assert.equal(m.handleTextInputKeyDown({ key: "Enter", isComposing: false }), "commit");
    assert.equal(m.handleTextInputKeyDown({ key: "Enter" }), "commit");
    assert.equal(
      m.handleTextInputKeyDown({ key: "Enter", isComposing: true }),
      "ignore",
      "IME composition Enter must never prematurely commit text",
    );
    assert.equal(m.handleTextInputKeyDown({ key: "Escape", isComposing: false }), "cancel");
    assert.equal(m.handleTextInputKeyDown({ key: "Escape", isComposing: true }), "cancel");
    assert.equal(m.handleTextInputKeyDown({ key: "a", isComposing: false }), "ignore");
    assert.equal(m.handleTextInputKeyDown({ key: "Backspace", isComposing: false }), "ignore");
  });

  test("BUG-MARKUP-009: eraser click removes only topmost hit shape and creates no undo entry on miss", async () => {
    const m = await requireMarkupModule();

    const bottom: RectShape = {
      id: "rect-bottom",
      kind: "rect",
      color: "#ef4444",
      width: 4,
      from: { x: 10, y: 10 },
      to: { x: 110, y: 110 },
    };
    const top: RectShape = {
      id: "rect-top",
      kind: "rect",
      color: "#3b82f6",
      width: 4,
      from: { x: 10, y: 10 },
      to: { x: 110, y: 110 },
    };

    let session = m.createMarkupSession();
    session = { ...session, doc: m.commitShapes(session.doc, [bottom, top]) };
    const pastBefore = session.doc.past.length;

    // Click on empty interior far from borders (center of 100x100 hollow rect is 50px away > 10px hit radius)
    session = m.startEraseGesture(session, 1, { x: 60, y: 60 }, deterministicTextMeasurer);
    session = m.endGesture(session, 1);
    assert.equal(session.doc.shapes.length, 2, "clicking interior of hollow rect must miss");
    assert.equal(session.doc.past.length, pastBefore, "missed erase must not push undo entry");

    // Click on overlapping top edge hits ONLY topmost shape ("rect-top")
    const hit = m.findTopmostHitShape(session.doc.shapes, { x: 60, y: 12 }, deterministicTextMeasurer);
    assert.equal(hit?.id, "rect-top");

    session = m.startEraseGesture(session, 1, { x: 60, y: 12 }, deterministicTextMeasurer);
    assert.deepEqual(
      m.getVisibleShapes(session).map((s) => s.id),
      ["rect-bottom"],
      "live visible shapes must preview erased topmost shape before pointerUp",
    );
    session = m.endGesture(session, 1);
    assert.deepEqual(
      session.doc.shapes.map((s) => s.id),
      ["rect-bottom"],
      "only topmost shape may be removed on click erase",
    );
    assert.equal(session.doc.past.length, pastBefore + 1);
  });

  test("BUG-MARKUP-010: eraser honors 4px drag threshold and sweeps all 6 shape kinds in one atomic undo entry", async () => {
    const m = await requireMarkupModule();

    // Place all 6 shape kinds along y = 100 from x = 20 to x = 420
    const shapes: MarkupShape[] = [
      { id: "s-pen", kind: "pen", color: "#ef4444", width: 4, points: [{ x: 20, y: 80 }, { x: 20, y: 120 }] },
      { id: "s-hl", kind: "highlight", color: "#eab308", width: 4, points: [{ x: 90, y: 80 }, { x: 90, y: 120 }] },
      { id: "s-arr", kind: "arrow", color: "#3b82f6", width: 4, from: { x: 160, y: 70 }, to: { x: 160, y: 130 } },
      { id: "s-rect", kind: "rect", color: "#22c55e", width: 4, from: { x: 220, y: 80 }, to: { x: 270, y: 120 } },
      { id: "s-ell", kind: "ellipse", color: "#f97316", width: 4, from: { x: 300, y: 80 }, to: { x: 350, y: 120 } },
      { id: "s-txt", kind: "text", color: "#111827", fontSize: 18, at: { x: 380, y: 92 }, text: "Note" },
      { id: "s-safe", kind: "rect", color: "#111827", width: 4, from: { x: 10, y: 300 }, to: { x: 60, y: 350 } },
    ];

    // Also verify arrow arrowhead wing hit-testing specifically (off the shaft)
    const wingArrow: ArrowShape = {
      id: "s-arr-wing",
      kind: "arrow",
      color: "#3b82f6",
      width: 8,
      from: { x: 500, y: 100 },
      to: { x: 600, y: 100 },
    };
    const head = m.computeArrowHead(wingArrow.from, wingArrow.to, wingArrow.width);
    assert.ok(head);
    assert.equal(
      m.hitTestShape(wingArrow, head.left, head.left),
      true,
      "eraser must hit arrow wing tip even when off the shaft",
    );

    // Sub-threshold movement (< 4px) must remain in "pressed" phase even when moving within hit radius of s-pen (x=20, hit radius 10 -> hits at x>=10)
    let subSession = m.createMarkupSession();
    subSession = { ...subSession, doc: m.commitShapes(subSession.doc, shapes) };
    subSession = m.startEraseGesture(subSession, 1, { x: 7.5, y: 100 }, deterministicTextMeasurer); // dist to s-pen = 12.5 > 10 (miss)
    subSession = m.moveGesture(subSession, 1, { x: 11, y: 100 }, deterministicTextMeasurer); // moved 3.5px < 4px; dist to s-pen = 9 <= 10, MUST NOT sweep yet
    assert.equal(subSession.gesture?.kind, "erase");
    if (subSession.gesture?.kind === "erase") {
      assert.equal(subSession.gesture.phase, "pressed");
      assert.equal(subSession.gesture.erasedIds.size, 0, "sub-4px jitter must not enter dragging sweep");
    }
    // Crossing >= 4px threshold transitions to "dragging" and immediately sweeps s-pen
    subSession = m.moveGesture(subSession, 1, { x: 11.6, y: 100 }, deterministicTextMeasurer); // moved 4.1px >= 4px
    assert.equal(subSession.gesture?.kind, "erase");
    if (subSession.gesture?.kind === "erase") {
      assert.equal(subSession.gesture.phase, "dragging");
      assert.equal(subSession.gesture.erasedIds.has("s-pen"), true, "crossing 4px threshold must sweep intersecting shape");
    }

    // Full sweep >= 4px across all 6 shapes at y = 100 removes all 6 in ONE atomic undo entry
    let session = m.createMarkupSession();
    session = { ...session, doc: m.commitShapes(session.doc, shapes) };
    const pastBefore = session.doc.past.length;
    session = m.startEraseGesture(session, 1, { x: 0, y: 100 }, deterministicTextMeasurer);
    session = m.moveGesture(session, 1, { x: 200, y: 100 }, deterministicTextMeasurer);
    session = m.moveGesture(session, 1, { x: 440, y: 100 }, deterministicTextMeasurer);
    assert.equal(session.gesture?.kind, "erase");
    if (session.gesture?.kind === "erase") {
      assert.equal(session.gesture.phase, "dragging");
    }
    assert.deepEqual(
      m.getVisibleShapes(session).map((s) => s.id),
      ["s-safe"],
      "live erase preview must hide all 6 swept shapes across every shape kind",
    );
    session = m.endGesture(session, 1);
    assert.deepEqual(
      session.doc.shapes.map((s) => s.id),
      ["s-safe"],
    );
    assert.equal(session.doc.past.length, pastBefore + 1, "entire sweep must push exactly 1 undo entry");

    // Undo restores all 6 erased shapes in one step
    session = m.undoSession(session);
    assert.equal(session.doc.shapes.length, 7);
  });

  test("BUG-MARKUP-011: undo, redo, branching, and undoable clearAll preserve immutable document snapshots", async () => {
    const m = await requireMarkupModule();

    let doc = m.createMarkupDocument();
    assert.equal(m.canUndoDocument(doc), false);
    assert.equal(m.canRedoDocument(doc), false);

    // clearDocument on empty doc is a strict no-op (does not push empty snapshot to past)
    const clearedEmpty = m.clearDocument(doc);
    assert.equal(clearedEmpty.past.length, 0);
    assert.equal(m.canUndoDocument(clearedEmpty), false);

    const s1: PenShape = { id: "1", kind: "pen", color: "#ef4444", width: 4, points: [{ x: 1, y: 1 }] };
    const s2: PenShape = { id: "2", kind: "pen", color: "#3b82f6", width: 4, points: [{ x: 2, y: 2 }] };
    const s3: PenShape = { id: "3", kind: "pen", color: "#22c55e", width: 4, points: [{ x: 3, y: 3 }] };

    doc = m.addShape(doc, s1);
    doc = m.addShape(doc, s2);
    assert.deepEqual(doc.shapes.map((s) => s.id), ["1", "2"]);
    assert.equal(m.canUndoDocument(doc), true);
    assert.equal(m.canRedoDocument(doc), false);

    // Undo -> Redo round-trip
    doc = m.undoDocument(doc);
    assert.deepEqual(doc.shapes.map((s) => s.id), ["1"]);
    assert.equal(m.canRedoDocument(doc), true);

    doc = m.redoDocument(doc);
    assert.deepEqual(doc.shapes.map((s) => s.id), ["1", "2"]);
    assert.equal(m.canRedoDocument(doc), false);

    // Branching: draw s3 after undo clears future stack
    doc = m.undoDocument(doc);
    assert.equal(m.canRedoDocument(doc), true);
    doc = m.addShape(doc, s3);
    assert.deepEqual(doc.shapes.map((s) => s.id), ["1", "3"]);
    assert.equal(m.canRedoDocument(doc), false, "new mutation after undo must discard redo branch");
    assert.equal(doc.future.length, 0);

    // Clear all is undoable
    doc = m.clearDocument(doc);
    assert.equal(doc.shapes.length, 0);
    assert.equal(m.canUndoDocument(doc), true);
    doc = m.undoDocument(doc);
    assert.deepEqual(doc.shapes.map((s) => s.id), ["1", "3"], "undo after clearAll must restore all shapes");

    // Repeated undo/redo at stack boundaries remain safe no-ops
    doc = m.undoDocument(m.undoDocument(m.undoDocument(m.undoDocument(doc))));
    assert.equal(doc.shapes.length, 0);
    assert.equal(m.canUndoDocument(doc), false);
    const redoToEnd = m.redoDocument(m.redoDocument(m.redoDocument(m.redoDocument(doc))));
    assert.equal(redoToEnd.shapes.length, 0, "replaying through final clearAll lands on empty canvas");
    assert.equal(m.canRedoDocument(redoToEnd), false);
    const freshRedoNoop = m.redoDocument(m.createMarkupDocument());
    assert.equal(freshRedoNoop.shapes.length, 0);
    assert.equal(m.canRedoDocument(freshRedoNoop), false);
  });

  test("BUG-MARKUP-012: session undo cancels active meaningful gesture before popping history and isolates foreign pointers", async () => {
    const m = await requireMarkupModule();

    const s1: PenShape = { id: "committed-1", kind: "pen", color: "#ef4444", width: 4, points: [{ x: 5, y: 5 }] };
    let session = m.createMarkupSession();
    session = { ...session, doc: m.addShape(session.doc, s1) };

    // Start meaningful draw gesture on pointer 10
    const liveRect: RectShape = {
      id: "live-rect",
      kind: "rect",
      color: "#3b82f6",
      width: 4,
      from: { x: 10, y: 10 },
      to: { x: 10, y: 10 },
    };
    session = m.startDrawGesture(session, 10, liveRect);
    assert.equal(m.hasMeaningfulGesture(session.gesture), false, "zero-size active rect is not meaningful yet");

    // Foreign pointer 99 move/end/start must be ignored while pointer 10 owns gesture
    session = m.moveGesture(session, 99, { x: 80, y: 80 });
    assert.deepEqual((m.getActiveDrawShape(session) as RectShape).to, { x: 10, y: 10 });
    session = m.endGesture(session, 99);
    assert.ok(session.gesture !== null, "foreign pointerUp must not end pointer 10 gesture");

    // Pointer 10 moves -> gesture is now meaningful
    session = m.moveGesture(session, 10, { x: 80, y: 90 });
    assert.equal(m.hasMeaningfulGesture(session.gesture), true);
    assert.equal(m.canUndoSession(session), true);

    // First undoSession cancels the in-progress gesture WITHOUT popping committed-1
    session = m.undoSession(session);
    assert.equal(session.gesture, null);
    assert.deepEqual(
      session.doc.shapes.map((s) => s.id),
      ["committed-1"],
      "undo during meaningful gesture must cancel gesture first and preserve committed shapes",
    );

    // Undo during a zero-size non-meaningful gesture DOES pop committed history
    session = m.startDrawGesture(session, 11, liveRect);
    session = m.undoSession(session);
    assert.equal(session.gesture, null);
    assert.equal(session.doc.shapes.length, 0, "undo during zero-size gesture must pop committed past");

    // cancelGesture discards active gesture without committing
    session = m.redoSession(session);
    session = m.startDrawGesture(session, 12, { ...liveRect, to: { x: 50, y: 50 } });
    session = m.cancelGesture(session, 12);
    assert.equal(session.gesture, null);
    assert.deepEqual(session.doc.shapes.map((s) => s.id), ["committed-1"]);
  });

  test("BUG-MARKUP-013: global keyboard handler prioritizes canceling pending text on Escape and maps platform undo/redo", async () => {
    const m = await requireMarkupModule();

    const s1: PenShape = { id: "k1", kind: "pen", color: "#ef4444", width: 4, points: [{ x: 10, y: 10 }] };
    let session = m.createMarkupSession();
    session = { ...session, doc: m.addShape(session.doc, s1) };
    session = m.beginTextEdit(session, { x: 30, y: 40 });

    // Escape with pendingText active -> cancels text only, does NOT exit markup
    const escText = m.handleMarkupGlobalKeyDown(session, { key: "Escape", isMac: true });
    assert.equal(escText.action, "cancel-text");
    assert.equal(escText.nextState.pendingText, null);
    session = escText.nextState;

    // Escape with no pendingText -> exits markup
    const escExit = m.handleMarkupGlobalKeyDown(session, { key: "Escape", isMac: true });
    assert.equal(escExit.action, "exit-markup");

    // macOS Cmd+Z / Cmd+Shift+Z (Ctrl+Z ignored on macOS; Cmd+Z ignored on Windows/Linux)
    const macCtrlIgnored = m.handleMarkupGlobalKeyDown(session, { key: "z", ctrlKey: true, isMac: true });
    assert.equal(macCtrlIgnored.action, "ignore");

    const macUndo = m.handleMarkupGlobalKeyDown(session, { key: "z", metaKey: true, isMac: true });
    assert.equal(macUndo.action, "undo");
    assert.equal(macUndo.nextState.doc.shapes.length, 0);

    const macRedo = m.handleMarkupGlobalKeyDown(macUndo.nextState, {
      key: "Z",
      metaKey: true,
      shiftKey: true,
      isMac: true,
    });
    assert.equal(macRedo.action, "redo");
    assert.equal(macRedo.nextState.doc.shapes.length, 1);

    // Windows/Linux Ctrl+Z / Ctrl+Shift+Z
    const winMetaIgnored = m.handleMarkupGlobalKeyDown(session, { key: "z", metaKey: true, isMac: false });
    assert.equal(winMetaIgnored.action, "ignore");

    const winUndo = m.handleMarkupGlobalKeyDown(session, { key: "z", ctrlKey: true, isMac: false });
    assert.equal(winUndo.action, "undo");
    assert.equal(winUndo.nextState.doc.shapes.length, 0);

    const winRedo = m.handleMarkupGlobalKeyDown(winUndo.nextState, {
      key: "z",
      ctrlKey: true,
      shiftKey: true,
      isMac: false,
    });
    assert.equal(winRedo.action, "redo");
    assert.equal(winRedo.nextState.doc.shapes.length, 1);

    // Editable targets and Alt-modified combos must be ignored
    const editableIgnored = m.handleMarkupGlobalKeyDown(session, {
      key: "z",
      metaKey: true,
      isMac: true,
      isEditableTarget: true,
    });
    assert.equal(editableIgnored.action, "ignore");
    assert.equal(editableIgnored.nextState.doc.shapes.length, 1);

    const altIgnored = m.handleMarkupGlobalKeyDown(session, {
      key: "z",
      metaKey: true,
      altKey: true,
      isMac: true,
    });
    assert.equal(altIgnored.action, "ignore");
  });

  test("BUG-MARKUP-014: clampDpr and canvas dimension math clamp to [1, 4], enforce maxPixels, and guard non-finite inputs", async () => {
    const m = await requireMarkupModule();

    // Boundary triples and non-finite inputs for clampDpr
    assert.equal(m.clampDpr(Number.NaN), 1);
    assert.equal(m.clampDpr(Number.POSITIVE_INFINITY), 1);
    assert.equal(m.clampDpr(Number.NEGATIVE_INFINITY), 1);
    assert.equal(m.clampDpr(-2), 1);
    assert.equal(m.clampDpr(0), 1);
    assert.equal(m.clampDpr(0.5), 1);
    assert.equal(m.clampDpr(1), 1);
    assert.equal(m.clampDpr(2), 2);
    assert.equal(m.clampDpr(3.25), 3.25);
    assert.equal(m.clampDpr(4), 4);
    assert.equal(m.clampDpr(8), 4);

    // Without maxPixels, scale matches clamped DPR
    assert.equal(m.computeEffectiveScale(1000, 500, 2), 2);
    assert.deepEqual(m.computeCanvasDimensions(1000, 500, 2), { scale: 2, width: 2000, height: 1000 });

    // With maxPixels = 1_000_000 on 1000x500 (area 500_000), max scale = sqrt(2) < 2
    const scaleCapped = m.computeEffectiveScale(1000, 500, 2, 1_000_000);
    assertClose(scaleCapped, Math.SQRT2, 1e-6, "maxPixels effective scale");
    const dimsCapped = m.computeCanvasDimensions(1000, 500, 2, 1_000_000);
    assert.equal(dimsCapped.width, Math.floor(1000 * Math.SQRT2));
    assert.equal(dimsCapped.height, Math.floor(500 * Math.SQRT2));
    assert.ok(dimsCapped.width * dimsCapped.height <= 1_000_000);

    // Zero or tiny dimensions clamp to at least 1x1 without NaN
    assert.deepEqual(m.computeCanvasDimensions(0, 0, 2, 1_000_000), { scale: 2, width: 1, height: 1 });
    assert.deepEqual(m.computeCanvasDimensions(0.2, 0.2, 1), { scale: 1, width: 1, height: 1 });
  });

  test("BUG-MARKUP-015: scaleShape scales all 6 shape kinds proportionally without mutating input shapes", async () => {
    const m = await requireMarkupModule();

    const factor = 2.5;
    const pen: PenShape = {
      id: "p1",
      kind: "pen",
      color: "#ef4444",
      width: 4,
      points: [
        { x: 10, y: 20 },
        { x: 30, y: 40 },
      ],
    };
    const hl: HighlightShape = {
      id: "h1",
      kind: "highlight",
      color: "#eab308",
      width: 2,
      points: [{ x: 4, y: 8 }],
    };
    const arrow: ArrowShape = {
      id: "a1",
      kind: "arrow",
      color: "#3b82f6",
      width: 4,
      from: { x: 2, y: 6 },
      to: { x: 12, y: 16 },
    };
    const rect: RectShape = {
      id: "r1",
      kind: "rect",
      color: "#22c55e",
      width: 8,
      from: { x: 10, y: 10 },
      to: { x: 50, y: 30 },
    };
    const ellipse: EllipseShape = {
      id: "e1",
      kind: "ellipse",
      color: "#f97316",
      width: 4,
      from: { x: 8, y: 12 },
      to: { x: 28, y: 32 },
    };
    const text: TextShape = {
      id: "t1",
      kind: "text",
      color: "#111827",
      fontSize: 18,
      at: { x: 20, y: 40 },
      text: "Hello",
    };

    const sPen = m.scaleShape(pen, factor);
    assert.equal(sPen.width, 10);
    assert.deepEqual(sPen.points, [
      { x: 25, y: 50 },
      { x: 75, y: 100 },
    ]);
    assert.deepEqual(pen.points, [
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ], "scaleShape must not mutate input points");
    assert.notEqual(sPen.points[0], pen.points[0]);

    const sHl = m.scaleShape(hl, factor);
    assert.equal(sHl.width, 5);
    assert.deepEqual(sHl.points, [{ x: 10, y: 20 }]);

    const sArrow = m.scaleShape(arrow, factor);
    assert.equal(sArrow.width, 10);
    assert.deepEqual(sArrow.from, { x: 5, y: 15 });
    assert.deepEqual(sArrow.to, { x: 30, y: 40 });

    const sRect = m.scaleShape(rect, factor);
    assert.equal(sRect.width, 20);
    assert.deepEqual(sRect.from, { x: 25, y: 25 });
    assert.deepEqual(sRect.to, { x: 125, y: 75 });

    const sEllipse = m.scaleShape(ellipse, factor);
    assert.equal(sEllipse.width, 10);
    assert.deepEqual(sEllipse.from, { x: 20, y: 30 });
    assert.deepEqual(sEllipse.to, { x: 70, y: 80 });

    const sText = m.scaleShape(text, factor);
    assert.equal(sText.fontSize, 45);
    assert.deepEqual(sText.at, { x: 50, y: 100 });
    assert.equal(sText.text, "Hello");
    assert.deepEqual(text.at, { x: 20, y: 40 });
  });

  test("BUG-MARKUP-016: estimateBase64Bytes computes exact decoded byte size for padded, unpadded, empty, and malformed URLs", async () => {
    const m = await requireMarkupModule();

    const makeDataUrl = (byteLen: number): string =>
      `data:image/png;base64,${Buffer.alloc(byteLen, 0x41).toString("base64")}`;

    assert.equal(m.estimateBase64Bytes("not-a-data-url"), 0);
    assert.equal(m.estimateBase64Bytes("data:image/png;base64,"), 0);
    assert.equal(m.estimateBase64Bytes(makeDataUrl(1)), 1); // == padding
    assert.equal(m.estimateBase64Bytes(makeDataUrl(2)), 2); // = padding
    assert.equal(m.estimateBase64Bytes(makeDataUrl(3)), 3); // no padding
    assert.equal(m.estimateBase64Bytes(makeDataUrl(1024)), 1024);
    assert.equal(m.estimateBase64Bytes(makeDataUrl(1025)), 1025);
    assert.equal(m.estimateBase64Bytes(makeDataUrl(1026)), 1026);
  });

  test("BUG-MARKUP-017: selectDownscaledExport walks downscale ladder honoring maxPixels and maxBytes with smallest-step fallback", async () => {
    const m = await requireMarkupModule();

    const makeSizedUrl = (bytes: number): string =>
      `data:image/png;base64,${Buffer.alloc(bytes, 0x5a).toString("base64")}`;

    // Case 1: Fits on first step (1.0) -> stops immediately without extra encodes
    const calls1: number[] = [];
    const res1 = await m.selectDownscaledExport({
      cssWidth: 800,
      cssHeight: 600,
      outputScale: 2,
      maxPixels: 4_000_000,
      maxBytes: 10_000,
      encodeAtScale: (w, h, step) => {
        calls1.push(step);
        assert.equal(w, 1600);
        assert.equal(h, 1200);
        return makeSizedUrl(4_000);
      },
    });
    assert.deepEqual(calls1, [1]);
    assert.equal(res1.stepFactor, 1);
    assert.equal(res1.byteLength, 4_000);
    assert.equal(res1.mimeType, "image/png");

    // Case 2: Exceeds maxBytes until 0.55 step -> walks [1, 0.85, 0.7, 0.55] and stops
    const calls2: Array<{ w: number; h: number; step: number }> = [];
    const res2 = await m.selectDownscaledExport({
      cssWidth: 1000,
      cssHeight: 1000,
      outputScale: 2,
      maxPixels: 1_000_000, // caps base dims to 1000x1000 before ladder
      maxBytes: 5_000,
      encodeAtScale: (w, h, step) => {
        calls2.push({ w, h, step });
        const simulatedBytes = Math.round(w * h * 0.015);
        return makeSizedUrl(simulatedBytes);
      },
    });
    assert.deepEqual(
      calls2.map((c) => c.step),
      [1, 0.85, 0.7, 0.55],
    );
    assert.equal(res2.width, 550);
    assert.equal(res2.height, 550);
    assert.equal(res2.stepFactor, 0.55);
    assert.ok(res2.byteLength <= 5_000);

    // Case 3: Every step exceeds maxBytes -> exhausts full ladder and returns smallest (0.3) fallback
    const calls3: number[] = [];
    const res3 = await m.selectDownscaledExport({
      cssWidth: 1000,
      cssHeight: 500,
      outputScale: 1,
      maxBytes: 100,
      encodeAtScale: (_w, _h, step) => {
        calls3.push(step);
        return makeSizedUrl(500);
      },
    });
    assert.deepEqual(calls3, [1, 0.85, 0.7, 0.55, 0.4, 0.3]);
    assert.equal(res3.stepFactor, 0.3);
    assert.equal(res3.width, 300);
    assert.equal(res3.height, 150);
    assert.equal(res3.byteLength, 500);
  });

  test("BUG-MARKUP-018: 240 seeded gesture sequences preserve coordinate finiteness, undo/redo conservation, and snapshot immutability", async () => {
    const m = await requireMarkupModule();

    const rng = createSeededRng(0x5eed1234);
    const randCoord = (): number => Math.round(rng() * 600);
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;

    let session = m.createMarkupSession();
    let idSeq = 0;

    for (let step = 0; step < 240; step += 1) {
      const opRoll = rng();
      const pointerId = 1 + (step % 3);

      // Snapshot past lengths & IDs before operation to prove past snapshots are never mutated
      const pastSnapshotBefore = session.doc.past.map((snap) => snap.map((s) => s.id));

      if (opRoll < 0.45) {
        const tool = pick(["pen", "highlight", "arrow", "rect", "ellipse"] as const);
        const color = pick(m.MARKUP_COLORS);
        const width = pick(m.MARKUP_STROKE_WIDTHS);
        const p0 = { x: randCoord(), y: randCoord() };
        const id = `fuzz-${++idSeq}`;
        const shape: MarkupDragShape =
          tool === "pen" || tool === "highlight"
            ? { id, kind: tool, color, width, points: [p0] }
            : { id, kind: tool, color, width, from: p0, to: p0 };
        session = m.startDrawGesture(session, pointerId, shape);
        const moves = Math.floor(rng() * 5);
        for (let k = 0; k < moves; k += 1) {
          session = m.moveGesture(session, pointerId, { x: randCoord(), y: randCoord() }, deterministicTextMeasurer);
        }
        session = rng() < 0.15 ? m.cancelGesture(session, pointerId) : m.endGesture(session, pointerId);
      } else if (opRoll < 0.60) {
        session = m.beginTextEdit(session, { x: randCoord(), y: randCoord() });
        const raw = rng() < 0.25 ? "   " : `Label ${++idSeq}`;
        session =
          rng() < 0.2
            ? m.cancelTextEdit(session)
            : m.commitTextEdit(session, raw, {
                id: `fuzz-txt-${++idSeq}`,
                color: pick(m.MARKUP_COLORS),
                fontSize: pick(m.MARKUP_FONT_SIZES),
              });
      } else if (opRoll < 0.78) {
        session = m.startEraseGesture(session, pointerId, { x: randCoord(), y: randCoord() }, deterministicTextMeasurer);
        const sweeps = Math.floor(rng() * 4);
        for (let k = 0; k < sweeps; k += 1) {
          session = m.moveGesture(session, pointerId, { x: randCoord(), y: randCoord() }, deterministicTextMeasurer);
        }
        const visibleIds = new Set(m.getVisibleShapes(session).map((s) => s.id));
        const committedIds = new Set(session.doc.shapes.map((s) => s.id));
        for (const vid of visibleIds) {
          assert.ok(committedIds.has(vid), "visibleShapes must always be a subset of committed shapes");
        }
        session = m.endGesture(session, pointerId);
      } else if (opRoll < 0.88) {
        session = m.undoSession(session);
      } else if (opRoll < 0.95) {
        session = m.redoSession(session);
      } else {
        session = m.clearSession(session);
      }

      // Invariant 1: Historical past snapshots up to min shared prefix are never mutated in place
      const shared = Math.min(pastSnapshotBefore.length, session.doc.past.length);
      for (let i = 0; i < shared; i += 1) {
        assert.deepEqual(
          session.doc.past[i]!.map((s) => s.id),
          pastSnapshotBefore[i],
          `past[${i}] mutated unexpectedly at step ${step}`,
        );
      }

      // Invariant 2: Every coordinate and dimension on every committed shape is finite
      for (const s of session.doc.shapes) {
        if (s.kind === "pen" || s.kind === "highlight") {
          assert.ok(s.points.length >= 1, "committed freehand shape must have >= 1 point");
          for (const pt of s.points) {
            assert.ok(Number.isFinite(pt.x) && Number.isFinite(pt.y));
          }
        } else if (s.kind === "text") {
          assert.ok(Number.isFinite(s.at.x) && Number.isFinite(s.at.y) && s.text.trim().length > 0);
        } else {
          assert.ok(
            Number.isFinite(s.from.x) &&
              Number.isFinite(s.from.y) &&
              Number.isFinite(s.to.x) &&
              Number.isFinite(s.to.y),
          );
          assert.equal(m.isZeroSizeShape(s), false, "zero-size geometric shape must never be committed");
        }
      }
    }

    // Invariant 3: Undo/Redo conservation — full undo reaches initial empty doc, full redo restores exact final IDs
    const finalIds = session.doc.shapes.map((s) => s.id);
    const totalPast = session.doc.past.length;
    let rewound = session;
    for (let i = 0; i < totalPast; i += 1) {
      rewound = m.undoSession(rewound);
    }
    assert.equal(rewound.doc.shapes.length, 0, "undoing all past entries must reach empty canvas");
    assert.equal(m.canUndoSession(rewound), false);

    let replayed = rewound;
    for (let i = 0; i < totalPast; i += 1) {
      replayed = m.redoSession(replayed);
    }
    assert.deepEqual(
      replayed.doc.shapes.map((s) => s.id),
      finalIds,
      "redoing all undone entries must restore exact final shape list",
    );
  });
});
