import { Fragment, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type SyntheticEvent } from "react";
import { ArrowUpRight, Check, Copy, FileText } from "lucide-react";
import { copyToClipboard } from "./bridge";
import { IN_APP_LINK_TITLE_HINT, openChatOrDocUrl, openRemoteSourceFile, useRemoteLinkSource } from "./inAppLinkRouter";
import { findRemoteAddresses, normalizeRemoteAddress, type RemoteLinkSource } from "./remoteLinkRouter";
import { looksLikeClickableFilePath } from "./openFileTarget";
import { isSafeLinkUrl } from "./markdownHtmlAst";
import { detectCodeLanguage, HighlightedCodeBlock, tokenizeCodeLines } from "./syntaxHighlight";

const REMOTE_LINK_HINT = "通过来源设备打开链接";
type AddressHits = ReturnType<typeof findRemoteAddresses>;

// The Markdown encoder escapes IPv6 brackets in the authority. Never decode
// the rest of a URL: percent escapes, query separators and fragments matter.
export function remoteMarkdownAddress(raw: string): string | null {
  const literal = raw.replace(/^((?:https?:)?\/\/)?%5b([a-f0-9:.]+)%5d(?=[:/?#]|$)/i, "$1[$2]");
  return normalizeRemoteAddress(literal);
}

// Before the shared HTML allowlist runs, disambiguate host:port (otherwise
// interpreted as an unknown scheme). Only insert a constant prefix into the
// original escaped attribute. The regular sanitizer still handles every tag.
export function prepareRemoteMarkup(html: string): string {
  return html.replace(/<(?:a|img|source)\s[^<>]*>/gi, tag =>
    tag.replace(/"[^"]*"|'[^']*'|(\s(href|src|srcset)\s*=\s*["']?)([a-z][a-z0-9.-]*:\d+(?=[/?#\s"'>])|file:\/\/(?=\/[^/]))/gi,
      (full, prefix?: string, attr?: string, host?: string) => {
        if (!prefix || !host) return full;
        // file:///absolute images follow the existing absolute-file preview
        // path. Never allow file: itself as a browser image scheme.
        if (attr?.toLowerCase() !== "href" && /^file:\/\/$/i.test(host)) return prefix;
        return normalizeRemoteAddress(host) ? prefix + "http://" + host : full;
      }));
}

function blockNative(event: SyntheticEvent) {
  event.preventDefault();
  event.stopPropagation();
}

// Never emit a navigable href for an address belonging to another machine.
// The native context menu, modified clicks and drag/drop must not bypass
// consent. Render a link (not a nested button) with keyboard activation.
export function RemoteMarkdownLink({ target, source, className = "md-link", file, onJump, children }: {
  target: string;
  source: RemoteLinkSource;
  className?: string;
  file?: boolean;
  onJump?: () => void;
  children: ReactNode;
}) {
  const activate = (event: MouseEvent | KeyboardEvent) => {
    blockNative(event);
    if (onJump) onJump();
    else if (file) openRemoteSourceFile(source, target);
    else openChatOrDocUrl(target, { source, event });
  };
  return (
    <a className={className} role="link" tabIndex={0} draggable={false}
      title={onJump ? "跳至文档位置" : file ? "打开来源设备上的文件" : REMOTE_LINK_HINT}
      onClick={event => event.button === 0 ? activate(event) : blockNative(event)}
      onMouseDown={event => { if (event.button !== 0) blockNative(event); }}
      onAuxClick={blockNative} onContextMenu={blockNative} onDragStart={blockNative}
      onKeyDown={event => {
        if (event.key === "Enter" || event.key === " ") {
          if (event.repeat) blockNative(event);
          else activate(event);
        }
      }}>
      {children}
    </a>
  );
}

function remoteTextRuns(
  text: string, source: RemoteLinkSource, hits: AddressHits,
  plain: (part: string, start: number) => ReactNode = part => part,
  linked: (part: string, start: number) => ReactNode = part => part,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const { start, end, raw } of hits) {
    if (start > cursor) nodes.push(<Fragment key={cursor}>{plain(text.slice(cursor, start), cursor)}</Fragment>);
    nodes.push(
      <RemoteMarkdownLink key={start} target={raw} source={source}>
        {linked(text.slice(start, end), start)}
      </RemoteMarkdownLink>,
    );
    cursor = end;
  }
  if (cursor < text.length) nodes.push(<Fragment key={cursor}>{plain(text.slice(cursor), cursor)}</Fragment>);
  return nodes;
}

