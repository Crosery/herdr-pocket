/**
 * Layer 1 — Host Persistent Assistant Workspace & OS-Supervised Managed Services.
 *
 * Manages `~/.herdr-pocket/assistant/` (`workspace/`, `services/`, `skills/`, `notes/`)
 * with canonical path containment + `O_NOFOLLOW` symlink-escape protection, atomic `0600`
 * registry persistence, bounded per-service logs, live PID liveness checks, process-group
 * teardown (`SIGTERM` -> `SIGKILL`), and pluggable OS supervision (`launchd` / `systemd` /
 * bounded watchdog / mock).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync, constants as fsConstants, existsSync, fstatSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  ASSISTANT_FIVE_LAYER_LIMITS, ASSISTANT_SERVICE_ID_RE,
  type AssistantManagedServiceRecord, type AssistantManagedServiceSpec,
  type AssistantServiceAction, type AssistantServiceActionResult,
  type AssistantServiceIdParams, type AssistantServiceListParams,
  type AssistantServiceListResult, type AssistantServiceLogsParams,
  type AssistantServiceLogsResult, type AssistantServiceRegisterParams,
  type AssistantServiceRegisterResult, type AssistantServiceSupervisorKind,
  type AssistantWorkspaceLayout,
} from "@herdr-pocket/protocol";

const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const MAX_COMMAND_CHARS = 512;
const MAX_ARG_CHARS = 4096;
const MAX_LABEL_CHARS = 80;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_ENV_KEY_CHARS = 64;
const MAX_ENV_VAL_CHARS = 4096;
const MAX_REGISTRY_FILE_BYTES = 4 * 1024 * 1024;
const MIN_LOG_READ_BYTES = 256;
const LOG_TRIM_KEEP_DIVISOR = 2;
const TEMP_FILE_NONCE_BYTES = 8;
const SYSTEMD_RESTART_SEC = 2;
const STOP_SIGKILL_GRACE_MS = 2_000;
const DEFAULT_MOCK_BASE_PID = 41_000;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COMMAND_SHELL_META_RE = /[\s;|&$`<>()\r\n\0"']/;
/** Rejects NUL, CR, LF, and XML 1.0 illegal control chars (`0x01..0x1F` except `\t`, plus `0x7F`). */
const UNSAFE_UNIT_CTRL_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
const BLOCKED_ENV_KEYS = new Set([
  "PATH", "PYTHONPATH", "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS", "LD_AUDIT",
  "ELECTRON_RUN_AS_NODE", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "NODE_OPTIONS", "PYTHONSTARTUP", "BASH_ENV", "ENV",
]);
const WATCHDOG_RESTART_BASE_MS = 500;
const WATCHDOG_RESTART_MAX_MS = 30_000;
const WATCHDOG_MAX_CONSECUTIVE_RESTARTS = 5;

export class AssistantWorkspaceError extends Error {
  readonly code: "bad_request" | "forbidden" | "not_found" | "conflict";
  constructor(code: "bad_request" | "forbidden" | "not_found" | "conflict", message: string) {
    super(message);
    this.name = "AssistantWorkspaceError";
    this.code = code;
  }
}

/** Checks OS process liveness via `kill(pid, 0)` (treating `EPERM` as alive, `ESRCH` as dead). */
export function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function canonicalizeWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cursor = parent;
    }
  }
}

function isStrictlyContained(candidateReal: string, rootReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  return candidateReal.startsWith(prefix);
}

/** Resolves a path strictly within `baseDir` (or `allowedExtraRoots`), blocking `..` and symlink escapes. */
export function resolveWorkspacePathSafe(
  baseDir: string,
  inputPath: string,
  opts: { allowedExtraRoots?: readonly string[]; allowAbsoluteInside?: boolean } = {},
): string {
  if (typeof inputPath !== "string" || !inputPath.trim()) throw new AssistantWorkspaceError("bad_request", "路径不能为空");
  if (inputPath.includes("\0") || UNSAFE_UNIT_CTRL_RE.test(inputPath)) {
    throw new AssistantWorkspaceError("forbidden", "路径包含非法控制字符");
  }
  const trimmed = inputPath.trim();
  const rootReal = canonicalizeWithExistingAncestor(baseDir);
  const allowedRoots = [rootReal, ...(opts.allowedExtraRoots ?? []).map((r) => canonicalizeWithExistingAncestor(r))];

  let candidate: string;
  if (isAbsolute(trimmed)) {
    if (opts.allowAbsoluteInside === false) throw new AssistantWorkspaceError("forbidden", "禁止越界绝对路径");
    candidate = resolve(trimmed);
  } else {
    const normRel = normalize(trimmed);
    if (normRel === ".." || normRel.startsWith(`..${sep}`) || normRel.startsWith("../")) {
      throw new AssistantWorkspaceError("forbidden", "检测到路径穿越，已拒绝访问");
    }
    candidate = resolve(rootReal, normRel);
  }
  const candidateReal = canonicalizeWithExistingAncestor(candidate);
  if (!allowedRoots.some((root) => isStrictlyContained(candidateReal, root))) {
    throw new AssistantWorkspaceError("forbidden", "目标路径超出助理授权工作区范围（禁止路径穿越或符号链接逃逸）");
  }
  return candidateReal;
}

