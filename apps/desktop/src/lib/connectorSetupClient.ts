/**
 * Desktop client transport & live event store for inline external-service setup cards
 * and deterministic `connector_ready` synchronization across devices.
 */
import {
  resolveRelaySubpathUrl,
  sanitizeConnectorQrUrl,
  sanitizeConnectorQuickAuthUrl,
  sanitizeConnectorSetupCard,
  type AssistantConnectorKind,
  type AssistantItem,
  type ConnectorAuthScopesMode,
  type ConnectorDiscoverResult,
  type ConnectorQuickAuthAttemptView,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
  type FeishuUserOAuthAttemptView,
  type SocialProvisionAttemptView,
  type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import { getActiveToken } from "./relay";
import { isMockServer } from "./demoIdentity";
import { createStore, settingsStore } from "./store";

const SETUP_CARD_SUBMIT_TIMEOUT_MS = 25_000;
const SETUP_CARD_ENDPOINT = "/v1/assistant/connectors/setup-card";
const QUICK_AUTH_START_PATH = "/v1/assistant/connectors/quick-auth/start";
const QUICK_AUTH_BASE_PATH = "/v1/assistant/connectors/quick-auth";
const CONNECTOR_DISCOVER_PATH = "/v1/assistant/connectors/discover";
const SOCIAL_PROVISION_START_PATH = "/v1/assistant/social/provision/start";
const SOCIAL_PROVISION_BASE_PATH = "/v1/assistant/social/provision";
const FEISHU_USER_OAUTH_START_PATH = "/v1/assistant/feishu/user-oauth/start";
const FEISHU_USER_OAUTH_BASE_PATH = "/v1/assistant/feishu/user-oauth";
const QR_ACTION_TIMEOUT_MS = 15_000;
const DEMO_QR_TTL_MS = 5 * 60_000;
export const QUICK_AUTH_POLL_INTERVAL_MS = 2_000;
const MAX_SEEN_READY_KEYS = 256;
const MAX_TRACKED_AUTO_INIT_SETUPS = 128;

export class ConnectorHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ConnectorHttpError";
    this.status = status;
  }
}

export function isConnectorHttpNotFound(err: unknown): boolean {
  return err instanceof ConnectorHttpError && err.status === 404;
}

export interface ConnectorClientOptions {
  fetchImpl?: typeof fetch;
  serverOverride?: string;
  tokenOverride?: string;
  signal?: AbortSignal;
}

export interface ConnectorReadyClientState {
  bySetupId: Record<string, ConnectorReadyEvent>;
  byKind: Record<string, ConnectorReadyEvent>;
  lastEvent: ConnectorReadyEvent | null;
}

export const connectorReadyStore = createStore<ConnectorReadyClientState>({
  bySetupId: {},
  byKind: {},
  lastEvent: null,
});

const readyListeners = new Set<(event: ConnectorReadyEvent) => void>();
const seenReadyKeys = new Set<string>();

function readyEventKey(event: ConnectorReadyEvent): string {
  return `${event.connectorId}@${event.readyAt}`;
}

