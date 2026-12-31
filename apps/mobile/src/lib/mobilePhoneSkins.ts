/**
 * Pure-data Phone Skin registry, hardware frame finishes, per-assistant scoped Dress-Up try-on
 * store, WCAG AA contrast utilities, and isolated Phone OS thread/journal derivation helpers
 * for Mobile (Android & iOS).
 *
 * Strictly zero React Native runtime imports so every invariant runs directly in Node tests.
 */
import { create } from "zustand";
import type {
  AssistantItem, AssistantItemAttachment, AssistantMemoryNode, Reminder, TeaDecryptedMessage, TeaRoomSummary,
} from "@herdr-pocket/protocol";

export type MobilePhoneTabId = "messages" | "partners" | "memo" | "activity" | "sources" | "journal" | "dressup" | "dress";
export type MobilePhoneChannelId = "all" | "partner" | "feishu" | "wechat" | "qq" | "dingtalk" | "wecom";
export type MobilePhoneFrameFinish = "titanium-porcelain" | "ceramic-sky" | "carbon-cinnabar" | "brushed-brass" | "frosted-alloy";
export type MobilePhoneWallpaperId = "grid-blueprint" | "diagonal-stripe" | "corner-frame" | "star-dots" | "clean-matte";
export type MobilePhoneCharmId = "none" | "signal-tag" | "star-prism" | "gold-seal" | "frost-cube";

/** Unified 「随行电台」 tactical signal accents (every fg/bg pair mathematically WCAG AA). */
export const MOBILE_PHONE_SIGNALS = {
  lime: "#D7FA4B", limeInk: "#102629", orange: "#FF7028", orangeInk: "#102629",
  cyan: "#56E7D6", cyanInk: "#102629", petrolInk: "#102629", chalkInk: "#F1F6ED",
} as const;

export interface MobilePhoneWallpaper { id: MobilePhoneWallpaperId; code: string; name: string; tagline: string; patternKind: MobilePhoneWallpaperId; }
export interface MobilePhoneFinish {
  id: MobilePhoneFrameFinish; code: string; name: string; tagline: string;
  lightShell: string; lightBezel: string; lightSheen: string; darkShell: string; darkBezel: string; darkSheen: string;
  grainKind: "porcelain" | "enamel" | "carbon" | "brass" | "alloy";
}
export interface MobilePhoneCharm {
  id: MobilePhoneCharmId; code: string; name: string; tagline: string;
  icon: "minus-circle-outline" | "radar" | "star-four-points" | "seal-variant" | "cube-outline"; accentColor: string;
}

export const MOBILE_PHONE_WALLPAPERS: readonly MobilePhoneWallpaper[] = [
  { id: "grid-blueprint", code: "WP-01", name: "网格蓝图", tagline: "精密坐标网格与准星底纹", patternKind: "grid-blueprint" },
  { id: "diagonal-stripe", code: "WP-02", name: "斜纹流光", tagline: "工业斜切警示高光线条", patternKind: "diagonal-stripe" },
  { id: "corner-frame", code: "WP-03", name: "角标框线", tagline: "取景器四角双轨定位框", patternKind: "corner-frame" },
  { id: "star-dots", code: "WP-04", name: "星轨点阵", tagline: "轻盈低噪精密微光点阵", patternKind: "star-dots" },
  { id: "clean-matte", code: "WP-05", name: "素雅磨砂", tagline: "极简无纹理哑光纯净底面", patternKind: "clean-matte" },
];

export const MOBILE_PHONE_FINISHES: readonly MobilePhoneFinish[] = [
  { id: "titanium-porcelain", code: "FM-01", name: "钛瓷亮银", tagline: "雾钛瓷面配深油绿结构倒角", lightShell: "#DCE5DF", lightBezel: "#102629", lightSheen: "rgba(255,255,255,0.78)", darkShell: "#0F2024", darkBezel: "#4E7278", darkSheen: "rgba(215,250,75,0.22)", grainKind: "porcelain" },
  { id: "ceramic-sky", code: "FM-02", name: "天青釉瓷", tagline: "通透天青瓷釉配深海蓝硬边", lightShell: "#CFE6F6", lightBezel: "#11324D", lightSheen: "rgba(255,255,255,0.82)", darkShell: "#0C1B2B", darkBezel: "#3E729E", darkSheen: "rgba(90,200,250,0.26)", grainKind: "enamel" },
  { id: "carbon-cinnabar", code: "FM-03", name: "哑光碳纤", tagline: "曜石雾面炭黑与朱砂锋锐棱线", lightShell: "#22242C", lightBezel: "#14161D", lightSheen: "rgba(255,112,40,0.34)", darkShell: "#111319", darkBezel: "#6A3443", darkSheen: "rgba(255,122,147,0.28)", grainKind: "carbon" },
  { id: "brushed-brass", code: "FM-04", name: "拉丝流金", tagline: "象牙瓷底与细拉丝香槟金框", lightShell: "#EAE0CB", lightBezel: "#3A2C16", lightSheen: "rgba(255,250,235,0.78)", darkShell: "#17130D", darkBezel: "#7A633C", darkSheen: "rgba(244,198,110,0.28)", grainKind: "brass" },
  { id: "frosted-alloy", code: "FM-05", name: "霜银合金", tagline: "冰银阳极喷砂合金与冷青边缘", lightShell: "#D5E8F2", lightBezel: "#133142", lightSheen: "rgba(255,255,255,0.80)", darkShell: "#0D1B24", darkBezel: "#3E6E8A", darkSheen: "rgba(86,231,214,0.28)", grainKind: "alloy" },
];

export const MOBILE_PHONE_CHARMS: readonly MobilePhoneCharm[] = [
  { id: "none", code: "CH-00", name: "无挂件", tagline: "保持机身边缘利落纯粹", icon: "minus-circle-outline", accentColor: "#425958" },
  { id: "signal-tag", code: "CH-01", name: "信号铭牌", tagline: "高频通讯金属铭牌吊坠", icon: "radar", accentColor: "#0E5E63" },
  { id: "star-prism", code: "CH-02", name: "棱镜星坠", tagline: "多面体折射星芒挂饰", icon: "star-four-points", accentColor: "#03649A" },
  { id: "gold-seal", code: "CH-03", name: "流金印章", tagline: "拉丝香槟金徽记吊牌", icon: "seal-variant", accentColor: "#824C06" },
  { id: "frost-cube", code: "CH-04", name: "冰晶方徽", tagline: "冷银几何方块挂饰", icon: "cube-outline", accentColor: "#0B6982" },
];

export interface MobilePhoneSkinPalette {
  shell: string; bezel: string; screen: string; surfaceSoft: string; line: string; frameBorder: string; hardShadow: string; sheen: string; watermark: string;
  ink: string; muted: string; online: string; onlineSoft: string; unread: string; unreadSoft: string; approval: string; approvalSoft: string; badgeRed: string;
  islandBg: string; bubbleExt: string; bubbleAsst: string; bubbleAsstInk: string; bubbleOwner: string; bubbleOwnerInk: string; accentRing: string;
  wallpaperId: MobilePhoneWallpaperId; charmId: MobilePhoneCharmId; frameFinish: MobilePhoneFrameFinish;
}
export interface MobilePhoneSkin { id: string; code: string; name: string; tagline: string; frameFinishLabel: string; light: MobilePhoneSkinPalette; dark: MobilePhoneSkinPalette; }

export const DEFAULT_MOBILE_PHONE_SKIN_ID = "mist-porcelain";

