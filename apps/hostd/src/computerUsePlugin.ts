/**
 * Resident loopback bridge (`~/.config/herdr-pocket/hostd-cu.json`, 0600, 24-byte Bearer)
 * and plugin facade for the optional `computer-use` plugin (`Daily-AC/opencu`, v0.9.2, MIT).
 *
 * Security invariant: the loopback HTTP bridge is the CLI/Agent channel and ALWAYS
 * forces `actor: "agent"`, refusing human-privileged operations (`takeover`, `resume`,
 * `stop`, `install`, `clear_stop`).
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import type { LogLevel, RpcError, RpcMethods, RpcResult } from "@herdr-pocket/protocol";
import { readClientConfig } from "@herdr-pocket/update";
import {
  ComputerUseEngine,
  MIN_CU_CALL_TIMEOUT_MS,
  type ComputerUseLogFn,
} from "./computerUseEngine.ts";
import {
  OPENCU_UPSTREAM,
  installOpenCuRuntime,
  listComputerUseDevices,
  runComputerUseDoctor,
  type ComputerUseRuntimeDeps,
} from "./computerUseRuntime.ts";
import { CONFIG_DIR } from "./config.ts";
import { clipChars, redactLine, type LogBuffer } from "./logbuf.ts";

export class ComputerUsePluginError extends Error {
  code: RpcError["code"];
  constructor(code: RpcError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface ComputerUsePluginOptions {
  configPath?: string;
  bridgePath?: string;
  enabledOverride?: boolean;
  engine?: ComputerUseEngine;
  inHostd?: boolean;
  runtimeDeps?: ComputerUseRuntimeDeps;
}

interface CuBridgeFileInfo {
  port: number;
  token: string;
  pid?: number;
  kind?: "hostd";
}

const DISABLED_MSG =
  "跨端桌面操控插件 (OpenCU) 默认关闭（零依赖模式）。如需启用，请在 设置 › 插件中心 开启「跨端桌面操控 (OpenCU)」，或运行 hrp config set plugins.computerUse true";

const HUMAN_ONLY_TOOLS = new Set([
  "takeover",
  "resume",
  "stop",
  "install",
  "clear_stop",
  "cu.takeover",
  "cu.resume",
  "cu.stop",
  "cu.install",
]);

export const HOSTD_CU_BRIDGE_FILE = join(CONFIG_DIR, "hostd-cu.json");

let sharedEngine: ComputerUseEngine | null = null;
let usedLocalFallback = false;
let residentServer: Server | null = null;
let residentBridgePath: string | null = null;
let residentBridgePid: number | null = null;
let residentBridgeLogger: ComputerUseLogFn | null = null;
let residentBridgeEngineWithAttachedLogger: ComputerUseEngine | null = null;

export function setComputerUsePluginLogger(fn: ComputerUseLogFn | null): void {
  residentBridgeLogger = fn;
}

const SENSITIVE_LOG_KEY_RE = /(token|secret|password|authorization|cookie|apikey|api_key|text|value)/i;

function sanitizeCuBridgeLogData(data?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!data) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    if (SENSITIVE_LOG_KEY_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = clipChars(redactLine(v), 240);
    } else {
      out[k] = v;
    }
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function classifyBridgeErrorCode(err: unknown): RpcError["code"] {
  if (err instanceof ComputerUsePluginError) return err.code;
  const code = (err as { code?: unknown })?.code;
  if (
    code === "bad_request" ||
    code === "not_found" ||
    code === "offline" ||
    code === "timeout" ||
    code === "forbidden" ||
    code === "unsupported" ||
    code === "internal"
  ) {
    return code;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/FORBIDDEN|仅人工|禁止/.test(msg)) return "forbidden";
  if (/不存在|未找到/.test(msg)) return "not_found";
  if (/超时|TIMEOUT/.test(msg)) return "timeout";
  return "bad_request";
}

export function getResidentComputerUseEngine(): ComputerUseEngine {
  sharedEngine ??= new ComputerUseEngine();
  return sharedEngine;
}

export function usedStandaloneComputerUseEngine(): boolean {
  return usedLocalFallback;
}

export function isResidentComputerUseBridgeRunning(): boolean {
  return Boolean(residentServer && residentBridgePath);
}

export function isComputerUseEnabled(opts?: ComputerUsePluginOptions): boolean {
  if (typeof opts?.enabledOverride === "boolean") return opts.enabledOverride;
  try {
    return Boolean(readClientConfig(opts?.configPath).config.plugins?.computerUse);
  } catch {
    return false;
  }
}

function readBridgeFile(bridgePath: string): CuBridgeFileInfo | null {
  if (!existsSync(bridgePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(bridgePath, "utf8")) as Partial<CuBridgeFileInfo>;
    const port = Number(raw.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (typeof raw.token !== "string" || !raw.token.trim()) return null;
    return {
      port,
      token: raw.token.trim(),
      pid: typeof raw.pid === "number" ? raw.pid : undefined,
      kind: raw.kind === "hostd" ? "hostd" : undefined,
    };
  } catch {
    return null;
  }
}

async function fetchCuBridge<T>(
  bridge: CuBridgeFileInfo,
  path: string,
  body?: unknown,
  timeoutMs = 20_000,
): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; code?: RpcError["code"] };
  if (!res.ok) {
    const code: RpcError["code"] =
      json?.code === "unsupported" ||
      json?.code === "forbidden" ||
      json?.code === "not_found" ||
      json?.code === "offline" ||
      json?.code === "timeout" ||
      json?.code === "internal"
        ? json.code
        : res.status === 403
          ? "forbidden"
          : res.status === 404
            ? "not_found"
            : "bad_request";
    throw new ComputerUsePluginError(code, json?.error || `Computer Use bridge HTTP ${res.status}`);
  }
  return json;
}

const MAX_BRIDGE_BODY_BYTES = 4 * 1024 * 1024;

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BRIDGE_BODY_BYTES) {
      throw new ComputerUsePluginError("bad_request", "请求体过大（上限 4 MB）");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new ComputerUsePluginError("bad_request", "请求体不是合法 JSON");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Starts the resident hostd Computer Use loopback bridge (`~/.config/herdr-pocket/hostd-cu.json`,
 * mode 0600, 24-byte random Bearer token). ALWAYS forces `actor: "agent"` on `/v1/cu/act`
 * so CLI/MCP callers can never spoof human `takeover`/`resume`/`stop`/`install`.
 */
