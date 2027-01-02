/**
 * Unified Extensions Marketplace client for Expo Native Mobile (Android & iOS).
 * Supports both Theme Packs (colors only) and optional declarative Plugin Packs
 * from https://github.com/Crosery/herdr-pocket-extensions (and custom HTTPS sources),
 * with Mainland China mirror racing, SHA-256 verification, and strict semver checks.
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import {
  ACTION_CHAIN_PLUGIN_ID,
  ACTION_CHAIN_PLUGIN_PACK,
  EXTENSIONS_REPO_URL,
  OFFICIAL_EXTENSIONS_SOURCE_URL,
  isNewerSemver,
  normalizeOfficialExtensionSourceUrl,
  validatePluginPack,
  validatePluginRegistryEntry,
  type PluginCapabilityBinding,
  type PluginIconName,
  type PluginPackV1,
  type PluginRegistryEntryV1,
  type PluginSlashCommand,
  type PluginWebhookPreset,
  type PocketPluginId,
} from "@herdr-pocket/protocol";
import * as storeMod from "./store";
import { MOBILE_BUILTIN_THEME_JSON } from "./themePresets";

export type ExtensionUpstreamAttribution = NonNullable<PluginPackV1["upstream"]>;
export type {
  PluginCapabilityBinding,
  PluginIconName,
  PocketPluginId,
};

export interface MobilePocketPlugins {
  aiBrowser: boolean;
  computerUse: boolean;
}

export const OPENCU_UPSTREAM_ATTRIBUTION: ExtensionUpstreamAttribution = {
  name: "Daily-AC/opencu",
  repoUrl: "https://github.com/Daily-AC/opencu",
  license: "MIT",
  copyright: "Copyright (c) 2026 OpenCU contributors",
  version: "0.9.2",
};

export const MOBILE_BUILTIN_COMPUTER_USE_PACK: PluginPackV1 = {
  schemaVersion: 1,
  kind: "plugin",
  id: "computer-use",
  name: "Computer Use (OpenCU)",
  nameZh: "跨端桌面操控 (OpenCU)",
  version: "1.0.0",
  author: { name: "Atmamis" },
  upstream: OPENCU_UPSTREAM_ATTRIBUTION,
  license: "AGPL-3.0-only",
  category: "capability",
  icon: "monitor",
  description: "Cross-platform desktop & Android automation powered by Daily-AC/opencu (MIT).",
  descriptionZh: "桌面与 Android 自动化操控",
  tags: ["computer-use", "desktop", "android", "opencu"],
  platforms: ["desktop", "h5", "mobile"],
  optional: true,
  capability: {
    pocketPluginId: "computer-use",
    cli: "atma plugin computer-use",
  },
};

export function resolvePocketPluginId(
  entry: Pick<PluginRegistryEntryV1, "id" | "capability"> | Pick<PluginPackV1, "id" | "capability">,
): PocketPluginId | null {
  const bound = entry.capability?.pocketPluginId;
  if (bound === "ai-browser" || bound === "computer-use") return bound;
  if (entry.id === "ai-browser" || entry.id === "computer-use") return entry.id;
  return null;
}

export function isComputerUsePlugin(
  entry: Pick<PluginRegistryEntryV1, "id" | "capability"> | Pick<PluginPackV1, "id" | "capability">,
): boolean {
  return resolvePocketPluginId(entry) === "computer-use";
}

export function isAiBrowserPlugin(
  entry: Pick<PluginRegistryEntryV1, "id" | "capability"> | Pick<PluginPackV1, "id" | "capability">,
): boolean {
  return resolvePocketPluginId(entry) === "ai-browser";
}

export const MOBILE_BUILTIN_ACTION_CHAIN_PACK: PluginPackV1 = ACTION_CHAIN_PLUGIN_PACK;

export function isActionChainPlugin(
  entry: Pick<PluginRegistryEntryV1, "id"> | Pick<PluginPackV1, "id">,
): boolean {
  return entry.id === ACTION_CHAIN_PLUGIN_ID;
}

export function resolvePluginDisplayIcon(
  entry: Pick<PluginRegistryEntryV1, "id" | "icon" | "capability"> | Pick<PluginPackV1, "id" | "icon" | "capability">,
): PluginIconName {
  // v0.2.98 store compatibility: computer-use may carry icon:"terminal" in older catalogs.
  if (isComputerUsePlugin(entry)) return "monitor";
  return entry.icon;
}

export function resolvePluginUpstream(
  entry: Pick<PluginRegistryEntryV1, "id" | "capability" | "upstream"> | Pick<PluginPackV1, "id" | "capability" | "upstream">,
): ExtensionUpstreamAttribution | undefined {
  if (entry.upstream) return entry.upstream;
  if (isComputerUsePlugin(entry)) return OPENCU_UPSTREAM_ATTRIBUTION;
  return undefined;
}

export type MobileThemeVariantMode = "light" | "dark";

export interface MobileThemeSwatches {
  page: string;
  surface: string;
  primary: string;
  ink: string;
  accent: string;
}

export interface MobileThemePackV1 {
  schemaVersion: 1;
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: { name: string; url?: string };
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  defaultMode: MobileThemeVariantMode;
  modes: MobileThemeVariantMode[];
  preview: Partial<Record<MobileThemeVariantMode, MobileThemeSwatches>>;
  variants: Partial<Record<MobileThemeVariantMode, { tokens: Record<string, string>; terminal: Record<string, string> }>>;
}

export interface MobileThemeRegistryEntryV1 {
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: { name: string; url?: string };
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  featured?: boolean;
  defaultMode: MobileThemeVariantMode;
  modes: MobileThemeVariantMode[];
  preview: Partial<Record<MobileThemeVariantMode, MobileThemeSwatches>>;
  path: string;
  sha256: string;
}

export interface MobileExtensionsCatalogV1 {
  schemaVersion: 1;
  store: { id: string; name: string; nameZh?: string; description?: string; descriptionZh?: string; homepage?: string };
  updatedAt?: string;
  themes: MobileThemeRegistryEntryV1[];
  plugins?: PluginRegistryEntryV1[];
}

export interface ExtensionSource {
  id: string;
  url: string;
  enabled: boolean;
  official?: boolean;
}

export interface InstalledMobileTheme {
  pack: MobileThemePackV1;
  source: "store" | "local";
  sourceId?: string;
  sha256?: string;
  installedAt: number;
}

export interface InstalledMobilePlugin {
  pack: PluginPackV1;
  source: "store" | "local";
  sourceId?: string;
  sha256?: string;
  enabled: boolean;
  installedAt: number;
}

export interface CatalogFetchState {
  status: "idle" | "loading" | "ready" | "error";
  catalog?: MobileExtensionsCatalogV1;
  error?: string;
  fetchedAt?: number;
}

export const DEFAULT_MOBILE_THEME_ID = "minimal-white";
export const OFFICIAL_EXT_SOURCE_ID = "official";
export { EXTENSIONS_REPO_URL, OFFICIAL_EXTENSIONS_SOURCE_URL };

export const MOBILE_BUILTIN_THEMES: readonly MobileThemePackV1[] = MOBILE_BUILTIN_THEME_JSON as readonly MobileThemePackV1[];
const BUILTIN_THEME_BY_ID = new Map(MOBILE_BUILTIN_THEMES.map((p) => [p.id, p]));

// Compact pure-JS SHA-256 (works on Hermes Android/iOS without native crypto bindings).
const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(str: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(str);
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(out);
}

export function sha256HexSync(text: string): string {
  const bytes = utf8Bytes(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

function mirrorCandidates(url: string): string[] {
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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const RELATIVE_JSON_PATH_RE = /^[a-z0-9._/-]+\.json$/i;

function normalizeRequiredSha256(sha256: unknown): string {
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) {
    throw new Error("SHA-256 校验值无效");
  }
  return sha256.toLowerCase();
}

function isSafeRelativeJsonPath(path: unknown): path is string {
  return typeof path === "string" && RELATIVE_JSON_PATH_RE.test(path) && !path.startsWith("/") && !path.includes("..");
}

function resolveEntryUrl(sourceUrl: string, entryPath: unknown): string {
  if (!isSafeRelativeJsonPath(entryPath)) {
    throw new Error("扩展路径必须是相对 JSON 路径");
  }
  const base = new URL(normalizeOfficialExtensionSourceUrl(sourceUrl));
  const resolved = new URL(entryPath, base);
  if (resolved.protocol !== "https:" || resolved.origin !== base.origin) {
    throw new Error("扩展路径不允许跨源访问");
  }
  return resolved.href;
}

const SWATCH_KEYS: ReadonlyArray<keyof MobileThemeSwatches> = ["page", "surface", "primary", "ink", "accent"];

function isValidThemeMode(v: unknown): v is MobileThemeVariantMode {
  return v === "light" || v === "dark";
}

function isValidThemeSwatches(raw: unknown): raw is MobileThemeSwatches {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  return SWATCH_KEYS.every((k) => typeof o[k] === "string" && o[k].trim().length > 0);
}

function isValidThemePreview(
  raw: unknown,
  defaultMode: MobileThemeVariantMode,
): raw is Partial<Record<MobileThemeVariantMode, MobileThemeSwatches>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  if (o.light !== undefined && !isValidThemeSwatches(o.light)) return false;
  if (o.dark !== undefined && !isValidThemeSwatches(o.dark)) return false;
  return isValidThemeSwatches(o[defaultMode]) || isValidThemeSwatches(o.light) || isValidThemeSwatches(o.dark);
}

export function isValidThemeRegistryEntry(raw: unknown): raw is MobileThemeRegistryEntryV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.id !== "string" ||
    o.id.trim().length === 0 ||
    typeof o.name !== "string" ||
    o.name.trim().length === 0 ||
    typeof o.nameZh !== "string" ||
    o.nameZh.trim().length === 0 ||
    typeof o.version !== "string" ||
    o.version.trim().length === 0 ||
    typeof o.descriptionZh !== "string"
  ) {
    return false;
  }
  if (!Array.isArray(o.tags) || o.tags.length === 0 || !o.tags.every((t) => typeof t === "string" && t.trim().length > 0)) {
    return false;
  }
  if (!isValidThemeMode(o.defaultMode)) return false;
  if (!Array.isArray(o.modes) || o.modes.length === 0 || !o.modes.every(isValidThemeMode) || !o.modes.includes(o.defaultMode)) {
    return false;
  }
  if (!isValidThemePreview(o.preview, o.defaultMode)) return false;
  return isSafeRelativeJsonPath(o.path) && typeof o.sha256 === "string" && SHA256_HEX_RE.test(o.sha256);
}

async function fetchTextWithMirrors(url: string, expectedSha256?: string): Promise<string> {
  const candidates = mirrorCandidates(url);
  if (!candidates.length) throw new Error("扩展源地址必须是 HTTPS");
  const normalizedExpected = expectedSha256 !== undefined ? expectedSha256.toLowerCase() : undefined;
  const errors: string[] = [];
  for (const cand of candidates) {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = setTimeout(() => ctrl?.abort(), 12_000);
    try {
      const res = await fetch(cand, { cache: "no-store", ...(ctrl ? { signal: ctrl.signal } : {}) });
      if (!res.ok) {
        errors.push(`HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      if (normalizedExpected !== undefined && (!SHA256_HEX_RE.test(normalizedExpected) || sha256HexSync(text) !== normalizedExpected)) {
        errors.push("SHA-256 不匹配");
        continue;
      }
      return text;
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`扩展源无法访问：${errors[0] ?? "网络异常"}`);
}

function isBasicThemePack(raw: unknown): raw is MobileThemePackV1 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  if (
    o.schemaVersion !== 1 ||
    typeof o.id !== "string" ||
    o.id.trim().length === 0 ||
    typeof o.name !== "string" ||
    typeof o.nameZh !== "string" ||
    typeof o.version !== "string" ||
    typeof o.descriptionZh !== "string"
  ) {
    return false;
  }
  if (!Array.isArray(o.tags) || !o.tags.every((t) => typeof t === "string")) return false;
  if (!isValidThemeMode(o.defaultMode)) return false;
  if (!Array.isArray(o.modes) || o.modes.length === 0 || !o.modes.every(isValidThemeMode)) return false;
  if (!isValidThemePreview(o.preview, o.defaultMode)) return false;
  return o.variants !== null && typeof o.variants === "object" && !Array.isArray(o.variants);
}

interface ExtensionsState {
  activeThemeId: string;
  installedThemes: InstalledMobileTheme[];
  installedPlugins: InstalledMobilePlugin[];
  plugins: MobilePocketPlugins;
  sources: ExtensionSource[];
  catalogs: Record<string, CatalogFetchState>;
  setActiveTheme: (id: string) => void;
  refreshAllSources: () => Promise<void>;
  refreshSource: (id: string) => Promise<void>;
  addSource: (url: string) => { ok: true } | { ok: false; error: string };
  toggleSource: (id: string, enabled: boolean) => void;
  removeSource: (id: string) => void;
  installTheme: (sourceId: string, entry: MobileThemeRegistryEntryV1) => Promise<MobileThemePackV1>;
  uninstallTheme: (id: string) => void;
  installPlugin: (sourceId: string, entry: PluginRegistryEntryV1) => Promise<PluginPackV1>;
  installBuiltinPlugin: (pack: PluginPackV1) => PluginPackV1;
  setPluginEnabled: (id: string, enabled: boolean) => void;
  setPocketPluginEnabled: (id: PocketPluginId, enabled: boolean) => void;
  uninstallPlugin: (id: string) => void;
}

const DEFAULT_SOURCES: ExtensionSource[] = [
  { id: OFFICIAL_EXT_SOURCE_ID, url: OFFICIAL_EXTENSIONS_SOURCE_URL, enabled: true, official: true },
];

const DEFAULT_POCKET_PLUGINS: MobilePocketPlugins = {
  aiBrowser: false,
  computerUse: false,
};

export const useExtensions = create<ExtensionsState>()(
  persist(
    (set, get) => ({
      activeThemeId: DEFAULT_MOBILE_THEME_ID,
      installedThemes: [],
      installedPlugins: [],
      plugins: { ...DEFAULT_POCKET_PLUGINS },
      sources: DEFAULT_SOURCES,
      catalogs: {},

      setActiveTheme(id) {
        const clean = id.trim() || DEFAULT_MOBILE_THEME_ID;
        const exists =
          clean === DEFAULT_MOBILE_THEME_ID ||
          BUILTIN_THEME_BY_ID.has(clean) ||
          get().installedThemes.some((t) => t.pack.id === clean);
        set({ activeThemeId: exists ? clean : DEFAULT_MOBILE_THEME_ID });
      },

      async refreshSource(id) {
        const src = get().sources.find((s) => s.id === id);
        if (!src || !src.enabled) return;
        const prev = get().catalogs[id];
        set((s) => ({
          catalogs: { ...s.catalogs, [id]: { ...prev, status: "loading", error: undefined } },
        }));
        try {
          const text = await fetchTextWithMirrors(normalizeOfficialExtensionSourceUrl(src.url));
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.themes)) {
            throw new Error("扩展目录格式不正确");
          }
          const validPlugins: PluginRegistryEntryV1[] = [];
          if (Array.isArray(parsed.plugins)) {
            for (const p of parsed.plugins) {
              const r = validatePluginRegistryEntry(p);
              if (r.ok) validPlugins.push(r.value);
            }
          }
          const validThemes = parsed.themes.filter(isValidThemeRegistryEntry);
          const rawStore =
            parsed.store && typeof parsed.store === "object" && !Array.isArray(parsed.store)
              ? (parsed.store as Record<string, unknown>)
              : null;
          const store: MobileExtensionsCatalogV1["store"] = {
            id: typeof rawStore?.id === "string" && rawStore.id.trim().length > 0 ? rawStore.id : id,
            name: typeof rawStore?.name === "string" && rawStore.name.trim().length > 0 ? rawStore.name : "扩展源",
            ...(typeof rawStore?.nameZh === "string" ? { nameZh: rawStore.nameZh } : {}),
            ...(typeof rawStore?.description === "string" ? { description: rawStore.description } : {}),
            ...(typeof rawStore?.descriptionZh === "string" ? { descriptionZh: rawStore.descriptionZh } : {}),
            ...(typeof rawStore?.homepage === "string" ? { homepage: rawStore.homepage } : {}),
          };
          const catalog: MobileExtensionsCatalogV1 = {
            schemaVersion: 1,
            store,
            updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
            themes: validThemes,
            plugins: validPlugins,
          };
          set((s) => ({
            catalogs: { ...s.catalogs, [id]: { status: "ready", catalog, fetchedAt: Date.now() } },
          }));
        } catch (e) {
          set((s) => ({
            catalogs: {
              ...s.catalogs,
              [id]: { ...prev, status: "error", error: e instanceof Error ? e.message : String(e) },
            },
          }));
        }
      },

      async refreshAllSources() {
        await Promise.all(get().sources.filter((s) => s.enabled).map((s) => get().refreshSource(s.id)));
      },

      addSource(rawUrl) {
        const url = normalizeOfficialExtensionSourceUrl(rawUrl);
        try {
          const u = new URL(url);
          if (u.protocol !== "https:") return { ok: false, error: "扩展源必须使用 HTTPS 协议" };
        } catch {
          return { ok: false, error: "扩展源 URL 格式无效" };
        }
        if (get().sources.some((s) => s.url === url)) return { ok: false, error: "该扩展源已存在" };
        const id = `src-${Date.now().toString(36)}`;
        set((s) => ({ sources: [...s.sources, { id, url, enabled: true }] }));
        void get().refreshSource(id);
        return { ok: true };
      },

      toggleSource(id, enabled) {
        set((s) => ({
          sources: s.sources.map((src) => (src.id === id ? { ...src, enabled } : src)),
        }));
        if (enabled) void get().refreshSource(id);
      },

      removeSource(id) {
        set((s) => ({
          sources: s.sources.filter((src) => src.official || src.id !== id),
        }));
      },

      async installTheme(sourceId, entry) {
        const src = get().sources.find((s) => s.id === sourceId);
        if (!src) throw new Error("扩展源不存在");
        const expectedSha256 = normalizeRequiredSha256(entry.sha256);
        const fileUrl = resolveEntryUrl(src.url, entry.path);
        const text = await fetchTextWithMirrors(fileUrl, expectedSha256);
        const raw = JSON.parse(text);
        if (!isBasicThemePack(raw) || raw.id !== entry.id) throw new Error("主题包校验失败");
        if (raw.id === DEFAULT_MOBILE_THEME_ID) {
          set({ activeThemeId: DEFAULT_MOBILE_THEME_ID });
          return raw;
        }
        set((s) => ({
          installedThemes: [
            ...s.installedThemes.filter((t) => t.pack.id !== raw.id),
            { pack: raw, source: "store", sourceId, sha256: expectedSha256, installedAt: Date.now() },
          ],
          activeThemeId: raw.id,
        }));
        return raw;
      },

      uninstallTheme(id) {
        if (id === DEFAULT_MOBILE_THEME_ID) return;
        set((s) => ({
          installedThemes: s.installedThemes.filter((t) => t.pack.id !== id),
          activeThemeId: s.activeThemeId === id ? DEFAULT_MOBILE_THEME_ID : s.activeThemeId,
        }));
      },

      async installPlugin(sourceId, entry) {
        const src = get().sources.find((s) => s.id === sourceId);
        if (!src) throw new Error("扩展源不存在");
        const expectedSha256 = normalizeRequiredSha256(entry.sha256);
        const fileUrl = resolveEntryUrl(src.url, entry.path);
        const text = await fetchTextWithMirrors(fileUrl, expectedSha256);
        const raw = JSON.parse(text);
        const r = validatePluginPack(raw);
        if (!r.ok) throw new Error(`插件校验失败：${r.errors.slice(0, 2).join("；")}`);
        if (r.value.id !== entry.id) throw new Error("插件 id 与目录不一致");
        const pocketId = resolvePocketPluginId(r.value);
        set((s) => ({
          installedPlugins: [
            ...s.installedPlugins.filter((p) => p.pack.id !== r.value.id),
            { pack: r.value, source: "store", sourceId, sha256: expectedSha256, enabled: true, installedAt: Date.now() },
          ],
          ...(pocketId === "computer-use"
            ? { plugins: { ...s.plugins, computerUse: true } }
            : pocketId === "ai-browser"
              ? { plugins: { ...s.plugins, aiBrowser: true } }
              : {}),
        }));
        return r.value;
      },

      installBuiltinPlugin(pack) {
        const r = validatePluginPack(pack);
        if (!r.ok) throw new Error(`插件校验失败：${r.errors.slice(0, 2).join("；")}`);
        const pocketId = resolvePocketPluginId(r.value);
        set((s) => ({
          installedPlugins: [
            ...s.installedPlugins.filter((p) => p.pack.id !== r.value.id),
            { pack: r.value, source: "store", sourceId: OFFICIAL_EXT_SOURCE_ID, enabled: true, installedAt: Date.now() },
          ],
          ...(pocketId === "computer-use"
            ? { plugins: { ...s.plugins, computerUse: true } }
            : pocketId === "ai-browser"
              ? { plugins: { ...s.plugins, aiBrowser: true } }
              : {}),
        }));
        return r.value;
      },

      setPluginEnabled(id, enabled) {
        set((s) => {
          const target = s.installedPlugins.find((p) => p.pack.id === id);
          const pocketId = target ? resolvePocketPluginId(target.pack) : id === "computer-use" || id === "ai-browser" ? id : null;
          return {
            installedPlugins: s.installedPlugins.map((p) => (p.pack.id === id ? { ...p, enabled } : p)),
            ...(pocketId === "computer-use"
              ? { plugins: { ...s.plugins, computerUse: enabled } }
              : pocketId === "ai-browser"
                ? { plugins: { ...s.plugins, aiBrowser: enabled } }
                : {}),
          };
        });
      },

      setPocketPluginEnabled(id, enabled) {
        set((s) => ({
          plugins: {
            ...s.plugins,
            ...(id === "computer-use" ? { computerUse: enabled } : { aiBrowser: enabled }),
          },
          installedPlugins: s.installedPlugins.map((p) =>
            resolvePocketPluginId(p.pack) === id ? { ...p, enabled } : p,
          ),
        }));
      },

      uninstallPlugin(id) {
        set((s) => {
          const target = s.installedPlugins.find((p) => p.pack.id === id);
          const pocketId = target ? resolvePocketPluginId(target.pack) : id === "computer-use" || id === "ai-browser" ? id : null;
          return {
            installedPlugins: s.installedPlugins.filter((p) => p.pack.id !== id),
            ...(pocketId === "computer-use"
              ? { plugins: { ...s.plugins, computerUse: false } }
              : pocketId === "ai-browser"
                ? { plugins: { ...s.plugins, aiBrowser: false } }
                : {}),
          };
        });
      },
    }),
    {
      name: "herdr-pocket-mobile-extensions-v1",
      storage: createJSONStorage(() => storeMod.safeAsyncStorage ?? { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} }),
      partialize: (s) => ({
        activeThemeId: s.activeThemeId,
        installedThemes: s.installedThemes,
        installedPlugins: s.installedPlugins,
        plugins: s.plugins,
        sources: s.sources,
      }),
      merge: (persisted, current) => {
        const p = (persisted as Partial<ExtensionsState> | undefined) ?? {};
        const sources = Array.isArray(p.sources)
          ? p.sources.map((src) =>
              src.id === OFFICIAL_EXT_SOURCE_ID
                ? { ...src, url: OFFICIAL_EXTENSIONS_SOURCE_URL, official: true }
                : src,
            )
          : DEFAULT_SOURCES;
        if (!sources.some((src) => src.id === OFFICIAL_EXT_SOURCE_ID)) {
          sources.unshift(DEFAULT_SOURCES[0]!);
        }
        const installedPlugins = Array.isArray(p.installedPlugins) ? p.installedPlugins : current.installedPlugins;
        const rawPocket =
          p.plugins && typeof p.plugins === "object" && !Array.isArray(p.plugins)
            ? (p.plugins as Partial<MobilePocketPlugins>)
            : {};
        const plugins: MobilePocketPlugins = {
          aiBrowser:
            rawPocket.aiBrowser === true ||
            installedPlugins.some((inst) => inst.enabled && isAiBrowserPlugin(inst.pack)),
          computerUse:
            rawPocket.computerUse === true ||
            installedPlugins.some((inst) => inst.enabled && isComputerUsePlugin(inst.pack)),
        };
        return {
          ...current,
          ...p,
          installedPlugins,
          plugins,
          sources,
          catalogs: {},
        };
      },
    },
  ),
);

export interface MobileThemeListItem {
  pack: MobileThemePackV1;
  source: "builtin" | "store" | "local";
}

export function getAvailableMobileThemes(s = useExtensions.getState()): MobileThemeListItem[] {
  const byId = new Map<string, MobileThemeListItem>();
  for (const pack of MOBILE_BUILTIN_THEMES) byId.set(pack.id, { pack, source: "builtin" });
  for (const inst of s.installedThemes) byId.set(inst.pack.id, { pack: inst.pack, source: inst.source });
  return [...byId.values()];
}

export function getActiveMobileThemePack(s = useExtensions.getState()): MobileThemePackV1 | null {
  return s.installedThemes.find((t) => t.pack.id === s.activeThemeId)?.pack ?? BUILTIN_THEME_BY_ID.get(s.activeThemeId) ?? null;
}

export function getMobileStoreThemes(s = useExtensions.getState()): Array<{ sourceId: string; entry: MobileThemeRegistryEntryV1 }> {
  const seen = new Set<string>();
  const out: Array<{ sourceId: string; entry: MobileThemeRegistryEntryV1 }> = [];
  for (const src of s.sources) {
    if (!src.enabled) continue;
    for (const entry of s.catalogs[src.id]?.catalog?.themes ?? []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push({ sourceId: src.id, entry });
    }
  }
  return out;
}

export function getMobileStorePlugins(s = useExtensions.getState()): Array<{ sourceId: string; entry: PluginRegistryEntryV1 }> {
  const seen = new Set<string>();
  const out: Array<{ sourceId: string; entry: PluginRegistryEntryV1 }> = [];
  for (const src of s.sources) {
    if (!src.enabled) continue;
    for (const entry of s.catalogs[src.id]?.catalog?.plugins ?? []) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push({ sourceId: src.id, entry });
    }
  }
  return out;
}

export function isThemeUpdateAvailable(remoteVersion: string, localVersion: string): boolean {
  return isNewerSemver(remoteVersion, localVersion);
}

export function getMobilePluginWebhookPresets(s = useExtensions.getState()): Array<PluginWebhookPreset & { pluginId: string; pluginNameZh: string }> {
  const out: Array<PluginWebhookPreset & { pluginId: string; pluginNameZh: string }> = [];
  for (const inst of s.installedPlugins) {
    if (!inst.enabled || !inst.pack.webhookPreset) continue;
    out.push({ ...inst.pack.webhookPreset, pluginId: inst.pack.id, pluginNameZh: inst.pack.nameZh });
  }
  return out;
}

export function getMobilePluginSlashCommands(s = useExtensions.getState()): Array<PluginSlashCommand & { pluginId: string; pluginNameZh: string }> {
  const out: Array<PluginSlashCommand & { pluginId: string; pluginNameZh: string }> = [];
  const seen = new Set<string>();
  for (const inst of s.installedPlugins) {
    if (!inst.enabled || !inst.pack.commands?.length) continue;
    for (const cmd of inst.pack.commands) {
      const k = cmd.name.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ ...cmd, pluginId: inst.pack.id, pluginNameZh: inst.pack.nameZh });
    }
  }
  return out;
}
