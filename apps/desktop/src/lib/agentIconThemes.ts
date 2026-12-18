/**
 * Agent Icon Theme store: manages the 5 curated built-in themes (`default` Official,
 * `uniflo-mono`, `pocket-cute`, `soft-badge`, `terminal-mono`) plus locally imported
 * XSS-validated `AgentIconThemePackV1` packs, synced with `settingsStore` & Relay.
 */
import { useSyncExternalStore } from "react";
import {
  BUILTIN_AGENT_ICON_THEMES,
  DEFAULT_AGENT_ICON_THEME_ID,
  mergeAgentIconThemePack,
  normalizeAgentIconThemeId,
  resolveAgentIconSpec,
  validateAgentIconThemePack,
  type AgentIconRenderMode,
  type AgentIconShapeContainer,
  type AgentIconThemePackV1,
  type MergedAgentIconThemePack,
  type ResolvedAgentIconSpec,
} from "@herdr-pocket/protocol";
import { settingsStore, updateSettings } from "./store";

export interface InstalledAgentIconTheme {
  pack: AgentIconThemePackV1;
  source: "local";
  installedAt: number;
}

export interface AgentIconThemeState {
  activeId: string;
  installed: InstalledAgentIconTheme[];
}

export interface AgentIconThemeListItem {
  pack: AgentIconThemePackV1;
  source: "builtin" | "local";
  installed?: InstalledAgentIconTheme;
}

export interface AgentIconThemeGalleryCard {
  id: string;
  name: string;
  nameZh: string;
  version: string;
  renderMode: AgentIconRenderMode;
  container: AgentIconShapeContainer;
  previewHarnesses: readonly string[];
  descriptionZh: string;
  tags: string[];
  source: "builtin" | "local";
}

export interface InstalledAgentIconSelectOption {
  value: string;
  label: string;
  badge: string;
  group?: string;
  swatches?: readonly string[];
}

export type AgentIconImportResult =
  | { ok: true; pack: AgentIconThemePackV1; replaced: boolean }
  | { ok: false; errors: string[] };

const ACTIVE_AGENT_ICON_THEME_KEY = "herdr-pocket-agent-icon-theme-active-v1";
const INSTALLED_AGENT_ICON_THEMES_KEY = "herdr-pocket-agent-icon-themes-v1";

/** Validated offline built-in agent icon themes. */
export const VALID_BUILTIN_AGENT_ICON_THEMES: readonly AgentIconThemePackV1[] = BUILTIN_AGENT_ICON_THEMES.flatMap(
  (raw) => {
    const res = validateAgentIconThemePack(raw);
    return res.ok ? [res.value] : [];
  },
);

const BUILTIN_BY_ID = new Map(VALID_BUILTIN_AGENT_ICON_THEMES.map((p) => [p.id, p]));
const FALLBACK_BASE_PACK = BUILTIN_BY_ID.get(DEFAULT_AGENT_ICON_THEME_ID) ?? VALID_BUILTIN_AGENT_ICON_THEMES[0]!;

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readJson(key: string): unknown {
  try {
    const raw = storage()?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, v: unknown): void {
  try {
    storage()?.setItem(key, JSON.stringify(v));
  } catch {
    // storage unavailable or quota exceeded
  }
}

function loadInstalled(): InstalledAgentIconTheme[] {
  const raw = readJson(INSTALLED_AGENT_ICON_THEMES_KEY);
  if (!Array.isArray(raw)) return [];
  const out: InstalledAgentIconTheme[] = [];
  for (const x of raw) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue;
    const obj = x as Record<string, unknown>;
    if (obj.source !== "local") continue;
    const res = validateAgentIconThemePack(obj.pack);
    if (!res.ok || res.value.id === DEFAULT_AGENT_ICON_THEME_ID) continue;
    out.push({
      pack: res.value,
      source: "local",
      installedAt: typeof obj.installedAt === "number" ? obj.installedAt : 0,
    });
  }
  return out;
}

function resolveKnownActiveId(candidate: string, installed: InstalledAgentIconTheme[]): string {
  const normalized = normalizeAgentIconThemeId(candidate);
  if (BUILTIN_BY_ID.has(normalized) || installed.some((t) => t.pack.id === normalized)) {
    return normalized;
  }
  return DEFAULT_AGENT_ICON_THEME_ID;
}

function initialState(): AgentIconThemeState {
  const installed = loadInstalled();
  const fromSettings = settingsStore.get().agentIconTheme;
  let fromKey: string | null = null;
  try {
    fromKey = storage()?.getItem(ACTIVE_AGENT_ICON_THEME_KEY) ?? null;
  } catch {
    fromKey = null;
  }
  const chosen =
    fromSettings && fromSettings !== DEFAULT_AGENT_ICON_THEME_ID
      ? fromSettings
      : fromKey ?? fromSettings ?? DEFAULT_AGENT_ICON_THEME_ID;
  const activeId = resolveKnownActiveId(chosen, installed);
  return { activeId, installed };
}