export function subscribeConnectorReady(listener: (event: ConnectorReadyEvent) => void): () => void {
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

/**
 * Publishes a `connector_ready` event deduplicated by `(connectorId, readyAt)`.
 * Returns `true` when newly published and `false` when already processed (prevents duplicate toasts & reloads).
 */
export function publishConnectorReadyEvent(event: ConnectorReadyEvent): boolean {
  const key = readyEventKey(event);
  if (seenReadyKeys.has(key)) return false;
  const curState = connectorReadyStore.get();
  if (
    event.setupIds.length > 0 &&
    event.setupIds.every((sid) => curState.bySetupId[sid]?.connectorId === event.connectorId)
  ) {
    return false;
  }
  if (seenReadyKeys.size >= MAX_SEEN_READY_KEYS) {
    const oldest = seenReadyKeys.values().next().value;
    if (oldest !== undefined) seenReadyKeys.delete(oldest);
  }
  seenReadyKeys.add(key);

  connectorReadyStore.set((prev) => {
    const nextBySetup = { ...prev.bySetupId };
    for (const sid of event.setupIds) nextBySetup[sid] = event;
    const nextByKind =
      event.setupIds.length === 0 ? { ...prev.byKind, [event.connectorKind]: event } : prev.byKind;
    return {
      bySetupId: nextBySetup,
      byKind: nextByKind,
      lastEvent: event,
    };
  });
  for (const fn of readyListeners) fn(event);
  return true;
}

/** Prunes cached `byKind` entries for kinds that are no longer active after unbind/removal. */
export function pruneConnectorReadyByActiveKinds(activeKinds: ReadonlySet<string>): void {
  connectorReadyStore.set((prev) => {
    let changed = false;
    const nextByKind: Record<string, ConnectorReadyEvent> = {};
    for (const [kind, ev] of Object.entries(prev.byKind)) {
      if (activeKinds.has(kind)) nextByKind[kind] = ev;
      else changed = true;
    }
    return changed ? { ...prev, byKind: nextByKind } : prev;
  });
}

export function resetConnectorReadyClientState(): void {
  seenReadyKeys.clear();
  autoInitStartedBySetupId.clear();
  connectorReadyStore.set({ bySetupId: {}, byKind: {}, lastEvent: null });
}

export function matchesExternalKindReadyEvent(
  card: ConnectorSetupCardPayload,
  event: ConnectorReadyEvent | undefined,
): boolean {
  if (!event || event.setupIds.length > 0) return false;
  if (card.connectorKind !== event.connectorKind) return false;
  if (card.connectorId && card.connectorId !== event.connectorId) return false;
  if (card.status === "connected" || card.status === "cancelled") return false;
  if (typeof card.createdAt === "number" && event.readyAt < card.createdAt) return false;
  return true;
}

export function applyConnectorReadyToCard(
  card: ConnectorSetupCardPayload,
  event: ConnectorReadyEvent,
): ConnectorSetupCardPayload {
  const matchedById = event.setupIds.includes(card.setupId);
  const matchedByKind = matchesExternalKindReadyEvent(card, event);
  if (!matchedById && !matchedByKind) return card;
  const statusMessage =
    event.configuredVia === "other_device"
      ? "已通过其他设备连接，正在继续之前的任务"
      : event.configuredVia === "settings"
        ? "已在设置中连接，正在继续之前的任务"
        : "已连接，正在继续之前的任务";
  const unlockedTools = event.unlockedTools.length > 0 ? event.unlockedTools : card.unlockedTools;
  return sanitizeConnectorSetupCard({
    ...card,
    connectorId: event.connectorId,
    status: "connected",
    statusMessage,
    connectedAt: event.readyAt,
    configuredVia: event.configuredVia,
    ...(unlockedTools?.length ? { unlockedTools } : {}),
    ...(event.accountHint ? { accountHint: event.accountHint } : {}),
  });
}

export function applyConnectorReadyToItems(
  items: readonly AssistantItem[],
  event: ConnectorReadyEvent,
): AssistantItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (!item.connectorSetupCard) return item;
    const updatedCard = applyConnectorReadyToCard(item.connectorSetupCard, event);
    if (updatedCard === item.connectorSetupCard) return item;
    changed = true;
    return { ...item, connectorSetupCard: updatedCard };
  });
  return changed ? next : [...items];
}

export function resolveConnectorSetupCardUrl(server: string): string | null {
  return resolveRelaySubpathUrl(server, SETUP_CARD_ENDPOINT);
}

