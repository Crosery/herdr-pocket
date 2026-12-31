import { sessionPreview } from "../lib/sessionAttention";
import { memo } from "react";
import { Keyboard, Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, AgentSearchTarget, AgentStatus } from "@herdr-pocket/protocol";
import { usePalette } from "../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space, spaceColors, statusColors } from "../theme/tokens";
import { agentSpace, agentTitle, relTime, stableHash } from "../lib/format";
import { buildSessionDisambiguatorParts, isAgentCompleted, isAgentUnreadDone } from "../lib/mobileProjectLocator";
import { harnessLook } from "../lib/harness";
import { horizontalPad } from "../lib/layoutMetrics";
import { Card, HarnessAvatar, StatusPill } from "./ui";
import { MobileStatusCornerBadge } from "./MobileSessionRow";
import { StatusIndicatorGlyph } from "./StatusIndicatorGlyph";
import { resolveMobileAgentStatusKey } from "../lib/mobileUiHelpers";
import { useLive, useSettings, type LinkStatus } from "../lib/store";
import { signOut } from "../lib/session";
import { sameAgentRowFields } from "../lib/mobileRenderStability";
import { prefetchMobileSessionEvents } from "../lib/mobileSessionEventsCache";
import { openAgentGuarded, type AgentNavTab } from "../lib/mobileNavGuard";
import { mobileRouter } from "../lib/routerReadiness";

export function openAgent(key: string, tab?: AgentNavTab, search?: AgentSearchTarget) {
  openAgentGuarded(mobileRouter, { key, tab, search }, { keyboard: Keyboard });
}

/** "space · title" (title alone when there is no space or they are the same). */
export function spacedTitle(a: Agent): string {
  const sp = agentSpace(a);
  const t = agentTitle(a);
  return sp && !t.startsWith(sp) ? `${sp} · ${t}` : t;
}

/** Coloured square with the first character of a space name. */
export function SpaceBadge({ name, size = 22 }: { name: string; size?: number }) {
  const p = usePalette();
  const c = spaceColors(name, p, stableHash);
  return (
    <View style={{ width: size, height: size, borderRadius: Math.round(size * 0.3), backgroundColor: c.bg, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: c.fg, fontFamily: fonts.bodyBold, fontSize: size * 0.55, lineHeight: size * 0.8 }}>{Array.from(name)[0] ?? "?"}</Text>
    </View>
  );
}

/**
 * Messages typed into a busy agent that its program has not taken yet (they sit
 * in its input box until the turn ends). Nothing when none are waiting.
 */
export function QueuedChip({ agent }: { agent: Agent }) {
  const p = usePalette();
  if (!agent.queued) return null;
  return (
    <View
      accessibilityLabel={`${agent.queued} 条消息排在它的输入框里，这一轮完了才会处理`}
      style={{
        maxWidth: "100%",
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        backgroundColor: p.accentContainer,
        borderRadius: radius.pill,
        paddingHorizontal: 7,
        paddingVertical: 2,
      }}
    >
      <View style={{ width: 6, height: 6, borderRadius: 3, flexShrink: 0, backgroundColor: p.primary }} />
      <Text numberOfLines={1} style={{ flexShrink: 1, color: p.accentText, fontFamily: fonts.bodySemi, fontSize: 11.5 }}>
        排队中 {agent.queued}
      </Text>
    </View>
  );
}

type AgentRowProps = {
  agent: Agent;
  offline?: boolean;
  deviceName?: string;
  /** Changes once a minute, so the "N 分钟前" line stays current while the agent itself does not change. */
  minute?: number;
  /** The row sits under its space's header: the title goes without the "space ·" prefix. */
  plainTitle?: boolean;
  /** True for the last row in a hairline section (omits trailing bottom divider). */
  lastInSection?: boolean;
  /** Long press: quick actions. Pass a stable function (the row does not re-render for it). */
  onLongPress?: (a: Agent) => void;
};

/**
 * A relay snapshot brings every agent of a computer as a new object; a row only re-renders when
 * something it shows changed (all Agent fields are plain values), or when the minute ticks.
 */
function sameRow(a: AgentRowProps, b: AgentRowProps): boolean {
  if (
    a.offline !== b.offline ||
    a.deviceName !== b.deviceName ||
    a.minute !== b.minute ||
    a.plainTitle !== b.plainTitle ||
    a.lastInSection !== b.lastInSection ||
    a.onLongPress !== b.onLongPress
  ) {
    return false;
  }
  if (a.agent === b.agent) return true;
  return sameAgentRowFields(a.agent, b.agent);
}