/** Opens an existing file with `O_NOFOLLOW` (plus `lstatSync` pre-check for Windows where `O_NOFOLLOW` is 0), rejecting symlinks & non-regular files and reading up to `maxBytes` from tail. */
export function readRegularFileNoFollow(filePath: string, maxBytes: number): { bytes: Buffer; totalBytes: number; truncated: boolean } {
  if (lstatSync(filePath).isSymbolicLink()) {
    throw new AssistantWorkspaceError("forbidden", "拒绝读取符号链接文件");
  }
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") throw new AssistantWorkspaceError("forbidden", "拒绝读取符号链接文件");
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new AssistantWorkspaceError("forbidden", "目标不是普通文件");
    const totalBytes = stat.size;
    if (totalBytes === 0) return { bytes: Buffer.alloc(0), totalBytes: 0, truncated: false };
    const readLen = Math.min(totalBytes, maxBytes);
    const startOffset = Math.max(0, totalBytes - readLen);
    const buf = Buffer.alloc(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = readSync(fd, buf, offset, readLen - offset, startOffset + offset);
      if (n <= 0) break;
      offset += n;
    }
    return { bytes: offset === readLen ? buf : buf.subarray(0, offset), totalBytes, truncated: totalBytes > readLen };
  } finally {
    closeSync(fd);
  }
}

/** Atomically writes UTF-8 text (`0600`, `O_NOFOLLOW`, `fsync`, rename) and refuses symlink targets. */
export function writeFileAtomicNoFollow(targetPath: string, content: string, mode = PRIVATE_FILE_MODE): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  try {
    if (lstatSync(targetPath).isSymbolicLink()) throw new AssistantWorkspaceError("forbidden", "拒绝覆写符号链接目标");
  } catch (err) {
    if (err instanceof AssistantWorkspaceError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(TEMP_FILE_NONCE_BYTES).toString("hex")}`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW_FLAG, mode);
    const buf = Buffer.from(content, "utf8");
    for (let written = 0; written < buf.length; ) written += writeSync(fd, buf, written, buf.length - written);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function appendBoundedLogNoFollow(logPath: string, chunk: Buffer, maxFileBytes: number): void {
  if (!chunk.length) return;
  try {
    if (existsSync(logPath) && lstatSync(logPath).isSymbolicLink()) return;
    const currentSize = existsSync(logPath) ? lstatSync(logPath).size : 0;
    if (currentSize + chunk.length > maxFileBytes) {
      const keepBytes = Math.floor(maxFileBytes / LOG_TRIM_KEEP_DIVISOR);
      const tail = existsSync(logPath) ? readRegularFileNoFollow(logPath, keepBytes).bytes : Buffer.alloc(0);
      writeFileAtomicNoFollow(logPath, Buffer.concat([tail, chunk]).subarray(-maxFileBytes).toString("utf8"), PRIVATE_FILE_MODE);
      return;
    }
    const fd = openSync(logPath, fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_WRONLY | O_NOFOLLOW_FLAG, PRIVATE_FILE_MODE);
    try { writeSync(fd, chunk, 0, chunk.length); } finally { closeSync(fd); }
  } catch { /* bounded best-effort log writer never crashes supervisor */ }
}

/** Initializes `~/.herdr-pocket/assistant/` layout and rejects symlinked root or child directories. */
export function ensureAssistantWorkspaceLayout(baseDir?: string): AssistantWorkspaceLayout {
  const rootTarget = resolve(baseDir ?? join(homedir(), ".herdr-pocket", "assistant"));
  mkdirSync(rootTarget, { recursive: true, mode: DIR_MODE });
  const rootStat = lstatSync(rootTarget);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AssistantWorkspaceError("forbidden", "助理工作区根目录不能是符号链接");
  }
  const rootReal = realpathSync(rootTarget);
  const dirs = {
    workspaceDir: join(rootReal, "workspace"),
    servicesDir: join(rootReal, "services"),
    logsDir: join(rootReal, "services", "logs"),
    unitsDir: join(rootReal, "services", "units"),
    skillsDir: join(rootReal, "skills"),
    notesDir: join(rootReal, "notes"),
  };
  for (const d of Object.values(dirs)) {
    mkdirSync(d, { recursive: true, mode: DIR_MODE });
    const st = lstatSync(d);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AssistantWorkspaceError("forbidden", `工作区子目录 ${relative(rootReal, d)} 非法`);
    }
    if (!isStrictlyContained(realpathSync(d), rootReal)) throw new AssistantWorkspaceError("forbidden", "工作区子目录越界");
  }
  return { rootDir: rootReal, ...dirs, registryPath: join(dirs.servicesDir, "registry.json") };
}

function assertSafeUnitText(raw: string, fieldName: string): void {
  if (UNSAFE_UNIT_CTRL_RE.test(raw)) {
    throw new AssistantWorkspaceError("bad_request", `${fieldName} 禁止包含换行符或非法控制字符`);
  }
}

const escapeXml = (raw: string): string =>
  raw.replace(UNSAFE_UNIT_CTRL_RE, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const escapeSystemdValue = (raw: string): string =>
  raw.replace(UNSAFE_UNIT_CTRL_RE, " ").replace(/%/g, "%%");

/** Renders a safe macOS `launchd` plist for a managed assistant background service. */
export function renderLaunchdPlist(
  spec: Required<Pick<AssistantManagedServiceSpec, "id" | "command" | "args" | "cwd" | "autoRestart">> & { env?: Record<string, string> },
  logPath: string,
): string {
  const argvXml = [spec.command, ...spec.args].map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");
  const envEntries = Object.entries(spec.env ?? {});
  const envXml = envEntries.length
    ? ["  <key>EnvironmentVariables</key>", "  <dict>", ...envEntries.map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`), "  </dict>"]
    : [];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key><string>${escapeXml(`com.herdr-pocket.assistant.${spec.id}`)}</string>`,
    "  <key>ProgramArguments</key><array>",
    argvXml,
    "  </array>",
    `  <key>WorkingDirectory</key><string>${escapeXml(spec.cwd)}</string>`,
    `  <key>StandardOutPath</key><string>${escapeXml(logPath)}</string>`,
    `  <key>StandardErrorPath</key><string>${escapeXml(logPath)}</string>`,
    `  <key>RunAtLoad</key><true/><key>KeepAlive</key>${spec.autoRestart ? "<true/>" : "<false/>"}`,
    ...envXml,
    "</dict></plist>",
    "",
  ].join("\n");
}

function quoteSystemdArg(arg: string): string {
  const escaped = escapeSystemdValue(arg);
  if (/^[A-Za-z0-9_./:@+=,-]+$/.test(escaped)) return escaped;
  return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "$$")}"`;
}

