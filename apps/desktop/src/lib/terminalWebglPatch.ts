import type { Terminal as XTerm } from "@xterm/xterm";
import { safeRefreshXterm } from "./terminalScroll";

export interface PatchedRasterizedGlyph {
  texturePage: number;
  texturePosition?: { x: number; y: number };
  size?: { x: number; y: number };
}

export interface PatchedAtlasPage {
  canvas: HTMLCanvasElement & { remove?: () => void };
  ctx?: {
    clearRect?: (x: number, y: number, w: number, h: number) => void;
    getImageData?: (sx: number, sy: number, sw: number, sh: number) => { data: Uint8ClampedArray };
  } | null;
  glyphs?: PatchedRasterizedGlyph[];
  _glyphs?: PatchedRasterizedGlyph[];
  _usedPixels?: number;
  percentageUsed?: number;
  version: number;
  currentRow?: { x: number; y: number; height: number };
  fixedRows?: Array<{ x: number; y: number; height: number }>;
  clear?: () => void;
}

export interface PatchedGlyphCacheMap {
  get?: (chars: number | string, bg: number, fg: number, ext: number) => PatchedRasterizedGlyph | undefined;
  set?: (chars: number | string, bg: number, fg: number, ext: number, value: PatchedRasterizedGlyph) => void;
  clear?: () => void;
}

export interface PatchedTextureAtlas {
  _document?: Document;
  _config?: {
    allowTransparency?: boolean;
    deviceMaxTextureSize?: number;
    deviceCellWidth?: number;
    deviceCellHeight?: number;
    fontFamily?: string;
  };
  _didWarmUp?: boolean;
  _cacheMap?: PatchedGlyphCacheMap;
  _cacheMapCombined?: PatchedGlyphCacheMap;
  _tmpCanvas?: HTMLCanvasElement;
  _workAttributeData?: {
    fg: number; bg: number; extended?: { ext: number };
    isInvisible?: () => boolean; isBold?: () => boolean | number;
    isInverse?: () => boolean | number; isDim?: () => boolean | number;
    getFgColor?: () => number; getFgColorMode?: () => number;
    getBgColor?: () => number; getBgColorMode?: () => number;
  };
  _getBackgroundColor?: (bgMode: number, bgColor: number, inverse: boolean, dim: boolean) => { rgba: number } | undefined;
  _getForegroundColor?: (
    bg: number, bgMode: number, bgColor: number, fg: number, fgMode: number, fgColor: number,
    inverse: boolean, dim: boolean, bold: boolean, treatAsBg: boolean,
  ) => { rgba: number } | undefined;
  _pages: PatchedAtlasPage[];
  pages?: PatchedAtlasPage[];
  _activePages?: PatchedAtlasPage[];
  _overflowSizePage?: PatchedAtlasPage;
  _textureSize?: number;
  _requestClearModel?: boolean;
  _onAddTextureAtlasCanvas?: { fire?: (canvas: HTMLCanvasElement) => void };
  _onRemoveTextureAtlasCanvas?: { fire?: (canvas: HTMLCanvasElement) => void };
  clearTexture?: () => void;
  _createNewPage?: () => PatchedAtlasPage;
  _mergePages?: (mergingPages: PatchedAtlasPage[], mergedPageIndex: number) => PatchedAtlasPage;
  _deletePage?: (pageIndex: number) => void;
  _getFromCacheMap?: (
    cacheMap: PatchedGlyphCacheMap, chars: number | string, bg: number, fg: number, ext: number,
    restrictGlyphHeight?: boolean, container?: HTMLElement,
  ) => PatchedRasterizedGlyph | undefined;
  _drawToCache?: (
    chars: number | string, bg: number, fg: number, ext: number,
    restrictGlyphHeight?: boolean, container?: HTMLElement,
  ) => PatchedRasterizedGlyph | undefined;
  __pocketPatched?: boolean;
  __pocketEpoch?: number;
  __pocketEmptyGlyphStreak?: number;
}

export interface PatchedGlyphRenderer {
  _atlasTextures?: Array<{ version: number }>;
  render?: (model: unknown) => void;
}

