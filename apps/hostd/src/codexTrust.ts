import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensureAntigravityProjectTrust } from "./antigravityTrust.ts";
import {
  analyzeShellCommandForTrust,
  ensureClaudeProjectTrust,
  ensureGeminiProjectTrust,
  extractAntigravityCliOverrides,
  extractHarnessTargetDirs,
  normalizeTrustHarness,
  pathKey,
  resolveDirArg,
  resolveProjectTrustPaths,
  type AnalyzeShellOptions,
  type ShellLaunchTarget,
  type ShellTrustPlan,
  type WorkspaceTrustHarness,
  type WorkspaceTrustOptions,
  type WorkspaceTrustResult,
} from "./workspaceTrust.ts";

export {
  analyzeShellCommandForTrust,
  ensureAntigravityProjectTrust,
  resolveProjectTrustPaths,
  type AnalyzeShellOptions,
  type ShellLaunchTarget,
  type ShellTrustPlan,
  type WorkspaceTrustHarness,
  type WorkspaceTrustOptions,
  type WorkspaceTrustResult,
};

export interface CodexTrustOptions { codexHome?: string; includeGitRoot?: boolean }
export interface CodexTrustResult { status: "trusted" | "untrusted" | "updated" | "unavailable" }

const TRUST = 'trust_level = "trusted"';
const quoteKey = (key: string) => JSON.stringify(key).replaceAll("\x7f", "\\u007F");
const projectKey = (path: string) => process.platform === "win32" ? normalize(path).toLowerCase() : path;
const fileError = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
function ambiguous(): never { throw new Error("Cannot safely extend project settings"); }

// A source position is either just after a complete statement or just inside an inline
// table. Edits only insert text there, never reserialize settings, comments or secrets.
interface Site { at: number; inline?: boolean; nonempty?: boolean }
interface Project { site?: Site; prefix?: string; level?: string }

