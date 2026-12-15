/**
 * The assistant thread as the phone sees it: loaded over REST, kept fresh by
 * `assistant_*` frames on the main socket (see relay.ts). In demo mode a small
 * local stand-in answers instead.
 *
 * Mirrors Desktop's optimistic send & deterministic generation fencing:
 * - Instant optimistic user bubble + immediate thinking state (`busy: true`).
 * - Monotonic `liveMutationSeq`, `threadResetEpoch`, and `assistantLoadSeq` fences
 *   ensure a stale GET /v1/assistant never overwrites newer WS/POST turns or clears
 *   an active thinking state.
 * - Zero magic time-window throttles (`lastSentRef` 500ms hack removed); reconciliation
 *   uses deterministic `baselineUserIds` identity fencing.
 */
import { create } from "zustand";
import type {
  AssistantConfirm,
  AssistantItem,
  AssistantPluginId,
  AssistantSettings,
  AssistantState,
  AssistantWebhookTool,
  Reminder,
  ServerFrame,
} from "@herdr-pocket/protocol";
import { nextAssistantDraftAfterSend } from "./almaMobile";
import { useSettings } from "./store";
import { loadToken } from "./auth";
import { isMockServer, mockAssistant } from "./mock";
import { onAssistantConfigFrame, onAssistantMemoriesFrame } from "./assistantConfig";

export const DEFAULT_ASSISTANT_PLUGINS: Record<AssistantPluginId, boolean> = {
  herdr: true,
  uniflo: true,
  browser: false,
  workspace: false,
  webfetch: false,
  webhooks: false,
};

export function resolveAssistantPlugins(
  raw?: Partial<Record<AssistantPluginId, boolean>>,
): Record<AssistantPluginId, boolean> {
  return {
    herdr: raw?.herdr !== false,
    uniflo: raw?.uniflo !== false,
    browser: raw?.browser === true,
    workspace: raw?.workspace === true,
    webfetch: raw?.webfetch === true,
    webhooks: raw?.webhooks === true,
  };
}

interface AssistantStore {
  items: AssistantItem[];
  busy: boolean;
  busyLabel: string | null;
  ready: boolean;
  voice: boolean;
  model: string | null;
  reminders: Reminder[];
  /** "always": the assistant asks before acting in typed chats. Unknown (older relay): null. Calls never wait. */
  confirm: AssistantConfirm | null;
  plugins: Record<AssistantPluginId, boolean>;
  webhooks: AssistantWebhookTool[];
  loaded: boolean;
  error: string | null;
  /** Things the assistant brought up on its own while its screen was not in view. */
  unread: number;
}

export const useAssistant = create<AssistantStore>()(() => ({
  items: [],
  busy: false,
  busyLabel: null,
  ready: false,
  voice: false,
  model: null,
  reminders: [],
  confirm: null,
  plugins: { ...DEFAULT_ASSISTANT_PLUGINS },
  webhooks: [],
  loaded: false,
  error: null,
  unread: 0,
}));

/**
 * Isolated composer draft store so typing in the Assistant input NEVER re-renders
 * `AssistantScreen` or its `FlatList` message rows while still preserving unsent
 * drafts across segment switches (`对话` / `今日` / `日历`).
 */
interface AssistantDraftStore {
  draft: string;
  setDraft: (text: string) => void;
  clearDraft: () => void;
  applySendResult: (sentText: string, sent: boolean) => void;
}

export const useAssistantDraft = create<AssistantDraftStore>()((set) => ({
  draft: "",
  setDraft: (text) => set({ draft: text }),
  clearDraft: () => set({ draft: "" }),
  applySendResult: (sentText, sent) =>
    set((s) => {
      const next = nextAssistantDraftAfterSend(s.draft, sentText, sent);
      return next === s.draft ? s : { draft: next };
    }),
}));

