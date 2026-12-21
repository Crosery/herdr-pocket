/**
 * Pure-Node bidirectional WeChat iLink Bot long-polling bridge for Herdr Pocket Relay.
 *
 * Architecture:
 * - Zero external SDK dependencies: uses native `fetch` + `node:crypto` against the official
 *   iLink Bot HTTPS endpoints (`POST /ilink/bot/getupdates` & `POST /ilink/bot/sendmessage`).
 * - Credentials (`botToken`, `baseUrl`, `ownerIlinkId`, `lastContextToken`) live strictly inside
 *   ConfigStore's AES-256-GCM sealed storage; `botToken` is never exposed in any API view or log.
 * - High-concurrency non-blocking pipeline:
 *   - Generation-fenced long-poll loop with exponential jittered backoff & precise `-14` session expiry detection.
 *   - Per-chat serialized queues + bounded global concurrency semaphore + bounded LRU message deduplication.
 *   - Persistent `context_token` tracking per peer and sealed owner `lastContextToken` for proactive reachout.
 */
import { randomBytes } from "node:crypto";
import type {
  AssistantConnectorConfig,
  AssistantConnectorLiveState,
  AssistantConnectorTestResult,
  AssistantOrigin,
} from "@herdr-pocket/protocol";
import type { ConnectorSecretRecord, WechatConnectorSecret } from "./configstore.ts";
import {
  generatePairingCode,
  normalizePairingCandidate,
  splitFeishuReplyChunks,
} from "./feishuBridge.ts";
import { pinHttpsOriginOnly } from "./socialProvision.ts";

// ---------------------------------------------------------------------------
// Documented Named Constants
// ---------------------------------------------------------------------------

export const WECHAT_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const WECHAT_ALLOWED_HOSTS = ["weixin.qq.com", "wechat.com"] as const;
const WECHAT_CHANNEL_VERSION = "1.0.0";
const WECHAT_ILINK_APP_ID = "bot";
const WECHAT_ILINK_CLIENT_VERSION = "1";
/** Official iLink long-poll hold window before normal server timeout. */
const WECHAT_LONG_POLL_TIMEOUT_MS = 40_000;
/** Short probe timeout for on-demand connector health checks; timeout implies auth accepted. */
const WECHAT_PROBE_TIMEOUT_MS = 4_500;
/** Timeout for outbound /ilink/bot/sendmessage requests. */
const WECHAT_SEND_TIMEOUT_MS = 12_000;
/** Default reconnect backoff base and ceiling for transient long-poll failures. */
const WECHAT_DEFAULT_RECONNECT_BASE_MS = 3_000;
const WECHAT_MAX_RECONNECT_DELAY_MS = 60_000;
/** Slow retry cadence after iLink returns session-expired code (-14) so we never hammer upstream. */
const WECHAT_EXPIRED_RETRY_DELAY_MS = 60_000;
/** Minimum pacing floor when getupdates returns an instant HTTP 200 empty batch so a misbehaving proxy cannot spin CPU. */
const WECHAT_EMPTY_POLL_MIN_PACE_MS = 500;
const WECHAT_BACKOFF_JITTER_CAP_MS = 1_500;
const WECHAT_SESSION_EXPIRED_CODE = -14;
/** Inbound concurrency, dedup, chunking, and anti-spam bounds. */
const WECHAT_MAX_SEEN_MESSAGES = 4_096;
const WECHAT_MAX_CONCURRENT_INBOUND = 8;
const WECHAT_MAX_QUEUED_INBOUND = 64;
const WECHAT_MAX_REPLY_CHARS = 2_000;
const WECHAT_NOTICE_COOLDOWN_MS = 60 * 60_000;
const WECHAT_MAX_NOTICE_COOLDOWNS = 1_024;
const WECHAT_MAX_CONTEXT_TOKENS = 512;

export function normalizeWechatBaseUrl(raw: string | undefined, allowOverride = false): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return WECHAT_DEFAULT_BASE_URL;
  if (allowOverride) {
    return trimmed.replace(/\/+$/, "");
  }
  const verified = pinHttpsOriginOnly(trimmed, WECHAT_ALLOWED_HOSTS, { allowSubdomains: true });
  if (!verified) {
    throw new Error("微信 iLink 服务地址必须在官方 HTTPS 域名白名单内且不可携带额外路径或查询参数");
  }
  return verified.replace(/\/+$/, "");
}

