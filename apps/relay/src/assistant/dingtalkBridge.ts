/**
 * Pure-Node bidirectional DingTalk Stream WebSocket bridge for Herdr Pocket Relay.
 *
 * Architecture:
 * - Zero external SDK dependencies: uses `ws` + native `fetch` against official DingTalk Stream v1.0:
 *   - Register stream endpoint: `POST https://api.dingtalk.com/v1.0/gateway/connections/open`
 *   - Connect WS: `${endpoint}?ticket=${ticket}`
 *   - Respond immediately to `SYSTEM` (`ping` / `disconnect`) and `CALLBACK` (`/v1.0/im/bot/messages/get`)
 *   - Reply via callback `sessionWebhook` (verified against `dingtalk.com` HTTPS allowlist)
 *   - Connectivity probe: `POST https://api.dingtalk.com/v1.0/oauth2/accessToken`
 * - Credentials (`clientId`, `clientSecret`, `ownerStaffId`) live strictly inside ConfigStore's
 *   AES-256-GCM sealed storage; `clientSecret` never appears in API responses or logs.
 */
import WebSocket from "ws";
import {
  isOpaqueProtocolSender,
  type AssistantConnectorConfig,
  type AssistantConnectorLiveState,
  type AssistantConnectorTestResult,
  type AssistantOrigin,
} from "@herdr-pocket/protocol";
import type { ConnectorSecretRecord, DingtalkConnectorSecret } from "./configstore.ts";
import {
  generatePairingCode,
  normalizePairingCandidate,
  splitFeishuReplyChunks,
} from "./feishuBridge.ts";
import { pinHttpsHost } from "./socialProvision.ts";

// ---------------------------------------------------------------------------
// Documented Named Constants
// ---------------------------------------------------------------------------

const DINGTALK_API_BASE = "https://api.dingtalk.com";
const DINGTALK_ROBOT_TOPIC = "/v1.0/im/bot/messages/get";
const DINGTALK_STREAM_UA = "herdr-pocket-dingtalk-stream/1.0";
const DINGTALK_API_TIMEOUT_MS = 12_000;
const DINGTALK_WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const DINGTALK_WS_PING_INTERVAL_MS = 30_000;
const DINGTALK_LIVENESS_TIMEOUT_MS = 90_000;
const DINGTALK_DEFAULT_RECONNECT_BASE_MS = 3_000;
const DINGTALK_MAX_RECONNECT_DELAY_MS = 60_000;
const DINGTALK_BACKOFF_JITTER_CAP_MS = 1_500;
const DINGTALK_MAX_BACKOFF_EXP = 5;
const DINGTALK_SUSTAINED_HEALTHY_MS = 10_000;
const DINGTALK_MAX_SEEN_MESSAGES = 4_096;
const DINGTALK_MAX_CONCURRENT_INBOUND = 8;
const DINGTALK_MAX_QUEUED_INBOUND = 64;
const DINGTALK_MAX_REPLY_CHARS = 3_500;
const DINGTALK_NOTICE_COOLDOWN_MS = 60 * 60_000;
const DINGTALK_MAX_NOTICE_COOLDOWNS = 1_024;
const DINGTALK_MAX_WEBHOOK_CACHE = 512;

export interface DingtalkStreamFrame {
  specVersion?: string;
  type?: string;
  headers?: {
    messageId?: string;
    topic?: string;
    contentType?: string;
    appId?: string;
    connectionId?: string;
  };
  data?: string;
}

export interface DingtalkRobotPayload {
  msgId?: string;
  msgtype?: string;
  text?: { content?: string };
  conversationId?: string;
  conversationType?: string;
  conversationTitle?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  robotCode?: string;
  isInAtList?: boolean;
  createAt?: number;
}

export interface DingtalkBridgeInboundRequest {
  connectorId: string;
  channelLabel: string;
  senderId: string;
  senderName?: string;
  isOwner: boolean;
  conversationId: string;
  isGroup: boolean;
  messageId: string;
  text: string;
  origin: AssistantOrigin;
}

export interface DingtalkBridgeDeps {
  getSecret: (connectorId: string) => ConnectorSecretRecord | null;
  saveSecret: (connectorId: string, secret: DingtalkConnectorSecret, actor: string) => void;
  onMetadataUpdated?: (
    connectorId: string,
    patch: { botName?: string; ownerPaired?: boolean },
  ) => void;
  askAssistant: (req: DingtalkBridgeInboundRequest) => Promise<string>;
  onStateChanged?: () => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  apiBaseOverride?: string;
  allowLocalTestWebhook?: boolean;
  allowTestStreamUrl?: boolean;
  pingIntervalMs?: number;
  livenessTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocket;
  reconnectBaseMs?: number;
  now?: () => number;
}

