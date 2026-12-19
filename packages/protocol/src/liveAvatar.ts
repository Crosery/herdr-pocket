/**
 * Shared wire contract & strict validator for the experimental 2.5D dynamic
 * pure-white-background avatar studio (`liveAvatarDiyEnabled` + `LiveAvatarRigConfigV1`).
 */

export const LIVE_AVATAR_BUILTIN_PRESET_IDS = [
  "cloud-lamb",
  "snow-fox",
  "star-cat",
] as const;

export type LiveAvatarBuiltinPresetId = (typeof LIVE_AVATAR_BUILTIN_PRESET_IDS)[number];

export const LIVE_AVATAR_PRESET_IDS = [
  ...LIVE_AVATAR_BUILTIN_PRESET_IDS,
  "custom-upload",
] as const;

export type LiveAvatarPresetId = (typeof LIVE_AVATAR_PRESET_IDS)[number];

export const LIVE_AVATAR_ACCESSORY_IDS = [
  "glasses",
  "halo_stars",
  "beret",
  "headphones",
] as const;

export type LiveAvatarAccessoryId = (typeof LIVE_AVATAR_ACCESSORY_IDS)[number];

export const LIVE_AVATAR_EXPRESSIONS = [
  "idle",
  "happy",
  "wink",
  "starry",
  "focused",
] as const;

export type LiveAvatarExpressionId = (typeof LIVE_AVATAR_EXPRESSIONS)[number];

export const LIVE_AVATAR_BACKGROUND_HEX = "#FFFFFF" as const;
export const LIVE_AVATAR_ID_PREFIX = "live-rig:" as const;
export const LIVE_AVATAR_MAX_ID_LEN = 64;
export const LIVE_AVATAR_PHYSICS_MIN = 0;
export const LIVE_AVATAR_PHYSICS_MAX = 1.5;
export const LIVE_AVATAR_PHYSICS_DEFAULT = 1.0;
export const LIVE_AVATAR_SCALE_MIN = 0.8;
export const LIVE_AVATAR_SCALE_MAX = 1.25;
export const LIVE_AVATAR_SCALE_DEFAULT = 1.0;
export const LIVE_AVATAR_OFFSET_MIN = -0.15;
export const LIVE_AVATAR_OFFSET_MAX = 0.15;
export const LIVE_AVATAR_OFFSET_DEFAULT = 0;
export const LIVE_AVATAR_MAX_ACCESSORIES = 4;

const LIVE_AVATAR_ID_RE = /^live-rig:[a-z0-9][a-z0-9_-]{0,54}$/i;
const LIVE_AVATAR_HEX_RE = /^#[0-9a-f]{6}$/i;
const VALID_PRESET_SET = new Set<string>(LIVE_AVATAR_PRESET_IDS);
const VALID_ACCESSORY_SET = new Set<string>(LIVE_AVATAR_ACCESSORY_IDS);
const VALID_EXPRESSION_SET = new Set<string>(LIVE_AVATAR_EXPRESSIONS);

export type NormalizedRect4 = [number, number, number, number];

export interface LiveAvatarCustomLayoutV1 {
  face: NormalizedRect4;
  eyeL: NormalizedRect4;
  eyeR: NormalizedRect4;
  mouth: NormalizedRect4;
}

export interface LiveAvatarRigAppearanceV1 {
  hairTintHex: string | null;
  irisTintHex: string | null;
  accessories: LiveAvatarAccessoryId[];
  defaultExpression: LiveAvatarExpressionId;
  scale?: number;
  offsetX?: number;
  offsetY?: number;
}

export interface LiveAvatarRigMotionV1 {
  pointerFollow: boolean;
  autoBlink: boolean;
  autoBreath: boolean;
  physicsStrength: number;
}

export interface LiveAvatarRigConfigV1 {
  version: 1;
  id: string;
  presetId: LiveAvatarPresetId;
  background: typeof LIVE_AVATAR_BACKGROUND_HEX;
  appearance: LiveAvatarRigAppearanceV1;
  motion: LiveAvatarRigMotionV1;
  customLayout?: LiveAvatarCustomLayoutV1;
  updatedAt: number;
}

export function isLiveAvatarId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length <= LIVE_AVATAR_MAX_ID_LEN && LIVE_AVATAR_ID_RE.test(raw);
}

export function normalizeLiveAvatarId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > LIVE_AVATAR_MAX_ID_LEN || !LIVE_AVATAR_ID_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Validates an optional hex color string.
 * - `null` or `""` -> `null` (keep original artwork tint)
 * - `#RRGGBB` -> uppercase `#RRGGBB`
 * - any malformed/non-string value (XSS, CSS injection, etc.) -> `undefined` (rejected)
 */