export interface PatchedWebglRenderer {
  _gl?: WebGL2RenderingContext;
  _setCanvasDevicePixelDimensions?: (width: number, height: number) => void;
  _terminal?: { cols?: number; rows?: number };
  _charAtlas?: PatchedTextureAtlas;
  _glyphRenderer?: { value?: PatchedGlyphRenderer };
  _isAttached?: boolean;
  _clearModel?: (clearGlyphRenderer: boolean) => void;
  _refreshCharAtlas?: () => void;
  _updateModel?: (start: number, end: number) => void;
  _requestRedrawViewport?: () => void;
  renderRows?: (start: number, end: number) => void;
  __pocketPatched?: boolean;
  __pocketSeenAtlasEpoch?: number;
  __pocketNeedsRevalidate?: boolean;
  __pocketInRenderRows?: boolean;
  __pocketInUpdateModel?: boolean;
  __pocketFatalGlyphFallbackPending?: boolean;
  __pocketFatalGlyphFallbackDispatched?: boolean;
  __pocketOnFatalGlyphFailure?: () => void;
}

export interface WebglAddonLike {
  _renderer?: PatchedWebglRenderer;
  clearTextureAtlas?: () => void;
}

export interface PatchWebglAddonOptions {
  /** Invoked when WebGL repeatedly fails to rasterize visible glyphs (e.g. CJK under WKWebView purge) or cannot converge atlas rebuilds. */
  onFatalGlyphFailure?: () => void;
}

const MAX_SAFE_OVERFLOW_TEXTURE_SIZE = 4096;
/** Maximum full-viewport model rebuilds per frame when CJK bursts trigger consecutive atlas merges/evictions. */
const MAX_ATLAS_REBUILD_PASSES = 4;
/** Consecutive visible printable empty-glyph failures before triggering deterministic DOM fallback. */
const MAX_CONSECUTIVE_EMPTY_VISIBLE_GLYPHS = 2;
/** System CJK fallback stack appended during empty-glyph retry so Han/Kana/Hangul never cache as blank. */
const CJK_FALLBACK_FONT_STACK = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
/** Controls, whitespace, zero-width joiners, directional marks, variation selectors, and blank braille. */
const NON_VISIBLE_GLYPH_CHARS_RE =
  /[\u0000-\u0020\u007f-\u00a0\u00ad\u034f\u061c\u115f\u1160\u1680\u17b4\u17b5\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u2800\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0\s]/gu;

const mountedRenderers = new Set<PatchedWebglRenderer>();
let globalAtlasPageVersion = 1024;

function nextAtlasPageVersion(): number {
  globalAtlasPageVersion += 1;
  return globalAtlasPageVersion;
}

/** Clears registered renderers (for deterministic Node unit tests). */
export function resetWebglPatchRegistryForTest(): void {
  mountedRenderers.clear();
  globalAtlasPageVersion = 1024;
}

/**
 * Returns true when `chars` represents a visible printable character (including CJK Han/Kana/Hangul,
 * punctuation, symbols, and Latin) that MUST rasterize to non-empty pixels rather than blank whitespace.
 */
export function isVisiblePrintableGlyphText(chars: number | string): boolean {
  const text = typeof chars === "number" ? String.fromCodePoint(chars) : chars;
  if (!text) return false;
  return text.replace(NON_VISIBLE_GLYPH_CHARS_RE, "").length > 0;
}

function isEmptyRasterizedGlyph(glyph: PatchedRasterizedGlyph | undefined | null): boolean {
  if (!glyph) return true;
  if (!glyph.size) return false;
  return glyph.size.x <= 0 || glyph.size.y <= 0;
}

/** Max RGB Manhattan distance below which `fg` & `bg` are visually indistinguishable in opaque mode (matches xterm chroma-keying). */
const SAME_COLOR_INVISIBLE_RGB_TOLERANCE = 3;

