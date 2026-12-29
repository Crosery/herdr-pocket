/**
 * Refined H5 / HarmonyOS + Desktop sent file attachment chip with semantic file-type icon,
 * uppercase extension badge, middle-safe truncation, and 1-tap FileViewer opening (zero emoji).
 */
import { ChevronRight } from "lucide-react";
import { FileTypeIcon } from "../components/FileTypeIcon";

export type WebAttachmentCategory =
  | "pdf"
  | "image"
  | "video"
  | "audio"
  | "table"
  | "slides"
  | "doc"
  | "archive"
  | "code"
  | "other";

export interface WebAttachmentMeta {
  name: string;
  extLabel: string;
  category: WebAttachmentCategory;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg", "heic", "heif"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "m4v", "mkv", "avi", "ogv", "mpg", "mpeg"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "wma"]);
const TABLE_EXTS = new Set(["csv", "tsv", "psv", "xls", "xlsx", "ods"]);
const SLIDE_EXTS = new Set(["ppt", "pptx", "key", "odp"]);
const DOC_EXTS = new Set(["md", "markdown", "mdx", "doc", "docx", "odt", "rtf", "txt", "log"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);
const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java", "kt", "swift",
  "c", "h", "cpp", "cc", "hpp", "cs", "rb", "php", "sh", "bash", "zsh", "sql",
  "json", "jsonc", "jsonl", "yaml", "yml", "toml", "xml", "html", "htm", "css", "scss", "less",
]);

/** Resolves a clean display basename, uppercase extension pill, and semantic category for H5/Desktop attachment chips. */
export function resolveWebAttachmentMeta(rawLabel: string): WebAttachmentMeta {
  const clean = rawLabel.trim().replace(/\\/g, "/");
  const name = clean.split("/").filter(Boolean).pop() || clean || "文件";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
  const extLabel = ext ? ext.toUpperCase().slice(0, 6) : "";

  if (ext === "pdf") return { name, extLabel, category: "pdf" };
  if (IMAGE_EXTS.has(ext)) return { name, extLabel, category: "image" };
  if (VIDEO_EXTS.has(ext)) return { name, extLabel, category: "video" };
  if (AUDIO_EXTS.has(ext)) return { name, extLabel, category: "audio" };
  if (TABLE_EXTS.has(ext)) return { name, extLabel, category: "table" };
  if (SLIDE_EXTS.has(ext)) return { name, extLabel, category: "slides" };
  if (ARCHIVE_EXTS.has(ext)) return { name, extLabel, category: "archive" };
  if (DOC_EXTS.has(ext)) return { name, extLabel, category: "doc" };
  if (CODE_EXTS.has(ext)) return { name, extLabel, category: "code" };
  return { name, extLabel, category: "other" };
}

export function MobileAttachmentChipWeb({
  label,
  target,
  onOpenFile,
}: {
  label: string;
  target?: string | null;
  onOpenFile?: (target: string) => void;
}) {
  const meta = resolveWebAttachmentMeta(label);
  const canOpen = Boolean(target && onOpenFile);

  if (canOpen) {
    return (
      <button
        type="button"
        className={`chat-attach-note chat-att-chip cat-${meta.category}`}
        data-testid="chat-att-chip"
        data-category={meta.category}
        title={`在标签页打开 ${target}`}
        onClick={() => onOpenFile?.(target!)}
      >
        <span className="chat-att-ico" aria-hidden="true">
          <FileTypeIcon name={meta.name} size={14} />
        </span>
        <span className="chat-att-name truncate">{meta.name}</span>
        {meta.extLabel ? <span className="chat-att-ext mono">{meta.extLabel}</span> : null}
        <ChevronRight size={12} className="chat-att-chev" aria-hidden="true" />
      </button>
    );
  }

  return (
    <span
      className={`chat-attach-note chat-att-chip is-static cat-${meta.category}`}
      data-testid="chat-att-chip"
      data-category={meta.category}
      title={label}
    >
      <span className="chat-att-ico" aria-hidden="true">
        <FileTypeIcon name={meta.name} size={14} />
      </span>
      <span className="chat-att-name truncate">{meta.name}</span>
      {meta.extLabel ? <span className="chat-att-ext mono">{meta.extLabel}</span> : null}
    </span>
  );
}
