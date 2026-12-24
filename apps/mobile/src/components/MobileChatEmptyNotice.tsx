import { View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { MobileChatEmptyNoticeDescriptor } from "../lib/mobileChatEmptyNotice";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton } from "./pocket";

export interface MobileChatEmptyNoticeProps {
  descriptor: MobileChatEmptyNoticeDescriptor;
  retrying?: boolean;
  centered?: boolean;
  onRetry: () => void;
  onSwitchToTerminal?: () => void;
}

export function MobileChatEmptyNotice({
  descriptor,
  retrying = false,
  centered = false,
  onRetry,
  onSwitchToTerminal,
}: MobileChatEmptyNoticeProps) {
  const p = usePalette();
  const isCooldown = descriptor.kind === "uniflo_cooldown";
  const retryText = retrying
    ? "正在重试…"
    : (descriptor.retryLabel ?? (isCooldown ? "立即重试" : "重试加载"));

  const card = (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      testID="mobile-chat-empty-notice"
      style={{
        flexShrink: 0,
        marginTop: centered ? 0 : space.sm,
        marginHorizontal: space.lg,
        marginBottom: centered ? 0 : space.xs,
        paddingHorizontal: space.md,
        paddingVertical: space.md,
        borderRadius: radius.md,
        backgroundColor: p.surface,
        borderWidth: 1,
        borderColor: isCooldown ? p.divider : p.lineSoft,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View
          style={{
            width: 26,
            height: 26,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: isCooldown ? p.surface2 : p.accentContainer,
          }}
        >
          <MaterialCommunityIcons
            name={isCooldown ? "clock-alert-outline" : "alert-circle-outline"}
            size={15}
            color={isCooldown ? p.muted : p.accentText}
          />
        </View>
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            color: p.ink,
            fontFamily: fonts.bodySemi,
            fontSize: 13,
          }}
        >
          {descriptor.title}
        </Text>
      </View>
      {descriptor.detail ? (
        <Text style={{ color: p.muted, fontSize: 12, lineHeight: 18 }}>
          {descriptor.detail}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <PocketButton
          size="sm"
          variant="soft"
          loading={retrying}
          disabled={retrying}
          onPress={onRetry}
          a11y={retryText}
        >
          {retryText}
        </PocketButton>
        {descriptor.showTerminalAction && onSwitchToTerminal ? (
          <PocketButton
            size="sm"
            variant="ghost"
            onPress={onSwitchToTerminal}
            a11y="查看终端"
          >
            查看终端
          </PocketButton>
        ) : null}
      </View>
    </View>
  );

  if (centered) {
    return (
      <View style={{ flex: 1, justifyContent: "center" }}>
        {card}
      </View>
    );
  }
  return card;
}