export async function submitConnectorSetupCard(
  payload: ConnectorSetupSubmitPayload,
  opts: ConnectorClientOptions = {},
): Promise<ConnectorSetupSubmitResult> {
  const server = opts.serverOverride ?? settingsStore.get().server;
  if (server && isMockServer(server)) {
    const now = Date.now();
    const kind = payload.connectorKind ?? "github";
    const connectorId = payload.connectorId ?? `conn_demo_${kind}`;
    const readyEvent: ConnectorReadyEvent = {
      connectorId,
      connectorKind: kind,
      setupIds: [payload.setupId],
      unlockedTools: [],
      configuredVia: "inline_card",
      readyAt: now,
      label: payload.label ?? kind,
    };
    publishConnectorReadyEvent(readyEvent);
    return {
      ok: true,
      setupId: payload.setupId,
      status: "connected",
      message: "已连接，正在继续之前的任务",
      readyEvent,
      resumed: true,
    };
  }
  const url = server ? resolveConnectorSetupCardUrl(server) : null;
  if (!url) {
    return {
      ok: false,
      setupId: payload.setupId,
      status: "failed",
      message: "尚未连接到中继服务，请稍后重试",
    };
  }
  const token = opts.tokenOverride ?? getActiveToken() ?? undefined;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SETUP_CARD_SUBMIT_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => null)) as
      | ConnectorSetupSubmitResult
      | { error?: { message?: string }; message?: string }
      | null;
    if (data && "ok" in data && typeof data.ok === "boolean") {
      if (data.ok && data.readyEvent) publishConnectorReadyEvent(data.readyEvent);
      return data;
    }
    const errMsg =
      (data && "error" in data && data.error?.message) ||
      (data && "message" in data && typeof data.message === "string" && data.message.trim()) ||
      `校验失败（HTTP ${res.status}）`;
    return { ok: false, setupId: payload.setupId, status: "failed", message: errMsg };
  } catch (err) {
    const msg = err instanceof Error && err.message.trim() ? err.message.trim() : "校验连接失败，请核对后重试";
    return { ok: false, setupId: payload.setupId, status: "failed", message: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function requestInlineConnectorJson<T>(
  path: string,
  method: "GET" | "POST",
  body: unknown,
  opts: ConnectorClientOptions = {},
): Promise<T> {
  const server = opts.serverOverride ?? settingsStore.get().server;
  const url = server ? resolveRelaySubpathUrl(server, path) : null;
  if (!url) throw new Error("尚未连接到中继服务，请稍后重试");
  const token = opts.tokenOverride ?? getActiveToken() ?? undefined;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), QR_ACTION_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method,
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const data = (await res.json().catch(() => null)) as
      | (T & { error?: { message?: string } | string; message?: string })
      | null;
    if (!res.ok || !data) {
      const msg =
        (typeof data?.error === "object" && data.error?.message) ||
        (typeof data?.message === "string" && data.message.trim()) ||
        `请求失败（HTTP ${res.status}）`;
      throw new ConnectorHttpError(res.status, msg);
    }
    return data;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}

export async function startInlineSocialQrProvision(
  platform: SocialQrPlatform,
  opts: ConnectorClientOptions = {},
): Promise<SocialProvisionAttemptView> {
  const server = opts.serverOverride ?? settingsStore.get().server;
  if (server && isMockServer(server)) {
    const now = Date.now();
    return {
      id: `sp_demo_${platform}`,
      platform,
      status: "pending",
      qrUrl: `https://open.feishu.cn/page/demo?platform=${platform}`,
      instruction: "演示模式：可直接扫码或点击确认体验接入",
      statusText: "等待扫码确认…",
      createdAt: now,
      expiresAt: now + DEMO_QR_TTL_MS,
    };
  }
  return requestInlineConnectorJson<SocialProvisionAttemptView>(
    SOCIAL_PROVISION_START_PATH,
    "POST",
    { platform, source: "inline_card" },
    opts,
  );
}

export async function pollInlineSocialQrProvision(
  attemptId: string,
  opts: ConnectorClientOptions = {},
): Promise<SocialProvisionAttemptView> {
  return requestInlineConnectorJson<SocialProvisionAttemptView>(
    `${SOCIAL_PROVISION_BASE_PATH}/${encodeURIComponent(attemptId)}`,
    "GET",
    undefined,
    opts,
  );
}

export async function cancelInlineSocialQrProvision(
  attemptId: string,
  opts: ConnectorClientOptions = {},
): Promise<void> {
  await requestInlineConnectorJson(
    `${SOCIAL_PROVISION_BASE_PATH}/${encodeURIComponent(attemptId)}/cancel`,
    "POST",
    {},
    opts,
  ).catch(() => {});
}

export async function startInlineFeishuUserOAuth(
  params: { connectorId?: string; region?: "feishu" | "lark"; permissionMode: ConnectorAuthScopesMode },
  opts: ConnectorClientOptions = {},
): Promise<FeishuUserOAuthAttemptView> {
  return requestInlineConnectorJson<FeishuUserOAuthAttemptView>(FEISHU_USER_OAUTH_START_PATH, "POST", params, opts);
}

export async function pollInlineFeishuUserOAuth(
  attemptId: string,
  opts: ConnectorClientOptions = {},
): Promise<FeishuUserOAuthAttemptView> {
  return requestInlineConnectorJson<FeishuUserOAuthAttemptView>(
    `${FEISHU_USER_OAUTH_BASE_PATH}/${encodeURIComponent(attemptId)}`,
    "GET",
    undefined,
    opts,
  );
}

export async function cancelInlineFeishuUserOAuth(
  attemptId: string,
  opts: ConnectorClientOptions = {},
): Promise<void> {
  await requestInlineConnectorJson(
    `${FEISHU_USER_OAUTH_BASE_PATH}/${encodeURIComponent(attemptId)}/cancel`,
    "POST",
    {},
    opts,
  ).catch(() => {});
}

export async function startInlineConnectorQuickAuth(
  params: { connectorKind: AssistantConnectorKind; setupId?: string; presetId?: string; label?: string; source?: "inline_card" | "settings" },
  opts: ConnectorClientOptions = {},
): Promise<ConnectorQuickAuthAttemptView> {
  const server = opts.serverOverride ?? settingsStore.get().server;
  if (server && isMockServer(server)) {
    const now = Date.now();
    if (params.connectorKind === "webhook") {
      return {
        id: "cqa_demo_webhook",
        connectorKind: "webhook",
        mode: "managed_webhook",
        status: "connected",
        instruction: "演示模式：已生成托管 Webhook 地址",
        statusText: "托管 Webhook 已就绪",
        createdAt: now,
        expiresAt: now + DEMO_QR_TTL_MS,
        connectorId: "conn_demo_webhook",
        connectorLabel: "托管 Webhook",
        hookId: "wh_demo",
        webhookUrl: "https://pocket.example.com/v1/assistant/webhooks/wh_demo",
        signingSecret: "whsec_demo_0000000000000000",
        maskedSecretHint: "••••0000",
      };
    }
    return {
      id: `cqa_demo_${params.connectorKind}`,
      connectorKind: params.connectorKind,
      mode: "device_flow",
      status: "fallback_link",
      verificationUrl: sanitizeConnectorQuickAuthUrl("https://github.com/settings/personal-access-tokens/new", "github"),
      instruction: "演示模式：点击按钮前往官方页完成授权",
      statusText: "已准备好一键授权入口",
      createdAt: now,
      expiresAt: now + DEMO_QR_TTL_MS,
    };
  }
  return requestInlineConnectorJson<ConnectorQuickAuthAttemptView>(QUICK_AUTH_START_PATH, "POST", params, opts);
}

export async function pollInlineConnectorQuickAuth(
  attemptId: string,
  opts: ConnectorClientOptions = {},
): Promise<ConnectorQuickAuthAttemptView> {
  return requestInlineConnectorJson<ConnectorQuickAuthAttemptView>(
    `${QUICK_AUTH_BASE_PATH}/${encodeURIComponent(attemptId)}`,
    "GET",
    undefined,
    opts,
  );
}

export async function cancelInlineConnectorQuickAuth(
  attemptId: string,
  opts: ConnectorClientOptions = {},
): Promise<void> {
  await requestInlineConnectorJson(
    `${QUICK_AUTH_BASE_PATH}/${encodeURIComponent(attemptId)}/cancel`,
    "POST",
    {},
    opts,
  ).catch(() => {});
}

export async function discoverInlineConnector(
  params: {
    connectorKind: AssistantConnectorKind;
    url?: string;
    presetId?: string;
    setupId?: string;
    label?: string;
    autoConnect?: boolean;
    source?: "inline_card" | "settings";
  },
  opts: ConnectorClientOptions = {},
): Promise<ConnectorDiscoverResult> {
  const server = opts.serverOverride ?? settingsStore.get().server;
  if (server && isMockServer(server)) {
    return {
      ok: true,
      connectorKind: params.connectorKind,
      discoveredUrl: params.url || "https://news.example.com/feed.xml",
      title: "演示订阅源",
      connected: Boolean(params.autoConnect),
      connectorId: params.autoConnect ? `conn_demo_${params.connectorKind}` : undefined,
      message: "演示模式：已识别并接入",
    };
  }
  const url = server ? resolveRelaySubpathUrl(server, CONNECTOR_DISCOVER_PATH) : null;
  if (!url) return { ok: false, connectorKind: params.connectorKind, message: "尚未连接到中继服务，请稍后重试" };
  const token = opts.tokenOverride ?? getActiveToken() ?? undefined;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), QR_ACTION_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(params),
    });
    const data = (await res.json().catch(() => null)) as (ConnectorDiscoverResult & { error?: { message?: string } }) | null;
    if (data && typeof data.ok === "boolean") return data;
    return { ok: false, connectorKind: params.connectorKind, message: data?.error?.message || `探测失败（HTTP ${res.status}）` };
  } catch (err) {
    return { ok: false, connectorKind: params.connectorKind, message: err instanceof Error && err.message.trim() ? err.message.trim() : "自动探测失败，请检查网址后重试" };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}

