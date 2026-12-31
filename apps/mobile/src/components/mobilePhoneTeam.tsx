import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  BOT_SPECIALTY_MAX_CHARS, PROJECT_BOT_LIMITS, phoneTeamIdentity, samePhoneTeamIdentity,
  type CollabBotLinkedSpace, type PhoneTeamContact, type PhoneTeamSummary,
} from "@herdr-pocket/protocol";
import {
  mobileSeatName, mobileTeamError, phoneTeamRoomName, type MobilePhoneSeat,
} from "../lib/mobilePhoneTeam";
import { createMobileBotRoomMessageRequestId } from "../lib/mobilePhoneTeamRequest";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import { fonts } from "../theme/tokens";
import { MobileCollabBotSpacePicker } from "./MobileCollabBotSpacePicker";
import type { MobileTeam } from "./mobilePhoneTeamSession";
import { MobileTeamThread } from "./mobilePhoneTeamThread";

type Base = {
  team: MobileTeam; seats: readonly MobilePhoneSeat[]; skin: MobilePhoneSkinPalette; select: (id: string) => void;
};

function Action({ skin, label, onPress, id, disabled, active }: {
  skin: MobilePhoneSkinPalette; label: string; onPress: () => void; id?: string; disabled?: boolean; active?: boolean;
}) {
  return (
    <Pressable testID={id} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled}
      style={({ pressed }) => [styles.action, { opacity: disabled ? 0.5 : pressed ? 0.75 : 1,
        backgroundColor: active ? skin.bubbleOwner : skin.surfaceSoft, borderColor: active ? skin.bubbleOwner : skin.line }]}>
      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: active ? skin.bubbleOwnerInk : skin.ink }}>{label}</Text>
    </Pressable>
  );
}

function Badge({ skin, count }: { skin: MobilePhoneSkinPalette; count: number }) {
  return count > 0 ? (
    <Text style={[styles.badge, { color: skin.unread, backgroundColor: skin.unreadSoft }]}>{count > 99 ? "99+" : count}</Text>
  ) : null;
}

