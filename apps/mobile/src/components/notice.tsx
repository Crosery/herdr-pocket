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
  isOpaqueProtocolSender,
  resolveNoticeVisualTone,
  stripLeadingDuplicateAnchorPrefix,
  type AssistantCollapsibleDetail,
  type AssistantInlineAction,
  type AssistantInlineAnchor,
  type AssistantItem,
  type Notice,
} from "@herdr-pocket/protocol";
import { ackIncident } from "../lib/assistant";
import {
  formatMobileAnchorLabel,
  formatMobileDeliveredChannels,
  formatMobileFriendlyTarget,
  isMobileInlineProseNotice,
  parseMobileInlineMarkdownRuns,
  resolveMobileDotColorKey,
  resolveMobileNoticeAnchorStatus,
  sanitizeMobileInlineText,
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
export function AgentLink({ agentKey, compact = false }: { agentKey: string; compact?: boolean }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push({ pathname: "/agent/[key]", params: { key: agentKey } })}
      hitSlop={8}
      style={({ pressed }) =>
        compact
          ? {
              alignSelf: "center",
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              minHeight: 28,
              paddingHorizontal: 6,
              borderRadius: radius.sm,
              backgroundColor: pressed ? p.surface2 : "transparent",
            }
          : {
              alignSelf: "flex-start",
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              minHeight: 32,
              paddingLeft: 12,
              paddingRight: 8,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.accentPressed : p.accentContainer,
            }
      }
    >
      <Text
        style={
          compact
            ? { color: p.muted, fontFamily: fonts.bodySemi, fontSize: 12 }
            : { color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 13.5 }
        }
      >
        去看看
      </Text>
      <CuteIcon
        name="chevronRight"
        size={compact ? 13 : 15}
        color={compact ? p.muted : p.accentText}
        strokeWidth={2.4}
      />
    </Pressable>
  );
}

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const CAPSULE_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 } as const;
const META_LINK_HIT_SLOP = { top: 10, bottom: 10, left: 6, right: 6 } as const;

export const InlineAnchorStrip = memo(function InlineAnchorStrip({
  anchors,
  quiet = false,
  onSelectAnchor,
}: {
  anchors: readonly AssistantInlineAnchor[];
  quiet?: boolean;
  onSelectAnchor: (anchor: AssistantInlineAnchor) => void;
}) {
  const p = usePalette();
  if (!anchors.length) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {anchors.map((a) => {
        const dotColor = p[resolveMobileDotColorKey(a.status)];
        const displayLabel = formatMobileAnchorLabel(a.label, a.channel, a.targetKind);
        const chPrefix =
          a.channel &&
          a.channel !== "app" &&
          a.channel !== "system" &&
          a.channel !== "terminal" &&
          a.channel !== "agent" &&
          !displayLabel.includes(channelDisplayLabel(a.channel))
            ? channelDisplayLabel(a.channel)
            : null;
        return (
          <Pressable
            key={a.id}
            testID={`mobile-inline-anchor-${a.id}`}
            accessibilityRole="button"
            accessibilityLabel={`${chPrefix ? `${chPrefix} ` : ""}${displayLabel}`}
            hitSlop={CAPSULE_HIT_SLOP}
            onPress={() => onSelectAnchor(a)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              minHeight: 32,
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: a.status === "urgent" ? p.errorBorder : p.divider,
              maxWidth: "100%",
              opacity: quiet ? 0.84 : 1,
            })}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor }} />
            {chPrefix ? (
              <Text style={{ color: p.muted, fontSize: 11.5, fontFamily: fonts.bodySemi }}>{chPrefix}</Text>
            ) : null}
            <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
              {displayLabel}
            </Text>
            <MaterialCommunityIcons name="arrow-top-right" size={12} color={p.faint} />
          </Pressable>
        );
      })}
    </View>
  );
});

function isMobileActionExecutable(
  act: AssistantInlineAction,
  opts: { hasAck: boolean; hasTaskHandler: boolean; hasPrefill: boolean },
): boolean {
  switch (act.kind) {
    case "ack":
      return opts.hasAck;
    case "open_agent":
      return Boolean(act.targetId);
    case "open_task":
      return opts.hasTaskHandler;
    case "confirm_action":
    case "reply_channel":
      return opts.hasPrefill;
    default:
      return false;
  }
}