/** Approved factory-default Light/Dark palettes (applied ONLY when user has not explicitly picked `AT-01..05`). */
export const MOBILE_PHONE_DEFAULT_LIGHT_PALETTE: MobilePhoneSkinPalette = {
  shell: "#F5F7FA", bezel: "#A9B4C2", screen: "#FFFFFF", surfaceSoft: "#F8FAFC", line: "#E2E7EE",
  frameBorder: "#D8DEE7", hardShadow: "#C7D0DB", sheen: "rgba(255,255,255,0.96)", watermark: "rgba(20,24,31,0.04)",
  ink: "#14181F", muted: "#526073", online: "#6552A0", onlineSoft: "#F0EDFA",
  unread: "#A94316", unreadSoft: "#FFF1DF", approval: "#92550B", approvalSoft: "#FFF3DD",
  badgeRed: "#B43A21", islandBg: "#FFFFFF", bubbleExt: "#F8FAFC", bubbleAsst: "#F0EDFA",
  bubbleAsstInk: "#14181F", bubbleOwner: "#231F31", bubbleOwnerInk: "#F8FAFC", accentRing: "#6552A0",
  wallpaperId: "clean-matte", charmId: "none", frameFinish: "titanium-porcelain",
};

export const MOBILE_PHONE_DEFAULT_DARK_PALETTE: MobilePhoneSkinPalette = {
  shell: "#161A20", bezel: "#424D5B", screen: "#10141A", surfaceSoft: "#191F28", line: "#2B333F",
  frameBorder: "#262F3A", hardShadow: "#090D12", sheen: "rgba(240,247,255,0.16)", watermark: "rgba(241,245,249,0.04)",
  ink: "#F1F5F9", muted: "#AEBAC9", online: "#C8B8F6", onlineSoft: "#302A43",
  unread: "#FFC19D", unreadSoft: "#422B21", approval: "#FFCE84", approvalSoft: "#352A1E",
  badgeRed: "#FF9C7E", islandBg: "#10141A", bubbleExt: "#191F28", bubbleAsst: "#302A43",
  bubbleAsstInk: "#F1F5F9", bubbleOwner: "#ECE7F8", bubbleOwnerInk: "#211C30", accentRing: "#C8B8F6",
  wallpaperId: "clean-matte", charmId: "none", frameFinish: "titanium-porcelain",
};

export const MOBILE_PHONE_SKINS: readonly MobilePhoneSkin[] = [
  {
    id: "mist-porcelain", code: "AT-01", name: "云瓷晴空", tagline: "雾钛白瓷机身配荧青信号条，利落通透", frameFinishLabel: "钛瓷亮银",
    light: {
      shell: "#DCE5DF", bezel: "#102629", screen: "#F2F6F3", surfaceSoft: "#E2E9E4", line: "#9EB2AC",
      frameBorder: "#102629", hardShadow: "#102629", sheen: "rgba(255,255,255,0.78)", watermark: "rgba(16,38,41,0.085)",
      ink: "#102629", muted: "#425958", online: "#0E5E63", onlineSoft: "rgba(14,94,99,0.12)",
      unread: "#B83C00", unreadSoft: "rgba(255,112,40,0.16)", approval: "#8C4B00", approvalSoft: "rgba(140,75,0,0.14)",
      badgeRed: "#C42B1C", islandBg: "#102629", bubbleExt: "#E2E9E4", bubbleAsst: "#D7FA4B",
      bubbleAsstInk: "#102629", bubbleOwner: "#102629", bubbleOwnerInk: "#F1F6ED", accentRing: "#0E5E63",
      wallpaperId: "grid-blueprint", charmId: "signal-tag", frameFinish: "titanium-porcelain",
    },
    dark: {
      shell: "#0F2024", bezel: "#4E7278", screen: "#172D31", surfaceSoft: "#1F393F", line: "#3A5C63",
      frameBorder: "#4E7278", hardShadow: "#071214", sheen: "rgba(215,250,75,0.22)", watermark: "rgba(241,246,237,0.07)",
      ink: "#F1F6ED", muted: "#A9BFBA", online: "#56E7D6", onlineSoft: "rgba(86,231,214,0.16)",
      unread: "#D7FA4B", unreadSoft: "rgba(215,250,75,0.16)", approval: "#FFB85C", approvalSoft: "rgba(255,184,92,0.16)",
      badgeRed: "#D63649", islandBg: "#091518", bubbleExt: "#234047", bubbleAsst: "#D7FA4B",
      bubbleAsstInk: "#102629", bubbleOwner: "#56E7D6", bubbleOwnerInk: "#102629", accentRing: "#D7FA4B",
      wallpaperId: "grid-blueprint", charmId: "signal-tag", frameFinish: "titanium-porcelain",
    },
  },
  {
    id: "warm-terracotta", code: "AT-02", name: "晴空物语", tagline: "天青釉瓷外壳配碧海蓝气泡，元气轻盈", frameFinishLabel: "天青釉瓷",
    light: {
      shell: "#CFE6F6", bezel: "#11324D", screen: "#F3F9FD", surfaceSoft: "#E1EFFA", line: "#99C0DF",
      frameBorder: "#11324D", hardShadow: "#11324D", sheen: "rgba(255,255,255,0.82)", watermark: "rgba(14,36,56,0.08)",
      ink: "#0E2438", muted: "#3A5772", online: "#03649A", onlineSoft: "rgba(3,100,154,0.12)",
      unread: "#B53B08", unreadSoft: "rgba(181,59,8,0.14)", approval: "#8E4B00", approvalSoft: "rgba(142,75,0,0.13)",
      badgeRed: "#C4253B", islandBg: "#0E2438", bubbleExt: "#E1EFFA", bubbleAsst: "#03649A",
      bubbleAsstInk: "#F5FBFF", bubbleOwner: "#11324D", bubbleOwnerInk: "#F5FBFF", accentRing: "#03649A",
      wallpaperId: "star-dots", charmId: "star-prism", frameFinish: "ceramic-sky",
    },
    dark: {
      shell: "#0C1B2B", bezel: "#3E729E", screen: "#122436", surfaceSoft: "#193148", line: "#2D5174",
      frameBorder: "#3E729E", hardShadow: "#06101B", sheen: "rgba(90,200,250,0.26)", watermark: "rgba(238,246,255,0.07)",
      ink: "#EEF6FF", muted: "#9DBCD9", online: "#5AC8FA", onlineSoft: "rgba(90,200,250,0.16)",
      unread: "#D7FA4B", unreadSoft: "rgba(215,250,75,0.15)", approval: "#FFC266", approvalSoft: "rgba(255,194,102,0.16)",
      badgeRed: "#D63649", islandBg: "#07111C", bubbleExt: "#1D3852", bubbleAsst: "#56E7D6",
      bubbleAsstInk: "#0E2438", bubbleOwner: "#D7FA4B", bubbleOwnerInk: "#0E2438", accentRing: "#5AC8FA",
      wallpaperId: "star-dots", charmId: "star-prism", frameFinish: "ceramic-sky",
    },
  },
  {
    id: "midnight-bamboo", code: "AT-03", name: "朱砂碳纤", tagline: "哑光碳纤机甲框配朱砂高对比信标，锐利锋芒", frameFinishLabel: "哑光碳纤",
    light: {
      shell: "#22242C", bezel: "#14161D", screen: "#F5F6F8", surfaceSoft: "#E6E8EE", line: "#AFB4C2",
      frameBorder: "#14161D", hardShadow: "#14161D", sheen: "rgba(255,112,40,0.34)", watermark: "rgba(20,22,29,0.08)",
      ink: "#14161D", muted: "#4A4E5D", online: "#B91C3C", onlineSoft: "rgba(185,28,60,0.12)",
      unread: "#9B1C31", unreadSoft: "rgba(155,28,49,0.12)", approval: "#8C4B00", approvalSoft: "rgba(140,75,0,0.13)",
      badgeRed: "#BE123C", islandBg: "#12141B", bubbleExt: "#E6E8EE", bubbleAsst: "#BE123C",
      bubbleAsstInk: "#FFFFFF", bubbleOwner: "#181A22", bubbleOwnerInk: "#F5F6F8", accentRing: "#BE123C",
      wallpaperId: "diagonal-stripe", charmId: "signal-tag", frameFinish: "carbon-cinnabar",
    },
    dark: {
      shell: "#111319", bezel: "#6A3443", screen: "#161820", surfaceSoft: "#20232E", line: "#3A3F52",
      frameBorder: "#6A3443", hardShadow: "#06070A", sheen: "rgba(255,122,147,0.28)", watermark: "rgba(244,245,248,0.065)",
      ink: "#F4F5F8", muted: "#A8AEBE", online: "#FF7A93", onlineSoft: "rgba(255,122,147,0.16)",
      unread: "#D7FA4B", unreadSoft: "rgba(215,250,75,0.15)", approval: "#FFC266", approvalSoft: "rgba(255,194,102,0.16)",
      badgeRed: "#D63649", islandBg: "#090A0E", bubbleExt: "#252936", bubbleAsst: "#FF7028",
      bubbleAsstInk: "#14161D", bubbleOwner: "#D7FA4B", bubbleOwnerInk: "#14161D", accentRing: "#FF7A93",
      wallpaperId: "diagonal-stripe", charmId: "signal-tag", frameFinish: "carbon-cinnabar",
    },
  },
  {
    id: "starlight-brass", code: "AT-04", name: "晨曦流金", tagline: "象牙瓷面配拉丝香槟金框线，典雅沉稳", frameFinishLabel: "拉丝流金",
    light: {
      shell: "#EAE0CB", bezel: "#3A2C16", screen: "#FAF7F0", surfaceSoft: "#EFE7D8", line: "#C6B493",
      frameBorder: "#3A2C16", hardShadow: "#2A2114", sheen: "rgba(255,250,235,0.78)", watermark: "rgba(36,28,15,0.08)",
      ink: "#241C0F", muted: "#594A34", online: "#824C06", onlineSoft: "rgba(130,76,6,0.12)",
      unread: "#9E3B04", unreadSoft: "rgba(158,59,4,0.12)", approval: "#824C06", approvalSoft: "rgba(130,76,6,0.12)",
      badgeRed: "#C4253B", islandBg: "#20180D", bubbleExt: "#EFE7D8", bubbleAsst: "#824C06",
      bubbleAsstInk: "#FFFDF8", bubbleOwner: "#2A2114", bubbleOwnerInk: "#FAF7F0", accentRing: "#824C06",
      wallpaperId: "corner-frame", charmId: "gold-seal", frameFinish: "brushed-brass",
    },
    dark: {
      shell: "#17130D", bezel: "#7A633C", screen: "#1E1912", surfaceSoft: "#292218", line: "#4B3E2B",
      frameBorder: "#7A633C", hardShadow: "#0A0805", sheen: "rgba(244,198,110,0.28)", watermark: "rgba(247,241,228,0.065)",
      ink: "#F7F1E4", muted: "#C2B49A", online: "#F4C66E", onlineSoft: "rgba(244,198,110,0.16)",
      unread: "#D7FA4B", unreadSoft: "rgba(215,250,75,0.15)", approval: "#FFB85C", approvalSoft: "rgba(255,184,92,0.16)",
      badgeRed: "#D63649", islandBg: "#0C0905", bubbleExt: "#30281C", bubbleAsst: "#F4C66E",
      bubbleAsstInk: "#1E1912", bubbleOwner: "#D7FA4B", bubbleOwnerInk: "#1E1912", accentRing: "#F4C66E",
      wallpaperId: "corner-frame", charmId: "gold-seal", frameFinish: "brushed-brass",
    },
  },
  {
    id: "glacier-frost", code: "AT-05", name: "极光冰晶", tagline: "霜银喷砂合金配冰青光脉，清冽冷峻", frameFinishLabel: "霜银合金",
    light: {
      shell: "#D5E8F2", bezel: "#133142", screen: "#F2F9FC", surfaceSoft: "#E0EEF5", line: "#9EC2D6",
      frameBorder: "#133142", hardShadow: "#133142", sheen: "rgba(255,255,255,0.80)", watermark: "rgba(15,36,48,0.08)",
      ink: "#0F2430", muted: "#3C596B", online: "#0B6982", onlineSoft: "rgba(11,105,130,0.12)",
      unread: "#B03D06", unreadSoft: "rgba(176,61,6,0.13)", approval: "#8C4B00", approvalSoft: "rgba(140,75,0,0.13)",
      badgeRed: "#C4253B", islandBg: "#0D202C", bubbleExt: "#E0EEF5", bubbleAsst: "#0B6982",
      bubbleAsstInk: "#F5FBFE", bubbleOwner: "#133142", bubbleOwnerInk: "#F5FBFE", accentRing: "#0B6982",
      wallpaperId: "clean-matte", charmId: "frost-cube", frameFinish: "frosted-alloy",
    },
    dark: {
      shell: "#0D1B24", bezel: "#3E6E8A", screen: "#13242F", surfaceSoft: "#1B313F", line: "#315469",
      frameBorder: "#3E6E8A", hardShadow: "#060D12", sheen: "rgba(86,231,214,0.28)", watermark: "rgba(237,247,252,0.07)",
      ink: "#EDF7FC", muted: "#9ABBD0", online: "#56E7D6", onlineSoft: "rgba(86,231,214,0.16)",
      unread: "#D7FA4B", unreadSoft: "rgba(215,250,75,0.15)", approval: "#FFC266", approvalSoft: "rgba(255,194,102,0.16)",
      badgeRed: "#D63649", islandBg: "#071016", bubbleExt: "#203949", bubbleAsst: "#56E7D6",
      bubbleAsstInk: "#0F2430", bubbleOwner: "#D7FA4B", bubbleOwnerInk: "#0F2430", accentRing: "#56E7D6",
      wallpaperId: "clean-matte", charmId: "frost-cube", frameFinish: "frosted-alloy",
    },
  },
];

