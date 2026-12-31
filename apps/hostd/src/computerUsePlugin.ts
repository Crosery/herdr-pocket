/**
 * Resident loopback bridge (`~/.config/herdr-pocket/hostd-cu.json`, 0600, 24-byte Bearer)
 * and plugin facade for the optional `computer-use` plugin (`Daily-AC/opencu`, v0.9.5, MIT).
 *
 * Security invariant: the loopback HTTP bridge is the CLI/Agent channel and ALWAYS
 * forces `actor: "agent"`, refusing human-privileged operations (`takeover`, `resume`,
 * `stop`, `install`, `clear_stop`).
 */

import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { LogLevel, RpcError, RpcMethods, RpcResult } from "@herdr-pocket/protocol";
import { readClientConfig } from "@herdr-pocket/update";
import {
  BRIDGE_HEALTH_ENDPOINT,
  claimOrYieldBridgeDiscoveryFile,
  closeBridgeHttpServer,
  createBridgeDiscoveryState,
  ensureBridgeDiscoveryFileSelfHeal,
  isBridgeDiscoveryFileIntactForOwner,
  isProcessAlive,
  readBridgeDiscoveryFile,
  releaseBridgeDiscoveryFileIfOwned,
  startBridgeDiscoverySelfHealWatchdog,
  type OwnedBridgeDiscoveryState,
} from "./bridgeDiscoveryFile.ts";
import {
  ComputerUseEngine,
  MIN_CU_CALL_TIMEOUT_MS,
  type ComputerUseEngineOptions,
  type ComputerUseLogFn,
  type McpNotificationEvent,
} from "./computerUseEngine.ts";
import {
  OPENCU_CURRENT_UPSTREAM,
  installOpenCuRuntime,
  listComputerUseDevices,
  resolveHostPlatform,
  runComputerUseDoctor,
  runOpenCuSetup,
  type ComputerUseRuntimeDeps,
} from "./computerUseRuntime.ts";
import { recordInstalledOpenCuVersion } from "./openCuUpdater.ts";
import { CONFIG_DIR, loadConfig } from "./config.ts";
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
  /** Test-only override for bridge HTTP timeout in milliseconds. */
  bridgeTimeoutMs?: number;
  /** Injectable PID liveness probe (defaults to `process.kill(pid, 0)`). */
  isPidAliveFn?: (pid: number) => boolean;
  /** Injectable environment for canonical agent identity resolution. */
  env?: NodeJS.ProcessEnv;
}

export interface CuBridgeFileInfo {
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
  "cu.setup",
  "setup",
  "cu.setwindowmoveconsent", "setwindowmoveconsent", "set_window_move_consent",
]);

export const HOSTD_CU_BRIDGE_FILE = join(CONFIG_DIR, "hostd-cu.json");

let sharedEngine: ComputerUseEngine | null = null;
let usedLocalFallback = false;
let residentServer: Server | null = null;
let residentDiscovery: OwnedBridgeDiscoveryState | null = null;
let residentSelfHealTimer: NodeJS.Timeout | null = null;
let residentBridgeLogger: ComputerUseLogFn | null = null;
let residentBridgeEngineWithAttachedLogger: ComputerUseEngine | null = null;
const activeSseResponses = new Set<ServerResponse>();

export function defaultIsPidAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

/**
 * Resolves the canonical caller terminal/agent identity from trusted environment
 * variables (`HERDR_AGENT_KEY`, `HERDR_TERMINAL`, `HC_TERMINAL`, `HERDR_POCKET_TERMINAL`,
 * `HC_TERMINAL_ID`). When set, this identity MUST take precedence over CLI `--agent`
 * so an agent cannot bypass `STOPPED_BY_PERSON` by switching `--agent`.
 */
export function resolveCanonicalEnvAgentKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw =
    env.HERDR_AGENT_KEY?.trim() ||
    env.HERDR_TERMINAL?.trim() ||
    env.HC_TERMINAL?.trim() ||
    env.ATMAMIS_TERMINAL?.trim() ||
    env.HERDR_POCKET_TERMINAL?.trim() ||
    env.HC_TERMINAL_ID?.trim() ||
    undefined;
  if (!raw) return undefined;
  if (!raw.includes("/") && !raw.includes(":")) {
    const deviceId = loadConfig()?.deviceId?.trim();
    if (deviceId) return `${deviceId}/hc:${raw}`;
  }
  return raw;
}

const NON_FALLBACK_BRIDGE_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ABORT_ERR",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_ABORTED",
]);

function collectErrorMeta(err: unknown): { codes: Set<string>; names: Set<string>; messages: string[] } {
  const codes = new Set<string>();
  const names = new Set<string>();
  const messages: string[] = [];
  const seen = new Set<unknown>();
  const stack: unknown[] = [err];

  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    const rec = cur as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    if (typeof rec.code === "string" && rec.code) codes.add(rec.code);
    if (typeof rec.name === "string" && rec.name) names.add(rec.name);
    if (typeof rec.message === "string" && rec.message) messages.push(rec.message);
    if (rec.cause) stack.push(rec.cause);
    if (Array.isArray(rec.errors)) {
      for (const sub of rec.errors) stack.push(sub);
    }
  }
  return { codes, names, messages };
}

/**
 * Determines whether a loopback bridge transport error may safely fall back to standalone
 * execution WITHOUT risking duplicate replay of a potentially delivered action.
 *
 * Strictly forbids fallback on `TimeoutError`, `AbortError`, `ECONNRESET`, mid-flight
 * `fetch failed`, or whenever the recorded `hostd` bridge PID is still alive.
 * Only permits fallback when connection was explicitly refused (`ECONNREFUSED` / `ENOENT`)
 * AND the bridge process is confirmed dead (or no PID was recorded).
 */
export function canSafelyFallbackFromBridge(
  err: unknown,
  bridge: CuBridgeFileInfo,
  isPidAliveFn: (pid: number) => boolean = defaultIsPidAlive,
): { allowFallback: boolean; isTimeout: boolean; reason: string } {
  const { codes, names, messages } = collectErrorMeta(err);
  const isTimeout =
    names.has("TimeoutError") ||
    names.has("AbortError") ||
    codes.has("ETIMEDOUT") ||
    codes.has("ABORT_ERR") ||
    codes.has("UND_ERR_HEADERS_TIMEOUT") ||
    codes.has("UND_ERR_BODY_TIMEOUT") ||
    messages.some((m) => /\btimeout\b|timed out|aborted/i.test(m));

  const reason =
    [...codes][0] ||
    [...names].find((n) => n !== "TypeError" && n !== "Error") ||
    messages[0] ||
    String(err);

  if (isTimeout) {
    return { allowFallback: false, isTimeout: true, reason };
  }
  for (const c of codes) {
    if (NON_FALLBACK_BRIDGE_ERROR_CODES.has(c)) {
      return { allowFallback: false, isTimeout: false, reason };
    }
  }

  const explicitlyRefused = codes.has("ECONNREFUSED") || codes.has("ENOENT");
  if (!explicitlyRefused) {
    return { allowFallback: false, isTimeout: false, reason };
  }

  if (typeof bridge.pid === "number" && bridge.pid > 0 && isPidAliveFn(bridge.pid)) {
    return {
      allowFallback: false,
      isTimeout: false,
      reason: `ECONNREFUSED while hostd pid ${bridge.pid} is still alive`,
    };
  }

  return { allowFallback: true, isTimeout: false, reason };
}

export function hasLiveComputerUseBridge(opts?: Pick<ComputerUsePluginOptions, "bridgePath" | "isPidAliveFn">): boolean {
  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (!bridge) return false;
  if (typeof bridge.pid === "number" && bridge.pid > 0) {
    const checkAlive = opts?.isPidAliveFn ?? defaultIsPidAlive;
    return checkAlive(bridge.pid);
  }
  return true;
}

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

