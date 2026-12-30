import { ACP_CLIENT_EMPTY_RETRY_MS, ACP_CLIENT_FASTSCAN_SWR_FRESH_MS, ACP_CLIENT_SWR_FRESH_MS, createAcpCatalogClient, type AcpHarnessesResult } from "./acpCatalogClient";
import { applyConnectorReadyToItems, pruneConnectorReadyByActiveKinds, publishConnectorReadyEvent, resetConnectorReadyClientState } from "./connectorSetupClient";
import { ACP_DISCOVERY_CLIENT_TIMEOUT_MS, ASSISTANT_ONBOARDING_FLOW_VERSION, FAILED_ASSISTANT_ITEM_PREFIX, LEGACY_ASSISTANT_RETRY_VERIFY_ERROR, LEGACY_ASSISTANT_STOP_CONFLICT_MESSAGE, LEGACY_ASSISTANT_STOP_UNCONFIRMED_ERROR, OPTIMISTIC_ASSISTANT_ITEM_PREFIX, SDK_ASSISTANT_PLUGIN_IDS, SOCIAL_QR_PLATFORMS, STATUS_INDICATOR_SKINS, areAssistantImagesIdentical, buildAssistantImageSignature, buildAssistantOptimisticPreviewAttachments, buildAssistantStopRequestBody, collectMissedSnapshotUnreadNotices, computeMemoryMeshHitSummary, createAssistantClientMessageId, didNoticeUpgradeToActionable, formatScopedAssistantStopResponse, getOfficialAssistantPluginMeta, isAssistantChatItem, isLocalAssistantPseudoItemId, matchPendingAssistantSend, normalizeAssistantSendCapabilities, normalizeLiveAvatarRigConfig, normalizeAssistantViewerPlatform, normalizeStatusIndicatorSkin, normalizeSyncedAgentIconThemeId, normalizeSyncedAssistantCustomName, normalizeSyncedAvatarId, normalizeTeaHouseEnabled, preserveConfirmedNoticeAck, readPluginSetupCard as readProtocolPluginSetupCard, reconcileAssistantUnreadIds, resolveAssistantStopTarget, resolveEffectiveAssistantMaxTextChars, rollbackFailedIncidentAckItems, runBoundedLegacyAssistantStop, sanitizeAssistantBusyLabel, sanitizeDecisionBackendConfig, sanitizeUserLifecycleState, shouldEnterAssistantOnboarding, syncIncidentAckAcrossItems, validateAssistantUserText, verifyLegacyAssistantRetryDelivered, type AcpHarnessInfoView, type AcpModelOptionView, type ActionChainProbeResult, type ActionChainProbeRequest, type AssistantAcpConfig, type DecisionBackendConfig, type AssistantClientKind, type AssistantConfigChange, type AssistantConfigView, type AssistantConnectorConfig, type AssistantExecutionMode, type AssistantImageUploadInput, type AssistantItem, type AssistantItemAttachment, type AssistantOriginChannel, type AssistantOnboardingPatch, type AssistantSendCapabilities, type AssistantSourceDeviceHint, type AssistantStopResponse, type AssistantSubAssistantConfig, type SideAssistantAuditEntry, type SocialProvisionAttemptView as ProtocolSocialProvisionAttemptView, type SocialProvisionStatus, type SocialQrPlatform, type UserLifecycleState, type AssistantMemoryConsolidationResult, type AssistantMemoryCreateInput, type AssistantMemoryEdge, type AssistantMemoryEdgeInput, type AssistantMemoryListResponse, type AssistantMemoryMeshStats, type AssistantMemoryNode, type AssistantMemoryPatchInput, type AssistantMemoryResetResult, type AssistantMemorySearchHit, type AssistantMemorySearchResponse, type AssistantMemoryTier, type AssistantPluginConfigPatch, type AssistantPluginConfigView, type AssistantPluginHealth, type AssistantPluginId, type CoreAssistantPluginId, type PluginSetupCard, type SdkAssistantPluginId, type AssistantSettings, type AssistantState, type LiveAvatarRigConfigV1, type ModelTestResult, type PromptId, type PromptView, type ProviderPatch, type Reminder, type ServerFrame, type VoiceCatalogResponse, type WorkspaceTaskRecurrence } from "@herdr-pocket/protocol";
import { createStore, liveStore, settingsStore, updateSettings } from "./store";
import { registerGlobalAppearanceSyncPublisher, type GlobalAppearanceSyncEmitOptions, type GlobalAppearanceSyncPatch } from "./appearanceSyncBus";
import { hasAssistantAvatarOption, setAssistantAvatarId, setAssistantCustomName, setLiveAvatarDiyEnabled, setLiveAvatarRig } from "./assistantAvatarStore";
import { clearAssistantAttachmentBlobCache } from "./assistantAttachments";
import { clearAssistantStateEtagCache, consumeOwnedAssistantLoadError, fetchAssistantStateConditional, recordAssistantLoadError } from "./assistantStateEtag";
import { getActiveToken, normalizeServer, restRequest } from "./relay";
import { detectPlatform, isH5Web, isHarmony } from "./bridge";
import { localHostIdStore } from "./fonts";
import { addDaysToDateKey, computeTaskTriggerAt, createTaskCard, deleteTaskCard, formatDateKey, syncTaskBoard, taskBoardStore, updateTaskCard, type TaskCard } from "./taskBoardStore";
import { isMockServer, mockApi } from "./mock";
import { dispatchSocialPhoneWsFrame } from "./assistantPhoneClient";
export type DesktopAssistantPluginMap = Record<CoreAssistantPluginId, boolean> & Partial<Record<SdkAssistantPluginId, boolean>>;
export type { PluginSetupCard };
export type AssistantItemWithPluginSetupCard = AssistantItem;
export const readPluginSetupCard = readProtocolPluginSetupCard;

export function isSamePluginSetupCard(a: PluginSetupCard | undefined, b: PluginSetupCard | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.pluginId === b.pluginId && a.title === b.title && a.summary === b.summary && a.action === b.action && a.requiresSealedSecret === b.requiresSealedSecret && a.mayIncurCost === b.mayIncurCost && a.verificationLevel === b.verificationLevel && a.goal === b.goal;
}

export function normalizeAssistantItemSetupCard(item: AssistantItem): AssistantItem {
  if (!("setupCard" in item)) return item;
  const valid = readPluginSetupCard(item);
  const rest: AssistantItem = { ...item };
  if (valid) rest.setupCard = valid;
  else delete rest.setupCard;
  return rest;
}

