/**
 * Pure-Node bidirectional WeCom Smart Bot WebSocket bridge for Herdr Pocket Relay.
 *
 * Architecture:
 * - Zero external SDK dependencies: uses `ws` against official WeCom Smart Bot long connection
 *   (`wss://openws.work.weixin.qq.com`).
 * - Handshake: immediately sends `cmd: "aibot_subscribe"` with `{ bot_id, secret }` and waits for
 *   matching `req_id` auth confirmation (`errcode === 0`). If auth fails or connection drops,
 *   honestly surfaces `failed` / `reconnecting` — never fakes online state.
 * - Inbound `aibot_msg_callback` frames carry `headers.req_id`; replies ride `aibot_respond_msg`
 *   using stream finish frames (`msgtype: "stream"`, `finish: true`), and proactive messages use
 *   `aibot_send_msg` when authenticated.
 */
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  isOpaqueProtocolSender,
  type AssistantConnectorConfig,
  type AssistantConnectorLiveState,
  type AssistantConnectorTestResult,
  type AssistantOrigin,
} from "@herdr-pocket/protocol";
import type { ConnectorSecretRecord, WecomConnectorSecret } from "./configstore.ts";
import {
  emitBridgeTurnError,
  emitBridgeTurnSilent,
  enqueueBridgeOutbound,
  resolveBridgeReplyDisposition,
  trackBridgeChatTurn,
  type BridgeRawReply,
} from "./bridgeReplySemantics.ts";
import {
  generatePairingCode,
  normalizePairingCandidate,
  splitFeishuReplyChunks,
} from "./feishuBridge.ts";

// ---------------------------------------------------------------------------
// Documented Named Constants
// ---------------------------------------------------------------------------

export const WECOM_DEFAULT_WS_URL = "wss://openws.work.weixin.qq.com";
const WECOM_ALLOWED_WS_HOSTS = ["work.weixin.qq.com"] as const;

export function normalizeWecomWsUrl(raw: string | undefined, allowOverride = false): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return WECOM_DEFAULT_WS_URL;
  if (allowOverride) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("企业微信长连接地址格式无效");
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const allowed = WECOM_ALLOWED_WS_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  if (
    parsed.protocol !== "wss:" ||
    (parsed.port !== "" && parsed.port !== "443") ||
    !allowed ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error("企业微信长连接地址必须在官方 wss://openws.work.weixin.qq.com 白名单内");
  }
  return parsed.href;
}
const WECOM_WS_HANDSHAKE_TIMEOUT_MS = 12_000;
const WECOM_AUTH_ACK_TIMEOUT_MS = 10_000;
const WECOM_PROBE_TIMEOUT_MS = 8_000;
const WECOM_HEARTBEAT_INTERVAL_MS = 30_000;
const WECOM_LIVENESS_TIMEOUT_MS = 75_000;
const WECOM_DEFAULT_RECONNECT_BASE_MS = 3_000;
const WECOM_MAX_RECONNECT_DELAY_MS = 60_000;
const WECOM_BACKOFF_JITTER_CAP_MS = 1_500;
const WECOM_MAX_BACKOFF_EXP = 5;
const WECOM_SUSTAINED_HEALTHY_MS = 10_000;
const WECOM_MAX_SEEN_MESSAGES = 4_096;
const WECOM_MAX_CONCURRENT_INBOUND = 8;
const WECOM_MAX_QUEUED_INBOUND = 64;
const WECOM_MAX_REPLY_CHARS = 3_500;
const WECOM_MAX_STREAM_TOTAL_CHARS = 20_000;
const WECOM_REPLY_HANDLE_TTL_MS = 5 * 60_000;
const WECOM_NOTICE_COOLDOWN_MS = 60 * 60_000;
const WECOM_MAX_NOTICE_COOLDOWNS = 1_024;
const WECOM_MAX_REPLY_FRAMES = 512;

export interface WecomSocketFrame {
  cmd?: string;
  errcode?: number;
  errmsg?: string;
  headers?: { req_id?: string };
  body?: {
    errcode?: number;
    errmsg?: string;
    msgid?: string;
    aibotid?: string;
    chatid?: string;
    chattype?: "single" | "group";
    sender?: string;
    from?: { userid?: string; name?: string; alias?: string };
    msgtype?: string;
    text?: { content?: string };
    create_time?: number;
  };
}

export interface WecomBridgeInboundRequest {
  connectorId: string;
  channelLabel: string;
  senderUserId: string;
  senderName?: string;
  isOwner: boolean;
  chatId: string;
  isGroup: boolean;
  messageId: string;
  text: string;
  origin: AssistantOrigin;
}

