import { mapMarkdownCodeBlocks, parseClickableFileTarget, type ParsedFileTarget } from "./fileLinks.ts";
import { bytesToBase64, inferMobilePreviewMime } from "./filePreview.ts";
import { markdownImageKind } from "./markdownImages.ts";
import { isPseudoMediaPath } from "./videoAttachments.ts";

const RASTER_PATH = /\.(?:png|gif|jpe?g|webp|bmp|avif)$/i;
const ABSOLUTE = /^(?:\/|~\/|[a-z]:\/)/i;

/** Resolve in the document directory, with one decode performed only by parseClickableFileTarget. */
export function resolveDocumentLink(src: string, directory = ""): ParsedFileTarget | null {
  // File:line is a link target, never a passive image source.
  if (markdownImageKind(src) !== "local" && !/^[\w.-]+\.\w+:\d+(?:-\d+)?(?::\d+)?$/.test(src)) return null;
  const target = parseClickableFileTarget(src.split("?", 1)[0]!);
  if (!target) return null;
  const raw = target.path.replace(/\\/g, "/");
  const path = ABSOLUTE.test(raw) || !directory ? raw : `${directory.replace(/\\/g, "/").replace(/\/+$/, "")}/${raw}`;
  const prefix = path.match(ABSOLUTE)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of path.slice(prefix.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  const displayName = parts.pop();
  if (!displayName) return null;
  const dirPath = prefix + parts.join("/");
  return { ...target, displayName, dirPath, path: prefix + [...parts, displayName].join("/"), isAbsolute: Boolean(prefix) };
}

/** Passive document reads are workspace-relative. Explicit chat attachment opens still use the host's file policy. */
export function embeddedImageTarget(src: string, directory: string, cwd?: string | null): ParsedFileTarget | null {
  if (markdownImageKind(src) !== "local" || /^file:/i.test(src)) return null;
  const ref = parseClickableFileTarget(src.split("?", 1)[0]!);
  if (!ref || ABSOLUTE.test(ref.path.replace(/\\/g, "/"))) return null;
  let base = directory.replace(/\\/g, "/");
  if (ABSOLUTE.test(base)) {
    const root = cwd?.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!root || (base !== root && !base.startsWith(`${root}/`))) return null;
    base = base.slice(root.length).replace(/^\/+/, "");
  }
  const target = resolveDocumentLink(src, base);
  if (!target || target.isAbsolute || !RASTER_PATH.test(target.path) || isPseudoMediaPath(target.path)) return null;
  return target.path.split("/").some((p) => p.toLowerCase() === ".git") ? null : target;
}

export function imageReadKey(device: string, agent: string, path: string) {
  return JSON.stringify([device, agent, path]);
}

export function chooseImageUri(current: string, loaded: string | null, path: string,
  slice: { base64?: string; mime?: string; truncated: boolean; size: number } | null,
  bytes: Uint8Array | null, direct: string | null): string | null {
  if (!slice || current !== loaded) return null;
  const mime = inferMobilePreviewMime(path, slice.mime);
  if (slice.base64 && !slice.truncated) return `data:${mime};base64,${slice.base64}`;
  if (bytes?.length && bytes.length === slice.size) return `data:${mime};base64,${bytesToBase64(bytes)}`;
  return direct && /^https?:\/\//i.test(direct) ? direct : null;
}

/** Fallback thumbnails are for bare paths, including a single path quoted in backticks. */
export function thumbnailProse(text: string): string {
  return mapMarkdownCodeBlocks(text, (chunk) => chunk
    .replace(/<(?:img|source)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, " ")
    .replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*/gm, " ")
    .replace(/!\[(?:[^\[\]\n\\]|\\.|\[[^\]\n]*\])*\]\s*\((?:[^()\n]|\([^()\n]*\))*\)/g, " "), () => "\n");
}

export function isDocumentIllustration(target: ParsedFileTarget): boolean {
  return RASTER_PATH.test(target.path) && !isPseudoMediaPath(target.path);
}
