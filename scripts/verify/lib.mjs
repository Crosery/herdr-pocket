/**
 * Shared cross-platform runner utilities for `scripts/verify/*`.
 * Uses Node.js built-ins only (zero external dependencies).
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

export const VERIFY_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(VERIFY_DIR, "..", "..");
export const IS_WINDOWS = process.platform === "win32";
export const WORKSPACE_RESOLVE_HOOK_PATH = join(VERIFY_DIR, "workspace-resolve-hook.mjs");
export const WORKSPACE_RESOLVE_HOOK_IMPORT = pathToFileURL(WORKSPACE_RESOLVE_HOOK_PATH).href;

/**
 * Converts a local filesystem hook/loader path into a cross-platform ESM `file://` URL
 * so `node --import` never fails on Windows drive-letter paths (`D:\...`).
 */
export function toNodeImportSpecifier(specifierOrPath, baseDir = REPO_ROOT) {
  if (typeof specifierOrPath !== "string" || !specifierOrPath) return specifierOrPath;
  if (specifierOrPath.startsWith("file://")) return specifierOrPath;
  if (/^[A-Za-z]:[\\/]/.test(specifierOrPath)) {
    const posixWin = specifierOrPath.replaceAll("\\", "/");
    return `file:///${encodeURI(posixWin)}`;
  }
  if (isAbsolute(specifierOrPath)) {
    return pathToFileURL(specifierOrPath).href;
  }
  if (specifierOrPath.startsWith("./") || specifierOrPath.startsWith("../")) {
    return pathToFileURL(resolve(baseDir, specifierOrPath)).href;
  }
  return specifierOrPath;
}

const WORKSPACE_NODE_MODULE_DIRS = [
  "apps/hostd/node_modules",
  "apps/relay/node_modules",
  "apps/desktop/node_modules",
  "apps/mobile/node_modules",
  "packages/protocol/node_modules",
  "packages/update/node_modules",
];

/**
 * Builds a deduplicated `NODE_PATH` containing every installed workspace package
 * `node_modules` directory so CJS `require()` and ESM hooks resolve consistently
 * across strict pnpm workspaces and CI runners.
 */
export function buildWorkspaceNodePath(existing = process.env.NODE_PATH, rootDir = REPO_ROOT) {
  const dirs = [];
  const seen = new Set();
  const add = (dir) => {
    if (!dir) return;
    const norm = resolve(dir);
    if (!seen.has(norm) && existsSync(norm)) {
      seen.add(norm);
      dirs.push(norm);
    }
  };
  if (typeof existing === "string" && existing.trim()) {
    for (const part of existing.split(delimiter)) {
      if (part.trim()) add(part.trim());
    }
  }
  for (const rel of WORKSPACE_NODE_MODULE_DIRS) {
    add(join(rootDir, rel));
  }
  return dirs.join(delimiter);
}

/**
 * Returns a child-process environment augmented with workspace `NODE_PATH`.
 */
export function buildWorkspaceTestEnv(baseEnv = process.env, rootDir = REPO_ROOT) {
  const nextEnv = { ...baseEnv };
  // Never propagate parent `node --test` worker context into spawned child test runners.
  delete nextEnv.NODE_TEST_CONTEXT;
  const nodePath = buildWorkspaceNodePath(nextEnv.NODE_PATH, rootDir);
  if (nodePath) {
    nextEnv.NODE_PATH = nodePath;
  }
  return nextEnv;
}

/**
 * Builds Node CLI arguments for running a root-level bug test file with the
 * workspace resolution hook, desktop loader (when applicable), and mobile warning flags.
 */
export function buildBugTestNodeArgs(entry, options = {}) {
  const hookPath = options.hookPath ?? WORKSPACE_RESOLVE_HOOK_PATH;
  const nodeArgs = [];
  if (hookPath && (hookPath.startsWith("file://") || existsSync(hookPath))) {
    nodeArgs.push("--import", toNodeImportSpecifier(hookPath));
  }
  if (entry.loader) {
    nodeArgs.push("--import", toNodeImportSpecifier(entry.loader));
  }
  if (/(?:^|\/)mobile[^/]*\.test\.ts$/i.test(entry.file)) {
    nodeArgs.push("--disable-warning=MODULE_TYPELESS_PACKAGE_JSON");
  }
  nodeArgs.push("--test", entry.file);
  return nodeArgs;
}