interface StoredSessionWebhook {
  url: string;
  expiresAt?: number;
}

interface ManagedDingtalkRuntime {
  connectorId: string;
  label: string;
  secretFingerprint: string;
  secret: DingtalkConnectorSecret;
  ws: WebSocket | null;
  wsState: "connecting" | "connected" | "reconnecting" | "failed";
  wsError?: string;
  pairingCode?: string;
  generation: number;
  reconnectAttempt: number;
  pingTimer: ReturnType<typeof setTimeout> | null;
  livenessTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  healthyResetTimer: ReturnType<typeof setTimeout> | null;
  sessionWebhooks: Map<string, StoredSessionWebhook>;
  ownerConversationId?: string;
  lastInboundAt?: number;
  lastOutboundAt?: number;
}

export class DingtalkBridgeManager {
  private readonly deps: DingtalkBridgeDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly now: () => number;
  private readonly runtimes = new Map<string, ManagedDingtalkRuntime>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly noticeCooldowns = new Map<string, number>();
  private activeInbound = 0;
  private queuedInbound = 0;
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  constructor(deps: DingtalkBridgeDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.apiBase = (deps.apiBaseOverride ?? DINGTALK_API_BASE).replace(/\/+$/, "");
    this.now = deps.now ?? Date.now;
  }

  private getDingtalkSecret(connectorId: string): DingtalkConnectorSecret | null {
    const rec = this.deps.getSecret(connectorId);
    return rec?.kind === "dingtalk" ? rec : null;
  }

  private isDingtalkConnector(conn: AssistantConnectorConfig): boolean {
    if (conn.kind === "dingtalk") return true;
    const ep = (conn.endpoint ?? "").toLowerCase();
    return ep.startsWith("dingtalk://");
  }