export interface MobilePhoneCustomLook {
  skinId?: string;
  wallpaperId?: MobilePhoneWallpaperId;
  finishId?: MobilePhoneFrameFinish;
  charmId?: MobilePhoneCharmId;
}

export interface MobilePhoneSkinState {
  /** False on clean first launch so factory-default tokens apply without resetting explicit `AT-01..05` choices. */
  globalSkinChosen: boolean;
  globalSkinId: string;
  perAssistantSkinId: Record<string, string>;
  perAssistantCustom: Record<string, MobilePhoneCustomLook>;
  /** Strictly scoped to one assistant so switching assistants never leaks try-on visuals. */
  tryOnTargetAssistantId: string | null;
  tryOnSkinId: string | null;
  tryOnWallpaperId: MobilePhoneWallpaperId | null;
  tryOnFinishId: MobilePhoneFrameFinish | null;
  tryOnCharmId: MobilePhoneCharmId | null;
  tryOnHoldOriginal: boolean;
  setGlobalSkin: (skinId: string) => void;
  setAssistantSkin: (assistantId: string, skinId: string) => void;
  clearAssistantSkin: (assistantId: string) => Promise<boolean>;
  resetAssistantSkin: (assistantId: string) => Promise<boolean>;
  setAssistantCustom: (assistantId: string, patch: MobilePhoneCustomLook) => void;
  startTryOn: (assistantId: string, initial?: MobilePhoneCustomLook) => void;
  updateTryOn: (patch: { skinId?: string | null; wallpaperId?: MobilePhoneWallpaperId | null; finishId?: MobilePhoneFrameFinish | null; charmId?: MobilePhoneCharmId | null; holdOriginal?: boolean }) => void;
  setTryOnHoldOriginal: (hold: boolean) => void;
  commitTryOn: (scope: "assistant" | "global") => Promise<boolean>;
  cancelTryOn: () => void;
}

export function getMobilePhoneSkinById(id: string | null | undefined): MobilePhoneSkin { return MOBILE_PHONE_SKINS.find((s) => s.id === id) ?? MOBILE_PHONE_SKINS[0]!; }
export function getMobilePhoneWallpaperById(id: string | null | undefined): MobilePhoneWallpaper { return MOBILE_PHONE_WALLPAPERS.find((w) => w.id === id) ?? MOBILE_PHONE_WALLPAPERS[0]!; }
export function getMobilePhoneFinishById(id: string | null | undefined): MobilePhoneFinish { return MOBILE_PHONE_FINISHES.find((f) => f.id === id) ?? MOBILE_PHONE_FINISHES[0]!; }
export function getMobilePhoneCharmById(id: string | null | undefined): MobilePhoneCharm { return MOBILE_PHONE_CHARMS.find((c) => c.id === id) ?? MOBILE_PHONE_CHARMS[0]!; }

