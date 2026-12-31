import { homedir } from "node:os";
import { canonicalUnifloHarnessId } from "@herdr-pocket/protocol";
import { IS_WINDOWS, programName } from "./platform.ts";
import { argvSessionId } from "./sessionhint.ts";
import { base } from "./util.ts";

/** Session IDs must start with an alphanumeric character (rejects flags like `--last` or `-r`). */
export const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
const SAFE_FLAG_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,119}$/;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Extracts safe, strictly allowlisted runtime flags from a running agent's foreground argv. */
export function extractSafeFlags(harness: string, fgArgv?: readonly string[]): string[] {
  if (!fgArgv || fgArgv.length < 2) return [];
  const h = harness.toLowerCase();
  if (h !== "claude" && h !== "claude-code") return [];
  const out: string[] = [];
  for (let i = 1; i < fgArgv.length; i += 1) {
    const a = fgArgv[i]!;
    if (a === "--dangerously-skip-permissions") {
      if (!out.includes(a)) out.push(a);
      continue;
    }
    if (a === "--permission-mode" || a === "--model") {
      const next = fgArgv[i + 1];
      if (next && SAFE_FLAG_VALUE_RE.test(next) && !next.startsWith("-")) {
        out.push(a, next);
        i += 1;
      }
      continue;
    }
    if (a.startsWith("--permission-mode=") || a.startsWith("--model=")) {
      const eq = a.indexOf("=");
      const key = a.slice(0, eq);
      const val = a.slice(eq + 1);
      if (SAFE_FLAG_VALUE_RE.test(val)) {
        out.push(key, val);
      }
    }
  }
  return out;
}

/** Extracts a session ID directly from a foreground agent's argv as a Uniflo-independent fallback. */
export function extractSessionIdFromArgv(fgArgv?: readonly string[]): string | undefined {
  if (!fgArgv || fgArgv.length < 2) return undefined;
  const id = argvSessionId(fgArgv, canonicalUnifloHarnessId(fgArgv[0]));
  if (id && SAFE_SESSION_ID_RE.test(id)) return id;
  for (let i = 1; i < fgArgv.length; i += 1) {
    const a = fgArgv[i]!;
    if (a === "--") break;
    if (a === "--resume" || a === "--resume-id" || a === "-r" || a === "--session" || a === "--conversation") {
      const next = fgArgv[i + 1];
      if (next && SAFE_SESSION_ID_RE.test(next)) return next;
    }
    for (const prefix of ["--resume=", "--resume-id=", "--session=", "--conversation="]) {
      if (a.startsWith(prefix)) {
        const val = a.slice(prefix.length);
        if (SAFE_SESSION_ID_RE.test(val)) return val;
      }
    }
    if (a === "resume" && (i === 1 || (i === 3 && fgArgv[1] === "-c" && fgArgv[2] === "tui.resume_cwd=current"))) {
      const next = fgArgv[i + 1];
      if (next && SAFE_SESSION_ID_RE.test(next)) return next;
    }
  }
  return undefined;
}

/** Extracts the raw session ID portion from a Uniflo key like `"claude:<uuid>"` or `"antigravity:<uuid>"`. */
export function sessionIdFromKey(sessionKey?: string): string | undefined {
  if (!sessionKey) return undefined;
  const colon = sessionKey.indexOf(":");
  const raw = colon >= 0 ? sessionKey.slice(colon + 1).trim() : sessionKey.trim();
  return SAFE_SESSION_ID_RE.test(raw) ? raw : undefined;
}

/** Builds a fallback validated resume argv when Uniflo is unavailable or did not return one. */
export function buildFallbackResumeArgv(
  entry: { harness: string; sessionId?: string; sessionKey?: string; safeFlags?: string[] },
): string[] | null {
  const sid = entry.sessionId ?? sessionIdFromKey(entry.sessionKey);
  if (!sid || !SAFE_SESSION_ID_RE.test(sid)) return null;
  const h = canonicalUnifloHarnessId(entry.harness) ?? entry.harness.toLowerCase();
  if (h === "claude") return ["claude", ...(entry.safeFlags ?? []), "--resume", sid];
  if (h === "omp") return ["omp", "--resume", sid];
  if (h === "pi") return ["pi", "--session", sid];
  if (h === "codex") return ["codex", "resume", sid];
  if (h === "antigravity") return ["agy", `--conversation=${sid}`];
  if (h === "opencode") return ["opencode", "--session", sid];
  if (h === "kilo") return ["kilo", "--session", sid];
  if (h === "deveco") return ["deveco", "--session", sid];
  if (h === "gemini") return ["gemini", "--resume", sid];
  if (h === "minimax") return ["mcode", "--session", sid];
  if (h === "mimocode") return ["mimo", "--session", sid];
  if (h === "qoder") return ["qodercli", "--resume", sid];
  if (h === "qwen") return ["qwen", "--resume", sid];
  if (h === "workbuddy") return ["workbuddy", "--resume", sid];
  if (h === "codebuddy") return ["codebuddy", "--resume", sid];
  if (h === "hermes") return ["hermes", "--resume", sid];
  if (h === "factory") return ["droid", "--resume", sid];
  if (h === "cursor") return ["cursor-agent", "--resume", sid];
  if (h === "grok") return ["grok", "--resume", sid];
  if (h === "kimi") return ["kimi", "--session", sid];
  if (h === "prime") return ["prime", "--resume", sid];
  if (h === "dsh") return ["dsh", "tui", "--resume", sid];
  if (h === "kiro") return ["kiro-cli", "--resume-id", sid];
  return null;
}

