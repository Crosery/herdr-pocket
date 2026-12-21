/**
 * Pure-Node bidirectional QQ Open Platform Bot v2 WebSocket bridge for Herdr Pocket Relay.
 *
 * Architecture:
 * - Zero external SDK dependencies: uses `ws` + native `fetch` against QQ official endpoints:
 *   - Token: `POST https://bots.qq.com/app/getAppAccessToken` (single-flight cached + 401 refresh)
 *   - Gateway: `GET https://api.sgroup.qq.com/gateway`
 *   - WS handshake: Hello (`op:10`) -> Identify (`op:2`, intents `1 << 25` GROUP_AND_C2C) + Heartbeat (`op:1`)
 *   - Send: `POST https://api.sgroup.qq.com/v2/{users|groups}/{id}/messages` (passive `msg_id` & proactive)
 * - Credentials (`appId`, `appSecret`, `ownerOpenId`) live strictly inside ConfigStore's
 *   AES-256-GCM sealed storage; `appSecret` never appears in API responses or logs.
 */
import WebSocket from "ws";
import type {
  AssistantConnectorConfig,
  AssistantConnectorLiveState,
  AssistantConnectorTestResult,
  AssistantOrigin,
} from "@herdr-pocket/protocol";
import type { ConnectorSecretRecord, QqConnectorSecret } from "./configstore.ts";
import {
  generatePairingCode,
  normalizePairingCandidate,
  splitFeishuReplyChunks,
} from "./feishuBridge.ts";

// ---------------------------------------------------------------------------
// Documented Named Constants
// ---------------------------------------------------------------------------

const QQ_TOKEN_ENDPOINT = "https://bots.qq.com/app/getAppAccessToken";
const QQ_API_BASE = "https://api.sgroup.qq.com";
const QQ_DEFAULT_WS_URL = "wss://api.sgroup.qq.com/websocket";
/** QQ Open Platform gateway intent bit for GROUP_AT_MESSAGE_CREATE & C2C_MESSAGE_CREATE. */
export const QQ_INTENT_GROUP_AND_C2C = 1 << 25;
/** Refresh cached AppAccessToken 60s before platform expiry. */
const QQ_TOKEN_REFRESH_MARGIN_MS = 60_000;
const QQ_MIN_TOKEN_TTL_S = 120;
const QQ_API_TIMEOUT_MS = 12_000;
const QQ_WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const QQ_DEFAULT_HEARTBEAT_MS = 41_250;
const QQ_MIN_HEARTBEAT_MS = 10_000;
const QQ_LIVENESS_MULTIPLIER = 2.5;
const QQ_DEFAULT_RECONNECT_BASE_MS = 3_000;
const QQ_MAX_RECONNECT_DELAY_MS = 60_000;
const QQ_BACKOFF_JITTER_CAP_MS = 1_500;
const QQ_MAX_BACKOFF_EXP = 5;
/** Minimum sustained READY uptime before resetting reconnect backoff attempt counter. */
const QQ_SUSTAINED_HEALTHY_MS = 10_000;
/** QQ passive reply window (~5 min); keep a 30s safety margin before falling back to proactive push. */
const QQ_PASSIVE_WINDOW_MS = 4.5 * 60_000;
const QQ_MAX_PASSIVE_REPLIES = 512;
const QQ_MAX_SEEN_MESSAGES = 4_096;
const QQ_MAX_CONCURRENT_INBOUND = 8;
const QQ_MAX_QUEUED_INBOUND = 64;
const QQ_MAX_REPLY_CHARS = 2_000;
const QQ_NOTICE_COOLDOWN_MS = 60 * 60_000;
const QQ_MAX_NOTICE_COOLDOWNS = 1_024;
const QQ_TOKEN_INVALID_CODES = new Set([11242, 11243, 11244, 11251, 11252, 11253, 304002]);
const QQ_WS_AUTH_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014, 4914, 4915]);
const SAFE_OPENID_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/;

export function isSafeQqOpenId(value: string): boolean {
  const id = value.trim();
  if (!id || id === "." || id === ".." || id.includes("..")) return false;
  return SAFE_OPENID_RE.test(id);
}

export function validateQqGatewayUrl(rawUrl: unknown, allowTestLoopback = false): string {
  const candidate = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!candidate) return QQ_DEFAULT_WS_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password) return QQ_DEFAULT_WS_URL;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (allowTestLoopback && (parsed.protocol === "ws:" || parsed.protocol === "wss:") && (host === "127.0.0.1" || host === "localhost")) {
      return parsed.href;
    }
    if (
      parsed.protocol === "wss:" &&
      (parsed.port === "" || parsed.port === "443") &&
      (host === "qq.com" || host.endsWith(".qq.com"))
    ) {
      return parsed.href;
    }
    return QQ_DEFAULT_WS_URL;
  } catch {
    return QQ_DEFAULT_WS_URL;
  }
}

class QqPermanentAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QqPermanentAuthError";
  }
}

