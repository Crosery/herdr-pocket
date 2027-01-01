#!/usr/bin/env node
/**
 * Unified PR verification gate.
 *
 * Runs:
 *   1. L1 + L2 fast gate (`scripts/verify/fast.mjs`)
 *   2. Root contract tests (`tests/contracts/*.test.ts`, optional unless `--require-root-tests`)
 *   3. Root guardrail tests (`tests/guardrails/*.test.ts`, optional unless `--require-root-tests`)
 *   4. Bug regression tests (`tests/bugs/*-bugs.test.ts`, blocking green gate)
 *   5. Protected test anti-tampering guard (`scripts/verify/test-guard.mjs`)
 *   6. Repository hygiene audit (`scripts/verify/hygiene.mjs`)
 *   7. Optional `--with-build`: `apps/desktop` `pnpm build` & `pnpm build:harmony`
 *
 * Usage:
 *   node scripts/verify/pr.mjs [options]
 */
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import {
  REPO_ROOT,
  VERIFY_DIR,
  WORKSPACE_RESOLVE_HOOK_IMPORT,
  buildBugTestNodeArgs,
  buildWorkspaceTestEnv,
  collectBugLedger,
  commandExists,
  computeExitCode,
  formatDuration,
  formatTable,
  hasNodeModules,
  isDirectRun,
  listFilesBySuffix,
  normalizeCliArgs,
  parseNodeTestSummary,
  printSummary,
  runSteps,
  toPosixPath,
} from "./lib.mjs";

const USAGE = `Usage: node scripts/verify/pr.mjs [options]

Unified Pull Request verification gate.

Options:
  --base <ref>          Base git ref forwarded to test-guard.mjs (<ref>...HEAD)
  --staged              Inspect staged changes in test-guard.mjs
  --strict              Forwarded to test-guard.mjs (block added test files too)
  --allow-test-edit     Forwarded to test-guard.mjs (audit-logged override)
  --require-root-tests  Fail if tests/contracts/, tests/guardrails/, or tests/bugs/ matches zero files
  --with-build          Also run apps/desktop "pnpm build" and "pnpm build:harmony"
  --bugs                Backward-compatible alias (tests/bugs/*-bugs.test.ts now run by default)
  --bugs-only           Run ONLY the blocking bug regression suite (tests/bugs/*-bugs.test.ts)
  --skip-desktop        Forwarded to fast.mjs
  --skip-rust           Forwarded to fast.mjs
  --skip-mobile         Forwarded to fast.mjs
  --filter <name>       Forwarded to fast.mjs (repeatable or comma-separated)
  --fail-fast           Stop after the first failed step
  --json                Emit machine-readable JSON summary to stdout
  -h, --help            Show this help message
`;

function rootTestStep({ id, name, relDir, requireRootTests }) {
  const absDir = join(REPO_ROOT, relDir);
  const files = listFilesBySuffix(absDir, ".test.ts").map((abs) =>
    toPosixPath(relative(REPO_ROOT, abs)),
  );

  if (files.length === 0) {
    const glob = `${relDir}/*.test.ts`;
    if (requireRootTests) {
      return {
        id,
        name,
        failReason: `No test files matched ${glob} (--require-root-tests)`,
      };
    }
    return {
      id,
      name,
      skipReason: `No files matched ${glob}`,
    };
  }

  return {
    id,
    name: `${name} (${files.length} file${files.length === 1 ? "" : "s"})`,
    command: process.execPath,
    args: ["--import", WORKSPACE_RESOLVE_HOOK_IMPORT, "--test", ...files],
    cwd: REPO_ROOT,
    env: buildWorkspaceTestEnv(),
    minExecutedTests: 1,
  };
}

