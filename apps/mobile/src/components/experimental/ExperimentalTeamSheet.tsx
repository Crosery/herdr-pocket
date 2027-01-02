/**
 * Extracted cohesive Team & Conversations sheet for `ExperimentalAssistantHub`.
 * - Keeps the create-room CTA pinned below the inner scroll list inside `experimental-team-sheet-body`
 *   so short viewports (640 / 720 / 768) never half-clip it while keeping full scrollability.
 * - Renders real main companion avatar alongside `ProjectPortrait` specialist avatars.
 */
import { memo, useEffect, useState, type ComponentType } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { resolveBotLinkedSpaces, type CollabBotLinkedSpace } from "@herdr-pocket/protocol";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { useMobileBotCollaboration, type BotRoomReplyMode } from "../../lib/mobileBotCollaborationClient";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { useSettings } from "../../lib/store";
import { fonts, radius, space, type Palette } from "../../theme/tokens";
import { MobileCollabBotLinkedSpaceChips, MobileCollabBotSpaceEditorCard, buildMobileLinkedSpaceSettingsPatch } from "../MobileCollabBotSpacePicker";
import type { MobileFeishuBotCardProps } from "../MobileFeishuBotCard";
import { ProjectPortrait } from "../ProjectPortrait";
import { selectConversation } from "./AssistantConversationStrip";
import { ExpSheet } from "./ExpSheet";
import { MobilePhoneTeamRoomCreator, mobileRoomRosterKey } from "./mobilePhoneTeamRoomCreator";
import type { PhoneHeroProps } from "./PhoneAssistantHero";

export const ASSISTANT_ROOM_REPLY_MODES: ReadonlyArray<{ value: BotRoomReplyMode; label: string }> = [
  { value: "lead", label: "主理人回复" },
  { value: "mentions", label: "点名回复" },
  { value: "all", label: "全员回复" },
];

