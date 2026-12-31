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
import { ALL_ASSISTANT_PLUGIN_IDS, FAILED_ASSISTANT_ITEM_PREFIX, LEGACY_ASSISTANT_RETRY_VERIFY_ERROR, LEGACY_ASSISTANT_STOP_CONFLICT_MESSAGE, LEGACY_ASSISTANT_STOP_UNCONFIRMED_ERROR, OPTIMISTIC_ASSISTANT_ITEM_PREFIX, SDK_ASSISTANT_PLUGIN_IDS, SOCIAL_QR_PLATFORMS, areAssistantImagesIdentical, buildAssistantImageSignature, buildAssistantOptimisticPreviewAttachments, buildAssistantStopRequestBody, collectMissedSnapshotUnreadNotices, createAssistantClientMessageId, didNoticeUpgradeToActionable, formatScopedAssistantStopResponse, getOfficialAssistantPluginMeta, isAssistantChatItem, isLiveAvatarId, isLocalAssistantPseudoItemId, isSameUnreadNoticeIds, matchPendingAssistantSend, normalizeAssistantSendCapabilities, normalizeAssistantViewerPlatform, normalizeLiveAvatarRigConfig, normalizeStatusIndicatorSkin, normalizeSyncedAgentIconThemeId, normalizeSyncedAssistantCustomName, normalizeSyncedAvatarId, normalizeTeaHouseEnabled, preserveConfirmedNoticeAck, reconcileAssistantUnreadIds, resolveAssistantStopTarget, resolveEffectiveAssistantMaxTextChars, rollbackFailedIncidentAckItems, runBoundedLegacyAssistantStop, sanitizeDecisionBackendConfig, syncIncidentAckAcrossItems, validateAssistantUserText, verifyLegacyAssistantRetryDelivered, type AssistantConfigView, type AssistantConfirm, type AssistantConnectorConfig, type AssistantConnectorTestResult, type AssistantImageUploadInput, type AssistantItem, type AssistantItemAttachment, type AssistantOriginChannel, type AssistantPluginConfigPatch, type AssistantPluginConfigView, type AssistantPluginHealth, type AssistantPluginId, type CoreAssistantPluginId, type SdkAssistantPluginId, type AssistantSendCapabilities, type AssistantSettings, type ActionChainProbeRequest, type ActionChainProbeResult, type AssistantSourceDeviceHint, type AssistantState, type AssistantStopResponse, type AssistantWebhookTool, type DecisionBackendConfig, type LiveAvatarRigConfigV1, type Reminder, type ServerFrame, type SocialProvisionAttemptView, type SocialQrPlatform, type StatusIndicatorSkin } from "@herdr-pocket/protocol";
import { applyMobileConnectorReadyToItems, pruneMobileConnectorReadyByActiveKinds, publishMobileConnectorReadyEvent, resetMobileConnectorReadyState } from "./connectorSetupClient";
import { normalizeAssistantItemSetupCard, readMobilePluginSetupCard } from "./mobilePluginSetupClient";
import { nextAssistantDraftAfterSend } from "./almaMobile";
import { clearMobileAssistantAttachmentCache, stripWarmAttachmentPreviewUrls, syncMobileAssistantAttachmentScope } from "./assistantAttachments";
import { clearMobileAssistantStateEtag, consumeOwnedMobileAssistantLoadError, fetchMobileAssistantStateConditional, recordMobileAssistantLoadError } from "./mobileAssistantEtag";
import type { Attachment } from "./attach";
import { resolveMobileCompanionCharacter } from "./mobileCompanion";
import { safeAsyncStorage, useSettings } from "./store";
import { loadToken } from "./auth";
import { isMockServer } from "./mockFlag";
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
import {
  MOBILE_SOCIAL_PLATFORMS,
  brandForMobileConnector,
  filterMobileSocialPlatforms,
  formatMobileSocialLiveState,
  shouldShowMobileSocialSection,
  type MobileSocialPlatformSpec,
} from "./mobileSocialPlatforms";
export {
  MOBILE_SOCIAL_PLATFORMS,
  brandForMobileConnector,
  filterMobileSocialPlatforms,
  formatMobileSocialLiveState,
  shouldShowMobileSocialSection,
  type MobileSocialPlatformSpec,
};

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
  actionChainInheritedFromAssistant?: boolean;
  loaded: boolean;
  error: string | null;
  /** Visible actionable unacknowledged notice IDs contributing to `unread`. */
  unreadNoticeIds: readonly string[];
  /** Things the assistant brought up on its own while its screen was not in view. */
  unread: number;
}

