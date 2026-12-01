#!/usr/bin/env node
/**
 * Anti-tampering guardrail protecting test suites from unauthorized edits.
 *
 * Protected path patterns:
 *   - tests/**
 *   - packages/<pkg>/test/**
 *   - apps/<app>/test/**
 *   - apps/desktop/src-tauri/tests/**
 *
 * Policy:
 *   - By default (--allow-added true), adding brand-new test files is allowed
 *     for TDD and coverage expansion.
 *   - Modifying, deleting, or renaming existing protected test files is BLOCKED
 *     (exit 1) unless explicitly authorized via ALLOW_TEST_EDIT=1 or
 *     --allow-test-edit (which emits an explicit audit notice).
 *   - Passing --strict blocks newly added protected test files as well.
 *
 * Usage:
 *   node scripts/verify/test-guard.mjs [options]
 *
 * Options:
 *   --base <ref>         Compare git diff <ref>...HEAD (PR / branch mode)
 *   --staged             Inspect staged changes (git diff --cached)
 *   --allow-added        Allow newly added test files (default: true)
 *   --no-allow-added     Disallow newly added test files (same as --strict)
 *   --strict             Block ALL changes in protected test paths, including additions
 *   --allow-test-edit    Explicitly authorize protected test edits (audit-logged)
 *   --json               Emit machine-readable JSON report
 *   -h, --help           Show this help message
 *
 * Environment:
 *   ALLOW_TEST_EDIT=1    Explicitly authorize protected test edits (audit-logged)
 */
import { parseArgs } from "node:util";
import { isDirectRun, normalizeCliArgs, runGit, toPosixPath } from "./lib.mjs";

const USAGE = `Usage: node scripts/verify/test-guard.mjs [options]

Anti-tampering guardrail for protected test paths:
  tests/**
  packages/*/test/**
  apps/*/test/**
  apps/desktop/src-tauri/tests/**

Options:
  --base <ref>         Compare committed diff <ref>...HEAD
  --staged             Inspect staged index changes against HEAD
  --allow-added        Allow brand-new test files (default: true)
  --no-allow-added     Block newly added test files too
  --strict             Block all protected test changes, including additions
  --allow-test-edit    Authorize protected test edits (prints audit notice)
  --json               Emit machine-readable JSON report
  -h, --help           Show this help message

Environment:
  ALLOW_TEST_EDIT=1    Authorize protected test edits (prints audit notice)
`;

