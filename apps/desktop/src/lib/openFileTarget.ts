import type { Agent } from "@herdr-pocket/protocol";
import { ALL_MEDIA_FILE_EXTS } from "./mediaFileActions";
import { workspace } from "./workspaceAccess";
import { logAction } from "./log";

export interface ParsedFileTarget {
  path: string;
  title: string;
  absPath?: string;
  line?: number;
  endLine?: number;
}

const KNOWN_FILE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "rs", "py", "go", "java", "kt", "kts", "swift",
  "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "rb", "php", "lua",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "md", "markdown", "mdx", "txt", "log", "csv", "tsv",
  "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "conf", "xml",
  "html", "htm", "css", "scss", "less", "sql", "vue", "svelte", "ets", "dart", "gradle",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg",
  "pdf", "doc", "docx", "rtf", "odt", "xls", "xlsx", "ods", "pptx", "lock", "diff", "patch",
  "ipa", "apk", "hap", "dmg", "pkg", "msi", "exe", "deb", "rpm", "appimage",
  "zip", "tar", "gz", "tgz", "xz", "zst", "7z", "rar", "wasm", "bin",
  ...ALL_MEDIA_FILE_EXTS,
]);

const KNOWN_BASENAMES = new Set([
  "dockerfile", "makefile", "cargo.toml", "cargo.lock", "package.json",
  "tsconfig.json", "cmakelists.txt", "readme", "license",
]);

/** Common framework/runtime names written in prose (`Node.js`, `Next.js`, ...) that must NOT trigger bare file-chip clicks. */
const TECH_BRAND_PROSE_TOKENS = new Set([
  "node.js", "next.js", "vue.js", "react.js", "three.js",
  "express.js", "nuxt.js", "nest.js", "deno.js",
]);

const TWO_SLASH_FILE_URI_ROOTS = [
  "Users/", "home/", "var/", "tmp/", "private/", "opt/", "etc/",
  "Volumes/", "mnt/", "srv/", "data/", "workspace/",
] as const;

const URL_SCHEME_RE = /^(?:https?|mailto|wss?|data|tel):/i;
const LINE_HASH_RE = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const LINE_COLON_RANGE_RE = /:(\d+)(?::\d+)?-(\d+)$/;
const LINE_COLON_RE = /:(\d+)(?::\d+)?$/;
const LINE_PAREN_RE = /\((\d+)(?:,\s*\d+)?\)$/;
const TRAILING_PUNCT_RE = /[>"'`\u201d\u2019,;!?，。！？；：、）】》」』]+$/;
const LEADING_WRAPPER_RE = /^[<"'`\u201c\u2018（【《「『]+/;
const EXT_TAIL_RE = /\.[A-Za-z0-9_-]{1,12}$/;

function stripOuterUnmatchedParens(s: string): string {
  let cur = s;
  if (cur.startsWith("(") && cur.endsWith(")") && !LINE_PAREN_RE.test(cur)) {
    cur = cur.slice(1, -1);
  }
  while (cur.startsWith("(")) {
    const opens = (cur.match(/\(/g) ?? []).length;
    const closes = (cur.match(/\)/g) ?? []).length;
    if (opens > closes) cur = cur.slice(1);
    else break;
  }
  while (cur.endsWith(")") && !LINE_PAREN_RE.test(cur)) {
    const opens = (cur.match(/\(/g) ?? []).length;
    const closes = (cur.match(/\)/g) ?? []).length;
    if (closes > opens) cur = cur.slice(0, -1);
    else break;
  }
  return cur;
}

function normalizeAbsolutePath(abs: string): string {
  const norm = abs.replace(/\\/g, "/");
  const isWinDrive = /^[A-Za-z]:\//.test(norm);
  const drivePrefix = isWinDrive ? norm.slice(0, 2) : "";
  const isTilde = norm === "~" || norm.startsWith("~/");
  const body = isWinDrive ? norm.slice(2) : isTilde ? norm.slice(1) : norm;
  const segs: string[] = [];
  for (const seg of body.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (segs.length > 0) segs.pop();
      continue;
    }
    segs.push(seg);
  }
  if (isWinDrive) return `${drivePrefix}/${segs.join("/")}`;
  if (isTilde) return segs.length > 0 ? `~/${segs.join("/")}` : "~";
  return `/${segs.join("/")}`;
}

function normalizePosixRelativeJoin(baseAbs: string, rel: string): string {
  const normBase = baseAbs.replace(/\\/g, "/");
  const isWinDrive = /^[A-Za-z]:\//.test(normBase);
  const drivePrefix = isWinDrive ? normBase.slice(0, 2) : "";
  const isTilde = normBase === "~" || normBase.startsWith("~/");
  const baseBody = isWinDrive
    ? normBase.slice(2)
    : isTilde
      ? normBase.slice(1)
      : normBase;
  const segs = baseBody.split("/").filter(Boolean);
  for (const seg of rel.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (segs.length > 0) segs.pop();
      continue;
    }
    segs.push(seg);
  }
  if (isWinDrive) return `${drivePrefix}/${segs.join("/")}`;
  if (isTilde) return segs.length > 0 ? `~/${segs.join("/")}` : "~";
  return `/${segs.join("/")}`;
}

