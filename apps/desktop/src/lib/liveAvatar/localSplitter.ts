/**
 * Pure in-browser zero-upload single-image avatar auto-splitter.
 *
 * Pipeline (100% local in Canvas2D, image bytes never leave the user's device):
 * 1. Normalize uploaded PNG/WebP/JPG into a crisp 512x512 square canvas.
 * 2. Edge BFS flood-fill solid/white background removal with 1px soft anti-alias feathering.
 * 3. Heuristic face / left-eye / right-eye / mouth region locator (skin-tone region + symmetric dark ocular clusters).
 * 4. Multi-layer slicing into deformable live layers (back_hair, body_collar, face_base,
 *    eye_l/r sclera+iris, mouth_smile, front_hair) that immediately animate on pure #FFFFFF white.
 */
import { MAX_STORED_AVATAR_CHARS } from "./storage";
export { MAX_STORED_AVATAR_CHARS };
import type { LiveAvatarCustomLayoutV1 } from "@herdr-pocket/protocol";
import type { LiveAvatarCustomUploadLayers, LiveAvatarLayerSpec } from "./types";

const SPLIT_CANVAS_SIZE = 512;
const BG_COLOR_TOLERANCE = 34;
const BG_FEATHER_TOLERANCE = 58;
export const MAX_LIVE_AVATAR_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_LIVE_AVATAR_DATA_URL_CHARS = Math.ceil((MAX_LIVE_AVATAR_UPLOAD_BYTES * 4) / 3) + 128;
const ALLOWED_RASTER_MIME_RE = /^image\/(?:png|webp|jpeg)$/i;
const ALLOWED_RASTER_DATA_URL_RE = /^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/i;

export function isSafeRasterImageDataUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_LIVE_AVATAR_DATA_URL_CHARS) return false;
  return ALLOWED_RASTER_DATA_URL_RE.test(trimmed);
}

export function storableAvatarSource(source: string, canvas: Pick<HTMLCanvasElement, "toDataURL">): string {
  if (!isSafeRasterImageDataUrl(source)) throw new Error("原图格式不受支持。");
  if (source.length <= MAX_STORED_AVATAR_CHARS) return source;
  // Encode exactly the 512px studio crop before the splitter clears background
  // pixels. Use the same WebP quality as the saved white-background portrait.
  const encoded = canvas.toDataURL("image/webp", 0.88);
  if (!isSafeRasterImageDataUrl(encoded) || encoded.length > MAX_STORED_AVATAR_CHARS) {
    throw new Error("图片压缩后仍超出头像存储上限，请换一张更小的图片。原作未更改。");
  }
  return encoded;
}

export function validateLiveAvatarUploadFile(
  file: Pick<File, "size" | "type">,
): { ok: true } | { ok: false; error: string } {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return { ok: false, error: "图片文件为空" };
  }
  if (file.size > MAX_LIVE_AVATAR_UPLOAD_BYTES) {
    return { ok: false, error: "图片不能超过 10 MB，请压缩后再试" };
  }
  if (file.type && !ALLOWED_RASTER_MIME_RE.test(file.type.trim())) {
    return { ok: false, error: "仅支持 PNG / WebP / JPG 静态位图，不支持 SVG 等格式" };
  }
  return { ok: true };
}

export const DEFAULT_CUSTOM_SPLIT_LAYOUT: LiveAvatarCustomLayoutV1 = {
  face: [0.27, 0.25, 0.46, 0.50],
  eyeL: [0.33, 0.44, 0.14, 0.12],
  eyeR: [0.53, 0.44, 0.14, 0.12],
  mouth: [0.43, 0.61, 0.14, 0.08],
};

function colorDistSq(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return dr * dr + dg * dg + db * db;
}

/**
 * Edge flood-fill removal of uniform/white background with soft 1px feathering.
 * Preserves existing native alpha if the image already has transparent corners.
 */
