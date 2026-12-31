/**
 * Runtime-agnostic Multi-Device E2EE Tea House Client Engine.
 *
 * Shared across Node tests, Desktop (Tauri/Web/HarmonyOS), and Mobile (Expo/Hermes).
 * Handles:
 * - Ed25519 + X25519 identity lifecycle & proof-of-possession device binding
 * - AES-256-GCM encrypted self-device vault sync (`tea_device_vault`) across PC + Mobile
 * - 1v1 DM pairwise X25519 E2EE & Group Sender Keys with automatic rotation on membership change
 * - Monotonic `sinceSeq` catch-up & deterministic `msgId` idempotent deduplication (zero magic time windows)
 * - Ephemeral 15-minute single-use invite links with `#k=` fragment isolation
 */
import {
  buildTeaUniversalInviteUrl, computePairwiseSasFingerprint, computeTeaFingerprint,
  computeTeaInviteHandshakeMac, decryptTeaDmMessage, decryptTeaGroupMessage, deriveTeaIdentityId,
  encryptTeaDmMessage, encryptTeaGroupMessage, generateGroupSenderKey, generateTeaFederationNonce,
  generateTeaIdentityKeys, generateTeaInviteHandshakeKey, generateTeaMessageId,
  openTeaDeviceVault, sealTeaDeviceVault, signTeaDeviceBindProof, signTeaFederationAcceptProof,
  signTeaFederationDelegation, signTeaFederationHubInviteProof, unwrapGroupSenderKey,
  verifyTeaInviteHandshakeMac, wrapGroupSenderKey, type TeaIdentityKeys, type TeaSenderKeyWrapEnvelope,
} from "./teaCrypto.ts";
import {
  TEA_DEVICE_GRANT_FAST_WAIT_MS, TEA_DEVICE_GRANT_MIN_TTL_MS, validateTeaIdentityKeys,
  type TeaDeviceKeyGrantEnvelope, type TeaPendingDeviceGrantState,
} from "./teaDeviceGrant.ts";
import {
  awaitTeaDeviceGrantFulfillment, fetchTeaVaultWithAccountRecovery, finalizeDeviceGrantBind,
  fulfillSingleDeviceGrant, openAndConsumeDeviceGrant, pollSingleDeviceGrantStatus,
  processAllPendingDeviceGrants, resealCloudVaultIfDrifted, reuseOrRequestTeaDeviceGrantSession,
  runSilentEmptyShellReset, toPendingGrantSnapshot, type ActivePendingGrantSession,
} from "./teaDeviceGrantFlow.ts";
import {
  TEA_DEFAULT_ACCOUNT_ID, TEA_DEFAULT_CATCHUP_LIMIT, TEA_FALLBACK_DISPLAY_NAME, TEA_INVITE_TTL_MS,
  buildTeaInviteUrl, deterministicTeaDmRoomId, isSameTeaRelayBaseUrl, normalizeTeaAccountId,
  normalizeTeaBio, normalizeTeaProfilePatch, normalizeTeaRelayBaseUrl, normalizeTeaSpecialties,
  normalizeTeaStatusText, normalizeTeaTitle, parseTeaInviteLinkWithRelay, type TeaBootstrapResponse,
  type TeaCatchupResponse, type TeaDecryptedMessage, type TeaDeviceVaultRecord,
  type TeaEncryptedMessageEnvelope, type TeaFederationConfigResponse, type TeaFederationLocalInfo,
  type TeaIdentityResetResponse, type TeaInviteCreated, type TeaInviteKind, type TeaInvitePreview,
  type TeaPeerView, type TeaProfilePatch, type TeaPublicIdentity, type TeaRelayEvent,
  type TeaRoomMemberView, type TeaRoomSummary, type TeaRoomUpdateReason, type TeaVaultGetResponse,
  type TeaVaultMeta,
} from "./teaProtocol.ts";

export interface TeaTransportRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
}

export interface TeaTransport {
  readonly isDemo?: boolean;
  request<T>(path: string, opts?: TeaTransportRequestOptions): Promise<T>;
}

export interface TeaKeyStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}

export interface TeaEngineSnapshot {
  ready: boolean;
  initializing: boolean;
  vaultLocked: boolean;
  vaultMeta: TeaVaultMeta | null;
  pendingDeviceGrant?: TeaPendingDeviceGrantState | null;
  error: string | null;
  identity: TeaPublicIdentity | null;
  peers: TeaPeerView[];
  rooms: TeaRoomSummary[];
  messagesByRoom: Record<string, TeaDecryptedMessage[]>;
  unreadByRoom: Record<string, number>;
  activeRoomId: string | null;
}

export interface TeaEngineOptions {
  transport: TeaTransport;
  deviceId: string;
  accountId?: string;
  pairSecret: string;
  displayName?: string;
  avatarId?: string;
  webOrigin?: string;
  universalInviteBaseUrl?: string;
  isDemoMode?: boolean;
  storage?: TeaKeyStorage;
  onChange?: (snapshot: TeaEngineSnapshot) => void;
  onIncomingMessage?: (message: TeaDecryptedMessage, room: TeaRoomSummary | null) => void;
  /** Invoked when a verified `vaultSyncKey` arrives via X25519 grant or empty-shell silent heal. */
  onVaultSyncKeyReceived?: (vaultSyncKey: string) => Promise<void> | void;
  /** Opt-in zero-init silent rebuild when `hasSocialData === false` and no sibling granter responds. */
  autoHealEmptyShell?: boolean;
  /** Fast-wait window (ms) for online sibling grant fulfillment; defaults to `TEA_DEVICE_GRANT_FAST_WAIT_MS`. */
  deviceGrantFastWaitMs?: number;
}

export interface TeaIncomingServerFrame {
  type: "tea_message" | "tea_room_update" | "tea_event";
  roomId?: string;
  message?: TeaEncryptedMessageEnvelope;
  reason?: TeaRoomUpdateReason;
  room?: TeaRoomSummary;
  event?: TeaRelayEvent;
}

interface OwnedSenderKeyRecord {
  keyEpoch: number;
  keyBytes: Uint8Array;
  wrappedRecipients: Set<string>;
}

export class TeaHouseEngine {
  private readonly transport: TeaTransport;
  private readonly deviceId: string;
  private accountId: string; private readonly explicitAccountId: boolean;
  private pairSecret: string;
  private readonly webOrigin?: string;
  private readonly universalInviteBaseUrl?: string;
  private readonly isDemo: boolean;
  private readonly storage?: TeaKeyStorage;
  private readonly onChange?: (snapshot: TeaEngineSnapshot) => void;
  private readonly onIncomingMessage?: (message: TeaDecryptedMessage, room: TeaRoomSummary | null) => void;
  private readonly onVaultSyncKeyReceived?: (vaultSyncKey: string) => Promise<void> | void;
  private readonly autoHealEmptyShell: boolean;
  private readonly deviceGrantFastWaitMs: number;
  private activePendingGrant: ActivePendingGrantSession | null = null;
  private pendingGrantRenewTimer: ReturnType<typeof setTimeout> | null = null;
  private fulfillingGrantIds = new Set<string>();
  private deferredGrantInFlight = false;
  private bootstrapConfirmedIdentity = false;
  private stateEpoch = 0;
  private storageQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  private displayName: string | null;
  private avatarId?: string;
  private keys: TeaIdentityKeys | null = null;
  private identity: TeaPublicIdentity | null = null;
  private localFedInfo: TeaFederationLocalInfo | null = null;
  private peers: TeaPeerView[] = [];
  private rooms = new Map<string, TeaRoomSummary>();
  private messagesByRoom = new Map<string, TeaDecryptedMessage[]>();
  private msgIdsByRoom = new Map<string, Set<string>>();
  private lastSeqByRoom = new Map<string, number>();
  private unreadByRoom = new Map<string, number>();
  private activeRoomId: string | null = null;
  /** Unwrapped sender keys indexed by `${roomId}:${senderIdentityId}:${keyEpoch}`. */
  private senderKeys = new Map<string, Uint8Array>();
  /** Our own latest sender key per group room (so we know which recipients already have wraps). */
  private ownGroupKeys = new Map<string, OwnedSenderKeyRecord>();
  private ready = false;
  private initializing = false;
  private vaultLocked = false;
  private vaultMeta: TeaVaultMeta | null = null;
  private vaultVersion = 0;
  private error: string | null = null;
  private initPromise: Promise<TeaPublicIdentity> | null = null;
  private catchUpInFlight = new Map<string, Promise<void>>();
  private syncInFlight: Promise<void> | null = null;

  constructor(opts: TeaEngineOptions) {
    this.transport = opts.transport;
    this.deviceId = opts.deviceId;
    this.explicitAccountId = Boolean(opts.accountId?.trim());
    this.accountId = normalizeTeaAccountId(opts.accountId ?? TEA_DEFAULT_ACCOUNT_ID);
    this.pairSecret = opts.pairSecret;
    this.displayName = normalizeTeaTitle(opts.displayName) || null;
    this.avatarId = opts.avatarId;
    this.webOrigin = opts.webOrigin;
    this.universalInviteBaseUrl = opts.universalInviteBaseUrl;
    this.isDemo = Boolean(opts.isDemoMode || opts.transport.isDemo);
    this.storage = opts.storage;
    this.onChange = opts.onChange;
    this.onIncomingMessage = opts.onIncomingMessage;
    this.onVaultSyncKeyReceived = opts.onVaultSyncKeyReceived;
    this.autoHealEmptyShell = opts.autoHealEmptyShell === true;
    this.deviceGrantFastWaitMs = opts.deviceGrantFastWaitMs ?? TEA_DEVICE_GRANT_FAST_WAIT_MS;
  }

  private storageKey(): string {
    return `herdr.tea.keys.v1.${this.accountId}`;
  }

