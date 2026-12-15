#!/usr/bin/env node
/**
 * Brand Hygiene & Zero Other-Project Mention Watchdog Gate.
 *
 * Enforces the permanent repository rule: NEVER mention other projects,
 * competitor inspirations, or internal sibling project codenames (e.g., Orca,
 * Ibuki, Codex Dot, T3Code, etc.) in user-facing UI strings, prompts, docs,
 * or release notes.
 *
 * Can run as:
 *   1. One-shot blocking CI / pre-release gate:
 *      `node scripts/verify/brand-hygiene-watchdog.mjs`
 *   2. Continuous local background file watchdog (`--watch` mode):
 *      `node scripts/verify/brand-hygiene-watchdog.mjs --watch`
 */
import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import { extname, join, relative } from "node:path";
import { REPO_ROOT, isDirectRun, toPosixPath } from "./lib.mjs";

const SCAN_DIRS = [
  "apps/desktop/src",
  "apps/mobile/src",
  "apps/relay/src/assistant/prompts",
  "apps/site/src",
  "docs/releases",
];

const SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".css", ".md"]);

/**
 * Only flag user-facing release notes from v0.3.32+ (keep historical archived release notes untouched)
 * while scanning ALL live UI/prompt source files in full.
 */
function shouldScanFile(relPosix) {
  if (!SCAN_EXTENSIONS.has(extname(relPosix))) return false;
  if (relPosix.startsWith("docs/releases/")) {
    // Enforce strictly on v0.3.32+ release announcements and future releases.
    const m = /^docs\/releases\/v(\d+)\.(\d+)\.(\d+)/.exec(relPosix);
    if (!m) return true;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const patch = Number(m[3]);
    if (major === 0 && minor < 3) return false;
    if (major === 0 && minor === 3 && patch < 32) return false;
  }
  return true;
}

/**
 * Forbidden patterns in user-facing UI copy, prompts, and new release notes.
 * Carefully scoped so legitimate supported CLI harness names (Claude Code, Codex,
 * OpenCode, Gemini CLI, Cursor, OMP, OpenCU) and legitimate technical terms remain allowed,
 * while other-project/competitor/sibling-project branding and "参考/借鉴 XXX" copy fail closed.
 */
export const FORBIDDEN_BRAND_PATTERNS = [
  {
    id: "other_project_orca",
    label: "Forbidden external project mention (Orca)",
    // Matches Orca in Chinese/UI strings or visible labels (ignores internal file/import identifiers if outside strings)
    regex: /(["'`>][^"'`<\n]*?\bOrca\b[^"'`<\n]*?["'`<]|Orca\s*(?:风格|机制|协议|模式|架构|休眠|单飞)|(?:参考|借鉴)\s*Orca)/gi,
    releaseNotesRegex: /\bOrca\b/gi,
  },
  {
    id: "other_project_ibuki",
    label: "Forbidden sibling project mention (Ibuki / 伊吹 / 小吹)",
    regex: /(\bIbuki\b|伊吹|小吹)/gi,
    releaseNotesRegex: /(\bIbuki\b|伊吹|小吹)/gi,
  },
  {
    id: "other_project_codex_dot",
    label: "Forbidden external feature mention (Codex Dot / Dot 风格)",
    regex: /(Codex\s+Dot|Dot\s*(?:风格|样式|面板|交互)|参考\s*Codex)/gi,
    releaseNotesRegex: /(Codex\s+Dot|Dot\s*(?:风格|样式|面板|交互)|参考\s*Codex)/gi,
  },
  {
    id: "other_project_t3code_muse",
    label: "Forbidden external project mention (T3Code / Muse 风格 / dsh-bili)",
    regex: /(T3\s*Code\s*(?:风格|样式|机制)|dsh-bili|豆包|阿墨)/gi,
    releaseNotesRegex: /(T3\s*Code|T3Code|Muse\s*风格|dsh-bili|豆包|阿墨)/gi,
  },
  {
    id: "raw_internal_api_in_ui_copy",
    label: "Forbidden raw internal /v1/ API path exposed in user-facing UI copy",
    regex: /`\/v1\/assistant\/[^`]+`|(?:推送到|调用|发送到)\s*['"`]?\/v1\/[a-z0-9/_-]+/gi,
    releaseNotesRegex: null,
    jsxOnly: true,
  },
];

/** Exact legacy sanitizer lines that explicitly strip forbidden legacy companion names rather than displaying them. */
function isLegacyNameSanitizerLine(rel, line) {
  return (
    rel.endsWith("assistantAvatarStore.ts") &&
    /LEGACY_COMPANION_NAME|=== "阿墨"|阿墨.*return/.test(line)
  );
}

function walkFiles(dirAbs, out) {
  if (!existsSync(dirAbs)) return;
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const full = join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      const rel = toPosixPath(relative(REPO_ROOT, full));
      if (shouldScanFile(rel)) out.push({ full, rel });
    }
  }
}

/**
 * Strips single-line `//` and block comments when scanning TS/TSX/CSS so we focus strictly on
 * user-facing UI copy, JSX text, string literals, and release notes (never flagging pure code comments
 * in legacy files while strictly guarding every user-visible string and every release note).
 */
function stripCodeComments(content, ext) {
  if (ext === ".md") return content;
  return content
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, prefix) => `${prefix}${" ".repeat(m.length - prefix.length)}`);
}

export function scanBrandHygiene(rootDir = REPO_ROOT) {
  const files = [];
  for (const relDir of SCAN_DIRS) {
    walkFiles(join(rootDir, relDir), files);
  }
  const findings = [];
  for (const { full, rel } of files) {
    let raw;
    try {
      raw = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const isReleaseNote = rel.startsWith("docs/releases/");
    const ext = extname(rel);
    const body = stripCodeComments(raw, ext);
    const lines = body.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      if (isLegacyNameSanitizerLine(rel, line)) continue;
      for (const rule of FORBIDDEN_BRAND_PATTERNS) {
        if (rule.jsxOnly && ext !== ".tsx") continue;
        const re = isReleaseNote ? rule.releaseNotesRegex : rule.regex;
        if (!re) continue;
        re.lastIndex = 0;
        const m = re.exec(line);
        if (m) {
          findings.push({
            file: rel,
            line: i + 1,
            ruleId: rule.id,
            label: rule.label,
            match: m[0].slice(0, 80),
          });
        }
      }
    }
  }
  return { scannedFiles: files.length, findings };
}

function runOnce() {
  const { scannedFiles, findings } = scanBrandHygiene();
  if (findings.length === 0) {
    console.log(`[brand-watchdog] PASS: ${scannedFiles} UI/prompt/release file(s) clean — 0 forbidden other-project mentions.`);
    return 0;
  }
  console.error(`[brand-watchdog] FAIL: Found ${findings.length} forbidden other-project / internal-API mention(s):`);
  for (const f of findings) {
    console.error(`  - ${f.file}:${f.line} [${f.ruleId}] ${f.label}: ${JSON.stringify(f.match)}`);
  }
  return 1;
}

if (isDirectRun(import.meta.url)) {
  const isWatch = process.argv.includes("--watch");
  const code = runOnce();
  if (!isWatch) {
    process.exit(code);
  }
  console.log("[brand-watchdog] Watching UI & release directories for forbidden brand mentions...");
  let debounce = null;
  for (const relDir of SCAN_DIRS) {
    const abs = join(REPO_ROOT, relDir);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue;
    watch(abs, { recursive: true }, (_evt, filename) => {
      if (!filename) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        runOnce();
      }, 250);
    });
  }
}