let state: AgentIconThemeState = initialState();
const listeners = new Set<() => void>();
let mergedCacheByInstalled = new WeakMap<InstalledAgentIconTheme[], Map<string, MergedAgentIconThemePack>>();

function invalidateMergedCache(): void {
  mergedCacheByInstalled = new WeakMap<InstalledAgentIconTheme[], Map<string, MergedAgentIconThemePack>>();
}

function setState(next: AgentIconThemeState): void {
  if (next.activeId === state.activeId && next.installed === state.installed) return;
  const installedChanged = next.installed !== state.installed;
  state = next;
  if (installedChanged) invalidateMergedCache();
  for (const l of listeners) l();
}

// Keep in sync when Relay/remote sync updates `settingsStore.agentIconTheme`.
settingsStore.subscribe(() => {
  const remoteId = resolveKnownActiveId(settingsStore.get().agentIconTheme, state.installed);
  if (remoteId !== state.activeId) {
    try {
      storage()?.setItem(ACTIVE_AGENT_ICON_THEME_KEY, remoteId);
    } catch {
      // ignore
    }
    setState({ ...state, activeId: remoteId });
  }
});

export const agentIconThemeStore = {
  get: (): AgentIconThemeState => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  use<U>(selector: (s: AgentIconThemeState) => U): U {
    return useSyncExternalStore(agentIconThemeStore.subscribe, () => selector(state), () => selector(state));
  },
  reloadFromStorage(): void {
    invalidateMergedCache();
    setState(initialState());
  },
};

/** Built-in and locally installed agent icon theme packs. */
export function availableAgentIconThemes(s: AgentIconThemeState = state): AgentIconThemeListItem[] {
  const byId = new Map<string, AgentIconThemeListItem>();
  for (const p of VALID_BUILTIN_AGENT_ICON_THEMES) byId.set(p.id, { pack: p, source: "builtin" });
  for (const t of s.installed) {
    if (t.pack.id === DEFAULT_AGENT_ICON_THEME_ID) continue;
    byId.set(t.pack.id, { pack: t.pack, source: "local", installed: t });
  }
  return [...byId.values()];
}

export function getAgentIconThemePack(id: string, s: AgentIconThemeState = state): AgentIconThemePackV1 | null {
  if (id === DEFAULT_AGENT_ICON_THEME_ID) return BUILTIN_BY_ID.get(id) ?? null;
  return s.installed.find((t) => t.pack.id === id)?.pack ?? BUILTIN_BY_ID.get(id) ?? null;
}

/** Returns the inheritance-merged agent icon theme pack for `id`. */
export function getMergedAgentIconTheme(
  id: string = state.activeId,
  s: AgentIconThemeState = state,
): MergedAgentIconThemePack {
  let byId = mergedCacheByInstalled.get(s.installed);
  if (!byId) {
    byId = new Map<string, MergedAgentIconThemePack>();
    mergedCacheByInstalled.set(s.installed, byId);
  }
  const hit = byId.get(id);
  if (hit) return hit;
  const pack = getAgentIconThemePack(id, s) ?? FALLBACK_BASE_PACK;
  const merged = mergeAgentIconThemePack(
    pack,
    (parentId) => getAgentIconThemePack(parentId, s) ?? BUILTIN_BY_ID.get(parentId) ?? null,
    FALLBACK_BASE_PACK,
  );
  byId.set(id, merged);
  return merged;
}

/** Resolves a harness / shell against the active (or specified) agent icon theme. */
export function resolveActiveAgentIcon(
  opts: { harness?: string | null; isShell?: boolean; mode?: "light" | "dark"; themeId?: string },
  s: AgentIconThemeState = state,
): ResolvedAgentIconSpec {
  const merged = getMergedAgentIconTheme(opts.themeId ?? s.activeId, s);
  return resolveAgentIconSpec(merged, opts);
}

function persistInstalled(list: InstalledAgentIconTheme[]): void {
  writeJson(INSTALLED_AGENT_ICON_THEMES_KEY, list);
}

function upsertInstalled(entry: InstalledAgentIconTheme): void {
  const list = [...state.installed.filter((t) => t.pack.id !== entry.pack.id), entry];
  persistInstalled(list);
  setState({ ...state, installed: list });
}

/** Activates an available agent icon theme immediately (live UI refresh + cross-device sync). */
export function setActiveAgentIconTheme(id: string, opts?: { fromRemote?: boolean }): boolean {
  if (!getAgentIconThemePack(id)) return false;
  try {
    storage()?.setItem(ACTIVE_AGENT_ICON_THEME_KEY, id);
  } catch {
    // ignore
  }
  setState({ ...state, activeId: id });
  if (settingsStore.get().agentIconTheme !== id) {
    updateSettings({ agentIconTheme: id }, opts);
  }
  return true;
}