/** Renders a safe Linux `systemd --user` unit file with `%` specifier & newline injection neutralized. */
export function renderSystemdUserUnit(
  spec: Required<Pick<AssistantManagedServiceSpec, "id" | "command" | "args" | "cwd" | "autoRestart">> & { label?: string; env?: Record<string, string> },
  logPath: string,
): string {
  const execStart = [spec.command, ...spec.args].map(quoteSystemdArg).join(" ");
  const envLines = Object.entries(spec.env ?? {}).map(([k, v]) => `Environment=${quoteSystemdArg(`${k}=${v}`)}`);
  const safeLabel = escapeSystemdValue(spec.label || spec.id);
  const safeLog = escapeSystemdValue(logPath);
  return [
    "[Unit]", `Description=Herdr Pocket Assistant Service (${safeLabel})`, "After=network.target", "",
    "[Service]", "Type=simple", `WorkingDirectory=${quoteSystemdArg(spec.cwd)}`, `ExecStart=${execStart}`,
    `Restart=${spec.autoRestart ? "on-failure" : "no"}`, `RestartSec=${SYSTEMD_RESTART_SEC}`,
    `StandardOutput=append:${safeLog}`, `StandardError=append:${safeLog}`, ...envLines, "",
    "[Install]", "WantedBy=default.target", "",
  ].join("\n");
}

export interface SupervisedServiceRuntimeSpec {
  id: string; label: string; command: string; args: string[]; cwd: string;
  env: Record<string, string>; autoRestart: boolean;
}

export interface AssistantServiceSupervisor {
  readonly kind: AssistantServiceSupervisorKind;
  install(spec: SupervisedServiceRuntimeSpec, layout: AssistantWorkspaceLayout, logPath: string): Promise<{ unitPath?: string; unitContent?: string }>;
  start(spec: SupervisedServiceRuntimeSpec, layout: AssistantWorkspaceLayout, logPath: string): Promise<{ pid?: number }>;
  stop(id: string): Promise<void>;
  restart(spec: SupervisedServiceRuntimeSpec, layout: AssistantWorkspaceLayout, logPath: string): Promise<{ pid?: number }>;
  isAlive?(id: string, pid?: number): boolean;
  close?(): void;
}

function signalProcessGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try { process.kill(-child.pid, sig); return; } catch { /* fall back to direct child kill */ }
  }
  try { child.kill(sig); } catch { /* already exited */ }
}

/** Bounded child-process watchdog supervisor (`shell: false`, process-group teardown, `'error'` safe). */
export class WatchdogServiceSupervisor implements AssistantServiceSupervisor {
  readonly kind: AssistantServiceSupervisorKind;
  private readonly procs = new Map<string, { child: ChildProcess; stopping: boolean; restartAttempts: number; timer?: NodeJS.Timeout; killTimer?: NodeJS.Timeout }>();
  private readonly platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform;
    this.kind = platform === "darwin" ? "launchd" : platform === "linux" ? "systemd" : "watchdog";
  }

  async install(spec: SupervisedServiceRuntimeSpec, layout: AssistantWorkspaceLayout, logPath: string): Promise<{ unitPath?: string; unitContent?: string }> {
    if (this.platform === "darwin") {
      const unitPath = join(layout.unitsDir, `com.herdr-pocket.assistant.${spec.id}.plist`);
      const unitContent = renderLaunchdPlist(spec, logPath);
      writeFileAtomicNoFollow(unitPath, unitContent, PRIVATE_FILE_MODE);
      return { unitPath, unitContent };
    }
    if (this.platform === "linux") {
      const unitPath = join(layout.unitsDir, `herdr-pocket-assistant-${spec.id}.service`);
      const unitContent = renderSystemdUserUnit(spec, logPath);
      writeFileAtomicNoFollow(unitPath, unitContent, PRIVATE_FILE_MODE);
      return { unitPath, unitContent };
    }
    return {};
  }

  async start(spec: SupervisedServiceRuntimeSpec, layout: AssistantWorkspaceLayout, logPath: string): Promise<{ pid?: number }> {
    await this.stop(spec.id);
    return this.spawnOne(spec, layout, logPath, 0);
  }

  private spawnOne(spec: SupervisedServiceRuntimeSpec, layout: AssistantWorkspaceLayout, logPath: string, restartAttempts: number): Promise<{ pid?: number }> {
    return new Promise((resolveStart, rejectStart) => {
      const maxBytes = ASSISTANT_FIVE_LAYER_LIMITS.serviceLogFileMaxBytes;
      let settled = false;
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const entry: { child: ChildProcess; stopping: boolean; restartAttempts: number; timer?: NodeJS.Timeout; killTimer?: NodeJS.Timeout } = {
        child, stopping: false, restartAttempts,
      };
      this.procs.set(spec.id, entry);

      child.on("error", (err) => {
        if (this.procs.get(spec.id) === entry) this.procs.delete(spec.id);
        appendBoundedLogNoFollow(logPath, Buffer.from(`[watchdog] spawn error: ${err.message}\n`, "utf8"), maxBytes);
        if (!settled) { settled = true; rejectStart(err); }
      });
      child.on("spawn", () => {
        if (!settled) { settled = true; resolveStart({ pid: child.pid }); }
      });
      child.stdout?.on("data", (buf: Buffer) => appendBoundedLogNoFollow(logPath, buf, maxBytes));
      child.stderr?.on("data", (buf: Buffer) => appendBoundedLogNoFollow(logPath, buf, maxBytes));
      child.on("exit", (code, signal) => {
        if (entry.killTimer) clearTimeout(entry.killTimer);
        if (this.procs.get(spec.id) !== entry) return;
        if (entry.stopping) { this.procs.delete(spec.id); return; }
        appendBoundedLogNoFollow(logPath, Buffer.from(`[watchdog] exited code=${code ?? "null"} signal=${signal ?? "null"}\n`, "utf8"), maxBytes);
        if (spec.autoRestart && entry.restartAttempts < WATCHDOG_MAX_CONSECUTIVE_RESTARTS) {
          const delay = Math.min(WATCHDOG_RESTART_MAX_MS, WATCHDOG_RESTART_BASE_MS * 2 ** entry.restartAttempts);
          entry.timer = setTimeout(() => {
            if (entry.stopping || this.procs.get(spec.id) !== entry) return;
            void this.spawnOne(spec, layout, logPath, entry.restartAttempts + 1).catch(() => undefined);
          }, delay);
          entry.timer.unref?.();
        } else {
          this.procs.delete(spec.id);
        }
      });
    });
  }

  async stop(id: string): Promise<void> {
    const entry = this.procs.get(id);
    if (!entry) return;
    entry.stopping = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.procs.delete(id);
    if (!entry.child.killed && entry.child.exitCode === null) {
      signalProcessGroup(entry.child, "SIGTERM");
      entry.killTimer = setTimeout(() => {
        if (entry.child.exitCode === null) signalProcessGroup(entry.child, "SIGKILL");
      }, STOP_SIGKILL_GRACE_MS);
      entry.killTimer.unref?.();
    }
  }

  async restart(spec: SupervisedServiceRuntimeSpec, layout: AssistantWorkspaceLayout, logPath: string): Promise<{ pid?: number }> {
    await this.stop(spec.id);
    return this.start(spec, layout, logPath);
  }

  isAlive(id: string, pid?: number): boolean {
    const entry = this.procs.get(id);
    if (entry) return entry.child.exitCode === null && isPidAlive(entry.child.pid);
    return isPidAlive(pid);
  }

  close(): void {
    for (const id of [...this.procs.keys()]) void this.stop(id);
  }
}

