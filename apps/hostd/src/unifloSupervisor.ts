import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { findPrograms } from "./create.ts";
import { IS_WINDOWS } from "./platform.ts";

const DEFAULT_MIN_BACKOFF_MS = 10_000;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;
const DEFAULT_READY_TIMEOUT_MS = 5_000;
const DEFAULT_READY_POLL_MS = 200;
const MIN_READY_POLL_MS = 10;
const DEFAULT_UNIFLO_PORT = "7311";
const DEFAULT_HTTP_PORT = "80";
const SERVICE_DETECT_TIMEOUT_MS = 2_000;
const SERVICE_KICKSTART_TIMEOUT_MS = 5_000;
const SERVICE_CMD_MAX_BUFFER = 512 * 1024;
const MAX_PLIST_BYTES = 128 * 1024;

export type UnifloEnsureReason = "boot" | "probe" | "crash" | "recovery";

export interface ManagedUnifloService {
  /** OS service manager that owns the local `uniflo` daemon. */
  manager: "launchd" | "systemd";
  /** LaunchAgent label or systemd user unit name (e.g. `uniflo.service`). */
  id: string;
  /** True when the service definition enables automatic restart (`KeepAlive` / `Restart=`). */
  keepAlive: boolean;
  /** Optional path to the plist/unit file for diagnostics or launchd bootstrap. */
  path?: string;
  /** Whether the unit was observed as currently loaded by the service manager. */
  loaded?: boolean;
}

export interface UnifloSupervisorDeps {
  baseUrl: string;
  token?: string;
  enabled?: () => boolean;
  findBinary?: () => Promise<string | undefined>;
  isHealthy: () => Promise<boolean>;
  spawnDaemon?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
  /**
   * Detects whether an OS service manager (macOS launchd user LaunchAgent or Linux systemd user unit)
   * already manages `uniflo daemon` for the target bind. Defaults to real OS inspection when
   * `spawnDaemon` is not overridden (bypassed cleanly in unit tests that inject a mock `spawnDaemon`).
   */
  detectManagedService?: (bind?: string) => Promise<ManagedUnifloService | null>;
  /**
   * Delegates startup/restart to the detected OS service manager (`launchctl kickstart` or
   * `systemctl --user start`) instead of spawning a competing orphan `uniflo daemon` child.
   */
  kickstartManagedService?: (service: ManagedUnifloService) => Promise<void>;
  onStarted?: () => void;
  log?: (level: "debug" | "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  readyTimeoutMs?: number;
  readyPollMs?: number;
}

/**
 * Validates that `baseUrl` points to a local loopback Uniflo daemon and returns the CLI `--bind`
 * argument when non-default (`127.0.0.1:7311`), or `undefined` for default bind.
 * Returns `null` when `baseUrl` is remote/non-HTTP so we never spawn a local daemon for remote URLs.
 */
export function parseLoopbackUnifloBind(baseUrl: string): { isLoopback: true; bind?: string } | null {
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== "http:") return null;
    const rawHost = u.hostname.toLowerCase();
    const isLoopback = rawHost === "127.0.0.1" || rawHost === "localhost" || rawHost === "::1" || rawHost === "[::1]";
    if (!isLoopback) return null;
    const host = rawHost === "localhost" ? "127.0.0.1" : rawHost;
    const port = u.port || DEFAULT_HTTP_PORT;
    if (host === "127.0.0.1" && port === DEFAULT_UNIFLO_PORT) {
      return { isLoopback: true };
    }
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return { isLoopback: true, bind: `${formattedHost}:${port}` };
  } catch {
    return null;
  }
}

async function defaultFindUnifloBin(): Promise<string | undefined> {
  const found = await findPrograms(["uniflo"]);
  return found.get("uniflo");
}

async function defaultSpawnUnifloDaemon(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawn(bin, args, {
      detached: !IS_WINDOWS,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("spawn", () => {
      child.unref();
      if (settled) return;
      settled = true;
      resolve();
    });
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

type ExecCommandFn = (
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

function defaultExecCommand(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: SERVICE_CMD_MAX_BUFFER,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C" },
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
        });
      },
    );
  });
}

