/**
 * Static, architecture, domain-contract, and AI-benchmark audits for D4, D5, D6, D7.
 *
 * Reuses canonical repository gates (`brand-hygiene-watchdog.mjs`,
 * `file-size-ratchet.mjs`, `hygiene.mjs`, `prompt-budget-gate.mjs`,
 * `run-benchmarks.mjs`) so the scorecard shares one source of truth with CI.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { scanBrandHygiene } from "../brand-hygiene-watchdog.mjs";
import {
  MAX_NEW_SOURCE_FILE_LINES,
  checkFileSizeRatchet,
  discoverProductionSourceFiles,
} from "../file-size-ratchet.mjs";
import {
  checkPackageTestScripts,
  scanTestQuality,
  scanTrackedFilesForLeaks,
} from "../hygiene.mjs";
import {
  REPO_ROOT,
  WORKSPACE_RESOLVE_HOOK_IMPORT,
  buildWorkspaceTestEnv,
  parseNodeTestSummary,
  toPosixPath,
} from "../lib.mjs";
import { checkPromptBudgets } from "../prompt-budget-gate.mjs";
import { REQUIRED_THEME_TOKENS } from "./chromeProbe.mjs";
import { round2 } from "./rubric.mjs";

const SKIP_DIRS = new Set(["node_modules", "dist", "target", "build", ".expo", ".git", ".hvigor", "oh_modules"]);
const DUP_SHINGLE_LINES = 5; // Minimum normalized consecutive lines to count as cross-platform logic duplication.
const DOMAIN_CONTRACT_TIMEOUT_MS = 45_000; // Per-suite timeout for D6 fast contracts.
const D7_SUITE_TIMEOUT_MS = 30_000; // Per-suite timeout for deterministic local D7 AI benchmarks.

/**
 * Repeatable, 100% local deterministic AI capability & Anti-Slop human-likeness benchmark
 * suites executed by default in `product-scorecard.mjs` so all 7/7 dimensions are truly measured.
 */
export const DETERMINISTIC_D7_SUITES = Object.freeze([
  {
    id: "human-factual-copy-and-commitments",
    title: "真实存储事实文案与零内部黑话外露 (Anti-Slop)",
    file: "tests/e2e/t077-human-factual-copy-and-commitments.bench.test.ts",
  },
  {
    id: "task-completion-lifecycle",
    title: "任务完成自动划掉全链路与 404 容错 (36 场景)",
    file: "tests/e2e/task-completion-lifecycle.bench.test.ts",
  },
  {
    id: "opencu-workflow",
    title: "OpenCU 多步桌面操控与急停权限容错",
    file: "tests/e2e/opencu-workflow.bench.test.ts",
  },
  {
    id: "assistant-deep-and-human",
    title: "私人助理 20+ 轮深执行 + 自办派活 + 拟人度基准",
    file: "tests/e2e/assistant-deep-execution-and-human-likeness.bench.test.ts",
  },
]);

