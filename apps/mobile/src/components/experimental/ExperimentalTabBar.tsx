/**
 * Translucent floating 3-tab pill navigation for Experimental Mobile UI (`会话 | 助理 | 设置`).
 * Uses `computeV3TabBarMetrics(insets.bottom)`, Pocket palette tokens (zero hardcoded hex),
 * zero emojis, and displays the unified `需要你` badge count on `会话`.
 */
import { memo } from "react";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";
import { CuteIcon, type CuteIconName } from "../icons";
import { computeV3TabBarMetrics } from "../../lib/layoutMetrics";
import {
  combineExperimentalNeedsYouCount,
  selectOnlineBlockedAgentsCount,
  selectPendingAssistantActionsCount,
  selectProjectBotNeedsYouCount,
} from "../../lib/mobileRenderStability";
import { useAssistant } from "../../lib/assistant";
import {
  computeNeedsYouBadgeCount,
  useMobileBotCollaboration,
} from "../../lib/mobileBotCollaborationClient";
import { useMobileProjectBots } from "../../lib/mobileProjectBotClient";
import { useLive } from "../../lib/store";
import { recordMobileFocusPosition } from "../../lib/uiStateSync";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { usePalette } from "../../theme/theme";
import { fonts, radius } from "../../theme/tokens";

export interface ExperimentalTabSpec {
  routeName: "agents" | "index" | "settings";
  label: "会话" | "助理" | "设置";
  icon: CuteIconName;
  a11y: string;
}

export const EXPERIMENTAL_TAB_SPEC: readonly ExperimentalTabSpec[] = [
  { routeName: "agents", label: "会话", icon: "robot", a11y: "会话总览" },
  { routeName: "index", label: "助理", icon: "chat", a11y: "助理与团队" },
  { routeName: "settings", label: "设置", icon: "gear", a11y: "设置" },
] as const;

export interface ExperimentalTabItemView {
  key: string;
  routeName: ExperimentalTabSpec["routeName"];
  label: ExperimentalTabSpec["label"];
  icon: CuteIconName;
  a11y: string;
  focused: boolean;
  badge: number;
}

export function computeExperimentalNeedsYouBadge(input: {
  agentsByHost: Record<string, Agent[]>;
  devices: Record<string, Device>;
  assistantItems: readonly AssistantItem[];
  projectOverview: ProjectBotOverviewSnapshot | null;
  remoteTotal?: number | null;
}): number {
  return computeNeedsYouBadgeCount(input);
}

export function resolveExperimentalTabItems(input: {
  routes: ReadonlyArray<{ key: string; name: string }>;
  activeIndex: number;
  needsYouCount: number;
  assistantUnread: number;
}): ExperimentalTabItemView[] {
  const activeRouteName = input.routes[input.activeIndex]?.name ?? "index";
  const byName = new Map(input.routes.map((r) => [r.name, r]));
  const out: ExperimentalTabItemView[] = [];
  for (const spec of EXPERIMENTAL_TAB_SPEC) {
    const route = byName.get(spec.routeName);
    if (!route) continue;
    const badge =
      spec.routeName === "agents"
        ? input.needsYouCount
        : spec.routeName === "index"
          ? input.assistantUnread
          : 0;
    out.push({
      key: route.key,
      routeName: spec.routeName,
      label: spec.label,
      icon: spec.icon,
      a11y: spec.a11y,
      focused: activeRouteName === spec.routeName,
      badge: Math.max(0, Math.trunc(badge)),
    });
  }
  return out;
}

function isTabBarHiddenByDescriptor(props: BottomTabBarProps): boolean {
  const activeRoute = props.state.routes[props.state.index];
  if (!activeRoute) return false;
  const opts = props.descriptors[activeRoute.key]?.options;
  const rawStyle = opts?.tabBarStyle;
  if (!rawStyle) return false;
  const flat = StyleSheet.flatten(rawStyle);
  return flat?.display === "none";
}

const selectBlockedAgentsCount = (s: { agents: Record<string, Agent[]>; devices: Record<string, Device> }) =>
  selectOnlineBlockedAgentsCount(s.agents, s.devices);
const selectPendingActionsCount = (s: { items: readonly AssistantItem[] }) =>
  selectPendingAssistantActionsCount(s.items);
const selectProjectNeedsYouCount = (s: { overview: ProjectBotOverviewSnapshot | null }) =>
  selectProjectBotNeedsYouCount(s.overview);
const selectRemoteNeedsYouTotal = (s: { needsYou: { total?: number } | null }) =>
  s.needsYou?.total ?? null;