type ResolvableSkinState = Pick<MobilePhoneSkinState, "globalSkinId" | "perAssistantSkinId"> &
  Partial<Pick<MobilePhoneSkinState, "globalSkinChosen" | "perAssistantCustom" | "tryOnTargetAssistantId" | "tryOnSkinId" | "tryOnWallpaperId" | "tryOnFinishId" | "tryOnCharmId" | "tryOnHoldOriginal">>;

export function resolveMobilePhoneSkin(assistantId: string, state: ResolvableSkinState): MobilePhoneSkin {
  if (state.tryOnTargetAssistantId === assistantId && state.tryOnHoldOriginal !== true && typeof state.tryOnSkinId === "string" && state.tryOnSkinId.length > 0) return getMobilePhoneSkinById(state.tryOnSkinId);
  const customSkin = state.perAssistantCustom?.[assistantId]?.skinId;
  if (customSkin) return getMobilePhoneSkinById(customSkin);
  const override = state.perAssistantSkinId[assistantId];
  return getMobilePhoneSkinById(override || state.globalSkinId);
}

export interface MobilePhoneResolvedAppearance {
  skin: MobilePhoneSkin; wallpaper: MobilePhoneWallpaper; finish: MobilePhoneFinish; charm: MobilePhoneCharm;
  isTryingOn: boolean; isHoldingOriginal: boolean; hasOverride: boolean; isFactoryDefault: boolean;
}

export const STANDARD_MOBILE_PHONE_SKIN_ID = "standard";

export function resolveMobilePhoneAppearance(assistantId: string, state: ResolvableSkinState): MobilePhoneResolvedAppearance {
  const isTryingOn = state.tryOnTargetAssistantId === assistantId;
  const isHoldingOriginal = isTryingOn && state.tryOnHoldOriginal === true;
  const skin = resolveMobilePhoneSkin(assistantId, state);
  const saved = state.perAssistantCustom?.[assistantId];
  const savedSkinId = state.perAssistantSkinId[assistantId];
  const wallpaperId = isTryingOn && !isHoldingOriginal && state.tryOnWallpaperId ? state.tryOnWallpaperId : (saved?.wallpaperId ?? skin.light.wallpaperId);
  const finishId = isTryingOn && !isHoldingOriginal && state.tryOnFinishId ? state.tryOnFinishId : (saved?.finishId ?? skin.light.frameFinish);
  const charmId = isTryingOn && !isHoldingOriginal && state.tryOnCharmId ? state.tryOnCharmId : (saved?.charmId ?? skin.light.charmId);
  const hasOverride = Boolean(savedSkinId || saved?.skinId || saved?.wallpaperId || saved?.finishId || saved?.charmId);
  const globalExplicit = state.globalSkinChosen === true || state.globalSkinId !== DEFAULT_MOBILE_PHONE_SKIN_ID;
  const savedIsFactoryDefault = savedSkinId === STANDARD_MOBILE_PHONE_SKIN_ID ? true : hasOverride ? false : !globalExplicit;
  const isFactoryDefault = isTryingOn && !isHoldingOriginal ? state.tryOnSkinId === STANDARD_MOBILE_PHONE_SKIN_ID : savedIsFactoryDefault;
  return {
    skin,
    wallpaper: getMobilePhoneWallpaperById(wallpaperId),
    finish: getMobilePhoneFinishById(finishId),
    charm: getMobilePhoneCharmById(charmId),
    isTryingOn,
    isHoldingOriginal,
    hasOverride,
    isFactoryDefault,
  };
}

/** Applies factory-default tokens on uncustomized first launch, or chosen hardware finish + explicit skin palette. */
export function resolveMobilePhoneEffectivePalette(
  appearance: Pick<MobilePhoneResolvedAppearance, "skin" | "finish"> & Partial<Pick<MobilePhoneResolvedAppearance, "isFactoryDefault">>,
  isDark: boolean,
): MobilePhoneSkinPalette {
  if (appearance.isFactoryDefault) {
    return isDark ? MOBILE_PHONE_DEFAULT_DARK_PALETTE : MOBILE_PHONE_DEFAULT_LIGHT_PALETTE;
  }
  const base = isDark ? appearance.skin.dark : appearance.skin.light;
  return {
    ...base,
    shell: isDark ? appearance.finish.darkShell : appearance.finish.lightShell,
    bezel: isDark ? appearance.finish.darkBezel : appearance.finish.lightBezel,
    sheen: isDark ? appearance.finish.darkSheen : appearance.finish.lightSheen,
    frameFinish: appearance.finish.id,
  };
}

const EMPTY_TRY_ON = {
  tryOnTargetAssistantId: null as string | null,
  tryOnSkinId: null as string | null,
  tryOnWallpaperId: null as MobilePhoneWallpaperId | null,
  tryOnFinishId: null as MobilePhoneFrameFinish | null,
  tryOnCharmId: null as MobilePhoneCharmId | null,
  tryOnHoldOriginal: false,
};

function dropAssistantOverride(s: MobilePhoneSkinState, assistantId: string) {
  const nextSkin = { ...s.perAssistantSkinId };
  delete nextSkin[assistantId];
  const nextCustom = { ...s.perAssistantCustom };
  delete nextCustom[assistantId];
  return { perAssistantSkinId: nextSkin, perAssistantCustom: nextCustom, ...(s.tryOnTargetAssistantId === assistantId ? EMPTY_TRY_ON : {}) };
}

interface MobileSkinStorageLike { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void>; }
interface MobileSettingsLike {
  getState(): { server?: string; deviceId?: string };
  subscribe(fn: (s: { server?: string; deviceId?: string }, p: { server?: string; deviceId?: string }) => void): () => void;
}
function loadMobileSkinStorage(): MobileSkinStorageLike | null {
  try {
    if (typeof require !== "function") return null;
    const m = require("@react-native-async-storage/async-storage") as { default?: MobileSkinStorageLike } & Partial<MobileSkinStorageLike>;
    const c = m?.default ?? m;
    return typeof c?.getItem === "function" && typeof c?.setItem === "function" ? (c as MobileSkinStorageLike) : null;
  } catch { return null; }
}
function loadMobileSettingsStore(): MobileSettingsLike | null {
  try {
    if (typeof require !== "function") return null;
    const m = require("./store") as { useSettings?: MobileSettingsLike };
    return typeof m?.useSettings?.getState === "function" && typeof m?.useSettings?.subscribe === "function" ? m.useSettings : null;
  } catch { return null; }
}
let mobileSkinStorage: MobileSkinStorageLike | null = loadMobileSkinStorage();
let mobileSettingsStore: MobileSettingsLike | null = loadMobileSettingsStore();

