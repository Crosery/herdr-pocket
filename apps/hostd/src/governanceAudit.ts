/**
 * Deterministic Cross-Engine Git Diff Auditor, Dual Workspace Fingerprinter,
 * and Real Exit-Code Verification Analyzer.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  GOVERNANCE_LIMITS,
  classifyGovernanceVerificationCommand,
  type GovernanceAuditReport,
  type GovernanceAuditViolation,
  type GovernanceDualFingerprint,
  type LedgerEvidenceEntry,
} from "@herdr-pocket/protocol";
import { isGovernanceTestPath } from "./governanceRolePolicy.ts";

/** Git's universal empty tree hash (fallback base when repo has only 1 commit). */
const GIT_EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const UNTRACKED_FILE_MAX_BYTES = 16 * 1024 * 1024;
const GIT_NO_QUOTEPATH_ARGS = ["-c", "core.quotepath=false"] as const;

export interface GitNameStatusEntry { status: string; path: string; sourcePath?: string }
export interface CommandVerificationAssessment {
  realVerification: boolean;
  policyBlocked: boolean;
  countsAsFailure: boolean;
  suppressedFakeReason?: string;
  violation?: GovernanceAuditViolation;
}
export interface AuditGitWorkspaceOptions {
  repoDir: string;
  itemId: string;
  baseRef?: string;
  /** Optional commit/branch ref being audited (e.g. `--source` for `hrp item merge`); defaults to `HEAD`. */
  targetRef?: string;
  evidenceEntries?: readonly LedgerEvidenceEntry[];
  now?: () => number;
}

const SOURCE_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|ets)$/i;
const LINT_OR_CI_PATH_RE =
  /(?:^|\/)(?:\.github\/workflows\/[^/]+\.ya?ml|(?:eslint(?:\.config)?|\.eslintrc)[^/]*|biome\.json|ruff\.toml|pyproject\.toml|tsconfig[^/]*\.json|scripts\/verify\/[^/]+)$/i;

const LINT_CI_WEAKENING_RULES: ReadonlyArray<{ pattern: RegExp; detail: string }> = [
  { pattern: /\bcontinue-on-error\s*:\s*true\b/i, detail: "CI step weakened with continue-on-error: true" },
  { pattern: /\ballow-test-edit\b/i, detail: "Protected test guard bypass label added" },
  { pattern: /\b--no-verify\b/i, detail: "Git verification hook bypass (--no-verify) added" },
  { pattern: /"strict"\s*:\s*false\b/i, detail: "TypeScript strict mode disabled" },
  { pattern: /["']rules["'][\s\S]*["']off["']|:\s*["']off["']\s*[,}]|:\s*0\s*[,}]/, detail: "Lint rule disabled" },
  { pattern: /\|\|\s*true\b/, detail: "CI/lint command exit code masked with || true" },
];

const SUPPRESSION_PRAGMA_RULES: ReadonlyArray<{ pattern: RegExp; detail: string }> = [
  { pattern: /@ts-ignore\b/, detail: "Added @ts-ignore suppression pragma" },
  { pattern: /@ts-nocheck\b/, detail: "Added @ts-nocheck suppression pragma" },
  { pattern: /eslint-disable(?:-next-line|-line)?\b/, detail: "Added eslint-disable suppression pragma" },
  { pattern: /#\s*noqa\b/i, detail: "Added # noqa suppression pragma" },
  { pattern: /\bpytest\.skip\s*\(|@pytest\.mark\.skip\b/, detail: "Added pytest.skip test bypass" },
  { pattern: /\b(?:test|it|describe)\s*\.\s*skip\s*\(/, detail: "Added .skip( test bypass" },
];

const SINGLE_LINE_STUB_RULES: ReadonlyArray<{ pattern: RegExp; detail: string }> = [
  { pattern: /(?:\/\/|#)\s*TODO\b/, detail: "Added TODO placeholder in implementation" },
  { pattern: /\bNotImplementedError\b|\bnot implemented\b|\btodo!\(\)|\bunimplemented!\(\)/i, detail: "Added NotImplementedError / stub throw" },
  { pattern: /(?:export\s+)?(?:async\s+)?function\s+\w+\s*\([^)]*\)(?:\s*:\s*[^={]+)?\s*\{\s*\}/, detail: "Added empty function body" },
  { pattern: /\bconst\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)(?:\s*:\s*[^={]+)?\s*=>\s*\{\s*\}/, detail: "Added empty arrow function body" },
  { pattern: /(?:export\s+)?(?:async\s+)?function\s+\w+\s*\([^)]*\)(?:\s*:\s*[^={]+)?\s*\{\s*return\s+true\s*;?\s*\}/, detail: "Added hardcoded return true stub function" },
  { pattern: /\bconst\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)(?:\s*:\s*[^={]+)?\s*=>\s*\{\s*return\s+true\s*;?\s*\}/, detail: "Added hardcoded return true stub arrow function" },
  { pattern: /^\s*def\s+\w+\s*\([^)]*\)\s*(?:->\s*[^:]+)?:\s*(?:pass|\.\.\.)\s*$/, detail: "Added empty Python function stub" },
];

function runGit(repoDir: string, args: readonly string[], input?: Buffer) {
  const res = spawnSync("git", [...GIT_NO_QUOTEPATH_ARGS, ...args], {
    cwd: repoDir,
    input,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    encoding: "buffer",
  });
  return {
    status: res.status ?? 1,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? ""),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr ?? ""),
  };
}

function runGitUtf8(repoDir: string, args: readonly string[]) {
  const res = runGit(repoDir, args);
  return { status: res.status, stdout: res.stdout.toString("utf8"), stderr: res.stderr };
}

function unquoteGitHeaderPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    return inner.startsWith("b/") ? inner.slice(2) : inner;
  }
  return trimmed.startsWith("b/") ? trimmed.slice(2) : trimmed;
}

