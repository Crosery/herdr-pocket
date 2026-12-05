/**
 * File Icon Theme store: manages built-in, marketplace-downloaded, and locally imported
 * `FileIconThemePackV1` icon themes with Mainland China mirror racing, SHA-256 verification,
 * persistence, and O(1) memoized icon resolution.
 */
import { useSyncExternalStore } from "react";
import {
  DEFAULT_FILE_ICON_THEME_ID,
  isNewerSemver,
  mergeFileIconThemePack,
  resolveFileIconSpec,
  validateFileIconThemePack,
  type FileIconFolderStyle,
  type FileIconStyle,
  type FileIconThemePackV1,
  type FileIconThemePreviewV1,
  type FileIconThemeRegistryEntryV1,
  type MergedFileIconThemePack,
  type ResolvedFileIconSpec,
} from "@herdr-pocket/protocol";
import { BUILTIN_FILE_ICON_THEMES } from "./fileIconPresets";
import {
  fetchTextWithMirrors,
  iconThemeFileUrl,
  storeIconThemeEntries,
  themeStore,
  type FetchTextOptions,
  type ThemeSourceKind,
  type ThemeState,
} from "./themes";

export interface InstalledFileIconTheme {
  pack: FileIconThemePackV1;
  source: "store" | "local";
  sourceId?: string;
  sha256?: string;
  installedAt: number;
}

export interface FileIconThemeState {
  activeId: string;
  installed: InstalledFileIconTheme[];
}

export interface FileIconThemeListItem {
  pack: FileIconThemePackV1;
  source: ThemeSourceKind;
  installed?: InstalledFileIconTheme;
}

export interface FileIconThemeGalleryCard {
  id: string;
  name: string;
  nameZh: string;
  version: string;
  style: FileIconStyle;
  folderStyle: FileIconFolderStyle;
  preview: FileIconThemePreviewV1;
  descriptionZh: string;
  tags: string[];
  source: ThemeSourceKind;
  /** Store entry to install from (store-only cards, or an update for an installed one). */
  store?: { sourceId: string; version: string; entry: FileIconThemeRegistryEntryV1 };
}

export interface InstalledFileIconSelectOption {
  value: string;
  label: string;
  badge: string;
  group?: string;
  swatches?: readonly string[];
}

export type FileIconImportResult =
  | { ok: true; pack: FileIconThemePackV1; replaced: boolean }
  | { ok: false; errors: string[] };

const ACTIVE_ICON_THEME_KEY = "herdr-pocket-icon-theme-active-v1";
const INSTALLED_ICON_THEMES_KEY = "herdr-pocket-icon-theme-installed-v1";

/** Validated offline built-in icon themes. */
export const VALID_BUILTIN_FILE_ICON_THEMES: readonly FileIconThemePackV1[] = BUILTIN_FILE_ICON_THEMES.flatMap((raw) => {
  const res = validateFileIconThemePack(raw);
  return res.ok ? [res.value] : [];
});

const BUILTIN_BY_ID = new Map(VALID_BUILTIN_FILE_ICON_THEMES.map((p) => [p.id, p]));
const FALLBACK_BASE_PACK = BUILTIN_BY_ID.get(DEFAULT_FILE_ICON_THEME_ID) ?? VALID_BUILTIN_FILE_ICON_THEMES[0]!;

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

function loadInstalled(): InstalledFileIconTheme[] {
  const raw = readJson(INSTALLED_ICON_THEMES_KEY);
  if (!Array.isArray(raw)) return [];
  const out: InstalledFileIconTheme[] = [];
  for (const x of raw) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue;
    const obj = x as Record<string, unknown>;
    if (obj.source !== "store" && obj.source !== "local") continue;
    const res = validateFileIconThemePack(obj.pack);
    // Never allow shadowing the non-removable built-in default icon theme (`vscode-material`).
    if (!res.ok || res.value.id === DEFAULT_FILE_ICON_THEME_ID) continue;
    out.push({
      pack: res.value,
      source: obj.source,
      ...(typeof obj.sourceId === "string" ? { sourceId: obj.sourceId } : {}),
      ...(typeof obj.sha256 === "string" ? { sha256: obj.sha256 } : {}),
      installedAt: typeof obj.installedAt === "number" ? obj.installedAt : 0,
    });
  }
  return out;
}