const OPTIMISTIC_ITEM_PREFIX = "__opt_u_";
const DEFAULT_OPTIMISTIC_BUSY_LABEL = "正在思考";
const CANONICAL_HISTORY_LIMIT = 200;
const ASSISTANT_API_TIMEOUT_MS = 15_000;

interface PendingOptimisticSend {
  optId: string;
  server: string;
  epoch: number;
  text: string;
  /** Canonical server user-item IDs already present before this send was dispatched. */
  baselineUserIds: ReadonlySet<string>;
  /** True once a canonical server item (WS or GET) confirms delivery of this send. */
  reconciled: boolean;
}

/**
 * Deterministic busy continuity latch held after a user send on a ready assistant until
 * either the server takes over (`assistant_busy(true)`), finishes (`assistant_busy(false)`),
 * delivers a new assistant reply/error, reports `!ready`, or the send fails / thread resets.
 * Eliminates the `busy: true -> false -> true` flicker when canonical user items reconcile
 * before `assistant_busy(true)` arrives (zero magic time windows).
 */
interface OptimisticBusyLatch {
  ownerOptId: string;
  server: string;
  epoch: number;
  startedSeq: number;
  baselineAssistantIds: ReadonlySet<string>;
}

let watching = false;
let optimisticSendSeq = 0;
let threadResetEpoch = 0;
let liveMutationSeq = 0;
let assistantLoadSeq = 0;
let serverBusy = false;
let serverBusyLabel: string | null = null;
let serverBusyMutationSeq = 0;
let optimisticBusyLatch: OptimisticBusyLatch | null = null;
const itemMutationSeqById = new Map<string, number>();
const pendingOptimisticSends = new Map<string, PendingOptimisticSend>();
let inFlightLoadController: AbortController | null = null;
let lastObservedServer: string | null = useSettings.getState().server;

export function isOptimisticAssistantItem(item: AssistantItem): boolean {
  return item.role === "user" && item.id.startsWith(OPTIMISTIC_ITEM_PREFIX);
}

/** Time order, stable: an answer streamed around a tool's card ends up after the card. */
function byTime(items: readonly AssistantItem[]): AssistantItem[] {
  return items.slice().sort((a, b) => a.ts - b.ts);
}

/**
 * Caps ONLY canonical server items to `CANONICAL_HISTORY_LIMIT` while keeping in-flight
 * optimistic entries outside the confirmed quota so a failed optimistic send never evicts
 * an existing canonical message from local history.
 */
function capAssistantItems(items: readonly AssistantItem[]): AssistantItem[] {
  const canonical: AssistantItem[] = [];
  const optimistic: AssistantItem[] = [];
  for (const item of items) {
    if (isOptimisticAssistantItem(item)) optimistic.push(item);
    else canonical.push(item);
  }
  const keptCanonical = byTime(canonical).slice(-CANONICAL_HISTORY_LIMIT);
  if (optimistic.length === 0) return keptCanonical;
  return byTime([...keptCanonical, ...optimistic]);
}

function hasActiveUnreconciledSend(server: string | null, epoch: number): boolean {
  for (const entry of pendingOptimisticSends.values()) {
    if (!entry.reconciled && entry.server === server && entry.epoch === epoch) {
      return true;
    }
  }
  return false;
}

function hasActiveOptimisticBusyLatch(server: string | null, epoch: number, ready: boolean): boolean {
  return (
    ready &&
    optimisticBusyLatch !== null &&
    optimisticBusyLatch.server === server &&
    optimisticBusyLatch.epoch === epoch
  );
}

function computeEffectiveBusyState(
  server: string | null,
  epoch: number,
  ready = useAssistant.getState().ready,
): { busy: boolean; busyLabel: string | null } {
  const optimisticPending = hasActiveUnreconciledSend(server, epoch) || hasActiveOptimisticBusyLatch(server, epoch, ready);
  const busy = serverBusy || optimisticPending;
  const busyLabel = serverBusy
    ? (serverBusyLabel ?? DEFAULT_OPTIMISTIC_BUSY_LABEL)
    : optimisticPending
      ? DEFAULT_OPTIMISTIC_BUSY_LABEL
      : null;
  return { busy, busyLabel };
}

