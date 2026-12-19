/**
 * Desktop & HarmonyOS Multi-Device E2EE Tea House client store.
 *
 * Strictly inert (zero crypto init, zero network calls, zero timers) while
 * `assistantStore.settings.teaHouseEnabled !== true`.
 */
import {
  TEA_DEFAULT_ACCOUNT_ID,
  TEA_INVITE_TTL_MS,
  TeaHouseEngine,
  createDemoTeaTransport,
  generateTeaVaultSyncKey,
  parseTeaInviteLink,
  type DemoTeaTransportHandle,
  type ServerFrame,
  type TeaDecryptedMessage,
  type TeaEngineSnapshot,
  type TeaIncomingServerFrame,
  type TeaInviteCreated,
  type TeaInviteKind,
  type TeaInvitePreview,
  type TeaKeyStorage,
  type TeaPeerView,
  type TeaPublicIdentity,
  type TeaRoomSummary,
  type TeaTransport,
} from "@herdr-pocket/protocol";
import { assistantStore, registerTeaFrameListener } from "./assistant";
import {
  assistantAvatarStore,
  resolveAssistantDisplayName,
  resolveSidebarAssistantAvatarSrc,
} from "./assistantAvatarStore";
import { assetUrl } from "./bridge";
import { isMockServer } from "./mock";
import { getActiveToken, restRequest } from "./relay";
import { createStore, liveStore, settingsStore } from "./store";

export type TeaRosterFilter = "all" | "dm" | "group";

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

export interface TeaHouseStoreState extends TeaEngineSnapshot {
  /** Whether the right-side floating glass panel is expanded inside 对话. */
  floatOpen: boolean;
  /** Currently open inline quick-chat room inside the floating panel (null = roster view). */
  floatThreadRoomId: string | null;
  /** Active filter pill (`全部 / 茶友 / 茶桌群聊`). */
  filter: TeaRosterFilter;
  /** Active modals owned by Tea House. */
  inviteModalOpen: boolean;
  inviteModalKind: TeaInviteKind;
  inviteModalRoomId: string | null;
  activeInvite: TeaActiveInviteState | null;
  confirmInvite: TeaPendingConfirmInvite | null;
  createGroupOpen: boolean;
  e2eeModalOpen: boolean;
  isDemoMode: boolean;
  /** Client-only high-entropy sync key (or user sync passphrase); NEVER transmitted to Relay. */
  vaultSyncKey: string | null;
}

const INITIAL_TEA_STATE: TeaHouseStoreState = {
  ready: false,
  initializing: false,
  vaultLocked: false,
  error: null,
  identity: null,
  peers: [],
  rooms: [],
  messagesByRoom: {},
  unreadByRoom: {},
  activeRoomId: null,
  floatOpen: true,
  floatThreadRoomId: null,
  filter: "all",
  inviteModalOpen: false,
  inviteModalKind: "dm",
  inviteModalRoomId: null,
  activeInvite: null,
  confirmInvite: null,
  createGroupOpen: false,
  e2eeModalOpen: false,
  isDemoMode: false,
  vaultSyncKey: null,
};

export const teaHouseStore = createStore<TeaHouseStoreState>({ ...INITIAL_TEA_STATE });

const VAULT_SYNC_KEY_STORAGE_PREFIX = "herdr.tea.vaultSyncKey.v1.";
let ephemeralDemoVaultSecret: string | null = null;

function vaultSyncKeyStorageKey(serverUrl: string): string {
  const normalized = serverUrl.trim().replace(/\/+$/, "").toLowerCase() || "default";
  return `${VAULT_SYNC_KEY_STORAGE_PREFIX}${normalized}`;
}

/**
 * Returns a client-only high-entropy 256-bit vault sync key (stored strictly locally,
 * NEVER derived from `serverUrl` and NEVER sent to the Relay).
 * Only local `demo://` / `mock://` mode uses an ephemeral in-memory random secret.
 */