export const FRESH_CARD_AUTO_INIT_WINDOW_MS = 5 * 60_000;
export const QR_POLL_INTERVAL_MS = 1_800;
export const QR_COUNTDOWN_TICK_MS = 1_000;
export const QR_QUIET_ZONE_MODULES = 2;

export const IM_QR_COPY: Readonly<Record<SocialQrPlatform, { name: string; primaryCta: string; scanHint: string }>> = {
  feishu: { name: "飞书", primaryCta: "前往飞书一键授权", scanHint: "点击上方按钮或用手机飞书扫一扫确认，完成后自动接入" },
  wecom: { name: "企业微信", primaryCta: "前往企业微信一键授权", scanHint: "点击上方按钮或用企业微信扫一扫确认，完成后自动接入" },
  dingtalk: { name: "钉钉", primaryCta: "前往钉钉一键授权", scanHint: "点击上方按钮或用手机钉钉扫一扫确认，完成后自动接入" },
  qq: { name: "QQ", primaryCta: "前往 QQ 一键授权", scanHint: "点击上方按钮或用手机 QQ 扫一扫确认，完成后自动接入" },
  wechat: { name: "微信", primaryCta: "微信扫码一键授权", scanHint: "用手机微信扫一扫确认授权，完成后自动接入" },
};

