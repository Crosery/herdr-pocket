/**
 * Character-free, editorial session list row (`MobileSessionRow`), crisp geometric
 * leading status mark (`PocketStatusMark`), and character-free session empty view
 * (`MobileQuietSessionEmpty`).
 *
 * Design contract (charter §04):
 * - Zero cartoon characters/stickers/rainbow tiles in session rows, search, or empty states.
 * - Leading status mark + title on line 1; project/space + device + latest progress on line 2.
 * - 16dp horizontal padding; minHeight 64–76dp growing cleanly with dynamic `textScale`.
 * - Reversible horizontal left-swipe reveals direct non-destructive quick actions (`对话`/`终端`/`复制`),
 *   keeping the left edge free for system back-swipe and vertical scroll prioritized.
 * - Long-press triggers in-place preview (never navigates or performs destructive actions).
 */
import { sessionPreview } from "../lib/sessionAttention";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent } from "@herdr-pocket/protocol";
import { agentSpace, agentTitle, canUseMobileChatUi, relTime } from "../lib/format";
import { buildSessionDisambiguatorParts, isAgentCompleted, isAgentUnreadDone } from "../lib/mobileProjectLocator";
import { resolveMobileAgentStatusKey, resolveMobileAgentStatusStyle, type MobileSemanticAgentStatus } from "../lib/mobileUiHelpers";
import { prefetchMobileSessionEvents } from "../lib/mobileSessionEventsCache";
import { notifyMobileTap } from "../lib/mobileTapHook";
import { useSettings } from "../lib/store";
import { POCKET_MOTION_MS, resolveMotionDuration, triggerCommitHaptic, useAppActiveFlag, useReducedMotionFlag } from "../theme/pocketMotion";
import { agentStatusLabel, fonts, radius, space, type Palette } from "../theme/tokens";
import { StatusIndicatorGlyph, type StatusIndicatorGlyphState } from "./StatusIndicatorGlyph";

function toStatusGlyphState(status: MobileSemanticAgentStatus): StatusIndicatorGlyphState {
  return status === "unknown" ? "idle" : status;
}

const SWIPE_REVEAL_WIDTH_DP = 148;
const SWIPE_SNAP_THRESHOLD_DP = 56;
const SWIPE_ACTIVATE_DX = 14;

/**
 * Pure leading status mark (optical lane aligned to line 1) backed by the shared
 * 6-skin `StatusIndicatorGlyph` so Experimental UI matches the user's selected status style.
 */
const PocketStatusMarkCore = memo(function PocketStatusMarkCore({
  status,
  palette: p,
  size = 18,
}: {
  status: MobileSemanticAgentStatus;
  palette: Palette;
  size?: number;
  reducedMotion: boolean;
  appActive: boolean;
}) {
  return (
    <View
      testID="pocket-status-mark"
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center", flexShrink: 0 }}
    >
      <StatusIndicatorGlyph state={toStatusGlyphState(status)} palette={p} compact size={Math.max(14, size - 2)} />
    </View>
  );
});

export const PocketStatusMark = memo(function PocketStatusMark({
  status,
  palette: p,
  size = 18,
}: {
  status: MobileSemanticAgentStatus;
  palette: Palette;
  size?: number;
}) {
  const reducedMotion = useReducedMotionFlag();
  const appActive = useAppActiveFlag();
  return <PocketStatusMarkCore status={status} palette={p} size={size} reducedMotion={reducedMotion} appActive={appActive} />;
});

/**
 * Compact 9–10dp corner status badge overlaid at the bottom-right of a `HarnessAvatar`,
 * separated by a 1.5dp surface ring. Only `working` animates subtly (respecting reduced motion).
 */