const MOBILE_SKIN_STORAGE_KEY = "herdr-pocket-mobile-phone-skins-v1";
type PersistedMobileSkinSlice = Pick<MobilePhoneSkinState, "globalSkinChosen" | "globalSkinId" | "perAssistantSkinId" | "perAssistantCustom">;
const EMPTY_PERSISTED_SKIN: PersistedMobileSkinSlice = { globalSkinChosen: false, globalSkinId: DEFAULT_MOBILE_PHONE_SKIN_ID, perAssistantSkinId: {}, perAssistantCustom: {} };
function mobileSkinStorageKey(): string {
  const { server, deviceId } = mobileSettingsStore?.getState() ?? {};
  return server || deviceId ? `${MOBILE_SKIN_STORAGE_KEY}:${server ?? ""}|${deviceId ?? ""}` : MOBILE_SKIN_STORAGE_KEY;
}
function parsePersistedMobileSkin(raw: string | null): PersistedMobileSkinSlice {
  if (!raw) return { ...EMPTY_PERSISTED_SKIN, perAssistantSkinId: {}, perAssistantCustom: {} };
  try {
    const p = JSON.parse(raw) as Partial<PersistedMobileSkinSlice>;
    const validSkins = new Set(MOBILE_PHONE_SKINS.map((s) => s.id));
    const validWp = new Set<string>(MOBILE_PHONE_WALLPAPERS.map((w) => w.id));
    const validFin = new Set<string>(MOBILE_PHONE_FINISHES.map((f) => f.id));
    const validCh = new Set<string>(MOBILE_PHONE_CHARMS.map((c) => c.id));
    const globalSkinId = typeof p.globalSkinId === "string" && validSkins.has(p.globalSkinId) ? p.globalSkinId : DEFAULT_MOBILE_PHONE_SKIN_ID;
    const perAssistantSkinId: Record<string, string> = {};
    if (p.perAssistantSkinId && typeof p.perAssistantSkinId === "object") {
      for (const [k, v] of Object.entries(p.perAssistantSkinId)) if (typeof v === "string" && (v === STANDARD_MOBILE_PHONE_SKIN_ID || validSkins.has(v))) perAssistantSkinId[k] = v;
    }
    const perAssistantCustom: Record<string, MobilePhoneCustomLook> = {};
    if (p.perAssistantCustom && typeof p.perAssistantCustom === "object") {
      for (const [k, v] of Object.entries(p.perAssistantCustom)) {
        if (!v || typeof v !== "object") continue;
        const entry: MobilePhoneCustomLook = {};
        if (typeof v.skinId === "string" && validSkins.has(v.skinId)) entry.skinId = v.skinId;
        if (typeof v.wallpaperId === "string" && validWp.has(v.wallpaperId)) entry.wallpaperId = v.wallpaperId;
        if (typeof v.finishId === "string" && validFin.has(v.finishId)) entry.finishId = v.finishId;
        if (typeof v.charmId === "string" && validCh.has(v.charmId)) entry.charmId = v.charmId;
        if (Object.keys(entry).length > 0) perAssistantCustom[k] = entry;
      }
    }
    return { globalSkinChosen: Boolean(p.globalSkinChosen), globalSkinId, perAssistantSkinId, perAssistantCustom };
  } catch { return { ...EMPTY_PERSISTED_SKIN, perAssistantSkinId: {}, perAssistantCustom: {} }; }
}
interface MobileSkinPendingDeltas {
  global?: { chosen: boolean; id: string };
  setSkin: Record<string, string>; delSkin: Set<string>;
  setCustom: Record<string, MobilePhoneCustomLook>; delCustom: Set<string>;
}
let mobileSkinEpoch = 0;
let hydratedSkinKey: string | null = null;
let pendingHydrateKey: string | null = null;
let pendingHydrateDone: Promise<boolean> | null = null;
let pendingSkinDeltas: MobileSkinPendingDeltas | null = null;
let lastMobileSkinPersist: Promise<boolean> = Promise.resolve(true);

function writeMobileSkinSlice(key: string, slice: PersistedMobileSkinSlice): Promise<boolean> {
  if (!mobileSkinStorage) return Promise.resolve(true);
  const payload = JSON.stringify({ globalSkinChosen: slice.globalSkinChosen, globalSkinId: slice.globalSkinId, perAssistantSkinId: slice.perAssistantSkinId, perAssistantCustom: slice.perAssistantCustom });
  return mobileSkinStorage.setItem(key, payload).then(() => true, () => false);
}
function mergePendingSkinDeltas(base: PersistedMobileSkinSlice, d: MobileSkinPendingDeltas | null): PersistedMobileSkinSlice {
  if (!d) return base;
  const perAssistantSkinId = { ...base.perAssistantSkinId };
  for (const k of d.delSkin) delete perAssistantSkinId[k];
  Object.assign(perAssistantSkinId, d.setSkin);
  const perAssistantCustom = { ...base.perAssistantCustom };
  for (const k of d.delCustom) delete perAssistantCustom[k];
  Object.assign(perAssistantCustom, d.setCustom);
  return { globalSkinChosen: d.global ? d.global.chosen : base.globalSkinChosen, globalSkinId: d.global ? d.global.id : base.globalSkinId, perAssistantSkinId, perAssistantCustom };
}
function recordPendingDelta(delta: { global?: { chosen: boolean; id: string }; target?: string; skin?: string | null; custom?: MobilePhoneCustomLook | null }): void {
  if (!pendingSkinDeltas) pendingSkinDeltas = { setSkin: {}, delSkin: new Set(), setCustom: {}, delCustom: new Set() };
  if (delta.global) pendingSkinDeltas.global = delta.global;
  if (delta.target) {
    if (delta.skin === null) { delete pendingSkinDeltas.setSkin[delta.target]; pendingSkinDeltas.delSkin.add(delta.target); }
    else if (delta.skin !== undefined) { pendingSkinDeltas.delSkin.delete(delta.target); pendingSkinDeltas.setSkin[delta.target] = delta.skin; }
    if (delta.custom === null) { delete pendingSkinDeltas.setCustom[delta.target]; pendingSkinDeltas.delCustom.add(delta.target); }
    else if (delta.custom !== undefined) { pendingSkinDeltas.delCustom.delete(delta.target); pendingSkinDeltas.setCustom[delta.target] = delta.custom; }
  }
}
function commitMobileSkin(s: MobilePhoneSkinState, patch: Partial<MobilePhoneSkinState>, delta: { global?: { chosen: boolean; id: string }; target?: string; skin?: string | null; custom?: MobilePhoneCustomLook | null }): Partial<MobilePhoneSkinState> {
  const key = mobileSkinStorageKey();
  if (mobileSkinStorage && hydratedSkinKey !== key && pendingHydrateKey === key && pendingHydrateDone) {
    recordPendingDelta(delta);
    lastMobileSkinPersist = pendingHydrateDone;
    return patch;
  }
  const next: PersistedMobileSkinSlice = {
    globalSkinChosen: patch.globalSkinChosen ?? s.globalSkinChosen,
    globalSkinId: patch.globalSkinId ?? s.globalSkinId,
    perAssistantSkinId: patch.perAssistantSkinId ?? s.perAssistantSkinId,
    perAssistantCustom: patch.perAssistantCustom ?? s.perAssistantCustom,
  };
  lastMobileSkinPersist = writeMobileSkinSlice(key, next);
  return patch;
}