function partitionMobileInlineActions(
  actions: readonly AssistantInlineAction[] | undefined,
  opts: {
    acknowledged: boolean;
    fallbackIncidentKey?: string;
    hasTaskHandler: boolean;
    hasPrefill: boolean;
    coveredAgentIds: ReadonlySet<string>;
    coveredTaskIds: ReadonlySet<string>;
  },
): {
  ackAction: AssistantInlineAction | null;
  secondaryActions: AssistantInlineAction[];
} {
  if (!actions?.length) return { ackAction: null, secondaryActions: [] };
  let ackAction: AssistantInlineAction | null = null;
  const secondaryActions: AssistantInlineAction[] = [];
  for (const act of actions) {
    if (
      !isMobileActionExecutable(act, {
        hasAck: Boolean(act.targetId || opts.fallbackIncidentKey),
        hasTaskHandler: opts.hasTaskHandler,
        hasPrefill: opts.hasPrefill,
      })
    ) {
      continue;
    }
    if (act.kind === "ack") {
      if (!opts.acknowledged && !ackAction) ackAction = act;
      continue;
    }
    if (act.kind === "open_agent" && act.targetId && opts.coveredAgentIds.has(act.targetId)) continue;
    if (act.kind === "open_task" && act.targetId && opts.coveredTaskIds.has(act.targetId)) continue;
    secondaryActions.push(act);
  }
  return { ackAction, secondaryActions };
}

