/**
 * Mobile client transport & zustand store for inline external-service setup cards
 * and deterministic `connector_ready` synchronization across devices.
 */
import { create } from "zustand";
import {
  resolveRelaySubpathUrl,
  sanitizeConnectorQrUrl,
  sanitizeConnectorSetupCard,
  type AssistantItem,
  type ConnectorAuthScopesMode,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
  type FeishuUserOAuthAttemptView,
  type SocialProvisionAttemptView,
  type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mockFlag.ts";
import { useSettings } from "./store";

const SETUP_CARD_ENDPOINT = "/v1/assistant/connectors/setup-card";
const SOCIAL_PROVISION_START_PATH = "/v1/assistant/social/provision/start";
const SOCIAL_PROVISION_BASE_PATH = "/v1/assistant/social/provision";
const FEISHU_USER_OAUTH_START_PATH = "/v1/assistant/feishu/user-oauth/start";
const FEISHU_USER_OAUTH_BASE_PATH = "/v1/assistant/feishu/user-oauth";
const SETUP_CARD_SUBMIT_TIMEOUT_MS = 25_000;
const QR_ACTION_TIMEOUT_MS = 15_000;
const DEMO_QR_TTL_MS = 5 * 60_000;
const MAX_SEEN_READY_KEYS = 256;
const MAX_TRACKED_AUTO_INIT_SETUPS = 128;

export class MobileConnectorHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "MobileConnectorHttpError";
    this.status = status;
  }
}

export function isMobileConnectorHttpNotFound(err: unknown): boolean {
  return err instanceof MobileConnectorHttpError && err.status === 404;
}

export interface MobileConnectorClientOptions {
  fetchImpl?: typeof fetch;
  serverOverride?: string;
  tokenOverride?: string;
  signal?: AbortSignal;
}

export interface MobileConnectorReadyState {
  bySetupId: Record<string, ConnectorReadyEvent>;
  byKind: Record<string, ConnectorReadyEvent>;
  lastEvent: ConnectorReadyEvent | null;
}

export const useMobileConnectorReady = create<MobileConnectorReadyState>(() => ({
  bySetupId: {},
  byKind: {},
  lastEvent: null,
}));

const seenReadyKeys = new Set<string>();

function readyEventKey(event: ConnectorReadyEvent): string {
  return `${event.connectorId}@${event.readyAt}`;
}

/**
 * Publishes a `connector_ready` event deduplicated by `(connectorId, readyAt)`.
 * Returns `true` when newly published and `false` when already processed.
 */