function findMatchingPendingSend(
  canonical: AssistantItem,
  server: string | null,
  epoch: number,
): PendingOptimisticSend | null {
  if (canonical.role !== "user" || isOptimisticAssistantItem(canonical)) return null;
  const targetText = canonical.text.trim();
  for (const entry of pendingOptimisticSends.values()) {
    if (
      !entry.reconciled &&
      entry.server === server &&
      entry.epoch === epoch &&
      !entry.baselineUserIds.has(canonical.id) &&
      entry.text.trim() === targetText
    ) {
      return entry;
    }
  }
  return null;
}

function cancelInFlightLoad(): void {
  if (inFlightLoadController) {
    inFlightLoadController.abort();
    inFlightLoadController = null;
  }
}

export function resetAssistantThreadFences(mode: "server-switch" | "reset-clear" | "remote-reset"): void {
  threadResetEpoch += 1;
  pendingOptimisticSends.clear();
  itemMutationSeqById.clear();
  serverBusy = false;
  serverBusyLabel = null;
  optimisticBusyLatch = null;
  serverBusyMutationSeq = ++liveMutationSeq;
  cancelInFlightLoad();
  if (mode === "server-switch") {
    useAssistant.setState({
      items: [],
      busy: false,
      busyLabel: null,
      reminders: [],
      loaded: false,
      error: null,
      unread: 0,
    });
  } else if (mode === "reset-clear") {
    useAssistant.setState({
      items: [],
      busy: false,
      busyLabel: null,
    });
  } else {
    useAssistant.setState((prev) => ({
      items: prev.items.filter((x) => !isOptimisticAssistantItem(x)),
      busy: false,
      busyLabel: null,
    }));
  }
}

useSettings.subscribe(() => {
  const nextServer = useSettings.getState().server;
  if (nextServer !== lastObservedServer) {
    lastObservedServer = nextServer;
    resetAssistantThreadFences("server-switch");
  }
});

/** The assistant screen is in view (or not): what arrives while it is counts as read. */
export function setAssistantWatching(on: boolean): void {
  watching = on;
  if (on && useAssistant.getState().unread) useAssistant.setState({ unread: 0 });
}

mockAssistant.bind({
  upsert: (item) => upsertItem(item),
  busy: (busy, label) => {
    const activeServer = useSettings.getState().server;
    serverBusy = busy;
    serverBusyLabel = busy ? (label ?? null) : null;
    serverBusyMutationSeq = ++liveMutationSeq;
    if (busy || !hasActiveUnreconciledSend(activeServer, threadResetEpoch)) {
      optimisticBusyLatch = null;
    }
    const effective = computeEffectiveBusyState(activeServer, threadResetEpoch);
    useAssistant.setState(effective);
  },
  reset: (s) => applyAssistantState(s),
});

export interface ApplyAssistantStateMeta {
  startedMutationSeq?: number;
  epoch?: number;
  server?: string | null;
}

