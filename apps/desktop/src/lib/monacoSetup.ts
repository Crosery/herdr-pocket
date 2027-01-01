import type { editor as MonacoEditorNs } from "monaco-editor";
import type { CodeLanguage } from "./syntaxHighlight";

/**
 * Pure, DOM-optional helpers and constants for the desktop professional code editor.
 * Kept free of runtime `monaco-editor` or Vite `?worker` imports so cold startup
 * incurs zero bundle cost and Node unit tests can import this module directly.
 */

/** Files larger than 2 MiB enter lightweight editor mode to keep typing responsive. */
export const MONACO_LARGE_FILE_BYTES = 2 * 1024 * 1024;

/** Single lines longer than 100K chars disable expensive tokenization and soft-wrap. */
export const MONACO_LONG_LINE_CHARS = 100_000;

/** Tokenization line length cap in normal editing mode. */
export const MONACO_MAX_TOKENIZATION_LINE_LENGTH_NORMAL = 20_000;

/** Tokenization line length cap in large-file / minified-file protection mode. */
export const MONACO_MAX_TOKENIZATION_LINE_LENGTH_LARGE = 2_000;

/** Default indentation width matching Pocket's standard codebase convention. */
export const MONACO_DEFAULT_TAB_SIZE = 2;

export const MONACO_POCKET_THEME_LIGHT = "pocket-light";
export const MONACO_POCKET_THEME_DARK = "pocket-dark";

export interface MonacoLanguageChoice {
  value: string;
  label: string;
  group: string;
}

/** Curated 50+ language options supported natively by the bundled editor engine. */
export const MONACO_LANGUAGE_CHOICES: readonly MonacoLanguageChoice[] = [
  { value: "typescript", label: "TypeScript", group: "常用语言" },
  { value: "javascript", label: "JavaScript", group: "常用语言" },
  { value: "json", label: "JSON", group: "常用语言" },
  { value: "html", label: "HTML", group: "常用语言" },
  { value: "css", label: "CSS", group: "常用语言" },
  { value: "scss", label: "SCSS", group: "常用语言" },
  { value: "less", label: "Less", group: "常用语言" },
  { value: "markdown", label: "Markdown", group: "常用语言" },
  { value: "mdx", label: "MDX", group: "常用语言" },
  { value: "python", label: "Python", group: "常用语言" },
  { value: "rust", label: "Rust", group: "常用语言" },
  { value: "go", label: "Go", group: "常用语言" },
  { value: "shell", label: "Shell / Bash", group: "常用语言" },
  { value: "yaml", label: "YAML", group: "常用语言" },
  { value: "sql", label: "SQL", group: "常用语言" },
  { value: "plaintext", label: "Plain Text", group: "常用语言" },

  { value: "c", label: "C", group: "系统与服务端" },
  { value: "cpp", label: "C++", group: "系统与服务端" },
  { value: "csharp", label: "C#", group: "系统与服务端" },
  { value: "java", label: "Java", group: "系统与服务端" },
  { value: "kotlin", label: "Kotlin", group: "系统与服务端" },
  { value: "swift", label: "Swift", group: "系统与服务端" },
  { value: "objective-c", label: "Objective-C", group: "系统与服务端" },
  { value: "dart", label: "Dart", group: "系统与服务端" },
  { value: "php", label: "PHP", group: "系统与服务端" },
  { value: "ruby", label: "Ruby", group: "系统与服务端" },
  { value: "perl", label: "Perl", group: "系统与服务端" },
  { value: "lua", label: "Lua", group: "系统与服务端" },
  { value: "scala", label: "Scala", group: "系统与服务端" },
  { value: "elixir", label: "Elixir", group: "系统与服务端" },
  { value: "clojure", label: "Clojure", group: "系统与服务端" },
  { value: "fsharp", label: "F#", group: "系统与服务端" },
  { value: "julia", label: "Julia", group: "系统与服务端" },
  { value: "r", label: "R", group: "系统与服务端" },
  { value: "pascal", label: "Pascal", group: "系统与服务端" },
  { value: "vb", label: "Visual Basic", group: "系统与服务端" },
  { value: "solidity", label: "Solidity", group: "系统与服务端" },
  { value: "wgsl", label: "WGSL", group: "系统与服务端" },

  { value: "xml", label: "XML / SVG", group: "标记、查询与脚本" },
  { value: "ini", label: "INI / TOML", group: "标记、查询与脚本" },
  { value: "dockerfile", label: "Dockerfile", group: "标记、查询与脚本" },
  { value: "hcl", label: "HCL / Terraform", group: "标记、查询与脚本" },
  { value: "bicep", label: "Bicep", group: "标记、查询与脚本" },
  { value: "graphql", label: "GraphQL", group: "标记、查询与脚本" },
  { value: "protobuf", label: "Protocol Buffers", group: "标记、查询与脚本" },
  { value: "mysql", label: "MySQL", group: "标记、查询与脚本" },
  { value: "pgsql", label: "PostgreSQL", group: "标记、查询与脚本" },
  { value: "cypher", label: "Cypher", group: "标记、查询与脚本" },
  { value: "sparql", label: "SPARQL", group: "标记、查询与脚本" },
  { value: "powershell", label: "PowerShell", group: "标记、查询与脚本" },
  { value: "bat", label: "Batch", group: "标记、查询与脚本" },
  { value: "handlebars", label: "Handlebars", group: "标记、查询与脚本" },
  { value: "pug", label: "Pug", group: "标记、查询与脚本" },
  { value: "liquid", label: "Liquid", group: "标记、查询与脚本" },
  { value: "twig", label: "Twig", group: "标记、查询与脚本" },
  { value: "razor", label: "Razor", group: "标记、查询与脚本" },
  { value: "restructuredtext", label: "reStructuredText", group: "标记、查询与脚本" },
  { value: "coffee", label: "CoffeeScript", group: "标记、查询与脚本" },
  { value: "scheme", label: "Scheme", group: "标记、查询与脚本" },
  { value: "tcl", label: "Tcl", group: "标记、查询与脚本" },
  { value: "systemverilog", label: "SystemVerilog", group: "标记、查询与脚本" },
  { value: "typespec", label: "TypeSpec", group: "标记、查询与脚本" },
];

