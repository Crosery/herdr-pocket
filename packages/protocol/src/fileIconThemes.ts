/**
 * File Icon Theme Pack v1 contracts, strict XSS-safe validator, and VS Code-style
 * filename / compound-extension / folder resolver for Herdr Pocket.
 *
 * Downloaded icon theme packs NEVER contain raw HTML or unsanitized SVG markup.
 * Every icon resolves to either a built-in geometric vector archetype or strictly
 * allowlisted declarative SVG shape primitives rendered through safe JSX elements.
 */
import type { ExtensionAuthor, ExtensionValidationResult } from "./extensions.ts";

export type FileIconStyle = "filled" | "outlined" | "duotone" | "minimal";
export type FileIconFolderStyle = "filled" | "outlined" | "duotone" | "minimal";

export type FileIconGlyphKind =
  | "file"
  | "folder"
  | "folder-open"
  | "folder-badge"
  | "badge"
  | "python"
  | "typescript"
  | "javascript"
  | "react"
  | "html"
  | "css"
  | "sass"
  | "markdown"
  | "json"
  | "rust"
  | "go"
  | "shell"
  | "yaml"
  | "toml"
  | "git"
  | "docker"
  | "env"
  | "lock"
  | "database"
  | "test"
  | "svg"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "archive"
  | "vue"
  | "svelte"
  | "astro"
  | "swift"
  | "kotlin"
  | "java"
  | "c"
  | "cpp"
  | "csharp"
  | "php"
  | "ruby"
  | "lua"
  | "dart"
  | "zig"
  | "graphql"
  | "proto"
  | "prisma"
  | "wasm"
  | "font"
  | "table"
  | "diff"
  | "license"
  | "readme"
  | "node"
  | "config"
  | "globe"
  | "code"
  | "custom";

export type FileIconFolderBadge =
  | "src"
  | "app"
  | "component"
  | "lib"
  | "test"
  | "docs"
  | "script"
  | "asset"
  | "data"
  | "render"
  | "style"
  | "config"
  | "dist"
  | "git"
  | "node"
  | "public"
  | "plugin"
  | "locale"
  | "type";

export interface SafeSvgShapeStyle {
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  strokeLinecap?: "round" | "butt" | "square";
  strokeLinejoin?: "round" | "miter" | "bevel";
  opacity?: number;
  fillRule?: "evenodd" | "nonzero";
}

export type SafeSvgShapeV1 =
  | ({ tag: "path"; d: string } & SafeSvgShapeStyle)
  | ({ tag: "rect"; x: number; y: number; width: number; height: number; rx?: number; ry?: number } & SafeSvgShapeStyle)
  | ({ tag: "circle"; cx: number; cy: number; r: number } & SafeSvgShapeStyle)
  | ({ tag: "polygon" | "polyline"; points: string } & SafeSvgShapeStyle)
  | ({ tag: "line"; x1: number; y1: number; x2: number; y2: number } & SafeSvgShapeStyle);

export interface FileIconDefinitionV1 {
  glyph: FileIconGlyphKind;
  /** Hex `#RRGGBB[AA]`, `currentColor`, `none`, or palette reference `$token`. */
  color: string;
  secondaryColor?: string;
  /** Optional short 1–4 character badge monogram (e.g. `TS`, `MJS`, `YML`, `ETS`). */
  label?: string;
  folderBadge?: FileIconFolderBadge;
  /** Optional custom 16×16 declarative vector primitives (used when `glyph === "custom"` or as override). */
  shapes?: SafeSvgShapeV1[];
}

export interface FileIconThemePreviewV1 {
  style: FileIconStyle;
  folderStyle: FileIconFolderStyle;
  folder: string;
  folderSrc: string;
  ts: string;
  js: string;
  py: string;
  html: string;
  md: string;
  json: string;
}

