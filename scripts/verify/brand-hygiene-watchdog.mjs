#!/usr/bin/env node
/** Scan product copy and source comments. Run once in CI or pass --watch for local changes. */
import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import { extname, join, relative } from "node:path";
import { REPO_ROOT, isDirectRun, toPosixPath } from "./lib.mjs";

const SCAN_DIRS = [
  "apps/desktop/src",
  "apps/desktop/src-tauri/src",
  "apps/mobile/src",
  "apps/hostd/src",
  "apps/relay/src",
  "apps/harmony",
  "packages/protocol/src",
  "apps/site/src",
  "docs/releases",
  "docs/reports",
];

const SCAN_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".css", ".scss", ".md", ".mdx", ".html", ".json", ".txt", ".svg",
  ".rs", ".m", ".mm", ".c", ".h", ".cpp", ".swift", ".kt", ".ets",
]);

const SKIP_DIRS = new Set(["node_modules", "dist", "target", "build", "rawfile"]);

// The policy itself must stay free of literal examples. Use Unicode regex escapes for
// denied tokens and ASCII word boundaries so identifiers remain intact beside CJK copy.
export const FORBIDDEN_BRAND_PATTERNS = [
  {
    id: "external_name",
    label: "External project or product name",
    regex: /\b(?:\u004frca|\u0049buki|\u00543[\s_-]*Code|\u0043odex[\s_-]*Dot|\u0043hatGPT|\u0043odexBar|\u0063mux|(?:Open)?\u004duse|\u0043herry\s*Studio|\u0064sh-(?:bili|drop)|\u0050rime[-_ ]Agent|\u0058C[-_ ]Reminder|\u006b\u0075\u006b\u0075(?:[-_ ]?(?:remote|gfx|tile|lite|mac|win|linux|vdec|mft|privacy|capture))?)\b|\u006b\u0075\u006b\u0075(?:remote|gfx|tile)|\u4f0a\u5439|\u5c0f\u5439|\u8c46\u5305|\u963f\u58a8/giu,
  },
  {
    id: "external_reference",
    label: "External design or implementation reference",
    regex: /\b(?:\u0041lma|\u004fvis|\u0045go|\u0047rok|\u0044ot|\u0044eepSeek(?:[- ]Harness)?|\u0056S Code|\u0043hatUI)\b\s*(?:[- ](?:style|inspired|aligned)\b|风格|样式|面板|交互|同款|复刻|配色|设计|级(?:信息|提取| AI))|\b(?:inspired by|model{1,2}ed (?:on|after))\s+[A-Z]\w*|\u501f\u9274|\u53c2\u8003\s*(?:\u0043odex\b|[^\n。，“”<>]{1,36}(?:协议|风格|机制))/giu,
  },
  {
    id: "external_client_label",
    label: "External reference in a client label or comment",
    regex: /\b\u0045go\s*(?:空间|浏览器)|\b(?:\u0041lma|\u004fvis|\u0047rok)\s+(?:architectural|attention center|Bot|Orbital|circular|period|Agents Home)|\b\u0056S Code\s+(?:Material|Seti)|\u81f4\u656c\s+[A-Z]/giu,
  },
  {
    id: "external_design_name",
    label: "External project in user-facing copy or a design comment",
    regex: /(?<![.\w-])(?:\u0041lma|\u004fvis)(?![.\w-])|(?:仿照|模仿|照搬|复刻|对标|看齐)\s*[「“`]?\s*(?:\u0045go|\u0044ot|\u0047rok|\u0044eepSeek|\u0043hatUI|\u0056S Code)\b/giu,
  },
  {
    id: "retired_client_copy",
    label: "Retired navigation or settings wording",
    regex: /\u8fde\u63a5\u5668|\u5b9a\u65f6\u4e0e\u8fde\u63a5|\u5de5\u5177\u7bb1|\u914d\u7f6e/gu,
    clientOnly: true,
  },
  {
    id: "retired_partner_connection_copy",
    label: "Retired partner or connection wording",
    regex: /\u8336\u8bdd\u4f1a|\u793e\u4ea4\u8d26\u53f7|\u8336\u53cb|\u8336\u684c/gu,
    productSourceOnly: true,
    allowTechnicalToken: true,
  },
  {
    id: "raw_internal_api_in_ui_copy",
    label: "Raw internal API path in user-facing copy",
    regex: /`\/v1\/assistant\/[^`]+`|(?:[\u3400-\u9fff][^\n`'"<>]{0,32}\s*['"`]?|>\s*)\/v1\/[a-z0-9/_-]+/gi,
    jsxOnly: true,
  },
];

function walkFiles(root, dir, out, seen) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(root, full, out, seen);
    else if (entry.isFile()) {
      const rel = toPosixPath(relative(root, full));
      if (!seen.has(rel) && SCAN_EXTENSIONS.has(extname(rel).toLowerCase())) {
        seen.add(rel);
        out.push({ full, rel });
      }
    }
  }
}

