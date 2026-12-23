#!/usr/bin/env node
/**
 * Repository verification hygiene audit.
 *
 * Checks:
 *   1. Per-module source vs test file/line ratio table (including inline Rust
 *      `#[test]` counts in `apps/desktop/src-tauri/src`).
 *   2. Tracked-file scan for accidental secret/credential/private-path/RFC1918
 *      leaks (respecting AGENTS.md public exceptions such as RELEASE_REPO and
 *      example placeholders).
 *   3. Verifies every package under `packages/*` and `apps/*` that has a
 *      `test/` directory with test files exposes a runnable `scripts.test`
 *      entry in `package.json`.
 *
 * Usage:
 *   node scripts/verify/hygiene.mjs [--json] [-h|--help]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { scanBrandHygiene } from "./brand-hygiene-watchdog.mjs";
import { checkFileSizeRatchet } from "./file-size-ratchet.mjs";
import { checkPromptBudgets } from "./prompt-budget-gate.mjs";
import {
  REPO_ROOT,
  collectBugLedger,
  formatTable,
  isDirectRun,
  normalizeCliArgs,
  runGit,
  toPosixPath,
} from "./lib.mjs";

const USAGE = `Usage: node scripts/verify/hygiene.mjs [options]

Audits repository test hygiene:
  1. Per-module source vs test file/line ratios (including Rust inline #[test])
  2. Tracked-file sensitive-leak scan (respecting AGENTS.md public exceptions)
  3. Runnable "test" script check for every package with a test/ directory

Options:
  --json      Emit machine-readable JSON report to stdout
  -h, --help  Show this help message
`;

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".ets",
]);

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "target",
  "build",
  ".expo",
  ".git",
  ".hvigor",
  "oh_modules",
]);

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".icns",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp4",
  ".webm",
  ".ogg",
  ".mp3",
  ".wav",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".jar",
  ".aar",
  ".so",
  ".dll",
  ".dylib",
  ".exe",
  ".bin",
  ".svg",
  ".lock",
  ".bmp",
]);

const SAFE_HOME_USERNAMES = new Set([
  "me",
  "demo",
  "example",
  "user",
  "alice",
  "bob",
  "dev",
  "node",
  "local",
  "remote",
  "someone",
  "runner",
  "ubuntu",
  "admin",
  "root",
  "app",
  "a",
  "u",
  "x",
  "...",
]);

const TEST_FILE_PATH_RE = /(?:^|\/)(?:test|tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const PLACEHOLDER_TOKEN_HINT_RE =
  /(?:placeholder|example|dummy|fake|must-never-leak|redacted|your[-_]|test[-_]|sample)/i;

// Built programmatically so this script does not trigger its own secret-key regexes.
const PEM_HEADER_RE = new RegExp(
  `${"-".repeat(5)}BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY${"-".repeat(5)}`,
);
const AWS_KEY_RE = new RegExp(`\\b${"AK"}${"IA"}[0-9A-Z]{16}\\b`);
const GH_CLASSIC_PAT_RE = new RegExp(`\\b${"gh"}[pousr]_[A-Za-z0-9]{30,}\\b`);
const GH_FINE_PAT_RE = new RegExp(`\\b${"github_pat"}_[A-Za-z0-9_]{30,}\\b`);
const SLACK_TOKEN_RE = new RegExp(`\\b${"xox"}[baprs]-[A-Za-z0-9-]{20,}\\b`);
const GOOGLE_API_KEY_RE = new RegExp(`\\b${"AI"}${"za"}[0-9A-Za-z_-]{35}\\b`);
const SK_API_KEY_RE = new RegExp(`\\b${"sk"}-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\\b`);

const HOME_PATH_RE = /(?<![A-Za-z0-9._-])(?:\/Users\/|\/home\/|C:\\Users\\)([A-Za-z0-9._-]+)/g;
const RFC1918_RE =
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b(?!\/\d{1,2}\b)/;

const FORBIDDEN_TRACKED_FILE_RULES = [
  {
    name: "tracked-env-file",
    test: (file) =>
      /(?:^|\/)\.env(?:\.[^/]+)?$/i.test(file) &&
      !/\.(?:example|sample|template|dist)$/i.test(file),
    message: "Tracked .env file (keep secrets out of git; use *.env.example instead)",
  },
  {
    name: "tracked-db-key",
    test: (file) => /\.db\.key$/i.test(file),
    message: "Tracked relay database sealing key (*.db.key)",
  },
  {
    name: "tracked-local-notes",
    test: (file) => /(?:^|\/)AGENTS\.local\.md$|\.local\.md$/i.test(file),
    message: "Tracked private local markdown file (*.local.md)",
  },
  {
    name: "tracked-private-key-file",
    test: (file) => /\.(?:pem|p12|keystore|jks)$/i.test(file),
    message: "Tracked certificate/private-key container file",
  },
];

function walkCodeFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          stack.push(join(current, entry.name));
        }
      } else if (entry.isFile()) {
        if (CODE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
          results.push(join(current, entry.name));
        }
      }
    }
  }
  return results;
}

function countLines(filePath) {
  try {
    const text = readFileSync(filePath, "utf8");
    if (text.length === 0) return 0;
    let lines = 1;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) lines += 1;
    }
    return text.endsWith("\n") ? lines - 1 : lines;
  } catch {
    return 0;
  }
}

function summarizeDir(dir) {
  const files = walkCodeFiles(dir);
  let lines = 0;
  for (const f of files) {
    lines += countLines(f);
  }
  return { files: files.length, lines };
}

/**
 * Analyzes Rust sources under `srcDir` for production lines, inline
 * `#[cfg(test)]` block lines, and inline `#[test]` / `#[tokio::test]` count.
 */
function analyzeRustCrate(crateDir) {
  const srcFiles = walkCodeFiles(join(crateDir, "src")).filter((f) => f.endsWith(".rs"));
  const integrationFiles = walkCodeFiles(join(crateDir, "tests")).filter((f) => f.endsWith(".rs"));

  let srcLines = 0;
  let inlineTestLines = 0;
  let inlineTests = 0;

  const testAttrRe = /#\[(?:tokio::)?test(?:\s*\([^)]*\))?\]/g;
  const cfgTestRe = /^\s*#\[cfg\(\s*test\s*\)\]/;

  for (const file of srcFiles) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const matches = text.match(testAttrRe);
    if (matches) inlineTests += matches.length;

    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop();

    let pendingCfgTest = false;
    let inCfgTestBlock = false;
    let braceDepth = 0;

    for (const line of lines) {
      if (inCfgTestBlock) {
        inlineTestLines += 1;
        for (const ch of line) {
          if (ch === "{") braceDepth += 1;
          else if (ch === "}") braceDepth -= 1;
        }
        if (braceDepth <= 0) {
          inCfgTestBlock = false;
          braceDepth = 0;
        }
        continue;
      }

      if (cfgTestRe.test(line)) {
        pendingCfgTest = true;
        inlineTestLines += 1;
        if (line.includes("{")) {
          inCfgTestBlock = true;
          braceDepth = 0;
          for (const ch of line) {
            if (ch === "{") braceDepth += 1;
            else if (ch === "}") braceDepth -= 1;
          }
          if (braceDepth <= 0) {
            inCfgTestBlock = false;
            pendingCfgTest = false;
          }
        }
        continue;
      }

      if (pendingCfgTest) {
        inlineTestLines += 1;
        if (line.includes("{")) {
          inCfgTestBlock = true;
          pendingCfgTest = false;
          braceDepth = 0;
          for (const ch of line) {
            if (ch === "{") braceDepth += 1;
            else if (ch === "}") braceDepth -= 1;
          }
          if (braceDepth <= 0) {
            inCfgTestBlock = false;
          }
        } else if (line.trim().endsWith(";")) {
          // Single-statement #[cfg(test)] item such as `use ...;` or `mod tests;`
          pendingCfgTest = false;
        }
        continue;
      }

      srcLines += 1;
    }
  }

  let integrationLines = 0;
  for (const file of integrationFiles) {
    integrationLines += countLines(file);
  }

  return {
    module: "apps/desktop/src-tauri",
    srcFiles: srcFiles.length,
    srcLines,
    testFiles: integrationFiles.length,
    testLines: inlineTestLines + integrationLines,
    inlineTests,
  };
}

/**
 * Computes source vs test metrics for each module in the repository.
 */
export function collectModuleMetrics() {
  const modules = [
    { name: "packages/protocol", src: "packages/protocol/src", test: "packages/protocol/test" },
    { name: "packages/update", src: "packages/update/src", test: "packages/update/test" },
    { name: "apps/relay", src: "apps/relay/src", test: "apps/relay/test" },
    { name: "apps/hostd", src: "apps/hostd/src", test: "apps/hostd/test" },
    { name: "apps/desktop", src: "apps/desktop/src", test: "apps/desktop/test" },
    { name: "apps/mobile", src: "apps/mobile/src", test: "apps/mobile/test" },
    { name: "apps/admin", src: "apps/admin/src", test: "apps/admin/test" },
    { name: "apps/site", src: "apps/site/src", test: "apps/site/test" },
    { name: "apps/harmony", src: "apps/harmony/entry/src/main", test: "apps/harmony/entry/src/ohosTest" },
  ];

  const rows = [];
  for (const mod of modules) {
    const modRoot = join(REPO_ROOT, mod.name);
    if (!existsSync(modRoot)) continue;
    const srcStats = summarizeDir(join(REPO_ROOT, mod.src));
    const testStats = summarizeDir(join(REPO_ROOT, mod.test));
    rows.push({
      module: mod.name,
      srcFiles: srcStats.files,
      srcLines: srcStats.lines,
      testFiles: testStats.files,
      testLines: testStats.lines,
      inlineTests: 0,
    });
  }

  const tauriDir = join(REPO_ROOT, "apps", "desktop", "src-tauri");
  if (existsSync(tauriDir)) {
    // Insert right after apps/desktop for readability.
    const desktopIdx = rows.findIndex((r) => r.module === "apps/desktop");
    const rustRow = analyzeRustCrate(tauriDir);
    if (desktopIdx >= 0) {
      rows.splice(desktopIdx + 1, 0, rustRow);
    } else {
      rows.push(rustRow);
    }
  }

  const rootTestsDir = join(REPO_ROOT, "tests");
  if (existsSync(rootTestsDir)) {
    const rootAll = walkCodeFiles(rootTestsDir);
    const bugsPrefix = `${toPosixPath(join(rootTestsDir, "bugs"))}/`;
    const passingFiles = [];
    const bugFiles = [];
    for (const f of rootAll) {
      if (toPosixPath(f).startsWith(bugsPrefix)) {
        bugFiles.push(f);
      } else {
        passingFiles.push(f);
      }
    }
    const passingLines = passingFiles.reduce((acc, f) => acc + countLines(f), 0);
    rows.push({
      module: "tests (root)",
      srcFiles: 0,
      srcLines: 0,
      testFiles: passingFiles.length,
      testLines: passingLines,
      inlineTests: 0,
    });
    if (bugFiles.length > 0) {
      const bugLines = bugFiles.reduce((acc, f) => acc + countLines(f), 0);
      rows.push({
        module: "tests/bugs (repro)",
        srcFiles: 0,
        srcLines: 0,
        testFiles: bugFiles.length,
        testLines: bugLines,
        inlineTests: 0,
      });
    }
  }

  return rows.map((r) => ({
    ...r,
    lineRatio: r.srcLines > 0 ? Number((r.testLines / r.srcLines).toFixed(4)) : null,
  }));
}

/**
 * Scans git-tracked files for basic sensitive-leak patterns.
 * Public repository exceptions from AGENTS.md (e.g. RELEASE_REPO, example
 * placeholders, loopback addresses, and CIDR docs) are respected.
 */