  getSnapshot(): TeaEngineSnapshot {
    const rooms = [...this.rooms.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const messagesByRoom: Record<string, TeaDecryptedMessage[]> = {};
    for (const [rid, list] of this.messagesByRoom.entries()) {
      messagesByRoom[rid] = list;
    }
    const unreadByRoom: Record<string, number> = {};
    for (const [rid, count] of this.unreadByRoom.entries()) {
      if (count > 0) unreadByRoom[rid] = count;
    }
    return {
      ready: this.ready, initializing: this.initializing, vaultLocked: this.vaultLocked,
      vaultMeta: this.vaultMeta, pendingDeviceGrant: toPendingGrantSnapshot(this.activePendingGrant),
      error: this.error, identity: this.identity, peers: this.peers, rooms,
      messagesByRoom, unreadByRoom, activeRoomId: this.activeRoomId,
    };
  }

  getIdentityKeys(): TeaIdentityKeys | null {
    return this.keys;
  }

  getLastSeq(roomId: string): number {
    return this.lastSeqByRoom.get(roomId) ?? 0;
  }

  setActiveRoom(roomId: string | null): void {
    this.activeRoomId = roomId;
    if (roomId && (this.unreadByRoom.get(roomId) ?? 0) > 0) {
      this.unreadByRoom.set(roomId, 0);
    }
    this.emit();
  }

  private emit(): void {
    this.onChange?.(this.getSnapshot());
  }

  private enqueueStorageSet(expectedEpoch: number, keys: TeaIdentityKeys): Promise<void> {
    if (!this.storage) return Promise.resolve();
    const st = this.storage;
    const key = this.storageKey();
    const payload = JSON.stringify(keys);
    const next = this.storageQueue.then(async () => {
      if (this.stateEpoch !== expectedEpoch) return;
      await st.setItem(key, payload);
    });
    this.storageQueue = next.catch(() => {});
    return next;
  }

  private enqueueStorageRemove(expectedEpoch: number): Promise<void> {
    if (!this.storage) return Promise.resolve();
    const st = this.storage;
    const key = this.storageKey();
    const next = this.storageQueue.then(async () => {
      if (this.stateEpoch !== expectedEpoch) return;
      await st.removeItem(key);
    });
    this.storageQueue = next.catch(() => {});
    return next;
  }

  private clearPendingGrantTimer(): void {
    if (this.pendingGrantRenewTimer) { clearTimeout(this.pendingGrantRenewTimer); this.pendingGrantRenewTimer = null; }
  }

  private schedulePendingGrantRenewal(): void {
    this.clearPendingGrantTimer();
    if (this.disposed || this.isDemo || !this.vaultLocked || !this.activePendingGrant) return;
    const delayMs = Math.max(TEA_DEVICE_GRANT_MIN_TTL_MS, this.activePendingGrant.expiresAt - Date.now());
    const t = setTimeout(() => {
      this.pendingGrantRenewTimer = null;
      if (this.disposed || this.ready || this.initializing || !this.vaultLocked) return;
      this.activePendingGrant = null;
      void this.init({ allowSilentEmptyShellHeal: false }).catch(() => {});
    }, delayMs);
    (t as { unref?: () => void }).unref?.();
    this.pendingGrantRenewTimer = t;
  }

  /** Tears down background renewal timers & waiters cleanly on logout / server switch. */
  dispose(): void {
    this.disposed = true;
    this.clearPendingGrantTimer();
    this.activePendingGrant = null;
  }

  private async readValidatedLocalKeys(): Promise<TeaIdentityKeys | null> {
    if (!this.storage) return null;
    await this.storageQueue;
    const cached = await this.storage.getItem(this.storageKey());
    if (!cached) return null;
    try { return validateTeaIdentityKeys(JSON.parse(cached)); } catch { return null; }
  }

  async init(initOpts?: { allowSilentEmptyShellHeal?: boolean; raceRetried?: boolean }): Promise<TeaPublicIdentity> {
    if (this.ready && this.identity && this.keys) return this.identity;
    if (this.initPromise) return this.initPromise;

    this.initializing = true; this.vaultLocked = false; this.error = null; this.emit();

    const run = (async (): Promise<TeaPublicIdentity> => {
      try {
        let keys: TeaIdentityKeys | null = null;
        let vaultExistsOnRelay = false;
        let localSelfHealedCloudVault: TeaDeviceVaultRecord | null = null;
        const { vaultResp, resolvedAccountId } = await fetchTeaVaultWithAccountRecovery({
          transport: this.transport, accountId: this.accountId, explicitAccountId: this.explicitAccountId,
        });
        this.accountId = resolvedAccountId;

        if (typeof vaultResp.hasSocialData === "boolean") {
          this.vaultMeta = {
            hasSocialData: vaultResp.hasSocialData,
            peerCount: typeof vaultResp.peerCount === "number" && Number.isFinite(vaultResp.peerCount) ? vaultResp.peerCount : 0,
            roomCount: typeof vaultResp.roomCount === "number" && Number.isFinite(vaultResp.roomCount) ? vaultResp.roomCount : 0,
            ...(typeof vaultResp.groupCount === "number" && Number.isFinite(vaultResp.groupCount) ? { groupCount: vaultResp.groupCount } : {}),
            messageCount: typeof vaultResp.messageCount === "number" && Number.isFinite(vaultResp.messageCount) ? vaultResp.messageCount : 0,
            boundDeviceNames: Array.isArray(vaultResp.boundDeviceNames)
              ? vaultResp.boundDeviceNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
              : [],
          };
        } else {
          this.vaultMeta = null;
        }

        const localKeys = await this.readValidatedLocalKeys();

        if (vaultResp.vault) {
          vaultExistsOnRelay = true;
          this.vaultVersion = vaultResp.vault.version;
          const expectedId = vaultResp.identity?.identityId ?? vaultResp.vault.identityId;
          // 1. Local private key priority self-heal (+ drifted cloud vault reseal below).
          if (localKeys && localKeys.identityId === expectedId) {
            keys = localKeys;
            localSelfHealedCloudVault = vaultResp.vault;
          } else {
            keys = await openTeaDeviceVault(this.pairSecret, this.accountId, vaultResp.vault);
          }
          // 2. Automatic X25519 asymmetric device key grant (reusing unexpired pending session).
          if (!keys && !this.isDemo && vaultResp.identity?.signPublicKey) {
            const acquired = await reuseOrRequestTeaDeviceGrantSession({
              transport: this.transport, accountId: this.accountId,
              expectedIdentityId: vaultResp.identity.identityId,
              expectedSignPublicKey: vaultResp.identity.signPublicKey,
              existing: this.activePendingGrant,
            });
            if (acquired) {
              const grantSession = acquired.session;
              this.activePendingGrant = grantSession;
              this.emit();
              const fulfilled = acquired.immediateEnvelope
                ? { envelope: acquired.immediateEnvelope, fromWs: false }
                : await awaitTeaDeviceGrantFulfillment({
                    transport: this.transport, session: grantSession, fastWaitMs: this.deviceGrantFastWaitMs,
                  });
              if (fulfilled) {
                const opened = await openAndConsumeDeviceGrant({
                  transport: this.transport, accountId: this.accountId, deviceId: this.deviceId,
                  session: grantSession, envelope: fulfilled.envelope, consumeOnRelay: fulfilled.fromWs,
                });
                if (opened) {
                  keys = opened.identityKeys;
                  this.pairSecret = opened.vaultSyncKey;
                  await this.onVaultSyncKeyReceived?.(opened.vaultSyncKey);
                  this.activePendingGrant = null;
                  this.clearPendingGrantTimer();
                }
              }
              if (
                !keys && this.autoHealEmptyShell && initOpts?.allowSilentEmptyShellHeal !== false &&
                this.vaultMeta !== null && this.vaultMeta.hasSocialData === false
              ) {
                const healEpoch = ++this.stateEpoch;
                const healed = await runSilentEmptyShellReset({
                  transport: this.transport, accountId: this.accountId,
                  removeStoredKeys: () => this.enqueueStorageRemove(healEpoch),
                  onVaultSyncKeyReceived: this.onVaultSyncKeyReceived,
                });
                this.pairSecret = healed.freshSecret;
                this.activePendingGrant = null;
                this.clearPendingGrantTimer();
                vaultExistsOnRelay = false;
                this.vaultMeta = null;
                this.vaultVersion = 0;
                keys = healed.keys;
              }
            }
          }
          if (!keys) {
            this.vaultLocked = true;
            this.schedulePendingGrantRenewal();
            throw new Error(
              this.autoHealEmptyShell
                ? "正在等待已登录设备自动同步加密钥匙"
                : "检测到云端密钥库，正在等待已登录设备自动同步加密钥匙",
            );
          }
          this.vaultLocked = false;
        }

        if (!keys && localKeys) keys = localKeys;
        if (!keys) keys = generateTeaIdentityKeys();
        const commitEpoch = ++this.stateEpoch;
        this.keys = keys;
        this.activePendingGrant = null;
        this.clearPendingGrantTimer();
        await this.enqueueStorageSet(commitEpoch, keys);

        const proofSignature = signTeaDeviceBindProof(keys, this.deviceId);
        const keepRelayProfile = vaultExistsOnRelay && vaultResp.identity?.identityId === keys.identityId;
        const regResp = await this.transport.request<{ identity: TeaPublicIdentity; vault: TeaDeviceVaultRecord | null }>(
          "/v1/tea/identity",
          {
            method: "POST",
            body: {
              accountId: this.accountId,
              ...(!keepRelayProfile && this.displayName ? { displayName: this.displayName } : {}),
              ...(!keepRelayProfile && this.avatarId ? { avatarId: this.avatarId } : {}),
              signPublicKey: keys.signPublicKey, dhPublicKey: keys.dhPublicKey, proofSignature,
            },
          },
        );
        this.identity = regResp.identity;
        this.displayName = regResp.identity.displayName;
        this.avatarId = regResp.identity.avatarId;

        const retryVaultRace = async (): Promise<TeaPublicIdentity> => {
          this.clearLocalIdentityState(); await this.enqueueStorageRemove(this.stateEpoch);
          this.initializing = false; this.initPromise = null;
          return this.init({ ...initOpts, raceRetried: true });
        };
        if (regResp.vault && regResp.vault.identityId !== keys.identityId && !initOpts?.raceRetried) return await retryVaultRace();
        if (!vaultExistsOnRelay && !regResp.vault) {
          const sealed = await sealTeaDeviceVault(this.pairSecret, this.accountId, keys, 1);
          try {
            const putResp = await this.transport.request<{ vault: TeaDeviceVaultRecord }>("/v1/tea/vault", { method: "PUT", body: { accountId: this.accountId, ...sealed } });
            this.vaultVersion = putResp.vault?.version ?? 1;
          } catch (putErr) {
            const pe = putErr as { status?: number; code?: string } | null;
            if (pe?.status === 409 && pe?.code === "vault_identity_conflict" && !initOpts?.raceRetried) return await retryVaultRace();
            throw putErr;
          }
        } else if (localSelfHealedCloudVault && !this.isDemo) {
          const resealedVer = await resealCloudVaultIfDrifted({ transport: this.transport, accountId: this.accountId, pairSecret: this.pairSecret, keys, cloudVault: regResp.vault ?? localSelfHealedCloudVault });
          this.vaultVersion = resealedVer ?? regResp.vault?.version ?? this.vaultVersion;
        } else if (regResp.vault) { this.vaultVersion = regResp.vault.version; }

        this.ready = true;
        this.initializing = false;
        this.vaultLocked = false;
        await this.syncAll({ fromInit: true });
        return this.identity;
      } catch (err) {
        this.initializing = false;
        this.error = err instanceof Error ? err.message : String(err);
        this.emit();
        throw err;
      } finally {
        this.initPromise = null;
      }
    })();

    this.initPromise = run;
    return run;
  }

  private async completeDeferredDeviceGrant(envelope: TeaDeviceKeyGrantEnvelope, consumeOnRelay: boolean): Promise<boolean> {
    if (this.deferredGrantInFlight || this.ready || !this.activePendingGrant) return false;
    const session = this.activePendingGrant;
    this.deferredGrantInFlight = true;
    try {
      const commitEpoch = ++this.stateEpoch;
      const bound = await finalizeDeviceGrantBind({
        transport: this.transport, accountId: this.accountId, deviceId: this.deviceId,
        persistKeys: (k) => this.enqueueStorageSet(commitEpoch, k),
        session, envelope, consumeOnRelay, onVaultSyncKeyReceived: this.onVaultSyncKeyReceived,
      });
      if (!bound) return false;
      this.pairSecret = bound.vaultSyncKey;
      this.keys = bound.keys;
      this.activePendingGrant = null;
      this.clearPendingGrantTimer();
      this.identity = bound.identity;
      this.displayName = bound.identity.displayName;
      this.avatarId = bound.identity.avatarId;
      if (bound.vaultVersion !== undefined) this.vaultVersion = bound.vaultVersion;
      await this.syncAll({ fromInit: true });
      this.ready = true;
      this.initializing = false;
      this.vaultLocked = false;
      this.error = null;
      this.emit();
      if (!this.isDemo) void this.processPendingDeviceGrants().catch(() => {});
      return true;
    } catch { return false; } finally { this.deferredGrantInFlight = false; }
  }

  /** Fulfills any queued X25519 device key grant requests waiting for this unlocked device. */
  async processPendingDeviceGrants(): Promise<number> {
    if (!this.ready || !this.keys || this.isDemo) return 0;
    return processAllPendingDeviceGrants({
      transport: this.transport, accountId: this.accountId, deviceId: this.deviceId,
      granterKeys: this.keys, vaultSyncKey: this.pairSecret, inFlight: this.fulfillingGrantIds,
    });
  }

  /** Polls an active pending grant after WS reconnect/focus, renewing cleanly on missing/404/410/expiry. */
  async pollPendingDeviceGrant(): Promise<boolean> {
    if (this.ready || this.isDemo || this.disposed) return false;
    const session = this.activePendingGrant;
    if (!session || session.expiresAt <= Date.now()) {
      this.activePendingGrant = null;
      this.clearPendingGrantTimer();
      if (this.vaultLocked && !this.initializing) {
        await this.init({ allowSilentEmptyShellHeal: false }).catch(() => {});
      }
      return this.ready;
    }
    const polled = await pollSingleDeviceGrantStatus(this.transport, session.requestId);
    if (polled.kind === "fulfilled") return await this.completeDeferredDeviceGrant(polled.envelope, false);
    if (polled.kind === "gone") {
      this.activePendingGrant = null;
      this.clearPendingGrantTimer();
      if (!this.initializing) await this.init({ allowSilentEmptyShellHeal: false }).catch(() => {});
      return this.ready;
    }
    return false;
  }

  /**
   * Unlocks a locked remote vault with a sync key/passphrase from the primary device, OR
   * re-encrypts & uploads the current identity vault under a new sync key/passphrase.
   */
  async rekeyVault(newPairSecret: string): Promise<TeaPublicIdentity> {
    const clean = newPairSecret.trim();
    if (clean.length < 8) {
      throw new Error("同步密钥或口令至少需要 8 个字符");
    }
    this.pairSecret = clean;
    if (!this.ready || !this.keys || this.vaultLocked) {
      this.vaultLocked = false;
      this.error = null;
      return this.init();
    }
    const nextVersion = Math.max(1, this.vaultVersion + 1);
    const sealed = await sealTeaDeviceVault(clean, this.accountId, this.keys, nextVersion);
    const putResp = await this.transport.request<{ vault: TeaDeviceVaultRecord }>("/v1/tea/vault", {
      method: "PUT",
      body: {
        accountId: this.accountId,
        ...sealed,
      },
    });
    this.vaultVersion = putResp.vault?.version ?? nextVersion;
    this.error = null;
    this.emit();
    return this.identity!;
  }

  private clearLocalIdentityState(): void {
    this.stateEpoch += 1; this.clearPendingGrantTimer(); this.bootstrapConfirmedIdentity = false;
    this.keys = null; this.identity = null; this.peers = [];
    this.rooms.clear(); this.messagesByRoom.clear(); this.msgIdsByRoom.clear();
    this.lastSeqByRoom.clear(); this.unreadByRoom.clear();
    this.senderKeys.clear(); this.ownGroupKeys.clear();
    this.activeRoomId = null; this.ready = false; this.vaultLocked = false;
    this.vaultMeta = null; this.vaultVersion = 0; this.activePendingGrant = null;
    this.localFedInfo = null; this.error = null;
  }

  /**
   * Explicitly resets the account's cloud Tea House identity & vault on Relay (`POST /v1/tea/identity/reset`
   * with `{ confirmReset: true }`), discards cached local keys, generates a brand-new client-side
   * Ed25519 + X25519 keypair, binds this device, and uploads a fresh locally-encrypted vault.
   * Private keys and sync keys NEVER leave the client in plaintext.
   */
  async resetAndReinitialize(opts?: {
    newPairSecret?: string;
    displayName?: string;
    avatarId?: string;
    /** Invoked strictly AFTER `POST /v1/tea/identity/reset` succeeds (200 OK), right before re-initializing. */
    onResetConfirmed?: () => Promise<void> | void;
  }): Promise<TeaPublicIdentity> {
    let validatedNewSecret: string | undefined;
    if (opts?.newPairSecret !== undefined) {
      const clean = opts.newPairSecret.trim();
      if (clean.length < 8) {
        throw new Error("同步密钥或口令至少需要 8 个字符");
      }
      validatedNewSecret = clean;
    }

    this.initializing = true;
    this.error = null;
    this.emit();

    try {
      await this.transport.request<TeaIdentityResetResponse>("/v1/tea/identity/reset", {
        method: "POST",
        body: {
          accountId: this.accountId,
          confirmReset: true,
        },
      });
      // Commit new pairSecret / profile & invoke persistence callback ONLY after server reset succeeded!
      if (validatedNewSecret !== undefined) {
        this.pairSecret = validatedNewSecret;
      }
      if (opts?.displayName !== undefined) {
        this.displayName = normalizeTeaTitle(opts.displayName) || null;
      }
      if (opts?.avatarId !== undefined) {
        this.avatarId = opts.avatarId;
      }
      await opts?.onResetConfirmed?.();

      this.clearLocalIdentityState();
      await this.enqueueStorageRemove(this.stateEpoch);
      this.initializing = false;
      this.initPromise = null;
      return await this.init();
    } catch (err) {
      this.initializing = false;
      this.error = err instanceof Error ? err.message : String(err);
      this.emit();
      throw err;
    }
  }

  async syncProfile(displayName: string, avatarId?: string): Promise<void> {
    const cleanName = normalizeTeaTitle(displayName) || this.displayName || TEA_FALLBACK_DISPLAY_NAME;
    if (cleanName === this.displayName && avatarId === this.avatarId) return;
    this.displayName = cleanName;
    this.avatarId = avatarId;
    if (!this.ready || !this.keys) return;
    const proofSignature = signTeaDeviceBindProof(this.keys, this.deviceId);
    const regResp = await this.transport.request<{ identity: TeaPublicIdentity }>("/v1/tea/identity", {
      method: "POST",
      body: {
        accountId: this.accountId,
        displayName: this.displayName,
        ...(this.avatarId ? { avatarId: this.avatarId } : {}),
        signPublicKey: this.keys.signPublicKey,
        dhPublicKey: this.keys.dhPublicKey,
        proofSignature,
      },
    });
    this.identity = regResp.identity;
    this.emit();
  }

  /**
   * Edits the user's own Tea House profile (display name, personal status line, built-in
   * avatar). The Relay persists it and pushes `profile_updated` to every sibling device and
   * peer, so PC + Mobile converge without polling.
   */
  async updateProfile(patch: TeaProfilePatch): Promise<TeaPublicIdentity> {
    const clean = normalizeTeaProfilePatch(patch);
    if (!clean) throw new Error("请填写有效的显示名称、个人状态或内置头像");
    if (!this.ready || !this.keys) throw new Error("伙伴加密身份尚未就绪，请稍后再试");
    const resp = await this.transport.request<{ identity: TeaPublicIdentity }>("/v1/tea/identity", {
      method: "PATCH",
      body: { accountId: this.accountId, ...clean },
    });
    this.identity = resp.identity;
    this.displayName = resp.identity.displayName;
    this.avatarId = resp.identity.avatarId;
    this.emit();
    return resp.identity;
  }

  async syncAll(opts?: { fromInit?: boolean }): Promise<void> {
    if (!this.keys) return;
    if (this.syncInFlight) return this.syncInFlight;
    let shouldRecoverZombie = false;
    const run = (async () => {
      const boot = await this.transport.request<TeaBootstrapResponse>("/v1/tea/bootstrap");
      const idMismatch = Boolean(boot.identity && this.keys && boot.identity.identityId !== this.keys.identityId);
      const bindingGone = Boolean(!boot.identity);
      if (!this.isDemo && !opts?.fromInit && this.bootstrapConfirmedIdentity && (idMismatch || bindingGone)) {
        this.clearLocalIdentityState();
        const resetEpoch = this.stateEpoch;
        this.vaultLocked = true;
        this.emit();
        await this.enqueueStorageRemove(resetEpoch);
        shouldRecoverZombie = true;
        return;
      }
      if (boot.identity) {
        this.identity = boot.identity;
        if (this.keys && boot.identity.identityId === this.keys.identityId) this.bootstrapConfirmedIdentity = true;
      }
      this.peers = boot.peers;
      const validIds = new Set<string>();
      for (const room of boot.rooms) {
        validIds.add(room.id); this.rooms.set(room.id, room); await this.ingestRoomSenderKeyWraps(room);
      }
      for (const existingId of [...this.rooms.keys()]) {
        if (!validIds.has(existingId)) { this.rooms.delete(existingId); this.ownGroupKeys.delete(existingId); }
      }
      this.emit();
      await Promise.all(boot.rooms.map((room) => this.catchUpRoom(room.id)));
      this.emit();
      if (this.ready && this.keys && !this.isDemo) void this.processPendingDeviceGrants().catch(() => {});
    })();
    this.syncInFlight = run;
    try { await run; } finally { this.syncInFlight = null; }
    if (shouldRecoverZombie) await this.init({ allowSilentEmptyShellHeal: false }).catch(() => {});
  }

  private async ingestRoomSenderKeyWraps(room: TeaRoomSummary): Promise<void> {
    if (room.kind !== "group" || !this.keys) return;
    for (const member of room.members) {
      if (!member.senderKeyWraps?.length) continue;
      for (const entry of member.senderKeyWraps) {
        const cacheKey = `${room.id}:${member.identityId}:${entry.keyEpoch}`;
        let raw = this.senderKeys.get(cacheKey) ?? null;
        if (!raw) {
          raw = await unwrapGroupSenderKey({
            roomId: room.id,
            keyEpoch: entry.keyEpoch,
            senderIdentityId: member.identityId,
            senderSignPublicKey: member.signPublicKey,
            senderDhPublicKey: member.dhPublicKey,
            localIdentityId: this.keys.identityId,
            localDhPrivateKey: this.keys.dhPrivateKey,
            wrap: entry.wrap,
          });
          if (raw) {
            this.senderKeys.set(cacheKey, raw);
          }
        }
        if (raw && member.identityId === this.keys.identityId) {
          // Restore our own sender key on sibling devices using the EXACT recipients wrapped in
          // that epoch (NEVER approximating with the room's current active membership, which would
          // skip rotation after a member leaves or joins while this device was offline).
          const cur = this.ownGroupKeys.get(room.id);
          const wrappedRecipients = new Set(
            Array.isArray(entry.recipientIdentityIds) ? entry.recipientIdentityIds : [],
          );
          if (!cur || entry.keyEpoch > cur.keyEpoch) {
            this.ownGroupKeys.set(room.id, {
              keyEpoch: entry.keyEpoch,
              keyBytes: raw,
              wrappedRecipients,
            });
          } else if (entry.keyEpoch === cur.keyEpoch && Array.isArray(entry.recipientIdentityIds)) {
            cur.wrappedRecipients = wrappedRecipients;
          }
        }
      }
    }
  }

  async catchUpRoom(roomId: string): Promise<void> {
    const existing = this.catchUpInFlight.get(roomId);
    if (existing) return existing;
    const run = (async () => {
      let cursor = this.lastSeqByRoom.get(roomId) ?? 0;
      let hasMore = true;
      let guard = 0;
      while (hasMore && guard < 100) {
        guard += 1;
        const resp = await this.transport.request<TeaCatchupResponse>(
          `/v1/tea/rooms/${encodeURIComponent(roomId)}/messages?sinceSeq=${cursor}&limit=${TEA_DEFAULT_CATCHUP_LIMIT}`,
        );
        for (const env of resp.messages) {
          await this.ingestEncryptedEnvelope(env, { isLivePush: false, isCatchUp: true });
          if (env.roomSeq > cursor) cursor = env.roomSeq;
        }
        if (resp.lastSeq > cursor && resp.messages.length === 0) {
          cursor = resp.lastSeq;
        }
        this.lastSeqByRoom.set(roomId, Math.max(this.lastSeqByRoom.get(roomId) ?? 0, cursor));
        hasMore = resp.hasMore && resp.messages.length > 0;
      }
      this.emit();
    })();
    this.catchUpInFlight.set(roomId, run);
    try {
      await run;
    } finally {
      this.catchUpInFlight.delete(roomId);
    }
  }

  private resolveMember(room: TeaRoomSummary, identityId: string): TeaRoomMemberView | undefined {
    return room.members.find((m) => m.identityId === identityId);
  }

  private async decryptEnvelope(env: TeaEncryptedMessageEnvelope): Promise<TeaDecryptedMessage> {
    const room = this.rooms.get(env.roomId);
    const senderMember = room ? this.resolveMember(room, env.senderIdentityId) : undefined;
    const senderDisplayName =
      senderMember?.displayName ??
      (env.senderIdentityId === this.identity?.identityId ? this.identity.displayName : "好友");
    const senderAvatarId =
      senderMember?.avatarId ??
      (env.senderIdentityId === this.identity?.identityId ? this.identity.avatarId : undefined);

    if (!this.keys || !room || !senderMember) {
      return {
        roomId: env.roomId,
        roomSeq: env.roomSeq,
        msgId: env.msgId,
        senderIdentityId: env.senderIdentityId,
        senderDeviceId: env.senderDeviceId,
        senderDisplayName,
        senderAvatarId,
        kind: env.kind,
        keyEpoch: env.keyEpoch,
        text: "",
        verified: false,
        decryptError: "missing_room_or_sender_key",
        createdAt: env.createdAt,
      };
    }

    if (room.kind === "dm") {
      const otherMember = room.members.find((m) => m.identityId !== this.keys!.identityId) ?? senderMember;
      const plain = await decryptTeaDmMessage({
        roomId: env.roomId,
        msgId: env.msgId,
        senderIdentityId: env.senderIdentityId,
        senderDeviceId: env.senderDeviceId,
        senderSignPublicKey: senderMember.signPublicKey,
        localDhPrivateKey: this.keys.dhPrivateKey,
        otherPartyDhPublicKey: otherMember.dhPublicKey,
        nonce: env.nonce,
        ciphertext: env.ciphertext,
        signature: env.signature,
        aad: env.aad,
      });
      if (plain === null) {
        return {
          roomId: env.roomId,
          roomSeq: env.roomSeq,
          msgId: env.msgId,
          senderIdentityId: env.senderIdentityId,
          senderDeviceId: env.senderDeviceId,
          senderDisplayName,
          senderAvatarId,
          kind: env.kind,
          keyEpoch: env.keyEpoch,
          text: "",
          verified: false,
          decryptError: "dm_decrypt_or_signature_failed",
          createdAt: env.createdAt,
        };
      }
      return {
        roomId: env.roomId,
        roomSeq: env.roomSeq,
        msgId: env.msgId,
        senderIdentityId: env.senderIdentityId,
        senderDeviceId: env.senderDeviceId,
        senderDisplayName,
        senderAvatarId,
        kind: env.kind,
        keyEpoch: env.keyEpoch,
        text: plain,
        verified: true,
        createdAt: env.createdAt,
      };
    }

    // Group room: decrypt with sender's Sender Key for (roomId, senderIdentityId, keyEpoch).
    const skKey = `${env.roomId}:${env.senderIdentityId}:${env.keyEpoch}`;
    const skBytes = this.senderKeys.get(skKey);
    if (!skBytes) {
      return {
        roomId: env.roomId,
        roomSeq: env.roomSeq,
        msgId: env.msgId,
        senderIdentityId: env.senderIdentityId,
        senderDeviceId: env.senderDeviceId,
        senderDisplayName,
        senderAvatarId,
        kind: env.kind,
        keyEpoch: env.keyEpoch,
        text: "",
        verified: false,
        decryptError: "missing_sender_key_epoch",
        createdAt: env.createdAt,
      };
    }

    const plain = await decryptTeaGroupMessage({
      roomId: env.roomId,
      keyEpoch: env.keyEpoch,
      msgId: env.msgId,
      senderIdentityId: env.senderIdentityId,
      senderDeviceId: env.senderDeviceId,
      senderSignPublicKey: senderMember.signPublicKey,
      senderKeyBytes: skBytes,
      nonce: env.nonce,
      ciphertext: env.ciphertext,
      signature: env.signature,
      aad: env.aad,
    });
    if (plain === null) {
      return {
        roomId: env.roomId,
        roomSeq: env.roomSeq,
        msgId: env.msgId,
        senderIdentityId: env.senderIdentityId,
        senderDeviceId: env.senderDeviceId,
        senderDisplayName,
        senderAvatarId,
        kind: env.kind,
        keyEpoch: env.keyEpoch,
        text: "",
        verified: false,
        decryptError: "group_decrypt_or_signature_failed",
        createdAt: env.createdAt,
      };
    }
    return {
      roomId: env.roomId,
      roomSeq: env.roomSeq,
      msgId: env.msgId,
      senderIdentityId: env.senderIdentityId,
      senderDeviceId: env.senderDeviceId,
      senderDisplayName,
      senderAvatarId,
      kind: env.kind,
      keyEpoch: env.keyEpoch,
      text: plain,
      verified: true,
      createdAt: env.createdAt,
    };
  }

  private advanceContiguousSeqWatermark(roomId: string, envRoomSeq: number, isCatchUp: boolean): void {
    const prev = this.lastSeqByRoom.get(roomId) ?? 0;
    if (isCatchUp) {
      if (envRoomSeq > prev) {
        this.lastSeqByRoom.set(roomId, envRoomSeq);
      }
      return;
    }
    // Out-of-band ingestion (sendMessage response or live WS push): ONLY advance the catch-up
    // cursor contiguously so a concurrent incoming message at `prev + 1` is never skipped.
    const msgs = this.messagesByRoom.get(roomId);
    if (!msgs || msgs.length === 0) {
      if (envRoomSeq === prev + 1) {
        this.lastSeqByRoom.set(roomId, envRoomSeq);
      }
      return;
    }
    let watermark = prev;
    const seqs = new Set(msgs.map((m) => m.roomSeq));
    while (seqs.has(watermark + 1)) {
      watermark += 1;
    }
    if (watermark > prev) {
      this.lastSeqByRoom.set(roomId, watermark);
    }
  }

  private async ingestEncryptedEnvelope(
    env: TeaEncryptedMessageEnvelope,
    opts: { isLivePush: boolean; isCatchUp?: boolean },
  ): Promise<TeaDecryptedMessage | null> {
    const isCatchUp = opts.isCatchUp === true;
    let seen = this.msgIdsByRoom.get(env.roomId);
    if (!seen) {
      seen = new Set<string>();
      this.msgIdsByRoom.set(env.roomId, seen);
    }
    if (seen.has(env.msgId)) {
      this.advanceContiguousSeqWatermark(env.roomId, env.roomSeq, isCatchUp);
      return null;
    }

    let decrypted = await this.decryptEnvelope(env);
    // If live push beat sender-key room update, refresh room metadata once and retry decrypt.
    if (
      !decrypted.verified &&
      (decrypted.decryptError === "missing_room_or_sender_key" ||
        decrypted.decryptError === "missing_sender_key_epoch")
    ) {
      await this.refreshRoomMetadataOnly();
      decrypted = await this.decryptEnvelope(env);
    }

    // Re-check dedup in case concurrent catch-up ingested the same msgId while we awaited.
    if (seen.has(env.msgId)) {
      this.advanceContiguousSeqWatermark(env.roomId, env.roomSeq, isCatchUp);
      return null;
    }

    seen.add(env.msgId);
    const list = this.messagesByRoom.get(env.roomId) ?? [];
    const next = [...list, decrypted].sort((a, b) => a.roomSeq - b.roomSeq);
    this.messagesByRoom.set(env.roomId, next);
    this.advanceContiguousSeqWatermark(env.roomId, env.roomSeq, isCatchUp);

    const existingRoom = this.rooms.get(env.roomId);
    if (existingRoom) {
      this.rooms.set(env.roomId, {
        ...existingRoom,
        lastSeq: Math.max(existingRoom.lastSeq, env.roomSeq),
        updatedAt: Math.max(existingRoom.updatedAt, env.createdAt),
      });
    }

    if (
      opts.isLivePush &&
      env.senderIdentityId !== this.keys?.identityId
    ) {
      if (this.activeRoomId !== env.roomId) {
        this.unreadByRoom.set(env.roomId, (this.unreadByRoom.get(env.roomId) ?? 0) + 1);
      }
      this.onIncomingMessage?.(decrypted, this.rooms.get(env.roomId) ?? null);
    }
    return decrypted;
  }

  private async refreshRoomMetadataOnly(): Promise<void> {
    if (!this.keys) return;
    const boot = await this.transport.request<TeaBootstrapResponse>("/v1/tea/bootstrap");
    if (boot.identity) this.identity = boot.identity;
    this.peers = boot.peers;
    for (const room of boot.rooms) {
      this.rooms.set(room.id, room);
      await this.ingestRoomSenderKeyWraps(room);
    }
  }

  private async ensureOwnGroupSenderKey(room: TeaRoomSummary): Promise<{ keyEpoch: number; keyBytes: Uint8Array }> {
    if (!this.keys) throw new Error("Tea House identity is not initialized");
    const activeMembers = room.members.filter((m) => m.leftAt === null);
    const activeIds = new Set(activeMembers.map((m) => m.identityId));
    const current = this.ownGroupKeys.get(room.id);

    const needsRotate =
      !current ||
      current.wrappedRecipients.size !== activeIds.size ||
      [...activeIds].some((id) => !current.wrappedRecipients.has(id)) ||
      [...current.wrappedRecipients].some((id) => !activeIds.has(id));

    if (!needsRotate && current) {
      return { keyEpoch: current.keyEpoch, keyBytes: current.keyBytes };
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const latestRoom = this.rooms.get(room.id) ?? room;
      const latestActiveMembers = latestRoom.members.filter((m) => m.leftAt === null);
      const latestActiveIds = new Set(latestActiveMembers.map((m) => m.identityId));
      const myMember = latestRoom.members.find((m) => m.identityId === this.keys!.identityId);
      const curOwn = this.ownGroupKeys.get(room.id);
      const baseEpoch = Math.max(curOwn?.keyEpoch ?? 0, myMember?.keyEpoch ?? 0);
      const nextEpoch = baseEpoch + 1;
      const keyBytes = generateGroupSenderKey();
      const wraps: TeaSenderKeyWrapEnvelope[] = [];
      for (const member of latestActiveMembers) {
        const wrap = await wrapGroupSenderKey({
          roomId: room.id,
          keyEpoch: nextEpoch,
          senderKeys: this.keys,
          recipientIdentityId: member.identityId,
          recipientDhPublicKey: member.dhPublicKey,
          senderKeyBytes: keyBytes,
        });
        wraps.push(wrap);
      }

      try {
        const resp = await this.transport.request<{ room: TeaRoomSummary }>(
          `/v1/tea/rooms/${encodeURIComponent(room.id)}/sender-keys`,
          {
            method: "POST",
            body: { keyEpoch: nextEpoch, wraps },
          },
        );
        this.rooms.set(room.id, resp.room);
        this.senderKeys.set(`${room.id}:${this.keys.identityId}:${nextEpoch}`, keyBytes);
        this.ownGroupKeys.set(room.id, {
          keyEpoch: nextEpoch,
          keyBytes,
          wrappedRecipients: latestActiveIds,
        });
        return { keyEpoch: nextEpoch, keyBytes };
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 409 && attempt < 2) {
          // Sibling device committed this epoch first: refresh room wraps and reconcile!
          await this.refreshRoomMetadataOnly();
          const reconciled = this.ownGroupKeys.get(room.id);
          if (
            reconciled &&
            reconciled.wrappedRecipients.size === latestActiveIds.size &&
            [...latestActiveIds].every((id) => reconciled.wrappedRecipients.has(id))
          ) {
            return { keyEpoch: reconciled.keyEpoch, keyBytes: reconciled.keyBytes };
          }
          continue;
        }
        throw err;
      }
    }
    throw new Error("群发送者密钥轮换冲突，请重试");
  }

