/**
 * Defensive xterm v6 `MouseService` / `RenderService` dimensions guard.
 *
 * Root cause (5,315 production crashes in 7d):
 * In `@xterm/xterm` v6, `RenderService.dimensions` unconditionally dereferences
 * `this._renderer.value.dimensions`. When a hidden terminal tab, WebGL context loss,
 * or renderer teardown clears `_renderer.value` while a document/window `mouseup` or
 * `mousemove` listener fires `MouseService.getMouseReportCoords` or `getCoords`, xterm
 * throws `TypeError: undefined is not an object (evaluating 'this._renderer.value.dimensions')`.
 *
 * Both `getMouseReportCoords` and `getCoords` are documented to return `undefined` when
 * coordinates cannot be resolved (all xterm callers already check `if (!coords) return false`).
 */
import type { Terminal as XTerm } from "@xterm/xterm";

interface XtermRenderDimensionsLike {
  css?: {
    canvas?: { width?: number; height?: number };
    cell?: { width?: number; height?: number };
  };
}

interface XtermRenderServiceLike {
  _renderer?: { value?: { dimensions?: XtermRenderDimensionsLike } | undefined };
  hasRenderer?: () => boolean;
  dimensions?: XtermRenderDimensionsLike;
}

interface XtermMouseServiceLike {
  getMouseReportCoords?: (...args: unknown[]) => unknown;
  getCoords?: (...args: unknown[]) => unknown;
  __pocketMouseDimensionsGuarded?: boolean;
}

interface XtermCoreLike {
  _renderService?: XtermRenderServiceLike;
  _mouseService?: XtermMouseServiceLike;
  _isDisposed?: boolean;
  screenElement?: HTMLElement | null;
}

interface XtermWithInternals {
  _core?: XtermCoreLike;
}

/** Returns true strictly when `renderService` has a live renderer with finite CSS canvas & cell dimensions. */
export function hasLiveXtermRenderDimensions(renderService: XtermRenderServiceLike | null | undefined): boolean {
  if (!renderService) return false;
  try {
    if (typeof renderService.hasRenderer === "function" && !renderService.hasRenderer()) return false;
    const dims = renderService._renderer
      ? renderService._renderer.value?.dimensions
      : renderService.dimensions;
    const canvas = dims?.css?.canvas;
    const cell = dims?.css?.cell;
    if (!canvas || !cell) return false;
    return (
      typeof canvas.width === "number" &&
      Number.isFinite(canvas.width) &&
      canvas.width > 0 &&
      typeof canvas.height === "number" &&
      Number.isFinite(canvas.height) &&
      canvas.height > 0 &&
      typeof cell.width === "number" &&
      Number.isFinite(cell.width) &&
      cell.width > 0 &&
      typeof cell.height === "number" &&
      Number.isFinite(cell.height) &&
      cell.height > 0
    );
  } catch {
    return false;
  }
}

/**
 * Idempotently guards `term._core._mouseService.getMouseReportCoords` and `getCoords`
 * so pointer/mouse events during hidden tabs, WebGL disposal, or terminal teardown
 * cleanly return `undefined` instead of throwing an uncaught TypeError.
 */
export function installXtermMouseDimensionsGuard(term: Pick<XTerm, "cols" | "rows"> | XtermWithInternals | null | undefined): boolean {
  const core = (term as XtermWithInternals | null | undefined)?._core;
  const mouse = core?._mouseService;
  if (!core || !mouse) return false;
  if (mouse.__pocketMouseDimensionsGuarded) return true;

  const canResolveCoords = (elArg?: unknown): boolean => {
    if (core._isDisposed) return false;
    if (elArg !== undefined && !elArg) return false;
    return hasLiveXtermRenderDimensions(core._renderService);
  };

  if (typeof mouse.getMouseReportCoords === "function") {
    const origGetMouseReportCoords = mouse.getMouseReportCoords;
    mouse.getMouseReportCoords = function guardedGetMouseReportCoords(...args: unknown[]) {
      if (!canResolveCoords(args[1])) return undefined;
      try {
        return origGetMouseReportCoords.apply(this, args);
      } catch {
        return undefined;
      }
    };
  }

  if (typeof mouse.getCoords === "function") {
    const origGetCoords = mouse.getCoords;
    mouse.getCoords = function guardedGetCoords(...args: unknown[]) {
      if (!canResolveCoords(args[1])) return undefined;
      try {
        return origGetCoords.apply(this, args);
      } catch {
        return undefined;
      }
    };
  }

  mouse.__pocketMouseDimensionsGuarded = true;
  return true;
}