export const AgentRow = memo(function AgentRow({ agent, offline, deviceName, plainTitle, lastInSection, onLongPress }: AgentRowProps) {
  const p = usePalette();
  const textScale = useSettings((s) => s.textScale);
  const scale = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.6, Math.max(0.85, textScale)) : 1;
  const effStatus = effectiveAgentStatus(agent);
  const completed = isAgentCompleted(agent, !offline);
  const unreadDone = isAgentUnreadDone(agent, !offline);
  const disambiguated = buildSessionDisambiguatorParts(agent, {
    includeSpace: !plainTitle,
    deviceName,
    preview: sessionPreview(agent.preview, { completed, errored: Boolean(agent.errored) }),
  });
  const errorNote = agent.errored ? (agent.statusNote?.trim() || "") : "";
  const subagentsFailed = Math.max(0, agent.subagentsFailed ?? 0);
  const sub =
    errorNote ||
    (disambiguated.length > 0
      ? disambiguated.join(" · ")
      : harnessLook(agent.harness, agent.isShell).label);
  const statusKey = resolveMobileAgentStatusKey(agent, !offline);
  const title = agentTitle(agent);
  const rawStatusText = agentStatusLabel(agent);
  const statusText =
    effStatus === "blocked" && !agent.errored
      ? "等你处理"
      : effStatus === "working" && !agent.errored && rawStatusText === "工作中"
        ? "运行中"
        : completed && !agent.errored
          ? "已完成"
          : rawStatusText;
  const workingCobalt = p.dark ? "#60A5FA" : "#2563EB";
  const hasBadges = Boolean(agent.listeningPorts?.length || agent.subagents || subagentsFailed > 0 || (!offline && agent.queued));
  return (
    <Pressable
      accessibilityRole="button"
      onPressIn={
        !offline && !agent.isShell
          ? () => {
              void prefetchMobileSessionEvents(agent.deviceId, agent.key, agent.sessionKey);
            }
          : undefined
      }
      onPress={() => openAgent(agent.key)}
      onLongPress={onLongPress ? () => onLongPress(agent) : undefined}
      accessibilityLabel={`${title}，${harnessLook(agent.harness, agent.isShell).label}，${offline ? "电脑离线" : statusText}${onLongPress ? "，长按有更多操作" : ""}`}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "flex-start",
        paddingVertical: Math.round(13 * Math.max(1, scale * 0.96)),
        paddingHorizontal: 16,
        gap: 12,
        minHeight: Math.round(66 * Math.max(1, scale)),
        backgroundColor: pressed ? p.surface2 : "transparent",
        borderBottomWidth: lastInSection ? 0 : StyleSheet.hairlineWidth,
        borderBottomColor: p.divider,
        opacity: offline ? 0.65 : 1,
      })}
    >
      <View style={{ width: 34, height: 34, flexShrink: 0, position: "relative", alignItems: "center", justifyContent: "center", marginTop: 2 }}>
        <HarnessAvatar harness={agent.harness} isShell={agent.isShell} dim={offline} size={34} />
        <MobileStatusCornerBadge status={statusKey} palette={p} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.bodyBold, fontSize: 15.5, color: offline ? p.muted : p.ink }}>
            {title}
          </Text>
          <View style={{ flexShrink: 0 }}>
            {!offline ? (
              completed && !unreadDone && !agent.errored ? (
                <View
                  testID="agent-row-completed-pill"
                  accessibilityLabel="已完成"
                  style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 7,
                      paddingVertical: 2,
                      borderRadius: radius.pill,
                      backgroundColor: p.mintContainer,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: p.divider,
                    }}
                  >
                    <MaterialCommunityIcons name="check-circle-outline" size={12.5} color={p.mint} />
                    <Text numberOfLines={1} style={{ color: p.mint, fontFamily: fonts.bodySemi, fontSize: 11.5 }}>
                      已完成
                    </Text>
                  </View>
                  <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                </View>
              ) : (
                <StatusPill status={effStatus} label={statusText} errored={agent.errored} compact alma />
              )
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <StatusIndicatorGlyph state="offline" size={14} />
                <Text style={{ color: p.faint, fontFamily: fonts.bodySemi, fontSize: 12 }}>离线</Text>
                <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
              </View>
            )}
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: offline ? p.faint : errorNote ? p.error : p.muted }}>
            {sub}
          </Text>
          <Text numberOfLines={1} style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
            {relTime(agent.statusSince ?? agent.updatedAt)}
          </Text>
        </View>
        {hasBadges ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 2, minWidth: 0 }}>
            {agent.listeningPorts?.length ? (
              <View
                accessibilityLabel={`监听 ${agent.listeningPorts.length} 个端口，主端口 ${agent.listeningPorts[0]?.port}`}
                style={{
                  maxWidth: "100%",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  backgroundColor: p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  borderRadius: radius.pill,
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                }}
              >
                <MaterialCommunityIcons name="access-point" size={11} color={p.muted} />
                <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontFamily: fonts.monoBold, fontSize: 10.5 }}>
                  :{agent.listeningPorts[0]?.port}
                  {agent.listeningPorts.length > 1 ? ` +${agent.listeningPorts.length - 1}` : ""}
                </Text>
              </View>
            ) : null}
            {agent.subagents ? (
              <View
                accessibilityLabel={`${agent.subagents} 个子 agent${agent.subagentsWorking ? `，${agent.subagentsWorking} 个运行中` : ""}`}
                style={{
                  maxWidth: "100%",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  backgroundColor: p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                  borderRadius: radius.pill,
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                }}
              >
                <MaterialCommunityIcons name="robot-outline" size={11.5} color={agent.subagentsWorking ? workingCobalt : p.muted} />
                {agent.subagentsWorking ? <View style={{ width: 5, height: 5, borderRadius: 3, flexShrink: 0, backgroundColor: workingCobalt }} /> : null}
                <Text numberOfLines={1} style={{ flexShrink: 1, color: agent.subagentsWorking ? workingCobalt : p.muted, fontFamily: fonts.bodySemi, fontSize: 11 }}>
                  {agent.subagentsWorking ? `子任务 ${agent.subagentsWorking}/${agent.subagents} 运行中` : `子 agent ${agent.subagents}`}
                </Text>
              </View>
            ) : null}
            {subagentsFailed > 0 ? (
              <View
                testID="agent-row-subagents-failed"
                accessibilityLabel={`${subagentsFailed} 个子任务失败`}
                style={{
                  maxWidth: "100%",
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  backgroundColor: p.errorContainer,
                  borderRadius: radius.pill,
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                }}
              >
                <MaterialCommunityIcons name="alert-circle-outline" size={11.5} color={p.error} />
                <Text numberOfLines={1} style={{ flexShrink: 1, color: p.error, fontFamily: fonts.monoBold, fontSize: 11 }}>
                  {subagentsFailed} 失败
                </Text>
              </View>
            ) : null}
            {offline ? null : <QueuedChip agent={agent} />}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}, sameRow);