export const ExperimentalTabBar = memo(function ExperimentalTabBar(
  props: BottomTabBarProps & { bottomOffset?: number; barHeight?: number },
) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { keyboardOpen } = useKeyboardState();
  const blockedAgentsCount = useLive(selectBlockedAgentsCount);
  const pendingActionsCount = useAssistant(selectPendingActionsCount);
  const assistantUnread = useAssistant((s) => s.unread);
  const projectNeedsYouCount = useMobileProjectBots(selectProjectNeedsYouCount);
  const remoteNeedsYouTotal = useMobileBotCollaboration(selectRemoteNeedsYouTotal);

  if (Platform.OS === "android" && keyboardOpen) return null;
  if (isTabBarHiddenByDescriptor(props)) return null;

  const metrics = computeV3TabBarMetrics(insets.bottom);
  const bottomOffset = props.bottomOffset ?? metrics.bottomOffset;
  const barHeight = props.barHeight ?? metrics.barHeight;

  const needsYouCount = combineExperimentalNeedsYouCount({
    blockedAgentsCount,
    pendingActionsCount,
    projectNeedsYouCount,
    remoteTotal: remoteNeedsYouTotal,
  });

  const items = resolveExperimentalTabItems({
    routes: props.state.routes,
    activeIndex: props.state.index,
    needsYouCount,
    assistantUnread,
  });

  return (
    <View
      testID="experimental-tab-bar"
      pointerEvents="box-none"
      style={{
        alignItems: "center",
        paddingBottom: bottomOffset,
        paddingHorizontal: 18,
      }}
    >
      <View
        accessibilityRole="tablist"
        style={{
          width: "100%",
          maxWidth: 332,
          height: barHeight,
          borderRadius: radius.pill,
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 6,
          paddingVertical: 5,
          gap: 4,
          backgroundColor: p.glass,
          borderWidth: 1,
          borderColor: p.divider,
          shadowColor: p.shadow,
          shadowOpacity: p.dark ? 0.34 : 0.12,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: 6 },
          elevation: 6,
        }}
      >
        {items.map((item) => {
          const badgeText = item.badge > 0 ? (item.badge > 99 ? "99+" : String(item.badge)) : null;
          const color = item.focused ? p.accentText : p.muted;
          return (
            <Pressable
              key={item.key}
              testID={`experimental-tab-${item.routeName}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: item.focused }}
              accessibilityLabel={badgeText ? `${item.label}，${badgeText} 条待处理` : item.a11y}
              onPress={() => {
                const ev = props.emitter.emit({
                  type: "tabPress",
                  target: item.key,
                  canPreventDefault: true,
                });
                if (!ev.defaultPrevented) {
                  if (item.routeName === "agents") {
                    recordMobileFocusPosition({ workbenchMode: "work" });
                  } else if (item.routeName === "index") {
                    recordMobileFocusPosition({ workbenchMode: "assistant", assistantSection: "chat" });
                  }
                  if (!item.focused) {
                    props.navigateToTab(item.key);
                  }
                }
              }}
              onLongPress={() => {
                props.emitter.emit({ type: "tabLongPress", target: item.key });
              }}
              style={({ pressed }) => ({
                flex: 1,
                height: "100%",
                borderRadius: radius.pill,
                alignItems: "center",
                justifyContent: "center",
                gap: 2,
                backgroundColor: item.focused
                  ? p.accentContainer
                  : pressed
                    ? p.surface3
                    : "transparent",
                borderWidth: item.focused ? StyleSheet.hairlineWidth : 0,
                borderColor: item.focused ? p.accentBorder : "transparent",
                transform: [{ scale: pressed ? 0.96 : 1 }],
              })}
            >
              <View style={{ position: "relative", alignItems: "center", justifyContent: "center" }}>
                <CuteIcon
                  name={item.icon}
                  size={20}
                  color={color}
                  fill={item.focused ? p.surface : "none"}
                  strokeWidth={item.focused ? 2.2 : 1.9}
                />
                {badgeText ? (
                  <View
                    testID={`experimental-tab-badge-${item.routeName}`}
                    pointerEvents="none"
                    style={{
                      position: "absolute",
                      right: -13,
                      top: -5,
                      minWidth: 16,
                      height: 16,
                      borderRadius: 8,
                      paddingHorizontal: 4,
                      backgroundColor: p.primary,
                      borderWidth: 1.5,
                      borderColor: p.surface,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: p.onPrimary,
                        fontFamily: fonts.monoBold,
                        fontSize: 9.5,
                        lineHeight: 12,
                      }}
                    >
                      {badgeText}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text
                numberOfLines={1}
                style={{
                  fontFamily: item.focused ? fonts.bodyBold : fonts.bodySemi,
                  fontSize: 10.5,
                  lineHeight: 13,
                  color,
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});
