// A managed host upgrade is supervised by the old, known-working release in its own OS job.
// No daemon credential or inherited login environment is copied into the handoff record.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { formatHostBusyReasons, type HostdUpdateReceipt } from "@herdr-pocket/protocol";
import {
  APP_ROOT,
  SERVICES,
  VERSION,
  fileMentions,
  findLayout,
  isValidReleaseVersion,
  linkTarget,
  readVersion,
  processExists,
  rollback,
  withUpdateLock,
  type ReleaseActivation,
} from "@herdr-pocket/update";
import { CONTROL_SOCKET, SERVICE_SOCKET } from "./config.ts";
import { control } from "./winservice.ts";

const HOST_LAUNCHD_LABELS = [...new Set([SERVICES.hostLaunchd, SERVICES.legacyHostLaunchd])] as const;
const HOST_SYSTEMD_UNITS = [...new Set([SERVICES.hostSystemd, SERVICES.legacyHostSystemd])] as const;

// Use the existing tools.update RPC flush allowance. A full health budget covers the Windows
// supervisor's 60-second backoff plus a relay reconnect, within the viewer's three-minute watcher.
const RPC_FLUSH_MS = 450;
const HEALTH_BUDGET_MS = 75_000;
const HANDOFF_BUDGET_MS = 10_000;
const RESTART_TIMEOUT_MS = 40_000; // Windows waits up to 30 seconds for a new supervisor.
const PROBE_TIMEOUT_MS = 2_000;
const FIRST_PROBE_MS = 250;
const READY_POLL_MS = 50;
const run = promisify(execFile);
const label = (id: string) => `com.atmamis.update-${id}`;

export interface RuntimeHealth {
  ok: boolean;
  pid: number;
  version: string;
  release: string;
  deviceId: string;
  relayReady: boolean;
  busy: boolean;
  busyReasons?: string[];
}
type Status = HostdUpdateReceipt["status"];
interface Ticket extends ReleaseActivation {
  id: string;
  deviceId: string;
  oldPid: number;
  watcherPid?: number;
  /** A busy candidate can outlive the first watcher after the original link is restored. */
  rollbackPid?: number;
  /** Explicit user-initiated manual/force upgrade skips busy deferral while keeping all health/rollback gates. */
  allowBusy?: boolean;
  /** Timestamp (epoch ms) when a terminal status was recorded; used to bound transient `failed` cooldowns. */
  settledAt?: number;
  status: Status;
}

/** Cooldown before an automatic check retries a transient `failed` ticket (rolled_back is NEVER auto-retried). */
export const FAILED_WATCHDOG_COOLDOWN_MS = 6 * 60 * 60 * 1000;

function entrypoints(cli: string): string[] {
  const bin = posix.join(posix.dirname(posix.dirname(cli)), "bin");
  return [
    cli,
    posix.join(bin, "atma"),
    posix.join(bin, "atmamis"),
    posix.join(bin, "herdr-pocket"),
    posix.join(bin, "hrp"),
  ];
}

// The watcher runs from a real path, while launchd/systemd may preserve the installer’s alias.
// Resolve only the installation root. Following `current` would also accept pinned releases or
// another installation temporarily pointing at the same files, neither of which follows our swaps.
const CLI_SUFFIX = "/current/apps/hostd/src/cli.ts";
function matchesEntry(cli: string, candidate: string): boolean {
  if (!posix.isAbsolute(candidate)) return false;
  const allowed = entrypoints(cli);
  if (allowed.includes(candidate)) return true;
  if (!cli.endsWith(CLI_SUFFIX)) return false;
  const root = cli.slice(0, -CLI_SUFFIX.length);
  const suffix = allowed.map((entry) => entry.slice(root.length)).find((end) => candidate.endsWith(end));
  if (!suffix) return false;
  try {
    return realpathSync(root || "/") === realpathSync(candidate.slice(0, -suffix.length) || "/");
  } catch {
    return false;
  }
}

