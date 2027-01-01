import {
  createDefaultLiveAvatarRig,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarCustomLayoutV1 as Layout,
  type LiveAvatarRigConfigV1 as Rig,
} from "@herdr-pocket/protocol";
import { resolveLiveAvatarPresetManifest } from "./presets";
import type { LiveAvatarLayerSpec as Layer } from "./types";

type Rect = Layout["face"];
type Point = [number, number];
const centered = ([x, y]: Point, w: number, h: number): Rect => [x - w / 2, y - h / 2, w, h];
const center = ([x, y, w, h]: Rect): Point => [x + w / 2, y + h / 2];
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * A built-in already has a cut-out face. Its V1 layout bounds describe the
 * painted region on the cheeks and the three groups of moving features.
 * Uploaded images retain their original source-crop semantics throughout.
 */
const layouts = new Map<LiveAvatarBuiltinPresetId, Layout>();
export function originalLayout(id: LiveAvatarBuiltinPresetId): Layout {
  const cached = layouts.get(id);
  if (cached) return cached;
  const art = resolveLiveAvatarPresetManifest(id);
  const bounds = (role: Layer["role"]) => art.layers.find(layer => layer.role === role)!.rect;
  const [, , eyeW, eyeH] = bounds("eye_l_sclera");
  const [, , lipW, lipH] = bounds("mouth_open");
  const { L, R } = art.eyeCenters;
  const [x, y] = art.mouthCenter;
  // Cheek paint sits between the lower lid and mouth corner, inside the face stencil.
  const cheekMid = (L[1] + eyeH / 2 + y) / 2;
  const shape: Layout = {
    eyeL: centered(L, eyeW, eyeH), eyeR: centered(R, eyeW, eyeH),
    mouth: centered(art.mouthCenter, lipW, lipH),
    face: centered([x, cheekMid], R[0] - L[0] + eyeW, y - L[1] - eyeH / 2),
  };
  layouts.set(id, shape);
  return shape;
}

export function createMianmianRig(): Rig {
  const rig = createDefaultLiveAvatarRig("cloud-lamb", "mianmian");
  return { ...rig, motion: { ...rig.motion, pointerFollow: false, autoBreath: false }, customLayout: originalLayout("cloud-lamb") };
}

export function isMianmian(rig: Rig) {
  return rig.presetId === "cloud-lamb" && rig.id === "live-rig:mianmian";
}

// Position deltas use feature-relative units. Limit travel to the spare space
// below the bangs and above the chin, including the largest open-mouth pose.
export const FACE_CONTROLS = {
  eyeWidth: { label: "眼宽", min: 80, max: 120, initial: 100 },
  eyeHeight: { label: "眼高", min: 75, max: 125, initial: 100 },
  separation: { label: "眼距", min: -15, max: 15, initial: 0 },
  eyeY: { label: "眼睛高低", min: -15, max: 15, initial: 0 },
  mouthWidth: { label: "嘴宽", min: 65, max: 135, initial: 100 },
  mouthHeight: { label: "嘴形", min: 60, max: 125, initial: 100 },
  mouthY: { label: "嘴的位置", min: -25, max: 12, initial: 0 },
  blush: { label: "腮红浓度", min: 0, max: 100, initial: 40 },
  cheekY: { label: "腮红高低", min: -30, max: 30, initial: 0 },
} as const;

export type FaceControl = keyof typeof FACE_CONTROLS;
export type FaceSettings = Record<FaceControl, number>;
export const EYE_SHAPES = [
  { name: "杏眼", eyeWidth: 100, eyeHeight: 100 },
  { name: "圆眼", eyeWidth: 95, eyeHeight: 120 },
  { name: "丹凤眼", eyeWidth: 115, eyeHeight: 80 },
] as const;
export const LIP_SHAPES = [
  { name: "自然", mouthWidth: 100, mouthHeight: 100 },
  { name: "樱桃口", mouthWidth: 75, mouthHeight: 115 },
  { name: "大笑", mouthWidth: 130, mouthHeight: 120 },
] as const;

function bounded(key: FaceControl, value: number) {
  const { min, max, initial } = FACE_CONTROLS[key];
  return Number.isFinite(value) ? clamp(Math.round(value), min, max) : initial;
}

