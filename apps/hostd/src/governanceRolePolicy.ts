/**
 * Cross-Engine Physical Tool Allowlist Policy per `GovernanceRole`.
 *
 * Enforces hard, non-prompt-based capability boundaries at the hostd ACP boundary:
 * - Normalizes all paths via `posix.normalize` and rejects `..` escapes fail-closed.
 * - Synthesizes split ACP payloads (`command`+`args`/`argv` & bare primitive arrays).
 * - Handles `git` global flags (`-C`, `-c`, `--git-dir`, `--work-tree`, `--no-pager`),
 *   `sed` in-place flags at any position, and versioned Python binaries (`python3.11 -c`).
 * - `advisor`: 0 writes, 0 command execution; `strict_leader`: 0 writes/mutating/inline exec;
 *   `pm`: doc/spec writes only; `qa`: test/QA report writes & non-mutating exec only.
 */
import { posix as posixPath } from "node:path";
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
  "command", "cmd", "commandline", "script", "shell", "executable", "program", "binary",
]);
const ARGS_FIELD_KEYS = new Set(["args", "argv", "arguments", "flags"]);

const INLINE_SCRIPT_EXEC_RE =
  /(?:^|[\s;&|(`])(?:(?:\/[^\s;&|(`]*\/)?(?:node|nodejs|deno|bun)\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*[ep]\b|--eval\b|--print\b)|(?:\/[^\s;&|(`]*\/)?python\d*(?:\.\d+)*\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*c\b|--command\b)|(?:\/[^\s;&|(`]*\/)?(?:ruby|perl|php)\s+(?:[^\n;&|]*\s)?-[a-zA-Z]*[er]\b|(?:\/[^\s;&|(`]*\/)?(?:ba|z|da|k|c|a)?sh\s+(?:[^\n;&|]*\s)?-[a-zA-Z]*c\b|(?:\/[^\s;&|(`]*\/)?(?:pwsh|powershell)\s+(?:[^\n;&|]*\s)?-(?:c|command|enc|encodedcommand)\b|\beval\s+)/i;

const GIT_GLOBAL_OPTS_PATTERN =
  "(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)\\s+\\S+|(?:--git-dir|--work-tree|--namespace|--super-prefix|--config-env)=\\S+|--no-pager|--paginate|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|-p|-P)";
const GIT_MUTATING_SUBCMD_RE = new RegExp(
  `(?:^|[\\s;&|(\`])(?:\\/[^\\s;&|(\`]*\\/)?git\\s+(?:${GIT_GLOBAL_OPTS_PATTERN}\\s+)*(?:apply|commit|checkout|reset|revert|cherry-pick|merge|rebase|mv|rm|clean|stash|restore|add|switch|push|tag|am|branch\\s+-[dDmM]|config\\s+(?!-l\\b|--list\\b|--get\\b))\\b`,
  "i",
);

const SED_INPLACE_RE = /(?:^|[\s;&|(`])(?:\/[^\s;&|(`]*\/)?sed\b[^\n;&|]*(?:^|\s)(?:-[a-zA-Z]*i(?:[^\s;&|]*)|--in-place(?:=[^\s;&|]*)?)(?:\s|$)/i;

const SHELL_MUTATING_RE =
  /(?:>>?|\btee\b|\bperl\s+[^\n;&|]*(?:\s|^)-[a-z]*i|\bmv\b|\bcp\b|\brm\b|\bunlink\b|\btouch\b|\bmkdir\b|\brmdir\b|\binstall\b|\brsync\b|\bln\b|\bchmod\b|\bchown\b|\btruncate\b|\bdd\b|\bpatch\b|\bwriteFile(?:Sync)?\b|\bfs\.write|\bopen\([^)]*['"][wa])/i;

const TEST_PATH_RE =
  /(?:^|\/)(?:test|tests|__tests__|spec|specs)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go|rs)$/i;
const DOC_OR_SPEC_PATH_RE =
  /(?:^|\/)(?:docs?|specs?|rfcs?|plans?|tickets?|\.agents)(?:\/|$)|\.(?:md|mdx|txt|rst)$/i;
const QA_ARTIFACT_PATH_RE =
  /(?:^|\/)(?:docs\/reports|qa-reports|\.qa|artifacts)(?:\/|$)|\.report\.(?:json|md|html)$/i;

/** Normalizes a path with `posix.normalize`; returns `null` if empty, null-byte, or escaping via `..`. */
export function normalizeGovernancePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const slashed = trimmed.replace(/\\/g, "/");
  const normalized = posixPath.normalize(slashed).replace(/^\.\//, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) return null;
  return normalized;
}

export function isGovernanceTestPath(filePath: string): boolean {
  const norm = normalizeGovernancePath(filePath);
  return norm !== null && TEST_PATH_RE.test(norm);
}
export function isGovernanceDocPath(filePath: string): boolean {
  const norm = normalizeGovernancePath(filePath);
  return norm !== null && DOC_OR_SPEC_PATH_RE.test(norm);
}
export function isGovernanceQaArtifactPath(filePath: string): boolean {
  const norm = normalizeGovernancePath(filePath);
  return norm !== null && QA_ARTIFACT_PATH_RE.test(norm);
}

interface ExtractedToolSignals { paths: string[]; commands: string[] }

function collectPrimitiveStrings(val: unknown, out: string[]): void {
  if (typeof val === "string" && val.trim()) out.push(val.trim());
  else if (typeof val === "number" && Number.isFinite(val)) out.push(String(val));
  else if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
      else if (typeof item === "number" && Number.isFinite(item)) out.push(String(item));
    }
  }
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
      const prims: string[] = [];
      let allPrim = val.length > 0;
      for (const item of val) {
        walk(item, depth + 1, keyHint);
        if (typeof item === "string") { if (item.trim()) prims.push(item.trim()); }
        else if (typeof item === "number" && Number.isFinite(item)) prims.push(String(item));
        else allPrim = false;
      }
      if (allPrim && prims.length >= 2 && (!keyHint || COMMAND_FIELD_KEYS.has(keyHint) || ARGS_FIELD_KEYS.has(keyHint))) {
        commands.push(prims.join(" "));
      }
      return;
    }
    const cmdParts: string[] = [];
    const argParts: string[] = [];
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const low = k.toLowerCase();
      walk(v, depth + 1, low);
      if (COMMAND_FIELD_KEYS.has(low)) collectPrimitiveStrings(v, cmdParts);
      else if (ARGS_FIELD_KEYS.has(low)) collectPrimitiveStrings(v, argParts);
    }
    if (cmdParts.length > 0 && argParts.length > 0) commands.push([...cmdParts, ...argParts].join(" "));
  };
  walk(target.rawInput, 0);
  return { paths, commands };
}

