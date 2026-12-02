/**
 * Zero-dependency single-pass line syntax highlighter for MobileFileViewer.
 * Guarantees lossless tokenization (`spans.map(s => s.text).join("") === line`)
 * and fast per-row highlighting for virtualized FlashList code views.
 */

export type SyntaxTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "boolean"
  | "type"
  | "property"
  | "tag"
  | "attr"
  | "operator"
  | "punctuation"
  | "diffAdd"
  | "diffDel"
  | "diffHunk"
  | "heading";

export interface CodeSpan {
  kind: SyntaxTokenKind;
  text: string;
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  typescript: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  javascript: "js",
  jsx: "jsx",
  css: "css",
  scss: "css",
  sass: "css",
  less: "css",
  html: "html",
  htm: "html",
  xml: "html",
  svg: "html",
  xhtml: "html",
  json: "json",
  jsonc: "json",
  json5: "json",
  rs: "rs",
  rust: "rs",
  py: "py",
  pyw: "py",
  pyi: "py",
  python: "py",
  go: "go",
  golang: "go",
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  shell: "sh",
  fish: "sh",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "toml",
  md: "md",
  markdown: "md",
  mdx: "md",
  diff: "diff",
  patch: "diff",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  java: "java",
  kt: "kt",
  kts: "kt",
  swift: "swift",
  rb: "rb",
  ruby: "rb",
  php: "php",
};

const NAME_TO_LANG: Record<string, string> = {
  dockerfile: "sh",
  makefile: "sh",
  ".bashrc": "sh",
  ".zshrc": "sh",
  ".profile": "sh",
  "cargo.toml": "toml",
  "cargo.lock": "toml",
  "tsconfig.json": "json",
  "package.json": "json",
};

/** Detects a normalized short language identifier from a file path, filename, or language hint. */
export function detectCodeLanguage(pathOrLang?: string): string {
  if (!pathOrLang) return "text";
  const trimmed = pathOrLang.trim();
  if (!trimmed) return "text";

  const lowerFull = trimmed.toLowerCase();
  if (EXT_TO_LANG[lowerFull]) return EXT_TO_LANG[lowerFull]!;

  const sepIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = (sepIdx >= 0 ? trimmed.slice(sepIdx + 1) : trimmed).toLowerCase();
  if (NAME_TO_LANG[base]) return NAME_TO_LANG[base]!;

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1);
    if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext]!;
  }

  return "text";
}

const JS_TS_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "declare",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "finally",
  "for",
  "from",
  "function",
  "get",
  "if",
  "implements",
  "import",
  "in",
  "infer",
  "instanceof",
  "interface",
  "is",
  "keyof",
  "let",
  "module",
  "namespace",
  "new",
  "of",
  "override",
  "package",
  "private",
  "protected",
  "public",
  "readonly",
  "return",
  "satisfies",
  "set",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "try",
  "type",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const JS_TS_BOOLEANS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);
const JS_TS_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "unknown",
  "any",
  "never",
  "object",
  "symbol",
  "bigint",
  "Promise",
  "Record",
  "Partial",
  "Readonly",
  "Array",
  "Map",
  "Set",
  "Error",
]);

const RUST_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "const",
  "continue",
  "crate",
  "dyn",
  "else",
  "enum",
  "extern",
  "fn",
  "for",
  "if",
  "impl",
  "in",
  "let",
  "loop",
  "match",
  "mod",
  "move",
  "mut",
  "pub",
  "ref",
  "return",
  "self",
  "Self",
  "static",
  "struct",
  "super",
  "trait",
  "type",
  "unsafe",
  "use",
  "where",
  "while",
]);

const RUST_BOOLEANS = new Set(["true", "false", "Some", "None", "Ok", "Err"]);
const RUST_TYPES = new Set([
  "bool",
  "char",
  "str",
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "usize",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128",
  "isize",
  "f32",
  "f64",
  "String",
  "Vec",
  "Option",
  "Result",
  "Box",
  "Arc",
  "Mutex",
  "HashMap",
  "HashSet",
]);

