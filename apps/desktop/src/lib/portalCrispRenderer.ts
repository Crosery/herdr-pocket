/**
 * Crisp portal stage rendering layer:
 * 1. Exact DPR physical pixel snapping (`device-pixel-content-box` / exact integer backing store)
 * 2. WebGL2 2x2 supersampling + 5-tap Contrast Adaptive Sharpening (CAS) shader with automatic
 *    Direct-2D `alpha: false` Canvas fallback
 * 3. 6-slot PiP <-> Fullscreen 0ms snapshot handoff LRU cache (`PORTAL_SNAPSHOT_HANDOFF_SLOTS = 6`)
 * 4. Reconnect race guard preventing stale cleanup callbacks from killing healthy sessions.
 */

/** Maximum number of portal snapshots cached for 0ms PiP <-> Fullscreen handoff. */
export const PORTAL_SNAPSHOT_HANDOFF_SLOTS = 6;
/** Tolerance for classifying a physical scale ratio as an exact integer multiple (1x, 2x, 3x). */
export const PORTAL_INTEGER_SCALE_EPSILON = 0.02;
/** Default WebGL2 CAS sharpening strength when downscaling non-1:1 frames. */
export const PORTAL_CAS_DOWNSCALE_STRENGTH = 0.36;
/** Default WebGL2 CAS sharpening strength when upscaling non-1:1 frames. */
export const PORTAL_CAS_UPSCALE_STRENGTH = 0.45;
/** Upper DPR cap to prevent pathological backing buffers on ultra-high-density displays. */
export const PORTAL_MAX_BACKING_DPR = 3;

export interface SnappedBackingMetrics {
  /** Exact integer physical backing pixel width (`canvas.width`). */
  backingWidth: number;
  /** Exact integer physical backing pixel height (`canvas.height`). */
  backingHeight: number;
  /** Snapped CSS width aligned to integer device pixels. */
  cssWidth: number;
  /** Snapped CSS height aligned to integer device pixels. */
  cssHeight: number;
  /** Effective DPR actually used for snapping. */
  effectiveDpr: number;
  /** True when `device-pixel-content-box` was supplied by ResizeObserver. */
  usedDevicePixelBox: boolean;
}

/**
 * Snaps canvas backing store dimensions to exact integer physical device pixels.
 * Prefers `ResizeObserverEntry.devicePixelContentBoxSize` when available so fractional DPI
 * (125%, 150%, 175%) and Retina displays never produce blurry half-pixel scaling.
 */
export function snapStageBackingDimensions(input: {
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  devicePixelWidth?: number;
  devicePixelHeight?: number;
}): SnappedBackingMetrics {
  const safeDpr = Math.max(1, Math.min(PORTAL_MAX_BACKING_DPR, Number.isFinite(input.dpr) && input.dpr > 0 ? input.dpr : 1));
  const safeCssW = Math.max(1, Number.isFinite(input.cssWidth) ? input.cssWidth : 1);
  const safeCssH = Math.max(1, Number.isFinite(input.cssHeight) ? input.cssHeight : 1);

  if (
    typeof input.devicePixelWidth === "number" &&
    typeof input.devicePixelHeight === "number" &&
    Number.isFinite(input.devicePixelWidth) &&
    Number.isFinite(input.devicePixelHeight) &&
    input.devicePixelWidth >= 1 &&
    input.devicePixelHeight >= 1
  ) {
    const bw = Math.max(1, Math.round(input.devicePixelWidth));
    const bh = Math.max(1, Math.round(input.devicePixelHeight));
    return {
      backingWidth: bw,
      backingHeight: bh,
      cssWidth: bw / safeDpr,
      cssHeight: bh / safeDpr,
      effectiveDpr: safeDpr,
      usedDevicePixelBox: true,
    };
  }

  const bw = Math.max(1, Math.round(safeCssW * safeDpr));
  const bh = Math.max(1, Math.round(safeCssH * safeDpr));
  return {
    backingWidth: bw,
    backingHeight: bh,
    cssWidth: bw / safeDpr,
    cssHeight: bh / safeDpr,
    effectiveDpr: safeDpr,
    usedDevicePixelBox: false,
  };
}