export const useMobilePhoneSkins = create<MobilePhoneSkinState>((set) => ({
  ...EMPTY_PERSISTED_SKIN,
  perAssistantSkinId: {},
  perAssistantCustom: {},
  ...EMPTY_TRY_ON,

  setGlobalSkin: (skinId) => set((s) => { const id = getMobilePhoneSkinById(skinId).id; return commitMobileSkin(s, { globalSkinChosen: true, globalSkinId: id }, { global: { chosen: true, id } }); }),
  setAssistantSkin: (assistantId, skinId) => set((s) => {
    const normalized = getMobilePhoneSkinById(skinId).id;
    const entry = { ...(s.perAssistantCustom[assistantId] ?? {}), skinId: normalized };
    return commitMobileSkin(s, { perAssistantSkinId: { ...s.perAssistantSkinId, [assistantId]: normalized }, perAssistantCustom: { ...s.perAssistantCustom, [assistantId]: entry } }, { target: assistantId, skin: normalized, custom: entry });
  }),
  clearAssistantSkin: (assistantId) => { set((s) => commitMobileSkin(s, dropAssistantOverride(s, assistantId), { target: assistantId, skin: null, custom: null })); return lastMobileSkinPersist; },
  resetAssistantSkin: (assistantId) => { set((s) => commitMobileSkin(s, dropAssistantOverride(s, assistantId), { target: assistantId, skin: null, custom: null })); return lastMobileSkinPersist; },
  setAssistantCustom: (assistantId, patch) => set((s) => {
    const prev = s.perAssistantCustom[assistantId] ?? {};
    const nextSkinId = patch.skinId ? getMobilePhoneSkinById(patch.skinId).id : prev.skinId;
    const entry: MobilePhoneCustomLook = { ...prev, ...(nextSkinId ? { skinId: nextSkinId } : {}), ...(patch.wallpaperId ? { wallpaperId: getMobilePhoneWallpaperById(patch.wallpaperId).id } : {}), ...(patch.finishId ? { finishId: getMobilePhoneFinishById(patch.finishId).id } : {}), ...(patch.charmId ? { charmId: getMobilePhoneCharmById(patch.charmId).id } : {}) };
    return commitMobileSkin(s, { perAssistantCustom: { ...s.perAssistantCustom, [assistantId]: entry }, ...(nextSkinId ? { perAssistantSkinId: { ...s.perAssistantSkinId, [assistantId]: nextSkinId } } : {}) }, { target: assistantId, ...(nextSkinId ? { skin: nextSkinId } : {}), custom: entry });
  }),
  startTryOn: (assistantId, initial) => set((s) => {
    if (initial?.skinId === STANDARD_MOBILE_PHONE_SKIN_ID) return { tryOnTargetAssistantId: assistantId, tryOnSkinId: STANDARD_MOBILE_PHONE_SKIN_ID, tryOnWallpaperId: null, tryOnFinishId: null, tryOnCharmId: null, tryOnHoldOriginal: false };
    const base = resolveMobilePhoneAppearance(assistantId, { globalSkinChosen: s.globalSkinChosen, globalSkinId: s.globalSkinId, perAssistantSkinId: s.perAssistantSkinId, perAssistantCustom: s.perAssistantCustom });
    const skin = initial?.skinId ? getMobilePhoneSkinById(initial.skinId) : base.skin;
    const wallpaper = initial?.wallpaperId ? getMobilePhoneWallpaperById(initial.wallpaperId) : initial?.skinId ? getMobilePhoneWallpaperById(skin.light.wallpaperId) : base.wallpaper;
    const finish = initial?.finishId ? getMobilePhoneFinishById(initial.finishId) : initial?.skinId ? getMobilePhoneFinishById(skin.light.frameFinish) : base.finish;
    const charm = initial?.charmId ? getMobilePhoneCharmById(initial.charmId) : initial?.skinId ? getMobilePhoneCharmById(skin.light.charmId) : base.charm;
    return { tryOnTargetAssistantId: assistantId, tryOnSkinId: skin.id, tryOnWallpaperId: wallpaper.id, tryOnFinishId: finish.id, tryOnCharmId: charm.id, tryOnHoldOriginal: false };
  }),
  updateTryOn: (patch) => set((s) => {
    if (!s.tryOnTargetAssistantId) return s;
    if (patch.skinId === STANDARD_MOBILE_PHONE_SKIN_ID) return { tryOnSkinId: STANDARD_MOBILE_PHONE_SKIN_ID, tryOnWallpaperId: null, tryOnFinishId: null, tryOnCharmId: null, tryOnHoldOriginal: false };
    const nextSkin = patch.skinId ? getMobilePhoneSkinById(patch.skinId) : null;
    return {
      tryOnSkinId: nextSkin ? nextSkin.id : s.tryOnSkinId === STANDARD_MOBILE_PHONE_SKIN_ID ? DEFAULT_MOBILE_PHONE_SKIN_ID : s.tryOnSkinId,
      tryOnWallpaperId: patch.wallpaperId ? getMobilePhoneWallpaperById(patch.wallpaperId).id : nextSkin && patch.wallpaperId === undefined ? nextSkin.light.wallpaperId : s.tryOnWallpaperId,
      tryOnFinishId: patch.finishId ? getMobilePhoneFinishById(patch.finishId).id : nextSkin && patch.finishId === undefined ? nextSkin.light.frameFinish : s.tryOnFinishId,
      tryOnCharmId: patch.charmId ? getMobilePhoneCharmById(patch.charmId).id : nextSkin && patch.charmId === undefined ? nextSkin.light.charmId : s.tryOnCharmId,
      tryOnHoldOriginal: patch.holdOriginal !== undefined ? Boolean(patch.holdOriginal) : s.tryOnHoldOriginal,
    };
  }),
  setTryOnHoldOriginal: (hold) => set((s) => (s.tryOnTargetAssistantId ? { tryOnHoldOriginal: hold } : s)),
  commitTryOn: (scope) => {
    let changed = false;
    set((s) => {
      const target = s.tryOnTargetAssistantId;
      if (!target) return s;
      changed = true;
      if (s.tryOnSkinId === STANDARD_MOBILE_PHONE_SKIN_ID) {
        const nextOverrides = { ...s.perAssistantSkinId }, nextCustom = { ...s.perAssistantCustom };
        delete nextCustom[target];
        if (scope === "global") {
          delete nextOverrides[target];
          return commitMobileSkin(s, { globalSkinChosen: false, globalSkinId: DEFAULT_MOBILE_PHONE_SKIN_ID, perAssistantSkinId: nextOverrides, perAssistantCustom: nextCustom, ...EMPTY_TRY_ON }, { global: { chosen: false, id: DEFAULT_MOBILE_PHONE_SKIN_ID }, target, skin: null, custom: null });
        }
        nextOverrides[target] = STANDARD_MOBILE_PHONE_SKIN_ID;
        return commitMobileSkin(s, { perAssistantSkinId: nextOverrides, perAssistantCustom: nextCustom, ...EMPTY_TRY_ON }, { target, skin: STANDARD_MOBILE_PHONE_SKIN_ID, custom: null });
      }
      const resolvedSkin = getMobilePhoneSkinById(s.tryOnSkinId ?? s.globalSkinId);
      const wallpaperId = s.tryOnWallpaperId ?? resolvedSkin.light.wallpaperId, finishId = s.tryOnFinishId ?? resolvedSkin.light.frameFinish, charmId = s.tryOnCharmId ?? resolvedSkin.light.charmId;
      if (scope === "global") {
        const nextOverrides = { ...s.perAssistantSkinId }, nextCustom = { ...s.perAssistantCustom };
        delete nextOverrides[target];
        const hasCustom = wallpaperId !== resolvedSkin.light.wallpaperId || finishId !== resolvedSkin.light.frameFinish || charmId !== resolvedSkin.light.charmId;
        if (hasCustom) nextCustom[target] = { wallpaperId, finishId, charmId };
        else delete nextCustom[target];
        return commitMobileSkin(s, { globalSkinChosen: true, globalSkinId: resolvedSkin.id, perAssistantSkinId: nextOverrides, perAssistantCustom: nextCustom, ...EMPTY_TRY_ON }, { global: { chosen: true, id: resolvedSkin.id }, target, skin: null, custom: hasCustom ? { wallpaperId, finishId, charmId } : null });
      }
      const customEntry = { skinId: resolvedSkin.id, wallpaperId, finishId, charmId };
      return commitMobileSkin(s, { perAssistantSkinId: { ...s.perAssistantSkinId, [target]: resolvedSkin.id }, perAssistantCustom: { ...s.perAssistantCustom, [target]: customEntry }, ...EMPTY_TRY_ON }, { target, skin: resolvedSkin.id, custom: customEntry });
    });
    return changed ? lastMobileSkinPersist : Promise.resolve(true);
  },
  cancelTryOn: () => set({ ...EMPTY_TRY_ON }),
}));

