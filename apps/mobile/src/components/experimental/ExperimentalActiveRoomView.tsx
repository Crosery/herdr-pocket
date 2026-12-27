import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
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
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { fonts, radius, space, type Palette } from "../../theme/tokens";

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
  const roomBots = useMemo(() => (projectOverview?.projects ?? []).map((e) => e.bot), [projectOverview]);
  const activeRoomStopped = useMemo(() => isMobileBotRoomStopped(activeRoom), [activeRoom]);

  const [roomDraft, setRoomDraft] = useState("");
  const roomDraftVersionRef = useRef(0);
  const activeRoomIdRef = useRef<string | null>(activeRoom.roomId);
  if (activeRoomIdRef.current !== activeRoom.roomId) {
    activeRoomIdRef.current = activeRoom.roomId;
    roomDraftVersionRef.current += 1;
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
    setRoomDraft(next);
  };

  const handleSendRoom = async () => {
    if (!roomDraft.trim()) return;
    const targetRoomId = activeRoom.roomId;
    const text = roomDraft.trim();
    const sendVersion = ++roomDraftVersionRef.current;
    setRoomDraft("");
    try {
      await sendMobileBotRoomMessage(targetRoomId, text);
    } catch (err) {
      if (activeRoomIdRef.current === targetRoomId && roomDraftVersionRef.current === sendVersion) {
        roomDraftVersionRef.current += 1;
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
        ) : activeRoomMessages.map((m, idx) => {
          const isUser = m.role === "user";
          const senderLabel = resolveMobileBotRoomSenderName(m, roomBots);
          const prev = idx > 0 ? activeRoomMessages[idx - 1] : null;
          const isMultiBot = activeRoom.memberBotIds.length > 1;
          const showSpeaker = !isUser && (m.role === "system" || (isMultiBot && (!prev || prev.role !== m.role || resolveMobileBotRoomSenderName(prev, roomBots) !== senderLabel)));
          const isStopBoundary = Boolean(activeRoom.stoppedThroughSequence && m.sequence && m.sequence === activeRoom.stoppedThroughSequence);
          if (isUser) {
            return (
              <View key={m.messageId || m.id} style={[styles.roomUserBubble, { backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }]}>
                <Text selectable style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>{m.text}</Text>
              </View>
            );
          }
          return (
            <View key={m.messageId || m.id} style={styles.roomFramelessReply}>
              {showSpeaker ? (
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: m.role === "system" ? p.muted : p.accentText }}>{senderLabel}</Text>
              ) : null}
              {renderMarkdown ? renderMarkdown(m.text) : (
                <Text selectable style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 24 * scale }}>{m.text}</Text>
              )}
              {isStopBoundary ? <Text style={{ fontSize: 11, color: p.warn }}>已停于此</Text> : null}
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
