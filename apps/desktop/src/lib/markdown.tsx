import {
  Fragment,
  createElement,
  memo,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { AlertCircle, Check, Info, Sparkles } from "lucide-react";
import { Marked, Tokenizer, type TokenizerObject } from "marked";
import { parseTerminalChoices, type TerminalChoiceOption } from "@herdr-pocket/protocol";
import { IN_APP_LINK_TITLE_HINT, openChatOrDocUrl, useRemoteLinkSource } from "./inAppLinkRouter";
import { findRemoteAddresses, type RemoteLinkSource } from "./remoteLinkRouter";
import { useActiveColorScheme } from "./colorScheme";
import { MermaidDiagramBlock } from "../components/MermaidDiagramBlock";
import { isMarkdownFenceClosed, isMermaidFenceLanguage } from "./mermaidRenderer";
import {
  isSafeImageUrl,
  isSafeLinkUrl,
  parseSafeHtml,
  resolveRelativeRepoPath,
  slugifyHeading,
  type HtmlAstNode,
  type HtmlElementNode,
} from "./markdownHtmlAst";
import { hasFileJumpModifier, looksLikeClickableFilePath } from "./openFileTarget";
import {
  CodeLink, StandardCodeFence, literalWebAddress, renderPlainText, renderFileChip, decodeURIComponentSafe,
  RemoteMarkdownLink, remoteMarkdownAddress, prepareRemoteMarkup, renderRemoteInlineCode,
} from "./MarkdownCode";
import { createMarkdownBlocks, matchFenceOpen, isFenceClose, type FenceMarker, type HeadingIds } from "./markdownStreamingBlocks";
import { renderMarkdownSlots } from "./MarkdownStreamSlots";
import { closeStreamingMarkdown } from "./streamingMarkdownHelper";

export { hasFileJumpModifier, resolveRelativeRepoPath };

export type ChoiceOption = TerminalChoiceOption;

export function parseChoices(lines: string[], lookback = 36): ChoiceOption[] {
  return parseTerminalChoices(lines, lookback);
}

export interface RichMarkdownProps {
  text: string;
  onOpenFile?: (target: string) => void;
  /** Synchronous resolver for relative asset paths (e.g. `docs/readme/logo.png`). */
  resolveAssetUrl?: (rawSrc: string) => string | null;
  /** Async fallback loader for relative images (e.g. remote host `files.read` -> data/blob URL). */
  loadRelativeAsset?: (rawSrc: string) => Promise<string | null>;
  /** Repo-relative path of the current Markdown file (for resolving relative links & assets). */
  basePath?: string;
  /** Visual mode: `"chat"` (default) vs `"document"` (GitHub README file preview). */
  variant?: "chat" | "document";
  /** True while the enclosing message is actively streaming tokens. */
  streaming?: boolean;
  /** Balance incomplete live inline syntax only in the active block. */
  settleTail?: boolean;
}

function CodeFence({
  lang,
  code,
  streaming = false,
}: {
  lang: string;
  code: string;
  closed?: boolean;
  streaming?: boolean;
}) {
  const source = useRemoteLinkSource();
  if (isMermaidFenceLanguage(lang) && !(source && findRemoteAddresses(code).length)) {
    // Only honor live streaming double-buffering when the enclosing message is actually streaming;
    // a finalized message (`streaming === false`) with a truncated unclosed fence must degrade cleanly.
    return <MermaidDiagramBlock code={code} streaming={Boolean(streaming)} />;
  }
  return <StandardCodeFence lang={lang} code={code} active={streaming} />;
}

function isRelativeAssetSrc(rawSrc: string): boolean {
  const s = rawSrc.trim();
  if (!s) return false;
  return !/^(?:https?:|data:|blob:|pocket-local:|file:|\/\/)/i.test(s);
}

function MarkdownImage({
  rawSrc,
  alt,
  title,
  width,
  height,
  align,
  inline,
  insideAnchor,
  basePath,
  resolveAssetUrl,
  loadRelativeAsset,
}: {
  rawSrc: string;
  alt: string;
  title?: string;
  width?: string;
  height?: string;
  align?: string;
  inline: boolean;
  insideAnchor: boolean;
  basePath?: string;
  resolveAssetUrl?: (rawSrc: string) => string | null;
  loadRelativeAsset?: (rawSrc: string) => Promise<string | null>;
}) {
  const source = useRemoteLinkSource();
  const remote = source && remoteMarkdownAddress(rawSrc);
  const normalizedTarget = useMemo(
    () => remote ?? (isRelativeAssetSrc(rawSrc) ? resolveRelativeRepoPath(rawSrc, basePath) : rawSrc.trim()),
    [basePath, rawSrc, remote],
  );

  const syncResolved = useMemo(() => {
    if (!normalizedTarget || !isSafeImageUrl(normalizedTarget)) return null;
    if (!isRelativeAssetSrc(normalizedTarget)) return normalizedTarget;
    if (resolveAssetUrl) {
      const candidate = resolveAssetUrl(normalizedTarget);
      if (candidate && isSafeImageUrl(candidate)) return candidate;
    }
    return null;
  }, [normalizedTarget, resolveAssetUrl]);

  const [asyncUrl, setAsyncUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (syncResolved || !loadRelativeAsset || !isRelativeAssetSrc(normalizedTarget)) {
      setAsyncUrl(null);
      return;
    }
    let alive = true;
    void loadRelativeAsset(normalizedTarget)
      .then((url) => {
        if (!alive) return;
        setAsyncUrl(url && isSafeImageUrl(url) ? url : null);
      })
      .catch(() => {
        if (alive) setAsyncUrl(null);
      });
    return () => {
      alive = false;
    };
  }, [loadRelativeAsset, normalizedTarget, syncResolved]);

  const finalSrc = syncResolved ?? asyncUrl ?? (isRelativeAssetSrc(normalizedTarget) ? null : normalizedTarget);
  const style: CSSProperties = {};
  if (width) style.width = width;
  if (height) style.height = height;
  if (align === "left" || align === "right") {
    style.float = align;
  } else if (align === "middle" || align === "top" || align === "bottom") {
    style.verticalAlign = align;
  }

  // Network images (including resolver output) must not issue even a lazy
  // request on the viewer. Inline bytes and previously loaded files are OK.
  if (source) {
    const target = remote ?? (finalSrc && remoteMarkdownAddress(finalSrc));
    const label = alt || "查看图片";
    if (target && !insideAnchor) return (
      <RemoteMarkdownLink source={source} target={target}>{label}</RemoteMarkdownLink>
    );
    const loadedFile = isRelativeAssetSrc(rawSrc) && /^(?:blob:|pocket-local:)/i.test(finalSrc ?? "");
    if (!finalSrc || failed || !isSafeImageUrl(finalSrc) || (!loadedFile && !/^data:image\//i.test(finalSrc))) {
      if (!insideAnchor && isRelativeAssetSrc(rawSrc) && looksLikeClickableFilePath(normalizedTarget)) {
        return <RemoteMarkdownLink source={source} target={normalizedTarget} file className="md-file-link">{label}</RemoteMarkdownLink>;
      }
      return <span className="md-img-fallback" role="img" aria-label={label}>{label}</span>;
    }
  }
  if (!finalSrc || failed) {
    return <span className="md-img-fallback" title={title || rawSrc} role="img" aria-label={alt || rawSrc}>{alt || rawSrc}</span>;
  }

  return (
    <img
      src={finalSrc}
      alt={alt}
      title={source ? undefined : title}
      loading="lazy"
      decoding="async"
      className={inline ? "md-img md-img-inline" : "md-img md-img-block"}
      style={Object.keys(style).length > 0 ? style : undefined}
      onError={() => setFailed(true)}
    />
  );
}

function MarkdownPicture({
  node,
  inline,
  insideAnchor,
  basePath,
  resolveAssetUrl,
  loadRelativeAsset,
}: {
  node: HtmlElementNode;
  inline: boolean;
  insideAnchor: boolean;
  basePath?: string;
  resolveAssetUrl?: (rawSrc: string) => string | null;
  loadRelativeAsset?: (rawSrc: string) => Promise<string | null>;
}) {
  const source = useRemoteLinkSource();
  const scheme = useActiveColorScheme();
  const sources: HtmlElementNode[] = [];
  let fallbackImg: HtmlElementNode | null = null;

  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.tag === "source" && child.attrs.srcset) sources.push(child);
    else if (child.tag === "img") fallbackImg = child;
  }

  // Pick `<source>` matching the active desktop theme (`data-theme` or OS color scheme)
  let preferredSrc = fallbackImg?.attrs.src ?? "";
  for (const srcNode of sources) {
    const media = srcNode.attrs.media?.toLowerCase() ?? "";
    if (!media) {
      preferredSrc = srcNode.attrs.srcset!;
      break;
    }
    if (media.includes(`prefers-color-scheme: ${scheme}`)) {
      preferredSrc = srcNode.attrs.srcset!;
      break;
    }
  }

  const resolveForSource = (raw: string): string | null => {
    const norm = isRelativeAssetSrc(raw) ? resolveRelativeRepoPath(raw, basePath) : raw.trim();
    if (!norm || !isSafeImageUrl(norm)) return null;
    if (!isRelativeAssetSrc(norm)) return norm;
    if (resolveAssetUrl) {
      const resolved = resolveAssetUrl(norm);
      if (resolved && isSafeImageUrl(resolved)) return resolved;
    }
    return null;
  };

  if (!preferredSrc && !fallbackImg) return null;

  const image = (
    <MarkdownImage
      rawSrc={preferredSrc}
      alt={fallbackImg?.attrs.alt ?? ""}
      title={fallbackImg?.attrs.title}
      width={fallbackImg?.attrs.width}
      height={fallbackImg?.attrs.height}
      align={fallbackImg?.attrs.align}
      inline={inline}
      insideAnchor={insideAnchor}
      basePath={basePath}
      resolveAssetUrl={resolveAssetUrl}
      loadRelativeAsset={loadRelativeAsset}
    />
  );
  if (source) return image;
  return (
    <picture className="md-picture">
      {sources.map((srcNode, idx) => {
        const resolved = resolveForSource(srcNode.attrs.srcset ?? "");
        if (!resolved) return null;
        return (
          <source
            key={idx}
            media={srcNode.attrs.media}
            srcSet={resolved}
          />
        );
      })}
      {image}
    </picture>
  );
}

