import type { LiveAvatarRigConfigV1 as Rig } from "@herdr-pocket/protocol";
import { HEAD_ROLL_MAX_RAD } from "./deform";
import type { LiveAvatarEvaluatedPose as Pose } from "./deform";
import { faceSettings, type FaceSettings } from "./faceShaping";
import { ART_SIZE, tintPortrait } from "./portraitPalette";
import { eyeAnchors, warpPortrait } from "./portraitWarp";
import type { LiveAvatarLayerSpec } from "./types";
import type { LiveAvatarRenderOptions, LiveAvatarRenderStats } from "./webglRenderer";

type Loaded = { spec: LiveAvatarLayerSpec; image: HTMLImageElement };
type Context = CanvasRenderingContext2D;

// The open iris is opaque in the original artwork. For the closed poses
// only, draw a lid along its actual lash boundary in *source* space before
// warping. The two end colors come from the nearby forehead and cheek.
const eyelids = [
  {
    cut: "M92 150 Q98 152 103 146 Q115 131 133 143 Q142 152 138 173 Q129 182 108 181 Q99 178 93 168 Z",
    happy: "M97 163 Q102 165 106 164 Q116 149 136 158 Q119 155 107 169 Q99 168 97 163",
    closed: "M96 165 Q103 170 106 168 Q121 176 137 162 Q119 172 106 164 Q102 166 96 165",
    skin: [142, 148], cheek: [126, 184], ink: [114, 144],
  },
  {
    cut: "M175 129 Q181 120 194 121 Q202 120 214 134 L220 135 L216 144 Q215 166 184 164 Q173 160 175 129",
    happy: "M177 149 Q189 130 209 141 Q214 140 216 136 Q213 145 208 146 Q192 136 177 149",
    closed: "M177 148 Q193 153 209 142 L217 139 Q212 147 209 147 Q191 158 177 148",
    skin: [163, 146], cheek: [196, 168], ink: [185, 129],
  },
] as const;

function paintLids(ctx: Context, image: ImageData, pixels: Uint8ClampedArray, lids: string[]) {
  if (!lids.some(Boolean)) return pixels;
  const color = ([x, y]: readonly [number, number]) => {
    const i = (y * ART_SIZE + x) * 4;
    return `rgb(${pixels[i]},${pixels[i + 1]},${pixels[i + 2]})`;
  };
  image.data.set(pixels);
  ctx.putImageData(image, 0, 0);
  for (const [index, lid] of eyelids.entries()) {
    const mode = lids[index];
    if (!mode) continue;
    const [x, y] = lid.cheek;
    const skin = ctx.createRadialGradient(x, y, 0, x, y, 24);
    skin.addColorStop(0, color(lid.cheek));
    skin.addColorStop(1, color(lid.skin));
    ctx.fillStyle = skin;
    ctx.fill(new Path2D(lid.cut));
    ctx.fillStyle = color(lid.ink);
    ctx.fill(new Path2D(mode === "happy" ? lid.happy : lid.closed));
  }
  return ctx.getImageData(0, 0, ART_SIZE, ART_SIZE).data;
}

function centered(ctx: Context, image: HTMLImageElement, x: number, y: number, width: number, angle = 0) {
  const height = width * image.naturalHeight / image.naturalWidth;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.drawImage(image, -width / 2, -height / 2, width, height);
  ctx.restore();
}

function embellish(ctx: Context, { image, spec }: Loaded, shape: FaceSettings, pose: Pose) {
  switch (spec.accessoryId) {
    case "glasses": {
      const [left, right] = eyeAnchors(shape);
      if (!left || !right) return;
      const dx = right.x - left.x, dy = right.y - left.y;
      // Lens centers measured at 108/384 and 275/384 of the shared frame.
      const width = Math.hypot(dx, dy) * 384 / (275 - 108);
      centered(ctx, image, (left.x + right.x) / 2 + 14 * pose.angleX,
        (left.y + right.y) / 2 + 10 * pose.angleY + pose.hopY * ART_SIZE, width,
        Math.atan2(dy, dx) + pose.angleZ * HEAD_ROLL_MAX_RAD);
      break;
    }
    // Fit the existing accessories between the crown, ear tips and shoulders.
    case "halo_stars": centered(ctx, image, 150, 36, 240); break;
    case "beret": centered(ctx, image, 126, 59, 164, -0.1); break;
    case "headphones": ctx.drawImage(image, 14, 3, 272, 130); break;
  }
}