function buildDesktopAssistantPluginMap(
  core: Record<CoreAssistantPluginId, boolean>,
  raw?: Partial<Record<AssistantPluginId, boolean>>,
): DesktopAssistantPluginMap {
  const out: DesktopAssistantPluginMap = { ...core };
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

export const DEFAULT_ASSISTANT_PLUGINS: DesktopAssistantPluginMap = buildDesktopAssistantPluginMap({
  herdr: true,
  uniflo: true,
  browser: false,
  workspace: false,
  webfetch: false,
  webhooks: false,
});

export function resolveAssistantPlugins(
  raw?: Partial<Record<AssistantPluginId, boolean>>,
): DesktopAssistantPluginMap {
  return buildDesktopAssistantPluginMap(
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

function normalizeAssistantSettings(s?: AssistantSettings): AssistantSettings {
  const avatarId = normalizeSyncedAvatarId(s?.avatarId);
  const customName = normalizeSyncedAssistantCustomName(s?.customName);
  const statusIndicatorSkin =
    s?.statusIndicatorSkin !== undefined &&
    (STATUS_INDICATOR_SKINS as readonly string[]).includes(s.statusIndicatorSkin)
      ? normalizeStatusIndicatorSkin(s.statusIndicatorSkin)
      : undefined;
  const agentIconTheme = normalizeSyncedAgentIconThemeId(s?.agentIconTheme);
  const liveAvatarDiyEnabled =
    typeof s?.liveAvatarDiyEnabled === "boolean" ? s.liveAvatarDiyEnabled : undefined;
  const liveAvatarRig =
    s?.liveAvatarRig !== undefined ? normalizeLiveAvatarRigConfig(s.liveAvatarRig) : undefined;
  const teaHouseEnabled = normalizeTeaHouseEnabled(s?.teaHouseEnabled);
  const actionChainEnabled = s?.actionChainEnabled === true;
  const actionChainBackend = sanitizeDecisionBackendConfig(s?.actionChainBackend);
  const actionChainHasApiKey = s?.actionChainHasApiKey === true;
  const actionChainKeyPreview =
    typeof s?.actionChainKeyPreview === "string" && s.actionChainKeyPreview.trim()
      ? s.actionChainKeyPreview.trim()
      : undefined;
  return {
    confirm: s?.confirm ?? "never",
    plugins: resolveAssistantPlugins(s?.plugins),
    ...(s?.webhooks ? { webhooks: s.webhooks } : {}),
    ...(avatarId !== undefined ? { avatarId } : {}),
    ...(customName !== undefined ? { customName } : {}),
    ...(statusIndicatorSkin !== undefined ? { statusIndicatorSkin } : {}),
    ...(agentIconTheme !== undefined ? { agentIconTheme } : {}),
    ...(liveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled } : {}),
    ...(liveAvatarRig !== undefined ? { liveAvatarRig } : {}),
    ...(teaHouseEnabled !== undefined ? { teaHouseEnabled } : {}),
    ...(actionChainEnabled ? { actionChainEnabled: true } : {}),
    ...(s?.actionChainInheritedFromAssistant === true && !actionChainHasApiKey ? {
      actionChainInheritedFromAssistant: true, actionChainEffectiveProviderLabel: s.actionChainEffectiveProviderLabel,
    } : {}),
    ...(actionChainBackend ? { actionChainBackend } : {}),
    ...(actionChainHasApiKey
      ? {
          actionChainHasApiKey: true,
          ...(actionChainKeyPreview ? { actionChainKeyPreview } : {}),
        }
      : {}),
    ...(s?.pluginConfigs && typeof s.pluginConfigs === "object"
      ? { pluginConfigs: s.pluginConfigs }
      : {}),
  };
}

type TeaFrameListener = (frame: ServerFrame) => void;
const teaFrameListeners = new Set<TeaFrameListener>();

export function registerTeaFrameListener(listener: TeaFrameListener): () => void {
  teaFrameListeners.add(listener);
  return () => teaFrameListeners.delete(listener);
}

export function useTeaHouseEnabled(): boolean {
  return assistantStore.use((s) => s.settings.teaHouseEnabled === true);
}

export interface AssistantStoreState {
  items: AssistantItem[];
  busy: boolean;
  busyLabel: string | null;
  ready: boolean;
  voice: boolean;
  model: string | null;
  reminders: Reminder[];
  settings: AssistantSettings;
  /** True once real/mock assistant settings have hydrated for the current server. */
  settingsHydrated: boolean;
  memorySummary: NonNullable<AssistantState["memorySummary"]> | null;
  loaded: boolean;
  error: string | null;
  unreadNoticeIds: readonly string[];
  unread: number;
  resetSeq: number;
}

export const assistantStore = createStore<AssistantStoreState>({
  items: [],
  busy: false,
  busyLabel: null,
  ready: false,
  voice: false,
  model: null,
  reminders: [],
  settings: normalizeAssistantSettings(),
  settingsHydrated: false,
  memorySummary: null,
  loaded: false,
  error: null,
  unreadNoticeIds: [],
  unread: 0,
  resetSeq: 0,
});

export interface AssistantMemoryStoreState {
  nodes: AssistantMemoryNode[];
  edges: AssistantMemoryEdge[];
  stats: AssistantMemoryMeshStats | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  searching: boolean;
  searchQuery: string;
  searchHits: AssistantMemorySearchHit[];
  searchEdges: AssistantMemoryEdge[];
  activeRevision: number;
}

const INITIAL_ASSISTANT_MEMORY_STATE: AssistantMemoryStoreState = {
  nodes: [],
  edges: [],
  stats: null,
  loaded: false,
  loading: false,
  error: null,
  searching: false,
  searchQuery: "",
  searchHits: [],
  searchEdges: [],
  activeRevision: 0,
};

export const assistantMemoryStore = createStore<AssistantMemoryStoreState>({
  ...INITIAL_ASSISTANT_MEMORY_STATE,
});

export interface AssistantConfigState {
  config: AssistantConfigView | null;
  prompts: PromptView[];
  loaded: boolean;
  loading: boolean;
}

export const assistantConfigStore = createStore<AssistantConfigState>({
  config: null,
  prompts: [],
  loaded: false,
  loading: false,
});

const ASSISTANT_API_TIMEOUT_MS = 15_000;
/** Minimum cooldown between non-forced GET /v1/assistant refreshes (live updates arrive via WebSocket frames). */
export const ASSISTANT_LOAD_MIN_COOLDOWN_MS = 1_500;
/** Short debounce for assistant customName typing before pushing globally via POST /v1/assistant/settings. */
export const APPEARANCE_CUSTOM_NAME_DEBOUNCE_MS = 250;

let localAppearanceSyncSeq = 0;
let pendingCustomNameTimer: ReturnType<typeof setTimeout> | null = null;
let pendingCustomNameValue: string | null = null;
let lastPushedCustomName: string | undefined;

export function getLocalAppearanceSyncSeq(): number {
  return localAppearanceSyncSeq;
}

function clearPendingCustomNameDebounce(): void {
  if (pendingCustomNameTimer !== null) {
    clearTimeout(pendingCustomNameTimer);
    pendingCustomNameTimer = null;
  }
  pendingCustomNameValue = null;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: () => void }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
}

/**
 * Applies globally synced appearance settings (`avatarId`, `customName`, `statusIndicatorSkin`)
 * received from Relay (`assistant_settings` WS frame or `GET /v1/assistant` hydration)
 * with `{ fromRemote: true }` so we NEVER echo-POST back to the server.
 *
 * Returns `true` when accepted (not fenced out as stale).
 */
export function applySyncedAppearanceSettings(
  settings: AssistantSettings | undefined,
  meta?: { fromWs?: boolean; startedAppearanceSeq?: number },
): boolean {
  if (!settings) return false;
  if (
    !meta?.fromWs &&
    meta?.startedAppearanceSeq !== undefined &&
    meta.startedAppearanceSeq < localAppearanceSyncSeq
  ) {
    return false;
  }

  if (typeof settings.liveAvatarDiyEnabled === "boolean") {
    setLiveAvatarDiyEnabled(settings.liveAvatarDiyEnabled, { fromRemote: true });
  }
  if (settings.liveAvatarRig !== undefined) {
    const syncedRig = normalizeLiveAvatarRigConfig(settings.liveAvatarRig);
    if (syncedRig !== undefined) {
      setLiveAvatarRig(syncedRig, { fromRemote: true });
    }
  }

  const syncedAvatarId = normalizeSyncedAvatarId(settings.avatarId);
  if (syncedAvatarId !== undefined && hasAssistantAvatarOption(syncedAvatarId)) {
    setAssistantAvatarId(syncedAvatarId, { fromRemote: true });
  }

  const syncedCustomName = normalizeSyncedAssistantCustomName(settings.customName);
  if (syncedCustomName !== undefined) {
    if (meta?.fromWs) clearPendingCustomNameDebounce();
    lastPushedCustomName = syncedCustomName;
    setAssistantCustomName(syncedCustomName, { fromRemote: true });
  }

  if (
    settings.statusIndicatorSkin !== undefined &&
    (STATUS_INDICATOR_SKINS as readonly string[]).includes(settings.statusIndicatorSkin)
  ) {
    const nextSkin = normalizeStatusIndicatorSkin(settings.statusIndicatorSkin);
    if (settingsStore.get().statusIndicatorSkin !== nextSkin) {
      updateSettings({ statusIndicatorSkin: nextSkin }, { fromRemote: true });
    }
  }

  const syncedAgentIconTheme = normalizeSyncedAgentIconThemeId(settings.agentIconTheme);
  if (syncedAgentIconTheme !== undefined && settingsStore.get().agentIconTheme !== syncedAgentIconTheme) {
    updateSettings({ agentIconTheme: syncedAgentIconTheme }, { fromRemote: true });
  }

  return true;
}

/**
 * Best-effort outbound global appearance sync (`POST /v1/assistant/settings`).
 * Bumps `localAppearanceSyncSeq` synchronously so any older in-flight `GET /v1/assistant`
 * can never overwrite a fresher local selection. Never rejects when offline or unpaired.
 */
export async function pushGlobalAppearanceSettings(
  patch: GlobalAppearanceSyncPatch,
): Promise<void> {
  const body: Partial<AssistantSettings> = {};
  if (patch.avatarId !== undefined) {
    const cleanId = normalizeSyncedAvatarId(patch.avatarId);
    if (cleanId !== undefined) body.avatarId = cleanId;
  }
  if (patch.customName !== undefined) {
    const cleanName = normalizeSyncedAssistantCustomName(patch.customName);
    if (cleanName !== undefined) {
      clearPendingCustomNameDebounce();
      lastPushedCustomName = cleanName;
      body.customName = cleanName;
    }
  }
  if (
    patch.statusIndicatorSkin !== undefined &&
    (STATUS_INDICATOR_SKINS as readonly string[]).includes(patch.statusIndicatorSkin)
  ) {
    body.statusIndicatorSkin = normalizeStatusIndicatorSkin(patch.statusIndicatorSkin);
  }
  if (patch.agentIconTheme !== undefined) {
    const cleanTheme = normalizeSyncedAgentIconThemeId(patch.agentIconTheme);
    if (cleanTheme !== undefined) body.agentIconTheme = cleanTheme;
  }
  if (typeof patch.liveAvatarDiyEnabled === "boolean") {
    body.liveAvatarDiyEnabled = patch.liveAvatarDiyEnabled;
  }
  if (patch.liveAvatarRig !== undefined) {
    const cleanRig = normalizeLiveAvatarRigConfig(patch.liveAvatarRig);
    if (cleanRig !== undefined) body.liveAvatarRig = cleanRig;
  }
  if (Object.keys(body).length === 0) return;

  const pushSeq = ++localAppearanceSyncSeq;
  const server = settingsStore.get().server;
  if (!server) return;

  try {
    if (isMockServer(server)) {
      const saved = normalizeAssistantSettings(mockApi.saveAssistantSettings(body));
      if (settingsStore.get().server === server && pushSeq === localAppearanceSyncSeq) {
        assistantStore.set((prev) => ({ ...prev, settings: { ...prev.settings, ...saved } }));
      }
      return;
    }
    const saved = normalizeAssistantSettings(
      await assistantApi<AssistantSettings>("/v1/assistant/settings", { body }),
    );
    if (settingsStore.get().server === server && pushSeq === localAppearanceSyncSeq) {
      assistantStore.set((prev) => ({ ...prev, settings: { ...prev.settings, ...saved } }));
    }
  } catch {
    // Offline or unpaired: local state already applied optimistically; swallow safely.
  }
}

/** Immediately flushes any debounced `customName` push if pending. */
export async function flushPendingAppearanceSync(): Promise<void> {
  if (pendingCustomNameValue === null) return;
  const value = pendingCustomNameValue;
  clearPendingCustomNameDebounce();
  await pushGlobalAppearanceSettings({ customName: value });
}

function scheduleLocalAppearanceSync(
  patch: GlobalAppearanceSyncPatch,
  opts?: GlobalAppearanceSyncEmitOptions,
): void {
  const hasInstantField =
    patch.avatarId !== undefined ||
    patch.statusIndicatorSkin !== undefined ||
    patch.agentIconTheme !== undefined ||
    patch.liveAvatarDiyEnabled !== undefined ||
    patch.liveAvatarRig !== undefined;
  const hasCustomName = patch.customName !== undefined;

  if (!hasCustomName || hasInstantField || opts?.immediate || patch.customName === "") {
    if (
      hasCustomName &&
      !hasInstantField &&
      opts?.immediate &&
      pendingCustomNameValue === null &&
      lastPushedCustomName === normalizeSyncedAssistantCustomName(patch.customName)
    ) {
      return;
    }
    void pushGlobalAppearanceSettings(patch);
    return;
  }

  // Typing a customName: bump localAppearanceSyncSeq immediately so an in-flight GET never wipes
  // what the user is typing, and debounce the HTTP POST cleanly.
  localAppearanceSyncSeq += 1;
  pendingCustomNameValue = patch.customName ?? "";
  if (pendingCustomNameTimer !== null) {
    clearTimeout(pendingCustomNameTimer);
  }
  const timer = setTimeout(() => {
    const nextValue = pendingCustomNameValue;
    pendingCustomNameTimer = null;
    pendingCustomNameValue = null;
    if (nextValue !== null) {
      void pushGlobalAppearanceSettings({ customName: nextValue });
    }
  }, APPEARANCE_CUSTOM_NAME_DEBOUNCE_MS);
  unrefTimer(timer);
  pendingCustomNameTimer = timer;
}

registerGlobalAppearanceSyncPublisher(scheduleLocalAppearanceSync);

let watchRefCount = 0;
let unreadClearEpoch = 0;
let watchPauseCount = 0;
let watchVisibilityBound = false;
function isDocumentVisibleForWatch(): boolean { return typeof document === "undefined" || (document.visibilityState !== "hidden" && !document.hidden); }
function flushUnreadIfWatching(): void { if (!isAssistantWatching()) return; const cur = assistantStore.get(); if (cur.unread > 0 || cur.unreadNoticeIds.length > 0) assistantStore.set(reconcileDesktopUnread(cur, cur.items)); }
function ensureWatchVisibilityListener(): void { if (watchVisibilityBound || typeof document === "undefined") return; watchVisibilityBound = true; document.addEventListener("visibilitychange", flushUnreadIfWatching); if (typeof window !== "undefined") window.addEventListener("focus", flushUnreadIfWatching); }

export function isAssistantWatching(): boolean {
  return watchRefCount > 0 && !(typeof watchPauseCount === "number" && watchPauseCount > 0) && isDocumentVisibleForWatch();
}

export function getAssistantWatchRefCount(): number {
  return watchRefCount;
}

function reconcileDesktopUnread(
  prev: AssistantStoreState,
  nextItems: readonly AssistantItem[],
  incomingItem?: AssistantItem,
  isNewIncoming?: boolean,
  isReset?: boolean,
  snapshotAddedItems?: readonly AssistantItem[],
) {
  return reconcileAssistantUnreadIds({
    prevUnreadIds: prev.unreadNoticeIds,
    prevUnreadCount: prev.unread,
    nextItems,
    incomingItem,
    isNewIncoming,
    snapshotAddedItems,
    watching: isAssistantWatching(),
    isReset,
  });
}

export function setAssistantWatching(on: boolean): void {
  if (on) {
    watchRefCount += 1; unreadClearEpoch += 1; ensureWatchVisibilityListener();
    flushUnreadIfWatching();
  } else watchRefCount = Math.max(0, watchRefCount - 1);
}
export function acquireAssistantWatchPause(): () => void {
  watchPauseCount += 1; let released = false;
  return () => { if (released) return; released = true; watchPauseCount = Math.max(0, watchPauseCount - 1); flushUnreadIfWatching(); };
}

/**
 * Acquires a reference-counted assistant watcher lease and returns an idempotent
 * disposer so concurrent mounts or rapid toggles never drop or underflow watchers.
 */
export function acquireAssistantWatch(): () => void {
  setAssistantWatching(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    setAssistantWatching(false);
  };
}

function byTime(items: AssistantItem[]): AssistantItem[] {
  return items.slice().sort((a, b) => a.ts - b.ts);
}

const OPTIMISTIC_ITEM_PREFIX = "opt-u-";
const DEFAULT_OPTIMISTIC_BUSY_LABEL = "正在思考";
/** Extended HTTP upload timeout when sending multimodal image attachments over slow uplinks. */
const ASSISTANT_UPLOAD_TIMEOUT_MS = 45_000;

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
interface RetainedFailedSend {
  id: string; server: string; deviceId?: string | null; epoch: number;
  item: AssistantItem; images?: AssistantImageUploadInput[]; baselineUserIds: ReadonlySet<string>;
}
interface RolledBackRetryRecord {
  server: string; deviceId?: string | null; epoch: number; clientMessageId: string;
  text: string; imageSig: string; images?: readonly AssistantImageUploadInput[]; baselineUserIds: ReadonlySet<string>; onDelivered?: () => void;
}

interface OptimisticBusyTurn {
  server: string;
  epoch: number;
  sendMutationSeq: number;
}

let optimisticSendSeq = 0;
let threadResetEpoch = 0;
let stopEpoch = 0;
let liveMutationSeq = 0;
let serverBusy = false;
let serverBusyLabel: string | null = null;
let serverBusyMutationSeq = 0;
/**
 * Holds optimistic `busy` across the gap between canonical user `assistant_item` WS reconcile
 * and the subsequent `assistant_busy(true)` frame when `ready === true`, eliminating
 * `busy: true -> false -> true` (`thinking <-> greeting`) avatar flicker.
 */
let optimisticBusyTurn: OptimisticBusyTurn | null = null;
const itemMutationSeqById = new Map<string, number>();
const pendingOptimisticSends = new Map<string, PendingOptimisticSend>();
const retainedFailedSends = new Map<string, RetainedFailedSend>();
const failedRetryListeners = new Map<string, RolledBackRetryRecord>();
let lastRolledBackRetry: RolledBackRetryRecord | null = null;
let serverSendCapabilities: { server: string; caps: Required<AssistantSendCapabilities> } | null = null;
let pendingLegacyStop: { server: string; epoch: number; controller: AbortController } | null = null;
const clearPendingLegacyStop = () => { if (!pendingLegacyStop) return; const c = pendingLegacyStop.controller; pendingLegacyStop = null; c.abort(); };
export function getActiveAssistantMaxTextChars(): number {
  const server = settingsStore.get().server;
  return resolveEffectiveAssistantMaxTextChars(server && serverSendCapabilities?.server === server ? serverSendCapabilities.caps : null, Boolean(server && isMockServer(server)));
}
export function onAssistantSocketDisconnected(): void { serverSendCapabilities = null; }

const CANONICAL_HISTORY_LIMIT = 200;

/**
 * Caps ONLY canonical server items to `CANONICAL_HISTORY_LIMIT` while keeping in-flight
 * optimistic entries outside the confirmed quota so a failed optimistic send never evicts
 * an existing canonical message from local history.
 */
function capAssistantItems(items: readonly AssistantItem[]): AssistantItem[] {
  const canonical: AssistantItem[] = [];
  const optimistic: AssistantItem[] = [];
  for (const item of items) {
    if (isOptimisticUserItem(item)) optimistic.push(item);
    else canonical.push(item);
  }
  const keptCanonical = byTime(canonical).slice(-CANONICAL_HISTORY_LIMIT);
  if (optimistic.length === 0) return keptCanonical;
  return byTime([...keptCanonical, ...optimistic]);
}

function isOptimisticUserItem(item: AssistantItem): boolean {
  return item.role === "user" && isLocalAssistantPseudoItemId(item.id);
}

function hasActiveUnreconciledSend(server: string | null, epoch: number): boolean {
  for (const entry of pendingOptimisticSends.values()) {
    if (!entry.reconciled && !entry.stopped && entry.server === server && entry.epoch === epoch) {
      return true;
    }
  }
  return false;
}

function hasOptimisticBusyTurn(server: string | null, epoch: number): boolean {
  return Boolean(
    optimisticBusyTurn &&
      optimisticBusyTurn.server === server &&
      optimisticBusyTurn.epoch === epoch,
  );
}

function computeEffectiveBusyState(server: string | null, epoch: number): { busy: boolean; busyLabel: string | null } {
  if (typeof pendingLegacyStop !== "undefined" && pendingLegacyStop && pendingLegacyStop.server === server && pendingLegacyStop.epoch === epoch) {
    return { busy: true, busyLabel: "正在停止上一轮…" };
  }
  const optimisticPending = hasActiveUnreconciledSend(server, epoch) || hasOptimisticBusyTurn(server, epoch);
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
  return matchPendingAssistantSend(canonical, pendingOptimisticSends.values(), { server, epoch, deviceId: settingsStore.get().deviceId }, isLocalAssistantPseudoItemId);
}
function reconcileDeliveredClientId(canonical: AssistantItem, server: string | null, epoch: number): void {
  const cid = canonical.role === "user" && !isLocalAssistantPseudoItemId(canonical.id) ? canonical.clientMessageId?.trim() : undefined;
  if (!cid) return;
  const listener = failedRetryListeners.get(cid);
  if (listener && listener.server === server && listener.epoch === epoch) { failedRetryListeners.delete(cid); if (lastRolledBackRetry?.clientMessageId === cid) lastRolledBackRetry = null; listener.onDelivered?.(); }
  for (const [id, rec] of retainedFailedSends) { if (rec.item.clientMessageId === cid && rec.server === server && rec.epoch === epoch) retainedFailedSends.delete(id); }
}

export function resetAssistantThreadFences(mode: "server-switch" | "reset-clear" | "remote-reset"): void {
  threadResetEpoch += 1;
  unreadClearEpoch += 1;
  stopEpoch += 1;
  pendingOptimisticSends.clear();
  retainedFailedSends.clear();
  failedRetryListeners.clear();
  lastRolledBackRetry = null;
  clearPendingLegacyStop();
  if (mode === "server-switch") serverSendCapabilities = null;
  optimisticBusyTurn = null;
  itemMutationSeqById.clear();
  clearAssistantAttachmentBlobCache();
  clearAssistantStateEtagCache();
  resetConnectorReadyClientState();
  serverBusy = false;
  serverBusyLabel = null;
  serverBusyMutationSeq = ++liveMutationSeq;
  assistantStore.set((prev) => {
    const nextItems = mode === "remote-reset" ? prev.items.filter((x) => !isOptimisticUserItem(x)) : [];
    return {
      ...prev,
      items: nextItems,
      busy: false,
      busyLabel: null,
      ...(mode === "server-switch" ? { reminders: [], settingsHydrated: false, loaded: false, error: null } : {}),
      ...reconcileDesktopUnread(prev, nextItems, undefined, undefined, true),
      resetSeq: prev.resetSeq + 1,
    };
  });
}

export interface ApplyAssistantStateMeta {
  startedMutationSeq?: number;
  startedAppearanceSeq?: number;
  epoch?: number;
  server?: string | null;
}

export function applyAssistantState(s: AssistantState, meta?: ApplyAssistantStateMeta): void {
  const activeServer = settingsStore.get().server;
  const epochAtApply = threadResetEpoch;
  if (meta?.epoch !== undefined && meta.epoch !== epochAtApply) return;
  if (meta?.server !== undefined && meta.server !== activeServer) return;
  if (watchRefCount > 0) unreadClearEpoch += 1;

  if (activeServer && typeof serverSendCapabilities !== "undefined" && typeof normalizeAssistantSendCapabilities === "function") {
    serverSendCapabilities = { server: activeServer, caps: normalizeAssistantSendCapabilities(s.sendCapabilities) };
  }
  const appearanceApplied = applySyncedAppearanceSettings(s.settings, {
    fromWs: false,
    startedAppearanceSeq: meta?.startedAppearanceSeq,
  });

  const startedSeq = meta?.startedMutationSeq;
  const isStaleBusySnapshot = startedSeq !== undefined && serverBusyMutationSeq > startedSeq;
  const isStaleForOptimisticTurn =
    startedSeq !== undefined &&
    optimisticBusyTurn !== null &&
    optimisticBusyTurn.sendMutationSeq > startedSeq;
  if (!isStaleBusySnapshot) {
    serverBusy = s.busy;
    serverBusyLabel = s.busy ? (serverBusyLabel ?? DEFAULT_OPTIMISTIC_BUSY_LABEL) : null;
  }

  assistantStore.set((prev) => {
    const serverItems = byTime(s.items.map(normalizeAssistantItemSetupCard));
    const serverIds = new Set(serverItems.map((it) => it.id));

    // Reconcile any pending optimistic send & clear any stale retry/failed copy confirmed by this snapshot.
    for (const srv of serverItems) {
      const matched = findMatchingPendingSend(srv, activeServer, epochAtApply);
      if (matched) matched.reconciled = true;
      if (typeof reconcileDeliveredClientId === "function") reconcileDeliveredClientId(srv, activeServer, epochAtApply);
    }

    if (!isStaleBusySnapshot && !isStaleForOptimisticTurn) {
      if (s.busy || !hasActiveUnreconciledSend(activeServer, epochAtApply)) {
        optimisticBusyTurn = null;
      }
    }

    // Preserve newer live WS/POST items or streaming drafts mutated strictly after this GET started.
    const mergedById = new Map<string, AssistantItem>();
    for (const srv of serverItems) {
      mergedById.set(srv.id, srv);
      if (srv.acknowledged === true || srv.notice?.acknowledged === true) itemMutationSeqById.set(srv.id, ++liveMutationSeq);
    }
    if (startedSeq !== undefined) {
      for (const prevItem of prev.items) {
        if (isOptimisticUserItem(prevItem)) continue;
        const seq = itemMutationSeqById.get(prevItem.id) ?? 0;
        if (seq > startedSeq) {
          const fromServer = mergedById.get(prevItem.id);
          if (!fromServer || !serverIds.has(prevItem.id) || prevItem.ts >= fromServer.ts) {
            mergedById.set(prevItem.id, prevItem);
          }
        }
      }
    }

    // Preserve still-unreconciled optimistic bubbles and retained failed items from the current scope.
    for (const prevItem of prev.items) {
      if (!isOptimisticUserItem(prevItem)) continue;
      const entry = pendingOptimisticSends.get(prevItem.id);
      if (entry && !entry.reconciled && entry.epoch === epochAtApply && entry.server === activeServer) mergedById.set(prevItem.id, prevItem);
    }
    if (typeof retainedFailedSends !== "undefined") {
      for (const rec of retainedFailedSends.values()) {
        if (rec.epoch === epochAtApply && rec.server === activeServer) mergedById.set(rec.id, rec.item);
      }
    }

    let merged = capAssistantItems([...mergedById.values()]);
    for (const srv of serverItems) {
      if (srv.acknowledged === true || srv.notice?.acknowledged === true) {
        merged = syncIncidentAckAcrossItems(merged, srv, (id) => itemMutationSeqById.set(id, ++liveMutationSeq));
      }
    }
    const { busy, busyLabel } = computeEffectiveBusyState(activeServer, epochAtApply);
    const normalizedSettings = normalizeAssistantSettings(s.settings);
    const nextSettings: AssistantSettings = appearanceApplied
      ? normalizedSettings
      : {
          ...normalizedSettings,
          ...(prev.settings.avatarId !== undefined ? { avatarId: prev.settings.avatarId } : {}),
          ...(prev.settings.customName !== undefined ? { customName: prev.settings.customName } : {}),
          ...(prev.settings.statusIndicatorSkin !== undefined
            ? { statusIndicatorSkin: prev.settings.statusIndicatorSkin }
            : {}),
          ...(prev.settings.agentIconTheme !== undefined
            ? { agentIconTheme: prev.settings.agentIconTheme }
            : {}),
          ...(prev.settings.liveAvatarDiyEnabled !== undefined
            ? { liveAvatarDiyEnabled: prev.settings.liveAvatarDiyEnabled }
            : {}),
          ...(prev.settings.liveAvatarRig !== undefined
            ? { liveAvatarRig: prev.settings.liveAvatarRig }
            : {}),
        };
    return {
      ...prev,
      items: merged,
      busy,
      busyLabel,
      ready: s.ready,
      voice: s.voice,
      model: s.model ?? null,
      reminders: Array.isArray(s.reminders) ? s.reminders : prev.reminders,
      settings: nextSettings,
      settingsHydrated: true,
      memorySummary: s.memorySummary ?? prev.memorySummary,
      loaded: true,
      error: null,
      ...reconcileDesktopUnread(prev, merged, undefined, undefined, false, collectMissedSnapshotUnreadNotices(prev.items, serverItems, prev.loaded)),
    };
  });
}

export function upsertAssistantItem(rawItem: AssistantItem): void {
  const item = normalizeAssistantItemSetupCard(rawItem);
  const activeServer = settingsStore.get().server;
  const epochNow = threadResetEpoch;
  if (!isOptimisticUserItem(item)) itemMutationSeqById.set(item.id, ++liveMutationSeq);
  if (typeof reconcileDeliveredClientId === "function") reconcileDeliveredClientId(item, activeServer, epochNow);
  assistantStore.set((prev) => {
    const failedPrefix = typeof FAILED_ASSISTANT_ITEM_PREFIX === "string" ? FAILED_ASSISTANT_ITEM_PREFIX : "failed-u-";
    const cleanedPrev = item.clientMessageId ? prev.items.filter((x) => !(x.id.startsWith(failedPrefix) && x.clientMessageId === item.clientMessageId)) : prev.items;
    const i = cleanedPrev.findIndex((x) => x.id === item.id);
    if (i >= 0) {
      const prevItem = cleanedPrev[i]!;
      const mergedItem = preserveConfirmedNoticeAck(prevItem, item);
      const next = cleanedPrev.slice();
      const moved = next[i]!.ts !== mergedItem.ts;
      next[i] = mergedItem;
      const nextItems = syncIncidentAckAcrossItems(moved ? byTime(next) : next, mergedItem, (id) => itemMutationSeqById.set(id, ++liveMutationSeq));
      return { ...prev, items: nextItems, ...reconcileDesktopUnread(prev, nextItems, mergedItem, didNoticeUpgradeToActionable(prevItem, mergedItem)) };
    }
    const matched = findMatchingPendingSend(item, activeServer, epochNow);
    if (matched) {
      matched.reconciled = true;
      const optIdx = cleanedPrev.findIndex((x) => x.id === matched.optId);
      const next = optIdx >= 0 ? cleanedPrev.slice() : [...cleanedPrev, item];
      if (optIdx >= 0) next[optIdx] = item;
      if (!prev.ready) optimisticBusyTurn = null;
      const nextItems = capAssistantItems(next);
      return { ...prev, items: nextItems, ...computeEffectiveBusyState(activeServer, epochNow), ...reconcileDesktopUnread(prev, nextItems, item, true) };
    }
    const items = syncIncidentAckAcrossItems(capAssistantItems([...cleanedPrev, item]), item, (id) => itemMutationSeqById.set(id, ++liveMutationSeq));
    if (item.role === "assistant") {
      if (!hasActiveUnreconciledSend(activeServer, epochNow)) optimisticBusyTurn = null;
      if (item.error) {
        serverBusy = false;
        serverBusyLabel = null;
        serverBusyMutationSeq = liveMutationSeq;
      }
      return { ...prev, items, ...computeEffectiveBusyState(activeServer, epochNow), ...reconcileDesktopUnread(prev, items, item, true) };
    }
    return { ...prev, items, ...reconcileDesktopUnread(prev, items, item, true) };
  });
}

async function assistantApi<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  const token = getActiveToken() ?? undefined;
  return restRequest<T>(server, path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    token,
    timeoutMs: init.timeoutMs ?? ASSISTANT_API_TIMEOUT_MS,
    ...(init.signal ? { signal: init.signal } : {}),
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

export function onAssistantFrame(f: ServerFrame): boolean {
  switch (f.type) {
    case "assistant_item":
      upsertAssistantItem(f.item);
      return true;
    case "assistant_busy": {
      const activeServer = settingsStore.get().server;
      serverBusy = f.busy;
      serverBusyLabel = f.busy ? (f.label ? sanitizeAssistantBusyLabel(f.label) : null) : null;
      serverBusyMutationSeq = ++liveMutationSeq;
      if (f.busy) {
        // Real server busy takes over seamlessly from any optimistic pre-busy latch.
        optimisticBusyTurn = null;
      } else if (!hasActiveUnreconciledSend(activeServer, threadResetEpoch)) {
        // Post-send explicit assistant_busy(false) clears the optimistic latch; a pre-send
        // assistant_busy(false) from an earlier turn finishing while a new send is still
        // unreconciled leaves optimisticBusyTurn intact so the new turn never flickers.
        optimisticBusyTurn = null;
      }
      const { busy, busyLabel } = computeEffectiveBusyState(activeServer, threadResetEpoch);
      assistantStore.set({ busy, busyLabel });
      return true;
    }
    case "assistant_reset":
      resetAssistantThreadFences("remote-reset");
      void loadAssistant({ force: true });
      return true;
    case "assistant_config":
      void loadAssistantConfig();
      return true;
    case "assistant_memories": {
      const nextRev = Number.isFinite(f.revision) ? f.revision : 0;
      assistantMemoryStore.set((prev) => ({
        ...prev,
        activeRevision: Math.max(prev.activeRevision, nextRev),
      }));
      assistantStore.set((prev) => ({
        ...prev,
        memorySummary: prev.memorySummary
          ? { ...prev.memorySummary, revision: Math.max(prev.memorySummary.revision, nextRev) }
          : prev.memorySummary,
      }));
      if (memoryWatchRefCount > 0 || assistantMemoryStore.get().loaded) {
        void refreshAssistantMemoriesAfterRemoteChange();
      }
      return true;
    }
    case "assistant_settings": {
      const nextSettings = normalizeAssistantSettings(f.settings);
      assistantStore.set({ settings: nextSettings, settingsHydrated: true });
      applySyncedAppearanceSettings(nextSettings, { fromWs: true });
      return true;
    }
    case "tea_message":
    case "tea_room_update":
    case "tea_event": {
      if (assistantStore.get().settings.teaHouseEnabled !== true) return false;
      for (const listener of teaFrameListeners) listener(f);
      return true;
    }
    case "social_phone_event": return dispatchSocialPhoneWsFrame(f);
    case "connector_ready":
    case "assistant_event": {
      if (f.type === "assistant_event" && f.item) upsertAssistantItem(f.item);
      assistantStore.set((prev) => ({ ...prev, items: applyConnectorReadyToItems(prev.items, f.event) }));
      if (publishConnectorReadyEvent(f.event)) void loadAssistantConfig();
      return true;
    }
    default: return false;
  }
}

export interface LoadAssistantOptions {
  /** Bypass the short refresh cooldown and supersede any stale in-flight request. */
  force?: boolean;
  /** Skip conditional `If-None-Match` (used only for explicit manual hard-reload / calibration). */
  bypassEtag?: boolean;
  /** Optional caller AbortSignal; skips starting if already aborted and detaches waiting on abort. */
  signal?: AbortSignal;
}

interface InFlightAssistantLoad {
  server: string;
  seq: number;
  controller: AbortController;
  canceled: boolean;
  promise: Promise<void>;
}

let assistantLoadSeq = 0;
let inFlightAssistantLoad: InFlightAssistantLoad | null = null;
let lastAssistantLoadAt = 0;
let lastAssistantLoadServer: string | null = null;
let lastObservedAssistantServer = settingsStore.get().server;
let configDevice = settingsStore.get().deviceId;
let pairingEpoch = 0;

// A→B→A is a new pairing too. A delayed reply cannot update its settings or calendar.
function capturePairing() {
  const epoch = pairingEpoch;
  const token = getActiveToken();
  return () => epoch === pairingEpoch && token === getActiveToken();
}

function cancelInFlightAssistantLoad(): void {
  if (!inFlightAssistantLoad) return;
  inFlightAssistantLoad.canceled = true;
  inFlightAssistantLoad.controller.abort();
  inFlightAssistantLoad = null;
}

/** Aborts any in-flight GET /v1/assistant request without recording a spurious error. */
export function abortAssistantLoad(): void {
  cancelInFlightAssistantLoad();
}

settingsStore.subscribe(() => {
  const nextServer = settingsStore.get().server;
  if (nextServer !== lastObservedAssistantServer || settingsStore.get().deviceId !== configDevice) {
    configDevice = settingsStore.get().deviceId;
    pairingEpoch++;
    clearAssistantAttachmentBlobCache();
  clearAssistantStateEtagCache();
    assistantConfigStore.set({ config: null, prompts: [], loaded: false, loading: false }); clearAcpDiscoveryCache();
  }
  if (nextServer !== lastObservedAssistantServer) {
    lastObservedAssistantServer = nextServer;
    if (inFlightAssistantLoad && inFlightAssistantLoad.server !== nextServer) {
      cancelInFlightAssistantLoad();
    }
    if (lastAssistantLoadServer !== nextServer) {
      lastAssistantLoadAt = 0;
      lastAssistantLoadServer = null;
    }
    resetAssistantThreadFences("server-switch");
    resetAssistantMemoryStoreState();
    clearPendingCustomNameDebounce();
    lastPushedCustomName = undefined;
  }
});

function awaitWithAbortSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

async function fetchAssistantStateAbortable(server: string, token: string | undefined, controller: AbortController, timeoutMs = ASSISTANT_API_TIMEOUT_MS): Promise<AssistantState> {
  return restRequest<AssistantState>(server, "/v1/assistant", { method: "GET", token, timeoutMs, signal: controller.signal });
}
void fetchAssistantStateAbortable;

export async function loadAssistant(opts: LoadAssistantOptions = {}): Promise<void> {
  if (opts.signal?.aborted) return;
  const server = settingsStore.get().server;
  if (!server) {
    cancelInFlightAssistantLoad();
    return;
  }
  if (isMockServer(server)) {
    applyAssistantState(mockApi.assistantState());
    return;
  }
  if (inFlightAssistantLoad && inFlightAssistantLoad.server !== server) {
    cancelInFlightAssistantLoad();
  }
  const force = opts.force === true;
  if (!force) {
    // Single-flight coalescing: share the active GET /v1/assistant request across rapid toggles.
    if (inFlightAssistantLoad && inFlightAssistantLoad.server === server) {
      return awaitWithAbortSignal(inFlightAssistantLoad.promise, opts.signal);
    }
    if (
      lastAssistantLoadServer === server &&
      lastAssistantLoadAt > 0 &&
      Date.now() - lastAssistantLoadAt < ASSISTANT_LOAD_MIN_COOLDOWN_MS
    ) {
      return;
    }
  } else if (inFlightAssistantLoad) {
    // Explicit force refresh supersedes any older in-flight load via AbortController.
    cancelInFlightAssistantLoad();
  }

  const seq = ++assistantLoadSeq;
  const startedMutationSeq = liveMutationSeq;
  const startedAppearanceSeq = localAppearanceSyncSeq;
  const startedEpoch = threadResetEpoch;
  const controller = new AbortController();
  const entry: InFlightAssistantLoad = {
    server,
    seq,
    controller,
    canceled: false,
    promise: Promise.resolve(),
  };
  const token = getActiveToken() ?? undefined;
  const allowConditional = !(opts as { bypassEtag?: boolean }).bypassEtag && assistantStore.get().loaded && assistantStore.get().items.length > 0;
  entry.promise = (async () => {
    try {
      const fetched = await fetchAssistantStateConditional({ server, token, controller, timeoutMs: ASSISTANT_API_TIMEOUT_MS, allowConditional });
      if (entry.canceled || seq !== assistantLoadSeq || threadResetEpoch !== startedEpoch || settingsStore.get().server !== server) return;
      if (fetched.notModified) {
        if (consumeOwnedAssistantLoadError(assistantStore.get().error)) assistantStore.set({ error: null });
        lastAssistantLoadAt = Date.now();
        lastAssistantLoadServer = server;
        return;
      }
      recordAssistantLoadError(null);
      const state = fetched.state;
      applyAssistantState(state, {
        startedMutationSeq,
        startedAppearanceSeq,
        epoch: startedEpoch,
        server,
      });
      lastAssistantLoadAt = Date.now();
      lastAssistantLoadServer = server;
    } catch (e) {
      if (
        entry.canceled ||
        seq !== assistantLoadSeq ||
        threadResetEpoch !== startedEpoch ||
        settingsStore.get().server !== server
      ) {
        return;
      }
      // Failed loads must never arm the 1.5s cooldown; otherwise WS welcome immediately skips recovery.
      const errMsg = (e as Error).message;
      recordAssistantLoadError(errMsg);
      assistantStore.set({ loaded: true, error: errMsg });
    } finally {
      if (inFlightAssistantLoad?.seq === seq) {
        inFlightAssistantLoad = null;
      }
    }
  })();
  inFlightAssistantLoad = entry;
  return awaitWithAbortSignal(entry.promise, opts.signal);
}

/** Builds the sanitized client-side sender-device hint attached to every desktop/Harmony/H5 assistant turn. */
export function buildDesktopAssistantSourceDeviceHint(): AssistantSourceDeviceHint {
  const clientKind: AssistantClientKind = isHarmony() ? "harmony" : isH5Web() ? "web" : "desktop";
  const viewerPlatform = normalizeAssistantViewerPlatform(detectPlatform()) ?? "unknown";
  const localHostId = clientKind === "desktop" ? localHostIdStore.get()?.trim() || undefined : undefined;
  return {
    clientKind,
    viewerPlatform,
    ...(localHostId ? { localHostId } : {}),
  };
}

export interface SendToAssistantOptions {
  images?: readonly AssistantImageUploadInput[]; previewAttachments?: readonly AssistantItemAttachment[];
  clientMessageId?: string; isRetry?: boolean; baselineUserIds?: ReadonlySet<string>;
  onFailedDelivery?: (info: { clientMessageId: string; text: string }) => "restored" | "retain";
  onDeliveredLater?: (clientMessageId: string) => void;
}
export async function sendToAssistant(text: string, opts?: SendToAssistantOptions): Promise<void> {
  const { server, deviceId } = settingsStore.get();
  if (!server) throw new Error("还没连上服务器");
  const textCheck = validateAssistantUserText(text, { maxChars: getActiveAssistantMaxTextChars() });
  if (!textCheck.ok) throw new Error(textCheck.message);
  const cleanText = textCheck.text, images = opts?.images?.length ? [...opts.images] : undefined;
  const previewAttachments = buildAssistantOptimisticPreviewAttachments(images, opts?.previewAttachments);
  const sourceDevice = buildDesktopAssistantSourceDeviceHint();
  if (isMockServer(server)) { upsertAssistantItem(mockApi.say(cleanText, sourceDevice, images)); applyAssistantState(mockApi.assistantState()); return; }
  const sendEpoch = threadResetEpoch;
  if (pendingLegacyStop && pendingLegacyStop.server === server && pendingLegacyStop.epoch === sendEpoch) {
    opts?.onFailedDelivery?.({ clientMessageId: "", text: cleanText });
    throw new Error(LEGACY_ASSISTANT_STOP_CONFLICT_MESSAGE);
  }
  const sendStopEpoch = stopEpoch, imageSig = buildAssistantImageSignature(images), prevRetry = lastRolledBackRetry;
  const sameAsRolledBack = Boolean(prevRetry && prevRetry.server === server && prevRetry.deviceId === deviceId && prevRetry.epoch === sendEpoch && prevRetry.text === cleanText && prevRetry.imageSig === imageSig && areAssistantImagesIdentical(images, prevRetry.images));
  const reuseRetry = !opts?.clientMessageId && sameAsRolledBack;
  const isRetryAttempt = reuseRetry || Boolean(opts?.isRetry) || Boolean(opts?.clientMessageId && sameAsRolledBack && opts.clientMessageId.trim() === prevRetry!.clientMessageId);
  const clientMessageId = opts?.clientMessageId?.trim() || (reuseRetry ? prevRetry!.clientMessageId : createAssistantClientMessageId("dmsg"));
  const baselineUserIds = (isRetryAttempt ? (opts?.baselineUserIds ?? prevRetry?.baselineUserIds) : undefined) ?? new Set(assistantStore.get().items.filter((x) => x.role === "user" && isAssistantChatItem(x) && !isOptimisticUserItem(x)).map((x) => x.id));
  const idempotentSupported = Boolean(serverSendCapabilities?.server === server && serverSendCapabilities.caps.clientMessageId);
  if (isRetryAttempt && !idempotentSupported) {
    const check = await verifyLegacyAssistantRetryDelivered(() => assistantApi<AssistantState>("/v1/assistant"), { server, deviceId, epoch: sendEpoch, clientMessageId, text: cleanText, attachmentCount: images?.length ?? 0, attachmentNames: images?.map((i) => i.name), baselineUserIds });
    if (threadResetEpoch !== sendEpoch || settingsStore.get().server !== server) return;
    if (!check.ok) { opts?.onFailedDelivery?.({ clientMessageId, text: cleanText }); throw new Error(LEGACY_ASSISTANT_RETRY_VERIFY_ERROR); }
    applyAssistantState(check.state, { epoch: sendEpoch, server });
    if (check.delivered) { lastRolledBackRetry = null; failedRetryListeners.delete(clientMessageId); return; }
  }
  lastRolledBackRetry = null; failedRetryListeners.delete(clientMessageId);
  const optId = `${OPTIMISTIC_ITEM_PREFIX}${Date.now().toString(36)}_${++optimisticSendSeq}`;
  const sendRecord: PendingOptimisticSend = { optId, server, deviceId, epoch: sendEpoch, clientMessageId, text: cleanText, attachmentCount: images?.length ?? 0, attachmentNames: images?.map((i) => i.name), baselineUserIds, reconciled: false };
  const optimisticItem: AssistantItem = { id: optId, ts: Date.now(), role: "user", text: cleanText, clientMessageId, via: "text", ...(previewAttachments?.length ? { attachments: previewAttachments } : {}) };
  pendingOptimisticSends.set(optId, sendRecord);
  const sendMutationSeq = ++liveMutationSeq;
  if (assistantStore.get().ready) optimisticBusyTurn = { server, epoch: sendEpoch, sendMutationSeq };
  assistantStore.set((prev) => ({
    ...prev, items: capAssistantItems([...prev.items.filter((x) => !(x.id.startsWith(FAILED_ASSISTANT_ITEM_PREFIX) && x.clientMessageId === clientMessageId)), optimisticItem]),
    ...computeEffectiveBusyState(server, sendEpoch),
  }));
  try {
    const r = await assistantApi<{ item: AssistantItem }>("/v1/assistant/messages", { body: { text: cleanText, clientMessageId, ...(images?.length ? { images } : {}), sourceDevice }, timeoutMs: images?.length ? ASSISTANT_UPLOAD_TIMEOUT_MS : ASSISTANT_API_TIMEOUT_MS });
    pendingOptimisticSends.delete(optId);
    if (threadResetEpoch !== sendEpoch || settingsStore.get().server !== server) return;
    const stoppedWhileInFlight = stopEpoch !== sendStopEpoch;
    if (stoppedWhileInFlight && optimisticBusyTurn?.sendMutationSeq === sendMutationSeq) optimisticBusyTurn = null;
    const canonicalItem = normalizeAssistantItemSetupCard(r.item);
    reconcileDeliveredClientId(canonicalItem, server, sendEpoch);
    itemMutationSeqById.set(canonicalItem.id, ++liveMutationSeq);
    assistantStore.set((prev) => {
      const hasCanonical = prev.items.some((x) => x.id === canonicalItem.id);
      const filtered = prev.items.filter((x) => x.id !== optId && !(x.id.startsWith(FAILED_ASSISTANT_ITEM_PREFIX) && x.clientMessageId === clientMessageId));
      const next = hasCanonical ? filtered.map((x) => (x.id === canonicalItem.id ? canonicalItem : x)) : [...filtered, canonicalItem];
      if (!prev.ready && optimisticBusyTurn?.sendMutationSeq === sendMutationSeq) optimisticBusyTurn = null;
      const capped = capAssistantItems(next), unreadPatch = reconcileDesktopUnread(prev, capped, canonicalItem, !hasCanonical), effective = computeEffectiveBusyState(server, sendEpoch);
      if (stoppedWhileInFlight) return { ...prev, items: capped, busy: prev.busy ? effective.busy : false, busyLabel: prev.busy ? effective.busyLabel : null, ...unreadPatch };
      return { ...prev, items: capped, ...effective, ...unreadPatch };
    });
  } catch (err) {
    const current = pendingOptimisticSends.get(optId);
    pendingOptimisticSends.delete(optId);
    if (threadResetEpoch !== sendEpoch || settingsStore.get().server !== server) return;
    const stoppedWhileInFlight = stopEpoch !== sendStopEpoch;
    if (current?.reconciled) { if (stoppedWhileInFlight && optimisticBusyTurn?.sendMutationSeq === sendMutationSeq) optimisticBusyTurn = null; return; }
    if (optimisticBusyTurn?.sendMutationSeq === sendMutationSeq) optimisticBusyTurn = null;
    const retainFailed = opts?.onFailedDelivery?.({ clientMessageId, text: cleanText }) === "retain";
    const failedId = `${FAILED_ASSISTANT_ITEM_PREFIX}${optId.slice(OPTIMISTIC_ITEM_PREFIX.length)}`;
    if (retainFailed) {
      const failedItem: AssistantItem = { ...optimisticItem, id: failedId, error: true };
      retainedFailedSends.set(failedId, { id: failedId, server, deviceId, epoch: sendEpoch, item: failedItem, images, baselineUserIds });
      assistantStore.set((prev) => { const { busy, busyLabel } = computeEffectiveBusyState(server, sendEpoch); return { ...prev, items: capAssistantItems([...prev.items.filter((x) => x.id !== optId), failedItem]), busy: stoppedWhileInFlight && !prev.busy ? false : busy, busyLabel: stoppedWhileInFlight && !prev.busy ? null : busyLabel }; });
    } else {
      const retryRec: RolledBackRetryRecord = { server, deviceId, epoch: sendEpoch, clientMessageId, text: cleanText, imageSig, images, baselineUserIds, onDelivered: () => opts?.onDeliveredLater?.(clientMessageId) };
      lastRolledBackRetry = retryRec; failedRetryListeners.set(clientMessageId, retryRec);
      assistantStore.set((prev) => { const { busy, busyLabel } = computeEffectiveBusyState(server, sendEpoch); return { ...prev, items: prev.items.filter((x) => x.id !== optId), busy: stoppedWhileInFlight && !prev.busy ? false : busy, busyLabel: stoppedWhileInFlight && !prev.busy ? null : busyLabel }; });
    }
    throw err;
  }
}
export async function retryFailedAssistantSend(failedId: string): Promise<void> {
  const rec = retainedFailedSends.get(failedId); if (!rec) return; retainedFailedSends.delete(failedId);
  await sendToAssistant(rec.item.text, { images: rec.images, previewAttachments: rec.item.attachments, clientMessageId: rec.item.clientMessageId, isRetry: true, baselineUserIds: rec.baselineUserIds, onFailedDelivery: () => "retain" });
}
export function dismissFailedAssistantSend(failedId: string): void { retainedFailedSends.delete(failedId); assistantStore.set((prev) => ({ ...prev, items: prev.items.filter((x) => x.id !== failedId) })); }
export async function stopAssistantTurn(): Promise<AssistantStopResponse> {
  const server = settingsStore.get().server, stopResetEpoch = threadResetEpoch;
  const target = resolveAssistantStopTarget(pendingOptimisticSends.values(), assistantStore.get().items, { server, epoch: stopResetEpoch });
  const hadPendingSend = Boolean(target?.clientMessageId && [...pendingOptimisticSends.values()].some((e) => !e.reconciled && !e.stopped && e.clientMessageId === target.clientMessageId));
  const scopedStopSupported = Boolean(server && serverSendCapabilities?.server === server && serverSendCapabilities.caps.scopedStop);
  stopEpoch += 1; for (const entry of pendingOptimisticSends.values()) entry.stopped = true; optimisticBusyTurn = null;
  if (server && isMockServer(server)) {
    serverBusy = false; serverBusyLabel = null; serverBusyMutationSeq = ++liveMutationSeq; assistantStore.set((prev) => ({ ...prev, busy: false, busyLabel: null }));
    const res = mockApi.stopAssistant(); applyAssistantState(mockApi.assistantState()); return res;
  }
  const body = buildAssistantStopRequestBody(target);
  if (scopedStopSupported) {
    serverBusy = false; serverBusyLabel = null; serverBusyMutationSeq = ++liveMutationSeq; assistantStore.set((prev) => ({ ...prev, busy: false, busyLabel: null }));
    return formatScopedAssistantStopResponse(await assistantApi<AssistantStopResponse>("/v1/assistant/stop", { method: "POST", body }), hadPendingSend);
  }
  clearPendingLegacyStop(); const controller = new AbortController();
  if (server) pendingLegacyStop = { server, epoch: stopResetEpoch, controller };
  assistantStore.set((prev) => ({ ...prev, busy: true, busyLabel: "正在停止上一轮…" }));
  let stopConfirmed = false;
  try {
    const res = await runBoundedLegacyAssistantStop((signal) => assistantApi<AssistantStopResponse>("/v1/assistant/stop", { method: "POST", body, signal }), { hadPendingSend, controller });
    if (res.ok === false) throw new Error(LEGACY_ASSISTANT_STOP_UNCONFIRMED_ERROR);
    stopConfirmed = true;
    return res;
  } finally {
    if (pendingLegacyStop?.controller === controller) pendingLegacyStop = null;
    if (threadResetEpoch === stopResetEpoch && settingsStore.get().server === server) {
      serverBusy = !stopConfirmed; serverBusyLabel = stopConfirmed ? null : "停止尚未确认，请刷新或重试"; serverBusyMutationSeq = ++liveMutationSeq;
      assistantStore.set((prev) => ({ ...prev, busy: serverBusy, busyLabel: serverBusyLabel }));
    }
  }
}

export async function decideAssistantAction(id: string, decision: "confirm" | "cancel"): Promise<void> {
  const r = await assistantApi<{ item: AssistantItem }>(`/v1/assistant/actions/${encodeURIComponent(id)}`, {
    body: { decision },
  });
  upsertAssistantItem(r.item);
}

export interface AckIncidentResult {
  ok: boolean;
  error?: string;
}

/**
 * Acknowledges an urgent incident (Ack-Stop): optimistically updates matching notice AND ordinary
 * assistant items, persists via Relay `POST /v1/assistant/incidents/ack`, and atomically rolls back
 * to the exact pre-ack snapshot if the request fails (HTTP 4xx/5xx or network error) so the user
 * can always retry without false "已停止" confirmation copy.
 */
export async function ackAssistantIncident(
  incidentKey: string,
  channel: AssistantOriginChannel = "app",
): Promise<AckIncidentResult> {
  const cleanKey = incidentKey.trim();
  if (!cleanKey) return { ok: false, error: "缺少事件标识" };
  const nowTs = Date.now();
  const matchesKey = (it: AssistantItem): boolean =>
    Boolean(
      (it.notice &&
        (it.notice.incidentKey === cleanKey || it.notice.dedupKey === cleanKey || it.notice.id === cleanKey)) ||
        it.incidentKey === cleanKey,
    );

  // Snapshot prior matching items and only their unread subset so rollback never resurrects unrelated read notices.
  const priorSnap = assistantStore.get();
  const clearEpochBefore = unreadClearEpoch;
  const resetEpochBefore = threadResetEpoch;
  const seqBeforeAck = liveMutationSeq;
  const priorById = new Map<string, AssistantItem>();
  for (const it of priorSnap.items) {
    if (matchesKey(it)) priorById.set(it.id, { ...it, ...(it.notice ? { notice: { ...it.notice } } : {}) });
  }
  const priorAckedUnreadIds = priorSnap.unread > 0 ? priorSnap.unreadNoticeIds.filter((id) => priorById.has(id)) : [];

  assistantStore.set((prev) => {
    const nextItems = prev.items.map((it) => {
      if (!matchesKey(it)) return it;
      const patch = { acknowledged: true, acknowledgedAt: nowTs, acknowledgedBy: "Herdr Pocket" };
      return { ...it, ...patch, ...(it.notice ? { notice: { ...it.notice, ...patch } } : {}) };
    });
    return { ...prev, items: nextItems, ...reconcileDesktopUnread(prev, nextItems) };
  });

  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) return { ok: true };
  try {
    await assistantApi("/v1/assistant/incidents/ack", {
      method: "POST",
      body: { incidentKey: cleanKey, channel },
    });
    return { ok: true };
  } catch (err) {
    // Atomic rollback to pre-ack snapshot on HTTP 500 / network error without undoing newer confirmed remote acks.
    if (threadResetEpoch === resetEpochBefore && settingsStore.get().server === server) {
      assistantStore.set((prev) => {
        const { nextItems, restoredUnreadIds } = rollbackFailedIncidentAckItems({ currentItems: prev.items, priorById, itemMutationSeqById, seqBeforeAck, priorAckedUnreadIds });
        const baseIds = prev.unread > 0 ? prev.unreadNoticeIds : [];
        const canRestore = unreadClearEpoch === clearEpochBefore && !isAssistantWatching() && restoredUnreadIds.length > 0;
        const mergedIds = canRestore ? [...baseIds, ...restoredUnreadIds] : baseIds;
        return {
          ...prev,
          items: nextItems,
          ...reconcileAssistantUnreadIds({ prevUnreadIds: mergedIds, prevUnreadCount: mergedIds.length, nextItems, watching: isAssistantWatching() }),
        };
      });
    }
    const rawMsg = err instanceof Error ? err.message : String(err || "确认失败");
    return {
      ok: false,
      error: rawMsg && !rawMsg.includes("/v1/") ? rawMsg : "确认失败，请点击重试",
    };
  }
}

export async function clearAssistantThread(): Promise<void> {
  const server = settingsStore.get().server;
  const clearEpoch = threadResetEpoch;
  if (server && isMockServer(server)) {
    mockApi.clearAssistant();
    resetAssistantThreadFences("reset-clear");
    return;
  }
  await assistantApi("/v1/assistant/thread", { method: "DELETE" });
  if (settingsStore.get().server !== server || threadResetEpoch !== clearEpoch) {
    // Either switched server or a WS assistant_reset already cleared and possibly accepted newer turns.
    return;
  }
  resetAssistantThreadFences("reset-clear");
}

export async function deleteAssistantReminder(id: string): Promise<void> {
  await assistantApi(`/v1/assistant/reminders/${encodeURIComponent(id)}`, { method: "DELETE" });
  assistantStore.set((prev) => ({ ...prev, reminders: prev.reminders.filter((r) => r.id !== id) }));
}

let configLoadSeq = 0;
let lastPublishedConfigSeq = 0;

function publishConfig(config: AssistantConfigView, seq?: number) {
  const current = assistantConfigStore.get().config;
  if (current && config.rev < current.rev) return;
  if (current && config.rev === current.rev && seq !== undefined && seq < lastPublishedConfigSeq) {
    // Reject slower out-of-order response at the same rev so stale connecting never overwrites newer connected.
    return;
  }
  if (seq !== undefined) {
    lastPublishedConfigSeq = Math.max(lastPublishedConfigSeq, seq);
  } else {
    lastPublishedConfigSeq = ++configLoadSeq;
  }
  assistantConfigStore.set({ config });
  pruneConnectorReadyByActiveKinds(new Set((config.connectors ?? []).filter((c) => c.enabled && c.lastTestOk !== false).map((c) => c.kind)));
}

export async function loadAssistantConfig(): Promise<boolean> {
  const server = settingsStore.get().server;
  if (!server) return false;
  const current = capturePairing();
  const mySeq = ++configLoadSeq;
  assistantConfigStore.set({ loading: true });
  try {
    if (isMockServer(server)) {
      lastPublishedConfigSeq = Math.max(lastPublishedConfigSeq, mySeq);
      assistantConfigStore.set({ config: mockApi.configView(), prompts: mockApi.prompts(), loaded: true, loading: false });
      return true;
    }
    const [config, promptsRes] = await Promise.all([
      assistantApi<AssistantConfigView>("/v1/assistant/config"),
      assistantApi<{ prompts: PromptView[] }>("/v1/assistant/prompts").catch(() => ({ prompts: [] })),
    ]);
    if (!current()) return false;
    if (!Number.isInteger(config?.rev)) throw new Error("Invalid assistant settings");
    publishConfig(config, mySeq);
    if (mySeq >= lastPublishedConfigSeq) {
      assistantConfigStore.set({ prompts: promptsRes.prompts, loaded: true, loading: false });
    } else {
      assistantConfigStore.set({ loaded: true, loading: false });
    }
    return true;
  } catch {
    if (current()) assistantConfigStore.set({ loading: false });
    return false;
  }
}

export async function saveAssistantConfig(patch: AssistantConfigChange): Promise<AssistantConfigView> {
  const server = settingsStore.get().server;
  const current = capturePairing();
  const mySeq = ++configLoadSeq;
  const view = server && isMockServer(server)
    ? mockApi.saveConfig(patch)
    : await assistantApi<AssistantConfigView>("/v1/assistant/config", { body: patch });
  if (!current()) throw new Error("连接已切换，请重新打开助理设置");
  if (!Number.isInteger(view?.rev)) throw new Error("中继未确认保存，请检查连接");
  if (lastQueuedConfig && view.rev >= lastQueuedConfig.config.rev) {
    lastQueuedConfig = null;
  }
  publishConfig(view, mySeq);
  return view;
}

function isAssistantConfigRevConflict(error: unknown): boolean {
  const { code, status, message } = (error ?? {}) as { code?: string; status?: number; message?: string };
  if (code === "conflict" || status === 409) return true;
  return /\b409\b|conflict|rev|已更新|版本冲突/i.test(String(message ?? ""));
}

let configSaveEpoch = 0;
let configSaveTail: Promise<void> = Promise.resolve();
let lastQueuedConfig: { pairing: number; config: AssistantConfigView } | null = null;

async function postAssistantConfigRaw(
  patch: AssistantConfigChange,
  isCurrentPairing: () => boolean,
): Promise<AssistantConfigView> {
  const server = settingsStore.get().server;
  const view = server && isMockServer(server)
    ? mockApi.saveConfig(patch)
    : await assistantApi<AssistantConfigView>("/v1/assistant/config", { body: patch });
  if (!isCurrentPairing()) throw new Error("连接已切换，请重新打开助理设置");
  if (!Number.isInteger(view?.rev)) throw new Error("中继未确认保存，请检查连接");
  return view;
}

function latestKnownAssistantConfig(myPairing: number): AssistantConfigView | null {
  const storeCfg = assistantConfigStore.get().config;
  const queuedCfg = lastQueuedConfig?.pairing === myPairing ? lastQueuedConfig.config : null;
  if (storeCfg && queuedCfg) {
    return queuedCfg.rev >= storeCfg.rev ? queuedCfg : storeCfg;
  }
  return queuedCfg ?? storeCfg ?? null;
}

/**
 * Persists an assistant config patch serially with a monotonic epoch (`configSaveEpoch`) and
 * one-shot rev reload & retry on 409 conflict:
 * - Rapid consecutive engine/model clicks are serialized & coalesced so superseded queued clicks
 *   do not issue redundant writes.
 * - An in-flight click that hits a 409 conflict immediately aborts its retry if a newer epoch has
 *   superseded it, preventing stale clicks from clobbering a newer selection.
 */
export async function saveAssistantConfigWithRevRetry(
  buildPatch: (latest: AssistantConfigView) => AssistantConfigChange,
): Promise<AssistantConfigView> {
  const myEpoch = ++configSaveEpoch;
  const myPairing = pairingEpoch;
  const current = capturePairing();

  const run = async (): Promise<AssistantConfigView> => {
    const returnLatest = (fallback: AssistantConfigView | null): AssistantConfigView => {
      const latest = latestKnownAssistantConfig(myPairing) ?? fallback;
      if (latest) return latest;
      throw new Error("尚未加载助理设置，请稍后重试");
    };

    if (myEpoch !== configSaveEpoch) {
      return returnLatest(null);
    }

    let initial = latestKnownAssistantConfig(myPairing);
    if (!initial) {
      await loadAssistantConfig();
      if (!current()) throw new Error("连接已切换，请重新打开助理设置");
      if (myEpoch !== configSaveEpoch) return returnLatest(null);
      initial = latestKnownAssistantConfig(myPairing);
    }
    if (!initial) throw new Error("尚未加载助理设置，请稍后重试");

    try {
      const saveSeq = ++configLoadSeq;
      const view = await postAssistantConfigRaw(buildPatch(initial), current);
      lastQueuedConfig = { pairing: myPairing, config: view };
      if (myEpoch === configSaveEpoch) {
        publishConfig(view, saveSeq);
      }
      return view;
    } catch (err) {
      if (!isAssistantConfigRevConflict(err)) {
        if (myEpoch === configSaveEpoch && lastQueuedConfig?.pairing === myPairing) {
          publishConfig(lastQueuedConfig.config);
        }
        throw err;
      }
      if (lastQueuedConfig?.pairing === myPairing) lastQueuedConfig = null;
      // Superseded older click hit 409: abort retry immediately so it never clobbers the newer choice.
      if (myEpoch !== configSaveEpoch) {
        return returnLatest(initial);
      }
      await loadAssistantConfig();
      if (!current()) throw new Error("连接已切换，请重新打开助理设置");
      if (myEpoch !== configSaveEpoch) {
        return returnLatest(initial);
      }
      const refreshed = latestKnownAssistantConfig(myPairing);
      if (!refreshed) throw err;
      const retrySeq = ++configLoadSeq;
      const view = await postAssistantConfigRaw(buildPatch(refreshed), current);
      lastQueuedConfig = { pairing: myPairing, config: view };
      if (myEpoch === configSaveEpoch) {
        publishConfig(view, retrySeq);
      }
      return view;
    }
  };

  const prev = configSaveTail;
  let release!: () => void;
  configSaveTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await run();
  } finally {
    release();
  }
}