function chainSettings(s?: AssistantSettings, prev?: AssistantStore) {
  const backend = sanitizeDecisionBackendConfig(s?.actionChainBackend);
  const same = prev && JSON.stringify(prev.actionChainBackend) === JSON.stringify(backend);
  const next = {
    actionChainEnabled: s?.actionChainEnabled === true,
    actionChainBackend: same ? prev.actionChainBackend : backend,
    actionChainHasApiKey: s?.actionChainHasApiKey === true,
    actionChainKeyPreview: s?.actionChainKeyPreview,
    actionChainInheritedFromAssistant: s?.actionChainInheritedFromAssistant === true,
  };
  return prev && (Object.keys(next) as (keyof typeof next)[]).every(k => next[k] === prev[k]) ? null : next;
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
 * Isolated composer draft store scoped strictly by `(mode, server, deviceId, assistant, session)`
 * so typing in the Assistant input NEVER re-renders `AssistantScreen` or its `FlatList` message rows,
 * preserves unsent drafts + pictures across same-identity reconnects and segment switches,
 * and NEVER leaks drafts or pictures across accounts or demo/live mode boundaries.
 */
interface AssistantDraftSlot { draft: string; pictures: Attachment[]; editSeq: number; retryClientMessageId: string | null; }
interface AssistantDraftStore {
  draft: string;
  pictures: Attachment[];
  scopeKey: string | null;
  editSeq: number;
  retryClientMessageId: string | null;
  setDraft: (text: string) => void;
  setPictures: (next: Attachment[] | ((prev: Attachment[]) => Attachment[])) => void;
  clearPictures: () => void;
  clearDraft: () => void;
  applySendResult: (sentText: string, sent: boolean) => void;
  beginSend: (submittedText: string, submittedPics: readonly Attachment[]) => { scopeKey: string | null; clearedEditSeq: number; clientMessageId: string };
  restoreFailedSend: (params: { scopeKey: string | null; clearedEditSeq: number; draft: string; pictures: readonly Attachment[]; clientMessageId: string }) => "restored_active" | "restored_dormant" | "edited";
  clearRetryDraftIfDelivered: (clientMessageId: string) => void;
  discardScope: (server: string | null | undefined, deviceId: string | null | undefined, assistantSlot?: string, sessionSlot?: string) => void;
  syncScope: (server: string | null | undefined, deviceId: string | null | undefined, assistantSlot?: string, sessionSlot?: string) => void;
}

export const useAssistantDraft = create<AssistantDraftStore>()((set, get) => {
  const MAX_DRAFT_SCOPES = 16;
  const slots = new Map<string, AssistantDraftSlot>();
  const resolveScopeKey = (server: string | null | undefined, deviceId: string | null | undefined, assistantSlot = "default", sessionSlot = "main"): string | null => {
    const cleanServer = typeof server === "string" ? server.trim() : "";
    if (!cleanServer) return null;
    const mode = isMockServer(cleanServer) ? "demo" : "live";
    const cleanDevice = typeof deviceId === "string" ? deviceId.trim() : "";
    return `${mode}\0${cleanServer}\0${cleanDevice}\0${assistantSlot}\0${sessionSlot}`;
  };
  const currentActiveScope = (): string | null => {
    const { server, deviceId } = useSettings.getState();
    return resolveScopeKey(server, deviceId);
  };
  const writeSlot = (key: string | null, entry: AssistantDraftSlot) => {
    if (!key) return;
    if (!entry.draft && entry.pictures.length === 0 && !entry.retryClientMessageId && entry.editSeq === 0) { slots.delete(key); return; }
    slots.delete(key);
    slots.set(key, { draft: entry.draft, pictures: [...entry.pictures], editSeq: entry.editSeq, retryClientMessageId: entry.retryClientMessageId });
    while (slots.size > MAX_DRAFT_SCOPES) {
      const oldest = slots.keys().next().value;
      if (oldest !== undefined) slots.delete(oldest); else break;
    }
  };
  const readBaseForScope = (key: string): AssistantDraftSlot => {
    const cur = get();
    if (cur.scopeKey === key) return { draft: cur.draft, pictures: cur.pictures, editSeq: cur.editSeq, retryClientMessageId: cur.retryClientMessageId };
    const saved = slots.get(key);
    return saved ? { draft: saved.draft, pictures: [...saved.pictures], editSeq: saved.editSeq, retryClientMessageId: saved.retryClientMessageId } : { draft: "", pictures: [], editSeq: 0, retryClientMessageId: null };
  };
  const initialScopeKey = currentActiveScope();
  return {
    draft: "", pictures: [], scopeKey: initialScopeKey, editSeq: 0, retryClientMessageId: null,
    setDraft: (text) => {
      const key = currentActiveScope();
      if (!key) { set({ draft: "", pictures: [], scopeKey: null, editSeq: 0, retryClientMessageId: null }); return; }
      const base = readBaseForScope(key);
      const next: AssistantDraftSlot = { draft: text, pictures: base.pictures, editSeq: base.editSeq + 1, retryClientMessageId: null };
      writeSlot(key, next); set({ ...next, scopeKey: key });
    },
    setPictures: (updater) => {
      const key = currentActiveScope();
      if (!key) { set({ draft: "", pictures: [], scopeKey: null, editSeq: 0, retryClientMessageId: null }); return; }
      const base = readBaseForScope(key);
      const nextPictures = typeof updater === "function" ? updater(base.pictures) : updater;
      const next: AssistantDraftSlot = { draft: base.draft, pictures: nextPictures, editSeq: base.editSeq + 1, retryClientMessageId: null };
      writeSlot(key, next); set({ ...next, scopeKey: key });
    },
    clearPictures: () => {
      const key = currentActiveScope();
      if (!key) { set({ draft: "", pictures: [], scopeKey: null, editSeq: 0, retryClientMessageId: null }); return; }
      const base = readBaseForScope(key);
      const next: AssistantDraftSlot = { draft: base.draft, pictures: [], editSeq: base.editSeq + 1, retryClientMessageId: null };
      writeSlot(key, next); set({ ...next, scopeKey: key });
    },
    clearDraft: () => {
      const key = currentActiveScope();
      if (key) slots.delete(key);
      set({ draft: "", pictures: [], scopeKey: key, editSeq: get().editSeq + 1, retryClientMessageId: null });
    },
    applySendResult: (sentText, sent) => {
      const key = currentActiveScope();
      if (!key) { set({ draft: "", pictures: [], scopeKey: null, editSeq: 0, retryClientMessageId: null }); return; }
      const base = readBaseForScope(key);
      const nextDraft = nextAssistantDraftAfterSend(base.draft, sentText, sent);
      const cur = get();
      if (cur.scopeKey === key && nextDraft === base.draft) return;
      const next: AssistantDraftSlot = { draft: nextDraft, pictures: base.pictures, editSeq: base.editSeq + 1, retryClientMessageId: null };
      writeSlot(key, next); set({ ...next, scopeKey: key });
    },
    beginSend: (submittedText, submittedPics) => {
      const key = currentActiveScope();
      if (!key) return { scopeKey: null, clearedEditSeq: 0, clientMessageId: createAssistantClientMessageId("mmsg") };
      const base = readBaseForScope(key);
      const samePics = base.pictures.length === submittedPics.length && base.pictures.every((p, i) => p.name === submittedPics[i]?.name && p.mime === submittedPics[i]?.mime && p.data === submittedPics[i]?.data);
      const reuseCid = base.retryClientMessageId && base.draft === submittedText && samePics ? base.retryClientMessageId : null;
      const clientMessageId = reuseCid ?? createAssistantClientMessageId("mmsg");
      const nextDraft = nextAssistantDraftAfterSend(base.draft, submittedText, true);
      const clearedEditSeq = base.editSeq + 1;
      const next: AssistantDraftSlot = { draft: nextDraft, pictures: submittedPics.length > 0 ? [] : base.pictures, editSeq: clearedEditSeq, retryClientMessageId: null };
      writeSlot(key, next); set({ ...next, scopeKey: key });
      return { scopeKey: key, clearedEditSeq, clientMessageId };
    },
    restoreFailedSend: ({ scopeKey: targetKey, clearedEditSeq, draft: prevDraft, pictures: prevPics, clientMessageId }) => {
      if (!targetKey) return "edited";
      const cur = get();
      if (cur.scopeKey === targetKey) {
        if (cur.editSeq !== clearedEditSeq || cur.draft !== "" || cur.pictures.length !== 0) return "edited";
        const next: AssistantDraftSlot = { draft: prevDraft, pictures: [...prevPics], editSeq: cur.editSeq + 1, retryClientMessageId: clientMessageId };
        writeSlot(targetKey, next); set({ ...next, scopeKey: targetKey });
        return "restored_active";
      }
      const saved = slots.get(targetKey);
      if (saved && (saved.editSeq !== clearedEditSeq || saved.draft !== "" || saved.pictures.length !== 0)) return "edited";
      writeSlot(targetKey, { draft: prevDraft, pictures: [...prevPics], editSeq: clearedEditSeq + 1, retryClientMessageId: clientMessageId });
      return "restored_dormant";
    },
    clearRetryDraftIfDelivered: (clientMessageId) => {
      const cid = clientMessageId.trim();
      if (!cid) return;
      const cur = get();
      if (cur.retryClientMessageId === cid) {
        const next: AssistantDraftSlot = { draft: "", pictures: [], editSeq: cur.editSeq + 1, retryClientMessageId: null };
        if (cur.scopeKey) writeSlot(cur.scopeKey, next);
        set({ ...next, scopeKey: cur.scopeKey });
      }
      for (const [k, slot] of slots) {
        if (slot.retryClientMessageId === cid) slots.delete(k);
      }
    },
    discardScope: (server, deviceId, assistantSlot, sessionSlot) => {
      const k = resolveScopeKey(server, deviceId, assistantSlot, sessionSlot);
      if (k) slots.delete(k);
      const cur = get();
      if (k && cur.scopeKey === k) set({ draft: "", pictures: [], scopeKey: k, editSeq: cur.editSeq + 1, retryClientMessageId: null });
    },
    syncScope: (server, deviceId, assistantSlot, sessionSlot) => {
      const nextKey = resolveScopeKey(server, deviceId, assistantSlot, sessionSlot);
      const cur = get();
      if (cur.scopeKey === nextKey) return;
      if (cur.scopeKey) writeSlot(cur.scopeKey, { draft: cur.draft, pictures: cur.pictures, editSeq: cur.editSeq, retryClientMessageId: cur.retryClientMessageId });
      const restored = nextKey ? slots.get(nextKey) : undefined;
      set({
        scopeKey: nextKey,
        draft: restored?.draft ?? "",
        pictures: restored?.pictures ? [...restored.pictures] : [],
        editSeq: restored?.editSeq ?? 0,
        retryClientMessageId: restored?.retryClientMessageId ?? null,
      });
    },
  };
});

const OPTIMISTIC_ITEM_PREFIX = OPTIMISTIC_ASSISTANT_ITEM_PREFIX;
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
  deviceId?: string | null;
  epoch: number;
  clientMessageId: string;
  text: string;
  attachmentCount: number;
  attachmentNames?: readonly string[];
  baselineUserIds: ReadonlySet<string>;
  reconciled: boolean;
  stopped?: boolean;
}
interface RetainedMobileFailedSend { id: string; server: string; deviceId?: string | null; epoch: number; item: AssistantItem; images?: AssistantImageUploadInput[]; baselineUserIds: ReadonlySet<string>; }
const retainedFailedSends = new Map<string, RetainedMobileFailedSend>();
let lastRolledBackRetry: { server: string; deviceId?: string | null; epoch: number; clientMessageId: string; text: string; imageSig: string; images?: readonly AssistantImageUploadInput[]; baselineUserIds: ReadonlySet<string> } | null = null;
let serverSendCapabilities: { server: string; caps: Required<AssistantSendCapabilities> } | null = null;
let pendingLegacyStop: { server: string; epoch: number; controller: AbortController } | null = null;
const clearPendingLegacyStop = () => { if (!pendingLegacyStop) return; const c = pendingLegacyStop.controller; pendingLegacyStop = null; c.abort(); };
export function getActiveAssistantMaxTextChars(): number {
  const server = useSettings.getState().server;
  return resolveEffectiveAssistantMaxTextChars(server && serverSendCapabilities?.server === server ? serverSendCapabilities.caps : null, Boolean(server && isMockServer(server)));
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
  serverSendCapabilities = null;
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
  return item.role === "user" && isLocalAssistantPseudoItemId(item.id);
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
    if (!entry.reconciled && !entry.stopped && entry.server === server && entry.epoch === epoch) return true;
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
  if (typeof pendingLegacyStop !== "undefined" && pendingLegacyStop && pendingLegacyStop.server === server && pendingLegacyStop.epoch === epoch) {
    return { busy: true, busyLabel: "正在停止上一轮…" };
  }
  const optimisticPending = hasActiveUnreconciledSend(server, epoch) || hasActiveOptimisticBusyLatch(server, epoch, ready);
  const busy = serverBusy || optimisticPending;
  const busyLabel = serverBusy
    ? (serverBusyLabel ?? DEFAULT_OPTIMISTIC_BUSY_LABEL)
    : optimisticPending
      ? DEFAULT_OPTIMISTIC_BUSY_LABEL
      : null;
  return { busy, busyLabel };
}

