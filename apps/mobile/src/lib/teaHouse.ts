import "./cryptoPolyfill";
/**
 * Mobile Tea House E2EE Zustand store wrapping `TeaHouseEngine` from `@herdr-pocket/protocol`.
 *
 * Strict Zero Footprint Guarantee:
 * - When `useAssistant.getState().teaHouseEnabled !== true`:
 *   NEVER initializes crypto keys, NEVER calls `/v1/tea/*`, NEVER polls, and ignores all `tea_*` frames.
 * - When `teaHouseEnabled === true`:
 *   Uses real Relay HTTP + WS push OR `createDemoTeaTransport` on `mock://` servers,
 *   persists identity keys and a client-only 256-bit vault sync key via SecureStore/AsyncStorage
 *   (NEVER derived from `serverUrl` and NEVER sent to the Relay), seals/opens `tea_device_vault`
 *   with PBKDF2-HMAC-SHA256 (100,000 iterations) + AES-256-GCM, and triggers deterministic
 *   monotonic `sinceSeq` catch-up (`syncAll()`) on WS reconnect.
 */
import * as SecureStore from "expo-secure-store";
import { AppState } from "react-native";
import { create } from "zustand";
import {
  TEA_INVITE_TTL_MS,
  TeaHouseEngine,
  createDemoTeaTransport,
  generateTeaVaultSyncKey,
  parseTeaInviteLink,
  type DemoTeaTransportHandle,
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
  type TeaPendingDeviceGrantState,
  type TeaProfilePatch,
  type TeaPublicIdentity,
  type TeaRoomSummary,
  type TeaTransport,
  type TeaTransportRequestOptions,
  type TeaVaultMeta,
} from "@herdr-pocket/protocol";
import {
  registerTeaFrameListener,
  registerTeaReconnectListener,
  setTeaHouseEnabled,
  useAssistant,
} from "./assistant";
import { installMobileCryptoPolyfill } from "./cryptoPolyfill";
import { loadToken } from "./auth";
import { isMockServer } from "./mockFlag";
import { safeAsyncStorage, useLive, useSettings } from "./store";
import {
  TEA_MIN_VAULT_SECRET_LEN,
  normalizeMobileTeaInviteUrl,
  sumTeaUnreadCount,
  toSafeSecureStoreKey,
} from "./teaHouseHelpers";

const TEA_API_TIMEOUT_MS = 15_000;
const VAULT_SYNC_KEY_PREFIX = "herdr.tea.vault_sync_key.v1.";
let ephemeralDemoVaultSecret: string | null = null;

export interface TeaActiveInvite {
  invite: TeaInviteCreated;
  url: string;
  handshakeKey: string;
}

export interface TeaPendingInvitePreview {
  rawLink: string;
  preview: TeaInvitePreview;
  pairwiseFingerprint: string;
  handshakeKey?: string;
}

export interface TeaInviteSheetScope {
  kind: TeaInviteKind;
  roomId?: string;
  roomTitle?: string;
}

export interface MobileTeaIncomingAlert {
  id: string;
  roomId: string;
  roomTitle: string;
  senderName: string;
  preview: string;
  createdAt: number;
}

export interface TeaHouseStoreState {
  ready: boolean;
  initializing: boolean;
  vaultLocked: boolean;
  vaultMeta: TeaVaultMeta | null;
  pendingDeviceGrant: TeaPendingDeviceGrantState | null;
  error: string | null;
  isDemo: boolean;
  federationLocalInfo: TeaFederationLocalInfo | null;
  identity: TeaPublicIdentity | null;
  peers: TeaPeerView[];
  rooms: TeaRoomSummary[];
  messagesByRoom: Record<string, TeaDecryptedMessage[]>;
  unreadByRoom: Record<string, number>;
  totalUnread: number;
  activeRoomId: string | null;
  activeInvite: TeaActiveInvite | null;
  inviteError: string | null;
  pendingInvitePreview: TeaPendingInvitePreview | null;
  queuedInviteLink: string | null;
  /** Valid incoming Tea invite URL buffered before `useAssistant.settingsHydrated` becomes true. */
  pendingIncomingInviteUrl: string | null;
  /** Valid incoming Tea invite URL awaiting 1-click user confirmation to enable Tea House. */
  inviteEnablePromptUrl: string | null;
  /** Mirrors deterministic hydration state of `useAssistant` (`settingsHydrated || teaHouseEnabled`). */
  assistantSettingsHydrated: boolean;
  /** Signals root navigation to switch to `/(tabs)?segment=teahouse` after hydration/enablement. */
  pendingOpenTeaHouseTab: boolean;
  vaultSyncKey: string | null;
  hasCustomPairSecret: boolean;
  accountEditorExpanded: boolean;
  inviteSheetScope: TeaInviteSheetScope | null;
  latestIncomingAlert: MobileTeaIncomingAlert | null;
  setAccountEditorExpanded: (expanded: boolean) => void;
  toggleAccountEditor: () => void;
  setInviteSheetScope: (scope: TeaInviteSheetScope | null) => void;
  dismissIncomingAlert: () => void;
  ensureInitialized: () => Promise<boolean>;
  syncAll: () => Promise<void>;
  updateMobileTeaProfile: (patch: TeaProfilePatch) => Promise<TeaPublicIdentity>;
  setActiveRoom: (roomId: string | null) => void;
  sendMessage: (roomId: string, text: string) => Promise<TeaDecryptedMessage>;
  createGroup: (title: string, memberIdentityIds: string[]) => Promise<TeaRoomSummary>;
  leaveRoom: (roomId: string) => Promise<void>;
  setPeerPinned: (peerIdentityId: string, pinned: boolean) => Promise<void>;
  removePeer: (peerIdentityId: string) => Promise<void>;
  createInvite: (kind: TeaInviteKind, roomId?: string, ttlMs?: number) => Promise<TeaActiveInvite>;
  saveFederationHubUrl: (hubUrl: string) => Promise<TeaFederationConfigResponse>;
  revokeActiveInvite: () => Promise<void>;
  previewInvite: (linkOrToken: string) => Promise<TeaPendingInvitePreview>;
  acceptPendingInvite: () => Promise<{ room: TeaRoomSummary; peer: TeaPublicIdentity }>;
  dismissPendingInvite: () => void;
  queueInviteLink: (linkOrToken: string) => void;
  consumeQueuedInviteLink: () => Promise<TeaPendingInvitePreview | null>;
  receiveIncomingInviteUrl: (rawUrl: string) => "buffered" | "prompt_enable" | "queued" | "ignored";
  dismissInviteEnablePrompt: () => void;
  enableTeaHouseAndPreviewInvite: (rawUrl?: string) => Promise<TeaPendingInvitePreview | null>;
  consumePendingOpenTeaHouseTab: () => boolean;
  previewDemoIncomingInvite: () => Promise<TeaPendingInvitePreview>;
  computePeerFingerprint: (peer: { signPublicKey: string; dhPublicKey: string }) => string;
  setCustomPairSecret: (secret: string) => Promise<boolean>;
  clearCustomPairSecret: () => Promise<boolean>;
  regenerateVaultSyncKey: () => Promise<string>;
  resetAndReinitialize: () => Promise<boolean>;
  reset: () => void;
}