export { ACP_CLIENT_EMPTY_RETRY_MS, ACP_CLIENT_FASTSCAN_SWR_FRESH_MS, ACP_CLIENT_SWR_FRESH_MS };

function buildDesktopMockAcpHarnesses(deviceId?: string): AcpHarnessesResult {
  const readyIds = new Set(["claude", "codex", "omp", "opencode", "gemini", "cursor", "prime", "kimi"]);
  return {
    deviceId: deviceId ?? "mock-mac",
    deviceName: "MacBook Pro",
    harnesses: [
      { id: "claude", label: "Claude Code", command: "claude", args: [], available: true, recommended: true, version: "builtin-cli-acp-1", supportsModelSelect: true, supportsSessionResume: true, models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", isDefault: true }] },
      { id: "codex", label: "Codex", command: "codex", args: ["exec"], available: true, version: "builtin-cli-acp-1", supportsModelSelect: true, supportsSessionResume: true, models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true }] },
      { id: "omp", label: "OMP", command: "omp", args: ["acp"], available: true, version: "19.7.0", supportsModelSelect: true, supportsSessionResume: true },
      { id: "opencode", label: "OpenCode", command: "opencode", args: ["acp"], available: true, version: "1.3.2", supportsModelSelect: true, supportsSessionResume: true },
      { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"], available: true, version: "0.28.0", supportsModelSelect: true, supportsSessionResume: true },
      { id: "cursor", label: "Cursor", command: "cursor-agent", args: ["acp"], available: true, version: "1.9.0", supportsModelSelect: true, supportsSessionResume: true },
      { id: "prime", label: "Prime", command: "prime", args: ["--mode", "acp"], available: true, version: "0.14.0", supportsModelSelect: true, supportsSessionResume: true },
      { id: "kimi", label: "Kimi CLI", command: "kimi", args: ["acp"], available: readyIds.has("kimi"), version: "1.4.0", supportsModelSelect: true, supportsSessionResume: true },
    ],
  };
}