const EXACT_FILENAME_LANG_MAP: Record<string, string> = {
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  makefile: "shell",
  gnumakefile: "shell",
  jenkinsfile: "java",
  vagrantfile: "ruby",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  fastfile: "ruby",
  brewfile: "ruby",
  "cmakelists.txt": "shell",
  "cargo.lock": "ini",
  "go.mod": "go",
  "go.sum": "plaintext",
  ".bashrc": "shell",
  ".bash_profile": "shell",
  ".zshrc": "shell",
  ".zprofile": "shell",
  ".profile": "shell",
  ".env": "ini",
  ".env.local": "ini",
  ".env.example": "ini",
  ".env.development": "ini",
  ".env.production": "ini",
  ".editorconfig": "ini",
  ".gitconfig": "ini",
  ".npmrc": "ini",
  ".gitignore": "ini",
  ".dockerignore": "ini",
  ".prettierrc": "json",
  ".eslintrc": "json",
  ".babelrc": "json",
  "tsconfig.json": "json",
  "jsconfig.json": "json",
};

const EXT_LANG_MAP: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  "d.ts": "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  json5: "json",
  geojson: "json",
  webmanifest: "json",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xhtml: "html",
  vue: "html",
  svelte: "html",
  astro: "html",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  xaml: "xml",
  csproj: "xml",
  vbproj: "xml",
  pom: "xml",
  xsd: "xml",
  xsl: "xml",
  md: "markdown",
  markdown: "markdown",
  mkd: "markdown",
  mdx: "mdx",
  py: "python",
  pyi: "python",
  pyw: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  ino: "cpp",
  m: "objective-c",
  mm: "objective-c",
  cs: "csharp",
  fs: "fsharp",
  fsx: "fsharp",
  fsi: "fsharp",
  php: "php",
  phtml: "php",
  rb: "ruby",
  gemspec: "ruby",
  pl: "perl",
  pm: "perl",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ksh: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  bat: "bat",
  cmd: "bat",
  sql: "sql",
  mysql: "mysql",
  pgsql: "pgsql",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  service: "ini",
  env: "ini",
  dockerfile: "dockerfile",
  tf: "hcl",
  tfvars: "hcl",
  hcl: "hcl",
  bicep: "bicep",
  graphql: "graphql",
  gql: "graphql",
  proto: "protobuf",
  lua: "lua",
  r: "r",
  rmd: "markdown",
  dart: "dart",
  scala: "scala",
  sc: "scala",
  ex: "elixir",
  exs: "elixir",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  edn: "clojure",
  jl: "julia",
  pas: "pascal",
  pp: "pascal",
  vb: "vb",
  sol: "solidity",
  wgsl: "wgsl",
  hbs: "handlebars",
  handlebars: "handlebars",
  pug: "pug",
  jade: "pug",
  liquid: "liquid",
  twig: "twig",
  cshtml: "razor",
  razor: "razor",
  rst: "restructuredtext",
  coffee: "coffee",
  scm: "scheme",
  ss: "scheme",
  tcl: "tcl",
  sv: "systemverilog",
  svh: "systemverilog",
  v: "systemverilog",
  tsp: "typespec",
  cypher: "cypher",
  cql: "cypher",
  rq: "sparql",
  sparql: "sparql",
  abap: "abap",
  cls: "apex",
  txt: "plaintext",
  log: "plaintext",
  csv: "plaintext",
  tsv: "plaintext",
};