export interface FileIconThemePackV1 {
  schemaVersion: 1;
  kind: "icon-theme";
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: ExtensionAuthor;
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  style: FileIconStyle;
  folderStyle: FileIconFolderStyle;
  /** Optional built-in base pack id to inherit mappings/definitions from. */
  extends?: string;
  preview: FileIconThemePreviewV1;
  /** Default (dark-friendly) semantic color palette (`token -> #RRGGBB` or `currentColor`). */
  palette: Record<string, string>;
  /** Optional light-mode overrides for crisp contrast on white surfaces. */
  lightPalette?: Record<string, string>;
  defaultFile?: string;
  defaultFolder?: string;
  defaultFolderExpanded?: string;
  iconDefinitions?: Record<string, FileIconDefinitionV1>;
  fileNames?: Record<string, string>;
  fileExtensions?: Record<string, string>;
  folderNames?: Record<string, string>;
  folderNamesExpanded?: Record<string, string>;
}

export interface FileIconThemeRegistryEntryV1 {
  id: string;
  kind: "icon-theme";
  name: string;
  nameZh: string;
  version: string;
  author: ExtensionAuthor;
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  featured?: boolean;
  style: FileIconStyle;
  folderStyle: FileIconFolderStyle;
  preview: FileIconThemePreviewV1;
  /** Relative to the catalog URL (e.g. `icon-themes/vscode-symbols/icon-theme.json`). */
  path: string;
  sha256: string;
}

export interface MergedFileIconThemePack {
  id: string;
  style: FileIconStyle;
  folderStyle: FileIconFolderStyle;
  palette: Record<string, string>;
  lightPalette: Record<string, string>;
  defaultFile: string;
  defaultFolder: string;
  defaultFolderExpanded: string;
  iconDefinitions: Record<string, FileIconDefinitionV1>;
  fileNames: Record<string, string>;
  fileExtensions: Record<string, string>;
  folderNames: Record<string, string>;
  folderNamesExpanded: Record<string, string>;
}

export interface ResolvedFileIconSpec {
  iconKey: string;
  glyph: FileIconGlyphKind;
  style: FileIconStyle;
  folderStyle: FileIconFolderStyle;
  color: string;
  secondaryColor?: string;
  label?: string;
  folderBadge?: FileIconFolderBadge;
  expanded: boolean;
  isDir: boolean;
  shapes?: SafeSvgShapeV1[];
}

export const DEFAULT_FILE_ICON_THEME_ID = "vscode-material";

const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const TOKEN_REF_RE = /^\$[a-zA-Z0-9_-]{1,32}$/;
const TOKEN_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const ICON_KEY_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const MAP_KEY_RE = /^[^\u0000-\u001f\u007f/\\]{1,96}$/;
const PATH_D_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]{1,1200}$/;
const POINTS_RE = /^[0-9.,+\-\s]{1,600}$/;
const LABEL_RE = /^[A-Za-z0-9+#._-]{1,4}$/;

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

const ICON_STYLES = new Set<FileIconStyle>(["filled", "outlined", "duotone", "minimal"]);
const FOLDER_STYLES = new Set<FileIconFolderStyle>(["filled", "outlined", "duotone", "minimal"]);

const GLYPH_KINDS = new Set<FileIconGlyphKind>([
  "file",
  "folder",
  "folder-open",
  "folder-badge",
  "badge",
  "python",
  "typescript",
  "javascript",
  "react",
  "html",
  "css",
  "sass",
  "markdown",
  "json",
  "rust",
  "go",
  "shell",
  "yaml",
  "toml",
  "git",
  "docker",
  "env",
  "lock",
  "database",
  "test",
  "svg",
  "image",
  "video",
  "audio",
  "pdf",
  "archive",
  "vue",
  "svelte",
  "astro",
  "swift",
  "kotlin",
  "java",
  "c",
  "cpp",
  "csharp",
  "php",
  "ruby",
  "lua",
  "dart",
  "zig",
  "graphql",
  "proto",
  "prisma",
  "wasm",
  "font",
  "table",
  "diff",
  "license",
  "readme",
  "node",
  "config",
  "globe",
  "code",
  "custom",
]);

const FOLDER_BADGES = new Set<FileIconFolderBadge>([
  "src",
  "app",
  "component",
  "lib",
  "test",
  "docs",
  "script",
  "asset",
  "data",
  "render",
  "style",
  "config",
  "dist",
  "git",
  "node",
  "public",
  "plugin",
  "locale",
  "type",
]);

const PREVIEW_COLOR_KEYS = ["folder", "folderSrc", "ts", "js", "py", "html", "md", "json"] as const;
const LINECAPS = new Set(["round", "butt", "square"]);
const LINEJOINS = new Set(["round", "miter", "bevel"]);
const FILL_RULES = new Set(["evenodd", "nonzero"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown, min: number, max: number): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const isFiniteCoord = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= -64 && v <= 128;

export function isValidIconColorValue(v: unknown, allowTokenRef = true): v is string {
  if (typeof v !== "string") return false;
  if (v === "currentColor" || v === "none") return true;
  if (HEX_RE.test(v)) return true;
  if (allowTokenRef && TOKEN_REF_RE.test(v)) return true;
  return false;
}

function checkAllowedKeys(o: Record<string, unknown>, allowed: readonly string[], where: string, errors: string[]): void {
  for (const k of Object.keys(o)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k) || !allowed.includes(k)) {
      errors.push(`${where} 含有不允许的字段「${k}」`);
    }
  }
}