const TILES: { s: AgentStatus; label: string; icon: "heart-outline" | "play-circle-outline" | "check-circle-outline" }[] = [
  { s: "blocked", label: "需要你", icon: "heart-outline" },
  { s: "working", label: "工作中", icon: "play-circle-outline" },
  { s: "done", label: "已完成", icon: "check-circle-outline" },
];

/** Three pastel stat tiles; tapping one filters the list. */
export function OverviewCard({ counts, onPick, active }: { counts: Record<AgentStatus, number>; onPick: (s: AgentStatus | null) => void; active: AgentStatus | null }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", gap: space.sm }}>
      {TILES.map(({ s, label, icon }) => {
        const c = statusColors(s, p);
        const on = active === s;
        return (
          <Card
            key={s}
            flat
            onPress={() => onPick(on ? null : s)}
            outerStyle={{ flex: 1 }}
            accessibilityLabel={`${label} ${counts[s]} 个，点按${on ? "取消" : ""}筛选`}
            style={{
              backgroundColor: c.bg,
              borderRadius: radius.card,
              borderWidth: 2,
              borderColor: on ? c.fg : "transparent",
              paddingVertical: space.md,
              paddingHorizontal: space.md,
              minHeight: 92,
              justifyContent: "space-between",
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <MaterialCommunityIcons name={icon} size={16} color={c.fg} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: c.fg }}>{label}</Text>
            </View>
            <Text style={{ fontFamily: fonts.cute, fontSize: 32, lineHeight: 40, color: c.fg }}>{counts[s]}</Text>
          </Card>
        );
      })}
    </View>
  );
}

const LINK_COPY: Record<LinkStatus, { text: string; icon: "wifi-off" | "sync" | "lock-alert" } | null> = {
  idle: null,
  online: null,
  connecting: { text: "正在连接服务器…", icon: "sync" },
  offline: { text: "和服务器断开了，正在重连", icon: "wifi-off" },
  unauthorized: { text: "这台手机的授权已失效，点这里重新配对", icon: "lock-alert" },
};

export function ConnectionBanner() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const link = useLive((s) => s.link);
  const copy = LINK_COPY[link];
  if (!copy) return null;
  const warn = link !== "connecting";
  const fg = warn ? p.error : p.ink;
  const repair = link === "unauthorized";
  return (
    <Pressable
      disabled={!repair}
      accessibilityRole={repair ? "button" : undefined}
      onPress={() => {
        signOut().then(() => mobileRouter.replace("/connect"));
      }}
      accessibilityLiveRegion="polite"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        marginLeft: horizontalPad(space.lg, insets.left),
        marginRight: horizontalPad(space.lg, insets.right),
        marginBottom: space.sm,
        paddingHorizontal: space.lg,
        paddingVertical: space.sm,
        borderRadius: radius.pill,
        backgroundColor: warn ? p.errorContainer : p.lavenderContainer,
      }}
    >
      <MaterialCommunityIcons name={copy.icon} size={16} color={fg} />
      <Text style={{ flex: 1, fontSize: 13.5, color: fg }}>{copy.text}</Text>
      {repair ? <MaterialCommunityIcons name="chevron-right" size={18} color={fg} /> : null}
    </Pressable>
  );
}
