import {
  isLiveAvatarId,
  normalizeLiveAvatarRigConfig,
  type LiveAvatarRigConfigV1,
} from "@herdr-pocket/protocol";
import { createStore } from "./store";
import { emitLocalAppearanceChange } from "./appearanceSyncBus";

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
const LAST_BUILTIN_STORAGE_KEY = "herdr.assistantLastBuiltInAvatarId";
const CUSTOM_MOTION_STORAGE_KEY = "herdr.assistantCustomMotionPacks";
const CUSTOM_NAME_STORAGE_KEY = "herdr.assistantCustomName";
const CUSTOM_AVATARS_STORAGE_KEY = "herdr.assistantCustomAvatars";
const LIVE_AVATAR_DIY_ENABLED_KEY = "herdr.liveAvatarDiyEnabled";
const LIVE_AVATAR_RIG_STORAGE_KEY = "herdr.liveAvatarRig";
const LIVE_AVATAR_SNAPSHOT_STORAGE_KEY = "herdr.liveAvatarSnapshot";
const LIVE_AVATAR_CUSTOM_SRC_STORAGE_KEY = "herdr.liveAvatarCustomSrc";
const MAX_CUSTOM_AVATARS = 8;

export interface CustomAvatarItem {
  id: string;
  dataUrl: string;
  createdAt: number;
}

export const DEFAULT_ASSISTANT_CUSTOM_NAME = "小羊";
export const MAX_ASSISTANT_CUSTOM_NAME_LEN = 20;

export const ASSISTANT_AVATAR_OPTIONS: readonly AssistantAvatarOption[] = [
  {
    id: "xiaoyang",
    label: "小羊",
    tagline: "漫绘小羊",
    asset: "mascot/default.webp",
    thinkingAsset: "call/thinking.webp",
  },
  {
    id: "xiaoyang-color",
    label: "绵绵",
    tagline: "彩色小羊",
    asset: "companions/color-xiaoyang/default.webp",
    thinkingAsset: "companions/color-xiaoyang/working.webp",
    motionPack: {
      idle: "motion/xiaoyang-color/idle.mp4",
      listening: "motion/xiaoyang-color/idle.mp4",
      thinking: "motion/xiaoyang-color/thinking.mp4",
      happy: "motion/xiaoyang-color/happy.mp4",
      alert: "motion/xiaoyang-color/thinking.mp4",
    },
  },
  {
    id: "xiaoyang-ink",
    label: "团子",
    tagline: "星夜小羊",
    asset: "avatars/xiaoyang-night.webp",
    motionPack: {
      idle: "motion/xiaoyang-night/idle.mp4",
      listening: "motion/xiaoyang-night/idle.mp4",
      thinking: "motion/xiaoyang-night/thinking.mp4",
      happy: "motion/xiaoyang-night/happy.mp4",
      alert: "motion/xiaoyang-night/thinking.mp4",
    },
  },
  {
    id: "xiaoyang-ink-pocket-wave",
    label: "云朵",
    tagline: "口袋小羊",
    asset: "avatars/xiaoyang-ink-pocket-wave.webp",
    motionPack: {
      idle: "motion/xiaoyang-pocket/idle.mp4",
      listening: "motion/xiaoyang-pocket/idle.mp4",
      thinking: "motion/xiaoyang-pocket/thinking.mp4",
      happy: "motion/xiaoyang-pocket/happy.mp4",
      alert: "motion/xiaoyang-pocket/thinking.mp4",
    },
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
    tagline: "值守黑猫",
    asset: "avatars/kuro-cat.webp",
    motionPack: {
      idle: "motion/kuro-cat/idle.mp4",
      listening: "motion/kuro-cat/idle.mp4",
      thinking: "motion/kuro-cat/thinking.mp4",
      happy: "motion/kuro-cat/happy.mp4",
      alert: "motion/kuro-cat/thinking.mp4",
    },
  },
  {
    id: "shiba-dev",
    label: "柴宝",
    tagline: "元气柴犬",
    asset: "avatars/shiba-dev.webp",
    motionPack: {
      idle: "motion/shiba-dev/idle.mp4",
      listening: "motion/shiba-dev/idle.mp4",
      thinking: "motion/shiba-dev/thinking.mp4",
      happy: "motion/shiba-dev/happy.mp4",
      alert: "motion/shiba-dev/thinking.mp4",
    },
  },
  {
    id: "fox-architect",
    label: "小狐",
    tagline: "冷静智囊",
    asset: "avatars/fox-architect.webp",
    motionPack: {
      idle: "motion/fox-architect/idle.mp4",
      listening: "motion/fox-architect/idle.mp4",
      thinking: "motion/fox-architect/thinking.mp4",
      happy: "motion/fox-architect/happy.mp4",
      alert: "motion/fox-architect/thinking.mp4",
    },
  },
  {
    id: "panda-ops",
    label: "滚滚",
    tagline: "稳重熊猫",
    asset: "avatars/panda-ops.webp",
    motionPack: {
      idle: "motion/panda-ops/idle.mp4",
      listening: "motion/panda-ops/idle.mp4",
      thinking: "motion/panda-ops/thinking.mp4",
      happy: "motion/panda-ops/happy.mp4",
      alert: "motion/panda-ops/thinking.mp4",
    },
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
export const DEFAULT_ASSISTANT_AVATAR_ID = "xiaoyang-color";
const DEFAULT_OPTION = OPTION_BY_ID.get(DEFAULT_ASSISTANT_AVATAR_ID) ?? ASSISTANT_AVATAR_OPTIONS[0]!;

function isSafeImageDataUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s.length > 350_000) return false;
  return /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s);
}