export function faceSettings(rig: Rig): FaceSettings {
  if (rig.presetId === "custom-upload") throw new Error("上传素材使用原图区域调整");
  const ref = originalLayout(rig.presetId);
  const layout = rig.customLayout ?? ref;
  const scale = (key: keyof Layout, dim: 2 | 3) => 100 * layout[key][dim] / ref[key][dim];
  const offset = (key: keyof Layout, axis: 0 | 1) =>
    100 * (center(layout[key])[axis] - center(ref[key])[axis]) / ref[key][axis === 0 ? 2 : 3];
  return {
    eyeWidth: bounded("eyeWidth", scale("eyeL", 2)),
    eyeHeight: bounded("eyeHeight", scale("eyeL", 3)),
    separation: bounded("separation", -offset("eyeL", 0)),
    eyeY: bounded("eyeY", offset("eyeL", 1)),
    mouthWidth: bounded("mouthWidth", scale("mouth", 2)),
    mouthHeight: bounded("mouthHeight", scale("mouth", 3)),
    mouthY: bounded("mouthY", offset("mouth", 1)),
    // The lower half of the paint's native height gives the unpainted state.
    blush: rig.customLayout ? bounded("blush", (scale("face", 3) - 50) * FACE_CONTROLS.blush.initial / 50) : 0,
    cheekY: bounded("cheekY", offset("face", 1)),
  };
}

export function sculpt(rig: Rig, patch: Partial<FaceSettings>): Rig {
  if (rig.presetId === "custom-upload") return rig;
  const base = originalLayout(rig.presetId);
  const controls = faceSettings(rig);
  for (const key of Object.keys(controls) as FaceControl[]) {
    if (patch[key] !== undefined) controls[key] = bounded(key, patch[key]);
  }
  const size = ([x, y, w, h]: Rect, dx: number, dy: number, width: number, height: number): Rect =>
    centered([x + w * (0.5 + dx / 100), y + h * (0.5 + dy / 100)], w * width / 100, h * height / 100);
  const { eyeWidth, eyeHeight, separation, eyeY, mouthWidth, mouthHeight, mouthY, blush, cheekY } = controls;
  return {
    ...rig,
    customLayout: {
      eyeL: size(base.eyeL, -separation, eyeY, eyeWidth, eyeHeight),
      eyeR: size(base.eyeR, separation, eyeY, eyeWidth, eyeHeight),
      mouth: size(base.mouth, 0, mouthY, mouthWidth, mouthHeight),
      face: size(base.face, 0, cheekY, 100, 50 + 50 * blush / FACE_CONTROLS.blush.initial),
    },
  };
}

function bothEyes(layout: Layout): Rect {
  const { eyeL: [x, y, , h], eyeR: [right, , w] } = layout;
  return [x, y, right + w - x, h];
}

// The same immutable rig is shared by all its slots. Compute once per edit,
// never rebuild a texture or upload a vertex buffer on a slider movement.
const geometry = new WeakMap<Rig, { rects: Map<string, Rect>; blush: number }>();
function fitRig(rig: Rig) {
  const cached = geometry.get(rig);
  if (cached) return cached;
  const fit = { rects: new Map<string, Rect>(), blush: 0 };
  geometry.set(rig, fit);
  if (!rig.customLayout || rig.presetId === "custom-upload") return fit;
  const base = originalLayout(rig.presetId);
  // Constrain imported layout coordinates to the same artistic limits as the UI.
  const target = sculpt(rig, {}).customLayout!;
  fit.blush = faceSettings(rig).blush / 100;
  fit.rects.set("cheek", target.face);
  for (const layer of resolveLiveAvatarPresetManifest(rig.presetId).layers) {
    const group = layer.eyeSide === "L" ? "eyeL" : layer.eyeSide === "R" ? "eyeR" :
      layer.role.startsWith("mouth_") ? "mouth" : layer.role.startsWith("eye_") ? "both" : null;
    if (!group) continue;
    const [u, v, width, height] = group === "both" ? bothEyes(base) : base[group];
    const [x, y, w, h] = group === "both" ? bothEyes(target) : target[group];
    const [left, top, rw, rh] = layer.rect;
    fit.rects.set(layer.id, [x + (left - u) * w / width, y + (top - v) * h / height, rw * w / width, rh * h / height]);
  }
  return fit;
}

export function fittedLayerRect(rig: Rig, layer: Layer): Rect {
  return fitRig(rig).rects.get(layer.id) ?? layer.rect;
}

export function blushAmount(rig: Rig) {
  return fitRig(rig).blush;
}