function runsEntry(cli: string, args: string): boolean {
  const command = args.match(/(?:^|\s)(?:"([^"]+)"|'([^']+)'|(\S+))\s+run(?:\s|$)/);
  return !!command && matchesEntry(cli, command[1] ?? command[2] ?? command[3]!);
}

function configuredEntry(file: string, cli: string): boolean {
  const text = readFileSync(file, "utf8").trim();
  if (matchesEntry(cli, text)) return true;
  for (const [, raw] of text.matchAll(/<string>([^<]+)<\/string>/g)) {
    const path = raw!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    if (matchesEntry(cli, path)) return true;
  }
  return text.split(/\r?\n/).some((line) => line.startsWith("ExecStart=") && runsEntry(cli, line.slice("ExecStart=".length)));
}

export function serviceIsOwner(platform: NodeJS.Platform, status: unknown, cli: string, pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (platform === "win32") {
    const s = status as { ok?: boolean; child?: number; pid?: number; cli?: string } | null;
    return (
      s?.ok === true &&
      s.child === pid &&
      s.pid !== pid &&
      Number.isSafeInteger(s.pid) &&
      s.pid! > 0 &&
      (s.cli === undefined ||
        (typeof s.cli === "string" && win32.normalize(s.cli).toLowerCase() === win32.normalize(cli).toLowerCase()))
    );
  }
  if (typeof status !== "string") return false;
  const lines = status.split(/\r?\n/).map((line) => line.trim());
  if (platform === "darwin") {
    const args = lines.indexOf("arguments = {");
    const end = lines.indexOf("}", args + 1);
    const command = lines.slice(args + 1, end);
    const pos = command.findIndex((arg) => matchesEntry(cli, arg));
    return (
      args >= 0 &&
      end > args &&
      pos >= 0 &&
      command[pos + 1] === "run" &&
      lines.includes("state = running") &&
      lines.includes(`pid = ${pid}`) &&
      lines.some((line) => /^properties = .*\bkeepalive\b/.test(line))
    );
  }
  if (platform !== "linux") return false;
  return (
    lines.includes(`MainPID=${pid}`) &&
    lines.includes("ActiveState=active") &&
    lines.includes("Restart=always") &&
    lines.some(
      (line) =>
        line.startsWith("ExecStart=") &&
        line.includes("argv[]=") &&
        runsEntry(cli, line.split("argv[]=")[1]!),
    )
  );
}

export async function supervised(root: string, pid: number): Promise<boolean> {
  const cli = join(root, "current", "apps", "hostd", "src", "cli.ts");
  const opts = { timeout: PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true };
  try {
    if (process.platform === "win32") {
      if (!fileMentions(join(root, "bin", "hostd-start.js"), cli)) return false;
      const status = await control(SERVICE_SOCKET, { op: "status" }, PROBE_TIMEOUT_MS);
      return typeof status?.cli === "string" && serviceIsOwner("win32", status, cli, pid);
    }
    if (process.platform === "darwin") {
      for (const svc of HOST_LAUNCHD_LABELS) {
        const file = join(homedir(), "Library", "LaunchAgents", `${svc}.plist`);
        if (!existsSync(file) || !configuredEntry(file, cli)) continue;
        try {
          const { stdout } = await run("launchctl", ["print", `gui/${process.getuid!()}/${svc}`], opts);
          if (serviceIsOwner("darwin", stdout, cli, pid)) return true;
        } catch {
          // Try next known LaunchAgent label.
        }
      }
      return false;
    }
    if (process.platform === "linux") {
      const base = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
      for (const unit of HOST_SYSTEMD_UNITS) {
        const file = join(base, unit);
        if (!existsSync(file) || !configuredEntry(file, cli)) continue;
        try {
          const { stdout } = await run(
            "systemctl",
            ["--user", "show", unit, "--property=MainPID,ActiveState,Restart,ExecStart"],
            opts,
          );
          if (serviceIsOwner("linux", stdout, cli, pid)) return true;
        } catch {
          // Try next known systemd user unit.
        }
      }
      return false;
    }
  } catch {
    /* fail closed if the service manager does not answer */
  }
  return false;
}

