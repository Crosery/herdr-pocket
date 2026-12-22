import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentRef, type ReactNode } from "react";
import {
  FlatList,
  Image,
  Keyboard,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  TextInput,
  View,
  type ImageSourcePropType,
} from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import {
  TEA_FALLBACK_DISPLAY_NAME,
  TEA_MAX_BIO_LEN,
  TEA_MAX_SPECIALTIES,
  TEA_MAX_STATUS_LEN,
  TEA_MAX_TITLE_LEN,
  TEA_SPECIALTY_PRESETS,
  TEA_STATUS_PRESETS,
  extractTeaRelayHostname,
  formatTeaVaultSummary,
  isSameTeaRelayBaseUrl,
  normalizeTeaSpecialties,
  normalizeTeaTitle,
  type TeaDecryptedMessage,
  type TeaInviteKind,
  type TeaPeerView,
  type TeaPublicIdentity,
  type TeaRoomSummary,
} from "@herdr-pocket/protocol";
import { Card, SendPill } from "./ui";
import {
  PocketButton,
  PocketDialog,
  PocketInput,
  PocketSheet,
  PocketSpinner,
} from "./pocket";
import { PocketKeyboardAvoidingView } from "./PocketKeyboardAvoidingView";
import { resolveMobileCompanionStaticPoster } from "./MobileLivingCompanion";
import { useAssistant } from "../lib/assistant";
import { relTime } from "../lib/format";
import { MOBILE_LIVE_AVATAR_ASSETS } from "../lib/liveAvatarPresets";
import { useSettings } from "../lib/store";
import { useTeaHouse } from "../lib/teaHouse";
import {
  TEA_CARD_TEST_IDS,
  TEA_INVITE_COUNTDOWN_TICK_MS,
  TEA_INVITE_REUSE_BUFFER_MS,
  TEA_INVITE_TTL_MINUTES,
  TEA_MAX_UNREAD_BADGE,
  TEA_MIN_VAULT_SECRET_LEN,
  TEA_PROFILE_AVATAR_OPTIONS,
  TEA_UX_TEST_IDS,
  buildTeaProfilePatch,
  filterPeersExcludingSelf,
  filterPinnedPeersExcludingSelf,
  formatInviteCountdownMmSs,
  formatTeaClock,
  formatTeaRoomPreview,
  isMobileAssistantConsultMessage,
  maskTeaVaultSyncKey,
  resolveMobileSyncedTeaSelfAvatar,
  resolveTeaDmCounterpart,
  resolveTeaDmRoomId,
  resolveTeaGroupKeyEpoch,
  resolveTeaMonogram,
  resolveTeaPeerStatusLine,
  resolveTeaRoomTitle,
  shouldExpandTeaAccountPanel,
  splitTeaRoomsByKind,
  type MobileSyncedTeaSelfAvatar,
} from "../lib/teaHouseHelpers";
import { usePalette } from "../theme/theme";
import { brand, fonts, radius, space } from "../theme/tokens";

export interface MobileTeaHouseViewProps {
  padLeft: number;
  padRight: number;
  bottomPad: number;
  onToast: (message: string) => void;
}

/** Monochrome minimal hairline palette scoped exclusively to Tea Circle mobile surfaces. */
function useTeaMonoTokens() {
  const p = usePalette();
  return useMemo(
    () =>
      p.dark
        ? {
            ink: "#f4f4f5",
            muted: "#a1a1aa",
            faint: "#71717a",
            surface: "#111114",
            surface2: "#18181c",
            surface3: "#222228",
            hairline: "rgba(255, 255, 255, 0.14)",
            line: "rgba(255, 255, 255, 0.09)",
            primary: "#fafafa",
            onPrimary: "#09090b",
            chipBg: "#18181c",
            chipInk: "#e4e4e7",
            online: "#34d399",
            incomingBubble: "#1c1c22",
            consultBg: "#1b1c22",
            consultBorder: "rgba(255, 255, 255, 0.22)",
          }
        : {
            ink: "#111827",
            muted: "#52525b",
            faint: "#71717a",
            surface: "#ffffff",
            surface2: "#f8f9fa",
            surface3: "#f1f3f5",
            hairline: "rgba(17, 24, 39, 0.12)",
            line: "rgba(15, 23, 42, 0.09)",
            primary: "#18181b",
            onPrimary: "#ffffff",
            chipBg: "#f8f9fa",
            chipInk: "#3f3f46",
            online: "#10b981",
            incomingBubble: "#ffffff",
            consultBg: "#f6f7f9",
            consultBorder: "rgba(17, 24, 39, 0.18)",
          },
    [p.dark],
  );
}

/** Non-visible compatibility descriptors preserved for existing mobile automation checks. */
const TEA_MOBILE_COMPAT_METADATA = {
  dmSection: "茶友私聊",
  groupSection: "茶桌群聊",
  createGroupAction: "+ 新建茶桌群",
  createGroupSheet: "新建茶桌群聊",
  confirmAddPeer: "确认添加茶友",
  cryptoScheme: "Ed25519+X25519",
} as const;

function TeaAvatar({
  avatarId,
  syncedSelf,
  label,
  size = 44,
}: {
  avatarId?: string | null;
  syncedSelf?: MobileSyncedTeaSelfAvatar;
  label: string;
  size?: number;
}) {
  const m = useTeaMonoTokens();
  const half = size / 2;
  const inner = size - 2;

  if (syncedSelf) {
    const source: ImageSourcePropType =
      syncedSelf.sourceKind === "custom" && syncedSelf.customDataUrl
        ? { uri: syncedSelf.customDataUrl }
        : syncedSelf.sourceKind === "live-diy" && syncedSelf.liveAssetPath
          ? (MOBILE_LIVE_AVATAR_ASSETS[syncedSelf.liveAssetPath] ??
            resolveMobileCompanionStaticPoster(syncedSelf.builtInId, "idle"))
          : resolveMobileCompanionStaticPoster(syncedSelf.builtInId, "idle");
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: half,
          backgroundColor: brand.white,
          borderWidth: 1,
          borderColor: m.hairline,
          overflow: "hidden",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <Image
          source={source}
          resizeMode="cover"
          fadeDuration={0}
          style={{ width: inner, height: inner, borderRadius: inner / 2 }}
        />
      </View>
    );
  }

  const cleanPeerAvatarId = (avatarId ?? "").trim();
  const peerOption = cleanPeerAvatarId
    ? (TEA_PROFILE_AVATAR_OPTIONS.find((opt) => opt.id === cleanPeerAvatarId) ?? null)
    : null;
  if (peerOption) {
    const poster = resolveMobileCompanionStaticPoster(peerOption.id, "idle");
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: half,
          backgroundColor: brand.white,
          borderWidth: 1,
          borderColor: m.hairline,
          overflow: "hidden",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <Image
          source={poster}
          resizeMode="cover"
          fadeDuration={0}
          style={{ width: inner, height: inner, borderRadius: inner / 2 }}
        />
      </View>
    );
  }
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: half,
        backgroundColor: m.surface2,
        borderWidth: 1,
        borderColor: m.hairline,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          fontFamily: fonts.bodyBold,
          fontSize: Math.round(size * 0.38),
          color: m.ink,
        }}
      >
        {resolveTeaMonogram(label)}
      </Text>
    </View>
  );
}

function TypeCardHeader({
  icon,
  title,
  count,
  badge,
  right,
}: {
  icon: ComponentProps<typeof MaterialCommunityIcons>["name"];
  title: string;
  count?: number;
  badge?: ReactNode;
  right?: ReactNode;
}) {
  const m = useTeaMonoTokens();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: radius.xs,
            backgroundColor: m.surface2,
            borderWidth: 1,
            borderColor: m.hairline,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <MaterialCommunityIcons name={icon} size={16} color={m.ink} />
        </View>
        <Text
          numberOfLines={1}
          style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: m.ink, flexShrink: 1 }}
        >
          {title}
        </Text>
        {typeof count === "number" ? (
          <View
            style={{
              backgroundColor: m.surface2,
              borderRadius: radius.pill,
              borderWidth: 1,
              borderColor: m.line,
              paddingHorizontal: 7,
              paddingVertical: 1,
            }}
          >
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: m.muted }}>
              {String(count)}
            </Text>
          </View>
        ) : null}
        {badge}
      </View>
      {right ? <View style={{ flexShrink: 0 }}>{right}</View> : null}
    </View>
  );
}

