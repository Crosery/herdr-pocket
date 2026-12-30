import { useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { PROJECT_BOT_LIMITS, type BotRoomReplyMode, type ProjectBotRecord } from "@herdr-pocket/protocol";
import { createMobileBotRoom, useMobileBotCollaboration } from "../../lib/mobileBotCollaborationClient";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { useSettings } from "../../lib/store";
import { fonts, radius, type Palette } from "../../theme/tokens";

export function mobileRoomRosterKey(bots: readonly ProjectBotRecord[]) {
  const { server, deviceId } = useSettings.getState();
  return JSON.stringify([server, deviceId, bots.map(bot => [bot.projectId, bot.createdAt, bot.name])]);
}

export function MobilePhoneTeamRoomCreator({
  palette: p, bots, modes, onDismiss, onCancel, onError,
}: {
  palette: Palette;
  bots: ProjectBotRecord[];
  modes: ReadonlyArray<{ value: BotRoomReplyMode; label: string }>;
  onDismiss: () => void;
  onCancel: () => void;
  onError: (message: string) => void;
}) {
  const [name, setName] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [lead, setLead] = useState<string>();
  const [mode, setMode] = useState<BotRoomReplyMode>("lead");
  const [saving, setSaving] = useState(false);
  const pending = useRef(false), mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const roster = mobileRoomRosterKey(bots);
  const available = () => mounted.current && roster === mobileRoomRosterKey(
    useMobileProjectBots.getState().overview?.projects.map(e => e.bot) ?? []);
  const valid = !!name.trim() && !!lead && members.includes(lead) &&
    bots.filter(bot => members.includes(bot.projectId)).length === members.length;
  const create = async () => {
    if (pending.current || !valid || !lead || !available()) return;
    pending.current = true;
    setSaving(true);
    try {
      const room = await createMobileBotRoom({
        name: name.trim(), memberBotIds: members, leadBotId: lead, replyMode: mode,
      }, { beforeSend: available });
      if (available() && useMobileBotCollaboration.getState().activeRoomId === room.roomId) onDismiss();
    } catch (err) {
      if (available()) onError((err as Error).message || "创建房间失败");
    } finally {
      pending.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  return (
    <View style={[styles.card, { backgroundColor: p.surface2, borderColor: p.divider }]}>
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>新建多助理协作房间</Text>
      <TextInput testID="experimental-create-room-name" value={name} editable={!saving} onChangeText={setName}
        maxLength={PROJECT_BOT_LIMITS.maxNameChars} placeholder="房间名称，例如：发版评审室" placeholderTextColor={p.faint}
        style={[styles.input, { backgroundColor: p.surface, borderColor: p.divider, color: p.ink }]} />
      <Text style={{ color: p.muted, fontSize: 12 }}>
        {bots.length ? "选择成员并指定一位主理人。所有已选成员均能看到房间消息。" : "请先创建一位协作助理。"}
      </Text>
      {bots.map(bot => {
        const id = bot.projectId, picked = members.includes(id);
        const label = bots.some(other => other !== bot && other.name === bot.name) ? bot.name + " · " + id : bot.name;
        return <View key={id} style={styles.row}>
          <Pressable accessibilityRole="checkbox" testID={"experimental-create-member-" + id}
            accessibilityState={{ checked: picked, disabled: saving }} accessibilityLabel={"选择成员 " + label}
            disabled={saving} style={[styles.row, { flex: 1, minWidth: 0 }]} onPress={() => {
              setMembers(prev => picked ? prev.filter(i => i !== id) : [...new Set([...prev, id])]);
              if (picked && lead === id) setLead(undefined);
            }}>
            <MaterialCommunityIcons name={picked ? "checkbox-marked" : "checkbox-blank-outline"} size={20} color={picked ? p.primary : p.muted} />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink }}>{label}</Text>
          </Pressable>
          {picked && <Pressable testID={"experimental-create-lead-" + id} disabled={saving}
            accessibilityRole="radio" accessibilityLabel={"主理人 " + label} accessibilityState={{ checked: lead === id }}
            onPress={() => setLead(id)} style={[styles.pill, { backgroundColor: lead === id ? p.primary : p.surface }]}>
            <Text style={{ color: lead === id ? p.onPrimary : p.ink }}>{lead === id ? "主理人" : "设为主理人"}</Text>
          </Pressable>}
        </View>;
      })}
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {modes.map(m => <Pressable key={m.value} disabled={saving} accessibilityRole="radio" accessibilityState={{ checked: mode === m.value }}
          onPress={() => setMode(m.value)} style={[styles.pill, { backgroundColor: mode === m.value ? p.primary : p.surface }]}>
          <Text style={{ color: mode === m.value ? p.onPrimary : p.ink, fontSize: 12 }}>{m.label}</Text>
        </Pressable>)}
      </View>
      <View style={[styles.row, { justifyContent: "flex-end" }]}>
        <Pressable accessibilityRole="button" disabled={saving} onPress={onCancel} style={styles.pill}>
          <Text style={{ color: p.muted }}>取消</Text>
        </Pressable>
        <Pressable accessibilityRole="button" testID="experimental-create-room-submit" disabled={!valid || saving}
          onPress={() => void create()} style={[styles.pill, { backgroundColor: p.primary, opacity: valid && !saving ? 1 : 0.55 }]}>
          {saving ? <ActivityIndicator size="small" color={p.onPrimary} /> : <Text style={{ color: p.onPrimary }}>创建房间</Text>}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { padding: 14, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  input: { paddingHorizontal: 12, paddingVertical: 10, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", alignItems: "center", minHeight: 44, gap: 6 },
  pill: { minHeight: 40, justifyContent: "center", paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill },
});
