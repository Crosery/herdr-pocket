/**
 * Zero-interruption atomic host server migration with preflight health checks,
 * live WebSocket welcome verification, 0600+fdatasync dual-backup persistence,
 * and automatic rollback on cutover failure.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fdatasyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, platform } from "node:os";
import { dirname } from "node:path";
import { WebSocket } from "ws";
import {
  clampHostMigrateVerifyTimeoutMs,
  isPairCode,
  normalizeMigrationTargetServerUrl,
  type HostMigrateServerParams,
  type HostMigrateServerResult,
  type PairResponse,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { CONFIG_PATH, type HostConfig } from "./config.ts";
import { RpcFailure } from "./sessionRpc.ts";

export const PREV_SERVER_BACKUP_SUFFIX = ".prev-server.bak" as const;
const PREFLIGHT_MAX_MS = 6_000;

export function backupConfigPath(configPath = CONFIG_PATH): string {
  return `${configPath}${PREV_SERVER_BACKUP_SUFFIX}`;
}

/** Atomically writes JSON with strict `0600` owner-only permissions and `fdatasync` before rename. */
export function atomicWriteSecretJson(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${randomUUID()}`;
  const encoded = `${JSON.stringify(payload, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, encoded, "utf8");
    fdatasyncSync(fd);
    closeSync(fd);
    fd = null;
    try { chmodSync(tmp, 0o600); } catch { /* Windows lacks POSIX chmod */ }
    renameSync(tmp, filePath);
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
    rmSync(tmp, { force: true });
  }
}

function readBackupConfig(filePath: string): HostConfig | null {
  if (!existsSync(filePath)) return null;
  try {
    const p = JSON.parse(readFileSync(filePath, "utf8")) as Partial<HostConfig>;
    return typeof p.server === "string" && typeof p.token === "string" && typeof p.deviceId === "string"
      ? (p as HostConfig)
      : null;
  } catch {
    return null;
  }
}

export async function preflightTargetHealth(
  targetServer: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const budget = Math.min(timeoutMs, PREFLIGHT_MAX_MS);
  let lastReason = "目标服务器无响应";
  for (const [idx, path] of (["/v1/health", "/health"] as const).entries()) {
    try {
      const res = await fetchImpl(`${targetServer}${path}`, { method: "GET", signal: AbortSignal.timeout(budget), redirect: "error" });
      if (res.status === 404 && idx === 0) continue;
      if (!res.ok) { lastReason = `健康检查返回 HTTP ${res.status}`; break; }
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (data && typeof data === "object" && data.ok === false) { lastReason = "目标服务器报告不可用"; break; }
      return;
    } catch (err) { lastReason = err instanceof Error ? err.message : String(err); break; }
  }
  throw new RpcFailure("offline", `目标服务器预检失败（未修改本机配置）：${lastReason}`);
}

