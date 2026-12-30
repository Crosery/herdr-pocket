import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ASSISTANT_CONNECTOR_KINDS,
  resolveConnectorQrPlatform,
  resolveDefaultConnectorQuickAuthMode,
  type AssistantConnectorKind,
  type ConnectorSetupCardPayload,
  type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import type { MobilePhoneSkinPalette } from "../lib/mobilePhoneSkins";
import { isDemoRelayAddress } from "../lib/mobilePhoneSourceConnectHelpers";
import { fonts, makePalette } from "../theme/tokens";
import type { MobileConnectorSetupCardProps } from "./MobileConnectorSetupCard";
import { buildMobileSettingsQuickSetupCard } from "./MobileSettingsQuickConnectSection";

export type PhoneServiceKind = Exclude<AssistantConnectorKind, SocialQrPlatform>;
const services = ASSISTANT_CONNECTOR_KINDS.filter((kind): kind is PhoneServiceKind => !resolveConnectorQrPlatform(kind));
export const phoneServiceLabel: Record<PhoneServiceKind, string> = {
  slack: "Slack", telegram: "Telegram", discord: "Discord", email: "电子邮件", webhook: "Webhook",
  rss: "RSS", calendar: "日历", github: "GitHub", custom_api: "自定义接口",
};
const icons: Record<PhoneServiceKind, ComponentProps<typeof MaterialCommunityIcons>["name"]> = {
  slack: "slack", telegram: "send-outline", discord: "message-text-outline", email: "email-outline",
  webhook: "webhook", rss: "rss", calendar: "calendar-outline", github: "github", custom_api: "web",
};

function method(kind: PhoneServiceKind) {
  switch (resolveDefaultConnectorQuickAuthMode(kind)) {
    case "oauth_link": return "官方引导";
    case "device_flow": return "设备授权";
    case "managed_webhook": return "生成地址";
    case "auto_discover": return kind === "email" ? "选择邮箱" : "自动识别";
    default: return "填写凭证";
  }
}

export function MobilePhoneServiceChoices({ skin, onSelect }: {
  skin: MobilePhoneSkinPalette;
  onSelect: (kind: PhoneServiceKind) => void;
}) {
  return (
    <View testID="phone-service-choices" style={{ gap: 6, paddingTop: 8, borderTopWidth: 1, borderColor: skin.line }}>
      <Text style={{ color: skin.muted, fontSize: 11.5 }}>服务与通知 · 不作为聊天账号</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
        {services.map(kind => (
          <Pressable key={kind} testID={`phone-connect-platform-${kind}`} accessibilityRole="button"
            accessibilityLabel={`接入${phoneServiceLabel[kind]}，${method(kind)}`}
            onPress={() => onSelect(kind)}
            style={({ pressed }) => ({
              flexBasis: "48%", minWidth: 106, minHeight: 44, padding: 5, borderRadius: 8,
              flexDirection: "row", alignItems: "center", gap: 7,
              backgroundColor: pressed ? skin.onlineSoft : skin.screen,
            })}>
            <MaterialCommunityIcons name={icons[kind]} size={17} color={skin.online} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ color: skin.ink, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>{phoneServiceLabel[kind]}</Text>
              <Text style={{ color: skin.muted, fontSize: 11 }}>{method(kind)}</Text>
            </View>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

let nextSetup = 0;

/** Mount the existing mobile vault client only after an explicit choice.
 * Never turn an external service receipt into a social-phone reply target. */
export function MobilePhoneServiceSetup({
  kind, skin, dark, server, online, tokenOverride, fetchImpl, onConnected, onBack,
}: {
  kind: PhoneServiceKind;
  skin: MobilePhoneSkinPalette;
  dark: boolean;
  online?: boolean;
  server?: string | null;
  tokenOverride?: string | null;
  fetchImpl?: typeof fetch;
  onConnected?: () => void;
  onBack: () => void;
}) {
  const blocked = !server?.trim() || isDemoRelayAddress(server) || online === false;
  const [Card, setCard] = useState<ComponentType<MobileConnectorSetupCardProps> | null>(null);
  const [failed, setFailed] = useState(false);
  const [card] = useState(() => ({
    ...buildMobileSettingsQuickSetupCard(kind),
    setupId: `csetup_phone_${Date.now().toString(36)}_${++nextSetup}`,
  }));
  const opts = useMemo(() => ({
    serverOverride: server || undefined, tokenOverride: tokenOverride ?? undefined, fetchImpl,
  }), [server, tokenOverride, fetchImpl]);
  const palette = useMemo(() => ({
    ...makePalette(dark), surface: skin.screen, surface2: skin.surfaceSoft, divider: skin.line,
    ink: skin.ink, muted: skin.muted, faint: skin.muted, accentText: skin.online,
    accentContainer: skin.onlineSoft, primary: skin.bubbleOwner, onPrimary: skin.bubbleOwnerInk,
  }), [dark, skin]);
  const active = useRef(false);
  useEffect(() => {
    if (blocked) return;
    let current = true;
    active.current = true;
    void import("./MobileConnectorSetupCard").then(mod => {
      if (current) setCard(() => mod.MobileConnectorSetupCard);
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; active.current = false; };
  }, [blocked]);
  const update = useCallback((next: ConnectorSetupCardPayload) => {
    if (active.current && next.setupId === card.setupId && next.connectorKind === kind &&
        next.status === "connected" && next.connectorId) onConnected?.();
  }, [card, kind, onConnected]);
  return (
    <View testID="phone-service-setup" style={{ gap: 8 }}>
      <Pressable testID="phone-service-back" accessibilityRole="button" onPress={onBack}
        style={{ flexDirection: "row", alignItems: "center", minHeight: 36, gap: 4 }}>
        <MaterialCommunityIcons name="chevron-left" size={16} color={skin.online} />
        <Text style={{ color: skin.online, fontSize: 12 }}>选择其他服务</Text>
      </Pressable>
      {blocked ? (
        <Text testID="phone-service-blocked" style={{ color: skin.muted, fontSize: 12, lineHeight: 18 }}>
          {method(kind)} · {card.requiredPermissions.join("、")}。连接真实中继后才可授权。
        </Text>
      ) : Card ? (
        <Card phone source="settings" card={card} palette={palette} qrApiOptions={opts} onCardUpdated={update} />
      ) : (
        <Text style={{ color: skin.muted }}>{failed ? "打开接入表单失败，请返回重试。" : "正在打开接入表单…"}</Text>
      )}
    </View>
  );
}
