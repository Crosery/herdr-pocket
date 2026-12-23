#!/usr/bin/env node
/**
 * Nightly deep verification entry point.
 *
 * Runs:
 *   1. Repeat-consistency flake check (`--repeat 3` consecutive runs of fast.mjs)
 *   2. Root simulation suite (`tests/simulation/*.test.ts`, if present)
 *   3. Repository verification hygiene audit (`scripts/verify/hygiene.mjs`)
 *   4. Optional mutation-testing hook:
 *      - Without `--mutation-min`: exits cleanly with a clear skip notice when
 *        no mutation tool (Stryker / VERIFY_MUTATION_CMD) is installed.
 *      - With `--mutation-min <pct>` (e.g. `--mutation-min 80`): enforces that
 *        the mutation score meets or exceeds `<pct>%`.
 *
 * Usage:
 *   node scripts/verify/nightly.mjs [options]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  IS_WINDOWS,
  REPO_ROOT,
  VERIFY_DIR,
  WORKSPACE_RESOLVE_HOOK_IMPORT,
  buildWorkspaceTestEnv,
  commandExists,
  computeExitCode,
  isDirectRun,
  listFilesBySuffix,
  normalizeCliArgs,
  printSummary,
  runGit,
  runSteps,
  shuffleDeterministic,
  toNodeImportSpecifier,
  toPosixPath,
} from "./lib.mjs";
import { runBugRegressionSuite } from "./pr.mjs";

const USAGE = `Usage: node scripts/verify/nightly.mjs [options]

Nightly deep verification gate (flake detection, simulation, hygiene, mutation hook).

Options:
  --repeat <N>          Number of consecutive fast-gate runs for flake checks (default: 3)
  --bugs-only           Run ONLY the bug regression suite (tests/bugs/*-bugs.test.ts) with workspace resolution
  --stress-new <N>      Burn-in new/modified *.test.ts files N times in shuffled order (retry=0)
  --base <ref>          Optional git base ref used with --stress-new (<ref>...HEAD)
  --seed <N>            Deterministic integer seed for --stress-new shuffle order
  --mutation-min <pct>  Enforce minimum mutation score percentage (e.g. 80)
  --skip-desktop        Forwarded to fast.mjs
  --skip-rust           Forwarded to fast.mjs
  --skip-mobile         Forwarded to fast.mjs
  --filter <name>       Forwarded to fast.mjs (repeatable or comma-separated)
  --fail-fast           Stop after the first failed step
  --json                Emit machine-readable JSON summary to stdout
  -h, --help            Show this help message

Environment:
  VERIFY_MUTATION_CMD     Custom shell command to run mutation testing (e.g. Stryker or cargo-mutants)
  VERIFY_MUTATION_REPORT  Path to a Stryker JSON report file to evaluate
`;

const STRYKER_CONFIG_FILES = [
  "stryker.config.mjs",
  "stryker.config.js",
  "stryker.config.cjs",
  "stryker.config.json",
  "stryker.conf.mjs",
  "stryker.conf.js",
  "stryker.conf.json",
];

function findLocalStrykerBin() {
  const binName = IS_WINDOWS ? "stryker.cmd" : "stryker";
  const localBin = join(REPO_ROOT, "node_modules", ".bin", binName);
  if (existsSync(localBin)) return localBin;
  return null;
}

function hasStrykerConfig() {
  return STRYKER_CONFIG_FILES.some((f) => existsSync(join(REPO_ROOT, f)));
}

/**
 * Extracts a numeric mutation score percentage from a Stryker JSON report.
 */
export function extractMutationScoreFromJson(data) {
  if (!data || typeof data !== "object") return null;
  if (typeof data.mutationScore === "number" && Number.isFinite(data.mutationScore)) {
    return data.mutationScore;
  }
  if (
    data.metrics &&
    typeof data.metrics.mutationScore === "number" &&
    Number.isFinite(data.metrics.mutationScore)
  ) {
    return data.metrics.mutationScore;
  }
  if (data.files && typeof data.files === "object") {
    let detected = 0;
    let total = 0;
    for (const fileEntry of Object.values(data.files)) {
      const mutants = Array.isArray(fileEntry?.mutants) ? fileEntry.mutants : [];
      for (const m of mutants) {
        const st = String(m?.status ?? "");
        if (st === "Killed" || st === "Timeout") {
          detected += 1;
          total += 1;
        } else if (st === "Survived" || st === "NoCoverage") {
          total += 1;
        }
      }
    }
    if (total > 0) {
      return Number(((detected / total) * 100).toFixed(2));
    }
  }
  return null;
}