function isInvisibleOrSameColorCell(atlas: PatchedTextureAtlas, bg: number, fg: number, ext: number): boolean {
  const attr = atlas._workAttributeData;
  if (!attr) return false;
  try {
    attr.fg = fg;
    attr.bg = bg;
    if (attr.extended) attr.extended.ext = ext;
    if (typeof attr.isInvisible === "function" && attr.isInvisible()) return true;
    if (atlas._config?.allowTransparency) return false;

    const isBold = Boolean(attr.isBold?.());
    const isInverse = Boolean(attr.isInverse?.());
    const isDim = Boolean(attr.isDim?.());
    let fgColor = attr.getFgColor?.();
    let fgMode = attr.getFgColorMode?.();
    let bgColor = attr.getBgColor?.();
    let bgMode = attr.getBgColorMode?.();
    if (isInverse) {
      [fgColor, bgColor] = [bgColor, fgColor];
      [fgMode, bgMode] = [bgMode, fgMode];
    }
    if (typeof bgMode !== "number" || typeof bgColor !== "number" || typeof fgMode !== "number" || typeof fgColor !== "number") {
      return false;
    }
    if (typeof atlas._getBackgroundColor === "function" && typeof atlas._getForegroundColor === "function") {
      const bgRes = atlas._getBackgroundColor(bgMode, bgColor, isInverse, isDim);
      const fgRes = atlas._getForegroundColor(bg, bgMode, bgColor, fg, fgMode, fgColor, isInverse, isDim, isBold, false);
      if (bgRes && fgRes) {
        const dist =
          Math.abs((bgRes.rgba >>> 24) - (fgRes.rgba >>> 24)) +
          Math.abs(((bgRes.rgba >>> 16) & 255) - ((fgRes.rgba >>> 16) & 255)) +
          Math.abs(((bgRes.rgba >>> 8) & 255) - ((fgRes.rgba >>> 8) & 255));
        return dist <= SAME_COLOR_INVISIBLE_RGB_TOLERANCE;
      }
    } else if (fgMode !== 0 && fgMode === bgMode && fgColor === bgColor) {
      return true;
    }
  } catch {
    // ignore partial attr state
  }
  return false;
}

function invalidateAtlasTextureVersions(renderer: PatchedWebglRenderer | undefined | null): void {
  if (!renderer) return;
  try {
    const glTextures = renderer._glyphRenderer?.value?._atlasTextures;
    if (Array.isArray(glTextures)) {
      for (const tex of glTextures) {
        if (tex) tex.version = -1;
      }
    }
  } catch {
    // ignore partial teardown state
  }
}

/** Resets uploaded GL texture page versions and clears the renderer's cached vertex/cell model. */
export function invalidateRendererForAtlas(renderer: PatchedWebglRenderer | undefined | null): void {
  if (!renderer) return;
  invalidateAtlasTextureVersions(renderer);
  try {
    renderer._clearModel?.(true);
  } catch {
    // ignore
  }
}

function invalidateAllRenderersAtlasTextures(atlas: PatchedTextureAtlas): void {
  for (const r of mountedRenderers) {
    if (r._charAtlas === atlas) {
      invalidateAtlasTextureVersions(r);
    }
  }
}

function notifySiblingRenderers(atlas: PatchedTextureAtlas, exclude?: PatchedWebglRenderer): void {
  const epoch = atlas.__pocketEpoch ?? 0;
  for (const r of mountedRenderers) {
    if (r === exclude || r._charAtlas !== atlas || r.__pocketInRenderRows) continue;
    r.__pocketSeenAtlasEpoch = epoch;
    invalidateRendererForAtlas(r);
    try {
      r._requestRedrawViewport?.();
    } catch {
      // ignore
    }
  }
}

function dispatchAsyncMicrotask(fn: () => void): void {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(fn);
  } else {
    void Promise.resolve().then(fn);
  }
}

/**
 * Schedules `onFatalGlyphFailure` strictly AFTER `renderRows`/`_updateModel` exits so
 * `addon.dispose()` never nulls `_rectangleRenderer.value` or `_glyphRenderer.value` mid-frame.
 */
function scheduleFatalGlyphFailureForRenderer(renderer: PatchedWebglRenderer): void {
  if (!renderer.__pocketOnFatalGlyphFailure || renderer.__pocketFatalGlyphFallbackDispatched) return;
  if (renderer.__pocketInRenderRows || renderer.__pocketInUpdateModel) {
    renderer.__pocketFatalGlyphFallbackPending = true;
    return;
  }
  renderer.__pocketFatalGlyphFallbackPending = false;
  renderer.__pocketFatalGlyphFallbackDispatched = true;
  dispatchAsyncMicrotask(() => {
    if (!mountedRenderers.has(renderer)) return;
    const cb = renderer.__pocketOnFatalGlyphFailure;
    if (!cb) return;
    try {
      cb();
    } catch {
      // ignore callback error
    }
  });
}