const CODE_LANG_FALLBACK: Record<CodeLanguage, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  rust: "rust",
  go: "go",
  c: "cpp",
  java: "java",
  swift: "swift",
  json: "json",
  html: "html",
  css: "css",
  sh: "shell",
  yaml: "yaml",
  toml: "ini",
  sql: "sql",
  md: "markdown",
  plain: "plaintext",
};

/** Maps a workspace file path (and optional read-only highlighter hint) to a Monaco language ID. */
export function resolveMonacoLanguageId(filePath: string, fallbackCodeLang?: CodeLanguage): string {
  const normalized = (filePath || "").replace(/\\/g, "/").trim();
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (base) {
    if (EXACT_FILENAME_LANG_MAP[base]) {
      return EXACT_FILENAME_LANG_MAP[base]!;
    }
    if (base.startsWith("dockerfile.")) return "dockerfile";
    if (base.startsWith(".env.")) return "ini";
    if (base.endsWith(".d.ts")) return "typescript";
    const dot = base.lastIndexOf(".");
    if (dot > 0 && dot < base.length - 1) {
      const ext = base.slice(dot + 1);
      if (EXT_LANG_MAP[ext]) {
        return EXT_LANG_MAP[ext]!;
      }
    }
  }
  if (fallbackCodeLang && CODE_LANG_FALLBACK[fallbackCodeLang]) {
    return CODE_LANG_FALLBACK[fallbackCodeLang]!;
  }
  return "plaintext";
}

export function getMonacoLanguageDisplayLabel(languageId: string): string {
  const match = MONACO_LANGUAGE_CHOICES.find((item) => item.value === languageId);
  return match ? match.label : languageId || "Plain Text";
}

export interface LargeFileEditorProfile {
  isLargeFile: boolean;
  reason: "bytes" | "long-line" | null;
  byteSize: number;
  lineCount: number;
  maxLineLen: number;
  disableMinimap: boolean;
  disableWordWrap: boolean;
  disableStickyScroll: boolean;
  disableFolding: boolean;
  maxTokenizationLineLength: number;
}

const UTF8_ENCODER = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

export function estimateUtf8Bytes(text: string): number {
  if (!text) return 0;
  if (UTF8_ENCODER) return UTF8_ENCODER.encode(text).byteLength;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Evaluates whether a document triggers large-file / minified-line safeguards
 * (> 2 MiB UTF-8 or any single line > 100,000 chars).
 */
export function evaluateLargeFileEditorProfile(text: string): LargeFileEditorProfile {
  const byteSize = estimateUtf8Bytes(text);
  let lineCount = 1;
  let maxLineLen = 0;
  let curLen = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      if (curLen > maxLineLen) maxLineLen = curLen;
      curLen = 0;
      lineCount += 1;
    } else if (code !== 13) {
      curLen += 1;
    }
  }
  if (curLen > maxLineLen) maxLineLen = curLen;

  const overBytes = byteSize > MONACO_LARGE_FILE_BYTES;
  const overLongLine = maxLineLen > MONACO_LONG_LINE_CHARS;
  const isLargeFile = overBytes || overLongLine;
  return {
    isLargeFile,
    reason: overBytes ? "bytes" : overLongLine ? "long-line" : null,
    byteSize,
    lineCount,
    maxLineLen,
    disableMinimap: isLargeFile,
    disableWordWrap: isLargeFile,
    disableStickyScroll: isLargeFile,
    disableFolding: isLargeFile,
    maxTokenizationLineLength: isLargeFile
      ? MONACO_MAX_TOKENIZATION_LINE_LENGTH_LARGE
      : MONACO_MAX_TOKENIZATION_LINE_LENGTH_NORMAL,
  };
}

