/**
 * Desktop & HarmonyOS Multi-Device E2EE Tea House client store.
 *
 * Strictly inert (zero crypto init, zero network calls, zero timers) while
 * `assistantStore.settings.teaHouseEnabled !== true`.
 */
import {
  LIVE_AVATAR_BUILTIN_PRESET_IDS,
  LIVE_AVATAR_PRESET_IDS,
  TEA_FALLBACK_DISPLAY_NAME,
  TEA_INVITE_TTL_MS,
  TeaHouseEngine,
  createDemoTeaTransport,
  generateTeaVaultSyncKey,
  isLiveAvatarId,
  isTeaProfileAvatarId,
  parseTeaInviteLink,
  type DemoTeaTransportHandle,
  type LiveAvatarBuiltinPresetId,
  type ServerFrame,
  type TeaDecryptedMessage,
  type TeaEngineSnapshot,
  type TeaFederationConfigResponse,
  type TeaFederationLocalInfo,
  type TeaIncomingServerFrame,
  type TeaInviteCreated,
  type TeaInviteKind,
  type TeaInvitePreview,
  type TeaKeyStorage,
  type TeaPeerView,
  type TeaProfileAvatarId,
  type TeaProfilePatch,
  type TeaPublicIdentity,
  type TeaRoomSummary,
  type TeaTransport,
} from "@herdr-pocket/protocol";
import { assistantStore, registerTeaFrameListener, updateAssistantSettings } from "./assistant";
import {
  DEFAULT_ASSISTANT_AVATAR_ID,
  assistantAvatarStore,
  normalizeLegacyAvatarId,
  resolveSidebarAssistantAvatarSrc,
} from "./assistantAvatarStore";
import { assetUrl } from "./bridge";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { createStore, liveStore, settingsStore } from "./store";
import {
  createDesktopTeaKeyStorage,
  desktopVaultSyncStorageKey,
  hydrateDesktopTeaVaultSyncKey,
  persistDesktopTeaVaultSyncKey,
} from "./teaNativeKeys";

export type TeaRosterFilter = "all" | "dm" | "group";
export type TeaSideCardTab = "assistant" | "teahouse";
export type TeaSideSubView = "chats" | "contacts" | "card";

export interface TeaActiveInviteState {
  invite: TeaInviteCreated;
  url: string;
  handshakeKey: string;
}

export interface TeaPendingConfirmInvite {
  rawLink: string;
  preview: TeaInvitePreview;
  pairwiseFingerprint: string;
  handshakeKey?: string;
}

export interface TeaIncomingMessageAlert {
  id: string;
  roomId: string;
  roomTitle: string;
  senderName: string;
  senderAvatarId?: string;
  preview: string;
  createdAt: number;
}

export interface TeaHouseStoreState extends TeaEngineSnapshot {
  /** Active tab inside the unified right-hand side card (`#assistant-profile`): `助理` | `伙伴`. */
  sideTab: TeaSideCardTab;
  /** Sub-view inside the phone-proportioned Tea Circle companion panel (`消息` | `好友` | `名片`). */
  sideSubView: TeaSideSubView;
  /** Whether the desktop Tea Circle side panel is expanded into 2-column split (list + thread). */
  sideExpanded: boolean;
  /** Currently open inline chat room inside `#assistant-profile`'s Tea Circle view (null = list view). */
  sideThreadRoomId: string | null;
  /** True while the user is actively viewing a Tea Circle surface (full-stage or side-thread). */
  teaSurfaceActive: boolean;
  /** Active filter pill (`全部 / 好友 / 群聊`) in full-stage Tea Circle. */
  filter: TeaRosterFilter;
  /** Active modals owned by Tea House. */
  inviteModalOpen: boolean;
  inviteModalKind: TeaInviteKind;
  inviteModalRoomId: string | null;
  activeInvite: TeaActiveInviteState | null;
  /** Error surfaced when generating or refreshing an invite fails (modal keeps hub controls interactive). */
  inviteError: string | null;
  confirmInvite: TeaPendingConfirmInvite | null;
  createGroupOpen: boolean;
  e2eeModalOpen: boolean;
  resetConfirmOpen: boolean;
  isDemoMode: boolean;
  /** Local Relay reachability & hub metadata (null in demo mode or older Relays). */
  federationLocalInfo: TeaFederationLocalInfo | null;
  /** Client-only high-entropy sync key (or user sync passphrase); NEVER transmitted to Relay. */
  vaultSyncKey: string | null;
  /** Most recent non-intrusive incoming message alert when a friend/assistant messages while user is elsewhere. */
  latestIncomingAlert: TeaIncomingMessageAlert | null;
  /** Set when clicking an incoming-message alert so the shell can switch to Tea House immediately. */
  pendingOpenRoomId: string | null;
  /** Valid incoming Tea invite URL buffered before Relay assistantSettings hydrate. */
  pendingIncomingInviteUrl: string | null;
  /** Valid incoming Tea invite URL awaiting 1-click user confirmation to enable Tea House. */
  inviteEnablePromptUrl: string | null;
  /** True once Relay assistant settings have hydrated for the active server (or Tea House is ON). */
  assistantSettingsHydrated: boolean;
  /** Error surfaced when an automatically replayed buffered invite fails validation/preview. */
  incomingInviteError: string | null;
}

const INITIAL_TEA_STATE: TeaHouseStoreState = {
  ready: false,
  initializing: false,
  vaultLocked: false,
  vaultMeta: null,
  pendingDeviceGrant: null,
  error: null,
  identity: null,
  peers: [],
  rooms: [],
  messagesByRoom: {},
  unreadByRoom: {},
  activeRoomId: null,
  sideTab: "assistant",
  sideSubView: "chats",
  sideExpanded: false,
  sideThreadRoomId: null,
  teaSurfaceActive: false,
  filter: "all",
  inviteModalOpen: false,
  inviteModalKind: "dm",
  inviteModalRoomId: null,
  activeInvite: null,
  inviteError: null,
  confirmInvite: null,
  createGroupOpen: false,
  e2eeModalOpen: false,
  resetConfirmOpen: false,
  isDemoMode: false,
  federationLocalInfo: null,
  vaultSyncKey: null,
  latestIncomingAlert: null,
  pendingOpenRoomId: null,
  pendingIncomingInviteUrl: null,
  inviteEnablePromptUrl: null,
  assistantSettingsHydrated: false,
  incomingInviteError: null,
};

export const teaHouseStore = createStore<TeaHouseStoreState>({ ...INITIAL_TEA_STATE });

const activeTeaSurfaceTokens = new Set<string>();
let nextTeaSurfaceTokenSeq = 1;
const LEGACY_SURFACE_TOKEN = "__legacy__";

const DEMO_DEFAULT_USER_NAME = "我的伙伴";
const DEFAULT_TEA_AVATAR_ID: TeaProfileAvatarId = DEFAULT_ASSISTANT_AVATAR_ID;
const LIVE_ANIMATED_XIAOYANG_ASSET = "companions/color-xiaoyang/working.webp";
const SAFE_TEA_CUSTOM_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
/** Matches `assistantAvatarStore.ts` max base64 image data URL budget (~260 KB decoded). */
const MAX_TEA_CUSTOM_IMAGE_DATA_URL_LEN = 350_000;
const SAFE_LIVE_AVATAR_BUILTIN_PRESET_SET = new Set<string>(LIVE_AVATAR_BUILTIN_PRESET_IDS);
const SAFE_LIVE_AVATAR_PRESET_SET = new Set<string>(LIVE_AVATAR_PRESET_IDS);
const DEFAULT_LIVE_AVATAR_PREVIEW_PRESET: LiveAvatarBuiltinPresetId = LIVE_AVATAR_BUILTIN_PRESET_IDS[0];
let ephemeralDemoVaultSecret: string | null = null;

function isSafeTeaCustomImageDataUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TEA_CUSTOM_IMAGE_DATA_URL_LEN) return false;
  return SAFE_TEA_CUSTOM_IMAGE_DATA_URL_RE.test(trimmed);
}

function resolveSafeLiveAvatarPreviewPreset(presetId: unknown): LiveAvatarBuiltinPresetId {
  if (
    typeof presetId === "string" &&
    SAFE_LIVE_AVATAR_PRESET_SET.has(presetId) &&
    SAFE_LIVE_AVATAR_BUILTIN_PRESET_SET.has(presetId)
  ) {
    return presetId as LiveAvatarBuiltinPresetId;
  }
  return DEFAULT_LIVE_AVATAR_PREVIEW_PRESET;
}

type TeaAvatarSnapshot = ReturnType<typeof assistantAvatarStore.get>;

function isSnapshotLiveAvatarActive(snapshot: TeaAvatarSnapshot): boolean {
  return (
    snapshot.liveAvatarDiyEnabled === true &&
    isLiveAvatarId(snapshot.avatarId) &&
    snapshot.liveAvatarRig !== null
  );
}

function resolveSnapshotFallbackBuiltInId(snapshot: TeaAvatarSnapshot): TeaProfileAvatarId {
  const normalizedFallback = normalizeLegacyAvatarId(snapshot.lastBuiltInAvatarId);
  if (isTeaProfileAvatarId(normalizedFallback)) return normalizedFallback;
  return DEFAULT_TEA_AVATAR_ID;
}

function resolveEffectiveSnapshotAvatarId(snapshot: TeaAvatarSnapshot): string {
  const rawId: string = (snapshot.avatarId ?? "").trim();
  if (!rawId) return resolveSnapshotFallbackBuiltInId(snapshot);
  if (isLiveAvatarId(rawId)) {
    return isSnapshotLiveAvatarActive(snapshot)
      ? rawId
      : resolveSnapshotFallbackBuiltInId(snapshot);
  }
  const nonLiveId = String(rawId);
  if (nonLiveId.startsWith("custom:")) return nonLiveId;
  const normalized = normalizeLegacyAvatarId(nonLiveId);
  return isTeaProfileAvatarId(normalized) ? normalized : resolveSnapshotFallbackBuiltInId(snapshot);
}

/**
 * Resolves the protocol-allowlisted built-in avatar ID strictly from the provided snapshot
 * (zero global store leakage; never hardcodes `xiaoyang-color` when another companion is active).
 */
export function resolveSyncedTeaProtocolAvatarId(
  snapshot: TeaAvatarSnapshot = assistantAvatarStore.get(),
): TeaProfileAvatarId {
  const effectiveId = resolveEffectiveSnapshotAvatarId(snapshot);
  if (isTeaProfileAvatarId(effectiveId)) return effectiveId;
  return resolveSnapshotFallbackBuiltInId(snapshot);
}

export interface TeaSelfAvatarResolution {
  src: string;
  avatarId: string;
  sourceKind: "live-diy" | "custom" | "official";
}

/**
 * Resolves the user's OWN Tea House avatar strictly from `snapshot` (defaulting to live `assistantAvatarStore`):
 * 1. Active Live2D DIY rig -> safe snapshot / custom source / allowlisted pure-white preset preview;
 * 2. Custom uploaded image (`custom:*`) -> validated safe `data:image/*;base64,...` URI
 *    (strictly rejecting `javascript:`, `data:text/html`, SVG, or untrusted external links);
 * 3. Active built-in companion -> that companion's portrait (or animated WebP for Slot 1 when `animated: true`).
 */
export function resolveTeaSelfAvatar(
  snapshot: TeaAvatarSnapshot = assistantAvatarStore.get(),
  opts?: { animated?: boolean },
): TeaSelfAvatarResolution {
  const effectiveId = resolveEffectiveSnapshotAvatarId(snapshot);
  if (isSnapshotLiveAvatarActive(snapshot) && snapshot.liveAvatarRig) {
    if (isSafeTeaCustomImageDataUrl(snapshot.liveAvatarSnapshotDataUrl)) {
      return {
        src: snapshot.liveAvatarSnapshotDataUrl.trim(),
        avatarId: effectiveId,
        sourceKind: "live-diy",
      };
    }
    if (
      snapshot.liveAvatarRig.presetId === "custom-upload" &&
      isSafeTeaCustomImageDataUrl(snapshot.liveAvatarCustomSourceDataUrl)
    ) {
      return {
        src: snapshot.liveAvatarCustomSourceDataUrl.trim(),
        avatarId: effectiveId,
        sourceKind: "live-diy",
      };
    }
    const preset = resolveSafeLiveAvatarPreviewPreset(snapshot.liveAvatarRig.presetId);
    return {
      src: assetUrl(`live-rigs/${preset}/preview.webp`),
      avatarId: effectiveId,
      sourceKind: "live-diy",
    };
  }
  if (effectiveId.startsWith("custom:")) {
    const customUrl = snapshot.customAvatars.find((c) => c.id === effectiveId)?.dataUrl ?? null;
    if (isSafeTeaCustomImageDataUrl(customUrl)) {
      return {
        src: customUrl.trim(),
        avatarId: effectiveId,
        sourceKind: "custom",
      };
    }
  }
  const protocolId = resolveSyncedTeaProtocolAvatarId(snapshot);
  return {
    src: opts?.animated ? resolveTeaAnimatedAvatarSrc(protocolId) : resolveTeaAvatarSrc(protocolId),
    avatarId: protocolId,
    sourceKind: "official",
  };
}

export function resolveTeaSelfAvatarSrc(snapshot = assistantAvatarStore.get()): string {
  return resolveTeaSelfAvatar(snapshot, { animated: false }).src;
}

export function resolveTeaSelfAnimatedAvatarSrc(snapshot = assistantAvatarStore.get()): string {
  return resolveTeaSelfAvatar(snapshot, { animated: true }).src;
}

export function getOrCreateLocalTeaVaultSyncKey(serverUrl: string, demoMode: boolean): string {
  if (demoMode) {
    if (!ephemeralDemoVaultSecret) ephemeralDemoVaultSecret = generateTeaVaultSyncKey();
    return ephemeralDemoVaultSecret;
  }
  const keyName = desktopVaultSyncStorageKey(serverUrl);
  try {
    if (typeof localStorage !== "undefined") {
      const existing = localStorage.getItem(keyName)?.trim();
      if (existing && existing.length >= 8 && !/^herdr-tea-vault-default::/i.test(existing)) return existing;
      const generated = generateTeaVaultSyncKey();
      localStorage.setItem(keyName, generated);
      return generated;
    }
  } catch { /* fallback to in-memory key */ }
  return generateTeaVaultSyncKey();
}

export function maskTeaVaultSyncKey(secret: string | null | undefined): string {
  const s = secret?.trim() ?? "";
  if (!s) return "未生成";
  if (s.length <= 10) return "••••••••";
  return `${s.slice(0, 6)} · •••••• · ${s.slice(-6)}`;
}

