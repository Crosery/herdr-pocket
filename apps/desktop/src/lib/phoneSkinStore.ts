/**
 * Versioned pure-data Phone Skin & Dress-Up Studio store for per-assistant 「助理的手机」 appearance.
 *
 * Security & Design Invariants:
 * - Pure data tokens ONLY (no scripts, no arbitrary CSS strings, no remote texture URLs).
 * - Never mutates global app theme; only drives scoped `--ap-*` custom properties.
 * - Never imports `.tsx` modules (safe for pure Node unit tests and SSR).
 * - Priority: scoped try-on (unless hold-original) > legacy global try-on > assistant override > global > built-in.
 */
import type { CSSProperties } from "react";
import { createStore, settingsStore } from "./store";

export type PhoneSkinTextureKind =
  | "celadon-sheen"
  | "warm-paper"
  | "bamboo-grain"
  | "brass-hairline"
  | "frost-glass";

export type PhoneWallpaperId =
  | "cloud-arc"
  | "kite-grid"
  | "carbon-diagonal"
  | "ivory-filigree"
  | "glacier-prism";

export type PhoneCharmId =
  | "none"
  | "star-tag"
  | "wing-pin"
  | "bolt-badge"
  | "prism-drop"
  | "bell-knot";

export type PhoneFrameFinishId =
  | "titanium-ceramic"
  | "sky-enamel"
  | "matte-carbon"
  | "brushed-brass"
  | "frosted-alloy";

export interface PhoneSkinCustomization {
  wallpaper?: PhoneWallpaperId;
  charm?: PhoneCharmId;
  frameFinish?: PhoneFrameFinishId;
  accentRing?: string;
}

export interface ResolvedPhoneSkinCustomization {
  wallpaper: PhoneWallpaperId;
  charm: PhoneCharmId;
  frameFinish: PhoneFrameFinishId;
  accentRing?: string;
}

export interface PhoneWallpaperOption {
  id: PhoneWallpaperId;
  code: string;
  name: string;
  caption: string;
}

export interface PhoneCharmOption {
  id: PhoneCharmId;
  code: string;
  name: string;
  caption: string;
}

export interface PhoneFrameFinishOption {
  id: PhoneFrameFinishId;
  code: string;
  name: string;
  caption: string;
  swatch: string;
  lightShell: string;
  lightBezel: string;
  darkShell: string;
  darkBezel: string;
}

export const PHONE_WALLPAPER_OPTIONS: readonly PhoneWallpaperOption[] = [
  { id: "cloud-arc", code: "WP-01", name: "晴空弦弧", caption: "同心建筑弧线与极细准星" },
  { id: "kite-grid", code: "WP-02", name: "风筝菱格", caption: "轻盈斜交坐标格与折面菱纹" },
  { id: "carbon-diagonal", code: "WP-03", name: "碳纤斜织", caption: "45° 高密度工业碳纤维斜纹" },
  { id: "ivory-filigree", code: "WP-04", name: "流金双框", caption: "双轨细金角标与菱形节点" },
  { id: "glacier-prism", code: "WP-05", name: "冰晶棱面", caption: "冷冽多面晶体几何切线" },
];

export const PHONE_CHARM_OPTIONS: readonly PhoneCharmOption[] = [
  { id: "none", code: "CH-00", name: "无挂件", caption: "极简纯粹机身，不挂装饰" },
  { id: "star-tag", code: "CH-01", name: "星芒铭牌", caption: "金属切面四角星铭牌" },
  { id: "wing-pin", code: "CH-02", name: "羽翼别针", caption: "轻空几何双翼角标" },
  { id: "bolt-badge", code: "CH-03", name: "脉冲徽章", caption: "折角高能脉冲金属扣" },
  { id: "prism-drop", code: "CH-04", name: "冰棱吊坠", caption: "多面折射棱晶小吊饰" },
  { id: "bell-knot", code: "CH-05", name: "铃结饰扣", caption: "精致圆铃金属编结扣" },
];

