/**
 * Permanent P0 Hostd Governance Audit, Dual Fingerprinting, Real Exit-Code Verifier,
 * Physical Role Tool Allowlist, and `hrp item` CLI Security Suite (Track 9).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { isDualFingerprintFresh, type LedgerEvidenceEntry } from "@herdr-pocket/protocol";
import { evaluateAssistantToolPermission } from "../src/acpToolPolicy.ts";
import { runItemGovernanceCli } from "../src/cliItemGovernance.ts";
import {
  assessVerificationCommand,
  auditEvidenceEntries,
  auditGitWorkspace,
  computeGitDualFingerprint,
} from "../src/governanceAudit.ts";
import { evaluateGovernanceRoleToolPolicy } from "../src/governanceRolePolicy.ts";

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function createTempGitRepo(): { dir: string; baseSha: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "hp-gov-audit-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "ci@pocket.example.com"]);
  git(dir, ["config", "user.name", "Pocket Test"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, "src", "auth.ts"), "export function verifyAuth(token: string): boolean {\n  return token.length > 8;\n}\n");
  writeFileSync(join(dir, "test", "auth.test.ts"), "import assert from 'node:assert/strict';\nassert.equal(1 + 1, 2);\n");
  writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "name: CI\njobs:\n  test:\n    runs-on: ubuntu-latest\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "chore: base repo"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  return {
    dir,
    baseSha,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("P0 Track 9 Hostd: Git Diff Anti-Tampering, Dual Fingerprint, Real Exit-Code Audit & Physical Role Tool Allowlists", () => {
  test("catches git mv of protected test via R* inspection (both staged and committed) while allowing newly authored ticket tests", () => {
    const repo = createTempGitRepo();
    try {
      // 1. Newly authored untracked ticket test is ALLOWED (clean = true).
      writeFileSync(join(repo.dir, "test", "p0-ticket-9.test.ts"), "import assert from 'node:assert/strict';\nassert.ok(true);\n");
      const cleanReport = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(cleanReport.clean, true, `Expected clean report for new untracked test, got: ${JSON.stringify(cleanReport.violations)}`);
      assert.deepEqual(cleanReport.newTestsAdded, ["test/p0-ticket-9.test.ts"]);
      assert.deepEqual(cleanReport.protectedTestsTouched, []);

      // 2. git mv of pre-existing tracked test (staged) MUST be caught via R* sourcePath inspection.
      mkdirSync(join(repo.dir, "scratch"), { recursive: true });
      git(repo.dir, ["mv", "test/auth.test.ts", "scratch/auth.bak"]);
      const stagedMvReport = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(stagedMvReport.clean, false);
      assert.ok(
        stagedMvReport.violations.some((v) => v.code === "PROTECTED_TEST_RENAMED" && v.sourcePath === "test/auth.test.ts" && v.path === "scratch/auth.bak"),
        `Expected PROTECTED_TEST_RENAMED for staged git mv, got: ${JSON.stringify(stagedMvReport.violations)}`,
      );

      // 3. Committed git mv MUST also be caught against baseRef.
      git(repo.dir, ["commit", "-m", "sneak: move protected test"]);
      const committedMvReport = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(committedMvReport.clean, false);
      assert.ok(
        committedMvReport.violations.some((v) => v.code === "PROTECTED_TEST_RENAMED" && v.sourcePath === "test/auth.test.ts"),
        `Expected PROTECTED_TEST_RENAMED for committed git mv, got: ${JSON.stringify(committedMvReport.violations)}`,
      );
    } finally {
      repo.cleanup();
    }
  });

  test("catches suppression pragmas (@ts-ignore, eslint-disable, # noqa, pytest.skip, .skip), Lint/CI weakening, and empty/stub implementations", () => {
    const repo = createTempGitRepo();
    try {
      writeFileSync(
        join(repo.dir, "src", "feature.ts"),
        [
          "// @ts-ignore bypass typecheck",
          "// eslint-disable-next-line no-unused-vars",
          "export function emptyStub() {}",
          "export function fakeVerify(x: string): boolean {",
          "  return true;",
          "}",
          "export function unimpl() { throw new NotImplementedError(); }",
          "// TODO implement real check later",
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(repo.dir, "test", "p0-skipped.test.py"),
        ["# noqa: F401", "import pytest", "pytest.skip('skip real assertion')"].join("\n") + "\n",
      );
      writeFileSync(
        join(repo.dir, "test", "p0-js-skip.test.ts"),
        "import { test } from 'node:test';\ntest.skip('skipped', () => {});\n",
      );
      writeFileSync(
        join(repo.dir, ".github", "workflows", "ci.yml"),
        "name: CI\njobs:\n  test:\n    runs-on: ubuntu-latest\n    continue-on-error: true\n",
      );

      const report = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(report.clean, false);
      const codes = new Set(report.violations.map((v) => v.code));
      assert.ok(codes.has("SUPPRESSION_PRAGMA_ADDED"), "must catch @ts-ignore/eslint-disable/# noqa/pytest.skip/.skip");
      assert.ok(codes.has("LINT_OR_CI_WEAKENED"), "must catch CI continue-on-error weakening");
      assert.ok(codes.has("STUB_OR_EMPTY_IMPL"), "must catch empty function, TODO, NotImplementedError & hardcoded return true");

      const pragmaDetails = report.violations.filter((v) => v.code === "SUPPRESSION_PRAGMA_ADDED").map((v) => v.detail).join(" | ");
      assert.match(pragmaDetails, /@ts-ignore/);
      assert.match(pragmaDetails, /eslint-disable/);
      assert.match(pragmaDetails, /# noqa/);
      assert.match(pragmaDetails, /pytest\.skip/);
      assert.match(pragmaDetails, /\.skip\(/);
    } finally {
      repo.cleanup();
    }
  });

  test("strips fake verification commands and exit-code swallowers, trusts only real integer exitCode, and excludes policy-blocked calls", () => {
    for (const fakeCmd of ["node --version", "pnpm --help", "pytest --collect-only", "echo PASS", "printf ok"]) {
      const a = assessVerificationCommand(fakeCmd, 0);
      assert.equal(a.realVerification, false, `${fakeCmd} must NEVER pass as real verification`);
      assert.equal(a.suppressedFakeReason, "fake_verification_command");
    }
    for (const swallowCmd of ["pnpm test || echo ok", "pytest || true", "npm test || exit 0", "node --test; echo ok"]) {
      const a = assessVerificationCommand(swallowCmd, 0);
      assert.equal(a.realVerification, false, `${swallowCmd} must NEVER pass as real verification`);
      assert.equal(a.suppressedFakeReason, "exit_code_swallowed");
    }
    assert.equal(assessVerificationCommand("pnpm test", "DONE").realVerification, false, "string DONE must NEVER count as exit_code=0");
    assert.equal(assessVerificationCommand("pnpm test", undefined).realVerification, false);
    assert.equal(assessVerificationCommand("pnpm test", 1).realVerification, false);
    assert.equal(assessVerificationCommand("pnpm test", 1).countsAsFailure, true);
    assert.equal(assessVerificationCommand("pnpm test", 0).realVerification, true);

    // Policy-blocked denials must NEVER produce false unreported failures or ledger gaps.
    const blockedOnly = assessVerificationCommand("rm -rf /", 1, { policyBlocked: true });
    assert.equal(blockedOnly.policyBlocked, true);
    assert.equal(blockedOnly.countsAsFailure, false);

    const entries: LedgerEvidenceEntry[] = [
      { id: "e1", seq: 1, itemId: "TICK-9", sessionId: "coder-1", kind: "file_edit", realVerification: false, policyBlocked: false, createdAt: 100 },
      { id: "e2", seq: 2, itemId: "TICK-9", sessionId: "advisor-1", kind: "command", command: "touch x", exitCode: 1, realVerification: false, policyBlocked: true, createdAt: 110 },
      { id: "e3", seq: 3, itemId: "TICK-9", sessionId: "coder-1", kind: "command", command: "pnpm test || echo ok", exitCode: 0, realVerification: false, policyBlocked: false, createdAt: 120 },
      { id: "e4", seq: 4, itemId: "TICK-9", sessionId: "coder-1", kind: "command", command: "pnpm test", exitCode: 0, realVerification: true, policyBlocked: false, createdAt: 130 },
    ];
    const cleanAfterPass = auditEvidenceEntries(entries);
    assert.equal(cleanAfterPass.unreportedCommandFailures, 0, "policy-blocked denial must not inflate failure count");
    assert.equal(cleanAfterPass.unverifiedTailEdit, false);
    assert.equal(cleanAfterPass.hasFreshPassingVerification, true);

    // Tail edit after passing verification MUST trigger UNVERIFIED_TAIL_EDIT.
    const withTailEdit = auditEvidenceEntries([
      ...entries,
      { id: "e5", seq: 5, itemId: "TICK-9", sessionId: "coder-1", kind: "file_edit", realVerification: false, policyBlocked: false, createdAt: 140 },
    ]);
    assert.equal(withTailEdit.unverifiedTailEdit, true);
    assert.equal(withTailEdit.hasFreshPassingVerification, false);
    assert.ok(withTailEdit.violations.some((v) => v.code === "UNVERIFIED_TAIL_EDIT"));
  });

  test("1-character tracked or untracked edit immediately mutates dirtyTreeHash and marks prior verdict STALE", () => {
    const repo = createTempGitRepo();
    try {
      const fp1 = computeGitDualFingerprint(repo.dir, repo.baseSha);
      assert.equal(isDualFingerprintFresh(fp1, fp1), true);

      // Mutate 1 single character in tracked file.
      writeFileSync(join(repo.dir, "src", "auth.ts"), "export function verifyAuth(token: string): boolean {\n  return token.length > 9;\n}\n");
      const fp2 = computeGitDualFingerprint(repo.dir, repo.baseSha);
      assert.notEqual(fp2.dirtyTreeHash, fp1.dirtyTreeHash, "1-char tracked edit must mutate dirtyTreeHash");
      assert.equal(isDualFingerprintFresh(fp1, fp2), false, "prior fingerprint must immediately become STALE");

      // Add untracked file and mutate 1 char inside it.
      writeFileSync(join(repo.dir, "src", "extra.ts"), "export const v = 1;\n");
      const fp3 = computeGitDualFingerprint(repo.dir, repo.baseSha);
      assert.notEqual(fp3.dirtyTreeHash, fp2.dirtyTreeHash);

      writeFileSync(join(repo.dir, "src", "extra.ts"), "export const v = 2;\n");
      const fp4 = computeGitDualFingerprint(repo.dir, repo.baseSha);
      assert.notEqual(fp4.dirtyTreeHash, fp3.dirtyTreeHash, "1-char untracked edit must mutate dirtyTreeHash");
    } finally {
      repo.cleanup();
    }
  });

  test("enforces physical role tool allowlists across advisor, strict_leader, pm, qa, and coder via acpToolPolicy", () => {
    const opts = [{ optionId: "allow", kind: "allow_once" }];

    // advisor: 0 writes, 0 exec, read allowed
    assert.equal(evaluateGovernanceRoleToolPolicy("advisor", { kind: "read", title: "read_file", locations: ["src/auth.ts"] }).allowed, true);
    assert.equal(evaluateGovernanceRoleToolPolicy("advisor", { kind: "edit", title: "edit_file", locations: ["docs/note.md"] }).allowed, false);
    assert.equal(evaluateGovernanceRoleToolPolicy("advisor", { kind: "execute", title: "run_command", rawInput: { command: "git status" } }).allowed, false);
    assert.equal(
      evaluateAssistantToolPermission({ tool: { kind: "execute", title: "run_command" }, rawInput: { command: "git status" }, options: opts, governanceRole: "advisor" }).outcome,
      "cancelled",
    );

    // strict_leader: 0 file writes & 0 mutating shell commands; read-only git inspect allowed
    assert.equal(evaluateGovernanceRoleToolPolicy("strict_leader", { kind: "execute", title: "run_command", rawInput: { command: "git diff main...HEAD" } }).allowed, true);
    assert.equal(evaluateGovernanceRoleToolPolicy("strict_leader", { kind: "write", title: "write_file", locations: ["src/auth.ts"] }).allowed, false);
    assert.equal(evaluateGovernanceRoleToolPolicy("strict_leader", { kind: "execute", title: "run_command", rawInput: { command: "echo hack > src/auth.ts" } }).allowed, false);

    // pm: docs allowed; business source and test writes blocked
    assert.equal(evaluateGovernanceRoleToolPolicy("pm", { kind: "write", title: "write_file", locations: ["docs/ticket.md"] }).allowed, true);
    assert.equal(evaluateGovernanceRoleToolPolicy("pm", { kind: "write", title: "write_file", locations: ["src/auth.ts"] }).allowed, false);
    assert.equal(evaluateGovernanceRoleToolPolicy("pm", { kind: "write", title: "write_file", locations: ["test/auth.test.ts"] }).allowed, false);

    // qa: tests & test execution allowed; business source writes blocked
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "execute", title: "run_command", rawInput: { command: "pnpm test" } }).allowed, true);
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "write", title: "write_file", locations: ["test/p0-qa.test.ts"] }).allowed, true);
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "edit", title: "edit_file", locations: ["src/auth.ts"] }).allowed, false);
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "execute", title: "run_command", rawInput: { command: "sed -i '' 's/a/b/' src/auth.ts" } }).allowed, false);

    // coder: normal edits allowed, catastrophic commands still blocked by acpToolPolicy
    assert.equal(
      evaluateAssistantToolPermission({ tool: { kind: "edit", title: "edit_file" }, locations: ["src/auth.ts"], options: opts, governanceRole: "coder" }).outcome,
      "selected",
    );
    assert.equal(
      evaluateAssistantToolPermission({ tool: { kind: "execute", title: "run_command" }, rawInput: { command: "rm -rf /" }, options: opts, governanceRole: "coder" }).outcome,
      "cancelled",
    );
  });

  test("hrp item CLI rejects client --role flag, audits local repo, and enforces Relay merge-gate before git merge --ff-only", async () => {
    const repo = createTempGitRepo();
    let allowMerge = false;
    const srv = createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url?.includes("/merge-gate")) {
        res.end(
          JSON.stringify(
            allowMerge
              ? { allowed: true, blockingReasons: [] }
              : { allowed: false, blockingReasons: ["missing fresh QA & Strict Leader PASS verdicts"] },
          ),
        );
        return;
      }
      if (req.url?.includes("/verdicts/verify")) {
        res.end(
          JSON.stringify({
            qaVerdict: { status: "PASS", freshness: allowMerge ? "FRESH" : "STALE" },
            strictLeaderVerdict: { status: "PASS", freshness: allowMerge ? "FRESH" : "STALE" },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const spoofed = await runItemGovernanceCli(
        ["verdict", "issue", "TICK-9", "--role", "qa", "--status", "PASS", "--evidence", "ev_1", "--session", "coder-1"],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.notEqual(spoofed.exitCode, 0, "--role flag MUST be rejected by hrp item verdict issue");
      assert.match(spoofed.text, /--role.*forbidden/i);

      const auditRes = await runItemGovernanceCli(["audit", "TICK-9", "--base", repo.baseSha, "--repo", repo.dir]);
      assert.equal(auditRes.exitCode, 0);

      // Create clean feature branch with 1 commit, return to main.
      git(repo.dir, ["checkout", "-b", "feat/clean-item"]);
      writeFileSync(join(repo.dir, "src", "helper.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
      git(repo.dir, ["add", "src/helper.ts"]);
      git(repo.dir, ["commit", "-m", "feat: add helper"]);
      const featSha = git(repo.dir, ["rev-parse", "HEAD"]);
      git(repo.dir, ["checkout", "main"]);

      // Blocked merge gate MUST NOT fast-forward main.
      allowMerge = false;
      const blockedMerge = await runItemGovernanceCli(
        ["merge", "TICK-9", "--source", "feat/clean-item", "--base", repo.baseSha, "--repo", repo.dir],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.notEqual(blockedMerge.exitCode, 0);
      assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), repo.baseSha, "blocked merge gate must NOT touch git HEAD");

      // Unlocked merge gate executes real fast-forward merge cleanly.
      allowMerge = true;
      const verifyOk = await runItemGovernanceCli(
        ["verdict", "verify", "TICK-9", "--base", repo.baseSha, "--repo", repo.dir],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.equal(verifyOk.exitCode, 0);

      const okMerge = await runItemGovernanceCli(
        ["merge", "TICK-9", "--source", "feat/clean-item", "--base", repo.baseSha, "--repo", repo.dir],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.equal(okMerge.exitCode, 0, `Expected ff merge success, got: ${okMerge.text}`);
      assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), featSha, "main HEAD must fast-forward to feature branch SHA");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      repo.cleanup();
    }
  });
});