function createRelayTeaTransport(server: string): TeaTransport {
  return {
    async request<T>(path: string, opts?: { method?: string; body?: unknown }): Promise<T> {
      const token = getActiveToken() ?? undefined;
      return restRequest<T>(server, path, {
        method: opts?.method ?? (opts?.body !== undefined ? "POST" : "GET"),
        token,
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    },
  };
}

let activeEngine: TeaHouseEngine | null = null;
let activeServerKey: string | null = null;
let activeDemoHandle: DemoTeaTransportHandle | null = null;
let activeInitPromise: Promise<unknown> | null = null;
let ensureStartInFlight: { key: string; promise: Promise<TeaHouseEngine | null> } | null = null;
let inFlightPreviewInviteUrl: string | null = null; let enablingInviteUrlInFlight: string | null = null;
let acceptInviteInFlight: { rawLink: string; promise: Promise<{ room: TeaRoomSummary; peer: TeaPublicIdentity }> } | null = null;
let unsubWsFrames: (() => void) | null = null;
let unsubDemoFrames: (() => void) | null = null;
let unsubLiveLink: (() => void) | null = null;
let unsubFocusPoll: (() => void) | null = null;
let unsubAssistantAvatar: (() => void) | null = null;
let explicitAvatarOverride: string | null = null;
let avatarSyncInFlightKey: string | null = null;
let lastFailedAvatarSyncKey: string | null = null;
let lastObservedAssistantProtocolId: TeaProfileAvatarId = resolveSyncedTeaProtocolAvatarId();
let lastLiveStatus: string = liveStore.get().link;

function isDesktopAssistantSettingsHydrated(): boolean {
  const asst = assistantStore.get();
  return asst.settingsHydrated === true || asst.settings.teaHouseEnabled === true;
}

function reconcileSyncedProtocolAvatar(engineOverride?: TeaHouseEngine | null): void {
  if (assistantStore.get().settings.teaHouseEnabled !== true) return;
  const eng = engineOverride ?? activeEngine;
  if (!eng || eng !== activeEngine) return;
  const snap = eng.getSnapshot();
  if (!snap.ready || snap.vaultLocked || !snap.identity) return;
  if (explicitAvatarOverride !== null) return;

  const targetProtocolId = resolveSyncedTeaProtocolAvatarId();
  if (snap.identity.avatarId === targetProtocolId) {
    lastFailedAvatarSyncKey = null;
    return;
  }

  const syncKey = `${snap.identity.identityId}:${targetProtocolId}`;
  if (avatarSyncInFlightKey !== null || lastFailedAvatarSyncKey === syncKey) return;
  avatarSyncInFlightKey = syncKey;

  void eng
    .updateProfile({ avatarId: targetProtocolId })
    .then((updated) => {
      if (!updated || updated.avatarId !== targetProtocolId) {
        lastFailedAvatarSyncKey = syncKey;
      } else if (lastFailedAvatarSyncKey === syncKey) {
        lastFailedAvatarSyncKey = null;
      }
    })
    .catch(() => {
      lastFailedAvatarSyncKey = syncKey;
    })
    .finally(() => {
      if (avatarSyncInFlightKey === syncKey) {
        avatarSyncInFlightKey = null;
      }
      if (activeEngine !== eng || explicitAvatarOverride !== null) return;
      const latestSnap = eng.getSnapshot();
      if (!latestSnap.ready || latestSnap.vaultLocked || !latestSnap.identity) return;
      const latestTarget = resolveSyncedTeaProtocolAvatarId();
      const latestKey = `${latestSnap.identity.identityId}:${latestTarget}`;
      if (
        latestSnap.identity.avatarId !== latestTarget &&
        latestKey !== syncKey &&
        lastFailedAvatarSyncKey !== latestKey
      ) {
        reconcileSyncedProtocolAvatar(eng);
      }
    });
}

function applyEngineSnapshot(snap: TeaEngineSnapshot, sourceEngine?: TeaHouseEngine): void {
  if (sourceEngine && sourceEngine !== activeEngine) return;
  teaHouseStore.set((prev) => {
    const firstRoomId = snap.rooms[0]?.id ?? null;
    const validActive =
      snap.activeRoomId && snap.rooms.some((r) => r.id === snap.activeRoomId)
        ? snap.activeRoomId
        : prev.activeRoomId && snap.rooms.some((r) => r.id === prev.activeRoomId)
          ? prev.activeRoomId
          : firstRoomId;
    const validSideThread =
      !snap.vaultLocked && prev.sideThreadRoomId && snap.rooms.some((r) => r.id === prev.sideThreadRoomId)
        ? prev.sideThreadRoomId
        : null;
    return {
      ...prev,
      ...snap,
      ...(snap.vaultLocked ? { sideExpanded: false } : {}),
      activeRoomId: validActive,
      sideThreadRoomId: validSideThread,
    };
  });
  if (snap.ready && !snap.vaultLocked && snap.identity) {
    reconcileSyncedProtocolAvatar(sourceEngine);
    const pendingInvite = teaHouseStore.get().pendingIncomingInviteUrl;
    if (pendingInvite && inFlightPreviewInviteUrl !== pendingInvite && enablingInviteUrlInFlight !== pendingInvite && teaHouseStore.get().confirmInvite?.rawLink !== pendingInvite) {
      teaHouseStore.set((prev) => (prev.pendingIncomingInviteUrl === pendingInvite ? { ...prev, pendingIncomingInviteUrl: null } : prev));
      queueMicrotask(() => {
        void previewTeaInviteLink(pendingInvite).catch((err) => {
          teaHouseStore.set((prev) => ({ ...prev, incomingInviteError: err instanceof Error ? err.message : "邀请链接已失效或过期" }));
        });
      });
    }
  }
}

function capturePendingLocationInvite(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const href = window.location.href;
    const parsed = parseTeaInviteLink(href);
    if (!parsed) return null;
    const url = new URL(href);
    const hasTeaParam = url.searchParams.has("teaInvite");
    const hasTeaPath = /(?:^|\/)tea(?:\/invite)?\/[A-Za-z0-9_-]{12,96}\/?$/i.test(url.pathname);
    const hasTeaHash = /(?:^|[#&])tea(?:Invite)?=/i.test(url.hash);
    if (!hasTeaParam && !hasTeaPath && !hasTeaHash) return null;
    url.searchParams.delete("teaInvite");
    url.searchParams.delete("relay");
    if (hasTeaHash || url.hash.startsWith("#k=")) url.hash = "";
    const nextPath = hasTeaPath ? "/" : url.pathname;
    window.history.replaceState({}, "", nextPath + url.search + url.hash);
    return href;
  } catch {
    return null;
  }
}

export function stopTeaHouse(opts?: { clearIncomingInvites?: boolean }): void {
  unsubWsFrames?.();
  unsubWsFrames = null;
  unsubDemoFrames?.();
  unsubDemoFrames = null;
  unsubLiveLink?.();
  unsubLiveLink = null;
  unsubFocusPoll?.();
  unsubFocusPoll = null;
  unsubAssistantAvatar?.();
  unsubAssistantAvatar = null;
  explicitAvatarOverride = null;
  avatarSyncInFlightKey = null;
  lastFailedAvatarSyncKey = null;
  lastObservedAssistantProtocolId = resolveSyncedTeaProtocolAvatarId();
  activeEngine?.dispose();
  activeEngine = null;
  activeServerKey = null;
  activeDemoHandle = null;
  activeInitPromise = null; ensureStartInFlight = null; acceptInviteInFlight = null;
  activeTeaSurfaceTokens.clear();
  const prev = teaHouseStore.get();
  const clearIncoming = opts?.clearIncomingInvites === true;
  teaHouseStore.set({
    ...INITIAL_TEA_STATE,
    assistantSettingsHydrated: clearIncoming ? false : isDesktopAssistantSettingsHydrated(),
    pendingIncomingInviteUrl: clearIncoming ? null : prev.pendingIncomingInviteUrl,
    inviteEnablePromptUrl: clearIncoming ? null : prev.inviteEnablePromptUrl,
    incomingInviteError: clearIncoming ? null : prev.incomingInviteError,
  });
}

function attachTeaHouseEngine(hydratedPairSecret?: string): TeaHouseEngine | null {
  if (assistantStore.get().settings.teaHouseEnabled !== true) {
    if (activeEngine) stopTeaHouse();
    return null;
  }
  const st = settingsStore.get();
  const server = st.server || "demo://local";
  const deviceId = st.deviceId || "desktop-local";
  const demoMode = isMockServer(server);
  const key = `${server}::${deviceId}`;

  if (activeEngine && activeServerKey === key) {
    return activeEngine;
  }

  const prevSideTab = teaHouseStore.get().sideTab;
  const prevSideSubView = teaHouseStore.get().sideSubView;
  const prevSideExpanded = teaHouseStore.get().sideExpanded;
  stopTeaHouse();
  activeServerKey = key;

  let transport: TeaTransport;
  if (demoMode) {
    activeDemoHandle = createDemoTeaTransport(deviceId);
    transport = activeDemoHandle.transport;
  } else {
    transport = createRelayTeaTransport(server);
  }

  const webOrigin =
    !demoMode && typeof window !== "undefined" && /^https?:$/i.test(window.location.protocol)
      ? window.location.origin
      : undefined;
  const universalInviteBaseUrl = !demoMode && /^https?:\/\//i.test(server) ? server : webOrigin;
  const pairSecret = hydratedPairSecret || getOrCreateLocalTeaVaultSyncKey(server, demoMode);
  const syncedProtocolAvatarId = resolveSyncedTeaProtocolAvatarId();
  lastObservedAssistantProtocolId = syncedProtocolAvatarId;
  const engine = new TeaHouseEngine({
    transport,
    deviceId,
    pairSecret,
    autoHealEmptyShell: !demoMode,
    ...(demoMode ? { displayName: DEMO_DEFAULT_USER_NAME, avatarId: syncedProtocolAvatarId } : {}),
    webOrigin,
    ...(universalInviteBaseUrl ? { universalInviteBaseUrl } : {}),
    storage: demoMode ? undefined : createDesktopTeaKeyStorage(server),
    onVaultSyncKeyReceived: async (grantedSecret) => {
      if (demoMode) ephemeralDemoVaultSecret = grantedSecret;
      else await persistDesktopTeaVaultSyncKey(server, grantedSecret);
      if (activeEngine === engine) teaHouseStore.set((prev) => ({ ...prev, vaultSyncKey: grantedSecret }));
    },
    onChange: (snap) => applyEngineSnapshot(snap, engine),
    onIncomingMessage: (msg, room) => {
      const cur = teaHouseStore.get();
      if (cur.teaSurfaceActive && (cur.activeRoomId === msg.roomId || cur.sideThreadRoomId === msg.roomId)) return;
      const roomTitle = room?.title || msg.senderDisplayName || "好友";
      const preview = msg.verified ? msg.text.replace(/\s+/g, " ").trim() : "收到一条新消息";
      teaHouseStore.set((prev) => ({
        ...prev,
        unreadByRoom: { ...prev.unreadByRoom, [msg.roomId]: Math.max(prev.unreadByRoom[msg.roomId] ?? 0, 1) },
        latestIncomingAlert: {
          id: msg.msgId, roomId: msg.roomId, roomTitle, senderName: msg.senderDisplayName || roomTitle,
          ...(msg.senderAvatarId ? { senderAvatarId: msg.senderAvatarId } : {}),
          preview: preview || "发来一条新消息", createdAt: msg.createdAt,
        },
      }));
    },
  });
  activeEngine = engine;
  teaHouseStore.set((prev) => ({
    ...prev, sideTab: prevSideTab, sideSubView: prevSideSubView, sideExpanded: prevSideExpanded,
    isDemoMode: demoMode, vaultSyncKey: pairSecret,
  }));

  unsubAssistantAvatar = assistantAvatarStore.subscribe(() => {
    if (assistantStore.get().settings.teaHouseEnabled !== true) return;
    const nextProtocolId = resolveSyncedTeaProtocolAvatarId();
    if (nextProtocolId !== lastObservedAssistantProtocolId) {
      lastObservedAssistantProtocolId = nextProtocolId;
      explicitAvatarOverride = null;
      lastFailedAvatarSyncKey = null;
    }
    reconcileSyncedProtocolAvatar(engine);
  });

  if (demoMode && activeDemoHandle) {
    unsubDemoFrames = activeDemoHandle.onFrame((f) => {
      if (assistantStore.get().settings.teaHouseEnabled !== true) return;
      void engine.handleServerFrame(f).catch(() => {});
    });
  } else {
    unsubWsFrames = registerTeaFrameListener((frame: ServerFrame) => {
      if (frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event") {
        void engine.handleServerFrame(frame as TeaIncomingServerFrame).catch(() => {});
      }
    });
    lastLiveStatus = liveStore.get().link;
    unsubLiveLink = liveStore.subscribe(() => {
      const nextLink = liveStore.get().link;
      if (nextLink === "online" && lastLiveStatus !== "online" && assistantStore.get().settings.teaHouseEnabled === true) {
        lastFailedAvatarSyncKey = null;
        if (engine.getSnapshot().vaultLocked) void engine.pollPendingDeviceGrant().catch(() => {});
        else void engine.syncAll().catch(() => {});
      }
      lastLiveStatus = nextLink;
    });
    if (typeof window !== "undefined") {
      const onWake = () => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (assistantStore.get().settings.teaHouseEnabled !== true || activeEngine !== engine) return;
        if (engine.getSnapshot().vaultLocked) void engine.pollPendingDeviceGrant().catch(() => {});
      };
      window.addEventListener("focus", onWake);
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onWake);
      unsubFocusPoll = () => {
        window.removeEventListener("focus", onWake);
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onWake);
      };
    }
  }

  return engine;
}

