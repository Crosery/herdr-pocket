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
import * as ReactNative from "react-native";
import { create } from "zustand";

const { Platform } = ReactNative;
import { ALL_ASSISTANT_PLUGIN_IDS, SDK_ASSISTANT_PLUGIN_IDS, SOCIAL_QR_PLATFORMS, getOfficialAssistantPluginMeta, isLiveAvatarId, isSameUnreadNoticeIds, normalizeAssistantViewerPlatform, normalizeLiveAvatarRigConfig, normalizeStatusIndicatorSkin, normalizeSyncedAgentIconThemeId, normalizeSyncedAssistantCustomName, normalizeSyncedAvatarId, normalizeTeaHouseEnabled, reconcileAssistantUnreadIds, sanitizeDecisionBackendConfig, type AssistantConfigView, type AssistantConfirm, type AssistantConnectorConfig, type AssistantConnectorTestResult, type AssistantImageUploadInput, type AssistantItem, type AssistantItemAttachment, type AssistantOriginChannel, type AssistantPluginConfigPatch, type AssistantPluginConfigView, type AssistantPluginHealth, type AssistantPluginId, type CoreAssistantPluginId, type SdkAssistantPluginId, type AssistantSettings, type AssistantSourceDeviceHint, type AssistantState, type AssistantWebhookTool, type DecisionBackendConfig, type LiveAvatarRigConfigV1, type Reminder, type ServerFrame, type SocialProvisionAttemptView, type SocialQrPlatform, type StatusIndicatorSkin } from "@herdr-pocket/protocol";
import { applyMobileConnectorReadyToItems, pruneMobileConnectorReadyByActiveKinds, publishMobileConnectorReadyEvent, resetMobileConnectorReadyState } from "./connectorSetupClient";
import { normalizeAssistantItemSetupCard, readMobilePluginSetupCard } from "./mobilePluginSetupClient";
import { nextAssistantDraftAfterSend } from "./almaMobile";
import { clearMobileAssistantAttachmentCache, stripWarmAttachmentPreviewUrls, syncMobileAssistantAttachmentScope } from "./assistantAttachments";
import type { Attachment } from "./attach";
import { resolveMobileCompanionCharacter } from "./mobileCompanion";
import { safeAsyncStorage, useSettings } from "./store";
import { loadToken } from "./auth";
import { isMockServer, mockAssistant } from "./mock";
import { mobileLinkPriority } from "./mobileLinkPriority";
import {
  changeConfig,
  loadConfig,
  onAssistantConfigFrame,
  onAssistantMemoriesFrame,
  useAssistantConfig,
} from "./assistantConfig";
import {
  LEGACY_RELAY_ONBOARDING_LOCAL_TOAST,
  bindLocalOnboardingDismissalStorage,
  clearLocalAssistantOnboardingDismissed,
  isLocalAssistantOnboardingDismissed,
  markLocalAssistantOnboardingDismissed,
} from "./mobileAssistantOnboarding";
import { extractWorkspaceTasks } from "./mobileCalendar";
import {
  MOBILE_ONBOARDING_PRESETS,
  buildMobileDailyPresetRecurrence,
  planMobilePresetSeedAndHeal,
} from "./mobileCalendarFilter";
import { updateWorkspaceItem, useAssistantWorkspace } from "./assistantWorkspace";

bindLocalOnboardingDismissalStorage(safeAsyncStorage);

export {
  LEGACY_RELAY_ONBOARDING_LOCAL_TOAST,
  MOBILE_ONBOARDING_PRESETS,
  buildMobileDailyPresetRecurrence,
  clearLocalAssistantOnboardingDismissed,
  isLocalAssistantOnboardingDismissed,
  markLocalAssistantOnboardingDismissed,
  planMobilePresetSeedAndHeal,
};

export type MobileAssistantPluginMap = Record<CoreAssistantPluginId, boolean> &
  Partial<Record<SdkAssistantPluginId, boolean>>;

