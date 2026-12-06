/**
 * Converts common HTML tags & entities embedded in Markdown documents (READMEs,
 * docs, assistant replies) into clean CommonMark/GFM Markdown for React Native
 * rendering, while strictly preserving fenced code blocks, inline code spans,
 * and TypeScript/Rust/Java generics (`Array<string>`, `Map<K, V>`, `Result<T, E>`).
 *
 * Pure module (zero React Native runtime imports) for direct Node unit testing.
 */

const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|file\s*:?\s*javascript|data\s*:\s*text\/html):/i;
const SAFE_IMG_DATA_RE = /^data:image\/(?:png|gif|jpe?g|webp|bmp|avif);/i;
const DANGEROUS_BLOCK_TAG_RE =
  /<(script|style|iframe|object|embed|applet|svg|math|form|textarea|select|button|noscript|template|noframes|xmp|base|meta|link|frame|frameset)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const DANGEROUS_SINGLE_TAG_RE =
  /<\/?(?:script|style|iframe|object|embed|applet|svg|math|form|input|textarea|select|button|noscript|template|noframes|xmp|base|meta|link|frame|frameset)\b[^>]*\/?>/gi;
const DANGEROUS_UNCLOSED_TAG_RE =
  /<(?:script|style|iframe|object|embed|svg|math|form)\b[\s\S]*$/i;

export interface NormalizeMarkdownHtmlOptions {
  /** Selects `(prefers-color-scheme: dark)` vs `light` `<source>` inside `<picture>`. */
  dark?: boolean;
}

export type MarkdownDetailsSegment =
  | { kind: "markdown"; text: string }
  | { kind: "details"; summary: string; body: string; defaultOpen: boolean };

export type GitHubAlertKind = "note" | "tip" | "important" | "warning" | "caution";

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
  rarr: "→",
  larr: "←",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  middot: "·",
  bull: "•",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

const KNOWN_HTML_TAGS = new Set([
  "a",
  "abbr",
  "article",
  "aside",
  "b",
  "big",
  "blockquote",
  "br",
  "caption",
  "center",
  "cite",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "details",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "font",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "label",
  "li",
  "main",
  "mark",
  "nav",
  "ol",
  "p",
  "picture",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "section",
  "small",
  "source",
  "span",
  "strike",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "tt",
  "u",
  "ul",
  "var",
  "wbr",
]);

const SINGLE_LETTER_HTML_TAGS = new Set(["a", "b", "i", "p", "q", "s", "u"]);
const IDENT_CHAR_RE = /[A-Za-z0-9_$:]/;

/** Decodes common HTML named and numeric character references safely. */
export function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,12});/g, (full, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X"
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
      if (
        !Number.isFinite(code) ||
        code < 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff) ||
        (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
        code === 0x7f
      ) {
        return full;
      }
      return String.fromCodePoint(code);
    }
    const mapped = NAMED_ENTITIES[body.toLowerCase()];
    return mapped !== undefined ? mapped : full;
  });
}

function isSafeHref(raw: string): boolean {
  const s = decodeHtmlEntities(raw).replace(/[\u0000-\u0020]+/g, "");
  if (!s) return false;
  if (UNSAFE_SCHEME_RE.test(s)) return false;
  if (/^data:/i.test(s)) return false;
  return true;
}

function isSafeImgSrc(raw: string): boolean {
  const s = decodeHtmlEntities(raw).replace(/[\u0000-\u0020]+/g, "");
  if (!s) return false;
  if (UNSAFE_SCHEME_RE.test(s)) return false;
  if (/^data:/i.test(s)) return SAFE_IMG_DATA_RE.test(s);
  return true;
}

