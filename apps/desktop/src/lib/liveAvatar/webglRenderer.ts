/**
 * Cleanroom zero-dependency GPU-native WebGL2 2.5D vertex-shader mesh-rig renderer
 * with graceful Canvas2D fallback.
 *
 * First-principles GPU performance architecture:
 * - Static mesh buffers (`aPos`, `aUv`, `indices`, `wireIndices`) are uploaded ONCE
 *   with `gl.STATIC_DRAW` when a layer set loads.
 * - ZERO per-frame CPU vertex loops, ZERO per-frame `Float32Array` allocations, and
 *   ZERO `gl.bufferSubData()` uploads. All 2.5D spherical perspective, head roll/yaw/pitch,
 *   breathing, eye blink/focus, gaze, mouth morph, ear rotation, and hair spring flex
 *   execute 100% in the GLSL Vertex Shader via compact uniform vectors.
 * - Supports a cached multi-preset GPU layer pool so ONE single offscreen WebGL2 context
 *   can composite the entire app at uncapped native display refresh rates (120Hz / 240Hz+).
 *
 * Hard invariants:
 * - Pure `#FFFFFF` white background (`gl.clearColor(1, 1, 1, 1)` & `alpha: false`
 *   in WebGL2; `ctx.fillStyle = "#FFFFFF"` in Canvas2D fallback).
 * - Premultiplied alpha texture blending (`ONE, ONE_MINUS_SRC_ALPHA`).
 * - Hardware Stencil eye clipping (sclera writes stencil 1/2; iris & highlights test EQUAL).
 * - Per-eye side masking (`uEyeSideMask`) for combined two-eye textures (`eye_smile`,
 *   `eye_closed`, `eye_starry`), enabling crisp one-eye wink and asymmetric blinking.
 * - Luminance-preserving real-time GPU hair/iris tinting + golden starry sparkle boost.
 * - Soft bangs cast shadow onto face (stencil-clipped to face_base, ref=3).
 */
import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import {
  BREATH_AMP_Y,
  BREATH_SHOULDER_SCALE,
  GAZE_MAX_SHIFT_X,
  GAZE_MAX_SHIFT_Y,
  HEAD_ARC_BASE_X,
  HEAD_ARC_BASE_Y,
  HEAD_ARC_DEPTH_X,
  HEAD_ARC_DEPTH_Y,
  HEAD_PERSP_COMPRESS_X,
  HEAD_PERSP_COMPRESS_Y,
  HEAD_PERSP_FORESHORTEN_X,
  HEAD_PERSP_PITCH_Y,
  HEAD_PERSP_TRAPEZOID_Y,
  HEAD_PITCH_ARC_RAD,
  HEAD_PITCH_TAPER_X,
  HEAD_ROLL_MAX_RAD,
  HEAD_SPHERE_CURVE_Y,
  HEAD_YAW_ARC_RAD,
  HIGHLIGHT_EXTRA_PARALLAX,
  type LiveAvatarEvaluatedPose,
} from "./deform";
import { buildLayerMesh, extractAlphaMaskFromSource, type LayerMesh } from "./mesh";
import type { LiveAvatarLayerRole, LiveAvatarLayerSpec } from "./types";

// Numeric role IDs passed to the GLSL vertex shader (matches switch/if checks in GLSL)
const ROLE_GENERAL = 0;
const ROLE_BODY = 1;
const ROLE_FRONT_HAIR = 2;
const ROLE_BACK_HAIR = 3;
const ROLE_EAR = 4;
const ROLE_ACCESSORY = 5;
const ROLE_IRIS = 6;
const ROLE_HIGHLIGHT = 7;
const ROLE_SCLERA = 8;
const ROLE_LASHES = 9;
const ROLE_MOUTH = 10;
const ROLE_STARRY = 11;

function roleToShaderKind(role: LiveAvatarLayerRole): number {
  switch (role) {
    case "body_collar":
      return ROLE_BODY;
    case "front_hair":
      return ROLE_FRONT_HAIR;
    case "back_hair":
      return ROLE_BACK_HAIR;
    case "ear_l":
    case "ear_r":
      return ROLE_EAR;
    case "accessory":
      return ROLE_ACCESSORY;
    case "eye_l_iris":
    case "eye_r_iris":
      return ROLE_IRIS;
    case "eye_starry":
      return ROLE_STARRY;
    case "eye_l_highlight":
    case "eye_r_highlight":
      return ROLE_HIGHLIGHT;
    case "eye_l_sclera":
    case "eye_r_sclera":
      return ROLE_SCLERA;
    case "eye_l_lashes":
    case "eye_r_lashes":
      return ROLE_LASHES;
    case "mouth_closed":
    case "mouth_smile":
    case "mouth_open":
    case "mouth_o":
      return ROLE_MOUTH;
    default:
      return ROLE_GENERAL;
  }
}

