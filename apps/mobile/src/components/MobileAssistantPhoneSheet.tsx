/**
 * Simplified Native Mobile (Android & iOS) Companion Smartphone — 「小羊的消息来源中心」:
 * - Slim compact identity header (avatar + `<name>的手机 · 消息来源` + live online/unread counter
 *   + top-right Palette button `phone-open-dressup-btn` for on-demand Dress-Up Studio).
 * - Simplified 2/3-tab bottom bar (`消息` | optional `伙伴` when partnersEnabled | `来源`).
 * - Tab 1 「消息」: Immediate unified inbox showing partner chats/groups, social IM chats/groups,
 *   and message/subscription dynamics with `全部 | 伙伴 | IM 账号 | 动态` filters & channel chips.
 * - Tab 2 「伙伴」: E2EE contacts, 64-member groups, and perforated boarding-pass QR invite ticket.
 * - Tab 3 「来源」: Unified Social IM Accounts + Message Subscription Sources / Briefings hub
 *   (also seamlessly accepts `initialTab="journal"` as an alias).
 * - On-demand 「装扮」: Full 4-lens Dress-Up Studio (`MobilePhoneSkinShowcase`) with `← 返回消息`
 *   top bar, opened via `phone-open-dressup-btn` or `initialTab="dress"` / `"dressup"`.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Modal, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, type Href } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import { useAssistant } from "../lib/assistant";
import { getCachedMobileAssistantAttachmentUri, loadMobileAssistantAttachmentUri } from "../lib/assistantAttachments";
import { loadConfig, loadMemories, useAssistantConfig } from "../lib/assistantConfig";
import { loadToken } from "../lib/auth";
import {
  MOBILE_PHONE_CHANNELS,
  MOBILE_PHONE_SIGNALS,
  countUnreadByChannel,
  deriveMobileExternalThreads,
  deriveMobilePartnerThreads,
  mergeMobilePhoneThreads,
  planMobilePhoneSend,
  resolveMobilePhoneAppearance,
  resolveMobilePhoneEffectivePalette,
  useMobilePhoneSkins,
  type MobilePhoneMessage,
  type MobilePhoneTabId,
} from "../lib/mobilePhoneSkins";
import {
  buildMobileSocialChannelChips,
  buildMobileUnifiedInboxEntries,
  deriveMobileDynamicUpdates,
  deriveMobilePhoneSocialAccounts,
  normalizeMobilePhoneTab,
  resolveMobilePhoneVisibleBottomTabs,
  summarizeMobilePhoneHeaderStatus,
  type MobilePhoneCanonicalTab,
  type MobilePhoneDynamicUpdate,
  type MobilePhoneInboxFilter,
  type MobilePhoneSocialChannel,
} from "../lib/mobilePhoneSources";
import { useMobileProjectBots } from "../lib/mobileProjectBotClient";
import { useLive, useSettings } from "../lib/store";
import { useTeaHouse } from "../lib/teaHouse";
import { resolveTeaProfileAvatarOption } from "../lib/teaHouseHelpers";
import { resolveTactilePressScale, triggerCommitHaptic, useReducedMotionFlag } from "../theme/pocketMotion";
import { fonts, type Palette } from "../theme/tokens";
import { MobileLivingCompanion, resolveMobileCompanionStaticPoster } from "./MobileLivingCompanion";
import { MobilePhoneJournalTab } from "./MobilePhoneJournalTab";
import { MobilePhonePartnerTab } from "./MobilePhonePartnerTab";
import { MobilePhoneSkinShowcase, MobilePhoneWallpaperBackdrop } from "./MobilePhoneSkinShowcase";
import { MobilePhoneThreadPane, MobilePhoneUpdateDetailPane } from "./MobilePhoneThreadPane";

export type { MobilePhoneTabId };

export interface MobileAssistantPhoneSheetProps {
  visible: boolean;
  palette: Palette;
  assistantName: string;
  onDismiss: () => void;
  onPromoteToMainChat?: (snippet: string) => Promise<boolean> | void;
  initialTab?: MobilePhoneTabId;
  initialAssistantId?: string;
}

function formatNowHhMm(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function RealSignalBars({ status, activeColor, mutedColor }: { status: string; activeColor: string; mutedColor: string }) {
  const lit = status === "online" ? 4 : status === "connecting" ? 2 : 1;
  return (
    <View style={styles.signalBars} accessibilityLabel={`实时连接强度 ${lit}/4`}>
      {[4, 7, 10, 13].map((h, i) => (
        <View key={h} style={{ width: 2.5, height: h, borderRadius: 1, backgroundColor: i < lit ? activeColor : mutedColor, opacity: i < lit ? 1 : 0.35 }} />
      ))}
    </View>
  );
}

export const MobileAssistantPhoneSheet = memo(function MobileAssistantPhoneSheet({
  visible,
  palette,
  assistantName,
  onDismiss,
  onPromoteToMainChat,
  initialTab,
  initialAssistantId,
}: MobileAssistantPhoneSheetProps) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const reducedMotion = useReducedMotionFlag();

  const items = useAssistant((s) => s.items);
  const reminders = useAssistant((s) => s.reminders);
  const assistantBusy = useAssistant((s) => s.busy);
  const teaEnabled = useAssistant((s) => s.teaHouseEnabled);
  const linkStatus = useLive((s) => s.link);
  const server = useSettings((s) => s.server);
  const deviceId = useSettings((s) => s.deviceId);
  const config = useAssistantConfig((s) => s.config);
  const memories = useAssistantConfig((s) => s.memories);
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const projectBots = useMemo(() => projectOverview?.projects ?? [], [projectOverview]);

  const teaIdentity = useTeaHouse((s) => s.identity);
  const teaRooms = useTeaHouse((s) => s.rooms);
  const teaMessagesByRoom = useTeaHouse((s) => s.messagesByRoom);
  const teaUnreadByRoom = useTeaHouse((s) => s.unreadByRoom);
  const skinState = useMobilePhoneSkins((s) => s);

  const [activeTab, setActiveTab] = useState<MobilePhoneCanonicalTab>(() => normalizeMobilePhoneTab(initialTab));
  const [activeAssistantId, setActiveAssistantId] = useState(initialAssistantId ?? "main");
  const [inboxFilter, setInboxFilter] = useState<MobilePhoneInboxFilter>("all");
  const [socialChannel, setSocialChannel] = useState<MobilePhoneSocialChannel | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeUpdate, setActiveUpdate] = useState<MobilePhoneDynamicUpdate | null>(null);
  const [statusHint, setStatusHint] = useState<string | null>(null);
  const [clockLabel, setClockLabel] = useState(formatNowHhMm);
  const [draftByThread, setDraftByThread] = useState<Record<string, string>>({});
  const [localRepliesByThread, setLocalRepliesByThread] = useState<Record<string, MobilePhoneMessage[]>>({});
  const [sendingPartner, setSendingPartner] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [promoteSnippet, setPromoteSnippet] = useState<string | null>(null);

  const wasVisibleRef = useRef(false);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const det = (pressed: boolean, scale = 0.96) => ({
    transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }],
  });

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      if (initialTab) setActiveTab(normalizeMobilePhoneTab(initialTab));
      if (initialAssistantId) {
        setActiveAssistantId(initialAssistantId);
        setActiveThreadId(null);
        setActiveUpdate(null);
      }
      if (teaEnabled) void useTeaHouse.getState().ensureInitialized();
      if (!useAssistantConfig.getState().config && !useAssistantConfig.getState().configError) void loadConfig();
      if (useAssistantConfig.getState().memories === null && !useAssistantConfig.getState().memoriesError) void loadMemories();
    }
    wasVisibleRef.current = visible;
  }, [visible, initialTab, initialAssistantId, teaEnabled]);

  useEffect(() => {
    if (!visible) return;
    setClockLabel(formatNowHhMm());
    const id = setInterval(() => setClockLabel(formatNowHhMm()), 30_000);
    return () => clearInterval(id);
  }, [visible]);

  useEffect(() => () => { if (hintTimerRef.current) clearTimeout(hintTimerRef.current); }, []);

  const flashHint = useCallback((hint: string, holdMs = 2200) => {
    setStatusHint(hint);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setStatusHint(null), holdMs);
  }, []);

  const isDark = palette.dark;
  const assistants = useMemo(() => {
    const list: Array<{ id: string; name: string; role: string; soulSummary?: string; memorySummary?: string }> = [
      { id: "main", name: assistantName || "小羊", role: "主助理" },
    ];
    for (const entry of projectBots) {
      if (entry.bot?.projectId) {
        list.push({ id: entry.bot.projectId, name: entry.bot.name || entry.bot.projectId, role: "协作伙伴", soulSummary: entry.bot.soulSummary, memorySummary: entry.bot.memorySummary });
      }
    }
    return list;
  }, [assistantName, projectBots]);

  const currentAssistant = useMemo(() => assistants.find((a) => a.id === activeAssistantId) ?? assistants[0]!, [assistants, activeAssistantId]);
  const appearance = useMemo(() => resolveMobilePhoneAppearance(currentAssistant.id, skinState), [currentAssistant.id, skinState]);
  const skin = useMemo(() => resolveMobilePhoneEffectivePalette(appearance, isDark), [appearance, isDark]);

  const partnerThreads = useMemo(
    () => (currentAssistant.id === "main" && teaEnabled ? deriveMobilePartnerThreads(teaRooms, teaMessagesByRoom, teaUnreadByRoom, teaIdentity?.identityId) : []),
    [currentAssistant.id, teaEnabled, teaRooms, teaMessagesByRoom, teaUnreadByRoom, teaIdentity?.identityId],
  );
  const externalThreads = useMemo(
    () => (currentAssistant.id === "main" ? deriveMobileExternalThreads(items, currentAssistant.name) : []),
    [currentAssistant.id, currentAssistant.name, items],
  );
  const socialAccounts = useMemo(
    () => (currentAssistant.id === "main" ? deriveMobilePhoneSocialAccounts(config?.connectors, externalThreads) : []),
    [currentAssistant.id, config?.connectors, externalThreads],
  );
  const dynamicScope = useMemo(
    () =>
      deriveMobileDynamicUpdates({
        assistantId: currentAssistant.id,
        assistantName: currentAssistant.name,
        items,
        memories,
        reminders,
        botSoulSummary: currentAssistant.soulSummary,
        botMemorySummary: currentAssistant.memorySummary,
      }),
    [currentAssistant.id, currentAssistant.name, items, memories, reminders, currentAssistant.soulSummary, currentAssistant.memorySummary],
  );

  const allThreads = useMemo(() => mergeMobilePhoneThreads(partnerThreads, externalThreads), [partnerThreads, externalThreads]);
  const unreadByChannel = useMemo(() => countUnreadByChannel(allThreads), [allThreads]);
  const socialUnread = unreadByChannel.feishu + unreadByChannel.wechat + unreadByChannel.qq + unreadByChannel.dingtalk + unreadByChannel.wecom;
  const socialChips = useMemo(() => buildMobileSocialChannelChips(externalThreads, socialAccounts), [externalThreads, socialAccounts]);
  const inboxEntries = useMemo(
    () => buildMobileUnifiedInboxEntries({ partnerThreads, externalThreads, dynamicUpdates: dynamicScope.updates, filter: inboxFilter, socialChannel }),
    [partnerThreads, externalThreads, dynamicScope.updates, inboxFilter, socialChannel],
  );
  const activeThread = activeThreadId ? allThreads.find((t) => t.id === activeThreadId) ?? null : null;
  const visibleBottomTabs = useMemo(() => resolveMobilePhoneVisibleBottomTabs(teaEnabled), [teaEnabled]);
  const onlineAccountsCount = useMemo(() => socialAccounts.filter((a) => a.liveState === "connected").length, [socialAccounts]);
  const headerStatusText = useMemo(
    () => statusHint ?? summarizeMobilePhoneHeaderStatus({ linkStatus, onlineAccountsCount, totalUnread: unreadByChannel.all, isTryingOn: appearance.isTryingOn, skinName: appearance.skin.name }),
    [statusHint, linkStatus, onlineAccountsCount, unreadByChannel.all, appearance.isTryingOn, appearance.skin.name],
  );

  const getCachedAttachmentUri = useCallback(
    (att: AssistantItemAttachment) => getCachedMobileAssistantAttachmentUri(att, server, { viewerId: deviceId }),
    [server, deviceId],
  );
  const loadAttachmentUri = useCallback(
    async (att: AssistantItemAttachment) => {
      const token = await loadToken().catch(() => null);
      return loadMobileAssistantAttachmentUri(att, server, token, { viewerId: deviceId });
    },
    [server, deviceId],
  );

  const sheetWidth = Math.min(Math.max(304, width - 24), 392);
  const onlineNow = linkStatus === "online";

  if (!visible) return null;

  const activeKey = activeThread ? `${currentAssistant.id}:${activeThread.id}` : "";
  const threadMessages: MobilePhoneMessage[] = activeThread
    ? activeThread.source === "partner" ? activeThread.messages : [...activeThread.messages, ...(localRepliesByThread[activeKey] ?? [])]
    : [];

  const handleOpenThread = (threadId: string) => {
    triggerCommitHaptic(reducedMotion);
    setSendError(null);
    setActiveUpdate(null);
    setActiveThreadId(threadId);
    const target = allThreads.find((t) => t.id === threadId);
    if (target?.source === "partner") {
      useTeaHouse.getState().setActiveRoom(target.roomId);
      flashHint(`伙伴加密 · ${target.title}`, 1800);
    } else if (target) {
      flashHint(`${target.channelLabel} · ${target.title}`, 1800);
    }
  };

  const handleOpenPartnerRoomFromTab = (roomId: string) => {
    setActiveAssistantId("main");
    setActiveTab("messages");
    setInboxFilter("partner");
    setSocialChannel(null);
    setActiveUpdate(null);
    setActiveThreadId(`partner:${roomId}`);
    useTeaHouse.getState().setActiveRoom(roomId);
    flashHint("已进入端到端伙伴频道", 1800);
  };

  const handleFilterFromSources = (channel: MobilePhoneSocialChannel) => {
    setActiveTab("messages");
    setInboxFilter("social");
    setSocialChannel(channel);
    setActiveThreadId(null);
    setActiveUpdate(null);
  };

  const handleDismiss = () => {
    useTeaHouse.getState().setActiveRoom(null);
    onDismiss();
  };

  const handleOpenManageSources = (target: "social" | "sources") => {
    handleDismiss();
    router.push(`/assistant-config/plugins?tab=${target}` as Href);
  };

  const handleSendDraft = async () => {
    if (!activeThread || sendingPartner) return;
    const plan = planMobilePhoneSend(activeThread, draftByThread[activeKey] ?? "");
    if (plan.kind === "noop") return;
    triggerCommitHaptic(reducedMotion);
    setSendError(null);
    if (plan.kind === "partner_e2ee") {
      setSendingPartner(true);
      try {
        await useTeaHouse.getState().sendMessage(plan.roomId, plan.text);
        setDraftByThread((prev) => ({ ...prev, [activeKey]: "" }));
        flashHint("已加密送达伙伴", 2000);
      } catch (err) {
        setSendError(err instanceof Error ? err.message : "伙伴消息发送失败");
      } finally {
        setSendingPartner(false);
      }
      return;
    }
    const now = Date.now();
    const d = new Date(now);
    const msg: MobilePhoneMessage = {
      id: `ext_owner_${now}`,
      source: "external",
      senderKind: "owner_takeover",
      senderName: "我（补充）",
      text: plan.text,
      timeLabel: `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
      ts: now,
    };
    setDraftByThread((prev) => ({ ...prev, [activeKey]: "" }));
    setLocalRepliesByThread((prev) => ({ ...prev, [activeKey]: [...(prev[activeKey] ?? []), msg] }));
    flashHint("已记录补充回复", 1800);
  };

  const inSubView = activeTab === "dressup" || Boolean(activeThread) || Boolean(activeUpdate);
  const inboxFilters: ReadonlyArray<{ id: MobilePhoneInboxFilter; label: string; count?: number }> = [
    { id: "all", label: "全部", count: unreadByChannel.all },
    ...(teaEnabled || partnerThreads.length > 0 ? [{ id: "partner" as const, label: "伙伴", count: unreadByChannel.partner }] : []),
    { id: "social", label: "外部应用", count: socialUnread },
    { id: "updates", label: "动态" },
  ];

  return (
    <Modal visible transparent animationType="fade" onRequestClose={handleDismiss}>
      <View style={styles.backdrop}>
        <View testID="mobile-assistant-phone-sheet" style={[styles.chassisWrap, { width: sheetWidth, marginTop: insets.top + 6, marginBottom: Math.max(insets.bottom + 8, 12) }]}>
          <View pointerEvents="none" style={[styles.sideTickLeftTop, { backgroundColor: skin.bezel }]} />
          <View pointerEvents="none" style={[styles.sideTickLeftBot, { backgroundColor: skin.bezel }]} />
          <View pointerEvents="none" style={[styles.sideTickRight, { backgroundColor: skin.bezel }]} />

          {appearance.charm.id !== "none" ? (
            <View pointerEvents="none" style={[styles.chassisCharmLug, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
              <MaterialCommunityIcons name={appearance.charm.icon} size={12} color={MOBILE_PHONE_SIGNALS.limeInk} />
            </View>
          ) : null}

          <View style={[styles.shell, { backgroundColor: skin.shell, borderColor: skin.bezel, borderBottomColor: skin.hardShadow, borderRightColor: skin.hardShadow }]}>
            <View style={[styles.specularRim, { borderColor: skin.sheen }]}>
              <View style={[styles.screen, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}>
                <MobilePhoneWallpaperBackdrop wallpaper={appearance.wallpaper} skin={skin} subtle />

                {/* Compact OS Status Strip */}
                <View style={[styles.osBar, { borderBottomColor: skin.line, backgroundColor: skin.surfaceSoft }]}>
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: skin.ink }}>{clockLabel}</Text>
                  <View style={styles.osRightGroup}>
                    <RealSignalBars status={linkStatus} activeColor={skin.online} mutedColor={skin.muted} />
                    <Pressable testID="mobile-assistant-phone-close" accessibilityRole="button" accessibilityLabel="收起助理的手机" onPress={handleDismiss} style={({ pressed }) => [styles.iconBtn, { backgroundColor: skin.screen, borderColor: skin.frameBorder }, det(pressed, 0.94)]}>
                      <MaterialCommunityIcons name="close" size={14} color={skin.ink} />
                    </Pressable>
                  </View>
                </View>

                {/* Sleek Compact Identity Strip (Zero Half-Screen Poster Bloat) */}
                {!inSubView ? (
                  <View testID="phone-identity-header" style={[styles.identityStrip, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.frameBorder }]}>
                    <View style={styles.identityRow}>
                      <View style={[styles.miniPortrait, { borderColor: skin.frameBorder, backgroundColor: "#FFFFFF" }]}>
                        {currentAssistant.id === "main" ? (
                          <MobileLivingCompanion mood={assistantBusy ? "thinking" : "idle"} busy={assistantBusy} size={32} staticOnly={reducedMotion} />
                        ) : (
                          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.online }}>{currentAssistant.name.slice(0, 1)}</Text>
                        )}
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>
                          {currentAssistant.name}的手机 · 消息来源
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          <View style={[styles.statusDot, { backgroundColor: onlineNow ? MOBILE_PHONE_SIGNALS.cyan : skin.approval }]} />
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: skin.muted, flex: 1 }}>
                            {headerStatusText}
                          </Text>
                        </View>
                      </View>
                      <Pressable
                        testID="phone-open-dressup-btn"
                        accessibilityRole="button"
                        accessibilityLabel="打开手机装扮"
                        onPress={() => { triggerCommitHaptic(reducedMotion); setActiveThreadId(null); setActiveUpdate(null); setActiveTab("dressup"); }}
                        style={({ pressed }) => [styles.paletteBtn, { backgroundColor: skin.screen, borderColor: skin.frameBorder }, det(pressed, 0.94)]}
                      >
                        <MaterialCommunityIcons name="palette-outline" size={16} color={skin.online} />
                        {appearance.isTryingOn ? <View style={[styles.tryDot, { backgroundColor: MOBILE_PHONE_SIGNALS.orange, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]} /> : null}
                      </Pressable>
                    </View>

                    {assistants.length > 1 ? (
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.seatStripInner}>
                        {assistants.map((a) => {
                          const sel = a.id === currentAssistant.id;
                          return (
                            <Pressable key={a.id} onPress={() => { triggerCommitHaptic(reducedMotion); setActiveAssistantId(a.id); setActiveThreadId(null); setActiveUpdate(null); setSendError(null); }} style={[styles.seatChip, { backgroundColor: sel ? MOBILE_PHONE_SIGNALS.lime : skin.screen, borderColor: sel ? MOBILE_PHONE_SIGNALS.petrolInk : skin.line }]}>
                              <Text style={{ fontFamily: sel ? fonts.bodyBold : fonts.bodySemi, fontSize: 11, color: sel ? MOBILE_PHONE_SIGNALS.limeInk : skin.ink }}>{a.name}</Text>
                            </Pressable>
                          );
                        })}
                      </ScrollView>
                    ) : null}
                  </View>
                ) : null}

                {/* Promote-to-Main-Chat Confirmation Bar */}
                {promoteSnippet ? (
                  <View testID="phone-promote-confirm-bar" style={[styles.promoteBox, { backgroundColor: skin.surfaceSoft, borderBottomColor: MOBILE_PHONE_SIGNALS.orange }]}>
                    <Text numberOfLines={2} style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.ink }}>确认仅带入此摘录到主对话：{promoteSnippet}</Text>
                    <View style={{ flexDirection: "row", gap: 7 }}>
                      <Pressable testID="phone-promote-confirm-btn" onPress={() => { const s = promoteSnippet; setPromoteSnippet(null); void onPromoteToMainChat?.(`【来自助理手机摘录】\n${s}`); handleDismiss(); }} style={[styles.promoteConfirmKey, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                        <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: MOBILE_PHONE_SIGNALS.limeInk }}>确认带到主对话</Text>
                      </Pressable>
                      <Pressable onPress={() => setPromoteSnippet(null)} style={[styles.promoteCancelKey, { borderColor: skin.frameBorder, backgroundColor: skin.screen }]}>
                        <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: skin.muted }}>取消</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : null}

                {/* Main Body */}
                {activeTab === "dressup" ? (
                  <View style={{ flex: 1 }}>
                    <View testID="phone-dressup-header" style={[styles.subTopBar, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.frameBorder }]}>
                      <Pressable testID="phone-dressup-back-btn" accessibilityRole="button" accessibilityLabel="返回消息" onPress={() => { triggerCommitHaptic(reducedMotion); setActiveTab("messages"); }} style={({ pressed }) => [styles.backPill, { backgroundColor: skin.screen, borderColor: skin.frameBorder }, det(pressed)]}>
                        <MaterialCommunityIcons name="arrow-left" size={14} color={skin.ink} />
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>返回消息</Text>
                      </Pressable>
                      <Text numberOfLines={1} style={{ flex: 1, textAlign: "right", fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>{currentAssistant.name}的手机 · 装扮</Text>
                    </View>
                    <MobilePhoneSkinShowcase assistantId={currentAssistant.id} assistantName={currentAssistant.name} isDark={isDark} reducedMotion={reducedMotion} onStatusToast={(msg) => flashHint(msg, 2000)} />
                  </View>
                ) : activeTab === "messages" ? (
                  activeThread ? (
                    <MobilePhoneThreadPane
                      thread={activeThread}
                      messages={threadMessages}
                      assistantName={currentAssistant.name}
                      skin={skin}
                      server={server}
                      deviceId={deviceId}
                      reducedMotion={reducedMotion}
                      draft={draftByThread[activeKey] ?? ""}
                      sendingPartner={sendingPartner}
                      sendError={sendError}
                      onChangeDraft={(v) => setDraftByThread((prev) => ({ ...prev, [activeKey]: v }))}
                      onSend={() => void handleSendDraft()}
                      onBack={() => { setActiveThreadId(null); setSendError(null); useTeaHouse.getState().setActiveRoom(null); }}
                      onPromoteSnippet={onPromoteToMainChat ? (s) => setPromoteSnippet(s) : undefined}
                      getCachedAttachmentUri={getCachedAttachmentUri}
                      loadAttachmentUri={loadAttachmentUri}
                    />
                  ) : activeUpdate ? (
                    <MobilePhoneUpdateDetailPane
                      update={activeUpdate}
                      skin={skin}
                      reducedMotion={reducedMotion}
                      onBack={() => setActiveUpdate(null)}
                      onPromoteSnippet={onPromoteToMainChat ? (s) => setPromoteSnippet(s) : undefined}
                    />
                  ) : (
                    /* Immediate Unified Inbox (Chats, Group Chats, Partner Messages & Dynamics) */
                    <View style={{ flex: 1 }}>
                      <View testID="phone-inbox-filter-bar" style={[styles.filterBar, { borderBottomColor: skin.frameBorder, backgroundColor: skin.surfaceSoft }]}>
                        {inboxFilters.map((f) => {
                          const sel = inboxFilter === f.id;
                          return (
                            <Pressable key={f.id} testID={`phone-filter-${f.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); setInboxFilter(f.id); if (f.id !== "social") setSocialChannel(null); }} style={({ pressed }) => [styles.filterBlade, { backgroundColor: sel ? MOBILE_PHONE_SIGNALS.lime : skin.screen, borderColor: sel ? MOBILE_PHONE_SIGNALS.petrolInk : skin.line, borderBottomWidth: sel ? 2.5 : 1.5, borderRightWidth: sel ? 2.5 : 1.5 }, det(pressed)]}>
                              <Text style={{ fontFamily: sel ? fonts.bodyBold : fonts.bodySemi, fontSize: 11.5, color: sel ? MOBILE_PHONE_SIGNALS.limeInk : skin.ink }}>{f.label}</Text>
                              {(f.count ?? 0) > 0 ? (
                                <View style={[styles.unreadSticker, { backgroundColor: MOBILE_PHONE_SIGNALS.orange, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                                  <Text style={styles.unreadStickerText}>{(f.count ?? 0) > 99 ? "99+" : f.count}</Text>
                                </View>
                              ) : null}
                            </Pressable>
                          );
                        })}
                      </View>

                      {inboxFilter === "social" ? (
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={[styles.subChannelBar, { borderBottomColor: skin.line, backgroundColor: skin.screen }]} contentContainerStyle={styles.subChannelInner}>
                          <Pressable testID="phone-channel-pill-all" onPress={() => { triggerCommitHaptic(reducedMotion); setSocialChannel(null); }} style={[styles.channelChip, { backgroundColor: socialChannel === null ? MOBILE_PHONE_SIGNALS.cyan : skin.surfaceSoft, borderColor: socialChannel === null ? MOBILE_PHONE_SIGNALS.petrolInk : skin.line }]}>
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: socialChannel === null ? MOBILE_PHONE_SIGNALS.cyanInk : skin.ink }}>全部渠道</Text>
                          </Pressable>
                          {socialChips.map((ch) => {
                            const sel = socialChannel === ch.id;
                            return (
                              <Pressable key={ch.id} testID={`phone-channel-pill-${ch.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); setSocialChannel(sel ? null : ch.id); }} style={[styles.channelChip, { backgroundColor: sel ? MOBILE_PHONE_SIGNALS.cyan : skin.surfaceSoft, borderColor: sel ? MOBILE_PHONE_SIGNALS.petrolInk : skin.line }]}>
                                <MaterialCommunityIcons name={ch.icon} size={12.5} color={sel ? MOBILE_PHONE_SIGNALS.cyanInk : ch.badgeColor} />
                                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: sel ? MOBILE_PHONE_SIGNALS.cyanInk : skin.ink }}>{ch.label}</Text>
                                {ch.unread > 0 ? <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: sel ? MOBILE_PHONE_SIGNALS.cyanInk : skin.unread }}>{ch.unread}</Text> : null}
                              </Pressable>
                            );
                          })}
                        </ScrollView>
                      ) : null}

                      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10 }}>
                        {inboxEntries.length === 0 ? (
                          <View style={[styles.emptyBox, { backgroundColor: skin.surfaceSoft, borderColor: skin.frameBorder, borderBottomColor: skin.hardShadow, borderRightColor: skin.hardShadow }]}>
                            <MaterialCommunityIcons name="inbox-outline" size={24} color={skin.online} />
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>暂无聊天或动态记录</Text>
                            <Text style={{ fontSize: 11.5, color: skin.muted, textAlign: "center", lineHeight: 17 }}>
                              伙伴聊天、群聊、外部应用消息与订阅动态都会第一时间汇聚在这里。
                            </Text>
                            <Pressable testID="phone-empty-open-sources-btn" onPress={() => { triggerCommitHaptic(reducedMotion); setActiveTab(inboxFilter === "partner" && teaEnabled ? "partners" : "sources"); }} style={[styles.emptyCta, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                              <MaterialCommunityIcons name={inboxFilter === "partner" && teaEnabled ? "account-heart-outline" : "rss"} size={14} color={MOBILE_PHONE_SIGNALS.limeInk} />
                              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: MOBILE_PHONE_SIGNALS.limeInk }}>
                                {inboxFilter === "partner" && teaEnabled ? "前往伙伴通讯录" : "管理消息来源"}
                              </Text>
                            </Pressable>
                          </View>
                        ) : (
                          <View style={[styles.inboxDeck, { backgroundColor: skin.screen, borderColor: skin.frameBorder, borderBottomColor: skin.hardShadow, borderRightColor: skin.hardShadow }]}>
                            {inboxEntries.map((entry, idx) => {
                              const isLast = idx === inboxEntries.length - 1;
                              if (entry.kind === "update") {
                                const u = entry.update;
                                return (
                                  <Pressable key={entry.id} testID={`phone-update-row-${u.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); setActiveUpdate(u); }} style={({ pressed }) => [styles.logRow, { backgroundColor: pressed ? skin.surfaceSoft : "transparent", borderBottomWidth: isLast ? 0 : 1, borderBottomColor: skin.line }, det(pressed, 0.985)]}>
                                    <View style={[styles.rowAvatar, { backgroundColor: skin.onlineSoft, borderColor: skin.frameBorder }]}>
                                      <MaterialCommunityIcons name={u.sourceKind === "reminder" ? "calendar-clock-outline" : "newspaper-variant-outline"} size={18} color={skin.online} />
                                    </View>
                                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                                        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink, flex: 1 }}>{u.title}</Text>
                                        <View style={[styles.rowChanTag, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 9, color: skin.online }}>{u.sourceLabel}</Text>
                                        </View>
                                        <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>{u.timeLabel}</Text>
                                      </View>
                                      <Text numberOfLines={1} style={{ fontSize: 12, color: skin.muted }}>{u.snippet}</Text>
                                    </View>
                                  </Pressable>
                                );
                              }
                              const th = entry.thread;
                              const chMeta = MOBILE_PHONE_CHANNELS.find((c) => c.id === th.channel);
                              const peerAvatarOpt = th.source === "partner" ? resolveTeaProfileAvatarOption(th.avatarId) : null;
                              const isGroup = (th.source === "partner" && th.roomKind === "group") || (th.source === "external" && th.chatType === "group");
                              return (
                                <Pressable key={th.id} testID={`phone-thread-row-${th.id}`} onPress={() => handleOpenThread(th.id)} style={({ pressed }) => [styles.logRow, { backgroundColor: pressed ? skin.surfaceSoft : "transparent", borderBottomWidth: isLast ? 0 : 1, borderBottomColor: skin.line }, det(pressed, 0.985)]}>
                                  <View style={[styles.rowAvatar, { backgroundColor: peerAvatarOpt ? "#FFFFFF" : skin.surfaceSoft, borderColor: skin.frameBorder }]}>
                                    {peerAvatarOpt ? (
                                      <Image source={resolveMobileCompanionStaticPoster(peerAvatarOpt.id, "idle")} resizeMode="cover" fadeDuration={0} style={{ width: 34, height: 34, borderRadius: 7 }} />
                                    ) : isGroup ? (
                                      <MaterialCommunityIcons name="account-group-outline" size={18} color={skin.online} />
                                    ) : (
                                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink }}>{th.title.slice(0, 1)}</Text>
                                    )}
                                    <View style={[styles.rowChannelDot, { backgroundColor: chMeta?.badgeColor ?? skin.online, borderColor: skin.screen }]}>
                                      <MaterialCommunityIcons name={chMeta?.icon ?? "message-outline"} size={9} color="#FFFFFF" />
                                    </View>
                                  </View>
                                  <View style={{ flex: 1, minWidth: 0, gap: 2.5 }}>
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink, flex: 1 }}>{th.title}</Text>
                                      <View style={[styles.rowChanTag, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 9, color: skin.muted }}>{th.channelLabel}</Text>
                                      </View>
                                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>{th.timeLabel}</Text>
                                    </View>
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                      <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: skin.muted }}>{th.snippet}</Text>
                                      {th.unreadCount > 0 ? (
                                        <View style={[styles.unreadSticker, { backgroundColor: MOBILE_PHONE_SIGNALS.orange, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                                          <Text style={styles.unreadStickerText}>{th.unreadCount > 99 ? "99+" : th.unreadCount}</Text>
                                        </View>
                                      ) : null}
                                    </View>
                                  </View>
                                </Pressable>
                              );
                            })}
                          </View>
                        )}
                      </ScrollView>
                    </View>
                  )
                ) : activeTab === "partners" ? (
                  <MobilePhonePartnerTab skin={skin} isDark={isDark} assistantId={currentAssistant.id} assistantName={currentAssistant.name} reducedMotion={reducedMotion} onOpenPartnerRoom={handleOpenPartnerRoomFromTab} onActivityPing={(msg) => flashHint(msg, 2200)} />
                ) : (
                  <MobilePhoneJournalTab
                    skin={skin}
                    assistantId={currentAssistant.id}
                    assistantName={currentAssistant.name}
                    botSoulSummary={currentAssistant.soulSummary}
                    botMemorySummary={currentAssistant.memorySummary}
                    reducedMotion={reducedMotion}
                    externalThreads={externalThreads}
                    onPromoteSnippet={onPromoteToMainChat ? (s) => setPromoteSnippet(s) : undefined}
                    onFilterByChannel={handleFilterFromSources}
                    onOpenManageSources={handleOpenManageSources}
                  />
                )}

                {/* Simplified 2/3-Tab Bottom Navigation Bar (`消息` | optional `伙伴` | `来源`) */}
                {!inSubView ? (
                  <View style={[styles.bottomDock, { borderTopColor: skin.frameBorder, backgroundColor: skin.surfaceSoft }]}>
                    <View style={styles.dockTabsRow}>
                      {visibleBottomTabs.map((tabId) => {
                        const meta =
                          tabId === "messages"
                            ? { label: "消息", icon: "message-text-outline" as const, activeIcon: "message-text" as const, badge: unreadByChannel.all }
                            : tabId === "partners"
                              ? { label: "伙伴", icon: "account-heart-outline" as const, activeIcon: "account-heart" as const, badge: unreadByChannel.partner }
                              : { label: "来源", icon: "rss" as const, activeIcon: "rss" as const, badge: 0 };
                        const active = activeTab === tabId;
                        return (
                          <Pressable
                            key={tabId}
                            testID={`phone-tab-${tabId}`}
                            accessibilityRole="tab"
                            accessibilityState={{ selected: active }}
                            onPress={() => { triggerCommitHaptic(reducedMotion); setActiveTab(tabId); if (tabId !== "messages") { setActiveThreadId(null); setActiveUpdate(null); } }}
                            style={({ pressed }) => [
                              styles.dockBlade,
                              active ? { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk, borderWidth: 2, borderBottomWidth: 3, borderRightWidth: 2.5 } : { borderColor: "transparent", borderWidth: 1.5 },
                              det(pressed),
                            ]}
                          >
                            <View style={{ position: "relative" }}>
                              <MaterialCommunityIcons name={active ? meta.activeIcon : meta.icon} size={17} color={active ? MOBILE_PHONE_SIGNALS.limeInk : skin.muted} />
                              {meta.badge > 0 ? (
                                <View style={[styles.tabSticker, { backgroundColor: MOBILE_PHONE_SIGNALS.orange, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                                  <Text style={styles.tabStickerText}>{meta.badge > 99 ? "99+" : meta.badge}</Text>
                                </View>
                              ) : null}
                            </View>
                            <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 10.5, color: active ? MOBILE_PHONE_SIGNALS.limeInk : skin.muted }}>{meta.label}</Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <View style={[styles.homeIndicator, { backgroundColor: skin.ink }]} />
                  </View>
                ) : null}
              </View>
            </View>
          </View>
        </View>
        <Pressable style={{ flex: 1 }} onPress={handleDismiss} accessibilityLabel="关闭助理的手机遮罩" />
      </View>
    </Modal>
  );
});

const styles = StyleSheet.create({
  backdrop: { flex: 1, flexDirection: "row", backgroundColor: "rgba(9,18,22,0.52)" },
  chassisWrap: { marginLeft: 10, position: "relative" },
  sideTickLeftTop: { position: "absolute", left: -3, top: 84, width: 3.5, height: 28, borderRadius: 2 },
  sideTickLeftBot: { position: "absolute", left: -3, top: 120, width: 3.5, height: 28, borderRadius: 2 },
  sideTickRight: { position: "absolute", right: -3, top: 102, width: 3.5, height: 40, borderRadius: 2 },
  chassisCharmLug: { position: "absolute", right: -8, top: 44, zIndex: 10, width: 22, height: 22, borderRadius: 6, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  shell: { flex: 1, padding: 4, borderRadius: 28, borderWidth: 2.5, borderBottomWidth: 5, borderRightWidth: 4, overflow: "hidden" },
  specularRim: { flex: 1, borderRadius: 23, borderWidth: 1, overflow: "hidden" },
  screen: { flex: 1, borderRadius: 21, borderWidth: 1.5, overflow: "hidden" },
  osBar: { height: 34, paddingHorizontal: 10, borderBottomWidth: 1, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  osRightGroup: { flexDirection: "row", alignItems: "center", gap: 7 },
  signalBars: { flexDirection: "row", alignItems: "flex-end", gap: 2, height: 14 },
  iconBtn: { width: 24, height: 24, borderRadius: 7, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  identityStrip: { borderBottomWidth: 2, paddingHorizontal: 10, paddingVertical: 8, gap: 6 },
  identityRow: { flexDirection: "row", alignItems: "center", gap: 9 },
  miniPortrait: { width: 36, height: 36, borderRadius: 10, borderWidth: 1.5, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  statusDot: { width: 6.5, height: 6.5, borderRadius: 3.25 },
  paletteBtn: { width: 32, height: 32, borderRadius: 9, borderWidth: 1.5, alignItems: "center", justifyContent: "center", position: "relative" },
  tryDot: { position: "absolute", top: -3, right: -3, width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.5 },
  seatStripInner: { gap: 6 },
  seatChip: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 7, borderWidth: 1.5 },
  subTopBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 2 },
  backPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8, borderWidth: 1.5 },
  promoteBox: { padding: 9, borderBottomWidth: 2, gap: 6 },
  promoteConfirmKey: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 7, borderWidth: 1.5, borderBottomWidth: 2.5, borderRightWidth: 2.5 },
  promoteCancelKey: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 7, borderWidth: 1.5 },
  filterBar: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 7, borderBottomWidth: 1.5 },
  filterBlade: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8, borderWidth: 1.5 },
  subChannelBar: { flexGrow: 0, borderBottomWidth: 1 },
  subChannelInner: { paddingHorizontal: 8, paddingVertical: 6, gap: 5, alignItems: "center" },
  channelChip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7, borderWidth: 1 },
  unreadSticker: { minWidth: 17, height: 16, borderRadius: 5, borderWidth: 1.5, paddingHorizontal: 3.5, alignItems: "center", justifyContent: "center" },
  unreadStickerText: { fontSize: 9, fontFamily: fonts.monoBold, color: MOBILE_PHONE_SIGNALS.orangeInk },
  emptyBox: { paddingVertical: 22, paddingHorizontal: 15, borderRadius: 13, borderWidth: 2, borderBottomWidth: 3.5, borderRightWidth: 3.5, alignItems: "center", gap: 7 },
  emptyCta: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 11, paddingVertical: 6.5, borderRadius: 9, borderWidth: 1.5, borderBottomWidth: 2.5, borderRightWidth: 2.5 },
  inboxDeck: { borderRadius: 13, borderWidth: 1.5, borderBottomWidth: 3, borderRightWidth: 3, overflow: "hidden" },
  logRow: { flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 10, paddingVertical: 9 },
  rowAvatar: { width: 38, height: 38, borderRadius: 10, borderWidth: 1.5, alignItems: "center", justifyContent: "center", position: "relative" },
  rowChannelDot: { position: "absolute", right: -4, bottom: -4, width: 16, height: 16, borderRadius: 6, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  rowChanTag: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, borderWidth: 1 },
  bottomDock: { borderTopWidth: 2, paddingTop: 6, paddingBottom: 6, paddingHorizontal: 7, gap: 5, alignItems: "center" },
  dockTabsRow: { flexDirection: "row", width: "100%", gap: 6 },
  dockBlade: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 5, borderRadius: 10, gap: 2 },
  tabSticker: { position: "absolute", top: -5, right: -11, minWidth: 16, height: 15, borderRadius: 5, borderWidth: 1.5, paddingHorizontal: 3, alignItems: "center", justifyContent: "center" },
  tabStickerText: { fontSize: 8.5, fontFamily: fonts.monoBold, color: MOBILE_PHONE_SIGNALS.orangeInk },
  homeIndicator: { width: 78, height: 4, borderRadius: 2, opacity: 0.35 },
});