export function applyAssistantState(s: AssistantState, meta?: ApplyAssistantStateMeta): void {
  const activeServer = useSettings.getState().server;
  const epochAtApply = threadResetEpoch;
  if (meta?.epoch !== undefined && meta.epoch !== epochAtApply) return;
  if (meta?.server !== undefined && meta.server !== activeServer) return;

  const startedSeq = meta?.startedMutationSeq;
  const isStaleBusySnapshot =
    startedSeq !== undefined &&
    (serverBusyMutationSeq > startedSeq ||
      (optimisticBusyLatch !== null &&
        optimisticBusyLatch.server === activeServer &&
        optimisticBusyLatch.epoch === epochAtApply &&
        optimisticBusyLatch.startedSeq > startedSeq));
  if (!isStaleBusySnapshot) {
    serverBusy = s.busy;
    serverBusyLabel = s.busy ? (serverBusyLabel ?? DEFAULT_OPTIMISTIC_BUSY_LABEL) : null;
    const hasPostSendAssistantReply =
      optimisticBusyLatch !== null &&
      s.items.some(
        (it) =>
          it.role === "assistant" &&
          !isOptimisticAssistantItem(it) &&
          !optimisticBusyLatch!.baselineAssistantIds.has(it.id),
      );
    if (
      s.busy ||
      !s.ready ||
      hasPostSendAssistantReply ||
      (meta === undefined && !hasActiveUnreconciledSend(activeServer, epochAtApply))
    ) {
      optimisticBusyLatch = null;
    }
  }

  useAssistant.setState((prev) => {
    const serverItems = byTime(s.items);
    const serverIds = new Set(serverItems.map((it) => it.id));

    for (const srv of serverItems) {
      const matched = findMatchingPendingSend(srv, activeServer, epochAtApply);
      if (matched) matched.reconciled = true;
    }

    const mergedById = new Map<string, AssistantItem>();
    for (const srv of serverItems) mergedById.set(srv.id, srv);

    // Preserve newer live WS/POST items mutated strictly after this GET started.
    if (startedSeq !== undefined) {
      for (const prevItem of prev.items) {
        if (isOptimisticAssistantItem(prevItem)) continue;
        const seq = itemMutationSeqById.get(prevItem.id) ?? 0;
        if (seq > startedSeq) {
          const fromServer = mergedById.get(prevItem.id);
          if (!fromServer || !serverIds.has(prevItem.id) || prevItem.ts >= fromServer.ts) {
            mergedById.set(prevItem.id, prevItem);
          }
        }
      }
    }

    // Preserve only still-unreconciled optimistic user bubbles for the current server & epoch.
    for (const prevItem of prev.items) {
      if (!isOptimisticAssistantItem(prevItem)) continue;
      const entry = pendingOptimisticSends.get(prevItem.id);
      if (!entry || entry.reconciled || entry.epoch !== epochAtApply || entry.server !== activeServer) continue;
      mergedById.set(prevItem.id, prevItem);
    }

    const merged = capAssistantItems([...mergedById.values()]);
    const { busy, busyLabel } = computeEffectiveBusyState(activeServer, epochAtApply, s.ready);
    return {
      items: merged,
      busy,
      busyLabel,
      ready: s.ready,
      voice: s.voice,
      model: s.model ?? null,
      reminders: s.reminders,
      confirm: s.settings?.confirm ?? null,
      plugins: resolveAssistantPlugins(s.settings?.plugins),
      webhooks: s.settings?.webhooks ?? [],
      loaded: true,
      error: null,
    };
  });
}