function hasMutatingOrInlineShell(commands: readonly string[]): boolean {
  return commands.some((cmd) => SHELL_MUTATING_RE.test(cmd) || INLINE_SCRIPT_EXEC_RE.test(cmd) || GIT_MUTATING_SUBCMD_RE.test(cmd) || SED_INPLACE_RE.test(cmd));
}

function isWriteTool(target: GovernanceRoleToolTarget): boolean {
  const kind = (target.kind ?? "").trim().toLowerCase();
  return WRITE_TOOL_KINDS.has(kind) || Boolean(target.title && WRITE_TITLE_RE.test(target.title));
}

function isExecAction(target: GovernanceRoleToolTarget, signals: ExtractedToolSignals): boolean {
  const kind = (target.kind ?? "").trim().toLowerCase();
  return EXEC_TOOL_KINDS.has(kind) || Boolean(target.title && EXEC_TITLE_RE.test(target.title)) || signals.commands.length > 0;
}

function deny(role: GovernanceRole, reason: string): GovernanceRolePolicyDecision {
  return { allowed: false, role, policyBlocked: true, reason };
}

/** Evaluates physical tool allowlist rules for a governed role (never trusts prompt compliance). */
export function evaluateGovernanceRoleToolPolicy(
  role: GovernanceRole,
  target: GovernanceRoleToolTarget,
): GovernanceRolePolicyDecision {
  if (role === "coder") return { allowed: true, role, policyBlocked: false };

  const signals = extractSignals(target);
  const writeTool = isWriteTool(target);
  const executing = isExecAction(target, signals);
  const dangerousShell = hasMutatingOrInlineShell(signals.commands);

  if (role === "advisor") {
    if (writeTool || dangerousShell) return deny(role, "advisor_write_forbidden");
    if (executing) return deny(role, "advisor_exec_forbidden");
    return { allowed: true, role, policyBlocked: false };
  }
  if (role === "strict_leader") {
    if (writeTool) return deny(role, "strict_leader_write_forbidden");
    if (dangerousShell) return deny(role, "strict_leader_mutating_or_inline_exec_forbidden");
    return { allowed: true, role, policyBlocked: false };
  }
  if (role === "pm") {
    if (dangerousShell) return deny(role, "pm_mutating_or_inline_exec_forbidden");
    if (!writeTool) return { allowed: true, role, policyBlocked: false };
    if (signals.paths.length === 0) return deny(role, "pm_unscoped_write_forbidden");
    for (const rawPath of signals.paths) {
      const norm = normalizeGovernancePath(rawPath);
      if (!norm) return deny(role, `pm_path_traversal_forbidden:${rawPath}`);
      if (isGovernanceTestPath(norm) || !isGovernanceDocPath(norm)) return deny(role, `pm_source_or_test_write_forbidden:${norm}`);
    }
    return { allowed: true, role, policyBlocked: false };
  }
  if (dangerousShell) return deny(role, "qa_mutating_or_inline_exec_forbidden");
  if (!writeTool) return { allowed: true, role, policyBlocked: false };
  if (signals.paths.length === 0) return deny(role, "qa_unscoped_write_forbidden");
  for (const rawPath of signals.paths) {
    const norm = normalizeGovernancePath(rawPath);
    if (!norm) return deny(role, `qa_path_traversal_forbidden:${rawPath}`);
    if (!isGovernanceTestPath(norm) && !isGovernanceQaArtifactPath(norm)) return deny(role, `qa_business_source_write_forbidden:${norm}`);
  }
  return { allowed: true, role, policyBlocked: false };
}
