/**
 * Mobile transport client for Zero-Friction Connector Quick-Auth & Auto-Discovery.
 * Dedicated module (zero edits to `apps/mobile/src/lib/assistant.ts`).
 */
import {
  resolveRelaySubpathUrl,
  sanitizeConnectorQuickAuthUrl,
  type AssistantConnectorKind,
  type ConnectorDiscoverResult,
  type ConnectorQuickAuthAttemptView,
} from "@herdr-pocket/protocol";
import { MobileConnectorHttpError, type MobileConnectorClientOptions } from "./connectorSetupClient";
import { isMockServer } from "./mock";
import { useSettings } from "./store";

const QUICK_AUTH_START_PATH = "/v1/assistant/connectors/quick-auth/start";
const QUICK_AUTH_BASE_PATH = "/v1/assistant/connectors/quick-auth";
const CONNECTOR_DISCOVER_PATH = "/v1/assistant/connectors/discover";
const QUICK_AUTH_REQUEST_TIMEOUT_MS = 15_000;
const DEMO_QUICK_AUTH_TTL_MS = 5 * 60_000;
export const MOBILE_QUICK_AUTH_POLL_INTERVAL_MS = 2_000;

async function requestMobileQuickAuthJson<T>(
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
  const timer = setTimeout(() => controller.abort(), QUICK_AUTH_REQUEST_TIMEOUT_MS);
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

export async function startMobileConnectorQuickAuth(
  params: {
    connectorKind: AssistantConnectorKind;
    setupId?: string;
    presetId?: string;
    label?: string;
    source?: "inline_card" | "settings";
  },
  opts: MobileConnectorClientOptions = {},
): Promise<ConnectorQuickAuthAttemptView> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  if (server && isMockServer(server)) {
    const now = Date.now();
    if (params.connectorKind === "webhook") {
      return {
        id: "cqa_mob_demo_webhook",
        connectorKind: "webhook",
        mode: "managed_webhook",
        status: "connected",
        instruction: "演示模式：已生成托管 Webhook 地址",
        statusText: "托管 Webhook 已就绪",
        createdAt: now,
        expiresAt: now + DEMO_QUICK_AUTH_TTL_MS,
        connectorId: "conn_mob_demo_webhook",
        connectorLabel: "托管 Webhook",
        hookId: "wh_mob_demo",
        webhookUrl: "https://pocket.example.com/v1/assistant/webhooks/wh_mob_demo",
        signingSecret: "whsec_demo_0000000000000000",
        maskedSecretHint: "••••0000",
      };
    }
    return {
      id: `cqa_mob_demo_${params.connectorKind}`,
      connectorKind: params.connectorKind,
      mode: "device_flow",
      status: "fallback_link",
      verificationUrl: sanitizeConnectorQuickAuthUrl("https://github.com/settings/personal-access-tokens/new", "github"),
      instruction: "演示模式：点击按钮前往官方页完成授权",
      statusText: "已准备好一键授权入口",
      createdAt: now,
      expiresAt: now + DEMO_QUICK_AUTH_TTL_MS,
    };
  }
  return requestMobileQuickAuthJson<ConnectorQuickAuthAttemptView>(QUICK_AUTH_START_PATH, "POST", params, opts);
}

export async function pollMobileConnectorQuickAuth(
  attemptId: string,
  opts: MobileConnectorClientOptions = {},
): Promise<ConnectorQuickAuthAttemptView> {
  return requestMobileQuickAuthJson<ConnectorQuickAuthAttemptView>(
    `${QUICK_AUTH_BASE_PATH}/${encodeURIComponent(attemptId)}`,
    "GET",
    undefined,
    opts,
  );
}

export async function cancelMobileConnectorQuickAuth(
  attemptId: string,
  opts: MobileConnectorClientOptions = {},
): Promise<void> {
  await requestMobileQuickAuthJson(
    `${QUICK_AUTH_BASE_PATH}/${encodeURIComponent(attemptId)}/cancel`,
    "POST",
    {},
    opts,
  ).catch(() => {});
}

export async function discoverMobileConnector(
  params: {
    connectorKind: AssistantConnectorKind;
    url?: string;
    presetId?: string;
    setupId?: string;
    label?: string;
    autoConnect?: boolean;
    source?: "inline_card" | "settings";
  },
  opts: MobileConnectorClientOptions = {},
): Promise<ConnectorDiscoverResult> {
  const server = opts.serverOverride ?? useSettings.getState().server;
  if (server && isMockServer(server)) {
    return {
      ok: true,
      connectorKind: params.connectorKind,
      discoveredUrl: params.url || "https://news.example.com/feed.xml",
      title: "演示订阅源",
      connected: Boolean(params.autoConnect),
      connectorId: params.autoConnect ? `conn_mob_demo_${params.connectorKind}` : undefined,
      message: "演示模式：已识别并接入",
    };
  }
  const url = server ? resolveRelaySubpathUrl(server, CONNECTOR_DISCOVER_PATH) : null;
  if (!url) return { ok: false, connectorKind: params.connectorKind, message: "尚未连接到中继服务，请稍后重试" };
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
  const timer = setTimeout(() => controller.abort(), QUICK_AUTH_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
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
