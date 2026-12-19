/**
 * Mobile multi-layer 2.5D dynamic avatar manifests & static Expo asset registry.
 * Shares exact normalized layer rects, pivots, and depths with Desktop & HarmonyOS.
 */
import type { ImageSourcePropType } from "react-native";
import type { LiveAvatarAccessoryId, LiveAvatarBuiltinPresetId } from "@herdr-pocket/protocol";

export interface MobileLiveAvatarLayerSpec {
  id: string;
  label: string;
  role: string;
  asset: string;
  rect: [number, number, number, number];
  z: number;
  depth: number;
  pivot?: [number, number];
  grid?: [number, number];
  tintGroup: "none" | "hair" | "iris";
  eyeSide?: "L" | "R";
  stencilWrite?: number;
  stencilTest?: number;
  castsFaceShadow?: boolean;
  overBangsGhostAlpha?: number;
  accessoryId?: LiveAvatarAccessoryId;
}

export interface MobileLiveAvatarPresetManifest {
  id: LiveAvatarBuiltinPresetId;
  name: string;
  tagline: string;
  previewAsset: string;
  headPivot: [number, number];
  eyeCenters: { L: [number, number]; R: [number, number] };
  mouthCenter: [number, number];
  layers: MobileLiveAvatarLayerSpec[];
}