/**
 * Prepends Codex's `-c tui.resume_cwd=current` config override on resume so Codex never stalls on an
 * interactive folder-mismatch confirmation prompt when resuming in a moved/current directory.
 */
export function withCodexResumeCwdFlag(argv: string[]): string[] {
  if (argv.length < 2) return argv;
  const prog = programName(base(argv[0]!)).toLowerCase();
  if (prog !== "codex") return argv;
  if (!argv.slice(1).includes("resume")) return argv;
  if (argv.some((a) => a.includes("tui.resume_cwd="))) return argv;
  return [argv[0]!, "-c", "tui.resume_cwd=current", ...argv.slice(1)];
}

/** Merges preserved safe flags (e.g. Claude `--permission-mode`) into a Uniflo-provided resume argv without duplicates. */
export function mergeSafeFlags(argv: string[], safeFlags?: readonly string[]): string[] {
  if (!safeFlags?.length || argv.length === 0) return argv;
  const prog = programName(base(argv[0]!)).toLowerCase();
  if (prog !== "claude") return argv;
  const existing = new Set<string>();
  for (const a of argv.slice(1)) {
    const eq = a.indexOf("=");
    existing.add(eq >= 0 ? a.slice(0, eq) : a);
  }
  const extra: string[] = [];
  for (let i = 0; i < safeFlags.length; i += 1) {
    const flag = safeFlags[i]!;
    if (flag === "--dangerously-skip-permissions") {
      if (!existing.has(flag)) extra.push(flag);
    } else if (flag === "--permission-mode" || flag === "--model") {
      const val = safeFlags[i + 1];
      i += 1;
      if (val && !existing.has(flag)) extra.push(flag, val);
    }
  }
  return extra.length ? [argv[0]!, ...extra, ...argv.slice(1)] : argv;
}

/** Quotes a single shell argument safely for POSIX sh/zsh/bash or PowerShell on Windows. */
export function shellQuoteArg(arg: string, isWin = IS_WINDOWS): string {
  if (/^[A-Za-z0-9._/:@=-]+$/.test(arg)) return arg;
  if (isWin) return `'${arg.replace(/'/g, "''")}'`;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Formats a safe one-line command to send into a revived bare shell terminal. */
export function formatResumeShellCommand(argv: string[], cwd?: string, isWin = IS_WINDOWS, shell?: string): string {
  if (isWin && shell === "cmd") {
    const quote = (word: string) => {
      if (/[\0\r\n"%!]/.test(word)) throw new Error("cmd 无法安全传递这些恢复参数");
      return `"${word}"`;
    };
    return `${cwd ? `cd /d ${quote(cwd)} && ` : ""}${argv.map(quote).join(" ")}`;
  }
  const quoted = argv.map((a) => shellQuoteArg(a, isWin));
  if (isWin) {
    const runPart = `& ${quoted[0]} ${quoted.slice(1).join(" ")}`.trim();
    if (cwd) return `Set-Location -LiteralPath ${shellQuoteArg(cwd, true)} -ErrorAction Stop; ${runPart}`;
    return runPart;
  }
  const cmdPart = quoted.join(" ");
  if (cwd) return `cd ${shellQuoteArg(cwd, false)} && ${cmdPart}`;
  return cmdPart;
}

/**
 * Formats an in-place shell resume command while avoiding interactive version-manager `chpwd` prompts:
 * omits `cd` when already in `targetCwd`, and uses `cd -q` in zsh so `chpwd` hooks never stall recovery.
 */
export function formatInPlaceResumeCommand(
  argv: string[],
  targetCwd: string | null | undefined,
  terminalCwd: string | null | undefined,
  isWin = IS_WINDOWS,
  shell?: string,
): string {
  const cleanTarget = targetCwd ?? undefined;
  const cleanTerm = terminalCwd ?? undefined;
  const normTarget = normalizePathForMatch(cleanTarget);
  const normTerm = normalizePathForMatch(cleanTerm);
  const effectiveCwd = normTarget && normTerm && normTarget === normTerm ? undefined : cleanTarget;
  if (!isWin && effectiveCwd && shell === "zsh") {
    const cmdPart = argv.map((a) => shellQuoteArg(a, false)).join(" ");
    return `cd -q ${shellQuoteArg(effectiveCwd, false)} && ${cmdPart}`;
  }
  return formatResumeShellCommand(argv, effectiveCwd, isWin, shell);
}

/** Parses a single shell line (ANSI & RPROMPT stripped) to extract prompt match & any text after the prompt. */
export function parseShellPromptLine(rawLine: string, includeRight = false): { isPrompt: boolean; trailing: string } {
  const clean = rawLine.replace(ANSI_ESCAPE_RE, "").trimEnd();
  if (!clean.trim()) return { isPrompt: false, trailing: "" };
  const main = (includeRight ? clean : clean.replace(/\s{4,}\S.*$/, "")).trim();
  if (!main) return { isPrompt: false, trailing: "" };

  const omz = /^➜\s+\S+(?:\s+git:\([^)]+\)(?:\s+[✗✔*+?!]+)?)?(?:\s+(.*))?$/u.exec(main);
  if (omz) return { isPrompt: true, trailing: (omz[1] ?? "").trim() };

  const winPrompt = /^(?:PS\s+)?[A-Za-z]:\\[^>]*>\s*(.*)$/.exec(main);
  if (winPrompt) return { isPrompt: true, trailing: (winPrompt[1] ?? "").trim() };

  const glyphPrompt = /^(?:[^❯›λ\uf432\uf105\uf054]*?)[❯›λ\uf432\uf105\uf054](?:\s+(.*))?$/u.exec(main);
  if (glyphPrompt) return { isPrompt: true, trailing: (glyphPrompt[1] ?? "").trim() };
  const pctPrompt = /^(?:[^%]*?(?:^|[\s~)\]/a-zA-Z_-]))%(?:\s+(.*))?$/u.exec(main);
  if (pctPrompt) return { isPrompt: true, trailing: (pctPrompt[1] ?? "").trim() };
  const dollarPrompt = /^(?:[^$]*?(?:^|[\s~)\]/a-zA-Z0-9_-]))\$(?:\s+(.*))?$/u.exec(main);
  if (dollarPrompt) return { isPrompt: true, trailing: (dollarPrompt[1] ?? "").trim() };
  const rootPrompt = /^[^\s#]+@[^\s#]+[^#]*#(?:\s+(.*))?$/u.exec(main);
  if (rootPrompt) return { isPrompt: true, trailing: (rootPrompt[1] ?? "").trim() };
  const fishPrompt = /^(?:[^\s>]+@[^\s>]+[^>]*)>(?:\s+(.*))?$/u.exec(main);
  if (fishPrompt) return { isPrompt: true, trailing: (fishPrompt[1] ?? "").trim() };

  return { isPrompt: false, trailing: "" };
}

