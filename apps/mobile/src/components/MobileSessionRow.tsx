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
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent } from "@herdr-pocket/protocol";
import { agentSpace, agentTitle, canUseMobileChatUi, relTime } from "../lib/format";
import { resolveMobileAgentStatusKey, type MobileSemanticAgentStatus } from "../lib/mobileUiHelpers";

const SHORT_HARNESS_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  opencode: "OpenCode",
  omp: "omp",
  aider: "Aider",
  cursor: "Cursor",
  antigravity: "AGY",
};

function formatShortHarness(harness: string, isShell: boolean): string {
  if (isShell) return "终端";
  const key = harness.trim().toLowerCase();
  return SHORT_HARNESS_LABELS[key] ?? harness.trim();
}
import { useSettings } from "../lib/store";
import { POCKET_MOTION_MS, resolveMotionDuration, triggerCommitHaptic, useReducedMotionFlag } from "../theme/pocketMotion";
import { agentStatusLabel, fonts, radius, space, type Palette } from "../theme/tokens";

const SWIPE_REVEAL_WIDTH_DP = 148;
const SWIPE_SNAP_THRESHOLD_DP = 56;
const SWIPE_ACTIVATE_DX = 14;

/**
 * Pure geometric leading status mark (20×20 optical lane aligned to line 1).
 * Uses ONLY theme tokens (zero emojis, zero forbidden green hexes, zero cartoon stickers).
 */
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
  const AnimatedApi = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
  const pulseRef = useRef<ReactNative.Animated.Value | null>(null);
  if (!pulseRef.current && AnimatedApi?.Value) {
    pulseRef.current = new AnimatedApi.Value(1);
  }

  useEffect(() => {
    const val = pulseRef.current;
    if (!val || !AnimatedApi || status !== "working" || reducedMotion) {
      val?.setValue?.(1);
      return;
    }
    const loop = AnimatedApi.loop(
      AnimatedApi.sequence([
        AnimatedApi.timing(val, { toValue: 0.38, duration: 700, useNativeDriver: true }),
        AnimatedApi.timing(val, { toValue: 1, duration: 700, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [AnimatedApi, reducedMotion, status]);

  if (status === "blocked" || status === "error") {
    const color = status === "error" ? p.error : p.primary;
    const haloBg = status === "error" ? p.errorContainer : p.accentContainer;
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: haloBg,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
      </View>
    );
  }

  if (status === "working") {
    const workingColor = p.almaDotWorking;
    const ringStyle = {
      width: 12,
      height: 12,
      borderRadius: 6,
      borderWidth: 2,
      borderColor: workingColor,
      borderTopColor: "transparent",
    } as const;
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        {AnimatedApi?.View && pulseRef.current ? (
          <AnimatedApi.View style={[ringStyle, { opacity: pulseRef.current }]} />
        ) : (
          <View style={ringStyle} />
        )}
      </View>
    );
  }

  if (status === "done") {
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: p.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: p.divider,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <MaterialCommunityIcons name="check" size={11} color={p.ink} />
      </View>
    );
  }

  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
      <View
        style={{
          width: 7,
          height: 7,
          borderRadius: 3.5,
          backgroundColor: status === "offline" ? p.divider : p.faint,
          opacity: status === "offline" ? 0.85 : 0.55,
        }}
      />
    </View>
  );
});

export interface MobileSessionRowProps {
  agent: Agent;
  online: boolean;
  palette: Palette;
  hostName?: string | null;
  showSpaceName?: boolean;
  showDivider?: boolean;
  onPress: (agent: Agent) => void;
  onOpenTerminal?: (agent: Agent) => void;
  onCopyPath?: (agent: Agent) => void;
  onLongPressPreview?: (agent: Agent) => void;
}