function loadCustomAvatars(): CustomAvatarItem[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CUSTOM_AVATARS_STORAGE_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: CustomAvatarItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === "string" && rec.id.startsWith("custom:") && isSafeImageDataUrl(rec.dataUrl)) {
        out.push({
          id: rec.id,
          dataUrl: rec.dataUrl.trim(),
          createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
        });
      }
      if (out.length >= MAX_CUSTOM_AVATARS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function loadLiveAvatarDiyEnabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(LIVE_AVATAR_DIY_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

function loadLiveAvatarRig(): LiveAvatarRigConfigV1 | null {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(LIVE_AVATAR_RIG_STORAGE_KEY) : null;
    if (!raw) return null;
    const normalized = normalizeLiveAvatarRigConfig(JSON.parse(raw));
    return normalized ?? null;
  } catch {
    return null;
  }
}

function loadSafeDataUrlKey(key: string): string | null {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    return isSafeImageDataUrl(raw) ? raw.trim() : null;
  } catch {
    return null;
  }
}

function loadLastBuiltInAvatarId(): string {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(LAST_BUILTIN_STORAGE_KEY) : null;
    if (raw && OPTION_BY_ID.has(raw)) return raw;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_ASSISTANT_AVATAR_ID;
}

function loadSavedAvatarId(
  customAvatars: readonly CustomAvatarItem[],
  liveRig: LiveAvatarRigConfigV1 | null,
): string {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    if (
      raw &&
      (OPTION_BY_ID.has(raw) ||
        customAvatars.some((c) => c.id === raw) ||
        (isLiveAvatarId(raw) && liveRig !== null))
    ) {
      return raw;
    }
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

export function normalizeAssistantCustomName(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  return Array.from(trimmed).slice(0, MAX_ASSISTANT_CUSTOM_NAME_LEN).join("");
}

function loadSavedCustomName(): string {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(CUSTOM_NAME_STORAGE_KEY) : null;
    return normalizeAssistantCustomName(raw);
  } catch {
    return "";
  }
}

const initialCustomAvatars = loadCustomAvatars();
const initialLiveAvatarDiyEnabled = loadLiveAvatarDiyEnabled();
const initialLiveAvatarRig = loadLiveAvatarRig();
const initialAvatarId = loadSavedAvatarId(initialCustomAvatars, initialLiveAvatarRig);
const initialLastBuiltIn =
  !initialAvatarId.startsWith("custom:") && !isLiveAvatarId(initialAvatarId) && OPTION_BY_ID.has(initialAvatarId)
    ? initialAvatarId
    : loadLastBuiltInAvatarId();

export const assistantAvatarStore = createStore<{
  avatarId: string;
  lastBuiltInAvatarId: string;
  customName: string;
  customMotionPacks: CustomMotionPacks;
  customAvatars: CustomAvatarItem[];
  liveAvatarDiyEnabled: boolean;
  liveAvatarRig: LiveAvatarRigConfigV1 | null;
  liveAvatarSnapshotDataUrl: string | null;
  liveAvatarCustomSourceDataUrl: string | null;
}>({
  avatarId: initialAvatarId,
  lastBuiltInAvatarId: initialLastBuiltIn,
  customName: loadSavedCustomName(),
  customMotionPacks: loadCustomMotionPacks(),
  customAvatars: initialCustomAvatars,
  liveAvatarDiyEnabled: initialLiveAvatarDiyEnabled,
  liveAvatarRig: initialLiveAvatarRig,
  liveAvatarSnapshotDataUrl: loadSafeDataUrlKey(LIVE_AVATAR_SNAPSHOT_STORAGE_KEY),
  liveAvatarCustomSourceDataUrl: loadSafeDataUrlKey(LIVE_AVATAR_CUSTOM_SRC_STORAGE_KEY),
});

export function isLiveAvatarActive(
  avatarId?: string | null,
  diyEnabled?: boolean,
  rig?: LiveAvatarRigConfigV1 | null,
): boolean {
  const st = assistantAvatarStore.get();
  const enabled = diyEnabled !== undefined ? diyEnabled : st.liveAvatarDiyEnabled;
  const activeId = avatarId !== undefined ? avatarId : st.avatarId;
  const activeRig = rig !== undefined ? rig : st.liveAvatarRig;
  return enabled === true && isLiveAvatarId(activeId) && activeRig !== null;
}

/**
 * Resolves the effective static fallback avatar ID when experimental dynamic avatar DIY
 * is turned OFF so disabling the flag cleanly restores the user's preserved static preset.
 */
export function resolveEffectiveAvatarId(
  avatarId?: string | null,
  diyEnabled?: boolean,
  rig?: LiveAvatarRigConfigV1 | null,
): string {
  const st = assistantAvatarStore.get();
  const id = (avatarId ?? st.avatarId ?? DEFAULT_ASSISTANT_AVATAR_ID).trim();
  if (isLiveAvatarId(id)) {
    if (isLiveAvatarActive(id, diyEnabled, rig)) return id;
    return OPTION_BY_ID.has(st.lastBuiltInAvatarId) ? st.lastBuiltInAvatarId : DEFAULT_ASSISTANT_AVATAR_ID;
  }
  return id || DEFAULT_ASSISTANT_AVATAR_ID;
}