export function normalizeLiveAvatarHexColor(raw: unknown): string | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!LIVE_AVATAR_HEX_RE.test(trimmed)) return undefined;
  return trimmed.toUpperCase();
}

function parseNormalizedRect4(raw: unknown, label: string): { ok: true; value: NormalizedRect4 } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length !== 4) {
    return { ok: false, error: `${label} must be a 4-element [x, y, w, h] array` };
  }
  const nums: number[] = [];
  for (const v of raw) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return { ok: false, error: `${label} coordinates must be finite numbers` };
    }
    nums.push(v);
  }
  const [x, y, w, h] = nums as [number, number, number, number];
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.0001 || y + h > 1.0001) {
    return { ok: false, error: `${label} must stay within [0, 1] bounds` };
  }
  return {
    ok: true,
    value: [
      Math.max(0, Math.min(1, x)),
      Math.max(0, Math.min(1, y)),
      Math.max(0.01, Math.min(1 - Math.max(0, x), w)),
      Math.max(0.01, Math.min(1 - Math.max(0, y), h)),
    ],
  };
}

function clampFinite(raw: unknown, min: number, max: number): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  return Math.max(min, Math.min(max, raw));
}

export function parseLiveAvatarRigConfig(
  raw: unknown,
): { ok: true; value: LiveAvatarRigConfigV1 } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "liveAvatarRig must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return { ok: false, error: "liveAvatarRig.version must be 1" };
  }
  const id = normalizeLiveAvatarId(obj.id);
  if (!id) {
    return { ok: false, error: "liveAvatarRig.id must match live-rig:<slug>" };
  }
  if (typeof obj.presetId !== "string" || !VALID_PRESET_SET.has(obj.presetId)) {
    return { ok: false, error: "liveAvatarRig.presetId is invalid" };
  }
  const presetId = obj.presetId as LiveAvatarPresetId;
  if (typeof obj.background !== "string" || obj.background.trim().toUpperCase() !== LIVE_AVATAR_BACKGROUND_HEX) {
    return { ok: false, error: "liveAvatarRig.background must be #FFFFFF" };
  }

  if (!obj.appearance || typeof obj.appearance !== "object" || Array.isArray(obj.appearance)) {
    return { ok: false, error: "liveAvatarRig.appearance must be an object" };
  }
  const app = obj.appearance as Record<string, unknown>;
  const hairTintHex = normalizeLiveAvatarHexColor(app.hairTintHex);
  if (hairTintHex === undefined) {
    return { ok: false, error: "liveAvatarRig.appearance.hairTintHex must be #RRGGBB or null" };
  }
  const irisTintHex = normalizeLiveAvatarHexColor(app.irisTintHex);
  if (irisTintHex === undefined) {
    return { ok: false, error: "liveAvatarRig.appearance.irisTintHex must be #RRGGBB or null" };
  }
  if (!Array.isArray(app.accessories)) {
    return { ok: false, error: "liveAvatarRig.appearance.accessories must be an array" };
  }
  const accessories: LiveAvatarAccessoryId[] = [];
  const seenAcc = new Set<string>();
  for (const item of app.accessories) {
    if (typeof item !== "string" || !VALID_ACCESSORY_SET.has(item)) {
      return { ok: false, error: `unsupported accessory: ${String(item)}` };
    }
    if (!seenAcc.has(item) && accessories.length < LIVE_AVATAR_MAX_ACCESSORIES) {
      seenAcc.add(item);
      accessories.push(item as LiveAvatarAccessoryId);
    }
  }
  if (typeof app.defaultExpression !== "string" || !VALID_EXPRESSION_SET.has(app.defaultExpression)) {
    return { ok: false, error: "liveAvatarRig.appearance.defaultExpression is invalid" };
  }
  const defaultExpression = app.defaultExpression as LiveAvatarExpressionId;

  let scale: number | undefined;
  if (app.scale !== undefined) {
    scale = clampFinite(app.scale, LIVE_AVATAR_SCALE_MIN, LIVE_AVATAR_SCALE_MAX);
    if (scale === undefined) return { ok: false, error: "liveAvatarRig.appearance.scale must be a finite number" };
  }
  let offsetX: number | undefined;
  if (app.offsetX !== undefined) {
    offsetX = clampFinite(app.offsetX, LIVE_AVATAR_OFFSET_MIN, LIVE_AVATAR_OFFSET_MAX);
    if (offsetX === undefined) return { ok: false, error: "liveAvatarRig.appearance.offsetX must be a finite number" };
  }
  let offsetY: number | undefined;
  if (app.offsetY !== undefined) {
    offsetY = clampFinite(app.offsetY, LIVE_AVATAR_OFFSET_MIN, LIVE_AVATAR_OFFSET_MAX);
    if (offsetY === undefined) return { ok: false, error: "liveAvatarRig.appearance.offsetY must be a finite number" };
  }

  if (!obj.motion || typeof obj.motion !== "object" || Array.isArray(obj.motion)) {
    return { ok: false, error: "liveAvatarRig.motion must be an object" };
  }
  const mot = obj.motion as Record<string, unknown>;
  if (
    typeof mot.pointerFollow !== "boolean" ||
    typeof mot.autoBlink !== "boolean" ||
    typeof mot.autoBreath !== "boolean"
  ) {
    return { ok: false, error: "liveAvatarRig.motion booleans are invalid" };
  }
  const physicsStrength = clampFinite(mot.physicsStrength, LIVE_AVATAR_PHYSICS_MIN, LIVE_AVATAR_PHYSICS_MAX);
  if (physicsStrength === undefined) {
    return { ok: false, error: "liveAvatarRig.motion.physicsStrength must be a finite number" };
  }

  let customLayout: LiveAvatarCustomLayoutV1 | undefined;
  if (obj.customLayout !== undefined) {
    if (!obj.customLayout || typeof obj.customLayout !== "object" || Array.isArray(obj.customLayout)) {
      return { ok: false, error: "liveAvatarRig.customLayout must be an object" };
    }
    const cl = obj.customLayout as Record<string, unknown>;
    const face = parseNormalizedRect4(cl.face, "customLayout.face");
    if (!face.ok) return face;
    const eyeL = parseNormalizedRect4(cl.eyeL, "customLayout.eyeL");
    if (!eyeL.ok) return eyeL;
    const eyeR = parseNormalizedRect4(cl.eyeR, "customLayout.eyeR");
    if (!eyeR.ok) return eyeR;
    const mouth = parseNormalizedRect4(cl.mouth, "customLayout.mouth");
    if (!mouth.ok) return mouth;
    customLayout = {
      face: face.value,
      eyeL: eyeL.value,
      eyeR: eyeR.value,
      mouth: mouth.value,
    };
  }

  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isSafeInteger(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt
      : Date.now();

  return {
    ok: true,
    value: {
      version: 1,
      id,
      presetId,
      background: LIVE_AVATAR_BACKGROUND_HEX,
      appearance: {
        hairTintHex,
        irisTintHex,
        accessories,
        defaultExpression,
        ...(scale !== undefined ? { scale } : {}),
        ...(offsetX !== undefined ? { offsetX } : {}),
        ...(offsetY !== undefined ? { offsetY } : {}),
      },
      motion: {
        pointerFollow: mot.pointerFollow,
        autoBlink: mot.autoBlink,
        autoBreath: mot.autoBreath,
        physicsStrength,
      },
      ...(customLayout ? { customLayout } : {}),
      updatedAt,
    },
  };
}

