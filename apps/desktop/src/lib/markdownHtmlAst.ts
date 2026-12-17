/**
 * GitHub-schema safe HTML5-tolerant tokenizer, AST builder, and URL/attribute sanitizer.
 *
 * Pure TypeScript with zero browser DOM or React runtime dependencies so it runs
 * identically in Tauri WebViews, browsers, HarmonyOS WebViews, and Node SSR tests.
 * Never produces raw HTML for `dangerouslySetInnerHTML`; callers render the sanitized
 * AST directly into React elements.
 */

export interface HtmlTextNode {
  type: "text";
  value: string;
}

export interface HtmlElementNode {
  type: "element";
  tag: string;
  attrs: Record<string, string>;
  children: HtmlAstNode[];
}

export type HtmlAstNode = HtmlTextNode | HtmlElementNode;

export interface ParseSafeHtmlOptions {
  /** Per-render internal nonce that authorizes trusted Herdr Pocket synthetic placeholders. */
  internalNonce?: string;
}

const MAX_DEPTH = 48;
const MAX_NODES = 20_000;
const MAX_TAG_SCAN = 4096;

/** Named HTML entities commonly found in GitHub READMEs and Markdown output. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  middot: "·",
  bull: "•",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
  plusmn: "±",
  rarr: "→",
  larr: "←",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  rArr: "⇒",
  lArr: "⇐",
  hArr: "⇔",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  sect: "§",
  para: "¶",
  deg: "°",
  micro: "µ",
  check: "✓",
  cross: "✗",
  star: "☆",
  spades: "♠",
  clubs: "♣",
  hearts: "♥",
  diams: "♦",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwnj: "\u200c",
  zwj: "\u200d",
};

/** Safe GitHub-schema HTML tags permitted in rendered Markdown output. */
export const ALLOWED_HTML_TAGS: ReadonlySet<string> = new Set([
  // Structural / layout
  "div",
  "p",
  "center",
  "section",
  "article",
  "header",
  "footer",
  "aside",
  "main",
  "nav",
  "figure",
  "figcaption",
  "br",
  "hr",
  "wbr",
  // Headings
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  // Collapsible blocks
  "details",
  "summary",
  // Media
  "img",
  "picture",
  "source",
  // Tables
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "colgroup",
  "col",
  // Lists & definitions
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  // Quotes & code
  "blockquote",
  "pre",
  "code",
  // Inline semantics
  "a",
  "b",
  "strong",
  "i",
  "em",
  "kbd",
  "sup",
  "sub",
  "del",
  "s",
  "strike",
  "ins",
  "u",
  "mark",
  "small",
  "big",
  "abbr",
  "cite",
  "q",
  "samp",
  "var",
  "tt",
  "time",
  "span",
  "ruby",
  "rb",
  "rt",
  "rp",
]);

/** Elements whose entire subtree (tags + inner payload) is unconditionally dropped for security. */
const DROP_WITH_CONTENT_TAGS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "svg",
  "math",
  "form",
  "textarea",
  "select",
  "option",
  "optgroup",
  "button",
  "noscript",
  "template",
  "noframes",
  "xmp",
  "base",
  "meta",
  "link",
  "head",
  "title",
  "audio",
  "video",
  "canvas",
  "portal",
  "frame",
  "frameset",
  "marquee",
  "blink",
  "keygen",
  "menuitem",
  "plaintext",
]);

const VOID_TAGS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const BLOCK_CLOSING_P_TAGS: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "center",
  "details",
  "div",
  "dl",
  "figcaption",
  "figure",
  "footer",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

const ALIGN_ALLOWED_TAGS: ReadonlySet<string> = new Set([
  "div",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "img",
  "section",
  "article",
  "header",
  "footer",
  "figure",
  "figcaption",
]);

const SINGLE_LETTER_TAGS = new Set(["a", "b", "i", "p", "q", "s", "u"]);
const IDENT_CHAR_RE = /[A-Za-z0-9_$:]/;

const SAFE_ALIGN_VALUES = new Set(["left", "center", "right", "justify"]);
const SAFE_IMG_ALIGN_VALUES = new Set(["left", "right", "center", "middle", "top", "bottom"]);
const SAFE_VALIGN_VALUES = new Set(["top", "middle", "bottom", "baseline"]);
const SAFE_DIR_VALUES = new Set(["ltr", "rtl", "auto"]);
const SAFE_OL_TYPE_VALUES = new Set(["1", "a", "A", "i", "I"]);

