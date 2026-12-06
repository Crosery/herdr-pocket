import { spawn } from "node:child_process";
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

export type UnifloEnsureReason = "boot" | "probe" | "crash" | "recovery";

export interface UnifloSupervisorDeps {
  baseUrl: string;
  token?: string;
  enabled?: () => boolean;
  findBinary?: () => Promise<string | undefined>;
  isHealthy: () => Promise<boolean>;
  spawnDaemon?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>;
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

    const timeoutMs = this.deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const pollMs = Math.max(MIN_READY_POLL_MS, this.deps.readyPollMs ?? DEFAULT_READY_POLL_MS);
    const deadline = this.now() + timeoutMs;

    while (!this.stopped) {
      if (await this.deps.isHealthy().catch(() => false)) {
        this.notifyHealthy();
        this.deps.log?.("info", `uniflo daemon ready after auto-start (${reason})`);
        this.deps.onStarted?.();
        return true;
      }
      if (this.now() >= deadline) break;
      await this.sleep(Math.min(pollMs, Math.max(MIN_READY_POLL_MS, deadline - this.now())));
    }

    this.recordFailure(this.now());
    this.deps.log?.("warn", `uniflo daemon did not become healthy within ${timeoutMs}ms (${reason})`, {
      nextRetryMs: this.backoffMs,
    });
    return false;
  }
}