const probe = (): Promise<RuntimeHealth> => control(CONTROL_SOCKET, { op: "upgrade-health" }, PROBE_TIMEOUT_MS);

export class HostBusyError extends Error {}

/** Confirm both the physical release and the OS manager's live child before any changes. */
export async function preflightHost(root: string, opts?: { allowBusy?: boolean }): Promise<RuntimeHealth> {
  const current = linkTarget(root, "current");
  const matchesCurrent = !!current && realpathSync(join(root, "current")) === realpathSync(APP_ROOT);
  let isSupervised = matchesCurrent && (await supervised(root, process.pid));
  if (matchesCurrent && !isSupervised) {
    const mod = await import("./hostdServiceHeal.ts").catch(() => null);
    const healed = mod
      ? await mod.trySelfHealHostdService(root, process.pid).catch(() => ({ repaired: false }))
      : { repaired: false };
    if (healed.repaired) {
      isSupervised = await supervised(root, process.pid);
    }
  }
  if (!isSupervised) {
    throw new Error("未确认 hostd 由当前安装目录的守护服务托管，已保留原版本，请在该电脑手动更新");
  }
  const state = await probe();
  if (
    !state?.ok ||
    !state.deviceId ||
    state.pid !== process.pid ||
    state.version !== VERSION ||
    state.release !== current ||
    !state.relayReady
  ) {
    throw new Error("hostd 本机 RPC 或中继连接尚未就绪，暂缓升级");
  }
  if (state.busy && !opts?.allowBusy) {
    const label = formatHostBusyReasons(state.busyReasons);
    const detail = label ? `（${label}）` : "";
    throw new HostBusyError(`当前有活跃任务或操控会话${detail}，已暂缓升级，请空闲后重试`);
  }
  return state;
}

const recordPath = (root: string) => join(root, ".hostd-watch.json");
const readyPath = (root: string, id: string) => join(root, `.hostd-watch-${id}.ready`);
export function readWatchdog(root: string): Ticket | undefined {
  try {
    const t = JSON.parse(readFileSync(recordPath(root), "utf8")) as Ticket;
    if (
      typeof t.id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(t.id) ||
      typeof t.deviceId !== "string" ||
      !t.deviceId ||
      !Number.isSafeInteger(t.oldPid) ||
      t.oldPid <= 0 ||
      !isValidReleaseVersion(t.from) ||
      !isValidReleaseVersion(t.to) ||
      !["armed", "healthy", "deferred", "rolled_back", "failed", "superseded"].includes(t.status) ||
      (t.watcherPid !== undefined && (!Number.isSafeInteger(t.watcherPid) || t.watcherPid <= 0)) ||
      (t.rollbackPid !== undefined &&
        (!Number.isSafeInteger(t.rollbackPid) || t.rollbackPid <= 0 || t.rollbackPid === t.oldPid)) ||
      (t.allowBusy !== undefined && typeof t.allowBusy !== "boolean") ||
      (t.settledAt !== undefined && (!Number.isSafeInteger(t.settledAt) || t.settledAt < 0)) ||
      t.current === t.next ||
      ![t.current, t.next].every(
        (path) => path === `releases/${basename(path)}` && isValidReleaseVersion(basename(path)),
      )
    )
      return;
    return t;
  } catch {
    return undefined;
  }
}

/** Read the same atomic record on the original process, its successor and a rollback.
 * The running release can differ from the current link during both switch directions. */
export function readHostdHandoff(root: string, deviceId: string, release: string): HostdUpdateReceipt | undefined {
  const t = readWatchdog(root);
  if (!t || t.deviceId !== deviceId || (release !== t.current && release !== t.next)) return;
  const status = t.status === "armed" && !processExists(t.watcherPid ?? t.oldPid) ? "failed" : t.status;
  const rollbackPending = !!t.rollbackPid && (status === "deferred" || status === "armed");
  return { id: t.id, fromVersion: t.from, toVersion: t.to, status, ...(rollbackPending ? { rollbackPending } : {}) };
}