export function upsertItem(item: AssistantItem): void {
  const activeServer = useSettings.getState().server;
  const epochNow = threadResetEpoch;
  if (!isOptimisticAssistantItem(item)) {
    itemMutationSeqById.set(item.id, ++liveMutationSeq);
  }
  useAssistant.setState((s) => {
    const clearsLatchForAssistantItem =
      item.role === "assistant" &&
      !isOptimisticAssistantItem(item) &&
      optimisticBusyLatch !== null &&
      optimisticBusyLatch.server === activeServer &&
      optimisticBusyLatch.epoch === epochNow &&
      !optimisticBusyLatch.baselineAssistantIds.has(item.id);
    if (clearsLatchForAssistantItem) {
      optimisticBusyLatch = null;
    }

    const i = s.items.findIndex((x) => x.id === item.id);
    if (i >= 0) {
      const items = s.items.slice();
      const moved = items[i]!.ts !== item.ts;
      items[i] = item;
      const busyPatch =
        item.role === "assistant" && item.error
          ? (() => {
              serverBusy = false;
              serverBusyLabel = null;
              serverBusyMutationSeq = liveMutationSeq;
              return computeEffectiveBusyState(activeServer, epochNow, s.ready);
            })()
          : clearsLatchForAssistantItem
            ? computeEffectiveBusyState(activeServer, epochNow, s.ready)
            : {};
      // Each draft of a streamed answer is newer: it moves past the cards put up while it was being written.
      return { items: moved ? capAssistantItems(items) : items, ...busyPatch };
    }
    const matched = findMatchingPendingSend(item, activeServer, epochNow);
    if (matched) {
      matched.reconciled = true;
      const optIdx = s.items.findIndex((x) => x.id === matched.optId);
      const next = optIdx >= 0 ? s.items.slice() : [...s.items, item];
      if (optIdx >= 0) next[optIdx] = item;
      if (!s.ready && optimisticBusyLatch?.ownerOptId === matched.optId) {
        optimisticBusyLatch = null;
      }
      return {
        items: capAssistantItems(next),
        ...computeEffectiveBusyState(activeServer, epochNow, s.ready),
      };
    }
    // Keep time order: voice lines and notices can arrive slightly out of order.
    const items = capAssistantItems([...s.items, item]);
    if (item.role === "assistant" && item.error) {
      serverBusy = false;
      serverBusyLabel = null;
      serverBusyMutationSeq = liveMutationSeq;
      return {
        items,
        ...computeEffectiveBusyState(activeServer, epochNow, s.ready),
      };
    }
    return {
      items,
      ...(clearsLatchForAssistantItem ? computeEffectiveBusyState(activeServer, epochNow, s.ready) : {}),
      unread: item.role === "notice" && !watching ? s.unread + 1 : s.unread,
    };
  });
}

/** Main-socket frames for the assistant; true when handled. */
export function onAssistantFrame(f: ServerFrame): boolean {
  switch (f.type) {
    case "assistant_item":
      upsertItem(f.item);
      return true;
    case "assistant_busy": {
      const activeServer = useSettings.getState().server;
      serverBusy = f.busy;
      serverBusyLabel = f.busy ? (f.label ?? null) : null;
      serverBusyMutationSeq = ++liveMutationSeq;
      if (f.busy || !hasActiveUnreconciledSend(activeServer, threadResetEpoch)) {
        optimisticBusyLatch = null;
      }
      const effective = computeEffectiveBusyState(activeServer, threadResetEpoch);
      useAssistant.setState(effective);
      return true;
    }
    case "assistant_workspace":
      void import("./assistantWorkspace").then((m) => m.invalidateAssistantWorkspace(f.version)).catch(() => {});
      return true;
    case "assistant_reset":
      resetAssistantThreadFences("remote-reset");
      void loadAssistant();
      return true;
    case "assistant_config":
      onAssistantConfigFrame(f);
      return true;
    case "assistant_memories":
      onAssistantMemoriesFrame(f);
      return true;
    default:
      return false;
  }
}

async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const { server, deviceId } = useSettings.getState();
  if (!server) throw new Error("还没连上服务器");
  const token = await loadToken();
  if (server !== useSettings.getState().server || deviceId !== useSettings.getState().deviceId) throw new Error("连接已切换");
  const abort = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => abort.abort();
  if (init.signal) {
    if (init.signal.aborted) abort.abort();
    else init.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, ASSISTANT_API_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${server}${path}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      signal: abort.signal,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  } catch (err) {
    if (abort.signal.aborted && !timedOut) throw err;
    throw new Error("连不上服务器，检查一下网络");
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onExternalAbort);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!res.ok) throw new Error(body.error?.message ?? (res.status === 404 ? "服务器还没有助理功能，需要先更新服务器" : `出错了（${res.status}）`));
  return body;
}

