import { createCopyFeedback } from "../../lib/copyFeedback";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text as PaperText } from "react-native-paper";
import { resolvePlatformTextSelectable } from "../../lib/mobileRenderStability";
function Text({ selectable, ...rest }: ComponentProps<typeof PaperText>) {
  return <PaperText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { appendBotRoomMention, botRoomTurnTarget, BOT_ROOM_REQUEST_CANCELLED, resolveBotLinkedSpaces } from "@herdr-pocket/protocol";
import type { Href } from "expo-router";
import { mobileRouter as router } from "../../lib/routerReadiness";
import {
  EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES,
  deleteMobileBotRoom,
  isMobileBotRoomStopped,
  loadMobileBotRoomMessages,
  resolveMobileBotRoomSenderName,
  sendMobileBotRoomMessage,
  startMobileBotRoomMessageSync,
  stopMobileBotRoom,
  subscribeOpenMobileBotRoom,
  useMobileBotCollaboration,
  useMobileBotRoomLive,
  type BotRoomLiveReply,
  type BotRoomMessage,
  type BotRoomRecord,
  type BotRoomReplyMode,
} from "../../lib/mobileBotCollaborationClient";
import * as assistantConfigMod from "../../lib/assistantConfig";
import {
  buildMobileModelSwitchChoices,
  classifyMobileReplyOutcome,
  findRetrySourceForBotRoomMessage,
  projectAscendingWithDateDividers,
  retryMobileBotRoomMessage,
  switchModelAndRetryBotRoomMessage,
  type BotRoomRetrySource,
  type MobileModelSwitchChoice,
} from "../../lib/mobileChatRecoveryAndDate";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { useSettings } from "../../lib/store";
import { mobileRoomDraftRequestId } from "../../lib/mobilePhoneTeamRequest";
import { MobileCollabBotLinkedSpaceChips, buildMobileLinkedSpaceSettingsPatch } from "../MobileCollabBotSpacePicker";
import { MobileDateDivider, MobileFailedReplyCard, MobileSwitchModelRetrySheet } from "../MobileChatRecoveryElements";
import { PocketBreathingWaitDots, PocketMobileComposerShell } from "../PocketMobileComposerShell";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { fonts, radius, space, type Palette } from "../../theme/tokens";

function useRoomReducedMotionFlag(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let alive = true;
    ReactNative.AccessibilityInfo?.isReduceMotionEnabled?.().then((v) => { if (alive) setReduced(Boolean(v)); }).catch(() => {});
    const sub = ReactNative.AccessibilityInfo?.addEventListener?.("reduceMotionChanged", (v) => setReduced(Boolean(v)));
    return () => { alive = false; sub?.remove?.(); };
  }, []);
  return reduced;
}