export function renderRemoteInlineCode(text: string, source: RemoteLinkSource, key: string): ReactNode {
  const hits = findRemoteAddresses(text);
  if (!hits.length) return null;
  if (hits.length === 1 && hits[0]!.start === 0 && hits[0]!.end === text.length) {
    return (
      <RemoteMarkdownLink key={key} target={hits[0]!.raw} source={source} className="md-link md-code-link">
        <code className="md-code">{text}</code>
      </RemoteMarkdownLink>
    );
  }
  return <code key={key} className="md-code">{remoteTextRuns(text, source, hits)}</code>;
}

// Split the existing syntax tokens only at address boundaries. This keeps
// multi-line lexical state, copy text and one focus target per URL intact.
function RemoteCodeBlock({ code, language, hits, source }: {
  code: string; language: string; hits: AddressHits; source: RemoteLinkSource;
}) {
  const lang = detectCodeLanguage(language);
  const lines = useMemo(() => tokenizeCodeLines(code.split("\n"), lang), [code, lang]);
  let row = 0, column = 0, consumed = 0;
  function syntax(part: string, start: number) {
    const nodes: ReactNode[] = [];
    let pos = 0;
    while (pos < part.length) {
      const token = lines[row]?.[column];
      if (!token) {
        nodes.push("\n");
        row++;
        column = 0;
        pos++;
        continue;
      }
      const len = Math.min(part.length - pos, token.text.length - consumed);
      const value = part.slice(pos, pos + len);
      if (len) nodes.push(token.kind === "plain" ? value :
        <span key={start + pos} className={`tok-${token.kind}`}>{value}</span>);
      consumed += len;
      pos += len;
      if (consumed === token.text.length) { column++; consumed = 0; }
    }
    return nodes;
  }
  return <pre className="md-pre mono" data-lang={lang}>{remoteTextRuns(code, source, hits, syntax, syntax)}</pre>;
}

