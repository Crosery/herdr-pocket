/**
 * Theme engine: Theme Pack v1 validator, built-in presets, store client (with Mainland China
 * mirrors), persistence and live application to CSS tokens and the xterm palette.
 *
 * Spec: https://github.com/Crosery/herdr-pocket-themes (`schema/theme-pack.v1.schema.json`).
 * The default Minimal White theme (`minimal-white`) is the stylesheet itself: applying it removes
 * every color override while strictly preserving user font settings (`--font-*`).
 */
import { useSyncExternalStore } from "react";
import {
  EXTENSIONS_REPO_URL,
  OFFICIAL_EXTENSIONS_SOURCE_URL,
  validateFileIconThemeRegistryEntry,
  validatePluginRegistryEntry,
  type FileIconThemeRegistryEntryV1,
  type PluginRegistryEntryV1,
} from "@herdr-pocket/protocol";
import { BUILTIN_THEME_JSON } from "./themePresets";

export type ThemeMode = "light" | "dark";
export type ThemeSourceKind = "builtin" | "store" | "local";

export interface ThemePreviewSwatches {
  page: string;
  surface: string;
  primary: string;
  ink: string;
  accent: string;
}

export interface ThemeTerminalPalette {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface ThemeVariantV1 {
  tokens: Record<string, string>;
  terminal: ThemeTerminalPalette;
}

export interface ThemeAuthor {
  name: string;
  url?: string;
}

export interface ThemePackV1 {
  schemaVersion: 1;
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: ThemeAuthor;
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  defaultMode: ThemeMode;
  modes: ThemeMode[];
  preview: Partial<Record<ThemeMode, ThemePreviewSwatches>>;
  variants: Partial<Record<ThemeMode, ThemeVariantV1>>;
}

export interface ThemeRegistryEntryV1 {
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: ThemeAuthor;
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  featured?: boolean;
  defaultMode: ThemeMode;
  modes: ThemeMode[];
  preview: Partial<Record<ThemeMode, ThemePreviewSwatches>>;
  /** Relative to the registry URL. */
  path: string;
  sha256: string;
}

export interface ThemeRegistryV1 {
  schemaVersion: 1;
  store: { id: string; name: string; nameZh?: string; description?: string; descriptionZh?: string; homepage?: string };
  updatedAt?: string;
  themes: ThemeRegistryEntryV1[];
  /** Optional plugin catalog entries when loaded from a unified `extensions.json`. */
  plugins?: PluginRegistryEntryV1[];
  /** Optional downloadable file icon theme packs from a unified `extensions.json`. */
  iconThemes?: FileIconThemeRegistryEntryV1[];
}

export interface ThemeStoreSource {
  id: string;
  /** HTTPS URL of a `registry.json`. */
  url: string;
  enabled: boolean;
  /** The official source cannot be removed (only turned off). */
  official?: boolean;
}

export interface InstalledTheme {
  pack: ThemePackV1;
  source: "store" | "local";
  sourceId?: string;
  sha256?: string;
  installedAt: number;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

// ---------------------------------------------------------------------------------------- spec

export const DEFAULT_THEME_ID = "minimal-white";
export const THEME_REPO_URL = EXTENSIONS_REPO_URL;
export const OFFICIAL_SOURCE_ID = "official";
export const OFFICIAL_SOURCE_URL = OFFICIAL_EXTENSIONS_SOURCE_URL;

export const REQUIRED_TOKEN_KEYS = [
  "page", "page-top", "page-bottom",
  "surface", "surface-2", "surface-3",
  "glass", "glass-strong",
  "divider", "line-soft", "line-pink",
  "ink", "muted", "faint",
  "primary", "primary-hover", "on-primary",
  "accent-text", "accent-soft",
  "lav", "lav-text", "lav-soft",
  "mint-text", "mint-soft",
  "sky-text", "sky-soft",
  "blush-text", "blush-soft",
  "warn-text", "warn-soft",
  "idle-text", "idle-soft",
  "tp-term-bg", "tp-term-fg", "tp-term-scroll", "tp-term-scroll-hover", "tp-term-drop-bg", "tp-term-drop-fg",
  "syn-comment", "syn-keyword", "syn-string", "syn-number", "syn-type", "syn-fn",
  "syn-prop", "syn-operator", "syn-tag", "syn-attr", "syn-var", "syn-punct",
  "shadow-sm", "shadow", "shadow-lg", "btn-glow", "ring-focus", "aura",
] as const;

/** Themes control colors and radii only — typography (`--font-*`) is owned exclusively by user font settings. */
export const OPTIONAL_TOKEN_KEYS = ["r-xs", "r-sm", "r-md", "r-card", "r-xl"] as const;

export const TERMINAL_KEYS = [
  "background", "foreground", "cursor", "cursorAccent", "selectionBackground",
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;

const ALLOWED_TOKENS = new Set<string>([...REQUIRED_TOKEN_KEYS, ...OPTIONAL_TOKEN_KEYS]);
const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const HEX_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0", "CC0-1.0", "GPL-3.0-only", "AGPL-3.0-only"]);
const MODES: readonly ThemeMode[] = ["light", "dark"];

/** Anything that could load a resource, run script, or break out of one declaration. */
const DANGEROUS_CSS: readonly RegExp[] = [
  /url\s*\(/i,
  /@import/i,
  /expression\s*\(/i,
  /javascript\s*:/i,
  /data\s*:/i,
  /[;{}]/,
  /<\s*\/?\s*script/i,
  /[<>\\]/,
  /!\s*important/i,
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f]/,
];

/** True when `v` is a plain CSS value safe to set as a custom property. */
export function isSafeCssValue(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 1 || v.length > 600) return false;
  return !DANGEROUS_CSS.some((re) => re.test(v));
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown, min: number, max: number): v is string => typeof v === "string" && v.length >= min && v.length <= max;

function checkKeys(o: Record<string, unknown>, allowed: readonly string[], where: string, errors: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`${where} 含有未知字段「${k}」`);
}

function checkMeta(o: Record<string, unknown>, errors: string[]): void {
  if (!isStr(o.id, 2, 48) || !ID_RE.test(o.id)) errors.push("id 必须是 2–48 位小写字母、数字或连字符");
  if (!isStr(o.name, 2, 48)) errors.push("name 需为 2–48 个字符");
  if (!isStr(o.nameZh, 1, 48)) errors.push("nameZh 需为 1–48 个字符");
  if (!isStr(o.version, 5, 32) || !VERSION_RE.test(o.version)) errors.push("version 需为 x.y.z 格式");
  if (!isObj(o.author) || !isStr(o.author.name, 1, 64)) errors.push("author.name 缺失");
  else {
    checkKeys(o.author, ["name", "url"], "author", errors);
    if (o.author.url !== undefined && (typeof o.author.url !== "string" || !/^https:\/\//.test(o.author.url))) errors.push("author.url 必须以 https:// 开头");
  }
  if (typeof o.license !== "string" || !LICENSES.has(o.license)) errors.push("license 不在允许列表中");
  if (!isStr(o.description, 6, 240)) errors.push("description 需为 6–240 个字符");
  if (!isStr(o.descriptionZh, 4, 240)) errors.push("descriptionZh 需为 4–240 个字符");
  if (!Array.isArray(o.tags) || o.tags.length < 1 || o.tags.length > 8 || new Set(o.tags).size !== o.tags.length || !o.tags.every((t) => typeof t === "string" && TAG_RE.test(t))) {
    errors.push("tags 需为 1–8 个不重复的小写标签");
  }
  if (o.defaultMode !== "light" && o.defaultMode !== "dark") errors.push("defaultMode 必须是 light 或 dark");
  if (!Array.isArray(o.modes) || o.modes.length < 1 || o.modes.length > 2 || new Set(o.modes).size !== o.modes.length || !o.modes.every((m) => m === "light" || m === "dark")) {
    errors.push("modes 需为 light / dark 中的 1–2 个");
  } else if (typeof o.defaultMode === "string" && !o.modes.includes(o.defaultMode)) {
    errors.push("defaultMode 必须出现在 modes 中");
  }
  if (!isObj(o.preview)) errors.push("preview 缺失");
  else {
    checkKeys(o.preview, MODES, "preview", errors);
    for (const m of MODES) {
      const sw = o.preview[m];
      if (sw === undefined) continue;
      if (!isObj(sw)) {
        errors.push(`preview.${m} 格式错误`);
        continue;
      }
      checkKeys(sw, ["page", "surface", "primary", "ink", "accent"], `preview.${m}`, errors);
      for (const k of ["page", "surface", "primary", "ink", "accent"]) {
        if (typeof sw[k] !== "string" || !HEX_RE.test(sw[k] as string)) errors.push(`preview.${m}.${k} 必须是 #RRGGBB 颜色`);
      }
    }
  }
}

/** Strict runtime check of a Theme Pack v1 (`theme.json`), with Chinese messages. */
export function validateThemePack(raw: unknown): ValidationResult<ThemePackV1> {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["主题文件必须是 JSON 对象"] };
  if (raw.schemaVersion !== 1) errors.push("schemaVersion 必须为 1");
  checkKeys(
    raw,
    ["schemaVersion", "id", "name", "nameZh", "version", "author", "license", "description", "descriptionZh", "tags", "defaultMode", "modes", "preview", "variants"],
    "主题",
    errors,
  );
  checkMeta(raw, errors);
  if (!isObj(raw.variants)) errors.push("variants 缺失");
  else {
    checkKeys(raw.variants, MODES, "variants", errors);
    const modes = Array.isArray(raw.modes) ? (raw.modes as unknown[]) : [];
    for (const m of MODES) {
      const v = raw.variants[m];
      if (v === undefined) {
        if (modes.includes(m)) errors.push(`modes 包含 ${m}，但缺少 variants.${m}`);
        continue;
      }
      if (!isObj(v)) {
        errors.push(`variants.${m} 格式错误`);
        continue;
      }
      checkKeys(v, ["tokens", "terminal"], `variants.${m}`, errors);
      if (!isObj(v.tokens)) errors.push(`variants.${m}.tokens 缺失`);
      else {
        for (const k of REQUIRED_TOKEN_KEYS) if (!(k in v.tokens)) errors.push(`variants.${m}.tokens 缺少必填令牌「${k}」`);
        for (const [k, val] of Object.entries(v.tokens)) {
          if (!ALLOWED_TOKENS.has(k)) errors.push(`variants.${m}.tokens 含有不允许的令牌「${k}」`);
          else if (!isSafeCssValue(val)) errors.push(`variants.${m}.tokens.${k} 含有不安全或无效的 CSS 值`);
        }
      }
      if (!isObj(v.terminal)) errors.push(`variants.${m}.terminal 缺失`);
      else {
        checkKeys(v.terminal, TERMINAL_KEYS, `variants.${m}.terminal`, errors);
        for (const k of TERMINAL_KEYS) {
          if (!isSafeCssValue(v.terminal[k])) errors.push(`variants.${m}.terminal.${k} 缺失或不安全`);
        }
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as ThemePackV1 };
}

/** Strict runtime check of a store `registry.json`. */
export function validateThemeRegistry(raw: unknown): ValidationResult<ThemeRegistryV1> {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["主题源必须是 JSON 对象"] };
  if (raw.schemaVersion !== 1) errors.push("schemaVersion 必须为 1");
  if (!isObj(raw.store) || !isStr(raw.store.id, 1, 64) || !isStr(raw.store.name, 1, 96)) errors.push("store.id / store.name 缺失");
  if (!Array.isArray(raw.themes)) errors.push("themes 必须是数组");
  else {
    if (raw.themes.length > 500) errors.push("themes 数量过多");
    const seen = new Set<string>();
    raw.themes.forEach((t, i) => {
      if (!isObj(t)) {
        errors.push(`themes[${i}] 格式错误`);
        return;
      }
      const sub: string[] = [];
      checkKeys(
        t,
        ["id", "name", "nameZh", "version", "author", "license", "description", "descriptionZh", "tags", "featured", "defaultMode", "modes", "preview", "path", "sha256"],
        `themes[${i}]`,
        sub,
      );
      checkMeta(t, sub);
      if (typeof t.path !== "string" || !/^[A-Za-z0-9._/-]{1,200}\.json$/.test(t.path) || t.path.includes("..") || t.path.startsWith("/")) {
        sub.push("path 必须是相对的 .json 路径");
      }
      if (typeof t.sha256 !== "string" || !SHA_RE.test(t.sha256)) sub.push("sha256 必须是 64 位小写十六进制");
      if (t.featured !== undefined && typeof t.featured !== "boolean") sub.push("featured 必须是布尔值");
      if (typeof t.id === "string") {
        if (seen.has(t.id)) sub.push("id 重复");
        seen.add(t.id);
      }
      for (const e of sub) errors.push(`themes[${i}]${typeof t.id === "string" ? `（${t.id}）` : ""}: ${e}`);
    });
  }
  if (raw.plugins !== undefined) {
    if (!Array.isArray(raw.plugins)) errors.push("plugins 必须是数组");
    else {
      if (raw.plugins.length > 500) errors.push("plugins 数量过多");
      const seenPlugins = new Set<string>();
      raw.plugins.forEach((p, i) => {
        const res = validatePluginRegistryEntry(p);
        if (!res.ok) {
          for (const e of res.errors) errors.push(`plugins[${i}]: ${e}`);
        } else {
          if (seenPlugins.has(res.value.id)) errors.push(`plugins[${i}]（${res.value.id}）: id 重复`);
          seenPlugins.add(res.value.id);
        }
      });
    }
  }
  if (raw.iconThemes !== undefined) {
    if (!Array.isArray(raw.iconThemes)) errors.push("iconThemes 必须是数组");
    else {
      if (raw.iconThemes.length > 500) errors.push("iconThemes 数量过多");
      const seenIcons = new Set<string>();
      raw.iconThemes.forEach((it, i) => {
        const res = validateFileIconThemeRegistryEntry(it);
        if (!res.ok) {
          for (const e of res.errors) errors.push(`iconThemes[${i}]: ${e}`);
        } else {
          if (seenIcons.has(res.value.id)) errors.push(`iconThemes[${i}]（${res.value.id}）: id 重复`);
          seenIcons.add(res.value.id);
        }
      });
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as ThemeRegistryV1 };
}

/** Lower-case hex SHA-256 of UTF-8 `text`. */
export async function sha256Hex(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("当前环境不支持 SHA-256 校验");
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Built-in packs (offline), validated once at load. */
export const BUILTIN_THEMES: readonly ThemePackV1[] = BUILTIN_THEME_JSON.flatMap((raw) => {
  const r = validateThemePack(raw);
  return r.ok ? [r.value] : [];
});
const BUILTIN_BY_ID = new Map(BUILTIN_THEMES.map((p) => [p.id, p]));

// ---------------------------------------------------------------------------------------- mirrors

/**
 * Candidate URLs for one file: for `raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>` the
 * jsDelivr CDN and gh-proxy mirrors (fast from Mainland China without a VPN) plus the direct URL.
 */
export function mirrorCandidates(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  if (u.protocol !== "https:") return [];
  if (u.hostname === "raw.githubusercontent.com") {
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 4) {
      const [owner, repo, branch, ...rest] = parts;
      const path = rest.join("/");
      return [
        `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${path}`,
        `https://gh-proxy.com/${u.href}`,
        u.href,
      ];
    }
  }
  return [u.href];
}

export interface FetchTextOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** When set, a candidate only wins if its body hashes to this (a stale mirror then loses). */
  expectedSha256?: string;
  /** Head start of the direct/jsDelivr racers over the proxy, ms. */
  staggerMs?: number;
}

/** Fetches `url` racing its mirrors; the first valid answer wins and the others are aborted. */
export async function fetchTextWithMirrors(url: string, opts: FetchTextOptions = {}): Promise<{ text: string; via: string }> {
  const candidates = mirrorCandidates(url);
  if (!candidates.length) throw new Error("主题源地址必须是 HTTPS");
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (!fetchImpl) throw new Error("当前环境无法联网");
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const stagger = opts.staggerMs ?? 250;
  const ctrls = candidates.map(() => (typeof AbortController === "function" ? new AbortController() : null));
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const cleanup = () => {
    for (const t of timers) clearTimeout(t);
    for (const c of ctrls) c?.abort();
  };
  const racers = candidates.map(async (cand, i) => {
    // The proxy (index 1 when mirrored) starts slightly later so the CDN and direct URL get first try.
    const delay = candidates.length > 1 && i === 1 ? stagger : 0;
    if (delay) await new Promise<void>((r) => timers.push(setTimeout(r, delay)));
    const ctrl = ctrls[i];
    timers.push(setTimeout(() => ctrl?.abort(), timeoutMs));
    const res = await fetchImpl(cand, { cache: "no-store", ...(ctrl ? { signal: ctrl.signal } : {}) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (opts.expectedSha256 && (await sha256Hex(text)) !== opts.expectedSha256) throw new Error("SHA-256 不匹配");
    return { text, via: cand };
  });
  try {
    return await Promise.any(racers);
  } catch (agg) {
    const first = (agg as { errors?: unknown[] })?.errors?.[0];
    throw new Error(`主题源无法访问：${first instanceof Error ? first.message : String(first ?? "未知错误")}`);
  } finally {
    cleanup();
  }
}

// ---------------------------------------------------------------------------------------- state

const ACTIVE_KEY = "herdr-pocket-theme-active-v1";
const INSTALLED_KEY = "herdr-pocket-theme-installed-v1";
const SOURCES_KEY = "herdr-pocket-theme-sources-v1";
/** Read by the inline boot script in `index.html` so the active theme paints with zero FOUC. */
export const THEME_BOOT_KEY = "herdr-pocket-theme-boot-v1";

export type CatalogStatus = "idle" | "loading" | "ready" | "error";
export interface CatalogState {
  status: CatalogStatus;
  registry?: ThemeRegistryV1;
  error?: string;
  fetchedAt?: number;
  via?: string;
}

export interface ThemeState {
  activeId: string;
  installed: InstalledTheme[];
  sources: ThemeStoreSource[];
  catalogs: Record<string, CatalogState>;
}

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
    // quota or storage off: the theme still applies for this session
  }
}

function officialSource(enabled = true): ThemeStoreSource {
  return { id: OFFICIAL_SOURCE_ID, url: OFFICIAL_SOURCE_URL, enabled, official: true };
}

function loadInstalled(): InstalledTheme[] {
  const raw = readJson(INSTALLED_KEY);
  if (!Array.isArray(raw)) return [];
  const out: InstalledTheme[] = [];
  for (const x of raw) {
    if (!isObj(x) || (x.source !== "store" && x.source !== "local")) continue;
    const r = validateThemePack(x.pack);
    if (!r.ok || r.value.id === DEFAULT_THEME_ID) continue;
    out.push({
      pack: r.value,
      source: x.source,
      ...(typeof x.sourceId === "string" ? { sourceId: x.sourceId } : {}),
      ...(typeof x.sha256 === "string" ? { sha256: x.sha256 } : {}),
      installedAt: typeof x.installedAt === "number" ? x.installedAt : 0,
    });
  }
  return out;
}

function loadSources(): ThemeStoreSource[] {
  const raw = readJson(SOURCES_KEY);
  const list = Array.isArray(raw) ? raw : [];
  const official = list.find((s) => isObj(s) && s.id === OFFICIAL_SOURCE_ID) as Record<string, unknown> | undefined;
  const out: ThemeStoreSource[] = [officialSource(official ? official.enabled !== false : true)];
  for (const s of list) {
    if (!isObj(s) || s.id === OFFICIAL_SOURCE_ID || typeof s.id !== "string" || typeof s.url !== "string") continue;
    if (normalizeSourceUrl(s.url) === null) continue;
    out.push({ id: s.id, url: s.url, enabled: s.enabled !== false });
  }
  return out;
}

function initialState(): ThemeState {
  const installed = loadInstalled();
  const active = storage()?.getItem(ACTIVE_KEY) ?? DEFAULT_THEME_ID;
  const known = active === DEFAULT_THEME_ID || BUILTIN_BY_ID.has(active) || installed.some((t) => t.pack.id === active);
  return { activeId: known ? active : DEFAULT_THEME_ID, installed, sources: loadSources(), catalogs: {} };
}

let state: ThemeState = initialState();
const listeners = new Set<() => void>();
let reapply: (() => void) | null = null;

function setState(next: ThemeState): void {
  state = next;
  for (const l of listeners) l();
}

export const themeStore = {
  get: (): ThemeState => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  use<U>(selector: (s: ThemeState) => U): U {
    return useSyncExternalStore(themeStore.subscribe, () => selector(state), () => selector(state));
  },
  /** Tests: reload everything from storage. */
  reloadFromStorage(): void {
    setState(initialState());
  },
};

/** `store.ts` registers how to re-run light/dark resolution when the active theme changes. */
export function registerThemeReapply(fn: () => void): void {
  reapply = fn;
}

// ---------------------------------------------------------------------------------------- queries

export interface ThemeListItem {
  pack: ThemePackV1;
  source: ThemeSourceKind;
  installed?: InstalledTheme;
}

/** Built-in and installed packs (an installed pack with a built-in id shadows it). */
export function availableThemes(s: ThemeState = state): ThemeListItem[] {
  const byId = new Map<string, ThemeListItem>();
  for (const p of BUILTIN_THEMES) byId.set(p.id, { pack: p, source: "builtin" });
  for (const t of s.installed) byId.set(t.pack.id, { pack: t.pack, source: t.source, installed: t });
  return [...byId.values()];
}

export function getThemePack(id: string, s: ThemeState = state): ThemePackV1 | null {
  return s.installed.find((t) => t.pack.id === id)?.pack ?? BUILTIN_BY_ID.get(id) ?? null;
}

/** The variant a pack shows for a requested mode (its default when that mode is not offered). */
export function resolveVariantMode(pack: ThemePackV1, requested: ThemeMode): ThemeMode {
  if (pack.variants[requested]) return requested;
  if (pack.variants[pack.defaultMode]) return pack.defaultMode;
  return pack.variants.light ? "light" : "dark";
}

/** Effective light/dark for the app: the active theme may only offer one of them. */
export function resolveThemeMode(requested: ThemeMode, s: ThemeState = state): ThemeMode {
  if (s.activeId === DEFAULT_THEME_ID) return requested;
  const pack = getThemePack(s.activeId, s);
  return pack ? resolveVariantMode(pack, requested) : requested;
}

/** xterm palette of the active theme, or `null` for the built-in terminal presets. */
export function activeTerminalPalette(mode: ThemeMode, s: ThemeState = state): { mode: ThemeMode; palette: ThemeTerminalPalette } | null {
  if (s.activeId === DEFAULT_THEME_ID) return null;
  const pack = getThemePack(s.activeId, s);
  if (!pack) return null;
  const m = resolveVariantMode(pack, mode);
  const v = pack.variants[m];
  return v ? { mode: m, palette: { ...v.terminal } } : null;
}

// ---------------------------------------------------------------------------------------- DOM

const appliedProps = new Set<string>();

/**
 * Applies the active theme's `variants[mode].tokens` as `--<key>` on `<html>` and cleans up
 * overrides when switching back to the Minimal White default. Never sets or clears `--font-*`
 * custom properties, so switching light/dark mode or themes preserves the user's chosen UI font.
 * Returns the mode actually painted.
 */
export function applyActiveTheme(resolvedMode: ThemeMode, doc: Document | undefined = typeof document !== "undefined" ? document : undefined): ThemeMode {
  const pack = state.activeId === DEFAULT_THEME_ID ? null : getThemePack(state.activeId);
  const root = doc?.documentElement;
  const mode = pack ? resolveVariantMode(pack, resolvedMode) : resolvedMode;
  const tokens = pack?.variants[mode]?.tokens ?? null;
  if (root) {
    const next = new Set<string>();
    if (tokens) {
      for (const [k, v] of Object.entries(tokens)) {
        if (k.startsWith("font-") || !ALLOWED_TOKENS.has(k) || !isSafeCssValue(v)) continue;
        root.style.setProperty(`--${k}`, v);
        next.add(`--${k}`);
      }
    }
    for (const prop of appliedProps) if (!next.has(prop) && !prop.startsWith("--font-")) root.style.removeProperty(prop);
    // Also clear boot-script overrides this session never tracked (never touching `--font-*`).
    if (!tokens) {
      for (const k of ALLOWED_TOKENS) {
        if (!k.startsWith("font-")) root.style.removeProperty(`--${k}`);
      }
    }
    appliedProps.clear();
    for (const p of next) appliedProps.add(p);
    if (pack) root.setAttribute("data-pocket-theme", pack.id);
    else root.removeAttribute("data-pocket-theme");
  }
  writeBootCache(pack);
  return mode;
}

function writeBootCache(pack: ThemePackV1 | null): void {
  const st = storage();
  if (!st) return;
  try {
    if (!pack) st.removeItem(THEME_BOOT_KEY);
    else {
      st.setItem(
        THEME_BOOT_KEY,
        JSON.stringify({
          id: pack.id,
          defaultMode: pack.defaultMode,
          light: pack.variants.light?.tokens ?? null,
          dark: pack.variants.dark?.tokens ?? null,
        }),
      );
    }
  } catch {
    // storage full: next boot paints default first, then the theme
  }
}

// ---------------------------------------------------------------------------------------- actions

function persistInstalled(list: InstalledTheme[]): void {
  writeJson(INSTALLED_KEY, list);
}

/** Makes `id` the active theme and repaints at once. */
export function setActiveTheme(id: string): boolean {
  if (id !== DEFAULT_THEME_ID && !getThemePack(id)) return false;
  storage()?.setItem(ACTIVE_KEY, id);
  setState({ ...state, activeId: id });
  if (reapply) reapply();
  else if (typeof document !== "undefined") applyActiveTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light");
  return true;
}

function upsertInstalled(entry: InstalledTheme): void {
  const list = [...state.installed.filter((t) => t.pack.id !== entry.pack.id), entry];
  persistInstalled(list);
  setState({ ...state, installed: list });
}

/** Removes an installed theme (built-ins stay); the default comes back if it was active. */
export function uninstallTheme(id: string): void {
  const list = state.installed.filter((t) => t.pack.id !== id);
  persistInstalled(list);
  setState({ ...state, installed: list });
  if (state.activeId === id && !getThemePack(id)) setActiveTheme(DEFAULT_THEME_ID);
  else if (state.activeId === id) setActiveTheme(id);
}

export type ImportResult = { ok: true; pack: ThemePackV1; replaced: boolean } | { ok: false; errors: string[] };

/** Validates a local `theme.json`, installs or updates the same id, and activates it. */
export function importThemeJson(text: string, now = Date.now()): ImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ["不是有效的 JSON 文件"] };
  }
  const r = validateThemePack(raw);
  if (!r.ok) return r;
  if (r.value.id === DEFAULT_THEME_ID) return { ok: false, errors: [`${DEFAULT_THEME_ID} 是默认主题，请换一个 id 再导入`] };
  const replaced = state.installed.some((t) => t.pack.id === r.value.id) || BUILTIN_BY_ID.has(r.value.id);
  upsertInstalled({ pack: r.value, source: "local", installedAt: now });
  setActiveTheme(r.value.id);
  return { ok: true, pack: r.value, replaced };
}

/** A valid `theme.json` of `id` (default: the active theme), ready to edit or PR. */
export function exportThemeTemplate(id: string = state.activeId): string {
  const pack = getThemePack(id) ?? BUILTIN_BY_ID.get(DEFAULT_THEME_ID)!;
  return `${JSON.stringify(pack, null, 2)}\n`;
}

/** Normalized HTTPS registry URL, or `null` when unusable. */
export function normalizeSourceUrl(input: string): string | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.href.length > 2048) return null;
  u.hash = "";
  return u.href;
}

