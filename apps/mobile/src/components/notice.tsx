/**
 * Something the assistant tells the person without being asked: an agent
 * finished, needs them, or a reminder is due. Wave 2 notices render as natural
 * prose + semantic status dot + tappable inline anchors + optional collapsible
 * detail + human-only lightweight actions; legacy notices keep card parity.
 */
import { memo, useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { router } from "expo-router";
import {
  channelDisplayLabel,
  type AssistantCollapsibleDetail,
  type AssistantInlineAction,
  type AssistantInlineAnchor,
  type AssistantItem,
  type Notice,
} from "@herdr-pocket/protocol";
import { ackIncident } from "../lib/assistant";
import {
  formatMobileDeliveredChannels,
  isMobileInlineProseNotice,
  resolveMobileDotColorKey,
  resolveMobileNoticeAnchorStatus,
  splitMobileProseWithAnchors,
} from "../lib/assistantInlineProse";
import { findAgent, useSettings } from "../lib/store";
import { fixCjkEmphasis } from "../lib/markdown";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors, type Palette } from "../theme/tokens";
import { mdStyles } from "./chat";
import { Md } from "./md";
import { CuteIcon, type CuteIconName } from "./icons";

/** Icon and colours for what the assistant found; older notices only carry their kind. Same icon family as the agent status chips. */
export function noticeLook(n: Pick<Notice, "kind" | "verdict">, p: Palette): { icon: CuteIconName; fg: string; bg: string } {
  const verdict = n.verdict ?? (n.kind === "blocked" ? "decide" : n.kind === "done" ? "ok" : undefined);
  switch (verdict) {
    case "ok":
      return { icon: "done", ...statusColors("working", p) };
    case "running":
      return { icon: "working", fg: p.sky, bg: p.skyContainer };
    case "progress":
      return { icon: "flag", fg: p.accentText, bg: p.accentContainer };
    case "decide":
      return { icon: "blocked", fg: p.warn, bg: p.warnContainer };
    case "paused":
      return { icon: "idle", fg: p.dusk, bg: p.duskContainer };
    case "stopped":
      return { icon: "pause", ...statusColors("idle", p) };
    case "failed":
      return { icon: "alert", fg: p.error, bg: p.errorContainer };
    default:
      return { icon: "bell", fg: p.dusk, bg: p.duskContainer };
  }
}

/** A notice's icon drawn like the status chips: chubby stroke, white inner fill in light mode. */
export function NoticeIcon({ look, size }: { look: { icon: CuteIconName; fg: string }; size: number }) {
  const p = usePalette();
  return <CuteIcon name={look.icon} size={size} color={look.fg} fill={p.dark ? "transparent" : "#FFFFFF"} strokeWidth={2.4} />;
}

/** "去看看": opens the agent's own screen, from a notice or from what the assistant did to it. */
export function AgentLink({ agentKey }: { agentKey: string }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push({ pathname: "/agent/[key]", params: { key: agentKey } })}
      hitSlop={8}
      style={({ pressed }) => ({ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 2, minHeight: 32, paddingLeft: 12, paddingRight: 8, borderRadius: radius.pill, backgroundColor: pressed ? p.accentPressed : p.accentContainer })}
    >
      <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 13.5 }}>去看看</Text>
      <CuteIcon name="chevronRight" size={15} color={p.accentText} strokeWidth={2.6} />
    </Pressable>
  );
}

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export const InlineAnchorStrip = memo(function InlineAnchorStrip({
  anchors,
  onSelectAnchor,
}: {
  anchors: readonly AssistantInlineAnchor[];
  onSelectAnchor: (anchor: AssistantInlineAnchor) => void;
}) {
  const p = usePalette();
  if (!anchors.length) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {anchors.map((a) => {
        const dotColor = p[resolveMobileDotColorKey(a.status)];
        const chPrefix =
          a.channel &&
          a.channel !== "app" &&
          a.channel !== "system" &&
          !a.label.includes(channelDisplayLabel(a.channel))
            ? channelDisplayLabel(a.channel)
            : null;
        return (
          <Pressable
            key={a.id}
            accessibilityRole="button"
            accessibilityLabel={`${chPrefix ? `${chPrefix} ` : ""}${a.label}`}
            onPress={() => onSelectAnchor(a)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 8,
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: a.status === "urgent" ? p.errorBorder : p.divider,
              maxWidth: "100%",
            })}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor }} />
            {chPrefix ? (
              <Text style={{ color: p.muted, fontSize: 11.5, fontFamily: fonts.bodySemi }}>{chPrefix}</Text>
            ) : null}
            <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
              {a.label}
            </Text>
            <MaterialCommunityIcons name="arrow-top-right" size={12} color={p.faint} />
          </Pressable>
        );
      })}
    </View>
  );
});