  sync(connectors: readonly AssistantConnectorConfig[]): void {
    if (this.closed) return;
    const activeIds = new Set<string>();
    for (const conn of connectors) {
      if (!this.isDingtalkConnector(conn) || !conn.enabled) continue;
      const secret = this.getDingtalkSecret(conn.id);
      if (!secret || !secret.clientId || !secret.clientSecret) continue;
      activeIds.add(conn.id);

      const fp = `${secret.clientId}:${secret.clientSecret}:${secret.ownerStaffId ?? ""}`;
      const existing = this.runtimes.get(conn.id);
      if (existing && existing.secretFingerprint === fp) {
        existing.label = conn.label || existing.label;
        continue;
      }
      if (existing) {
        this.stopRuntime(existing);
        this.runtimes.delete(conn.id);
      }
      this.startRuntime(conn.id, conn.label || "钉钉", secret);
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

  private clearTimers(rt: ManagedDingtalkRuntime): void {
    if (rt.pingTimer) { clearTimeout(rt.pingTimer); rt.pingTimer = null; }
    if (rt.livenessTimer) { clearTimeout(rt.livenessTimer); rt.livenessTimer = null; }
    if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
    if (rt.healthyResetTimer) { clearTimeout(rt.healthyResetTimer); rt.healthyResetTimer = null; }
  }

  private stopRuntime(rt: ManagedDingtalkRuntime): void {
    rt.generation += 1;
    this.clearTimers(rt);
    const ws = rt.ws;
    rt.ws = null;
    if (ws) {
      try { ws.removeAllListeners(); } catch {}
      ws.on("error", () => {});
      try { ws.terminate(); } catch {}
    }
  }

  enrichConnector(conn: AssistantConnectorConfig): AssistantConnectorConfig {
    if (!this.isDingtalkConnector(conn)) return conn;
    const secret = this.getDingtalkSecret(conn.id);
    const isManaged = Boolean(secret) || Boolean(conn.endpoint?.startsWith("dingtalk://"));
    if (!isManaged) return conn;

    const rt = this.runtimes.get(conn.id);
    if (!conn.enabled) {
      return {
        ...conn,
        ownerPaired: Boolean(secret?.ownerStaffId),
        liveState: "paused",
      };
    }
    if (!secret || !secret.clientId || !secret.clientSecret) {
      return {
        ...conn,
        ownerPaired: false,
        liveState: "needs_credentials",
        liveError: "尚未保存钉钉应用密钥（Client Secret），请重新扫码或手动填入凭证。",
      };
    }
    const ownerPaired = Boolean(secret.ownerStaffId);
    let liveState: AssistantConnectorLiveState = rt?.wsState ?? "connecting";
    if (liveState === "connected" && !ownerPaired) {
      liveState = "needs_pairing";
    }
    return {
      ...conn,
      ownerPaired,
      ...(!ownerPaired && rt?.pairingCode ? { pairingCode: rt.pairingCode } : {}),
      liveState,
      ...(rt?.wsError ? { liveError: rt.wsError } : {}),
      ...(rt?.lastInboundAt !== undefined ? { lastInboundAt: rt.lastInboundAt } : {}),
      ...(rt?.lastOutboundAt !== undefined ? { lastOutboundAt: rt.lastOutboundAt } : {}),
    };
  }

  async verifyManualCredentials(clientIdRaw: string, clientSecretRaw: string): Promise<{ clientId: string }> {
    const clientId = clientIdRaw.trim();
    const clientSecret = clientSecretRaw.trim();
    if (!clientId || clientId.length < 4 || clientId.length > 128 || /\s/.test(clientId)) {
      throw new Error("钉钉 Client ID 格式无效");
    }
    if (!clientSecret || clientSecret.length < 6 || clientSecret.length > 256 || /\s/.test(clientSecret)) {
      throw new Error("钉钉 Client Secret 格式无效");
    }
    const tokenRes = await this.fetchAccessToken(clientId, clientSecret);
    if (!tokenRes.ok) {
      throw new Error(tokenRes.error || "钉钉凭证校验失败");
    }
    return { clientId };
  }

  async testConnector(connectorId: string): Promise<AssistantConnectorTestResult> {
    const testedAt = this.now();
    const secret = this.getDingtalkSecret(connectorId);
    if (!secret || !secret.clientId || !secret.clientSecret) {
      return {
        ok: false,
        testedAt,
        message: "缺少钉钉应用凭证，请通过扫码接入或填写 Client ID 与 Client Secret。",
      };
    }
    const tokenRes = await this.fetchAccessToken(secret.clientId, secret.clientSecret);
    if (!tokenRes.ok) {
      return {
        ok: false,
        testedAt,
        message: tokenRes.error || "钉钉 OAuth2 鉴权失败，请检查凭证。",
      };
    }
    const rt = this.runtimes.get(connectorId);
    if (!secret.ownerStaffId) {
      const code = rt?.pairingCode ?? generatePairingCode();
      if (rt && !rt.pairingCode) rt.pairingCode = code;
      return {
        ok: true,
        testedAt,
        message: `钉钉机器人凭证有效；请在钉钉私聊机器人发送配对码 ${code} 完成主人绑定。`,
      };
    }
    const wsDesc =
      rt?.wsState === "connected"
        ? "Stream 长连接在线，可直接私聊或群内 @ 机器人"
        : rt?.wsState === "failed"
          ? `Stream 连接异常（${rt.wsError || "请检查机器人 Stream 模式设置"}）`
          : "凭证有效，Stream 长连接正在建立中";
    return {
      ok: rt?.wsState !== "failed",
      testedAt,
      message: `钉钉机器人 · ${wsDesc}`,
    };
  }

  private async fetchAccessToken(
    clientId: string,
    clientSecret: string,
  ): Promise<{ ok: boolean; accessToken?: string; error?: string }> {
    try {
      const res = await this.fetchImpl(`${this.apiBase}/v1.0/oauth2/accessToken`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
        redirect: "error",
        signal: AbortSignal.timeout(DINGTALK_API_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as {
        accessToken?: string;
        message?: string;
        code?: string;
      } | null;
      if (res.ok && typeof body?.accessToken === "string" && body.accessToken.trim()) {
        return { ok: true, accessToken: body.accessToken.trim() };
      }
      return {
        ok: false,
        error: body?.message || body?.code || `钉钉鉴权返回 HTTP ${res.status}`,
      };
    } catch {
      return { ok: false, error: "连接钉钉开放平台超时或网络异常" };
    }
  }

  private async openStreamConnection(
    secret: DingtalkConnectorSecret,
  ): Promise<{ ok: boolean; wsUrl?: string; authRejected?: boolean; error?: string }> {
    try {
      const res = await this.fetchImpl(`${this.apiBase}/v1.0/gateway/connections/open`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          clientId: secret.clientId,
          clientSecret: secret.clientSecret,
          subscriptions: [{ type: "CALLBACK", topic: DINGTALK_ROBOT_TOPIC }],
          ua: DINGTALK_STREAM_UA,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(DINGTALK_API_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as {
        endpoint?: string;
        ticket?: string;
        message?: string;
        code?: string;
      } | null;
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          authRejected: true,
          error: body?.message || `钉钉凭证被拒绝 (HTTP ${res.status})`,
        };
      }
      const endpoint = typeof body?.endpoint === "string" ? body.endpoint.trim() : "";
      const ticket = typeof body?.ticket === "string" ? body.ticket.trim() : "";
      if (!res.ok || !endpoint || !ticket) {
        return {
          ok: false,
          error: body?.message || `获取钉钉 Stream 接入点失败 (HTTP ${res.status})`,
        };
      }
      const target = new URL(endpoint);
      const allowTestUrl = this.deps.allowTestStreamUrl === true || Boolean(this.deps.apiBaseOverride);
      const host = target.hostname.toLowerCase().replace(/\.$/, "");
      const isLoopback = host === "127.0.0.1" || host === "localhost";
      if (allowTestUrl && isLoopback && (target.protocol === "ws:" || target.protocol === "wss:") && !target.username && !target.password) {
        // Explicit test loopback override allowed.
      } else {
        const trusted = host === "dingtalk.com" || host.endsWith(".dingtalk.com");
        if (
          target.protocol !== "wss:" ||
          (target.port !== "" && target.port !== "443") ||
          !trusted ||
          target.username ||
          target.password
        ) {
          return { ok: false, error: "钉钉 Stream 网关地址不在官方域名白名单内" };
        }
      }
      target.searchParams.set("ticket", ticket);
      return { ok: true, wsUrl: target.href };
    } catch {
      return { ok: false, error: "连接钉钉 Stream 网关网络异常" };
    }
  }

  private validateSessionWebhook(raw: string | undefined): string | null {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (this.deps.allowLocalTestWebhook) {
      try {
        const u = new URL(trimmed);
        if ((u.protocol === "http:" || u.protocol === "https:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) {
          return u.href;
        }
      } catch {
        return null;
      }
    }
    return pinHttpsHost(trimmed, ["dingtalk.com"], { allowSubdomains: true }) ?? null;
  }

  private async postSessionWebhook(
    rt: ManagedDingtalkRuntime,
    webhookUrl: string,
    text: string,
  ): Promise<{ ok: boolean; sentChunks: number; totalChunks: number; error?: string }> {
    const chunks = splitFeishuReplyChunks(text, DINGTALK_MAX_REPLY_CHARS);
    let sentChunks = 0;
    for (const chunk of chunks) {
      try {
        const res = await this.fetchImpl(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ msgtype: "text", text: { content: chunk } }),
          redirect: "error",
          signal: AbortSignal.timeout(DINGTALK_API_TIMEOUT_MS),
        });
        if (!res.ok) {
          return {
            ok: false,
            sentChunks,
            totalChunks: chunks.length,
            error: `钉钉回复失败 (HTTP ${res.status})`,
          };
        }
        sentChunks += 1;
      } catch (err) {
        return {
          ok: false,
          sentChunks,
          totalChunks: chunks.length,
          error: (err as Error).message || "dingtalk_webhook_failed",
        };
      }
    }
    rt.lastOutboundAt = this.now();
    this.deps.onStateChanged?.();
    return { ok: true, sentChunks, totalChunks: chunks.length };
  }

  async sendProactiveToOwners(text: string): Promise<number> {
    const clean = text.trim();
    if (!clean) return 0;
    let sent = 0;
    for (const rt of this.runtimes.values()) {
      if (rt.wsState === "failed") continue;
      const res = await this.sendOutbound({ text: clean, connectorId: rt.connectorId });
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
      ? [this.runtimes.get(opts.connectorId)].filter((rt): rt is ManagedDingtalkRuntime => Boolean(rt))
      : [...this.runtimes.values()].filter((rt) => rt.wsState !== "failed");
    const rt = candidates[0];
    if (!rt) return { ok: false, sentChunks: 0, totalChunks: 0, error: "dingtalk_not_connected" };

    const targetConvId = (opts.threadId || rt.ownerConversationId || "").trim();
    const cachedHook = targetConvId ? rt.sessionWebhooks.get(targetConvId) : undefined;
    if (cachedHook && (!cachedHook.expiresAt || cachedHook.expiresAt > this.now())) {
      return this.postSessionWebhook(rt, cachedHook.url, clean);
    }

    // Never silently misroute a group reply into a 1:1 owner DM when the group webhook is missing/expired.
    if (opts.chatType === "group") {
      return { ok: false, sentChunks: 0, totalChunks: 0, error: "dingtalk_group_webhook_unavailable" };
    }

    // Fallback to proactive 1:1 robot API if ownerStaffId is paired.
    if (rt.secret.ownerStaffId) {
      const tokenRes = await this.fetchAccessToken(rt.secret.clientId, rt.secret.clientSecret);
      if (!tokenRes.ok || !tokenRes.accessToken) {
        return { ok: false, sentChunks: 0, totalChunks: 1, error: tokenRes.error || "dingtalk_token_failed" };
      }
      const chunks = splitFeishuReplyChunks(clean, DINGTALK_MAX_REPLY_CHARS);
      let sentChunks = 0;
      for (const chunk of chunks) {
        const res = await this.fetchImpl(`${this.apiBase}/v1.0/robot/oToMessages/batchSend`, {
          method: "POST",
          headers: {
            "x-acs-dingtalk-access-token": tokenRes.accessToken,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            robotCode: rt.secret.clientId,
            userIds: [rt.secret.ownerStaffId],
            msgKey: "sampleText",
            msgParam: JSON.stringify({ content: chunk }),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(DINGTALK_API_TIMEOUT_MS),
        });
        if (!res.ok) {
          return {
            ok: false,
            sentChunks,
            totalChunks: chunks.length,
            error: `钉钉主动推送失败 (HTTP ${res.status})`,
          };
        }
        sentChunks += 1;
      }
      rt.lastOutboundAt = this.now();
      this.deps.onStateChanged?.();
      return { ok: true, sentChunks, totalChunks: chunks.length };
    }

    return { ok: false, sentChunks: 0, totalChunks: 0, error: "dingtalk_no_active_session" };
  }

  private startRuntime(connectorId: string, label: string, secret: DingtalkConnectorSecret): void {
    const rt: ManagedDingtalkRuntime = {
      connectorId,
      label,
      secretFingerprint: `${secret.clientId}:${secret.clientSecret}:${secret.ownerStaffId ?? ""}`,
      secret: { ...secret },
      ws: null,
      wsState: "connecting",
      pairingCode: secret.ownerStaffId ? undefined : generatePairingCode(),
      generation: 1,
      reconnectAttempt: 0,
      pingTimer: null,
      livenessTimer: null,
      reconnectTimer: null,
      healthyResetTimer: null,
      sessionWebhooks: new Map(),
    };
    this.runtimes.set(connectorId, rt);
    void this.connectLoop(rt, rt.generation, true);
  }

  private waitReconnect(rt: ManagedDingtalkRuntime, gen: number, delayMs: number): Promise<boolean> {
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

  private async connectLoop(rt: ManagedDingtalkRuntime, gen: number, initial: boolean): Promise<void> {
    this.clearTimers(rt);
    const oldWs = rt.ws;
    rt.ws = null;
    if (oldWs) {
      try { oldWs.removeAllListeners(); } catch {}
      oldWs.on("error", () => {});
      try { oldWs.terminate(); } catch {}
    }
    if (this.closed || rt.generation !== gen || this.runtimes.get(rt.connectorId) !== rt) return;
    rt.wsState = initial ? "connecting" : "reconnecting";
    this.deps.onStateChanged?.();

    const base = this.deps.reconnectBaseMs ?? DINGTALK_DEFAULT_RECONNECT_BASE_MS;
    let waitFirst = !initial;

    while (!this.closed && rt.generation === gen && this.runtimes.get(rt.connectorId) === rt) {
      if (waitFirst) {
        const expPower = Math.min(rt.reconnectAttempt, DINGTALK_MAX_BACKOFF_EXP);
        const exp = Math.min(DINGTALK_MAX_RECONNECT_DELAY_MS, base * Math.pow(2, expPower));
        const jitter = Math.floor(Math.random() * Math.min(exp, DINGTALK_BACKOFF_JITTER_CAP_MS));
        rt.reconnectAttempt = Math.min(rt.reconnectAttempt + 1, DINGTALK_MAX_BACKOFF_EXP);
        const ok = await this.waitReconnect(rt, gen, exp + jitter);
        if (!ok) return;
      }
      waitFirst = true;

      const ep = await this.openStreamConnection(rt.secret);
      if (this.closed || rt.generation !== gen) return;
      if (!ep.ok || !ep.wsUrl) {
        if (ep.authRejected) {
          rt.wsState = "failed";
          rt.wsError = ep.error || "钉钉凭证无效";
          this.deps.onStateChanged?.();
          return;
        }
        rt.wsState = "reconnecting";
        rt.wsError = ep.error;
        this.deps.onStateChanged?.();
        continue;
      }

      const opened = await this.openSocket(rt, ep.wsUrl, gen);
      if (opened) return;
      if (this.closed || rt.generation !== gen) return;
      rt.wsState = "reconnecting";
      rt.wsError = "钉钉 Stream 连接断开，正在重连";
      this.deps.onStateChanged?.();
    }
  }

  private openSocket(rt: ManagedDingtalkRuntime, url: string, gen: number): Promise<boolean> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = this.deps.webSocketFactory ? this.deps.webSocketFactory(url) : new WebSocket(url);
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => finish(false), DINGTALK_WS_HANDSHAKE_TIMEOUT_MS);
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
        rt.wsState = "connected";
        rt.wsError = undefined;
        if (rt.healthyResetTimer) clearTimeout(rt.healthyResetTimer);
        rt.healthyResetTimer = setTimeout(() => {
          if (!this.closed && rt.generation === gen && rt.ws === ws && rt.wsState === "connected") {
            rt.reconnectAttempt = 0;
          }
        }, DINGTALK_SUSTAINED_HEALTHY_MS);
        rt.healthyResetTimer.unref?.();
        this.attachLiveSocket(rt, ws, gen);
        this.resetLiveness(rt, ws, gen);
        this.startWsPing(rt, ws, gen);
        this.deps.onStateChanged?.();
        this.deps.onEvent?.("info", "dingtalk stream connected", { connectorId: rt.connectorId });
        finish(true);
      };
      const onFail = () => finish(false);

      ws.once("open", onOpen);
      ws.once("error", onFail);
      ws.once("close", onFail);
    });
  }

