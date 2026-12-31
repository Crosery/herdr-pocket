/**
 * Non-blocking centered loading & settled-empty overlay for Mobile main Agent ChatUI.
 *
 * Guarantees that opening an Agent ChatUI on slow networks, cold sessions, or freshly started
 * empty sessions never presents a dead blank canvas, while keeping `<FlashList>` mounted at full
 * `flex: 1` height underneath so incoming rows appear with zero remount flicker.
 */
import { memo } from "react";
import { View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { MobileChatEmptyNoticeKind } from "../lib/mobileChatEmptyNotice";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton, PocketSpinner } from "./pocket";

export type MobileChatPlaceholderMode = "none" | "loading" | "empty";

export interface MobileChatPlaceholderInput {
  readonly isSub: boolean;
  readonly hasRenderedRows: boolean;
  readonly showEndedRecovery: boolean;
  readonly sessionCleared: boolean;
  readonly isInitialLoading: boolean;
  readonly showInitialLoadingPill: boolean;
  readonly hasSettledData: boolean;
  readonly canFetchSession: boolean;
  readonly emptyNoticeKind: MobileChatEmptyNoticeKind;
}

/** Pure decision rule for Mobile main ChatUI loading / empty feedback overlay. */
export function resolveMobileChatPlaceholderMode(input: MobileChatPlaceholderInput): MobileChatPlaceholderMode {
  if (input.isSub || input.hasRenderedRows) return "none";
  if (input.showEndedRecovery || input.sessionCleared) return "none";
  if (input.emptyNoticeKind === "events_error" || input.emptyNoticeKind === "uniflo_cooldown") return "none";
  if (input.isInitialLoading) {
    return input.showInitialLoadingPill ? "loading" : "none";
  }
  if (input.hasSettledData || !input.canFetchSession) return "empty";
  return "none";
}

export interface MobileChatPlaceholderStateProps extends MobileChatPlaceholderInput {
  readonly onSwitchToTerminal?: () => void;
}

export const MobileChatPlaceholderState = memo(function MobileChatPlaceholderState({
  onSwitchToTerminal,
  ...input
}: MobileChatPlaceholderStateProps) {
  const mode = resolveMobileChatPlaceholderMode(input);
  const p = usePalette();
  if (mode === "none") return null;

  if (mode === "loading") {
    return (
      <View
        testID="mobile-chat-loading-placeholder"
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: space.xl,
          gap: space.md,
        }}
      >
        <View style={{ width: "100%", maxWidth: 320, gap: space.sm, opacity: 0.72 }}>
          <View style={{ alignSelf: "flex-end", width: "58%", height: 32, borderRadius: 16, backgroundColor: p.bubble }} />
          <View style={{ alignSelf: "flex-start", width: "78%", height: 14, borderRadius: 7, backgroundColor: p.surface2 }} />
          <View style={{ alignSelf: "flex-start", width: "62%", height: 14, borderRadius: 7, backgroundColor: p.surface2 }} />
        </View>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 14,
            paddingVertical: 7,
            borderRadius: radius.pill,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <PocketSpinner size={14} color={p.accentText} />
          <Text style={{ color: p.muted, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>正在同步对话…</Text>
        </View>
      </View>
    );
  }

  return (
    <View
      testID="mobile-chat-empty-placeholder"
      pointerEvents="box-none"
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: space.xl,
      }}
    >
      <View
        style={{
          alignItems: "center",
          gap: space.sm,
          maxWidth: 300,
          paddingHorizontal: space.lg,
          paddingVertical: space.lg,
          borderRadius: radius.card,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
        }}
      >
        <View
          style={{
            width: 38,
            height: 38,
            borderRadius: 19,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: p.accentContainer,
          }}
        >
          <MaterialCommunityIcons name="message-text-outline" size={18} color={p.accentText} />
        </View>
        <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 14.5 }}>对话已就绪</Text>
        <Text style={{ color: p.muted, fontSize: 12.5, lineHeight: 18, textAlign: "center" }}>
          暂时还没有对话记录，直接发送消息或在终端继续操作。
        </Text>
        {onSwitchToTerminal ? (
          <PocketButton size="sm" variant="soft" onPress={onSwitchToTerminal} a11y="查看终端">
            查看终端
          </PocketButton>
        ) : null}
      </View>
    </View>
  );
});