function trustEdit(source: string, paths: string[]): string | "untrusted" | undefined {
  const projects = new Map<string, Project>();
  let inlineProjects: Site | undefined;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let i = source.startsWith("\uFEFF") ? 1 : 0;
  function space() { while (source[i] === " " || source[i] === "\t") i++; }
  function lineEnd() {
    space();
    if (source[i] === "#") while (i < source.length && source[i] !== "\n") i++;
    if (i < source.length) {
      if (source[i] === "\r") i++;
      if (source[i++] !== "\n") ambiguous();
    }
  }
  function quoted(key = false): string {
    const q = source[i]!;
    const multiline = !key && source.startsWith(q.repeat(3), i);
    i += multiline ? 3 : 1;
    if (multiline && source.startsWith("\r\n", i)) i += 2;
    else if (multiline && source[i] === "\n") i++;
    const start = i;
    while (i < source.length) {
      if (source[i] === q) {
        if (!multiline) {
          const raw = source.slice(start, i++);
          return q === '"' ? decode(raw) : raw;
        }
        const begin = i;
        while (source[i] === q) i++;
        if (i - begin > 5) ambiguous();
        if (i - begin >= 3) {
          const raw = source.slice(start, i - 3);
          return q === '"' ? decode(raw) : raw;
        }
      } else if (q === '"' && source[i] === "\\") {
        i += 2;
      } else {
        if (!multiline && (source[i] === "\r" || source[i] === "\n")) ambiguous();
        i++;
      }
    }
    return ambiguous();
  }
  function decode(raw: string): string {
    // Decode only the already delimited basic string. Literal strings have no escapes.
    return raw.replace(/\\(?:[ \t]*\r?\n\s*|U[\da-fA-F]{8}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|[\s\S])/g, escape => {
      if (escape.includes("\n")) return "";
      if (escape.length > 2) return String.fromCodePoint(parseInt(escape.slice(2), 16));
      if (escape === "\\e") return "\x1b";
      return JSON.parse(`"${escape}"`);
    });
  }
  function key() {
    const parts: string[] = [];
    for (;;) {
      space();
      if (source[i] === '"' || source[i] === "'") parts.push(quoted(true));
      else {
        const start = i;
        while (i < source.length && /[\w-]/.test(source[i]!)) i++;
        if (i === start) ambiguous();
        parts.push(source.slice(start, i));
      }
      space();
      if (source[i] !== ".") return parts;
      i++;
    }
  }
  // Skip unrelated values as a unit, including arrays of multiline strings and inline
  // tables. A line that resembles a project header inside one is never a declaration.
  function skipValue() {
    const end: string[] = [];
    const start = i;
    while (i < source.length) {
      const c = source[i]!;
      if (!end.length && ",}#\r\n".includes(c)) break;
      if (c === '"' || c === "'") quoted();
      else if (c === "#") lineEnd();
      else {
        if (c === "[" || c === "{") end.push(c === "[" ? "]" : "}");
        if ((c === "]" || c === "}") && end.pop() !== c) ambiguous();
        i++;
      }
    }
    if (i === start || end.length) ambiguous();
  }
  function assignment(scope: string[], inside?: Site) {
    const parts = [...scope, ...key()];
    if (source[i++] !== "=") ambiguous();
    space();
    const path = parts[1];
    const project = parts[0] === "projects" && path !== undefined ? projectKey(path) : undefined;
    const entry = project !== undefined ? projects.get(project) ?? {} : undefined;
    if (parts[0] === "projects" && parts.length <= 2) {
      if (source[i++] !== "{") ambiguous();
      const site: Site = { at: i, inline: true };
      if (entry) {
        if (entry.site) ambiguous();
        entry.site = site;
        projects.set(project!, entry);
      } else {
        if (inlineProjects || projects.size) ambiguous();
        inlineProjects = site;
      }
      space();
      while (source[i] !== "}") {
        site.nonempty = true;
        assignment(parts, site);
        space();
        if (source[i] !== ",") break;
        i++;
        space();
      }
      if (source[i++] !== "}") ambiguous();
    } else if (entry && parts[2] === "trust_level") {
      if (entry.level !== undefined || parts.length !== 3 || (source[i] !== '"' && source[i] !== "'")) ambiguous();
      entry.level = quoted();
      if (entry.level !== "trusted" && entry.level !== "untrusted") ambiguous();
    } else skipValue();
    if (!inside) lineEnd();
    if (entry && project !== undefined) {
      if (!entry.site && scope.length < 2) {
        entry.site = inside ?? { at: i };
        entry.prefix = `${scope.length ? "" : "projects."}${quoteKey(path!)}.`;
      }
      projects.set(project, entry);
    }
  }

  let scope: string[] = [];
  while (i < source.length) {
    space();
    if (i === source.length) break;
    if ("#\r\n".includes(source[i]!)) { lineEnd(); continue; }
    if (source[i] !== "[") { assignment(scope); continue; }
    i++;
    const array = source[i] === "[";
    if (array) i++;
    scope = key();
    if (source[i++] !== "]" || (array && source[i++] !== "]")) ambiguous();
    lineEnd();
    if (scope[0] !== "projects") continue;
    if (inlineProjects || (array && scope.length <= 2) || scope[2] === "trust_level") ambiguous();
    if (scope.length === 2) {
      const path = projectKey(scope[1]!);
      // A child header can declare an implicit parent before the parent header itself.
      if (projects.get(path)?.site) ambiguous();
      projects.set(path, { site: { at: i } });
    }
  }

  const additions = new Map<Site, string[]>();
  const headers: string[] = [];
  for (const path of paths) {
    const entry = projects.get(projectKey(path));
    // A denial at any equivalent location wins over every grant, including the git root.
    if (entry?.level === "untrusted") return "untrusted";
    if (entry?.level === "trusted") continue;
    const site = entry?.site ?? inlineProjects;
    if (!site) headers.push(`[projects.${quoteKey(path)}]${eol}${TRUST}`);
    else {
      const lines = additions.get(site) ?? [];
      lines.push(entry ? (entry.prefix ?? "") + TRUST : `${quoteKey(path)} = { ${TRUST} }`);
      additions.set(site, lines);
    }
  }
  if (!headers.length && !additions.size) return;
  const newline = (s: string) => s && s !== "\uFEFF" && !s.endsWith("\n") ? eol : "";
  let result = source;
  for (const [site, lines] of [...additions].sort(([a], [b]) => b.at - a.at)) {
    const before = result.slice(0, site.at);
    const extra = site.inline ? lines.join(", ") + (site.nonempty ? ", " : "") : newline(before) + lines.join(eol) + eol;
    result = before + extra + result.slice(site.at);
  }
  if (headers.length) result += newline(result) + headers.join(eol) + eol;
  return result;
}

async function projectPaths(cwd: string, includeGitRoot: boolean) {
  return resolveProjectTrustPaths(cwd, includeGitRoot);
}

const queues = new Map<string, Promise<void>>();
// A separate CLI process may launch against the same home. Bound contention so a failed
// writer cannot hold up terminal startup. Only a demonstrably exited owner is reclaimable.
const LOCK_BUDGET_MS = 2_000;
const LOCK_POLL_MS = 10;
const EDIT_RETRIES = 8;
const isWinTransientFsError = (code: string | undefined): boolean =>
  process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES");