/** Deterministic mock supervisor for tests — writes unit files locally without touching host `launchd`/`systemd`. */
export function createMockServiceSupervisor(opts: { platform?: NodeJS.Platform; basePid?: number } = {}): AssistantServiceSupervisor & {
  readonly calls: Array<{ op: "install" | "start" | "stop" | "restart"; id: string }>;
  readonly running: Map<string, number>;
  simulateCrash(id: string): void;
} {
  let nextPid = opts.basePid ?? DEFAULT_MOCK_BASE_PID;
  const calls: Array<{ op: "install" | "start" | "stop" | "restart"; id: string }> = [];
  const running = new Map<string, number>();
  const platform = opts.platform ?? process.platform;
  return {
    kind: "mock",
    calls,
    running,
    simulateCrash(id: string) { running.delete(id); },
    isAlive(id: string) { return running.has(id); },
    async install(spec, layout, logPath) {
      calls.push({ op: "install", id: spec.id });
      const isDarwin = platform === "darwin";
      const unitPath = join(layout.unitsDir, isDarwin ? `com.herdr-pocket.assistant.${spec.id}.plist` : `herdr-pocket-assistant-${spec.id}.service`);
      const unitContent = isDarwin ? renderLaunchdPlist(spec, logPath) : renderSystemdUserUnit(spec, logPath);
      writeFileAtomicNoFollow(unitPath, unitContent, PRIVATE_FILE_MODE);
      return { unitPath, unitContent };
    },
    async start(spec, _layout, logPath) {
      calls.push({ op: "start", id: spec.id });
      const pid = ++nextPid;
      running.set(spec.id, pid);
      appendBoundedLogNoFollow(logPath, Buffer.from(`[mock-supervisor] started ${spec.id} pid=${pid}\n`, "utf8"), ASSISTANT_FIVE_LAYER_LIMITS.serviceLogFileMaxBytes);
      return { pid };
    },
    async stop(id) { calls.push({ op: "stop", id }); running.delete(id); },
    async restart(spec, _layout, logPath) {
      calls.push({ op: "restart", id: spec.id });
      const pid = ++nextPid;
      running.set(spec.id, pid);
      appendBoundedLogNoFollow(logPath, Buffer.from(`[mock-supervisor] restarted ${spec.id} pid=${pid}\n`, "utf8"), ASSISTANT_FIVE_LAYER_LIMITS.serviceLogFileMaxBytes);
      return { pid };
    },
  };
}

interface PersistedServiceEntry { record: AssistantManagedServiceRecord; env: Record<string, string> }
interface PersistedRegistryFile { version: 1; services: PersistedServiceEntry[] }
export interface AssistantServiceManagerOptions {
  baseDir?: string; allowedRoots?: readonly string[]; supervisor?: AssistantServiceSupervisor; now?: () => number;
}

export class AssistantServiceManager {
  readonly layout: AssistantWorkspaceLayout;
  private readonly allowedRoots: readonly string[];
  private readonly supervisor: AssistantServiceSupervisor;
  private readonly now: () => number;
  private readonly entries = new Map<string, PersistedServiceEntry>();
  private opChain: Promise<void> = Promise.resolve();

  constructor(opts: AssistantServiceManagerOptions = {}) {
    this.layout = ensureAssistantWorkspaceLayout(opts.baseDir);
    this.allowedRoots = opts.allowedRoots ?? [];
    this.supervisor = opts.supervisor ?? new WatchdogServiceSupervisor();
    this.now = opts.now ?? (() => Date.now());
    this.loadRegistry();
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.opChain;
    let release!: () => void;
    this.opChain = new Promise<void>((r) => { release = r; });
    return prev.catch(() => undefined).then(fn).finally(() => release());
  }

