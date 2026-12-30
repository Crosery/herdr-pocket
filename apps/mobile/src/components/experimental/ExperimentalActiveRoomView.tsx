import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text as PaperText } from "react-native-paper";
import { resolvePlatformTextSelectable } from "../../lib/mobileRenderStability";
function Text({ selectable, ...rest }: ComponentProps<typeof PaperText>) {
  return <PaperText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}
import { MaterialCommunityIcons } from "@expo/vector-icons";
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
  canSafelyPrefillMobileRoomDraft,
  classifyMobileReplyOutcome,
  findRetrySourceForBotRoomMessage,
  projectAscendingWithDateDividers,
  recordMobileRoomDraftText,
  retryMobileBotRoomMessage,
  switchModelAndRetryBotRoomMessage,
  type BotRoomRetrySource,
  type MobileModelSwitchChoice,
} from "../../lib/mobileChatRecoveryAndDate";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { MobileDateDivider, MobileFailedReplyCard, MobileSwitchModelRetrySheet } from "../MobileChatRecoveryElements";
import { fonts, radius, space, type Palette } from "../../theme/tokens";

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
  const activeLiveReplies = useMobileBotRoomLive((s) => s.byRoom[activeRoom.roomId] ?? EMPTY_MOBILE_BOT_ROOM_LIVE_REPLIES);
  const sendingThisRoom = useMobileBotCollaboration((s) => s.sendingRoomId === activeRoom.roomId);
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const assistantConfig = assistantConfigMod.useAssistantConfig((s) => s.config);
  const roomBots = useMemo(() => (projectOverview?.projects ?? []).map((e) => e.bot), [projectOverview]);
  const activeRoomStopped = useMemo(() => isMobileBotRoomStopped(activeRoom), [activeRoom]);

  const [roomDraft, setRoomDraft] = useState("");
  const [retryingMsgId, setRetryingMsgId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<{ msgId: string; source: BotRoomRetrySource } | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const roomDraftVersionRef = useRef(0);
  const activeRoomIdRef = useRef<string | null>(activeRoom.roomId);
  if (activeRoomIdRef.current !== activeRoom.roomId) {
    activeRoomIdRef.current = activeRoom.roomId;
    roomDraftVersionRef.current += 1;
    recordMobileRoomDraftText(roomDraftVersionRef, "");
  }

  useEffect(() => (focused && activeRoom.roomId ? subscribeOpenMobileBotRoom(activeRoom.roomId) : undefined), [focused, activeRoom.roomId]);

  useEffect(() => {
    if (focused && activeRoom.roomId) void loadMobileBotRoomMessages(activeRoom.roomId);
  }, [focused, activeRoom.roomId]);

  useEffect(() => {
    if (!focused || !activeRoom.roomId || activeRoomStopped || (!activeRoom.busy && !sendingThisRoom)) return undefined;
    return startMobileBotRoomMessageSync(activeRoom.roomId);
  }, [focused, activeRoom.roomId, activeRoom.busy, activeRoom.sequence, activeRoomStopped, sendingThisRoom]);

  const handleRoomDraftChange = (next: string) => {
    roomDraftVersionRef.current += 1;
    recordMobileRoomDraftText(roomDraftVersionRef, next);
    setRoomDraft(next);
  };

  const applyRetryResult = useCallback(
    (
      res: Awaited<ReturnType<typeof retryMobileBotRoomMessage>>,
      ctx?: { originRoomId: string; originVersion: number },
    ) => {
      if (res.ok) return;
      if ("legacyUnsupported" in res && res.legacyUnsupported) {
        const canPrefill =
          Boolean(res.fallbackPrompt) &&
          (!ctx ||
            canSafelyPrefillMobileRoomDraft({
              versionRef: roomDraftVersionRef,
              activeRoomIdRef,
              originRoomId: ctx.originRoomId,
              originVersion: ctx.originVersion,
            }));
        if (canPrefill && res.fallbackPrompt) {
          roomDraftVersionRef.current += 1;
          recordMobileRoomDraftText(roomDraftVersionRef, res.fallbackPrompt);
          setRoomDraft(res.fallbackPrompt);
        }
        onError(res.message);
        return;
      }
      if (!("deduplicated" in res && res.deduplicated)) {
        onError(res.message);
      }
    },
    [onError],
  );

  const handleInPlaceRetry = useCallback(async (msg: BotRoomMessage, source: BotRoomRetrySource | null) => {
    const msgKey = msg.messageId || msg.id;
    if (!source) {
      onError("未找到对应的原提问，请重新发送");
      return;
    }
    const originRoomId = activeRoom.roomId;
    const originVersion = roomDraftVersionRef.current;
    setRetryingMsgId(msgKey);
    try {
      const res = await retryMobileBotRoomMessage(originRoomId, {
        messageId: source.userMessageId,
        runId: source.runId,
        fallbackPrompt: source.promptText,
      });
      applyRetryResult(res, { originRoomId, originVersion });
    } finally {
      setRetryingMsgId((cur) => (cur === msgKey ? null : cur));
    }
  }, [activeRoom.roomId, applyRetryResult, onError]);

  const handleOpenSwitchModel = useCallback((msg: BotRoomMessage, source: BotRoomRetrySource | null) => {
    if (!source) {
      onError("未找到对应的原提问，请重新发送");
      return;
    }
    setSwitchTarget({ msgId: msg.messageId || msg.id, source });
    if (!assistantConfigMod.useAssistantConfig.getState?.()?.config && assistantConfigMod.loadConfig) {
      setLoadingModels(true);
      void assistantConfigMod.loadConfig().finally(() => setLoadingModels(false));
    }
  }, [onError]);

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
    if (!switchTarget) return;
    const { msgId, source } = switchTarget;
    const originRoomId = activeRoom.roomId;
    const originVersion = roomDraftVersionRef.current;
    setSwitchingModel(true);
    setRetryingMsgId(msgId);
    try {
      const res = await switchModelAndRetryBotRoomMessage(activeRoom, choice, {
        messageId: source.userMessageId,
        runId: source.runId,
        fallbackPrompt: source.promptText,
        configModels: assistantConfig?.models,
      });
      setSwitchTarget(null);
      applyRetryResult(res, { originRoomId, originVersion });
    } catch (err) {
      onError((err as Error).message || "换模型重试失败");
    } finally {
      setSwitchingModel(false);
      setRetryingMsgId((cur) => (cur === msgId ? null : cur));
    }
  }, [activeRoom, applyRetryResult, assistantConfig?.models, onError, switchTarget]);

  const handleCopyFailedText = useCallback((msgId: string, text: string) => {
    if (!text) return;
    void import("expo-clipboard")
      .then((clip) => clip.setStringAsync?.(text))
      .catch(() => {});
    setCopiedMsgId(msgId);
    setTimeout(() => setCopiedMsgId((cur) => (cur === msgId ? null : cur)), 1500);
  }, []);

  const timelineEntries = useMemo(
    () => projectAscendingWithDateDividers(activeRoomMessages, (m) => m.ts || m.createdAt),
    [activeRoomMessages],
  );

  const handleSendRoom = async () => {
    if (!roomDraft.trim()) return;
    const targetRoomId = activeRoom.roomId;
    const text = roomDraft.trim();
    const sendVersion = ++roomDraftVersionRef.current;
    recordMobileRoomDraftText(roomDraftVersionRef, "");
    setRoomDraft("");
    try {
      await sendMobileBotRoomMessage(targetRoomId, text);
    } catch (err) {
      if (activeRoomIdRef.current === targetRoomId && roomDraftVersionRef.current === sendVersion) {
        roomDraftVersionRef.current += 1;
        recordMobileRoomDraftText(roomDraftVersionRef, text);
        setRoomDraft(text);
      }
      onError((err as Error).message || "发送失败");
    }
  };

  const body = (
    <>
      <View style={[styles.roomBanner, { paddingHorizontal: padLeft, backgroundColor: p.surface2, borderBottomColor: p.divider }]}>
        <Pressable onPress={() => useMobileBotCollaboration.getState().setActiveRoomId(null)} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <MaterialCommunityIcons name="arrow-left" size={16} color={p.accentText} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.accentText }}>返回 {assistantName} 主对话</Text>
        </Pressable>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {activeRoomStopped ? (
            <Text testID="experimental-room-stopped-badge" style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.warn }}>
              已停止{activeRoom.stoppedThroughSequence ? ` #${activeRoom.stoppedThroughSequence}` : ""}
            </Text>
          ) : (
            <Pressable accessibilityRole="button" accessibilityLabel="停止房间回复" onPress={() => void stopMobileBotRoom(activeRoom.roomId).catch((e) => onError((e as Error).message))}>
              <Text style={{ fontSize: 12, color: p.muted }}>停止</Text>
            </Pressable>
          )}
          <Pressable onPress={() => void deleteMobileBotRoom(activeRoom.roomId).catch((e) => onError((e as Error).message))}>
            <Text style={{ fontSize: 12, color: p.error }}>删除房间</Text>
          </Pressable>
        </View>
      </View>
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
            房间助理将按「{REPLY_MODE_LABELS[activeRoom.replyMode]}」协作回复。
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
                <ActivityIndicator size="small" color={p.muted} />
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
      <View style={[styles.roomComposer, { marginHorizontal: padLeft, marginBottom: composerBottomMargin, backgroundColor: p.surface, borderColor: p.divider }]}>
        <TextInput
          testID="experimental-room-input"
          value={roomDraft}
          onChangeText={handleRoomDraftChange}
          multiline
          blurOnSubmit={false}
          placeholder={`在「${activeRoom.name}」发消息…`}
          placeholderTextColor={p.faint}
          style={{ flex: 1, minWidth: 0, color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale, maxHeight: Math.min(maxComposerInputHeight, Math.round(24 * scale * 6)), paddingVertical: 6 }}
        />
        {sendingThisRoom ? (
          <Pressable testID="experimental-room-composer-stop-btn" accessibilityRole="button" accessibilityLabel="停止房间回复" hitSlop={4} onPress={() => void stopMobileBotRoom(activeRoom.roomId).catch((e) => onError((e as Error).message || "停止失败"))} style={[styles.sendCircle, { backgroundColor: p.errorContainer }]}>
            <MaterialCommunityIcons name="stop" size={16} color={p.error} />
          </Pressable>
        ) : (
          <Pressable testID="experimental-room-send-btn" accessibilityRole="button" accessibilityLabel="发送到协作房间" hitSlop={4} disabled={!roomDraft.trim()} onPress={() => void handleSendRoom()} style={[styles.sendCircle, { backgroundColor: roomDraft.trim() ? p.primary : p.surface3 }]}>
            <MaterialCommunityIcons name="arrow-up" size={19} color={roomDraft.trim() ? p.onPrimary : p.faint} />
          </Pressable>
        )}
      </View>
      <MobileSwitchModelRetrySheet
        visible={switchTarget !== null}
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
  roomBanner: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  roomUserBubble: { alignSelf: "flex-end", maxWidth: "78%", borderRadius: 20, borderBottomRightRadius: 6, paddingHorizontal: 14, paddingVertical: 9 },
  roomFramelessReply: { alignSelf: "stretch", paddingHorizontal: 2, gap: 4 },
  roomComposer: { flexDirection: "row", alignItems: "flex-end", gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.xl, borderWidth: 1 },
  sendCircle: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
});