export function buildWechatIlinkHeaders(botToken: string): Record<string, string> {
  const uin = Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
  return {
    "content-type": "application/json",
    accept: "application/json",
    AuthorizationType: "ilink_bot_token",
    Authorization: `Bearer ${botToken}`,
    "X-WECHAT-UIN": uin,
    "iLink-App-Id": WECHAT_ILINK_APP_ID,
    "iLink-App-ClientVersion": WECHAT_ILINK_CLIENT_VERSION,
  };
}

export interface WechatInboundItem {
  type?: number;
  text_item?: { text?: string };
  voice_item?: { text?: string };
}

export interface WechatInboundMessage {
  message_id?: string;
  seq?: string | number;
  client_id?: string;
  message_type?: number;
  from_user_id?: string;
  context_token?: string;
  item_list?: WechatInboundItem[];
}

export function extractWechatMessageText(msg: WechatInboundMessage): string {
  const parts: string[] = [];
  for (const item of msg.item_list ?? []) {
    if (!item || typeof item !== "object") continue;
    const itemType = Number(item.type ?? 0);
    if (itemType === 1 && typeof item.text_item?.text === "string" && item.text_item.text.trim()) {
      parts.push(item.text_item.text.trim());
    } else if (itemType === 3 && typeof item.voice_item?.text === "string" && item.voice_item.text.trim()) {
      parts.push(item.voice_item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

export interface WechatBridgeInboundRequest {
  connectorId: string;
  channelLabel: string;
  senderIlinkId: string;
  isOwner: boolean;
  messageId: string;
  text: string;
  contextToken?: string;
  origin: AssistantOrigin;
}

export interface WechatBridgeDeps {
  getSecret: (connectorId: string) => ConnectorSecretRecord | null;
  saveSecret: (connectorId: string, secret: WechatConnectorSecret, actor: string) => void;
  onMetadataUpdated?: (
    connectorId: string,
    patch: { botName?: string; ownerPaired?: boolean },
  ) => void;
  askAssistant: (req: WechatBridgeInboundRequest) => Promise<string>;
  onStateChanged?: () => void;
  onEvent?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
  baseUrlOverride?: string;
  fetchImpl?: typeof fetch;
  longPollTimeoutMs?: number;
  probeTimeoutMs?: number;
  reconnectBaseMs?: number;
  expiredRetryDelayMs?: number;
  emptyPollMinPaceMs?: number;
  now?: () => number;
}

interface ManagedWechatRuntime {
  connectorId: string;
  label: string;
  secretFingerprint: string;
  secret: WechatConnectorSecret;
  baseUrl: string;
  pollState: "connecting" | "connected" | "reconnecting" | "expired" | "failed";
  pollError?: string;
  updatesBuf: string;
  pairingCode?: string;
  peerContextTokens: Map<string, string>;
  lastInboundAt?: number;
  lastOutboundAt?: number;
  generation: number;
  abortController: AbortController;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

function isAbortOrTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.name === "TimeoutError";
}

export class WechatBridgeManager {
  private readonly deps: WechatBridgeDeps;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly runtimes = new Map<string, ManagedWechatRuntime>();
  private readonly seenMessageIds = new Map<string, number>();
  private readonly chatQueues = new Map<string, Promise<void>>();
  private readonly noticeCooldowns = new Map<string, number>();
  private activeInbound = 0;
  private queuedInbound = 0;
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  constructor(deps: WechatBridgeDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  private getWechatSecret(connectorId: string): WechatConnectorSecret | null {
    const rec = this.deps.getSecret(connectorId);
    return rec?.kind === "wechat" ? rec : null;
  }

  private isWechatConnector(conn: AssistantConnectorConfig): boolean {
    if (conn.kind !== "wechat") return false;
    const ep = (conn.endpoint ?? "").toLowerCase();
    return !ep.startsWith("wecom://");
  }

  sync(connectors: readonly AssistantConnectorConfig[]): void {
    if (this.closed) return;
    const activeIds = new Set<string>();
    for (const conn of connectors) {
      if (!this.isWechatConnector(conn) || !conn.enabled) continue;
      const secret = this.getWechatSecret(conn.id);
      if (!secret || !secret.botToken) continue;

      let resolvedBase: string;
      try {
        resolvedBase = this.deps.baseUrlOverride
          ? normalizeWechatBaseUrl(this.deps.baseUrlOverride, true)
          : normalizeWechatBaseUrl(secret.baseUrl, false);
      } catch {
        // Invalid/corrupted URL: omit from activeIds so any stale worker is stopped below.
        continue;
      }
      activeIds.add(conn.id);
      const fp = `${resolvedBase}:${secret.botToken}:${secret.ownerIlinkId ?? ""}`;
      const existing = this.runtimes.get(conn.id);
      if (existing && existing.secretFingerprint === fp) {
        existing.label = conn.label || existing.label;
        continue;
      }
      if (existing) {
        this.stopRuntime(existing);
        this.runtimes.delete(conn.id);
      }
      this.startRuntime(conn.id, conn.label || "微信", secret, resolvedBase);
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
    for (const rt of this.runtimes.values()) {
      this.stopRuntime(rt);
    }
    this.runtimes.clear();
    this.chatQueues.clear();
  }

  private stopRuntime(rt: ManagedWechatRuntime): void {
    rt.generation += 1;
    if (rt.retryTimer) {
      clearTimeout(rt.retryTimer);
      rt.retryTimer = null;
    }
    try {
      rt.abortController.abort();
    } catch {
      // Ignore already-aborted controller.
    }
  }

  enrichConnector(conn: AssistantConnectorConfig): AssistantConnectorConfig {
    if (!this.isWechatConnector(conn)) return conn;
    const secret = this.getWechatSecret(conn.id);
    // Any WeChat IM connector (including beta.1 legacy QR records with ilinkai/weixin endpoints
    // or role==="im" without a custom third-party webhook URL) is managed by this bridge.
    const isIlinkConnector =
      Boolean(secret) ||
      Boolean(conn.endpoint && /ilinkai\.weixin\.qq\.com|weixin\.qq\.com|wechat\.com/i.test(conn.endpoint)) ||
      (conn.role === "im" && !conn.endpoint);
    if (!isIlinkConnector) return conn;

    const rt = this.runtimes.get(conn.id);
    if (!conn.enabled) {
      return {
        ...conn,
        ownerPaired: Boolean(secret?.ownerIlinkId),
        liveState: "paused",
      };
    }
    if (!secret || !secret.botToken) {
      return {
        ...conn,
        ownerPaired: false,
        liveState: "needs_credentials",
        liveError: "尚未保存微信机器人凭证，请重新扫码接入。",
      };
    }

    const ownerPaired = Boolean(secret.ownerIlinkId);
    let liveState: AssistantConnectorLiveState = rt?.pollState ?? "connecting";
    if (liveState === "connected" && !ownerPaired) {
      liveState = "needs_pairing";
    }
    return {
      ...conn,
      ownerPaired,
      ...(!ownerPaired && rt?.pairingCode ? { pairingCode: rt.pairingCode } : {}),
      liveState,
      ...(rt?.pollError ? { liveError: rt.pollError } : {}),
      ...(rt?.lastInboundAt !== undefined ? { lastInboundAt: rt.lastInboundAt } : {}),
      ...(rt?.lastOutboundAt !== undefined ? { lastOutboundAt: rt.lastOutboundAt } : {}),
    };
  }

  async verifyManualCredentials(botTokenRaw: string, baseUrlRaw?: string): Promise<{ baseUrl: string }> {
    const botToken = botTokenRaw.trim();
    if (!botToken || botToken.length < 6 || botToken.length > 512 || /\s/.test(botToken)) {
      throw new Error("微信 Bot Token 格式无效");
    }
    const baseUrl = this.deps.baseUrlOverride
      ? normalizeWechatBaseUrl(this.deps.baseUrlOverride, true)
      : normalizeWechatBaseUrl(baseUrlRaw, false);
    const probe = await this.probeGetUpdates(baseUrl, botToken, "");
    if (!probe.ok) {
      throw new Error(probe.message);
    }
    return { baseUrl };
  }

  async testConnector(connectorId: string): Promise<AssistantConnectorTestResult> {
    const testedAt = this.now();
    const secret = this.getWechatSecret(connectorId);
    if (!secret || !secret.botToken) {
      return {
        ok: false,
        testedAt,
        message: "缺少微信机器人凭证，请重新扫码接入或填入 Bot Token。",
      };
    }
    let baseUrl: string;
    try {
      baseUrl = this.deps.baseUrlOverride
        ? normalizeWechatBaseUrl(this.deps.baseUrlOverride, true)
        : normalizeWechatBaseUrl(secret.baseUrl, false);
    } catch (err) {
      return { ok: false, testedAt, message: (err as Error).message };
    }
    const rt = this.runtimes.get(connectorId);
    const probe = await this.probeGetUpdates(baseUrl, secret.botToken, rt?.updatesBuf ?? secret.updatesBuf ?? "");
    if (!probe.ok) {
      if (probe.expired && rt) {
        rt.pollState = "expired";
        rt.pollError = probe.message;
        this.deps.onStateChanged?.();
      }
      return { ok: false, testedAt, message: probe.message };
    }
    if (rt && rt.pollState !== "connected" && rt.pollState !== "expired") {
      rt.pollState = "connected";
      rt.pollError = undefined;
      this.deps.onStateChanged?.();
    }
    if (!secret.ownerIlinkId) {
      const code = rt?.pairingCode ?? generatePairingCode();
      if (rt && !rt.pairingCode) rt.pairingCode = code;
      return {
        ok: true,
        testedAt,
        message: `微信长轮询鉴权有效；请在微信私聊发送认主口令 ${code} 完成绑定。`,
      };
    }
    return {
      ok: true,
      testedAt,
      message: "微信长轮询在线，鉴权有效，可直接私聊收发消息。",
    };
  }

  private async probeGetUpdates(
    baseUrl: string,
    botToken: string,
    updatesBuf: string,
  ): Promise<{ ok: boolean; expired?: boolean; message: string }> {
    const timeoutMs = this.deps.probeTimeoutMs ?? WECHAT_PROBE_TIMEOUT_MS;
    try {
      const res = await this.fetchImpl(`${baseUrl}/ilink/bot/getupdates`, {
        method: "POST",
        headers: buildWechatIlinkHeaders(botToken),
        body: JSON.stringify({
          get_updates_buf: updatesBuf,
          base_info: { channel_version: WECHAT_CHANNEL_VERSION },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = (await res.json().catch(() => null)) as {
        errcode?: number;
        ret?: number;
        errmsg?: string;
      } | null;
      const errcode = body?.errcode;
      const ret = body?.ret;
      if (errcode === WECHAT_SESSION_EXPIRED_CODE || ret === WECHAT_SESSION_EXPIRED_CODE) {
        return {
          ok: false,
          expired: true,
          message: "微信登录态已过期（-14），请重新扫码接入。",
        };
      }
      if (res.ok && (errcode === undefined || errcode === 0) && (ret === undefined || ret === 0)) {
        return { ok: true, message: "微信长轮询鉴权有效" };
      }
      return {
        ok: false,
        message: `微信接口校验失败：${body?.errmsg || errcode || ret || `HTTP ${res.status}`}`,
      };
    } catch (err) {
      // A held long-poll that reaches the probe timeout proves upstream accepted auth and waited for events.
      if (isAbortOrTimeout(err)) {
        return { ok: true, message: "微信长轮询鉴权有效（长轮询挂起正常）" };
      }
      return { ok: false, message: "无法连接微信 iLink 服务，请检查网络连通性。" };
    }
  }

  lastProactiveError?: string;

  async sendProactiveToOwners(text: string): Promise<number> {
    const clean = text.trim();
    this.lastProactiveError = undefined;
    if (!clean) {
      this.lastProactiveError = "empty_text";
      return 0;
    }
    let sent = 0;
    for (const rt of this.runtimes.values()) {
      if (!rt.secret.ownerIlinkId || rt.pollState === "expired" || rt.pollState === "failed") continue;
      const ctx = rt.peerContextTokens.get(rt.secret.ownerIlinkId) ?? rt.secret.lastContextToken ?? "";
      const res = await this.sendTextChunks(rt, rt.secret.ownerIlinkId, clean, ctx);
      if (res.ok) sent += 1;
      else if (res.error) this.lastProactiveError = res.error;
    }
    if (sent > 0) this.lastProactiveError = undefined;
    return sent;
  }

  async sendProactiveToOwnersDetailed(text: string): Promise<{ sent: number; error?: string }> {
    const sent = await this.sendProactiveToOwners(text);
    return sent > 0 ? { sent } : { sent: 0, ...(this.lastProactiveError ? { error: this.lastProactiveError } : {}) };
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
      ? [this.runtimes.get(opts.connectorId)].filter((rt): rt is ManagedWechatRuntime => Boolean(rt))
      : [...this.runtimes.values()].filter((rt) => rt.pollState !== "expired" && rt.pollState !== "failed");
    const rt = candidates[0];
    if (!rt) return { ok: false, sentChunks: 0, totalChunks: 0, error: "wechat_not_connected" };
    const targetUserId = (opts.threadId || rt.secret.ownerIlinkId || "").trim();
    if (!targetUserId) {
      return { ok: false, sentChunks: 0, totalChunks: 0, error: "wechat_owner_not_paired" };
    }
    const ctx =
      rt.peerContextTokens.get(targetUserId) ??
      (targetUserId === rt.secret.ownerIlinkId ? rt.secret.lastContextToken : undefined) ??
      "";
    return this.sendTextChunks(rt, targetUserId, clean, ctx);
  }

  private async sendTextChunks(
    rt: ManagedWechatRuntime,
    toUserId: string,
    text: string,
    contextToken: string,
  ): Promise<{ ok: boolean; externalMessageId?: string; sentChunks: number; totalChunks: number; error?: string }> {
    const chunks = splitFeishuReplyChunks(text, WECHAT_MAX_REPLY_CHARS);
    let sentChunks = 0;
    let firstClientId = "";
    for (let i = 0; i < chunks.length; i += 1) {
      const clientId = `hp-${this.now()}-${randomBytes(4).toString("hex")}`;
      try {
        const res = await this.fetchImpl(`${rt.baseUrl}/ilink/bot/sendmessage`, {
          method: "POST",
          headers: buildWechatIlinkHeaders(rt.secret.botToken),
          body: JSON.stringify({
            msg: {
              from_user_id: "",
              to_user_id: toUserId,
              client_id: clientId,
              message_type: 2,
              message_state: 2,
              context_token: contextToken,
              item_list: [{ type: 1, text_item: { text: chunks[i]! } }],
            },
            base_info: { channel_version: WECHAT_CHANNEL_VERSION },
          }),
          redirect: "error",
          signal: AbortSignal.timeout(WECHAT_SEND_TIMEOUT_MS),
        });
        const body = (await res.json().catch(() => null)) as {
          errcode?: number;
          ret?: number;
          errmsg?: string;
        } | null;
        const errcode = body?.errcode;
        const ret = body?.ret;
        if (errcode === WECHAT_SESSION_EXPIRED_CODE || ret === WECHAT_SESSION_EXPIRED_CODE) {
          rt.pollState = "expired";
          rt.pollError = "微信登录态已过期（-14），请重新扫码接入";
          this.deps.onStateChanged?.();
          return {
            ok: false,
            sentChunks,
            totalChunks: chunks.length,
            ...(firstClientId ? { externalMessageId: firstClientId } : {}),
            error: "wechat_session_expired",
          };
        }
        if (!res.ok || (errcode !== undefined && errcode !== 0) || (ret !== undefined && ret !== 0)) {
          const rawReason = String(body?.errmsg || errcode || ret || `HTTP ${res.status}`);
          const error = !contextToken.trim()
            ? `尚未收到你在微信发给机器人的首条私聊（缺少会话 context_token，上游返回：${rawReason}），请先在微信给机器人发一句任意消息，随后即可随时主动推送`
            : rawReason;
          return {
            ok: false,
            sentChunks,
            totalChunks: chunks.length,
            ...(firstClientId ? { externalMessageId: firstClientId } : {}),
            error,
          };
        }
        if (i === 0) firstClientId = clientId;
        sentChunks += 1;
      } catch (err) {
        return {
          ok: false,
          sentChunks,
          totalChunks: chunks.length,
          ...(firstClientId ? { externalMessageId: firstClientId } : {}),
          error: (err as Error).message || "wechat_send_failed",
        };
      }
    }
    rt.lastOutboundAt = this.now();
    this.deps.onStateChanged?.();
    return {
      ok: true,
      sentChunks,
      totalChunks: chunks.length,
      ...(firstClientId ? { externalMessageId: firstClientId } : {}),
    };
  }

  private startRuntime(
    connectorId: string,
    label: string,
    secret: WechatConnectorSecret,
    baseUrl: string,
  ): void {
    const peerContextTokens = new Map<string, string>();
    if (secret.ownerIlinkId && secret.lastContextToken) {
      peerContextTokens.set(secret.ownerIlinkId, secret.lastContextToken);
    }
    const rt: ManagedWechatRuntime = {
      connectorId,
      label,
      secretFingerprint: `${baseUrl}:${secret.botToken}:${secret.ownerIlinkId ?? ""}`,
      secret: { ...secret },
      baseUrl,
      pollState: "connecting",
      updatesBuf: secret.updatesBuf ?? "",
      pairingCode: secret.ownerIlinkId ? undefined : generatePairingCode(),
      peerContextTokens,
      generation: 1,
      abortController: new AbortController(),
      retryTimer: null,
    };
    this.runtimes.set(connectorId, rt);
    void this.pollLoop(rt, rt.generation);
  }

  private waitRetry(rt: ManagedWechatRuntime, gen: number, delayMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.closed || rt.generation !== gen || this.runtimes.get(rt.connectorId) !== rt) {
        resolve(false);
        return;
      }
      if (rt.retryTimer) clearTimeout(rt.retryTimer);
      rt.retryTimer = setTimeout(() => {
        rt.retryTimer = null;
        resolve(!this.closed && rt.generation === gen && this.runtimes.get(rt.connectorId) === rt);
      }, Math.max(10, delayMs));
      rt.retryTimer.unref?.();
    });
  }

  private async pollLoop(rt: ManagedWechatRuntime, gen: number): Promise<void> {
    const baseBackoff = this.deps.reconnectBaseMs ?? WECHAT_DEFAULT_RECONNECT_BASE_MS;
    const pollTimeoutMs = this.deps.longPollTimeoutMs ?? WECHAT_LONG_POLL_TIMEOUT_MS;
    const emptyPollMinPaceMs = this.deps.emptyPollMinPaceMs ?? WECHAT_EMPTY_POLL_MIN_PACE_MS;
    let backoff = baseBackoff;

    while (!this.closed && rt.generation === gen && this.runtimes.get(rt.connectorId) === rt) {
      const prevState = rt.pollState;
      if (prevState !== "connected" && prevState !== "expired") {
        rt.pollState = prevState === "reconnecting" ? "reconnecting" : "connecting";
      }
      const pollStartedAt = this.now();
      try {
        const res = await this.fetchImpl(`${rt.baseUrl}/ilink/bot/getupdates`, {
          method: "POST",
          headers: buildWechatIlinkHeaders(rt.secret.botToken),
          body: JSON.stringify({
            get_updates_buf: rt.updatesBuf,
            base_info: { channel_version: WECHAT_CHANNEL_VERSION },
          }),
          redirect: "error",
          signal: AbortSignal.any([rt.abortController.signal, AbortSignal.timeout(pollTimeoutMs)]),
        });
        if (this.closed || rt.generation !== gen) return;
        let notifiedConnected = false;
        if (res.ok && rt.pollState !== "connected" && rt.pollState !== "expired") {
          rt.pollState = "connected";
          rt.pollError = undefined;
          backoff = baseBackoff;
          notifiedConnected = true;
          this.deps.onStateChanged?.();
          this.deps.onEvent?.("info", "wechat long-poll connected (response headers)", {
            connectorId: rt.connectorId,
          });
        }
        const body = (await res.json().catch(() => null)) as {
          errcode?: number;
          ret?: number;
          errmsg?: string;
          get_updates_buf?: string;
          msgs?: WechatInboundMessage[];
        } | null;
        const errcode = body?.errcode;
        const ret = body?.ret;

        if (res.ok && (errcode === undefined || errcode === 0) && (ret === undefined || ret === 0)) {
          const becameConnected = !notifiedConnected && rt.pollState !== "connected";
          rt.pollState = "connected";
          rt.pollError = undefined;
          backoff = baseBackoff;
          const msgs = Array.isArray(body?.msgs) ? body.msgs : [];
          if (typeof body?.get_updates_buf === "string" && body.get_updates_buf && body.get_updates_buf !== rt.updatesBuf) {
            rt.updatesBuf = body.get_updates_buf;
            rt.secret.updatesBuf = body.get_updates_buf;
            if (msgs.length > 0) {
              this.deps.saveSecret(rt.connectorId, rt.secret, "wechat-cursor");
            }
          }
          if (becameConnected) {
            this.deps.onStateChanged?.();
            this.deps.onEvent?.("info", "wechat long-poll connected", { connectorId: rt.connectorId });
          }
          for (const msg of msgs) {
            if (msg && typeof msg === "object") {
              void this.handleWechatMessage(rt, msg);
            }
          }
          if (msgs.length === 0 && emptyPollMinPaceMs > 0) {
            const elapsedMs = Math.max(0, this.now() - pollStartedAt);
            if (elapsedMs < emptyPollMinPaceMs) {
              const cont = await this.waitRetry(rt, gen, emptyPollMinPaceMs - elapsedMs);
              if (!cont) return;
            }
          }
          continue;
        }

        if (errcode === WECHAT_SESSION_EXPIRED_CODE || ret === WECHAT_SESSION_EXPIRED_CODE) {
          rt.pollState = "expired";
          rt.pollError = "微信登录态已过期（-14），请重新扫码接入";
          this.deps.onStateChanged?.();
          this.deps.onEvent?.("warn", "wechat session expired (-14)", { connectorId: rt.connectorId });
          const expiredDelay = this.deps.expiredRetryDelayMs ?? WECHAT_EXPIRED_RETRY_DELAY_MS;
          const cont = await this.waitRetry(rt, gen, expiredDelay);
          if (!cont) return;
          continue;
        }

        rt.pollState = "reconnecting";
        rt.pollError = String(body?.errmsg || errcode || ret || `HTTP ${res.status}`).slice(0, 200);
        this.deps.onStateChanged?.();
      } catch (err) {
        if (this.closed || rt.generation !== gen || rt.abortController.signal.aborted) return;
        if (isAbortOrTimeout(err)) {
          const becameConnected = rt.pollState !== "connected";
          rt.pollState = "connected";
          rt.pollError = undefined;
          backoff = baseBackoff;
          if (becameConnected) {
            this.deps.onStateChanged?.();
            this.deps.onEvent?.("info", "wechat long-poll connected (timeout keepalive)", {
              connectorId: rt.connectorId,
            });
          }
          continue;
        }
        rt.pollState = "reconnecting";
        rt.pollError = (err as Error).message?.slice(0, 200) || "微信长轮询网络异常";
        this.deps.onStateChanged?.();
        this.deps.onEvent?.("warn", "wechat poll error", {
          connectorId: rt.connectorId,
          error: rt.pollError,
        });
      }

      const jitter = Math.floor(Math.random() * Math.min(backoff, WECHAT_BACKOFF_JITTER_CAP_MS));
      const cont = await this.waitRetry(rt, gen, backoff + jitter);
      if (!cont) return;
      backoff = Math.min(WECHAT_MAX_RECONNECT_DELAY_MS, backoff * 2);
    }
  }

  /** Visible for deterministic tests: handles one decoded iLink inbound message directly. */
  async handleWechatMessage(
    rtOrId: ManagedWechatRuntime | string,
    msg: WechatInboundMessage,
  ): Promise<void> {
    const rt = typeof rtOrId === "string" ? this.runtimes.get(rtOrId) : rtOrId;
    if (!rt) return;
    if (Number(msg.message_type ?? 0) !== 1) return;

    const fromUserId = typeof msg.from_user_id === "string" ? msg.from_user_id.trim() : "";
    const text = extractWechatMessageText(msg);
    if (!fromUserId || !text) return;

    if (rt.pollState === "connecting" || rt.pollState === "reconnecting") {
      rt.pollState = "connected";
      rt.pollError = undefined;
      this.deps.onStateChanged?.();
    }

    const rawMsgId = String(msg.message_id ?? msg.seq ?? msg.client_id ?? "").trim();
    const messageId = rawMsgId || `wx_${this.now()}_${randomBytes(4).toString("hex")}`;
    const dedupKey = `${rt.connectorId}:${messageId}`;
    if (rawMsgId && this.seenMessageIds.has(dedupKey)) return;
    if (rawMsgId) {
      this.seenMessageIds.set(dedupKey, this.now());
      while (this.seenMessageIds.size > WECHAT_MAX_SEEN_MESSAGES) {
        const oldest = this.seenMessageIds.keys().next().value;
        if (oldest) this.seenMessageIds.delete(oldest);
        else break;
      }
    }

    const ctxTok = typeof msg.context_token === "string" ? msg.context_token.trim() : "";
    if (ctxTok) {
      this.rememberPeerContextToken(rt, fromUserId, ctxTok);
    }

    // Pairing flow when ownerIlinkId is not yet bound.
    if (!rt.secret.ownerIlinkId) {
      if (rt.pairingCode && normalizePairingCandidate(text) === rt.pairingCode) {
        rt.secret.ownerIlinkId = fromUserId;
        if (ctxTok) rt.secret.lastContextToken = ctxTok;
        if (rt.updatesBuf) rt.secret.updatesBuf = rt.updatesBuf;
        rt.secretFingerprint = `${rt.baseUrl}:${rt.secret.botToken}:${fromUserId}`;
        rt.pairingCode = undefined;
        rt.lastInboundAt = this.now();
        this.deps.saveSecret(rt.connectorId, rt.secret, "wechat-pairing");
        this.deps.onMetadataUpdated?.(rt.connectorId, { ownerPaired: true });
        this.deps.onStateChanged?.();
        await this.sendTextChunks(
          rt,
          fromUserId,
          "认主绑定成功！我是你的 Herdr Pocket 私人助理，以后直接在微信给我发消息就能聊。",
          ctxTok,
        );
        this.deps.onEvent?.("info", "wechat owner paired", { connectorId: rt.connectorId });
        return;
      }
      await this.sendRateLimitedNotice(
        rt,
        fromUserId,
        ctxTok,
        `pair:${rt.connectorId}:${fromUserId}`,
        "尚未完成主人绑定，请在 Herdr Pocket「社交账号 → 微信」复制 6 位认主口令发送给我即可完成绑定。",
      );
      return;
    }

    const isOwner =
      fromUserId === rt.secret.ownerIlinkId ||
      Boolean(rt.secret.allowedIlinkIds?.includes(fromUserId));
    if (!isOwner) {
      await this.sendRateLimitedNotice(
        rt,
        fromUserId,
        ctxTok,
        `unauth:${rt.connectorId}:${fromUserId}`,
        "当前仅对已绑定的主人开放对话权限。",
      );
      return;
    }

    if (fromUserId === rt.secret.ownerIlinkId && ctxTok && ctxTok !== rt.secret.lastContextToken) {
      rt.secret.lastContextToken = ctxTok;
      if (rt.updatesBuf) rt.secret.updatesBuf = rt.updatesBuf;
      this.deps.saveSecret(rt.connectorId, rt.secret, "wechat-context");
    }

    rt.lastInboundAt = this.now();
    this.enqueueChatTurn(rt, {
      fromUserId,
      messageId,
      text,
      contextToken: ctxTok,
      isOwner: fromUserId === rt.secret.ownerIlinkId,
    });
  }

  private rememberPeerContextToken(rt: ManagedWechatRuntime, peerId: string, token: string): void {
    rt.peerContextTokens.set(peerId, token);
    while (rt.peerContextTokens.size > WECHAT_MAX_CONTEXT_TOKENS) {
      const oldest = rt.peerContextTokens.keys().next().value;
      if (oldest) rt.peerContextTokens.delete(oldest);
      else break;
    }
  }

  private async sendRateLimitedNotice(
    rt: ManagedWechatRuntime,
    toUserId: string,
    contextToken: string,
    key: string,
    text: string,
  ): Promise<void> {
    const now = this.now();
    const prev = this.noticeCooldowns.get(key) ?? 0;
    if (now - prev < WECHAT_NOTICE_COOLDOWN_MS) return;
    this.noticeCooldowns.delete(key);
    this.noticeCooldowns.set(key, now);
    while (this.noticeCooldowns.size > WECHAT_MAX_NOTICE_COOLDOWNS) {
      const oldest = this.noticeCooldowns.keys().next().value;
      if (oldest) this.noticeCooldowns.delete(oldest);
      else break;
    }
    await this.sendTextChunks(rt, toUserId, text, contextToken).catch(() => {});
  }

  private async acquireSlot(): Promise<boolean> {
    if (this.activeInbound < WECHAT_MAX_CONCURRENT_INBOUND) {
      this.activeInbound += 1;
      return true;
    }
    if (this.queuedInbound >= WECHAT_MAX_QUEUED_INBOUND) return false;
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
    rt: ManagedWechatRuntime,
    turn: {
      fromUserId: string;
      messageId: string;
      text: string;
      contextToken: string;
      isOwner: boolean;
    },
  ): void {
    const queueKey = `${rt.connectorId}:${turn.fromUserId}`;
    const prev = this.chatQueues.get(queueKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (this.closed) return;
        const acquired = await this.acquireSlot();
        if (!acquired) {
          await this.sendTextChunks(
            rt,
            turn.fromUserId,
            "现在同时处理的消息太多了，稍等几秒再发给我试试。",
            turn.contextToken,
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
            channelLabel: rt.label || "微信",
            senderIlinkId: turn.fromUserId,
            isOwner: turn.isOwner,
            messageId: turn.messageId,
            text: turn.text,
            ...(turn.contextToken ? { contextToken: turn.contextToken } : {}),
            origin: {
              channel: "wechat",
              chatType: "dm",
              senderId: turn.fromUserId,
              threadId: turn.fromUserId,
              externalMessageId: turn.messageId,
              connectorId: rt.connectorId,
              channelLabel: rt.label || "微信",
              direction: "inbound",
            },
          });
          await this.sendTextChunks(
            rt,
            turn.fromUserId,
            replyText || "收到，但这次没生成可显示的回复。",
            turn.contextToken,
          );
          this.deps.onEvent?.("info", "wechat turn replied", {
            connectorId: rt.connectorId,
            peer: turn.fromUserId.slice(-8),
          });
        } catch (err) {
          this.deps.onEvent?.("error", "wechat turn failed", {
            connectorId: rt.connectorId,
            error: (err as Error).message,
          });
          await this.sendTextChunks(
            rt,
            turn.fromUserId,
            "消息收到了，但助理暂时没能回复，请稍后再试。",
            turn.contextToken,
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
