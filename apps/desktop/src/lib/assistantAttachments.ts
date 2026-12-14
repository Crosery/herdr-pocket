import type { WorkspaceDragItem } from "./fileDrag";

export type AssistantAttachmentKind = "image" | "text-file" | "file" | "dir" | "snippet";

export interface AssistantAttachment {
  id: string;
  kind: AssistantAttachmentKind;
  name: string;
  size?: number;
  mime?: string;
  /** Local filesystem path (from Tauri OS drag-drop or workspace sidebar drag). */
  path?: string;
  /** Optional relative path within a workspace. */
  relPath?: string;
  /** Bounded inline text excerpt for readable text/code files or dropped text snippets. */
  excerpt?: string;
  /** True when the text file exceeded the inline preview limit and was cleanly truncated. */
  truncated?: boolean;
  /** Browser object URL for image thumbnail previews (revoked on removal/clear). */
  previewUrl?: string;
}

export const ASSISTANT_MAX_ATTACHMENTS = 8;
export const ASSISTANT_TEXT_PREVIEW_MAX_BYTES = 16_384;
export const ASSISTANT_SNIPPET_MAX_CHARS = 4_000;
const ASSISTANT_TEXT_EXT_RE =
  /\.(?:txt|md|markdown|json|jsonc|ya?ml|toml|ini|env|conf|cfg|log|csv|tsv|xml|html?|css|scss|less|svg|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|rs|go|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|ps1|sql|graphql|gql|dockerfile|makefile|gradle|properties|vue|svelte|astro|lua|r|dart|ex|exs|erl|clj|scala|zig|nim|prisma|proto)$/i;
const ASSISTANT_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif|ico|heic|heif)$/i;

function makeAttachmentId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function isReadableTextFile(name: string, mime?: string): boolean {
  if (mime) {
    if (mime.startsWith("text/")) return true;
    if (/^application\/(?:json|xml|javascript|typescript|x-yaml|yaml|toml|sql|x-sh)/i.test(mime)) return true;
  }
  return ASSISTANT_TEXT_EXT_RE.test(name);
}

export function isImageFile(name: string, mime?: string): boolean {
  if (mime && mime.startsWith("image/")) return true;
  return ASSISTANT_IMAGE_EXT_RE.test(name);
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function createAttachmentFromBrowserFile(file: File): Promise<AssistantAttachment> {
  const name = file.name || "未命名文件";
  const mime = file.type || undefined;
  const size = typeof file.size === "number" ? file.size : undefined;

  if (isImageFile(name, mime)) {
    const previewUrl =
      typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(file)
        : undefined;
    return {
      id: makeAttachmentId("img"),
      kind: "image",
      name,
      size,
      mime,
      previewUrl,
    };
  }

  if (isReadableTextFile(name, mime)) {
    try {
      const slice = file.slice(0, ASSISTANT_TEXT_PREVIEW_MAX_BYTES);
      const rawText = await slice.text();
      const truncated = file.size > ASSISTANT_TEXT_PREVIEW_MAX_BYTES;
      return {
        id: makeAttachmentId("txt"),
        kind: "text-file",
        name,
        size,
        mime,
        excerpt: rawText,
        truncated,
      };
    } catch {
      // Fall through to plain file metadata if reading fails.
    }
  }

  return {
    id: makeAttachmentId("file"),
    kind: "file",
    name,
    size,
    mime,
  };
}

export function createAttachmentFromWorkspaceDrag(item: WorkspaceDragItem): AssistantAttachment {
  const path = item.absPath || item.relPath;
  const isImg = item.kind === "file" && isImageFile(item.name);
  return {
    id: makeAttachmentId("ws"),
    kind: item.kind === "dir" ? "dir" : isImg ? "image" : "file",
    name: item.name,
    path,
    relPath: item.relPath,
  };
}

export function createAttachmentFromOsPath(rawPath: string, isDir = false): AssistantAttachment {
  const clean = rawPath.trim();
  const normalized = clean.replace(/[\\/]+$/, "");
  const name = normalized.split(/[\\/]/).pop() || clean;
  return {
    id: makeAttachmentId("os"),
    kind: isDir ? "dir" : isImageFile(name) ? "image" : "file",
    name,
    path: clean,
  };
}

export function createAttachmentFromDroppedText(rawText: string): AssistantAttachment | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const isUrl = /^https?:\/\/\S+$/i.test(trimmed);
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  const name = isUrl
    ? firstLine.replace(/^https?:\/\//i, "").slice(0, 42)
    : firstLine.slice(0, 32) || "文本片段";
  return {
    id: makeAttachmentId("snip"),
    kind: "snippet",
    name,
    excerpt: trimmed.slice(0, ASSISTANT_SNIPPET_MAX_CHARS),
    truncated: trimmed.length > ASSISTANT_SNIPPET_MAX_CHARS,
  };
}

export function revokeAttachmentPreviews(items: readonly AssistantAttachment[]): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const item of items) {
    if (item.previewUrl) {
      try {
        URL.revokeObjectURL(item.previewUrl);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Returns true when an attachment only carries local preview/filename metadata without readable
 * text content or a local OS path (e.g., an image or binary file dropped in browser/cloud text mode).
 */
export function isReferenceOnlyAttachment(att: AssistantAttachment): boolean {
  return att.excerpt === undefined && !att.path;
}

/**
 * Formats user text + attached files/folders/snippets cleanly for Xiaoyang (both Model & Agent drivers)
 * so dropped content is directly readable without noisy boilerplate, and honestly marks pathless
 * binary/image files as reference-only when the text channel cannot transmit raw pixels/bytes.
 */
export function buildAssistantMessageWithAttachments(
  userText: string,
  attachments: readonly AssistantAttachment[],
): string {
  const clean = userText.trim();
  if (attachments.length === 0) return clean;

  const blocks: string[] = [];
  if (clean) blocks.push(clean);

  const refs: string[] = [];
  for (const att of attachments) {
    const sizeLabel = formatAttachmentSize(att.size);
    const meta = [
      att.kind === "dir" ? "文件夹" : att.kind === "image" ? "图片" : att.kind === "snippet" ? "片段" : "文件",
      sizeLabel,
    ]
      .filter(Boolean)
      .join(" · ");

    if (att.excerpt !== undefined) {
      const header = att.path
        ? `[${att.name} (${meta}) · ${att.path}]`
        : `[${att.name} (${meta})]`;
      const suffix = att.truncated ? "\n…（内容较长，已截断前 16 KB）" : "";
      blocks.push(`${header}\n\`\`\`\n${att.excerpt}${suffix}\n\`\`\``);
    } else if (att.path) {
      refs.push(`- ${att.name}（${meta}）：\`${att.path}\``);
    } else if (att.kind === "image") {
      refs.push(`- ${att.name}（${meta} · 仅本地预览/文件名参考，当前文本通道未上传图片像素）`);
    } else {
      refs.push(`- ${att.name}（${meta} · 仅文件名参考，当前文本通道未上传二进制内容）`);
    }
  }

  if (refs.length > 0) {
    blocks.push(`附带内容：\n${refs.join("\n")}`);
  }

  return blocks.join("\n\n");
}
