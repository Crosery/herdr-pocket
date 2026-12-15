#!/usr/bin/env node
/** Scan product copy and source comments. Run once in CI or pass --watch for local changes. */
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

const SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".css", ".md", ".html"]);

/**
 * Scan ALL live UI/prompt source files AND every release announcement under `docs/releases/`
 * (starting from v0.3.31 onward, and every future release) so no update modal or GitHub Release
 * can ever mention another product or project name.
 */
function shouldScanFile(relPosix) {
  if (!SCAN_EXTENSIONS.has(extname(relPosix))) return false;
  if (relPosix.startsWith("docs/releases/")) {
    const m = /^docs\/releases\/v(\d+)\.(\d+)\.(\d+)/.exec(relPosix);
    if (!m) return true;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    const patch = Number(m[3]);
    if (major === 0 && minor < 3) return false;
    if (major === 0 && minor === 3 && patch < 31) return false;
  }
  return true;
}

// The policy itself must stay free of literal examples. Use Unicode regex escapes for
// denied tokens and ASCII word boundaries so identifiers remain intact beside CJK copy.
export const FORBIDDEN_BRAND_PATTERNS = [
  {
    id: "external_name",
    label: "External project or product name",
    regex: /\b(?:\u004frca|\u0049buki|\u00543[\s_-]*Code|\u0043odex[\s_-]*Dot|\u0043hatGPT|\u0043odexBar|\u0063mux|(?:Open)?\u004duse|\u0043herry\s*Studio|\u0064sh-(?:bili|drop))\b|\u4f0a\u5439|\u5c0f\u5439|\u8c46\u5305|\u963f\u58a8/giu,
  },
  {
    id: "external_reference",
    label: "External design or implementation reference",
    regex: /\b(?:\u0041lma|\u004fvis|\u0045go|\u0047rok|\u0044ot|\u0044eepSeek(?:[- ]Harness)?|\u0056S Code|\u0043hatUI)\b\s*(?:[- ](?:style|inspired|aligned)\b|风格|样式|面板|交互)|\b(?:inspired by|model{1,2}ed (?:on|after))\s+[A-Z]\w*|\u501f\u9274|\u53c2\u8003\s*(?:\u0043odex\b|[^\n。，“”<>]{1,36}(?:协议|风格|机制))/giu,
  },
  {
    // Client labels must use the feature name. The assistant prompt also accepts
    // legacy command aliases as input when routing requests to the correct tool.
    id: "external_client_label",
    label: "External reference in a client label or comment",
    regex: /\b\u0045go\s*(?:空间|浏览器)|\b(?:\u0041lma|\u004fvis|\u0047rok)\s+(?:architectural|attention center|Bot|Orbital|circular|period|Agents Home)|\b\u0056S Code\s+(?:Material|Seti)|\u81f4\u656c\s+[A-Z]/giu,
    clientOnly: true,
  },
  {
    id: "retired_client_copy",
    label: "Retired navigation or settings wording",
    regex: /\u8fde\u63a5\u5668|\u5b9a\u65f6\u4e0e\u8fde\u63a5|\u5de5\u5177\u7bb1|\u914d\u7f6e/gu,
    clientOnly: true,
  },
  {
    id: "raw_internal_api_in_ui_copy",
    label: "Raw internal API path in user-facing copy",
    regex: /`\/v1\/assistant\/[^`]+`|(?:[\u3400-\u9fff][^\n`'"<>]{0,32}\s*['"`]?|>\s*)\/v1\/[a-z0-9/_-]+/gi,
    jsxOnly: true,
  },
];

function walkFiles(root, dir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(root, full, out);
    else if (entry.isFile()) {
      const rel = toPosixPath(relative(root, full));
      if (shouldScanFile(rel)) out.push({ full, rel });
    }
  }
}

/** Scan untouched source so JSX, comments, URLs and strings keep their original line numbers. */
export function scanBrandText(file, text) {
  const findings = [];
  for (const rule of FORBIDDEN_BRAND_PATTERNS) {
    if (rule.clientOnly && !/^apps\/(?:desktop|mobile|site)\/src\//.test(file)) continue;
    if (rule.jsxOnly && !/\.[jt]sx$/.test(file)) continue;
    let line = 1;
    let cursor = 0;
    for (const match of text.matchAll(rule.regex)) {
      while (cursor < match.index) {
        if (text[cursor++] === "\n") line++;
      }
      findings.push({ file, line, ruleId: rule.id, label: rule.label, match: match[0].slice(0, 80) });
    }
  }
  return findings;
}

export function scanBrandHygiene(rootDir = REPO_ROOT) {
  const files = [];
  for (const dir of SCAN_DIRS) walkFiles(rootDir, join(rootDir, dir), files);
  const findings = files.flatMap(({ full, rel }) => scanBrandText(rel, readFileSync(full, "utf8")));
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