export async function pairHostOnTargetServer(
  targetServer: string,
  pairCode: string,
  hostName: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<PairResponse> {
  let res: Response;
  try {
    res = await fetchImpl(`${targetServer}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: pairCode, name: hostName.trim() || hostname() || "host", kind: "host", platform: platform(), via: "server-migration" }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (err) {
    throw new RpcFailure("offline", `连接目标服务器配对接口失败（未修改本机配置）：${err instanceof Error ? err.message : String(err)}`);
  }
  const body = (await res.json().catch(() => null)) as (PairResponse & { error?: { message?: string } }) | null;
  if (!res.ok) {
    const serverMsg = typeof body?.error?.message === "string" ? body.error.message : `HTTP ${res.status}`;
    const code = res.status === 401 ? "unauthorized" : res.status === 403 || res.status === 429 ? "forbidden" : "bad_request";
    throw new RpcFailure(code, `目标服务器配对失败（未修改本机配置）：${serverMsg}`);
  }
  if (!body || typeof body.token !== "string" || !body.token.trim() || body.device?.kind !== "host" || !body.device.id?.trim()) {
    throw new RpcFailure("internal", "目标服务器返回的配对凭证格式无效（未修改本机配置）");
  }
  return body;
}

export async function verifyTargetRelayWelcome(
  targetServer: string,
  token: string,
  expectedDeviceId: string,
  timeoutMs: number,
): Promise<void> {
  const wsUrl = `${targetServer.replace(/^http/i, "ws").replace(/\/+$/, "")}/v1/ws`;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: timeoutMs });
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (ws.readyState === WebSocket.OPEN) ws.close(1000, "migration-probe"); else ws.terminate(); } catch { /* ignore */ }
      if (err) reject(err); else resolve();
    };
    const timer = setTimeout(() => finish(new Error("目标服务器 WebSocket 握手验活超时")), timeoutMs);
    timer.unref?.();
    ws.on("message", (raw) => {
      try {
        const frame = JSON.parse(raw.toString()) as ServerFrame;
        if (frame?.type === "welcome" && frame.device?.kind === "host" && (!expectedDeviceId || frame.device.id === expectedDeviceId)) finish();
      } catch { /* wait for welcome */ }
    });
    ws.on("unexpected-response", (_req, res) => finish(new Error(`目标服务器 WebSocket 返回 HTTP ${res.statusCode ?? 0}`)));
    ws.on("error", (err) => finish(new Error(`目标服务器 WebSocket 建连失败：${err.message}`)));
    ws.on("close", (code) => finish(new Error(`目标服务器在 welcome 握手前关闭连接（code=${code}）`)));
  });
}

export interface WelcomeWaiter {
  ws: WebSocket;
  resolve: () => void;
  reject: (err: Error) => void;
}

export interface HostRelayCutoverBridge {
  getWs: () => WebSocket | null;
  getWelcomed: () => WebSocket | null;
  setWs: (ws: WebSocket | null, welcomed: WebSocket | null) => void;
  setMigrating: (v: boolean) => void;
  setWaiter: (w: WelcomeWaiter | null) => void;
  applyConfig: (cfg: HostConfig) => void;
  connect: () => void;
  publishNow: () => void;
  publishBootstrap: () => void;
  detachSocket: (ws: WebSocket) => void;
}

export function createHostRelayCutoverHandlers(
  bridge: HostRelayCutoverBridge,
): Pick<ServerMigrationDeps, "cutoverRelay" | "rollbackRelay"> {
  let prevWs: WebSocket | null = null;
  let prevWelcomed: WebSocket | null = null;

  const awaitCurrentWelcome = (timeoutMs: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const ws = bridge.getWs();
      if (!ws) { reject(new Error("未能建立目标服务器连接")); return; }
      if (bridge.getWelcomed() === ws) { resolve(); return; }
      const timer = setTimeout(() => { bridge.setWaiter(null); reject(new Error("切换后等待目标服务器 welcome 超时")); }, timeoutMs);
      timer.unref?.();
      bridge.setWaiter({ ws, resolve: () => { clearTimeout(timer); resolve(); }, reject: (err) => { clearTimeout(timer); reject(err); } });
    });

  return {
    async cutoverRelay(nextConfig, timeoutMs) {
      prevWs = bridge.getWs();
      prevWelcomed = bridge.getWelcomed();
      bridge.setMigrating(true);
      bridge.setWs(null, null);
      bridge.applyConfig(nextConfig);
      bridge.connect();
      try {
        await awaitCurrentWelcome(timeoutMs);
        bridge.setMigrating(false);
        bridge.publishBootstrap();
        const old = prevWs;
        prevWs = null;
        prevWelcomed = null;
        if (old) {
          // The migration RPC replies through the captured old socket when this
          // promise chain resolves. Retire inbound work now, then queue a normal
          // close *after* that reply instead of guessing when TCP has drained.
          old.removeAllListeners("message");
          setImmediate(() => {
            if (old.readyState !== WebSocket.OPEN) return bridge.detachSocket(old);
            try { old.close(1000, "migration-complete"); }
            catch { bridge.detachSocket(old); }
          });
        }
      } catch (err) {
        const failed = bridge.getWs();
        bridge.setWs(null, null);
        if (failed) bridge.detachSocket(failed);
        throw err;
      }
    },
    async rollbackRelay(restoredConfig, timeoutMs) {
      const old = prevWs;
      const oldWelcomed = prevWelcomed;
      prevWs = null;
      prevWelcomed = null;
      bridge.applyConfig(restoredConfig);
      if (old && old.readyState === WebSocket.OPEN) {
        bridge.setMigrating(false);
        bridge.setWs(old, oldWelcomed === old ? old : null);
        bridge.publishNow();
        bridge.publishBootstrap();
        return;
      }
      if (old) bridge.detachSocket(old);
      bridge.setMigrating(false);
      bridge.connect();
      await awaitCurrentWelcome(timeoutMs).catch(() => undefined);
      bridge.publishBootstrap();
    },
  };
}

export interface ServerMigrationDeps {
  authorize: (from: string) => void;
  getConfig: () => HostConfig;
  getConfigPath: () => string;
  getPreservedAgentCount: () => number;
  cutoverRelay: (nextConfig: HostConfig, timeoutMs: number) => Promise<void>;
  rollbackRelay: (previousConfig: HostConfig, timeoutMs: number) => Promise<void>;
  log?: (msg: string) => void;
  fetchImpl?: typeof fetch;
  verifyWsImpl?: typeof verifyTargetRelayWelcome;
}

export class ServerMigrationManager {
  private readonly deps: ServerMigrationDeps;
  private inFlight = false;

  constructor(deps: ServerMigrationDeps) {
    this.deps = deps;
  }

  async migrate(params: HostMigrateServerParams, from: string): Promise<HostMigrateServerResult> {
    this.deps.authorize(from);
    if (this.inFlight) throw new RpcFailure("conflict", "已有服务器迁移正在进行中，请等待当前操作完成");
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new RpcFailure("bad_request", "缺少服务器迁移参数");

    const rawTarget = typeof params.targetServer === "string" ? params.targetServer.trim() : "";
    const targetServer = normalizeMigrationTargetServerUrl(rawTarget);
    if (!targetServer) {
      const plainRemoteHttp = /^http:\/\//i.test(rawTarget);
      throw new RpcFailure(
        plainRemoteHttp ? "forbidden" : "bad_request",
        plainRemoteHttp ? "远端服务器迁移必须使用 HTTPS 地址（仅本机 localhost / 127.0.0.1 允许 HTTP）" : "目标服务器地址格式无效",
      );
    }
    const pairCode = typeof params.pairCode === "string" ? params.pairCode.trim().toUpperCase() : "";
    if (!pairCode || !isPairCode(pairCode)) throw new RpcFailure("bad_request", "目标服务器配对码格式无效");

    const current = this.deps.getConfig();
    const currentNorm = normalizeMigrationTargetServerUrl(current.server) ?? current.server.trim().replace(/\/+$/, "");
    if (currentNorm && currentNorm === targetServer) throw new RpcFailure("conflict", "当前电脑已连接到目标服务器，无需重复迁移");

    const verifyTimeoutMs = clampHostMigrateVerifyTimeoutMs(params.verifyTimeoutMs);
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const verifyWs = this.deps.verifyWsImpl ?? verifyTargetRelayWelcome;

    this.inFlight = true;
    try {
      await preflightTargetHealth(targetServer, verifyTimeoutMs, fetchImpl);
      const paired = await pairHostOnTargetServer(targetServer, pairCode, current.name || hostname() || "host", verifyTimeoutMs, fetchImpl);
      try {
        await verifyWs(targetServer, paired.token, paired.device.id, verifyTimeoutMs);
      } catch (err) {
        throw new RpcFailure("offline", `目标服务器 WebSocket 验活失败（未修改本机配置）：${err instanceof Error ? err.message : String(err)}`);
      }

      const previousConfig: HostConfig = { ...current };
      const configPath = this.deps.getConfigPath();
      const bakPath = backupConfigPath(configPath);
      const nextConfig: HostConfig = {
        ...previousConfig,
        server: targetServer,
        token: paired.token,
        deviceId: paired.device.id,
        name: paired.device.name || previousConfig.name,
      };
      atomicWriteSecretJson(bakPath, previousConfig);
      atomicWriteSecretJson(configPath, nextConfig);

      try {
        await this.deps.cutoverRelay(nextConfig, verifyTimeoutMs);
      } catch (cutoverErr) {
        const restored = readBackupConfig(bakPath) ?? previousConfig;
        try { atomicWriteSecretJson(configPath, restored); } catch { /* fallback in-memory */ }
        await this.deps.rollbackRelay(restored, verifyTimeoutMs).catch(() => undefined);
        const detail = cutoverErr instanceof Error ? cutoverErr.message : String(cutoverErr);
        this.deps.log?.(`server migration cutover failed, rolled back to ${restored.server}: ${detail}`);
        throw new RpcFailure("internal", `切换目标服务器后建连校验失败，已自动回滚至原服务器：${detail}`);
      }

      const labelNote = params.targetLabel ? ` (${params.targetLabel})` : "";
      this.deps.log?.(`migrated host server ${previousConfig.server} -> ${targetServer}${labelNote}`);
      return { ok: true, previousServer: previousConfig.server, targetServer, previousDeviceId: previousConfig.deviceId, newDeviceId: nextConfig.deviceId, backupPath: bakPath, preservedAgents: this.deps.getPreservedAgentCount(), migratedAt: Date.now(), rolledBack: false };
    } finally { this.inFlight = false; }
  }
}
