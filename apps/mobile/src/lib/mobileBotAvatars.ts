/**
 * Independent 24-avatar pure-white cute portrait registry for Mobile Collaborative Bots (4x6 grid).
 * Strictly isolated from `MOBILE_COMPANION_CHARACTERS` and SHA-256 locked companion assets.
 * Uses static `require(...)` only for assets already bundled on disk so Metro & TypeScript never break.
 */
import type { ImageSourcePropType } from "react-native";

export const BOT_AVATAR_IDS = [
  "xiaoyang-color",
  "xiaoyang-night",
  "kuro-cat",
  "shiba-dev",
  "fox-architect",
  "panda-ops",
  "bunny-pm",
  "owl-research",
  "otter-qa",
  "deer-design",
  "hamster-release",
  "penguin-sec",
  "corgi-frontend",
  "calico-writer",
  "redpanda-data",
  "alpaca-cloud",
  "husky-debug",
  "bear-mentor",
  "duck-helper",
  "koala-calm",
  "squirrel-fast",
  "dolphin-flow",
  "hedgehog-guard",
  "dragon-chief",
] as const;

export type BotAvatarId = (typeof BOT_AVATAR_IDS)[number];

export interface MobileBotAvatarOption {
  id: BotAvatarId;
  label: string;
  tagline: string;
  plate: "light" | "night";
  asset: string;
}

export const BOT_AVATAR_OPTIONS: readonly MobileBotAvatarOption[] = [
  { id: "xiaoyang-color", label: "绵绵", tagline: "彩色小羊", plate: "light", asset: "companions/color-xiaoyang/default.webp" },
  { id: "xiaoyang-night", label: "团子", tagline: "星夜小羊", plate: "night", asset: "companions/posters/xiaoyang-night.webp" },
  { id: "kuro-cat", label: "小黑", tagline: "值守黑猫", plate: "light", asset: "companions/posters/kuro-cat.webp" },
  { id: "shiba-dev", label: "柴宝", tagline: "元气柴犬", plate: "light", asset: "companions/posters/shiba-dev.webp" },
  { id: "fox-architect", label: "小狐", tagline: "冷静智囊", plate: "light", asset: "companions/posters/fox-architect.webp" },
  { id: "panda-ops", label: "滚滚", tagline: "稳重熊猫", plate: "light", asset: "companions/posters/panda-ops.webp" },
  { id: "bunny-pm", label: "糯米", tagline: "产品垂耳兔", plate: "light", asset: "bot-avatars/bunny-pm.webp" },
  { id: "owl-research", label: "墨羽", tagline: "调研猫头鹰", plate: "light", asset: "bot-avatars/owl-research.webp" },
  { id: "otter-qa", label: "泡泡", tagline: "质检水獭", plate: "light", asset: "bot-avatars/otter-qa.webp" },
  { id: "deer-design", label: "鹿鸣", tagline: "设计小鹿", plate: "light", asset: "bot-avatars/deer-design.webp" },
  { id: "hamster-release", label: "栗子", tagline: "发布仓鼠", plate: "light", asset: "bot-avatars/hamster-release.webp" },
  { id: "penguin-sec", label: "冰冰", tagline: "安全企鹅", plate: "light", asset: "bot-avatars/penguin-sec.webp" },
  { id: "corgi-frontend", label: "布丁", tagline: "活力柯基", plate: "light", asset: "bot-avatars/corgi-frontend.webp" },
  { id: "calico-writer", label: "橘糖", tagline: "温柔三花猫", plate: "light", asset: "bot-avatars/calico-writer.webp" },
  { id: "redpanda-data", label: "枫糖", tagline: "元气小熊猫", plate: "light", asset: "bot-avatars/redpanda-data.webp" },
  { id: "alpaca-cloud", label: "云朵", tagline: "软萌羊驼", plate: "light", asset: "bot-avatars/alpaca-cloud.webp" },
  { id: "husky-debug", label: "雪球", tagline: "机灵哈士奇", plate: "light", asset: "bot-avatars/husky-debug.webp" },
  { id: "bear-mentor", label: "可可", tagline: "暖心棕熊", plate: "light", asset: "bot-avatars/bear-mentor.webp" },
  { id: "duck-helper", label: "小黄", tagline: "开心鸭鸭", plate: "light", asset: "bot-avatars/duck-helper.webp" },
  { id: "koala-calm", label: "桉桉", tagline: "佛系考拉", plate: "light", asset: "bot-avatars/koala-calm.webp" },
  { id: "squirrel-fast", label: "松果", tagline: "敏捷松鼠", plate: "light", asset: "bot-avatars/squirrel-fast.webp" },
  { id: "dolphin-flow", label: "浪花", tagline: "清爽海豚", plate: "light", asset: "bot-avatars/dolphin-flow.webp" },
  { id: "hedgehog-guard", label: "刺刺", tagline: "细心刺猬", plate: "light", asset: "bot-avatars/hedgehog-guard.webp" },
  { id: "dragon-chief", label: "星辰", tagline: "酷萌小奶龙", plate: "light", asset: "bot-avatars/dragon-chief.webp" },
] as const;