export const ExperimentalTeamSheet = memo(function ExperimentalTeamSheet({
  palette: p,
  assistantName,
  activeRoomId,
  renderCompanion,
  onDismiss,
  onError,
}: {
  palette: Palette;
  assistantName: string;
  activeRoomId: string | null;
  renderCompanion: PhoneHeroProps["renderCompanion"];
  onDismiss: () => void;
  onError: (msg: string) => void;
}) {
  const projectOverview = useMobileProjectBots((s) => s.overview);
  const rooms = useMobileBotCollaboration((s) => s.rooms);
  const [createRoomMode, setCreateRoomMode] = useState(false);
  const [feishuBotId, setFeishuBotId] = useState<string | null>(null);
  const [spaceBotId, setSpaceBotId] = useState<string | null>(null);
  const [deleteBotId, setDeleteBotId] = useState<string | null>(null);
  const [deletingBotId, setDeletingBotId] = useState<string | null>(null);
  const [FeishuCardComp, setFeishuCardComp] = useState<ComponentType<MobileFeishuBotCardProps> | null>(null);

  const handleConfirmDeleteBot = async (botId: string) => {
    if (deletingBotId) return;
    setDeletingBotId(botId);
    try {
      const deletingActiveDirect = Boolean(
        activeRoomId &&
          (activeRoomId === `direct:${botId}` ||
            rooms.some((r) => r.roomId === activeRoomId && r.kind === "direct" && r.directBotId === botId)),
      );
      const { deleteMobileProjectBot } = await import("../../lib/mobileProjectBotClient");
      await deleteMobileProjectBot(botId);
      if (deletingActiveDirect) {
        useMobileBotCollaboration.getState().setActiveRoomId(null);
      }
      setDeleteBotId(null);
    } catch (err) {
      onError(err instanceof Error && err.message.trim() ? err.message.trim() : "删除协作助理失败，请重试");
    } finally {
      setDeletingBotId(null);
    }
  };

  const jumpToLinkedSpace = (sp: CollabBotLinkedSpace) => {
    const st = useSettings.getState();
    st.set(buildMobileLinkedSpaceSettingsPatch(sp, st.hostFilter));
    onDismiss();
    router.navigate("/(tabs)/agents");
  };

  useEffect(() => {
    if (!feishuBotId || FeishuCardComp) return;
    let alive = true;
    void import("../MobileFeishuBotCard")
      .then((m) => {
        if (alive) setFeishuCardComp(() => m.MobileFeishuBotCard);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [feishuBotId, FeishuCardComp]);

  const projects = projectOverview?.projects ?? [];
  const bots = projects.map((e) => e.bot);

  const renderCheckBadge = () => (
    <View style={[styles.teamCheckBadge, { backgroundColor: p.primary }]}>
      <MaterialCommunityIcons name="check" size={13} color={p.onPrimary} />
    </View>
  );

  return (
    <ExpSheet
      palette={p}
      visible
      scroll={false}
      onDismiss={onDismiss}
      title="团队与对话"
      sub="切换主助理、专职助理或多助理协作房间"
    >
      <View testID="experimental-team-sheet-body" style={styles.body}>
        <ScrollView
          style={styles.listScroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.listContent}
        >
          <View style={styles.section}>
            <Text style={[styles.teamSectionLabel, { color: p.faint }]}>助理</Text>
            <View style={[styles.teamGroupCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              <Pressable
                testID="experimental-team-main-row"
                accessibilityRole="button"
                accessibilityLabel={activeRoomId ? `返回 ${assistantName} 主对话` : `${assistantName}，主助理`}
                accessibilityState={{ selected: !activeRoomId }}
                onPress={() => {
                  useMobileBotCollaboration.getState().setActiveRoomId(null);
                  onDismiss();
                }}
                style={({ pressed }) => [
                  styles.teamRow,
                  {
                    backgroundColor: !activeRoomId
                      ? p.accentContainer
                      : pressed
                        ? p.surface3
                        : "transparent",
                  },
                ]}
              >
                <View style={[styles.teamAvatarFrame, { backgroundColor: p.surface, borderColor: p.divider }]}>
                  {renderCompanion(40)}
                </View>
                <View style={styles.rowText}>
                  <View style={styles.rowTitleLine}>
                    <Text numberOfLines={1} style={[styles.mainName, { color: p.ink }]}>
                      {assistantName}
                    </Text>
                    <View
                      style={[
                        styles.teamRolePill,
                        { backgroundColor: !activeRoomId ? p.surface : p.accentContainer },
                      ]}
                    >
                      <Text style={[styles.roleText, { color: p.accentText }]}>主助理</Text>
                    </View>
                  </View>
                  <Text numberOfLines={1} style={[styles.subText, { color: p.muted }]}>
                    日常规划、跨机调度与提醒
                  </Text>
                </View>
                {!activeRoomId ? (
                  renderCheckBadge()
                ) : (
                  <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
                )}
              </Pressable>

              {projects.map((entry) => {
                const needsCount = entry.counts.needs_you ?? 0;
                const botAccent = entry.bot.color?.trim() || p.accentText;
                const subtitle = entry.bot.soulSummary?.trim() || "专职助理";
                const linkedSpaces = resolveBotLinkedSpaces(entry.bot);
                return (
                  <View key={entry.bot.projectId}>
                    <View style={[styles.teamInsetDivider, { backgroundColor: p.divider }]} />
                    <Pressable
                      testID={`experimental-team-bot-${entry.bot.projectId}`}
                      accessibilityRole="button"
                      onPress={() => {
                        onDismiss();
                        void selectConversation(entry.bot.projectId, onError);
                      }}
                      style={({ pressed }) => [
                        styles.teamRow,
                        { backgroundColor: pressed ? p.surface3 : "transparent" },
                      ]}
                    >
                      <View style={[styles.teamAvatarFrame, { backgroundColor: p.surface, borderColor: botAccent }]}>
                        <ProjectPortrait palette={p} bot={entry.bot} size={space.xxxl} />
                      </View>
                      <View style={styles.rowText}>
                        <Text numberOfLines={1} style={[styles.botName, { color: p.ink }]}>
                          {entry.bot.name}
                        </Text>
                        <Text numberOfLines={1} style={[styles.subText, { color: p.muted }]}>
                          {subtitle}
                        </Text>
                      </View>
                      {needsCount > 0 ? (
                        <View
                          testID={`experimental-team-bot-badge-${entry.bot.projectId}`}
                          style={[styles.teamCountPill, { backgroundColor: p.accentContainer }]}
                        >
                          <Text style={[styles.countText, { color: p.accentText }]}>
                            {needsCount} 待处理
                          </Text>
                        </View>
                      ) : null}
                      <Pressable
                        testID={`experimental-team-bot-spaces-${entry.bot.projectId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${entry.bot.name} 关联空间`}
                        hitSlop={6}
                        onPress={() =>
                          setSpaceBotId((cur) => (cur === entry.bot.projectId ? null : entry.bot.projectId))
                        }
                        style={[
                          styles.teamRolePill,
                          {
                            backgroundColor:
                              spaceBotId === entry.bot.projectId ? p.primary : p.accentContainer,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.roleText,
                            {
                              color:
                                spaceBotId === entry.bot.projectId ? p.onPrimary : p.accentText,
                            },
                          ]}
                        >
                          {linkedSpaces.length ? `空间 ${linkedSpaces.length}` : "空间"}
                        </Text>
                      </Pressable>
                      <Pressable
                        testID={`experimental-team-bot-feishu-${entry.bot.projectId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${entry.bot.name} 飞书机器人`}
                        hitSlop={6}
                        onPress={() =>
                          setFeishuBotId((cur) => (cur === entry.bot.projectId ? null : entry.bot.projectId))
                        }
                        style={[
                          styles.teamRolePill,
                          {
                            backgroundColor:
                              feishuBotId === entry.bot.projectId ? p.primary : p.accentContainer,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.roleText,
                            {
                              color:
                                feishuBotId === entry.bot.projectId ? p.onPrimary : p.accentText,
                            },
                          ]}
                        >
                          飞书
                        </Text>
                      </Pressable>
                      <Pressable
                        testID={`experimental-team-bot-delete-${entry.bot.projectId}`}
                        accessibilityRole="button"
                        accessibilityLabel={`删除 ${entry.bot.name}`}
                        hitSlop={6}
                        disabled={deletingBotId !== null}
                        onPress={() => {
                          setSpaceBotId(null);
                          setFeishuBotId(null);
                          setDeleteBotId((cur) => (cur === entry.bot.projectId ? null : entry.bot.projectId));
                        }}
                        style={[
                          styles.teamDeletePill,
                          {
                            backgroundColor:
                              deleteBotId === entry.bot.projectId ? p.error : p.errorContainer,
                            opacity: deletingBotId && deletingBotId !== entry.bot.projectId ? 0.5 : 1,
                          },
                        ]}
                      >
                        <MaterialCommunityIcons
                          name="trash-can-outline"
                          size={15}
                          color={deleteBotId === entry.bot.projectId ? p.onPrimary : p.error}
                        />
                      </Pressable>
                      <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
                    </Pressable>
                    {deleteBotId === entry.bot.projectId ? (
                      <View
                        testID={`experimental-team-bot-delete-confirm-${entry.bot.projectId}`}
                        style={[
                          styles.deleteConfirmCard,
                          { backgroundColor: p.errorContainer, borderColor: p.errorBorder },
                        ]}
                      >
                        <Text style={[styles.deleteConfirmTitle, { color: p.error }]}>
                          永久删除「{entry.bot.name}」？
                        </Text>
                        <Text style={[styles.deleteConfirmDesc, { color: p.muted }]}>
                          将永久删除全部话题、专属记忆、工作笔记、巡检与绑定，无法恢复。
                        </Text>
                        <View style={styles.deleteConfirmActions}>
                          <Pressable
                            testID={`experimental-team-bot-delete-cancel-${entry.bot.projectId}`}
                            accessibilityRole="button"
                            disabled={deletingBotId === entry.bot.projectId}
                            onPress={() => setDeleteBotId(null)}
                            style={[
                              styles.deleteConfirmBtn,
                              { backgroundColor: p.surface, borderColor: p.divider, borderWidth: 1 },
                            ]}
                          >
                            <Text style={[styles.deleteConfirmBtnText, { color: p.ink }]}>取消</Text>
                          </Pressable>
                          <Pressable
                            testID={`experimental-team-bot-delete-ok-${entry.bot.projectId}`}
                            accessibilityRole="button"
                            disabled={deletingBotId === entry.bot.projectId}
                            onPress={() => void handleConfirmDeleteBot(entry.bot.projectId)}
                            style={[
                              styles.deleteConfirmBtn,
                              {
                                backgroundColor: p.error,
                                opacity: deletingBotId === entry.bot.projectId ? 0.65 : 1,
                              },
                            ]}
                          >
                            <Text style={[styles.deleteConfirmBtnText, { color: p.onPrimary }]}>
                              {deletingBotId === entry.bot.projectId ? "正在删除…" : "确认删除"}
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : null}
                    {linkedSpaces.length > 0 && spaceBotId !== entry.bot.projectId ? (
                      <View style={styles.chipInset}>
                        <MobileCollabBotLinkedSpaceChips
                          compact
                          palette={p}
                          spaces={linkedSpaces}
                          onPressSpace={jumpToLinkedSpace}
                        />
                      </View>
                    ) : null}
                    {spaceBotId === entry.bot.projectId ? (
                      <View style={styles.inlineEditorInset}>
                        <MobileCollabBotSpaceEditorCard
                          bot={entry.bot}
                          palette={p}
                          onSaved={() => setSpaceBotId(null)}
                          onCancel={() => setSpaceBotId(null)}
                        />
                      </View>
                    ) : null}
                    {feishuBotId === entry.bot.projectId && FeishuCardComp ? (
                      <View style={styles.inlineEditorInset}>
                        <FeishuCardComp
                          targetKind="project"
                          botId={entry.bot.projectId}
                          assistantName={entry.bot.name}
                          assistantDesc={entry.bot.soulSummary}
                          palette={p}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>

          {rooms.length > 0 ? (
            <View style={styles.section}>
              <Text style={[styles.teamSectionLabel, { color: p.faint }]}>多助理协作房间</Text>
              <View style={[styles.teamGroupCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
                {rooms.map((room, idx) => {
                  const isSelected = activeRoomId === room.roomId;
                  const modeLabel =
                    ASSISTANT_ROOM_REPLY_MODES.find((m) => m.value === room.replyMode)?.label ?? "主理人回复";
                  return (
                    <View key={room.roomId}>
                      {idx > 0 ? (
                        <View style={[styles.teamInsetDivider, { backgroundColor: p.divider }]} />
                      ) : null}
                      <Pressable
                        testID={`experimental-team-room-${room.roomId}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: isSelected }}
                        onPress={() => {
                          useMobileBotCollaboration.getState().setActiveRoomId(room.roomId);
                          onDismiss();
                        }}
                        style={({ pressed }) => [
                          styles.teamRow,
                          {
                            backgroundColor: isSelected
                              ? p.accentContainer
                              : pressed
                                ? p.surface3
                                : "transparent",
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.teamAvatarFrame,
                            {
                              backgroundColor: isSelected ? p.primary : p.surface,
                              borderColor: isSelected ? p.primary : p.divider,
                            },
                          ]}
                        >
                          <MaterialCommunityIcons
                            name="account-group-outline"
                            size={19}
                            color={isSelected ? p.onPrimary : p.accentText}
                          />
                        </View>
                        <View style={styles.rowText}>
                          <Text numberOfLines={1} style={[styles.botName, { color: p.ink }]}>
                            {room.name}
                          </Text>
                          <Text numberOfLines={1} style={[styles.subText, { color: p.muted }]}>
                            {room.memberBotIds.length} 位助理 · {modeLabel}
                          </Text>
                        </View>
                        {isSelected ? (
                          renderCheckBadge()
                        ) : (
                          <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
                        )}
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            </View>
          ) : null}

          {createRoomMode ? (
            <MobilePhoneTeamRoomCreator
              key={mobileRoomRosterKey(bots)}
              palette={p}
              bots={bots}
              modes={ASSISTANT_ROOM_REPLY_MODES}
              onCancel={() => setCreateRoomMode(false)}
              onDismiss={onDismiss}
              onError={onError}
            />
          ) : null}
        </ScrollView>

        {!createRoomMode ? (
          <View style={[styles.teamFooterPin, { borderTopColor: p.divider }]}>
            <Pressable
              testID="experimental-team-add-room"
              accessibilityRole="button"
              onPress={() => setCreateRoomMode(true)}
              style={({ pressed }) => [
                styles.teamActionRow,
                { backgroundColor: pressed ? p.surface3 : p.surface2, borderColor: p.divider },
              ]}
            >
              <View style={[styles.teamAddBadge, { backgroundColor: p.accentContainer }]}>
                <MaterialCommunityIcons name="plus" size={18} color={p.accentText} />
              </View>
              <View style={styles.actionText}>
                <Text style={[styles.actionTitle, { color: p.ink }]}>新建多助理协作房间</Text>
                <Text numberOfLines={1} style={[styles.actionSub, { color: p.muted }]}>
                  让多位专职助理在同一房间协同推进
                </Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
            </Pressable>
          </View>
        ) : null}
      </View>
    </ExpSheet>
  );
});

const styles = StyleSheet.create({
  body: { flexShrink: 1, minHeight: 0, gap: 10 },
  listScroll: { flexShrink: 1, minHeight: 0 },
  listContent: {
    paddingHorizontal: space.lg,
    paddingTop: space.sm,
    paddingBottom: space.xs,
    gap: 14,
  },
  section: { gap: 6 },
  teamSectionLabel: { fontSize: 11.5, fontFamily: fonts.bodySemi, paddingHorizontal: 4, letterSpacing: 0.2 },
  teamGroupCard: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  teamRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 11, minHeight: 62 },
  teamInsetDivider: { height: StyleSheet.hairlineWidth, marginLeft: 66 },
  teamAvatarFrame: { width: 40, height: 40, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, alignItems: "center", justifyContent: "center", overflow: "hidden", flexShrink: 0 },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  rowTitleLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  mainName: { fontFamily: fonts.bodyBold, fontSize: 15 },
  botName: { fontFamily: fonts.bodySemi, fontSize: 14.5 },
  subText: { fontSize: 12 },
  roleText: { fontFamily: fonts.bodySemi, fontSize: 10.5 },
  countText: { fontFamily: fonts.bodyBold, fontSize: 11 },
  teamRolePill: { minHeight: 32, justifyContent: "center", paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.pill, flexShrink: 0 },
  teamDeletePill: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  deleteConfirmCard: { marginHorizontal: 12, marginBottom: 12, padding: 12, borderRadius: 12, borderWidth: 1, gap: 6 },
  deleteConfirmTitle: { fontFamily: fonts.bodyBold, fontSize: 13.5 },
  deleteConfirmDesc: { fontFamily: fonts.body, fontSize: 12, lineHeight: 17 },
  deleteConfirmActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 },
  deleteConfirmBtn: { minHeight: 34, paddingHorizontal: 14, borderRadius: radius.sm, alignItems: "center", justifyContent: "center" },
  deleteConfirmBtnText: { fontFamily: fonts.bodyBold, fontSize: 12.5 },
  teamCountPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill, flexShrink: 0 },
  teamCheckBadge: { width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  chipInset: { paddingLeft: 66, paddingRight: 14, paddingBottom: 9 },
  inlineEditorInset: { paddingHorizontal: 12, paddingBottom: 12 },
  teamFooterPin: { paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.md, borderTopWidth: StyleSheet.hairlineWidth },
  teamActionRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth },
  teamAddBadge: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  actionText: { flex: 1, minWidth: 0, gap: 1 },
  actionTitle: { fontFamily: fonts.bodyBold, fontSize: 14 },
  actionSub: { fontSize: 11.5 },
});