export function setLiveAvatarDiyEnabled(
  enabled: boolean,
  opts?: AssistantAppearanceMutationOptions,
): boolean {
  const next = Boolean(enabled);
  const changed = assistantAvatarStore.get().liveAvatarDiyEnabled !== next;
  assistantAvatarStore.set((prev) =>
    prev.liveAvatarDiyEnabled === next ? prev : { ...prev, liveAvatarDiyEnabled: next },
  );
  try {
    if (typeof localStorage !== "undefined") {
      if (next) localStorage.setItem(LIVE_AVATAR_DIY_ENABLED_KEY, "1");
      else localStorage.removeItem(LIVE_AVATAR_DIY_ENABLED_KEY);
    }
  } catch {
    // ignore storage errors
  }
  if (!opts?.fromRemote && changed) {
    emitLocalAppearanceChange({ liveAvatarDiyEnabled: next }, { immediate: true });
  }
  return next;
}

export function setLiveAvatarRig(
  rig: LiveAvatarRigConfigV1 | null,
  opts?: AssistantAppearanceMutationOptions & {
    activate?: boolean;
    snapshotDataUrl?: string | null;
    customSourceDataUrl?: string | null;
  },
): LiveAvatarRigConfigV1 | null {
  const normalized = rig === null ? null : (normalizeLiveAvatarRigConfig(rig) ?? null);
  if (rig !== null && normalized === null) return assistantAvatarStore.get().liveAvatarRig;
  const prevState = assistantAvatarStore.get();
  const nextSnapshot =
    opts?.snapshotDataUrl !== undefined
      ? isSafeImageDataUrl(opts.snapshotDataUrl)
        ? opts.snapshotDataUrl.trim()
        : null
      : prevState.liveAvatarSnapshotDataUrl;
  const nextCustomSrc =
    opts?.customSourceDataUrl !== undefined
      ? isSafeImageDataUrl(opts.customSourceDataUrl)
        ? opts.customSourceDataUrl.trim()
        : null
      : prevState.liveAvatarCustomSourceDataUrl;

  const shouldActivate = Boolean(opts?.activate && normalized);
  const nextAvatarId = shouldActivate
    ? normalized!.id
    : normalized === null && isLiveAvatarId(prevState.avatarId)
      ? (OPTION_BY_ID.has(prevState.lastBuiltInAvatarId) ? prevState.lastBuiltInAvatarId : DEFAULT_ASSISTANT_AVATAR_ID)
      : prevState.avatarId;

  const rigChanged = JSON.stringify(prevState.liveAvatarRig) !== JSON.stringify(normalized);
  const idChanged = prevState.avatarId !== nextAvatarId;

  assistantAvatarStore.set((prev) => ({
    ...prev,
    liveAvatarRig: normalized,
    avatarId: nextAvatarId,
    liveAvatarSnapshotDataUrl: nextSnapshot,
    liveAvatarCustomSourceDataUrl: nextCustomSrc,
  }));

  try {
    if (typeof localStorage !== "undefined") {
      if (normalized) localStorage.setItem(LIVE_AVATAR_RIG_STORAGE_KEY, JSON.stringify(normalized));
      else localStorage.removeItem(LIVE_AVATAR_RIG_STORAGE_KEY);
      if (nextSnapshot) localStorage.setItem(LIVE_AVATAR_SNAPSHOT_STORAGE_KEY, nextSnapshot);
      else if (opts?.snapshotDataUrl !== undefined) localStorage.removeItem(LIVE_AVATAR_SNAPSHOT_STORAGE_KEY);
      if (nextCustomSrc) localStorage.setItem(LIVE_AVATAR_CUSTOM_SRC_STORAGE_KEY, nextCustomSrc);
      else if (opts?.customSourceDataUrl !== undefined) localStorage.removeItem(LIVE_AVATAR_CUSTOM_SRC_STORAGE_KEY);
      if (idChanged) localStorage.setItem(STORAGE_KEY, nextAvatarId);
    }
  } catch {
    // ignore storage errors
  }

  if (!opts?.fromRemote && (rigChanged || idChanged)) {
    emitLocalAppearanceChange(
      {
        ...(rigChanged ? { liveAvatarRig: normalized } : {}),
        ...(idChanged ? { avatarId: nextAvatarId } : {}),
      },
      { immediate: true },
    );
  }
  return normalized;
}

export function hasAssistantAvatarOption(id?: string | null): boolean {
  if (!id) return false;
  if (isLiveAvatarId(id)) return true;
  return OPTION_BY_ID.has(id) || assistantAvatarStore.get().customAvatars.some((c) => c.id === id);
}

export function resolveCustomAvatarDataUrl(id?: string | null): string | null {
  if (!id || !id.startsWith("custom:")) return null;
  return assistantAvatarStore.get().customAvatars.find((c) => c.id === id)?.dataUrl ?? null;
}

