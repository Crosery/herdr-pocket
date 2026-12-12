import { useRef, useState } from "react";
import { TextInput, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { livePeer, peerLabel, type PeerRow } from "@herdr-pocket/protocol";
import { useLive, showAppToast } from "../lib/store";
import { MOBILE_ACTION_SIZE } from "../lib/layoutMetrics";
import { call } from "../lib/relay";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton } from "./pocket";

export function PeerMessageRow({ row }: { row: PeerRow }) {
  const p = usePalette();
  const agents = useLive((s) => s.agents);
  const target = livePeer(row.peer.sender, agents);
  const label = peerLabel(row.peer, agents);
  const [open, setOpen] = useState(false),
    [reply, setReply] = useState(false),
    [draft, setDraft] = useState(""),
    [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const latest = row.messages.at(-1)!;
  const more = row.messages.length > 1 || latest.text.length > 60 || latest.text.includes("\n");
  const current = () => livePeer(row.peer.sender, useLive.getState().agents);
  async function send() {
    if (!target || !current() || sending.current || !draft.trim()) return;
    sending.current = true;
    setBusy(true);
    try {
      await call(target.deviceId, "agent.operatorMessage", { target: row.peer.sender, text: draft });
      setDraft("");
      setReply(false);
      showAppToast(`已提交给 ${label}`);
    } catch {
      showAppToast("未确认提交，已保留草稿");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: space.xs, paddingHorizontal: space.sm, borderLeftColor: p.primary, borderLeftWidth: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`查看 ${label}`}
          disabled={!target}
          accessibilityState={{ disabled: !target }}
          style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: MOBILE_ACTION_SIZE }}
          onPress={() => {
            if (target && current())
              router.push({ pathname: "/agent/[key]", params: { key: target.key, tab: "chat" } });
          }}
        >
          <MaterialCommunityIcons name="robot-outline" color={p.accentText} size={16} />
          <Text
            numberOfLines={1}
            style={{ flexShrink: 1, color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 13 }}
          >
            {label}
          </Text>
        </Pressable>
        {more && (
          <PocketButton variant="ghost" size="sm" onPress={() => setOpen(!open)}>
            {open ? "收起" : row.messages.length > 1 ? `${row.messages.length} 条` : "展开"}
          </PocketButton>
        )}
        {target && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={reply ? "收起回复" : `回复 ${label}`}
            accessibilityState={{ expanded: reply }}
            style={({ pressed }) => ({
              width: MOBILE_ACTION_SIZE, height: MOBILE_ACTION_SIZE, alignItems: "center", justifyContent: "center",
              borderRadius: radius.pill, backgroundColor: pressed || reply ? p.surface2 : "transparent",
            })}
            onPress={() => setReply(!reply)}
          >
            <MaterialCommunityIcons name={reply ? "close" : "reply-outline"} size={18} color={reply ? p.accentText : p.muted} />
          </Pressable>
        )}
      </View>
      {(open ? row.messages : [latest]).map((m) => (
        <Text
          key={m.id}
          selectable
          numberOfLines={open || !more ? undefined : 2}
          style={{ fontSize: 13, lineHeight: 20, color: p.ink }}
        >
          {m.text}
        </Text>
      ))}
      {reply && (
        <View style={{ gap: space.xs }}>
          <TextInput
            multiline
            maxLength={4096}
            editable={!busy}
            accessibilityLabel={`回复 ${label}`}
            value={draft}
            onChangeText={setDraft}
            placeholder="写下回复"
            placeholderTextColor={p.muted}
            style={{
              color: p.ink,
              backgroundColor: p.surface,
              padding: space.sm,
              borderRadius: radius.sm,
              borderColor: p.divider,
              borderWidth: 1,
            }}
          />
          <PocketButton
            size="sm"
            variant="soft"
            a11y={`发给 ${label}`}
            disabled={busy || !target || !draft.trim()}
            onPress={() => void send()}
          >
            {busy ? "提交中…" : `发给 ${label}`}
          </PocketButton>
        </View>
      )}
    </View>
  );
}