/** Validates that a raw tag-attribute string looks like HTML attributes (not generic type args like `, E` or `| B`). */
function looksLikeHtmlAttrs(attrs: string, tagName?: string): boolean {
  const trimmed = attrs.trim();
  if (!trimmed || trimmed === "/") return true;
  let i = 0;
  const n = trimmed.length;
  let bareWordCount = 0;
  while (i < n) {
    while (i < n && /\s/.test(trimmed[i]!)) i++;
    if (i >= n) break;
    if (trimmed[i] === "/" && i === n - 1) break;
    // Attribute name must start with ASCII letter / `_` / `:` (rejects `,`, `|`, `[`, `]`, `::`)
    if (!/[A-Za-z_:]/.test(trimmed[i]!)) return false;
    const nameStart = i;
    while (i < n && /[A-Za-z0-9_.:-]/.test(trimmed[i]!)) i++;
    const attrName = trimmed.slice(nameStart, i);
    if (attrName.includes("::")) return false;
    while (i < n && /\s/.test(trimmed[i]!)) i++;
    if (i < n && trimmed[i] === "=") {
      i++;
      while (i < n && /\s/.test(trimmed[i]!)) i++;
      if (i >= n) return false;
      const q = trimmed[i]!;
      if (q === '"' || q === "'") {
        i++;
        const close = trimmed.indexOf(q, i);
        if (close < 0) return false;
        i = close + 1;
      } else {
        const start = i;
        while (i < n && !/[\s"'=<>`,|[\]]/.test(trimmed[i]!)) i++;
        if (i === start) return false;
      }
    } else {
      bareWordCount++;
      if (tagName && SINGLE_LETTER_HTML_TAGS.has(tagName) && bareWordCount >= 2) {
        return false;
      }
    }
  }
  return true;
}

function readHtmlAttr(attrs: string, name: string): string | null {
  const target = name.toLowerCase();
  let i = 0;
  const n = attrs.length;
  while (i < n) {
    while (i < n && /\s/.test(attrs[i]!)) i++;
    if (i >= n || attrs[i] === "/") break;
    const nameStart = i;
    while (i < n && /[A-Za-z0-9_.:-]/.test(attrs[i]!)) i++;
    const key = attrs.slice(nameStart, i).toLowerCase();
    while (i < n && /\s/.test(attrs[i]!)) i++;
    let val = "";
    if (i < n && attrs[i] === "=") {
      i++;
      while (i < n && /\s/.test(attrs[i]!)) i++;
      if (i < n && (attrs[i] === '"' || attrs[i] === "'")) {
        const q = attrs[i]!;
        i++;
        const close = attrs.indexOf(q, i);
        if (close < 0) break;
        val = attrs.slice(i, close);
        i = close + 1;
      } else {
        const valStart = i;
        while (i < n && !/[\s"'=<>`]/.test(attrs[i]!)) i++;
        val = attrs.slice(valStart, i);
      }
    } else if (!key) {
      i++;
      continue;
    }
    if (key === target) return val;
  }
  return null;
}

function wrapInlineCode(content: string): string {
  const clean = content.replace(/\r?\n/g, " ");
  let maxTicks = 0;
  let cur = 0;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === "`") {
      cur++;
      if (cur > maxTicks) maxTicks = cur;
    } else {
      cur = 0;
    }
  }
  const fence = "`".repeat(maxTicks + 1);
  const needsPad = clean.startsWith("`") || clean.endsWith("`") || (clean.startsWith(" ") && clean.endsWith(" ") && clean.trim().length > 0);
  return needsPad ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function wrapCodeFence(content: string, lang = ""): string {
  let body = content.replace(/\r\n/g, "\n");
  if (body.startsWith("\n")) body = body.slice(1);
  if (body.endsWith("\n")) body = body.slice(0, -1);
  let maxTicks = 2;
  const matches = body.match(/`{3,}/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxTicks) maxTicks = m.length;
    }
  }
  const fence = "`".repeat(maxTicks + 1);
  const safeLang = lang.replace(/[^A-Za-z0-9_+#.-]/g, "");
  return `${fence}${safeLang}\n${body}\n${fence}`;
}

function wrapEmphasis(inner: string, marker: "**" | "*" | "~~"): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
  const lead = m?.[1] ?? "";
  const core = m?.[2] ?? "";
  const trail = m?.[3] ?? "";
  if (!core) return lead + trail;
  return `${lead}${marker}${core}${marker}${trail}`;
}

interface PlaceholderStore {
  sentinel: string;
  items: string[];
  save: (value: string) => string;
  restoreAll: (text: string) => string;
  getTokenIndex: (token: string) => number;
}

function createPlaceholderStore(src: string): PlaceholderStore {
  let sentinel = "\uE000HP_MD";
  while (src.includes(sentinel)) sentinel += "_";
  const items: string[] = [];
  const tokenRe = new RegExp(`${sentinel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)\uE001`, "g");
  return {
    sentinel,
    items,
    save(value: string): string {
      const idx = items.length;
      items.push(value);
      return `${sentinel}:${idx}\uE001`;
    },
    restoreAll(text: string): string {
      let cur = text;
      for (let pass = 0; pass < 6; pass++) {
        if (!cur.includes(sentinel)) break;
        const next = cur.replace(tokenRe, (_, idxStr: string) => items[Number(idxStr)] ?? "");
        if (next === cur) break;
        cur = next;
      }
      return cur;
    },
    getTokenIndex(token: string): number {
      if (!token.startsWith(`${sentinel}:`) || !token.endsWith("\uE001")) return -1;
      const n = Number(token.slice(sentinel.length + 1, -1));
      return Number.isInteger(n) && n >= 0 && n < items.length ? n : -1;
    },
  };
}

/** Protects CommonMark fenced code blocks (backticks and tildes) with placeholders. */
function protectFencedCodeBlocks(src: string, store: PlaceholderStore): string {
  const lines = src.split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let buf: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fenceChar) {
      if (m) {
        const ticks = m[1]!;
        const rest = m[2] ?? "";
        if (ticks[0] !== "`" || !rest.includes("`")) {
          fenceChar = ticks[0]!;
          fenceLen = ticks.length;
          buf = [line];
          continue;
        }
      }
      out.push(line);
    } else {
      buf.push(line);
      if (m && m[1]![0] === fenceChar && m[1]!.length >= fenceLen && (m[2] ?? "").trim() === "") {
        out.push(store.save(buf.join("\n")));
        fenceChar = "";
        fenceLen = 0;
        buf = [];
      }
    }
  }
  if (fenceChar && buf.length > 0) {
    out.push(store.save(buf.join("\n")));
  }
  return out.join("\n");
}

/** Protects inline backtick code spans without crossing paragraph breaks. */
function protectInlineCodeSpans(src: string, store: PlaceholderStore): string {
  if (!src.includes("`")) return src;
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    if (src[i] !== "`") {
      const next = src.indexOf("`", i);
      if (next < 0) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, next);
      i = next;
      continue;
    }
    let j = i;
    while (j < n && src[j] === "`") j++;
    const tickLen = j - i;
    const closer = "`".repeat(tickLen);
    // Search for an exact-length closing backtick run before a blank line.
    let k = j;
    let found = -1;
    while (k < n) {
      if (src[k] === "\n" && src[k + 1] === "\n") break;
      if (src[k] === "`") {
        let e = k;
        while (e < n && src[e] === "`") e++;
        if (e - k === tickLen) {
          found = e;
          break;
        }
        k = e;
        continue;
      }
      k++;
    }
    if (found > 0) {
      out += store.save(src.slice(i, found));
      i = found;
    } else {
      out += closer;
      i = j;
    }
  }
  return out;
}

interface TagMatch {
  start: number;
  end: number;
  name: string;
  attrs: string;
  closing: boolean;
  selfClosing: boolean;
}

/** Scans the next syntactically valid HTML tag starting at or after `fromIndex` in O(n). */
function findNextHtmlTag(src: string, fromIndex: number, allowedNames: ReadonlySet<string>): TagMatch | null {
  const n = src.length;
  let pos = fromIndex;
  while (pos < n) {
    const lt = src.indexOf("<", pos);
    if (lt < 0 || lt + 2 >= n) return null;

    let i = lt + 1;
    let closing = false;
    if (src[i] === "/") {
      closing = true;
      i++;
    }
    if (i >= n || !/[A-Za-z]/.test(src[i]!)) {
      pos = lt + 1;
      continue;
    }
    const nameStart = i;
    while (i < n && /[A-Za-z0-9]/.test(src[i]!)) i++;
    const name = src.slice(nameStart, i).toLowerCase();
    if (!allowedNames.has(name)) {
      pos = lt + 1;
      continue;
    }
    // Single-letter tags attached directly after an identifier (`Vec<P>`, `Option<I>`, `Result<B, E>`)
    // are generics, not HTML.
    if (!closing && SINGLE_LETTER_HTML_TAGS.has(name) && lt > 0 && IDENT_CHAR_RE.test(src[lt - 1]!)) {
      pos = lt + 1;
      continue;
    }
    // Next char must be whitespace, `>`, or `/`
    if (i >= n || !/[\s>/]/.test(src[i]!)) {
      pos = lt + 1;
      continue;
    }

    // Scan to closing `>`, respecting quoted attribute values and bounding tag length
    const attrStart = i;
    const limit = Math.min(n, lt + 2048);
    let quote = "";
    let gt = -1;
    while (i < limit) {
      const ch = src[i]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "<") {
        // Unclosed `<` before another tag — reject this candidate
        break;
      } else if (ch === ">") {
        gt = i;
        break;
      }
      i++;
    }
    if (gt < 0) {
      pos = lt + 1;
      continue;
    }

    const rawAttrs = src.slice(attrStart, gt);
    if (closing) {
      if (rawAttrs.trim().length > 0) {
        pos = lt + 1;
        continue;
      }
      return { start: lt, end: gt + 1, name, attrs: "", closing: true, selfClosing: false };
    }

    if (!looksLikeHtmlAttrs(rawAttrs, name)) {
      pos = lt + 1;
      continue;
    }
    const trimmed = rawAttrs.trimEnd();
    const selfClosing = trimmed.endsWith("/");
    const attrs = selfClosing ? trimmed.slice(0, -1) : rawAttrs;
    return { start: lt, end: gt + 1, name, attrs, closing: false, selfClosing };
  }
  return null;
}

