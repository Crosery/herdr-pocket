/**
 * Shared Extensions Marketplace v1 contracts & strict semver helpers for
 * Desktop, H5, HarmonyOS NEXT, and Native Mobile (Android & iOS).
 *
 * Official repository: https://github.com/Crosery/herdr-pocket-extensions
 */

export const EXTENSIONS_REPO_URL = "https://github.com/Crosery/herdr-pocket-extensions";
export const OFFICIAL_EXTENSIONS_SOURCE_URL =
  "https://raw.githubusercontent.com/Crosery/herdr-pocket-extensions/main/extensions.json";
export const LEGACY_OFFICIAL_THEME_SOURCE_URL =
  "https://raw.githubusercontent.com/Crosery/herdr-pocket-themes/main/registry.json";

export type ExtensionPluginCategory = "capability" | "webhook" | "commands" | "workflow";
export type PluginIconName =
  | "globe"
  | "monitor"
  | "terminal"
  | "database"
  | "folder-search"
  | "book-open"
  | "webhook"
  | "bell"
  | "code"
  | "shield-alert"
  | "file-text"
  | "sparkles"
  | "blocks";
export type PluginPlatform = "desktop" | "h5" | "mobile";

export interface ExtensionAuthor {
  name: string;
  url?: string;
}

export interface ExtensionUpstreamAttribution {
  name: string;
  repoUrl: string;
  license: string;
  copyright?: string;
  version?: string;
}

export interface PluginCapabilityBinding {
  pocketPluginId?: "ai-browser" | "computer-use";
  assistantPluginId?:
    | "herdr"
    | "uniflo"
    | "browser"
    | "workspace"
    | "webfetch"
    | "webhooks"
    | "image-gen"
    | "video-gen"
    | "sticker-studio"
    | "audio-tts"
    | "diagram-craft"
    | "doc-digest"
    | "translate-pro"
    | "rss-radar"
    | "schedule-brief";
  cli?: string;
  tools?: string[];
}

export interface PluginWebhookPreset {
  defaultName: string;
  description: string;
  urlPlaceholder: string;
  secretHeaderPlaceholder?: string;
}

export interface PluginSlashCommand {
  name: string;
  description: string;
  template: string;
}

export interface PluginPackV1 {
  schemaVersion: 1;
  kind: "plugin";
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: ExtensionAuthor;
  upstream?: ExtensionUpstreamAttribution;
  license: string;
  category: ExtensionPluginCategory;
  icon: PluginIconName;
  description: string;
  descriptionZh: string;
  tags: string[];
  platforms: PluginPlatform[];
  optional?: boolean;
  requiresRelay?: boolean;
  capability?: PluginCapabilityBinding;
  webhookPreset?: PluginWebhookPreset;
  commands?: PluginSlashCommand[];
}

export interface PluginRegistryEntryV1 {
  id: string;
  kind: "plugin";
  name: string;
  nameZh: string;
  version: string;
  author: ExtensionAuthor;
  upstream?: ExtensionUpstreamAttribution;
  license: string;
  category: ExtensionPluginCategory;
  icon: PluginIconName;
  description: string;
  descriptionZh: string;
  tags: string[];
  platforms: PluginPlatform[];
  featured?: boolean;
  optional?: boolean;
  requiresRelay?: boolean;
  capability?: PluginCapabilityBinding;
  webhookPreset?: PluginWebhookPreset;
  commandCount?: number;
  /** Relative to the catalog URL (e.g. `plugins/ai-browser/plugin.json`). */
  path: string;
  sha256: string;
}

export type ExtensionValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const SEMVER_PARTS_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function comparePrerelease(preA: string, preB: string): number {
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  const len = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const a = partsA[i]!;
    const b = partsB[i]!;
    if (a === b) continue;
    const numA = /^\d+$/.test(a);
    const numB = /^\d+$/.test(b);
    if (numA && numB) {
      const ba = BigInt(a);
      const bb = BigInt(b);
      if (ba !== bb) return ba > bb ? 1 : -1;
      continue;
    }
    if (numA !== numB) return numA ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return partsA.length === partsB.length ? 0 : partsA.length > partsB.length ? 1 : -1;
}

/**
 * Numeric semver comparison (`>0` when `a > b`, `0` when equal, `<0` when `a < b`).
 * Stable releases sort ahead of pre-releases with the same core `major.minor.patch`.
 */