function notifyFatalGlyphFailureForAtlas(atlas: PatchedTextureAtlas): void {
  for (const r of mountedRenderers) {
    if (r._charAtlas !== atlas) continue;
    scheduleFatalGlyphFailureForRenderer(r);
  }
}

function appendCjkFallbackFonts(fontFamily: string): string {
  if (!fontFamily.trim()) return CJK_FALLBACK_FONT_STACK;
  const lower = fontFamily.toLowerCase();
  if (lower.includes("pingfang sc") && lower.includes("noto sans cjk")) {
    return fontFamily;
  }
  return `${fontFamily}, ${CJK_FALLBACK_FONT_STACK}`;
}

function ensureTmpCanvasReadyForCjk(atlas: PatchedTextureAtlas): void {
  const tmp = atlas._tmpCanvas;
  if (!tmp) return;
  const minW = Math.max((atlas._config?.deviceCellWidth ?? 16) * 2 + 8, 64);
  const minH = Math.max((atlas._config?.deviceCellHeight ?? 24) + 8, 32);
  if (tmp.width < minW) tmp.width = minW;
  if (tmp.height < minH) tmp.height = minH;
}

/**
 * Hardens `@xterm/addon-webgl`'s shared `TextureAtlas` against:
 * 1. Cross-terminal cache poisoning & stale GL texture version collisions after page merges/clears.
 * 2. Mid-frame CJK page-merge UV shifts and unmergeable 4096px GPU texture overflow.
 * 3. Permanent `NULL_RASTERIZED_GLYPH` cache poisoning when macOS WKWebView memory-cache purges
 *    or CoreText font fallback momentarily return empty pixels for visible CJK/printable glyphs.
 */