async function hydrateFederationLocalInfo(
  eng: TeaHouseEngine,
  forceRefresh = false,
): Promise<TeaFederationLocalInfo | null> {
  const fedInfo = await eng.getFederationLocalInfo(forceRefresh).catch(() => null);
  if (activeEngine === eng && fedInfo) {
    teaHouseStore.set((prev) => ({ ...prev, federationLocalInfo: fedInfo }));
  }
  return fedInfo;
}

export async function ensureTeaHouseStarted(): Promise<TeaHouseEngine | null> {
  if (assistantStore.get().settings.teaHouseEnabled !== true) {
    if (activeEngine) stopTeaHouse();
    return null;
  }
  const st = settingsStore.get();
  const server = st.server || "demo://local";
  const deviceId = st.deviceId || "desktop-local";
  const demoMode = isMockServer(server);
  const scopeKey = `${server}::${deviceId}`;

  if (ensureStartInFlight && ensureStartInFlight.key === scopeKey) {
    return ensureStartInFlight.promise;
  }

  const run = (async (): Promise<TeaHouseEngine | null> => {
    const hydratedSecret = !demoMode ? await hydrateDesktopTeaVaultSyncKey(server).catch(() => undefined) : undefined;
    const latest = settingsStore.get();
    if (
      assistantStore.get().settings.teaHouseEnabled !== true ||
      `${latest.server || "demo://local"}::${latest.deviceId || "desktop-local"}` !== scopeKey
    ) {
      return null;
    }
    const engine = attachTeaHouseEngine(hydratedSecret);
    if (!engine) return null;

    const snap = engine.getSnapshot();
    if (!snap.ready) {
      if (!activeInitPromise) {
        const targetEngine = engine;
        const p = targetEngine.init().finally(() => {
          if (activeInitPromise === p) activeInitPromise = null;
        });
        activeInitPromise = p;
      }
      await activeInitPromise;
      if (activeEngine !== engine) return null;
    }

    reconcileSyncedProtocolAvatar(engine);
    if (!teaHouseStore.get().isDemoMode) void hydrateFederationLocalInfo(engine, false);
    const pendingUrl = capturePendingLocationInvite();
    if (pendingUrl) void handleIncomingTeaInviteUrl(pendingUrl).catch(() => {});
    return engine;
  })();

  const flight = { key: scopeKey, promise: run };
  ensureStartInFlight = flight;
  try {
    return await run;
  } finally {
    if (ensureStartInFlight === flight) ensureStartInFlight = null;
  }
}