export function getOrCreateLocalTeaVaultSyncKey(serverUrl: string, demoMode: boolean): string {
  if (demoMode) {
    if (!ephemeralDemoVaultSecret) {
      ephemeralDemoVaultSecret = generateTeaVaultSyncKey();
    }
    return ephemeralDemoVaultSecret;
  }
  const keyName = vaultSyncKeyStorageKey(serverUrl);
  try {
    if (typeof localStorage !== "undefined") {
      const existing = localStorage.getItem(keyName)?.trim();
      if (existing && existing.length >= 8 && !/^herdr-tea-vault-default::/i.test(existing)) {
        return existing;
      }
      const generated = generateTeaVaultSyncKey();
      localStorage.setItem(keyName, generated);
      return generated;
    }
  } catch {
    // Fall back to in-memory random key if storage is unavailable.
  }
  return generateTeaVaultSyncKey();
}

export function maskTeaVaultSyncKey(secret: string | null | undefined): string {
  const s = secret?.trim() ?? "";
  if (!s) return "未生成";
  if (s.length <= 10) return "••••••••";
  return `${s.slice(0, 6)} · •••••• · ${s.slice(-6)}`;
}

const webKeyStorage: TeaKeyStorage = {
  getItem(key) {
    try {
      return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  },
  setItem(key, value) {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
    } catch {
      // ignore quota errors
    }
  },
  removeItem(key) {
    try {
      if (typeof localStorage !== "undefined") localStorage.removeItem(key);
    } catch {
      // ignore
    }
  },
};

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
let unsubWsFrames: (() => void) | null = null;
let unsubDemoFrames: (() => void) | null = null;
let unsubLiveLink: (() => void) | null = null;
let unsubAvatar: (() => void) | null = null;
let lastLiveStatus: string = liveStore.get().link;

function applyEngineSnapshot(snap: TeaEngineSnapshot): void {
  teaHouseStore.set((prev) => {
    const firstRoomId = snap.rooms[0]?.id ?? null;
    const validActive = snap.activeRoomId && snap.rooms.some((r) => r.id === snap.activeRoomId)
      ? snap.activeRoomId
      : prev.activeRoomId && snap.rooms.some((r) => r.id === prev.activeRoomId)
        ? prev.activeRoomId
        : firstRoomId;
    const validFloatThread =
      prev.floatThreadRoomId && snap.rooms.some((r) => r.id === prev.floatThreadRoomId)
        ? prev.floatThreadRoomId
        : null;
    return {
      ...prev,
      ...snap,
      activeRoomId: validActive,
      floatThreadRoomId: validFloatThread,
    };
  });
}

function capturePendingLocationInvite(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get("teaInvite");
    if (!token) return null;
    const full = url.href;
    url.searchParams.delete("teaInvite");
    if (url.hash.startsWith("#k=")) url.hash = "";
    window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    return full;
  } catch {
    return null;
  }
}