/** Snaps a CSS coordinate onto the nearest physical device pixel boundary. */
export function snapCssCoordToDevicePixel(coord: number, dpr: number): number {
  const safeDpr = Math.max(1, Number.isFinite(dpr) && dpr > 0 ? dpr : 1);
  return Math.round(coord * safeDpr) / safeDpr || 0;
}

/** Returns true when physical destination dimensions are an exact integer multiple of source pixels. */
export function isIntegerPhysicalScale(
  srcWidth: number,
  srcHeight: number,
  destPhysicalWidth: number,
  destPhysicalHeight: number,
): boolean {
  if (srcWidth <= 0 || srcHeight <= 0 || destPhysicalWidth <= 0 || destPhysicalHeight <= 0) return false;
  const sx = destPhysicalWidth / srcWidth;
  const sy = destPhysicalHeight / srcHeight;
  if (sx < 1 - PORTAL_INTEGER_SCALE_EPSILON || sy < 1 - PORTAL_INTEGER_SCALE_EPSILON) return false;
  return (
    Math.abs(sx - Math.round(sx)) <= PORTAL_INTEGER_SCALE_EPSILON &&
    Math.abs(sy - Math.round(sy)) <= PORTAL_INTEGER_SCALE_EPSILON
  );
}

// --- WebGL2 2x2 Supersampling + 5-Tap Contrast Adaptive Sharpening (CAS) Shaders ---

export const PORTAL_CAS_VERTEX_SHADER = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
uniform vec4 uRect;
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vec2 uv = p * 0.5 + 0.5;
  vUv = vec2(uv.x, 1.0 - uv.y);
  vec2 ndc = mix(uRect.xy, uRect.zw, uv);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

export const PORTAL_CAS_FRAGMENT_SHADER = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform vec2 uDownscale;
uniform float uSharpen;
in vec2 vUv;
out vec4 outColor;

vec3 sampleBase(vec2 uv) {
  if (uDownscale.x > 1.04 || uDownscale.y > 1.04) {
    vec2 q = uDownscale * uTexelSize * 0.25;
    vec3 c0 = texture(uTex, uv + vec2(-q.x, -q.y)).rgb;
    vec3 c1 = texture(uTex, uv + vec2( q.x, -q.y)).rgb;
    vec3 c2 = texture(uTex, uv + vec2(-q.x,  q.y)).rgb;
    vec3 c3 = texture(uTex, uv + vec2( q.x,  q.y)).rgb;
    return (c0 + c1 + c2 + c3) * 0.25;
  }
  return texture(uTex, uv).rgb;
}

