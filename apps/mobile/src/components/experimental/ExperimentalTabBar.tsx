/** Docked navigation. Only an explicit local press can change a route. */
import { memo, useCallback, useMemo, useRef, useState } from "react";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { mobileRouter as router } from "../../lib/routerReadiness";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";
import type { CuteIconName } from "../icons";
import { computeV3TabBarMetrics } from "../../lib/layoutMetrics";
import { assistantDestination, type AssistantDestination } from "../../lib/mobileAssistantDestinations";
import { useAssistant } from "../../lib/assistant";
import { computeNeedsYouBadgeCount } from "../../lib/mobileBotCollaborationClient";
import { openAgentGuarded } from "../../lib/mobileNavGuard";
import { notifyMobileTap } from "../../lib/mobileTapHook";
import { normalizePhoneOrder, type PhoneSlot } from "../../lib/phoneNavigation";
import { useSettings } from "../../lib/store";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { triggerCommitHaptic, useReducedMotionFlag } from "../../theme/pocketMotion";
import { usePalette } from "../../theme/theme";
import { ExperimentalMoreSheet } from "./ExperimentalMoreSheet";
import { PhoneTabStrip, phoneRoute } from "./PhoneTabStrip";
import { useSessionInboxCount } from "./useSessionInbox";

/** Legacy three-route descriptor API for callers that provide their own tab layout. */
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

export const ExperimentalTabBar = memo(function ExperimentalTabBar(
  props: BottomTabBarProps & { getHandoffKey?: (snapshot?: string) => string | null },
) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { keyboardOpen } = useKeyboardState();
  const reduced = useReducedMotionFlag();
  const saved = useSettings(s => s.phoneTabOrder);
  const set = useSettings(s => s.set);
  const defaultMode = useSettings(s => s.defaultAgentMode);
  const agentsCount = useSessionInboxCount();
  const partnersEnabled = useAssistant(s => s.teaHouseEnabled);
  const assistantUnread = useAssistant(s => s.unread);
  const counts = useMemo(() => ({ agents: agentsCount, assistant: assistantUnread }), [agentsCount, assistantUnread]);
  const [drawer, setDrawer] = useState<{ handoff: string | null } | null>(null);
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;
  const propsRef = useRef(props);
  propsRef.current = props;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const defaultModeRef = useRef(defaultMode);
  defaultModeRef.current = defaultMode;
  const current = props.state.routes[props.state.index]?.name;
  const active = current === "index" ? "assistant" : current ?? "";
  const metrics = computeV3TabBarMetrics(insets.bottom);
  const routes = props.state.routes;
  const descriptors = props.descriptors;
  const order = useMemo(
    () => normalizePhoneOrder(saved).filter(id => id === "calendar" || !!routes.find(r => r.name === phoneRoute(id) && descriptors[r.key])),
    [descriptors, routes, saved],
  );

  const select = useCallback((id: PhoneSlot | AssistantDestination | "handoff" | "settings") => {
    const curProps = propsRef.current;
    const curRoute = curProps.state.routes[curProps.state.index]?.name;
    const findRoute = (name: string) => curProps.state.routes.find(r => r.name === name && curProps.descriptors[r.key]);
    if (id === "more") {
      triggerCommitHaptic(reducedRef.current);
      setDrawer({ handoff: curProps.getHandoffKey?.() ?? null });
      return;
    }
    setDrawer(null);
    if (id === "handoff") {
      // Snapshot at open: do not let a later broadcast silently change the chosen target.
      const key = drawerRef.current?.handoff;
      if (key && curProps.getHandoffKey?.(key) === key) openAgentGuarded(router, { key, tab: defaultModeRef.current });
      return;
    }
    if (id === "calendar" || id === "today" || id === "teahouse") {
      const href = assistantDestination(id, id === "teahouse" && useAssistant.getState().teaHouseEnabled);
      if (!href) return;
      triggerCommitHaptic(reducedRef.current);
      router.navigate(href);
      return;
    }
    const route = findRoute(id === "settings" ? id : phoneRoute(id));
    if (!route) return;
    const event = curProps.emitter.emit({ type: "tabPress", target: route.key, canPreventDefault: true });
    if (!event.defaultPrevented && route.name !== curRoute) {
      notifyMobileTap(`tab:${route.name}`);
      triggerCommitHaptic(reducedRef.current);
      curProps.navigateToTab(route.key);
    }
  }, []);

  const handleHold = useCallback((id: PhoneSlot) => {
    if (id === "more" || id === "calendar") { select("more"); return; }
    const curProps = propsRef.current;
    const route = curProps.state.routes.find(r => r.name === phoneRoute(id) && curProps.descriptors[r.key]);
    if (route) curProps.emitter.emit({ type: "tabLongPress", target: route.key });
  }, [select]);

  const handleCommitOrder = useCallback((phoneTabOrder: PhoneSlot[]) => set({ phoneTabOrder: phoneTabOrder as typeof saved }), [set]);
  const handleDismissDrawer = useCallback(() => setDrawer(null), []);

  // The mounted application wrapper hides via display:none; standalone bars have no wrapper.
  if (current === "settings" || isTabBarHiddenByDescriptor(props) || (keyboardOpen && !props.getHandoffKey)) return null;

  return (
    <View
      testID="experimental-tab-bar"
      style={{
        width: "100%", backgroundColor: p.surface,
        borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.divider,
        paddingLeft: insets.left, paddingRight: insets.right, paddingBottom: metrics.bottomOffset,
      }}
    >
      <PhoneTabStrip
        active={active} order={order} counts={counts} height={metrics.barHeight}
        onSelect={select}
        onHold={handleHold}
      />
      {drawer ? (
        <ExperimentalMoreSheet
          order={order} active={active} counts={counts} height={metrics.barHeight}
          canHandoff={!!drawer.handoff} partnersEnabled={partnersEnabled}
          onCommit={handleCommitOrder}
          onSelect={select}
          onDismiss={handleDismissDrawer}
        />
      ) : null}
    </View>
  );
});