export function resolveTeaAvatarSrc(avatarId?: string | null): string {
  const clean = (avatarId ?? "").trim();
  const safeId = isTeaProfileAvatarId(clean) ? clean : DEFAULT_TEA_AVATAR_ID;
  return resolveSidebarAssistantAvatarSrc(safeId, assetUrl);
}

/**
 * Resolves the pure-white official animated avatar for Tea Circle hero cards, invite stages,
 * and active thread headers (using the real animated WebP for the default lamb companion,
 * and pure-white official portraits for all other built-in companions).
 */
export function resolveTeaAnimatedAvatarSrc(avatarId?: string | null): string {
  const clean = (avatarId ?? "").trim();
  if (
    !clean ||
    clean === DEFAULT_TEA_AVATAR_ID ||
    clean === "xiaoyang" ||
    clean === "xiaoyang-ink" ||
    clean === "xiaoyang-pocket" ||
    clean.startsWith("xiaoyang-ink-")
  ) {
    return assetUrl(LIVE_ANIMATED_XIAOYANG_ASSET);
  }
  return resolveTeaAvatarSrc(clean);
}

const ASSISTANT_CONSULT_MSG_RE = /^(?:【[^】]{1,16}(?:请教|回复|协同|同步|摘要)】|\[助理(?:协同|请教|回复)\])/;

/** Identifies transparent assistant-to-assistant collaboration records inside the shared timeline. */
export function isAssistantConsultMessage(text: string): boolean {
  return ASSISTANT_CONSULT_MSG_RE.test(text.trim());
}

export function resolveTeaSelfName(
  identity: TeaPublicIdentity | null | undefined,
  opts?: {
    vaultLocked?: boolean;
    hasSocialData?: boolean;
    assistantCustomName?: string | null;
    deviceName?: string | null;
  },
): string {
  const realName = identity?.displayName?.trim();
  if (realName && realName !== TEA_FALLBACK_DISPLAY_NAME) return realName;
  if (opts?.vaultLocked) {
    return "同步加密钥匙中";
  }
  const customAsst = opts?.assistantCustomName?.trim();
  if (customAsst) return customAsst;
  const devName = opts?.deviceName?.trim();
  if (devName) return devName;
  return realName || DEMO_DEFAULT_USER_NAME;
}

export function getTotalTeaUnread(state: Pick<TeaHouseStoreState, "unreadByRoom">): number {
  let total = 0;
  for (const n of Object.values(state.unreadByRoom)) {
    if (n > 0) total += n;
  }
  return total;
}

export function setTeaSideTab(tab: TeaSideCardTab): void {
  teaHouseStore.set((prev) => ({
    ...prev,
    sideTab: tab,
    ...(tab === "assistant" ? { sideThreadRoomId: null, sideExpanded: false } : {}),
  }));
}

export function setTeaSideSubView(view: TeaSideSubView): void {
  teaHouseStore.set((prev) => ({
    ...prev,
    sideSubView: view,
    ...(view !== "chats" && !prev.sideExpanded ? { sideThreadRoomId: null } : {}),
  }));
}

export function setTeaSideExpanded(expanded: boolean): void {
  const prev = teaHouseStore.get();
  const effectiveExpanded = prev.vaultLocked ? false : expanded;
  const nextRoomId = effectiveExpanded
    ? prev.sideThreadRoomId ?? prev.activeRoomId ?? prev.rooms[0]?.id ?? null
    : null;
  if (effectiveExpanded && nextRoomId) {
    activeEngine?.setActiveRoom(nextRoomId);
  }
  teaHouseStore.set((cur) => {
    const hasUnread = Boolean(nextRoomId && cur.unreadByRoom[nextRoomId]);
    const nextUnread = hasUnread ? { ...cur.unreadByRoom } : cur.unreadByRoom;
    if (hasUnread && nextRoomId) {
      delete nextUnread[nextRoomId];
    }
    return {
      ...cur,
      sideExpanded: effectiveExpanded,
      sideThreadRoomId: nextRoomId,
      ...(nextRoomId ? { activeRoomId: nextRoomId, unreadByRoom: nextUnread } : {}),
    };
  });
}

export function toggleTeaSideExpanded(): void {
  setTeaSideExpanded(!teaHouseStore.get().sideExpanded);
}

export function openTeaSideThread(roomId: string | null): void {
  activeEngine?.setActiveRoom(roomId);
  teaHouseStore.set((prev) => ({
    ...prev,
    sideTab: "teahouse",
    ...(roomId ? { sideSubView: "chats" as TeaSideSubView } : {}),
    sideThreadRoomId: roomId,
    ...(roomId ? { activeRoomId: roomId } : {}),
  }));
}

export function setTeaRosterFilter(filter: TeaRosterFilter): void {
  teaHouseStore.set((prev) => ({ ...prev, filter }));
}

export function selectTeaFullRoom(roomId: string): void {
  activeEngine?.setActiveRoom(roomId);
  teaHouseStore.set((prev) => ({ ...prev, activeRoomId: roomId }));
}

/**
 * Updates the user's own Tea House profile (`displayName`, `statusText`, `avatarId`),
 * persisted to Relay SQLite (`PATCH /v1/tea/identity`) and synced across PC + Mobile.
 */
export async function updateTeaProfile(patch: TeaProfilePatch): Promise<TeaPublicIdentity> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  const hasExplicitAvatar = patch.avatarId !== undefined;
  const previousOverride = explicitAvatarOverride;
  if (hasExplicitAvatar) {
    explicitAvatarOverride = patch.avatarId ?? null;
  }
  try {
    return await eng.updateProfile(patch);
  } catch (err) {
    if (hasExplicitAvatar && explicitAvatarOverride === (patch.avatarId ?? null)) {
      explicitAvatarOverride = previousOverride;
    }
    throw err;
  }
}

export async function sendTeaMessage(roomId: string, text: string): Promise<TeaDecryptedMessage> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  return eng.sendMessage(roomId, text);
}

export async function createTeaGroup(title: string, memberIds: string[], activate = true): Promise<TeaRoomSummary> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  const room = await eng.createGroup(title, memberIds);
  if (activate) eng.setActiveRoom(room.id);
  teaHouseStore.set((prev) => ({
    ...prev,
    activeRoomId: room.id,
    createGroupOpen: false,
  }));
  return room;
}

export async function leaveTeaRoom(roomId: string): Promise<void> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  await eng.leaveRoom(roomId);
  teaHouseStore.set((prev) => ({
    ...prev,
    sideThreadRoomId: prev.sideThreadRoomId === roomId ? null : prev.sideThreadRoomId,
  }));
}

export async function removeTeaPeer(peerIdentityId: string): Promise<void> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  await eng.removePeer(peerIdentityId);
  const snap = eng.getSnapshot();
  teaHouseStore.set((prev) => ({
    ...prev,
    sideThreadRoomId:
      prev.sideThreadRoomId && snap.rooms.some((r) => r.id === prev.sideThreadRoomId)
        ? prev.sideThreadRoomId
        : null,
  }));
}

/**
 * Generates a fresh 15-minute single-use `#k=` invite link inline (without forcing a modal).
 * Used directly by the side-card「临时邀请与添加好友」TYPE card.
 */
