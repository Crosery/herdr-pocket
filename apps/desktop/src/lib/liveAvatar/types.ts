import type {
  LiveAvatarAccessoryId,
  LiveAvatarBuiltinPresetId,
  LiveAvatarCustomLayoutV1,
  LiveAvatarExpressionId,
  LiveAvatarRigConfigV1,
} from "@herdr-pocket/protocol";
import type { CompanionMood } from "../assistantAvatarStore";

export type LiveAvatarTintGroup = "none" | "hair" | "iris";

export type LiveAvatarLayerRole =
  | "back_hair"
  | "ear_l"
  | "ear_r"
  | "body_collar"
  | "face_base"
  | "ribbon"
  | "cheek"
  | "eye_l_sclera"
  | "eye_r_sclera"
  | "eye_l_iris"
  | "eye_r_iris"
  | "eye_l_highlight"
  | "eye_r_highlight"
  | "eye_l_lashes"
  | "eye_r_lashes"
  | "eye_smile"
  | "eye_closed"
  | "eye_starry"
  | "mouth_closed"
  | "mouth_smile"
  | "mouth_open"
  | "mouth_o"
  | "front_hair"
  | "accessory";

export interface LiveAvatarLayerSpec {
  id: string;
  label: string;
  role: LiveAvatarLayerRole;
  /** Relative asset path under `public/assets/` (or data/object URL for custom uploads). */
  asset: string;
  /** Normalized bounding box [x, y, w, h] in 0..1 square canvas space. */
  rect: [number, number, number, number];
  /** Render order z-index (ascending). */
  z: number;
  /** 2.5D depth factor (-0.6 back .. +0.55 front) for cylindrical head-turn parallax. */
  depth: number;
  /** Optional rotation/bend pivot [px, py] in 0..1 canvas space. */
  pivot?: [number, number];
  /** Mesh grid density [cols, rows]. */
  grid: [number, number];
  tintGroup: LiveAvatarTintGroup;
  eyeSide?: "L" | "R";
  stencilWrite?: number;
  stencilTest?: number;
  castsFaceShadow?: boolean;
  overBangsGhostAlpha?: number;
  accessoryId?: LiveAvatarAccessoryId;
}

export interface LiveAvatarPresetManifest {
  id: LiveAvatarBuiltinPresetId;
  name: string;
  tagline: string;
  previewAsset: string;
  headPivot: [number, number];
  eyeCenters: { L: [number, number]; R: [number, number] };
  mouthCenter: [number, number];
  layers: LiveAvatarLayerSpec[];
}

export interface LiveAvatarManualOverrides {
  angleX?: number; // -1..1
  angleY?: number; // -1..1
  angleZ?: number; // -1..1
  gazeX?: number;  // -1..1
  gazeY?: number;  // -1..1
  mouthOpen?: number; // 0..1
}

export interface LiveAvatarColorSwatch {
  id: string;
  label: string;
  hex: string | null;
  preview: string;
}

export const LIVE_AVATAR_HAIR_SWATCHES: readonly LiveAvatarColorSwatch[] = [
  { id: "original", label: "原画", hex: null, preview: "linear-gradient(135deg, #fff5f8 0%, #e5def8 100%)" },
  { id: "cream", label: "奶油白", hex: "#F7EFE6", preview: "#F7EFE6" },
  { id: "silver", label: "月银", hex: "#DCE4F2", preview: "#DCE4F2" },
  { id: "sakura", label: "樱花粉", hex: "#F4B8CC", preview: "#F4B8CC" },
  { id: "lavender", label: "柔雾紫", hex: "#C8B3EE", preview: "#C8B3EE" },
  { id: "iceblue", label: "晴空蓝", hex: "#9ECBF5", preview: "#9ECBF5" },
  { id: "mint", label: "薄荷青", hex: "#9EDDC9", preview: "#9EDDC9" },
  { id: "honey", label: "蜂蜜金", hex: "#F2C97D", preview: "#F2C97D" },
  { id: "peach", label: "蜜桃橘", hex: "#F3A68A", preview: "#F3A68A" },
  { id: "cocoa", label: "可可棕", hex: "#8B6357", preview: "#8B6357" },
  { id: "berry", label: "莓果红", hex: "#C95E7C", preview: "#C95E7C" },
  { id: "obsidian", label: "曜石黑", hex: "#383440", preview: "#383440" },
] as const;

export const LIVE_AVATAR_IRIS_SWATCHES: readonly LiveAvatarColorSwatch[] = [
  { id: "original", label: "原画", hex: null, preview: "linear-gradient(135deg, #d7b8ff 0%, #98c8ff 100%)" },
  { id: "violet", label: "星云紫", hex: "#9A6CE8", preview: "#9A6CE8" },
  { id: "ice", label: "冰晶蓝", hex: "#4D9BF0", preview: "#4D9BF0" },
  { id: "amber", label: "琥珀金", hex: "#E59D3C", preview: "#E59D3C" },
  { id: "rose", label: "蔷薇粉", hex: "#E66F9D", preview: "#E66F9D" },
  { id: "emerald", label: "翡翠绿", hex: "#42B88C", preview: "#42B88C" },
  { id: "crimson", label: "绯红", hex: "#DC4F66", preview: "#DC4F66" },
  { id: "teal", label: "湖光青", hex: "#38A8BA", preview: "#38A8BA" },
  { id: "indigo", label: "夜空靛", hex: "#5A6AE0", preview: "#5A6AE0" },
  { id: "silver", label: "琉璃银", hex: "#9FA8BD", preview: "#9FA8BD" },
] as const;

export const LIVE_AVATAR_ACCESSORY_OPTIONS: readonly {
  id: LiveAvatarAccessoryId;
  label: string;
}[] = [
  { id: "glasses", label: "金丝圆镜" },
  { id: "halo_stars", label: "星光环" },
  { id: "beret", label: "贝雷帽" },
  { id: "headphones", label: "头戴耳机" },
] as const;

export const LIVE_AVATAR_EXPRESSION_OPTIONS: readonly {
  id: LiveAvatarExpressionId;
  label: string;
}[] = [
  { id: "idle", label: "自然微笑" },
  { id: "happy", label: "开心" },
  { id: "wink", label: "眨眼" },
  { id: "starry", label: "星星眼" },
  { id: "focused", label: "专注" },
] as const;

export const LIVE_AVATAR_STAGE_MOOD_OPTIONS: readonly {
  id: CompanionMood;
  label: string;
}[] = [
  { id: "idle", label: "待机" },
  { id: "listening", label: "倾听" },
  { id: "thinking", label: "思考" },
  { id: "happy", label: "开心" },
  { id: "alert", label: "提醒" },
] as const;

export interface LiveAvatarCustomUploadLayers {
  sourceDataUrl: string;
  layout: LiveAvatarCustomLayoutV1;
  layers: LiveAvatarLayerSpec[];
  layerDataUrls: Record<string, string>;
}

export interface LiveAvatarRuntimeConfig {
  rig: LiveAvatarRigConfigV1;
  customLayers?: LiveAvatarCustomUploadLayers | null;
  hiddenLayerIds?: ReadonlySet<string>;
  soloLayerId?: string | null;
  showWireframe?: boolean;
}