export function scanTrackedFilesForLeaks() {
  const listed = runGit(["ls-files", "-z"]);
  if (!listed.ok) {
    throw new Error(`git ls-files failed: ${listed.stderr.trim()}`);
  }

  const files = listed.stdout
    .split("\0")
    .filter(Boolean)
    .map((p) => toPosixPath(p));

  const findings = [];

  for (const relPath of files) {
    for (const rule of FORBIDDEN_TRACKED_FILE_RULES) {
      if (rule.test(relPath)) {
        findings.push({
          file: relPath,
          line: 0,
          rule: rule.name,
          message: rule.message,
        });
      }
    }

    if (BINARY_EXTENSIONS.has(extname(relPath).toLowerCase())) continue;

    const absPath = join(REPO_ROOT, relPath);
    if (!existsSync(absPath)) continue;

    let content;
    try {
      content = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    if (content.includes("\u0000")) continue;

    const isTestFile = TEST_FILE_PATH_RE.test(relPath);
    const lines = content.split("\n");

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const lineNum = idx + 1;

      if (PEM_HEADER_RE.test(line)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: "private-key-pem",
          message: "Private key PEM block header detected",
        });
      }
      if (AWS_KEY_RE.test(line)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: "aws-access-key",
          message: "Possible AWS access key ID detected",
        });
      }
      if (GH_CLASSIC_PAT_RE.test(line) || GH_FINE_PAT_RE.test(line)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: "github-token",
          message: "Possible GitHub personal access token detected",
        });
      }
      if (SLACK_TOKEN_RE.test(line)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: "slack-token",
          message: "Possible Slack API token detected",
        });
      }
      if (GOOGLE_API_KEY_RE.test(line)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: "google-api-key",
          message: "Possible Google API key detected",
        });
      }
      if (SK_API_KEY_RE.test(line) && !PLACEHOLDER_TOKEN_HINT_RE.test(line)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: "api-secret-key",
          message: "Possible live API secret key (sk-*) detected",
        });
      }

      HOME_PATH_RE.lastIndex = 0;
      let match;
      while ((match = HOME_PATH_RE.exec(line)) !== null) {
        const user = match[1].toLowerCase();
        if (!SAFE_HOME_USERNAMES.has(user)) {
          findings.push({
            file: relPath,
            line: lineNum,
            rule: "local-home-path",
            message: "Non-placeholder local machine home path detected",
          });
          break;
        }
      }

      if (!isTestFile && RFC1918_RE.test(line)) {
        findings.push({
          file: relPath,
          line: lineNum,
          rule: "private-ip",
          message: "Hardcoded RFC1918 private IPv4 address in non-test file",
        });
      }
    }
  }

  return { scannedFiles: files.length, findings };
}

/**
 * Verifies every package under packages/* and apps/* with a test/ directory
 * containing test files defines a runnable scripts.test command.
 */
export function checkPackageTestScripts() {
  const roots = ["packages", "apps"];
  const results = [];

  for (const parent of roots) {
    const parentAbs = join(REPO_ROOT, parent);
    if (!existsSync(parentAbs)) continue;
    const dirs = readdirSync(parentAbs, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));

    for (const dirName of dirs) {
      const pkgRel = `${parent}/${dirName}`;
      const pkgDir = join(parentAbs, dirName);
      const pkgJsonPath = join(pkgDir, "package.json");
      if (!existsSync(pkgJsonPath)) continue;

      const testDir = existsSync(join(pkgDir, "test"))
        ? join(pkgDir, "test")
        : existsSync(join(pkgDir, "tests"))
          ? join(pkgDir, "tests")
          : null;
      if (!testDir) continue;

      const testFiles = walkCodeFiles(testDir).filter((f) => /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(f));
      if (testFiles.length === 0) continue;

      let pkgJson;
      try {
        pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      } catch (err) {
        results.push({
          packageDir: pkgRel,
          packageName: pkgRel,
          testFileCount: testFiles.length,
          script: "",
          ok: false,
          reason: `Invalid package.json: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      const script = typeof pkgJson?.scripts?.test === "string" ? pkgJson.scripts.test.trim() : "";
      const isNpmStub = /no test specified/i.test(script);

      let ok = Boolean(script) && !isNpmStub;
      let reason = "";
      if (!script) {
        reason = 'Missing "scripts.test" in package.json';
      } else if (isNpmStub) {
        reason = '"scripts.test" is a placeholder error stub';
      } else {
        // Verify any relative --import loader referenced by scripts.test exists.
        const importMatch = /--import(?:=|\s+)(\.\/[^\s"']+)/.exec(script);
        if (importMatch) {
          const loaderPath = resolve(pkgDir, importMatch[1]);
          if (!existsSync(loaderPath)) {
            ok = false;
            reason = `Referenced loader not found: ${importMatch[1]}`;
          }
        }
      }

      results.push({
        packageDir: pkgRel,
        packageName: pkgJson.name ?? pkgRel,
        testFileCount: testFiles.length,
        script,
        ok,
        reason,
      });
    }
  }

  return results;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

/**
 * Strips JS/TS comments, string literals, regex literals, and static template
 * literal text while preserving newlines and code inside `${...}` interpolations
 * so line numbers remain exact and static scans do not false-positive on text.
 */
export function stripJsCommentsAndStrings(source) {
  const out = [];
  const len = source.length;
  let i = 0;
  let expectRegex = true;
  // Tracks nested brace depth inside `${ ... }` template interpolations.
  const templateBraceDepths = [];

  const readIdentBack = (endIdx) => {
    let start = endIdx;
    while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) {
      start -= 1;
    }
    return source.slice(start, endIdx);
  };

  const scanTemplateChunk = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") {
        out.push(" ");
        i += 1;
        if (i < len) {
          out.push(source[i] === "\n" ? "\n" : " ");
          i += 1;
        }
        continue;
      }
      if (ch === "`") {
        out.push(" ");
        i += 1;
        expectRegex = false;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out.push(" ", "{");
        i += 2;
        templateBraceDepths.push(1);
        expectRegex = true;
        return;
      }
      out.push(ch === "\n" ? "\n" : " ");
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(" ");
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          out.push(" ");
          i += 1;
          if (i < len) {
            out.push(source[i] === "\n" ? "\n" : " ");
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          out.push(" ");
          i += 1;
          break;
        }
        out.push(c === "\n" ? "\n" : " ");
        i += 1;
      }
      expectRegex = false;
      continue;
    }

    // Template literal
    if (ch === "`") {
      out.push(" ");
      i += 1;
      scanTemplateChunk();
      continue;
    }

    // Regex literal vs division operator
    if (ch === "/" && expectRegex) {
      out.push(" ");
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          out.push(" ");
          i += 1;
          if (i < len) {
            out.push(source[i] === "\n" ? "\n" : " ");
            i += 1;
          }
          continue;
        }
        if (c === "\n") {
          out.push("\n");
          i += 1;
          break;
        }
        if (c === "[") {
          inClass = true;
          out.push(" ");
          i += 1;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          out.push(" ");
          i += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          out.push(" ");
          i += 1;
          // Consume trailing regex flags
          while (i < len && /[a-z]/i.test(source[i])) {
            out.push(" ");
            i += 1;
          }
          break;
        }
        out.push(" ");
        i += 1;
      }
      expectRegex = false;
      continue;
    }

    // Track braces inside template literal `${...}` interpolations
    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
      }
      out.push(ch);
      i += 1;
      expectRegex = true;
      continue;
    }

    if (ch === "}") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          out.push("}");
          i += 1;
          scanTemplateChunk();
          continue;
        }
      }
      out.push(ch);
      i += 1;
      expectRegex = true;
      continue;
    }

    out.push(ch);
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
        out.push(source[i]);
        i += 1;
      }
      const word = readIdentBack(i);
      expectRegex = REGEX_PREFIX_KEYWORDS.has(word);
      continue;
    }

    if (ch === ")" || ch === "]") {
      expectRegex = false;
    } else {
      expectRegex = true;
    }
    i += 1;
  }

  return out.join("");
}

/**
 * Strips JS/TS line & block comments (preserving line numbers) and builds a byte
 * mask `inString` where `inString[i] === 1` iff index `i` is inside a string
 * literal, template text chunk, or regex literal (excluding `${...}` code).
 */
function stripJsCommentsWithMask(source) {
  const len = source.length;
  const out = new Array(len);
  const inString = new Uint8Array(len);
  const templateBraceDepths = [];
  let i = 0;
  let expectRegex = true;

  const readIdentBack = (endIdx) => {
    let p = endIdx - 1;
    while (p >= 0 && /\s/.test(source[p])) p -= 1;
    let start = p;
    while (start >= 0 && /[A-Za-z0-9_$]/.test(source[start])) start -= 1;
    return source.slice(start + 1, p + 1);
  };

  const scanTemplateChunk = () => {
    while (i < len) {
      const c = source[i];
      if (c === "\\") {
        out[i] = c;
        inString[i] = 1;
        i += 1;
        if (i < len) {
          out[i] = source[i];
          inString[i] = 1;
          i += 1;
        }
        continue;
      }
      if (c === "`") {
        out[i] = c;
        inString[i] = 1;
        i += 1;
        expectRegex = false;
        return;
      }
      if (c === "$" && source[i + 1] === "{") {
        out[i] = "$";
        inString[i] = 0;
        i += 1;
        out[i] = "{";
        inString[i] = 0;
        i += 1;
        templateBraceDepths.push(1);
        expectRegex = true;
        return;
      }
      out[i] = c;
      inString[i] = 1;
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      out[i] = " ";
      i += 1;
      out[i] = " ";
      i += 1;
      while (i < len && source[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out[i] = " ";
      i += 1;
      out[i] = " ";
      i += 1;
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out[i] = " ";
          i += 1;
          out[i] = " ";
          i += 1;
          break;
        }
        out[i] = source[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const q = ch;
      out[i] = ch;
      inString[i] = 1;
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          out[i] = c;
          inString[i] = 1;
          i += 1;
          if (i < len) {
            out[i] = source[i];
            inString[i] = 1;
            i += 1;
          }
          continue;
        }
        out[i] = c;
        inString[i] = 1;
        i += 1;
        if (c === q) break;
      }
      expectRegex = false;
      continue;
    }

    if (ch === "`") {
      out[i] = "`";
      inString[i] = 1;
      i += 1;
      scanTemplateChunk();
      continue;
    }

    if (ch === "/" && expectRegex) {
      out[i] = ch;
      inString[i] = 1;
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          out[i] = c;
          inString[i] = 1;
          i += 1;
          if (i < len) {
            out[i] = source[i];
            inString[i] = 1;
            i += 1;
          }
          continue;
        }
        if (c === "\n") {
          out[i] = "\n";
          i += 1;
          break;
        }
        if (c === "[") inClass = true;
        else if (c === "]" && inClass) inClass = false;
        out[i] = c;
        inString[i] = 1;
        i += 1;
        if (c === "/" && !inClass) {
          while (i < len && /[a-z]/i.test(source[i])) {
            out[i] = source[i];
            inString[i] = 1;
            i += 1;
          }
          break;
        }
      }
      expectRegex = false;
      continue;
    }

    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
      }
      out[i] = ch;
      i += 1;
      expectRegex = true;
      continue;
    }

    if (ch === "}") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          out[i] = ch;
          i += 1;
          scanTemplateChunk();
          continue;
        }
      }
      out[i] = ch;
      i += 1;
      expectRegex = true;
      continue;
    }

    out[i] = ch;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) {
        out[i] = source[i];
        i += 1;
      }
      const word = readIdentBack(i);
      expectRegex = REGEX_PREFIX_KEYWORDS.has(word);
      continue;
    }

    expectRegex = !(ch === ")" || ch === "]");
    i += 1;
  }

  return { code: out.join(""), inString };
}

