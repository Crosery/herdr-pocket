/** One phone per assistant. Internal rooms, owners' ChatUI and external accounts are distinct address spaces. */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { Image, Modal, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import { useAssistant } from "../lib/assistant";
import { getCachedMobileAssistantAttachmentUri, loadMobileAssistantAttachmentUri } from "../lib/assistantAttachments";
import { loadConfig, loadMemories, useAssistantConfig } from "../lib/assistantConfig";
import { resolveDistinctAssistantGlyph } from "../lib/mobilePhoneAvatars";
import { loadToken } from "../lib/auth";
import { scopedLegacyPhoneThreads, scopedPhoneConnectors } from "../lib/mobilePhoneOwnership";
import { mobilePhoneThreadAccess } from "../lib/mobilePhoneThreadAccess";
import { useMobilePhoneSnapshot } from "./useMobilePhoneSnapshot";
import { mobileHistorySource } from "./MobilePhoneHistory";
import { mobilePhoneSocialMailbox, phoneSeats, withTeamRows, type MobilePhoneSeat } from "../lib/mobilePhoneTeam";
import { useMobilePhoneTeam } from "./mobilePhoneTeamSession";
import { MobileTeamPane, MobileTeamRoomRow, MobileTeamSeats } from "./mobilePhoneTeam";
import { isDemoRelayAddress, resolveMobilePhoneSystemBackAction } from "../lib/mobilePhoneSourceConnectHelpers";
import {
  resolveMobilePhoneInboxEmptyState,
  resolveMobilePhoneSheetLayout,
  resolveMobilePhoneUiAccents,
  setMobileSocialPhoneThreadTakeover,
  upsertSocialPhoneThread,
} from "../lib/mobilePhoneDefaultTheme";
import {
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
  mapSocialPhoneThreadsToMobileExternal,
  normalizeMobilePhoneTab,
  resolveExternalThreadReplyAnchor,
  sendMobileSocialPhoneReply,
  summarizeMobilePhoneHeaderStatus,
  type MobilePhoneCanonicalTab,
  type MobilePhoneInboxFilter,
  type MobilePhoneSocialFilter as MobilePhoneSocialChannel,
} from "../lib/mobilePhoneSources";
import { setPendingMobileMemoResume } from "../lib/mobilePhoneMemoStore";
import { useMobileProjectBots } from "../lib/mobileProjectBotClient";
import { useLive, useSettings } from "../lib/store";
import { useTeaHouse } from "../lib/teaHouse";
import { resolveTeaProfileAvatarOption } from "../lib/teaHouseHelpers";
import { resolveTactilePressScale, triggerCommitHaptic, useReducedMotionFlag } from "../theme/pocketMotion";
import { fonts, type Palette } from "../theme/tokens";
import { MobileLivingCompanion, resolveMobileCompanionStaticPoster } from "./MobileLivingCompanion";
import { MobilePhoneDirectoryPane, resolveMobilePhoneUnifiedBottomTabs } from "./MobilePhoneDirectoryPane";
import { MobilePhoneJournalTab, type MobilePhoneJournalTabProps } from "./MobilePhoneJournalTab"; import { MobilePhoneMemoTab } from "./MobilePhoneMemoTab";
import { MobilePhoneSkinShowcase, MobilePhoneWallpaperBackdrop } from "./MobilePhoneSkinShowcase";
import { MobilePhoneInboxPane, MobilePhoneThreadPane, MobilePhoneUpdateDetailPane } from "./MobilePhoneThreadPane";
import type { PocketKeyboardAvoidingViewProps } from "./PocketKeyboardAvoidingView";

let cachedPocketKav: ComponentType<PocketKeyboardAvoidingViewProps> | null = null;
const pocketKavListeners = new Set<() => void>();
void import("./PocketKeyboardAvoidingView").then(mod => {
  if (!mod.PocketKeyboardAvoidingView) return;
  cachedPocketKav = mod.PocketKeyboardAvoidingView;
  for (const fn of pocketKavListeners) fn();
}).catch(() => undefined);

function observePocketKav(notify: () => void) {
  pocketKavListeners.add(notify);
  return () => { pocketKavListeners.delete(notify); };
}
function PhoneModalKeyboardFrame(props: PocketKeyboardAvoidingViewProps) {
  const ready = useSyncExternalStore(observePocketKav, () => !!cachedPocketKav, () => false);
  const KavComp = cachedPocketKav;
  if (ready && KavComp) return <KavComp {...props} />;
  return <View style={props.style} testID={props.testID}>{props.children}</View>;
}

export type { MobilePhoneTabId };
export { MobileSinglePhoneEntryButton, type MobileSinglePhoneEntryButtonProps } from "./MobileSinglePhoneEntryButton";

export interface MobileAssistantPhoneSheetProps {
  visible: boolean;
  palette: Palette;
  assistantName: string;
  onDismiss: () => void;
  onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string; generationUid?: string }) => void;
  initialTab?: MobilePhoneTabId;
  initialAssistantId?: string;
  expectedGenerationUid?: string;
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
  onOpenAdvancedMemories,
  initialTab,
  initialAssistantId,
  expectedGenerationUid,
  fetchImpl,
}: MobileAssistantPhoneSheetProps) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const reducedMotion = useReducedMotionFlag();

  const items = useAssistant((s) => s.items);
  const reminders = useAssistant((s) => s.reminders);
  const assistantBusy = useAssistant((s) => s.busy);
  const partnersEnabled = useAssistant((s) => s.teaHouseEnabled);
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

  const [activeTab, setActiveTab] = useState<MobilePhoneCanonicalTab | "contacts">(() => initialTab === "activity" ? "messages" : normalizeMobilePhoneTab(initialTab));
  const [memoOpen, setMemoOpen] = useState(initialTab === "memo");
  const [activeAssistantId, setActiveAssistantId] = useState(initialAssistantId ?? "main");
  const teaEnabled = partnersEnabled && activeAssistantId === "main";
  const teaReady = useTeaHouse(s => s.ready && !s.vaultLocked && !!s.identity);
  const [inboxFilter, setInboxFilter] = useState<MobilePhoneInboxFilter>(() => initialTab === "activity" ? "updates" : "all");
  const [socialChannel, setSocialChannel] = useState<MobilePhoneSocialChannel | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [updateId, setActiveUpdate] = useState<string | null>(null);
  const [statusHint, setStatusHint] = useState<string | null>(null);
  const [clockLabel, setClockLabel] = useState(formatNowHhMm);
  const [draftByThread, setDraftByThread] = useState<Record<string, string>>({});
  const { remoteSocialThreads: rawThreads, remoteAccounts: rawAccounts, remoteAssistants, recentActivity, setRemoteSocialThreads, socialPhoneStatus, markUnsupported,
    socialPhoneSyncError, syncSocialPhoneState } = useMobilePhoneSnapshot(visible, server, deviceId, linkStatus, fetchImpl);
  const [sendingPartner, setSendingPartner] = useState(false);
  const [takingOverBusy, setTakingOverBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [receiptNotice, setReceiptNotice] = useState<string | null>(null);

  const [wasVisible, setWasVisible] = useState(visible);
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

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; if (hintTimerRef.current) clearTimeout(hintTimerRef.current); };
  }, []);

  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (visible) {
      setClockLabel(formatNowHhMm());
      if (initialTab) {
        setActiveTab(initialTab === "activity" ? "messages" : normalizeMobilePhoneTab(initialTab));
        if (initialTab === "activity") setInboxFilter("updates");
        setMemoOpen(initialTab === "memo");
      }
      if (initialAssistantId) setActiveAssistantId(initialAssistantId);
    }
  }
  useEffect(() => {
    if (visible && teaEnabled) void useTeaHouse.getState().ensureInitialized();
  }, [visible, teaEnabled]);
  useEffect(() => {
    if (!visible) return;
    if (!useAssistantConfig.getState().config && !useAssistantConfig.getState().configError) void loadConfig();
    if (useAssistantConfig.getState().memories === null && !useAssistantConfig.getState().memoriesError) void loadMemories();
    const id = setInterval(() => setClockLabel(formatNowHhMm()), 30_000);
    (id as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(id);
  }, [visible]);

  const flashHint = useCallback((hint: string, holdMs = 2200) => {
    setStatusHint(hint);
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = setTimeout(() => setStatusHint(null), holdMs);
  }, []);

  const isDark = palette.dark;
  const assistants = useMemo(() => phoneSeats(assistantName, projectBots, remoteAssistants),
    [assistantName, projectBots, remoteAssistants]);
  const currentAssistant = useMemo<MobilePhoneSeat>(() => assistants.find(a => a.id === activeAssistantId) ?? {
    id: activeAssistantId, name: "等待同步", role: "专项助理", authorized: false,
  }, [assistants, activeAssistantId]);
  const memoGenBlocked = Boolean(memoOpen && currentAssistant.id !== "main" && ((socialPhoneStatus === "ready" && (!currentAssistant.authorized || (expectedGenerationUid && currentAssistant.generationUid !== expectedGenerationUid))) || (expectedGenerationUid && (socialPhoneStatus === "offline" || socialPhoneStatus === "unsupported"))));
  useEffect(() => {
    if (!visible || !memoGenBlocked) return;
    setPendingMobileMemoResume(currentAssistant.id, undefined); setMemoOpen(false); onDismiss();
  }, [visible, memoGenBlocked, currentAssistant.id, onDismiss]);
  const { remoteSocialThreads, remoteAccounts } = useMemo(() => mobilePhoneSocialMailbox(currentAssistant,
    socialPhoneStatus === "ready", rawThreads, rawAccounts), [currentAssistant, socialPhoneStatus, rawThreads, rawAccounts]);
  const inboxUnread = useMemo(() => {
    const counts = new Map<string, number>();
    for (const seat of assistants) {
      const history = mobilePhoneSocialMailbox(seat, socialPhoneStatus === "ready", rawThreads, rawAccounts);
      const external = history.remoteSocialThreads.reduce((n, room) => n + Math.max(0, room.unreadCount), 0);
      const partner = seat.id === "main" && partnersEnabled && teaReady
        ? Object.values(teaUnreadByRoom).reduce((n, unread) => n + Math.max(0, unread), 0) : 0;
      counts.set(seat.id, external + partner);
    }
    return counts;
  }, [assistants, socialPhoneStatus, rawThreads, rawAccounts, partnersEnabled, teaReady, teaUnreadByRoom]);
  const team = useMobilePhoneTeam({
    seat: currentAssistant, server, deviceId, visible, online: linkStatus === "online",
    ready: socialPhoneStatus === "ready", fetchImpl, resync: syncSocialPhoneState,
  });
  const owner = useRef({ scope: team.scope, thread: { key: "" } });
  const [lastScope, setLastScope] = useState(team.scope);
  if (lastScope !== team.scope || wasVisible !== visible) {
    setLastScope(team.scope);
    setActiveThreadId(null); setActiveUpdate(null); setStatusHint(null);
  }
  useLayoutEffect(() => {
    owner.current = { scope: team.scope, thread: { key: "" } };
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
  }, [team.scope, visible]);
  const capture = (key?: string) => {
    const start = owner.current, thread = start.thread;
    return () => start === owner.current && start.scope === team.scope && aliveRef.current &&
      (!key || (start.thread === thread && key === thread.key));
  };
  const selectSeat = (id: string) => {
    if (!assistants.some(a => a.id === id)) return;
    triggerCommitHaptic(reducedMotion);
    if (team.route || activeTab === "partners" || activeTab === "contacts") setActiveTab("messages");
    team.visit(); setActiveAssistantId(id); setSocialChannel(null); setInboxFilter("all");
    setActiveThreadId(null); setActiveUpdate(null);
    if (teaEnabled) useTeaHouse.getState().setActiveRoom(null);
  };
  const appearance = useMemo(() => resolveMobilePhoneAppearance(currentAssistant.id, skinState), [currentAssistant.id, skinState]);
  const skin = useMemo(() => resolveMobilePhoneEffectivePalette(appearance, isDark), [appearance, isDark]);
  const isDefaultTheme = appearance.isFactoryDefault;
  const uiAccents = useMemo(() => resolveMobilePhoneUiAccents(skin, isDefaultTheme, isDark), [skin, isDefaultTheme, isDark]);
  const sheetLayout = useMemo(() => resolveMobilePhoneSheetLayout({ viewportWidth: width, topInset: insets.top, bottomInset: insets.bottom }), [width, insets.top, insets.bottom]);
  const partnerThreads = useMemo(
    () => (teaReady && teaEnabled ? deriveMobilePartnerThreads(teaRooms, teaMessagesByRoom, teaUnreadByRoom, teaIdentity?.identityId) : []),
    [teaReady, teaEnabled, teaRooms, teaMessagesByRoom, teaUnreadByRoom, teaIdentity?.identityId],
  );
  const externalThreads = useMemo(() => {
    const remoteMapped = mapSocialPhoneThreadsToMobileExternal(remoteSocialThreads, currentAssistant.id, server);
    if (remoteMapped.length > 0) return remoteMapped;
    if (currentAssistant.id !== "main") return [];
    return scopedLegacyPhoneThreads(deriveMobileExternalThreads(items, currentAssistant.name, currentAssistant.id), remoteAccounts);
  }, [remoteSocialThreads, remoteAccounts, currentAssistant.id, currentAssistant.name, items, server]);
  const scoped = useMemo(() => scopedPhoneConnectors(
    currentAssistant.id, config?.connectors, remoteAccounts, isDemoRelayAddress(server), externalThreads,
  ), [currentAssistant.id, config?.connectors, remoteAccounts, server, externalThreads]);
  const subscriptionSources = useMemo(() => deriveMobilePhoneSubscriptionSources(scoped), [scoped]);

  const socialAccounts = useMemo(
    () => deriveMobilePhoneSocialAccounts(scoped, externalThreads),
    [scoped, externalThreads],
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

  const activeUpdate = updateId ? dynamicScope.updates.find(u => u.id === updateId) : null;
  const allThreads = useMemo(() => mergeMobilePhoneThreads(partnerThreads, externalThreads), [partnerThreads, externalThreads]);
  const unreadByChannel = useMemo(() => {
    const counts = countUnreadByChannel(allThreads);
    return { ...counts, all: counts.all + team.unread };
  }, [allThreads, team.unread]);
  const socialUnread = unreadByChannel.feishu + unreadByChannel.wechat + unreadByChannel.qq + unreadByChannel.dingtalk + unreadByChannel.wecom;
  const socialChips = useMemo(() => buildMobileSocialChannelChips(externalThreads, socialAccounts), [externalThreads, socialAccounts]);
  const otherEntries = useMemo(
    () => buildMobileUnifiedInboxEntries({ partnerThreads, externalThreads, dynamicUpdates: dynamicScope.updates, filter: inboxFilter, socialChannel }),
    [partnerThreads, externalThreads, dynamicScope.updates, inboxFilter, socialChannel],
  );
  const inboxEntries = useMemo(() => inboxFilter === "all" ? withTeamRows(otherEntries, team.rooms) : otherEntries,
    [otherEntries, team.rooms, inboxFilter]);
  const activeThread = activeThreadId ? allThreads.find((t) => t.id === activeThreadId) ?? null : null;
  const visibleBottomTabs = useMemo(() => resolveMobilePhoneUnifiedBottomTabs(teaEnabled), [teaEnabled]);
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

  const accessFor = (thread: typeof activeThread) => mobilePhoneThreadAccess(thread, {
    scope: team.scope, partnerId: teaIdentity?.identityId, assistantId: currentAssistant.id,
    assistantName: currentAssistant.name, server, linkStatus, socialPhoneStatus, remoteSocialThreads,
    remoteAccounts, hasIdentityDirectory: remoteAssistants.length > 0,
  });
  const historyFor = ({ key, target, history }: ReturnType<typeof accessFor>) =>
    mobileHistorySource({ key, origin: history, capture, canAcknowledge: !!target,
      server, generationUid: currentAssistant.generationUid, fetchImpl, refresh: syncSocialPhoneState });
  const access = accessFor(activeThread);
  const { key: activeKey, target: activeRemoteExternalTarget, composer: activeComposerState } = access;
  const [previousKey, setPreviousKey] = useState(activeKey);
  if (previousKey !== activeKey) {
    setPreviousKey(activeKey);
    setSendError(null); setReceiptNotice(null); setTakingOverBusy(false); setSendingPartner(false);
  }
  useLayoutEffect(() => {
    if (owner.current.thread.key !== activeKey) owner.current.thread = { key: activeKey };
  }, [activeKey, team.scope, visible]);
  if (!visible) return null;
  const threadMessages: MobilePhoneMessage[] = activeThread ? activeThread.messages : [];
  const activeAccountDisplayName =
    activeThread?.source === "external" && activeThread.connectorId
      ? socialAccounts.find((a) => a.id === activeThread.connectorId)?.displayName
      : undefined;

  const handleOpenThread = (threadId: string) => {
    const target = allThreads.find((t) => t.id === threadId);
    if (!target || !capture()()) return;
    const opened = accessFor(target);
    owner.current.thread = { key: opened.key };
    triggerCommitHaptic(reducedMotion);
    setSendError(null);
    setReceiptNotice(null);
    setActiveUpdate(null);
    setActiveThreadId(threadId);
    if (target?.source === "partner") {
      useTeaHouse.getState().setActiveRoom(target.roomId);
      flashHint(`伙伴加密 · ${target.title}`, 1800);
      return;
    }
    if (target?.source === "external") {
      flashHint(`${target.channelLabel} · ${target.title}`, 1800);
      if (opened.history) historyFor(opened)?.onDisplayed?.(opened.history);
    }
  };

  const handleSetTakeover = async (nextTakenOver: boolean) => {
    if (!activeRemoteExternalTarget || takingOverBusy || socialPhoneStatus !== "ready") return;
    const valid = capture(activeKey);
    if (!valid()) return;
    setTakingOverBusy(true);
    setSendError(null);
    try {
      const token = await loadToken().catch(() => null);
      if (!valid()) return;
      const res = await setMobileSocialPhoneThreadTakeover({
        server,
        token,
        threadId: activeRemoteExternalTarget.id,
        takenOver: nextTakenOver,
        fetchImpl,
      });
      if (!valid()) return;
      if (!res.ok) {
        setSendError(res.error || "更新接管状态失败");
        return;
      }
      if (res.thread) setRemoteSocialThreads((prev) => upsertSocialPhoneThread(prev, res.thread));
      setReceiptNotice(nextTakenOver ? "已人工接管此会话，助理暂不自动回复" : "已交回助理，自动回复已恢复");
    } finally {
      if (valid()) setTakingOverBusy(false);
    }
  };

  const handleOpenPartnerRoomFromTab = (roomId: string) => {
    if (!teaEnabled || !teaReady || owner.current.scope !== team.scope) return;
    setActiveTab("messages"); setInboxFilter("partner"); setSocialChannel(null); setActiveUpdate(null);
    setActiveThreadId(`partner:${roomId}`); useTeaHouse.getState().setActiveRoom(roomId);
    flashHint("已进入端到端伙伴频道", 1800);
  };
  const handleFilterFromSources = (channel: MobilePhoneSocialChannel) => {
    setActiveTab("messages"); setInboxFilter("social"); setSocialChannel(channel); setActiveThreadId(null); setActiveUpdate(null);
  };
  const handleDismiss = () => { childBackHandlerRef.current = null; useTeaHouse.getState().setActiveRoom(null); onDismiss(); };
  const handleSystemBack = () => {
    if (memoOpen) {
      if (childBackHandlerRef.current?.()) { triggerCommitHaptic(reducedMotion); return; }
      triggerCommitHaptic(reducedMotion); setMemoOpen(false); return;
    }
    if (activeTab === "dressup") { triggerCommitHaptic(reducedMotion); if (team.route) team.visit(); setActiveTab("messages"); return; }
    if (team.back()) return;
    if ((activeTab === "partners" || activeTab === "activity" || (activeTab === "messages" && inboxFilter === "updates")) && childBackHandlerRef.current?.()) return;
    const action = resolveMobilePhoneSystemBackAction({ hasChildBackHandler: activeTab === "sources" && Boolean(childBackHandlerRef.current), activeTab: activeTab === "contacts" ? "partners" : activeTab, hasActiveThread: Boolean(activeThread), hasActiveUpdate: Boolean(activeUpdate) });
    if (action === "pop_child_handler" && childBackHandlerRef.current?.()) { triggerCommitHaptic(reducedMotion); return; }
    if (action === "exit_dressup") { triggerCommitHaptic(reducedMotion); setActiveTab("messages"); return; }
    if (action === "exit_thread") { triggerCommitHaptic(reducedMotion); setActiveThreadId(null); setSendError(null); setReceiptNotice(null); useTeaHouse.getState().setActiveRoom(null); void syncSocialPhoneState(); return; }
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
    const valid = capture(targetKey);
    if (!valid() || !activeThread || !targetKey || sendingKeysRef.current.has(targetKey)) return;
    const submittedDraft = draftRef.current[targetKey] ?? draftByThread[targetKey] ?? "";
    const plan = planMobilePhoneSend(activeThread, submittedDraft);
    if (plan.kind === "noop") return;
    triggerCommitHaptic(reducedMotion);
    setSendError(null);
    setReceiptNotice(null);
    if (plan.kind === "partner_e2ee") {
      if (!valid() || !teaReady || !teaEnabled || useTeaHouse.getState().vaultLocked) return;
      sendingKeysRef.current.add(targetKey);
      setSendingPartner(true);
      try {
        await useTeaHouse.getState().sendMessage(plan.roomId, plan.text);
        if (!valid()) return;
        clearDraftIfUnchanged(targetKey, submittedDraft);
        flashHint("已加密送达伙伴", 2000);
      } catch (err) {
        if (valid()) setSendError(err instanceof Error ? err.message : "伙伴消息发送失败");
      } finally {
        sendingKeysRef.current.delete(targetKey);
        if (valid()) setSendingPartner(false);
      }
      return;
    }
    if (!activeRemoteExternalTarget || socialPhoneStatus !== "ready") {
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
      if (!valid()) return;
      const outcome = await sendMobileSocialPhoneReply({
        server,
        token,
        threadId: activeRemoteExternalTarget.id,
        text: plan.text,
        ...(replyToMessageId ? { replyToMessageId } : {}),
        fetchImpl,
      });
      if (!valid()) return;
      if (!outcome.ok) {
        if (outcome.code === "unsupported") markUnsupported();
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
      if (valid()) setSendError(err instanceof Error ? err.message : "外部渠道发送失败");
    } finally {
      sendingKeysRef.current.delete(targetKey);
      if (valid()) setSendingPartner(false);
    }
  };

  const isTeamSubView = Boolean(team.route && team.route.kind !== "contacts");
  const isDirectoryActive = team.route?.kind === "contacts" || activeTab === "partners";
  const directorySection: "partners" | "contacts" = team.route?.kind === "contacts" ? "contacts" : "partners";
  const openDirectorySection = (next: "partners" | "contacts") => {
    if (next === "contacts") {
      if (activeTab === "partners") setActiveTab("messages");
      if (team.route?.kind !== "contacts") team.visit({ kind: "contacts" });
    } else {
      if (team.route) team.visit();
      setActiveTab("partners");
    }
  };
  const inSubView = memoOpen || isTeamSubView || activeTab === "dressup" || Boolean(activeThread) || Boolean(activeUpdate);
  const emptyState = resolveMobilePhoneInboxEmptyState({
    inboxFilter, teaEnabled, socialAccounts, subscriptionCount: subscriptionSources.length,
    partnerRoomCount: teaReady && teaEnabled ? teaRooms.length : 0, socialPhoneStatus, syncError: socialPhoneSyncError,
    configError, linkStatus, server,
  });
  const handleEmptyAction = (kind: "open_sources" | "open_partners" | "retry_sync") => {
    triggerCommitHaptic(reducedMotion);
    if (kind === "retry_sync") { void Promise.all([syncSocialPhoneState(), loadConfig(), loadMemories()]); return; }
    if (kind === "open_partners") { openDirectorySection(teaEnabled ? "partners" : "contacts"); return; }
    setActiveTab("sources");
  };
  const sharedJournalProps: MobilePhoneJournalTabProps = {
    deviceId, authorized: currentAssistant.authorized, generationUid: currentAssistant.generationUid,
    teamRooms: team.rooms, teamMessagesByRoom: team.messagesByRoom, recentActivity, remoteSocialThreads, remoteAccounts, partnerThreads,
    onOpenTeamRoom: id => { if (team.rooms.some(r => r.roomId === id)) team.visit({ kind: "thread", id, returnToContacts: false }); },
    onOpenThread: id => { if (allThreads.some(t => t.id === id)) { setActiveTab("messages"); handleOpenThread(id); } },
    onOpenAgent: async (key, available) => {
      const valid = capture();
      try { const agents = await import("./agents"); if (!valid() || !available()) return false; handleDismiss(); agents.openAgent(key, "chat"); return true; } catch { return false; }
    },
    scopedConnectors: scoped, online: linkStatus === "online", skin, isDefaultTheme, isDark,
    assistantId: currentAssistant.id, assistantName: currentAssistant.name,
    botSoulSummary: currentAssistant.soulSummary, botMemorySummary: currentAssistant.memorySummary,
    reducedMotion, externalThreads, server, fetchImpl,
    onRefreshSocialPhone: () => { void syncSocialPhoneState(); },
    onFilterByChannel: handleFilterFromSources, onRegisterBackHandler: handleRegisterBackHandler,
  };
  const inboxFilters: readonly { id: MobilePhoneInboxFilter; label: string; count?: number }[] = [
    { id: "all", label: "全部", count: unreadByChannel.all },
    ...(teaEnabled || partnerThreads.length > 0 ? [{ id: "partner" as const, label: "伙伴", count: unreadByChannel.partner }] : []),
    { id: "social", label: "外部应用", count: socialUnread },
    { id: "updates", label: "动态" },
  ];

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={handleSystemBack}>
      <PhoneModalKeyboardFrame insideModal testID="mobile-assistant-phone-kav" style={[styles.backdrop, { backgroundColor: uiAccents.backdropScrim }]}>
        <Pressable accessibilityRole="button" onPress={handleDismiss} accessibilityLabel="关闭助理的手机遮罩" style={{ height: sheetLayout.topOffset, width: "100%" }} />
        <View testID="mobile-assistant-phone-sheet" style={[styles.chassisWrap, { width: sheetLayout.sheetWidth, marginBottom: sheetLayout.bottomOffset }]}>
          {!isDefaultTheme ? <View pointerEvents="none" style={[styles.sideTickLeftTop, { backgroundColor: skin.bezel }]} /> : null}
          {!isDefaultTheme ? <View pointerEvents="none" style={[styles.sideTickLeftBot, { backgroundColor: skin.bezel }]} /> : null}
          {!isDefaultTheme ? <View pointerEvents="none" style={[styles.sideTickRight, { backgroundColor: skin.bezel }]} /> : null}

          {!isDefaultTheme && appearance.charm.id !== "none" ? (
            <View pointerEvents="none" style={[styles.chassisCharmLug, { backgroundColor: skin.bubbleOwner, borderColor: skin.frameBorder }]}>
              <MaterialCommunityIcons name={appearance.charm.icon} size={12} color={skin.bubbleOwnerInk} />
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
                          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.online }}>{resolveDistinctAssistantGlyph(currentAssistant.name)}</Text>
                        )}
                      </View>
                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text testID="phone-identity-title" numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink }}>
                          {activeTab === "messages" && inboxFilter === "updates" ? `${currentAssistant.name}的手机 · 动态` : activeTab === "sources" ? `${currentAssistant.name}的手机 · 消息来源` : activeTab === "partners" || activeTab === "contacts" ? `${currentAssistant.name}的手机 · ${teaEnabled ? "伙伴" : "通讯录"}` : `${currentAssistant.name}的手机`}
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          <View style={[styles.statusDot, { backgroundColor: onlineNow ? uiAccents.liveDot : skin.approval }]} />
                          <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: onlineNow && isDefaultTheme ? skin.online : skin.muted, flex: 1 }}>
                            {headerStatusText}
                          </Text>
                        </View>
                      </View>
                      <Pressable
                        testID="phone-open-memo-btn"
                        accessibilityRole="button"
                        accessibilityLabel="备忘录"
                        onPress={() => { triggerCommitHaptic(reducedMotion); setMemoOpen(true); }}
                        style={({ pressed }) => [styles.paletteBtn, { backgroundColor: isDefaultTheme ? skin.surfaceSoft : skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed, 0.94)]}
                      >
                        <MaterialCommunityIcons name="notebook-edit-outline" size={16} color={skin.ink} />
                      </Pressable>
                      <Pressable
                        testID="phone-open-dressup-btn"
                        accessibilityRole="button"
                        accessibilityLabel="打开手机装扮"
                        onPress={() => { triggerCommitHaptic(reducedMotion); if (team.route) team.visit(); setActiveThreadId(null); setActiveUpdate(null); setActiveTab("dressup"); }}
                        style={({ pressed }) => [styles.paletteBtn, { backgroundColor: isDefaultTheme ? skin.surfaceSoft : skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed, 0.94)]}
                      >
                        <MaterialCommunityIcons name="palette-outline" size={16} color={skin.online} />
                        {appearance.isTryingOn ? <View style={[styles.tryDot, { backgroundColor: uiAccents.unreadBg, borderColor: uiAccents.unreadInk }]} /> : null}
                      </Pressable>
                    </View>

                    <MobileTeamSeats team={team} seats={assistants} skin={skin} select={selectSeat} inboxUnread={inboxUnread} />
                  </View>
                ) : null}

                {/* Main Body */}
                {memoOpen ? (memoGenBlocked || (currentAssistant.id !== "main" && Boolean(expectedGenerationUid) && (socialPhoneStatus === "loading" || socialPhoneStatus === "idle")) ? null : (
                  <MobilePhoneMemoTab key={`${currentAssistant.id}:${currentAssistant.generationUid ?? ""}`} assistantId={currentAssistant.id} assistantName={currentAssistant.name} generationUid={currentAssistant.generationUid} skin={skin} fetchImpl={fetchImpl} onBackToPhone={() => setMemoOpen(false)} onOpenAdvancedMemories={onOpenAdvancedMemories ? (ctx) => onOpenAdvancedMemories({ ...ctx, assistantId: ctx?.assistantId || currentAssistant.id, assistantName: ctx?.assistantName || currentAssistant.name, generationUid: currentAssistant.generationUid }) : undefined} onStatusHint={(msg) => flashHint(msg, 2000)} onRegisterBackHandler={(fn) => { childBackHandlerRef.current = fn; }} />
                )) : isTeamSubView ? (
                  <MobileTeamPane key={team.scope} team={team} seats={assistants} skin={skin} select={selectSeat}
                    partners={() => { if (currentAssistant.id === "main") openDirectorySection("partners"); else { team.visit(); setActiveAssistantId("main"); setActiveTab("partners"); } }} />
                ) : activeTab === "dressup" ? (
                  <View style={{ flex: 1 }}>
                    <View testID="phone-dressup-header" style={[styles.subTopBar, { backgroundColor: isDefaultTheme ? skin.screen : skin.surfaceSoft, borderBottomColor: skin.line, borderBottomWidth: uiAccents.borderThin }]}>
                      <Pressable testID="phone-dressup-back-btn" accessibilityRole="button" accessibilityLabel="返回消息" onPress={() => { triggerCommitHaptic(reducedMotion); if (team.route) team.visit(); setActiveTab("messages"); }} style={({ pressed }) => [styles.backPill, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }, det(pressed)]}>
                        <MaterialCommunityIcons name="arrow-left" size={14} color={skin.ink} />
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>返回消息</Text>
                      </Pressable>
                      <Text numberOfLines={1} style={{ flex: 1, textAlign: "right", fontFamily: fonts.bodyBold, fontSize: 12.5, color: skin.ink }}>{currentAssistant.name}的手机 · 装扮</Text>
                    </View>
                    <MobilePhoneSkinShowcase assistantId={currentAssistant.id} assistantName={currentAssistant.name} isDark={isDark} reducedMotion={reducedMotion} onStatusToast={(msg) => flashHint(msg, 2000)} />
                  </View>
                ) : isDirectoryActive ? (
                  <MobilePhoneDirectoryPane key={JSON.stringify([team.scope, teaIdentity?.identityId])} section={directorySection} onSelectSection={openDirectorySection} isMain={currentAssistant.id === "main"} partnersEnabled={partnersEnabled} assistantId={currentAssistant.id} assistantName={currentAssistant.name} skin={skin} isDark={isDark} reducedMotion={reducedMotion} team={team} seats={assistants} onSelectSeat={selectSeat} onSwitchToMainPartners={() => { team.visit(); setActiveAssistantId("main"); setSocialChannel(null); setInboxFilter("all"); setActiveThreadId(null); setActiveUpdate(null); setActiveTab("partners"); }} onOpenPartnerRoom={handleOpenPartnerRoomFromTab} onActivityPing={(msg) => flashHint(msg, 2200)} onRegisterBackHandler={handleRegisterBackHandler} />
                ) : activeTab === "messages" ? (
                  activeThread ? (
                    <MobilePhoneThreadPane key={activeKey}
                      thread={activeThread} messages={threadMessages}
                      history={historyFor(access)}
                      assistantName={currentAssistant.name} assistantAvatarSource={currentAssistant.id === "main" ? resolveMobileCompanionStaticPoster("color-xiaoyang", "idle") : undefined} accountDisplayName={activeAccountDisplayName}
                      skin={skin} isDefaultTheme={isDefaultTheme} isDark={isDark}
                      server={server} deviceId={deviceId} reducedMotion={reducedMotion}
                      draft={draftByThread[activeKey] ?? ""} sendingPartner={sendingPartner}
                      sendError={sendError} receiptNotice={receiptNotice}
                      takingOverBusy={takingOverBusy} composerState={activeComposerState}
                      onChangeDraft={handleChangeDraft} onSend={() => void handleSendDraft()}
                      onSetTakeover={activeRemoteExternalTarget ? (v) => void handleSetTakeover(v) : undefined}
                      onBack={() => { setActiveThreadId(null); setSendError(null); setReceiptNotice(null); useTeaHouse.getState().setActiveRoom(null); void syncSocialPhoneState(); }}
                      getCachedAttachmentUri={getCachedAttachmentUri} loadAttachmentUri={loadAttachmentUri}
                    />
                  ) : activeUpdate ? (
                    <MobilePhoneUpdateDetailPane update={activeUpdate} skin={skin} reducedMotion={reducedMotion} onBack={() => setActiveUpdate(null)} />
                  ) : (
                    <MobilePhoneInboxPane skin={skin} uiAccents={uiAccents} isDefaultTheme={isDefaultTheme} reducedMotion={reducedMotion} inboxFilter={inboxFilter} inboxFilters={inboxFilters} socialChannel={socialChannel} socialChips={socialChips} inboxEntries={inboxEntries} emptyState={emptyState} onSelectFilter={(f) => { setInboxFilter(f); if (f !== "social") setSocialChannel(null); }} onSelectSocialChannel={setSocialChannel} onEmptyAction={handleEmptyAction} onOpenUpdate={u => setActiveUpdate(u.id)} onOpenThread={handleOpenThread} renderTeamRoom={entry => <MobileTeamRoomRow key={entry.id} room={entry.room} team={team} seats={assistants} skin={skin} />} renderPartnerAvatar={(avatarId) => { const opt = resolveTeaProfileAvatarOption(avatarId); return opt ? <Image source={resolveMobileCompanionStaticPoster(opt.id, "idle")} resizeMode="cover" fadeDuration={0} style={{ width: 34, height: 34, borderRadius: 7 }} /> : null; }} customBody={inboxFilter === "updates" ? <MobilePhoneJournalTab key={JSON.stringify([team.scope, "activity"])} {...sharedJournalProps} activityOnly /> : undefined} />
                  )
                ) : activeTab === "activity" ? (
                  <MobilePhoneJournalTab key={JSON.stringify([team.scope, "activity"])} {...sharedJournalProps} activityOnly />
                ) : (
                  <MobilePhoneJournalTab key={JSON.stringify([team.scope, activeTab])} {...sharedJournalProps} activityOnly={false} />
                )}

                {!inSubView ? (
                  <View style={[styles.bottomDock, { borderTopColor: skin.line, borderTopWidth: uiAccents.borderThin, backgroundColor: isDefaultTheme ? skin.screen : skin.surfaceSoft }]}>
                    <View style={styles.dockTabsRow}>
                      {visibleBottomTabs.map((tabId) => {
                        const meta =
                          tabId === "messages"
                            ? { label: "消息", icon: "message-text-outline" as const, activeIcon: "message-text" as const, badge: unreadByChannel.all }
                            : tabId === "partners"
                              ? { label: "伙伴", icon: "account-heart-outline" as const, activeIcon: "account-heart" as const, badge: unreadByChannel.partner }
                              : tabId === "contacts"
                                ? { label: "通讯录", icon: "account-group-outline" as const, activeIcon: "account-group" as const, badge: 0 }
                                : tabId === "activity"
                                  ? { label: "动态", icon: "newspaper-variant-outline" as const, activeIcon: "newspaper-variant" as const, badge: 0 }
                                  : { label: "来源", icon: "rss" as const, activeIcon: "rss" as const, badge: 0 };
                        const isDirTab = tabId === "partners" || tabId === "contacts";
                        const active = isDirTab ? isDirectoryActive : !isDirectoryActive && activeTab === tabId;
                        return (
                          <Pressable
                            key={tabId}
                            testID={`phone-tab-${tabId}`}
                            accessibilityRole="tab"
                            accessibilityState={{ selected: active }}
                            onPress={() => {
                              triggerCommitHaptic(reducedMotion);
                              if (tabId === "contacts" || tabId === "partners") { openDirectorySection(tabId); setActiveThreadId(null); setActiveUpdate(null); return; }
                              if (team.route) team.visit();
                              setActiveTab(tabId);
                              if (tabId !== "messages") { setActiveThreadId(null); setActiveUpdate(null); }
                            }}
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
  subTopBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
  backPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 9 },
  bottomDock: { paddingTop: 6, paddingBottom: 6, paddingHorizontal: 8, gap: 5, alignItems: "center" },
  dockTabsRow: { flexDirection: "row", width: "100%", gap: 6 },
  dockBlade: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 7, borderRadius: 11, gap: 5 },
  tabSticker: { position: "absolute", top: -5, right: -11, minWidth: 16, height: 15, borderRadius: 8, borderWidth: 1, paddingHorizontal: 3.5, alignItems: "center", justifyContent: "center" },
  tabStickerText: { fontSize: 8.5, fontFamily: fonts.monoBold },
  homeIndicator: { width: 76, height: 3.5, borderRadius: 2, opacity: 0.32 },
});
