import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Agent, AgentListeningPort } from "@herdr-pocket/protocol";

const execFileAsync = promisify(execFile);

export interface PortTerminalRef {
  address: string;
  pid?: number;
  cwd?: string | null;
  tty?: string | null;
  createdMs?: number;
  created_ms?: number;
  foreground?: { pid?: number; cwd?: string | null } | null;
}

export interface RawListener {
  pid: number;
  processName: string;
  host: string;
  port: number;
  socketId?: string;
}

export interface ProcessInfo {
  ppid: number;
  name: string;
  pgid?: number;
  tty?: string;
  etimeSeconds?: number;
  commPath?: string;
  /** Allowlisted internal helper subcommand (e.g. `app-server`, `sandbox`), never raw args/secrets. */
  helperToken?: string;
}

export interface PortScannerDeps {
  /** Reuse host telemetry without opting into synthetic/mock provenance. */
  processTable?: () => Promise<Map<number, ProcessInfo>>;
  platform?: NodeJS.Platform;
  listListeners?: () => Promise<RawListener[]>;
  listProcessParents?: () => Promise<Map<number, ProcessInfo>>;
  listProcessCwds?: (pids: readonly number[]) => Promise<Map<number, string>>;
  listProcessEnvMarkers?: (pids: readonly number[]) => Promise<Map<number, Readonly<Record<string, string>>>>;
  realpath?: (dir: string) => string | Promise<string>;
  isProjectRoot?: (dir: string) => boolean;
  hasGitDir?: (dir: string) => boolean;
  probeHttp?: (host: string, port: number) => Promise<{ protocol: "http" | "tcp"; title?: string }>;
  killPid?: (pid: number) => void;
  selfPid?: number;
  excludedPorts?: ReadonlySet<number>;
  allAgents?: readonly Agent[];
  now?: () => number;
}

const MAX_HOPS = 16;
const PROBE_CACHE_TTL_MS = 25_000;
export const PROBE_CACHE_MAX_ENTRIES = 256;
const MAX_REDIRECT_HOPS = 3;
const CWD_START_TIME_GRACE_MS = 5_000;

export const LSOF_COOLDOWN_BASE_MS = 30_000;
export const LSOF_COOLDOWN_MAX_MS = 300_000;

export const NON_HTTP_PORTS: ReadonlySet<number> = new Set([
  5432, // PostgreSQL
  3306, // MySQL / MariaDB
  6379, // Redis
  27017, // MongoDB
  9092, // Kafka
  5672, // RabbitMQ / AMQP
  11211, // Memcached
  2379, // etcd
  50051, // gRPC default
]);

const PROJECT_ROOT_MARKERS = [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod"] as const;

const IGNORED_PROCS = new Set([
  // OS / system services (+ macOS 9-char lsof truncations)
  "rapportd",
  "controlcenter",
  "controlce",
  "airplayxpchelper",
  "airplayxp",
  "sharingd",
  "identityservicesd",
  "identitys",
  "sshd",
  "mdnsresponder",
  "mdnsrespo",
  "systemd-resolved",
  "ardagent",
  // Herdr / Pocket / Uniflo infrastructure
  "uniflo",
  "herdr",
  "herdr-app",
  "hc",
  "ego lite",
  "ego helper",
  "herdr pocket",
  "herdr-pocket",
  // Agent CLI harnesses & interactive shells (their internal IPC ports must never be shown or killed)
  "agy",
  "antigravity",
  "antigravi",
  "antigravity-cli",
  "omp",
  "claude",
  "claude-code",
  "codex",
  "gemini",
  "opencode",
  "pi",
  "aider",
  "goose",
  "dsh",
  "dsh-tui",
  "cursor-agent",
  "qoder",
  "qodercli",
  "droid",
  "mimocode",
  "zsh",
  "bash",
  "sh",
  "fish",
  "tmux",
  "screen",
  // Browser / container / ADB / desktop app / foreign terminal daemons
  "adb",
  "chrome-headless-shell",
  "google chrome",
  "chromium",
  "msedge",
  "orbstack",
  "orbstack helper",
  "com.docker.backend",
  "docker",
  "docker-proxy",
  "limactl",
  "qemu-system-aarch64",
  "qemu-system-x86_64",
  "feishu",
  "lark",
  "lark helper",
  "qq",
  "wechat",
  "wechatweb",
  "wechatdevtools",
  "figma_agent",
  "zed",
  "code",
  "cursor",
  "orca",
  "orca helper",
  "iterm2",
  "terminal",
  "ghostty",
  "kitty",
  "wezterm",
  "wezterm-gui",
  "alacritty",
  "warp",
  "rclone",
  "netdisk_service",
  "netdisk_s",
  "clash-verge",
  "mihomo",
  "ibuki",
  "ibukinas2",
]);

/** Known foreign GUI/IDE/terminal/browser/container app process names. */
const FOREIGN_APP_ANCESTORS = new Set([
  "cursor",
  "code",
  "code helper",
  "zed",
  "orca",
  "orca helper",
  "iterm2",
  "terminal",
  "ghostty",
  "kitty",
  "wezterm",
  "wezterm-gui",
  "alacritty",
  "warp",
  "google chrome",
  "chromium",
  "msedge",
  "orbstack",
  "orbstack helper",
  "docker",
  "com.docker.backend",
  "feishu",
  "lark",
  "lark helper",
  "wechat",
  "wechatdevtools",
  "electron",
]);

/** Interactive shells, multiplexers, login daemons, and foreign apps that disqualify orphan-daemon fallback. */
const NON_ORPHAN_ANCESTORS = new Set([
  ...FOREIGN_APP_ANCESTORS,
  "zsh",
  "bash",
  "sh",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "dash",
  "nu",
  "pwsh",
  "tmux",
  "screen",
  "sshd",
  "login",
  "su",
  "sudo",
  "script",
  "webstorm",
  "idea",
  "pycharm",
  "goland",
  "clion",
]);

const FOREIGN_APP_BUNDLE_RE =
  /\/(?:Orca|Cursor|Visual Studio Code|Code|Zed|iTerm|Terminal|Ghostty|Warp|Alacritty|WezTerm|kitty|Google Chrome|Chromium|Arc|Safari|Firefox|Feishu|Lark|WeChat|OrbStack|Docker)\.app\//i;

const HERDR_ENV_KEYS = [
  "HC_TERMINAL_ID",
  "HERDR_TERMINAL_ID",
  "HERDR_TERMINAL",
  "HC_TERMINAL",
  "HERDR_PANE",
] as const;

const FOREIGN_ENV_KEYS = new Set([
  "ITERM_SESSION_ID",
  "TERM_SESSION_ID",
  "VSCODE_PID",
  "VSCODE_IPC_HOOK",
  "VSCODE_IPC_HOOK_CLI",
  "KITTY_WINDOW_ID",
  "WEZTERM_PANE",
  "ALACRITTY_SOCKET",
  "GHOSTTY_RESOURCES_DIR",
]);

const ALLOWLISTED_ENV_KEY_RE =
  /^(?:HC_TERMINAL_ID|HERDR_TERMINAL_ID|HERDR_TERMINAL|HC_TERMINAL|HERDR_PANE|ITERM_SESSION_ID|TERM_SESSION_ID|VSCODE_PID|VSCODE_IPC_HOOK|VSCODE_IPC_HOOK_CLI|KITTY_WINDOW_ID|WEZTERM_PANE|ALACRITTY_SOCKET|GHOSTTY_RESOURCES_DIR|ORCA_[A-Z0-9_]+|__CFBundleIdentifier)$/;

const PS_ENV_MARKER_RE =
  /(?:^|\s)(HC_TERMINAL_ID|HERDR_TERMINAL_ID|HERDR_TERMINAL|HC_TERMINAL|HERDR_PANE|ITERM_SESSION_ID|TERM_SESSION_ID|VSCODE_PID|VSCODE_IPC_HOOK|VSCODE_IPC_HOOK_CLI|KITTY_WINDOW_ID|WEZTERM_PANE|ALACRITTY_SOCKET|GHOSTTY_RESOURCES_DIR|ORCA_[A-Z0-9_]+|__CFBundleIdentifier)=([^\s]+)/g;

const SCRATCH_PATH_RE =
  /^(?:\/(?:private\/)?tmp(?:\/.*)?|\/(?:private\/)?var\/(?:folders|tmp)(?:\/.*)?|.*\/tmp(?:\/.*)?)$/i;

// ---------------------------------------------------------------------------
// LSOF timeout exponential cooldown circuit breaker (30s -> 300s)
// ---------------------------------------------------------------------------

let lsofConsecutiveTimeouts = 0;
let lsofCooldownUntil = 0;

export function computeLsofCooldownMs(consecutiveTimeouts: number): number {
  if (!Number.isFinite(consecutiveTimeouts) || consecutiveTimeouts <= 0) return 0;
  return Math.min(LSOF_COOLDOWN_MAX_MS, LSOF_COOLDOWN_BASE_MS * 2 ** (consecutiveTimeouts - 1));
}

export function isLsofInCooldown(nowMs: number = Date.now()): boolean {
  return nowMs < lsofCooldownUntil;
}

export function recordLsofTimeout(nowMs: number = Date.now()): number {
  lsofConsecutiveTimeouts += 1;
  const delay = computeLsofCooldownMs(lsofConsecutiveTimeouts);
  lsofCooldownUntil = nowMs + delay;
  return delay;
}

export function recordLsofSuccess(): void {
  lsofConsecutiveTimeouts = 0;
  lsofCooldownUntil = 0;
}

export function resetPortScannerCooldownForTest(): void {
  lsofConsecutiveTimeouts = 0;
  lsofCooldownUntil = 0;
}

export function getLsofCooldownStateForTest(): { consecutiveTimeouts: number; cooldownUntil: number } {
  return { consecutiveTimeouts: lsofConsecutiveTimeouts, cooldownUntil: lsofCooldownUntil };
}

function isExecTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { killed?: boolean; signal?: string | null; code?: string | number };
  return e.killed === true || e.signal === "SIGTERM" || e.signal === "SIGKILL" || e.code === "ETIMEDOUT";
}

