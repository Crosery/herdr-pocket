import type { Terminal } from "@xterm/xterm";
import { RAW_EMPTY_FALLBACK_MS } from "./terminalActivation";
import { isTerminalRendererReady, paintTerminalViewportImmediate } from "./terminalScroll";

interface RendererSurface {
  _renderer?: {
    _canvas?: HTMLCanvasElement;
    _gl?: WebGL2RenderingContext;
    _isAttached?: boolean;
  };
}

type Cell = { x: number; y: number };

// A scroll bar, a cursor or a non-empty *scrollback* isn't evidence of text
// in the viewport. Do not reject an intentionally blank screen or hidden text.
function findInk(term: Terminal): Cell | null {
  const buffer = term.buffer.active;
  for (let y = 0; y < term.rows; y++) {
    const row = buffer.getLine(buffer.viewportY + y);
    if (!row?.translateToString(true).trim()) continue;
    for (let x = 0; x < Math.min(term.cols, row.length); x++) {
      const cell = row.getCell(x);
      if (cell && !cell.isInvisible() && cell.getChars().trim()) return { x, y };
    }
  }
  return null;
}

/**
 * Read just the occupied cell and its neighbour, not the entire display.
 * Called at renderer handoffs, never in the normal render / scroll loop.
 * The browser can accept renderRows while the renderer is detached, lost,
 * or has silently skipped every draw. In that case dispose it *in this task*
 * so a populated DOM renderer reaches the compositor instead of a bare canvas.
 */
export function hasTerminalPixels(term: Terminal, addon: unknown): boolean {
  const renderer = (addon as RendererSurface | null)?._renderer;
  const gl = renderer?._gl;
  const canvas = renderer?._canvas;
  if (!gl || gl.isContextLost() || !canvas?.isConnected || renderer?._isAttached === false) return false;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  if (!w || !h) return false;
  const ink = findInk(term);
  if (!ink) return true;
  const x = Math.floor(w * ink.x / term.cols);
  const top = Math.floor(h * ink.y / term.rows);
  const right = Math.min(w, Math.ceil(w * (ink.x + 2) / term.cols));
  const bottom = Math.min(h, Math.ceil(h * (ink.y + 1) / term.rows));
  const bytes = new Uint8Array((right - x) * (bottom - top) * 4);
  try {
    gl.readPixels(x, h - bottom, right - x, bottom - top, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  } catch {
    return false;
  }
  for (let i = 4; i < bytes.length; i++) {
    if (bytes[i] !== bytes[i % 4]) return true;
  }
  return false;
}

export function canPromoteTerminal(term: Terminal, host: HTMLElement): boolean {
  return host.isConnected && host.clientWidth > 0 && host.clientHeight > 0 &&
    !term.modes.synchronizedOutputMode && isTerminalRendererReady(term);
}

export function paintTerminalHandoff(term: Terminal, addon: unknown, useDom: () => void): boolean {
  if (term.modes.synchronizedOutputMode) return false;
  const painted = paintTerminalViewportImmediate(term);
  if (addon && (!painted || !hasTerminalPixels(term, addon))) {
    useDom();
    return false;
  }
  return painted;
}

/** Settle window (ms) before full-canvas backing sync runs after active terminal scrollback scrolling stops. */
export const TERMINAL_BACKING_SCROLL_SETTLE_MS = 120;

/**
 * Loss is synchronous; webglcontextlost is not. A compositor can sample
 * the discarded texture before the loss listener installs xterm's DOM rows.
 * Keep the last real buffer behind the opaque WebGL layer, at CSS resolution.
 * No readback, encoders, frame loop or copy for cursor blinks. Active scrollback
 * full-canvas copies are debounced until scroll settles (~120ms) while fresh
 * mounts, resizes, promotions, and in-place renders paint immediately.
 */
export function createTerminalBacking(term: Terminal, settleMs = TERMINAL_BACKING_SCROLL_SETTLE_MS) {
  let surface: CanvasRenderingContext2D | null = null;
  let viewport = -1;
  let lastStyleWidth = "";
  let lastStyleHeight = "";
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingAddon: unknown = null;

  function cancelPending() {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    pendingAddon = null;
  }

  function release() {
    cancelPending();
    if (!surface) return;
    const { canvas } = surface;
    surface = null;
    canvas.remove();
    canvas.width = canvas.height = 0;
    viewport = -1;
    lastStyleWidth = "";
    lastStyleHeight = "";
  }

  function syncBackingStyle(layer: HTMLCanvasElement, src: HTMLCanvasElement) {
    if (lastStyleWidth !== src.style.width) {
      layer.style.width = src.style.width;
      lastStyleWidth = src.style.width;
    }
    if (lastStyleHeight !== src.style.height) {
      layer.style.height = src.style.height;
      lastStyleHeight = src.style.height;
    }
  }

  function paint(addon: unknown, start = 0, end = term.rows - 1, force = false) {
    const renderer = (addon as RendererSurface | null)?._renderer;
    const src = renderer?._canvas;
    if (!src?.isConnected || !src.parentElement || !src.width || !src.height ||
        term.options.allowTransparency || term.modes.synchronizedOutputMode || renderer?._gl?.isContextLost()) return;
    if (surface && surface.canvas.parentElement !== src.parentElement) release();
    const isFresh = !surface;
    if (!surface) {
      const layer = src.ownerDocument.createElement("canvas");
      surface = layer.getContext("2d");
      if (!surface) return;
      layer.inert = true;
      layer.setAttribute("aria-hidden", "true");
      layer.dataset.terminalBacking = "";
      layer.style.pointerEvents = "none";
      src.before(layer);
    }
    const layer = surface.canvas;
    const width = Math.ceil(parseFloat(src.style.width)) || src.width;
    const height = Math.ceil(parseFloat(src.style.height)) || src.height;
    const curViewport = term.buffer.active.viewportY;
    const moved = viewport !== curViewport;
    const sizeChanged = layer.width !== width || layer.height !== height;

    // Debounce full-canvas copies during active scrollback scrolling when a sized backing already exists.
    if (!force && !isFresh && !sizeChanged && moved && settleMs > 0 && typeof setTimeout === "function") {
      viewport = curViewport;
      pendingAddon = addon;
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        const settledAddon = pendingAddon;
        settleTimer = null;
        pendingAddon = null;
        if (settledAddon && surface) paint(settledAddon, 0, term.rows - 1, true);
      }, settleMs);
      return;
    }

    cancelPending();
    viewport = curViewport;
    if (sizeChanged) {
      layer.width = width;
      layer.height = height;
      start = 0;
      end = term.rows - 1;
    }
    syncBackingStyle(layer, src);
    const full = force || isFresh || sizeChanged || moved;
    const top = full ? 0 : Math.max(0, Math.floor(start * height / term.rows));
    const bottom = full ? height : Math.min(height, Math.ceil((end + 1) * height / term.rows));
    if (bottom <= top) return;
    const scale = src.height / height;
    try {
      surface.drawImage(src, 0, top * scale, src.width, (bottom - top) * scale, 0, top, width, bottom - top);
    } catch {
      // The renderer may disappear during disposal; never keep a stale copy.
      release();
    }
  }
  return { paint, release };
}

