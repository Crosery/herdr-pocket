import { createStore } from "./store";

export type CompanionExpression = "idle" | "listening" | "thinking" | "happy" | "alert";

export const COMPANION_EXPRESSIONS: readonly CompanionExpression[] = [
  "idle",
  "listening",
  "thinking",
  "happy",
  "alert",
] as const;

export const COMPANION_EXPRESSION_LABELS: Record<CompanionExpression, string> = {
  idle: "待机",
  listening: "倾听",
  thinking: "思考",
  happy: "开心",
  alert: "提醒",
};

export interface AssistantAvatarOption {
  id: string;
  label: string;
  tagline: string;
  /** Relative path under `public/assets/`. */
  asset: string;
  /** Optional active-thinking big-head portrait override (e.g. Xiaoyang call/thinking). */
  thinkingAsset?: string;
  /** Optional swappable looping video expression pack (relative under `public/assets/` or URL). */
  motionPack?: Partial<Record<CompanionExpression, string>>;
}

const STORAGE_KEY = "herdr.assistantAvatarId";
const CUSTOM_MOTION_STORAGE_KEY = "herdr.assistantCustomMotionPacks";

export const ASSISTANT_AVATAR_OPTIONS: readonly AssistantAvatarOption[] = [
  {
    id: "xiaoyang",
    label: "小羊",
    tagline: "元气经典",
    asset: "mascot/default.webp",
    thinkingAsset: "call/thinking.webp",
  },
  {
    id: "xiaoyang-ink",
    label: "墨线小羊",
    tagline: "黑白动态表情",
    asset: "avatars/xiaoyang-ink.webp",
    motionPack: {
      idle: "motion/xiaoyang-ink/idle.mp4",
      listening: "motion/xiaoyang-ink/listening.mp4",
      thinking: "motion/xiaoyang-ink/thinking.mp4",
      happy: "motion/xiaoyang-ink/happy.mp4",
      alert: "motion/xiaoyang-ink/listening.mp4",
    },
  },
  {
    id: "xiaoyang-ink-pocket-wave",
    label: "口袋小羊",
    tagline: "挥手问好",
    asset: "avatars/xiaoyang-ink-pocket-wave.webp",
  },
  {
    id: "xiaoyang-ink-pocket-peek",
    label: "探头小羊",
    tagline: "口袋值守",
    asset: "avatars/xiaoyang-ink-pocket-peek.webp",
  },
  {
    id: "xiaoyang-ink-pocket-cheer",
    label: "欢呼小羊",
    tagline: "构建通过",
    asset: "avatars/xiaoyang-ink-pocket-cheer.webp",
  },
  {
    id: "xiaoyang-ink-command",
    label: "指挥小羊",
    tagline: "多机指挥",
    asset: "avatars/xiaoyang-ink-command.webp",
  },
  {
    id: "xiaoyang-ink-workbench",
    label: "编码小羊",
    tagline: "双屏专注",
    asset: "avatars/xiaoyang-ink-workbench.webp",
  },
  {
    id: "xiaoyang-ink-browser",
    label: "浏览小羊",
    tagline: "AI 浏览器",
    asset: "avatars/xiaoyang-ink-browser.webp",
  },
  {
    id: "xiaoyang-ink-calendar",
    label: "日程小羊",
    tagline: "定时排期",
    asset: "avatars/xiaoyang-ink-calendar.webp",
  },
  {
    id: "xiaoyang-ink-telemetry",
    label: "遥测小羊",
    tagline: "主机巡检",
    asset: "avatars/xiaoyang-ink-telemetry.webp",
  },
  {
    id: "xiaoyang-ink-mobile",
    label: "随行小羊",
    tagline: "掌上连接",
    asset: "avatars/xiaoyang-ink-mobile.webp",
  },
  {
    id: "kuro-cat",
    label: "小黑",
    tagline: "灵动猫娘",
    asset: "avatars/kuro-cat.webp",
  },
  {
    id: "shiba-dev",
    label: "柴柴",
    tagline: "元气搭子",
    asset: "avatars/shiba-dev.webp",
  },
  {
    id: "fox-architect",
    label: "灵狐",
    tagline: "冷静架构",
    asset: "avatars/fox-architect.webp",
  },
  {
    id: "panda-ops",
    label: "团子",
    tagline: "稳重运维",
    asset: "avatars/panda-ops.webp",
  },
];

