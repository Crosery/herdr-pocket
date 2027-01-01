import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import { isMianmian, originalLayout } from "./faceShaping";
import { resolveLiveAvatarPresetManifest } from "./presets";
import type { LiveAvatarLayerSpec } from "./types";

// Original 300×300 portrait: the bow, hair clip, ears and hoodie are part
// of the artwork, never accessories or pieces of another character.
export const MIANMIAN_PORTRAIT = "companions/color-xiaoyang/default.webp";
const portrait: LiveAvatarLayerSpec = {
  id: "mianmian", role: "face_base", label: "绵绵原画", asset: MIANMIAN_PORTRAIT,
  rect: [0, 0, 1, 1], grid: [1, 1], z: 0, depth: 0, tintGroup: "none",
};

// Only the cut-out presets need synthetic cheek paint.
const cheek = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(`
  <svg xmlns="http://www.w3.org/2000/svg" width="300" height="64" viewBox="0 0 300 64">
    <defs><radialGradient id="rose"><stop stop-color="#ef6387"/><stop offset="1" stop-color="#ff9cb9" stop-opacity="0"/></radialGradient></defs>
    <ellipse fill="url(#rose)" cx="54" cy="32" rx="54" ry="32"/><ellipse fill="url(#rose)" cx="246" cy="32" rx="54" ry="32"/>
  </svg>`.trim());

export function localFaceArt(asset: string) {
  return asset === "art:cheek" ? cheek : null;
}

export function studioLayers(rig: LiveAvatarRigConfigV1): LiveAvatarLayerSpec[] {
  const { layers } = resolveLiveAvatarPresetManifest(rig.presetId);
  if (isMianmian(rig)) return [portrait, ...layers.filter(layer => layer.role === "accessory")];
  if (rig.presetId === "custom-upload" || !rig.customLayout) return layers;
  return [
    ...layers,
    { id: "cheek", role: "cheek", asset: "art:cheek", label: "腮红", rect: originalLayout(rig.presetId).face,
      z: 3.5, grid: [12, 4], tintGroup: "none", depth: layers.find(layer => layer.role === "face_base")!.depth, stencilTest: 3 },
  ];
}
// Fallback for WebViews without WebGL. Cache by source and latest color, so
// a frame only composites the already colorized layer, never edits pixels.
const tinted = new WeakMap<HTMLImageElement, { color: string; canvas: HTMLCanvasElement }>();
export function fallbackArtwork(image: HTMLImageElement, group: LiveAvatarLayerSpec["tintGroup"], rig: LiveAvatarRigConfigV1) {
  const color = group === "hair" ? rig.appearance.hairTintHex : group === "iris" ? rig.appearance.irisTintHex : null;
  if (!color || typeof document === "undefined") return image;
  const previous = tinted.get(image);
  if (previous?.color === color) return previous.canvas;
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return image;
  ctx.drawImage(image, 0, 0);
  ctx.globalCompositeOperation = "color";
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(image, 0, 0);
  tinted.set(image, { color, canvas });
  return canvas;
}
