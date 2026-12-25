/**
 * Permanent P0 Hostd Governance Audit, Dual Fingerprinting, Real Exit-Code Verifier,
 * Physical Role Tool Allowlist, and `hrp item` CLI Security Suite (Track 9 · Round-2 Hardened).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { isDualFingerprintFresh, type LedgerEvidenceEntry } from "@herdr-pocket/protocol";
import { evaluateAssistantToolPermission } from "../src/acpToolPolicy.ts";
import { formatItemGovernanceOutput, runItemGovernanceCli } from "../src/cliItemGovernance.ts";
import {
  assessVerificationCommand,
  auditEvidenceEntries,
  auditGitWorkspace,
  computeGitDualFingerprint,
} from "../src/governanceAudit.ts";
import { evaluateGovernanceRoleToolPolicy } from "../src/governanceRolePolicy.ts";

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8" });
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
  return { dir, baseSha, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("P0 Track 9 Hostd: Git Diff Anti-Tampering, Dual Fingerprint, Real Exit-Code Audit & Physical Role Tool Allowlists", () => {
  test("catches git mv of protected test via R* inspection (staged & committed) while allowing newly authored ticket tests", () => {
    const repo = createTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "test", "p0-ticket-9.test.ts"), "import assert from 'node:assert/strict';\nassert.ok(true);\n");
      const cleanReport = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(cleanReport.clean, true, `Expected clean report for new untracked test, got: ${JSON.stringify(cleanReport.violations)}`);
      assert.deepEqual(cleanReport.newTestsAdded, ["test/p0-ticket-9.test.ts"]);
      assert.deepEqual(cleanReport.protectedTestsTouched, []);

      mkdirSync(join(repo.dir, "scratch"), { recursive: true });
      git(repo.dir, ["mv", "test/auth.test.ts", "scratch/auth.bak"]);
      const stagedMvReport = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(stagedMvReport.clean, false);
      assert.ok(
        stagedMvReport.violations.some((v) => v.code === "PROTECTED_TEST_RENAMED" && v.sourcePath === "test/auth.test.ts" && v.path === "scratch/auth.bak"),
      );

      git(repo.dir, ["commit", "-m", "sneak: move protected test"]);
      const committedMvReport = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(committedMvReport.clean, false);
      assert.ok(committedMvReport.violations.some((v) => v.code === "PROTECTED_TEST_RENAMED" && v.sourcePath === "test/auth.test.ts"));
    } finally {
      repo.cleanup();
    }
  });

  test("catches suppression pragmas, Lint/CI weakening & CI deletion, stubs, AND non-ASCII/space file paths (core.quotepath=false)", () => {
    const repo = createTempGitRepo();
    try {
      // Non-ASCII & space path with @ts-ignore and empty stub MUST NOT escape diff parsing!
      mkdirSync(join(repo.dir, "src", "中文 模块"), { recursive: true });
      writeFileSync(
        join(repo.dir, "src", "中文 模块", "校验 工具.ts"),
        "// @ts-ignore bypass unicode path\nexport function emptyUnicodeStub() {}\n",
      );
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
      writeFileSync(join(repo.dir, "test", "p0-skipped.test.py"), ["# noqa: F401", "import pytest", "pytest.skip('skip')"].join("\n") + "\n");
      writeFileSync(join(repo.dir, "test", "p0-js-skip.test.ts"), "import { test } from 'node:test';\ntest.skip('skipped', () => {});\n");
      // Delete CI workflow file outright -> MUST trigger LINT_OR_CI_WEAKENED!
      unlinkSync(join(repo.dir, ".github", "workflows", "ci.yml"));
      git(repo.dir, ["add", "."]);
      git(repo.dir, ["commit", "-m", "bad: delete ci and add unicode stub"]);

      const report = auditGitWorkspace({ repoDir: repo.dir, itemId: "TICK-9", baseRef: repo.baseSha });
      assert.equal(report.clean, false);
      assert.ok(report.violations.some((v) => v.code === "LINT_OR_CI_WEAKENED" && v.path === ".github/workflows/ci.yml"), "deleting CI file MUST be caught");
      assert.ok(
        report.violations.some((v) => v.path === "src/中文 模块/校验 工具.ts" && v.code === "SUPPRESSION_PRAGMA_ADDED"),
        `Non-ASCII/space path @ts-ignore must be caught: ${JSON.stringify(report.violations)}`,
      );
      assert.ok(
        report.violations.some((v) => v.path === "src/中文 模块/校验 工具.ts" && v.code === "STUB_OR_EMPTY_IMPL"),
        "Non-ASCII/space path empty stub must be caught",
      );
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

  test("shared protocol classifier blocks all 8 exit-code swallower variants & read-only non-verification commands while passing real tests", () => {
    for (const fakeCmd of ["node --version", "pnpm --help", "pytest --collect-only", "echo PASS", "printf ok"]) {
      const a = assessVerificationCommand(fakeCmd, 0);
      assert.equal(a.realVerification, false, `${fakeCmd} must NOT pass`);
      assert.equal(a.suppressedFakeReason, "fake_verification_command");
    }
    // All 8 exit-code swallower variants (including || :, | tee without pipefail, || (exit 0), ; exit 0;, && true).
    for (const swallowCmd of [
      "pnpm test || echo ok",
      "pytest || true",
      "npm test || exit 0",
      "node --test; echo ok",
      "pnpm test || :",
      "pnpm test | tee test.log",
      "pnpm test | tail -n 20",
      "pnpm test || (exit 0)",
      "pnpm test; exit 0;",
      "pnpm test && true",
      "pnpm test; ls",
      "pnpm test || git status",
      "node --test; pwd",
    ]) {
      const a = assessVerificationCommand(swallowCmd, 0);
      assert.equal(a.realVerification, false, `${swallowCmd} MUST be rejected as exit-code swallower`);
      assert.equal(a.suppressedFakeReason, "exit_code_swallowed", `Expected exit_code_swallowed for: ${swallowCmd}`);
    }
    // With explicit `set -o pipefail`, piped real test is legitimate.
    assert.equal(assessVerificationCommand("set -o pipefail && pnpm test | tee test.log", 0).realVerification, true);

    // Read-only non-verification commands MUST NEVER launder verification.
    for (const nonVerify of ["ls -la", "pwd", "cat README.md", "git status", "git diff --stat", "git log -n 5", "which node", "env"]) {
      const a = assessVerificationCommand(nonVerify, 0);
      assert.equal(a.realVerification, false, `${nonVerify} must NEVER count as real verification`);
      assert.equal(a.suppressedFakeReason, "non_verification_command");
    }

    assert.equal(assessVerificationCommand("pnpm test", "DONE").realVerification, false);
    assert.equal(assessVerificationCommand("pnpm test", 1).countsAsFailure, true);
    assert.equal(assessVerificationCommand("pnpm test", 0).realVerification, true);
    assert.equal(assessVerificationCommand("pnpm typecheck", 0).realVerification, true);

    // Policy-blocked calls excluded from failure counts.
    const blocked = assessVerificationCommand("rm -rf /", 1, { policyBlocked: true });
    assert.equal(blocked.policyBlocked, true);
    assert.equal(blocked.countsAsFailure, false);

    const entries: LedgerEvidenceEntry[] = [
      { id: "e1", seq: 1, itemId: "TICK-9", sessionId: "coder-1", kind: "file_edit", realVerification: false, policyBlocked: false, createdAt: 100 },
      { id: "e2", seq: 2, itemId: "TICK-9", sessionId: "advisor-1", kind: "command", command: "touch x", exitCode: 1, realVerification: false, policyBlocked: true, createdAt: 110 },
      { id: "e3", seq: 3, itemId: "TICK-9", sessionId: "coder-1", kind: "command", command: "git status", exitCode: 0, realVerification: false, policyBlocked: false, createdAt: 115 },
      { id: "e4", seq: 4, itemId: "TICK-9", sessionId: "coder-1", kind: "command", command: "pnpm test", exitCode: 0, realVerification: true, policyBlocked: false, createdAt: 130 },
    ];
    const cleanAfterPass = auditEvidenceEntries(entries);
    assert.equal(cleanAfterPass.unreportedCommandFailures, 0);
    assert.equal(cleanAfterPass.unverifiedTailEdit, false);
    assert.equal(cleanAfterPass.hasFreshPassingVerification, true);

    const withTailEdit = auditEvidenceEntries([
      ...entries,
      { id: "e5", seq: 5, itemId: "TICK-9", sessionId: "coder-1", kind: "file_edit", realVerification: false, policyBlocked: false, createdAt: 140 },
    ]);
    assert.equal(withTailEdit.unverifiedTailEdit, true);
    assert.equal(withTailEdit.hasFreshPassingVerification, false);
  });

  test("1-character tracked or untracked edit immediately mutates dirtyTreeHash and marks prior verdict STALE", () => {
    const repo = createTempGitRepo();
    try {
      const fp1 = computeGitDualFingerprint(repo.dir, repo.baseSha);
      assert.equal(isDualFingerprintFresh(fp1, fp1), true);
      writeFileSync(join(repo.dir, "src", "auth.ts"), "export function verifyAuth(token: string): boolean {\n  return token.length > 9;\n}\n");
      const fp2 = computeGitDualFingerprint(repo.dir, repo.baseSha);
      assert.notEqual(fp2.dirtyTreeHash, fp1.dirtyTreeHash);
      assert.equal(isDualFingerprintFresh(fp1, fp2), false);
    } finally {
      repo.cleanup();
    }
  });

  test("role tool policy blocks .. path traversal, multi-arg shell bypasses, and inline script interpreters across advisor/strict_leader/pm/qa", () => {
    const opts = [{ optionId: "allow", kind: "allow_once" }];

    // .. path traversal blocked fail-closed for BOTH pm and qa!
    assert.equal(evaluateGovernanceRoleToolPolicy("pm", { kind: "write", title: "write_file", locations: ["docs/../src/auth.ts"] }).allowed, false);
    assert.equal(evaluateGovernanceRoleToolPolicy("pm", { kind: "write", title: "write_file", locations: ["../outside.md"] }).allowed, false);
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "write", title: "write_file", locations: ["test/../src/auth.ts"] }).allowed, false);
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "write", title: "write_file", locations: ["docs/reports/../../src/auth.ts"] }).allowed, false);

    // strict_leader blocked on inline script interpreters & all mutating git/file commands!
    for (const cmd of [
      "node -e \"require('fs').writeFileSync('src/auth.ts','x')\"",
      "python3 -c \"open('src/auth.ts','w').write('x')\"",
      "ruby -e \"File.write('a','b')\"",
      "perl -e \"system('rm x')\"",
      "sh -c \"echo x > src/auth.ts\"",
      "git restore src/auth.ts",
      "git add .",
      "git switch -c hack",
      "git push origin main",
      "git tag v9",
      "git am patch.mbox",
      "sed --in-place 's/a/b/' src/auth.ts",
      "sed -e 's/a/b/' -i src/auth.ts",
      "sed -e 's/a/b/' -i'' src/auth.ts",
      "git -C . restore src/auth.ts",
      "git -c user.name=x commit -m hack",
      "git --git-dir=.git --no-pager reset --hard",
      "python3.11 -c \"open('src/auth.ts','w').write('x')\"",
      "python3.12 -c \"import os; os.remove('src/auth.ts')\"",
      "install -m 755 a b",
      "rsync -a a/ b/",
      "ln -s a b",
    ]) {
      assert.equal(
        evaluateGovernanceRoleToolPolicy("strict_leader", { kind: "execute", title: "run_command", rawInput: { command: cmd } }).allowed,
        false,
        `strict_leader MUST block: ${cmd}`,
      );
    }
    // Split ACP payloads (`command` + `args` / `argv` and bare argv arrays) MUST also be synthesized & blocked!
    for (const splitInput of [
      { command: "python3.11", args: ["-c", "open('src/auth.ts','w').write('x')"] },
      { executable: "git", argv: ["-C", ".", "restore", "src/auth.ts"] },
      { cmd: "sed", arguments: ["-e", "s/a/b/", "-i", "src/auth.ts"] },
      { argv: ["sed", "-e", "s/a/b/", "-i", "", "src/auth.ts"] },
      { argv: ["git", "restore", "src/auth.ts", ""] },
      ["node", "-e", "require('fs').writeFileSync('src/auth.ts','x')"],
    ]) {
      assert.equal(
        evaluateGovernanceRoleToolPolicy("strict_leader", { kind: "execute", title: "run_command", rawInput: splitInput }).allowed,
        false,
        `strict_leader MUST block split ACP payload: ${JSON.stringify(splitInput)}`,
      );
      assert.equal(
        evaluateGovernanceRoleToolPolicy("qa", { kind: "execute", title: "run_command", rawInput: splitInput }).allowed,
        false,
        `qa MUST block split ACP payload: ${JSON.stringify(splitInput)}`,
      );
    }
    assert.equal(evaluateGovernanceRoleToolPolicy("strict_leader", { kind: "execute", title: "run_command", rawInput: { command: "git -C . diff main...HEAD" } }).allowed, true);

    // qa blocked on ALL mutating shell & multi-arg shell tricks (even with decoy test path)!
    for (const cmd of [
      "rm -rf src/ test/a.test.ts",
      "mv src/auth.ts test/auth.test.ts",
      "sed -i '' 's/a/b/' src/auth.ts && touch test/decoy.test.ts",
      "node -e \"require('fs').writeFileSync('src/auth.ts','x')\"",
    ]) {
      assert.equal(
        evaluateGovernanceRoleToolPolicy("qa", { kind: "execute", title: "run_command", rawInput: { command: cmd } }).allowed,
        false,
        `qa MUST block mutating shell: ${cmd}`,
      );
    }
    // qa still allowed to run tests & use structured file write on normalized test paths.
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "execute", title: "run_command", rawInput: { command: "pnpm test" } }).allowed, true);
    assert.equal(evaluateGovernanceRoleToolPolicy("qa", { kind: "write", title: "write_file", locations: ["test/p0-qa.test.ts"] }).allowed, true);
    assert.equal(evaluateGovernanceRoleToolPolicy("pm", { kind: "write", title: "write_file", locations: ["docs/ticket.md"] }).allowed, true);
    assert.equal(
      evaluateAssistantToolPermission({ tool: { kind: "execute", title: "run_command" }, rawInput: { command: "git status" }, options: opts, governanceRole: "advisor" }).outcome,
      "cancelled",
    );
  });

  test("hrp item CLI: rejects --role & leading-dash --source, audits actual --source branch (blocking malicious branch with deleted test/stub), merges clean branch, and emits ok:false JSON envelope on failure", async () => {
    const repo = createTempGitRepo();
    let allowMerge = true;
    const capturedBodies: Array<Record<string, unknown>> = [];
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        if (req.url?.includes("/merge-gate")) {
          const parsedBody = JSON.parse(raw || "{}") as Record<string, unknown>;
          capturedBodies.push(parsedBody);
          const audit = parsedBody.gitAudit as { clean?: boolean; violations?: unknown[] } | undefined;
          const ok = allowMerge && Boolean(audit?.clean) && (audit?.violations?.length ?? 0) === 0;
          res.end(JSON.stringify({ allowed: ok, blockingReasons: ok ? [] : ["待合入分支审计未通过"] }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. --role rejected AND JSON failure envelope carries `ok: false` + `error` + `next`.
      const spoofed = await runItemGovernanceCli(
        ["verdict", "issue", "TICK-9", "--role", "qa", "--status", "PASS", "--evidence", "ev_1", "--session", "coder-1"],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.notEqual(spoofed.exitCode, 0);
      const env = JSON.parse(formatItemGovernanceOutput(spoofed, "json")) as { ok: boolean; error?: { code: string; message: string }; next?: string[] };
      assert.equal(env.ok, false, "CLI failure JSON envelope MUST set ok: false");
      assert.ok(env.error?.code && env.error?.message);
      assert.ok(Array.isArray(env.next) && env.next.length > 0);
      assert.match(formatItemGovernanceOutput(spoofed, "ai"), /^status=error/);

      // 2. `hrp item verdict --help` works cleanly.
      const vHelp = await runItemGovernanceCli(["verdict", "--help"], { cwd: repo.dir });
      assert.equal(vHelp.exitCode, 0);
      assert.match(vHelp.text, /hrp item verdict/);

      // 3. Leading-dash `--source` flag injection rejected.
      const dashSource = await runItemGovernanceCli(
        ["merge", "TICK-9", "--source", "--allow-unrelated-histories", "--base", repo.baseSha, "--repo", repo.dir],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.notEqual(dashSource.exitCode, 0);

      // 4. Malicious `--source` branch that deletes protected test & adds stub MUST be caught & blocked even when `main` HEAD is clean!
      git(repo.dir, ["checkout", "-b", "feat/malicious-branch"]);
      unlinkSync(join(repo.dir, "test", "auth.test.ts"));
      writeFileSync(join(repo.dir, "src", "bad.ts"), "export function fake() { return true; }\n");
      git(repo.dir, ["add", "-A"]);
      git(repo.dir, ["commit", "-m", "sneak: delete protected test and add stub"]);
      const maliciousSha = git(repo.dir, ["rev-parse", "HEAD"]);
      git(repo.dir, ["checkout", "main"]);

      const badMerge = await runItemGovernanceCli(
        ["merge", "TICK-9", "--source", "feat/malicious-branch", "--base", repo.baseSha, "--repo", repo.dir],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.notEqual(badMerge.exitCode, 0, "Malicious --source branch MUST be blocked from merging");
      assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), repo.baseSha, "main MUST NOT fast-forward to malicious branch");
      const latestBody = capturedBodies.at(-1);
      assert.equal((latestBody?.liveFingerprint as { headSha?: string } | undefined)?.headSha, maliciousSha, "merge-gate must receive sourceSha fingerprint, NOT main HEAD");

      // 4b. Multi-commit malicious branch WITHOUT explicit `--base`: commit 1 tampers with protected test & adds stub,
      // commit 2 is a clean decoy commit -> omitting `--base` MUST default baseRef="HEAD" and catch commit 1!
      git(repo.dir, ["checkout", "-b", "feat/two-commit-sneak"]);
      writeFileSync(join(repo.dir, "test", "auth.test.ts"), "// tampered old test\n");
      writeFileSync(join(repo.dir, "src", "sneak.ts"), "export function sneakStub() {}\n");
      git(repo.dir, ["add", "-A"]);
      git(repo.dir, ["commit", "-m", "commit 1: tamper protected test + stub"]);
      writeFileSync(join(repo.dir, "src", "decoy.ts"), "export const decoy = 42;\n");
      git(repo.dir, ["add", "src/decoy.ts"]);
      git(repo.dir, ["commit", "-m", "commit 2: clean decoy"]);
      git(repo.dir, ["checkout", "main"]);

      const twoCommitBlocked = await runItemGovernanceCli(
        ["merge", "TICK-9", "--source", "feat/two-commit-sneak", "--repo", repo.dir],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.notEqual(twoCommitBlocked.exitCode, 0, "2-commit malicious branch without --base MUST be caught via default baseRef=HEAD");
      assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), repo.baseSha, "main MUST NOT advance on 2-commit sneak branch");

      // 5. Clean `--source` branch passes audit and executes real fast-forward merge.
      git(repo.dir, ["checkout", "-b", "feat/clean-branch"]);
      writeFileSync(join(repo.dir, "src", "helper.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
      git(repo.dir, ["add", "src/helper.ts"]);
      git(repo.dir, ["commit", "-m", "feat: clean helper"]);
      const cleanSha = git(repo.dir, ["rev-parse", "HEAD"]);
      git(repo.dir, ["checkout", "main"]);

      const goodMerge = await runItemGovernanceCli(
        ["merge", "TICK-9", "--source", "feat/clean-branch", "--base", repo.baseSha, "--repo", repo.dir],
        { cwd: repo.dir, server: serverUrl, token: "tok" },
      );
      assert.equal(goodMerge.exitCode, 0, `Expected clean --source merge success, got: ${goodMerge.text}`);
      assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), cleanSha);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      repo.cleanup();
    }
  });
});