export function MobileTeamSeats({ team, seats, skin, select, inboxUnread }: Base & { inboxUnread?: ReadonlyMap<string, number> }) {
  return (
    <View style={styles.row}>
      <Action id="mobile-phone-team-contacts" skin={skin} label="通讯录" onPress={() => team.visit({ kind: "contacts" })} />
      {seats.length > 1 || team.self.id !== "main" ? (
        <ScrollView testID="phone-assistant-switcher" horizontal showsHorizontalScrollIndicator={false}
          style={{ flex: 1 }} contentContainerStyle={{ gap: 5 }}>
          {seats.map(a => {
            const selected = samePhoneTeamIdentity(a, team.self);
            const name = mobileSeatName(a, seats);
            const count = (team.unreadById[a.id] ?? 0) + (inboxUnread?.get(a.id) ?? 0);
            return (
              <Pressable key={a.id} testID={"phone-assistant-seat-" + a.id} accessibilityRole="tab"
                accessibilityState={{ selected }} accessibilityLabel={"切换到" + name + "的手机"} onPress={() => select(a.id)}
                style={[styles.row, styles.action, { maxWidth: 180, backgroundColor: selected ? skin.onlineSoft : skin.surfaceSoft,
                  borderColor: selected ? skin.online : skin.line }]}>
                <View style={{ flexShrink: 1 }}>
                  <Text numberOfLines={1} style={{ color: skin.ink, fontFamily: fonts.bodyBold, fontSize: 12 }}>{name}</Text>
                  <Text numberOfLines={1} style={{ color: skin.muted, fontSize: 10 }}>{a.role}</Text>
                </View>
                <Badge skin={skin} count={count} />
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

export function MobileTeamRoomRow({ team, seats, skin, room }: Omit<Base, "select"> & { room: PhoneTeamSummary }) {
  const group = room.kind === "group";
  const name = phoneTeamRoomName(room, team.self, seats, team.rooms);
  const date = new Date(room.updatedAt);
  return (
    <Pressable testID={"mobile-phone-team-room-" + room.roomId} accessibilityRole="button" accessibilityLabel={"打开" + name}
      onPress={() => team.visit({ kind: "thread", id: room.roomId, returnToContacts: team.route?.kind === "contacts" })}
      style={({ pressed }) => [styles.entry, { backgroundColor: pressed ? skin.surfaceSoft : skin.screen, borderColor: skin.line }]}>
      <MaterialCommunityIcons name={group ? "account-group-outline" : "account-outline"} size={22} color={skin.online} />
      <View style={styles.meta}>
        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: skin.ink }}>{name}</Text>
        <Text numberOfLines={1} style={{ color: skin.muted, fontSize: 12 }}>
          {group ? "内部群聊" : "助理私聊"}{room.preview ? " · " + room.preview : ""}
        </Text>
      </View>
      <View style={{ alignItems: "flex-end", gap: 3 }}>
        {room.updatedAt > 0 && Number.isFinite(date.getTime()) ? (
          <Text style={{ fontSize: 11, color: skin.muted }}>{date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</Text>
        ) : null}
        <Badge skin={skin} count={room.unread} />
      </View>
    </Pressable>
  );
}

const address = (member: PhoneTeamContact) => JSON.stringify(phoneTeamIdentity(member));

function Directory({ team, seats, skin, select, partners }: Base & { partners: () => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [linkedSpaces, setLinkedSpaces] = useState<CollabBotLinkedSpace[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const lock = useRef(false);
  const alive = useRef(false);
  const attempt = useRef<{ signature: string; id: string } | null>(null);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const main = team.self.id === "main";
  const group = main && team.route?.kind === "group";
  const creating = main && team.route?.kind === "create";
  const selection = team.contacts.filter(m => picked.includes(address(m))).map(phoneTeamIdentity);
  const run = async (peer?: PhoneTeamContact) => {
    if (lock.current || !team.data) return;
    if (creating && !confirm) { setConfirm(true); return; }
    lock.current = true;
    setBusy(true);
    setError("");
    const signature = JSON.stringify([name.trim(), specialty.trim(), linkedSpaces, selection]);
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: createMobileBotRoomMessageRequestId("team") };
    const requestId = attempt.current.id;
    try {
      if (creating) {
        const bot = await team.create({
          name,
          specialty,
          confirmed: confirm,
          projectId: "helper-" + requestId.slice(-30).toLowerCase(),
          ...(linkedSpaces.length ? { linkedSpaces } : {}),
        });
        if (alive.current) {
          setNotice("已创建" + bot.name + "，返回通讯录查看。");
          setConfirm(false);
        }
      } else {
        if (!group && !peer) return;
        const initial = await team.exchange(group
          ? { action: "group", name: name.trim(), members: selection, requestId }
          : { action: "direct", peer: phoneTeamIdentity(peer!) });
        if (alive.current) team.visit({ kind: "thread", initial, id: initial.room.roomId, returnToContacts: true });
      }
    } catch (e) {
      if (alive.current) setError(creating ? "未确认创建结果，请重新同步通讯录后再试。" : mobileTeamError(e));
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const duplicate = creating && team.contacts.some(c => c.name.trim().normalize("NFKC").toLowerCase() === name.trim().normalize("NFKC").toLowerCase());
  const missing = !name.trim() || (group ? selection.length < 2 : !specialty.trim() || duplicate);
  const input = [styles.input, { backgroundColor: skin.surfaceSoft, color: skin.ink, borderColor: skin.line }];
  const minor = { color: skin.muted, fontSize: 12, lineHeight: 18 };
  return (
    <View testID="mobile-phone-team-directory" style={{ flex: 1 }}>
      <View style={[styles.header, { borderColor: skin.line }]}>
        <Action id="mobile-phone-team-back" label="返回" skin={skin} onPress={() => team.back()} />
        <Text numberOfLines={1} style={[styles.heading, { color: skin.ink }]}>
          {group ? "发起内部群聊" : creating ? "新建专项助理" : team.self.name + "的通讯录"}
        </Text>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
        {main && !group && !creating ? (
          <View style={[styles.row, { flexWrap: "wrap" }]}>
            <Action id="mobile-phone-team-create" label="新建专项" skin={skin} disabled={!team.data} onPress={() => team.visit({ kind: "create" })} />
            {team.contacts.length >= 2 ? (
              <Action id="mobile-phone-team-group" label="发起群聊" skin={skin} onPress={() => team.visit({ kind: "group" })} />
            ) : null}
            <Action id="mobile-phone-partners" label="伙伴通讯录" skin={skin} onPress={partners} />
          </View>
        ) : null}
        {team.error || error ? (
          <View style={styles.row}>
            <Text style={[styles.meta, minor]}>{team.error || error}</Text>
            <Action label="重新同步" id="mobile-phone-team-retry" skin={skin} onPress={() => { setError(""); team.retry(); }} />
          </View>
        ) : null}
        {!team.data && !team.error ? <Text style={minor}>正在同步通讯录…</Text> : null}
        {(group || creating) && !notice ? (
          <>
            <TextInput testID="mobile-phone-team-name" style={input} placeholderTextColor={skin.muted} value={name}
              placeholder={group ? "群聊名称" : "助理名称"} accessibilityLabel={group ? "群聊名称" : "助理名称"}
              editable={!busy && !confirm} onChangeText={setName} maxLength={PROJECT_BOT_LIMITS.maxNameChars} />
            {creating ? (
              <>
                <TextInput testID="mobile-phone-team-specialty" style={input} placeholderTextColor={skin.muted}
                  accessibilityLabel="专项职责" placeholder="专项职责" maxLength={BOT_SPECIALTY_MAX_CHARS}
                  value={specialty} editable={!busy && !confirm} onChangeText={setSpecialty} />
                <MobileCollabBotSpacePicker
                  compact
                  skin={skin}
                  value={linkedSpaces}
                  onChange={setLinkedSpaces}
                  disabled={busy || confirm}
                  testIDPrefix="mobile-phone-team-space-picker"
                />
                <Text style={minor}>{duplicate ? "已有同名助理，请换个名字。" : "将创建常驻助理，双方自动成为联系人。可按需关联已有工作空间。"}</Text>
                {confirm ? <Action label="修改" skin={skin} disabled={busy} onPress={() => setConfirm(false)} /> : null}
              </>
            ) : <Text style={minor}>仅限内部助理。已选 {selection.length} 位，至少选 2 位。</Text>}
          </>
        ) : null}
        {notice ? <Text style={minor}>{notice}</Text> : null}
        {!creating && team.data ? (
          <>
            {!group ? <Text style={minor}>{team.contacts.length ? "助理联系人" : "还没有其他助理"}</Text> : null}
            {team.contacts.map(peer => {
              const id = address(peer), chosen = picked.includes(id);
              const seat = seats.find(a => samePhoneTeamIdentity(a, peer));
              const label = mobileSeatName(seat ?? peer, seats);
              return (
                <View style={[styles.entry, { borderColor: skin.line }]} key={id}>
                  <Pressable testID={"mobile-phone-team-contact-" + peer.id} accessibilityRole={group ? "checkbox" : "button"}
                    accessibilityLabel={label} accessibilityState={group ? { checked: chosen } : undefined} disabled={busy}
                    style={[styles.row, { flex: 1, minHeight: 44 }]}
                    onPress={() => group ? setPicked(old => old.includes(id) ? old.filter(k => k !== id) : [...old, id]) : void run(peer)}>
                    <MaterialCommunityIcons name={group ? chosen ? "checkbox-marked" : "checkbox-blank-outline" : "account-outline"}
                      size={21} color={skin.online} />
                    <View style={styles.meta}>
                      <Text numberOfLines={1} style={{ color: skin.ink, fontFamily: fonts.bodyBold, fontSize: 14 }}>{label}</Text>
                      <Text numberOfLines={1} style={minor}>{!peer.enabled ? "已停用" : peer.specialty || seat?.role || "专项助理"}</Text>
                    </View>
                  </Pressable>
                  {!group && seat?.authorized ? (
                    <Action id={"mobile-phone-team-switch-" + peer.id} label="查看手机" skin={skin} onPress={() => select(peer.id)} />
                  ) : null}
                </View>
              );
            })}
            {!group ? team.rooms.filter(r => r.kind === "group").map(room => (
              <MobileTeamRoomRow key={room.roomId} room={room} seats={seats} team={team} skin={skin} />
            )) : null}
          </>
        ) : null}
        {creating || group ? (
          <Action id="mobile-phone-team-confirm" label={notice ? "返回通讯录" : group ? "创建群聊" : confirm ? "确认新建" : "下一步"}
            skin={skin} active disabled={!notice && (busy || missing || !team.data)}
            onPress={() => notice ? team.back() : void run()} />
        ) : null}
      </ScrollView>
    </View>
  );
}

export function MobileTeamPane(props: Base & { partners: () => void }) {
  const route = props.team.route;
  if (!route) return null;
  return route.kind === "thread"
    ? <MobileTeamThread key={JSON.stringify([props.team.scope, route.id])} {...props} roomId={route.id} initial={route.initial} />
    : <Directory key={JSON.stringify([props.team.scope, route.kind])} {...props} />;
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  header: { flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  heading: { fontFamily: fonts.bodyBold, fontSize: 15, flex: 1 },
  entry: { flexDirection: "row", alignItems: "center", paddingVertical: 8, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  meta: { flex: 1, minWidth: 0, gap: 3 },
  body: { padding: 12, gap: 10 },
  badge: { textAlign: "center", borderRadius: 9, paddingHorizontal: 5, minWidth: 18, fontSize: 11, fontFamily: fonts.bodyBold },
  input: { paddingHorizontal: 11, paddingVertical: 9, fontSize: 14, borderRadius: 10, borderWidth: 1, minHeight: 44 },
  action: { paddingHorizontal: 10, paddingVertical: 6, alignItems: "center", justifyContent: "center",
    minHeight: 40, borderRadius: 10, borderWidth: 1 },
});
