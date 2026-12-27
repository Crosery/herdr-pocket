import { memo, useEffect, useMemo } from "react";
import { Redirect, Tabs, useRouter } from "expo-router";
import { BottomTabBar, type BottomTabBarButtonProps, type BottomTabBarProps } from "expo-router/js-tabs";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CuteIcon, type CuteIconName } from "../../components/icons";
import { ExperimentalTabBar } from "../../components/experimental/ExperimentalTabBar";
import { useSettings, useLive } from "../../lib/store";
import {
  clearMobilePendingRemoteFocus,
  recordMobileFocusPosition,
  useSyncedUiState,
} from "../../lib/uiStateSync";
import { useAssistant } from "../../lib/assistant";
import { computeV3TabBarMetrics } from "../../lib/layoutMetrics";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { openAgentGuarded } from "../../lib/mobileNavGuard";
import { UpdatePrompt } from "../../components/UpdatePrompt";
import { MobileWalkthroughOverlay } from "../../components/MobileWalkthroughOverlay";
import { MobileAssistantOnboardingModal } from "../../components/MobileAssistantOnboardingModal";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";

/** Tab icon; the open tab sits in a soft accent pill with optional corner badge or online dot. */
function TabIcon({
  name,
  focused,
  color,
  onlineDot,
  badge,
}: {
  name: CuteIconName;
  focused: boolean;
  color: string;
  onlineDot?: boolean;
  badge?: number;
}) {
  const p = usePalette();
  const badgeText = badge && badge > 0 ? (badge > 99 ? "99+" : String(badge)) : null;
  return (
    <View
      style={{
        width: 54,
        height: 30,
        borderRadius: 15,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: focused ? p.accentContainer : "transparent",
      }}
    >
      <CuteIcon name={name} size={22} color={color} fill={focused ? p.surface : "none"} strokeWidth={2} />
      {onlineDot ? (
        <View
          style={{
            position: "absolute",
            right: 11,
            top: 3,
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: p.primary,
            borderWidth: 1.5,
            borderColor: p.surface,
          }}
        />
      ) : null}
      {badgeText ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            right: 2,
            top: -3,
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
  );
}

/**
 * Tab button without React Navigation's default Android ripple (a borderless
 * gray circle). The open tab's accent pill is the selection cue; a press gives
 * the same small squash as the app's other buttons.
 */
function TabButton({ ref: _ref, href: _href, android_ripple: _ripple, pressColor: _pressColor, pressOpacity: _pressOpacity, hoverEffect: _hover, style, children, ...rest }: BottomTabBarButtonProps) {
  return (
    <Pressable {...rest} style={({ pressed }) => [style, { transform: [{ scale: pressed ? 0.94 : 1 }] }]}>
      {children}
    </Pressable>
  );
}

/**
 * Translucent floating 3-tab pill host for the experimental Mobile UI (`会话 | 助理 | 设置`).
 * Keeps only a subtle non-interactive safe-area cushion at `bottom: 0` (no opaque box around the pill).
 */
function V3TabBarWithBackdrop(props: BottomTabBarProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { keyboardOpen } = useKeyboardState();
  // Hide floating pill on BOTH iOS and Android whenever keyboard is open (single-coordinate boundary).
  if (keyboardOpen) return null;
  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  return (
    <View
      pointerEvents="box-none"
      style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}
    >
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: insets.bottom > 0 ? Math.round(insets.bottom * 0.5) : 0,
          backgroundColor: p.page,
          opacity: 0.72,
        }}
      />
      <ExperimentalTabBar {...props} bottomOffset={v3Bar.bottomOffset} barHeight={v3Bar.barHeight} />
    </View>
  );
}

/** Classic docked tab bar wrapper that hides cleanly on iOS & Android keyboard open without native double-jump. */
function ClassicKeyboardAwareTabBar(props: BottomTabBarProps) {
  const { keyboardOpen } = useKeyboardState();
  if (keyboardOpen) return null;
  return <BottomTabBar {...props} />;
}

/** Zero-allocation selectors so agent/device snapshots do not allocate arrays on every heartbeat. */
function countBlockedAgents(agentsByHost: Record<string, import("@herdr-pocket/protocol").Agent[]>): number {
  let n = 0;
  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.status === "blocked") n += 1;
    }
  }
  return n;
}

function hasAgentKey(
  agentsByHost: Record<string, import("@herdr-pocket/protocol").Agent[]>,
  targetKey: string,
): boolean {
  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.key === targetKey) return true;
    }
  }
  return false;
}

function countOnlineHosts(devices: Record<string, import("@herdr-pocket/protocol").Device>): number {
  let n = 0;
  for (const id in devices) {
    const d = devices[id];
    if (d && d.kind === "host" && d.online) n += 1;
  }
  return n;
}

function countPendingAssistantBadge(items: readonly import("@herdr-pocket/protocol").AssistantItem[], unread: number): number {
  let n = unread;
  for (let i = 0; i < items.length; i++) {
    if (items[i]!.action?.state === "pending") n += 1;
  }
  return n;
}

const renderTabButton = (props: BottomTabBarButtonProps) => <TabButton {...props} />;

const AssistantTabIcon = memo(function AssistantTabIcon({ color, focused }: { color: string; focused: boolean }) {
  const pendingActions = useAssistant((s) => countPendingAssistantBadge(s.items, s.unread));
  return <TabIcon name="chat" focused={focused} color={color} badge={pendingActions} />;
});