/**
 * Normalizes a `liveAvatarRig` value for storage/sync:
 * - `null` -> `null` (explicit clear)
 * - valid object -> sanitized `LiveAvatarRigConfigV1`
 * - invalid / malformed -> `undefined`
 */
export function normalizeLiveAvatarRigConfig(raw: unknown): LiveAvatarRigConfigV1 | null | undefined {
  if (raw === null) return null;
  const parsed = parseLiveAvatarRigConfig(raw);
  return parsed.ok ? parsed.value : undefined;
}

export function createDefaultLiveAvatarRig(
  presetId: LiveAvatarBuiltinPresetId = "cloud-lamb",
  slug?: string,
): LiveAvatarRigConfigV1 {
  const safeSlug =
    slug && /^[a-z0-9][a-z0-9_-]{0,54}$/i.test(slug) ? slug : presetId;
  return {
    version: 1,
    id: `${LIVE_AVATAR_ID_PREFIX}${safeSlug}`,
    presetId,
    background: LIVE_AVATAR_BACKGROUND_HEX,
    appearance: {
      hairTintHex: null,
      irisTintHex: null,
      accessories: [],
      defaultExpression: "idle",
      scale: LIVE_AVATAR_SCALE_DEFAULT,
      offsetX: LIVE_AVATAR_OFFSET_DEFAULT,
      offsetY: LIVE_AVATAR_OFFSET_DEFAULT,
    },
    motion: {
      pointerFollow: true,
      autoBlink: true,
      autoBreath: true,
      physicsStrength: LIVE_AVATAR_PHYSICS_DEFAULT,
    },
    updatedAt: Date.now(),
  };
}
