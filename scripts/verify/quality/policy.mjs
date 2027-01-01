// Standalone by design: CI extracts this file from the target commit and
// executes it BEFORE installing dependencies or executing candidate code.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd();
}

export const testPath = p => /^(?:tests\/|(?:apps|packages)\/[^/]+\/test\/|apps\/desktop\/src-tauri\/tests\/)/.test(p);
export const harnessPath = p => p.startsWith("scripts/verify/") && p.endsWith(".mjs") ||
  /^scripts\/verify\/(perf-budgets|anti-fake-legacy-ratchet)\.json$/.test(p) ||
  p === "scripts/verify/quality/approved-test-edits.json";
const workflow = p => /^\.github\/workflows\/(ci|quality|release)\.yml$/.test(p);
export const POLICY_PATH = "scripts/verify/quality/policy.mjs";
const POLICY = POLICY_PATH;
export const APPROVED_TEST_EDITS_PATH = "scripts/verify/quality/approved-test-edits.json";
const SIZE = "scripts/verify/file-size-ratchet.json";
const BLOB_SHA_RE = /^[0-9a-f]{40}$/;
const packageFile = /^((?:apps|packages|plugins)\/[^/]+)\//;
const code = /\.(?:[cm]?[jt]sx?|rs|ets|css)$/;
export const packageTest = p => /^(?:apps|packages)\/[^/]+\/test\/[^/]+\.test\.ts$/.test(p);
const rootTest = p => /^tests\/(contracts|e2e|simulation|bugs)\/.+\.test\.ts$/.test(p);
const nativeTest = p => /^apps\/desktop\/src-tauri\/tests\/[^/]+\.rs$/.test(p);

// Freeze the cohort at the parent of the very first policy installation.
// A test promoted in one release must not disappear from the next release's run.
export function promotedTests(root) {
  const first = git(root, "log", "--first-parent", "--format=%H", "--diff-filter=A", "--", POLICY)
    .split("\n").at(-1);
  if (!first) return []; // pre-installation replay
  const parent = git(root, "rev-list", "--parents", "-1", first).split(" ")[1];
  if (!parent) return git(root, "ls-files", "-z").split("\0").filter(packageTest);
  return git(root, "diff", "--no-renames", "--name-only", "-z", "--diff-filter=AM", parent, "--", "apps", "packages")
    .split("\0").filter(packageTest);
}

function tighter(root, base) {
  const a = JSON.parse(git(root, "show", base + ":" + SIZE));
  const b = JSON.parse(readFileSync(resolve(root, SIZE)));
  return Number.isSafeInteger(b.maxNewFileLines) && b.maxNewFileLines <= a.maxNewFileLines &&
    Object.entries(b.files).every(([path, count]) => Number.isSafeInteger(count) && count <= a.files[path]);
}

// Only count tests that the paired runner discovers or the mandatory Rust
// job compiles. For cross-package coverage require a direct import of the
// changed package, not an unrelated guardrail or a new markdown file.
function covers(root, file, pkg) {
  if (packageTest(file) || nativeTest(file)) return file.startsWith(pkg + "/");
  if (!rootTest(file)) return false;
  const text = readFileSync(resolve(root, file), "utf8");
  const target = resolve(root, pkg) + "/";
  return [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)["']([^"']+)["']/g)].some(([, spec]) =>
    spec === "@herdr-pocket/" + pkg.split("/")[1] ||
    (spec.startsWith(".") && resolve(root, file, "..", spec).startsWith(target)));
}

export function hasPolicyOn(root, commit) {
  return Boolean(git(root, "ls-tree", "--name-only", commit, "--", POLICY));
}

function loadApprovedTestEdits(root) {
  const full = resolve(root, APPROVED_TEST_EDITS_PATH);
  if (!existsSync(full)) return [];
  const parsed = JSON.parse(readFileSync(full, "utf8"));
  if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) {
    throw new Error(`Invalid ${APPROVED_TEST_EDITS_PATH}: expected { version: 1, entries: [] }`);
  }
  return parsed.entries;
}

function blobShaOrNull(root, spec) {
  try {
    const out = git(root, "rev-parse", "--verify", "--end-of-options", spec);
    return BLOB_SHA_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

function diskBlobShaOrNull(root, relPath) {
  const full = resolve(root, relPath);
  if (!existsSync(full)) return null;
  const out = git(root, "hash-object", "--", relPath);
  return BLOB_SHA_RE.test(out) ? out : null;
}

function isPinnedApprovedEdit(root, base, relPath, entries) {
  const baseBlob = blobShaOrNull(root, `${base}:${relPath}`);
  const headBlob = diskBlobShaOrNull(root, relPath);
  if (!baseBlob || !headBlob) return false;
  return entries.some(entry =>
    entry &&
    entry.path === relPath &&
    BLOB_SHA_RE.test(entry.baseBlob) &&
    BLOB_SHA_RE.test(entry.headBlob) &&
    entry.baseBlob === baseBlob &&
    entry.headBlob === headBlob &&
    typeof entry.reason === "string" && entry.reason.trim().length > 0 &&
    typeof entry.auditedBy === "string" && entry.auditedBy.trim().length > 0
  );
}

export function inspectPolicy(root, ref) {
  const base = git(root, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
  git(root, "merge-base", "--is-ancestor", base, "HEAD");
  const initial = !hasPolicyOn(root, base);
  const approvedEntries = loadApprovedTestEdits(root);
  // Compare to disk, not just HEAD. Renames are deletions plus additions.
  const diff = filter => git(root, "diff", "--no-renames", "--name-only", "-z", "--diff-filter=" + filter, base, "--")
    .split("\0").filter(Boolean);
  const changed = diff("MDTUXB");
  const approvedEdits = [];
  const violations = changed.filter(p => {
    if (testPath(p)) {
      if (isPinnedApprovedEdit(root, base, p, approvedEntries)) {
        approvedEdits.push(p);
        return false;
      }
      return true;
    }
    return !initial && (harnessPath(p) || workflow(p));
  });
  if (changed.includes(SIZE) && !tighter(root, base)) violations.push(SIZE);
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json")));
  if (pkg.scripts?.["verify:benchmark"] !== "node scripts/verify/run-benchmarks.mjs") violations.push("package.json#verify:benchmark");
  const newFiles = [...diff("A"), ...git(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)];
  const additions = newFiles.filter(p => packageTest(p) || nativeTest(p) || rootTest(p));
  // A corrected package test is never new coverage. Replay the original
  // file on the base and the proposed revision on the candidate, even
  // when the edit itself is still awaiting independent policy review.
  const revisedTests = changed.filter(packageTest);
  const required = new Set();
  for (const f of [...changed, ...newFiles]) {
    const owner = f.match(packageFile)?.[1];
    if (owner && !testPath(f) && code.test(f) && !f.includes("/dist/")) required.add(owner);
  }
  for (const owner of required) {
    if (!additions.some(file => covers(root, file, owner))) violations.push("missing new regression test: " + owner);
  }
  return { base, initial, additions, revisedTests, approvedEdits, violations, ok: violations.length === 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = inspectPolicy(process.cwd(), process.argv[2]);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