const desktopAcpCatalog = createAcpCatalogClient({
  getServer: () => settingsStore.get().server,
  getEpoch: () => pairingEpoch,
  isMock: (server) => isMockServer(server),
  mockHarnesses: buildDesktopMockAcpHarnesses,
  requestApi: (path, opts) => assistantApi(path, opts),
});

export const {
  subscribeAcpCatalogCache,
  subscribeAcpModelsCache,
  useAcpCatalogCacheVersion,
  useAcpModelsCacheVersion,
  getAcpCatalogClearGen,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  getAcpModelsRetryAfterMs,
  clearAcpDiscoveryCache,
  fetchAcpHarnesses,
  fetchAcpModels,
} = desktopAcpCatalog;

export async function fetchSideAssistantAudit(limit = 30): Promise<SideAssistantAuditEntry[]> {
  if (isMockServer(settingsStore.get().server)) return [];
  const res = await assistantApi<{ items?: SideAssistantAuditEntry[] }>(
    `/v1/assistant/side-audit?limit=${encodeURIComponent(String(limit))}`,
  ).catch(() => null);
  return Array.isArray(res?.items) ? res.items : [];
}

// Match the relay's calendar markers. Presentation and fallback use the same schedule.
export const PRESET_AUTOMATIONS = [
  { id: "daily_memory_digest", title: "每日复盘", schedule: "22:30",
    desc: "整理今天的记忆和日程。" },
  { id: "morning_briefing", title: "早间速览", schedule: "09:30",
    desc: "看看今天先做什么。" },
  { id: "rss_source_digest", title: "订阅巡检", schedule: "14:00",
    desc: "只提醒重要的新消息。" },
] as const;