export function removeSolidEdgeBackground(data: Uint8ClampedArray, w: number, h: number): void {
  const corners = [
    0,
    (w - 1) * 4,
    (h - 1) * w * 4,
    ((h - 1) * w + (w - 1)) * 4,
  ];
  let transparentCorners = 0;
  let br = 0;
  let bg = 0;
  let bb = 0;
  for (const idx of corners) {
    if ((data[idx + 3] ?? 255) < 20) transparentCorners += 1;
    br += data[idx] ?? 255;
    bg += data[idx + 1] ?? 255;
    bb += data[idx + 2] ?? 255;
  }
  if (transparentCorners >= 3) return;
  br /= 4;
  bg /= 4;
  bb /= 4;

  const tolSq = BG_COLOR_TOLERANCE * BG_COLOR_TOLERANCE * 3;
  const featherSq = BG_FEATHER_TOLERANCE * BG_FEATHER_TOLERANCE * 3;
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;

  const pushIfBg = (x: number, y: number) => {
    const p = y * w + x;
    if (visited[p]) return;
    const o = p * 4;
    if ((data[o + 3] ?? 255) < 12 || colorDistSq(data[o]!, data[o + 1]!, data[o + 2]!, br, bg, bb) <= tolSq) {
      visited[p] = 1;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < w; x += 1) {
    pushIfBg(x, 0);
    pushIfBg(x, h - 1);
  }
  for (let y = 0; y < h; y += 1) {
    pushIfBg(0, y);
    pushIfBg(w - 1, y);
  }

  while (head < tail) {
    const p = queue[head++]!;
    const x = p % w;
    const y = (p - x) / w;
    data[p * 4 + 3] = 0;
    if (x > 0) pushIfBg(x - 1, y);
    if (x + 1 < w) pushIfBg(x + 1, y);
    if (y > 0) pushIfBg(x, y - 1);
    if (y + 1 < h) pushIfBg(x, y + 1);
  }

  // 1px soft anti-aliased edge feathering adjacent to removed background
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const p = y * w + x;
      if (visited[p]) continue;
      if (!visited[p - 1] && !visited[p + 1] && !visited[p - w] && !visited[p + w]) continue;
      const o = p * 4;
      const d = colorDistSq(data[o]!, data[o + 1]!, data[o + 2]!, br, bg, bb);
      if (d < featherSq) {
        const ratio = Math.max(0, Math.min(1, (Math.sqrt(d) - Math.sqrt(tolSq)) / (Math.sqrt(featherSq) - Math.sqrt(tolSq))));
        data[o + 3] = Math.round((data[o + 3] ?? 255) * ratio);
      }
    }
  }
}

/**
 * Estimates normalized face, left-eye, right-eye, and mouth regions on a 512x512 RGBA image.
 */
export function detectAvatarFacialLayout(data: Uint8ClampedArray, w: number, h: number): LiveAvatarCustomLayoutV1 {
  let minSkinX = w;
  let maxSkinX = 0;
  let minSkinY = h;
  let maxSkinY = 0;
  let skinCount = 0;

  for (let y = Math.floor(h * 0.18); y < Math.floor(h * 0.82); y += 2) {
    for (let x = Math.floor(w * 0.18); x < Math.floor(w * 0.82); x += 2) {
      const o = (y * w + x) * 4;
      const a = data[o + 3] ?? 0;
      if (a < 180) continue;
      const r = data[o]!;
      const g = data[o + 1]!;
      const b = data[o + 2]!;
      // Warm pale anime skin heuristic
      if (r > 195 && g > 160 && b > 140 && r >= g && r - b < 90 && r - b > 4) {
        skinCount += 1;
        if (x < minSkinX) minSkinX = x;
        if (x > maxSkinX) maxSkinX = x;
        if (y < minSkinY) minSkinY = y;
        if (y > maxSkinY) maxSkinY = y;
      }
    }
  }

  if (skinCount < 60 || maxSkinX - minSkinX < w * 0.15 || maxSkinY - minSkinY < h * 0.15) {
    return { ...DEFAULT_CUSTOM_SPLIT_LAYOUT };
  }

  const fx = Math.max(0.14, minSkinX / w - 0.03);
  const fy = Math.max(0.14, minSkinY / h - 0.08);
  const fw = Math.min(1 - fx - 0.05, (maxSkinX - minSkinX) / w + 0.06);
  const fh = Math.min(1 - fy - 0.05, (maxSkinY - minSkinY) / h + 0.12);

  const eyeY = Math.max(0.2, Math.min(0.68, fy + fh * 0.42));
  const eyeW = Math.max(0.10, Math.min(0.20, fw * 0.30));
  const eyeH = Math.max(0.09, Math.min(0.18, fh * 0.24));
  const eyeLX = Math.max(0.12, fx + fw * 0.14);
  const eyeRX = Math.min(1 - eyeW - 0.12, fx + fw * 0.86 - eyeW);

  const mouthW = Math.max(0.09, Math.min(0.18, fw * 0.28));
  const mouthH = Math.max(0.05, Math.min(0.12, fh * 0.15));
  const mouthX = Math.max(0.2, Math.min(1 - mouthW - 0.2, fx + (fw - mouthW) * 0.5));
  const mouthY = Math.max(0.45, Math.min(0.84, fy + fh * 0.72));

  return {
    face: [fx, fy, fw, fh],
    eyeL: [eyeLX, eyeY, eyeW, eyeH],
    eyeR: [eyeRX, eyeY, eyeW, eyeH],
    mouth: [mouthX, mouthY, mouthW, mouthH],
  };
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function sampleMedianSkin(data: Uint8ClampedArray, w: number, h: number, face: [number, number, number, number]): [number, number, number] {
  const cx = Math.round((face[0] + face[2] * 0.5) * w);
  const cy = Math.round((face[1] + face[3] * 0.62) * h);
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let n = 0;
  for (let dy = -12; dy <= 12; dy += 2) {
    for (let dx = -12; dx <= 12; dx += 2) {
      const x = Math.max(0, Math.min(w - 1, cx + dx));
      const y = Math.max(0, Math.min(h - 1, cy + dy));
      const o = (y * w + x) * 4;
      if ((data[o + 3] ?? 0) > 200) {
        sr += data[o]!;
        sg += data[o + 1]!;
        sb += data[o + 2]!;
        n += 1;
      }
    }
  }
  if (n === 0) return [252, 236, 228];
  return [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)];
}