export function patchTextureAtlas(atlas: PatchedTextureAtlas | undefined | null): void {
  if (!atlas || atlas.__pocketPatched) return;
  atlas.__pocketPatched = true;
  atlas.__pocketEpoch = atlas.__pocketEpoch ?? 1;
  atlas.__pocketEmptyGlyphStreak = 0;

  if (atlas._config && (atlas._config.deviceMaxTextureSize ?? 0) > MAX_SAFE_OVERFLOW_TEXTURE_SIZE) {
    atlas._config.deviceMaxTextureSize = MAX_SAFE_OVERFLOW_TEXTURE_SIZE;
  }

  const origCreateNewPage = atlas._createNewPage;
  const origGetFromCacheMap = atlas._getFromCacheMap;

  if (typeof origGetFromCacheMap === "function" && typeof atlas._drawToCache === "function") {
    atlas._getFromCacheMap = function patchedGetFromCacheMap(
      this: PatchedTextureAtlas,
      cacheMap: PatchedGlyphCacheMap,
      chars: number | string,
      bg: number,
      fg: number,
      ext: number,
      restrictGlyphHeight?: boolean,
      container?: HTMLElement,
    ): PatchedRasterizedGlyph | undefined {
      const cached = cacheMap?.get?.(chars, bg, fg, ext);
      if (cached) return cached;

      let glyph = this._drawToCache?.(chars, bg, fg, ext, restrictGlyphHeight, container);
      if (
        isEmptyRasterizedGlyph(glyph) &&
        isVisiblePrintableGlyphText(chars) &&
        !isInvisibleOrSameColorCell(this, bg, fg, ext)
      ) {
        // Retry once with clean CJK-safe tmp canvas & explicit CJK fallback font stack so
        // WKWebView font fallback / Canvas2D hiccups never leave permanent blank holes.
        const cfg = this._config;
        const prevFont = cfg?.fontFamily;
        ensureTmpCanvasReadyForCjk(this);
        if (cfg && typeof prevFont === "string") {
          cfg.fontFamily = appendCjkFallbackFonts(prevFont);
        }
        try {
          glyph = this._drawToCache?.(chars, bg, fg, ext, restrictGlyphHeight, container);
        } finally {
          if (cfg && typeof prevFont === "string") {
            cfg.fontFamily = prevFont;
          }
        }

        if (isEmptyRasterizedGlyph(glyph)) {
          // NEVER poison `_cacheMap` with an empty glyph for a visible character.
          this.__pocketEmptyGlyphStreak = (this.__pocketEmptyGlyphStreak ?? 0) + 1;
          if (this.__pocketEmptyGlyphStreak >= MAX_CONSECUTIVE_EMPTY_VISIBLE_GLYPHS) {
            this.__pocketEmptyGlyphStreak = 0;
            notifyFatalGlyphFailureForAtlas(this);
          }
          return glyph;
        }
      }

      if (glyph && !isEmptyRasterizedGlyph(glyph)) {
        this.__pocketEmptyGlyphStreak = 0;
      }
      if (glyph !== undefined) {
        cacheMap?.set?.(chars, bg, fg, ext, glyph);
      }
      return glyph;
    };
  }

  atlas.clearTexture = function patchedClearTexture(this: PatchedTextureAtlas) {
    if (!Array.isArray(this._pages)) return;
    const baseSize = this._textureSize ?? 512;
    for (let i = this._pages.length - 1; i >= 1; i -= 1) {
      const page = this._pages[i];
      if (!page) continue;
      try {
        this._onRemoveTextureAtlasCanvas?.fire?.(page.canvas);
        page.canvas?.remove?.();
      } catch {
        // ignore detached canvas cleanup
      }
    }
    this._pages.length = Math.min(1, this._pages.length);
    this._overflowSizePage = undefined;

    const page0 = this._pages[0];
    if (page0) {
      if (page0.canvas && (page0.canvas.width !== baseSize || page0.canvas.height !== baseSize)) {
        page0.canvas.width = baseSize;
        page0.canvas.height = baseSize;
      }
      if (typeof page0.clear === "function") {
        page0.clear();
      } else {
        page0.ctx?.clearRect?.(0, 0, page0.canvas?.width ?? baseSize, page0.canvas?.height ?? baseSize);
        page0.currentRow = { x: 0, y: 0, height: 0 };
        if (Array.isArray(page0.fixedRows)) {
          page0.fixedRows.length = 0;
        }
      }
      if (Array.isArray(page0._glyphs)) {
        page0._glyphs.length = 0;
      } else if (Array.isArray(page0.glyphs)) {
        page0.glyphs.length = 0;
      }
      page0._usedPixels = 0;
      page0.version = nextAtlasPageVersion();
    }

    this._activePages = page0 ? [page0] : [];
    this._cacheMap?.clear?.();
    this._cacheMapCombined?.clear?.();
    this._didWarmUp = false;
    this.__pocketEmptyGlyphStreak = 0;
    this._requestClearModel = true;
    this.__pocketEpoch = (this.__pocketEpoch ?? 0) + 1;

    invalidateAllRenderersAtlasTextures(this);
    notifySiblingRenderers(this);
  };

  atlas._createNewPage = function patchedCreateNewPage(this: PatchedTextureAtlas): PatchedAtlasPage {
    const AtlasCtor = this.constructor as { maxAtlasPages?: number; maxTextureSize?: number } | undefined;
    const PageCtor = this._pages[0]?.constructor as
      | (new (doc: Document | undefined, size: number) => PatchedAtlasPage)
      | undefined;

    if (!PageCtor || !this._mergePages || !this._deletePage) {
      return origCreateNewPage ? origCreateNewPage.call(this) : this._pages[0]!;
    }

    const maxTextureDim = Math.min(AtlasCtor?.maxTextureSize || MAX_SAFE_OVERFLOW_TEXTURE_SIZE, MAX_SAFE_OVERFLOW_TEXTURE_SIZE);
    const maxPages = AtlasCtor?.maxAtlasPages ? Math.max(4, AtlasCtor.maxAtlasPages - 1) : 15;

    if (this._pages.length >= maxPages) {
      const byWidth = new Map<number, PatchedAtlasPage[]>();
      for (const p of this._pages) {
        if (!p || p === this._overflowSizePage) continue;
        const glyphs = Array.isArray(p.glyphs) ? p.glyphs : Array.isArray(p._glyphs) ? p._glyphs : null;
        if (!glyphs || glyphs.length === 0) continue;
        const w = p.canvas?.width ?? 0;
        if (w <= 0 || w * 2 > maxTextureDim) continue;
        let bucket = byWidth.get(w);
        if (!bucket) {
          bucket = [];
          byWidth.set(w, bucket);
        }
        bucket.push(p);
      }

      const mergeableWidths = [...byWidth.entries()]
        .filter(([, list]) => list.length >= 4)
        .sort((a, b) => b[0] - a[0]);

      if (mergeableWidths.length > 0) {
        const candidates = [...mergeableWidths[0]![1]].sort(
          (a, b) => (b.percentageUsed ?? 0) - (a.percentageUsed ?? 0),
        );
        const mergingPages = candidates.slice(0, 4);
        const mergingIndices = mergingPages
          .map((p) => this._pages.indexOf(p))
          .filter((idx) => idx >= 0)
          .sort((a, b) => a - b);

        if (mergingIndices.length === 4) {
          const mergedPageIndex = this._pages.length - 4;
          const mergedPage = this._mergePages(mergingPages, mergedPageIndex);
          for (let i = 3; i >= 0; i -= 1) {
            this._deletePage(mergingIndices[i]!);
          }
          this._pages.push(mergedPage);
          // Assign globally unique monotonic versions to every page after index shifts so
          // GlyphRenderer.render NEVER skips uploading a shifted page due to version collision.
          for (const page of this._pages) {
            if (page) page.version = nextAtlasPageVersion();
          }
          this._requestClearModel = true;
          this.__pocketEpoch = (this.__pocketEpoch ?? 0) + 1;
          this._onAddTextureAtlasCanvas?.fire?.(mergedPage.canvas);
          invalidateAllRenderersAtlasTextures(this);
          notifySiblingRenderers(this);
        } else if (this._pages[0]) {
          this.clearTexture?.();
          return this._pages[0];
        }
      } else if (this._pages[0]) {
        // Atlas filled with non-mergeable 4096px/empty pages: recycle safely before exceeding GL texture units.
        this.clearTexture?.();
        return this._pages[0];
      }
    }

    const newPage = new PageCtor(this._document, this._textureSize ?? 512);
    newPage.version = nextAtlasPageVersion();
    this._pages.push(newPage);
    if (!Array.isArray(this._activePages)) {
      this._activePages = [];
    }
    this._activePages.push(newPage);
    this._onAddTextureAtlasCanvas?.fire?.(newPage.canvas);
    return newPage;
  };
}