const TRUNCATED_MARKER_RE = /^\s*<truncated\s+(\d+)\s+bytes>\s*$/i;
/**
 * Rejoins hard terminal line-wraps inside Markdown `[label](url\nmore)` links outside fenced
 * code blocks and strips leaked TUI footer hints so links like `file:///.../antigravity-\ncli/...`
 * always parse as a single clickable link.
 */
export function normalizeMarkdownText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let activeFence: FenceMarker | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (activeFence) {
      if (isFenceClose(line, activeFence)) {
        activeFence = null;
      }
      out.push(line);
      i += 1;
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      activeFence = opened;
      out.push(line);
      i += 1;
      continue;
    }
    // Strip leaked Antigravity swarm footer line from chat bubbles.
    if (/^\s*Run\s+\/swarm\s+board\b.*(?:live\s+board|worker\s+status|swarm\s+board)\.?\s*$/i.test(line)) {
      i += 1;
      continue;
    }
    // Rejoin hard line-wraps inside `[label](target\ncontinued)` or bare `file:///...\n...`
    let merged = line;
    let joined = 0;
    while (joined < 4 && i + 1 < lines.length) {
      const next = lines[i + 1]!;
      if (matchFenceOpen(next) || !next.trim() || TRUNCATED_MARKER_RE.test(next)) break;
      const openLinkUrl = /\[[^\]\n]+\]\([^)\n]*$/.test(merged);
      const openLinkLabel = /\[[^\]\n]*$/.test(merged) && /^[^[\n]*\]\([^)\n]+/.test(next.trim());
      if (openLinkUrl) {
        merged = `${merged.replace(/[ \t]+$/, "")}${next.trimStart()}`;
        i += 1;
        joined += 1;
        continue;
      }
      if (openLinkLabel) {
        const nextTrim = next.trimStart();
        const sep = /^[._/-]/.test(nextTrim) ? "" : " ";
        merged = `${merged.replace(/[ \t]+$/, "")}${sep}${nextTrim}`;
        i += 1;
        joined += 1;
        continue;
      }
      const mergedTrimEnd = merged.replace(/[ \t]+$/, "");
      const bareFileMatch = /file:\/\/[^\s<>"'`)\]]+$/.exec(mergedTrimEnd);
      const nextTrimStart = next.trimStart();
      const isBareFileWrap =
        Boolean(bareFileMatch) &&
        !/^(?:[-*+•◦▪‣]\s|#|\d+\.\s|>|\|)/.test(nextTrimStart) &&
        !/^(?:https?|file):\/\//i.test(nextTrimStart) &&
        (/[/_-]$/.test(bareFileMatch![0]!) ||
          /%[0-9A-Fa-f]?$/.test(bareFileMatch![0]!) ||
          (!/\.[A-Za-z0-9_-]{1,12}(?:[#?:][^\s]*)?$/.test(bareFileMatch![0]!) &&
            /^[A-Za-z0-9_.%/~:@+-]+(?:\/|\.[A-Za-z0-9_-]{1,12})/.test(nextTrimStart)));
      if (isBareFileWrap) {
        merged = `${mergedTrimEnd}${nextTrimStart}`;
        i += 1;
        joined += 1;
        continue;
      }
      break;
    }
    out.push(merged);
    i += 1;
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// CJK flanking emphasis helper (mirrors mobile `fixCjkEmphasis`)
// ---------------------------------------------------------------------------

const HAIR = "\u200a";
const PUNCT_RE = /[\p{P}\p{S}]/u;
const SPACE_RE = /\s/u;

function isPunct(ch: string | undefined): boolean {
  return Boolean(ch && PUNCT_RE.test(ch));
}

function isSpace(ch: string | undefined): boolean {
  return !ch || SPACE_RE.test(ch);
}

function fixEmphasisRuns(seg: string, marker: "**" | "*"): string {
  const spots: number[] = [];
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] !== "*") continue;
    let j = i;
    while (seg[j] === "*") j++;
    if (j - i === marker.length) {
      const prev = seg[i - 1];
      const next = seg[j];
      if (!(isSpace(prev) && isSpace(next))) spots.push(i);
    }
    i = j - 1;
  }
  if (spots.length < 2) return seg;
  const len = marker.length;
  let out = "";
  let last = 0;
  for (let k = 0; k + 1 < spots.length; k += 2) {
    const o = spots[k]!;
    const c = spots[k + 1]!;
    out += seg.slice(last, o);
    const oPrev = seg[o - 1];
    const oNext = seg[o + len];
    out += isPunct(oNext) && !isSpace(oPrev) && !isPunct(oPrev) ? HAIR + marker : marker;
    out += seg.slice(o + len, c);
    const cPrev = seg[c - 1];
    const cNext = seg[c + len];
    out += isPunct(cPrev) && !isSpace(cNext) && !isPunct(cNext) ? marker + HAIR : marker;
    last = c + len;
  }
  return out + seg.slice(last);
}