function findMatchingPendingSend(canonical: AssistantItem, server: string | null, epoch: number): PendingOptimisticSend | null {
  if (typeof matchPendingAssistantSend !== "function") return null;
  return matchPendingAssistantSend(canonical, pendingOptimisticSends.values(), { server, epoch, deviceId: useSettings.getState().deviceId }, isLocalAssistantPseudoItemId);
}
function reconcileDeliveredMobileClientId(canonical: AssistantItem, server: string | null, epoch: number): void {
  const cid = canonical.role === "user" && !isLocalAssistantPseudoItemId(canonical.id) ? canonical.clientMessageId?.trim() : undefined;
  if (!cid) return;
  if (lastRolledBackRetry?.clientMessageId === cid && lastRolledBackRetry.server === server && lastRolledBackRetry.epoch === epoch) lastRolledBackRetry = null;
  useAssistantDraft.getState().clearRetryDraftIfDelivered(cid);
  for (const [id, rec] of retainedFailedSends) { if (rec.item.clientMessageId === cid && rec.server === server && rec.epoch === epoch) retainedFailedSends.delete(id); }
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
  snapshotAddedItems?: readonly AssistantItem[],
) {
  return reconcileAssistantUnreadIds({ prevUnreadIds: prev.unreadNoticeIds, prevUnreadCount: prev.unread, nextItems, incomingItem, isNewIncoming, snapshotAddedItems, watching, isReset });
}