function initialState(): FileIconThemeState {
  const installed = loadInstalled();
  let active = DEFAULT_FILE_ICON_THEME_ID;
  try {
    active = storage()?.getItem(ACTIVE_ICON_THEME_KEY) ?? DEFAULT_FILE_ICON_THEME_ID;
  } catch {
    active = DEFAULT_FILE_ICON_THEME_ID;
  }
  const known = BUILTIN_BY_ID.has(active) || installed.some((t) => t.pack.id === active);
  return {
    activeId: known ? active : DEFAULT_FILE_ICON_THEME_ID,
    installed,
  };
}

let state: FileIconThemeState = initialState();
const listeners = new Set<() => void>();
// Cache merged packs per immutable `installed` list (plus explicit clear when `installed` changes) so parent updates/uninstalls never leave stale child merges.
let mergedCacheByInstalled = new WeakMap<InstalledFileIconTheme[], Map<string, MergedFileIconThemePack>>();

function invalidateMergedCache(): void {
  mergedCacheByInstalled = new WeakMap<InstalledFileIconTheme[], Map<string, MergedFileIconThemePack>>();
}

function setState(next: FileIconThemeState): void {
  const installedChanged = next.installed !== state.installed;
  state = next;
  if (installedChanged) invalidateMergedCache();
  for (const l of listeners) l();
}

export const fileIconThemeStore = {
  get: (): FileIconThemeState => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  use<U>(selector: (s: FileIconThemeState) => U): U {
    return useSyncExternalStore(fileIconThemeStore.subscribe, () => selector(state), () => selector(state));
  },
  reloadFromStorage(): void {
    invalidateMergedCache();
    setState(initialState());
  },
};

/** Built-in and installed icon theme packs (an installed pack with a built-in id shadows it). */
export function availableFileIconThemes(s: FileIconThemeState = state): FileIconThemeListItem[] {
  const byId = new Map<string, FileIconThemeListItem>();
  for (const p of VALID_BUILTIN_FILE_ICON_THEMES) byId.set(p.id, { pack: p, source: "builtin" });
  for (const t of s.installed) {
    if (t.pack.id === DEFAULT_FILE_ICON_THEME_ID) continue;
    byId.set(t.pack.id, { pack: t.pack, source: t.source, installed: t });
  }
  return [...byId.values()];
}

export function getFileIconThemePack(id: string, s: FileIconThemeState = state): FileIconThemePackV1 | null {
  if (id === DEFAULT_FILE_ICON_THEME_ID) return BUILTIN_BY_ID.get(id) ?? null;
  return s.installed.find((t) => t.pack.id === id)?.pack ?? BUILTIN_BY_ID.get(id) ?? null;
}

/** Returns the fully merged (inheritance-resolved) icon theme pack for `id`, invalidated whenever `installed` changes. */
export function getMergedFileIconTheme(id: string = state.activeId, s: FileIconThemeState = state): MergedFileIconThemePack {
  let byId = mergedCacheByInstalled.get(s.installed);
  if (!byId) {
    byId = new Map<string, MergedFileIconThemePack>();
    mergedCacheByInstalled.set(s.installed, byId);
  }
  const hit = byId.get(id);
  if (hit) return hit;
  const pack = getFileIconThemePack(id, s) ?? FALLBACK_BASE_PACK;
  const merged = mergeFileIconThemePack(
    pack,
    (parentId) => getFileIconThemePack(parentId, s) ?? BUILTIN_BY_ID.get(parentId) ?? null,
    FALLBACK_BASE_PACK,
  );
  byId.set(id, merged);
  return merged;
}

/** Resolves a file or directory name against the active (or specified) icon theme. */
export function resolveActiveFileIcon(
  opts: { name: string; isDir?: boolean; expanded?: boolean; mode?: "light" | "dark"; themeId?: string },
  s: FileIconThemeState = state,
): ResolvedFileIconSpec {
  const merged = getMergedFileIconTheme(opts.themeId ?? s.activeId, s);
  return resolveFileIconSpec(merged, opts);
}