void main() {
  vec3 c = sampleBase(vUv);
  if (uSharpen <= 0.001) {
    outColor = vec4(c, 1.0);
    return;
  }
  vec3 n = sampleBase(vUv + vec2(0.0, -uTexelSize.y));
  vec3 s = sampleBase(vUv + vec2(0.0,  uTexelSize.y));
  vec3 w = sampleBase(vUv + vec2(-uTexelSize.x, 0.0));
  vec3 e = sampleBase(vUv + vec2( uTexelSize.x, 0.0));
  vec3 blur = (n + s + w + e) * 0.25;
  vec3 minN = min(c, min(min(n, s), min(w, e)));
  vec3 maxN = max(c, max(max(n, s), max(w, e)));
  vec3 sharpened = c + (c - blur) * uSharpen;
  vec3 clamped = clamp(sharpened, minN * 0.96, maxN * 1.04);
  outColor = vec4(clamp(clamped, 0.0, 1.0), 1.0);
}
`;

export type PortalRenderBackend = "webgl2-cas" | "direct-2d" | "uninitialized";

export interface PortalRenderRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type PortalDrawableSource = ImageBitmap | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas | VideoFrame;

function sourceDimensions(src: PortalDrawableSource): { width: number; height: number } {
  if ("displayWidth" in src && typeof src.displayWidth === "number") {
    return { width: src.displayWidth, height: src.displayHeight };
  }
  if ("naturalWidth" in src && typeof src.naturalWidth === "number") {
    return { width: src.naturalWidth, height: src.naturalHeight };
  }
  if ("width" in src && typeof src.width === "number" && "height" in src && typeof src.height === "number") {
    return { width: src.width, height: src.height };
  }
  return { width: 0, height: 0 };
}

export interface PortalPresentLayout {
  stageWidth: number;
  stageHeight: number;
  dpr: number;
  devicePixelWidth?: number;
  devicePixelHeight?: number;
  frameRect: PortalRenderRect;
  zoom: number;
  backgroundColor?: string;
}

const DEFAULT_DARK_STAGE_GL_RGBA: readonly [number, number, number, number] = [24 / 255, 18 / 255, 30 / 255, 1.0];

/** Parses CSS `rgb(...)`, `rgba(...)`, or `#rgb`/`#rrggbb` into normalized WebGL clearColor floats. */
export function parseCssColorToGlRgba(color?: string): [number, number, number, number] {
  if (!color) return [...DEFAULT_DARK_STAGE_GL_RGBA];
  const trimmed = color.trim().toLowerCase();
  if (!trimmed || trimmed === "transparent" || trimmed === "rgba(0, 0, 0, 0)") {
    return [...DEFAULT_DARK_STAGE_GL_RGBA];
  }
  const rgbMatch = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/.exec(trimmed);
  if (rgbMatch) {
    const a = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    if (!Number.isFinite(a) || a <= 0.001) return [...DEFAULT_DARK_STAGE_GL_RGBA];
    const r = Math.max(0, Math.min(255, Number(rgbMatch[1]))) / 255;
    const g = Math.max(0, Math.min(255, Number(rgbMatch[2]))) / 255;
    const b = Math.max(0, Math.min(255, Number(rgbMatch[3]))) / 255;
    return [r, g, b, 1.0];
  }
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    if (hex.length === 3) {
      const r = parseInt(hex[0]! + hex[0]!, 16) / 255;
      const g = parseInt(hex[1]! + hex[1]!, 16) / 255;
      const b = parseInt(hex[2]! + hex[2]!, 16) / 255;
      return [r, g, b, 1.0];
    }
    const r = parseInt(hex.slice(0, 2), 16) / 255;
    const g = parseInt(hex.slice(2, 4), 16) / 255;
    const b = parseInt(hex.slice(4, 6), 16) / 255;
    return [r, g, b, 1.0];
  }
  return [...DEFAULT_DARK_STAGE_GL_RGBA];
}

/**
 * Dual-backend crisp renderer preferring WebGL2 5-tap CAS sharpening on capable platforms
 * with safe Direct-2D (`alpha: false`) fallback via canvas remount (respecting the HTML5
 * single-context-type-per-canvas rule) and zero-overhead non-black WebGL2 snapshot handoff.
 */