const autoInitStartedBySetupId = new Set<string>();

export function claimInlineQrAutoInit(setupId: string): boolean {
  if (autoInitStartedBySetupId.has(setupId)) return false;
  if (autoInitStartedBySetupId.size >= MAX_TRACKED_AUTO_INIT_SETUPS) {
    const oldest = autoInitStartedBySetupId.values().next().value;
    if (oldest !== undefined) autoInitStartedBySetupId.delete(oldest);
  }
  autoInitStartedBySetupId.add(setupId);
  return true;
}

export function resetInlineQrAutoInitGuard(): void {
  autoInitStartedBySetupId.clear();
}

type QrCodeCreateFn = (
  text: string,
  opts?: { errorCorrectionLevel?: "L" | "M" | "Q" | "H" },
) => { modules: { size: number; get(row: number, col: number): number } };

let cachedQrCreate: QrCodeCreateFn | null = null;
let qrCreateLoadPromise: Promise<QrCodeCreateFn | null> | null = null;

function extractQrCreate(mod: unknown): QrCodeCreateFn | null {
  const m = mod as { create?: QrCodeCreateFn; default?: { create?: QrCodeCreateFn } } | null;
  return typeof m?.create === "function" ? m.create : typeof m?.default?.create === "function" ? m.default.create : null;
}

/** Lazily loads `qrcode` on demand so CJS-only `qrcode` never enters top-level Vite dev ESM boot graphs. */
export async function loadQrCreate(): Promise<QrCodeCreateFn | null> {
  if (cachedQrCreate) return cachedQrCreate;
  if (!qrCreateLoadPromise) {
    qrCreateLoadPromise = import("qrcode")
      .then((mod) => {
        cachedQrCreate = extractQrCreate(mod);
        return cachedQrCreate;
      })
      .catch(() => null);
  }
  return qrCreateLoadPromise;
}

export function isQrCreateLoaded(): boolean {
  return cachedQrCreate !== null;
}

export function buildQrSvgData(url: string): { size: number; path: string } | null {
  if (!cachedQrCreate) return null;
  try {
    const qr = cachedQrCreate(url, { errorCorrectionLevel: "M" });
    const size = qr.modules.size;
    let path = "";
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (qr.modules.get(r, c)) path += `M${c},${r}h1v1h-1z`;
      }
    }
    return { size, path };
  } catch {
    return null;
  }
}

export function formatQrCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1_000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export interface ParsedInlineQrAttempt {
  id: string;
  status: string;
  safeUrl?: string;
  untrustedUrlBlocked: boolean;
  expiresAt: number;
  statusText?: string;
  error?: string;
  connectorId?: string;
  label?: string;
  accountHint?: string;
}

/** Validates any `/start` or `/poll` response and strictly re-pins `qrUrl`/`verificationUrl` to official HTTPS hosts. */
export function parseInlineQrAttempt(
  raw: SocialProvisionAttemptView | FeishuUserOAuthAttemptView,
  platform: SocialQrPlatform,
  fallbackName: string,
): ParsedInlineQrAttempt {
  const rawUrl = "platform" in raw ? raw.qrUrl : raw.verificationUrl;
  const safeUrl = rawUrl ? sanitizeConnectorQrUrl(rawUrl, platform) : undefined;
  return {
    id: raw.id,
    status: raw.status,
    ...(safeUrl ? { safeUrl } : {}),
    untrustedUrlBlocked: Boolean(rawUrl && !safeUrl),
    expiresAt: raw.expiresAt,
    ...(raw.statusText ? { statusText: raw.statusText } : {}),
    ...(raw.error ? { error: raw.error } : {}),
    ...(raw.connectorId ? { connectorId: raw.connectorId } : {}),
    label: "region" in raw ? (raw.region === "lark" ? "Lark" : "飞书") : (raw.connectorLabel || fallbackName),
    ...("accountHint" in raw && raw.accountHint ? { accountHint: raw.accountHint } : {}),
  };
}