/**
 * Replaces innermost matching pairs of any tag in `tagSet` from inside out (bounded depth).
 * Safe against nested tags of the same kind (`<div><div>...</div></div>`) and O(n) per pass.
 */
function replacePairedTags(
  src: string,
  tagSet: ReadonlySet<string>,
  render: (name: string, attrs: string, inner: string) => string,
  maxPasses = 8,
): string {
  let cur = src;
  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false;
    let out = "";
    let cursor = 0;
    const stack: TagMatch[] = [];
    let scan = 0;

    while (scan < cur.length) {
      const tag = findNextHtmlTag(cur, scan, tagSet);
      if (!tag) break;
      scan = tag.end;
      if (tag.selfClosing) continue;
      if (!tag.closing) {
        stack.push(tag);
        continue;
      }
      // Find nearest matching open tag on the stack
      let matchIdx = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.name === tag.name) {
          matchIdx = k;
          break;
        }
      }
      if (matchIdx < 0) continue;
      const open = stack[matchIdx]!;
      stack.length = matchIdx;
      // Only replace if this span is after our current output cursor (non-overlapping innermost)
      if (open.start < cursor) continue;
      const inner = cur.slice(open.end, tag.start);
      // Skip if inner still contains a nested open tag of the same set (wait for inner to close first)
      if (stack.length > 0 && open.start < stack[stack.length - 1]!.start) continue;
      out += cur.slice(cursor, open.start);
      out += render(open.name, open.attrs, inner);
      cursor = tag.end;
      changed = true;
    }

    if (!changed) break;
    out += cur.slice(cursor);
    cur = out;
  }
  return cur;
}