function emptyStoreData() {
  return {
    ready: false,
    initializing: false,
    vaultLocked: false,
    vaultMeta: null as TeaVaultMeta | null,
    pendingDeviceGrant: null as TeaPendingDeviceGrantState | null,
    error: null as string | null,
    isDemo: false,
    federationLocalInfo: null as TeaFederationLocalInfo | null,
    identity: null as TeaPublicIdentity | null,
    peers: [] as TeaPeerView[],
    rooms: [] as TeaRoomSummary[],
    messagesByRoom: {} as Record<string, TeaDecryptedMessage[]>,
    unreadByRoom: {} as Record<string, number>,
    totalUnread: 0,
    activeRoomId: null as string | null,
    activeInvite: null as TeaActiveInvite | null,
    inviteError: null as string | null,
    pendingInvitePreview: null as TeaPendingInvitePreview | null,
    queuedInviteLink: null as string | null,
    pendingIncomingInviteUrl: null as string | null,
    inviteEnablePromptUrl: null as string | null,
    assistantSettingsHydrated: false,
    pendingOpenTeaHouseTab: false,
    vaultSyncKey: null as string | null,
    hasCustomPairSecret: false,
    accountEditorExpanded: false,
    inviteSheetScope: null as TeaInviteSheetScope | null,
    latestIncomingAlert: null as MobileTeaIncomingAlert | null,
  };
}

let activeEngine: TeaHouseEngine | null = null;
let activeScopeKey: string | null = null;
let activeDemoHandle: DemoTeaTransportHandle | null = null;
let activeDemoUnsub: (() => void) | null = null;
let initInFlight: Promise<boolean> | null = null;
let engineGeneration = 0;
let enablingInviteUrlInFlight: string | null = null;
let acceptInviteInFlight: { rawLink: string; promise: Promise<{ room: TeaRoomSummary; peer: TeaPublicIdentity }> } | null = null;
let lastObservedIncomingUrl: string | null = null;

/** Caches the latest raw OS deep-link URL so `/tea/invite/[token]` can recover `#k=` fragments. */
export function recordLastObservedIncomingUrl(url: string | null | undefined): void {
  const clean = typeof url === "string" ? url.trim() : "";
  if (clean) lastObservedIncomingUrl = clean;
}

export function getLastObservedIncomingUrl(): string | null {
  return lastObservedIncomingUrl;
}

function isMobileAssistantSettingsHydrated(): boolean {
  const asst = useAssistant.getState();
  return asst.settingsHydrated === true || asst.teaHouseEnabled === true;
}

function vaultSyncKeyStorageKey(server: string): string {
  return toSafeSecureStoreKey(`${VAULT_SYNC_KEY_PREFIX}${server.trim().replace(/\/+$/, "").toLowerCase()}`);
}

async function getOrCreateLocalVaultSyncKey(server: string, isDemo: boolean): Promise<string> {
  if (isDemo) {
    if (!ephemeralDemoVaultSecret) {
      ephemeralDemoVaultSecret = generateTeaVaultSyncKey();
    }
    return ephemeralDemoVaultSecret;
  }
  const keyName = vaultSyncKeyStorageKey(server);
  const existing = (await readSecretWithFallback(keyName))?.trim();
  if (existing && existing.length >= TEA_MIN_VAULT_SECRET_LEN && !/^herdr-tea-vault-default::/i.test(existing)) {
    return existing;
  }
  const generated = generateTeaVaultSyncKey();
  await writeSecretWithFallback(keyName, generated);
  return generated;
}

async function readSecretWithFallback(key: string): Promise<string | null> {
  const safeKey = toSafeSecureStoreKey(key);
  try { const val = await SecureStore.getItemAsync(safeKey); if (typeof val === "string" && val.length > 0) return val; } catch { /* fallback */ }
  try { const fb = await safeAsyncStorage.getItem(safeKey); return typeof fb === "string" && fb.length > 0 ? fb : null; } catch { return null; }
}

