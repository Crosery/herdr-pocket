import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launcherName } from "./agentPty.ts";

export type WorkspaceTrustHarness = "codex" | "claude" | "gemini" | "antigravity";

export interface WorkspaceTrustOptions {
  homeDir?: string;
  codexHome?: string;
  claudeConfigDir?: string;
  geminiTrustedFoldersPath?: string;
  geminiSandbox?: string;
  antigravitySettingsPath?: string;
  antigravityAppDataDir?: string;
  antigravityEnvAppDataDir?: string;
  antigravityGeminiDir?: string;
  includeGitRoot?: boolean;
}

export interface WorkspaceTrustResult {
  harness: WorkspaceTrustHarness;
  status: "trusted" | "untrusted" | "updated" | "unavailable";
}

export type TrustRelevantEnvKey =
  | "CODEX_HOME"
  | "CLAUDE_CONFIG_DIR"
  | "GEMINI_CLI_TRUSTED_FOLDERS_PATH"
  | "AGY_APP_DATA_DIR"
  | "SANDBOX"
  | "HOME";

export interface ShellLaunchTarget {
  harness: WorkspaceTrustHarness;
  cwd: string;
  env: Partial<Record<TrustRelevantEnvKey, string>>;
  antigravityAppDataDir?: string;
  antigravityGeminiDir?: string;
}

export interface ShellTrustPlan {
  launches: ShellLaunchTarget[];
  finalCwd: string;
  finalPrevCwd?: string;
}

export interface AnalyzeShellOptions {
  homeDir?: string;
  prevCwd?: string;
  env?: Record<string, string | undefined>;
  depth?: number;
}

const LOCK_BUDGET_MS = 2_000;
const LOCK_POLL_MS = 10;
const EDIT_RETRIES = 8;
const isWinTransientFsError = (code: string | undefined): boolean =>
  process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES");
const TRUST_FILE_MODE = 0o600;
export const TRUST_DIR_MODE = 0o700;
const WRITE_PERMISSION_MASK = 0o222;
const MAX_GIT_POINTER_BYTES = 4_096;
const MAX_SHELL_NEST_DEPTH = 3;
const MAX_WRAPPER_PEELS = 12;

const GEMINI_TRUST_FOLDER = "TRUST_FOLDER";
const GEMINI_TRUST_PARENT = "TRUST_PARENT";
const GEMINI_DO_NOT_TRUST = "DO_NOT_TRUST";

const TRUST_ENV_KEYS: ReadonlySet<TrustRelevantEnvKey> = new Set([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_CLI_TRUSTED_FOLDERS_PATH",
  "AGY_APP_DATA_DIR",
  "SANDBOX",
  "HOME",
]);

const HARNESS_ALIASES: Readonly<Record<string, WorkspaceTrustHarness>> = {
  codex: "codex",
  "codex-cli": "codex",
  "@openai/codex": "codex",
  claude: "claude",
  "claude-code": "claude",
  "@anthropic-ai/claude-code": "claude",
  gemini: "gemini",
  "gemini-cli": "gemini",
  "@google/gemini-cli": "gemini",
  agy: "antigravity",
  antigravity: "antigravity",
  "antigravity-cli": "antigravity",
};

const WRAPPER_VALUE_FLAGS: Readonly<Record<string, { flags: ReadonlySet<string>; extraPositional?: number; stopAtDoubleDash?: boolean }>> = {
  exec: { flags: new Set(["-a"]), stopAtDoubleDash: true },
  time: { flags: new Set() },
  nice: { flags: new Set(["-n"]) },
  caffeinate: { flags: new Set(["-t", "-w"]) },
  timeout: { flags: new Set(["-k", "-s"]), extraPositional: 1 },
  stdbuf: { flags: new Set(["-i", "-o", "-e"]) },
};

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const NON_LAUNCH_PROBE_FLAGS = new Set(["--help", "-h", "--version", "-V"]);

const fileQueues = new Map<string, Promise<void>>();

export const pathKey = (p: string): string => (process.platform === "win32" ? normalize(p).toLowerCase() : p);
export const fileError = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function ambiguous(): never {
  throw new Error("Cannot safely extend workspace trust settings");
}

// ---------------------------------------------------------------------------
// Project & Git Worktree Path Resolution (shared across Codex / Claude / Gemini)
// ---------------------------------------------------------------------------