const PYTHON_KEYWORDS = new Set([
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "match",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

const PYTHON_BOOLEANS = new Set(["True", "False", "None"]);
const PYTHON_TYPES = new Set(["str", "int", "float", "bool", "dict", "list", "set", "tuple", "bytes", "Any", "Optional"]);

const GO_KEYWORDS = new Set([
  "break",
  "case",
  "chan",
  "const",
  "continue",
  "default",
  "defer",
  "else",
  "fallthrough",
  "for",
  "func",
  "go",
  "goto",
  "if",
  "import",
  "interface",
  "map",
  "package",
  "range",
  "return",
  "select",
  "struct",
  "switch",
  "type",
  "var",
]);

const GO_BOOLEANS = new Set(["true", "false", "nil", "iota"]);
const GO_TYPES = new Set(["string", "int", "int64", "int32", "uint", "uint64", "byte", "rune", "bool", "float64", "error", "any"]);

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "function",
  "export",
  "local",
  "readonly",
  "return",
  "exit",
  "set",
  "unset",
  "shift",
  "source",
  "echo",
  "printf",
  "cd",
]);

const SQL_KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "INTO",
  "VALUES",
  "UPDATE",
  "SET",
  "DELETE",
  "CREATE",
  "ALTER",
  "DROP",
  "TABLE",
  "INDEX",
  "VIEW",
  "JOIN",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "ON",
  "GROUP",
  "BY",
  "ORDER",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "AS",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "DISTINCT",
  "UNION",
  "PRIMARY",
  "KEY",
  "FOREIGN",
  "DEFAULT",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
]);

const SQL_BOOLEANS = new Set(["TRUE", "FALSE", "NULL"]);

const C_LIKE_KEYWORDS = new Set([
  "auto",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "else",
  "enum",
  "extern",
  "final",
  "for",
  "func",
  "if",
  "import",
  "include",
  "inline",
  "interface",
  "let",
  "namespace",
  "new",
  "override",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "sizeof",
  "static",
  "struct",
  "switch",
  "template",
  "this",
  "throw",
  "try",
  "typedef",
  "typename",
  "using",
  "val",
  "var",
  "virtual",
  "void",
  "while",
]);

const C_LIKE_BOOLEANS = new Set(["true", "false", "null", "nullptr", "NULL", "nil"]);

function pushSpan(spans: CodeSpan[], kind: SyntaxTokenKind, text: string): void {
  if (!text) return;
  const last = spans[spans.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    spans.push({ kind, text });
  }
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isCssIdentPart(code: number): boolean {
  return isIdentPart(code) || code === 45; // '-'
}

function scanQuoted(line: string, start: number, quote: string): number {
  const n = line.length;
  let i = start + 1;
  while (i < n) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }
    i += 1;
    if (ch === quote) return i;
  }
  return n;
}

function scanNumber(line: string, start: number): number {
  const n = line.length;
  let i = start;
  if (line[i] === "0" && i + 1 < n && (line[i + 1] === "x" || line[i + 1] === "X")) {
    i += 2;
    while (i < n && (isHexDigit(line.charCodeAt(i)) || line[i] === "_")) i += 1;
    return i;
  }
  while (i < n && (isDigit(line.charCodeAt(i)) || line[i] === "_")) i += 1;
  if (i < n && line[i] === "." && i + 1 < n && isDigit(line.charCodeAt(i + 1))) {
    i += 1;
    while (i < n && (isDigit(line.charCodeAt(i)) || line[i] === "_")) i += 1;
  }
  if (i < n && (line[i] === "e" || line[i] === "E")) {
    let j = i + 1;
    if (j < n && (line[j] === "+" || line[j] === "-")) j += 1;
    if (j < n && isDigit(line.charCodeAt(j))) {
      i = j;
      while (i < n && isDigit(line.charCodeAt(i))) i += 1;
    }
  }
  return i;
}

function tokenizeDiff(line: string): CodeSpan[] {
  if (!line) return [];
  if (line.startsWith("@@")) return [{ kind: "diffHunk", text: line }];
  if (line.startsWith("+++") || line.startsWith("---")) return [{ kind: "diffHunk", text: line }];
  if (line.startsWith("+")) return [{ kind: "diffAdd", text: line }];
  if (line.startsWith("-")) return [{ kind: "diffDel", text: line }];
  if (line.startsWith("diff ") || line.startsWith("index ")) return [{ kind: "comment", text: line }];
  return [{ kind: "plain", text: line }];
}

