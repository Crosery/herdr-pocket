#!/usr/bin/env node
/**
 * Unified L1 + L2 fast verification gate.
 *
 * Runs:
 *   - Root `pnpm typecheck`
 *   - Workspace package tests: protocol, viewer-core, update, relay, hostd
 *   - Desktop (`apps/desktop`) typecheck + TS tests
 *   - Desktop Rust (`apps/desktop/src-tauri`) `cargo test`
 *   - Mobile (`apps/mobile`) typecheck + `node --test test/*.test.ts`
 *
 * Usage:
 *   node scripts/verify/fast.mjs [options]
 *
 * Options:
 *   --filter <name>   Run only matching steps (repeatable or comma-separated)
 *   --skip-desktop    Skip apps/desktop typecheck and TS tests
 *   --skip-rust       Skip apps/desktop/src-tauri cargo test
 *   --skip-mobile     Skip apps/mobile typecheck and unit tests
 *   --fail-fast       Stop after the first failed step
 *   --list            List available step IDs and exit
 *   --json            Emit machine-readable JSON summary to stdout
 *   -h, --help        Show this help message
 */
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  REPO_ROOT,
  commandExists,
  computeExitCode,
  hasNodeModules,
  isDirectRun,
  listFilesBySuffix,
  matchesFilter,
  normalizeCliArgs,
  parseFilterList,
  printSummary,
  runSteps,
  toPosixPath,
} from "./lib.mjs";

const USAGE = `Usage: node scripts/verify/fast.mjs [options]

Unified L1 + L2 fast verification gate.

Options:
  --filter <name>   Run only matching steps (repeatable or comma-separated)
  --skip-desktop    Skip apps/desktop typecheck and TS tests
  --skip-rust       Skip apps/desktop/src-tauri cargo test
  --skip-mobile     Skip apps/mobile typecheck and unit tests
  --fail-fast       Stop after the first failed step
  --list            Print step IDs and exit
  --json            Emit JSON summary to stdout
  -h, --help        Show this help message
`;

/**
 * Builds the ordered list of L1+L2 fast gate steps.
 */
export function buildFastSteps(options = {}) {
  const {
    skipDesktop = false,
    skipRust = false,
    skipMobile = false,
  } = options;

  const pnpmAvailable = commandExists("pnpm");
  const rootDepsOk = hasNodeModules(REPO_ROOT);

  const desktopDir = join(REPO_ROOT, "apps", "desktop");
  const desktopDepsOk = hasNodeModules(desktopDir);

  const tauriDir = join(desktopDir, "src-tauri");
  const cargoAvailable = !skipRust && commandExists("cargo");

  const mobileDir = join(REPO_ROOT, "apps", "mobile");
  const mobileDepsOk = hasNodeModules(mobileDir);
  const mobileTestDir = join(mobileDir, "test");
  const mobileTestFiles = listFilesBySuffix(mobileTestDir, ".test.ts").map((abs) =>
    toPosixPath(relative(mobileDir, abs)),
  );

  const rootGuard = () => {
    if (!pnpmAvailable) return "pnpm not found on PATH";
    if (!rootDepsOk) return 'Missing root node_modules (run "pnpm install" at repository root)';
    return undefined;
  };

  const desktopGuard = () => {
    if (skipDesktop) return { skipReason: "Skipped via --skip-desktop" };
    if (!pnpmAvailable) return { failReason: "pnpm not found on PATH" };
    if (!desktopDepsOk) {
      return {
        failReason:
          'Missing apps/desktop/node_modules (run "pnpm --dir apps/desktop install", or pass --skip-desktop)',
      };
    }
    return {};
  };

  const rustGuard = () => {
    if (skipRust) return { skipReason: "Skipped via --skip-rust" };
    if (!existsSync(join(tauriDir, "Cargo.toml"))) {
      return { failReason: "apps/desktop/src-tauri/Cargo.toml not found" };
    }
    if (!cargoAvailable) {
      return {
        failReason: "cargo not found on PATH (install the Rust toolchain, or pass --skip-rust)",
      };
    }
    return {};
  };

  const mobileTypecheckGuard = () => {
    if (skipMobile) return { skipReason: "Skipped via --skip-mobile" };
    if (!pnpmAvailable) return { failReason: "pnpm not found on PATH" };
    if (!mobileDepsOk) {
      return {
        failReason:
          'Missing apps/mobile/node_modules (run "cd apps/mobile && pnpm install --ignore-workspace", or pass --skip-mobile)',
      };
    }
    return {};
  };

  const mobileTestGuard = () => {
    if (skipMobile) return { skipReason: "Skipped via --skip-mobile" };
    if (mobileTestFiles.length === 0) {
      return { failReason: "No test files matched apps/mobile/test/*.test.ts" };
    }
    return {};
  };

  const rootFail = rootGuard();
  const desktopStatus = desktopGuard();
  const rustStatus = rustGuard();
  const mobileTcStatus = mobileTypecheckGuard();
  const mobileTestStatus = mobileTestGuard();

  return [
    {
      id: "root:typecheck",
      name: "Root typecheck (pnpm typecheck)",
      command: "pnpm",
      args: ["typecheck"],
      cwd: REPO_ROOT,
      ...(rootFail ? { failReason: rootFail } : {}),
    },
    {
      id: "pkg:protocol",
      name: "Workspace tests (@herdr-pocket/protocol)",
      command: "pnpm",
      args: ["--filter", "@herdr-pocket/protocol", "test"],
      cwd: REPO_ROOT,
      minExecutedTests: 1,
      ...(rootFail ? { failReason: rootFail } : {}),
    },
    {
      id: "pkg:viewer-core",
      name: "Workspace tests (@herdr-pocket/viewer-core)",
      command: "pnpm",
      args: ["--filter", "@herdr-pocket/viewer-core", "test"],
      cwd: REPO_ROOT,
      minExecutedTests: 1,
      ...(rootFail ? { failReason: rootFail } : {}),
    },
    {
      id: "pkg:update",
      name: "Workspace tests (@herdr-pocket/update)",
      command: "pnpm",
      args: ["--filter", "@herdr-pocket/update", "test"],
      cwd: REPO_ROOT,
      minExecutedTests: 1,
      ...(rootFail ? { failReason: rootFail } : {}),
    },
    {
      id: "pkg:relay",
      name: "Workspace tests (@herdr-pocket/relay)",
      command: "pnpm",
      args: ["--filter", "@herdr-pocket/relay", "test"],
      cwd: REPO_ROOT,
      minExecutedTests: 1,
      ...(rootFail ? { failReason: rootFail } : {}),
    },
    {
      id: "bench:tasks",
      name: "Task completion lifecycle benchmark (36 scenarios)",
      command: process.execPath,
      args: ["scripts/verify/task-completion-benchmark.mjs"],
      cwd: REPO_ROOT,
    },
    {
      id: "pkg:hostd",
      name: "Workspace tests (@herdr-pocket/hostd)",
      command: "pnpm",
      args: ["--filter", "@herdr-pocket/hostd", "test"],
      cwd: REPO_ROOT,
      minExecutedTests: 1,
      ...(rootFail ? { failReason: rootFail } : {}),
    },
    {
      id: "desktop:typecheck",
      name: "Desktop typecheck (apps/desktop)",
      command: "pnpm",
      args: ["typecheck"],
      cwd: desktopDir,
      ...desktopStatus,
    },
    {
      id: "desktop:test",
      name: "Desktop TS tests (apps/desktop)",
      command: "pnpm",
      args: ["test"],
      cwd: desktopDir,
      minExecutedTests: 1,
      ...desktopStatus,
    },
    {
      id: "rust:test",
      name: "Desktop Rust tests (apps/desktop/src-tauri)",
      command: "cargo",
      args: ["test"],
      cwd: tauriDir,
      ...rustStatus,
    },
    {
      id: "mobile:typecheck",
      name: "Mobile typecheck (apps/mobile)",
      command: "pnpm",
      args: ["typecheck"],
      cwd: mobileDir,
      ...mobileTcStatus,
    },
    {
      id: "mobile:test",
      name: "Mobile unit tests (apps/mobile/test/*.test.ts)",
      command: process.execPath,
      args: ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--test", "--test-concurrency=2", ...mobileTestFiles],
      cwd: mobileDir,
      minExecutedTests: 1,
      ...mobileTestStatus,
    },
  ];
}