export async function loadAssistant(): Promise<void> {
  const server = useSettings.getState().server;
  if (!server) return;
  if (isMockServer(server)) {
    applyAssistantState(mockAssistant.state());
    return;
  }
  cancelInFlightLoad();
  const seq = ++assistantLoadSeq;
  const startedMutationSeq = liveMutationSeq;
  const startedEpoch = threadResetEpoch;
  const controller = new AbortController();
  inFlightLoadController = controller;
  try {
    const state = await api<AssistantState>("/v1/assistant", { signal: controller.signal });
    if (
      controller.signal.aborted ||
      seq !== assistantLoadSeq ||
      threadResetEpoch !== startedEpoch ||
      useSettings.getState().server !== server
    ) {
      return;
    }
    applyAssistantState(state, { startedMutationSeq, epoch: startedEpoch, server });
  } catch (e) {
    if (
      controller.signal.aborted ||
      seq !== assistantLoadSeq ||
      threadResetEpoch !== startedEpoch ||
      useSettings.getState().server !== server
    ) {
      return;
    }
    useAssistant.setState({ loaded: true, error: (e as Error).message });
  } finally {
    if (inFlightLoadController === controller) {
      inFlightLoadController = null;
    }
  }
}

export async function sendToAssistant(text: string): Promise<void> {
  const server = useSettings.getState().server;
  if (!server) throw new Error("还没连上服务器");
  if (isMockServer(server)) {
    mockAssistant.say(text);
    return;
  }
  const cleanText = text.slice(0, 4000);
  const sendEpoch = threadResetEpoch;
  const optId = `${OPTIMISTIC_ITEM_PREFIX}${Date.now().toString(36)}_${++optimisticSendSeq}`;
  const stateSnapshot = useAssistant.getState();
  const baselineUserIds = new Set(
    stateSnapshot.items
      .filter((x) => x.role === "user" && !isOptimisticAssistantItem(x))
      .map((x) => x.id),
  );
  const baselineAssistantIds = new Set(
    stateSnapshot.items
      .filter((x) => x.role === "assistant" && !isOptimisticAssistantItem(x))
      .map((x) => x.id),
  );
  const sendRecord: PendingOptimisticSend = {
    optId,
    server,
    epoch: sendEpoch,
    text: cleanText,
    baselineUserIds,
    reconciled: false,
  };
  const optimisticItem: AssistantItem = {
    id: optId,
    ts: Date.now(),
    role: "user",
    text: cleanText,
    via: "text",
  };
  pendingOptimisticSends.set(optId, sendRecord);
  liveMutationSeq += 1;
  const prevLatch = optimisticBusyLatch;
  if (stateSnapshot.ready) {
    optimisticBusyLatch = {
      ownerOptId: optId,
      server,
      epoch: sendEpoch,
      startedSeq: liveMutationSeq,
      baselineAssistantIds,
    };
  }
  useAssistant.setState((prev) => {
    const { busy, busyLabel } = computeEffectiveBusyState(server, sendEpoch, prev.ready);
    return {
      items: capAssistantItems([...prev.items, optimisticItem]),
      busy,
      busyLabel,
    };
  });
  try {
    const r = await api<{ item: AssistantItem }>("/v1/assistant/messages", { body: { text } });
    pendingOptimisticSends.delete(optId);
    if (threadResetEpoch !== sendEpoch || useSettings.getState().server !== server) {
      return;
    }
    itemMutationSeqById.set(r.item.id, ++liveMutationSeq);
    useAssistant.setState((prev) => {
      const hasCanonical = prev.items.some((x) => x.id === r.item.id);
      const filtered = prev.items.filter((x) => x.id !== optId);
      const next = hasCanonical
        ? filtered.map((x) => (x.id === r.item.id ? r.item : x))
        : [...filtered, r.item];
      if (!prev.ready && optimisticBusyLatch?.ownerOptId === optId) {
        optimisticBusyLatch = null;
      }
      return {
        items: capAssistantItems(next),
        ...computeEffectiveBusyState(server, sendEpoch, prev.ready),
      };
    });
  } catch (err) {
    const current = pendingOptimisticSends.get(optId);
    pendingOptimisticSends.delete(optId);
    if (threadResetEpoch !== sendEpoch || useSettings.getState().server !== server) {
      return;
    }
    if (current?.reconciled) {
      return;
    }
    if (optimisticBusyLatch?.ownerOptId === optId) {
      optimisticBusyLatch = prevLatch && prevLatch.server === server && prevLatch.epoch === sendEpoch ? prevLatch : null;
    }
    useAssistant.setState((prev) => {
      const { busy, busyLabel } = computeEffectiveBusyState(server, sendEpoch, prev.ready);
      return {
        items: prev.items.filter((x) => x.id !== optId),
        busy,
        busyLabel,
      };
    });
    throw err;
  }
}