function tokenizeJson(line: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i]!;
    const code = line.charCodeAt(i);

    if (ch === " " || ch === "\t" || ch === "\r") {
      let j = i + 1;
      while (j < n && (line[j] === " " || line[j] === "\t" || line[j] === "\r")) j += 1;
      pushSpan(spans, "plain", line.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "/" && line[i + 1] === "/") {
      pushSpan(spans, "comment", line.slice(i));
      break;
    }

    if (ch === '"') {
      const end = scanQuoted(line, i, '"');
      let look = end;
      while (look < n && (line[look] === " " || line[look] === "\t")) look += 1;
      const isKey = look < n && line[look] === ":";
      pushSpan(spans, isKey ? "property" : "string", line.slice(i, end));
      i = end;
      continue;
    }

    if (isDigit(code) || (ch === "-" && i + 1 < n && isDigit(line.charCodeAt(i + 1)))) {
      const start = i;
      if (ch === "-") i += 1;
      const end = scanNumber(line, i);
      pushSpan(spans, "number", line.slice(start, end));
      i = end;
      continue;
    }

    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < n && isIdentPart(line.charCodeAt(j))) j += 1;
      const word = line.slice(i, j);
      const kind: SyntaxTokenKind = word === "true" || word === "false" || word === "null" ? "boolean" : "plain";
      pushSpan(spans, kind, word);
      i = j;
      continue;
    }

    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      pushSpan(spans, "punctuation", ch);
      i += 1;
      continue;
    }

    pushSpan(spans, "plain", ch);
    i += 1;
  }

  return spans;
}