function roomClock(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const EMPTY_ROOM_MESSAGES: readonly BotRoomMessage[] = [];

const LIVE_PHASE_LABELS: Record<BotRoomLiveReply["phase"], string> = {
  thinking: "正在思考…",
  reading_project: "正在查看项目状态…",
  responding: "正在整理回复…",
};

const REPLY_MODE_LABELS: Record<BotRoomReplyMode, string> = {
  lead: "主理人回复",
  mentions: "点名回复",
  all: "全员回复",
};

export const ExperimentalActiveRoomView = memo(function ExperimentalActiveRoomView({
  palette: p,
  assistantName,
  activeRoom,
  focused,
  padLeft,
  scale,
  composerBottomMargin,
  maxComposerInputHeight,
  renderKeyboardAvoiding,
  renderMarkdown,
  onError,
}: {
  palette: Palette;
  assistantName: string;
  activeRoom: BotRoomRecord;
  /** Re-evaluate the store's draft key even when only the pairing changes behind memo(). */
  pairingScope?: string;
  focused: boolean;
  padLeft: number;
  scale: number;
  composerBottomMargin: number;
  maxComposerInputHeight: number;
  renderKeyboardAvoiding?: (children: ReactNode) => ReactNode;
  renderMarkdown?: (text: string) => ReactNode;
  onError: (msg: string) => void;
}) {
  const activeRoomMessages = useMobileBotCollaboration((s) => s.messagesByRoom[activeRoom.roomId] ?? EMPTY_ROOM_MESSAGES);
  const { keyboardOpen: roomKbOpen, keyboardHeight: roomKbHeight } = useKeyboardState();
  const reducedMotion = useRoomReducedMotionFlag();
  const activeLiveReplies = useMobileBotRoomLive((s) => s.byRoom[activeRoom.roomId] ?? EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES);
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const assistantConfig = assistantConfigMod.useAssistantConfig((s) => s.config);
  const roomBots = useMemo(() => (projectOverview?.projects ?? []).map((e) => e.bot), [projectOverview]);
  const directBot = activeRoom.kind === "direct" && activeRoom.directBotId
    ? roomBots.find((b) => b.projectId === activeRoom.directBotId) ?? null : null;
  const directLinkedSpaces = useMemo(() => resolveBotLinkedSpaces(directBot), [directBot]);
  const groupMembers = activeRoom.kind === "direct" || activeRoom.directBotId ? [] :
    roomBots.filter(bot => activeRoom.memberBotIds.includes(bot.projectId));
  const activeRoomStopped = useMemo(() => isMobileBotRoomStopped(activeRoom), [activeRoom]);

  const key = useMobileBotCollaboration(s => s.roomDraftKey?.(activeRoom));
  const removing = useMobileBotCollaboration(s => !!s.roomDeletes?.[key]);
  const sendingThisRoom = useMobileBotCollaboration(s => !!s.roomSends?.[key] || s.sendingRoomId === activeRoom.roomId);
  const flight = useMobileBotCollaboration(s => s.roomSends?.[key]);
  const visit = useMobileBotCollaboration(s => s.roomVisit?.());
  const draft = useMobileBotCollaboration(s => s.roomDrafts?.[key]);
  const roomDraft = draft?.text ?? "";
  const current = useCallback((duringRemoval = false) => {
    const state = useMobileBotCollaboration.getState();
    const room = state.rooms.find(r => r.roomId === state.activeRoomId);
    return !!room && !!key && state.roomVisit() === visit && state.roomDraftKey(room) === key &&
      (duringRemoval || !state.roomDeletes?.[key]);
  }, [key, visit]);
  const [confirmRemoval, setConfirmRemoval] = useState<string>();
  const stopping = useRef(false);
  const label = activeRoom.name + (activeRoom.kind === "direct" ? " · " + (activeRoom.topicName || "默认对话") : "");
  const removalKey = (room: BotRoomRecord) => JSON.stringify([key, visit, room.name, room.topicName,
    useMobileBotCollaboration.getState().roomRoster(room)]);
  const target = removalKey(activeRoom);
  useEffect(() => { setConfirmRemoval(undefined); }, [target, focused]);
  const sameOwner = () => {
    const state = useMobileBotCollaboration.getState();
    const room = state.rooms.find(r => r.roomId === activeRoom.roomId);
    return !!room && state.roomDraftKey(room) === key && removalKey(room) === target;
  };
  const stop = async () => {
    const live = () => current() && useMobileBotCollaboration.getState().roomSends?.[key] === flight;
    if (!live() || stopping.current || flight?.terminal || (!sendingThisRoom && !activeRoom.busy) || (activeRoomStopped && !flight?.requestId)) return;
    stopping.current = true;
    try {
      await stopMobileBotRoom(activeRoom.roomId, {
        turn: flight?.requestId || activeRoom.busy ? botRoomTurnTarget(activeRoom, flight?.requestId) : undefined,
        beforeSend: live,
        onResult: terminal => {
          if (!flight) return;
          useMobileBotCollaboration.setState(s => {
            if (s.roomSends[key] !== flight) return s;
            const next = { roomSends: { ...s.roomSends, [key]: { ...flight, terminal } } };
            const sent = s.roomDrafts[key];
            return terminal === "prevented" && sent && sent === flight.draft
              ? { ...next, roomDrafts: { ...s.roomDrafts, [key]: { ...sent, cancelled: true } } } : next;
          });
        },
      });
    } catch (err) {
      if (current()) onError((err as Error).message || "停止失败");
    } finally { stopping.current = false; }
  };
  const remove = async () => {
    const authorized = () => focused && current(true) && sameOwner();
    setConfirmRemoval(undefined);
    if (confirmRemoval !== target || !authorized() || !current() || sendingThisRoom) return;
    try { await deleteMobileBotRoom(activeRoom.roomId, { beforeSend: authorized, sameOwner }); }
    catch (err) { if (authorized()) onError((err as Error).message || "删除失败，请稍后重试"); }
  };
  const [retryingMsgId, setRetryingMsgId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<{ msgId: string; source: BotRoomRetrySource; key: string } | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const copyFeedback = useMemo(() => createCopyFeedback(setCopiedMsgId), []);
  const activeKeyRef = useRef(key);
  activeKeyRef.current = key;
  useEffect(() => {
    setRetryingMsgId(null);
    setCopiedMsgId(null);
    setSwitchTarget(null);
    setLoadingModels(false);
    setSwitchingModel(false);
    return copyFeedback.cancel;
  }, [key, copyFeedback]);
  useEffect(() => (focused && activeRoom.roomId ? subscribeOpenMobileBotRoom(activeRoom.roomId) : undefined), [focused, activeRoom.roomId]);

  useEffect(() => {
    if (focused && activeRoom.roomId) void loadMobileBotRoomMessages(activeRoom.roomId);
  }, [focused, activeRoom.roomId]);

  useEffect(() => {
    if (!focused || !activeRoom.roomId || activeRoomStopped || (!activeRoom.busy && !sendingThisRoom)) return undefined;
    return startMobileBotRoomMessageSync(activeRoom.roomId);
  }, [focused, activeRoom.roomId, activeRoom.busy, activeRoom.sequence, activeRoomStopped, sendingThisRoom]);

  const handleRoomDraftChange = useCallback((text: string) => {
    if (!current()) return;
    useMobileBotCollaboration.setState(s => s.roomDrafts[key]?.text === text ? s :
      { roomDrafts: { ...s.roomDrafts, [key]: { text, roster: s.roomRoster(activeRoom) } } });
  }, [activeRoom, current, key]);

  const applyRetryResult = useCallback((res: Awaited<ReturnType<typeof retryMobileBotRoomMessage>>) => {
    if (res.ok || !current()) return;
    if ("legacyUnsupported" in res && res.legacyUnsupported && res.fallbackPrompt &&
        !draft?.text.trim() && useMobileBotCollaboration.getState().roomDrafts[key] === draft) {
      handleRoomDraftChange(res.fallbackPrompt);
    }
    if (!("deduplicated" in res && res.deduplicated)) onError(res.message);
  }, [current, draft, key, handleRoomDraftChange, onError]);

  const handleInPlaceRetry = useCallback(async (msg: BotRoomMessage, source: BotRoomRetrySource | null) => {
    const msgKey = msg.messageId || msg.id;
    if (!source) {
      onError("未找到对应的原提问，请重新发送");
      return;
    }
    const originRoomId = activeRoom.roomId;
    const originKey = key;
    if (!current()) return;
    setRetryingMsgId(msgKey);
    try {
      const res = await retryMobileBotRoomMessage(originRoomId, {
        messageId: source.userMessageId,
        runId: source.runId,
        fallbackPrompt: source.promptText,
      });
      if (activeKeyRef.current === originKey && current()) applyRetryResult(res);
    } finally {
      if (activeKeyRef.current === originKey) setRetryingMsgId((cur) => (cur === msgKey ? null : cur));
    }
  }, [activeRoom.roomId, applyRetryResult, current, key, onError]);

  const handleOpenSwitchModel = useCallback((msg: BotRoomMessage, source: BotRoomRetrySource | null) => {
    if (!source) {
      onError("未找到对应的原提问，请重新发送");
      return;
    }
    if (!current()) return;
    const originKey = key;
    setSwitchTarget({ msgId: msg.messageId || msg.id, source, key: originKey });
    if (!assistantConfigMod.useAssistantConfig.getState?.()?.config && assistantConfigMod.loadConfig) {
      setLoadingModels(true);
      void assistantConfigMod.loadConfig().finally(() => {
        if (activeKeyRef.current === originKey) setLoadingModels(false);
      });
    }
  }, [current, key, onError]);

  const modelChoices = useMemo(() => {
    const roomChatModel = (activeRoom as BotRoomRecord & { chatModel?: { executionMode?: "follow_main" | "cloud" | "acp"; providerId?: string; model?: string } }).chatModel;
    return buildMobileModelSwitchChoices(assistantConfig, {
      includeFollowMain: activeRoom.kind === "direct" && Boolean(activeRoom.directBotId),
      currentMode: roomChatModel?.executionMode,
      currentProviderId: roomChatModel?.providerId,
      currentModel: roomChatModel?.model ?? assistantConfig?.models?.[0]?.model,
    });
  }, [activeRoom, assistantConfig]);

  const handleSelectModelAndRetry = useCallback(async (choice: MobileModelSwitchChoice) => {
    if (!switchTarget || switchTarget.key !== key || !current()) return;
    const { msgId, source, key: originKey } = switchTarget;
    setSwitchingModel(true);
    setRetryingMsgId(msgId);
    try {
      const res = await switchModelAndRetryBotRoomMessage(activeRoom, choice, {
        messageId: source.userMessageId,
        runId: source.runId,
        fallbackPrompt: source.promptText,
        configModels: assistantConfig?.models,
      });
      if (activeKeyRef.current === originKey && current()) {
        setSwitchTarget(null);
        applyRetryResult(res);
      }
    } catch (err) {
      if (activeKeyRef.current === originKey && current()) onError((err as Error).message || "换模型重试失败");
    } finally {
      if (activeKeyRef.current === originKey) {
        setSwitchingModel(false);
        setRetryingMsgId((cur) => (cur === msgId ? null : cur));
      }
    }
  }, [activeRoom, applyRetryResult, assistantConfig?.models, current, key, onError, switchTarget]);

  const handleCopyFailedText = useCallback((msgId: string, text: string) => {
    if (!text) return;
    void copyFeedback.copy(
      msgId,
      async () => {
        const clipboard = await import("expo-clipboard");
        return current() && clipboard.setStringAsync(text);
      },
      current,
      () => onError("复制失败，请重试"),
    );
  }, [copyFeedback, current, onError]);

  const timelineEntries = useMemo(
    () => projectAscendingWithDateDividers(activeRoomMessages, (m) => m.ts || m.createdAt),
    [activeRoomMessages],
  );

  const handleSendRoom = async () => {
    const state = useMobileBotCollaboration.getState();
    const targetRoomId = activeRoom.roomId;
    if (!focused || !draft?.text.trim() || !current() || state.roomDrafts[key] !== draft ||
        state.roomSends[key] || state.sendingRoomId === targetRoomId) return;
    if (draft.roster !== state.roomRoster(activeRoom)) {
      onError("群成员已变更，草稿已保留。请确认后编辑或重新点选。");
      return;
    }
    try {
      await sendMobileBotRoomMessage(targetRoomId, draft.text, {
        requireActiveRoom: true, roomDraftKey: key, visit, requestId: mobileRoomDraftRequestId(targetRoomId, draft),
      });
      // Only the exact revision that initiated this send can be consumed.
      useMobileBotCollaboration.setState(s => {
        if (s.roomDrafts[key] !== draft) return s;
        const roomDrafts = { ...s.roomDrafts };
        delete roomDrafts[key];
        return { roomDrafts };
      });
    } catch (err) {
      if ((err as Error).message === BOT_ROOM_REQUEST_CANCELLED) {
        useMobileBotCollaboration.setState(s => s.roomDrafts[key] !== draft ? s :
          { roomDrafts: { ...s.roomDrafts, [key]: { ...draft, cancelled: true } } });
      } else if (current()) onError((err as Error).message || "发送失败");
    }
  };

  const body = (
    <>
      <View style={[styles.roomBanner, { paddingHorizontal: padLeft, backgroundColor: p.surface2, borderBottomColor: p.divider }]}>
        <Pressable
          testID="experimental-room-back-main-btn"
          accessibilityRole="button"
          accessibilityLabel={`返回 ${assistantName} 主对话`}
          onPress={() => useMobileBotCollaboration.getState().setActiveRoomId(null)}
          style={({ pressed }) => [styles.bannerActionBtn, { backgroundColor: pressed ? p.surface3 : "transparent" }]}
        >
          <MaterialCommunityIcons name="arrow-left" size={16} color={p.accentText} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>返回 {assistantName} 主对话</Text>
        </Pressable>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {activeRoomStopped ? (
            <Text testID="experimental-room-stopped-badge" style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.warn, paddingHorizontal: 6 }}>
              已停止{activeRoom.stoppedThroughSequence ? ` #${activeRoom.stoppedThroughSequence}` : ""}
            </Text>
          ) : activeRoom.busy && !sendingThisRoom && !removing ? (
            <Pressable testID="experimental-room-stop-btn" accessibilityRole="button" accessibilityLabel="停止房间回复" onPress={stop} style={styles.bannerActionBtn}>
              <Text style={{ fontSize: 12, color: p.muted }}>停止</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" disabled={removing || sendingThisRoom} testID="experimental-room-delete"
            style={styles.bannerActionBtn}
            onPress={() => { if (!sendingThisRoom && current() && sameOwner()) setConfirmRemoval(target); }}>
            <Text style={{ fontSize: 12, color: removing || sendingThisRoom ? p.muted : p.error }}>
              {removing ? "正在删除…" : activeRoom.kind === "direct" ? "删除私聊" : "删除房间"}
            </Text>
          </Pressable>
        </View>
      </View>
      {directLinkedSpaces.length > 0 ? (
        <View style={{ paddingHorizontal: padLeft, paddingVertical: 6, backgroundColor: p.surface2, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: p.divider }}>
          <MobileCollabBotLinkedSpaceChips
            compact
            palette={p}
            spaces={directLinkedSpaces}
            onPressSpace={(sp) => {
              const st = useSettings.getState();
              st.set(buildMobileLinkedSpaceSettingsPatch(sp, st.hostFilter));
              router.navigate("/(tabs)/agents");
            }}
          />
        </View>
      ) : null}
      {confirmRemoval === target && focused && !removing ? (
        <View style={{ paddingHorizontal: padLeft, paddingVertical: 8, backgroundColor: p.surface2, gap: 6 }}>
          <Text accessibilityRole="alert" style={{ color: p.ink }}>
            确认删除「{label}」？该会话的全部记录和草稿将被删除，无法恢复。其他会话不受影响。
          </Text>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable accessibilityRole="button" testID="experimental-room-cancel-delete" style={styles.member} onPress={() => setConfirmRemoval(undefined)}>
              <Text style={{ color: p.muted }}>取消</Text>
            </Pressable>
            <Pressable accessibilityRole="button" testID="experimental-room-confirm-delete" style={styles.member} onPress={() => void remove()}>
              <Text style={{ color: p.error }}>确认删除</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      <ScrollView
        style={{ flex: 1 }}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: padLeft, gap: space.md, paddingBottom: space.lg }}
      >
        {activeRoom.hasMoreMessages && activeRoom.nextBeforeSequence ? (
          <Pressable onPress={() => void loadMobileBotRoomMessages(activeRoom.roomId, { beforeSequence: activeRoom.nextBeforeSequence })} style={{ alignSelf: "center", paddingHorizontal: 12, paddingVertical: 5 }}>
            <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.accentText }}>加载更早消息</Text>
          </Pressable>
        ) : null}
        {activeRoomMessages.length === 0 ? (
          <Text style={{ textAlign: "center", color: p.muted, fontSize: 13.5, paddingVertical: space.xl }}>
            {activeRoom.kind === "direct" ? `和${directBot?.name ?? activeRoom.name}开始对话` : `房间助理将按「${REPLY_MODE_LABELS[activeRoom.replyMode]}」协作回复。`}
          </Text>
        ) : timelineEntries.map((entry, entryIdx) => {
          if (entry.kind === "date_divider") {
            return <MobileDateDivider key={entry.key} label={entry.label} palette={p} testID={`experimental-room-date-${entry.dayKey}`} />;
          }
          const m = entry.item;
          const msgKey = m.messageId || m.id;
          const isUser = m.role === "user";
          const senderLabel = resolveMobileBotRoomSenderName(m, roomBots);
          const prevEntry = entryIdx > 0 ? timelineEntries[entryIdx - 1] : null;
          const prev = prevEntry && prevEntry.kind === "item" ? prevEntry.item : null;
          const isMultiBot = activeRoom.memberBotIds.length > 1;
          const showSpeaker = !isUser && (m.role === "system" || (isMultiBot && (!prev || prev.role !== m.role || resolveMobileBotRoomSenderName(prev, roomBots) !== senderLabel)));
          const isStopBoundary = Boolean(activeRoom.stoppedThroughSequence && m.sequence && m.sequence === activeRoom.stoppedThroughSequence);
          const timeText = roomClock(m.ts || m.createdAt);
          if (isUser) {
            return (
              <View key={msgKey} style={{ alignSelf: "flex-end", maxWidth: "78%", alignItems: "flex-end", gap: 3 }}>
                <View style={[styles.roomUserBubble, { alignSelf: "auto", maxWidth: "100%", backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }]}>
                  <Text selectable style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>{m.text}</Text>
                </View>
                {timeText ? <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono, paddingHorizontal: 2 }}>{timeText}</Text> : null}
              </View>
            );
          }
          const outcome = classifyMobileReplyOutcome({
            role: m.role,
            text: m.text,
            runStatus: m.runStatus,
            failureCode: m.failureCode,
            failureReason: m.failureReason,
          });
          if (outcome.kind !== "ok") {
            const isDirectRoom = activeRoom.kind === "direct" && Boolean(activeRoom.directBotId);
            const source = isDirectRoom ? findRetrySourceForBotRoomMessage(activeRoomMessages, m) : null;
            return (
              <View key={msgKey} style={styles.roomFramelessReply}>
                {showSpeaker ? (
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: m.role === "system" ? p.muted : p.accentText }}>{senderLabel}</Text>
                ) : null}
                <MobileFailedReplyCard
                  outcome={outcome}
                  palette={p}
                  scale={scale}
                  timeLabel={timeText}
                  retrying={retryingMsgId === msgKey}
                  canRetry={Boolean(isDirectRoom && source)}
                  canSwitchModel={Boolean(isDirectRoom && source)}
                  copied={copiedMsgId === msgKey}
                  onRetry={() => void handleInPlaceRetry(m, source)}
                  onSwitchModelRetry={() => handleOpenSwitchModel(m, source)}
                  onCopy={() => handleCopyFailedText(msgKey, outcome.detail)}
                  testIDPrefix={`experimental-room-failed-${msgKey}`}
                />
              </View>
            );
          }
          return (
            <View key={msgKey} style={styles.roomFramelessReply}>
              {showSpeaker ? (
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: m.role === "system" ? p.muted : p.accentText }}>{senderLabel}</Text>
              ) : null}
              {m.role === "bot" && m.step === "read_project_progress" ? (
                <Text testID={`experimental-room-step-${msgKey}`} style={{ color: p.muted, fontSize: 12 }}>
                  已查阅项目进度
                </Text>
              ) : null}
              {renderMarkdown ? renderMarkdown(m.text) : (
                <Text selectable style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>{m.text}</Text>
              )}
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                {timeText ? <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{timeText}</Text> : null}
                {isStopBoundary ? <Text style={{ fontSize: 11, color: p.warn }}>已停于此</Text> : null}
              </View>
            </View>
          );
        })}
        {activeLiveReplies.map((live) => {
          const senderLabel = resolveMobileBotRoomSenderName({ role: "bot", botId: live.botId }, roomBots);
          const isGroup = activeRoom.memberBotIds.length > 1;
          const hasRealText = live.phase === "responding" && typeof live.text === "string" && live.text.length > 0;
          const phaseLabel = LIVE_PHASE_LABELS[live.phase] ?? LIVE_PHASE_LABELS.thinking;
          if (!hasRealText) {
            return (
              <View key={`live:${live.roomId}:${live.runId}`} testID={`experimental-room-live-${live.runId}`} style={[styles.roomFramelessReply, { flexDirection: "row", alignItems: "center", gap: 8 }]}>
                <PocketBreathingWaitDots color={p.accentText} active reducedMotion={reducedMotion} />
                <Text style={{ fontSize: 13.5, color: p.muted }}>{isGroup ? `${senderLabel} · ${phaseLabel}` : phaseLabel}</Text>
              </View>
            );
          }
          return (
            <View key={`live:${live.roomId}:${live.runId}`} testID={`experimental-room-live-${live.runId}`} style={styles.roomFramelessReply}>
              {isGroup ? <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>{senderLabel}</Text> : null}
              <Text selectable testID={`experimental-room-live-text-${live.runId}`} style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>{live.text}</Text>
              <Text style={{ fontSize: 11.5, color: p.faint }}>{live.truncated ? "预览，完成后显示全文" : "实时预览"}</Text>
            </View>
          );
        })}
      </ScrollView>
      {draft?.cancelled && !sendingThisRoom && <Text accessibilityLiveRegion="polite" style={{ color: p.muted, paddingHorizontal: padLeft }}>{BOT_ROOM_REQUEST_CANCELLED}</Text>}
      {groupMembers.length > 0 && !removing ? (
        <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: padLeft, gap: 8, paddingBottom: 6 }}>
          {groupMembers.map(bot => (
            <Pressable key={bot.projectId} testID={`experimental-room-mention-${bot.projectId}`}
              accessibilityRole="button" accessibilityLabel={`点名${bot.name} · ${bot.projectId}`}
              style={[styles.member, { backgroundColor: p.surface2 }]}
              onPress={() => handleRoomDraftChange(appendBotRoomMention(roomDraft, bot.projectId))}>
              <Text style={{ color: p.ink }}>@{bot.name}</Text>
              <Text style={{ fontSize: 12, color: p.muted }}>{bot.projectId}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      <PocketMobileComposerShell
        keyboardOpen={roomKbOpen}
        keyboardHeight={roomKbHeight}
        swipeToDismiss
        palette={p}
        reducedMotion={reducedMotion}
        progressLabel={activeRoom.busy && !activeRoomStopped && activeLiveReplies.length === 0 ? "协作助理正在处理…" : null}
      >
        <View style={[styles.roomComposer, { marginHorizontal: padLeft, marginBottom: composerBottomMargin, backgroundColor: p.surface, borderColor: p.divider }]}>
          <TextInput
            testID="experimental-room-input"
            editable={!removing}
            value={roomDraft}
            onChangeText={handleRoomDraftChange}
            multiline
            blurOnSubmit={false}
            placeholder={`在「${activeRoom.name}」发消息…`}
            placeholderTextColor={p.faint}
            style={{ flex: 1, minWidth: 0, color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale, maxHeight: Math.min(maxComposerInputHeight, Math.round(24 * scale * 6)), paddingVertical: 6 }}
          />
          {removing || flight?.terminal ? <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontSize: 12 }}>
            {removing ? "删除中，暂不可编辑" : "等待消息确认…"}
          </Text> : sendingThisRoom ? (
            <Pressable testID="experimental-room-composer-stop-btn" accessibilityRole="button" accessibilityLabel="停止房间回复" hitSlop={4} onPress={stop} style={[styles.sendCircle, { backgroundColor: p.errorContainer }]}>
              <MaterialCommunityIcons name="stop" size={16} color={p.error} />
            </Pressable>
          ) : (
            <Pressable testID="experimental-room-send-btn" accessibilityRole="button" accessibilityLabel="发送到协作房间" hitSlop={4} disabled={!roomDraft.trim()} onPress={() => void handleSendRoom()} style={[styles.sendCircle, { backgroundColor: roomDraft.trim() ? p.primary : p.surface3 }]}>
              <MaterialCommunityIcons name="arrow-up" size={19} color={roomDraft.trim() ? p.onPrimary : p.faint} />
            </Pressable>
          )}
        </View>
      </PocketMobileComposerShell>
      <MobileSwitchModelRetrySheet
        visible={switchTarget?.key === key}
        palette={p}
        choices={modelChoices}
        loading={loadingModels}
        submitting={switchingModel}
        onSelect={(choice) => void handleSelectModelAndRetry(choice)}
        onOpenSettings={() => { setSwitchTarget(null); router.push("/assistant-config/models" as Href); }}
        onDismiss={() => setSwitchTarget(null)}
      />
    </>
  );
  return renderKeyboardAvoiding ? renderKeyboardAvoiding(body) : <View style={{ flex: 1 }}>{body}</View>;
});

const styles = StyleSheet.create({
  member: { flexDirection: "row", gap: 6, alignItems: "center", minHeight: 44, paddingHorizontal: 10, borderRadius: 14 },
  bannerActionBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, minHeight: 44, paddingHorizontal: 8, borderRadius: radius.sm },
  roomBanner: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth },
  roomUserBubble: { alignSelf: "flex-end", maxWidth: "78%", borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 14, paddingVertical: 9 },
  roomFramelessReply: { alignSelf: "stretch", paddingHorizontal: 2, gap: 4 },
  roomComposer: { flexDirection: "row", alignItems: "flex-end", gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.xl, borderWidth: 1 },
  sendCircle: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
});