export const PHONE_FRAME_FINISH_OPTIONS: readonly PhoneFrameFinishOption[] = [
  {
    id: "titanium-ceramic", code: "FM-01", name: "雾钛陶釉", caption: "雾钛陶瓷哑面配深曜石倒角",
    swatch: "linear-gradient(135deg, #f4f7f4 0%, #cdd9d1 100%)",
    lightShell: "linear-gradient(155deg, #f4f7f4 0%, #e2e9e4 52%, #cdd9d1 100%)", lightBezel: "#264145",
    darkShell: "linear-gradient(155deg, #213d42 0%, #172d31 55%, #0f2024 100%)", darkBezel: "#4e7b80",
  },
  {
    id: "sky-enamel", code: "FM-02", name: "天青亮釉", caption: "澄空釉面机身配高光机能框",
    swatch: "linear-gradient(135deg, #e2f4fa 0%, #8acde6 100%)",
    lightShell: "linear-gradient(155deg, #e2f4fa 0%, #bce5f4 54%, #95d3ea 100%)", lightBezel: "#1e6b8a",
    darkShell: "linear-gradient(155deg, #163344 0%, #0f2432 55%, #091721 100%)", darkBezel: "#3e82a1",
  },
  {
    id: "matte-carbon", code: "FM-03", name: "哑光碳纤", caption: "曜石雾面炭黑与锐利棱线",
    swatch: "linear-gradient(135deg, #32373c 0%, #111417 100%)",
    lightShell: "linear-gradient(155deg, #2d3236 0%, #1c2023 52%, #111417 100%)", lightBezel: "#4a5258",
    darkShell: "linear-gradient(155deg, #26292d 0%, #17191c 55%, #0d0f11 100%)", darkBezel: "#7b402d",
  },
  {
    id: "brushed-brass", code: "FM-04", name: "拉丝流金", caption: "暖白陶釉与细拉丝黄铜切框",
    swatch: "linear-gradient(135deg, #faf5e8 0%, #c7ac77 100%)",
    lightShell: "linear-gradient(155deg, #faf5e8 0%, #ece1c6 54%, #ddd0ae 100%)", lightBezel: "#c7ac77",
    darkShell: "linear-gradient(155deg, #2d261a 0%, #1d1810 55%, #120f0a 100%)", darkBezel: "#846b40",
  },
  {
    id: "frosted-alloy", code: "FM-05", name: "磨砂冰铝", caption: "极地冰银喷砂阳极铝框",
    swatch: "linear-gradient(135deg, #eaf4f7 0%, #8fb9cc 100%)",
    lightShell: "linear-gradient(155deg, #eaf4f7 0%, #d0e5ee 54%, #b5d5e3 100%)", lightBezel: "#48798e",
    darkShell: "linear-gradient(155deg, #192e38 0%, #102028 55%, #0a151b 100%)", darkBezel: "#3f748c",
  },
];

const WALLPAPER_SET = new Set<string>(PHONE_WALLPAPER_OPTIONS.map((o) => o.id));
const CHARM_SET = new Set<string>(PHONE_CHARM_OPTIONS.map((o) => o.id));
const FRAME_FINISH_SET = new Set<string>(PHONE_FRAME_FINISH_OPTIONS.map((o) => o.id));
const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isValidPhoneWallpaperId(v: unknown): v is PhoneWallpaperId {
  return typeof v === "string" && WALLPAPER_SET.has(v);
}

export function isValidPhoneCharmId(v: unknown): v is PhoneCharmId {
  return typeof v === "string" && CHARM_SET.has(v);
}

export function isValidPhoneFrameFinishId(v: unknown): v is PhoneFrameFinishId {
  return typeof v === "string" && FRAME_FINISH_SET.has(v);
}

export function sanitizePhoneSkinCustomization(raw: unknown): PhoneSkinCustomization {
  if (!raw || typeof raw !== "object") return {};
  const src = raw as Record<string, unknown>;
  const out: PhoneSkinCustomization = {};
  if (isValidPhoneWallpaperId(src.wallpaper)) out.wallpaper = src.wallpaper;
  if (isValidPhoneCharmId(src.charm)) out.charm = src.charm;
  if (isValidPhoneFrameFinishId(src.frameFinish)) out.frameFinish = src.frameFinish;
  if (typeof src.accentRing === "string" && SAFE_HEX_COLOR_RE.test(src.accentRing.trim())) {
    out.accentRing = src.accentRing.trim().toLowerCase();
  }
  return out;
}

export function getPhoneFrameFinishOption(id: PhoneFrameFinishId | undefined): PhoneFrameFinishOption | undefined {
  return id ? PHONE_FRAME_FINISH_OPTIONS.find((o) => o.id === id) : undefined;
}

export interface PhoneSkinTonePalette {
  shell: string;
  bezel: string;
  screen: string;
  surfaceSoft: string;
  line: string;
  highlight: string;
  ink: string;
  muted: string;
  online: string;
  onlineSoft: string;
  unread: string;
  unreadSoft: string;
  approval: string;
  approvalSoft: string;
  badgeRed: string;
  islandBg: string;
  bubbleExt: string;
  bubbleAsst: string;
  bubbleAsstInk: string;
  bubbleOwner: string;
  bubbleOwnerInk: string;
  shadowNear: string;
  shadowFar: string;
}

export interface PhoneSkinDefinition {
  id: string;
  code: string;
  version: string;
  schemaVersion: 1;
  name: string;
  tagline: string;
  texture: PhoneSkinTextureKind;
  builtin: boolean;
  defaultCustomization: {
    wallpaper: PhoneWallpaperId;
    charm: PhoneCharmId;
    frameFinish: PhoneFrameFinishId;
  };
  light: PhoneSkinTonePalette;
  dark: PhoneSkinTonePalette;
}

export const DEFAULT_PHONE_SKIN_ID = "mist-porcelain";