let unsubscribeMobileSettings: (() => void) | null = null;
function hydrateMobilePhoneSkins(key: string): void {
  const epoch = ++mobileSkinEpoch;
  hydratedSkinKey = null; pendingHydrateKey = key; pendingSkinDeltas = null;
  if (!mobileSkinStorage) { hydratedSkinKey = key; pendingHydrateKey = null; pendingHydrateDone = null; return; }
  pendingHydrateDone = mobileSkinStorage.getItem(key).then(async (raw) => {
    if (epoch !== mobileSkinEpoch || key !== mobileSkinStorageKey()) return true;
    const deltas = pendingSkinDeltas;
    const merged = mergePendingSkinDeltas(parsePersistedMobileSkin(raw), deltas);
    hydratedSkinKey = key; pendingHydrateKey = null; pendingSkinDeltas = null; pendingHydrateDone = null;
    useMobilePhoneSkins.setState(merged);
    if (deltas) return writeMobileSkinSlice(key, merged);
    return true;
  }, () => {
    if (epoch === mobileSkinEpoch && key === mobileSkinStorageKey()) { hydratedSkinKey = key; pendingHydrateKey = null; pendingHydrateDone = null; }
    return false;
  });
}
export function bindMobilePhoneSkinPersistence(storage: MobileSkinStorageLike | null, settings: MobileSettingsLike | null): void {
  unsubscribeMobileSettings?.();
  unsubscribeMobileSettings = null;
  mobileSkinStorage = storage;
  mobileSettingsStore = settings;
  useMobilePhoneSkins.setState({ ...EMPTY_PERSISTED_SKIN, perAssistantSkinId: {}, perAssistantCustom: {}, ...EMPTY_TRY_ON });
  if (storage) hydrateMobilePhoneSkins(mobileSkinStorageKey());
  if (settings) {
    unsubscribeMobileSettings = settings.subscribe((s, prev) => {
      if (s.server === prev.server && s.deviceId === prev.deviceId) return;
      useMobilePhoneSkins.setState({ ...EMPTY_PERSISTED_SKIN, perAssistantSkinId: {}, perAssistantCustom: {}, ...EMPTY_TRY_ON });
      hydrateMobilePhoneSkins(mobileSkinStorageKey());
    });
  }
}
if (mobileSkinStorage || mobileSettingsStore) bindMobilePhoneSkinPersistence(mobileSkinStorage, mobileSettingsStore);

// ---- WCAG 2.1 Contrast Ratio & Editorial Formatters ----

export function hexToRelativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, "");
  const full = clean.length === 3 ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}` : clean.slice(0, 6);
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(parseInt(full.slice(0, 2), 16) / 255) + 0.7152 * lin(parseInt(full.slice(2, 4), 16) / 255) + 0.0722 * lin(parseInt(full.slice(4, 6), 16) / 255);
}

export function computeWcagContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = hexToRelativeLuminance(fgHex);
  const l2 = hexToRelativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** Deterministic two-digit seat watermark (`01`, `02`, ...). */
export function formatAssistantSeatCode(index: number): string {
  const n = Number.isFinite(index) && index >= 0 ? Math.trunc(index) + 1 : 1;
  return n < 10 ? `0${n}` : String(n);
}

/** Editorial date spine stamp (`YYYY.MM.DD`). */
export function formatJournalDateSpine(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "未标时间";
  const d = new Date(Number.isFinite(ts) ? ts : 0);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, "0")}.${String(d.getDate()).padStart(2, "0")}`;
}

// ---- Isolated Mobile Phone OS Thread, Send-Route & Journal Helpers ----

export interface MobilePhoneChannelMeta {
  id: MobilePhoneChannelId; label: string;
  icon: "view-grid-outline" | "account-heart-outline" | "send-circle-outline" | "wechat" | "qqchat" | "flash" | "office-building-outline";
  badgeColor: string;
}

export const MOBILE_PHONE_CHANNELS: readonly MobilePhoneChannelMeta[] = [
  { id: "all", label: "全部", icon: "view-grid-outline", badgeColor: "#102629" },
  { id: "partner", label: "伙伴", icon: "account-heart-outline", badgeColor: "#0E5E63" },
  { id: "feishu", label: "飞书", icon: "send-circle-outline", badgeColor: "#1677ff" },
  { id: "wechat", label: "微信", icon: "wechat", badgeColor: "#07c160" },
  { id: "qq", label: "QQ", icon: "qqchat", badgeColor: "#0284c7" },
  { id: "dingtalk", label: "钉钉", icon: "flash", badgeColor: "#2563eb" },
  { id: "wecom", label: "企微", icon: "office-building-outline", badgeColor: "#0e83cd" },
];

export interface MobilePhoneMessage {
  id: string; source: "partner" | "external";
  senderKind: "external" | "assistant" | "owner_takeover" | "partner_self" | "partner_peer";
  senderName: string; senderAvatarUrl?: string; text: string; timeLabel: string; ts: number;
  attachments?: readonly AssistantItemAttachment[]; verified?: boolean;
  externalMessageId?: string; replyToMessageId?: string;
  deliveryState?: "pending" | "sent" | "failed" | "unverified"; deliveryError?: string; statusTag?: string;
}

interface MobilePhoneThreadBase {
  id: string; title: string; snippet: string; timeLabel: string; updatedAt: number; unreadCount: number; messages: MobilePhoneMessage[];
}

export interface MobilePhonePartnerThread extends MobilePhoneThreadBase {
  source: "partner"; channel: "partner"; channelLabel: string; roomId: string; roomKind: "dm" | "group";
  memberCount: number; avatarId?: string; federated?: boolean;
}

export interface MobilePhoneExternalThread extends MobilePhoneThreadBase {
  source: "external"; channel: "feishu" | "wechat" | "qq" | "dingtalk" | "wecom"; channelLabel: string;
  assistantId?: string; bindingId?: string; connectorId?: string; roomId?: string; externalThreadId?: string;
  groupAvatarUrl?: string; accountAvatarUrl?: string;
  identityOrigin?: "remote_verified" | "legacy_local"; chatType?: "group" | "dm" | "thread";
  takenOver?: boolean; takenOverBy?: string; status?: string;
}

export type MobilePhoneThread = MobilePhonePartnerThread | MobilePhoneExternalThread;