// Keep the currently presented frame over the same xterm screen only for a
// stream replacement. No URLs, no global cache, no references across mounts.
function freezeScreen(term: Terminal, addon: unknown): HTMLElement | null {
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!screen?.isConnected || !findInk(term)) return null;
  const doc = screen.ownerDocument;
  const cover = doc.createElement("div");
  cover.dataset.terminalFrozen = "";
  cover.setAttribute("aria-hidden", "true");
  cover.inert = true;
  Object.assign(cover.style, {
    position: "absolute", inset: "0", zIndex: "1", overflow: "hidden",
    background: term.options.theme?.background ?? getComputedStyle(screen).backgroundColor,
    pointerEvents: "none", userSelect: "none",
  });
  // Prefer the preserved 2D backing canvas (whose pixels survive compositor clears when WebGL
  // preserveDrawingBuffer is false), falling back to live WebGL canvas or cloned DOM rows.
  const backingCanvas = screen.querySelector<HTMLCanvasElement>("canvas[data-terminal-backing]");
  const src =
    (backingCanvas && backingCanvas.width > 0 && backingCanvas.height > 0 ? backingCanvas : null) ??
    (addon as RendererSurface | null)?._renderer?._canvas;
  if (src?.width && src.height) {
    const snapshot = doc.createElement("canvas");
    snapshot.width = src.width;
    snapshot.height = src.height;
    snapshot.style.width = "100%";
    snapshot.style.height = "100%";
    const ctx = snapshot.getContext("2d");
    if (!ctx) return null;
    try { ctx.drawImage(src, 0, 0); } catch { return null; }
    cover.append(snapshot);
  } else {
    const rows = screen.querySelector(".xterm-rows");
    if (!rows) return null;
    cover.append(rows.cloneNode(true));
  }
  screen.append(cover);
  return cover;
}

/** FIFO parse barrier + generation fence. A new snapshot may arrive before
 * the previous write callback, or send a clear-only packet before the body. */
export function createTerminalReplay(
  term: Terminal,
  getAddon: () => unknown,
  useDom: () => void,
) {
  let frame: HTMLElement | null = null;
  let generation = 0;
  let parsed = false;
  let disposed = false;
  let timeout: number | undefined;

  function release() {
    generation++;
    if (!frame) return;
    frame.remove();
    frame = null;
    window.clearTimeout(timeout);
    term.element?.removeEventListener("pointerdown", release, true);
    term.element?.removeEventListener("wheel", release, true);
    term.element?.removeEventListener("keydown", release, true);
  }

  function presented() {
    if (!frame || !parsed || term.modes.synchronizedOutputMode || !findInk(term)) return;
    // onRender is inside RenderService._renderRows. Drop the barrier before
    // falling back to DOM, which may itself synchronously fire onRender.
    const addon = getAddon();
    release();
    if (addon && !hasTerminalPixels(term, addon)) useDom();
  }

  function begin(visible: boolean) {
    const ticket = ++generation;
    parsed = false;
    if (visible && !frame) frame = freezeScreen(term, getAddon());
    if (frame) {
      window.clearTimeout(timeout);
      // A deliberately blank PTY must win even when no body follows.
      timeout = window.setTimeout(release, RAW_EMPTY_FALLBACK_MS);
      term.element?.addEventListener("pointerdown", release, true);
      term.element?.addEventListener("wheel", release, true);
      term.element?.addEventListener("keydown", release, true);
    }
    // Queue the reset after all writes belonging to the old stream rather
    // than letting a late old write land on top of the new snapshot.
    term.write("", () => { if (!disposed) term.reset(); });
    return () => {
      if (generation !== ticket) return;
      parsed = true;
    };
  }

  return { begin, presented, release, get pending() { return !!frame; }, dispose() { disposed = true; release(); } };
}