const MobileInlineSecondaryActions = memo(function MobileInlineSecondaryActions({
  palette: p,
  actions,
  acking,
  onAction,
}: {
  palette: Palette;
  actions: readonly AssistantInlineAction[];
  acking: boolean;
  onAction: (act: AssistantInlineAction) => void;
}) {
  if (actions.length === 0) return null;
  return (
    <View
      testID="mobile-inline-actions"
      style={{
        alignSelf: "stretch",
        maxWidth: "100%",
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
        paddingTop: 2,
      }}
    >
      {actions.map((act) => {
        const isNav = act.kind === "open_agent" || act.kind === "open_task";
        const isConfirm = act.kind === "confirm_action";
        const isReply = act.kind === "reply_channel";
        return (
          <Pressable
            key={act.id}
            testID={`mobile-inline-action-${act.kind}`}
            accessibilityRole="button"
            hitSlop={CAPSULE_HIT_SLOP}
            disabled={act.kind === "ack" && acking}
            onPress={() => onAction(act)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              minHeight: 32,
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface2 : "transparent",
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              opacity: act.kind === "ack" && acking ? 0.56 : 1,
            })}
          >
            {isConfirm ? <MaterialCommunityIcons name="check" size={12} color={p.muted} /> : null}
            {isReply ? <MaterialCommunityIcons name="reply" size={12} color={p.muted} /> : null}
            <Text style={{ color: p.muted, fontSize: 12, fontFamily: fonts.bodySemi }}>
              {sanitizeMobileInlineText(act.label)}
            </Text>
            {isNav ? <MaterialCommunityIcons name="arrow-top-right" size={12} color={p.muted} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
});

const MobileInlineDetailCard = memo(function MobileInlineDetailCard({
  palette: p,
  rows,
  fallbackStatus,
  onJumpAgent,
  onOpenTask,
}: {
  palette: Palette;
  rows: readonly AssistantCollapsibleDetail[];
  fallbackStatus: AssistantInlineAnchor["status"];
  onJumpAgent: (key: string) => void;
  onOpenTask?: (taskId?: string) => void;
}) {
  return (
    <View
      testID="mobile-inline-detail-list"
      style={{
        alignSelf: "stretch",
        marginLeft: 2,
        paddingLeft: 10,
        paddingVertical: 2,
        borderLeftWidth: 2,
        borderLeftColor: p.divider,
        borderTopWidth: 0,
        borderRightWidth: 0,
        borderBottomWidth: 0,
        backgroundColor: "transparent",
      }}
    >
      {rows.map((row, idx) => {
        const canJump =
          (row.targetKind === "agent" && Boolean(row.targetId)) ||
          (row.targetKind === "task" && Boolean(onOpenTask));
        const rowBody = (
          <View
            testID="mobile-inline-detail-row"
            style={{
              flexDirection: "row",
              alignItems: "flex-start",
              gap: 8,
              paddingVertical: 6,
              borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
              borderTopColor: p.divider,
            }}
          >
            <View
              testID="mobile-inline-detail-dot"
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                marginTop: 6,
                backgroundColor: p[resolveMobileDotColorKey(row.status ?? fallbackStatus)],
              }}
            />
            <Text style={{ flex: 1, minWidth: 0, color: p.muted, fontSize: 12.5, lineHeight: 18 }}>
              <Text style={{ color: p.ink, fontFamily: fonts.bodySemi }}>
                {sanitizeMobileInlineText(row.label)}{" "}
              </Text>
              {sanitizeMobileInlineText(row.summary)}
            </Text>
            {canJump ? (
              <View
                testID={`mobile-inline-detail-jump-pill-${row.id}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  alignSelf: "center",
                  justifyContent: "center",
                  gap: 2,
                  paddingHorizontal: 4,
                  paddingVertical: 2,
                  borderWidth: 0,
                  backgroundColor: "transparent",
                }}
              >
                <Text style={{ color: p.muted, fontSize: 11.5, fontFamily: fonts.body }}>直达</Text>
                <MaterialCommunityIcons name="arrow-top-right" size={12} color={p.faint} />
              </View>
            ) : null}
          </View>
        );
        return canJump ? (
          <Pressable
            key={row.id}
            testID={`mobile-inline-detail-jump-${row.id}`}
            accessibilityRole="button"
            hitSlop={META_LINK_HIT_SLOP}
            onPress={() => {
              if (row.targetKind === "agent" && row.targetId) onJumpAgent(row.targetId);
              else if (row.targetKind === "task" && onOpenTask) onOpenTask(row.targetId);
            }}
            style={({ pressed }) => ({ minHeight: 32, opacity: pressed ? 0.65 : 1 })}
          >
            {rowBody}
          </Pressable>
        ) : (
          <View key={row.id}>{rowBody}</View>
        );
      })}
    </View>
  );
});

const MobileAckedPill = memo(function MobileAckedPill({ palette: p }: { palette: Palette }) {
  return (
    <View
      testID="mobile-inline-acked-tag"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        borderWidth: 0,
        backgroundColor: "transparent",
        opacity: 1,
      }}
    >
      <MaterialCommunityIcons name="check" size={11} color={p.mint} />
      <Text style={{ color: p.mint, fontSize: 11, fontFamily: fonts.bodySemi }}>
        已收到，后续提醒已停止
      </Text>
    </View>
  );
});

export const MobileInlineExtras = memo(function MobileInlineExtras({
  anchors,
  collapsibleDetails,
  actions,
  incidentKey,
  acknowledged,
  onOpenAgent,
  onOpenTask,
  onPrefillReply,
}: {
  anchors?: readonly AssistantInlineAnchor[];
  collapsibleDetails?: readonly AssistantCollapsibleDetail[];
  actions?: readonly AssistantInlineAction[];
  incidentKey?: string;
  acknowledged?: boolean;
  onOpenAgent?: (key: string) => void;
  onOpenTask?: (taskId?: string) => void;
  onPrefillReply?: (prompt: string) => void;
}) {
  const p = usePalette();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<AssistantInlineAnchor | null>(null);
  const [acking, setAcking] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);

  const silentAckOnJump = useCallback(() => {
    if (!incidentKey || acknowledged || acking) return;
    void ackIncident(incidentKey, "app").catch(() => {});
  }, [acknowledged, acking, incidentKey]);

  const openTargetAgent = useCallback(
    (key: string) => {
      silentAckOnJump();
      if (onOpenAgent) onOpenAgent(key);
      else router.push({ pathname: "/agent/[key]", params: { key } });
    },
    [onOpenAgent, silentAckOnJump],
  );

  const openTargetTask = useCallback(
    (taskId?: string) => {
      if (!onOpenTask) return;
      silentAckOnJump();
      onOpenTask(taskId);
    },
    [onOpenTask, silentAckOnJump],
  );

  const activateAnchor = useCallback(
    (anchor: AssistantInlineAnchor) => {
      if (anchor.targetKind === "agent" && anchor.targetId) {
        openTargetAgent(anchor.targetId);
        return;
      }
      if (anchor.targetKind === "task" && onOpenTask) {
        openTargetTask(anchor.targetId);
        return;
      }
      setPeekAnchor((prev) => (prev?.id === anchor.id ? null : anchor));
    },
    [onOpenTask, openTargetAgent, openTargetTask],
  );

  const { ackAction, secondaryActions } = useMemo(() => {
    const coveredAgentIds = new Set<string>();
    const coveredTaskIds = new Set<string>();
    for (const a of anchors ?? []) {
      if (a.targetKind === "agent" && a.targetId) coveredAgentIds.add(a.targetId);
      if (a.targetKind === "task" && a.targetId) coveredTaskIds.add(a.targetId);
    }
    return partitionMobileInlineActions(actions, {
      acknowledged: Boolean(acknowledged),
      fallbackIncidentKey: incidentKey,
      hasTaskHandler: Boolean(onOpenTask),
      hasPrefill: Boolean(onPrefillReply),
      coveredAgentIds,
      coveredTaskIds,
    });
  }, [acknowledged, actions, anchors, incidentKey, onOpenTask, onPrefillReply]);

  const handleAction = useCallback(
    async (act: AssistantInlineAction) => {
      if (act.kind === "ack") {
        const key = act.targetId || incidentKey;
        if (!key || acking) return;
        setAcking(true);
        setAckError(null);
        try {
          const res = await ackIncident(key, "app");
          if (!res.ok) setAckError(res.error || "确认失败，请点击重试");
        } catch {
          setAckError("确认失败，请点击重试");
        } finally {
          setAcking(false);
        }
        return;
      }
      if (act.kind === "open_agent" && act.targetId) {
        openTargetAgent(act.targetId);
        return;
      }
      if (act.kind === "open_task" && onOpenTask) {
        openTargetTask(act.targetId);
        return;
      }
      if (act.kind === "confirm_action" && onPrefillReply) {
        onPrefillReply(`确认执行：${act.label}`);
        return;
      }
      if (act.kind === "reply_channel" && onPrefillReply) {
        const ch = act.channel ? channelDisplayLabel(act.channel) : "原渠道";
        onPrefillReply(`帮我回复${ch}：`);
      }
    },
    [acking, incidentKey, onOpenTask, onPrefillReply, openTargetAgent, openTargetTask],
  );

  const hasAnchors = Boolean(anchors && anchors.length > 0);
  const hasDetails = Boolean(collapsibleDetails && collapsibleDetails.length > 0);
  const hasMetaRow = hasDetails || Boolean(ackAction) || Boolean(acknowledged);
  if (!hasAnchors && !hasMetaRow && secondaryActions.length === 0 && !peekAnchor && !ackError) {
    return null;
  }

  return (
    <View style={{ alignSelf: "stretch", alignItems: "flex-start", gap: 6, paddingTop: 2 }}>
      {hasAnchors ? <InlineAnchorStrip anchors={anchors!} onSelectAnchor={activateAnchor} /> : null}

      {peekAnchor ? (
        <View
          testID="mobile-inline-anchor-peek"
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
              {formatMobileAnchorLabel(peekAnchor.label, peekAnchor.channel, peekAnchor.targetKind)}
            </Text>
            <Text numberOfLines={2} style={{ color: p.muted, fontSize: 12 }}>
              {peekAnchor.detail
                ? sanitizeMobileInlineText(peekAnchor.detail)
                : formatMobileFriendlyTarget(peekAnchor.targetId, peekAnchor.channel) ?? "已定位原渠道上下文"}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭来源预览"
            onPress={() => setPeekAnchor(null)}
            hitSlop={CAPSULE_HIT_SLOP}
            style={{ minWidth: 32, minHeight: 32, alignItems: "center", justifyContent: "center" }}
          >
            <MaterialCommunityIcons name="close" size={14} color={p.faint} />
          </Pressable>
        </View>
      ) : null}

      {secondaryActions.length > 0 ? (
        <MobileInlineSecondaryActions palette={p} actions={secondaryActions} acking={acking} onAction={(act) => void handleAction(act)} />
      ) : null}

      {hasMetaRow ? (
        <View
          testID="mobile-inline-meta"
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, opacity: 1 }}
        >
          {hasDetails ? (
            <Pressable
              testID="mobile-inline-fold-toggle"
              accessibilityRole="button"
              accessibilityState={{ expanded: detailsOpen }}
              hitSlop={META_LINK_HIT_SLOP}
              onPress={() => setDetailsOpen((v) => !v)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                borderWidth: 0,
                backgroundColor: "transparent",
                paddingVertical: 2,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Text style={{ color: detailsOpen ? p.ink : p.muted, fontSize: 11.5, fontFamily: fonts.body }}>
                {detailsOpen ? "收起" : `${collapsibleDetails!.length} 条参考`}
              </Text>
              <MaterialCommunityIcons
                name={detailsOpen ? "chevron-up" : "chevron-down"}
                size={13}
                color={detailsOpen ? p.ink : p.faint}
              />
            </Pressable>
          ) : null}
          {hasDetails && (ackAction || acknowledged) ? (
            <Text style={{ color: p.faint, fontSize: 11.5 }}>·</Text>
          ) : null}
          {ackAction && !acknowledged ? (
            <Pressable
              testID="mobile-inline-action-ack"
              accessibilityRole="button"
              hitSlop={META_LINK_HIT_SLOP}
              disabled={acking}
              onPress={() => void handleAction(ackAction)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                borderWidth: 0,
                backgroundColor: "transparent",
                paddingVertical: 2,
                opacity: acking ? 0.5 : pressed ? 0.6 : 1,
              })}
            >
              <Text style={{ color: p.faint, fontSize: 11.5, fontFamily: fonts.body }}>不再提醒</Text>
            </Pressable>
          ) : null}
          {acknowledged ? <MobileAckedPill palette={p} /> : null}
        </View>
      ) : null}

      {detailsOpen && hasDetails ? (
        <MobileInlineDetailCard
          palette={p}
          rows={collapsibleDetails!}
          fallbackStatus="info"
          onJumpAgent={openTargetAgent}
          onOpenTask={onOpenTask ? openTargetTask : undefined}
        />
      ) : null}

      {ackError ? (
        <Text testID="mobile-inline-ack-error" style={{ color: p.error, fontSize: 12, fontFamily: fonts.bodySemi }}>
          {ackError}
        </Text>
      ) : null}
    </View>
  );
});

export const InlineProseNoticeView = memo(function InlineProseNoticeView({
  item,
  notice,
  onOpenTask,
  onPrefillReply,
}: {
  item: AssistantItem;
  notice: Notice;
  onOpenTask?: (taskId?: string) => void;
  onPrefillReply?: (prompt: string) => void;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<AssistantInlineAnchor | null>(null);
  const [acking, setAcking] = useState(false);
  const [ackError, setAckError] = useState<string | null>(null);

  const leadStatus = useMemo(() => resolveMobileNoticeAnchorStatus(notice), [notice]);
  const leadDotColor = p[resolveMobileDotColorKey(leadStatus)];

  const anchors = useMemo<AssistantInlineAnchor[]>(() => {
    if (notice.anchors?.length) return notice.anchors;
    const out: AssistantInlineAnchor[] = [];
    if (notice.origin && notice.origin.channel !== "app" && notice.origin.channel !== "system") {
      const chName = channelDisplayLabel(notice.origin.channel);
      const rawSender = notice.origin.sender ? sanitizeMobileInlineText(notice.origin.sender).trim() : "";
      const cleanSender = rawSender && !isOpaqueProtocolSender(rawSender) ? rawSender : "";
      const originLabel =
        cleanSender && !cleanSender.includes(chName)
          ? `${chName} · ${cleanSender}`
          : cleanSender || chName;
      out.push({
        id: "origin",
        channel: notice.origin.channel,
        label: originLabel,
        status: leadStatus,
        targetKind: notice.origin.threadId ? "channel_thread" : "none",
        targetId: notice.origin.threadId,
      });
    }
    if (notice.agent) {
      const rawTitleHead = notice.title.split("·")[0]?.trim() || "";
      out.push({
        id: "agent",
        channel: "terminal",
        label: formatMobileAnchorLabel(rawTitleHead || notice.agent, "terminal", "agent") || "Agent 会话",
        status: leadStatus,
        targetKind: "agent",
        targetId: notice.agent,
      });
    } else if (notice.taskId) {
      out.push({
        id: "task",
        label: formatMobileAnchorLabel(notice.title.split("·")[0]?.trim() || notice.title, undefined, "task") || "关联任务",
        status: leadStatus,
        targetKind: "task",
        targetId: notice.taskId,
      });
    }
    return out;
  }, [leadStatus, notice.agent, notice.anchors, notice.origin, notice.taskId, notice.title]);

  const noticeTone = useMemo(() => resolveNoticeVisualTone(notice, item.triageTier), [item.triageTier, notice]);
  const isQuiet = noticeTone === "quiet";
  const toneBorderStyle =
    noticeTone === "urgent"
      ? { borderLeftWidth: 2, borderLeftColor: p.error, paddingLeft: 10 }
      : noticeTone === "waiting"
        ? { borderLeftWidth: 2, borderLeftColor: p.warn, paddingLeft: 10 }
        : undefined;

  const proseRuns = useMemo(() => {
    const raw = notice.body || notice.title;
    const { segments, unreferencedAnchors } = splitMobileProseWithAnchors(raw, anchors);
    const hasEmbeddedAnchors = segments.some((s) => s.kind === "anchor");
    const rawMerged = segments
      .map((s) =>
        s.kind === "anchor" && s.anchor
          ? `「${formatMobileAnchorLabel(s.anchor.label, s.anchor.channel, s.anchor.targetKind)}」`
          : sanitizeMobileInlineText(s.text ?? ""),
      )
      .join("")
      .trim();
    const lead = !hasEmbeddedAnchors ? unreferencedAnchors[0] : undefined;
    const merged = lead
      ? stripLeadingDuplicateAnchorPrefix(rawMerged, formatMobileAnchorLabel(lead.label, lead.channel, lead.targetKind))
      : rawMerged;
    return parseMobileInlineMarkdownRuns(merged);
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

  const { ackAction, secondaryActions } = useMemo(() => {
    const coveredAgentIds = new Set<string>();
    const coveredTaskIds = new Set<string>();
    for (const a of anchors) {
      if (a.targetKind === "agent" && a.targetId) coveredAgentIds.add(a.targetId);
      if (a.targetKind === "task" && a.targetId) coveredTaskIds.add(a.targetId);
    }
    if (notice.agent) coveredAgentIds.add(notice.agent);
    if (notice.taskId) coveredTaskIds.add(notice.taskId);
    return partitionMobileInlineActions(notice.actions, {
      acknowledged: Boolean(notice.acknowledged),
      fallbackIncidentKey: notice.incidentKey || notice.dedupKey || notice.id,
      hasTaskHandler: Boolean(onOpenTask),
      hasPrefill: Boolean(onPrefillReply),
      coveredAgentIds,
      coveredTaskIds,
    });
  }, [
    anchors,
    notice.acknowledged,
    notice.actions,
    notice.agent,
    notice.dedupKey,
    notice.id,
    notice.incidentKey,
    notice.taskId,
    onOpenTask,
    onPrefillReply,
  ]);

  const silentAckOnJump = useCallback(() => {
    const key = notice.incidentKey || notice.dedupKey;
    if (!key || notice.acknowledged || acking) return;
    void ackIncident(key, "app").catch(() => {});
  }, [acking, notice.acknowledged, notice.dedupKey, notice.incidentKey]);

  const activateAnchor = useCallback(
    (anchor: AssistantInlineAnchor) => {
      if (anchor.targetKind === "agent" && anchor.targetId) {
        silentAckOnJump();
        router.push({ pathname: "/agent/[key]", params: { key: anchor.targetId } });
        return;
      }
      if (anchor.targetKind === "task" && onOpenTask) {
        silentAckOnJump();
        onOpenTask(anchor.targetId);
        return;
      }
      setPeekAnchor((prev) => (prev?.id === anchor.id ? null : anchor));
    },
    [onOpenTask, silentAckOnJump],
  );

  const handleAction = useCallback(
    async (act: AssistantInlineAction) => {
      if (act.kind === "ack") {
        const key = act.targetId || notice.incidentKey || notice.dedupKey || notice.id;
        if (!key || acking) return;
        setAcking(true);
        setAckError(null);
        try {
          const res = await ackIncident(key, "app");
          if (!res.ok) setAckError(res.error || "确认失败，请点击重试");
        } catch {
          setAckError("确认失败，请点击重试");
        } finally {
          setAcking(false);
        }
        return;
      }
      if (act.kind === "open_agent" && act.targetId) {
        silentAckOnJump();
        router.push({ pathname: "/agent/[key]", params: { key: act.targetId } });
        return;
      }
      if (act.kind === "open_task" && onOpenTask) {
        silentAckOnJump();
        onOpenTask(act.targetId);
        return;
      }
      if (act.kind === "confirm_action" && onPrefillReply) {
        onPrefillReply(`确认执行：${act.label}`);
        return;
      }
      if (act.kind === "reply_channel" && onPrefillReply) {
        const ch = act.channel ? channelDisplayLabel(act.channel) : "原渠道";
        onPrefillReply(`帮我回复${ch}：`);
      }
    },
    [acking, notice.dedupKey, notice.id, notice.incidentKey, onOpenTask, onPrefillReply, silentAckOnJump],
  );

  const deliveredLabel = useMemo(
    () => formatMobileDeliveredChannels(notice.deliveredChannels ?? notice.origin?.deliveredChannels),
    [notice.deliveredChannels, notice.origin?.deliveredChannels],
  );

  const bodyColor = isQuiet ? p.muted : p.ink;
  return (
    <View
      testID={`mobile-inline-prose-${noticeTone}`}
      style={[{ alignSelf: "stretch", alignItems: "flex-start", gap: isQuiet ? 4 : 6, paddingHorizontal: 2, paddingVertical: isQuiet ? 1 : 2 }, toneBorderStyle]}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, opacity: notice.acknowledged ? 0.86 : 1 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: leadDotColor, opacity: notice.acknowledged ? 0.45 : 1, marginTop: isQuiet ? 7 : 8 }} />
        <Text style={{ flex: 1, color: bodyColor, fontSize: (isQuiet ? 13.5 : 15) * scale, lineHeight: (isQuiet ? 20 : 22.5) * scale, fontFamily: fonts.body }}>
          {proseRuns.map((run, idx) => {
            if (run.kind === "bold") return <Text key={idx} style={{ fontFamily: fonts.bodyBold, color: bodyColor }}>{run.text}</Text>;
            if (run.kind === "code") return <Text key={idx} style={{ fontFamily: fonts.mono, backgroundColor: p.surface2, color: bodyColor }}>{` ${run.text} `}</Text>;
            if (run.kind === "italic") return <Text key={idx} style={{ fontStyle: "italic" }}>{run.text}</Text>;
            return <Text key={idx}>{run.text}</Text>;
          })}
        </Text>
      </View>

      {anchors.length > 0 ? <InlineAnchorStrip anchors={anchors} quiet={isQuiet} onSelectAnchor={activateAnchor} /> : null}

      {peekAnchor ? (
        <View
          testID="mobile-inline-anchor-peek"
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
              {formatMobileAnchorLabel(peekAnchor.label, peekAnchor.channel, peekAnchor.targetKind)}
            </Text>
            <Text numberOfLines={2} style={{ color: p.muted, fontSize: 12 }}>
              {peekAnchor.detail
                ? sanitizeMobileInlineText(peekAnchor.detail)
                : formatMobileFriendlyTarget(peekAnchor.targetId, peekAnchor.channel) ?? "已定位原渠道上下文"}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭来源预览"
            onPress={() => setPeekAnchor(null)}
            hitSlop={CAPSULE_HIT_SLOP}
            style={{ minWidth: 32, minHeight: 32, alignItems: "center", justifyContent: "center" }}
          >
            <MaterialCommunityIcons name="close" size={14} color={p.faint} />
          </Pressable>
        </View>
      ) : null}

      {secondaryActions.length > 0 ? (
        <MobileInlineSecondaryActions palette={p} actions={secondaryActions} acking={acking} onAction={(act) => void handleAction(act)} />
      ) : null}

      <View
        testID="mobile-inline-meta"
        style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, opacity: 1 }}
      >
        <Text
          testID="mobile-inline-meta-time"
          accessibilityLabel={deliveredLabel ? `${clock(item.ts)}，${deliveredLabel}` : clock(item.ts)}
          style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}
        >
          {clock(item.ts)}
        </Text>
        {detailRows.length > 0 ? (
          <>
            <Text style={{ color: p.faint, fontSize: 11 }}>·</Text>
            <Pressable
              testID="mobile-inline-fold-toggle"
              accessibilityRole="button"
              accessibilityState={{ expanded: detailsOpen }}
              hitSlop={META_LINK_HIT_SLOP}
              onPress={() => setDetailsOpen((v) => !v)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                borderWidth: 0,
                backgroundColor: "transparent",
                paddingVertical: 2,
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <Text style={{ color: detailsOpen ? p.ink : p.muted, fontSize: 11.5, fontFamily: fonts.body }}>
                {detailsOpen ? "收起" : `${detailRows.length} 条参考`}
              </Text>
              <MaterialCommunityIcons
                name={detailsOpen ? "chevron-up" : "chevron-down"}
                size={13}
                color={detailsOpen ? p.ink : p.faint}
              />
            </Pressable>
          </>
        ) : null}
        {ackAction && !notice.acknowledged ? (
          <>
            <Text style={{ color: p.faint, fontSize: 11 }}>·</Text>
            <Pressable
              testID="mobile-inline-action-ack"
              accessibilityRole="button"
              hitSlop={META_LINK_HIT_SLOP}
              disabled={acking}
              onPress={() => void handleAction(ackAction)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                borderWidth: 0,
                backgroundColor: "transparent",
                paddingVertical: 2,
                opacity: acking ? 0.5 : pressed ? 0.6 : 1,
              })}
            >
              <Text style={{ color: p.faint, fontSize: 11.5, fontFamily: fonts.body }}>不再提醒</Text>
            </Pressable>
          </>
        ) : null}
        {notice.acknowledged ? (
          <>
            <Text style={{ color: p.faint, fontSize: 11 }}>·</Text>
            <MobileAckedPill palette={p} />
          </>
        ) : null}
      </View>

      {detailsOpen && detailRows.length > 0 ? (
        <MobileInlineDetailCard
          palette={p}
          rows={detailRows}
          fallbackStatus={leadStatus}
          onJumpAgent={(key) => { silentAckOnJump(); router.push({ pathname: "/agent/[key]", params: { key } }); }}
          onOpenTask={onOpenTask ? (id) => { silentAckOnJump(); onOpenTask(id); } : undefined}
        />
      ) : null}

      {ackError ? (
        <Text testID="mobile-inline-ack-error" style={{ color: p.error, fontSize: 12, fontFamily: fonts.bodySemi }}>
          {ackError}
        </Text>
      ) : null}
    </View>
  );
});

export const NoticeBubble = memo(function NoticeBubble({
  item,
  onOpenTask,
  onPrefillReply,
}: {
  item: AssistantItem;
  onOpenTask?: (taskId?: string) => void;
  onPrefillReply?: (prompt: string) => void;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const styles = useMemo(() => {
    const md = mdStyles(p, scale * 0.9);
    return { ...md, body: { ...md.body, color: p.muted }, paragraph: { marginTop: 0, marginBottom: 4 } };
  }, [p, scale]);
  const rawNotice = item.notice!;
  const n =
    rawNotice.triageTier === undefined && item.triageTier !== undefined
      ? { ...rawNotice, triageTier: item.triageTier }
      : rawNotice;

  if (isMobileInlineProseNotice(n)) {
    return <InlineProseNoticeView item={item} notice={n} onOpenTask={onOpenTask} onPrefillReply={onPrefillReply} />;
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