const DESKTOP_HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function normalizeDesktopStartHHMM(raw: string | undefined): string | null {
  if (!raw) return null;
  const first = raw.split("-")[0]?.trim() ?? "";
  const m = DESKTOP_HHMM_RE.exec(first);
  if (!m) return null;
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
}

export function buildDesktopDailyPresetRecurrence(schedule: string, now: number = Date.now()): WorkspaceTaskRecurrence {
  const norm = normalizeDesktopStartHHMM(schedule) ?? "09:30";
  const offset = -new Date(now).getTimezoneOffset();
  return {
    kind: "daily",
    times: [norm],
    tzOffsetMinutes: offset === 0 ? 0 : offset,
  };
}

export function activePresetTask(tasks: readonly TaskCard[], id: string) {
  return tasks.find(t => t.status !== "done" && t.sourceRef === `preset:${id}`);
}

function isHealthyActivePreset(tasks: readonly TaskCard[], id: string, todayKey: string): boolean {
  const marker = `preset:${id}`;
  const matches = tasks.filter(t => t.sourceRef === marker);
  if (matches.length !== 1) return false;
  const task = matches[0]!;
  if (task.recurrence?.paused) return true;
  if (task.status === "done") return false;
  if (!task.recurrence) return false;
  if (task.triggerAssistant !== true) return false;
  if (task.dateKey === "backlog" || task.dateKey < todayKey) return false;
  if (task.triggerAt !== undefined && (task.lastTriggeredAt ?? 0) >= task.triggerAt) return false;
  return true;
}

function missingAssistantRoute(error: unknown): boolean {
  const { code, message, httpStatus } = (error ?? {}) as { code?: string; message?: string; httpStatus?: number };
  return (
    httpStatus === 404 ||
    code === "not_found" ||
    (code === "internal" && /^(?:(?:http )?404(?: not found)?|not found)$/i.test(message?.trim() ?? ""))
  );
}

/** True when an older relay rejects newer onboarding/lifecycle routes or fields with HTTP 404/400/unsupported. */
export function isLegacyRelayOnboardingError(error: unknown): boolean {
  if (missingAssistantRoute(error)) return true;
  const { code, message, httpStatus } = (error ?? {}) as { code?: string; message?: string; httpStatus?: number };
  if (httpStatus === 400 || code === "bad_request" || code === "unsupported") return true;
  const msg = message?.trim() ?? "";
  return /^(?:(?:http )?400(?: bad request)?|bad request)$/i.test(msg);
}

export const LEGACY_RELAY_ONBOARDING_LOCAL_TOAST =
  "当前中继版本较旧，引导完成状态已保存在本机，建议升级中继";

const LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY = "herdr.assistantOnboardingDismissedByServer.v1";
const MAX_LOCAL_ONBOARDING_DISMISSED_SERVERS = 64;

export type LocalOnboardingDismissalStatus = "completed" | "skipped";

interface LocalOnboardingDismissalRecord {
  status: LocalOnboardingDismissalStatus;
  flowVersion: number;
  updatedAt: number;
}

const localOnboardingDismissedByServer = new Map<string, LocalOnboardingDismissalRecord>();

function normalizeOnboardingServerKey(server?: string | null): string {
  const clean = (server ?? "").trim();
  if (!clean) return "";
  return normalizeServer(clean).toLowerCase();
}