function fixCjkEmphasisLine(line: string): string {
  if (!line.includes("*")) return line;
  const parts = line.split(/(`+[^`]*`+)/);
  return parts.map((part, idx) => (idx % 2 === 1 ? part : fixEmphasisRuns(fixEmphasisRuns(part, "**"), "*"))).join("");
}

// ---------------------------------------------------------------------------
// GFM Pipe-table & `<truncated N bytes>` helpers
// ---------------------------------------------------------------------------

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let tickRun = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      let n = 1;
      while (trimmed[i + n] === "`") n += 1;
      tickRun = tickRun === 0 ? n : tickRun === n ? 0 : tickRun;
      cur += trimmed.slice(i, i + n);
      i += n - 1;
      continue;
    }
    if (ch === "|" && tickRun === 0) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function isPipeTableBodyLine(line: string, expectedCols?: number): boolean {
  const trimmed = line.trim();
  if (!trimmed || matchFenceOpen(line) || TRUNCATED_MARKER_RE.test(trimmed)) return false;
  if (!trimmed.includes("|")) return false;
  if (trimmed.startsWith("|")) return true;
  if (expectedCols && expectedCols >= 2) {
    return splitTableRow(trimmed).length === expectedCols;
  }
  return false;
}

function isStrictBracketedPipeRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || matchFenceOpen(line) || TRUNCATED_MARKER_RE.test(trimmed)) return false;
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|") || trimmed.length < 3) return false;
  return splitTableRow(trimmed).length >= 2;
}

/** Escapes `|` inside inline backtick code spans on a pipe table row so `marked` keeps `` `x | y` `` in one cell. */
function escapeBacktickPipesInTableLine(line: string): string {
  if (!line.includes("`") || !line.includes("|")) return line;
  let out = "";
  let i = 0;
  let tickRun = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "`") {
      let n = 1;
      while (line[i + n] === "`") n += 1;
      tickRun = tickRun === 0 ? n : tickRun === n ? 0 : tickRun;
      out += line.slice(i, i + n);
      i += n;
      continue;
    }
    if (ch === "|" && tickRun > 0 && line[i - 1] !== "\\") {
      out += "\\|";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function formatTruncatedBytesLabel(rawBytes: string): string {
  const n = Number(rawBytes);
  return Number.isFinite(n) && n > 0 ? `已省略 ${n.toLocaleString()} 字节` : "已省略部分内容";
}

function createInternalNonce(text: string): string {
  let nonce = "hpmd0";
  let k = 1;
  while (text.includes(nonce)) {
    nonce = `hpmd${k++}`;
  }
  return nonce;
}

// GFM can consume adjacent CJK sentence punctuation as part of a bare URL.
// Split the raw token before Marked percent-encodes its href. Explicit links,
// angle autolinks, raw HTML and pre-escaped path/query/fragment bytes stay intact.
const remoteBareUrlTokenizer: TokenizerObject = {
  url(src) {
    const token = Tokenizer.prototype.url.call(this, src);
    if (!token || !/^https?:\/\//i.test(token.raw) || !/[^\x00-\x7f]/.test(token.raw)) return token;
    const [address] = findRemoteAddresses(token.raw);
    if (!address || address.start || address.end === token.raw.length) return token;
    // Marked advances by the returned token.raw.length and lexes the rest as prose.
    return Tokenizer.prototype.url.call(this, address.raw) ?? token;
  },
};
const inlineMarked = new Marked({ gfm: true, breaks: false });
const remoteInlineMarked = new Marked({ gfm: true, breaks: false, tokenizer: remoteBareUrlTokenizer });

function parseCellInlineHtml(cell: string, parser: Marked): string {
  const fixed = fixCjkEmphasisLine(cell);
  const out = parser.parseInline(fixed);
  return typeof out === "string" ? out : fixed;
}

function buildHtmlTableFromPipe(
  headers: string[] | null,
  alignments: string[],
  rows: Array<{ kind: "row"; cells: string[]; padLeft?: number } | { kind: "trunc"; bytes: string }>,
  maxCols: number,
  nonce: string,
  parser: Marked,
): string {
  const parts: string[] = ["<table>"];
  if (headers) {
    parts.push("<thead><tr>");
    for (let ci = 0; ci < maxCols; ci++) {
      const align = alignments[ci] ?? "left";
      parts.push(`<th align="${align}">${parseCellInlineHtml(headers[ci] ?? "", parser)}</th>`);
    }
    parts.push("</tr></thead>");
  }
  parts.push("<tbody>");
  for (const row of rows) {
    if (row.kind === "trunc") {
      parts.push(`<tr data-hp-nonce="${nonce}" data-hp-trunc-row="${row.bytes}" colspan="${maxCols}"></tr>`);
    } else {
      parts.push("<tr>");
      const padLeft = row.padLeft ?? 0;
      for (let ci = 0; ci < maxCols; ci++) {
        const align = alignments[ci] ?? "left";
        const cellIdx = ci - padLeft;
        const content = cellIdx >= 0 ? parseCellInlineHtml(row.cells[cellIdx] ?? "", parser) : "";
        parts.push(`<td align="${align}">${content}</td>`);
      }
      parts.push("</tr>");
    }
  }
  parts.push("</tbody></table>");
  return parts.join("");
}

/** Ensures Markdown inside `<details>` and block HTML containers parses cleanly even without manual blank lines. */
function expandMixedMarkdownInHtmlBlocks(src: string): string {
  if (!src.includes("<")) return src;
  let s = src;
  // Separate `</summary>` from following Markdown content inside `<details>`
  s = s.replace(/(<\/summary>)[ \t]*\n(?!\s*\n)/gi, "$1\n\n");
  // Separate `</details>` from preceding content
  s = s.replace(/([^\n])\n([ \t]*<\/details>)/gi, "$1\n\n$2");
  // When `<div ...>` / `<center>` opens on its own line and the next non-empty line is Markdown (not HTML),
  // add a blank line so CommonMark exits HTML block type 6 and parses Markdown cleanly.
  const lines = s.split("\n");
  const out: string[] = [];
  let activeFence: FenceMarker | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      if (isFenceClose(line, activeFence)) activeFence = null;
      out.push(line);
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      activeFence = opened;
      out.push(line);
      continue;
    }
    out.push(line);
    if (/^\s*<(?:div|center|section|article|aside|details)\b[^>]*>\s*$/i.test(line)) {
      const next = lines[i + 1];
      if (next !== undefined && next.trim() && !/^\s*</.test(next)) {
        out.push("");
      }
    } else if (i + 1 < lines.length && /^\s*<\/(?:div|center|section|article|aside)\s*>\s*$/i.test(lines[i + 1]!)) {
      if (line.trim() && !/^\s*</.test(line)) {
        out.push("");
      }
    }
  }
  return out.join("\n");
}