function normalizeFileUriAndPercent(raw: string): { value: string; isFileUri: boolean } {
  let clean = raw;
  let isFileUri = false;
  if (/^file:\/\//i.test(clean)) {
    isFileUri = true;
    clean = clean.slice("file://".length);
    if (/^localhost\//i.test(clean)) clean = clean.slice("localhost".length);
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // keep raw string if percent-encoding is malformed
    }
    // Normalize `file:///~/...` or `file:///~` -> `~/...` or `~`
    if (clean === "/~" || clean.startsWith("/~/")) {
      clean = clean.slice(1);
    } else if (!clean.startsWith("/") && !clean.startsWith("~")) {
      // Normalize 2-slash Unix URIs such as `file://Users/...` -> `/Users/...`
      if (TWO_SLASH_FILE_URI_ROOTS.some((p) => clean.startsWith(p))) {
        clean = `/${clean}`;
      }
    }
    if (/^\/[A-Za-z]:(?:\/|\\|$)/.test(clean)) {
      clean = clean.slice(1);
    }
  } else if (/%[0-9A-Fa-f]{2}/.test(clean)) {
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // keep raw string if percent-encoding is malformed
    }
  }
  return { value: clean, isFileUri };
}

function splitFileLineSuffixRaw(raw: string): { target: string; suffix: string; line?: number; endLine?: number } {
  let target = raw;
  const hashMatch = LINE_HASH_RE.exec(target);
  if (hashMatch) {
    target = target.slice(0, hashMatch.index);
    const line = Number(hashMatch[1]);
    const endLine = hashMatch[2] ? Number(hashMatch[2]) : undefined;
    return {
      target,
      suffix: hashMatch[0],
      line: Number.isFinite(line) && line > 0 ? line : undefined,
      endLine: endLine && Number.isFinite(endLine) && endLine >= line ? endLine : undefined,
    };
  }
  const parenMatch = LINE_PAREN_RE.exec(target);
  if (parenMatch) {
    const prefix = target.slice(0, parenMatch.index);
    if (prefix && (EXT_TAIL_RE.test(prefix) || prefix.includes("/") || prefix.includes("\\"))) {
      const line = Number(parenMatch[1]);
      return {
        target: prefix,
        suffix: parenMatch[0],
        line: Number.isFinite(line) && line > 0 ? line : undefined,
      };
    }
  }
  const colonRangeMatch = LINE_COLON_RANGE_RE.exec(target);
  if (colonRangeMatch) {
    const prefix = target.slice(0, colonRangeMatch.index);
    if (prefix && !/^[A-Za-z]$/.test(prefix)) {
      const line = Number(colonRangeMatch[1]);
      const endLine = Number(colonRangeMatch[2]);
      return {
        target: prefix,
        suffix: colonRangeMatch[0],
        line: Number.isFinite(line) && line > 0 ? line : undefined,
        endLine: Number.isFinite(endLine) && endLine >= line ? endLine : undefined,
      };
    }
  }
  const colonMatch = LINE_COLON_RE.exec(target);
  if (colonMatch) {
    const prefix = target.slice(0, colonMatch.index);
    if (prefix && !/^[A-Za-z]$/.test(prefix)) {
      const line = Number(colonMatch[1]);
      return {
        target: prefix,
        suffix: colonMatch[0],
        line: Number.isFinite(line) && line > 0 ? line : undefined,
      };
    }
  }
  return { target, suffix: "" };
}

/** Splits optional `#L12` / `#L12C5-L20C10` / `:12[:4]` / `:12-20` / `:12:4-20` / `(12,4)` line suffix from a file token. */
export function splitFileLineSuffix(raw: string): { target: string; suffix: string; line?: number; endLine?: number } {
  return splitFileLineSuffixRaw(raw);
}