function readLocalOnboardingDismissalMapFromStorage(): Record<string, LocalOnboardingDismissalRecord> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, LocalOnboardingDismissalRecord> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const rec = v as { status?: unknown; flowVersion?: unknown; updatedAt?: unknown };
      if (rec.status !== "completed" && rec.status !== "skipped") continue;
      const key = normalizeOnboardingServerKey(k);
      if (!key) continue;
      out[key] = {
        status: rec.status,
        flowVersion: typeof rec.flowVersion === "number" && Number.isFinite(rec.flowVersion) ? rec.flowVersion : ASSISTANT_ONBOARDING_FLOW_VERSION,
        updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

function persistLocalOnboardingDismissals(): void {
  if (typeof localStorage === "undefined") return;
  try {
    const entries = [...localOnboardingDismissedByServer.entries()].slice(-MAX_LOCAL_ONBOARDING_DISMISSED_SERVERS);
    const obj: Record<string, LocalOnboardingDismissalRecord> = {};
    for (const [k, v] of entries) obj[k] = v;
    localStorage.setItem(LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // Ignore storage quota/security errors cleanly.
  }
}

function hydrateLocalOnboardingDismissalsOnce(): void {
  const fromStorage = readLocalOnboardingDismissalMapFromStorage();
  for (const [k, v] of Object.entries(fromStorage)) {
    if (!localOnboardingDismissedByServer.has(k)) {
      localOnboardingDismissedByServer.set(k, v);
    }
  }
}

hydrateLocalOnboardingDismissalsOnce();

export function isLocalAssistantOnboardingDismissed(server?: string | null): boolean {
  const key = normalizeOnboardingServerKey(server !== undefined ? server : settingsStore.get().server);
  if (!key) return false;
  let rec = localOnboardingDismissedByServer.get(key);
  if (!rec) {
    const stored = readLocalOnboardingDismissalMapFromStorage()[key];
    if (stored) {
      localOnboardingDismissedByServer.set(key, stored);
      rec = stored;
    }
  }
  return Boolean(rec && rec.flowVersion >= ASSISTANT_ONBOARDING_FLOW_VERSION);
}

export function markLocalAssistantOnboardingDismissed(
  server: string | null | undefined,
  status: LocalOnboardingDismissalStatus = "completed",
): void {
  const key = normalizeOnboardingServerKey(server !== undefined ? server : settingsStore.get().server);
  if (key) {
    if (!localOnboardingDismissedByServer.has(key) && localOnboardingDismissedByServer.size >= MAX_LOCAL_ONBOARDING_DISMISSED_SERVERS) {
      const oldest = localOnboardingDismissedByServer.keys().next().value;
      if (oldest !== undefined) localOnboardingDismissedByServer.delete(oldest);
    }
    localOnboardingDismissedByServer.set(key, {
      status,
      flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
      updatedAt: Date.now(),
    });
    persistLocalOnboardingDismissals();
  }

  assistantOnboardingModalStore.set((prev) => ({
    ...prev,
    manualOpen: false,
    dismissSeq: prev.dismissSeq + 1,
  }));

  const activeKey = normalizeOnboardingServerKey(settingsStore.get().server);
  if (key && key === activeKey) {
    const cfg = assistantConfigStore.get().config;
    if (cfg && cfg.onboardingCompleted !== true) {
      assistantConfigStore.set((prev) =>
        prev.config ? { ...prev, config: { ...prev.config, onboardingCompleted: true } } : prev,
      );
    }
    const live = liveStore.get();
    const now = Date.now();
    if (live.lifecycle) {
      if (live.lifecycle.onboarding.status !== status) {
        liveStore.set({
          lifecycle: sanitizeUserLifecycleState({
            ...live.lifecycle,
            onboarding: {
              ...live.lifecycle.onboarding,
              status,
              flowVersion: Math.max(live.lifecycle.onboarding.flowVersion, ASSISTANT_ONBOARDING_FLOW_VERSION),
              updatedAt: now,
              ...(status === "completed" ? { completedAt: now } : {}),
            },
          }),
        });
      }
    } else if (live.lifecycleLegacyFallback) {
      liveStore.set({
        lifecycle: sanitizeUserLifecycleState({
          onboarding: {
            status,
            flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
            lastStep: "ready",
            updatedAt: now,
            ...(status === "completed" ? { completedAt: now } : {}),
          },
        }),
        lifecycleLegacyFallback: true,
        lifecycleServerSynced: true,
      });
    }
  }
}

export function clearLocalAssistantOnboardingDismissed(server?: string | null): void {
  if (server === undefined || server === null) {
    localOnboardingDismissedByServer.clear();
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(LOCAL_ONBOARDING_DISMISSED_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    return;
  }
  const key = normalizeOnboardingServerKey(server);
  if (!key) return;
  localOnboardingDismissedByServer.delete(key);
  persistLocalOnboardingDismissals();
}

export function assistantActionError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : "";
  if (missingAssistantRoute(error) || /not found|\b404\b/i.test(message)) return "当前中继未提供此功能，请升级中继后再试";
  return message && !message.includes("/v1/") ? message : fallback;
}

export interface AssistantOnboardingModalState {
  manualOpen: boolean;
  dismissSeq: number;
}

export const assistantOnboardingModalStore = createStore<AssistantOnboardingModalState>({
  manualOpen: false,
  dismissSeq: 0,
});

export function openAssistantOnboardingModal(): void {
  assistantOnboardingModalStore.set((prev) => ({ ...prev, manualOpen: true }));
}

export function closeAssistantOnboardingModal(): void {
  assistantOnboardingModalStore.set((prev) => ({ ...prev, manualOpen: false }));
}

/**
 * Pure deterministic gate (zero magic timers) for auto-opening the 3-step Assistant onboarding modal.
 * Never flashes before the relay sends `welcome.lifecycle` (or legacy fallback resolves).
 * Never auto-opens on app launch / work view (`inAssistantView === false`) — ONLY opens when the
 * user actually enters the Assistant view (`inAssistantView !== false`).
 * Honors per-server local dismissal latch (`localDismissed` / `isLocalAssistantOnboardingDismissed`)
 * so legacy relays without `/v1/lifecycle` or `onboardingCompleted` persistence NEVER lock the user
 * in an infinite modal loop.
 */
export function shouldAutoOpenDesktopAssistantOnboarding(params: {
  bootReady: boolean;
  hasServer: boolean;
  guideOpen: boolean;
  lifecycleServerSynced: boolean;
  lifecycle: UserLifecycleState | null;
  lifecycleLegacyFallback: boolean;
  configLoaded: boolean;
  legacyOnboardingCompleted?: boolean;
  server?: string | null;
  inAssistantView?: boolean;
  localDismissed?: boolean;
}): boolean {
  if (!params.bootReady || !params.hasServer || params.guideOpen) return false;
  if (params.inAssistantView === false || params.localDismissed === true) return false;
  if (!params.lifecycleServerSynced) return false;
  const effectiveServer = params.server !== undefined ? params.server : settingsStore.get().server;
  if (effectiveServer && isLocalAssistantOnboardingDismissed(effectiveServer)) {
    return false;
  }
  if (params.lifecycle) {
    return shouldEnterAssistantOnboarding(params.lifecycle.onboarding, ASSISTANT_ONBOARDING_FLOW_VERSION);
  }
  if (params.lifecycleLegacyFallback) {
    if (!params.configLoaded) return false;
    return params.legacyOnboardingCompleted !== true;
  }
  return false;
}

/** Every assistant surface hydrated on each relay `welcome` (boot + reconnect), in order. */
export const WELCOME_ASSISTANT_HYDRATION_STEPS = ["thread", "config", "settings"] as const;
export type WelcomeAssistantHydrationStep = (typeof WELCOME_ASSISTANT_HYDRATION_STEPS)[number];

export interface WelcomeAssistantHydrationLoaders {
  thread: () => Promise<unknown>;
  config: () => Promise<unknown>;
  settings: () => Promise<unknown>;
}

const DEFAULT_WELCOME_HYDRATION_LOADERS: WelcomeAssistantHydrationLoaders = {
  thread: () => loadAssistant(),
  config: () => loadAssistantConfig(),
  settings: () => loadAssistantSettings(),
};

/**
 * Hydrates the assistant thread, config and settings as soon as the relay says `welcome`,
 * whatever tab the user landed on. The onboarding gate on relays without `/v1/lifecycle`
 * needs `config.onboardingCompleted`, and reminders / unread badges need the thread and
 * settings: loading them only when the Assistant view mounted meant the post-update guide
 * appeared only after the user clicked the assistant.
 */
export function hydrateAssistantOnWelcome(
  loaders: WelcomeAssistantHydrationLoaders = DEFAULT_WELCOME_HYDRATION_LOADERS,
): WelcomeAssistantHydrationStep[] {
  const started: WelcomeAssistantHydrationStep[] = [];
  for (const step of WELCOME_ASSISTANT_HYDRATION_STEPS) {
    started.push(step);
    try {
      void loaders[step]().catch(() => {});
    } catch {
      // A loader failing synchronously must never block the other surfaces.
    }
  }
  return started;
}

export async function fetchLifecycle(): Promise<UserLifecycleState | null> {
  const server = settingsStore.get().server;
  if (!server) return null;
  if (isMockServer(server)) {
    const lc = mockApi.getLifecycle();
    liveStore.set({ lifecycle: lc, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
    return lc;
  }
  try {
    const res = await assistantApi<{ lifecycle?: UserLifecycleState }>("/v1/lifecycle");
    if (res?.lifecycle) {
      const clean = sanitizeUserLifecycleState(res.lifecycle);
      liveStore.set({ lifecycle: clean, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
      return clean;
    }
    return null;
  } catch (err) {
    if (missingAssistantRoute(err)) {
      liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
    }
    return null;
  }
}

export async function patchOnboardingLifecycle(
  patch: AssistantOnboardingPatch,
): Promise<UserLifecycleState | null> {
  const server = settingsStore.get().server;
  if (!server) return null;
  if (isMockServer(server)) {
    return mockApi.patchOnboardingLifecycle(patch);
  }
  if (patch.status === "completed" || patch.status === "skipped") {
    markLocalAssistantOnboardingDismissed(server, patch.status);
  }
  if (liveStore.get().lifecycleLegacyFallback) {
    return null;
  }
  try {
    const res = await assistantApi<{ lifecycle?: UserLifecycleState }>("/v1/lifecycle/onboarding", {
      method: "PATCH",
      body: patch,
    });
    if (res?.lifecycle) {
      const clean = sanitizeUserLifecycleState(res.lifecycle);
      liveStore.set({ lifecycle: clean, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
      return clean;
    }
    return null;
  } catch (err) {
    if (isLegacyRelayOnboardingError(err)) {
      liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
      if (patch.status === "completed" || patch.status === "skipped") {
        markLocalAssistantOnboardingDismissed(server, patch.status);
      }
      return null;
    }
    throw err;
  }
}

type OnboardingInput = {
  name?: string;
  avatarId?: string;
  liveAvatarDiyEnabled?: boolean;
  liveAvatarRig?: LiveAvatarRigConfigV1 | null;
  executionMode?: AssistantExecutionMode;
  autoFailover?: boolean;
  acp?: Partial<AssistantAcpConfig>;
  subAssistant?: Partial<AssistantSubAssistantConfig>;
  connectors?: AssistantConnectorConfig[];
  presets?: string[];
  triggerGreeting?: boolean;
};
type OnboardingResult = {
  config: AssistantConfigView | null;
  lifecycle?: UserLifecycleState;
  settings?: AssistantSettings;
  seededTasks: number;
  existingPresets: string[];
  greetingCreated?: boolean;
  settingsUnavailable?: boolean;
};
const pendingOnboarding = new Map<string, Promise<OnboardingResult>>();

export function applyAssistantOnboarding(payload: OnboardingInput): Promise<OnboardingResult> {
  const { presets = [], ...settings } = payload;
  const ids = [...new Set(presets)];
  const tasks = taskBoardStore.get().tasks;
  const todayKey = formatDateKey();
  const existing = ids.filter(id => isHealthyActivePreset(tasks, id, todayKey));
  const missing = ids.filter(id => !existing.includes(id));
  if (ids.length && !missing.length && !Object.keys(settings).length) {
    return Promise.resolve({ config: assistantConfigStore.get().config, seededTasks: 0, existingPresets: existing });
  }
  const key = JSON.stringify([pairingEpoch, settings, [...missing].sort()]);
  const pending = pendingOnboarding.get(key);
  if (pending) return pending;
  const request = applyOnboarding(settings, missing, existing).finally(() => pendingOnboarding.delete(key));
  pendingOnboarding.set(key, request);
  return request;
}

async function applyOnboarding(settings: Omit<OnboardingInput, "presets">, presets: string[], existing: string[]): Promise<OnboardingResult> {
  const current = capturePairing();
  const checkPair = () => { if (!current()) throw new Error("连接已切换，请重新选择预设"); };
  const activeServer = settingsStore.get().server;
  const demo = isMockServer(activeServer);
  let fallbackFromLegacyRoute = false;
  if (!demo) {
    try {
      const result = await assistantApi<OnboardingResult>("/v1/assistant/onboarding/apply", { body: { ...settings, presets } });
      checkPair();
      if (!result?.config || !Number.isInteger(result.seededTasks)) throw new Error("中继未确认预设，请查看任务日历");
      publishConfig(result.config);
      if (result.lifecycle) {
        const cleanLc = sanitizeUserLifecycleState(result.lifecycle);
        liveStore.set({ lifecycle: cleanLc, lifecycleServerSynced: true, lifecycleLegacyFallback: false });
      }
      if (result.settings) {
        const cleanSettings = normalizeAssistantSettings(result.settings);
        assistantStore.set({ settings: cleanSettings });
        applySyncedAppearanceSettings(cleanSettings, { fromWs: true });
      }
      markLocalAssistantOnboardingDismissed(activeServer, "completed");
      // An existing preset need not have generated a workspace notification.
      if (presets.length) await syncTaskBoard();
      checkPair();
      return { ...result, existingPresets: [...existing, ...result.existingPresets] };
    } catch (error) {
      if (!isLegacyRelayOnboardingError(error)) throw error;
      fallbackFromLegacyRoute = true;
      liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
    }
  }

  // Legacy relays or demo mode: persist locally and advance demo lifecycle without locking out on 404/400.
  checkPair();
  if (!demo) {
    markLocalAssistantOnboardingDismissed(activeServer, "completed");
  }
  let settingsUnavailable = false;
  const { avatarId, liveAvatarDiyEnabled, liveAvatarRig, triggerGreeting, ...configPatch } = settings;
  const isLegacyRelay = !demo && (fallbackFromLegacyRoute || liveStore.get().lifecycleLegacyFallback);
  if (Object.keys(configPatch).length || demo) {
    if (!assistantConfigStore.get().config) await loadAssistantConfig().catch(() => {});
    checkPair();
    const config = assistantConfigStore.get().config;
    if (config) {
      try {
        const saved = await saveAssistantConfig({ rev: config.rev, ...configPatch, onboardingCompleted: true });
        settingsUnavailable = saved.onboardingCompleted !== true;
      } catch (error) {
        if (!isLegacyRelayOnboardingError(error)) throw error;
        settingsUnavailable = true;
      }
    } else {
      settingsUnavailable = true;
    }
  }
  if (
    avatarId ||
    settings.name ||
    typeof liveAvatarDiyEnabled === "boolean" ||
    liveAvatarRig !== undefined
  ) {
    if (typeof liveAvatarDiyEnabled === "boolean") {
      setLiveAvatarDiyEnabled(liveAvatarDiyEnabled, { fromRemote: true });
    }
    if (liveAvatarRig !== undefined) {
      setLiveAvatarRig(liveAvatarRig, { fromRemote: true });
    }
    if (avatarId) setAssistantAvatarId(avatarId, { fromRemote: true });
    if (settings.name) setAssistantCustomName(settings.name, { fromRemote: true });
    if (!isLegacyRelay) {
      await pushGlobalAppearanceSettings({
        ...(typeof liveAvatarDiyEnabled === "boolean" ? { liveAvatarDiyEnabled } : {}),
        ...(liveAvatarRig !== undefined ? { liveAvatarRig } : {}),
        ...(avatarId ? { avatarId } : {}),
        ...(settings.name ? { customName: settings.name } : {}),
      });
    }
  }
  let lifecycle: UserLifecycleState | undefined;
  if (demo) {
    lifecycle = mockApi.patchOnboardingLifecycle({
      status: "completed",
      lastStep: "ready",
      ...(settings.executionMode ? { chosenMode: settings.executionMode } : {}),
    });
    if (triggerGreeting && assistantStore.get().items.length === 0) {
      const displayName = settings.name?.trim() || "小羊";
      upsertAssistantItem({
        id: "onboarding-greeting-v1",
        ts: Date.now(),
        role: "assistant",
        text: `你好，我是${displayName}，已经准备好了。随时告诉我今天要跟进什么任务。`,
      });
    }
  }
  checkPair();
  let seededTasks = 0;
  const now = Date.now();
  const today = formatDateKey(now);
  const uniquePresets = [...new Set(presets)];
  for (const id of uniquePresets) {
    const spec = PRESET_AUTOMATIONS.find(p => p.id === id);
    if (!spec) continue;
    const marker = `preset:${id}`;
    // Re-read after every await: the board or another overlapping request may have won.
    const matching = taskBoardStore.get().tasks.filter(t => t.sourceRef === marker);
    const activeMatches = matching
      .filter(t => t.status !== "done" || t.recurrence?.paused === true)
      .sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || Number(Boolean(b.recurrence)) - Number(Boolean(a.recurrence)) || b.updatedAt - a.updatedAt);
    if (activeMatches.length > 0) {
      const winner = activeMatches[0]!;
      for (const dup of matching) {
        if (dup.id !== winner.id) deleteTaskCard(dup.id);
      }
      if (winner.recurrence?.paused) {
        existing.push(id);
        continue;
      }
      const effectiveSchedule =
        normalizeDesktopStartHHMM(winner.recurrence?.times?.[0]) ??
        normalizeDesktopStartHHMM(winner.scheduledTime) ??
        spec.schedule;
      const recurrence = winner.recurrence
        ? winner.recurrence.kind === "daily" && (!winner.recurrence.times || winner.recurrence.times.length === 0)
          ? { ...winner.recurrence, times: [effectiveSchedule] }
          : winner.recurrence
        : buildDesktopDailyPresetRecurrence(effectiveSchedule, now);
      const isStale =
        winner.dateKey === "backlog" ||
        winner.dateKey < today ||
        !winner.recurrence ||
        winner.triggerAssistant !== true ||
        (winner.triggerAt !== undefined && (winner.lastTriggeredAt ?? 0) >= winner.triggerAt);
      if (isStale) {
        const at = computeTaskTriggerAt(today, effectiveSchedule);
        const nextDateKey = at && at > now ? today : addDaysToDateKey(today, 1);
        updateTaskCard(winner.id, {
          dateKey: winner.dateKey < today || winner.dateKey === "backlog" || !winner.recurrence ? nextDateKey : winner.dateKey,
          scheduledTime: winner.scheduledTime || effectiveSchedule,
          recurrence,
          triggerAssistant: true,
        });
      }
      existing.push(id);
      continue;
    }
    if (matching.length > 0) {
      // Revive latest legacy done preset task in-place while preserving any custom user schedule time.
      const sortedDone = [...matching].sort((a, b) => b.updatedAt - a.updatedAt);
      const survivor = sortedDone[0]!;
      for (const dup of sortedDone.slice(1)) deleteTaskCard(dup.id);
      const effectiveSchedule =
        normalizeDesktopStartHHMM(survivor.recurrence?.times?.[0]) ??
        normalizeDesktopStartHHMM(survivor.scheduledTime) ??
        spec.schedule;
      const recurrence = buildDesktopDailyPresetRecurrence(effectiveSchedule, now);
      const at = computeTaskTriggerAt(today, effectiveSchedule);
      const dateKey = at && at > now ? today : addDaysToDateKey(today, 1);
      updateTaskCard(survivor.id, {
        status: "todo",
        dateKey,
        scheduledTime: survivor.scheduledTime || effectiveSchedule,
        triggerAssistant: true,
        recurrence,
      });
    } else {
      const recurrence = buildDesktopDailyPresetRecurrence(spec.schedule, now);
      const at = computeTaskTriggerAt(today, spec.schedule);
      const dateKey = at && at > now ? today : addDaysToDateKey(today, 1);
      createTaskCard({
        title: spec.title,
        goal: spec.desc,
        source: "assistant",
        sourceRef: marker,
        executor: "assistant",
        priority: "p2",
        dateKey,
        scheduledTime: spec.schedule,
        triggerAssistant: true,
        recurrence,
      });
    }
    seededTasks++;
  }
  return { config: assistantConfigStore.get().config, lifecycle, seededTasks, existingPresets: existing, settingsUnavailable };
}

export { SOCIAL_QR_PLATFORMS, type SocialProvisionStatus, type SocialQrPlatform };

export interface SocialProvisionAttemptView extends ProtocolSocialProvisionAttemptView {
  demoMode?: boolean;
}

const DEMO_QR_TTL_MS = 5 * 60_000;
const SOCIAL_PROVISION_START_TIMEOUT_MS = 18_000;
const SOCIAL_PROVISION_POLL_TIMEOUT_MS = 12_000;
const SOCIAL_PROVISION_CANCEL_TIMEOUT_MS = 8_000;
const SOCIAL_CONNECT_TIMEOUT_MS = 20_000;

const DEMO_QR_META: Record<
  SocialQrPlatform,
  { label: string; kind: AssistantConnectorConfig["kind"]; instruction: string; endpointPrefix: string }
> = {
  wechat: {
    label: "微信",
    kind: "wechat",
    instruction: "用手机微信扫一扫，确认授权后自动接入私人助理。",
    endpointPrefix: "https://ilinkai.weixin.qq.com/",
  },
  feishu: {
    label: "飞书",
    kind: "feishu",
    instruction: "用手机飞书 / Lark 扫一扫，确认创建机器人应用后自动接入。",
    endpointPrefix: "feishu://feishu/",
  },
  qq: {
    label: "QQ",
    kind: "qq",
    instruction: "用手机 QQ 扫一扫，按提示确认创建并绑定 QQ 机器人后自动接入。",
    endpointPrefix: "qq://bot/",
  },
  wecom: {
    label: "企业微信",
    kind: "wecom",
    instruction: "用企业微信扫一扫，确认创建智能机器人后自动接入。",
    endpointPrefix: "wecom://bot/",
  },
  dingtalk: {
    label: "钉钉",
    kind: "dingtalk",
    instruction: "用手机钉钉扫一扫，确认授权机器人应用后自动接入。",
    endpointPrefix: "dingtalk://app/",
  },
};

const demoSocialAttempts = new Map<string, SocialProvisionAttemptView>();

export interface SocialProvisionStartOptions {
  targetKind?: "main" | "project";
  botId?: string;
  region?: "feishu" | "lark";
  name?: string;
  desc?: string;
  scenario?: string;
}

export async function startSocialProvision(
  platform: SocialQrPlatform,
  opts?: SocialProvisionStartOptions,
): Promise<SocialProvisionAttemptView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const meta = DEMO_QR_META[platform];
    const now = Date.now();
    const id = `sp_demo_${Math.random().toString(36).slice(2, 10)}`;
    const view: SocialProvisionAttemptView = {
      id,
      platform,
      status: "pending",
      qrUrl: `https://pocket.example.com/qr-connect/${platform}?session=${id}`,
      instruction: meta.instruction,
      statusText: "演示模式：二维码已生成，可点击下方按钮体验扫码接入完成",
      createdAt: now,
      expiresAt: now + DEMO_QR_TTL_MS,
      demoMode: true,
    };
    demoSocialAttempts.set(id, view);
    return view;
  }
  const cleanName = typeof opts?.name === "string" ? opts.name.trim() : "";
  const cleanDesc = typeof opts?.desc === "string" ? opts.desc.trim() : "";
  return await assistantApi<SocialProvisionAttemptView>("/v1/assistant/social/provision/start", {
    body: {
      platform,
      ...(opts?.targetKind ? { targetKind: opts.targetKind } : {}),
      ...(opts?.botId ? { botId: opts.botId } : {}),
      ...(opts?.region ? { region: opts.region } : {}),
      ...(cleanName ? { name: cleanName } : {}),
      ...(cleanDesc ? { desc: cleanDesc } : {}),
      ...(opts?.scenario ? { scenario: opts.scenario } : {}),
    },
    timeoutMs: SOCIAL_PROVISION_START_TIMEOUT_MS,
  });
}

export async function pollSocialProvision(id: string): Promise<SocialProvisionAttemptView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const cur = demoSocialAttempts.get(id);
    if (!cur) throw new Error("扫码会话不存在或已过期");
    return { ...cur };
  }
  return await assistantApi<SocialProvisionAttemptView>(
    `/v1/assistant/social/provision/${encodeURIComponent(id)}`,
    { timeoutMs: SOCIAL_PROVISION_POLL_TIMEOUT_MS },
  );
}

export async function cancelSocialProvision(id: string): Promise<void> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    demoSocialAttempts.delete(id);
    return;
  }
  await assistantApi(`/v1/assistant/social/provision/${encodeURIComponent(id)}/cancel`, {
    body: {},
    timeoutMs: SOCIAL_PROVISION_CANCEL_TIMEOUT_MS,
  }).catch(() => {});
}

export async function completeDemoSocialProvision(id: string): Promise<SocialProvisionAttemptView | null> {
  const cur = demoSocialAttempts.get(id);
  if (!cur) return null;
  const meta = DEMO_QR_META[cur.platform];
  const cfg = assistantConfigStore.get().config;
  const demoAccount = `${cur.platform}_demo`;
  const nextItem: AssistantConnectorConfig = {
    id: `conn_${crypto.randomUUID().slice(0, 12)}`,
    kind: meta.kind,
    role: "im",
    label: meta.label,
    enabled: true,
    endpoint: cur.platform === "wechat" ? meta.endpointPrefix : `${meta.endpointPrefix}${demoAccount}`,
    accountHint: demoAccount,
    ownerPaired: true,
    liveState: "connected",
    note: `${meta.label}扫码快速接入 · 双向收发`,
    lastTestedAt: Date.now(),
    lastTestOk: true,
    lastTestMessage: "扫码快速接入成功",
  };
  if (cfg) {
    await saveAssistantConfig({ rev: cfg.rev, connectors: [...(cfg.connectors ?? []), nextItem] });
  }
  const done: SocialProvisionAttemptView = {
    ...cur,
    status: "connected",
    statusText: `已成功接入「${meta.label}」`,
    connectorId: nextItem.id,
    connectorLabel: nextItem.label,
  };
  demoSocialAttempts.set(id, done);
  return done;
}

export interface AssistantConnectorTestResult {
  ok: boolean;
  message: string;
  testedAt: number;
}

export async function testAssistantConnector(connector: {
  id?: string;
  kind: string;
  label?: string;
  endpoint?: string;
}): Promise<AssistantConnectorTestResult> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return { ok: true, message: "本地演示模式：通道连通校验通过", testedAt: Date.now() };
  }
  try {
    return await assistantApi<AssistantConnectorTestResult>("/v1/assistant/connectors/test", {
      body: connector,
      timeoutMs: SOCIAL_PROVISION_POLL_TIMEOUT_MS,
    });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    if (/\b404\b|not\s+found/i.test(raw)) {
      return {
        ok: true,
        message: connector.endpoint?.trim()
          ? "已保存地址（中继升级后支持在线连通性探测）"
          : "已保存为入站接收账号",
        testedAt: Date.now(),
      };
    }
    return { ok: false, message: assistantActionError(err, "连通测试失败"), testedAt: Date.now() };
  }
}