/** Parses inline Markdown inside HTML `<td>`/`<th>` cells when they contain Markdown syntax outside `<code>`/`<pre>`. */
function renderMarkdownInsideHtmlTableCells(html: string, parser: Marked): string {
  if (!/<t[hd]\b/i.test(html)) return html;
  return html.replace(/(<(?:td|th)\b[^>]*>)([\s\S]*?)(<\/(?:td|th)>)/gi, (full, open: string, inner: string, close: string) => {
    // Only run inline Markdown when cell has Markdown markers and no block HTML / pre blocks
    if (/<(?:pre|table|ul|ol|div|p|blockquote)\b/i.test(inner)) return full;
    if (!/[*_`~[\]!]/.test(inner)) return full;
    // Protect existing inline HTML tags so marked.parseInline doesn't alter them
    const tags: string[] = [];
    const protectedInner = inner.replace(/<\/?[A-Za-z][^>]*>/g, (tag) => {
      const idx = tags.length;
      tags.push(tag);
      return `\uE010HPTAG${idx}\uE011`;
    });
    const parsed = parser.parseInline(fixCjkEmphasisLine(protectedInner));
    if (typeof parsed !== "string") return full;
    const restored = parsed.replace(/\uE010HPTAG(\d+)\uE011/g, (_, idxStr: string) => tags[Number(idxStr)] ?? "");
    return `${open}${restored}${close}`;
  });
}

interface FootnoteDef {
  id: string;
  num: number;
  body: string;
}

interface PreprocessResult {
  markdown: string;
  footnotes: FootnoteDef[];
}

function preprocessHerdrMarkdown(raw: string, nonce: string, inline: Marked): PreprocessResult {
  const normalized = expandMixedMarkdownInHtmlBlocks(normalizeMarkdownText(raw));
  const lines = normalized.split("\n");

  // Pass 1: Extract footnote definitions `[^id]: body` outside fenced code blocks
  const footnoteMap = new Map<string, string>();
  const keptLines: string[] = [];
  let activeFence: FenceMarker | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      if (isFenceClose(line, activeFence)) activeFence = null;
      keptLines.push(line);
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      activeFence = opened;
      keptLines.push(line);
      continue;
    }
    const fnMatch = /^\[\^([^\s\]]+)\]:\s*(.*)$/.exec(line);
    if (fnMatch) {
      const id = fnMatch[1]!;
      const bodyLines = [fnMatch[2] ?? ""];
      while (i + 1 < lines.length && /^(?: {2,}|\t)\S/.test(lines[i + 1]!)) {
        i++;
        bodyLines.push(lines[i]!.replace(/^(?: {2,4}|\t)/, ""));
      }
      footnoteMap.set(id, bodyLines.join("\n").trim());
      continue;
    }
    keptLines.push(line);
  }

  // Pass 2: Handle Unicode bullets, GFM tables with backtick pipes, truncation tables, and CJK emphasis
  const out: string[] = [];
  activeFence = null;
  const referencedFootnotes: FootnoteDef[] = [];
  const refNumById = new Map<string, number>();

  const replaceFootnotesInLine = (line: string): string => {
    if (footnoteMap.size === 0 || !line.includes("[^")) return line;
    const parts = line.split(/(`+[^`]*`+)/);
    return parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part;
        return part.replace(/\[\^([^\s\]]+)\]/g, (full, id: string) => {
          const body = footnoteMap.get(id);
          if (body === undefined) return full;
          let num = refNumById.get(id);
          if (num === undefined) {
            num = referencedFootnotes.length + 1;
            refNumById.set(id, num);
            referencedFootnotes.push({ id, num, body });
          }
          const safeId = slugifyHeading(id) || String(num);
          return `<sup data-hp-nonce="${nonce}" data-hp-fn-ref="${num}"><a href="#md-fn-${safeId}">[${num}]</a></sup>`;
        });
      })
      .join("");
  };

  for (let i = 0; i < keptLines.length; i++) {
    const line = keptLines[i]!;
    if (activeFence) {
      if (isFenceClose(line, activeFence)) activeFence = null;
      out.push(line);
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened) {
      activeFence = opened;
      out.push(line);
      continue;
    }

    // Standalone `<truncated N bytes>` marker
    const truncStandalone = TRUNCATED_MARKER_RE.exec(line);
    if (truncStandalone) {
      out.push("", `<div data-hp-nonce="${nonce}" data-hp-trunc="${truncStandalone[1]!}"></div>`, "");
      continue;
    }

    // Standard GFM pipe table (handle mid-table `<truncated N bytes>` & backtick pipes cleanly)
    if (line.includes("|") && i + 1 < keptLines.length && isTableSeparator(keptLines[i + 1]!)) {
      const headers = splitTableRow(line);
      const alignments = splitTableRow(keptLines[i + 1]!).map((c) =>
        c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left",
      );
      const bodyItems: Array<{ kind: "row"; cells: string[] } | { kind: "trunc"; bytes: string }> = [];
      let hasMidTrunc = false;
      let maxCols = headers.length;
      let j = i + 2;
      while (j < keptLines.length) {
        const curLine = keptLines[j]!;
        const truncMid = TRUNCATED_MARKER_RE.exec(curLine);
        if (truncMid && j + 1 < keptLines.length && isPipeTableBodyLine(keptLines[j + 1]!, headers.length)) {
          hasMidTrunc = true;
          bodyItems.push({ kind: "trunc", bytes: truncMid[1]! });
          j += 1;
          continue;
        }
        if (!isPipeTableBodyLine(curLine, headers.length)) break;
        const cells = splitTableRow(curLine);
        if (cells.length > maxCols) maxCols = cells.length;
        bodyItems.push({ kind: "row", cells });
        j += 1;
      }
      if (hasMidTrunc) {
        out.push("", buildHtmlTableFromPipe(headers, alignments, bodyItems, maxCols, nonce, inline), "");
      } else {
        out.push(escapeBacktickPipesInTableLine(replaceFootnotesInLine(fixCjkEmphasisLine(line))));
        out.push(keptLines[i + 1]!);
        for (let r = i + 2; r < j; r++) {
          out.push(escapeBacktickPipesInTableLine(replaceFootnotesInLine(fixCjkEmphasisLine(keptLines[r]!))));
        }
      }
      i = j - 1;
      continue;
    }

    // Truncated pipe-table header directly followed by `<truncated N bytes>` + surviving pipe rows
    if (
      line.trim().startsWith("|") &&
      splitTableRow(line).length >= 2 &&
      i + 1 < keptLines.length &&
      TRUNCATED_MARKER_RE.test(keptLines[i + 1]!)
    ) {
      const preHeaders = splitTableRow(line);
      const truncBytes = TRUNCATED_MARKER_RE.exec(keptLines[i + 1]!)![1]!;
      let j = i + 2;
      const postRows: Array<{ cells: string[]; partial: boolean }> = [];
      while (j < keptLines.length && isPipeTableBodyLine(keptLines[j]!)) {
        const rawRow = keptLines[j]!;
        postRows.push({ cells: splitTableRow(rawRow), partial: !isStrictBracketedPipeRow(rawRow) });
        j += 1;
      }
      if (postRows.length >= 1) {
        const completePostCols = postRows.filter((r) => !r.partial).map((r) => r.cells.length);
        const postTargetCols =
          completePostCols.length > 0
            ? Math.max(...completePostCols)
            : Math.max(...postRows.map((r) => r.cells.length));
        if (postTargetCols === preHeaders.length) {
          const rows = [
            { kind: "trunc" as const, bytes: truncBytes },
            ...postRows.map((r) => ({ kind: "row" as const, cells: r.cells })),
          ];
          out.push(
            "",
            buildHtmlTableFromPipe(preHeaders, [], rows, preHeaders.length, nonce, inline),
            "",
          );
        } else {
          const maxCols = Math.max(2, postTargetCols);
          const rows = postRows.map((r, ri) => ({
            kind: "row" as const,
            cells: r.cells,
            padLeft: ri === 0 && r.cells.length < maxCols ? maxCols - r.cells.length : 0,
          }));
          out.push(
            "",
            `<div data-hp-nonce="${nonce}" data-hp-trunc="${truncBytes}"></div>`,
            buildHtmlTableFromPipe(null, [], rows, maxCols, nonce, inline),
            "",
          );
        }
        i = j - 1;
        continue;
      }
    }

    // Header-less consecutive bracketed pipe rows
    if (isStrictBracketedPipeRow(line) && i + 1 < keptLines.length && isStrictBracketedPipeRow(keptLines[i + 1]!)) {
      const rows: Array<{ kind: "row"; cells: string[] }> = [];
      let maxCols = 0;
      let j = i;
      while (j < keptLines.length && isStrictBracketedPipeRow(keptLines[j]!)) {
        const cells = splitTableRow(keptLines[j]!);
        if (cells.length > maxCols) maxCols = cells.length;
        rows.push({ kind: "row", cells });
        j += 1;
      }
      out.push("", buildHtmlTableFromPipe(null, [], rows, maxCols, nonce, inline), "");
      i = j - 1;
      continue;
    }

    // Convert Unicode bullets (`• `, `◦ `, `▪ `, `‣ `) to standard GFM `- ` list items
    const unicodeBullet = /^(\s*)[•◦▪‣]\s+(.*)$/.exec(line);
    if (unicodeBullet) {
      const fixedBody = replaceFootnotesInLine(fixCjkEmphasisLine(unicodeBullet[2]!));
      out.push(`${unicodeBullet[1]}- ${fixedBody}`);
      continue;
    }

    // Standalone `===` rule (legacy desktop HR compatibility when not a Setext heading underline)
    if (/^\s*===+\s*$/.test(line) && (i === 0 || !keptLines[i - 1]!.trim())) {
      out.push("---");
      continue;
    }

    out.push(replaceFootnotesInLine(fixCjkEmphasisLine(line)));
  }

  return { markdown: out.join("\n"), footnotes: referencedFootnotes };
}