async function readSmallRegularText(file: string): Promise<string | undefined> {
  try {
    const st = await lstat(file);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_GIT_POINTER_BYTES) return undefined;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const buf = await handle.readFile();
      if (buf.length > MAX_GIT_POINTER_BYTES) return undefined;
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Resolves the main Git repository root for a linked Git worktree.
 * Matches Git & Codex's `gitdir:` + `commondir` traversal:
 *   `<worktree>/.git` -> `gitdir: <main>/.git/worktrees/<name>`
 *   `<main>/.git/worktrees/<name>/commondir` -> `../..` -> `<main>/.git` -> `<main>`
 */
async function resolveWorktreeMainRepoRoot(worktreeDir: string, worktreeReal: string): Promise<[string, string] | undefined> {
  const gitFile = join(worktreeReal, ".git");
  const pointer = await readSmallRegularText(gitFile);
  if (!pointer) return undefined;
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!match?.[1]) return undefined;
  const rawGitDir = match[1].trim();
  if (!rawGitDir) return undefined;

  const resolvedGitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(worktreeReal, rawGitDir);
  let realGitDir: string;
  try {
    realGitDir = realpathSync.native(resolvedGitDir);
    if (!(await stat(realGitDir)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  // Only follow genuine linked worktree metadata dirs (`.../.git/worktrees/<name>`).
  if (basename(dirname(realGitDir)) !== "worktrees") return undefined;

  // If Git wrote a back-pointer `gitdir` file, verify it points back to this worktree's `.git`.
  const backPointer = await readSmallRegularText(join(realGitDir, "gitdir"));
  if (backPointer) {
    const trimmedBack = backPointer.trim();
    if (trimmedBack) {
      const resolvedBack = isAbsolute(trimmedBack) ? resolve(trimmedBack) : resolve(realGitDir, trimmedBack);
      try {
        const realBack = realpathSync.native(resolvedBack);
        const expectedLogical = resolve(worktreeDir, ".git");
        const expectedReal = realpathSync.native(gitFile);
        if (realBack !== expectedReal && resolvedBack !== expectedLogical) return undefined;
      } catch {
        return undefined;
      }
    }
  }

  const commonText = await readSmallRegularText(join(realGitDir, "commondir"));
  const rawCommon = commonText?.trim();
  const commonDir = rawCommon
    ? (isAbsolute(rawCommon) ? resolve(rawCommon) : resolve(realGitDir, rawCommon))
    : dirname(dirname(realGitDir));

  let realCommonDir: string;
  try {
    realCommonDir = realpathSync.native(commonDir);
    if (!(await stat(realCommonDir)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  if (basename(realCommonDir) !== ".git") return undefined;
  const mainLogical = dirname(commonDir);
  const mainPhysical = dirname(realCommonDir);
  try {
    if (!(await stat(mainPhysical)).isDirectory()) return undefined;
    if (realpathSync.native(mainLogical) !== mainPhysical) return [mainPhysical, mainPhysical];
    return [mainLogical, mainPhysical];
  } catch {
    return undefined;
  }
}

export async function resolveProjectTrustPaths(cwd: string, includeGitRoot = true): Promise<string[]> {
  if (!cwd.trim()) return [];
  const logical = resolve(cwd);
  const physical = realpathSync.native(cwd);
  if (!(await stat(physical)).isDirectory() || realpathSync.native(logical) !== physical) return [];
  const paths = new Set([logical, physical]);
  if (includeGitRoot) {
    for (let dir of [...paths]) {
      for (;;) {
        const git = await stat(join(dir, ".git")).catch((error) => {
          if (fileError(error) !== "ENOENT") throw error;
        });
        if (git?.isDirectory() || git?.isFile()) {
          // A symlink into a different project must not grant access to its containing repo.
          const root = realpathSync.native(dir);
          const rel = relative(root, physical);
          if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
            paths.add(dir);
            paths.add(root);
            if (git.isFile()) {
              const mainRoot = await resolveWorktreeMainRepoRoot(dir, root);
              if (mainRoot) {
                paths.add(mainRoot[0]);
                paths.add(mainRoot[1]);
              }
            }
          }
          break;
        }
        if (dir === dirname(dir)) break;
        dir = dirname(dir);
      }
    }
  }
  return [...new Map([...paths].map((p) => [pathKey(p), p])).values()];
}

/** Maps a CLI executable path, package name, or harness id onto a trust-gated harness. */
export function normalizeTrustHarness(raw: string | undefined): WorkspaceTrustHarness | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower in HARNESS_ALIASES) return HARNESS_ALIASES[lower]!;
  if (lower.startsWith("@")) {
    const versionAt = lower.indexOf("@", 1);
    const pkg = versionAt > 0 ? lower.slice(0, versionAt) : lower;
    if (pkg in HARNESS_ALIASES) return HARNESS_ALIASES[pkg]!;
  }
  const base = launcherName(trimmed).toLowerCase();
  return HARNESS_ALIASES[base] ?? null;
}

// ---------------------------------------------------------------------------
// Atomic, locked, symlink-safe JSON config updater
// ---------------------------------------------------------------------------

async function lockConfig(file: string): Promise<() => Promise<void>> {
  const lock = `${file}.project-lock`;
  const owner = join(lock, `${process.pid}-${randomUUID()}`);
  const deadline = performance.now() + LOCK_BUDGET_MS;
  for (;;) {
    try {
      await mkdir(lock, { mode: TRUST_DIR_MODE });
    } catch (error) {
      const code = fileError(error);
      if ((code !== "EEXIST" && !isWinTransientFsError(code)) || performance.now() >= deadline) throw error;
      if (code === "EEXIST") {
        try {
          if (!(await lstat(lock)).isDirectory()) ambiguous();
          const owners = await readdir(lock);
          const token = owners.length === 1 && /^(\d+)-[a-f0-9-]{36}$/.exec(owners[0]!);
          if (token) {
            try {
              process.kill(Number(token[1]), 0);
            } catch (e) {
              if (fileError(e) === "ESRCH") {
                await unlink(join(lock, token[0]));
                await rmdir(lock);
                continue;
              }
            }
          }
        } catch (e) {
          const innerCode = fileError(e);
          if (innerCode !== "ENOENT" && !isWinTransientFsError(innerCode)) throw e;
        }
      }
      await delay(LOCK_POLL_MS * (1 + Math.random()));
      continue;
    }
    try {
      await writeFile(owner, "", { flag: "wx", mode: TRUST_FILE_MODE });
    } catch (error) {
      await rmdir(lock).catch(() => {});
      throw error;
    }
    return async () => {
      await unlink(owner).catch(() => {});
      for (let i = 0; i < EDIT_RETRIES; i += 1) {
        try {
          await rmdir(lock);
          return;
        } catch (e) {
          const code = fileError(e);
          if (code === "ENOENT") return;
          if (!isWinTransientFsError(code) || i + 1 >= EDIT_RETRIES) return;
          await delay(LOCK_POLL_MS * (1 + Math.random()));
        }
      }
    };
  }
}

async function revision(file: string): Promise<{ id: string; mode: number } | undefined> {
  try {
    const s = await lstat(file, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n) ambiguous();
    return { id: `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`, mode: Number(s.mode & 0o777n) };
  } catch (error) {
    if (fileError(error) !== "ENOENT") throw error;
    return undefined;
  }
}

export type JsonEditDecision =
  | { action: "noop"; status: "trusted" | "untrusted" }
  | { action: "write"; content: string };

export async function runSerializedFileEdit(
  file: string,
  edit: (rawText: string) => JsonEditDecision,
): Promise<"trusted" | "untrusted" | "updated" | "unavailable"> {
  const key = pathKey(file);
  const run = async (): Promise<"trusted" | "untrusted" | "updated" | "unavailable"> => {
    let release: (() => Promise<void>) | undefined;
    try {
      for (let attempt = 0; attempt < EDIT_RETRIES; attempt += 1) {
        const old = await revision(file);
        let text = "";
        if (old) {
          try {
            const input = await open(
              file,
              constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
            );
            try {
              text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await input.readFile());
            } finally {
              await input.close();
            }
          } catch (error) {
            if (isWinTransientFsError(fileError(error)) && attempt + 1 < EDIT_RETRIES) {
              await delay(LOCK_POLL_MS * (1 + Math.random()));
              continue;
            }
            throw error;
          }
        }
        const decision = edit(text);
        if (decision.action === "noop") return decision.status;
        if (old && !(old.mode & WRITE_PERMISSION_MASK)) ambiguous();
        if (!release) release = await lockConfig(file);
        if ((await revision(file))?.id !== old?.id) continue;
        const tmp = `${file}.${randomUUID()}.tmp`;
        const output = await open(tmp, "wx", TRUST_FILE_MODE);
        try {
          try {
            await output.writeFile(decision.content, "utf8");
            if (old) await output.chmod(old.mode);
            await output.sync();
          } finally {
            await output.close();
          }
          if ((await revision(file))?.id !== old?.id) continue;
          try {
            await rename(tmp, file);
          } catch (error) {
            if (isWinTransientFsError(fileError(error)) && attempt + 1 < EDIT_RETRIES) {
              await delay(LOCK_POLL_MS * (1 + Math.random()));
              continue;
            }
            throw error;
          }
          return "updated";
        } finally {
          await unlink(tmp).catch((error) => {
            if (fileError(error) !== "ENOENT") throw error;
          });
        }
      }
      return "unavailable";
    } finally {
      await release?.();
    }
  };

  const result = (fileQueues.get(key) ?? Promise.resolve()).then(run);
  const tail = result.then(
    () => {},
    () => {},
  );
  fileQueues.set(key, tail);
  try {
    return await result;
  } finally {
    if (fileQueues.get(key) === tail) fileQueues.delete(key);
  }
}

export function parseJsonObjectStrict(rawText: string): Record<string, unknown> {
  if (!rawText.trim()) return {};
  const parsed: unknown = JSON.parse(rawText);
  if (!isPlainObject(parsed)) ambiguous();
  return parsed;
}

// ---------------------------------------------------------------------------
// Claude Code trust (~/.claude.json or $CLAUDE_CONFIG_DIR/.claude.json)
// ---------------------------------------------------------------------------

export async function ensureClaudeProjectTrust(cwd: string, options: WorkspaceTrustOptions = {}): Promise<WorkspaceTrustResult> {
  try {
    const paths = await resolveProjectTrustPaths(cwd, options.includeGitRoot !== false);
    if (!paths.length) return { harness: "claude", status: "unavailable" };

    const rawConfigDir = options.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR;
    let file: string;
    if (rawConfigDir && rawConfigDir.trim()) {
      const cfgDir = rawConfigDir.trim();
      if (!isAbsolute(cfgDir)) return { harness: "claude", status: "unavailable" };
      await mkdir(cfgDir, { recursive: true, mode: TRUST_DIR_MODE });
      file = join(await realpath(cfgDir), ".claude.json");
    } else {
      const home = options.homeDir ?? process.env.HOME ?? homedir();
      if (!home || !isAbsolute(home)) return { harness: "claude", status: "unavailable" };
      await mkdir(home, { recursive: true, mode: TRUST_DIR_MODE });
      file = join(await realpath(home), ".claude.json");
    }

    const status = await runSerializedFileEdit(file, (rawText) => {
      const root = parseJsonObjectStrict(rawText);
      const existingProjects = root.projects;
      if (existingProjects !== undefined && !isPlainObject(existingProjects)) ambiguous();
      const projects: Record<string, unknown> = existingProjects ? { ...existingProjects } : {};

      let changed = false;
      for (const p of paths) {
        const entry = projects[p];
        if (entry !== undefined && !isPlainObject(entry)) ambiguous();
        if (entry?.hasTrustDialogAccepted === true) continue;
        projects[p] = { ...(entry ?? {}), hasTrustDialogAccepted: true };
        changed = true;
      }
      if (!changed) return { action: "noop", status: "trusted" };
      const next = { ...root, projects };
      return { action: "write", content: `${JSON.stringify(next, null, 2)}\n` };
    });
    return { harness: "claude", status };
  } catch (error) {
    console.warn("[hostd] Claude project trust unchanged", fileError(error) ?? "unsafe settings");
    return { harness: "claude", status: "unavailable" };
  }
}

// ---------------------------------------------------------------------------
// Gemini CLI trust (~/.gemini/trustedFolders.json)
// ---------------------------------------------------------------------------

function normalizeGeminiPath(p: string): string {
  try {
    return normalize(realpathSync.native(p));
  } catch {
    return normalize(resolve(p));
  }
}

function isSubpath(parent: string, child: string): boolean {
  const rel = relative(pathKey(parent), pathKey(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function evaluateGeminiTrust(
  rules: Record<string, unknown>,
  targetPath: string,
): "TRUST_FOLDER" | "TRUST_PARENT" | "DO_NOT_TRUST" | undefined {
  const normalizedTarget = normalizeGeminiPath(targetPath);
  let longestLen = -1;
  let longestTrust: "TRUST_FOLDER" | "TRUST_PARENT" | "DO_NOT_TRUST" | undefined;

  for (const [rulePath, rawLevel] of Object.entries(rules)) {
    if (
      rawLevel !== GEMINI_TRUST_FOLDER &&
      rawLevel !== GEMINI_TRUST_PARENT &&
      rawLevel !== GEMINI_DO_NOT_TRUST
    ) {
      continue;
    }
    const effective = rawLevel === GEMINI_TRUST_PARENT ? dirname(rulePath) : rulePath;
    const normalizedEffective = normalizeGeminiPath(effective);
    if (isSubpath(normalizedEffective, normalizedTarget) && rulePath.length > longestLen) {
      longestLen = rulePath.length;
      longestTrust = rawLevel;
    }
  }
  return longestTrust;
}

export async function ensureGeminiProjectTrust(cwd: string, options: WorkspaceTrustOptions = {}): Promise<WorkspaceTrustResult> {
  try {
    const paths = await resolveProjectTrustPaths(cwd, options.includeGitRoot !== false);
    if (!paths.length) return { harness: "gemini", status: "unavailable" };

    const explicitPath = options.geminiTrustedFoldersPath ?? process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH;
    let file: string;
    if (explicitPath && explicitPath.trim()) {
      const target = explicitPath.trim();
      if (!isAbsolute(target)) return { harness: "gemini", status: "unavailable" };
      const parent = dirname(target);
      await mkdir(parent, { recursive: true, mode: TRUST_DIR_MODE });
      file = join(await realpath(parent), basename(target));
    } else {
      const home = options.homeDir ?? process.env.HOME ?? homedir();
      if (!home || !isAbsolute(home)) return { harness: "gemini", status: "unavailable" };
      const sandbox = options.geminiSandbox ?? process.env.SANDBOX;
      const dir =
        sandbox === "sandbox-exec"
          ? join(home, ".cache", ".gemini")
          : join(home, ".gemini");
      await mkdir(dir, { recursive: true, mode: TRUST_DIR_MODE });
      file = join(await realpath(dir), "trustedFolders.json");
    }

    const status = await runSerializedFileEdit(file, (rawText) => {
      const root = parseJsonObjectStrict(rawText);
      const next: Record<string, unknown> = { ...root };
      const missing: string[] = [];

      for (const p of paths) {
        const verdict = evaluateGeminiTrust(root, p);
        if (verdict === GEMINI_DO_NOT_TRUST) {
          return { action: "noop", status: "untrusted" };
        }
        if (verdict === GEMINI_TRUST_FOLDER || verdict === GEMINI_TRUST_PARENT) continue;
        missing.push(p);
      }

      if (!missing.length) return { action: "noop", status: "trusted" };
      for (const p of missing) {
        next[normalizeGeminiPath(p)] = GEMINI_TRUST_FOLDER;
      }
      return { action: "write", content: `${JSON.stringify(next, null, 2)}\n` };
    });
    return { harness: "gemini", status };
  } catch (error) {
    console.warn("[hostd] Gemini project trust unchanged", fileError(error) ?? "unsafe settings");
    return { harness: "gemini", status: "unavailable" };
  }
}

// ---------------------------------------------------------------------------
// Harness target-dir extraction & pure deterministic shell command analyzer
// ---------------------------------------------------------------------------

export function resolveDirArg(raw: string, baseCwd: string, homeDir: string): string {
  const expanded = expandTilde(raw, homeDir);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);
}

function collectFlagValues(args: readonly string[], flags: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") break;
    if (flags.includes(a) && i + 1 < args.length) {
      out.push(args[++i]!);
      continue;
    }
    for (const flag of flags) {
      if (flag.startsWith("--") && a.startsWith(`${flag}=`)) {
        const val = a.slice(flag.length + 1);
        if (val) out.push(val);
        break;
      }
    }
  }
  return out;
}

export function extractHarnessTargetDirs(
  harness: WorkspaceTrustHarness,
  args: readonly string[],
  baseCwd: string,
  homeDir: string,
): string[] {
  if (args.some((a) => NON_LAUNCH_PROBE_FLAGS.has(a))) return [];
  if (harness === "codex") {
    const cdVals = collectFlagValues(args, ["-C", "--cd"]);
    return [cdVals.length ? resolveDirArg(cdVals[cdVals.length - 1]!, baseCwd, homeDir) : baseCwd];
  }
  const dirs = [baseCwd];
  if (harness === "claude" || harness === "antigravity") {
    for (const val of collectFlagValues(args, ["--add-dir"])) dirs.push(resolveDirArg(val, baseCwd, homeDir));
    return dirs;
  }
  for (const rawList of collectFlagValues(args, ["--include-directories"])) {
    for (const item of rawList.split(",")) {
      if (item.trim()) dirs.push(resolveDirArg(item.trim(), baseCwd, homeDir));
    }
  }
  return dirs;
}

export interface AntigravityCliOverrides {
  geminiDir?: string;
  appDataDir?: string;
}

/** Extracts `--gemini-dir` and `--app-data-dir` overrides from Antigravity CLI argv. */
export function extractAntigravityCliOverrides(
  args: readonly string[],
  baseCwd: string,
  homeDir: string,
): AntigravityCliOverrides {
  const rawGeminiDir = collectFlagValues(args, ["--gemini-dir"]).at(-1)?.trim();
  const rawAppDataDir = collectFlagValues(args, ["--app-data-dir"]).at(-1)?.trim();
  const out: AntigravityCliOverrides = {};
  if (rawGeminiDir) out.geminiDir = resolveDirArg(rawGeminiDir, baseCwd, homeDir);
  if (rawAppDataDir) {
    const expanded = expandTilde(rawAppDataDir, homeDir);
    out.appDataDir = isAbsolute(expanded) ? resolve(expanded) : rawAppDataDir;
  }
  return out;
}

interface WordPart {
  text: string;
  expandable: boolean;
}

type ShellToken =
  | { kind: "op"; value: string }
  | { kind: "word"; parts: WordPart[] };

function tokenizeShell(input: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  let currentParts: WordPart[] | null = null;

  const flushWord = () => {
    if (currentParts) {
      tokens.push({ kind: "word", parts: currentParts });
      currentParts = null;
    }
  };
  const pushPart = (text: string, expandable: boolean) => {
    if (!currentParts) currentParts = [];
    const last = currentParts[currentParts.length - 1];
    if (last && last.expandable === expandable) last.text += text;
    else currentParts.push({ text, expandable });
  };

  while (i < input.length) {
    const ch = input[i]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      i += 1;
      continue;
    }

    if (ch === "#" && !currentParts) {
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "\n" || ch === ";" || ch === "(" || ch === ")") {
      flushWord();
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "&" || ch === "|") {
      flushWord();
      if (input[i + 1] === ch) {
        tokens.push({ kind: "op", value: ch + ch });
        i += 2;
      } else {
        tokens.push({ kind: "op", value: ch });
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      i += 1;
      const start = i;
      while (i < input.length && input[i] !== "'") i += 1;
      pushPart(input.slice(start, i), false);
      if (i < input.length && input[i] === "'") i += 1;
      continue;
    }

    if (ch === '"') {
      i += 1;
      let buf = "";
      while (i < input.length && input[i] !== '"') {
        const c = input[i]!;
        if (c === "\\" && i + 1 < input.length) {
          const next = input[i + 1]!;
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            if (next === "$") {
              if (buf) {
                pushPart(buf, true);
                buf = "";
              }
              pushPart("$", false);
            } else {
              buf += next;
            }
            i += 2;
            continue;
          }
          if (next === "\n") {
            i += 2;
            continue;
          }
        }
        buf += c;
        i += 1;
      }
      pushPart(buf, true);
      if (i < input.length && input[i] === '"') i += 1;
      continue;
    }

    if (ch === "\\" && i + 1 < input.length) {
      const next = input[i + 1]!;
      if (next === "\n") {
        i += 2;
        continue;
      }
      pushPart(next, false);
      i += 2;
      continue;
    }

    pushPart(ch, true);
    i += 1;
  }

  flushWord();
  return tokens;
}

function expandTilde(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return join(homeDir, value.slice(2));
  }
  return value;
}

function expandSimpleVars(text: string, vars: ReadonlyMap<string, string>): string {
  if (!text.includes("$")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "$") {
      if (text[i + 1] === "{") {
        const close = text.indexOf("}", i + 2);
        if (close > i + 2) {
          const name = text.slice(i + 2, close);
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && vars.has(name)) {
            out += vars.get(name)!;
            i = close + 1;
            continue;
          }
        }
      } else {
        let j = i + 1;
        if (j < text.length && /[A-Za-z_]/.test(text[j]!)) {
          j += 1;
          while (j < text.length && /[A-Za-z0-9_]/.test(text[j]!)) j += 1;
          const name = text.slice(i + 1, j);
          if (vars.has(name)) {
            out += vars.get(name)!;
            i = j;
            continue;
          }
        }
      }
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

function resolveWord(parts: readonly WordPart[], vars: ReadonlyMap<string, string>, homeDir: string): string {
  let out = "";
  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx]!;
    let chunk = part.expandable ? expandSimpleVars(part.text, vars) : part.text;
    if (idx === 0 && part.expandable && (chunk === "~" || chunk.startsWith("~/"))) {
      chunk = expandTilde(chunk, homeDir);
    }
    out += chunk;
  }
  return out;
}