function validatePreview(raw: unknown, errors: string[]): void {
  if (!isObj(raw)) {
    errors.push("preview 缺失");
    return;
  }
  checkAllowedKeys(raw, ["style", "folderStyle", ...PREVIEW_COLOR_KEYS], "preview", errors);
  if (typeof raw.style !== "string" || !ICON_STYLES.has(raw.style as FileIconStyle)) {
    errors.push("preview.style 不合法");
  }
  if (typeof raw.folderStyle !== "string" || !FOLDER_STYLES.has(raw.folderStyle as FileIconFolderStyle)) {
    errors.push("preview.folderStyle 不合法");
  }
  for (const k of PREVIEW_COLOR_KEYS) {
    if (typeof raw[k] !== "string" || (!HEX_RE.test(raw[k] as string) && raw[k] !== "currentColor")) {
      errors.push(`preview.${k} 必须是 #RRGGBB 或 currentColor`);
    }
  }
}

function validateCommonMeta(o: Record<string, unknown>, errors: string[]): void {
  if (o.kind !== "icon-theme") errors.push("kind 必须为 icon-theme");
  if (!isStr(o.id, 2, 48) || !ID_RE.test(o.id)) errors.push("id 必须是 2–48 位小写字母、数字或连字符");
  if (!isStr(o.name, 2, 48)) errors.push("name 需为 2–48 个字符");
  if (!isStr(o.nameZh, 1, 48)) errors.push("nameZh 需为 1–48 个字符");
  if (!isStr(o.version, 5, 32) || !VERSION_RE.test(o.version)) errors.push("version 需为 x.y.z 格式");
  if (!isObj(o.author) || !isStr(o.author.name, 1, 64)) {
    errors.push("author.name 缺失");
  } else {
    checkAllowedKeys(o.author, ["name", "url"], "author", errors);
    if (o.author.url !== undefined && (typeof o.author.url !== "string" || !/^https:\/\//.test(o.author.url))) {
      errors.push("author.url 必须以 https:// 开头");
    }
  }
  if (typeof o.license !== "string" || !LICENSES.has(o.license)) errors.push("license 不在允许列表中");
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
  if (typeof o.style !== "string" || !ICON_STYLES.has(o.style as FileIconStyle)) errors.push("style 不合法");
  if (typeof o.folderStyle !== "string" || !FOLDER_STYLES.has(o.folderStyle as FileIconFolderStyle)) {
    errors.push("folderStyle 不合法");
  }
  validatePreview(o.preview, errors);
}

function validatePalette(raw: unknown, where: string, required: boolean, errors: string[]): void {
  if (raw === undefined) {
    if (required) errors.push(`${where} 缺失`);
    return;
  }
  if (!isObj(raw)) {
    errors.push(`${where} 必须是对象`);
    return;
  }
  const entries = Object.entries(raw);
  if (required && entries.length === 0) errors.push(`${where} 不能为空`);
  if (entries.length > 128) errors.push(`${where} 条目过多（上限 128）`);
  for (const [k, v] of entries) {
    if (FORBIDDEN_OBJECT_KEYS.has(k) || !TOKEN_NAME_RE.test(k)) {
      errors.push(`${where} 含有非法色板键「${k}」`);
      continue;
    }
    if (!isValidIconColorValue(v, false) || v === "none") {
      errors.push(`${where}.${k} 必须是 #RRGGBB 或 currentColor`);
    }
  }
}

function validateSafeShapeStyle(shape: Record<string, unknown>, where: string, errors: string[]): void {
  if (shape.fill !== undefined && !isValidIconColorValue(shape.fill, true)) {
    errors.push(`${where}.fill 颜色不合法`);
  }
  if (shape.stroke !== undefined && !isValidIconColorValue(shape.stroke, true)) {
    errors.push(`${where}.stroke 颜色不合法`);
  }
  if (shape.strokeWidth !== undefined && (typeof shape.strokeWidth !== "number" || !Number.isFinite(shape.strokeWidth) || shape.strokeWidth < 0 || shape.strokeWidth > 4)) {
    errors.push(`${where}.strokeWidth 需在 0–4 之间`);
  }
  if (shape.strokeLinecap !== undefined && (typeof shape.strokeLinecap !== "string" || !LINECAPS.has(shape.strokeLinecap))) {
    errors.push(`${where}.strokeLinecap 不合法`);
  }
  if (shape.strokeLinejoin !== undefined && (typeof shape.strokeLinejoin !== "string" || !LINEJOINS.has(shape.strokeLinejoin))) {
    errors.push(`${where}.strokeLinejoin 不合法`);
  }
  if (shape.opacity !== undefined && (typeof shape.opacity !== "number" || !Number.isFinite(shape.opacity) || shape.opacity < 0 || shape.opacity > 1)) {
    errors.push(`${where}.opacity 需在 0–1 之间`);
  }
  if (shape.fillRule !== undefined && (typeof shape.fillRule !== "string" || !FILL_RULES.has(shape.fillRule))) {
    errors.push(`${where}.fillRule 不合法`);
  }
}

function validateSafeShape(raw: unknown, where: string, errors: string[]): void {
  if (!isObj(raw)) {
    errors.push(`${where} 必须是对象`);
    return;
  }
  const styleKeys = ["fill", "stroke", "strokeWidth", "strokeLinecap", "strokeLinejoin", "opacity", "fillRule"] as const;
  switch (raw.tag) {
    case "path":
      checkAllowedKeys(raw, ["tag", "d", ...styleKeys], where, errors);
      if (typeof raw.d !== "string" || !PATH_D_RE.test(raw.d)) errors.push(`${where}.d 含有非法路径指令`);
      break;
    case "rect":
      checkAllowedKeys(raw, ["tag", "x", "y", "width", "height", "rx", "ry", ...styleKeys], where, errors);
      if (!isFiniteCoord(raw.x) || !isFiniteCoord(raw.y) || !isFiniteCoord(raw.width) || !isFiniteCoord(raw.height) || raw.width < 0 || raw.height < 0) {
        errors.push(`${where} 矩形坐标无效`);
      }
      if (raw.rx !== undefined && (!isFiniteCoord(raw.rx) || raw.rx < 0)) errors.push(`${where}.rx 无效`);
      if (raw.ry !== undefined && (!isFiniteCoord(raw.ry) || raw.ry < 0)) errors.push(`${where}.ry 无效`);
      break;
    case "circle":
      checkAllowedKeys(raw, ["tag", "cx", "cy", "r", ...styleKeys], where, errors);
      if (!isFiniteCoord(raw.cx) || !isFiniteCoord(raw.cy) || !isFiniteCoord(raw.r) || raw.r <= 0) {
        errors.push(`${where} 圆形参数无效`);
      }
      break;
    case "polygon":
    case "polyline":
      checkAllowedKeys(raw, ["tag", "points", ...styleKeys], where, errors);
      if (typeof raw.points !== "string" || !POINTS_RE.test(raw.points)) errors.push(`${where}.points 坐标串不合法`);
      break;
    case "line":
      checkAllowedKeys(raw, ["tag", "x1", "y1", "x2", "y2", ...styleKeys], where, errors);
      if (!isFiniteCoord(raw.x1) || !isFiniteCoord(raw.y1) || !isFiniteCoord(raw.x2) || !isFiniteCoord(raw.y2)) {
        errors.push(`${where} 线段坐标无效`);
      }
      break;
    default:
      errors.push(`${where}.tag 仅支持 path / rect / circle / polygon / polyline / line`);
      return;
  }
  validateSafeShapeStyle(raw, where, errors);
}

function validateStringMap(raw: unknown, where: string, errors: string[]): void {
  if (raw === undefined) return;
  if (!isObj(raw)) {
    errors.push(`${where} 必须是对象`);
    return;
  }
  const entries = Object.entries(raw);
  if (entries.length > 512) errors.push(`${where} 条目过多（上限 512）`);
  for (const [k, v] of entries) {
    if (FORBIDDEN_OBJECT_KEYS.has(k) || !MAP_KEY_RE.test(k)) {
      errors.push(`${where} 含有非法匹配键「${k}」`);
    }
    if (typeof v !== "string" || FORBIDDEN_OBJECT_KEYS.has(v) || !ICON_KEY_RE.test(v)) {
      errors.push(`${where}[${k}] 引用的图标键无效`);
    }
  }
}

/** Strict runtime check of a File Icon Theme Pack v1 (`icon-theme.json`), 100% XSS-safe. */
export function validateFileIconThemePack(raw: unknown): ExtensionValidationResult<FileIconThemePackV1> {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["图标主题文件必须是 JSON 对象"] };
  if (raw.schemaVersion !== 1) errors.push("schemaVersion 必须为 1");
  checkAllowedKeys(
    raw,
    [
      "schemaVersion",
      "kind",
      "id",
      "name",
      "nameZh",
      "version",
      "author",
      "license",
      "description",
      "descriptionZh",
      "tags",
      "style",
      "folderStyle",
      "extends",
      "preview",
      "palette",
      "lightPalette",
      "defaultFile",
      "defaultFolder",
      "defaultFolderExpanded",
      "iconDefinitions",
      "fileNames",
      "fileExtensions",
      "folderNames",
      "folderNamesExpanded",
    ],
    "图标主题",
    errors,
  );
  validateCommonMeta(raw, errors);

  const hasExtends = raw.extends !== undefined;
  if (hasExtends) {
    if (typeof raw.extends !== "string" || !ID_RE.test(raw.extends)) {
      errors.push("extends 必须是有效的父主题 id");
    } else if (raw.extends === raw.id) {
      errors.push("extends 不能指向自身");
    }
  }

  validatePalette(raw.palette, "palette", true, errors);
  validatePalette(raw.lightPalette, "lightPalette", false, errors);

  if (raw.defaultFile !== undefined && (typeof raw.defaultFile !== "string" || !ICON_KEY_RE.test(raw.defaultFile))) {
    errors.push("defaultFile 图标键无效");
  }
  if (raw.defaultFolder !== undefined && (typeof raw.defaultFolder !== "string" || !ICON_KEY_RE.test(raw.defaultFolder))) {
    errors.push("defaultFolder 图标键无效");
  }
  if (
    raw.defaultFolderExpanded !== undefined &&
    (typeof raw.defaultFolderExpanded !== "string" || !ICON_KEY_RE.test(raw.defaultFolderExpanded))
  ) {
    errors.push("defaultFolderExpanded 图标键无效");
  }

  if (!hasExtends) {
    if (typeof raw.defaultFile !== "string") errors.push("独立图标主题缺少 defaultFile");
    if (typeof raw.defaultFolder !== "string") errors.push("独立图标主题缺少 defaultFolder");
    if (typeof raw.defaultFolderExpanded !== "string") errors.push("独立图标主题缺少 defaultFolderExpanded");
    if (!isObj(raw.iconDefinitions)) errors.push("独立图标主题缺少 iconDefinitions");
  }

  if (raw.iconDefinitions !== undefined) {
    if (!isObj(raw.iconDefinitions)) {
      errors.push("iconDefinitions 必须是对象");
    } else {
      const defs = Object.entries(raw.iconDefinitions);
      if (defs.length > 256) errors.push("iconDefinitions 数量过多（上限 256）");
      for (const [k, def] of defs) {
        if (FORBIDDEN_OBJECT_KEYS.has(k) || !ICON_KEY_RE.test(k)) {
          errors.push(`iconDefinitions 含有非法键「${k}」`);
          continue;
        }
        if (!isObj(def)) {
          errors.push(`iconDefinitions.${k} 必须是对象`);
          continue;
        }
        checkAllowedKeys(def, ["glyph", "color", "secondaryColor", "label", "folderBadge", "shapes"], `iconDefinitions.${k}`, errors);
        if (typeof def.glyph !== "string" || !GLYPH_KINDS.has(def.glyph as FileIconGlyphKind)) {
          errors.push(`iconDefinitions.${k}.glyph 不合法`);
        }
        if (!isValidIconColorValue(def.color, true)) {
          errors.push(`iconDefinitions.${k}.color 不合法`);
        }
        if (def.secondaryColor !== undefined && !isValidIconColorValue(def.secondaryColor, true)) {
          errors.push(`iconDefinitions.${k}.secondaryColor 不合法`);
        }
        if (def.label !== undefined && (typeof def.label !== "string" || !LABEL_RE.test(def.label))) {
          errors.push(`iconDefinitions.${k}.label 需为 1–4 位简短标识`);
        }
        if (def.folderBadge !== undefined && (typeof def.folderBadge !== "string" || !FOLDER_BADGES.has(def.folderBadge as FileIconFolderBadge))) {
          errors.push(`iconDefinitions.${k}.folderBadge 不合法`);
        }
        if (def.shapes !== undefined) {
          if (!Array.isArray(def.shapes) || def.shapes.length === 0 || def.shapes.length > 16) {
            errors.push(`iconDefinitions.${k}.shapes 需包含 1–16 个矢量图元`);
          } else {
            def.shapes.forEach((sh, idx) => validateSafeShape(sh, `iconDefinitions.${k}.shapes[${idx}]`, errors));
          }
        } else if (def.glyph === "custom") {
          errors.push(`iconDefinitions.${k} 使用 custom 时必须提供 shapes`);
        }
      }
      if (!hasExtends) {
        for (const reqKey of [raw.defaultFile, raw.defaultFolder, raw.defaultFolderExpanded]) {
          if (typeof reqKey === "string" && !Object.hasOwn(raw.iconDefinitions, reqKey)) {
            errors.push(`iconDefinitions 缺少默认图标定义「${reqKey}」`);
          }
        }
      }
    }
  }

  validateStringMap(raw.fileNames, "fileNames", errors);
  validateStringMap(raw.fileExtensions, "fileExtensions", errors);
  validateStringMap(raw.folderNames, "folderNames", errors);
  validateStringMap(raw.folderNamesExpanded, "folderNamesExpanded", errors);

  return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as FileIconThemePackV1 };
}

