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
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { scanBrandHygiene } from "./brand-hygiene-watchdog.mjs";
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

const HOME_PATH_RE = /(?:\/Users\/|\/home\/|C:\\Users\\)([A-Za-z0-9._-]+)/g;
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
 * Static anti-fake / anti-flake audit over test files.
 *
 * Hard failures:
 *   - Focused `.only(` calls (`test.only`, `it.only`, `describe.only`) anywhere
 *   - Assertion-free test files (no `assert` or `expect` calls)
 *   - Unseeded `Math.random()` or `process.exit(0)` inside `tests/**` or `safety-*.test.*`
 *
 * Advisories (non-failing visibility for legacy suites):
 *   - Legacy test files outside `tests/**` and `safety-*.test.*` calling `Math.random()`
 */
export function scanTestQuality() {
  const dirsToScan = [
    join(REPO_ROOT, "tests"),
    join(REPO_ROOT, "packages"),
    join(REPO_ROOT, "apps"),
  ];
  const testFiles = [];
  for (const base of dirsToScan) {
    for (const abs of walkCodeFiles(base)) {
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(abs)) {
        const rel = toPosixPath(abs.slice(REPO_ROOT.length + 1));
        testFiles.push({ abs, rel });
      }
    }
  }
  testFiles.sort((a, b) => a.rel.localeCompare(b.rel));

  const violations = [];
  const advisories = [];

  const onlyRe = /\b(?:test|it|describe)\.only\s*\(/;
  const assertRe = /\b(?:assert|expect)\b/;
  const mathRandomRe = /\bMath\.random\s*\(/;
  const processExitZeroRe = /\bprocess\.exit\s*\(\s*0\s*\)/;
  const strictSafetyScopeRe = /^tests\/|(?:^|\/)safety-[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i;

  for (const { abs, rel } of testFiles) {
    let content;
    try {
      content = readFileSync(abs, "utf8");
    } catch {
      continue;
    }

    const stripped = stripJsCommentsAndStrings(content);
    const inStrictScope = strictSafetyScopeRe.test(rel);
    const lines = stripped.split("\n");

    if (!assertRe.test(stripped)) {
      violations.push({
        file: rel,
        line: 1,
        rule: "assertion-free-test",
        message: "Test file contains no assert/expect statements",
      });
    }

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const lineNum = idx + 1;

      if (onlyRe.test(line)) {
        violations.push({
          file: rel,
          line: lineNum,
          rule: "focused-test-only",
          message: "Committed .only() skips sibling tests",
        });
      }

      if (inStrictScope && processExitZeroRe.test(line)) {
        violations.push({
          file: rel,
          line: lineNum,
          rule: "early-process-exit",
          message: "process.exit(0) in safety/root test can mask unexecuted tests",
        });
      }

      if (mathRandomRe.test(line)) {
        if (inStrictScope) {
          violations.push({
            file: rel,
            line: lineNum,
            rule: "unseeded-math-random",
            message: "Use a deterministic seeded PRNG instead of Math.random() in safety/root tests",
          });
        } else {
          advisories.push({
            file: rel,
            line: lineNum,
            rule: "legacy-math-random",
            message: "Legacy test uses Math.random() (prefer seeded PRNG on edits)",
          });
        }
      }
    }
  }

  return {
    scannedTestFiles: testFiles.length,
    violations,
    advisories,
  };
}

export function runHygiene(options = {}) {
  const { json = false } = options;

  const metrics = collectModuleMetrics();
  const leakScan = scanTrackedFilesForLeaks();
  const brandScan = scanBrandHygiene();
  const testScripts = checkPackageTestScripts();
  const testQuality = scanTestQuality();
  const bugLedger = collectBugLedger();

  const missingScripts = testScripts.filter((item) => !item.ok);
  const ok =
    leakScan.findings.length === 0 &&
    brandScan.findings.length === 0 &&
    missingScripts.length === 0 &&
    testQuality.violations.length === 0;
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
    process.stdout.write("PASS: Zero .only(), assertion-free, or strict anti-flake violations.\n");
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
    `\nHygiene Result: ${ok ? "PASS" : "FAIL"} (${leakScan.findings.length} leak finding(s), ${brandScan.findings.length} brand violation(s), ${missingScripts.length} package(s) missing runnable test script, ${testQuality.violations.length} test-quality violation(s))\n`,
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