export function resetAssistantThreadFences(mode: "server-switch" | "reset-clear" | "remote-reset"): void {
  const activeServer = useSettings.getState().server;
  threadResetEpoch += 1;
  unreadClearEpoch += 1;
  pendingOptimisticSends.clear();
  retainedFailedSends.clear();
  lastRolledBackRetry = null;
  if (mode === "server-switch") serverSendCapabilities = null;
  clearPendingLegacyStop();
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
useAssistantDraft.getState().syncScope(lastObservedServer, lastObservedDeviceId);
useSettings.subscribe(() => {
  const { server: nextServer, deviceId: nextDeviceId } = useSettings.getState();
  if (nextServer !== lastObservedServer || nextDeviceId !== lastObservedDeviceId) {
    const serverChanged = nextServer !== lastObservedServer;
    lastObservedServer = nextServer; lastObservedDeviceId = nextDeviceId;
    syncMobileAssistantAttachmentScope(nextServer, nextDeviceId);
    useAssistantDraft.getState().syncScope(nextServer, nextDeviceId);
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

let mockAssistantBound = false;
async function getMockAssistant() {
  const { mockAssistant } = await import("./mock");
  if (!mockAssistantBound) {
    mockAssistantBound = true;
    mockAssistant.bind({
      upsert: (item) => { if (isMockServer(useSettings.getState().server)) upsertItem(item); },
      busy: (busy, label) => {
        const activeServer = useSettings.getState().server;
        if (!isMockServer(activeServer)) return;
        serverBusy = busy; serverBusyLabel = busy ? (label ?? null) : null; serverBusyMutationSeq = ++liveMutationSeq;
        if (busy || !hasActiveUnreconciledSend(activeServer, threadResetEpoch)) optimisticBusyLatch = null;
        useAssistant.setState(computeEffectiveBusyState(activeServer, threadResetEpoch));
      },
      reset: (s) => { if (isMockServer(useSettings.getState().server)) applyAssistantState(s); },
    });
  }
  return mockAssistant;
}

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
    (await getMockAssistant()).setAppearanceSettings(body);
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

  if (activeServer && typeof serverSendCapabilities !== "undefined" && typeof normalizeAssistantSendCapabilities === "function") {
    serverSendCapabilities = { server: activeServer, caps: normalizeAssistantSendCapabilities(s.sendCapabilities) };
  }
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
      if (matched) { matched.reconciled = true; if (typeof bindCanonicalRenderKey === "function") bindCanonicalRenderKey(srv.id, matched.optId); }
      if (typeof reconcileDeliveredMobileClientId === "function") reconcileDeliveredMobileClientId(srv, activeServer, epochAtApply);
    }

    const mergedById = new Map<string, AssistantItem>();
    for (const srv of serverItems) {
      const existing = prevById.get(srv.id);
      mergedById.set(srv.id, existing && isSameAssistantItem(existing, srv) ? existing : srv);
      if (srv.acknowledged === true || srv.notice?.acknowledged === true) itemMutationSeqById.set(srv.id, ++liveMutationSeq);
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

    // Preserve still-unreconciled optimistic user bubbles and retained failed items for current scope.
    const activeDevId = useSettings.getState().deviceId;
    for (const prevItem of prev.items) {
      if (!isOptimisticAssistantItem(prevItem)) continue;
      const entry = pendingOptimisticSends.get(prevItem.id);
      if (entry && !entry.reconciled && entry.epoch === epochAtApply && entry.server === activeServer) mergedById.set(prevItem.id, prevItem);
    }
    if (typeof retainedFailedSends !== "undefined") {
      for (const rec of retainedFailedSends.values()) {
        if (rec.epoch === epochAtApply && rec.server === activeServer && rec.deviceId === activeDevId) mergedById.set(rec.id, rec.item);
      }
    }

    let capped = capAssistantItems([...mergedById.values()]);
    for (const srv of serverItems) {
      if (srv.acknowledged === true || srv.notice?.acknowledged === true) {
        capped = syncIncidentAckAcrossItems(capped, srv, (id) => itemMutationSeqById.set(id, ++liveMutationSeq));
      }
    }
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
    const chain = chainSettings(s.settings, prev);
    const unreadPatch = reconcileMobileUnread(prev, nextItems, undefined, undefined, false, collectMissedSnapshotUnreadNotices(prev.items, serverItems, prev.loaded));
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
      !chain &&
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
      ...chain,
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
    if (typeof reconcileDeliveredMobileClientId === "function") reconcileDeliveredMobileClientId(item, activeServer, epochNow);
  }
  let updatedItemsForWarmSave: AssistantItem[] | null = null;
  useAssistant.setState((s) => {
    const failedPrefix = typeof FAILED_ASSISTANT_ITEM_PREFIX === "string" ? FAILED_ASSISTANT_ITEM_PREFIX : "failed-u-";
    const cleanedItems = item.clientMessageId ? s.items.filter((x) => !(x.id.startsWith(failedPrefix) && x.clientMessageId === item.clientMessageId)) : s.items;
    const clearsLatchForAssistantItem =
      item.role === "assistant" &&
      !isOptimisticAssistantItem(item) &&
      optimisticBusyLatch !== null &&
      optimisticBusyLatch.server === activeServer &&
      optimisticBusyLatch.epoch === epochNow &&
      !optimisticBusyLatch.baselineAssistantIds.has(item.id);
    if (clearsLatchForAssistantItem) optimisticBusyLatch = null;

    const i = cleanedItems.findIndex((x) => x.id === item.id);
    if (i >= 0) {
      const existing = cleanedItems[i]!;
      const mergedItem = preserveConfirmedNoticeAck(existing, item);
      const upgraded = didNoticeUpgradeToActionable(existing, mergedItem);
      const unchangedItem = cleanedItems === s.items && isSameAssistantItem(existing, mergedItem);
      const busyPatch = mergedItem.role === "assistant" && mergedItem.error
        ? (() => { serverBusy = false; serverBusyLabel = null; serverBusyMutationSeq = liveMutationSeq; return computeEffectiveBusyState(activeServer, epochNow, s.ready); })()
        : clearsLatchForAssistantItem ? computeEffectiveBusyState(activeServer, epochNow, s.ready) : null;
      const busyUnchanged = !busyPatch || (busyPatch.busy === s.busy && busyPatch.busyLabel === s.busyLabel);
      if (unchangedItem) {
        const syncedSame = syncIncidentAckAcrossItems(s.items, mergedItem, (id) => itemMutationSeqById.set(id, ++liveMutationSeq));
        const unreadPatch = reconcileMobileUnread(s, syncedSame, mergedItem, upgraded);
        const sameUnread = unreadPatch.unread === s.unread && isSameUnreadNoticeIds(s.unreadNoticeIds, unreadPatch.unreadNoticeIds);
        if (syncedSame === s.items && busyUnchanged && sameUnread) return s;
        if (syncedSame !== s.items) updatedItemsForWarmSave = syncedSame;
        return { ...(syncedSame !== s.items ? { items: syncedSame } : {}), ...(busyPatch ?? {}), ...(sameUnread ? {} : unreadPatch) };
      }
      const items = cleanedItems.slice();
      items[i] = mergedItem;
      const stillInOrder = (i === 0 || items[i - 1]!.ts <= mergedItem.ts) && (i === items.length - 1 || mergedItem.ts <= items[i + 1]!.ts);
      const nextItems = syncIncidentAckAcrossItems(stillInOrder ? items : capAssistantItems(items), mergedItem, (id) => itemMutationSeqById.set(id, ++liveMutationSeq));
      updatedItemsForWarmSave = nextItems;
      return { items: nextItems, ...(busyPatch ?? {}), ...reconcileMobileUnread(s, nextItems, mergedItem, upgraded) };
    }
    const matched = findMatchingPendingSend(item, activeServer, epochNow);
    if (matched) {
      matched.reconciled = true;
      if (typeof bindCanonicalRenderKey === "function") bindCanonicalRenderKey(item.id, matched.optId);
      const optIdx = cleanedItems.findIndex((x) => x.id === matched.optId);
      const next = optIdx >= 0 ? cleanedItems.slice() : [...cleanedItems, item];
      if (optIdx >= 0) next[optIdx] = item;
      if (!s.ready && optimisticBusyLatch?.ownerOptId === matched.optId) optimisticBusyLatch = null;
      const nextItems = capAssistantItems(next);
      updatedItemsForWarmSave = nextItems;
      return { items: nextItems, ...computeEffectiveBusyState(activeServer, epochNow, s.ready), ...reconcileMobileUnread(s, nextItems, item, true) };
    }
    const items = syncIncidentAckAcrossItems(capAssistantItems([...cleanedItems, item]), item, (id) => itemMutationSeqById.set(id, ++liveMutationSeq));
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
        const chain = chainSettings(f.settings, prev);
        if (
          nextConfirm === prev.confirm &&
          nextPlugins === prev.plugins &&
          nextPluginConfigs === prev.pluginConfigs &&
          nextWebhooks === prev.webhooks &&
          nextTeaHouseEnabled === prev.teaHouseEnabled &&
          prev.settingsHydrated === true &&
          !chain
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
          ...chain,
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

export async function loadAssistant(opts?: { force?: boolean; bypassEtag?: boolean }): Promise<void> {
  const server = useSettings.getState().server;
  if (!server) return;
  if (isMockServer(server)) { applyAssistantState((await getMockAssistant()).state()); return; }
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
      const token = await loadToken();
      if (controller.signal.aborted || seq !== assistantLoadSeq || useSettings.getState().server !== server) return;
      const allowConditional = opts?.bypassEtag !== true && useAssistant.getState().loaded && useAssistant.getState().items.length > 0;
      const fetched = await fetchMobileAssistantStateConditional({ server, token, signal: controller.signal, timeoutMs: ASSISTANT_API_TIMEOUT_MS, allowConditional });
      if (controller.signal.aborted || seq !== assistantLoadSeq || threadResetEpoch !== startedEpoch || useSettings.getState().server !== server) return;
      if (fetched.notModified) {
        if (consumeOwnedMobileAssistantLoadError(useAssistant.getState().error)) useAssistant.setState({ error: null });
        return;
      }
      recordMobileAssistantLoadError(null);
      applyAssistantState(fetched.state, { startedMutationSeq, startedAppearanceSeq, startedTeaHouseSeq, epoch: startedEpoch, server });
    } catch (e) {
      if (controller.signal.aborted || seq !== assistantLoadSeq || threadResetEpoch !== startedEpoch || useSettings.getState().server !== server) return;
      const errMsg = (e as Error).message;
      recordMobileAssistantLoadError(errMsg);
      useAssistant.setState({ loaded: true, error: errMsg });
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
  images?: readonly AssistantImageUploadInput[]; previewAttachments?: readonly AssistantItemAttachment[];
  clientMessageId?: string; isRetry?: boolean; baselineUserIds?: ReadonlySet<string>;
  onFailedDelivery?: (info: { clientMessageId: string; text: string }) => "restored" | "retain";
}
export async function sendToAssistant(text: string, opts?: SendMobileAssistantOptions): Promise<void> {
  const { server, deviceId } = useSettings.getState();
  if (!server) throw new Error("还没连上服务器");
  const textCheck = validateAssistantUserText(text, { maxChars: getActiveAssistantMaxTextChars() });
  if (!textCheck.ok) throw new Error(textCheck.message);
  const cleanText = textCheck.text, images = opts?.images?.length ? [...opts.images] : undefined;
  const previewAttachments = buildAssistantOptimisticPreviewAttachments(images, opts?.previewAttachments);
  const sourceDevice = buildMobileAssistantSourceDeviceHint();
  if (isMockServer(server)) { (await getMockAssistant()).say(cleanText, sourceDevice, images); return; }
  const sendEpoch = threadResetEpoch;
  if (pendingLegacyStop && pendingLegacyStop.server === server && pendingLegacyStop.epoch === sendEpoch) {
    opts?.onFailedDelivery?.({ clientMessageId: "", text: cleanText });
    throw new Error(LEGACY_ASSISTANT_STOP_CONFLICT_MESSAGE);
  }
  const imageSig = buildAssistantImageSignature(images), prevRetry = lastRolledBackRetry;
  const sameAsRolledBack = Boolean(prevRetry && prevRetry.server === server && prevRetry.deviceId === deviceId && prevRetry.epoch === sendEpoch && prevRetry.text === cleanText && prevRetry.imageSig === imageSig && areAssistantImagesIdentical(images, prevRetry.images));
  const reuseRetry = !opts?.clientMessageId && sameAsRolledBack;
  const isRetryAttempt = reuseRetry || Boolean(opts?.isRetry) || Boolean(opts?.clientMessageId && sameAsRolledBack && opts.clientMessageId.trim() === prevRetry!.clientMessageId);
  const clientMessageId = opts?.clientMessageId?.trim() || (reuseRetry ? prevRetry!.clientMessageId : createAssistantClientMessageId("mmsg"));
  const stateSnapshot = useAssistant.getState();
  const baselineUserIds = (isRetryAttempt ? (opts?.baselineUserIds ?? prevRetry?.baselineUserIds) : undefined) ?? new Set(stateSnapshot.items.filter((x) => x.role === "user" && isAssistantChatItem(x) && !isOptimisticAssistantItem(x)).map((x) => x.id));
  const idempotentSupported = Boolean(serverSendCapabilities?.server === server && serverSendCapabilities.caps.clientMessageId);
  if (isRetryAttempt && !idempotentSupported) {
    const check = await verifyLegacyAssistantRetryDelivered(() => api<AssistantState>("/v1/assistant"), { server, deviceId, epoch: sendEpoch, clientMessageId, text: cleanText, attachmentCount: images?.length ?? 0, attachmentNames: images?.map((i) => i.name), baselineUserIds });
    if (threadResetEpoch !== sendEpoch || useSettings.getState().server !== server) return;
    if (!check.ok) { opts?.onFailedDelivery?.({ clientMessageId, text: cleanText }); throw new Error(LEGACY_ASSISTANT_RETRY_VERIFY_ERROR); }
    applyAssistantState(check.state, { epoch: sendEpoch, server });
    if (check.delivered) { lastRolledBackRetry = null; useAssistantDraft.getState().clearRetryDraftIfDelivered(clientMessageId); return; }
  }
  lastRolledBackRetry = null;
  const optId = `${OPTIMISTIC_ITEM_PREFIX}${Date.now().toString(36)}_${++optimisticSendSeq}`;
  const baselineAssistantIds = new Set(stateSnapshot.items.filter((x) => x.role === "assistant" && !isOptimisticAssistantItem(x)).map((x) => x.id));
  const sendRecord: PendingOptimisticSend = { optId, server, deviceId, epoch: sendEpoch, clientMessageId, text: cleanText, attachmentCount: images?.length ?? 0, attachmentNames: images?.map((i) => i.name), baselineUserIds, reconciled: false };
  const optimisticItem: AssistantItem = { id: optId, ts: Date.now(), role: "user", text: cleanText, clientMessageId, via: "text", ...(previewAttachments?.length ? { attachments: previewAttachments } : {}) };
  pendingOptimisticSends.set(optId, sendRecord); syncAssistantLinkPriority(); liveMutationSeq += 1;
  const prevLatch = optimisticBusyLatch;
  if (stateSnapshot.ready) optimisticBusyLatch = { ownerOptId: optId, server, epoch: sendEpoch, startedSeq: liveMutationSeq, baselineAssistantIds };
  useAssistant.setState((prev) => ({ items: capAssistantItems([...prev.items.filter((x) => !(x.id.startsWith(FAILED_ASSISTANT_ITEM_PREFIX) && x.clientMessageId === clientMessageId)), optimisticItem]), ...computeEffectiveBusyState(server, sendEpoch, prev.ready) }));
  try {
    const r = await api<{ item: AssistantItem }>("/v1/assistant/messages", { body: { text: cleanText, clientMessageId, ...(images?.length ? { images } : {}), sourceDevice }, timeoutMs: images?.length ? ASSISTANT_UPLOAD_TIMEOUT_MS : ASSISTANT_API_TIMEOUT_MS });
    pendingOptimisticSends.delete(optId); syncAssistantLinkPriority();
    if (threadResetEpoch !== sendEpoch || useSettings.getState().server !== server) return;
    const canonicalItem = normalizeAssistantItemSetupCard(r.item);
    reconcileDeliveredMobileClientId(canonicalItem, server, sendEpoch);
    itemMutationSeqById.set(canonicalItem.id, ++liveMutationSeq); bindCanonicalRenderKey(canonicalItem.id, optId);
    let reconciledItems: AssistantItem[] | null = null;
    useAssistant.setState((prev) => {
      const hasCanonical = prev.items.some((x) => x.id === canonicalItem.id);
      const filtered = prev.items.filter((x) => x.id !== optId && !(x.id.startsWith(FAILED_ASSISTANT_ITEM_PREFIX) && x.clientMessageId === clientMessageId));
      const next = hasCanonical ? filtered.map((x) => (x.id === canonicalItem.id ? (isSameAssistantItem(x, canonicalItem) ? x : canonicalItem) : x)) : [...filtered, canonicalItem];
      if (!prev.ready && optimisticBusyLatch?.ownerOptId === optId) optimisticBusyLatch = null;
      const capped = capAssistantItems(next);
      reconciledItems = capped.length === prev.items.length && capped.every((it, idx) => it === prev.items[idx]) ? prev.items : capped;
      return { items: reconciledItems, ...computeEffectiveBusyState(server, sendEpoch, prev.ready), ...reconcileMobileUnread(prev, reconciledItems, canonicalItem, !hasCanonical) };
    });
    if (reconciledItems !== null) scheduleWarmSnapshotSave(server, reconciledItems);
  } catch (err) {
    const current = pendingOptimisticSends.get(optId); pendingOptimisticSends.delete(optId); syncAssistantLinkPriority();
    if (threadResetEpoch !== sendEpoch || useSettings.getState().server !== server || current?.reconciled) return;
    if (optimisticBusyLatch?.ownerOptId === optId) optimisticBusyLatch = prevLatch && prevLatch.server === server && prevLatch.epoch === sendEpoch ? prevLatch : null;
    const disposition = opts?.onFailedDelivery?.({ clientMessageId, text: cleanText });
    if (disposition === "retain" && useSettings.getState().deviceId === deviceId) {
      const failedId = `${FAILED_ASSISTANT_ITEM_PREFIX}${optId.slice(OPTIMISTIC_ITEM_PREFIX.length)}`, failedItem: AssistantItem = { ...optimisticItem, id: failedId, error: true };
      retainedFailedSends.set(failedId, { id: failedId, server, deviceId, epoch: sendEpoch, item: failedItem, images, baselineUserIds });
      useAssistant.setState((prev) => ({ items: capAssistantItems([...prev.items.filter((x) => x.id !== optId), failedItem]), ...computeEffectiveBusyState(server, sendEpoch, prev.ready) }));
    } else {
      lastRolledBackRetry = { server, deviceId, epoch: sendEpoch, clientMessageId, text: cleanText, imageSig, images, baselineUserIds };
      useAssistant.setState((prev) => ({ items: prev.items.filter((x) => x.id !== optId), ...computeEffectiveBusyState(server, sendEpoch, prev.ready) }));
    }
    throw err;
  }
}
export async function retryFailedAssistantSend(failedId: string): Promise<void> {
  const rec = retainedFailedSends.get(failedId); if (!rec) return; retainedFailedSends.delete(failedId);
  await sendToAssistant(rec.item.text, { images: rec.images, previewAttachments: rec.item.attachments, clientMessageId: rec.item.clientMessageId, isRetry: true, baselineUserIds: rec.baselineUserIds, onFailedDelivery: () => "retain" });
}
export function dismissFailedAssistantSend(failedId: string): void { retainedFailedSends.delete(failedId); useAssistant.setState((prev) => ({ items: prev.items.filter((x) => x.id !== failedId) })); }
export async function stopAssistantTurn(): Promise<AssistantStopResponse> {
  const server = useSettings.getState().server, stopResetEpoch = threadResetEpoch;
  const target = resolveAssistantStopTarget(pendingOptimisticSends.values(), useAssistant.getState().items, { server, epoch: stopResetEpoch });
  const hadPendingSend = Boolean(target?.clientMessageId && [...pendingOptimisticSends.values()].some((e) => !e.reconciled && !e.stopped && e.clientMessageId === target.clientMessageId));
  const scopedStopSupported = Boolean(server && serverSendCapabilities?.server === server && serverSendCapabilities.caps.scopedStop);
  for (const entry of pendingOptimisticSends.values()) entry.stopped = true; optimisticBusyLatch = null;
  if (isMockServer(server)) {
    serverBusy = false; serverBusyLabel = null; serverBusyMutationSeq = ++liveMutationSeq;
    useAssistant.setState((prev) => ({ items: clearStaleStreamingItems(prev.items), busy: false, busyLabel: null })); syncAssistantLinkPriority(); return (await getMockAssistant()).stop();
  }
  const body = buildAssistantStopRequestBody(target);
  if (scopedStopSupported) {
    serverBusy = false; serverBusyLabel = null; serverBusyMutationSeq = ++liveMutationSeq;
    useAssistant.setState((prev) => ({ items: clearStaleStreamingItems(prev.items), busy: false, busyLabel: null })); syncAssistantLinkPriority();
    return formatScopedAssistantStopResponse(await api<AssistantStopResponse>("/v1/assistant/stop", { method: "POST", body }), hadPendingSend);
  }
  clearPendingLegacyStop(); const controller = new AbortController();
  if (server) pendingLegacyStop = { server, epoch: stopResetEpoch, controller };
  useAssistant.setState((prev) => ({ items: clearStaleStreamingItems(prev.items), busy: true, busyLabel: "正在停止上一轮…" })); syncAssistantLinkPriority();
  let stopConfirmed = false;
  try {
    const res = await runBoundedLegacyAssistantStop((signal) => api<AssistantStopResponse>("/v1/assistant/stop", { method: "POST", body, signal }), { hadPendingSend, controller });
    if (res.ok === false) throw new Error(LEGACY_ASSISTANT_STOP_UNCONFIRMED_ERROR);
    stopConfirmed = true;
    return res;
  } finally {
    if (pendingLegacyStop?.controller === controller) pendingLegacyStop = null;
    if (threadResetEpoch === stopResetEpoch && useSettings.getState().server === server) {
      serverBusy = !stopConfirmed; serverBusyLabel = stopConfirmed ? null : "停止尚未确认，请刷新或重试"; serverBusyMutationSeq = ++liveMutationSeq;
      useAssistant.setState({ busy: serverBusy, busyLabel: serverBusyLabel }); syncAssistantLinkPriority();
    }
  }
}

export async function decideAction(id: string, decision: "confirm" | "cancel"): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    (await getMockAssistant()).decide(id, decision);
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
  const seqBeforeAck = liveMutationSeq;
  const serverAtAck = useSettings.getState().server;
  const priorById = new Map<string, AssistantItem>();
  for (const it of priorSnap.items) {
    if (matchesKey(it)) priorById.set(it.id, { ...it, ...(it.notice ? { notice: { ...it.notice } } : {}) });
  }
  const priorAckedUnreadIds = priorSnap.unread > 0 ? priorSnap.unreadNoticeIds.filter((id) => priorById.has(id)) : [];

  useAssistant.setState((prev) => {
    const nextItems = prev.items.map((it) => {
      if (!matchesKey(it)) return it;
      const patch = { acknowledged: true, acknowledgedAt: nowTs, acknowledgedBy: "Atmamis" };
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
    if (threadResetEpoch === resetEpochBefore && useSettings.getState().server === serverAtAck) {
      useAssistant.setState((prev) => {
        const { nextItems, restoredUnreadIds } = rollbackFailedIncidentAckItems({ currentItems: prev.items, priorById, itemMutationSeqById, seqBeforeAck, priorAckedUnreadIds });
        const baseIds = prev.unread > 0 ? prev.unreadNoticeIds : [];
        const canRestore = unreadClearEpoch === clearEpochBefore && !watching && restoredUnreadIds.length > 0;
        const mergedIds = canRestore ? [...baseIds, ...restoredUnreadIds] : baseIds;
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
    (await getMockAssistant()).clear();
    resetAssistantThreadFences("reset-clear");
    return;
  }
  clearMobileAssistantStateEtag();
  await api("/v1/assistant/thread", { method: "DELETE" });
  if (useSettings.getState().server !== server || threadResetEpoch !== clearEpoch) {
    return;
  }
  resetAssistantThreadFences("reset-clear");
}

export async function cancelReminder(id: string): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    (await getMockAssistant()).cancelReminder(id);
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
      (await getMockAssistant()).setConfirm(confirm);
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
      const next = (await getMockAssistant()).setPluginSettings(patch);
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
    const s = (await getMockAssistant()).state().settings ?? { confirm: "never" };
    const nextTea = normalizeTeaHouseEnabled(s.teaHouseEnabled) ?? false;
    useAssistant.setState((prev) => {
      const chain = chainSettings(s, prev);
      if (
        prev.teaHouseEnabled === nextTea &&
        prev.settingsHydrated === true &&
        !chain
      ) {
        return prev;
      }
      return {
        teaHouseEnabled: nextTea,
        settingsHydrated: true,
        ...chain,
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
    const chain = chainSettings(r, prev);
    if (
      nextConfirm === prev.confirm &&
      nextPlugins === prev.plugins &&
      nextPluginConfigs === prev.pluginConfigs &&
      nextWebhooks === prev.webhooks &&
      nextTea === prev.teaHouseEnabled &&
      prev.settingsHydrated === true &&
      !chain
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
      ...chain,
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
      const updated = (await getMockAssistant()).setTeaHouseEnabled(enabled);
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
      const saved = (await getMockAssistant()).setActionChainSettings(patch);
      useAssistant.setState(chainSettings(saved)!);
      return saved;
    }
    const r = await api<AssistantSettings>("/v1/assistant/settings", { body: patch });
    useAssistant.setState(chainSettings(r)!);
    return r;
  } catch (e) {
    useAssistant.setState({ actionChainEnabled: prevEnabled, actionChainBackend: prevBackend });
    throw e;
  }
}

export async function probeActionChainBackend(opts: ActionChainProbeRequest): Promise<ActionChainProbeResult> {
  if (isMockServer(useSettings.getState().server)) {
    return { ok: true, provider: "mock", latencyMs: 128, model: opts.backend?.model || "demo-decision" };
  }
  return await api<ActionChainProbeResult>(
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

const MOBILE_DEMO_QR_TTL_MS = 5 * 60_000;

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
