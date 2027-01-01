import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { arch, cpus, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../lib.mjs";
import { SCENARIO_SPECS } from "../benchmarkScenarios.mjs";
import { auditHardcoding } from "../hardcoding.mjs";
import { resolveChromeBinary } from "../scorecard/chromeHarness.mjs";
import { git, harnessPath, hasPolicyOn, inspectPolicy, testPath } from "./policy.mjs";

// Three is the smallest number of runs with an observed median and a
// distinguishable outlier. The gate checks ALL runs, not the best or median.
export const ROUNDS = 3;
const cli = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const read = file => JSON.parse(readFileSync(file, "utf8"));
const sha = input => createHash("sha256").update(input).digest("hex");

function describePreviousTag(root) {
  return git(root, "describe", "--first-parent", "--tags", "--match", "v[0-9]*", "--abbrev=0", "HEAD^");
}

function resolveAnchorCommit(root, tag) {
  if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag)) throw new Error("Invalid release identity");
  const commit = git(root, "rev-parse", "refs/tags/" + tag + "^{commit}");
  git(root, "merge-base", "--is-ancestor", commit, "HEAD^");
  return { tag, commit };
}

/**
 * Resolves the baseline tag for paired replay and hardcoding checks.
 * Strictly when the requested `published` release predates `policy.mjs` (one-time bootstrap),
 * anchors to the latest published prior tag on HEAD^'s first-parent history that already carries
 * the current platform train. Once `published` carries `policy.mjs`, fallback NEVER triggers.
 */
export function previousRelease(root = REPO_ROOT, published = "") {
  const requested = published ? resolveAnchorCommit(root, published) : resolveAnchorCommit(root, describePreviousTag(root));
  if (!published || hasPolicyOn(root, requested.commit)) {
    return { ...requested, bootstrap: false };
  }
  const trainTag = describePreviousTag(root);
  const train = resolveAnchorCommit(root, trainTag);
  if (train.commit === requested.commit || hasPolicyOn(root, train.commit)) {
    return { ...requested, bootstrap: true };
  }
  try {
    git(root, "merge-base", "--is-ancestor", requested.commit, train.commit);
    return { ...train, requestedTag: requested.tag, bootstrap: true };
  } catch {
    return { ...requested, bootstrap: true };
  }
}

// Newly registered package-level benchmarks must exercise both revisions.
// Never replace a released test or backport production code to the baseline.
export function installAddedScenarios(root, checkout) {
  const added = [];
  for (const {file} of SCENARIO_SPECS.flatMap(s => s.checks)) {
    if (!file || !testPath(file) || !file.endsWith(".test.ts")) continue;
    const src = join(root, file), dest = join(checkout, file);
    if (existsSync(dest)) continue;
    if (!lstatSync(src).isFile()) throw new Error("Invalid scenario: " + file);
    mkdirSync(dirname(dest), {recursive:true});
    const input = readFileSync(src);
    writeFileSync(dest, input, {flag:"wx"});
    added.push({ file, sha256:sha(input) });
  }
  return added;
}

function snapshot(root) {
  const files = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard",
    "--", "apps", "packages", "plugins", "crates", "tests", "scripts", ".github/workflows", "*.json", "pnpm-*.yaml")
    .split("\0").filter(Boolean).sort();
  const manifest = {};
  for (const file of files) {
    const full = join(root, file);
    if (!existsSync(full)) { manifest[file] = null; continue; }
    if (!lstatSync(full).isFile()) {
      if (testPath(file) || harnessPath(file)) throw new Error("Non-regular evidence input: " + file);
      continue;
    }
    manifest[file] = sha(readFileSync(full));
  }
  const harness = Object.fromEntries(Object.entries(manifest).filter(([file]) => harnessPath(file)));
  return { digest: sha(JSON.stringify(manifest)), harness: sha(JSON.stringify(harness)), files: Object.keys(harness) };
}

function command(cwd, exe, args, quiet) {
  execFileSync(exe, args, {
    cwd, stdio: quiet ? ["ignore", "ignore", "inherit"] : "inherit",
    shell: exe === cli && platform() === "win32",
  });
}

function prepare(root, dir, baseline, quiet) {
  mkdirSync(dir, { recursive: true });
  const started = performance.now();
  if (baseline) {
    for (const sub of [".", "apps/desktop", "apps/mobile"]) {
      command(join(root, sub), cli, ["install", "--frozen-lockfile", "--prefer-offline"], quiet);
    }
  }
  // Always rebuild production assets rather than measuring an unrelated old dist.
  command(join(root, "apps/desktop"), cli, ["build"], quiet);
  const input = snapshot(root);
  return { root, dir, input, buildDigest: bundleDigest(root), prepareMs: Math.round(performance.now() - started) };
}