/** Returns true when an event target lies inside a mounted Monaco editor surface or widget. */
export function isMonacoEditorDomTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const node = target as { closest?: (sel: string) => unknown; parentElement?: { closest?: (sel: string) => unknown } | null };
  if (typeof node.closest === "function") {
    return Boolean(node.closest(".monaco-editor, .pocket-monaco-host, .monaco-dialog-box, .quick-input-widget"));
  }
  if (node.parentElement && typeof node.parentElement.closest === "function") {
    return Boolean(
      node.parentElement.closest(".monaco-editor, .pocket-monaco-host, .monaco-dialog-box, .quick-input-widget"),
    );
  }
  return false;
}

export interface KeyEventShortcutLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
}

/**
 * Returns true when DesktopShell / App global keydown listeners must yield the shortcut
 * directly to a focused code editor so native editing shortcuts are never hijacked.
 */
export function shouldDesktopShellYieldKeyToMonaco(ev: KeyEventShortcutLike): boolean {
  if (!isMonacoEditorDomTarget(ev.target)) return false;

  const key = ev.key;
  const lower = key.toLowerCase();
  const mod = ev.metaKey || ev.ctrlKey;

  // Escape always goes to Monaco first (closes Find/Replace, QuickInput, hover, or multi-cursor);
  // PocketMonacoEditor invokes onRequestExit only when clean.
  if (key === "Escape") return true;

  // Function keys owned by the editor (F1 command palette, F2 rename, F3 find next, F8 markers).
  if (key === "F1" || key === "F2" || key === "F3" || key === "F8" || key === "F9") {
    return true;
  }

  // Alt-only line operations & word wrap (Alt+Z, Alt+Up/Down, Shift+Alt+Up/Down).
  if (ev.altKey && !mod) {
    if (lower === "z" || key === "ArrowUp" || key === "ArrowDown") {
      return true;
    }
  }

  // Ctrl+G opens Go to Line on all platforms (including macOS where Cmd is primary mod).
  if (ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && lower === "g") {
    return true;
  }

  if (!mod) return false;

  // Core Mod shortcuts owned by the editor when focused.
  if (!ev.altKey) {
    if (
      lower === "s" ||
      lower === "f" ||
      lower === "h" ||
      (lower === "d" && !ev.shiftKey) ||
      lower === "g" ||
      lower === "/" ||
      lower === "z" ||
      lower === "y" ||
      lower === "a" ||
      lower === "c" ||
      lower === "x" ||
      lower === "v" ||
      lower === "l" ||
      lower === "u" ||
      lower === "[" ||
      lower === "]" ||
      lower === "." ||
      (key === "Enter" && !ev.shiftKey)
    ) {
      return true;
    }
    // Delete line (Mod+Shift+K) belongs to editor; leave bare Mod+K available if not shifted.
    if (ev.shiftKey && lower === "k") {
      return true;
    }
  } else {
    // macOS Cmd+Option+F (Find & Replace) and Cmd+Option+Up/Down (Add Cursor Above/Below).
    if (lower === "f" || key === "ArrowUp" || key === "ArrowDown") {
      return true;
    }
  }

  return false;
}

/** Converts CSS `#hex`, `rgb(...)`, or `rgba(...)` strings into `#rrggbb` or `#rrggbbaa` for Monaco themes. */
export function normalizeCssColorToHex(raw: string | undefined, fallbackHex: string): string {
  const input = (raw ?? "").trim();
  if (!input) return fallbackHex;

  const shortHex = /^#([0-9a-f]{3,4})$/i.exec(input);
  if (shortHex) {
    const chars = shortHex[1]!.split("");
    return `#${chars.map((ch) => `${ch}${ch}`).join("").toUpperCase()}`;
  }
  const fullHex = /^#([0-9a-f]{6}|[0-9a-f]{8})$/i.exec(input);
  if (fullHex) {
    return `#${fullHex[1]!.toUpperCase()}`;
  }
  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(
    input,
  );
  if (rgbMatch) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3]))));
    const hexRgb = [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("").toUpperCase();
    if (rgbMatch[4] !== undefined) {
      const rawA = rgbMatch[4].trim();
      const alphaFloat = rawA.endsWith("%") ? Number.parseFloat(rawA) / 100 : Number.parseFloat(rawA);
      if (Number.isFinite(alphaFloat)) {
        const a = Math.max(0, Math.min(255, Math.round(alphaFloat * 255)));
        return `#${hexRgb}${a.toString(16).padStart(2, "0").toUpperCase()}`;
      }
    }
    return `#${hexRgb}`;
  }
  return fallbackHex;
}

