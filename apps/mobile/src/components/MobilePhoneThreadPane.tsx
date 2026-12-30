/**
 * Sub-panes for Mobile Companion Phone Tab 1 (`消息`):
 * - `MobilePhoneThreadPane`: Conversation thread view with strict Partner E2EE vs External IM
 *   isolation, 100% in-phone media lightbox/viewer (zero external browser jumps), and honest
 *   sendable vs read-only composer.
 * - `MobilePhoneUpdateDetailPane`: Dynamic/subscription update detail view with `← 返回消息`.
 */
import { memo, useCallback, useState, type ReactNode } from "react";
import { Image, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import { formatMobileByteSize } from "../lib/filePreview";
import {
  formatMobileMessageDeliveryBadge,
  formatMobileThreadIdentityStrip,
  isMobilePhoneDefaultPalette,
  resolveMobilePhoneUiAccents,
  type MobilePhoneEmptyActionKind,
  type MobilePhoneInboxEmptyState,
  type MobilePhoneUiAccents,
} from "../lib/mobilePhoneDefaultTheme";
import {
  MOBILE_PHONE_CHANNELS,
  type MobilePhoneMessage,
  type MobilePhoneSkinPalette,
  type MobilePhoneThread,
} from "../lib/mobilePhoneSkins";
import {
  parseMobileSocialFilter,
  type MobilePhoneDynamicUpdate,
  type MobilePhoneInboxEntry,
  type MobilePhoneInboxFilter,
  type MobilePhoneSocialFilter,
  type MobileThreadComposerState,
} from "../lib/mobilePhoneSources";
import { isMobileAssistantConsultMessage } from "../lib/teaHouseHelpers";
import { resolveTactilePressScale, triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";
import { MobileAssistantMediaAttachments } from "./MobileAssistantMediaAttachments";
import { useMobilePhoneHistory, type MobilePhoneHistory } from "./MobilePhoneHistory";

function formatMediaDuration(sec?: number): string | null {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return mins > 0 ? `${mins}:${String(rem).padStart(2, "0")}` : `${rem}s`;
}

export interface MobilePhoneThreadPaneProps {
  thread: MobilePhoneThread;
  messages: readonly MobilePhoneMessage[];
  history?: MobilePhoneHistory;
  assistantName: string;
  accountDisplayName?: string;
  skin: MobilePhoneSkinPalette;
  isDefaultTheme?: boolean;
  isDark?: boolean;
  server: string | null;
  deviceId: string | null;
  reducedMotion: boolean;
  draft: string;
  sendingPartner: boolean;
  sendError: string | null;
  receiptNotice?: string | null;
  takingOverBusy?: boolean;
  composerState?: MobileThreadComposerState;
  onChangeDraft: (text: string) => void;
  onSend: () => void;
  onSetTakeover?: (takenOver: boolean) => void;
  onBack: () => void;
  getCachedAttachmentUri: (att: AssistantItemAttachment) => string | null;
  loadAttachmentUri: (att: AssistantItemAttachment) => Promise<string | null>;
}

interface InPhoneMediaPreviewState {
  att: AssistantItemAttachment;
  uri: string | null;
  loading: boolean;
  error: string | null;
}

export const MobilePhoneThreadPane = memo(function MobilePhoneThreadPane({
  thread,
  messages: latestMessages,
  history,
  assistantName,
  accountDisplayName,
  skin,
  isDefaultTheme,
  isDark,
  server,
  deviceId,
  reducedMotion,
  draft,
  sendingPartner,
  sendError,
  receiptNotice,
  takingOverBusy = false,
  composerState,
  onChangeDraft,
  onSend,
  onSetTakeover,
  onBack,
  getCachedAttachmentUri,
  loadAttachmentUri,
}: MobilePhoneThreadPaneProps) {
  const archive = useMobilePhoneHistory(history, skin);
  const messages = archive.messages ?? latestMessages;
  const [mediaPreview, setMediaPreview] = useState<InPhoneMediaPreviewState | null>(null);
  const resolvedDefault = isDefaultTheme ?? isMobilePhoneDefaultPalette(skin);
  const resolvedDark = isDark ?? skin.screen.toUpperCase() === "#10141A";
  const uiAccents = resolveMobilePhoneUiAccents(skin, resolvedDefault, resolvedDark);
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

  const handlePreviewImage = useCallback((att: AssistantItemAttachment, uri: string) => {
    triggerCommitHaptic(reducedMotion);
    setMediaPreview({ att, uri, loading: false, error: null });
  }, [reducedMotion]);

  const handleOpenMediaInPhone = useCallback(
    async (att: AssistantItemAttachment, existingUri?: string) => {
      triggerCommitHaptic(reducedMotion);
      const cached = existingUri || att.previewUrl || getCachedAttachmentUri(att);
      if (cached) {
        setMediaPreview({ att, uri: cached, loading: false, error: null });
        return;
      }
      setMediaPreview({ att, uri: null, loading: true, error: null });
      try {
        const loaded = await loadAttachmentUri(att);
        setMediaPreview((cur) =>
          cur && cur.att.id === att.id
            ? {
                att,
                uri: loaded,
                loading: false,
                error: loaded ? null : "未能加载此媒体资源，请稍后重试",
              }
            : cur,
        );
      } catch {
        setMediaPreview((cur) =>
          cur && cur.att.id === att.id
            ? { att, uri: null, loading: false, error: "媒体加载失败，请检查网络连接" }
            : cur,
        );
      }
    },
    [getCachedAttachmentUri, loadAttachmentUri, reducedMotion],
  );

  const effectiveComposer: MobileThreadComposerState = archive.composer ?? composerState ?? {
    mode: "editable",
    placeholder:
      thread.source === "partner"
        ? `发送端到端加密消息给 ${thread.title}…`
        : `通过 ${thread.channelLabel} 向 ${thread.title} 发送回复…`,
    sendLabel: thread.source === "partner" ? "发送伙伴消息" : `发送到${thread.channelLabel}`,
  };

  if (mediaPreview) {
    const { att, uri, loading, error } = mediaPreview;
    const isVisual = att.kind === "image" || att.kind === "sticker" || att.kind === "svg";
    const durText = formatMediaDuration(att.durationSec);
    const sizeText = formatMobileByteSize(att.size);
    return (
      <View testID="phone-media-viewer" style={{ flex: 1, backgroundColor: skin.screen }}>
        <View style={[styles.subTopBar, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.frameBorder }]}>
          <Pressable
            testID="phone-media-viewer-close"
            accessibilityRole="button"
            accessibilityLabel="返回对话"
            onPress={() => {
              triggerCommitHaptic(reducedMotion);
              setMediaPreview(null);
            }}
            style={({ pressed }) => [styles.backPill, { backgroundColor: skin.screen, borderColor: skin.frameBorder }, det(pressed)]}
          >
            <MaterialCommunityIcons name="arrow-left" size={14} color={skin.ink} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: skin.ink }}>返回对话</Text>
          </Pressable>
          <Text numberOfLines={1} style={{ flex: 1, textAlign: "right", fontFamily: fonts.bodyBold, fontSize: 12, color: skin.ink }}>
            {att.caption || att.name}
          </Text>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.mediaViewerBody}>
          {isVisual && uri ? (
            <View style={[styles.lightboxFrame, { backgroundColor: skin.surfaceSoft, borderColor: skin.frameBorder }]}>
              <Image
                testID="phone-media-viewer-image"
                source={{ uri }}
                resizeMode="contain"
                style={styles.lightboxImg}
              />
            </View>
          ) : (
            <View testID="phone-media-viewer-av" style={[styles.avCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.frameBorder }]}>
              <View style={[styles.avIconWrap, { backgroundColor: skin.onlineSoft, borderColor: skin.frameBorder }]}>
                <MaterialCommunityIcons
                  name={att.kind === "video" ? "video-outline" : att.kind === "audio" ? "waveform" : "file-image-outline"}
                  size={28}
                  color={skin.online}
                />
              </View>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink, textAlign: "center" }}>
                {att.caption || att.name}
              </Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: skin.muted, textAlign: "center" }}>
                {[att.kind === "video" ? "视频" : att.kind === "audio" ? "音频" : "媒体", durText, sizeText, att.mime]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <Text style={{ fontSize: 12, lineHeight: 18, color: error ? skin.badgeRed : skin.muted, textAlign: "center" }}>
                {loading
                  ? "正在手机内加载媒体资源…"
                  : error
                    ? error
                    : uri
                      ? "媒体已缓存至手机内安全沙盒（不会跳转外部浏览器）。"
                      : "暂无可预览的本地媒体数据。"}
              </Text>
            </View>
          )}
          <Text style={{ fontSize: 11, color: skin.muted, textAlign: "center" }}>
            {[att.name, sizeText].filter(Boolean).join(" · ")}
          </Text>
        </ScrollView>
      </View>
    );
  }

  const identityStrip = formatMobileThreadIdentityStrip({
    thread,
    assistantName,
    accountDisplayName,
    readonlyMode: effectiveComposer.mode === "readonly",
  });
  const isTakenOver = !archive.composer && thread.source === "external" && Boolean(thread.takenOver);

  return (
    <View testID="phone-thread-pane" style={{ flex: 1 }}>
      <View style={[styles.threadHead, { borderBottomColor: skin.line, borderBottomWidth: uiAccents.borderThin, backgroundColor: resolvedDefault ? skin.screen : skin.surfaceSoft }]}>
        <Pressable
          testID="phone-thread-back-btn"
          onPress={onBack}
          style={[styles.backIconKey, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin }]}
          accessibilityLabel="返回消息列表"
        >
          <MaterialCommunityIcons name="arrow-left" size={17} color={skin.ink} />
        </Pressable>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
          {thread.source === "partner" ? <MaterialCommunityIcons name="shield-lock-outline" size={13} color={skin.online} /> : null}
          <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink, flex: 1 }}>
            {thread.title}
          </Text>
        </View>
      </View>

      <View
        testID="phone-thread-identity-strip"
        style={[styles.identityBar, { backgroundColor: skin.surfaceSoft, borderBottomColor: skin.line }]}
      >
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 10.5, color: skin.muted }}>
          {identityStrip.sourceText}
        </Text>
        <View style={[styles.senderPill, { backgroundColor: skin.onlineSoft }]}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 10, color: skin.online }}>
            {identityStrip.senderIdentityText}
          </Text>
        </View>
      </View>

      {isTakenOver ? (
        <View
          testID="phone-thread-takeover-banner"
          style={[styles.takeoverBar, { backgroundColor: skin.approvalSoft, borderBottomColor: skin.line }]}
        >
          <MaterialCommunityIcons name="account-voice" size={14} color={skin.approval} />
          <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 11, color: skin.approval }}>
            已人工接管 · 助理暂停自动回复
          </Text>
          {onSetTakeover ? (
            <Pressable
              testID="phone-thread-release-takeover-btn"
              disabled={takingOverBusy}
              accessibilityRole="button"
              accessibilityLabel="交回助理"
              onPress={() => {
                triggerCommitHaptic(reducedMotion);
                onSetTakeover(false);
              }}
              style={({ pressed }) => [
                styles.takeoverBtn,
                { backgroundColor: skin.screen, borderColor: skin.line, opacity: takingOverBusy ? 0.55 : 1 },
                det(pressed, 0.95),
              ]}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: skin.online }}>
                {takingOverBusy ? "交回中…" : "交回助理"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {archive.controls}
      <ScrollView key={archive.key ?? "live"} style={{ flex: 1 }} contentContainerStyle={{ padding: 10, gap: 10 }}>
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
            const deliveryBadge = formatMobileMessageDeliveryBadge(m.deliveryState);
            return (
              <View key={m.id} style={[styles.msgWrap, isRight ? { alignSelf: "flex-end", alignItems: "flex-end" } : { alignSelf: "flex-start" }]}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 10, color: skin.muted }}>
                    {m.senderName} · {m.timeLabel}
                  </Text>
                  {showConsult ? (
                    <View style={[styles.consultTag, { backgroundColor: uiAccents.activeChipBg, borderColor: uiAccents.activeChipBorder }]}>
                      <Text style={{ fontSize: 9, fontFamily: fonts.bodyBold, color: uiAccents.activeChipInk }}>助理协同</Text>
                    </View>
                  ) : null}
                </View>
                <View
                  style={[
                    resolvedDefault ? styles.cleanBubble : isRight ? styles.framedBubble : styles.foldedNoteBubble,
                    {
                      backgroundColor: bubbleBg,
                      borderColor: resolvedDefault
                        ? isRight ? "transparent" : skin.line
                        : isRight ? skin.frameBorder : skin.line,
                      ...(!resolvedDefault && isRight ? { borderBottomColor: skin.hardShadow, borderRightColor: skin.hardShadow } : {}),
                      ...(!resolvedDefault && !isRight ? { borderLeftColor: skin.online } : {}),
                    },
                  ]}
                >
                  {m.text ? <Text style={{ fontSize: 13, lineHeight: 19, color: bubbleInk }}>{m.text}</Text> : null}
                  {m.attachments && m.attachments.length > 0 ? (
                    <View style={[styles.contactSheetWrap, { backgroundColor: skin.screen, borderColor: skin.line, marginTop: m.text ? 7 : 0 }]}>
                      <MobileAssistantMediaAttachments
                        attachments={m.attachments}
                        palette={mediaPalette}
                        server={server}
                        viewerId={deviceId}
                        includeImages
                        blockExternalOpen
                        getCachedUri={getCachedAttachmentUri}
                        loadMediaUri={loadAttachmentUri}
                        onPreviewImage={handlePreviewImage}
                        onOpenMedia={handleOpenMediaInPhone}
                      />
                    </View>
                  ) : null}
                </View>
                {deliveryBadge ? (
                  <View
                    testID={`phone-msg-delivery-${m.id}`}
                    style={[
                      styles.deliveryTag,
                      {
                        backgroundColor: deliveryBadge.tone === "warn" ? skin.approvalSoft : skin.unreadSoft,
                        borderColor: skin.line,
                      },
                    ]}
                  >
                    <MaterialCommunityIcons
                      name={deliveryBadge.tone === "warn" ? "clock-alert-outline" : "alert-circle-outline"}
                      size={11}
                      color={deliveryBadge.tone === "warn" ? skin.approval : skin.badgeRed}
                    />
                    <Text
                      style={{
                        fontFamily: fonts.bodySemi,
                        fontSize: 10,
                        color: deliveryBadge.tone === "warn" ? skin.approval : skin.badgeRed,
                      }}
                    >
                      {deliveryBadge.label}
                    </Text>
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </ScrollView>

      {receiptNotice ? (
        <View testID="phone-thread-receipt-notice" style={[styles.errorBar, { backgroundColor: skin.approvalSoft, borderTopWidth: 1, borderTopColor: skin.line }]}>
          <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: skin.approval }}>{receiptNotice}</Text>
        </View>
      ) : null}

      {sendError ? (
        <View testID="phone-thread-send-error" style={[styles.errorBar, { backgroundColor: skin.unreadSoft }]}>
          <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: skin.badgeRed }}>{sendError}</Text>
        </View>
      ) : null}

      <View style={[styles.composer, { borderTopColor: skin.line, borderTopWidth: uiAccents.borderThin, backgroundColor: resolvedDefault ? skin.screen : skin.surfaceSoft }]}>
        {effectiveComposer.mode === "readonly" ? (
          <View testID="phone-thread-readonly-banner" style={[styles.readonlyBanner, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
            <MaterialCommunityIcons name="lock-outline" size={14} color={skin.muted} />
            <Text style={{ flex: 1, fontSize: 11.5, lineHeight: 16.5, color: skin.muted }}>
              {effectiveComposer.reason}
            </Text>
          </View>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <TextInput
              testID="phone-thread-input"
              value={draft}
              onChangeText={onChangeDraft}
              placeholder={effectiveComposer.placeholder}
              placeholderTextColor={skin.muted}
              style={[styles.input, { backgroundColor: resolvedDefault ? skin.surfaceSoft : skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin, color: skin.ink }]}
              returnKeyType="send"
              onSubmitEditing={onSend}
            />
            <Pressable
              testID="phone-thread-send-btn"
              disabled={sendingPartner}
              onPress={onSend}
              accessibilityRole="button"
              accessibilityLabel={effectiveComposer.sendLabel}
              style={({ pressed }) => [
                styles.sendBtn,
                {
                  backgroundColor: uiAccents.actionBg,
                  borderColor: uiAccents.actionBorder,
                  borderWidth: uiAccents.borderThin,
                  borderBottomWidth: uiAccents.shadowBottomWidth,
                  borderRightWidth: uiAccents.shadowRightWidth,
                  opacity: sendingPartner ? 0.6 : 1,
                },
                det(pressed, 0.94),
              ]}
            >
              <MaterialCommunityIcons name="send" size={15} color={uiAccents.actionInk} />
            </Pressable>
          </View>
        )}
      </View>
    </View>
  );
});