// Keep line breaks for diagnostics. Ignore opaque image bytes, not their alt text or captions.
function normalizeCopy(file, source) {
  let text = source.replace(/data:image\/[\w.+-]+;base64,[a-z0-9+/=]+/gi, "data:image")
    .replace(/&#(?:x([\da-f]+)|(\d+));?/gi, (all, hex, dec) => {
      const n = parseInt(hex ?? dec, hex ? 16 : 10);
      return n > 31 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    })
    .replace(/&(?:ZeroWidthSpace|zwnj|zwj);/gi, "").replace(/&nbsp;/gi, " ");
  if (/\.(?:[cm]?[jt]sx?|json|rs|m|mm|c|h|cpp|swift|kt|ets)$/i.test(file)) {
    text = text.replace(/\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2}))/gi, (all, a, b, c) => {
      const n = parseInt(a ?? b ?? c, 16);
      return n > 31 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    });
  }
  return text.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "");
}

// Exempt only the matched technical token. A nearby comment or label on the same line is still scanned.
function technicalToken(file, text, match) {
  const line = text.lastIndexOf("\n", match.index) + 1;
  const left = text.slice(line, match.index);
  const end = text.indexOf("\n", match.index);
  const right = text.slice(match.index + match[0].length, end < 0 ? text.length : end);
  // This legacy voice command is accepted as input by the routing prompt.
  if (file.startsWith("apps/relay/src/assistant/prompts/") && /AI 浏览器\s*\/\s*$/.test(left) && /^\u0045go 浏览器$/i.test(match[0])) return true;
  if (/(?:^|[\s'"`(])--[\w-]*$/.test(left) && /^(?:[\w-]*)(?:[=\s'"`,)]|$)/.test(right)) return true;
  if (/\b(?:class(?:Name)?|data-testid)\s*=\s*['"][\w\s-]*$/.test(left) && /^[\w\s-]*['"]/.test(right)) return true;
  if (/\.(?:s?css|html)$/i.test(file) && /[.#][\w-]*$/.test(left) && /^[\w-]*[\s:,{.#>]/.test(right)) return true;
  if (!/\.(?:[cm]?[jt]sx?|json|rs)$/i.test(file) || /(?:^|[^:])\/\/|\/\*|^\s*\*/.test(left)) return false;
  // A boolean prop may be destructured, typed, tested or passed in JSX.
  if (/^(?:\u0061lma|\u006fvis)$/.test(match[0])) {
    return (!left.trim() && /^(?:,|\??:\s*boolean[;,])\s*$/.test(right)) ||
      (/\bif\s*\(\s*$/.test(left) && /^\s*\)\s*\{/.test(right)) ||
      (/<[A-Z]\w*\b[^<>]*\s$/.test(left) && /^\s*\/?>/.test(right));
  }
  // A retired input sentinel and supported harness registrations are not product copy.
  if (/^\u963f\u58a8$/.test(match[0]) && /^\s*const RETIRED_SERVER_DEFAULT\s*=\s*['"]$/.test(left) && /^['"];/.test(right)) return true;
  if (/^\u0050rime[-_ ]Agent$/i.test(match[0])) {
    return /(?:\bprime:\s*\{\s*label:\s*|\["prime",\s*|\bcommand:\s*)"$/.test(left) ||
      (/\bid:\s*"prime",\s*label:\s*"$/.test(text.slice(text.lastIndexOf("{", match.index), match.index)) && /^",/.test(right)) ||
      /^\s*(?:aliases|argvPathMarkers):\s*\[/.test(left);
  }
  // Inbound legacy alias tables & search keywords kept for 100% backward compatibility.
  if (/^\u8336\u8bdd\u4f1a$/.test(match[0])) {
    if (file === "packages/protocol/src/assistantTriage.ts") {
      return (/^\s*tea:\s*\[[^[\]]*["']$/.test(left) && /^["']/.test(right)) ||
        (/\blower\.includes\(\s*["']$/.test(left) && /^["']\s*\)/.test(right));
    }
    if (file === "apps/relay/src/assistant/taskCompletion.ts") {
      return /\bid:\s*"domain_teahouse"[^[\]]*cn:\s*\[[^[\]]*["']$/.test(left) && /^["']/.test(right);
    }
    if (file === "apps/desktop/src/views/settings/SettingsFrame.tsx") {
      return /\bid:\s*"experimental",.*?\bkeys:\s*"[^"]*$/.test(left) && /^[^"]*"/.test(right);
    }
    if (file === "apps/desktop/src/lib/compactTraceMode.ts") {
      return /^\s*const SOCIAL_STEP_RE\s*=\s*\/[^/\n]*$/.test(left) && /^[^/\n]*\/[a-z]*;/.test(right);
    }
    return false;
  }
  if (/^\u793e\u4ea4\u8d26\u53f7$/.test(match[0])) {
    if (file === "apps/relay/src/assistant/scheduledDispatch.ts") {
      return /^\s*const SOCIAL_SUB_RE\s*=\s*\/[^/\n]*$/.test(left) && /^[^/\n]*\/[a-z]*;/.test(right);
    }
    return false;
  }
  // Runtime OS process / binary wrapper filters (never user-facing copy).
  if (file === "apps/hostd/src/ports.ts" && /^(?:\u004frca|\u0049buki)$/i.test(match[0])) {
    return (/^\s*['"]$/.test(left) && /^(?:\s+helper)?['"],?\s*$/.test(right)) ||
      (/\/\(\?:$/.test(left) && /^\|/.test(right));
  }
  if ((file === "apps/hostd/src/btw.ts" || file === "apps/desktop/src-tauri/src/local_btw.rs") && /^\u0063mux$/i.test(match[0])) {
    return /(?:\.contains\(\s*"|\blet\s+is_|\/)$/.test(left) && /^(?:"\)|\/i\.test\()/.test(right);
  }
  // These aliases are consumed by the provider matcher or official Codex OAuth endpoint/header, never rendered as a product label.
  if (!/^\u0043hatGPT$/i.test(match[0])) return false;
  if (
    file === "apps/hostd/src/usage.ts" &&
    ((/https:\/\/$/.test(left) && /^\.com\/backend-api\//.test(right)) ||
      (/headers\["$/.test(left) && /^-Account-Id"\]/.test(right)) ||
      (/===\s*"$/.test(left) && /^"/.test(right)))
  ) {
    return true;
  }
  if (
    file === "apps/hostd/src/hrpAiErgonomics.ts" &&
    /could not reach its $/.test(left) &&
    /^ account\/workspace backend "/.test(right)
  ) {
    return true;
  }
  return (/(?:^|[{,])\s*['"]?[\w-]*$/.test(left) && /^[\w-]*['"]?\s*:/.test(right)) ||
    (/\.(?:includes|startsWith|endsWith)\(\s*['"]$/.test(left) && /^['"]\s*\)/.test(right)) ||
    (/\/[^\n]*\|$/.test(left) && /^(?:\||\)).*\/[a-z]*\.test\(/.test(right));
}

function scanNormalized(file, text) {
  const findings = [];
  for (const rule of FORBIDDEN_BRAND_PATTERNS) {
    if (rule.clientOnly && !/^apps\/(?:desktop|mobile|site)\/src\//.test(file)) continue;
    if (
      rule.productSourceOnly &&
      !/^(?:apps\/(?:desktop|mobile|site)\/src\/|apps\/relay\/src\/assistant\/|packages\/protocol\/src\/)/.test(file)
    ) continue;
    if (rule.jsxOnly && !/\.[jt]sx$/.test(file)) continue;
    let line = 1;
    let cursor = 0;
    for (const match of text.matchAll(rule.regex)) {
      while (cursor < match.index) {
        if (text[cursor++] === "\n") line++;
      }
      if ((rule.id.startsWith("external_") || rule.allowTechnicalToken) && technicalToken(file, text, match)) continue;
      findings.push({ file, line, ruleId: rule.id, label: rule.label, match: match[0].slice(0, 80) });
    }
  }
  return findings;
}

export function scanBrandText(file, source) {
  const text = normalizeCopy(file, source);
  const findings = scanNormalized(file, text);
  if (/\.(?:html|mdx?|[jt]sx)$/i.test(file)) {
    // Inline markup can split a displayed word. The first pass retains titles, attributes and comments.
    const joined = text.replace(/<\/?(?:span|em|strong|b|i|u|mark|small|wbr|code)\b[^>\n]*>/gi, "")
      .replace(/<!--[^\n]*?-->/g, "");
    if (joined !== text) {
      const seen = new Set(findings.map(f => `${f.line}/${f.ruleId}/${f.match}`));
      for (const f of scanNormalized(file, joined)) if (!seen.has(`${f.line}/${f.ruleId}/${f.match}`)) findings.push(f);
    }
  }
  return findings;
}

export function scanBrandHygiene(rootDir = REPO_ROOT) {
  const files = [];
  const seen = new Set();
  for (const dir of SCAN_DIRS) walkFiles(rootDir, join(rootDir, dir), files, seen);
  const findings = files.flatMap(({ full, rel }) => scanBrandText(rel, readFileSync(full, "utf8")));
  return { scannedFiles: files.length, findings };
}

function runOnce() {
  const { scannedFiles, findings } = scanBrandHygiene();
  if (findings.length === 0) {
    console.log(`[brand-watchdog] PASS: ${scannedFiles} source/report/release file(s) clean — 0 forbidden other-project mentions.`);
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
  console.log("[brand-watchdog] Watching source, report and release directories for forbidden brand mentions...");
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
