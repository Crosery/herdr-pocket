#!/usr/bin/env node
/**
 * Unified PR verification gate.
 *
 * Runs:
 *   1. L1 + L2 fast gate (`scripts/verify/fast.mjs`)
 *   2. Root contract tests (`tests/contracts/*.test.ts`, optional unless `--require-root-tests`)
 *   3. Root guardrail tests (`tests/guardrails/*.test.ts`, optional unless `--require-root-tests`)
 *   4. Protected test anti-tampering guard (`scripts/verify/test-guard.mjs`)
 *   5. Repository hygiene audit (`scripts/verify/hygiene.mjs`)
 *   6. Optional `--with-build`: `apps/desktop` `pnpm build` & `pnpm build:harmony`
 *
 * Usage:
 *   node scripts/verify/pr.mjs [options]
 */
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  REPO_ROOT,
  VERIFY_DIR,
  commandExists,
  computeExitCode,
  hasNodeModules,
  isDirectRun,
  listFilesBySuffix,
  normalizeCliArgs,
  printSummary,
  runBugLedgerSuite,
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
  --require-root-tests  Fail if tests/contracts/*.test.ts or tests/guardrails/*.test.ts is empty
  --with-build          Also run apps/desktop "pnpm build" and "pnpm build:harmony"
  --bugs                Also run read-only bug-ledger reproduction check (tests/bugs/*.test.ts, non-gating)
  --bugs-only           Run ONLY the read-only bug-ledger check (tests/bugs/*.test.ts) and exit 0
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
    args: ["--test", ...files],
    cwd: REPO_ROOT,
    minExecutedTests: 1,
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

  const bugLedgerStep = {
    id: "tests:bugs",
    name: "Recorded bug-repro ledger (tests/bugs/*.test.ts, observational)",
    fn: async ({ json }) => await runBugLedgerSuite({ json }),
  };

  if (bugsOnly) {
    return [bugLedgerStep];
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
    {
      id: "test-guard",
      name: "Protected test anti-tampering guard",
      command: process.execPath,
      args: guardArgs,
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

  if (withBugs) {
    steps.push(bugLedgerStep);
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