async function writeSecretWithFallback(key: string, value: string): Promise<void> {
  const safeKey = toSafeSecureStoreKey(key);
  let storedInSecure = false;
  try { await SecureStore.setItemAsync(safeKey, value); storedInSecure = true; } catch { /* fallback */ }
  if (!storedInSecure) {
    try { await safeAsyncStorage.setItem(safeKey, value); } catch { /* ignore */ }
  } else {
    try { await safeAsyncStorage.removeItem(safeKey); } catch { /* ignore */ }
  }
}

async function removeSecretWithFallback(key: string): Promise<void> {
  const safeKey = toSafeSecureStoreKey(key);
  try { await SecureStore.deleteItemAsync(safeKey); } catch { /* ignore */ }
  try { await safeAsyncStorage.removeItem(safeKey); } catch { /* ignore */ }
}

function createServerScopedKeyStorage(server: string): TeaKeyStorage {
  const serverTag = server.trim().replace(/\/+$/, "").toLowerCase();
  return {
    getItem: (key) => readSecretWithFallback(`${serverTag}::${key}`),
    setItem: (key, value) => writeSecretWithFallback(`${serverTag}::${key}`, value),
    removeItem: (key) => removeSecretWithFallback(`${serverTag}::${key}`),
  };
}

function createRelayTeaTransport(expectedServer: string, expectedDeviceId: string): TeaTransport {
  return {
    async request<T>(path: string, opts?: TeaTransportRequestOptions): Promise<T> {
      if (useAssistant.getState().teaHouseEnabled !== true) {
        throw new Error("伙伴功能未开启");
      }
      const { server, deviceId } = useSettings.getState();
      if (!server || server !== expectedServer) {
        throw new Error("服务器连接已切换");
      }
      if (expectedDeviceId && deviceId && deviceId !== expectedDeviceId) {
        throw new Error("设备配对状态已变化");
      }
      const token = await loadToken();
      if (!token) {
        throw new Error("缺少设备授权凭证，请重新配对");
      }
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), TEA_API_TIMEOUT_MS);
      const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
      let res: Response;
      try {
        res = await fetch(`${server}${path}`, {
          method,
          signal: abort.signal,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
      } catch {
        throw new Error("无法连接伙伴中继服务，请检查网络");
      } finally {
        clearTimeout(timer);
      }

      const body = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string };
      } & T;

      if (!res.ok) {
        const message =
          body.error?.message ??
          (res.status === 404
            ? "当前中继版本暂未启用伙伴接口，请先升级中继服务"
            : `伙伴请求失败（${res.status}）`);
        const err = new Error(message) as Error & { status?: number; code?: string };
        err.status = res.status;
        err.code = body.error?.code;
        throw err;
      }
      return body;
    },
  };
}

function applyEngineSnapshot(gen: number, snap: TeaEngineSnapshot): void {
  if (gen !== engineGeneration) return;
  if (useAssistant.getState().teaHouseEnabled !== true) return;
  useTeaHouse.setState({
    ready: snap.ready,
    initializing: snap.initializing,
    vaultLocked: snap.vaultLocked,
    vaultMeta: snap.vaultMeta,
    pendingDeviceGrant: snap.pendingDeviceGrant ?? null,
    error: snap.error,
    identity: snap.identity,
    peers: snap.peers,
    rooms: snap.rooms,
    messagesByRoom: snap.messagesByRoom,
    unreadByRoom: snap.unreadByRoom,
    totalUnread: sumTeaUnreadCount(snap.unreadByRoom), activeRoomId: snap.activeRoomId,
  });
  if (snap.ready && !snap.vaultLocked && snap.identity && useTeaHouse.getState().queuedInviteLink) {
    queueMicrotask(() => { void useTeaHouse.getState().consumeQueuedInviteLink().catch(() => {}); });
  }
}

function teardownEngine(
  preserveQueuedInvite = false,
  opts?: { preserveIncomingInvites?: boolean },
): void {
  engineGeneration += 1; initInFlight = null; acceptInviteInFlight = null;
  if (activeDemoUnsub) {
    try {
      activeDemoUnsub();
    } catch {
      // Ignore listener teardown errors.
    }
    activeDemoUnsub = null;
  }
  activeDemoHandle = null;
  activeEngine?.dispose();
  activeEngine = null;
  activeScopeKey = null;
  const cur = useTeaHouse.getState();
  const queued = preserveQueuedInvite ? cur.queuedInviteLink : null;
  const preserveIncoming = opts?.preserveIncomingInvites === true;
  useTeaHouse.setState({
    ...emptyStoreData(),
    queuedInviteLink: queued,
    assistantSettingsHydrated: preserveIncoming ? isMobileAssistantSettingsHydrated() : false,
    pendingIncomingInviteUrl: preserveIncoming ? cur.pendingIncomingInviteUrl : null,
    inviteEnablePromptUrl: preserveIncoming ? cur.inviteEnablePromptUrl : null,
    pendingOpenTeaHouseTab: preserveIncoming ? cur.pendingOpenTeaHouseTab : false,
  });
}

function isTeaIncomingFrame(frame: ServerFrame): frame is ServerFrame & TeaIncomingServerFrame {
  return frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event";
}