export function publishMobileConnectorReadyEvent(event: ConnectorReadyEvent): boolean {
  const key = readyEventKey(event);
  if (seenReadyKeys.has(key)) return false;
  const curState = useMobileConnectorReady.getState();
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

  useMobileConnectorReady.setState((prev) => {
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
  return true;
}

export function pruneMobileConnectorReadyByActiveKinds(activeKinds: ReadonlySet<string>): void {
  useMobileConnectorReady.setState((prev) => {
    let changed = false;
    const nextByKind: Record<string, ConnectorReadyEvent> = {};
    for (const [kind, ev] of Object.entries(prev.byKind)) {
      if (activeKinds.has(kind)) nextByKind[kind] = ev;
      else changed = true;
    }
    return changed ? { ...prev, byKind: nextByKind } : prev;
  });
}

export function resetMobileConnectorReadyState(): void {
  seenReadyKeys.clear();
  mobileAutoInitStarted.clear();
  useMobileConnectorReady.setState({ bySetupId: {}, byKind: {}, lastEvent: null });
}

export function matchesMobileExternalKindReadyEvent(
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

export function applyMobileConnectorReadyToCard(
  card: ConnectorSetupCardPayload,
  event: ConnectorReadyEvent,
): ConnectorSetupCardPayload {
  const matchedById = event.setupIds.includes(card.setupId);
  const matchedByKind = matchesMobileExternalKindReadyEvent(card, event);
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

export function applyMobileConnectorReadyToItems(
  items: readonly AssistantItem[],
  event: ConnectorReadyEvent,
): AssistantItem[] {
  let changed = false;
  const next = items.map((item) => {
    if (!item.connectorSetupCard) return item;
    const updatedCard = applyMobileConnectorReadyToCard(item.connectorSetupCard, event);
    if (updatedCard === item.connectorSetupCard) return item;
    changed = true;
    return { ...item, connectorSetupCard: updatedCard };
  });
  return changed ? next : [...items];
}

export function resolveMobileConnectorSetupCardUrl(server: string): string | null {
  return resolveRelaySubpathUrl(server, SETUP_CARD_ENDPOINT);
}

export async function submitMobileConnectorSetupCard(
  payload: ConnectorSetupSubmitPayload,
  opts: MobileConnectorClientOptions = {},
): Promise<ConnectorSetupSubmitResult> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  if (server && isMockServer(server)) {
    const now = Date.now();
    const kind = payload.connectorKind ?? "github";
    const readyEvent: ConnectorReadyEvent = {
      connectorId: payload.connectorId ?? `conn_demo_${kind}`,
      connectorKind: kind,
      setupIds: [payload.setupId],
      unlockedTools: [],
      configuredVia: "inline_card",
      readyAt: now,
      label: payload.label ?? kind,
    };
    publishMobileConnectorReadyEvent(readyEvent);
    return {
      ok: true,
      setupId: payload.setupId,
      status: "connected",
      message: "已连接，正在继续之前的任务",
      readyEvent,
      resumed: true,
    };
  }
  const url = server ? resolveMobileConnectorSetupCardUrl(server) : null;
  if (!url) {
    return {
      ok: false,
      setupId: payload.setupId,
      status: "failed",
      message: "尚未连接到中继服务，请稍后重试",
    };
  }
  const token =
    opts.tokenOverride !== undefined
      ? opts.tokenOverride
      : await import("./auth").then((m) => m.loadToken());
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SETUP_CARD_SUBMIT_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => null)) as
      | ConnectorSetupSubmitResult
      | { error?: { message?: string }; message?: string }
      | null;
    if (data && "ok" in data && typeof data.ok === "boolean") {
      if (data.ok && data.readyEvent) publishMobileConnectorReadyEvent(data.readyEvent);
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

async function requestMobileInlineConnectorJson<T>(
  path: string,
  method: "GET" | "POST",
  body: unknown,
  opts: MobileConnectorClientOptions = {},
): Promise<T> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  const url = server ? resolveRelaySubpathUrl(server, path) : null;
  if (!url) throw new Error("尚未连接到中继服务，请稍后重试");
  const token =
    opts.tokenOverride !== undefined
      ? opts.tokenOverride
      : await import("./auth").then((m) => m.loadToken());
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
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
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
      throw new MobileConnectorHttpError(res.status, msg);
    }
    return data;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}

export async function startMobileInlineSocialQrProvision(
  platform: SocialQrPlatform,
  opts: MobileConnectorClientOptions = {},
): Promise<SocialProvisionAttemptView> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  if (server && isMockServer(server)) {
    const now = Date.now();
    return {
      id: `sp_demo_${platform}`,
      platform,
      status: "pending",
      qrUrl: `https://open.feishu.cn/page/demo?platform=${platform}`,
      instruction: "演示模式：点击上方按钮或扫码即可体验接入",
      statusText: "等待确认…",
      createdAt: now,
      expiresAt: now + DEMO_QR_TTL_MS,
    };
  }
  return requestMobileInlineConnectorJson<SocialProvisionAttemptView>(
    SOCIAL_PROVISION_START_PATH,
    "POST",
    { platform, source: "inline_card" },
    opts,
  );
}

export async function pollMobileInlineSocialQrProvision(
  attemptId: string,
  opts: MobileConnectorClientOptions = {},
): Promise<SocialProvisionAttemptView> {
  return requestMobileInlineConnectorJson<SocialProvisionAttemptView>(
    `${SOCIAL_PROVISION_BASE_PATH}/${encodeURIComponent(attemptId)}`,
    "GET",
    undefined,
    opts,
  );
}