function replaceSingleTags(
  src: string,
  tagSet: ReadonlySet<string>,
  render: (tag: TagMatch) => string,
): string {
  let out = "";
  let cursor = 0;
  let scan = 0;
  while (scan < src.length) {
    const tag = findNextHtmlTag(src, scan, tagSet);
    if (!tag) break;
    scan = tag.end;
    if (tag.closing) continue;
    out += src.slice(cursor, tag.start);
    out += render(tag);
    cursor = tag.end;
  }
  return cursor === 0 ? src : out + src.slice(cursor);
}

function convertInlineForCell(raw: string, store: PlaceholderStore): string {
  let s = raw;
  s = convertInlineHtml(s, store);
  s = stripStrayHtmlTags(s);
  s = decodeHtmlEntities(s);
  s = store.restoreAll(s);
  s = s.replace(/\s*\n+\s*/g, " ").trim();
  return s.replace(/\|/g, "\\|");
}

function convertHtmlTable(inner: string, store: PlaceholderStore): string {
  const rows: Array<{ cells: string[]; aligns: string[]; isHeader: boolean }> = [];
  const rowTags = new Set(["tr"]);
  const cellTags = new Set(["th", "td"]);

  replacePairedTags(
    inner,
    rowTags,
    (_name, _attrs, rowInner) => {
      const cells: string[] = [];
      const aligns: string[] = [];
      let thCount = 0;
      replacePairedTags(
        rowInner,
        cellTags,
        (cellName, cellAttrs, cellInner) => {
          if (cellName === "th") thCount++;
          const alignRaw = (readHtmlAttr(cellAttrs, "align") ?? "").trim().toLowerCase();
          aligns.push(alignRaw);
          // Convert `<br>` inside table cells to a clean space separator before inline conversion
          const cellPrepared = cellInner.replace(/<br\s*\/?>/gi, " ");
          cells.push(convertInlineForCell(cellPrepared, store));
          const colspanRaw = Number.parseInt(readHtmlAttr(cellAttrs, "colspan") ?? "1", 10);
          const colspan = Number.isFinite(colspanRaw) && colspanRaw > 1 ? Math.min(colspanRaw, 20) : 1;
          for (let span = 1; span < colspan; span++) {
            cells.push("");
            aligns.push(alignRaw);
          }
          return "";
        },
        2,
      );
      if (cells.length > 0) {
        rows.push({ cells, aligns, isHeader: thCount === cells.length });
      }
      return "";
    },
    2,
  );

  if (rows.length === 0) return "";
  const colCount = rows.reduce((max, r) => Math.max(max, r.cells.length), 0);
  if (colCount === 0) return "";

  const header = rows[0]!;
  const padCells = (cells: string[]) => {
    const copy = [...cells];
    while (copy.length < colCount) copy.push("");
    return `| ${copy.join(" | ")} |`;
  };
  const sep = Array.from({ length: colCount }, (_, idx) => {
    const a = header.aligns[idx] || rows[1]?.aligns[idx] || "";
    if (a === "center") return ":---:";
    if (a === "right") return "---:";
    if (a === "left") return ":---";
    return "---";
  });

  const mdRows = [padCells(header.cells), `| ${sep.join(" | ")} |`];
  for (let i = 1; i < rows.length; i++) {
    mdRows.push(padCells(rows[i]!.cells));
  }
  return `\n\n${mdRows.join("\n")}\n\n`;
}