/** Strict runtime check of an `extensions.json#iconThemes[]` registry entry. */
export function validateFileIconThemeRegistryEntry(raw: unknown): ExtensionValidationResult<FileIconThemeRegistryEntryV1> {
  const errors: string[] = [];
  if (!isObj(raw)) return { ok: false, errors: ["图标主题目录条目必须是 JSON 对象"] };
  checkAllowedKeys(
    raw,
    [
      "id",
      "kind",
      "name",
      "nameZh",
      "version",
      "author",
      "license",
      "description",
      "descriptionZh",
      "tags",
      "featured",
      "style",
      "folderStyle",
      "preview",
      "path",
      "sha256",
    ],
    "iconTheme",
    errors,
  );
  validateCommonMeta(raw, errors);
  if (raw.featured !== undefined && typeof raw.featured !== "boolean") errors.push("featured 必须是布尔值");
  if (
    typeof raw.path !== "string" ||
    !/^[A-Za-z0-9._/-]{1,200}\.json$/.test(raw.path) ||
    raw.path.startsWith("/") ||
    raw.path.includes("..")
  ) {
    errors.push("path 必须是相对 JSON 路径");
  }
  if (typeof raw.sha256 !== "string" || !SHA_RE.test(raw.sha256)) {
    errors.push("sha256 必须是 64 位小写十六进制摘要");
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: raw as unknown as FileIconThemeRegistryEntryV1 };
}

