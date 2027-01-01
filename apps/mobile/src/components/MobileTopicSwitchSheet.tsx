/**
 * Lightweight topic & collaboration assistant switcher sheet for Mobile Assistant Hub.
 *
 * Triggered by tapping/swiping left on the topbar assistant avatar or topic trigger:
 * switches seamlessly between the main assistant thread, 1-on-1 specialist assistant threads,
 * and multi-assistant collaboration rooms without cluttering the primary stage.
 */
import { memo, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { BotRoomRecord, BotRoomReplyMode } from "../lib/mobileBotCollaborationClient";
import { ProjectPortrait } from "./ProjectPortrait";
import { PocketSheet } from "./pocket";
import { fonts, radius, space, type Palette } from "../theme/tokens";

export interface MobileProjectBotEntry {
  readonly bot: {
    readonly projectId: string;
    readonly name: string;
    readonly avatarId?: string;
    readonly color?: string | null;
    readonly soulSummary?: string | null;
  };
  readonly counts: {
    readonly needs_you?: number;
  };
}

export const TOPIC_HEADER_SWIPE_LEFT_MIN_DX_PT = -28;
export const TOPIC_HEADER_SWIPE_HORIZONTAL_RATIO = 1.35;

export interface MobileTopicSwitchEntry {
  readonly id: string;
  readonly kind: "main" | "direct_bot" | "room";
  readonly title: string;
  readonly subtitle: string;
  readonly badgeText?: string;
  readonly accentColor?: string;
  readonly avatarId?: string;
  readonly monogram?: string;
  readonly selected: boolean;
  readonly roomId?: string;
  readonly botId?: string;
}

const REPLY_MODE_COPY: Record<BotRoomReplyMode, string> = {
  lead: "主理人回复",
  mentions: "点名回复",
  all: "全员回复",
};

/** Detects intentional left-swipe gesture on the assistant header to reveal the topic switcher. */
export function shouldOpenTopicSwitcherOnHeaderSwipe(dx: number, dy: number, vx = 0): boolean {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  if (dx >= 0) return false;
  if (Math.abs(dx) <= Math.abs(dy) * TOPIC_HEADER_SWIPE_HORIZONTAL_RATIO) return false;
  return dx <= TOPIC_HEADER_SWIPE_LEFT_MIN_DX_PT || (dx <= -16 && Number.isFinite(vx) && vx <= -0.45);
}

/**
 * Pure projection organizing Main Chat, Specialist Assistants (1v1), and Multi-Assistant Rooms
 * into a clean, deduplicated switcher list.
 */
export function buildMobileTopicSwitchEntries(input: {
  readonly assistantName: string;
  readonly statusLine?: string | null;
  readonly activeRoomId: string | null;
  readonly projects: readonly MobileProjectBotEntry[];
  readonly rooms: readonly BotRoomRecord[];
}): {
  readonly main: MobileTopicSwitchEntry;
  readonly directBots: readonly MobileTopicSwitchEntry[];
  readonly rooms: readonly MobileTopicSwitchEntry[];
} {
  const main: MobileTopicSwitchEntry = {
    id: "main",
    kind: "main",
    title: input.assistantName.trim() || "小羊",
    subtitle: input.statusLine?.trim() || "主对话 · 日常规划与调度",
    badgeText: "主对话",
    selected: !input.activeRoomId,
  };

  const directRoomByBotId = new Map<string, BotRoomRecord>();
  const groupRooms: BotRoomRecord[] = [];
  for (const room of input.rooms) {
    if (room.kind === "direct" && room.directBotId) {
      if (!directRoomByBotId.has(room.directBotId)) {
        directRoomByBotId.set(room.directBotId, room);
      }
    } else {
      groupRooms.push(room);
    }
  }

  const directBots: MobileTopicSwitchEntry[] = input.projects.map((entry) => {
    const bot = entry.bot;
    const directRoom = directRoomByBotId.get(bot.projectId);
    const needsCount = entry.counts.needs_you ?? 0;
    return {
      id: `bot:${bot.projectId}`,
      kind: "direct_bot",
      title: bot.name,
      subtitle: directRoom?.topicName
        ? `1对1 · ${directRoom.topicName}`
        : bot.soulSummary?.trim() || "专职协作助理 · 1对1 对话",
      badgeText: needsCount > 0 ? `${needsCount} 待处理` : "1对1",
      accentColor: bot.color?.trim() || undefined,
      ...(bot.avatarId ? { avatarId: bot.avatarId } : {}),
      monogram: bot.name.trim().slice(0, 1) || "助",
      selected: Boolean(directRoom && input.activeRoomId === directRoom.roomId),
      roomId: directRoom?.roomId,
      botId: bot.projectId,
    };
  });

  const rooms: MobileTopicSwitchEntry[] = groupRooms.map((room) => ({
    id: `room:${room.roomId}`,
    kind: "room",
    title: room.name,
    subtitle: `${room.memberBotIds.length} 位助理 · ${REPLY_MODE_COPY[room.replyMode] ?? "主理人回复"}`,
    selected: input.activeRoomId === room.roomId,
    roomId: room.roomId,
  }));

  return { main, directBots, rooms };
}

export interface MobileTopicSwitchSheetProps {
  readonly visible: boolean;
  readonly palette: Palette;
  readonly assistantName: string;
  readonly statusLine?: string | null;
  readonly activeRoomId: string | null;
  readonly projects: readonly MobileProjectBotEntry[];
  readonly rooms: readonly BotRoomRecord[];
  readonly renderMainAvatar?: (size: number) => ReactNode;
  readonly onSelectMain: () => void;
  readonly onSelectDirectBot: (botId: string, existingRoomId?: string) => void;
  readonly onSelectRoom: (roomId: string) => void;
  readonly onOpenCreateRoom?: () => void;
  readonly onDismiss: () => void;
}

export const MobileTopicSwitchSheet = memo(function MobileTopicSwitchSheet({
  visible,
  palette: p,
  assistantName,
  statusLine,
  activeRoomId,
  projects,
  rooms,
  renderMainAvatar,
  onSelectMain,
  onSelectDirectBot,
  onSelectRoom,
  onOpenCreateRoom,
  onDismiss,
}: MobileTopicSwitchSheetProps) {
  const sections = useMemo(
    () =>
      buildMobileTopicSwitchEntries({
        assistantName,
        statusLine,
        activeRoomId,
        projects,
        rooms,
      }),
    [activeRoomId, assistantName, projects, rooms, statusLine],
  );

  if (!visible) return null;

  const renderCheck = () => (
    <View style={[styles.checkBadge, { backgroundColor: p.primary }]}>
      <MaterialCommunityIcons name="check" size={13} color={p.onPrimary} />
    </View>
  );

  const createFooter = onOpenCreateRoom ? (
    <Pressable
      testID="mobile-topic-create-room-btn"
      accessibilityRole="button"
      onPress={() => {
        onDismiss();
        onOpenCreateRoom();
      }}
      style={({ pressed }) => [
        styles.row,
        { borderRadius: radius.md, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider },
      ]}
    >
      <View style={[styles.avatarCircle, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
        <MaterialCommunityIcons name="plus" size={18} color={p.accentText} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>新建协作话题房间</Text>
        <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>挑选专职助理共同推进子话题</Text>
      </View>
      <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
    </Pressable>
  ) : undefined;

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="切换对话与话题"
      sub="在主对话、专职助理 1对1 与协作话题间快速切换"
      footer={createFooter}
    >
      <View testID="mobile-topic-switch-sheet-body" style={{ gap: space.md, paddingBottom: space.sm }}>
        {/* Main conversation */}
        <View style={[styles.groupCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
          <Pressable
            testID="mobile-topic-item-main"
            accessibilityRole="button"
            accessibilityLabel={sections.main.selected ? `${sections.main.title}，主对话` : `返回 ${sections.main.title} 主对话`}
            accessibilityState={{ selected: sections.main.selected }}
            onPress={() => {
              onSelectMain();
              onDismiss();
            }}
            style={({ pressed }) => [
              styles.row,
              { backgroundColor: sections.main.selected ? p.accentContainer : pressed ? p.surface3 : "transparent" },
            ]}
          >
            <View style={[styles.avatarCircle, { backgroundColor: p.surface, borderColor: p.accentBorder, overflow: "hidden" }]}>
              {renderMainAvatar ? renderMainAvatar(36) : <MaterialCommunityIcons name="message-text-outline" size={18} color={p.accentText} />}
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>
                  {sections.main.title}
                </Text>
                <View style={[styles.tagPill, { backgroundColor: sections.main.selected ? p.surface : p.accentContainer }]}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.accentText }}>主对话</Text>
                </View>
              </View>
              <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
                {sections.main.subtitle}
              </Text>
            </View>
            {sections.main.selected ? renderCheck() : <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />}
          </Pressable>
        </View>

        {/* Direct 1v1 specialist assistants */}
        {sections.directBots.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.sectionLabel, { color: p.faint }]}>协作助理 · 1对1</Text>
            <View style={[styles.groupCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              {sections.directBots.map((entry, idx) => (
                <View key={entry.id}>
                  {idx > 0 ? <View style={[styles.divider, { backgroundColor: p.divider }]} /> : null}
                  <Pressable
                    testID={`mobile-topic-item-bot-${entry.botId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: entry.selected }}
                    onPress={() => {
                      if (entry.botId) onSelectDirectBot(entry.botId, entry.roomId);
                      onDismiss();
                    }}
                    style={({ pressed }) => [
                      styles.row,
                      { backgroundColor: entry.selected ? p.accentContainer : pressed ? p.surface3 : "transparent" },
                    ]}
                  >
                    <View style={[styles.avatarCircle, { backgroundColor: p.surface, borderColor: entry.accentColor || p.divider }]}>
                      <ProjectPortrait bot={{ name:entry.title, avatarId:entry.avatarId }} size={space.xxxl} palette={p} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 14.5, color: p.ink }}>
                        {entry.title}
                      </Text>
                      <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
                        {entry.subtitle}
                      </Text>
                    </View>
                    {entry.badgeText ? (
                      <View style={[styles.tagPill, { backgroundColor: p.surface }]}>
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.accentText }}>{entry.badgeText}</Text>
                      </View>
                    ) : null}
                    {entry.selected ? renderCheck() : <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />}
                  </Pressable>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {/* Multi-assistant rooms & sub-topics */}
        {sections.rooms.length > 0 ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.sectionLabel, { color: p.faint }]}>子话题与协作房间</Text>
            <View style={[styles.groupCard, { backgroundColor: p.surface2, borderColor: p.divider }]}>
              {sections.rooms.map((entry, idx) => (
                <View key={entry.id}>
                  {idx > 0 ? <View style={[styles.divider, { backgroundColor: p.divider }]} /> : null}
                  <Pressable
                    testID={`mobile-topic-item-room-${entry.roomId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: entry.selected }}
                    onPress={() => {
                      if (entry.roomId) onSelectRoom(entry.roomId);
                      onDismiss();
                    }}
                    style={({ pressed }) => [
                      styles.row,
                      { backgroundColor: entry.selected ? p.accentContainer : pressed ? p.surface3 : "transparent" },
                    ]}
                  >
                    <View style={[styles.avatarCircle, { backgroundColor: entry.selected ? p.primary : p.surface, borderColor: entry.selected ? p.primary : p.divider }]}>
                      <MaterialCommunityIcons name="forum-outline" size={17} color={entry.selected ? p.onPrimary : p.accentText} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 14.5, color: p.ink }}>
                        {entry.title}
                      </Text>
                      <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
                        {entry.subtitle}
                      </Text>
                    </View>
                    {entry.selected ? renderCheck() : <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />}
                  </Pressable>
                </View>
              ))}
            </View>
          </View>
        ) : null}

      </View>
    </PocketSheet>
  );
});

const styles = StyleSheet.create({
  sectionLabel: { fontFamily: fonts.bodyBold, fontSize: 11.5, paddingHorizontal: 4 },
  groupCard: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 11, minHeight: 54 },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 58 },
  avatarCircle: { width: 36, height: 36, borderRadius: 18, borderWidth: 1, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  tagPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, flexShrink: 0 },
  checkBadge: { width: 20, height: 20, borderRadius: 10, alignItems: "center", justifyContent: "center", flexShrink: 0 },
});