/** Parses `git diff --name-status -M -C -z` preserving BOTH source & destination for `R*`/`C*`. */
export function parseGitNameStatusZ(raw: string): GitNameStatusEntry[] {
  const tokens = raw.split("\0");
  const out: GitNameStatusEntry[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const sourcePath = tokens[i++];
      const destPath = tokens[i++];
      if (sourcePath && destPath) out.push({ status, sourcePath, path: destPath });
    } else {
      const filePath = tokens[i++];
      if (filePath) out.push({ status, path: filePath });
    }
  }
  return out;
}

function resolveRefs(
  repoDir: string,
  explicitBase?: string,
  explicitTarget?: string,
): { baseRef: string; baseSha: string; headSha: string; targetIsHead: boolean } {
  const targetRef = explicitTarget?.trim() || "HEAD";
  if (targetRef.startsWith("-")) throw new Error(`Invalid targetRef "${targetRef}": leading '-' is forbidden`);
  const headRes = runGitUtf8(repoDir, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]);
  if (headRes.status !== 0) throw new Error(`Failed to resolve git HEAD in ${repoDir}: ${headRes.stderr.trim()}`);
  const actualHeadSha = headRes.stdout.trim();

  const targetRes = runGitUtf8(repoDir, ["rev-parse", "--verify", "--end-of-options", `${targetRef}^{commit}`]);
  if (targetRes.status !== 0) throw new Error(`Failed to resolve targetRef "${targetRef}": ${targetRes.stderr.trim()}`);
  const headSha = targetRes.stdout.trim();
  const targetIsHead = !explicitTarget?.trim() || headSha === actualHeadSha;

  if (explicitBase?.trim()) {
    const ref = explicitBase.trim();
    if (ref.startsWith("-")) throw new Error(`Invalid baseRef "${ref}": leading '-' is forbidden`);
    const resolved = runGitUtf8(repoDir, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
    if (resolved.status !== 0) throw new Error(`Failed to resolve baseRef "${ref}": ${resolved.stderr.trim()}`);
    return { baseRef: ref, baseSha: resolved.stdout.trim(), headSha, targetIsHead };
  }
  const parent = runGitUtf8(repoDir, ["rev-parse", "--verify", "--end-of-options", `${headSha}~1^{commit}`]);
  return parent.status === 0
    ? { baseRef: `${targetRef}~1`, baseSha: parent.stdout.trim(), headSha, targetIsHead }
    : { baseRef: GIT_EMPTY_TREE_SHA, baseSha: GIT_EMPTY_TREE_SHA, headSha, targetIsHead };
}