function resolveMacBinary(preferred: string, fallback: string): string {
  try {
    if (existsSync(preferred)) return preferred;
  } catch {
    /* fall back to PATH lookup */
  }
  return fallback;
}

function unescapeXmlText(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function normalizeUnifloBindTarget(raw: string | undefined): { bind?: string; wildcardPort?: string } {
  const trimmed = raw?.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) return {};
  const wildcard = /^(?:0\.0\.0\.0|\[::\]|::|\*):(\d+)$/.exec(trimmed);
  if (wildcard) {
    const port = wildcard[1]!;
    return port === DEFAULT_UNIFLO_PORT ? {} : { wildcardPort: port };
  }
  const loopback = parseLoopbackUnifloBind(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
  if (loopback) {
    return loopback.bind ? { bind: loopback.bind } : {};
  }
  return { bind: trimmed };
}

function bindPortOf(bind: string | undefined): string {
  if (!bind) return DEFAULT_UNIFLO_PORT;
  try {
    const u = new URL(`http://${bind}`);
    return u.port || DEFAULT_HTTP_PORT;
  } catch {
    return DEFAULT_UNIFLO_PORT;
  }
}

function bindTargetsConflict(
  serviceTarget: { bind?: string; wildcardPort?: string },
  requestedBind: string | undefined,
): boolean {
  if (serviceTarget.wildcardPort) {
    return serviceTarget.wildcardPort === bindPortOf(requestedBind);
  }
  return serviceTarget.bind === requestedBind;
}

function extractBindFromTokens(tokens: readonly string[]): { bind?: string; wildcardPort?: string } {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if ((tok === "--bind" || tok === "-b") && tokens[i + 1]) {
      return normalizeUnifloBindTarget(tokens[i + 1]);
    }
    const eq = /^(?:--bind|-b)=(.+)$/.exec(tok);
    if (eq?.[1]) return normalizeUnifloBindTarget(eq[1]);
  }
  const joined = tokens.join(" ");
  const inline = /(?:^|\s)--bind(?:=|\s+)([^\s'";]+)/.exec(joined);
  if (inline?.[1]) return normalizeUnifloBindTarget(inline[1]);
  return {};
}

export interface ParsedLaunchdUnifloPlist {
  label: string;
  keepAlive: boolean;
  disabled: boolean;
  bindTarget: { bind?: string; wildcardPort?: string };
  path?: string;
}

/** Parses an XML macOS LaunchAgent plist and returns metadata when it manages `uniflo daemon`. */
export function parseLaunchdUnifloPlist(xml: string, plistPath?: string): ParsedLaunchdUnifloPlist | null {
  const labelMatch = /<key>\s*Label\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(xml);
  const label = labelMatch?.[1] ? unescapeXmlText(labelMatch[1]).trim() : "";
  if (!label) return null;

  const args: string[] = [];
  const progMatch = /<key>\s*Program\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(xml);
  if (progMatch?.[1]) args.push(unescapeXmlText(progMatch[1]).trim());
  const argsBlock = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(xml);
  if (argsBlock?.[1]) {
    for (const m of argsBlock[1].matchAll(/<string>([^<]*)<\/string>/gi)) {
      if (m[1] !== undefined) args.push(unescapeXmlText(m[1]).trim());
    }
  }

  const runsUnifloDaemon =
    (args.some((arg) => /(?:^|[\\/])uniflo$/i.test(arg)) &&
      (args.length === 1 || args.some((arg) => arg === "daemon"))) ||
    /\buniflo\b[\s\S]*\bdaemon\b/i.test(args.join(" "));
  if (!runsUnifloDaemon) return null;

  const disabled = /<key>\s*Disabled\s*<\/key>\s*<true\s*\/>/i.test(xml);
  const keepAlive = /<key>\s*KeepAlive\s*<\/key>\s*(?:<true\s*\/>|<dict\b)/i.test(xml);
  const bindTarget = extractBindFromTokens(args);
  return { label, keepAlive, disabled, bindTarget, ...(plistPath ? { path: plistPath } : {}) };
}

export interface ParsedSystemdUnifloUnit {
  unit: string;
  keepAlive: boolean;
  bindTarget: { bind?: string; wildcardPort?: string };
}

const SYSTEMD_ENABLED_STATES = new Set([
  "enabled",
  "enabled-runtime",
  "static",
  "indirect",
  "linked",
  "linked-runtime",
  "generated",
  "transient",
]);

/** Parses `systemctl --user show` output and returns metadata when the unit is loaded and manages `uniflo daemon`. */
export function parseSystemdUnifloShowOutput(unit: string, stdout: string): ParsedSystemdUnifloUnit | null {
  const props = new Map<string, string>();
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    props.set(line.slice(0, eq), line.slice(eq + 1));
  }
  if (props.get("LoadState") !== "loaded") return null;
  const unitFileState = (props.get("UnitFileState") ?? "").trim();
  const activeState = (props.get("ActiveState") ?? "").trim();
  const restart = (props.get("Restart") ?? "").trim().toLowerCase();
  const execStart = (props.get("ExecStart") ?? "").trim();

  const unitEnabled = SYSTEMD_ENABLED_STATES.has(unitFileState);
  const unitLive = activeState === "active" || activeState === "activating" || activeState === "reloading";
  if (!unitEnabled && !unitLive) return null;

  if (execStart && !/\buniflo\b[\s\S]*\bdaemon\b/i.test(execStart)) {
    return null;
  }

  const argvMatch = /argv\[\]=([^;]+)/.exec(execStart);
  const tokens = (argvMatch?.[1] ?? execStart).trim().split(/\s+/).filter(Boolean);
  const bindTarget = extractBindFromTokens(tokens);
  const keepAlive = Boolean(restart && restart !== "no");
  return { unit, keepAlive, bindTarget };
}

export interface DetectManagedServiceOptions {
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  xdgConfigHome?: string;
  readdir?: (dir: string) => Promise<string[]>;
  readFile?: (filePath: string) => Promise<Buffer>;
  execCommand?: ExecCommandFn;
}

function isLabelDisabledInLaunchctlOutput(output: string, label: string): boolean {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`"${escaped}"\\s*=>\\s*(?:disabled|true)\\b`, "i").test(output);
}

