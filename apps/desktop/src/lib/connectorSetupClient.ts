/**
 * Desktop client transport & live event store for inline external-service setup cards
 * and deterministic `connector_ready` synchronization across devices.
 */
import {
  resolveRelaySubpathUrl,
  sanitizeConnectorSetupCard,
  type AssistantItem,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import { getActiveToken } from "./relay";
import { isMockServer } from "./mock";
import { createStore, settingsStore } from "./store";

const SETUP_CARD_SUBMIT_TIMEOUT_MS = 25_000;
const SETUP_CARD_ENDPOINT = "/v1/assistant/connectors/setup-card";
const MAX_SEEN_READY_KEYS = 256;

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

export function resolveConnectorSetupCardUrl(server: string): string | null {
  return resolveRelaySubpathUrl(server, SETUP_CARD_ENDPOINT);
}

export async function submitConnectorSetupCard(
  payload: ConnectorSetupSubmitPayload,
  opts: { fetchImpl?: typeof fetch; serverOverride?: string; tokenOverride?: string } = {},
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