export type SocialManualConnectInput =
  | { platform: "feishu"; appId: string; appSecret: string; region: "feishu" | "lark"; label?: string; connectorId?: string }
  | { platform: "qq"; appId: string; appSecret: string; ownerOpenId?: string; label?: string; connectorId?: string }
  | { platform: "wechat"; botToken: string; baseUrl?: string; ownerIlinkId?: string; label?: string; connectorId?: string }
  | { platform: "wecom"; botId: string; secret: string; wsUrl?: string; label?: string; connectorId?: string }
  | { platform: "dingtalk"; clientId: string; clientSecret: string; label?: string; connectorId?: string };

export async function connectSocialManual(
  input: SocialManualConnectInput,
): Promise<{ config: AssistantConfigView; connector: AssistantConnectorConfig }> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const cur = assistantConfigStore.get().config;
    const meta = DEMO_QR_META[input.platform];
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
      kind: meta.kind,
      role: "im",
      label: input.label?.trim() || meta.label,
      enabled: true,
      ...(input.platform === "feishu" ? { region: input.region } : {}),
      endpoint:
        input.platform === "wechat"
          ? input.baseUrl?.trim() || meta.endpointPrefix
          : `${meta.endpointPrefix}${hint}`,
      accountHint: hint,
      ownerPaired,
      ...(!ownerPaired ? { pairingCode: "HP-DEMO42" } : {}),
      liveState: ownerPaired ? "connected" : "needs_pairing",
      note: `${meta.label}机器人 · 双向收发（演示模式）`,
    };
    const prevList = cur?.connectors ?? [];
    const nextList = prevList.some((c) => c.id === id)
      ? prevList.map((c) => (c.id === id ? nextConn : c))
      : [...prevList, nextConn];
    const nextCfg: AssistantConfigView = cur
      ? { ...cur, rev: cur.rev + 1, connectors: nextList }
      : ({ rev: 1, name: "小羊", providers: [], models: [], voice: { enabled: false, source: "none" }, connectors: nextList, edited: true, warnings: [] } as unknown as AssistantConfigView);
    assistantConfigStore.set((s) => ({ ...s, config: nextCfg }));
    return { config: nextCfg, connector: nextConn };
  }
  const res = await assistantApi<{ config: AssistantConfigView; connector: AssistantConnectorConfig }>(
    "/v1/assistant/social/connect",
    { body: input, timeoutMs: SOCIAL_CONNECT_TIMEOUT_MS },
  );
  assistantConfigStore.set((s) => ({ ...s, config: res.config, loaded: true, error: null }));
  return res;
}

export async function connectFeishuManual(input: {
  appId: string;
  appSecret: string;
  region: "feishu" | "lark";
  label?: string;
  connectorId?: string;
}): Promise<{ config: AssistantConfigView; connector: AssistantConnectorConfig }> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return connectSocialManual({ platform: "feishu", ...input });
  }
  const res = await assistantApi<{ config: AssistantConfigView; connector: AssistantConnectorConfig }>(
    "/v1/assistant/social/feishu/connect",
    { body: input, timeoutMs: SOCIAL_CONNECT_TIMEOUT_MS },
  );
  assistantConfigStore.set((s) => ({ ...s, config: res.config, loaded: true, error: null }));
  return res;
}

export async function testAssistantModel(body: Record<string, unknown>): Promise<ModelTestResult> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return { ok: true, firstMs: 180, totalMs: 420, reply: "（演示模式）测试响应正常。" };
  }
  return assistantApi<ModelTestResult>("/v1/assistant/config/test", { body, timeoutMs: 25_000 });
}

export async function fetchAssistantProviderModels(provider: string | ProviderPatch): Promise<string[]> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return mockApi.listModels(provider);
  }
  const r =
    typeof provider === "string"
      ? await assistantApi<{ models?: string[] }>(`/v1/assistant/config/models?provider=${encodeURIComponent(provider)}`)
      : await assistantApi<{ models?: string[] }>("/v1/assistant/config/models", { body: { provider }, timeoutMs: 20_000 });
  return Array.isArray(r.models) ? r.models : [];
}

export async function fetchVoiceCatalog(providerId: string): Promise<VoiceCatalogResponse> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return mockApi.voiceCatalog();
  }
  return assistantApi<VoiceCatalogResponse>(`/v1/assistant/config/voices?provider=${encodeURIComponent(providerId)}`);
}

export async function saveAssistantPrompt(id: PromptId, body: { text?: string; reset?: boolean }): Promise<PromptView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    const updated = mockApi.savePrompt(id, body);
    assistantConfigStore.set((prev) => ({
      ...prev,
      prompts: prev.prompts.map((p) => (p.id === id ? updated : p)),
    }));
    return updated;
  }
  const updated = await assistantApi<PromptView>(`/v1/assistant/prompts/${encodeURIComponent(id)}`, { body });
  assistantConfigStore.set((prev) => ({
    ...prev,
    prompts: prev.prompts.map((p) => (p.id === id ? updated : p)),
  }));
  return updated;
}

export async function loadAssistantSettings(): Promise<AssistantSettings> {
  const server = settingsStore.get().server;
  const startedAppearanceSeq = localAppearanceSyncSeq;
  if (server && isMockServer(server)) {
    const cur = normalizeAssistantSettings(mockApi.assistantSettings());
    assistantStore.set({ settings: cur, settingsHydrated: true });
    applySyncedAppearanceSettings(cur, { fromWs: false, startedAppearanceSeq });
    return cur;
  }
  const s = normalizeAssistantSettings(await assistantApi<AssistantSettings>("/v1/assistant/settings"));
  assistantStore.set({ settings: s, settingsHydrated: true });
  applySyncedAppearanceSettings(s, { fromWs: false, startedAppearanceSeq });
  return s;
}

export type AssistantSettingsUpdatePatch = Partial<AssistantSettings> & {
  actionChainApiKey?: string | null;
};

export async function updateAssistantSettings(patch: AssistantSettingsUpdatePatch): Promise<AssistantSettings> {
  const server = settingsStore.get().server;
  const hasAppearancePatch =
    patch.avatarId !== undefined ||
    patch.customName !== undefined ||
    patch.statusIndicatorSkin !== undefined ||
    patch.agentIconTheme !== undefined ||
    patch.liveAvatarDiyEnabled !== undefined ||
    patch.liveAvatarRig !== undefined;
  if (hasAppearancePatch) {
    localAppearanceSyncSeq += 1;
  }
  if (server && isMockServer(server)) {
    const prev = assistantStore.get().settings;
    const saved = normalizeAssistantSettings(mockApi.saveAssistantSettings(patch));
    const next: AssistantSettings = {
      ...saved,
      plugins: resolveAssistantPlugins({
        ...resolveAssistantPlugins(prev.plugins),
        ...(patch.plugins ?? {}),
      }),
    };
    assistantStore.set({ settings: next, settingsHydrated: true });
    if (hasAppearancePatch) applySyncedAppearanceSettings(next, { fromWs: true });
    return next;
  }
  const next = normalizeAssistantSettings(await assistantApi<AssistantSettings>("/v1/assistant/settings", { body: patch }));
  assistantStore.set({ settings: next, settingsHydrated: true });
  if (hasAppearancePatch) applySyncedAppearanceSettings(next, { fromWs: true });
  return next;
}

export async function probeActionChainBackend(opts: ActionChainProbeRequest): Promise<ActionChainProbeResult> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    return mockApi.probeActionChainBackend(opts.backend ?? { provider: "mock" });
  }
  return await assistantApi<ActionChainProbeResult>("/v1/assistant/action-chain/probe", { body: opts });
}

const mockPluginConfigsById: Record<string, AssistantPluginConfigView> = {};

function evaluateMockPluginHealth(
  pluginId: string,
  view: AssistantPluginConfigView,
): AssistantPluginHealth {
  const meta = getOfficialAssistantPluginMeta(pluginId);
  if (!meta) return { ok: false, state: "error", message: `未找到插件：${pluginId}` };
  const requiredFields = (meta.configFields ?? []).filter((f) => f.required);
  for (const field of requiredFields) {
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

type AssistantPluginConfigsResult = {
  configs: Record<string, AssistantPluginConfigView>;
  health: Record<string, AssistantPluginHealth>;
};
let inflightPluginConfigsReq: { server: string; promise: Promise<AssistantPluginConfigsResult> } | null = null;

export async function loadAssistantPluginConfigs(): Promise<AssistantPluginConfigsResult> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const configs = { ...(assistantStore.get().settings.pluginConfigs ?? {}), ...mockPluginConfigsById };
    const health: Record<string, AssistantPluginHealth> = {};
    for (const [id, view] of Object.entries(configs)) {
      health[id] = view.health ?? evaluateMockPluginHealth(id, view);
    }
    return { configs, health };
  }
  if (inflightPluginConfigsReq && inflightPluginConfigsReq.server === server) {
    return inflightPluginConfigsReq.promise;
  }
  const promise = assistantApi<AssistantPluginConfigsResult>("/v1/assistant/plugins/configs")
    .then((res) => {
      const prevSettings = assistantStore.get().settings;
      assistantStore.set({
        settings: {
          ...prevSettings,
          pluginConfigs: res.configs,
        },
      });
      return res;
    })
    .finally(() => {
      if (inflightPluginConfigsReq?.promise === promise) {
        inflightPluginConfigsReq = null;
      }
    });
  inflightPluginConfigsReq = { server, promise };
  return promise;
}

export async function saveAssistantPluginConfig(
  pluginId: string,
  patch: AssistantPluginConfigPatch,
): Promise<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const prev =
      mockPluginConfigsById[pluginId] ??
      assistantStore.get().settings.pluginConfigs?.[pluginId] ?? { values: {}, secrets: {} };
    const nextValues: Record<string, string | number | boolean> = { ...prev.values };
    for (const [k, v] of Object.entries(patch.values ?? {})) {
      if (v === null || v === "") delete nextValues[k];
      else nextValues[k] = v;
    }
    const nextSecrets = { ...prev.secrets };
    for (const [k, raw] of Object.entries(patch.secrets ?? {})) {
      if (raw === null || raw === "") {
        nextSecrets[k] = { set: false, hint: null };
      } else if (typeof raw === "string" && raw.trim()) {
        const clean = raw.trim();
        nextSecrets[k] = { set: true, hint: clean.length >= 4 ? clean.slice(-4) : null };
      }
    }
    const draftView: AssistantPluginConfigView = {
      values: nextValues,
      secrets: nextSecrets,
      updatedAt: Date.now(),
    };
    const health = evaluateMockPluginHealth(pluginId, draftView);
    const saved: AssistantPluginConfigView = { ...draftView, health };
    mockPluginConfigsById[pluginId] = saved;
    const prevSettings = assistantStore.get().settings;
    assistantStore.set({
      settings: {
        ...prevSettings,
        pluginConfigs: {
          ...(prevSettings.pluginConfigs ?? {}),
          [pluginId]: saved,
        },
      },
    });
    return { config: saved, health };
  }
  const res = await assistantApi<{ config: AssistantPluginConfigView; health: AssistantPluginHealth }>(
    `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/config`,
    { body: patch },
  );
  const prevSettings = assistantStore.get().settings;
  assistantStore.set({
    settings: {
      ...prevSettings,
      pluginConfigs: {
        ...(prevSettings.pluginConfigs ?? {}),
        [pluginId]: res.config,
      },
    },
  });
  return res;
}

export async function testAssistantPluginConfig(
  pluginId: string,
  draft?: { values?: Record<string, string | number | boolean>; secrets?: Record<string, string> },
): Promise<AssistantPluginHealth> {
  const server = settingsStore.get().server;
  if (!server || isMockServer(server)) {
    const saved =
      mockPluginConfigsById[pluginId] ??
      assistantStore.get().settings.pluginConfigs?.[pluginId] ?? { values: {}, secrets: {} };
    const mergedSecrets = { ...saved.secrets };
    for (const [k, raw] of Object.entries(draft?.secrets ?? {})) {
      if (raw.trim()) mergedSecrets[k] = { set: true, hint: raw.trim().slice(-4) };
    }
    return evaluateMockPluginHealth(pluginId, {
      values: { ...saved.values, ...(draft?.values ?? {}) },
      secrets: mergedSecrets,
    });
  }
  return assistantApi<AssistantPluginHealth>(
    `/v1/assistant/plugins/${encodeURIComponent(pluginId)}/test`,
    { body: draft ?? {} },
  );
}

export interface AssistantWebSearchProviderView {
  id: "brave" | "exa" | "tavily" | "perplexity" | "firecrawl" | "jina" | "searxng" | "duckduckgo";
  configured: boolean;
  keyless?: boolean;
  hint?: string | null;
  source: "server" | "override" | null;
}

export interface AssistantWebSearchView {
  order: AssistantWebSearchProviderView["id"][];
  fetchMode: "auto" | "direct";
  providers: AssistantWebSearchProviderView[];
}

const DEMO_WEB_SEARCH_VIEW: AssistantWebSearchView = {
  order: ["brave", "exa", "tavily", "perplexity", "firecrawl", "jina", "searxng", "duckduckgo"],
  fetchMode: "auto",
  providers: [
    { id: "brave", configured: true, hint: "demo", source: "server" },
    { id: "exa", configured: true, hint: "demo", source: "server" },
    { id: "firecrawl", configured: true, hint: "demo", source: "server" },
    { id: "tavily", configured: false, hint: null, source: null },
    { id: "perplexity", configured: false, hint: null, source: null },
    { id: "jina", configured: false, hint: null, source: null },
    { id: "searxng", configured: false, hint: null, source: null },
    { id: "duckduckgo", configured: true, keyless: true, hint: null, source: "server" },
  ],
};

export async function loadAssistantWebSearch(): Promise<AssistantWebSearchView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return DEMO_WEB_SEARCH_VIEW;
  }
  return assistantApi<AssistantWebSearchView>("/v1/assistant/web-search");
}

export async function saveAssistantWebSearch(patch: {
  order?: string[];
  fetchMode?: "auto" | "direct";
  keys?: Record<string, string | null>;
}): Promise<AssistantWebSearchView> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return {
      ...DEMO_WEB_SEARCH_VIEW,
      ...(patch.fetchMode ? { fetchMode: patch.fetchMode } : {}),
    };
  }
  return assistantApi<AssistantWebSearchView>("/v1/assistant/web-search", { body: patch });
}