export const useTeaHouse = create<TeaHouseStoreState>()((set, get) => ({
  ...emptyStoreData(),

  async ensureInitialized(): Promise<boolean> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      return false;
    }
    const { server, deviceId } = useSettings.getState();
    if (!server) return false;
    const isDemo = isMockServer(server);
    const effectiveDeviceId = deviceId || (isDemo ? "demo-mobile" : "mobile-viewer");
    const scopeKey = `${server}::${effectiveDeviceId}`;

    if (activeEngine && activeScopeKey === scopeKey && get().ready) {
      return true;
    }
    if (initInFlight && activeScopeKey === scopeKey) {
      return initInFlight;
    }

    if (activeScopeKey !== scopeKey) {
      teardownEngine(true, { preserveIncomingInvites: true });
    }

    const gen = ++engineGeneration;
    activeScopeKey = scopeKey;
    set({ initializing: true, error: null, isDemo });

    const run = (async (): Promise<boolean> => {
      try {
        if (useAssistant.getState().teaHouseEnabled !== true || gen !== engineGeneration) {
          return false;
        }
        installMobileCryptoPolyfill();
        const pairSecret = await getOrCreateLocalVaultSyncKey(server, isDemo);
        if (useAssistant.getState().teaHouseEnabled !== true || gen !== engineGeneration) {
          return false;
        }
        set({ vaultSyncKey: pairSecret, hasCustomPairSecret: !isDemo });

        let transport: TeaTransport;
        let demoHandle: DemoTeaTransportHandle | null = null;
        if (isDemo) {
          demoHandle = createDemoTeaTransport(effectiveDeviceId);
          transport = demoHandle.transport;
        } else {
          transport = createRelayTeaTransport(server, effectiveDeviceId);
        }

        const universalInviteBaseUrl = !isDemo && /^https?:\/\//i.test(server) ? server : undefined;
        const engine = new TeaHouseEngine({
          transport,
          deviceId: effectiveDeviceId,
          pairSecret,
          autoHealEmptyShell: !isDemo,
          ...(universalInviteBaseUrl ? { universalInviteBaseUrl } : {}),
          storage: isDemo ? undefined : createServerScopedKeyStorage(server),
          onVaultSyncKeyReceived: async (grantedSecret) => {
            if (isDemo) ephemeralDemoVaultSecret = grantedSecret;
            else await writeSecretWithFallback(vaultSyncKeyStorageKey(server), grantedSecret);
            if (gen === engineGeneration) set({ vaultSyncKey: grantedSecret, hasCustomPairSecret: !isDemo });
          },
          onChange: (snap) => applyEngineSnapshot(gen, snap),
          onIncomingMessage: (msg, room) => {
            if (gen !== engineGeneration || useAssistant.getState().teaHouseEnabled !== true) return;
            if (get().activeRoomId === msg.roomId) return;
            const roomTitle = room?.title || msg.senderDisplayName || "伙伴好友";
            set({
              latestIncomingAlert: {
                id: msg.msgId, roomId: msg.roomId, roomTitle, senderName: msg.senderDisplayName || roomTitle,
                preview: msg.verified ? msg.text.replace(/\s+/g, " ").trim() || "新消息" : "收到一条新消息",
                createdAt: msg.createdAt,
              },
            });
          },
        });

        activeEngine = engine;
        activeDemoHandle = demoHandle;
        if (demoHandle) {
          activeDemoUnsub = demoHandle.onFrame((frame) => {
            if (gen !== engineGeneration || useAssistant.getState().teaHouseEnabled !== true) return;
            void engine.handleServerFrame(frame).catch(() => {});
          });
        }

        await engine.init();
        if (gen !== engineGeneration || useAssistant.getState().teaHouseEnabled !== true) {
          return false;
        }
        applyEngineSnapshot(gen, engine.getSnapshot());
        if (!isDemo) {
          void engine
            .getFederationLocalInfo(false)
            .then((fedInfo) => {
              if (gen === engineGeneration && fedInfo) {
                set({ federationLocalInfo: fedInfo });
              }
            })
            .catch(() => {});
        }
        return true;
      } catch (err) {
        if (gen === engineGeneration) {
          const msg = err instanceof Error ? err.message : String(err);
          set({ initializing: false, ready: false, error: msg });
        }
        return false;
      } finally {
        if (gen === engineGeneration) {
          initInFlight = null;
        }
      }
    })();

    initInFlight = run;
    return run;
  },

  async syncAll(): Promise<void> {
    if (useAssistant.getState().teaHouseEnabled !== true) return;
    if (activeEngine && get().vaultLocked) {
      await activeEngine.pollPendingDeviceGrant().catch(() => {});
      return;
    }
    if (!activeEngine || !get().ready) {
      await get().ensureInitialized();
      return;
    }
    try {
      await activeEngine.syncAll();
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  async updateMobileTeaProfile(patch: TeaProfilePatch): Promise<TeaPublicIdentity> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      throw new Error("伙伴功能未开启");
    }
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    const updated = await activeEngine.updateProfile(patch);
    applyEngineSnapshot(engineGeneration, activeEngine.getSnapshot());
    return updated;
  },

  setActiveRoom(roomId: string | null): void {
    if (useAssistant.getState().teaHouseEnabled !== true) return;
    if (activeEngine) {
      activeEngine.setActiveRoom(roomId);
    } else {
      set({ activeRoomId: roomId });
    }
  },

  async sendMessage(roomId: string, text: string): Promise<TeaDecryptedMessage> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      throw new Error("伙伴功能未开启");
    }
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    return activeEngine.sendMessage(roomId, text);
  },

  async createGroup(title: string, memberIdentityIds: string[]): Promise<TeaRoomSummary> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      throw new Error("伙伴功能未开启");
    }
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    const room = await activeEngine.createGroup(title, memberIdentityIds);
    activeEngine.setActiveRoom(room.id);
    return room;
  },

  async leaveRoom(roomId: string): Promise<void> {
    if (useAssistant.getState().teaHouseEnabled !== true) return;
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    await activeEngine.leaveRoom(roomId);
  },

  async setPeerPinned(peerIdentityId: string, pinned: boolean): Promise<void> {
    if (useAssistant.getState().teaHouseEnabled !== true) return;
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    await activeEngine.setPeerPinned(peerIdentityId, pinned);
  },

  async removePeer(peerIdentityId: string): Promise<void> {
    if (useAssistant.getState().teaHouseEnabled !== true) return;
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    await activeEngine.removePeer(peerIdentityId);
  },

  async createInvite(
    kind: TeaInviteKind,
    roomId?: string,
    ttlMs: number = TEA_INVITE_TTL_MS,
  ): Promise<TeaActiveInvite> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      throw new Error("伙伴功能未开启");
    }
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    set({ inviteError: null });
    const fedInfo = await activeEngine.getFederationLocalInfo(true).catch(() => get().federationLocalInfo);
    if (fedInfo) {
      set({ federationLocalInfo: fedInfo });
    }
    try {
      const created = await activeEngine.createInvite(kind, roomId, ttlMs);
      set({ activeInvite: created, inviteError: null, ...(fedInfo ? { federationLocalInfo: fedInfo } : {}) });
      return created;
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : "生成临时邀请链接失败";
      set({ activeInvite: null, inviteError: message, ...(fedInfo ? { federationLocalInfo: fedInfo } : {}) });
      throw err;
    }
  },

  async saveFederationHubUrl(hubUrl: string): Promise<TeaFederationConfigResponse> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      throw new Error("伙伴功能未开启");
    }
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine) {
      throw new Error(get().error || "伙伴尚未就绪");
    }
    const updated = await activeEngine.setFederationHubUrl(hubUrl.trim());
    const hadInviteError = Boolean(get().inviteError);
    set({
      inviteError: null,
      federationLocalInfo: {
        federationSignPublicKey: updated.federationSignPublicKey,
        publicBaseUrl: updated.publicBaseUrl,
        isLocalOrPrivate: updated.isLocalOrPrivate,
        federationHubUrl: updated.federationHubUrl,
      },
    });
    const scope = get().inviteSheetScope;
    const prev = get().activeInvite;
    if (scope || prev || hadInviteError) {
      const targetKind = scope?.kind ?? prev?.invite.kind ?? "dm";
      const targetRoomId = scope?.roomId ?? prev?.invite.roomId;
      await get().revokeActiveInvite();
      await get().createInvite(targetKind, targetRoomId);
    }
    return updated;
  },

  async revokeActiveInvite(): Promise<void> {
    const cur = get().activeInvite;
    set({ activeInvite: null });
    if (!cur || !activeEngine || useAssistant.getState().teaHouseEnabled !== true) return;
    try {
      await activeEngine.revokeInvite(cur.invite.token);
    } catch {
      // Best-effort revoke.
    }
  },

  async previewInvite(linkOrToken: string): Promise<TeaPendingInvitePreview> {
    if (useAssistant.getState().teaHouseEnabled !== true) throw new Error("伙伴功能未开启");
    const normalized = normalizeMobileTeaInviteUrl(linkOrToken);
    const ok = await get().ensureInitialized();
    if (get().vaultLocked) {
      if (parseTeaInviteLink(normalized)) set({ queuedInviteLink: normalized });
      throw new Error("正在等待已登录设备自动同步加密钥匙，同步完成后将自动打开邀请确认");
    }
    if (!ok || !activeEngine) throw new Error(get().error || "伙伴尚未就绪");
    const result = await activeEngine.previewInvite(normalized);
    const pending: TeaPendingInvitePreview = {
      rawLink: normalized, preview: result.preview, pairwiseFingerprint: result.pairwiseFingerprint,
      ...(result.handshakeKey ? { handshakeKey: result.handshakeKey } : {}),
    };
    set({ pendingInvitePreview: pending });
    return pending;
  },

  async acceptPendingInvite(): Promise<{ room: TeaRoomSummary; peer: TeaPublicIdentity }> {
    if (useAssistant.getState().teaHouseEnabled !== true) throw new Error("伙伴功能未开启");
    const pending = get().pendingInvitePreview;
    if (!pending) throw new Error("没有待确认的邀请");
    if (acceptInviteInFlight && acceptInviteInFlight.rawLink === pending.rawLink) return acceptInviteInFlight.promise;
    const run = (async () => {
      const ok = await get().ensureInitialized();
      if (!ok || !activeEngine) throw new Error(get().error || "伙伴尚未就绪");
      const accepted = await activeEngine.acceptInvite(pending.rawLink);
      set({ pendingInvitePreview: null });
      activeEngine.setActiveRoom(accepted.room.id);
      return accepted;
    })();
    const flight = { rawLink: pending.rawLink, promise: run };
    acceptInviteInFlight = flight;
    try { return await run; } finally { if (acceptInviteInFlight === flight) acceptInviteInFlight = null; }
  },

  dismissPendingInvite(): void {
    set({ pendingInvitePreview: null });
  },

  setAccountEditorExpanded(expanded: boolean): void {
    set({ accountEditorExpanded: expanded });
  },

  toggleAccountEditor(): void {
    set((state) => ({ accountEditorExpanded: !state.accountEditorExpanded }));
  },

  setInviteSheetScope(scope: TeaInviteSheetScope | null): void {
    set({ inviteSheetScope: scope, ...(scope === null ? { inviteError: null } : {}) });
  },

  dismissIncomingAlert(): void {
    set({ latestIncomingAlert: null });
  },

  queueInviteLink(linkOrToken: string): void {
    if (useAssistant.getState().teaHouseEnabled !== true) return;
    const normalized = normalizeMobileTeaInviteUrl(linkOrToken);
    if (!parseTeaInviteLink(normalized)) return;
    set({ queuedInviteLink: normalized });
  },

  async consumeQueuedInviteLink(): Promise<TeaPendingInvitePreview | null> {
    if (useAssistant.getState().teaHouseEnabled !== true || !get().ready || get().vaultLocked) return null;
    const link = get().queuedInviteLink;
    if (!link) return null;
    set({ queuedInviteLink: null });
    return get().previewInvite(link);
  },

  receiveIncomingInviteUrl(rawUrl: string): "buffered" | "prompt_enable" | "queued" | "ignored" {
    const normalized = normalizeMobileTeaInviteUrl(rawUrl);
    if (!normalized || !parseTeaInviteLink(normalized)) return "ignored";
    recordLastObservedIncomingUrl(rawUrl);

    const cur = get();
    if (cur.pendingInvitePreview?.rawLink === normalized || cur.queuedInviteLink === normalized) {
      return "queued";
    }
    if (cur.inviteEnablePromptUrl === normalized) {
      return "prompt_enable";
    }
    if (cur.pendingIncomingInviteUrl === normalized && !isMobileAssistantSettingsHydrated()) {
      return "buffered";
    }

    const asst = useAssistant.getState();
    const hydrated = isMobileAssistantSettingsHydrated();
    if (!hydrated) {
      set({
        pendingIncomingInviteUrl: normalized,
        assistantSettingsHydrated: false,
      });
      return "buffered";
    }

    if (asst.teaHouseEnabled === true) {
      set({
        pendingIncomingInviteUrl: null,
        inviteEnablePromptUrl: null,
        assistantSettingsHydrated: true,
        queuedInviteLink: normalized,
        pendingOpenTeaHouseTab: true,
      });
      void get().ensureInitialized();
      return "queued";
    }

    set({
      pendingIncomingInviteUrl: null,
      inviteEnablePromptUrl: normalized,
      assistantSettingsHydrated: true,
    });
    return "prompt_enable";
  },

  dismissInviteEnablePrompt(): void {
    set({
      inviteEnablePromptUrl: null,
      pendingIncomingInviteUrl: null,
    });
  },

  async enableTeaHouseAndPreviewInvite(rawUrl?: string): Promise<TeaPendingInvitePreview | null> {
    const rawTarget = rawUrl ?? get().inviteEnablePromptUrl ?? get().pendingIncomingInviteUrl ?? "";
    const target = normalizeMobileTeaInviteUrl(rawTarget);
    if (!target || !parseTeaInviteLink(target)) {
      set({ inviteEnablePromptUrl: null, pendingIncomingInviteUrl: null });
      return null;
    }
    enablingInviteUrlInFlight = target;
    let enabledOk = false;
    try {
      await setTeaHouseEnabled(true);
      enabledOk = true;
      set({
        inviteEnablePromptUrl: null,
        pendingIncomingInviteUrl: null,
        assistantSettingsHydrated: true,
      });
      const ok = await get().ensureInitialized();
      if (get().vaultLocked) {
        set({ queuedInviteLink: target, pendingOpenTeaHouseTab: true });
        return null;
      }
      if (!ok || !activeEngine) throw new Error(get().error || "伙伴初始化失败，请稍后重试");
      const preview = await get().previewInvite(target);
      set({ pendingOpenTeaHouseTab: true });
      return preview;
    } catch (err) {
      if (enabledOk) {
        set({ inviteEnablePromptUrl: null, pendingIncomingInviteUrl: null });
      }
      throw err;
    } finally {
      if (enablingInviteUrlInFlight === target) {
        enablingInviteUrlInFlight = null;
      }
    }
  },

  consumePendingOpenTeaHouseTab(): boolean {
    if (!get().pendingOpenTeaHouseTab) return false;
    set({ pendingOpenTeaHouseTab: false });
    return true;
  },

  async previewDemoIncomingInvite(): Promise<TeaPendingInvitePreview> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      throw new Error("伙伴功能未开启");
    }
    const ok = await get().ensureInitialized();
    if (!ok || !activeEngine || !activeDemoHandle) {
      throw new Error("演示邀请仅在演示模式下可用");
    }
    const incoming = await activeDemoHandle.createIncomingDemoInvite();
    return get().previewInvite(incoming.url);
  },

  computePeerFingerprint(peer: { signPublicKey: string; dhPublicKey: string }): string {
    if (!activeEngine || useAssistant.getState().teaHouseEnabled !== true) return "";
    return activeEngine.computePeerFingerprint(peer);
  },

  async setCustomPairSecret(secret: string): Promise<boolean> {
    const server = useSettings.getState().server;
    const clean = secret.trim();
    if (!server || clean.length < TEA_MIN_VAULT_SECRET_LEN) {
      throw new Error(`同步密钥或口令至少需要 ${TEA_MIN_VAULT_SECRET_LEN} 个字符`);
    }
    if (/^herdr-tea-vault-default::/i.test(clean)) {
      throw new Error("禁止使用服务器地址派生的公开默认口令");
    }
    const isDemo = isMockServer(server);
    if (isDemo) {
      ephemeralDemoVaultSecret = clean;
    } else {
      await writeSecretWithFallback(vaultSyncKeyStorageKey(server), clean);
    }
    set({ vaultSyncKey: clean, hasCustomPairSecret: true });
    if (useAssistant.getState().teaHouseEnabled !== true) return false;
    if (activeEngine) {
      await activeEngine.rekeyVault(clean);
      applyEngineSnapshot(engineGeneration, activeEngine.getSnapshot());
      return true;
    }
    teardownEngine(true);
    set({ vaultSyncKey: clean, hasCustomPairSecret: true });
    return get().ensureInitialized();
  },

  async regenerateVaultSyncKey(): Promise<string> {
    installMobileCryptoPolyfill();
    const fresh = generateTeaVaultSyncKey();
    await get().setCustomPairSecret(fresh);
    return fresh;
  },

  async clearCustomPairSecret(): Promise<boolean> {
    const server = useSettings.getState().server;
    if (!server) return false;
    installMobileCryptoPolyfill();
    const fresh = generateTeaVaultSyncKey();
    await get().setCustomPairSecret(fresh);
    return get().ready;
  },

  async resetAndReinitialize(): Promise<boolean> {
    if (useAssistant.getState().teaHouseEnabled !== true) {
      return false;
    }
    const { server, deviceId } = useSettings.getState();
    if (!server) return false;
    installMobileCryptoPolyfill();
    const isDemo = isMockServer(server);
    const effectiveDeviceId = deviceId || (isDemo ? "demo-mobile" : "mobile-viewer");
    const scopeKey = `${server}::${effectiveDeviceId}`;

    // Generate candidate secret in memory ONLY; persist & swap ONLY after Relay reset returns 200 OK!
    const freshSecret = generateTeaVaultSyncKey();

    let engine = activeEngine;
    let gen = engineGeneration;
    if (!engine || activeScopeKey !== scopeKey) {
      teardownEngine(true);
      gen = ++engineGeneration;
      activeScopeKey = scopeKey;
      const existingSecret = await getOrCreateLocalVaultSyncKey(server, isDemo);
      let transport: TeaTransport;
      let demoHandle: DemoTeaTransportHandle | null = null;
      if (isDemo) {
        demoHandle = createDemoTeaTransport(effectiveDeviceId);
        transport = demoHandle.transport;
      } else {
        transport = createRelayTeaTransport(server, effectiveDeviceId);
      }
      const universalInviteBaseUrl = !isDemo && /^https?:\/\//i.test(server) ? server : undefined;
      engine = new TeaHouseEngine({
        transport, deviceId: effectiveDeviceId, pairSecret: existingSecret, autoHealEmptyShell: !isDemo,
        ...(universalInviteBaseUrl ? { universalInviteBaseUrl } : {}),
        storage: isDemo ? undefined : createServerScopedKeyStorage(server),
        onVaultSyncKeyReceived: async (grantedSecret) => {
          if (isDemo) ephemeralDemoVaultSecret = grantedSecret;
          else await writeSecretWithFallback(vaultSyncKeyStorageKey(server), grantedSecret);
          if (gen === engineGeneration) set({ vaultSyncKey: grantedSecret, hasCustomPairSecret: !isDemo });
        },
        onChange: (snap) => applyEngineSnapshot(gen, snap),
        onIncomingMessage: (msg, room) => {
          if (gen !== engineGeneration || useAssistant.getState().teaHouseEnabled !== true) return;
          if (get().activeRoomId === msg.roomId) return;
          const roomTitle = room?.title || msg.senderDisplayName || "伙伴好友";
          set({
            latestIncomingAlert: {
              id: msg.msgId, roomId: msg.roomId, roomTitle, senderName: msg.senderDisplayName || roomTitle,
              preview: msg.verified ? msg.text.replace(/\s+/g, " ").trim() || "新消息" : "收到一条新消息",
              createdAt: msg.createdAt,
            },
          });
        },
      });
      activeEngine = engine;
      activeDemoHandle = demoHandle;
      if (demoHandle) {
        activeDemoUnsub = demoHandle.onFrame((frame) => {
          if (gen !== engineGeneration || useAssistant.getState().teaHouseEnabled !== true) return;
          void engine!.handleServerFrame(frame).catch(() => {});
        });
      }
      set({ vaultSyncKey: existingSecret, hasCustomPairSecret: !isDemo });
    }

    set({
      initializing: true,
      error: null,
      isDemo,
    });

    try {
      await engine.resetAndReinitialize({
        newPairSecret: freshSecret,
        onResetConfirmed: async () => {
          if (isDemo) {
            ephemeralDemoVaultSecret = freshSecret;
          } else {
            await writeSecretWithFallback(vaultSyncKeyStorageKey(server), freshSecret);
          }
          if (gen === engineGeneration) {
            set({
              vaultSyncKey: freshSecret,
              hasCustomPairSecret: !isDemo,
              activeInvite: null,
              pendingInvitePreview: null,
            });
          }
        },
      });
      if (gen !== engineGeneration || useAssistant.getState().teaHouseEnabled !== true) {
        return false;
      }
      applyEngineSnapshot(gen, engine.getSnapshot());
      return true;
    } catch (err) {
      if (gen === engineGeneration) {
        set({
          initializing: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    }
  },

  reset(): void {
    lastObservedIncomingUrl = null;
    enablingInviteUrlInFlight = null;
    teardownEngine(false);
  },
}));

