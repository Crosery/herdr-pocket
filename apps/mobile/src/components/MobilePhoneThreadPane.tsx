/**
 * Sub-panes for Mobile Companion Phone Tab 1 (`消息`):
 * - `MobilePhoneThreadPane`: Conversation thread view with strict Partner E2EE vs External IM
 *   isolation, media attachments, `带到主对话` excerpt trigger, and composer.
 * - `MobilePhoneUpdateDetailPane`: Dynamic/subscription update detail view with `← 返回消息`.
 */
import { memo } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  MOBILE_PHONE_SIGNALS,
  type MobilePhoneMessage,
  type MobilePhoneSkinPalette,
  type MobilePhoneThread,
} from "../lib/mobilePhoneSkins";
import type { MobilePhoneDynamicUpdate } from "../lib/mobilePhoneSources";
import { isMobileAssistantConsultMessage } from "../lib/teaHouseHelpers";
import { resolveTactilePressScale, triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";
import { MobileAssistantMediaAttachments } from "./MobileAssistantMediaAttachments";

export interface MobilePhoneThreadPaneProps {
  thread: MobilePhoneThread;
  messages: readonly MobilePhoneMessage[];
  assistantName: string;
  skin: MobilePhoneSkinPalette;
  server: string | null;
  deviceId: string | null;
  reducedMotion: boolean;
  draft: string;
  sendingPartner: boolean;
  sendError: string | null;
  onChangeDraft: (text: string) => void;
  onSend: () => void;
  onBack: () => void;
  onPromoteSnippet?: (snippet: string) => void;
  getCachedAttachmentUri: (att: AssistantItemAttachment) => string | null;
  loadAttachmentUri: (att: AssistantItemAttachment) => Promise<string | null>;
}

export const MobilePhoneThreadPane = memo(function MobilePhoneThreadPane({
  thread,
  messages,
  assistantName,
  skin,
  server,
  deviceId,
  reducedMotion,
  draft,
  sendingPartner,
  sendError,
  onChangeDraft,
  onSend,
  onBack,
  onPromoteSnippet,
  getCachedAttachmentUri,
  loadAttachmentUri,
}: MobilePhoneThreadPaneProps) {
  const det = (pressed: boolean, scale = 0.96) => ({
    transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }],
  });
  const mediaPalette = {
    ink: skin.ink,
    muted: skin.muted,
    surface: skin.screen,
    surface2: skin.surfaceSoft,
    divider: skin.line,
    accentText: skin.online,
    accentContainer: skin.onlineSoft,
  };

  return (
    <View testID="phone-thread-pane" style={{ flex: 1 }}>
      <View style={[styles.threadHead, { borderBottomColor: skin.frameBorder, backgroundColor: skin.surfaceSoft }]}>
        <Pressable
          testID="phone-thread-back-btn"
          onPress={onBack}
          style={[styles.backIconKey, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}
          accessibilityLabel="返回消息列表"
        >
          <MaterialCommunityIcons name="arrow-left" size={17} color={skin.ink} />
        </Pressable>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            {thread.source === "partner" ? <MaterialCommunityIcons name="shield-lock-outline" size={13} color={skin.online} /> : null}
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink, flex: 1 }}>
              {thread.title}
            </Text>
          </View>
          <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 10, color: skin.muted }}>
            {thread.source === "partner"
              ? `${thread.channelLabel} · ${thread.memberCount} 人 · E2EE`
              : `${assistantName}（${thread.channelLabel}） / ${thread.title}`}
          </Text>
        </View>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
        {messages.length === 0 ? (
          <View style={[styles.emptyBox, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
            <Text style={{ fontSize: 12, color: skin.muted }}>暂无消息记录，发一句开始对话吧。</Text>
          </View>
        ) : (
          messages.map((m) => {
            const isOwner = m.senderKind === "owner_takeover" || m.senderKind === "partner_self";
            const isAsst = m.senderKind === "assistant";
            const isRight = isOwner || isAsst;
            const bubbleBg = isOwner ? skin.bubbleOwner : isAsst ? skin.bubbleAsst : skin.bubbleExt;
            const bubbleInk = isOwner ? skin.bubbleOwnerInk : isAsst ? skin.bubbleAsstInk : skin.ink;
            const showConsult = m.source === "partner" && isMobileAssistantConsultMessage(m.text);
            return (
              <View key={m.id} style={[styles.msgWrap, isRight ? { alignSelf: "flex-end", alignItems: "flex-end" } : { alignSelf: "flex-start" }]}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 10, color: skin.muted }}>
                    {m.senderName} · {m.timeLabel}
                  </Text>
                  {showConsult ? (
                    <View style={[styles.consultTag, { backgroundColor: MOBILE_PHONE_SIGNALS.cyan, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                      <Text style={{ fontSize: 9, fontFamily: fonts.bodyBold, color: MOBILE_PHONE_SIGNALS.cyanInk }}>助理协同</Text>
                    </View>
                  ) : null}
                </View>
                <View
                  style={[
                    isRight ? styles.framedBubble : styles.foldedNoteBubble,
                    {
                      backgroundColor: bubbleBg,
                      borderColor: isRight ? skin.frameBorder : skin.line,
                      ...(isRight ? { borderBottomColor: skin.hardShadow, borderRightColor: skin.hardShadow } : { borderLeftColor: skin.online }),
                    },
                  ]}
                >
                  {m.text ? <Text style={{ fontSize: 13, lineHeight: 19, color: bubbleInk }}>{m.text}</Text> : null}
                  {m.attachments && m.attachments.length > 0 ? (
                    <View style={[styles.contactSheetWrap, { backgroundColor: skin.screen, borderColor: skin.frameBorder, marginTop: m.text ? 7 : 0 }]}>
                      <MobileAssistantMediaAttachments
                        attachments={m.attachments}
                        palette={mediaPalette}
                        server={server}
                        viewerId={deviceId}
                        includeImages
                        getCachedUri={getCachedAttachmentUri}
                        loadMediaUri={loadAttachmentUri}
                      />
                    </View>
                  ) : null}
                </View>
              </View>
            );
          })
        )}
      </ScrollView>

      {sendError ? (
        <View style={[styles.errorBar, { backgroundColor: skin.unreadSoft }]}>
          <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: skin.badgeRed }}>{sendError}</Text>
        </View>
      ) : null}

      <View style={[styles.composer, { borderTopColor: skin.frameBorder, backgroundColor: skin.surfaceSoft }]}>
        {onPromoteSnippet ? (
          <Pressable
            testID="phone-promote-trigger-btn"
            onPress={() => {
              const last = messages[messages.length - 1];
              onPromoteSnippet(
                last
                  ? `[${thread.channelLabel} · ${thread.title}] ${last.senderName}：${last.text || "[附件]"}`
                  : `[${thread.channelLabel} · ${thread.title}]`,
              );
            }}
            style={[styles.promoteTrigger, { backgroundColor: skin.screen, borderColor: skin.frameBorder }]}
          >
            <MaterialCommunityIcons name="arrow-top-right" size={12} color={skin.online} />
            <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: skin.online }}>带到主对话</Text>
          </Pressable>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <TextInput
            value={draft}
            onChangeText={onChangeDraft}
            placeholder={thread.source === "partner" ? `发送端到端加密消息给 ${thread.title}…` : `在 ${thread.channelLabel} 帮${assistantName}补充一句…`}
            placeholderTextColor={skin.muted}
            style={[styles.input, { backgroundColor: skin.screen, borderColor: skin.frameBorder, color: skin.ink }]}
            returnKeyType="send"
            onSubmitEditing={onSend}
          />
          <Pressable
            testID="phone-thread-send-btn"
            disabled={sendingPartner}
            onPress={onSend}
            accessibilityRole="button"
            accessibilityLabel={thread.source === "partner" ? "发送伙伴消息" : "发送补充消息"}
            style={({ pressed }) => [
              styles.sendBtn,
              { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk, opacity: sendingPartner ? 0.6 : 1 },
              det(pressed, 0.94),
            ]}
          >
            <MaterialCommunityIcons name="send" size={15} color={MOBILE_PHONE_SIGNALS.limeInk} />
          </Pressable>
        </View>
      </View>
    </View>
  );
});