function ownGet<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  if (!map || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

function toLowerRecord(rec: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!rec) return out;
  for (const [k, v] of Object.entries(rec)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    out[k.toLowerCase()] = v;
  }
  return out;
}

/** Merges a pack with its optional parent (`extends`, up to depth 4, cycle-safe). */
export function mergeFileIconThemePack(
  pack: FileIconThemePackV1,
  resolveParent: (id: string) => FileIconThemePackV1 | null,
  fallbackBase?: FileIconThemePackV1,
): MergedFileIconThemePack {
  const chain: FileIconThemePackV1[] = [];
  const visited = new Set<string>();
  let cur: FileIconThemePackV1 | null = pack;
  let unresolvedExtends = false;
  while (cur && !visited.has(cur.id) && chain.length < 4) {
    visited.add(cur.id);
    chain.unshift(cur);
    if (cur.extends) {
      const parent = resolveParent(cur.extends);
      if (!parent) unresolvedExtends = true;
      cur = parent;
    } else {
      cur = null;
    }
  }
  if (fallbackBase && !visited.has(fallbackBase.id) && (unresolvedExtends || !chain[0]?.defaultFile)) {
    chain.unshift(fallbackBase);
  }

  const palette: Record<string, string> = Object.create(null);
  const lightPalette: Record<string, string> = Object.create(null);
  const iconDefinitions: Record<string, FileIconDefinitionV1> = Object.create(null);
  const fileNames: Record<string, string> = Object.create(null);
  const fileExtensions: Record<string, string> = Object.create(null);
  const folderNames: Record<string, string> = Object.create(null);
  const folderNamesExpanded: Record<string, string> = Object.create(null);

  let defaultFile = "file";
  let defaultFolder = "folder";
  let defaultFolderExpanded = "folder-open";

  for (const layer of chain) {
    if (layer.palette) {
      for (const [k, v] of Object.entries(layer.palette)) {
        if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
        palette[k] = v;
        if (!layer.lightPalette || !Object.hasOwn(layer.lightPalette, k)) {
          delete lightPalette[k];
        }
      }
    }
    if (layer.lightPalette) {
      for (const [k, v] of Object.entries(layer.lightPalette)) {
        if (!FORBIDDEN_OBJECT_KEYS.has(k)) lightPalette[k] = v;
      }
    }
    if (layer.defaultFile) defaultFile = layer.defaultFile;
    if (layer.defaultFolder) defaultFolder = layer.defaultFolder;
    if (layer.defaultFolderExpanded) defaultFolderExpanded = layer.defaultFolderExpanded;
    if (layer.iconDefinitions) {
      for (const [k, v] of Object.entries(layer.iconDefinitions)) {
        if (!FORBIDDEN_OBJECT_KEYS.has(k)) iconDefinitions[k] = v;
      }
    }
    Object.assign(fileNames, toLowerRecord(layer.fileNames));
    Object.assign(fileExtensions, toLowerRecord(layer.fileExtensions));
    Object.assign(folderNames, toLowerRecord(layer.folderNames));
    Object.assign(folderNamesExpanded, toLowerRecord(layer.folderNamesExpanded));
  }

  return {
    id: pack.id,
    style: pack.style,
    folderStyle: pack.folderStyle,
    palette,
    lightPalette,
    defaultFile,
    defaultFolder,
    defaultFolderExpanded,
    iconDefinitions,
    fileNames,
    fileExtensions,
    folderNames,
    folderNamesExpanded,
  };
}