export function compareSemver(a: string | undefined | null, b: string | undefined | null): number {
  const ma = SEMVER_PARTS_RE.exec(String(a ?? "").trim());
  const mb = SEMVER_PARTS_RE.exec(String(b ?? "").trim());
  if (!ma && !mb) return 0;
  if (!ma) return -1;
  if (!mb) return 1;
  for (let i = 1; i <= 3; i += 1) {
    const da = Number(ma[i]);
    const db = Number(mb[i]);
    if (da !== db) return da > db ? 1 : -1;
  }
  const preA = ma[4];
  const preB = mb[4];
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  return comparePrerelease(preA, preB);
}

/** True ONLY when `candidate` is strictly newer than `current` (never triggers downgrades from stale CDN mirrors). */
export function isNewerSemver(candidate: string | undefined | null, current: string | undefined | null): boolean {
  if (!candidate || !current) return false;
  return compareSemver(candidate, current) > 0;
}

/** Transparently migrates the retired official `herdr-pocket-themes` registry URL to `herdr-pocket-extensions`. */
export function normalizeOfficialExtensionSourceUrl(url: string): string {
  const trimmed = url.trim();
  if (
    trimmed === LEGACY_OFFICIAL_THEME_SOURCE_URL ||
    trimmed === "https://raw.githubusercontent.com/Crosery/herdr-pocket-extensions/main/registry.json"
  ) {
    return OFFICIAL_EXTENSIONS_SOURCE_URL;
  }
  return trimmed;
}

const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const CMD_RE = /^\/[a-z0-9][a-z0-9_-]{1,31}$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "MPL-2.0",
  "CC0-1.0",
  "GPL-3.0-only",
  "AGPL-3.0-only",
]);
const CATEGORIES = new Set<ExtensionPluginCategory>(["capability", "webhook", "commands", "workflow"]);
const ICONS = new Set<PluginIconName>([
  "globe",
  "monitor",
  "terminal",
  "database",
  "folder-search",
  "book-open",
  "webhook",
  "bell",
  "code",
  "shield-alert",
  "file-text",
  "sparkles",
  "blocks",
]);
const PLATFORMS = new Set<PluginPlatform>(["desktop", "h5", "mobile"]);
const POCKET_PLUGIN_IDS_ALLOWED = new Set(["ai-browser", "computer-use"]);
const ASSISTANT_PLUGIN_IDS = new Set([
  "herdr",
  "uniflo",
  "browser",
  "workspace",
  "webfetch",
  "webhooks",
  "image-gen",
  "video-gen",
  "sticker-studio",
  "audio-tts",
  "diagram-craft",
  "doc-digest",
  "translate-pro",
  "rss-radar",
  "schedule-brief",
]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown, min: number, max: number): v is string => typeof v === "string" && v.length >= min && v.length <= max;

