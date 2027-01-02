/** Docked fixed 4-tab navigation (`会话 / 助理 / 设备 / 设置`). */
import { memo, useCallback, useMemo, useRef } from "react";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";
import type { CuteIconName } from "../icons";
import { computeV3TabBarMetrics } from "../../lib/layoutMetrics";
import { useAssistant } from "../../lib/assistant";
import { computeNeedsYouBadgeCount } from "../../lib/mobileBotCollaborationClient";
import { notifyMobileTap } from "../../lib/mobileTapHook";
import { PHONE_TABS, type PhoneSlot } from "../../lib/phoneNavigation";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { triggerCommitHaptic, useReducedMotionFlag } from "../../theme/pocketMotion";
import { LIQUID_GLASS_METRICS } from "../../theme/glassTokens";
import { usePalette } from "../../theme/theme";
import { PocketGlassSurface } from "../PocketGlassSurface";
import { PhoneTabStrip, phoneRoute } from "./PhoneTabStrip";
import { useSessionInboxCount } from "./useSessionInbox";

/** Four-route descriptor API matching Android / iOS / HarmonyOS / H5 parity. */
export interface ExperimentalTabSpec {
  routeName: "agents" | "index" | "devices" | "settings";
  label: "会话" | "助理" | "设备" | "设置";
  icon: CuteIconName;
  a11y: string;
}

export const EXPERIMENTAL_TAB_SPEC: readonly ExperimentalTabSpec[] = [
  { routeName: "agents", label: "会话", icon: "robot", a11y: "会话总览" },
  { routeName: "index", label: "助理", icon: "chat", a11y: "助理与团队" },
  { routeName: "devices", label: "设备", icon: "laptop", a11y: "我的设备" },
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

export const ExperimentalTabBar = memo(function ExperimentalTabBar(
  props: BottomTabBarProps & { getHandoffKey?: (snapshot?: string) => string | null },
) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { keyboardOpen } = useKeyboardState();
  const reduced = useReducedMotionFlag();
  const agentsCount = useSessionInboxCount();
  const assistantUnread = useAssistant((s) => s.unread);
  const counts = useMemo(() => ({ agents: agentsCount, assistant: assistantUnread }), [agentsCount, assistantUnread]);
  const propsRef = useRef(props);
  propsRef.current = props;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const current = props.state.routes[props.state.index]?.name;
  const active = current === "index" ? "assistant" : current ?? "";
  const metrics = computeV3TabBarMetrics(insets.bottom);
  const routes = props.state.routes;
  const descriptors = props.descriptors;
  const order = useMemo(
    () => PHONE_TABS.filter((id) => Boolean(routes.find((r) => r.name === phoneRoute(id) && descriptors[r.key]))),
    [descriptors, routes],
  );

  const select = useCallback((id: PhoneSlot) => {
    const curProps = propsRef.current;
    const curRoute = curProps.state.routes[curProps.state.index]?.name;
    const route = curProps.state.routes.find((r) => r.name === phoneRoute(id) && curProps.descriptors[r.key]);
    if (!route) return;
    const event = curProps.emitter.emit({ type: "tabPress", target: route.key, canPreventDefault: true });
    if (!event.defaultPrevented && route.name !== curRoute) {
      notifyMobileTap(`tab:${route.name}`);
      triggerCommitHaptic(reducedRef.current);
      curProps.navigateToTab(route.key);
    }
  }, []);

  const handleHold = useCallback((id: PhoneSlot) => {
    const curProps = propsRef.current;
    const route = curProps.state.routes.find((r) => r.name === phoneRoute(id) && curProps.descriptors[r.key]);
    if (route) curProps.emitter.emit({ type: "tabLongPress", target: route.key });
  }, []);

  if (isTabBarHiddenByDescriptor(props) || (keyboardOpen && !props.getHandoffKey)) return null;

  const horizontalInset = Math.max(
    LIQUID_GLASS_METRICS.tabCapsuleHorizontalInset,
    insets.left,
    insets.right,
  );

  return (
    <View
      testID="experimental-tab-bar"
      pointerEvents="box-none"
      style={{
        width: "100%",
        backgroundColor: "transparent",
        alignItems: "center",
        paddingLeft: horizontalInset,
        paddingRight: horizontalInset,
        paddingBottom: metrics.bottomOffset,
      }}
    >
      <PocketGlassSurface
        testID="experimental-tab-pill"
        variant="chrome"
        interactive
        palette={p}
        borderRadius={LIQUID_GLASS_METRICS.pillRadius}
        style={{
          width: "100%",
          maxWidth: LIQUID_GLASS_METRICS.tabCapsuleMaxWidth,
          height: metrics.barHeight,
        }}
      >
        <PhoneTabStrip
          active={active}
          order={order}
          counts={counts}
          height={metrics.barHeight}
          onSelect={select}
          onHold={handleHold}
        />
      </PocketGlassSurface>
    </View>
  );
});