function convertHtmlList(kind: "ul" | "ol", attrs: string, inner: string): string {
  const startAttr = kind === "ol" ? Number(readHtmlAttr(attrs, "start") ?? "1") : 1;
  let index = Number.isFinite(startAttr) && startAttr >= 0 ? Math.trunc(startAttr) : 1;
  const items: string[] = [];

  // Extract top-level <li> items inside this already-innermost list
  const liTagSet = new Set(["li"]);
  replacePairedTags(
    inner,
    liTagSet,
    (_name, _liAttrs, liInner) => {
      const cleaned = liInner
        .replace(/^\s*\n+|\n+\s*$/g, "")
        .replace(/\n{2,}(?=(?:[-*+]|\d+\.) )/g, "\n")
        .trim();
      if (!cleaned) return "";
      const prefix = kind === "ol" ? `${index++}. ` : "- ";
      const indent = " ".repeat(prefix.length);
      const lines = cleaned.split("\n");
      const formatted = lines
        .map((line, i) => (i === 0 ? `${prefix}${line.trimStart()}` : line.trim() ? `${indent}${line}` : ""))
        .join("\n");
      items.push(formatted);
      return "";
    },
    2,
  );

  if (items.length === 0) return inner.trim() ? `\n\n${inner.trim()}\n\n` : "";
  return `\n\n${items.join("\n")}\n\n`;
}

function convertInlineHtml(src: string, store: PlaceholderStore): string {
  let s = src;

  // <code> and <kbd> -> inline code span protected from subsequent passes
  s = replacePairedTags(
    s,
    new Set(["code", "kbd", "samp", "tt"]),
    (_name, _attrs, inner) => {
      const text = decodeHtmlEntities(stripStrayHtmlTags(inner));
      return store.save(wrapInlineCode(text));
    },
    4,
  );

  // <img src="..." alt="..." /> -> ![alt](src) (before <a> so linked badges work!)
  s = replaceSingleTags(s, new Set(["img"]), (tag) => {
    const srcAttr = readHtmlAttr(tag.attrs, "src");
    const altAttr = decodeHtmlEntities(readHtmlAttr(tag.attrs, "alt") ?? "").replace(/[\r\n]+/g, " ").trim();
    if (!srcAttr || !isSafeImgSrc(srcAttr)) {
      return altAttr;
    }
    const cleanSrc = decodeHtmlEntities(srcAttr).trim();
    return `![${altAttr}](${cleanSrc})`;
  });

  // <a href="...">label</a> -> [label](href)
  s = replacePairedTags(
    s,
    new Set(["a"]),
    (_name, attrs, inner) => {
      const href = readHtmlAttr(attrs, "href");
      const cleanInner = inner.replace(/\s*\n+\s*/g, " ").trim();
      if (!href || !isSafeHref(href)) return cleanInner;
      const cleanHref = decodeHtmlEntities(href).trim();
      return `[${cleanInner || cleanHref}](${cleanHref})`;
    },
    4,
  );

  // Bold, italic, strikethrough
  s = replacePairedTags(s, new Set(["b", "strong"]), (_n, _a, inner) => wrapEmphasis(inner, "**"), 4);
  s = replacePairedTags(s, new Set(["i", "em", "cite"]), (_n, _a, inner) => wrapEmphasis(inner, "*"), 4);
  s = replacePairedTags(s, new Set(["s", "del", "strike"]), (_n, _a, inner) => wrapEmphasis(inner, "~~"), 4);

  // Underline & inline wrappers -> clean text
  s = replacePairedTags(
    s,
    new Set(["u", "ins", "mark", "span", "font", "small", "big", "sub", "sup", "abbr", "time", "label", "dfn", "var", "q", "ruby", "rb", "rt", "rp"]),
    (_n, _a, inner) => inner,
    6,
  );

  // <br> -> CommonMark hard break
  s = replaceSingleTags(s, new Set(["br"]), () => "  \n");
  s = replaceSingleTags(s, new Set(["wbr"]), () => "");

  return s;
}