export class PortalCrispRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private texture: WebGLTexture | null = null;
  private uRectLoc: WebGLUniformLocation | null = null;
  private uTexelSizeLoc: WebGLUniformLocation | null = null;
  private uDownscaleLoc: WebGLUniformLocation | null = null;
  private uSharpenLoc: WebGLUniformLocation | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private resident2d: HTMLCanvasElement | OffscreenCanvas | null = null;
  private create2dBacking?: (w: number, h: number) => HTMLCanvasElement | OffscreenCanvas | null;
  private backend: PortalRenderBackend = "uninitialized";
  private preferDirect2d: boolean;
  private onRequireCanvasRemount?: (reason: string) => void;
  private contextLost = false;
  private webglTainted = false;
  private remountRequested = false;
  private lastSharpenUsed = 0;
  private hasUploadedTexture = false;
  private lastSrcW = 0;
  private lastSrcH = 0;
  private lastLayout: PortalPresentLayout | null = null;
  private lastClearRgba: [number, number, number, number] = [...DEFAULT_DARK_STAGE_GL_RGBA];
  private contextLostListener: ((ev: Event) => void) | null = null;

  constructor(opts?: {
    preferDirect2d?: boolean;
    onRequireCanvasRemount?: (reason: string) => void;
    create2dBacking?: (w: number, h: number) => HTMLCanvasElement | OffscreenCanvas | null;
  }) {
    this.preferDirect2d = Boolean(opts?.preferDirect2d);
    this.onRequireCanvasRemount = opts?.onRequireCanvasRemount;
    this.create2dBacking = opts?.create2dBacking;
  }

  getBackend(): PortalRenderBackend { return this.backend; }
  getLastSharpenStrength(): number { return this.lastSharpenUsed; }
  getLastClearRgba(): readonly [number, number, number, number] { return this.lastClearRgba; }

  hasResidentFrame(): boolean {
    if (this.backend === "webgl2-cas") return this.hasUploadedTexture && !this.contextLost && Boolean(this.gl && this.texture && this.lastSrcW > 0 && this.lastSrcH > 0);
    if (this.backend === "direct-2d") return Boolean(this.ctx2d && this.resident2d && this.lastSrcW > 0 && this.lastSrcH > 0);
    return false;
  }

  needsCanvasRemount(): boolean { return this.webglTainted && this.contextLost && !this.ctx2d; }

  attach(canvas: HTMLCanvasElement): PortalRenderBackend {
    if (this.canvas === canvas && this.backend !== "uninitialized" && !this.contextLost) {
      return this.backend;
    }
    this.detachContextLostListener();
    this.disposeGlOnly();
    this.disposeResident2d();
    this.canvas = canvas;
    this.ctx2d = null;
    this.contextLost = false;
    this.webglTainted = false;
    this.remountRequested = false;
    this.hasUploadedTexture = false;
    this.lastSrcW = 0;
    this.lastSrcH = 0;

    if (!this.preferDirect2d) {
      try {
        const gl = canvas.getContext("webgl2", {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false,
          powerPreference: "high-performance",
        });
        if (gl) {
          this.webglTainted = true;
          if (this.initWebGL2Program(gl)) {
            this.gl = gl;
            this.backend = "webgl2-cas";
            this.attachContextLostListener(canvas);
            return this.backend;
          }
          // Canvas is permanently tainted with WebGL2; request a fresh untainted <canvas> for Direct-2D.
          this.contextLost = true;
          this.backend = "uninitialized";
          this.notifyRequireCanvasRemount("webgl2_program_init_failed");
          return this.backend;
        }
      } catch {
        // fall through to Direct-2D only if canvas was NOT tainted by WebGL2
      }
    }

    if (this.webglTainted) {
      this.contextLost = true;
      this.backend = "uninitialized";
      this.notifyRequireCanvasRemount("webgl2_canvas_tainted");
      return this.backend;
    }

    const ctx2d = canvas.getContext("2d", { alpha: false });
    if (ctx2d) {
      this.ctx2d = ctx2d;
      this.backend = "direct-2d";
      return this.backend;
    }

    this.backend = "uninitialized";
    return this.backend;
  }

  /**
   * Renders a frame source onto the attached canvas with DPR physical snapping and CAS sharpening.
   * When `closeSourceAfter` is true and `source` has `.close()`, unconditionally closes it in `finally`.
   */
  present(
    source: PortalDrawableSource,
    layout: PortalPresentLayout,
    closeSourceAfter = false,
  ): boolean {
    try {
      const canvas = this.canvas;
      if (!canvas) return false;
      const { width: srcW, height: srcH } = sourceDimensions(source);
      if (srcW <= 0 || srcH <= 0) return false;
      const canWebgl = this.backend === "webgl2-cas" && Boolean(this.gl && this.program && this.texture);
      const can2d = this.backend === "direct-2d" && Boolean(this.ctx2d);
      if (!canWebgl && !can2d) return false;

      const snapped = snapStageBackingDimensions({
        cssWidth: layout.stageWidth,
        cssHeight: layout.stageHeight,
        dpr: layout.dpr,
        devicePixelWidth: layout.devicePixelWidth,
        devicePixelHeight: layout.devicePixelHeight,
      });
      if (canvas.width !== snapped.backingWidth || canvas.height !== snapped.backingHeight) {
        canvas.width = snapped.backingWidth;
        canvas.height = snapped.backingHeight;
      }

      const destPxW = Math.max(1, Math.round(layout.frameRect.width * snapped.effectiveDpr));
      const destPxH = Math.max(1, Math.round(layout.frameRect.height * snapped.effectiveDpr));
      const integerScale = isIntegerPhysicalScale(srcW, srcH, destPxW, destPxH) && Math.abs(layout.zoom - 1) <= 0.005;
      this.lastSrcW = srcW;
      this.lastSrcH = srcH;
      this.lastLayout = { ...layout, frameRect: { ...layout.frameRect } };

      if (canWebgl && this.gl && this.program && this.texture) {
        try {
          if (this.gl.isContextLost?.()) throw new Error("webgl2_context_lost");
          this.uploadWebGL2Texture(this.gl, source, integerScale);
          this.hasUploadedTexture = true;
          this.renderBoundWebGL2Texture(this.gl, snapped, layout, srcW, srcH, destPxW, destPxH, integerScale);
          return true;
        } catch {
          this.contextLost = true;
          this.hasUploadedTexture = false;
          this.disposeGlOnly();
          this.backend = "uninitialized";
          this.notifyRequireCanvasRemount("webgl2_present_failed");
          return false;
        }
      }

      if (can2d && this.ctx2d) {
        this.drawDirect2d(this.ctx2d, source, snapped, layout.stageWidth, layout.stageHeight, layout.frameRect, integerScale, layout.backgroundColor);
        this.captureResident2d(source, srcW, srcH);
        return true;
      }
      return false;
    } finally {
      if (closeSourceAfter && "close" in source && typeof source.close === "function") {
        source.close();
      }
    }
  }

  /**
   * Synchronously redraws the retained WebGL2 texture or Direct-2D resident frame with an updated
   * viewport layout (zoom, pan, fullscreen resize, or theme) without waiting for the next keyframe.
   */
  redrawWithLayout(layout: PortalPresentLayout): boolean {
    const canvas = this.canvas;
    if (!canvas || this.lastSrcW <= 0 || this.lastSrcH <= 0) return false;
    const isWebgl = this.backend === "webgl2-cas" && Boolean(this.gl && this.program && this.texture && this.hasUploadedTexture);
    const is2d = this.backend === "direct-2d" && Boolean(this.ctx2d && this.resident2d);
    if (!isWebgl && !is2d) return false;
    if (isWebgl && this.gl!.isContextLost?.()) {
      this.contextLost = true;
      this.hasUploadedTexture = false;
      this.disposeGlOnly();
      this.backend = "uninitialized";
      this.notifyRequireCanvasRemount("webgl2_redraw_context_lost");
      return false;
    }
    const snapped = snapStageBackingDimensions({
      cssWidth: layout.stageWidth,
      cssHeight: layout.stageHeight,
      dpr: layout.dpr,
      devicePixelWidth: layout.devicePixelWidth,
      devicePixelHeight: layout.devicePixelHeight,
    });
    if (canvas.width !== snapped.backingWidth || canvas.height !== snapped.backingHeight) {
      canvas.width = snapped.backingWidth;
      canvas.height = snapped.backingHeight;
    }
    const srcW = Math.max(1, this.lastSrcW);
    const srcH = Math.max(1, this.lastSrcH);
    const destPxW = Math.max(1, Math.round(layout.frameRect.width * snapped.effectiveDpr));
    const destPxH = Math.max(1, Math.round(layout.frameRect.height * snapped.effectiveDpr));
    const integerScale = isIntegerPhysicalScale(srcW, srcH, destPxW, destPxH) && Math.abs(layout.zoom - 1) <= 0.005;
    this.lastLayout = { ...layout, frameRect: { ...layout.frameRect } };
    if (is2d && this.ctx2d && this.resident2d) {
      this.drawDirect2d(this.ctx2d, this.resident2d, snapped, layout.stageWidth, layout.stageHeight, layout.frameRect, integerScale, layout.backgroundColor);
      return true;
    }
    try {
      const gl = this.gl!;
      const filter = integerScale ? gl.NEAREST : gl.LINEAR;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      this.renderBoundWebGL2Texture(gl, snapped, layout, srcW, srcH, destPxW, destPxH, integerScale);
      return true;
    } catch {
      this.contextLost = true;
      this.hasUploadedTexture = false;
      this.disposeGlOnly();
      this.backend = "uninitialized";
      this.notifyRequireCanvasRemount("webgl2_redraw_failed");
      return false;
    }
  }

  /**
   * Captures a non-black 0ms PiP <-> Fullscreen handoff snapshot.
   * For WebGL2 (`preserveDrawingBuffer: false`), synchronously re-renders the retained GPU
   * texture into the drawing buffer immediately before copying to the 2D snapshot canvas so
   * snapshots taken after 2+ rAFs never capture a cleared black `[0,0,0,255]` framebuffer.
   */
  captureHandoffSnapshot(
    key: string,
    width: number,
    height: number,
    seq: number,
  ): PortalHandoffSnapshot | null {
    const canvas = this.canvas;
    if (!canvas) return null;
    if (this.backend === "webgl2-cas" && this.gl && this.hasUploadedTexture && this.lastLayout) {
      const redrawn = this.redrawWithLayout(this.lastLayout);
      if (!redrawn) return null;
      this.gl.finish();
    }
    return captureCanvasHandoffSnapshot(key, canvas, width, height, seq);
  }

  dispose(): void {
    this.detachContextLostListener();
    this.disposeGlOnly();
    this.disposeResident2d();
    this.ctx2d = null;
    this.canvas = null;
    this.backend = "uninitialized";
    this.hasUploadedTexture = false;
    this.lastSrcW = 0;
    this.lastSrcH = 0;
    this.lastLayout = null;
  }

  private captureResident2d(source: PortalDrawableSource, srcW: number, srcH: number): void {
    const w = Math.max(1, Math.round(srcW));
    const h = Math.max(1, Math.round(srcH));
    try {
      let backing = this.resident2d;
      if (!backing) {
        if (this.create2dBacking) backing = this.create2dBacking(w, h);
        else if (typeof document !== "undefined" && typeof document.createElement === "function") backing = document.createElement("canvas");
        if (!backing) return;
        this.resident2d = backing;
      }
      if (backing.width !== w || backing.height !== h) {
        backing.width = w;
        backing.height = h;
      }
      const ctx = backing.getContext("2d", { alpha: false }) as CanvasRenderingContext2D | null;
      if (!ctx) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(source as CanvasImageSource, 0, 0, w, h);
    } catch {
      this.disposeResident2d();
    }
  }

  private disposeResident2d(): void {
    if (this.resident2d) {
      try { this.resident2d.width = 0; this.resident2d.height = 0; } catch { /* ignore */ }
      this.resident2d = null;
    }
  }

  private attachContextLostListener(canvas: HTMLCanvasElement): void {
    if (typeof canvas.addEventListener !== "function") return;
    const handler = (ev: Event) => {
      if (typeof (ev as { preventDefault?: () => void }).preventDefault === "function") (ev as { preventDefault: () => void }).preventDefault();
      this.contextLost = true;
      this.hasUploadedTexture = false;
      this.disposeGlOnly();
      this.backend = "uninitialized";
      this.notifyRequireCanvasRemount("webglcontextlost");
    };
    this.contextLostListener = handler;
    canvas.addEventListener("webglcontextlost", handler);
  }

  private detachContextLostListener(): void {
    if (this.canvas && this.contextLostListener && typeof this.canvas.removeEventListener === "function") {
      this.canvas.removeEventListener("webglcontextlost", this.contextLostListener);
    }
    this.contextLostListener = null;
  }

  private notifyRequireCanvasRemount(reason: string): void {
    if (this.remountRequested) return;
    this.remountRequested = true;
    this.onRequireCanvasRemount?.(reason);
  }

  private initWebGL2Program(gl: WebGL2RenderingContext): boolean {
    const compile = (type: number, src: string): WebGLShader | null => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { gl.deleteShader(sh); return null; }
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, PORTAL_CAS_VERTEX_SHADER);
    const fs = compile(gl.FRAGMENT_SHADER, PORTAL_CAS_FRAGMENT_SHADER);
    if (!vs || !fs) { if (vs) gl.deleteShader(vs); if (fs) gl.deleteShader(fs); return false; }
    const prog = gl.createProgram();
    if (!prog) { gl.deleteShader(vs); gl.deleteShader(fs); return false; }
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { gl.deleteProgram(prog); return false; }
    const tex = gl.createTexture();
    if (!tex) { gl.deleteProgram(prog); return false; }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.program = prog; this.texture = tex;
    this.uRectLoc = gl.getUniformLocation(prog, "uRect");
    this.uTexelSizeLoc = gl.getUniformLocation(prog, "uTexelSize");
    this.uDownscaleLoc = gl.getUniformLocation(prog, "uDownscale");
    this.uSharpenLoc = gl.getUniformLocation(prog, "uSharpen");
    return true;
  }

  private uploadWebGL2Texture(gl: WebGL2RenderingContext, source: PortalDrawableSource, integerScale: boolean): void {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    const filter = integerScale ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source as TexImageSource);
  }

  private renderBoundWebGL2Texture(
    gl: WebGL2RenderingContext, snapped: SnappedBackingMetrics, layout: PortalPresentLayout,
    srcW: number, srcH: number, destPxW: number, destPxH: number, integerScale: boolean,
  ): void {
    const [cr, cg, cb, ca] = parseCssColorToGlRgba(layout.backgroundColor);
    this.lastClearRgba = [cr, cg, cb, ca];
    gl.viewport(0, 0, snapped.backingWidth, snapped.backingHeight);
    gl.clearColor(cr, cg, cb, ca);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    const safeStageW = Math.max(1, layout.stageWidth), safeStageH = Math.max(1, layout.stageHeight);
    const x0 = (layout.frameRect.left / safeStageW) * 2 - 1;
    const x1 = ((layout.frameRect.left + layout.frameRect.width) / safeStageW) * 2 - 1;
    const y1 = 1 - (layout.frameRect.top / safeStageH) * 2;
    const y0 = 1 - ((layout.frameRect.top + layout.frameRect.height) / safeStageH) * 2;
    const downscaleX = srcW > 0 ? srcW / destPxW : 1, downscaleY = srcH > 0 ? srcH / destPxH : 1;
    const sharpen = integerScale ? 0 : downscaleX > 1.02 || downscaleY > 1.02 ? PORTAL_CAS_DOWNSCALE_STRENGTH : PORTAL_CAS_UPSCALE_STRENGTH;
    this.lastSharpenUsed = sharpen;
    gl.uniform4f(this.uRectLoc, x0, y0, x1, y1);
    gl.uniform2f(this.uTexelSizeLoc, 1 / Math.max(1, srcW), 1 / Math.max(1, srcH));
    gl.uniform2f(this.uDownscaleLoc, downscaleX, downscaleY);
    gl.uniform1f(this.uSharpenLoc, sharpen);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private drawDirect2d(
    ctx: CanvasRenderingContext2D, source: PortalDrawableSource, snapped: SnappedBackingMetrics,
    stageW: number, stageH: number, frameRect: PortalRenderRect, integerScale: boolean, backgroundColor?: string,
  ): void {
    ctx.setTransform(snapped.backingWidth / Math.max(1, stageW), 0, 0, snapped.backingHeight / Math.max(1, stageH), 0, 0);
    const coversFull =
      Math.abs(frameRect.left) < 0.75 && Math.abs(frameRect.top) < 0.75 &&
      Math.abs(frameRect.width - stageW) < 1.5 && Math.abs(frameRect.height - stageH) < 1.5;
    if (!coversFull) {
      ctx.fillStyle = backgroundColor && backgroundColor !== "rgba(0, 0, 0, 0)" ? backgroundColor : "rgb(24, 18, 30)";
      ctx.fillRect(0, 0, stageW, stageH);
    }
    this.lastSharpenUsed = 0;
    ctx.imageSmoothingEnabled = !integerScale;
    if (!integerScale) ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      source as CanvasImageSource,
      snapCssCoordToDevicePixel(frameRect.left, snapped.effectiveDpr),
      snapCssCoordToDevicePixel(frameRect.top, snapped.effectiveDpr),
      frameRect.width,
      frameRect.height,
    );
  }

  private disposeGlOnly(): void {
    const gl = this.gl;
    if (gl) {
      if (this.texture) gl.deleteTexture(this.texture);
      if (this.program) gl.deleteProgram(this.program);
    }
    this.texture = null;
    this.program = null;
    this.gl = null;
    this.uRectLoc = null;
    this.uTexelSizeLoc = null;
    this.uDownscaleLoc = null;
    this.uSharpenLoc = null;
  }
}

