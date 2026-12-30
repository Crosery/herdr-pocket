import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentRef } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { PHONE_TEAM_TEXT_LIMIT, samePhoneTeamIdentity, type PhoneTeamPage } from "@herdr-pocket/protocol";
import { mergePhoneTeamPage, mobileTeamError, phoneTeamRoomName, type MobilePhoneSeat, type MobileTeamDraft } from "../lib/mobilePhoneTeam";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import { fonts } from "../theme/tokens";
import type { MobileTeam } from "./mobilePhoneTeamSession";

type Props = {
  team: MobileTeam; seats: readonly MobilePhoneSeat[]; skin: MobilePhoneSkinPalette;
  roomId: string; initial?: PhoneTeamPage;
};

export function MobileTeamThread({ team, seats, skin, roomId, initial }: Props) {
  const { exchange, drafts, self, foreground, scope } = team;
  const room = team.rooms.find(r => r.roomId === roomId);
  const audience = room?.members.map(m => JSON.stringify([m.id, m.generationUid])).sort();
  const key = JSON.stringify([scope, roomId, audience]);
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(key)?.text ?? "");
  const failures = useSyncExternalStore(drafts.subscribe, () => drafts.failures(key));
  const [page, setPage] = useState(initial);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const busy = useSyncExternalStore(drafts.subscribe, () => drafts.busy(key));
  const [paging, setPaging] = useState(false);
  const [atEnd, setAtEnd] = useState(true);
  const alive = useRef(false);
  const viewport = useRef(0);
  const content = useRef(0);
  const measuredSequence = useRef<number | undefined>(undefined);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const pendingRead = useRef(0);
  const latest = room?.sequence;
  const count = page?.messages.at(-1)?.sequence;
  const accept = useCallback((data: PhoneTeamPage) => {
    if (alive.current) setPage(old => mergePhoneTeamPage(old, data));
  }, []);
  const fail = useCallback((err: unknown) => {
    if (alive.current) setError(mobileTeamError(err));
  }, []);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (latest === undefined || (page && latest <= page.room.sequence)) return;
    let active = true;
    void exchange({ roomId }).then(data => { if (active) accept(data); }, err => { if (active) fail(err); });
    return () => { active = false; };
  }, [roomId, latest, page, exchange, accept, fail, retry]);

  // Crossing the bottom of the visible list, not opening a summary or
  // receiving a notification, is the only read receipt.
  const mark = useCallback(() => {
    if (!foreground || !room?.unread || !count || !viewport.current || !content.current ||
        count !== latest || measuredSequence.current !== count || pendingRead.current >= count) return;
    pendingRead.current = count;
    void exchange({ action: "read", roomId, through: count }).then(accept, err => {
      pendingRead.current = 0;
      fail(err);
    });
  }, [foreground, room?.unread, count, latest, roomId, exchange, accept, fail]);

  const follow = useCallback(() => {
    if (!atEnd || !foreground || !viewport.current || !content.current) return;
    if (content.current <= viewport.current) mark();
    else scroll.current?.scrollToEnd({ animated: false });
  }, [atEnd, foreground, mark]);
  useEffect(() => { follow(); }, [foreground, follow, retry]);

  const send = async (failed?: MobileTeamDraft) => {
    if (!alive.current || !room || !page || !foreground) return;
    const value = drafts.begin(key, failed);
    if (!value) return;
    setError("");
    try {
      const data = await exchange({ action: "takeover", roomId, text: value.text, requestId: value.requestId });
      drafts.finish(key, value, true);
      accept(data);
    } catch (err) {
      drafts.finish(key, value, false);
      fail(err);
    }
  };
  const older = async () => {
    if (paging || !page?.before) return;
    setPaging(true);
    try { accept(await exchange({ roomId, before: page.before })); }
    catch (err) { fail(err); }
    finally { if (alive.current) setPaging(false); }
  };

  const blocked = busy || !draft.trim() || !page || !room || !foreground;
  const label = { fontFamily: fonts.bodySemi, color: skin.muted, fontSize: 11 };
  const title = room ? phoneTeamRoomName(room, self, seats, team.rooms) : "内部会话";
  return (
    <View style={{ flex: 1 }} testID="mobile-phone-team-thread">
      <View style={[styles.header, { borderColor: skin.line }]}>
        <Pressable accessibilityRole="button" testID="mobile-phone-team-back" accessibilityLabel="返回" onPress={() => team.back()} style={styles.button}>
          <MaterialCommunityIcons name="arrow-left" size={20} color={skin.ink} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text numberOfLines={1} style={{ color: skin.ink, fontSize: 15, fontFamily: fonts.bodyBold }}>{title}</Text>
          <Text style={label}>{room?.kind === "group" ? "内部群聊 · " + room.members.length + " 位成员" : "助理私聊"}</Text>
        </View>
      </View>
      {!room || error || team.error ? (
        <View style={styles.header}>
          <Text style={[label, { flex: 1 }]}>{team.error || error || "会话已不可用"}</Text>
          <Pressable testID="mobile-phone-team-retry" onPress={() => {
            setError(""); setRetry(n => n + 1);
            if (team.error || !room) team.retry();
          }} style={styles.button}>
            <Text style={{ color: skin.online }}>重新同步</Text>
          </Pressable>
        </View>
      ) : null}
      {room ? (
        <>
          <ScrollView ref={scroll} style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}
            testID="mobile-phone-team-messages" keyboardShouldPersistTaps="handled" scrollEventThrottle={48}
            maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
            onLayout={e => { viewport.current = e.nativeEvent.layout.height; follow(); }}
            onContentSizeChange={(_, h) => { measuredSequence.current = count; content.current = h; follow(); }}
            onScroll={e => {
              const { contentSize, layoutMeasurement, contentOffset } = e.nativeEvent;
              measuredSequence.current = count;
              viewport.current = layoutMeasurement.height;
              content.current = contentSize.height;
              const end = contentSize.height - layoutMeasurement.height - contentOffset.y <= 12;
              setAtEnd(end);
              if (end) mark();
            }}>
            {page?.before ? (
              <Pressable testID="mobile-phone-team-older" style={styles.button} onPress={() => void older()} disabled={paging}>
                <Text style={label}>查看更早消息</Text>
              </Pressable>
            ) : null}
            {!page?.messages.length && !error ? <Text style={label}>{page ? "还没有消息" : "正在读取消息…"}</Text> : null}
            {page?.messages.map(m => {
              const own = samePhoneTeamIdentity(self, m.sender);
              const active = room.members.some(a => samePhoneTeamIdentity(a, m.sender));
              const sender = seats.find(a => samePhoneTeamIdentity(a, m.sender))?.name || m.sender.name;
              const takeover = m.origin === "owner_takeover";
              const backgroundColor = !own ? skin.bubbleExt : takeover ? skin.bubbleOwner : skin.bubbleAsst;
              const color = !own ? skin.ink : takeover ? skin.bubbleOwnerInk : skin.bubbleAsstInk;
              return (
                <View key={m.id} testID={"mobile-phone-team-" + (own ? "outgoing" : "incoming") + "-" + m.sequence}
                  style={{ alignSelf: own ? "flex-end" : "flex-start", maxWidth: "85%", gap: 4 }}>
                  <Text style={[label, { textAlign: own ? "right" : "left" }]}>
                    {sender}{active ? "" : "（已移除）"}{takeover ? " · 机主代发" : ""}
                    {m.createdAt > 0 ? " · " + new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""}
                  </Text>
                  <View style={[styles.bubble, { backgroundColor, borderColor: own ? backgroundColor : skin.line }]}>
                    <Text selectable style={{ fontSize: 14, lineHeight: 21, color }}>{m.text}</Text>
                  </View>
                </View>
              );
            })}
            {failures.map((item, index) => (
              <View key={item.requestId} style={styles.header}>
                <Text style={[label, { flex: 1 }]} numberOfLines={3}>未确认送达 · {item.text}</Text>
                <Pressable accessibilityRole="button" accessibilityLabel={"重试原稿：" + item.text}
                  testID={index === 0 && !error && !team.error ? "mobile-phone-team-retry" : "mobile-phone-team-retry-" + item.requestId}
                  disabled={busy || !page || !foreground} onPress={() => void send(item)} style={styles.button}>
                  <Text style={{ color: skin.online }}>重试原稿</Text>
                </Pressable>
              </View>
            ))}
          </ScrollView>
          {!atEnd ? <Pressable style={styles.button} onPress={() => scroll.current?.scrollToEnd()}>
            <Text style={{ color: skin.online }}>回到最新消息</Text>
          </Pressable> : null}
          <View style={[styles.composer, { borderColor: skin.line }]}>
            <Text style={label} numberOfLines={1}>代{self.name}发言 · 仅限内部</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <TextInput style={[styles.input, { color: skin.ink, backgroundColor: skin.surfaceSoft, borderColor: skin.line }]}
                testID="mobile-phone-team-input" accessibilityLabel={"代" + self.name + "发内部消息"}
                multiline maxLength={PHONE_TEAM_TEXT_LIMIT} value={draft} placeholder="输入内部消息…" placeholderTextColor={skin.muted}
                onChangeText={value => { if (alive.current) drafts.change(key, value); }} />
              <Pressable style={[styles.button, { backgroundColor: skin.bubbleOwner, opacity: blocked ? 0.45 : 1 }]}
                accessibilityRole="button" accessibilityLabel="代发内部消息" testID="mobile-phone-team-send"
                onPress={() => void send()} disabled={blocked}>
                <MaterialCommunityIcons name="send-outline" size={19} color={skin.bubbleOwnerInk} />
              </Pressable>
            </View>
          </View>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", padding: 8, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  button: { minHeight: 42, minWidth: 42, alignItems: "center", justifyContent: "center", borderRadius: 12 },
  input: { flex: 1, minHeight: 44, maxHeight: 106, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 12, borderWidth: 1 },
  composer: { paddingHorizontal: 10, paddingVertical: 8, gap: 5, borderTopWidth: StyleSheet.hairlineWidth },
  bubble: { paddingHorizontal: 12, paddingVertical: 9, borderRadius: 13, borderWidth: StyleSheet.hairlineWidth },
});
