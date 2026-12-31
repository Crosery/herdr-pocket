import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type {
  BrowserSpaceSummary,
  LogLevel,
  RpcError,
  RpcMethods,
  RpcResult,
} from "@herdr-pocket/protocol";
import { readClientConfig } from "@herdr-pocket/update";
import { AiBrowserEngine, scrubCookieValuesFromText } from "./aiBrowserEngine.ts";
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
  type BridgeDiscoveryRecord,
  type OwnedBridgeDiscoveryState,
} from "./bridgeDiscoveryFile.ts";
import { CONFIG_DIR } from "./config.ts";
import { clipChars, redactLine, type LogBuffer } from "./logbuf.ts";
import { CdpBrowserPool, findChromiumBinary } from "./portal/cdpBrowser.ts";

export type BrowserBridgeLogFn = (
  level: LogLevel,
  kind: string,
  msg: string,
  data?: Record<string, unknown>,
) => void;

export class BrowserPluginError extends Error {
  code: RpcError["code"];
  constructor(code: RpcError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface BrowserPluginOptions {
  configPath?: string;
  bridgePath?: string;
  enabledOverride?: boolean;
  cdpPool?: CdpBrowserPool;
  engine?: AiBrowserEngine;
  inHostd?: boolean;
  hasChromium?: () => Promise<boolean>;
}

type BridgeFileInfo = BridgeDiscoveryRecord;

const DISABLED_MSG =
  "AI 浏览器插件默认关闭（零依赖模式）。如需启用，请在 设置 › 插件中心 开启「AI 浏览器协作」，或运行 herdr-pocket config set plugins.aiBrowser true";

export const HOSTD_BROWSER_BRIDGE_FILE = join(CONFIG_DIR, "hostd-browser.json");

let sharedEngine: AiBrowserEngine | null = null;
let usedLocalFallback = false;
let residentServer: Server | null = null;
let residentDiscovery: OwnedBridgeDiscoveryState | null = null;
let residentSelfHealTimer: NodeJS.Timeout | null = null;
let residentBridgeLogger: BrowserBridgeLogFn | null = null;
let residentBridgeEngineWithAttachedLogger: AiBrowserEngine | null = null;

export function isResidentBrowserBridgeRunning(): boolean {
  return Boolean(residentServer?.listening && isBridgeDiscoveryFileIntactForOwner(residentDiscovery));
}

export function hasLiveBrowserBridge(opts?: Pick<BrowserPluginOptions, "bridgePath">): boolean {
  const bridge = readBridgeDiscoveryFile(opts?.bridgePath ?? HOSTD_BROWSER_BRIDGE_FILE);
  if (!bridge) return false;
  return typeof bridge.pid === "number" && bridge.pid > 0 ? isProcessAlive(bridge.pid) : true;
}

export async function ensureResidentBrowserBridgeDiscovery(): Promise<boolean> {
  const res = await ensureBridgeDiscoveryFileSelfHeal(residentDiscovery, Boolean(residentServer?.listening));
  return res.healed;
}

export function setBrowserPluginLogger(fn: BrowserBridgeLogFn | null): void {
  residentBridgeLogger = fn;
}

const SENSITIVE_LOG_KEY_RE = /(token|secret|password|authorization|cookie|apikey|api_key)/i;

function sanitizeBridgeLogData(data?: Record<string, unknown>): Record<string, unknown> | undefined {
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

function classifyBridgeErrorCode(err: unknown): string {
  if (err instanceof BrowserPluginError) return err.code;
  const code = (err as { code?: unknown })?.code;
  if (typeof code === "string" && code.trim()) return code.trim();
  const msg = err instanceof Error ? err.message : String(err);
  if (/不存在|未打开|未找到/.test(msg)) return "not_found";
  if (/超时/.test(msg)) return "timeout";
  return "bad_request";
}

export function getResidentAiBrowserEngine(): AiBrowserEngine {
  sharedEngine ??= new AiBrowserEngine();
  return sharedEngine;
}

export function usedStandaloneBrowserEngine(): boolean {
  return usedLocalFallback;
}

export function isAiBrowserEnabled(opts?: BrowserPluginOptions): boolean {
  if (typeof opts?.enabledOverride === "boolean") return opts.enabledOverride;
  return Boolean(readClientConfig(opts?.configPath).config.plugins?.aiBrowser);
}

function readBridgeFile(bridgePath: string): BridgeFileInfo | null {
  return readBridgeDiscoveryFile(bridgePath);
}

async function fetchBridge<T>(bridge: BridgeFileInfo, path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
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
      json?.code === "not_found" ||
      json?.code === "offline" ||
      json?.code === "timeout" ||
      json?.code === "internal"
        ? json.code
        : res.status === 403
          ? "unsupported"
          : res.status === 404
            ? "not_found"
            : "bad_request";
    throw new BrowserPluginError(code, json?.error || `Browser bridge HTTP ${res.status}`);
  }
  return json;
}

function normalizeBridgeSpaces(raw: unknown, includePreviews = false): BrowserSpaceSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
    .map((s) => ({
      id: String(s.id ?? "default"),
      name: String(s.name ?? "默认浏览"),
      kind: s.kind === "ai" ? "ai" : "user",
      ownership:
        s.ownership === "agentWorking" || s.ownership === "agentHandoff" ? s.ownership : "user",
      ...(s.owner === "ai" || s.owner === "user" ? { owner: s.owner } : {}),
      ...(s.pinned === true ? { pinned: true } : {}), ...(s.hibernated === true ? { hibernated: true } : {}),
      ...(typeof s.hibernatedAt === "number" ? { hibernatedAt: s.hibernatedAt } : {}), ...(typeof s.lastUsedAt === "number" ? { lastUsedAt: s.lastUsedAt } : {}),
      ...(typeof s.statusText === "string" ? { statusText: s.statusText } : {}),
      ...(typeof s.handoffReason === "string" ? { handoffReason: s.handoffReason } : {}),
      ...(typeof s.activePage === "string" ? { activePage: s.activePage } : {}),
      ...(typeof s.portalId === "string" ? { portalId: s.portalId } : {}),
      ...(typeof s.hostId === "string" ? { hostId: s.hostId } : {}),
      ...(typeof s.profileId === "string" ? { profileId: s.profileId } : {}),
      ...(typeof s.profileLabel === "string" ? { profileLabel: s.profileLabel } : {}),
      ...(typeof s.ownerAgentId === "string" ? { ownerAgentId: s.ownerAgentId } : {}),
      ...(typeof s.revision === "number" ? { revision: s.revision } : {}),
      ...(includePreviews && typeof s.previewDataUrl === "string" ? { previewDataUrl: s.previewDataUrl } : {}),
      ...(typeof s.networkCount === "number" ? { networkCount: s.networkCount } : {}),
      ...(s.cursor && typeof s.cursor === "object" ? { cursor: s.cursor as BrowserSpaceSummary["cursor"] } : {}),
      ...(typeof s.headed === "boolean" ? { headed: s.headed } : {}),
      ...(typeof s.createdAt === "number" ? { createdAt: s.createdAt } : {}),
      ...(typeof s.updatedAt === "number" ? { updatedAt: s.updatedAt } : {}),
      pages: Array.isArray(s.pages)
        ? s.pages
            .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
            .map((p) => ({
              label: String(p.label ?? "p1"),
              ...(typeof p.pageId === "string" ? { pageId: p.pageId } : {}),
              title: String(p.title ?? ""),
              url: String(p.url ?? "about:blank"),
              ...(typeof p.origin === "string" ? { origin: p.origin } : {}),
              active: Boolean(p.active),
              ...(typeof p.targetId === "string" ? { targetId: p.targetId } : {}),
              ...(typeof p.portalId === "string" ? { portalId: p.portalId } : {}),
              ...(p.openedBy === "agent" || p.openedBy === "user" || p.openedBy === "popup" ? { openedBy: p.openedBy } : {}),
              ...(typeof p.networkCount === "number" ? { networkCount: p.networkCount } : {}),
              ...(typeof p.canGoBack === "boolean" ? { canGoBack: p.canGoBack } : {}),
              ...(typeof p.canGoForward === "boolean" ? { canGoForward: p.canGoForward } : {}),
              ...(typeof p.snapshotId === "string" ? { snapshotId: p.snapshotId } : {}),
              ...(typeof p.documentGeneration === "number" ? { documentGeneration: p.documentGeneration } : {}),
            }))
        : [],
    }));
}

const DEFAULT_JSON_BODY_MAX_BYTES = 4 * 1024 * 1024;
const LOCAL_COOKIE_IMPORT_MAX_BYTES = 32 * 1024 * 1024;

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_JSON_BODY_MAX_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      const limitMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
      throw new BrowserPluginError("bad_request", `请求体过大（上限 ${limitMb} MB）`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new BrowserPluginError("bad_request", "请求体不是合法 JSON");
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
 * Starts the resident hostd loopback HTTP bridge (`~/.config/herdr-pocket/hostd-browser.json`)
 * so CLI commands (`herdr-pocket browser run/open/net/...`) and RPC callers share the exact
 * same Chromium CDP pool, task spaces, network buffers, and live Portal streams.
 */
export async function startResidentBrowserBridge(
  engine: AiBrowserEngine,
  opts?: {
    configPath?: string;
    enabledOverride?: boolean;
    bridgePath?: string;
    selfHealIntervalMs?: number;
    onLog?: BrowserBridgeLogFn;
    logBuffer?: LogBuffer;
  },
): Promise<{ port: number; path: string; ownsDiscoveryFile: boolean }> {
  const bridgePath = opts?.bridgePath ?? HOSTD_BROWSER_BRIDGE_FILE;
  if (residentServer?.listening && residentDiscovery && residentDiscovery.path === bridgePath) {
    await ensureBridgeDiscoveryFileSelfHeal(residentDiscovery, true);
    return { port: residentDiscovery.port, path: residentDiscovery.path, ownsDiscoveryFile: residentDiscovery.ownsDiscoveryFile };
  }

  const token = randomBytes(24).toString("hex");
  let activeDiscovery: OwnedBridgeDiscoveryState | null = null;

  const emitBridgeLog: BrowserBridgeLogFn = (level, kind, msg, data) => {
    const safeMsg = clipChars(redactLine(msg.replace(/\s+/g, " ").trim()), 400);
    const safeData = sanitizeBridgeLogData(data);
    let handled = false;
    if (opts?.onLog) {
      opts.onLog(level, kind, safeMsg, safeData);
      handled = true;
    }
    if (opts?.logBuffer) {
      opts.logBuffer.push(level, kind, safeMsg, safeData);
      handled = true;
    }
    if (!handled) {
      if (residentBridgeLogger) {
        residentBridgeLogger(level, kind, safeMsg, safeData);
      } else {
        console.log(
          JSON.stringify({
            ts: Date.now(),
            level,
            kind,
            msg: safeMsg,
            ...(safeData ? { data: safeData } : {}),
          }),
        );
      }
    }
  };

  if (typeof engine.hasLogger === "function" && typeof engine.setLogger === "function" && !engine.hasLogger()) {
    engine.setLogger(emitBridgeLog);
    residentBridgeEngineWithAttachedLogger = engine;
  }

  const srv = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${token}`) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      const url = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && url === BRIDGE_HEALTH_ENDPOINT) {
        sendJson(res, 200, { ok: true, pid: process.pid, instanceId: activeDiscovery?.instanceId });
        return;
      }
      const enabled = isAiBrowserEnabled({
        configPath: opts?.configPath,
        enabledOverride: opts?.enabledOverride,
      });

      if (req.method === "GET" && url === "/v1/browser/status") {
        if (!enabled) {
          sendJson(res, 200, { enabled: false, backend: "none", spaces: [], resident: true, platform: process.platform });
          return;
        }
        // Local HTTP bridge is the CLI/Agent channel — never leak preview thumbnails of other/user spaces.
        const status = await engine.getStatus({ includePreviews: false });
        sendJson(res, 200, status);
        return;
      }

      if (req.method === "POST" && url === "/v1/browser/act") {
        const t0 = Date.now();
        const body = (await readJsonBody(req)) as unknown as RpcMethods["browser.act"]["params"];
        const op = typeof body?.op === "string" ? body.op : "unknown";
        const reqSpaceId = typeof body?.spaceId === "string" && body.spaceId.trim() ? body.spaceId.trim() : undefined;
        const agentKey = typeof body?.agentKey === "string" && body.agentKey.trim() ? body.agentKey.trim() : undefined;
        if (!enabled && op !== "doctor") {
          emitBridgeLog("warn", "browser.bridge.act", `${op} rejected (disabled)`, {
            op,
            ...(reqSpaceId ? { spaceId: reqSpaceId } : {}),
            ...(agentKey ? { agentKey } : {}),
            ms: Date.now() - t0,
            ok: false,
            code: "unsupported",
          });
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }
        if (op === "import_cookies") {
          emitBridgeLog("warn", "browser.bridge.act", "import_cookies rejected", {
            op,
            ...(reqSpaceId ? { spaceId: reqSpaceId } : {}),
            ...(agentKey ? { agentKey } : {}),
            ms: Date.now() - t0,
            ok: false,
            code: "unsupported",
          });
          sendJson(res, 403, { code: "unsupported", error: "Cookie 导入仅限本机桌面端受信任通道调用" });
          return;
        }
        // Local HTTP bridge is the CLI/Agent channel — force actor="agent" so callers cannot spoof actor="user".
        try {
          const out = await engine.act({ ...body, actor: "agent" });
          const ok = Boolean(out?.ok);
          const code = typeof out?.code === "string" ? out.code : ok ? "ok" : "error";
          const spaceId = out?.spaceId ?? reqSpaceId;
          emitBridgeLog(ok ? "info" : "warn", "browser.bridge.act", `${op} ${ok ? "ok" : code}`, {
            op,
            ...(spaceId ? { spaceId } : {}),
            ...(agentKey ? { agentKey } : {}),
            ms: Date.now() - t0,
            ok,
            code,
          });
          sendJson(res, 200, out);
          return;
        } catch (err) {
          const code = classifyBridgeErrorCode(err);
          emitBridgeLog("warn", "browser.bridge.act", `${op} failed (${code})`, {
            op,
            ...(reqSpaceId ? { spaceId: reqSpaceId } : {}),
            ...(agentKey ? { agentKey } : {}),
            ms: Date.now() - t0,
            ok: false,
            code,
          });
          throw err;
        }
      }

      if (req.method === "POST" && url === "/v1/browser/local-import-cookies") {
        if (!enabled) {
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }
        const body = (await readJsonBody(req, LOCAL_COOKIE_IMPORT_MAX_BYTES)) as unknown as {
          spaceId?: string;
          cookies?: RpcMethods["browser.act"]["params"]["cookies"];
          sourceLabel?: string;
        };
        if (!body?.spaceId || !Array.isArray(body.cookies)) {
          sendJson(res, 400, { code: "bad_request", error: "缺少 spaceId 或 cookies" });
          return;
        }
        try {
          const out = await engine.act({
            op: "import_cookies",
            actor: "user",
            spaceId: body.spaceId,
            cookies: body.cookies,
            ...(typeof body.sourceLabel === "string" && body.sourceLabel.trim()
              ? { sourceLabel: body.sourceLabel.trim() }
              : {}),
          });
          sendJson(res, 200, out);
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = scrubCookieValuesFromText(rawMsg, body.cookies);
          const isNotFound = /不存在|未打开|未找到/.test(safeMsg);
          const status =
            err instanceof BrowserPluginError
              ? err.code === "unsupported"
                ? 403
                : err.code === "not_found"
                  ? 404
                  : 400
              : isNotFound
                ? 404
                : 400;
          const code =
            err instanceof BrowserPluginError ? err.code : isNotFound ? "not_found" : "bad_request";
          sendJson(res, status, { code, error: safeMsg });
        }
        return;
      }

      if (req.method === "POST" && url === "/v1/browser/net") {
        if (!enabled) {
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }
        const body = (await readJsonBody(req)) as unknown as RpcMethods["browser.net"]["params"];
        const out = await engine.inspectNetwork(body);
        sendJson(res, 200, out);
        return;
      }

      if (req.method === "POST" && url === "/v1/browser/run") {
        const t0 = Date.now();
        if (!enabled) {
          emitBridgeLog("warn", "browser.bridge.run", "run rejected (disabled)", {
            op: "run",
            ms: Date.now() - t0,
            ok: false,
            code: "unsupported",
          });
          sendJson(res, 403, { code: "unsupported", error: DISABLED_MSG });
          return;
        }
        const body = (await readJsonBody(req)) as unknown as RpcMethods["browser.run"]["params"];
        const reqSpaceId = typeof body?.spaceId === "string" && body.spaceId.trim() ? body.spaceId.trim() : undefined;
        const agentKey = typeof body?.agentKey === "string" && body.agentKey.trim() ? body.agentKey.trim() : undefined;
        try {
          const out = await engine.runScript(body);
          const ok = Boolean(out?.ok);
          const code = ok ? "ok" : out?.timedOut ? "timeout" : "error";
          const spaceId = out?.spaceId ?? reqSpaceId;
          emitBridgeLog(ok ? "info" : "warn", "browser.bridge.run", `run ${ok ? "ok" : code}`, {
            op: "run",
            ...(spaceId ? { spaceId } : {}),
            ...(agentKey ? { agentKey } : {}),
            ms: Date.now() - t0,
            ok,
            code,
          });
          sendJson(res, 200, out);
          return;
        } catch (err) {
          const code = classifyBridgeErrorCode(err);
          emitBridgeLog("warn", "browser.bridge.run", `run failed (${code})`, {
            op: "run",
            ...(reqSpaceId ? { spaceId: reqSpaceId } : {}),
            ...(agentKey ? { agentKey } : {}),
            ms: Date.now() - t0,
            ok: false,
            code,
          });
          throw err;
        }
      }

      sendJson(res, 404, { code: "not_found", error: `Unknown browser endpoint: ${url}` });
    } catch (err) {
      if (err instanceof BrowserPluginError) {
        sendJson(res, err.code === "unsupported" ? 403 : err.code === "not_found" ? 404 : 400, {
          code: err.code,
          error: err.message,
        });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isNotFound = /不存在|未打开|未找到/.test(msg);
      sendJson(res, isNotFound ? 404 : 400, {
        code: isNotFound ? "not_found" : "bad_request",
        error: msg,
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      srv.off("error", reject);
      resolve();
    });
  });

  const port = (srv.address() as AddressInfo).port;
  const discovery = createBridgeDiscoveryState({ path: bridgePath, port, token, kind: "hostd" });
  activeDiscovery = discovery;
  await claimOrYieldBridgeDiscoveryFile(discovery);

  residentServer = srv;
  residentDiscovery = discovery;
  if (residentSelfHealTimer) clearInterval(residentSelfHealTimer);
  residentSelfHealTimer = startBridgeDiscoverySelfHealWatchdog(
    () => void ensureResidentBrowserBridgeDiscovery(),
    { intervalMs: opts?.selfHealIntervalMs },
  );
  return { port, path: bridgePath, ownsDiscoveryFile: discovery.ownsDiscoveryFile };
}

export async function stopResidentBrowserBridge(): Promise<void> {
  const srv = residentServer;
  const discovery = residentDiscovery;
  const timer = residentSelfHealTimer;
  const attachedEngine = residentBridgeEngineWithAttachedLogger;
  residentServer = null;
  residentDiscovery = null;
  residentSelfHealTimer = null;
  residentBridgeEngineWithAttachedLogger = null;
  if (timer) clearInterval(timer);
  if (attachedEngine && typeof attachedEngine.setLogger === "function") {
    attachedEngine.setLogger(null);
  }
  await closeBridgeHttpServer(srv);
  releaseBridgeDiscoveryFileIfOwned(discovery);
}

function getEngineForLocal(opts?: BrowserPluginOptions): AiBrowserEngine {
  if (opts?.engine) return opts.engine;
  if (opts?.cdpPool) {
    usedLocalFallback = true;
    return new AiBrowserEngine({ pool: opts.cdpPool });
  }
  if (!opts?.inHostd) usedLocalFallback = true;
  return getResidentAiBrowserEngine();
}

function classifyEngineError(err: unknown): BrowserPluginError {
  if (err instanceof BrowserPluginError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/未检测到.*Chrome|未安装.*Chromium|CDP 均不可用/.test(msg)) {
    return new BrowserPluginError("offline", msg);
  }
  if (/超时/.test(msg)) {
    return new BrowserPluginError("timeout", msg);
  }
  if (/不存在|未打开/.test(msg)) {
    return new BrowserPluginError("not_found", msg);
  }
  return new BrowserPluginError("bad_request", msg);
}

export async function getBrowserStatus(
  opts?: BrowserPluginOptions & { includePreviews?: boolean },
): Promise<RpcResult<"browser.status">> {
  const includePreviews = opts?.includePreviews === true;
  if (!isAiBrowserEnabled(opts)) {
    return { enabled: false, backend: "none", spaces: [] };
  }

  if (opts?.engine || opts?.inHostd) {
    return getEngineForLocal(opts).getStatus({ includePreviews });
  }

  // Explicit bridge path (used by unit tests and custom bridge setups)
  if (opts?.bridgePath) {
    const explicit = readBridgeFile(opts.bridgePath);
    if (explicit) {
      try {
        const res = await fetchBridge<{
          enabled?: boolean;
          backend?: string;
          spaces?: unknown;
          activeSpaceId?: string;
          chromePath?: string;
          resident?: boolean;
          platform?: string;
        }>(explicit, "/v1/browser/status", undefined, 5_000);
        return {
          enabled: res.enabled !== false,
          backend:
            res.backend === "desktop" || res.backend === "cdp" || res.backend === "none"
              ? res.backend
              : explicit.kind === "hostd"
                ? "cdp"
                : "desktop",
          spaces: normalizeBridgeSpaces(res.spaces, false),
          ...(typeof res.activeSpaceId === "string" ? { activeSpaceId: res.activeSpaceId } : {}),
          ...(typeof res.chromePath === "string" ? { chromePath: res.chromePath } : {}),
          ...(typeof res.resident === "boolean" ? { resident: res.resident } : {}),
          ...(typeof res.platform === "string" ? { platform: res.platform } : {}),
        };
      } catch {
        // Fall through cleanly if the bridge file is stale or closed.
      }
    }
  } else {
    // Default CLI path: prefer resident hostd Chromium CDP bridge
    const hostdBridge = readBridgeFile(HOSTD_BROWSER_BRIDGE_FILE);
    if (hostdBridge) {
      try {
        const res = await fetchBridge<RpcResult<"browser.status">>(hostdBridge, "/v1/browser/status", undefined, 5_000);
        return {
          enabled: res.enabled !== false,
          backend: res.backend === "cdp" || res.backend === "desktop" || res.backend === "none" ? res.backend : "cdp",
          spaces: normalizeBridgeSpaces(res.spaces, false),
          ...(typeof res.activeSpaceId === "string" ? { activeSpaceId: res.activeSpaceId } : {}),
          ...(typeof res.chromePath === "string" ? { chromePath: res.chromePath } : {}),
          resident: true,
          ...(typeof res.platform === "string" ? { platform: res.platform } : { platform: process.platform }),
        };
      } catch {
        // hostd bridge not listening — fall back to local Chromium check.
      }
    }
  }

  if (opts?.hasChromium) {
    const hasCdp = await opts.hasChromium();
    return {
      enabled: true,
      backend: hasCdp ? "cdp" : "none",
      spaces: [],
      resident: false,
      platform: process.platform,
    };
  }

  const bin = await findChromiumBinary(process.platform, process.env, { preferHeadlessShell: true }).catch(() => null);
  const existingSpaces = sharedEngine ? (await sharedEngine.getStatus({ includePreviews })).spaces : [];
  return {
    enabled: true,
    backend: bin || existingSpaces.length > 0 ? "cdp" : "none",
    spaces: existingSpaces,
    ...(bin ? { chromePath: bin } : {}),
    resident: false,
    platform: process.platform,
  };
}

export async function runBrowserAct(
  params: RpcMethods["browser.act"]["params"],
  opts?: BrowserPluginOptions,
): Promise<RpcResult<"browser.act">> {
  if (!isAiBrowserEnabled(opts) && params.op !== "doctor") {
    throw new BrowserPluginError("unsupported", DISABLED_MSG);
  }

  if (opts?.engine || opts?.inHostd) {
    try {
      return await getEngineForLocal(opts).act(params);
    } catch (err) {
      throw classifyEngineError(err);
    }
  }

  const timeoutMs = Math.max(20_000, (params.timeoutMs ?? 15_000) + 15_000);

  if (opts?.bridgePath) {
    const explicit = readBridgeFile(opts.bridgePath);
    if (explicit) {
      try {
        return await fetchBridge<RpcResult<"browser.act">>(explicit, "/v1/browser/act", params, timeoutMs);
      } catch (err) {
        if (err instanceof BrowserPluginError) throw err;
      }
    }
  } else {
    const hostdBridge = readBridgeFile(HOSTD_BROWSER_BRIDGE_FILE);
    if (hostdBridge) {
      try {
        return await fetchBridge<RpcResult<"browser.act">>(hostdBridge, "/v1/browser/act", params, timeoutMs);
      } catch (err) {
        if (err instanceof BrowserPluginError) throw err;
        // Connection refused / hostd stopped -> fall back to standalone local engine.
      }
    }
  }

  try {
    return await getEngineForLocal(opts).act(params);
  } catch (err) {
    throw classifyEngineError(err);
  }
}

export async function runBrowserNet(
  params: RpcMethods["browser.net"]["params"],
  opts?: BrowserPluginOptions,
): Promise<RpcResult<"browser.net">> {
  if (!isAiBrowserEnabled(opts)) {
    throw new BrowserPluginError("unsupported", DISABLED_MSG);
  }

  if (opts?.engine || opts?.inHostd) {
    try {
      return await getEngineForLocal(opts).inspectNetwork(params);
    } catch (err) {
      throw classifyEngineError(err);
    }
  }

  const bridgeFile = opts?.bridgePath ?? HOSTD_BROWSER_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgeFile);
  if (bridge) {
    try {
      return await fetchBridge<RpcResult<"browser.net">>(bridge, "/v1/browser/net", params, 15_000);
    } catch (err) {
      if (err instanceof BrowserPluginError) throw err;
    }
  }

  try {
    return await getEngineForLocal(opts).inspectNetwork(params);
  } catch (err) {
    throw classifyEngineError(err);
  }
}

export async function runBrowserScript(
  params: RpcMethods["browser.run"]["params"],
  opts?: BrowserPluginOptions,
): Promise<RpcResult<"browser.run">> {
  if (!isAiBrowserEnabled(opts)) {
    throw new BrowserPluginError("unsupported", DISABLED_MSG);
  }

  if (opts?.engine || opts?.inHostd) {
    try {
      return await getEngineForLocal(opts).runScript(params);
    } catch (err) {
      throw classifyEngineError(err);
    }
  }

  const timeoutMs = Math.max(30_000, (params.timeoutMs ?? 60_000) + 15_000);
  const bridgeFile = opts?.bridgePath ?? HOSTD_BROWSER_BRIDGE_FILE;
  const bridge = readBridgeFile(bridgeFile);
  if (bridge) {
    try {
      return await fetchBridge<RpcResult<"browser.run">>(bridge, "/v1/browser/run", params, timeoutMs);
    } catch (err) {
      if (err instanceof BrowserPluginError) throw err;
    }
  }

  try {
    return await getEngineForLocal(opts).runScript(params);
  } catch (err) {
    throw classifyEngineError(err);
  }
}

export async function runBrowserDoctor(opts?: BrowserPluginOptions): Promise<{
  enabled: boolean;
  resident: boolean;
  platform: string;
  chromePath: string | null;
  headlessShell: boolean;
  headedPath: string | null;
  spacesCount: number;
  note: string;
}> {
  const enabled = isAiBrowserEnabled(opts);
  const hostdBridge = !opts?.inHostd ? readBridgeFile(opts?.bridgePath ?? HOSTD_BROWSER_BRIDGE_FILE) : null;
  let resident = Boolean(opts?.inHostd);
  let spacesCount = 0;
  let statusChromePath: string | null = null;

  if (hostdBridge) {
    try {
      const st = await fetchBridge<RpcResult<"browser.status">>(hostdBridge, "/v1/browser/status", undefined, 3_000);
      resident = true;
      spacesCount = Array.isArray(st.spaces) ? st.spaces.length : 0;
      if (typeof st.chromePath === "string" && st.chromePath.trim()) {
        statusChromePath = st.chromePath.trim();
      }
    } catch {
      resident = false;
    }
  } else if (opts?.engine || opts?.inHostd) {
    const st = await getEngineForLocal(opts).getStatus();
    spacesCount = st.spaces.length;
    if (typeof st.chromePath === "string" && st.chromePath.trim()) {
      statusChromePath = st.chromePath.trim();
    }
  }

  const headlessBin = await findChromiumBinary(process.platform, process.env, { preferHeadlessShell: true }).catch(() => null);
  const headedBin = await findChromiumBinary(process.platform, process.env, { headedOnly: true }).catch(() => null);
  const chromePath = statusChromePath ?? headlessBin;
  const isCef = Boolean(chromePath && /^herdr-pocket-cef\b|\bcef\b/i.test(chromePath));
  const headlessShell = !isCef && Boolean(chromePath && /headless.?shell/i.test(chromePath));
  const note = chromePath
    ? isCef
      ? `已就绪（${chromePath}，独立 CEF 158 渲染引擎，零窗口抢焦）`
      : headlessShell
        ? `已就绪（${chromePath}，原生无头 Shell，零窗口抢焦）`
        : `已就绪（${chromePath}，--headless=new 无窗口抢焦模式）`
    : "未检测到 Chrome / Chromium / Edge / Brave，请安装任意 Chromium 内核浏览器或设置 CHROME_PATH";

  return {
    enabled,
    resident,
    platform: process.platform,
    chromePath,
    headlessShell,
    headedPath: headedBin,
    spacesCount,
    note,
  };
}

export async function shutdownBrowserPluginCdp(): Promise<void> {
  await stopResidentBrowserBridge();
  sharedEngine?.shutdown();
  sharedEngine = null;
  usedLocalFallback = false;
}