// Only literal web addresses. URL() alone would normalize controls,
// power-user placeholders and credential-like forms into other destinations.
const SCHEME = /https?:\/\//i;
export function literalWebAddress(text: string): string | null {
  const scheme = /^https?:\/\/([^/?#]+)/i.exec(text);
  if (!scheme || scheme[1]!.includes("@") || SCHEME.test(text.slice(scheme[0].indexOf(":") + 3)) ||
      /[\s\p{Cc}\p{Cf}\\"<>{}`…]/u.test(text) || text.includes("...") || !isSafeLinkUrl(text)) return null;
  try {
    const url = new URL(text);
    return url.hostname && !url.username && !url.password ? text : null;
  } catch {
    return null;
  }
}

// A plain URL, a GET request or a labelled/quoted value is unambiguous.
// Avoid a catch-all URL regexp over source lines: long runs of spaces in
// code must not backtrack, read-only samples must not become commands.
function addressLine(line: string, start: number, validate = literalWebAddress) {
  let label = line.slice(0, start).trim();
  let value = line.slice(start).trimEnd();
  const quote = label.at(-1);
  if (quote === "'" || quote === '"' || quote === "<") {
    label = label.slice(0, -1).trimEnd();
    if (/[,;]$/.test(value)) value = value.slice(0, -1).trimEnd();
    if (!value.endsWith(quote === "<" ? ">" : quote)) return null;
    value = value.slice(0, -1);
  }
  if (label && label !== "GET") {
    if (!/[:=：]$/.test(label)) return null;
    const key = label.slice(0, -1).trim();
    if (!/^(?:[\p{L}\p{N}_.$ -]+|"[\w.-]+"|'[\w.-]+')$/u.test(key)) return null;
  }
  return validate(value);
}

export function singleCodeAddress(code: string): string | null {
  let found: string | null = null;
  for (const line of code.split("\n")) {
    const start = line.search(SCHEME);
    if (start < 0) continue;
    const url = addressLine(line, start);
    if (!url || (found && found !== url)) return null;
    found = url;
  }
  return found;
}

function singleRemoteAddress(code: string, hits: AddressHits) {
  if (hits.length !== 1) return null;
  const { start } = hits[0]!;
  const from = code.lastIndexOf("\n", start) + 1;
  const end = code.indexOf("\n", start);
  return addressLine(code.slice(from, end < 0 ? undefined : end), start - from, normalizeRemoteAddress);
}

function openCodeLink(event: MouseEvent<HTMLElement>, url: string, source: RemoteLinkSource | null = null) {
  event.preventDefault();
  event.stopPropagation();
  openChatOrDocUrl(url, { event, source });
}

export function CodeLink({ href }: { href: string }) {
  const source = useRemoteLinkSource();
  if (source) return renderRemoteInlineCode(href, source, "code") ?? <code className="md-code">{href}</code>;
  return (
    <a href={href} className="md-link md-code-link"
       title={IN_APP_LINK_TITLE_HINT} onClick={event => openCodeLink(event, href)}>
      <code className="md-code">{href}</code>
    </a>
  );
}

export function StandardCodeFence({ lang, code, active }: { lang: string; code: string; active: boolean }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const source = useRemoteLinkSource();
  const hits = useMemo(() => source && !active ? findRemoteAddresses(code) : [], [active, code, source]);
  const href = useMemo(() => active ? null : source ? singleRemoteAddress(code, hits) : singleCodeAddress(code),
    [active, code, hits, source]);
  return (
    <div className="md-pre-wrap">
      <div className="md-pre-head">
        <span className="md-pre-lang mono" title={source ? undefined : lang || undefined}>{lang || "text"}</span>
        {href && (
          <button type="button" className="md-pre-open" title={source ? REMOTE_LINK_HINT : href + "\n" + IN_APP_LINK_TITLE_HINT}
            onClick={event => openCodeLink(event, href, source)}>
            <ArrowUpRight size={13} aria-hidden />
            <span>打开链接</span>
          </button>
        )}
        <button
          type="button"
          className={`md-pre-copy${copyFailed ? " is-copy-failed" : ""}`}
          aria-label="复制代码"
          title={copied ? "已复制代码" : copyFailed ? "复制失败，点击重试" : "复制代码"}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => {
            void copyToClipboard(code)
              .then((ok) => Boolean(ok))
              .catch(() => false)
              .then((ok) => {
                setCopied(ok);
                setCopyFailed(!ok);
                window.setTimeout(() => {
                  setCopied(false);
                  setCopyFailed(false);
                }, ok ? 1400 : 2400);
              });
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : copyFailed ? "复制失败" : "复制"}</span>
        </button>
      </div>
      {source && hits.length ? <RemoteCodeBlock code={code} language={lang} hits={hits} source={source} />
        : <HighlightedCodeBlock code={code} language={lang} className="md-pre mono" />}
    </div>
  );
}

export function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function splitCompactFilePathLabel(raw: string): { base: string; dir: string } | null {
  const clean = raw.trim();
  if (!clean.includes("/") && !clean.includes("\\")) return null;
  // Preserve line/col suffix (e.g. `:42` or `:42:8`) with the filename
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return null;
  const base = parts[parts.length - 1]!;
  if (clean.length <= 30 && parts.length <= 2) return null;
  const parent = parts[parts.length - 2] || "";
  const dir = parts.length > 2 ? `…/${parent}` : parent;
  return { base, dir };
}

export function renderFileChip(
  target: string,
  label: ReactNode,
  key: string | number,
  onOpenFile: ((target: string) => void) | undefined,
  asLink = false,
  source?: RemoteLinkSource | null,
): ReactNode {
  const cleanTarget = target.trim();
  const handleOpen = (e: { preventDefault: () => void; stopPropagation: () => void }) => {
    e.preventDefault();
    e.stopPropagation();
    if (source) openRemoteSourceFile(source, cleanTarget);
    else onOpenFile?.(cleanTarget);
  };
  if (asLink && source) {
    return (
      <RemoteMarkdownLink key={key} target={cleanTarget} source={source} file className="md-file-link">
        {label}
      </RemoteMarkdownLink>
    );
  }
  if (asLink) {
    return (
      <a
        key={key}
        href={cleanTarget}
        className="md-file-link"
        title={`点击打开 ${cleanTarget}`}
        onClick={handleOpen}
        onContextMenu={(e) => {
          if (!e.ctrlKey) return;
          handleOpen(e);
        }}
      >
        {label}
      </a>
    );
  }
  const compact = typeof label === "string" ? splitCompactFilePathLabel(label) : null;
  return (
    <code
      key={key}
      role="link"
      tabIndex={0}
      className="md-code md-file-chip"
      data-full-path={cleanTarget}
      title={source ? "打开来源设备上的文件" : `点击打开 ${cleanTarget}`}
      onClick={handleOpen}
      onContextMenu={(e) => {
        if (!e.ctrlKey) return;
        handleOpen(e);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          handleOpen(e);
        }
      }}
    >
      <FileText size={11} className="md-file-chip-ic" />
      {compact ? (
        <span className="md-file-chip-body">
          <span className="md-file-chip-name">{compact.base}</span>
          {compact.dir ? <span className="md-file-chip-dir">{compact.dir}</span> : null}
        </span>
      ) : (
        <span className="md-file-chip-name">{label}</span>
      )}
    </code>
  );
}

const PLAIN_TOKEN_RE =
  /(file:\/\/[^\s<>"'`)\],;!?，。！？；：、）】》」』]+|https?:\/\/[^\s<>"'`)\]，。！？；：、）】》」』]+|(?:~\/|\/(?:Users|home|private\/tmp|tmp|var|opt|etc|Volumes|mnt|srv|data|workspace)\/|[A-Za-z]:\\)[^\s<>"'`)\],;!?，。！？；：、）】》」』]+)/g;

function trimTrailingSentenceDot(token: string): { core: string; trail: string } {
  let end = token.length;
  while (end > 2 && token[end - 1] === ".") {
    end -= 1;
  }
  return { core: token.slice(0, end), trail: token.slice(end) };
}

export function renderPlainText(
  text: string, keyPrefix: string, onOpenFile?: (target: string) => void, insideAnchor = false,
  source?: RemoteLinkSource | null,
): ReactNode {
  if (!text) return null;
  if (insideAnchor) return text;
  if (source) {
    const hits = findRemoteAddresses(text);
    if (hits.length) return remoteTextRuns(text, source, hits, (part, offset) =>
      renderTokens(part, keyPrefix + offset, onOpenFile, source));
  }
  return renderTokens(text, keyPrefix, onOpenFile, source);
}

function renderTokens(
  text: string, keyPrefix: string, onOpenFile?: (target: string) => void, source?: RemoteLinkSource | null,
): ReactNode {
  if (!text.includes("://") && !text.includes("/") && !text.includes("~/") && !text.includes("\\")) return text;

  const out: ReactNode[] = [];
  let last = 0;
  let idx = 0;
  PLAIN_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PLAIN_TOKEN_RE.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const rawMatch = m[0]!;
    const { core: full, trail } = trimTrailingSentenceDot(rawMatch);
    if (/^file:\/\//i.test(full)) {
      if (source || onOpenFile) {
        const display = full.split("/").filter(Boolean).pop() || full;
        out.push(renderFileChip(full, decodeURIComponentSafe(display), `${keyPrefix}-f-${idx++}`, onOpenFile, true, source));
      } else {
        out.push(full);
      }
    } else if (/^https?:\/\//i.test(full)) {
      // Rejected or incomplete remote addresses never fall back to a local href.
      out.push(source ? full :
        <a key={`${keyPrefix}-u-${idx++}`} href={full} className="md-link" title={IN_APP_LINK_TITLE_HINT}
          onClick={(e) => { e.preventDefault(); openChatOrDocUrl(full, { event: e }); }}>
          {full}
        </a>,
      );
    } else if ((source || onOpenFile) && looksLikeClickableFilePath(full)) {
      out.push(renderFileChip(full, full, `${keyPrefix}-p-${idx++}`, onOpenFile, false, source));
    } else {
      out.push(full);
    }
    if (trail) out.push(trail);
    last = m.index + rawMatch.length;
  }
  if (last === 0) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}