const SHARED_DEFORM_GLSL = `
uniform vec4 uFrameA; // (yaw, pitch, headRoll, depth)
uniform vec4 uFrameB; // (headPivotX, headPivotY, scale, bodyBobY)
uniform vec4 uFrameC; // (bodySwayX, offsetX, offsetY, extraOffsetX)
uniform vec4 uFrameD; // (extraOffsetY, breath, roleKind, eyeSideSign)
uniform vec4 uRect;   // (rx, ry, rw, rh)
uniform vec4 uPartA;  // (pivotX, pivotY, earAngle, hairFlexX)
uniform vec4 uPartB;  // (hairFlexY, gazeShiftX, gazeShiftY, eyeOpen)
uniform vec4 uPartC;  // (eyeFocus, mouthScaleX, mouthScaleY, mouthShiftY)
uniform vec4 uPartD;  // (starScale, accX, accY, arcShiftX)
uniform vec4 uPartE;  // (arcShiftY, 0, 0, 0)

vec2 computeDeformedPos(vec2 basePos, vec2 uv) {
  float yaw = uFrameA.x;
  float pitch = uFrameA.y;
  float headRoll = uFrameA.z;
  float hpX = uFrameB.x;
  float hpY = uFrameB.y;
  float scale = uFrameB.z;
  float bodyBobY = uFrameB.w;
  float bodySwayX = uFrameC.x;
  float offsetX = uFrameC.y;
  float offsetY = uFrameC.z;
  float extraX = uFrameC.w;
  float extraY = uFrameD.x;
  float breath = uFrameD.y;
  int role = int(uFrameD.z + 0.5);
  float eyeSideSign = uFrameD.w;

  float rx = uRect.x;
  float ry = uRect.y;
  float rw = uRect.z;
  float rh = uRect.w;
  float cx = rx + rw * 0.5;
  float cy = ry + rh * 0.5;

  float x = basePos.x;
  float y = basePos.y;
  float u = uv.x;
  float v = uv.y;

  // 1. Body breathing chest expansion + grounded shoulders (upper neck tracks headPivot)
  if (role == ${ROLE_BODY}) {
    float upper = 1.0 - v;
    float neckTrack = clamp((0.34 - v) / 0.34, 0.0, 1.0);
    y -= breath * ${BREATH_AMP_Y.toFixed(6)} * upper * 0.95;
    x = hpX + (x - hpX) * (1.0 + breath * ${BREATH_SHOULDER_SCALE.toFixed(6)} * (0.4 + 0.6 * upper));
    x += yaw * 0.011 * neckTrack * neckTrack;
    y += pitch * 0.006 * neckTrack;
  }

  // 2. Ear / horn spring rotation around root pivot
  if (role == ${ROLE_EAR}) {
    float pvX = uPartA.x;
    float pvY = uPartA.y;
    float ea = uPartA.z;
    float cE = cos(ea);
    float sE = sin(ea);
    float dx = x - pvX;
    float dy = y - pvY;
    x = pvX + dx * cE - dy * sE;
    y = pvY + dx * sE + dy * cE;
  }

  // 3. Hair spring flex (quadratic crown-to-tip flow) & accessory lag
  if (role == ${ROLE_FRONT_HAIR}) {
    float flex = v * v;
    x += uPartA.w * 0.025 * flex;
    y += uPartB.x * 0.015 * flex;
  } else if (role == ${ROLE_BACK_HAIR}) {
    float flex = v * v;
    x += uPartA.w * 0.036 * flex;
    y += uPartB.x * 0.020 * flex;
  } else if (role == ${ROLE_ACCESSORY}) {
    x += uPartD.y * 0.018;
    y += uPartD.z * 0.015;
  }

  // 4. Eye gaze, starry pulse, focused iris sharpening & blink/focus lid deformation
  float eyeOpen = uPartB.w;
  float eyeFocus = uPartC.x;
  if (role == ${ROLE_IRIS} || role == ${ROLE_HIGHLIGHT} || role == ${ROLE_STARRY}) {
    if (role == ${ROLE_STARRY}) {
      float halfCenterX = rx + rw * (u < 0.5 ? 0.25 : 0.75);
      float stScale = uPartD.x;
      x = halfCenterX + (x - halfCenterX) * stScale;
      y = cy + (y - cy) * stScale;
    } else if (eyeFocus > 0.01) {
      float sharp = 1.0 - eyeFocus * 0.065;
      x = cx + (x - cx) * sharp;
      y = cy + (y - cy) * sharp;
    }
    x += uPartB.y;
    y += uPartB.z;
  } else if (role == ${ROLE_SCLERA}) {
    float effOpen = max(0.06, eyeOpen);
    float eyeMidY = ry + rh * 0.62;
    if (effOpen < 0.995) {
      y = eyeMidY + (y - eyeMidY) * effOpen;
    }
    if (eyeFocus > 0.01) {
      float topMask = clamp(1.0 - v * 1.45, 0.0, 1.0);
      y += eyeFocus * rh * 0.22 * topMask;
    }
  } else if (role == ${ROLE_LASHES}) {
    float lidMask = clamp(1.0 - v * 1.25, 0.0, 1.0);
    if (eyeOpen < 0.995) {
      y += (1.0 - eyeOpen) * rh * 0.52 * lidMask;
    }
    if (eyeFocus > 0.01) {
      float innerFactor = eyeSideSign < 0.0 ? u : (1.0 - u);
      float browMask = clamp(1.0 - v * 1.35, 0.0, 1.0);
      y += eyeFocus * rh * (0.14 + 0.14 * innerFactor) * browMask;
    }
  }

  // 5. Mouth expression morph
  if (role == ${ROLE_MOUTH}) {
    x = cx + (x - cx) * uPartC.y;
    y = cy + (y - cy) * uPartC.z + uPartC.w;
  }

  // 6. True 2.5D spherical/trapezoid perspective + roll around anatomical headPivot
  float hx = x - hpX;
  float hy = y - hpY;
  if (role != ${ROLE_BODY}) {
    float perspX = (1.0 - abs(yaw) * ${HEAD_PERSP_COMPRESS_X.toFixed(6)} - hx * yaw * ${HEAD_PERSP_FORESHORTEN_X.toFixed(6)})
                 * (1.0 - hy * pitch * ${HEAD_PITCH_TAPER_X.toFixed(6)});
    float perspY = 1.0 - abs(pitch) * ${HEAD_PERSP_COMPRESS_Y.toFixed(6)}
                 - hx * yaw * ${HEAD_PERSP_TRAPEZOID_Y.toFixed(6)}
                 - hy * pitch * ${HEAD_PERSP_PITCH_Y.toFixed(6)};
    float curveY = hx * hx * pitch * ${HEAD_SPHERE_CURVE_Y.toFixed(6)};
    hx = hx * perspX;
    hy = hy * perspY + curveY;
  }

  float cR = cos(headRoll);
  float sR = sin(headRoll);
  float rx2 = hx * cR - hy * sR;
  float ry2 = hx * sR + hy * cR;
  x = hpX + rx2 + uPartD.w + bodySwayX + extraX;
  y = hpY + ry2 + uPartE.x + bodyBobY + extraY;

  // 7. User framing scale & offset around canvas center (0.5, 0.5)
  x = 0.5 + (x - 0.5) * scale + offsetX;
  y = 0.5 + (y - 0.5) * scale + offsetY;
  return vec2(x, y);
}
`;

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
in vec2 aPos;
in vec2 aUv;
out vec2 vUv;
${SHARED_DEFORM_GLSL}
void main() {
  vUv = aUv;
  vec2 pos = computeDeformedPos(aPos, aUv);
  vec2 ndc = vec2(pos.x * 2.0 - 1.0, 1.0 - pos.y * 2.0);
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
uniform vec2 uEyeSideMask;
uniform float uStarBoost;
out vec4 outColor;

void main() {
  vec4 tex = texture(uTex, vUv);
  float sideMul = mix(uEyeSideMask.x, uEyeSideMask.y, smoothstep(0.47, 0.53, vUv.x));
  float a = tex.a * uAlpha * sideMul;
  if (a <= uAlphaCutout) {
    discard;
  }
  if (uShadowPass == 1) {
    outColor = vec4(uShadowColor * a, a);
    return;
  }
  // Un-premultiply safely for clean color math, then re-premultiply on output
  vec3 rgb = tex.a > 0.001 ? clamp(tex.rgb / tex.a, 0.0, 1.0) : vec3(1.0);
  if (uStarBoost > 0.01) {
    // Give golden starry sparkles crisp radiant contrast over both light and dark irises
    vec3 goldGlow = vec3(1.0, 0.93, 0.52);
    rgb = mix(rgb, clamp(mix(rgb, goldGlow, 0.55) * 1.18, 0.0, 1.0), uStarBoost);
    a = clamp(a * (1.0 + 0.35 * uStarBoost), 0.0, 1.0);
  }
  if (uTintEnabled == 1) {
    float lum = dot(rgb, vec3(0.299, 0.587, 0.114));
    // Preserve crisp dark lineart (lum < 0.20) and specular highlights (lum > 0.88)
    float midMask = smoothstep(0.14, 0.30, lum) * (1.0 - smoothstep(0.84, 0.96, lum));
    float tintLum = max(0.08, dot(uTintColor, vec3(0.299, 0.587, 0.114)));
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
in vec2 aUv;
${SHARED_DEFORM_GLSL}
void main() {
  vec2 pos = computeDeformedPos(aPos, aUv);
  vec2 ndc = vec2(pos.x * 2.0 - 1.0, 1.0 - pos.y * 2.0);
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
  roleKind: number;
  mesh: LayerMesh;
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

interface DeformUniformLocations {
  uFrameA: WebGLUniformLocation | null;
  uFrameB: WebGLUniformLocation | null;
  uFrameC: WebGLUniformLocation | null;
  uFrameD: WebGLUniformLocation | null;
  uRect: WebGLUniformLocation | null;
  uPartA: WebGLUniformLocation | null;
  uPartB: WebGLUniformLocation | null;
  uPartC: WebGLUniformLocation | null;
  uPartD: WebGLUniformLocation | null;
  uPartE: WebGLUniformLocation | null;
}

interface MainUniformLocations extends DeformUniformLocations {
  uTex: WebGLUniformLocation | null;
  uAlpha: WebGLUniformLocation | null;
  uTintEnabled: WebGLUniformLocation | null;
  uTintColor: WebGLUniformLocation | null;
  uShadowPass: WebGLUniformLocation | null;
  uShadowColor: WebGLUniformLocation | null;
  uAlphaCutout: WebGLUniformLocation | null;
  uEyeSideMask: WebGLUniformLocation | null;
  uStarBoost: WebGLUniformLocation | null;
}

interface WireUniformLocations extends DeformUniformLocations {
  uWireColor: WebGLUniformLocation | null;
}

export interface LiveAvatarRenderOptions {
  rig: LiveAvatarRigConfigV1;
  pose: LiveAvatarEvaluatedPose;
  headPivot: [number, number];
  hiddenLayerIds?: ReadonlySet<string>;
  soloLayerId?: string | null;
  showWireframe?: boolean;
  /** Optional layer-set cache key loaded via `ensureLayerSet`; defaults to active set. */
  layerSetKey?: string;
  /** Optional sub-viewport (top-left in 2D canvas coords) so shared compositor avoids resize churn. */
  viewport?: { width: number; height: number };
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

function queryDeformUniforms(gl: WebGL2RenderingContext, prog: WebGLProgram): DeformUniformLocations {
  return {
    uFrameA: gl.getUniformLocation(prog, "uFrameA"),
    uFrameB: gl.getUniformLocation(prog, "uFrameB"),
    uFrameC: gl.getUniformLocation(prog, "uFrameC"),
    uFrameD: gl.getUniformLocation(prog, "uFrameD"),
    uRect: gl.getUniformLocation(prog, "uRect"),
    uPartA: gl.getUniformLocation(prog, "uPartA"),
    uPartB: gl.getUniformLocation(prog, "uPartB"),
    uPartC: gl.getUniformLocation(prog, "uPartC"),
    uPartD: gl.getUniformLocation(prog, "uPartD"),
    uPartE: gl.getUniformLocation(prog, "uPartE"),
  };
}

interface LayerAlphaResolution {
  alpha: number;
  sideMaskL: number;
  sideMaskR: number;
}

function resolveLayerAlpha(
  spec: LiveAvatarLayerSpec,
  rig: LiveAvatarRigConfigV1,
  pose: LiveAvatarEvaluatedPose,
): LayerAlphaResolution {
  if (spec.role === "accessory") {
    const on = Boolean(spec.accessoryId && rig.appearance.accessories.includes(spec.accessoryId));
    return { alpha: on ? 1 : 0, sideMaskL: 1, sideMaskR: 1 };
  }
  if (spec.role === "eye_smile") {
    const m = Math.max(pose.eyeSmileL, pose.eyeSmileR);
    return { alpha: m > 0.005 ? 1 : 0, sideMaskL: pose.eyeSmileL, sideMaskR: pose.eyeSmileR };
  }
  if (spec.role === "eye_closed") {
    const m = Math.max(pose.eyeClosedL, pose.eyeClosedR);
    return { alpha: m > 0.005 ? 1 : 0, sideMaskL: pose.eyeClosedL, sideMaskR: pose.eyeClosedR };
  }
  if (spec.role === "eye_starry") {
    const starL = pose.eyeStarryWeight * (1 - pose.eyeSmileL) * (pose.eyeOpenL > 0.2 ? 1 : 0);
    const starR = pose.eyeStarryWeight * (1 - pose.eyeSmileR) * (pose.eyeOpenR > 0.2 ? 1 : 0);
    const m = Math.max(starL, starR);
    return { alpha: m > 0.005 ? 1 : 0, sideMaskL: starL, sideMaskR: starR };
  }
  if (
    spec.role === "eye_l_sclera" ||
    spec.role === "eye_l_iris" ||
    spec.role === "eye_l_highlight" ||
    spec.role === "eye_l_lashes"
  ) {
    const smileFade = Math.max(0, 1 - pose.eyeSmileL * 1.15);
    if (spec.role === "eye_l_lashes") {
      return { alpha: smileFade * (pose.eyeOpenL > 0.05 ? 1 : 0), sideMaskL: 1, sideMaskR: 1 };
    }
    return { alpha: smileFade * (pose.eyeOpenL > 0.08 ? 1 : 0), sideMaskL: 1, sideMaskR: 1 };
  }
  if (
    spec.role === "eye_r_sclera" ||
    spec.role === "eye_r_iris" ||
    spec.role === "eye_r_highlight" ||
    spec.role === "eye_r_lashes"
  ) {
    const smileFade = Math.max(0, 1 - pose.eyeSmileR * 1.15);
    if (spec.role === "eye_r_lashes") {
      return { alpha: smileFade * (pose.eyeOpenR > 0.05 ? 1 : 0), sideMaskL: 1, sideMaskR: 1 };
    }
    return { alpha: smileFade * (pose.eyeOpenR > 0.08 ? 1 : 0), sideMaskL: 1, sideMaskR: 1 };
  }
  if (spec.role === "mouth_closed") return { alpha: pose.mouthKind === "closed" ? 1 : 0, sideMaskL: 1, sideMaskR: 1 };
  if (spec.role === "mouth_smile") return { alpha: pose.mouthKind === "smile" ? 1 : 0, sideMaskL: 1, sideMaskR: 1 };
  if (spec.role === "mouth_open") return { alpha: pose.mouthKind === "open" ? 1 : 0, sideMaskL: 1, sideMaskR: 1 };
  if (spec.role === "mouth_o") return { alpha: pose.mouthKind === "o" ? 1 : 0, sideMaskL: 1, sideMaskR: 1 };
  return { alpha: 1, sideMaskL: 1, sideMaskR: 1 };
}

function uploadDeformUniforms(
  gl: WebGL2RenderingContext,
  loc: DeformUniformLocations,
  entry: CompiledLayerGpu,
  pose: LiveAvatarEvaluatedPose,
  headPivot: [number, number],
  extraOffsetX: number,
  extraOffsetY: number,
): void {
  const spec = entry.spec;
  const roleKind = entry.roleKind;
  const isBody = roleKind === ROLE_BODY;
  const isEarL = spec.role === "ear_l";
  const isEarR = spec.role === "ear_r";
  const isFrontHair = roleKind === ROLE_FRONT_HAIR;
  const isBackHair = roleKind === ROLE_BACK_HAIR;
  const isIris = roleKind === ROLE_IRIS || roleKind === ROLE_STARRY;
  const isHighlight = roleKind === ROLE_HIGHLIGHT;

  const headRoll = isBody ? pose.angleZ * HEAD_ROLL_MAX_RAD * 0.12 : pose.angleZ * HEAD_ROLL_MAX_RAD;
  const arcShiftX = isBody
    ? 0
    : Math.sin(pose.angleX * HEAD_YAW_ARC_RAD) * (HEAD_ARC_BASE_X + spec.depth * HEAD_ARC_DEPTH_X);
  const arcShiftY = isBody
    ? 0
    : Math.sin(pose.angleY * HEAD_PITCH_ARC_RAD) * (HEAD_ARC_BASE_Y + spec.depth * HEAD_ARC_DEPTH_Y);

  const bodyBobY = pose.breath * BREATH_AMP_Y * (isBody ? 0.65 : 1.0) + pose.hopY * (isBody ? 0.45 : 1.0);
  const bodySwayX = pose.sway * 0.005 * (isBody ? 0.3 : 1.0);
  const eyeSideSign = spec.eyeSide === "L" ? -1 : spec.eyeSide === "R" ? 1 : 0;

  const [rx, ry, rw, rh] = entry.mesh.rect;
  const earPivotX = spec.pivot?.[0] ?? (rx + rw * 0.5);
  const earPivotY = spec.pivot?.[1] ?? (ry + rh * 0.75);
  const earAngle = isEarL
    ? pose.earL * 0.16 - pose.earPerk * 0.095
    : isEarR
      ? pose.earR * 0.16 + pose.earPerk * 0.095
      : 0;
  const hairFlexX = isFrontHair ? pose.hairFrontX : isBackHair ? pose.hairBackX : 0;
  const hairFlexY = isFrontHair ? pose.hairFrontY : isBackHair ? pose.hairBackY : 0;

  const gazeMul = isHighlight ? 1 + HIGHLIGHT_EXTRA_PARALLAX : isIris ? 1 : 0;
  const gazeShiftX = pose.gazeX * GAZE_MAX_SHIFT_X * gazeMul;
  const gazeShiftY = pose.gazeY * GAZE_MAX_SHIFT_Y * gazeMul;
  const eyeOpen =
    spec.eyeSide === "L"
      ? pose.eyeOpenL
      : spec.eyeSide === "R"
        ? pose.eyeOpenR
        : Math.min(pose.eyeOpenL, pose.eyeOpenR);
  const starScale = roleKind === ROLE_STARRY ? 1.0 + 0.16 * pose.starPulse : 1.0;

  gl.uniform4f(loc.uFrameA, pose.angleX, pose.angleY, headRoll, spec.depth);
  gl.uniform4f(loc.uFrameB, headPivot[0], headPivot[1], pose.scale, bodyBobY);
  gl.uniform4f(loc.uFrameC, bodySwayX, pose.offsetX, pose.offsetY, extraOffsetX);
  gl.uniform4f(loc.uFrameD, extraOffsetY, pose.breath, roleKind, eyeSideSign);
  gl.uniform4f(loc.uRect, rx, ry, rw, rh);
  gl.uniform4f(loc.uPartA, earPivotX, earPivotY, earAngle, hairFlexX);
  gl.uniform4f(loc.uPartB, hairFlexY, gazeShiftX, gazeShiftY, eyeOpen);
  gl.uniform4f(loc.uPartC, pose.eyeFocus, pose.mouthScaleX, pose.mouthScaleY, pose.mouthShiftY);
  gl.uniform4f(loc.uPartD, starScale, pose.accessoryX, pose.accessoryY, arcShiftX);
  gl.uniform4f(loc.uPartE, arcShiftY, 0, 0, 0);
}

interface CachedLayerSet {
  key: string;
  layers: CompiledLayerGpu[];
  promise: Promise<void>;
  ready: boolean;
}

const DEFAULT_LAYER_SET_KEY = "__default__";
const MAX_CACHED_CUSTOM_SETS = 4;

export class LiveAvatarWebGLRenderer {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private wireProgram: WebGLProgram | null = null;
  private uniforms: MainUniformLocations | null = null;
  private wireUniforms: WireUniformLocations | null = null;
  private layerSets = new Map<string, CachedLayerSet>();
  private activeSetKey = DEFAULT_LAYER_SET_KEY;
  private disposed = false;
  private loadGeneration = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.initContext();
  }

  get backend(): "webgl2" | "canvas2d" {
    return this.gl ? "webgl2" : "canvas2d";
  }

  get backingCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  private initContext(): void {
    try {
      const gl = this.canvas.getContext("webgl2", {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: true,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        powerPreference: "default",
      });
      if (gl) {
        this.gl = gl;
        this.program = linkProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC);
        this.wireProgram = linkProgram(gl, WIRE_VERTEX_SRC, WIRE_FRAGMENT_SRC);
        this.uniforms = {
          ...queryDeformUniforms(gl, this.program),
          uTex: gl.getUniformLocation(this.program, "uTex"),
          uAlpha: gl.getUniformLocation(this.program, "uAlpha"),
          uTintEnabled: gl.getUniformLocation(this.program, "uTintEnabled"),
          uTintColor: gl.getUniformLocation(this.program, "uTintColor"),
          uShadowPass: gl.getUniformLocation(this.program, "uShadowPass"),
          uShadowColor: gl.getUniformLocation(this.program, "uShadowColor"),
          uAlphaCutout: gl.getUniformLocation(this.program, "uAlphaCutout"),
          uEyeSideMask: gl.getUniformLocation(this.program, "uEyeSideMask"),
          uStarBoost: gl.getUniformLocation(this.program, "uStarBoost"),
        };
        this.wireUniforms = {
          ...queryDeformUniforms(gl, this.wireProgram),
          uWireColor: gl.getUniformLocation(this.wireProgram, "uWireColor"),
        };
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
   * Ensures a layer set identified by `cacheKey` is compiled and resident on the GPU.
   * Reuses already-loaded sets with zero re-uploads when switching between cached presets.
   */
  ensureLayerSet(
    cacheKey: string,
    specs: readonly LiveAvatarLayerSpec[],
    resolveSrc: (asset: string) => string,
  ): Promise<void> {
    this.activeSetKey = cacheKey;
    const existing = this.layerSets.get(cacheKey);
    if (existing) {
      return existing.promise;
    }

    // Evict oldest custom sets if cache grows beyond cap
    if (cacheKey.startsWith("custom:")) {
      const customKeys = [...this.layerSets.keys()].filter((k) => k.startsWith("custom:"));
      while (customKeys.length >= MAX_CACHED_CUSTOM_SETS) {
        const oldest = customKeys.shift();
        if (oldest) this.deleteLayerSet(oldest);
      }
    }

    const gen = ++this.loadGeneration;
    const sorted = [...specs].sort((a, b) => a.z - b.z);
    const compiled: CompiledLayerGpu[] = sorted.map((spec) => {
      const mesh = buildLayerMesh(spec.rect, spec.grid[0], spec.grid[1], null);
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.decoding = "async";
      return {
        spec,
        roleKind: roleToShaderKind(spec.role),
        mesh,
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

    const entryRecord: CachedLayerSet = {
      key: cacheKey,
      layers: compiled,
      promise: Promise.resolve(),
      ready: false,
    };

    entryRecord.promise = Promise.all(
      compiled.map(
        (entry) =>
          new Promise<void>((resolve) => {
            entry.image.onload = () => {
              if (this.disposed || this.layerSets.get(cacheKey) !== entryRecord) {
                resolve();
                return;
              }
              const alphaMask = extractAlphaMaskFromSource(entry.image, 64);
              entry.mesh = buildLayerMesh(entry.spec.rect, entry.spec.grid[0], entry.spec.grid[1], alphaMask);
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
    ).then(() => {
      if (!this.disposed && this.layerSets.get(cacheKey) === entryRecord && gen <= this.loadGeneration) {
        entryRecord.ready = true;
      }
    });

    this.layerSets.set(cacheKey, entryRecord);
    return entryRecord.promise;
  }

  /**
   * Convenience wrapper replacing the default layer set (backwards-compatible single-set API).
   */
  async setLayers(
    specs: readonly LiveAvatarLayerSpec[],
    resolveSrc: (asset: string) => string,
  ): Promise<void> {
    this.deleteLayerSet(DEFAULT_LAYER_SET_KEY);
    await this.ensureLayerSet(DEFAULT_LAYER_SET_KEY, specs, resolveSrc);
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

    // Upload static rest positions & UVs ONCE with gl.STATIC_DRAW (ZERO per-frame bufferSubData!)
    const posBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, entry.mesh.basePositions, gl.STATIC_DRAW);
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

    // Wireframe VAO (shares static pos + uv buffers so GPU wireframe deforms identically)
    const wireVao = gl.createVertexArray();
    gl.bindVertexArray(wireVao);
    const wPos = gl.getAttribLocation(this.wireProgram, "aPos");
    const wUv = gl.getAttribLocation(this.wireProgram, "aUv");
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.enableVertexAttribArray(wPos);
    gl.vertexAttribPointer(wPos, 2, gl.FLOAT, false, 0, 0);
    if (wUv >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
      gl.enableVertexAttribArray(wUv);
      gl.vertexAttribPointer(wUv, 2, gl.FLOAT, false, 0, 0);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wireBuffer);
    gl.bindVertexArray(null);
    entry.wireVao = wireVao;
  }

  private releaseLayerEntries(entries: readonly CompiledLayerGpu[]): void {
    const gl = this.gl;
    if (!gl) return;
    for (const l of entries) {
      if (l.texture) gl.deleteTexture(l.texture);
      if (l.posBuffer) gl.deleteBuffer(l.posBuffer);
      if (l.uvBuffer) gl.deleteBuffer(l.uvBuffer);
      if (l.idxBuffer) gl.deleteBuffer(l.idxBuffer);
      if (l.wireBuffer) gl.deleteBuffer(l.wireBuffer);
      if (l.vao) gl.deleteVertexArray(l.vao);
      if (l.wireVao) gl.deleteVertexArray(l.wireVao);
    }
  }

  private deleteLayerSet(key: string): void {
    const existing = this.layerSets.get(key);
    if (!existing) return;
    this.releaseLayerEntries(existing.layers);
    this.layerSets.delete(key);
  }

  private clearAllGpuLayers(): void {
    for (const set of this.layerSets.values()) {
      this.releaseLayerEntries(set.layers);
    }
    this.layerSets.clear();
  }

  private resolveLayers(layerSetKey?: string): readonly CompiledLayerGpu[] {
    const key = layerSetKey ?? this.activeSetKey;
    return this.layerSets.get(key)?.layers ?? [];
  }

  getStats(layerSetKey?: string): LiveAvatarRenderStats {
    const layers = this.resolveLayers(layerSetKey);
    let totalTriangles = 0;
    let loadedLayers = 0;
    for (const l of layers) {
      if (l.loaded) {
        loadedLayers += 1;
        totalTriangles += l.mesh.triangleCount;
      }
    }
    return {
      backend: this.backend,
      totalTriangles,
      loadedLayers,
      totalLayers: layers.length,
    };
  }

  render(opts: LiveAvatarRenderOptions): void {
    if (this.disposed) return;
    const layers = this.resolveLayers(opts.layerSetKey);
    if (this.gl && this.program && this.uniforms) {
      this.renderWebGL2(this.gl, layers, opts);
    } else if (this.ctx2d) {
      this.renderCanvas2D(this.ctx2d, layers, opts);
    }
  }

  private isLayerVisible(spec: LiveAvatarLayerSpec, opts: LiveAvatarRenderOptions): boolean {
    if (opts.soloLayerId) return spec.id === opts.soloLayerId;
    if (opts.hiddenLayerIds && opts.hiddenLayerIds.has(spec.id)) return false;
    return true;
  }

  private renderWebGL2(
    gl: WebGL2RenderingContext,
    layers: readonly CompiledLayerGpu[],
    opts: LiveAvatarRenderOptions,
  ): void {
    const u = this.uniforms!;
    const vw = opts.viewport ? Math.max(1, Math.min(this.canvas.width, Math.round(opts.viewport.width))) : this.canvas.width;
    const vh = opts.viewport ? Math.max(1, Math.min(this.canvas.height, Math.round(opts.viewport.height))) : this.canvas.height;
    const vy = this.canvas.height - vh;

    gl.viewport(0, vy, vw, vh);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, vy, vw, vh);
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

    const frontHairEntry = layers.find((l) => l.spec.role === "front_hair" && l.loaded);
    const lashEntries: CompiledLayerGpu[] = [];
    let drewFaceShadow = false;

    const drawEntry = (
      entry: CompiledLayerGpu,
      alpha: number,
      sideMaskL: number,
      sideMaskR: number,
      extraDx = 0,
      extraDy = 0,
      shadowPass = false,
    ) => {
      if (!entry.loaded || !entry.texture || !entry.vao) return;
      uploadDeformUniforms(gl, u, entry, opts.pose, opts.headPivot, extraDx, extraDy);

      const tintRgb =
        entry.spec.tintGroup === "hair"
          ? hairRgb
          : entry.spec.tintGroup === "iris"
            ? irisRgb
            : null;
      gl.uniform1f(u.uAlpha, alpha);
      gl.uniform2f(u.uEyeSideMask, sideMaskL, sideMaskR);
      gl.uniform1f(
        u.uStarBoost,
        !shadowPass && entry.roleKind === ROLE_STARRY ? 0.65 + 0.35 * opts.pose.starPulse : 0,
      );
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

    for (const entry of layers) {
      if (!entry.loaded || !this.isLayerVisible(entry.spec, opts)) continue;
      const { alpha, sideMaskL, sideMaskR } = resolveLayerAlpha(entry.spec, opts.rig, opts.pose);
      if (alpha <= 0.005 || (sideMaskL <= 0.005 && sideMaskR <= 0.005)) continue;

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
          1,
          1,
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

      drawEntry(entry, alpha, sideMaskL, sideMaskR);

      if (entry.spec.overBangsGhostAlpha && entry.spec.overBangsGhostAlpha > 0) {
        lashEntries.push(entry);
      }
    }

    // Subtle eyelashes peeking softly through bangs
    gl.disable(gl.STENCIL_TEST);
    if (!opts.soloLayerId) {
      for (const lash of lashEntries) {
        if (!this.isLayerVisible(lash.spec, opts)) continue;
        const { alpha, sideMaskL, sideMaskR } = resolveLayerAlpha(lash.spec, opts.rig, opts.pose);
        if (alpha > 0.01 && lash.spec.overBangsGhostAlpha) {
          drawEntry(lash, alpha * lash.spec.overBangsGhostAlpha, sideMaskL, sideMaskR);
        }
      }
    }

    // Optional studio wireframe mesh overlay (100% GPU deformed)
    if (opts.showWireframe && this.wireProgram && this.wireUniforms) {
      gl.useProgram(this.wireProgram);
      gl.uniform4f(this.wireUniforms.uWireColor, 0.91, 0.36, 0.56, 0.36);
      for (const entry of layers) {
        if (!entry.loaded || !entry.wireVao || !this.isLayerVisible(entry.spec, opts)) continue;
        const { alpha, sideMaskL, sideMaskR } = resolveLayerAlpha(entry.spec, opts.rig, opts.pose);
        if (alpha <= 0.01 || (sideMaskL <= 0.01 && sideMaskR <= 0.01)) continue;
        uploadDeformUniforms(gl, this.wireUniforms, entry, opts.pose, opts.headPivot, 0, 0);
        gl.bindVertexArray(entry.wireVao);
        gl.drawElements(gl.LINES, entry.mesh.wireIndices.length, gl.UNSIGNED_SHORT, 0);
        gl.bindVertexArray(null);
      }
    }

    gl.disable(gl.SCISSOR_TEST);
  }

  /**
   * Graceful Canvas2D fallback when WebGL2 is unavailable: still guarantees
   * pure `#FFFFFF` white background, 2.5D depth parallax, wink, focus, gaze, and spring sway.
   */
  private renderCanvas2D(
    ctx: CanvasRenderingContext2D,
    layers: readonly CompiledLayerGpu[],
    opts: LiveAvatarRenderOptions,
  ): void {
    const w = opts.viewport ? Math.max(1, Math.round(opts.viewport.width)) : this.canvas.width;
    const h = opts.viewport ? Math.max(1, Math.round(opts.viewport.height)) : this.canvas.height;
    ctx.save();
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, w, h);

    const { pose, headPivot } = opts;
    for (const entry of layers) {
      if (!entry.loaded || !this.isLayerVisible(entry.spec, opts)) continue;
      const { alpha, sideMaskL, sideMaskR } = resolveLayerAlpha(entry.spec, opts.rig, pose);
      if (alpha <= 0.01 || (sideMaskL <= 0.01 && sideMaskR <= 0.01)) continue;
      const [rx, ry, rw, rh] = entry.spec.rect;
      const cx = (rx + rw * 0.5) * w;
      const cy = (ry + rh * 0.5) * h;
      const isBody = entry.spec.role === "body_collar";
      const parallaxX = isBody
        ? 0
        : Math.sin(pose.angleX * HEAD_YAW_ARC_RAD) * (HEAD_ARC_BASE_X + entry.spec.depth * HEAD_ARC_DEPTH_X) * w;
      const parallaxY = isBody
        ? 0
        : Math.sin(pose.angleY * HEAD_PITCH_ARC_RAD) * (HEAD_ARC_BASE_Y + entry.spec.depth * HEAD_ARC_DEPTH_Y) * h;
      const breathY = (pose.breath * BREATH_AMP_Y + pose.hopY) * h * (isBody ? 0.55 : 1);
      const isIris = entry.spec.role === "eye_l_iris" || entry.spec.role === "eye_r_iris" || entry.spec.role === "eye_starry";
      const isHl = entry.spec.role === "eye_l_highlight" || entry.spec.role === "eye_r_highlight";
      const isMouth = entry.roleKind === ROLE_MOUTH;
      const gazeX = (isIris ? 1 : isHl ? 1 + HIGHLIGHT_EXTRA_PARALLAX : 0) * pose.gazeX * GAZE_MAX_SHIFT_X * w;
      const gazeY = (isIris ? 1 : isHl ? 1 + HIGHLIGHT_EXTRA_PARALLAX : 0) * pose.gazeY * GAZE_MAX_SHIFT_Y * h;
      const swayX =
        entry.spec.role === "front_hair"
          ? pose.hairFrontX * 0.016 * w
          : entry.spec.role === "back_hair"
            ? pose.hairBackX * 0.024 * w
            : 0;
      const eyeOpen =
        entry.spec.eyeSide === "L"
          ? pose.eyeOpenL
          : entry.spec.eyeSide === "R"
            ? pose.eyeOpenR
            : Math.min(pose.eyeOpenL, pose.eyeOpenR);
      const scaleX = isMouth ? pose.mouthScaleX : 1;
      const scaleY =
        entry.spec.role === "eye_l_sclera" || entry.spec.role === "eye_r_sclera"
          ? Math.max(0.08, eyeOpen * (1 - pose.eyeFocus * 0.16))
          : isMouth
            ? pose.mouthScaleY
            : 1;
      const mouthDy = isMouth ? pose.mouthShiftY * h : 0;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(w * 0.5 + pose.offsetX * w, h * 0.5 + pose.offsetY * h);
      ctx.scale(pose.scale, pose.scale);
      ctx.translate(-w * 0.5, -h * 0.5);
      ctx.translate(headPivot[0] * w + parallaxX + gazeX + swayX, headPivot[1] * h + parallaxY + gazeY + breathY + mouthDy);
      ctx.rotate(isBody ? pose.angleZ * HEAD_ROLL_MAX_RAD * 0.12 : pose.angleZ * HEAD_ROLL_MAX_RAD);
      ctx.translate(-headPivot[0] * w, -headPivot[1] * h);
      ctx.translate(cx, cy);
      ctx.scale(scaleX, scaleY);

      // Support per-eye split masking on combined two-eye textures in Canvas2D fallback too
      if (Math.abs(sideMaskL - sideMaskR) > 0.02) {
        const halfW = (rw * w) / 2;
        const drawH = rh * h;
        const imgHalfW = entry.image.naturalWidth / 2;
        const imgH = entry.image.naturalHeight;
        if (sideMaskL > 0.01) {
          ctx.globalAlpha = alpha * sideMaskL;
          ctx.drawImage(entry.image, 0, 0, imgHalfW, imgH, -halfW, -drawH / 2, halfW, drawH);
        }
        if (sideMaskR > 0.01) {
          ctx.globalAlpha = alpha * sideMaskR;
          ctx.drawImage(entry.image, imgHalfW, 0, imgHalfW, imgH, 0, -drawH / 2, halfW, drawH);
        }
      } else {
        ctx.drawImage(entry.image, (-rw * w) / 2, (-rh * h) / 2, rw * w, rh * h);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  dispose(): void {
    this.disposed = true;
    this.loadGeneration += 1;
    this.clearAllGpuLayers();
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