export interface WecomBridgeDeps {
  getSecret: (connectorId: string) => ConnectorSecretRecord | null;
  saveSecret: (connectorId: string, secret: WecomConnectorSecret, actor: string) => void;
  onMetadataUpdated?: (
    connectorId: string,
    patch: { botName?: string; ownerPaired?: boolean },
  ) => void;
  askAssistant: (req: WecomBridgeInboundRequest) => Promise<BridgeRawReply>;
  onStateChanged?: () => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  wsUrlOverride?: string;
  webSocketFactory?: (url: string) => WebSocket;
  heartbeatIntervalMs?: number;
  probeTimeoutMs?: number;
  reconnectBaseMs?: number;
  now?: () => number;
}

interface ManagedWecomRuntime {
  connectorId: string;
  label: string;
  secretFingerprint: string;
  secret: WecomConnectorSecret;
  wsUrl: string;
  ws: WebSocket | null;
  wsState: "connecting" | "connected" | "reconnecting" | "failed";
  wsError?: string;
  authenticated: boolean;
  pendingSubscribeReqId: string | null;
  pairingCode?: string;
  generation: number;
  reconnectAttempt: number;
  heartbeatTimer: ReturnType<typeof setTimeout> | null;
  livenessTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  authTimer: ReturnType<typeof setTimeout> | null;
  healthyResetTimer: ReturnType<typeof setTimeout> | null;
  replyHandles: Map<string, { reqId: string; chatId: string; isGroup: boolean; at: number }>;
  ownerChatId?: string;
  lastInboundAt?: number;
  lastOutboundAt?: number;
}