function tokenizeCss(line: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i]!;
    const code = line.charCodeAt(i);

    if (ch === " " || ch === "\t" || ch === "\r") {
      let j = i + 1;
      while (j < n && (line[j] === " " || line[j] === "\t" || line[j] === "\r")) j += 1;
      pushSpan(spans, "plain", line.slice(i, j));
      i = j;
      continue;
    }

    if (ch === "/" && line[i + 1] === "*") {
      const close = line.indexOf("*/", i + 2);
      const end = close >= 0 ? close + 2 : n;
      pushSpan(spans, "comment", line.slice(i, end));
      i = end;
      continue;
    }

    if (ch === "/" && line[i + 1] === "/") {
      pushSpan(spans, "comment", line.slice(i));
      break;
    }

    if (ch === '"' || ch === "'") {
      const end = scanQuoted(line, i, ch);
      pushSpan(spans, "string", line.slice(i, end));
      i = end;
      continue;
    }

    // At-rule (@media, @import, @keyframes)
    if (ch === "@" && i + 1 < n && isIdentStart(line.charCodeAt(i + 1))) {
      let j = i + 2;
      while (j < n && isCssIdentPart(line.charCodeAt(j))) j += 1;
      pushSpan(spans, "keyword", line.slice(i, j));
      i = j;
      continue;
    }

    // Hex color (#18181B) or ID selector (#header)
    if (ch === "#" && i + 1 < n && isCssIdentPart(line.charCodeAt(i + 1))) {
      let j = i + 1;
      while (j < n && isCssIdentPart(line.charCodeAt(j))) j += 1;
      const tok = line.slice(i, j);
      const hexBody = tok.slice(1);
      const isHexColor = (hexBody.length === 3 || hexBody.length === 4 || hexBody.length === 6 || hexBody.length === 8) && /^[0-9a-fA-F]+$/.test(hexBody);
      pushSpan(spans, isHexColor ? "number" : "tag", tok);
      i = j;
      continue;
    }

    // Class selector (.card, .toolbar-chip)
    if (ch === "." && i + 1 < n && isIdentStart(line.charCodeAt(i + 1))) {
      let j = i + 2;
      while (j < n && isCssIdentPart(line.charCodeAt(j))) j += 1;
      pushSpan(spans, "tag", line.slice(i, j));
      i = j;
      continue;
    }

    // Number with optional CSS unit (12px, 0.85, 100%, 1.5rem)
    if (isDigit(code)) {
      let j = scanNumber(line, i);
      if (j < n && line[j] === "%") {
        j += 1;
      } else {
        while (j < n && ((line.charCodeAt(j) >= 65 && line.charCodeAt(j) <= 90) || (line.charCodeAt(j) >= 97 && line.charCodeAt(j) <= 122))) {
          j += 1;
        }
      }
      pushSpan(spans, "number", line.slice(i, j));
      i = j;
      continue;
    }

    // CSS property name (ident followed by optional whitespace + `:`) or pseudo-class / value
    if (isIdentStart(code) || (ch === "-" && i + 1 < n && isCssIdentPart(line.charCodeAt(i + 1)))) {
      let j = i + 1;
      while (j < n && isCssIdentPart(line.charCodeAt(j))) j += 1;
      let look = j;
      while (look < n && (line[look] === " " || line[look] === "\t")) look += 1;
      const isProp = look < n && line[look] === ":" && line[look + 1] !== ":";
      const isFunc = look < n && line[look] === "(";
      const word = line.slice(i, j);
      const kind: SyntaxTokenKind = isProp ? "property" : isFunc ? "keyword" : "plain";
      pushSpan(spans, kind, word);
      i = j;
      continue;
    }

    // Pseudo-class/element (:hover, ::before)
    if (ch === ":" && i + 1 < n && (isIdentStart(line.charCodeAt(i + 1)) || line[i + 1] === ":")) {
      let j = i + 1;
      if (line[j] === ":") j += 1;
      if (j < n && isIdentStart(line.charCodeAt(j))) {
        while (j < n && isCssIdentPart(line.charCodeAt(j))) j += 1;
        pushSpan(spans, "attr", line.slice(i, j));
        i = j;
        continue;
      }
    }

    if (ch === "{" || ch === "}" || ch === "(" || ch === ")" || ch === ":" || ch === ";" || ch === ",") {
      pushSpan(spans, "punctuation", ch);
      i += 1;
      continue;
    }

    pushSpan(spans, "plain", ch);
    i += 1;
  }

  return spans;
}

function tokenizeHtml(line: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    // HTML comment
    if (line.startsWith("<!--", i)) {
      const close = line.indexOf("-->", i + 4);
      const end = close >= 0 ? close + 3 : n;
      pushSpan(spans, "comment", line.slice(i, end));
      i = end;
      continue;
    }

    // Tag open `<div ...>` or close `</div>` or `<!DOCTYPE ...>`
    if (line[i] === "<" && i + 1 < n) {
      const next = line[i + 1]!;
      const nextCode = line.charCodeAt(i + 1);
      if (next === "/" || next === "!" || isIdentStart(nextCode)) {
        let j = i + 1;
        if (next === "/" || next === "!") j += 1;
        pushSpan(spans, "punctuation", line.slice(i, j));
        i = j;

        // Tag name
        const nameStart = i;
        while (i < n && (isCssIdentPart(line.charCodeAt(i)) || line[i] === ":")) i += 1;
        if (i > nameStart) {
          pushSpan(spans, "tag", line.slice(nameStart, i));
        }

        // Attributes until `>`
        while (i < n) {
          const ch = line[i]!;
          if (ch === ">") {
            pushSpan(spans, "punctuation", ">");
            i += 1;
            break;
          }
          if (ch === "/" && line[i + 1] === ">") {
            pushSpan(spans, "punctuation", "/>");
            i += 2;
            break;
          }
          if (ch === " " || ch === "\t") {
            let ws = i + 1;
            while (ws < n && (line[ws] === " " || line[ws] === "\t")) ws += 1;
            pushSpan(spans, "plain", line.slice(i, ws));
            i = ws;
            continue;
          }
          if (ch === "=") {
            pushSpan(spans, "operator", "=");
            i += 1;
            continue;
          }
          if (ch === '"' || ch === "'") {
            const end = scanQuoted(line, i, ch);
            pushSpan(spans, "string", line.slice(i, end));
            i = end;
            continue;
          }
          if (isIdentStart(line.charCodeAt(i)) || ch === "@") {
            let aEnd = i + 1;
            while (aEnd < n && (isCssIdentPart(line.charCodeAt(aEnd)) || line[aEnd] === ":" || line[aEnd] === ".")) {
              aEnd += 1;
            }
            pushSpan(spans, "attr", line.slice(i, aEnd));
            i = aEnd;
            continue;
          }
          pushSpan(spans, "plain", ch);
          i += 1;
        }
        continue;
      }
    }

    // Plain text up to next `<`
    let nextLt = line.indexOf("<", i + 1);
    if (nextLt < 0) nextLt = n;
    pushSpan(spans, "plain", line.slice(i, nextLt));
    i = nextLt;
  }

  return spans;
}

