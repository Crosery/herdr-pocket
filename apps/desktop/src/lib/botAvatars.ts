/**
 * Independent 24-avatar pure-white cute portrait registry for Collaborative Bots (4x6 grid).
 * Strictly isolated from the locked 6-avatar `ASSISTANT_AVATAR_OPTIONS` / `COMPANION_CHARACTERS`
 * / `TEA_PROFILE_AVATAR_IDS` registries and SHA-256 locked image assets.
 */

export const BOT_AVATAR_IDS = [
  // Existing 6 companion portraits (reusing existing bundled paths without modifying them)
  "xiaoyang-color",
  "xiaoyang-night",
  "kuro-cat",
  "shiba-dev",
  "fox-architect",
  "panda-ops",
  // 18 dedicated cute collaborative bot portraits (`public/assets/bot-avatars/<id>.webp`)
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

export interface BotAvatarOption {
  id: BotAvatarId;
  label: string;
  tagline: string;
  /** Relative asset path passed to `assetUrl(...)`. */
  asset: string;
  /** Circular frame backdrop plate (`"light"` pure white, `"night"` dark starry plate). */
  plate: "light" | "night";
  /** Guaranteed bundled asset path used if an avatar image fails to decode/load. */
  fallbackAsset: string;
}

const GUARANTEED_BOT_FALLBACK_ASSETS: readonly string[] = [
  "bot-avatars/bunny-pm.webp",
  "bot-avatars/owl-research.webp",
  "bot-avatars/otter-qa.webp",
  "bot-avatars/deer-design.webp",
  "bot-avatars/hamster-release.webp",
  "bot-avatars/penguin-sec.webp",
];

export const BOT_AVATAR_OPTIONS: readonly BotAvatarOption[] = [
  { id: "xiaoyang-color", label: "绵绵", tagline: "彩色小羊", asset: "companions/color-xiaoyang/default.webp", plate: "light", fallbackAsset: "companions/color-xiaoyang/default.webp" },
  { id: "xiaoyang-night", label: "团子", tagline: "星夜小羊", asset: "avatars/xiaoyang-night.webp", plate: "night", fallbackAsset: "avatars/xiaoyang-night.webp" },
  { id: "kuro-cat", label: "小黑", tagline: "值守黑猫", asset: "avatars/kuro-cat.webp", plate: "light", fallbackAsset: "avatars/kuro-cat.webp" },
  { id: "shiba-dev", label: "柴宝", tagline: "元气柴犬", asset: "avatars/shiba-dev.webp", plate: "light", fallbackAsset: "avatars/shiba-dev.webp" },
  { id: "fox-architect", label: "小狐", tagline: "冷静智囊", asset: "avatars/fox-architect.webp", plate: "light", fallbackAsset: "avatars/fox-architect.webp" },
  { id: "panda-ops", label: "滚滚", tagline: "稳重熊猫", asset: "avatars/panda-ops.webp", plate: "light", fallbackAsset: "avatars/panda-ops.webp" },
  { id: "bunny-pm", label: "糯米", tagline: "产品垂耳兔", asset: "bot-avatars/bunny-pm.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[0]! },
  { id: "owl-research", label: "墨羽", tagline: "调研猫头鹰", asset: "bot-avatars/owl-research.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[1]! },
  { id: "otter-qa", label: "泡泡", tagline: "质检水獭", asset: "bot-avatars/otter-qa.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[2]! },
  { id: "deer-design", label: "鹿鸣", tagline: "设计小鹿", asset: "bot-avatars/deer-design.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[3]! },
  { id: "hamster-release", label: "栗子", tagline: "发布仓鼠", asset: "bot-avatars/hamster-release.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[4]! },
  { id: "penguin-sec", label: "冰冰", tagline: "安全企鹅", asset: "bot-avatars/penguin-sec.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[5]! },
  { id: "corgi-frontend", label: "布丁", tagline: "活力柯基", asset: "bot-avatars/corgi-frontend.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[3]! },
  { id: "calico-writer", label: "橘糖", tagline: "温柔三花猫", asset: "bot-avatars/calico-writer.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[0]! },
  { id: "redpanda-data", label: "枫糖", tagline: "元气小熊猫", asset: "bot-avatars/redpanda-data.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[1]! },
  { id: "alpaca-cloud", label: "云朵", tagline: "软萌羊驼", asset: "bot-avatars/alpaca-cloud.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[4]! },
  { id: "husky-debug", label: "雪球", tagline: "机灵哈士奇", asset: "bot-avatars/husky-debug.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[2]! },
  { id: "bear-mentor", label: "可可", tagline: "暖心棕熊", asset: "bot-avatars/bear-mentor.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[0]! },
  { id: "duck-helper", label: "小黄", tagline: "开心鸭鸭", asset: "bot-avatars/duck-helper.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[4]! },
  { id: "koala-calm", label: "桉桉", tagline: "佛系考拉", asset: "bot-avatars/koala-calm.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[1]! },
  { id: "squirrel-fast", label: "松果", tagline: "敏捷松鼠", asset: "bot-avatars/squirrel-fast.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[2]! },
  { id: "dolphin-flow", label: "浪花", tagline: "清爽海豚", asset: "bot-avatars/dolphin-flow.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[3]! },
  { id: "hedgehog-guard", label: "刺刺", tagline: "细心刺猬", asset: "bot-avatars/hedgehog-guard.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[5]! },
  { id: "dragon-chief", label: "星辰", tagline: "酷萌小奶龙", asset: "bot-avatars/dragon-chief.webp", plate: "light", fallbackAsset: GUARANTEED_BOT_FALLBACK_ASSETS[5]! },
] as const;

const BOT_AVATAR_BY_ID = new Map<string, BotAvatarOption>(
  BOT_AVATAR_OPTIONS.map((opt) => [opt.id, opt]),
);

export const DEFAULT_BOT_AVATAR_ID: BotAvatarId = "bunny-pm";

export function isOfficialBotAvatarId(id: unknown): id is BotAvatarId {
  return typeof id === "string" && BOT_AVATAR_BY_ID.has(id.trim());
}

export function normalizeBotAvatarId(raw: unknown): BotAvatarId | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return BOT_AVATAR_BY_ID.has(trimmed) ? (trimmed as BotAvatarId) : undefined;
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
  return DEFAULT_BOT_AVATAR_ID;
}

export function getBotAvatarOption(id?: string | null): BotAvatarOption {
  const clean = normalizeBotAvatarId(id);
  return (clean ? BOT_AVATAR_BY_ID.get(clean) : undefined) ?? BOT_AVATAR_BY_ID.get(DEFAULT_BOT_AVATAR_ID)!;
}

export interface BotAvatarSubject {
  avatarId?: string | null;
  roleKind?: string | null;
  templateId?: string | null;
}

export function resolveBotAvatarId(bot?: BotAvatarSubject | null): BotAvatarId {
  if (!bot) return DEFAULT_BOT_AVATAR_ID;
  const explicit = normalizeBotAvatarId(bot.avatarId);
  if (explicit) return explicit;
  return defaultBotAvatarIdForRole(bot.roleKind, bot.templateId);
}

/** Returns the relative asset path under `public/assets/` suitable for `assetUrl(...)`. */
export function resolveBotAvatarAsset(bot?: BotAvatarSubject | null): string {
  return getBotAvatarOption(resolveBotAvatarId(bot)).asset;
}

export function resolveBotAvatarFallbackAsset(bot?: BotAvatarSubject | null): string {
  return getBotAvatarOption(resolveBotAvatarId(bot)).fallbackAsset;
}