// ---------------------------------------------------------------------------
// AST text & alert inspection helpers
// ---------------------------------------------------------------------------

function extractPlainText(nodes: HtmlAstNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") out += node.value;
    else out += extractPlainText(node.children);
  }
  return out;
}

type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_META: Record<AlertKind, { label: string; Icon: typeof Info }> = {
  note: { label: "说明", Icon: Info },
  tip: { label: "提示", Icon: Sparkles },
  important: { label: "重要", Icon: AlertCircle },
  warning: { label: "注意", Icon: AlertCircle },
  caution: { label: "警告", Icon: AlertCircle },
};

const ALERT_PREFIX_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)/i;

function extractGitHubAlert(
  quoteChildren: HtmlAstNode[],
): { kind: AlertKind; bodyNodes: HtmlAstNode[] } | null {
  const firstElIdx = quoteChildren.findIndex((c) => c.type === "element" || (c.type === "text" && c.value.trim().length > 0));
  if (firstElIdx < 0) return null;
  const first = quoteChildren[firstElIdx]!;

  if (first.type === "element" && first.tag === "p") {
    const firstChild = first.children[0];
    if (!firstChild || firstChild.type !== "text") return null;
    const m = ALERT_PREFIX_RE.exec(firstChild.value);
    if (!m) return null;
    const kind = m[1]!.toLowerCase() as AlertKind;
    const restText = firstChild.value.slice(m[0].length);
    const nextFirstChildren: HtmlAstNode[] = [];
    if (restText.length > 0) nextFirstChildren.push({ type: "text", value: restText });
    for (let k = 1; k < first.children.length; k++) {
      const ch = first.children[k]!;
      // Strip leading `<br>` right after `[!NOTE]` when `breaks: true`
      if (nextFirstChildren.length === 0 && ch.type === "element" && ch.tag === "br") continue;
      nextFirstChildren.push(ch);
    }
    const bodyNodes: HtmlAstNode[] = [];
    if (nextFirstChildren.length > 0) {
      bodyNodes.push({ ...first, children: nextFirstChildren });
    }
    for (let k = firstElIdx + 1; k < quoteChildren.length; k++) {
      bodyNodes.push(quoteChildren[k]!);
    }
    return { kind, bodyNodes };
  }

  if (first.type === "text") {
    const m = ALERT_PREFIX_RE.exec(first.value);
    if (!m) return null;
    const kind = m[1]!.toLowerCase() as AlertKind;
    const restText = first.value.slice(m[0].length);
    const bodyNodes: HtmlAstNode[] = [];
    if (restText.trim()) bodyNodes.push({ type: "text", value: restText });
    for (let k = firstElIdx + 1; k < quoteChildren.length; k++) {
      bodyNodes.push(quoteChildren[k]!);
    }
    return { kind, bodyNodes };
  }

  return null;
}

function isBadgeRowParagraph(node: HtmlElementNode): boolean {
  let imgCount = 0;
  for (const child of node.children) {
    if (child.type === "text") {
      if (child.value.trim().length > 0) return false;
      continue;
    }
    if (child.tag === "img") {
      imgCount++;
      continue;
    }
    if (child.tag === "a" && child.children.some((c) => c.type === "element" && c.tag === "img")) {
      imgCount++;
      continue;
    }
    return false;
  }
  return imgCount >= 2;
}

function hasTaskCheckboxChild(liNode: HtmlElementNode): boolean {
  for (const ch of liNode.children) {
    if (ch.type === "element" && ch.tag === "hp-task-checkbox") return true;
    if (
      ch.type === "element" &&
      ch.tag === "p" &&
      ch.children.some((pCh) => pCh.type === "element" && pCh.tag === "hp-task-checkbox")
    ) {
      return true;
    }
  }
  return false;
}

interface RenderContext {
  source?: RemoteLinkSource | null;
  fences: Array<{ lang: string; code: string; closed: boolean }>;
  onOpenFile?: (target: string) => void;
  resolveAssetUrl?: (rawSrc: string) => string | null;
  loadRelativeAsset?: (rawSrc: string) => Promise<string | null>;
  basePath?: string;
  streaming: boolean;
  insideAnchor: boolean;
  insideInlineContainer: boolean;
  usedIds: HeadingIds;
}

function uniqueSlug(base: string, used: HeadingIds): string {
  const clean = base || "section";
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  let n = 1;
  while (used.has(`${clean}-${n}`)) n++;
  const next = `${clean}-${n}`;
  used.add(next);
  return next;
}

function scrollToAnchor(anchorId: string): void {
  if (typeof document === "undefined" || !anchorId) return;
  const target = document.getElementById(anchorId) ?? document.getElementById(`md-${anchorId}`);
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderAstNodes(nodes: HtmlAstNode[], ctx: RenderContext, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const rendered = renderAstNode(nodes[i]!, ctx, `${keyPrefix}-${i}`);
    if (rendered !== null && rendered !== undefined) out.push(rendered);
  }
  return out;
}