function convertPictureBlock(inner: string, dark: boolean): string {
  const targetScheme = dark ? "dark" : "light";
  let preferredSrc: string | null = null;
  let fallbackSrc: string | null = null;
  let alt = "";

  replaceSingleTags(inner, new Set(["source", "img"]), (tag) => {
    if (tag.name === "source") {
      const media = (readHtmlAttr(tag.attrs, "media") ?? "").toLowerCase();
      const srcset = readHtmlAttr(tag.attrs, "srcset") ?? "";
      const firstUrl = srcset.trim().split(",")[0]?.trim().split(/\s+/)[0] ?? "";
      if (firstUrl && isSafeImgSrc(firstUrl)) {
        if (media.includes(`prefers-color-scheme: ${targetScheme}`) || !media) {
          if (!preferredSrc) preferredSrc = decodeHtmlEntities(firstUrl).trim();
        }
      }
    } else if (tag.name === "img") {
      const srcAttr = readHtmlAttr(tag.attrs, "src");
      alt = decodeHtmlEntities(readHtmlAttr(tag.attrs, "alt") ?? "").replace(/[\r\n]+/g, " ").trim();
      if (srcAttr && isSafeImgSrc(srcAttr)) {
        fallbackSrc = decodeHtmlEntities(srcAttr).trim();
      }
    }
    return "";
  });

  const chosen = preferredSrc ?? fallbackSrc;
  if (!chosen) return alt;
  return `\n\n![${alt}](${chosen})\n\n`;
}

/**
 * Strips stray / unmatched known HTML wrapper tags while preserving non-HTML angle
 * brackets (`Array<string>`, `Map<K, V>`, `Result<T, E>`, `a < b && c > d`).
 */
export function stripStrayHtmlTags(input: string): string {
  if (!input || !input.includes("<")) return input;
  let s = input;
  if (/<(?:script|style|iframe|object|embed|applet|svg|math|form|input|textarea|select|button|noscript|template|noframes|xmp|base|meta|link|frame|frameset)\b/i.test(s)) {
    s = s.replace(DANGEROUS_BLOCK_TAG_RE, "");
    s = s.replace(DANGEROUS_SINGLE_TAG_RE, "");
    s = s.replace(DANGEROUS_UNCLOSED_TAG_RE, "");
  }
  let out = "";
  let cursor = 0;
  let scan = 0;
  while (scan < s.length) {
    const tag = findNextHtmlTag(s, scan, KNOWN_HTML_TAGS);
    if (!tag) break;
    scan = tag.end;
    out += s.slice(cursor, tag.start);
    if (tag.name === "br" && !tag.closing) out += "\n";
    else if (tag.name === "hr" && !tag.closing) out += "\n---\n";
    cursor = tag.end;
  }
  return cursor === 0 ? s : out + s.slice(cursor);
}

/**
 * Splits top-level `<details><summary>...</summary>...</details>` blocks outside fenced code
 * so React Native can render interactive collapsible disclosure cards.
 */
export function splitMarkdownDetailsBlocks(src: string): MarkdownDetailsSegment[] {
  if (!src || !/<details\b/i.test(src)) {
    return [{ kind: "markdown", text: src }];
  }
  const store = createPlaceholderStore(src);
  const protectedSrc = protectFencedCodeBlocks(src, store);
  const segments: MarkdownDetailsSegment[] = [];
  const detailsTagSet = new Set(["details"]);
  let cursor = 0;
  let scan = 0;

  while (scan < protectedSrc.length) {
    const open = findNextHtmlTag(protectedSrc, scan, detailsTagSet);
    if (!open) break;
    if (open.closing || open.selfClosing) {
      scan = open.end;
      continue;
    }
    // Find matching closing `</details>` respecting nested `<details>`
    let depth = 1;
    let search = open.end;
    let closeTag: TagMatch | null = null;
    while (search < protectedSrc.length) {
      const next = findNextHtmlTag(protectedSrc, search, detailsTagSet);
      if (!next) break;
      search = next.end;
      if (next.selfClosing) continue;
      if (!next.closing) depth++;
      else {
        depth--;
        if (depth === 0) {
          closeTag = next;
          break;
        }
      }
    }
    if (!closeTag) {
      scan = open.end;
      continue;
    }
    const before = store.restoreAll(protectedSrc.slice(cursor, open.start));
    if (before.trim()) {
      segments.push({ kind: "markdown", text: before });
    }
    const rawInner = protectedSrc.slice(open.end, closeTag.start);
    let summary = "详情";
    const bodyWithoutSummary = replacePairedTags(
      rawInner,
      new Set(["summary"]),
      (_sn, _sa, sumInner) => {
        const clean = decodeHtmlEntities(stripStrayHtmlTags(store.restoreAll(sumInner)))
          .replace(/\s*\n+\s*/g, " ")
          .replace(/^#{1,6}\s+/, "")
          .trim();
        if (clean) summary = clean;
        return "";
      },
      2,
    );
    const defaultOpen = /(?:^|\s)open(?:\s|=|$)/i.test(open.attrs);
    segments.push({
      kind: "details",
      summary,
      body: store.restoreAll(bodyWithoutSummary).trim(),
      defaultOpen,
    });
    cursor = closeTag.end;
    scan = closeTag.end;
  }

  if (segments.length === 0) {
    return [{ kind: "markdown", text: src }];
  }
  const tail = store.restoreAll(protectedSrc.slice(cursor));
  if (tail.trim()) {
    segments.push({ kind: "markdown", text: tail });
  }
  return segments;
}

/** Detects a GitHub Alert heading (`[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`). */
export function parseGitHubAlertHeading(
  rawText: string,
): { kind: GitHubAlertKind; rest: string } | null {
  const m = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|[ \t]+|$)([\s\S]*)$/i.exec(rawText);
  if (!m) return null;
  return {
    kind: m[1]!.toLowerCase() as GitHubAlertKind,
    rest: m[2] ?? "",
  };
}