export const MOBILE_LIVE_AVATAR_ASSETS: Readonly<Record<string, ImageSourcePropType>> = {
  "live-rigs/accessories/beret.webp": require("../../assets/live-rigs/accessories/beret.webp"),
  "live-rigs/accessories/glasses.webp": require("../../assets/live-rigs/accessories/glasses.webp"),
  "live-rigs/accessories/halo_stars.webp": require("../../assets/live-rigs/accessories/halo_stars.webp"),
  "live-rigs/accessories/headphones.webp": require("../../assets/live-rigs/accessories/headphones.webp"),
  "live-rigs/cloud-lamb/back_hair.webp": require("../../assets/live-rigs/cloud-lamb/back_hair.webp"),
  "live-rigs/cloud-lamb/body_collar.webp": require("../../assets/live-rigs/cloud-lamb/body_collar.webp"),
  "live-rigs/cloud-lamb/ear_l.webp": require("../../assets/live-rigs/cloud-lamb/ear_l.webp"),
  "live-rigs/cloud-lamb/ear_r.webp": require("../../assets/live-rigs/cloud-lamb/ear_r.webp"),
  "live-rigs/cloud-lamb/eye_closed.webp": require("../../assets/live-rigs/cloud-lamb/eye_closed.webp"),
  "live-rigs/cloud-lamb/eye_l_highlight.webp": require("../../assets/live-rigs/cloud-lamb/eye_l_highlight.webp"),
  "live-rigs/cloud-lamb/eye_l_iris.webp": require("../../assets/live-rigs/cloud-lamb/eye_l_iris.webp"),
  "live-rigs/cloud-lamb/eye_l_lashes.webp": require("../../assets/live-rigs/cloud-lamb/eye_l_lashes.webp"),
  "live-rigs/cloud-lamb/eye_l_sclera.webp": require("../../assets/live-rigs/cloud-lamb/eye_l_sclera.webp"),
  "live-rigs/cloud-lamb/eye_r_highlight.webp": require("../../assets/live-rigs/cloud-lamb/eye_r_highlight.webp"),
  "live-rigs/cloud-lamb/eye_r_iris.webp": require("../../assets/live-rigs/cloud-lamb/eye_r_iris.webp"),
  "live-rigs/cloud-lamb/eye_r_lashes.webp": require("../../assets/live-rigs/cloud-lamb/eye_r_lashes.webp"),
  "live-rigs/cloud-lamb/eye_r_sclera.webp": require("../../assets/live-rigs/cloud-lamb/eye_r_sclera.webp"),
  "live-rigs/cloud-lamb/eye_smile.webp": require("../../assets/live-rigs/cloud-lamb/eye_smile.webp"),
  "live-rigs/cloud-lamb/eye_starry.webp": require("../../assets/live-rigs/cloud-lamb/eye_starry.webp"),
  "live-rigs/cloud-lamb/face_base.webp": require("../../assets/live-rigs/cloud-lamb/face_base.webp"),
  "live-rigs/cloud-lamb/front_hair.webp": require("../../assets/live-rigs/cloud-lamb/front_hair.webp"),
  "live-rigs/cloud-lamb/mouth_closed.webp": require("../../assets/live-rigs/cloud-lamb/mouth_closed.webp"),
  "live-rigs/cloud-lamb/mouth_o.webp": require("../../assets/live-rigs/cloud-lamb/mouth_o.webp"),
  "live-rigs/cloud-lamb/mouth_open.webp": require("../../assets/live-rigs/cloud-lamb/mouth_open.webp"),
  "live-rigs/cloud-lamb/preview.webp": require("../../assets/live-rigs/cloud-lamb/preview.webp"),
  "live-rigs/snow-fox/back_hair.webp": require("../../assets/live-rigs/snow-fox/back_hair.webp"),
  "live-rigs/snow-fox/body_collar.webp": require("../../assets/live-rigs/snow-fox/body_collar.webp"),
  "live-rigs/snow-fox/ear_l.webp": require("../../assets/live-rigs/snow-fox/ear_l.webp"),
  "live-rigs/snow-fox/ear_r.webp": require("../../assets/live-rigs/snow-fox/ear_r.webp"),
  "live-rigs/snow-fox/eye_closed.webp": require("../../assets/live-rigs/snow-fox/eye_closed.webp"),
  "live-rigs/snow-fox/eye_l_highlight.webp": require("../../assets/live-rigs/snow-fox/eye_l_highlight.webp"),
  "live-rigs/snow-fox/eye_l_iris.webp": require("../../assets/live-rigs/snow-fox/eye_l_iris.webp"),
  "live-rigs/snow-fox/eye_l_lashes.webp": require("../../assets/live-rigs/snow-fox/eye_l_lashes.webp"),
  "live-rigs/snow-fox/eye_l_sclera.webp": require("../../assets/live-rigs/snow-fox/eye_l_sclera.webp"),
  "live-rigs/snow-fox/eye_r_highlight.webp": require("../../assets/live-rigs/snow-fox/eye_r_highlight.webp"),
  "live-rigs/snow-fox/eye_r_iris.webp": require("../../assets/live-rigs/snow-fox/eye_r_iris.webp"),
  "live-rigs/snow-fox/eye_r_lashes.webp": require("../../assets/live-rigs/snow-fox/eye_r_lashes.webp"),
  "live-rigs/snow-fox/eye_r_sclera.webp": require("../../assets/live-rigs/snow-fox/eye_r_sclera.webp"),
  "live-rigs/snow-fox/eye_smile.webp": require("../../assets/live-rigs/snow-fox/eye_smile.webp"),
  "live-rigs/snow-fox/eye_starry.webp": require("../../assets/live-rigs/snow-fox/eye_starry.webp"),
  "live-rigs/snow-fox/face_base.webp": require("../../assets/live-rigs/snow-fox/face_base.webp"),
  "live-rigs/snow-fox/front_hair.webp": require("../../assets/live-rigs/snow-fox/front_hair.webp"),
  "live-rigs/snow-fox/mouth_closed.webp": require("../../assets/live-rigs/snow-fox/mouth_closed.webp"),
  "live-rigs/snow-fox/mouth_o.webp": require("../../assets/live-rigs/snow-fox/mouth_o.webp"),
  "live-rigs/snow-fox/mouth_open.webp": require("../../assets/live-rigs/snow-fox/mouth_open.webp"),
  "live-rigs/snow-fox/preview.webp": require("../../assets/live-rigs/snow-fox/preview.webp"),
  "live-rigs/star-cat/back_hair.webp": require("../../assets/live-rigs/star-cat/back_hair.webp"),
  "live-rigs/star-cat/body_collar.webp": require("../../assets/live-rigs/star-cat/body_collar.webp"),
  "live-rigs/star-cat/ear_l.webp": require("../../assets/live-rigs/star-cat/ear_l.webp"),
  "live-rigs/star-cat/ear_r.webp": require("../../assets/live-rigs/star-cat/ear_r.webp"),
  "live-rigs/star-cat/eye_closed.webp": require("../../assets/live-rigs/star-cat/eye_closed.webp"),
  "live-rigs/star-cat/eye_l_highlight.webp": require("../../assets/live-rigs/star-cat/eye_l_highlight.webp"),
  "live-rigs/star-cat/eye_l_iris.webp": require("../../assets/live-rigs/star-cat/eye_l_iris.webp"),
  "live-rigs/star-cat/eye_l_lashes.webp": require("../../assets/live-rigs/star-cat/eye_l_lashes.webp"),
  "live-rigs/star-cat/eye_l_sclera.webp": require("../../assets/live-rigs/star-cat/eye_l_sclera.webp"),
  "live-rigs/star-cat/eye_r_highlight.webp": require("../../assets/live-rigs/star-cat/eye_r_highlight.webp"),
  "live-rigs/star-cat/eye_r_iris.webp": require("../../assets/live-rigs/star-cat/eye_r_iris.webp"),
  "live-rigs/star-cat/eye_r_lashes.webp": require("../../assets/live-rigs/star-cat/eye_r_lashes.webp"),
  "live-rigs/star-cat/eye_r_sclera.webp": require("../../assets/live-rigs/star-cat/eye_r_sclera.webp"),
  "live-rigs/star-cat/eye_smile.webp": require("../../assets/live-rigs/star-cat/eye_smile.webp"),
  "live-rigs/star-cat/eye_starry.webp": require("../../assets/live-rigs/star-cat/eye_starry.webp"),
  "live-rigs/star-cat/face_base.webp": require("../../assets/live-rigs/star-cat/face_base.webp"),
  "live-rigs/star-cat/front_hair.webp": require("../../assets/live-rigs/star-cat/front_hair.webp"),
  "live-rigs/star-cat/mouth_closed.webp": require("../../assets/live-rigs/star-cat/mouth_closed.webp"),
  "live-rigs/star-cat/mouth_o.webp": require("../../assets/live-rigs/star-cat/mouth_o.webp"),
  "live-rigs/star-cat/mouth_open.webp": require("../../assets/live-rigs/star-cat/mouth_open.webp"),
  "live-rigs/star-cat/preview.webp": require("../../assets/live-rigs/star-cat/preview.webp"),
};