export function stopTeaHouse(): void {
  unsubWsFrames?.();
  unsubWsFrames = null;
  unsubDemoFrames?.();
  unsubDemoFrames = null;
  unsubLiveLink?.();
  unsubLiveLink = null;
  unsubAvatar?.();
  unsubAvatar = null;
  activeEngine = null;
  activeServerKey = null;
  activeDemoHandle = null;
  teaHouseStore.set({ ...INITIAL_TEA_STATE });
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
  const key = `${server}::${deviceId}`;

  if (activeEngine && activeServerKey === key) {
    if (!activeEngine.getSnapshot().ready && !activeEngine.getSnapshot().initializing) {
      await activeEngine.init();
    }
    return activeEngine;
  }

  stopTeaHouse();
  activeServerKey = key;

  const avatarState = assistantAvatarStore.get();
  const displayName = resolveAssistantDisplayName(avatarState.customName, "小羊");
  const avatarId = avatarState.avatarId || "xiaoyang-color";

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

  const pairSecret = getOrCreateLocalTeaVaultSyncKey(server, demoMode);

  const engine = new TeaHouseEngine({
    transport,
    deviceId,
    accountId: TEA_DEFAULT_ACCOUNT_ID,
    pairSecret,
    displayName,
    avatarId,
    webOrigin,
    storage: demoMode ? undefined : webKeyStorage,
    onChange: applyEngineSnapshot,
  });
  activeEngine = engine;
  teaHouseStore.set((prev) => ({
    ...prev,
    isDemoMode: demoMode,
    vaultSyncKey: pairSecret,
  }));

  if (demoMode && activeDemoHandle) {
    unsubDemoFrames = activeDemoHandle.onFrame((f) => {
      if (assistantStore.get().settings.teaHouseEnabled !== true) return;
      void engine.handleServerFrame(f).catch(() => {});
    });
  } else {
    unsubWsFrames = registerTeaFrameListener((frame: ServerFrame) => {
      if (
        frame.type === "tea_message" ||
        frame.type === "tea_room_update" ||
        frame.type === "tea_event"
      ) {
        void engine.handleServerFrame(frame as TeaIncomingServerFrame).catch(() => {});
      }
    });
    lastLiveStatus = liveStore.get().link;
    unsubLiveLink = liveStore.subscribe(() => {
      const nextLink = liveStore.get().link;
      if (nextLink === "online" && lastLiveStatus !== "online" && assistantStore.get().settings.teaHouseEnabled === true) {
        void engine.syncAll().catch(() => {});
      }
      lastLiveStatus = nextLink;
    });
  }

  unsubAvatar = assistantAvatarStore.subscribe(() => {
    const a = assistantAvatarStore.get();
    const nextName = resolveAssistantDisplayName(a.customName, "小羊");
    void engine.syncProfile(nextName, a.avatarId || "xiaoyang-color").catch(() => {});
  });

  await engine.init();

  // Check if the page was opened via a ?teaInvite=...#k=... link
  const pendingUrl = capturePendingLocationInvite();
  if (pendingUrl) {
    void previewTeaInviteLink(pendingUrl).catch(() => {});
  }

  return engine;
}

export function resolveTeaAvatarSrc(avatarId?: string | null): string {
  return resolveSidebarAssistantAvatarSrc(avatarId || "xiaoyang-color", assetUrl);
}

export function getTotalTeaUnread(state: Pick<TeaHouseStoreState, "unreadByRoom">): number {
  let total = 0;
  for (const n of Object.values(state.unreadByRoom)) {
    if (n > 0) total += n;
  }
  return total;
}

export function setTeaFloatOpen(open: boolean): void {
  teaHouseStore.set((prev) => ({
    ...prev,
    floatOpen: open,
    ...(open ? {} : { floatThreadRoomId: null }),
  }));
}

export function setTeaRosterFilter(filter: TeaRosterFilter): void {
  teaHouseStore.set((prev) => ({ ...prev, filter }));
}

export function openTeaFloatThread(roomId: string | null): void {
  activeEngine?.setActiveRoom(roomId);
  teaHouseStore.set((prev) => ({
    ...prev,
    floatOpen: true,
    floatThreadRoomId: roomId,
    ...(roomId ? { activeRoomId: roomId } : {}),
  }));
}

export function selectTeaFullRoom(roomId: string): void {
  activeEngine?.setActiveRoom(roomId);
  teaHouseStore.set((prev) => ({ ...prev, activeRoomId: roomId }));
}

export async function sendTeaMessage(roomId: string, text: string): Promise<TeaDecryptedMessage> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启茶会");
  return eng.sendMessage(roomId, text);
}

export async function createTeaGroup(title: string, memberIds: string[]): Promise<TeaRoomSummary> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启茶会");
  const room = await eng.createGroup(title, memberIds);
  eng.setActiveRoom(room.id);
  teaHouseStore.set((prev) => ({
    ...prev,
    activeRoomId: room.id,
    createGroupOpen: false,
  }));
  return room;
}

export async function leaveTeaRoom(roomId: string): Promise<void> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启茶会");
  await eng.leaveRoom(roomId);
}