function stripHash(hex: string): string {
  return hex.replace(/^#/, "").slice(0, 6);
}

function withAlpha(hex: string, alphaHex: string): string {
  return `#${stripHash(hex)}${alphaHex}`;
}

export interface PocketThemeCssVars {
  surface?: string;
  surface2?: string;
  surface3?: string;
  ink?: string;
  muted?: string;
  faint?: string;
  divider?: string;
  accentText?: string;
  accentSoft?: string;
  warnSoft?: string;
  warnText?: string;
  skySoft?: string;
  blushText?: string;
  synComment?: string;
  synKeyword?: string;
  synString?: string;
  synNumber?: string;
  synType?: string;
  synFn?: string;
  synProp?: string;
  synOperator?: string;
  synTag?: string;
  synAttr?: string;
  synVar?: string;
  synPunct?: string;
}

/** Reads live Pocket theme CSS custom properties from `document.documentElement`. */
export function readPocketThemeCssVars(): PocketThemeCssVars {
  if (typeof document === "undefined" || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return {};
  }
  const style = window.getComputedStyle(document.documentElement);
  const get = (name: string) => style.getPropertyValue(name).trim() || undefined;
  return {
    surface: get("--surface"),
    surface2: get("--surface-2"),
    surface3: get("--surface-3"),
    ink: get("--ink"),
    muted: get("--muted"),
    faint: get("--faint"),
    divider: get("--divider"),
    accentText: get("--accent-text"),
    accentSoft: get("--accent-soft"),
    warnSoft: get("--warn-soft"),
    warnText: get("--warn-text"),
    skySoft: get("--sky-soft"),
    blushText: get("--blush-text"),
    synComment: get("--syn-comment"),
    synKeyword: get("--syn-keyword"),
    synString: get("--syn-string"),
    synNumber: get("--syn-number"),
    synType: get("--syn-type"),
    synFn: get("--syn-fn"),
    synProp: get("--syn-prop"),
    synOperator: get("--syn-operator"),
    synTag: get("--syn-tag"),
    synAttr: get("--syn-attr"),
    synVar: get("--syn-var"),
    synPunct: get("--syn-punct"),
  };
}

/**
 * Builds the `pocket-light` or `pocket-dark` Monaco theme strictly from Pocket CSS tokens
 * (with token-aligned neutral fallbacks for SSR/tests).
 */
export function buildPocketMonacoThemeData(
  scheme: "light" | "dark",
  vars: PocketThemeCssVars = {},
): MonacoEditorNs.IStandaloneThemeData {
  const isDark = scheme === "dark";

  const surface = normalizeCssColorToHex(vars.surface, isDark ? "#16171C" : "#FAFBFD");
  const surface2 = normalizeCssColorToHex(vars.surface2, isDark ? "#1E2027" : "#F8F9FA");
  const surface3 = normalizeCssColorToHex(vars.surface3, isDark ? "#272932" : "#F1F3F5");
  const ink = normalizeCssColorToHex(vars.ink, isDark ? "#F4F4F5" : "#111827");
  const muted = normalizeCssColorToHex(vars.muted, isDark ? "#A1A1AA" : "#52525B");
  const faint = normalizeCssColorToHex(vars.faint, "#71717A");
  const divider = normalizeCssColorToHex(vars.divider, isDark ? "#2A2D37" : "#E5E7EB");
  const accentText = normalizeCssColorToHex(vars.accentText, isDark ? "#93C5FD" : "#1D4ED8");
  const accentSoft = normalizeCssColorToHex(vars.accentSoft, isDark ? "#1E293B" : "#EFF6FF");
  const warnText = normalizeCssColorToHex(vars.warnText, isDark ? "#FFD089" : "#A16207");
  const skySoft = normalizeCssColorToHex(vars.skySoft, isDark ? "#1C3240" : "#E0F2FE");
  const blushText = normalizeCssColorToHex(vars.blushText, isDark ? "#FFA3AF" : "#B91C1C");

  const synComment = stripHash(normalizeCssColorToHex(vars.synComment, "#71717A"));
  const synKeyword = stripHash(normalizeCssColorToHex(vars.synKeyword, isDark ? "#93C5FD" : "#1D4ED8"));
  const synString = stripHash(normalizeCssColorToHex(vars.synString, isDark ? "#7EE2B8" : "#157347"));
  const synNumber = stripHash(normalizeCssColorToHex(vars.synNumber, isDark ? "#F8C078" : "#A65200"));
  const synType = stripHash(normalizeCssColorToHex(vars.synType, isDark ? "#A5B4FC" : "#4338CA"));
  const synFn = stripHash(normalizeCssColorToHex(vars.synFn, isDark ? "#82CFFF" : "#1A5FB4"));
  const synProp = stripHash(normalizeCssColorToHex(vars.synProp, isDark ? "#7CE0E8" : "#0E6B74"));
  const synOperator = stripHash(normalizeCssColorToHex(vars.synOperator, isDark ? "#93C5FD" : "#1D4ED8"));
  const synTag = stripHash(normalizeCssColorToHex(vars.synTag, isDark ? "#FF8FB3" : "#B42352"));
  const synAttr = stripHash(normalizeCssColorToHex(vars.synAttr, isDark ? "#A5B4FC" : "#4338CA"));
  const synVar = stripHash(normalizeCssColorToHex(vars.synVar, isDark ? "#FFCA80" : "#9A4D00"));
  const synPunct = stripHash(normalizeCssColorToHex(vars.synPunct, isDark ? "#A1A1AA" : "#52525B"));

  return {
    base: isDark ? "vs-dark" : "vs",
    inherit: true,
    rules: [
      { token: "", foreground: stripHash(ink) },
      { token: "comment", foreground: synComment, fontStyle: "italic" },
      { token: "comment.doc", foreground: synComment, fontStyle: "italic" },
      { token: "keyword", foreground: synKeyword, fontStyle: "bold" },
      { token: "keyword.control", foreground: synKeyword, fontStyle: "bold" },
      { token: "storage", foreground: synKeyword },
      { token: "string", foreground: synString },
      { token: "string.escape", foreground: synNumber },
      { token: "regexp", foreground: synTag },
      { token: "number", foreground: synNumber },
      { token: "constant", foreground: synNumber },
      { token: "type", foreground: synType },
      { token: "type.identifier", foreground: synType },
      { token: "class", foreground: synType },
      { token: "interface", foreground: synType },
      { token: "entity.name.function", foreground: synFn },
      { token: "function", foreground: synFn },
      { token: "support.function", foreground: synFn },
      { token: "attribute.name", foreground: synAttr },
      { token: "attribute.value", foreground: synString },
      { token: "key", foreground: synProp },
      { token: "string.key.json", foreground: synProp },
      { token: "string.value.json", foreground: synString },
      { token: "variable", foreground: synVar },
      { token: "variable.predefined", foreground: synProp },
      { token: "tag", foreground: synTag },
      { token: "metatag", foreground: synTag },
      { token: "operator", foreground: synOperator },
      { token: "delimiter", foreground: synPunct },
      { token: "delimiter.bracket", foreground: synPunct },
    ],
    colors: {
      "editor.background": surface,
      "editor.foreground": ink,
      "editorGutter.background": surface2,
      "editorLineNumber.foreground": faint,
      "editorLineNumber.activeForeground": ink,
      "editor.lineHighlightBackground": isDark ? withAlpha(surface3, "B8") : withAlpha(surface2, "E6"),
      "editor.lineHighlightBorder": withAlpha(divider, "00"),
      "editor.selectionBackground": isDark ? withAlpha(accentText, "3D") : withAlpha(accentText, "29"),
      "editor.inactiveSelectionBackground": isDark ? withAlpha(accentText, "24") : withAlpha(skySoft, "B8"),
      "editor.selectionHighlightBackground": isDark ? withAlpha(accentText, "24") : withAlpha(accentSoft, "D0"),
      "editor.wordHighlightBackground": isDark ? withAlpha(accentText, "22") : withAlpha(accentSoft, "CC"),
      "editor.wordHighlightStrongBackground": isDark ? withAlpha(accentText, "36") : withAlpha(skySoft, "CC"),
      "editor.findMatchBackground": withAlpha(warnText, isDark ? "55" : "48"),
      "editor.findMatchHighlightBackground": withAlpha(warnText, isDark ? "2E" : "26"),
      "editor.findMatchBorder": warnText,
      "editorCursor.foreground": accentText,
      "editorWhitespace.foreground": withAlpha(faint, "45"),
      "editorIndentGuide.background1": withAlpha(divider, isDark ? "88" : "B0"),
      "editorIndentGuide.activeBackground1": withAlpha(accentText, isDark ? "7A" : "66"),
      "editorBracketMatch.background": withAlpha(accentText, isDark ? "2E" : "22"),
      "editorBracketMatch.border": withAlpha(accentText, "88"),
      "editorBracketHighlight.foreground1": `#${synKeyword}`,
      "editorBracketHighlight.foreground2": `#${synType}`,
      "editorBracketHighlight.foreground3": `#${synProp}`,
      "editorBracketHighlight.foreground4": `#${synNumber}`,
      "editorWidget.background": surface2,
      "editorWidget.foreground": ink,
      "editorWidget.border": divider,
      "editorHoverWidget.background": surface2,
      "editorHoverWidget.border": divider,
      "editorSuggestWidget.background": surface2,
      "editorSuggestWidget.border": divider,
      "editorSuggestWidget.selectedBackground": surface3,
      "editorSuggestWidget.foreground": ink,
      "quickInput.background": surface2,
      "quickInput.foreground": ink,
      "quickInputList.focusBackground": surface3,
      "quickInputList.focusForeground": ink,
      "input.background": surface,
      "input.foreground": ink,
      "input.border": divider,
      "input.placeholderForeground": faint,
      "inputOption.activeBorder": accentText,
      "inputOption.activeBackground": accentSoft,
      "inputOption.activeForeground": accentText,
      "focusBorder": accentText,
      "list.hoverBackground": surface3,
      "list.activeSelectionBackground": surface3,
      "list.activeSelectionForeground": ink,
      "minimap.background": surface,
      "minimapSlider.background": withAlpha(muted, isDark ? "28" : "1E"),
      "minimapSlider.hoverBackground": withAlpha(muted, isDark ? "44" : "34"),
      "minimapSlider.activeBackground": withAlpha(muted, isDark ? "5C" : "48"),
      "editorStickyScroll.background": surface2,
      "editorStickyScrollHover.background": surface3,
      "editorStickyScroll.border": divider,
      "scrollbarSlider.background": withAlpha(muted, isDark ? "2E" : "24"),
      "scrollbarSlider.hoverBackground": withAlpha(muted, isDark ? "4C" : "3E"),
      "scrollbarSlider.activeBackground": withAlpha(muted, isDark ? "66" : "56"),
      "editorError.foreground": blushText,
      "editorWarning.foreground": warnText,
      "editorOverviewRuler.border": divider,
    },
  };
}

/** Reads active `--ts` scale and `--font-mono` family from root computed style for Monaco options. */
export function readPocketEditorTypography(): { fontSize: number; lineHeight: number; fontFamily: string } {
  const defaultFontFamily =
    '"Pocket Maple Mono", ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "PingFang SC", "Microsoft YaHei UI", monospace';
  if (typeof document === "undefined" || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return { fontSize: 13, lineHeight: 21, fontFamily: defaultFontFamily };
  }
  const style = window.getComputedStyle(document.documentElement);
  const rawScale = Number.parseFloat(style.getPropertyValue("--ts").trim());
  const scale = Number.isFinite(rawScale) && rawScale >= 0.75 && rawScale <= 1.6 ? rawScale : 1;
  const fontSize = Math.round(13 * scale * 10) / 10;
  const lineHeight = Math.round(fontSize * 1.62);
  const fontFamily = style.getPropertyValue("--font-mono").trim() || defaultFontFamily;
  return { fontSize, lineHeight, fontFamily };
}

export interface MonacoThemeEditorApi {
  editor: {
    defineTheme(themeName: string, themeData: MonacoEditorNs.IStandaloneThemeData): void;
    setTheme(themeName: string): void;
  };
}

export interface MonacoPrewarmEditorApi extends MonacoThemeEditorApi {
  editor: MonacoThemeEditorApi["editor"] & {
    createModel(value: string, language?: string): { dispose(): void };
  };
}

interface ThemeSyncMemo {
  lastDefinedPaletteSig: string | null;
  lastAppliedThemeName: string | null;
}

const themeSyncMemoByMonaco = new WeakMap<object, ThemeSyncMemo>();
const prewarmedMonacoInstances = new WeakSet<object>();

function computePocketPaletteSignature(activeScheme: "light" | "dark", vars: PocketThemeCssVars): string {
  return [
    activeScheme,
    vars.surface ?? "",
    vars.surface2 ?? "",
    vars.surface3 ?? "",
    vars.ink ?? "",
    vars.muted ?? "",
    vars.faint ?? "",
    vars.divider ?? "",
    vars.accentText ?? "",
    vars.accentSoft ?? "",
    vars.warnSoft ?? "",
    vars.warnText ?? "",
    vars.skySoft ?? "",
    vars.blushText ?? "",
    vars.synComment ?? "",
    vars.synKeyword ?? "",
    vars.synString ?? "",
    vars.synNumber ?? "",
    vars.synType ?? "",
    vars.synFn ?? "",
    vars.synProp ?? "",
    vars.synOperator ?? "",
    vars.synTag ?? "",
    vars.synAttr ?? "",
    vars.synVar ?? "",
    vars.synPunct ?? "",
  ].join("|");
}

function detectDocumentColorScheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
}