export async function startResidentComputerUseBridge(
  engine: ComputerUseEngine,
  opts?: {
    configPath?: string;
    enabledOverride?: boolean;
    bridgePath?: string;
    runtimeDeps?: ComputerUseRuntimeDeps;
    onLog?: ComputerUseLogFn;
    logBuffer?: LogBuffer;
  },
): Promise<{ port: number; path: string; token: string }> {
  if (residentServer && residentBridgePath) {
    const addr = residentServer.address() as AddressInfo | null;
    const existing = readBridgeFile(residentBridgePath);
    if (addr?.port && existing?.token) {
      return { port: addr.port, path: residentBridgePath, token: existing.token };
    }
  }

  const token = randomBytes(24).toString("hex");
  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;

  const emitBridgeLog: ComputerUseLogFn = (level: LogLevel, kind: string, msg: string, data?: Record<string, unknown>) => {
    const safeMsg = clipChars(redactLine(msg.replace(/\s+/g, " ").trim()), 400);
    const safeData = sanitizeCuBridgeLogData(data);
    let handled = false;
    if (opts?.onLog) {
      opts.onLog(level, kind, safeMsg, safeData);
      handled = true;
    }
    if (opts?.logBuffer) {
      opts.logBuffer.push(level, kind, safeMsg, safeData);
      handled = true;
    }
    if (!handled && residentBridgeLogger) {
      residentBridgeLogger(level, kind, safeMsg, safeData);
    }
  };

  if (typeof engine.hasLogger === "function" && typeof engine.setLogger === "function" && !engine.hasLogger()) {
    engine.setLogger(emitBridgeLog);
    residentBridgeEngineWithAttachedLogger = engine;
  }

  const srv = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${token}`) {
        sendJson(res, 401, { code: "forbidden", error: "unauthorized" });
        return;
      }

      const rawUrl = req.url ?? "/";
      const [urlPath, queryStr] = rawUrl.split("?");
      const query = new URLSearchParams(queryStr ?? "");
      const enabled = isComputerUseEnabled({
        configPath: opts?.configPath,
        enabledOverride: opts?.enabledOverride,
      });

      if (req.method === "GET" && urlPath === "/v1/cu/status") {
        const includeDevices = query.get("includeDevices") === "1" || query.get("includeDevices") === "true";
        const status = await engine.getStatus({ enabled, includeDevices });
        sendJson(res, 200, status);
        return;
      }

      if (req.method === "GET" && urlPath === "/v1/cu/devices") {
        const devices = await listComputerUseDevices(opts?.runtimeDeps);
        sendJson(res, 200, devices);
        return;
      }

      if (req.method === "POST" && urlPath === "/v1/cu/doctor") {
        const body = await readJsonBody(req);
        const target = typeof body.target === "string" ? body.target : undefined;
        const doc = await runComputerUseDoctor({ target, enabled, deps: opts?.runtimeDeps });
        sendJson(res, 200, doc);
        return;
      }

      if (req.method === "POST" && urlPath === "/v1/cu/tools") {
        if (!enabled) {
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }
        const body = await readJsonBody(req);
        const out = await engine.listSessionTools({
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          target: typeof body.target === "string" ? body.target : undefined,
          agentKey: typeof body.agentKey === "string" ? body.agentKey : undefined,
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && urlPath === "/v1/cu/act") {
        const t0 = Date.now();
        const body = (await readJsonBody(req)) as unknown as RpcMethods["cu.act"]["params"];
        const tool = typeof body?.tool === "string" ? body.tool.trim() : "";

        if (!enabled) {
          emitBridgeLog("warn", "cu.bridge.act", `${tool || "unknown"} rejected (disabled)`, {
            tool,
            ms: Date.now() - t0,
            ok: false,
            code: "unsupported",
          });
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }

        if (!tool) {
          sendJson(res, 400, { code: "bad_request", error: "缺少 tool 参数" });
          return;
        }

        if (HUMAN_ONLY_TOOLS.has(tool.toLowerCase())) {
          emitBridgeLog("warn", "cu.bridge.act", `human-only tool ${tool} blocked on agent bridge`, {
            tool,
            ms: Date.now() - t0,
            ok: false,
            code: "forbidden",
          });
          sendJson(res, 403, {
            code: "forbidden",
            error: `操作 "${tool}" 仅限人工受信任通道执行，禁止通过 Agent 回环桥伪造`,
          });
          return;
        }

        // CRITICAL SECURITY INVARIANT: ALWAYS force actor="agent" regardless of request body!
        const out = await engine.act({
          ...body,
          tool,
          actor: "agent",
        });
        emitBridgeLog(out.ok ? "info" : "warn", "cu.bridge.act", `${tool} ${out.ok ? "ok" : out.errorCode || "error"}`, {
          tool,
          sessionId: out.sessionId,
          target: body.target || "host",
          ms: Date.now() - t0,
          ok: out.ok,
          code: out.errorCode || (out.ok ? "ok" : "error"),
        });
        sendJson(res, 200, out);
        return;
      }

      // Explicitly refuse any attempt to invoke human-only endpoints on the agent loopback bridge
      if (
        urlPath === "/v1/cu/takeover" ||
        urlPath === "/v1/cu/resume" ||
        urlPath === "/v1/cu/stop" ||
        urlPath === "/v1/cu/install"
      ) {
        sendJson(res, 403, {
          code: "forbidden",
          error: `端点 ${urlPath} 仅限人工受信任通道调用，禁止通过 Agent 回环桥执行`,
        });
        return;
      }

      sendJson(res, 404, { code: "not_found", error: `Unknown computer-use endpoint: ${urlPath}` });
    } catch (err) {
      const code = classifyBridgeErrorCode(err);
      const status = code === "forbidden" || code === "unsupported" ? 403 : code === "not_found" ? 404 : 400;
      sendJson(res, status, {
        code,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  await new Promise<void>((resolvePromise, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      srv.off("error", reject);
      resolvePromise();
    });
  });

  const port = (srv.address() as AddressInfo).port;
  mkdirSync(dirname(bridgePath), { recursive: true });
  writeFileSync(
    bridgePath,
    JSON.stringify({ port, token, pid: process.pid, kind: "hostd", upstream: OPENCU_UPSTREAM }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
  if (process.platform !== "win32") {
    try {
      chmodSync(bridgePath, 0o600);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }

  residentServer = srv;
  residentBridgePath = bridgePath;
  residentBridgePid = process.pid;
  return { port, path: bridgePath, token };
}

export async function stopResidentComputerUseBridge(): Promise<void> {
  const srv = residentServer;
  const path = residentBridgePath;
  const pid = residentBridgePid;
  const attached = residentBridgeEngineWithAttachedLogger;
  residentServer = null;
  residentBridgePath = null;
  residentBridgePid = null;
  residentBridgeEngineWithAttachedLogger = null;
  if (attached && typeof attached.setLogger === "function") {
    attached.setLogger(null);
  }
  if (srv) {
    await new Promise<void>((resolvePromise) => srv.close(() => resolvePromise()));
  }
  if (path && existsSync(path)) {
    try {
      const cur = readBridgeFile(path);
      if (!cur || !cur.pid || cur.pid === pid) {
        unlinkSync(path);
      }
    } catch {
      // ignore
    }
  }
}

export async function shutdownComputerUsePlugin(): Promise<void> {
  await stopResidentComputerUseBridge();
  if (sharedEngine) {
    const e = sharedEngine;
    sharedEngine = null;
    await e.shutdown();
  }
}

function getEngineForLocal(opts?: ComputerUsePluginOptions): ComputerUseEngine {
  if (opts?.engine) return opts.engine;
  if (!opts?.inHostd) usedLocalFallback = true;
  return getResidentComputerUseEngine();
}

export async function getComputerUseStatus(
  opts?: ComputerUsePluginOptions & { includeDevices?: boolean },
): Promise<RpcResult<"cu.status">> {
  const enabled = isComputerUseEnabled(opts);
  if (opts?.engine || opts?.inHostd) {
    return getEngineForLocal(opts).getStatus({ enabled, includeDevices: opts?.includeDevices });
  }

  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (bridge) {
    try {
      const qs = opts?.includeDevices ? "?includeDevices=1" : "";
      return await fetchCuBridge<RpcResult<"cu.status">>(bridge, `/v1/cu/status${qs}`, undefined, 6_000);
    } catch {
      // Fall through cleanly if bridge is stale or stopped
    }
  }

  return getEngineForLocal(opts).getStatus({ enabled, includeDevices: opts?.includeDevices });
}

export async function runComputerUseDoctorPlugin(
  params?: RpcMethods["cu.doctor"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.doctor">> {
  const enabled = isComputerUseEnabled(opts);
  if (opts?.engine || opts?.inHostd) {
    return runComputerUseDoctor({ target: params?.target, enabled, deps: opts?.runtimeDeps });
  }

  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (bridge) {
    try {
      return await fetchCuBridge<RpcResult<"cu.doctor">>(bridge, "/v1/cu/doctor", params ?? {}, 12_000);
    } catch {
      // Fall through cleanly
    }
  }

  return runComputerUseDoctor({ target: params?.target, enabled, deps: opts?.runtimeDeps });
}

export async function getComputerUseDevices(
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.devices">> {
  if (opts?.engine || opts?.inHostd) {
    return listComputerUseDevices(opts?.runtimeDeps);
  }
  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (bridge) {
    try {
      return await fetchCuBridge<RpcResult<"cu.devices">>(bridge, "/v1/cu/devices", undefined, 8_000);
    } catch {
      // Fall through cleanly
    }
  }
  return listComputerUseDevices(opts?.runtimeDeps);
}

export async function runComputerUseInstall(
  params: RpcMethods["cu.install"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.install">> {
  if (params.actor !== "user") {
    throw new ComputerUsePluginError("forbidden", "安装或更新 OpenCU 运行时仅限人工操作执行 (actor=user)");
  }
  try {
    return await installOpenCuRuntime(
      {
        version: params.version,
        force: params.force,
        includeAndroid: params.includeAndroid,
      },
      opts?.runtimeDeps,
    );
  } catch (err) {
    if (err instanceof ComputerUsePluginError) throw err;
    throw new ComputerUsePluginError("internal", err instanceof Error ? err.message : String(err));
  }
}

export async function runComputerUseAct(
  params: RpcMethods["cu.act"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.act">> {
  if (!isComputerUseEnabled(opts)) {
    throw new ComputerUsePluginError("unsupported", DISABLED_MSG);
  }

  if (opts?.engine || opts?.inHostd) {
    try {
      return await getEngineForLocal(opts).act(params);
    } catch (err) {
      throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err));
    }
  }

  const timeoutMs = Math.max(MIN_CU_CALL_TIMEOUT_MS + 10_000, (params.timeoutMs ?? MIN_CU_CALL_TIMEOUT_MS) + 10_000);
  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (bridge) {
    try {
      return await fetchCuBridge<RpcResult<"cu.act">>(bridge, "/v1/cu/act", params, timeoutMs);
    } catch (err) {
      if (err instanceof ComputerUsePluginError) throw err;
      // Connection refused / hostd stopped -> fall back to standalone local engine
    }
  }

  try {
    return await getEngineForLocal(opts).act({ ...params, actor: "agent" });
  } catch (err) {
    throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err));
  }
}

export async function listComputerUseTools(
  params?: { sessionId?: string; target?: string; agentKey?: string },
  opts?: ComputerUsePluginOptions,
): Promise<{ sessionId: string; instructions?: string; tools: Array<Record<string, unknown>> }> {
  if (!isComputerUseEnabled(opts)) {
    throw new ComputerUsePluginError("unsupported", DISABLED_MSG);
  }

  if (opts?.engine || opts?.inHostd) {
    return getEngineForLocal(opts).listSessionTools(params);
  }

  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (bridge) {
    try {
      return await fetchCuBridge<{ sessionId: string; instructions?: string; tools: Array<Record<string, unknown>> }>(
        bridge,
        "/v1/cu/tools",
        params ?? {},
        30_000,
      );
    } catch (err) {
      if (err instanceof ComputerUsePluginError) throw err;
    }
  }

  return getEngineForLocal(opts).listSessionTools(params);
}

export async function runComputerUseTakeover(
  params: RpcMethods["cu.takeover"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.takeover">> {
  if (params.actor !== "user") {
    throw new ComputerUsePluginError("forbidden", "仅人工操作者允许接管会话");
  }
  try {
    return await getEngineForLocal(opts).takeover(params);
  } catch (err) {
    throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err));
  }
}

export async function runComputerUseResume(
  params: RpcMethods["cu.resume"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.resume">> {
  if (params.actor !== "user") {
    throw new ComputerUsePluginError("forbidden", "仅人工操作者允许交还 AI 控制权");
  }
  try {
    return await getEngineForLocal(opts).resume(params);
  } catch (err) {
    throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err));
  }
}

export async function runComputerUseStop(
  params: RpcMethods["cu.stop"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.stop">> {
  if (params.actor !== "user") {
    throw new ComputerUsePluginError("forbidden", "仅人工操作者允许执行急停");
  }
  try {
    return await getEngineForLocal(opts).stop(params);
  } catch (err) {
    throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err));
  }
}