function stripLineSuffix(raw: string): { target: string; line?: number; endLine?: number } {
  const { target, line, endLine } = splitFileLineSuffixRaw(raw);
  return {
    target,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

function stripTrailingSentenceDot(s: string): string {
  let out = s;
  while (out.endsWith(".") && out.length > 2 && EXT_TAIL_RE.test(out.slice(0, -1))) {
    out = out.slice(0, -1);
  }
  return out;
}

function stripQueryOrAnchorAfterExt(s: string): string {
  let out = s;
  const hashIdx = out.lastIndexOf("#");
  if (hashIdx > 0 && EXT_TAIL_RE.test(out.slice(0, hashIdx))) {
    out = out.slice(0, hashIdx);
  }
  const queryIdx = out.lastIndexOf("?");
  if (queryIdx > 0 && EXT_TAIL_RE.test(out.slice(0, queryIdx))) {
    out = out.slice(0, queryIdx);
  }
  return out;
}

function stripHomePrefix(p: string): string | null {
  if (p.startsWith("~/")) return p.slice(2);
  const m = /^\/(?:Users|home)\/[^/]+\/(.+)$/.exec(p);
  return m ? m[1]! : null;
}

export function looksLikeClickableFilePath(rawToken: string): boolean {
  let token = rawToken
    .replace(/[\u200B\u200C\uFEFF]/g, "")
    .trim()
    .replace(LEADING_WRAPPER_RE, "")
    .replace(TRAILING_PUNCT_RE, "");
  token = stripOuterUnmatchedParens(token).trim();
  if (!token || /[\r\n\t]/.test(token) || URL_SCHEME_RE.test(token)) return false;
  if (/^file:\/\//i.test(token)) return parseFileTarget(token) !== null;

  const isExplicitPathPrefix =
    token.startsWith("/") ||
    token.startsWith("~/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(token);
  if (/\s/.test(token) && !isExplicitPathPrefix) return false;

  const { target: lineStripped, line } = stripLineSuffix(token);
  const cleanedTarget = stripTrailingSentenceDot(stripQueryOrAnchorAfterExt(lineStripped));
  const normalized = cleanedTarget.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === "..") return false;

  const hasPathHint =
    normalized.startsWith("/") ||
    normalized.startsWith("~/") ||
    normalized.startsWith("./") ||
    normalized.startsWith("../") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.includes("/");
  const base = normalized.split("/").pop() ?? "";
  if (!base) return false;
  const lowerBase = base.toLowerCase();
  if (!hasPathHint && !line && TECH_BRAND_PROSE_TOKENS.has(lowerBase)) {
    return false;
  }
  if (KNOWN_BASENAMES.has(lowerBase)) return true;

  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) {
    return Boolean(hasPathHint && line);
  }
  const ext = base.slice(dot + 1).toLowerCase();
  return KNOWN_FILE_EXTS.has(ext);
}

export function parseFileTarget(raw: string, cwd?: string): ParsedFileTarget | null {
  let clean = raw
    .replace(/[\u200B\u200C\uFEFF]/g, "")
    .replace(/[\r\n]+/g, "")
    .trim()
    .replace(LEADING_WRAPPER_RE, "")
    .replace(TRAILING_PUNCT_RE, "");
  clean = stripOuterUnmatchedParens(clean).trim();
  if (!clean || URL_SCHEME_RE.test(clean)) return null;

  // Strip line suffixes, `#anchor`, and `?query` BEFORE percent-decoding so encoded
  // `%23` (`#`) and `%3F` (`?`) inside actual filenames are preserved intact.
  const isRawFileUri = /^file:\/\//i.test(clean);
  let { target, line, endLine } = stripLineSuffix(clean);
  if (isRawFileUri) {
    const schemeEnd = "file://".length;
    const hashIdx = target.indexOf("#", schemeEnd);
    if (hashIdx >= schemeEnd) target = target.slice(0, hashIdx);
    const queryIdx = target.indexOf("?", schemeEnd);
    if (queryIdx >= schemeEnd) target = target.slice(0, queryIdx);
  } else {
    target = stripQueryOrAnchorAfterExt(target);
  }
  // Handle case where `#anchor` / `?query` was trailing after `:line` or vice-versa
  if (line === undefined) {
    const secondPass = stripLineSuffix(target);
    target = secondPass.target;
    line = secondPass.line;
    endLine = secondPass.endLine;
  }

  const uriNormalized = normalizeFileUriAndPercent(target);
  target = stripTrailingSentenceDot(uriNormalized.value).trim();

  let normTarget = target.replace(/\\/g, "/");
  if (!normTarget || (uriNormalized.isFileUri && normTarget === "/")) return null;

  const rawNormCwd = cwd?.trim().replace(/\\/g, "/").replace(/\/+$/, "") || "";
  const normCwd =
    rawNormCwd && (rawNormCwd.startsWith("/") || rawNormCwd.startsWith("~/") || /^[A-Za-z]:\//.test(rawNormCwd))
      ? normalizeAbsolutePath(rawNormCwd).replace(/\/+$/, "")
      : rawNormCwd;
  let path = normTarget;
  let absPath: string | undefined;

  if (normTarget.startsWith("/") || normTarget.startsWith("~/") || /^[A-Za-z]:\//.test(normTarget)) {
    // Normalize `.` and `..` segments BEFORE comparing against `cwd` so percent-encoded
    // `%2e%2e` can never masquerade as a relative `../` traversal under `cwd`.
    normTarget = normalizeAbsolutePath(normTarget);
    if (uriNormalized.isFileUri && normTarget === "/") return null;
    path = normTarget;
    absPath = normTarget;
    const isWinCwdMatch =
      normCwd.length >= 2 &&
      /^[A-Za-z]:\//.test(normTarget) &&
      /^[A-Za-z]:(?:\/|$)/.test(normCwd) &&
      normTarget[0]!.toLowerCase() === normCwd[0]!.toLowerCase() &&
      normTarget.slice(1).startsWith(`${normCwd.slice(1)}/`);
    if (normCwd && (normTarget.startsWith(`${normCwd}/`) || isWinCwdMatch)) {
      path = normTarget.slice(normCwd.length + 1);
    } else if (normCwd) {
      const homeRelTarget = stripHomePrefix(normTarget);
      const homeRelCwd = stripHomePrefix(normCwd);
      if (homeRelTarget && homeRelCwd && homeRelTarget.startsWith(`${homeRelCwd}/`)) {
        path = homeRelTarget.slice(homeRelCwd.length + 1);
      }
    }
  } else {
    path = normTarget.replace(/^\.\//, "");
    if (normCwd) {
      if (path.startsWith("../") || path.includes("/../") || path === "..") {
        const resolvedAbs = normalizePosixRelativeJoin(normCwd, path);
        absPath = resolvedAbs;
        if (resolvedAbs.startsWith(`${normCwd}/`)) {
          path = resolvedAbs.slice(normCwd.length + 1);
        }
      } else {
        absPath = `${normCwd}/${path}`;
      }
    }
  }

  const title = path.split("/").filter(Boolean).pop() || path;
  return {
    path,
    title,
    ...(absPath ? { absPath } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

export function openAgentFileTarget(agent: Pick<Agent, "key" | "cwd"> | undefined, raw: string): boolean {
  if (!agent) return false;
  const parsed = parseFileTarget(raw, agent.cwd);
  if (!parsed) return false;
  const ext = parsed.title.includes(".") ? parsed.title.split(".").pop()?.toLowerCase() ?? "" : "";
  if (typeof document !== "undefined" && !document.querySelector(".v3") && typeof window !== "undefined") {
    logAction("files", "files.open", {
      layout: "mobile",
      ext,
      hasLine: parsed.line !== undefined,
    });
    window.dispatchEvent(
      new CustomEvent("pocket:open-mobile-file", {
        detail: {
          agentKey: agent.key,
          path: parsed.path,
          title: parsed.title,
          ...(parsed.absPath ? { absPath: parsed.absPath } : {}),
          ...(parsed.line !== undefined ? { line: parsed.line } : {}),
          ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
        },
      }),
    );
    return true;
  }
  logAction("files", "files.open", {
    layout: "desktop",
    ext,
    hasLine: parsed.line !== undefined,
  });
  workspace().openFileTab(agent.key, parsed.path, parsed.title, {
    absPath: parsed.absPath,
    line: parsed.line,
    endLine: parsed.endLine,
  });
  return true;
}

/** Requires Ctrl (or Cmd on macOS) before clicking inline file links to jump. */
export function hasFileJumpModifier(ev: { ctrlKey?: boolean; metaKey?: boolean }): boolean {
  return Boolean(ev.ctrlKey || ev.metaKey);
}