/** Updates the user's own Tea House profile (display name, personal status line, built-in avatar). */
export async function updateMobileTeaProfile(patch: TeaProfilePatch): Promise<TeaPublicIdentity> {
  return useTeaHouse.getState().updateMobileTeaProfile(patch);
}

// ---------------------------------------------------------------------------
// Zero-Footprint Reactive Wiring (strictly dormant while teaHouseEnabled !== true)
// ---------------------------------------------------------------------------

registerTeaFrameListener((frame) => {
  if (useAssistant.getState().teaHouseEnabled !== true) return;
  if (!isTeaIncomingFrame(frame)) return;
  const isIdentityReset = frame.type === "tea_event" && frame.event?.kind === "identity_reset";
  const isVaultUpdated = frame.type === "tea_event" && frame.event?.kind === "vault_updated";
  const isGrantEvent =
    frame.type === "tea_event" &&
    (frame.event?.kind === "device_key_grant_requested" || frame.event?.kind === "device_key_grant_fulfilled");

  if (activeEngine && (useTeaHouse.getState().ready || isIdentityReset || isVaultUpdated || isGrantEvent)) {
    void activeEngine.handleServerFrame(frame).catch(() => {});
    return;
  }

  // Cold mobile client (no active engine yet) receiving `identity_reset`: lock locally without
  // hitting Relay so the resetting device can finish creating & uploading its new vault cleanly.
  if (isIdentityReset) {
    const { server, deviceId } = useSettings.getState();
    const isDemo = server ? isMockServer(server) : false;
    const effectiveDeviceId = deviceId || (isDemo ? "demo-mobile" : "mobile-viewer");
    if (frame.event?.kind === "identity_reset" && frame.event.byDeviceId !== effectiveDeviceId) {
      useTeaHouse.setState({
        ready: false, initializing: false, vaultLocked: true, vaultMeta: null, identity: null,
        peers: [], rooms: [], messagesByRoom: {}, unreadByRoom: {}, totalUnread: 0,
        activeRoomId: null, activeInvite: null, pendingInvitePreview: null,
      });
    }
    return;
  }

  void useTeaHouse
    .getState()
    .ensureInitialized()
    .then((ok) => {
      if (ok && activeEngine && useAssistant.getState().teaHouseEnabled === true) {
        return activeEngine.handleServerFrame(frame);
      }
      return false;
    })
    .catch(() => {});
});

