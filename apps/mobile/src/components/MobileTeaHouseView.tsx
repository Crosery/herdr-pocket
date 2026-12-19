import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Keyboard,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import type {
  TeaDecryptedMessage,
  TeaInviteKind,
  TeaPeerView,
  TeaRoomSummary,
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
import { relTime } from "../lib/format";
import { useTeaHouse } from "../lib/teaHouse";
import {
  filterPeersExcludingSelf,
  filterPinnedPeersExcludingSelf,
  filterTeaRooms,
  formatInviteCountdownMmSs,
  formatTeaClock,
  formatTeaRoomPreview,
  maskTeaVaultSyncKey,
  resolveTeaDmCounterpart,
  resolveTeaDmRoomId,
  resolveTeaMonogram,
  resolveTeaRoomTitle,
  type TeaRosterFilter,
} from "../lib/teaHouseHelpers";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

const ROSTER_FILTERS: readonly { key: TeaRosterFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "dm", label: "茶友" },
  { key: "group", label: "茶桌群聊" },
];

export interface MobileTeaHouseViewProps {
  padLeft: number;
  padRight: number;
  bottomPad: number;
  onToast: (message: string) => void;
}

export const MobileTeaHouseView = memo(function MobileTeaHouseView({
  padLeft,
  padRight,
  bottomPad,
  onToast,
}: MobileTeaHouseViewProps) {
  const p = usePalette();

  const ready = useTeaHouse((s) => s.ready);
  const initializing = useTeaHouse((s) => s.initializing);
  const vaultLocked = useTeaHouse((s) => s.vaultLocked);
  const error = useTeaHouse((s) => s.error);
  const isDemo = useTeaHouse((s) => s.isDemo);
  const identity = useTeaHouse((s) => s.identity);
  const peers = useTeaHouse((s) => s.peers);
  const rooms = useTeaHouse((s) => s.rooms);
  const messagesByRoom = useTeaHouse((s) => s.messagesByRoom);
  const unreadByRoom = useTeaHouse((s) => s.unreadByRoom);
  const activeRoomId = useTeaHouse((s) => s.activeRoomId);
  const activeInvite = useTeaHouse((s) => s.activeInvite);
  const pendingInvitePreview = useTeaHouse((s) => s.pendingInvitePreview);
  const queuedInviteLink = useTeaHouse((s) => s.queuedInviteLink);
  const vaultSyncKey = useTeaHouse((s) => s.vaultSyncKey);

  const [filter, setFilter] = useState<TeaRosterFilter>("all");
  const [refreshing, setRefreshing] = useState(false);

  // Sheet & dialog states
  const [inviteSheetOpen, setInviteSheetOpen] = useState(false);
  const [inviteScope, setInviteScope] = useState<{ kind: TeaInviteKind; roomId?: string; roomTitle?: string }>({
    kind: "dm",
  });
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteInput, setInviteInput] = useState("");
  const [invitePreviewBusy, setInvitePreviewBusy] = useState(false);
  const [acceptingInvite, setAcceptingInvite] = useState(false);

  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [groupTitle, setGroupTitle] = useState("");
  const [selectedPeerIds, setSelectedPeerIds] = useState<string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);

  const [verifySheetOpen, setVerifySheetOpen] = useState(false);
  const [pairSecretInput, setPairSecretInput] = useState("");
  const [revealVaultKey, setRevealVaultKey] = useState(false);
  const [pairSecretBusy, setPairSecretBusy] = useState(false);

  const [leaveConfirmRoom, setLeaveConfirmRoom] = useState<TeaRoomSummary | null>(null);
  const [leavingRoom, setLeavingRoom] = useState(false);

  // Composer state for active room
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const chatListRef = useRef<FlatList<TeaDecryptedMessage>>(null);

  // Ephemeral invite countdown clock (runs ONLY while Invite Sheet is open with an active invite).
  const [countdownNow, setCountdownNow] = useState(() => Date.now());
  useEffect(() => {
    if (!inviteSheetOpen || !activeInvite) return;
    setCountdownNow(Date.now());
    const timer = setInterval(() => setCountdownNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [inviteSheetOpen, activeInvite]);

  // Lazily initialize Tea House ONLY when this view mounts (and teaHouseEnabled is true).
  useEffect(() => {
    void useTeaHouse.getState().ensureInitialized();
  }, []);

  // Automatically preview any queued deep-link invite once Tea House is ready.
  useEffect(() => {
    if (!ready || !queuedInviteLink) return;
    void useTeaHouse
      .getState()
      .consumeQueuedInviteLink()
      .catch((err: unknown) => {
        onToast(err instanceof Error ? err.message : "邀请链接核验失败");
      });
  }, [ready, queuedInviteLink, onToast]);

  // Dismiss invite sheet before showing confirmation dialog (prevents iOS modal stacking conflict).
  useEffect(() => {
    if (pendingInvitePreview) {
      setInviteSheetOpen(false);
    }
  }, [pendingInvitePreview]);

  // Isolate composer draft per room when switching conversations.
  useEffect(() => {
    setDraft("");
  }, [activeRoomId]);

  const activeRoom = useMemo(
    () => (activeRoomId ? rooms.find((r) => r.id === activeRoomId) ?? null : null),
    [rooms, activeRoomId],
  );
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
  const filteredRooms = useMemo(() => filterTeaRooms(rooms, filter), [rooms, filter]);

  const peerById = useMemo(() => {
    const map = new Map<string, TeaPeerView>();
    for (const peer of peers) map.set(peer.peerIdentityId, peer);
    return map;
  }, [peers]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void useTeaHouse
      .getState()
      .syncAll()
      .finally(() => setRefreshing(false));
  }, []);

  const openInviteSheet = useCallback(
    async (kind: TeaInviteKind, roomId?: string, roomTitle?: string) => {
      Keyboard.dismiss();
      setInviteScope({ kind, roomId, roomTitle });
      setInviteInput("");
      setInviteSheetOpen(true);
      const current = useTeaHouse.getState().activeInvite;
      const matchesScope =
        current &&
        current.invite.kind === kind &&
        (current.invite.roomId ?? undefined) === (roomId ?? undefined) &&
        current.invite.expiresAt > Date.now() + 5_000;
      if (!matchesScope) {
        setInviteBusy(true);
        try {
          await useTeaHouse.getState().createInvite(kind, roomId);
        } catch (err) {
          onToast(err instanceof Error ? err.message : "生成邀请链接失败");
        } finally {
          setInviteBusy(false);
        }
      }
    },
    [onToast],
  );

  const regenerateInvite = useCallback(async () => {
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

  const handlePreviewInviteInput = useCallback(async () => {
    const raw = inviteInput.trim();
    if (!raw) {
      onToast("请先粘贴对方发来的邀请链接或口令");
      return;
    }
    setInvitePreviewBusy(true);
    try {
      await useTeaHouse.getState().previewInvite(raw);
      setInviteSheetOpen(false);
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
      setInviteSheetOpen(false);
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
          : `已与「${accepted.peer.displayName}」建立端到端加密会话`,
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
      onToast("请输入茶桌群聊名称");
      return;
    }
    setCreatingGroup(true);
    try {
      const created = await useTeaHouse.getState().createGroup(title, selectedPeerIds);
      setCreateGroupOpen(false);
      setGroupTitle("");
      setSelectedPeerIds([]);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      onToast(`已创建端到端加密群聊「${created.title}」`);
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
      onToast(err instanceof Error ? err.message : "发送加密消息失败");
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
      onToast(`已离开茶桌「${title}」，群发送者密钥将自动轮换`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "离开群聊失败");
    } finally {
      setLeavingRoom(false);
    }
  }, [leaveConfirmRoom, onToast]);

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
    if (clean.length < 8) {
      onToast("同步密钥或口令至少需要 8 个字符");
      return;
    }
    setPairSecretBusy(true);
    try {
      const wasLocked = useTeaHouse.getState().vaultLocked;
      const ok = await useTeaHouse.getState().setCustomPairSecret(clean);
      setPairSecretInput("");
      if (ok) {
        onToast(wasLocked ? "多端加密密钥保险箱已解锁并同步" : "已用新同步密钥重新加密多端密钥保险箱");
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
      onToast("已生成新的 256 位随机同步密钥并重新加密云端保险箱");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "重新生成同步密钥失败");
    } finally {
      setPairSecretBusy(false);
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
    const subtitle =
      room.kind === "dm"
        ? "端到端加密 · 已验签"
        : `茶桌群聊 · ${activeMembersCount} 人 · 发送者密钥`;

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
            accessibilityRole="button"
            accessibilityLabel="返回茶会列表"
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

          <View style={{ flex: 1, minWidth: 0 }}>
            <Text
              numberOfLines={1}
              style={{ fontFamily: fonts.bodyBold, fontSize: 15.5, color: p.ink }}
            >
              {roomTitle}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 1 }}>
              <MaterialCommunityIcons name="lock-check-outline" size={12.5} color={p.mint} />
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
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="shield-check-outline" size={18} color={p.accentText} />
          </Pressable>

          {room.kind === "group" ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="邀请新茶友入群"
                hitSlop={6}
                onPress={() => void openInviteSheet("group", room.id, room.title)}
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
                <MaterialCommunityIcons name="account-plus-outline" size={18} color={p.ink} />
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
              tintColor={p.accentText}
              colors={[p.primary]}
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
                  backgroundColor: p.mintContainer,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name="shield-lock-outline" size={24} color={p.mint} />
              </View>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, textAlign: "center" }}>
                端到端加密会话已就绪
              </Text>
              <Text style={{ fontFamily: fonts.body, fontSize: 13, lineHeight: 19, color: p.muted, textAlign: "center" }}>
                消息仅在双端本地加解密，中继服务器只转发密文，无法读取任何聊天内容。
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const mine = item.senderIdentityId === identity?.identityId;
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
                      color: p.muted,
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
                        ? p.primary
                        : p.surface,
                    borderWidth: mine && item.verified ? 0 : 1,
                    borderColor: !item.verified ? p.errorBorder : p.divider,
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
                          ? p.onPrimary
                          : p.ink,
                    }}
                  >
                    {item.verified ? item.text : "消息验签或解密未通过，已拒绝展示"}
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
                    <MaterialCommunityIcons
                      name={item.verified ? "lock-check-outline" : "shield-lock-outline"}
                      size={11}
                      color={!item.verified ? p.error : mine ? p.onPrimary : p.faint}
                      style={{ opacity: mine ? 0.78 : 1 }}
                    />
                    <Text
                      style={{
                        fontFamily: fonts.mono,
                        fontSize: 10.5,
                        color: !item.verified ? p.error : mine ? p.onPrimary : p.faint,
                        opacity: mine ? 0.8 : 1,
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
              placeholder="输入端到端加密消息…"
              placeholderTextColor={p.faint}
              multiline
              accessibilityLabel="输入茶会加密消息"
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
            a11y="发送加密消息"
          />
        </View>
      </PocketKeyboardAvoidingView>
    );
  };

  // -------------------------------------------------------------------------
  // Roster View (Own Card, Pinned Strip, Filter Pills, DM & Group Room List)
  // -------------------------------------------------------------------------
  const renderRosterView = () => (
    <ScrollView
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={p.accentText}
          colors={[p.primary]}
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
      {/* Error / Unlock Banner */}
      {error ? (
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

      {/* Own Identity Card & Top Action Bar */}
      <Card style={{ padding: space.md, gap: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
          <View
            style={{
              width: 46,
              height: 46,
              borderRadius: 23,
              backgroundColor: p.accentContainer,
              borderWidth: 1,
              borderColor: p.accentBorder,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 18, color: p.accentText }}>
              {resolveTeaMonogram(identity?.displayName ?? "茶")}
            </Text>
          </View>

          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Text
                numberOfLines={1}
                style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink, flexShrink: 1 }}
              >
                {identity?.displayName ?? (initializing ? "正在初始化加密身份…" : "茶会名片")}
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  backgroundColor: p.mintContainer,
                  borderRadius: radius.pill,
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                }}
              >
                <MaterialCommunityIcons name="lock-check-outline" size={11.5} color={p.mint} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.mint }}>
                  {isDemo ? "演示加密" : "端到端加密"}
                </Text>
              </View>
            </View>

            {identity ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`我的安全指纹 ${identity.fingerprint}，点按复制`}
                onPress={() => void copyText(identity.fingerprint, "已复制我的安全指纹")}
                style={({ pressed }) => ({
                  alignSelf: "flex-start",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderRadius: radius.pill,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  maxWidth: "100%",
                })}
              >
                <MaterialCommunityIcons name="fingerprint" size={12.5} color={p.muted} />
                <Text
                  numberOfLines={1}
                  style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted, flexShrink: 1 }}
                >
                  {identity.fingerprint}
                </Text>
              </Pressable>
            ) : initializing ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <PocketSpinner size={14} />
                <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>
                  正在解锁多端加密密钥保险箱…
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        {/* Action Row: + 邀请 / + 建群 / 安全核验 */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <PocketButton
            size="sm"
            variant="primary"
            icon="plus"
            disabled={!ready}
            onPress={() => void openInviteSheet("dm")}
          >
            邀请
          </PocketButton>
          <PocketButton
            size="sm"
            variant="soft"
            icon="account-multiple-plus-outline"
            disabled={!ready}
            onPress={() => {
              setGroupTitle("");
              setSelectedPeerIds([]);
              setCreateGroupOpen(true);
            }}
          >
            建群
          </PocketButton>
          <PocketButton
            size="sm"
            variant="ghost"
            icon="shield-check-outline"
            disabled={!ready && !error}
            onPress={() => setVerifySheetOpen(true)}
          >
            安全核验
          </PocketButton>
        </View>
      </Card>

      {/* Pinned Friends Horizontal Strip (strictly excludes self) */}
      {pinnedPeers.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <Text
            style={{
              fontFamily: fonts.bodySemi,
              fontSize: 12.5,
              color: p.muted,
              paddingHorizontal: 2,
            }}
          >
            置顶茶友
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: space.sm, paddingVertical: 2 }}
          >
            {pinnedPeers.map((peer) => (
              <Pressable
                key={peer.peerIdentityId}
                accessibilityRole="button"
                accessibilityLabel={`打开与 ${peer.displayName} 的加密私聊`}
                onPress={() => handleOpenDmForPeer(peer)}
                style={({ pressed }) => ({
                  width: 82,
                  alignItems: "center",
                  gap: 6,
                  paddingVertical: space.sm,
                  paddingHorizontal: 6,
                  borderRadius: radius.md,
                  backgroundColor: pressed ? p.surface3 : p.surface,
                  borderWidth: 1,
                  borderColor: p.divider,
                })}
              >
                <View
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 20,
                    backgroundColor: p.accentContainer,
                    borderWidth: 1,
                    borderColor: p.accentBorder,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.accentText }}>
                    {resolveTeaMonogram(peer.displayName)}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink, maxWidth: 70 }}
                >
                  {peer.displayName}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{ fontFamily: fonts.body, fontSize: 10.5, color: p.muted, maxWidth: 70 }}
                >
                  {peer.status || "已验签"}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}

      {/* Filter Pills: 全部 / 茶友 / 茶桌群聊 */}
      <View
        accessibilityRole="tablist"
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}
      >
        {ROSTER_FILTERS.map((item) => {
          const active = filter === item.key;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => setFilter(item.key)}
              style={({ pressed }) => ({
                paddingHorizontal: 13,
                paddingVertical: 7,
                borderRadius: radius.pill,
                backgroundColor: active ? p.primary : pressed ? p.surface3 : p.surface,
                borderWidth: active ? 0 : 1,
                borderColor: p.divider,
              })}
            >
              <Text
                style={{
                  fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                  fontSize: 12.5,
                  color: active ? p.onPrimary : p.muted,
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Room List */}
      {initializing && !ready && rooms.length === 0 ? (
        <Card flat style={{ padding: space.xl, alignItems: "center", gap: space.sm }}>
          <PocketSpinner size={24} />
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.muted }}>
            正在同步茶会好友与端到端加密消息…
          </Text>
        </Card>
      ) : filteredRooms.length === 0 ? (
        <Card flat style={{ padding: space.xl, alignItems: "center", gap: space.sm }}>
          <MaterialCommunityIcons name="tea-outline" size={32} color={p.muted} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>
            {filter === "group" ? "还没有茶桌群聊" : "暂无茶会会话"}
          </Text>
          <Text style={{ fontFamily: fonts.body, fontSize: 13, color: p.muted, textAlign: "center", lineHeight: 19 }}>
            {filter === "group"
              ? "点击上方「建群」，挑选茶友组建发送者密钥端到端加密群聊。"
              : "点击上方「邀请」生成 15 分钟单次有效链接，或粘贴对方发来的邀请口令。"}
          </Text>
        </Card>
      ) : (
        <Card style={{ overflow: "hidden", paddingVertical: space.xs }}>
          {filteredRooms.map((room, idx) => {
            const title = resolveTeaRoomTitle(room, identity?.identityId);
            const roomMsgs = messagesByRoom[room.id];
            const preview = formatTeaRoomPreview(roomMsgs);
            const lastMsg = roomMsgs?.[roomMsgs.length - 1];
            const unread = unreadByRoom[room.id] ?? 0;
            const dmPeer = resolveTeaDmCounterpart(room, identity?.identityId);
            const peerRecord = dmPeer ? peerById.get(dmPeer.identityId) : undefined;
            const activeCount = room.members.filter((m) => m.leftAt === null).length;

            return (
              <View key={room.id}>
                {idx > 0 ? (
                  <View
                    style={{
                      height: StyleSheet.hairlineWidth,
                      backgroundColor: p.divider,
                      marginLeft: space.md + 44 + space.md,
                      marginRight: space.md,
                    }}
                  />
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${title}，${preview}`}
                  onPress={() => useTeaHouse.getState().setActiveRoom(room.id)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.md,
                    paddingHorizontal: space.md,
                    paddingVertical: 12,
                    backgroundColor: pressed ? p.surface3 : "transparent",
                  })}
                >
                  <View
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: room.kind === "group" ? radius.sm : 22,
                      backgroundColor: room.kind === "group" ? p.lavenderContainer : p.accentContainer,
                      borderWidth: 1,
                      borderColor: room.kind === "group" ? p.divider : p.accentBorder,
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    {room.kind === "group" ? (
                      <MaterialCommunityIcons name="account-group-outline" size={21} color={p.dusk} />
                    ) : (
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.accentText }}>
                        {resolveTeaMonogram(title)}
                      </Text>
                    )}
                  </View>

                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text
                        numberOfLines={1}
                        style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink, flexShrink: 1 }}
                      >
                        {title}
                      </Text>
                      {room.kind === "group" ? (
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
                            {activeCount}人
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
                            color={peerRecord.pinned ? p.accentText : p.faint}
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
                          backgroundColor: p.primary,
                          alignItems: "center",
                          justifyContent: "center",
                          paddingHorizontal: 6,
                        }}
                      >
                        <Text style={{ fontFamily: fonts.monoBold, fontSize: 11, color: p.onPrimary }}>
                          {unread > 99 ? "99+" : String(unread)}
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
        </Card>
      )}
    </ScrollView>
  );

  return (
    <View style={{ flex: 1 }}>
      {activeRoom ? renderChatView(activeRoom) : renderRosterView()}

      {/* Ephemeral 15-Minute Invite Sheet */}
      <PocketSheet
        visible={inviteSheetOpen}
        onDismiss={() => setInviteSheetOpen(false)}
        title={inviteScope.kind === "group" ? "邀请加入群聊" : "15 分钟临时邀请"}
        sub={
          inviteScope.kind === "group" && inviteScope.roomTitle
            ? `邀请新茶友加入「${inviteScope.roomTitle}」· 仅限单次使用`
            : "单次有效，超时或被接受后立即作废"
        }
        maxHeight="86%"
      >
        {/* Outgoing Ephemeral Invite Card */}
        <Card flat style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <MaterialCommunityIcons name="clock-outline" size={16} color={inviteExpired ? p.error : p.accentText} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: inviteExpired ? p.error : p.ink }}>
                {inviteBusy
                  ? "正在生成临时邀请…"
                  : inviteExpired
                    ? "当前邀请已过期"
                    : `剩余有效时间 ${formatInviteCountdownMmSs(inviteRemainingMs)}`}
              </Text>
            </View>
            <View
              style={{
                backgroundColor: inviteExpired ? p.errorContainer : p.accentContainer,
                borderRadius: radius.pill,
                paddingHorizontal: 8,
                paddingVertical: 2,
              }}
            >
              <Text
                style={{
                  fontFamily: fonts.monoBold,
                  fontSize: 11.5,
                  color: inviteExpired ? p.error : p.accentText,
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
          ) : null}

          <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.muted }}>
            握手密钥保存在链接片段 #k 中，不会经由服务器路径传输。
          </Text>

          <View style={{ flexDirection: "row", gap: space.sm, paddingTop: 2 }}>
            <PocketButton
              grow
              size="sm"
              variant="primary"
              icon="content-copy"
              disabled={!activeInvite || inviteBusy || inviteExpired}
              onPress={() => {
                if (activeInvite) {
                  void copyText(activeInvite.url, "已复制 15 分钟临时邀请链接");
                }
              }}
            >
              复制链接
            </PocketButton>
            <PocketButton
              size="sm"
              variant="ghost"
              icon="refresh"
              loading={inviteBusy}
              onPress={() => void regenerateInvite()}
            >
              重新生成
            </PocketButton>
          </View>
        </Card>

        {/* Incoming Invite Paste Input */}
        <View style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
            粘贴对方发来的邀请链接
          </Text>
          <PocketInput
            icon="link-variant"
            mono
            value={inviteInput}
            onChangeText={setInviteInput}
            placeholder="herdr://tea/invite/...#k=..."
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
                <MaterialCommunityIcons name="content-paste" size={18} color={p.accentText} />
              </Pressable>
            }
          />
          <PocketButton
            block
            variant="soft"
            icon="shield-check-outline"
            loading={invitePreviewBusy}
            disabled={!inviteInput.trim()}
            onPress={() => void handlePreviewInviteInput()}
          >
            核验指纹并预览邀请
          </PocketButton>
        </View>

        {/* Demo Mode Helper: Preview incoming invite from 星野 · 团子 */}
        {isDemo ? (
          <Card flat style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2 }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>
              演示模式快捷体验
            </Text>
            <PocketButton
              block
              size="sm"
              variant="ghost"
              icon="account-plus-outline"
              loading={invitePreviewBusy}
              onPress={() => void handlePreviewDemoIncoming()}
            >
              预览「星野 · 团子」发来的演示邀请
            </PocketButton>
          </Card>
        ) : null}
      </PocketSheet>

      {/* Incoming Invite Confirmation Modal (Bilateral SAS Fingerprint Check) */}
      <PocketDialog
        visible={pendingInvitePreview !== null}
        onDismiss={() => useTeaHouse.getState().dismissPendingInvite()}
        title={pendingInvitePreview?.preview.kind === "group" ? "确认加入群聊" : "确认添加茶友"}
        actions={[
          {
            label: "取消",
            tone: "ghost",
            onPress: () => useTeaHouse.getState().dismissPendingInvite(),
          },
          {
            label: pendingInvitePreview?.preview.kind === "group" ? "确认加入群聊" : "确认添加茶友",
            tone: "primary",
            loading: acceptingInvite,
            onPress: () => void handleAcceptPendingInvite(),
          },
        ]}
      >
        {pendingInvitePreview ? (
          <View style={{ gap: space.sm }}>
            <View style={{ gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>
                邀请人：{pendingInvitePreview.preview.creator.displayName}
              </Text>
              {pendingInvitePreview.preview.kind === "group" && pendingInvitePreview.preview.roomTitle ? (
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.muted }}>
                  群聊名称：{pendingInvitePreview.preview.roomTitle}
                </Text>
              ) : null}
            </View>

            <View
              style={{
                padding: space.md,
                borderRadius: radius.md,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                gap: 6,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <MaterialCommunityIcons name="shield-check-outline" size={16} color={p.mint} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
                  双端核验安全指纹（SAS）
                </Text>
              </View>
              <Text
                selectable
                style={{ fontFamily: fonts.monoBold, fontSize: 13.5, color: p.accentText, letterSpacing: 0.4 }}
              >
                {pendingInvitePreview.pairwiseFingerprint}
              </Text>
            </View>

            <Text style={{ fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.muted }}>
              请确认上述安全指纹与对方一致。确认后该临时链接将立即作废并建立端到端加密会话。
            </Text>
          </View>
        ) : null}
      </PocketDialog>

      {/* Create Group Sheet */}
      <PocketSheet
        visible={createGroupOpen}
        onDismiss={() => setCreateGroupOpen(false)}
        title="新建茶桌群聊"
        sub="使用群发送者密钥端到端加密，离群后自动轮换"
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
              ? `创建群聊（已选 ${selectedPeerIds.length} 位茶友）`
              : "创建茶桌群聊"}
          </PocketButton>
        }
      >
        <View style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>群聊名称</Text>
          <PocketInput
            icon="account-group-outline"
            value={groupTitle}
            onChangeText={setGroupTitle}
            placeholder="例如：周末茶桌"
            maxLength={60}
          />
        </View>

        <View style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
            选择茶友（可多选）
          </Text>
          {selectablePeers.length === 0 ? (
            <Card flat style={{ padding: space.md, backgroundColor: p.surface2 }}>
              <Text style={{ fontFamily: fonts.body, fontSize: 13, color: p.muted, lineHeight: 19 }}>
                当前还没有已添加的茶友，可以先创建茶桌，随后在群聊里生成临时邀请链接拉人加入。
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
                    accessibilityLabel={`选择茶友 ${peer.displayName}`}
                    onPress={() => togglePeerSelect(peer.peerIdentityId)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.md,
                      paddingHorizontal: space.md,
                      paddingVertical: 10,
                      borderRadius: radius.md,
                      backgroundColor: checked ? p.accentContainer : pressed ? p.surface3 : p.surface,
                      borderWidth: 1,
                      borderColor: checked ? p.accentBorder : p.divider,
                    })}
                  >
                    <View
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 6,
                        borderWidth: checked ? 0 : 1.5,
                        borderColor: p.faint,
                        backgroundColor: checked ? p.primary : "transparent",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {checked ? (
                        <MaterialCommunityIcons name="check" size={15} color={p.onPrimary} />
                      ) : null}
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
                        {peer.displayName}
                      </Text>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>
                        {peer.fingerprint}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          )}
        </View>
      </PocketSheet>

      {/* Security Verification & Multi-Device Vault Sheet */}
      <PocketSheet
        visible={verifySheetOpen}
        onDismiss={() => setVerifySheetOpen(false)}
        title="安全核验"
        sub="端到端加密身份指纹与多端密钥保险箱"
        maxHeight="86%"
      >
        {identity ? (
          <Card flat style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                我的加密指纹（{identity.displayName}）
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制我的指纹"
                onPress={() => void copyText(identity.fingerprint, "已复制我的安全指纹")}
                hitSlop={8}
              >
                <MaterialCommunityIcons name="content-copy" size={17} color={p.accentText} />
              </Pressable>
            </View>
            <Text selectable style={{ fontFamily: fonts.monoBold, fontSize: 13.5, color: p.accentText }}>
              {identity.fingerprint}
            </Text>
            <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted, lineHeight: 18 }}>
              所有连接同一中继的电脑与手机端均共享此加密身份，私聊和群消息实时对齐。
            </Text>
          </Card>
        ) : null}

        <View style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
            {activeRoom ? "当前会话成员双端核验码（SAS）" : "已添加茶友双端核验码（SAS）"}
          </Text>
          {verificationTargets.length === 0 ? (
            <Card flat style={{ padding: space.md, backgroundColor: p.surface2 }}>
              <Text style={{ fontFamily: fonts.body, fontSize: 13, color: p.muted }}>
                暂无可核验的茶友成员。
              </Text>
            </Card>
          ) : (
            <View style={{ gap: space.xs }}>
              {verificationTargets.map((target) => (
                <Card
                  key={target.id}
                  flat
                  style={{ padding: space.md, gap: 4, backgroundColor: p.surface }}
                >
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                    {target.name}
                  </Text>
                  <Text selectable style={{ fontFamily: fonts.monoBold, fontSize: 13, color: p.mint }}>
                    {target.sas || target.fingerprint}
                  </Text>
                </Card>
              ))}
            </View>
          )}
        </View>

        {/* Zero-Knowledge Multi-Device Vault Sync Key / Passphrase Controls */}
        <Card flat style={{ padding: space.md, gap: space.sm, backgroundColor: p.surface2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
              <MaterialCommunityIcons name="key-outline" size={16} color={p.accentText} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                多端同步密钥（零知识加密库）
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
                  onPress={() => void copyText(vaultSyncKey, "已复制多端同步密钥，请在电脑端安全核验中粘贴解锁")}
                  hitSlop={8}
                >
                  <MaterialCommunityIcons name="content-copy" size={17} color={p.accentText} />
                </Pressable>
              </View>
            ) : null}
          </View>
          <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 18, color: p.muted }}>
            {isDemo
              ? "演示模式仅在内存中生成临时随机密钥；连接个人中继后使用本机 256 位随机同步密钥或自定义口令经 100,000 次 PBKDF2 加密后同步。"
              : "同步密钥仅保存在本机并经 100,000 次 PBKDF2-HMAC-SHA256 派生后加密上传，中继服务器无法读取私钥。"}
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
                : "粘贴其他设备同步密钥或输入自定义口令（至少 8 位）"
            }
            autoCapitalize="none"
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <PocketButton
              size="sm"
              variant="soft"
              loading={pairSecretBusy}
              disabled={pairSecretInput.trim().length < 8}
              onPress={() => void handleApplyCustomPairSecret()}
            >
              {vaultLocked ? "解锁保险箱" : "应用同步密钥"}
            </PocketButton>
            {!vaultLocked && !isDemo ? (
              <PocketButton
                size="sm"
                variant="ghost"
                loading={pairSecretBusy}
                onPress={() => void handleRegenerateVaultKey()}
              >
                生成新的 256 位随机密钥
              </PocketButton>
            ) : null}
          </View>
        </Card>
      </PocketSheet>

      {/* Leave Group Confirmation Dialog */}
      <PocketDialog
        visible={leaveConfirmRoom !== null}
        onDismiss={() => setLeaveConfirmRoom(null)}
        title="确定离开茶桌群聊吗？"
        body={
          leaveConfirmRoom
            ? `离开「${leaveConfirmRoom.title}」后，其余成员发送新消息时将自动轮换群发送者密钥，您无法再读取后续群消息。`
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
    </View>
  );
});