  private resetLiveness(rt: ManagedDingtalkRuntime, ws: WebSocket, gen: number): void {
    if (rt.livenessTimer) clearTimeout(rt.livenessTimer);
    const livenessMs = this.deps.livenessTimeoutMs ?? DINGTALK_LIVENESS_TIMEOUT_MS;
    rt.livenessTimer = setTimeout(() => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      this.deps.onEvent?.("warn", "dingtalk stream liveness timeout, reconnecting", { connectorId: rt.connectorId });
      void this.connectLoop(rt, gen, false);
    }, livenessMs);
    rt.livenessTimer.unref?.();
  }

  private startWsPing(rt: ManagedDingtalkRuntime, ws: WebSocket, gen: number): void {
    if (rt.pingTimer) { clearTimeout(rt.pingTimer); rt.pingTimer = null; }
    const pingMs = this.deps.pingIntervalMs ?? DINGTALK_WS_PING_INTERVAL_MS;
    const schedulePing = () => {
      rt.pingTimer = setTimeout(() => {
        if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.ping();
          } catch {
            void this.connectLoop(rt, gen, false);
            return;
          }
        }
        schedulePing();
      }, pingMs);
      rt.pingTimer.unref?.();
    };
    schedulePing();
  }

  private attachLiveSocket(rt: ManagedDingtalkRuntime, ws: WebSocket, gen: number): void {
    const triggerReconnect = () => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      void this.connectLoop(rt, gen, false);
    };
    ws.on("close", triggerReconnect);
    ws.on("error", triggerReconnect);
    ws.on("pong", () => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      this.resetLiveness(rt, ws, gen);
    });
    ws.on("message", (raw: WebSocket.RawData) => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      this.resetLiveness(rt, ws, gen);
      const str = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      let frame: DingtalkStreamFrame;
      try {
        frame = JSON.parse(str) as DingtalkStreamFrame;
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      const type = frame.type;
      const topic = frame.headers?.topic ?? "";
      const messageId = frame.headers?.messageId ?? "";

      if (type === "SYSTEM") {
        if (topic === "ping" && messageId && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(
              JSON.stringify({
                code: 200,
                headers: { contentType: "application/json", messageId },
                message: "OK",
                data: typeof frame.data === "string" ? frame.data : "{}",
              }),
            );
          } catch {
            triggerReconnect();
          }
        } else if (topic === "disconnect") {
          void this.connectLoop(rt, gen, false);
        }
        return;
      }

      if (type === "CALLBACK" && topic === DINGTALK_ROBOT_TOPIC) {
        // Immediately ACK so DingTalk never retries the delivery while the assistant runs.
        if (messageId && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(
              JSON.stringify({
                code: 200,
                headers: { contentType: "application/json", messageId },
                message: "OK",
                data: JSON.stringify({ response: null }),
              }),
            );
          } catch {
            // Reconnect handler will recover on socket drop.
          }
        }
        let payload: DingtalkRobotPayload;
        try {
          payload = JSON.parse(frame.data ?? "{}") as DingtalkRobotPayload;
        } catch {
          return;
        }
        void this.handleRobotPayload(rt, payload);
      }
    });
  }

  /** Visible for deterministic tests: handles one decoded DingTalk robot callback payload directly. */
  async handleRobotPayload(
    rtOrId: ManagedDingtalkRuntime | string,
    payload: DingtalkRobotPayload,
  ): Promise<void> {
    const rt = typeof rtOrId === "string" ? this.runtimes.get(rtOrId) : rtOrId;
    if (!rt) return;

    const conversationId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
    const text = typeof payload.text?.content === "string" ? payload.text.content.trim() : "";
    const senderId = (payload.senderStaffId || payload.senderId || "").trim();
    if (!conversationId || !text || !senderId) return;

    const isGroup = payload.conversationType === "2";
    // Fail closed: group messages only trigger when the bot is explicitly in the @ list.
    if (isGroup && payload.isInAtList !== true) return;

    const messageId =
      typeof payload.msgId === "string" && payload.msgId.trim()
        ? payload.msgId.trim()
        : `dt_${conversationId}_${payload.createAt ?? this.now()}`;
    const dedupKey = `${rt.connectorId}:${messageId}`;
    if (this.seenMessageIds.has(dedupKey)) return;
    this.seenMessageIds.set(dedupKey, this.now());
    while (this.seenMessageIds.size > DINGTALK_MAX_SEEN_MESSAGES) {
      const oldest = this.seenMessageIds.keys().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
      else break;
    }

    const validHook = this.validateSessionWebhook(payload.sessionWebhook);
    if (validHook) {
      rt.sessionWebhooks.set(conversationId, {
        url: validHook,
        ...(typeof payload.sessionWebhookExpiredTime === "number"
          ? { expiresAt: payload.sessionWebhookExpiredTime }
          : {}),
      });
      while (rt.sessionWebhooks.size > DINGTALK_MAX_WEBHOOK_CACHE) {
        const oldest = rt.sessionWebhooks.keys().next().value;
        if (oldest) rt.sessionWebhooks.delete(oldest);
        else break;
      }
    }

    if (!rt.secret.ownerStaffId) {
      if (!isGroup && rt.pairingCode && normalizePairingCandidate(text) === rt.pairingCode) {
        rt.secret.ownerStaffId = senderId;
        rt.secretFingerprint = `${rt.secret.clientId}:${rt.secret.clientSecret}:${senderId}`;
        rt.ownerConversationId = conversationId;
        rt.pairingCode = undefined;
        rt.lastInboundAt = this.now();
        this.deps.saveSecret(rt.connectorId, rt.secret, "dingtalk-pairing");
        this.deps.onMetadataUpdated?.(rt.connectorId, { ownerPaired: true });
        this.deps.onStateChanged?.();
        if (validHook) {
          await this.postSessionWebhook(
            rt,
            validHook,
            "配对成功！我是你的 Herdr Pocket 私人助理，以后直接在钉钉给我发消息就能聊。",
          );
        }
        this.deps.onEvent?.("info", "dingtalk owner paired", { connectorId: rt.connectorId });
        return;
      }
      if (!isGroup && validHook) {
        await this.sendRateLimitedNotice(
          rt,
          validHook,
          `pair:${rt.connectorId}:${senderId}`,
          "还没有完成主人配对，请在 Herdr Pocket「社交账号 → 钉钉」复制配对码发给我即可绑定。",
        );
      }
      return;
    }

    const allowed =
      senderId === rt.secret.ownerStaffId ||
      Boolean(rt.secret.allowedStaffIds?.includes(senderId));
    if (!allowed) {
      if (!isGroup && validHook) {
        await this.sendRateLimitedNotice(
          rt,
          validHook,
          `unauth:${rt.connectorId}:${senderId}`,
          "当前仅对已绑定的主人开放对话权限。",
        );
      }
      return;
    }

    if (!isGroup && senderId === rt.secret.ownerStaffId) {
      rt.ownerConversationId = conversationId;
    }
    rt.lastInboundAt = this.now();
    this.enqueueChatTurn(rt, {
      conversationId,
      senderId,
      senderName: payload.senderNick?.trim() || undefined,
      isGroup,
      isOwner: senderId === rt.secret.ownerStaffId,
      messageId,
      text,
      sessionWebhook: validHook ?? undefined,
    });
  }

  private async sendRateLimitedNotice(
    rt: ManagedDingtalkRuntime,
    webhookUrl: string,
    key: string,
    text: string,
  ): Promise<void> {
    const now = this.now();
    const prev = this.noticeCooldowns.get(key) ?? 0;
    if (now - prev < DINGTALK_NOTICE_COOLDOWN_MS) return;
    this.noticeCooldowns.delete(key);
    this.noticeCooldowns.set(key, now);
    while (this.noticeCooldowns.size > DINGTALK_MAX_NOTICE_COOLDOWNS) {
      const oldest = this.noticeCooldowns.keys().next().value;
      if (oldest) this.noticeCooldowns.delete(oldest);
      else break;
    }
    await this.postSessionWebhook(rt, webhookUrl, text).catch(() => {});
  }

  private async acquireSlot(): Promise<boolean> {
    if (this.activeInbound < DINGTALK_MAX_CONCURRENT_INBOUND) {
      this.activeInbound += 1;
      return true;
    }
    if (this.queuedInbound >= DINGTALK_MAX_QUEUED_INBOUND) return false;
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
    rt: ManagedDingtalkRuntime,
    turn: {
      conversationId: string;
      senderId: string;
      senderName?: string;
      isGroup: boolean;
      isOwner: boolean;
      messageId: string;
      text: string;
      sessionWebhook?: string;
    },
  ): void {
    const queueKey = `${rt.connectorId}:${turn.conversationId}`;
    const prev = this.chatQueues.get(queueKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.closed) return;
        const acquired = await this.acquireSlot();
        if (!acquired) {
          if (turn.sessionWebhook) {
            await this.postSessionWebhook(
              rt,
              turn.sessionWebhook,
              "现在同时处理的消息太多了，稍等几秒再发给我试试。",
            ).catch(() => {});
          }
          return;
        }
        if (this.closed) {
          this.releaseSlot();
          return;
        }
        try {
          const cleanSender =
            !(turn.isOwner && !turn.isGroup) &&
            turn.senderName &&
            !isOpaqueProtocolSender(turn.senderName)
              ? turn.senderName
              : undefined;
          const replyText = await this.deps.askAssistant({
            connectorId: rt.connectorId,
            channelLabel: rt.label || "钉钉",
            senderId: turn.senderId,
            ...(cleanSender ? { senderName: cleanSender } : {}),
            isOwner: turn.isOwner,
            conversationId: turn.conversationId,
            isGroup: turn.isGroup,
            messageId: turn.messageId,
            text: turn.text,
            origin: {
              channel: "dingtalk",
              chatType: turn.isGroup ? "group" : "dm",
              ...(cleanSender ? { sender: cleanSender } : {}),
              senderId: turn.senderId,
              threadId: turn.conversationId,
              externalMessageId: turn.messageId,
              connectorId: rt.connectorId,
              channelLabel: rt.label || "钉钉",
              direction: "inbound",
            },
          });
          const reply = replyText || "收到，但这次没生成可显示的回复。";
          if (turn.sessionWebhook) {
            await this.postSessionWebhook(rt, turn.sessionWebhook, reply);
          } else {
            await this.sendOutbound({
              text: reply,
              threadId: turn.conversationId,
              chatType: turn.isGroup ? "group" : "dm",
              connectorId: rt.connectorId,
            });
          }
          this.deps.onEvent?.("info", "dingtalk turn replied", {
            connectorId: rt.connectorId,
            conversationId: turn.conversationId.slice(-8),
          });
        } catch (err) {
          this.deps.onEvent?.("error", "dingtalk turn failed", {
            connectorId: rt.connectorId,
            error: (err as Error).message,
          });
          if (turn.sessionWebhook) {
            await this.postSessionWebhook(
              rt,
              turn.sessionWebhook,
              "消息收到了，但助理暂时没能回复，请稍后再试。",
            ).catch(() => {});
          }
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
