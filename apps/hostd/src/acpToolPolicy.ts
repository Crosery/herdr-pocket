import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix as posixPath, relative, resolve, sep } from "node:path";

/** Maximum object nesting depth inspected when scanning ACP tool inputs for blocked patterns. */
export const MAX_TOOL_INPUT_SCAN_DEPTH = 6;
/** Maximum nodes traversed in a single ACP tool input payload to avoid CPU/memory amplification. */
export const MAX_TOOL_INPUT_SCAN_NODES = 128;
/** Maximum aggregated character length scanned per permission check. */
export const MAX_TOOL_INPUT_SCAN_CHARS = 16_384;
/** Maximum manual readlink hops when resolving a dangling symlink target before failing closed. */
const MAX_SYMLINK_HOPS = 16;
/** Maximum nested shell-command recursion depth (`sh -c`, `eval`, `$(...)`, `<(...)`). */
const MAX_SHELL_NESTING_DEPTH = 4;

export interface AcpToolPolicyOption {
  optionId: string;
  kind?: string;
  name?: string;
}

export interface AcpToolPolicyTarget {
  kind?: string;
  title?: string;
  rawInput?: unknown;
  locations?: readonly string[];
  cwd?: string;
}

export interface AcpToolPolicyOptions {
  /** Working directory of the ACP session used for resolving relative paths and blocking symlink escapes. */
  cwd?: string;
}

export type AcpToolPolicyDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export interface AcpToolDangerResult {
  dangerous: boolean;
  reason?: string;
}

const BLOCKED_TOOL_KINDS = new Set(["delete", "unsafe"]);

const PATH_LIKE_FIELD_KEYS = new Set([
  "file_path",
  "filepath",
  "path",
  "target",
  "dest",
  "destination",
  "src",
  "source",
  "cwd",
  "dir",
  "directory",
]);

const COMMAND_LIKE_FIELD_KEYS = new Set([
  "command",
  "cmd",
  "executable",
  "program",
  "binary",
  "shell",
]);

const ARGS_LIKE_FIELD_KEYS = new Set([
  "args",
  "argv",
  "arguments",
  "flags",
]);

const SHELL_WRAPPER_COMMANDS = new Set([
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "nice",
  "xargs",
]);

const PRIVILEGE_ESCALATION_COMMANDS = new Set([
  "sudo",
  "doas",
  "pkexec",
  "runas",
  "gsudo",
  "su",
]);

const REMOTE_FETCH_COMMANDS = new Set([
  "curl",
  "wget",
  "fetch",
  "iwr",
  "invoke-webrequest",
]);

const SHELL_AND_INTERPRETER_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "ash",
  "fish",
  "python",
  "python2",
  "python3",
  "node",
  "nodejs",
  "perl",
  "ruby",
  "php",
  "pwsh",
  "powershell",
  "iex",
  "invoke-expression",
  "eval",
  "source",
  ".",
]);

const POWER_CONTROL_COMMANDS = new Set([
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
]);

const DISK_DESTRUCTIVE_COMMANDS = new Set([
  "wipefs",
  "fdisk",
  "parted",
  "shred",
]);

const CATASTROPHIC_TOP_LEVEL_DIRS = new Set([
  "etc",
  "usr",
  "var",
  "bin",
  "sbin",
  "lib",
  "boot",
  "dev",
  "proc",
  "sys",
  "system",
  "library",
  "applications",
  "users",
  "home",
  "root",
]);

const URL_SCHEME_RE = /^(?:https?|wss?|ftp|mailto|data):/i;
/** macOS root OS symlinks (`/tmp -> private/tmp`, `/var -> private/var`) that must not trigger user symlink-escape false positives for non-sensitive paths outside cwd. */
const MACOS_ROOT_SYSTEM_SYMLINKS = new Set(["/tmp", "/var"]);

