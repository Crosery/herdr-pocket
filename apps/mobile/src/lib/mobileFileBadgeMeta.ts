/**
 * Pure semantic file-type taxonomy, WCAG-AA Light/Dark badge resolver, mtime formatter,
 * and file-viewer metadata summary builder for Mobile (`apps/mobile`). Zero React/RN UI imports, zero emoji.
 */
import { formatMobileByteSize } from "./filePreview.ts";
import type { Palette } from "../theme/tokens";
import type { ComponentProps } from "react";
import type { MaterialCommunityIcons } from "@expo/vector-icons";

type PocketIcon = ComponentProps<typeof MaterialCommunityIcons>["name"];

export type MobileFileCategory =
  | "dir"
  | "link"
  | "code"
  | "doc"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "table"
  | "slides"
  | "archive"
  | "config"
  | "diff"
  | "other";

export interface MobileFileBadgeMeta {
  category: MobileFileCategory;
  icon: PocketIcon;
  fg: string;
  bg: string;
  extLabel: string;
  categoryLabel: string;
}

const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);
const TABLE_EXTS = new Set(["csv", "tsv", "psv", "xls", "xlsx", "ods"]);
const DOC_EXTS = new Set(["doc", "docx", "odt", "rtf", "txt", "log"]);
const MD_EXTS = new Set(["md", "markdown", "mdx"]);
const SLIDE_EXTS = new Set(["ppt", "pptx", "key", "odp"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "heic", "heif", "svg"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "m4v", "mkv", "avi", "ogv", "mpg", "mpeg"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "wma"]);
const CONFIG_EXTS = new Set(["yaml", "yml", "toml", "ini", "env", "conf", "cfg", "lock"]);
const DIFF_EXTS = new Set(["diff", "patch"]);
const CODE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "css", "scss", "less",
  "html", "htm", "xml", "json", "jsonc", "jsonl", "ndjson", "py", "rs", "go",
  "java", "kt", "swift", "c", "h", "cpp", "cc", "hpp", "cs", "rb", "php",
  "sh", "bash", "zsh", "sql",
]);