export async function runBugRegressionSuite(options = {}) {
  const { json = false } = options;
  const ledger = options.ledger ?? collectBugLedger();

  if (ledger.entries.length === 0) {
    const note = "No tests/bugs/*-bugs.test.ts files present";
    if (!json) {
      process.stdout.write(`[bugs] SKIP: ${note}\n`);
    }
    return {
      skip: true,
      ok: true,
      note,
      details: { ...ledger, passedFiles: 0, failedFiles: 0, runs: [] },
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
    const rawExit = typeof res.status === "number" ? res.status : 1;
    const combinedOutput = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const testSummary = parseNodeTestSummary(combinedOutput);

    let ok = !res.error && !res.signal && rawExit === 0;
    let exitCode = ok ? 0 : rawExit || 1;
    let failureNote = "";

    if (res.error) {
      failureNote = `Failed to spawn node: ${res.error.message}`;
    } else if (res.signal) {
      failureNote = `Terminated by signal ${res.signal}`;
    } else if (!ok) {
      failureNote =
        testSummary && testSummary.fail > 0
          ? `${testSummary.fail}/${testSummary.tests} failed`
          : `Exited with code ${rawExit}`;
    } else if (!testSummary || testSummary.tests < 1) {
      ok = false;
      exitCode = 1;
      const actual = testSummary ? testSummary.tests : 0;
      failureNote = `Test count ratchet failed: executed ${actual} test(s), expected >= 1`;
    }

    if (!ok && !json) {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      if (failureNote) process.stderr.write(`[bugs] FAIL ${entry.file}: ${failureNote}\n`);
    }

    runs.push({
      file: entry.file,
      cases: entry.cases,
      loader: entry.loader,
      ok,
      status: ok ? "pass" : "fail",
      exitCode,
      durationMs,
      ...(testSummary ? { testSummary } : {}),
      ...(failureNote ? { note: failureNote } : {}),
    });
  }

  const passedFiles = runs.filter((r) => r.ok).length;
  const failedFiles = runs.length - passedFiles;
  const totalTests = runs.reduce((sum, r) => sum + (r.testSummary?.tests ?? 0), 0);
  const totalPassedTests = runs.reduce((sum, r) => sum + (r.testSummary?.pass ?? 0), 0);
  const totalFailedTests = runs.reduce((sum, r) => sum + (r.testSummary?.fail ?? 0), 0);

  if (!json) {
    const rows = runs.map((r) => {
      const countCol = r.testSummary
        ? `${r.testSummary.pass}/${r.testSummary.tests}`
        : String(r.cases);
      return [r.file, countCol, r.ok ? "PASS" : "FAIL", formatDuration(r.durationMs)];
    });
    process.stdout.write(
      `${formatTable(["Bug Regression File", "Pass/Tests", "Status", "Duration"], rows, ["left", "right", "left", "right"])}\n`,
    );
  }

  const allPassed = failedFiles === 0;
  const firstFail = runs.find((r) => !r.ok);
  const note = allPassed
    ? `${passedFiles}/${runs.length} bug file(s) passed (${totalPassedTests}/${totalTests} tests)`
    : `${failedFiles}/${runs.length} bug file(s) failed (${totalPassedTests} passed, ${totalFailedTests} failed)`;

  return {
    ok: allPassed,
    exitCode: allPassed ? 0 : firstFail?.exitCode || 1,
    note,
    details: {
      ...ledger,
      passedFiles,
      failedFiles,
      totalExecutedTests: totalTests,
      totalPassedTests,
      totalFailedTests,
      runs,
    },
  };
}

function buildBugRegressionStep({ requireRootTests = false } = {}) {
  const ledger = collectBugLedger();
  if (ledger.entries.length === 0) {
    const glob = "tests/bugs/*-bugs.test.ts";
    if (requireRootTests) {
      return {
        id: "tests:bugs",
        name: "Bug regression tests (tests/bugs/*-bugs.test.ts)",
        failReason: `No test files matched ${glob} (--require-root-tests)`,
      };
    }
    return {
      id: "tests:bugs",
      name: "Bug regression tests (tests/bugs/*-bugs.test.ts)",
      skipReason: `No files matched ${glob}`,
    };
  }

  const count = ledger.entries.length;
  return {
    id: "tests:bugs",
    name: `Bug regression tests (${count} file${count === 1 ? "" : "s"})`,
    fn: async ({ json }) => await runBugRegressionSuite({ json, ledger }),
  };
}

export function buildPrSteps(options = {}) {
  const {
    base = "",
    staged = false,
    strict = false,
    allowTestEdit = false,
    requireRootTests = false,
    withBuild = false,
    withBugs = false,
    bugsOnly = false,
    skipDesktop = false,
    skipRust = false,
    skipMobile = false,
    filters = [],
    failFast = false,
  } = options;

  // `--bugs` is kept as a backward-compatible no-op alias since `tests:bugs` runs by default.
  void withBugs;

  const bugRegressionStep = buildBugRegressionStep({ requireRootTests });

  if (bugsOnly) {
    return [bugRegressionStep];
  }

  const fastArgs = [join(VERIFY_DIR, "fast.mjs")];
  if (skipDesktop) fastArgs.push("--skip-desktop");
  if (skipRust) fastArgs.push("--skip-rust");
  if (skipMobile) fastArgs.push("--skip-mobile");
  if (failFast) fastArgs.push("--fail-fast");
  for (const f of filters) {
    fastArgs.push("--filter", f);
  }

  const guardArgs = [join(VERIFY_DIR, "test-guard.mjs")];
  if (base) guardArgs.push("--base", base);
  if (staged) guardArgs.push("--staged");
  if (strict) guardArgs.push("--strict");
  if (allowTestEdit) guardArgs.push("--allow-test-edit");

  const steps = [
    {
      id: "fast",
      name: "Fast L1+L2 gate (scripts/verify/fast.mjs)",
      command: process.execPath,
      args: fastArgs,
      cwd: REPO_ROOT,
    },
    rootTestStep({
      id: "tests:contracts",
      name: "Root contract tests (tests/contracts/*.test.ts)",
      relDir: "tests/contracts",
      requireRootTests,
    }),
    rootTestStep({
      id: "tests:guardrails",
      name: "Root guardrail tests (tests/guardrails/*.test.ts)",
      relDir: "tests/guardrails",
      requireRootTests,
    }),
    bugRegressionStep,
    {
      id: "test-guard",
      name: "Protected test anti-tampering guard",
      command: process.execPath,
      args: guardArgs,
      cwd: REPO_ROOT,
    },
    {
      id: "architecture",
      name: "New dependency violations and total module growth",
      command: process.execPath,
      args: [join(VERIFY_DIR, "architecture.mjs"), ...(base ? ["--base", base] : [])],
      cwd: REPO_ROOT,
    },
    {
      id: "hygiene",
      name: "Repository verification hygiene audit",
      command: process.execPath,
      args: [join(VERIFY_DIR, "hygiene.mjs")],
      cwd: REPO_ROOT,
    },
  ];

  if (withBuild) {
    const desktopDir = join(REPO_ROOT, "apps", "desktop");
    const pnpmAvailable = commandExists("pnpm");
    const desktopDepsOk = hasNodeModules(desktopDir);

    const buildFail = !pnpmAvailable
      ? "pnpm not found on PATH"
      : !desktopDepsOk
        ? 'Missing apps/desktop/node_modules (run "pnpm --dir apps/desktop install")'
        : undefined;

    steps.push(
      {
        id: "build:desktop",
        name: "Desktop production bundle (apps/desktop pnpm build)",
        command: "pnpm",
        args: ["build"],
        cwd: desktopDir,
        ...(buildFail ? { failReason: buildFail } : {}),
      },
      {
        id: "build:harmony",
        name: "HarmonyOS web bundle (apps/desktop pnpm build:harmony)",
        command: "pnpm",
        args: ["build:harmony"],
        cwd: desktopDir,
        ...(buildFail ? { failReason: buildFail } : {}),
      },
    );
  }

  return steps;
}

export async function runPr(options = {}) {
  const steps = buildPrSteps(options);
  const { results, totalMs } = await runSteps(steps, {
    json: options.json ?? false,
    failFast: options.failFast ?? false,
  });
  printSummary("verify:pr", results, { totalMs, json: options.json ?? false });
  return { exitCode: computeExitCode(results), results, totalMs };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        base: { type: "string" },
        staged: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        "allow-test-edit": { type: "boolean", default: false },
        "require-root-tests": { type: "boolean", default: false },
        "with-build": { type: "boolean", default: false },
        bugs: { type: "boolean", default: false },
        "bugs-only": { type: "boolean", default: false },
        "skip-desktop": { type: "boolean", default: false },
        "skip-rust": { type: "boolean", default: false },
        "skip-mobile": { type: "boolean", default: false },
        filter: { type: "string", multiple: true },
        "fail-fast": { type: "boolean", default: false },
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

  if (values.base && values.staged) {
    process.stderr.write("ERROR: --base and --staged are mutually exclusive.\n");
    process.exit(2);
  }

  const { exitCode } = await runPr({
    base: values.base ?? "",
    staged: values.staged,
    strict: values.strict,
    allowTestEdit: values["allow-test-edit"],
    requireRootTests: values["require-root-tests"],
    withBuild: values["with-build"],
    withBugs: values.bugs,
    bugsOnly: values["bugs-only"],
    skipDesktop: values["skip-desktop"],
    skipRust: values["skip-rust"],
    skipMobile: values["skip-mobile"],
    filters: values.filter ?? [],
    failFast: values["fail-fast"],
    json: values.json,
  });
  process.exit(exitCode);
}

if (isDirectRun(import.meta.url)) {
  await main();
}
