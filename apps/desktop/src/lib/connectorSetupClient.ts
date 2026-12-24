/**
 * Desktop client transport & live event store for inline external-service setup cards
 * and deterministic `connector_ready` synchronization across devices.
 */
import {
  sanitizeConnectorSetupCard,
  type AssistantItem,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import { getActiveToken, restRequest } from "./relay";
import { isMockServer } from "./mock";
import { createStore, settingsStore } from "./store";

const SETUP_CARD_SUBMIT_TIMEOUT_MS = 25_000;
const SETUP_CARD_ENDPOINT = "/v1/assistant/connectors/setup-card";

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

export function subscribeConnectorReady(listener: (event: ConnectorReadyEvent) => void): () => void {
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

export function publishConnectorReadyEvent(event: ConnectorReadyEvent): void {
  connectorReadyStore.set((prev) => {
    const nextBySetup = { ...prev.bySetupId };
    for (const sid of event.setupIds) nextBySetup[sid] = event;
    return {
      bySetupId: nextBySetup,
      byKind: { ...prev.byKind, [event.connectorKind]: event },
      lastEvent: event,
    };
  });
  for (const fn of readyListeners) fn(event);
}

export function resetConnectorReadyClientState(): void {
  connectorReadyStore.set({ bySetupId: {}, byKind: {}, lastEvent: null });
}

export function applyConnectorReadyToCard(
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

export async function submitConnectorSetupCard(
  payload: ConnectorSetupSubmitPayload,
): Promise<ConnectorSetupSubmitResult> {
  const server = settingsStore.get().server;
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
  if (!server) {
    return {
      ok: false,
      setupId: payload.setupId,
      status: "failed",
      message: "尚未连接到中继服务，请稍后重试",
    };
  }
  const token = getActiveToken() ?? undefined;
  try {
    const res = await restRequest<ConnectorSetupSubmitResult>(server, SETUP_CARD_ENDPOINT, {
      method: "POST",
      token,
      timeoutMs: SETUP_CARD_SUBMIT_TIMEOUT_MS,
      body: JSON.stringify(payload),
    });
    if (res.ok && res.readyEvent) publishConnectorReadyEvent(res.readyEvent);
    return res;
  } catch (err) {
    const msg = err instanceof Error && err.message.trim() ? err.message.trim() : "校验连接失败，请核对后重试";
    return { ok: false, setupId: payload.setupId, status: "failed", message: msg };
  }
}