function tokenizeMarkdown(line: string): CodeSpan[] {
  if (!line) return [];
  if (/^\s*#{1,6}\s/.test(line)) return [{ kind: "heading", text: line }];
  if (/^\s*(?:```|~~~)/.test(line)) return [{ kind: "comment", text: line }];
  if (/^\s*>/.test(line)) return [{ kind: "comment", text: line }];

  const spans: CodeSpan[] = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i]!;
    if (ch === "`") {
      const close = line.indexOf("`", i + 1);
      if (close > i) {
        pushSpan(spans, "string", line.slice(i, close + 1));
        i = close + 1;
        continue;
      }
    }
    if (ch === "[") {
      const closeBracket = line.indexOf("]", i + 1);
      if (closeBracket > i && line[closeBracket + 1] === "(") {
        const closeParen = line.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 1) {
          pushSpan(spans, "keyword", line.slice(i, closeBracket + 1));
          pushSpan(spans, "string", line.slice(closeBracket + 1, closeParen + 1));
          i = closeParen + 1;
          continue;
        }
      }
    }
    pushSpan(spans, "plain", ch);
    i += 1;
  }

  return spans;
}

function tokenizeYamlToml(line: string): CodeSpan[] {
  const spans: CodeSpan[] = [];
  const n = line.length;
  let i = 0;

  // Leading whitespace
  while (i < n && (line[i] === " " || line[i] === "\t")) i += 1;
  if (i > 0) pushSpan(spans, "plain", line.slice(0, i));
  if (i >= n) return spans;

  if (line[i] === "#") {
    pushSpan(spans, "comment", line.slice(i));
    return spans;
  }

  // TOML section header `[section]`
  if (line[i] === "[") {
    const close = line.indexOf("]", i + 1);
    if (close > i) {
      pushSpan(spans, "heading", line.slice(i, close + 1));
      i = close + 1;
    }
  }

  // Key before `:` or `=`
  const keyMatch = /^(-[ \t]+)?([A-Za-z0-9_.-]+)([ \t]*[:=])/.exec(line.slice(i));
  if (keyMatch) {
    if (keyMatch[1]) pushSpan(spans, "punctuation", keyMatch[1]);
    pushSpan(spans, "property", keyMatch[2]!);
    pushSpan(spans, "punctuation", keyMatch[3]!);
    i += keyMatch[0].length;
  }

  while (i < n) {
    const ch = line[i]!;
    const code = line.charCodeAt(i);
    if (ch === "#") {
      pushSpan(spans, "comment", line.slice(i));
      break;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(line, i, ch);
      pushSpan(spans, "string", line.slice(i, end));
      i = end;
      continue;
    }
    if (isDigit(code)) {
      const end = scanNumber(line, i);
      pushSpan(spans, "number", line.slice(i, end));
      i = end;
      continue;
    }
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < n && isIdentPart(line.charCodeAt(j))) j += 1;
      const word = line.slice(i, j);
      const kind: SyntaxTokenKind = word === "true" || word === "false" || word === "null" ? "boolean" : "plain";
      pushSpan(spans, kind, word);
      i = j;
      continue;
    }
    pushSpan(spans, "plain", ch);
    i += 1;
  }

  return spans;
}