export const BUILTIN_PHONE_SKINS: readonly PhoneSkinDefinition[] = [
  {
    id: "mist-porcelain", code: "AT-01", version: "3.0.0", schemaVersion: 1,
    name: "云瓷晴空", tagline: "雾钛陶釉配萤绿信号气泡，硬朗随行电台质感",
    texture: "celadon-sheen", builtin: true,
    defaultCustomization: { wallpaper: "cloud-arc", charm: "none", frameFinish: "titanium-ceramic" },
    light: {
      shell: "linear-gradient(155deg, #f4f7f4 0%, #e2e9e4 52%, #cdd9d1 100%)", bezel: "#264145",
      screen: "#f4f7f4", surfaceSoft: "#e2e9e4", line: "#b7c8bf", highlight: "rgba(255, 255, 255, 0.94)",
      ink: "#102629", muted: "#425958",
      online: "#0b6e75", onlineSoft: "rgba(11, 110, 117, 0.13)",
      unread: "#b83b12", unreadSoft: "rgba(184, 59, 18, 0.12)",
      approval: "#8a4e05", approvalSoft: "rgba(138, 78, 5, 0.12)",
      badgeRed: "#be3415", islandBg: "#102629", bubbleExt: "#e2e9e4",
      bubbleAsst: "linear-gradient(135deg, #d7fa4b 0%, #c5ec35 100%)", bubbleAsstInk: "#102629",
      bubbleOwner: "linear-gradient(135deg, #172d31 0%, #102629 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(16, 38, 41, 0.12)", shadowFar: "rgba(16, 38, 41, 0.24)",
    },
    dark: {
      shell: "linear-gradient(155deg, #213d42 0%, #172d31 55%, #0f2024 100%)", bezel: "#4e7b80",
      screen: "#172d31", surfaceSoft: "#1e373c", line: "#315359", highlight: "rgba(215, 250, 75, 0.22)",
      ink: "#f1f6ed", muted: "#a9bfba",
      online: "#56e7d6", onlineSoft: "rgba(86, 231, 214, 0.15)",
      unread: "#ff8342", unreadSoft: "rgba(255, 131, 66, 0.16)",
      approval: "#d7fa4b", approvalSoft: "rgba(215, 250, 75, 0.15)",
      badgeRed: "#be3415", islandBg: "#0a1619", bubbleExt: "#234046",
      bubbleAsst: "linear-gradient(135deg, #d7fa4b 0%, #bfe732 100%)", bubbleAsstInk: "#102629",
      bubbleOwner: "linear-gradient(135deg, #0d6e76 0%, #095259 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(6, 15, 17, 0.34)", shadowFar: "rgba(6, 15, 17, 0.56)",
    },
  },
  {
    id: "warm-terracotta", code: "AT-02", version: "3.0.0", schemaVersion: 1,
    name: "晴空物语", tagline: "天青亮釉机身配清透青蓝信号气泡，元气机能",
    texture: "frost-glass", builtin: true,
    defaultCustomization: { wallpaper: "kite-grid", charm: "wing-pin", frameFinish: "sky-enamel" },
    light: {
      shell: "linear-gradient(155deg, #e2f4fa 0%, #bce5f4 54%, #95d3ea 100%)", bezel: "#1e6b8a",
      screen: "#f2fafc", surfaceSoft: "#e1f1f7", line: "#a8d0e0", highlight: "rgba(255, 255, 255, 0.94)",
      ink: "#0d2532", muted: "#35596b",
      online: "#086985", onlineSoft: "rgba(8, 105, 133, 0.13)",
      unread: "#b83b12", unreadSoft: "rgba(184, 59, 18, 0.12)",
      approval: "#8e4d04", approvalSoft: "rgba(142, 77, 4, 0.12)",
      badgeRed: "#b8291e", islandBg: "#0b202c", bubbleExt: "#ddf0f7",
      bubbleAsst: "linear-gradient(135deg, #56e7d6 0%, #3ad2c2 100%)", bubbleAsstInk: "#0d2532",
      bubbleOwner: "linear-gradient(135deg, #0e587d 0%, #09415f 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(13, 37, 50, 0.12)", shadowFar: "rgba(13, 37, 50, 0.22)",
    },
    dark: {
      shell: "linear-gradient(155deg, #163344 0%, #0f2432 55%, #091721 100%)", bezel: "#3e82a1",
      screen: "#0e2230", surfaceSoft: "#152e40", line: "#274b63", highlight: "rgba(86, 231, 214, 0.22)",
      ink: "#edf7fc", muted: "#9bc0d4",
      online: "#56e7d6", onlineSoft: "rgba(86, 231, 214, 0.16)",
      unread: "#ff8547", unreadSoft: "rgba(255, 133, 71, 0.16)",
      approval: "#f4d03f", approvalSoft: "rgba(244, 208, 63, 0.16)",
      badgeRed: "#bd2b1e", islandBg: "#051018", bubbleExt: "#1a374c",
      bubbleAsst: "linear-gradient(135deg, #56e7d6 0%, #38cdbe 100%)", bubbleAsstInk: "#0b202c",
      bubbleOwner: "linear-gradient(135deg, #12628a 0%, #0b4769 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(5, 16, 24, 0.34)", shadowFar: "rgba(5, 16, 24, 0.56)",
    },
  },
  {
    id: "midnight-bamboo", code: "AT-03", version: "3.0.0", schemaVersion: 1,
    name: "朱砂碳纤", tagline: "哑光碳纤机甲框配焰橙高能信标，锋芒毕露",
    texture: "bamboo-grain", builtin: true,
    defaultCustomization: { wallpaper: "carbon-diagonal", charm: "bolt-badge", frameFinish: "matte-carbon" },
    light: {
      shell: "linear-gradient(155deg, #2d3236 0%, #1c2023 52%, #111417 100%)", bezel: "#4a5258",
      screen: "#f5f4f0", surfaceSoft: "#e8e6e0", line: "#c6c3ba", highlight: "rgba(255, 112, 40, 0.30)",
      ink: "#161b1d", muted: "#4e5659",
      online: "#b83812", onlineSoft: "rgba(184, 56, 18, 0.12)",
      unread: "#9e2514", unreadSoft: "rgba(158, 37, 20, 0.12)",
      approval: "#8a4e05", approvalSoft: "rgba(138, 78, 5, 0.12)",
      badgeRed: "#bd2e14", islandBg: "#111517", bubbleExt: "#e7e5de",
      bubbleAsst: "linear-gradient(135deg, #ff823d 0%, #ff7028 100%)", bubbleAsstInk: "#102629",
      bubbleOwner: "linear-gradient(135deg, #21282b 0%, #121719 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(22, 27, 29, 0.16)", shadowFar: "rgba(22, 27, 29, 0.28)",
    },
    dark: {
      shell: "linear-gradient(155deg, #26292d 0%, #17191c 55%, #0d0f11 100%)", bezel: "#7b402d",
      screen: "#14171a", surfaceSoft: "#1e2226", line: "#343a40", highlight: "rgba(255, 112, 40, 0.28)",
      ink: "#f2f4f2", muted: "#aab2b5",
      online: "#ff8342", onlineSoft: "rgba(255, 131, 66, 0.16)",
      unread: "#ff9e66", unreadSoft: "rgba(255, 158, 102, 0.16)",
      approval: "#d7fa4b", approvalSoft: "rgba(215, 250, 75, 0.15)",
      badgeRed: "#c13216", islandBg: "#090b0d", bubbleExt: "#252a30",
      bubbleAsst: "linear-gradient(135deg, #ff8542 0%, #ff7028 100%)", bubbleAsstInk: "#102629",
      bubbleOwner: "linear-gradient(135deg, #363d44 0%, #242a30 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(9, 11, 13, 0.36)", shadowFar: "rgba(9, 11, 13, 0.58)",
    },
  },
  {
    id: "starlight-brass", code: "AT-04", version: "3.0.0", schemaVersion: 1,
    name: "晨曦流金", tagline: "暖白陶釉机身配拉丝黄铜切框，精密仪表质感",
    texture: "brass-hairline", builtin: true,
    defaultCustomization: { wallpaper: "ivory-filigree", charm: "star-tag", frameFinish: "brushed-brass" },
    light: {
      shell: "linear-gradient(155deg, #faf5e8 0%, #ece1c6 54%, #ddd0ae 100%)", bezel: "#c7ac77",
      screen: "#faf7ee", surfaceSoft: "#efe8d7", line: "#d1c3a3", highlight: "rgba(255, 252, 240, 0.96)",
      ink: "#211b11", muted: "#5b4e37",
      online: "#824e09", onlineSoft: "rgba(130, 78, 9, 0.12)",
      unread: "#b43714", unreadSoft: "rgba(180, 55, 20, 0.12)",
      approval: "#8e3d0b", approvalSoft: "rgba(142, 61, 11, 0.12)",
      badgeRed: "#b82d18", islandBg: "#1e180f", bubbleExt: "#ede5d2",
      bubbleAsst: "linear-gradient(135deg, #e8c55b 0%, #d9b142 100%)", bubbleAsstInk: "#211b11",
      bubbleOwner: "linear-gradient(135deg, #3b3020 0%, #251d12 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(33, 27, 17, 0.10)", shadowFar: "rgba(33, 27, 17, 0.22)",
    },
    dark: {
      shell: "linear-gradient(155deg, #2d261a 0%, #1d1810 55%, #120f0a 100%)", bezel: "#846b40",
      screen: "#18140e", surfaceSoft: "#231d14", line: "#3e3424", highlight: "rgba(232, 197, 91, 0.24)",
      ink: "#f6f1e4", muted: "#c0b194",
      online: "#edc764", onlineSoft: "rgba(237, 199, 100, 0.16)",
      unread: "#ff8e52", unreadSoft: "rgba(255, 142, 82, 0.16)",
      approval: "#d7fa4b", approvalSoft: "rgba(215, 250, 75, 0.15)",
      badgeRed: "#c03217", islandBg: "#0b0906", bubbleExt: "#2b241a",
      bubbleAsst: "linear-gradient(135deg, #ebc75e 0%, #d9b142 100%)", bubbleAsstInk: "#1e180f",
      bubbleOwner: "linear-gradient(135deg, #52432d 0%, #3a2f1f 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(11, 9, 6, 0.34)", shadowFar: "rgba(11, 9, 6, 0.56)",
    },
  },
  {
    id: "glacier-frost", code: "AT-05", version: "3.0.0", schemaVersion: 1,
    name: "极光冰晶", tagline: "喷砂冰铝机身配极光青荧气泡，冷冽棱面通透",
    texture: "warm-paper", builtin: true,
    defaultCustomization: { wallpaper: "glacier-prism", charm: "prism-drop", frameFinish: "frosted-alloy" },
    light: {
      shell: "linear-gradient(155deg, #eaf4f7 0%, #d0e5ee 54%, #b5d5e3 100%)", bezel: "#48798e",
      screen: "#f3f9fb", surfaceSoft: "#e1eef3", line: "#b3cedb", highlight: "rgba(255, 255, 255, 0.96)",
      ink: "#0e232d", muted: "#3a5b6b",
      online: "#0b6b7e", onlineSoft: "rgba(11, 107, 126, 0.12)",
      unread: "#145973", unreadSoft: "rgba(20, 89, 115, 0.12)",
      approval: "#8a4e05", approvalSoft: "rgba(138, 78, 5, 0.12)",
      badgeRed: "#be2e18", islandBg: "#0c1e26", bubbleExt: "#dfecf2",
      bubbleAsst: "linear-gradient(135deg, #74efe0 0%, #50dccd 100%)", bubbleAsstInk: "#0e232d",
      bubbleOwner: "linear-gradient(135deg, #0d5e75 0%, #094456 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(14, 35, 45, 0.10)", shadowFar: "rgba(14, 35, 45, 0.22)",
    },
    dark: {
      shell: "linear-gradient(155deg, #192e38 0%, #102028 55%, #0a151b 100%)", bezel: "#3f748c",
      screen: "#0e1c24", surfaceSoft: "#152833", line: "#274556", highlight: "rgba(116, 239, 224, 0.22)",
      ink: "#ecf6fa", muted: "#96b8c9",
      online: "#66ecdd", onlineSoft: "rgba(102, 236, 221, 0.16)",
      unread: "#7ce4ff", unreadSoft: "rgba(124, 228, 255, 0.15)",
      approval: "#d7fa4b", approvalSoft: "rgba(215, 250, 75, 0.15)",
      badgeRed: "#be2e18", islandBg: "#050c10", bubbleExt: "#1b3240",
      bubbleAsst: "linear-gradient(135deg, #6cece0 0%, #4ad5c7 100%)", bubbleAsstInk: "#0c1e26",
      bubbleOwner: "linear-gradient(135deg, #0e657d 0%, #09495c 100%)", bubbleOwnerInk: "#ffffff",
      shadowNear: "rgba(5, 12, 16, 0.34)", shadowFar: "rgba(5, 12, 16, 0.56)",
    },
  },
];