// ---------------------------------------------------------------------------
// Cloud Associative Memory Mesh store & REST client
// ---------------------------------------------------------------------------

let memoryWatchRefCount = 0;
let memoryLoadSeq = 0;
let memorySearchSeq = 0;

function syncMemorySummaryFromStats(stats: AssistantMemoryMeshStats | null | undefined): void {
  if (!stats) return;
  assistantStore.set((prev) => ({
    ...prev,
    memorySummary: {
      totalNodes: stats.totalNodes,
      totalEdges: stats.totalEdges,
      hotCount: stats.byTier?.hot ?? 0,
      pinnedCount: stats.pinnedCount,
      revision: Math.max(prev.memorySummary?.revision ?? 0, stats.revision),
    },
  }));
}

function resetAssistantMemoryStoreState(): void {
  memoryLoadSeq += 1;
  memorySearchSeq += 1;
  assistantMemoryStore.set({ ...INITIAL_ASSISTANT_MEMORY_STATE });
  assistantStore.set((prev) => (prev.memorySummary === null ? prev : { ...prev, memorySummary: null }));
}

export function acquireAssistantMemoryWatch(): () => void {
  memoryWatchRefCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    memoryWatchRefCount = Math.max(0, memoryWatchRefCount - 1);
  };
}

async function refreshAssistantMemoriesAfterRemoteChange(): Promise<void> {
  const activeQuery = assistantMemoryStore.get().searchQuery.trim();
  await loadAssistantMemories({ silent: true });
  if (activeQuery && assistantMemoryStore.get().searchQuery.trim() === activeQuery) {
    await searchAssistantMemories(activeQuery);
  }
}

export interface LoadAssistantMemoriesOptions {
  q?: string;
  tier?: AssistantMemoryTier;
  category?: string;
  limit?: number;
  silent?: boolean;
}

export async function loadAssistantMemories(
  opts: LoadAssistantMemoriesOptions = {},
): Promise<AssistantMemoryListResponse | null> {
  const { server, deviceId } = settingsStore.get();
  if (!server) return null;
  const samePairing = capturePairing();
  const seq = ++memoryLoadSeq;
  if (!opts.silent) {
    assistantMemoryStore.set({ loading: true, error: null });
  }
  try {
    if (isMockServer(server)) {
      const res = mockApi.listAssistantMemories({
        q: opts.q,
        tier: opts.tier,
        category: opts.category,
        limit: opts.limit,
      });
      if (seq !== memoryLoadSeq || !samePairing() || settingsStore.get().server !== server || settingsStore.get().deviceId !== deviceId) return null;
      assistantMemoryStore.set((prev) => ({
        ...prev,
        nodes: res.nodes,
        edges: res.edges,
        stats: res.stats,
        activeRevision: Math.max(prev.activeRevision, res.stats.revision),
        loaded: true,
        loading: false,
        error: null,
      }));
      syncMemorySummaryFromStats(res.stats);
      return res;
    }

    const qs = new URLSearchParams();
    if (opts.q?.trim()) qs.set("q", opts.q.trim());
    if (opts.tier) qs.set("tier", opts.tier);
    if (opts.category?.trim()) qs.set("category", opts.category.trim());
    if (opts.limit && opts.limit > 0) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await assistantApi<AssistantMemoryListResponse>(`/v1/assistant/memories${suffix}`);
    if (seq !== memoryLoadSeq || !samePairing() || settingsStore.get().server !== server || settingsStore.get().deviceId !== deviceId) return null;
    assistantMemoryStore.set((prev) => {
      if (prev.loaded && res.stats?.revision !== undefined && res.stats.revision < prev.activeRevision) return { ...prev, loading: false };
      return {
        ...prev,
        nodes: Array.isArray(res.nodes) ? res.nodes : [],
        edges: Array.isArray(res.edges) ? res.edges : [],
        stats: res.stats ?? prev.stats,
        activeRevision: Math.max(prev.activeRevision, res.stats?.revision ?? prev.activeRevision),
        loaded: true,
        loading: false,
        error: null,
      };
    });
    syncMemorySummaryFromStats(res.stats);
    return res;
  } catch (err) {
    if (seq !== memoryLoadSeq || !samePairing() || settingsStore.get().server !== server || settingsStore.get().deviceId !== deviceId) return null;
    assistantMemoryStore.set({
      loading: false,
      loaded: true,
      error: (err as Error).message || "加载记忆失败",
    });
    return null;
  }
}

export function clearAssistantMemorySearch(): void {
  memorySearchSeq += 1;
  assistantMemoryStore.set({
    searching: false,
    searchQuery: "",
    searchHits: [],
    searchEdges: [],
  });
}

export async function searchAssistantMemories(
  query: string,
  opts: { limit?: number; includeDormant?: boolean; includeDisputed?: boolean } = {},
): Promise<AssistantMemorySearchResponse | null> {
  const clean = query.trim();
  if (!clean) {
    clearAssistantMemorySearch();
    return null;
  }
  const server = settingsStore.get().server;
  if (!server) return null;
  const seq = ++memorySearchSeq;
  assistantMemoryStore.set({ searching: true, searchQuery: clean, error: null });
  try {
    const res = isMockServer(server)
      ? mockApi.searchAssistantMemories({
          query: clean,
          limit: opts.limit,
          includeDormant: opts.includeDormant,
          includeDisputed: opts.includeDisputed,
        })
      : await assistantApi<AssistantMemorySearchResponse>("/v1/assistant/memories/search", {
          body: {
            query: clean,
            ...(opts.limit ? { limit: opts.limit } : {}),
            ...(opts.includeDormant !== undefined ? { includeDormant: opts.includeDormant } : {}),
            ...(opts.includeDisputed !== undefined ? { includeDisputed: opts.includeDisputed } : {}),
          },
        });
    if (seq !== memorySearchSeq || settingsStore.get().server !== server) return null;
    assistantMemoryStore.set((prev) => ({
      ...prev,
      searching: false,
      searchQuery: clean,
      searchHits: Array.isArray(res.hits) ? res.hits : [],
      searchEdges: Array.isArray(res.edges) ? res.edges : [],
      stats: res.stats ?? prev.stats,
      activeRevision: Math.max(prev.activeRevision, res.stats?.revision ?? prev.activeRevision),
    }));
    syncMemorySummaryFromStats(res.stats);
    return res;
  } catch (err) {
    if (seq !== memorySearchSeq || settingsStore.get().server !== server) return null;
    assistantMemoryStore.set({
      searching: false,
      error: (err as Error).message || "联想检索失败",
    });
    return null;
  }
}

export async function createAssistantMemory(
  input: AssistantMemoryCreateInput,
): Promise<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }> {
  const { server, deviceId } = settingsStore.get();
  if (!server) throw new Error("还没连上服务器");
  const samePairing = capturePairing();
  const res = isMockServer(server)
    ? mockApi.createAssistantMemory(input)
    : await assistantApi<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }>(
        "/v1/assistant/memories",
        { body: input },
      );
  if (!samePairing() || settingsStore.get().server !== server || settingsStore.get().deviceId !== deviceId) return res;
  memoryLoadSeq += 1;
  assistantMemoryStore.set((prev) => {
    const existingEdgeIds = new Set(prev.edges.map((e) => e.id));
    const addedEdges = (res.edges ?? []).filter((e) => !existingEdgeIds.has(e.id));
    return {
      ...prev,
      nodes: [res.node, ...prev.nodes.filter((n) => n.id !== res.node.id)],
      edges: [...prev.edges, ...addedEdges],
      stats: res.stats ?? prev.stats,
      activeRevision: Math.max(prev.activeRevision, res.stats?.revision ?? prev.activeRevision),
      loaded: true,
      error: null,
    };
  });
  syncMemorySummaryFromStats(res.stats);
  return res;
}

export async function updateAssistantMemory(
  id: string,
  patch: AssistantMemoryPatchInput,
): Promise<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }> {
  const { server, deviceId } = settingsStore.get();
  if (!server) throw new Error("还没连上服务器");
  const samePairing = capturePairing();
  const res = isMockServer(server)
    ? mockApi.updateAssistantMemory(id, patch)
    : await assistantApi<{ node: AssistantMemoryNode; edges: AssistantMemoryEdge[]; stats: AssistantMemoryMeshStats }>(
        `/v1/assistant/memories/${encodeURIComponent(id)}`,
        { method: "PATCH", body: patch },
      );
  if (!samePairing() || settingsStore.get().server !== server || settingsStore.get().deviceId !== deviceId) return res;
  memoryLoadSeq += 1;
  assistantMemoryStore.set((prev) => {
    const nextNodes = prev.nodes.some((n) => n.id === res.node.id)
      ? prev.nodes.map((n) => (n.id === res.node.id ? res.node : n))
      : [res.node, ...prev.nodes];
    const nextHits = prev.searchHits.map((h) => (h.node.id === res.node.id ? { ...h, node: res.node } : h));
    return {
      ...prev,
      nodes: nextNodes,
      searchHits: nextHits,
      stats: res.stats ?? prev.stats,
      activeRevision: Math.max(prev.activeRevision, res.stats?.revision ?? prev.activeRevision),
      error: null,
    };
  });
  syncMemorySummaryFromStats(res.stats);
  return res;
}

export async function pruneStaleAssistantMemories(
  maxAgeHours = 24,
): Promise<{ archived: number; stats: AssistantMemoryMeshStats }> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  if (isMockServer(server)) {
    const cur = assistantMemoryStore.get();
    return {
      archived: 0,
      stats: cur.stats ?? {
        totalNodes: cur.nodes.length,
        totalEdges: cur.edges.length,
        byTier: { hot: 0, warm: 0, cold: 0, dormant: 0 },
        byValidity: { current: cur.nodes.length, needs_review: 0, disputed: 0, historical: 0 },
        pinnedCount: 0,
        revision: cur.activeRevision,
        engine: "ts-fallback",
        indexBuildMs: 0,
        lastQueryMs: 0,
      },
    };
  }
  const res = await assistantApi<{ archived: number; stats: AssistantMemoryMeshStats }>(
    "/v1/assistant/memories/prune-stale",
    { body: { maxAgeHours }, timeoutMs: 15_000 },
  );
  if (res.archived > 0) {
    await loadAssistantMemories();
  } else {
    assistantMemoryStore.set((prev) => ({
      ...prev,
      stats: res.stats ?? prev.stats,
    }));
  }
  return res;
}

export async function consolidateAssistantMemories(
  maxAgeHours = 24,
): Promise<AssistantMemoryConsolidationResult> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  if (isMockServer(server)) {
    const cur = assistantMemoryStore.get();
    return {
      archived: 0,
      merged: 0,
      prunedEdges: 0,
      promoted: 0,
      stats: cur.stats ?? {
        totalNodes: cur.nodes.length,
        totalEdges: cur.edges.length,
        byTier: { hot: 0, warm: 0, cold: 0, dormant: 0 },
        byValidity: { current: cur.nodes.length, needs_review: 0, disputed: 0, historical: 0 },
        pinnedCount: 0,
        revision: cur.activeRevision,
        engine: "ts-fallback",
        indexBuildMs: 0,
        lastQueryMs: 0,
      },
    };
  }
  const res = await assistantApi<AssistantMemoryConsolidationResult>(
    "/v1/assistant/memories/consolidate",
    { body: { maxAgeHours }, timeoutMs: 20_000 },
  );
  if (res.archived > 0 || res.merged > 0 || res.prunedEdges > 0 || res.promoted > 0) {
    await loadAssistantMemories();
  } else {
    assistantMemoryStore.set((prev) => ({
      ...prev,
      stats: res.stats ?? prev.stats,
    }));
  }
  return res;
}

export async function resetAssistantMemories(
  opts: { keepOwnerPinned?: boolean; seed?: AssistantMemoryCreateInput[] } = {},
): Promise<AssistantMemoryResetResult> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  if (isMockServer(server)) {
    const cur = assistantMemoryStore.get();
    const kept = opts.keepOwnerPinned ? cur.nodes.filter((n) => n.pinned || n.authority === "owner") : [];
    const keptIds = new Set(kept.map((n) => n.id));
    const removedNodes = cur.nodes.length - kept.length;
    const nextEdges = cur.edges.filter((e) => keptIds.has(e.sourceId) && keptIds.has(e.targetId) && e.relation !== "co_recalled");
    const removedEdges = cur.edges.length - nextEdges.length;
    const hitSummary = computeMemoryMeshHitSummary(kept);
    const nextStats: AssistantMemoryMeshStats = {
      ...(cur.stats ?? {
        byTier: { hot: 0, warm: 0, cold: 0, dormant: 0 },
        byValidity: { current: 0, needs_review: 0, disputed: 0, historical: 0 },
        engine: "ts-fallback" as const,
        indexBuildMs: 0,
        lastQueryMs: 0,
      }),
      totalNodes: hitSummary.totalNodes,
      totalEdges: nextEdges.length,
      pinnedCount: kept.filter((n) => n.pinned).length,
      revision: cur.activeRevision + 1,
      recalledNodes: hitSummary.recalledNodes,
      neverRecalledNodes: hitSummary.neverRecalledNodes,
      totalRecallHits: hitSummary.totalRecalls,
      recalledRatePct: hitSummary.recalledRatePct,
      usefulNodes: hitSummary.usefulNodes,
      totalUsefulHits: hitSummary.totalUseful,
      effectiveUtilizationPct: hitSummary.effectiveUtilizationPct,
      activeNodes: hitSummary.activeNodes,
      totalRecalls: hitSummary.totalRecalls,
      totalUseful: hitSummary.totalUseful,
      utilizationRatePct: hitSummary.utilizationRatePct,
      highHitNodes: hitSummary.highHitNodes,
      needsVerificationNodes: hitSummary.needsVerificationNodes,
      unhitNodes: hitSummary.unhitNodes,
    };
    assistantMemoryStore.set((prev) => ({
      ...prev,
      nodes: kept,
      edges: nextEdges,
      searchHits: [],
      searchEdges: [],
      stats: nextStats,
      activeRevision: nextStats.revision,
      error: null,
    }));
    return { removedNodes, removedEdges, keptNodes: kept.length, seededNodes: 0, stats: nextStats };
  }
  const res = await assistantApi<AssistantMemoryResetResult>(
    "/v1/assistant/memories/reset",
    {
      body: {
        keepOwnerPinned: opts.keepOwnerPinned === true,
        ...(opts.seed?.length ? { seed: opts.seed } : {}),
      },
      timeoutMs: 20_000,
    },
  );
  await loadAssistantMemories();
  return res;
}

export async function deleteAssistantMemory(
  id: string,
): Promise<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }> {
  const { server, deviceId } = settingsStore.get();
  if (!server) throw new Error("还没连上服务器");
  const samePairing = capturePairing();
  const res = isMockServer(server)
    ? mockApi.deleteAssistantMemory(id)
    : await assistantApi<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }>(
        `/v1/assistant/memories/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
  if (!samePairing() || settingsStore.get().server !== server || settingsStore.get().deviceId !== deviceId) return res;
  memoryLoadSeq += 1;
  assistantMemoryStore.set((prev) => ({
    ...prev,
    nodes: prev.nodes.filter((n) => n.id !== id),
    edges: prev.edges.filter((e) => e.sourceId !== id && e.targetId !== id),
    searchHits: prev.searchHits.filter((h) => h.node.id !== id),
    searchEdges: prev.searchEdges.filter((e) => e.sourceId !== id && e.targetId !== id),
    stats: res.stats ?? prev.stats,
    activeRevision: Math.max(prev.activeRevision, res.stats?.revision ?? prev.activeRevision),
    error: null,
  }));
  syncMemorySummaryFromStats(res.stats);
  return res;
}

export async function createAssistantMemoryEdge(
  input: AssistantMemoryEdgeInput,
): Promise<{ edge: AssistantMemoryEdge; stats: AssistantMemoryMeshStats }> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  const res = isMockServer(server)
    ? mockApi.createAssistantMemoryEdge(input)
    : await assistantApi<{ edge: AssistantMemoryEdge; stats: AssistantMemoryMeshStats }>(
        "/v1/assistant/memories/edges",
        { body: input },
      );
  assistantMemoryStore.set((prev) => ({
    ...prev,
    edges: [...prev.edges.filter((e) => e.id !== res.edge.id), res.edge],
    stats: res.stats ?? prev.stats,
    activeRevision: Math.max(prev.activeRevision, res.stats?.revision ?? prev.activeRevision),
    error: null,
  }));
  syncMemorySummaryFromStats(res.stats);
  return res;
}

export async function deleteAssistantMemoryEdge(
  id: string,
): Promise<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }> {
  const server = settingsStore.get().server;
  if (!server) throw new Error("还没连上服务器");
  const res = isMockServer(server)
    ? mockApi.deleteAssistantMemoryEdge(id)
    : await assistantApi<{ ok: true; removedId: string; stats: AssistantMemoryMeshStats }>(
        `/v1/assistant/memories/edges/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      );
  assistantMemoryStore.set((prev) => ({
    ...prev,
    edges: prev.edges.filter((e) => e.id !== id),
    searchEdges: prev.searchEdges.filter((e) => e.id !== id),
    stats: res.stats ?? prev.stats,
    activeRevision: Math.max(prev.activeRevision, res.stats?.revision ?? prev.activeRevision),
    error: null,
  }));
  syncMemorySummaryFromStats(res.stats);
  return res;
}