interface CodeSyntaxProfile {
  keywords: Set<string>;
  booleans: Set<string>;
  types: Set<string>;
  lineComment: "//" | "#" | "--";
  blockComment: boolean;
  backtickString: boolean;
  caseInsensitiveKeywords?: boolean;
  shellVars?: boolean;
  jsxTags?: boolean;
}

function profileFor(lang: string): CodeSyntaxProfile | null {
  switch (lang) {
    case "ts":
    case "js":
      return {
        keywords: JS_TS_KEYWORDS,
        booleans: JS_TS_BOOLEANS,
        types: JS_TS_TYPES,
        lineComment: "//",
        blockComment: true,
        backtickString: true,
      };
    case "tsx":
    case "jsx":
      return {
        keywords: JS_TS_KEYWORDS,
        booleans: JS_TS_BOOLEANS,
        types: JS_TS_TYPES,
        lineComment: "//",
        blockComment: true,
        backtickString: true,
        jsxTags: true,
      };
    case "rs":
      return {
        keywords: RUST_KEYWORDS,
        booleans: RUST_BOOLEANS,
        types: RUST_TYPES,
        lineComment: "//",
        blockComment: true,
        backtickString: false,
      };
    case "py":
      return {
        keywords: PYTHON_KEYWORDS,
        booleans: PYTHON_BOOLEANS,
        types: PYTHON_TYPES,
        lineComment: "#",
        blockComment: false,
        backtickString: false,
      };
    case "go":
      return {
        keywords: GO_KEYWORDS,
        booleans: GO_BOOLEANS,
        types: GO_TYPES,
        lineComment: "//",
        blockComment: true,
        backtickString: true,
      };
    case "sh":
      return {
        keywords: SHELL_KEYWORDS,
        booleans: new Set(["true", "false"]),
        types: new Set(),
        lineComment: "#",
        blockComment: false,
        backtickString: true,
        shellVars: true,
      };
    case "sql":
      return {
        keywords: SQL_KEYWORDS,
        booleans: SQL_BOOLEANS,
        types: new Set(),
        lineComment: "--",
        blockComment: true,
        backtickString: false,
        caseInsensitiveKeywords: true,
      };
    case "c":
    case "cpp":
    case "java":
    case "kt":
    case "swift":
    case "php":
      return {
        keywords: C_LIKE_KEYWORDS,
        booleans: C_LIKE_BOOLEANS,
        types: new Set(),
        lineComment: "//",
        blockComment: true,
        backtickString: false,
      };
    case "rb":
      return {
        keywords: PYTHON_KEYWORDS,
        booleans: new Set(["true", "false", "nil"]),
        types: new Set(),
        lineComment: "#",
        blockComment: false,
        backtickString: false,
      };
    default:
      return null;
  }
}