/** Detects a GFM task list marker (`[x] `, `[X] `, `[ ] `) at the beginning of a list item. */
export function parseTaskListMarker(rawText: string): { checked: boolean; rest: string } | null {
  const m = /^\[( |x|X)\]\s+([\s\S]*)$/.exec(rawText);
  if (!m) return null;
  return {
    checked: m[1]!.toLowerCase() === "x",
    rest: m[2] ?? "",
  };
}

/**
 * Normalizes common HTML tags and entities in Markdown into clean Markdown syntax
 * while preserving fenced code blocks, inline code spans, and TypeScript/Rust generics.
 */
export function normalizeMarkdownHtml(src: string, options: NormalizeMarkdownHtmlOptions = {}): string {
  if (!src || (!src.includes("<") && !src.includes("&"))) return src;

  const store = createPlaceholderStore(src);
  let s = protectFencedCodeBlocks(src, store);
  s = protectInlineCodeSpans(s, store);

  // 1. Strip HTML comments and dangerous non-content / active HTML elements
  if (s.includes("<!--")) {
    s = s.replace(/<!--[\s\S]*?-->/g, "");
  }
  if (/<(?:script|style|iframe|object|embed|applet|svg|math|form|input|textarea|select|button|noscript|template|noframes|xmp|base|meta|link|frame|frameset)\b/i.test(s)) {
    for (let pass = 0; pass < 3; pass++) {
      const next = s.replace(DANGEROUS_BLOCK_TAG_RE, "");
      if (next === s) break;
      s = next;
    }
    s = s.replace(DANGEROUS_SINGLE_TAG_RE, "");
    s = s.replace(DANGEROUS_UNCLOSED_TAG_RE, "");
  }

  // 1b. <picture><source media="(prefers-color-scheme: ...)" srcset="..."><img ...></picture>
  if (/<picture\b/i.test(s)) {
    s = replacePairedTags(
      s,
      new Set(["picture"]),
      (_name, _attrs, inner) => convertPictureBlock(inner, Boolean(options.dark)),
      4,
    );
  }

  // 2. <pre><code>...</code></pre> and standalone <pre>...</pre> -> fenced code blocks
  if (/<pre\b/i.test(s)) {
    s = replacePairedTags(
      s,
      new Set(["pre"]),
      (_name, preAttrs, inner) => {
        let lang = readHtmlAttr(preAttrs, "lang") ?? "";
        let codeBody = inner;
        const innerCode = findNextHtmlTag(inner, 0, new Set(["code"]));
        if (innerCode && !innerCode.closing && !innerCode.selfClosing) {
          const closeIdx = inner.toLowerCase().lastIndexOf("</code>");
          if (closeIdx >= innerCode.end) {
            const cls = readHtmlAttr(innerCode.attrs, "class") ?? "";
            const langMatch = /(?:language-|lang-)([A-Za-z0-9_+#.-]+)/i.exec(cls);
            if (langMatch?.[1]) lang = langMatch[1];
            codeBody = inner.slice(innerCode.end, closeIdx);
          }
        }
        const restored = store.restoreAll(codeBody);
        const decoded = decodeHtmlEntities(stripStrayHtmlTags(restored));
        return `\n\n${store.save(wrapCodeFence(decoded, lang))}\n\n`;
      },
      4,
    );
  }

  // 3. <table>...</table> -> GFM Markdown tables
  if (/<table\b/i.test(s)) {
    s = replacePairedTags(
      s,
      new Set(["table"]),
      (_name, _attrs, inner) => convertHtmlTable(inner, store),
      4,
    );
  }

  // 4. <h1>..<h6> -> ATX headings
  if (/<h[1-6]\b/i.test(s)) {
    s = replacePairedTags(
      s,
      new Set(["h1", "h2", "h3", "h4", "h5", "h6"]),
      (name, _attrs, inner) => {
        const level = Number(name[1]);
        const inline = convertInlineHtml(inner, store).replace(/\s*\n+\s*/g, " ").trim();
        if (!inline) return "";
        return `\n\n${"#".repeat(level)} ${inline}\n\n`;
      },
      4,
    );
  }

  // 5. <hr> -> horizontal rule
  if (/<hr\b/i.test(s)) {
    s = replaceSingleTags(s, new Set(["hr"]), () => "\n\n---\n\n");
  }

  // 6. <details> / <summary> -> bold title + body
  if (/<details\b/i.test(s) || /<summary\b/i.test(s)) {
    s = replacePairedTags(
      s,
      new Set(["details"]),
      (_name, _attrs, inner) => {
        let title = "";
        const body = replacePairedTags(
          inner,
          new Set(["summary"]),
          (_sn, _sa, sumInner) => {
            title = convertInlineHtml(sumInner, store)
              .replace(/\s*\n+\s*/g, " ")
              .replace(/^#{1,6}\s+/, "")
              .trim();
            return "";
          },
          2,
        ).trim();
        const parts: string[] = [];
        if (title) {
          const alreadyBold = /^\*\*[\s\S]+\*\*$/.test(title);
          parts.push(alreadyBold ? title : `**${title}**`);
        }
        if (body) parts.push(body);
        return parts.length ? `\n\n${parts.join("\n\n")}\n\n` : "";
      },
      6,
    );
    s = replacePairedTags(
      s,
      new Set(["summary"]),
      (_n, _a, inner) => {
        const t = convertInlineHtml(inner, store)
          .replace(/\s*\n+\s*/g, " ")
          .replace(/^#{1,6}\s+/, "")
          .trim();
        if (!t) return "";
        return /^\*\*[\s\S]+\*\*$/.test(t) ? `\n\n${t}\n\n` : `\n\n**${t}**\n\n`;
      },
      2,
    );
  }

  // 7. <ul> / <ol> / <li> -> Markdown lists (innermost-first supports nesting)
  if (/<(?:ul|ol)\b/i.test(s)) {
    s = replacePairedTags(
      s,
      new Set(["ul", "ol"]),
      (name, attrs, inner) => convertHtmlList(name as "ul" | "ol", attrs, inner),
      8,
    );
  }

  // 8. <blockquote> -> Markdown quote lines
  if (/<blockquote\b/i.test(s)) {
    s = replacePairedTags(
      s,
      new Set(["blockquote"]),
      (_name, _attrs, inner) => {
        const trimmed = inner.trim();
        if (!trimmed) return "";
        const quoted = trimmed
          .split("\n")
          .map((line) => {
            const trimmedLine = line.trim();
            const tokenIdx = store.getTokenIndex(trimmedLine);
            if (tokenIdx >= 0) {
              const expanded = store.items[tokenIdx]!;
              const quotedExpanded = expanded
                .split("\n")
                .map((fl) => (fl.length > 0 ? `> ${fl}` : ">"))
                .join("\n");
              return store.save(quotedExpanded);
            }
            return trimmedLine ? `> ${line}` : ">";
          })
          .join("\n");
        return `\n\n${quoted}\n\n`;
      },
      6,
    );
  }

  // 9. Inline tags (<code>, <kbd>, <img>, <a>, <b>, <i>, <s>, <u>, <span>, <br>, ...)
  s = convertInlineHtml(s, store);

  // 10. Block wrappers (<p>, <div>, <center>, <figure>, <figcaption>, <section>, ...)
  s = replacePairedTags(
    s,
    new Set([
      "p",
      "div",
      "center",
      "figure",
      "figcaption",
      "section",
      "article",
      "header",
      "footer",
      "main",
      "aside",
      "nav",
      "picture",
      "dl",
      "dt",
      "dd",
    ]),
    (_name, _attrs, inner) => {
      const trimmed = inner.trim();
      return trimmed ? `\n\n${trimmed}\n\n` : "\n\n";
    },
    8,
  );

  // 11. Strip any remaining stray / unclosed known HTML tags (never touching TS/Rust generics)
  s = stripStrayHtmlTags(s);

  // 12. Decode HTML entities outside code blocks / spans
  s = decodeHtmlEntities(s);

  // 13. Collapse excessive blank lines introduced by unwrapped block wrappers
  const hadLeadingNl = src.startsWith("\n");
  const hadTrailingNl = src.endsWith("\n");
  s = s
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, hadLeadingNl ? "\n" : "")
    .replace(/\n+$/, hadTrailingNl ? "\n" : "");

  // 14. Restore all protected code fences, inline code spans, and converted code blocks
  return store.restoreAll(s);
}