function persistInstalled(list: InstalledFileIconTheme[]): void {
  writeJson(INSTALLED_ICON_THEMES_KEY, list);
}

function upsertInstalled(entry: InstalledFileIconTheme): void {
  const list = [...state.installed.filter((t) => t.pack.id !== entry.pack.id), entry];
  persistInstalled(list);
  setState({ ...state, installed: list });
}

/** Activates an available file icon theme immediately (live UI refresh across all trees & tabs). */
export function setActiveFileIconTheme(id: string): boolean {
  if (!getFileIconThemePack(id)) return false;
  try {
    storage()?.setItem(ACTIVE_ICON_THEME_KEY, id);
  } catch {
    // storage unavailable
  }
  setState({ ...state, activeId: id });
  return true;
}

/** Removes a store-downloaded or locally imported icon theme; built-in themes remain intact. */
export function uninstallFileIconTheme(id: string): void {
  const list = state.installed.filter((t) => t.pack.id !== id);
  persistInstalled(list);
  const nextActive =
    state.activeId === id && !BUILTIN_BY_ID.has(id) ? DEFAULT_FILE_ICON_THEME_ID : state.activeId;
  if (nextActive !== state.activeId) {
    try {
      storage()?.setItem(ACTIVE_ICON_THEME_KEY, nextActive);
    } catch {
      // ignore
    }
  }
  setState({ activeId: nextActive, installed: list });
}

/** Downloads, SHA-256 verifies, validates, installs, and (by default) activates a store icon theme. */
export async function installFileIconThemeFromStore(
  sourceId: string,
  entry: FileIconThemeRegistryEntryV1,
  opts: FetchTextOptions & { activate?: boolean } = {},
): Promise<FileIconThemePackV1> {
  if (entry.id === DEFAULT_FILE_ICON_THEME_ID) {
    throw new Error(`${DEFAULT_FILE_ICON_THEME_ID} 是默认内置图标主题，不可覆盖`);
  }
  const src = themeStore.get().sources.find((s) => s.id === sourceId);
  if (!src) throw new Error("扩展源不存在");
  const activeBefore = state.activeId;
  const { text } = await fetchTextWithMirrors(iconThemeFileUrl(src, entry), {
    ...opts,
    expectedSha256: entry.sha256,
  });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("icon-theme.json 不是有效的 JSON");
  }
  const r = validateFileIconThemePack(raw);
  if (!r.ok) throw new Error(`图标主题校验失败：${r.errors.slice(0, 3).join("；")}`);
  if (r.value.id !== entry.id) throw new Error("图标主题文件 id 与商店条目不一致");
  if (r.value.id === DEFAULT_FILE_ICON_THEME_ID) {
    throw new Error(`${DEFAULT_FILE_ICON_THEME_ID} 是默认内置图标主题，不可覆盖`);
  }
  upsertInstalled({
    pack: r.value,
    source: "store",
    sourceId,
    sha256: entry.sha256,
    installedAt: Date.now(),
  });
  if (opts.activate !== false && (state.activeId === activeBefore || state.activeId === r.value.id)) {
    setActiveFileIconTheme(r.value.id);
  }
  return r.value;
}

/** Validates a local `icon-theme.json`, installs or updates the same id, and activates it. */
export function importFileIconThemeJson(text: string, now = Date.now()): FileIconImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["不是有效的 JSON 文件"] };
  }
  const r = validateFileIconThemePack(raw);
  if (!r.ok) return r;
  if (r.value.id === DEFAULT_FILE_ICON_THEME_ID) {
    return { ok: false, errors: [`${DEFAULT_FILE_ICON_THEME_ID} 是默认内置图标主题，请换一个 id 再导入`] };
  }
  const replaced = state.installed.some((t) => t.pack.id === r.value.id) || BUILTIN_BY_ID.has(r.value.id);
  upsertInstalled({ pack: r.value, source: "local", installedAt: now });
  setActiveFileIconTheme(r.value.id);
  return { ok: true, pack: r.value, replaced };
}