  private checkRecordAlive(record: AssistantManagedServiceRecord): boolean {
    if (this.supervisor.isAlive) return this.supervisor.isAlive(record.id, record.pid);
    return isPidAlive(record.pid);
  }

  private reconcileLiveness(): boolean {
    let changed = false;
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.record.status === "running" && !this.checkRecordAlive(entry.record)) {
        entry.record = { ...entry.record, status: "stopped", pid: undefined, lastStoppedAt: now, updatedAt: now };
        changed = true;
      }
    }
    if (changed) this.saveRegistry();
    return changed;
  }

  private loadRegistry(): void {
    this.entries.clear();
    if (!existsSync(this.layout.registryPath)) return;
    const raw = readRegularFileNoFollow(this.layout.registryPath, MAX_REGISTRY_FILE_BYTES).bytes.toString("utf8");
    if (!raw.trim()) return;
    let parsed: PersistedRegistryFile;
    try { parsed = JSON.parse(raw) as PersistedRegistryFile; } catch { return; }
    if (!parsed || !Array.isArray(parsed.services)) return;
    for (const item of parsed.services) {
      if (!item?.record || typeof item.record.id !== "string" || !ASSISTANT_SERVICE_ID_RE.test(item.record.id)) continue;
      this.entries.set(item.record.id, {
        record: { ...item.record },
        env: item.env && typeof item.env === "object" ? { ...item.env } : {},
      });
    }
    this.reconcileLiveness();
  }

  private saveRegistry(): void {
    const payload: PersistedRegistryFile = { version: 1, services: [...this.entries.values()] };
    writeFileAtomicNoFollow(this.layout.registryPath, `${JSON.stringify(payload, null, 2)}\n`, PRIVATE_FILE_MODE);
  }

  private validateSpec(raw: AssistantManagedServiceSpec): SupervisedServiceRuntimeSpec & { description?: string } {
    if (!raw || typeof raw !== "object") throw new AssistantWorkspaceError("bad_request", "服务配置无效");
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!ASSISTANT_SERVICE_ID_RE.test(id)) throw new AssistantWorkspaceError("bad_request", "服务 ID 仅允许小写字母、数字及 ._-（1~64 位）");
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command || command.length > MAX_COMMAND_CHARS || COMMAND_SHELL_META_RE.test(command) || UNSAFE_UNIT_CTRL_RE.test(command)) {
      throw new AssistantWorkspaceError("bad_request", "启动命令必须是单个可执行程序路径或名称，禁止包含空格、控制字符或 Shell 元字符");
    }
    const rawArgs = raw.args ?? [];
    if (!Array.isArray(rawArgs) || rawArgs.length > ASSISTANT_FIVE_LAYER_LIMITS.maxServiceArgs) {
      throw new AssistantWorkspaceError("bad_request", `命令参数必须是数组且不超过 ${ASSISTANT_FIVE_LAYER_LIMITS.maxServiceArgs} 项`);
    }
    const args: string[] = [];
    for (const a of rawArgs) {
      if (typeof a !== "string" || a.length > MAX_ARG_CHARS) throw new AssistantWorkspaceError("bad_request", "命令参数类型无效或超长");
      assertSafeUnitText(a, "命令参数");
      args.push(a);
    }
    const cwd = raw.cwd
      ? resolveWorkspacePathSafe(this.layout.rootDir, raw.cwd, { allowedExtraRoots: this.allowedRoots })
      : this.layout.workspaceDir;

    const env: Record<string, string> = {};
    if (raw.env !== undefined) {
      if (!raw.env || typeof raw.env !== "object" || Array.isArray(raw.env)) throw new AssistantWorkspaceError("bad_request", "环境变量必须是键值对象");
      const pairs = Object.entries(raw.env);
      if (pairs.length > ASSISTANT_FIVE_LAYER_LIMITS.maxServiceEnvEntries) {
        throw new AssistantWorkspaceError("bad_request", `环境变量数量超过上限（${ASSISTANT_FIVE_LAYER_LIMITS.maxServiceEnvEntries}）`);
      }
      for (const [k, v] of pairs) {
        if (!ENV_KEY_RE.test(k) || k.length > MAX_ENV_KEY_CHARS || BLOCKED_ENV_KEYS.has(k.toUpperCase())) {
          throw new AssistantWorkspaceError("forbidden", `不允许设置环境变量 ${k}`);
        }
        if (typeof v !== "string" || v.length > MAX_ENV_VAL_CHARS) throw new AssistantWorkspaceError("bad_request", `环境变量 ${k} 的值无效`);
        assertSafeUnitText(v, `环境变量 ${k}`);
        env[k] = v;
      }
    }
    const rawLabel = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, MAX_LABEL_CHARS) : id;
    assertSafeUnitText(rawLabel, "服务标签");
    const description = typeof raw.description === "string" && raw.description.trim() ? raw.description.trim().slice(0, MAX_DESCRIPTION_CHARS) : undefined;
    if (description !== undefined) assertSafeUnitText(description, "服务描述");
    return { id, label: rawLabel, command, args, cwd, env, autoRestart: raw.autoRestart !== false, ...(description ? { description } : {}) };
  }

  resolvePath(relativeOrAbsPath: string): string {
    return resolveWorkspacePathSafe(this.layout.rootDir, relativeOrAbsPath, { allowedExtraRoots: this.allowedRoots });
  }

  list(params: AssistantServiceListParams = {}): AssistantServiceListResult {
    this.reconcileLiveness();
    const statusFilter = params.status ?? "all";
    const services = [...this.entries.values()]
      .map((e) => ({ ...e.record }))
      .filter((s) => statusFilter === "all" || s.status === statusFilter)
      .sort((a, b) => a.id.localeCompare(b.id));
    return { layout: { ...this.layout }, services };
  }

  async register(params: AssistantServiceRegisterParams): Promise<AssistantServiceRegisterResult> {
    return this.withLock(async () => {
      const spec = this.validateSpec(params);
      if (!this.entries.has(spec.id) && this.entries.size >= ASSISTANT_FIVE_LAYER_LIMITS.maxManagedServices) {
        throw new AssistantWorkspaceError("conflict", `托管后台服务数量已达上限（${ASSISTANT_FIVE_LAYER_LIMITS.maxManagedServices}）`);
      }
      const logPath = resolveWorkspacePathSafe(this.layout.logsDir, `${spec.id}.log`, { allowAbsoluteInside: false });
      const installed = await this.supervisor.install(spec, this.layout, logPath);
      const now = this.now();
      const prev = this.entries.get(spec.id)?.record;
      let status: AssistantManagedServiceRecord["status"] = "registered";
      let pid: number | undefined;
      let lastStartedAt = prev?.lastStartedAt;
      let lastStoppedAt = prev?.lastStoppedAt;
      let lastError: string | undefined;

      if (params.start !== false) {
        try {
          const started = await this.supervisor.start(spec, this.layout, logPath);
          status = "running";
          pid = started.pid;
          lastStartedAt = now;
        } catch (err) {
          status = "failed";
          lastError = err instanceof Error ? err.message : String(err);
        }
      } else if (prev) {
        // Re-registering with start=false stops any existing running process to prevent orphans.
        await this.supervisor.stop(spec.id);
        status = "stopped";
        lastStoppedAt = now;
      }

      const record: AssistantManagedServiceRecord = {
        id: spec.id, label: spec.label, command: spec.command, args: spec.args, cwd: spec.cwd,
        envKeys: Object.keys(spec.env).sort(), autoRestart: spec.autoRestart,
        ...(spec.description ? { description: spec.description } : {}),
        supervisor: this.supervisor.kind,
        ...(installed.unitPath ? { unitPath: installed.unitPath } : {}),
        logPath, status, ...(pid !== undefined ? { pid } : {}),
        restartCount: prev?.restartCount ?? 0, ...(lastError ? { lastError } : {}),
        createdAt: prev?.createdAt ?? now, updatedAt: now,
        ...(lastStartedAt !== undefined ? { lastStartedAt } : {}),
        ...(lastStoppedAt !== undefined ? { lastStoppedAt } : {}),
      };
      this.entries.set(spec.id, { record, env: spec.env });
      this.saveRegistry();
      return { service: { ...record }, ...(installed.unitContent ? { unitContent: installed.unitContent } : {}) };
    });
  }

  async restart(params: AssistantServiceIdParams): Promise<AssistantServiceActionResult> {
    return this.withLock(async () => {
      const id = typeof params?.id === "string" ? params.id.trim() : "";
      if (!ASSISTANT_SERVICE_ID_RE.test(id)) throw new AssistantWorkspaceError("bad_request", "无效的服务 ID");
      const entry = this.entries.get(id);
      if (!entry) throw new AssistantWorkspaceError("not_found", `未找到托管服务「${id}」`);
      // Re-validate persisted spec, cwd, and logPath against disk tampering before restarting.
      const revalidated = this.validateSpec({
        id: entry.record.id, label: entry.record.label, command: entry.record.command,
        args: entry.record.args, cwd: entry.record.cwd, env: entry.env,
        autoRestart: entry.record.autoRestart, description: entry.record.description,
      });
      const safeLogPath = resolveWorkspacePathSafe(this.layout.logsDir, `${id}.log`, { allowAbsoluteInside: false });
      const now = this.now();
      try {
        const started = await this.supervisor.restart(revalidated, this.layout, safeLogPath);
        entry.record = {
          ...entry.record, cwd: revalidated.cwd, logPath: safeLogPath, status: "running",
          ...(started.pid !== undefined ? { pid: started.pid } : {}),
          restartCount: entry.record.restartCount + 1, lastError: undefined, lastStartedAt: now, updatedAt: now,
        };
      } catch (err) {
        entry.record = {
          ...entry.record, cwd: revalidated.cwd, logPath: safeLogPath, status: "failed",
          pid: undefined, lastError: err instanceof Error ? err.message : String(err), updatedAt: now,
        };
      }
      this.saveRegistry();
      return { service: { ...entry.record } };
    });
  }

  async stop(params: AssistantServiceIdParams): Promise<AssistantServiceActionResult> {
    return this.withLock(async () => {
      const id = typeof params?.id === "string" ? params.id.trim() : "";
      if (!ASSISTANT_SERVICE_ID_RE.test(id)) throw new AssistantWorkspaceError("bad_request", "无效的服务 ID");
      const entry = this.entries.get(id);
      if (!entry) throw new AssistantWorkspaceError("not_found", `未找到托管服务「${id}」`);
      await this.supervisor.stop(id);
      const now = this.now();
      entry.record = { ...entry.record, status: "stopped", pid: undefined, lastStoppedAt: now, updatedAt: now };
      this.saveRegistry();
      return { service: { ...entry.record } };
    });
  }

  logs(params: AssistantServiceLogsParams): AssistantServiceLogsResult {
    const id = typeof params?.id === "string" ? params.id.trim() : "";
    if (!ASSISTANT_SERVICE_ID_RE.test(id)) throw new AssistantWorkspaceError("bad_request", "无效的服务 ID");
    const entry = this.entries.get(id);
    if (!entry) throw new AssistantWorkspaceError("not_found", `未找到托管服务「${id}」`);
    const maxLines = Math.min(Math.max(Math.floor(params.lines ?? ASSISTANT_FIVE_LAYER_LIMITS.defaultServiceLogLines), 1), ASSISTANT_FIVE_LAYER_LIMITS.maxServiceLogLines);
    const maxBytes = Math.min(Math.max(Math.floor(params.maxBytes ?? ASSISTANT_FIVE_LAYER_LIMITS.defaultServiceLogBytes), MIN_LOG_READ_BYTES), ASSISTANT_FIVE_LAYER_LIMITS.maxServiceLogBytes);
    const safeLogPath = resolveWorkspacePathSafe(this.layout.logsDir, `${id}.log`, { allowAbsoluteInside: false });
    if (!existsSync(safeLogPath)) return { id, logPath: safeLogPath, lines: [], truncated: false, totalBytes: 0 };
    const { bytes, totalBytes, truncated: bytesTruncated } = readRegularFileNoFollow(safeLogPath, maxBytes);
    const rawLines = bytes.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    const sliced = rawLines.length > maxLines ? rawLines.slice(-maxLines) : rawLines;
    return { id, logPath: safeLogPath, lines: sliced, truncated: bytesTruncated || rawLines.length > maxLines, totalBytes };
  }

  close(): void { this.supervisor.close?.(); }
}

/** Dispatches the 5 standard `assistant.service.*` host RPC methods to `AssistantServiceManager`. */
export async function handleAssistantServiceRpc<M extends AssistantServiceAction>(
  method: M,
  params: unknown,
  manager: AssistantServiceManager,
): Promise<
  M extends "assistant.service.list" ? AssistantServiceListResult
    : M extends "assistant.service.register" ? AssistantServiceRegisterResult
      : M extends "assistant.service.logs" ? AssistantServiceLogsResult
        : AssistantServiceActionResult
> {
  switch (method) {
    case "assistant.service.list": return manager.list((params ?? {}) as AssistantServiceListParams) as never;
    case "assistant.service.register": return (await manager.register((params ?? {}) as AssistantServiceRegisterParams)) as never;
    case "assistant.service.restart": return (await manager.restart((params ?? {}) as AssistantServiceIdParams)) as never;
    case "assistant.service.logs": return manager.logs((params ?? {}) as AssistantServiceLogsParams) as never;
    case "assistant.service.stop": return (await manager.stop((params ?? {}) as AssistantServiceIdParams)) as never;
    default: throw new AssistantWorkspaceError("bad_request", `unsupported assistant service RPC: ${String(method)}`);
  }
}