/** Removes a locally imported custom agent icon theme; built-in themes remain intact. */
export function uninstallAgentIconTheme(id: string): void {
  const list = state.installed.filter((t) => t.pack.id !== id);
  persistInstalled(list);
  const nextActive =
    state.activeId === id && !BUILTIN_BY_ID.has(id) ? DEFAULT_AGENT_ICON_THEME_ID : state.activeId;
  if (nextActive !== state.activeId) {
    try {
      storage()?.setItem(ACTIVE_AGENT_ICON_THEME_KEY, nextActive);
    } catch {
      // ignore
    }
    updateSettings({ agentIconTheme: nextActive });
  }
  setState({ activeId: nextActive, installed: list });
}

/** Validates a local `agent-icon-theme.json`, installs or updates it, and activates it. */
export function importAgentIconThemeJson(text: string, now = Date.now()): AgentIconImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["不是有效的 JSON 文件"] };
  }
  const r = validateAgentIconThemePack(raw);
  if (!r.ok) return r;
  if (r.value.id === DEFAULT_AGENT_ICON_THEME_ID) {
    return { ok: false, errors: [`${DEFAULT_AGENT_ICON_THEME_ID} 是默认内置智能体图标主题，请换一个 id 再导入`] };
  }
  const replaced = state.installed.some((t) => t.pack.id === r.value.id) || BUILTIN_BY_ID.has(r.value.id);
  upsertInstalled({ pack: r.value, source: "local", installedAt: now });
  setActiveAgentIconTheme(r.value.id);
  return { ok: true, pack: r.value, replaced };
}

/** Exports a valid `agent-icon-theme.json` template for `id` (defaults to the active theme). */
export function exportAgentIconThemeTemplate(id: string = state.activeId): string {
  const pack = getAgentIconThemePack(id) ?? FALLBACK_BASE_PACK;
  return `${JSON.stringify(pack, null, 2)}\n`;
}

/** Filters built-in and locally installed agent icon themes into gallery cards. */
export function buildAgentIconThemeGallery(
  query: string,
  s: AgentIconThemeState = state,
): AgentIconThemeGalleryCard[] {
  const cards: AgentIconThemeGalleryCard[] = availableAgentIconThemes(s).map((t) => ({
    id: t.pack.id,
    name: t.pack.name,
    nameZh: t.pack.nameZh,
    version: t.pack.version,
    renderMode: t.pack.renderMode,
    container: t.pack.container,
    previewHarnesses: t.pack.previewHarnesses,
    descriptionZh: t.pack.descriptionZh,
    tags: t.pack.tags,
    source: t.source,
  }));
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return cards;
  return cards.filter((c) => {
    const hay = `${c.id} ${c.name} ${c.nameZh} ${c.renderMode} ${c.tags.join(" ")} ${c.descriptionZh}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function formatAgentIconOptionLabel(nameZh: string, name: string): string {
  const zh = nameZh.trim();
  const en = name.trim();
  if (!en || zh.toLowerCase().includes(en.toLowerCase())) return zh;
  return `${zh} · ${en}`;
}

const MODE_SWATCHES: Record<AgentIconRenderMode, readonly string[]> = {
  "official-color": ["#D97757", "#4F46E5", "#3186FF"],
  monochrome: ["#52525B", "#71717A", "#A1A1AA"],
  sticker: ["#FFDCCB", "#CFF1E5", "#E6DCFF"],
  "tinted-badge": ["#D97757", "#10B981", "#7C3AED"],
  monogram: ["#18181B", "#71717A", "#E4E4E7"],
};

/** Builds PocketSelect options for built-in and locally imported agent icon themes. */
export function buildInstalledAgentIconThemeOptions(
  s: AgentIconThemeState = state,
): InstalledAgentIconSelectOption[] {
  const local = availableAgentIconThemes(s);
  const custom = local.filter((t) => t.source !== "builtin");
  const builtins = local.filter((t) => t.source === "builtin");
  const toOpt = (t: (typeof local)[number], group?: string): InstalledAgentIconSelectOption => ({
    value: t.pack.id,
    label: formatAgentIconOptionLabel(t.pack.nameZh, t.pack.name),
    badge: t.source === "local" ? "本地" : t.pack.id === DEFAULT_AGENT_ICON_THEME_ID ? "默认" : "内置",
    ...(group ? { group } : {}),
    swatches: MODE_SWATCHES[t.pack.renderMode],
  });
  if (custom.length === 0) return builtins.map((t) => toOpt(t));
  return [
    ...custom.map((t) => toOpt(t, "本地自定义")),
    ...builtins.map((t) => toOpt(t, "内置图标主题")),
  ];
}

export { DEFAULT_AGENT_ICON_THEME_ID };