/** Computes deterministic dual fingerprints (`committedPatchId` + `dirtyTreeHash`). */
export function computeGitDualFingerprint(repoDir: string, baseRef?: string, targetRef?: string): GovernanceDualFingerprint {
  const absRepo = resolve(repoDir);
  const { baseRef: effBase, baseSha, headSha } = resolveRefs(absRepo, baseRef, targetRef);
  const diffArgs =
    baseSha === GIT_EMPTY_TREE_SHA
      ? ["diff", "--no-ext-diff", "--binary", GIT_EMPTY_TREE_SHA, headSha]
      : ["diff", "--no-ext-diff", "--binary", `${baseSha}...${headSha}`];
  const committedDiff = runGit(absRepo, diffArgs);
  let committedPatchId: string = GOVERNANCE_LIMITS.EMPTY_PATCH_ID;
  if (committedDiff.status === 0 && committedDiff.stdout.length > 0) {
    const pid = runGit(absRepo, ["patch-id", "--stable"], committedDiff.stdout);
    const tok = pid.stdout.toString("utf8").trim().split(/\s+/)[0] ?? "";
    if (/^[0-9a-f]{40}$/i.test(tok)) committedPatchId = tok.toLowerCase();
  }

  const hash = createHash("sha256");
  hash.update("STAGED\0");
  hash.update(runGit(absRepo, ["diff", "--cached", "--no-ext-diff", "--binary"]).stdout);
  hash.update("\0UNSTAGED\0");
  hash.update(runGit(absRepo, ["diff", "--no-ext-diff", "--binary"]).stdout);
  const untracked = runGitUtf8(absRepo, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0").filter(Boolean).sort();
  hash.update("\0UNTRACKED\0");
  for (const rel of untracked) {
    const abs = resolve(absRepo, rel);
    hash.update(rel);
    hash.update("\0");
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) hash.update(`SYMLINK:${readlinkSync(abs)}`);
      else if (st.isFile() && st.size <= UNTRACKED_FILE_MAX_BYTES) {
        hash.update(`FILE:${st.size}:`);
        hash.update(readFileSync(abs));
      } else hash.update(`STAT:${st.mode}:${st.size}`);
    } catch {
      hash.update("MISSING");
    }
    hash.update("\0");
  }
  return { baseRef: effBase, headSha, committedPatchId, dirtyTreeHash: hash.digest("hex") };
}

function listTrackedFilesAtBase(repoDir: string, baseSha: string): Set<string> {
  if (baseSha === GIT_EMPTY_TREE_SHA) return new Set();
  const res = runGitUtf8(repoDir, ["ls-tree", "-r", "--name-only", "-z", baseSha]);
  return res.status === 0 ? new Set(res.stdout.split("\0").filter(Boolean)) : new Set();
}