export async function cancelMobileInlineSocialQrProvision(
  attemptId: string,
  opts: MobileConnectorClientOptions = {},
): Promise<void> {
  await requestMobileInlineConnectorJson(
    `${SOCIAL_PROVISION_BASE_PATH}/${encodeURIComponent(attemptId)}/cancel`,
    "POST",
    {},
    opts,
  ).catch(() => {});
}

export async function startMobileInlineFeishuUserOAuth(
  params: { connectorId?: string; region?: "feishu" | "lark"; permissionMode: ConnectorAuthScopesMode },
  opts: MobileConnectorClientOptions = {},
): Promise<FeishuUserOAuthAttemptView> {
  return requestMobileInlineConnectorJson<FeishuUserOAuthAttemptView>(FEISHU_USER_OAUTH_START_PATH, "POST", params, opts);
}

export async function pollMobileInlineFeishuUserOAuth(
  attemptId: string,
  opts: MobileConnectorClientOptions = {},
): Promise<FeishuUserOAuthAttemptView> {
  return requestMobileInlineConnectorJson<FeishuUserOAuthAttemptView>(
    `${FEISHU_USER_OAUTH_BASE_PATH}/${encodeURIComponent(attemptId)}`,
    "GET",
    undefined,
    opts,
  );
}

export async function cancelMobileInlineFeishuUserOAuth(
  attemptId: string,
  opts: MobileConnectorClientOptions = {},
): Promise<void> {
  await requestMobileInlineConnectorJson(
    `${FEISHU_USER_OAUTH_BASE_PATH}/${encodeURIComponent(attemptId)}/cancel`,
    "POST",
    {},
    opts,
  ).catch(() => {});
}

export const MOBILE_FRESH_CARD_AUTO_INIT_WINDOW_MS = 5 * 60_000;
export const MOBILE_QR_POLL_INTERVAL_MS = 2_000;
export const MOBILE_QR_COUNTDOWN_TICK_MS = 1_000;

export const MOBILE_IM_QR_COPY: Readonly<Record<SocialQrPlatform, { name: string; primaryCta: string; scanHint: string }>> = {
  feishu: { name: "飞书", primaryCta: "前往飞书一键授权", scanHint: "点击按钮进飞书确认，或用另一台设备扫码" },
  wecom: { name: "企业微信", primaryCta: "前往企业微信一键授权", scanHint: "点击按钮进企业微信确认，或扫码完成接入" },
  dingtalk: { name: "钉钉", primaryCta: "前往钉钉一键授权", scanHint: "点击按钮进钉钉确认，或扫码完成接入" },
  qq: { name: "QQ", primaryCta: "前往 QQ 一键授权", scanHint: "点击按钮进 QQ 确认，或扫码完成接入" },
  wechat: { name: "微信", primaryCta: "微信扫码一键授权", scanHint: "用手机微信扫一扫确认，完成后自动接入" },
};

const mobileAutoInitStarted = new Set<string>();

export function claimMobileInlineQrAutoInit(setupId: string): boolean {
  if (mobileAutoInitStarted.has(setupId)) return false;
  if (mobileAutoInitStarted.size >= MAX_TRACKED_AUTO_INIT_SETUPS) {
    const oldest = mobileAutoInitStarted.values().next().value;
    if (oldest !== undefined) mobileAutoInitStarted.delete(oldest);
  }
  mobileAutoInitStarted.add(setupId);
  return true;
}

export function resetMobileInlineQrAutoInitGuard(): void {
  mobileAutoInitStarted.clear();
}

export function formatMobileQrCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1_000));
  return `${String(Math.floor(totalSec / 60)).padStart(2, "0")}:${String(totalSec % 60).padStart(2, "0")}`;
}

export interface ParsedMobileInlineQrAttempt {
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

/** Validates any Mobile `/start` or `/poll` response and strictly re-pins `qrUrl`/`verificationUrl` to official HTTPS hosts. */
export function parseMobileInlineQrAttempt(
  raw: SocialProvisionAttemptView | FeishuUserOAuthAttemptView,
  platform: SocialQrPlatform,
  fallbackName: string,
): ParsedMobileInlineQrAttempt {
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