registerTeaReconnectListener(() => {
  if (useAssistant.getState().teaHouseEnabled !== true) return;
  if (activeEngine && useTeaHouse.getState().vaultLocked) {
    void activeEngine.pollPendingDeviceGrant().catch(() => {});
    return;
  }
  void useTeaHouse.getState().syncAll().catch(() => {});
});
try {
  AppState?.addEventListener?.("change", (next) => {
    if (next === "active" && useAssistant.getState().teaHouseEnabled === true && activeEngine && useTeaHouse.getState().vaultLocked) {
      void activeEngine.pollPendingDeviceGrant().catch(() => {});
    }
  });
} catch { /* non-RN test env */ }

let lastTeaEnabled = useAssistant.getState().teaHouseEnabled;
let lastTeaHydrated = isMobileAssistantSettingsHydrated();
useAssistant.subscribe((state) => {
  const nextEnabled = state.teaHouseEnabled === true;
  const nextHydrated = state.settingsHydrated === true || nextEnabled;

  if (nextEnabled !== lastTeaEnabled) {
    lastTeaEnabled = nextEnabled;
    if (!nextEnabled) {
      teardownEngine(false, { preserveIncomingInvites: true });
    }
  }

  if (nextHydrated !== lastTeaHydrated) {
    lastTeaHydrated = nextHydrated;
    useTeaHouse.setState({ assistantSettingsHydrated: nextHydrated });
  }

  if (!nextHydrated || enablingInviteUrlInFlight !== null) return;

  const cur = useTeaHouse.getState();
  if (cur.pendingIncomingInviteUrl) {
    const pending = cur.pendingIncomingInviteUrl;
    if (nextEnabled) {
      useTeaHouse.setState({
        pendingIncomingInviteUrl: null,
        inviteEnablePromptUrl: null,
        assistantSettingsHydrated: true,
        queuedInviteLink: pending,
        pendingOpenTeaHouseTab: true,
      });
      void useTeaHouse.getState().ensureInitialized();
    } else {
      useTeaHouse.setState({
        pendingIncomingInviteUrl: null,
        inviteEnablePromptUrl: pending,
        assistantSettingsHydrated: true,
      });
    }
    return;
  }

  if (cur.inviteEnablePromptUrl && nextEnabled) {
    const promptUrl = cur.inviteEnablePromptUrl;
    useTeaHouse.setState({
      inviteEnablePromptUrl: null,
      assistantSettingsHydrated: true,
      queuedInviteLink: promptUrl,
      pendingOpenTeaHouseTab: true,
    });
    void useTeaHouse.getState().ensureInitialized();
  }
});