/**
 * Registers or refreshes `pocket-light` and `pocket-dark` Monaco themes from current CSS variables.
 * Memoized per Monaco instance by active CSS palette signature + theme name so identical calls skip
 * redundant `defineTheme()` / `setTheme()` work while custom preset and light/dark switches update immediately.
 */
export function syncPocketMonacoThemes(
  monaco: MonacoThemeEditorApi,
  activeScheme: "light" | "dark",
  varsOverride?: PocketThemeCssVars,
): string {
  const liveVars = varsOverride ?? readPocketThemeCssVars();
  const paletteSig = computePocketPaletteSignature(activeScheme, liveVars);
  const themeName = activeScheme === "dark" ? MONACO_POCKET_THEME_DARK : MONACO_POCKET_THEME_LIGHT;
  const cacheKey = monaco as unknown as object;
  let memo = themeSyncMemoByMonaco.get(cacheKey);
  if (!memo) {
    memo = { lastDefinedPaletteSig: null, lastAppliedThemeName: null };
    themeSyncMemoByMonaco.set(cacheKey, memo);
  }

  let redefined = false;
  if (memo.lastDefinedPaletteSig !== paletteSig) {
    monaco.editor.defineTheme(
      MONACO_POCKET_THEME_LIGHT,
      buildPocketMonacoThemeData("light", activeScheme === "light" ? liveVars : {}),
    );
    monaco.editor.defineTheme(
      MONACO_POCKET_THEME_DARK,
      buildPocketMonacoThemeData("dark", activeScheme === "dark" ? liveVars : {}),
    );
    memo.lastDefinedPaletteSig = paletteSig;
    redefined = true;
  }

  if (redefined || memo.lastAppliedThemeName !== themeName) {
    monaco.editor.setTheme(themeName);
    memo.lastAppliedThemeName = themeName;
  }
  return themeName;
}

/**
 * Idempotently prewarms Pocket themes and Monaco's core model creation/disposal hot path during idle time.
 * Always disposes the temporary scratch model in `finally` so zero models leak.
 */
export function prewarmMonacoWorkersAndThemes(monaco: MonacoPrewarmEditorApi): void {
  const cacheKey = monaco as unknown as object;
  if (prewarmedMonacoInstances.has(cacheKey)) return;
  prewarmedMonacoInstances.add(cacheKey);

  syncPocketMonacoThemes(monaco, detectDocumentColorScheme());

  let scratchModel: { dispose(): void } | null = null;
  try {
    scratchModel = monaco.editor.createModel("", "plaintext");
  } catch {
    // Ignore best-effort warm-up errors in restricted environments.
  } finally {
    if (scratchModel) {
      try {
        scratchModel.dispose();
      } catch {
        // Ignore disposal errors on partially initialized models.
      }
    }
  }
}