/**
 * Detects an active/enabled OS service manager unit owning `uniflo daemon` for `bind`:
 * - macOS: `~/Library/LaunchAgents/*uniflo*.plist` (with `KeepAlive` or loaded in `launchctl`) or a loaded launchd job
 * - Linux: enabled/loaded `systemctl --user` unit (`uniflo.service` or `~/.config/systemd/user/*uniflo*.service`)
 */
export async function detectManagedUnifloService(
  bind?: string,
  opts: DetectManagedServiceOptions = {},
): Promise<ManagedUnifloService | null> {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") return null;

  const home = opts.home ?? homedir();
  const readdirFn = opts.readdir ?? ((dir) => readdir(dir));
  const readFileFn = opts.readFile ?? ((filePath) => readFile(filePath));
  const execFn = opts.execCommand ?? defaultExecCommand;

  if (platform === "darwin") {
    const launchctlBin = resolveMacBinary("/bin/launchctl", "launchctl");
    const plutilBin = resolveMacBinary("/usr/bin/plutil", "plutil");
    const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
    const domain = uid !== undefined ? `gui/${uid}` : undefined;
    const launchAgentsDir = join(home, "Library", "LaunchAgents");

    let disabledOutput: string | null | undefined;
    const getDisabledOutput = async (): Promise<string | null> => {
      if (disabledOutput !== undefined) return disabledOutput;
      if (!domain) {
        disabledOutput = null;
        return null;
      }
      const res = await execFn(launchctlBin, ["print-disabled", domain], SERVICE_DETECT_TIMEOUT_MS);
      disabledOutput = res.ok ? res.stdout : null;
      return disabledOutput;
    };

    try {
      const files = (await readdirFn(launchAgentsDir))
        .filter((name) => name.endsWith(".plist") && /uniflo/i.test(name))
        .sort();
      for (const file of files) {
        const plistPath = join(launchAgentsDir, file);
        let buf: Buffer;
        try {
          buf = await readFileFn(plistPath);
        } catch {
          continue;
        }
        if (buf.length === 0 || buf.length > MAX_PLIST_BYTES) continue;
        let xml: string;
        if (buf.subarray(0, 6).toString("ascii") === "bplist") {
          const converted = await execFn(plutilBin, ["-convert", "xml1", "-o", "-", plistPath], SERVICE_DETECT_TIMEOUT_MS);
          if (!converted.ok || !converted.stdout) continue;
          xml = converted.stdout;
        } else {
          xml = buf.toString("utf8");
        }
        const parsed = parseLaunchdUnifloPlist(xml, plistPath);
        if (!parsed || !bindTargetsConflict(parsed.bindTarget, bind)) continue;

        let loaded = false;
        if (domain) {
          const printed = await execFn(launchctlBin, ["print", `${domain}/${parsed.label}`], SERVICE_DETECT_TIMEOUT_MS);
          loaded = printed.ok;
        }
        if (loaded) {
          return {
            manager: "launchd",
            id: parsed.label,
            keepAlive: parsed.keepAlive,
            path: plistPath,
            loaded: true,
          };
        }
        if (!parsed.disabled && parsed.keepAlive) {
          const dis = await getDisabledOutput();
          if (dis && isLabelDisabledInLaunchctlOutput(dis, parsed.label)) continue;
          return {
            manager: "launchd",
            id: parsed.label,
            keepAlive: true,
            path: plistPath,
            loaded: false,
          };
        }
      }
    } catch {
      /* LaunchAgents directory missing or inaccessible */
    }

    // Fallback: check loaded launchd user jobs in case the plist lives outside ~/Library/LaunchAgents.
    if (domain) {
      const listed = await execFn(launchctlBin, ["list"], SERVICE_DETECT_TIMEOUT_MS);
      if (listed.ok && listed.stdout) {
        for (const rawLine of listed.stdout.split("\n")) {
          const cols = rawLine.trim().split(/\s+/);
          const label = cols.length >= 3 ? cols.slice(2).join(" ").trim() : "";
          if (!label || !/uniflo/i.test(label) || /herdr|pocket|hostd/i.test(label)) continue;
          const printed = await execFn(launchctlBin, ["print", `${domain}/${label}`], SERVICE_DETECT_TIMEOUT_MS);
          if (!printed.ok || !/\buniflo\b/i.test(printed.stdout) || !/\bdaemon\b/i.test(printed.stdout)) continue;
          const bindMatch = /--bind(?:=|\s+)([^\s'"\n}]+)/.exec(printed.stdout);
          const bindTarget = normalizeUnifloBindTarget(bindMatch?.[1]);
          if (!bindTargetsConflict(bindTarget, bind)) continue;
          return {
            manager: "launchd",
            id: label,
            keepAlive: /keep\s*alive\s*=\s*(?:1|true|\{)/i.test(printed.stdout),
            loaded: true,
          };
        }
      }
    }
    return null;
  }

  if (platform === "linux") {
    const candidates = new Set<string>(["uniflo.service"]);
    const xdgConfig = opts.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? join(home, ".config");
    const systemdUserDir = join(xdgConfig, "systemd", "user");
    try {
      const entries = (await readdirFn(systemdUserDir))
        .filter((name) => name.endsWith(".service") && /uniflo/i.test(name) && !/herdr|pocket|hostd/i.test(name))
        .sort();
      for (const name of entries) candidates.add(name);
    } catch {
      /* systemd user directory absent */
    }

    for (const unit of candidates) {
      const res = await execFn(
        "systemctl",
        [
          "--user",
          "show",
          unit,
          "--property=LoadState,UnitFileState,ActiveState,SubState,Restart,ExecStart",
          "--no-pager",
        ],
        SERVICE_DETECT_TIMEOUT_MS,
      );
      if (!res.ok || !res.stdout) continue;
      const parsed = parseSystemdUnifloShowOutput(unit, res.stdout);
      if (!parsed || !bindTargetsConflict(parsed.bindTarget, bind)) continue;
      return {
        manager: "systemd",
        id: parsed.unit,
        keepAlive: parsed.keepAlive,
        loaded: true,
      };
    }
    return null;
  }

  return null;
}

async function defaultDetectManagedUnifloService(bind?: string): Promise<ManagedUnifloService | null> {
  return detectManagedUnifloService(bind);
}

async function defaultKickstartManagedUnifloService(service: ManagedUnifloService): Promise<void> {
  if (service.manager === "launchd") {
    const launchctlBin = resolveMacBinary("/bin/launchctl", "launchctl");
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid === undefined) return;
    const domain = `gui/${uid}`;
    const target = `${domain}/${service.id}`;
    if (service.loaded === false && service.path) {
      await defaultExecCommand(launchctlBin, ["bootstrap", domain, service.path], SERVICE_KICKSTART_TIMEOUT_MS);
    }
    const kicked = await defaultExecCommand(launchctlBin, ["kickstart", target], SERVICE_KICKSTART_TIMEOUT_MS);
    if (!kicked.ok && service.path) {
      const booted = await defaultExecCommand(launchctlBin, ["bootstrap", domain, service.path], SERVICE_KICKSTART_TIMEOUT_MS);
      if (booted.ok) {
        const retried = await defaultExecCommand(launchctlBin, ["kickstart", target], SERVICE_KICKSTART_TIMEOUT_MS);
        if (retried.ok) return;
      }
    }
    if (!kicked.ok) {
      const detail = kicked.stderr.trim() || kicked.stdout.trim() || "launchctl kickstart failed";
      throw new Error(detail);
    }
    return;
  }

  if (service.manager === "systemd") {
    const started = await defaultExecCommand("systemctl", ["--user", "start", service.id], SERVICE_KICKSTART_TIMEOUT_MS);
    if (!started.ok) {
      const detail = started.stderr.trim() || started.stdout.trim() || "systemctl --user start failed";
      throw new Error(detail);
    }
  }
}

/**
 * Single-flight, backoff-bounded supervisor that automatically starts and self-heals
 * the local `uniflo daemon` on boot or after an unexpected crash.
 *
 * Uses the verified `uniflo daemon [--bind <host:port>]` command (detaches into background
 * by default) and passes any bearer token strictly via `UNIFLO_TOKEN` env (never argv).
 */
export class UnifloDaemonSupervisor {
  private deps: UnifloSupervisorDeps;
  private inFlight: Promise<boolean> | null = null;
  private cachedBin: string | undefined;
  private backoffMs = 0;
  private nextAttemptAt = 0;
  private stopped = false;

  constructor(deps: UnifloSupervisorDeps) {
    this.deps = deps;
  }

  /** Allows hostd to seed the resolved `uniflo` binary path once found by `lookUpTools()`. */
  setBinaryPath(bin: string | undefined): void {
    if (bin && bin.trim()) this.cachedBin = bin.trim();
  }

  /** Resets failure backoff once Uniflo is confirmed healthy. */
  notifyHealthy(): void {
    this.backoffMs = 0;
    this.nextAttemptAt = 0;
  }

  stop(): void {
    this.stopped = true;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : defaultSleep(ms);
  }

  async ensureRunning(reason: UnifloEnsureReason): Promise<boolean> {
    if (this.stopped) return false;
    if (this.deps.enabled && !this.deps.enabled()) return false;

    const target = parseLoopbackUnifloBind(this.deps.baseUrl);
    if (!target) return false;

    if (await this.deps.isHealthy().catch(() => false)) {
      this.notifyHealthy();
      return true;
    }

    if (this.inFlight) return this.inFlight;

    const now = this.now();
    if (now < this.nextAttemptAt) {
      return false;
    }

    const run = this.startOnce(reason, target.bind).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private recordFailure(now: number): void {
    const minMs = this.deps.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS;
    const maxMs = Math.max(minMs, this.deps.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.backoffMs = this.backoffMs ? Math.min(this.backoffMs * 2, maxMs) : minMs;
    this.nextAttemptAt = now + this.backoffMs;
  }

  private async startOnce(reason: UnifloEnsureReason, bind?: string): Promise<boolean> {
    if (this.stopped) return false;

    const detectService =
      this.deps.detectManagedService ??
      (this.deps.spawnDaemon ? undefined : defaultDetectManagedUnifloService);
    const managed = detectService ? await detectService(bind).catch(() => null) : null;

    if (managed) {
      const kickstart = this.deps.kickstartManagedService ?? defaultKickstartManagedUnifloService;
      this.deps.log?.("info", `delegating uniflo start to ${managed.manager} (${reason})`, {
        manager: managed.manager,
        service: managed.id,
        keepAlive: managed.keepAlive,
        ...(bind ? { bind } : {}),
      });
      try {
        await kickstart(managed);
      } catch (err) {
        // Yield to launchd/systemd KeepAlive instead of spawning a competing orphan child.
        this.deps.log?.(
          "warn",
          `managed uniflo service kickstart failed (${reason}); yielding to ${managed.manager}: ${(err as Error).message}`,
          { manager: managed.manager, service: managed.id },
        );
      }
      return this.waitForHealthy(reason, managed);
    }

    const findBin = this.deps.findBinary ?? defaultFindUnifloBin;
    let bin = this.cachedBin;
    if (!bin) {
      bin = await findBin().catch(() => undefined);
      if (bin) this.cachedBin = bin;
    }
    if (!bin) {
      this.recordFailure(this.now());
      this.deps.log?.("debug", `uniflo auto-start skipped (${reason}): binary not found`);
      return false;
    }

    const args = bind ? ["daemon", "--bind", bind] : ["daemon"];
    const home = homedir();
    const extraDirs = IS_WINDOWS
      ? [dirname(bin)]
      : [
          dirname(bin),
          join(home, ".cargo", "bin"),
          join(home, ".local", "bin"),
          join(home, ".bun", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ];
    const existingPath = process.env.PATH ?? "";
    const pathParts = existingPath ? existingPath.split(delimiter) : [];
    for (const dir of extraDirs) {
      if (dir && !pathParts.includes(dir)) pathParts.unshift(dir);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: pathParts.join(delimiter) };
    if (this.deps.token) {
      env.UNIFLO_TOKEN = this.deps.token;
    }

    const spawnFn = this.deps.spawnDaemon ?? defaultSpawnUnifloDaemon;
    try {
      this.deps.log?.("info", `starting uniflo daemon (${reason})`, { bin, ...(bind ? { bind } : {}) });
      await spawnFn(bin, args, env);
    } catch (err) {
      // Clear cached bin on ENOENT in case binary moved/uninstalled.
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") this.cachedBin = undefined;
      this.recordFailure(this.now());
      this.deps.log?.("warn", `uniflo daemon spawn failed (${reason}): ${(err as Error).message}`);
      return false;
    }

    return this.waitForHealthy(reason, null);
  }

  private async waitForHealthy(reason: UnifloEnsureReason, managed: ManagedUnifloService | null): Promise<boolean> {
    const timeoutMs = this.deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const pollMs = Math.max(MIN_READY_POLL_MS, this.deps.readyPollMs ?? DEFAULT_READY_POLL_MS);
    const deadline = this.now() + timeoutMs;

    while (!this.stopped) {
      if (await this.deps.isHealthy().catch(() => false)) {
        this.notifyHealthy();
        this.deps.log?.(
          "info",
          managed
            ? `uniflo daemon ready via ${managed.manager} (${reason})`
            : `uniflo daemon ready after auto-start (${reason})`,
          managed ? { manager: managed.manager, service: managed.id } : undefined,
        );
        this.deps.onStarted?.();
        return true;
      }
      if (this.now() >= deadline) break;
      await this.sleep(Math.min(pollMs, Math.max(MIN_READY_POLL_MS, deadline - this.now())));
    }

    this.recordFailure(this.now());
    this.deps.log?.("warn", `uniflo daemon did not become healthy within ${timeoutMs}ms (${reason})`, {
      nextRetryMs: this.backoffMs,
      ...(managed ? { manager: managed.manager, service: managed.id } : {}),
    });
    return false;
  }
}