function renderAstNode(node: HtmlAstNode, ctx: RenderContext, key: string): ReactNode {
  if (node.type === "text") {
    return (
      <Fragment key={key}>
        {renderPlainText(node.value, key, ctx.onOpenFile, ctx.insideAnchor, ctx.source)}
      </Fragment>
    );
  }

  const { tag, attrs, children } = node;

  // 1. Trusted internal markers
  if (attrs["data-hp-fence"] !== undefined) {
    const idx = Number(attrs["data-hp-fence"]);
    const fence = ctx.fences[idx];
    if (!fence) return null;
    return <CodeFence key={key} lang={fence.lang} code={fence.code} closed={fence.closed} streaming={ctx.streaming} />;
  }
  if (attrs["data-hp-trunc"] !== undefined) {
    return (
      <div key={key} className="md-trunc" role="note">
        <span>{formatTruncatedBytesLabel(attrs["data-hp-trunc"]!)}</span>
      </div>
    );
  }
  if (attrs["data-hp-trunc-row"] !== undefined) {
    const colSpan = Number(attrs["colspan"] ?? "1");
    return (
      <tr key={key} className="md-trunc-row">
        <td colSpan={Number.isFinite(colSpan) && colSpan > 0 ? colSpan : 1}>
          {formatTruncatedBytesLabel(attrs["data-hp-trunc-row"]!)}
        </td>
      </tr>
    );
  }
  if (tag === "hp-task-checkbox") {
    const checked = attrs.checked === "true";
    return (
      <span
        key={key}
        role="checkbox"
        aria-checked={checked}
        className={checked ? "md-task-box checked" : "md-task-box"}
      >
        {checked ? <Check size={10} strokeWidth={3} /> : null}
      </span>
    );
  }

  // 2. Preformatted HTML `<pre><code>` blocks -> syntax-highlighted CodeFence
  if (tag === "pre") {
    const codeChild = children.find((c): c is HtmlElementNode => c.type === "element" && c.tag === "code");
    const lang = codeChild?.attrs["data-lang"] ?? attrs["data-lang"] ?? "";
    const rawCode = extractPlainText(codeChild ? codeChild.children : children).replace(/\n$/, "");
    return <CodeFence key={key} lang={lang} code={rawCode} closed={true} streaming={ctx.streaming} />;
  }

  // 3. Inline code (preserve clickable file chips!)
  if (tag === "code") {
    const innerText = extractPlainText(children);
    if (!ctx.insideAnchor && !ctx.streaming) {
      if (ctx.source) {
        const linked = renderRemoteInlineCode(innerText, ctx.source, key);
        if (linked) return linked;
      } else if (literalWebAddress(innerText)) return <CodeLink key={key} href={innerText} />;
    }
    if (!ctx.insideAnchor && (ctx.onOpenFile || ctx.source) && looksLikeClickableFilePath(innerText)) {
      return renderFileChip(innerText, innerText, key, ctx.onOpenFile, false, ctx.source);
    }
    return (
      <code key={key} className="md-code">
        {innerText}
      </code>
    );
  }

  // 4. Images & `<picture>`
  if (tag === "img") {
    return (
      <MarkdownImage
        key={ctx.source ? JSON.stringify([key, ctx.source.deviceId, ctx.source.agentKey, attrs.src]) : key}
        rawSrc={attrs.src ?? ""}
        alt={attrs.alt ?? ""}
        title={attrs.title}
        width={attrs.width}
        height={attrs.height}
        align={attrs.align}
        inline={ctx.insideAnchor || ctx.insideInlineContainer}
        insideAnchor={ctx.insideAnchor}
        basePath={ctx.basePath}
        resolveAssetUrl={ctx.resolveAssetUrl}
        loadRelativeAsset={ctx.loadRelativeAsset}
      />
    );
  }
  if (tag === "picture") {
    return (
      <MarkdownPicture
        key={ctx.source ? JSON.stringify([key, ctx.source.deviceId, ctx.source.agentKey]) : key}
        node={node}
        inline={ctx.insideAnchor || ctx.insideInlineContainer}
        insideAnchor={ctx.insideAnchor}
        basePath={ctx.basePath}
        resolveAssetUrl={ctx.resolveAssetUrl}
        loadRelativeAsset={ctx.loadRelativeAsset}
      />
    );
  }
  if (tag === "source") return null;

  // 5. Links `<a>`
  if (tag === "a") {
    const href = attrs.href;
    const childCtx: RenderContext = { ...ctx, insideAnchor: true, insideInlineContainer: true };
    const inner = renderAstNodes(children, childCtx, key);
    if (!href || !isSafeLinkUrl(href)) {
      return <span key={key}>{inner}</span>;
    }
    if (ctx.source) {
      if (ctx.insideAnchor) return <span key={key}>{inner}</span>;
      const target = remoteMarkdownAddress(href);
      if (target) return (
        <RemoteMarkdownLink key={key} source={ctx.source} target={target}>{inner}</RemoteMarkdownLink>
      );
      if (href.startsWith("#")) return (
        <RemoteMarkdownLink key={key} source={ctx.source} target={href}
          onJump={() => scrollToAnchor(decodeURIComponentSafe(href.slice(1)))}>{inner}</RemoteMarkdownLink>
      );
      // Invalid web addresses and external schemes are never reinterpreted
      // as repository paths. Only the source-bound file handler may open these.
      if (/^(?:https?:|mailto:|tel:|\/\/|\\\\)/i.test(href)) return <span key={key}>{inner}</span>;
      const path = /^file:\/\//i.test(href) ? href : resolveRelativeRepoPath(href, ctx.basePath);
      if (!ctx.onOpenFile && !looksLikeClickableFilePath(path)) return <span key={key}>{inner}</span>;
      return (
        <RemoteMarkdownLink key={key} source={ctx.source} target={path} file
          className={looksLikeClickableFilePath(path) ? "md-file-link" : "md-link"}>{inner}</RemoteMarkdownLink>
      );
    }
    if (href.startsWith("#")) {
      const targetId = decodeURIComponentSafe(href.slice(1));
      return (
        <a
          key={key}
          href={href}
          className="md-link"
          title={attrs.title}
          onClick={(e) => {
            e.preventDefault();
            scrollToAnchor(targetId);
          }}
        >
          {inner}
        </a>
      );
    }
    if (/^(?:https?:\/\/|mailto:|tel:)/i.test(href)) {
      const titleText = extractPlainText(children).trim();
      return (
        <a key={key} href={href} className="md-link"
          title={attrs.title || (/^https?:\/\//i.test(href) ? IN_APP_LINK_TITLE_HINT : undefined)}
          onClick={(e) => { e.preventDefault(); openChatOrDocUrl(href, { event: e, title: titleText }); }}>
          {inner}
        </a>
      );
    }
    const resolvedTarget = /^file:\/\//i.test(href) ? href : resolveRelativeRepoPath(href, ctx.basePath);
    if (ctx.onOpenFile && (/^file:\/\//i.test(href) || looksLikeClickableFilePath(resolvedTarget))) {
      return renderFileChip(resolvedTarget, inner, key, ctx.onOpenFile, true);
    }
    return (
      <a
        key={key}
        href={resolvedTarget}
        className="md-link"
        title={attrs.title || (ctx.onOpenFile ? `点击打开 ${resolvedTarget}` : undefined)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (ctx.onOpenFile) ctx.onOpenFile(resolvedTarget);
        }}
      >
        {inner}
      </a>
    );
  }

  // 6. Blockquotes & GitHub Alerts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`)
  if (tag === "blockquote") {
    const alert = extractGitHubAlert(children);
    if (alert) {
      const { kind, bodyNodes } = alert;
      const meta = ALERT_META[kind];
      const AlertIcon = meta.Icon;
      return (
        <div key={key} className={`md-alert md-alert-${kind}`} role="note">
          <div className="md-alert-head">
            <AlertIcon size={13} />
            <span>{meta.label}</span>
          </div>
          {bodyNodes.length > 0 ? (
            <div className="md-alert-body">{renderAstNodes(bodyNodes, ctx, key)}</div>
          ) : null}
        </div>
      );
    }
    return (
      <blockquote key={key} className="md-quote">
        {renderAstNodes(children, ctx, key)}
      </blockquote>
    );
  }

  // 7. Collapsible `<details>` / `<summary>`
  if (tag === "details") {
    const trimmedChildren = children.filter(
      (c, idx) => !(c.type === "text" && c.value.trim() === "" && (idx === 0 || idx === children.length - 1)),
    );
    return (
      <details key={key} className="md-details" open={attrs.open === "true" ? true : undefined}>
        {renderAstNodes(trimmedChildren, ctx, key)}
      </details>
    );
  }
  if (tag === "summary") {
    return (
      <summary key={key} className="md-summary">
        {renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key)}
      </summary>
    );
  }

  // 8. Tables
  if (tag === "table") {
    const tableStyle: CSSProperties | undefined = attrs.align
      ? { textAlign: attrs.align as CSSProperties["textAlign"] }
      : undefined;
    return (
      <div key={key} className="md-table-wrap">
        <table className="md-table" style={tableStyle}>
          {renderAstNodes(children, ctx, key)}
        </table>
      </div>
    );
  }
  if (tag === "th" || tag === "td") {
    const style: CSSProperties = {};
    if (attrs.align) style.textAlign = attrs.align as CSSProperties["textAlign"];
    if (attrs.valign) style.verticalAlign = attrs.valign as CSSProperties["verticalAlign"];
    const colSpan = attrs.colspan ? Number(attrs.colspan) : undefined;
    const rowSpan = attrs.rowspan ? Number(attrs.rowspan) : undefined;
    return createElement(
      tag,
      {
        key,
        ...(colSpan && colSpan > 1 ? { colSpan } : {}),
        ...(rowSpan && rowSpan > 1 ? { rowSpan } : {}),
        ...(Object.keys(style).length > 0 ? { style } : {}),
      },
      renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key),
    );
  }

  // 9. Headings `<h1>..<h6>` with GitHub anchor slugs & alignment
  if (/^h[1-6]$/.test(tag)) {
    const rawId = attrs.id || slugifyHeading(extractPlainText(children));
    const headingId = rawId ? uniqueSlug(rawId, ctx.usedIds) : undefined;
    const style: CSSProperties | undefined = attrs.align
      ? { textAlign: attrs.align as CSSProperties["textAlign"] }
      : undefined;
    return createElement(
      tag,
      {
        key,
        id: headingId,
        className: `md-h md-${tag}`,
        ...(style ? { style } : {}),
      },
      renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key),
    );
  }

  // 10. Lists (`<ul>`, `<ol>`, `<li>`)
  if (tag === "ul") {
    const isTaskList = children.some((c) => c.type === "element" && c.tag === "li" && hasTaskCheckboxChild(c));
    return (
      <ul key={key} className={isTaskList ? "md-ul md-task-list" : "md-ul"}>
        {renderAstNodes(children, ctx, key)}
      </ul>
    );
  }
  if (tag === "ol") {
    const startNum = attrs.start ? Number(attrs.start) : undefined;
    return (
      <ol
        key={key}
        className="md-ol"
        start={startNum !== undefined && Number.isFinite(startNum) ? startNum : undefined}
        type={(attrs.type as "1" | "a" | "A" | "i" | "I" | undefined) ?? undefined}
      >
        {renderAstNodes(children, ctx, key)}
      </ol>
    );
  }
  if (tag === "li") {
    const isTask = hasTaskCheckboxChild(node);
    return (
      <li key={key} className={isTask ? "md-li md-task-item" : "md-li"}>
        {renderAstNodes(children, ctx, key)}
      </li>
    );
  }

  // 11. Paragraphs & Layout containers (`<p>`, `<div>`, `<section>`, `<figure>`, etc.)
  if (tag === "p") {
    const badgeRow = isBadgeRowParagraph(node);
    const style: CSSProperties | undefined = attrs.align
      ? { textAlign: attrs.align as CSSProperties["textAlign"] }
      : undefined;
    const alignClass = attrs.align ? ` md-align-${attrs.align}` : "";
    const hasInlineSiblings =
      badgeRow ||
      children.some(
        (c) =>
          (c.type === "text" && c.value.trim().length > 0) ||
          (c.type === "element" && c.tag !== "img" && c.tag !== "picture"),
      );
    return (
      <p
        key={key}
        className={`${badgeRow ? "md-p md-badge-row" : "md-p"}${alignClass}`}
        style={style}
        dir={attrs.dir}
      >
        {renderAstNodes(children, { ...ctx, insideInlineContainer: hasInlineSiblings }, key)}
      </p>
    );
  }

  if (tag === "div" || tag === "section" || tag === "article" || tag === "header" || tag === "footer" || tag === "aside" || tag === "main" || tag === "nav" || tag === "figure" || tag === "figcaption") {
    const style: CSSProperties | undefined = attrs.align
      ? { textAlign: attrs.align as CSSProperties["textAlign"] }
      : undefined;
    const className =
      tag === "figure"
        ? "md-figure"
        : tag === "figcaption"
          ? "md-figcaption"
          : attrs.align
            ? `md-block md-align-${attrs.align}`
            : "md-block";
    return createElement(
      tag,
      {
        key,
        className,
        ...(attrs.id ? { id: attrs.id } : {}),
        ...(attrs.dir ? { dir: attrs.dir } : {}),
        ...(style ? { style } : {}),
      },
      renderAstNodes(children, ctx, key),
    );
  }

  // 12. Horizontal rule & breaks
  if (tag === "hr") return <hr key={key} className="md-hr" />;
  if (tag === "br") return <br key={key} />;
  if (tag === "wbr") return <wbr key={key} />;

  // 13. Semantic inline & definition elements
  if (tag === "kbd") {
    return (
      <kbd key={key} className="md-kbd">
        {renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key)}
      </kbd>
    );
  }
  if (tag === "mark") {
    return (
      <mark key={key} className="md-mark">
        {renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key)}
      </mark>
    );
  }
  if (tag === "sup") {
    return (
      <sup key={key} className={attrs["data-hp-fn-ref"] ? "md-sup md-fn-ref" : "md-sup"}>
        {renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key)}
      </sup>
    );
  }
  if (tag === "sub") {
    return (
      <sub key={key} className="md-sub">
        {renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key)}
      </sub>
    );
  }
  if (tag === "dl" || tag === "dt" || tag === "dd") {
    return createElement(
      tag,
      { key, className: `md-${tag}` },
      renderAstNodes(children, ctx, key),
    );
  }

  // Normalize legacy HTML presentational tags cleanly
  const semanticTag = tag === "b" ? "strong" : tag === "i" ? "em" : tag === "strike" ? "del" : tag === "tt" ? "code" : tag;
  const props: Record<string, unknown> = { key };
  if (attrs.title && !ctx.source) props.title = attrs.title;
  if (attrs.dir) props.dir = attrs.dir;
  if (attrs.id) props.id = attrs.id;
  if (semanticTag === "code") props.className = "md-code";

  return createElement(
    semanticTag,
    props,
    renderAstNodes(children, { ...ctx, insideInlineContainer: true }, key),
  );
}

