/**
 * Cleanroom zero-dependency WebGL2 2.5D triangulated mesh-rig renderer
 * with graceful Canvas2D fallback.
 *
 * Hard invariants:
 * - Pure `#FFFFFF` white background (`gl.clearColor(1, 1, 1, 1)` & `alpha: false`
 *   in WebGL2; `ctx.fillStyle = "#FFFFFF"` in Canvas2D fallback).
 * - Premultiplied alpha texture blending (`ONE, ONE_MINUS_SRC_ALPHA`) to eliminate
 *   dark/gray edge halos on white backgrounds.
 * - Hardware Stencil eye clipping (sclera writes stencil 1/2; iris & highlights test EQUAL)
 *   so ocular gaze tracking never overflows eye sockets.
 * - Luminance-preserving real-time GPU hair/iris tinting shader preserving dark lineart
 *   and pure-white specular highlights.
 * - Soft bangs cast shadow onto face (stencil-clipped to face_base, ref=3).
 */
import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import { deformLayerMeshVertices, type LiveAvatarEvaluatedPose } from "./deform";
import { buildLayerMesh, extractAlphaMaskFromSource, type LayerMesh } from "./mesh";
import type { LiveAvatarLayerSpec } from "./types";

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
in vec2 aPos;
in vec2 aUv;
out vec2 vUv;
void main() {
  vUv = aUv;
  vec2 ndc = vec2(aPos.x * 2.0 - 1.0, 1.0 - aPos.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform float uAlpha;
uniform int uTintEnabled;
uniform vec3 uTintColor;
uniform int uShadowPass;
uniform vec3 uShadowColor;
uniform float uAlphaCutout;
out vec4 outColor;

void main() {
  vec4 tex = texture(uTex, vUv);
  float a = tex.a * uAlpha;
  if (a <= uAlphaCutout) {
    discard;
  }
  if (uShadowPass == 1) {
    outColor = vec4(uShadowColor * a, a);
    return;
  }
  // Un-premultiply safely for clean color math, then re-premultiply on output
  vec3 rgb = tex.a > 0.001 ? clamp(tex.rgb / tex.a, 0.0, 1.0) : vec3(1.0);
  if (uTintEnabled == 1) {
    float lum = dot(rgb, vec3(0.299, 0.587, 0.114));
    // Preserve crisp dark anime lineart (lum < 0.20) and specular highlights (lum > 0.88)
    float midMask = smoothstep(0.14, 0.30, lum) * (1.0 - smoothstep(0.84, 0.96, lum));
    float tintLum = max(0.08, dot(uTintColor, vec3(0.299, 0.587, 0.114)));
    // Soft luminance-guided recolor that keeps cel-shading light/shadow contrast
    vec3 shadedTint = mix(
      uTintColor * clamp(lum / max(tintLum, 0.28), 0.35, 1.35),
      mix(uTintColor, vec3(1.0), clamp((lum - 0.55) * 1.45, 0.0, 0.85)),
      smoothstep(0.50, 0.88, lum)
    );
    rgb = mix(rgb, clamp(shadedTint, 0.0, 1.0), midMask * 0.82);
  }
  outColor = vec4(rgb * a, a);
}
`;

const WIRE_VERTEX_SRC = `#version 300 es
precision highp float;
in vec2 aPos;
void main() {
  vec2 ndc = vec2(aPos.x * 2.0 - 1.0, 1.0 - aPos.y * 2.0);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const WIRE_FRAGMENT_SRC = `#version 300 es
precision highp float;
uniform vec4 uWireColor;
out vec4 outColor;
void main() {
  outColor = vec4(uWireColor.rgb * uWireColor.a, uWireColor.a);
}
`;

export function hexToNormalizedRgb(hex: string | null | undefined): [number, number, number] | null {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return [r, g, b];
}

interface CompiledLayerGpu {
  spec: LiveAvatarLayerSpec;
  mesh: LayerMesh;
  deformed: Float32Array;
  image: HTMLImageElement;
  texture: WebGLTexture | null;
  posBuffer: WebGLBuffer | null;
  uvBuffer: WebGLBuffer | null;
  idxBuffer: WebGLBuffer | null;
  wireBuffer: WebGLBuffer | null;
  vao: WebGLVertexArrayObject | null;
  wireVao: WebGLVertexArrayObject | null;
  loaded: boolean;
}

export interface LiveAvatarRenderOptions {
  rig: LiveAvatarRigConfigV1;
  pose: LiveAvatarEvaluatedPose;
  headPivot: [number, number];
  hiddenLayerIds?: ReadonlySet<string>;
  soloLayerId?: string | null;
  showWireframe?: boolean;
}

export interface LiveAvatarRenderStats {
  backend: "webgl2" | "canvas2d";
  totalTriangles: number;
  loadedLayers: number;
  totalLayers: number;
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Failed to allocate WebGL2 shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "unknown";
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${log}`);
  }
  return shader;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error("Failed to allocate WebGL2 program");
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? "unknown";
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
}

function resolveLayerAlpha(
  spec: LiveAvatarLayerSpec,
  rig: LiveAvatarRigConfigV1,
  pose: LiveAvatarEvaluatedPose,
): number {
  if (spec.role === "accessory") {
    return spec.accessoryId && rig.appearance.accessories.includes(spec.accessoryId) ? 1 : 0;
  }
  if (spec.role === "eye_smile") {
    return pose.eyeSmileWeight;
  }
  if (spec.role === "eye_closed") {
    return pose.eyeClosedWeight;
  }
  if (spec.role === "eye_starry") {
    return pose.eyeStarryWeight * (1 - pose.eyeSmileWeight) * Math.min(pose.eyeOpenL, pose.eyeOpenR);
  }
  if (
    spec.role === "eye_l_sclera" ||
    spec.role === "eye_l_iris" ||
    spec.role === "eye_l_highlight" ||
    spec.role === "eye_l_lashes"
  ) {
    const smileFade = Math.max(0, 1 - pose.eyeSmileWeight * 1.15);
    if (spec.role === "eye_l_lashes") return smileFade;
    return smileFade * (pose.eyeOpenL > 0.08 ? 1 : 0);
  }
  if (
    spec.role === "eye_r_sclera" ||
    spec.role === "eye_r_iris" ||
    spec.role === "eye_r_highlight" ||
    spec.role === "eye_r_lashes"
  ) {
    const smileFade = Math.max(0, 1 - pose.eyeSmileWeight * 1.15);
    if (spec.role === "eye_r_lashes") return smileFade;
    return smileFade * (pose.eyeOpenR > 0.08 ? 1 : 0);
  }
  if (spec.role === "mouth_closed") return pose.mouthKind === "closed" ? 1 : 0;
  if (spec.role === "mouth_smile") return pose.mouthKind === "smile" ? 1 : 0;
  if (spec.role === "mouth_open") return pose.mouthKind === "open" ? 1 : 0;
  if (spec.role === "mouth_o") return pose.mouthKind === "o" ? 1 : 0;
  return 1;
}

export class LiveAvatarWebGLRenderer {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private wireProgram: WebGLProgram | null = null;
  private uniforms: {
    uTex: WebGLUniformLocation | null;
    uAlpha: WebGLUniformLocation | null;
    uTintEnabled: WebGLUniformLocation | null;
    uTintColor: WebGLUniformLocation | null;
    uShadowPass: WebGLUniformLocation | null;
    uShadowColor: WebGLUniformLocation | null;
    uAlphaCutout: WebGLUniformLocation | null;
  } | null = null;
  private wireColorLoc: WebGLUniformLocation | null = null;
  private layers: CompiledLayerGpu[] = [];
  private disposed = false;
  private loadGeneration = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.initContext();
  }

  get backend(): "webgl2" | "canvas2d" {
    return this.gl ? "webgl2" : "canvas2d";
  }

  private initContext(): void {
    try {
      const gl = this.canvas.getContext("webgl2", {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: true,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true,
        powerPreference: "default",
      });
      if (gl) {
        this.gl = gl;
        this.program = linkProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);
        this.wireProgram = linkProgram(gl, WIRE_VERTEX_SRC, WIRE_FRAGMENT_SRC);
        this.uniforms = {
          uTex: gl.getUniformLocation(this.program, "uTex"),
          uAlpha: gl.getUniformLocation(this.program, "uAlpha"),
          uTintEnabled: gl.getUniformLocation(this.program, "uTintEnabled"),
          uTintColor: gl.getUniformLocation(this.program, "uTintColor"),
          uShadowPass: gl.getUniformLocation(this.program, "uShadowPass"),
          uShadowColor: gl.getUniformLocation(this.program, "uShadowColor"),
          uAlphaCutout: gl.getUniformLocation(this.program, "uAlphaCutout"),
        };
        this.wireColorLoc = gl.getUniformLocation(this.wireProgram, "uWireColor");
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.clearColor(1, 1, 1, 1);
        gl.clearStencil(0);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        return;
      }
    } catch {
      this.gl = null;
    }
    this.ctx2d = this.canvas.getContext("2d", { alpha: false });
    if (this.ctx2d) {
      this.ctx2d.fillStyle = "#FFFFFF";
      this.ctx2d.fillRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  resize(widthPx: number, heightPx: number): void {
    const w = Math.max(1, Math.round(widthPx));
    const h = Math.max(1, Math.round(heightPx));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    if (this.gl) {
      this.gl.viewport(0, 0, w, h);
    }
  }

  /**
   * Loads a layer manifest into GPU textures & triangulated meshes.
   * Safe against rapid preset switching via `loadGeneration` fencing.
   */
  async setLayers(
    specs: readonly LiveAvatarLayerSpec[],
    resolveSrc: (asset: string) => string,
  ): Promise<void> {
    const gen = ++this.loadGeneration;
    this.clearGpuLayers();

    const sorted = [...specs].sort((a, b) => a.z - b.z);
    const compiled: CompiledLayerGpu[] = sorted.map((spec) => {
      const mesh = buildLayerMesh(spec.rect, spec.grid[0], spec.grid[1], null);
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.decoding = "async";
      return {
        spec,
        mesh,
        deformed: new Float32Array(mesh.basePositions.length),
        image,
        texture: null,
        posBuffer: null,
        uvBuffer: null,
        idxBuffer: null,
        wireBuffer: null,
        vao: null,
        wireVao: null,
        loaded: false,
      };
    });
    this.layers = compiled;

    await Promise.all(
      compiled.map(
        (entry) =>
          new Promise<void>((resolve) => {
            entry.image.onload = () => {
              if (this.disposed || gen !== this.loadGeneration) {
                resolve();
                return;
              }
              const alphaMask = extractAlphaMaskFromSource(entry.image, 64);
              entry.mesh = buildLayerMesh(entry.spec.rect, entry.spec.grid[0], entry.spec.grid[1], alphaMask);
              entry.deformed = new Float32Array(entry.mesh.basePositions.length);
              if (this.gl) {
                this.uploadLayerGpu(this.gl, entry);
              }
              entry.loaded = true;
              resolve();
            };
            entry.image.onerror = () => {
              resolve();
            };
            entry.image.src = resolveSrc(entry.spec.asset);
          }),
      ),
    );
  }

  private uploadLayerGpu(gl: WebGL2RenderingContext, entry: CompiledLayerGpu): void {
    if (!this.program || !this.wireProgram) return;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, entry.image);
    gl.bindTexture(gl.TEXTURE_2D, null);
    entry.texture = tex;

    const posBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, entry.mesh.basePositions, gl.DYNAMIC_DRAW);
    entry.posBuffer = posBuffer;

    const uvBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, entry.mesh.uvs, gl.STATIC_DRAW);
    entry.uvBuffer = uvBuffer;

    const idxBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, entry.mesh.indices, gl.STATIC_DRAW);
    entry.idxBuffer = idxBuffer;

    const wireBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wireBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, entry.mesh.wireIndices, gl.STATIC_DRAW);
    entry.wireBuffer = wireBuffer;

    // Main shaded VAO
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const aPos = gl.getAttribLocation(this.program, "aPos");
    const aUv = gl.getAttribLocation(this.program, "aUv");
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.enableVertexAttribArray(aUv);
    gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuffer);
    gl.bindVertexArray(null);
    entry.vao = vao;

    // Wireframe VAO
    const wireVao = gl.createVertexArray();
    gl.bindVertexArray(wireVao);
    const wPos = gl.getAttribLocation(this.wireProgram, "aPos");
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.enableVertexAttribArray(wPos);
    gl.vertexAttribPointer(wPos, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wireBuffer);
    gl.bindVertexArray(null);
    entry.wireVao = wireVao;
  }

  private clearGpuLayers(): void {
    const gl = this.gl;
    if (gl) {
      for (const l of this.layers) {
        if (l.texture) gl.deleteTexture(l.texture);
        if (l.posBuffer) gl.deleteBuffer(l.posBuffer);
        if (l.uvBuffer) gl.deleteBuffer(l.uvBuffer);
        if (l.idxBuffer) gl.deleteBuffer(l.idxBuffer);
        if (l.wireBuffer) gl.deleteBuffer(l.wireBuffer);
        if (l.vao) gl.deleteVertexArray(l.vao);
        if (l.wireVao) gl.deleteVertexArray(l.wireVao);
      }
    }
    this.layers = [];
  }

  getStats(): LiveAvatarRenderStats {
    let totalTriangles = 0;
    let loadedLayers = 0;
    for (const l of this.layers) {
      if (l.loaded) {
        loadedLayers += 1;
        totalTriangles += l.mesh.triangleCount;
      }
    }
    return {
      backend: this.backend,
      totalTriangles,
      loadedLayers,
      totalLayers: this.layers.length,
    };
  }

  render(opts: LiveAvatarRenderOptions): void {
    if (this.disposed) return;
    if (this.gl && this.program && this.uniforms) {
      this.renderWebGL2(this.gl, opts);
    } else if (this.ctx2d) {
      this.renderCanvas2D(this.ctx2d, opts);
    }
  }

  private isLayerVisible(spec: LiveAvatarLayerSpec, opts: LiveAvatarRenderOptions): boolean {
    if (opts.soloLayerId) return spec.id === opts.soloLayerId;
    if (opts.hiddenLayerIds && opts.hiddenLayerIds.has(spec.id)) return false;
    return true;
  }

  private renderWebGL2(gl: WebGL2RenderingContext, opts: LiveAvatarRenderOptions): void {
    const u = this.uniforms!;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.STENCIL_TEST);
    gl.stencilMask(0xff);
    // Strict pure #FFFFFF white background invariant
    gl.clearColor(1, 1, 1, 1);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(u.uTex, 0);

    const hairRgb = hexToNormalizedRgb(opts.rig.appearance.hairTintHex);
    const irisRgb = hexToNormalizedRgb(opts.rig.appearance.irisTintHex);

    const frontHairEntry = this.layers.find((l) => l.spec.role === "front_hair" && l.loaded);
    const lashEntries: CompiledLayerGpu[] = [];
    let drewFaceShadow = false;

    const drawEntry = (
      entry: CompiledLayerGpu,
      alpha: number,
      extraDx = 0,
      extraDy = 0,
      shadowPass = false,
    ) => {
      if (!entry.loaded || !entry.texture || !entry.vao || !entry.posBuffer) return;
      deformLayerMeshVertices(
        entry.mesh,
        entry.spec,
        opts.pose,
        opts.headPivot,
        entry.deformed,
        extraDx,
        extraDy,
      );
      gl.bindBuffer(gl.ARRAY_BUFFER, entry.posBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, entry.deformed);

      const tintRgb =
        entry.spec.tintGroup === "hair"
          ? hairRgb
          : entry.spec.tintGroup === "iris"
            ? irisRgb
            : null;
      gl.uniform1f(u.uAlpha, alpha);
      gl.uniform1i(u.uShadowPass, shadowPass ? 1 : 0);
      gl.uniform3f(u.uShadowColor, 0.44, 0.30, 0.36);
      gl.uniform1i(u.uTintEnabled, !shadowPass && tintRgb ? 1 : 0);
      if (tintRgb) gl.uniform3f(u.uTintColor, tintRgb[0], tintRgb[1], tintRgb[2]);
      else gl.uniform3f(u.uTintColor, 1, 1, 1);

      const writesStencil = !shadowPass && (entry.spec.stencilWrite !== undefined || entry.spec.role === "face_base");
      gl.uniform1f(u.uAlphaCutout, writesStencil ? 0.14 : 0.004);

      gl.bindTexture(gl.TEXTURE_2D, entry.texture);
      gl.bindVertexArray(entry.vao);
      gl.drawElements(gl.TRIANGLES, entry.mesh.indices.length, gl.UNSIGNED_SHORT, 0);
      gl.bindVertexArray(null);
    };

    for (const entry of this.layers) {
      if (!entry.loaded || !this.isLayerVisible(entry.spec, opts)) continue;
      const alpha = resolveLayerAlpha(entry.spec, opts.rig, opts.pose);
      if (alpha <= 0.005) continue;

      // Cast soft bangs shadow onto face right before rendering front_hair
      if (
        entry.spec.role === "front_hair" &&
        !drewFaceShadow &&
        frontHairEntry &&
        this.isLayerVisible(frontHairEntry.spec, opts) &&
        !opts.soloLayerId
      ) {
        drewFaceShadow = true;
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0x00);
        gl.stencilFunc(gl.EQUAL, 3, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        drawEntry(
          frontHairEntry,
          0.13,
          opts.pose.angleX * 0.005,
          0.007 + opts.pose.angleY * 0.003,
          true,
        );
        gl.disable(gl.STENCIL_TEST);
      }

      // Configure hardware stencil masks
      if (entry.spec.role === "face_base") {
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0xff);
        gl.stencilFunc(gl.ALWAYS, 3, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      } else if (entry.spec.stencilWrite !== undefined) {
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0xff);
        gl.stencilFunc(gl.ALWAYS, entry.spec.stencilWrite, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      } else if (entry.spec.stencilTest !== undefined) {
        gl.enable(gl.STENCIL_TEST);
        gl.stencilMask(0x00);
        gl.stencilFunc(gl.EQUAL, entry.spec.stencilTest, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      } else {
        gl.disable(gl.STENCIL_TEST);
      }

      drawEntry(entry, alpha);

      if (entry.spec.overBangsGhostAlpha && entry.spec.overBangsGhostAlpha > 0) {
        lashEntries.push(entry);
      }
    }

    // Subtle anime eyelashes peeking softly through bangs
    gl.disable(gl.STENCIL_TEST);
    if (!opts.soloLayerId) {
      for (const lash of lashEntries) {
        if (!this.isLayerVisible(lash.spec, opts)) continue;
        const alpha = resolveLayerAlpha(lash.spec, opts.rig, opts.pose);
        if (alpha > 0.01 && lash.spec.overBangsGhostAlpha) {
          drawEntry(lash, alpha * lash.spec.overBangsGhostAlpha);
        }
      }
    }

    // Optional studio wireframe mesh overlay
    if (opts.showWireframe && this.wireProgram && this.wireColorLoc) {
      gl.useProgram(this.wireProgram);
      gl.uniform4f(this.wireColorLoc, 0.91, 0.36, 0.56, 0.36);
      for (const entry of this.layers) {
        if (!entry.loaded || !entry.wireVao || !this.isLayerVisible(entry.spec, opts)) continue;
        if (resolveLayerAlpha(entry.spec, opts.rig, opts.pose) <= 0.01) continue;
        gl.bindVertexArray(entry.wireVao);
        gl.drawElements(gl.LINES, entry.mesh.wireIndices.length, gl.UNSIGNED_SHORT, 0);
        gl.bindVertexArray(null);
      }
    }
  }

  /**
   * Graceful Canvas2D fallback when WebGL2 is unavailable: still guarantees
   * pure `#FFFFFF` white background, 2.5D depth parallax, blink, gaze, and spring sway.
   */
  private renderCanvas2D(ctx: CanvasRenderingContext2D, opts: LiveAvatarRenderOptions): void {
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.save();
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, w, h);

    const { pose, headPivot } = opts;
    for (const entry of this.layers) {
      if (!entry.loaded || !this.isLayerVisible(entry.spec, opts)) continue;
      const alpha = resolveLayerAlpha(entry.spec, opts.rig, pose);
      if (alpha <= 0.01) continue;
      const [rx, ry, rw, rh] = entry.spec.rect;
      const cx = (rx + rw * 0.5) * w;
      const cy = (ry + rh * 0.5) * h;
      const isBody = entry.spec.role === "body_collar";
      const parallaxX = pose.angleX * 0.044 * (0.45 + entry.spec.depth * 0.95) * w;
      const parallaxY = pose.angleY * 0.032 * (0.45 + entry.spec.depth * 0.85) * h;
      const breathY = (pose.breath * 0.011 + pose.hopY) * h * (isBody ? 0.5 : 1);
      const isIris = entry.spec.role === "eye_l_iris" || entry.spec.role === "eye_r_iris";
      const isHl = entry.spec.role === "eye_l_highlight" || entry.spec.role === "eye_r_highlight";
      const gazeX = (isIris ? 1 : isHl ? 1.18 : 0) * pose.gazeX * 0.024 * w;
      const gazeY = (isIris ? 1 : isHl ? 1.18 : 0) * pose.gazeY * 0.017 * h;
      const swayX =
        entry.spec.role === "front_hair"
          ? pose.hairFrontX * 0.014 * w
          : entry.spec.role === "back_hair"
            ? pose.hairBackX * 0.022 * w
            : 0;
      const eyeOpen =
        entry.spec.eyeSide === "L"
          ? pose.eyeOpenL
          : entry.spec.eyeSide === "R"
            ? pose.eyeOpenR
            : 1;
      const scaleY =
        entry.spec.role === "eye_l_sclera" || entry.spec.role === "eye_r_sclera"
          ? Math.max(0.08, eyeOpen)
          : 1;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(w * 0.5 + pose.offsetX * w, h * 0.5 + pose.offsetY * h);
      ctx.scale(pose.scale, pose.scale);
      ctx.translate(-w * 0.5, -h * 0.5);
      ctx.translate(headPivot[0] * w + parallaxX + gazeX + swayX, headPivot[1] * h + parallaxY + gazeY + breathY);
      ctx.rotate(isBody ? pose.angleZ * 0.025 : pose.angleZ * 0.13);
      ctx.translate(-headPivot[0] * w, -headPivot[1] * h);
      ctx.translate(cx, cy);
      ctx.scale(1, scaleY);
      ctx.drawImage(entry.image, (-rw * w) / 2, (-rh * h) / 2, rw * w, rh * h);
      ctx.restore();
    }
    ctx.restore();
  }

  dispose(): void {
    this.disposed = true;
    this.loadGeneration += 1;
    this.clearGpuLayers();
    const gl = this.gl;
    if (gl) {
      if (this.program) gl.deleteProgram(this.program);
      if (this.wireProgram) gl.deleteProgram(this.wireProgram);
      this.program = null;
      this.wireProgram = null;
      this.gl = null;
    }
    this.ctx2d = null;
  }
}