function buildMobileAssistantPluginMap(
  core: Record<CoreAssistantPluginId, boolean>,
  raw?: Partial<Record<AssistantPluginId, boolean>>,
): MobileAssistantPluginMap {
  const out: MobileAssistantPluginMap = { ...core };
  for (const id of SDK_ASSISTANT_PLUGIN_IDS) {
    if (raw?.[id] === true) {
      out[id] = true;
    } else {
      Object.defineProperty(out, id, {
        value: false,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

export const DEFAULT_ASSISTANT_PLUGINS: MobileAssistantPluginMap = buildMobileAssistantPluginMap({
  herdr: true,
  uniflo: true,
  browser: false,
  workspace: false,
  webfetch: false,
  webhooks: false,
});

export function resolveAssistantPlugins(
  raw?: Partial<Record<AssistantPluginId, boolean>>,
): MobileAssistantPluginMap {
  return buildMobileAssistantPluginMap(
    {
      herdr: raw?.herdr !== false,
      uniflo: raw?.uniflo !== false,
      browser: raw?.browser === true,
      workspace: raw?.workspace === true,
      webfetch: raw?.webfetch === true,
      webhooks: raw?.webhooks === true,
    },
    raw,
  );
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
  plugins: MobileAssistantPluginMap;
  pluginConfigs: Record<string, AssistantPluginConfigView>;
  webhooks: AssistantWebhookTool[];
  /** Experimental E2EE Tea House social flag (default OFF, synced via Relay assistant settings). */
  teaHouseEnabled: boolean;
  /** True once real/mock assistant settings have hydrated for the current server. */
  settingsHydrated: boolean;
  actionChainEnabled: boolean;
  actionChainBackend: DecisionBackendConfig | null;
  actionChainHasApiKey: boolean;
  actionChainKeyPreview?: string;
  loaded: boolean;
  error: string | null;
  /** Visible actionable unacknowledged notice IDs contributing to `unread`. */
  unreadNoticeIds: readonly string[];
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
  plugins: resolveAssistantPlugins(),
  pluginConfigs: {},
  webhooks: [],
  teaHouseEnabled: false,
  settingsHydrated: false,
  actionChainEnabled: false,
  actionChainBackend: null,
  actionChainHasApiKey: false,
  actionChainKeyPreview: undefined,
  loaded: false,
  error: null,
  unreadNoticeIds: [],
  unread: 0,
}));

/**
 * Isolated composer draft store so typing in the Assistant input NEVER re-renders
 * `AssistantScreen` or its `FlatList` message rows while still preserving unsent
 * drafts across segment switches (`对话` / `今日` / `日历`).
 */
interface AssistantDraftStore {
  draft: string;
  pictures: Attachment[];
  setDraft: (text: string) => void;
  setPictures: (next: Attachment[] | ((prev: Attachment[]) => Attachment[])) => void;
  clearPictures: () => void;
  clearDraft: () => void;
  applySendResult: (sentText: string, sent: boolean) => void;
}

export const useAssistantDraft = create<AssistantDraftStore>()((set) => ({
  draft: "",
  pictures: [],
  setDraft: (text) => set({ draft: text }),
  setPictures: (next) =>
    set((s) => ({
      pictures: typeof next === "function" ? next(s.pictures) : next,
    })),
  clearPictures: () => set({ pictures: [] }),
  clearDraft: () => set({ draft: "", pictures: [] }),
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
/** Extended HTTP upload timeout when sending multimodal image attachments over cellular/Wi-Fi uplinks. */
const ASSISTANT_UPLOAD_TIMEOUT_MS = 45_000;
const MAX_RENDER_KEY_ALIASES = 256;
/** Maximum canonical assistant items retained in AsyncStorage warm cache for Frame-0 hydration. */
export const WARM_SNAPSHOT_MAX_ITEMS = 40;
/** Maximum UTF-8 serialized byte size of the warm snapshot to eliminate JS-thread serialization freezes. */
export const WARM_SNAPSHOT_MAX_BYTES = 128 * 1024;
/** Trailing debounce window (ms) coalescing rapid streaming updates into a single AsyncStorage write. */
export const WARM_SNAPSHOT_SAVE_DEBOUNCE_MS = 1_500;
/** Maximum trace steps kept per item in persisted warm snapshots (live state keeps full trace). */
const WARM_SNAPSHOT_TRACE_MAX_STEPS = 12;
/** Maximum characters kept per trace step detail/summary inside persisted warm snapshots. */
const WARM_SNAPSHOT_TRACE_DETAIL_MAX_CHARS = 200;
/** Maximum thinking prose characters kept per item inside persisted warm snapshots. */
const WARM_SNAPSHOT_THINKING_MAX_CHARS = 512;
/** Maximum message text characters kept per item inside persisted warm snapshots. */
const WARM_SNAPSHOT_TEXT_MAX_CHARS = 8 * 1024;
const WARM_SNAPSHOT_STORAGE_PREFIX = "herdr.assistant.warm.v1:";

interface PendingOptimisticSend {
  optId: string;
  server: string;
  epoch: number;
  text: string;
  attachmentCount: number;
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
let localAppearanceMutationSeq = 0;
let localTeaHouseMutationSeq = 0;
let assistantLoadSeq = 0;

type TeaFrameListener = (frame: ServerFrame) => void;
const teaFrameListeners = new Set<TeaFrameListener>();
const teaReconnectListeners = new Set<() => void>();

export function registerTeaFrameListener(listener: TeaFrameListener): () => void {
  teaFrameListeners.add(listener);
  return () => {
    teaFrameListeners.delete(listener);
  };
}

export function registerTeaReconnectListener(listener: () => void): () => void {
  teaReconnectListeners.add(listener);
  return () => {
    teaReconnectListeners.delete(listener);
  };
}

/** Called by relay.ts on WS welcome/reconnect; strictly a no-op when Tea House is OFF. */
export function notifyTeaReconnect(): void {
  if (useAssistant.getState().teaHouseEnabled !== true) return;
  for (const listener of teaReconnectListeners) {
    listener();
  }
}
let serverBusy = false;
let serverBusyLabel: string | null = null;
let serverBusyMutationSeq = 0;
let optimisticBusyLatch: OptimisticBusyLatch | null = null;
const itemMutationSeqById = new Map<string, number>();
const pendingOptimisticSends = new Map<string, PendingOptimisticSend>();
const canonicalToRenderKey = new Map<string, string>();
let warmSaveTimer: ReturnType<typeof setTimeout> | null = null;
let warmInteractionCancel: (() => void) | null = null;
let pendingWarmSave: { key: string; items: readonly AssistantItem[] } | null = null;
let inFlightLoadController: AbortController | null = null;
let inFlightLoadKey: string | null = null;
let inFlightLoadPromise: Promise<void> | null = null;
let lastObservedServer: string | null = useSettings.getState().server;

function clearStaleStreamingItems(items: AssistantItem[]): AssistantItem[] {
  let changed = false;
  const next = items.map((it) => {
    if (it.role === "assistant" && (it.streaming === true || it.thinkingStreaming === true)) {
      changed = true;
      return { ...it, streaming: false, thinkingStreaming: false };
    }
    return it;
  });
  return changed ? next : items;
}

function syncAssistantLinkPriority(): void {
  const s = useAssistant.getState();
  const tail = s.items.length > 0 ? s.items[s.items.length - 1] : undefined;
  const tailStreaming =
    tail?.role === "assistant" && (tail.streaming === true || tail.thinkingStreaming === true);
  // Bind streaming priority strictly to an active tail turn so historical/orphaned items can never lock priority.
  const hasStreaming = Boolean(
    tailStreaming && (s.busy || pendingOptimisticSends.size > 0 || serverBusy || optimisticBusyLatch !== null),
  );
  mobileLinkPriority.setAssistantActivity({
    pendingSendCount: pendingOptimisticSends.size,
    busy: s.busy,
    streaming: hasStreaming,
  });
}

/**
 * Called by `relay.ts` when the WebSocket drops or reconnects so a dropped terminal frame
 * can never leave stale `streaming: true` or `serverBusy` locking out background link recovery.
 */
export function onAssistantSocketDisconnected(): void {
  clearMobileAssistantAttachmentCache();
  const activeServer = useSettings.getState().server;
  const hasPendingSend = hasActiveUnreconciledSend(activeServer, threadResetEpoch);
  serverBusy = false; serverBusyLabel = null; serverBusyMutationSeq = ++liveMutationSeq;
  if (!hasPendingSend) optimisticBusyLatch = null;
  useAssistant.setState((prev) => {
    const nextItems = hasPendingSend ? prev.items : clearStaleStreamingItems(prev.items);
    const effective = computeEffectiveBusyState(activeServer, threadResetEpoch, prev.ready);
    if (nextItems === prev.items && effective.busy === prev.busy && effective.busyLabel === prev.busyLabel) {
      return prev;
    }
    return { items: nextItems, ...effective };
  });
  syncAssistantLinkPriority();
}

useAssistant.subscribe(() => {
  syncAssistantLinkPriority();
});

export function isOptimisticAssistantItem(item: AssistantItem): boolean {
  return item.role === "user" && item.id.startsWith(OPTIMISTIC_ITEM_PREFIX);
}

/**
 * Binds a reconciled canonical server item ID to its original optimistic render key
 * so React Native's inverted `FlatList` keeps the exact same row instance (zero unmount/remount blink).
 */
function bindCanonicalRenderKey(canonicalId: string, optId: string): void {
  if (!canonicalId || !optId || canonicalId === optId) return;
  if (canonicalToRenderKey.has(canonicalId)) return;
  if (canonicalToRenderKey.size >= MAX_RENDER_KEY_ALIASES) {
    const oldest = canonicalToRenderKey.keys().next().value;
    if (oldest !== undefined) canonicalToRenderKey.delete(oldest);
  }
  canonicalToRenderKey.set(canonicalId, optId);
}

/** Stable `FlatList` `keyExtractor` key across optimistic (`__opt_u_*`) -> canonical reconciliation. */
export function getAssistantItemRenderKey(item: Pick<AssistantItem, "id">): string {
  return canonicalToRenderKey.get(item.id) ?? item.id;
}

function equalOptionalStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function equalOptionalJson<T>(a: T | undefined, b: T | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isSameAssistantItem(a: AssistantItem, b: AssistantItem): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.ts === b.ts &&
    a.role === b.role &&
    a.text === b.text &&
    Boolean(a.error) === Boolean(b.error) &&
    Boolean(a.streaming) === Boolean(b.streaming) &&
    a.thinking === b.thinking &&
    Boolean(a.thinkingStreaming) === Boolean(b.thinkingStreaming) &&
    a.via === b.via &&
    Boolean(a.acknowledged) === Boolean(b.acknowledged) &&
    a.triageTier === b.triageTier &&
    equalOptionalStringArray(a.steps, b.steps) &&
    equalOptionalJson(a.traceSteps, b.traceSteps) &&
    equalOptionalJson(a.action, b.action) &&
    equalOptionalJson(a.notice, b.notice) &&
    equalOptionalJson(a.sourceDevice, b.sourceDevice) &&
    equalOptionalJson(a.attachments, b.attachments) &&
    equalOptionalJson(a.connectorSetupCard, b.connectorSetupCard) &&
    equalOptionalJson(readMobilePluginSetupCard(a), readMobilePluginSetupCard(b))
  );
}

function isSameReminderList(a: readonly Reminder[], b: readonly Reminder[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isSamePlugins(
  a: MobileAssistantPluginMap,
  b: MobileAssistantPluginMap,
): boolean {
  if (a === b) return true;
  for (const id of ALL_ASSISTANT_PLUGIN_IDS) {
    if (Boolean(a[id]) !== Boolean(b[id])) return false;
  }
  return true;
}

function isSameWebhooks(a: readonly AssistantWebhookTool[], b: readonly AssistantWebhookTool[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isSamePluginConfigs(
  a: Readonly<Record<string, AssistantPluginConfigView>>,
  b: Readonly<Record<string, AssistantPluginConfigView>>,
): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function warmSnapshotStorageKey(server: string): string {
  return `${WARM_SNAPSHOT_STORAGE_PREFIX}${server}`;
}

const warmUtf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

function utf8ByteLength(text: string): number {
  if (warmUtf8Encoder) return warmUtf8Encoder.encode(text).byteLength;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function clipWarmText(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  let end = maxChars;
  if (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${raw.slice(0, end)}…`;
}

function trimWarmTraceStep(step: NonNullable<AssistantItem["traceSteps"]>[number]): NonNullable<AssistantItem["traceSteps"]>[number] {
  const copy: Record<string, unknown> = { ...step };
  for (const field of ["detail", "summary", "text", "output", "input"] as const) {
    const val = copy[field];
    if (typeof val === "string" && val.length > WARM_SNAPSHOT_TRACE_DETAIL_MAX_CHARS) {
      copy[field] = clipWarmText(val, WARM_SNAPSHOT_TRACE_DETAIL_MAX_CHARS);
    }
  }
  return copy as unknown as NonNullable<AssistantItem["traceSteps"]>[number];
}

function trimWarmAssistantItem(item: AssistantItem): AssistantItem {
  let next: AssistantItem = item;
  if (item.attachments?.length) {
    next = { ...next, attachments: stripWarmAttachmentPreviewUrls(item.attachments) };
  }
  if (item.traceSteps && item.traceSteps.length > 0) {
    const trimmedSteps = item.traceSteps
      .slice(-WARM_SNAPSHOT_TRACE_MAX_STEPS)
      .map(trimWarmTraceStep);
    next = { ...next, traceSteps: trimmedSteps };
  }
  if (typeof item.thinking === "string" && item.thinking.length > WARM_SNAPSHOT_THINKING_MAX_CHARS) {
    next = { ...next, thinking: clipWarmText(item.thinking, WARM_SNAPSHOT_THINKING_MAX_CHARS) };
  }
  if (item.text.length > WARM_SNAPSHOT_TEXT_MAX_CHARS) {
    next = { ...next, text: clipWarmText(item.text, WARM_SNAPSHOT_TEXT_MAX_CHARS) };
  }
  return next;
}

/**
 * Produces a strictly bounded warm snapshot payload (`<= WARM_SNAPSHOT_MAX_ITEMS` items and
 * `<= WARM_SNAPSHOT_MAX_BYTES` serialized UTF-8 bytes) without mutating live store items.
 */
export function buildBoundedWarmSnapshot(
  items: readonly AssistantItem[],
): { items: AssistantItem[]; json: string; bytes: number } {
  const trimmed = items
    .filter((it) => !isOptimisticAssistantItem(it))
    .slice(-WARM_SNAPSHOT_MAX_ITEMS)
    .map(trimWarmAssistantItem);
  if (trimmed.length === 0) {
    return { items: [], json: "[]", bytes: 2 };
  }

  let kept = trimmed;
  let json = JSON.stringify(kept);
  let bytes = utf8ByteLength(json);

  while (kept.length > 1 && bytes > WARM_SNAPSHOT_MAX_BYTES) {
    // Drop oldest entries progressively until the serialized UTF-8 footprint fits the cap.
    const dropCount = kept.length > 4 && bytes > WARM_SNAPSHOT_MAX_BYTES * 2 ? Math.ceil(kept.length / 4) : 1;
    kept = kept.slice(Math.min(kept.length - 1, dropCount));
    json = JSON.stringify(kept);
    bytes = utf8ByteLength(json);
  }

  if (kept.length === 1 && bytes > WARM_SNAPSHOT_MAX_BYTES) {
    const only = kept[0]!;
    const stripped: AssistantItem = {
      id: only.id,
      ts: only.ts,
      role: only.role,
      text: clipWarmText(only.text, WARM_SNAPSHOT_TEXT_MAX_CHARS),
      ...(only.via ? { via: only.via } : {}),
    };
    kept = [stripped];
    json = JSON.stringify(kept);
    bytes = utf8ByteLength(json);
    if (bytes > WARM_SNAPSHOT_MAX_BYTES) {
      return { items: [], json: "[]", bytes: 2 };
    }
  }

  return { items: kept, json, bytes };
}

function runAfterInteractionsSafe(task: () => void): () => void {
  const im = (
    ReactNative as unknown as {
      InteractionManager?: {
        runAfterInteractions?: (cb: () => void) => { cancel?: () => void } | void;
      };
    }
  ).InteractionManager;
  if (im && typeof im.runAfterInteractions === "function") {
    let cancelled = false;
    const handle = im.runAfterInteractions(() => {
      if (!cancelled) task();
    });
    return () => {
      cancelled = true;
      handle?.cancel?.();
    };
  }
  task();
  return () => {};
}

function cancelPendingWarmSnapshotSave(): void {
  if (warmSaveTimer !== null) {
    clearTimeout(warmSaveTimer);
    warmSaveTimer = null;
  }
  if (warmInteractionCancel !== null) {
    warmInteractionCancel();
    warmInteractionCancel = null;
  }
  pendingWarmSave = null;
}

function persistWarmSnapshotEntry(entry: { key: string; items: readonly AssistantItem[] }): void {
  try {
    const bounded = buildBoundedWarmSnapshot(entry.items);
    if (bounded.items.length === 0) {
      void Promise.resolve(safeAsyncStorage.removeItem(entry.key)).catch(() => {});
    } else {
      void Promise.resolve(safeAsyncStorage.setItem(entry.key, bounded.json)).catch(() => {});
    }
  } catch {
    // Ignore storage failures in restricted or mocked environments.
  }
}

function flushPendingWarmSnapshotSaveNow(expectedServer?: string | null): void {
  const entry = pendingWarmSave;
  cancelPendingWarmSnapshotSave();
  if (!entry) return;
  if (!expectedServer || entry.key !== warmSnapshotStorageKey(expectedServer)) return;
  persistWarmSnapshotEntry(entry);
}

function scheduleWarmSnapshotSave(server: string | null, items: readonly AssistantItem[]): void {
  if (!server || isMockServer(server)) return;
  cancelPendingWarmSnapshotSave();
  const key = warmSnapshotStorageKey(server);
  pendingWarmSave = { key, items };
  warmSaveTimer = setTimeout(() => {
    warmSaveTimer = null;
    const entry = pendingWarmSave;
    if (!entry) return;
    warmInteractionCancel = runAfterInteractionsSafe(() => {
      warmInteractionCancel = null;
      if (pendingWarmSave !== entry) return;
      pendingWarmSave = null;
      if (useSettings.getState().server !== server) return;
      persistWarmSnapshotEntry(entry);
    });
  }, WARM_SNAPSHOT_SAVE_DEBOUNCE_MS);
}

function clearWarmSnapshot(server: string | null): void {
  cancelPendingWarmSnapshotSave();
  if (!server || isMockServer(server)) return;
  try {
    void Promise.resolve(safeAsyncStorage.removeItem(warmSnapshotStorageKey(server))).catch(() => {});
  } catch {
    // Ignore storage failures.
  }
}

function isValidWarmAssistantItem(raw: unknown): raw is AssistantItem {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    o.id.length > 0 &&
    typeof o.ts === "number" &&
    Number.isFinite(o.ts) &&
    (o.role === "user" || o.role === "assistant" || o.role === "notice") &&
    typeof o.text === "string"
  );
}

/**
 * Hydrates up to the last `WARM_SNAPSHOT_MAX_ITEMS` canonical items for the current server
 * from `AsyncStorage` on cold start so messages appear on Frame 0 before `GET /v1/assistant`
 * resolves. Strictly fenced by `(server, threadResetEpoch, liveMutationSeq, !loaded)`.
 */
export async function hydrateWarmAssistantSnapshot(): Promise<boolean> {
  const server = useSettings.getState().server;
  if (!server || isMockServer(server)) return false;
  const before = useAssistant.getState();
  if (before.loaded || before.items.length > 0) return false;
  const startEpoch = threadResetEpoch;
  const startMutationSeq = liveMutationSeq;
  try {
    const raw = await safeAsyncStorage.getItem(warmSnapshotStorageKey(server));
    if (!raw) return false;
    if (
      useSettings.getState().server !== server ||
      threadResetEpoch !== startEpoch ||
      liveMutationSeq !== startMutationSeq
    ) {
      return false;
    }
    const current = useAssistant.getState();
    if (current.loaded || current.items.length > 0) return false;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return false;
    const valid = parsed
      .filter(isValidWarmAssistantItem)
      .filter((it) => !isOptimisticAssistantItem(it))
      .map(normalizeAssistantItemSetupCard)
      .slice(-WARM_SNAPSHOT_MAX_ITEMS);
    if (valid.length === 0) return false;
    useAssistant.setState((prev) => {
      if (prev.loaded || prev.items.length > 0) return prev;
      return { items: capAssistantItems(valid) };
    });
    return true;
  } catch {
    return false;
  }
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
  const targetAttCount = canonical.attachments?.length ?? 0;
  for (const entry of pendingOptimisticSends.values()) {
    if (
      !entry.reconciled &&
      entry.server === server &&
      entry.epoch === epoch &&
      !entry.baselineUserIds.has(canonical.id) &&
      entry.text.trim() === targetText &&
      entry.attachmentCount === targetAttCount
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
  inFlightLoadKey = null;
  inFlightLoadPromise = null;
}

let unreadClearEpoch = 0;

function reconcileMobileUnread(
  prev: AssistantStore,
  nextItems: readonly AssistantItem[],
  incomingItem?: AssistantItem,
  isNewIncoming?: boolean,
  isReset?: boolean,
) {
  return reconcileAssistantUnreadIds({ prevUnreadIds: prev.unreadNoticeIds, prevUnreadCount: prev.unread, nextItems, incomingItem, isNewIncoming, watching, isReset });
}

export function resetAssistantThreadFences(mode: "server-switch" | "reset-clear" | "remote-reset"): void {
  const activeServer = useSettings.getState().server;
  threadResetEpoch += 1;
  unreadClearEpoch += 1;
  pendingOptimisticSends.clear();
  syncAssistantLinkPriority();
  itemMutationSeqById.clear();
  canonicalToRenderKey.clear();
  clearMobileAssistantAttachmentCache();
  resetMobileConnectorReadyState();
  if (mode === "reset-clear" || mode === "remote-reset") {
    clearWarmSnapshot(activeServer);
  } else {
    // On logout (`activeServer === null`) or server switch (`serverA -> serverB`), `useSettings.subscribe`
    // has already cancelled the pending write and `flushPendingWarmSnapshotSaveNow` refuses any write
    // whose key does not match a non-empty `activeServer` (0 stale write-backs).
    flushPendingWarmSnapshotSaveNow(activeServer);
  }
  serverBusy = false;
  serverBusyLabel = null;
  optimisticBusyLatch = null;
  serverBusyMutationSeq = ++liveMutationSeq;
  cancelInFlightLoad();
  if (mode === "server-switch") {
    localAppearanceMutationSeq += 1;
    localTeaHouseMutationSeq += 1;
  }
  useAssistant.setState((prev) => {
    const nextItems = mode === "remote-reset" ? prev.items.filter((x) => !isOptimisticAssistantItem(x)) : [];
    return {
      items: nextItems,
      busy: false,
      busyLabel: null,
      ...(mode === "server-switch"
        ? { reminders: [], teaHouseEnabled: false, settingsHydrated: false, loaded: false, error: null }
        : {}),
      ...reconcileMobileUnread(prev, nextItems, undefined, undefined, true),
    };
  });
}

let lastObservedDeviceId = useSettings.getState().deviceId;
syncMobileAssistantAttachmentScope(lastObservedServer, lastObservedDeviceId);
useSettings.subscribe(() => {
  const { server: nextServer, deviceId: nextDeviceId } = useSettings.getState();
  if (nextServer !== lastObservedServer || nextDeviceId !== lastObservedDeviceId) {
    const serverChanged = nextServer !== lastObservedServer;
    lastObservedServer = nextServer; lastObservedDeviceId = nextDeviceId;
    syncMobileAssistantAttachmentScope(nextServer, nextDeviceId);
    if (serverChanged) { cancelPendingWarmSnapshotSave(); resetAssistantThreadFences("server-switch"); }
  }
});
queueMicrotask(() => {
  useAssistantConfig?.subscribe?.((s, prev) => {
    if (s.config !== prev.config && s.config) pruneMobileConnectorReadyByActiveKinds(new Set((s.config.connectors ?? []).filter((c) => c.enabled && c.lastTestOk !== false).map((c) => c.kind)));
  });
});

/** The assistant screen is in view (or not): what arrives while it is counts as read. */
export function setAssistantWatching(on: boolean): void {
  watching = on;
  if (on) unreadClearEpoch += 1;
  const cur = useAssistant.getState();
  if (on && (cur.unread > 0 || cur.unreadNoticeIds.length > 0)) {
    useAssistant.setState(reconcileMobileUnread(cur, cur.items));
  }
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
  startedAppearanceSeq?: number;
  startedTeaHouseSeq?: number;
  epoch?: number;
  server?: string | null;
}

export interface GlobalAppearanceSettingsPatch {
  avatarId?: string;
  customName?: string;
  statusIndicatorSkin?: StatusIndicatorSkin;
  agentIconTheme?: string;
  liveAvatarDiyEnabled?: boolean;
  liveAvatarRig?: LiveAvatarRigConfigV1 | null;
}

/**
 * Applies globally synced appearance settings (`avatarId`, `customName`, `statusIndicatorSkin`)
 * received from `GET /v1/assistant` or real-time `assistant_settings` WS frames into `useSettings`
 * ONLY when changed (zero outbound echo loop, zero unnecessary re-renders).
 * Stale in-flight `GET /v1/assistant` snapshots (`startedAppearanceSeq < localAppearanceMutationSeq`)
 * are strictly ignored so fresh local taps are never clobbered.
 */
export function applySyncedAppearanceSettings(
  settings: AssistantSettings | undefined,
  opts?: { fromWs?: boolean; startedAppearanceSeq?: number },
): void {
  if (!settings) return;
  if (
    !opts?.fromWs &&
    opts?.startedAppearanceSeq !== undefined &&
    opts.startedAppearanceSeq < localAppearanceMutationSeq
  ) {
    return;
  }
  const cur = useSettings.getState();
  const patch: Partial<{
    companionId: string;
    assistantCustomName: string;
    statusIndicatorSkin: StatusIndicatorSkin;
    agentIconTheme: string;
    liveAvatarDiyEnabled: boolean;
    liveAvatarRig: LiveAvatarRigConfigV1 | null;
  }> = {};

  if (typeof settings.liveAvatarDiyEnabled === "boolean" && settings.liveAvatarDiyEnabled !== cur.liveAvatarDiyEnabled) {
    patch.liveAvatarDiyEnabled = settings.liveAvatarDiyEnabled;
  }

  if (settings.liveAvatarRig !== undefined) {
    const normalizedRig = normalizeLiveAvatarRigConfig(settings.liveAvatarRig);
    if (normalizedRig !== undefined && JSON.stringify(normalizedRig) !== JSON.stringify(cur.liveAvatarRig)) {
      patch.liveAvatarRig = normalizedRig;
    }
  }

  if (settings.avatarId !== undefined) {
    const normalizedAvatar = normalizeSyncedAvatarId(settings.avatarId);
    if (normalizedAvatar) {
      const resolvedId = isLiveAvatarId(normalizedAvatar)
        ? normalizedAvatar
        : resolveMobileCompanionCharacter(normalizedAvatar).id;
      if (resolvedId !== cur.companionId) {
        patch.companionId = resolvedId;
      }
    }
  }

  if (typeof settings.customName === "string") {
    const normalizedName = normalizeSyncedAssistantCustomName(settings.customName) ?? "";
    if (normalizedName !== cur.assistantCustomName) {
      patch.assistantCustomName = normalizedName;
    }
  }

  if (settings.statusIndicatorSkin !== undefined) {
    const normalizedSkin = normalizeStatusIndicatorSkin(settings.statusIndicatorSkin);
    if (normalizedSkin !== cur.statusIndicatorSkin) {
      patch.statusIndicatorSkin = normalizedSkin;
    }
  }

  if (settings.agentIconTheme !== undefined) {
    const normalizedTheme = normalizeSyncedAgentIconThemeId(settings.agentIconTheme);
    if (normalizedTheme && normalizedTheme !== cur.agentIconTheme) {
      patch.agentIconTheme = normalizedTheme;
    }
  }

  if (Object.keys(patch).length > 0) {
    useSettings.getState().set(patch);
  }
}

/**
 * Immediately pushes a local appearance change (`avatarId`, `customName`, `statusIndicatorSkin`)
 * to the Relay (`POST /v1/assistant/settings`) for instant global sync across all paired devices.
 * Local pickers use best effort. The profile editor requests explicit save errors.
 */
export async function pushGlobalAppearanceSettings(
  patch: GlobalAppearanceSettingsPatch, options?: { requireSync: boolean },
): Promise<void> {
  const body: GlobalAppearanceSettingsPatch = {};
  if (patch.avatarId !== undefined) {
    const normalized = normalizeSyncedAvatarId(patch.avatarId);
    if (normalized) body.avatarId = normalized;
  }
  if (patch.customName !== undefined) {
    const normalized = normalizeSyncedAssistantCustomName(patch.customName);
    if (normalized !== undefined) body.customName = normalized;
  }
  if (patch.statusIndicatorSkin !== undefined) {
    body.statusIndicatorSkin = normalizeStatusIndicatorSkin(patch.statusIndicatorSkin);
  }
  if (patch.agentIconTheme !== undefined) {
    const normalizedTheme = normalizeSyncedAgentIconThemeId(patch.agentIconTheme);
    if (normalizedTheme) body.agentIconTheme = normalizedTheme;
  }
  if (typeof patch.liveAvatarDiyEnabled === "boolean") body.liveAvatarDiyEnabled = patch.liveAvatarDiyEnabled;

  if (patch.liveAvatarRig !== undefined) {
    const normalizedRig = normalizeLiveAvatarRigConfig(patch.liveAvatarRig);
    if (normalizedRig !== undefined) body.liveAvatarRig = normalizedRig;
  }
  if (Object.keys(body).length === 0) return;

  localAppearanceMutationSeq += 1;
  liveMutationSeq += 1;

  const server = useSettings.getState().server;
  if (!server && options?.requireSync) throw new Error("还没连上服务器");
  if (!server) return;
  if (isMockServer(server)) {
    mockAssistant.setAppearanceSettings(body);
    return;
  }
  try {
    await api<AssistantSettings>("/v1/assistant/settings", { body });
  } catch (error) {
    if (options?.requireSync) throw error;
  }
}

export function applyAssistantState(s: AssistantState, meta?: ApplyAssistantStateMeta): void {
  const activeServer = useSettings.getState().server;
  const epochAtApply = threadResetEpoch;
  if (meta?.epoch !== undefined && meta.epoch !== epochAtApply) return;
  if (meta?.server !== undefined && meta.server !== activeServer) return;
  if (watching) unreadClearEpoch += 1;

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

  let nextItemsForWarmSave: AssistantItem[] | null = null;
  useAssistant.setState((prev) => {
    const prevById = new Map<string, AssistantItem>();
    for (let i = 0; i < prev.items.length; i++) {
      const it = prev.items[i]!;
      prevById.set(it.id, it);
    }

    const serverItems = byTime(s.items.map(normalizeAssistantItemSetupCard));
    const serverIds = new Set(serverItems.map((it) => it.id));

    for (const srv of serverItems) {
      const matched = findMatchingPendingSend(srv, activeServer, epochAtApply);
      if (matched) {
        matched.reconciled = true;
        bindCanonicalRenderKey(srv.id, matched.optId);
      }
    }

    const mergedById = new Map<string, AssistantItem>();
    for (const srv of serverItems) {
      const existing = prevById.get(srv.id);
      mergedById.set(srv.id, existing && isSameAssistantItem(existing, srv) ? existing : srv);
    }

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

    const capped = capAssistantItems([...mergedById.values()]);
    const sameItemsArray =
      capped.length === prev.items.length && capped.every((it, idx) => it === prev.items[idx]);
    const nextItems = sameItemsArray ? prev.items : capped;
    nextItemsForWarmSave = nextItems;

    const { busy, busyLabel } = computeEffectiveBusyState(activeServer, epochAtApply, s.ready);
    const nextModel = s.model ?? null;
    const nextConfirm = s.settings?.confirm ?? null;
    const nextReminders = isSameReminderList(prev.reminders, s.reminders) ? prev.reminders : s.reminders;
    const resolvedPlugins = resolveAssistantPlugins(s.settings?.plugins);
    const nextPlugins = isSamePlugins(prev.plugins, resolvedPlugins) ? prev.plugins : resolvedPlugins;
    const incomingPluginConfigs = s.settings?.pluginConfigs !== undefined ? s.settings.pluginConfigs : prev.pluginConfigs;
    const nextPluginConfigs = isSamePluginConfigs(prev.pluginConfigs, incomingPluginConfigs)
      ? prev.pluginConfigs
      : incomingPluginConfigs;
    const incomingWebhooks = s.settings?.webhooks ?? [];
    const nextWebhooks = isSameWebhooks(prev.webhooks, incomingWebhooks) ? prev.webhooks : incomingWebhooks;
    const isStaleTeaSnapshot =
      meta?.startedTeaHouseSeq !== undefined && meta.startedTeaHouseSeq < localTeaHouseMutationSeq;
    const incomingTeaHouse = normalizeTeaHouseEnabled(s.settings?.teaHouseEnabled);
    const nextTeaHouseEnabled = isStaleTeaSnapshot ? prev.teaHouseEnabled : (incomingTeaHouse ?? false);
    const nextActionChainEnabled = s.settings?.actionChainEnabled === true;
    const nextActionChainBackend = sanitizeDecisionBackendConfig(s.settings?.actionChainBackend);
    const sameBackend = JSON.stringify(prev.actionChainBackend) === JSON.stringify(nextActionChainBackend);
    const unreadPatch = reconcileMobileUnread(prev, nextItems);
    const sameUnread =
      unreadPatch.unread === prev.unread && isSameUnreadNoticeIds(prev.unreadNoticeIds, unreadPatch.unreadNoticeIds);

    if (
      nextItems === prev.items &&
      busy === prev.busy &&
      busyLabel === prev.busyLabel &&
      s.ready === prev.ready &&
      s.voice === prev.voice &&
      nextModel === prev.model &&
      nextReminders === prev.reminders &&
      nextConfirm === prev.confirm &&
      nextPlugins === prev.plugins &&
      nextPluginConfigs === prev.pluginConfigs &&
      nextWebhooks === prev.webhooks &&
      nextTeaHouseEnabled === prev.teaHouseEnabled &&
      prev.settingsHydrated === true &&
      nextActionChainEnabled === prev.actionChainEnabled &&
      sameBackend &&
      sameUnread &&
      prev.loaded === true &&
      prev.error === null
    ) {
      return prev;
    }

    return {
      items: nextItems,
      busy,
      busyLabel,
      ready: s.ready,
      voice: s.voice,
      model: nextModel,
      reminders: nextReminders,
      confirm: nextConfirm,
      plugins: nextPlugins,
      pluginConfigs: nextPluginConfigs,
      webhooks: nextWebhooks,
      teaHouseEnabled: nextTeaHouseEnabled,
      settingsHydrated: true,
      actionChainEnabled: nextActionChainEnabled,
      actionChainBackend: sameBackend ? prev.actionChainBackend : nextActionChainBackend,
      actionChainHasApiKey: s.settings?.actionChainHasApiKey === true,
      actionChainKeyPreview: s.settings?.actionChainKeyPreview,
      loaded: true,
      error: null,
      ...(sameUnread ? {} : unreadPatch),
    };
  });
  if (nextItemsForWarmSave !== null) {
    scheduleWarmSnapshotSave(activeServer, nextItemsForWarmSave);
  }
  applySyncedAppearanceSettings(s.settings, {
    fromWs: false,
    startedAppearanceSeq: meta?.startedAppearanceSeq,
  });
}

export function upsertItem(rawItem: AssistantItem): void {
  const item = normalizeAssistantItemSetupCard(rawItem);
  const activeServer = useSettings.getState().server;
  const epochNow = threadResetEpoch;
  if (!isOptimisticAssistantItem(item)) {
    itemMutationSeqById.set(item.id, ++liveMutationSeq);
  }
  let updatedItemsForWarmSave: AssistantItem[] | null = null;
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
      const existing = s.items[i]!;
      const unchangedItem = isSameAssistantItem(existing, item);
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
            : null;
      const busyUnchanged = !busyPatch || (busyPatch.busy === s.busy && busyPatch.busyLabel === s.busyLabel);
      if (unchangedItem) {
        const unreadPatch = reconcileMobileUnread(s, s.items, item, false);
        const sameUnread = unreadPatch.unread === s.unread && isSameUnreadNoticeIds(s.unreadNoticeIds, unreadPatch.unreadNoticeIds);
        if (busyUnchanged && sameUnread) return s;
        return { ...(busyPatch ?? {}), ...(sameUnread ? {} : unreadPatch) };
      }
      const items = s.items.slice();
      items[i] = item;
      const stillInOrder =
        (i === 0 || items[i - 1]!.ts <= item.ts) &&
        (i === items.length - 1 || item.ts <= items[i + 1]!.ts);
      const nextItems = stillInOrder ? items : capAssistantItems(items);
      updatedItemsForWarmSave = nextItems;
      // Only re-sort if the updated timestamp actually crosses an adjacent item; streaming tail chunks stay O(1).
      return { items: nextItems, ...(busyPatch ?? {}), ...reconcileMobileUnread(s, nextItems, item, false) };
    }
    const matched = findMatchingPendingSend(item, activeServer, epochNow);
    if (matched) {
      matched.reconciled = true;
      bindCanonicalRenderKey(item.id, matched.optId);
      const optIdx = s.items.findIndex((x) => x.id === matched.optId);
      const next = optIdx >= 0 ? s.items.slice() : [...s.items, item];
      if (optIdx >= 0) next[optIdx] = item;
      if (!s.ready && optimisticBusyLatch?.ownerOptId === matched.optId) optimisticBusyLatch = null;
      const nextItems = capAssistantItems(next);
      updatedItemsForWarmSave = nextItems;
      return { items: nextItems, ...computeEffectiveBusyState(activeServer, epochNow, s.ready), ...reconcileMobileUnread(s, nextItems, item, true) };
    }
    // Keep time order: voice lines and notices can arrive slightly out of order.
    const items = capAssistantItems([...s.items, item]);
    updatedItemsForWarmSave = items;
    if (item.role === "assistant" && item.error) {
      serverBusy = false;
      serverBusyLabel = null;
      serverBusyMutationSeq = liveMutationSeq;
      return { items, ...computeEffectiveBusyState(activeServer, epochNow, s.ready), ...reconcileMobileUnread(s, items, item, true) };
    }
    return {
      items,
      ...(clearsLatchForAssistantItem ? computeEffectiveBusyState(activeServer, epochNow, s.ready) : {}),
      ...reconcileMobileUnread(s, items, item, true),
    };
  });
  if (updatedItemsForWarmSave !== null && !isOptimisticAssistantItem(item)) {
    scheduleWarmSnapshotSave(activeServer, updatedItemsForWarmSave);
  }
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
      const hasPending = hasActiveUnreconciledSend(activeServer, threadResetEpoch);
      if (f.busy || !hasPending) {
        optimisticBusyLatch = null;
      }
      const effective = computeEffectiveBusyState(activeServer, threadResetEpoch);
      useAssistant.setState((prev) => {
        const nextItems = !f.busy && !hasPending ? clearStaleStreamingItems(prev.items) : prev.items;
        if (nextItems === prev.items && effective.busy === prev.busy && effective.busyLabel === prev.busyLabel) {
          return prev;
        }
        return { items: nextItems, ...effective };
      });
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
    case "assistant_settings": {
      applySyncedAppearanceSettings(f.settings, { fromWs: true });
      const incomingTeaHouse = normalizeTeaHouseEnabled(f.settings.teaHouseEnabled);
      if (incomingTeaHouse !== undefined) {
        localTeaHouseMutationSeq += 1;
      }
      useAssistant.setState((prev) => {
        const nextConfirm = f.settings.confirm ?? prev.confirm;
        const resolvedPlugins =
          f.settings.plugins !== undefined ? resolveAssistantPlugins(f.settings.plugins) : prev.plugins;
        const nextPlugins = isSamePlugins(prev.plugins, resolvedPlugins) ? prev.plugins : resolvedPlugins;
        const incomingPluginConfigs =
          f.settings.pluginConfigs !== undefined ? f.settings.pluginConfigs : prev.pluginConfigs;
        const nextPluginConfigs = isSamePluginConfigs(prev.pluginConfigs, incomingPluginConfigs)
          ? prev.pluginConfigs
          : incomingPluginConfigs;
        const incomingWebhooks = f.settings.webhooks !== undefined ? f.settings.webhooks : prev.webhooks;
        const nextWebhooks = isSameWebhooks(prev.webhooks, incomingWebhooks) ? prev.webhooks : incomingWebhooks;
        const nextTeaHouseEnabled = incomingTeaHouse !== undefined ? incomingTeaHouse : prev.teaHouseEnabled;
        const nextActionChainEnabled = f.settings.actionChainEnabled === true;
        const nextActionChainBackend = sanitizeDecisionBackendConfig(f.settings.actionChainBackend);
        const sameBackend = JSON.stringify(prev.actionChainBackend) === JSON.stringify(nextActionChainBackend);
        if (
          nextConfirm === prev.confirm &&
          nextPlugins === prev.plugins &&
          nextPluginConfigs === prev.pluginConfigs &&
          nextWebhooks === prev.webhooks &&
          nextTeaHouseEnabled === prev.teaHouseEnabled &&
          prev.settingsHydrated === true &&
          nextActionChainEnabled === prev.actionChainEnabled &&
          sameBackend
        ) {
          return prev;
        }
        return {
          confirm: nextConfirm,
          plugins: nextPlugins,
          pluginConfigs: nextPluginConfigs,
          webhooks: nextWebhooks,
          teaHouseEnabled: nextTeaHouseEnabled,
          settingsHydrated: true,
          actionChainEnabled: nextActionChainEnabled,
          actionChainBackend: sameBackend ? prev.actionChainBackend : nextActionChainBackend,
          actionChainHasApiKey: f.settings.actionChainHasApiKey === true,
          actionChainKeyPreview: f.settings.actionChainKeyPreview,
        };
      });
      return true;
    }
    case "tea_message":
    case "tea_room_update":
    case "tea_event": {
      if (useAssistant.getState().teaHouseEnabled !== true) return false;
      for (const listener of teaFrameListeners) listener(f);
      return true;
    }
    case "connector_ready":
    case "assistant_event": {
      if (f.type === "assistant_event" && f.item) upsertItem(f.item);
      useAssistant.setState((prev) => ({ items: applyMobileConnectorReadyToItems(prev.items, f.event) }));
      if (publishMobileConnectorReadyEvent(f.event)) {
        onAssistantConfigFrame({ type: "assistant_config", rev: 0, what: "config" });
      }
      return true;
    }
    default: return false;
  }
}

async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<T> {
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
  }, init.timeoutMs ?? ASSISTANT_API_TIMEOUT_MS);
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

export async function loadAssistant(opts?: { force?: boolean }): Promise<void> {
  const server = useSettings.getState().server;
  if (!server) return;
  if (isMockServer(server)) { applyAssistantState(mockAssistant.state()); return; }
  const loadKey = `${server}|${threadResetEpoch}|${liveMutationSeq}|${localAppearanceMutationSeq}|${localTeaHouseMutationSeq}`;
  if (!opts?.force && inFlightLoadPromise && inFlightLoadKey === loadKey) return inFlightLoadPromise;
  if (!useAssistant.getState().loaded && useAssistant.getState().items.length === 0) void hydrateWarmAssistantSnapshot();
  cancelInFlightLoad();
  const seq = ++assistantLoadSeq;
  const startedMutationSeq = liveMutationSeq, startedAppearanceSeq = localAppearanceMutationSeq, startedTeaHouseSeq = localTeaHouseMutationSeq, startedEpoch = threadResetEpoch;
  const controller = new AbortController();
  inFlightLoadController = controller;
  inFlightLoadKey = loadKey;
  const task = (async () => {
    try {
      const state = await api<AssistantState>("/v1/assistant", { signal: controller.signal });
      if (controller.signal.aborted || seq !== assistantLoadSeq || threadResetEpoch !== startedEpoch || useSettings.getState().server !== server) return;
      applyAssistantState(state, { startedMutationSeq, startedAppearanceSeq, startedTeaHouseSeq, epoch: startedEpoch, server });
    } catch (e) {
      if (controller.signal.aborted || seq !== assistantLoadSeq || threadResetEpoch !== startedEpoch || useSettings.getState().server !== server) return;
      useAssistant.setState({ loaded: true, error: (e as Error).message });
    } finally {
      if (inFlightLoadController === controller) { inFlightLoadController = null; inFlightLoadKey = null; inFlightLoadPromise = null; }
    }
  })();
  inFlightLoadPromise = task;
  return task;
}

/** Builds the sanitized mobile sender-device hint attached to every mobile assistant turn. */
export function buildMobileAssistantSourceDeviceHint(): AssistantSourceDeviceHint {
  const viewerPlatform = normalizeAssistantViewerPlatform(Platform?.OS) ?? "unknown";
  return {
    clientKind: "mobile",
    viewerPlatform,
  };
}

export interface SendMobileAssistantOptions {
  images?: readonly AssistantImageUploadInput[];
  previewAttachments?: readonly AssistantItemAttachment[];
}

export async function sendToAssistant(text: string, opts?: SendMobileAssistantOptions): Promise<void> {
  const server = useSettings.getState().server;
  if (!server) throw new Error("还没连上服务器");
  const images = opts?.images?.length ? [...opts.images] : undefined;
  const previewAttachments = opts?.previewAttachments?.length
    ? opts.previewAttachments.map((a) => ({ ...a }))
    : images?.map((img, idx) => ({
        id: `opt-att-${Date.now().toString(36)}-${idx}`,
        kind: "image" as const,
        name: img.name,
        mime: img.mime,
        size: Math.max(1, Math.floor((img.data.length * 3) / 4)),
        ...(img.width !== undefined ? { width: img.width } : {}),
        ...(img.height !== undefined ? { height: img.height } : {}),
        previewUrl: `data:${img.mime};base64,${img.data}`,
      }));
  const sourceDevice = buildMobileAssistantSourceDeviceHint();
  if (isMockServer(server)) {
    mockAssistant.say(text, sourceDevice, images);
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
    attachmentCount: images?.length ?? 0,
    baselineUserIds,
    reconciled: false,
  };
  const optimisticItem: AssistantItem = {
    id: optId,
    ts: Date.now(),
    role: "user",
    text: cleanText,
    via: "text",
    ...(previewAttachments?.length ? { attachments: previewAttachments } : {}),
  };
  pendingOptimisticSends.set(optId, sendRecord);
  syncAssistantLinkPriority();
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
    const r = await api<{ item: AssistantItem }>("/v1/assistant/messages", {
      body: {
        text: cleanText,
        ...(images?.length ? { images } : {}),
        sourceDevice,
      },
      timeoutMs: images?.length ? ASSISTANT_UPLOAD_TIMEOUT_MS : ASSISTANT_API_TIMEOUT_MS,
    });
    pendingOptimisticSends.delete(optId);
    syncAssistantLinkPriority();
    if (threadResetEpoch !== sendEpoch || useSettings.getState().server !== server) {
      return;
    }
    const canonicalItem = normalizeAssistantItemSetupCard(r.item);
    itemMutationSeqById.set(canonicalItem.id, ++liveMutationSeq);
    bindCanonicalRenderKey(canonicalItem.id, optId);
    let reconciledItems: AssistantItem[] | null = null;
    useAssistant.setState((prev) => {
      const hasCanonical = prev.items.some((x) => x.id === canonicalItem.id);
      const filtered = prev.items.filter((x) => x.id !== optId);
      const next = hasCanonical
        ? filtered.map((x) => (x.id === canonicalItem.id ? (isSameAssistantItem(x, canonicalItem) ? x : canonicalItem) : x))
        : [...filtered, canonicalItem];
      if (!prev.ready && optimisticBusyLatch?.ownerOptId === optId) {
        optimisticBusyLatch = null;
      }
      const capped = capAssistantItems(next);
      const sameArr = capped.length === prev.items.length && capped.every((it, idx) => it === prev.items[idx]);
      reconciledItems = sameArr ? prev.items : capped;
      return { items: reconciledItems, ...computeEffectiveBusyState(server, sendEpoch, prev.ready), ...reconcileMobileUnread(prev, reconciledItems, canonicalItem, !hasCanonical) };
    });
    if (reconciledItems !== null) {
      scheduleWarmSnapshotSave(server, reconciledItems);
    }
  } catch (err) {
    const current = pendingOptimisticSends.get(optId);
    pendingOptimisticSends.delete(optId);
    syncAssistantLinkPriority();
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

export async function stopAssistantTurn(): Promise<{ ok: boolean; stopped: boolean }> {
  const server = useSettings.getState().server;
  optimisticBusyLatch = null;
  serverBusy = false;
  serverBusyLabel = null;
  serverBusyMutationSeq = ++liveMutationSeq;
  useAssistant.setState((prev) => ({
    items: clearStaleStreamingItems(prev.items),
    busy: false,
    busyLabel: null,
  }));
  syncAssistantLinkPriority();
  if (isMockServer(server)) {
    return mockAssistant.stop();
  }
  const r = await api<{ ok?: boolean; stopped?: boolean }>("/v1/assistant/stop", {
    method: "POST",
    body: {},
  });
  return { ok: r?.ok !== false, stopped: Boolean(r?.stopped) };
}

export async function decideAction(id: string, decision: "confirm" | "cancel"): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mockAssistant.decide(id, decision);
    return;
  }
  const r = await api<{ item: AssistantItem }>(`/v1/assistant/actions/${encodeURIComponent(id)}`, { body: { decision } });
  upsertItem(r.item);
}

export interface MobileAckIncidentResult {
  ok: boolean;
  error?: string;
}

/**
 * Acknowledges an urgent incident (Ack-Stop): optimistically updates matching notice AND ordinary
 * assistant items, persists via Relay `POST /v1/assistant/incidents/ack`, and atomically rolls back
 * to the exact pre-ack snapshot on HTTP/network failure (zero unhandled rejections).
 */
export async function ackIncident(
  incidentKey: string,
  channel: AssistantOriginChannel = "app",
): Promise<MobileAckIncidentResult> {
  const cleanKey = incidentKey.trim();
  if (!cleanKey) return { ok: false, error: "缺少事件标识" };
  const nowTs = Date.now();
  const matchesKey = (it: AssistantItem): boolean =>
    Boolean(
      (it.notice &&
        (it.notice.incidentKey === cleanKey || it.notice.dedupKey === cleanKey || it.notice.id === cleanKey)) ||
        it.incidentKey === cleanKey,
    );

  const priorSnap = useAssistant.getState();
  const clearEpochBefore = unreadClearEpoch;
  const resetEpochBefore = threadResetEpoch;
  const priorById = new Map<string, AssistantItem>();
  for (const it of priorSnap.items) {
    if (matchesKey(it)) priorById.set(it.id, { ...it, ...(it.notice ? { notice: { ...it.notice } } : {}) });
  }
  const priorAckedUnreadIds = priorSnap.unread > 0 ? priorSnap.unreadNoticeIds.filter((id) => priorById.has(id)) : [];

  useAssistant.setState((prev) => {
    const nextItems = prev.items.map((it) => {
      if (!matchesKey(it)) return it;
      const patch = { acknowledged: true, acknowledgedAt: nowTs, acknowledgedBy: "Herdr Pocket" };
      return { ...it, ...patch, ...(it.notice ? { notice: { ...it.notice, ...patch } } : {}) };
    });
    return { items: nextItems, ...reconcileMobileUnread(prev, nextItems) };
  });

  if (isMockServer(useSettings.getState().server)) return { ok: true };
  try {
    await api("/v1/assistant/incidents/ack", {
      method: "POST",
      body: { incidentKey: cleanKey, channel },
    });
    return { ok: true };
  } catch (err) {
    if (threadResetEpoch === resetEpochBefore) {
      useAssistant.setState((prev) => {
        const nextItems = prev.items.map((it) => {
          const snap = priorById.get(it.id);
          if (!snap) return it;
          return { ...it, acknowledged: snap.acknowledged, acknowledgedAt: snap.acknowledgedAt, acknowledgedBy: snap.acknowledgedBy, ...(snap.notice ? { notice: { ...snap.notice } } : {}) };
        });
        const baseIds = prev.unread > 0 ? prev.unreadNoticeIds : [];
        const canRestore = unreadClearEpoch === clearEpochBefore && !watching && priorAckedUnreadIds.length > 0;
        const mergedIds = canRestore ? [...baseIds, ...priorAckedUnreadIds] : baseIds;
        return { items: nextItems, ...reconcileAssistantUnreadIds({ prevUnreadIds: mergedIds, prevUnreadCount: mergedIds.length, nextItems, watching }) };
      });
    }
    const rawMsg = err instanceof Error ? err.message : String(err || "确认失败");
    return {
      ok: false,
      error: rawMsg && !rawMsg.includes("/v1/") ? rawMsg : "确认失败，请点击重试",
    };
  }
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
    const syncedTea = normalizeTeaHouseEnabled(r.teaHouseEnabled);
    useAssistant.setState((prev) => ({
      confirm: r.confirm,
      plugins: resolved,
      webhooks: r.webhooks ?? [],
      ...(syncedTea !== undefined ? { teaHouseEnabled: syncedTea } : { teaHouseEnabled: prev.teaHouseEnabled }),
    }));
    return { ...r, plugins: resolved };
  } catch (e) {
    useAssistant.setState({ plugins: prevPlugins, webhooks: prevWebhooks });
    throw e;
  }
}

/** Hydrates assistant settings (including `teaHouseEnabled` and `actionChain*`) directly from `GET /v1/assistant/settings`. */
export async function loadAssistantSettings(): Promise<AssistantSettings | null> {
  const server = useSettings.getState().server;
  if (!server) return null;
  if (isMockServer(server)) {
    const s = mockAssistant.state().settings ?? { confirm: "never" };
    const nextTea = normalizeTeaHouseEnabled(s.teaHouseEnabled) ?? false;
    const nextActionChainEnabled = s.actionChainEnabled === true;
    const nextActionChainBackend = sanitizeDecisionBackendConfig(s.actionChainBackend);
    useAssistant.setState((prev) => {
      const sameBackend = JSON.stringify(prev.actionChainBackend) === JSON.stringify(nextActionChainBackend);
      if (
        prev.teaHouseEnabled === nextTea &&
        prev.settingsHydrated === true &&
        prev.actionChainEnabled === nextActionChainEnabled &&
        sameBackend
      ) {
        return prev;
      }
      return {
        teaHouseEnabled: nextTea,
        settingsHydrated: true,
        actionChainEnabled: nextActionChainEnabled,
        actionChainBackend: sameBackend ? prev.actionChainBackend : nextActionChainBackend,
      };
    });
    return s;
  }
  const startedAppearanceSeq = localAppearanceMutationSeq;
  const startedTeaHouseSeq = localTeaHouseMutationSeq;
  const r = await api<AssistantSettings>("/v1/assistant/settings");
  if (useSettings.getState().server !== server) return null;
  applySyncedAppearanceSettings(r, { fromWs: false, startedAppearanceSeq });
  useAssistant.setState((prev) => {
    const nextConfirm = r.confirm ?? prev.confirm;
    const resolvedPlugins = r.plugins !== undefined ? resolveAssistantPlugins(r.plugins) : prev.plugins;
    const nextPlugins = isSamePlugins(prev.plugins, resolvedPlugins) ? prev.plugins : resolvedPlugins;
    const incomingPluginConfigs = r.pluginConfigs !== undefined ? r.pluginConfigs : prev.pluginConfigs;
    const nextPluginConfigs = isSamePluginConfigs(prev.pluginConfigs, incomingPluginConfigs)
      ? prev.pluginConfigs
      : incomingPluginConfigs;
    const incomingWebhooks = r.webhooks !== undefined ? r.webhooks : prev.webhooks;
    const nextWebhooks = isSameWebhooks(prev.webhooks, incomingWebhooks) ? prev.webhooks : incomingWebhooks;
    const incomingTea = normalizeTeaHouseEnabled(r.teaHouseEnabled);
    const nextTea =
      startedTeaHouseSeq < localTeaHouseMutationSeq
        ? prev.teaHouseEnabled
        : (incomingTea ?? false);
    const nextActionChainEnabled = r.actionChainEnabled === true;
    const nextActionChainBackend = sanitizeDecisionBackendConfig(r.actionChainBackend);
    const sameBackend = JSON.stringify(prev.actionChainBackend) === JSON.stringify(nextActionChainBackend);
    if (
      nextConfirm === prev.confirm &&
      nextPlugins === prev.plugins &&
      nextPluginConfigs === prev.pluginConfigs &&
      nextWebhooks === prev.webhooks &&
      nextTea === prev.teaHouseEnabled &&
      prev.settingsHydrated === true &&
      nextActionChainEnabled === prev.actionChainEnabled &&
      sameBackend
    ) {
      return prev;
    }
    return {
      confirm: nextConfirm,
      plugins: nextPlugins,
      pluginConfigs: nextPluginConfigs,
      webhooks: nextWebhooks,
      teaHouseEnabled: nextTea,
      settingsHydrated: true,
      actionChainEnabled: nextActionChainEnabled,
      actionChainBackend: sameBackend ? prev.actionChainBackend : nextActionChainBackend,
      actionChainHasApiKey: r.actionChainHasApiKey === true,
      actionChainKeyPreview: r.actionChainKeyPreview,
    };
  });
  return r;
}

/** Every assistant surface hydrated on each Mobile relay `welcome` (boot + reconnect), in order. */
export const MOBILE_WELCOME_ASSISTANT_HYDRATION_STEPS = ["thread", "config", "settings"] as const;
export type MobileWelcomeAssistantHydrationStep =
  (typeof MOBILE_WELCOME_ASSISTANT_HYDRATION_STEPS)[number];

export interface MobileWelcomeAssistantHydrationLoaders {
  thread: () => Promise<unknown>;
  config: () => Promise<unknown>;
  settings: () => Promise<unknown>;
}

const DEFAULT_MOBILE_WELCOME_HYDRATION_LOADERS: MobileWelcomeAssistantHydrationLoaders = {
  thread: () => loadAssistant(),
  config: () => import("./assistantConfig").then((m) => m.loadConfig?.()),
  settings: () => loadAssistantSettings(),
};

/**
 * Hydrates the assistant thread, config, and settings immediately on `welcome` (boot + reconnect)
 * regardless of which tab the user landed on, so the post-update onboarding guide, reminders,
 * unread badge, and synced appearance/live-avatar state are ready before clicking the Assistant tab.
 */
export function hydrateMobileAssistantOnWelcome(
  loaders: MobileWelcomeAssistantHydrationLoaders = DEFAULT_MOBILE_WELCOME_HYDRATION_LOADERS,
): MobileWelcomeAssistantHydrationStep[] {
  const started: MobileWelcomeAssistantHydrationStep[] = [];
  for (const step of MOBILE_WELCOME_ASSISTANT_HYDRATION_STEPS) {
    started.push(step);
    try {
      void loaders[step]().catch(() => {});
    } catch {
      // A synchronous loader error must never block the remaining surfaces.
    }
  }
  return started;
}

/** Toggles experimental Tea House (default OFF) and persists across all paired devices via Relay. */
export async function setTeaHouseEnabled(enabled: boolean): Promise<boolean> {
  const before = useAssistant.getState().teaHouseEnabled;
  const server = useSettings.getState().server;
  localTeaHouseMutationSeq += 1;
  liveMutationSeq += 1;
  useAssistant.setState({ teaHouseEnabled: enabled, settingsHydrated: true });
  try {
    if (isMockServer(server)) {
      const updated = mockAssistant.setTeaHouseEnabled(enabled);
      const next = normalizeTeaHouseEnabled(updated.teaHouseEnabled) ?? enabled;
      useAssistant.setState({ teaHouseEnabled: next, settingsHydrated: true });
      return next;
    }
    const r = await api<AssistantSettings>("/v1/assistant/settings", {
      body: { teaHouseEnabled: enabled },
    });
    const next = normalizeTeaHouseEnabled(r.teaHouseEnabled) ?? enabled;
    useAssistant.setState({ teaHouseEnabled: next, settingsHydrated: true });
    return next;
  } catch (e) {
    useAssistant.setState({ teaHouseEnabled: before });
    throw e;
  }
}

export async function updateActionChainSettings(patch: {
  actionChainEnabled?: boolean;
  actionChainBackend?: DecisionBackendConfig | null;
  actionChainApiKey?: string | null;
}): Promise<AssistantSettings> {
  const prevEnabled = useAssistant.getState().actionChainEnabled;
  const prevBackend = useAssistant.getState().actionChainBackend;
  const nextEnabled = typeof patch.actionChainEnabled === "boolean" ? patch.actionChainEnabled : prevEnabled;
  const nextBackend =
    patch.actionChainBackend !== undefined ? sanitizeDecisionBackendConfig(patch.actionChainBackend) : prevBackend;
  useAssistant.setState({
    actionChainEnabled: nextEnabled,
    actionChainBackend: nextBackend,
  });
  try {
    if (isMockServer(useSettings.getState().server)) {
      const saved = mockAssistant.setActionChainSettings(patch);
      useAssistant.setState({
        actionChainEnabled: saved.actionChainEnabled === true,
        actionChainBackend: sanitizeDecisionBackendConfig(saved.actionChainBackend),
        actionChainHasApiKey: saved.actionChainHasApiKey === true,
        actionChainKeyPreview: saved.actionChainKeyPreview,
      });
      return saved;
    }
    const r = await api<AssistantSettings>("/v1/assistant/settings", { body: patch });
    useAssistant.setState({
      actionChainEnabled: r.actionChainEnabled === true,
      actionChainBackend: sanitizeDecisionBackendConfig(r.actionChainBackend),
      actionChainHasApiKey: r.actionChainHasApiKey === true,
      actionChainKeyPreview: r.actionChainKeyPreview,
    });
    return r;
  } catch (e) {
    useAssistant.setState({ actionChainEnabled: prevEnabled, actionChainBackend: prevBackend });
    throw e;
  }
}

export async function probeActionChainBackend(opts: {
  backend: DecisionBackendConfig;
  apiKey?: string;
}): Promise<{ ok: boolean; latencyMs: number; model?: string; error?: string }> {
  if (isMockServer(useSettings.getState().server)) {
    return { ok: true, latencyMs: 128, model: opts.backend.model || "demo-decision" };
  }
  return await api<{ ok: boolean; latencyMs: number; model?: string; error?: string }>(
    "/v1/assistant/action-chain/probe",
    { body: opts },
  );
}

/**
 * Idempotently seeds or heals daily recurring onboarding preset tasks inside Mobile's
 * synced workspace (used for Demo mode and legacy-relay fallback when `/v1/assistant/onboarding/apply`
 * is unavailable). Every seeded preset carries `{ kind: "daily", times: [HH:MM] }` and `triggerAssistant: true`.
 */
export async function applyMobileOnboardingPresets(
  presetIds: readonly string[],
  now: number = Date.now(),
): Promise<{ seededTasks: number; existingPresets: string[] }> {
  const existingTasks = extractWorkspaceTasks(useAssistantWorkspace.getState().entries);
  const plan = planMobilePresetSeedAndHeal(existingTasks, presetIds, now);
  for (const delId of plan.deleteIds) {
    await updateWorkspaceItem(delId, { kind: "task", value: null });
  }
  for (const task of plan.upserts) {
    await updateWorkspaceItem(task.id, { kind: "task", value: task });
  }
  return {
    seededTasks: plan.createdIds.length,
    existingPresets: plan.existingIds,
  };
}

export { api as assistantRequest };

// ---------------------------------------------------------------------------
// 5-Platform Social Account QR Provisioning & Live Status Helpers (Mobile)
// ---------------------------------------------------------------------------

export { SOCIAL_QR_PLATFORMS, type SocialQrPlatform };

export interface MobileSocialProvisionAttemptView extends SocialProvisionAttemptView {
  demoMode?: boolean;
}

export interface MobileSocialPlatformSpec {
  id: SocialQrPlatform;
  kind: AssistantConnectorConfig["kind"];
  name: string;
  tagline: string;
  instruction: string;
  icon: "wechat" | "send-circle-outline" | "qqchat" | "office-building-outline" | "bell-ring-outline";
  idLabel: string;
  idPlaceholder: string;
  secretLabel: string;
  secretPlaceholder: string;
  extraLabel?: string;
  extraPlaceholder?: string;
}

const MOBILE_DEMO_QR_TTL_MS = 5 * 60_000;

export const MOBILE_SOCIAL_PLATFORMS: readonly MobileSocialPlatformSpec[] = [
  {
    id: "wechat",
    kind: "wechat",
    name: "微信",
    tagline: "扫码一键接入，iLink 长轮询私聊收发",
    instruction: "用手机微信扫一扫，确认授权后自动接入私人助理。",
    icon: "wechat",
    idLabel: "iLink 服务地址（可选）",
    idPlaceholder: "https://ilinkai.weixin.qq.com",
    secretLabel: "Bot Token（加密封存）",
    secretPlaceholder: "输入微信机器人 Bot Token",
    extraLabel: "主人微信标识（可选）",
    extraPlaceholder: "留空时用认主口令绑定",
  },
  {
    id: "feishu",
    kind: "feishu",
    name: "飞书 / Lark",
    tagline: "扫码一键初始化机器人，长连接双向收发",
    instruction: "用手机飞书 / Lark 扫一扫，确认创建机器人后自动接入。",
    icon: "send-circle-outline",
    idLabel: "App ID",
    idPlaceholder: "cli_xxxxxxxxxxxxxxxx",
    secretLabel: "App Secret（加密封存）",
    secretPlaceholder: "输入飞书应用 App Secret",
  },
  {
    id: "qq",
    kind: "qq",
    name: "QQ",
    tagline: "扫码一键绑定 QQ 机器人，长连接私聊与群聊",
    instruction: "用手机 QQ 扫一扫，按提示确认创建并绑定机器人后自动接入。",
    icon: "qqchat",
    idLabel: "App ID",
    idPlaceholder: "输入 QQ 开放平台机器人 AppID",
    secretLabel: "App Secret（加密封存）",
    secretPlaceholder: "输入 QQ 机器人 AppSecret",
    extraLabel: "主人 QQ OpenID（可选）",
    extraPlaceholder: "留空时用 6 位配对码绑定",
  },
  {
    id: "wecom",
    kind: "wecom",
    name: "企业微信",
    tagline: "扫码创建智能机器人，长连接同步工作群与私聊",
    instruction: "用企业微信扫一扫，确认创建智能机器人后自动接入。",
    icon: "office-building-outline",
    idLabel: "Bot ID",
    idPlaceholder: "输入企业微信智能机器人 Bot ID",
    secretLabel: "Secret（加密封存）",
    secretPlaceholder: "输入智能机器人 Secret",
  },
  {
    id: "dingtalk",
    kind: "dingtalk",
    name: "钉钉",
    tagline: "扫码初始化机器人，Stream 长连接群内 @ 与私聊",
    instruction: "用手机钉钉扫一扫，确认授权机器人应用后自动接入。",
    icon: "bell-ring-outline",
    idLabel: "Client ID",
    idPlaceholder: "输入钉钉应用 Client ID",
    secretLabel: "Client Secret（加密封存）",
    secretPlaceholder: "输入钉钉应用 Client Secret",
  },
];

export function filterMobileSocialPlatforms(query: string): MobileSocialPlatformSpec[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...MOBILE_SOCIAL_PLATFORMS];
  return MOBILE_SOCIAL_PLATFORMS.filter((item) => {
    const hay = `${item.id} ${item.name} ${item.tagline}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function shouldShowMobileSocialSection(
  tab: "all" | "social" | "themes" | "plugins" | "installed" | "sources",
  filteredCount: number,
): boolean {
  if (tab === "social") return true;
  return tab === "all" && filteredCount > 0;
}

export function brandForMobileConnector(c: AssistantConnectorConfig): SocialQrPlatform | null {
  const ep = (c.endpoint ?? "").toLowerCase();
  const lbl = (c.label ?? "").toLowerCase();
  if (c.kind === "wecom" || ep.startsWith("wecom://") || lbl.includes("企业微信")) return "wecom";
  if (c.kind === "dingtalk" || ep.startsWith("dingtalk://") || lbl.includes("钉钉")) return "dingtalk";
  if (c.kind === "wechat") return "wechat";
  if (c.kind === "feishu") return "feishu";
  if (c.kind === "qq") return "qq";
  return null;
}

export function formatMobileSocialLiveState(c: AssistantConnectorConfig): {
  label: string;
  tone: "good" | "soft" | "plain";
} {
  if (!c.enabled || c.liveState === "paused") return { label: "已暂停", tone: "plain" };
  const brand = brandForMobileConnector(c);
  switch (c.liveState) {
    case "connected":
      if (c.ownerPaired === false) {
        return { label: "待认主", tone: "soft" };
      }
      return { label: brand === "wechat" ? "长轮询在线" : "长连接在线", tone: "good" };
    case "needs_pairing":
      return { label: "待认主", tone: "soft" };
    case "expired":
      return { label: "已过期需重扫", tone: "plain" };
    case "needs_credentials":
      return { label: "需补全密钥", tone: "plain" };
    case "connecting":
    case "reconnecting":
      return { label: "连接中", tone: "soft" };
    case "failed":
      return { label: "连接异常", tone: "plain" };
    default:
      // Never falsely render green "已启用" for a managed 5-IM connector without an active liveState.
      return brand ? { label: "需重新扫码", tone: "plain" } : { label: "已启用", tone: "good" };
  }
}

const mobileDemoQrAttempts = new Map<string, MobileSocialProvisionAttemptView>();

export async function startSocialProvision(
  platform: SocialQrPlatform,
): Promise<MobileSocialProvisionAttemptView> {
  if (isMockServer(useSettings.getState().server)) {
    const spec = MOBILE_SOCIAL_PLATFORMS.find((p) => p.id === platform) ?? MOBILE_SOCIAL_PLATFORMS[0]!;
    const now = Date.now();
    const id = `sp_demo_${Math.random().toString(36).slice(2, 10)}`;
    const view: MobileSocialProvisionAttemptView = {
      id,
      platform,
      status: "pending",
      qrUrl: `https://pocket.example.com/qr-connect/${platform}?session=${id}`,
      instruction: spec.instruction,
      statusText: "演示模式：二维码已生成，点击下方按钮即可模拟扫码完成",
      createdAt: now,
      expiresAt: now + MOBILE_DEMO_QR_TTL_MS,
      demoMode: true,
    };
    mobileDemoQrAttempts.set(id, view);
    return view;
  }
  return await api<MobileSocialProvisionAttemptView>("/v1/assistant/social/provision/start", {
    body: { platform },
  });
}

export async function pollSocialProvision(id: string): Promise<MobileSocialProvisionAttemptView> {
  if (isMockServer(useSettings.getState().server)) {
    const cur = mobileDemoQrAttempts.get(id);
    if (!cur) throw new Error("扫码会话不存在或已过期");
    return { ...cur };
  }
  return await api<MobileSocialProvisionAttemptView>(
    `/v1/assistant/social/provision/${encodeURIComponent(id)}`,
  );
}

export async function cancelSocialProvision(id: string): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mobileDemoQrAttempts.delete(id);
    return;
  }
  await api(`/v1/assistant/social/provision/${encodeURIComponent(id)}/cancel`, { body: {} }).catch(() => {});
}

export async function completeDemoSocialProvision(
  id: string,
): Promise<MobileSocialProvisionAttemptView | null> {
  const cur = mobileDemoQrAttempts.get(id);
  if (!cur) return null;
  const spec = MOBILE_SOCIAL_PLATFORMS.find((p) => p.id === cur.platform) ?? MOBILE_SOCIAL_PLATFORMS[0]!;
  const prev = useAssistantConfig.getState().config;
  const connId = `conn_${cur.platform}_${Math.random().toString(36).slice(2, 10)}`;
  const nextConn: AssistantConnectorConfig = {
    id: connId,
    kind: spec.kind,
    role: "im",
    label: spec.name,
    enabled: true,
    endpoint:
      cur.platform === "wechat"
        ? "https://ilinkai.weixin.qq.com/"
        : `${cur.platform}://bot/${cur.platform}_demo`,
    accountHint: `${cur.platform}_demo`,
    ownerPaired: true,
    liveState: "connected",
    note: `${spec.name}扫码接入 · 双向收发`,
    lastTestedAt: Date.now(),
    lastTestOk: true,
    lastTestMessage: "扫码快速接入成功",
  };
  if (prev) {
    await changeConfig({ connectors: [...(prev.connectors ?? []), nextConn] });
  }
  const done: MobileSocialProvisionAttemptView = {
    ...cur,
    status: "connected",
    statusText: `已成功接入「${spec.name}」`,
    connectorId: connId,
    connectorLabel: spec.name,
  };
  mobileDemoQrAttempts.set(id, done);
  return done;
}

export async function testSocialConnector(connector: {
  id?: string;
  kind: string;
  label?: string;
  endpoint?: string;
}): Promise<AssistantConnectorTestResult> {
  if (isMockServer(useSettings.getState().server)) {
    return { ok: true, message: "本地演示模式：通道连通正常", testedAt: Date.now() };
  }
  return await api<AssistantConnectorTestResult>("/v1/assistant/connectors/test", {
    body: connector,
  });
}

export type MobileSocialManualConnectInput =
  | { platform: "feishu"; appId: string; appSecret: string; region: "feishu" | "lark"; label?: string; connectorId?: string }
  | { platform: "qq"; appId: string; appSecret: string; ownerOpenId?: string; label?: string; connectorId?: string }
  | { platform: "wechat"; botToken: string; baseUrl?: string; ownerIlinkId?: string; label?: string; connectorId?: string }
  | { platform: "wecom"; botId: string; secret: string; wsUrl?: string; label?: string; connectorId?: string }
  | { platform: "dingtalk"; clientId: string; clientSecret: string; label?: string; connectorId?: string };

export async function connectSocialManual(
  input: MobileSocialManualConnectInput,
): Promise<{ config: AssistantConfigView; connector: AssistantConnectorConfig }> {
  if (isMockServer(useSettings.getState().server)) {
    const spec = MOBILE_SOCIAL_PLATFORMS.find((p) => p.id === input.platform) ?? MOBILE_SOCIAL_PLATFORMS[0]!;
    const id = input.connectorId || `conn_${input.platform}_${Math.random().toString(36).slice(2, 10)}`;
    const hint =
      input.platform === "feishu" || input.platform === "qq"
        ? input.appId.trim()
        : input.platform === "wecom"
          ? input.botId.trim()
          : input.platform === "dingtalk"
            ? input.clientId.trim()
            : input.ownerIlinkId?.trim() || "wechat-bot";
    const ownerPaired =
      input.platform === "qq"
        ? Boolean(input.ownerOpenId?.trim())
        : input.platform === "wechat"
          ? Boolean(input.ownerIlinkId?.trim())
          : false;
    const nextConn: AssistantConnectorConfig = {
      id,
      kind: spec.kind,
      role: "im",
      label: input.label?.trim() || spec.name,
      enabled: true,
      ...(input.platform === "feishu" ? { region: input.region } : {}),
      endpoint:
        input.platform === "wechat"
          ? input.baseUrl?.trim() || "https://ilinkai.weixin.qq.com/"
          : `${input.platform}://bot/${hint}`,
      accountHint: hint,
      ownerPaired,
      ...(!ownerPaired ? { pairingCode: "HP-DEMO42" } : {}),
      liveState: ownerPaired ? "connected" : "needs_pairing",
      note: `${spec.name}机器人 · 双向收发（演示模式）`,
    };
    const prev = useAssistantConfig.getState().config;
    const prevList = prev?.connectors ?? [];
    const nextList = prevList.some((c) => c.id === id)
      ? prevList.map((c) => (c.id === id ? nextConn : c))
      : [...prevList, nextConn];
    const nextCfg = await changeConfig({ connectors: nextList });
    return { config: nextCfg, connector: nextConn };
  }
  const res = await api<{ config: AssistantConfigView; connector: AssistantConnectorConfig }>(
    "/v1/assistant/social/connect",
    { body: input },
  );
  useAssistantConfig.setState({ config: res.config, configError: null, configStale: false });
  void loadConfig();
  return res;
}

function evaluateMobileMockPluginHealth(
  pluginId: string,
  view: AssistantPluginConfigView,
): AssistantPluginHealth {
  const meta = getOfficialAssistantPluginMeta(pluginId);
  if (!meta) return { ok: false, state: "error", message: `未找到插件：${pluginId}` };
  for (const field of (meta.configFields ?? []).filter((f) => f.required)) {
    if (field.type === "secret") {
      if (view.secrets?.[field.key]?.set !== true) {
        return { ok: false, state: "needs_config", message: `待填写「${field.label}」` };
      }
    } else {
      const val = view.values?.[field.key];
      if (val === undefined || val === null || String(val).trim() === "") {
        return { ok: false, state: "needs_config", message: `待填写「${field.label}」` };
      }
    }
  }
  return { ok: true, state: "ready", message: "参数检查通过（演示环境就绪）" };
}

export async function loadMobilePluginConfigs(): Promise<{
  configs: Record<string, AssistantPluginConfigView>;
  health: Record<string, AssistantPluginHealth>;
}> {
  const server = useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const configs = useAssistant.getState().pluginConfigs;
    const health: Record<string, AssistantPluginHealth> = {};
    for (const [id, view] of Object.entries(configs)) {
      health[id] = view.health ?? evaluateMobileMockPluginHealth(id, view);
    }
    return { configs, health };
  }
  const res = await api<{
    configs: Record<string, AssistantPluginConfigView>;
    health: Record<string, AssistantPluginHealth>;
  }>("/v1/assistant/plugins/configs");
  const merged: Record<string, AssistantPluginConfigView> = {};
  const allIds = new Set([...Object.keys(res.configs), ...Object.keys(res.health)]);
  for (const id of allIds) {
    const base = res.configs[id] ?? { values: {}, secrets: {} };
    merged[id] = { ...base, ...(res.health[id] ? { health: res.health[id] } : {}) };
  }
  useAssistant.setState({ pluginConfigs: merged });
  return res;
}

export async function saveMobilePluginConfig(
  pluginId: string,
  patch: AssistantPluginConfigPatch,
): Promise<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }> {
  const server = useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const prev = useAssistant.getState().pluginConfigs[pluginId] ?? { values: {}, secrets: {} };
    const nextValues: Record<string, string | number | boolean> = { ...prev.values };
    for (const [k, v] of Object.entries(patch.values ?? {})) {
      if (v === null || v === "") delete nextValues[k];
      else nextValues[k] = v;
    }
    const nextSecrets = { ...prev.secrets };
    for (const [k, raw] of Object.entries(patch.secrets ?? {})) {
      if (raw === null || raw === "") nextSecrets[k] = { set: false, hint: null };
      else if (typeof raw === "string" && raw.trim()) {
        const clean = raw.trim();
        nextSecrets[k] = { set: true, hint: clean.length >= 4 ? clean.slice(-4) : null };
      }
    }
    const draftView: AssistantPluginConfigView = {
      values: nextValues,
      secrets: nextSecrets,
      updatedAt: Date.now(),
    };
    const health = evaluateMobileMockPluginHealth(pluginId, draftView);
    const saved: AssistantPluginConfigView = { ...draftView, health };
    useAssistant.setState((st) => ({
      pluginConfigs: { ...st.pluginConfigs, [pluginId]: saved },
    }));
    return { config: saved, health };
  }
  const res = await api<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }>(
    `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/config`,
    { body: patch },
  );
  useAssistant.setState((st) => ({
    pluginConfigs: { ...st.pluginConfigs, [pluginId]: res.config },
  }));
  return res;
}

export async function testMobilePluginConfig(
  pluginId: string,
  draft?: { values?: Record<string, string | number | boolean>; secrets?: Record<string, string> },
): Promise<AssistantPluginHealth> {
  const server = useSettings.getState().server;
  if (!server || isMockServer(server)) {
    const saved = useAssistant.getState().pluginConfigs[pluginId] ?? { values: {}, secrets: {} };
    const mergedSecrets = { ...saved.secrets };
    for (const [k, raw] of Object.entries(draft?.secrets ?? {})) {
      if (raw.trim()) mergedSecrets[k] = { set: true, hint: raw.trim().slice(-4) };
    }
    return evaluateMobileMockPluginHealth(pluginId, {
      values: { ...saved.values, ...(draft?.values ?? {}) },
      secrets: mergedSecrets,
    });
  }
  return api<AssistantPluginHealth>(
    `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/test`,
    { body: draft ?? {} },
  );
}