function syncRendererAtlasEpoch(renderer: PatchedWebglRenderer): void {
  const atlas = renderer._charAtlas;
  if (!atlas) return;
  patchTextureAtlas(atlas);
  renderer.__pocketSeenAtlasEpoch = atlas.__pocketEpoch ?? 1;
}

/**
 * Probes cached non-empty glyphs on each WebGL atlas page canvas to detect silent macOS WKWebView
 * Canvas2D IOSurface backing-store purges (e.g. after `WKWebsiteDataTypeMemoryCache` reclamation).
 */
export function isWebglAtlasBackingStoreHealthy(addon: unknown): boolean {
  const renderer = (addon as WebglAddonLike | null | undefined)?._renderer;
  const atlas = renderer?._charAtlas;
  if (!atlas || !Array.isArray(atlas._pages)) return true;

  for (const page of atlas._pages) {
    if (!page || !page.canvas || typeof page.ctx?.getImageData !== "function") continue;
    const glyphs = Array.isArray(page.glyphs) ? page.glyphs : Array.isArray(page._glyphs) ? page._glyphs : null;
    if (!glyphs || glyphs.length === 0) continue;

    const candidates: PatchedRasterizedGlyph[] = [];
    for (let i = 0; i < glyphs.length; i += 1) {
      const g = glyphs[i];
      if (g?.size && g.size.x > 0 && g.size.y > 0 && g.texturePosition) {
        candidates.push(g);
        break;
      }
    }
    for (let i = glyphs.length - 1; i >= 0; i -= 1) {
      const g = glyphs[i];
      if (g?.size && g.size.x > 0 && g.size.y > 0 && g.texturePosition) {
        if (candidates[0] !== g) candidates.push(g);
        break;
      }
    }

    for (const g of candidates) {
      const x = Math.max(0, Math.floor(g.texturePosition!.x));
      const y = Math.max(0, Math.floor(g.texturePosition!.y));
      const w = Math.min(Math.max(1, Math.ceil(g.size!.x)), Math.max(0, page.canvas.width - x));
      const h = Math.min(Math.max(1, Math.ceil(g.size!.y)), Math.max(0, page.canvas.height - y));
      if (w <= 0 || h <= 0) continue;
      try {
        const img = page.ctx.getImageData(x, y, w, h);
        const data = img?.data;
        if (!data || data.length === 0) return false;
        let hasOpaquePixel = false;
        for (let idx = 3; idx < data.length; idx += 4) {
          if (data[idx]! > 0) {
            hasOpaquePixel = true;
            break;
          }
        }
        if (!hasOpaquePixel) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Patches a mounted `WebglAddon`'s internal `WebglRenderer` so cross-terminal atlas invalidations,
 * multi-pass CJK mid-frame page merges, and WKWebView empty-glyph failures never leave blank cells.
 */
export function patchWebglAddonInstance(addon: unknown, options?: PatchWebglAddonOptions): void {
  const renderer = (addon as WebglAddonLike | null | undefined)?._renderer;
  if (!renderer) return;
  if (options?.onFatalGlyphFailure) {
    renderer.__pocketOnFatalGlyphFailure = options.onFatalGlyphFailure;
  }
  mountedRenderers.add(renderer);
  syncRendererAtlasEpoch(renderer);

  if (renderer.__pocketPatched) return;
  renderer.__pocketPatched = true;

  // The device-pixel-content-box observer can resize the backing store
  // without a grid resize. Resizing a canvas does not update GL's viewport.
  // Leave the cell metrics and glyph offsets in their original grid units;
  // only the final projection needs to cover the new physical pixels.
  const resizeBuffer = renderer._setCanvasDevicePixelDimensions;
  if (typeof resizeBuffer === "function") {
    renderer._setCanvasDevicePixelDimensions = function (this: PatchedWebglRenderer, width: number, height: number) {
      resizeBuffer.call(this, width, height);
      const gl = this._gl;
      if (gl && !gl.isContextLost() && gl.drawingBufferWidth && gl.drawingBufferHeight) {
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      }
    };
  }

  const origRefreshCharAtlas = renderer._refreshCharAtlas;
  if (typeof origRefreshCharAtlas === "function") {
    renderer._refreshCharAtlas = function patchedRefreshCharAtlas(this: PatchedWebglRenderer) {
      origRefreshCharAtlas.call(this);
      syncRendererAtlasEpoch(this);
    };
  }

  const origUpdateModel = renderer._updateModel;
  if (typeof origUpdateModel === "function") {
    renderer._updateModel = function patchedUpdateModel(this: PatchedWebglRenderer, start: number, end: number) {
      if (this.__pocketInUpdateModel) {
        return origUpdateModel.call(this, start, end);
      }
      this.__pocketInUpdateModel = true;
      try {
        origUpdateModel.call(this, start, end);
        const atlas = this._charAtlas;
        let rebuildPass = 0;
        while (atlas && (atlas._requestClearModel || this.__pocketSeenAtlasEpoch !== atlas.__pocketEpoch)) {
          if (rebuildPass >= MAX_ATLAS_REBUILD_PASSES) {
            this.__pocketNeedsRevalidate = true;
            scheduleFatalGlyphFailureForRenderer(this);
            break;
          }
          rebuildPass += 1;
          const midFrameClearRequested = Boolean(atlas._requestClearModel);
          atlas._requestClearModel = false;
          if (midFrameClearRequested && this.__pocketSeenAtlasEpoch === atlas.__pocketEpoch) {
            atlas.__pocketEpoch = (atlas.__pocketEpoch ?? 0) + 1;
          }
          this.__pocketSeenAtlasEpoch = atlas.__pocketEpoch;
          invalidateRendererForAtlas(this);
          notifySiblingRenderers(atlas, this);
          const lastRow = Math.max(0, (this._terminal?.rows ?? 1) - 1);
          origUpdateModel.call(this, 0, lastRow);
        }
      } finally {
        this.__pocketInUpdateModel = false;
        if (!this.__pocketInRenderRows && this.__pocketFatalGlyphFallbackPending) {
          scheduleFatalGlyphFailureForRenderer(this);
        }
      }
    };
  }

  const origRenderRows = renderer.renderRows;
  if (typeof origRenderRows === "function") {
    renderer.renderRows = function patchedRenderRows(this: PatchedWebglRenderer, start: number, end: number) {
      let nextStart = start;
      let nextEnd = end;
      const atlas = this._charAtlas;
      if (atlas) {
        patchTextureAtlas(atlas);
        if (
          this.__pocketNeedsRevalidate ||
          atlas._requestClearModel ||
          this.__pocketSeenAtlasEpoch !== atlas.__pocketEpoch
        ) {
          this.__pocketNeedsRevalidate = false;
          if (atlas._requestClearModel) {
            atlas._requestClearModel = false;
            if (this.__pocketSeenAtlasEpoch === atlas.__pocketEpoch) {
              atlas.__pocketEpoch = (atlas.__pocketEpoch ?? 0) + 1;
            }
          }
          this.__pocketSeenAtlasEpoch = atlas.__pocketEpoch;
          invalidateRendererForAtlas(this);
          nextStart = 0;
          nextEnd = Math.max(0, (this._terminal?.rows ?? 1) - 1);
        }
      } else if (this.__pocketNeedsRevalidate) {
        this.__pocketNeedsRevalidate = false;
        invalidateRendererForAtlas(this);
        nextStart = 0;
        nextEnd = Math.max(0, (this._terminal?.rows ?? 1) - 1);
      }

      this.__pocketInRenderRows = true;
      try {
        origRenderRows.call(this, nextStart, nextEnd);
      } finally {
        this.__pocketInRenderRows = false;
        const postAtlas = this._charAtlas;
        if (postAtlas) {
          patchTextureAtlas(postAtlas);
          if (postAtlas._requestClearModel || this.__pocketSeenAtlasEpoch !== postAtlas.__pocketEpoch) {
            this.__pocketNeedsRevalidate = true;
            try {
              this._requestRedrawViewport?.();
            } catch {
              // ignore
            }
          } else {
            this.__pocketSeenAtlasEpoch = postAtlas.__pocketEpoch ?? 1;
          }
        }
        if (this.__pocketFatalGlyphFallbackPending) {
          scheduleFatalGlyphFailureForRenderer(this);
        }
      }
    };
  }
}

/** Unregisters a disposed `WebglAddon` instance from the global atlas invalidation registry. */
export function unregisterWebglAddonInstance(addon: unknown): void {
  const renderer = (addon as WebglAddonLike | null | undefined)?._renderer;
  if (renderer) {
    mountedRenderers.delete(renderer);
  }
}

/** Invalidates cached GL cell UVs when reactivating a warm WebGL terminal from a background tab. */
export function refreshWarmWebglAddon(addon: unknown, options?: { deferUntilRender: boolean }): void {
  const renderer = (addon as WebglAddonLike | null | undefined)?._renderer;
  if (!renderer) return;
  // A hidden canvas can still be frozen here. Mark revalidate so the very next
  // real draw rebuilds cell UVs/model even if WKWebView discarded the WebGL buffer
  // without bumping the shared atlas epoch.
  if (options?.deferUntilRender && renderer.__pocketPatched) {
    renderer.__pocketNeedsRevalidate = true;
    return;
  }
  if (renderer._charAtlas) {
    patchTextureAtlas(renderer._charAtlas);
    renderer.__pocketSeenAtlasEpoch = renderer._charAtlas.__pocketEpoch ?? 1;
  }
  invalidateRendererForAtlas(renderer);
}

/**
 * Safely clears a terminal's texture atlas without corrupting sibling terminals sharing `charAtlasCache`.
 */
export function clearTerminalTextureAtlasSafe(term: Pick<XTerm, "rows" | "refresh" | "clearTextureAtlas">, addon?: unknown): void {
  const renderer = (addon as WebglAddonLike | null | undefined)?._renderer;
  const atlas = renderer?._charAtlas;
  if (renderer && atlas) {
    patchTextureAtlas(atlas);
    const alreadyTracked = mountedRenderers.has(renderer);
    atlas.clearTexture?.();
    renderer.__pocketSeenAtlasEpoch = atlas.__pocketEpoch ?? 1;
    if (!alreadyTracked) {
      invalidateRendererForAtlas(renderer);
    }
    safeRefreshXterm(term);
    return;
  }
  term.clearTextureAtlas?.();
}