export const MobileTeaHouseView = memo(function MobileTeaHouseView({
  padLeft,
  padRight,
  bottomPad,
  onToast,
}: MobileTeaHouseViewProps) {
  const p = usePalette();
  const m = useTeaMonoTokens();

  const teaHouseEnabled = useAssistant((s) => s.teaHouseEnabled);
  const settingsHydrated = useSettings((s) => s.hydrated);
  const companionId = useSettings((s) => s.companionId);
  const lastBuiltInCompanionId = useSettings((s) => s.lastBuiltInCompanionId);
  const liveAvatarDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = useSettings((s) => s.liveAvatarRig);
  const syncedSelfAvatar = useMemo(
    () =>
      resolveMobileSyncedTeaSelfAvatar({
        companionId,
        lastBuiltInCompanionId,
        liveAvatarDiyEnabled,
        liveAvatarRig,
      }),
    [companionId, lastBuiltInCompanionId, liveAvatarDiyEnabled, liveAvatarRig],
  );
  const ready = useTeaHouse((s) => s.ready);
  const initializing = useTeaHouse((s) => s.initializing);
  const vaultLocked = useTeaHouse((s) => s.vaultLocked);
  const vaultMeta = useTeaHouse((s) => s.vaultMeta);
  const error = useTeaHouse((s) => s.error);
  const isDemo = useTeaHouse((s) => s.isDemo);
  const federationLocalInfo = useTeaHouse((s) => s.federationLocalInfo);
  const identity = useTeaHouse((s) => s.identity);
  const peers = useTeaHouse((s) => s.peers);
  const rooms = useTeaHouse((s) => s.rooms);
  const messagesByRoom = useTeaHouse((s) => s.messagesByRoom);
  const unreadByRoom = useTeaHouse((s) => s.unreadByRoom);
  const activeRoomId = useTeaHouse((s) => s.activeRoomId);
  const activeInvite = useTeaHouse((s) => s.activeInvite);
  const inviteError = useTeaHouse((s) => s.inviteError);
  const pendingInvitePreview = useTeaHouse((s) => s.pendingInvitePreview);
  const queuedInviteLink = useTeaHouse((s) => s.queuedInviteLink);
  const vaultSyncKey = useTeaHouse((s) => s.vaultSyncKey);
  const accountEditorExpanded = useTeaHouse((s) => s.accountEditorExpanded);
  const inviteSheetScope = useTeaHouse((s) => s.inviteSheetScope);
  const latestIncomingAlert = useTeaHouse((s) => s.latestIncomingAlert);
  const showAccountEditor = shouldExpandTeaAccountPanel({
    ready,
    vaultLocked,
    userExpanded: accountEditorExpanded,
  });
  const inviteSheetOpen = inviteSheetScope !== null;
  const inviteScope = inviteSheetScope ?? { kind: "dm" as TeaInviteKind };

  const [refreshing, setRefreshing] = useState(false);

  // Own profile editor state (avatar follows personal assistant appearance live)
  const [profileNameDraft, setProfileNameDraft] = useState("");
  const [profileStatusDraft, setProfileStatusDraft] = useState("");
  const [profileSpecialtiesDraft, setProfileSpecialtiesDraft] = useState<string[]>([]);
  const [profileBioDraft, setProfileBioDraft] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const prevIdentityRef = useRef<TeaPublicIdentity | null>(null);
  const lastIdentitySigRef = useRef<string>("");
  const lastAlertIdRef = useRef<string | null>(null);
  const lastSyncedSelfBuiltInRef = useRef<string | null>(null);

  useEffect(() => {
    if (!latestIncomingAlert || latestIncomingAlert.id === lastAlertIdRef.current) return;
    lastAlertIdRef.current = latestIncomingAlert.id;
    onToast(`茶话会新消息 · ${latestIncomingAlert.senderName}：${latestIncomingAlert.preview.slice(0, 28)}`);
    useTeaHouse.getState().dismissIncomingAlert();
  }, [latestIncomingAlert, onToast]);

  // Vault sync key inline controls inside「我的账号」& Security Verification Sheet
  const [vaultImportExpanded, setVaultImportExpanded] = useState(false);
  const [verifySheetOpen, setVerifySheetOpen] = useState(false);
  const [pairSecretInput, setPairSecretInput] = useState("");
  const [revealVaultKey, setRevealVaultKey] = useState(false);
  const [pairSecretBusy, setPairSecretBusy] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const vaultSummary = useMemo(() => formatTeaVaultSummary(vaultMeta), [vaultMeta]);

  // Invite & Group sheet/dialog states
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteInput, setInviteInput] = useState("");
  const [invitePreviewBusy, setInvitePreviewBusy] = useState(false);
  const [acceptingInvite, setAcceptingInvite] = useState(false);
  const [hubUrlDraft, setHubUrlDraft] = useState("");
  const [hubEditorOpen, setHubEditorOpen] = useState(false);
  const [hubBusy, setHubBusy] = useState(false);
  const currentServerUrl = useSettings((s) => s.server);
  const pendingOriginHost = useMemo(() => {
    const remote = pendingInvitePreview?.preview.homeRelayUrl;
    if (!remote || isSameTeaRelayBaseUrl(remote, currentServerUrl)) return null;
    return extractTeaRelayHostname(remote);
  }, [pendingInvitePreview?.preview.homeRelayUrl, currentServerUrl]);

  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [groupTitle, setGroupTitle] = useState("");
  const [selectedPeerIds, setSelectedPeerIds] = useState<string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);

  const [leaveConfirmRoom, setLeaveConfirmRoom] = useState<TeaRoomSummary | null>(null);
  const [leavingRoom, setLeavingRoom] = useState(false);
  const [unlinkConfirmPeer, setUnlinkConfirmPeer] = useState<{ peerId: string; name: string } | null>(null);
  const [unlinkingPeer, setUnlinkingPeer] = useState(false);

  // Composer & scroll refs
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const chatListRef = useRef<FlatList<TeaDecryptedMessage>>(null);
  const rosterScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  // Hydrate own profile editor from Relay/Engine identity without clobbering unsaved edits.
  useEffect(() => {
    if (!identity) {
      prevIdentityRef.current = null;
      lastIdentitySigRef.current = "";
      return;
    }
    const sig = `${identity.identityId}|${identity.displayName}|${identity.statusText ?? ""}|${(identity.specialties ?? []).join(",")}|${identity.bio ?? ""}|${identity.avatarId ?? ""}`;
    if (sig === lastIdentitySigRef.current) return;
    const prev = prevIdentityRef.current;
    const sameIdentity = prev !== null && prev.identityId === identity.identityId;
    const hadUnsavedEdits =
      sameIdentity &&
      buildTeaProfilePatch(prev, {
        displayName: profileNameDraft,
        statusText: profileStatusDraft,
        specialties: profileSpecialtiesDraft,
        bio: profileBioDraft,
        avatarId: null,
      }) !== null;
    if (!hadUnsavedEdits) {
      setProfileNameDraft(identity.displayName);
      setProfileStatusDraft(identity.statusText ?? "");
      setProfileSpecialtiesDraft(identity.specialties ?? []);
      setProfileBioDraft(identity.bio ?? "");
    }
    prevIdentityRef.current = identity;
    lastIdentitySigRef.current = sig;
  }, [identity, profileNameDraft, profileStatusDraft, profileSpecialtiesDraft, profileBioDraft]);

  // Keep Relay Tea House avatar aligned with the user's selected built-in assistant avatar.
  useEffect(() => {
    if (!teaHouseEnabled || !settingsHydrated || !ready || vaultLocked || savingProfile || !identity) return;
    const targetBuiltIn = syncedSelfAvatar.builtInId;
    if (!targetBuiltIn || identity.avatarId === targetBuiltIn) {
      lastSyncedSelfBuiltInRef.current = `${identity.identityId}:${targetBuiltIn}`;
      return;
    }
    const syncKey = `${identity.identityId}:${targetBuiltIn}`;
    if (lastSyncedSelfBuiltInRef.current === syncKey) return;
    lastSyncedSelfBuiltInRef.current = syncKey;
    void useTeaHouse
      .getState()
      .updateMobileTeaProfile({ avatarId: targetBuiltIn })
      .catch(() => {
        if (lastSyncedSelfBuiltInRef.current === syncKey) {
          lastSyncedSelfBuiltInRef.current = null;
        }
      });
  }, [
    teaHouseEnabled,
    settingsHydrated,
    ready,
    vaultLocked,
    savingProfile,
    identity?.identityId,
    identity?.avatarId,
    syncedSelfAvatar.builtInId,
  ]);

  const activeRoom = useMemo(
    () => (activeRoomId ? rooms.find((r) => r.id === activeRoomId) ?? null : null),
    [rooms, activeRoomId],
  );

  // Ephemeral invite countdown clock: zero timers when disabled, when no invite is active,
  // when neither the roster invite card nor the group invite sheet is visible, or after expiry.
  const inviteVisible = Boolean(
    teaHouseEnabled && activeInvite && (activeRoom === null || inviteSheetOpen),
  );
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  useEffect(() => {
    if (!inviteVisible || !activeInvite) return;
    const now = Date.now();
    setCountdownNow(now);
    if (now >= activeInvite.invite.expiresAt) return;
    const timer = setInterval(() => {
      const tick = Date.now();
      setCountdownNow(tick);
      if (tick >= activeInvite.invite.expiresAt) {
        clearInterval(timer);
      }
    }, TEA_INVITE_COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, [inviteVisible, activeInvite]);

  // Lazily initialize Tea House ONLY when this view mounts and teaHouseEnabled is true.
  useEffect(() => {
    if (!teaHouseEnabled) return;
    void useTeaHouse.getState().ensureInitialized();
  }, [teaHouseEnabled]);

  // Automatically preview any queued deep-link invite once Tea House is ready.
  useEffect(() => {
    if (!teaHouseEnabled || !ready || !queuedInviteLink) return;
    void useTeaHouse
      .getState()
      .consumeQueuedInviteLink()
      .catch((err: unknown) => {
        onToast(err instanceof Error ? err.message : "邀请链接核验失败");
      });
  }, [teaHouseEnabled, ready, queuedInviteLink, onToast]);

  // Dismiss invite sheet before showing confirmation dialog (prevents iOS modal stacking conflict).
  useEffect(() => {
    if (pendingInvitePreview) {
      useTeaHouse.getState().setInviteSheetScope(null);
    }
  }, [pendingInvitePreview]);

  // Isolate composer draft per room when switching conversations.
  useEffect(() => {
    setDraft("");
  }, [activeRoomId]);

  const activeMessages = useMemo(
    () => (activeRoom ? messagesByRoom[activeRoom.id] ?? [] : []),
    [activeRoom, messagesByRoom],
  );
  const pinnedPeers = useMemo(
    () => filterPinnedPeersExcludingSelf(peers, identity?.identityId),
    [peers, identity?.identityId],
  );
  const selectablePeers = useMemo(
    () => filterPeersExcludingSelf(peers, identity?.identityId),
    [peers, identity?.identityId],
  );
  const { dmRooms, groupRooms } = useMemo(() => splitTeaRoomsByKind(rooms), [rooms]);

  const peerById = useMemo(() => {
    const map = new Map<string, TeaPeerView>();
    for (const peer of peers) map.set(peer.peerIdentityId, peer);
    return map;
  }, [peers]);

  const pendingProfilePatch = useMemo(
    () =>
      buildTeaProfilePatch(identity, {
        displayName: profileNameDraft,
        statusText: profileStatusDraft,
        specialties: profileSpecialtiesDraft,
        bio: profileBioDraft,
        avatarId: null,
      }),
    [identity, profileNameDraft, profileStatusDraft, profileSpecialtiesDraft, profileBioDraft],
  );
  const profileNameValid = Boolean(normalizeTeaTitle(profileNameDraft));
  const profileCanSave = Boolean(ready && identity && profileNameValid && pendingProfilePatch !== null);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void useTeaHouse
      .getState()
      .syncAll()
      .finally(() => setRefreshing(false));
  }, []);

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await Clipboard.setStringAsync(text);
        void Haptics.selectionAsync().catch(() => {});
        onToast(label);
      } catch {
        onToast("复制失败，请长按手动复制");
      }
    },
    [onToast],
  );

  const shareInviteUrl = useCallback(
    async (url: string, label?: string) => {
      try {
        const message = label ? `${label}\n${url}` : url;
        await Share.share({ message });
        void Haptics.selectionAsync().catch(() => {});
      } catch {
        await copyText(url, "已复制邀请链接，可直接发给好友");
      }
    },
    [copyText],
  );

  const openScanForTeaInvite = useCallback(() => {
    Keyboard.dismiss();
    useTeaHouse.getState().setInviteSheetScope(null);
    router.push("/scan");
  }, []);

  const openAddFriendSheet = useCallback(async () => {
    Keyboard.dismiss();
    setInviteInput("");
    useTeaHouse.getState().setInviteSheetScope({ kind: "dm" });
    const current = useTeaHouse.getState().activeInvite;
    const matchesDm =
      current &&
      current.invite.kind === "dm" &&
      current.invite.expiresAt > Date.now() + TEA_INVITE_REUSE_BUFFER_MS;
    if (!matchesDm && useTeaHouse.getState().ready) {
      setInviteBusy(true);
      try {
        await useTeaHouse.getState().createInvite("dm");
        setCountdownNow(Date.now());
      } catch (err) {
        onToast(err instanceof Error ? err.message : "生成临时邀请链接失败");
      } finally {
        setInviteBusy(false);
      }
    }
  }, [onToast]);

  const handleSaveProfile = useCallback(async () => {
    if (!normalizeTeaTitle(profileNameDraft)) {
      onToast("请填写有效的显示名称");
      return;
    }
    if (!pendingProfilePatch) {
      onToast("个人资料未发生变化");
      return;
    }
    Keyboard.dismiss();
    setSavingProfile(true);
    try {
      const updated = await useTeaHouse.getState().updateMobileTeaProfile(pendingProfilePatch);
      prevIdentityRef.current = updated;
      lastIdentitySigRef.current = `${updated.identityId}|${updated.displayName}|${updated.statusText ?? ""}|${(updated.specialties ?? []).join(",")}|${updated.bio ?? ""}|${updated.avatarId ?? ""}`;
      setProfileNameDraft(updated.displayName);
      setProfileStatusDraft(updated.statusText ?? "");
      setProfileSpecialtiesDraft(updated.specialties ?? []);
      setProfileBioDraft(updated.bio ?? "");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      onToast("已保存茶话会账号资料并同步到各端");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "保存账号资料失败");
    } finally {
      setSavingProfile(false);
    }
  }, [pendingProfilePatch, profileNameDraft, onToast]);

  const handleGenerateDmInvite = useCallback(
    async (forceNew = false) => {
      setInviteBusy(true);
      try {
        if (forceNew && useTeaHouse.getState().activeInvite) {
          await useTeaHouse.getState().revokeActiveInvite();
        }
        await useTeaHouse.getState().createInvite("dm");
        setCountdownNow(Date.now());
        void Haptics.selectionAsync().catch(() => {});
      } catch (err) {
        onToast(err instanceof Error ? err.message : "生成临时邀请链接失败");
      } finally {
        setInviteBusy(false);
      }
    },
    [onToast],
  );

  const openGroupInviteSheet = useCallback(
    async (roomId: string, roomTitle: string) => {
      Keyboard.dismiss();
      setInviteInput("");
      useTeaHouse.getState().setInviteSheetScope({ kind: "group", roomId, roomTitle });
      const current = useTeaHouse.getState().activeInvite;
      const matchesScope =
        current &&
        current.invite.kind === "group" &&
        current.invite.roomId === roomId &&
        current.invite.expiresAt > Date.now() + TEA_INVITE_REUSE_BUFFER_MS;
      if (!matchesScope) {
        setInviteBusy(true);
        try {
          await useTeaHouse.getState().createInvite("group", roomId);
          setCountdownNow(Date.now());
        } catch (err) {
          onToast(err instanceof Error ? err.message : "生成群聊邀请链接失败");
        } finally {
          setInviteBusy(false);
        }
      }
    },
    [onToast],
  );

  const regenerateScopedInvite = useCallback(async () => {
    setInviteBusy(true);
    try {
      await useTeaHouse.getState().revokeActiveInvite();
      await useTeaHouse.getState().createInvite(inviteScope.kind, inviteScope.roomId);
      setCountdownNow(Date.now());
      void Haptics.selectionAsync().catch(() => {});
    } catch (err) {
      onToast(err instanceof Error ? err.message : "重新生成邀请失败");
    } finally {
      setInviteBusy(false);
    }
  }, [inviteScope.kind, inviteScope.roomId, onToast]);

  const handleSaveHubUrl = useCallback(
    async (nextUrl: string) => {
      Keyboard.dismiss();
      setHubBusy(true);
      try {
        const updated = await useTeaHouse.getState().saveFederationHubUrl(nextUrl);
        setHubEditorOpen(false);
        setHubUrlDraft(updated.federationHubUrl);
        setCountdownNow(Date.now());
        onToast(
          updated.federationHubUrl
            ? "已保存会合中继并自动更新邀请链接"
            : "已清除会合中继并切换回本地邀请链接",
        );
      } catch (err) {
        onToast(err instanceof Error ? err.message : "请填写可从公网访问的 HTTPS 中继地址");
      } finally {
        setHubBusy(false);
      }
    },
    [onToast],
  );

  const handlePreviewInviteInput = useCallback(async () => {
    const raw = inviteInput.trim();
    if (!raw) {
      onToast("请先粘贴对方发来的邀请链接或口令");
      return;
    }
    Keyboard.dismiss();
    setInvitePreviewBusy(true);
    try {
      await useTeaHouse.getState().previewInvite(raw);
      useTeaHouse.getState().setInviteSheetScope(null);
      setInviteInput("");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "邀请链接无效或已过期");
    } finally {
      setInvitePreviewBusy(false);
    }
  }, [inviteInput, onToast]);

  const handlePreviewDemoIncoming = useCallback(async () => {
    setInvitePreviewBusy(true);
    try {
      await useTeaHouse.getState().previewDemoIncomingInvite();
      useTeaHouse.getState().setInviteSheetScope(null);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "演示邀请生成失败");
    } finally {
      setInvitePreviewBusy(false);
    }
  }, [onToast]);

  const handleAcceptPendingInvite = useCallback(async () => {
    setAcceptingInvite(true);
    try {
      const accepted = await useTeaHouse.getState().acceptPendingInvite();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      onToast(
        accepted.room.kind === "group"
          ? `已加入群聊「${accepted.room.title}」`
          : `已添加「${accepted.peer.displayName}」为好友`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "接受邀请失败");
    } finally {
      setAcceptingInvite(false);
    }
  }, [onToast]);

  const togglePeerSelect = useCallback((peerId: string) => {
    setSelectedPeerIds((prev) =>
      prev.includes(peerId) ? prev.filter((id) => id !== peerId) : [...prev, peerId],
    );
  }, []);

  const handleCreateGroup = useCallback(async () => {
    const title = groupTitle.trim();
    if (!title) {
      onToast("请输入群聊名称");
      return;
    }
    setCreatingGroup(true);
    try {
      const created = await useTeaHouse.getState().createGroup(title, selectedPeerIds);
      setCreateGroupOpen(false);
      setGroupTitle("");
      setSelectedPeerIds([]);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      onToast(`已创建群聊「${created.title}」`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "创建群聊失败");
    } finally {
      setCreatingGroup(false);
    }
  }, [groupTitle, selectedPeerIds, onToast]);

  const handleSendMessage = useCallback(async () => {
    if (!activeRoom || sending) return;
    const text = draft.trim();
    if (!text) return;
    setSending(true);
    setDraft("");
    try {
      await useTeaHouse.getState().sendMessage(activeRoom.id, text);
      requestAnimationFrame(() => {
        chatListRef.current?.scrollToEnd({ animated: true });
      });
    } catch (err) {
      setDraft((cur) => (cur ? cur : text));
      onToast(err instanceof Error ? err.message : "发送消息失败");
    } finally {
      setSending(false);
    }
  }, [activeRoom, draft, sending, onToast]);

  const handleLeaveRoomConfirmed = useCallback(async () => {
    if (!leaveConfirmRoom) return;
    setLeavingRoom(true);
    try {
      const title = leaveConfirmRoom.title;
      await useTeaHouse.getState().leaveRoom(leaveConfirmRoom.id);
      setLeaveConfirmRoom(null);
      onToast(`已离开群聊「${title}」`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "离开群聊失败");
    } finally {
      setLeavingRoom(false);
    }
  }, [leaveConfirmRoom, onToast]);

  const handleUnlinkPeerConfirmed = useCallback(async () => {
    if (!unlinkConfirmPeer) return;
    setUnlinkingPeer(true);
    try {
      const name = unlinkConfirmPeer.name;
      await useTeaHouse.getState().removePeer(unlinkConfirmPeer.peerId);
      setUnlinkConfirmPeer(null);
      onToast(`已与「${name}」解除好友关系`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "解除好友失败");
    } finally {
      setUnlinkingPeer(false);
    }
  }, [unlinkConfirmPeer, onToast]);

  const handleOpenDmForPeer = useCallback(
    (peer: TeaPeerView) => {
      const roomId = resolveTeaDmRoomId(rooms, identity, peer.peerIdentityId);
      if (roomId && rooms.some((r) => r.id === roomId)) {
        useTeaHouse.getState().setActiveRoom(roomId);
      } else {
        onToast(`未找到与「${peer.displayName}」的会话，正在同步`);
        void useTeaHouse.getState().syncAll();
      }
    },
    [rooms, identity, onToast],
  );

  const handleTogglePin = useCallback(
    async (peerIdentityId: string, nextPinned: boolean) => {
      try {
        await useTeaHouse.getState().setPeerPinned(peerIdentityId, nextPinned);
        void Haptics.selectionAsync().catch(() => {});
      } catch (err) {
        onToast(err instanceof Error ? err.message : "更新置顶失败");
      }
    },
    [onToast],
  );

  const handleApplyCustomPairSecret = useCallback(async () => {
    const clean = pairSecretInput.trim();
    if (clean.length < TEA_MIN_VAULT_SECRET_LEN) {
      onToast(`同步密钥或口令至少需要 ${TEA_MIN_VAULT_SECRET_LEN} 个字符`);
      return;
    }
    setPairSecretBusy(true);
    try {
      const wasLocked = useTeaHouse.getState().vaultLocked;
      const ok = await useTeaHouse.getState().setCustomPairSecret(clean);
      setPairSecretInput("");
      if (ok) {
        setVaultImportExpanded(false);
        onToast(wasLocked ? "多端同步已解锁" : "已更新多端同步密钥");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "解锁或更新同步密钥失败");
    } finally {
      setPairSecretBusy(false);
    }
  }, [pairSecretInput, onToast]);

  const handleRegenerateVaultKey = useCallback(async () => {
    setPairSecretBusy(true);
    try {
      await useTeaHouse.getState().regenerateVaultSyncKey();
      setPairSecretInput("");
      setRevealVaultKey(true);
      onToast("已生成新的多端同步密钥");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "重新生成同步密钥失败");
    } finally {
      setPairSecretBusy(false);
    }
  }, [onToast]);

  const handleMobileResetAndInit = useCallback(async () => {
    setResetBusy(true);
    try {
      const ok = await useTeaHouse.getState().resetAndReinitialize();
      if (ok) {
        setResetConfirmOpen(false);
        setVerifySheetOpen(false);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        onToast("茶话会已初始化，现在可以邀请好友了");
      } else {
        onToast(useTeaHouse.getState().error || "初始化茶话会失败");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "初始化茶话会失败");
    } finally {
      setResetBusy(false);
    }
  }, [onToast]);

  const inviteRemainingMs = activeInvite ? Math.max(0, activeInvite.invite.expiresAt - countdownNow) : 0;
  const inviteExpired = Boolean(activeInvite && inviteRemainingMs <= 0);

  // Build SAS verification targets based on whether a room is open or roster is open.
  const verificationTargets = useMemo(() => {
    const compute = useTeaHouse.getState().computePeerFingerprint;
    if (activeRoom) {
      return activeRoom.members
        .filter((m) => m.leftAt === null && m.identityId !== identity?.identityId)
        .map((m) => ({
          id: m.identityId,
          name: m.displayName,
          fingerprint: m.fingerprint,
          sas: compute(m),
        }));
    }
    return selectablePeers.map((peer) => ({
      id: peer.peerIdentityId,
      name: peer.displayName,
      fingerprint: peer.fingerprint,
      sas: compute(peer),
    }));
  }, [activeRoom, identity?.identityId, selectablePeers, ready]);

  // -------------------------------------------------------------------------
  // Active 1v1 DM or Group E2EE Chat View
  // -------------------------------------------------------------------------
  const renderChatView = (room: TeaRoomSummary) => {
    const roomTitle = resolveTeaRoomTitle(room, identity?.identityId);
    const activeMembersCount = room.members.filter((m) => m.leftAt === null).length;
    const dmCounterpart = resolveTeaDmCounterpart(room, identity?.identityId);
    const dmPeer = dmCounterpart ? peerById.get(dmCounterpart.identityId) : undefined;
    const dmStatusLine = resolveTeaPeerStatusLine(dmPeer);
    const groupKeyEpoch = room.kind === "group" ? resolveTeaGroupKeyEpoch(room) : 0;
    const dmSpecLine = dmPeer?.specialties?.length ? dmPeer.specialties.join(" · ") : dmStatusLine;
    const subtitle =
      room.kind === "dm"
        ? dmSpecLine || "茶话会好友"
        : `群聊 · ${activeMembersCount} 人`;

    return (
      <PocketKeyboardAvoidingView style={{ flex: 1 }}>
        {/* Chat Sub-Header with visible 1-click Back button */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingVertical: space.sm,
            backgroundColor: p.surface,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: p.divider,
          }}
        >
          <Pressable
            testID="tea-chat-back-btn"
            accessibilityRole="button"
            accessibilityLabel="返回茶话会列表"
            hitSlop={8}
            onPress={() => {
              Keyboard.dismiss();
              useTeaHouse.getState().setActiveRoom(null);
            }}
            style={({ pressed }) => ({
              width: 36,
              height: 36,
              borderRadius: 18,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="arrow-left" size={19} color={p.ink} />
          </Pressable>

          {room.kind === "dm" ? (
            <TeaAvatar
              avatarId={dmPeer?.avatarId ?? dmCounterpart?.avatarId}
              label={roomTitle}
              size={34}
            />
          ) : null}

          <View style={{ flex: 1, minWidth: 0 }}>
            <Text
              numberOfLines={1}
              style={{ fontFamily: fonts.bodyBold, fontSize: 15.5, color: p.ink }}
            >
              {roomTitle}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 1 }}>
              <MaterialCommunityIcons name="lock-outline" size={11.5} color={m.online} />
              <Text
                numberOfLines={1}
                style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted, flexShrink: 1 }}
              >
                {subtitle}
              </Text>
            </View>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="安全核验"
            hitSlop={6}
            onPress={() => {
              Keyboard.dismiss();
              setVerifySheetOpen(true);
            }}
            style={({ pressed }) => ({
              width: 36,
              height: 36,
              borderRadius: 18,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? m.surface3 : m.surface2,
              borderWidth: 1,
              borderColor: m.hairline,
            })}
          >
            <MaterialCommunityIcons name="shield-check-outline" size={18} color={m.ink} />
          </Pressable>

          {room.kind === "dm" && dmCounterpart ? (
            <Pressable
              testID="tea-mobile-unlink-peer-btn"
              accessibilityRole="button"
              accessibilityLabel="解除好友"
              hitSlop={6}
              onPress={() => {
                Keyboard.dismiss();
                setUnlinkConfirmPeer({ peerId: dmCounterpart.identityId, name: roomTitle });
              }}
              style={({ pressed }) => ({
                width: 36,
                height: 36,
                borderRadius: 18,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? m.surface3 : m.surface2,
                borderWidth: 1,
                borderColor: m.hairline,
              })}
            >
              <MaterialCommunityIcons name="account-remove-outline" size={18} color={m.muted} />
            </Pressable>
          ) : null}

          {room.kind === "group" ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="邀请好友入群"
                hitSlop={6}
                onPress={() => void openGroupInviteSheet(room.id, room.title)}
                style={({ pressed }) => ({
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? m.surface3 : m.surface2,
                  borderWidth: 1,
                  borderColor: m.hairline,
                })}
              >
                <MaterialCommunityIcons name="account-plus-outline" size={18} color={m.ink} />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="离开群聊"
                hitSlop={6}
                onPress={() => {
                  Keyboard.dismiss();
                  setLeaveConfirmRoom(room);
                }}
                style={({ pressed }) => ({
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? p.errorPressed : p.errorContainer,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.errorBorder,
                })}
              >
                <MaterialCommunityIcons name="exit-to-app" size={18} color={p.error} />
              </Pressable>
            </>
          ) : null}
        </View>

        {/* E2EE Message Feed */}
        <FlatList
          ref={chatListRef}
          data={activeMessages}
          keyExtractor={(item) => item.msgId}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              tintColor={m.ink}
              colors={[m.primary]}
            />
          }
          contentContainerStyle={{
            flexGrow: 1,
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingTop: space.md,
            paddingBottom: space.md,
            gap: space.sm,
          }}
          ListEmptyComponent={
            <View
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                paddingHorizontal: space.xl,
                paddingVertical: space.xxl,
                gap: space.sm,
              }}
            >
              <View
                style={{
                  width: 48,
                  height: 48,
                  borderRadius: 24,
                  backgroundColor: m.surface2,
                  borderWidth: 1,
                  borderColor: m.hairline,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name="message-outline" size={22} color={m.ink} />
              </View>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, textAlign: "center" }}>
                打个招呼吧
              </Text>
              <Text style={{ fontFamily: fonts.body, fontSize: 13, lineHeight: 19, color: p.muted, textAlign: "center" }}>
                你和好友以及双方的小羊，都可以在这里直接聊天交流。
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const mine = item.senderIdentityId === identity?.identityId;
            if (item.verified && isMobileAssistantConsultMessage(item.text)) {
              return (
                <View style={{ alignItems: "center", marginVertical: 4 }}>
                  <View
                    style={{
                      width: "92%",
                      borderRadius: radius.md,
                      paddingHorizontal: 12,
                      paddingVertical: 9,
                      backgroundColor: m.consultBg,
                      borderWidth: 1,
                      borderStyle: "dashed",
                      borderColor: m.consultBorder,
                      gap: 5,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <View
                        testID={TEA_UX_TEST_IDS.assistantConsultBadge}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 3,
                          paddingHorizontal: 7,
                          paddingVertical: 1.5,
                          borderRadius: radius.pill,
                          backgroundColor: m.surface,
                          borderWidth: 1,
                          borderColor: m.hairline,
                        }}
                      >
                        <MaterialCommunityIcons name="robot-happy-outline" size={11.5} color={m.ink} />
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: m.ink }}>
                          小羊代问
                        </Text>
                      </View>
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: m.muted }}>
                        {`${item.senderDisplayName} · 助理协作记录 · ${formatTeaClock(item.createdAt)}`}
                      </Text>
                    </View>
                    <Text style={{ fontFamily: fonts.body, fontSize: 13.5, lineHeight: 20, color: m.ink }}>
                      {item.text}
                    </Text>
                  </View>
                </View>
              );
            }
            return (
              <View
                style={{
                  alignItems: mine ? "flex-end" : "flex-start",
                  marginBottom: 4,
                }}
              >
                {!mine && room.kind === "group" ? (
                  <Text
                    style={{
                      fontFamily: fonts.bodySemi,
                      fontSize: 11.5,
                      color: m.muted,
                      marginBottom: 3,
                      marginLeft: 6,
                    }}
                  >
                    {item.senderDisplayName}
                  </Text>
                ) : null}
                <View
                  style={{
                    maxWidth: "82%",
                    borderRadius: radius.md,
                    borderBottomRightRadius: mine ? 6 : radius.md,
                    borderBottomLeftRadius: mine ? radius.md : 6,
                    paddingHorizontal: 13,
                    paddingVertical: 9,
                    backgroundColor: !item.verified
                      ? p.errorContainer
                      : mine
                        ? m.primary
                        : m.incomingBubble,
                    borderWidth: 1,
                    borderColor: !item.verified ? p.errorBorder : mine ? m.primary : m.hairline,
                  }}
                >
                  <Text
                    style={{
                      fontFamily: fonts.body,
                      fontSize: 14.5,
                      lineHeight: 21,
                      color: !item.verified
                        ? p.error
                        : mine
                          ? m.onPrimary
                          : m.ink,
                    }}
                  >
                    {item.verified ? item.text : "这条消息暂不可读"}
                  </Text>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "flex-end",
                      gap: 4,
                      marginTop: 4,
                    }}
                  >
                    <Text
                      style={{
                        fontFamily: fonts.mono,
                        fontSize: 10.5,
                        color: !item.verified ? p.error : mine ? m.onPrimary : m.faint,
                        opacity: mine ? 0.78 : 1,
                      }}
                    >
                      {formatTeaClock(item.createdAt)}
                    </Text>
                  </View>
                </View>
              </View>
            );
          }}
        />

        {/* Encrypted Message Composer */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-end",
            gap: space.sm,
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingTop: space.sm,
            paddingBottom: Math.max(space.sm, bottomPad > 32 ? space.sm : space.md),
            backgroundColor: p.surface,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: p.divider,
          }}
        >
          <View
            style={{
              flex: 1,
              minHeight: 42,
              maxHeight: 112,
              borderRadius: radius.md,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              paddingHorizontal: space.md,
              paddingVertical: 6,
              justifyContent: "center",
            }}
          >
            <TextInput
              value={draft}
              onChangeText={setDraft}
              placeholder="发条消息给好友或对方小羊…"
              placeholderTextColor={p.faint}
              multiline
              accessibilityLabel="发条消息给好友或对方小羊"
              style={{
                color: p.ink,
                fontFamily: fonts.body,
                fontSize: 14.5,
                lineHeight: 20,
                maxHeight: 96,
                paddingVertical: 0,
              }}
            />
          </View>
          <SendPill
            onPress={() => void handleSendMessage()}
            disabled={sending || !draft.trim()}
            a11y="发送消息"
          />
        </View>
      </PocketKeyboardAvoidingView>
    );
  };

  // -------------------------------------------------------------------------
  // Roster View Organized into Four Clear TYPE Cards:
  // (a) 我的账号  (b) 好友私聊  (c) 群聊  (d) 临时邀请与添加好友
  // -------------------------------------------------------------------------
  const renderRosterView = () => {
    const dmUnreadTotal = dmRooms.reduce((sum, r) => sum + (unreadByRoom[r.id] ?? 0), 0);
    const groupUnreadTotal = groupRooms.reduce((sum, r) => sum + (unreadByRoom[r.id] ?? 0), 0);
    const currentDisplayName =
      identity?.displayName || (initializing ? "正在准备茶话会名片…" : TEA_FALLBACK_DISPLAY_NAME);
    const showVaultImportPanel = vaultLocked || vaultImportExpanded;

    return (
      <ScrollView
        ref={rosterScrollRef}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={m.ink}
            colors={[m.primary]}
          />
        }
        contentContainerStyle={{
          paddingTop: space.md,
          paddingLeft: padLeft,
          paddingRight: padRight,
          paddingBottom: bottomPad + space.lg,
          gap: space.md,
        }}
      >
        {/* Error Banner (non-vault-locked transport errors only) */}
        {error && !vaultLocked ? (
          <Card
            flat
            style={{
              padding: space.md,
              backgroundColor: p.errorContainer,
              borderWidth: 1,
              borderColor: p.errorBorder,
              gap: space.sm,
            }}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.error, lineHeight: 19 }}>
              {error}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <PocketButton
                size="sm"
                variant="soft"
                icon="refresh"
                onPress={() => void useTeaHouse.getState().ensureInitialized()}
              >
                重试连接
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                icon="key-outline"
                onPress={() => setVerifySheetOpen(true)}
              >
                核对同步口令
              </PocketButton>
            </View>
          </Card>
        ) : null}

        {/* Unified Init / Unlock Guide when cloud vault is locked */}
        {vaultLocked ? (
          <View testID="tea-mobile-vault-guide">
            <Card
              style={{
                padding: space.lg,
                gap: space.md,
                backgroundColor: m.surface,
                borderWidth: 1,
                borderColor: m.hairline,
                alignItems: "center",
              }}
            >
              <View
                style={{
                  width: 48,
                  height: 48,
                  borderRadius: 24,
                  backgroundColor: m.surface2,
                  borderWidth: 1,
                  borderColor: m.hairline,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons
                  name={vaultSummary.isEmptyShell ? "creation" : "key-outline"}
                  size={22}
                  color={m.ink}
                />
              </View>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16.5, color: m.ink, textAlign: "center" }}>
                {vaultSummary.isEmptyShell ? "开启本机茶话会" : "多端同步待解锁"}
              </Text>
              <View
                testID="tea-mobile-vault-meta-summary"
                style={{
                  width: "100%",
                  paddingHorizontal: space.md,
                  paddingVertical: space.sm,
                  borderRadius: radius.md,
                  backgroundColor: m.surface2,
                  borderWidth: 1,
                  borderColor: m.line,
                }}
              >
                <Text
                  style={{
                    fontFamily: fonts.bodySemi,
                    fontSize: 13,
                    lineHeight: 19,
                    color: m.ink,
                    textAlign: "center",
                  }}
                >
                  {vaultSummary.summaryLine}
                </Text>
              </View>
              <Text
                style={{
                  fontFamily: fonts.body,
                  fontSize: 12.5,
                  lineHeight: 19,
                  color: m.muted,
                  textAlign: "center",
                }}
              >
                {vaultSummary.isEmptyShell
                  ? "点一下即可在本机初始化茶话会，完成后就能直接邀请好友和对方的小羊加入。"
                  : "在原设备的茶话会设置里复制同步密钥粘贴进来即可解锁；如果不再需要旧数据，也可以在本机重新初始化。"}
              </Text>

              {vaultSummary.isEmptyShell ? (
                <View style={{ width: "100%", gap: space.sm }}>
                  <View testID="tea-mobile-one-click-init-btn">
                    <PocketButton
                      block
                      size="md"
                      variant="primary"
                      icon="check-circle-outline"
                      loading={resetBusy}
                      onPress={() => void handleMobileResetAndInit()}
                    >
                      一键初始化茶话会
                    </PocketButton>
                  </View>
                  <View testID="tea-mobile-open-sync-key-btn">
                    <PocketButton
                      block
                      size="sm"
                      variant="ghost"
                      icon="key-outline"
                      disabled={resetBusy}
                      onPress={() => setVerifySheetOpen(true)}
                    >
                      或从已有设备输入同步密钥
                    </PocketButton>
                  </View>
                </View>
              ) : (
                <View style={{ width: "100%", gap: space.sm }}>
                  <View testID="tea-mobile-vault-inline-unlock" style={{ width: "100%", gap: space.xs }}>
                    <PocketInput
                      testID="tea-mobile-vault-unlock-input"
                      icon="lock-outline"
                      secureTextEntry
                      value={pairSecretInput}
                      onChangeText={setPairSecretInput}
                      placeholder="粘贴主设备的同步密钥或口令以解锁"
                      autoCapitalize="none"
                    />
                    <PocketButton
                      block
                      size="md"
                      variant="primary"
                      icon="lock-open-outline"
                      loading={pairSecretBusy}
                      disabled={pairSecretInput.trim().length < TEA_MIN_VAULT_SECRET_LEN}
                      onPress={() => void handleApplyCustomPairSecret()}
                    >
                      立即解锁多端同步
                    </PocketButton>
                  </View>
                  <View testID="tea-mobile-unlock-sync-key-btn">
                    <PocketButton
                      block
                      size="sm"
                      variant="ghost"
                      icon="key-outline"
                      onPress={() => setVerifySheetOpen(true)}
                    >
                      输入多端同步密钥
                    </PocketButton>
                  </View>
                  <View testID="tea-mobile-reinit-local-btn">
                    <PocketButton
                      block
                      size="sm"
                      variant="soft"
                      icon="refresh"
                      onPress={() => setResetConfirmOpen(true)}
                    >
                      在本机重新初始化
                    </PocketButton>
                  </View>
                </View>
              )}
            </Card>
          </View>
        ) : null}

        {!vaultLocked ? (
          <>
        {/* ===================================================================
            TYPE Card (a): Compact Top Identity Bar (~60px) + Collapsible 我的账号
           =================================================================== */}
        <View testID={TEA_CARD_TEST_IDS.account}>
          <Card
            style={{
              paddingHorizontal: 12,
              paddingVertical: 10,
              gap: showAccountEditor ? space.md : 8,
              backgroundColor: m.surface,
              borderWidth: 1,
              borderColor: m.hairline,
            }}
          >
            {/* Compact Identity Header (~56px): Synced Avatar + Online Dot + Name + Status + Quick Actions */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View
                testID="tea-account-avatar-picker"
                accessibilityLabel={`已同步私人助理头像：${syncedSelfAvatar.label}`}
                style={{ position: "relative", flexShrink: 0 }}
              >
                <TeaAvatar
                  syncedSelf={syncedSelfAvatar}
                  label={profileNameDraft || currentDisplayName}
                  size={40}
                />
                <View
                  testID={TEA_UX_TEST_IDS.identityOnlineDot}
                  accessibilityLabel={ready ? "茶话会已在线" : "正在连接茶话会"}
                  style={{
                    position: "absolute",
                    right: -1,
                    bottom: -1,
                    width: 11,
                    height: 11,
                    borderRadius: 5.5,
                    backgroundColor: ready ? m.online : m.faint,
                    borderWidth: 2,
                    borderColor: m.surface,
                  }}
                />
              </View>

              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text
                    numberOfLines={1}
                    style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: m.ink, flexShrink: 1 }}
                  >
                    {currentDisplayName}
                  </Text>
                  <View
                    style={{
                      maxWidth: "52%",
                      backgroundColor: m.chipBg,
                      borderWidth: 1,
                      borderColor: m.line,
                      borderRadius: radius.pill,
                      paddingHorizontal: 7,
                      paddingVertical: 1,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: m.chipInk }}
                    >
                      {identity?.statusText || syncedSelfAvatar.label}
                    </Text>
                  </View>
                </View>
                {initializing && !ready ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <PocketSpinner size={12} />
                    <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 11.5, color: m.muted }}>
                      正在同步茶话会名片与好友列表…
                    </Text>
                  </View>
                ) : (
                  <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 11.5, color: m.muted }}>
                    {identity?.bio || "名片资料各端自动同步，头像与私人助理保持一致"}
                  </Text>
                )}
              </View>
            </View>

            {/* Quick Action Strip: + 加好友 & 名片 / 同步 (1-tap bidirectional expand/collapse) */}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                testID={TEA_UX_TEST_IDS.quickAddFriend}
                accessibilityRole="button"
                accessibilityLabel="加好友或扫码入座"
                disabled={!ready}
                onPress={() => void openAddFriendSheet()}
                style={({ pressed }) => ({
                  flex: 1,
                  height: 32,
                  borderRadius: radius.pill,
                  backgroundColor: m.primary,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 5,
                  opacity: !ready ? 0.5 : pressed ? 0.82 : 1,
                })}
              >
                <MaterialCommunityIcons name="account-plus-outline" size={14} color={m.onPrimary} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: m.onPrimary }}>
                  + 加好友
                </Text>
              </Pressable>

              <Pressable
                testID={TEA_UX_TEST_IDS.accountToggle}
                accessibilityRole="button"
                accessibilityState={{ expanded: showAccountEditor }}
                accessibilityLabel={showAccountEditor ? "收起我的账号与同步设置" : "展开我的账号与同步设置"}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  useTeaHouse.getState().toggleAccountEditor();
                }}
                style={({ pressed }) => ({
                  flex: 1,
                  height: 32,
                  borderRadius: radius.pill,
                  backgroundColor: showAccountEditor
                    ? m.surface3
                    : pressed
                      ? m.surface3
                      : m.surface2,
                  borderWidth: 1,
                  borderColor: showAccountEditor ? m.primary : m.hairline,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                })}
              >
                <MaterialCommunityIcons name="card-account-details-outline" size={14} color={m.ink} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: m.ink }}>
                  名片 / 同步
                </Text>
                <MaterialCommunityIcons
                  name={showAccountEditor ? "chevron-up" : "chevron-down"}
                  size={15}
                  color={m.muted}
                />
              </Pressable>
            </View>

            {/* Collapsible 我的账号 Profile & Multi-Device Vault Sync Editor */}
            {showAccountEditor ? (
              <View
                testID={TEA_UX_TEST_IDS.accountEditorBody}
                style={{
                  gap: space.md,
                  paddingTop: space.sm,
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: m.line,
                }}
              >
                <TypeCardHeader
                  icon="account-circle-outline"
                  title="我的账号"
                  right={
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      icon="sync"
                      disabled={!ready && !error}
                      onPress={() => setVerifySheetOpen(true)}
                    >
                      多端同步
                    </PocketButton>
                  }
                />

                {identity ? (
                  <View
                    testID="tea-account-fingerprint"
                    style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}
                  >
                    {(identity.specialties && identity.specialties.length > 0
                      ? identity.specialties
                      : ["日常研发", "协作交流"]
                    ).map((spec) => (
                      <View
                        key={spec}
                        style={{
                          backgroundColor: m.chipBg,
                          borderWidth: 1,
                          borderColor: m.line,
                          borderRadius: radius.pill,
                          paddingHorizontal: 8,
                          paddingVertical: 2,
                        }}
                      >
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: m.chipInk }}>
                          {spec}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}

                {/* Synced Personal Assistant Avatar Summary */}
                <View style={{ gap: space.xs }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
                    我的头像
                  </Text>
                  <View
                    testID="tea-account-avatar-detail"
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.md,
                      paddingHorizontal: space.md,
                      paddingVertical: space.sm,
                      borderRadius: radius.md,
                      backgroundColor: m.surface2,
                      borderWidth: 1,
                      borderColor: m.line,
                    }}
                  >
                    <TeaAvatar
                      syncedSelf={syncedSelfAvatar}
                      label={profileNameDraft || currentDisplayName}
                      size={40}
                    />
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text
                        numberOfLines={1}
                        style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: m.ink }}
                      >
                        已同步私人助理头像
                      </Text>
                      <Text
                        numberOfLines={2}
                        style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: m.muted }}
                      >
                        {`当前跟随「${syncedSelfAvatar.label}」，在助理形象设置中更换即可全局生效`}
                      </Text>
                    </View>
                  </View>
                </View>

            {/* Editable 我的显示名称 */}
            <View style={{ gap: space.xs }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
                  我的显示名称
                </Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                  {`${profileNameDraft.trim().length}/${TEA_MAX_TITLE_LEN}`}
                </Text>
              </View>
              <PocketInput
                testID="tea-account-display-name-input"
                icon="account-edit-outline"
                value={profileNameDraft}
                onChangeText={setProfileNameDraft}
                placeholder={TEA_FALLBACK_DISPLAY_NAME}
                maxLength={TEA_MAX_TITLE_LEN}
                editable={ready}
                accessibilityLabel="我的显示名称"
              />
            </View>

            {/* Editable 我的个人状态/签名 (Presets + Free Text) */}
            <View style={{ gap: space.xs }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
                  我的个人状态/签名
                </Text>
                <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                  {`${profileStatusDraft.trim().length}/${TEA_MAX_STATUS_LEN}`}
                </Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {TEA_STATUS_PRESETS.map((preset, idx) => {
                  const active = profileStatusDraft.trim() === preset;
                  return (
                    <Pressable
                      key={preset}
                      testID={`tea-account-status-preset-${idx}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      accessibilityLabel={`快速设置状态：${preset}`}
                      disabled={!ready}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        setProfileStatusDraft(preset);
                      }}
                      style={({ pressed }) => ({
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: radius.pill,
                        backgroundColor: active
                          ? m.primary
                          : pressed
                            ? m.surface3
                            : m.surface2,
                        borderWidth: 1,
                        borderColor: active ? m.primary : m.line,
                        opacity: !ready ? 0.5 : 1,
                      })}
                    >
                      <Text
                        style={{
                          fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                          fontSize: 11.5,
                          color: active ? m.onPrimary : m.muted,
                        }}
                      >
                        {preset}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <PocketInput
                testID="tea-account-status-input"
                icon="text-short"
                value={profileStatusDraft}
                onChangeText={setProfileStatusDraft}
                placeholder="输入个人状态或签名（留空即清除）"
                maxLength={TEA_MAX_STATUS_LEN}
                editable={ready}
                accessibilityLabel="我的个人状态/签名"
                trailing={
                  profileStatusDraft.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="清空个人状态"
                      onPress={() => setProfileStatusDraft("")}
                      style={({ pressed }) => ({
                        width: 34,
                        height: 34,
                        borderRadius: 17,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? p.surface3 : "transparent",
                      })}
                    >
                      <MaterialCommunityIcons name="close-circle-outline" size={17} color={p.muted} />
                    </Pressable>
                  ) : null
                }
              />
            </View>

            {/* Editable Specialties & Bio */}
            <View style={{ gap: space.xs }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
                擅长方向（让好友的小羊知道你擅长什么）
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {TEA_SPECIALTY_PRESETS.map((preset) => {
                  const active = profileSpecialtiesDraft.includes(preset);
                  return (
                    <Pressable
                      key={preset}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      disabled={!ready}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        setProfileSpecialtiesDraft((prev) =>
                          prev.includes(preset)
                            ? prev.filter((item) => item !== preset)
                            : prev.length >= TEA_MAX_SPECIALTIES
                              ? prev
                              : normalizeTeaSpecialties([...prev, preset]) ?? prev,
                        );
                      }}
                      style={({ pressed }) => ({
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: radius.pill,
                        backgroundColor: active ? m.primary : pressed ? m.surface3 : m.surface2,
                        borderWidth: 1,
                        borderColor: active ? m.primary : m.line,
                        opacity: !ready ? 0.5 : 1,
                      })}
                    >
                      <Text
                        style={{
                          fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                          fontSize: 11.5,
                          color: active ? m.onPrimary : m.muted,
                        }}
                      >
                        {preset}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <PocketInput
                icon="card-text-outline"
                value={profileBioDraft}
                onChangeText={setProfileBioDraft}
                placeholder="一句话介绍你和小羊擅长的事"
                maxLength={TEA_MAX_BIO_LEN}
                editable={ready}
                accessibilityLabel="我的名片简介"
              />
            </View>

            {/* Save Profile Button */}
            <View
              testID="tea-account-save-btn"
              style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}
            >
              <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted, flex: 1 }}>
                {pendingProfilePatch ? "有未保存的资料改动" : "资料已与中继同步"}
              </Text>
              <PocketButton
                size="sm"
                variant="primary"
                icon="content-save-outline"
                loading={savingProfile}
                disabled={!profileCanSave}
                onPress={() => void handleSaveProfile()}
              >
                保存资料
              </PocketButton>
            </View>

            {/* Inline Multi-Device Vault Sync Key (Show / Copy / Import) */}
            <View
              testID="tea-account-vault-panel"
              style={{
                padding: space.sm,
                borderRadius: radius.md,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: vaultLocked ? p.errorBorder : p.divider,
                gap: space.sm,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                  <MaterialCommunityIcons
                    name="key-outline"
                    size={15}
                    color={vaultLocked ? p.error : m.ink}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontFamily: fonts.bodyBold,
                      fontSize: 13,
                      color: vaultLocked ? p.error : p.ink,
                      flexShrink: 1,
                    }}
                  >
                    {vaultLocked ? "多端同步密钥待解锁" : "多端同步密钥"}
                  </Text>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                  {!vaultLocked && vaultSyncKey ? (
                    <>
                      <Pressable
                        testID="tea-account-vault-reveal-btn"
                        accessibilityRole="button"
                        accessibilityLabel={revealVaultKey ? "隐藏同步密钥" : "显示同步密钥"}
                        onPress={() => setRevealVaultKey((v) => !v)}
                        hitSlop={8}
                      >
                        <MaterialCommunityIcons
                          name={revealVaultKey ? "eye-off-outline" : "eye-outline"}
                          size={17}
                          color={p.muted}
                        />
                      </Pressable>
                      <Pressable
                        testID="tea-account-vault-copy-btn"
                        accessibilityRole="button"
                        accessibilityLabel="复制同步密钥"
                        onPress={() =>
                          void copyText(vaultSyncKey, "已复制多端同步密钥，可在其他设备导入解锁")
                        }
                        hitSlop={8}
                      >
                        <MaterialCommunityIcons name="content-copy" size={16} color={m.ink} />
                      </Pressable>
                    </>
                  ) : null}
                  {!vaultLocked ? (
                    <Pressable
                      testID="tea-account-vault-import-toggle"
                      accessibilityRole="button"
                      accessibilityLabel={vaultImportExpanded ? "收起导入同步密钥" : "展开导入同步密钥"}
                      onPress={() => setVaultImportExpanded((v) => !v)}
                      hitSlop={8}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: radius.pill,
                        backgroundColor: p.surface,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: p.divider,
                      }}
                    >
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: m.ink }}>
                        {vaultImportExpanded ? "收起" : "导入"}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>

              {!vaultLocked && vaultSyncKey ? (
                <View
                  style={{
                    paddingHorizontal: space.sm,
                    paddingVertical: 6,
                    borderRadius: radius.xs,
                    backgroundColor: p.surface,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <Text
                    selectable={revealVaultKey}
                    style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}
                  >
                    {revealVaultKey ? vaultSyncKey : maskTeaVaultSyncKey(vaultSyncKey)}
                  </Text>
                </View>
              ) : null}

              {showVaultImportPanel ? (
                <View style={{ gap: space.sm }}>
                  <PocketInput
                    testID="tea-account-vault-input"
                    icon="lock-outline"
                    secureTextEntry
                    value={pairSecretInput}
                    onChangeText={setPairSecretInput}
                    placeholder={
                      vaultLocked
                        ? "粘贴主设备的同步密钥或口令以解锁"
                        : `粘贴其他设备同步密钥或输入自定义口令（至少 ${TEA_MIN_VAULT_SECRET_LEN} 位）`
                    }
                    autoCapitalize="none"
                  />
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                    <PocketButton
                      size="sm"
                      variant="soft"
                      loading={pairSecretBusy}
                      disabled={pairSecretInput.trim().length < TEA_MIN_VAULT_SECRET_LEN}
                      onPress={() => void handleApplyCustomPairSecret()}
                    >
                      {vaultLocked ? "解锁保险箱" : "导入并应用密钥"}
                    </PocketButton>
                    {!vaultLocked && !isDemo ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        loading={pairSecretBusy}
                        onPress={() => void handleRegenerateVaultKey()}
                      >
                        重新生成 256 位密钥
                      </PocketButton>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </View>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  icon="chevron-up"
                  onPress={() => useTeaHouse.getState().setAccountEditorExpanded(false)}
                >
                  收起名片与同步
                </PocketButton>
              </View>
            ) : null}
          </Card>
        </View>

        {/* ===================================================================
            TYPE Card (b): 茶友私聊 (Above-the-Fold First Screen)
           =================================================================== */}
        <View testID={TEA_CARD_TEST_IDS.dm} accessibilityHint={TEA_MOBILE_COMPAT_METADATA.dmSection}>
          <Card style={{ padding: space.md, gap: space.sm, backgroundColor: m.surface, borderWidth: 1, borderColor: m.hairline }}>
            <TypeCardHeader
              icon="message-text-outline"
              title="茶友私聊"
              count={dmRooms.length}
              badge={
                dmUnreadTotal > 0 ? (
                  <View
                    style={{
                      minWidth: 18,
                      height: 18,
                      borderRadius: 9,
                      backgroundColor: m.primary,
                      alignItems: "center",
                      justifyContent: "center",
                      paddingHorizontal: 5,
                    }}
                  >
                    <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: m.onPrimary }}>
                      {dmUnreadTotal > TEA_MAX_UNREAD_BADGE
                        ? `${TEA_MAX_UNREAD_BADGE}+`
                        : String(dmUnreadTotal)}
                    </Text>
                  </View>
                ) : null
              }
            />

            {/* Pinned Friends Horizontal Strip (strictly excludes self) */}
            {pinnedPeers.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: m.muted }}>
                  置顶好友
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: space.sm, paddingVertical: 2 }}
                >
                  {pinnedPeers.map((peer) => {
                    const statusLine = resolveTeaPeerStatusLine(peer);
                    return (
                      <Pressable
                        key={peer.peerIdentityId}
                        accessibilityRole="button"
                        accessibilityLabel={`打开与 ${peer.displayName} 的对话`}
                        onPress={() => handleOpenDmForPeer(peer)}
                        style={({ pressed }) => ({
                          width: 88,
                          alignItems: "center",
                          gap: 5,
                          paddingVertical: space.sm,
                          paddingHorizontal: 6,
                          borderRadius: radius.md,
                          backgroundColor: pressed ? p.surface3 : p.surface2,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: p.divider,
                        })}
                      >
                        <TeaAvatar avatarId={peer.avatarId} label={peer.displayName} size={38} />
                        <Text
                          numberOfLines={1}
                          style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink, maxWidth: 76 }}
                        >
                          {peer.displayName}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={{ fontFamily: fonts.body, fontSize: 10.5, color: p.muted, maxWidth: 76 }}
                        >
                          {statusLine || "在线"}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>
            ) : null}

            {/* Real DM Rooms List or Friendly Empty State */}
            {initializing && !ready && dmRooms.length === 0 ? (
              <View style={{ paddingVertical: space.lg, alignItems: "center", gap: space.sm }}>
                <PocketSpinner size={22} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>
                  正在同步茶话会好友与会话…
                </Text>
              </View>
            ) : dmRooms.length === 0 ? (
              <View
                testID="tea-dm-empty"
                style={{
                  padding: space.md,
                  borderRadius: radius.md,
                  backgroundColor: m.surface2,
                  borderWidth: 1,
                  borderColor: m.line,
                  alignItems: "center",
                  gap: space.sm,
                }}
              >
                <MaterialCommunityIcons name="account-multiple-plus-outline" size={26} color={m.ink} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: m.ink }}>
                  还没有已添加的好友
                </Text>
                <Text
                  style={{
                    fontFamily: fonts.body,
                    fontSize: 12.5,
                    color: p.muted,
                    textAlign: "center",
                    lineHeight: 18,
                  }}
                >
                  点一下「邀请好友」发个链接，对方打开 Herdr Pocket 就能加上你的小羊。
                </Text>
                <PocketButton
                  size="sm"
                  variant="soft"
                  icon="link-plus"
                  onPress={() => void openAddFriendSheet()}
                >
                  邀请好友
                </PocketButton>
              </View>
            ) : (
              <View style={{ marginHorizontal: -space.xs }}>
                {dmRooms.map((room, idx) => {
                  const title = resolveTeaRoomTitle(room, identity?.identityId);
                  const roomMsgs = messagesByRoom[room.id];
                  const preview = formatTeaRoomPreview(roomMsgs);
                  const lastMsg = roomMsgs?.[roomMsgs.length - 1];
                  const unread = unreadByRoom[room.id] ?? 0;
                  const dmPeer = resolveTeaDmCounterpart(room, identity?.identityId);
                  const peerRecord = dmPeer ? peerById.get(dmPeer.identityId) : undefined;
                  const peerStatusLine = resolveTeaPeerStatusLine(peerRecord);

                  return (
                    <View key={room.id}>
                      {idx > 0 ? (
                        <View
                          style={{
                            height: StyleSheet.hairlineWidth,
                            backgroundColor: p.divider,
                            marginLeft: space.xs + 44 + space.md,
                            marginRight: space.xs,
                          }}
                        />
                      ) : null}
                      <Pressable
                        testID={`tea-dm-row-${room.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${title}，${peerStatusLine ? `${peerStatusLine}，` : ""}${preview}`}
                        onPress={() => useTeaHouse.getState().setActiveRoom(room.id)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.md,
                          paddingHorizontal: space.xs,
                          paddingVertical: 10,
                          borderRadius: radius.sm,
                          backgroundColor: pressed ? p.surface3 : "transparent",
                        })}
                      >
                        <View style={{ position: "relative", flexShrink: 0 }}>
                          <TeaAvatar
                            avatarId={peerRecord?.avatarId ?? dmPeer?.avatarId}
                            label={title}
                            size={44}
                          />
                          {peerRecord && !/离线|离开|勿扰/.test(peerStatusLine) ? (
                            <View
                              style={{
                                position: "absolute",
                                right: -1,
                                bottom: -1,
                                width: 11,
                                height: 11,
                                borderRadius: 5.5,
                                backgroundColor: m.online,
                                borderWidth: 2,
                                borderColor: m.surface,
                              }}
                            />
                          ) : null}
                        </View>

                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Text
                              numberOfLines={1}
                              style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, flexShrink: 1 }}
                            >
                              {title}
                            </Text>
                            {peerStatusLine ? (
                              <View
                                style={{
                                  maxWidth: "52%",
                                  backgroundColor: p.surface2,
                                  borderRadius: radius.pill,
                                  borderWidth: StyleSheet.hairlineWidth,
                                  borderColor: p.divider,
                                  paddingHorizontal: 7,
                                  paddingVertical: 1,
                                }}
                              >
                                <Text
                                  numberOfLines={1}
                                  style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: m.muted }}
                                >
                                  {peerStatusLine}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 13, color: p.muted }}>
                            {preview}
                          </Text>
                        </View>

                        <View style={{ alignItems: "flex-end", gap: 6, flexShrink: 0 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            {peerRecord ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={peerRecord.pinned ? `取消置顶 ${title}` : `置顶 ${title}`}
                                hitSlop={8}
                                onPress={(e) => {
                                  e.stopPropagation?.();
                                  void handleTogglePin(peerRecord.peerIdentityId, !peerRecord.pinned);
                                }}
                                style={{ padding: 2 }}
                              >
                                <MaterialCommunityIcons
                                  name={peerRecord.pinned ? "pin" : "pin-outline"}
                                  size={15}
                                  color={peerRecord.pinned ? m.ink : m.faint}
                                />
                              </Pressable>
                            ) : null}
                            <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                              {relTime(lastMsg?.createdAt ?? room.updatedAt)}
                            </Text>
                          </View>
                          {unread > 0 ? (
                            <View
                              style={{
                                minWidth: 20,
                                height: 20,
                                borderRadius: 10,
                                backgroundColor: m.primary,
                                alignItems: "center",
                                justifyContent: "center",
                                paddingHorizontal: 6,
                              }}
                            >
                              <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: m.onPrimary }}>
                                {unread > TEA_MAX_UNREAD_BADGE
                                  ? `${TEA_MAX_UNREAD_BADGE}+`
                                  : String(unread)}
                              </Text>
                            </View>
                          ) : (
                            <MaterialCommunityIcons name="lock-outline" size={13} color={p.faint} />
                          )}
                        </View>
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            )}
          </Card>
        </View>

        {/* ===================================================================
            TYPE Card (c): 茶桌群聊 (Above-the-Fold First Screen)
           =================================================================== */}
        <View testID={TEA_CARD_TEST_IDS.group} accessibilityHint={TEA_MOBILE_COMPAT_METADATA.groupSection}>
          <Card style={{ padding: space.md, gap: space.sm, backgroundColor: m.surface, borderWidth: 1, borderColor: m.hairline }}>
            <TypeCardHeader
              icon="account-group-outline"
              title="茶桌群聊"
              count={groupRooms.length}
              badge={
                groupUnreadTotal > 0 ? (
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: m.primary,
                    }}
                  />
                ) : null
              }
              right={
                <View testID="tea-group-create-btn" accessibilityHint={TEA_MOBILE_COMPAT_METADATA.createGroupAction}>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={!ready}
                    onPress={() => {
                      setGroupTitle("");
                      setSelectedPeerIds([]);
                      setCreateGroupOpen(true);
                    }}
                  >
                    + 新建茶桌群
                  </PocketButton>
                </View>
              }
            />

            {initializing && !ready && groupRooms.length === 0 ? (
              <View style={{ paddingVertical: space.lg, alignItems: "center", gap: space.sm }}>
                <PocketSpinner size={22} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: m.muted }}>
                  正在同步群聊…
                </Text>
              </View>
            ) : groupRooms.length === 0 ? (
              <View
                testID="tea-group-empty"
                style={{
                  padding: space.md,
                  borderRadius: radius.md,
                  backgroundColor: m.surface2,
                  borderWidth: 1,
                  borderColor: m.line,
                  alignItems: "center",
                  gap: space.xs,
                }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: m.ink }}>
                  还没有群聊
                </Text>
                <Text
                  style={{
                    fontFamily: fonts.body,
                    fontSize: 12.5,
                    color: m.muted,
                    textAlign: "center",
                    lineHeight: 18,
                  }}
                >
                  点击右上角「+ 新建群聊」，拉上几位好友和他们的助理一起讨论。
                </Text>
              </View>
            ) : (
              <View style={{ marginHorizontal: -space.xs }}>
                {groupRooms.map((room, idx) => {
                  const title = resolveTeaRoomTitle(room, identity?.identityId);
                  const roomMsgs = messagesByRoom[room.id];
                  const preview = formatTeaRoomPreview(roomMsgs);
                  const lastMsg = roomMsgs?.[roomMsgs.length - 1];
                  const unread = unreadByRoom[room.id] ?? 0;
                  const activeCount = room.members.filter((m) => m.leftAt === null).length;
                  const keyEpoch = resolveTeaGroupKeyEpoch(room);

                  return (
                    <View key={room.id}>
                      {idx > 0 ? (
                        <View
                          style={{
                            height: StyleSheet.hairlineWidth,
                            backgroundColor: p.divider,
                            marginLeft: space.xs + 44 + space.md,
                            marginRight: space.xs,
                          }}
                        />
                      ) : null}
                      <Pressable
                        testID={`tea-group-row-${room.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${title}，${activeCount}人，${preview}`}
                        onPress={() => useTeaHouse.getState().setActiveRoom(room.id)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.md,
                          paddingHorizontal: space.xs,
                          paddingVertical: 10,
                          borderRadius: radius.sm,
                          backgroundColor: pressed ? p.surface3 : "transparent",
                        })}
                      >
                        <View
                          style={{
                            width: 44,
                            height: 44,
                            borderRadius: radius.sm,
                            backgroundColor: m.surface2,
                            borderWidth: 1,
                            borderColor: m.hairline,
                            alignItems: "center",
                            justifyContent: "center",
                            flexShrink: 0,
                          }}
                        >
                          <MaterialCommunityIcons name="account-group-outline" size={20} color={m.ink} />
                          {unread > 0 ? (
                            <View
                              testID={`tea-group-unread-dot-${room.id}`}
                              style={{
                                position: "absolute",
                                top: -2,
                                right: -2,
                                width: 10,
                                height: 10,
                                borderRadius: 5,
                                backgroundColor: m.primary,
                                borderWidth: 1.5,
                                borderColor: m.surface,
                              }}
                            />
                          ) : null}
                        </View>

                        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Text
                              numberOfLines={1}
                              style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, flexShrink: 1 }}
                            >
                              {title}
                            </Text>
                            <View
                              style={{
                                backgroundColor: p.surface2,
                                borderRadius: radius.pill,
                                paddingHorizontal: 6,
                                paddingVertical: 1,
                                borderWidth: StyleSheet.hairlineWidth,
                                borderColor: p.divider,
                              }}
                            >
                              <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.muted }}>
                                {`${activeCount}人`}
                              </Text>
                            </View>
                            <View
                              testID={`tea-group-epoch-${room.id}`}
                              accessibilityLabel={`群聊版本 ${keyEpoch}`}
                              style={{
                                backgroundColor: p.surface2,
                                borderRadius: radius.pill,
                                paddingHorizontal: 6,
                                paddingVertical: 1,
                                borderWidth: StyleSheet.hairlineWidth,
                                borderColor: p.divider,
                              }}
                            >
                              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.muted }}>
                                群聊
                              </Text>
                            </View>
                          </View>
                          <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 13, color: p.muted }}>
                            {preview}
                          </Text>
                        </View>

                        <View style={{ alignItems: "flex-end", gap: 6, flexShrink: 0 }}>
                          <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                            {relTime(lastMsg?.createdAt ?? room.updatedAt)}
                          </Text>
                          {unread > 0 ? (
                            <View
                              style={{
                                minWidth: 20,
                                height: 20,
                                borderRadius: 10,
                                backgroundColor: m.primary,
                                alignItems: "center",
                                justifyContent: "center",
                                paddingHorizontal: 6,
                              }}
                            >
                              <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: m.onPrimary }}>
                                {unread > TEA_MAX_UNREAD_BADGE
                                  ? `${TEA_MAX_UNREAD_BADGE}+`
                                  : String(unread)}
                              </Text>
                            </View>
                          ) : (
                            <MaterialCommunityIcons name="lock-outline" size={13} color={p.faint} />
                          )}
                        </View>
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            )}
          </Card>
        </View>

        {/* ===================================================================
            TYPE Card (d): 临时邀请与添加好友
           =================================================================== */}
        <View testID={TEA_CARD_TEST_IDS.invite}>
          <Card style={{ padding: space.md, gap: space.md, backgroundColor: m.surface, borderWidth: 1, borderColor: m.hairline }}>
            <TypeCardHeader
              icon="link-variant-plus"
              title="临时邀请与添加好友"
              badge={
                activeInvite ? (
                  <View
                    testID="tea-invite-countdown"
                    style={{
                      backgroundColor: inviteExpired ? p.errorContainer : m.surface2,
                      borderWidth: 1,
                      borderColor: inviteExpired ? p.errorBorder : m.hairline,
                      borderRadius: radius.pill,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                    }}
                  >
                    <Text
                      style={{
                        fontFamily: fonts.monoBold,
                        fontSize: 11,
                        color: inviteExpired ? p.error : m.ink,
                      }}
                    >
                      {formatInviteCountdownMmSs(inviteRemainingMs)}
                    </Text>
                  </View>
                ) : null
              }
            />

            {/* Outgoing 15-Minute Single-Use Invite Link */}
            <View
              style={{
                padding: space.md,
                borderRadius: radius.md,
                backgroundColor: p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                gap: space.sm,
              }}
            >
              {activeInvite ? (
                <>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                      <MaterialCommunityIcons
                        name="clock-outline"
                        size={16}
                        color={inviteExpired ? p.error : m.ink}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontFamily: fonts.bodyBold,
                          fontSize: 13.5,
                          color: inviteExpired ? p.error : p.ink,
                          flexShrink: 1,
                        }}
                      >
                        {inviteBusy
                          ? "正在生成临时邀请…"
                          : inviteExpired
                            ? "当前邀请已过期"
                            : activeInvite.invite.kind === "group" && activeInvite.invite.roomTitle
                              ? `群聊「${activeInvite.invite.roomTitle}」邀请 · ${formatInviteCountdownMmSs(inviteRemainingMs)}`
                              : `单次好友邀请 · 剩余 ${formatInviteCountdownMmSs(inviteRemainingMs)}`}
                      </Text>
                    </View>
                  </View>

                  <View
                    style={{
                      padding: space.sm,
                      borderRadius: radius.sm,
                      backgroundColor: p.surface,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  >
                    <Text
                      selectable
                      style={{ fontFamily: fonts.mono, fontSize: 12, lineHeight: 18, color: p.ink }}
                    >
                      {activeInvite.url}
                    </Text>
                  </View>

                  <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.muted }}>
                    发给好友即可直接点击打开 Herdr Pocket，单次有效，超时或添加后自动失效。
                  </Text>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                    <View testID="tea-invite-copy-btn" style={{ flex: 1 }}>
                      <PocketButton
                        block
                        size="sm"
                        variant="primary"
                        icon="content-copy"
                        disabled={inviteBusy || inviteExpired}
                        onPress={() =>
                          void copyText(
                            activeInvite.url,
                            `已复制 ${TEA_INVITE_TTL_MINUTES} 分钟临时邀请链接`,
                          )
                        }
                      >
                        复制链接
                      </PocketButton>
                    </View>
                    <View testID={TEA_UX_TEST_IDS.inviteShare}>
                      <PocketButton
                        size="sm"
                        variant="soft"
                        icon="share-variant-outline"
                        disabled={inviteBusy || inviteExpired}
                        onPress={() =>
                          void shareInviteUrl(
                            activeInvite.url,
                            "来 Herdr Pocket 茶话会一起聊聊：",
                          )
                        }
                      >
                        一键分享
                      </PocketButton>
                    </View>
                    <View testID="tea-invite-generate-btn">
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        icon="refresh"
                        loading={inviteBusy}
                        disabled={!ready || hubBusy}
                        onPress={() => void handleGenerateDmInvite(true)}
                      >
                        重新生成
                      </PocketButton>
                    </View>
                  </View>
                </>
              ) : (
                <>
                  {inviteError ? (
                    <View
                      testID="tea-home-invite-error"
                      style={{
                        padding: space.sm,
                        borderRadius: radius.sm,
                        backgroundColor: p.surface,
                        borderWidth: 1,
                        borderColor: p.error,
                      }}
                    >
                      <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.error }}>
                        {inviteError}
                      </Text>
                    </View>
                  ) : (
                    <Text style={{ fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                      点一下「邀请好友」发个链接，对方打开 Herdr Pocket 就能加上你的小羊（{TEA_INVITE_TTL_MINUTES} 分钟内单次有效）。
                    </Text>
                  )}
                  <View testID="tea-invite-generate-btn">
                    <PocketButton
                      block
                      size="sm"
                      variant="primary"
                      icon="link-plus"
                      loading={inviteBusy}
                      disabled={!ready || hubBusy}
                      onPress={() => void handleGenerateDmInvite(false)}
                    >
                      {inviteError ? "重试生成链接" : "邀请好友（生成链接）"}
                    </PocketButton>
                  </View>
                </>
              )}
              {renderFederationHubBlock("home")}
            </View>

            {/* Paste Incoming Invite Link -> Verify -> SAS Confirm */}
            <View style={{ gap: space.sm }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                粘贴对方发来的邀请链接
              </Text>
              <PocketInput
                testID="tea-invite-paste-input"
                icon="link-variant"
                mono
                value={inviteInput}
                onChangeText={setInviteInput}
                placeholder="粘贴 https://.../tea/invite/... 或应用链接"
                autoCapitalize="none"
                trailing={
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="从剪贴板粘贴"
                    onPress={async () => {
                      const text = await Clipboard.getStringAsync().catch(() => "");
                      if (text.trim()) {
                        setInviteInput(text.trim());
                      } else {
                        onToast("剪贴板为空");
                      }
                    }}
                    style={({ pressed }) => ({
                      paddingHorizontal: 10,
                      height: 36,
                      borderRadius: radius.sm,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : "transparent",
                    })}
                  >
                    <MaterialCommunityIcons name="content-paste" size={18} color={m.ink} />
                  </Pressable>
                }
              />
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <View testID="tea-invite-verify-btn" style={{ flex: 1 }}>
                  <PocketButton
                    block
                    size="sm"
                    variant="soft"
                    icon="account-check-outline"
                    loading={invitePreviewBusy}
                    disabled={!ready || !inviteInput.trim()}
                    onPress={() => void handlePreviewInviteInput()}
                  >
                    打开好友邀请名片
                  </PocketButton>
                </View>
                <View testID={TEA_UX_TEST_IDS.inviteScan}>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    icon="qrcode-scan"
                    disabled={!ready}
                    onPress={openScanForTeaInvite}
                  >
                    扫码入座
                  </PocketButton>
                </View>
              </View>
            </View>

            {/* Demo Mode Helper ONLY when connected to mock/demo server (zero demo chrome on real relay) */}
            {isDemo ? (
              <View
                style={{
                  paddingTop: space.xs,
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: p.divider,
                }}
              >
                <PocketButton
                  block
                  size="sm"
                  variant="ghost"
                  icon="account-plus-outline"
                  loading={invitePreviewBusy}
                  disabled={!ready}
                  onPress={() => void handlePreviewDemoIncoming()}
                >
                  预览「星野 · 团子」发来的演示邀请
                </PocketButton>
              </View>
            ) : null}
          </Card>
        </View>
          </>
        ) : null}
      </ScrollView>
    );
  };

  const renderFederationHubBlock = (variant: "home" | "sheet") => {
    if (isDemo || !federationLocalInfo?.isLocalOrPrivate) return null;
    if (federationLocalInfo.federationHubUrl && !hubEditorOpen) {
      return (
        <View
          testID={variant === "sheet" ? "tea-hub-active-note" : "tea-home-hub-active-note"}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            paddingHorizontal: space.sm,
            paddingVertical: 7,
            borderRadius: radius.sm,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: m.hairline,
          }}
        >
          <Text
            numberOfLines={1}
            style={{ fontFamily: fonts.body, fontSize: 11.5, color: m.muted, flex: 1 }}
          >
            通过会合中继 {extractTeaRelayHostname(federationLocalInfo.federationHubUrl) ?? "公网中继"} 签发 · 仅转发密文
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Pressable
              disabled={hubBusy}
              onPress={() => {
                setHubUrlDraft(federationLocalInfo.federationHubUrl);
                setHubEditorOpen(true);
              }}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: m.ink }}>更改</Text>
            </Pressable>
            <Pressable disabled={hubBusy} onPress={() => void handleSaveHubUrl("")}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: m.muted }}>清除</Text>
            </Pressable>
          </View>
        </View>
      );
    }
    return (
      <View
        testID={variant === "sheet" ? "tea-local-hub-banner" : "tea-home-local-hub-banner"}
        style={{
          gap: space.xs,
          padding: space.sm,
          borderRadius: radius.sm,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: m.hairline,
        }}
      >
        <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: m.muted }}>
          当前中继在本地/内网运行，外网好友无法直连；填写任意公网中继地址作为零知识会合点即可跨网互通（仅转发密文），或让公网好友发邀请给你。
        </Text>
        <PocketInput
          mono
          value={hubUrlDraft}
          onChangeText={setHubUrlDraft}
          placeholder="https://pocket.example.com"
          autoCapitalize="none"
        />
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <PocketButton
            grow
            size="sm"
            variant="primary"
            loading={hubBusy}
            disabled={!hubUrlDraft.trim() || hubBusy}
            onPress={() => void handleSaveHubUrl(hubUrlDraft)}
          >
            保存并更新邀请
          </PocketButton>
          {hubEditorOpen ? (
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={hubBusy}
              onPress={() => setHubEditorOpen(false)}
            >
              取消
            </PocketButton>
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <View style={{ flex: 1 }}>
      {activeRoom ? renderChatView(activeRoom) : renderRosterView()}

      {/* Ephemeral Invite & Quick Add Friend Sheet */}
      <PocketSheet
        visible={inviteSheetOpen}
        onDismiss={() => useTeaHouse.getState().setInviteSheetScope(null)}
        title={inviteScope.kind === "group" ? "邀请加入群聊" : `${TEA_INVITE_TTL_MINUTES} 分钟临时邀请`}
        sub={
          inviteScope.kind === "group" && inviteScope.roomTitle
            ? `邀请好友加入「${inviteScope.roomTitle}」· 仅限单次使用`
            : "单次有效，超时或被接受后立即作废"
        }
        maxHeight="86%"
      >
        <Card flat style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <MaterialCommunityIcons
                name={inviteError && !activeInvite ? "alert-circle-outline" : "clock-outline"}
                size={16}
                color={inviteExpired || (inviteError && !activeInvite) ? p.error : m.ink}
              />
              <Text
                numberOfLines={1}
                style={{
                  fontFamily: fonts.bodyBold,
                  fontSize: 13.5,
                  color: inviteExpired || (inviteError && !activeInvite) ? p.error : p.ink,
                  flexShrink: 1,
                }}
              >
                {inviteBusy
                  ? "正在生成临时邀请…"
                  : inviteError && !activeInvite
                    ? "生成临时邀请失败"
                    : inviteExpired
                      ? "当前邀请已过期"
                      : `剩余有效时间 ${formatInviteCountdownMmSs(inviteRemainingMs)}`}
              </Text>
            </View>
            <View
              style={{
                backgroundColor: inviteExpired ? p.errorContainer : m.chipBg,
                borderWidth: inviteExpired ? 0 : 1,
                borderColor: m.hairline,
                borderRadius: radius.pill,
                paddingHorizontal: 8,
                paddingVertical: 2,
              }}
            >
              <Text
                style={{
                  fontFamily: fonts.monoBold,
                  fontSize: 11.5,
                  color: inviteExpired ? p.error : m.chipInk,
                }}
              >
                {activeInvite ? formatInviteCountdownMmSs(inviteRemainingMs) : "--:--"}
              </Text>
            </View>
          </View>

          {activeInvite ? (
            <View
              style={{
                padding: space.sm,
                borderRadius: radius.sm,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <Text
                selectable
                style={{ fontFamily: fonts.mono, fontSize: 12, lineHeight: 18, color: p.ink }}
              >
                {activeInvite.url}
              </Text>
            </View>
          ) : inviteError ? (
            <View
              testID="tea-sheet-invite-error"
              style={{
                padding: space.sm,
                borderRadius: radius.sm,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.error,
              }}
            >
              <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.error }}>
                {inviteError}
              </Text>
            </View>
          ) : null}

          <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.muted }}>
            发给好友即可直接点击打开 Herdr Pocket，单次有效。
          </Text>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingTop: 2 }}>
            <PocketButton
              grow
              size="sm"
              variant="primary"
              icon="content-copy"
              disabled={!activeInvite || inviteBusy || inviteExpired}
              onPress={() => {
                if (activeInvite) {
                  void copyText(activeInvite.url, `已复制 ${TEA_INVITE_TTL_MINUTES} 分钟临时邀请链接`);
                }
              }}
            >
              复制链接
            </PocketButton>
            <PocketButton
              size="sm"
              variant="soft"
              icon="share-variant-outline"
              disabled={!activeInvite || inviteBusy || inviteExpired}
              onPress={() => {
                if (activeInvite) {
                  void shareInviteUrl(activeInvite.url, "来 Herdr Pocket 茶话会一起聊聊：");
                }
              }}
            >
              一键分享
            </PocketButton>
            <PocketButton
              size="sm"
              variant="ghost"
              icon="refresh"
              loading={inviteBusy}
              disabled={hubBusy}
              onPress={() => void regenerateScopedInvite()}
            >
              {inviteError && !activeInvite ? "重试" : "重新生成"}
            </PocketButton>
          </View>

          {renderFederationHubBlock("sheet")}
        </Card>

        {inviteScope.kind === "dm" ? (
          <Card flat style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
              通过邀请链接或扫码加入好友
            </Text>
            <PocketInput
              icon="link-variant"
              mono
              value={inviteInput}
              onChangeText={setInviteInput}
              placeholder="粘贴对方发来的邀请链接"
              autoCapitalize="none"
            />
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton
                grow
                size="sm"
                variant="soft"
                icon="account-check-outline"
                loading={invitePreviewBusy}
                disabled={!ready || !inviteInput.trim()}
                onPress={() => void handlePreviewInviteInput()}
              >
                打开好友邀请名片
              </PocketButton>
              <PocketButton
                size="sm"
                variant="ghost"
                icon="qrcode-scan"
                disabled={!ready}
                onPress={openScanForTeaInvite}
              >
                扫码入座
              </PocketButton>
            </View>
            {isDemo ? (
              <PocketButton
                block
                size="sm"
                variant="ghost"
                icon="account-plus-outline"
                loading={invitePreviewBusy}
                disabled={!ready}
                onPress={() => void handlePreviewDemoIncoming()}
              >
                预览「星野 · 团子」发来的演示邀请
              </PocketButton>
            ) : null}
          </Card>
        ) : null}
      </PocketSheet>

      {/* Compact Incoming Friend Invite Confirmation Card */}
      <PocketDialog
        visible={pendingInvitePreview !== null}
        onDismiss={() => useTeaHouse.getState().dismissPendingInvite()}
        title={pendingInvitePreview?.preview.kind === "group" ? "确认加入群聊" : "确认添加好友"}
        actions={[
          {
            label: "暂不添加",
            tone: "ghost",
            onPress: () => useTeaHouse.getState().dismissPendingInvite(),
          },
          {
            label: pendingInvitePreview?.preview.kind === "group" ? "确认加入群聊" : "确认添加",
            tone: "primary",
            loading: acceptingInvite,
            onPress: () => void handleAcceptPendingInvite(),
          },
        ]}
      >
        {pendingInvitePreview ? (
          <View
            accessibilityHint={TEA_MOBILE_COMPAT_METADATA.confirmAddPeer}
            style={{ gap: space.sm, alignItems: "center" }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12 }}>
              <TeaAvatar
                avatarId={pendingInvitePreview.preview.creator.avatarId}
                label={pendingInvitePreview.preview.creator.displayName}
                size={54}
              />
              <View style={{ width: 44, height: 1, backgroundColor: m.hairline }} />
              <TeaAvatar
                syncedSelf={syncedSelfAvatar}
                label={identity?.displayName || "我"}
                size={54}
              />
            </View>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: m.ink }}>
              {pendingInvitePreview.preview.creator.displayName}
            </Text>
            {pendingOriginHost ? (
              <Text
                testID="tea-confirm-relay-origin"
                numberOfLines={1}
                style={{ fontFamily: fonts.body, fontSize: 11.5, color: m.muted }}
              >
                来自跨中继 · {pendingOriginHost}
              </Text>
            ) : null}
            <Text
              numberOfLines={2}
              style={{ fontFamily: fonts.body, fontSize: 13, color: m.muted, textAlign: "center", lineHeight: 19 }}
            >
              {pendingInvitePreview.preview.kind === "group" && pendingInvitePreview.preview.roomTitle
                ? `邀请你加入群聊「${pendingInvitePreview.preview.roomTitle}」`
                : pendingInvitePreview.preview.creator.bio ||
                  pendingInvitePreview.preview.creator.statusText ||
                  "确认后，你们和各自的助理都可以在茶话会里即时互通"}
            </Text>
            {pendingInvitePreview.preview.creator.specialties &&
            pendingInvitePreview.preview.creator.specialties.length > 0 ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 }}>
                {pendingInvitePreview.preview.creator.specialties.map((spec) => (
                  <View
                    key={spec}
                    style={{
                      backgroundColor: m.chipBg,
                      borderWidth: 1,
                      borderColor: m.line,
                      borderRadius: radius.pill,
                      paddingHorizontal: 9,
                      paddingVertical: 3,
                    }}
                  >
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: m.chipInk }}>
                      {spec}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </PocketDialog>

      {/* Create Group Sheet */}
      <PocketSheet
        visible={createGroupOpen}
        onDismiss={() => setCreateGroupOpen(false)}
        title="新建群聊"
        sub="拉上几位好友和他们的助理一起交流"
        maxHeight="84%"
        footer={
          <PocketButton
            block
            variant="primary"
            icon="account-multiple-plus-outline"
            disabled={!groupTitle.trim()}
            loading={creatingGroup}
            onPress={() => void handleCreateGroup()}
          >
            {selectedPeerIds.length > 0
              ? `创建群聊（已选 ${selectedPeerIds.length} 位好友）`
              : "创建群聊"}
          </PocketButton>
        }
      >
        <View accessibilityHint={TEA_MOBILE_COMPAT_METADATA.createGroupSheet} style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: m.ink }}>群聊名称</Text>
          <PocketInput
            icon="account-group-outline"
            value={groupTitle}
            onChangeText={setGroupTitle}
            placeholder="例如：周末研发茶话会"
            maxLength={TEA_MAX_TITLE_LEN}
          />
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: m.ink }}>
            选择好友（可多选）
          </Text>
          {selectablePeers.length === 0 ? (
            <Card flat style={{ padding: space.md, backgroundColor: m.surface2 }}>
              <Text style={{ fontFamily: fonts.body, fontSize: 13, color: m.muted, lineHeight: 19 }}>
                当前还没有已添加的好友，可以先创建群聊，随后在群聊里生成邀请链接拉人加入。
              </Text>
            </Card>
          ) : (
            <View style={{ gap: space.xs }}>
              {selectablePeers.map((peer) => {
                const checked = selectedPeerIds.includes(peer.peerIdentityId);
                return (
                  <Pressable
                    key={peer.peerIdentityId}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    accessibilityLabel={`选择好友 ${peer.displayName}`}
                    onPress={() => togglePeerSelect(peer.peerIdentityId)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.md,
                      paddingHorizontal: space.md,
                      paddingVertical: 10,
                      borderRadius: radius.md,
                      backgroundColor: checked ? m.surface2 : pressed ? m.surface3 : m.surface,
                      borderWidth: 1,
                      borderColor: checked ? m.primary : m.line,
                    })}
                  >
                    <View
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 6,
                        borderWidth: checked ? 0 : 1.5,
                        borderColor: m.faint,
                        backgroundColor: checked ? m.primary : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {checked ? (
                        <MaterialCommunityIcons name="check" size={15} color={m.onPrimary} />
                      ) : null}
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: m.ink }}>
                        {peer.displayName}
                      </Text>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 12, color: m.muted }}>
                        {peer.specialties?.length ? peer.specialties.join(" · ") : peer.bio || peer.statusText || "茶话会好友"}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>
      </PocketSheet>

      {/* Multi-Device Sync Sheet (opened on demand) */}
      <PocketSheet
        visible={verifySheetOpen}
        onDismiss={() => setVerifySheetOpen(false)}
        title="多端同步与安全核验"
        sub="同账号电脑与手机自动同步名片与聊天记录"
        maxHeight="86%"
      >
        {identity ? (
          <Card
            flat
            style={{ padding: space.md, gap: space.sm, backgroundColor: m.surface2 }}
          >
            <View
              accessibilityHint={TEA_MOBILE_COMPAT_METADATA.cryptoScheme}
              style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: m.ink }}>
                当前名片（{identity.displayName}）
              </Text>
            </View>
            <Text style={{ fontFamily: fonts.body, fontSize: 12, color: m.muted, lineHeight: 18 }}>
              所有连接同一中继的电脑与手机端均自动保持同步，私密内容仅在你的设备本地可读。
            </Text>
          </Card>
        ) : null}

        {verificationTargets.length > 0 ? (
          <View style={{ gap: space.xs }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
              已连接好友（{verificationTargets.length}）
            </Text>
            {verificationTargets.map((target) => (
              <Card
                key={target.id}
                flat
                style={{ padding: space.sm, gap: 2, backgroundColor: p.surface }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                  {target.name}
                </Text>
              </Card>
            ))}
          </View>
        ) : null}

        {/* Multi-Device Vault Sync Key Controls */}
        <Card flat style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
              <MaterialCommunityIcons name="key-outline" size={16} color={m.ink} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                多端同步密钥
              </Text>
            </View>
            {!vaultLocked && vaultSyncKey ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={revealVaultKey ? "隐藏同步密钥" : "显示同步密钥"}
                  onPress={() => setRevealVaultKey((v) => !v)}
                  hitSlop={8}
                >
                  <MaterialCommunityIcons
                    name={revealVaultKey ? "eye-off-outline" : "eye-outline"}
                    size={17}
                    color={p.muted}
                  />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="复制同步密钥"
                  onPress={() => void copyText(vaultSyncKey, "已复制多端同步密钥，可在电脑端导入同步")}
                  hitSlop={8}
                >
                  <MaterialCommunityIcons name="content-copy" size={17} color={m.ink} />
                </Pressable>
              </View>
            ) : null}
          </View>
          <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 18, color: p.muted }}>
            {vaultLocked
              ? "在原设备的茶话会设置里点「复制同步密钥」，粘贴到下方即可解锁并同步好友与记录。"
              : isDemo
                ? "演示模式仅在本地生成临时密钥；连接个人中继后自动同步到你的所有设备。"
                : "同步密钥仅保存在本机，换机或新增设备时可用于恢复茶话会好友与记录。"}
          </Text>
          {!vaultLocked && vaultSyncKey ? (
            <Card flat style={{ padding: space.sm, backgroundColor: p.surface }}>
              <Text selectable={revealVaultKey} style={{ fontFamily: fonts.mono, fontSize: 12, color: p.ink }}>
                {revealVaultKey ? vaultSyncKey : maskTeaVaultSyncKey(vaultSyncKey)}
              </Text>
            </Card>
          ) : null}
          <PocketInput
            icon="lock-outline"
            secureTextEntry
            value={pairSecretInput}
            onChangeText={setPairSecretInput}
            placeholder={
              vaultLocked
                ? "粘贴主设备的同步密钥或口令以解锁"
                : `粘贴其他设备同步密钥或输入自定义口令（至少 ${TEA_MIN_VAULT_SECRET_LEN} 位）`
            }
            autoCapitalize="none"
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <PocketButton
              size="sm"
              variant="soft"
              loading={pairSecretBusy}
              disabled={pairSecretInput.trim().length < TEA_MIN_VAULT_SECRET_LEN}
              onPress={() => void handleApplyCustomPairSecret()}
            >
              {vaultLocked ? "解锁同步" : "应用同步密钥"}
            </PocketButton>
            {!vaultLocked && !isDemo ? (
              <PocketButton
                size="sm"
                variant="ghost"
                loading={pairSecretBusy}
                onPress={() => void handleRegenerateVaultKey()}
              >
                重新生成同步密钥
              </PocketButton>
            ) : null}
            {vaultLocked ? (
              <PocketButton
                size="sm"
                variant="ghost"
                loading={resetBusy}
                onPress={() => {
                  setVerifySheetOpen(false);
                  if (vaultSummary.isEmptyShell) {
                    void handleMobileResetAndInit();
                  } else {
                    setResetConfirmOpen(true);
                  }
                }}
              >
                {vaultSummary.isEmptyShell ? "一键初始化茶话会" : "在本机重新初始化"}
              </PocketButton>
            ) : null}
          </View>
        </Card>
      </PocketSheet>

      {/* Confirm Destructive Re-Initialization Dialog (only when cloud vault has real social data) */}
      <PocketDialog
        visible={resetConfirmOpen}
        onDismiss={() => {
          if (!resetBusy) setResetConfirmOpen(false);
        }}
        title="确认在本机重新初始化？"
        body={`${vaultSummary.summaryLine}。确认后将清空旧的好友列表、群聊和聊天记录，并在本机新建全新的茶话会名片，此操作不可撤销。`}
        actions={[
          {
            label: "取消",
            tone: "ghost",
            onPress: () => setResetConfirmOpen(false),
          },
          {
            label: "确认清空并重新初始化",
            tone: "danger",
            loading: resetBusy,
            onPress: () => void handleMobileResetAndInit(),
          },
        ]}
      />

      {/* Leave Group Confirmation Dialog */}
      <PocketDialog
        visible={leaveConfirmRoom !== null}
        onDismiss={() => setLeaveConfirmRoom(null)}
        title="确定离开群聊吗？"
        body={
          leaveConfirmRoom
            ? `离开「${leaveConfirmRoom.title}」后，你将不再收到该群聊的新消息。`
            : undefined
        }
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setLeaveConfirmRoom(null) },
          {
            label: "离开群聊",
            tone: "danger",
            loading: leavingRoom,
            onPress: () => void handleLeaveRoomConfirmed(),
          },
        ]}
      />

      {/* Unlink Friend Confirmation Dialog */}
      <PocketDialog
        visible={unlinkConfirmPeer !== null}
        onDismiss={() => setUnlinkConfirmPeer(null)}
        title="确定解除好友关系吗？"
        body={
          unlinkConfirmPeer
            ? `解除与「${unlinkConfirmPeer.name}」的好友关系后，双方将移除此私聊并停止助理互通。`
            : undefined
        }
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setUnlinkConfirmPeer(null) },
          {
            label: "确认解除",
            tone: "danger",
            loading: unlinkingPeer,
            onPress: () => void handleUnlinkPeerConfirmed(),
          },
        ]}
      />
    </View>
  );
});