const FORBIDDEN_NATIVE_CONTROL_RULES = [
  { id: "native-select", label: "native <select>/<option>", regex: /<(?:select|option)\b/ },
  {
    id: "native-input-control",
    label: 'native <input type="checkbox|radio|range|color|date">',
    regex: /<input\b[^>]*\btype\s*=\s*["'](?:checkbox|radio|range|color|date)["']/,
  },
  { id: "native-dialog-call", label: "window.confirm/alert/prompt", regex: /\bwindow\.(?:confirm|alert|prompt)\s*\(/ },
];

// Matches genuine Emoji presentation codepoints (UTS #51) and explicit VS16 emoji sequences
// without false-positiving on plain typographic arrows/bullets/copyright glyphs (©, ®, ™, ↔, ▶, ▪).
const PICTOGRAPHIC_EMOJI_RE = /(?:\p{Emoji_Presentation}|[\u{1F000}-\u{1FAFF}]|\p{Extended_Pictographic}\uFE0F)/u;

/**
 * Curated fast deterministic domain contract & security boundary suites for D6.
 * Covers protocol crypto/allowlist, SemVer/wire PBT, browser coords/ownership/auth
 * sandbox, hostd credential boundaries, dual-plane/lifecycle, and WebRTC RPC parity.
 */
export const DOMAIN_CONTRACT_SUITES = Object.freeze([
  {
    id: "protocol-wire-crypto",
    title: "协议线缆与 AEAD 加密安全",
    file: "packages/protocol/test/safety-wire-crypto.test.ts",
  },
  {
    id: "protocol-semver-pbt",
    title: "协议 SemVer / 行差分 / 斜杠防 ReDoS PBT",
    file: "tests/contracts/pbt-protocol-semver-wire.test.ts",
  },
  {
    id: "browser-sandbox-auth-pbt",
    title: "浏览器坐标 / 鉴权不可绕过 / 并发边界 PBT",
    file: "tests/contracts/pbt-browser-coords-ownership-auth.test.ts",
  },
  {
    id: "hostd-credential-boundaries",
    title: "Hostd 凭证隔离与端点脱敏边界",
    file: "apps/hostd/test/action-chain-credential-boundaries.test.ts",
  },
  {
    id: "dual-plane-client-lifecycle",
    title: "双平面状态收敛与客户端生命周期契约",
    file: "tests/contracts/client-lifecycle-properties.test.ts",
  },
  {
    id: "webrtc-rpc-allowlist-parity",
    title: "WebRTC RPC 协议白名单一致性",
    file: "tests/guardrails/webrtc-rpc-protocol-parity.test.ts",
  },
]);

function walkFiles(dir, extensions) {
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
        if (!SKIP_DIRS.has(entry.name)) stack.push(join(current, entry.name));
      } else if (entry.isFile()) {
        if (extensions.has(extname(entry.name).toLowerCase())) {
          results.push(join(current, entry.name));
        }
      }
    }
  }
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

/**
 * Scans CSS files for `@keyframes` blocks animating non-composited `background-position`.
 * Static `background-position` declarations (e.g., checkerboard tiles) are intentionally allowed.
 */