export const MOBILE_LIVE_AVATAR_MANIFESTS: Readonly<Record<LiveAvatarBuiltinPresetId, MobileLiveAvatarPresetManifest>> = {
  "cloud-lamb": {
    "id": "cloud-lamb",
    "name": "晴空棉羊",
    "tagline": "奶油卷发 · 柔紫双角",
    "previewAsset": "live-rigs/cloud-lamb/preview.webp",
    "headPivot": [
      0.5,
      0.7324
    ],
    "eyeCenters": {
      "L": [
        0.4045,
        0.533
      ],
      "R": [
        0.5954,
        0.5329
      ]
    },
    "mouthCenter": [
      0.5004,
      0.6385
    ],
    "layers": [
      {
        "id": "back_hair",
        "label": "后发",
        "role": "back_hair",
        "asset": "live-rigs/cloud-lamb/back_hair.webp",
        "rect": [
          0.0371,
          0.1484,
          0.9248,
          0.6689
        ],
        "z": 0,
        "depth": -0.52,
        "grid": [
          14,
          14
        ],
        "tintGroup": "hair"
      },
      {
        "id": "ear_l",
        "label": "左耳/角",
        "role": "ear_l",
        "asset": "live-rigs/cloud-lamb/ear_l.webp",
        "rect": [
          0.0254,
          0.1943,
          0.3379,
          0.4316
        ],
        "z": 1,
        "depth": -0.14,
        "grid": [
          10,
          10
        ],
        "tintGroup": "none",
        "pivot": [
          0.3379,
          0.4731
        ]
      },
      {
        "id": "ear_r",
        "label": "右耳/角",
        "role": "ear_r",
        "asset": "live-rigs/cloud-lamb/ear_r.webp",
        "rect": [
          0.6357,
          0.1953,
          0.3379,
          0.4307
        ],
        "z": 1,
        "depth": -0.14,
        "grid": [
          10,
          10
        ],
        "tintGroup": "none",
        "pivot": [
          0.6611,
          0.4735
        ]
      },
      {
        "id": "body_collar",
        "label": "颈部与衣领",
        "role": "body_collar",
        "asset": "live-rigs/cloud-lamb/body_collar.webp",
        "rect": [
          0.1523,
          0.6582,
          0.6914,
          0.3398
        ],
        "z": 2,
        "depth": -0.26,
        "grid": [
          12,
          10
        ],
        "tintGroup": "none"
      },
      {
        "id": "face_base",
        "label": "脸部轮廓",
        "role": "face_base",
        "asset": "live-rigs/cloud-lamb/face_base.webp",
        "rect": [
          0.2656,
          0.207,
          0.457,
          0.5137
        ],
        "z": 3,
        "depth": 0.12,
        "grid": [
          14,
          14
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_l_sclera",
        "label": "左眼白",
        "role": "eye_l_sclera",
        "asset": "live-rigs/cloud-lamb/eye_l_sclera.webp",
        "rect": [
          0.332,
          0.4893,
          0.1221,
          0.0957
        ],
        "z": 4,
        "depth": 0.24,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "stencilWrite": 1
      },
      {
        "id": "eye_r_sclera",
        "label": "右眼白",
        "role": "eye_r_sclera",
        "asset": "live-rigs/cloud-lamb/eye_r_sclera.webp",
        "rect": [
          0.5449,
          0.4902,
          0.1221,
          0.0957
        ],
        "z": 4,
        "depth": 0.24,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "stencilWrite": 2
      },
      {
        "id": "eye_l_iris",
        "label": "左瞳孔",
        "role": "eye_l_iris",
        "asset": "live-rigs/cloud-lamb/eye_l_iris.webp",
        "rect": [
          0.3555,
          0.4814,
          0.0996,
          0.1045
        ],
        "z": 5,
        "depth": 0.26,
        "grid": [
          8,
          8
        ],
        "tintGroup": "iris",
        "eyeSide": "L",
        "stencilTest": 1
      },
      {
        "id": "eye_r_iris",
        "label": "右瞳孔",
        "role": "eye_r_iris",
        "asset": "live-rigs/cloud-lamb/eye_r_iris.webp",
        "rect": [
          0.5459,
          0.4814,
          0.0996,
          0.1045
        ],
        "z": 5,
        "depth": 0.26,
        "grid": [
          8,
          8
        ],
        "tintGroup": "iris",
        "eyeSide": "R",
        "stencilTest": 2
      },
      {
        "id": "eye_l_highlight",
        "label": "左眼高光",
        "role": "eye_l_highlight",
        "asset": "live-rigs/cloud-lamb/eye_l_highlight.webp",
        "rect": [
          0.3643,
          0.4883,
          0.084,
          0.0928
        ],
        "z": 6,
        "depth": 0.29,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "stencilTest": 1
      },
      {
        "id": "eye_r_highlight",
        "label": "右眼高光",
        "role": "eye_r_highlight",
        "asset": "live-rigs/cloud-lamb/eye_r_highlight.webp",
        "rect": [
          0.5537,
          0.4883,
          0.083,
          0.0928
        ],
        "z": 6,
        "depth": 0.29,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "stencilTest": 2
      },
      {
        "id": "eye_starry",
        "label": "星星眼高光",
        "role": "eye_starry",
        "asset": "live-rigs/cloud-lamb/eye_starry.webp",
        "rect": [
          0.3691,
          0.5029,
          0.2559,
          0.0596
        ],
        "z": 6,
        "depth": 0.3,
        "grid": [
          8,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_l_lashes",
        "label": "左睫毛与眉",
        "role": "eye_l_lashes",
        "asset": "live-rigs/cloud-lamb/eye_l_lashes.webp",
        "rect": [
          0.292,
          0.3984,
          0.166,
          0.1924
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "overBangsGhostAlpha": 0.24
      },
      {
        "id": "eye_r_lashes",
        "label": "右睫毛与眉",
        "role": "eye_r_lashes",
        "asset": "live-rigs/cloud-lamb/eye_r_lashes.webp",
        "rect": [
          0.541,
          0.3984,
          0.167,
          0.1924
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "overBangsGhostAlpha": 0.24
      },
      {
        "id": "eye_smile",
        "label": "笑眼表情",
        "role": "eye_smile",
        "asset": "live-rigs/cloud-lamb/eye_smile.webp",
        "rect": [
          0.3076,
          0.3984,
          0.3838,
          0.1709
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          10,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_closed",
        "label": "闭眼表情",
        "role": "eye_closed",
        "asset": "live-rigs/cloud-lamb/eye_closed.webp",
        "rect": [
          0.3086,
          0.3984,
          0.3818,
          0.1543
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          10,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_closed",
        "label": "微笑嘴型",
        "role": "mouth_closed",
        "asset": "live-rigs/cloud-lamb/mouth_closed.webp",
        "rect": [
          0.4639,
          0.625,
          0.0742,
          0.0254
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_smile",
        "label": "轻笑嘴型",
        "role": "mouth_smile",
        "asset": "live-rigs/cloud-lamb/mouth_closed.webp",
        "rect": [
          0.4639,
          0.625,
          0.0742,
          0.0254
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_open",
        "label": "张口嘴型",
        "role": "mouth_open",
        "asset": "live-rigs/cloud-lamb/mouth_open.webp",
        "rect": [
          0.46,
          0.6299,
          0.0791,
          0.0537
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_o",
        "label": "圆口嘴型",
        "role": "mouth_o",
        "asset": "live-rigs/cloud-lamb/mouth_o.webp",
        "rect": [
          0.4785,
          0.6279,
          0.042,
          0.041
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "front_hair",
        "label": "前发与刘海",
        "role": "front_hair",
        "asset": "live-rigs/cloud-lamb/front_hair.webp",
        "rect": [
          0.1406,
          0.1387,
          0.7188,
          0.6729
        ],
        "z": 9,
        "depth": 0.42,
        "grid": [
          14,
          14
        ],
        "tintGroup": "hair",
        "castsFaceShadow": true
      },
      {
        "id": "acc_glasses",
        "label": "金丝圆镜",
        "role": "accessory",
        "asset": "live-rigs/accessories/glasses.webp",
        "rect": [
          0.24,
          0.4556,
          0.52,
          0.1611
        ],
        "z": 10,
        "depth": 0.48,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "glasses"
      },
      {
        "id": "acc_halo_stars",
        "label": "星光环",
        "role": "accessory",
        "asset": "live-rigs/accessories/halo_stars.webp",
        "rect": [
          0.16,
          0.0644,
          0.68,
          0.1913
        ],
        "z": 10,
        "depth": 0.45,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "halo_stars"
      },
      {
        "id": "acc_beret",
        "label": "贝雷帽",
        "role": "accessory",
        "asset": "live-rigs/accessories/beret.webp",
        "rect": [
          0.2884,
          0.055,
          0.4232,
          0.27
        ],
        "z": 10,
        "depth": 0.47,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "beret"
      },
      {
        "id": "acc_headphones",
        "label": "头戴耳机",
        "role": "accessory",
        "asset": "live-rigs/accessories/headphones.webp",
        "rect": [
          0.1974,
          0.11,
          0.6052,
          0.58
        ],
        "z": 10,
        "depth": 0.5,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "headphones"
      }
    ]
  },
  "snow-fox": {
    "id": "snow-fox",
    "name": "霜雪灵狐",
    "tagline": "银白短发 · 灵动狐耳",
    "previewAsset": "live-rigs/snow-fox/preview.webp",
    "headPivot": [
      0.499,
      0.8086
    ],
    "eyeCenters": {
      "L": [
        0.3982,
        0.6237
      ],
      "R": [
        0.6001,
        0.6237
      ]
    },
    "mouthCenter": [
      0.4992,
      0.7192
    ],
    "layers": [
      {
        "id": "back_hair",
        "label": "后发",
        "role": "back_hair",
        "asset": "live-rigs/snow-fox/back_hair.webp",
        "rect": [
          0.1201,
          0.2432,
          0.7598,
          0.6299
        ],
        "z": 0,
        "depth": -0.52,
        "grid": [
          14,
          14
        ],
        "tintGroup": "hair"
      },
      {
        "id": "ear_l",
        "label": "左耳/角",
        "role": "ear_l",
        "asset": "live-rigs/snow-fox/ear_l.webp",
        "rect": [
          0.1543,
          0.124,
          0.2666,
          0.3535
        ],
        "z": 1,
        "depth": -0.14,
        "grid": [
          10,
          10
        ],
        "tintGroup": "none",
        "pivot": [
          0.3955,
          0.3521
        ]
      },
      {
        "id": "ear_r",
        "label": "右耳/角",
        "role": "ear_r",
        "asset": "live-rigs/snow-fox/ear_r.webp",
        "rect": [
          0.5791,
          0.124,
          0.2656,
          0.3535
        ],
        "z": 1,
        "depth": -0.14,
        "grid": [
          10,
          10
        ],
        "tintGroup": "none",
        "pivot": [
          0.6045,
          0.3521
        ]
      },
      {
        "id": "body_collar",
        "label": "颈部与衣领",
        "role": "body_collar",
        "asset": "live-rigs/snow-fox/body_collar.webp",
        "rect": [
          0.1836,
          0.7344,
          0.6309,
          0.2656
        ],
        "z": 2,
        "depth": -0.26,
        "grid": [
          12,
          10
        ],
        "tintGroup": "none"
      },
      {
        "id": "face_base",
        "label": "脸部轮廓",
        "role": "face_base",
        "asset": "live-rigs/snow-fox/face_base.webp",
        "rect": [
          0.2598,
          0.2617,
          0.4766,
          0.5449
        ],
        "z": 3,
        "depth": 0.12,
        "grid": [
          14,
          14
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_l_sclera",
        "label": "左眼白",
        "role": "eye_l_sclera",
        "asset": "live-rigs/snow-fox/eye_l_sclera.webp",
        "rect": [
          0.3271,
          0.5742,
          0.123,
          0.0947
        ],
        "z": 4,
        "depth": 0.24,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "stencilWrite": 1
      },
      {
        "id": "eye_r_sclera",
        "label": "右眼白",
        "role": "eye_r_sclera",
        "asset": "live-rigs/snow-fox/eye_r_sclera.webp",
        "rect": [
          0.5479,
          0.5742,
          0.123,
          0.0947
        ],
        "z": 4,
        "depth": 0.24,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "stencilWrite": 2
      },
      {
        "id": "eye_l_iris",
        "label": "左瞳孔",
        "role": "eye_l_iris",
        "asset": "live-rigs/snow-fox/eye_l_iris.webp",
        "rect": [
          0.3398,
          0.5625,
          0.1172,
          0.123
        ],
        "z": 5,
        "depth": 0.26,
        "grid": [
          8,
          8
        ],
        "tintGroup": "iris",
        "eyeSide": "L",
        "stencilTest": 1
      },
      {
        "id": "eye_r_iris",
        "label": "右瞳孔",
        "role": "eye_r_iris",
        "asset": "live-rigs/snow-fox/eye_r_iris.webp",
        "rect": [
          0.542,
          0.5625,
          0.1172,
          0.123
        ],
        "z": 5,
        "depth": 0.26,
        "grid": [
          8,
          8
        ],
        "tintGroup": "iris",
        "eyeSide": "R",
        "stencilTest": 2
      },
      {
        "id": "eye_l_highlight",
        "label": "左眼高光",
        "role": "eye_l_highlight",
        "asset": "live-rigs/snow-fox/eye_l_highlight.webp",
        "rect": [
          0.3496,
          0.5752,
          0.1025,
          0.1074
        ],
        "z": 6,
        "depth": 0.29,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "stencilTest": 1
      },
      {
        "id": "eye_r_highlight",
        "label": "右眼高光",
        "role": "eye_r_highlight",
        "asset": "live-rigs/snow-fox/eye_r_highlight.webp",
        "rect": [
          0.5469,
          0.5752,
          0.1025,
          0.1074
        ],
        "z": 6,
        "depth": 0.29,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "stencilTest": 2
      },
      {
        "id": "eye_starry",
        "label": "星星眼高光",
        "role": "eye_starry",
        "asset": "live-rigs/snow-fox/eye_starry.webp",
        "rect": [
          0.3564,
          0.5889,
          0.2783,
          0.0693
        ],
        "z": 6,
        "depth": 0.3,
        "grid": [
          8,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_l_lashes",
        "label": "左睫毛与眉",
        "role": "eye_l_lashes",
        "asset": "live-rigs/snow-fox/eye_l_lashes.webp",
        "rect": [
          0.2852,
          0.4844,
          0.1729,
          0.1895
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "overBangsGhostAlpha": 0.24
      },
      {
        "id": "eye_r_lashes",
        "label": "右睫毛与眉",
        "role": "eye_r_lashes",
        "asset": "live-rigs/snow-fox/eye_r_lashes.webp",
        "rect": [
          0.541,
          0.4844,
          0.1729,
          0.1895
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "overBangsGhostAlpha": 0.24
      },
      {
        "id": "eye_smile",
        "label": "笑眼表情",
        "role": "eye_smile",
        "asset": "live-rigs/snow-fox/eye_smile.webp",
        "rect": [
          0.3008,
          0.4883,
          0.3965,
          0.1543
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          10,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_closed",
        "label": "闭眼表情",
        "role": "eye_closed",
        "asset": "live-rigs/snow-fox/eye_closed.webp",
        "rect": [
          0.3008,
          0.4883,
          0.3955,
          0.1357
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          10,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_closed",
        "label": "微笑嘴型",
        "role": "mouth_closed",
        "asset": "live-rigs/snow-fox/mouth_closed.webp",
        "rect": [
          0.4639,
          0.7061,
          0.0713,
          0.0244
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_smile",
        "label": "轻笑嘴型",
        "role": "mouth_smile",
        "asset": "live-rigs/snow-fox/mouth_closed.webp",
        "rect": [
          0.4639,
          0.7061,
          0.0713,
          0.0244
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_open",
        "label": "张口嘴型",
        "role": "mouth_open",
        "asset": "live-rigs/snow-fox/mouth_open.webp",
        "rect": [
          0.46,
          0.7041,
          0.0811,
          0.0518
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_o",
        "label": "圆口嘴型",
        "role": "mouth_o",
        "asset": "live-rigs/snow-fox/mouth_o.webp",
        "rect": [
          0.4795,
          0.6973,
          0.04,
          0.0352
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "front_hair",
        "label": "前发与刘海",
        "role": "front_hair",
        "asset": "live-rigs/snow-fox/front_hair.webp",
        "rect": [
          0.1182,
          0.2305,
          0.7607,
          0.6436
        ],
        "z": 9,
        "depth": 0.42,
        "grid": [
          14,
          14
        ],
        "tintGroup": "hair",
        "castsFaceShadow": true
      },
      {
        "id": "acc_glasses",
        "label": "金丝圆镜",
        "role": "accessory",
        "asset": "live-rigs/accessories/glasses.webp",
        "rect": [
          0.24,
          0.5464,
          0.52,
          0.1611
        ],
        "z": 10,
        "depth": 0.48,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "glasses"
      },
      {
        "id": "acc_halo_stars",
        "label": "星光环",
        "role": "accessory",
        "asset": "live-rigs/accessories/halo_stars.webp",
        "rect": [
          0.16,
          0.0644,
          0.68,
          0.1913
        ],
        "z": 10,
        "depth": 0.45,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "halo_stars"
      },
      {
        "id": "acc_beret",
        "label": "贝雷帽",
        "role": "accessory",
        "asset": "live-rigs/accessories/beret.webp",
        "rect": [
          0.2884,
          0.055,
          0.4232,
          0.27
        ],
        "z": 10,
        "depth": 0.47,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "beret"
      },
      {
        "id": "acc_headphones",
        "label": "头戴耳机",
        "role": "accessory",
        "asset": "live-rigs/accessories/headphones.webp",
        "rect": [
          0.1974,
          0.11,
          0.6052,
          0.58
        ],
        "z": 10,
        "depth": 0.5,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "headphones"
      }
    ]
  },
  "star-cat": {
    "id": "star-cat",
    "name": "星铃小猫",
    "tagline": "墨黑波波 · 琥珀星瞳",
    "previewAsset": "live-rigs/star-cat/preview.webp",
    "headPivot": [
      0.5,
      0.8008
    ],
    "eyeCenters": {
      "L": [
        0.3923,
        0.5867
      ],
      "R": [
        0.6059,
        0.5868
      ]
    },
    "mouthCenter": [
      0.5006,
      0.6801
    ],
    "layers": [
      {
        "id": "back_hair",
        "label": "后发",
        "role": "back_hair",
        "asset": "live-rigs/star-cat/back_hair.webp",
        "rect": [
          0.1084,
          0.1777,
          0.7832,
          0.6631
        ],
        "z": 0,
        "depth": -0.52,
        "grid": [
          14,
          14
        ],
        "tintGroup": "hair"
      },
      {
        "id": "ear_l",
        "label": "左耳/角",
        "role": "ear_l",
        "asset": "live-rigs/star-cat/ear_l.webp",
        "rect": [
          0.1426,
          0.1211,
          0.2637,
          0.2793
        ],
        "z": 1,
        "depth": -0.14,
        "grid": [
          10,
          10
        ],
        "tintGroup": "none",
        "pivot": [
          0.3809,
          0.3009
        ]
      },
      {
        "id": "ear_r",
        "label": "右耳/角",
        "role": "ear_r",
        "asset": "live-rigs/star-cat/ear_r.webp",
        "rect": [
          0.5938,
          0.1211,
          0.2627,
          0.2793
        ],
        "z": 1,
        "depth": -0.14,
        "grid": [
          10,
          10
        ],
        "tintGroup": "none",
        "pivot": [
          0.6191,
          0.3009
        ]
      },
      {
        "id": "body_collar",
        "label": "颈部与衣领",
        "role": "body_collar",
        "asset": "live-rigs/star-cat/body_collar.webp",
        "rect": [
          0.1797,
          0.7266,
          0.6406,
          0.2734
        ],
        "z": 2,
        "depth": -0.26,
        "grid": [
          12,
          10
        ],
        "tintGroup": "none"
      },
      {
        "id": "face_base",
        "label": "脸部轮廓",
        "role": "face_base",
        "asset": "live-rigs/star-cat/face_base.webp",
        "rect": [
          0.2812,
          0.2871,
          0.4336,
          0.502
        ],
        "z": 3,
        "depth": 0.12,
        "grid": [
          14,
          14
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_l_sclera",
        "label": "左眼白",
        "role": "eye_l_sclera",
        "asset": "live-rigs/star-cat/eye_l_sclera.webp",
        "rect": [
          0.3047,
          0.5293,
          0.1465,
          0.1182
        ],
        "z": 4,
        "depth": 0.24,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "stencilWrite": 1
      },
      {
        "id": "eye_r_sclera",
        "label": "右眼白",
        "role": "eye_r_sclera",
        "asset": "live-rigs/star-cat/eye_r_sclera.webp",
        "rect": [
          0.5459,
          0.5293,
          0.1465,
          0.1182
        ],
        "z": 4,
        "depth": 0.24,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "stencilWrite": 2
      },
      {
        "id": "eye_l_iris",
        "label": "左瞳孔",
        "role": "eye_l_iris",
        "asset": "live-rigs/star-cat/eye_l_iris.webp",
        "rect": [
          0.332,
          0.5225,
          0.1211,
          0.1289
        ],
        "z": 5,
        "depth": 0.26,
        "grid": [
          8,
          8
        ],
        "tintGroup": "iris",
        "eyeSide": "L",
        "stencilTest": 1
      },
      {
        "id": "eye_r_iris",
        "label": "右瞳孔",
        "role": "eye_r_iris",
        "asset": "live-rigs/star-cat/eye_r_iris.webp",
        "rect": [
          0.5459,
          0.5225,
          0.1211,
          0.1289
        ],
        "z": 5,
        "depth": 0.26,
        "grid": [
          8,
          8
        ],
        "tintGroup": "iris",
        "eyeSide": "R",
        "stencilTest": 2
      },
      {
        "id": "eye_l_highlight",
        "label": "左眼高光",
        "role": "eye_l_highlight",
        "asset": "live-rigs/star-cat/eye_l_highlight.webp",
        "rect": [
          0.3389,
          0.5361,
          0.0938,
          0.1084
        ],
        "z": 6,
        "depth": 0.29,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "stencilTest": 1
      },
      {
        "id": "eye_r_highlight",
        "label": "右眼高光",
        "role": "eye_r_highlight",
        "asset": "live-rigs/star-cat/eye_r_highlight.webp",
        "rect": [
          0.5615,
          0.5361,
          0.0996,
          0.1084
        ],
        "z": 6,
        "depth": 0.29,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "stencilTest": 2
      },
      {
        "id": "eye_starry",
        "label": "星星眼高光",
        "role": "eye_starry",
        "asset": "live-rigs/star-cat/eye_starry.webp",
        "rect": [
          0.3496,
          0.5508,
          0.292,
          0.0713
        ],
        "z": 6,
        "depth": 0.3,
        "grid": [
          8,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_l_lashes",
        "label": "左睫毛与眉",
        "role": "eye_l_lashes",
        "asset": "live-rigs/star-cat/eye_l_lashes.webp",
        "rect": [
          0.2783,
          0.4297,
          0.1719,
          0.2217
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "L",
        "overBangsGhostAlpha": 0.24
      },
      {
        "id": "eye_r_lashes",
        "label": "右睫毛与眉",
        "role": "eye_r_lashes",
        "asset": "live-rigs/star-cat/eye_r_lashes.webp",
        "rect": [
          0.5488,
          0.4297,
          0.1729,
          0.2217
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          8,
          8
        ],
        "tintGroup": "none",
        "eyeSide": "R",
        "overBangsGhostAlpha": 0.24
      },
      {
        "id": "eye_smile",
        "label": "笑眼表情",
        "role": "eye_smile",
        "asset": "live-rigs/star-cat/eye_smile.webp",
        "rect": [
          0.29,
          0.4268,
          0.417,
          0.1807
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          10,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "eye_closed",
        "label": "闭眼表情",
        "role": "eye_closed",
        "asset": "live-rigs/star-cat/eye_closed.webp",
        "rect": [
          0.29,
          0.4268,
          0.416,
          0.1602
        ],
        "z": 7,
        "depth": 0.31,
        "grid": [
          10,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_closed",
        "label": "微笑嘴型",
        "role": "mouth_closed",
        "asset": "live-rigs/star-cat/mouth_closed.webp",
        "rect": [
          0.46,
          0.667,
          0.083,
          0.0234
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_smile",
        "label": "轻笑嘴型",
        "role": "mouth_smile",
        "asset": "live-rigs/star-cat/mouth_closed.webp",
        "rect": [
          0.46,
          0.667,
          0.083,
          0.0234
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_open",
        "label": "张口嘴型",
        "role": "mouth_open",
        "asset": "live-rigs/star-cat/mouth_open.webp",
        "rect": [
          0.457,
          0.6641,
          0.0898,
          0.0703
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "mouth_o",
        "label": "圆口嘴型",
        "role": "mouth_o",
        "asset": "live-rigs/star-cat/mouth_o.webp",
        "rect": [
          0.4707,
          0.6709,
          0.0586,
          0.0645
        ],
        "z": 8,
        "depth": 0.26,
        "grid": [
          6,
          6
        ],
        "tintGroup": "none"
      },
      {
        "id": "front_hair",
        "label": "前发与刘海",
        "role": "front_hair",
        "asset": "live-rigs/star-cat/front_hair.webp",
        "rect": [
          0.1152,
          0.1641,
          0.7686,
          0.6836
        ],
        "z": 9,
        "depth": 0.42,
        "grid": [
          14,
          14
        ],
        "tintGroup": "hair",
        "castsFaceShadow": true
      },
      {
        "id": "acc_glasses",
        "label": "金丝圆镜",
        "role": "accessory",
        "asset": "live-rigs/accessories/glasses.webp",
        "rect": [
          0.24,
          0.5094,
          0.52,
          0.1611
        ],
        "z": 10,
        "depth": 0.48,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "glasses"
      },
      {
        "id": "acc_halo_stars",
        "label": "星光环",
        "role": "accessory",
        "asset": "live-rigs/accessories/halo_stars.webp",
        "rect": [
          0.16,
          0.0644,
          0.68,
          0.1913
        ],
        "z": 10,
        "depth": 0.45,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "halo_stars"
      },
      {
        "id": "acc_beret",
        "label": "贝雷帽",
        "role": "accessory",
        "asset": "live-rigs/accessories/beret.webp",
        "rect": [
          0.2884,
          0.055,
          0.4232,
          0.27
        ],
        "z": 10,
        "depth": 0.47,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "beret"
      },
      {
        "id": "acc_headphones",
        "label": "头戴耳机",
        "role": "accessory",
        "asset": "live-rigs/accessories/headphones.webp",
        "rect": [
          0.1974,
          0.11,
          0.6052,
          0.58
        ],
        "z": 10,
        "depth": 0.5,
        "grid": [
          10,
          8
        ],
        "tintGroup": "none",
        "accessoryId": "headphones"
      }
    ]
  }
} as const;

export const MOBILE_LIVE_AVATAR_PRESET_LIST: readonly MobileLiveAvatarPresetManifest[] = [
  MOBILE_LIVE_AVATAR_MANIFESTS["cloud-lamb"],
  MOBILE_LIVE_AVATAR_MANIFESTS["snow-fox"],
  MOBILE_LIVE_AVATAR_MANIFESTS["star-cat"],
] as const;

export function resolveMobileLiveAvatarPreset(presetId?: string | null): MobileLiveAvatarPresetManifest {
  if (presetId && presetId in MOBILE_LIVE_AVATAR_MANIFESTS) {
    return MOBILE_LIVE_AVATAR_MANIFESTS[presetId as LiveAvatarBuiltinPresetId];
  }
  return MOBILE_LIVE_AVATAR_MANIFESTS["cloud-lamb"];
}