const OPTION_BY_ID = new Map<string, MobileBotAvatarOption>(
  BOT_AVATAR_OPTIONS.map((o) => [o.id, o]),
);

export const DEFAULT_MOBILE_BOT_AVATAR_ID: BotAvatarId = "bunny-pm";

export function isOfficialBotAvatarId(id: unknown): id is BotAvatarId {
  return typeof id === "string" && OPTION_BY_ID.has(id.trim());
}

export function defaultBotAvatarIdForRole(
  roleKind?: string | null,
  templateId?: string | null,
): BotAvatarId {
  const tpl = (templateId ?? "").trim();
  if (tpl === "project_pm") return "bunny-pm";
  if (tpl === "code_reviewer") return "otter-qa";
  if (tpl === "deep_researcher") return "owl-research";
  if (tpl === "ops_watcher") return "penguin-sec";

  const role = (roleKind ?? "").trim();
  if (role === "project" || role === "pm") return "bunny-pm";
  if (role === "reviewer") return "otter-qa";
  if (role === "specialist" || role === "researcher") return "owl-research";
  if (role === "ops") return "penguin-sec";
  return DEFAULT_MOBILE_BOT_AVATAR_ID;
}

export interface MobileBotAvatarSubject {
  avatarId?: string | null;
  roleKind?: string | null;
  templateId?: string | null;
}

export function resolveMobileBotAvatarId(bot?: MobileBotAvatarSubject | null): BotAvatarId {
  if (!bot) return DEFAULT_MOBILE_BOT_AVATAR_ID;
  const raw = typeof bot.avatarId === "string" ? bot.avatarId.trim() : "";
  if (raw && OPTION_BY_ID.has(raw)) return raw as BotAvatarId;
  return defaultBotAvatarIdForRole(bot.roleKind, bot.templateId);
}

export function getMobileBotAvatarOption(id?: string | null): MobileBotAvatarOption {
  const raw = typeof id === "string" ? id.trim() : "";
  return (raw ? OPTION_BY_ID.get(raw) : undefined) ?? OPTION_BY_ID.get(DEFAULT_MOBILE_BOT_AVATAR_ID)!;
}

// Static Metro requires for all 24 bundled pure-white assets (6 existing + 18 bot-avatars).
let cachedSources: Readonly<Record<BotAvatarId, ImageSourcePropType>> | null = null;

function loadBundledSources(): Readonly<Record<BotAvatarId, ImageSourcePropType>> {
  if (cachedSources) return cachedSources;
  cachedSources = {
    "xiaoyang-color": require("../../assets/companions/color-xiaoyang/default.webp"),
    "xiaoyang-night": require("../../assets/companions/posters/xiaoyang-night.webp"),
    "kuro-cat": require("../../assets/companions/posters/kuro-cat.webp"),
    "shiba-dev": require("../../assets/companions/posters/shiba-dev.webp"),
    "fox-architect": require("../../assets/companions/posters/fox-architect.webp"),
    "panda-ops": require("../../assets/companions/posters/panda-ops.webp"),
    "bunny-pm": require("../../assets/bot-avatars/bunny-pm.webp"),
    "owl-research": require("../../assets/bot-avatars/owl-research.webp"),
    "otter-qa": require("../../assets/bot-avatars/otter-qa.webp"),
    "deer-design": require("../../assets/bot-avatars/deer-design.webp"),
    "hamster-release": require("../../assets/bot-avatars/hamster-release.webp"),
    "penguin-sec": require("../../assets/bot-avatars/penguin-sec.webp"),
    "corgi-frontend": require("../../assets/bot-avatars/corgi-frontend.webp"),
    "calico-writer": require("../../assets/bot-avatars/calico-writer.webp"),
    "redpanda-data": require("../../assets/bot-avatars/redpanda-data.webp"),
    "alpaca-cloud": require("../../assets/bot-avatars/alpaca-cloud.webp"),
    "husky-debug": require("../../assets/bot-avatars/husky-debug.webp"),
    "bear-mentor": require("../../assets/bot-avatars/bear-mentor.webp"),
    "duck-helper": require("../../assets/bot-avatars/duck-helper.webp"),
    "koala-calm": require("../../assets/bot-avatars/koala-calm.webp"),
    "squirrel-fast": require("../../assets/bot-avatars/squirrel-fast.webp"),
    "dolphin-flow": require("../../assets/bot-avatars/dolphin-flow.webp"),
    "hedgehog-guard": require("../../assets/bot-avatars/hedgehog-guard.webp"),
    "dragon-chief": require("../../assets/bot-avatars/dragon-chief.webp"),
  };
  return cachedSources;
}

export function resolveMobileBotAvatarSource(
  botOrId?: MobileBotAvatarSubject | BotAvatarId | string | null,
): ImageSourcePropType {
  const id: BotAvatarId =
    typeof botOrId === "string"
      ? (isOfficialBotAvatarId(botOrId) ? botOrId : DEFAULT_MOBILE_BOT_AVATAR_ID)
      : resolveMobileBotAvatarId(botOrId);
  return loadBundledSources()[id];
}
