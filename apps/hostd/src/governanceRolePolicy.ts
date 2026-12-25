/**
 * Cross-Engine Physical Tool Allowlist Policy per `GovernanceRole`.
 *
 * Enforces deterministic capability boundaries at the hostd ACP permission layer:
 * - `advisor`: 0 file writes, 0 command execution (strictly read-only).
 * - `strict_leader`: 0 file writes, 0 mutating shell commands (read/audit/verify only).
 * - `pm`: cannot write business source or test code (docs/specs/tickets only).
 * - `qa`: cannot modify business source (read, exec, tests & QA reports only).
 * - `coder`: normal workspace permissions (still guarded by `acpToolPolicy`).
 */
import type { GovernanceRole } from "@herdr-pocket/protocol";

const MAX_POLICY_SCAN_DEPTH = 6;
const MAX_POLICY_SCAN_NODES = 128;

export interface GovernanceRoleToolTarget {
  kind?: string;
  title?: string;
  rawInput?: unknown;
  locations?: readonly string[];
  cwd?: string;
}

export interface GovernanceRolePolicyDecision {
  allowed: boolean;
  role: GovernanceRole;
  policyBlocked: boolean;
  reason?: string;
}

const WRITE_TOOL_KINDS = new Set([
  "write", "edit", "create", "delete", "patch", "apply_patch",
  "file_write", "write_file", "edit_file", "multi_edit", "replace", "rename", "move", "remove",
]);

const EXEC_TOOL_KINDS = new Set([
  "execute", "exec", "bash", "shell", "command", "terminal", "run_command", "run", "process",
]);

const WRITE_TITLE_RE =
  /\b(?:write_file|edit_file|apply_patch|create_file|delete_file|patch_file|replace_file|multi_edit|str_replace|write|edit|patch|delete|remove|rename)\b/i;
const EXEC_TITLE_RE =
  /\b(?:run_command|execute|exec|bash|shell|terminal|command|sh|zsh|powershell)\b/i;

const PATH_FIELD_KEYS = new Set([
  "path", "file_path", "filepath", "target", "dest", "destination",
  "src", "source", "targetfile", "file", "filename", "files", "locations",
]);
const COMMAND_FIELD_KEYS = new Set([
  "command", "cmd", "commandline", "script", "shell", "executable", "program",
]);

const SHELL_MUTATING_RE =
  /(?:>>?|\btee\b|\bsed\s+-i\b|\bperl\s+-[a-z]*i\b|\bmv\b|\bcp\b|\brm\b|\btouch\b|\bmkdir\b|\bchmod\b|\bchown\b|\btruncate\b|\bdd\b|\bgit\s+(?:apply|commit|checkout|reset|revert|cherry-pick|merge|rebase|mv|rm|clean|stash)\b|\bpatch\b|\bwriteFile(?:Sync)?\b|\bfs\.write|\bopen\([^)]*['"][wa])/i;
const SHELL_REDIRECT_TARGET_RE =
  /(?:>>?|\btee\s+(?:-a\s+)?|\b(?:mv|cp|rm(?:\s+-[a-zA-Z]+)*|touch)\s+(?:[^\s;&|]+\s+)*)\s*["']?([^\s"'|;&<>]+)["']?/g;

const TEST_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go|rs)$/i;
const DOC_OR_SPEC_PATH_RE =
  /(?:^|\/)(?:docs?|specs?|rfcs?|plans?|tickets?|\.agents)(?:\/|$)|\.(?:md|mdx|txt|rst)$/i;
const QA_ARTIFACT_PATH_RE =
  /(?:^|\/)(?:docs\/reports|qa-reports|\.qa|artifacts)(?:\/|$)|\.report\.(?:json|md|html)$/i;

function normalizeRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isGovernanceTestPath(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return norm.length > 0 && TEST_PATH_RE.test(norm);
}

export function isGovernanceDocPath(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return norm.length > 0 && DOC_OR_SPEC_PATH_RE.test(norm);
}

export function isGovernanceQaArtifactPath(filePath: string): boolean {
  const norm = normalizeRelPath(filePath);
  return norm.length > 0 && QA_ARTIFACT_PATH_RE.test(norm);
}

interface ExtractedToolSignals {
  paths: string[];
  commands: string[];
}

function extractSignals(target: GovernanceRoleToolTarget): ExtractedToolSignals {
  const paths: string[] = [];
  const commands: string[] = [];
  for (const loc of target.locations ?? []) {
    if (typeof loc === "string" && loc.trim()) paths.push(loc.trim());
  }
  const seen = new Set<object>();
  let nodes = 0;

  const walk = (val: unknown, depth: number, keyHint?: string): void => {
    if (val === null || val === undefined || depth > MAX_POLICY_SCAN_DEPTH || nodes >= MAX_POLICY_SCAN_NODES) return;
    nodes += 1;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed) return;
      if (keyHint && PATH_FIELD_KEYS.has(keyHint)) paths.push(trimmed);
      if (keyHint && COMMAND_FIELD_KEYS.has(keyHint)) commands.push(trimmed);
      return;
    }
    if (typeof val !== "object" || seen.has(val)) return;
    seen.add(val);
    if (Array.isArray(val)) {
      for (const item of val) walk(item, depth + 1, keyHint);
      return;
    }
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      walk(v, depth + 1, k.toLowerCase());
    }
  };
  walk(target.rawInput, 0);

  for (const cmd of commands) {
    SHELL_REDIRECT_TARGET_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SHELL_REDIRECT_TARGET_RE.exec(cmd)) !== null) {
      const candidate = m[1]?.trim();
      if (candidate && !candidate.startsWith("-") && !candidate.startsWith("/dev/")) paths.push(candidate);
    }
  }
  return { paths, commands };
}