export async function generateTeaInvite(
  kind: TeaInviteKind = "dm",
  roomId?: string,
): Promise<TeaActiveInviteState> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  const prev = teaHouseStore.get().activeInvite;
  if (prev) {
    await eng.revokeInvite(prev.invite.token).catch(() => {});
  }
  teaHouseStore.set((s) => ({ ...s, inviteError: null }));
  const fedInfo = await hydrateFederationLocalInfo(eng, true);
  try {
    const created = await eng.createInvite(kind, roomId, TEA_INVITE_TTL_MS);
    teaHouseStore.set((s) => ({
      ...s,
      inviteModalKind: kind,
      inviteModalRoomId: roomId ?? null,
      activeInvite: created,
      inviteError: null,
      federationLocalInfo: fedInfo ?? s.federationLocalInfo,
    }));
    return created;
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : "生成邀请链接失败，请稍后重试";
    teaHouseStore.set((s) => ({
      ...s,
      inviteModalKind: kind,
      inviteModalRoomId: roomId ?? null,
      activeInvite: null,
      inviteError: message,
      federationLocalInfo: fedInfo ?? s.federationLocalInfo,
    }));
    throw err;
  }
}

export async function openTeaInviteModal(kind: TeaInviteKind = "dm", roomId?: string): Promise<void> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  teaHouseStore.set((prev) => ({
    ...prev,
    inviteModalOpen: true,
    inviteModalKind: kind,
    inviteModalRoomId: roomId ?? null,
    activeInvite: null,
    inviteError: null,
  }));
  const fedInfo = await hydrateFederationLocalInfo(eng, true);
  try {
    const created = await eng.createInvite(kind, roomId, TEA_INVITE_TTL_MS);
    teaHouseStore.set((prev) => ({
      ...prev,
      activeInvite: created,
      inviteError: null,
      federationLocalInfo: fedInfo ?? prev.federationLocalInfo,
    }));
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : "生成邀请链接失败，请检查会合中继或稍后重试";
    teaHouseStore.set((prev) => ({
      ...prev,
      activeInvite: null,
      inviteError: message,
      federationLocalInfo: fedInfo ?? prev.federationLocalInfo,
    }));
  }
}

export async function rotateTeaInvite(): Promise<TeaActiveInviteState> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  const st = teaHouseStore.get();
  if (st.activeInvite) {
    await eng.revokeInvite(st.activeInvite.invite.token).catch(() => {});
  }
  teaHouseStore.set((prev) => ({ ...prev, inviteError: null }));
  const fedInfo = await hydrateFederationLocalInfo(eng, true);
  try {
    const created = await eng.createInvite(
      st.inviteModalKind,
      st.inviteModalRoomId ?? undefined,
      TEA_INVITE_TTL_MS,
    );
    teaHouseStore.set((prev) => ({
      ...prev,
      activeInvite: created,
      inviteError: null,
      federationLocalInfo: fedInfo ?? prev.federationLocalInfo,
    }));
    return created;
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : "刷新邀请链接失败，请检查会合中继或稍后重试";
    teaHouseStore.set((prev) => ({
      ...prev,
      activeInvite: null,
      inviteError: message,
      federationLocalInfo: fedInfo ?? prev.federationLocalInfo,
    }));
    throw err;
  }
}

/**
 * Saves or clears the public hub Relay URL for local/private Relays and automatically
 * re-issues the active invite in-place so link & QR update immediately.
 */
export async function saveTeaFederationHubUrl(hubUrl: string): Promise<TeaFederationConfigResponse> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  const updated = await eng.setFederationHubUrl(hubUrl.trim());
  const st = teaHouseStore.get();
  teaHouseStore.set((prev) => ({
    ...prev,
    inviteError: null,
    federationLocalInfo: {
      federationSignPublicKey: updated.federationSignPublicKey,
      publicBaseUrl: updated.publicBaseUrl,
      isLocalOrPrivate: updated.isLocalOrPrivate,
      federationHubUrl: updated.federationHubUrl,
    },
  }));
  if (st.inviteModalOpen || st.activeInvite || st.inviteError) {
    await rotateTeaInvite();
  }
  return updated;
}

export function closeTeaInviteModal(): void {
  teaHouseStore.set((prev) => ({ ...prev, inviteModalOpen: false, inviteError: null }));
}

export async function previewTeaInviteLink(rawLink: string): Promise<TeaPendingConfirmInvite> {
  const clean = rawLink.trim();
  if (!parseTeaInviteLink(clean)) throw new Error("邀请链接格式无效，请粘贴完整的临时邀请链接");
  const keepPendingForVaultSync = (): never => {
    teaHouseStore.set((prev) => ({ ...prev, pendingIncomingInviteUrl: clean, inviteEnablePromptUrl: null }));
    throw new Error("正在等待已登录设备自动同步加密钥匙，同步完成后将自动弹出好友确认卡");
  };
  let eng: TeaHouseEngine | null;
  try { eng = await ensureTeaHouseStarted(); } catch (err) {
    if (teaHouseStore.get().vaultLocked || activeEngine?.getSnapshot().vaultLocked) keepPendingForVaultSync();
    throw err;
  }
  if (!eng) throw new Error("请先在实验性功能中开启伙伴");
  if (eng.getSnapshot().vaultLocked) keepPendingForVaultSync();
  inFlightPreviewInviteUrl = clean;
  try {
    const result = await eng.previewInvite(clean);
    const pending: TeaPendingConfirmInvite = { rawLink: clean, preview: result.preview, pairwiseFingerprint: result.pairwiseFingerprint, handshakeKey: result.handshakeKey };
    teaHouseStore.set((prev) => ({
      ...prev, inviteModalOpen: false, confirmInvite: pending,
      pendingIncomingInviteUrl: prev.pendingIncomingInviteUrl === clean ? null : prev.pendingIncomingInviteUrl,
      inviteEnablePromptUrl: prev.inviteEnablePromptUrl === clean ? null : prev.inviteEnablePromptUrl,
    }));
    return pending;
  } finally {
    if (inFlightPreviewInviteUrl === clean) inFlightPreviewInviteUrl = null;
  }
}

export async function triggerDemoIncomingTeaInvite(): Promise<TeaPendingConfirmInvite> {
  await ensureTeaHouseStarted();
  if (!activeDemoHandle) throw new Error("当前不在本地演示模式");
  const incoming = await activeDemoHandle.createIncomingDemoInvite();
  return previewTeaInviteLink(incoming.url);
}

export async function acceptPendingTeaInvite(activate = true): Promise<{ room: TeaRoomSummary; peer: TeaPublicIdentity }> {
  const pending = teaHouseStore.get().confirmInvite;
  if (!pending) throw new Error("当前没有待确认的邀请");
  if (acceptInviteInFlight && acceptInviteInFlight.rawLink === pending.rawLink) return acceptInviteInFlight.promise;
  const run = (async () => {
    const eng = await ensureTeaHouseStarted();
    if (!eng) throw new Error("请先在实验性功能中开启伙伴");
    const accepted = await eng.acceptInvite(pending.rawLink);
    if (activate) eng.setActiveRoom(accepted.room.id);
    teaHouseStore.set((prev) => ({ ...prev, confirmInvite: null, activeRoomId: accepted.room.id }));
    return accepted;
  })();
  const flight = { rawLink: pending.rawLink, promise: run };
  acceptInviteInFlight = flight;
  try { return await run; } finally { if (acceptInviteInFlight === flight) acceptInviteInFlight = null; }
}

export function dismissPendingTeaInvite(): void {
  teaHouseStore.set((prev) => ({ ...prev, confirmInvite: null }));
}

/**
 * Ref-counted active surface registration so overlapping mount/unmount transitions
 * (e.g. side card fading out 210ms after full stage mounts) NEVER clobber `teaSurfaceActive`.
 */