  async sendMessage(roomId: string, plaintext: string, customMsgId?: string): Promise<TeaDecryptedMessage> {
    if (!this.keys) await this.init();
    const trimmed = plaintext.trim();
    if (!trimmed) throw new Error("消息内容不能为空");

    let room = this.rooms.get(roomId);
    if (!room) {
      await this.refreshRoomMetadataOnly();
      room = this.rooms.get(roomId);
    }
    if (!room) throw new Error("未找到对应的伙伴会话");

    const msgId = customMsgId ?? generateTeaMessageId();
    let payload: { nonce: string; ciphertext: string; signature: string; aad: string };
    let keyEpoch = 0;

    if (room.kind === "dm") {
      const peerMember = room.members.find((m) => m.identityId !== this.keys!.identityId);
      if (!peerMember) throw new Error("未找到私聊对方的加密公钥");
      payload = await encryptTeaDmMessage({
        roomId,
        msgId,
        senderKeys: this.keys!,
        senderDeviceId: this.deviceId,
        peerDhPublicKey: peerMember.dhPublicKey,
        plaintext: trimmed,
      });
    } else {
      const sk = await this.ensureOwnGroupSenderKey(room);
      keyEpoch = sk.keyEpoch;
      payload = await encryptTeaGroupMessage({
        roomId,
        keyEpoch,
        msgId,
        senderKeys: this.keys!,
        senderDeviceId: this.deviceId,
        senderKeyBytes: sk.keyBytes,
        plaintext: trimmed,
      });
    }

    const resp = await this.transport.request<{
      message: TeaEncryptedMessageEnvelope;
      deduplicated: boolean;
    }>(`/v1/tea/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: {
        msgId,
        kind: room.kind,
        keyEpoch,
        nonce: payload.nonce,
        ciphertext: payload.ciphertext,
        signature: payload.signature,
        aad: payload.aad,
      },
    });

    const ingested = await this.ingestEncryptedEnvelope(resp.message, { isLivePush: false });
    this.emit();
    if (ingested) return ingested;
    const existing = (this.messagesByRoom.get(roomId) ?? []).find((m) => m.msgId === msgId);
    if (existing) return existing;
    return this.decryptEnvelope(resp.message);
  }

  async createGroup(title: string, memberIdentityIds: string[]): Promise<TeaRoomSummary> {
    if (!this.keys) await this.init();
    const cleanTitle = normalizeTeaTitle(title);
    if (!cleanTitle) throw new Error("请输入群聊名称");
    const uniquePeerIds = [...new Set(memberIdentityIds.filter((id) => id && id !== this.keys!.identityId))];

    const resp = await this.transport.request<{ room: TeaRoomSummary }>("/v1/tea/rooms", {
      method: "POST",
      body: {
        kind: "group",
        title: cleanTitle,
        memberIdentityIds: uniquePeerIds,
      },
    });
    this.rooms.set(resp.room.id, resp.room);
    // Immediately distribute our initial epoch-1 group sender key to all members including self.
    await this.ensureOwnGroupSenderKey(resp.room);
    const latest = this.rooms.get(resp.room.id) ?? resp.room;
    this.emit();
    return latest;
  }

  async leaveRoom(roomId: string): Promise<void> {
    if (!this.keys) await this.init();
    await this.transport.request<{ ok: true }>(`/v1/tea/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: "POST",
    });
    this.rooms.delete(roomId);
    this.ownGroupKeys.delete(roomId);
    this.messagesByRoom.delete(roomId);
    this.msgIdsByRoom.delete(roomId);
    this.lastSeqByRoom.delete(roomId);
    this.unreadByRoom.delete(roomId);
    if (this.activeRoomId === roomId) this.activeRoomId = null;
    this.emit();
  }

  async setPeerPinned(peerIdentityId: string, pinned: boolean): Promise<void> {
    if (!this.keys) await this.init();
    await this.transport.request<{ peer: TeaPeerView }>(`/v1/tea/peers/${encodeURIComponent(peerIdentityId)}`, {
      method: "PATCH",
      body: { pinned },
    });
    this.peers = this.peers.map((p) => (p.peerIdentityId === peerIdentityId ? { ...p, pinned } : p));
    this.emit();
  }

  async removePeer(peerIdentityId: string): Promise<void> {
    if (!this.keys) await this.init();
    const res = await this.transport.request<{ ok: true; roomId?: string }>(
      `/v1/tea/peers/${encodeURIComponent(peerIdentityId)}`,
      { method: "DELETE" },
    );
    const dmRoomId =
      res.roomId ||
      (this.identity ? deterministicTeaDmRoomId(this.identity.identityId, peerIdentityId) : null);
    this.peers = this.peers.filter((p) => p.peerIdentityId !== peerIdentityId);
    if (dmRoomId) {
      this.rooms.delete(dmRoomId);
      this.messagesByRoom.delete(dmRoomId);
      this.msgIdsByRoom.delete(dmRoomId);
      this.lastSeqByRoom.delete(dmRoomId);
      this.unreadByRoom.delete(dmRoomId);
      if (this.activeRoomId === dmRoomId) this.activeRoomId = null;
    }
    this.emit();
  }

  async getFederationLocalInfo(forceRefresh = false): Promise<TeaFederationLocalInfo | null> {
    if (this.isDemo) return null;
    if (!forceRefresh && this.localFedInfo) return this.localFedInfo;
    try {
      const info = await this.transport.request<TeaFederationLocalInfo>("/v1/tea/federation/local-info");
      if (info && typeof info.federationSignPublicKey === "string" && info.federationSignPublicKey) {
        this.localFedInfo = {
          federationSignPublicKey: info.federationSignPublicKey,
          publicBaseUrl: typeof info.publicBaseUrl === "string" ? info.publicBaseUrl : "",
          isLocalOrPrivate: Boolean(info.isLocalOrPrivate),
          federationHubUrl: typeof info.federationHubUrl === "string" ? info.federationHubUrl : "",
        };
        return this.localFedInfo;
      }
      return null;
    } catch {
      return null;
    }
  }

  async setFederationHubUrl(federationHubUrl: string): Promise<TeaFederationConfigResponse> {
    if (this.isDemo) {
      throw new Error("当前处于本地演示模式，无法连接远程中继邀请。请先连接或部署自己的 Atmamis 中继后再添加好友。");
    }
    const resp = await this.transport.request<TeaFederationConfigResponse>("/v1/tea/federation/config", {
      method: "PUT",
      body: { federationHubUrl },
    });
    this.localFedInfo = {
      federationSignPublicKey: resp.federationSignPublicKey,
      publicBaseUrl: resp.publicBaseUrl,
      isLocalOrPrivate: resp.isLocalOrPrivate,
      federationHubUrl: resp.federationHubUrl,
    };
    return resp;
  }

  private async isCrossRelayInviteTarget(remoteRelayUrl: string | undefined): Promise<boolean> {
    const normalizedRemote = normalizeTeaRelayBaseUrl(remoteRelayUrl);
    if (!normalizedRemote) return false;
    if (this.isDemo) return true;
    const configuredRelay = normalizeTeaRelayBaseUrl(this.universalInviteBaseUrl);
    const configuredWeb = normalizeTeaRelayBaseUrl(this.webOrigin);
    if (configuredRelay && isSameTeaRelayBaseUrl(normalizedRemote, configuredRelay)) {
      return false;
    }
    if (configuredWeb && isSameTeaRelayBaseUrl(normalizedRemote, configuredWeb)) {
      return false;
    }
    const localInfo = await this.getFederationLocalInfo();
    if (localInfo?.publicBaseUrl && isSameTeaRelayBaseUrl(normalizedRemote, localInfo.publicBaseUrl)) {
      return false;
    }
    if (configuredRelay || configuredWeb) {
      return true;
    }
    if (!localInfo) return false;
    if (!localInfo.publicBaseUrl) return true;
    return !isSameTeaRelayBaseUrl(normalizedRemote, localInfo.publicBaseUrl);
  }

  private mapOlderRelayFederationError(err: unknown): Error {
    const e = err as { status?: number; code?: string; message?: string } | null;
    if (
      e &&
      e.status === 404 &&
      (e.code === "not_found" || (!e.code && /not found|暂未启用(?:伙伴|茶会)接口/i.test(String(e.message ?? ""))))
    ) {
      return new Error("你当前连接的中继版本暂不支持跨中继联邦，请升级中继至最新版后再试。");
    }
    return err instanceof Error ? err : new Error(String(err));
  }

  async createInvite(
    kind: TeaInviteKind,
    roomId?: string,
    ttlMs: number = TEA_INVITE_TTL_MS,
  ): Promise<{ invite: TeaInviteCreated; url: string; handshakeKey: string }> {
    if (!this.keys) await this.init();
    const handshakeKey = generateTeaInviteHandshakeKey();
    const handshakeMac = computeTeaInviteHandshakeMac(handshakeKey, {
      identityId: this.keys!.identityId,
      signPublicKey: this.keys!.signPublicKey,
      dhPublicKey: this.keys!.dhPublicKey,
      kind,
      roomId,
    });

    let hubAuthBody: Record<string, unknown> = {};
    if (!this.isDemo) {
      const localInfo = await this.getFederationLocalInfo(true);
      if (localInfo?.isLocalOrPrivate && localInfo.federationHubUrl) {
        const timestampMs = Date.now();
        const nonce = generateTeaFederationNonce();
        const hubInviteProof = signTeaFederationHubInviteProof({
          signPrivateKey: this.keys!.signPrivateKey,
          creatorIdentityId: this.keys!.identityId,
          kind,
          roomId,
          handshakeMac,
          ttlMs,
          timestampMs,
          nonce,
        });
        const delegationCert = signTeaFederationDelegation({
          identityId: this.keys!.identityId,
          signPublicKey: this.keys!.signPublicKey,
          signPrivateKey: this.keys!.signPrivateKey,
          relayFedSignPublicKey: localInfo.federationSignPublicKey,
          homeRelayUrl: "",
          issuedAt: timestampMs,
        });
        hubAuthBody = {
          hubInviteProof,
          delegationCert,
          timestampMs,
          nonce,
        };
      }
    }

    const invite = await this.transport.request<TeaInviteCreated>("/v1/tea/invites", {
      method: "POST",
      body: {
        kind,
        ...(roomId ? { roomId } : {}),
        ttlMs,
        handshakeMac,
        ...hubAuthBody,
      },
    });
    const effectiveBase = invite.hubRelayUrl || this.universalInviteBaseUrl;
    const url = effectiveBase
      ? buildTeaUniversalInviteUrl(effectiveBase, invite.token, handshakeKey)
      : buildTeaInviteUrl(invite.token, handshakeKey, this.webOrigin);
    return { invite, url, handshakeKey };
  }

  async previewInvite(linkOrToken: string): Promise<{
    preview: TeaInvitePreview;
    pairwiseFingerprint: string;
    handshakeKey: string;
  }> {
    if (!this.keys) await this.init();
    const parsed = parseTeaInviteLinkWithRelay(linkOrToken);
    if (!parsed) throw new Error("邀请链接格式无效");
    if (!parsed.handshakeKey) {
      throw new Error("邀请链接缺少端到端握手密钥（#k=），已拒绝连接");
    }

    const crossRelay = await this.isCrossRelayInviteTarget(parsed.relayBaseUrl);
    let preview: TeaInvitePreview;
    if (crossRelay) {
      if (this.isDemo) {
        throw new Error(
          "当前处于本地演示模式，无法连接远程中继邀请。请先连接或部署自己的 Atmamis 中继后再添加好友。",
        );
      }
      try {
        preview = await this.transport.request<TeaInvitePreview>("/v1/tea/invites/remote-preview", {
          method: "POST",
          body: {
            remoteRelayUrl: parsed.relayBaseUrl,
            token: parsed.token,
          },
        });
      } catch (err) {
        throw this.mapOlderRelayFederationError(err);
      }
    } else {
      preview = await this.transport.request<TeaInvitePreview>(
        `/v1/tea/invites/${encodeURIComponent(parsed.token)}`,
      );
    }

    const macValid = verifyTeaInviteHandshakeMac(parsed.handshakeKey, preview.handshakeMac, {
      identityId: preview.creator.identityId,
      signPublicKey: preview.creator.signPublicKey,
      dhPublicKey: preview.creator.dhPublicKey,
      kind: preview.kind,
      roomId: preview.roomId,
    });
    if (!macValid) throw new Error("邀请链接安全校验失败：握手密钥无效或发起方公钥不匹配");
    if (preview.creator.identityId === this.keys!.identityId) throw new Error("这是你自己发起的邀请链接，无法添加自己为好友");
    const pairwiseFingerprint = computePairwiseSasFingerprint(this.keys!, preview.creator);
    return { preview, pairwiseFingerprint, handshakeKey: parsed.handshakeKey };
  }

  async acceptInvite(linkOrToken: string): Promise<{ room: TeaRoomSummary; peer: TeaPublicIdentity }> {
    if (!this.keys) await this.init();
    const parsed = parseTeaInviteLinkWithRelay(linkOrToken);
    if (!parsed) throw new Error("邀请链接格式无效");
    // Fail closed: authenticate creator public keys against `#k=` handshake secret BEFORE consuming.
    const verified = await this.previewInvite(linkOrToken);
    let crossRelay = await this.isCrossRelayInviteTarget(parsed.relayBaseUrl);
    if (crossRelay && !this.isDemo) {
      const localInfo = await this.getFederationLocalInfo();
      if (
        localInfo &&
        verified.preview.federationSignPublicKey &&
        verified.preview.federationSignPublicKey === localInfo.federationSignPublicKey
      ) {
        crossRelay = false;
      } else if (
        localInfo?.publicBaseUrl &&
        verified.preview.homeRelayUrl &&
        isSameTeaRelayBaseUrl(verified.preview.homeRelayUrl, localInfo.publicBaseUrl)
      ) {
        crossRelay = false;
      }
    }

    let resp: { room: TeaRoomSummary; peer: TeaPublicIdentity };
    if (crossRelay) {
      if (this.isDemo) {
        throw new Error(
          "当前处于本地演示模式，无法连接远程中继邀请。请先连接或部署自己的 Atmamis 中继后再添加好友。",
        );
      }
      const localInfo = await this.getFederationLocalInfo();
      if (!localInfo) {
        throw new Error("你当前连接的中继版本暂不支持跨中继联邦，请升级中继至最新版后再试。");
      }
      const timestampMs = Date.now();
      const nonce = generateTeaFederationNonce();
      const acceptorRelayUrl = localInfo.isLocalOrPrivate ? "" : localInfo.publicBaseUrl;
      const originRelayUrl = normalizeTeaRelayBaseUrl(verified.preview.homeRelayUrl ?? parsed.relayBaseUrl) ?? parsed.relayBaseUrl!;
      const acceptProof = signTeaFederationAcceptProof({
        signPrivateKey: this.keys!.signPrivateKey,
        token: parsed.token,
        originRelayUrl,
        acceptor: {
          identityId: this.keys!.identityId,
          signPublicKey: this.keys!.signPublicKey,
          dhPublicKey: this.keys!.dhPublicKey,
        },
        acceptorRelayUrl,
        timestampMs,
        nonce,
      });
      const delegationCert = signTeaFederationDelegation({
        identityId: this.keys!.identityId,
        signPublicKey: this.keys!.signPublicKey,
        signPrivateKey: this.keys!.signPrivateKey,
        relayFedSignPublicKey: localInfo.federationSignPublicKey,
        homeRelayUrl: acceptorRelayUrl,
        issuedAt: timestampMs,
      });
      try {
        resp = await this.transport.request<{ room: TeaRoomSummary; peer: TeaPublicIdentity }>(
          "/v1/tea/invites/remote-accept",
          {
            method: "POST",
            body: {
              remoteRelayUrl: parsed.relayBaseUrl,
              token: parsed.token,
              acceptProof,
              delegationCert,
              timestampMs,
              nonce,
            },
          },
        );
      } catch (err) {
        throw this.mapOlderRelayFederationError(err);
      }
    } else {
      resp = await this.transport.request<{ room: TeaRoomSummary; peer: TeaPublicIdentity }>(
        `/v1/tea/invites/${encodeURIComponent(parsed.token)}/accept`,
        { method: "POST" },
      );
    }

    if (
      resp.peer.identityId !== verified.preview.creator.identityId ||
      resp.peer.signPublicKey !== verified.preview.creator.signPublicKey ||
      resp.peer.dhPublicKey !== verified.preview.creator.dhPublicKey ||
      (verified.preview.kind === "group" && verified.preview.roomId && resp.room.id !== verified.preview.roomId)
    ) {
      throw new Error("中继返回的好友身份与已核验邀请不匹配，已中止加入");
    }
    this.rooms.set(resp.room.id, resp.room);
    await this.syncAll();
    // If joining a group, publish our initial sender key wrap for all members immediately.
    const latestRoom = this.rooms.get(resp.room.id) ?? resp.room;
    if (latestRoom.kind === "group") {
      await this.ensureOwnGroupSenderKey(latestRoom);
    }
    this.emit();
    return { room: this.rooms.get(resp.room.id) ?? latestRoom, peer: resp.peer };
  }

  async revokeInvite(token: string): Promise<void> {
    if (!this.keys) await this.init();
    await this.transport.request<{ ok: true }>(`/v1/tea/invites/${encodeURIComponent(token)}`, {
      method: "DELETE",
    });
  }

  async handleServerFrame(frame: TeaIncomingServerFrame): Promise<boolean> {
    if (frame.type === "tea_event" && frame.event?.kind === "identity_reset") {
      if (frame.event.accountId !== this.accountId || frame.event.byDeviceId === this.deviceId) return true;
      this.clearLocalIdentityState();
      const resetEpoch = this.stateEpoch;
      this.vaultLocked = true;
      this.emit();
      await this.enqueueStorageRemove(resetEpoch);
      return true;
    }
    if (frame.type === "tea_event" && frame.event?.kind === "vault_updated") {
      if (frame.event.accountId !== this.accountId || frame.event.byDeviceId === this.deviceId) return true;
      if (!this.ready && !this.initializing) void this.init({ allowSilentEmptyShellHeal: false }).catch(() => {});
      return true;
    }
    if (frame.type === "tea_event" && frame.event?.kind === "device_key_grant_fulfilled") {
      const session = this.activePendingGrant;
      if (session && session.requestId === frame.event.requestId) {
        if (session.resolveWsWaiter) {
          session.resolveWsWaiter(frame.event.envelope);
        } else {
          void this.completeDeferredDeviceGrant(frame.event.envelope, true).catch(() => {});
        }
      }
      return true;
    }
    if (frame.type === "tea_event" && frame.event?.kind === "device_key_grant_requested") {
      if (this.ready && this.keys && !this.isDemo) {
        void fulfillSingleDeviceGrant({
          transport: this.transport, accountId: this.accountId, deviceId: this.deviceId,
          granterKeys: this.keys, vaultSyncKey: this.pairSecret, grant: frame.event.grant,
          inFlight: this.fulfillingGrantIds,
        }).catch(() => {});
      }
      return true;
    }
    if (!this.ready || !this.keys) return false;
    if (frame.type === "tea_message" && frame.message) {
      const prevWatermark = this.lastSeqByRoom.get(frame.message.roomId) ?? 0;
      await this.ingestEncryptedEnvelope(frame.message, { isLivePush: true, isCatchUp: false });
      this.emit();
      if (frame.message.roomSeq > prevWatermark + 1) {
        void this.catchUpRoom(frame.message.roomId).catch(() => {});
      }
      return true;
    }
    if (frame.type === "tea_room_update") {
      await this.syncAll();
      if ((frame.reason === "member_left" || frame.reason === "member_joined") && frame.roomId) {
        // Invalidate cached recipient set so our next outgoing message rotates to a fresh keyEpoch
        // without causing sibling-device concurrent epoch overwrite races.
        this.ownGroupKeys.delete(frame.roomId);
      }
      return true;
    }
    if (frame.type === "tea_event") {
      if (frame.event?.kind === "peer_removed") {
        const removedPeerId = frame.event.peerIdentityId;
        const dmRoomId = frame.event.roomId || (this.identity ? deterministicTeaDmRoomId(this.identity.identityId, removedPeerId) : null);
        this.peers = this.peers.filter((p) => p.peerIdentityId !== removedPeerId);
        const targetRoom = dmRoomId ? this.rooms.get(dmRoomId) : undefined;
        if (dmRoomId && (!targetRoom || targetRoom.kind === "dm")) {
          this.rooms.delete(dmRoomId); this.messagesByRoom.delete(dmRoomId); this.msgIdsByRoom.delete(dmRoomId);
          this.lastSeqByRoom.delete(dmRoomId); this.unreadByRoom.delete(dmRoomId);
          if (this.activeRoomId === dmRoomId) this.activeRoomId = null;
        }
        await this.syncAll();
        return true;
      }
      if (frame.event?.kind === "peer_updated" || frame.event?.kind === "invite_consumed" || frame.event?.kind === "profile_updated") {
        await this.syncAll();
      }
      return true;
    }
    return false;
  }

  computePeerFingerprint(peer: { signPublicKey: string; dhPublicKey: string }): string {
    return this.keys ? computePairwiseSasFingerprint(this.keys, peer) : "";
  }
}

