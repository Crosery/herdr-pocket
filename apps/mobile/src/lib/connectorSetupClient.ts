/**
 * Mobile client transport & zustand store for inline external-service setup cards
 * and deterministic `connector_ready` synchronization across devices.
 */
import { create } from "zustand";
import {
  sanitizeConnectorSetupCard,
  type AssistantItem,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { useSettings } from "./store";

const SETUP_CARD_ENDPOINT = "/v1/assistant/connectors/setup-card";
const SETUP_CARD_SUBMIT_TIMEOUT_MS = 25_000;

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

export function publishMobileConnectorReadyEvent(event: ConnectorReadyEvent): void {
  useMobileConnectorReady.setState((prev) => {
    const nextBySetup = { ...prev.bySetupId };
    for (const sid of event.setupIds) nextBySetup[sid] = event;
    return {
      bySetupId: nextBySetup,
      byKind: { ...prev.byKind, [event.connectorKind]: event },
      lastEvent: event,
    };
  });
}

export function resetMobileConnectorReadyState(): void {
  useMobileConnectorReady.setState({ bySetupId: {}, byKind: {}, lastEvent: null });
}

export function applyMobileConnectorReadyToCard(
  card: ConnectorSetupCardPayload,
  event: ConnectorReadyEvent,
): ConnectorSetupCardPayload {
  const matchedById = event.setupIds.includes(card.setupId);
  const matchedByKind =
    card.connectorKind === event.connectorKind &&
    (!card.connectorId || card.connectorId === event.connectorId) &&
    card.status !== "connected" &&
    card.status !== "cancelled";
  if (!matchedById && !matchedByKind) return card;
  const statusMessage =
    event.configuredVia === "other_device"
      ? "已通过其他设备连接，正在继续之前的任务"
      : event.configuredVia === "settings"
        ? "已在设置中连接，正在继续之前的任务"
        : "已连接，正在继续之前的任务";
  return sanitizeConnectorSetupCard({
    ...card,
    connectorId: event.connectorId,
    status: "connected",
    statusMessage,
    connectedAt: event.readyAt,
    configuredVia: event.configuredVia,
    unlockedTools: event.unlockedTools,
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

export async function submitMobileConnectorSetupCard(
  payload: ConnectorSetupSubmitPayload,
): Promise<ConnectorSetupSubmitResult> {
  const server = useSettings.getState().server;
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
  if (!server) {
    return {
      ok: false,
      setupId: payload.setupId,
      status: "failed",
      message: "尚未连接到中继服务，请稍后重试",
    };
  }
  const { loadToken } = await import("./auth");
  const token = await loadToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SETUP_CARD_SUBMIT_TIMEOUT_MS);
  try {
    const res = await fetch(`${server}${SETUP_CARD_ENDPOINT}`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => null)) as ConnectorSetupSubmitResult | { error?: { message?: string } } | null;
    if (data && "ok" in data && typeof data.ok === "boolean") {
      if (data.ok && data.readyEvent) publishMobileConnectorReadyEvent(data.readyEvent);
      return data;
    }
    const errMsg =
      data && "error" in data && data.error?.message
        ? data.error.message
        : `校验失败（HTTP ${res.status}）`;
    return { ok: false, setupId: payload.setupId, status: "failed", message: errMsg };
  } catch (err) {
    const msg = err instanceof Error && err.message.trim() ? err.message.trim() : "校验连接失败，请核对后重试";
    return { ok: false, setupId: payload.setupId, status: "failed", message: msg };
  } finally {
    clearTimeout(timer);
  }
}