/** A rollback can receive the same welcome before the supervisor confirms recovery. */
export function blocksAutomaticUpgrade(root: string, target: string, now = Date.now()): boolean {
  const previous = readWatchdog(root);
  if (!previous) return false;
  const current = linkTarget(root, "current");
  if (current !== previous.current && current !== previous.next) return false;
  if (previous.rollbackPid && previous.status === "deferred") return true;
  if (previous.status === "armed" && processExists(previous.watcherPid ?? previous.oldPid)) return true;
  if (previous.to !== target || previous.status === "deferred" || previous.status === "superseded") return false;
  // Transient `failed` tickets cool down after FAILED_WATCHDOG_COOLDOWN_MS when timestamped;
  // `rolled_back` tickets remain permanently blocked for automatic mode (manual `force: true` can still override).
  if (
    previous.status === "failed" &&
    typeof previous.settledAt === "number" &&
    now - previous.settledAt >= FAILED_WATCHDOG_COOLDOWN_MS
  ) {
    return false;
  }
  return true;
}

/**
 * Clears ONLY a stale transient `failed` watchdog block when a human explicitly re-enables
 * auto-update, so a network/restart hiccup never permanently bricks auto-updates.
 * NEVER touches `rolled_back` (a bad release that failed health checks must stay blocked in automatic mode),
 * an active `armed` watcher, or a pending rollback (`rollbackPid`).
 */
export function supersedeTransientFailedWatchdogBlock(root: string): boolean {
  try {
    return withUpdateLock(root, () => {
      const previous = readWatchdog(root);
      if (!previous) return false;
      if (previous.rollbackPid) return false;
      if (previous.status === "armed" && processExists(previous.watcherPid ?? previous.oldPid)) return false;
      if (previous.status !== "failed") return false;
      writeTicket(root, { ...previous, status: "superseded" });
      return true;
    });
  } catch {
    return false;
  }
}

