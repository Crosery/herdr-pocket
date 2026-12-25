/**
 * Mobile Settings -> Connections unified 1-click quick-connect section for all 9 non-IM services.
 * Receives `palette` directly and avoids static `tokens`/`StyleSheet`/`TextInput` runtime imports
 * so every screen and Node TSX render test stays decoupled from native animation/system modules.
 */
import { memo, useEffect, useMemo, useState, type ComponentProps, type ComponentType } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  getConnectorQuickAuthMeta,
  getConnectorSetupTemplate,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorSetupCard,
  type AssistantConnectorConfig,
  type AssistantConnectorKind,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import type { MobileConnectorClientOptions } from "../lib/connectorSetupClient";
import type { Palette } from "../theme/tokens";
import type { MobileConnectorSetupCardProps } from "./MobileConnectorSetupCard";

type IconName = ComponentProps<typeof MaterialCommunityIcons>["name"];

const SECTION_RADIUS = 14;
const ICON_BOX_RADIUS = 8;
const PILL_RADIUS = 999;

export const MOBILE_NON_IM_QUICK_CONNECT_KINDS: readonly AssistantConnectorKind[] = [
  "github",
  "email",
  "calendar",
  "slack",
  "discord",
  "telegram",
  "webhook",
  "rss",
  "custom_api",
] as const;

const SERVICE_META: Readonly<Record<string, { label: string; tagline: string; icon: IconName }>> = {
  github: { label: "GitHub", tagline: "一键授权访问仓库、PR 与 Issue", icon: "source-branch" },
  email: { label: "邮箱", tagline: "选择主流邮箱一键填入标准服务参数", icon: "email-outline" },
  calendar: { label: "日历", tagline: "粘贴日历订阅链接自动读取近期日程", icon: "calendar-outline" },
  slack: { label: "Slack", tagline: "前往官方页快速创建应用并接入频道", icon: "message-text-outline" },
  discord: { label: "Discord", tagline: "直达官方应用控制台创建机器人接入", icon: "message-text-outline" },
  telegram: { label: "Telegram", tagline: "打开 BotFather 生成令牌快速接入", icon: "send-outline" },
  webhook: { label: "托管 Webhook", tagline: "一键生成中继专属接收地址与签名密钥", icon: "webhook" },
  rss: { label: "RSS 订阅", tagline: "输入网站首页或订阅地址自动识别接入", icon: "rss" },
  custom_api: { label: "自定义接口", tagline: "自动探测服务入口并加密保存凭据", icon: "web" },
};

export function buildMobileSettingsQuickSetupCard(kind: AssistantConnectorKind): ConnectorSetupCardPayload {
  const tpl = getConnectorSetupTemplate(kind);
  const meta = getConnectorQuickAuthMeta(kind);
  return sanitizeConnectorSetupCard({
    setupId: `csetup_mob_settings_${kind}`,
    connectorKind: kind,
    title: tpl.title,
    reason: tpl.defaultReason,
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: resolveDefaultConnectorQuickAuthMode(kind),
    quickAuthActionLabel: meta.quickAuthActionLabel,
    ...(meta.quickAuthUrl ? { quickAuthUrl: meta.quickAuthUrl } : {}),
    ...(meta.quickAuthPresets?.length ? { quickAuthPresets: meta.quickAuthPresets } : {}),
    status: "pending",
    createdAt: Date.now(),
  });
}

export interface MobileSettingsQuickConnectSectionProps {
  palette: Palette;
  connectors: readonly AssistantConnectorConfig[];
  query?: string;
  apiOptions?: MobileConnectorClientOptions;
  SetupCardComponent?: ComponentType<MobileConnectorSetupCardProps>;
  onSubmit?: (payload: ConnectorSetupSubmitPayload) => Promise<ConnectorSetupSubmitResult>;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
  onCopyText?: (text: string) => void | Promise<void>;
  onConnected?: (kind: AssistantConnectorKind, label: string) => void;
}