export function cleanQqInboundText(raw: string): string {
  return raw
    .replace(/<@![^>]+>/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export interface QqApiClientOptions {
  appId: string;
  appSecret: string;
  tokenUrlOverride?: string;
  apiBaseOverride?: string;
  allowTestGatewayUrl?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class QqApiClient {
  readonly appId: string;
  private readonly appSecret: string;
  private readonly tokenUrl: string;
  private readonly apiBase: string;
  private readonly allowTestGatewayUrl: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(opts: QqApiClientOptions) {
    this.appId = opts.appId;
    this.appSecret = opts.appSecret;
    this.tokenUrl = opts.tokenUrlOverride ?? QQ_TOKEN_ENDPOINT;
    this.apiBase = (opts.apiBaseOverride ?? QQ_API_BASE).replace(/\/+$/, "");
    this.allowTestGatewayUrl =
      opts.allowTestGatewayUrl === true ||
      this.apiBase.startsWith("http://127.0.0.1") ||
      this.apiBase.startsWith("http://localhost");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken && this.now() < this.cachedToken.expiresAt) {
      return this.cachedToken.token;
    }
    if (!forceRefresh && this.inflightToken) return this.inflightToken;
    const req = (async () => {
      const res = await this.fetchImpl(this.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
        redirect: "error",
        signal: AbortSignal.timeout(QQ_API_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as {
        access_token?: string;
        expires_in?: number | string;
        message?: string;
        msg?: string;
        code?: number;
      } | null;
      const tok = typeof body?.access_token === "string" ? body.access_token.trim() : "";
      if (!res.ok || !tok) {
        this.cachedToken = null;
        const msg = `QQ 鉴权失败：${body?.message || body?.msg || `HTTP ${res.status}`}`;
        if (
          res.status === 401 ||
          res.status === 403 ||
          (typeof body?.code === "number" && QQ_TOKEN_INVALID_CODES.has(body.code))
        ) {
          throw new QqPermanentAuthError(msg);
        }
        throw new Error(msg);
      }
      const ttlS = Math.max(QQ_MIN_TOKEN_TTL_S, Number(body?.expires_in ?? 7200));
      this.cachedToken = {
        token: tok,
        expiresAt: this.now() + Math.max(30_000, ttlS * 1000 - QQ_TOKEN_REFRESH_MARGIN_MS),
      };
      return tok;
    })();
    this.inflightToken = req;
    try {
      return await req;
    } finally {
      if (this.inflightToken === req) this.inflightToken = null;
    }
  }

  async getGatewayUrl(): Promise<string> {
    const token = await this.getAccessToken();
    const res = await this.fetchImpl(`${this.apiBase}/gateway`, {
      method: "GET",
      headers: { Authorization: `QQBot ${token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(QQ_API_TIMEOUT_MS),
    });
    if (res.status === 401) {
      const fresh = await this.getAccessToken(true);
      const retry = await this.fetchImpl(`${this.apiBase}/gateway`, {
        method: "GET",
        headers: { Authorization: `QQBot ${fresh}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(QQ_API_TIMEOUT_MS),
      });
      const retryBody = (await retry.json().catch(() => null)) as { url?: string } | null;
      return validateQqGatewayUrl(retryBody?.url, this.allowTestGatewayUrl);
    }
    const body = (await res.json().catch(() => null)) as { url?: string } | null;
    return validateQqGatewayUrl(body?.url, this.allowTestGatewayUrl);
  }

  async sendText(opts: {
    targetId: string;
    scope: "c2c" | "group";
    text: string;
    msgId?: string;
    msgSeq?: number;
  }): Promise<{ ok: boolean; id?: string; error?: string }> {
    const targetId = opts.targetId.trim();
    if (!isSafeQqOpenId(targetId)) {
      return { ok: false, error: "QQ 目标标识格式不合法" };
    }
    const path =
      opts.scope === "group"
        ? `/v2/groups/${encodeURIComponent(targetId)}/messages`
        : `/v2/users/${encodeURIComponent(targetId)}/messages`;
    const payload: Record<string, unknown> = { content: opts.text, msg_type: 0 };
    if (opts.msgId) {
      payload.msg_id = opts.msgId;
      payload.msg_seq = Math.max(1, Math.round(opts.msgSeq ?? 1));
    }

    let token = await this.getAccessToken();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await this.fetchImpl(`${this.apiBase}${path}`, {
        method: "POST",
        headers: {
          Authorization: `QQBot ${token}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(QQ_API_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as {
        id?: string;
        code?: number;
        message?: string;
        msg?: string;
      } | null;
      if (res.ok && (!body?.code || body.code === 0)) {
        return { ok: true, ...(typeof body?.id === "string" ? { id: body.id } : {}) };
      }
      const isInvalidToken =
        res.status === 401 || (typeof body?.code === "number" && QQ_TOKEN_INVALID_CODES.has(body.code));
      if (attempt === 0 && isInvalidToken) {
        token = await this.getAccessToken(true);
        continue;
      }
      return {
        ok: false,
        error: String(body?.message || body?.msg || (body?.code ? `code=${body.code}` : `HTTP ${res.status}`)),
      };
    }
    return { ok: false, error: "qq_send_failed" };
  }
}

export interface QqBridgeInboundRequest {
  connectorId: string;
  channelLabel: string;
  senderOpenId: string;
  isOwner: boolean;
  chatId: string;
  isGroup: boolean;
  messageId: string;
  text: string;
  origin: AssistantOrigin;
}

export interface QqBridgeDeps {
  getSecret: (connectorId: string) => ConnectorSecretRecord | null;
  saveSecret: (connectorId: string, secret: QqConnectorSecret, actor: string) => void;
  onMetadataUpdated?: (
    connectorId: string,
    patch: { botName?: string; ownerPaired?: boolean },
  ) => void;
  askAssistant: (req: QqBridgeInboundRequest) => Promise<string>;
  onStateChanged?: () => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  tokenUrlOverride?: string;
  apiBaseOverride?: string;
  allowTestGatewayUrl?: boolean;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocket;
  heartbeatIntervalOverrideMs?: number;
  reconnectBaseMs?: number;
  now?: () => number;
}

interface ManagedQqRuntime {
  connectorId: string;
  label: string;
  secretFingerprint: string;
  secret: QqConnectorSecret;
  api: QqApiClient;
  ws: WebSocket | null;
  wsState: "connecting" | "connected" | "reconnecting" | "failed";
  wsError?: string;
  botName: string;
  pairingCode?: string;
  lastSeq: number | null;
  heartbeatMs: number;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  livenessTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  healthyResetTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  forceRefreshNextToken: boolean;
  generation: number;
  passiveReplies: Map<string, { scope: "c2c" | "group"; targetId: string; msgId: string; at: number; nextSeq: number }>;
  lastInboundAt?: number;
  lastOutboundAt?: number;
}

export class QqBridgeManager {
  private readonly deps: QqBridgeDeps;
  private readonly now: () => number;
  private readonly runtimes = new Map<string, ManagedQqRuntime>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly noticeCooldowns = new Map<string, number>();
  private activeInbound = 0;
  private queuedInbound = 0;
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  constructor(deps: QqBridgeDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private getQqSecret(connectorId: string): QqConnectorSecret | null {
    const rec = this.deps.getSecret(connectorId);
    return rec?.kind === "qq" ? rec : null;
  }

  sync(connectors: readonly AssistantConnectorConfig[]): void {
    if (this.closed) return;
    const activeIds = new Set<string>();
    for (const conn of connectors) {
      if (conn.kind !== "qq" || !conn.enabled) continue;
      const secret = this.getQqSecret(conn.id);
      if (!secret || !secret.appId || !secret.appSecret) continue;
      activeIds.add(conn.id);

      const fp = `${secret.appId}:${secret.appSecret}:${secret.ownerOpenId ?? ""}`;
      const existing = this.runtimes.get(conn.id);
      if (existing && existing.secretFingerprint === fp) {
        existing.label = conn.label || existing.label;
        continue;
      }
      if (existing) {
        this.stopRuntime(existing);
        this.runtimes.delete(conn.id);
      }
      this.startRuntime(conn.id, conn.label || "QQ", secret);
    }
    for (const [id, rt] of this.runtimes) {
      if (!activeIds.has(id)) {
        this.stopRuntime(rt);
        this.runtimes.delete(id);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const rt of this.runtimes.values()) this.stopRuntime(rt);
    this.runtimes.clear();
    this.chatQueues.clear();
  }

  private clearTimers(rt: ManagedQqRuntime): void {
    if (rt.heartbeatTimer) { clearTimeout(rt.heartbeatTimer); rt.heartbeatTimer = null; }
    if (rt.livenessTimer) { clearTimeout(rt.livenessTimer); rt.livenessTimer = null; }
    if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
    if (rt.healthyResetTimer) { clearTimeout(rt.healthyResetTimer); rt.healthyResetTimer = null; }
  }

  private dropSocket(rt: ManagedQqRuntime): void {
    const ws = rt.ws;
    rt.ws = null;
    if (!ws) return;
    try { ws.removeAllListeners(); } catch {}
    ws.on("error", () => {});
    try { ws.terminate(); } catch {}
  }

  private stopRuntime(rt: ManagedQqRuntime): void {
    rt.generation += 1;
    this.clearTimers(rt);
    this.dropSocket(rt);
  }

  enrichConnector(conn: AssistantConnectorConfig): AssistantConnectorConfig {
    if (conn.kind !== "qq") return conn;
    const secret = this.getQqSecret(conn.id);
    const isManaged = Boolean(secret) || Boolean(conn.endpoint?.startsWith("qq://"));
    if (!isManaged) return conn;

    const rt = this.runtimes.get(conn.id);
    if (!conn.enabled) {
      return {
        ...conn,
        ownerPaired: Boolean(secret?.ownerOpenId),
        ...(secret?.botName ? { botName: secret.botName } : {}),
        liveState: "paused",
      };
    }
    if (!secret || !secret.appId || !secret.appSecret) {
      return {
        ...conn,
        ownerPaired: false,
        liveState: "needs_credentials",
        liveError: "尚未保存 QQ 机器人 AppSecret，请通过扫码或手动填入凭证。",
      };
    }
    const ownerPaired = Boolean(secret.ownerOpenId);
    const botName = rt?.botName || secret.botName || conn.botName;
    let liveState: AssistantConnectorLiveState = rt?.wsState ?? "connecting";
    if (liveState === "connected" && !ownerPaired) {
      liveState = "needs_pairing";
    }
    return {
      ...conn,
      ...(botName ? { botName } : {}),
      ownerPaired,
      ...(!ownerPaired && rt?.pairingCode ? { pairingCode: rt.pairingCode } : {}),
      liveState,
      ...(rt?.wsError ? { liveError: rt.wsError } : {}),
      ...(rt?.lastInboundAt !== undefined ? { lastInboundAt: rt.lastInboundAt } : {}),
      ...(rt?.lastOutboundAt !== undefined ? { lastOutboundAt: rt.lastOutboundAt } : {}),
    };
  }

  async verifyManualCredentials(appIdRaw: string, appSecretRaw: string): Promise<{ appId: string }> {
    const appId = appIdRaw.trim();
    const appSecret = appSecretRaw.trim();
    if (!appId || appId.length < 4 || appId.length > 64 || /\s/.test(appId)) {
      throw new Error("QQ 机器人 AppID 格式无效");
    }
    if (!appSecret || appSecret.length < 6 || appSecret.length > 256 || /\s/.test(appSecret)) {
      throw new Error("QQ 机器人 AppSecret 格式无效");
    }
    const api = new QqApiClient({
      appId,
      appSecret,
      tokenUrlOverride: this.deps.tokenUrlOverride,
      apiBaseOverride: this.deps.apiBaseOverride,
      fetchImpl: this.deps.fetchImpl,
      now: this.now,
    });
    await api.getAccessToken(true);
    return { appId };
  }

  async testConnector(connectorId: string): Promise<AssistantConnectorTestResult> {
    const testedAt = this.now();
    const secret = this.getQqSecret(connectorId);
    if (!secret || !secret.appId || !secret.appSecret) {
      return {
        ok: false,
        testedAt,
        message: "缺少 QQ 机器人凭证，请通过扫码接入或填写 AppID 与 AppSecret。",
      };
    }
    const api = new QqApiClient({
      appId: secret.appId,
      appSecret: secret.appSecret,
      tokenUrlOverride: this.deps.tokenUrlOverride,
      apiBaseOverride: this.deps.apiBaseOverride,
      fetchImpl: this.deps.fetchImpl,
      now: this.now,
    });
    try {
      await api.getAccessToken(true);
      const rt = this.runtimes.get(connectorId);
      if (!secret.ownerOpenId) {
        const code = rt?.pairingCode ?? generatePairingCode();
        if (rt && !rt.pairingCode) rt.pairingCode = code;
        return {
          ok: true,
          testedAt,
          message: `QQ 机器人（${secret.appId}）鉴权通过；请在 QQ 私聊发送配对码 ${code} 完成主人绑定。`,
        };
      }
      const wsDesc =
        rt?.wsState === "connected"
          ? "长连接在线，可直接私聊或在群里 @ 机器人"
          : rt?.wsState === "failed"
            ? `长连接异常（${rt.wsError || "请检查机器人权限"}）`
            : "凭证有效，长连接正在建立中";
      return {
        ok: rt?.wsState !== "failed",
        testedAt,
        message: `QQ 机器人（${secret.appId}）· ${wsDesc}`,
      };
    } catch (err) {
      return {
        ok: false,
        testedAt,
        message: (err as Error).message || "QQ 机器人凭证验证失败",
      };
    }
  }

  async sendProactiveToOwners(text: string): Promise<number> {
    const clean = text.trim();
    if (!clean) return 0;
    let sent = 0;
    for (const rt of this.runtimes.values()) {
      if (!rt.secret.ownerOpenId || rt.wsState === "failed") continue;
      const res = await this.sendChunks(rt, "c2c", rt.secret.ownerOpenId, clean);
      if (res.ok) sent += 1;
    }
    return sent;
  }

  async sendOutbound(opts: {
    text: string;
    threadId?: string;
    replyToMessageId?: string;
    chatType?: "dm" | "group" | "thread" | "system";
    connectorId?: string;
  }): Promise<{ ok: boolean; externalMessageId?: string; sentChunks: number; totalChunks: number; error?: string }> {
    const clean = opts.text.trim();
    if (!clean) return { ok: false, sentChunks: 0, totalChunks: 0, error: "empty_text" };
    const candidates = opts.connectorId
      ? [this.runtimes.get(opts.connectorId)].filter((rt): rt is ManagedQqRuntime => Boolean(rt))
      : [...this.runtimes.values()].filter((rt) => rt.wsState !== "failed");
    const rt = candidates[0];
    if (!rt) return { ok: false, sentChunks: 0, totalChunks: 0, error: "qq_not_connected" };
    const targetId = (opts.threadId || rt.secret.ownerOpenId || "").trim();
    if (!targetId) {
      return { ok: false, sentChunks: 0, totalChunks: 0, error: "qq_owner_not_paired" };
    }
    const passive = rt.passiveReplies.get(targetId);
    const scope: "c2c" | "group" =
      opts.chatType === "group" ? "group" : passive ? passive.scope : "c2c";
    const activeMsgId =
      opts.replyToMessageId ??
      (passive && this.now() - passive.at < QQ_PASSIVE_WINDOW_MS ? passive.msgId : undefined);
    const startSeq = passive && activeMsgId === passive.msgId ? passive.nextSeq : 1;
    const res = await this.sendChunks(rt, scope, targetId, clean, activeMsgId, startSeq);
    if (passive && activeMsgId === passive.msgId) {
      passive.nextSeq = startSeq + Math.max(1, res.sentChunks);
    }
    return res;
  }

  private async sendChunks(
    rt: ManagedQqRuntime,
    scope: "c2c" | "group",
    targetId: string,
    text: string,
    msgId?: string,
    startSeq = 1,
  ): Promise<{ ok: boolean; externalMessageId?: string; sentChunks: number; totalChunks: number; error?: string }> {
    const chunks = splitFeishuReplyChunks(text, QQ_MAX_REPLY_CHARS);
    let sentChunks = 0;
    let firstId = "";
    for (let i = 0; i < chunks.length; i += 1) {
      const res = await rt.api.sendText({
        targetId,
        scope,
        text: chunks[i]!,
        ...(msgId ? { msgId, msgSeq: startSeq + i } : {}),
      });
      if (!res.ok) {
        return {
          ok: false,
          sentChunks,
          totalChunks: chunks.length,
          ...(firstId ? { externalMessageId: firstId } : {}),
          error: res.error || "qq_send_failed",
        };
      }
      if (i === 0 && res.id) firstId = res.id;
      sentChunks += 1;
    }
    rt.lastOutboundAt = this.now();
    this.deps.onStateChanged?.();
    return {
      ok: true,
      sentChunks,
      totalChunks: chunks.length,
      ...(firstId ? { externalMessageId: firstId } : {}),
    };
  }

  private startRuntime(connectorId: string, label: string, secret: QqConnectorSecret): void {
    const api = new QqApiClient({
      appId: secret.appId,
      appSecret: secret.appSecret,
      tokenUrlOverride: this.deps.tokenUrlOverride,
      apiBaseOverride: this.deps.apiBaseOverride,
      allowTestGatewayUrl: this.deps.allowTestGatewayUrl,
      fetchImpl: this.deps.fetchImpl,
      now: this.now,
    });
    const rt: ManagedQqRuntime = {
      connectorId,
      label,
      secretFingerprint: `${secret.appId}:${secret.appSecret}:${secret.ownerOpenId ?? ""}`,
      secret: { ...secret },
      api,
      ws: null,
      wsState: "connecting",
      botName: secret.botName ?? "",
      pairingCode: secret.ownerOpenId ? undefined : generatePairingCode(),
      lastSeq: null,
      heartbeatMs: QQ_DEFAULT_HEARTBEAT_MS,
      heartbeatTimer: null,
      livenessTimer: null,
      reconnectTimer: null,
      healthyResetTimer: null,
      reconnectAttempt: 0,
      forceRefreshNextToken: false,
      generation: 1,
      passiveReplies: new Map(),
    };
    this.runtimes.set(connectorId, rt);
    void this.connectLoop(rt, rt.generation, true);
  }

  private scheduleReconnectDelay(rt: ManagedQqRuntime, gen: number, delayMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.closed || rt.generation !== gen || this.runtimes.get(rt.connectorId) !== rt) {
        resolve(false);
        return;
      }
      if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = setTimeout(() => {
        rt.reconnectTimer = null;
        resolve(!this.closed && rt.generation === gen && this.runtimes.get(rt.connectorId) === rt);
      }, Math.max(15, delayMs));
      rt.reconnectTimer.unref?.();
    });
  }

  private async connectLoop(rt: ManagedQqRuntime, gen: number, initial: boolean): Promise<void> {
    this.clearTimers(rt);
    this.dropSocket(rt);
    if (this.closed || rt.generation !== gen || this.runtimes.get(rt.connectorId) !== rt) return;
    rt.wsState = initial ? "connecting" : "reconnecting";
    this.deps.onStateChanged?.();

    const base = this.deps.reconnectBaseMs ?? QQ_DEFAULT_RECONNECT_BASE_MS;
    let waitFirst = !initial;

    while (!this.closed && rt.generation === gen && this.runtimes.get(rt.connectorId) === rt) {
      if (waitFirst) {
        const expPower = Math.min(rt.reconnectAttempt, QQ_MAX_BACKOFF_EXP);
        const exp = Math.min(QQ_MAX_RECONNECT_DELAY_MS, base * Math.pow(2, expPower));
        const jitter = Math.floor(Math.random() * Math.min(exp, QQ_BACKOFF_JITTER_CAP_MS));
        rt.reconnectAttempt = Math.min(rt.reconnectAttempt + 1, QQ_MAX_BACKOFF_EXP);
        const ok = await this.scheduleReconnectDelay(rt, gen, exp + jitter);
        if (!ok) return;
      }
      waitFirst = true;

      try {
        const mustRefresh = rt.forceRefreshNextToken;
        rt.forceRefreshNextToken = false;
        const token = await rt.api.getAccessToken(mustRefresh);
        const wsUrl = await rt.api.getGatewayUrl();
        if (this.closed || rt.generation !== gen) return;
        const opened = await this.openSocket(rt, wsUrl, token, gen);
        if (opened) return;
      } catch (err) {
        if (this.closed || rt.generation !== gen) return;
        if (err instanceof QqPermanentAuthError) {
          rt.wsState = "failed";
          rt.wsError = err.message.slice(0, 200);
          this.deps.onStateChanged?.();
          this.deps.onEvent?.("warn", "qq permanent auth failure", {
            connectorId: rt.connectorId,
            error: rt.wsError,
          });
          return;
        }
        rt.wsState = "reconnecting";
        rt.wsError = (err as Error).message?.slice(0, 200) || "QQ 网关连接失败";
        this.deps.onStateChanged?.();
        this.deps.onEvent?.("warn", "qq gateway connect error", {
          connectorId: rt.connectorId,
          error: rt.wsError,
        });
      }
    }
  }

  private openSocket(rt: ManagedQqRuntime, url: string, token: string, gen: number): Promise<boolean> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = this.deps.webSocketFactory ? this.deps.webSocketFactory(url) : new WebSocket(url);
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => finish(false), QQ_WS_HANDSHAKE_TIMEOUT_MS);
      timer.unref?.();

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("error", onFail);
        ws.off("close", onFail);
        if (!ok) {
          ws.on("error", () => {});
          try { ws.terminate(); } catch {}
        }
        resolve(ok);
      };

      const onOpen = () => {
        if (this.closed || rt.generation !== gen || this.runtimes.get(rt.connectorId) !== rt) {
          finish(false);
          return;
        }
        rt.ws = ws;
        this.attachLiveSocket(rt, ws, token, gen);
        finish(true);
      };
      const onFail = () => finish(false);

      ws.once("open", onOpen);
      ws.once("error", onFail);
      ws.once("close", onFail);
    });
  }

  private resetLiveness(rt: ManagedQqRuntime, ws: WebSocket, gen: number): void {
    if (rt.livenessTimer) clearTimeout(rt.livenessTimer);
    const livenessMs = Math.max(QQ_MIN_HEARTBEAT_MS, Math.round(rt.heartbeatMs * QQ_LIVENESS_MULTIPLIER));
    rt.livenessTimer = setTimeout(() => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      this.deps.onEvent?.("warn", "qq ws liveness timeout, reconnecting", { connectorId: rt.connectorId });
      void this.connectLoop(rt, gen, false);
    }, livenessMs);
    rt.livenessTimer.unref?.();
  }

  /** Fixed-cadence heartbeat loop; never starved or reset by inbound chat traffic. */
  private startHeartbeat(rt: ManagedQqRuntime, ws: WebSocket, gen: number): void {
    if (rt.heartbeatTimer) {
      clearTimeout(rt.heartbeatTimer);
      rt.heartbeatTimer = null;
    }
    const scheduleBeat = () => {
      rt.heartbeatTimer = setTimeout(() => {
        if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ op: 1, d: rt.lastSeq }));
          } catch {
            void this.connectLoop(rt, gen, false);
            return;
          }
        }
        scheduleBeat();
      }, rt.heartbeatMs);
      rt.heartbeatTimer.unref?.();
    };
    scheduleBeat();
  }

  private attachLiveSocket(rt: ManagedQqRuntime, ws: WebSocket, token: string, gen: number): void {
    const triggerReconnect = (forceRefreshToken = false) => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      if (forceRefreshToken) rt.forceRefreshNextToken = true;
      void this.connectLoop(rt, gen, false);
    };
    ws.on("close", (code: number) => triggerReconnect(QQ_WS_AUTH_CLOSE_CODES.has(code)));
    ws.on("error", () => triggerReconnect(false));
    ws.on("message", (raw: WebSocket.RawData) => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      let frame: { op?: number; s?: number; t?: string; d?: Record<string, unknown> };
      try {
        frame = JSON.parse(text) as { op?: number; s?: number; t?: string; d?: Record<string, unknown> };
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      if (typeof frame.s === "number" && Number.isFinite(frame.s)) {
        rt.lastSeq = frame.s;
      }
      const op = frame.op;
      if (op === 10) {
        const hbMs = this.deps.heartbeatIntervalOverrideMs ??
          Number((frame.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval ?? QQ_DEFAULT_HEARTBEAT_MS);
        rt.heartbeatMs = this.deps.heartbeatIntervalOverrideMs
          ? Math.max(20, this.deps.heartbeatIntervalOverrideMs)
          : Number.isFinite(hbMs) && hbMs > 0
            ? Math.max(QQ_MIN_HEARTBEAT_MS, hbMs)
            : QQ_DEFAULT_HEARTBEAT_MS;
        try {
          ws.send(
            JSON.stringify({
              op: 2,
              d: {
                token: `QQBot ${token}`,
                intents: QQ_INTENT_GROUP_AND_C2C,
                shard: [0, 1],
              },
            }),
          );
        } catch {
          triggerReconnect(false);
          return;
        }
        this.resetLiveness(rt, ws, gen);
        this.startHeartbeat(rt, ws, gen);
      } else if (op === 11) {
        this.resetLiveness(rt, ws, gen);
      } else if (op === 0) {
        this.resetLiveness(rt, ws, gen);
        const evType = typeof frame.t === "string" ? frame.t : "";
        const evData = frame.d && typeof frame.d === "object" ? frame.d : {};
        if (evType === "READY") {
          rt.wsState = "connected";
          rt.wsError = undefined;
          if (rt.healthyResetTimer) clearTimeout(rt.healthyResetTimer);
          rt.healthyResetTimer = setTimeout(() => {
            if (!this.closed && rt.generation === gen && rt.ws === ws && rt.wsState === "connected") {
              rt.reconnectAttempt = 0;
            }
          }, QQ_SUSTAINED_HEALTHY_MS);
          rt.healthyResetTimer.unref?.();
          const userObj = evData.user as { username?: string } | undefined;
          if (typeof userObj?.username === "string" && userObj.username.trim() && userObj.username.trim() !== rt.botName) {
            rt.botName = userObj.username.trim().slice(0, 64);
            rt.secret.botName = rt.botName;
            this.deps.saveSecret(rt.connectorId, rt.secret, "qq-bridge");
            this.deps.onMetadataUpdated?.(rt.connectorId, {
              botName: rt.botName,
              ownerPaired: Boolean(rt.secret.ownerOpenId),
            });
          }
          this.deps.onStateChanged?.();
          this.deps.onEvent?.("info", "qq ws ready", { connectorId: rt.connectorId });
        } else if (evType === "C2C_MESSAGE_CREATE" || evType === "GROUP_AT_MESSAGE_CREATE") {
          void this.handleQqEvent(rt, evType, evData);
        }
      } else if (op === 7 || op === 9) {
        this.deps.onEvent?.("info", `qq ws reconnect requested (op=${op})`, { connectorId: rt.connectorId });
        if (op === 9) rt.forceRefreshNextToken = true;
        void this.connectLoop(rt, gen, false);
      }
    });
  }

  /** Visible for deterministic tests: handles one decoded QQ gateway event directly. */
  async handleQqEvent(
    rtOrId: ManagedQqRuntime | string,
    eventType: "C2C_MESSAGE_CREATE" | "GROUP_AT_MESSAGE_CREATE",
    data: Record<string, unknown>,
  ): Promise<void> {
    const rt = typeof rtOrId === "string" ? this.runtimes.get(rtOrId) : rtOrId;
    if (!rt) return;

    const isGroup = eventType === "GROUP_AT_MESSAGE_CREATE";
    const author = (data.author && typeof data.author === "object"
      ? data.author
      : {}) as { user_openid?: string; member_openid?: string; id?: string };
    const senderOpenId = (
      (isGroup ? author.member_openid : author.user_openid) ??
      author.user_openid ??
      author.id ??
      ""
    ).trim();
    const groupOpenId = typeof data.group_openid === "string" ? data.group_openid.trim() : "";
    const chatId = isGroup ? groupOpenId : senderOpenId;
    const messageId = typeof data.id === "string" ? data.id.trim() : "";
    const rawContent = typeof data.content === "string" ? data.content : "";
    const text = cleanQqInboundText(rawContent);
    if (!senderOpenId || !chatId || !messageId || !text) return;

    const dedupKey = `${rt.connectorId}:${messageId}`;
    if (this.seenMessageIds.has(dedupKey)) return;
    this.seenMessageIds.set(dedupKey, this.now());
    while (this.seenMessageIds.size > QQ_MAX_SEEN_MESSAGES) {
      const oldest = this.seenMessageIds.keys().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
      else break;
    }

    const scope: "c2c" | "group" = isGroup ? "group" : "c2c";
    rt.passiveReplies.delete(chatId);
    rt.passiveReplies.set(chatId, {
      scope,
      targetId: chatId,
      msgId: messageId,
      at: this.now(),
      nextSeq: 1,
    });
    while (rt.passiveReplies.size > QQ_MAX_PASSIVE_REPLIES) {
      const oldest = rt.passiveReplies.keys().next().value;
      if (oldest) rt.passiveReplies.delete(oldest);
      else break;
    }

    if (!rt.secret.ownerOpenId) {
      if (!isGroup && rt.pairingCode && normalizePairingCandidate(text) === rt.pairingCode) {
        rt.secret.ownerOpenId = senderOpenId;
        rt.secretFingerprint = `${rt.secret.appId}:${rt.secret.appSecret}:${senderOpenId}`;
        rt.pairingCode = undefined;
        rt.lastInboundAt = this.now();
        this.deps.saveSecret(rt.connectorId, rt.secret, "qq-pairing");
        this.deps.onMetadataUpdated?.(rt.connectorId, { ownerPaired: true });
        this.deps.onStateChanged?.();
        await this.sendChunks(
          rt,
          "c2c",
          senderOpenId,
          "配对成功！我是你的 Herdr Pocket 私人助理，以后直接在 QQ 给我发消息就能聊。",
          messageId,
          1,
        );
        this.deps.onEvent?.("info", "qq owner paired", { connectorId: rt.connectorId });
        return;
      }
      if (!isGroup) {
        await this.sendRateLimitedNotice(
          rt,
          senderOpenId,
          messageId,
          `pair:${rt.connectorId}:${senderOpenId}`,
          "还没有完成主人配对，请在 Herdr Pocket「社交账号 → QQ」里复制配对码发给我即可绑定。",
        );
      }
      return;
    }

    const allowed =
      senderOpenId === rt.secret.ownerOpenId ||
      Boolean(rt.secret.allowedOpenIds?.includes(senderOpenId));
    if (!allowed) {
      if (!isGroup) {
        await this.sendRateLimitedNotice(
          rt,
          senderOpenId,
          messageId,
          `unauth:${rt.connectorId}:${senderOpenId}`,
          "当前仅对已绑定的主人开放对话权限。",
        );
      }
      return;
    }

    rt.lastInboundAt = this.now();
    this.enqueueChatTurn(rt, {
      chatId,
      scope,
      senderOpenId,
      messageId,
      isGroup,
      text,
      isOwner: senderOpenId === rt.secret.ownerOpenId,
    });
  }

  private async sendRateLimitedNotice(
    rt: ManagedQqRuntime,
    targetId: string,
    msgId: string,
    key: string,
    text: string,
  ): Promise<void> {
    const now = this.now();
    const prev = this.noticeCooldowns.get(key) ?? 0;
    if (now - prev < QQ_NOTICE_COOLDOWN_MS) return;
    this.noticeCooldowns.delete(key);
    this.noticeCooldowns.set(key, now);
    while (this.noticeCooldowns.size > QQ_MAX_NOTICE_COOLDOWNS) {
      const oldest = this.noticeCooldowns.keys().next().value;
      if (oldest) this.noticeCooldowns.delete(oldest);
      else break;
    }
    await this.sendChunks(rt, "c2c", targetId, text, msgId, 1).catch(() => {});
  }

  private async acquireSlot(): Promise<boolean> {
    if (this.activeInbound < QQ_MAX_CONCURRENT_INBOUND) {
      this.activeInbound += 1;
      return true;
    }
    if (this.queuedInbound >= QQ_MAX_QUEUED_INBOUND) return false;
    this.queuedInbound += 1;
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.queuedInbound -= 1;
    this.activeInbound += 1;
    return true;
  }

  private releaseSlot(): void {
    this.activeInbound = Math.max(0, this.activeInbound - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  private enqueueChatTurn(
    rt: ManagedQqRuntime,
    turn: {
      chatId: string;
      scope: "c2c" | "group";
      senderOpenId: string;
      messageId: string;
      isGroup: boolean;
      text: string;
      isOwner: boolean;
    },
  ): void {
    const queueKey = `${rt.connectorId}:${turn.chatId}`;
    const prev = this.chatQueues.get(queueKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.closed) return;
        const acquired = await this.acquireSlot();
        if (!acquired) {
          await this.sendChunks(
            rt,
            turn.scope,
            turn.chatId,
            "现在同时处理的消息太多了，稍等几秒再发给我试试。",
            turn.messageId,
            1,
          ).catch(() => {});
          return;
        }
        if (this.closed) {
          this.releaseSlot();
          return;
        }
        try {
          const replyText = await this.deps.askAssistant({
            connectorId: rt.connectorId,
            channelLabel: rt.label || "QQ",
            senderOpenId: turn.senderOpenId,
            isOwner: turn.isOwner,
            chatId: turn.chatId,
            isGroup: turn.isGroup,
            messageId: turn.messageId,
            text: turn.text,
            origin: {
              channel: "qq",
              chatType: turn.isGroup ? "group" : "dm",
              sender: turn.senderOpenId.slice(-8),
              senderId: turn.senderOpenId,
              threadId: turn.chatId,
              externalMessageId: turn.messageId,
              connectorId: rt.connectorId,
              channelLabel: rt.label || "QQ",
              direction: "inbound",
            },
          });
          const passive = rt.passiveReplies.get(turn.chatId);
          const startSeq = passive && passive.msgId === turn.messageId ? passive.nextSeq : 1;
          const sendRes = await this.sendChunks(
            rt,
            turn.scope,
            turn.chatId,
            replyText || "收到，但这次没生成可显示的回复。",
            turn.messageId,
            startSeq,
          );
          if (passive && passive.msgId === turn.messageId) {
            passive.nextSeq = startSeq + Math.max(1, sendRes.sentChunks);
          }
          this.deps.onEvent?.("info", "qq turn replied", {
            connectorId: rt.connectorId,
            chatId: turn.chatId.slice(-8),
          });
        } catch (err) {
          this.deps.onEvent?.("error", "qq turn failed", {
            connectorId: rt.connectorId,
            error: (err as Error).message,
          });
          await this.sendChunks(
            rt,
            turn.scope,
            turn.chatId,
            "消息收到了，但助理暂时没能回复，请稍后再试。",
            turn.messageId,
            1,
          ).catch(() => {});
        } finally {
          this.releaseSlot();
        }
      })
      .finally(() => {
        if (this.chatQueues.get(queueKey) === next) {
          this.chatQueues.delete(queueKey);
        }
      });
    this.chatQueues.set(queueKey, next);
  }
}