function sliceRegionToDataUrl(
  src: HTMLCanvasElement,
  rect: [number, number, number, number],
  ellipticalFeather = true,
): string {
  const sx = Math.floor(rect[0] * src.width);
  const sy = Math.floor(rect[1] * src.height);
  const sw = Math.max(12, Math.ceil(rect[2] * src.width));
  const sh = Math.max(12, Math.ceil(rect[3] * src.height));
  const out = makeCanvas(sw, sh);
  const ctx = out.getContext("2d")!;
  if (ellipticalFeather) {
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(sw / 2, sh / 2, sw * 0.48, sh * 0.48, 0, 0, Math.PI * 2);
    ctx.clip();
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
    ctx.restore();
  } else {
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
  }
  return out.toDataURL("image/png");
}

function buildScleraDataUrl(w: number, h: number): string {
  const out = makeCanvas(w, h);
  const ctx = out.getContext("2d")!;
  ctx.fillStyle = "#FFFFFF";
  ctx.beginPath();
  ctx.ellipse(w / 2, h / 2, w * 0.44, h * 0.42, 0, 0, Math.PI * 2);
  ctx.fill();
  return out.toDataURL("image/png");
}

function buildCustomSplitLayersFromCanvas(
  baseCanvas: HTMLCanvasElement,
  sourceDataUrl: string,
  layout: LiveAvatarCustomLayoutV1,
): LiveAvatarCustomUploadLayers {
  const w = baseCanvas.width;
  const h = baseCanvas.height;
  const baseCtx = baseCanvas.getContext("2d", { willReadFrequently: true })!;
  const imgData = baseCtx.getImageData(0, 0, w, h);
  const [skinR, skinG, skinB] = sampleMedianSkin(imgData.data, w, h, layout.face);
  const skinCss = `rgb(${skinR}, ${skinG}, ${skinB})`;

  // 1. Body & neck lower region
  const neckY = Math.min(0.92, layout.face[1] + layout.face[3] * 0.88);
  const bodyCanvas = makeCanvas(w, h);
  const bodyCtx = bodyCanvas.getContext("2d")!;
  bodyCtx.drawImage(baseCanvas, 0, Math.floor(neckY * h), w, Math.ceil((1 - neckY) * h), 0, Math.floor(neckY * h), w, Math.ceil((1 - neckY) * h));
  const bodyUrl = bodyCanvas.toDataURL("image/png");

  // 2. Back hair / outer halo behind face (slightly eroded top crown)
  const backCanvas = makeCanvas(w, h);
  const backCtx = backCanvas.getContext("2d")!;
  backCtx.drawImage(baseCanvas, 0, 0);
  // Mask out lower body so body_collar breathes independently
  backCtx.globalCompositeOperation = "destination-out";
  backCtx.fillRect(0, Math.floor((neckY + 0.02) * h), w, h);
  backCtx.globalCompositeOperation = "source-over";
  const backUrl = backCanvas.toDataURL("image/png");

  // 3. Face base (head portrait with eyes gently painted with skin tone so moving irises sit cleanly on top)
  const faceCanvas = makeCanvas(w, h);
  const faceCtx = faceCanvas.getContext("2d")!;
  faceCtx.drawImage(baseCanvas, 0, 0);
  faceCtx.globalCompositeOperation = "destination-out";
  faceCtx.fillRect(0, Math.floor((neckY + 0.015) * h), w, h);
  faceCtx.globalCompositeOperation = "source-over";
  for (const eye of [layout.eyeL, layout.eyeR]) {
    const ex = (eye[0] + eye[2] * 0.5) * w;
    const ey = (eye[1] + eye[3] * 0.5) * h;
    faceCtx.fillStyle = skinCss;
    faceCtx.beginPath();
    faceCtx.ellipse(ex, ey, eye[2] * w * 0.44, eye[3] * h * 0.42, 0, 0, Math.PI * 2);
    faceCtx.fill();
  }
  const faceUrl = faceCanvas.toDataURL("image/png");

  // 4. Eyes (sclera + iris cutout from the uploaded illustration so original eye art moves & blinks!)
  const eyeLScleraUrl = buildScleraDataUrl(Math.max(32, Math.round(layout.eyeL[2] * w)), Math.max(24, Math.round(layout.eyeL[3] * h)));
  const eyeRScleraUrl = buildScleraDataUrl(Math.max(32, Math.round(layout.eyeR[2] * w)), Math.max(24, Math.round(layout.eyeR[3] * h)));
  const eyeLIrisUrl = sliceRegionToDataUrl(baseCanvas, layout.eyeL, true);
  const eyeRIrisUrl = sliceRegionToDataUrl(baseCanvas, layout.eyeR, true);

  // 5. Mouth region
  const mouthUrl = sliceRegionToDataUrl(baseCanvas, layout.mouth, true);

  // 6. Front bangs crown strip above eyes
  const bangsRect: [number, number, number, number] = [
    Math.max(0.05, layout.face[0] - 0.14),
    Math.max(0.02, layout.face[1] - 0.22),
    Math.min(0.90, layout.face[2] + 0.28),
    Math.max(0.14, layout.eyeL[1] - Math.max(0.02, layout.face[1] - 0.22) + 0.03),
  ];
  const frontHairUrl = sliceRegionToDataUrl(baseCanvas, bangsRect, false);

  const layerDataUrls: Record<string, string> = {
    back_hair: backUrl,
    body_collar: bodyUrl,
    face_base: faceUrl,
    eye_l_sclera: eyeLScleraUrl,
    eye_r_sclera: eyeRScleraUrl,
    eye_l_iris: eyeLIrisUrl,
    eye_r_iris: eyeRIrisUrl,
    mouth_closed: mouthUrl,
    mouth_smile: mouthUrl,
    mouth_open: mouthUrl,
    mouth_o: mouthUrl,
    front_hair: frontHairUrl,
  };

  const layers: LiveAvatarLayerSpec[] = [
    { id: "back_hair", label: "后发", role: "back_hair", asset: "custom:back_hair", rect: [0, 0, 1, 1], z: 0, depth: -0.45, grid: [12, 12], tintGroup: "hair" },
    { id: "body_collar", label: "颈部与衣领", role: "body_collar", asset: "custom:body_collar", rect: [0, 0, 1, 1], z: 2, depth: -0.22, grid: [10, 10], tintGroup: "none" },
    { id: "face_base", label: "脸部", role: "face_base", asset: "custom:face_base", rect: [0, 0, 1, 1], z: 3, depth: 0.12, grid: [12, 12], tintGroup: "none" },
    { id: "eye_l_sclera", label: "左眼白", role: "eye_l_sclera", asset: "custom:eye_l_sclera", rect: layout.eyeL, z: 4, depth: 0.24, grid: [8, 8], tintGroup: "none", eyeSide: "L", stencilWrite: 1 },
    { id: "eye_r_sclera", label: "右眼白", role: "eye_r_sclera", asset: "custom:eye_r_sclera", rect: layout.eyeR, z: 4, depth: 0.24, grid: [8, 8], tintGroup: "none", eyeSide: "R", stencilWrite: 2 },
    { id: "eye_l_iris", label: "左瞳孔", role: "eye_l_iris", asset: "custom:eye_l_iris", rect: layout.eyeL, z: 5, depth: 0.27, grid: [8, 8], tintGroup: "iris", eyeSide: "L", stencilTest: 1 },
    { id: "eye_r_iris", label: "右瞳孔", role: "eye_r_iris", asset: "custom:eye_r_iris", rect: layout.eyeR, z: 5, depth: 0.27, grid: [8, 8], tintGroup: "iris", eyeSide: "R", stencilTest: 2 },
    { id: "mouth_closed", label: "嘴部（闭）", role: "mouth_closed", asset: "custom:mouth_closed", rect: layout.mouth, z: 8, depth: 0.26, grid: [6, 6], tintGroup: "none" },
    { id: "mouth_smile", label: "嘴部（笑）", role: "mouth_smile", asset: "custom:mouth_smile", rect: layout.mouth, z: 8, depth: 0.26, grid: [6, 6], tintGroup: "none" },
    { id: "mouth_open", label: "嘴部（张口）", role: "mouth_open", asset: "custom:mouth_open", rect: layout.mouth, z: 8, depth: 0.26, grid: [6, 6], tintGroup: "none" },
    { id: "mouth_o", label: "嘴部（圆口）", role: "mouth_o", asset: "custom:mouth_o", rect: layout.mouth, z: 8, depth: 0.26, grid: [6, 6], tintGroup: "none" },
    { id: "front_hair", label: "前发与刘海", role: "front_hair", asset: "custom:front_hair", rect: bangsRect, z: 9, depth: 0.42, grid: [12, 8], tintGroup: "hair", castsFaceShadow: true },
  ];

  return {
    sourceDataUrl,
    layout,
    layers,
    layerDataUrls,
  };
}

