/**
 * Cross-server migration compatibility probing, structured RPC error classification,
 * legacy `hostd` remote self-upgrade orchestration (`tools.update` -> auto `host.migrateServer`),
 * target-server post-cutover verification, and copyable CLI reconnect fallback.
 *
 * Extracted as a cohesive module (`<= 800` lines) to keep `serverProfiles.ts` slim and
 * enforce Shift-Left invariants without unjustified hardcoding.
 */
import {
  HOST_MIGRATE_CLIENT_TIMEOUT_MS,
  MIN_HOST_MIGRATION_VERSION,
  classifyHostMigrationSupport,
  classifyMigrationFailure,
  classifyRelayWorkspaceMigrationSupport,
  type Device,
  type HostMigrateServerParams,
  type HostMigrateServerResult,
  type HostMigrationSupport,
  type MigrationFailureKind,
} from "@herdr-pocket/protocol";
import { normalizeServer, resolveAsyncWsConnectPlan, restRequest, rpcCall } from "./relay";
import { liveStore, settingsStore } from "./store";

/** Timeout for `GET /v1/health` pre-flight capability probe against the source server. */
export const SOURCE_HEALTH_PROBE_TIMEOUT_MS = 6_000;
/** Initial wait window passed to legacy `hostd` `tools.update` so it returns promptly with job state. */
export const LEGACY_HOSTD_UPGRADE_WAIT_MS = 3_000;
/** RPC timeout for dispatching `tools.update` over the source server WebSocket. */
export const LEGACY_HOSTD_UPGRADE_RPC_TIMEOUT_MS = 20_000;
/** Interval between source-server `/v1/devices` polls while waiting for upgraded `hostd` to reconnect. */
export const LEGACY_HOSTD_UPGRADE_POLL_INTERVAL_MS = 2_500;
/** Total deadline waiting for an upgraded `hostd` to return online at `>= MIN_HOST_MIGRATION_VERSION`. */
export const LEGACY_HOSTD_UPGRADE_MAX_WAIT_MS = 120_000;
/** Number of target-server `/v1/devices` confirmation polls after an unverified transport drop. */
export const TARGET_ARRIVAL_CONFIRM_ATTEMPTS = 2;
/** Delay between consecutive target-server arrival verification polls (ms). */
export const TARGET_ARRIVAL_CONFIRM_INTERVAL_MS = 1_200;

export interface SourceMigrationCapabilities {
  relayVersion?: string;
  workspaceSupport: HostMigrationSupport;
  hosts: Array<{
    id: string;
    name: string;
    platform?: string;
    online: boolean;
    version?: string;
    capabilities?: Device["capabilities"];
    lastSeenAt: number;
  }>;
}

export class MigrationRpcError extends Error {
  readonly code?: string;
  readonly failureKind: MigrationFailureKind;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "MigrationRpcError";
    this.code = code;
    this.failureKind = classifyMigrationFailure(code, message);
  }
}