export class WecomBridgeManager {
  private readonly deps: WecomBridgeDeps;
  private readonly now: () => number;
  private readonly runtimes = new Map<string, ManagedWecomRuntime>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly outboundQueues = new Map<string, Promise<void>>();
  private readonly noticeCooldowns = new Map<string, number>();
  private activeInbound = 0;
  private queuedInbound = 0;
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  constructor(deps: WecomBridgeDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private getWecomSecret(connectorId: string): WecomConnectorSecret | null {
    const rec = this.deps.getSecret(connectorId);
    return rec?.kind === "wecom" ? rec : null;
  }

  private isWecomConnector(conn: AssistantConnectorConfig): boolean {
    if (conn.kind === "wecom") return true;
    const ep = (conn.endpoint ?? "").toLowerCase();
    return ep.startsWith("wecom://");
  }

  sync(connectors: readonly AssistantConnectorConfig[]): void {
    if (this.closed) return;
    const activeIds = new Set<string>();
    for (const conn of connectors) {
      if (!this.isWecomConnector(conn) || !conn.enabled) continue;
      const secret = this.getWecomSecret(conn.id);
      if (!secret || !secret.botId || !secret.secret) continue;

      let wsUrl: string;
      try {
        wsUrl = this.deps.wsUrlOverride
          ? normalizeWecomWsUrl(this.deps.wsUrlOverride, true)
          : normalizeWecomWsUrl(secret.wsUrl, false);
      } catch {
        // Invalid/corrupted URL: omit from activeIds so any stale worker is stopped below.
        continue;
      }
      activeIds.add(conn.id);
      const fp = `${wsUrl}:${secret.botId}:${secret.secret}:${secret.ownerUserId ?? ""}`;
      const existing = this.runtimes.get(conn.id);
      if (existing && existing.secretFingerprint === fp) {
        existing.label = conn.label || existing.label;
        continue;
      }
      if (existing) {
        this.stopRuntime(existing);
        this.runtimes.delete(conn.id);
      }
      this.startRuntime(conn.id, conn.label || "企业微信", secret, wsUrl);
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
    this.outboundQueues.clear();
  }

  private clearTimers(rt: ManagedWecomRuntime): void {
    if (rt.heartbeatTimer) { clearTimeout(rt.heartbeatTimer); rt.heartbeatTimer = null; }
    if (rt.livenessTimer) { clearTimeout(rt.livenessTimer); rt.livenessTimer = null; }
    if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
    if (rt.authTimer) { clearTimeout(rt.authTimer); rt.authTimer = null; }
    if (rt.healthyResetTimer) { clearTimeout(rt.healthyResetTimer); rt.healthyResetTimer = null; }
  }

  private dropSocket(rt: ManagedWecomRuntime): void {
    const ws = rt.ws;
    rt.ws = null;
    rt.authenticated = false;
    rt.pendingSubscribeReqId = null;
    if (!ws) return;
    try { ws.removeAllListeners(); } catch {}
    ws.on("error", () => {});
    try { ws.terminate(); } catch {}
  }

  private stopRuntime(rt: ManagedWecomRuntime): void {
    rt.generation += 1;
    this.clearTimers(rt);
    this.dropSocket(rt);
  }

  enrichConnector(conn: AssistantConnectorConfig): AssistantConnectorConfig {
    if (!this.isWecomConnector(conn)) return conn;
    const secret = this.getWecomSecret(conn.id);
    const isManaged = Boolean(secret) || Boolean(conn.endpoint?.startsWith("wecom://"));
    if (!isManaged) return conn;

    const rt = this.runtimes.get(conn.id);
    if (!conn.enabled) {
      return {
        ...conn,
        ownerPaired: Boolean(secret?.ownerUserId),
        liveState: "paused",
      };
    }
    if (!secret || !secret.botId || !secret.secret) {
      return {
        ...conn,
        ownerPaired: false,
        liveState: "needs_credentials",
        liveError: "尚未保存企业微信机器人密钥，请通过扫码或手动填入 Bot ID 与 Secret。",
      };
    }
    const ownerPaired = Boolean(secret.ownerUserId);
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

  async verifyManualCredentials(botIdRaw: string, secretRaw: string, wsUrlRaw?: string): Promise<{ botId: string }> {
    const botId = botIdRaw.trim();
    const secret = secretRaw.trim();
    if (!botId || botId.length < 4 || botId.length > 128 || /\s/.test(botId)) {
      throw new Error("企业微信 Bot ID 格式无效");
    }
    if (!secret || secret.length < 6 || secret.length > 256 || /\s/.test(secret)) {
      throw new Error("企业微信 Secret 格式无效");
    }
    const wsUrl = this.deps.wsUrlOverride
      ? normalizeWecomWsUrl(this.deps.wsUrlOverride, true)
      : normalizeWecomWsUrl(wsUrlRaw, false);
    const probe = await this.probeSubscribe(botId, secret, wsUrl);
    if (!probe.ok) {
      throw new Error(probe.message);
    }
    return { botId };
  }

  async testConnector(connectorId: string): Promise<AssistantConnectorTestResult> {
    const testedAt = this.now();
    const secret = this.getWecomSecret(connectorId);
    if (!secret || !secret.botId || !secret.secret) {
      return {
        ok: false,
        testedAt,
        message: "缺少企业微信机器人凭证，请重新扫码接入或填入 Bot ID 与 Secret。",
      };
    }
    const rt = this.runtimes.get(connectorId);
    if (rt && rt.authenticated && rt.ws?.readyState === WebSocket.OPEN) {
      if (!secret.ownerUserId) {
        const code = rt.pairingCode ?? generatePairingCode();
        if (!rt.pairingCode) rt.pairingCode = code;
        return {
          ok: true,
          testedAt,
          message: `企业微信智能机器人长连接认证通过；请在企业微信私聊发送配对码 ${code} 完成主人绑定。`,
        };
      }
      return {
        ok: true,
        testedAt,
        message: "企业微信智能机器人长连接在线，可直接私聊或群内 @ 机器人。",
      };
    }
    let wsUrl: string;
    try {
      wsUrl = this.deps.wsUrlOverride
        ? normalizeWecomWsUrl(this.deps.wsUrlOverride, true)
        : normalizeWecomWsUrl(secret.wsUrl, false);
    } catch (err) {
      return { ok: false, testedAt, message: (err as Error).message };
    }
    const probe = await this.probeSubscribe(secret.botId, secret.secret, wsUrl);
    if (!probe.ok) {
      return { ok: false, testedAt, message: probe.message };
    }
    if (!secret.ownerUserId) {
      const code = rt?.pairingCode ?? generatePairingCode();
      if (rt && !rt.pairingCode) rt.pairingCode = code;
      return {
        ok: true,
        testedAt,
        message: `企业微信凭证认证通过；请在企业微信私聊发送配对码 ${code} 完成主人绑定。`,
      };
    }
    return { ok: true, testedAt, message: "企业微信凭证有效，长连接认证探活通过。" };
  }

  private probeSubscribe(
    botId: string,
    secret: string,
    wsUrl: string,
  ): Promise<{ ok: boolean; message: string }> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = this.deps.webSocketFactory ? this.deps.webSocketFactory(wsUrl) : new WebSocket(wsUrl);
      } catch {
        resolve({ ok: false, message: "无法创建企业微信长连接探活会话" });
        return;
      }
      let settled = false;
      const reqId = `probe_${randomUUID().slice(0, 12)}`;
      const timeoutMs = this.deps.probeTimeoutMs ?? WECOM_PROBE_TIMEOUT_MS;
      const timer = setTimeout(() => {
        finish({ ok: false, message: "企业微信长连接认证探活超时，请检查 Bot ID / Secret 与出网连通性" });
      }, timeoutMs);
      timer.unref?.();

      const finish = (res: { ok: boolean; message: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.removeAllListeners(); } catch {}
        ws.on("error", () => {});
        try { ws.terminate(); } catch {}
        resolve(res);
      };

      ws.once("open", () => {
        try {
          ws.send(
            JSON.stringify({
              cmd: "aibot_subscribe",
              headers: { req_id: reqId },
              body: { bot_id: botId, secret },
            }),
          );
        } catch {
          finish({ ok: false, message: "企业微信认证帧发送失败" });
        }
      });

      ws.on("message", (raw) => {
        const str = Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.from(raw).toString("utf8");
        let frame: WecomSocketFrame;
        try {
          frame = JSON.parse(str) as WecomSocketFrame;
        } catch {
          return;
        }
        if (typeof frame.headers?.req_id !== "string" || frame.headers.req_id !== reqId) return;
        const code = frame.errcode ?? frame.body?.errcode;
        if (code === 0) {
          finish({ ok: true, message: "企业微信长连接认证探活通过" });
        } else {
          const msg = frame.errmsg || frame.body?.errmsg || (code !== undefined ? `errcode=${code}` : "未返回有效认证确认");
          finish({ ok: false, message: `企业微信认证被拒绝：${msg}` });
        }
      });

      ws.once("error", () => finish({ ok: false, message: "无法连接企业微信长连接网关 (openws.work.weixin.qq.com)" }));
      ws.once("close", () => finish({ ok: false, message: "企业微信长连接在完成认证前断开，请核对凭证" }));
    });
  }

  async sendProactiveToOwners(text: string): Promise<number> {
    const clean = text.trim();
    if (!clean) return 0;
    let sent = 0;
    for (const rt of this.runtimes.values()) {
      if (!rt.authenticated || rt.ws?.readyState !== WebSocket.OPEN) continue;
      const targetChatId = (rt.ownerChatId || rt.secret.ownerUserId || "").trim();
      if (!targetChatId) continue;
      // Always use aibot_send_msg for proactive pushes — never reuse an inbound callback req_id.
      const res = this.sendProactiveFrame(rt, targetChatId, clean);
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
      ? [this.runtimes.get(opts.connectorId)].filter((rt): rt is ManagedWecomRuntime => Boolean(rt))
      : [...this.runtimes.values()].filter((rt) => rt.authenticated && rt.ws?.readyState === WebSocket.OPEN);
    const rt = candidates[0];
    if (!rt || !rt.authenticated || !rt.ws || rt.ws.readyState !== WebSocket.OPEN) {
      return { ok: false, sentChunks: 0, totalChunks: 0, error: "wecom_not_connected" };
    }

    const targetChatId = (opts.threadId || rt.ownerChatId || rt.secret.ownerUserId || "").trim();
    const handle = targetChatId ? rt.replyHandles.get(targetChatId) : undefined;
    if (handle) {
      if (this.now() - handle.at <= WECOM_REPLY_HANDLE_TTL_MS) {
        return this.sendRespondStream(rt, handle.reqId, clean, targetChatId);
      }
      rt.replyHandles.delete(targetChatId);
    }
    if (!targetChatId) {
      return { ok: false, sentChunks: 0, totalChunks: 0, error: "wecom_owner_not_paired" };
    }
    return this.sendProactiveFrame(rt, targetChatId, clean);
  }

  private sendRespondStream(
    rt: ManagedWecomRuntime,
    reqId: string,
    text: string,
    chatId?: string,
  ): { ok: boolean; externalMessageId?: string; sentChunks: number; totalChunks: number; error?: string } {
    if (!rt.ws || rt.ws.readyState !== WebSocket.OPEN || !rt.authenticated) {
      return { ok: false, sentChunks: 0, totalChunks: 1, error: "wecom_not_connected" };
    }
    const boundedText = text.length > WECOM_MAX_STREAM_TOTAL_CHARS ? text.slice(0, WECOM_MAX_STREAM_TOTAL_CHARS) : text;
    const chunks = splitFeishuReplyChunks(boundedText, WECOM_MAX_REPLY_CHARS);
    const streamId = `stream_${randomUUID().slice(0, 12)}`;
    let sentChunks = 0;
    let cumulative = "";
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const isLast = i === chunks.length - 1;
        // WeCom stream frames replace the active stream buffer, so emit cumulative content on each frame.
        cumulative = cumulative ? `${cumulative}\n${chunks[i]!}` : chunks[i]!;
        rt.ws.send(
          JSON.stringify({
            cmd: "aibot_respond_msg",
            headers: { req_id: reqId },
            body: {
              msgtype: "stream",
              stream: {
                id: streamId,
                content: cumulative,
                finish: isLast,
              },
            },
          }),
        );
        sentChunks += 1;
      }
      // Once finish=true is emitted, consume/invalidate this req_id so future sends never reuse it.
      if (chatId) {
        const cur = rt.replyHandles.get(chatId);
        if (cur?.reqId === reqId) rt.replyHandles.delete(chatId);
      } else {
        for (const [k, h] of rt.replyHandles) {
          if (h.reqId === reqId) rt.replyHandles.delete(k);
        }
      }
      rt.lastOutboundAt = this.now();
      this.deps.onStateChanged?.();
      return { ok: true, externalMessageId: streamId, sentChunks, totalChunks: chunks.length };
    } catch (err) {
      return {
        ok: false,
        sentChunks,
        totalChunks: chunks.length,
        error: (err as Error).message || "wecom_send_failed",
      };
    }
  }

  private sendProactiveFrame(
    rt: ManagedWecomRuntime,
    chatId: string,
    text: string,
  ): { ok: boolean; externalMessageId?: string; sentChunks: number; totalChunks: number; error?: string } {
    if (!rt.ws || rt.ws.readyState !== WebSocket.OPEN || !rt.authenticated) {
      return { ok: false, sentChunks: 0, totalChunks: 1, error: "wecom_not_connected" };
    }
    const chunks = splitFeishuReplyChunks(text, WECOM_MAX_REPLY_CHARS);
    let sentChunks = 0;
    let firstReqId = "";
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const reqId = `send_${randomUUID().slice(0, 12)}`;
        if (i === 0) firstReqId = reqId;
        rt.ws.send(
          JSON.stringify({
            cmd: "aibot_send_msg",
            headers: { req_id: reqId },
            body: {
              chatid: chatId,
              msgtype: "text",
              text: { content: chunks[i]! },
            },
          }),
        );
        sentChunks += 1;
      }
      rt.lastOutboundAt = this.now();
      this.deps.onStateChanged?.();
      return { ok: true, externalMessageId: firstReqId, sentChunks, totalChunks: chunks.length };
    } catch (err) {
      return {
        ok: false,
        sentChunks,
        totalChunks: chunks.length,
        error: (err as Error).message || "wecom_send_failed",
      };
    }
  }

  private startRuntime(
    connectorId: string,
    label: string,
    secret: WecomConnectorSecret,
    wsUrl: string,
  ): void {
    const rt: ManagedWecomRuntime = {
      connectorId,
      label,
      secretFingerprint: `${wsUrl}:${secret.botId}:${secret.secret}:${secret.ownerUserId ?? ""}`,
      secret: { ...secret },
      wsUrl,
      ws: null,
      wsState: "connecting",
      authenticated: false,
      pendingSubscribeReqId: null,
      pairingCode: secret.ownerUserId ? undefined : generatePairingCode(),
      generation: 1,
      reconnectAttempt: 0,
      heartbeatTimer: null,
      livenessTimer: null,
      reconnectTimer: null,
      authTimer: null,
      healthyResetTimer: null,
      replyHandles: new Map(),
    };
    this.runtimes.set(connectorId, rt);
    void this.connectLoop(rt, rt.generation, true);
  }

  private waitReconnect(rt: ManagedWecomRuntime, gen: number, delayMs: number): Promise<boolean> {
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

  private async connectLoop(rt: ManagedWecomRuntime, gen: number, initial: boolean): Promise<void> {
    this.clearTimers(rt);
    this.dropSocket(rt);
    if (this.closed || rt.generation !== gen || this.runtimes.get(rt.connectorId) !== rt) return;
    rt.wsState = initial ? "connecting" : "reconnecting";
    this.deps.onStateChanged?.();

    const base = this.deps.reconnectBaseMs ?? WECOM_DEFAULT_RECONNECT_BASE_MS;
    let waitFirst = !initial;

    while (!this.closed && rt.generation === gen && this.runtimes.get(rt.connectorId) === rt) {
      if (waitFirst) {
        const expPower = Math.min(rt.reconnectAttempt, WECOM_MAX_BACKOFF_EXP);
        const exp = Math.min(WECOM_MAX_RECONNECT_DELAY_MS, base * Math.pow(2, expPower));
        const jitter = Math.floor(Math.random() * Math.min(exp, WECOM_BACKOFF_JITTER_CAP_MS));
        rt.reconnectAttempt = Math.min(rt.reconnectAttempt + 1, WECOM_MAX_BACKOFF_EXP);
        const ok = await this.waitReconnect(rt, gen, exp + jitter);
        if (!ok) return;
      }
      waitFirst = true;

      const opened = await this.openSocket(rt, gen);
      if (opened) return;
      if (this.closed || rt.generation !== gen) return;
      if ((rt.wsState as ManagedWecomRuntime["wsState"]) === "failed") return;
      rt.wsState = "reconnecting";
      rt.wsError = rt.wsError || "企业微信长连接断开，正在重连";
      this.deps.onStateChanged?.();
    }
  }

  private openSocket(rt: ManagedWecomRuntime, gen: number): Promise<boolean> {
    return new Promise((resolve) => {
      let ws: WebSocket;
      try {
        ws = this.deps.webSocketFactory ? this.deps.webSocketFactory(rt.wsUrl) : new WebSocket(rt.wsUrl);
      } catch {
        resolve(false);
        return;
      }
      let settled = false;
      const timer = setTimeout(() => finish(false), WECOM_WS_HANDSHAKE_TIMEOUT_MS);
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
        rt.authenticated = false;
        const subReqId = `sub_${randomUUID().slice(0, 12)}`;
        rt.pendingSubscribeReqId = subReqId;
        this.attachLiveSocket(rt, ws, gen);
        rt.authTimer = setTimeout(() => {
          if (this.closed || rt.generation !== gen || rt.ws !== ws || rt.authenticated) return;
          rt.wsState = "reconnecting";
          rt.wsError = "企业微信长连接认证超时";
          this.deps.onStateChanged?.();
          void this.connectLoop(rt, gen, false);
        }, WECOM_AUTH_ACK_TIMEOUT_MS);
        rt.authTimer.unref?.();
        try {
          ws.send(
            JSON.stringify({
              cmd: "aibot_subscribe",
              headers: { req_id: subReqId },
              body: { bot_id: rt.secret.botId, secret: rt.secret.secret },
            }),
          );
          finish(true);
        } catch {
          finish(false);
        }
      };
      const onFail = () => finish(false);

      ws.once("open", onOpen);
      ws.once("error", onFail);
      ws.once("close", onFail);
    });
  }

  private resetLiveness(rt: ManagedWecomRuntime, ws: WebSocket, gen: number): void {
    const beatMs = this.deps.heartbeatIntervalMs ?? WECOM_HEARTBEAT_INTERVAL_MS;
    if (rt.livenessTimer) clearTimeout(rt.livenessTimer);
    rt.livenessTimer = setTimeout(() => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      this.deps.onEvent?.("warn", "wecom ws liveness timeout, reconnecting", { connectorId: rt.connectorId });
      void this.connectLoop(rt, gen, false);
    }, Math.max(beatMs * 2.5, WECOM_LIVENESS_TIMEOUT_MS));
    rt.livenessTimer.unref?.();
  }

  /** Fixed-cadence ping loop; never cancelled or starved by inbound messages. */
  private startHeartbeat(rt: ManagedWecomRuntime, ws: WebSocket, gen: number): void {
    if (rt.heartbeatTimer) {
      clearTimeout(rt.heartbeatTimer);
      rt.heartbeatTimer = null;
    }
    const beatMs = this.deps.heartbeatIntervalMs ?? WECOM_HEARTBEAT_INTERVAL_MS;
    const schedulePing = () => {
      rt.heartbeatTimer = setTimeout(() => {
        if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ cmd: "ping", headers: { req_id: `ping_${randomUUID().slice(0, 8)}` } }));
          } catch {
            void this.connectLoop(rt, gen, false);
            return;
          }
        }
        schedulePing();
      }, beatMs);
      rt.heartbeatTimer.unref?.();
    };
    schedulePing();
  }

  private attachLiveSocket(rt: ManagedWecomRuntime, ws: WebSocket, gen: number): void {
    const triggerReconnect = () => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      if (rt.wsState === "failed") return;
      void this.connectLoop(rt, gen, false);
    };
    ws.on("close", triggerReconnect);
    ws.on("error", triggerReconnect);
    ws.on("message", (raw: WebSocket.RawData) => {
      if (this.closed || rt.generation !== gen || rt.ws !== ws) return;
      const str = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      let frame: WecomSocketFrame;
      try {
        frame = JSON.parse(str) as WecomSocketFrame;
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;

      // Subscribe response handling: require matching req_id and explicit errcode === 0.
      if (!rt.authenticated && rt.pendingSubscribeReqId && typeof frame.headers?.req_id === "string" && frame.headers.req_id === rt.pendingSubscribeReqId) {
        if (rt.authTimer) { clearTimeout(rt.authTimer); rt.authTimer = null; }
        rt.pendingSubscribeReqId = null;
        const code = frame.errcode ?? frame.body?.errcode;
        if (code === 0) {
          rt.authenticated = true;
          rt.wsState = "connected";
          rt.wsError = undefined;
          if (rt.healthyResetTimer) clearTimeout(rt.healthyResetTimer);
          rt.healthyResetTimer = setTimeout(() => {
            if (!this.closed && rt.generation === gen && rt.ws === ws && rt.authenticated) {
              rt.reconnectAttempt = 0;
            }
          }, WECOM_SUSTAINED_HEALTHY_MS);
          rt.healthyResetTimer.unref?.();
          this.resetLiveness(rt, ws, gen);
          this.startHeartbeat(rt, ws, gen);
          this.deps.onStateChanged?.();
          this.deps.onEvent?.("info", "wecom ws authenticated", { connectorId: rt.connectorId });
        } else {
          rt.authenticated = false;
          rt.wsState = "failed";
          rt.wsError = `企业微信认证失败：${frame.errmsg || frame.body?.errmsg || (code !== undefined ? `errcode=${code}` : "未返回有效认证确认")}`;
          this.deps.onStateChanged?.();
          this.deps.onEvent?.("warn", "wecom ws auth rejected", {
            connectorId: rt.connectorId,
            error: rt.wsError,
          });
          this.clearTimers(rt);
          this.dropSocket(rt);
        }
        return;
      }

      if (!rt.authenticated) return;
      this.resetLiveness(rt, ws, gen);

      if (frame.cmd === "pong") return;
      if (frame.cmd === "aibot_msg_callback" || frame.cmd === "message.text" || frame.cmd === "message") {
        void this.handleWecomFrame(rt, frame);
      }
    });
  }

  /** Visible for deterministic tests: handles one decoded WeCom callback frame directly. */
  async handleWecomFrame(
    rtOrId: ManagedWecomRuntime | string,
    frame: WecomSocketFrame,
  ): Promise<void> {
    const rt = typeof rtOrId === "string" ? this.runtimes.get(rtOrId) : rtOrId;
    if (!rt) return;

    const body = frame.body;
    const reqId = typeof frame.headers?.req_id === "string" ? frame.headers.req_id.trim() : "";
    if (!body) return;
    const senderUserId = (body.from?.userid || body.sender || "").trim();
    const chatId = (body.chatid || senderUserId).trim();
    const text = typeof body.text?.content === "string" ? body.text.content.trim() : "";
    if (!senderUserId || !chatId || !text) return;

    const isGroup = body.chattype === "group";
    const messageId =
      typeof body.msgid === "string" && body.msgid.trim()
        ? body.msgid.trim()
        : `wc_${chatId}_${body.create_time ?? this.now()}`;
    const dedupKey = `${rt.connectorId}:${messageId}`;
    if (this.seenMessageIds.has(dedupKey)) return;
    this.seenMessageIds.set(dedupKey, this.now());
    while (this.seenMessageIds.size > WECOM_MAX_SEEN_MESSAGES) {
      const oldest = this.seenMessageIds.keys().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
      else break;
    }

    if (reqId) {
      rt.replyHandles.set(chatId, { reqId, chatId, isGroup, at: this.now() });
      while (rt.replyHandles.size > WECOM_MAX_REPLY_FRAMES) {
        const oldest = rt.replyHandles.keys().next().value;
        if (oldest) rt.replyHandles.delete(oldest);
        else break;
      }
    }

    if (!rt.secret.ownerUserId) {
      if (!isGroup && rt.pairingCode && normalizePairingCandidate(text) === rt.pairingCode) {
        rt.secret.ownerUserId = senderUserId;
        rt.secretFingerprint = `${rt.wsUrl}:${rt.secret.botId}:${rt.secret.secret}:${senderUserId}`;
        rt.ownerChatId = chatId;
        rt.pairingCode = undefined;
        rt.lastInboundAt = this.now();
        this.deps.saveSecret(rt.connectorId, rt.secret, "wecom-pairing");
        this.deps.onMetadataUpdated?.(rt.connectorId, { ownerPaired: true });
        this.deps.onStateChanged?.();
        if (reqId) {
          this.sendRespondStream(
            rt,
            reqId,
            "配对成功！我是你的 Herdr Pocket 私人助理，以后直接在企业微信给我发消息就能聊。",
            chatId,
          );
        }
        this.deps.onEvent?.("info", "wecom owner paired", { connectorId: rt.connectorId });
        return;
      }
      if (!isGroup && reqId) {
        this.sendRateLimitedNotice(
          rt,
          reqId,
          chatId,
          `pair:${rt.connectorId}:${senderUserId}`,
          "还没有完成主人配对，请在 Herdr Pocket「连接 → 企业微信」复制配对码发给我即可绑定。",
        );
      }
      return;
    }

    const allowed =
      senderUserId === rt.secret.ownerUserId ||
      Boolean(rt.secret.allowedUserIds?.includes(senderUserId));
    if (!allowed) {
      if (!isGroup && reqId) {
        this.sendRateLimitedNotice(
          rt,
          reqId,
          chatId,
          `unauth:${rt.connectorId}:${senderUserId}`,
          "当前仅对已绑定的主人开放对话权限。",
        );
      }
      return;
    }

    if (!isGroup && senderUserId === rt.secret.ownerUserId) {
      rt.ownerChatId = chatId;
    }
    rt.lastInboundAt = this.now();
    this.enqueueChatTurn(rt, {
      chatId,
      reqId,
      senderUserId,
      senderName: body.from?.name || body.from?.alias || undefined,
      isGroup,
      isOwner: senderUserId === rt.secret.ownerUserId,
      messageId,
      text,
    });
  }

  private sendRateLimitedNotice(
    rt: ManagedWecomRuntime,
    reqId: string,
    chatId: string,
    key: string,
    text: string,
  ): void {
    const now = this.now();
    const prev = this.noticeCooldowns.get(key) ?? 0;
    if (now - prev < WECOM_NOTICE_COOLDOWN_MS) return;
    this.noticeCooldowns.delete(key);
    this.noticeCooldowns.set(key, now);
    while (this.noticeCooldowns.size > WECOM_MAX_NOTICE_COOLDOWNS) {
      const oldest = this.noticeCooldowns.keys().next().value;
      if (oldest) this.noticeCooldowns.delete(oldest);
      else break;
    }
    this.sendRespondStream(rt, reqId, text, chatId);
  }

  private async acquireSlot(): Promise<boolean> {
    if (this.activeInbound < WECOM_MAX_CONCURRENT_INBOUND) {
      this.activeInbound += 1;
      return true;
    }
    if (this.queuedInbound >= WECOM_MAX_QUEUED_INBOUND) return false;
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
    rt: ManagedWecomRuntime,
    turn: {
      chatId: string;
      reqId: string;
      senderUserId: string;
      senderName?: string;
      isGroup: boolean;
      isOwner: boolean;
      messageId: string;
      text: string;
    },
  ): void {
    const queueKey = `${rt.connectorId}:${turn.chatId}`;
    trackBridgeChatTurn(this.chatQueues, queueKey, async () => {
      if (this.closed) return;
      const acquired = await this.acquireSlot();
      if (!acquired) {
        if (turn.reqId) {
          await enqueueBridgeOutbound(this.outboundQueues, queueKey, async () => {
            if (!this.closed) this.sendRespondStream(rt, turn.reqId, "现在同时处理的消息太多了，稍等几秒再发给我试试。", turn.chatId);
          }).catch(() => {});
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
        const rawReply = await this.deps.askAssistant({
          connectorId: rt.connectorId,
          channelLabel: rt.label || "企业微信",
          senderUserId: turn.senderUserId,
          ...(cleanSender ? { senderName: cleanSender } : {}),
          isOwner: turn.isOwner,
          chatId: turn.chatId,
          isGroup: turn.isGroup,
          messageId: turn.messageId,
          text: turn.text,
          origin: {
            channel: "wecom",
            chatType: turn.isGroup ? "group" : "dm",
            ...(cleanSender ? { sender: cleanSender } : {}),
            senderId: turn.senderUserId,
            threadId: turn.chatId,
            externalMessageId: turn.messageId,
            connectorId: rt.connectorId,
            channelLabel: rt.label || "企业微信",
            direction: "inbound",
          },
        });
        const disposition = resolveBridgeReplyDisposition(rawReply);
        if (disposition.kind !== "reply") {
          emitBridgeTurnSilent(this.deps.onEvent, "wecom", disposition, { connectorId: rt.connectorId, chatId: turn.chatId.slice(-8) });
          return;
        }
        await enqueueBridgeOutbound(this.outboundQueues, queueKey, async () => {
          if (this.closed) return;
          if (turn.reqId) this.sendRespondStream(rt, turn.reqId, disposition.text, turn.chatId);
          else this.sendProactiveFrame(rt, turn.chatId, disposition.text);
          this.deps.onEvent?.("info", "wecom turn replied", { connectorId: rt.connectorId, chatId: turn.chatId.slice(-8) });
        });
      } catch (err) {
        emitBridgeTurnError(this.deps.onEvent, "wecom", err, { connectorId: rt.connectorId, chatId: turn.chatId.slice(-8) });
      } finally {
        this.releaseSlot();
      }
    });
  }
}
