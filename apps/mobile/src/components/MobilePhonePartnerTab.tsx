/**
 * Mobile Phone OS Tab 2 — 「伙伴」 (Hero Self Collector Card, Frequent Partner Filmstrip,
 * Hard-Bordered Friends/Groups Toggle, Blueprint Partner Dossier, Perforated Boarding-Pass
 * QR Invite Ticket, Handshake Preview, and 64-Member Group Creator).
 * Powered strictly by the real E2EE `useTeaHouse()` store (zero fake presence).
 */
import { memo, useEffect, useMemo, useState, type ComponentType } from "react";
import { Image, Pressable, ScrollView, Share, StyleSheet, TextInput, View, type ImageSourcePropType } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { TEA_MAX_GROUP_MEMBERS, TEA_MAX_TITLE_LEN, type TeaPeerView } from "@herdr-pocket/protocol";
import { setTeaHouseEnabled, useAssistant } from "../lib/assistant";
import { MOBILE_LIVE_AVATAR_ASSETS } from "../lib/liveAvatarPresets";
import { MOBILE_PHONE_SIGNALS, type MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import { useSettings } from "../lib/store";
import { useTeaHouse } from "../lib/teaHouse";
import {
  TEA_INVITE_COUNTDOWN_TICK_MS,
  filterPeersExcludingSelf,
  filterPinnedPeersExcludingSelf,
  formatInviteCountdownMmSs,
  resolveMobileSyncedTeaSelfAvatar,
  resolveTeaDmRoomId,
  resolveTeaMonogram,
  resolveTeaPeerStatusLine,
  resolveTeaProfileAvatarOption,
  resolveTeaRoomTitle,
  splitTeaRoomsByKind,
  type MobileSyncedTeaSelfAvatar,
} from "../lib/teaHouseHelpers";
import { resolveTactilePressScale, triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";
import { resolveMobileCompanionStaticPoster } from "./MobileLivingCompanion";

type QrCodeComp = ComponentType<{ value: string; size?: number; color?: string; backgroundColor?: string }>;
type PartnerSubPanel = "roster" | "invite" | "join" | "create_group";
type RosterSegment = "peers" | "groups";

export interface MobilePhonePartnerTabProps {
  skin: MobilePhoneSkinPalette;
  isDark: boolean;
  assistantId: string;
  assistantName: string;
  reducedMotion: boolean;
  onOpenPartnerRoom: (roomId: string) => void;
  onActivityPing?: (label: string) => void;
}

function PartnerPortrait({
  avatarId, syncedSelf, label, size, skin, ringColor,
}: {
  avatarId?: string | null; syncedSelf?: MobileSyncedTeaSelfAvatar; label: string; size: number; skin: MobilePhoneSkinPalette; ringColor?: string;
}) {
  const source: ImageSourcePropType | null = useMemo(() => {
    if (syncedSelf) {
      if (syncedSelf.sourceKind === "custom" && syncedSelf.customDataUrl) return { uri: syncedSelf.customDataUrl };
      if (syncedSelf.sourceKind === "live-diy" && syncedSelf.liveAssetPath) return MOBILE_LIVE_AVATAR_ASSETS[syncedSelf.liveAssetPath] ?? resolveMobileCompanionStaticPoster(syncedSelf.builtInId, "idle");
      return resolveMobileCompanionStaticPoster(syncedSelf.builtInId, "idle");
    }
    const opt = resolveTeaProfileAvatarOption(avatarId);
    return opt ? resolveMobileCompanionStaticPoster(opt.id, "idle") : null;
  }, [avatarId, syncedSelf]);
  const corner = size >= 64 ? 14 : 10;
  return (
    <View style={{ width: size, height: size, borderRadius: corner, backgroundColor: source ? "#FFFFFF" : skin.onlineSoft, borderWidth: 2, borderColor: ringColor ?? skin.frameBorder, overflow: "hidden", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      {source ? (
        <Image source={source} resizeMode="cover" fadeDuration={0} style={{ width: size - 4, height: size - 4, borderRadius: Math.max(6, corner - 3) }} />
      ) : (
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: Math.max(13, Math.round(size * 0.4)), color: skin.online }}>{resolveTeaMonogram(label)}</Text>
      )}
    </View>
  );
}

function CautionStripeBand({ primary, dark }: { primary: string; dark: string }) {
  return (
    <View style={[styles.cautionStrip, { backgroundColor: dark }]} pointerEvents="none">
      {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => (
        <View key={i} style={[styles.cautionSlash, { backgroundColor: primary }]} />
      ))}
    </View>
  );
}

function BackBlade({ label, onPress, skin, reducedMotion }: { label: string; onPress: () => void; skin: MobilePhoneSkinPalette; reducedMotion: boolean }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.backBlade, { backgroundColor: skin.screen, borderColor: skin.frameBorder, transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, 0.96) }] }]}>
      <MaterialCommunityIcons name="arrow-left" size={15} color={skin.ink} />
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>{label}</Text>
    </Pressable>
  );
}