const STORAGE_KEY = "herdr-pocket-phone-skins-v1";
export const STANDARD_PHONE_SKIN_ID = "standard";

function skinStorageKey(): string {
  const { server, deviceId } = settingsStore.get();
  return server || deviceId ? `${STORAGE_KEY}:${server ?? ""}|${deviceId ?? ""}` : STORAGE_KEY;
}

export interface PhoneSkinTryOnDraft {
  skinId: string;
  customization?: PhoneSkinCustomization;
}

export interface PhoneSkinState {
  installedIds: string[];
  /** A first launch and an explicit choice of the first catalogue item are different. */
  globalSkinChosen: boolean;
  globalSkinId: string;
  perAssistantSkinId: Record<string, string>;
  globalCustomization: PhoneSkinCustomization;
  perAssistantCustomization: Record<string, PhoneSkinCustomization>;
  tryOnSkinId: string | null;
  tryOnTargetAssistantId: string | null;
  tryOnDraft: PhoneSkinTryOnDraft | null;
  tryOnHoldOriginal: boolean;
}

type PersistedSkinSlice = Pick<
  PhoneSkinState,
  "installedIds" | "globalSkinChosen" | "globalSkinId" | "perAssistantSkinId" | "globalCustomization" | "perAssistantCustomization"
>;

