import { Redirect, Tabs } from "expo-router";
import type { BottomTabBarProps } from "expo-router/js-tabs";
import { Platform, View } from "react-native";
import { PHONE_LABELS } from "../../lib/phoneNavigation";
import { ExperimentalTabBar } from "../../components/experimental/ExperimentalTabBar";
import { useSettings, useLive } from "../../lib/store";
import {
  recordMobileFocusPosition,
  useSyncedUiState,
} from "../../lib/uiStateSync";
import { useKeyboardState } from "../../lib/useKeyboardState";
import { UpdatePrompt } from "../../components/UpdatePrompt";
import { MobileWalkthroughOverlay } from "../../components/MobileWalkthroughOverlay";
import { MobileAssistantOnboardingModal } from "../../components/MobileAssistantOnboardingModal";
import { usePalette } from "../../theme/theme";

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

/** Resolve on drawer open; on press validate the frozen target, never a newer broadcast. */
function getHandoffKey(snapshot?: string): string | null {
  const focus = snapshot ? null : useSyncedUiState.getState().pendingRemoteFocus;
  const key = snapshot ?? (focus?.workbenchMode === "work" && focus.selectedAgentKey);
  return key && hasAgentKey(useLive.getState().agents, key) ? key : null;
}

const screenOptions = {
  headerShown: false,
  lazy: true,
  freezeOnBlur: true,
  tabBarHideOnKeyboard: Platform.OS === "android",
};

const renderPhoneBar = (props: BottomTabBarProps) => <V3TabBarWithBackdrop {...props} />;

export default function TabsLayout() {
  const server = useSettings((s) => s.server);
  if (!server) return <Redirect href="/connect" />;

  return (
    <>
      <Tabs backBehavior="history" tabBar={renderPhoneBar} screenOptions={screenOptions}>
        <Tabs.Screen name="index" listeners={ASSISTANT_TAB_LISTENERS} options={{ title: PHONE_LABELS.assistant }} />
        <Tabs.Screen name="agents" listeners={AGENTS_TAB_LISTENERS} options={{ title: PHONE_LABELS.agents }} />
        <Tabs.Screen name="devices" options={{ title: PHONE_LABELS.devices }} />
        <Tabs.Screen name="settings" options={{ title: "设置" }} />
      </Tabs>
      <UpdatePrompt />
      <MobileAssistantOnboardingModal />
      <MobileWalkthroughOverlay />
    </>
  );
}
