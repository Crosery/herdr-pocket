import { memo, useEffect, useRef, useState } from "react";
import { TextInput, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { mobileRouter as router } from "../lib/routerReadiness";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { peerLabel, resolvePeerAgent, type PeerAgentRef, type PeerRow } from "@herdr-pocket/protocol";
import { useLive, showAppToast } from "../lib/store";
import { MOBILE_ACTION_SIZE } from "../lib/layoutMetrics";
import { call } from "../lib/relay";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton } from "./pocket";

export const PeerMessageRow = memo(function PeerMessageRow({ row }: { row: PeerRow }) {
  const p = usePalette();
  const targetKey = useLive((s) => resolvePeerAgent(row.peer.sender, s.agents)?.key ?? null);
  const label = useLive((s) => peerLabel(row.peer, s.agents));
  const target = targetKey !== null;
  const latest = row.messages.at(-1)!;
  const more = row.messages.length > 1 || latest.text.length > 60 || latest.text.includes("\n");
  const defaultExpanded = row.messages.length === 1 && latest.text.length <= 480 && latest.text.split("\n").length <= 8;
  const [open, setOpen] = useState(defaultExpanded),
    [reply, setReply] = useState(false),
    [draft, setDraft] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!target) setReply(false);
  }, [target]);
  const sending = useRef(false);
  const current = () => resolvePeerAgent(row.peer.sender, useLive.getState().agents);
  async function send() {
    if (!target || !current() || sending.current || !draft.trim()) return;
    const live = current()!;
    const targetRef: PeerAgentRef =
      row.peer.sender.programPid || row.peer.sender.sessionKey
        ? row.peer.sender
        : {
            agent: live.key,
            sessionKey: live.sessionKey,
            programPid: live.programPid,
            sessionClearedAt: live.sessionClearedAt,
          };
    sending.current = true;
    setBusy(true);
    try {
      await call(live.deviceId, "agent.operatorMessage", { target: targetRef, text: draft });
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
    <View
      style={{
        alignSelf: "flex-start",
        maxWidth: "92%",
        gap: space.xs,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        backgroundColor: p.surface2,
        borderColor: p.divider,
        borderWidth: 1,
        borderRadius: 16,
        borderBottomLeftRadius: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`查看 ${label}`}
          disabled={!target}
          accessibilityHint="轻点查看，长按回复"
          accessibilityState={{ expanded: reply, disabled: !target }}
          onLongPress={() => { if (target && current()) setReply(!reply); }}
          style={{ width: MOBILE_ACTION_SIZE, flexGrow: 1, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: MOBILE_ACTION_SIZE }}
          onPress={() => {
            const live = target ? current() : undefined;
            if (live)
              router.push({ pathname: "/agent/[key]", params: { key: live.key, tab: "chat" } });
          }}
        >
          <MaterialCommunityIcons name="robot-outline" color={p.muted} size={15} />
          <Text
            numberOfLines={1}
            style={{ flexShrink: 1, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 12.5 }}
          >
            {label}
          </Text>
        </Pressable>
      </View>
      {(open ? row.messages : [latest]).map((m) => (
        <Text
          key={m.id}
          selectable
          numberOfLines={open || !more ? undefined : 2}
          style={{ fontSize: 13.5, lineHeight: 21, color: p.ink }}
        >
          {m.text}
        </Text>
      ))}
      {more && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: 4,
            borderTopColor: p.divider,
            borderTopWidth: 1,
          }}
        >
          <Text style={{ fontSize: 11, color: p.muted }}>
            {row.messages.length > 1
              ? `共 ${row.messages.length} 条协作消息`
              : !row.peer.channelLabel || row.peer.channelLabel === "HRP 协作"
                ? row.peer.isReply
                  ? "Atma 协作回复"
                  : "Atma 协作"
                : row.peer.channelLabel === "HRP 协作回复"
                  ? "Atma 协作回复"
                  : row.peer.channelLabel}
          </Text>
          <PocketButton variant="ghost" size="sm" onPress={() => setOpen(!open)}>
            {open ? "收起" : row.messages.length > 1 ? `查看全部 ${row.messages.length} 条` : "展开全文"}
          </PocketButton>
        </View>
      )}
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
});