/**
 * Extracts a numeric mutation score percentage from Stryker CLI output text.
 */
export function extractMutationScoreFromText(text) {
  if (!text) return null;
  const clean = stripVTControlCharacters(String(text));
  const patterns = [
    /mutation score\s*[:=]\s*(\d+(?:\.\d+)?)\s*%/i,
    /All files\s*\|\s*(\d+(?:\.\d+)?)\s*\|/i,
    /Final mutation score\s*(?:of\s*)?(\d+(?:\.\d+)?)\s*%/i,
  ];
  for (const re of patterns) {
    const m = re.exec(clean);
    if (m) {
      const val = Number(m[1]);
      if (Number.isFinite(val)) return val;
    }
  }
  return null;
}

function buildMutationStep({ mutationMin }) {
  const thresholdActive = mutationMin !== null;
  const reportEnv = (process.env.VERIFY_MUTATION_REPORT ?? "").trim();
  const cmdEnv = (process.env.VERIFY_MUTATION_CMD ?? "").trim();
  const localStryker = findLocalStrykerBin();
  const globalStryker = !localStryker && commandExists("stryker");
  const strykerReady = Boolean((localStryker || globalStryker) && hasStrykerConfig());

  return {
    id: "mutation",
    name: thresholdActive
      ? `Mutation-testing hook (min ${mutationMin}%)`
      : "Mutation-testing hook (optional)",
    fn: async ({ json }) => {
      // Option 1: Evaluate an existing mutation report JSON directly.
      if (reportEnv) {
        const reportPath = resolve(REPO_ROOT, reportEnv);
        if (!existsSync(reportPath)) {
          return {
            ok: false,
            note: `VERIFY_MUTATION_REPORT file not found: ${reportEnv}`,
          };
        }
        let parsed;
        try {
          parsed = JSON.parse(readFileSync(reportPath, "utf8"));
        } catch (err) {
          return {
            ok: false,
            note: `Failed to parse VERIFY_MUTATION_REPORT: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        const score = extractMutationScoreFromJson(parsed);
        if (score === null) {
          return {
            ok: false,
            note: `Could not extract mutationScore from ${reportEnv}`,
          };
        }
        if (thresholdActive && score < mutationMin) {
          const msg = `Mutation score ${score.toFixed(2)}% is below required minimum ${mutationMin}%`;
          if (!json) process.stderr.write(`[mutation] FAIL: ${msg}\n`);
          return { ok: false, note: msg, details: { score, mutationMin } };
        }
        const note = thresholdActive
          ? `Mutation score ${score.toFixed(2)}% >= ${mutationMin}%`
          : `Mutation score ${score.toFixed(2)}%`;
        if (!json) process.stdout.write(`[mutation] PASS: ${note}\n`);
        return { ok: true, note, details: { score, mutationMin } };
      }

      // Option 2: Run custom VERIFY_MUTATION_CMD or detected Stryker binary.
      const hasRunner = Boolean(cmdEnv) || strykerReady;
      if (!hasRunner) {
        const notice =
          "Mutation tool not installed/configured (optional hook). Install Stryker (stryker.config.*) or cargo-mutants, or set VERIFY_MUTATION_CMD / VERIFY_MUTATION_REPORT.";
        if (thresholdActive) {
          const msg = `--mutation-min ${mutationMin} requested, but ${notice}`;
          if (!json) process.stderr.write(`[mutation] FAIL: ${msg}\n`);
          return { ok: false, note: msg };
        }
        if (!json) process.stdout.write(`[mutation] SKIP: ${notice}\n`);
        return { skip: true, note: notice };
      }

      let res;
      if (cmdEnv) {
        res = spawnSync(cmdEnv, {
          cwd: REPO_ROOT,
          shell: true,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        });
      } else {
        const cmd = localStryker ?? "stryker";
        res = spawnSync(cmd, ["run"], {
          cwd: REPO_ROOT,
          shell: IS_WINDOWS,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        });
      }

      const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
      if (!json && combined.trim()) {
        process.stdout.write(`${combined.trimEnd()}\n`);
      }

      if (res.error || res.status !== 0) {
        const code = typeof res.status === "number" ? res.status : 1;
        return {
          ok: false,
          exitCode: code || 1,
          note: res.error
            ? `Mutation command failed to spawn: ${res.error.message}`
            : `Mutation command exited with code ${code}`,
        };
      }

      let score = extractMutationScoreFromText(combined);
      const defaultReport = join(REPO_ROOT, "reports", "mutation", "mutation.json");
      if (score === null && existsSync(defaultReport)) {
        try {
          score = extractMutationScoreFromJson(JSON.parse(readFileSync(defaultReport, "utf8")));
        } catch {
          // ignore malformed default report
        }
      }

      if (thresholdActive) {
        if (score === null) {
          return {
            ok: false,
            note: `Mutation command succeeded, but no numeric score could be parsed to verify --mutation-min ${mutationMin}`,
          };
        }
        if (score < mutationMin) {
          return {
            ok: false,
            note: `Mutation score ${score.toFixed(2)}% is below required minimum ${mutationMin}%`,
            details: { score, mutationMin },
          };
        }
        return {
          ok: true,
          note: `Mutation score ${score.toFixed(2)}% >= ${mutationMin}%`,
          details: { score, mutationMin },
        };
      }

      return {
        ok: true,
        note: score !== null ? `Mutation score ${score.toFixed(2)}%` : "Mutation run passed",
        details: { score, mutationMin },
      };
    },
  };
}

function discoverChangedTestFiles(baseRef) {
  const candidates = new Set();
  if (baseRef) {
    const verify = runGit(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
    if (!verify.ok) {
      throw new Error(
        `Unable to resolve git base ref "${baseRef}" for --stress-new. Ensure the ref is fetched (e.g. fetch-depth: 0).`,
      );
    }
    let diff = runGit(["diff", "--name-only", "--diff-filter=AMR", "-z", `${baseRef}...HEAD`]);
    if (!diff.ok) {
      diff = runGit(["diff", "--name-only", "--diff-filter=AMR", "-z", `${baseRef}..HEAD`]);
    }
    if (!diff.ok) {
      throw new Error(`git diff failed for "${baseRef}" in --stress-new: ${diff.stderr.trim()}`);
    }
    for (const p of diff.stdout.split("\0").filter(Boolean)) {
      candidates.add(toPosixPath(p));
    }
  } else {
    const hasHead = runGit(["rev-parse", "--verify", "--quiet", "HEAD"]).ok;
    if (hasHead) {
      const diff = runGit(["diff", "--name-only", "--diff-filter=AMR", "-z", "HEAD"]);
      if (!diff.ok) {
        throw new Error(`git diff HEAD failed in --stress-new: ${diff.stderr.trim()}`);
      }
      for (const p of diff.stdout.split("\0").filter(Boolean)) {
        candidates.add(toPosixPath(p));
      }
    }
    const untracked = runGit(["ls-files", "--others", "--exclude-standard", "-z"]);
    if (!untracked.ok) {
      throw new Error(`git ls-files --others failed in --stress-new: ${untracked.stderr.trim()}`);
    }
    for (const p of untracked.stdout.split("\0").filter(Boolean)) {
      candidates.add(toPosixPath(p));
    }
  }

  return [...candidates]
    .filter(
      (p) =>
        p.endsWith(".test.ts") &&
        !p.startsWith("tests/bugs/") &&
        existsSync(join(REPO_ROOT, p)),
    )
    .sort((a, b) => a.localeCompare(b));
}

function buildStressNewStep({ stressNew, base, seed }) {
  let files;
  try {
    files = discoverChangedTestFiles(base);
  } catch (err) {
    return {
      id: "stress:new",
      name: `Burn-in stress (${stressNew}x shuffled)`,
      failReason: err instanceof Error ? err.message : String(err),
    };
  }
  if (files.length === 0) {
    return {
      id: "stress:new",
      name: `Burn-in stress (${stressNew}x shuffled)`,
      skipReason: "No new or modified passing *.test.ts files detected",
    };
  }

  const desktopLoaderAbs = join(REPO_ROOT, "apps", "desktop", "test", "_loader.mjs");
  const hasDesktopLoader = existsSync(desktopLoaderAbs);

  return {
    id: "stress:new",
    name: `Burn-in stress (${files.length} file${files.length === 1 ? "" : "s"} x ${stressNew}, seed=${seed})`,
    fn: async ({ json }) => {
      const desktopFiles = files.filter((f) => f.startsWith("apps/desktop/test/"));
      const standardFiles = files.filter((f) => !f.startsWith("apps/desktop/test/"));

      for (let round = 1; round <= stressNew; round++) {
        const roundSeed = (seed + round * 1009) >>> 0;
        const batches = [];
        const testEnv = buildWorkspaceTestEnv();
        if (standardFiles.length > 0) {
          batches.push({
            cwd: REPO_ROOT,
            env: testEnv,
            args: [
              "--import",
              WORKSPACE_RESOLVE_HOOK_IMPORT,
              "--test",
              ...shuffleDeterministic(standardFiles, roundSeed),
            ],
          });
        }
        if (desktopFiles.length > 0) {
          const relDesktop = desktopFiles.map((f) => f.slice("apps/desktop/".length));
          const ordered = shuffleDeterministic(relDesktop, roundSeed ^ 0x9e3779b9);
          const desktopLoaderImport = toNodeImportSpecifier(desktopLoaderAbs);
          batches.push({
            cwd: join(REPO_ROOT, "apps", "desktop"),
            env: testEnv,
            args: hasDesktopLoader
              ? ["--import", WORKSPACE_RESOLVE_HOOK_IMPORT, "--import", desktopLoaderImport, "--test", ...ordered]
              : ["--import", WORKSPACE_RESOLVE_HOOK_IMPORT, "--test", ...ordered],
          });
        }

        for (const batch of batches) {
          const res = spawnSync(process.execPath, batch.args, {
            cwd: batch.cwd,
            env: batch.env,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
          });
          if (res.error || res.status !== 0) {
            const msg = `Burn-in failed on round ${round}/${stressNew} (seed=${roundSeed}, exit=${res.status ?? 1})`;
            if (!json) {
              process.stderr.write(`${res.stdout ?? ""}${res.stderr ?? ""}\n[stress] FAIL: ${msg}\n`);
            }
            return {
              ok: false,
              exitCode: typeof res.status === "number" && res.status > 0 ? res.status : 1,
              note: msg,
              details: { round, seed: roundSeed, files },
            };
          }
        }
      }

      const note = `${files.length} file(s) passed ${stressNew}/${stressNew} shuffled rounds (seed=${seed})`;
      if (!json) process.stdout.write(`[stress] PASS: ${note}\n`);
      return { ok: true, note, details: { rounds: stressNew, seed, files } };
    },
  };
}

export function buildNightlySteps(options = {}) {
  const {
    repeat = 3,
    bugsOnly = false,
    stressNew = 0,
    base = "",
    seed = 20260101,
    mutationMin = null,
    skipDesktop = false,
    skipRust = false,
    skipMobile = false,
    filters = [],
  } = options;

  if (bugsOnly) {
    return [
      {
        id: "tests:bugs",
        name: "Nightly bug regression suite (tests/bugs/*-bugs.test.ts)",
        fn: async ({ json }) => await runBugRegressionSuite({ json }),
      },
    ];
  }

  const fastBaseArgs = [join(VERIFY_DIR, "fast.mjs")];
  if (skipDesktop) fastBaseArgs.push("--skip-desktop");
  if (skipRust) fastBaseArgs.push("--skip-rust");
  if (skipMobile) fastBaseArgs.push("--skip-mobile");
  for (const f of filters) {
    fastBaseArgs.push("--filter", f);
  }

  const steps = [];
  for (let i = 1; i <= repeat; i++) {
    steps.push({
      id: `repeat:${i}/${repeat}`,
      name: `Repeat-consistency fast gate (run ${i} of ${repeat})`,
      command: process.execPath,
      args: [...fastBaseArgs],
      cwd: REPO_ROOT,
    });
  }

  if (stressNew > 0) {
    steps.push(buildStressNewStep({ stressNew, base, seed }));
  }

  const simDir = join(REPO_ROOT, "tests", "simulation");
  const simFiles = listFilesBySuffix(simDir, ".test.ts").map((abs) =>
    toPosixPath(relative(REPO_ROOT, abs)),
  );

  if (simFiles.length > 0) {
    steps.push({
      id: "tests:simulation",
      name: `Root simulation tests (${simFiles.length} file${simFiles.length === 1 ? "" : "s"})`,
      command: process.execPath,
      args: ["--import", WORKSPACE_RESOLVE_HOOK_IMPORT, "--test", ...simFiles],
      cwd: REPO_ROOT,
      env: buildWorkspaceTestEnv(),
      minExecutedTests: 1,
    });
  } else {
    steps.push({
      id: "tests:simulation",
      name: "Root simulation tests (tests/simulation/*.test.ts)",
      skipReason: "No files matched tests/simulation/*.test.ts",
    });
  }

  steps.push({
    id: "hygiene",
    name: "Repository verification hygiene audit",
    command: process.execPath,
    args: [join(VERIFY_DIR, "hygiene.mjs")],
    cwd: REPO_ROOT,
  });

  steps.push(buildMutationStep({ mutationMin }));

  return steps;
}

export async function runNightly(options = {}) {
  const repeat = options.repeat ?? 3;
  const steps = buildNightlySteps(options);
  const { results, totalMs } = await runSteps(steps, {
    json: options.json ?? false,
    failFast: options.failFast ?? false,
  });

  const repeatResults = results.filter((r) => r.id.startsWith("repeat:"));
  const repeatPassed = repeatResults.filter((r) => r.status === "pass").length;
  const repeatFailed = repeatResults.filter((r) => r.status === "fail").length;
  const flaky = repeatPassed > 0 && repeatFailed > 0;

  if (!options.json && repeat > 1) {
    const consistencyNote = flaky
      ? `FLAKY DETECTED (${repeatPassed}/${repeatResults.length} passed, ${repeatFailed}/${repeatResults.length} failed)`
      : repeatFailed === 0
        ? `CONSISTENT PASS (${repeatPassed}/${repeatResults.length} runs passed)`
        : `CONSISTENT FAIL (${repeatFailed}/${repeatResults.length} runs failed)`;
    process.stdout.write(`\n[nightly] Repeat-consistency verdict: ${consistencyNote}\n`);
  }

  printSummary("verify:nightly", results, {
    totalMs,
    json: options.json ?? false,
    extra: {
      repeatConsistency: {
        requestedRuns: repeat,
        executedRuns: repeatResults.length,
        passed: repeatPassed,
        failed: repeatFailed,
        flaky,
      },
    },
  });

  return { exitCode: computeExitCode(results), results, totalMs, flaky };
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        repeat: { type: "string", default: "3" },
        "bugs-only": { type: "boolean", default: false },
        "stress-new": { type: "string" },
        base: { type: "string" },
        seed: { type: "string", default: "20260101" },
        "mutation-min": { type: "string" },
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

  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1) {
    process.stderr.write(`ERROR: --repeat must be a positive integer (got "${values.repeat}").\n`);
    process.exit(2);
  }

  let stressNew = 0;
  if (values["stress-new"] !== undefined) {
    stressNew = Number(values["stress-new"]);
    if (!Number.isInteger(stressNew) || stressNew < 1) {
      process.stderr.write(
        `ERROR: --stress-new must be a positive integer (got "${values["stress-new"]}").\n`,
      );
      process.exit(2);
    }
  }

  const seed = Number(values.seed);
  if (!Number.isInteger(seed) || seed < 0) {
    process.stderr.write(`ERROR: --seed must be a non-negative integer (got "${values.seed}").\n`);
    process.exit(2);
  }

  let mutationMin = null;
  if (values["mutation-min"] !== undefined) {
    const parsedMin = Number(values["mutation-min"]);
    if (!Number.isFinite(parsedMin) || parsedMin < 0 || parsedMin > 100) {
      process.stderr.write(
        `ERROR: --mutation-min must be a number between 0 and 100 (got "${values["mutation-min"]}").\n`,
      );
      process.exit(2);
    }
    mutationMin = parsedMin;
  }

  const { exitCode } = await runNightly({
    repeat,
    bugsOnly: values["bugs-only"],
    stressNew,
    base: values.base ?? "",
    seed,
    mutationMin,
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
