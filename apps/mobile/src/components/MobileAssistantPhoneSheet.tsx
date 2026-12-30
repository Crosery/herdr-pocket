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
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Image, Modal, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment, SocialPhoneThread } from "@herdr-pocket/protocol";
import { useAssistant } from "../lib/assistant";
import { getCachedMobileAssistantAttachmentUri, loadMobileAssistantAttachmentUri } from "../lib/assistantAttachments";
import { loadConfig, loadMemories, useAssistantConfig } from "../lib/assistantConfig";
import { loadToken } from "../lib/auth";
import { resolveMobilePhoneSystemBackAction } from "../lib/mobilePhoneSourceConnectHelpers";
import {
  markMobileSocialPhoneThreadRead,
  resolveMobilePhoneInboxEmptyState,
  resolveMobilePhoneSheetLayout,
  resolveMobilePhoneUiAccents,
  setMobileSocialPhoneThreadTakeover,
  upsertSocialPhoneThread,
} from "../lib/mobilePhoneDefaultTheme";
import {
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
  deriveMobilePhoneSubscriptionSources,
  fetchMobileSocialPhoneState,
  mapSocialPhoneThreadsToMobileExternal,
  normalizeMobilePhoneTab,
  resolveExternalThreadRemoteTarget,
  resolveExternalThreadReplyAnchor,
  resolveMobilePhoneVisibleBottomTabs,
  resolveMobileThreadComposerState,
  sendMobileSocialPhoneReply,
  summarizeMobilePhoneHeaderStatus,
  type MobilePhoneCanonicalTab,
  type MobilePhoneDynamicUpdate,
  type MobilePhoneInboxFilter,
  type MobilePhoneSocialFilter as MobilePhoneSocialChannel,
  type MobileSocialPhoneCapabilityStatus,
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
import { MobilePhoneInboxPane, MobilePhoneThreadPane, MobilePhoneUpdateDetailPane } from "./MobilePhoneThreadPane";
import type { PocketKeyboardAvoidingViewProps } from "./PocketKeyboardAvoidingView";

let cachedPocketKav: ComponentType<PocketKeyboardAvoidingViewProps> | null = null;
const pocketKavListeners = new Set<() => void>();
try {
  if (typeof require === "function") {
    const mod = require("./PocketKeyboardAvoidingView") as { PocketKeyboardAvoidingView?: ComponentType<PocketKeyboardAvoidingViewProps> };
    if (mod?.PocketKeyboardAvoidingView) cachedPocketKav = mod.PocketKeyboardAvoidingView;
  }
} catch { /* Minimal RN test stubs without native Keyboard/Reanimated fall back safely. */ }
if (!cachedPocketKav) {
  void import("./PocketKeyboardAvoidingView")
    .then((mod) => {
      if (mod?.PocketKeyboardAvoidingView) {
        cachedPocketKav = mod.PocketKeyboardAvoidingView;
        for (const fn of pocketKavListeners) fn();
      }
    })
    .catch(() => undefined);
}

function PhoneModalKeyboardFrame(props: PocketKeyboardAvoidingViewProps) {
  const [KavComp, setKavComp] = useState<ComponentType<PocketKeyboardAvoidingViewProps> | null>(() => cachedPocketKav);
  useEffect(() => {
    if (cachedPocketKav && KavComp !== cachedPocketKav) setKavComp(() => cachedPocketKav);
    const onReady = () => setKavComp(() => cachedPocketKav);
    pocketKavListeners.add(onReady);
    return () => { pocketKavListeners.delete(onReady); };
  }, [KavComp]);
  if (KavComp) return <KavComp {...props} />;
  return <View style={props.style} testID={props.testID}>{props.children}</View>;
}

export type { MobilePhoneTabId };
export { MobileSinglePhoneEntryButton, type MobileSinglePhoneEntryButtonProps } from "./MobileOnboardingPhoneCard";

export interface MobileAssistantPhoneSheetProps {
  visible: boolean;
  palette: Palette;
  assistantName: string;
  onDismiss: () => void;
  initialTab?: MobilePhoneTabId;
  initialAssistantId?: string;
  /** Optional injected fetch implementation for deterministic social-phone API tests. */
  fetchImpl?: typeof fetch;
  /** @deprecated Unused — companion phone operates 100% internally without promoting to main chat. */
  onPromoteToMainChat?: (snippet: string) => Promise<boolean> | void;
  /** @deprecated Unused — companion phone operates 100% internally without external jumps. */
  onManageConnections?: () => void;
  /** @deprecated Unused — companion phone operates 100% internally without external jumps. */
  onManageSubscriptions?: () => void;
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
  initialTab,
  initialAssistantId,
  fetchImpl,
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
  const configError = useAssistantConfig((s) => s.configError);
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
  const [remoteSocialThreads, setRemoteSocialThreads] = useState<SocialPhoneThread[]>([]);
  const [socialPhoneStatus, setSocialPhoneStatus] = useState<MobileSocialPhoneCapabilityStatus>("idle");
  const [socialPhoneSyncError, setSocialPhoneSyncError] = useState<string | null>(null);
  const [sendingPartner, setSendingPartner] = useState(false);
  const [takingOverBusy, setTakingOverBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [receiptNotice, setReceiptNotice] = useState<string | null>(null);

  const wasVisibleRef = useRef(false);
  const aliveRef = useRef(true);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const childBackHandlerRef = useRef<(() => boolean) | null>(null);
  const sendingKeysRef = useRef<Set<string>>(new Set());
  const draftRef = useRef<Record<string, string>>({});
  const handleRegisterBackHandler = useCallback((fn: (() => boolean) | null) => {
    childBackHandlerRef.current = fn;
  }, []);
  const det = (pressed: boolean, scale = 0.96) => ({
    transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }],
  });

  const syncSocialPhoneState = useCallback(async () => {
    if (!server || /^mock:\/\//i.test(server.trim()) || linkStatus !== "online") {
      if (aliveRef.current) {
        setSocialPhoneStatus("offline");
        setSocialPhoneSyncError(null);
        setRemoteSocialThreads([]);
      }
      return;
    }
    setSocialPhoneStatus((prev) => (prev === "ready" ? "ready" : "loading"));
    const token = await loadToken().catch(() => null);
    const res = await fetchMobileSocialPhoneState({ server, token, fetchImpl });
    if (!aliveRef.current) return;
    setSocialPhoneStatus(res.status);
    setSocialPhoneSyncError(res.status === "ready" ? null : (res.error ?? null));
    if (res.status === "ready") setRemoteSocialThreads([...res.threads]);
  }, [server, linkStatus, fetchImpl]);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; if (hintTimerRef.current) clearTimeout(hintTimerRef.current); };
  }, []);

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      if (initialTab) setActiveTab(normalizeMobilePhoneTab(initialTab));
      if (initialAssistantId) { setActiveAssistantId(initialAssistantId); setActiveThreadId(null); setActiveUpdate(null); }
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
    (id as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(id);
  }, [visible]);

  const syncRef = useRef(syncSocialPhoneState);
  syncRef.current = syncSocialPhoneState;

  useEffect(() => {
    if (!visible) return;
    void syncRef.current();
  }, [visible, server, linkStatus, fetchImpl]);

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
  const isDefaultTheme = appearance.isFactoryDefault;
  const uiAccents = useMemo(() => resolveMobilePhoneUiAccents(skin, isDefaultTheme, isDark), [skin, isDefaultTheme, isDark]);
  const sheetLayout = useMemo(() => resolveMobilePhoneSheetLayout({ viewportWidth: width, topInset: insets.top, bottomInset: insets.bottom }), [width, insets.top, insets.bottom]);
  const subscriptionSources = useMemo(() => (currentAssistant.id === "main" ? deriveMobilePhoneSubscriptionSources(config?.connectors) : []), [currentAssistant.id, config?.connectors]);

  const partnerThreads = useMemo(
    () => (currentAssistant.id === "main" && teaEnabled ? deriveMobilePartnerThreads(teaRooms, teaMessagesByRoom, teaUnreadByRoom, teaIdentity?.identityId) : []),
    [currentAssistant.id, teaEnabled, teaRooms, teaMessagesByRoom, teaUnreadByRoom, teaIdentity?.identityId],
  );
  const externalThreads = useMemo(() => {
    const remoteMapped = mapSocialPhoneThreadsToMobileExternal(remoteSocialThreads, currentAssistant.id);
    if (remoteMapped.length > 0) return remoteMapped;
    return currentAssistant.id === "main" ? deriveMobileExternalThreads(items, currentAssistant.name, currentAssistant.id) : [];
  }, [remoteSocialThreads, currentAssistant.id, currentAssistant.name, items]);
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

  const onlineNow = linkStatus === "online";

  if (!visible) return null;

  const activeKey = activeThread ? `${currentAssistant.id}:${activeThread.id}` : "";
  const activeRemoteExternalTarget =
    activeThread && activeThread.source === "external"
      ? resolveExternalThreadRemoteTarget(activeThread, remoteSocialThreads, currentAssistant.id)
      : null;
  const activeComposerState = activeThread
    ? resolveMobileThreadComposerState({
        thread: activeThread,
        assistantName: currentAssistant.name,
        server,
        linkStatus,
        socialPhoneStatus,
        hasRemoteThreadTarget: Boolean(activeRemoteExternalTarget),
      })
    : undefined;
  const threadMessages: MobilePhoneMessage[] = activeThread ? activeThread.messages : [];
  const activeAccountDisplayName =
    activeThread?.source === "external" && activeThread.connectorId
      ? socialAccounts.find((a) => a.id === activeThread.connectorId)?.displayName
      : undefined;

  const handleOpenThread = (threadId: string) => {
    triggerCommitHaptic(reducedMotion);
    setSendError(null);
    setReceiptNotice(null);
    setActiveUpdate(null);
    setActiveThreadId(threadId);
    const target = allThreads.find((t) => t.id === threadId);
    if (target?.source === "partner") {
      useTeaHouse.getState().setActiveRoom(target.roomId);
      flashHint(`伙伴加密 · ${target.title}`, 1800);
      return;
    }
    if (target?.source === "external") {
      flashHint(`${target.channelLabel} · ${target.title}`, 1800);
      const remoteTarget = resolveExternalThreadRemoteTarget(target, remoteSocialThreads, currentAssistant.id);
      if (remoteTarget) {
        void (async () => {
          const token = await loadToken().catch(() => null);
          const readRes = await markMobileSocialPhoneThreadRead({ server, token, threadId: remoteTarget.id, fetchImpl });
          if (aliveRef.current && readRes.ok && readRes.thread) {
            setRemoteSocialThreads((prev) => upsertSocialPhoneThread(prev, readRes.thread));
          }
          await syncSocialPhoneState();
        })();
      }
    }
  };

  const handleSetTakeover = async (nextTakenOver: boolean) => {
    if (!activeRemoteExternalTarget || takingOverBusy) return;
    setTakingOverBusy(true);
    setSendError(null);
    try {
      const token = await loadToken().catch(() => null);
      const res = await setMobileSocialPhoneThreadTakeover({
        server,
        token,
        threadId: activeRemoteExternalTarget.id,
        takenOver: nextTakenOver,
        fetchImpl,
      });
      if (!aliveRef.current) return;
      if (!res.ok) {
        setSendError(res.error || "更新接管状态失败");
        return;
      }
      if (res.thread) setRemoteSocialThreads((prev) => upsertSocialPhoneThread(prev, res.thread));
      setReceiptNotice(nextTakenOver ? "已人工接管此会话，助理暂不自动回复" : "已交回助理，自动回复已恢复");
    } finally {
      if (aliveRef.current) setTakingOverBusy(false);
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
    childBackHandlerRef.current = null;
    useTeaHouse.getState().setActiveRoom(null);
    onDismiss();
  };

  const handleSystemBack = () => {
    const action = resolveMobilePhoneSystemBackAction({
      hasChildBackHandler: activeTab === "sources" && Boolean(childBackHandlerRef.current),
      activeTab,
      hasActiveThread: Boolean(activeThread),
      hasActiveUpdate: Boolean(activeUpdate),
    });
    if (action === "pop_child_handler" && childBackHandlerRef.current?.()) { triggerCommitHaptic(reducedMotion); return; }
    if (action === "exit_dressup") { triggerCommitHaptic(reducedMotion); setActiveTab("messages"); return; }
    if (action === "exit_thread") {
      triggerCommitHaptic(reducedMotion);
      setActiveThreadId(null); setSendError(null); setReceiptNotice(null);
      useTeaHouse.getState().setActiveRoom(null); void syncSocialPhoneState();
      return;
    }
    if (action === "exit_update") { triggerCommitHaptic(reducedMotion); setActiveUpdate(null); return; }
    handleDismiss();
  };

  const handleChangeDraft = (value: string) => {
    if (!activeKey) return;
    draftRef.current[activeKey] = value;
    setDraftByThread((prev) => ({ ...prev, [activeKey]: value }));
  };

  const clearDraftIfUnchanged = (targetKey: string, submitted: string) => {
    setDraftByThread((prev) => {
      if ((prev[targetKey] ?? "") !== submitted) return prev;
      draftRef.current[targetKey] = "";
      return { ...prev, [targetKey]: "" };
    });
  };

  const handleSendDraft = async () => {
    const targetKey = activeKey;
    if (!activeThread || !targetKey || sendingKeysRef.current.has(targetKey)) return;
    const submittedDraft = draftRef.current[targetKey] ?? draftByThread[targetKey] ?? "";
    const plan = planMobilePhoneSend(activeThread, submittedDraft);
    if (plan.kind === "noop") return;
    triggerCommitHaptic(reducedMotion);
    setSendError(null);
    setReceiptNotice(null);
    if (plan.kind === "partner_e2ee") {
      sendingKeysRef.current.add(targetKey);
      setSendingPartner(true);
      try {
        await useTeaHouse.getState().sendMessage(plan.roomId, plan.text);
        clearDraftIfUnchanged(targetKey, submittedDraft);
        flashHint("已加密送达伙伴", 2000);
      } catch (err) {
        setSendError(err instanceof Error ? err.message : "伙伴消息发送失败");
      } finally {
        sendingKeysRef.current.delete(targetKey);
        if (aliveRef.current) setSendingPartner(false);
      }
      return;
    }
    if (!activeRemoteExternalTarget) {
      setSendError(activeComposerState?.mode === "readonly" ? activeComposerState.reason : "当前外部渠道会话仅供只读查看，未发送消息");
      return;
    }
    const isSubTopic = activeRemoteExternalTarget.chatType === "thread" || Boolean(activeRemoteExternalTarget.externalThreadId);
    const replyToMessageId = resolveExternalThreadReplyAnchor(activeRemoteExternalTarget);
    if (isSubTopic && !replyToMessageId) {
      setSendError("当前子话题缺少可验证的消息锚点，已阻止误发到父群");
      return;
    }
    sendingKeysRef.current.add(targetKey);
    setSendingPartner(true);
    try {
      const token = await loadToken().catch(() => null);
      const outcome = await sendMobileSocialPhoneReply({
        server,
        token,
        threadId: activeRemoteExternalTarget.id,
        text: plan.text,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        fetchImpl,
      });
      if (!aliveRef.current) return;
      if (!outcome.ok) {
        if (outcome.code === "unsupported") setSocialPhoneStatus("unsupported");
        setSendError(outcome.error);
        return;
      }
      clearDraftIfUnchanged(targetKey, submittedDraft);
      if (outcome.thread) setRemoteSocialThreads((prev) => upsertSocialPhoneThread(prev, outcome.thread));
      if (outcome.deliveryState === "unverified") {
        setReceiptNotice(outcome.detail);
      } else {
        flashHint(`已真实送达${activeThread.channelLabel}`, 2400);
      }
    } catch (err) {
      if (aliveRef.current) setSendError(err instanceof Error ? err.message : "外部渠道发送失败");
    } finally {
      sendingKeysRef.current.delete(targetKey);
      if (aliveRef.current) setSendingPartner(false);
    }
  };

  const inSubView = activeTab === "dressup" || Boolean(activeThread) || Boolean(activeUpdate);
  const emptyState = resolveMobilePhoneInboxEmptyState({
    inboxFilter, teaEnabled, socialAccounts, subscriptionCount: subscriptionSources.length,
    partnerRoomCount: teaRooms.length, socialPhoneStatus, syncError: socialPhoneSyncError,
    configError, linkStatus, server,
  });
  const handleEmptyAction = (kind: "open_sources" | "open_partners" | "retry_sync") => {
    triggerCommitHaptic(reducedMotion);
    if (kind === "retry_sync") { void Promise.all([syncSocialPhoneState(), loadConfig(), loadMemories()]); return; }
    setActiveTab(kind === "open_partners" ? "partners" : "sources");
  };
  const inboxFilters: ReadonlyArray<{ id: MobilePhoneInboxFilter; label: string; count?: number }> = [
    { id: "all", label: "全部", count: unreadByChannel.all },
    ...(teaEnabled || partnerThreads.length > 0 ? [{ id: "partner" as const, label: "伙伴", count: unreadByChannel.partner }] : []),
    { id: "social", label: "外部应用", count: socialUnread },
    { id: "updates", label: "动态" },
  ];

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={handleSystemBack}>
      <PhoneModalKeyboardFrame insideModal testID="mobile-assistant-phone-kav" style={[styles.backdrop, { backgroundColor: uiAccents.backdropScrim }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={handleDismiss} accessibilityLabel="关闭助理的手机遮罩" />
        <View testID="mobile-assistant-phone-sheet" style={[styles.chassisWrap, { width: sheetLayout.sheetWidth, marginTop: sheetLayout.topOffset, marginBottom: sheetLayout.bottomOffset }]}>
          {!isDefaultTheme ? <View pointerEvents="none" style={[styles.sideTickLeftTop, { backgroundColor: skin.bezel }]} /> : null}
          {!isDefaultTheme ? <View pointerEvents="none" style={[styles.sideTickLeftBot, { backgroundColor: skin.bezel }]} /> : null}
          {!isDefaultTheme ? <View pointerEvents="none" style={[styles.sideTickRight, { backgroundColor: skin.bezel }]} /> : null}

          {!isDefaultTheme && appearance.charm.id !== "none" ? (
            <View pointerEvents="none" style={[styles.chassisCharmLug, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
              <MaterialCommunityIcons name={appearance.charm.icon} size={12} color={MOBILE_PHONE_SIGNALS.limeInk} />
            </View>
          ) : null}

          <View style={[styles.shell, { backgroundColor: skin.shell, borderColor: skin.bezel, borderWidth: isDefaultTheme ? 1 : 2.5, borderBottomWidth: isDefaultTheme ? 1 : 5, borderRightWidth: isDefaultTheme ? 1 : 4, borderBottomColor: isDefaultTheme ? skin.bezel : skin.hardShadow, borderRightColor: isDefaultTheme ? skin.bezel : skin.hardShadow }]}>
            <View style={[styles.specularRim, { borderColor: skin.sheen }]}>
              <View style={[styles.screen, { backgroundColor: skin.screen, borderColor: skin.frameBorder, borderWidth: uiAccents.borderThin }]}>
                {!isDefaultTheme ? <MobilePhoneWallpaperBackdrop wallpaper={appearance.wallpaper} skin={skin} subtle /> : null}

                {/* Compact OS Status Strip */}
                <View style={[styles.osBar, { borderBottomColor: skin.line, backgroundColor: isDefaultTheme ? skin.screen : skin.surfaceSoft }]}>
                  <Text style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: skin.ink }}>{clockLabel}</Text>
                  <View style={styles.osRightGroup}>
                    <RealSignalBars status={linkStatus} activeColor={skin.online} mutedColor={skin.muted} />
                    <Pressable testID="mobile-assistant-phone-close" accessibilityRole="button" accessibilityLabel="收起助理的手机" onPress={handleDismiss} style={({ pressed }) => [styles.iconBtn, { backgroundColor: isDefaultTheme ? skin.surfaceSoft : skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed, 0.94)]}>
                      <MaterialCommunityIcons name="close" size={14} color={skin.ink} />
                    </Pressable>
                  </View>
                </View>

                {/* Sleek Compact Identity Strip */}
                {!inSubView ? (
                  <View testID="phone-identity-header" style={[styles.identityStrip, { backgroundColor: isDefaultTheme ? skin.screen : skin.surfaceSoft, borderBottomColor: skin.line, borderBottomWidth: uiAccents.borderThin }]}>
                    <View style={styles.identityRow}>
                      <View style={[styles.miniPortrait, { borderColor: skin.line, borderWidth: uiAccents.borderThin, backgroundColor: isDefaultTheme ? skin.onlineSoft : "#FFFFFF" }]}>
                        {currentAssistant.id === "main" ? (
                          <MobileLivingCompanion mood={assistantBusy ? "thinking" : "idle"} busy={assistantBusy} size={32} staticOnly={reducedMotion} />
                        ) : (
                          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.online }}>{currentAssistant.name.slice(0, 1)}</Text>
                        )}
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text testID="phone-identity-title" numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>
                          {activeTab === "sources" ? `${currentAssistant.name}的手机 · 消息来源` : activeTab === "partners" ? `${currentAssistant.name}的手机 · 伙伴` : `${currentAssistant.name}的手机`}
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          <View style={[styles.statusDot, { backgroundColor: onlineNow ? uiAccents.liveDot : skin.approval }]} />
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: onlineNow && isDefaultTheme ? skin.online : skin.muted, flex: 1 }}>
                            {headerStatusText}
                          </Text>
                        </View>
                      </View>
                      <Pressable
                        testID="phone-open-dressup-btn"
                        accessibilityRole="button"
                        accessibilityLabel="打开手机装扮"
                        onPress={() => { triggerCommitHaptic(reducedMotion); setActiveThreadId(null); setActiveUpdate(null); setActiveTab("dressup"); }}
                        style={({ pressed }) => [styles.paletteBtn, { backgroundColor: isDefaultTheme ? skin.surfaceSoft : skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed, 0.94)]}
                      >
                        <MaterialCommunityIcons name="palette-outline" size={16} color={skin.online} />
                        {appearance.isTryingOn ? <View style={[styles.tryDot, { backgroundColor: uiAccents.unreadBg, borderColor: uiAccents.unreadInk }]} /> : null}
                      </Pressable>
                    </View>

                    {assistants.length > 1 ? (
                      <View testID="phone-assistant-switcher" style={{ gap: 4 }}>
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.seatStripInner}>
                          {assistants.map((a) => {
                            const sel = a.id === currentAssistant.id;
                            return (
                              <Pressable
                                key={a.id}
                                testID={`phone-assistant-seat-${a.id}`}
                                accessibilityRole="tab"
                                accessibilityState={{ selected: sel }}
                                accessibilityLabel={`切换到${a.name}（${a.role}）`}
                                onPress={() => { triggerCommitHaptic(reducedMotion); setActiveAssistantId(a.id); setActiveThreadId(null); setActiveUpdate(null); setSendError(null); setReceiptNotice(null); }}
                                style={[styles.seatChip, { backgroundColor: sel ? uiAccents.activeTabBg : skin.surfaceSoft, borderColor: sel ? (isDefaultTheme ? skin.online : uiAccents.activeTabBorder) : skin.line, borderWidth: uiAccents.borderThin }]}
                              >
                                <Text style={{ fontFamily: sel ? fonts.bodyBold : fonts.bodySemi, fontSize: 11, color: sel ? uiAccents.activeTabInk : skin.ink }}>{a.name}</Text>
                                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 9.5, color: sel ? uiAccents.activeTabInk : skin.muted }}>{a.role}</Text>
                              </Pressable>
                            );
                          })}
                        </ScrollView>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {/* Main Body */}
                {activeTab === "dressup" ? (
                  <View style={{ flex: 1 }}>
                    <View testID="phone-dressup-header" style={[styles.subTopBar, { backgroundColor: isDefaultTheme ? skin.screen : skin.surfaceSoft, borderBottomColor: skin.line, borderBottomWidth: uiAccents.borderThin }]}>
                      <Pressable testID="phone-dressup-back-btn" accessibilityRole="button" accessibilityLabel="返回消息" onPress={() => { triggerCommitHaptic(reducedMotion); setActiveTab("messages"); }} style={({ pressed }) => [styles.backPill, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed)]}>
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
                      thread={activeThread} messages={threadMessages}
                      assistantName={currentAssistant.name} accountDisplayName={activeAccountDisplayName}
                      skin={skin} isDefaultTheme={isDefaultTheme} isDark={isDark}
                      server={server} deviceId={deviceId} reducedMotion={reducedMotion}
                      draft={draftByThread[activeKey] ?? ""} sendingPartner={sendingPartner}
                      sendError={sendError} receiptNotice={receiptNotice}
                      takingOverBusy={takingOverBusy} composerState={activeComposerState}
                      onChangeDraft={handleChangeDraft} onSend={() => void handleSendDraft()}
                      onSetTakeover={(v) => void handleSetTakeover(v)}
                      onBack={() => { setActiveThreadId(null); setSendError(null); setReceiptNotice(null); useTeaHouse.getState().setActiveRoom(null); void syncSocialPhoneState(); }}
                      getCachedAttachmentUri={getCachedAttachmentUri} loadAttachmentUri={loadAttachmentUri}
                    />
                  ) : activeUpdate ? (
                    <MobilePhoneUpdateDetailPane update={activeUpdate} skin={skin} reducedMotion={reducedMotion} onBack={() => setActiveUpdate(null)} />
                  ) : (
                    <MobilePhoneInboxPane
                      skin={skin} uiAccents={uiAccents} isDefaultTheme={isDefaultTheme} reducedMotion={reducedMotion}
                      inboxFilter={inboxFilter} inboxFilters={inboxFilters}
                      socialChannel={socialChannel} socialChips={socialChips}
                      inboxEntries={inboxEntries} emptyState={emptyState}
                      onSelectFilter={(f) => { setInboxFilter(f); if (f !== "social") setSocialChannel(null); }}
                      onSelectSocialChannel={setSocialChannel} onEmptyAction={handleEmptyAction}
                      onOpenUpdate={setActiveUpdate} onOpenThread={handleOpenThread}
                      renderPartnerAvatar={(avatarId) => {
                        const opt = resolveTeaProfileAvatarOption(avatarId);
                        return opt ? <Image source={resolveMobileCompanionStaticPoster(opt.id, "idle")} resizeMode="cover" fadeDuration={0} style={{ width: 34, height: 34, borderRadius: 7 }} /> : null;
                      }}
                    />
                  )
                ) : activeTab === "partners" ? (
                  <MobilePhonePartnerTab skin={skin} isDark={isDark} assistantId={currentAssistant.id} assistantName={currentAssistant.name} reducedMotion={reducedMotion} onOpenPartnerRoom={handleOpenPartnerRoomFromTab} onActivityPing={(msg) => flashHint(msg, 2200)} />
                ) : (
                  <MobilePhoneJournalTab
                    skin={skin} isDefaultTheme={isDefaultTheme} isDark={isDark}
                    assistantId={currentAssistant.id} assistantName={currentAssistant.name}
                    botSoulSummary={currentAssistant.soulSummary} botMemorySummary={currentAssistant.memorySummary}
                    reducedMotion={reducedMotion} externalThreads={externalThreads}
                    server={server} fetchImpl={fetchImpl}
                    onRefreshSocialPhone={() => { void syncSocialPhoneState(); }}
                    onFilterByChannel={handleFilterFromSources}
                    onRegisterBackHandler={handleRegisterBackHandler}
                  />
                )}

                {/* Simplified 2/3-Tab Bottom Navigation Bar */}
                {!inSubView ? (
                  <View style={[styles.bottomDock, { borderTopColor: skin.line, borderTopWidth: uiAccents.borderThin, backgroundColor: isDefaultTheme ? skin.screen : skin.surfaceSoft }]}>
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
                              active
                                ? { backgroundColor: uiAccents.activeTabBg, borderColor: uiAccents.activeTabBorder, borderWidth: uiAccents.borderThin, borderBottomWidth: uiAccents.shadowBottomWidth, borderRightWidth: uiAccents.shadowRightWidth }
                                : { borderColor: "transparent", borderWidth: 1 },
                              det(pressed),
                            ]}
                          >
                            <View style={{ position: "relative" }}>
                              <MaterialCommunityIcons name={active ? meta.activeIcon : meta.icon} size={17} color={active ? uiAccents.activeTabInk : skin.muted} />
                              {meta.badge > 0 ? (
                                <View style={[styles.tabSticker, { backgroundColor: uiAccents.unreadBg, borderColor: uiAccents.unreadBorder }]}>
                                  <Text style={[styles.tabStickerText, { color: uiAccents.unreadInk }]}>{meta.badge > 99 ? "99+" : meta.badge}</Text>
                                </View>
                              ) : null}
                            </View>
                            <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 10.5, color: active ? uiAccents.activeTabInk : skin.muted }}>{meta.label}</Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <View style={[styles.homeIndicator, { backgroundColor: skin.muted }]} />
                  </View>
                ) : null}
              </View>
            </View>
          </View>
        </View>
      </PhoneModalKeyboardFrame>
    </Modal>
  );
});

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: "center", justifyContent: "flex-end", paddingHorizontal: 10 },
  chassisWrap: { flex: 1, position: "relative" },
  sideTickLeftTop: { position: "absolute", left: -3, top: 84, width: 3.5, height: 28, borderRadius: 2 },
  sideTickLeftBot: { position: "absolute", left: -3, top: 120, width: 3.5, height: 28, borderRadius: 2 },
  sideTickRight: { position: "absolute", right: -3, top: 102, width: 3.5, height: 40, borderRadius: 2 },
  chassisCharmLug: { position: "absolute", right: -8, top: 44, zIndex: 10, width: 22, height: 22, borderRadius: 6, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  shell: { flex: 1, padding: 5, borderRadius: 26, overflow: "hidden" },
  specularRim: { flex: 1, borderRadius: 21, borderWidth: 1, overflow: "hidden" },
  screen: { flex: 1, borderRadius: 20, overflow: "hidden" },
  osBar: { height: 34, paddingHorizontal: 12, borderBottomWidth: 1, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  osRightGroup: { flexDirection: "row", alignItems: "center", gap: 7 },
  signalBars: { flexDirection: "row", alignItems: "flex-end", gap: 2, height: 14 },
  iconBtn: { width: 26, height: 26, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  identityStrip: { paddingHorizontal: 11, paddingVertical: 8, gap: 6 },
  identityRow: { flexDirection: "row", alignItems: "center", gap: 9 },
  miniPortrait: { width: 34, height: 34, borderRadius: 11, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  statusDot: { width: 6.5, height: 6.5, borderRadius: 3.25 },
  paletteBtn: { width: 32, height: 32, borderRadius: 10, alignItems: "center", justifyContent: "center", position: "relative" },
  tryDot: { position: "absolute", top: -3, right: -3, width: 9, height: 9, borderRadius: 4.5, borderWidth: 1.5 },
  seatStripInner: { gap: 6 },
  seatChip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 10 },
  subTopBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
  backPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 9 },
  bottomDock: { paddingTop: 6, paddingBottom: 6, paddingHorizontal: 8, gap: 5, alignItems: "center" },
  dockTabsRow: { flexDirection: "row", width: "100%", gap: 6 },
  dockBlade: { flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: 5, borderRadius: 11, gap: 2 },
  tabSticker: { position: "absolute", top: -5, right: -11, minWidth: 16, height: 15, borderRadius: 8, borderWidth: 1, paddingHorizontal: 3.5, alignItems: "center", justifyContent: "center" },
  tabStickerText: { fontSize: 8.5, fontFamily: fonts.monoBold },
  homeIndicator: { width: 76, height: 3.5, borderRadius: 2, opacity: 0.32 },
});