/** Exports a valid `icon-theme.json` for `id` (defaults to the active icon theme). */
export function exportFileIconThemeTemplate(id: string = state.activeId): string {
  const pack = getFileIconThemePack(id) ?? FALLBACK_BASE_PACK;
  return `${JSON.stringify(pack, null, 2)}\n`;
}

/** Merges built-in, installed, and remote store icon themes into gallery cards. */
export function buildFileIconThemeGallery(
  filter: "all" | "installed" | "store",
  query: string,
  s: FileIconThemeState = state,
  ts: ThemeState = themeStore.get(),
): FileIconThemeGalleryCard[] {
  const local = availableFileIconThemes(s);
  const localIds = new Set(local.map((t) => t.pack.id));
  const remote = storeIconThemeEntries(ts);
  const remoteById = new Map(remote.map((r) => [r.entry.id, r]));
  const cards: FileIconThemeGalleryCard[] = [];

  if (filter !== "store") {
    for (const t of local) {
      const r = remoteById.get(t.pack.id);
      cards.push({
        id: t.pack.id,
        name: t.pack.name,
        nameZh: t.pack.nameZh,
        version: t.pack.version,
        style: t.pack.style,
        folderStyle: t.pack.folderStyle,
        preview: t.pack.preview,
        descriptionZh: t.pack.descriptionZh,
        tags: t.pack.tags,
        source: t.source,
        ...(r && t.source !== "local" && t.pack.id !== DEFAULT_FILE_ICON_THEME_ID && isNewerSemver(r.entry.version, t.pack.version)
          ? { store: { sourceId: r.sourceId, version: r.entry.version, entry: r.entry } }
          : {}),
      });
    }
  }

  if (filter !== "installed") {
    for (const r of remote) {
      if (localIds.has(r.entry.id)) continue;
      const e = r.entry;
      cards.push({
        id: e.id,
        name: e.name,
        nameZh: e.nameZh,
        version: e.version,
        style: e.style,
        folderStyle: e.folderStyle,
        preview: e.preview,
        descriptionZh: e.descriptionZh,
        tags: e.tags,
        source: "store",
        store: { sourceId: r.sourceId, version: e.version, entry: e },
      });
    }
  }

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return cards;
  return cards.filter((c) => {
    const hay = `${c.id} ${c.name} ${c.nameZh} ${c.style} ${c.tags.join(" ")} ${c.descriptionZh}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function formatIconOptionLabel(nameZh: string, name: string): string {
  const zh = nameZh.trim();
  const en = name.trim();
  if (!en || zh.toLowerCase().includes(en.toLowerCase())) return zh;
  return `${zh} · ${en}`;
}

const MONO_SWATCHES: readonly string[] = ["#64748B", "#94A3B8", "#CBD5E1"];

/** Builds PocketSelect options (with live swatch dots) for installed and built-in file icon themes. */
export function buildInstalledFileIconThemeOptions(s: FileIconThemeState = state): InstalledFileIconSelectOption[] {
  const local = availableFileIconThemes(s);
  const custom = local.filter((t) => t.source !== "builtin");
  const builtins = local.filter((t) => t.source === "builtin");
  const hasCustom = custom.length > 0;
  const toOpt = (t: (typeof local)[number], group?: string): InstalledFileIconSelectOption => {
    const pv = t.pack.preview;
    const rawSwatches = [pv.folderSrc, pv.ts, pv.py, pv.html].filter((c) => c.startsWith("#"));
    const swatches = rawSwatches.length >= 3 ? rawSwatches.slice(0, 3) : MONO_SWATCHES;
    return {
      value: t.pack.id,
      label: formatIconOptionLabel(t.pack.nameZh, t.pack.name),
      badge: t.source === "local" ? "本地" : t.source === "store" ? "商店" : "内置",
      ...(group ? { group } : {}),
      swatches,
    };
  };
  if (!hasCustom) return builtins.map((t) => toOpt(t));
  return [
    ...custom.map((t) => toOpt(t, "已安装（商店与本地）")),
    ...builtins.map((t) => toOpt(t, "内置图标主题")),
  ];
}

export { DEFAULT_FILE_ICON_THEME_ID };