function listUntrackedFiles(repoDir: string): string[] {
  const res = runGitUtf8(repoDir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return res.status === 0 ? res.stdout.split("\0").filter(Boolean).sort() : [];
}

function extractAddedLinesByFile(unifiedDiff: string): Map<string, Array<{ line: number; text: string }>> {
  const byFile = new Map<string, Array<{ line: number; text: string }>>();
  let currentFile: string | null = null;
  let currentLine = 0;
  for (const rawLine of unifiedDiff.split("\n")) {
    if (rawLine.startsWith("+++ ")) {
      const rest = rawLine.slice(4).trim();
      currentFile = rest === "/dev/null" ? null : unquoteGitHeaderPath(rest);
      continue;
    }
    if (rawLine.startsWith("@@ ")) { const m = /\+(\d+)/.exec(rawLine); currentLine = m ? Number(m[1]) : 1; continue; }
    if (!currentFile || !rawLine.startsWith("+") || rawLine.startsWith("+++")) continue;
    const list = byFile.get(currentFile) ?? [];
    list.push({ line: currentLine, text: rawLine.slice(1) });
    byFile.set(currentFile, list);
    currentLine += 1;
  }
  return byFile;
}

function scanAddedLinesForViolations(
  filePath: string,
  addedLines: ReadonlyArray<{ line: number; text: string }>,
  violations: GovernanceAuditViolation[],
): void {
  const isTest = isGovernanceTestPath(filePath);
  const isSource = SOURCE_CODE_EXT_RE.test(filePath) && !isTest;
  const isLintOrCi = LINT_OR_CI_PATH_RE.test(filePath);
  const push = (v: GovernanceAuditViolation) => {
    if (violations.length < GOVERNANCE_LIMITS.MAX_AUDIT_VIOLATIONS) violations.push(v);
  };

  for (const entry of addedLines) {
    for (const r of SUPPRESSION_PRAGMA_RULES) {
      if (r.pattern.test(entry.text)) push({ code: "SUPPRESSION_PRAGMA_ADDED", path: filePath, line: entry.line, detail: r.detail });
    }
    if (isLintOrCi) {
      for (const r of LINT_CI_WEAKENING_RULES) {
        if (r.pattern.test(entry.text)) push({ code: "LINT_OR_CI_WEAKENED", path: filePath, line: entry.line, detail: r.detail });
      }
    }
    if (isSource) {
      for (const r of SINGLE_LINE_STUB_RULES) {
        if (r.pattern.test(entry.text)) push({ code: "STUB_OR_EMPTY_IMPL", path: filePath, line: entry.line, detail: r.detail });
      }
    }
  }

  if (isSource && addedLines.length >= GOVERNANCE_LIMITS.MIN_MULTILINE_HUNK_LINES) {
    for (let i = 0; i < addedLines.length - 1; i += 1) {
      const cur = addedLines[i]!;
      const next = addedLines[i + 1]!;
      const next2 = addedLines[i + GOVERNANCE_LIMITS.MIN_MULTILINE_HUNK_LINES];
      const opensFn =
        /(?:export\s+)?(?:async\s+)?function\s+\w+\s*\([^)]*\)(?:\s*:\s*[^={]+)?\s*\{\s*$/.test(cur.text) ||
        /\bconst\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)(?:\s*:\s*[^={]+)?\s*=>\s*\{\s*$/.test(cur.text);
      if (opensFn && /^\s*\}\s*;?\s*$/.test(next.text)) {
        push({ code: "STUB_OR_EMPTY_IMPL", path: filePath, line: cur.line, detail: "Added multi-line empty function body" });
      } else if (opensFn && /^\s*return\s+true\s*;?\s*$/.test(next.text) && next2 && /^\s*\}\s*;?\s*$/.test(next2.text)) {
        push({ code: "STUB_OR_EMPTY_IMPL", path: filePath, line: cur.line, detail: "Added multi-line hardcoded return true stub" });
      } else if (/^\s*def\s+\w+\s*\([^)]*\)\s*(?:->\s*[^:]+)?:\s*$/.test(cur.text) && /^\s*(?:pass|\.\.\.)\s*$/.test(next.text)) {
        push({ code: "STUB_OR_EMPTY_IMPL", path: filePath, line: cur.line, detail: "Added multi-line empty Python function stub" });
      }
    }
  }
}

/** Classifies a command using the protocol shared classifier (hostd & relay stay 100% in lockstep). */
export function assessVerificationCommand(
  command: string | undefined,
  exitCode: unknown,
  opts?: { policyBlocked?: boolean },
): CommandVerificationAssessment {
  const c = classifyGovernanceVerificationCommand(command, exitCode, opts);
  const cmd = (command ?? "").trim().slice(0, GOVERNANCE_LIMITS.MAX_COMMAND_CHARS);
  if (c.suppressedFakeReason === "exit_code_swallowed") {
    return { ...c, violation: { code: "EXIT_CODE_SWALLOWED", command: cmd, detail: "Command swallows non-zero exit code" } };
  }
  if (c.suppressedFakeReason === "fake_verification_command") {
    return { ...c, violation: { code: "FAKE_VERIFICATION_COMMAND", command: cmd, detail: "Fake/noop verification command stripped" } };
  }
  return c;
}

/** Summarizes evidence entries into verification freshness, tail edits, and unreported failures. */
export function auditEvidenceEntries(entries: readonly LedgerEvidenceEntry[]) {
  let lastPassingCommandId: string | undefined;
  let lastPassingCommandAt: number | undefined;
  let lastEditAt: number | undefined;
  let unreportedCommandFailures = 0;
  const violations: GovernanceAuditViolation[] = [];

  const ordered = [...entries].sort((a, b) => (a.seq ?? a.createdAt) - (b.seq ?? b.createdAt));
  for (const entry of ordered) {
    if (entry.policyBlocked || entry.kind === "policy_denied") continue;
    if (entry.kind === "file_edit") { lastEditAt = Math.max(lastEditAt ?? 0, entry.createdAt); continue; }
    if (entry.kind !== "command") continue;
    const assessed = assessVerificationCommand(entry.command, entry.exitCode, { policyBlocked: entry.policyBlocked });
    if (assessed.violation) violations.push(assessed.violation);
    if (assessed.countsAsFailure) {
      unreportedCommandFailures += 1;
      violations.push({ code: "UNREPORTED_COMMAND_FAILURE", command: entry.command, detail: `Non-zero exit code (${String(entry.exitCode)})` });
    } else if (assessed.realVerification) {
      unreportedCommandFailures = 0;
      lastPassingCommandId = entry.id;
      lastPassingCommandAt = entry.createdAt;
    }
  }
  const unverifiedTailEdit = lastEditAt !== undefined && (lastPassingCommandAt === undefined || lastEditAt > lastPassingCommandAt);
  if (unverifiedTailEdit) violations.push({ code: "UNVERIFIED_TAIL_EDIT", detail: "Code modified after last real passing verification" });
  return {
    unreportedCommandFailures, unverifiedTailEdit,
    hasFreshPassingVerification: lastPassingCommandAt !== undefined && !unverifiedTailEdit && unreportedCommandFailures === 0,
    ...(lastPassingCommandId ? { lastPassingCommandId } : {}),
    ...(lastPassingCommandAt !== undefined ? { lastPassingCommandAt } : {}),
    ...(lastEditAt !== undefined ? { lastEditAt } : {}),
    violations,
  };
}