export type InkSceneKey = "command" | "workbench" | "browser" | "calendar" | "telemetry" | "mobile";

export interface InkSceneArtEntry {
  key: InkSceneKey;
  label: string;
  alt: string;
  /** Relative path under `public/assets/`. */
  asset: string;
}

export const INK_SCENE_ART: Readonly<Record<InkSceneKey, InkSceneArtEntry>> = {
  command: {
    key: "command",
    label: "多机指挥",
    alt: "墨线小羊多机编排插画",
    asset: "avatars/xiaoyang-ink-command.webp",
  },
  workbench: {
    key: "workbench",
    label: "双屏工作台",
    alt: "墨线小羊双屏编码插画",
    asset: "avatars/xiaoyang-ink-workbench.webp",
  },
  browser: {
    key: "browser",
    label: "浏览器操控",
    alt: "墨线小羊浏览器操控插画",
    asset: "avatars/xiaoyang-ink-browser.webp",
  },
  calendar: {
    key: "calendar",
    label: "日程排期",
    alt: "墨线小羊任务日程插画",
    asset: "avatars/xiaoyang-ink-calendar.webp",
  },
  telemetry: {
    key: "telemetry",
    label: "主机遥测",
    alt: "墨线小羊主机遥测插画",
    asset: "avatars/xiaoyang-ink-telemetry.webp",
  },
  mobile: {
    key: "mobile",
    label: "移动随行",
    alt: "墨线小羊移动随行插画",
    asset: "avatars/xiaoyang-ink-mobile.webp",
  },
} as const;

export function resolveInkSceneArt(scene: InkSceneKey): InkSceneArtEntry {
  return INK_SCENE_ART[scene];
}

export type PocketInkKey = "wave" | "peek" | "cheer";

export const POCKET_INK_ART: Readonly<Record<PocketInkKey, { key: PocketInkKey; label: string; alt: string; asset: string }>> = {
  wave: {
    key: "wave",
    label: "口袋小羊",
    alt: "墨线小羊从终端口袋探出挥手插画",
    asset: "avatars/xiaoyang-ink-pocket-wave.webp",
  },
  peek: {
    key: "peek",
    label: "探头小羊",
    alt: "墨线小羊扒着终端口袋边沿探头观察插画",
    asset: "avatars/xiaoyang-ink-pocket-peek.webp",
  },
  cheer: {
    key: "cheer",
    label: "欢呼小羊",
    alt: "墨线小羊从终端口袋举手欢呼插画",
    asset: "avatars/xiaoyang-ink-pocket-cheer.webp",
  },
} as const;

const OPTION_BY_ID = new Map(ASSISTANT_AVATAR_OPTIONS.map((o) => [o.id, o]));
export const DEFAULT_ASSISTANT_AVATAR_ID = ASSISTANT_AVATAR_OPTIONS[0]!.id;

function loadSavedAvatarId(): string {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    if (raw && OPTION_BY_ID.has(raw)) return raw;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_ASSISTANT_AVATAR_ID;
}

type CustomMotionPacks = Record<string, Partial<Record<CompanionExpression, string>>>;

function isSafeMotionUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s.length > 1024) return false;
  return /^(?:https?:\/\/|blob:|motion\/|avatars\/)/i.test(s);
}

function loadCustomMotionPacks(): CustomMotionPacks {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CUSTOM_MOTION_STORAGE_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: CustomMotionPacks = {};
    for (const [avatarId, map] of Object.entries(parsed as Record<string, unknown>)) {
      if (!map || typeof map !== "object" || Array.isArray(map)) continue;
      const entry: Partial<Record<CompanionExpression, string>> = {};
      for (const expr of COMPANION_EXPRESSIONS) {
        const val = (map as Record<string, unknown>)[expr];
        if (isSafeMotionUrl(val)) entry[expr] = val.trim();
      }
      if (Object.keys(entry).length > 0) clean[avatarId] = entry;
    }
    return clean;
  } catch {
    return {};
  }
}