export async function runFast(options = {}) {
  const {
    filters = [],
    skipDesktop = false,
    skipRust = false,
    skipMobile = false,
    failFast = false,
    json = false,
  } = options;

  const allSteps = buildFastSteps({ skipDesktop, skipRust, skipMobile });
  const selected = allSteps.filter((step) => matchesFilter(step, filters));

  if (selected.length === 0) {
    const ids = allSteps.map((s) => s.id).join(", ");
    const msg = `No fast verification steps matched --filter "${filters.join(",")}". Available steps: ${ids}`;
    if (json) {
      process.stdout.write(`${JSON.stringify({ suite: "verify:fast", ok: false, exitCode: 2, error: msg }, null, 2)}\n`);
    } else {
      process.stderr.write(`ERROR: ${msg}\n`);
    }
    return { exitCode: 2, results: [], totalMs: 0 };
  }

  const { results, totalMs } = await runSteps(selected, { json, failFast });
  printSummary("verify:fast", results, { totalMs, json });
  return { exitCode: computeExitCode(results), results, totalMs };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        filter: { type: "string", multiple: true },
        "skip-desktop": { type: "boolean", default: false },
        "skip-rust": { type: "boolean", default: false },
        "skip-mobile": { type: "boolean", default: false },
        "fail-fast": { type: "boolean", default: false },
        list: { type: "boolean", default: false },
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

  const allSteps = buildFastSteps({
    skipDesktop: values["skip-desktop"],
    skipRust: values["skip-rust"],
    skipMobile: values["skip-mobile"],
  });

  if (values.list) {
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify(
          allSteps.map((s) => ({ id: s.id, name: s.name })),
          null,
          2,
        )}\n`,
      );
    } else {
      for (const s of allSteps) {
        process.stdout.write(`${s.id.padEnd(20)} ${s.name}\n`);
      }
    }
    process.exit(0);
  }

  const filters = parseFilterList(values.filter);
  const { exitCode } = await runFast({
    filters,
    skipDesktop: values["skip-desktop"],
    skipRust: values["skip-rust"],
    skipMobile: values["skip-mobile"],
    failFast: values["fail-fast"],
    json: values.json,
  });
  process.exit(exitCode);
}

if (isDirectRun(import.meta.url)) {
  await main();
}