/** Resolves a hex, `currentColor`, `none`, or `$token` color value for light/dark mode. */
export function resolveIconColor(
  raw: string | undefined,
  theme: Pick<MergedFileIconThemePack, "palette" | "lightPalette">,
  mode: "light" | "dark",
): string {
  if (!raw) return "currentColor";
  if (!raw.startsWith("$")) return raw;
  const token = raw.slice(1);
  if (mode === "light") {
    return ownGet(theme.lightPalette, token) ?? ownGet(theme.palette, token) ?? "currentColor";
  }
  return ownGet(theme.palette, token) ?? ownGet(theme.lightPalette, token) ?? "currentColor";
}

function basenameOf(input: string): string {
  const clean = input.replace(/[\\/]+$/, "");
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

/**
 * Resolves a filename or directory name into a concrete icon specification using
 * VS Code precedence:
 * - Directories: `folderNamesExpanded` (when expanded) -> `folderNames` -> default folder
 * - Files: exact `fileNames` -> pattern prefixes (`.env.*`, `dockerfile.*`, `license.*`)
 *   -> longest compound `fileExtensions` (e.g. `.test.tsx`, `.d.ts`, `.tar.gz`)
 *   -> single `fileExtensions` -> default file
 */
export function resolveFileIconSpec(
  theme: MergedFileIconThemePack,
  opts: { name: string; isDir?: boolean; expanded?: boolean; mode?: "light" | "dark" },
): ResolvedFileIconSpec {
  const mode = opts.mode ?? "light";
  const isDir = Boolean(opts.isDir);
  const expanded = isDir && Boolean(opts.expanded);
  const base = basenameOf(opts.name).trim();
  const lower = base.toLowerCase();

  let iconKey: string | undefined;

  if (isDir) {
    if (expanded) {
      iconKey = ownGet(theme.folderNamesExpanded, lower) ?? ownGet(theme.folderNames, lower);
    } else {
      iconKey = ownGet(theme.folderNames, lower);
    }
    if (!iconKey) {
      iconKey = expanded ? theme.defaultFolderExpanded : theme.defaultFolder;
    }
  } else {
    iconKey = ownGet(theme.fileNames, lower);

    // Common VS Code prefix patterns when exact filename is not listed
    if (!iconKey) {
      if (lower.startsWith(".env.")) iconKey = ownGet(theme.fileNames, ".env");
      else if (lower.startsWith("dockerfile.")) iconKey = ownGet(theme.fileNames, "dockerfile");
      else if (lower.startsWith("docker-compose.") && (lower.endsWith(".yml") || lower.endsWith(".yaml"))) {
        iconKey = ownGet(theme.fileNames, "docker-compose.yml");
      } else if (lower.startsWith("license.") || lower.startsWith("licence.")) {
        iconKey = ownGet(theme.fileNames, "license");
      } else if (lower.startsWith("readme.")) {
        iconKey = ownGet(theme.fileNames, "readme.md");
      } else if (lower.startsWith(".eslintrc")) {
        iconKey = ownGet(theme.fileNames, ".eslintrc.json");
      } else if (lower.startsWith(".prettierrc")) {
        iconKey = ownGet(theme.fileNames, ".prettierrc");
      } else if (lower.startsWith("tsconfig.") && lower.endsWith(".json")) {
        iconKey = ownGet(theme.fileNames, "tsconfig.json");
      } else if (lower.startsWith("vite.config.")) {
        iconKey = ownGet(theme.fileNames, "vite.config.ts");
      } else if (lower.startsWith("next.config.")) {
        iconKey = ownGet(theme.fileNames, "next.config.js");
      }
    }

    // Compound & single extension lookup (longest compound first, e.g. `spec.tsx` before `tsx`)
    if (!iconKey && lower.includes(".")) {
      const stripped = lower.startsWith(".") ? lower.slice(1) : lower;
      let dotIdx = stripped.indexOf(".");
      while (dotIdx >= 0 && dotIdx < stripped.length - 1) {
        const ext = stripped.slice(dotIdx + 1);
        const hit = ownGet(theme.fileExtensions, ext);
        if (hit) {
          iconKey = hit;
          break;
        }
        dotIdx = stripped.indexOf(".", dotIdx + 1);
      }
    }

    if (!iconKey) iconKey = theme.defaultFile;
  }

  const fallbackKey = isDir ? (expanded ? theme.defaultFolderExpanded : theme.defaultFolder) : theme.defaultFile;
  const def =
    ownGet(theme.iconDefinitions, iconKey) ??
    ownGet(theme.iconDefinitions, fallbackKey) ?? {
      glyph: isDir ? (expanded ? "folder-open" : "folder") : "file",
      color: "currentColor",
    };

  const resolvedShapes = def.shapes?.map((sh) => ({
    ...sh,
    ...(sh.fill !== undefined ? { fill: resolveIconColor(sh.fill, theme, mode) } : {}),
    ...(sh.stroke !== undefined ? { stroke: resolveIconColor(sh.stroke, theme, mode) } : {}),
  }));

  return {
    iconKey,
    glyph: def.glyph,
    style: theme.style,
    folderStyle: theme.folderStyle,
    color: resolveIconColor(def.color, theme, mode),
    ...(def.secondaryColor !== undefined ? { secondaryColor: resolveIconColor(def.secondaryColor, theme, mode) } : {}),
    ...(def.label ? { label: def.label } : {}),
    ...(def.folderBadge ? { folderBadge: def.folderBadge } : {}),
    expanded,
    isDir,
    ...(resolvedShapes ? { shapes: resolvedShapes } : {}),
  };
}
