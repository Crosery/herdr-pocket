import { memo, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, PortalItem } from "@herdr-pocket/protocol";
import { HarnessAvatar, StatusPill } from "./ui";
import { PocketSegmented, type Segment } from "./pocket";
import { useKeyboardState } from "../lib/useKeyboardState";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { agentStatusLabel, effectiveAgentStatus, fonts, radius, space } from "../theme/tokens";

export interface AgentDetailTopChromeProps<TTab extends string> {
  agent: Agent;
  hostOnline: boolean;
  padLeft: number;
  padRight: number;
  meta: string;
  ports: readonly { port: number }[];
  tab: TTab;
  segments: readonly Segment<TTab>[];
  deviceLine: ReactNode;
  portalItems: PortalItem[];
  expandedPortalBanner?: ReactNode;
  keyboardOpen?: boolean;
  onChangeTab: (tab: TTab) => void;
  onOpenPorts: () => void;
  onOpenPortal: (item?: PortalItem) => void;
}

/**
 * Compact Agent Detail top chrome: embeds the collapsed `远程画面` pill inline on the
 * device/status meta row (instead of wasting a dedicated 38dp full-width row below the
 * segmented tabs) so the conversation viewport preserves maximum readable height when the
 * soft keyboard and attachments are active.
 */
export const AgentDetailTopChrome = memo(function AgentDetailTopChrome<TTab extends string>({
  agent,
  hostOnline,
  padLeft,
  padRight,
  meta,
  ports,
  tab,
  segments,
  deviceLine,
  portalItems,
  expandedPortalBanner,
  keyboardOpen: keyboardOpenProp,
  onChangeTab,
  onOpenPorts,
  onOpenPortal,
}: AgentDetailTopChromeProps<TTab>) {
  const p = usePalette();
  const { keyboardOpen: liveKeyboardOpen } = useKeyboardState();
  const keyboardOpen = keyboardOpenProp ?? liveKeyboardOpen;
  const portalDisplayMode = useSettings((s) => s.portalDisplayMode);
  const topPortal = portalItems[0];
  const showExpandedPortalBanner = Boolean(topPortal && portalDisplayMode !== "collapsed" && !keyboardOpen);

  return (
    <>
      <View
        style={{
          flexShrink: 0,
          paddingLeft: padLeft,
          paddingRight: padRight,
          paddingTop: space.xs,
          gap: keyboardOpen ? 4 : space.sm,
        }}
      >
        <View style={{ flexDirection: "row", gap: 6, alignItems: "center", minHeight: 30 }}>
          <HarnessAvatar harness={agent.harness} isShell={agent.isShell} dim={!hostOnline} size={28} />
          <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "34%" }}>
            {deviceLine}
          </View>
          {ports.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`监听端口 :${ports[0]?.port}，点按查看实例端口`}
              onPress={onOpenPorts}
              style={({ pressed }) => ({
                flexShrink: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 3,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                borderRadius: radius.pill,
                paddingHorizontal: 6,
                paddingVertical: 2.5,
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <MaterialCommunityIcons name="access-point" size={11.5} color={p.muted} />
              <Text style={{ color: p.ink, fontFamily: fonts.monoBold, fontSize: 11 }}>
                :{ports[0]?.port}
                {ports.length > 1 ? ` +${ports.length - 1}` : ""}
              </Text>
            </Pressable>
          ) : null}
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 20, color: p.muted, fontSize: 12 }}>
            {meta}
          </Text>
          {!showExpandedPortalBanner ? (
            <Pressable
              testID="agent-inline-portal-trigger"
              accessibilityRole="button"
              accessibilityLabel={topPortal ? `展开远程画面 (${portalItems.length})` : "打开远程画面"}
              hitSlop={6}
              onPress={() => onOpenPortal(topPortal ?? undefined)}
              style={({ pressed }) => ({
                flexShrink: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 3.5,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : topPortal ? p.accentContainer : p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="monitor" size={12.5} color={p.accentText} />
              <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.accentText }}>
                {topPortal ? `画面·${portalItems.length}` : "远程画面"}
              </Text>
            </Pressable>
          ) : null}
          <StatusPill status={effectiveAgentStatus(agent)} label={agentStatusLabel(agent)} compact />
        </View>
        <PocketSegmented value={tab} onChange={onChangeTab} segments={[...segments]} compact />
      </View>
      {showExpandedPortalBanner ? expandedPortalBanner : null}
    </>
  );
}) as <TTab extends string>(props: AgentDetailTopChromeProps<TTab>) => ReturnType<typeof View>;