export const assistantAvatarStore = createStore<{
  avatarId: string;
  customMotionPacks: CustomMotionPacks;
}>({
  avatarId: loadSavedAvatarId(),
  customMotionPacks: loadCustomMotionPacks(),
});

export function setAssistantAvatarId(nextId: string): AssistantAvatarOption {
  const chosen = OPTION_BY_ID.get(nextId) ?? ASSISTANT_AVATAR_OPTIONS[0]!;
  assistantAvatarStore.set((prev) => ({ ...prev, avatarId: chosen.id }));
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, chosen.id);
  } catch {
    // ignore storage errors
  }
  return chosen;
}

export function setCustomCompanionMotionClip(
  avatarId: string,
  expression: CompanionExpression,
  url: string,
): boolean {
  if (!OPTION_BY_ID.has(avatarId) || !isSafeMotionUrl(url)) return false;
  const trimmed = url.trim();
  assistantAvatarStore.set((prev) => {
    const nextPacks: CustomMotionPacks = {
      ...prev.customMotionPacks,
      [avatarId]: { ...(prev.customMotionPacks[avatarId] ?? {}), [expression]: trimmed },
    };
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(CUSTOM_MOTION_STORAGE_KEY, JSON.stringify(nextPacks));
      }
    } catch {
      // ignore storage errors
    }
    return { ...prev, customMotionPacks: nextPacks };
  });
  return true;
}

export function clearCustomCompanionMotionPack(avatarId: string): void {
  assistantAvatarStore.set((prev) => {
    if (!(avatarId in prev.customMotionPacks)) return prev;
    const nextPacks = { ...prev.customMotionPacks };
    delete nextPacks[avatarId];
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(CUSTOM_MOTION_STORAGE_KEY, JSON.stringify(nextPacks));
      }
    } catch {
      // ignore storage errors
    }
    return { ...prev, customMotionPacks: nextPacks };
  });
}

export function getAssistantAvatarOption(id?: string | null): AssistantAvatarOption {
  if (id && OPTION_BY_ID.has(id)) return OPTION_BY_ID.get(id)!;
  return OPTION_BY_ID.get(assistantAvatarStore.get().avatarId) ?? ASSISTANT_AVATAR_OPTIONS[0]!;
}

export function resolveAssistantAvatarAsset(id?: string | null, busy = false): string {
  const opt = getAssistantAvatarOption(id);
  if (busy && opt.thinkingAsset) return opt.thinkingAsset;
  return opt.asset;
}

export function resolveAssistantMotionAsset(
  id?: string | null,
  expression: CompanionExpression = "idle",
): string | null {
  const opt = getAssistantAvatarOption(id);
  const custom = assistantAvatarStore.get().customMotionPacks[opt.id];
  const fromCustom = custom?.[expression] ?? custom?.idle;
  if (fromCustom) return fromCustom;
  return opt.motionPack?.[expression] ?? opt.motionPack?.idle ?? null;
}

const ALERT_REPLY_RE = /(报错|失败|异常|错误|阻塞|需要你|待确认|无法|超时|error|failed|blocked|warning)/i;
const HAPPY_REPLY_RE = /(完成|通过|全绿|搞定|成功|已合并|已发布|太棒|没问题|好的|哈哈|done|passed|green|merged|ready|fixed|success)/i;

/**
 * Pure deterministic message-reactive expression resolver (zero magic time windows).
 * Reacts directly to busy state, composer typing, pending approvals/errors, and latest reply sentiment.
 */
export function deriveCompanionExpression(input: {
  busy: boolean;
  userTyping?: boolean;
  blockedCount?: number;
  hasError?: boolean;
  lastMessageRole?: "user" | "assistant" | "notice" | null;
  lastMessageText?: string | null;
}): CompanionExpression {
  if (input.busy) return "thinking";
  if (input.userTyping) return "listening";
  if (input.hasError || (input.blockedCount ?? 0) > 0) return "alert";
  const text = (input.lastMessageText ?? "").trim();
  if (input.lastMessageRole === "assistant" && text) {
    if (ALERT_REPLY_RE.test(text)) return "alert";
    if (HAPPY_REPLY_RE.test(text)) return "happy";
  }
  return "idle";
}