const SAFE_IMG_DATA_RE = /^data:image\/(?:png|gif|jpe?g|webp|bmp|avif);(?:base64,|charset=utf-8,)/i;
const SAFE_COLOR_SCHEME_MEDIA_RE = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i;

/** Decodes HTML named, decimal, and hex character references safely. */
export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,12});/g, (full, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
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
    const exact = NAMED_ENTITIES[body];
    if (exact !== undefined) return exact;
    const lower = NAMED_ENTITIES[body.toLowerCase()];
    return lower !== undefined ? lower : full;
  });
}

function stripControlAndSpaces(raw: string): string {
  return decodeHtmlEntities(raw).replace(/[\u0000-\u0020\u007f-\u009f]+/g, "");
}

/** Validates an `<a href>` URL against XSS schemes while permitting safe web, anchor, mailto, file, Windows path, `file.ext:line`, and relative links. */
export function isSafeLinkUrl(raw: string): boolean {
  const cleaned = stripControlAndSpaces(raw);
  if (!cleaned) return false;
  if (cleaned.startsWith("#") || cleaned.startsWith("/") || cleaned.startsWith("./") || cleaned.startsWith("../")) {
    return !/^\/\/[\s/]*$/.test(cleaned);
  }
  // Windows drive paths (`C:/...` or `C:\...`)
  if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
    return true;
  }
  // File-with-line references (`main.rs:42`, `Cargo.toml:14:2`, `docs/guide.md:10-20`)
  if (/^[^:/?#]+\.[A-Za-z0-9_-]{1,12}:\d+(?:[:\-]\d+)*$/.test(cleaned)) {
    return true;
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(cleaned);
  if (!schemeMatch) {
    // Relative path without scheme (e.g. `README.zh-CN.md`, `docs/deploy/README.md`, `LICENSE`)
    return true;
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  return scheme === "https" || scheme === "http" || scheme === "mailto" || scheme === "file" || scheme === "tel";
}

/** Validates an `<img src>` or `<source srcset>` URL against XSS schemes (`javascript:`, `vbscript:`, `data:text/html`, `data:image/svg+xml`). */
export function isSafeImageUrl(raw: string): boolean {
  const cleaned = stripControlAndSpaces(raw);
  if (!cleaned) return false;
  if (/^data:/i.test(cleaned)) {
    return SAFE_IMG_DATA_RE.test(cleaned);
  }
  if (cleaned.startsWith("/") || cleaned.startsWith("./") || cleaned.startsWith("../")) {
    return true;
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(cleaned);
  if (!schemeMatch) {
    // Relative asset path (e.g. `docs/readme/logo.png`)
    return true;
  }
  const scheme = schemeMatch[1]!.toLowerCase();
  return scheme === "https" || scheme === "http" || scheme === "blob" || scheme === "pocket-local";
}

/** Sanitizes width/height attributes to safe pixel or percentage values. */
export function sanitizeDimension(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const m = /^(\d{1,4})(px|%)?$/i.exec(trimmed);
  if (!m) return undefined;
  const num = Number(m[1]);
  const unit = (m[2] ?? "").toLowerCase();
  if (!Number.isFinite(num) || num <= 0) return undefined;
  if (unit === "%") {
    return `${Math.min(100, num)}%`;
  }
  return `${Math.min(2400, num)}px`;
}

/** Sanitizes `align` attribute for blocks/tables or images. */
export function sanitizeAlign(raw: string | undefined, forImage = false): string | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (forImage) return SAFE_IMG_ALIGN_VALUES.has(v) ? v : undefined;
  return SAFE_ALIGN_VALUES.has(v) ? v : undefined;
}

/** Sanitizes `<source media="...">` to safe `prefers-color-scheme` queries only. */
export function sanitizeMediaQuery(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = SAFE_COLOR_SCHEME_MEDIA_RE.exec(raw.trim());
  if (!m) return undefined;
  return `(prefers-color-scheme: ${m[1]!.toLowerCase()})`;
}

/** Generates GitHub-compatible heading anchor IDs (supporting ASCII & CJK text). */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Resolves a relative link/asset path against a Markdown file's repo-relative `basePath` without escaping root. */
export function resolveRelativeRepoPath(rawTarget: string, basePath?: string): string {
  const cleanTarget = rawTarget.trim().replace(/\\/g, "/");
  if (!cleanTarget) return "";
  if (
    /^(?:[A-Za-z][A-Za-z0-9+.-]*:|#|\/\/)/.test(cleanTarget) ||
    cleanTarget.startsWith("/") ||
    cleanTarget.startsWith("~/")
  ) {
    return cleanTarget;
  }
  // Split off query/hash if present
  const suffixIdx = cleanTarget.search(/[?#]/);
  const pathPart = suffixIdx >= 0 ? cleanTarget.slice(0, suffixIdx) : cleanTarget;
  const suffix = suffixIdx >= 0 ? cleanTarget.slice(suffixIdx) : "";

  const trimmedBase = (basePath ?? "").trim().replace(/\\/g, "/");
  const isAbsBase = trimmedBase.startsWith("/");
  const baseNorm = trimmedBase.replace(/^\/+/, "");
  const lastSlash = baseNorm.lastIndexOf("/");
  const baseDir = lastSlash >= 0 ? baseNorm.slice(0, lastSlash) : "";
  const combined = baseDir ? `${baseDir}/${pathPart}` : pathPart;

  const segments: string[] = [];
  for (const seg of combined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(seg);
  }
  return `${isAbsBase ? "/" : ""}${segments.join("/")}${suffix}`;
}

/** Parses attributes of a raw HTML start tag cleanly without backtracking regexes. */
function parseRawAttributes(rawAttrs: string): { valid: boolean; attrs: Record<string, string> } {
  const attrs: Record<string, string> = {};
  const trimmed = rawAttrs.trim();
  if (!trimmed || trimmed === "/") return { valid: true, attrs };

  let i = 0;
  const n = trimmed.length;
  let bareWords = 0;

  while (i < n) {
    while (i < n && /\s/.test(trimmed[i]!)) i++;
    if (i >= n) break;
    if (trimmed[i] === "/" && i === n - 1) break;
    if (!/[A-Za-z_:]/.test(trimmed[i]!)) return { valid: false, attrs };

    const nameStart = i;
    while (i < n && /[A-Za-z0-9_.:-]/.test(trimmed[i]!)) i++;
    const key = trimmed.slice(nameStart, i).toLowerCase();
    if (!key || key.includes("::")) return { valid: false, attrs };

    while (i < n && /\s/.test(trimmed[i]!)) i++;
    let value = "";
    if (i < n && trimmed[i] === "=") {
      i++;
      while (i < n && /\s/.test(trimmed[i]!)) i++;
      if (i >= n) return { valid: false, attrs };
      const q = trimmed[i]!;
      if (q === '"' || q === "'") {
        i++;
        const close = trimmed.indexOf(q, i);
        if (close < 0) return { valid: false, attrs };
        value = decodeHtmlEntities(trimmed.slice(i, close));
        i = close + 1;
      } else {
        const valStart = i;
        while (i < n && !/[\s"'=<>`,|[\]]/.test(trimmed[i]!)) i++;
        if (i === valStart) return { valid: false, attrs };
        value = decodeHtmlEntities(trimmed.slice(valStart, i));
      }
    } else {
      bareWords++;
      value = "";
    }
    attrs[key] = value;
  }

  // Guard against generic type lists misread as boolean attributes (e.g. `<a b c>`)
  if (bareWords >= 2 && Object.keys(attrs).every((k) => attrs[k] === "")) {
    const allowedBooleans = new Set(["open", "disabled", "checked", "ismap", "reversed"]);
    if (!Object.keys(attrs).every((k) => allowedBooleans.has(k))) {
      return { valid: false, attrs };
    }
  }
  return { valid: true, attrs };
}

function sanitizeElementAttrs(
  tag: string,
  rawAttrs: Record<string, string>,
  internalNonce?: string,
): Record<string, string> {
  const out: Record<string, string> = {};

  // Trusted internal Herdr Pocket markers (strictly gated on per-render nonce)
  if (internalNonce && rawAttrs["data-hp-nonce"] === internalNonce) {
    for (const k of ["data-hp-fence", "data-hp-trunc", "data-hp-trunc-row", "data-hp-fn-section", "data-hp-fn-ref"]) {
      if (rawAttrs[k] !== undefined) out[k] = rawAttrs[k]!;
    }
    if (rawAttrs["colspan"]) {
      const n = Number.parseInt(rawAttrs["colspan"], 10);
      if (Number.isFinite(n) && n >= 1 && n <= 50) out["colspan"] = String(n);
    }
    return out;
  }

  // Global safe attributes
  if (rawAttrs.title) out.title = rawAttrs.title.slice(0, 300);
  if (rawAttrs.dir && SAFE_DIR_VALUES.has(rawAttrs.dir.trim().toLowerCase())) {
    out.dir = rawAttrs.dir.trim().toLowerCase();
  }
  if (rawAttrs.id) {
    const cleanId = rawAttrs.id.trim().replace(/[^A-Za-z0-9_:\u00a0-\uffff-]/g, "");
    if (cleanId) out.id = cleanId.slice(0, 128);
  }
  if (ALIGN_ALLOWED_TAGS.has(tag) && rawAttrs.align) {
    const safeAlign = sanitizeAlign(rawAttrs.align, tag === "img");
    if (safeAlign) out.align = safeAlign;
  }

  switch (tag) {
    case "a": {
      if (rawAttrs.href && isSafeLinkUrl(rawAttrs.href)) {
        out.href = rawAttrs.href.trim();
      }
      break;
    }
    case "img": {
      if (rawAttrs.src && isSafeImageUrl(rawAttrs.src)) {
        out.src = rawAttrs.src.trim();
      }
      if (rawAttrs.alt !== undefined) out.alt = rawAttrs.alt.slice(0, 500);
      const w = sanitizeDimension(rawAttrs.width);
      const h = sanitizeDimension(rawAttrs.height);
      if (w) out.width = w;
      if (h) out.height = h;
      break;
    }
    case "source": {
      const media = sanitizeMediaQuery(rawAttrs.media);
      if (media) out.media = media;
      if (rawAttrs.srcset) {
        // Take first URL descriptor from srcset (GitHub README `<source srcset="path.png">`)
        const firstUrl = rawAttrs.srcset.trim().split(",")[0]?.trim().split(/\s+/)[0] ?? "";
        if (firstUrl && isSafeImageUrl(firstUrl)) {
          out.srcset = firstUrl;
        }
      }
      break;
    }
    case "details": {
      if ("open" in rawAttrs) out.open = "true";
      break;
    }
    case "th":
    case "td": {
      if (rawAttrs.colspan) {
        const n = Number.parseInt(rawAttrs.colspan, 10);
        if (Number.isFinite(n) && n >= 1 && n <= 50) out.colspan = String(n);
      }
      if (rawAttrs.rowspan) {
        const n = Number.parseInt(rawAttrs.rowspan, 10);
        if (Number.isFinite(n) && n >= 1 && n <= 50) out.rowspan = String(n);
      }
      if (rawAttrs.valign && SAFE_VALIGN_VALUES.has(rawAttrs.valign.trim().toLowerCase())) {
        out.valign = rawAttrs.valign.trim().toLowerCase();
      }
      break;
    }
    case "ol": {
      if (rawAttrs.start) {
        const n = Number.parseInt(rawAttrs.start, 10);
        if (Number.isFinite(n) && n >= -10_000 && n <= 100_000) out.start = String(n);
      }
      if (rawAttrs.type && SAFE_OL_TYPE_VALUES.has(rawAttrs.type.trim())) {
        out.type = rawAttrs.type.trim();
      }
      break;
    }
    case "code": {
      // Allow language hint (`language-ts` / `lang-sh`) for `<pre><code class="language-...">`
      const cls = rawAttrs.class ?? "";
      const langMatch = /(?:^|\s)(?:language-|lang-)([A-Za-z0-9_+#.-]{1,32})(?:\s|$)/i.exec(cls);
      if (langMatch?.[1]) {
        out["data-lang"] = langMatch[1];
      }
      break;
    }
    case "pre": {
      const lang = rawAttrs.lang?.trim().replace(/[^A-Za-z0-9_+#.-]/g, "");
      if (lang) out["data-lang"] = lang.slice(0, 32);
      break;
    }
    default:
      break;
  }

  return out;
}

function appendText(parent: HtmlElementNode, value: string, nodeCounter: { count: number }): void {
  if (!value) return;
  const last = parent.children[parent.children.length - 1];
  if (last && last.type === "text") {
    last.value += value;
    return;
  }
  if (nodeCounter.count >= MAX_NODES) return;
  nodeCounter.count++;
  parent.children.push({ type: "text", value });
}

function findMatchingCloseTag(src: string, fromIdx: number, tagName: string): number {
  const lowerSrc = src.toLowerCase();
  const needle = `</${tagName}`;
  let scan = fromIdx;
  while (scan < src.length) {
    const idx = lowerSrc.indexOf(needle, scan);
    if (idx < 0) return src.length;
    const afterName = idx + needle.length;
    if (afterName < src.length && /[\s>]/.test(src[afterName]!)) {
      const gt = src.indexOf(">", afterName);
      return gt >= 0 ? gt + 1 : src.length;
    }
    scan = afterName;
  }
  return src.length;
}

/**
 * Parses HTML (from `marked` + embedded GitHub README HTML) into a strictly sanitized AST.
 * Runs in bounded O(n) time with hard depth & node caps.
 */
export function parseSafeHtml(html: string, options: ParseSafeHtmlOptions = {}): HtmlAstNode[] {
  if (!html) return [];
  const root: HtmlElementNode = { type: "element", tag: "root", attrs: {}, children: [] };
  const stack: HtmlElementNode[] = [root];
  const nodeCounter = { count: 0 };
  const internalNonce = options.internalNonce;
  const n = html.length;
  let pos = 0;

  const current = () => stack[stack.length - 1]!;

  const popIfTag = (tag: string) => {
    if (stack.length > 1 && current().tag === tag) {
      stack.pop();
    }
  };

  while (pos < n) {
    const lt = html.indexOf("<", pos);
    if (lt < 0) {
      appendText(current(), decodeHtmlEntities(html.slice(pos)), nodeCounter);
      break;
    }
    if (lt > pos) {
      appendText(current(), decodeHtmlEntities(html.slice(pos, lt)), nodeCounter);
    }

    // HTML comments <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      pos = endComment >= 0 ? endComment + 3 : n;
      continue;
    }

    // Declarations <!DOCTYPE ...>, CDATA, processing instructions <?...?>
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      pos = gt >= 0 ? gt + 1 : n;
      continue;
    }

    let i = lt + 1;
    let closing = false;
    if (html[i] === "/") {
      closing = true;
      i++;
    }
    if (i >= n || !/[A-Za-z]/.test(html[i]!)) {
      appendText(current(), "<", nodeCounter);
      pos = lt + 1;
      continue;
    }

    const nameStart = i;
    while (i < n && /[A-Za-z0-9-]/.test(html[i]!)) i++;
    const rawTag = html.slice(nameStart, i).toLowerCase();

    // Protect TypeScript/Rust generics (`Option<P>`, `Result<B, E>`) attached right after an identifier
    if (!closing && SINGLE_LETTER_TAGS.has(rawTag) && lt > 0 && IDENT_CHAR_RE.test(html[lt - 1]!)) {
      appendText(current(), "<", nodeCounter);
      pos = lt + 1;
      continue;
    }

    if (i >= n || !/[\s>/]/.test(html[i]!)) {
      appendText(current(), "<", nodeCounter);
      pos = lt + 1;
      continue;
    }

    // Scan to closing `>`, respecting quoted attribute values
    const attrStart = i;
    const scanLimit = Math.min(n, lt + MAX_TAG_SCAN);
    let quote = "";
    let gt = -1;
    while (i < scanLimit) {
      const ch = html[i]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "<") {
        break;
      } else if (ch === ">") {
        gt = i;
        break;
      }
      i++;
    }

    if (gt < 0) {
      // Unclosed dangerous tag (e.g. `<script src=...` without `>`) -> drop rest to prevent smuggling
      if (DROP_WITH_CONTENT_TAGS.has(rawTag)) {
        pos = n;
        continue;
      }
      appendText(current(), "<", nodeCounter);
      pos = lt + 1;
      continue;
    }

    const rawAttrSlice = html.slice(attrStart, gt);
    const nextPos = gt + 1;

    if (closing) {
      const mappedClose = rawTag === "center" ? "div" : rawTag;
      if (rawAttrSlice.trim().length > 0) {
        pos = nextPos;
        continue;
      }
      // Close nearest matching open ancestor (bounded to stack)
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s]!.tag === mappedClose) {
          stack.length = s;
          break;
        }
      }
      pos = nextPos;
      continue;
    }

    const trimmedAttrSlice = rawAttrSlice.trimEnd();
    const selfClosing = trimmedAttrSlice.endsWith("/");
    const attrText = selfClosing ? trimmedAttrSlice.slice(0, -1) : rawAttrSlice;

    // 1. Dangerous tags: drop tag AND its entire inner payload
    if (DROP_WITH_CONTENT_TAGS.has(rawTag)) {
      if (selfClosing || VOID_TAGS.has(rawTag)) {
        pos = nextPos;
      } else {
        pos = findMatchingCloseTag(html, nextPos, rawTag);
      }
      continue;
    }

    const parsedAttrs = parseRawAttributes(attrText);
    if (!parsedAttrs.valid) {
      // Malformed/non-HTML angle bracket (e.g., `Result<T, E>` or adversarial junk)
      if (!ALLOWED_HTML_TAGS.has(rawTag)) {
        appendText(current(), decodeHtmlEntities(html.slice(lt, nextPos)), nodeCounter);
      }
      pos = nextPos;
      continue;
    }

    // 2. GFM task list checkbox token inside `<li>` or `<li><p>`
    if (rawTag === "input") {
      const inputType = (parsedAttrs.attrs.type ?? "").toLowerCase();
      const inListItem =
        current().tag === "li" ||
        (current().tag === "p" && stack.length >= 2 && stack[stack.length - 2]!.tag === "li");
      if (inputType === "checkbox" && inListItem) {
        if (nodeCounter.count < MAX_NODES) {
          nodeCounter.count++;
          current().children.push({
            type: "element",
            tag: "hp-task-checkbox",
            attrs: "checked" in parsedAttrs.attrs ? { checked: "true" } : {},
            children: [],
          });
        }
      }
      pos = nextPos;
      continue;
    }

    // 3. Unknown / disallowed tags: strip wrapper tag (never emit element), keep plain children
    if (!ALLOWED_HTML_TAGS.has(rawTag)) {
      // Preserve generic expressions like `Array<string>` when no attributes & not a dangerous tag
      if (attrText.trim() === "" && !selfClosing && lt > 0 && IDENT_CHAR_RE.test(html[lt - 1]!)) {
        appendText(current(), html.slice(lt, nextPos), nodeCounter);
      }
      pos = nextPos;
      continue;
    }

    // Map deprecated `<center>` cleanly to `<div align="center">`
    const tag = rawTag === "center" ? "div" : rawTag;
    const safeAttrs = sanitizeElementAttrs(rawTag, parsedAttrs.attrs, internalNonce);
    if (rawTag === "center" && !safeAttrs.align) {
      safeAttrs.align = "center";
    }

    // HTML5 implicit closing rules for cleaner trees on sloppy README HTML
    if (BLOCK_CLOSING_P_TAGS.has(tag)) popIfTag("p");
    if (tag === "li") popIfTag("li");
    if (tag === "dt" || tag === "dd") {
      popIfTag("dt");
      popIfTag("dd");
    }
    if (tag === "tr") {
      popIfTag("td");
      popIfTag("th");
      popIfTag("tr");
    }
    if (tag === "td" || tag === "th") {
      popIfTag("td");
      popIfTag("th");
    }
    if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
      popIfTag("td");
      popIfTag("th");
      popIfTag("tr");
      popIfTag("thead");
      popIfTag("tbody");
      popIfTag("tfoot");
    }

    if (nodeCounter.count >= MAX_NODES) {
      pos = nextPos;
      continue;
    }
    nodeCounter.count++;
    const el: HtmlElementNode = { type: "element", tag, attrs: safeAttrs, children: [] };
    current().children.push(el);

    if (!selfClosing && !VOID_TAGS.has(rawTag) && stack.length < MAX_DEPTH) {
      stack.push(el);
    }

    pos = nextPos;
  }

  return root.children;
}