const MARKDOWN_PARSE_CACHE_MAX = 512;
const MARKDOWN_PARSE_CACHE_MAX_CHARS = 120_000;
// Match the background history allowance (1/32 of the 512 MiB warning level).
// Budget estimates, not heap measurements: UTF-16 text plus object storage for
// each text node, element (including child array and attrs), and attribute.
const MARKDOWN_PARSE_CACHE_BYTES = 16 * 1024 ** 2;
const TEXT_NODE_BYTES = 64;
const ELEMENT_NODE_BYTES = 192;
const ATTRIBUTE_BYTES = 32;

interface ParsedRichMarkdownEntry {
  ast: HtmlAstNode[];
  fences: Array<{ lang: string; code: string; closed: boolean }>;
  footnotes: Array<{ num: number; id: string; ast: HtmlAstNode[] }>;
}

function astBytes(nodes: readonly HtmlAstNode[]): number {
  let bytes = 0;
  for (const node of nodes) {
    if (node.type === "text") {
      bytes += TEXT_NODE_BYTES + node.value.length * 2;
    } else {
      bytes += ELEMENT_NODE_BYTES + node.tag.length * 2 + astBytes(node.children);
      for (const key in node.attrs) bytes += ATTRIBUTE_BYTES + (key.length + node.attrs[key]!.length) * 2;
    }
  }
  return bytes;
}

function entryBytes(key: string, entry: ParsedRichMarkdownEntry): number {
  let bytes = key.length * 2 + astBytes(entry.ast);
  for (const { lang, code } of entry.fences) bytes += TEXT_NODE_BYTES + (lang.length + code.length) * 2;
  for (const { id, ast } of entry.footnotes) bytes += ELEMENT_NODE_BYTES + id.length * 2 + astBytes(ast);
  return bytes;
}

const markdownParseCache = new Map<string, { entry: ParsedRichMarkdownEntry; bytes: number }>();
let markdownParseCacheBytes = 0;
let markdownParseCacheHits = 0;
let markdownParseCacheMisses = 0;
/** Single-slot memo for the active >120KB Markdown document so re-renders never re-parse synchronously. */
let largeMarkdownDocMemo: { key: string; entry: ParsedRichMarkdownEntry } | null = null;

let activeMarkdownNonce = "";
let activeMarkdownFences: Array<{ lang: string; code: string; closed: boolean }> = [];

function createSharedRichMarked(breaks: boolean, remote = false): Marked {
  return new Marked({
    gfm: true,
    breaks,
    tokenizer: remote ? remoteBareUrlTokenizer : undefined,
    renderer: {
      code({ text: codeText, lang, raw }) {
        const idx = activeMarkdownFences.length;
        activeMarkdownFences.push({
          lang: (lang ?? "").trim().split(/\s+/)[0] ?? "",
          code: codeText,
          closed: isMarkdownFenceClosed(raw),
        });
        return `<div data-hp-nonce="${activeMarkdownNonce}" data-hp-fence="${idx}"></div>\n`;
      },
    },
  });
}

const sharedChatMarked = createSharedRichMarked(true);
const sharedDocumentMarked = createSharedRichMarked(false);
const remoteChatMarked = createSharedRichMarked(true, true);
const remoteDocumentMarked = createSharedRichMarked(false, true);

