import { Redirect, Tabs } from "expo-router";
import type { BottomTabBarButtonProps } from "expo-router/js-tabs";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CuteIcon, type CuteIconName } from "../../components/icons";
import { useSettings, useLive, allAgents } from "../../lib/store";
import { useAssistant } from "../../lib/assistant";
import { computeV3TabBarMetrics } from "../../lib/layoutMetrics";
import { UpdatePrompt } from "../../components/UpdatePrompt";
import { MobileWalkthroughOverlay } from "../../components/MobileWalkthroughOverlay";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";

/** Tab icon; the open tab sits in a soft pink pill. */
function TabIcon({ name, focused, color, onlineDot }: { name: CuteIconName; focused: boolean; color: string; onlineDot?: boolean }) {
  const p = usePalette();
  return (
    <View style={{ width: 54, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center", backgroundColor: focused ? p.accentContainer : "transparent" }}>
      <CuteIcon name={name} size={22} color={color} fill={focused ? (p.dark ? p.surface : "#FFFFFF") : "none"} strokeWidth={2} />
      {onlineDot ? (
        <View style={{ position: "absolute", right: 11, top: 3, width: 7, height: 7, borderRadius: 4, backgroundColor: p.mint, borderWidth: 1.5, borderColor: p.surface }} />
      ) : null}
    </View>
  );
}

/**
 * Tab button without React Navigation's default Android ripple (a borderless
 * gray circle). The open tab's pink pill is the selection cue; a press gives
 * the same small squash as the app's other buttons.
 */
function TabButton({ ref: _ref, href: _href, android_ripple: _ripple, pressColor: _pressColor, pressOpacity: _pressOpacity, hoverEffect: _hover, style, children, ...rest }: BottomTabBarButtonProps) {
  return (
    <Pressable {...rest} style={({ pressed }) => [style, { transform: [{ scale: pressed ? 0.94 : 1 }] }]}>
      {children}
    </Pressable>
  );
}

export default function TabsLayout() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const server = useSettings((s) => s.server);
  const mobileUiV3 = useSettings((s) => s.mobileUiV3);
  const needsYou = useLive((s) => allAgents(s.agents).filter((a) => a.status === "blocked").length);
  const onlineHostsCount = useLive((s) => Object.values(s.devices).filter((d) => d.kind === "host" && d.online).length);
  // Waiting for a yes/no, plus what the assistant said on its own while this tab was not open.
  const pendingActions = useAssistant((s) => s.items.filter((i) => i.action?.state === "pending").length + s.unread);
  if (!server) return <Redirect href="/connect" />;

  const v3Bar = computeV3TabBarMetrics(insets.bottom);
  const tabBarStyle = mobileUiV3
    ? {
        position: "absolute" as const,
        left: 14,
        right: 14,
        bottom: v3Bar.bottomOffset,
        height: v3Bar.barHeight,
        paddingBottom: 6,
        paddingTop: 5,
        borderRadius: 30,
        borderTopWidth: 1,
        borderWidth: 1,
        borderColor: p.divider,
        borderTopColor: p.divider,
        backgroundColor: p.surface,
        shadowColor: p.shadow,
        shadowOpacity: p.dark ? 0.35 : 0.14,
        shadowRadius: 18,
        shadowOffset: { width: 0, height: 8 },
        elevation: 8,
      }
    : {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: p.divider,
        backgroundColor: p.surface,
        elevation: 0,
      };

  return (
    <>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarHideOnKeyboard: Platform.OS === "android",
          tabBarButton: (props) => <TabButton {...props} />,
          tabBarActiveTintColor: p.accentText,
          tabBarInactiveTintColor: p.faint,
          tabBarLabelStyle: { fontFamily: fonts.bodyBold, fontSize: 11, marginTop: 2 },
          tabBarStyle,
        }}
      >
        <Tabs.Screen
          name="index"
          options={{
            title: "助理",
            tabBarBadge: pendingActions || undefined,
            tabBarBadgeStyle: { backgroundColor: p.primary, color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 11 },
            tabBarIcon: ({ color, focused }) => <TabIcon name="chat" focused={focused} color={color as string} />,
          }}
        />
        <Tabs.Screen
          name="agents"
          options={{
            title: "Agents",
            tabBarBadge: needsYou || undefined,
            tabBarBadgeStyle: { backgroundColor: p.primary, color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 11 },
            tabBarIcon: ({ color, focused }) => <TabIcon name="robot" focused={focused} color={color as string} />,
          }}
        />
        <Tabs.Screen
          name="devices"
          options={{
            title: "设备",
            tabBarIcon: ({ color, focused }) => (
              <TabIcon name="laptop" focused={focused} color={color as string} onlineDot={mobileUiV3 && onlineHostsCount > 0} />
            ),
          }}
        />
        <Tabs.Screen
          name="settings"
          options={{ title: "设置", tabBarIcon: ({ color, focused }) => <TabIcon name="gear" focused={focused} color={color as string} /> }}
        />
      </Tabs>
      <UpdatePrompt />
      <MobileWalkthroughOverlay />
    </>
  );
}