export async function openTeaInviteModal(kind: TeaInviteKind = "dm", roomId?: string): Promise<void> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启茶会");
  teaHouseStore.set((prev) => ({
    ...prev,
    inviteModalOpen: true,
    inviteModalKind: kind,
    inviteModalRoomId: roomId ?? null,
    activeInvite: null,
  }));
  const created = await eng.createInvite(kind, roomId, TEA_INVITE_TTL_MS);
  teaHouseStore.set((prev) => ({
    ...prev,
    activeInvite: created,
  }));
}

export async function rotateTeaInvite(): Promise<TeaActiveInviteState> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启茶会");
  const st = teaHouseStore.get();
  if (st.activeInvite) {
    await eng.revokeInvite(st.activeInvite.invite.token).catch(() => {});
  }
  const created = await eng.createInvite(
    st.inviteModalKind,
    st.inviteModalRoomId ?? undefined,
    TEA_INVITE_TTL_MS,
  );
  teaHouseStore.set((prev) => ({ ...prev, activeInvite: created }));
  return created;
}

export function closeTeaInviteModal(): void {
  teaHouseStore.set((prev) => ({ ...prev, inviteModalOpen: false }));
}

export async function previewTeaInviteLink(rawLink: string): Promise<TeaPendingConfirmInvite> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启茶会");
  const parsed = parseTeaInviteLink(rawLink);
  if (!parsed) throw new Error("邀请链接格式无效，请粘贴完整的临时邀请链接");
  const result = await eng.previewInvite(rawLink);
  const pending: TeaPendingConfirmInvite = {
    rawLink,
    preview: result.preview,
    pairwiseFingerprint: result.pairwiseFingerprint,
    handshakeKey: result.handshakeKey,
  };
  teaHouseStore.set((prev) => ({
    ...prev,
    inviteModalOpen: false,
    confirmInvite: pending,
  }));
  return pending;
}

export async function triggerDemoIncomingTeaInvite(): Promise<TeaPendingConfirmInvite> {
  await ensureTeaHouseStarted();
  if (!activeDemoHandle) throw new Error("当前不在本地演示模式");
  const incoming = await activeDemoHandle.createIncomingDemoInvite();
  return previewTeaInviteLink(incoming.url);
}

export async function acceptPendingTeaInvite(): Promise<{ room: TeaRoomSummary; peer: TeaPublicIdentity }> {
  const eng = await ensureTeaHouseStarted();
  if (!eng) throw new Error("请先在实验性功能中开启茶会");
  const pending = teaHouseStore.get().confirmInvite;
  if (!pending) throw new Error("当前没有待确认的邀请");
  const accepted = await eng.acceptInvite(pending.rawLink);
  eng.setActiveRoom(accepted.room.id);
  teaHouseStore.set((prev) => ({
    ...prev,
    confirmInvite: null,
    activeRoomId: accepted.room.id,
  }));
  return accepted;
}

export function dismissPendingTeaInvite(): void {
  teaHouseStore.set((prev) => ({ ...prev, confirmInvite: null }));
}

export function setTeaCreateGroupOpen(open: boolean): void {
  teaHouseStore.set((prev) => ({ ...prev, createGroupOpen: open }));
}

export function setTeaE2eeModalOpen(open: boolean): void {
  teaHouseStore.set((prev) => ({ ...prev, e2eeModalOpen: open }));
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
  if (demoMode) {
    ephemeralDemoVaultSecret = clean;
  } else {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(vaultSyncKeyStorageKey(server), clean);
      }
    } catch {
      // ignore storage errors
    }
  }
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

export function computeActivePeerSasFingerprint(room: TeaRoomSummary | null, selfId?: string | null): string | null {
  if (!room || !activeEngine || !selfId) return null;
  if (room.kind !== "dm") return null;
  const peer = room.members.find((m) => m.identityId !== selfId);
  if (!peer) return null;
  return activeEngine.computePeerFingerprint(peer);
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
export function selectPinnedTeaPeers(peers: readonly TeaPeerView[], selfIdentityId?: string | null): TeaPeerView[] {
  const filtered = peers.filter((p) => p.peerIdentityId !== selfIdentityId);
  const pinned = filtered.filter((p) => p.pinned);
  const rest = filtered.filter((p) => !p.pinned);
  return [...pinned, ...rest].slice(0, 3);
}
