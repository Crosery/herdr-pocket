#!/usr/bin/env node
/**
 * Deterministic 4-way shard runner for `apps/desktop/test/*.test.ts`.
 *
 * Uses transitive relative-import graph analysis so EVERY test that directly or transitively
 * uses Headless Chromium / Vite / CDP helpers (e.g. `_v0347Renderer`, `_phoneSourceRuntime`)
 * runs strictly on `browser-1` or `browser-2` (`--test-concurrency=1`, with Chromium warmed),
 * while pure unit tests run in parallel on `unit-1` and `unit-2` (`--test-concurrency=2`).
 *
 * Usage:
 *   node scripts/verify/run-desktop-ci-shard.mjs --shard unit-1
 *   node scripts/verify/run-desktop-ci-shard.mjs --dry-run
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DESKTOP_CI_SHARDS = Object.freeze(["unit-1", "unit-2", "browser-1", "browser-2"]);

const BROWSER_DIRECT_HINT_RE =
  /\b(?:chromium|playwright|puppeteer|launchBrowser|withQaBrowser|startVite|findHeadlessChromeBinary|launchRenderer|runRendererProbe|checkStage|checkPhoneSources|_v0347Renderer|_phoneSourceRuntime|cdp)\b|Headless|createServer\(/i;
const RELATIVE_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[^;'"]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']|import\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DESKTOP_DIR = join(REPO_ROOT, "apps/desktop");
const DESKTOP_TEST_DIR = join(DESKTOP_DIR, "test");

function resolveLocalImport(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.mjs`, `${base}.js`, join(base, "index.ts")];
  for (const c of candidates) {
    if (statSync(c, { throwIfNoEntry: false })?.isFile()) return c;
  }
  return null;
}

/**
 * Returns true if `absFile` directly references browser/Chromium/Vite/CDP test tooling OR
 * transitively imports any helper inside `testDir` that does.
 */
export function fileUsesBrowserTestRuntime(absFile, testDir, cache = new Map(), visiting = new Set()) {
  const resolved = resolve(absFile);
  if (cache.has(resolved)) return cache.get(resolved);
  if (visiting.has(resolved)) return false;
  visiting.add(resolved);

  let src = "";
  try {
    src = readFileSync(resolved, "utf8");
  } catch {
    visiting.delete(resolved);
    cache.set(resolved, false);
    return false;
  }

  if (BROWSER_DIRECT_HINT_RE.test(src)) {
    visiting.delete(resolved);
    cache.set(resolved, true);
    return true;
  }

  const rootPrefix = resolve(testDir) + sep;
  // A nested helper must not reset the iterator of its importer.
  for (const match of src.matchAll(RELATIVE_IMPORT_RE)) {
    const spec = match[1] || match[2];
    if (!spec) continue;
    const dep = resolveLocalImport(resolved, spec);
    if (!dep || !dep.startsWith(rootPrefix)) continue;
    if (fileUsesBrowserTestRuntime(dep, testDir, cache, visiting)) {
      visiting.delete(resolved);
      cache.set(resolved, true);
      return true;
    }
  }

  visiting.delete(resolved);
  cache.set(resolved, false);
  return false;
}

export function partitionDesktopTests(testDir = DESKTOP_TEST_DIR) {
  const all = readdirSync(testDir)
    .filter((f) => f.endsWith(".test.ts"))
    .sort((a, b) => a.localeCompare(b));

  const cache = new Map();
  const unitFiles = [];
  const browserFiles = [];
  for (const file of all) {
    const abs = join(testDir, file);
    if (fileUsesBrowserTestRuntime(abs, testDir, cache)) browserFiles.push(`test/${file}`);
    else unitFiles.push(`test/${file}`);
  }

  const shards = {
    "unit-1": [],
    "unit-2": [],
    "browser-1": [],
    "browser-2": [],
  };

  unitFiles.forEach((f, idx) => {
    shards[idx % 2 === 0 ? "unit-1" : "unit-2"].push(f);
  });
  browserFiles.forEach((f, idx) => {
    shards[idx % 2 === 0 ? "browser-1" : "browser-2"].push(f);
  });

  return { total: all.length, unitCount: unitFiles.length, browserCount: browserFiles.length, shards };
}

function main() {
  const args = process.argv.slice(2);
  let shard = "";
  let dryRun = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--shard" && args[i + 1]) {
      shard = args[i + 1];
      i += 1;
    } else if (args[i] === "--dry-run") {
      dryRun = true;
    }
  }

  const plan = partitionDesktopTests();
  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          total: plan.total,
          unitCount: plan.unitCount,
          browserCount: plan.browserCount,
          counts: Object.fromEntries(Object.entries(plan.shards).map(([k, v]) => [k, v.length])),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!Object.prototype.hasOwnProperty.call(plan.shards, shard)) {
    console.error(`Invalid --shard ${JSON.stringify(shard)}; expected one of: ${Object.keys(plan.shards).join(", ")}`);
    process.exit(2);
  }

  const files = plan.shards[shard];
  const isBrowserShard = shard.startsWith("browser-");
  const concurrency = isBrowserShard ? "1" : "2";
  console.log(`[desktop-ci-shard] shard=${shard} files=${files.length}/${plan.total} concurrency=${concurrency}`);
  if (files.length === 0) return;

  execFileSync(
    process.execPath,
    ["--import", "./test/_loader.mjs", "--test", `--test-concurrency=${concurrency}`, ...files],
    { cwd: DESKTOP_DIR, stdio: "inherit" },
  );
}

const isDirectEntry =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) main();