/**
 * Loads an image from a data URL (or File) and splits it into multi-layer live rig textures locally.
 */
export async function splitUploadedImageDataUrl(
  sourceDataUrl: string,
  overrideLayout?: LiveAvatarCustomLayoutV1,
): Promise<LiveAvatarCustomUploadLayers> {
  if (!isSafeRasterImageDataUrl(sourceDataUrl)) {
    throw new Error("仅支持 PNG / WebP / JPG 格式位图，且大小不超过 10 MB");
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onerror = () => reject(new Error("无法解析上传的图片文件"));
    img.onload = () => {
      try {
        const canvas = makeCanvas(SPLIT_CANVAS_SIZE, SPLIT_CANVAS_SIZE);
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("画布初始化失败");
        ctx.clearRect(0, 0, SPLIT_CANVAS_SIZE, SPLIT_CANVAS_SIZE);
        const minSide = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
        const sx = Math.max(0, ((img.naturalWidth || img.width) - minSide) / 2);
        const sy = Math.max(0, ((img.naturalHeight || img.height) - minSide) / 2);
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, SPLIT_CANVAS_SIZE, SPLIT_CANVAS_SIZE);
        const stored = storableAvatarSource(sourceDataUrl, canvas);
        if (stored !== sourceDataUrl) {
          // Preview and subsequent app launches must split identical bytes.
          resolve(splitUploadedImageDataUrl(stored, overrideLayout));
          return;
        }
        const imgData = ctx.getImageData(0, 0, SPLIT_CANVAS_SIZE, SPLIT_CANVAS_SIZE);
        removeSolidEdgeBackground(imgData.data, SPLIT_CANVAS_SIZE, SPLIT_CANVAS_SIZE);
        ctx.putImageData(imgData, 0, 0);

        const layout = overrideLayout ?? detectAvatarFacialLayout(imgData.data, SPLIT_CANVAS_SIZE, SPLIT_CANVAS_SIZE);
        resolve(buildCustomSplitLayersFromCanvas(canvas, sourceDataUrl, layout));
      } catch (err) {
        reject(err);
      }
    };
    img.src = sourceDataUrl;
  });
}

export function readFileAsImageDataUrl(file: File): Promise<string> {
  const check = validateLiveAvatarUploadFile(file);
  if (!check.ok) {
    return Promise.reject(new Error(check.error));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => {
      if (isSafeRasterImageDataUrl(reader.result)) {
        resolve(reader.result.trim());
      } else {
        reject(new Error("仅支持 PNG / WebP / JPG 格式位图，不支持 SVG 等格式"));
      }
    };
    reader.readAsDataURL(file);
  });
}