function resolveDarwinBinary(name: "lsof" | "netstat"): string {
  const full = `/usr/sbin/${name}`;
  try {
    if (existsSync(full)) return full;
  } catch {
    // fallback to PATH
  }
  return name;
}

// ---------------------------------------------------------------------------
// Path & process name helpers
// ---------------------------------------------------------------------------

function normalizeDir(dir: string | null | undefined): string {
  if (!dir) return "";
  const trimmed = dir.trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/[\\/]+$/, "");
}

function normalizeProcName(name: string | null | undefined): string {
  if (!name) return "";
  return decodeLsofEscapes(name)
    .trim()
    .replace(/^-+/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
}

function normalizeTty(tty: string | null | undefined): string | undefined {
  if (!tty) return undefined;
  const cleaned = tty.trim().replace(/^\/dev\//, "");
  if (!cleaned || cleaned === "?" || cleaned === "??" || cleaned === "-") return undefined;
  return cleaned;
}

function defaultGenericDirs(): ReadonlySet<string> {
  const home = normalizeDir(homedir());
  const osTmp = normalizeDir(tmpdir());
  const set = new Set<string>([
    "/",
    "/tmp",
    "/private/tmp",
    "/var",
    "/private/var",
    "/var/tmp",
    "/private/var/tmp",
    "/var/folders",
    "/private/var/folders",
  ]);
  if (osTmp) set.add(osTmp);
  if (home) {
    set.add(home);
    set.add(join(home, "tmp"));
    set.add(join(home, "Desktop"));
    set.add(join(home, "Downloads"));
    set.add(join(home, "Documents"));
  }
  return set;
}

function defaultHasGitDir(dir: string): boolean {
  try {
    return existsSync(join(dir, ".git"));
  } catch {
    return false;
  }
}

function defaultIsProjectRoot(dir: string): boolean {
  for (const marker of PROJECT_ROOT_MARKERS) {
    try {
      if (existsSync(join(dir, marker))) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

/**
 * Resolves symlinks (e.g. `/tmp` -> `/private/tmp` on macOS) with graceful `ENOENT` fallback:
 * when the leaf path doesn't exist, resolves the longest existing ancestor prefix (up to 16 hops)
 * so lexical/kernel paths stay comparable without throwing.
 */
export function defaultRealpath(dir: string): string {
  const norm = normalizeDir(dir);
  if (!norm || norm === "/" || /^[a-zA-Z]:[\\/]?$/.test(norm)) return norm;
  try {
    return normalizeDir(realpathSync(norm));
  } catch {
    const tail: string[] = [];
    let cur = norm;
    for (let i = 0; i < MAX_HOPS; i += 1) {
      const parent = dirname(cur);
      if (!parent || parent === cur || parent === "/" || /^[a-zA-Z]:[\\/]?$/.test(parent)) break;
      const seg = cur.slice(parent === "/" ? 1 : parent.length + 1);
      if (seg) tail.unshift(seg);
      cur = parent;
      try {
        const resolvedParent = normalizeDir(realpathSync(cur));
        return normalizeDir(join(resolvedParent, ...tail));
      } catch {
        // continue walking up
      }
    }
    return norm;
  }
}

/**
 * Scratch/temp paths (`/tmp/*`, `/private/tmp/*`, `/var/folders/*`, `/var/tmp/*`, `*\/tmp`, `*\/tmp/*`)
 * WITHOUT a `.git` marker are treated as non-project scratch directories and never qualify for CWD fallback.
 */
export function isScratchTempDir(dir: string, hasGitDir: (d: string) => boolean): boolean {
  const norm = normalizeDir(dir).replace(/\\/g, "/");
  if (!norm) return true;
  if (!SCRATCH_PATH_RE.test(norm)) return false;
  return !hasGitDir(dir);
}

function parentDirPath(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return "/";
  if (idx === 2 && p[1] === ":") return p.slice(0, 3);
  return p.slice(0, idx);
}

function hasGitBoundaryBetween(childDir: string, parentDir: string, hasGitDir: (dir: string) => boolean): boolean {
  let cur = childDir;
  while (cur && cur.length > parentDir.length) {
    if (hasGitDir(cur)) return true;
    const up = parentDirPath(cur);
    if (!up || up === cur) break;
    cur = up;
  }
  return false;
}

function decodeLsofEscapes(raw: string): string {
  return raw.replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function normalizeBindHost(rawHost: string): string {
  const host = rawHost.replace(/^\[|\]$/g, "");
  if (host === "*" || host === "0.0.0.0" || host === "::" || host === "::1") return "127.0.0.1";
  return host;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "0.0.0.0" || h === "::" || h === "*") {
    return true;
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

// ---------------------------------------------------------------------------
// Bounded LRU Probe Cache (max 256 entries, keyed by pid:socketId:host:port)
// ---------------------------------------------------------------------------

interface ProbeCacheEntry {
  at: number;
  pid: number;
  host: string;
  port: number;
  protocol: "http" | "tcp";
  title?: string;
}

const probeCache = new Map<string, ProbeCacheEntry>();

function probeCacheKey(listener: RawListener): string {
  return `${listener.pid}:${listener.socketId ?? ""}:${listener.host}:${listener.port}`;
}

function setProbeCacheEntry(key: string, entry: ProbeCacheEntry): void {
  if (probeCache.has(key)) probeCache.delete(key);
  probeCache.set(key, entry);
  while (probeCache.size > PROBE_CACHE_MAX_ENTRIES) {
    const oldest = probeCache.keys().next().value;
    if (oldest === undefined) break;
    probeCache.delete(oldest);
  }
}

function pruneProbeCache(livePids: ReadonlySet<number>, nowMs: number): void {
  for (const [k, entry] of probeCache.entries()) {
    if (!livePids.has(entry.pid) || nowMs - entry.at > PROBE_CACHE_TTL_MS) {
      probeCache.delete(k);
    }
  }
}

function deleteProbeCacheForListener(pid: number, host: string, port: number): void {
  for (const [k, entry] of probeCache.entries()) {
    if (entry.pid === pid && entry.host === host && entry.port === port) {
      probeCache.delete(k);
    }
  }
}

export function clearPortProbeCacheForTest(): void {
  probeCache.clear();
}

export function getPortProbeCacheSizeForTest(): number {
  return probeCache.size;
}

// ---------------------------------------------------------------------------
// OS Listeners / Process / CWD / Env Parsers
// ---------------------------------------------------------------------------

/** Parses `lsof -nP -iTCP -sTCP:LISTEN -F pcn` or `-F pcnd` machine-readable output. */
export function parseLsofListeners(stdout: string): RawListener[] {
  const out: RawListener[] = [];
  const seen = new Set<string>();
  let pid = 0;
  let cmd = "";
  let socketId: string | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const val = rawLine.slice(1).trim();
    if (tag === "p") {
      pid = Number.parseInt(val, 10) || 0;
      cmd = "";
      socketId = undefined;
    } else if (tag === "c") {
      cmd = decodeLsofEscapes(val);
    } else if (tag === "f") {
      socketId = undefined;
    } else if (tag === "d") {
      socketId = val || undefined;
    } else if (tag === "n" && pid > 0) {
      const m = /^(.+):(\d+)$/.exec(val);
      if (!m) continue;
      const port = Number.parseInt(m[2]!, 10);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) continue;
      const host = normalizeBindHost(m[1]!);
      const key = `${pid}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        pid,
        processName: cmd || "proc",
        host,
        port,
        ...(socketId ? { socketId } : {}),
      });
    }
  }
  return out;
}

/**
 * Validates partial `stdout` emitted when macOS `lsof` exits with code 1 (e.g. a process vanished
 * mid-scan) so valid listeners are preserved instead of discarding the entire scan.
 */
export function validateAndParseLsofListenersExit1(stdout: string): RawListener[] | null {
  if (!stdout || !stdout.trim()) return null;
  let sawPidLine = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    if (!tag || !/^[pcfdntPT]$/.test(tag)) return null;
    if (tag === "p") {
      if (!/^p\d+$/.test(rawLine.trim())) return null;
      sawPidLine = true;
    }
  }
  if (!sawPidLine) return null;
  const parsed = parseLsofListeners(stdout);
  return parsed.length > 0 ? parsed : null;
}

/**
 * Parses macOS `netstat -alnv -p tcp` (with PID & socket gencnt) and `netstat -aln -p tcp`
 * (`LISTEN` lines) as a non-blocking fallback when `lsof` fails or is in timeout cooldown.
 */
export function parseDarwinNetstatListeners(
  stdout: string,
  procs?: ReadonlyMap<number, ProcessInfo>,
): RawListener[] {
  const out: RawListener[] = [];
  const seen = new Set<string>();
  let pidCol = 10;
  let gencntCol = 14;
  let hasVerboseCols = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^Proto\s+Recv-Q/i.test(trimmed)) {
      const headerCols = trimmed.split(/\s+/).map((c) => c.toLowerCase());
      // Header splits "Local Address" & "Foreign Address" into 2 tokens each (offset -2 vs data rows).
      const pidIdx = headerCols.indexOf("pid");
      if (pidIdx >= 2) {
        hasVerboseCols = true;
        pidCol = pidIdx - 2;
        const genIdx = headerCols.indexOf("gencnt");
        if (genIdx >= 2) gencntCol = genIdx - 2;
      }
      continue;
    }
    if (!/^tcp[46]?\s+/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 6 || cols[5] !== "LISTEN") continue;
    const local = cols[3]!;
    const lastDot = local.lastIndexOf(".");
    if (lastDot <= 0) continue;
    const rawHost = local.slice(0, lastDot);
    const port = Number.parseInt(local.slice(lastDot + 1), 10);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) continue;
    const host = normalizeBindHost(rawHost);

    let pid = 0;
    let socketId: string | undefined;
    if (cols.length >= 11 && (hasVerboseCols || /^\d+$/.test(cols[pidCol] || ""))) {
      const parsedPid = Number.parseInt(cols[pidCol]!, 10);
      if (Number.isFinite(parsedPid) && parsedPid > 0) pid = parsedPid;
      const maybeGen = cols[gencntCol];
      if (maybeGen && /^[0-9a-fA-F]{6,}$/.test(maybeGen)) socketId = maybeGen;
    }

    const dedupKey = pid > 0 ? `${pid}:${port}` : `0:${host}:${port}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const processName = (pid > 0 ? procs?.get(pid)?.name : undefined) || "proc";
    out.push({
      pid,
      processName,
      host,
      port,
      ...(socketId ? { socketId } : {}),
    });
  }
  return out;
}

/** Decodes Linux `/proc/net/tcp` (IPv4) or `/proc/net/tcp6` (IPv6) hex address into a normalized host string. */
function decodeProcNetHexIp(hex: string, ipv6: boolean): string {
  if (!ipv6 && /^[0-9a-fA-F]{8}$/.test(hex)) {
    const b0 = Number.parseInt(hex.slice(6, 8), 16);
    const b1 = Number.parseInt(hex.slice(4, 6), 16);
    const b2 = Number.parseInt(hex.slice(2, 4), 16);
    const b3 = Number.parseInt(hex.slice(0, 2), 16);
    const ip = `${b0}.${b1}.${b2}.${b3}`;
    return normalizeBindHost(ip);
  }
  if (ipv6 && /^[0-9a-fA-F]{32}$/.test(hex)) {
    const bytes: number[] = [];
    for (let w = 0; w < 4; w += 1) {
      const word = hex.slice(w * 8, (w + 1) * 8);
      bytes.push(
        Number.parseInt(word.slice(6, 8), 16),
        Number.parseInt(word.slice(4, 6), 16),
        Number.parseInt(word.slice(2, 4), 16),
        Number.parseInt(word.slice(0, 2), 16),
      );
    }
    // Check :: (all zero) or ::1 (loopback)
    const allZeroPrefix = bytes.slice(0, 15).every((b) => b === 0);
    if (allZeroPrefix && (bytes[15] === 0 || bytes[15] === 1)) {
      return "127.0.0.1";
    }
    // Check IPv4-mapped IPv6 ::ffff:a.b.c.d
    const isV4Mapped =
      bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
    if (isV4Mapped) {
      return normalizeBindHost(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
    }
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) {
      groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
    }
    return groups.join(":");
  }
  return "127.0.0.1";
}

/** Parses Linux `/proc/net/tcp` or `/proc/net/tcp6` entries in `LISTEN` (`st === "0A"`) state. */
export function parseProcNetTcp(
  content: string,
  ipv6 = false,
): Array<{ host: string; port: number; inode: string }> {
  const out: Array<{ host: string; port: number; inode: string }> = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^sl\s+/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 10) continue;
    const state = cols[3]!;
    if (state.toUpperCase() !== "0A") continue;
    const local = cols[1]!;
    const colon = local.indexOf(":");
    if (colon <= 0) continue;
    const hexIp = local.slice(0, colon);
    const hexPort = local.slice(colon + 1);
    const port = Number.parseInt(hexPort, 16);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) continue;
    const inode = cols[9]!;
    if (!/^\d+$/.test(inode) || inode === "0") continue;
    out.push({ host: decodeProcNetHexIp(hexIp, ipv6), port, inode });
  }
  return out;
}

/** Zero-subprocess Linux `/proc/net/tcp{,6}` + `/proc/<pid>/{fd,comm}` listener scanner. */
export async function listLinuxProcListeners(procRoot = "/proc"): Promise<RawListener[] | null> {
  let tcp4 = "";
  let tcp6 = "";
  let readableAny = false;
  try {
    tcp4 = await readFile(join(procRoot, "net", "tcp"), "utf8");
    readableAny = true;
  } catch {
    // ignore
  }
  try {
    tcp6 = await readFile(join(procRoot, "net", "tcp6"), "utf8");
    readableAny = true;
  } catch {
    // ignore
  }
  if (!readableAny) return null;

  const endpointsByInode = new Map<string, Array<{ host: string; port: number }>>();
  for (const item of [...parseProcNetTcp(tcp4, false), ...parseProcNetTcp(tcp6, true)]) {
    const arr = endpointsByInode.get(item.inode) ?? [];
    arr.push({ host: item.host, port: item.port });
    endpointsByInode.set(item.inode, arr);
  }
  if (endpointsByInode.size === 0) return [];

  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    return null;
  }

  const out: RawListener[] = [];
  const seen = new Set<string>();
  const pids = entries.filter((e) => /^\d+$/.test(e));

  for (const pidStr of pids) {
    const pid = Number.parseInt(pidStr, 10);
    if (!Number.isFinite(pid) || pid <= 1) continue;
    let fds: string[];
    try {
      fds = await readdir(join(procRoot, pidStr, "fd"));
    } catch {
      continue;
    }
    const matchedInodes: string[] = [];
    for (const fd of fds) {
      let linkTarget = "";
      try {
        linkTarget = await readlink(join(procRoot, pidStr, "fd", fd));
      } catch {
        continue;
      }
      const m = /^socket:\[(\d+)\]$/.exec(linkTarget);
      if (m && endpointsByInode.has(m[1]!)) {
        matchedInodes.push(m[1]!);
      }
    }
    if (matchedInodes.length === 0) continue;

    let processName = "proc";
    try {
      const comm = (await readFile(join(procRoot, pidStr, "comm"), "utf8")).trim();
      if (comm) processName = comm;
    } catch {
      // ignore
    }

    for (const inode of matchedInodes) {
      for (const ep of endpointsByInode.get(inode) ?? []) {
        const key = `${pid}:${ep.port}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          pid,
          processName,
          host: ep.host,
          port: ep.port,
          socketId: inode,
        });
      }
    }
  }
  return out;
}

/** Zero-subprocess Linux `/proc/<pid>/cwd` reader. */
export async function listLinuxProcCwds(pids: readonly number[], procRoot = "/proc"): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  await Promise.all(
    pids.map(async (pid) => {
      if (!Number.isFinite(pid) || pid <= 1) return;
      try {
        let target = await readlink(join(procRoot, String(pid), "cwd"));
        if (process.platform === "win32") {
          target = target.replace(/^[a-zA-Z]:(?=[\\/])/, "").replace(/\\/g, "/");
        }
        const norm = normalizeDir(target.replace(/\s*\(deleted\)$/, ""));
        if (norm) out.set(pid, norm);
      } catch {
        // ignore EACCES / ENOENT
      }
    }),
  );
  return out;
}

/** Extracts ONLY allowlisted terminal/IDE provenance markers from Linux `/proc/<pid>/environ` (never retains secrets). */
export function parseProcEnviron(raw: string | Buffer): Record<string, string> {
  const str = typeof raw === "string" ? raw : raw.toString("utf8");
  const out: Record<string, string> = {};
  for (const part of str.split("\0")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (!ALLOWLISTED_ENV_KEY_RE.test(key)) continue;
    const val = part.slice(eq + 1).trim();
    if (val) out[key] = val;
  }
  return out;
}

/** Zero-subprocess Linux `/proc/<pid>/environ` allowlisted marker reader. */
export async function listLinuxProcEnvMarkers(
  pids: readonly number[],
  procRoot = "/proc",
): Promise<Map<number, Record<string, string>>> {
  const out = new Map<number, Record<string, string>>();
  await Promise.all(
    pids.map(async (pid) => {
      if (!Number.isFinite(pid) || pid <= 1) return;
      try {
        const buf = await readFile(join(procRoot, String(pid), "environ"));
        const markers = parseProcEnviron(buf);
        if (Object.keys(markers).length > 0) out.set(pid, markers);
      } catch {
        // ignore EACCES / ENOENT
      }
    }),
  );
  return out;
}

/** Parses Linux `ss -lntpH` output as fallback when `/proc` & `lsof` are unavailable. */
export function parseSsListeners(stdout: string): RawListener[] {
  const out: RawListener[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/);
    const local = cols[3];
    if (!local) continue;
    const m = /^(.+):(\d+)$/.exec(local);
    if (!m) continue;
    const port = Number.parseInt(m[2]!, 10);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) continue;
    const usersPart = cols.slice(5).join(" ");
    const pidMatch = /"([^"]+)",pid=(\d+)/.exec(usersPart);
    if (!pidMatch) continue;
    const processName = pidMatch[1] || "proc";
    const pid = Number.parseInt(pidMatch[2]!, 10);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const host = normalizeBindHost(m[1]!);
    const key = `${pid}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pid, processName, host, port });
  }
  return out;
}

/** Parses Windows `netstat -ano -p tcp` output (`LISTENING` lines). */
export function parseWinNetstatListeners(
  stdout: string,
  procs?: Map<number, { ppid: number; name: string }>,
): RawListener[] {
  const out: RawListener[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^TCP\s+/i.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5 || !/^LISTENING$/i.test(cols[3]!)) continue;
    const m = /^(.+):(\d+)$/.exec(cols[1]!);
    if (!m) continue;
    const port = Number.parseInt(m[2]!, 10);
    const pid = Number.parseInt(cols[4]!, 10);
    if (!Number.isFinite(port) || port <= 0 || !Number.isFinite(pid) || pid <= 0) continue;
    const host = normalizeBindHost(m[1]!);
    const key = `${pid}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pid, processName: procs?.get(pid)?.name || "proc", host, port });
  }
  return out;
}

/** Parses POSIX `ps` elapsed time `[[dd-]hh:]mm:ss` into seconds. */
export function parsePsEtimeSeconds(etime: string): number | undefined {
  const s = etime.trim();
  let m = /^(\d+)-(\d+):(\d+):(\d+)$/.exec(s);
  if (m) return Number.parseInt(m[1]!, 10) * 86_400 + Number.parseInt(m[2]!, 10) * 3_600 + Number.parseInt(m[3]!, 10) * 60 + Number.parseInt(m[4]!, 10);
  m = /^(\d+):(\d+):(\d+)$/.exec(s);
  if (m) return Number.parseInt(m[1]!, 10) * 3_600 + Number.parseInt(m[2]!, 10) * 60 + Number.parseInt(m[3]!, 10);
  m = /^(\d+):(\d+)$/.exec(s);
  return m ? Number.parseInt(m[1]!, 10) * 60 + Number.parseInt(m[2]!, 10) : undefined;
}

/** Parses `ps -axo pid=,ppid=,pgid=,tty=,etime=,comm=` output (and gracefully handles 3-column `pid ppid comm`). */
export function parsePsProcesses(stdout: string): Map<number, ProcessInfo> {
  const map = new Map<number, ProcessInfo>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const full = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (full) {
      const pid = Number.parseInt(full[1]!, 10), ppid = Number.parseInt(full[2]!, 10), pgid = Number.parseInt(full[3]!, 10);
      const tty = full[4]!, etimeSeconds = parsePsEtimeSeconds(full[5]!), commPath = full[6]!;
      const name = commPath.split("/").pop() || commPath;
      if (pid > 0) map.set(pid, { ppid, name, ...(Number.isFinite(pgid) && pgid > 0 ? { pgid } : {}), tty, ...(etimeSeconds !== undefined ? { etimeSeconds } : {}), commPath });
      continue;
    }
    const basic = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (basic) {
      const pid = Number.parseInt(basic[1]!, 10), ppid = Number.parseInt(basic[2]!, 10), commPath = basic[3]!;
      const name = commPath.split("/").pop() || commPath;
      if (pid > 0) map.set(pid, { ppid, name, commPath });
    }
  }
  return map;
}

/**
 * Extracts ONLY allowlisted terminal/IDE provenance markers from `ps eww -p <pids> -o pid=,command=`.
 * Never stores, logs, or returns arbitrary environment variables or credentials.
 */
export function parsePsEnvMarkers(
  stdout: string,
  allowedPids?: ReadonlySet<number>,
): Map<number, Record<string, string>> {
  const out = new Map<number, Record<string, string>>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number.parseInt(m[1]!, 10);
    if (!Number.isFinite(pid) || pid <= 1) continue;
    if (allowedPids && !allowedPids.has(pid)) continue;
    const rest = m[2]!;
    const markers: Record<string, string> = {};
    PS_ENV_MARKER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PS_ENV_MARKER_RE.exec(rest)) !== null) {
      const key = match[1]!;
      const val = match[2]!.trim();
      if (val) markers[key] = val;
    }
    if (Object.keys(markers).length > 0) out.set(pid, markers);
  }
  return out;
}

// Timeout and buffer caps sized for busy multi-agent hosts where `ps -axo` scans >1000 processes.
const PS_PROCESS_TABLE_TIMEOUT_MS = 5_000, PS_PROCESS_TABLE_MAX_BUFFER = 8 * 1024 * 1024, PS_PID_CHAIN_TIMEOUT_MS = 2_000, PS_PID_CHAIN_MAX_HOPS = 16;
const CODEX_HELPER_ARGS_RE = /(?:^|[\\/])codex(?:\.exe)?\s+(app-server|sandbox|exec-server|mcp|--codex-run-as-[\w-]+)(?=\s|$)/i;
type ExecPsFn = (file: string, args: readonly string[], opts: { timeout: number; maxBuffer: number; windowsHide?: boolean }) => Promise<{ stdout: string }>;

/** Extracts ONLY an allowlisted internal Codex helper token from a `ps -o args=` line (never raw prompts/secrets). */
export function extractInternalHelperToken(argsLine: string): string | undefined {
  return CODEX_HELPER_ARGS_RE.exec(argsLine)?.[1]?.toLowerCase();
}

async function traceLiveProcessChain(startPid: number, execFn: ExecPsFn): Promise<Map<number, ProcessInfo>> {
  const out = new Map<number, ProcessInfo>();
  let pid = startPid;
  for (let hop = 0; hop < PS_PID_CHAIN_MAX_HOPS && Number.isFinite(pid) && pid > 1 && !out.has(pid); hop++) {
    try {
      const { stdout } = await execFn("ps", ["-o", "pid=,ppid=,pgid=,tty=,etime=,comm=", "-p", String(pid)], { timeout: PS_PID_CHAIN_TIMEOUT_MS, maxBuffer: 64 * 1024 });
      const row = parsePsProcesses(stdout).get(pid);
      if (!row) break;
      out.set(pid, row);
      pid = row.ppid;
    } catch { break; }
  }
  return out;
}

async function annotateCodexHelpersInChain(map: Map<number, ProcessInfo>, targetPid: number, execFn: ExecPsFn): Promise<void> {
  const codexPids: number[] = [];
  const seen = new Set<number>();
  for (let pid = targetPid; pid > 1 && !seen.has(pid) && seen.size < PS_PID_CHAIN_MAX_HOPS;) {
    seen.add(pid);
    const row = map.get(pid);
    if (!row) break;
    if (row.name.toLowerCase() === "codex" && !row.helperToken) codexPids.push(pid);
    pid = row.ppid;
  }
  if (!codexPids.length) return;
  try {
    const { stdout } = await execFn("ps", ["-o", "pid=,args=", "-p", codexPids.join(",")], { timeout: PS_PID_CHAIN_TIMEOUT_MS, maxBuffer: 256 * 1024 });
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const pid = Number.parseInt(m[1]!, 10), token = extractInternalHelperToken(m[2]!);
      if (token && map.has(pid)) map.get(pid)!.helperToken = token;
    }
  } catch { /* commPath fallback remains available */ }
}

export async function defaultListProcessParents(
  plat: NodeJS.Platform = process.platform,
  opts?: { targetPid?: number; execFile?: ExecPsFn },
): Promise<Map<number, ProcessInfo>> {
  const execFn: ExecPsFn = opts?.execFile ?? execFileAsync;
  const map = new Map<number, ProcessInfo>();
  if (plat === "win32") {
    const cmd = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { stdout } = await execFn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { timeout: 8000, maxBuffer: PS_PROCESS_TABLE_MAX_BUFFER, windowsHide: true });
        for (const line of stdout.split(/\r?\n/)) {
          const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          if (!m) continue;
          const pid = Number.parseInt(m[1]!, 10), ppid = Number.parseInt(m[2]!, 10);
          if (pid > 0) map.set(pid, { ppid, name: m[3]!.replace(/\.exe$/i, "") });
        }
        if (map.size > 0) return map;
      } catch { /* retry once on transient PowerShell stall */ }
    }
    return map;
  }
  const psOpts = { timeout: PS_PROCESS_TABLE_TIMEOUT_MS, maxBuffer: PS_PROCESS_TABLE_MAX_BUFFER };
  let resolved: Map<number, ProcessInfo> | null = null;
  try {
    const parsed = parsePsProcesses((await execFn("ps", ["-axo", "pid=,ppid=,pgid=,tty=,etime=,comm="], psOpts)).stdout);
    if (parsed.size > 0 && (!opts?.targetPid || parsed.has(opts.targetPid))) resolved = parsed;
    else if (opts?.targetPid && opts.targetPid > 1) {
      for (const [k, v] of await traceLiveProcessChain(opts.targetPid, execFn)) parsed.set(k, v);
      if (parsed.size > 0) resolved = parsed;
    }
  } catch {
    if (opts?.targetPid && opts.targetPid > 1) {
      const chain = await traceLiveProcessChain(opts.targetPid, execFn);
      if (chain.size > 0) resolved = chain;
    }
  }
  if (!resolved) {
    try { resolved = parsePsProcesses((await execFn("ps", ["-axo", "pid=,ppid=,pgid=,tty=,etime=,comm="], psOpts)).stdout); } catch { resolved = map; }
  }
  if (opts?.targetPid && opts.targetPid > 1 && resolved.has(opts.targetPid)) await annotateCodexHelpersInChain(resolved, opts.targetPid, execFn);
  return resolved;
}

export async function defaultListProcessEnvMarkers(pids: readonly number[], plat: NodeJS.Platform = process.platform): Promise<Map<number, Record<string, string>>> {
  const uniq = [...new Set(pids.filter((p) => Number.isFinite(p) && p > 1))];
  if (uniq.length === 0 || plat === "win32") return new Map();
  if (plat === "linux") return listLinuxProcEnvMarkers(uniq);
  const allowed = new Set(uniq), out = new Map<number, Record<string, string>>();
  for (let i = 0; i < uniq.length; i += 64) {
    const chunk = uniq.slice(i, i + 64);
    try {
      const { stdout } = await execFileAsync("ps", ["eww", "-p", chunk.join(","), "-o", "pid=,command="], { timeout: 2500, maxBuffer: 4 * 1024 * 1024 });
      for (const [pid, markers] of parsePsEnvMarkers(stdout, allowed)) out.set(pid, markers);
    } catch (err) {
      const stdout = (err as { stdout?: unknown })?.stdout;
      if (typeof stdout === "string" && stdout.trim()) {
        for (const [pid, markers] of parsePsEnvMarkers(stdout, allowed)) out.set(pid, markers);
      }
    }
  }
  return out;
}

async function runDarwinNetstatFallback(procs?: ReadonlyMap<number, ProcessInfo>): Promise<RawListener[]> {
  const bin = resolveDarwinBinary("netstat"), opts = { timeout: 3000, maxBuffer: 4 * 1024 * 1024 };
  for (const flags of [["-alnv", "-p", "tcp"], ["-aln", "-p", "tcp"]]) {
    try { return parseDarwinNetstatListeners((await execFileAsync(bin, flags, opts)).stdout, procs); } catch { /* fallback */ }
  }
  return [];
}

export async function defaultListListeners(
  plat: NodeJS.Platform = process.platform,
  procs?: Map<number, ProcessInfo>,
): Promise<RawListener[]> {
  if (plat === "win32") {
    try {
      const { stdout } = await execFileAsync("netstat", ["-ano", "-p", "tcp"], {
        timeout: 2500,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      return parseWinNetstatListeners(stdout, procs);
    } catch {
      return [];
    }
  }

  if (plat === "linux") {
    const fromProc = await listLinuxProcListeners();
    if (fromProc !== null) return fromProc;
    try {
      const { stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcnd"], {
        timeout: 3000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseLsofListeners(stdout);
    } catch {
      try {
        const { stdout } = await execFileAsync("ss", ["-lntpH"], {
          timeout: 2000,
          maxBuffer: 2 * 1024 * 1024,
        });
        return parseSsListeners(stdout);
      } catch {
        return [];
      }
    }
  }

  // macOS (darwin) and other POSIX
  if (plat === "darwin" && isLsofInCooldown()) {
    return runDarwinNetstatFallback(procs);
  }

  const lsofBin = plat === "darwin" ? resolveDarwinBinary("lsof") : "lsof";
  const lsofArgs =
    plat === "darwin"
      ? ["-O", "-b", "-w", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcnd"]
      : ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcnd"];

  try {
    const { stdout } = await execFileAsync(lsofBin, lsofArgs, {
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
    });
    recordLsofSuccess();
    return parseLsofListeners(stdout);
  } catch (err) {
    if (isExecTimeoutError(err)) {
      recordLsofTimeout();
      return plat === "darwin" ? runDarwinNetstatFallback(procs) : [];
    }
    const stdout = (err as { stdout?: unknown })?.stdout;
    if (typeof stdout === "string" && stdout.trim()) {
      const partial = validateAndParseLsofListenersExit1(stdout);
      if (partial) {
        recordLsofSuccess();
        return partial;
      }
    }
    return plat === "darwin" ? runDarwinNetstatFallback(procs) : [];
  }
}

/** Parses `lsof -a -p <pids> -d cwd -Fn` machine-readable output into pid -> cwd map. */
export function parseLsofCwds(stdout: string): Map<number, string> {
  const out = new Map<number, string>();
  let pid = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const val = rawLine.slice(1).trim();
    if (tag === "p") {
      pid = Number.parseInt(val, 10) || 0;
    } else if (tag === "n" && pid > 0 && val) {
      out.set(pid, normalizeDir(decodeLsofEscapes(val)));
    }
  }
  return out;
}

/**
 * Validates macOS `lsof -O -b -w -a -p <pids> -d cwd -Fn` partial `stdout` when exit code is 1
 * (some queried PIDs exited mid-flight). Rejects malformed output or unexpected PIDs.
 */
export function validateLsofCwdsExit1(
  stdout: string,
  requestedPids: ReadonlySet<number>,
): Map<number, string> | null {
  if (!stdout || !stdout.trim()) return null;
  const out = new Map<number, string>();
  let pid = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const val = rawLine.slice(1).trim();
    if (tag === "p") {
      if (!/^\d+$/.test(val)) return null;
      pid = Number.parseInt(val, 10);
      if (!requestedPids.has(pid)) return null;
    } else if (tag === "f") {
      if (val !== "cwd") return null;
    } else if (tag === "n") {
      if (pid <= 0 || !val.startsWith("/")) return null;
      out.set(pid, normalizeDir(decodeLsofEscapes(val)));
    } else {
      return null;
    }
  }
  return out.size > 0 ? out : null;
}

export async function defaultListProcessCwds(
  pids: readonly number[],
  plat: NodeJS.Platform = process.platform,
): Promise<Map<number, string>> {
  const uniq = [...new Set(pids.filter((p) => Number.isFinite(p) && p > 1))];
  if (uniq.length === 0 || plat === "win32") return new Map();

  if (plat === "linux") {
    const fromProc = await listLinuxProcCwds(uniq);
    if (fromProc.size > 0) return fromProc;
  }

  if (plat === "darwin" && isLsofInCooldown()) {
    return new Map();
  }

  const lsofBin = plat === "darwin" ? resolveDarwinBinary("lsof") : "lsof";
  const out = new Map<number, string>();
  const CHUNK_SIZE = 64;
  for (let i = 0; i < uniq.length; i += CHUNK_SIZE) {
    const chunk = uniq.slice(i, i + CHUNK_SIZE);
    const chunkSet = new Set(chunk);
    const args =
      plat === "darwin"
        ? ["-O", "-b", "-w", "-a", "-p", chunk.join(","), "-d", "cwd", "-Fn"]
        : ["-a", "-p", chunk.join(","), "-d", "cwd", "-Fn"];
    try {
      const { stdout } = await execFileAsync(lsofBin, args, {
        timeout: 3000,
        maxBuffer: 2 * 1024 * 1024,
      });
      for (const [pid, dir] of parseLsofCwds(stdout)) {
        if (chunkSet.has(pid)) out.set(pid, dir);
      }
    } catch (err) {
      if (isExecTimeoutError(err)) {
        recordLsofTimeout();
        break;
      }
      const stdout = (err as { stdout?: unknown })?.stdout;
      if (typeof stdout === "string" && stdout.trim()) {
        const partial = validateLsofCwdsExit1(stdout, chunkSet);
        if (partial) {
          for (const [pid, dir] of partial) out.set(pid, dir);
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Safe Loopback HTTP Probing (no DB/RPC probes, same-origin redirects only)
// ---------------------------------------------------------------------------

export function extractHtmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(html);
  if (!m?.[1]) return undefined;
  const cleaned = m[1]
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || undefined;
}

export async function defaultProbeHttp(
  host: string,
  port: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ protocol: "http" | "tcp"; title?: string }> {
  if (NON_HTTP_PORTS.has(port) || !isLoopbackHost(host)) {
    return { protocol: "tcp" };
  }
  const probeHost = host === "0.0.0.0" || host === "::" || host === "*" ? "127.0.0.1" : host;
  let currentUrl: URL;
  try {
    currentUrl = new URL(`http://${probeHost.includes(":") ? `[${probeHost}]` : probeHost}:${port}/`);
  } catch {
    return { protocol: "tcp" };
  }
  const initialOrigin = currentUrl.origin;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 550);
  timer.unref?.();
  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const res = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: ctrl.signal,
        headers: {
          accept: "text/html,application/json;q=0.8,*/*;q=0.5",
          connection: "close",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        res.body?.cancel().catch(() => {});
        const loc = res.headers.get("location");
        if (!loc || hop === MAX_REDIRECT_HOPS) {
          return { protocol: "http" };
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(loc, currentUrl);
        } catch {
          return { protocol: "http" };
        }
        // Strict same-origin redirect check: never follow redirects to external hosts or other ports.
        if (nextUrl.origin !== initialOrigin) {
          return { protocol: "http" };
        }
        currentUrl = nextUrl;
        continue;
      }

      const ct = (res.headers.get("content-type") || "").toLowerCase();
      let title: string | undefined;
      if (ct.includes("html") || ct.includes("xml") || !ct) {
        const reader = res.body?.getReader();
        if (reader) {
          let text = "";
          let readBytes = 0;
          const dec = new TextDecoder();
          while (readBytes < 16_384) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            readBytes += value.byteLength;
            text += dec.decode(value, { stream: true });
            if (/<\/title>/i.test(text)) break;
          }
          reader.cancel().catch(() => {});
          title = extractHtmlTitle(text);
        }
      } else {
        res.body?.cancel().catch(() => {});
        if (ct.includes("json")) {
          title = "JSON API";
        }
      }
      return { protocol: "http", ...(title ? { title } : {}) };
    }
    return { protocol: "http" };
  } catch {
    return { protocol: "tcp" };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 4-Tier Attribution & Hard-Veto Guards
// ---------------------------------------------------------------------------

function matchesIgnoredName(rawName: string | undefined): boolean {
  const nameLower = normalizeProcName(rawName);
  if (!nameLower) return false;
  if (IGNORED_PROCS.has(nameLower)) return true;
  for (const ignored of IGNORED_PROCS) {
    if (nameLower.startsWith(`${ignored} `)) return true;
  }
  return false;
}

function isExcludedListener(
  l: RawListener,
  selfPid: number,
  excludedPorts?: ReadonlySet<number>,
  proc?: ProcessInfo,
): boolean {
  if (!Number.isFinite(l.pid) || l.pid <= 1 || l.pid === selfPid) return true;
  if (excludedPorts?.has(l.port)) return true;
  if (matchesIgnoredName(l.processName)) return true;
  if (proc?.name && matchesIgnoredName(proc.name)) return true;
  if (proc?.commPath && FOREIGN_APP_BUNDLE_RE.test(proc.commPath)) return true;
  return false;
}

function isForeignAppProcess(proc: ProcessInfo): boolean {
  const nameLower = normalizeProcName(proc.name);
  if (FOREIGN_APP_ANCESTORS.has(nameLower)) return true;
  for (const app of FOREIGN_APP_ANCESTORS) {
    if (nameLower.startsWith(`${app} `)) return true;
  }
  if (proc.commPath && FOREIGN_APP_BUNDLE_RE.test(proc.commPath)) return true;
  return false;
}

function hasForeignAppAncestor(pid: number, procs: ReadonlyMap<number, ProcessInfo>): boolean {
  let cur = pid;
  const visited = new Set<number>();
  for (let hop = 0; hop < MAX_HOPS && cur > 1 && !visited.has(cur); hop += 1) {
    visited.add(cur);
    const p = procs.get(cur);
    if (!p) break;
    if (isForeignAppProcess(p)) return true;
    if (!p.ppid || p.ppid === cur) break;
    cur = p.ppid;
  }
  return false;
}

function extractHerdrEnvTerminalId(env: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!env) return undefined;
  for (const key of HERDR_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

function hasForeignEnvMarker(env: Readonly<Record<string, string>> | undefined): boolean {
  if (!env) return false;
  for (const [key, rawVal] of Object.entries(env)) {
    const val = rawVal?.trim();
    if (!val) continue;
    if (FOREIGN_ENV_KEYS.has(key)) return true;
    if (key.startsWith("ORCA_")) return true;
    if (key === "__CFBundleIdentifier" && !/herdr/i.test(val)) return true;
  }
  return false;
}

/**
 * Verifies true detached/orphan daemon lineage for Tier 4 CWD fallback:
 * - Listener must exist in `procs` (fail-closed when parent table is missing).
 * - Listener must NOT have a controlling TTY (`??`/`?`/absent only).
 * - Listener itself and all ancestors up to `ppid <= 1` must NOT be interactive shells,
 *   multiplexers, terminals, IDEs, Electron, or unrelated parent binaries.
 * - Only direct `pid -> 1` and same-binary master/worker chains (e.g. `nginx -> nginx -> 1`)
 *   are permitted to enter CWD fallback.
 */
export function isDetachedOrphanLineage(
  pid: number,
  listenerProcessName: string,
  procs: ReadonlyMap<number, ProcessInfo>,
): boolean {
  const selfProc = procs.get(pid);
  if (!selfProc) return false;
  if (normalizeTty(selfProc.tty)) return false;
  if (isForeignAppProcess(selfProc)) return false;

  const selfBin = normalizeProcName(selfProc.name || listenerProcessName);
  if (!selfBin || NON_ORPHAN_ANCESTORS.has(selfBin)) return false;

  let parentPid = selfProc.ppid;
  const visited = new Set<number>([pid]);
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    if (!Number.isFinite(parentPid) || parentPid <= 1) return true;
    if (visited.has(parentPid)) return false;
    visited.add(parentPid);
    const parent = procs.get(parentPid);
    if (!parent) return false;
    if (isForeignAppProcess(parent)) return false;
    const parentBin = normalizeProcName(parent.name);
    if (!parentBin || NON_ORPHAN_ANCESTORS.has(parentBin)) return false;
    // Only allow same-binary master/worker (e.g. nginx -> nginx -> 1); reject cross-binary trees (e.g. node -> vite, zsh -> node).
    if (parentBin !== selfBin) return false;
    parentPid = parent.ppid;
  }
  return false;
}

/**
 * Attributes listening TCP ports to their owning Agent terminals via a strict 4-tier pipeline:
 * 1. Exact PPID process-tree lineage (`pidToAgent`).
 * 2. Environment marker provenance (`HC_TERMINAL_ID` / `HERDR_TERMINAL` / `HC_TERMINAL` / `HERDR_PANE`)
 *    with Foreign-Terminal / Dead-Herdr-Terminal Hard Veto.
 * 3. Controlling TTY / PGID lineage with Foreign-TTY Hard Veto.
 * 4. Strictly fenced detached orphan-daemon (`ppid <= 1`) project-CWD fallback (canonical `realpath`,
 *    non-scratch verified project root for exact & subpath, zero multi-agent fanout, start-time guard).
 */
export async function scanAgentListeningPorts(
  agents: readonly Agent[],
  terminals: ReadonlyMap<string, PortTerminalRef>,
  deps: PortScannerDeps = {},
): Promise<Map<string, AgentListeningPort[]>> {
  const result = new Map<string, AgentListeningPort[]>();
  if (agents.length === 0 || terminals.size === 0) return result;

  const plat = deps.platform ?? process.platform;
  const selfPid = deps.selfPid ?? process.pid;
  const nowMs = deps.now ? deps.now() : Date.now();
  const genericDirs = defaultGenericDirs();
  const isProjectRoot = deps.isProjectRoot ?? defaultIsProjectRoot;
  const hasGitDir = deps.hasGitDir ?? defaultHasGitDir;
  const hasSyntheticProcessMocks = Boolean(deps.listProcessParents || deps.listListeners);

  const pidToAgent = new Map<number, Agent>();
  const agentByLocalId = new Map<string, Agent>();
  const terminalByAgentKey = new Map<string, PortTerminalRef>();
  const agentCwdInputs: Array<{ agent: Agent; rawCwd: string; terminal?: PortTerminalRef }> = [];

  for (const agent of agents) {
    const t = terminals.get(agent.localId);
    if (agent.localId) agentByLocalId.set(agent.localId, agent);
    if (t) {
      terminalByAgentKey.set(agent.key, t);
      if (t.address && !agentByLocalId.has(t.address)) agentByLocalId.set(t.address, agent);
      if (t.foreground?.pid && t.foreground.pid > 1) pidToAgent.set(t.foreground.pid, agent);
      if (t.pid && t.pid > 1) pidToAgent.set(t.pid, agent);
    }
    if (agent.programPid && agent.programPid > 1 && !pidToAgent.has(agent.programPid)) {
      pidToAgent.set(agent.programPid, agent);
    }
    const effCwd = normalizeDir(t?.foreground?.cwd || t?.cwd || agent.cwd);
    if (effCwd && !genericDirs.has(effCwd)) {
      agentCwdInputs.push({ agent, rawCwd: effCwd, terminal: t });
    }
  }
  if (pidToAgent.size === 0 && agentCwdInputs.length === 0 && agentByLocalId.size === 0) return result;

  const procs = await (deps.listProcessParents ? deps.listProcessParents() : deps.processTable ? deps.processTable() : defaultListProcessParents(plat));
  const rawListeners = await (deps.listListeners ? deps.listListeners() : defaultListListeners(plat, procs));
  if (rawListeners.length === 0) {
    pruneProbeCache(new Set(), nowMs);
    return result;
  }

  // Prune probe cache entries for vanished PIDs and expired TTLs.
  pruneProbeCache(new Set(rawListeners.map((l) => l.pid)), nowMs);

  const matched: Array<{ agent: Agent; listener: RawListener; source?: "cwd" }> = [];
  const seenAgentPort = new Set<string>();
  const unmatchedAfterTier1: RawListener[] = [];

  const recordMatch = (agent: Agent, listener: RawListener, source?: "cwd"): void => {
    const dedup = `${agent.key}:${listener.port}`;
    if (seenAgentPort.has(dedup)) return;
    seenAgentPort.add(dedup);
    matched.push({ agent, listener, ...(source ? { source } : {}) });
  };

  // --- Pre-filter + Tier 1: Exact Process-Tree Lineage (`pidToAgent`) ---
  for (const listener of rawListeners) {
    const proc = procs.get(listener.pid);
    if (isExcludedListener(listener, selfPid, deps.excludedPorts, proc)) continue;
    let cur = listener.pid;
    let owner: Agent | undefined;
    const visited = new Set<number>();
    for (let hop = 0; hop < MAX_HOPS && cur > 1 && !visited.has(cur); hop += 1) {
      visited.add(cur);
      const hit = pidToAgent.get(cur);
      if (hit) {
        owner = hit;
        break;
      }
      const p = procs.get(cur);
      if (!p || !p.ppid || p.ppid === cur) break;
      cur = p.ppid;
    }
    if (owner) {
      recordMatch(owner, listener);
    } else {
      unmatchedAfterTier1.push(listener);
    }
  }

  // --- Tier 2: Environment Marker Provenance + Foreign-Terminal Hard Veto ---
  const unmatchedAfterTier2: RawListener[] = [];
  if (unmatchedAfterTier1.length > 0) {
    const candidatePids = unmatchedAfterTier1.map((l) => l.pid);
    const envMarkersByPid: Map<number, Readonly<Record<string, string>>> = deps.listProcessEnvMarkers
      ? await deps.listProcessEnvMarkers(candidatePids)
      : hasSyntheticProcessMocks
        ? new Map()
        : await defaultListProcessEnvMarkers(candidatePids, plat);

    for (const listener of unmatchedAfterTier1) {
      const env = envMarkersByPid.get(listener.pid);
      const herdrId = extractHerdrEnvTerminalId(env);
      if (herdrId) {
        const owner = agentByLocalId.get(herdrId);
        if (owner) {
          recordMatch(owner, listener);
        }
        // Else: HARD VETO (belongs to a dead/closed or out-of-scope Herdr terminal — NEVER fall back to CWD!).
        continue;
      }
      if (hasForeignEnvMarker(env)) {
        // HARD VETO: listener belongs to a foreign terminal/IDE or non-Herdr macOS app bundle.
        continue;
      }
      if (hasForeignAppAncestor(listener.pid, procs)) {
        // HARD VETO: descendant of a known foreign GUI/IDE/terminal/browser/container app.
        continue;
      }
      unmatchedAfterTier2.push(listener);
    }
  }

  // --- Tier 3: Controlling TTY / PGID Lineage + Foreign-TTY Hard Veto ---
  const unmatchedAfterTier3: RawListener[] = [];
  if (unmatchedAfterTier2.length > 0) {
    const ttyOwners = new Map<string, Set<Agent>>();
    const pgidOwners = new Map<number, Set<Agent>>();
    const addTtyOwner = (rawTty: string | null | undefined, agent: Agent) => {
      const tty = normalizeTty(rawTty);
      if (!tty) return;
      const set = ttyOwners.get(tty) ?? new Set<Agent>();
      set.add(agent);
      ttyOwners.set(tty, set);
    };
    const addPgidOwner = (pgid: number | undefined, agent: Agent) => {
      if (!pgid || pgid <= 1) return;
      const set = pgidOwners.get(pgid) ?? new Set<Agent>();
      set.add(agent);
      pgidOwners.set(pgid, set);
    };

    for (const agent of agents) {
      const t = terminalByAgentKey.get(agent.key);
      if (t?.tty) addTtyOwner(t.tty, agent);
      if (t?.pid) {
        const p = procs.get(t.pid);
        addTtyOwner(p?.tty, agent);
        addPgidOwner(p?.pgid, agent);
      }
      if (t?.foreground?.pid) {
        const p = procs.get(t.foreground.pid);
        addTtyOwner(p?.tty, agent);
        addPgidOwner(p?.pgid, agent);
      }
      if (agent.programPid) {
        const p = procs.get(agent.programPid);
        addTtyOwner(p?.tty, agent);
        addPgidOwner(p?.pgid, agent);
      }
    }

    for (const listener of unmatchedAfterTier2) {
      const proc = procs.get(listener.pid);
      const lTty = normalizeTty(proc?.tty);
      if (lTty) {
        const owners = ttyOwners.get(lTty);
        if (owners && owners.size === 1) {
          recordMatch([...owners][0]!, listener);
        }
        // Else: HARD VETO (real controlling TTY belonging to another terminal window or ambiguous TTY — NEVER fall back to CWD!).
        continue;
      }
      const lPgid = proc?.pgid;
      if (lPgid && lPgid > 1) {
        const owners = pgidOwners.get(lPgid);
        if (owners && owners.size === 1) {
          recordMatch([...owners][0]!, listener);
          continue;
        }
      }
      unmatchedAfterTier3.push(listener);
    }
  }

  // --- Tier 4: Strictly Fenced Orphan-Daemon CWD Fallback ---
  const canReadCwds = Boolean(deps.listProcessCwds) ||
    (!hasSyntheticProcessMocks && plat !== "win32" && !(plat === "darwin" && isLsofInCooldown()));
  if (canReadCwds && unmatchedAfterTier3.length > 0 && agentCwdInputs.length > 0) {
    const orphanCandidates = unmatchedAfterTier3.filter((listener) =>
      isDetachedOrphanLineage(listener.pid, listener.processName, procs),
    );
    if (orphanCandidates.length > 0) {
      // Missing timestamps cannot prove that a listener predates its terminal.
      const earliestStart = (terminal?: PortTerminalRef) => {
        const created = terminal?.createdMs ?? terminal?.created_ms;
        return typeof created === "number" && Number.isFinite(created) && created > 0
          ? created - CWD_START_TIME_GRACE_MS
          : -Infinity;
      };
      const predates = (pid: number, start: number) => {
        const elapsed = procs.get(pid)?.etimeSeconds;
        return typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0 && nowMs - elapsed * 1000 < start;
      };
      let oldest = Infinity;
      for (const item of agentCwdInputs) oldest = Math.min(oldest, earliestStart(item.terminal));
      const candidates = orphanCandidates.filter(({ pid }) => !predates(pid, oldest));
      if (candidates.length > 0) {
        const realpathCache = new Map<string, string>();
        const resolveCanonical = async (rawDir: string): Promise<string> => {
          const norm = normalizeDir(rawDir);
          if (!norm) return "";
          const cached = realpathCache.get(norm);
          if (cached !== undefined) return cached;
          let resolved = norm;
          try {
            const r = deps.realpath ? await deps.realpath(norm) : defaultRealpath(norm);
            resolved = normalizeDir(r) || norm;
          } catch {
            resolved = norm;
          }
          realpathCache.set(norm, resolved);
          return resolved;
        };

        const canonicalGenericDirs = new Set<string>(genericDirs);
        for (const g of genericDirs) {
          canonicalGenericDirs.add(await resolveCanonical(g));
        }

        const gitDirCache = new Map<string, boolean>();
        const checkGitDir = (dir: string): boolean => {
          let cached = gitDirCache.get(dir);
          if (cached === undefined) {
            cached = hasGitDir(dir);
            gitDirCache.set(dir, cached);
          }
          return cached;
        };

        const projectRootCache = new Map<string, boolean>();
        const checkProjectRoot = (dir: string): boolean => {
          let cached = projectRootCache.get(dir);
          if (cached === undefined) {
            cached = isProjectRoot(dir);
            projectRootCache.set(dir, cached);
          }
          return cached;
        };

        // Index owners before the OS query. A shared root must still block
        // attribution to a shorter, unambiguous ancestor of that directory.
        type Owner = { agent: Agent; start: number };
        const roots = new Map<string, Owner | null>();
        for (const item of agentCwdInputs) {
          const canon = await resolveCanonical(item.rawCwd);
          if (!canon || canonicalGenericDirs.has(canon) || canonicalGenericDirs.has(item.rawCwd)) continue;
          const rootHasGit = checkGitDir(canon) || (item.rawCwd !== canon && checkGitDir(item.rawCwd));
          if (isScratchTempDir(canon, () => rootHasGit) || isScratchTempDir(item.rawCwd, () => rootHasGit)) continue;
          if (!checkProjectRoot(canon) && (item.rawCwd === canon || !checkProjectRoot(item.rawCwd))) continue;
          const owner = roots.get(canon);
          if (owner === null || (owner && owner.agent.key !== item.agent.key)) roots.set(canon, null);
          else roots.set(canon, { agent: item.agent, start: earliestStart(item.terminal) });
        }

        // Only unique, verified owners can qualify. Re-read every eligible PID
        // on each scan (including a stop request), even if the socket is unchanged.
        let oldestOwner = Infinity;
        for (const owner of roots.values()) if (owner) oldestOwner = Math.min(oldestOwner, owner.start);
        const candidatePids = new Set<number>();
        for (const { pid } of candidates) {
          if (oldestOwner !== Infinity && !predates(pid, oldestOwner)) candidatePids.add(pid);
        }
        const cwdByPid = !candidatePids.size
          ? new Map<number, string>()
          : deps.listProcessCwds
            ? await deps.listProcessCwds([...candidatePids])
            : await defaultListProcessCwds([...candidatePids], plat);
        for (const listener of candidates) {
          const rawLcwd = normalizeDir(cwdByPid.get(listener.pid));
          if (!rawLcwd) continue;
          const lcwd = await resolveCanonical(rawLcwd);
          if (!lcwd || canonicalGenericDirs.has(lcwd) || canonicalGenericDirs.has(rawLcwd)) continue;

          let bestLen = 0;
          let owner: Owner | null = null;
          for (const [root, candidate] of roots) {
            if (root.length <= bestLen) continue;
            if (lcwd !== root) {
              if (!lcwd.startsWith(`${root}/`) && !lcwd.startsWith(`${root}\\`)) continue;
              if (hasGitBoundaryBetween(lcwd, root, checkGitDir)) continue;
            }
            bestLen = root.length;
            owner = candidate;
          }
          if (owner && !predates(listener.pid, owner.start)) recordMatch(owner.agent, listener, "cwd");
        }
      }
    }
  }

  if (matched.length === 0) return result;

  const probe = deps.probeHttp ?? defaultProbeHttp;
  await Promise.all(
    matched.map(async ({ agent, listener, source }) => {
      let protocol: "http" | "tcp";
      let title: string | undefined;

      if (NON_HTTP_PORTS.has(listener.port) || !isLoopbackHost(listener.host)) {
        protocol = "tcp";
      } else {
        const cacheKey = probeCacheKey(listener);
        let info = probeCache.get(cacheKey);
        if (!info || nowMs - info.at > PROBE_CACHE_TTL_MS) {
          const probed: { protocol: "http" | "tcp"; title?: string } = await probe(listener.host, listener.port).catch(
            () => ({ protocol: "tcp" as const }),
          );
          info = {
            at: deps.now ? deps.now() : Date.now(),
            pid: listener.pid,
            host: listener.host,
            port: listener.port,
            protocol: probed.protocol,
            ...(probed.title ? { title: probed.title } : {}),
          };
          setProbeCacheEntry(cacheKey, info);
        }
        protocol = info.protocol;
        title = info.title;
      }

      const url =
        protocol === "http"
          ? `http://${listener.host === "127.0.0.1" ? "localhost" : listener.host}:${listener.port}`
          : undefined;
      const entry: AgentListeningPort = {
        port: listener.port,
        pid: listener.pid,
        processName: listener.processName,
        host: listener.host,
        protocol,
        ...(title ? { title } : {}),
        ...(url ? { url } : {}),
        ...(source === "cwd" ? { source: "cwd" as const } : {}),
      };
      const arr = result.get(agent.key) ?? [];
      arr.push(entry);
      result.set(agent.key, arr);
    }),
  );

  for (const arr of result.values()) {
    arr.sort((a, b) => a.port - b.port);
  }
  return result;
}

/** Stops a listening child process only after verifying it belongs to the target agent's process tree. */
export async function stopAgentListeningPort(
  agent: Agent,
  pid: number,
  port: number,
  terminals: ReadonlyMap<string, PortTerminalRef>,
  deps: PortScannerDeps = {},
): Promise<AgentListeningPort[]> {
  const selfPid = deps.selfPid ?? process.pid;
  if (
    !Number.isInteger(pid) ||
    pid <= 1 ||
    pid === selfPid ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535
  ) {
    throw new Error(`端口 :${port} 不属于当前会话或已停止`);
  }
  const scanAgents =
    deps.allAgents && deps.allAgents.length > 0
      ? deps.allAgents.some((a) => a.key === agent.key)
        ? deps.allAgents
        : [...deps.allAgents, agent]
      : [agent];
  const scanned = await scanAgentListeningPorts(scanAgents, terminals, deps);
  const owned = scanned.get(agent.key) ?? [];
  const target = owned.find((p) => p.pid === pid && p.port === port);
  if (!target) {
    throw new Error(`端口 :${port} 不属于当前会话或已停止`);
  }
  const killFn = deps.killPid ?? ((p: number) => process.kill(p, "SIGTERM"));
  try {
    killFn(target.pid);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ESRCH") throw err;
  }
  deleteProbeCacheForListener(target.pid, target.host, target.port);
  return owned.filter((p) => !(p.pid === target.pid && p.port === target.port));
}