const InlineProseNoticeView = memo(function InlineProseNoticeView({
  item,
  notice,
}: {
  item: AssistantItem;
  notice: Notice;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<AssistantInlineAnchor | null>(null);
  const [acking, setAcking] = useState(false);

  const leadStatus = useMemo(() => resolveMobileNoticeAnchorStatus(notice), [notice]);
  const leadDotColor = p[resolveMobileDotColorKey(leadStatus)];

  const anchors = useMemo<AssistantInlineAnchor[]>(() => {
    if (notice.anchors?.length) return notice.anchors;
    const out: AssistantInlineAnchor[] = [];
    if (notice.origin && notice.origin.channel !== "app" && notice.origin.channel !== "system") {
      out.push({
        id: "origin",
        channel: notice.origin.channel,
        label: notice.origin.sender
          ? `${channelDisplayLabel(notice.origin.channel)} · ${notice.origin.sender}`
          : channelDisplayLabel(notice.origin.channel),
        status: leadStatus,
        targetKind: notice.origin.threadId ? "channel_thread" : "none",
        targetId: notice.origin.threadId,
      });
    }
    if (notice.agent) {
      out.push({
        id: "agent",
        channel: "terminal",
        label: notice.title.split("·")[0]?.trim() || notice.agent,
        status: leadStatus,
        targetKind: "agent",
        targetId: notice.agent,
      });
    }
    return out;
  }, [leadStatus, notice.agent, notice.anchors, notice.origin, notice.title]);

  const proseText = useMemo(() => {
    const raw = notice.body || notice.title;
    const { segments } = splitMobileProseWithAnchors(raw, anchors);
    return segments
      .map((s) => (s.kind === "anchor" && s.anchor ? `「${s.anchor.label}」` : s.text ?? ""))
      .join("")
      .trim();
  }, [anchors, notice.body, notice.title]);

  const detailRows = useMemo<AssistantCollapsibleDetail[]>(() => {
    if (notice.collapsibleDetails?.length) return notice.collapsibleDetails;
    if (!notice.details?.trim()) return [];
    return notice.details
      .split("\n")
      .map((line) => line.replace(/^[-*•]\s+/, "").trim())
      .filter(Boolean)
      .map((line, idx) => ({
        id: `d_${idx}`,
        label: `要点 ${idx + 1}`,
        status: leadStatus,
        summary: line,
      }));
  }, [leadStatus, notice.collapsibleDetails, notice.details]);

  const visibleActions = useMemo<AssistantInlineAction[]>(() => {
    const raw = notice.actions ?? [];
    return notice.acknowledged ? raw.filter((a) => a.kind !== "ack") : raw;
  }, [notice.acknowledged, notice.actions]);

  const activateAnchor = useCallback((anchor: AssistantInlineAnchor) => {
    if (anchor.targetKind === "agent" && anchor.targetId) {
      router.push({ pathname: "/agent/[key]", params: { key: anchor.targetId } });
      return;
    }
    setPeekAnchor((prev) => (prev?.id === anchor.id ? null : anchor));
  }, []);

  const handleAction = useCallback(
    async (act: AssistantInlineAction) => {
      if (act.kind === "ack") {
        const key = act.targetId || notice.incidentKey || notice.dedupKey || notice.id;
        if (!key || acking) return;
        setAcking(true);
        try {
          await ackIncident(key, "app");
        } finally {
          setAcking(false);
        }
        return;
      }
      if (act.kind === "open_agent" && act.targetId) {
        router.push({ pathname: "/agent/[key]", params: { key: act.targetId } });
      }
    },
    [acking, notice.dedupKey, notice.id, notice.incidentKey],
  );

  const deliveredLabel = useMemo(
    () => formatMobileDeliveredChannels(notice.deliveredChannels ?? notice.origin?.deliveredChannels),
    [notice.deliveredChannels, notice.origin?.deliveredChannels],
  );

  return (
    <View style={{ alignSelf: "stretch", alignItems: "flex-start", gap: 6, paddingHorizontal: 2, paddingVertical: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: leadDotColor, marginTop: 8 }} />
        <Text style={{ flex: 1, color: p.ink, fontSize: 15 * scale, lineHeight: 22.5 * scale, fontFamily: fonts.body }}>
          {proseText}
        </Text>
      </View>

      {anchors.length > 0 ? <InlineAnchorStrip anchors={anchors} onSelectAnchor={activateAnchor} /> : null}

      {peekAnchor ? (
        <View
          style={{
            alignSelf: "stretch",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderLeftWidth: 2,
            borderLeftColor: p.primary,
            backgroundColor: p.surface2,
            borderRadius: 8,
          }}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
              {peekAnchor.label}
            </Text>
            <Text numberOfLines={2} style={{ color: p.muted, fontSize: 12 }}>
              {peekAnchor.detail || (peekAnchor.targetId ? `原会话：${peekAnchor.targetId}` : "已定位原渠道上下文")}
            </Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭来源预览" onPress={() => setPeekAnchor(null)} hitSlop={8}>
            <MaterialCommunityIcons name="close" size={14} color={p.faint} />
          </Pressable>
        </View>
      ) : null}

      {detailRows.length > 0 ? (
        <View style={{ alignSelf: "stretch", gap: 5 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: detailsOpen }}
            onPress={() => setDetailsOpen((v) => !v)}
            style={({ pressed }) => ({
              alignSelf: "flex-start",
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <MaterialCommunityIcons name={detailsOpen ? "chevron-down" : "chevron-right"} size={14} color={p.muted} />
            <Text style={{ color: p.muted, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
              {detailsOpen ? "收起明细" : `展开明细（${detailRows.length} 项）`}
            </Text>
          </Pressable>
          {detailsOpen ? (
            <View
              style={{
                marginLeft: 4,
                paddingLeft: 10,
                paddingVertical: 4,
                borderLeftWidth: 1.5,
                borderLeftColor: p.divider,
                gap: 5,
              }}
            >
              {detailRows.map((row) => (
                <View key={row.id} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: p[resolveMobileDotColorKey(row.status ?? leadStatus)],
                      marginTop: 6,
                    }}
                  />
                  <Text style={{ flex: 1, color: p.muted, fontSize: 12.5, lineHeight: 18 }}>
                    <Text style={{ color: p.ink, fontFamily: fonts.bodySemi }}>{row.label} </Text>
                    {row.summary}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {visibleActions.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingTop: 2 }}>
          {visibleActions.map((act) => (
            <Pressable
              key={act.id}
              accessibilityRole="button"
              disabled={act.kind === "ack" && acking}
              onPress={() => void handleAction(act)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 11,
                paddingVertical: 6,
                borderRadius: 9,
                backgroundColor: act.primary ? (pressed ? p.primaryPressed : p.primary) : pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: act.primary ? p.primary : p.divider,
              })}
            >
              {act.kind === "ack" ? (
                <MaterialCommunityIcons name="check" size={13} color={act.primary ? p.onPrimary : p.ink} />
              ) : null}
              <Text
                style={{
                  color: act.primary ? p.onPrimary : p.ink,
                  fontSize: 12.5,
                  fontFamily: fonts.bodySemi,
                }}
              >
                {act.label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{clock(item.ts)}</Text>
        {deliveredLabel ? <Text style={{ color: p.faint, fontSize: 11 }}>{deliveredLabel}</Text> : null}
        {notice.acknowledged ? (
          <Text style={{ color: p.mint, fontSize: 11, fontFamily: fonts.bodySemi }}>已收到，后续提醒已停止</Text>
        ) : null}
      </View>
    </View>
  );
});

export const NoticeBubble = memo(function NoticeBubble({ item }: { item: AssistantItem }) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const styles = useMemo(() => {
    const md = mdStyles(p, scale * 0.9);
    return { ...md, body: { ...md.body, color: p.muted }, paragraph: { marginTop: 0, marginBottom: 4 } };
  }, [p, scale]);
  const n = item.notice!;

  if (isMobileInlineProseNotice(n)) {
    return <InlineProseNoticeView item={item} notice={n} />;
  }

  const look = noticeLook(n, p);
  const agent = n.agent ? findAgent(n.agent) : undefined;
  const details = n.details?.trim();

  return (
    <View style={{ alignSelf: "flex-start", width: "92%", gap: 4 }}>
      <View style={{ backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, borderRadius: radius.card, borderBottomLeftRadius: 6, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm, gap: 7 }}>
        <View style={{ alignSelf: "flex-start", maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 5, backgroundColor: look.bg, borderRadius: radius.pill, paddingLeft: 7, paddingRight: 10, paddingVertical: 3 }}>
          <NoticeIcon look={look} size={15} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: look.fg, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>
            {n.title}
          </Text>
        </View>
        {n.body ? (
          <Text style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 22 * scale }} numberOfLines={details ? undefined : 8}>
            {n.body}
          </Text>
        ) : null}
        {details ? <Md style={styles}>{fixCjkEmphasis(details)}</Md> : null}
        {agent ? <AgentLink agentKey={agent.key} /> : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 4 }}>
        <CuteIcon name="bell" size={12} color={p.faint} strokeWidth={2.4} />
        <Text style={{ color: p.faint, fontSize: 11 }}>{clock(item.ts)} · 主动告诉你</Text>
      </View>
    </View>
  );
});