/**
 * Normalizes CLI argv by stripping a single leading "--" sentinel that
 * package managers such as pnpm@12 forward when invoked as `pnpm run x -- --flag`.
 */
export function normalizeCliArgs(argv = process.argv.slice(2)) {
  return argv[0] === "--" ? argv.slice(1) : [...argv];
}

/**
 * Checks whether the current module is being executed directly as a CLI script.
 */
export function isDirectRun(importMetaUrl) {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === resolve(fileURLToPath(importMetaUrl));
}

/**
 * Formats a millisecond duration cleanly for terminal tables.
 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(2)}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs - mins * 60;
  return `${mins}m ${rem.toFixed(1)}s`;
}

/**
 * Normalizes a relative or absolute path to POSIX forward slashes.
 */
export function toPosixPath(p) {
  return String(p).replaceAll("\\", "/");
}

/**
 * Checks if a CLI executable is available on PATH.
 */
export function commandExists(cmd, versionArgs = ["--version"]) {
  try {
    const res = spawnSync(cmd, versionArgs, {
      stdio: "ignore",
      shell: IS_WINDOWS,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Returns true if `<dir>/node_modules` exists.
 */
export function hasNodeModules(dir) {
  return existsSync(join(dir, "node_modules"));
}

/**
 * Lists files directly inside `dir` whose filename ends with `suffix` (sorted).
 * Cross-platform replacement for shell glob expansion such as `*.test.ts`.
 */
export function listFilesBySuffix(dir, suffix) {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => join(dir, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Runs a git command in `REPO_ROOT` without invoking a shell.
 */
export function runGit(args, options = {}) {
  try {
    const stdout = execFileSync("git", args, {
      cwd: options.cwd ?? REPO_ROOT,
      encoding: options.encoding ?? "utf8",
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      ok: false,
      status: typeof err?.status === "number" ? err.status : 1,
      stdout: typeof err?.stdout === "string" ? err.stdout : "",
      stderr: typeof err?.stderr === "string" ? err.stderr : String(err?.message ?? err),
    };
  }
}

/**
 * Splits `--filter` arguments (repeatable or comma-separated) into normalized terms.
 */
export function parseFilterList(rawFilters) {
  if (!rawFilters) return [];
  const items = Array.isArray(rawFilters) ? rawFilters : [rawFilters];
  return items
    .flatMap((item) => String(item).split(","))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Returns true if a step matches any filter term (or if no filters were provided).
 */
export function matchesFilter(step, filters) {
  if (!filters || filters.length === 0) return true;
  const id = String(step.id ?? "").toLowerCase();
  const name = String(step.name ?? "").toLowerCase();
  return filters.some((term) => id === term || id.includes(term) || name.includes(term));
}

/**
 * Trims captured output to a bounded tail for JSON reports.
 */
function trimTail(text, maxBytes = 16384) {
  if (!text) return "";
  if (text.length <= maxBytes) return text;
  return `... (truncated ${text.length - maxBytes} chars)\n${text.slice(-maxBytes)}`;
}

/**
 * Parses Node.js built-in test runner summary lines (`ℹ tests N` or `# tests N`).
 * Returns null if no summary footer was found.
 */
export function parseNodeTestSummary(output) {
  if (!output) return null;
  const clean = stripVTControlCharacters(String(output));
  let found = false;
  let tests = 0;
  let pass = 0;
  let fail = 0;
  let skipped = 0;

  const lineRe = /^\s*(?:ℹ|#)\s+(tests|pass|fail|skipped)\s+(\d+)\s*$/gm;
  let m;
  while ((m = lineRe.exec(clean)) !== null) {
    found = true;
    const key = m[1];
    const val = Number(m[2]);
    if (key === "tests") tests += val;
    else if (key === "pass") pass += val;
    else if (key === "fail") fail += val;
    else if (key === "skipped") skipped += val;
  }

  return found ? { tests, pass, fail, skipped } : null;
}

/**
 * Deterministic seeded PRNG (Mulberry32) and Fisher-Yates shuffle helper.
 */
export function shuffleDeterministic(items, seed) {
  const out = [...items];
  let state = (seed >>> 0) || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Executes a single verification step (subprocess, in-process fn, or precomputed skip/fail).
 *
 * Step specification:
 * - id: stable identifier (e.g. "pkg:protocol")
 * - name: display label
 * - command / args / cwd / env / shell: subprocess options
 * - minExecutedTests: optional minimum executed Node test count (ratchet against 0-test runs)
 * - fn: async () => ({ ok, exitCode?, note?, details? }) for in-process checks
 * - skipReason: if set, skips execution and records status="skip"
 * - failReason: if set, fails immediately without running subprocess
 */
export async function executeStep(step, options = {}) {
  const { json = false, index = 1, total = 1, captureOutput = false } = options;
  const started = performance.now();

  if (step.skipReason) {
    if (!json) {
      process.stdout.write(`\n==> [${index}/${total}] ${step.name} (SKIP: ${step.skipReason})\n`);
    }
    return {
      id: step.id,
      name: step.name,
      status: "skip",
      exitCode: 0,
      durationMs: 0,
      note: step.skipReason,
    };
  }

  if (step.failReason) {
    if (!json) {
      process.stdout.write(`\n==> [${index}/${total}] ${step.name}\n`);
      process.stderr.write(`ERROR: ${step.failReason}\n`);
    }
    return {
      id: step.id,
      name: step.name,
      status: "fail",
      exitCode: 1,
      durationMs: Math.round(performance.now() - started),
      note: step.failReason,
    };
  }

  if (!json) {
    process.stdout.write(`\n==> [${index}/${total}] ${step.name}\n`);
  }

  if (typeof step.fn === "function") {
    try {
      const outcome = await step.fn({ json });
      const durationMs = Math.round(performance.now() - started);
      if (outcome && outcome.skip) {
        return {
          id: step.id,
          name: step.name,
          status: "skip",
          exitCode: 0,
          durationMs,
          note: outcome.note ?? "",
          ...(outcome.details !== undefined ? { details: outcome.details } : {}),
        };
      }
      const ok = Boolean(outcome?.ok ?? true);
      const exitCode = ok ? 0 : (outcome?.exitCode ?? 1);
      return {
        id: step.id,
        name: step.name,
        status: ok ? "pass" : "fail",
        exitCode,
        durationMs,
        note: outcome?.note ?? "",
        ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      };
    } catch (err) {
      const durationMs = Math.round(performance.now() - started);
      const msg = err instanceof Error ? err.message : String(err);
      if (!json) {
        process.stderr.write(`ERROR: ${msg}\n`);
      }
      return {
        id: step.id,
        name: step.name,
        status: "fail",
        exitCode: 1,
        durationMs,
        note: msg,
      };
    }
  }

  const minTests = Number(step.minExecutedTests ?? 0);
  const needParse = minTests > 0;
  const shouldCapture = json || captureOutput || needParse;
  const teeToConsole = !json && !captureOutput && needParse;
  const useShell = step.shell ?? (IS_WINDOWS && step.command !== process.execPath);

  return await new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";

    const child = spawn(step.command, step.args ?? [], {
      cwd: step.cwd ?? REPO_ROOT,
      env: step.env ? { ...process.env, ...step.env } : process.env,
      shell: useShell,
      stdio: shouldCapture ? ["ignore", "pipe", "pipe"] : "inherit",
    });

    if (shouldCapture) {
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        stdout += chunk;
        if (teeToConsole) process.stdout.write(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk;
        if (teeToConsole) process.stderr.write(chunk);
      });
    }

    child.on("error", (err) => {
      const durationMs = Math.round(performance.now() - started);
      const note = `Failed to spawn "${step.command}": ${err.message}`;
      if (!json) {
        process.stderr.write(`ERROR: ${note}\n`);
      }
      resolvePromise({
        id: step.id,
        name: step.name,
        status: "fail",
        exitCode: 1,
        durationMs,
        note,
        ...(json || captureOutput ? { stdout: trimTail(stdout), stderr: trimTail(stderr) } : {}),
      });
    });

    child.on("close", (code, signal) => {
      const durationMs = Math.round(performance.now() - started);
      const rawExit = typeof code === "number" ? code : 1;
      let ok = rawExit === 0 && !signal;
      let exitCode = ok ? 0 : rawExit || 1;
      let note = signal
        ? `Terminated by signal ${signal}`
        : ok
          ? ""
          : `Exited with code ${rawExit}`;

      let testSummary;
      if (needParse) {
        testSummary = parseNodeTestSummary(`${stdout}\n${stderr}`);
        if (ok) {
          if (!testSummary || testSummary.tests < minTests) {
            ok = false;
            exitCode = 1;
            const actual = testSummary ? testSummary.tests : 0;
            note = `Test count ratchet failed: executed ${actual} test(s), expected >= ${minTests}`;
            if (!json) process.stderr.write(`ERROR: ${note}\n`);
          } else {
            note = `${testSummary.pass}/${testSummary.tests} tests passed${testSummary.skipped ? ` (${testSummary.skipped} skipped)` : ""}`;
          }
        }
      }

      resolvePromise({
        id: step.id,
        name: step.name,
        status: ok ? "pass" : "fail",
        exitCode,
        durationMs,
        note,
        ...(testSummary ? { testSummary } : {}),
        ...(json || captureOutput ? { stdout: trimTail(stdout), stderr: trimTail(stderr) } : {}),
      });
    });
  });
}

/**
 * Runs an ordered array of steps, tracking wall-clock time and supporting `--fail-fast`.
 */
export async function runSteps(steps, options = {}) {
  const { json = false, failFast = false } = options;
  const suiteStart = performance.now();
  const results = [];

  for (let i = 0; i < steps.length; i++) {
    const res = await executeStep(steps[i], {
      json,
      index: i + 1,
      total: steps.length,
    });
    results.push(res);
    if (failFast && res.status === "fail") {
      for (let j = i + 1; j < steps.length; j++) {
        results.push({
          id: steps[j].id,
          name: steps[j].name,
          status: "skip",
          exitCode: 0,
          durationMs: 0,
          note: "Skipped due to --fail-fast",
        });
      }
      break;
    }
  }

  return {
    results,
    totalMs: Math.round(performance.now() - suiteStart),
  };
}

/**
 * Computes the strict exit code from step results (0 only if zero failures).
 */
export function computeExitCode(results) {
  const firstFail = results.find((r) => r.status === "fail");
  if (!firstFail) return 0;
  return typeof firstFail.exitCode === "number" && firstFail.exitCode > 0 ? firstFail.exitCode : 1;
}

/**
 * Renders an aligned plain-text ASCII table.
 */
export function formatTable(headers, rows, alignments = []) {
  const widths = headers.map((h, col) => {
    let w = String(h).length;
    for (const row of rows) {
      const cell = String(row[col] ?? "");
      if (cell.length > w) w = cell.length;
    }
    return w;
  });

  const pad = (val, col) => {
    const s = String(val ?? "");
    const align = alignments[col] ?? "left";
    return align === "right" ? s.padStart(widths[col]) : s.padEnd(widths[col]);
  };

  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const headerLine = headers.map((h, i) => pad(h, i)).join(" | ");
  const bodyLines = rows.map((row) => row.map((c, i) => pad(c, i)).join(" | "));
  return [headerLine, sep, ...bodyLines].join("\n");
}

/**
 * Prints the suite summary either as JSON (`--json`) or as a clean terminal table.
 */
export function printSummary(suiteName, results, options = {}) {
  const { totalMs = 0, json = false, extra = {} } = options;
  const passCount = results.filter((r) => r.status === "pass").length;
  const failCount = results.filter((r) => r.status === "fail").length;
  const skipCount = results.filter((r) => r.status === "skip").length;
  const ok = failCount === 0;

  if (json) {
    const payload = {
      suite: suiteName,
      ok,
      exitCode: computeExitCode(results),
      totalMs,
      counts: {
        total: results.length,
        pass: passCount,
        fail: failCount,
        skip: skipCount,
      },
      steps: results,
      ...extra,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return payload;
  }

  const rows = results.map((r) => [
    r.id,
    r.status.toUpperCase(),
    formatDuration(r.durationMs),
    r.note || "",
  ]);

  process.stdout.write(`\n=== ${suiteName} Summary ===\n`);
  if (rows.length > 0) {
    process.stdout.write(
      `${formatTable(["Step", "Status", "Duration", "Note"], rows, ["left", "left", "right", "left"])}\n`,
    );
  }
  const verdict = ok ? "PASS" : "FAIL";
  process.stdout.write(
    `\nResult: ${verdict} (${passCount} passed, ${failCount} failed, ${skipCount} skipped) in ${formatDuration(totalMs)}\n`,
  );
  return { ok, passCount, failCount, skipCount, totalMs };
}

/**
 * Inspects `tests/bugs/` (read-only) for recorded executable bug-repro tests
 * and sanitized bug ledger markdown documents.
 */
export function collectBugLedger() {
  const bugsDir = join(REPO_ROOT, "tests", "bugs");
  if (!existsSync(bugsDir)) {
    return {
      dirExists: false,
      testFiles: [],
      ledgerDocs: [],
      totalReproCases: 0,
      entries: [],
    };
  }

  const desktopLoaderAbs = join(REPO_ROOT, "apps", "desktop", "test", "_loader.mjs");
  const hasDesktopLoader = existsSync(desktopLoaderAbs);

  const testAbsFiles = listFilesBySuffix(bugsDir, ".test.ts");
  const ledgerDocs = listFilesBySuffix(bugsDir, ".md")
    .map((abs) => toPosixPath(relative(REPO_ROOT, abs)))
    .filter((rel) => basename(rel).toLowerCase() !== "readme.md");

  const entries = [];
  let totalReproCases = 0;

  for (const abs of testAbsFiles) {
    const rel = toPosixPath(relative(REPO_ROOT, abs));
    let cases = 0;
    try {
      const content = readFileSync(abs, "utf8");
      const matches = content.match(/^\s*(?:test|it)\s*\(/gm);
      cases = matches ? matches.length : 0;
    } catch {
      cases = 0;
    }
    totalReproCases += cases;
    const needsDesktopLoader =
      hasDesktopLoader && /(?:^|\/)desktop[^/]*\.test\.ts$/i.test(rel);
    entries.push({
      file: rel,
      cases,
      loader: needsDesktopLoader ? "./apps/desktop/test/_loader.mjs" : null,
    });
  }

  return {
    dirExists: true,
    testFiles: entries.map((e) => e.file),
    ledgerDocs,
    totalReproCases,
    entries,
  };
}

/**
 * Executes `tests/bugs/*.test.ts` on demand in read-only observation mode.
 * Non-zero exit for a bug-repro file means the recorded bug still reproduces;
 * exit 0 means the recorded bug no longer reproduces (possibly fixed).
 * Never turns a verification gate red solely because known bugs reproduce.
 */
export async function runBugLedgerSuite(options = {}) {
  const { json = false } = options;
  const ledger = collectBugLedger();

  if (ledger.entries.length === 0) {
    const note = "No tests/bugs/*.test.ts files present";
    if (!json) {
      process.stdout.write(`[bugs] SKIP: ${note}\n`);
    }
    return {
      skip: true,
      ok: true,
      note,
      details: { ...ledger, runs: [] },
    };
  }

  const runs = [];
  const testEnv = buildWorkspaceTestEnv();
  for (const entry of ledger.entries) {
    const nodeArgs = buildBugTestNodeArgs(entry);

    const started = performance.now();
    const res = spawnSync(process.execPath, nodeArgs, {
      cwd: REPO_ROOT,
      env: testEnv,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const durationMs = Math.round(performance.now() - started);
    const exitCode = typeof res.status === "number" ? res.status : 1;
    const outcome = exitCode === 0 ? "passing" : "reproduced";

    runs.push({
      file: entry.file,
      cases: entry.cases,
      loader: entry.loader,
      exitCode,
      outcome,
      durationMs,
    });
  }

  const reproducedCount = runs.filter((r) => r.outcome === "reproduced").length;
  const passingCount = runs.filter((r) => r.outcome === "passing").length;

  if (!json) {
    const rows = runs.map((r) => [
      r.file,
      String(r.cases),
      r.outcome === "reproduced" ? "REPRODUCED" : "PASSING (FIXED?)",
      formatDuration(r.durationMs),
    ]);
    process.stdout.write(
      `${formatTable(["Bug Repro File", "Cases", "Outcome", "Duration"], rows, ["left", "right", "left", "right"])}\n`,
    );
  }

  const note = `${runs.length} bug file(s): ${reproducedCount} still reproducing, ${passingCount} passing`;
  return {
    ok: true,
    note,
    details: {
      ...ledger,
      reproducedFiles: reproducedCount,
      passingFiles: passingCount,
      runs,
    },
  };
}