function tokenizeGenericCode(line: string, profile: CodeSyntaxProfile): CodeSpan[] {
  const spans: CodeSpan[] = [];
  const n = line.length;
  let i = 0;

  while (i < n) {
    const ch = line[i]!;
    const code = line.charCodeAt(i);

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r") {
      let j = i + 1;
      while (j < n && (line[j] === " " || line[j] === "\t" || line[j] === "\r")) j += 1;
      pushSpan(spans, "plain", line.slice(i, j));
      i = j;
      continue;
    }

    // Line comments
    if (
      (profile.lineComment === "//" && ch === "/" && line[i + 1] === "/") ||
      (profile.lineComment === "#" && ch === "#") ||
      (profile.lineComment === "--" && ch === "-" && line[i + 1] === "-")
    ) {
      pushSpan(spans, "comment", line.slice(i));
      break;
    }

    // Block comments `/* ... */`
    if (profile.blockComment && ch === "/" && line[i + 1] === "*") {
      const close = line.indexOf("*/", i + 2);
      const end = close >= 0 ? close + 2 : n;
      pushSpan(spans, "comment", line.slice(i, end));
      i = end;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || (profile.backtickString && ch === "`")) {
      // Rust lifetimes like `'a` should not swallow the rest of the line as an unclosed string.
      if (ch === "'" && profile.keywords === RUST_KEYWORDS) {
        const nextCode = i + 1 < n ? line.charCodeAt(i + 1) : 0;
        if (isIdentStart(nextCode) && line[i + 2] !== "'") {
          let j = i + 2;
          while (j < n && isIdentPart(line.charCodeAt(j))) j += 1;
          pushSpan(spans, "type", line.slice(i, j));
          i = j;
          continue;
        }
      }
      const end = scanQuoted(line, i, ch);
      pushSpan(spans, "string", line.slice(i, end));
      i = end;
      continue;
    }

    // Shell variables `$VAR` / `${VAR}`
    if (profile.shellVars && ch === "$") {
      if (line[i + 1] === "{") {
        const close = line.indexOf("}", i + 2);
        const end = close >= 0 ? close + 1 : n;
        pushSpan(spans, "property", line.slice(i, end));
        i = end;
        continue;
      }
      if (i + 1 < n && isIdentStart(line.charCodeAt(i + 1))) {
        let j = i + 2;
        while (j < n && isIdentPart(line.charCodeAt(j))) j += 1;
        pushSpan(spans, "property", line.slice(i, j));
        i = j;
        continue;
      }
    }

    // JSX tag name `<Text>` / `</Text>`
    if (profile.jsxTags && ch === "<") {
      let j = i + 1;
      if (line[j] === "/") j += 1;
      if (j < n && isIdentStart(line.charCodeAt(j))) {
        let nameEnd = j + 1;
        while (nameEnd < n && (isIdentPart(line.charCodeAt(nameEnd)) || line[nameEnd] === ".")) nameEnd += 1;
        pushSpan(spans, "punctuation", line.slice(i, j));
        pushSpan(spans, "tag", line.slice(j, nameEnd));
        i = nameEnd;
        continue;
      }
    }

    // Numbers
    if (isDigit(code)) {
      const end = scanNumber(line, i);
      pushSpan(spans, "number", line.slice(i, end));
      i = end;
      continue;
    }

    // Identifiers, keywords, booleans, types
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < n && isIdentPart(line.charCodeAt(j))) j += 1;
      const word = line.slice(i, j);
      const lookup = profile.caseInsensitiveKeywords ? word.toUpperCase() : word;
      let kind: SyntaxTokenKind = "plain";
      if (profile.keywords.has(lookup)) {
        kind = "keyword";
      } else if (profile.booleans.has(lookup)) {
        kind = "boolean";
      } else if (profile.types.has(word) || (code >= 65 && code <= 90 && word.length > 1 && /[a-z]/.test(word))) {
        kind = "type";
      } else if (i > 0 && line[i - 1] === ".") {
        kind = "property";
      }
      pushSpan(spans, kind, word);
      i = j;
      continue;
    }

    // Operators & punctuation
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === "," || ch === ";" || ch === ".") {
      pushSpan(spans, "punctuation", ch);
      i += 1;
      continue;
    }

    if (
      ch === "=" ||
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "!" ||
      ch === "&" ||
      ch === "|" ||
      ch === "?" ||
      ch === ":" ||
      ch === "<" ||
      ch === ">"
    ) {
      pushSpan(spans, "operator", ch);
      i += 1;
      continue;
    }

    pushSpan(spans, "plain", ch);
    i += 1;
  }

  return spans;
}

/**
 * Tokenizes a single line of source code into lossless syntax-highlighted spans.
 * Guarantees `tokenizeCodeLine(line, lang).map((s) => s.text).join("") === line`.
 */
export function tokenizeCodeLine(line: string, lang: string): CodeSpan[] {
  if (!line) return [];
  const norm = detectCodeLanguage(lang);

  switch (norm) {
    case "diff":
      return tokenizeDiff(line);
    case "json":
      return tokenizeJson(line);
    case "css":
      return tokenizeCss(line);
    case "html":
      return tokenizeHtml(line);
    case "md":
      return tokenizeMarkdown(line);
    case "yaml":
    case "toml":
      return tokenizeYamlToml(line);
    default: {
      const profile = profileFor(norm);
      if (!profile) return [{ kind: "plain", text: line }];
      return tokenizeGenericCode(line, profile);
    }
  }
}
