import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { previousRelease } from "../../scripts/verify/quality/lab.mjs";
import {
  APPROVED_TEST_EDITS_PATH,
  POLICY_PATH,
  hasPolicyOn,
  inspectPolicy,
} from "../../scripts/verify/quality/policy.mjs";

const REAL_POLICY_SOURCE = readFileSync(POLICY_PATH, "utf8");

function createTempRepo(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "hp-policy-grad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  run("init", "-b", "main");
  run("config", "user.name", "Test Bot");
  run("config", "user.email", "test@pocket.example.com");
  return dir;
}

function writeRel(repo: string, rel: string, content: string): void {
  const full = join(repo, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function commitAll(repo: string, message: string): string {
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", message], { cwd: repo, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trimEnd();
}

function tagCommit(repo: string, tag: string): void {
  execFileSync("git", ["tag", tag], { cwd: repo });
}

test("blob-SHA-pinned approved test edits pass only on exact byte match and fail on 1-byte drift or unpinned edits", (t) => {
  const repo = createTempRepo(t);
  writeRel(repo, "package.json", JSON.stringify({ scripts: { "verify:benchmark": "node scripts/verify/run-benchmarks.mjs" } }));
  writeRel(repo, "apps/demo/test/pinned.test.ts", "export const v = 1;\n");
  writeRel(repo, "apps/demo/test/unpinned.test.ts", "export const u = 1;\n");
  writeRel(repo, POLICY_PATH, REAL_POLICY_SOURCE);
  const baseCommit = commitAll(repo, "base");

  const baseBlob = execFileSync("git", ["rev-parse", `${baseCommit}:apps/demo/test/pinned.test.ts`], {
    cwd: repo,
    encoding: "utf8",
  }).trimEnd();
  const revisedContent = "export const v = 2;\n";
  writeRel(repo, "apps/demo/test/pinned.test.ts", revisedContent);
  const headBlob = execFileSync("git", ["hash-object", "--", "apps/demo/test/pinned.test.ts"], {
    cwd: repo,
    encoding: "utf8",
  }).trimEnd();

  writeRel(
    repo,
    APPROVED_TEST_EDITS_PATH,
    JSON.stringify({
      version: 1,
      entries: [
        {
          path: "apps/demo/test/pinned.test.ts",
          baseBlob,
          headBlob,
          reason: "Exact audited contract update.",
          auditedBy: "test-auditor",
        },
      ],
    }),
  );

  // (a) Exact baseBlob + headBlob match passes (note: manifest itself is a harness file, checked only when !initial; here base has POLICY so commit manifest on base-side check via initial repo or test direct test-file verdict).
  const exactReport = inspectPolicy(repo, baseCommit);
  assert.deepEqual(exactReport.approvedEdits, ["apps/demo/test/pinned.test.ts"]);
  assert.equal(exactReport.violations.includes("apps/demo/test/pinned.test.ts"), false);

  // (b) 1-byte mutation to pinned test immediately hard-fails.
  writeRel(repo, "apps/demo/test/pinned.test.ts", revisedContent + " ");
  const driftedReport = inspectPolicy(repo, baseCommit);
  assert.deepEqual(driftedReport.approvedEdits, []);
  assert.equal(driftedReport.violations.includes("apps/demo/test/pinned.test.ts"), true);
  assert.equal(driftedReport.ok, false);

  // (c) Unpinned modified protected test immediately hard-fails.
  writeRel(repo, "apps/demo/test/pinned.test.ts", revisedContent);
  writeRel(repo, "apps/demo/test/unpinned.test.ts", "export const u = 999;\n");
  const unpinnedReport = inspectPolicy(repo, baseCommit);
  assert.equal(unpinnedReport.violations.includes("apps/demo/test/unpinned.test.ts"), true);
  assert.equal(unpinnedReport.ok, false);
});

test("bootstrap anchor fallback runs strictly when published base predates policy.mjs and never triggers afterward", (t) => {
  const repo = createTempRepo(t);
  writeRel(repo, "package.json", JSON.stringify({ scripts: { "verify:benchmark": "node scripts/verify/run-benchmarks.mjs" } }));
  const v1 = commitAll(repo, "legacy release without policy");
  tagCommit(repo, "v1.0.0");
  assert.equal(hasPolicyOn(repo, v1), false);

  writeRel(repo, POLICY_PATH, REAL_POLICY_SOURCE);
  const v1Beta = commitAll(repo, "prerelease introducing policy");
  tagCommit(repo, "v1.1.0-beta.1");
  assert.equal(hasPolicyOn(repo, v1Beta), true);

  writeRel(repo, "README.md", "candidate\n");
  commitAll(repo, "candidate");

  // One-time bootstrap: v1.0.0 predates policy.mjs -> anchors to latest train tag v1.1.0-beta.1.
  const bootstrapped = previousRelease(repo, "v1.0.0");
  assert.equal(bootstrapped.tag, "v1.1.0-beta.1");
  assert.equal(bootstrapped.commit, v1Beta);
  assert.equal(bootstrapped.bootstrap, true);
  assert.equal(bootstrapped.requestedTag, "v1.0.0");

  // Post-bootstrap: v1.1.0-beta.1 already carries policy.mjs -> NEVER falls back.
  writeRel(repo, "CHANGELOG.md", "next\n");
  const v1Next = commitAll(repo, "next release");
  tagCommit(repo, "v1.1.0");
  writeRel(repo, "NOTES.md", "future\n");
  commitAll(repo, "future candidate");

  const postBootstrap = previousRelease(repo, "v1.1.0-beta.1");
  assert.equal(postBootstrap.tag, "v1.1.0-beta.1");
  assert.equal(postBootstrap.commit, v1Beta);
  assert.equal(postBootstrap.bootstrap, false);
  assert.notEqual(postBootstrap.commit, v1Next);
});
