import { memo, useMemo } from "react";
import { Redirect, Tabs } from "expo-router";
import { BottomTabBar, type BottomTabBarButtonProps, type BottomTabBarProps } from "expo-router/js-tabs";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { CuteIcon, type CuteIconName } from "../../components/icons";
import { ExperimentalTabBar } from "../../components/experimental/ExperimentalTabBar";
import { useSettings, useLive } from "../../lib/store";
import {
  recordMobileFocusPosition,
  useSyncedUiState,
} from "../../lib/uiStateSync";
import { useAssistant } from "../../lib/assistant";
import { useKeyboardState } from "../../lib/useKeyboardState";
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

/** The navigator still overlays the bar. Only the background extends under the home indicator. */
function V3TabBarWithBackdrop(props: BottomTabBarProps) {
  const p = usePalette();
  const { keyboardOpen } = useKeyboardState();
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: p.page,
        display: keyboardOpen ? "none" : "flex",
      }}
    >
      <ExperimentalTabBar {...props} getHandoffKey={getHandoffKey} />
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
      if (list[i]!.errored || list[i]!.status === "blocked") n += 1;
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
      const agent = list[i]!;
      if (agent.key === targetKey && !agent.isShell && !agent.dormant && !agent.exitedToShell) return true;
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

/** Resolve on drawer open; on press validate the frozen target, never a newer broadcast. */
function getHandoffKey(snapshot?: string): string | null {
  const focus = snapshot ? null : useSyncedUiState.getState().pendingRemoteFocus;
  const key = snapshot ?? (focus?.workbenchMode === "work" && focus.selectedAgentKey);
  return key && hasAgentKey(useLive.getState().agents, key) ? key : null;
}

export default function TabsLayout() {
  const p = usePalette();
  const server = useSettings((s) => s.server);
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const tabBarStyle = useMemo(
    () => ({
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: p.divider,
      backgroundColor: p.surface,
      elevation: 0,
    }),
    [p.divider, p.surface],
  );

  const screenOptions = useMemo(
    () => ({
      headerShown: false,
      lazy: true,
      freezeOnBlur: true,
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
        backBehavior={mobileUiV3 ? "history" : "firstRoute"}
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