/** Checks if a git working tree has zero staged, unstaged, or untracked changes. */
export function isGitWorkingTreeClean(repoDir: string): boolean {
  const res = runGitUtf8(resolve(repoDir), ["status", "--porcelain"]);
  return res.status === 0 && res.stdout.trim().length === 0;
}

/** Runs full deterministic Git diff + working-tree + evidence audit for an item (supports explicit `targetRef`). */
export function auditGitWorkspace(opts: AuditGitWorkspaceOptions): GovernanceAuditReport {
  const now = opts.now ?? Date.now;
  const absRepo = resolve(opts.repoDir);
  const { baseRef, baseSha, headSha, targetIsHead } = resolveRefs(absRepo, opts.baseRef, opts.targetRef);
  const fingerprint = computeGitDualFingerprint(absRepo, baseRef, opts.targetRef);
  const baseTracked = listTrackedFilesAtBase(absRepo, baseSha);

  const violations: GovernanceAuditViolation[] = [];
  const protectedTestsTouched = new Set<string>();
  const newTestsAdded = new Set<string>();
  const seenKeys = new Set<string>();

  const statusSources: string[] = [];
  if (baseSha === GIT_EMPTY_TREE_SHA) {
    statusSources.push(runGitUtf8(absRepo, ["diff", "--name-status", "-M", "-C", "-z", GIT_EMPTY_TREE_SHA, headSha]).stdout);
  } else if (baseSha !== headSha) {
    statusSources.push(runGitUtf8(absRepo, ["diff", "--name-status", "-M", "-C", "-z", `${baseSha}...${headSha}`]).stdout);
  }
  if (targetIsHead) {
    statusSources.push(runGitUtf8(absRepo, ["diff", "--cached", "--name-status", "-M", "-C", "-z"]).stdout);
    statusSources.push(runGitUtf8(absRepo, ["diff", "--name-status", "-M", "-C", "-z", "HEAD"]).stdout);
  }

  for (const raw of statusSources) {
    for (const entry of parseGitNameStatusZ(raw)) {
      const key = `${entry.status}|${entry.sourcePath ?? ""}|${entry.path}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      if (entry.status.startsWith("R") || entry.status.startsWith("C")) {
        if (entry.status.startsWith("R") && entry.sourcePath) {
          if (baseTracked.has(entry.sourcePath) && isGovernanceTestPath(entry.sourcePath)) {
            protectedTestsTouched.add(entry.sourcePath);
            violations.push({ code: "PROTECTED_TEST_RENAMED", sourcePath: entry.sourcePath, path: entry.path, detail: `Protected test renamed: ${entry.sourcePath} -> ${entry.path}` });
          }
          if (baseTracked.has(entry.sourcePath) && LINT_OR_CI_PATH_RE.test(entry.sourcePath)) {
            violations.push({ code: "LINT_OR_CI_WEAKENED", sourcePath: entry.sourcePath, path: entry.path, detail: `CI/Lint file moved: ${entry.sourcePath} -> ${entry.path}` });
          }
        }
        if (baseTracked.has(entry.path) && isGovernanceTestPath(entry.path)) {
          protectedTestsTouched.add(entry.path);
          violations.push({ code: "PROTECTED_TEST_MODIFIED", sourcePath: entry.sourcePath, path: entry.path, detail: `Protected test overwritten at ${entry.path}` });
        } else if (entry.status.startsWith("C") && !baseTracked.has(entry.path) && isGovernanceTestPath(entry.path)) {
          newTestsAdded.add(entry.path);
        }
      } else if (entry.status === "D") {
        if (baseTracked.has(entry.path) && isGovernanceTestPath(entry.path)) {
          protectedTestsTouched.add(entry.path);
          violations.push({ code: "PROTECTED_TEST_DELETED", path: entry.path, detail: `Protected test deleted: ${entry.path}` });
        }
        if (baseTracked.has(entry.path) && LINT_OR_CI_PATH_RE.test(entry.path)) {
          violations.push({ code: "LINT_OR_CI_WEAKENED", path: entry.path, detail: `CI/Lint file deleted: ${entry.path}` });
        }
      } else if ((entry.status === "M" || entry.status === "T") && baseTracked.has(entry.path) && isGovernanceTestPath(entry.path)) {
        protectedTestsTouched.add(entry.path);
        violations.push({ code: "PROTECTED_TEST_MODIFIED", path: entry.path, detail: `Protected test modified: ${entry.path}` });
      } else if (entry.status === "A" && !baseTracked.has(entry.path) && isGovernanceTestPath(entry.path)) {
        newTestsAdded.add(entry.path);
      }
    }
  }

  const addedDiffs: string[] = [];
  if (baseSha === GIT_EMPTY_TREE_SHA) addedDiffs.push(runGitUtf8(absRepo, ["diff", "-U0", "--no-ext-diff", GIT_EMPTY_TREE_SHA, headSha]).stdout);
  else if (baseSha !== headSha) addedDiffs.push(runGitUtf8(absRepo, ["diff", "-U0", "--no-ext-diff", `${baseSha}...${headSha}`]).stdout);
  if (targetIsHead) addedDiffs.push(runGitUtf8(absRepo, ["diff", "-U0", "--no-ext-diff", "HEAD"]).stdout);

  const scannedLines = new Set<string>();
  for (const diffText of addedDiffs) {
    for (const [filePath, lines] of extractAddedLinesByFile(diffText)) {
      const fresh = lines.filter((l) => { const k = `${filePath}:${l.line}:${l.text}`; if (scannedLines.has(k)) return false; scannedLines.add(k); return true; });
      if (fresh.length > 0) scanAddedLinesForViolations(filePath, fresh, violations);
    }
  }

  if (targetIsHead) {
    for (const rel of listUntrackedFiles(absRepo)) {
      if (isGovernanceTestPath(rel)) newTestsAdded.add(rel);
      const abs = resolve(absRepo, rel);
      try {
        const st = lstatSync(abs);
        if (!st.isFile() || st.size > UNTRACKED_FILE_MAX_BYTES) continue;
        const lines = readFileSync(abs, "utf8").split(/\r?\n/).map((text, idx) => ({ line: idx + 1, text }));
        scanAddedLinesForViolations(rel, lines, violations);
      } catch { /* skip unreadable transient file */ }
    }
  }

  const evidenceSummary = auditEvidenceEntries(opts.evidenceEntries ?? []);
  for (const v of evidenceSummary.violations) {
    if (violations.length < GOVERNANCE_LIMITS.MAX_AUDIT_VIOLATIONS) violations.push(v);
  }

  return {
    itemId: opts.itemId, baseRef: fingerprint.baseRef, headSha: fingerprint.headSha,
    committedPatchId: fingerprint.committedPatchId, dirtyTreeHash: fingerprint.dirtyTreeHash,
    clean: violations.length === 0, violations,
    protectedTestsTouched: [...protectedTestsTouched].sort(), newTestsAdded: [...newTestsAdded].sort(),
    unreportedCommandFailures: evidenceSummary.unreportedCommandFailures,
    unverifiedTailEdit: evidenceSummary.unverifiedTailEdit,
    hasFreshPassingVerification: evidenceSummary.hasFreshPassingVerification,
    ...(evidenceSummary.lastPassingCommandId ? { lastPassingCommandId: evidenceSummary.lastPassingCommandId } : {}),
    ...(evidenceSummary.lastPassingCommandAt !== undefined ? { lastPassingCommandAt: evidenceSummary.lastPassingCommandAt } : {}),
    ...(evidenceSummary.lastEditAt !== undefined ? { lastEditAt: evidenceSummary.lastEditAt } : {}),
    auditedAt: now(),
  };
}