function sparkle(ctx: Context, settings: FaceSettings, pose: Pose) {
  if (!pose.eyeStarryWeight) return;
  for (const [index, eye] of eyeAnchors(settings).entries()) {
    const open = index ? pose.eyeOpenR : pose.eyeOpenL;
    ctx.save();
    ctx.translate(eye.x + pose.gazeX * 2.5, eye.y + pose.gazeY * 2);
    ctx.scale(settings.eyeWidth / 100, settings.eyeHeight / 100 * open);
    ctx.globalAlpha = pose.eyeStarryWeight * open;
    ctx.fillStyle = "#FFF6BA";
    ctx.strokeStyle = "#FFFFFF";
    const radius = 8 + pose.starPulse * 3;
    ctx.beginPath();
    for (let point = 0; point < 10; point++) {
      const angle = point * Math.PI / 5;
      const r = point % 2 ? radius / 2 : radius;
      ctx.lineTo(Math.sin(angle) * r, -Math.cos(angle) * r);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

// One shared CPU surface for this single illustration, scheduled by the same
// visibility, frame-delta and reduced-motion gates as the layered characters.
// Geometry is sampled at native resolution, not at display DPR. Color work
// runs only on edits, and an unedited resting frame bypasses rasterization.
export class OriginalPortraitRenderer {
  readonly backend = "canvas2d";
  readonly backingCanvas = document.createElement("canvas");
  private layers: Loaded[] = [];
  private loading?: Promise<void>;
  private layerCount = 0;
  private source?: Uint8ClampedArray;
  private frame?: { ctx: Context; image: ImageData };
  private palette?: { key: string; pixels: Uint8ClampedArray };
  private shape = new WeakMap<Rig, FaceSettings>();

  ensureLayerSet(_key: string, specs: readonly LiveAvatarLayerSpec[], resolve: (asset: string) => string) {
    if (this.loading) return this.loading;
    this.layerCount = specs.length;
    this.loading = Promise.all(specs.map(spec => new Promise<Loaded | null>(done => {
      const image = new Image();
      image.decoding = "async";
      image.onload = () => done({ spec, image });
      image.onerror = () => done(null);
      image.src = resolve(spec.asset);
    }))).then(loaded => {
      this.layers = loaded.filter(layer => layer !== null);
    });
    return this.loading;
  }

  getStats(_key: string): LiveAvatarRenderStats {
    return { backend: this.backend, totalTriangles: 0, loadedLayers: this.layers.length, totalLayers: this.layerCount };
  }

  resize(w: number, h: number) {
    this.backingCanvas.width = w;
    this.backingCanvas.height = h;
  }

  private picture(original: HTMLImageElement, rig: Rig, pose: Pose, controls: FaceSettings) {
    if (!this.frame || !this.source) {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = ART_SIZE;
      const ctx = canvas.getContext("2d");
      if (!ctx) return original;
      ctx.drawImage(original, 0, 0, ART_SIZE, ART_SIZE);
      this.source = ctx.getImageData(0, 0, ART_SIZE, ART_SIZE).data;
      this.frame = { ctx, image: ctx.createImageData(ART_SIZE, ART_SIZE) };
    }
    const lids = [pose.eyeSmileL ? "happy" : pose.eyeOpenL < 0.4 ? "closed" : "",
      pose.eyeSmileR ? "happy" : pose.eyeOpenR < 0.4 ? "closed" : ""];
    const key = [rig.appearance.hairTintHex, rig.appearance.irisTintHex, controls.blush, controls.cheekY, ...lids].join("|");
    const { ctx, image } = this.frame;
    if (key !== this.palette?.key) {
      const base = tintPortrait(this.source, rig, controls);
      this.palette = { key, pixels: paintLids(ctx, image, base, lids) };
    }
    const { pixels } = this.palette;
    if (!warpPortrait(pixels, image.data, controls, pose)) {
      if (pixels === this.source) return original;
      image.data.set(pixels);
    }
    ctx.putImageData(image, 0, 0);
    return ctx.canvas;
  }

  render(options: LiveAvatarRenderOptions) {
    const { rig, pose, viewport, hiddenLayerIds, soloLayerId } = options;
    const ctx = this.backingCanvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    const size = viewport?.width ?? this.backingCanvas.width;
    const controls = this.shape.get(rig) ?? faceSettings(rig);
    this.shape.set(rig, controls);
    ctx.fillStyle = rig.background;
    ctx.fillRect(0, 0, size, size);
    ctx.save();
    const scale = rig.appearance.scale ?? 1;
    const base = (1 - scale) / 2;
    ctx.translate(size * (base + pose.offsetX), size * (base + pose.offsetY));
    ctx.scale(size * scale / ART_SIZE, size * scale / ART_SIZE);
    for (const layer of this.layers) {
      const { spec, image } = layer;
      if (soloLayerId ? spec.id !== soloLayerId : hiddenLayerIds?.has(spec.id)) continue;
      if (spec.role === "face_base") {
        ctx.drawImage(this.picture(image, rig, pose, controls), 0, 0, ART_SIZE, ART_SIZE);
        sparkle(ctx, controls, pose);
      } else if (spec.accessoryId && rig.appearance.accessories.includes(spec.accessoryId)) {
        embellish(ctx, layer, controls, pose);
      }
    }
    ctx.restore();
  }
}