export const MobileSettingsQuickConnectSection = memo(function MobileSettingsQuickConnectSection({
  palette: p,
  connectors,
  query = "",
  apiOptions,
  SetupCardComponent,
  onSubmit,
  onOpenExternalUrl,
  onCopyText,
  onConnected,
}: MobileSettingsQuickConnectSectionProps) {
  const [activeKind, setActiveKind] = useState<AssistantConnectorKind | null>(null);
  const [LoadedCard, setLoadedCard] = useState<ComponentType<MobileConnectorSetupCardProps> | null>(
    () => SetupCardComponent ?? null,
  );
  const normalizedQuery = query.trim().toLowerCase();

  useEffect(() => {
    if (!activeKind || LoadedCard || SetupCardComponent) return;
    let alive = true;
    void import("./MobileConnectorSetupCard").then((mod) => {
      if (alive) setLoadedCard(() => mod.MobileConnectorSetupCard);
    });
    return () => { alive = false; };
  }, [activeKind, LoadedCard, SetupCardComponent]);

  const visibleKinds = useMemo(() => {
    if (!normalizedQuery) return MOBILE_NON_IM_QUICK_CONNECT_KINDS;
    return MOBILE_NON_IM_QUICK_CONNECT_KINDS.filter((kind) => {
      const m = SERVICE_META[kind];
      return (
        kind.includes(normalizedQuery) ||
        (m?.label.toLowerCase().includes(normalizedQuery) ?? false) ||
        (m?.tagline.toLowerCase().includes(normalizedQuery) ?? false)
      );
    });
  }, [normalizedQuery]);

  const activeCard = useMemo(
    () => (activeKind ? buildMobileSettingsQuickSetupCard(activeKind) : null),
    [activeKind],
  );

  if (visibleKinds.length === 0) return null;

  const CardComp = SetupCardComponent ?? LoadedCard;

  return (
    <View testID="mobile-settings-quick-connect-section" style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 4 }}>
        <Text style={{ fontWeight: "700", fontSize: 12.5, color: p.muted }}>常用外部服务一键接入</Text>
        {activeKind ? (
          <Pressable
            testID="mobile-settings-quick-connect-collapse"
            accessibilityRole="button"
            onPress={() => setActiveKind(null)}
            style={{ paddingVertical: 2, paddingHorizontal: 6 }}
          >
            <Text style={{ fontWeight: "600", fontSize: 12, color: p.accentText }}>收起</Text>
          </Pressable>
        ) : null}
      </View>

      <View
        style={{
          borderRadius: SECTION_RADIUS,
          backgroundColor: p.surface,
          borderWidth: 1,
          borderColor: p.divider,
          overflow: "hidden",
        }}
      >
        {visibleKinds.map((kind, idx) => {
          const m = SERVICE_META[kind]!;
          const linked = connectors.some((c) => c.enabled && c.kind === kind);
          const expanded = activeKind === kind;
          return (
            <View key={kind}>
              {idx > 0 ? <View style={{ height: 1, backgroundColor: p.divider, marginLeft: 48 }} /> : null}
              <Pressable
                testID={`mobile-settings-quick-connect-${kind}`}
                accessibilityRole="button"
                accessibilityState={{ expanded }}
                onPress={() => setActiveKind((cur) => (cur === kind ? null : kind))}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: 14,
                  paddingVertical: 11,
                  gap: 10,
                  backgroundColor: expanded ? p.surface2 : "transparent",
                }}
              >
                <View style={{ width: 32, height: 32, borderRadius: ICON_BOX_RADIUS, backgroundColor: p.surface2, alignItems: "center", justifyContent: "center" }}>
                  <MaterialCommunityIcons name={m.icon} size={18} color={linked ? p.accentText : p.ink} />
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ fontWeight: "700", fontSize: 14, color: p.ink }}>{m.label}</Text>
                  <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>{m.tagline}</Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: PILL_RADIUS, backgroundColor: linked ? p.accentContainer : p.surface2 }}>
                    <Text style={{ fontWeight: "600", fontSize: 11, color: linked ? p.accentText : p.muted }}>{linked ? "已接入" : "一键接入"}</Text>
                  </View>
                  <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-right"} size={18} color={p.muted} />
                </View>
              </Pressable>
            </View>
          );
        })}
      </View>

      {activeCard && activeKind ? (
        CardComp ? (
          <CardComp
            key={activeCard.setupId}
            source="settings"
            card={activeCard}
            palette={p}
            qrApiOptions={apiOptions}
            onSubmit={onSubmit}
            onOpenExternalUrl={onOpenExternalUrl}
            onCopyText={onCopyText}
            onCardUpdated={(next) => {
              if (next.status === "connected") {
                onConnected?.(activeKind, SERVICE_META[activeKind]?.label ?? activeKind);
              }
            }}
          />
        ) : (
          <View style={{ padding: 12, borderRadius: ICON_BOX_RADIUS, backgroundColor: p.surface2 }}>
            <Text style={{ fontSize: 12, color: p.muted }}>正在载入一键接入面板…</Text>
          </View>
        )
      ) : null}
    </View>
  );
});