export const MobileSessionRow = memo(function MobileSessionRow({
  agent,
  online,
  palette: p,
  hostName,
  showSpaceName = true,
  showDivider = false,
  onPress,
  onOpenTerminal,
  onCopyPath,
  onLongPressPreview,
}: MobileSessionRowProps) {
  const textScale = useSettings((s) => s.textScale);
  const reducedMotion = useReducedMotionFlag();
  const scale = Number.isFinite(textScale) && textScale > 0 ? Math.min(1.6, Math.max(0.85, textScale)) : 1;

  const statusKey = resolveMobileAgentStatusKey(agent, online);
  const hasSubagentsWorking =
    agent.status !== "working" && agent.status !== "blocked" && (agent.subagentsWorking ?? 0) > 0;
  const statusText = !online ? "离线" : hasSubagentsWorking ? "后台运行中" : agentStatusLabel(agent);
  const needsAttention = statusKey === "blocked" || statusKey === "error";

  const spaceName = showSpaceName ? agentSpace(agent) : null;
  const originPrefix = [spaceName, hostName].filter(Boolean).join(" · ");
  const previewText = agent.preview?.trim() || "";
  const semanticTail = statusKey === "error" ? "出错了" : statusKey === "blocked" ? "需要你" : null;
  const plainProgress = previewText || statusText;
  const metaLine = [originPrefix, plainProgress].filter(Boolean).join(" · ");
  const harnessShort = formatShortHarness(agent.harness, agent.isShell);
  const showHarnessHint = Boolean(harnessShort) && !needsAttention && scale <= 1.15;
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
      const dur = resolveMotionDuration(POCKET_MOTION_MS.morph, reducedMotion);
      if (dur === 0) {
        tx.setValue(toValue);
      } else {
        AnimatedApi.timing(tx, { toValue, duration: dur, useNativeDriver: true }).start();
      }
    },
    [AnimatedApi, reducedMotion],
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
          triggerCommitHaptic(reducedMotion);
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
  }, [PanResponderApi, animateTo, canSwipe, reducedMotion]);

  const rowMinHeight = Math.round(68 * Math.max(1, scale));
  const titleSize = Math.round(15.5 * scale * 10) / 10;
  const titleLineHeight = Math.round(titleSize * 1.38);
  const subSize = Math.round(13 * scale * 10) / 10;
  const subLineHeight = Math.round(subSize * 1.38);

  const rowBody = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${agentTitle(agent)}，${statusText}${metaLine ? `，${metaLine}` : ""}`}
      onPress={() => {
        if (swipedOpenRef.current) {
          closeSwipe();
          return;
        }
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
        alignItems: "flex-start",
        gap: 12,
        paddingHorizontal: 16,
        paddingVertical: Math.round(12 * Math.max(1, scale * 0.96)),
        minHeight: rowMinHeight,
        backgroundColor: pressed ? p.surface2 : p.surface,
        opacity: online ? 1 : 0.62,
      })}
    >
      {/* Leading 20dp optical lane aligned to line 1 baseline */}
      <View style={{ paddingTop: Math.max(2, Math.round((titleLineHeight - 18) / 2)) }}>
        <PocketStatusMark status={statusKey} palette={p} size={18} />
      </View>

      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        {/* Line 1: Title + trailing recency */}
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, minWidth: 0 }}>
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
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 0,
              fontFamily: fonts.mono,
              fontSize: Math.round(11.5 * Math.min(1.3, scale) * 10) / 10,
              color: needsAttention ? p.accentText : p.faint,
            }}
          >
            {timeText}
          </Text>
        </View>

        {/* Line 2: Neutral Space · Device + single semantic accent on status + priority-yielding trailing hint */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minWidth: 0 }}>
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
            {semanticTail ? (
              <>
                {originPrefix ? `${originPrefix} · ` : ""}
                <Text
                  style={{
                    fontFamily: fonts.bodySemi,
                    color: statusKey === "error" ? p.error : p.accentText,
                  }}
                >
                  {semanticTail}
                </Text>
                {previewText && previewText !== semanticTail ? ` · ${previewText}` : ""}
              </>
            ) : (
              metaLine
            )}
          </Text>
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
          ) : showHarnessHint ? (
            <Text
              numberOfLines={1}
              style={{ flexShrink: 0, fontFamily: fonts.body, fontSize: 11, color: p.faint }}
            >
              {harnessShort}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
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
        borderTopWidth: showDivider ? StyleSheet.hairlineWidth : 0,
        borderTopColor: p.divider,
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
}: {
  palette: Palette;
  icon?: "layers-outline" | "laptop" | "message-text-outline" | "magnify";
  title: string;
  body?: string;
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
    </View>
  );
});