// ============================================================================
// 6-Slot PiP <-> Fullscreen 0ms Snapshot Handoff LRU Cache
// ============================================================================

export interface PortalHandoffSnapshot {
  key: string;
  width: number;
  height: number;
  seq: number;
  capturedAtMs: number;
  /** Snapshot canvas, ImageBitmap, or raw raster payload ready for 0ms paint. */
  surface: PortalDrawableSource | Uint8ClampedArray;
  dispose?: () => void;
}

/**
 * Bounded 6-slot LRU snapshot handoff cache shared between PiP and Fullscreen portal stages.
 * Guarantees 0ms zero-blank transition and deterministic cleanup of evicted bitmaps/surfaces.
 */
export class PortalSnapshotHandoffCache {
  private readonly maxSlots: number;
  private readonly slots = new Map<string, PortalHandoffSnapshot>();
  private evictedCount = 0;

  constructor(maxSlots = PORTAL_SNAPSHOT_HANDOFF_SLOTS) {
    this.maxSlots = Math.max(1, maxSlots);
  }

  save(snapshot: PortalHandoffSnapshot): void {
    const existing = this.slots.get(snapshot.key);
    if (existing) {
      this.slots.delete(snapshot.key);
      this.releaseSnapshot(existing);
    }
    while (this.slots.size >= this.maxSlots) {
      const oldestKey = this.slots.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.slots.get(oldestKey);
      this.slots.delete(oldestKey);
      if (oldest) this.releaseSnapshot(oldest);
      this.evictedCount += 1;
    }
    this.slots.set(snapshot.key, snapshot);
  }