function bundleDigest(root) {
  const dist = join(root, "apps/desktop/dist");
  const assets = readdirSync(dist, { recursive: true }).sort().filter(file => lstatSync(join(dist, file)).isFile())
    .map(file => [file, sha(readFileSync(join(dist, file)))]);
  if (!assets.some(([file]) => file === "index.html")) throw new Error("Missing production desktop bundle");
  return sha(JSON.stringify(assets));
}

function execute(target, phase, quiet, added = []) {
  if (!quiet) console.log("[quality]", target.dir.split(/[\\/]/).at(-1), phase);
  command(target.root, process.execPath, ["scripts/verify/quality/worker.mjs", phase, target.dir, ...added], quiet);
  const result = read(join(target.dir, phase + ".json"));
  (target.phases ??= {})[phase] = result.durationMs;
  return result.data;
}

export function collectPair({ quiet = false } = {}) {
  const root = REPO_ROOT;
  const published = process.env.GITHUB_ACTIONS === "true" ? process.env.QUALITY_PUBLISHED_BASE : "";
  const baseline = previousRelease(root, published);
  const head = git(root, "rev-parse", "HEAD");
  const policy = inspectPolicy(root, baseline.commit);
  const startedAt = new Date().toISOString();
  const startTick = performance.now();
  const runId = randomUUID();
  const out = join(root, "dist/benchmarks/runs", runId);
  mkdirSync(out, { recursive: true });
  const chrome = resolveChromeBinary();
  const meta = {
    runId, startedAt, baseline, head, policy,
    dirty: Boolean(git(root, "status", "--porcelain")),
    env: { node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model, cores: cpus().length,
      chrome: chrome ? execFileSync(chrome, ["--version"], { encoding: "utf8" }).trim() : null },
  };
  writeFileSync(join(out, "start.json"), JSON.stringify(meta, null, 2), { flag: "wx" });
  const scratch = mkdtempSync(join(tmpdir(), "pocket-replay-"));
  const checkout = join(scratch, "previous");
  let added = false;
  try {
    if (!quiet) console.log("[quality] " + baseline.tag + " → " + head.slice(0, 12) + " | " + out);
    git(root, "worktree", "add", "--quiet", "--detach", checkout, baseline.commit);
    added = true;
    // Same instruments, revision-specific production code, tests and frozen dependencies.
    const original = snapshot(root);
    for (const rel of original.files) {
      const dest = join(checkout, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(root, rel), dest);
    }
    meta.addedScenarios = installAddedScenarios(root, checkout);
    const before = prepare(checkout, join(out, "before"), true, quiet);
    const after = prepare(root, join(out, "after"), false, quiet);
    if (after.input.digest !== original.digest) throw new Error("Source changed during build");
    if (before.input.harness !== after.input.harness) throw new Error("Different measurement code");
    for (const target of [before, after]) {
      target.probe = execute(target, "probe", quiet);
      target.perf = [];
    }
    // Counterbalance run order; no simultaneous builds, tests or best-of-N retries.
    for (let i = 0; i < ROUNDS; i++) {
      for (const target of (i % 2 ? [after, before] : [before, after])) {
        target.perf.push(execute(target, "perf-" + i, quiet));
      }
    }
    for (const target of [before, after]) {
      const packageCohort = target === after
        ? [...policy.revisedTests, ...policy.additions] : policy.revisedTests;
      target.groups = execute(target, "regression", quiet, packageCohort);
      if (bundleDigest(target.root) !== target.buildDigest) throw new Error("Built assets changed during benchmark");
      if (snapshot(target.root).digest !== target.input.digest) throw new Error("Source changed during benchmark");
      delete target.root;
      delete target.dir;
      delete target.input.files;
    }
    // Outside timed workloads. The Git ledger uses the real tag, not the
    // scratch checkout where the common measurement harness has been copied.
    if (!quiet) console.log("[quality] full JS/TS literal inventory");
    try {
      meta.hardcoding = auditHardcoding({ root, base:baseline.commit, full:true });
      if (!meta.hardcoding.ok) policy.violations.push("new hardcoded values: " + meta.hardcoding.violations.length);
    } catch {
      policy.violations.push("incomplete hardcoding inventory");
    }
    policy.ok = policy.ok && policy.violations.length === 0;
    if (snapshot(root).digest !== original.digest) throw new Error("Source changed during hardcoding scan");
    if (previousRelease(root, published).commit !== baseline.commit) throw new Error("Release tag moved");
    if (head !== git(root, "rev-parse", "HEAD") || baseline.commit !== before.probe.report.commit ||
        head !== after.probe.report.commit) throw new Error("Benchmark commit mismatch");
    return { out, meta: { ...meta, finishedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - startTick) }, before, after };
  } finally {
    if (added) git(root, "worktree", "remove", "--force", checkout);
    rmSync(scratch, { recursive: true, force: true });
  }
}