function lineNumberAt(str, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < str.length; i += 1) {
    if (str.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findMatchingCloseMasked(code, inString, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < code.length; i += 1) {
    if (inString[i]) continue;
    const ch = code[i];
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingCloseStripped(str, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const ANTI_FAKE_RATCHET_PATH = new URL("./anti-fake-legacy-ratchet.json", import.meta.url);
const ANTI_FAKE_RATCHET = JSON.parse(readFileSync(ANTI_FAKE_RATCHET_PATH, "utf8"));

/**
 * Frozen shrinking-only allowlist of pre-v0.3.46-beta.2 protected legacy test files
 * (on `origin/main@1c1ef567`) that historically used variable-indirected `node:fs` import
 * due to Expo mobile tsconfig lacking `@types/node`.
 * ZERO v0.3.46-beta.2 or future test files may ever be added here; inline string-concat
 * evasion (`import("node:" + "fs")`) has ZERO allowlist exemptions anywhere in the repo.
 */
export const LEGACY_DYNAMIC_FS_ALLOWLIST = new Set(ANTI_FAKE_RATCHET.legacyDynamicFsAllowlist ?? []);

/**
 * Frozen shrinking-only allowlist of pre-v0.3.46-beta.2 protected legacy UI test files
 * (on `origin/main@1c1ef567`) that read `.tsx`/`.jsx` source text directly.
 * ZERO v0.3.46-beta.2 or future test files may ever be added here.
 */
export const LEGACY_UI_SOURCE_GREP_ALLOWLIST = new Set(
  ANTI_FAKE_RATCHET.legacyUiSourceGrepAllowlist ?? [],
);

/**
 * Frozen shrinking-only count map of pre-v0.3.46-beta.2 files (`origin/main@1c1ef567`)
 * that historically contained standalone `void <identifier>;` statements.
 * ZERO new files or increased counts may ever enter; any new `void <id>;` triggers
 * `anti-fake-void-dead-identifier` HARD FAIL exit 1.
 */
export const LEGACY_DEAD_VOID_COUNTS = new Map(
  Object.entries(ANTI_FAKE_RATCHET.legacyDeadVoidCounts ?? {}).map(([k, v]) => [k, Number(v)]),
);

const FS_MODULE_SPEC_RE = /^(?:node:)?fs(?:\/promises)?$/;

function evalSimpleStringExpr(expr, stringVars = null, depth = 0) {
  if (depth > 4) return null;
  const trimmed = expr.trim();
  const resolveToken = (tok) => {
    const t = tok.trim();
    const lit = /^["']([^"'\n\\]*)["']$/.exec(t);
    if (lit) return lit[1];
    if (t.startsWith("`") && t.endsWith("`") && !t.includes("${") && !t.includes("\n")) {
      return t.slice(1, -1);
    }
    if (stringVars && /^[A-Za-z_$][\w$]*$/.test(t) && stringVars.has(t)) {
      return stringVars.get(t);
    }
    return evalSimpleStringExpr(t, stringVars, depth + 1);
  };

  // String.fromCharCode(...) / String.fromCodePoint(...) with numeric (decimal/hex/binary/octal) args
  const charCodeM = /^String\.(fromCharCode|fromCodePoint)\s*\(\s*([^)]+)\s*\)$/.exec(trimmed);
  if (charCodeM) {
    const method = charCodeM[1];
    const rawArgs = charCodeM[2].split(/\s*,\s*/).filter(Boolean);
    if (rawArgs.length > 0) {
      const nums = [];
      let ok = true;
      for (const a of rawArgs) {
        if (!/^(?:0x[0-9a-f]+|0b[01]+|0o[0-7]+|\d+)$/i.test(a)) {
          ok = false;
          break;
        }
        const n = Number(a);
        if (!Number.isInteger(n) || n < 0 || n > 0x10ffff) {
          ok = false;
          break;
        }
        nums.push(n);
      }
      if (ok) {
        try {
          return method === "fromCodePoint"
            ? String.fromCodePoint(...nums)
            : String.fromCharCode(...nums);
        } catch {
          return null;
        }
      }
    }
  }

  // atob("bm9kZTpmcw==") base64 smuggling
  const atobM = /^atob\s*\(\s*["'`]([A-Za-z0-9+/=]+)["'`]\s*\)$/.exec(trimmed);
  if (atobM) {
    try {
      return Buffer.from(atobM[1], "base64").toString("utf8");
    } catch {
      return null;
    }
  }

  // Array .join(sep) including empty or short separators like ["node", "fs"].join(":") or ["fs", "promises"].join("/")
  const joinM = /^\[\s*([^\]]+)\s*\]\.join\s*\(\s*["'`]([^"'`\n\\]{0,4})["'`]\s*\)$/.exec(trimmed);
  if (joinM) {
    const items = joinM[1].split(/\s*,\s*/).filter(Boolean);
    const sep = joinM[2];
    const resolvedItems = [];
    for (const it of items) {
      const val = resolveToken(it);
      if (val === null) return null;
      resolvedItems.push(val);
    }
    return resolvedItems.join(sep);
  }

  // Template literal with simple interpolation: `node:${"fs"}` or `node:${fsVar}`
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.includes("${")) {
    const inner = trimmed.slice(1, -1);
    let ok = true;
    const resolved = inner.replace(/\$\{([^}]+)\}/g, (_, e) => {
      const val = resolveToken(e);
      if (val === null) {
        ok = false;
        return "";
      }
      return val;
    });
    if (ok) return resolved;
  }

  // Binary string concatenation: "node:" + "fs", a + b, "node:" + String.fromCharCode(102, 115)
  const parts = trimmed.split(/\s*\+\s*/);
  if (parts.length >= 2) {
    let acc = "";
    for (const p of parts) {
      const val = resolveToken(p);
      if (val === null) return null;
      acc += val;
    }
    return acc;
  }

  return null;
}

function splitTopLevelByChar(expr, sepChar) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote = null;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      if (ch === "\\" && i + 1 < expr.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === sepChar && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function stripBalancedOuterParens(expr) {
  let cur = expr.trim();
  while (cur.startsWith("(") && cur.endsWith(")")) {
    let depth = 0;
    let quote = null;
    let closesAtEnd = false;
    for (let i = 0; i < cur.length; i += 1) {
      const ch = cur[i];
      if (quote) {
        if (ch === "\\" && i + 1 < cur.length) {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          closesAtEnd = i === cur.length - 1;
          break;
        }
      }
    }
    if (!closesAtEnd) break;
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

function detectDynamicFsEvasion(code, inString) {
  const concatHits = [];
  const indirectHits = [];
  const fsLiteralVars = new Set();
  const stringVars = new Map();
  const createRequireAliases = new Set(["createRequire"]);
  const requireAliases = new Set(["import", "require", "dynImport"]);
  const builtinLoaderAliases = new Set(["getBuiltinModule"]);
  const processAliases = new Set(["process"]);

  // Capture destructured/aliased createRequire imports: `import { createRequire as cr } from "node:module"`
  const importCrRe = /\bcreateRequire\s+as\s+([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = importCrRe.exec(code)) !== null) {
    if (!inString[m.index]) createRequireAliases.add(m[1]);
  }
  const destructCrRe = /\bcreateRequire\s*:\s*([A-Za-z_$][\w$]*)/g;
  while ((m = destructCrRe.exec(code)) !== null) {
    if (!inString[m.index]) createRequireAliases.add(m[1]);
  }
  // Capture destructured getBuiltinModule aliases: `const { getBuiltinModule: gbm } = process`
  const destructGbmRe = /\bgetBuiltinModule\s*:\s*([A-Za-z_$][\w$]*)/g;
  while ((m = destructGbmRe.exec(code)) !== null) {
    if (!inString[m.index]) builtinLoaderAliases.add(m[1]);
  }

  const varDeclRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]+)/g;
  while ((m = varDeclRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const name = m[1];
    const rhs = m[2].trim();
    // Track aliases of process: `const p = process` or `const p = globalThis.process`
    const procAlt = [...processAliases].map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    if (new RegExp(`^(?:(?:globalThis|global)\\.)?(?:${procAlt})$`).test(rhs)) {
      processAliases.add(name);
      continue;
    }
    // Track aliases of process.getBuiltinModule: `const gbm = process.getBuiltinModule` / `.bind(process)` / bracket access
    const gbmPropMatch = new RegExp(
      `^(?:(?:globalThis|global)\\.)?(?:${procAlt})(?:\\?\\.|\\.)getBuiltinModule(?:\\.bind\\s*\\([^)]*\\))?$`,
    ).test(rhs);
    const gbmBracketMatch = new RegExp(
      `^(?:(?:globalThis|global)\\.)?(?:${procAlt})\\s*\\[\\s*([^\\]]+)\\s*\\](?:\\.bind\\s*\\([^)]*\\))?$`,
    ).exec(rhs);
    if (
      gbmPropMatch ||
      builtinLoaderAliases.has(rhs) ||
      (gbmBracketMatch &&
        (evalSimpleStringExpr(gbmBracketMatch[1], stringVars) === "getBuiltinModule" ||
          /^["'`]getBuiltinModule["'`]$/.test(gbmBracketMatch[1].trim())))
    ) {
      builtinLoaderAliases.add(name);
      continue;
    }
    // Track aliases of createRequire(...), require, or dynImport: e.g. `const r = createRequire(import.meta.url)`
    const crAliasPattern = [...createRequireAliases].map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    if (new RegExp(`^(?:[A-Za-z_$][\\w$]*\\.)?(?:${crAliasPattern})\\s*\\(`).test(rhs)) {
      requireAliases.add(name);
      continue;
    }
    if (/^(?:globalThis\.)?(?:require|dynImport)$/.test(rhs) || requireAliases.has(rhs)) {
      requireAliases.add(name);
      continue;
    }
    const litM = /^["'`]([^"'`\n\\]+)["'`]$/.exec(rhs);
    if (litM) {
      stringVars.set(name, litM[1]);
      if (FS_MODULE_SPEC_RE.test(litM[1])) fsLiteralVars.add(name);
      continue;
    }
    const evaluated = evalSimpleStringExpr(rhs, stringVars);
    if (evaluated !== null) {
      stringVars.set(name, evaluated);
      if (FS_MODULE_SPEC_RE.test(evaluated)) {
        concatHits.push({
          line: lineNumberAt(code, m.index),
          message: `Dynamic string assembly for "${evaluated}" in variable "${name}" evades static fs import scanning`,
        });
      }
    }
  }

  const inspectModuleArg = (arg, line, calleeLabel, treatLiteralAsHardFail = false) => {
    const trimmedArg = stripBalancedOuterParens(arg);
    const litM = /^["'`]([^"'`\n\\]+)["'`]$/.exec(trimmedArg);
    if (litM && FS_MODULE_SPEC_RE.test(litM[1])) {
      if (treatLiteralAsHardFail) {
        concatHits.push({
          line,
          message: `Dynamic built-in module loader ${calleeLabel}("${litM[1]}") evades static fs import scanning`,
        });
      }
      return;
    }
    const evaluated = evalSimpleStringExpr(trimmedArg, stringVars);
    if (evaluated && FS_MODULE_SPEC_RE.test(evaluated)) {
      concatHits.push({
        line,
        message: `Dynamic string assembly for "${evaluated}" inside ${calleeLabel} evades static fs import scanning`,
      });
      return;
    }
    if (fsLiteralVars.has(trimmedArg)) {
      const target = treatLiteralAsHardFail ? concatHits : indirectHits;
      target.push({
        line,
        message: `Variable-indirected dynamic ${calleeLabel}(${trimmedArg}) smuggling node:fs (move loader hooks to a .mjs helper module)`,
      });
    }
  };

  const reqAliasPattern = [...requireAliases].map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const dynCallRe = new RegExp(`(?<![.\\w$])(?:${reqAliasPattern})\\s*\\(`, "g");
  while ((m = dynCallRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingCloseMasked(code, inString, openParen, "(", ")");
    if (closeParen < 0) continue;
    const arg = code.slice(openParen + 1, closeParen);
    inspectModuleArg(arg, lineNumberAt(code, m.index), m[0].replace(/\s*\($/, "").trim());
  }

  // Catch Node v22+/v26 process.getBuiltinModule(...) (direct, globalThis.process, optional-chain, aliased, .call/.apply, or bracket-computed)
  const gbmAliasPattern = [...builtinLoaderAliases].map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const gbmCallRe = new RegExp(`(?:(?<![\\w$])(?:${gbmAliasPattern})|\\?\\.(?:${gbmAliasPattern}))(?:\\.(?:call|apply))?\\s*(?:\\?\\.)?\\(`, "g");
  while ((m = gbmCallRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingCloseMasked(code, inString, openParen, "(", ")");
    if (closeParen < 0) continue;
    const rawArgs = code.slice(openParen + 1, closeParen);
    const isCallOrApply = /\.(?:call|apply)\s*(?:\?\.)?\($/.test(m[0]);
    let arg = rawArgs;
    if (isCallOrApply) {
      const parts = splitTopLevelByChar(rawArgs, ",");
      arg = (parts[1] ?? parts[0] ?? "").trim();
      if (arg.startsWith("[") && arg.endsWith("]")) {
        arg = (splitTopLevelByChar(arg.slice(1, -1), ",")[0] ?? "").trim();
      }
    }
    inspectModuleArg(arg, lineNumberAt(code, m.index), "process.getBuiltinModule", true);
  }

  const procCallPattern = [...processAliases].map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const gbmBracketCallRe = new RegExp(`(?<![\\w$])(?:${procCallPattern})\\s*(?:\\?\\.)?\\[`, "g");
  while ((m = gbmBracketCallRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const openBracket = m.index + m[0].length - 1;
    const closeBracket = findMatchingCloseMasked(code, inString, openBracket, "[", "]");
    if (closeBracket < 0) continue;
    const propExpr = code.slice(openBracket + 1, closeBracket).trim();
    const resolvedProp =
      /^["'`]([^"'`\n\\]+)["'`]$/.exec(propExpr)?.[1] ?? evalSimpleStringExpr(propExpr, stringVars);
    if (resolvedProp !== "getBuiltinModule") continue;
    let cursor = closeBracket + 1;
    while (cursor < code.length && /\s/.test(code[cursor])) cursor += 1;
    if (code.slice(cursor, cursor + 2) === "?.") cursor += 2;
    if (code[cursor] !== "(") continue;
    const closeParen = findMatchingCloseMasked(code, inString, cursor, "(", ")");
    if (closeParen < 0) continue;
    const arg = code.slice(cursor + 1, closeParen);
    inspectModuleArg(arg, lineNumberAt(code, m.index), "process[getBuiltinModule]", true);
  }

  // Also catch direct chained calls: `createRequire(import.meta.url)("node:" + "fs")` or `createRequire(...)(fsSpec)`
  const crCallPattern = [...createRequireAliases].map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const chainedCrRe = new RegExp(`(?<![\\w$])(?:${crCallPattern})\\s*\\(`, "g");
  while ((m = chainedCrRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const firstOpen = m.index + m[0].length - 1;
    const firstClose = findMatchingCloseMasked(code, inString, firstOpen, "(", ")");
    if (firstClose < 0) continue;
    let cursor = firstClose + 1;
    while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    if (code[cursor] !== "(") continue;
    const secondClose = findMatchingCloseMasked(code, inString, cursor, "(", ")");
    if (secondClose < 0) continue;
    const arg = code.slice(cursor + 1, secondClose);
    inspectModuleArg(arg, lineNumberAt(code, m.index), "createRequire(...)");
  }

  const newFnRe = /\bnew\s+Function\s*\(/g;
  while ((m = newFnRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingCloseMasked(code, inString, openParen, "(", ")");
    if (closeParen < 0) continue;
    const args = code.slice(openParen + 1, closeParen);
    if (/\bimport\s*\(/.test(args) && /["'`](?:node:)?fs(?:\/promises)?["'`]/.test(code)) {
      indirectHits.push({
        line: lineNumberAt(code, m.index),
        message: "new Function dynamic import wrapper used to smuggle node:fs",
      });
    }
  }

  return { concatHits, indirectHits };
}

function extractBalancedStatementRhs(code, inString, startIdx) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let i = startIdx;
  while (i < code.length) {
    const ch = code[i];
    if (!inString[i]) {
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") {
        if (brace === 0 && paren === 0 && bracket === 0) break;
        brace = Math.max(0, brace - 1);
      } else if (ch === ";" && paren === 0 && bracket === 0 && brace === 0) {
        break;
      } else if (ch === "\n" && paren === 0 && bracket === 0 && brace === 0) {
        const rest = code.slice(i + 1).trimStart();
        if (!/^[+?.]/.test(rest)) break;
      }
    }
    i += 1;
  }
  return code.slice(startIdx, i).trim();
}

function evalPathStringExpr(expr, stringVars, depth = 0) {
  if (depth > 6) return null;
  let trimmed = stripBalancedOuterParens(expr);
  if (trimmed.startsWith("...")) trimmed = stripBalancedOuterParens(trimmed.slice(3));
  if (!trimmed) return null;

  const lit = /^["']([^"'\n\\]*)["']$/.exec(trimmed);
  if (lit) return lit[1];
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && !trimmed.includes("${") && !trimmed.includes("\n")) {
    return trimmed.slice(1, -1);
  }

  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
    return stringVars.has(trimmed) ? stringVars.get(trimmed) : null;
  }

  // Spread or bare array literal of path segments: ["src", "Foo" + ".tsx"]
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const items = splitTopLevelByChar(trimmed.slice(1, -1), ",").filter((a) => a.trim().length > 0);
    if (items.length > 0) {
      let sawKnown = false;
      const segs = items.map((a) => {
        const v = evalPathStringExpr(a, stringVars, depth + 1);
        if (v !== null) {
          sawKnown = true;
          return v;
        }
        return "<expr>";
      });
      return sawKnown ? segs.join("/") : null;
    }
  }

  const simple = evalSimpleStringExpr(trimmed, stringVars, 0);
  if (simple !== null) return simple;

  // Template literal with partial known interpolation: `${dir}/Foo${ext}`
  if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
    const inner = trimmed.slice(1, -1);
    let sawKnown = false;
    const resolved = inner.replace(/\$\{([^}]+)\}/g, (_, sub) => {
      const v = evalPathStringExpr(sub, stringVars, depth + 1);
      if (v !== null) {
        sawKnown = true;
        return v;
      }
      return "<expr>";
    });
    return sawKnown || /\.(?:tsx|jsx)/i.test(resolved) ? resolved : null;
  }

  // path.join(...) / path.resolve(...) / join(...) / resolve(...)
  const pathFnM = /^(?:[A-Za-z_$][\w$]*\.)*(?:join|resolve)\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (pathFnM) {
    const args = splitTopLevelByChar(pathFnM[1], ",").filter((a) => a.trim().length > 0);
    if (args.length > 0) {
      let sawKnown = false;
      const segs = args.map((a) => {
        const v = evalPathStringExpr(a, stringVars, depth + 1);
        if (v !== null) {
          sawKnown = true;
          return v;
        }
        return "<expr>";
      });
      return sawKnown ? segs.join("/") : null;
    }
  }

  // new URL(firstArg, base) / fileURLToPath(firstArg)
  const urlFnM = /^(?:new\s+URL|fileURLToPath)\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (urlFnM) {
    const firstArg = splitTopLevelByChar(urlFnM[1], ",")[0];
    if (firstArg) return evalPathStringExpr(firstArg, stringVars, depth + 1);
  }

  // Binary + concatenation with partial known operands: dir + "/Foo" + ".tsx"
  const plusParts = splitTopLevelByChar(trimmed, "+");
  if (plusParts.length >= 2) {
    let sawKnown = false;
    const pieces = plusParts.map((p) => {
      const v = evalPathStringExpr(p, stringVars, depth + 1);
      if (v !== null) {
        sawKnown = true;
        return v;
      }
      return "<expr>";
    });
    return sawKnown ? pieces.join("") : null;
  }

  return null;
}

function isConcreteUiSourcePath(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  const cleaned = candidate.trim();
  if (!/\.(?:tsx|jsx)(?:$|[?#])/.test(cleaned)) return false;
  if (/^\.(?:tsx|jsx)$/.test(cleaned)) return false;
  if (/__[a-z0-9_]*harness|virtual/i.test(cleaned)) return false;
  return true;
}

function detectUiSourceGrep(rel, code, inString) {
  if (/^tests\/(?:guardrails|bugs)\//.test(rel)) return [];
  const inUiScope =
    /^apps\/[^/]+\/test\//.test(rel) ||
    /(?:^|\/)p0-[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel) ||
    !/^(?:tests|packages|apps)\//.test(rel);
  if (!inUiScope) return [];

  let hasFsReader = false;
  const readerCheckRe = /\b(?:readFileSync|readFile)\b/g;
  let m;
  while ((m = readerCheckRe.exec(code)) !== null) {
    if (!inString[m.index]) {
      hasFsReader = true;
      break;
    }
  }
  if (!hasFsReader) return [];

  const helperNames = new Set(["readFileSync", "readFile"]);
  const destructRfRe = /\b(?:readFileSync|readFile)\s*:\s*([A-Za-z_$][\w$]*)/g;
  while ((m = destructRfRe.exec(code)) !== null) {
    if (!inString[m.index]) helperNames.add(m[1]);
  }
  const fnDefRe = /\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  while ((m = fnDefRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const name = m[1];
    const parenClose = findMatchingCloseMasked(code, inString, m.index + m[0].length - 1, "(", ")");
    if (parenClose < 0) continue;
    const braceOpen = code.indexOf("{", parenClose);
    if (braceOpen < 0 || inString[braceOpen]) continue;
    const braceClose = findMatchingCloseMasked(code, inString, braceOpen, "{", "}");
    if (braceClose > braceOpen) {
      const body = code.slice(braceOpen, braceClose + 1);
      if (/\b(?:readFileSync|readFile)\b/.test(body) && !/\btranspileModule\b/.test(body)) {
        helperNames.add(name);
      }
    }
  }

  const arrowDefRe = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>\s*/g;
  while ((m = arrowDefRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const bodyStart = m.index + m[0].length;
    let body = "";
    if (code[bodyStart] === "{") {
      const close = findMatchingCloseMasked(code, inString, bodyStart, "{", "}");
      if (close > bodyStart) body = code.slice(bodyStart, close + 1);
    } else {
      const semi = code.indexOf(";", bodyStart);
      body = semi > bodyStart ? code.slice(bodyStart, semi) : code.slice(bodyStart, bodyStart + 250);
    }
    if (/\b(?:readFileSync|readFile)\b/.test(body) && !/\btranspileModule\b/.test(body)) {
      helperNames.add(m[1]);
    }
  }

  const stringVars = new Map();
  const tsxPathVars = new Set();
  const pathVarRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*/g;
  while ((m = pathVarRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const varName = m[1];
    const rhs = extractBalancedStatementRhs(code, inString, m.index + m[0].length);
    if (!rhs) continue;
    if (/^(?:[A-Za-z_$][\w$]*\.)?(?:readFileSync|readFile)$/.test(rhs)) {
      helperNames.add(varName);
      continue;
    }
    const evaluated = evalPathStringExpr(rhs, stringVars);
    if (evaluated !== null) {
      stringVars.set(varName, evaluated);
      if (isConcreteUiSourcePath(evaluated)) {
        tsxPathVars.add(varName);
        continue;
      }
    }
    const litM = /["'`]([^"'`\n]*\.(?:tsx|jsx))["'`]/.exec(rhs);
    if (litM && isConcreteUiSourcePath(litM[1])) {
      tsxPathVars.add(varName);
      continue;
    }
    for (const v of tsxPathVars) {
      if (new RegExp(`\\b${v}\\b`).test(rhs)) {
        tsxPathVars.add(varName);
        break;
      }
    }
  }

  const hits = [];
  const helperAlt = [...helperNames]
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const callRe = new RegExp(`\\b(?:${helperAlt})\\s*\\(`, "g");
  while ((m = callRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingCloseMasked(code, inString, openParen, "(", ")");
    if (closeParen < 0) continue;
    const args = code.slice(openParen + 1, closeParen);
    const firstArg = splitTopLevelByChar(args, ",")[0] ?? args;
    const evaluatedFirst = evalPathStringExpr(firstArg, stringVars);
    if (evaluatedFirst && isConcreteUiSourcePath(evaluatedFirst)) {
      hits.push({
        line: lineNumberAt(code, m.index),
        message: `UI test reads .tsx/.jsx source directly (${evaluatedFirst}) instead of compiling/rendering the real component`,
      });
      continue;
    }
    const litM = /["'`]([^"'`\n]*\.(?:tsx|jsx))["'`]/.exec(args);
    if (litM && isConcreteUiSourcePath(litM[1])) {
      hits.push({
        line: lineNumberAt(code, m.index),
        message: `UI test reads .tsx/.jsx source directly (${litM[1]}) instead of compiling/rendering the real component`,
      });
      continue;
    }
    for (const v of tsxPathVars) {
      if (new RegExp(`\\b${v}\\b`).test(args)) {
        hits.push({
          line: lineNumberAt(code, m.index),
          message: `UI test reads .tsx/.jsx source via variable "${v}" instead of compiling/rendering the real component`,
        });
        break;
      }
    }
  }

  return hits;
}

function detectTautologiesAndEmptyBlocks(rel, code, inString, stripped) {
  const hits = [];
  const tautPatterns = [
    /\bassert(?:\.ok)?\s*\(\s*(?:true|1|!false)\s*(?:,|\))/g,
    /\bassert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)\s*\(\s*(?:(true|false|null|undefined)\s*,\s*\1\s*(?:,|\))|(-?\d+(?:\.\d+)?)\s*,\s*\2\s*(?:,|\))|(["'`])([^"'`\n\\]*)\3\s*,\s*\3\4\3\s*(?:,|\))|\{\s*\}\s*,\s*\{\s*\}\s*(?:,|\))|\[\s*\]\s*,\s*\[\s*\]\s*(?:,|\)))/g,
    /\bexpect\s*\(\s*(?:(true|false|null|undefined)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)|(-?\d+(?:\.\d+)?)\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\s*\(\s*\2\s*\)|(["'`])([^"'`\n\\]*)\3\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\s*\(\s*\3\4\3\s*\)|\{\s*\}\s*\)\s*\.(?:toEqual|toStrictEqual)\s*\(\s*\{\s*\}\s*\)|\[\s*\]\s*\)\s*\.(?:toEqual|toStrictEqual)\s*\(\s*\[\s*\]\s*\)|true\s*\)\s*\.toBeTruthy\s*\(\s*\)|false\s*\)\s*\.toBeFalsy\s*\(\s*\))/g,
  ];
  for (const re of tautPatterns) {
    let m;
    while ((m = re.exec(code)) !== null) {
      if (inString[m.index]) continue;
      hits.push({
        line: lineNumberAt(code, m.index),
        message: `Tautological constant assertion detected: ${m[0].trim()}`,
      });
    }
  }

  const strictBlockScope =
    /^tests\//.test(rel) ||
    /(?:^|\/)(?:p0|safety)-[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel) ||
    !/^(?:tests|packages|apps)\//.test(rel);
  if (!strictBlockScope) return hits;

  const fnBodies = new Map();
  const fnDeclRe = /\b(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = fnDeclRe.exec(stripped)) !== null) {
    const name = m[1];
    const parenClose = findMatchingCloseStripped(stripped, m.index + m[0].length - 1, "(", ")");
    if (parenClose < 0) continue;
    const braceOpen = stripped.indexOf("{", parenClose);
    if (braceOpen < 0) continue;
    const braceClose = findMatchingCloseStripped(stripped, braceOpen, "{", "}");
    if (braceClose < 0) continue;
    fnBodies.set(name, `${fnBodies.get(name) ?? ""}\n${stripped.slice(braceOpen, braceClose + 1)}`);
  }
  const arrowConstRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>\s*/g;
  while ((m = arrowConstRe.exec(stripped)) !== null) {
    const name = m[1];
    const bodyStart = m.index + m[0].length;
    let body = "";
    if (stripped[bodyStart] === "{") {
      const close = findMatchingCloseStripped(stripped, bodyStart, "{", "}");
      if (close > bodyStart) body = stripped.slice(bodyStart, close + 1);
    } else {
      const semi = stripped.indexOf(";", bodyStart);
      body = semi > bodyStart ? stripped.slice(bodyStart, semi) : stripped.slice(bodyStart, bodyStart + 200);
    }
    if (body) fnBodies.set(name, `${fnBodies.get(name) ?? ""}\n${body}`);
  }

  const reachesAssert = new Set();
  for (const [name, body] of fnBodies) {
    if (/\b(?:assert|expect)\b/.test(body)) reachesAssert.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, body] of fnBodies) {
      if (reachesAssert.has(name)) continue;
      for (const target of reachesAssert) {
        if (new RegExp(`\\b${target}\\s*\\(`).test(body)) {
          reachesAssert.add(name);
          changed = true;
          break;
        }
      }
    }
  }

  const importedAssertHelperRe = /\b(?:assert[A-Z]\w*|expect[A-Z]\w*)\s*\(/;
  const testCallRe = /\b(?:test|it)\s*\(/g;
  while ((m = testCallRe.exec(stripped)) !== null) {
    const before = stripped.slice(Math.max(0, m.index - 20), m.index);
    if (/\bfunction\s+$/.test(before)) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = findMatchingCloseStripped(stripped, openParen, "(", ")");
    if (closeParen < 0) continue;
    const callText = stripped.slice(openParen + 1, closeParen);
    const arrowIdx = callText.indexOf("=>");
    const fnIdx = callText.search(/\bfunction\b/);
    if (arrowIdx < 0 && fnIdx < 0) continue;
    // Skip method calls like regex.test(...) (which have no callback) while still inspecting t.test("...", () => {})
    const cbStart = arrowIdx >= 0 ? arrowIdx + 2 : callText.indexOf("{", fnIdx);
    if (cbStart < 0) continue;
    const cbBody = callText.slice(cbStart);
    if (/\b(?:assert|expect)\b/.test(cbBody)) continue;
    if (/\b\w+\.(?:test|skip)\s*\(/.test(cbBody)) continue;
    if (importedAssertHelperRe.test(cbBody)) continue;
    let callsAssertHelper = false;
    for (const helper of reachesAssert) {
      if (new RegExp(`\\b${helper}\\s*\\(`).test(cbBody)) {
        callsAssertHelper = true;
        break;
      }
    }
    if (!callsAssertHelper) {
      hits.push({
        line: lineNumberAt(stripped, m.index),
        message: "Individual test()/it() block contains no assert/expect statements",
      });
    }
  }

  return hits;
}

/**
 * Extracts all canonical RPC method string keys declared in `export interface RpcMethods { ... }`
 * from `packages/protocol/src/index.ts`.
 */
export function extractProtocolRpcMethods(protocolSource) {
  const { code, inString } = stripJsCommentsWithMask(protocolSource);
  const declRe = /\bexport\s+interface\s+RpcMethods\s*\{/g;
  const match = declRe.exec(code);
  if (!match) return new Set();
  const openBrace = match.index + match[0].length - 1;
  const closeBrace = findMatchingCloseMasked(code, inString, openBrace, "{", "}");
  if (closeBrace < 0) return new Set();

  const methods = new Set();
  let depth = 0;
  for (let i = openBrace; i <= closeBrace; i += 1) {
    if (!inString[i]) {
      if (code[i] === "{") depth += 1;
      else if (code[i] === "}") depth -= 1;
      continue;
    }
    if (depth === 1 && (code[i] === '"' || code[i] === "'")) {
      const m = /^["']([a-z][a-z0-9_.-]*)["']\s*:/i.exec(code.slice(i));
      if (m) {
        methods.add(m[1]);
        i += m[0].length - 1;
      }
    }
  }
  return methods;
}

/**
 * Extracts string literals from `new Set([ ... ])` declarations in a TS/JS source file,
 * resolving local `...OTHER_SET` spreads defined in the same file.
 */
export function extractWebRtcRpcMethodSets(source, targetSetNames) {
  const { code, inString } = stripJsCommentsWithMask(source);
  const rawSets = new Map();
  const setDeclRe = /\b(?:export\s+)?const\s+([A-Z0-9_]+)\s*(?::[^=]+)?=\s*new\s+Set(?:<[^>]*>)?\s*\(\s*\[/g;
  let m;
  while ((m = setDeclRe.exec(code)) !== null) {
    if (inString[m.index]) continue;
    const setName = m[1];
    const openBracket = m.index + m[0].length - 1;
    const closeBracket = findMatchingCloseMasked(code, inString, openBracket, "[", "]");
    if (closeBracket < 0) continue;
    const body = code.slice(openBracket + 1, closeBracket);
    const items = [];
    const spreads = [];
    const strRe = /["']([^"'\n]+)["']/g;
    let sm;
    while ((sm = strRe.exec(body)) !== null) {
      items.push({
        method: sm[1],
        line: lineNumberAt(code, openBracket + 1 + sm.index),
      });
    }
    const spreadRe = /\.\.\.([A-Z0-9_]+)/g;
    while ((sm = spreadRe.exec(body)) !== null) {
      spreads.push(sm[1]);
    }
    rawSets.set(setName, { items, spreads, line: lineNumberAt(code, m.index) });
  }

  const resolved = new Map();
  const resolveSet = (name, visiting = new Set()) => {
    if (resolved.has(name)) return resolved.get(name);
    const entry = rawSets.get(name);
    if (!entry || visiting.has(name)) return [];
    visiting.add(name);
    const all = [];
    for (const spreadName of entry.spreads) {
      for (const item of resolveSet(spreadName, visiting)) {
        all.push(item);
      }
    }
    for (const item of entry.items) all.push(item);
    resolved.set(name, all);
    return all;
  };

  const out = {};
  for (const name of targetSetNames) {
    if (rawSets.has(name)) {
      out[name] = resolveSet(name);
    }
  }
  return out;
}

/**
 * Cross-checks Hostd `WEBRTC_CONTROL_RPC_METHODS` and Desktop `WEBRTC_FAST_LANE_METHODS`
 * (plus interactive/long WebRTC RPC sets) against canonical `RpcMethods` in
 * `packages/protocol/src/index.ts`. Any unknown/fabricated RPC name hard-fails with
 * rule `anti-fake-protocol-rpc`.
 */
export function scanProtocolRpcParity(options = {}) {
  const {
    rootDir = REPO_ROOT,
    protocolFile,
    hostdWebrtcFile,
    desktopDirectFile,
  } = options;

  const isRealRepo = resolve(rootDir) === resolve(REPO_ROOT);
  const candidateProto = protocolFile ?? join(rootDir, "packages/protocol/src/index.ts");
  const resolvedProto = existsSync(candidateProto)
    ? candidateProto
    : join(REPO_ROOT, "packages/protocol/src/index.ts");

  const violations = [];
  if (!existsSync(resolvedProto)) {
    violations.push({
      file: toPosixPath(relative(rootDir, candidateProto) || candidateProto),
      line: 1,
      rule: "anti-fake-protocol-rpc",
      message: "Protocol SSOT file packages/protocol/src/index.ts not found",
    });
    return { protocolMethodCount: 0, checkedSets: [], violations };
  }

  const protocolMethods = extractProtocolRpcMethods(readFileSync(resolvedProto, "utf8"));
  if (protocolMethods.size === 0) {
    violations.push({
      file: "packages/protocol/src/index.ts",
      line: 1,
      rule: "anti-fake-protocol-rpc",
      message: "Failed to parse any canonical RPC methods from export interface RpcMethods",
    });
    return { protocolMethodCount: 0, checkedSets: [], violations };
  }

  const targets = [
    {
      abs: hostdWebrtcFile ?? join(rootDir, "apps/hostd/src/webrtc.ts"),
      defaultRel: "apps/hostd/src/webrtc.ts",
      sets: ["WEBRTC_CONTROL_RPC_METHODS"],
    },
    {
      abs: desktopDirectFile ?? join(rootDir, "apps/desktop/src/lib/direct.ts"),
      defaultRel: "apps/desktop/src/lib/direct.ts",
      sets: [
        "WEBRTC_FAST_LANE_METHODS",
        "WEBRTC_INTERACTIVE_INPUT_METHODS",
        "WEBRTC_LONG_SERVER_METHODS",
      ],
    },
  ];

  const checkedSets = [];
  for (const target of targets) {
    if (!existsSync(target.abs)) {
      if (isRealRepo || hostdWebrtcFile || desktopDirectFile) {
        if ((target.defaultRel.includes("webrtc") && (isRealRepo || hostdWebrtcFile)) ||
            (target.defaultRel.includes("direct") && (isRealRepo || desktopDirectFile))) {
          violations.push({
            file: target.defaultRel,
            line: 1,
            rule: "anti-fake-protocol-rpc",
            message: `Missing WebRTC RPC registry file: ${target.defaultRel}`,
          });
        }
      }
      continue;
    }

    const rel = target.abs.startsWith(`${resolve(rootDir)}/`)
      ? toPosixPath(target.abs.slice(resolve(rootDir).length + 1))
      : target.defaultRel;
    const src = readFileSync(target.abs, "utf8");
    const extracted = extractWebRtcRpcMethodSets(src, target.sets);

    for (const setName of target.sets) {
      const entries = extracted[setName];
      if (!entries) {
        if (setName === "WEBRTC_CONTROL_RPC_METHODS" || setName === "WEBRTC_FAST_LANE_METHODS") {
          violations.push({
            file: rel,
            line: 1,
            rule: "anti-fake-protocol-rpc",
            setName,
            message: `Expected RPC method set "${setName}" not found in ${rel}`,
          });
        }
        continue;
      }
      checkedSets.push({ file: rel, setName, count: entries.length });
      if (entries.length === 0) {
        violations.push({
          file: rel,
          line: 1,
          rule: "anti-fake-protocol-rpc",
          setName,
          message: `RPC method set "${setName}" in ${rel} is unexpectedly empty`,
        });
        continue;
      }
      for (const { method, line } of entries) {
        if (!protocolMethods.has(method)) {
          violations.push({
            file: rel,
            line,
            rule: "anti-fake-protocol-rpc",
            method,
            setName,
            message: `Non-protocol / fabricated RPC method "${method}" in ${setName} does not exist in packages/protocol/src/index.ts RpcMethods`,
          });
        }
      }
    }
  }

  return {
    protocolMethodCount: protocolMethods.size,
    checkedSets,
    violations,
  };
}

/**
 * Audits a single test file's content against all static anti-fake & anti-flake rules.
 * Exported for isolated negative poison testing as well as full repo scans.
 */
export function auditTestFileContent(rel, content, options = {}) {
  const { ignoreAllowlist = false } = options;
  const normalizedRel = toPosixPath(rel);
  const violations = [];
  const advisories = [];

  const onlyRe = /\b(?:test|it|describe)\.only\s*\(/;
  const assertRe = /\b(?:assert|expect)\b/;
  const mathRandomRe = /\bMath\.random\s*\(/;
  const processExitZeroRe = /\bprocess\.exit\s*\(\s*0\s*\)/;
  const strictSafetyScopeRe = /^tests\/|(?:^|\/)safety-[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i;

  const stripped = stripJsCommentsAndStrings(content);
  const { code: commentFree, inString } = stripJsCommentsWithMask(content);
  const inStrictScope = strictSafetyScopeRe.test(normalizedRel);
  const lines = stripped.split("\n");

  if (!assertRe.test(stripped)) {
    violations.push({
      file: normalizedRel,
      line: 1,
      rule: "assertion-free-test",
      message: "Test file contains no assert/expect statements",
    });
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNum = idx + 1;

    if (onlyRe.test(line)) {
      violations.push({
        file: normalizedRel,
        line: lineNum,
        rule: "focused-test-only",
        message: "Committed .only() skips sibling tests",
      });
    }

    if (inStrictScope && processExitZeroRe.test(line)) {
      violations.push({
        file: normalizedRel,
        line: lineNum,
        rule: "early-process-exit",
        message: "process.exit(0) in safety/root test can mask unexecuted tests",
      });
    }

    if (mathRandomRe.test(line)) {
      if (inStrictScope) {
        violations.push({
          file: normalizedRel,
          line: lineNum,
          rule: "unseeded-math-random",
          message: "Use a deterministic seeded PRNG instead of Math.random() in safety/root tests",
        });
      } else {
        advisories.push({
          file: normalizedRel,
          line: lineNum,
          rule: "legacy-math-random",
          message: "Legacy test uses Math.random() (prefer seeded PRNG on edits)",
        });
      }
    }
  }

  // Rule 1: anti-fake-dynamic-fs-evasion
  const { concatHits, indirectHits } = detectDynamicFsEvasion(commentFree, inString);
  for (const h of concatHits) {
    violations.push({
      file: normalizedRel,
      line: h.line,
      rule: "anti-fake-dynamic-fs-evasion",
      message: h.message,
    });
  }
  const triggeredLegacyDynFs = indirectHits.length > 0;
  if (triggeredLegacyDynFs && (ignoreAllowlist || !LEGACY_DYNAMIC_FS_ALLOWLIST.has(normalizedRel))) {
    for (const h of indirectHits) {
      violations.push({
        file: normalizedRel,
        line: h.line,
        rule: "anti-fake-dynamic-fs-evasion",
        message: h.message,
      });
    }
  }

  // Rule 2: anti-fake-ui-source-grep
  const uiGrepHits = detectUiSourceGrep(normalizedRel, commentFree, inString);
  const triggeredLegacyUiGrep = uiGrepHits.length > 0;
  if (triggeredLegacyUiGrep && (ignoreAllowlist || !LEGACY_UI_SOURCE_GREP_ALLOWLIST.has(normalizedRel))) {
    for (const h of uiGrepHits) {
      violations.push({
        file: normalizedRel,
        line: h.line,
        rule: "anti-fake-ui-source-grep",
        message: h.message,
      });
    }
  }

  // Rule 3: anti-fake-tautology (global tautology + per-test empty block check)
  const tautHits = detectTautologiesAndEmptyBlocks(normalizedRel, commentFree, inString, stripped);
  for (const h of tautHits) {
    violations.push({
      file: normalizedRel,
      line: h.line,
      rule: "anti-fake-tautology",
      message: h.message,
    });
  }

  return {
    violations,
    advisories,
    triggeredLegacyDynFs,
    triggeredLegacyUiGrep,
  };
}

/**
 * Static anti-fake / anti-flake audit over test files (+ WebRTC protocol RPC parity).
 *
 * Supports optional `{ files, rootDir }` for isolated negative poison testing.
 *
 * Hard failures:
 *   - Focused `.only(` calls (`test.only`, `it.only`, `describe.only`) anywhere
 *   - Assertion-free test files (no `assert` or `expect` calls)
 *   - Unseeded `Math.random()` or `process.exit(0)` inside `tests/**` or `safety-*.test.*`
 *   - `anti-fake-dynamic-fs-evasion`: dynamic import/require smuggling of `node:fs` / `fs`
 *   - `anti-fake-ui-source-grep`: UI tests reading `.tsx`/`.jsx` source text directly
 *   - `anti-fake-tautology`: tautological constant assertions & empty `test()`/`it()` shells
 *   - `anti-fake-protocol-rpc`: fabricated WebRTC RPC method names missing from protocol SSOT
 */
const INERT_LITERAL_RE = /^(?:0x[0-9a-f]+|0b[01]+|0o[0-7]+|-?\d+(?:\.\d+)?|undefined|null|true|false|["'][^"'\n\\]*["']|`[^`\n\\$]*`)$/i;
const DEAD_IDENT_OR_MEMBER_RE =
  /^([A-Za-z_$][A-Za-z0-9_$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][A-Za-z0-9_$]*)*)(?:\s*!)?(?:\s+(?:as|satisfies)\s+[A-Za-z_$][\w$.<>,\s|&[\]]*)?$/;
const VOID_EXPR_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "yield",
  "await",
  "case",
  "typeof",
  "delete",
  "void",
  "in",
  "of",
  "new",
]);

const DOM_REFLOW_MEMBER_RE = /\.(?:offsetWidth|offsetHeight|offsetTop|offsetLeft|clientWidth|clientHeight|scrollWidth|scrollHeight|scrollTop|scrollLeft)$/;

function analyzeDeadVoidExpr(expr, depth = 0) {
  if (depth > 8) return { isDead: false, hasIdent: false, label: "" };
  const unwrapped = stripBalancedOuterParens(expr);
  if (!unwrapped) return { isDead: false, hasIdent: false, label: "" };
  if (INERT_LITERAL_RE.test(unwrapped)) {
    return { isDead: true, hasIdent: false, label: "" };
  }
  const identM = DEAD_IDENT_OR_MEMBER_RE.exec(unwrapped);
  if (identM) {
    const ident = identM[1].replace(/\s+/g, "");
    if (ident === "undefined" || ident === "null" || ident === "true" || ident === "false") {
      return { isDead: true, hasIdent: false, label: "" };
    }
    // Allow intentional DOM layout reflow triggers such as `void el.offsetWidth;` at top level
    if (depth === 0 && DOM_REFLOW_MEMBER_RE.test(ident)) {
      return { isDead: false, hasIdent: false, label: "" };
    }
    return { isDead: true, hasIdent: true, label: ident };
  }
  // Sequence expression: `void (0, dead);`, `void (0, obj.p);`, `void (fn(), dead);`, `void (a, b);`
  const seqParts = splitTopLevelByChar(unwrapped, ",");
  if (seqParts.length >= 2) {
    let allDead = true;
    let anyIdent = false;
    const labels = [];
    for (const part of seqParts) {
      const sub = analyzeDeadVoidExpr(part, depth + 1);
      if (!sub.isDead) {
        allDead = false;
      } else if (sub.hasIdent) {
        anyIdent = true;
        if (sub.label) labels.push(sub.label);
      }
    }
    if (allDead && anyIdent) {
      return { isDead: true, hasIdent: true, label: labels.join(", ") };
    }
    // Also catch sequence expressions whose trailing discarded item is an inert identifier/member (`void (fn(), x);`)
    const tail = analyzeDeadVoidExpr(seqParts[seqParts.length - 1], depth + 1);
    if (tail.isDead && tail.hasIdent) {
      return { isDead: true, hasIdent: true, label: tail.label };
    }
    return { isDead: false, hasIdent: false, label: "" };
  }
  // Inert array discard: `void [a, b];`
  if (unwrapped.startsWith("[") && unwrapped.endsWith("]")) {
    const elems = splitTopLevelByChar(unwrapped.slice(1, -1), ",").filter((e) => e.trim().length > 0);
    if (elems.length > 0) {
      let anyIdent = false;
      const labels = [];
      for (const el of elems) {
        const sub = analyzeDeadVoidExpr(el, depth + 1);
        if (!sub.isDead) return { isDead: false, hasIdent: false, label: "" };
        if (sub.hasIdent) {
          anyIdent = true;
          if (sub.label) labels.push(sub.label);
        }
      }
      return { isDead: anyIdent, hasIdent: anyIdent, label: labels.join(", ") };
    }
  }
  // Inert object discard: `void { dead };` or `void { a, b: dead };`
  if (unwrapped.startsWith("{") && unwrapped.endsWith("}")) {
    const props = splitTopLevelByChar(unwrapped.slice(1, -1), ",").filter((e) => e.trim().length > 0);
    if (props.length > 0) {
      let anyIdent = false;
      const labels = [];
      for (const prop of props) {
        const colonIdx = prop.indexOf(":");
        const valExpr = colonIdx >= 0 ? prop.slice(colonIdx + 1) : prop;
        const sub = analyzeDeadVoidExpr(valExpr, depth + 1);
        if (!sub.isDead) return { isDead: false, hasIdent: false, label: "" };
        if (sub.hasIdent) {
          anyIdent = true;
          if (sub.label) labels.push(sub.label);
        }
      }
      return { isDead: anyIdent, hasIdent: anyIdent, label: labels.join(", ") };
    }
  }
  return { isDead: false, hasIdent: false, label: "" };
}

/**
 * Detects standalone dead-code compiler-silencing statements (`void x;`, `void(x);`, `void((x));`,
 * `(void x);`, `void(\n x\n);`, `void(fn(), x);`, `void(0, obj.p);`, `{ void x; }`, `void x; return 1;`,
 * `void [a, b];`, `void { a };`) while strictly allowing legitimate `void fn(...)`, `void obj.m(...)`,
 * `void (async () => ...)()`, `void (0, fn)()`, `void await ...`, `void 0;`, and value-position `void 0`.
 */
function detectDeadVoidIdentifiers(commentFree, inString) {
  const hits = [];
  const voidKwRe = /\bvoid\b/g;
  let m;
  while ((m = voidKwRe.exec(commentFree)) !== null) {
    const kwStart = m.index;
    const kwEnd = kwStart + 4;
    if (inString[kwStart]) continue;

    // Must be followed by whitespace or `(` (e.g. `void x`, `void(x)`, `void (\n x\n)`)
    const nextCh = commentFree[kwEnd];
    if (!nextCh || !/[\s(]/.test(nextCh)) continue;

    // Skip TypeScript return/generic/property type annotations such as `: void`, `<void>`, `Promise<void>`
    // Walk backward across optional whitespace and outer statement-wrapping `(` such as `(void x);`
    let back = kwStart - 1;
    let wrappedParens = 0;
    while (back >= 0) {
      while (back >= 0 && /[ \t]/.test(commentFree[back])) back -= 1;
      if (back >= 0 && commentFree[back] === "(" && !inString[back]) {
        wrappedParens += 1;
        back -= 1;
        continue;
      }
      break;
    }
    while (back >= 0 && /\s/.test(commentFree[back])) back -= 1;

    if (back >= 0) {
      const prevCh = commentFree[back];
      // Property access `obj.void` or non-statement expression operators (`=`, `:`, `?`, `,`, `(`, `[`, `+`, etc.)
      if (prevCh === "." || prevCh === ":" || prevCh === "=" || prevCh === "?" || prevCh === "," || prevCh === "[" || prevCh === "+" || prevCh === "-" || prevCh === "*" || prevCh === "/" || prevCh === "%" || prevCh === "&" || prevCh === "|" || prevCh === "!" || prevCh === "~" || prevCh === "<" || prevCh === ">") {
        continue;
      }
      if (/[A-Za-z0-9_$]/.test(prevCh)) {
        let wordStart = back;
        while (wordStart > 0 && /[A-Za-z0-9_$]/.test(commentFree[wordStart - 1])) wordStart -= 1;
        const prevWord = commentFree.slice(wordStart, back + 1);
        if (VOID_EXPR_PRECEDING_KEYWORDS.has(prevWord)) continue;
        // Also reject `function foo(): void` or identifier before `void` unless separated by newline
        const between = commentFree.slice(back + 1, kwStart);
        if (!between.includes("\n")) continue;
      }
      if (prevCh !== ";" && prevCh !== "{" && prevCh !== "}" && prevCh !== ")" && !/[A-Za-z0-9_$]/.test(prevCh)) {
        continue;
      }
    }

    // Extract the full operand expression across balanced parens/brackets/braces & newlines
    let pos = kwEnd;
    while (pos < commentFree.length && /\s/.test(commentFree[pos])) pos += 1;
    const exprStart = pos;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let exprEnd = pos;
    let closedWrap = 0;
    let terminatedByExprContext = false;

    while (pos < commentFree.length) {
      const ch = commentFree[pos];
      if (!inString[pos]) {
        if (ch === "(") paren += 1;
        else if (ch === ")") {
          if (paren === 0) {
            if (wrappedParens > 0) {
              exprEnd = pos;
              let afterPos = pos;
              while (afterPos < commentFree.length && closedWrap < wrappedParens) {
                while (afterPos < commentFree.length && /\s/.test(commentFree[afterPos])) afterPos += 1;
                if (commentFree[afterPos] === ")" && !inString[afterPos]) {
                  closedWrap += 1;
                  afterPos += 1;
                } else {
                  break;
                }
              }
              while (afterPos < commentFree.length && /[ \t]/.test(commentFree[afterPos])) afterPos += 1;
              const trailing = commentFree[afterPos];
              // If `(void x)` is used inside a larger expression like `(void x) || y` or `(void x), y`, skip
              if (trailing && trailing !== ";" && trailing !== "\n" && trailing !== "}") {
                terminatedByExprContext = true;
              }
              break;
            }
            // Unmatched `)` means `void ...` was inside an outer call/condition expression like `foo(void x)`
            terminatedByExprContext = true;
            break;
          }
          paren -= 1;
        } else if (ch === "[") bracket += 1;
        else if (ch === "]") {
          if (bracket === 0) {
            terminatedByExprContext = true;
            break;
          }
          bracket -= 1;
        } else if (ch === "{") brace += 1;
        else if (ch === "}") {
          if (brace === 0 && paren === 0 && bracket === 0) {
            exprEnd = pos;
            break;
          }
          brace = Math.max(0, brace - 1);
        } else if (ch === ";" && paren === 0 && bracket === 0 && brace === 0) {
          exprEnd = pos;
          break;
        } else if (ch === "\n" && paren === 0 && bracket === 0 && brace === 0) {
          const rest = commentFree.slice(pos + 1).trimStart();
          if (!/^(?:\.|\?\.|\(|\[|as\b|satisfies\b)/.test(rest)) {
            exprEnd = pos;
            break;
          }
        }
      }
      pos += 1;
      exprEnd = pos;
    }

    if (terminatedByExprContext) continue;
    if (wrappedParens > 0 && closedWrap !== wrappedParens) continue;

    const rawExpr = commentFree.slice(exprStart, exprEnd).trim();
    if (!rawExpr) continue;
    const verdict = analyzeDeadVoidExpr(rawExpr);
    if (!verdict.isDead || !verdict.hasIdent) continue;
    const displayStmt = wrappedParens > 0 ? `(void ${rawExpr})` : `void ${rawExpr}`;
    hits.push({
      line: lineNumberAt(commentFree, kwStart),
      identifier: verdict.label || rawExpr,
      message: `Standalone dead-code silencer "${displayStmt};" is forbidden (wire real UI/runtime behavior or delete unused code; valid async discards like "void fn()" remain allowed)`,
    });
  }
  return hits;
}

export function auditDeadVoidIdentifiers(rel, content, options = {}) {
  const { ignoreAllowlist = false } = options;
  const normalizedRel = toPosixPath(rel);
  const { code: commentFree, inString } = stripJsCommentsWithMask(content);
  const hits = detectDeadVoidIdentifiers(commentFree, inString);
  const allowedCount = ignoreAllowlist ? 0 : (LEGACY_DEAD_VOID_COUNTS.get(normalizedRel) ?? 0);
  const violations = [];
  if (hits.length > allowedCount) {
    for (const h of hits) {
      violations.push({
        file: normalizedRel,
        line: h.line,
        rule: "anti-fake-void-dead-identifier",
        message: h.message,
      });
    }
  }
  return { hits, allowedCount, violations };
}

export function scanDeadVoidIdentifiers(options = {}) {
  const { files, rootDir = REPO_ROOT } = options;
  const resolvedRoot = resolve(rootDir);
  const isRealRepo = resolvedRoot === resolve(REPO_ROOT) && !files;

  const targetFiles = [];
  const seenAbs = new Set();

  const shouldIncludeCodeFile = (abs, rel) => {
    if (!/\.[cm]?[jt]sx?$/i.test(abs)) return false;
    if (rel.includes("/dist/") || rel.includes("/rawfile/") || rel.includes("/node_modules/")) return false;
    return true;
  };

  if (Array.isArray(files)) {
    for (const entry of files) {
      const abs =
        typeof entry === "string"
          ? isAbsolute(entry)
            ? resolve(entry)
            : resolve(resolvedRoot, entry)
          : resolve(entry.abs);
      const rel =
        typeof entry === "object" && entry.rel
          ? toPosixPath(entry.rel)
          : abs.startsWith(`${resolvedRoot}/`)
            ? toPosixPath(abs.slice(resolvedRoot.length + 1))
            : toPosixPath(abs);
      if (shouldIncludeCodeFile(abs, rel) && !seenAbs.has(abs)) {
        seenAbs.add(abs);
        targetFiles.push({ abs, rel });
      }
    }
  } else {
    const dirsToScan = isRealRepo
      ? [
          join(resolvedRoot, "apps"),
          join(resolvedRoot, "packages"),
          join(resolvedRoot, "scripts"),
          join(resolvedRoot, "tests"),
        ]
      : [resolvedRoot];
    for (const base of dirsToScan) {
      for (const abs of walkCodeFiles(base)) {
        const rel = toPosixPath(abs.slice(resolvedRoot.length + 1));
        if (shouldIncludeCodeFile(abs, rel) && !seenAbs.has(abs)) {
          seenAbs.add(abs);
          targetFiles.push({ abs, rel });
        }
      }
    }
  }
  targetFiles.sort((a, b) => a.rel.localeCompare(b.rel));

  const violations = [];
  const observedCounts = new Map();
  for (const { abs, rel } of targetFiles) {
    let content;
    try {
      content = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const res = auditDeadVoidIdentifiers(rel, content, { ignoreAllowlist: !isRealRepo });
    if (res.hits.length > 0) observedCounts.set(rel, res.hits.length);
    violations.push(...res.violations);
  }

  if (isRealRepo) {
    for (const [entry, expectedCount] of LEGACY_DEAD_VOID_COUNTS.entries()) {
      const abs = join(REPO_ROOT, entry);
      const actualCount = observedCounts.get(entry) ?? 0;
      if (!existsSync(abs) || actualCount < expectedCount) {
        violations.push({
          file: "scripts/verify/anti-fake-legacy-ratchet.json",
          line: 1,
          rule: "anti-fake-stale-allowlist",
          message: `Stale LEGACY_DEAD_VOID_COUNTS entry "${entry}" (ratchet=${expectedCount}, actual=${actualCount}) must be shrunk/removed`,
        });
      }
    }
  }

  return { scannedFiles: targetFiles.length, violations };
}

export function scanTestQuality(options = {}) {
  const { files, rootDir = REPO_ROOT } = options;
  const resolvedRoot = resolve(rootDir);
  const isRealRepo = resolvedRoot === resolve(REPO_ROOT) && !files;

  const testFiles = [];
  const seenAbs = new Set();
  const extraProtocolTargets = {};

  if (Array.isArray(files)) {
    for (const entry of files) {
      const abs =
        typeof entry === "string"
          ? isAbsolute(entry)
            ? resolve(entry)
            : resolve(resolvedRoot, entry)
          : resolve(entry.abs);
      const rel =
        typeof entry === "object" && entry.rel
          ? toPosixPath(entry.rel)
          : abs.startsWith(`${resolvedRoot}/`)
            ? toPosixPath(abs.slice(resolvedRoot.length + 1))
            : toPosixPath(abs);

      if (rel.endsWith("apps/hostd/src/webrtc.ts") || rel.endsWith("/webrtc.ts")) {
        extraProtocolTargets.hostdWebrtcFile = abs;
        continue;
      }
      if (rel.endsWith("apps/desktop/src/lib/direct.ts") || rel.endsWith("/direct.ts")) {
        extraProtocolTargets.desktopDirectFile = abs;
        continue;
      }
      if (!seenAbs.has(abs)) {
        seenAbs.add(abs);
        testFiles.push({ abs, rel });
      }
    }
  } else {
    const dirsToScan = [
      join(resolvedRoot, "tests"),
      join(resolvedRoot, "packages"),
      join(resolvedRoot, "apps"),
    ];
    for (const base of dirsToScan) {
      for (const abs of walkCodeFiles(base)) {
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(abs) && !seenAbs.has(abs)) {
          seenAbs.add(abs);
          const rel = toPosixPath(abs.slice(resolvedRoot.length + 1));
          testFiles.push({ abs, rel });
        }
      }
    }
    if (!isRealRepo) {
      for (const abs of walkCodeFiles(resolvedRoot)) {
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(abs) && !seenAbs.has(abs)) {
          seenAbs.add(abs);
          const rel = toPosixPath(abs.slice(resolvedRoot.length + 1));
          testFiles.push({ abs, rel });
        }
      }
    }
  }
  testFiles.sort((a, b) => a.rel.localeCompare(b.rel));

  const violations = [];
  const advisories = [];
  const seenLegacyDynFs = new Set();
  const seenLegacyUiGrep = new Set();

  for (const { abs, rel } of testFiles) {
    let content;
    try {
      content = readFileSync(abs, "utf8");
    } catch {
      continue;
    }

    const res = auditTestFileContent(rel, content);
    violations.push(...res.violations);
    advisories.push(...res.advisories);
    if (res.triggeredLegacyDynFs) seenLegacyDynFs.add(rel);
    if (res.triggeredLegacyUiGrep) seenLegacyUiGrep.add(rel);
  }

  // Enforce shrinking-only ratchet integrity on the real repo: every allowlisted entry must exist and still trigger.
  if (isRealRepo) {
    for (const entry of LEGACY_DYNAMIC_FS_ALLOWLIST) {
      const abs = join(REPO_ROOT, entry);
      if (!existsSync(abs) || !seenLegacyDynFs.has(entry)) {
        violations.push({
          file: "scripts/verify/anti-fake-legacy-ratchet.json",
          line: 1,
          rule: "anti-fake-stale-allowlist",
          message: `Stale LEGACY_DYNAMIC_FS_ALLOWLIST entry "${entry}" must be removed so the ratchet only shrinks`,
        });
      }
    }
    for (const entry of LEGACY_UI_SOURCE_GREP_ALLOWLIST) {
      const abs = join(REPO_ROOT, entry);
      if (!existsSync(abs) || !seenLegacyUiGrep.has(entry)) {
        violations.push({
          file: "scripts/verify/anti-fake-legacy-ratchet.json",
          line: 1,
          rule: "anti-fake-stale-allowlist",
          message: `Stale LEGACY_UI_SOURCE_GREP_ALLOWLIST entry "${entry}" must be removed so the ratchet only shrinks`,
        });
      }
    }
  }

  // Rule 5: anti-fake-void-dead-identifier (forbid standalone `void <id>;` silencers in src/test files)
  const deadVoidScan = scanDeadVoidIdentifiers({ files, rootDir: resolvedRoot });
  violations.push(...deadVoidScan.violations);

  // Rule 4: anti-fake-protocol-rpc cross-check whenever scanning the real repo or a rootDir/file set containing WebRTC RPC registries
  let protocolRpcParity = null;
  const hasRootWebrtcTargets =
    !files &&
    (isRealRepo ||
      existsSync(join(resolvedRoot, "apps/hostd/src/webrtc.ts")) ||
      existsSync(join(resolvedRoot, "apps/desktop/src/lib/direct.ts")));
  const hasExplicitWebrtcTargets =
    Boolean(extraProtocolTargets.hostdWebrtcFile || extraProtocolTargets.desktopDirectFile);

  if (hasRootWebrtcTargets || hasExplicitWebrtcTargets) {
    protocolRpcParity = scanProtocolRpcParity({
      rootDir: resolvedRoot,
      ...extraProtocolTargets,
    });
    violations.push(...protocolRpcParity.violations);
  }

  return {
    scannedTestFiles: testFiles.length,
    violations,
    advisories,
    protocolRpcParity,
  };
}

export function runHygiene(options = {}) {
  const { json = false } = options;

  const metrics = collectModuleMetrics();
  const leakScan = scanTrackedFilesForLeaks();
  const brandScan = scanBrandHygiene();
  const promptBudget = checkPromptBudgets();
  const testScripts = checkPackageTestScripts();
  const testQuality = scanTestQuality();
  const fileSizeRatchet = checkFileSizeRatchet();
  const bugLedger = collectBugLedger();

  const missingScripts = testScripts.filter((item) => !item.ok);
  const ok =
    leakScan.findings.length === 0 &&
    brandScan.findings.length === 0 &&
    promptBudget.violations.length === 0 &&
    missingScripts.length === 0 &&
    testQuality.violations.length === 0 &&
    fileSizeRatchet.violations.length === 0;
  const exitCode = ok ? 0 : 1;

  const totals = metrics.reduce(
    (acc, r) => ({
      srcFiles: acc.srcFiles + r.srcFiles,
      srcLines: acc.srcLines + r.srcLines,
      testFiles: acc.testFiles + r.testFiles,
      testLines: acc.testLines + r.testLines,
      inlineTests: acc.inlineTests + r.inlineTests,
    }),
    { srcFiles: 0, srcLines: 0, testFiles: 0, testLines: 0, inlineTests: 0 },
  );
  const totalRatio =
    totals.srcLines > 0 ? Number((totals.testLines / totals.srcLines).toFixed(4)) : null;

  const report = {
    suite: "verify:hygiene",
    ok,
    exitCode,
    metrics,
    totals: { ...totals, lineRatio: totalRatio },
    bugLedger,
    testQuality: {
      scannedTestFiles: testQuality.scannedTestFiles,
      violationCount: testQuality.violations.length,
      advisoryCount: testQuality.advisories.length,
      violations: testQuality.violations,
      advisories: testQuality.advisories,
      protocolRpcParity: testQuality.protocolRpcParity,
    },
    leakScan: {
      scannedFiles: leakScan.scannedFiles,
      findingCount: leakScan.findings.length,
      findings: leakScan.findings,
    },
    brandScan: {
      scannedFiles: brandScan.scannedFiles,
      findingCount: brandScan.findings.length,
      findings: brandScan.findings,
    },
    fileSizeRatchet: {
      maxNewFileLines: fileSizeRatchet.maxNewFileLines,
      scannedFiles: fileSizeRatchet.scannedFiles,
      ratchetedCount: fileSizeRatchet.ratchetedCount,
      violationCount: fileSizeRatchet.violations.length,
      violations: fileSizeRatchet.violations,
    },
    promptBudget: {
      ok: promptBudget.ok,
      violationCount: promptBudget.violations.length,
      checks: promptBudget.checks,
      violations: promptBudget.violations,
    },
    testScripts: {
      checkedPackages: testScripts.length,
      missingCount: missingScripts.length,
      packages: testScripts,
    },
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  }

  process.stdout.write("=== Module Source vs Test Ratio ===\n");
  const metricRows = metrics.map((r) => [
    r.module,
    String(r.srcFiles),
    String(r.srcLines),
    String(r.testFiles),
    String(r.testLines),
    r.inlineTests > 0 ? String(r.inlineTests) : "-",
    r.lineRatio === null ? "-" : `${(r.lineRatio * 100).toFixed(1)}%`,
  ]);
  metricRows.push([
    "TOTAL",
    String(totals.srcFiles),
    String(totals.srcLines),
    String(totals.testFiles),
    String(totals.testLines),
    totals.inlineTests > 0 ? String(totals.inlineTests) : "-",
    totalRatio === null ? "-" : `${(totalRatio * 100).toFixed(1)}%`,
  ]);
  process.stdout.write(
    `${formatTable(
      ["Module", "Src Files", "Src Lines", "Test Files", "Test Lines", "Inline #[test]", "Test/Src"],
      metricRows,
      ["left", "right", "right", "right", "right", "right", "right"],
    )}\n`,
  );

  process.stdout.write("\n=== Package Test Script Check ===\n");
  const scriptRows = testScripts.map((item) => [
    item.packageDir,
    String(item.testFileCount),
    item.ok ? "OK" : "FAIL",
    item.ok ? item.script : item.reason,
  ]);
  process.stdout.write(
    `${formatTable(
      ["Package", "Test Files", "Status", "Script / Reason"],
      scriptRows,
      ["left", "right", "left", "left"],
    )}\n`,
  );

  process.stdout.write(
    `\n=== Bug Ledger Summary (tests/bugs, read-only) ===\n`,
  );
  if (bugLedger.entries.length === 0 && bugLedger.ledgerDocs.length === 0) {
    process.stdout.write(
      "INFO: No recorded bug-repro suites under tests/bugs/ yet (run pr.mjs --bugs on demand once present).\n",
    );
  } else {
    process.stdout.write(
      `INFO: ${bugLedger.entries.length} repro test file(s), ${bugLedger.totalReproCases} recorded case(s), ${bugLedger.ledgerDocs.length} ledger doc(s). Run "node scripts/verify/pr.mjs --bugs-only" to observe current reproduction status.\n`,
    );
  }

  process.stdout.write(
    `\n=== Test Anti-Fake / Anti-Flake Audit (${testQuality.scannedTestFiles} test files) ===\n`,
  );
  if (testQuality.violations.length === 0) {
    const rpcCount = testQuality.protocolRpcParity?.protocolMethodCount ?? 0;
    const setCount = testQuality.protocolRpcParity?.checkedSets?.length ?? 0;
    process.stdout.write(
      `PASS: Zero .only(), assertion-free, tautology, dynamic-fs evasion, UI source-grep, or protocol-RPC parity violations (${rpcCount} canonical RPCs, ${setCount} WebRTC sets verified).\n`,
    );
  } else {
    process.stderr.write(
      `FAIL: ${testQuality.violations.length} test quality violation(s) detected:\n`,
    );
    for (const v of testQuality.violations) {
      process.stderr.write(`  x [${v.rule}] ${v.file}:${v.line} -- ${v.message}\n`);
    }
  }
  if (testQuality.advisories.length > 0) {
    process.stdout.write(
      `INFO: ${testQuality.advisories.length} legacy advisory note(s) (non-blocking).\n`,
    );
  }

  process.stdout.write(
    `\n=== Sensitive-Leak Scan (${leakScan.scannedFiles} tracked files) ===\n`,
  );
  if (leakScan.findings.length === 0) {
    process.stdout.write("PASS: No sensitive-leak patterns detected in tracked files.\n");
  } else {
    process.stderr.write(`FAIL: ${leakScan.findings.length} potential leak(s) detected:\n`);
    for (const f of leakScan.findings) {
      const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
      process.stderr.write(`  x [${f.rule}] ${loc} -- ${f.message}\n`);
    }
  }

  process.stdout.write(
    `\n=== Brand Purity Watchdog (${brandScan.scannedFiles} UI/prompt/release files) ===\n`,
  );
  if (brandScan.findings.length === 0) {
    process.stdout.write("PASS: Zero forbidden other-project / internal-API mentions in UI & release notes.\n");
  } else {
    process.stderr.write(`FAIL: ${brandScan.findings.length} brand-purity violation(s) detected:\n`);
    for (const f of brandScan.findings) {
      process.stderr.write(`  x [${f.ruleId}] ${f.file}:${f.line} -- ${f.label}: ${JSON.stringify(f.match)}\n`);
    }
  }

  process.stdout.write(
    `\n=== Source File Size Ratchet (${fileSizeRatchet.scannedFiles} production source files) ===\n`,
  );
  if (fileSizeRatchet.violations.length === 0) {
    process.stdout.write(
      `PASS: All ${fileSizeRatchet.scannedFiles} production source file(s) obey the <= ${fileSizeRatchet.maxNewFileLines}-line new-file cap and ${fileSizeRatchet.ratchetedCount} legacy ratchet cap(s).\n`,
    );
  } else {
    process.stderr.write(
      `FAIL: ${fileSizeRatchet.violations.length} file-size ratchet violation(s) detected:\n`,
    );
    for (const v of fileSizeRatchet.violations) {
      process.stderr.write(`  x [${v.rule}] ${v.file} (${v.lines} > ${v.cap}) -- ${v.message}\n`);
    }
  }

  process.stdout.write(
    `\n=== Prompt Byte Budget Gate (${promptBudget.checks.length} prompt targets) ===\n`,
  );
  if (promptBudget.violations.length === 0) {
    const summaryLine = promptBudget.checks.map((c) => `${c.id}=${c.bytes}/${c.maxBytes}B`).join(", ");
    process.stdout.write(`PASS: All assistant prompt byte budgets & framing checks satisfied (${summaryLine}).\n`);
  } else {
    process.stderr.write(`FAIL: ${promptBudget.violations.length} prompt budget/framing violation(s) detected:\n`);
    for (const v of promptBudget.violations) {
      process.stderr.write(`  x [${v.rule}] ${v.file} -- ${v.message}\n`);
    }
  }

  process.stdout.write(
    `\nHygiene Result: ${ok ? "PASS" : "FAIL"} (${leakScan.findings.length} leak finding(s), ${brandScan.findings.length} brand violation(s), ${missingScripts.length} package(s) missing runnable test script, ${testQuality.violations.length} test-quality violation(s), ${fileSizeRatchet.violations.length} file-size ratchet violation(s), ${promptBudget.violations.length} prompt-budget violation(s))\n`,
  );
  return report;
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  const { values } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  try {
    const report = runHygiene({ json: values.json });
    process.exit(report.exitCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({ suite: "verify:hygiene", ok: false, exitCode: 1, error: msg }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`[hygiene] ERROR: ${msg}\n`);
    }
    process.exit(1);
  }
}

if (isDirectRun(import.meta.url)) {
  main();
}