export function addCustomAvatarImage(dataUrl: string): CustomAvatarItem | null {
  if (!isSafeImageDataUrl(dataUrl)) return null;
  const item: CustomAvatarItem = {
    id: `custom:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    dataUrl: dataUrl.trim(),
    createdAt: Date.now(),
  };
  assistantAvatarStore.set((prev) => {
    const nextList = [item, ...prev.customAvatars].slice(0, MAX_CUSTOM_AVATARS);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(CUSTOM_AVATARS_STORAGE_KEY, JSON.stringify(nextList));
        localStorage.setItem(STORAGE_KEY, item.id);
      }
    } catch {
      // ignore storage errors
    }
    return { ...prev, avatarId: item.id, customAvatars: nextList };
  });
  return item;
}

export function removeCustomAvatarImage(id: string): void {
  assistantAvatarStore.set((prev) => {
    const nextList = prev.customAvatars.filter((c) => c.id !== id);
    const fallbackId = OPTION_BY_ID.has(prev.lastBuiltInAvatarId)
      ? prev.lastBuiltInAvatarId
      : DEFAULT_ASSISTANT_AVATAR_ID;
    const nextAvatarId = prev.avatarId === id ? fallbackId : prev.avatarId;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(CUSTOM_AVATARS_STORAGE_KEY, JSON.stringify(nextList));
        if (nextAvatarId !== prev.avatarId) localStorage.setItem(STORAGE_KEY, nextAvatarId);
      }
    } catch {
      // ignore storage errors
    }
    return { ...prev, avatarId: nextAvatarId, customAvatars: nextList };
  });
}

export interface AssistantAppearanceMutationOptions {
  /** Set true when applying a remote Relay sync update so we never echo-POST back. */
  fromRemote?: boolean;
  /** Flush customName immediately instead of waiting for typing debounce. */
  immediate?: boolean;
}

export function setAssistantCustomName(
  nextName: string,
  opts?: AssistantAppearanceMutationOptions,
): string {
  const normalized = normalizeAssistantCustomName(nextName);
  const changed = assistantAvatarStore.get().customName !== normalized;
  assistantAvatarStore.set((prev) => (prev.customName === normalized ? prev : { ...prev, customName: normalized }));
  try {
    if (typeof localStorage !== "undefined") {
      if (normalized) localStorage.setItem(CUSTOM_NAME_STORAGE_KEY, normalized);
      else localStorage.removeItem(CUSTOM_NAME_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
  if (!opts?.fromRemote && (changed || opts?.immediate)) {
    emitLocalAppearanceChange(
      { customName: normalized },
      { immediate: Boolean(opts?.immediate || normalized === "") },
    );
  }
  return normalized;
}

// Ignore the retired server default while preserving explicit user names.
const RETIRED_SERVER_DEFAULT = "\u963f\u58a8";

export function resolveAssistantDisplayName(customName?: string | null, assistantName?: string | null): string {
  const custom = normalizeAssistantCustomName(customName);
  if (custom) return custom;
  const configured = normalizeAssistantCustomName(assistantName);
  if (configured && configured !== "墨线小羊" && configured !== "小羊助理" && configured !== RETIRED_SERVER_DEFAULT) {
    return configured;
  }
  return DEFAULT_ASSISTANT_CUSTOM_NAME;
}

export function setAssistantAvatarId(
  nextId: string,
  opts?: AssistantAppearanceMutationOptions,
): AssistantAvatarOption {
  const customHit = assistantAvatarStore.get().customAvatars.find((c) => c.id === nextId);
  if (customHit) {
    assistantAvatarStore.set((prev) => (prev.avatarId === customHit.id ? prev : { ...prev, avatarId: customHit.id }));
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, customHit.id);
    } catch {
      // ignore storage errors
    }
    return { id: customHit.id, label: "自定义头像", tagline: "自定义上传", asset: customHit.dataUrl };
  }
  if (isLiveAvatarId(nextId)) {
    const changed = assistantAvatarStore.get().avatarId !== nextId;
    assistantAvatarStore.set((prev) => (prev.avatarId === nextId ? prev : { ...prev, avatarId: nextId }));
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, nextId);
    } catch {
      // ignore storage errors
    }
    if (!opts?.fromRemote && changed) {
      emitLocalAppearanceChange({ avatarId: nextId }, { immediate: true });
    }
    const rig = assistantAvatarStore.get().liveAvatarRig;
    const preset = rig && rig.presetId !== "custom-upload" ? rig.presetId : "cloud-lamb";
    return { id: nextId, label: "动态形象", tagline: "纯白底动态形象", asset: `live-rigs/${preset}/preview.webp` };
  }
  const chosen = OPTION_BY_ID.get(nextId) ?? DEFAULT_OPTION;
  const changed = assistantAvatarStore.get().avatarId !== chosen.id;
  assistantAvatarStore.set((prev) =>
    prev.avatarId === chosen.id && prev.lastBuiltInAvatarId === chosen.id
      ? prev
      : { ...prev, avatarId: chosen.id, lastBuiltInAvatarId: chosen.id },
  );
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, chosen.id);
      localStorage.setItem(LAST_BUILTIN_STORAGE_KEY, chosen.id);
    }
  } catch {
    // ignore storage errors
  }
  if (!opts?.fromRemote && changed) {
    emitLocalAppearanceChange({ avatarId: chosen.id }, { immediate: true });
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
  return OPTION_BY_ID.get(assistantAvatarStore.get().avatarId) ?? DEFAULT_OPTION;
}

export type CompanionAvatarPlate = "light" | "night" | "neutral";

/**
 * Resolves the neutral circular frame backdrop behind a companion avatar so
 * transparent posters never flash dark-canvas -> white-plate when an opaque
 * H.264 motion clip finishes decoding, and never fall back to blue accent colors.
 */
export function resolveCompanionAvatarPlate(
  avatarId?: string | null,
  hasMotionVideo = false,
): CompanionAvatarPlate {
  const id = (avatarId ?? assistantAvatarStore.get().avatarId ?? DEFAULT_ASSISTANT_AVATAR_ID).trim();
  if (id.startsWith("custom:")) return "neutral";
  if (id === "xiaoyang-ink") return "night";
  if (id === "xiaoyang-color") return hasMotionVideo ? "light" : "neutral";
  return "light";
}

export function resolveAssistantAvatarAsset(id?: string | null, busy = false): string {
  const opt = getAssistantAvatarOption(id);
  if (busy && opt.thinkingAsset) return opt.thinkingAsset;
  return opt.asset;
}

/** Resolves the sidebar assistant avatar image URL (honoring custom uploaded data URLs). */
export function resolveSidebarAssistantAvatarSrc(
  avatarId: string | null | undefined,
  resolveAssetUrl: (rel: string) => string,
  customDataUrlOverride?: string | null,
): string {
  const st = assistantAvatarStore.get();
  const effectiveId = resolveEffectiveAvatarId(avatarId);
  if (isLiveAvatarId(effectiveId) && st.liveAvatarDiyEnabled && st.liveAvatarRig) {
    if (st.liveAvatarSnapshotDataUrl) return st.liveAvatarSnapshotDataUrl;
    if (st.liveAvatarRig.presetId === "custom-upload" && st.liveAvatarCustomSourceDataUrl) {
      return st.liveAvatarCustomSourceDataUrl;
    }
    const preset = st.liveAvatarRig.presetId === "custom-upload" ? "cloud-lamb" : st.liveAvatarRig.presetId;
    return resolveAssetUrl(`live-rigs/${preset}/preview.webp`);
  }
  const customUrl =
    customDataUrlOverride !== undefined
      ? customDataUrlOverride
      : resolveCustomAvatarDataUrl(effectiveId);
  if (effectiveId.startsWith("custom:") && customUrl) {
    return customUrl;
  }
  return resolveAssetUrl(resolveAssistantAvatarAsset(effectiveId));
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
 * Rich 12-mood dynamic emotion & action states for the unified Xiaoyang character.
 * Every mood maps both to the procedural SVG spring rig and to a cohesive monochrome ink pose.
 */
export type CompanionMood =
  | "idle"
  | "greeting"
  | "happy"
  | "curious"
  | "listening"
  | "thinking"
  | "searching"
  | "coding"
  | "schedule"
  | "telemetry"
  | "alert"
  | "sleepy";

export interface CompanionMoodMeta {
  mood: CompanionMood;
  label: string;
  tagline: string;
  expression: CompanionExpression;
  /** Cohesive monochrome ink Xiaoyang pose asset under `public/assets/`. */
  inkAsset: string;
}

export const COMPANION_MOODS: readonly CompanionMood[] = [
  "idle",
  "greeting",
  "happy",
  "curious",
  "listening",
  "thinking",
  "searching",
  "coding",
  "schedule",
  "telemetry",
  "alert",
  "sleepy",
] as const;

export const COMPANION_MOOD_META: Readonly<Record<CompanionMood, CompanionMoodMeta>> = {
  idle: {
    mood: "idle",
    label: "待机",
    tagline: "轻柔呼吸值守",
    expression: "idle",
    inkAsset: "avatars/xiaoyang-ink.webp",
  },
  greeting: {
    mood: "greeting",
    label: "打招呼",
    tagline: "挥手问好",
    expression: "happy",
    inkAsset: "avatars/xiaoyang-ink-pocket-wave.webp",
  },
  happy: {
    mood: "happy",
    label: "开心",
    tagline: "欢呼点赞",
    expression: "happy",
    inkAsset: "avatars/xiaoyang-ink-pocket-cheer.webp",
  },
  curious: {
    mood: "curious",
    label: "好奇",
    tagline: "歪头探看",
    expression: "listening",
    inkAsset: "avatars/xiaoyang-ink-pocket-peek.webp",
  },
  listening: {
    mood: "listening",
    label: "倾听",
    tagline: "专注看你输入",
    expression: "listening",
    inkAsset: "call/listening.webp",
  },
  thinking: {
    mood: "thinking",
    label: "思考",
    tagline: "推演整理思路",
    expression: "thinking",
    inkAsset: "call/thinking.webp",
  },
  searching: {
    mood: "searching",
    label: "查阅",
    tagline: "翻找网页资料",
    expression: "thinking",
    inkAsset: "avatars/xiaoyang-ink-browser.webp",
  },
  coding: {
    mood: "coding",
    label: "编码",
    tagline: "双屏专注写码",
    expression: "thinking",
    inkAsset: "avatars/xiaoyang-ink-workbench.webp",
  },
  schedule: {
    mood: "schedule",
    label: "排期",
    tagline: "梳理日程任务",
    expression: "listening",
    inkAsset: "avatars/xiaoyang-ink-calendar.webp",
  },
  telemetry: {
    mood: "telemetry",
    label: "巡检",
    tagline: "紧盯主机状态",
    expression: "listening",
    inkAsset: "avatars/xiaoyang-ink-telemetry.webp",
  },
  alert: {
    mood: "alert",
    label: "提醒",
    tagline: "异常与待确认",
    expression: "alert",
    inkAsset: "avatars/xiaoyang-ink-command.webp",
  },
  sleepy: {
    mood: "sleepy",
    label: "犯困",
    tagline: "安静打盹值班",
    expression: "idle",
    inkAsset: "mascot/sleepy.webp",
  },
} as const;

export const XIAOYANG_STYLE_IDS = ["xiaoyang", "xiaoyang-ink"] as const;
export type XiaoyangStyleId = (typeof XIAOYANG_STYLE_IDS)[number];

export interface XiaoyangStyleOption {
  id: XiaoyangStyleId;
  label: string;
  tagline: string;
}

/** Legacy 2-style projection preserved for backwards compatibility. */
export const XIAOYANG_STYLE_OPTIONS: readonly XiaoyangStyleOption[] = [
  { id: "xiaoyang", label: "小羊", tagline: "漫绘小羊" },
  { id: "xiaoyang-ink", label: "团子", tagline: "灵动简笔" },
] as const;

export const COMPANION_CHARACTER_IDS = [
  "xiaoyang",
  "xiaoyang-color",
  "xiaoyang-ink",
  "xiaoyang-ink-pocket-wave",
  "kuro-cat",
  "shiba-dev",
  "fox-architect",
  "panda-ops",
] as const;
export type CompanionCharacterId = (typeof COMPANION_CHARACTER_IDS)[number];

export interface CompanionCharacterEntry {
  id: CompanionCharacterId;
  name: string;
  tagline: string;
  previewAsset: string;
  kind: "ink-poses" | "color-animated" | "living-svg" | "pocket-poses" | "kinetic-portrait";
}

/** Curated 8-avatar dynamic companion roster: full-color companions promoted to Slots 1–6, legacy ink poses folded into Slots 7–8. */
export const COMPANION_CHARACTERS: readonly CompanionCharacterEntry[] = [
  { id: "xiaoyang-color", name: "绵绵", tagline: "彩色小羊", previewAsset: "companions/color-xiaoyang/default.webp", kind: "color-animated" },
  { id: "xiaoyang-ink", name: "团子", tagline: "星夜小羊", previewAsset: "avatars/xiaoyang-night.webp", kind: "kinetic-portrait" },
  { id: "kuro-cat", name: "小黑", tagline: "值守黑猫", previewAsset: "avatars/kuro-cat.webp", kind: "kinetic-portrait" },
  { id: "shiba-dev", name: "柴宝", tagline: "元气柴犬", previewAsset: "avatars/shiba-dev.webp", kind: "kinetic-portrait" },
  { id: "fox-architect", name: "小狐", tagline: "冷静智囊", previewAsset: "avatars/fox-architect.webp", kind: "kinetic-portrait" },
  { id: "panda-ops", name: "滚滚", tagline: "稳重熊猫", previewAsset: "avatars/panda-ops.webp", kind: "kinetic-portrait" },
  { id: "xiaoyang", name: "小羊", tagline: "漫绘小羊", previewAsset: "avatars/xiaoyang-ink.webp", kind: "ink-poses" },
  { id: "xiaoyang-ink-pocket-wave", name: "云朵", tagline: "口袋小羊", previewAsset: "avatars/xiaoyang-ink-pocket-wave.webp", kind: "pocket-poses" },
] as const;

const COMPANION_BY_ID = new Map<string, CompanionCharacterEntry>(COMPANION_CHARACTERS.map((c) => [c.id, c]));

/** Resolves any stored avatarId onto one of the 8 curated living companion characters. */
export function resolveCompanionCharacter(avatarId?: string | null): CompanionCharacterEntry {
  const id = (avatarId ?? assistantAvatarStore.get().avatarId ?? DEFAULT_ASSISTANT_AVATAR_ID).trim();
  const direct = COMPANION_BY_ID.get(id);
  if (direct) return direct;
  if (id === "xiaoyang-ink-pocket-peek" || id === "xiaoyang-ink-pocket-cheer") {
    return COMPANION_BY_ID.get("xiaoyang-ink-pocket-wave")!;
  }
  return COMPANION_CHARACTERS[0]!;
}

/** Normalizes any legacy/pose avatar ID onto the unified single-character Xiaoyang style. */
export function resolveUnifiedXiaoyangStyle(avatarId?: string | null): XiaoyangStyleId {
  const id = (avatarId ?? assistantAvatarStore.get().avatarId ?? DEFAULT_ASSISTANT_AVATAR_ID).trim();
  if (id === "xiaoyang-ink") return "xiaoyang-ink";
  return "xiaoyang";
}

export function resolveXiaoyangMoodAsset(mood: CompanionMood): string {
  return (COMPANION_MOOD_META[mood] ?? COMPANION_MOOD_META.idle).inkAsset;
}

/** Close-up ink sheep posters for Slot 1 (`xiaoyang`) — never jumps to pocket or full-body scenes. */
const XIAOYANG_CLOSEUP_MOOD_ASSET: Readonly<Record<CompanionMood, string>> = {
  idle: "avatars/xiaoyang-ink.webp",
  greeting: "avatars/xiaoyang-ink.webp",
  happy: "avatars/xiaoyang-ink.webp",
  curious: "call/listening.webp",
  listening: "call/listening.webp",
  thinking: "call/thinking.webp",
  searching: "call/thinking.webp",
  coding: "call/thinking.webp",
  schedule: "call/listening.webp",
  telemetry: "call/thinking.webp",
  alert: "call/thinking.webp",
  sleepy: "avatars/xiaoyang-ink.webp",
};

const COLOR_XIAOYANG_MOOD_ASSET: Readonly<Record<CompanionMood, string>> = {
  idle: "companions/color-xiaoyang/default.webp",
  greeting: "companions/color-xiaoyang/hello.webp",
  happy: "companions/color-xiaoyang/yay.webp",
  curious: "companions/color-xiaoyang/hello.webp",
  listening: "companions/color-xiaoyang/default.webp",
  thinking: "companions/color-xiaoyang/working.webp",
  searching: "companions/color-xiaoyang/working.webp",
  coding: "companions/color-xiaoyang/working.webp",
  schedule: "companions/color-xiaoyang/default.webp",
  telemetry: "companions/color-xiaoyang/working.webp",
  alert: "companions/color-xiaoyang/waiting.webp",
  sleepy: "companions/color-xiaoyang/sleepy.webp",
};

/** Pocket-only posters for Slot 4 (`xiaoyang-ink-pocket-wave`) — always stays inside the `>_` terminal pocket. */
const POCKET_XIAOYANG_MOOD_ASSET: Readonly<Record<CompanionMood, string>> = {
  idle: "avatars/xiaoyang-ink-pocket-peek.webp",
  greeting: "avatars/xiaoyang-ink-pocket-wave.webp",
  happy: "avatars/xiaoyang-ink-pocket-cheer.webp",
  curious: "avatars/xiaoyang-ink-pocket-peek.webp",
  listening: "avatars/xiaoyang-ink-pocket-peek.webp",
  thinking: "avatars/xiaoyang-ink-pocket-peek.webp",
  searching: "avatars/xiaoyang-ink-pocket-peek.webp",
  coding: "avatars/xiaoyang-ink-pocket-cheer.webp",
  schedule: "avatars/xiaoyang-ink-pocket-wave.webp",
  telemetry: "avatars/xiaoyang-ink-pocket-peek.webp",
  alert: "avatars/xiaoyang-ink-pocket-wave.webp",
  sleepy: "avatars/xiaoyang-ink-pocket-peek.webp",
};

const ANIMATED_ASSET_STILL_FALLBACK: Readonly<Record<string, string>> = {
  "companions/color-xiaoyang/working.webp": "companions/color-xiaoyang/working-still.webp",
  "call/listening.webp": "avatars/xiaoyang-ink.webp",
  "call/thinking.webp": "avatars/xiaoyang-ink.webp",
};

/** Resolves the live mood portrait asset for any of the 8 dynamic companions (zero cross-character leakage). */
export function resolveCompanionMoodAsset(
  characterId: CompanionCharacterId,
  mood: CompanionMood,
  opts?: { staticOnly?: boolean },
): string {
  let asset: string;
  if (characterId === "xiaoyang") {
    asset = XIAOYANG_CLOSEUP_MOOD_ASSET[mood] ?? XIAOYANG_CLOSEUP_MOOD_ASSET.idle;
  } else if (characterId === "xiaoyang-color") {
    asset = COLOR_XIAOYANG_MOOD_ASSET[mood] ?? COLOR_XIAOYANG_MOOD_ASSET.idle;
  } else if (characterId === "xiaoyang-ink") {
    asset = "avatars/xiaoyang-night.webp";
  } else if (characterId === "xiaoyang-ink-pocket-wave") {
    asset = POCKET_XIAOYANG_MOOD_ASSET[mood] ?? POCKET_XIAOYANG_MOOD_ASSET.idle;
  } else {
    asset = COMPANION_BY_ID.get(characterId)?.previewAsset ?? XIAOYANG_CLOSEUP_MOOD_ASSET.idle;
  }
  if (opts?.staticOnly && ANIMATED_ASSET_STILL_FALLBACK[asset]) {
    return ANIMATED_ASSET_STILL_FALLBACK[asset]!;
  }
  return asset;
}

/** Close-up ink sheep motion clips for Slot 1 (`xiaoyang`) — never jumps to pocket or full-body scenes. */
const XIAOYANG_CLOSEUP_MOOD_VIDEO: Readonly<Record<CompanionMood, string>> = {
  idle: "motion/xiaoyang-ink/idle.mp4",
  greeting: "motion/xiaoyang-ink/happy.mp4",
  happy: "motion/xiaoyang-ink/happy.mp4",
  curious: "motion/xiaoyang-ink/listening.mp4",
  listening: "motion/xiaoyang-ink/listening.mp4",
  thinking: "motion/xiaoyang-ink/thinking.mp4",
  searching: "motion/xiaoyang-ink/thinking.mp4",
  coding: "motion/xiaoyang-ink/thinking.mp4",
  schedule: "motion/xiaoyang-ink/listening.mp4",
  telemetry: "motion/xiaoyang-ink/thinking.mp4",
  alert: "motion/xiaoyang-ink/thinking.mp4",
  sleepy: "motion/xiaoyang-ink/idle.mp4",
};

/**
 * Resolves a real Veo/video motion clip for a companion + mood (checking user custom packs first,
 * then built-in character mood/expression packs). Strictly isolated per companion with zero
 * cross-character leakage. Returns `null` when `staticOnly` is true.
 */
export function resolveCompanionMoodMotionVideo(
  characterId: CompanionCharacterId,
  mood: CompanionMood,
  opts?: { staticOnly?: boolean },
): string | null {
  if (opts?.staticOnly) return null;
  const expr = moodToCompanionExpression(mood);
  const custom = assistantAvatarStore.get().customMotionPacks[characterId];
  const fromCustom = custom?.[expr] ?? custom?.idle;
  if (fromCustom) return fromCustom;
  if (characterId === "xiaoyang") {
    return XIAOYANG_CLOSEUP_MOOD_VIDEO[mood] ?? XIAOYANG_CLOSEUP_MOOD_VIDEO.idle;
  }
  return resolveAssistantMotionAsset(characterId, expr);
}

export function moodToCompanionExpression(mood: CompanionMood): CompanionExpression {
  return (COMPANION_MOOD_META[mood] ?? COMPANION_MOOD_META.idle).expression;
}

const NEGATED_HAPPY_RE =
  /(?:没|没有|未|还没|还没有|并未|并不|不太|不够|不|无法|未能)\s*(?:完成|通过|全绿|搞定|成功|合并|发布|上线|满意|开心|喜欢|好用|好看|行|ok|ready)|(?:not|no|never|didn['’]?t|don['’]?t|doesn['’]?t|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|haven['’]?t|hasn['’]?t|won['’]?t|can['’]?t)\s+(?:yet\s+)?(?:done|fixed|pass(?:ed)?|green|merged|ready|success(?:ful)?|great|good|nice|awesome|happy|working|ok)/i;
const MOOD_GREETING_RE = /(?:^|[\s,，!！。])(?:你好|您好|嗨|哈喽|早安|早上好|下午好|晚上好|在吗|\b(?:hello|hi|hey|yo|good\s+morning|good\s+evening)\b)(?:$|[\s,，!！。呀啊呢嘛~～])/i;
const MOOD_ALERT_RE = /(报错|失败|异常|错误|阻塞|需要你|待确认|无法|超时|崩溃|卡死|卡顿|很卡|太卡|好卡|特别卡|非常卡|丑|bug|error|failed|crash|broken|blocked|warning|timeout|laggy)/i;
const MOOD_HAPPY_RE = /(谢谢|感谢|太棒|厉害|好看|喜欢|牛|赞|完成|通过|全绿|搞定|成功|已合并|已发布|上线|没问题|好的|哈哈|嘿嘿|nice|awesome|great|thanks|thank\s+you|done|passed|green|merged|ready|fixed|success)/i;
const MOOD_SCHEDULE_RE = /(日程|日历|任务列表|任务|待办|提醒|排期|明天|定时|闹钟|计划|schedule|calendar|task|todo|remind)/i;
const MOOD_TELEMETRY_RE = /(内存|cpu|占用|负载|监控|遥测|性能|主机|服务器|延迟|掉帧|唤醒|metrics|memory|ram|perf|telemetry|latency|host)/i;
const MOOD_CODING_RE = /(代码|重构|修复|测试|编译|提交|分支|合并|发版|工作台|终端|pr\b|commit|diff|git|build|test|refactor|fix|deploy|code)/i;
const MOOD_SEARCHING_RE = /(调研|搜索|查一下|帮我查|查查|看看|网页|浏览器|github|开源|项目|资料|文档|新闻|search|research|browse|check|lookup|trending)/i;
const MOOD_SLEEPY_RE = /(好困|困了|累了|下课|休息|睡觉|晚安|摸鱼|sleepy|tired|goodnight)/i;
const MOOD_CURIOUS_RE = /(吗[？?]?$|呢[？?]?$|怎么|为什么|啥|什么|哪里|哪个|是不是|有没有|能不能|[？?])/;

/**
 * Pure zero-compute local message emotion & intent matcher (<0.05 ms, zero network/LLM).
 * Handles both Chinese and English messages with negation guards so negative phrasing
 * like "还没完成" never triggers a false happy expression.
 */
export function matchMessageEmotion(rawText?: string | null): CompanionMood | null {
  const text = (rawText ?? "").trim();
  if (!text) return null;

  if (MOOD_ALERT_RE.test(text) || NEGATED_HAPPY_RE.test(text)) return "alert";
  if (MOOD_GREETING_RE.test(text)) return "greeting";
  if (MOOD_SLEEPY_RE.test(text)) return "sleepy";
  if (MOOD_HAPPY_RE.test(text)) return "happy";
  if (MOOD_SCHEDULE_RE.test(text)) return "schedule";
  if (MOOD_TELEMETRY_RE.test(text)) return "telemetry";
  if (MOOD_SEARCHING_RE.test(text)) return "searching";
  if (MOOD_CODING_RE.test(text)) return "coding";
  if (MOOD_CURIOUS_RE.test(text)) return "curious";
  return null;
}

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

/**
 * Unified 12-mood real-time companion mood resolver.
 * Reacts immediately to active busy phases, live composer draft text, alerts, and the latest
 * real conversation turn (both user and assistant messages, without background notices drowning it out).
 */
export function deriveCompanionMood(input: {
  busy: boolean;
  busyLabel?: string | null;
  userTyping?: boolean;
  draftText?: string | null;
  blockedCount?: number;
  hasError?: boolean;
  lastConversationRole?: "user" | "assistant" | null;
  lastConversationText?: string | null;
  lastNoticeText?: string | null;
}): CompanionMood {
  if (input.busy) {
    const lbl = (input.busyLabel ?? "").trim();
    if (/(查|搜|浏览|网页|读|看|找|检索|search|browse|read|fetch|look)/i.test(lbl)) return "searching";
    if (/(编|写|改|测|构建|编译|修|code|build|test|fix|edit)/i.test(lbl)) return "coding";
    if (/(日程|任务|提醒|排期|日历|calendar|task|schedule)/i.test(lbl)) return "schedule";
    if (/(遥测|主机|监控|巡检|内存|CPU|metrics|host)/i.test(lbl)) return "telemetry";
    return "thinking";
  }

  if (input.userTyping) {
    const draftMood = matchMessageEmotion(input.draftText);
    if (draftMood) return draftMood;
    return "listening";
  }

  if (input.hasError) return "alert";

  const convoText = (input.lastConversationText ?? "").trim();
  if (convoText) {
    const matched = matchMessageEmotion(convoText);
    if (matched) return matched;
    if (input.lastConversationRole === "user") return "listening";
    // Neutral assistant conversation turn must stay idle (never leak background notice mood into active chat)
    return (input.blockedCount ?? 0) > 0 ? "alert" : "idle";
  }

  if ((input.blockedCount ?? 0) > 0) return "alert";

  const noticeText = (input.lastNoticeText ?? "").trim();
  if (noticeText) {
    if (MOOD_ALERT_RE.test(noticeText)) return "alert";
    if (MOOD_HAPPY_RE.test(noticeText) && !NEGATED_HAPPY_RE.test(noticeText)) return "happy";
  }

  return "idle";
}