function checkPluginCommon(o: Record<string, unknown>, errors: string[]): void {
  if (o.kind !== "plugin") errors.push("kind 必须为 plugin");
  if (!isStr(o.id, 2, 48) || !ID_RE.test(o.id)) errors.push("id 必须是 2–48 位小写字母、数字或连字符");
  if (!isStr(o.name, 2, 48)) errors.push("name 需为 2–48 个字符");
  if (!isStr(o.nameZh, 1, 48)) errors.push("nameZh 需为 1–48 个字符");
  if (!isStr(o.version, 5, 32) || !VERSION_RE.test(o.version)) errors.push("version 需为 x.y.z 格式");
  if (!isObj(o.author) || !isStr(o.author.name, 1, 64)) errors.push("author.name 缺失");
  else if (o.author.url !== undefined && (typeof o.author.url !== "string" || !/^https:\/\//.test(o.author.url))) {
    errors.push("author.url 必须以 https:// 开头");
  }
  if (typeof o.license !== "string" || !LICENSES.has(o.license)) errors.push("license 不在允许列表中");
  if (typeof o.category !== "string" || !CATEGORIES.has(o.category as ExtensionPluginCategory)) errors.push("category 不合法");
  if (typeof o.icon !== "string" || !ICONS.has(o.icon as PluginIconName)) errors.push("icon 不合法");
  if (!isStr(o.description, 6, 240)) errors.push("description 需为 6–240 个字符");
  if (!isStr(o.descriptionZh, 4, 240)) errors.push("descriptionZh 需为 4–240 个字符");
  if (
    !Array.isArray(o.tags) ||
    o.tags.length < 1 ||
    o.tags.length > 8 ||
    new Set(o.tags).size !== o.tags.length ||
    !o.tags.every((t) => typeof t === "string" && TAG_RE.test(t))
  ) {
    errors.push("tags 需为 1–8 个不重复的小写标签");
  }
  if (
    !Array.isArray(o.platforms) ||
    o.platforms.length < 1 ||
    o.platforms.length > 3 ||
    new Set(o.platforms).size !== o.platforms.length ||
    !o.platforms.every((p) => typeof p === "string" && PLATFORMS.has(p as PluginPlatform))
  ) {
    errors.push("platforms 需包含 desktop / h5 / mobile 中的至少一项");
  }
  if (o.upstream !== undefined) {
    if (!isObj(o.upstream)) errors.push("upstream 格式错误");
    else {
      if (!isStr(o.upstream.name, 1, 80)) errors.push("upstream.name 缺失");
      if (typeof o.upstream.repoUrl !== "string" || !/^https:\/\//.test(o.upstream.repoUrl)) {
        errors.push("upstream.repoUrl 必须以 https:// 开头");
      }
      if (typeof o.upstream.license !== "string" || !LICENSES.has(o.upstream.license)) {
        errors.push("upstream.license 不在允许列表中");
      }
      if (o.upstream.copyright !== undefined && !isStr(o.upstream.copyright, 1, 160)) {
        errors.push("upstream.copyright 长度不合法");
      }
      if (o.upstream.version !== undefined && !isStr(o.upstream.version, 1, 32)) {
        errors.push("upstream.version 长度不合法");
      }
    }
  }
  if (o.capability !== undefined) {
    if (!isObj(o.capability)) errors.push("capability 格式错误");
    else {
      if (
        o.capability.pocketPluginId !== undefined &&
        (typeof o.capability.pocketPluginId !== "string" || !POCKET_PLUGIN_IDS_ALLOWED.has(o.capability.pocketPluginId))
      ) {
        errors.push("capability.pocketPluginId 不受支持");
      }
      if (
        o.capability.assistantPluginId !== undefined &&
        (typeof o.capability.assistantPluginId !== "string" || !ASSISTANT_PLUGIN_IDS.has(o.capability.assistantPluginId))
      ) {
        errors.push("capability.assistantPluginId 不受支持");
      }
    }
  }
  if (o.webhookPreset !== undefined) {
    if (!isObj(o.webhookPreset)) errors.push("webhookPreset 格式错误");
    else {
      if (!isStr(o.webhookPreset.defaultName, 1, 48)) errors.push("webhookPreset.defaultName 缺失");
      if (!isStr(o.webhookPreset.description, 2, 160)) errors.push("webhookPreset.description 缺失");
      if (typeof o.webhookPreset.urlPlaceholder !== "string" || !/^https:\/\//.test(o.webhookPreset.urlPlaceholder)) {
        errors.push("webhookPreset.urlPlaceholder 必须以 https:// 开头");
      }
    }
  }
}

export function validatePluginPack(raw: unknown): ExtensionValidationResult<PluginPackV1> {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["插件文件必须是 JSON 对象"] };
  if (raw.schemaVersion !== 1) errors.push("schemaVersion 必须为 1");
  checkPluginCommon(raw, errors);
  if (raw.commands !== undefined) {
    if (!Array.isArray(raw.commands) || raw.commands.length < 1 || raw.commands.length > 12) {
      errors.push("commands 需包含 1–12 条指令");
    } else {
      for (const cmd of raw.commands) {
        if (!isObj(cmd)) {
          errors.push("commands 条目必须是对象");
          continue;
        }
        if (typeof cmd.name !== "string" || !CMD_RE.test(cmd.name)) errors.push(`无效指令名「${String(cmd.name)}」`);
        if (!isStr(cmd.description, 2, 120)) errors.push("指令 description 需为 2–120 个字符");
        if (!isStr(cmd.template, 4, 2000)) errors.push("指令 template 需为 4–2000 个字符");
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as PluginPackV1 };
}

export function validatePluginRegistryEntry(raw: unknown): ExtensionValidationResult<PluginRegistryEntryV1> {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["插件目录条目必须是 JSON 对象"] };
  checkPluginCommon(raw, errors);
  if (
    typeof raw.path !== "string" ||
    !/^[a-z0-9._/-]+\.json$/i.test(raw.path) ||
    raw.path.startsWith("/") ||
    raw.path.includes("..")
  ) {
    errors.push("path 必须是相对 JSON 路径");
  }
  if (typeof raw.sha256 !== "string" || !SHA_RE.test(raw.sha256)) {
    errors.push("sha256 必须是 64 位小写十六进制摘要");
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as PluginRegistryEntryV1 };
}