// ============================================================================
// Demo / Local Zero-Knowledge Transport (for demo://local interactive verification)
// Uses REAL X25519 + Ed25519 + AES-256-GCM cryptography in-memory!
// ============================================================================

interface DemoPeerActor {
  keys: TeaIdentityKeys;
  displayName: string;
  avatarId: string;
  status: string;
  /** The demo peer's own personal status line (mirrors what a real peer authors on its device). */
  statusText: string;
  specialties: readonly string[];
  bio: string;
  pinned: boolean;
  replies: readonly string[];
}

export interface DemoTeaTransportHandle {
  transport: TeaTransport;
  /** Generates a real 15-min incoming invite from demo peer 星野 · 团子 so UI can preview & accept it live. */
  createIncomingDemoInvite(): Promise<{ token: string; url: string; peerName: string }>;
  /** Subscribe to live pushed frames (mimicking Relay WS push). */
  onFrame(listener: (frame: TeaIncomingServerFrame) => void): () => void;
}

export function createDemoTeaTransport(ownerDeviceId = "demo-local"): DemoTeaTransportHandle {
  const listeners = new Set<(frame: TeaIncomingServerFrame) => void>();
  const push = (frame: TeaIncomingServerFrame) => {
    for (const fn of listeners) fn(frame);
  };

  let selfIdentity: TeaPublicIdentity | null = null;
  let selfVault: TeaDeviceVaultRecord | null = null;

  const demoPeers: DemoPeerActor[] = [
    {
      keys: generateTeaIdentityKeys(),
      displayName: "林溪 · 小狐",
      avatarId: "fox-architect",
      status: "协同中",
      statusText: "在线 · 专注开发中",
      specialties: ["架构设计", "部署排查"],
      bio: "擅长后端架构、部署联调与问题排查",
      pinned: true,
      replies: [
        "收到，我这边同步更新今日清单，有需要随时叫我。",
        "好的，已经记下了，等会我把整理好的结论发你。",
      ],
    },
    {
      keys: generateTeaIdentityKeys(), displayName: "知夏 · 柴柴", avatarId: "shiba-dev",
      status: "在线", statusText: "空闲可聊", specialties: ["前端与交互", "多端体验"],
      bio: "擅长前端界面、交互细节与多端适配", pinned: true,
      replies: ["收到！桌面端和手机端这边都已经同步看到了。", "我把新的页面方案放进群聊里大家一起看。"],
    },
    {
      keys: generateTeaIdentityKeys(), displayName: "南山 · 咕咕", avatarId: "panda-ops",
      status: "待机", statusText: "忙碌 · 稍后回复", specialties: ["测试压测", "发版巡检"],
      bio: "擅长回归测试、发布巡检与性能排查", pinned: true,
      replies: ["收到，晚点回来接着对一下多端压测结果。"],
    },
  ];

  const incomingDemoPeer: DemoPeerActor = {
    keys: generateTeaIdentityKeys(), displayName: "星野 · 团子", avatarId: "kuro-cat",
    status: "刚刚加入伙伴", statusText: "刚刚加入伙伴", specialties: ["设计评审", "日常效率"],
    bio: "喜欢整理灵感、梳理节奏和一起聊产品体验", pinned: false,
    replies: ["你好！我刚通过你的邀请链接加上你啦，以后可以直接在这里找我和我的小羊。"],
  };

  const peersById = new Map<string, TeaPeerView>();
  const actorsById = new Map<string, DemoPeerActor>();
  const rooms = new Map<string, TeaRoomSummary>();
  const messagesByRoom = new Map<string, TeaEncryptedMessageEnvelope[]>();
  const invites = new Map<string, {
    token: string; kind: TeaInviteKind; roomId?: string; roomTitle?: string; handshakeMac: string;
    creator: TeaPublicIdentity; creatorActor?: DemoPeerActor; createdAt: number; expiresAt: number; consumedAt: number | null;
  }>();
  let seeded = false;
  let replyCounter = 0;

  const toPublicIdentity = (actor: DemoPeerActor, ts: number): TeaPublicIdentity => ({
    identityId: actor.keys.identityId, accountId: "demo-peer", displayName: actor.displayName,
    avatarId: actor.avatarId, statusText: actor.statusText, specialties: [...actor.specialties],
    bio: actor.bio, signPublicKey: actor.keys.signPublicKey, dhPublicKey: actor.keys.dhPublicKey,
    fingerprint: actor.keys.fingerprint, createdAt: ts, updatedAt: ts,
  });

  const seedDemoRooms = async (owner: TeaPublicIdentity) => {
    if (seeded) return;
    seeded = true;
    const now = Date.now();
    for (const actor of demoPeers) {
      actorsById.set(actor.keys.identityId, actor);
      peersById.set(actor.keys.identityId, {
        peerIdentityId: actor.keys.identityId, displayName: actor.displayName, avatarId: actor.avatarId,
        statusText: actor.statusText, specialties: [...actor.specialties], bio: actor.bio,
        signPublicKey: actor.keys.signPublicKey, dhPublicKey: actor.keys.dhPublicKey,
        fingerprint: actor.keys.fingerprint, pinned: actor.pinned, status: actor.status,
        createdAt: now - 3_600_000, updatedAt: now - 120_000,
      });

      const dmId = deterministicTeaDmRoomId(owner.identityId, actor.keys.identityId);
      const dmRoom: TeaRoomSummary = {
        id: dmId, kind: "dm", title: actor.displayName, createdBy: owner.identityId,
        lastSeq: 1, createdAt: now - 3_600_000, updatedAt: now - 60_000,
        members: [
          {
            identityId: owner.identityId, displayName: owner.displayName, avatarId: owner.avatarId,
            signPublicKey: owner.signPublicKey, dhPublicKey: owner.dhPublicKey, fingerprint: owner.fingerprint,
            role: "owner", joinedAt: now - 3_600_000, leftAt: null, keyEpoch: 0,
          },
          {
            identityId: actor.keys.identityId, displayName: actor.displayName, avatarId: actor.avatarId,
            signPublicKey: actor.keys.signPublicKey, dhPublicKey: actor.keys.dhPublicKey, fingerprint: actor.keys.fingerprint,
            role: "member", joinedAt: now - 3_600_000, leftAt: null, keyEpoch: 0,
          },
        ],
      };
      rooms.set(dmId, dmRoom);

      const greeting = actor.displayName.startsWith("林溪")
        ? "伙伴已经连好了，遇到部署或架构问题随时在这里找我或我的小羊聊聊。"
        : actor.displayName.startsWith("知夏")
          ? "手机端和桌面端这边都已同步，有新页面想法随时丢过来。"
          : "晚点在周末研发群聊里一起过一下发版清单。";
      const msgId = generateTeaMessageId();
      const enc = await encryptTeaDmMessage({
        roomId: dmId, msgId, senderKeys: actor.keys,
        senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
        peerDhPublicKey: owner.dhPublicKey, plaintext: greeting,
      });
      messagesByRoom.set(dmId, [{
        roomId: dmId, roomSeq: 1, msgId, senderIdentityId: actor.keys.identityId,
        senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
        kind: "dm", keyEpoch: 0, ...enc, createdAt: now - 60_000, expiresAt: now + 7 * 86_400_000,
      }]);
    }

    // Seed one E2EE Group room ("周末研发伙伴群") with real Sender Keys!
    const grpId = "grp_demo_weekend_tea";
    const fox = demoPeers[0]!;
    const shiba = demoPeers[1]!;
    const foxSk = generateGroupSenderKey();
    const foxWrapForOwner = await wrapGroupSenderKey({
      roomId: grpId,
      keyEpoch: 1,
      senderKeys: fox.keys,
      recipientIdentityId: owner.identityId,
      recipientDhPublicKey: owner.dhPublicKey,
      senderKeyBytes: foxSk,
    });
    const grpRoom: TeaRoomSummary = {
      id: grpId,
      kind: "group",
      title: "周末研发伙伴群",
      createdBy: owner.identityId,
      lastSeq: 1,
      createdAt: now - 1_800_000,
      updatedAt: now - 30_000,
      members: [
        {
          identityId: owner.identityId,
          displayName: owner.displayName,
          avatarId: owner.avatarId,
          signPublicKey: owner.signPublicKey,
          dhPublicKey: owner.dhPublicKey,
          fingerprint: owner.fingerprint,
          role: "owner",
          joinedAt: now - 1_800_000,
          leftAt: null,
          keyEpoch: 0,
        },
        {
          identityId: fox.keys.identityId,
          displayName: fox.displayName,
          avatarId: fox.avatarId,
          signPublicKey: fox.keys.signPublicKey,
          dhPublicKey: fox.keys.dhPublicKey,
          fingerprint: fox.keys.fingerprint,
          role: "member",
          joinedAt: now - 1_800_000,
          leftAt: null,
          keyEpoch: 1,
          senderKeyWraps: [
            {
              keyEpoch: 1,
              wrap: foxWrapForOwner,
              recipientIdentityIds: [owner.identityId, fox.keys.identityId, shiba.keys.identityId].sort(),
            },
          ],
        },
        {
          identityId: shiba.keys.identityId,
          displayName: shiba.displayName,
          avatarId: shiba.avatarId,
          signPublicKey: shiba.keys.signPublicKey,
          dhPublicKey: shiba.keys.dhPublicKey,
          fingerprint: shiba.keys.fingerprint,
          role: "member",
          joinedAt: now - 1_800_000,
          leftAt: null,
          keyEpoch: 0,
        },
      ],
    };
    rooms.set(grpId, grpRoom);

    const grpMsgId = generateTeaMessageId();
    const grpEnc = await encryptTeaGroupMessage({
      roomId: grpId,
      keyEpoch: 1,
      msgId: grpMsgId,
      senderKeys: fox.keys,
      senderDeviceId: `demo-dev-${fox.keys.identityId.slice(4, 10)}`,
      senderKeyBytes: foxSk,
      plaintext: "欢迎来到周末研发伙伴群！大家可以在这里同步进展、互相交流想法。",
    });
    messagesByRoom.set(grpId, [
      {
        roomId: grpId,
        roomSeq: 1,
        msgId: grpMsgId,
        senderIdentityId: fox.keys.identityId,
        senderDeviceId: `demo-dev-${fox.keys.identityId.slice(4, 10)}`,
        kind: "group",
        keyEpoch: 1,
        ...grpEnc,
        createdAt: now - 30_000,
        expiresAt: now + 7 * 86_400_000,
      },
    ]);
  };

  const transport: TeaTransport = {
    isDemo: true,
    async request<T>(path: string, opts?: TeaTransportRequestOptions): Promise<T> {
      const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
      const body = (opts?.body ?? {}) as Record<string, unknown>;
      const now = Date.now();

      if (path.startsWith("/v1/tea/vault") && method === "GET") {
        let messageCount = 0;
        for (const list of messagesByRoom.values()) messageCount += list.length;
        const peerCount = peersById.size;
        const roomCount = rooms.size;
        let groupCount = 0;
        for (const r of rooms.values()) {
          if (r.kind === "group") groupCount += 1;
        }
        return {
          vault: selfVault,
          identity: selfIdentity,
          hasSocialData: peerCount > 0 || roomCount > 0 || messageCount > 0,
          peerCount,
          roomCount,
          groupCount,
          messageCount,
          boundDeviceNames: selfIdentity ? [ownerDeviceId] : [],
        } as T;
      }
      if (path === "/v1/tea/identity/reset" && method === "POST") {
        if (body.confirmReset !== true) {
          throw Object.assign(new Error("重置伙伴身份必须显式确认 confirmReset: true"), {
            status: 400,
            code: "confirm_reset_required",
          });
        }
        const clearedMessages = [...messagesByRoom.values()].reduce((sum, list) => sum + list.length, 0);
        const cleared = {
          identities: selfIdentity ? 1 : 0,
          vaults: selfVault ? 1 : 0,
          bindings: selfIdentity ? 1 : 0,
          peers: peersById.size,
          rooms: rooms.size,
          roomMembers: [...rooms.values()].reduce((sum, r) => sum + r.members.length, 0),
          messages: clearedMessages,
          invites: invites.size,
          consults: 0,
        };
        selfIdentity = null;
        selfVault = null;
        peersById.clear();
        rooms.clear();
        messagesByRoom.clear();
        invites.clear();
        seeded = true;
        return {
          ok: true,
          accountId: String(body.accountId ?? TEA_DEFAULT_ACCOUNT_ID),
          cleared,
        } as T;
      }
      if (path === "/v1/tea/vault" && method === "PUT") {
        selfVault = {
          accountId: String(body.accountId ?? TEA_DEFAULT_ACCOUNT_ID),
          identityId: String(body.identityId),
          version: Number(body.version ?? 1),
          salt: String(body.salt),
          iv: String(body.iv),
          ciphertext: String(body.ciphertext),
          aad: String(body.aad),
          ...(body.kdf === "pbkdf2-sha256" ? { kdf: "pbkdf2-sha256" as const } : {}),
          ...(typeof body.kdfIterations === "number" ? { kdfIterations: body.kdfIterations } : {}),
          updatedAt: now,
        };
        return { vault: selfVault } as T;
      }
      if (path === "/v1/tea/identity" && method === "POST") {
        const signPublicKey = String(body.signPublicKey);
        const dhPublicKey = String(body.dhPublicKey);
        const derivedId = deriveTeaIdentityId(signPublicKey, dhPublicKey);
        const previous = selfIdentity?.identityId === derivedId ? selfIdentity : null;
        const nextAvatar = typeof body.avatarId === "string" ? body.avatarId : previous?.avatarId;
        const nextStatus =
          body.statusText !== undefined ? normalizeTeaStatusText(body.statusText) : (previous?.statusText ?? "");
        const nextSpecialties =
          body.specialties !== undefined
            ? (normalizeTeaSpecialties(body.specialties) ?? [])
            : (previous?.specialties ?? []);
        const nextBio =
          body.bio !== undefined ? normalizeTeaBio(body.bio) : (previous?.bio ?? "");
        selfIdentity = {
          identityId: derivedId,
          accountId: String(body.accountId ?? TEA_DEFAULT_ACCOUNT_ID),
          displayName:
            normalizeTeaTitle(body.displayName) || previous?.displayName || TEA_FALLBACK_DISPLAY_NAME,
          ...(nextAvatar ? { avatarId: nextAvatar } : {}),
          ...(nextStatus ? { statusText: nextStatus } : {}),
          ...(nextSpecialties.length > 0 ? { specialties: nextSpecialties } : {}),
          ...(nextBio ? { bio: nextBio } : {}),
          signPublicKey,
          dhPublicKey,
          fingerprint: computeTeaFingerprint(signPublicKey, dhPublicKey),
          createdAt: selfIdentity?.createdAt ?? now,
          updatedAt: now,
        };
        await seedDemoRooms(selfIdentity);
        return { identity: selfIdentity, vault: selfVault } as T;
      }
      if (path === "/v1/tea/identity" && method === "PATCH") {
        if (!selfIdentity) throw new Error("未初始化身份");
        const patch = normalizeTeaProfilePatch(body);
        if (!patch) throw new Error("请填写有效的显示名称、个人状态或内置头像");
        const nextStatus = patch.statusText !== undefined ? patch.statusText : (selfIdentity.statusText ?? "");
        const nextSpecialties =
          patch.specialties !== undefined ? patch.specialties : (selfIdentity.specialties ?? []);
        const nextBio = patch.bio !== undefined ? patch.bio : (selfIdentity.bio ?? "");
        const { statusText: _prevStatus, specialties: _prevSpecs, bio: _prevBio, ...rest } = selfIdentity;
        void _prevStatus;
        void _prevSpecs;
        void _prevBio;
        selfIdentity = {
          ...rest,
          ...(patch.displayName ? { displayName: patch.displayName } : {}),
          ...(patch.avatarId ? { avatarId: patch.avatarId } : {}),
          ...(nextStatus ? { statusText: nextStatus } : {}),
          ...(nextSpecialties.length > 0 ? { specialties: nextSpecialties } : {}),
          ...(nextBio ? { bio: nextBio } : {}),
          updatedAt: now,
        };
        const me = selfIdentity;
        for (const room of rooms.values()) {
          room.members = room.members.map((m) =>
            m.identityId === me.identityId ? { ...m, displayName: me.displayName, avatarId: me.avatarId } : m,
          );
        }
        return { identity: selfIdentity } as T;
      }
      if (path === "/v1/tea/bootstrap" && method === "GET") {
        return {
          identity: selfIdentity,
          peers: [...peersById.values()],
          rooms: [...rooms.values()].sort((a, b) => b.updatedAt - a.updatedAt),
        } as T;
      }
      if (path === "/v1/tea/rooms" && method === "POST") {
        if (!selfIdentity) throw new Error("未初始化身份");
        const title = normalizeTeaTitle(body.title, "新建群聊");
        const memberIds = Array.isArray(body.memberIdentityIds) ? (body.memberIdentityIds as string[]) : [];
        const roomId = `grp_${generateTeaMessageId().slice(3)}`;
        const members: TeaRoomMemberView[] = [
          {
            identityId: selfIdentity.identityId,
            displayName: selfIdentity.displayName,
            avatarId: selfIdentity.avatarId,
            signPublicKey: selfIdentity.signPublicKey,
            dhPublicKey: selfIdentity.dhPublicKey,
            fingerprint: selfIdentity.fingerprint,
            role: "owner",
            joinedAt: now,
            leftAt: null,
            keyEpoch: 0,
          },
        ];
        for (const pid of memberIds) {
          const p = peersById.get(pid);
          if (!p) continue;
          members.push({
            identityId: p.peerIdentityId,
            displayName: p.displayName,
            avatarId: p.avatarId,
            signPublicKey: p.signPublicKey,
            dhPublicKey: p.dhPublicKey,
            fingerprint: p.fingerprint,
            role: "member",
            joinedAt: now,
            leftAt: null,
            keyEpoch: 0,
          });
        }
        const room: TeaRoomSummary = {
          id: roomId,
          kind: "group",
          title,
          createdBy: selfIdentity.identityId,
          lastSeq: 0,
          createdAt: now,
          updatedAt: now,
          members,
        };
        rooms.set(roomId, room);
        messagesByRoom.set(roomId, []);
        return { room } as T;
      }
      const skMatch = /^\/v1\/tea\/rooms\/([^/]+)\/sender-keys$/.exec(path);
      if (skMatch && method === "POST") {
        const roomId = decodeURIComponent(skMatch[1]!);
        const room = rooms.get(roomId);
        if (!room || !selfIdentity) throw new Error("房间不存在");
        const keyEpoch = Number(body.keyEpoch ?? 1);
        const wraps = Array.isArray(body.wraps) ? (body.wraps as TeaSenderKeyWrapEnvelope[]) : [];
        const recipientIdentityIds = [...new Set(wraps.map((w) => w.recipientIdentityId))].sort();
        const ownWrap = wraps.find((w) => w.recipientIdentityId === selfIdentity!.identityId);
        const updatedMembers = room.members.map((m) =>
          m.identityId === selfIdentity!.identityId
            ? {
                ...m,
                keyEpoch,
                senderKeyWraps: ownWrap
                  ? [
                      ...(m.senderKeyWraps ?? []).filter((w) => w.keyEpoch !== keyEpoch),
                      { keyEpoch, wrap: ownWrap, recipientIdentityIds },
                    ]
                  : m.senderKeyWraps,
              }
            : m,
        );
        const updated = { ...room, members: updatedMembers, updatedAt: now };
        rooms.set(roomId, updated);
        return { room: updated } as T;
      }
      const leaveMatch = /^\/v1\/tea\/rooms\/([^/]+)\/leave$/.exec(path);
      if (leaveMatch && method === "POST") {
        const roomId = decodeURIComponent(leaveMatch[1]!);
        rooms.delete(roomId);
        messagesByRoom.delete(roomId);
        return { ok: true } as T;
      }
      const msgMatch = /^\/v1\/tea\/rooms\/([^/?]+)\/messages(?:\?(.*))?$/.exec(path);
      if (msgMatch) {
        const roomId = decodeURIComponent(msgMatch[1]!);
        const room = rooms.get(roomId);
        if (!room || !selfIdentity) throw new Error("房间不存在");
        const list = messagesByRoom.get(roomId) ?? [];
        if (method === "GET") {
          const qs = new URLSearchParams(msgMatch[2] ?? "");
          const sinceSeq = Number(qs.get("sinceSeq") ?? "0") || 0;
          const limit = Math.min(Number(qs.get("limit") ?? TEA_DEFAULT_CATCHUP_LIMIT), 500);
          const filtered = list.filter((m) => m.roomSeq > sinceSeq);
          const page = filtered.slice(0, limit);
          return {
            roomId,
            messages: page,
            lastSeq: room.lastSeq,
            hasMore: filtered.length > page.length,
          } as T;
        }
        if (method === "POST") {
          const msgKind = (body.kind as "dm" | "group" | "sender_key_dist") ?? room.kind;
          const kindMatches =
            (room.kind === "dm" && msgKind === "dm") ||
            (room.kind === "group" && (msgKind === "group" || msgKind === "sender_key_dist"));
          if (!kindMatches) {
            throw Object.assign(new Error("消息加密类型与房间类型不匹配"), { status: 400, code: "kind_mismatch" });
          }
          const msgId = String(body.msgId);
          const dup = list.find((m) => m.msgId === msgId);
          if (dup) {
            if (dup.senderIdentityId !== selfIdentity.identityId) {
              throw Object.assign(new Error("msgId 已被其他成员占用"), { status: 409, code: "msg_id_conflict" });
            }
            return { message: dup, deduplicated: true } as T;
          }
          const nextSeq = room.lastSeq + 1;
          const env: TeaEncryptedMessageEnvelope = {
            roomId,
            roomSeq: nextSeq,
            msgId,
            senderIdentityId: selfIdentity.identityId,
            senderDeviceId: ownerDeviceId,
            kind: msgKind,
            keyEpoch: Number(body.keyEpoch ?? 0),
            nonce: String(body.nonce),
            ciphertext: String(body.ciphertext),
            signature: String(body.signature),
            aad: String(body.aad),
            createdAt: now,
            expiresAt: now + 7 * 86_400_000,
          };
          list.push(env);
          messagesByRoom.set(roomId, list);
          rooms.set(roomId, { ...room, lastSeq: nextSeq, updatedAt: now });

          // Schedule a real E2EE reply from a demo peer so interactive verification sees live encrypted round-trip!
          const otherMember = room.members.find((m) => m.identityId !== selfIdentity!.identityId && m.leftAt === null);
          const actor = otherMember ? actorsById.get(otherMember.identityId) : undefined;
          if (actor && selfIdentity) {
            const ownerSnapshot = selfIdentity;
            const replyText = actor.replies[replyCounter++ % actor.replies.length]!;
            setTimeout(() => {
              void (async () => {
                const curRoom = rooms.get(roomId);
                if (!curRoom) return;
                const rMsgId = generateTeaMessageId();
                const rSeq = curRoom.lastSeq + 1;
                let rEnv: TeaEncryptedMessageEnvelope;
                if (curRoom.kind === "dm") {
                  const enc = await encryptTeaDmMessage({
                    roomId,
                    msgId: rMsgId,
                    senderKeys: actor.keys,
                    senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
                    peerDhPublicKey: ownerSnapshot.dhPublicKey,
                    plaintext: replyText,
                  });
                  rEnv = {
                    roomId,
                    roomSeq: rSeq,
                    msgId: rMsgId,
                    senderIdentityId: actor.keys.identityId,
                    senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
                    kind: "dm",
                    keyEpoch: 0,
                    ...enc,
                    createdAt: Date.now(),
                    expiresAt: Date.now() + 7 * 86_400_000,
                  };
                } else {
                  const sk = generateGroupSenderKey();
                  const nextEpoch =
                    Math.max(0, ...(curRoom.members.find((m) => m.identityId === actor.keys.identityId)?.senderKeyWraps?.map((w) => w.keyEpoch) ?? [0])) + 1;
                  const wrap = await wrapGroupSenderKey({
                    roomId,
                    keyEpoch: nextEpoch,
                    senderKeys: actor.keys,
                    recipientIdentityId: ownerSnapshot.identityId,
                    recipientDhPublicKey: ownerSnapshot.dhPublicKey,
                    senderKeyBytes: sk,
                  });
                  const updatedRoom: TeaRoomSummary = {
                    ...curRoom,
                    lastSeq: rSeq,
                    updatedAt: Date.now(),
                    members: curRoom.members.map((m) =>
                      m.identityId === actor.keys.identityId
                        ? {
                            ...m,
                            keyEpoch: nextEpoch,
                            senderKeyWraps: [
                              ...(m.senderKeyWraps ?? []),
                              {
                                keyEpoch: nextEpoch,
                                wrap,
                                recipientIdentityIds: curRoom.members
                                  .filter((mem) => mem.leftAt === null)
                                  .map((mem) => mem.identityId)
                                  .sort(),
                              },
                            ],
                          }
                        : m,
                    ),
                  };
                  rooms.set(roomId, updatedRoom);
                  const enc = await encryptTeaGroupMessage({
                    roomId,
                    keyEpoch: nextEpoch,
                    msgId: rMsgId,
                    senderKeys: actor.keys,
                    senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
                    senderKeyBytes: sk,
                    plaintext: replyText,
                  });
                  rEnv = {
                    roomId,
                    roomSeq: rSeq,
                    msgId: rMsgId,
                    senderIdentityId: actor.keys.identityId,
                    senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
                    kind: "group",
                    keyEpoch: nextEpoch,
                    ...enc,
                    createdAt: Date.now(),
                    expiresAt: Date.now() + 7 * 86_400_000,
                  };
                }
                const curList = messagesByRoom.get(roomId) ?? [];
                curList.push(rEnv);
                messagesByRoom.set(roomId, curList);
                if (curRoom.kind === "dm") {
                  rooms.set(roomId, { ...curRoom, lastSeq: rSeq, updatedAt: rEnv.createdAt });
                }
                push({ type: "tea_message", roomId, message: rEnv });
              })();
            }, 350);
          }
          return { message: env, deduplicated: false } as T;
        }
      }
      if (path === "/v1/tea/invites" && method === "POST") {
        if (!selfIdentity) throw new Error("未初始化身份");
        const kind = (body.kind === "group" ? "group" : "dm") as TeaInviteKind;
        const roomId = typeof body.roomId === "string" ? body.roomId : undefined;
        const roomTitle = roomId ? rooms.get(roomId)?.title : undefined;
        const handshakeMac = typeof body.handshakeMac === "string" ? body.handshakeMac : "";
        if (!handshakeMac) throw new Error("缺少有效的邀请握手校验码");
        const ttlMs = Math.min(Math.max(Number(body.ttlMs ?? TEA_INVITE_TTL_MS), 1_000), TEA_INVITE_TTL_MS);
        const token = `t_${generateTeaMessageId().slice(3)}`;
        invites.set(token, {
          token,
          kind,
          roomId,
          roomTitle,
          handshakeMac,
          creator: selfIdentity,
          createdAt: now,
          expiresAt: now + ttlMs,
          consumedAt: null,
        });
        return {
          token,
          kind,
          ...(roomId ? { roomId } : {}),
          ...(roomTitle ? { roomTitle } : {}),
          handshakeMac,
          createdAt: now,
          expiresAt: now + ttlMs,
          ttlMs,
          creator: selfIdentity,
        } as T;
      }
      const invAcceptMatch = /^\/v1\/tea\/invites\/([^/]+)\/accept$/.exec(path);
      if (invAcceptMatch && method === "POST") {
        const token = decodeURIComponent(invAcceptMatch[1]!);
        const rec = invites.get(token);
        if (!rec) throw new Error("未找到该邀请链接");
        if (rec.consumedAt !== null) throw new Error("该临时邀请链接已使用并作废");
        if (rec.expiresAt <= now) throw new Error("该临时邀请链接已过期");
        if (!selfIdentity) throw new Error("未初始化身份");
        rec.consumedAt = now;
        const actor = rec.creatorActor ?? incomingDemoPeer;
        actorsById.set(actor.keys.identityId, actor);
        const peerPub = toPublicIdentity(actor, now);
        peersById.set(actor.keys.identityId, {
          peerIdentityId: actor.keys.identityId, displayName: actor.displayName, avatarId: actor.avatarId,
          statusText: actor.statusText, specialties: [...actor.specialties], bio: actor.bio,
          signPublicKey: actor.keys.signPublicKey, dhPublicKey: actor.keys.dhPublicKey,
          fingerprint: actor.keys.fingerprint, pinned: false, status: "刚刚加入伙伴", createdAt: now, updatedAt: now,
        });
        const dmId = deterministicTeaDmRoomId(selfIdentity.identityId, actor.keys.identityId);
        let dmRoom = rooms.get(dmId);
        if (!dmRoom) {
          dmRoom = {
            id: dmId, kind: "dm", title: actor.displayName, createdBy: selfIdentity.identityId,
            lastSeq: 1, createdAt: now, updatedAt: now,
            members: [
              {
                identityId: selfIdentity.identityId, displayName: selfIdentity.displayName, avatarId: selfIdentity.avatarId,
                signPublicKey: selfIdentity.signPublicKey, dhPublicKey: selfIdentity.dhPublicKey,
                fingerprint: selfIdentity.fingerprint, role: "owner", joinedAt: now, leftAt: null, keyEpoch: 0,
              },
              {
                identityId: actor.keys.identityId, displayName: actor.displayName, avatarId: actor.avatarId,
                signPublicKey: actor.keys.signPublicKey, dhPublicKey: actor.keys.dhPublicKey,
                fingerprint: actor.keys.fingerprint, role: "member", joinedAt: now, leftAt: null, keyEpoch: 0,
              },
            ],
          };
          rooms.set(dmId, dmRoom);
          const msgId = generateTeaMessageId();
          const enc = await encryptTeaDmMessage({
            roomId: dmId, msgId, senderKeys: actor.keys,
            senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
            peerDhPublicKey: selfIdentity.dhPublicKey, plaintext: actor.replies[0]!,
          });
          messagesByRoom.set(dmId, [{
            roomId: dmId, roomSeq: 1, msgId, senderIdentityId: actor.keys.identityId,
            senderDeviceId: `demo-dev-${actor.keys.identityId.slice(4, 10)}`,
            kind: "dm", keyEpoch: 0, ...enc, createdAt: now, expiresAt: now + 7 * 86_400_000,
          }]);
        }
        return { room: dmRoom, peer: peerPub } as T;
      }
      const invMatch = /^\/v1\/tea\/invites\/([^/]+)$/.exec(path);
      if (invMatch) {
        const token = decodeURIComponent(invMatch[1]!);
        const rec = invites.get(token);
        if (method === "DELETE") {
          if (rec) rec.consumedAt = now;
          return { ok: true } as T;
        }
        if (!rec) throw new Error("未找到该邀请链接");
        if (rec.consumedAt !== null) throw new Error("该临时邀请链接已使用并作废");
        if (rec.expiresAt <= now) throw new Error("该临时邀请链接已过期");
        return {
          token: rec.token, kind: rec.kind,
          ...(rec.roomId ? { roomId: rec.roomId } : {}),
          ...(rec.roomTitle ? { roomTitle: rec.roomTitle } : {}),
          handshakeMac: rec.handshakeMac, createdAt: rec.createdAt, expiresAt: rec.expiresAt, creator: rec.creator,
        } as T;
      }
      const peerMatch = /^\/v1\/tea\/peers\/([^/]+)$/.exec(path);
      if (peerMatch && method === "PATCH") {
        const pid = decodeURIComponent(peerMatch[1]!);
        const p = peersById.get(pid);
        if (!p) throw new Error("未找到该好友");
        const next = { ...p, pinned: Boolean(body.pinned), updatedAt: now };
        peersById.set(pid, next);
        return { peer: next } as T;
      }
      if (peerMatch && method === "DELETE") {
        const pid = decodeURIComponent(peerMatch[1]!);
        if (!selfIdentity) throw new Error("未初始化身份");
        peersById.delete(pid);
        const dmId = deterministicTeaDmRoomId(selfIdentity.identityId, pid);
        rooms.delete(dmId);
        messagesByRoom.delete(dmId);
        return { ok: true, roomId: dmId } as T;
      }

      throw new Error(`Unsupported demo tea route: ${method} ${path}`);
    },
  };

  return {
    transport,
    async createIncomingDemoInvite() {
      const now = Date.now();
      const token = `t_${generateTeaMessageId().slice(3)}`;
      const creator = toPublicIdentity(incomingDemoPeer, now);
      const k = generateTeaInviteHandshakeKey();
      const handshakeMac = computeTeaInviteHandshakeMac(k, {
        identityId: creator.identityId, signPublicKey: creator.signPublicKey,
        dhPublicKey: creator.dhPublicKey, kind: "dm",
      });
      invites.set(token, {
        token, kind: "dm", handshakeMac, creator, creatorActor: incomingDemoPeer,
        createdAt: now, expiresAt: now + TEA_INVITE_TTL_MS, consumedAt: null,
      });
      return { token, url: buildTeaInviteUrl(token, k), peerName: incomingDemoPeer.displayName };
    },
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