/** True when the last non-empty terminal line looks like a shell prompt with unsent typed user input. */
export function hasPendingShellInput(screenText: string): boolean {
  const lines = screenText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.replace(ANSI_ESCAPE_RE, "").trim().length > 0);
  if (lines.length === 0) return false;
  const parsed = parseShellPromptLine(lines[lines.length - 1]!);
  return parsed.isPrompt && parsed.trailing.length > 0;
}

/** True when the visible terminal tail already shows >= 2 shell prompt lines (user already ran commands). */
export function hasPriorShellPrompts(screenText: string): boolean {
  const lines = screenText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.replace(ANSI_ESCAPE_RE, "").trim().length > 0);
  let promptLines = 0;
  for (const line of lines) {
    const parsed = parseShellPromptLine(line);
    if (parsed.isPrompt) {
      promptLines += 1;
      if (promptLines >= 2) return true;
    }
  }
  return false;
}

export function parseWhereParts(where?: string): { spaceName?: string; tabName?: string } {
  if (!where) return {};
  const idx = where.indexOf(" / ");
  if (idx < 0) return { spaceName: where.trim() || undefined };
  return {
    spaceName: where.slice(0, idx).trim() || undefined,
    tabName: where.slice(idx + 3).trim() || undefined,
  };
}

export function stringArraysEqual(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function normalizePathForMatch(raw?: string): string {
  if (!raw) return "";
  let p = raw.trim().replace(/\\/g, "/");
  if (!p) return "";
  if (p === "~" || p.startsWith("~/")) {
    const h = homedir().replace(/\\/g, "/").replace(/\/+$/, "");
    p = p === "~" ? h : `${h}${p.slice(1)}`;
  }
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return IS_WINDOWS ? p.toLowerCase() : p;
}

export function matchesCwdFilter(itemCwd: string | undefined, filterNorm: string): boolean {
  if (!filterNorm) return true;
  const norm = normalizePathForMatch(itemCwd);
  if (!norm) return false;
  return norm === filterNorm || norm.startsWith(`${filterNorm}/`);
}

export function buildUnifloSearchQuery(query?: string, harnessCanonical?: string, cwdNorm?: string): string {
  const parts: string[] = ["is:root"];
  if (harnessCanonical) parts.push(`h:${harnessCanonical}`);
  if (cwdNorm) {
    const cleanCwd = cwdNorm.trim();
    if (cleanCwd && !/[\s"'`<>]/.test(cleanCwd)) {
      parts.push(`cwd:${cleanCwd}`);
    } else if (cleanCwd) {
      const seg = cleanCwd.split("/").filter(Boolean).pop() ?? "";
      if (seg && !/[\s"'`<>]/.test(seg)) parts.push(`cwd:${seg}`);
    }
  }
  if (query) {
    const safe = query.replace(/(^|\s)parent:\S*/gi, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    if (safe) parts.push(safe);
  }
  return parts.join(" ");
}