export interface MobilePhoneUpdateDetailPaneProps {
  update: MobilePhoneDynamicUpdate;
  skin: MobilePhoneSkinPalette;
  reducedMotion: boolean;
  onBack: () => void;
  onPromoteSnippet?: (snippet: string) => void;
}

export const MobilePhoneUpdateDetailPane = memo(function MobilePhoneUpdateDetailPane({
  update,
  skin,
  reducedMotion,
  onBack,
  onPromoteSnippet,
}: MobilePhoneUpdateDetailPaneProps) {
  return (
    <View testID="phone-update-detail" style={{ flex: 1 }}>
      <View style={[styles.subTopBar, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.frameBorder }]}>
        <Pressable
          testID="phone-update-back-btn"
          accessibilityRole="button"
          accessibilityLabel="返回消息列表"
          onPress={() => {
            triggerCommitHaptic(reducedMotion);
            onBack();
          }}
          style={({ pressed }) => [
            styles.backPill,
            {
              backgroundColor: skin.screen,
              borderColor: skin.frameBorder,
              transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, 0.96) }],
            },
          ]}
        >
          <MaterialCommunityIcons name="arrow-left" size={14} color={skin.ink} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>返回消息</Text>
        </Pressable>
        <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>
          {update.dateLabel} · {update.timeLabel}
        </Text>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
        <View style={[styles.detailCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.frameBorder }]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={[styles.sourceTag, { backgroundColor: MOBILE_PHONE_SIGNALS.cyan, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10, color: MOBILE_PHONE_SIGNALS.cyanInk }}>{update.sourceLabel}</Text>
            </View>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: skin.ink, flex: 1 }}>{update.title}</Text>
          </View>
          <Text style={{ fontSize: 13, lineHeight: 20, color: skin.ink }}>{update.body}</Text>
          {update.why ? (
            <View style={[styles.noteInset, { backgroundColor: skin.screen, borderColor: skin.line, borderLeftColor: skin.online }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: skin.online }}>来源说明</Text>
              <Text style={{ fontSize: 12, lineHeight: 18, color: skin.ink }}>{update.why}</Text>
            </View>
          ) : null}
          {update.sourceQuote ? (
            <View style={[styles.noteInset, { backgroundColor: skin.screen, borderColor: skin.line, borderLeftColor: MOBILE_PHONE_SIGNALS.orange }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: skin.unread }}>原话摘录</Text>
              <Text style={{ fontSize: 12, lineHeight: 18, color: skin.ink }}>「{update.sourceQuote}」</Text>
            </View>
          ) : null}
          {onPromoteSnippet ? (
            <Pressable
              testID="phone-update-promote-btn"
              onPress={() => onPromoteSnippet(`[${update.sourceLabel} · ${update.title}] ${update.body.slice(0, 140)}`)}
              style={[styles.promoteCta, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}
            >
              <MaterialCommunityIcons name="arrow-top-right" size={13} color={MOBILE_PHONE_SIGNALS.limeInk} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: MOBILE_PHONE_SIGNALS.limeInk }}>带到主对话</Text>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  threadHead: { paddingHorizontal: 8, paddingVertical: 8, borderBottomWidth: 2, flexDirection: "row", alignItems: "center", gap: 8 },
  backIconKey: { width: 30, height: 30, borderRadius: 8, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  emptyBox: { paddingVertical: 22, paddingHorizontal: 15, borderRadius: 13, borderWidth: 1.5, alignItems: "center" },
  msgWrap: { maxWidth: "88%", gap: 3 },
  consultTag: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, borderWidth: 1 },
  foldedNoteBubble: { paddingHorizontal: 11, paddingVertical: 8, borderRadius: 10, borderWidth: 1.5, borderLeftWidth: 3.5 },
  framedBubble: { paddingHorizontal: 11, paddingVertical: 8, borderRadius: 10, borderWidth: 1.5, borderBottomWidth: 3, borderRightWidth: 2.5 },
  contactSheetWrap: { padding: 6, borderRadius: 8, borderWidth: 1.5 },
  errorBar: { paddingHorizontal: 10, paddingVertical: 6 },
  composer: { padding: 8, borderTopWidth: 2, gap: 6 },
  promoteTrigger: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 7, borderWidth: 1.5 },
  input: { flex: 1, height: 38, borderRadius: 10, borderWidth: 1.5, paddingHorizontal: 11, fontSize: 12.5 },
  sendBtn: { width: 38, height: 38, borderRadius: 10, borderWidth: 2, borderBottomWidth: 3, borderRightWidth: 3, alignItems: "center", justifyContent: "center" },
  subTopBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 2 },
  backPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 8, borderWidth: 1.5 },
  detailCard: { padding: 12, borderRadius: 12, borderWidth: 1.5, gap: 9 },
  sourceTag: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, borderWidth: 1 },
  noteInset: { padding: 8, borderRadius: 8, borderWidth: 1, borderLeftWidth: 3, gap: 3 },
  promoteCta: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 11, paddingVertical: 6.5, borderRadius: 9, borderWidth: 1.5, borderBottomWidth: 2.5, borderRightWidth: 2.5 },
});