const AgentsTabIcon = memo(function AgentsTabIcon({ color, focused }: { color: string; focused: boolean }) {
  const needsYou = useLive((s) => countBlockedAgents(s.agents));
  return <TabIcon name="robot" focused={focused} color={color} badge={needsYou} />;
});

const DevicesTabIcon = memo(function DevicesTabIcon({ color, focused }: { color: string; focused: boolean }) {
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const onlineHostsCount = useLive((s) => countOnlineHosts(s.devices));
  return <TabIcon name="laptop" focused={focused} color={color} onlineDot={mobileUiV3 && onlineHostsCount > 0} />;
});

const ASSISTANT_TAB_LISTENERS = {
  tabPress: () => {
    recordMobileFocusPosition({ workbenchMode: "assistant", assistantSection: "chat" });
  },
};

const AGENTS_TAB_LISTENERS = {
  tabPress: () => {
    recordMobileFocusPosition({ workbenchMode: "work" });
  },
};

const ASSISTANT_TAB_OPTIONS = {
  title: "助理",
  tabBarIcon: ({ color, focused }: { color: unknown; focused: boolean }) => (
    <AssistantTabIcon focused={focused} color={color as string} />
  ),
};

const AGENTS_TAB_OPTIONS = {
  title: "Agents",
  tabBarIcon: ({ color, focused }: { color: unknown; focused: boolean }) => (
    <AgentsTabIcon focused={focused} color={color as string} />
  ),
};

const DEVICES_TAB_OPTIONS = {
  title: "设备",
  tabBarIcon: ({ color, focused }: { color: unknown; focused: boolean }) => (
    <DevicesTabIcon focused={focused} color={color as string} />
  ),
};

const SETTINGS_TAB_OPTIONS = {
  title: "设置",
  tabBarIcon: ({ color, focused }: { color: unknown; focused: boolean }) => (
    <TabIcon name="gear" focused={focused} color={color as string} />
  ),
};

export default function TabsLayout() {
  const router = useRouter();
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const server = useSettings((s) => s.server);
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const hasSnapshot = useLive((s) => s.hasSnapshot);
  const pendingRemoteFocus = useSyncedUiState((s) => s.pendingRemoteFocus);

  useEffect(() => {
    if (!server || !hasSnapshot || !pendingRemoteFocus) return;
    if (pendingRemoteFocus.workbenchMode === "assistant") {
      router.navigate("/(tabs)");
    } else if (pendingRemoteFocus.selectedAgentKey) {
      const exists = hasAgentKey(useLive.getState().agents, pendingRemoteFocus.selectedAgentKey);
      if (exists) {
        openAgentGuarded(router, { key: pendingRemoteFocus.selectedAgentKey });
      } else {
        router.navigate("/(tabs)/agents");
      }
    } else if (pendingRemoteFocus.workbenchMode === "work") {
      router.navigate("/(tabs)/agents");
    }
    clearMobilePendingRemoteFocus();
  }, [hasSnapshot, pendingRemoteFocus, router, server]);

  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  const tabBarStyle = useMemo(
    () =>
      mobileUiV3
        ? {
            height: v3Bar.barHeight,
            paddingBottom: 6,
            paddingTop: 5,
            paddingHorizontal: 0,
            borderRadius: 30,
            borderTopWidth: 1,
            borderWidth: 1,
            borderColor: p.divider,
            borderTopColor: p.divider,
            backgroundColor: p.surface,
            shadowColor: p.shadow,
            shadowOpacity: p.dark ? 0.35 : 0.12,
            shadowRadius: 14,
            shadowOffset: { width: 0, height: 6 },
            elevation: 6,
          }
        : {
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: p.divider,
            backgroundColor: p.surface,
            elevation: 0,
          },
    [mobileUiV3, p.dark, p.divider, p.shadow, p.surface, v3Bar.barHeight],
  );

  const screenOptions = useMemo(
    () => ({
      headerShown: false,
      tabBarHideOnKeyboard: Platform.OS === "android",
      tabBarButton: renderTabButton,
      tabBarActiveTintColor: p.accentText,
      tabBarInactiveTintColor: p.faint,
      tabBarLabelStyle: { fontFamily: fonts.bodyBold, fontSize: 11, marginTop: 2 },
      tabBarStyle,
    }),
    [p.accentText, p.faint, tabBarStyle],
  );

  const navigator = useMemo(
    () => (
      <Tabs
        tabBar={mobileUiV3 ? (props) => <V3TabBarWithBackdrop {...props} /> : (props) => <ClassicKeyboardAwareTabBar {...props} />}
        screenOptions={screenOptions}
      >
        <Tabs.Screen name="index" listeners={ASSISTANT_TAB_LISTENERS} options={ASSISTANT_TAB_OPTIONS} />
        <Tabs.Screen name="agents" listeners={AGENTS_TAB_LISTENERS} options={AGENTS_TAB_OPTIONS} />
        <Tabs.Screen name="devices" options={DEVICES_TAB_OPTIONS} />
        <Tabs.Screen name="settings" options={SETTINGS_TAB_OPTIONS} />
      </Tabs>
    ),
    [mobileUiV3, screenOptions],
  );

  if (!server) return <Redirect href="/connect" />;

  return (
    <>
      {navigator}
      <UpdatePrompt />
      <MobileAssistantOnboardingModal />
      <MobileWalkthroughOverlay />
    </>
  );
}