function isWriteAction(target: GovernanceRoleToolTarget, signals: ExtractedToolSignals): boolean {
  const kind = (target.kind ?? "").trim().toLowerCase();
  if (WRITE_TOOL_KINDS.has(kind)) return true;
  if (target.title && WRITE_TITLE_RE.test(target.title)) return true;
  return signals.commands.some((cmd) => SHELL_MUTATING_RE.test(cmd));
}

function isExecAction(target: GovernanceRoleToolTarget, signals: ExtractedToolSignals): boolean {
  const kind = (target.kind ?? "").trim().toLowerCase();
  if (EXEC_TOOL_KINDS.has(kind)) return true;
  if (target.title && EXEC_TITLE_RE.test(target.title)) return true;
  return signals.commands.length > 0;
}

function deny(role: GovernanceRole, reason: string): GovernanceRolePolicyDecision {
  return { allowed: false, role, policyBlocked: true, reason };
}

/** Evaluates physical tool allowlist rules for a governed role (never relies on prompt trust). */
export function evaluateGovernanceRoleToolPolicy(
  role: GovernanceRole,
  target: GovernanceRoleToolTarget,
): GovernanceRolePolicyDecision {
  if (role === "coder") return { allowed: true, role, policyBlocked: false };

  const signals = extractSignals(target);
  const writing = isWriteAction(target, signals);
  const executing = isExecAction(target, signals);

  if (role === "advisor") {
    if (writing) return deny(role, "advisor_write_forbidden");
    if (executing) return deny(role, "advisor_exec_forbidden");
    return { allowed: true, role, policyBlocked: false };
  }

  if (role === "strict_leader") {
    if (writing) return deny(role, "strict_leader_write_forbidden");
    return { allowed: true, role, policyBlocked: false };
  }

  if (role === "pm") {
    if (!writing) return { allowed: true, role, policyBlocked: false };
    if (executing && signals.commands.some((cmd) => SHELL_MUTATING_RE.test(cmd))) {
      return deny(role, "pm_mutating_exec_forbidden");
    }
    if (signals.paths.length === 0) return deny(role, "pm_unscoped_write_forbidden");
    for (const p of signals.paths) {
      if (isGovernanceTestPath(p) || !isGovernanceDocPath(p)) {
        return deny(role, `pm_source_or_test_write_forbidden:${normalizeRelPath(p)}`);
      }
    }
    return { allowed: true, role, policyBlocked: false };
  }

  // role === "qa": may execute verification commands and write tests/QA artifacts, NEVER business source.
  if (!writing) return { allowed: true, role, policyBlocked: false };
  if (signals.paths.length === 0) return deny(role, "qa_unscoped_write_forbidden");
  for (const p of signals.paths) {
    if (!isGovernanceTestPath(p) && !isGovernanceQaArtifactPath(p)) {
      return deny(role, `qa_business_source_write_forbidden:${normalizeRelPath(p)}`);
    }
  }
  return { allowed: true, role, policyBlocked: false };
}