let lastTeaServer = useSettings.getState().server;
let lastTeaDeviceId = useSettings.getState().deviceId;
useSettings.subscribe((state) => {
  if (state.server !== lastTeaServer || state.deviceId !== lastTeaDeviceId) {
    const hadServer = Boolean(lastTeaServer);
    lastTeaServer = state.server;
    lastTeaDeviceId = state.deviceId;
    if (activeEngine || activeScopeKey || hadServer) {
      teardownEngine(false, { preserveIncomingInvites: !hadServer });
    }
  }
});

let lastLiveLink = useLive.getState().link;
function maybeStartMobileBackgroundTeaGranter(): void {
  if (useAssistant.getState().teaHouseEnabled !== true) return;
  if (useLive.getState().link !== "online") return;
  const srv = useSettings.getState().server;
  if (!srv || isMockServer(srv)) return;
  if (!activeEngine && !initInFlight) void useTeaHouse.getState().ensureInitialized().catch(() => {});
}
useLive.subscribe((state) => {
  const prev = lastLiveLink;
  lastLiveLink = state.link;
  if (prev !== "online" && state.link === "online" && useAssistant.getState().teaHouseEnabled === true) {
    if (activeEngine && useTeaHouse.getState().ready) {
      void useTeaHouse.getState().syncAll().catch(() => {});
    } else if (activeEngine && useTeaHouse.getState().vaultLocked) {
      void activeEngine.pollPendingDeviceGrant().catch(() => {});
    } else {
      maybeStartMobileBackgroundTeaGranter();
    }
  }
});
useAssistant.subscribe(maybeStartMobileBackgroundTeaGranter);
