# Browser Screenshot Markup Bug & TDD Contract Ledger

Executable failing-first TDD specification for the pure-logic browser screenshot markup engine (`apps/desktop/src/lib/browserMarkup.ts`).

All tests in [`tests/bugs/browser-markup-bugs.test.ts`](./browser-markup-bugs.test.ts) assert the **expected complete behavior** for screenshot markup drawing, editing, hit-testing, IME text input, undo/redo/clear state transitions, HiDPI coordinate scaling, and downscaled PNG export budgeting. Until `apps/desktop/src/lib/browserMarkup.ts` is implemented, every test fails strictly on `ERR_ASSERTION`.

## Reproduction Commands

Run from repository root (plain Node native TypeScript runner, matching `scripts/verify/pr.mjs`):

```sh
node --test tests/bugs/browser-markup-bugs.test.ts
```

Also compatible with the desktop test loader:

```sh
node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/browser-markup-bugs.test.ts
```

## Summary

| Case ID | Area | Target Module | Test Case | Status |
| --- | --- | --- | --- | --- |
| `BUG-MARKUP-001` | Constants & Palette | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-001: exports complete markup tools, 7-color palette, stroke widths, font sizes, and geometry constants` | Pending Implementation (Failing First) |
| `BUG-MARKUP-002` | Pen Tool | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-002: pen tool supports single-tap dot, multi-point freehand polyline, and isolated round Canvas2D stroke` | Pending Implementation (Failing First) |
| `BUG-MARKUP-003` | Highlighter Tool | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-003: highlight tool renders 0.35 alpha at 4x stroke width without leaking globalAlpha` | Pending Implementation (Failing First) |
| `BUG-MARKUP-004` | Arrow Tool | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-004: arrow tool computes symmetric 0.45rad arrowhead wings across all quadrants and discards zero-size drags` | Pending Implementation (Failing First) |
| `BUG-MARKUP-005` | Rectangle Tool | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-005: rect tool normalizes bounds across all 4 drag directions and discards zero-size drags` | Pending Implementation (Failing First) |
| `BUG-MARKUP-006` | Ellipse Tool | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-006: ellipse tool normalizes center and radii across all 4 drag directions and discards zero-size drags` | Pending Implementation (Failing First) |
| `BUG-MARKUP-007` | Text Tool | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-007: text tool trims on commit, ignores empty input, computes halo/ink-box, and strokes halo before fill` | Pending Implementation (Failing First) |
| `BUG-MARKUP-008` | IME & Text Keys | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-008: text input key handler is IME-safe on Enter and cancels on Escape` | Pending Implementation (Failing First) |
| `BUG-MARKUP-009` | Eraser Click | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-009: eraser click removes only topmost hit shape and creates no undo entry on miss` | Pending Implementation (Failing First) |
| `BUG-MARKUP-010` | Eraser Drag Sweep | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-010: eraser honors 4px drag threshold and sweeps all 6 shape kinds in one atomic undo entry` | Pending Implementation (Failing First) |
| `BUG-MARKUP-011` | Document History | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-011: undo, redo, branching, and undoable clearAll preserve immutable document snapshots` | Pending Implementation (Failing First) |
| `BUG-MARKUP-012` | Session Gestures | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-012: session undo cancels active meaningful gesture before popping history and isolates foreign pointers` | Pending Implementation (Failing First) |
| `BUG-MARKUP-013` | Global Shortcuts | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-013: global keyboard handler prioritizes canceling pending text on Escape and maps platform undo/redo` | Pending Implementation (Failing First) |
| `BUG-MARKUP-014` | DPR & Dimensions | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-014: clampDpr and canvas dimension math clamp to [1, 4], enforce maxPixels, and guard non-finite inputs` | Pending Implementation (Failing First) |
| `BUG-MARKUP-015` | Vector Scaling | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-015: scaleShape scales all 6 shape kinds proportionally without mutating input shapes` | Pending Implementation (Failing First) |
| `BUG-MARKUP-016` | Base64 Estimator | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-016: estimateBase64Bytes computes exact decoded byte size for padded, unpadded, empty, and malformed URLs` | Pending Implementation (Failing First) |
| `BUG-MARKUP-017` | Export Downscaling | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-017: selectDownscaledExport walks downscale ladder honoring maxPixels and maxBytes with smallest-step fallback` | Pending Implementation (Failing First) |
| `BUG-MARKUP-018` | Seeded Fuzz Stress | `apps/desktop/src/lib/browserMarkup.ts` | `BUG-MARKUP-018: 240 seeded gesture sequences preserve coordinate finiteness, undo/redo conservation, and snapshot immutability` | Pending Implementation (Failing First) |

---

## Public API Contract (`apps/desktop/src/lib/browserMarkup.ts`)

`apps/desktop/src/lib/browserMarkup.ts` MUST be a pure TypeScript module (zero React/JSX imports, zero DOM globals required for pure functions) exporting the types, constants, and functions below so both the desktop React overlay and Node test runners import it directly.

### 1. Data Types

```ts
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
```

### 2. Exported Constants

| Constant | Exact Value |
| --- | --- |
| `MARKUP_TOOLS` | `["pen", "highlight", "arrow", "rect", "ellipse", "text", "eraser"]` |
| `MARKUP_COLORS` | `["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#111827", "#ffffff"]` |
| `MARKUP_DEFAULT_COLOR` | `"#ef4444"` |
| `MARKUP_STROKE_WIDTHS` | `[2, 4, 8]` |
| `MARKUP_DEFAULT_STROKE_WIDTH` | `4` |
| `MARKUP_FONT_SIZES` | `[14, 18, 24, 32, 48]` |
| `MARKUP_DEFAULT_FONT_SIZE` | `18` |
| `MARKUP_HIGHLIGHT_ALPHA` | `0.35` |
| `MARKUP_HIGHLIGHT_WIDTH_MULTIPLIER` | `4` |
| `MARKUP_ARROW_HEAD_ANGLE_RAD` | `0.45` |
| `MARKUP_ERASER_HIT_RADIUS` | `8` |
| `MARKUP_ERASER_DRAG_THRESHOLD` | `4` |
| `MARKUP_DPR_MIN` | `1` |
| `MARKUP_DPR_MAX` | `4` |
| `MARKUP_DOWNSCALE_STEPS` | `[1, 0.85, 0.7, 0.55, 0.4, 0.3]` |
| `MARKUP_FONT_FAMILY` | `'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif'` |

### 3. Geometry, Styling & Canvas2D Rendering Functions

- `normalizeRect(from: MarkupPoint, to: MarkupPoint): MarkupRect`
  - Returns `{ x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) }`.
- `arrowHeadLength(strokeWidth: number): number`
  - Returns `Math.max(10, strokeWidth * 3.5)`.
- `computeArrowHead(from: MarkupPoint, to: MarkupPoint, strokeWidth: number): { tip: MarkupPoint; left: MarkupPoint; right: MarkupPoint } | null`
  - Returns `null` when `from.x === to.x && from.y === to.y`.
  - Otherwise computes `angle = Math.atan2(to.y - from.y, to.x - from.x)`, `len = arrowHeadLength(strokeWidth)`, `leftAngle = angle + Math.PI - 0.45`, `rightAngle = angle + Math.PI + 0.45`, and returns `{ tip: { x: to.x, y: to.y }, left, right }`.
- `highlightStrokeWidth(strokeWidth: number): number`
  - Returns `strokeWidth * MARKUP_HIGHLIGHT_WIDTH_MULTIPLIER`.
- `dotRadius(strokeWidth: number): number`
  - Returns `Math.max(strokeWidth / 2, 1)`.
- `textHaloWidth(fontSize: number): number`
  - Returns `Math.max(fontSize / 6, 2)`.
- `textHaloColor(fillColor: string): string`
  - Returns `"rgba(0,0,0,0.65)"` when `fillColor.trim().toLowerCase() === "#ffffff"`, otherwise `"rgba(255,255,255,0.85)"`.
- `computeTextInkBox(shape: TextShape, metrics: TextInkMetrics): MarkupRect`
  - With `halo = textHaloWidth(shape.fontSize)`:
    - `x = shape.at.x - metrics.actualBoundingBoxLeft - halo / 2`
    - `y = shape.at.y - metrics.actualBoundingBoxAscent - halo / 2`
    - `width = metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight + halo`
    - `height = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent + halo`
- `isZeroSizeShape(shape: MarkupShape): boolean`
  - `pen` / `highlight`: `shape.points.length === 0` (single-point tap renders a dot, so length `>= 1` is non-zero).
  - `text`: `shape.text.trim().length === 0`.
  - `arrow` / `rect` / `ellipse`: `shape.from.x === shape.to.x && shape.from.y === shape.to.y`.
- `renderShape(ctx: MarkupCanvas2DContext, shape: MarkupShape): void` & `renderShapes(ctx: MarkupCanvas2DContext, shapes: readonly MarkupShape[]): void`
  - Each `renderShape` wraps drawing in `ctx.save()` and `ctx.restore()`, sets `lineCap = "round"`, `lineJoin = "round"`, `strokeStyle = shape.color`, `fillStyle = shape.color`.
  - `pen`: `lineWidth = shape.width`; 1 point draws filled circle `arc(x, y, dotRadius(width), 0, Math.PI * 2)` + `fill()`; `>= 2` points strokes polyline (`moveTo` + `lineTo` + `stroke()`).
  - `highlight`: sets `globalAlpha = 0.35`, `lineWidth = highlightStrokeWidth(shape.width)`, draws dot or polyline identically to `pen`.
  - `arrow`: sets `lineWidth = shape.width`, strokes shaft `[from, to]`, then strokes wings `[left, tip, right]` when `computeArrowHead` is non-null.
  - `rect`: sets `lineWidth = shape.width`, calls `strokeRect(r.x, r.y, r.width, r.height)` on `normalizeRect(from, to)`.
  - `ellipse`: sets `lineWidth = shape.width`, calls `ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2, 0, 0, Math.PI * 2)` + `stroke()`.
  - `text`: sets `font = "600 " + shape.fontSize + "px " + MARKUP_FONT_FAMILY`, `textBaseline = "top"`, `lineWidth = textHaloWidth(shape.fontSize)`, `lineJoin = "round"`, `strokeStyle = textHaloColor(shape.color)`, calls `strokeText(shape.text, shape.at.x, shape.at.y)` **before** `fillText(shape.text, shape.at.x, shape.at.y)`.

### 4. Eraser Hit-Testing Functions

- `hitTestShape(shape: MarkupShape, a: MarkupPoint, b: MarkupPoint, measureTextInkBox?: TextInkBoxMeasurer): boolean`
  - Tests sweep segment `[a, b]` (or single point when `a` equals `b`) against:
    - `pen`: polyline `shape.points` with radius `dotRadius(shape.width) + MARKUP_ERASER_HIT_RADIUS`.
    - `highlight`: polyline `shape.points` with radius `dotRadius(highlightStrokeWidth(shape.width)) + MARKUP_ERASER_HIT_RADIUS`.
    - `arrow`: shaft `[from, to]` and arrowhead wings `[left, tip, right]` with radius `shape.width / 2 + MARKUP_ERASER_HIT_RADIUS`.
    - `rect`: closed 4-edge perimeter of `normalizeRect(from, to)` with radius `shape.width / 2 + MARKUP_ERASER_HIT_RADIUS`.
    - `ellipse`: sampled closed perimeter polyline (`>= 16` segments, ~12px step) of `normalizeRect(from, to)` with radius `shape.width / 2 + MARKUP_ERASER_HIT_RADIUS`.
    - `text`: `measureTextInkBox?.(shape)` -> `false` if null; otherwise `true` if `a` or `b` lies inside the ink box OR segment `[a, b]` distance to box perimeter `<= MARKUP_ERASER_HIT_RADIUS`.
- `findTopmostHitShape(shapes: readonly MarkupShape[], point: MarkupPoint, measureTextInkBox?: TextInkBoxMeasurer): MarkupShape | undefined`
  - Scans reverse order (`shapes.length - 1` down to `0`) and returns first hit.
- `findIntersectingShapes(shapes: readonly MarkupShape[], a: MarkupPoint, b: MarkupPoint, measureTextInkBox?: TextInkBoxMeasurer): MarkupShape[]`
  - Returns all shapes hit by segment `[a, b]` in document order.

### 5. Document History, Gesture, Text & Keyboard State Machine

- `createMarkupDocument(): MarkupDocument`
- `createMarkupSession(): MarkupSessionState`
- `commitShapes(doc: MarkupDocument, nextShapes: MarkupShape[]): MarkupDocument`
- `addShape(doc: MarkupDocument, shape: MarkupShape): MarkupDocument`
- `undoDocument(doc: MarkupDocument): MarkupDocument`
- `redoDocument(doc: MarkupDocument): MarkupDocument`
- `clearDocument(doc: MarkupDocument): MarkupDocument` (no-op when `shapes.length === 0`; otherwise pushes current shapes onto `past` and clears `future`)
- `canUndoDocument(doc: MarkupDocument): boolean`
- `canRedoDocument(doc: MarkupDocument): boolean`
- `hasMeaningfulGesture(gesture: MarkupGesture | null): boolean`
  - `false` for `null`; for `draw`: `!isZeroSizeShape(gesture.shape)`; for `erase`: `gesture.erasedIds.size > 0`.
- `startDrawGesture(state: MarkupSessionState, pointerId: number, shape: MarkupDragShape): MarkupSessionState`
- `startEraseGesture(state: MarkupSessionState, pointerId: number, origin: MarkupPoint, measureTextInkBox?: TextInkBoxMeasurer): MarkupSessionState`
- `moveGesture(state: MarkupSessionState, pointerId: number, point: MarkupPoint, measureTextInkBox?: TextInkBoxMeasurer): MarkupSessionState`
- `endGesture(state: MarkupSessionState, pointerId: number): MarkupSessionState`
- `cancelGesture(state: MarkupSessionState, pointerId: number): MarkupSessionState`
- `getVisibleShapes(state: MarkupSessionState): MarkupShape[]` (committed shapes excluding `gesture.erasedIds` during active erase)
- `getActiveDrawShape(state: MarkupSessionState): MarkupDragShape | null`
- `undoSession(state: MarkupSessionState): MarkupSessionState`
- `redoSession(state: MarkupSessionState): MarkupSessionState`
- `clearSession(state: MarkupSessionState): MarkupSessionState`
- `canUndoSession(state: MarkupSessionState): boolean`
- `canRedoSession(state: MarkupSessionState): boolean`
- `beginTextEdit(state: MarkupSessionState, at: MarkupPoint, initial?: string): MarkupSessionState`
- `commitTextEdit(state: MarkupSessionState, rawText: string, style: { id: string; color: string; fontSize: number }): MarkupSessionState`
- `cancelTextEdit(state: MarkupSessionState): MarkupSessionState`
- `handleTextInputKeyDown(event: { key: string; isComposing?: boolean }): "commit" | "cancel" | "ignore"`
- `handleMarkupGlobalKeyDown(state: MarkupSessionState, event: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; isMac: boolean; isEditableTarget?: boolean }): { action: "cancel-text" | "exit-markup" | "undo" | "redo" | "ignore"; nextState: MarkupSessionState }`

### 6. DPR Scaling, Shape Scaling & Export Downscaling

- `clampDpr(dpr: number): number` (clamps finite positive values to `[1, 4]`; `0`, negative, `NaN`, `Infinity`, `-Infinity` -> `1`)
- `computeEffectiveScale(cssWidth: number, cssHeight: number, outputScale: number, maxPixels?: number): number`
- `computeCanvasDimensions(cssWidth: number, cssHeight: number, outputScale: number, maxPixels?: number): { scale: number; width: number; height: number }`
- `scaleShape<T extends MarkupShape>(shape: T, factor: number): T`
- `estimateBase64Bytes(dataUrl: string): number`
- `selectDownscaledExport(params: { cssWidth: number; cssHeight: number; outputScale: number; maxPixels?: number; maxBytes?: number; encodeAtScale: (width: number, height: number, stepFactor: number) => Promise<string> | string }): Promise<{ dataUrl: string; mimeType: "image/png"; width: number; height: number; byteLength: number; stepFactor: number }>`
