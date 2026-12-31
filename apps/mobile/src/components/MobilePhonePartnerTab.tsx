/** Main-phone E2EE contacts. Issuing an invite, previewing one, and confirming it are separate actions. */
import { memo, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Image, Pressable, ScrollView, Share, StyleSheet, TextInput, View, type ImageSourcePropType } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { TEA_MAX_GROUP_MEMBERS, TEA_MAX_TITLE_LEN, type TeaPeerView } from "@herdr-pocket/protocol";
import { setTeaHouseEnabled, useAssistant } from "../lib/assistant";
import { MOBILE_LIVE_AVATAR_ASSETS } from "../lib/liveAvatarPresets";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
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
import { MobilePartnerPhoneBumpStage } from "./MobilePartnerPhoneBumpStage";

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
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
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

export const MobilePhonePartnerTab = memo(function MobilePhonePartnerTab(props: MobilePhonePartnerTabProps) {
  // Guard before any store selector, invite effect or QR generation runs.
  if (props.assistantId !== "main") return null;
  return <PrimaryPhonePartners {...props} />;
});

const PrimaryPhonePartners = memo(function PrimaryPhonePartners({
  skin, isDark, assistantName, reducedMotion, onOpenPartnerRoom, onActivityPing, onRegisterBackHandler,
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
  const activeInvite = useTeaHouse((s) => s.activeInvite?.invite.kind === "dm" &&
    s.activeInvite.invite.creator?.identityId === s.identity?.identityId ? s.activeInvite : null);
  const queued = useTeaHouse(s => s.queuedInviteLink);
  const inviteError = useTeaHouse((s) => s.inviteError);
  const pendingInvitePreview = useTeaHouse((s) => s.pendingInvitePreview);

  const [panel, setSubPanel] = useState<PartnerSubPanel>("roster");
  const [copyBumpSeq, setCopyBumpSeq] = useState(0);
  const subPanel = pendingInvitePreview ? "join" : panel;
  const [rosterSeg, setRosterSeg] = useState<RosterSegment>("peers");
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const [peerId, setSelectedPeer] = useState<string | null>(null);
  const selectedPeer = !pendingInvitePreview && peerId && peers.find(p => p.peerIdentityId === peerId && p.peerIdentityId !== identity?.identityId);
  const [rosterQuery, setRosterQuery] = useState("");
  const live = useRef(true);
  const working = useRef(false);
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
  const posterBg = skin.surfaceSoft;
  const primary = { backgroundColor: skin.bubbleOwner, borderColor: skin.bubbleOwner };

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
    const id = setInterval(() => setNowMs(Date.now()), TEA_INVITE_COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [subPanel, activeInvite]);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => {
    if (!teaEnabled || !ready || vaultLocked || !identity?.identityId) return;
    if (queued) {
      void useTeaHouse.getState().consumeQueuedInviteLink().catch(() => {
        if (live.current) setNoticeText("无法解析邀请，请确认链接仍有效。");
      });
    }
  }, [teaEnabled, ready, vaultLocked, identity?.identityId, queued]);
  useEffect(() => {
    onRegisterBackHandler?.(() => {
      if (subPanel === "join") {
        useTeaHouse.getState().dismissPendingInvite();
        setSelectedPeer(null); setQuickMenuOpen(false); setSubPanel("roster");
      } else if (selectedPeer) setSelectedPeer(null);
      else if (quickMenuOpen) setQuickMenuOpen(false);
      else if (subPanel !== "roster") setSubPanel("roster");
      else return false;
      return true;
    });
    return () => onRegisterBackHandler?.(null);
  }, [onRegisterBackHandler, selectedPeer, subPanel, quickMenuOpen]);

  const selfId = identity?.identityId ?? null;
  const currentOwner = () => {
    const state = useTeaHouse.getState();
    return live.current && !!selfId && state.ready && !state.vaultLocked && state.identity?.identityId === selfId;
  };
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

  const flashNotice = (msg: string) => {
    if (live.current) { setNoticeText(msg); onActivityPing?.(msg); }
  };
  const runAsync = async (fn: () => Promise<void>, fallbackErr: string) => {
    if (!live.current || working.current) return;
    triggerCommitHaptic(reducedMotion);
    working.current = true;
    setBusyAction(true);
    try { await fn(); } catch { flashNotice(fallbackErr); }
    finally { working.current = false; if (live.current) setBusyAction(false); }
  };

  const issueInvite = () => void runAsync(async () => {
    const tea = useTeaHouse.getState();
    if (!currentOwner()) return;
    if (activeInvite && tea.activeInvite === activeInvite) await tea.revokeActiveInvite();
    if (!currentOwner()) return;
    await tea.createInvite("dm");
    if (live.current) setNowMs(Date.now());
  }, "未能生成邀请，请重试");
  const handleOpenInviteTicket = () => {
    setNowMs(Date.now());
    setQuickMenuOpen(false);
    setSelectedPeer(null);
    setSubPanel("invite");
    if (!activeInvite || activeInvite.invite.expiresAt <= Date.now()) issueInvite();
  };

  const handleMessagePeer = (peer: TeaPeerView) => {
    triggerCommitHaptic(reducedMotion);
    const roomId = resolveTeaDmRoomId(useTeaHouse.getState().rooms, identity, peer.peerIdentityId);
    if (!currentOwner()) return;
    if (!roomId) { flashNotice("尚未建立私聊房间，请刷新同步"); return; }
    useTeaHouse.getState().setActiveRoom(roomId);
    setSelectedPeer(null);
    onOpenPartnerRoom(roomId);
  };

  if (!teaEnabled) {
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.gateWrap}>
        <View style={[styles.gateCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <CautionStripeBand primary={skin.bubbleOwner} dark={skin.frameBorder} />
          <View style={{ padding: 16, alignItems: "center", gap: 10 }}>
            <View style={[styles.gateBadge, { backgroundColor: skin.bubbleOwner, borderColor: skin.frameBorder }]}>
              <MaterialCommunityIcons name="shield-account-outline" size={26} color={skin.bubbleOwnerInk} />
            </View>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: skin.ink }}>开启伙伴加密通讯录</Text>
            <Text style={{ fontSize: 12, lineHeight: 18, color: skin.muted, textAlign: "center" }}>
              与好友及其助理建立端到端加密私聊与 64 人群组，通过邀请链接添加伙伴，独立收纳在助理的手机内。
            </Text>
            <Pressable
              testID="phone-partner-enable-btn"
              disabled={busyAction}
              onPress={() => void runAsync(async () => { await setTeaHouseEnabled(true); if (await useTeaHouse.getState().ensureInitialized()) flashNotice("伙伴通讯录已就绪"); }, "开启伙伴频道失败")}
              style={({ pressed }) => [styles.primaryCta, primary, { opacity: busyAction ? 0.65 : 1 }, det(pressed)]}
            >
              <MaterialCommunityIcons name="account-plus-outline" size={16} color={skin.bubbleOwnerInk} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.bubbleOwnerInk }}>{busyAction ? "正在初始化密钥…" : "开启伙伴频道"}</Text>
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
        <Pressable onPress={() => void useTeaHouse.getState().syncAll()} style={[styles.primaryCta, primary, { paddingVertical: 8 }]}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.bubbleOwnerInk }}>重新同步</Text>
        </Pressable>
      </View>
    );
  }

  if (!ready || !identity) {
    return (
      <View style={styles.centerBox}>
        <Text style={{ fontSize: 13, color: skin.muted }}>伙伴身份暂未就绪</Text>
        <Pressable onPress={() => void useTeaHouse.getState().ensureInitialized()} style={[styles.primaryCta, primary]}>
          <Text style={{ color: skin.bubbleOwnerInk }}>重新同步</Text>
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
              <View style={[styles.verifiedStamp, { backgroundColor: skin.onlineSoft, borderColor: skin.frameBorder }]}>
                <MaterialCommunityIcons name="check-decagram" size={10.5} color={skin.online} />
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 9, color: skin.online }}>E2EE VERIFIED</Text>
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
                      <View style={{ width: 5, height: 5, backgroundColor: skin.unreadSoft }} />
                      <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.ink }}>{tag}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
            <View style={{ flexDirection: "row", gap: 8, marginTop: 2 }}>
              <Pressable testID="phone-partner-profile-send-btn" onPress={() => handleMessagePeer(selectedPeer)} style={({ pressed }) => [styles.primaryCta, primary, { flex: 1 }, det(pressed)]}>
                <MaterialCommunityIcons name="message-text-outline" size={16} color={skin.bubbleOwnerInk} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.bubbleOwnerInk }}>发消息</Text>
              </Pressable>
              <Pressable onPress={() => { triggerCommitHaptic(reducedMotion); void useTeaHouse.getState().setPeerPinned(selectedPeer.peerIdentityId, !selectedPeer.pinned); }} style={({ pressed }) => [styles.hardSecondaryBtn, { backgroundColor: skin.screen, borderColor: skin.frameBorder }, det(pressed)]}>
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
    const available = !!activeInvite && remainingMs > 0 && !busyAction;
    const link = () => {
      const state = useTeaHouse.getState();
      return currentOwner() && available && state.activeInvite === activeInvite &&
        activeInvite.invite.expiresAt > Date.now() ? activeInvite.url : undefined;
    };
    return (
      <ScrollView contentContainerStyle={{ padding: 12, gap: 12 }}>
        <BackBlade label="返回" onPress={() => setSubPanel("roster")} skin={skin} reducedMotion={reducedMotion} />
        <View testID="phone-partner-invite-ticket" style={[styles.hardCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, alignItems: "center" }]}>
          <MobilePartnerPhoneBumpStage
            selfName={identity.displayName || assistantName}
            hasInvite={available}
            isDark={isDark}
            triggerKey={available ? `${activeInvite.url}#${copyBumpSeq}` : null}
          />
          <PartnerPortrait syncedSelf={syncedSelf} label={identity.displayName || assistantName} size={46} skin={skin} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: skin.ink }}>{identity.displayName || assistantName}</Text>
          <Text style={{ fontSize: 12, color: skin.muted }}>扫码添加伙伴</Text>
          {available && QrComp ? (
            <View style={[styles.qrFrame, { borderColor: skin.line }]}>
              <QrComp value={activeInvite.url} size={164} color="#151823" backgroundColor="#FFFFFF" />
            </View>
          ) : null}
          <Text style={{ fontSize: 12, color: skin.muted }}>
            {available ? formatInviteCountdownMmSs(remainingMs) + " 后过期" : busyAction ? "正在生成邀请…" :
              activeInvite ? "邀请已过期" : inviteError ? "暂时无法生成邀请" : "暂无有效邀请"}
          </Text>
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
            <Pressable testID="phone-partner-copy" disabled={!available} onPress={() => void runAsync(async () => {
              const url = link();
              if (url && await Clipboard.setStringAsync(url)) { setCopyBumpSeq((n) => n + 1); flashNotice("已复制邀请链接"); }
            }, "复制失败，请重试")} style={[styles.primaryCta, primary, { opacity: available ? 1 : 0.5 }]}>
              <Text style={{ fontSize: 12, color: skin.bubbleOwnerInk }}>复制邀请链接</Text>
            </Pressable>
            <Pressable disabled={!available} onPress={() => {
              const url = link();
              if (url) void Share.share({ message: url }).catch(() => flashNotice("未能打开分享"));
            }} style={[styles.hardSecondaryBtn, { borderColor: skin.line, opacity: available ? 1 : 0.5 }]}>
              <Text style={{ fontSize: 12, color: skin.ink }}>分享</Text>
            </Pressable>
            <Pressable testID="phone-partner-rotate" disabled={busyAction} style={styles.quickAction} onPress={issueInvite}>
              <Text style={{ fontSize: 12, color: skin.online }}>{available ? "换新" : "重新生成"}</Text>
            </Pressable>
            {available ? <Pressable style={styles.quickAction} onPress={() => void runAsync(async () => {
              if (link()) await useTeaHouse.getState().revokeActiveInvite();
            }, "未能撤销邀请")}>
              <Text style={{ fontSize: 12, color: skin.badgeRed }}>撤销</Text>
            </Pressable> : null}
          </View>
          <Text style={{ fontSize: 12, color: skin.muted }}>只把邀请交给你想添加的伙伴。</Text>
        </View>
      </ScrollView>
    );
  }

  if (subPanel === "join") {
    const editInvite = (text: string) => {
      if (!currentOwner()) return;
      setSubPanel("join");
      if (pendingInvitePreview) useTeaHouse.getState().dismissPendingInvite();
      setJoinInput(text);
    };
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
        <BackBlade label="返回伙伴列表" onPress={() => { useTeaHouse.getState().dismissPendingInvite(); setSubPanel("roster"); }} skin={skin} reducedMotion={reducedMotion} />
        <View style={[styles.hardCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink }}>粘贴邀请码并核验握手</Text>
          <TextInput testID="phone-partner-invite-input" editable={!busyAction} value={joinInput} onChangeText={editInvite} placeholder="粘贴好友发来的邀请链接或口令…" placeholderTextColor={skin.muted} multiline style={[styles.textBox, { backgroundColor: skin.screen, borderColor: skin.frameBorder, color: skin.ink }]} />
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable onPress={async () => { const clip = await Clipboard.getStringAsync().catch(() => ""); if (clip.trim()) editInvite(clip.trim()); }} style={[styles.hardSecondaryBtn, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}>
              <MaterialCommunityIcons name="clipboard-arrow-down-outline" size={15} color={skin.ink} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>粘贴</Text>
            </Pressable>
            <Pressable testID="phone-partner-preview" disabled={busyAction || !joinInput.trim()} onPress={() => void runAsync(async () => {
              if (!currentOwner()) return;
              setNoticeText(null);
              const preview = await useTeaHouse.getState().previewInvite(joinInput.trim());
              if (currentOwner() && preview && preview === useTeaHouse.getState().pendingInvitePreview) flashNotice("请核对邀请人与会话指纹");
            }, "邀请链接无效或已过期")} style={[styles.primaryCta, primary, { flex: 1, opacity: busyAction || !joinInput.trim() ? 0.55 : 1 }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.bubbleOwnerInk }}>{busyAction ? "核验中…" : "解析并预览"}</Text>
            </Pressable>
          </View>
        </View>

        {pendingInvitePreview ? (
          <View testID="phone-partner-handshake-preview" style={[styles.hardCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
            <MobilePartnerPhoneBumpStage
              selfName={identity.displayName || assistantName}
              peerName={pendingInvitePreview.preview.creator.displayName}
              hasInvite
              isDark={isDark}
              triggerKey={pendingInvitePreview.preview.token}
            />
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
              <Pressable testID="phone-partner-confirm" disabled={busyAction} onPress={() => void runAsync(async () => { const state = useTeaHouse.getState();
                if (!currentOwner() || state.pendingInvitePreview !== pendingInvitePreview || !(pendingInvitePreview.preview.expiresAt > Date.now()))
                  throw new Error("邀请已变更");
                const acc = await state.acceptPendingInvite();
                if (!currentOwner()) return;
                setJoinInput(""); setSubPanel("roster"); flashNotice(`已与 ${acc.peer.displayName} 完成握手`); onOpenPartnerRoom(acc.room.id);
              }, "完成握手失败")} style={[styles.primaryCta, primary, { flex: 1 }]}>
                <MaterialCommunityIcons name="check-decagram-outline" size={15} color={skin.bubbleOwnerInk} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.bubbleOwnerInk }}>确认握手并加入</Text>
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
          <View style={[styles.countdownPill, { backgroundColor: skin.bubbleOwner, borderColor: skin.frameBorder }]}>
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: skin.bubbleOwnerInk }}>{selectedMemberIds.length} / {TEA_MAX_GROUP_MEMBERS}</Text>
          </View>
        </View>
        <View style={[styles.hardCard, { backgroundColor: skin.surfaceSoft, ...hardFrame }]}>
          <TextInput value={groupTitle} onChangeText={setGroupTitle} maxLength={TEA_MAX_TITLE_LEN} placeholder="输入群组名称…" placeholderTextColor={skin.muted} style={[styles.singleInput, { backgroundColor: skin.screen, borderColor: skin.frameBorder, color: skin.ink }]} />
          <TextInput value={groupQuery} onChangeText={setGroupQuery} placeholder="按昵称筛选好友…" placeholderTextColor={skin.muted} style={[styles.singleInput, { backgroundColor: skin.screen, borderColor: skin.line, color: skin.ink }]} />
          {groupCandidatePeers.length === 0 ? (
            <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center", paddingVertical: 14 }}>暂无可选好友，先通过邀请链接添加伙伴吧。</Text>
          ) : groupCandidatePeers.map((peer) => {
            const checked = selectedMemberIds.includes(peer.peerIdentityId);
            return (
              <Pressable key={peer.peerIdentityId} accessibilityRole="checkbox" accessibilityState={{ checked }} onPress={() => toggleMember(peer.peerIdentityId)} style={[styles.peerRow, { backgroundColor: checked ? skin.onlineSoft : skin.screen, borderColor: checked ? skin.frameBorder : skin.line }]}>
                <PartnerPortrait avatarId={peer.avatarId} label={peer.displayName} size={34} skin={skin} />
                <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>{peer.displayName}</Text>
                <View style={[styles.checkBox, { borderColor: skin.frameBorder, backgroundColor: checked ? skin.bubbleOwner : "transparent" }]}>
                  {checked ? <MaterialCommunityIcons name="check" size={13} color={skin.bubbleOwnerInk} /> : null}
                </View>
              </Pressable>
            );
          })}
          <Pressable disabled={busyAction || !groupTitle.trim() || selectedMemberIds.length === 0} onPress={() => void runAsync(async () => { const room = await useTeaHouse.getState().createGroup(groupTitle.trim(), selectedMemberIds); setGroupTitle(""); setSelectedMemberIds([]); setSubPanel("roster"); flashNotice(`已创建群组「${room.title}」`); onOpenPartnerRoom(room.id); }, "创建群组失败")} style={[styles.primaryCta, primary, { opacity: busyAction || !groupTitle.trim() || selectedMemberIds.length === 0 ? 0.5 : 1 }]}>
            <MaterialCommunityIcons name="account-multiple-plus-outline" size={16} color={skin.bubbleOwnerInk} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.bubbleOwnerInk }}>{busyAction ? "正在创建群组…" : "创建加密群组"}</Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
      {/* Hero Self Collector Card */}
      <View testID="phone-partner-self-card" style={[styles.heroCollector, { backgroundColor: posterBg, ...hardFrame }]}>
        <CautionStripeBand primary={skin.bubbleOwner} dark={skin.frameBorder} />
        <Text pointerEvents="none" style={[styles.heroWatermark, { color: skin.watermark, top: 14, right: 12 }]}>ID</Text>
        <View style={styles.heroInner}>
          <PartnerPortrait syncedSelf={syncedSelf} label={identity?.displayName || assistantName} size={48} skin={skin} ringColor={skin.frameBorder} />
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: skin.ink }}>{identity?.displayName || assistantName}</Text>
              <View style={[styles.microTag, { backgroundColor: skin.onlineSoft, borderColor: skin.frameBorder }]}>
                <Text style={{ fontFamily: fonts.monoBold, fontSize: 9, color: skin.online }}>E2EE</Text>
              </View>
            </View>
            <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10.5, color: skin.muted }}>
              {identity?.statusText?.trim() || `FP // ${(identity?.fingerprint || "ENCRYPTED").slice(0, 12)}`}
            </Text>
          </View>
          <Pressable testID="phone-partner-quick-add-btn" accessibilityRole="button" accessibilityLabel="伙伴快捷操作" onPress={() => { triggerCommitHaptic(reducedMotion); setQuickMenuOpen((v) => !v); }} style={({ pressed }) => [styles.plusKey, { backgroundColor: quickMenuOpen ? skin.unreadSoft : skin.bubbleOwner, borderColor: skin.frameBorder }, det(pressed, 0.94)]}>
            <MaterialCommunityIcons name={quickMenuOpen ? "close" : "plus"} size={18} color={quickMenuOpen ? skin.unread : skin.bubbleOwnerInk} />
          </Pressable>
        </View>
      </View>

      {quickMenuOpen ? (
        <View style={[styles.quickDeck, { backgroundColor: skin.screen, ...hardFrame }]}>
          <Pressable testID="phone-partner-show-invite" onPress={handleOpenInviteTicket} style={[styles.quickAction, { borderBottomColor: skin.line }]}>
            <MaterialCommunityIcons name="qrcode-plus" size={16} color={skin.online} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>出示我的邀请二维码</Text>
          </Pressable>
          <Pressable testID="phone-partner-accept-invite" onPress={() => { setQuickMenuOpen(false); setSubPanel("join"); }} style={[styles.quickAction, { borderBottomColor: skin.line }]}>
            <MaterialCommunityIcons name="link-variant-plus" size={16} color={skin.online} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>输入伙伴邀请链接</Text>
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
              <Pressable key={peer.peerIdentityId} onPress={() => { triggerCommitHaptic(reducedMotion); setSelectedPeer(peer.peerIdentityId); }} style={({ pressed }) => [styles.filmFrame, { backgroundColor: skin.surfaceSoft, borderColor: peer.pinned ? skin.frameBorder : skin.line }, det(pressed)]}>
                <View style={styles.sprocketRow}>
                  {[0, 1, 2].map((i) => <View key={i} style={[styles.sprocketDot, { backgroundColor: peer.pinned ? skin.bubbleOwner : skin.line }]} />)}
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
            <Pressable key={seg.id} testID={`phone-partner-segment-${seg.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); setRosterSeg(seg.id); }} style={({ pressed }) => [styles.segBlade, { backgroundColor: active ? skin.bubbleOwner : "transparent", borderColor: active ? skin.frameBorder : "transparent", borderBottomWidth: active ? 2.5 : 0, borderRightWidth: active ? 2.5 : 0 }, det(pressed, 0.97)]}>
              <MaterialCommunityIcons name={seg.icon} size={14} color={active ? skin.bubbleOwnerInk : skin.muted} />
              <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 12, color: active ? skin.bubbleOwnerInk : skin.muted }}>{seg.label}</Text>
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
              <Text style={{ fontSize: 12, color: skin.muted, textAlign: "center" }}>还没有伙伴好友，点右上角「+」生成邀请链接或输入伙伴邀请链接。</Text>
            </View>
          ) : filteredPeers.map((peer) => (
            <Pressable key={peer.peerIdentityId} onPress={() => { triggerCommitHaptic(reducedMotion); setSelectedPeer(peer.peerIdentityId); }} style={({ pressed }) => [styles.peerRow, { backgroundColor: pressed ? skin.surfaceSoft : skin.screen, ...hardFrame }, det(pressed, 0.98)]}>
              <PartnerPortrait avatarId={peer.avatarId} label={peer.displayName} size={38} skin={skin} />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink, flexShrink: 1 }}>{peer.displayName}</Text>
                  {peer.pinned ? <View style={[styles.microTag, { backgroundColor: skin.bubbleOwner, borderColor: skin.frameBorder }]}><Text style={{ fontFamily: fonts.bodyBold, fontSize: 9, color: skin.bubbleOwnerInk }}>置顶</Text></View> : null}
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
                <View style={[styles.groupIcon, { backgroundColor: skin.onlineSoft, borderColor: skin.frameBorder }]}>
                  <MaterialCommunityIcons name="account-group-outline" size={19} color={skin.online} />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink }}>{resolveTeaRoomTitle(room, selfId)}</Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: skin.muted }}>{room.members.length} 位成员 · E2EE</Text>
                </View>
                {unread > 0 ? (
                  <View style={[styles.unreadSticker, { backgroundColor: skin.unreadSoft, borderColor: skin.frameBorder }]}>
                    <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.unread }}>{unread > 99 ? "99+" : unread}</Text>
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
  countdownPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 2.5, borderRadius: 6, borderWidth: 1.5 },
  qrFrame: { padding: 10, borderRadius: 12, backgroundColor: "#FFFFFF", borderWidth: 2 },
  hardCard: { padding: 12, borderRadius: 14, borderWidth: 2, borderBottomWidth: 3.5, borderRightWidth: 3.5, gap: 10 },
  singleInput: { height: 38, borderRadius: 10, borderWidth: 1.5, paddingHorizontal: 11, fontSize: 12.5 },
  textBox: { minHeight: 72, borderRadius: 10, borderWidth: 1.5, padding: 10, fontSize: 12.5, textAlignVertical: "top" },
  checkBox: { width: 20, height: 20, borderRadius: 5, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  primaryCta: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, minHeight: 42, borderWidth: 1 },
  hardSecondaryBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 10, borderWidth: 1.5, borderBottomWidth: 3, borderRightWidth: 3 },
});