export function acquireTeaSurfaceActive(surfaceLabel = "surface"): () => void {
  const token = `${surfaceLabel}:${nextTeaSurfaceTokenSeq++}`;
  activeTeaSurfaceTokens.add(token);
  teaHouseStore.set((prev) => {
    const clearAlert =
      prev.latestIncomingAlert !== null &&
      (prev.activeRoomId === prev.latestIncomingAlert.roomId ||
        prev.sideThreadRoomId === prev.latestIncomingAlert.roomId);
    if (prev.teaSurfaceActive && !clearAlert) return prev;
    return {
      ...prev,
      teaSurfaceActive: true,
      ...(clearAlert ? { latestIncomingAlert: null } : {}),
    };
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTeaSurfaceTokens.delete(token);
    const stillActive = activeTeaSurfaceTokens.size > 0;
    teaHouseStore.set((prev) => (prev.teaSurfaceActive === stillActive ? prev : { ...prev, teaSurfaceActive: stillActive }));
  };
}

export function setTeaSurfaceActive(active: boolean): void {
  if (active) {
    activeTeaSurfaceTokens.add(LEGACY_SURFACE_TOKEN);
  } else {
    activeTeaSurfaceTokens.delete(LEGACY_SURFACE_TOKEN);
  }
  const stillActive = activeTeaSurfaceTokens.size > 0;
  teaHouseStore.set((prev) => (prev.teaSurfaceActive === stillActive ? prev : { ...prev, teaSurfaceActive: stillActive }));
}

export function dismissTeaIncomingAlert(): void {
  teaHouseStore.set((prev) => (prev.latestIncomingAlert ? { ...prev, latestIncomingAlert: null } : prev));
}

export function openTeaRoomFromAlert(roomId: string, deferUntilVisible = false): void {
  if (!deferUntilVisible) activeEngine?.setActiveRoom(roomId);
  teaHouseStore.set(prev => ({...prev, latestIncomingAlert: null, pendingOpenRoomId: roomId,
    ...(!deferUntilVisible ? {activeRoomId:roomId, sideTab:"teahouse" as const, sideThreadRoomId:roomId,
      unreadByRoom: {...prev.unreadByRoom, [roomId]:0}} : {})}));
}

export function acquirePhoneRoom(id: string) {
  selectTeaFullRoom(id);
  const release = acquireTeaSurfaceActive("phone");
  return () => {
    release();
    if (!teaHouseStore.get().teaSurfaceActive && teaHouseStore.get().activeRoomId === id) activeEngine?.setActiveRoom(null);
  };
}

export function consumePendingTeaOpenRoom(): string | null {
  const roomId = teaHouseStore.get().pendingOpenRoomId;
  if (!roomId) return null;
  teaHouseStore.set((prev) => ({ ...prev, pendingOpenRoomId: null }));
  return roomId;
}

/**
 * Handles any incoming Tea House universal invite link (`https://.../tea/invite/...#k=...`,
 * `?teaInvite=...#k=...`, `#tea=...&k=...`, `herdrpocket://tea/invite/...#k=...`, or `herdr://...`)
 * from any screen without dropping links during cold-start hydration or when Tea House is OFF:
 * - Before `assistantSettings` hydrate: buffers `pendingIncomingInviteUrl` and replays deterministically.
 * - Hydrated & `teaHouseEnabled === true`: initializes Tea House and opens the Friend Confirm Card.
 * - Hydrated & `teaHouseEnabled !== true`: sets `inviteEnablePromptUrl` to show the 1-click enable guide.
 */
export async function handleIncomingTeaInviteUrl(rawUrl: string): Promise<boolean> {
  const clean = rawUrl.trim();
  const parsed = parseTeaInviteLink(clean);
  if (!parsed) return false;

  const cur = teaHouseStore.get();
  if (
    cur.pendingIncomingInviteUrl === clean ||
    cur.inviteEnablePromptUrl === clean ||
    cur.confirmInvite?.rawLink === clean ||
    inFlightPreviewInviteUrl === clean ||
    enablingInviteUrlInFlight === clean
  ) {
    return true;
  }

  const hydrated = isDesktopAssistantSettingsHydrated();
  if (!hydrated) {
    teaHouseStore.set((prev) => ({
      ...prev,
      assistantSettingsHydrated: false,
      pendingIncomingInviteUrl: clean,
    }));
    return true;
  }

  if (assistantStore.get().settings.teaHouseEnabled === true) {
    teaHouseStore.set((prev) => ({
      ...prev,
      assistantSettingsHydrated: true,
      pendingIncomingInviteUrl: null,
      inviteEnablePromptUrl: null,
    }));
    await previewTeaInviteLink(clean);
    return true;
  }

  teaHouseStore.set((prev) => ({
    ...prev,
    assistantSettingsHydrated: true,
    pendingIncomingInviteUrl: null,
    inviteEnablePromptUrl: clean,
  }));
  return true;
}

/**
 * 1-click action from the「收到伙伴邀请」enable guide modal:
 * enables Tea House via Relay settings, initializes identity, previews the invite,
 * and seamlessly transitions into the Friend Invite Confirmation Card.
 */
export async function enableTeaHouseAndPreviewInvite(
  rawUrl?: string,
): Promise<TeaPendingConfirmInvite | null> {
  const target =
    rawUrl?.trim() ||
    teaHouseStore.get().inviteEnablePromptUrl ||
    teaHouseStore.get().pendingIncomingInviteUrl;
  if (!target) return null;
  if (!parseTeaInviteLink(target)) {
    teaHouseStore.set((prev) => ({
      ...prev,
      inviteEnablePromptUrl: null,
      pendingIncomingInviteUrl: null,
    }));
    throw new Error("邀请链接格式无效，请粘贴完整的临时邀请链接");
  }
  enablingInviteUrlInFlight = target;
  let enabledOk = false;
  try {
    await updateAssistantSettings({ teaHouseEnabled: true });
    enabledOk = true;
    try {
      const eng = await ensureTeaHouseStarted();
      if (!eng) throw new Error("伙伴初始化失败，请稍后重试");
    } catch (initErr) {
      if (teaHouseStore.get().vaultLocked || activeEngine?.getSnapshot().vaultLocked) {
        teaHouseStore.set((prev) => ({ ...prev, assistantSettingsHydrated: true, inviteEnablePromptUrl: null, pendingIncomingInviteUrl: target }));
        return null;
      }
      throw initErr;
    }
    const pending = await previewTeaInviteLink(target);
    teaHouseStore.set((prev) => ({ ...prev, assistantSettingsHydrated: true, inviteEnablePromptUrl: null, pendingIncomingInviteUrl: null }));
    return pending;
  } catch (err) {
    if (enabledOk && !(teaHouseStore.get().vaultLocked || activeEngine?.getSnapshot().vaultLocked)) {
      teaHouseStore.set((prev) => ({ ...prev, inviteEnablePromptUrl: null, pendingIncomingInviteUrl: null }));
    }
    throw err;
  } finally {
    if (enablingInviteUrlInFlight === target) enablingInviteUrlInFlight = null;
  }
}

export function dismissTeaInviteEnablePrompt(): void {
  teaHouseStore.set((prev) => ({
    ...prev,
    inviteEnablePromptUrl: null,
    pendingIncomingInviteUrl: null,
  }));
}

export function clearIncomingTeaInviteError(): void {
  teaHouseStore.set((prev) =>
    prev.incomingInviteError === null ? prev : { ...prev, incomingInviteError: null },
  );
}

/** Checks current browser location for an invite link (`?teaInvite=`, `/tea/invite/`, `#tea=`) and opens the compact card. */
export async function checkLocationForTeaInvite(): Promise<boolean> {
  const pending = capturePendingLocationInvite();
  if (!pending) return false;
  return handleIncomingTeaInviteUrl(pending);
}

function syncDesktopHydrationAndReplayIncomingInvite(): void {
  const asst = assistantStore.get();
  const hydrated = isDesktopAssistantSettingsHydrated();
  const cur = teaHouseStore.get();

  if (cur.assistantSettingsHydrated !== hydrated) {
    teaHouseStore.set((prev) => ({ ...prev, assistantSettingsHydrated: hydrated }));
  }
  if (!hydrated || enablingInviteUrlInFlight !== null) return;

  const pending = teaHouseStore.get().pendingIncomingInviteUrl;
  if (pending) {
    if (asst.settings.teaHouseEnabled === true) {
      teaHouseStore.set((prev) => ({
        ...prev,
        pendingIncomingInviteUrl: null,
        inviteEnablePromptUrl: null,
      }));
      void previewTeaInviteLink(pending).catch((err) => {
        teaHouseStore.set((prev) => ({
          ...prev,
          incomingInviteError: err instanceof Error ? err.message : "邀请链接已失效或过期",
        }));
      });
    } else {
      teaHouseStore.set((prev) => ({
        ...prev,
        pendingIncomingInviteUrl: null,
        inviteEnablePromptUrl: pending,
      }));
    }
    return;
  }

  const promptUrl = teaHouseStore.get().inviteEnablePromptUrl;
  if (promptUrl && asst.settings.teaHouseEnabled === true && inFlightPreviewInviteUrl !== promptUrl) {
    teaHouseStore.set((prev) => ({
      ...prev,
      inviteEnablePromptUrl: null,
    }));
    void previewTeaInviteLink(promptUrl).catch((err) => {
      teaHouseStore.set((prev) => ({
        ...prev,
        incomingInviteError: err instanceof Error ? err.message : "邀请链接已失效或过期",
      }));
    });
  }
}

function maybeStartBackgroundTeaGranter(): void {
  if (assistantStore.get().settings.teaHouseEnabled !== true) return;
  if (liveStore.get().link !== "online") return;
  const server = settingsStore.get().server || "";
  if (!server || isMockServer(server)) return;
  if (activeEngine || activeInitPromise || ensureStartInFlight) return;
  void ensureTeaHouseStarted().catch(() => {});
}

let lastObservedServer = settingsStore.get().server || "";
let lastObservedDeviceId = settingsStore.get().deviceId || "";
settingsStore.subscribe(() => {
  const st = settingsStore.get();
  const nextServer = st.server || "";
  const nextDeviceId = st.deviceId || "";
  if (nextServer !== lastObservedServer || nextDeviceId !== lastObservedDeviceId) {
    lastObservedServer = nextServer;
    lastObservedDeviceId = nextDeviceId;
    if (activeEngine || activeServerKey || ensureStartInFlight) {
      stopTeaHouse();
      maybeStartBackgroundTeaGranter();
    }
  }
});

assistantStore.subscribe(() => {
  syncDesktopHydrationAndReplayIncomingInvite();
  maybeStartBackgroundTeaGranter();
});
liveStore.subscribe(maybeStartBackgroundTeaGranter);

export function setTeaCreateGroupOpen(open: boolean): void {
  teaHouseStore.set((prev) => ({ ...prev, createGroupOpen: open }));
}

export function setTeaE2eeModalOpen(open: boolean): void {
  teaHouseStore.set((prev) => ({ ...prev, e2eeModalOpen: open }));
}

export function setTeaResetConfirmOpen(open: boolean): void {
  teaHouseStore.set((prev) => ({ ...prev, resetConfirmOpen: open }));
}

/**
 * Resets the account's cloud Tea House identity via `POST /v1/tea/identity/reset` (`{ confirmReset: true }`),
 * rotates a fresh client-only 256-bit vault sync key locally, generates brand-new Ed25519 + X25519 keys,
 * binds this device, and uploads a freshly encrypted cloud vault.
 */
export async function resetAndInitTeaHouse(): Promise<TeaPublicIdentity> {
  const engine = attachTeaHouseEngine();
  if (!engine) throw new Error("请先在实验性功能中开启伙伴");
  const st = settingsStore.get();
  const server = st.server || "demo://local";
  const demoMode = isMockServer(server);
  // Generate candidate sync key in memory ONLY; persist & swap strictly AFTER Relay confirms reset (200 OK).
  const freshSecret = generateTeaVaultSyncKey();
  const identity = await engine.resetAndReinitialize({
    newPairSecret: freshSecret,
    avatarId: resolveSyncedTeaProtocolAvatarId(),
    onResetConfirmed: async () => {
      explicitAvatarOverride = null;
      avatarSyncInFlightKey = null;
      lastFailedAvatarSyncKey = null;
      if (demoMode) ephemeralDemoVaultSecret = freshSecret;
      else await persistDesktopTeaVaultSyncKey(server, freshSecret);
      teaHouseStore.set((prev) => ({
        ...prev, vaultSyncKey: freshSecret, activeInvite: null, confirmInvite: null,
      }));
    },
  });
  teaHouseStore.set((prev) => ({
    ...prev,
    e2eeModalOpen: false,
    resetConfirmOpen: false,
  }));
  return identity;
}

/**
 * Applies a sync recovery key or custom sync passphrase (>= 8 chars) from another device
 * (unlocking an existing zero-knowledge cloud vault) or re-seals the current unlocked vault.
 */
export async function applyTeaVaultSyncKey(secret: string): Promise<boolean> {
  const clean = secret.trim();
  if (clean.length < 8) {
    throw new Error("同步密钥或口令至少需要 8 个字符");
  }
  if (/^herdr-tea-vault-default::/i.test(clean)) {
    throw new Error("禁止使用服务器地址派生的公开默认口令");
  }
  const st = settingsStore.get();
  const server = st.server || "demo://local";
  const demoMode = isMockServer(server);
  if (demoMode) ephemeralDemoVaultSecret = clean;
  else await persistDesktopTeaVaultSyncKey(server, clean);
  teaHouseStore.set((prev) => ({ ...prev, vaultSyncKey: clean }));
  if (activeEngine) {
    await activeEngine.rekeyVault(clean);
    return true;
  }
  const eng = await ensureTeaHouseStarted();
  return Boolean(eng?.getSnapshot().ready);
}

/**
 * Generates a fresh 256-bit client-only random sync key and re-seals the vault.
 */
export async function regenerateTeaVaultSyncKey(): Promise<string> {
  const fresh = generateTeaVaultSyncKey();
  await applyTeaVaultSyncKey(fresh);
  return fresh;
}

export function computeActivePeerSasFingerprint(
  room: TeaRoomSummary | null,
  selfId?: string | null,
): string | null {
  if (!room || !activeEngine || !selfId) return null;
  if (room.kind !== "dm") return null;
  const peer = room.members.find((m) => m.identityId !== selfId);
  if (!peer) return null;
  return activeEngine.computePeerFingerprint(peer);
}

export function computeGroupMaxEpoch(room: TeaRoomSummary): number {
  let maxEpoch = 0;
  for (const m of room.members) {
    if (m.leftAt === null && m.keyEpoch > maxEpoch) {
      maxEpoch = m.keyEpoch;
    }
  }
  return maxEpoch;
}

export function formatTeaClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function formatTeaCountdown(expiresAt: number, now = Date.now()): string {
  const remainSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const mm = String(Math.floor(remainSec / 60)).padStart(2, "0");
  const ss = String(remainSec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

/**
 * Resolves the top 3 pinned peers (strictly excluding self so the pinned strip
 * NEVER duplicates the user's own companion avatar).
 */
export function selectPinnedTeaPeers(
  peers: readonly TeaPeerView[],
  selfIdentityId?: string | null,
): TeaPeerView[] {
  const filtered = peers.filter((p) => p.peerIdentityId !== selfIdentityId);
  const pinned = filtered.filter((p) => p.pinned);
  const rest = filtered.filter((p) => !p.pinned);
  return [...pinned, ...rest].slice(0, 3);
}