export interface MobilePhoneUpdateDetailPaneProps {
  update: MobilePhoneDynamicUpdate;
  skin: MobilePhoneSkinPalette;
  reducedMotion: boolean;
  onBack: () => void;
}

export const MobilePhoneUpdateDetailPane = memo(function MobilePhoneUpdateDetailPane({
  update,
  skin,
  reducedMotion,
  onBack,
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
        <View style={[styles.detailCard, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={[styles.sourceTag, { backgroundColor: skin.onlineSoft, borderColor: skin.line }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10, color: skin.online }}>{update.sourceLabel}</Text>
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
            <View style={[styles.noteInset, { backgroundColor: skin.screen, borderColor: skin.line, borderLeftColor: skin.unread }]}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: skin.unread }}>原话摘录</Text>
              <Text style={{ fontSize: 12, lineHeight: 18, color: skin.ink }}>「{update.sourceQuote}」</Text>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
});

export interface MobilePhoneInboxPaneProps {
  skin: MobilePhoneSkinPalette;
  uiAccents: MobilePhoneUiAccents;
  isDefaultTheme: boolean;
  reducedMotion: boolean;
  inboxFilter: MobilePhoneInboxFilter;
  inboxFilters: readonly { id: MobilePhoneInboxFilter; label: string; count?: number }[];
  socialChannel: MobilePhoneSocialFilter | null;
  socialChips: readonly {
    id: "feishu" | "wechat" | "qq" | "dingtalk" | "wecom";
    label: string;
    icon: "send-circle-outline" | "wechat" | "qqchat" | "flash" | "office-building-outline";
    badgeColor: string;
    unread: number;
  }[];
  inboxEntries: readonly (MobilePhoneInboxEntry | import("../lib/mobilePhoneTeam").MobileTeamRow)[];
  renderTeamRoom?: (entry: import("../lib/mobilePhoneTeam").MobileTeamRow) => ReactNode;
  emptyState: MobilePhoneInboxEmptyState;
  onSelectFilter: (filter: MobilePhoneInboxFilter) => void;
  onSelectSocialChannel: (channel: MobilePhoneSocialFilter | null) => void;
  onEmptyAction: (kind: MobilePhoneEmptyActionKind) => void;
  onOpenUpdate: (update: MobilePhoneDynamicUpdate) => void;
  onOpenThread: (threadId: string) => void;
  renderPartnerAvatar: (avatarId?: string) => ReactNode;
  customBody?: ReactNode;
}

export const MobilePhoneInboxPane = memo(function MobilePhoneInboxPane({
  skin,
  uiAccents,
  isDefaultTheme,
  reducedMotion,
  inboxFilter,
  inboxFilters,
  socialChannel,
  socialChips,
  inboxEntries,
  renderTeamRoom,
  emptyState,
  onSelectFilter,
  onSelectSocialChannel,
  onEmptyAction,
  onOpenUpdate,
  onOpenThread,
  renderPartnerAvatar,
  customBody,
}: MobilePhoneInboxPaneProps) {
  const det = (pressed: boolean, scale = 0.96) => ({
    transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }],
  });
  return (
    <View style={{ flex: 1 }}>
      <View testID="phone-inbox-filter-bar" style={[styles.filterBar, { borderBottomColor: skin.line, borderBottomWidth: uiAccents.borderThin, backgroundColor: skin.surfaceSoft }]}>
        {inboxFilters.map((f) => {
          const sel = inboxFilter === f.id;
          return (
            <Pressable
              key={f.id}
              testID={`phone-filter-${f.id}`}
              onPress={() => { triggerCommitHaptic(reducedMotion); onSelectFilter(f.id); }}
              style={({ pressed }) => [
                styles.filterBlade,
                {
                  backgroundColor: sel ? uiAccents.activeFilterBg : isDefaultTheme ? "transparent" : skin.screen,
                  borderColor: sel ? uiAccents.activeFilterBorder : isDefaultTheme ? "transparent" : skin.line,
                  borderWidth: uiAccents.borderThin,
                  borderBottomWidth: sel ? uiAccents.shadowBottomWidth : uiAccents.borderThin,
                  borderRightWidth: sel ? uiAccents.shadowRightWidth : uiAccents.borderThin,
                },
                det(pressed),
              ]}
            >
              <Text style={{ fontFamily: sel ? fonts.bodyBold : fonts.bodySemi, fontSize: 11.5, color: sel ? uiAccents.activeFilterInk : skin.muted }}>{f.label}</Text>
              {(f.count ?? 0) > 0 ? (
                <View style={[styles.unreadSticker, { backgroundColor: uiAccents.unreadBg, borderColor: uiAccents.unreadBorder }]}>
                  <Text style={[styles.unreadStickerText, { color: uiAccents.unreadInk }]}>{(f.count ?? 0) > 99 ? "99+" : f.count}</Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {inboxFilter === "social" ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={[styles.subChannelBar, { borderBottomColor: skin.line, backgroundColor: skin.screen }]} contentContainerStyle={styles.subChannelInner}>
          <Pressable testID="phone-channel-pill-all" onPress={() => { triggerCommitHaptic(reducedMotion); onSelectSocialChannel(null); }} style={[styles.channelChip, { backgroundColor: socialChannel === null ? uiAccents.activeChipBg : skin.surfaceSoft, borderColor: socialChannel === null ? uiAccents.activeChipBorder : skin.line }]}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: socialChannel === null ? uiAccents.activeChipInk : skin.ink }}>全部渠道</Text>
          </Pressable>
          {socialChips.map((ch) => {
            const sel = parseMobileSocialFilter(socialChannel).channel === ch.id;
            return (
              <Pressable key={ch.id} testID={`phone-channel-pill-${ch.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); onSelectSocialChannel(sel ? null : ch.id); }} style={[styles.channelChip, { backgroundColor: sel ? uiAccents.activeChipBg : skin.surfaceSoft, borderColor: sel ? uiAccents.activeChipBorder : skin.line }]}>
                <MaterialCommunityIcons name={ch.icon} size={12.5} color={sel ? uiAccents.activeChipInk : ch.badgeColor} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 10.5, color: sel ? uiAccents.activeChipInk : skin.ink }}>{ch.label}</Text>
                {ch.unread > 0 ? <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: sel ? uiAccents.activeChipInk : skin.unread }}>{ch.unread}</Text> : null}
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {customBody ? (
        <View style={{ flex: 1 }}>{customBody}</View>
      ) : (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 10 }}>
        {inboxEntries.length === 0 ? (
          <View
            testID={emptyState.kind === "sync_failed" ? "phone-empty-sync-failed" : emptyState.kind === "connected_empty" ? "phone-empty-connected" : "phone-empty-unconnected"}
            style={[styles.emptyCardBox, { backgroundColor: skin.surfaceSoft, borderColor: skin.line, borderWidth: uiAccents.borderThin, borderBottomWidth: uiAccents.shadowBottomWidth, borderRightWidth: uiAccents.shadowRightWidth, borderBottomColor: isDefaultTheme ? skin.line : skin.hardShadow, borderRightColor: isDefaultTheme ? skin.line : skin.hardShadow }]}
          >
            {emptyState.kind === "connected_empty" && emptyState.connectedBadges.length > 0 ? (
              <View testID="phone-empty-connected-badges" style={styles.emptyBadgeRow}>
                {emptyState.connectedBadges.map((b) => (
                  <View key={b.id} style={[styles.emptyChannelBadge, { backgroundColor: skin.screen, borderColor: skin.line }]}>
                    <MaterialCommunityIcons name={b.icon} size={13} color={b.badgeColor} />
                    <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: skin.ink }}>{b.label}</Text>
                    <View style={[styles.badgeDot, { backgroundColor: b.online ? skin.online : skin.approval }]} />
                  </View>
                ))}
              </View>
            ) : (
              <View style={[styles.emptyEmblem, { backgroundColor: emptyState.kind === "sync_failed" ? skin.unreadSoft : skin.onlineSoft, borderColor: skin.line }]}>
                <MaterialCommunityIcons name={emptyState.icon} size={22} color={emptyState.kind === "sync_failed" ? skin.badgeRed : skin.online} />
              </View>
            )}
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: skin.ink, textAlign: "center" }}>{emptyState.title}</Text>
            <Text style={{ fontSize: 11.5, color: skin.muted, textAlign: "center", lineHeight: 18, maxWidth: 268 }}>{emptyState.body}</Text>
            {emptyState.kind === "connected_empty" ? (
              <Pressable testID="phone-empty-open-sources-btn" onPress={() => onEmptyAction(emptyState.secondaryAction.kind)} style={[styles.emptySubtleCta, { backgroundColor: skin.screen, borderColor: skin.line }]}>
                <MaterialCommunityIcons name={emptyState.secondaryAction.icon} size={13} color={skin.online} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: skin.online }}>{emptyState.secondaryAction.label}</Text>
              </Pressable>
            ) : (
              <Pressable
                testID={emptyState.primaryAction.kind === "retry_sync" ? "phone-empty-retry-sync-btn" : "phone-empty-open-sources-btn"}
                onPress={() => onEmptyAction(emptyState.primaryAction.kind)}
                style={[styles.emptyCta, { backgroundColor: uiAccents.actionBg, borderColor: uiAccents.actionBorder, borderWidth: uiAccents.borderThin, borderBottomWidth: uiAccents.shadowBottomWidth, borderRightWidth: uiAccents.shadowRightWidth }]}
              >
                <MaterialCommunityIcons name={emptyState.primaryAction.icon} size={14} color={uiAccents.actionInk} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: uiAccents.actionInk }}>{emptyState.primaryAction.label}</Text>
              </Pressable>
            )}
          </View>
        ) : (
          <View style={[styles.inboxDeck, { backgroundColor: skin.screen, borderColor: skin.line, borderWidth: uiAccents.borderThin, borderBottomWidth: uiAccents.shadowBottomWidth, borderRightWidth: uiAccents.shadowRightWidth, borderBottomColor: isDefaultTheme ? skin.line : skin.hardShadow, borderRightColor: isDefaultTheme ? skin.line : skin.hardShadow }]}>
            {inboxEntries.map((entry, idx) => {
              if (entry.kind === "team") return renderTeamRoom?.(entry);
              const isLast = idx === inboxEntries.length - 1;
              if (entry.kind === "update") {
                const u = entry.update;
                return (
                  <Pressable key={entry.id} testID={`phone-update-row-${u.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); onOpenUpdate(u); }} style={({ pressed }) => [styles.logRow, { backgroundColor: pressed ? skin.surfaceSoft : "transparent", borderBottomWidth: isLast ? 0 : 1, borderBottomColor: skin.line }, det(pressed, 0.985)]}>
                    <View style={[styles.rowAvatar, { backgroundColor: skin.onlineSoft, borderColor: isDefaultTheme ? "transparent" : skin.frameBorder }]}>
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
              const partnerAvatar = th.source === "partner" ? renderPartnerAvatar(th.avatarId) : null;
              const isGroup = (th.source === "partner" && th.roomKind === "group") || (th.source === "external" && th.chatType === "group");
              return (
                <Pressable key={th.id} testID={`phone-thread-row-${th.id}`} onPress={() => onOpenThread(th.id)} style={({ pressed }) => [styles.logRow, { backgroundColor: pressed ? skin.surfaceSoft : "transparent", borderBottomWidth: isLast ? 0 : 1, borderBottomColor: skin.line }, det(pressed, 0.985)]}>
                  <View style={[styles.rowAvatar, { backgroundColor: partnerAvatar ? "#FFFFFF" : isDefaultTheme ? skin.onlineSoft : skin.surfaceSoft, borderColor: isDefaultTheme ? "transparent" : skin.frameBorder }]}>
                    {partnerAvatar ?? (isGroup ? <MaterialCommunityIcons name="account-group-outline" size={18} color={skin.online} /> : <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: isDefaultTheme ? skin.online : skin.ink }}>{th.title.slice(0, 1)}</Text>)}
                    <View style={[styles.rowChannelDot, { backgroundColor: chMeta?.badgeColor ?? skin.online, borderColor: skin.screen }]}>
                      <MaterialCommunityIcons name={chMeta?.icon ?? "message-outline"} size={9} color="#FFFFFF" />
                    </View>
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 2.5 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: skin.ink, flex: 1 }}>{th.title}</Text>
                      {th.source === "external" && th.takenOver ? (
                        <View style={[styles.rowChanTag, { backgroundColor: skin.approvalSoft, borderColor: skin.line }]}>
                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 9, color: skin.approval }}>已接管</Text>
                        </View>
                      ) : null}
                      <View style={[styles.rowChanTag, { backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}>
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 9, color: skin.muted }}>{th.channelLabel}</Text>
                      </View>
                      <Text style={{ fontFamily: fonts.monoBold, fontSize: 10, color: skin.muted }}>{th.timeLabel}</Text>
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: skin.muted }}>{th.snippet}</Text>
                      {th.unreadCount > 0 ? (
                        <View style={[styles.unreadSticker, { backgroundColor: uiAccents.unreadBg, borderColor: uiAccents.unreadBorder }]}>
                          <Text style={[styles.unreadStickerText, { color: uiAccents.unreadInk }]}>{th.unreadCount > 99 ? "99+" : th.unreadCount}</Text>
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
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  filterBar: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 6 },
  filterBlade: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 9 },
  subChannelBar: { flexGrow: 0, borderBottomWidth: 1 },
  subChannelInner: { paddingHorizontal: 8, paddingVertical: 6, gap: 5, alignItems: "center" },
  channelChip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8, borderWidth: 1 },
  unreadSticker: { minWidth: 17, height: 16, borderRadius: 8, borderWidth: 1, paddingHorizontal: 4, alignItems: "center", justifyContent: "center" },
  unreadStickerText: { fontSize: 9, fontFamily: fonts.monoBold },
  emptyCardBox: { paddingVertical: 24, paddingHorizontal: 16, borderRadius: 16, alignItems: "center", gap: 9 },
  emptyEmblem: { width: 48, height: 48, borderRadius: 16, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  emptyBadgeRow: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6, marginBottom: 2 },
  emptyChannelBadge: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, borderWidth: 1 },
  badgeDot: { width: 6, height: 6, borderRadius: 3 },
  emptyCta: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 11, marginTop: 2 },
  emptySubtleCta: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 11, paddingVertical: 6, borderRadius: 10, borderWidth: 1, marginTop: 2 },
  inboxDeck: { borderRadius: 14, overflow: "hidden" },
  logRow: { flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 10, paddingVertical: 10 },
  rowAvatar: { width: 38, height: 38, borderRadius: 13, borderWidth: 1, alignItems: "center", justifyContent: "center", position: "relative" },
  rowChannelDot: { position: "absolute", right: -3, bottom: -3, width: 16, height: 16, borderRadius: 8, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  rowChanTag: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 5, borderWidth: 1 },
  threadHead: { paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  identityBar: { paddingHorizontal: 10, paddingVertical: 5.5, borderBottomWidth: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  senderPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  takeoverBar: { paddingHorizontal: 10, paddingVertical: 6.5, borderBottomWidth: 1, flexDirection: "row", alignItems: "center", gap: 6 },
  takeoverBtn: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8, borderWidth: 1 },
  backIconKey: { width: 30, height: 30, borderRadius: 9, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  emptyBox: { paddingVertical: 22, paddingHorizontal: 15, borderRadius: 13, borderWidth: 1, alignItems: "center" },
  msgWrap: { maxWidth: "88%", gap: 3 },
  consultTag: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, borderWidth: 1 },
  cleanBubble: { paddingHorizontal: 11, paddingVertical: 8, borderRadius: 14, borderWidth: 1 },
  foldedNoteBubble: { paddingHorizontal: 11, paddingVertical: 8, borderRadius: 10, borderWidth: 1.5, borderLeftWidth: 3.5 },
  framedBubble: { paddingHorizontal: 11, paddingVertical: 8, borderRadius: 10, borderWidth: 1.5, borderBottomWidth: 3, borderRightWidth: 2.5 },
  deliveryTag: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 2.5, borderRadius: 6, borderWidth: 1 },
  contactSheetWrap: { padding: 6, borderRadius: 8, borderWidth: 1 },
  errorBar: { paddingHorizontal: 10, paddingVertical: 6 },
  composer: { padding: 8, borderTopWidth: 1, gap: 6 },
  readonlyBanner: { flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10, borderWidth: 1 },
  mediaViewerBody: { flexGrow: 1, padding: 12, gap: 10, justifyContent: "center", alignItems: "center" },
  lightboxFrame: { width: "100%", minHeight: 240, maxHeight: 380, borderRadius: 12, borderWidth: 1, padding: 8, alignItems: "center", justifyContent: "center" },
  lightboxImg: { width: "100%", height: 280 },
  avCard: { width: "100%", borderRadius: 14, borderWidth: 1, padding: 18, alignItems: "center", gap: 8 },
  avIconWrap: { width: 56, height: 56, borderRadius: 16, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  input: { flex: 1, height: 38, borderRadius: 12, borderWidth: 1, paddingHorizontal: 11, fontSize: 12.5 },
  sendBtn: { width: 38, height: 38, borderRadius: 12, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  subTopBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 1 },
  backPill: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 9, borderWidth: 1 },
  detailCard: { padding: 12, borderRadius: 12, borderWidth: 1, gap: 9 },
  sourceTag: { paddingHorizontal: 6, paddingVertical: 1.5, borderRadius: 6, borderWidth: 1 },
  noteInset: { padding: 8, borderRadius: 8, borderWidth: 1, borderLeftWidth: 3, gap: 3 },
});