export const MobilePhonePartnerTab = memo(function MobilePhonePartnerTab({
  skin, isDark, assistantId, assistantName, reducedMotion, onOpenPartnerRoom, onActivityPing,
}: MobilePhonePartnerTabProps) {
  const teaEnabled = useAssistant((s) => s.teaHouseEnabled);
  const companionId = useSettings((s) => s.companionId);
  const lastBuiltInCompanionId = useSettings((s) => s.lastBuiltInCompanionId);
  const liveAvatarDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = useSettings((s) => s.liveAvatarRig);

  const ready = useTeaHouse((s) => s.ready);
  const initializing = useTeaHouse((s) => s.initializing);
  const vaultLocked = useTeaHouse((s) => s.vaultLocked);
  const storeError = useTeaHouse((s) => s.error);
  const identity = useTeaHouse((s) => s.identity);
  const peers = useTeaHouse((s) => s.peers);
  const rooms = useTeaHouse((s) => s.rooms);
  const unreadByRoom = useTeaHouse((s) => s.unreadByRoom);
  const activeInvite = useTeaHouse((s) => s.activeInvite);
  const inviteError = useTeaHouse((s) => s.inviteError);
  const pendingInvitePreview = useTeaHouse((s) => s.pendingInvitePreview);

  const [subPanel, setSubPanel] = useState<PartnerSubPanel>("roster");
  const [rosterSeg, setRosterSeg] = useState<RosterSegment>("peers");
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const [selectedPeer, setSelectedPeer] = useState<TeaPeerView | null>(null);
  const [rosterQuery, setRosterQuery] = useState("");
  const [ticketFlipped, setTicketFlipped] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [QrComp, setQrComp] = useState<QrCodeComp | null>(null);
  const [joinInput, setJoinInput] = useState("");
  const [groupTitle, setGroupTitle] = useState("");
  const [groupQuery, setGroupQuery] = useState("");
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [busyAction, setBusyAction] = useState(false);
  const [noticeText, setNoticeText] = useState<string | null>(null);

  const det = (pressed: boolean, scale = 0.96) => ({ transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }] });
  const hardFrame = { borderColor: skin.frameBorder, borderBottomColor: skin.hardShadow, borderRightColor: skin.hardShadow };
  const posterBg = isDark ? "#13292D" : "#E5EEE8";

  const syncedSelf = useMemo(
    () => resolveMobileSyncedTeaSelfAvatar({ companionId, lastBuiltInCompanionId, liveAvatarDiyEnabled, liveAvatarRig }),
    [companionId, lastBuiltInCompanionId, liveAvatarDiyEnabled, liveAvatarRig],
  );

  useEffect(() => {
    if (teaEnabled && !ready && !initializing && !storeError) void useTeaHouse.getState().ensureInitialized();
  }, [teaEnabled, ready, initializing, storeError]);

  useEffect(() => {
    if (subPanel !== "invite" || QrComp) return;
    let alive = true;
    void import("react-native-qrcode-svg").then((mod) => {
      const comp = (mod as { default?: QrCodeComp }).default;
      if (alive && comp) setQrComp(() => comp);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [subPanel, QrComp]);

  useEffect(() => {
    if (subPanel !== "invite" || !activeInvite) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), TEA_INVITE_COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [subPanel, activeInvite]);

  const selfId = identity?.identityId ?? null;
  const allPeers = useMemo(() => filterPeersExcludingSelf(peers, selfId), [peers, selfId]);
  const frequentPeers = useMemo(() => {
    const pinned = filterPinnedPeersExcludingSelf(peers, selfId);
    const seen = new Set(pinned.map((p) => p.peerIdentityId));
    return [...pinned, ...allPeers.filter((p) => !seen.has(p.peerIdentityId))].slice(0, 8);
  }, [peers, allPeers, selfId]);
  const { groupRooms } = useMemo(() => splitTeaRoomsByKind(rooms), [rooms]);

  const filteredPeers = useMemo(() => {
    const q = rosterQuery.trim().toLowerCase();
    return q ? allPeers.filter((p) => `${p.displayName} ${p.statusText ?? ""} ${p.bio ?? ""} ${(p.specialties ?? []).join(" ")}`.toLowerCase().includes(q)) : allPeers;
  }, [allPeers, rosterQuery]);
  const filteredGroups = useMemo(() => {
    const q = rosterQuery.trim().toLowerCase();
    return q ? groupRooms.filter((r) => resolveTeaRoomTitle(r, selfId).toLowerCase().includes(q)) : groupRooms;
  }, [groupRooms, rosterQuery, selfId]);
  const groupCandidatePeers = useMemo(() => {
    const q = groupQuery.trim().toLowerCase();
    return q ? allPeers.filter((p) => `${p.displayName} ${p.statusText ?? ""}`.toLowerCase().includes(q)) : allPeers;
  }, [allPeers, groupQuery]);

  const flashNotice = (msg: string) => { setNoticeText(msg); onActivityPing?.(msg); };
  const runAsync = async (fn: () => Promise<void>, fallbackErr: string) => {
    triggerCommitHaptic(reducedMotion);
    setBusyAction(true);
    try { await fn(); } catch (err) { flashNotice(err instanceof Error ? err.message : fallbackErr); } finally { setBusyAction(false); }
  };

  const handleOpenInviteTicket = () => {
    setQuickMenuOpen(false);
    setSelectedPeer(null);
    setTicketFlipped(false);
    setSubPanel("invite");
    if (!activeInvite || activeInvite.invite.expiresAt - Date.now() < 15_000) {
      void runAsync(async () => { await useTeaHouse.getState().createInvite("dm"); flashNotice("已签发 15 分钟登机邀请票"); }, "生成邀请票失败");
    }
  };

  const handleMessagePeer = (peer: TeaPeerView) => {
    triggerCommitHaptic(reducedMotion);
    const roomId = resolveTeaDmRoomId(rooms, identity, peer.peerIdentityId);
    if (!roomId) { flashNotice("尚未建立私聊房间，请刷新同步"); return; }
    useTeaHouse.getState().setActiveRoom(roomId);
    setSelectedPeer(null);
    onOpenPartnerRoom(roomId);
  };

  if (!teaEnabled) {
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.gateWrap}>
        <View style={[styles.gateCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <CautionStripeBand primary={MOBILE_PHONE_SIGNALS.lime} dark={MOBILE_PHONE_SIGNALS.petrolInk} />
          <View style={{ padding: 16, alignItems: "center", gap: 10 }}>
            <View style={[styles.gateBadge, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
              <MaterialCommunityIcons name="shield-account-outline" size={26} color={MOBILE_PHONE_SIGNALS.limeInk} />
            </View>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: skin.ink }}>开启伙伴加密通讯录</Text>
            <Text style={{ fontSize: 12, lineHeight: 18, color: skin.muted, textAlign: "center" }}>
              与好友及其助理建立端到端加密私聊与 64 人群组，通过双面登机邀请票握手，独立收纳在助理的手机内。
            </Text>
            <Pressable
              testID="phone-partner-enable-btn"
              disabled={busyAction}
              onPress={() => void runAsync(async () => { await setTeaHouseEnabled(true); await useTeaHouse.getState().ensureInitialized(); flashNotice("伙伴加密频道已就绪"); }, "开启伙伴频道失败")}
              style={({ pressed }) => [styles.limeCta, { opacity: busyAction ? 0.65 : 1 }, det(pressed)]}
            >
              <MaterialCommunityIcons name="account-plus-outline" size={16} color={MOBILE_PHONE_SIGNALS.limeInk} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: MOBILE_PHONE_SIGNALS.limeInk }}>{busyAction ? "正在初始化密钥…" : "开启伙伴频道"}</Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    );
  }

  if (initializing && !ready) {
    return (
      <View style={styles.centerBox}>
        <MaterialCommunityIcons name="lock-clock" size={26} color={skin.online} />
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>正在同步端到端加密身份…</Text>
      </View>
    );
  }

  if (vaultLocked) {
    return (
      <View style={styles.centerBox}>
        <MaterialCommunityIcons name="shield-key-outline" size={28} color={skin.approval} />
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink }}>密钥保险箱待解锁</Text>
        <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center", lineHeight: 18 }}>请在已登录设备完成授权，或点击下方重新同步伙伴密钥。</Text>
        <Pressable onPress={() => void useTeaHouse.getState().syncAll()} style={[styles.limeCta, { paddingVertical: 8 }]}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: MOBILE_PHONE_SIGNALS.limeInk }}>重新同步</Text>
        </Pressable>
      </View>
    );
  }

  if (selectedPeer) {
    const statusLine = resolveTeaPeerStatusLine(selectedPeer);
    const specialties = selectedPeer.specialties ?? [];
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
        <BackBlade label="返回伙伴列表" onPress={() => setSelectedPeer(null)} skin={skin} reducedMotion={reducedMotion} />
        <View testID="phone-partner-profile-card" style={[styles.dossierCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <View style={[styles.blueprintBanner, { backgroundColor: posterBg, borderBottomColor: skin.frameBorder }]}>
            {[18, 44, 70, 96].map((y) => <View key={`bh${y}`} pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: y, height: 1, backgroundColor: skin.line, opacity: 0.42 }} />)}
            {[46, 112, 178, 244].map((x) => <View key={`bv${x}`} pointerEvents="none" style={{ position: "absolute", top: 0, bottom: 0, left: x, width: 1, backgroundColor: skin.line, opacity: 0.42 }} />)}
            <View pointerEvents="none" style={[styles.cornerTick, { top: 8, left: 8, borderColor: skin.frameBorder }]} />
            <View pointerEvents="none" style={[styles.cornerTick, { top: 8, right: 8, borderColor: skin.frameBorder, transform: [{ rotate: "90deg" }] }]} />
            <Text pointerEvents="none" style={[styles.heroWatermark, { color: skin.watermark }]}>ID</Text>

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: skin.online, letterSpacing: 1 }}>PARTNER DOSSIER</Text>
              <View style={[styles.verifiedStamp, { backgroundColor: MOBILE_PHONE_SIGNALS.cyan, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                <MaterialCommunityIcons name="check-decagram" size={10.5} color={MOBILE_PHONE_SIGNALS.cyanInk} />
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 9, color: MOBILE_PHONE_SIGNALS.cyanInk }}>E2EE VERIFIED</Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
              <PartnerPortrait avatarId={selectedPeer.avatarId} label={selectedPeer.displayName} size={72} skin={skin} ringColor={skin.frameBorder} />
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 17, color: skin.ink }}>{selectedPeer.displayName}</Text>
                <View style={[styles.fpPlate, { backgroundColor: skin.screen, borderColor: skin.line }]}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.ink }}>FP · {selectedPeer.fingerprint.slice(0, 14)}</Text>
                </View>
                <Text numberOfLines={2} style={{ fontSize: 11.5, color: statusLine ? skin.online : skin.muted }}>{statusLine || "对方暂未填写个性状态"}</Text>
              </View>
            </View>
          </View>

          <View style={{ padding: 12, gap: 10 }}>
            {selectedPeer.bio ? (
              <View style={[styles.bioPlate, { backgroundColor: skin.screen, borderColor: skin.line }]}>
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: skin.muted }}>BIO // 档案简介</Text>
                <Text style={{ fontSize: 12.5, lineHeight: 18, color: skin.ink }}>{selectedPeer.bio}</Text>
              </View>
            ) : null}
            {specialties.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: skin.muted }}>SPECIALTIES // 擅长方向</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {specialties.map((tag) => (
                    <View key={tag} style={[styles.specChip, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}>
                      <View style={{ width: 5, height: 5, backgroundColor: MOBILE_PHONE_SIGNALS.orange }} />
                      <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>{tag}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8, marginTop: 2 }}>
              <Pressable testID="phone-partner-profile-send-btn" onPress={() => handleMessagePeer(selectedPeer)} style={({ pressed }) => [styles.limeCta, { flex: 1 }, det(pressed)]}>
                <MaterialCommunityIcons name="message-text-outline" size={16} color={MOBILE_PHONE_SIGNALS.limeInk} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: MOBILE_PHONE_SIGNALS.limeInk }}>发消息</Text>
              </Pressable>
              <Pressable onPress={() => { triggerCommitHaptic(reducedMotion); void useTeaHouse.getState().setPeerPinned(selectedPeer.peerIdentityId, !selectedPeer.pinned); setSelectedPeer({ ...selectedPeer, pinned: !selectedPeer.pinned }); }} style={({ pressed }) => [styles.hardSecondaryBtn, { backgroundColor: skin.screen, borderColor: skin.frameBorder }, det(pressed)]}>
                <MaterialCommunityIcons name={selectedPeer.pinned ? "pin-off-outline" : "pin-outline"} size={15} color={skin.ink} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>{selectedPeer.pinned ? "取消置顶" : "置顶"}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </ScrollView>
    );
  }

  if (subPanel === "invite") {
    const remainingMs = activeInvite ? Math.max(0, activeInvite.invite.expiresAt - nowMs) : 0;
    const expired = Boolean(activeInvite && remainingMs <= 0);
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
        <View style={styles.subHeader}>
          <BackBlade label="返回" onPress={() => setSubPanel("roster")} skin={skin} reducedMotion={reducedMotion} />
          <Pressable onPress={() => { triggerCommitHaptic(reducedMotion); setTicketFlipped((v) => !v); }} style={({ pressed }) => [styles.backBlade, { backgroundColor: MOBILE_PHONE_SIGNALS.cyan, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }, det(pressed)]}>
            <MaterialCommunityIcons name="rotate-3d-variant" size={14} color={MOBILE_PHONE_SIGNALS.cyanInk} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: MOBILE_PHONE_SIGNALS.cyanInk }}>{ticketFlipped ? "翻回正面" : "翻转验密面"}</Text>
          </Pressable>
        </View>

        <View testID="phone-partner-invite-ticket" style={[styles.ticketCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <CautionStripeBand primary={MOBILE_PHONE_SIGNALS.lime} dark={MOBILE_PHONE_SIGNALS.petrolInk} />
          <View style={[styles.ticketTop, { backgroundColor: posterBg, borderBottomColor: skin.line }]}>
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: skin.ink, letterSpacing: 0.7 }}>BOARDING PASS // ONE-TIME E2EE</Text>
            <View style={[styles.countdownPill, { backgroundColor: expired ? MOBILE_PHONE_SIGNALS.orange : MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
              <MaterialCommunityIcons name="timer-outline" size={11.5} color={MOBILE_PHONE_SIGNALS.petrolInk} />
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: MOBILE_PHONE_SIGNALS.petrolInk }}>
                {activeInvite ? (expired ? "EXPIRED" : formatInviteCountdownMmSs(remainingMs)) : "--:--"}
              </Text>
            </View>
          </View>

          {!ticketFlipped ? (
            <View>
              <View style={{ padding: 14, alignItems: "center" }}>
                <View style={styles.dualSlotRow}>
                  <View style={styles.slotItem}>
                    <PartnerPortrait syncedSelf={syncedSelf} label={identity?.displayName || assistantName} size={46} skin={skin} ringColor={skin.frameBorder} />
                    <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>{identity?.displayName || assistantName}</Text>
                  </View>
                  <View style={{ alignItems: "center", gap: 3 }}>
                    <MaterialCommunityIcons name="handshake-outline" size={20} color={skin.online} />
                    <Text style={{ fontFamily: fonts.monoBold, fontSize: 9, color: skin.muted }}>LINK</Text>
                  </View>
                  <View style={styles.slotItem}>
                    <View style={[styles.emptySlot, { borderColor: skin.frameBorder, backgroundColor: skin.screen }]}>
                      <MaterialCommunityIcons name="account-plus-outline" size={20} color={skin.online} />
                    </View>
                    <Text style={{ fontSize: 11, fontFamily: fonts.bodySemi, color: skin.muted }}>等待入座</Text>
                  </View>
                </View>
              </View>

              <View style={styles.perfRow}>
                <View style={[styles.perfNotchLeft, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]} />
                <View style={[styles.perfDashed, { borderColor: skin.line }]} />
                <View style={[styles.perfNotchRight, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]} />
              </View>

              <View style={{ padding: 14, alignItems: "center", gap: 11, backgroundColor: skin.screen }}>
                {activeInvite ? (
                  <View style={[styles.qrFrame, { borderColor: skin.frameBorder }]}>
                    {QrComp ? <QrComp value={activeInvite.url} size={140} color="#102629" backgroundColor="#FFFFFF" /> : (
                      <View style={styles.qrPlaceholder}>
                        <MaterialCommunityIcons name="qrcode" size={44} color="#102629" />
                        <Text style={{ fontSize: 11, color: "#425958" }}>准备二维码…</Text>
                      </View>
                    )}
                  </View>
                ) : (
                  <Text style={{ fontSize: 12, color: inviteError ? skin.badgeRed : skin.muted, textAlign: "center" }}>
                    {inviteError || (busyAction ? "正在签发加密登机票…" : "点击下方签发邀请票")}
                  </Text>
                )}

                <View style={{ flexDirection: "row", gap: 8, width: "100%" }}>
                  <Pressable disabled={!activeInvite || expired} onPress={async () => { if (!activeInvite) return; triggerCommitHaptic(reducedMotion); await Clipboard.setStringAsync(activeInvite.url); flashNotice("邀请链接已复制"); }} style={({ pressed }) => [styles.limeCta, { flex: 1, opacity: !activeInvite || expired ? 0.5 : 1 }, det(pressed)]}>
                    <MaterialCommunityIcons name="content-copy" size={14} color={MOBILE_PHONE_SIGNALS.limeInk} />
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: MOBILE_PHONE_SIGNALS.limeInk }}>复制链接</Text>
                  </Pressable>
                  <Pressable disabled={!activeInvite || expired} onPress={async () => { if (!activeInvite) return; triggerCommitHaptic(reducedMotion); await Share.share({ message: `加入我的伙伴加密频道（15分钟内有效）：${activeInvite.url}` }).catch(() => undefined); }} style={[styles.hardSecondaryBtn, { backgroundColor: skin.surfaceSoft, borderColor: skin.frameBorder, opacity: !activeInvite || expired ? 0.5 : 1 }]}>
                    <MaterialCommunityIcons name="share-variant-outline" size={15} color={skin.ink} />
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>分享</Text>
                  </Pressable>
                </View>

                <View style={{ flexDirection: "row", gap: 16 }}>
                  <Pressable onPress={handleOpenInviteTicket} disabled={busyAction}><Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: skin.online }}>重新签发</Text></Pressable>
                  {activeInvite ? <Pressable onPress={() => void useTeaHouse.getState().revokeActiveInvite().then(() => flashNotice("邀请票已撤销"))}><Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: skin.badgeRed }}>立即撤销</Text></Pressable> : null}
                </View>
              </View>
            </View>
          ) : (
            <View style={{ padding: 14, gap: 9, backgroundColor: skin.screen }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>端到端握手校验摘要</Text>
              <Text style={{ fontSize: 12, color: skin.muted, lineHeight: 18 }}>邀请链接中的握手密钥仅保存在链接片段内，中继服务器无法读取正文或伪造身份。</Text>
              <View style={[styles.bioPlate, { backgroundColor: skin.surfaceSoft, borderColor: skin.frameBorder }]}>
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>SELF FINGERPRINT</Text>
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 11.5, color: skin.ink }}>{identity?.fingerprint || "未就绪"}</Text>
                {activeInvite ? (<><Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted, marginTop: 6 }}>HANDSHAKE MAC</Text><Text style={{ fontFamily: fonts.mono, fontSize: 11, color: skin.ink }} numberOfLines={2}>{activeInvite.invite.handshakeMac}</Text></>) : null}
              </View>
            </View>
          )}
        </View>
      </ScrollView>
    );
  }

  if (subPanel === "join") {
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
        <BackBlade label="返回伙伴列表" onPress={() => { useTeaHouse.getState().dismissPendingInvite(); setSubPanel("roster"); }} skin={skin} reducedMotion={reducedMotion} />
        <View style={[styles.hardCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink }}>粘贴邀请码并核验握手</Text>
          <TextInput value={joinInput} onChangeText={setJoinInput} placeholder="粘贴好友发来的邀请链接或口令…" placeholderTextColor={skin.muted} multiline style={[styles.textBox, { backgroundColor: skin.screen, borderColor: skin.frameBorder, color: skin.ink }]} />
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable onPress={async () => { const clip = await Clipboard.getStringAsync().catch(() => ""); if (clip.trim()) setJoinInput(clip.trim()); }} style={[styles.hardSecondaryBtn, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}>
              <MaterialCommunityIcons name="clipboard-arrow-down-outline" size={15} color={skin.ink} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>粘贴</Text>
            </Pressable>
            <Pressable disabled={busyAction || !joinInput.trim()} onPress={() => void runAsync(async () => { setNoticeText(null); await useTeaHouse.getState().previewInvite(joinInput.trim()); flashNotice("已核验对方公钥，请确认握手"); }, "邀请链接无效或已过期")} style={[styles.limeCta, { flex: 1, opacity: busyAction || !joinInput.trim() ? 0.55 : 1 }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: MOBILE_PHONE_SIGNALS.limeInk }}>{busyAction ? "核验中…" : "解析并预览"}</Text>
            </Pressable>
          </View>
        </View>

        {pendingInvitePreview ? (
          <View testID="phone-partner-handshake-preview" style={[styles.hardCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <PartnerPortrait avatarId={pendingInvitePreview.preview.creator.avatarId} label={pendingInvitePreview.preview.creator.displayName} size={46} skin={skin} ringColor={skin.frameBorder} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink }}>{pendingInvitePreview.preview.creator.displayName}</Text>
                <Text style={{ fontSize: 11.5, color: skin.online }}>
                  {pendingInvitePreview.preview.kind === "group" ? `邀请你加入群组「${pendingInvitePreview.preview.roomTitle || "伙伴群组"}」` : "邀请你建立端到端加密私聊"}
                </Text>
              </View>
            </View>
            <View style={[styles.bioPlate, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}>
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>PAIRWISE FINGERPRINT</Text>
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 12, color: skin.ink }}>{pendingInvitePreview.pairwiseFingerprint}</Text>
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Pressable disabled={busyAction} onPress={() => void runAsync(async () => { const acc = await useTeaHouse.getState().acceptPendingInvite(); setJoinInput(""); setSubPanel("roster"); flashNotice(`已与 ${acc.peer.displayName} 完成握手`); onOpenPartnerRoom(acc.room.id); }, "完成握手失败")} style={[styles.limeCta, { flex: 1 }]}>
                <MaterialCommunityIcons name="check-decagram-outline" size={15} color={MOBILE_PHONE_SIGNALS.limeInk} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: MOBILE_PHONE_SIGNALS.limeInk }}>确认握手并加入</Text>
              </Pressable>
              <Pressable onPress={() => useTeaHouse.getState().dismissPendingInvite()} style={[styles.hardSecondaryBtn, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.muted }}>取消</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </ScrollView>
    );
  }

  if (subPanel === "create_group") {
    const toggleMember = (id: string) => {
      triggerCommitHaptic(reducedMotion);
      setSelectedMemberIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= TEA_MAX_GROUP_MEMBERS ? prev : [...prev, id]);
    };
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
        <View style={styles.subHeader}>
          <BackBlade label="返回" onPress={() => setSubPanel("roster")} skin={skin} reducedMotion={reducedMotion} />
          <View style={[styles.countdownPill, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: MOBILE_PHONE_SIGNALS.limeInk }}>{selectedMemberIds.length} / {TEA_MAX_GROUP_MEMBERS}</Text>
          </View>
        </View>
        <View style={[styles.hardCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <TextInput value={groupTitle} onChangeText={setGroupTitle} maxLength={TEA_MAX_TITLE_LEN} placeholder="输入群组名称…" placeholderTextColor={skin.muted} style={[styles.singleInput, { backgroundColor: skin.screen, borderColor: skin.frameBorder, color: skin.ink }]} />
          <TextInput value={groupQuery} onChangeText={setGroupQuery} placeholder="按昵称筛选好友…" placeholderTextColor={skin.muted} style={[styles.singleInput, { backgroundColor: skin.screen, borderColor: skin.line, color: skin.ink }]} />
          {groupCandidatePeers.length === 0 ? (
            <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center", paddingVertical: 14 }}>暂无可选好友，先通过邀请票添加伙伴吧。</Text>
          ) : groupCandidatePeers.map((peer) => {
            const checked = selectedMemberIds.includes(peer.peerIdentityId);
            return (
              <Pressable key={peer.peerIdentityId} accessibilityRole="checkbox" accessibilityState={{ checked }} onPress={() => toggleMember(peer.peerIdentityId)} style={[styles.peerRow, { backgroundColor: checked ? skin.onlineSoft : skin.screen, borderColor: checked ? skin.frameBorder : skin.line }]}>
                <PartnerPortrait avatarId={peer.avatarId} label={peer.displayName} size={34} skin={skin} />
                <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>{peer.displayName}</Text>
                <View style={[styles.checkBox, { borderColor: skin.frameBorder, backgroundColor: checked ? MOBILE_PHONE_SIGNALS.lime : "transparent" }]}>
                  {checked ? <MaterialCommunityIcons name="check" size={13} color={MOBILE_PHONE_SIGNALS.limeInk} /> : null}
                </View>
              </Pressable>
            );
          })}
          <Pressable disabled={busyAction || !groupTitle.trim() || selectedMemberIds.length === 0} onPress={() => void runAsync(async () => { const room = await useTeaHouse.getState().createGroup(groupTitle.trim(), selectedMemberIds); setGroupTitle(""); setSelectedMemberIds([]); setSubPanel("roster"); flashNotice(`已创建群组「${room.title}」`); onOpenPartnerRoom(room.id); }, "创建群组失败")} style={[styles.limeCta, { opacity: busyAction || !groupTitle.trim() || selectedMemberIds.length === 0 ? 0.5 : 1 }]}>
            <MaterialCommunityIcons name="account-multiple-plus-outline" size={16} color={MOBILE_PHONE_SIGNALS.limeInk} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: MOBILE_PHONE_SIGNALS.limeInk }}>{busyAction ? "正在创建群组…" : "创建加密群组"}</Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
      {assistantId !== "main" ? (
        <View style={[styles.scopeTip, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
          <MaterialCommunityIcons name="information-outline" size={14} color={skin.online} />
          <Text style={{ flex: 1, fontSize: 11.5, color: skin.muted }}>伙伴通讯录绑定主助理端到端加密身份，消息与当前协作项目隔离。</Text>
        </View>
      ) : null}

      {/* Hero Self Collector Card */}
      <View testID="phone-partner-self-card" style={[styles.heroCollector, { backgroundColor: posterBg, ...hardFrame }]}>
        <CautionStripeBand primary={MOBILE_PHONE_SIGNALS.lime} dark={MOBILE_PHONE_SIGNALS.petrolInk} />
        <Text pointerEvents="none" style={[styles.heroWatermark, { color: skin.watermark, top: 14, right: 12 }]}>ID</Text>
        <View style={styles.heroInner}>
          <PartnerPortrait syncedSelf={syncedSelf} label={identity?.displayName || assistantName} size={48} skin={skin} ringColor={skin.frameBorder} />
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: skin.ink }}>{identity?.displayName || assistantName}</Text>
              <View style={[styles.microTag, { backgroundColor: MOBILE_PHONE_SIGNALS.cyan, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 9, color: MOBILE_PHONE_SIGNALS.cyanInk }}>E2EE</Text>
              </View>
            </View>
            <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10.5, color: skin.muted }}>
              {identity?.statusText?.trim() || `FP // ${(identity?.fingerprint || "ENCRYPTED").slice(0, 12)}`}
            </Text>
          </View>
          <Pressable testID="phone-partner-quick-add-btn" accessibilityRole="button" accessibilityLabel="伙伴快捷操作" onPress={() => { triggerCommitHaptic(reducedMotion); setQuickMenuOpen((v) => !v); }} style={({ pressed }) => [styles.plusKey, { backgroundColor: quickMenuOpen ? MOBILE_PHONE_SIGNALS.orange : MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }, det(pressed, 0.94)]}>
            <MaterialCommunityIcons name={quickMenuOpen ? "close" : "plus"} size={18} color={MOBILE_PHONE_SIGNALS.petrolInk} />
          </Pressable>
        </View>
      </View>

      {quickMenuOpen ? (
        <View style={[styles.quickDeck, { backgroundColor: skin.screen, ...hardFrame }]}>
          <Pressable onPress={handleOpenInviteTicket} style={[styles.quickAction, { borderBottomColor: skin.line }]}>
            <MaterialCommunityIcons name="qrcode-plus" size={16} color={skin.online} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>签发双面登机邀请票</Text>
          </Pressable>
          <Pressable onPress={() => { setQuickMenuOpen(false); setSubPanel("join"); }} style={[styles.quickAction, { borderBottomColor: skin.line }]}>
            <MaterialCommunityIcons name="link-variant-plus" size={16} color={skin.online} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>粘贴邀请码握手</Text>
          </Pressable>
          <Pressable onPress={() => { setQuickMenuOpen(false); setSubPanel("create_group"); }} style={styles.quickAction}>
            <MaterialCommunityIcons name="account-multiple-plus-outline" size={16} color={skin.online} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>创建伙伴群组（最多 64 人）</Text>
          </Pressable>
        </View>
      ) : null}

      {noticeText ? (
        <View style={[styles.scopeTip, { backgroundColor: skin.onlineSoft, borderColor: skin.frameBorder }]}>
          <Text style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.online }}>{noticeText}</Text>
          <Pressable onPress={() => setNoticeText(null)}><MaterialCommunityIcons name="close" size={14} color={skin.online} /></Pressable>
        </View>
      ) : null}

      {/* Frequent Partner Filmstrip */}
      {frequentPeers.length > 0 ? (
        <View style={{ gap: 6 }}>
          <View style={styles.secRow}>
            <Text style={[styles.secTitle, { color: skin.muted }]}>FREQUENT // 常联系胶片</Text>
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>{frequentPeers.length}</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 1 }}>
            {frequentPeers.map((peer) => (
              <Pressable key={peer.peerIdentityId} onPress={() => { triggerCommitHaptic(reducedMotion); setSelectedPeer(peer); }} style={({ pressed }) => [styles.filmFrame, { backgroundColor: skin.surfaceSoft, borderColor: peer.pinned ? skin.frameBorder : skin.line }, det(pressed)]}>
                <View style={styles.sprocketRow}>
                  {[0, 1, 2].map((i) => <View key={i} style={[styles.sprocketDot, { backgroundColor: peer.pinned ? MOBILE_PHONE_SIGNALS.lime : skin.line }]} />)}
                </View>
                <PartnerPortrait avatarId={peer.avatarId} label={peer.displayName} size={40} skin={skin} ringColor={peer.pinned ? skin.frameBorder : skin.line} />
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: skin.ink, maxWidth: 52 }}>{peer.displayName}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}

      {/* Hard-Bordered 好友 | 群聊 Toggle */}
      <View style={[styles.segFrame, { backgroundColor: skin.surfaceSoft, borderColor: skin.frameBorder }]}>
        {([
          { id: "peers", label: `好友 (${filteredPeers.length})`, icon: "account-heart-outline" },
          { id: "groups", label: `群聊 (${filteredGroups.length})`, icon: "account-group-outline" },
        ] as const).map((seg) => {
          const active = rosterSeg === seg.id;
          return (
            <Pressable key={seg.id} testID={`phone-partner-segment-${seg.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); setRosterSeg(seg.id); }} style={({ pressed }) => [styles.segBlade, { backgroundColor: active ? MOBILE_PHONE_SIGNALS.lime : "transparent", borderColor: active ? MOBILE_PHONE_SIGNALS.petrolInk : "transparent", borderBottomWidth: active ? 2.5 : 0, borderRightWidth: active ? 2.5 : 0 }, det(pressed, 0.97)]}>
              <MaterialCommunityIcons name={seg.icon} size={14} color={active ? MOBILE_PHONE_SIGNALS.limeInk : skin.muted} />
              <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 12, color: active ? MOBILE_PHONE_SIGNALS.limeInk : skin.muted }}>{seg.label}</Text>
            </Pressable>
          );
        })}
      </View>

      {allPeers.length + groupRooms.length > 3 ? (
        <TextInput value={rosterQuery} onChangeText={setRosterQuery} placeholder="搜索伙伴或群组…" placeholderTextColor={skin.muted} style={[styles.singleInput, { backgroundColor: skin.screen, borderColor: skin.frameBorder, color: skin.ink }]} />
      ) : null}

      {rosterSeg === "peers" ? (
        <View style={{ gap: 7 }}>
          <View style={styles.secRow}>
            <Text style={[styles.secTitle, { color: skin.muted }]}>ROSTER // 伙伴名单</Text>
            <Pressable onPress={handleOpenInviteTicket}><Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: skin.online }}>+ 邀请好友</Text></Pressable>
          </View>
          {filteredPeers.length === 0 ? (
            <View style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
              <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center" }}>还没有伙伴好友，点右上角「+」签发登机邀请票或粘贴邀请码握手。</Text>
            </View>
          ) : filteredPeers.map((peer) => (
            <Pressable key={peer.peerIdentityId} onPress={() => { triggerCommitHaptic(reducedMotion); setSelectedPeer(peer); }} style={({ pressed }) => [styles.peerRow, { backgroundColor: pressed ? skin.surfaceSoft : skin.screen, ...hardFrame }, det(pressed, 0.98)]}>
              <PartnerPortrait avatarId={peer.avatarId} label={peer.displayName} size={38} skin={skin} />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink, flexShrink: 1 }}>{peer.displayName}</Text>
                  {peer.pinned ? <View style={[styles.microTag, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}><Text style={{ fontFamily: fonts.bodyBold, fontSize: 9, color: MOBILE_PHONE_SIGNALS.limeInk }}>置顶</Text></View> : null}
                </View>
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: skin.muted }}>{resolveTeaPeerStatusLine(peer) || peer.bio?.trim() || "点击展开伙伴档案"}</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={skin.ink} />
            </Pressable>
          ))}
        </View>
      ) : (
        <View style={{ gap: 7 }}>
          <View style={styles.secRow}>
            <Text style={[styles.secTitle, { color: skin.muted }]}>CHANNELS // 加密群聊</Text>
            <Pressable onPress={() => setSubPanel("create_group")}><Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: skin.online }}>+ 新建群组</Text></Pressable>
          </View>
          {filteredGroups.length === 0 ? (
            <View style={[styles.emptyCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
              <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center" }}>暂无群聊，可拉多位伙伴共建最多 64 人的加密协作频道。</Text>
            </View>
          ) : filteredGroups.map((room) => {
            const unread = unreadByRoom[room.id] ?? 0;
            return (
              <Pressable key={room.id} onPress={() => { triggerCommitHaptic(reducedMotion); useTeaHouse.getState().setActiveRoom(room.id); onOpenPartnerRoom(room.id); }} style={({ pressed }) => [styles.peerRow, { backgroundColor: pressed ? skin.surfaceSoft : skin.screen, ...hardFrame }, det(pressed, 0.98)]}>
                <View style={[styles.groupIcon, { backgroundColor: MOBILE_PHONE_SIGNALS.cyan, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                  <MaterialCommunityIcons name="account-group-outline" size={19} color={MOBILE_PHONE_SIGNALS.cyanInk} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>{resolveTeaRoomTitle(room, selfId)}</Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: skin.muted }}>{room.members.length} 位成员 · E2EE</Text>
                </View>
                {unread > 0 ? (
                  <View style={[styles.unreadSticker, { backgroundColor: MOBILE_PHONE_SIGNALS.orange, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                    <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: MOBILE_PHONE_SIGNALS.orangeInk }}>{unread > 99 ? "99+" : unread}</Text>
                  </View>
                ) : <MaterialCommunityIcons name="chevron-right" size={18} color={skin.ink} />}
              </Pressable>
            );
          })}
        </View>
      )}
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  gateWrap: { padding: 14, flexGrow: 1, justifyContent: "center" },
  gateCard: { borderRadius: 14, borderWidth: 2, borderBottomWidth: 4, borderRightWidth: 4, overflow: "hidden" },
  gateBadge: { width: 52, height: 52, borderRadius: 12, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  centerBox: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 10 },
  cautionStrip: { height: 7, flexDirection: "row", overflow: "hidden", gap: 8, paddingHorizontal: 4 },
  cautionSlash: { width: 16, height: 14, marginTop: -3, transform: [{ skewX: "-28deg" }] },
  scopeTip: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10, borderWidth: 1.5 },
  heroCollector: { borderRadius: 14, borderWidth: 2, borderBottomWidth: 3.5, borderRightWidth: 3.5, overflow: "hidden", position: "relative" },
  heroWatermark: { position: "absolute", right: 10, top: 8, fontFamily: fonts.monoBold, fontSize: 44, lineHeight: 46 },
  heroInner: { flexDirection: "row", alignItems: "center", gap: 10, padding: 11 },
  microTag: { paddingHorizontal: 5, paddingVertical: 1.5, borderRadius: 4, borderWidth: 1 },
  plusKey: { width: 34, height: 34, borderRadius: 9, borderWidth: 2, borderBottomWidth: 3, borderRightWidth: 3, alignItems: "center", justifyContent: "center" },
  quickDeck: { borderRadius: 12, borderWidth: 2, borderBottomWidth: 3.5, borderRightWidth: 3.5, overflow: "hidden" },
  quickAction: { flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 12, paddingVertical: 11, borderBottomWidth: 1.5 },
  secRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 },
  secTitle: { fontSize: 10.5, fontFamily: fonts.monoBold, letterSpacing: 0.5 },
  filmFrame: { alignItems: "center", gap: 4, width: 62, paddingVertical: 6, paddingHorizontal: 4, borderRadius: 10, borderWidth: 1.5 },
  sprocketRow: { flexDirection: "row", gap: 5 },
  sprocketDot: { width: 6, height: 3, borderRadius: 1 },
  segFrame: { flexDirection: "row", padding: 3, borderRadius: 11, borderWidth: 2, gap: 4 },
  segBlade: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingVertical: 7, borderRadius: 8, borderWidth: 1.5 },
  peerRow: { flexDirection: "row", alignItems: "center", gap: 10, padding: 9, borderRadius: 12, borderWidth: 1.5, borderBottomWidth: 3, borderRightWidth: 3 },
  groupIcon: { width: 38, height: 38, borderRadius: 10, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  unreadSticker: { minWidth: 22, height: 20, borderRadius: 6, borderWidth: 1.5, paddingHorizontal: 5, alignItems: "center", justifyContent: "center" },
  emptyCard: { padding: 14, borderRadius: 12, borderWidth: 1.5 },
  backBlade: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1.5 },
  subHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  dossierCard: { borderRadius: 14, borderWidth: 2, borderBottomWidth: 4, borderRightWidth: 4, overflow: "hidden" },
  blueprintBanner: { padding: 14, borderBottomWidth: 2, overflow: "hidden", position: "relative" },
  cornerTick: { position: "absolute", width: 10, height: 10, borderTopWidth: 2, borderLeftWidth: 2 },
  verifiedStamp: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5, borderWidth: 1.5 },
  fpPlate: { alignSelf: "flex-start", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5, borderWidth: 1 },
  bioPlate: { padding: 10, borderRadius: 10, borderWidth: 1.5, gap: 4 },
  specChip: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7, borderWidth: 1.5 },
  ticketCard: { borderRadius: 14, borderWidth: 2, borderBottomWidth: 4, borderRightWidth: 4, overflow: "hidden" },
  ticketTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 12, paddingVertical: 9, borderBottomWidth: 1.5 },
  countdownPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 2.5, borderRadius: 6, borderWidth: 1.5 },
  dualSlotRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-around", width: "100%" },
  slotItem: { alignItems: "center", gap: 5, width: 88 },
  emptySlot: { width: 46, height: 46, borderRadius: 12, borderWidth: 2, borderStyle: "dashed", alignItems: "center", justifyContent: "center" },
  perfRow: { height: 22, flexDirection: "row", alignItems: "center", justifyContent: "center", position: "relative" },
  perfNotchLeft: { position: "absolute", left: -11, width: 22, height: 22, borderRadius: 11, borderWidth: 2 },
  perfNotchRight: { position: "absolute", right: -11, width: 22, height: 22, borderRadius: 11, borderWidth: 2 },
  perfDashed: { flex: 1, marginHorizontal: 14, borderTopWidth: 1.5, borderStyle: "dashed" },
  qrFrame: { padding: 10, borderRadius: 12, backgroundColor: "#FFFFFF", borderWidth: 2 },
  qrPlaceholder: { width: 140, height: 140, alignItems: "center", justifyContent: "center", gap: 6 },
  hardCard: { padding: 12, borderRadius: 14, borderWidth: 2, borderBottomWidth: 3.5, borderRightWidth: 3.5, gap: 10 },
  singleInput: { height: 38, borderRadius: 10, borderWidth: 1.5, paddingHorizontal: 11, fontSize: 12.5 },
  textBox: { minHeight: 72, borderRadius: 10, borderWidth: 1.5, padding: 10, fontSize: 12.5, textAlignVertical: "top" },
  checkBox: { width: 20, height: 20, borderRadius: 5, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  limeCta: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderWidth: 2, borderBottomWidth: 3.5, borderRightWidth: 3.5, borderColor: MOBILE_PHONE_SIGNALS.petrolInk },
  hardSecondaryBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 10, borderWidth: 1.5, borderBottomWidth: 3, borderRightWidth: 3 },
});