export function getResidentComputerUseEngine(opts?: ComputerUseEngineOptions): ComputerUseEngine {
  sharedEngine ??= new ComputerUseEngine(opts);
  if (opts?.resolveDisplayBounds) {
    sharedEngine.setResolveDisplayBounds(opts.resolveDisplayBounds);
  }
  return sharedEngine;
}

export function usedStandaloneComputerUseEngine(): boolean {
  return usedLocalFallback;
}

export function isResidentComputerUseBridgeRunning(): boolean {
  return Boolean(residentServer?.listening && isBridgeDiscoveryFileIntactForOwner(residentDiscovery));
}

export async function ensureResidentComputerUseBridgeDiscovery(): Promise<boolean> {
  const res = await ensureBridgeDiscoveryFileSelfHeal(residentDiscovery, Boolean(residentServer?.listening));
  return res.healed;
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
  const rec = readBridgeDiscoveryFile(bridgePath);
  if (!rec) return null;
  return { port: rec.port, token: rec.token, pid: rec.pid, kind: rec.kind === "hostd" ? "hostd" : undefined };
}

async function fetchCuBridge<T>(
  bridge: CuBridgeFileInfo,
  path: string,
  body?: unknown,
  timeoutMs = 20_000,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(extraHeaders ?? {}),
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
    selfHealIntervalMs?: number;
    runtimeDeps?: ComputerUseRuntimeDeps;
    onLog?: ComputerUseLogFn;
    logBuffer?: LogBuffer;
  },
): Promise<{ port: number; path: string; token: string; ownsDiscoveryFile: boolean }> {
  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  if (residentServer?.listening && residentDiscovery && residentDiscovery.path === bridgePath) {
    await ensureBridgeDiscoveryFileSelfHeal(residentDiscovery, true);
    return {
      port: residentDiscovery.port,
      path: residentDiscovery.path,
      token: residentDiscovery.token,
      ownsDiscoveryFile: residentDiscovery.ownsDiscoveryFile,
    };
  }

  const token = randomBytes(24).toString("hex");
  let activeDiscovery: OwnedBridgeDiscoveryState | null = null;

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
      if (req.method === "GET" && urlPath === BRIDGE_HEALTH_ENDPOINT) {
        sendJson(res, 200, { ok: true, pid: process.pid, instanceId: activeDiscovery?.instanceId });
        return;
      }
      const query = new URLSearchParams(queryStr ?? "");
      const enabled = isComputerUseEnabled({
        configPath: opts?.configPath,
        enabledOverride: opts?.enabledOverride,
      });

      if (req.method === "GET" && urlPath === "/v1/cu/status") {
        const includeDevices = query.get("includeDevices") === "1" || query.get("includeDevices") === "true";
        const status = await engine.getStatus({ enabled, includeDevices, forceRefresh: query.get("forceRefresh") === "1" });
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

      if (req.method === "GET" && urlPath === "/v1/cu/notifications") {
        if (!enabled) {
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }
        const sid = query.get("sessionId")?.trim() || "";
        if (!sid) {
          sendJson(res, 400, { code: "bad_request", error: "缺少 sessionId 参数" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        activeSseResponses.add(res);
        const unsub = engine.subscribeSessionNotifications(sid, (ev) => {
          if (!res.writableEnded) {
            try {
              res.write(`data: ${JSON.stringify(ev)}\n\n`);
            } catch {
              // ignore write errors on closed sockets
            }
          }
        });
        const cleanup = () => {
          unsub();
          activeSseResponses.delete(res);
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      if (req.method === "POST" && urlPath === "/v1/cu/notify") {
        if (!enabled) {
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }
        const body = await readJsonBody(req);
        const sid = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const method = typeof body.method === "string" ? body.method.trim() : "";
        const allowedMethods = new Set(["notifications/cancelled", "notifications/initialized", "notifications/progress"]);
        if (!sid || !allowedMethods.has(method)) {
          sendJson(res, 400, { code: "bad_request", error: "非法 MCP notification 请求" });
          return;
        }
        const params =
          body.params && typeof body.params === "object" && !Array.isArray(body.params)
            ? (body.params as Record<string, unknown>)
            : undefined;
        const delivered = engine.forwardMcpNotification(sid, method, params);
        sendJson(res, 200, { ok: true, delivered });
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

        // Canonical caller identity header overrides body.agentKey so changing `--agent` cannot spoof identity.
        const canonicalHeader =
          typeof req.headers["x-herdr-canonical-agent"] === "string"
            ? req.headers["x-herdr-canonical-agent"].trim()
            : undefined;
        const effectiveAgentKey = canonicalHeader || body.agentKey;

        // Stop-latch anti-bypass on the agent loopback bridge: once a target has a latched
        // `STOPPED_BY_PERSON` / `USER_STOPPED` session, switching `--agent` or `--session`
        // MUST NOT open a new connection or execute tools on that target until human clears it.
        const isStatusOnlyDesktop =
          tool === "agent_desktop" &&
          body.args &&
          typeof body.args === "object" &&
          (body.args as Record<string, unknown>).action === "status";
        const latchedStop = engine.findStoppedSessionForTarget(body.target, effectiveAgentKey);
        if (latchedStop && !isStatusOnlyDesktop) {
          const targetPlatform = latchedStop.target.startsWith("android:")
            ? "android"
            : resolveHostPlatform(opts?.runtimeDeps?.platform);
          const blockedOut: RpcResult<"cu.act"> = {
            ok: false,
            sessionId: latchedStop.sessionId,
            portalId: `ptl-cu-${latchedStop.sessionId}`,
            platform: targetPlatform,
            mode: targetPlatform === "macos" ? "background" : "foreground",
            ownership: "stoppedByPerson",
            tool,
            isError: true,
            errorCode: latchedStop.stopCode,
            errorMessage: `${latchedStop.stopCode}: 目标 ${latchedStop.target} 已被人工急停，切换 --agent 或 --session 无法绕过急停锁，请等待人工明确授权。`,
            durationMs: Date.now() - t0,
          };
          emitBridgeLog("warn", "cu.bridge.act", `${tool} blocked by target stop-latch (${latchedStop.stopCode})`, {
            tool,
            sessionId: latchedStop.sessionId,
            target: latchedStop.target,
            ms: Date.now() - t0,
            ok: false,
            code: latchedStop.stopCode,
          });
          sendJson(res, 200, blockedOut);
          return;
        }

        // CRITICAL SECURITY INVARIANT: ALWAYS force actor="agent" regardless of request body!
        const out = await engine.act({
          ...body,
          ...(effectiveAgentKey ? { agentKey: effectiveAgentKey } : {}),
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
        urlPath === "/v1/cu/install" ||
        urlPath === "/v1/cu/setup"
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
  const discovery = createBridgeDiscoveryState({
    path: bridgePath, port, token, kind: "hostd", extraFields: { upstream: OPENCU_CURRENT_UPSTREAM },
  });
  activeDiscovery = discovery;
  await claimOrYieldBridgeDiscoveryFile(discovery);

  residentServer = srv;
  residentDiscovery = discovery;
  if (residentSelfHealTimer) clearInterval(residentSelfHealTimer);
  residentSelfHealTimer = startBridgeDiscoverySelfHealWatchdog(
    () => void ensureResidentComputerUseBridgeDiscovery(),
    { intervalMs: opts?.selfHealIntervalMs },
  );
  return { port, path: bridgePath, token, ownsDiscoveryFile: discovery.ownsDiscoveryFile };
}

export async function stopResidentComputerUseBridge(): Promise<void> {
  const srv = residentServer;
  const discovery = residentDiscovery;
  const timer = residentSelfHealTimer;
  const attached = residentBridgeEngineWithAttachedLogger;
  residentServer = null;
  residentDiscovery = null;
  residentSelfHealTimer = null;
  residentBridgeEngineWithAttachedLogger = null;
  if (timer) clearInterval(timer);
  if (attached && typeof attached.setLogger === "function") {
    attached.setLogger(null);
  }
  for (const sseRes of [...activeSseResponses]) {
    try { sseRes.end(); } catch { /* ignore */ }
    activeSseResponses.delete(sseRes);
  }
  await closeBridgeHttpServer(srv);
  releaseBridgeDiscoveryFileIfOwned(discovery);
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
  opts?: ComputerUsePluginOptions & { includeDevices?: boolean; forceRefresh?: boolean },
): Promise<RpcResult<"cu.status">> {
  const bridge = !opts?.engine && !opts?.inHostd && readBridgeFile(opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE);
  if (bridge) {
    const query = new URLSearchParams();
    if (opts?.includeDevices) query.set("includeDevices", "1");
    if (opts?.forceRefresh) query.set("forceRefresh", "1");
    try {
      return await fetchCuBridge<RpcResult<"cu.status">>(bridge, `/v1/cu/status${query.size ? `?${query}` : ""}`, undefined, 8_000);
    } catch (err) {
      if (!canSafelyFallbackFromBridge(err, bridge, opts?.isPidAliveFn).allowFallback) {
        throw err instanceof ComputerUsePluginError ? err : new ComputerUsePluginError("timeout", err instanceof Error ? err.message : String(err));
      }
    }
  }
  return getEngineForLocal(opts).getStatus({
    enabled: isComputerUseEnabled(opts), includeDevices: opts?.includeDevices, forceRefresh: opts?.forceRefresh,
  });
}

export async function runComputerUseDoctorPlugin(
  params?: RpcMethods["cu.doctor"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.doctor">> {
  const enabled = isComputerUseEnabled(opts);
  if (opts?.engine || opts?.inHostd) return runComputerUseDoctor({ target: params?.target, enabled, deps: opts?.runtimeDeps });
  const bridge = readBridgeFile(opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE);
  if (bridge) {
    try { return await fetchCuBridge<RpcResult<"cu.doctor">>(bridge, "/v1/cu/doctor", params ?? {}, 12_000); } catch { /* Fall through cleanly */ }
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
  if (params.actor !== "user") throw new ComputerUsePluginError("forbidden", "安装或更新 OpenCU 运行时仅限人工操作执行 (actor=user)");
  try {
    const res = await installOpenCuRuntime({ version: params.version, force: params.force, includeAndroid: params.includeAndroid }, opts?.runtimeDeps);
    if (res.ok) {
      recordInstalledOpenCuVersion(res.version);
      const eng = opts?.engine ?? sharedEngine;
      if (eng) {
        const rec = await eng.reclaimIdleOutdatedSessions(res.version);
        const hints = [
          ...(rec.closed > 0 ? [`已回收 ${rec.closed} 个旧版空闲会话`] : []),
          ...(rec.activeDeferred > 0 ? [`已保留 ${rec.activeDeferred} 个活跃会话，空闲后将切换至 v${res.version}`] : []),
        ];
        if (hints.length > 0) res.note = [res.note, ...hints].filter(Boolean).join("；");
      }
    }
    return res;
  } catch (err) {
    if (err instanceof ComputerUsePluginError) throw err;
    throw new ComputerUsePluginError("internal", err instanceof Error ? err.message : String(err));
  }
}

export async function runComputerUseSetup(
  params: RpcMethods["cu.setup"]["params"],
  opts?: ComputerUsePluginOptions,
): Promise<RpcResult<"cu.setup">> {
  if (params.actor !== "user") throw new ComputerUsePluginError("forbidden", "运行 OpenCU 权限授权与初始化仅限人工操作执行 (actor=user)");
  try {
    return await runOpenCuSetup({ target: params.target, action: params.action, openSettings: params.openSettings, enabled: isComputerUseEnabled(opts), deps: opts?.runtimeDeps });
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

  const canonicalEnvAgent = opts?.inHostd ? undefined : resolveCanonicalEnvAgentKey(opts?.env);
  const effectiveParams: RpcMethods["cu.act"]["params"] = canonicalEnvAgent
    ? { ...params, agentKey: canonicalEnvAgent }
    : params;

  if (opts?.engine || opts?.inHostd) {
    try {
      return await getEngineForLocal(opts).act(effectiveParams);
    } catch (err) {
      throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err));
    }
  }

  const timeoutMs =
    typeof opts?.bridgeTimeoutMs === "number" && opts.bridgeTimeoutMs > 0
      ? opts.bridgeTimeoutMs
      : Math.max(MIN_CU_CALL_TIMEOUT_MS + 10_000, (params.timeoutMs ?? MIN_CU_CALL_TIMEOUT_MS) + 10_000);
  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (bridge) {
    try {
      return await fetchCuBridge<RpcResult<"cu.act">>(
        bridge,
        "/v1/cu/act",
        effectiveParams,
        timeoutMs,
        canonicalEnvAgent ? { "X-Herdr-Canonical-Agent": canonicalEnvAgent } : undefined,
      );
    } catch (err) {
      if (err instanceof ComputerUsePluginError) throw err;
      // [P0-3] NEVER silently fallback & replay on TimeoutError, ECONNRESET, mid-flight fetch failure,
      // or while the hostd bridge PID is still alive! Only fall back when connection was explicitly
      // refused (ECONNREFUSED/ENOENT) AND bridge PID is confirmed exited.
      const verdict = canSafelyFallbackFromBridge(err, bridge, opts?.isPidAliveFn);
      if (!verdict.allowFallback) {
        throw new ComputerUsePluginError(
          verdict.isTimeout ? "timeout" : "internal",
          `ACTION_OUTCOME_UNKNOWN: hostd 回环桥通信中断或超时（${verdict.reason}）；动作可能已送达或正在执行，严禁自动重放！请先用 get_app_state 重新观察界面状态。`,
        );
      }
    }
  }

  try {
    return await getEngineForLocal(opts).act({ ...effectiveParams, actor: "agent" });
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

  const canonicalEnvAgent = opts?.inHostd ? undefined : resolveCanonicalEnvAgentKey(opts?.env);
  const effectiveParams = canonicalEnvAgent ? { ...(params ?? {}), agentKey: canonicalEnvAgent } : params;

  if (opts?.engine || opts?.inHostd) {
    return getEngineForLocal(opts).listSessionTools(effectiveParams);
  }

  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (bridge) {
    try {
      return await fetchCuBridge<{ sessionId: string; instructions?: string; tools: Array<Record<string, unknown>> }>(
        bridge,
        "/v1/cu/tools",
        effectiveParams ?? {},
        30_000,
      );
    } catch (err) {
      if (err instanceof ComputerUsePluginError) throw err;
      const verdict = canSafelyFallbackFromBridge(err, bridge, opts?.isPidAliveFn);
      if (!verdict.allowFallback) {
        throw new ComputerUsePluginError(
          verdict.isTimeout ? "timeout" : "internal",
          `hostd 回环桥通信中断或超时（${verdict.reason}）`,
        );
      }
    }
  }

  return getEngineForLocal(opts).listSessionTools(effectiveParams);
}

/**
 * Subscribes to out-of-band MCP server notifications (e.g. Android triple-volume-down
 * `USER_STOPPED`) over either the live `hostd-cu.json` SSE stream or standalone engine.
 */
export function subscribeComputerUseNotifications(
  sessionId: string,
  cb: (ev: McpNotificationEvent) => void,
  opts?: ComputerUsePluginOptions,
): () => void {
  if (opts?.engine || opts?.inHostd || usedLocalFallback) {
    return getEngineForLocal(opts).subscribeSessionNotifications(sessionId, cb);
  }

  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (!bridge) {
    return getResidentComputerUseEngine().subscribeSessionNotifications(sessionId, cb);
  }

  const controller = new AbortController();
  let stopped = false;

  void (async () => {
    try {
      const res = await fetch(
        `http://127.0.0.1:${bridge.port}/v1/cu/notifications?sessionId=${encodeURIComponent(sessionId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${bridge.token}`,
            Accept: "text/event-stream",
          },
          signal: controller.signal,
        },
      );
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep = buf.indexOf("\n\n");
        while (sep >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const rawLine of block.split(/\r?\n/)) {
            if (!rawLine.startsWith("data:")) continue;
            const payload = rawLine.slice(5).trim();
            if (!payload) continue;
            try {
              const ev = JSON.parse(payload) as McpNotificationEvent;
              if (ev && typeof ev.method === "string") cb(ev);
            } catch {
              // ignore malformed SSE payloads
            }
          }
          sep = buf.indexOf("\n\n");
        }
      }
    } catch {
      // Aborted on clean shutdown or bridge closed
    }
  })();

  return () => {
    stopped = true;
    controller.abort();
  };
}

/**
 * Forwards an out-of-band client MCP notification (e.g. `notifications/cancelled`)
 * immediately via the resident bridge or standalone engine without stalling behind
 * in-flight tool calls.
 */
export async function sendComputerUseMcpNotification(
  sessionId: string,
  method: string,
  params?: Record<string, unknown>,
  opts?: ComputerUsePluginOptions,
): Promise<boolean> {
  if (opts?.engine || opts?.inHostd || usedLocalFallback) {
    return getEngineForLocal(opts).forwardMcpNotification(sessionId, method, params);
  }
  const bridgePath = opts?.bridgePath ?? HOSTD_CU_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgePath);
  if (!bridge) {
    return getResidentComputerUseEngine().forwardMcpNotification(sessionId, method, params);
  }
  try {
    const res = await fetchCuBridge<{ ok: boolean; delivered?: boolean }>(
      bridge,
      "/v1/cu/notify",
      { sessionId, method, ...(params ? { params } : {}) },
      3_000,
    );
    return Boolean(res?.delivered);
  } catch {
    return false;
  }
}

export async function runComputerUseTakeover(params: RpcMethods["cu.takeover"]["params"], opts?: ComputerUsePluginOptions): Promise<RpcResult<"cu.takeover">> {
  if (params.actor !== "user") throw new ComputerUsePluginError("forbidden", "仅人工操作者允许接管会话");
  try { return await getEngineForLocal(opts).takeover(params); } catch (err) { throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err)); }
}

export async function runComputerUseResume(params: RpcMethods["cu.resume"]["params"], opts?: ComputerUsePluginOptions): Promise<RpcResult<"cu.resume">> {
  if (params.actor !== "user") throw new ComputerUsePluginError("forbidden", "仅人工操作者允许交还 AI 控制权");
  try { return await getEngineForLocal(opts).resume(params); } catch (err) { throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err)); }
}

export async function runComputerUseStop(params: RpcMethods["cu.stop"]["params"], opts?: ComputerUsePluginOptions): Promise<RpcResult<"cu.stop">> {
  if (params.actor !== "user") throw new ComputerUsePluginError("forbidden", "仅人工操作者允许执行急停");
  try { return await getEngineForLocal(opts).stop(params); } catch (err) { throw new ComputerUsePluginError(classifyBridgeErrorCode(err), err instanceof Error ? err.message : String(err)); }
}