export async function decideAction(id: string, decision: "confirm" | "cancel"): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mockAssistant.decide(id, decision);
    return;
  }
  const r = await api<{ item: AssistantItem }>(`/v1/assistant/actions/${encodeURIComponent(id)}`, { body: { decision } });
  upsertItem(r.item);
}

export async function clearAssistant(): Promise<void> {
  const server = useSettings.getState().server;
  const clearEpoch = threadResetEpoch;
  if (isMockServer(server)) {
    mockAssistant.clear();
    resetAssistantThreadFences("reset-clear");
    return;
  }
  await api("/v1/assistant/thread", { method: "DELETE" });
  if (useSettings.getState().server !== server || threadResetEpoch !== clearEpoch) {
    return;
  }
  resetAssistantThreadFences("reset-clear");
}

export async function cancelReminder(id: string): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mockAssistant.cancelReminder(id);
    return;
  }
  await api(`/v1/assistant/reminders/${encodeURIComponent(id)}`, { method: "DELETE" });
  useAssistant.setState((s) => ({ reminders: s.reminders.filter((r) => r.id !== id) }));
}

/** Whether the assistant asks before it acts ("always") or just does it ("never", the default). */
export async function setAssistantConfirm(confirm: AssistantConfirm): Promise<void> {
  const before = useAssistant.getState().confirm;
  useAssistant.setState({ confirm });
  try {
    if (isMockServer(useSettings.getState().server)) {
      mockAssistant.setConfirm(confirm);
      return;
    }
    const r = await api<AssistantSettings>("/v1/assistant/settings", { body: { confirm } });
    useAssistant.setState({ confirm: r.confirm });
  } catch (e) {
    useAssistant.setState({ confirm: before });
    throw e;
  }
}

export async function updateAssistantPlugins(patch: {
  plugins?: Partial<Record<AssistantPluginId, boolean>>;
  webhooks?: AssistantWebhookTool[];
}): Promise<AssistantSettings> {
  const prevPlugins = useAssistant.getState().plugins;
  const prevWebhooks = useAssistant.getState().webhooks;
  const optimisticPlugins = patch.plugins ? resolveAssistantPlugins({ ...prevPlugins, ...patch.plugins }) : prevPlugins;
  useAssistant.setState({
    ...(patch.plugins ? { plugins: optimisticPlugins } : {}),
    ...(patch.webhooks !== undefined ? { webhooks: patch.webhooks } : {}),
  });
  try {
    if (isMockServer(useSettings.getState().server)) {
      const next = mockAssistant.setPluginSettings(patch);
      const resolved = patch.plugins
        ? resolveAssistantPlugins({ ...prevPlugins, ...patch.plugins })
        : resolveAssistantPlugins(next.plugins);
      useAssistant.setState({ plugins: resolved, webhooks: next.webhooks ?? [] });
      return { ...next, plugins: resolved };
    }
    const r = await api<AssistantSettings>("/v1/assistant/settings", { body: patch });
    const resolved = resolveAssistantPlugins(r.plugins);
    useAssistant.setState({
      confirm: r.confirm,
      plugins: resolved,
      webhooks: r.webhooks ?? [],
    });
    return { ...r, plugins: resolved };
  } catch (e) {
    useAssistant.setState({ plugins: prevPlugins, webhooks: prevWebhooks });
    throw e;
  }
}

export { api as assistantRequest };