export type SourceResult = { ok: true; source: ThemeStoreSource } | { ok: false; error: string };

export function addThemeSource(url: string): SourceResult {
  const norm = normalizeSourceUrl(url);
  if (!norm) return { ok: false, error: "请输入有效的 HTTPS registry.json 地址" };
  if (state.sources.some((s) => s.url === norm)) return { ok: false, error: "这个主题源已经添加过了" };
  const source: ThemeStoreSource = { id: `src-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, url: norm, enabled: true };
  const sources = [...state.sources, source];
  writeJson(SOURCES_KEY, sources);
  setState({ ...state, sources });
  return { ok: true, source };
}

export function removeThemeSource(id: string): void {
  if (id === OFFICIAL_SOURCE_ID) return;
  const sources = state.sources.filter((s) => s.id !== id);
  const catalogs = { ...state.catalogs };
  delete catalogs[id];
  writeJson(SOURCES_KEY, sources);
  setState({ ...state, sources, catalogs });
}

export function toggleThemeSource(id: string, enabled: boolean): void {
  const sources = state.sources.map((s) => (s.id === id ? { ...s, enabled } : s));
  writeJson(SOURCES_KEY, sources);
  setState({ ...state, sources });
}

function setCatalog(id: string, c: CatalogState): void {
  setState({ ...state, catalogs: { ...state.catalogs, [id]: c } });
}

/** Fetches and validates one source's registry. */
export async function refreshThemeSource(id: string, opts: FetchTextOptions = {}): Promise<CatalogState> {
  const src = state.sources.find((s) => s.id === id);
  if (!src) return { status: "error", error: "主题源不存在" };
  setCatalog(id, { ...(state.catalogs[id] ?? {}), status: "loading" });
  try {
    const { text, via } = await fetchTextWithMirrors(src.url, opts);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("registry.json 不是有效的 JSON");
    }
    const r = validateThemeRegistry(raw);
    if (!r.ok) throw new Error(`registry.json 校验失败：${r.errors.slice(0, 3).join("；")}`);
    const c: CatalogState = { status: "ready", registry: r.value, fetchedAt: Date.now(), via };
    setCatalog(id, c);
    return c;
  } catch (e) {
    const c: CatalogState = { ...(state.catalogs[id] ?? {}), status: "error", error: (e as Error).message };
    setCatalog(id, c);
    return c;
  }
}

export async function refreshAllThemeSources(opts: FetchTextOptions = {}): Promise<void> {
  await Promise.all(state.sources.filter((s) => s.enabled).map((s) => refreshThemeSource(s.id, opts)));
}

/** URL of a registry entry's `theme.json` (resolved against the registry URL). */
export function themeFileUrl(source: ThemeStoreSource, entry: ThemeRegistryEntryV1): string {
  return new URL(entry.path, source.url).href;
}

/** Downloads, SHA-256 verifies, validates, installs and (by default) activates a store theme. */
export async function installThemeFromStore(
  sourceId: string,
  entry: ThemeRegistryEntryV1,
  opts: FetchTextOptions & { activate?: boolean } = {},
): Promise<ThemePackV1> {
  const src = state.sources.find((s) => s.id === sourceId);
  if (!src) throw new Error("主题源不存在");
  const { text } = await fetchTextWithMirrors(themeFileUrl(src, entry), { ...opts, expectedSha256: entry.sha256 });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("theme.json 不是有效的 JSON");
  }
  const r = validateThemePack(raw);
  if (!r.ok) throw new Error(`主题校验失败：${r.errors.slice(0, 3).join("；")}`);
  if (r.value.id !== entry.id) throw new Error("主题文件 id 与商店条目不一致");
  if (r.value.id === DEFAULT_THEME_ID) {
    if (opts.activate !== false) setActiveTheme(DEFAULT_THEME_ID);
    return r.value;
  }
  upsertInstalled({ pack: r.value, source: "store", sourceId, sha256: entry.sha256, installedAt: Date.now() });
  if (opts.activate !== false) setActiveTheme(r.value.id);
  return r.value;
}

/** Store entries across enabled sources, first source wins for a duplicate id. */
export function storeEntries(s: ThemeState = state): Array<{ sourceId: string; entry: ThemeRegistryEntryV1 }> {
  const seen = new Set<string>();
  const out: Array<{ sourceId: string; entry: ThemeRegistryEntryV1 }> = [];
  for (const src of s.sources) {
    if (!src.enabled) continue;
    for (const entry of s.catalogs[src.id]?.registry?.themes ?? []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push({ sourceId: src.id, entry });
    }
  }
  return out;
}

/** Plugin entries across enabled extension sources, first source wins for a duplicate id. */
export function storePluginEntries(s: ThemeState = state): Array<{ sourceId: string; entry: PluginRegistryEntryV1 }> {
  const seen = new Set<string>();
  const out: Array<{ sourceId: string; entry: PluginRegistryEntryV1 }> = [];
  for (const src of s.sources) {
    if (!src.enabled) continue;
    for (const entry of s.catalogs[src.id]?.registry?.plugins ?? []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push({ sourceId: src.id, entry });
    }
  }
  return out;
}

/** URL of a plugin registry entry's `plugin.json` (resolved against the catalog URL). */
export function pluginFileUrl(source: ThemeStoreSource, entry: PluginRegistryEntryV1): string {
  return new URL(entry.path, source.url).href;
}

/** File icon theme entries across enabled extension sources, first source wins for a duplicate id. */
export function storeIconThemeEntries(
  s: ThemeState = state,
): Array<{ sourceId: string; entry: FileIconThemeRegistryEntryV1 }> {
  const seen = new Set<string>();
  const out: Array<{ sourceId: string; entry: FileIconThemeRegistryEntryV1 }> = [];
  for (const src of s.sources) {
    if (!src.enabled) continue;
    for (const entry of s.catalogs[src.id]?.registry?.iconThemes ?? []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push({ sourceId: src.id, entry });
    }
  }
  return out;
}

/** URL of a file icon theme registry entry's `icon-theme.json` (resolved against the catalog URL). */
export function iconThemeFileUrl(source: ThemeStoreSource, entry: FileIconThemeRegistryEntryV1): string {
  return new URL(entry.path, source.url).href;
}

export interface InstalledThemeSelectOption {
  value: string;
  label: string;
  badge: string;
  group?: string;
  swatches?: readonly string[];
}

function formatThemeOptionLabel(nameZh: string, name: string): string {
  const zh = nameZh.trim();
  const en = name.trim();
  if (!en || zh.toLowerCase().includes(en.toLowerCase())) return zh;
  return `${zh} · ${en}`;
}

/** Builds PocketSelect options (with live color swatches) for every installed, local and built-in theme. */
export function buildInstalledThemeOptions(s: ThemeState = state, mode: ThemeMode = "light"): InstalledThemeSelectOption[] {
  const local = availableThemes(s);
  const custom = local.filter((t) => t.source !== "builtin");
  const builtins = local.filter((t) => t.source === "builtin");
  const hasCustom = custom.length > 0;
  const toOpt = (t: (typeof local)[number], group?: string): InstalledThemeSelectOption => {
    const pvMode = t.pack.modes.includes(mode) ? mode : t.pack.defaultMode;
    const sw = t.pack.preview[pvMode] ?? t.pack.preview[t.pack.defaultMode];
    return {
      value: t.pack.id,
      label: formatThemeOptionLabel(t.pack.nameZh, t.pack.name),
      badge: t.source === "local" ? "本地" : t.source === "store" ? "商店" : "内置",
      ...(group ? { group } : {}),
      ...(sw ? { swatches: [sw.page, sw.primary, sw.accent] } : {}),
    };
  };
  if (!hasCustom) return builtins.map((t) => toOpt(t));
  return [
    ...custom.map((t) => toOpt(t, "已安装（商店与本地）")),
    ...builtins.map((t) => toOpt(t, "内置主流主题")),
  ];
}