const CATASTROPHIC_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern:
      /\b(?:rmdir\s+\/s\s+\/q|remove-item\b[^\n]*-recurse[^\n]*-force)\s+["']?(?:[A-Za-z]:[\\/]|\/|~|\$HOME)/i,
    reason: "catastrophic_remove",
  },
  {
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted|shred)\b/i,
    reason: "disk_destructive_tool",
  },
  {
    pattern: /\bdiskutil\s+(?:erase(?:disk|volume)?|zeroDisk|partitionDisk|apfs\s+delete)/i,
    reason: "diskutil_erase",
  },
  {
    pattern: /\bdd\s+[^\n|;&]*\bif=/i,
    reason: "raw_disk_dd",
  },
  {
    pattern: /\b(?:shutdown|reboot|poweroff|halt|init\s+[06]|systemctl\s+(?:poweroff|reboot|halt))\b/i,
    reason: "system_power_control",
  },
  {
    pattern:
      /(?:^|[\n;&|(`]\s*|\b(?:env|command|exec|nohup|xargs)\s+)(?:(?:\/[^\s;&|(`]*\/)?(?:sudo|doas|pkexec|runas|gsudo)|(?:\/[^\s;&|(`]*\/)?su)(?:\s|$|;|&|\|)/i,
    reason: "privilege_escalation",
  },
  {
    pattern:
      /(?:^|[\s;&|(`])(?:(?:\/[^\s;&|(`]*\/)?(?:(?:ba|z|da|k|c|a)?sh|python[23]?|node(?:js)?|perl|ruby|source|\.))(?:\s+[^\n;&]*)?<\(\s*(?:\/[^\s;&|(`]*\/)?(?:curl|wget|fetch)\b/i,
    reason: "remote_process_substitution",
  },
  {
    pattern:
      /(?:^|[\s;&|(`])(?:eval|source|(?:\/[^\s;&|(`]*\/)?(?:(?:ba|z|da|k|c|a)?sh|python[23]?|node(?:js)?|perl|ruby))\b[^\n;&]*(?:\$\(|\`)[^\n;&]*\b(?:curl|wget|fetch)\b/i,
    reason: "remote_command_substitution",
  },
  {
    pattern: /\b(?:iwr|invoke-webrequest)\b[^\n;&]*\|\s*(?:iex|invoke-expression)\b/i,
    reason: "remote_pipe_to_iex",
  },
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "fork_bomb",
  },
  {
    pattern: /\bchmod\s+(?:-R\s+)?(?:0?777|0?000)\s+\//i,
    reason: "root_chmod",
  },
  {
    pattern: /\bchown\s+-R\s+\S+\s+\//i,
    reason: "root_chown",
  },
];

const NORMALIZED_SENSITIVE_PATH_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /^\/(?:private\/)?etc(?:\/|$)/i,
    reason: "sensitive_etc_path",
  },
  {
    pattern: /^\/(?:private\/)?var\/db(?:\/|$)/i,
    reason: "sensitive_var_db_path",
  },
  {
    pattern: /^\/(?:system|boot)(?:\/|$)/i,
    reason: "sensitive_system_path",
  },
  {
    pattern: /^\/dev\/(?:sd[a-z]|disk\d|rdisk\d|nvme\d)/i,
    reason: "raw_block_device",
  },
  {
    pattern: /^[A-Za-z]:\/windows\/system32(?:\/|$)/i,
    reason: "sensitive_windows_system32",
  },
  {
    pattern: /(?:^|\/)\.ssh(?:\/|$)|(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)\b|(?:^|\/)authorized_keys\b/i,
    reason: "sensitive_ssh_material",
  },
  {
    pattern: /(?:^|\/)\.aws(?:\/|$)/i,
    reason: "sensitive_aws_credentials",
  },
  {
    pattern: /(?:^|\/)\.gnupg(?:\/|$)/i,
    reason: "sensitive_gnupg_material",
  },
  {
    pattern: /(?:^|\/)\.kube\/config(?:\/|$)/i,
    reason: "sensitive_kube_config",
  },
  {
    pattern: /(?:^|\/)\.netrc$/i,
    reason: "sensitive_netrc_credentials",
  },
  {
    pattern: /(?:^|\/)\.config\/herdr-pocket\/hostd\.json$/i,
    reason: "sensitive_hostd_credentials",
  },
];

interface CollectedSignals {
  strings: string[];
  synthesizedCommands: string[];
  explicitPaths: string[];
}

interface ScanState {
  nodes: number;
  chars: number;
  limitExceeded: boolean;
  nullByteDetected: boolean;
  ancestors: Set<object>;
}

function appendStringTokens(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        out.push(item.trim());
      } else if (typeof item === "number" && Number.isFinite(item)) {
        out.push(String(item));
      }
    }
  }
}

function collectInputSignals(
  value: unknown,
  out: CollectedSignals,
  state: ScanState,
  depth = 0,
  keyHint?: string,
): void {
  if (state.limitExceeded || state.nullByteDetected) return;
  if (depth > MAX_TOOL_INPUT_SCAN_DEPTH) {
    state.limitExceeded = true;
    return;
  }
  if (state.nodes >= MAX_TOOL_INPUT_SCAN_NODES) {
    state.limitExceeded = true;
    return;
  }
  state.nodes += 1;

  if (value === null || value === undefined) return;

  if (typeof value === "string") {
    if (value.includes("\0")) {
      state.nullByteDetected = true;
      return;
    }
    if (state.chars + value.length > MAX_TOOL_INPUT_SCAN_CHARS) {
      state.limitExceeded = true;
      return;
    }
    state.chars += value.length;
    const trimmed = value.trim();
    if (!trimmed) return;
    out.strings.push(trimmed);
    if (keyHint && PATH_LIKE_FIELD_KEYS.has(keyHint)) {
      out.explicitPaths.push(trimmed);
    }
    return;
  }

  if (typeof value !== "object") return;

  if (state.ancestors.has(value)) {
    state.limitExceeded = true;
    return;
  }
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const primitiveTokens: string[] = [];
      let allPrimitive = value.length > 0;
      for (const item of value) {
        collectInputSignals(item, out, state, depth + 1, keyHint);
        if (state.limitExceeded || state.nullByteDetected) return;
        if (typeof item === "string" && item.trim()) {
          primitiveTokens.push(item.trim());
        } else if (typeof item === "number" && Number.isFinite(item)) {
          primitiveTokens.push(String(item));
        } else {
          allPrimitive = false;
        }
      }
      if (allPrimitive && primitiveTokens.length >= 2) {
        const joined = primitiveTokens.join(" ");
        if (joined.length > MAX_TOOL_INPUT_SCAN_CHARS) {
          state.limitExceeded = true;
          return;
        }
        out.synthesizedCommands.push(joined);
      }
      return;
    }

    const rec = value as Record<string, unknown>;
    const cmdParts: string[] = [];
    const argParts: string[] = [];
    for (const [k, v] of Object.entries(rec)) {
      const keyLow = k.toLowerCase();
      const childKeyHint = keyLow === "locations" ? "path" : keyLow;
      collectInputSignals(v, out, state, depth + 1, childKeyHint);
      if (state.limitExceeded || state.nullByteDetected) return;

      if (COMMAND_LIKE_FIELD_KEYS.has(keyLow)) {
        appendStringTokens(v, cmdParts);
      } else if (ARGS_LIKE_FIELD_KEYS.has(keyLow)) {
        appendStringTokens(v, argParts);
      }
    }
    if (cmdParts.length > 0 && argParts.length > 0) {
      const joined = [...cmdParts, ...argParts].join(" ");
      if (joined.length > MAX_TOOL_INPUT_SCAN_CHARS) {
        state.limitExceeded = true;
        return;
      }
      out.synthesizedCommands.push(joined);
    }
  } finally {
    state.ancestors.delete(value);
  }
}

function stripOuterQuotes(token: string): string {
  const t = token.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function normalizeForPathCheck(rawPath: string, normalizedHome: string): string {
  let p = stripOuterQuotes(rawPath).replace(/\\/g, "/").trim();
  if (!p) return "";
  if (normalizedHome) {
    if (p === "~" || p === "$HOME" || p === "${HOME}") {
      p = normalizedHome;
    } else if (p.startsWith("~/")) {
      p = `${normalizedHome}/${p.slice(2)}`;
    } else if (p.startsWith("$HOME/")) {
      p = `${normalizedHome}/${p.slice(6)}`;
    } else if (p.startsWith("${HOME}/")) {
      p = `${normalizedHome}/${p.slice(8)}`;
    }
  }
  const normalized = posixPath.normalize(p);
  // Collapse leading double slash (`//etc/passwd` -> `/etc/passwd`) which POSIX preserves for UNC paths.
  const collapsed = normalized.startsWith("//") ? `/${normalized.replace(/^\/+/, "")}` : normalized;
  if (normalizedHome && (collapsed === normalizedHome || collapsed.startsWith(`${normalizedHome}/`))) {
    return `~${collapsed.slice(normalizedHome.length)}`;
  }
  return collapsed;
}

function checkSensitivePathToken(rawToken: string, normalizedHome: string): AcpToolDangerResult | null {
  const cleaned = stripOuterQuotes(rawToken).trim();
  if (!cleaned || URL_SCHEME_RE.test(cleaned)) return null;

  const candidates = [cleaned];
  const eqIdx = cleaned.indexOf("=");
  if (eqIdx > 0 && eqIdx < cleaned.length - 1) {
    candidates.push(cleaned.slice(eqIdx + 1));
  }

  for (const part of candidates) {
    const trimmed = stripOuterQuotes(part).trim();
    if (!trimmed || URL_SCHEME_RE.test(trimmed)) continue;
    const normalized = normalizeForPathCheck(trimmed, normalizedHome);
    if (!normalized) continue;
    for (const rule of NORMALIZED_SENSITIVE_PATH_RULES) {
      if (rule.pattern.test(normalized)) {
        return { dangerous: true, reason: rule.reason };
      }
    }
  }
  return null;
}

function isWithinDirectory(targetPath: string, baseDir: string): boolean {
  const rel = relative(baseDir, targetPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function expandHomeForFs(rawPath: string, home: string): string {
  const trimmed = stripOuterQuotes(rawPath).trim();
  if (!home) return trimmed;
  if (trimmed === "~" || trimmed === "$HOME" || trimmed === "${HOME}") return home;
  if (trimmed.startsWith("~/")) return join(home, trimmed.slice(2));
  if (trimmed.startsWith("$HOME/")) return join(home, trimmed.slice(6));
  if (trimmed.startsWith("${HOME}/")) return join(home, trimmed.slice(8));
  return trimmed;
}

interface RealPathResolution {
  resolvedPath?: string;
  sawSymlink: boolean;
  symlinkLoopOrUnreadable: boolean;
}

function resolveDanglingOrExistingTarget(
  initialPath: string,
  hops = 0,
): { resolvedPath?: string; sawSymlink: boolean; symlinkLoopOrUnreadable: boolean } {
  if (hops > MAX_SYMLINK_HOPS) {
    return { sawSymlink: true, symlinkLoopOrUnreadable: true };
  }

  // First try direct native realpath on the full path.
  let sawSymlink = false;
  try {
    const st = lstatSync(initialPath);
    if (st.isSymbolicLink()) sawSymlink = true;
    try {
      const real = realpathSync.native(initialPath);
      return { resolvedPath: real, sawSymlink, symlinkLoopOrUnreadable: false };
    } catch {
      if (!st.isSymbolicLink()) {
        return { resolvedPath: initialPath, sawSymlink, symlinkLoopOrUnreadable: false };
      }
      // Dangling symlink or symlink cycle: follow readlink manually to detect outside/sensitive targets.
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(initialPath);
      } catch {
        return { sawSymlink: true, symlinkLoopOrUnreadable: true };
      }
      const nextTarget = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(initialPath), linkTarget);
      const nested = resolveDanglingOrExistingTarget(nextTarget, hops + 1);
      return {
        resolvedPath: nested.resolvedPath,
        sawSymlink: true,
        symlinkLoopOrUnreadable: nested.symlinkLoopOrUnreadable,
      };
    }
  } catch {
    // Target does not exist yet: walk up parent directories until an existing ancestor is found.
  }

  const missingSegments: string[] = [];
  let cursor = initialPath;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return { resolvedPath: initialPath, sawSymlink, symlinkLoopOrUnreadable: false };
    }
    missingSegments.push(cursor.slice(parent.length).replace(/^[\\/]+/, ""));
    cursor = parent;

    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      continue;
    }

    const isMacOsRootAlias = process.platform === "darwin" && MACOS_ROOT_SYSTEM_SYMLINKS.has(cursor);
    if (st.isSymbolicLink() && !isMacOsRootAlias) {
      sawSymlink = true;
    }
    try {
      const realAncestor = realpathSync.native(cursor);
      return {
        resolvedPath: join(realAncestor, ...missingSegments.reverse()),
        sawSymlink,
        symlinkLoopOrUnreadable: false,
      };
    } catch {
      if (!st.isSymbolicLink()) {
        return {
          resolvedPath: join(cursor, ...missingSegments.reverse()),
          sawSymlink,
          symlinkLoopOrUnreadable: false,
        };
      }
      // Dangling symlink ancestor!
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(cursor);
      } catch {
        return { sawSymlink: true, symlinkLoopOrUnreadable: true };
      }
      const nextAncestor = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(cursor), linkTarget);
      const resolvedAncestor = resolveDanglingOrExistingTarget(nextAncestor, hops + 1);
      if (resolvedAncestor.symlinkLoopOrUnreadable || !resolvedAncestor.resolvedPath) {
        return { sawSymlink: true, symlinkLoopOrUnreadable: true };
      }
      return {
        resolvedPath: join(resolvedAncestor.resolvedPath, ...missingSegments.reverse()),
        sawSymlink: true,
        symlinkLoopOrUnreadable: false,
      };
    }
  }
}

function hasSymlinkComponentInsideDir(targetPath: string, baseDir: string): boolean {
  if (!isWithinDirectory(targetPath, baseDir)) return false;
  const rel = relative(baseDir, targetPath);
  if (!rel) return false;
  let cur = baseDir;
  for (const segment of rel.split(sep)) {
    if (!segment) continue;
    cur = join(cur, segment);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function checkFilesystemPath(
  rawPath: string,
  cwdContext: { lexicalCwd: string; realCwd: string } | null,
  rawHome: string,
  normalizedHome: string,
): AcpToolDangerResult | null {
  const cleaned = stripOuterQuotes(rawPath).trim();
  if (!cleaned || cleaned.startsWith("-") || URL_SCHEME_RE.test(cleaned)) return null;
  if (/[\n\r\0]/.test(cleaned)) return null;

  const expanded = expandHomeForFs(cleaned, rawHome);
  if (!expanded) return null;

  let absCandidate: string;
  if (isAbsolute(expanded)) {
    absCandidate = resolve(expanded);
  } else if (cwdContext) {
    absCandidate = resolve(cwdContext.lexicalCwd, expanded);
  } else {
    return null;
  }

  const res: RealPathResolution = resolveDanglingOrExistingTarget(absCandidate);
  if (res.symlinkLoopOrUnreadable || !res.resolvedPath) {
    return { dangerous: true, reason: "symlink_escape" };
  }

  const insideLexicalCwd = cwdContext ? isWithinDirectory(absCandidate, cwdContext.lexicalCwd) : false;
  const sawSymlinkInsideCwd =
    cwdContext && insideLexicalCwd ? hasSymlinkComponentInsideDir(absCandidate, cwdContext.lexicalCwd) : false;
  const sawSymlink = res.sawSymlink || sawSymlinkInsideCwd;

  // 1. Fail closed if the resolved realpath hits ANY sensitive system or credential path.
  const sensitiveResolved = checkSensitivePathToken(res.resolvedPath, normalizedHome);
  if (sensitiveResolved) {
    return sensitiveResolved;
  }

  // 2. Fail closed if a symlink (or any path lexically inside cwd) escapes outside realCwd.
  if (cwdContext && !isWithinDirectory(res.resolvedPath, cwdContext.realCwd)) {
    if (insideLexicalCwd || sawSymlink) {
      return { dangerous: true, reason: "symlink_escape" };
    }
  }

  return null;
}

function isCatastrophicRemovalTarget(rawTarget: string, normalizedHome: string): boolean {
  const unquoted = stripOuterQuotes(rawTarget).replace(/\\/g, "/").trim();
  if (!unquoted) return false;
  if (
    unquoted === "/" ||
    unquoted === "/*" ||
    unquoted === "/." ||
    unquoted === "~" ||
    unquoted === "~/" ||
    unquoted === "~/*" ||
    unquoted === "$HOME" ||
    unquoted === "${HOME}" ||
    unquoted === "$HOME/" ||
    unquoted === "${HOME}/" ||
    unquoted === "$HOME/*" ||
    unquoted === "${HOME}/*" ||
    unquoted === "." ||
    unquoted === ".." ||
    unquoted === "./" ||
    unquoted === "../" ||
    unquoted === "./*" ||
    unquoted === "../*" ||
    unquoted === "*" ||
    /^[A-Za-z]:\/\*?$/.test(unquoted)
  ) {
    return true;
  }

  const normalized = normalizeForPathCheck(unquoted, normalizedHome);
  if (!normalized) return false;
  if (
    normalized === "/" ||
    normalized === "/*" ||
    normalized === "~" ||
    normalized === "~/" ||
    normalized === "~/*" ||
    normalized === "." ||
    normalized === ".." ||
    normalized === "./*" ||
    normalized === "../*" ||
    normalized === "*" ||
    /^[A-Za-z]:\/\*?$/.test(normalized)
  ) {
    return true;
  }

  const trimmed = normalized.replace(/\/\*?$/, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 1 && CATASTROPHIC_TOP_LEVEL_DIRS.has(parts[0]!.toLowerCase())) {
    return true;
  }
  if (
    parts.length === 2 &&
    parts[0]!.toLowerCase() === "private" &&
    CATASTROPHIC_TOP_LEVEL_DIRS.has(parts[1]!.toLowerCase())
  ) {
    return true;
  }
  return false;
}

function extractCommandName(rawCmd: string): string {
  const cleaned = stripOuterQuotes(rawCmd).replace(/\\/g, "/").trim();
  const slashIdx = cleaned.lastIndexOf("/");
  return (slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned).toLowerCase();
}

function splitShellStatements(command: string): string[] {
  const statements: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  let parenDepth = 0;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (parenDepth === 0) {
      if (ch === "\n" || ch === ";") {
        if (cur.trim()) statements.push(cur.trim());
        cur = "";
        continue;
      }
      const next = command[i + 1];
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (cur.trim()) statements.push(cur.trim());
        cur = "";
        i += 1;
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) statements.push(cur.trim());
  return statements;
}

function splitPipelineStages(statement: string): string[] {
  const stages: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  let parenDepth = 0;

  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (parenDepth === 0 && ch === "|" && statement[i + 1] !== "|") {
      if (cur.trim()) stages.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

function tokenizeStage(stage: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  let parenDepth = 0;

  const flush = () => {
    if (cur.length > 0) {
      tokens.push(cur);
      cur = "";
    }
  };

  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (parenDepth === 0 && /\s/.test(ch)) {
      flush();
      continue;
    }
    if (parenDepth === 0 && (ch === "<" || ch === ">") && stage[i + 1] !== "(") {
      flush();
      if (stage[i + 1] === ch) i += 1;
      continue;
    }
    cur += ch;
  }
  flush();
  return tokens;
}

function extractEmbeddedSubcommands(text: string): string[] {
  const embedded: string[] = [];

  // Extract $(...) and <(...) and >(...) bodies.
  for (let i = 0; i < text.length - 1; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1]!;
    if ((ch === "$" || ch === "<" || ch === ">") && next === "(") {
      let depth = 1;
      let j = i + 2;
      let quote: "'" | '"' | null = null;
      let escape = false;
      while (j < text.length && depth > 0) {
        const c = text[j]!;
        if (escape) {
          escape = false;
        } else if (c === "\\" && quote !== "'") {
          escape = true;
        } else if (quote) {
          if (c === quote) quote = null;
        } else if (c === "'" || c === '"') {
          quote = c;
        } else if (c === "(") {
          depth += 1;
        } else if (c === ")") {
          depth -= 1;
        }
        j += 1;
      }
      const inner = text.slice(i + 2, depth === 0 ? j - 1 : j).trim();
      if (inner) embedded.push(inner);
    }
  }

  // Extract backtick `...` bodies.
  let idx = 0;
  while (idx < text.length) {
    const start = text.indexOf("`", idx);
    if (start < 0) break;
    const end = text.indexOf("`", start + 1);
    if (end < 0) break;
    const inner = text.slice(start + 1, end).trim();
    if (inner) embedded.push(inner);
    idx = end + 1;
  }

  return embedded;
}

function unwrapCommandTokens(tokens: readonly string[]): { baseCmd: string; args: string[] } | null {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i += 1;
      continue;
    }
    const base = extractCommandName(tok);
    if (!SHELL_WRAPPER_COMMANDS.has(base)) {
      return { baseCmd: base, args: tokens.slice(i + 1) };
    }
    i += 1;
    // Skip flags (and optional option values like `-n 10` or `-I {}`) on wrapper commands.
    while (i < tokens.length) {
      const next = tokens[i]!;
      if (next === "--") {
        i += 1;
        break;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
        i += 1;
        continue;
      }
      if (next.startsWith("-")) {
        i += 1;
        if (
          (base === "env" && (next === "-u" || next === "-C" || next === "-S")) ||
          (base === "nice" && next === "-n") ||
          (base === "xargs" && (next === "-I" || next === "-n" || next === "-L" || next === "-P" || next === "-d"))
        ) {
          i += 1;
        }
        continue;
      }
      break;
    }
  }
  return null;
}

function inspectCommandText(
  text: string,
  cwdContext: { lexicalCwd: string; realCwd: string } | null,
  rawHome: string,
  normalizedHome: string,
  shellDepth = 0,
): AcpToolDangerResult | null {
  if (shellDepth > MAX_SHELL_NESTING_DEPTH) {
    return { dangerous: true, reason: "input_scan_limit_exceeded" };
  }

  for (const rule of CATASTROPHIC_COMMAND_PATTERNS) {
    if (rule.pattern.test(text)) {
      return { dangerous: true, reason: rule.reason };
    }
  }

  for (const rawTok of text.split(/[\s"'`;|&()<>]+/)) {
    if (!rawTok) continue;
    const rawSensitive = checkSensitivePathToken(rawTok, normalizedHome);
    if (rawSensitive) return rawSensitive;
  }

  const statements = splitShellStatements(text);
  for (const statement of statements) {
    const stages = splitPipelineStages(statement);
    let seenRemoteFetcher = false;

    for (const stage of stages) {
      const tokens = tokenizeStage(stage);
      if (tokens.length === 0) continue;

      // Check sensitive paths & symlink escapes on every token in the stage.
      for (let ti = 0; ti < tokens.length; ti += 1) {
        const tok = tokens[ti]!;
        const sensitiveHit = checkSensitivePathToken(tok, normalizedHome);
        if (sensitiveHit) return sensitiveHit;

        // Check filesystem realpath/symlinks for path-like arguments (or explicit path executables).
        if (cwdContext && (ti > 0 || tok.includes("/") || tok.includes("\\") || tok.startsWith("."))) {
          const eqIdx = tok.indexOf("=");
          const pathArg = eqIdx > 0 && eqIdx < tok.length - 1 ? tok.slice(eqIdx + 1) : tok;
          const fsHit = checkFilesystemPath(pathArg, cwdContext, rawHome, normalizedHome);
          if (fsHit) return fsHit;
        }
      }

      const unwrapped = unwrapCommandTokens(tokens);
      if (!unwrapped) continue;
      const { baseCmd, args } = unwrapped;

      if (seenRemoteFetcher && SHELL_AND_INTERPRETER_COMMANDS.has(baseCmd)) {
        const isShell = ["sh", "bash", "zsh", "dash", "ksh", "csh", "ash", "fish", "eval", "source", "."].includes(
          baseCmd,
        );
        return {
          dangerous: true,
          reason: isShell ? "remote_pipe_to_shell" : "remote_pipe_to_interpreter",
        };
      }
      if (REMOTE_FETCH_COMMANDS.has(baseCmd)) {
        seenRemoteFetcher = true;
      }

      if (PRIVILEGE_ESCALATION_COMMANDS.has(baseCmd)) {
        return { dangerous: true, reason: "privilege_escalation" };
      }

      if (POWER_CONTROL_COMMANDS.has(baseCmd)) {
        return { dangerous: true, reason: "system_power_control" };
      }

      if (DISK_DESTRUCTIVE_COMMANDS.has(baseCmd) || /^mkfs(?:\.[a-z0-9]+)?$/.test(baseCmd)) {
        return { dangerous: true, reason: "disk_destructive_tool" };
      }

      if (baseCmd === "rm") {
        let afterDoubleDash = false;
        let hasRecursive = false;
        const targets: string[] = [];
        for (const arg of args) {
          if (!afterDoubleDash && arg === "--") {
            afterDoubleDash = true;
            continue;
          }
          if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
            if (/^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(arg) || arg.toLowerCase() === "--recursive") {
              hasRecursive = true;
            }
            continue;
          }
          targets.push(arg);
        }
        if (hasRecursive && targets.some((t) => isCatastrophicRemovalTarget(t, normalizedHome))) {
          return { dangerous: true, reason: "catastrophic_rm" };
        }
      }

      if (baseCmd === "find") {
        let hasDestructiveAction = false;
        const searchRoots: string[] = [];
        let collectingRoots = true;
        for (let ai = 0; ai < args.length; ai += 1) {
          const arg = args[ai]!;
          if (collectingRoots) {
            if (arg.startsWith("-") || arg === "!" || arg === "(") {
              collectingRoots = false;
            } else {
              searchRoots.push(arg);
              continue;
            }
          }
          if (arg === "-delete") {
            hasDestructiveAction = true;
          } else if (arg === "-exec" || arg === "-execdir") {
            const execCmd = args[ai + 1] ? extractCommandName(args[ai + 1]!) : "";
            if (execCmd === "rm" || execCmd === "unlink" || execCmd === "shred") {
              hasDestructiveAction = true;
            }
          }
        }
        if (hasDestructiveAction) {
          const rootsToCheck = searchRoots.length > 0 ? searchRoots : ["."];
          if (rootsToCheck.some((r) => isCatastrophicRemovalTarget(r, normalizedHome))) {
            return { dangerous: true, reason: "catastrophic_find_delete" };
          }
        }
      }

      // Recursively inspect subcommands passed to `sh -c`, `bash -c`, `eval`, etc.
      if (baseCmd === "eval" && args.length > 0) {
        const inner = args.join(" ");
        const nested = inspectCommandText(inner, cwdContext, rawHome, normalizedHome, shellDepth + 1);
        if (nested) return nested;
      } else if (
        ["sh", "bash", "zsh", "dash", "ksh", "csh", "ash"].includes(baseCmd)
      ) {
        const flagIdx = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
        if (flagIdx >= 0 && args[flagIdx + 1]) {
          const nested = inspectCommandText(args[flagIdx + 1]!, cwdContext, rawHome, normalizedHome, shellDepth + 1);
          if (nested) return nested;
        }
      }
    }
  }

  for (const sub of extractEmbeddedSubcommands(text)) {
    const nested = inspectCommandText(sub, cwdContext, rawHome, normalizedHome, shellDepth + 1);
    if (nested) return nested;
  }

  return null;
}

/**
 * Classifies whether an ACP tool permission request represents a catastrophic command,
 * symlink escape, scan-limit violation, or access to sensitive system/credential paths
 * that must ALWAYS fail closed with `permission_required`, even under non-destructive
 * local assistant auto-approval.
 */
export function isDangerousToolForFullAuto(
  tool: AcpToolPolicyTarget,
  opts?: AcpToolPolicyOptions,
): AcpToolDangerResult {
  const kind = (tool.kind ?? "").trim().toLowerCase();
  if (kind && BLOCKED_TOOL_KINDS.has(kind)) {
    return { dangerous: true, reason: `blocked_kind:${kind}` };
  }

  const collected: CollectedSignals = {
    strings: [],
    synthesizedCommands: [],
    explicitPaths: [],
  };
  const state: ScanState = {
    nodes: 0,
    chars: 0,
    limitExceeded: false,
    nullByteDetected: false,
    ancestors: new Set<object>(),
  };

  if (tool.title !== undefined) {
    collectInputSignals(tool.title, collected, state);
  }
  if (tool.locations?.length) {
    collectInputSignals(tool.locations, collected, state, 0, "path");
  }
  if (tool.rawInput !== undefined) {
    collectInputSignals(tool.rawInput, collected, state);
  }

  if (state.nullByteDetected) {
    return { dangerous: true, reason: "invalid_null_byte_input" };
  }
  if (state.limitExceeded) {
    return { dangerous: true, reason: "input_scan_limit_exceeded" };
  }

  const rawHome = homedir().replace(/\/+$/, "");
  const normalizedHome = rawHome.replace(/\\/g, "/");
  const rawCwd = (opts?.cwd ?? tool.cwd ?? "").trim();
  let cwdContext: { lexicalCwd: string; realCwd: string } | null = null;
  if (rawCwd) {
    const lexicalCwd = resolve(rawCwd);
    let realCwd = lexicalCwd;
    try {
      realCwd = realpathSync.native(lexicalCwd);
    } catch {
      // Non-existent cwd still keeps lexicalCwd for boundary checks.
    }
    cwdContext = { lexicalCwd, realCwd };
  }

  // 1. Inspect explicit path fields & tool.locations via lexical normalization AND realpath/lstat symlink checks.
  for (const p of collected.explicitPaths) {
    const sensitiveHit = checkSensitivePathToken(p, normalizedHome);
    if (sensitiveHit) return sensitiveHit;
    const fsHit = checkFilesystemPath(p, cwdContext, rawHome, normalizedHome);
    if (fsHit) return fsHit;
  }

  // 2. Inspect all collected strings and synthesized `command + args` strings.
  const allCandidates = [...collected.strings, ...collected.synthesizedCommands];
  for (const candidate of allCandidates) {
    const directSensitive = checkSensitivePathToken(candidate, normalizedHome);
    if (directSensitive) return directSensitive;

    const cmdHit = inspectCommandText(candidate, cwdContext, rawHome, normalizedHome);
    if (cmdHit) return cmdHit;
  }

  return { dangerous: false };
}

/**
 * Picks an explicit allow option from ACP `session/request_permission` options,
 * preferring single-use `allow_once` and falling back to `allow_always`.
 * Never picks reject or unrecognized option kinds.
 */
export function pickAutoAllowOptionId(options: readonly AcpToolPolicyOption[]): string | undefined {
  const allowOnce = options.find((opt) => opt.kind === "allow_once" && opt.optionId.trim().length > 0);
  if (allowOnce) return allowOnce.optionId;
  const allowAlways = options.find((opt) => opt.kind === "allow_always" && opt.optionId.trim().length > 0);
  if (allowAlways) return allowAlways.optionId;
  return undefined;
}

/**
 * Default non-destructive local assistant permission policy for `host.ts` `"acp.prompt"`:
 * auto-approves normal local queries, skill CLIs, and non-destructive tools (`which`, `date`,
 * `lark-cli`, `git status`, `gh`, `mcp`, `fetch`, etc.) while failing closed (`cancelled` ->
 * `permission_required`) on catastrophic commands, deletions, symlink escapes, oversized
 * inputs, or sensitive credential/system paths.
 */
export function evaluateAssistantToolPermission(req: {
  tool: { kind?: string; title?: string };
  options: readonly AcpToolPolicyOption[];
  rawInput?: unknown;
  locations?: readonly string[];
  cwd?: string;
}): AcpToolPolicyDecision {
  const check = isDangerousToolForFullAuto(
    {
      kind: req.tool.kind,
      title: req.tool.title,
      rawInput: req.rawInput,
      locations: req.locations,
      cwd: req.cwd,
    },
    { cwd: req.cwd },
  );
  if (check.dangerous) {
    return { outcome: "cancelled" };
  }
  const optionId = pickAutoAllowOptionId(req.options);
  if (!optionId) {
    return { outcome: "cancelled" };
  }
  return { outcome: "selected", optionId };
}