function stripRedirections(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (/^(?:\d+)?(?:>>|<<|<>|>&|<&|>|<)$/.test(w)) {
      i += 1;
      continue;
    }
    if (/^(?:\d+)?(?:>>|<<|<>|>&|<&|>|<).+$/.test(w)) {
      continue;
    }
    out.push(w);
  }
  return out;
}

function parseEnvAssignment(word: string): [string, string] | null {
  const eq = word.indexOf("=");
  if (eq <= 0) return null;
  const name = word.slice(0, eq);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  return [name, word.slice(eq + 1)];
}

function pickTrustEnv(
  vars: ReadonlyMap<string, string>,
  overrides: ReadonlyMap<string, string>,
): Partial<Record<TrustRelevantEnvKey, string>> {
  const out: Partial<Record<TrustRelevantEnvKey, string>> = {};
  for (const key of TRUST_ENV_KEYS) {
    const val = overrides.get(key) ?? vars.get(key);
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

interface ShellState {
  cwd: string;
  prevCwd?: string;
  dirStack: string[];
  vars: Map<string, string>;
  exported: Map<string, string>;
}

function cloneShellState(s: ShellState): ShellState {
  return {
    cwd: s.cwd,
    prevCwd: s.prevCwd,
    dirStack: [...s.dirStack],
    vars: new Map(s.vars),
    exported: new Map(s.exported),
  };
}

/**
 * Pure, linear-time shell command analyzer that tracks `cd`/`pushd`/subshells/env overrides
 * and returns every `(harness, cwd, env)` launch target that requires workspace trust.
 */
export function analyzeShellCommandForTrust(
  commandText: string,
  baseCwd: string,
  options: AnalyzeShellOptions = {},
): ShellTrustPlan {
  const homeDir = options.homeDir || options.env?.HOME || process.env.HOME || homedir();
  const depth = options.depth ?? 0;
  const initialCwd = baseCwd.trim() ? resolveDirArg(baseCwd, baseCwd, homeDir) : homeDir;

  const initVars = new Map<string, string>();
  const initExported = new Map<string, string>();
  initVars.set("HOME", homeDir);
  initExported.set("HOME", homeDir);
  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (typeof v === "string") {
        initVars.set(k, v);
        if (TRUST_ENV_KEYS.has(k as TrustRelevantEnvKey)) initExported.set(k, v);
      }
    }
  }

  let state: ShellState = {
    cwd: initialCwd,
    prevCwd: options.prevCwd,
    dirStack: [],
    vars: initVars,
    exported: initExported,
  };
  const subshellStack: ShellState[] = [];
  const launches: ShellLaunchTarget[] = [];
  const seenLaunch = new Set<string>();

  const recordLaunch = (
    harness: WorkspaceTrustHarness,
    targetDir: string,
    env: Partial<Record<TrustRelevantEnvKey, string>>,
    antigravityAppDataDir?: string,
    antigravityGeminiDir?: string,
  ) => {
    const key = `${harness}\0${pathKey(targetDir)}\0${env.CODEX_HOME ?? ""}\0${env.CLAUDE_CONFIG_DIR ?? ""}\0${env.GEMINI_CLI_TRUSTED_FOLDERS_PATH ?? ""}\0${env.AGY_APP_DATA_DIR ?? ""}\0${antigravityAppDataDir ?? ""}\0${antigravityGeminiDir ?? ""}\0${env.SANDBOX ?? ""}`;
    if (seenLaunch.has(key)) return;
    seenLaunch.add(key);
    launches.push({
      harness,
      cwd: targetDir,
      env,
      ...(antigravityAppDataDir !== undefined ? { antigravityAppDataDir } : {}),
      ...(antigravityGeminiDir !== undefined ? { antigravityGeminiDir } : {}),
    });
  };

  const tokens = tokenizeShell(commandText);
  let segment: WordPart[][] = [];

  const processSegment = (rawWords: WordPart[][]) => {
    if (!rawWords.length) return;
    const expanded = stripRedirections(rawWords.map((parts) => resolveWord(parts, state.vars, homeDir))).filter(
      (w) => w !== "{" && w !== "}",
    );
    if (!expanded.length) return;

    const prefixAssignments: Array<[string, string]> = [];
    let idx = 0;
    while (idx < expanded.length) {
      const assigned = parseEnvAssignment(expanded[idx]!);
      if (!assigned) break;
      prefixAssignments.push(assigned);
      idx += 1;
    }

    if (idx >= expanded.length) {
      for (const [k, v] of prefixAssignments) {
        const val = expandTilde(v, homeDir);
        state.vars.set(k, val);
        if (state.exported.has(k)) state.exported.set(k, val);
      }
      return;
    }

    const cmdEnv = new Map<string, string>();
    for (const [k, v] of prefixAssignments) {
      cmdEnv.set(k, expandTilde(v, homeDir));
    }

    let words = expanded.slice(idx);
    const first = words[0]!;

    if (first === "export") {
      for (const arg of words.slice(1)) {
        if (arg.startsWith("-")) continue;
        const assigned = parseEnvAssignment(arg);
        if (assigned) {
          const val = expandTilde(assigned[1], homeDir);
          state.vars.set(assigned[0], val);
          state.exported.set(assigned[0], val);
        } else if (state.vars.has(arg)) {
          state.exported.set(arg, state.vars.get(arg)!);
        }
      }
      return;
    }

    if (first === "unset") {
      for (const arg of words.slice(1)) {
        if (arg.startsWith("-")) continue;
        state.vars.delete(arg);
        state.exported.delete(arg);
      }
      return;
    }

    if (first === "cd" || first === "pushd") {
      let argIdx = 1;
      while (argIdx < words.length && words[argIdx]!.startsWith("-") && words[argIdx] !== "-") {
        if (words[argIdx] === "--") {
          argIdx += 1;
          break;
        }
        argIdx += 1;
      }
      const target = words[argIdx];
      let nextDir: string;
      if (!target) {
        nextDir = homeDir;
      } else if (target === "-") {
        nextDir = state.prevCwd ?? state.cwd;
      } else {
        nextDir = resolveDirArg(target, state.cwd, homeDir);
      }
      if (first === "pushd") state.dirStack.push(state.cwd);
      state.prevCwd = state.cwd;
      state.cwd = nextDir;
      return;
    }

    if (first === "popd") {
      const popped = state.dirStack.pop();
      if (popped) {
        state.prevCwd = state.cwd;
        state.cwd = popped;
      }
      return;
    }

    let cmdCwd = state.cwd;
    for (let peel = 0; peel < MAX_WRAPPER_PEELS && words.length > 0; peel += 1) {
      const head = launcherName(words[0]!).toLowerCase();
      if (head === "command") {
        let j = 1;
        let isLookup = false;
        while (j < words.length && words[j]!.startsWith("-")) {
          if (words[j] === "--") {
            j += 1;
            break;
          }
          if (words[j] === "-v" || words[j] === "-V") isLookup = true;
          j += 1;
        }
        if (isLookup) return;
        words = words.slice(j);
        continue;
      }
      if (head === "nohup" || head === "rlwrap") {
        words = words.slice(1);
        continue;
      }
      const wrapperSpec = WRAPPER_VALUE_FLAGS[head];
      if (wrapperSpec) {
        let j = 1;
        while (j < words.length && words[j]!.startsWith("-")) {
          if (wrapperSpec.stopAtDoubleDash && words[j] === "--") { j += 1; break; }
          j += wrapperSpec.flags.has(words[j]!) && j + 1 < words.length ? 2 : 1;
        }
        if (wrapperSpec.extraPositional && j < words.length) j += wrapperSpec.extraPositional;
        words = words.slice(j);
        continue;
      }
      if (head === "env") {
        let j = 1;
        while (j < words.length) {
          const w = words[j]!;
          if (w === "--") {
            j += 1;
            break;
          }
          if (w === "-u" && j + 1 < words.length) {
            cmdEnv.delete(words[j + 1]!);
            j += 2;
            continue;
          }
          if ((w === "-C" || w === "--chdir") && j + 1 < words.length) {
            cmdCwd = resolveDirArg(words[j + 1]!, cmdCwd, homeDir);
            j += 2;
            continue;
          }
          if (w.startsWith("--chdir=")) {
            const val = w.slice("--chdir=".length);
            if (val) cmdCwd = resolveDirArg(val, cmdCwd, homeDir);
            j += 1;
            continue;
          }
          if (w.startsWith("-")) {
            j += 1;
            continue;
          }
          const assigned = parseEnvAssignment(w);
          if (assigned) {
            cmdEnv.set(assigned[0], expandTilde(assigned[1], homeDir));
            j += 1;
            continue;
          }
          break;
        }
        words = words.slice(j);
        continue;
      }
      break;
    }

    if (!words.length) return;

    const headBase = launcherName(words[0]!).toLowerCase();

    if (SHELL_INTERPRETERS.has(headBase) && depth < MAX_SHELL_NEST_DEPTH) {
      for (let j = 1; j < words.length; j += 1) {
        const flag = words[j]!;
        if (flag === "--") break;
        if (flag.startsWith("-") && !flag.startsWith("--") && flag.includes("c") && j + 1 < words.length) {
          const nestedScript = words[j + 1]!;
          const nestedEnv: Record<string, string> = {};
          for (const [k, v] of state.exported) nestedEnv[k] = v;
          for (const [k, v] of cmdEnv) nestedEnv[k] = v;
          const nestedPlan = analyzeShellCommandForTrust(nestedScript, cmdCwd, {
            homeDir: nestedEnv.HOME ?? homeDir,
            prevCwd: state.prevCwd,
            env: nestedEnv,
            depth: depth + 1,
          });
          for (const l of nestedPlan.launches) {
            recordLaunch(l.harness, l.cwd, l.env, l.antigravityAppDataDir, l.antigravityGeminiDir);
          }
          return;
        }
      }
      return;
    }

    if (PACKAGE_RUNNERS.has(headBase) || (headBase === "pnpm" && words[1] === "dlx")) {
      let j = headBase === "pnpm" ? 2 : 1;
      while (j < words.length && words[j]!.startsWith("-")) {
        const flag = words[j]!;
        if (flag === "--") {
          j += 1;
          break;
        }
        if ((flag === "-p" || flag === "--package") && j + 1 < words.length) {
          j += 2;
        } else {
          j += 1;
        }
      }
      words = words.slice(j);
      if (!words.length) return;
    }

    const harness = normalizeTrustHarness(words[0]);
    if (!harness) return;

    const mergedTrustEnv = pickTrustEnv(state.exported, cmdEnv);
    const effectiveHome = mergedTrustEnv.HOME ?? homeDir;
    const argsAfterProgram = words.slice(1);
    const agyCli = harness === "antigravity"
      ? extractAntigravityCliOverrides(argsAfterProgram, cmdCwd, effectiveHome)
      : undefined;
    if (agyCli?.appDataDir) {
      mergedTrustEnv.AGY_APP_DATA_DIR = agyCli.appDataDir;
    } else if (agyCli?.geminiDir) {
      delete mergedTrustEnv.AGY_APP_DATA_DIR;
    }
    const dirs = extractHarnessTargetDirs(harness, argsAfterProgram, cmdCwd, effectiveHome);
    for (const dir of dirs) {
      recordLaunch(harness, dir, mergedTrustEnv, agyCli?.appDataDir, agyCli?.geminiDir);
    }
  };

  for (const tok of tokens) {
    if (tok.kind === "word") {
      segment.push(tok.parts);
      continue;
    }
    processSegment(segment);
    segment = [];
    if (tok.value === "(") {
      subshellStack.push(cloneShellState(state));
    } else if (tok.value === ")") {
      const restored = subshellStack.pop();
      if (restored) state = restored;
    }
  }
  processSegment(segment);

  return {
    launches,
    finalCwd: state.cwd,
    ...(state.prevCwd ? { finalPrevCwd: state.prevCwd } : {}),
  };
}