function extractCleanExt(name: string): string {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot >= base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function resolveCodeIcon(ext: string): PocketIcon {
  switch (ext) {
    case "ts": case "tsx": case "mts": case "cts": return "language-typescript";
    case "js": case "jsx": case "mjs": case "cjs": return "language-javascript";
    case "css": case "scss": case "less": return "language-css3";
    case "html": case "htm": case "xml": return "language-html5";
    case "json": case "jsonc": case "jsonl": case "ndjson": return "code-json";
    case "py": return "language-python";
    case "rs": return "language-rust";
    case "go": return "language-go";
    case "sh": case "bash": case "zsh": return "console";
    case "sql": return "database-outline";
    default: return "file-code-outline";
  }
}

/** Single source of truth for semantic file-type icons & WCAG-AA Light/Dark tinted badges (zero emoji). */
export function resolveMobileFileBadgeMeta(
  input: { name: string; kind?: "file" | "dir" | "link"; mime?: string; private?: boolean },
  p: Palette,
): MobileFileBadgeMeta {
  if (input.kind === "dir") {
    return {
      category: "dir",
      icon: "folder-outline",
      fg: input.private ? p.faint : p.accentText,
      bg: input.private ? p.surface3 : p.accentContainer,
      extLabel: "",
      categoryLabel: "文件夹",
    };
  }
  if (input.kind === "link") {
    return {
      category: "link",
      icon: "link-variant",
      fg: p.muted,
      bg: p.surface3,
      extLabel: "LINK",
      categoryLabel: "外部链接",
    };
  }

  const ext = extractCleanExt(input.name);
  const cleanMime = (input.mime || "").split(";")[0]!.trim().toLowerCase();
  const extLabel = ext ? ext.toUpperCase().slice(0, 6) : "";
  const dim = Boolean(input.private);
  const pick = (
    category: MobileFileCategory,
    icon: PocketIcon,
    fg: string,
    bg: string,
    categoryLabel: string,
  ): MobileFileBadgeMeta => ({
    category,
    icon,
    fg: dim ? p.faint : fg,
    bg: dim ? p.surface3 : bg,
    extLabel: extLabel || categoryLabel,
    categoryLabel,
  });

  if (cleanMime === "application/pdf" || ext === "pdf") return pick("pdf", "file-pdf-box", p.error, p.errorContainer, "PDF");
  if (cleanMime.startsWith("video/") || VIDEO_EXTS.has(ext)) return pick("video", "file-video-outline", p.dusk, p.duskContainer, "视频");
  if (cleanMime.startsWith("audio/") || AUDIO_EXTS.has(ext)) return pick("audio", "file-music-outline", p.accentText, p.accentContainer, "音频");
  if (cleanMime.startsWith("image/") || IMAGE_EXTS.has(ext)) return pick("image", "file-image-outline", p.dusk, p.duskContainer, "图片");
  if (TABLE_EXTS.has(ext) || cleanMime.includes("spreadsheet") || cleanMime === "text/csv") return pick("table", "file-excel-outline", p.mint, p.mintContainer, "表格");
  if (SLIDE_EXTS.has(ext) || cleanMime.includes("presentation")) return pick("slides", "file-powerpoint-outline", p.warn, p.warnContainer, "演示");
  if (ARCHIVE_EXTS.has(ext) || cleanMime.includes("zip") || cleanMime.includes("compressed")) return pick("archive", "folder-zip-outline", p.warn, p.warnContainer, "压缩包");
  if (MD_EXTS.has(ext)) return pick("doc", "language-markdown-outline", p.sky, p.skyContainer, "文档");
  if (DOC_EXTS.has(ext)) {
    const docIcon: PocketIcon = ext === "doc" || ext === "docx" || ext === "odt" ? "file-word-outline" : "file-document-outline";
    return pick("doc", docIcon, p.sky, p.skyContainer, "文档");
  }
  if (DIFF_EXTS.has(ext)) return pick("diff", "file-compare", p.dusk, p.duskContainer, "差异");
  if (CODE_EXTS.has(ext) || cleanMime.includes("json") || cleanMime.includes("javascript") || cleanMime.includes("typescript")) {
    const isWarmCode = ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs" || ext === "json" || ext === "jsonc" || ext === "rs" || ext === "html" || ext === "htm";
    return pick("code", resolveCodeIcon(ext), isWarmCode ? p.warn : p.sky, isWarmCode ? p.warnContainer : p.skyContainer, "代码");
  }
  if (CONFIG_EXTS.has(ext)) return pick("config", "cog-outline", p.muted, p.surface3, "参数");
  if (cleanMime.startsWith("text/")) return pick("doc", "file-document-outline", p.sky, p.skyContainer, "文本");
  return pick("other", "file-outline", p.muted, p.surface3, "文件");
}

/** Formats epoch ms into a concise, scannable modification timestamp for mobile file rows. */
export function formatMobileFileMtime(mtimeMs?: number, nowMs: number = Date.now()): string {
  if (mtimeMs == null || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return "";
  const diffMs = nowMs - mtimeMs;
  if (diffMs >= 0 && diffMs < 60_000) return "刚刚";
  if (diffMs >= 0 && diffMs < 3_600_000) return `${Math.max(1, Math.floor(diffMs / 60_000))} 分钟前`;
  const d = new Date(mtimeMs);
  const now = new Date(nowMs);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `今天 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  if (d.getFullYear() === now.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Builds a crisp 1-line viewer metadata summary (`EXT · size · lines/dims · route`). */
export function buildMobileViewerMetaSummary(input: {
  ext?: string;
  lang?: string;
  isImage?: boolean;
  imgNatural?: { w: number; h: number } | null;
  linesCount?: number;
  isBinary?: boolean;
  isPdf?: boolean;
  pdfPageCount?: number | null;
  sizeBytes?: number;
  routeBadge?: string | null;
}): string {
  const parts: Array<string | null> = [
    input.isImage && input.imgNatural
      ? `${Math.round(input.imgNatural.w)} × ${Math.round(input.imgNatural.h)}`
      : (input.ext || input.lang || "").toUpperCase() || null,
    formatMobileByteSize(input.sizeBytes) || null,
    !input.isBinary && !input.isImage && input.linesCount && input.linesCount > 0
      ? `${input.linesCount} 行`
      : input.isPdf && input.pdfPageCount && input.pdfPageCount > 0
        ? `${input.pdfPageCount} 页`
        : null,
    input.routeBadge || null,
  ];
  return parts.filter(Boolean).join(" · ");
}