const MobileStatusCornerBadgeCore = memo(function MobileStatusCornerBadgeCore({
  status,
  palette: p,
  reducedMotion,
  appActive,
}: {
  status: MobileSemanticAgentStatus;
  palette: Palette;
  reducedMotion: boolean;
  appActive: boolean;
}) {
  const AnimatedApi = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
  const pulseRef = useRef<ReactNative.Animated.Value | null>(null);
  if (!pulseRef.current && AnimatedApi?.Value) {
    pulseRef.current = new AnimatedApi.Value(1);
  }

  useEffect(() => {
    const val = pulseRef.current;
    if (!val || !AnimatedApi || status !== "working" || reducedMotion || !appActive) {
      val?.setValue?.(1);
      return;
    }
    const loop = AnimatedApi.loop(
      AnimatedApi.sequence([
        AnimatedApi.timing(val, { toValue: 0.42, duration: 750, useNativeDriver: true }),
        AnimatedApi.timing(val, { toValue: 1, duration: 750, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [AnimatedApi, appActive, reducedMotion, status]);

  if (status === "idle") return null;

  const dotColor = resolveMobileAgentStatusStyle(status, p).dot;
  const badgeStyle = {
    position: "absolute" as const,
    right: -2,
    bottom: -2,
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: dotColor,
    borderWidth: 1.5,
    borderColor: p.surface,
  };

  if (status === "working" && AnimatedApi?.View && pulseRef.current) {
    return <AnimatedApi.View pointerEvents="none" style={[badgeStyle, { opacity: pulseRef.current }]} />;
  }
  return <View pointerEvents="none" style={badgeStyle} />;
});

export const MobileStatusCornerBadge = memo(function MobileStatusCornerBadge({
  status,
  palette: p,
}: {
  status: MobileSemanticAgentStatus;
  palette: Palette;
}) {
  const reducedMotion = useReducedMotionFlag();
  const appActive = useAppActiveFlag();
  return <MobileStatusCornerBadgeCore status={status} palette={p} reducedMotion={reducedMotion} appActive={appActive} />;
});

export interface MobileSessionRowProps {
  agent: Agent;
  online: boolean;
  palette: Palette;
  /** Real `HarnessAvatar` (respecting user-selected `agentIconTheme`) rendered at leading lane. */
  avatar?: ReactNode;
  hostName?: string | null;
  showSpaceName?: boolean;
  showDivider?: boolean;
  /** True when rendered under the `需要你` section header so rows avoid repeating "需要你" on every line. */
  inNeedsYouSection?: boolean;
  onPress: (agent: Agent) => void;
  onOpenTerminal?: (agent: Agent) => void;
  onCopyPath?: (agent: Agent) => void;
  onLongPressPreview?: (agent: Agent) => void;
}

export const MobileSessionRow = memo(function MobileSessionRow({
  agent,
  online,
  palette: p,
  avatar,
  hostName,
  showSpaceName = true,
  showDivider = false,
  inNeedsYouSection = false,
  onPress,
  onOpenTerminal,
  onCopyPath,
  onLongPressPreview,
}: MobileSessionRowProps) {
  const textScale = useSettings((s) => s.textScale);
  const reducedMotion = useReducedMotionFlag();
  const appActive = useAppActiveFlag();
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const scale = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.6, Math.max(0.85, textScale)) : 1;

  const statusKey = resolveMobileAgentStatusKey(agent, online);
  const hasSubagentsWorking =
    agent.status !== "working" && agent.status !== "blocked" && (agent.subagentsWorking ?? 0) > 0;
  const completed = !hasSubagentsWorking && isAgentCompleted(agent, online);
  const unreadDone = !hasSubagentsWorking && isAgentUnreadDone(agent, online);
  const statusText = !online ? "离线" : hasSubagentsWorking ? "后台运行中" : completed ? "已完成" : agentStatusLabel(agent);
  const needsAttention = statusKey === "blocked" || statusKey === "error";

  const spaceName = showSpaceName ? agentSpace(agent) : null;
  const errorStatusNote = agent.errored ? (agent.statusNote?.trim() || "") : "";
  const subagentsFailed = Math.max(0, agent.subagentsFailed ?? 0);
  const previewText = sessionPreview(agent.preview, { completed, errored: Boolean(agent.errored) }) || "";
  const semanticTail =
    statusKey === "error"
      ? "出错了"
      : statusKey === "blocked" && !inNeedsYouSection
        ? "需要你"
        : completed
          ? "已完成"
          : null;
  const distinctPreview = previewText && previewText !== semanticTail ? previewText : "";
  const spaceDisambig = buildSessionDisambiguatorParts(agent, {
    includeSpace: showSpaceName,
    deviceName: null,
    preview: null,
  });
  const originPrefix = [...spaceDisambig, hostName].filter(Boolean).join(" · ");
  const trailingScopeParts = needsAttention && showSpaceName ? [spaceName] : spaceDisambig;
  const statusTrailingParts =
    statusKey === "error" && errorStatusNote
      ? [errorStatusNote, hostName, ...trailingScopeParts]
      : needsAttention && distinctPreview && distinctPreview !== agent.preview?.trim()
        ? [distinctPreview, hostName, ...trailingScopeParts]
        : [hostName, ...trailingScopeParts, distinctPreview];
  const statusTrailingOrigin = statusTrailingParts.filter(Boolean).join(" · ");
  const plainProgress =
    statusKey === "blocked" && inNeedsYouSection
      ? previewText
      : previewText || statusText;
  const metaLine = [originPrefix, plainProgress].filter(Boolean).join(" · ") || statusText;
  const a11yDetail = semanticTail ? statusTrailingOrigin : metaLine !== statusText ? metaLine : "";
  const rowA11yLabel = [
    agentTitle(agent),
    semanticTail ?? statusText,
    a11yDetail,
    subagentsFailed > 0 ? `${subagentsFailed} 个子任务失败` : "",
  ]
    .filter(Boolean)
    .join("，");
  const timeText = relTime(agent.statusSince ?? agent.updatedAt);

  // Reversible horizontal left-swipe revealing direct non-destructive actions.
  const [swipedOpen, setSwipedOpen] = useState(false);
  const swipedOpenRef = useRef(false);
  const hapticFiredRef = useRef(false);
  const AnimatedApi = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
  const PanResponderApi = (ReactNative as { PanResponder?: typeof ReactNative.PanResponder }).PanResponder;
  const txRef = useRef<ReactNative.Animated.Value | null>(null);
  if (!txRef.current && AnimatedApi?.Value) {
    txRef.current = new AnimatedApi.Value(0);
  }

  const animateTo = useCallback(
    (toValue: number, openAfter: boolean) => {
      swipedOpenRef.current = openAfter;
      setSwipedOpen(openAfter);
      const tx = txRef.current;
      if (!tx || !AnimatedApi) return;
      const dur = resolveMotionDuration(POCKET_MOTION_MS.morph, reducedMotionRef.current);
      if (dur === 0) {
        tx.setValue(toValue);
      } else {
        AnimatedApi.timing(tx, { toValue, duration: dur, useNativeDriver: true }).start();
      }
    },
    [AnimatedApi],
  );

  const closeSwipe = useCallback(() => {
    if (swipedOpenRef.current) animateTo(0, false);
  }, [animateTo]);

  useEffect(() => {
    swipedOpenRef.current = false;
    setSwipedOpen(false);
    txRef.current?.setValue?.(0);
  }, [agent.key]);

  const canSwipe = Boolean(onOpenTerminal || onCopyPath);
  const panHandlers = useMemo(() => {
    if (!canSwipe || !PanResponderApi?.create) return {};
    const responder = PanResponderApi.create({
      onMoveShouldSetPanResponder: (_evt, g) =>
        Math.abs(g.dx) > SWIPE_ACTIVATE_DX &&
        Math.abs(g.dx) > Math.abs(g.dy) * 1.5 &&
        (g.dx < 0 || swipedOpenRef.current),
      onPanResponderGrant: () => {
        hapticFiredRef.current = false;
      },
      onPanResponderMove: (_evt, g) => {
        const base = swipedOpenRef.current ? -SWIPE_REVEAL_WIDTH_DP : 0;
        const clamped = Math.max(-SWIPE_REVEAL_WIDTH_DP, Math.min(0, base + g.dx));
        txRef.current?.setValue?.(clamped);
        if (!swipedOpenRef.current && clamped <= -SWIPE_SNAP_THRESHOLD_DP && !hapticFiredRef.current) {
          hapticFiredRef.current = true;
          triggerCommitHaptic(reducedMotionRef.current);
        }
      },
      onPanResponderRelease: (_evt, g) => {
        const base = swipedOpenRef.current ? -SWIPE_REVEAL_WIDTH_DP : 0;
        const finalX = base + g.dx;
        const shouldOpen = finalX <= -SWIPE_SNAP_THRESHOLD_DP || g.vx < -0.45;
        animateTo(shouldOpen ? -SWIPE_REVEAL_WIDTH_DP : 0, shouldOpen);
      },
      onPanResponderTerminate: () => {
        animateTo(swipedOpenRef.current ? -SWIPE_REVEAL_WIDTH_DP : 0, swipedOpenRef.current);
      },
    });
    return responder.panHandlers;
  }, [PanResponderApi, animateTo, canSwipe]);

  const rowMinHeight = Math.round(68 * Math.max(1, scale));
  const titleSize = Math.round(16 * scale * 10) / 10;
  const titleLineHeight = Math.round(22 * scale * 10) / 10;
  const subSize = Math.round(13 * scale * 10) / 10;
  const subLineHeight = Math.round(18 * scale * 10) / 10;
  const dividerInsetLeft = avatar ? 62 : 46;

  const rowBody = (
    <View style={{ backgroundColor: p.surface }}>
      {showDivider ? (
        <View
          pointerEvents="none"
          style={{
            height: StyleSheet.hairlineWidth,
            backgroundColor: p.divider,
            marginLeft: dividerInsetLeft,
          }}
        />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={rowA11yLabel}
        onPressIn={() => {
          if (online && !agent.isShell) {
            prefetchMobileSessionEvents(agent.deviceId, agent.key, agent.sessionKey);
          }
        }}
        onPress={() => {
          if (swipedOpenRef.current) {
            closeSwipe();
            return;
          }
          notifyMobileTap("session-row:open");
          onPress(agent);
        }}
        onLongPress={
          onLongPressPreview
            ? () => {
                triggerCommitHaptic(reducedMotion);
                onLongPressPreview(agent);
              }
            : undefined
        }
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingHorizontal: 16,
          paddingVertical: Math.round(12 * Math.max(1, scale * 0.96)),
          minHeight: rowMinHeight,
          backgroundColor: pressed ? p.surface2 : p.surface,
          opacity: online ? 1 : 0.62,
        })}
      >
        {/* Leading real HarnessAvatar (34dp, vertically centered against 2 lines) + subtle corner status badge */}
        {avatar ? (
          <View style={{ width: 34, height: 34, flexShrink: 0, position: "relative", alignItems: "center", justifyContent: "center" }}>
            {avatar}
            <MobileStatusCornerBadgeCore status={statusKey} palette={p} reducedMotion={reducedMotion} appActive={appActive} />
          </View>
        ) : (
          <PocketStatusMarkCore status={statusKey} palette={p} size={18} reducedMotion={reducedMotion} appActive={appActive} />
        )}

        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          {/* Line 1: Title (16/22) + live 6-skin status glyph + calm muted recency (11.5) */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                fontFamily: needsAttention ? fonts.bodyBold : fonts.bodySemi,
                fontSize: titleSize,
                lineHeight: titleLineHeight,
                color: online ? p.ink : p.muted,
              }}
            >
              {agentTitle(agent)}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {avatar ? (
                <View testID="mobile-session-row-status-glyph" style={{ alignItems: "center", justifyContent: "center" }}>
                  <StatusIndicatorGlyph state={toStatusGlyphState(statusKey)} palette={p} compact size={15} />
                </View>
              ) : null}
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 0,
                  fontFamily: fonts.mono,
                  fontSize: Math.round(11.5 * Math.min(1.25, scale) * 10) / 10,
                  color: p.faint,
                }}
              >
                {timeText}
              </Text>
            </View>
          </View>

          {/* Line 2 (13/18): Non-shrinking error/needs-you status head ahead of yielding cross-host origin, or neutral Space · Device + progress */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minWidth: 0 }}>
            {semanticTail ? (
              <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Text
                  testID={completed ? "mobile-session-row-completed-head" : "mobile-session-row-status-head"}
                  numberOfLines={1}
                  style={{
                    flexShrink: 0,
                    fontFamily: completed && !unreadDone ? fonts.bodySemi : fonts.bodyBold,
                    fontSize: subSize,
                    lineHeight: subLineHeight,
                    color: statusKey === "error" ? p.error : completed ? p.mint : p.accentText,
                  }}
                >
                  {semanticTail}
                </Text>
                {statusTrailingOrigin ? (
                  <Text
                    testID="mobile-session-row-status-origin"
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontFamily: fonts.body,
                      fontSize: subSize,
                      lineHeight: subLineHeight,
                      color: statusKey === "error" && errorStatusNote ? p.error : p.muted,
                    }}
                  >
                    {`· ${statusTrailingOrigin}`}
                  </Text>
                ) : null}
              </View>
            ) : (
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontFamily: fonts.body,
                  fontSize: subSize,
                  lineHeight: subLineHeight,
                  color: p.muted,
                }}
              >
                {statusKey === "blocked" && inNeedsYouSection && previewText ? (
                  <>
                    {originPrefix ? `${originPrefix} · ` : ""}
                    <Text style={{ fontFamily: fonts.body, color: p.ink }}>{previewText}</Text>
                  </>
                ) : (
                  metaLine
                )}
              </Text>
            )}
            {subagentsFailed > 0 ? (
              <View
                testID="mobile-session-row-subagents-failed"
                style={{
                  flexShrink: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingHorizontal: 6,
                  paddingVertical: 1.5,
                  borderRadius: radius.pill,
                  backgroundColor: p.errorContainer,
                }}
              >
                <MaterialCommunityIcons name="alert-circle-outline" size={11} color={p.error} />
                <Text numberOfLines={1} style={{ fontFamily: fonts.monoBold, fontSize: 10.5, color: p.error }}>
                  {subagentsFailed} 失败
                </Text>
              </View>
            ) : null}
            {agent.queued ? (
              <Text
                numberOfLines={1}
                style={{ flexShrink: 0, fontFamily: fonts.monoBold, fontSize: 11, color: p.accentText }}
              >
                排队 {agent.queued}
              </Text>
            ) : agent.subagentsWorking ? (
              <Text
                numberOfLines={1}
                style={{ flexShrink: 0, fontFamily: fonts.mono, fontSize: 11, color: p.almaDotWorking }}
              >
                {agent.subagentsWorking} 子任务
              </Text>
            ) : null}
          </View>
        </View>
      </Pressable>
    </View>
  );

  const AnimatedView = AnimatedApi?.View;
  const foreground =
    canSwipe && AnimatedView && txRef.current ? (
      <AnimatedView {...panHandlers} style={{ transform: [{ translateX: txRef.current }] }}>
        {rowBody}
      </AnimatedView>
    ) : (
      rowBody
    );

  return (
    <View
      style={{
        position: "relative",
        overflow: "hidden",
        backgroundColor: p.surface2,
      }}
    >
      {canSwipe && swipedOpen ? (
        <View
          accessibilityRole="toolbar"
          style={{
            position: "absolute",
            right: 0,
            top: 0,
            bottom: 0,
            width: SWIPE_REVEAL_WIDTH_DP,
            flexDirection: "row",
            alignItems: "stretch",
            backgroundColor: p.surface2,
          }}
        >
          {onOpenTerminal ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`查看 ${agentTitle(agent)} 终端`}
              onPress={() => {
                closeSwipe();
                onOpenTerminal(agent);
              }}
              style={({ pressed }) => ({
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                gap: 2,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderLeftWidth: StyleSheet.hairlineWidth,
                borderLeftColor: p.divider,
              })}
            >
              <MaterialCommunityIcons
                name={canUseMobileChatUi(agent) ? "console" : "message-text-outline"}
                size={17}
                color={p.ink}
              />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.ink }}>终端</Text>
            </Pressable>
          ) : null}
          {onCopyPath ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`复制 ${agentTitle(agent)} 路径`}
              onPress={() => {
                closeSwipe();
                onCopyPath(agent);
              }}
              style={({ pressed }) => ({
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                gap: 2,
                backgroundColor: pressed ? p.accentPressed : p.accentContainer,
                borderLeftWidth: StyleSheet.hairlineWidth,
                borderLeftColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="content-copy" size={16} color={p.accentText} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.accentText }}>路径</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {foreground}
    </View>
  );
});