function readPersistedSkinState(): PersistedSkinSlice {
  const builtinIds = BUILTIN_PHONE_SKINS.map((s) => s.id);
  const empty: PersistedSkinSlice = {
    installedIds: builtinIds,
    globalSkinChosen: false,
    globalSkinId: DEFAULT_PHONE_SKIN_ID,
    perAssistantSkinId: {},
    globalCustomization: {},
    perAssistantCustomization: {},
  };
  if (typeof localStorage === "undefined") return empty;
  try {
    const raw = localStorage.getItem(skinStorageKey());
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<PersistedSkinSlice>;
    const validSet = new Set(builtinIds);
    const installedIds = Array.isArray(parsed.installedIds)
      ? [...new Set([DEFAULT_PHONE_SKIN_ID, ...parsed.installedIds.filter((id) => typeof id === "string" && validSet.has(id))])]
      : builtinIds;
    const globalSkinId = typeof parsed.globalSkinId === "string" && installedIds.includes(parsed.globalSkinId)
      ? parsed.globalSkinId
      : DEFAULT_PHONE_SKIN_ID;
    const perAssistantSkinId: Record<string, string> = {};
    if (parsed.perAssistantSkinId && typeof parsed.perAssistantSkinId === "object") {
      for (const [k, v] of Object.entries(parsed.perAssistantSkinId)) {
        if (typeof v === "string" && (v === STANDARD_PHONE_SKIN_ID || installedIds.includes(v))) perAssistantSkinId[k] = v;
      }
    }
    const perAssistantCustomization: Record<string, PhoneSkinCustomization> = {};
    if (parsed.perAssistantCustomization && typeof parsed.perAssistantCustomization === "object") {
      for (const [k, v] of Object.entries(parsed.perAssistantCustomization)) {
        const clean = sanitizePhoneSkinCustomization(v);
        if (Object.keys(clean).length > 0) perAssistantCustomization[k] = clean;
      }
    }
    return {
      installedIds,
      // Preserve legacy user selections even when the chosen item was AT-01.
      globalSkinChosen: parsed.globalSkinChosen ?? (parsed.globalSkinId === globalSkinId),
      globalSkinId,
      perAssistantSkinId,
      globalCustomization: sanitizePhoneSkinCustomization(parsed.globalCustomization),
      perAssistantCustomization,
    };
  } catch {
    return empty;
  }
}

