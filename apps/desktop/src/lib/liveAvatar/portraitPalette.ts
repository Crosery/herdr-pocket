import type { LiveAvatarRigConfigV1 } from "@herdr-pocket/protocol";
import { FACE_CONTROLS, type FaceSettings } from "./faceShaping";

// Coordinates in the shipped color-xiaoyang/default.webp painting, not
// screen pixels. Keep the part masks in source space so they deform with it.
export const ART_SIZE = 300;
export const EYES = [{ x: 122, y: 162 }, { x: 191, y: 147 }] as const;
export const MOUTH = { x: 165, y: 190 };
const CHEEKS = [{ x: 121, y: 184 }, { x: 202, y: 171 }] as const;
const CHEEK_HEIGHT = 12;

// Follow the outer curls, bangs and chin. Cut holes for the silk ribbon
// and the clip: those, the horns, pink ear linings and hoodie stay original.
const locks = `M73 40 Q80 30 96 27 Q86 14 109 6 Q96 20 114 23 Q136 1 166 14
  L205 50 L230 91 Q245 110 246 137 Q263 147 257 167
  Q269 166 273 160 C278 177 284 184 268 189 Q277 210 248 211
  Q240 221 227 220 Q200 235 202 206 L216 192 Q204 198 202 186
  Q216 194 215 168 L222 157 L218 139 Q208 132 195 106
  Q196 121 190 123 L175 129 Q174 137 166 137
  Q147 144 131 135 L121 140 Q106 139 100 147 Q92 156 97 174
  Q104 184 115 182 Q109 192 100 191 Q113 204 125 197
  Q123 204 117 206 Q133 211 118 224 Q109 227 103 220
  Q90 204 67 233 Q48 230 22 212 Q9 202 29 186
  Q51 185 61 155 Q60 127 73 103 Q72 96 73 81 L90 53 Z`;
const ornaments = `M73 105 L99 97 L107 121 L77 129 Z
  M156 35 L165 3 L203 2 L250 18 L250 60 L231 63 L238 89 L210 109 L203 52
  Q183 61 176 86 L162 68 L147 65 Q151 51 176 43 Q159 42 156 35 Z`;
let mask: Uint8ClampedArray | undefined;
function hairMask() {
  if (mask) return mask;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = ART_SIZE;
  const ctx = canvas.getContext("2d")!;
  ctx.fill(new Path2D(locks));
  ctx.globalCompositeOperation = "destination-out";
  ctx.fill(new Path2D(ornaments));
  return mask = ctx.getImageData(0, 0, ART_SIZE, ART_SIZE).data;
}

function rgb(hex: string) {
  const color = Number.parseInt(hex.slice(1), 16);
  return [color >> 16, (color >> 8) & 255, color & 255];
}

function fade(r2: number) {
  const t = Math.max(0, 1 - r2);
  return t * t * (3 - 2 * t);
}

// Map the original lightness to the chosen midtone, preserving ink, shading
// and the pupil's white catchlights. Never tint the blank page or face.
function dye(pixels: Uint8ClampedArray, i: number, color: number[], midtone: number, weight: number) {
  const luma = (pixels[i]! + 2 * pixels[i + 1]! + pixels[i + 2]!) / 4;
  for (let c = 0; c < 3; c++) {
    const center = color[c]!;
    const value = luma <= midtone ? center * (luma / midtone) : center + (255 - center) * (luma - midtone) / (255 - midtone);
    pixels[i + c] = pixels[i + c]! + weight * (value - pixels[i + c]!);
  }
}

export function tintPortrait(source: Uint8ClampedArray, rig: LiveAvatarRigConfigV1, controls: FaceSettings) {
  const { hairTintHex, irisTintHex } = rig.appearance;
  const { blush, cheekY } = controls;
  const original = FACE_CONTROLS.blush.initial;
  const cheekMoved = blush !== original || cheekY !== 0;
  if (!hairTintHex && !irisTintHex && !cheekMoved) return source;
  const pixels = source.slice();
  if (hairTintHex) {
    const mask = hairMask();
    const color = rgb(hairTintHex);
    // The ivory locks approach paper white. Keep their warm reflections
    // instead of promoting compression noise to pure white highlights.
    for (let i = 0; i < pixels.length; i += 4) {
      if (mask[i + 3]) dye(pixels, i, color, 255, mask[i + 3]! / 255 * 0.85);
    }
  }
  if (irisTintHex) {
    const color = rgb(irisTintHex);
    for (const eye of EYES) {
      for (let y = -16; y <= 16; y++) for (let x = -15; x <= 15; x++) {
        const r2 = (x / 15) ** 2 + (y / 16) ** 2;
        if (r2 >= 1) continue;
        const i = ((eye.y + y) * ART_SIZE + eye.x + x) * 4;
        // Violet pigment is blue-dominant; exclude the lower eyelid and cheeks.
        if (source[i + 2]! > source[i]!) dye(pixels, i, color, 148, Math.min(1, (1 - r2) * 4));
      }
    }
  }
  if (cheekMoved) {
    for (const cheek of CHEEKS) {
      const dy = cheekY * CHEEK_HEIGHT * 2 / 100;
      const reach = Math.ceil(CHEEK_HEIGHT + Math.abs(dy));
      for (let y = -reach; y <= reach; y++) for (let x = -20; x <= 20; x++) {
        const i = ((cheek.y + y) * ART_SIZE + cheek.x + x) * 4;
        if (source[i]! < source[i + 2]!) continue;
        const rose = (offset: number) => fade((x / 20) ** 2 + ((y - offset) / CHEEK_HEIGHT) ** 2);
        // The native art already has pink cheeks. Subtract that contribution
        // before adding the chosen strength at the new position.
        const amount = blush * rose(dy) - original * rose(0);
        pixels[i + 1] = source[i + 1]! - amount;
        pixels[i + 2] = source[i + 2]! - amount * 0.6;
      }
    }
  }
  return pixels;
}
