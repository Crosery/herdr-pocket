import { createStore } from "./store";

export interface AssistantAvatarOption {
  id: string;
  label: string;
  tagline: string;
  /** Relative path under `public/assets/`. */
  asset: string;
  /** Optional active-thinking big-head portrait override (e.g. Xiaoyang call/thinking). */
  thinkingAsset?: string;
}

const STORAGE_KEY = "herdr.assistantAvatarId";

export const ASSISTANT_AVATAR_OPTIONS: readonly AssistantAvatarOption[] = [
  {
    id: "xiaoyang",
    label: "小羊",
    tagline: "元气经典",
    asset: "mascot/default.webp",
    thinkingAsset: "call/thinking.webp",
  },
  {
    id: "xiaoyang-geek",
    label: "极客小羊",
    tagline: "圆框眼镜",
    asset: "avatars/xiaoyang-geek.webp",
  },
  {
    id: "xiaoyang-night",
    label: "夜猫小羊",
    tagline: "深夜值守",
    asset: "avatars/xiaoyang-night.webp",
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

export const assistantAvatarStore = createStore<{ avatarId: string }>({
  avatarId: loadSavedAvatarId(),
});

export function setAssistantAvatarId(nextId: string): AssistantAvatarOption {
  const chosen = OPTION_BY_ID.get(nextId) ?? ASSISTANT_AVATAR_OPTIONS[0]!;
  assistantAvatarStore.set({ avatarId: chosen.id });
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, chosen.id);
  } catch {
    // ignore storage errors
  }
  return chosen;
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
