/**
 * Zero-dependency Markdown `file://` link validator, clickable file target parser,
 * and Markdown preprocessor for mobile chat.
 */

export interface ParsedFileTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  displayName: string;
  dirPath: string;
  isAbsolute: boolean;
}

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]+/g;
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*)\s*:/;
const DANGEROUS_SCHEMES = new Set(["javascript", "vbscript", "data"]);
const SAFE_SCHEMES = new Set(["file", "http", "https", "mailto", "tel"]);
const LINE_COL_ONLY_RE = /^\d+(?:-\d+)?(?::\d+)?(?:#.*)?$/;
const FRAGMENT_LINE_RE = /^#L(\d+)(?:-L?(\d+))?$/i;
const COLON_LINE_RE = /:(\d+)(?:-(\d+))?(?::\d+)?$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const FILE_EXT_RE = /\.[a-zA-Z0-9_-]{1,12}$/;
const BARE_URI_STOP_CHARS = new Set([
  " ",
  "\t",
  "\r",
  "\n",
  "<",
  ">",
  "(",
  ")",
  "[",
  "]",
  "`",
  '"',
  "'",
  "\u3000",
  "\uff0c", // ，
  "\u3002", // 。
  "\uff01", // ！
  "\uff1f", // ？
  "\uff1b", // ；
  "\uff1a", // ：
  "\u3001", // 、
  "\uff08", // （
  "\uff09", // ）
  "\u3010", // 【
  "\u3011", // 】
  "\u300a", // 《
  "\u300b", // 》
  "\u300c", // 「
  "\u300d", // 」
]);

function stripControlAndTrim(raw: string): string {
  return raw.replace(ASCII_CONTROL_RE, "").trim();
}

function safeDecodePercent(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Safe link predicate for MarkdownIt (`PARSER.validateLink`).
 * Permits `file://`, `http(s)`, `mailto`, `tel`, `#anchors`, and relative file paths,
 * while blocking empty links and dangerous schemes (`javascript:`, `vbscript:`, `data:`).
 */
export function isSafeMarkdownLink(url: string): boolean {
  if (typeof url !== "string") return false;
  const cleaned = stripControlAndTrim(url);
  if (!cleaned) return false;

  const m = SCHEME_RE.exec(cleaned);
  if (m) {
    const scheme = m[1]!.toLowerCase();
    if (DANGEROUS_SCHEMES.has(scheme)) return false;
    if (SAFE_SCHEMES.has(scheme)) return true;

    const rest = cleaned.slice(m[0].length);
    // Windows drive path (e.g. C:/project/app.ts)
    if (scheme.length === 1 && (rest.startsWith("/") || rest.startsWith("\\"))) {
      return true;
    }
    // Relative filename with :line suffix (e.g. app.ts:42)
    if (scheme.includes(".") && LINE_COL_ONLY_RE.test(rest)) {
      return true;
    }
    return false;
  }

  return true;
}

/**
 * Parses a clicked Markdown link `href` into a file viewer target when it refers to a
 * `file://` URI or a local relative/absolute file path (with optional `#Lstart-Lend` or `:line[:col]`).
 * Returns `null` for web URLs, `mailto:`, dangerous schemes, `#heading` anchors, or empty strings.
 */
export function parseClickableFileTarget(href: string): ParsedFileTarget | null {
  if (typeof href !== "string") return null;
  const cleaned = stripControlAndTrim(href);
  if (!cleaned || cleaned.startsWith("#") || cleaned.startsWith("//")) return null;

  let isFileScheme = false;
  let body = cleaned;

  if (/^file:\/\//i.test(cleaned)) {
    isFileScheme = true;
    body = cleaned.slice("file://".length);
    if (/^localhost(?=\/)/i.test(body)) {
      body = body.slice("localhost".length);
    }
    // Normalize `file:///C:/foo` -> `C:/foo` on Windows-style URIs
    if (/^\/[A-Za-z]:\//.test(body)) {
      body = body.slice(1);
    }
  } else {
    const schemeMatch = SCHEME_RE.exec(cleaned);
    if (schemeMatch) {
      const scheme = schemeMatch[1]!.toLowerCase();
      if (DANGEROUS_SCHEMES.has(scheme)) return null;
      const rest = cleaned.slice(schemeMatch[0].length);
      const isWinDrive = scheme.length === 1 && (rest.startsWith("/") || rest.startsWith("\\"));
      const isFileWithLine = scheme.includes(".") && LINE_COL_ONLY_RE.test(rest);
      if (!isWinDrive && !isFileWithLine) {
        return null;
      }
    }
  }

  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  const hashIdx = body.lastIndexOf("#");
  if (hashIdx >= 0) {
    const fragment = body.slice(hashIdx);
    const fragMatch = FRAGMENT_LINE_RE.exec(fragment);
    if (fragMatch) {
      const start = Number(fragMatch[1]);
      if (Number.isFinite(start) && start >= 1) {
        lineStart = start;
        if (fragMatch[2]) {
          const end = Number(fragMatch[2]);
          if (Number.isFinite(end) && end >= 1) {
            lineEnd = end;
          }
        }
      }
      body = body.slice(0, hashIdx);
    } else if (!FILE_EXT_RE.test(body) && FILE_EXT_RE.test(body.slice(0, hashIdx))) {
      body = body.slice(0, hashIdx);
    }
  }

  if (lineStart === undefined) {
    // Avoid matching the Windows drive colon at index 1.
    const colonMatch = COLON_LINE_RE.exec(body);
    if (colonMatch && colonMatch.index > 1) {
      const start = Number(colonMatch[1]);
      if (Number.isFinite(start) && start >= 1) {
        lineStart = start;
        if (colonMatch[2]) {
          const end = Number(colonMatch[2]);
          if (Number.isFinite(end) && end >= 1) {
            lineEnd = end;
          }
        }
        body = body.slice(0, colonMatch.index);
      }
    }
  }

  let decoded = isFileScheme || body.includes("%") ? safeDecodePercent(body) : body;
  if (decoded.length > 1) {
    decoded = decoded.replace(/[\\/]+$/, "");
  }
  if (!decoded) return null;

  if (!isFileScheme) {
    const looksLikeFilePath =
      decoded.startsWith("/") ||
      decoded.startsWith("./") ||
      decoded.startsWith("../") ||
      decoded.startsWith("~/") ||
      WINDOWS_DRIVE_RE.test(decoded) ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      FILE_EXT_RE.test(decoded) ||
      lineStart !== undefined;
    if (!looksLikeFilePath) return null;
  }

  const isAbsolute = decoded.startsWith("/") || WINDOWS_DRIVE_RE.test(decoded);
  const sepIdx = Math.max(decoded.lastIndexOf("/"), decoded.lastIndexOf("\\"));
  const displayName = sepIdx >= 0 ? decoded.slice(sepIdx + 1) || decoded : decoded;
  const dirPath = sepIdx > 0 ? decoded.slice(0, sepIdx) : sepIdx === 0 ? "/" : "";

  const target: ParsedFileTarget = {
    path: decoded,
    displayName,
    dirPath,
    isAbsolute,
  };
  if (lineStart !== undefined) target.lineStart = lineStart;
  if (lineEnd !== undefined) target.lineEnd = lineEnd;
  return target;
}

function findClosingBracket(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "\n" && text[i + 1] === "\n") return -1;
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "\n" && text[i + 1] === "\n") return -1;
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function preprocessUnfencedChunk(chunk: string): string {
  if (!chunk.includes("file://") && !chunk.includes("FILE://") && !/file:\/\//i.test(chunk)) {
    return chunk;
  }

  let out = "";
  let i = 0;
  const n = chunk.length;

  while (i < n) {
    const ch = chunk[i]!;

    // Preserve inline code spans verbatim (`...`, ``...``, etc.)
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < n && chunk[tickEnd] === "`") tickEnd += 1;
      const tickLen = tickEnd - i;
      let j = tickEnd;
      let foundClose = -1;
      while (j < n) {
        if (chunk[j] === "`") {
          let runEnd = j;
          while (runEnd < n && chunk[runEnd] === "`") runEnd += 1;
          if (runEnd - j === tickLen) {
            foundClose = runEnd;
            break;
          }
          j = runEnd;
        } else {
          j += 1;
        }
      }
      if (foundClose >= 0) {
        out += chunk.slice(i, foundClose);
        i = foundClose;
      } else {
        out += chunk.slice(i, tickEnd);
        i = tickEnd;
      }
      continue;
    }

    // Preserve existing Markdown links `[label](dest)` and rejoin line-wrapped `file://` URLs
    if (ch === "[" && (i === 0 || chunk[i - 1] !== "\\")) {
      const closeBracket = findClosingBracket(chunk, i);
      if (closeBracket > i && chunk[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(chunk, closeBracket + 1);
        if (closeParen > closeBracket + 1) {
          const rawDest = chunk.slice(closeBracket + 2, closeParen);
          if (/^\s*file:\/\//i.test(rawDest) && /[\r\n]/.test(rawDest)) {
            const rejoined = rawDest.replace(/\r?\n[ \t]*/g, "").trim();
            out += `${chunk.slice(i, closeBracket + 2)}${rejoined})`;
          } else {
            out += chunk.slice(i, closeParen + 1);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Preserve angle-bracket autolinks `<file://...>`
    if (ch === "<" && chunk.slice(i + 1, i + 8).toLowerCase() === "file://") {
      const closeAngle = chunk.indexOf(">", i + 8);
      if (closeAngle > i && !/[\r\n\s]/.test(chunk.slice(i + 1, closeAngle))) {
        out += chunk.slice(i, closeAngle + 1);
        i = closeAngle + 1;
        continue;
      }
    }

    // Auto-link bare `file://...` URIs outside code spans and existing Markdown links
    if ((ch === "f" || ch === "F") && chunk.slice(i, i + 7).toLowerCase() === "file://") {
      let j = i + 7;
      while (j < n && !BARE_URI_STOP_CHARS.has(chunk[j]!)) {
        j += 1;
      }
      // Trim trailing sentence punctuation (e.g. period at end of sentence)
      while (j > i + 7 && /[.,;!?]/.test(chunk[j - 1]!)) {
        j -= 1;
      }
      const uri = chunk.slice(i, j);
      const parsed = parseClickableFileTarget(uri);
      if (parsed && parsed.displayName) {
        out += `[${parsed.displayName}](${uri})`;
      } else {
        out += uri;
      }
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/** Protect code before converting HTML or auto-linking paths. Both passes must agree on the same boundaries. */
export function mapMarkdownCodeBlocks(
  raw: string,
  textChunk: (value: string) => string,
  codeChunk: (value: string) => string,
): string {
  // Split into lines keeping exact line endings so output is lossless.
  const lines = raw.match(/[^\n]*\n|[^\n]+/g);
  if (!lines) return raw;

  let out = "";
  let chunk = "";
  let fence = "";
  let quoteDepth = 0;
  let indented = false;
  let afterBlank = true;

  const flush = (code: boolean) => {
    if (!chunk) return;
    out += code ? codeChunk(chunk) : textChunk(chunk);
    chunk = "";
  };

  for (const line of lines) {
    const trimmedLine = line.replace(/\r?\n$/, "");
    const quote = /^(?: {0,3}>[ \t]?)+/.exec(trimmedLine)?.[0] ?? "";
    const depth = quote.split(">").length - 1;
    const body = trimmedLine.slice(quote.length);
    if (fence && depth < quoteDepth) {
      flush(true);
      fence = "";
    }
    if (fence) {
      chunk += line;
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(body)?.[1];
      if (depth === quoteDepth && close?.startsWith(fence)) {
        flush(true);
        fence = "";
      }
      continue;
    }
    const blank = !body.trim();
    const isCode = (afterBlank || indented) && /^(?: {4}| {0,3}\t)/.test(body);
    afterBlank = blank;
    if (indented && !isCode && !blank) {
      flush(true);
      indented = false;
    }
    if (isCode || indented) {
      if (!indented) flush(false);
      indented = true;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
      if (open && (open[1]![0] !== "`" || !open[2]!.includes("`"))) {
        flush(false);
        fence = open[1]!;
        quoteDepth = depth;
      }
    }
    chunk += line;
  }
  flush(Boolean(fence) || indented);
  return out;
}

/**
 * Rejoins hard line-wrapped Markdown `file://` links and wraps bare `file://` URIs
 * into clickable `[filename](file://...)` links outside fenced code blocks and inline code spans.
 * Idempotent and preserves fenced/inline code completely verbatim.
 */
export function preprocessMarkdownFileLinks(raw: string): string {
  if (!raw || !/file:\/\//i.test(raw)) return raw;

  return mapMarkdownCodeBlocks(raw, preprocessUnfencedChunk, (code) => code);
}