/**
 * Character-free quiet empty state for session lists, search results, and loading slots.
 * Replaces cartoon mascots in work chrome while leaving global `EmptyState` untouched.
 */
export const MobileQuietSessionEmpty = memo(function MobileQuietSessionEmpty({
  palette: p,
  icon = "layers-outline",
  title,
  body,
  actionLabel,
  actionIcon = "qrcode-scan",
  actionTestID,
  onAction,
}: {
  palette: Palette;
  icon?: "layers-outline" | "laptop" | "message-text-outline" | "magnify";
  title: string;
  body?: string;
  actionLabel?: string;
  actionIcon?: "qrcode-scan" | "plus";
  actionTestID?: string;
  onAction?: () => void;
}) {
  return (
    <View
      testID="mobile-quiet-session-empty"
      style={{
        alignItems: "center",
        paddingVertical: space.xxxl,
        paddingHorizontal: space.xxl,
        gap: space.sm,
      }}
    >
      <View
        style={{
          width: 48,
          height: 48,
          borderRadius: 16,
          backgroundColor: p.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.divider,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <MaterialCommunityIcons name={icon} size={22} color={p.muted} />
      </View>
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink, textAlign: "center" }}>
        {title}
      </Text>
      {body ? (
        <Text style={{ fontFamily: fonts.body, fontSize: 13.5, lineHeight: 20, color: p.muted, textAlign: "center", maxWidth: 300 }}>
          {body}
        </Text>
      ) : null}
      {actionLabel && onAction ? (
        <Pressable
          testID={actionTestID}
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          onPress={onAction}
          style={({ pressed }) => ({
            marginTop: space.sm,
            minHeight: 46,
            paddingHorizontal: 22,
            borderRadius: radius.pill,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            backgroundColor: pressed ? p.primaryPressed : p.primary,
          })}
        >
          <MaterialCommunityIcons name={actionIcon} size={18} color={p.onPrimary} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.onPrimary }}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
});