function formatClockHhMm(ts: number): string {
  const d = new Date(typeof ts === "number" && Number.isFinite(ts) ? ts : 0);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatAttachmentSnippet(attachments: readonly AssistantItemAttachment[]): string {
  if (attachments.length === 0) return "";
  const first = attachments[0]!;
  const kindLabel = first.kind === "image" ? "图片" : first.kind === "sticker" ? "表情图" : first.kind === "video" ? "视频" : first.kind === "audio" ? "语音" : "文件";
  return attachments.length > 1 ? `[${kindLabel} ×${attachments.length}]` : `[${kindLabel}]`;
}

export function deriveMobileExternalThreads(
  items: readonly AssistantItem[],
  assistantName: string,
  assistantId = "main",
): MobilePhoneExternalThread[] {
  const cleanAssistant = assistantId.trim() || "main";
  const map = new Map<string, MobilePhoneExternalThread>();
  for (const it of items) {
    const origin = it.origin;
    if (!origin || (origin.channel !== "feishu" && origin.channel !== "wechat" && origin.channel !== "qq" && origin.channel !== "dingtalk" && origin.channel !== "wecom")) continue;
    const text = (it.text ?? "").trim();
    const attachments = Array.isArray(it.attachments) ? it.attachments : [];
    if (!text && attachments.length === 0) continue;

    const cleanConnector = origin.connectorId?.trim() || "";
    const cleanRoom = (origin.threadId || origin.senderId || "").trim();
    const key =
      cleanConnector && cleanRoom
        ? `ext:${origin.channel}:${cleanConnector}:${cleanRoom}`
        : `ext:${origin.channel}:${cleanRoom || cleanConnector || "default"}`;
    const ts = typeof it.ts === "number" && Number.isFinite(it.ts) ? it.ts : Date.now();
    const timeLabel = formatClockHhMm(ts);
    const snippet = text || formatAttachmentSnippet(attachments);
    let th = map.get(key);
    if (!th) {
      const chLabel = origin.channelLabel || MOBILE_PHONE_CHANNELS.find((c) => c.id === origin.channel)?.label || "外部";
      th = {
        id: key,
        source: "external",
        channel: origin.channel,
        channelLabel: chLabel,
        assistantId: cleanAssistant,
        ...(cleanConnector ? { connectorId: cleanConnector } : {}),
        ...(cleanRoom ? { roomId: cleanRoom } : {}),
        identityOrigin: "legacy_local",
        ...(origin.chatType === "group" || origin.chatType === "dm" || origin.chatType === "thread" ? { chatType: origin.chatType } : {}),
        title: origin.sender?.trim() || `${chLabel}会话`,
        snippet: snippet.slice(0, 64),
        timeLabel,
        updatedAt: ts,
        unreadCount: 0,
        messages: [],
      };
      map.set(key, th);
    }
    const isAsst = it.role === "assistant";
    th.messages.push({ id: it.id, source: "external", senderKind: isAsst ? "assistant" : "external", senderName: isAsst ? assistantName : origin.sender?.trim() || "联系人", text, timeLabel, ts, ...(attachments.length > 0 ? { attachments } : {}) });
    th.snippet = snippet.slice(0, 64);
    th.timeLabel = timeLabel;
    th.updatedAt = Math.max(th.updatedAt, ts);
    if (!isAsst && !it.acknowledged) th.unreadCount += 1;
  }
  return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

export function deriveMobilePartnerThreads(
  rooms: readonly TeaRoomSummary[],
  messagesByRoom: Readonly<Record<string, readonly TeaDecryptedMessage[]>>,
  unreadByRoom: Readonly<Record<string, number>>,
  selfIdentityId: string | null | undefined,
): MobilePhonePartnerThread[] {
  const out: MobilePhonePartnerThread[] = [];
  for (const room of rooms) {
    const rawMsgs = messagesByRoom[room.id] ?? [];
    const counterpart = room.kind === "dm" ? room.members.find((m) => !selfIdentityId || m.identityId !== selfIdentityId) ?? room.members[0] : undefined;
    const title = room.kind === "dm" ? counterpart?.displayName?.trim() || room.title || "伙伴好友" : room.title?.trim() || "伙伴群组";
    const messages: MobilePhoneMessage[] = rawMsgs.map((m) => {
      const isSelf = Boolean(selfIdentityId && m.senderIdentityId === selfIdentityId);
      return { id: m.msgId, source: "partner", senderKind: isSelf ? "partner_self" : "partner_peer", senderName: isSelf ? "我" : m.senderDisplayName || title, text: m.verified ? m.text : "消息校验未通过", timeLabel: formatClockHhMm(m.createdAt), ts: m.createdAt, verified: m.verified };
    });
    const lastMsg = messages[messages.length - 1];
    const updatedAt = lastMsg?.ts ?? room.updatedAt ?? room.createdAt;
    const snippet = lastMsg ? (lastMsg.text.replace(/\s+/g, " ").trim() || "新消息").slice(0, 64) : "端到端加密频道已就绪，发句问候吧";
    out.push({ id: `partner:${room.id}`, source: "partner", channel: "partner", channelLabel: room.kind === "group" ? "伙伴群组" : "伙伴私聊", roomId: room.id, roomKind: room.kind, memberCount: room.members.length, avatarId: counterpart?.avatarId, federated: room.federated, title, snippet, timeLabel: formatClockHhMm(updatedAt), updatedAt, unreadCount: Math.max(0, unreadByRoom[room.id] ?? 0), messages });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function mergeMobilePhoneThreads(partnerThreads: readonly MobilePhonePartnerThread[], externalThreads: readonly MobilePhoneExternalThread[]): MobilePhoneThread[] {
  return [...partnerThreads, ...externalThreads].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function filterMobilePhoneThreads(threads: readonly MobilePhoneThread[], channel: MobilePhoneChannelId): MobilePhoneThread[] {
  return channel === "all" ? [...threads] : threads.filter((t) => t.channel === channel);
}

export function countUnreadByChannel(threads: readonly MobilePhoneThread[]): Record<MobilePhoneChannelId, number> {
  const counts: Record<MobilePhoneChannelId, number> = { all: 0, partner: 0, feishu: 0, wechat: 0, qq: 0, dingtalk: 0, wecom: 0 };
  for (const th of threads) {
    const n = Math.max(0, th.unreadCount);
    counts[th.channel] += n;
    counts.all += n;
  }
  return counts;
}

export type MobilePhoneSendPlan =
  | { kind: "noop" }
  | { kind: "partner_e2ee"; roomId: string; text: string }
  | { kind: "external_local_draft"; threadId: string; text: string };

/** Strictly separates partner E2EE sends from external channel replies (never cross-writes). */
export function planMobilePhoneSend(thread: MobilePhoneThread | null | undefined, draftText: string): MobilePhoneSendPlan {
  const text = draftText.trim();
  if (!thread || !text) return { kind: "noop" };
  if (thread.source === "partner") return { kind: "partner_e2ee", roomId: thread.roomId, text };
  return { kind: "external_local_draft", threadId: thread.id, text };
}

export interface MobilePhoneJournalEntry {
  id: string; kind: "memory" | "briefing" | "summary"; title: string; body: string;
  why?: string; sourceQuote?: string; tags: readonly string[]; pinned: boolean; ts: number; badge: string;
}
export interface MobilePhoneJournalScopeView { scopedToMain: boolean; scopeCaption: string; entries: MobilePhoneJournalEntry[]; }
export function deriveMobileJournalEntries(opts: {
  assistantId: string; assistantName: string; items: readonly AssistantItem[];
  memories: readonly AssistantMemoryNode[] | null; reminders?: readonly Reminder[]; botSoulSummary?: string; botMemorySummary?: string;
}): MobilePhoneJournalScopeView {
  if (opts.assistantId !== "main") {
    const entries: MobilePhoneJournalEntry[] = [];
    const soul = opts.botSoulSummary?.trim();
    const mem = opts.botMemorySummary?.trim();
    if (mem) entries.push({ id: `bot_mem_${opts.assistantId}`, kind: "summary", title: `${opts.assistantName}的专属记忆摘要`, body: mem, tags: ["协作记忆"], pinned: true, ts: 0, badge: "专属记忆" });
    if (soul) entries.push({ id: `bot_soul_${opts.assistantId}`, kind: "summary", title: `${opts.assistantName}的角色职责设定`, body: soul, tags: ["协作档案"], pinned: false, ts: 0, badge: "角色档案" });
    return { scopedToMain: false, scopeCaption: `当前仅展示 ${opts.assistantName} 的协作摘要，主助理私密记忆已隔离`, entries };
  }

  const entries: MobilePhoneJournalEntry[] = [];
  for (const m of opts.memories ?? []) {
    const body = (m.fact || m.summary || "").trim();
    if (!body) continue;
    const badge = m.tier === "hot" ? "核心记忆" : m.tier === "warm" ? "活跃记忆" : m.tier === "cold" ? "沉淀记忆" : "归档记忆";
    const why = m.why?.trim() || undefined;
    const sourceQuote = m.sourceQuote?.trim() || undefined;
    entries.push({ id: `mem:${m.id}`, kind: "memory", title: m.summary?.trim() || m.category?.trim() || "长期记忆", body, ...(why ? { why } : {}), ...(sourceQuote ? { sourceQuote } : {}), tags: Array.isArray(m.tags) ? m.tags.slice(0, 4) : [], pinned: Boolean(m.pinned), ts: m.updatedAt || m.createdAt, badge });
  }
  for (const it of opts.items) {
    if (it.origin || it.notice?.origin || it.role !== "notice" || (it.notice && it.notice.kind !== "reminder")) continue;
    const text = (it.text ?? "").trim();
    if (!text || !Number.isFinite(it.ts) || it.ts <= 0) continue;
    entries.push({ id: `brief:${it.id}`, kind: "briefing", title: (it.notice?.title || text.split(/\r?\n/)[0]?.trim() || "通知").slice(0, 32), body: text, tags: ["通知"], pinned: false, ts: it.ts, badge: it.notice?.kind === "reminder" ? "提醒" : "通知" });
  }
  for (const r of opts.reminders ?? []) {
    const body = r.text?.trim();
    if (!body) continue;
    entries.push({ id: `rem:${r.id}`, kind: "briefing", title: "日程提醒", body, tags: ["日程订阅"], pinned: false, ts: r.dueAt ?? r.createdAt, badge: "提醒" });
  }

  entries.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.ts - a.ts);
  return { scopedToMain: true, scopeCaption: `记录范围：${opts.assistantName}（主助理）的长期记忆与订阅简报`, entries };
}