function persistSkinState(s: PhoneSkinState): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    localStorage.setItem(
      skinStorageKey(),
      JSON.stringify({
        installedIds: s.installedIds,
        globalSkinChosen: s.globalSkinChosen,
        globalSkinId: s.globalSkinId,
        perAssistantSkinId: s.perAssistantSkinId,
        globalCustomization: s.globalCustomization,
        perAssistantCustomization: s.perAssistantCustomization,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

const CLEAR_TRY_ON = {
  tryOnSkinId: null,
  tryOnTargetAssistantId: null,
  tryOnDraft: null,
  tryOnHoldOriginal: false,
} as const;

export const phoneSkinStore = createStore<PhoneSkinState>({
  ...readPersistedSkinState(),
  ...CLEAR_TRY_ON,
});

let lastSkinViewerKey = skinStorageKey();
settingsStore.subscribe(() => {
  const nextKey = skinStorageKey();
  if (nextKey === lastSkinViewerKey) return;
  lastSkinViewerKey = nextKey;
  phoneSkinStore.set({ ...readPersistedSkinState(), ...CLEAR_TRY_ON });
});

export function getPhoneSkinById(id: string | null | undefined): PhoneSkinDefinition {
  return BUILTIN_PHONE_SKINS.find((s) => s.id === id) ?? BUILTIN_PHONE_SKINS[0]!;
}

function resolveSavedPhoneSkin(assistantId: string, state: PhoneSkinState): PhoneSkinDefinition {
  const override = state.perAssistantSkinId[assistantId];
  if (override && state.installedIds.includes(override)) return getPhoneSkinById(override);
  if (state.installedIds.includes(state.globalSkinId)) return getPhoneSkinById(state.globalSkinId);
  return BUILTIN_PHONE_SKINS[0]!;
}

function resolveSavedCustomizationOverride(assistantId: string, state: PhoneSkinState): PhoneSkinCustomization {
  if (assistantId in state.perAssistantCustomization) return state.perAssistantCustomization[assistantId] ?? {};
  if (assistantId in state.perAssistantSkinId) return {};
  return state.globalCustomization ?? {};
}

export function usesStandardPhoneFinish(assistantId: string, state = phoneSkinStore.get()): boolean {
  if (!state.tryOnHoldOriginal && state.tryOnTargetAssistantId === assistantId && state.tryOnDraft) {
    return state.tryOnDraft.skinId === STANDARD_PHONE_SKIN_ID;
  }
  const hasAsstCustom = Boolean(Object.keys(state.perAssistantCustomization[assistantId] ?? {}).length);
  if (assistantId in state.perAssistantSkinId) {
    return state.perAssistantSkinId[assistantId] === STANDARD_PHONE_SKIN_ID && !hasAsstCustom;
  }
  if (hasAsstCustom) return false;
  if (state.globalSkinChosen || state.globalSkinId !== DEFAULT_PHONE_SKIN_ID || Object.keys(state.globalCustomization).length) {
    return false;
  }
  if (state.tryOnHoldOriginal) return true;
  return state.tryOnTargetAssistantId === null ? !state.tryOnSkinId : true;
}

export function resolveEffectivePhoneSkin(assistantId: string, state = phoneSkinStore.get()): PhoneSkinDefinition {
  if (!state.tryOnHoldOriginal) {
    if (state.tryOnTargetAssistantId !== null) {
      if (state.tryOnTargetAssistantId === assistantId && state.tryOnDraft) {
        return getPhoneSkinById(state.tryOnDraft.skinId);
      }
    } else if (state.tryOnSkinId) {
      return getPhoneSkinById(state.tryOnSkinId);
    }
  }
  return resolveSavedPhoneSkin(assistantId, state);
}

export function resolveEffectivePhoneCustomization(
  assistantId: string,
  state = phoneSkinStore.get(),
): ResolvedPhoneSkinCustomization {
  const base = resolveEffectivePhoneSkin(assistantId, state).defaultCustomization;
  const activeScopedDraft =
    !state.tryOnHoldOriginal && state.tryOnTargetAssistantId === assistantId && state.tryOnDraft;
  const override = sanitizePhoneSkinCustomization(
    activeScopedDraft ? state.tryOnDraft!.customization : resolveSavedCustomizationOverride(assistantId, state),
  );
  return {
    wallpaper: override.wallpaper ?? base.wallpaper,
    charm: override.charm ?? base.charm,
    frameFinish: override.frameFinish ?? base.frameFinish,
    ...(override.accentRing ? { accentRing: override.accentRing } : {}),
  };
}

export function startPhoneSkinTryOn(
  assistantId: string,
  skinId: string,
  customization?: PhoneSkinCustomization,
): void {
  const isStd = skinId === STANDARD_PHONE_SKIN_ID;
  const skin = isStd ? null : getPhoneSkinById(skinId);
  phoneSkinStore.set((s) => {
    const savedSkin = resolveSavedPhoneSkin(assistantId, s);
    const initialCustom = isStd
      ? {}
      : customization !== undefined
        ? sanitizePhoneSkinCustomization(customization)
        : skin!.id === savedSkin.id
          ? sanitizePhoneSkinCustomization(resolveSavedCustomizationOverride(assistantId, s))
          : {};
    return {
      ...s,
      tryOnSkinId: null,
      tryOnTargetAssistantId: assistantId,
      tryOnDraft: { skinId: isStd ? STANDARD_PHONE_SKIN_ID : skin!.id, customization: initialCustom },
      tryOnHoldOriginal: false,
    };
  });
}

export function updatePhoneSkinTryOnDraft(
  patch: Partial<{ skinId: string; customization: PhoneSkinCustomization }>,
): void {
  phoneSkinStore.set((s) => {
    if (!s.tryOnDraft) return s;
    const isStd = patch.skinId === STANDARD_PHONE_SKIN_ID;
    const switchedSkin = patch.skinId !== undefined && patch.skinId !== s.tryOnDraft.skinId;
    const nextSkinId = isStd
      ? STANDARD_PHONE_SKIN_ID
      : patch.skinId !== undefined
        ? getPhoneSkinById(patch.skinId).id
        : s.tryOnDraft.skinId;
    const nextCustomization = isStd
      ? {}
      : patch.customization !== undefined
        ? sanitizePhoneSkinCustomization({ ...(switchedSkin ? {} : s.tryOnDraft.customization), ...patch.customization })
        : switchedSkin
          ? {}
          : s.tryOnDraft.customization;
    return { ...s, tryOnHoldOriginal: false, tryOnDraft: { skinId: nextSkinId, customization: nextCustomization } };
  });
}

export function setPhoneSkinTryOnHoldOriginal(holding: boolean): void {
  phoneSkinStore.set((s) => (s.tryOnHoldOriginal === Boolean(holding) ? s : { ...s, tryOnHoldOriginal: Boolean(holding) }));
}

export function commitPhoneSkinTryOn(mode: "assistant" | "global" | "follow", explicitAssistantId?: string): boolean {
  let persisted = true;
  phoneSkinStore.set((s) => {
    const targetId = s.tryOnTargetAssistantId ?? explicitAssistantId ?? null;
    const draft = s.tryOnDraft;
    if (mode === "follow") {
      const perAssistantSkinId = { ...s.perAssistantSkinId };
      const perAssistantCustomization = { ...s.perAssistantCustomization };
      if (targetId) {
        delete perAssistantSkinId[targetId];
        delete perAssistantCustomization[targetId];
      }
      const next: PhoneSkinState = { ...s, perAssistantSkinId, perAssistantCustomization, ...CLEAR_TRY_ON };
      persisted = persistSkinState(next);
      return next;
    }
    if (!draft) return { ...s, ...CLEAR_TRY_ON };
    if (draft.skinId === STANDARD_PHONE_SKIN_ID) {
      const perAssistantSkinId = { ...s.perAssistantSkinId };
      const perAssistantCustomization = { ...s.perAssistantCustomization };
      if (mode === "global") {
        if (targetId) {
          delete perAssistantSkinId[targetId];
          delete perAssistantCustomization[targetId];
        }
        const next: PhoneSkinState = {
          ...s,
          globalSkinChosen: false,
          globalSkinId: DEFAULT_PHONE_SKIN_ID,
          globalCustomization: {},
          perAssistantSkinId,
          perAssistantCustomization,
          ...CLEAR_TRY_ON,
        };
        persisted = persistSkinState(next);
        return next;
      }
      if (!targetId) return { ...s, ...CLEAR_TRY_ON };
      perAssistantSkinId[targetId] = STANDARD_PHONE_SKIN_ID;
      delete perAssistantCustomization[targetId];
      const next: PhoneSkinState = {
        ...s,
        perAssistantSkinId,
        perAssistantCustomization,
        ...CLEAR_TRY_ON,
      };
      persisted = persistSkinState(next);
      return next;
    }
    const skin = getPhoneSkinById(draft.skinId);
    const cleanCustom = sanitizePhoneSkinCustomization(draft.customization);
    const installedIds = s.installedIds.includes(skin.id) ? s.installedIds : [...s.installedIds, skin.id];
    if (mode === "global") {
      const next: PhoneSkinState = { ...s, installedIds, globalSkinChosen: true,
        globalSkinId: skin.id, globalCustomization: cleanCustom, ...CLEAR_TRY_ON };
      persisted = persistSkinState(next);
      return next;
    }
    if (!targetId) return { ...s, ...CLEAR_TRY_ON };
    const perAssistantCustomization = { ...s.perAssistantCustomization };
    if (Object.keys(cleanCustom).length > 0) perAssistantCustomization[targetId] = cleanCustom;
    else delete perAssistantCustomization[targetId];
    const next: PhoneSkinState = {
      ...s,
      installedIds,
      perAssistantSkinId: { ...s.perAssistantSkinId, [targetId]: skin.id },
      perAssistantCustomization,
      ...CLEAR_TRY_ON,
    };
    persisted = persistSkinState(next);
    return next;
  });
  return persisted;
}

export function cancelPhoneSkinTryOn(): void {
  phoneSkinStore.set((s) => ({ ...s, ...CLEAR_TRY_ON }));
}

export function setTryOnPhoneSkin(skinId: string | null): void {
  phoneSkinStore.set((s) => ({ ...s, ...CLEAR_TRY_ON, tryOnSkinId: skinId }));
}

export function setGlobalDefaultPhoneSkin(skinId: string, customization?: PhoneSkinCustomization): void {
  const skin = getPhoneSkinById(skinId);
  phoneSkinStore.set((s) => {
    const installedIds = s.installedIds.includes(skin.id) ? s.installedIds : [...s.installedIds, skin.id];
    const next: PhoneSkinState = {
      ...s,
      installedIds,
      globalSkinChosen: true,
      globalSkinId: skin.id,
      globalCustomization: customization !== undefined ? sanitizePhoneSkinCustomization(customization) : {},
      ...CLEAR_TRY_ON,
    };
    persistSkinState(next);
    return next;
  });
}

export function setAssistantPhoneSkin(assistantId: string, skinId: string, customization?: PhoneSkinCustomization): void {
  const skin = getPhoneSkinById(skinId);
  phoneSkinStore.set((s) => {
    const installedIds = s.installedIds.includes(skin.id) ? s.installedIds : [...s.installedIds, skin.id];
    const perAssistantCustomization = { ...s.perAssistantCustomization };
    if (customization !== undefined) {
      const clean = sanitizePhoneSkinCustomization(customization);
      if (Object.keys(clean).length > 0) perAssistantCustomization[assistantId] = clean;
      else delete perAssistantCustomization[assistantId];
    } else {
      delete perAssistantCustomization[assistantId];
    }
    const next: PhoneSkinState = {
      ...s,
      installedIds,
      perAssistantSkinId: { ...s.perAssistantSkinId, [assistantId]: skin.id },
      perAssistantCustomization,
      ...CLEAR_TRY_ON,
    };
    persistSkinState(next);
    return next;
  });
}

export function clearAssistantPhoneSkinOverride(assistantId: string): void {
  phoneSkinStore.set((s) => {
    if (!(assistantId in s.perAssistantSkinId) && !(assistantId in s.perAssistantCustomization)) return s;
    const perAssistantSkinId = { ...s.perAssistantSkinId };
    const perAssistantCustomization = { ...s.perAssistantCustomization };
    delete perAssistantSkinId[assistantId];
    delete perAssistantCustomization[assistantId];
    const next: PhoneSkinState = { ...s, perAssistantSkinId, perAssistantCustomization, ...CLEAR_TRY_ON };
    persistSkinState(next);
    return next;
  });
}

export function uninstallPhoneSkin(skinId: string): void {
  if (skinId === DEFAULT_PHONE_SKIN_ID) return;
  phoneSkinStore.set((s) => {
    const installedIds = s.installedIds.filter((id) => id !== skinId);
    const globalSkinId = s.globalSkinId === skinId ? DEFAULT_PHONE_SKIN_ID : s.globalSkinId;
    const perAssistantSkinId: Record<string, string> = {};
    const perAssistantCustomization: Record<string, PhoneSkinCustomization> = {};
    for (const [k, v] of Object.entries(s.perAssistantSkinId)) {
      if (v !== skinId) {
        perAssistantSkinId[k] = v;
        if (s.perAssistantCustomization[k]) perAssistantCustomization[k] = s.perAssistantCustomization[k]!;
      }
    }
    const dropDraft = s.tryOnDraft?.skinId === skinId;
    const next: PhoneSkinState = {
      installedIds,
      globalSkinChosen: s.globalSkinId !== skinId && s.globalSkinChosen,
      globalSkinId,
      perAssistantSkinId,
      globalCustomization: s.globalSkinId === skinId ? {} : s.globalCustomization,
      perAssistantCustomization,
      tryOnSkinId: s.tryOnSkinId === skinId ? null : s.tryOnSkinId,
      tryOnTargetAssistantId: dropDraft ? null : s.tryOnTargetAssistantId,
      tryOnDraft: dropDraft ? null : s.tryOnDraft,
      tryOnHoldOriginal: dropDraft ? false : s.tryOnHoldOriginal,
    };
    persistSkinState(next);
    return next;
  });
}

export function buildPhoneSkinCssVars(
  skin: PhoneSkinDefinition,
  dark: boolean,
  customization?: PhoneSkinCustomization,
): CSSProperties {
  const pal = dark ? skin.dark : skin.light;
  const clean = sanitizePhoneSkinCustomization(customization);
  const finishOpt = getPhoneFrameFinishOption(clean.frameFinish);
  return {
    "--ap-shell": finishOpt ? (dark ? finishOpt.darkShell : finishOpt.lightShell) : pal.shell,
    "--ap-bezel": finishOpt ? (dark ? finishOpt.darkBezel : finishOpt.lightBezel) : pal.bezel,
    "--ap-screen": pal.screen, "--ap-surface-soft": pal.surfaceSoft, "--ap-line": pal.line, "--ap-highlight": pal.highlight,
    "--ap-ink": pal.ink, "--ap-muted": pal.muted, "--ap-online": pal.online, "--ap-online-soft": pal.onlineSoft,
    "--ap-unread": pal.unread, "--ap-unread-soft": pal.unreadSoft, "--ap-approval": pal.approval, "--ap-approval-soft": pal.approvalSoft,
    "--ap-badge-red": pal.badgeRed, "--ap-island-bg": pal.islandBg, "--ap-bubble-ext": pal.bubbleExt,
    "--ap-bubble-asst": pal.bubbleAsst, "--ap-bubble-asst-ink": pal.bubbleAsstInk,
    "--ap-bubble-owner": pal.bubbleOwner, "--ap-bubble-owner-ink": pal.bubbleOwnerInk,
    "--ap-accent-ring": clean.accentRing ?? pal.online, "--ap-shadow-near": pal.shadowNear, "--ap-shadow-far": pal.shadowFar,
  } as CSSProperties;
}