export function scanAnimatedBackgroundPositionKeyframes(rootDir = REPO_ROOT) {
  const stylesDir = join(rootDir, "apps", "desktop", "src", "styles");
  const cssFiles = walkFiles(stylesDir, new Set([".css"]));
  const findings = [];

  for (const abs of cssFiles) {
    const rel = toPosixPath(relative(rootDir, abs));
    const source = readFileSync(abs, "utf8");
    const lines = source.split("\n");
    let inKeyframes = false;
    let keyframeName = "";
    let braceDepth = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].replace(/\/\*.*?\*\//g, "");
      if (!inKeyframes) {
        const m = /@keyframes\s+([\w-]+)/.exec(line);
        if (m) {
          inKeyframes = true;
          keyframeName = m[1];
          braceDepth = 0;
        }
      }
      if (inKeyframes) {
        for (const ch of line) {
          if (ch === "{") braceDepth += 1;
          else if (ch === "}") braceDepth -= 1;
        }
        if (/\bbackground-position(?:-[xy])?\s*:/i.test(line)) {
          findings.push({ file: rel, line: i + 1, keyframe: keyframeName });
        }
        if (braceDepth <= 0 && line.includes("}")) {
          inKeyframes = false;
          keyframeName = "";
          braceDepth = 0;
        }
      }
    }
  }

  // Deduplicate by (file, keyframe) so one 0%/100% animation counts as one offending keyframe.
  const uniqueKeyframes = [];
  const seen = new Set();
  for (const f of findings) {
    const key = `${f.file}#${f.keyframe}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueKeyframes.push(f);
    }
  }
  return { scannedCssFiles: cssFiles.length, findings: uniqueKeyframes };
}

/**
 * Audits D4: UI component guardrails, zero-Emoji copy, brand purity, GPU animation
 * hygiene, and Light + Dark root CSS design token completeness.
 */
export function auditDesignAndBrand(rootDir = REPO_ROOT, runtimeThemeTokens = null) {
  const uiDirs = [join(rootDir, "apps", "desktop", "src"), join(rootDir, "apps", "mobile", "src")];
  const tsFiles = uiDirs.flatMap((dir) => walkFiles(dir, new Set([".ts", ".tsx"])));

  const nativeControlViolations = [];
  const emojiViolations = [];

  for (const abs of tsFiles) {
    const rel = toPosixPath(relative(rootDir, abs));
    const text = readFileSync(abs, "utf8");
    const lines = text.split("\n");
    const isDesktop = rel.startsWith("apps/desktop/src/");

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isDesktop) {
        for (const rule of FORBIDDEN_NATIVE_CONTROL_RULES) {
          if (rule.regex.test(line)) {
            nativeControlViolations.push({ file: rel, line: i + 1, rule: rule.id, label: rule.label });
          }
        }
      }

      // Skip pure comments, inline trailing comments (e.g. Unicode glyph docs), and regex literals.
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
      const codePart = trimmed.replace(/(?<!:)\/\/.*$/, "").trim();
      if (!codePart || /\bnew RegExp\b|\/[^/\n]*\\p\{/.test(codePart)) continue;
      if (PICTOGRAPHIC_EMOJI_RE.test(codePart)) {
        const match = codePart.match(PICTOGRAPHIC_EMOJI_RE);
        emojiViolations.push({ file: rel, line: i + 1, glyph: match?.[0] ?? "" });
      }
    }
  }

  const brandScan = scanBrandHygiene(rootDir);
  const gpuScan = scanAnimatedBackgroundPositionKeyframes(rootDir);

  // Check static tokens.css Light + Dark definitions AND runtime computed tokens when available.
  const tokensCssPath = join(rootDir, "apps", "desktop", "src", "styles", "tokens.css");
  const tokensCss = existsSync(tokensCssPath) ? readFileSync(tokensCssPath, "utf8") : "";
  const lightBlockMatch = /:root\[data-theme="light"\][^{]*\{([\s\S]*?)\n\}/.exec(tokensCss);
  const darkBlockMatch = /:root\[data-theme="dark"\][^{]*\{([\s\S]*?)\n\}/.exec(tokensCss);
  const lightCssText = lightBlockMatch?.[1] ?? "";
  const darkCssText = darkBlockMatch?.[1] ?? "";

  let tokenChecksTotal = REQUIRED_THEME_TOKENS.length * 2;
  let tokenChecksPassed = 0;
  const missingTokens = [];

  for (const token of REQUIRED_THEME_TOKENS) {
    const tokenRe = new RegExp(`(?:^|\\s)${token.replace(/[-]/g, "\\-")}\\s*:`);
    const lightOk = runtimeThemeTokens?.light
      ? Boolean(runtimeThemeTokens.light[token])
      : tokenRe.test(lightCssText);
    const darkOk = runtimeThemeTokens?.dark
      ? Boolean(runtimeThemeTokens.dark[token])
      : tokenRe.test(darkCssText);
    if (lightOk) tokenChecksPassed += 1;
    else missingTokens.push(`light:${token}`);
    if (darkOk) tokenChecksPassed += 1;
    else missingTokens.push(`dark:${token}`);
  }

  // Verify Light vs Dark polarity distinction on core surfaces (`--page`, `--surface`, `--ink`).
  const polarityTokens = ["--page", "--surface", "--ink"];
  if (runtimeThemeTokens?.light && runtimeThemeTokens?.dark) {
    tokenChecksTotal += polarityTokens.length;
    for (const token of polarityTokens) {
      if (runtimeThemeTokens.light[token] && runtimeThemeTokens.dark[token] && runtimeThemeTokens.light[token] !== runtimeThemeTokens.dark[token]) {
        tokenChecksPassed += 1;
      } else {
        missingTokens.push(`polarity:${token}`);
      }
    }
  }

  const themeTokenCompletenessPct =
    tokenChecksTotal > 0 ? round2((tokenChecksPassed / tokenChecksTotal) * 100) : 0;

  return {
    scannedUiFiles: tsFiles.length,
    nativeControlViolationCount: nativeControlViolations.length,
    nativeControlViolations: nativeControlViolations.slice(0, 10),
    emojiViolationCount: emojiViolations.length,
    emojiViolations: emojiViolations.slice(0, 10),
    brandViolationCount: brandScan.findings.length,
    brandViolations: brandScan.findings.slice(0, 10),
    gpuBackgroundPosKeyframes: gpuScan.findings.length,
    gpuKeyframeFindings: gpuScan.findings.slice(0, 10),
    themeTokenCompletenessPct,
    missingTokens,
    tokenSource: runtimeThemeTokens?.light && runtimeThemeTokens?.dark ? "runtime+static" : "static",
  };
}

/**
 * Measures real code duplication between `apps/desktop/src/lib` and `apps/mobile/src/lib`:
 *   1. Exact filename overlaps
 *   2. Normalized 5-line shingle overlap ratio across mobile lib lines
 */
export function computeCrossPlatformDuplication(rootDir = REPO_ROOT) {
  const desktopLibDir = join(rootDir, "apps", "desktop", "src", "lib");
  const mobileLibDir = join(rootDir, "apps", "mobile", "src", "lib");
  const desktopFiles = walkFiles(desktopLibDir, new Set([".ts", ".tsx"]));
  const mobileFiles = walkFiles(mobileLibDir, new Set([".ts", ".tsx"]));

  const normalizeLines = (filePath) =>
    readFileSync(filePath, "utf8")
      .split("\n")
      .map((line) => line.replace(/\/\/.*$/, "").trim().replace(/\s+/g, " "))
      .filter((line) => line.length >= 16 && !line.startsWith("import ") && !line.startsWith("export type "));

  const desktopNames = new Set(desktopFiles.map((f) => basename(f)));
  const overlappingNames = mobileFiles
    .map((f) => basename(f))
    .filter((name) => desktopNames.has(name));

  // Build shingle index from desktop lib files.
  const desktopShingles = new Set();
  for (const file of desktopFiles) {
    const lines = normalizeLines(file);
    for (let i = 0; i <= lines.length - DUP_SHINGLE_LINES; i += 1) {
      desktopShingles.add(lines.slice(i, i + DUP_SHINGLE_LINES).join("\n"));
    }
  }

  let mobileMeaningfulLines = 0;
  let mobileDuplicatedLines = 0;
  const duplicatedFileStats = [];

  for (const file of mobileFiles) {
    const lines = normalizeLines(file);
    mobileMeaningfulLines += lines.length;
    if (lines.length < DUP_SHINGLE_LINES) continue;
    const dupLineFlags = new Uint8Array(lines.length);
    for (let i = 0; i <= lines.length - DUP_SHINGLE_LINES; i += 1) {
      const shingle = lines.slice(i, i + DUP_SHINGLE_LINES).join("\n");
      if (desktopShingles.has(shingle)) {
        for (let k = 0; k < DUP_SHINGLE_LINES; k += 1) dupLineFlags[i + k] = 1;
      }
    }
    let dupCount = 0;
    for (const flag of dupLineFlags) dupCount += flag;
    mobileDuplicatedLines += dupCount;
    if (dupCount > 0) {
      duplicatedFileStats.push({
        file: toPosixPath(relative(rootDir, file)),
        duplicatedLines: dupCount,
        totalLines: lines.length,
        ratioPct: round2((dupCount / lines.length) * 100),
      });
    }
  }

  duplicatedFileStats.sort((a, b) => b.duplicatedLines - a.duplicatedLines);
  const duplicationRatePct =
    mobileMeaningfulLines > 0 ? round2((mobileDuplicatedLines / mobileMeaningfulLines) * 100) : 0;

  return {
    desktopLibFiles: desktopFiles.length,
    mobileLibFiles: mobileFiles.length,
    overlappingFileCount: overlappingNames.length,
    overlappingNames: overlappingNames.slice(0, 15),
    mobileMeaningfulLines,
    mobileDuplicatedLines,
    duplicationRatePct,
    topDuplicatedFiles: duplicatedFileStats.slice(0, 5),
  };
}

/**
 * Audits D5: monolith file counts/excess lines, file-size ratchet, cross-platform
 * duplication, and aggregated hygiene gate checks (6 canonical checks).
 */
export function auditArchitectureHealth(rootDir = REPO_ROOT) {
  const prodFiles = discoverProductionSourceFiles(rootDir);
  const monoliths = prodFiles.filter((f) => f.lines > MAX_NEW_SOURCE_FILE_LINES);
  const totalExcessLines = monoliths.reduce((sum, f) => sum + (f.lines - MAX_NEW_SOURCE_FILE_LINES), 0);
  const topMonoliths = [...monoliths]
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 5)
    .map((f) => ({ file: f.rel, lines: f.lines, excess: f.lines - MAX_NEW_SOURCE_FILE_LINES }));

  const ratchet = checkFileSizeRatchet({ rootDir });
  const duplication = computeCrossPlatformDuplication(rootDir);

  // Execute the 6 canonical hygiene checks directly without polluting stdout.
  const leakScan = scanTrackedFilesForLeaks();
  const brandScan = scanBrandHygiene(rootDir);
  const promptBudget = checkPromptBudgets();
  const testScripts = checkPackageTestScripts();
  const testQuality = scanTestQuality({ rootDir });

  const hygieneChecks = [
    { id: "leak-scan", ok: leakScan.findings.length === 0, issues: leakScan.findings.length },
    { id: "brand-purity", ok: brandScan.findings.length === 0, issues: brandScan.findings.length },
    { id: "prompt-budget", ok: promptBudget.violations.length === 0, issues: promptBudget.violations.length },
    { id: "package-test-scripts", ok: testScripts.every((p) => p.ok), issues: testScripts.filter((p) => !p.ok).length },
    { id: "test-anti-fake", ok: testQuality.violations.length === 0, issues: testQuality.violations.length },
    { id: "file-size-ratchet", ok: ratchet.violations.length === 0, issues: ratchet.violations.length },
  ];
  const hygienePassed = hygieneChecks.filter((c) => c.ok).length;
  const hygienePassRatePct = round2((hygienePassed / hygieneChecks.length) * 100);
  const underLimitFileRatePct =
    prodFiles.length > 0 ? round2(((prodFiles.length - monoliths.length) / prodFiles.length) * 100) : 100;

  return {
    totalProdFiles: prodFiles.length,
    monolithCount: monoliths.length,
    totalExcessLines,
    underLimitFileRatePct,
    ratchetViolationCount: ratchet.violations.length,
    ratchetedCount: ratchet.ratchetedCount,
    topMonoliths,
    duplication,
    hygieneChecks,
    hygienePassed,
    hygieneTotal: hygieneChecks.length,
    hygienePassRatePct,
    leakFindingCount: leakScan.findings.length,
    testQualityViolationCount: testQuality.violations.length,
  };
}

/**
 * Audits D6: runs the fast deterministic domain contract & security boundary suites
 * with low concurrency (`--test-concurrency=2`) plus leak/anti-fake boundary status.
 */
export function auditDomainReliability(rootDir = REPO_ROOT, archAudit = null) {
  const env = buildWorkspaceTestEnv(process.env, rootDir);
  const suiteResults = [];
  let totalDurationMs = 0;

  for (const suite of DOMAIN_CONTRACT_SUITES) {
    const absFile = join(rootDir, suite.file);
    if (!existsSync(absFile)) {
      suiteResults.push({
        id: suite.id,
        title: suite.title,
        file: suite.file,
        ok: false,
        tests: 0,
        passed: 0,
        failed: 1,
        durationMs: 0,
        note: "Suite file missing",
      });
      continue;
    }

    const t0 = performance.now();
    const res = spawnSync(
      process.execPath,
      [
        "--import",
        WORKSPACE_RESOLVE_HOOK_IMPORT,
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--test",
        "--test-concurrency=2",
        absFile,
      ],
      {
        cwd: rootDir,
        env,
        encoding: "utf8",
        timeout: DOMAIN_CONTRACT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const durationMs = Math.round(performance.now() - t0);
    totalDurationMs += durationMs;
    const summary = parseNodeTestSummary(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
    const ok = res.status === 0 && !res.error && !res.signal && (summary?.fail ?? 0) === 0 && (summary?.tests ?? 0) > 0;

    suiteResults.push({
      id: suite.id,
      title: suite.title,
      file: suite.file,
      ok,
      tests: summary?.tests ?? 0,
      passed: summary?.pass ?? 0,
      failed: summary?.fail ?? (ok ? 0 : 1),
      durationMs,
      note: ok ? `${summary.pass}/${summary.tests} PASS` : `exit=${res.status ?? "timeout"}`,
    });
  }

  const leakFindings = archAudit ? archAudit.leakFindingCount : scanTrackedFilesForLeaks().findings.length;
  const passedSuites = suiteResults.filter((s) => s.ok).length;
  const totalSuites = suiteResults.length;
  const totalCases = suiteResults.reduce((sum, s) => sum + s.tests, 0);
  const passedCases = suiteResults.reduce((sum, s) => sum + s.passed, 0);

  return {
    suites: suiteResults,
    passedSuites,
    totalSuites,
    totalCases,
    passedCases,
    contractPassRatePct: totalSuites > 0 ? round2((passedSuites / totalSuites) * 100) : 0,
    leakFindingCount: leakFindings,
    totalDurationMs,
  };
}

/**
 * Audits D7: AI capability & human-likeness benchmark (`run-benchmarks.mjs`).
 *   - `skipAiBench`: explicitly skip (scores 0 and caps composite Grade at C)
 *   - `withAiBench`: runs full `scripts/verify/run-benchmarks.mjs --json <tmp>`
 *   - Cached JSON archive (`aiBenchJsonPath` or `dist/benchmarks/latest.json`)
 *   - `runDeterministicLocal`: runs the 4 repeatable local deterministic D7 benchmark suites
 *     directly with `--test-concurrency=2` so 7/7 dimensions are honestly measured without skipping.
 */
export function auditAiBenchmark(rootDir = REPO_ROOT, options = {}) {
  const {
    withAiBench = false,
    aiBenchJsonPath = "",
    runDeterministicLocal = false,
    skipAiBench = false,
  } = options;

  if (skipAiBench) {
    return {
      status: "skipped",
      source: "skipped-flag",
      reason: "显式传入 --skip-ai-bench（按 0 分计入总分并封顶 Grade C，绝不归一化虚高）",
    };
  }

  if (withAiBench) {
    const tmpDir = mkdtempSync(join(tmpdir(), "atmamis-scorecard-aibench-"));
    const outJson = join(tmpDir, "ai-bench.json");
    const t0 = performance.now();
    try {
      const res = spawnSync(
        process.execPath,
        [join(rootDir, "scripts", "verify", "run-benchmarks.mjs"), "--scenarios-only", "--json", outJson, "--no-persist"],
        {
          cwd: rootDir,
          env: buildWorkspaceTestEnv(process.env, rootDir),
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      const durationMs = Math.round(performance.now() - t0);
      if (!existsSync(outJson)) {
        return {
          status: "skipped",
          source: "live-failed",
          reason: `run-benchmarks.mjs exited (${res.status ?? "err"}) without JSON summary`,
          durationMs,
        };
      }
      const parsed = JSON.parse(readFileSync(outJson, "utf8"));
      const total = Number(parsed.total ?? 0);
      const passed = Number(parsed.passed ?? 0);
      if (!(total > 0)) {
        return { status: "skipped", source: "live-empty", reason: "No AI benchmark suites reported", durationMs };
      }
      return {
        status: "measured",
        source: "live-run",
        passed,
        failed: Number(parsed.failed ?? total - passed),
        total,
        passRatePct: round2((passed / total) * 100),
        finishedAt: parsed.finishedAt ?? new Date().toISOString(),
        durationMs,
        suites: Array.isArray(parsed.results) ? parsed.results : [],
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const candidatePaths = [
    ...(aiBenchJsonPath ? [resolve(rootDir, aiBenchJsonPath)] : []),
    join(rootDir, "dist", "benchmarks", "latest.json"),
  ];
  for (const candidate of candidatePaths) {
    if (!existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      const total = Number(parsed.total ?? 0);
      const passed = Number(parsed.passed ?? 0);
      if (total > 0 && Array.isArray(parsed.results) && parsed.results.length === total) {
        return {
          status: "measured",
          source: "cached-archive",
          archivePath: toPosixPath(relative(rootDir, candidate)),
          passed,
          failed: Number(parsed.failed ?? total - passed),
          total,
          passRatePct: round2((passed / total) * 100),
          finishedAt: parsed.finishedAt ?? null,
          suites: parsed.results,
        };
      }
    } catch {
      // Ignore malformed cache and continue.
    }
  }

  if (runDeterministicLocal) {
    const presentSuites = DETERMINISTIC_D7_SUITES.filter((s) => existsSync(join(rootDir, s.file)));
    if (presentSuites.length > 0) {
      const env = buildWorkspaceTestEnv(process.env, rootDir);
      const suites = [];
      let totalDurationMs = 0;
      for (const suite of presentSuites) {
        const absFile = join(rootDir, suite.file);
        const t0 = performance.now();
        const res = spawnSync(
          process.execPath,
          [
            "--import",
            WORKSPACE_RESOLVE_HOOK_IMPORT,
            "--experimental-strip-types",
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "--test",
            "--test-concurrency=2",
            absFile,
          ],
          {
            cwd: rootDir,
            env,
            encoding: "utf8",
            timeout: D7_SUITE_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024,
          },
        );
        const durationMs = Math.round(performance.now() - t0);
        totalDurationMs += durationMs;
        const summary = parseNodeTestSummary(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
        const ok =
          res.status === 0 &&
          !res.error &&
          !res.signal &&
          (summary?.fail ?? 0) === 0 &&
          (summary?.tests ?? 0) > 0;
        suites.push({
          id: suite.id,
          title: suite.title,
          file: suite.file,
          ok,
          tests: summary?.tests ?? 0,
          passed: summary?.pass ?? 0,
          failed: summary?.fail ?? (ok ? 0 : 1),
          durationMs,
        });
      }
      const passed = suites.filter((s) => s.ok).length;
      const total = suites.length;
      return {
        status: "measured",
        source: "deterministic-local",
        passed,
        failed: total - passed,
        total,
        passRatePct: round2((passed / total) * 100),
        finishedAt: new Date().toISOString(),
        durationMs: totalDurationMs,
        suites,
      };
    }
  }

  return {
    status: "skipped",
    source: "none",
    reason: "未执行 D7 真实基准且无实跑存档（按 0 分计入总分并封顶 Grade C，绝不归一化虚高）",
  };
}