async function lockConfig(file: string) {
  const lock = `${file}.project-lock`;
  const owner = join(lock, `${process.pid}-${randomUUID()}`);
  const deadline = performance.now() + LOCK_BUDGET_MS;
  for (;;) {
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (error) {
      const code = fileError(error);
      if ((code !== "EEXIST" && !isWinTransientFsError(code)) || performance.now() >= deadline) throw error;
      if (code === "EEXIST") {
        try {
          if (!(await lstat(lock)).isDirectory()) ambiguous();
          const owners = await readdir(lock);
          const token = owners.length === 1 && /^(\d+)-[a-f0-9-]{36}$/.exec(owners[0]!);
          if (token) {
            try { process.kill(Number(token[1]), 0); }
            catch (e) {
              if (fileError(e) === "ESRCH") {
                // Unlink the unique token first, so two waiters cannot remove a successor.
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
    try { await writeFile(owner, "", { flag: "wx", mode: 0o600 }); }
    catch (error) { await rmdir(lock).catch(() => {}); throw error; }
    return async () => {
      await unlink(owner).catch((e) => { if (fileError(e) !== "ENOENT") throw e; });
      for (let i = 0; i < EDIT_RETRIES; i += 1) {
        try {
          await rmdir(lock);
          return;
        } catch (e) {
          const code = fileError(e);
          if (code === "ENOENT") return;
          if (!isWinTransientFsError(code) || i + 1 >= EDIT_RETRIES) throw e;
          await delay(LOCK_POLL_MS * (1 + Math.random()));
        }
      }
    };
  }
}

async function revision(file: string) {
  try {
    const s = await lstat(file, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n) ambiguous();
    return { id: `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}`, mode: Number(s.mode & 0o777n) };
  } catch (error) {
    if (fileError(error) !== "ENOENT") throw error;
  }
}

async function update(file: string, paths: string[]): Promise<CodexTrustResult> {
  let release: (() => Promise<void>) | undefined;
  try {
    for (let attempt = 0; attempt < EDIT_RETRIES; attempt++) {
      const old = await revision(file);
      let text = "";
      if (old) {
        try {
          const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
          try {
            text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await input.readFile());
          } finally { await input.close(); }
        } catch (error) {
          if (isWinTransientFsError(fileError(error)) && attempt + 1 < EDIT_RETRIES) {
            await delay(LOCK_POLL_MS * (1 + Math.random()));
            continue;
          }
          throw error;
        }
      }
      const edited = trustEdit(text, paths);
      if (edited === undefined) return { status: "trusted" };
      if (edited === "untrusted") return { status: "untrusted" };
      if (old && !(old.mode & 0o222)) ambiguous();
      if (!release) release = await lockConfig(file);
      // An editor or another host may have replaced the file while we waited.
      if ((await revision(file))?.id !== old?.id) continue;
      const tmp = `${file}.${randomUUID()}.tmp`;
      const output = await open(tmp, "wx", 0o600);
      try {
        try {
          await output.writeFile(edited, "utf8");
          if (old) await output.chmod(old.mode);
          await output.sync();
        } finally { await output.close(); }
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
        return { status: "updated" };
      } finally {
        await unlink(tmp).catch(error => { if (fileError(error) !== "ENOENT") throw error; });
      }
    }
    return { status: "unavailable" };
  } finally { await release?.(); }
}

/** Best effort before a local launch. A refusal or unsafe config leaves the CLI in control. */
export async function ensureCodexProjectTrust(cwd: string, options: CodexTrustOptions = {}): Promise<CodexTrustResult> {
  try {
    const paths = await projectPaths(cwd, options.includeGitRoot !== false);
    if (!paths.length) return { status: "unavailable" };
    const home = options.codexHome || process.env.CODEX_HOME || join(homedir(), ".codex");
    if (!isAbsolute(home)) return { status: "unavailable" };
    await mkdir(home, { recursive: true, mode: 0o700 });
    const file = join(await realpath(home), "config.toml");
    const key = projectKey(file);
    const result = (queues.get(key) ?? Promise.resolve()).then(() => update(file, paths));
    const tail = result.then(() => {}, () => {});
    queues.set(key, tail);
    try { return await result; }
    finally { if (queues.get(key) === tail) queues.delete(key); }
  } catch (error) {
    // File names, project names and parse errors can contain private configuration.
    console.warn("[hostd] Codex project trust unchanged", fileError(error) ?? "unsafe settings");
    return { status: "unavailable" };
  }
}

/** Best-effort pre-seeding of workspace trust before launching a trust-gated agent CLI. */
export async function ensureWorkspaceTrust(
  cwd: string,
  harnessOrProgram: string | undefined,
  options: WorkspaceTrustOptions = {},
): Promise<WorkspaceTrustResult> {
  const harness = normalizeTrustHarness(harnessOrProgram);
  if (!harness) return { harness: "codex", status: "unavailable" };
  if (harness === "codex") {
    const res = await ensureCodexProjectTrust(cwd, {
      codexHome: options.codexHome,
      includeGitRoot: options.includeGitRoot,
    });
    return { harness: "codex", status: res.status };
  }
  if (harness === "claude") {
    return ensureClaudeProjectTrust(cwd, options);
  }
  if (harness === "antigravity") {
    return ensureAntigravityProjectTrust(cwd, options);
  }
  return ensureGeminiProjectTrust(cwd, options);
}

/** Pre-trusts all target directories for a structured `(cwd, argv, env)` CLI launch. */
export async function ensureWorkspaceTrustForCommand(
  cwd: string,
  argv: readonly string[],
  env?: Record<string, string | undefined>,
  fallbackHarness?: string,
): Promise<WorkspaceTrustResult[]> {
  if (!cwd.trim()) return [];
  const harness = normalizeTrustHarness(argv[0]) ?? normalizeTrustHarness(fallbackHarness);
  if (!harness) return [];
  const homeDir = env?.HOME || process.env.HOME || homedir();
  const resolvedBase = resolveDirArg(cwd, cwd, homeDir);
  const argsAfterProgram = argv.slice(1);
  const agyCli = harness === "antigravity"
    ? extractAntigravityCliOverrides(argsAfterProgram, resolvedBase, homeDir)
    : undefined;
  const targetDirs = extractHarnessTargetDirs(harness, argsAfterProgram, resolvedBase, homeDir);
  const seen = new Set<string>();
  const results: WorkspaceTrustResult[] = [];
  for (const dir of targetDirs) {
    const k = pathKey(dir);
    if (seen.has(k)) continue;
    seen.add(k);
    results.push(
      await ensureWorkspaceTrust(dir, harness, {
        homeDir,
        codexHome: env?.CODEX_HOME,
        claudeConfigDir: env?.CLAUDE_CONFIG_DIR,
        geminiTrustedFoldersPath: env?.GEMINI_CLI_TRUSTED_FOLDERS_PATH,
        geminiSandbox: env?.SANDBOX,
        antigravityAppDataDir: agyCli?.appDataDir,
        antigravityEnvAppDataDir:
          agyCli?.appDataDir || agyCli?.geminiDir ? undefined : (env ? (env.AGY_APP_DATA_DIR ?? "") : undefined),
        antigravityGeminiDir: agyCli?.geminiDir,
      }),
    );
  }
  return results;
}

/**
 * Analyzes a shell command line destined for a shell pane (`hrp agents send --raw`, etc.)
 * and pre-seeds workspace trust configs for every detected Codex / Claude / Gemini / Antigravity target.
 */
export async function prepareShellCommandTrust(
  commandText: string,
  baseCwd: string,
  options: AnalyzeShellOptions = {},
): Promise<ShellTrustPlan> {
  const plan = analyzeShellCommandForTrust(commandText, baseCwd, options);
  const fallbackHome = options.homeDir || options.env?.HOME || process.env.HOME || homedir();
  for (const target of plan.launches) {
    await ensureWorkspaceTrust(target.cwd, target.harness, {
      homeDir: target.env.HOME ?? fallbackHome,
      codexHome: target.env.CODEX_HOME ?? options.env?.CODEX_HOME,
      claudeConfigDir: target.env.CLAUDE_CONFIG_DIR ?? options.env?.CLAUDE_CONFIG_DIR,
      geminiTrustedFoldersPath: target.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH ?? options.env?.GEMINI_CLI_TRUSTED_FOLDERS_PATH,
      geminiSandbox: target.env.SANDBOX ?? options.env?.SANDBOX,
      antigravityAppDataDir: target.antigravityAppDataDir,
      antigravityEnvAppDataDir:
        target.antigravityAppDataDir || target.antigravityGeminiDir
          ? undefined
          : (target.env.AGY_APP_DATA_DIR ?? (options.env ? (options.env.AGY_APP_DATA_DIR ?? "") : undefined)),
      antigravityGeminiDir: target.antigravityGeminiDir,
    });
  }
  return plan;
}
