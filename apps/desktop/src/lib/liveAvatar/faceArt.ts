import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import { isMianmian, originalLayout } from "./faceShaping";
import { resolveLiveAvatarPresetManifest } from "./presets";
import type { LiveAvatarLayerSpec } from "./types";

// The layered lamb has the same horns, hair and hoodie as the official
// companions/color-xiaoyang/default.webp. Place the missing silk bow and
// violet clip on its own 512-unit drawing, behind optional hats and glasses.
// These are fixed local textures, never SVG supplied by a user or rig file.
function artwork(width: number, height: number, drawing: string, pad = 0) {
  const size = `${width} ${height}`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${-pad} ${-pad} ${size}">${drawing}</svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

// Bound the rotated control hull, not just its unrotated drawing. Relative
// to (85, 70), the farthest x-control is 173, the top curve reaches y=-6,
// and the thickest highlight stroke is 4. Keep the same texel-to-rig scale.
const bowTilt = 15;
const bleed = Math.ceil((173 - 85) * Math.sin(bowTilt * Math.PI / 180)) + 6 + 4 / 2;
const bowWidth = 170 + 2 * bleed;
const bowHeight = 160 + 2 * bleed;
const bow = artwork(bowWidth, bowHeight, `
  <defs>
    <linearGradient id="silk" x2="0" y2="1">
      <stop stop-color="#fff1f3"/><stop offset=".45" stop-color="#ffbfd6"/>
      <stop offset=".8" stop-color="#eb8eb2"/><stop offset="1" stop-color="#c16c90"/>
    </linearGradient>
  </defs>
  <g stroke="#834b69" stroke-width="2.4" stroke-linejoin="round" fill="url(#silk)" transform="rotate(${bowTilt} 85 70)">
    <path d="M76 58Q41 66 13 123L43 116 64 139Q66 97 90 60Z"/>
    <path d="M85 63Q115 100 126 143L139 117 165 107Q132 69 93 54Z"/>
    <path d="M86 48C47 15 11 -6 7 26S1 86 21 80Q56 66 85 64Z"/>
    <path d="M90 48C125 13 156 4 161 24S173 91 144 80Q108 65 88 64Z"/>
    <path d="M11 76Q12 47 75 56L76 64Q29 68 17 80Z M158 78Q165 50 97 55L97 64Q144 72 150 80Z" fill="#b56286"/>
    <path d="M77 45Q86 40 97 46L98 69Q86 73 74 67Z"/>
    <path d="M21 25Q29 9 50 28M122 30Q143 14 150 26M82 49H89" fill="none" stroke="#ffe9f0" stroke-width="4" stroke-linecap="round"/>
  </g>`, bleed);

const clip = artwork(72, 58, `
  <g transform="rotate(-14 36 29)">
    <rect x="7" y="12" width="58" height="34" rx="8" fill="#bd98df" stroke="#73517f" stroke-width="2.5"/>
    <path d="M14 18H56" stroke="#e9d7fc" stroke-width="3" stroke-linecap="round"/>
    <path d="M20 24L33 30L23 36M41 30H52" fill="none" stroke="#ffefff" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>
  </g>`);

const cheek = artwork(300, 64, `
  <defs><radialGradient id="rose"><stop stop-color="#ef6387"/><stop offset="1" stop-color="#ff9cb9" stop-opacity="0"/></radialGradient></defs>
  <ellipse fill="url(#rose)" cx="54" cy="32" rx="54" ry="32"/><ellipse fill="url(#rose)" cx="246" cy="32" rx="54" ry="32"/>`);

export function localFaceArt(asset: string) {
  return asset === "art:bow" ? bow : asset === "art:clip" ? clip : asset === "art:cheek" ? cheek : null;
}

const hairOrnaments: LiveAvatarLayerSpec[] = [
  { id: "pink-bow", role: "ribbon", asset: "art:bow", label: "粉色蝴蝶结",
    // Pin the knot at (335, 126) on the 512px crown, inboard of the circle edge during head turns.
    rect: [(335 - 85 - bleed) / 512, (126 - 70 - bleed) / 512, bowWidth / 512, bowHeight / 512], grid: [8, 8], depth: 0.4, tintGroup: "none", z: 9.5 },
  { id: "violet-clip", role: "ribbon", asset: "art:clip", label: "紫色发夹",
    rect: [116 / 512, 173 / 512, 72 / 512, 58 / 512], grid: [4, 4], depth: 0.4, tintGroup: "none", z: 9.5 },
];

export function studioLayers(rig: LiveAvatarRigConfigV1): LiveAvatarLayerSpec[] {
  const { layers } = resolveLiveAvatarPresetManifest(rig.presetId);
  if (rig.presetId === "custom-upload" || (!rig.customLayout && !isMianmian(rig))) return layers;
  return [
    ...layers,
    { id: "cheek", role: "cheek", asset: "art:cheek", label: "腮红", rect: originalLayout(rig.presetId).face,
      z: 3.5, grid: [12, 4], tintGroup: "none", depth: layers.find(layer => layer.role === "face_base")!.depth, stencilTest: 3 },
    ...(isMianmian(rig) ? hairOrnaments : []),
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