export type RemoteSourceRpcInvoker = <T = unknown>(
  sourceServer: string,
  sourceToken: string,
  hostId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<T>;

let customSourceRpcInvoker: RemoteSourceRpcInvoker | null = null;
export function setRemoteSourceRpcInvokerForTest(fn: RemoteSourceRpcInvoker | null): void {
  customSourceRpcInvoker = fn;
}

/** Sends a single RPC to `hostId` on `sourceServer` (reusing active socket or opening a short-lived WS), preserving `error.code`. */
export async function invokeRemoteSourceHostRpc<T = unknown>(
  sourceServerInput: string,
  sourceToken: string,
  hostId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = HOST_MIGRATE_CLIENT_TIMEOUT_MS,
): Promise<T> {
  const sourceServer = normalizeServer(sourceServerInput);
  if (customSourceRpcInvoker) {
    return customSourceRpcInvoker<T>(sourceServer, sourceToken, hostId, method, params, timeoutMs);
  }
  if (normalizeServer(settingsStore.get().server ?? "") === sourceServer && liveStore.get().link === "online") {
    try {
      return (await rpcCall(hostId, method as never, params as never, timeoutMs)) as T;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      throw new MigrationRpcError(msg, code);
    }
  }
  const plan = await resolveAsyncWsConnectPlan(sourceServer, "/v1/ws", sourceToken, "ws");
  if (plan.unauthorized) {
    throw new MigrationRpcError("源服务器凭证已失效，请重新登录或配对源服务器", "unauthorized");
  }
  const reqId = `mig-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let sent = false;
    const ws = plan.protocols?.length ? new WebSocket(plan.url, plan.protocols) : new WebSocket(plan.url);
    const done = (err?: Error, res?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(res!);
    };
    const timer = setTimeout(() => done(new MigrationRpcError("源服务器迁移指令超时", "timeout")), timeoutMs);
    ws.onmessage = (ev) => {
      try {
        const f = JSON.parse(String(ev.data)) as {
          type?: string;
          id?: string;
          result?: T;
          error?: { code?: string; message?: string };
        };
        if (f.type === "welcome" && !sent) {
          sent = true;
          ws.send(JSON.stringify({ type: "rpc", id: reqId, to: hostId, method, params }));
          return;
        }
        if (f.type === "error") {
          done(new MigrationRpcError(f.error?.message || "源服务器拒绝执行迁移指令", f.error?.code || "forbidden"));
          return;
        }
        if (f.type === "rpc_result" && f.id === reqId) {
          if (f.error) {
            done(new MigrationRpcError(f.error.message || "远端主机迁移失败", f.error.code));
          } else {
            done(undefined, f.result as T);
          }
        }
      } catch { /* wait for valid frame */ }
    };
    ws.onerror = () => done(new MigrationRpcError("无法连接源服务器下发迁移指令", "network_error"));
    ws.onclose = () => done(new MigrationRpcError("源服务器连接中断，迁移结果未确认", "transport_closed"));
  });
}

/** Converts any migration RPC/transport error into clear, actionable Chinese copy (never leaks raw English RPC errors). */
export function formatMigrationErrorForUser(err: unknown, hostVersion?: string | null): string {
  const code = err instanceof MigrationRpcError ? err.code : (err as { code?: string } | null)?.code;
  const rawMessage = err instanceof Error ? err.message : String(err ?? "");
  const kind = err instanceof MigrationRpcError ? err.failureKind : classifyMigrationFailure(code, rawMessage);
  if (kind === "unsupported_host") {
    const verText = hostVersion?.trim() ? `（当前 ${hostVersion.trim()}）` : "";
    return `该电脑端 hostd 版本较旧${verText}，暂不支持远程换服，需升级至 ${MIN_HOST_MIGRATION_VERSION} 或以上。请点击「一键升级并迁入」或复制手动重连命令。`;
  }
  if (kind === "rolled_back") {
    return rawMessage && /[\u4e00-\u9fa5]/.test(rawMessage)
      ? rawMessage
      : "切换目标服务器校验未通过，电脑已自动回滚并保持在原服务器在线。";
  }
  if (kind === "unverified_transport") {
    return "源服务器连接中断或超时，未能收到回执；请刷新确认电脑是否已在目标服务器上线。";
  }
  if (/unknown\s+method|unsupported|bad_request|internal\s+error/i.test(rawMessage) && !/[\u4e00-\u9fa5]/.test(rawMessage)) {
    return "远端主机拒绝或无法完成迁入，请先升级电脑端 hostd 或使用手动重连命令。";
  }
  return rawMessage || "迁入失败，请稍后重试或使用手动重连命令。";
}

/** Builds an authentic CLI reconnect command (`hrp up`) using a freshly minted target host invite link/code. */
export function buildManualHostReconnectCommand(targetServer: string, pair: { code: string; link?: string }): string {
  const cleanLink = pair.link?.trim();
  if (cleanLink) return `hrp up ${cleanLink}`;
  const cleanTarget = normalizeServer(targetServer);
  return `hrp up --server ${cleanTarget} --code ${pair.code.trim()}`;
}

/** Queries source `/v1/health` to determine Relay version & workspace export compatibility without throwing. */
export async function probeSourceRelayHealth(
  sourceServerInput: string,
  sourceToken: string,
): Promise<{ relayVersion?: string; workspaceSupport: HostMigrationSupport }> {
  const sourceServer = normalizeServer(sourceServerInput);
  try {
    const health = await restRequest<{ version?: string }>(sourceServer, "/v1/health", {
      token: sourceToken,
      timeoutMs: SOURCE_HEALTH_PROBE_TIMEOUT_MS,
    });
    const relayVersion = typeof health?.version === "string" && health.version.trim() ? health.version.trim() : undefined;
    return {
      relayVersion,
      workspaceSupport: classifyRelayWorkspaceMigrationSupport(relayVersion),
    };
  } catch {
    return { workspaceSupport: "unknown" };
  }
}

/**
 * After an `unverified_transport` drop/timeout, inspects `targetServer`'s `/v1/devices`
 * to confirm whether the host actually completed cutover and came online on the target.
 */
export async function verifyHostArrivedOnTarget(
  targetServerInput: string,
  targetToken: string,
  host: { id: string; name: string; platform?: string },
  opts?: { attempts?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<boolean> {
  const targetServer = normalizeServer(targetServerInput);
  const attempts = Math.max(1, opts?.attempts ?? TARGET_ARRIVAL_CONFIRM_ATTEMPTS);
  const intervalMs = opts?.intervalMs ?? TARGET_ARRIVAL_CONFIRM_INTERVAL_MS;
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await restRequest<{ devices?: Device[] }>(targetServer, "/v1/devices", {
        token: targetToken,
        timeoutMs: SOURCE_HEALTH_PROBE_TIMEOUT_MS,
      });
      const devices = Array.isArray(res?.devices) ? res.devices : [];
      const found = devices.some(
        (d) =>
          d.kind === "host" &&
          d.online &&
          (d.id === host.id ||
            (d.name === host.name && (!host.platform || !d.platform || d.platform === host.platform))),
      );
      if (found) return true;
    } catch {
      // retry next attempt
    }
    if (i + 1 < attempts && intervalMs > 0) await sleep(intervalMs);
  }
  return false;
}

export interface UpgradeAndMigrateHostOptions {
  sourceServer: string;
  sourceToken: string;
  targetServer: string;
  targetToken: string;
  targetLabel?: string;
  host: {
    id: string;
    name: string;
    platform?: string;
    online: boolean;
    version?: string;
    capabilities?: Device["capabilities"];
    lastSeenAt: number;
  };
  fetchHosts: (sourceServer: string, sourceToken: string) => Promise<SourceMigrationCapabilities["hosts"]>;
  migrateSingleHost: (
    host: SourceMigrationCapabilities["hosts"][number],
  ) => Promise<{ migrated: number; failed: number; result?: HostMigrateServerResult }>;
  onProgress?: (phase: "upgrading" | "waiting_reconnect" | "migrating" | "done" | "failed", detail: string) => void;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Orchestrates 1-click legacy `hostd` self-upgrade over the source server WS (`tools.update`),
 * waits for the host to reconnect with `>= MIN_HOST_MIGRATION_VERSION` / `capabilities.serverMigration`,
 * and automatically resumes atomic `host.migrateServer` cutover.
 */
export async function upgradeLegacySourceHostAndMigrate(
  opts: UpgradeAndMigrateHostOptions,
): Promise<{ ok: true; upgradedVersion?: string } | { ok: false; error: string }> {
  const pollIntervalMs = opts.pollIntervalMs ?? LEGACY_HOSTD_UPGRADE_POLL_INTERVAL_MS;
  const maxWaitMs = opts.maxWaitMs ?? LEGACY_HOSTD_UPGRADE_MAX_WAIT_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? (() => Date.now());

  opts.onProgress?.("upgrading", "正在通过来源服务器向电脑下发 hostd 升级指令…");
  let updateResult: Record<string, unknown> | null = null;
  try {
    updateResult = await invokeRemoteSourceHostRpc<Record<string, unknown>>(
      opts.sourceServer,
      opts.sourceToken,
      opts.host.id,
      "tools.update",
      { targets: ["hostd"], waitMs: LEGACY_HOSTD_UPGRADE_WAIT_MS },
      LEGACY_HOSTD_UPGRADE_RPC_TIMEOUT_MS,
    );
  } catch (err) {
    const msg = `远程升级 hostd 失败：${formatMigrationErrorForUser(err, opts.host.version)}`;
    opts.onProgress?.("failed", msg);
    return { ok: false, error: msg };
  }

  const updateError = typeof updateResult?.error === "string" && updateResult.error.trim() ? updateResult.error.trim() : "";
  if (updateResult?.ok === false && updateError && !updateResult?.running) {
    const msg = `该电脑未能自动升级 hostd（${updateError}），请改用「复制手动重连命令」。`;
    opts.onProgress?.("failed", msg);
    return { ok: false, error: msg };
  }

  opts.onProgress?.("waiting_reconnect", `已下发升级指令，正在等待 ${opts.host.name} 升至 ${MIN_HOST_MIGRATION_VERSION}+ 并重新上线…`);
  const deadline = now() + maxWaitMs;
  let upgradedHost: SourceMigrationCapabilities["hosts"][number] | null = null;
  while (now() <= deadline) {
    try {
      const freshHosts = await opts.fetchHosts(opts.sourceServer, opts.sourceToken);
      const match = freshHosts.find((h) => h.id === opts.host.id);
      if (match && match.online && classifyHostMigrationSupport(match) === "supported") {
        upgradedHost = match;
        break;
      }
    } catch {
      // ignore transient source poll error during host restart
    }
    if (now() + pollIntervalMs > deadline) break;
    await sleep(pollIntervalMs);
  }

  if (!upgradedHost) {
    const msg = `等待 ${opts.host.name} 完成升级超时，请刷新确认其版本或使用「复制手动重连命令」。`;
    opts.onProgress?.("failed", msg);
    return { ok: false, error: msg };
  }

  opts.onProgress?.("migrating", `电脑端已升级至 ${upgradedHost.version ?? MIN_HOST_MIGRATION_VERSION}，正在自动无感迁入…`);
  const res = await opts.migrateSingleHost(upgradedHost);
  if (res.migrated > 0) {
    opts.onProgress?.("done", "已完成升级并无感迁入目标服务器");
    return { ok: true, upgradedVersion: upgradedHost.version };
  }
  const msg = "电脑端升级完成，但自动迁入未成功，请重试或复制手动重连命令。";
  opts.onProgress?.("failed", msg);
  return { ok: false, error: msg };
}