function publishReady(root: string, id: string): void {
  const ready = readyPath(root, id);
  const tmp = `${ready}.${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify({ id, pid: process.pid }), { flag: "wx", mode: 0o600 });
    renameSync(tmp, ready);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function confirmWatchdog(root: string, ticket: Ticket): void {
  const live = readWatchdog(root);
  if (
    live?.id !== ticket.id ||
    live.status !== "armed" ||
    !ticket.watcherPid ||
    live.watcherPid !== ticket.watcherPid ||
    !processExists(ticket.watcherPid)
  ) {
    throw new Error("hostd 升级看门狗已退出，保留原版本");
  }
}
function writeTicket(root: string, ticket: Ticket): void {
  const file = recordPath(root);
  const tmp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(ticket), { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function serviceLaunch(platform: NodeJS.Platform, id: string, args: string[]): string[] {
  if (platform === "linux")
    return [
      "systemd-run",
      "--user",
      "--quiet",
      "--collect",
      "--service-type=exec",
      `--unit=${label(id)}`,
      "--",
      ...args,
    ];
  if (platform === "darwin") return ["launchctl", "submit", "-l", label(id), "--", ...args];
  if (platform === "win32") return args;
  throw new Error("no supported service manager");
}

async function launchWatcher(id: string, script = fileURLToPath(new URL("./watchHostUpdate.ts", import.meta.url))): Promise<void> {
  const [exe, ...args] = serviceLaunch(process.platform, id, [process.execPath, "--no-warnings", script, id]);
  if (process.platform === "win32") {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exe!, args, { detached: true, windowsHide: true, stdio: "ignore", cwd: homedir() });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
    return;
  }
  // A detached child alone would still belong to the systemd service cgroup being restarted.
  await run(exe!, args, { timeout: HANDOFF_BUDGET_MS });
}

export async function armWatchdog(
  root: string,
  plan: ReleaseActivation,
  state: RuntimeHealth,
  hooks?: { id?: string; allowBusy?: boolean; launch?: (id: string, ready: () => void) => Promise<void> },
): Promise<Ticket> {
  if (
    plan.current !== state.release ||
    plan.from !== state.version ||
    !state.ok ||
    (state.busy && !hooks?.allowBusy) ||
    !state.relayReady
  ) {
    throw new Error("hostd 状态已变化，取消切换");
  }
  const prior = readWatchdog(root);
  if (prior?.status === "armed" && processExists(prior.watcherPid ?? prior.oldPid))
    throw new Error("hostd 上一次升级仍在验证");
  const id = hooks?.id ?? randomUUID();
  if (!/^[a-f0-9-]{36}$/.test(id) || prior?.id === id) throw new Error("hostd 升级回执编号无效或已使用");
  const ticket: Ticket = {
    ...plan,
    id,
    oldPid: state.pid,
    deviceId: state.deviceId,
    ...(hooks?.allowBusy ? { allowBusy: true } : {}),
    status: "armed",
  };
  const ready = readyPath(root, ticket.id);
  writeTicket(root, ticket);
  try {
    if (hooks?.launch) await hooks.launch(ticket.id, () => publishReady(root, ticket.id));
    else await launchWatcher(ticket.id);
    const end = performance.now() + HANDOFF_BUDGET_MS;
    while (!existsSync(ready) && performance.now() < end) await delay(READY_POLL_MS);
    const ack = existsSync(ready) && JSON.parse(readFileSync(ready, "utf8"));
    if (!ack || ack.id !== ticket.id || !processExists(ack.pid) || readWatchdog(root)?.id !== ticket.id) {
      throw new Error("hostd 升级看门狗未就绪，保留原版本");
    }
    ticket.watcherPid = ack.pid;
    writeTicket(root, ticket);
    return ticket;
  } catch (e) {
    if (readWatchdog(root)?.id === ticket.id) {
      if (prior) writeTicket(root, prior);
      else rmSync(recordPath(root), { force: true });
    }
    throw e;
  } finally {
    rmSync(ready, { force: true });
  }
}

export function healthy(
  state: RuntimeHealth | undefined,
  expected: Pick<Ticket, "oldPid" | "deviceId" | "next" | "to">,
): boolean {
  return (
    !!state &&
    state.ok === true &&
    state.relayReady === true &&
    state.deviceId === expected.deviceId &&
    state.version === expected.to &&
    state.release === expected.next &&
    Number.isSafeInteger(state.pid) &&
    state.pid > 0 &&
    state.pid !== expected.oldPid
  );
}

interface WatchDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  restart: (startOnly: boolean) => Promise<void>;
  owned: (pid: number) => Promise<boolean>;
  probe: () => Promise<RuntimeHealth>;
}

/** Never force a restart when no process responded. Start an inactive unit, leave a live unit alone. */
async function restartManaged(root: string, startOnly: boolean): Promise<void> {
  const opts = { timeout: RESTART_TIMEOUT_MS, windowsHide: true };
  if (process.platform === "darwin") {
    const activeLabel =
      HOST_LAUNCHD_LABELS.find((svc) => existsSync(join(homedir(), "Library", "LaunchAgents", `${svc}.plist`))) ??
      SERVICES.hostLaunchd;
    await run(
      "launchctl",
      ["kickstart", ...(startOnly ? [] : ["-k"]), `gui/${process.getuid!()}/${activeLabel}`],
      opts,
    );
  } else if (process.platform === "linux") {
    const unitBase = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
    const activeUnit = HOST_SYSTEMD_UNITS.find((u) => existsSync(join(unitBase, u))) ?? SERVICES.hostSystemd;
    await run("systemctl", ["--user", startOnly ? "start" : "restart", activeUnit], opts);
  } else if (process.platform === "win32") {
    // The existing supervisor follows current. Use the watchdog's known-good CLI to control it.
    if (!fileMentions(join(root, "bin", "hostd-start.js"), join(root, "current", "apps", "hostd", "src", "cli.ts"))) {
      throw new Error("service launcher changed");
    }
    await run(
      process.execPath,
      ["--no-warnings", join(APP_ROOT, "apps", "hostd", "src", "cli.ts"), "service", startOnly ? "start" : "restart"],
      opts,
    );
  } else throw new Error("unsupported service manager");
}

function finishTicket(root: string, ticket: Ticket, status: Status, rollbackPid?: number): Status {
  try {
    return withUpdateLock(root, () => {
      const live = readWatchdog(root);
      if (live?.id !== ticket.id || live.status !== "armed" || live.watcherPid !== ticket.watcherPid) return "superseded";
      const settledAt = status === "failed" || status === "rolled_back" || status === "healthy" ? Date.now() : undefined;
      writeTicket(root, { ...live, status, rollbackPid, ...(settledAt ? { settledAt } : {}) });
      return status;
    });
  } catch {
    return "superseded";
  }
}

function rollbackSelected(root: string, t: Ticket): boolean {
  return linkTarget(root, "current") === t.current && linkTarget(root, "previous") === t.next &&
    readVersion(join(root, t.current)) === t.from && readVersion(join(root, t.next)) === t.to;
}

/** Only the original release's transient service may take over a deferred rollback.
 * Claim under the install lock so a delayed launch cannot race a later upgrade. */
export function claimRollback(root: string, id: string): Ticket | undefined {
  return withUpdateLock(root, () => {
    const t = readWatchdog(root);
    if (t?.id !== id || t.status !== "deferred" || !t.rollbackPid || !rollbackSelected(root, t)) return;
    const claimed: Ticket = { ...t, status: "armed", watcherPid: process.pid };
    writeTicket(root, claimed);
    return claimed;
  });
}

/** The OS supervisor may already have started the restored release. Prove that exact
 * child is healthy, then settle the original ticket without launching another restart. */
export async function settleRecoveredRollback(
  root: string,
  id: string,
  pid: number,
  deps: Pick<WatchDeps, "probe" | "owned">,
): Promise<void> {
  const t = readWatchdog(root);
  if (t?.id !== id || t.status !== "deferred" || !t.rollbackPid || pid === t.rollbackPid || !rollbackSelected(root, t)) return;
  const expected = { ...t, next: t.current, to: t.from };
  const confirmed = async () => {
    const s = await deps.probe().catch(() => undefined);
    return s?.pid === pid && healthy(s, expected);
  };
  if (!(await confirmed()) || !(await deps.owned(pid)) || !(await confirmed())) return;
  withUpdateLock(root, () => {
    const live = readWatchdog(root);
    if (live?.id !== id || live.status !== "deferred" || live.rollbackPid !== t.rollbackPid ||
        live.deviceId !== t.deviceId || live.watcherPid !== t.watcherPid || !rollbackSelected(root, t)) return;
    writeTicket(root, { ...t, status: "rolled_back", rollbackPid: undefined });
  });
}

/** Called by the candidate's existing maintenance tick, including while the relay is down.
 * Recovery never downloads or activates another update, even after a policy change. */
export async function resumeRollback(root: string, deviceId: string, id: string): Promise<void> {
  const t = readWatchdog(root);
  if (t?.id !== id || t.deviceId !== deviceId || t.status !== "deferred" || !t.rollbackPid || !rollbackSelected(root, t)) return;
  const release = `releases/${basename(APP_ROOT)}`;
  if (t.current === release && t.from === VERSION) {
    return settleRecoveredRollback(root, id, process.pid, { probe, owned: (pid) => supervised(root, pid) });
  }
  if (t.rollbackPid !== process.pid || t.next !== release || t.to !== VERSION) return;
  if (t.watcherPid && processExists(t.watcherPid)) return;
  const script = join(root, t.current, "apps", "hostd", "src", "watchHostUpdate.ts");
  await launchWatcher(t.id, script);
  const end = performance.now() + HANDOFF_BUDGET_MS;
  while (performance.now() < end) {
    const live = readWatchdog(root);
    if (live?.id !== t.id || live.status !== "deferred" || live.watcherPid !== t.watcherPid) return;
    await delay(READY_POLL_MS);
  }
  throw new Error("未收到回滚看门狗的接管回执");
}

/** Only the owner of the ticket and the exact pair of active links may restart or roll back. */
export async function runWatchdog(root: string, ticket: Ticket, deps: WatchDeps): Promise<Status> {
  const owns = () => {
    const live = readWatchdog(root);
    return live?.id === ticket.id && live.status === "armed" && live.watcherPid === ticket.watcherPid;
  };
  const unchanged = (reverted: boolean) =>
    owns() &&
    linkTarget(root, "current") === (reverted ? ticket.current : ticket.next) &&
    linkTarget(root, "previous") === (reverted ? ticket.next : ticket.current);
  const finish = (status: Status) => finishTicket(root, ticket, status);
  const oldInstance = (s: RuntimeHealth) =>
    s.ok &&
    s.pid === ticket.oldPid &&
    s.deviceId === ticket.deviceId &&
    s.version === ticket.from &&
    s.release === ticket.current;
  const candidate = (s: RuntimeHealth) =>
    s.deviceId === ticket.deviceId && s.version === ticket.to && s.release === ticket.next && s.pid !== ticket.oldPid;
  const read = () => deps.probe().catch(() => undefined);
  const awaitHealth = async (reverted: boolean) => {
    const expected = reverted ? { ...ticket, next: ticket.current, to: ticket.from } : ticket;
    const end = deps.now() + HEALTH_BUDGET_MS;
    let interval = FIRST_PROBE_MS;
    while (unchanged(reverted) && deps.now() < end) {
      const state = await read();
      if (state && healthy(state, expected) && (await deps.owned(state.pid))) {
        const confirmed = await read();
        if (confirmed?.pid === state.pid && healthy(confirmed, expected)) return unchanged(reverted);
      }
      await deps.sleep(interval);
      interval = Math.min(interval * 2, PROBE_TIMEOUT_MS);
    }
    return false;
  };

  if (ticket.rollbackPid) {
    // The links already point back to the original release. Never swap them a second time.
    const expected = { ...ticket, next: ticket.current, to: ticket.from };
    const sameCandidate = (s?: RuntimeHealth): s is RuntimeHealth =>
      !!s?.ok && s.pid === ticket.rollbackPid && candidate(s);
    if (!unchanged(true) || !rollbackSelected(root, ticket)) return "superseded";
    const before = await read();
    if (healthy(before, expected)) return finish(await awaitHealth(true) ? "rolled_back" : "failed");
    if (!sameCandidate(before) || !(await deps.owned(before.pid))) return finish("failed");
    const live = await read();
    if (!unchanged(true) || !rollbackSelected(root, ticket)) return "superseded";
    if (healthy(live, expected)) return finish(await awaitHealth(true) ? "rolled_back" : "failed");
    if (!sameCandidate(live)) return finish("failed");
    if (live.busy) return finishTicket(root, ticket, "deferred", live.pid);
    try {
      await deps.restart(false);
    } catch {
      // The manager may report an error after starting the original version.
    }
    return finish(await awaitHealth(true) ? "rolled_back" : "failed");
  }

  await deps.sleep(RPC_FLUSH_MS);
  if (!unchanged(false)) return "superseded";
  const ignoreBusy = ticket.allowBusy === true;
  let before = await read();
  let restarted = false;
  let restartRejected = false;
  if (before && oldInstance(before) && before.relayReady && (ignoreBusy || !before.busy) && (await deps.owned(before.pid))) {
    // A new task may have arrived while the service manager answered the ownership probe.
    before = await read();
    if (before && oldInstance(before) && before.relayReady && (ignoreBusy || !before.busy) && unchanged(false)) {
      restarted = true;
      try {
        await deps.restart(false);
        if (await awaitHealth(false)) return finish("healthy");
      } catch {
        restartRejected = true;
      }
    }
  }
  // The original process might already have gone. Give its successor time to finish connecting.
  if (!restarted && (!before || !before.ok || candidate(before))) {
    if (await awaitHealth(false)) return finish("healthy");
  }
  if (!unchanged(false)) return "superseded";
  const observed = await read();
  const owned = !!observed && (oldInstance(observed) || candidate(observed)) && (await deps.owned(observed.pid));
  // Ownership is asynchronous. Only the *same* process, re-read after the manager answered,
  // may be forcibly restarted. A failed re-read is not evidence that the process stopped.
  const last = owned ? await read() : observed;
  const sameProcess =
    owned &&
    !!last?.ok &&
    last.pid === observed.pid &&
    last.deviceId === observed.deviceId &&
    last.version === observed.version &&
    last.release === observed.release;
  if (!restartRejected && sameProcess && healthy(last, ticket) && unchanged(false)) return finish("healthy");
  try {
    rollback({
      service: "host",
      layout: { root },
      restart: false,
      log: () => {},
      expected: {
        current: ticket.next,
        previous: ticket.current,
        owned: () => owns() && readVersion(join(root, ticket.current)) === ticket.from,
      },
    });
  } catch {
    return unchanged(false) ? finish("failed") : "superseded";
  }
  if (!unchanged(true)) return "superseded";
  if (observed && !sameProcess) return finish("failed");
  if (last?.busy && candidate(last)) return finishTicket(root, ticket, "deferred", last.pid);
  if ((!ignoreBusy && last?.busy) || (!restarted && last && oldInstance(last))) return finish("deferred");
  try {
    await deps.restart(!last);
  } catch {
    /* an OS restart may already have brought the previous release online */
  }
  const recovered = await awaitHealth(true);
  if (!unchanged(true)) return "superseded";
  return finish(recovered ? "rolled_back" : "failed");
}

/** Entrypoint for a single transient service, launched from the previous release. */
export async function watchHostUpdate(id: string): Promise<void> {
  if (!/^[a-f0-9-]{36}$/.test(id)) return;
  try {
    const { root } = findLayout();
    const ticket = readWatchdog(root);
    if (
      !ticket ||
      ticket.id !== id ||
      ticket.current !== `releases/${basename(APP_ROOT)}` ||
      ticket.from !== VERSION
    )
      return;
    const deps: WatchDeps = {
      now: () => performance.now(),
      sleep: (ms) => delay(ms),
      probe,
      owned: (pid) => supervised(root, pid),
      restart: (startOnly) => restartManaged(root, startOnly),
    };
    if (ticket.rollbackPid) {
      const claimed = claimRollback(root, id);
      if (claimed) await runWatchdog(root, claimed, deps);
      return;
    }
    if (ticket.status !== "armed") return;
    // Transient services can inherit a different HOME or XDG namespace. Verify the endpoint first.
    const before = await probe();
    if (
      !before?.ok ||
      (before.busy && !ticket.allowBusy) ||
      !before.relayReady ||
      before.deviceId !== ticket.deviceId ||
      before.pid !== ticket.oldPid ||
      before.version !== ticket.from ||
      before.release !== ticket.current ||
      !(await supervised(root, before.pid))
    )
      return;
    if (readWatchdog(root)?.id !== id) return;
    publishReady(root, id);
    const end = performance.now() + HANDOFF_BUDGET_MS;
    let live = readWatchdog(root);
    while (live?.id === id && !live.watcherPid && performance.now() < end) {
      await delay(READY_POLL_MS);
      live = readWatchdog(root);
    }
    if (live?.id !== id || live.watcherPid !== process.pid) return;
    // Once acknowledged, wait for the installer to finish pruning without an arbitrary time limit.
    // A killed installer leaves a PID-owned lock that the next lock holder can safely reclaim.
    while (existsSync(join(root, ".update.lock")) && processExists(ticket.oldPid)) {
      if (readWatchdog(root)?.id !== id) return;
      await delay(FIRST_PROBE_MS);
    }
    if (linkTarget(root, "current") !== ticket.next) {
      finishTicket(root, live, "failed");
      return;
    }
    await runWatchdog(root, live, deps);
  } finally {
    if (process.platform === "darwin")
      await run("launchctl", ["remove", label(id)], { timeout: PROBE_TIMEOUT_MS }).catch(() => {});
  }
}