export const PROTECTED_PATTERNS = [
  { label: "tests/**", regex: /^tests\// },
  { label: "packages/*/test/**", regex: /^packages\/[^/]+\/test\// },
  { label: "apps/*/test/**", regex: /^apps\/[^/]+\/test\// },
  { label: "apps/desktop/src-tauri/tests/**", regex: /^apps\/desktop\/src-tauri\/tests\// },
];

export function isProtectedTestPath(filePath) {
  const normalized = toPosixPath(filePath).replace(/^\.\//, "");
  return PROTECTED_PATTERNS.some((p) => p.regex.test(normalized));
}

/**
 * Parses `git diff --name-status -z` NUL-delimited output into structured entries.
 */
export function parseNameStatusZ(raw) {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const changes = [];
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i];
    if (!statusToken) {
      i += 1;
      continue;
    }
    const code = statusToken[0];
    if (code === "R" || code === "C") {
      const oldPath = toPosixPath(tokens[i + 1] ?? "");
      const newPath = toPosixPath(tokens[i + 2] ?? "");
      if (oldPath || newPath) {
        changes.push({ status: statusToken, code, oldPath, path: newPath });
      }
      i += 3;
    } else {
      const filePath = toPosixPath(tokens[i + 1] ?? "");
      if (filePath) {
        changes.push({ status: statusToken, code, path: filePath });
      }
      i += 2;
    }
  }
  return changes;
}

function parseNulPaths(raw) {
  if (!raw) return [];
  return raw
    .split("\0")
    .filter(Boolean)
    .map((p) => toPosixPath(p));
}

function collectDiffChanges({ base, staged }) {
  if (base && staged) {
    throw new Error("--base and --staged cannot be used together");
  }

  if (base) {
    const verify = runGit(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    if (!verify.ok) {
      throw new Error(
        `Unable to resolve git base ref "${base}". Ensure the ref is fetched (e.g. fetch-depth: 0).`,
      );
    }
    let diff = runGit(["diff", "--name-status", "-z", `${base}...HEAD`]);
    let diffSpec = `${base}...HEAD`;
    if (!diff.ok) {
      diff = runGit(["diff", "--name-status", "-z", `${base}..HEAD`]);
      diffSpec = `${base}..HEAD`;
    }
    if (!diff.ok) {
      throw new Error(`git diff failed for "${base}": ${diff.stderr.trim()}`);
    }
    return {
      mode: "base",
      diffSpec,
      changes: parseNameStatusZ(diff.stdout),
    };
  }

  if (staged) {
    const hasHead = runGit(["rev-parse", "--verify", "--quiet", "HEAD"]).ok;
    const diffArgs = hasHead
      ? ["diff", "--cached", "--name-status", "-z", "HEAD"]
      : ["diff", "--cached", "--name-status", "-z"];
    const diff = runGit(diffArgs);
    if (!diff.ok) {
      throw new Error(`git diff --cached failed: ${diff.stderr.trim()}`);
    }
    return {
      mode: "staged",
      diffSpec: "INDEX vs HEAD",
      changes: parseNameStatusZ(diff.stdout),
    };
  }

  // Default: inspect working tree against HEAD (includes both staged and unstaged changes)
  // plus untracked non-ignored files.
  const hasHead = runGit(["rev-parse", "--verify", "--quiet", "HEAD"]).ok;
  const changes = [];
  const seenPaths = new Set();

  if (hasHead) {
    const diff = runGit(["diff", "--name-status", "-z", "HEAD"]);
    if (!diff.ok) {
      throw new Error(`git diff HEAD failed: ${diff.stderr.trim()}`);
    }
    for (const entry of parseNameStatusZ(diff.stdout)) {
      changes.push(entry);
      seenPaths.add(entry.path);
      if (entry.oldPath) seenPaths.add(entry.oldPath);
    }
  }

  const untracked = runGit(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!untracked.ok) {
    throw new Error(`git ls-files --others failed: ${untracked.stderr.trim()}`);
  }
  for (const filePath of parseNulPaths(untracked.stdout)) {
    if (!seenPaths.has(filePath)) {
      changes.push({ status: "A", code: "A", path: filePath, untracked: true });
      seenPaths.add(filePath);
    }
  }

  return {
    mode: "worktree",
    diffSpec: "WORKTREE vs HEAD",
    changes,
  };
}

/**
 * Classifies protected changes into allowed additions vs violations.
 */
export function evaluateChanges(changes, options = {}) {
  const allowAdded = options.strict ? false : (options.allowAdded ?? true);
  const violations = [];
  const allowedAdditions = [];

  for (const change of changes) {
    const code = change.code;
    if (code === "R") {
      const oldProtected = isProtectedTestPath(change.oldPath);
      const newProtected = isProtectedTestPath(change.path);
      if (!oldProtected && !newProtected) continue;
      if (oldProtected) {
        violations.push({
          ...change,
          reason: "Renamed or moved existing protected test file",
        });
      } else if (newProtected) {
        if (allowAdded) {
          allowedAdditions.push(change);
        } else {
          violations.push({
            ...change,
            reason: "Added protected test file via rename (blocked by strict mode)",
          });
        }
      }
      continue;
    }

    if (code === "C") {
      if (!isProtectedTestPath(change.path)) continue;
      if (allowAdded) {
        allowedAdditions.push(change);
      } else {
        violations.push({
          ...change,
          reason: "Added protected test file via copy (blocked by strict mode)",
        });
      }
      continue;
    }

    if (!isProtectedTestPath(change.path)) continue;

    if (code === "A") {
      if (allowAdded) {
        allowedAdditions.push(change);
      } else {
        violations.push({
          ...change,
          reason: "Added protected test file (blocked by strict mode / --no-allow-added)",
        });
      }
    } else if (code === "D") {
      violations.push({
        ...change,
        reason: "Deleted existing protected test file",
      });
    } else {
      violations.push({
        ...change,
        reason: "Modified existing protected test file",
      });
    }
  }

  return { violations, allowedAdditions, allowAdded };
}

function formatEntry(entry) {
  if (entry.oldPath) {
    return `${entry.status}  ${entry.oldPath} -> ${entry.path}`;
  }
  const suffix = entry.untracked ? " (untracked)" : "";
  return `${entry.status}  ${entry.path}${suffix}`;
}

function isEnvOverrideEnabled() {
  const raw = (process.env.ALLOW_TEST_EDIT ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function runTestGuard(options = {}) {
  const {
    base = "",
    staged = false,
    allowAdded = true,
    strict = false,
    allowTestEdit = false,
    json = false,
  } = options;

  const envOverride = isEnvOverrideEnabled();
  const overrideSources = [];
  if (allowTestEdit) overrideSources.push("--allow-test-edit");
  if (envOverride) overrideSources.push("ALLOW_TEST_EDIT=1");
  const overrideActive = overrideSources.length > 0;

  const { mode, diffSpec, changes } = collectDiffChanges({ base, staged });
  const {
    violations,
    allowedAdditions,
    allowAdded: effectiveAllowAdded,
  } = evaluateChanges(changes, { allowAdded, strict });

  const blocked = violations.length > 0 && !overrideActive;
  const exitCode = blocked ? 1 : 0;

  const report = {
    suite: "verify:guard",
    ok: !blocked,
    exitCode,
    mode,
    diffSpec,
    base: base || null,
    strict: Boolean(strict),
    allowAdded: effectiveAllowAdded,
    overrideActive,
    overrideSources,
    auditRequired: violations.length > 0 && overrideActive,
    counts: {
      totalDiffEntries: changes.length,
      violations: violations.length,
      allowedAdditions: allowedAdditions.length,
    },
    violations,
    allowedAdditions,
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report;
  }

  process.stdout.write(
    `[test-guard] Mode: ${mode} (${diffSpec}) | strict=${strict} | allowAdded=${effectiveAllowAdded}\n`,
  );

  if (allowedAdditions.length > 0) {
    process.stdout.write(
      `[test-guard] Allowed new protected test file(s) (${allowedAdditions.length}):\n`,
    );
    for (const item of allowedAdditions) {
      process.stdout.write(`  + ${formatEntry(item)}\n`);
    }
  }

  if (violations.length === 0) {
    if (overrideActive) {
      process.stdout.write(
        `[test-guard] PASS (override ${overrideSources.join(", ")} set, no protected violations detected)\n`,
      );
    } else {
      process.stdout.write("[test-guard] PASS: No unauthorized edits to protected test files.\n");
    }
    return report;
  }

  if (overrideActive) {
    process.stdout.write(
      `\n[AUDIT NOTICE] Protected test edits explicitly authorized via ${overrideSources.join(" + ")}:\n`,
    );
    for (const item of violations) {
      process.stdout.write(`  ! ${formatEntry(item)} -- ${item.reason}\n`);
    }
    process.stdout.write(
      "[AUDIT NOTICE] Reviewers must verify every protected test change above is intentional.\n",
    );
    return report;
  }

  process.stderr.write(
    `\n[test-guard] BLOCKED: ${violations.length} unauthorized protected test change(s) detected:\n`,
  );
  for (const item of violations) {
    process.stderr.write(`  x ${formatEntry(item)} -- ${item.reason}\n`);
  }
  process.stderr.write(
    [
      "",
      "Protected paths: tests/**, packages/*/test/**, apps/*/test/**, apps/desktop/src-tauri/tests/**",
      "To resolve:",
      "  1. Revert unintended test modifications and fix the implementation instead, OR",
      "  2. If the test change is explicitly approved, re-run with ALLOW_TEST_EDIT=1 or --allow-test-edit",
      '     (on GitHub pull requests, apply the "allow-test-edit" label).',
      "",
    ].join("\n"),
  );
  return report;
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      allowNegative: true,
      options: {
        base: { type: "string" },
        staged: { type: "boolean", default: false },
        "allow-added": { type: "boolean", default: true },
        strict: { type: "boolean", default: false },
        "allow-test-edit": { type: "boolean", default: false },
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

  try {
    const report = runTestGuard({
      base: values.base ?? "",
      staged: values.staged,
      allowAdded: values["allow-added"],
      strict: values.strict,
      allowTestEdit: values["allow-test-edit"],
      json: values.json,
    });
    process.exit(report.exitCode);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({ suite: "verify:guard", ok: false, exitCode: 1, error: msg }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`[test-guard] ERROR: ${msg}\n`);
    }
    process.exit(1);
  }
}

if (isDirectRun(import.meta.url)) {
  main();
}