function parseRichMarkdown(text: string, variant: "chat" | "document", remote: boolean, nodeCounter?: {count: number}): ParsedRichMarkdownEntry {
  const prepare = (html: string) => remote ? prepareRemoteMarkup(html) : html;
  const nonce = createInternalNonce(text);
  const inline = remote ? remoteInlineMarked : inlineMarked;
  const { markdown, footnotes } = preprocessHerdrMarkdown(text, nonce, inline);
  const fences: Array<{ lang: string; code: string; closed: boolean }> = [];
  const parser = variant === "document" ? (remote ? remoteDocumentMarked : sharedDocumentMarked)
    : (remote ? remoteChatMarked : sharedChatMarked);

  const prevNonce = activeMarkdownNonce;
  const prevFences = activeMarkdownFences;
  activeMarkdownNonce = nonce;
  activeMarkdownFences = fences;
  let rawHtml: string | Promise<string>;
  let parsedFootnotes: Array<{ num: number; id: string; ast: HtmlAstNode[] }> = [];
  try {
    rawHtml = parser.parse(markdown);
    if (footnotes.length > 0) {
      parsedFootnotes = footnotes.map((fn) => {
        const fnHtml = parser.parseInline(fixCjkEmphasisLine(fn.body));
        const fnAst = parseSafeHtml(prepare(typeof fnHtml === "string" ? fnHtml : fn.body), { internalNonce: nonce });
        return { num: fn.num, id: fn.id, ast: fnAst };
      });
    }
  } finally {
    activeMarkdownNonce = prevNonce;
    activeMarkdownFences = prevFences;
  }

  const htmlWithCells = typeof rawHtml === "string" ? renderMarkdownInsideHtmlTableCells(rawHtml, inline) : "";
  const ast = parseSafeHtml(prepare(htmlWithCells), { internalNonce: nonce, nodeCounter });
  return { ast, fences, footnotes: parsedFootnotes };
}

function parseRichMarkdownCached(text: string, variant: "chat" | "document", remote: boolean): ParsedRichMarkdownEntry {
  const canCache = text.length <= MARKDOWN_PARSE_CACHE_MAX_CHARS;
  const cacheKey = `${remote ? "remote:" : ""}${variant}\u0000${text}`;
  if (canCache) {
    const hit = markdownParseCache.get(cacheKey);
    if (hit) {
      markdownParseCacheHits += 1;
      // Refresh LRU recency in O(1).
      markdownParseCache.delete(cacheKey);
      markdownParseCache.set(cacheKey, hit);
      return hit.entry;
    }
  } else if (largeMarkdownDocMemo && largeMarkdownDocMemo.key === cacheKey) {
    markdownParseCacheHits += 1;
    return largeMarkdownDocMemo.entry;
  }
  markdownParseCacheMisses += 1;

  const entry = parseRichMarkdown(text, variant, remote);

  if (canCache) {
    const bytes = entryBytes(cacheKey, entry);
    if (bytes <= MARKDOWN_PARSE_CACHE_BYTES) {
      markdownParseCache.set(cacheKey, { entry, bytes });
      markdownParseCacheBytes += bytes;
      trimMarkdownParseCache(MARKDOWN_PARSE_CACHE_MAX);
    }
  } else {
    largeMarkdownDocMemo = { key: cacheKey, entry };
  }
  return entry;
}

/** Retained Markdown parse cache ceiling under soft memory pressure. */
export const MARKDOWN_CACHE_SOFT_PRESSURE_MAX = 64;
/** Retained Markdown parse cache ceiling under hard memory pressure (full eviction). */
export const MARKDOWN_CACHE_HARD_PRESSURE_MAX = 0;

/**
 * Trims the Markdown parse LRU cache down to at most `maxEntries` most-recent entries
 * (evicting oldest entries first; `0` clears the cache). Returns the number of evicted entries.
 */
export function trimMarkdownParseCache(maxEntries: number): number {
  const cap = Math.max(0, Math.floor(maxEntries));
  if (cap === 0) {
    const removed = markdownParseCache.size;
    markdownParseCache.clear();
    markdownParseCacheBytes = 0;
    largeMarkdownDocMemo = null;
    return removed;
  }
  let removed = 0;
  while (markdownParseCache.size > cap || markdownParseCacheBytes > MARKDOWN_PARSE_CACHE_BYTES) {
    const oldest = markdownParseCache.entries().next().value;
    if (!oldest) break;
    markdownParseCache.delete(oldest[0]);
    markdownParseCacheBytes -= oldest[1].bytes;
    removed += 1;
  }
  return removed;
}

/** Exposes Markdown parse LRU cache stats for performance regression tests. */
export function getMarkdownParseCacheStatsForTest(): { size: number; bytes: number; max: number; hits: number; misses: number } {
  return {
    size: markdownParseCache.size,
    bytes: markdownParseCacheBytes,
    max: MARKDOWN_PARSE_CACHE_MAX,
    hits: markdownParseCacheHits,
    misses: markdownParseCacheMisses,
  };
}

/** Clears the Markdown parse LRU cache (for deterministic tests). */
export function clearMarkdownParseCacheForTest(): void {
  trimMarkdownParseCache(0);
  markdownParseCacheHits = 0;
  markdownParseCacheMisses = 0;
}

type MarkdownActions = Pick<RichMarkdownProps, "onOpenFile" | "resolveAssetUrl" | "loadRelativeAsset" | "basePath">
  & { source?: RemoteLinkSource | null };

function renderEntry(
  { ast, fences, footnotes }: ParsedRichMarkdownEntry,
  actions: MarkdownActions,
  usedIds: HeadingIds,
  streaming: boolean,
) {
  const ctx: RenderContext = { ...actions, fences, streaming, insideAnchor: false, insideInlineContainer: false, usedIds };
  const mainNodes = renderAstNodes(ast, ctx, "md");

  if (footnotes.length === 0) return mainNodes;

  const footnoteItems = footnotes.map((fn) => {
    const safeId = slugifyHeading(fn.id) || String(fn.num);
    return (
      <li key={`fn-${fn.num}`} id={`md-fn-${safeId}`} className="md-li md-fn-item">
        {renderAstNodes(fn.ast, ctx, `fn-${fn.num}`)}
      </li>
    );
  });

  return (
    <>
      {mainNodes}
      <section className="md-footnotes" aria-label="脚注">
        <hr className="md-hr" />
        <ol className="md-ol md-fn-list">{footnoteItems}</ol>
      </section>
    </>
  );
}

export function createStreamingMarkdownRenderer(actions: MarkdownActions, settleTail = false) {
  const advance = createMarkdownBlocks<ReactNode>((text, ids, budget, open) => {
    const source = open && settleTail ? closeStreamingMarkdown(text) : text;
    return renderEntry(parseRichMarkdown(source, "chat", !!actions.source, budget), actions, ids, open);
  });
  return (text: string, live = true) => renderMarkdownSlots(advance(text, live));
}

export const RichMarkdown = memo(function RichMarkdown({
  text,
  onOpenFile,
  resolveAssetUrl,
  loadRelativeAsset,
  basePath,
  variant = "chat",
  streaming = false,
  settleTail = false,
}: RichMarkdownProps) {
  const source = useRemoteLinkSource();
  const actions = useMemo(() => ({ basePath, loadRelativeAsset, onOpenFile, resolveAssetUrl, source }),
    [basePath, loadRelativeAsset, onOpenFile, resolveAssetUrl, source]);
  // Preserve this message's block identities across the final receipt.
  // Messages that never streamed still share the document LRU.
  const render = useMemo(() => {
    let stream: ReturnType<typeof createStreamingMarkdownRenderer> | undefined;
    return (value: string, live: boolean) => {
      if (live && variant === "chat") stream ??= createStreamingMarkdownRenderer(actions, settleTail);
      if (stream) return stream(value, live);
      return value ? renderEntry(parseRichMarkdownCached(value, variant, !!actions.source), actions, new Set<string>(), live) : null;
    };
  }, [actions, settleTail, variant]);
  const rendered = useMemo(() => render(text, streaming), [render, streaming, text]);

  return <div className={variant === "document" ? "md-root md-doc" : "md-root"}>{rendered}</div>;
});