  /** Peeks snapshot and refreshes its LRU recency for 0ms handoff painting. */
  get(key: string): PortalHandoffSnapshot | null {
    const found = this.slots.get(key);
    if (!found) return null;
    this.slots.delete(key);
    this.slots.set(key, found);
    return found;
  }

  delete(key: string): boolean {
    const existing = this.slots.get(key);
    if (!existing) return false;
    this.slots.delete(key);
    this.releaseSnapshot(existing);
    return true;
  }

  clear(): void {
    for (const snap of this.slots.values()) this.releaseSnapshot(snap);
    this.slots.clear();
  }

  size(): number {
    return this.slots.size;
  }

  evictions(): number {
    return this.evictedCount;
  }

  private releaseSnapshot(snap: PortalHandoffSnapshot): void {
    if (snap.dispose) {
      snap.dispose();
      return;
    }
    const s = snap.surface as { close?: () => void };
    if (s && typeof s.close === "function") {
      try {
        s.close();
      } catch {
        // ignore double-close
      }
    }
  }
}

export const portalSnapshotHandoff = new PortalSnapshotHandoffCache(PORTAL_SNAPSHOT_HANDOFF_SLOTS);

/** Captures a synchronous 0ms snapshot of a canvas/source for PiP <-> Fullscreen handoff. */
export function captureCanvasHandoffSnapshot(
  key: string,
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  seq: number,
): PortalHandoffSnapshot | null {
  if (typeof document === "undefined" || canvas.width <= 0 || canvas.height <= 0) return null;
  try {
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const ctx = copy.getContext("2d", { alpha: false });
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0);
    return {
      key,
      width: Math.max(1, width),
      height: Math.max(1, height),
      seq,
      capturedAtMs: Date.now(),
      surface: copy,
      dispose: () => {
        copy.width = 0;
        copy.height = 0;
      },
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Reconnect Race Guard (Prevents Stale Cleanup from Killing Healthy Session)
// ============================================================================

/**
 * Monotonic session-epoch guard keyed by portal session key (`${hostId}\0${portalId}`).
 * Any effect cleanup or delayed socket teardown bound to an older token is fenced so it
 * can NEVER tear down a freshly reconnected or handed-off healthy portal session.
 */
export class PortalSessionLifecycleGuard {
  private nextToken = 1;
  private readonly activeTokenByKey = new Map<string, number>();

  /** Claims ownership of `key` and returns the monotonic epoch token for this attachment. */
  acquire(key: string): number {
    const token = this.nextToken++;
    this.activeTokenByKey.set(key, token);
    return token;
  }

  /** Returns true iff `token` is still the active session owner for `key`. */
  isCurrent(key: string, token: number): boolean {
    return this.activeTokenByKey.get(key) === token;
  }

  /**
   * Releases `key` ONLY if `token` is still the current owner.
   * Returns `true` when cleanup is permitted to proceed, `false` when stale and fenced!
   */
  releaseIfCurrent(key: string, token: number): boolean {
    if (this.activeTokenByKey.get(key) !== token) return false;
    this.activeTokenByKey.delete(key);
    return true;
  }

  activeCount(): number {
    return this.activeTokenByKey.size;
  }

  clear(): void {
    this.activeTokenByKey.clear();
  }
}

export const portalSessionLifecycleGuard = new PortalSessionLifecycleGuard();
