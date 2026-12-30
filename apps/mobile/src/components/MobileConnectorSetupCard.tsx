/**
 * Inline external-service setup card rendered inside the Mobile assistant chat stream.
 * Visual & behavioral parity with Desktop: monochrome vector icons, permission pills,
 * password masking (`secureTextEntry`) with reveal toggle, live `connector_ready` sync,
 * and immediate secret-state wiping upon connection (zero emojis, zero native selects).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  formatUnlockedConnectorToolLabel,
  getUnlockedToolsForConnectorKind,
  resolveConnectorQrPlatform,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorSetupCard,
  type AssistantConnectorKind,
  type ConnectorQuickAuthPreset,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import {
  applyMobileConnectorReadyToCard,
  matchesMobileExternalKindReadyEvent,
  publishMobileConnectorReadyEvent,
  submitMobileConnectorSetupCard,
  useMobileConnectorReady,
  type MobileConnectorClientOptions,
} from "../lib/connectorSetupClient";
import { fonts, makePalette, radius, space, type Palette } from "../theme/tokens";
import { MobileConnectorInlineQrPanel, type MobileQrRendererComponent } from "./MobileConnectorInlineQrPanel";
import { MobileConnectorQuickAuthPanel } from "./MobileConnectorQuickAuthPanel";

type ConnectorIconName = ComponentProps<typeof MaterialCommunityIcons>["name"];
const FALLBACK_PALETTE = makePalette(false);
const COPY_RESET_MS = 2_000;

async function copyMobileTextFallback(text: string): Promise<void> {
  const clip = await import("expo-clipboard").catch(() => null);
  if (clip?.setStringAsync) await clip.setStringAsync(text);
}

export interface MobileConnectorSetupCardProps {
  card: ConnectorSetupCardPayload;
  palette?: Palette;
  source?: "inline_card" | "settings";
  phone?: boolean;
  onSubmit?: (payload: ConnectorSetupSubmitPayload) => Promise<ConnectorSetupSubmitResult>;
  onCardUpdated?: (nextCard: ConnectorSetupCardPayload) => void;
  onOpenSettings?: () => void;
  qrApiOptions?: MobileConnectorClientOptions;
  qrPollIntervalMs?: number;
  QrComponent?: MobileQrRendererComponent;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
  onCopyText?: (text: string) => void | Promise<void>;
}

function connectorIconName(kind: AssistantConnectorKind): ConnectorIconName {
  if (kind === "github") return "source-branch";
  if (kind === "email") return "email-outline";
  if (kind === "calendar") return "calendar-outline";
  if (kind === "webhook") return "webhook";
  if (kind === "rss") return "rss";
  if (kind === "custom_api") return "web";
  if (kind === "feishu" || kind === "wechat" || kind === "wecom" || kind === "dingtalk" || kind === "qq" || kind === "slack" || kind === "telegram" || kind === "discord") {
    return "message-text-outline";
  }
  return "power-plug-outline";
}

export const MobileConnectorSetupCard = memo(function MobileConnectorSetupCard({
  card,
  palette,
  source = "inline_card",
  phone = false,
  onSubmit,
  onCardUpdated,
  onOpenSettings,
  qrApiOptions,
  qrPollIntervalMs,
  QrComponent,
  onOpenExternalUrl,
  onCopyText,
}: MobileConnectorSetupCardProps) {
  const p = palette ?? FALLBACK_PALETTE;
  const readyBySetup = useMobileConnectorReady((s) => s.bySetupId[card.setupId]);
  const readyByKind = useMobileConnectorReady((s) => s.byKind[card.connectorKind]);

  const [localCard, setLocalCard] = useState<ConnectorSetupCardPayload | null>(null);
  const [manualExpanded, setManualExpanded] = useState(false);
  const [userOAuthExpanded, setUserOAuthExpanded] = useState(false);
  const [userOAuthDone, setUserOAuthDone] = useState(false);
  const [managedWebhookUrl, setManagedWebhookUrl] = useState<string | null>(null);
  const [oneTimeSigningSecret, setOneTimeSigningSecret] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"url" | "secret" | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current); }, []);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const f of card.fields) {
      if (!f.secret && f.defaultValue) initial[f.key] = f.defaultValue;
    }
    return initial;
  });
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setLocalCard((prev) => {
      if (!prev) return null;
      if (card.status === "connected" || card.status !== prev.status || card.statusMessage !== prev.statusMessage) {
        return null;
      }
      return prev;
    });
  }, [card]);

  const effectiveCard = useMemo<ConnectorSetupCardPayload>(() => {
    let cur = localCard ?? card;
    // In the phone only the current request can complete setup; ignore
    // broadcasts from other cards while waiting for the actual receipt.
    if (phone) return cur;
    const readyEvent =
      readyBySetup ??
      (matchesMobileExternalKindReadyEvent(cur, readyByKind) ? readyByKind : undefined);
    if (readyEvent && cur.status !== "connected") {
      cur = applyMobileConnectorReadyToCard(cur, readyEvent);
    }
    return cur;
  }, [card, localCard, readyByKind, readyBySetup, phone]);

  const unlockedCapabilityLabels = useMemo(() => {
    if (!effectiveCard.unlockedTools?.length) return [];
    return [...new Set(effectiveCard.unlockedTools.map((t) => formatUnlockedConnectorToolLabel(t)))];
  }, [effectiveCard.unlockedTools]);

  useEffect(() => {
    if (effectiveCard.status === "connected") {
      setSecrets({});
      setRevealed({});
      setLocalError(null);
      setSubmitting(false);
    }
  }, [effectiveCard.status]);

  const okBg = phone ? p.accentContainer : p.dark ? "rgba(16, 185, 129, 0.16)" : "#ECFDF5";
  const okFg = phone ? p.accentText : p.dark ? "#6EE7B7" : "#047857";
  const okBorder = phone ? p.divider : p.dark ? "rgba(110, 231, 183, 0.28)" : "rgba(4, 120, 87, 0.24)";

  const statusMeta = useMemo(() => {
    if (submitting) return { bg: p.skyContainer, fg: p.sky, label: "校验中" };
    switch (effectiveCard.status) {
      case "connected":
        return { bg: okBg, fg: okFg, label: "已连接" };
      case "failed":
        return { bg: p.errorContainer, fg: p.error, label: "校验失败" };
      case "cancelled":
        return { bg: p.idleContainer, fg: p.idle, label: "已取消" };
      default:
        return { bg: p.accentContainer, fg: p.accentText, label: "待接入" };
    }
  }, [effectiveCard.status, okBg, okFg, p.accentContainer, p.accentText, p.error, p.errorContainer, p.idle, p.idleContainer, p.sky, p.skyContainer, submitting]);

  const handleFieldChange = useCallback((key: string, nextVal: string, isSecret: boolean) => {
    setLocalError(null);
    if (isSecret) setSecrets((prev) => ({ ...prev, [key]: nextVal }));
    else setValues((prev) => ({ ...prev, [key]: nextVal }));
  }, []);

  const toggleReveal = useCallback((key: string) => {
    setRevealed((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleSubmit = useCallback(async () => {
    if (submitting || effectiveCard.status === "connected") return;
    for (const field of effectiveCard.fields) {
      if (!field.required) continue;
      const raw = field.secret ? secrets[field.key] : values[field.key];
      if (!raw || !raw.trim()) {
        setLocalError(`请先填写「${field.label}」`);
        return;
      }
    }

    setSubmitting(true);
    setLocalError(null);
    const submitFn = onSubmit ?? ((payload: ConnectorSetupSubmitPayload) => submitMobileConnectorSetupCard(payload, phone ? qrApiOptions : undefined));
    const cleanValues: Record<string, string> = {};
    const cleanSecrets: Record<string, string> = {};
    for (const field of effectiveCard.fields) {
      if (field.secret) {
        const val = (secrets[field.key] ?? "").trim();
        if (val) cleanSecrets[field.key] = val;
      } else {
        const val = (values[field.key] ?? field.defaultValue ?? "").trim();
        if (val) cleanValues[field.key] = val;
      }
    }

    try {
      const res = await submitFn({
        setupId: effectiveCard.setupId,
        connectorKind: effectiveCard.connectorKind,
        ...(effectiveCard.connectorId ? { connectorId: effectiveCard.connectorId } : {}),
        values: cleanValues,
        secrets: cleanSecrets,
      });
      if (res.ok) {
        if (phone && (res.setupId !== effectiveCard.setupId || res.status !== "connected" ||
            !res.connector?.id || res.connector.kind !== effectiveCard.connectorKind)) {
          setLocalError("中继尚未确认此连接，请重新读取状态。");
          return;
        }
        const nextCard = sanitizeConnectorSetupCard(
          (!phone ? res.card : undefined) ?? {
            ...effectiveCard,
            ...(res.connector?.id ? { connectorId: res.connector.id } : {}),
            status: "connected",
            statusMessage: phone ? "已验证并保存连接" : res.message || "已连接，正在继续之前的任务",
            connectedAt: res.readyEvent?.readyAt ?? Date.now(),
            configuredVia: source,
            ...(res.readyEvent?.unlockedTools ? { unlockedTools: res.readyEvent.unlockedTools } : {}),
          },
        );
        setSecrets({});
        setRevealed({});
        setLocalCard(nextCard);
        onCardUpdated?.(nextCard);
      } else {
        const errMsg = res.message || "校验失败，请核对信息后重试";
        const failedCard = sanitizeConnectorSetupCard((!phone ? res.card : undefined) ?? { ...effectiveCard, status: "failed", statusMessage: errMsg });
        setLocalCard(failedCard);
        setLocalError(errMsg);
        onCardUpdated?.(failedCard);
      }
    } catch (err) {
      const errMsg = err instanceof Error && err.message.trim() ? err.message.trim() : "校验失败，请核对后重试";
      setLocalError(errMsg);
      const failedCard = sanitizeConnectorSetupCard({ ...effectiveCard, status: "failed", statusMessage: errMsg });
      setLocalCard(failedCard);
      onCardUpdated?.(failedCard);
    } finally {
      setSubmitting(false);
    }
  }, [effectiveCard, onCardUpdated, onSubmit, phone, qrApiOptions, secrets, source, submitting, values]);

  const isConnected = effectiveCard.status === "connected";
  const isCancelled = effectiveCard.status === "cancelled";
  const errorText = localError ?? (effectiveCard.status === "failed" ? effectiveCard.statusMessage ?? "校验未通过，请修改后重试" : null);
  const resolvedQuickAuthMode = effectiveCard.quickAuthMode ?? resolveDefaultConnectorQuickAuthMode(effectiveCard.connectorKind);
  const qrPlatform = effectiveCard.qrPlatform ?? (resolvedQuickAuthMode === "qr" ? resolveConnectorQrPlatform(effectiveCard.connectorKind) : undefined);
  const isQrFirst = resolvedQuickAuthMode === "qr" && Boolean(qrPlatform);
  const isQuickAuthFirst =
    !isQrFirst &&
    (resolvedQuickAuthMode === "device_flow" ||
      resolvedQuickAuthMode === "oauth_link" ||
      resolvedQuickAuthMode === "auto_discover" ||
      resolvedQuickAuthMode === "managed_webhook");
  const hasQuickAuthHero = isQrFirst || isQuickAuthFirst;

  const handleApplyPreset = useCallback((preset: ConnectorQuickAuthPreset, opts?: { expandManual?: boolean }) => {
    if (preset.endpoint) setValues((prev) => ({ ...prev, endpoint: preset.endpoint! }));
    if (opts?.expandManual) setManualExpanded(true);
  }, []);

  const handleExpandManual = useCallback((prefill?: Record<string, string>) => {
    if (prefill) setValues((prev) => ({ ...prev, ...prefill }));
    setManualExpanded(true);
  }, []);

  const handleQuickAuthConnected = useCallback(
    (info: { connectorId?: string; label?: string; accountHint?: string; statusMessage?: string; webhookUrl?: string; signingSecret?: string; maskedSecretHint?: string }) => {
      if (phone && !info.connectorId) {
        setLocalError("中继尚未确认此连接，请重新读取状态。");
        return;
      }
      if (info.webhookUrl) setManagedWebhookUrl(info.webhookUrl);
      if (info.signingSecret) setOneTimeSigningSecret(info.signingSecret);
      const readyAt = Date.now();
      const connectorId = info.connectorId || effectiveCard.connectorId || `conn_${effectiveCard.connectorKind}_qa`;
      const unlockedTools = effectiveCard.unlockedTools?.length
        ? effectiveCard.unlockedTools
        : getUnlockedToolsForConnectorKind(effectiveCard.connectorKind);
      const nextCard = sanitizeConnectorSetupCard({
        ...effectiveCard,
        connectorId,
        status: "connected",
        statusMessage: phone ? "已保存连接" : info.statusMessage || "已一键连接 · 已自动恢复任务",
        connectedAt: readyAt,
        configuredVia: source === "settings" ? "settings" : "inline_card",
        unlockedTools,
        ...(info.accountHint ? { accountHint: info.accountHint } : {}),
        ...(info.webhookUrl ? { webhookUrl: info.webhookUrl } : {}),
      });
      setLocalCard(nextCard);
      setManualExpanded(false);
      onCardUpdated?.(nextCard);
      if (effectiveCard.status !== "connected") {
        publishMobileConnectorReadyEvent({
          connectorId,
          connectorKind: effectiveCard.connectorKind,
          setupIds: [effectiveCard.setupId],
          unlockedTools,
          configuredVia: source === "settings" ? "settings" : "inline_card",
          readyAt,
          ...(info.label ? { label: info.label } : {}),
          ...(info.accountHint ? { accountHint: info.accountHint } : {}),
        });
      }
    },
    [effectiveCard, onCardUpdated, phone, source],
  );

  const handleCopyValue = useCallback((kind: "url" | "secret", text: string) => {
    void Promise.resolve((onCopyText ?? copyMobileTextFallback)(text)).catch(() => {});
    setCopiedField(kind);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => { copyTimerRef.current = null; setCopiedField(null); }, COPY_RESET_MS);
  }, [onCopyText]);

  const activeWebhookUrl = managedWebhookUrl ?? effectiveCard.webhookUrl ?? null;

  const handleQrConnected = useCallback(
    (info: { connectorId?: string; label?: string; accountHint?: string; flowKind: "bot" | "user_oauth" }) => {
      if (info.flowKind === "user_oauth") {
        setUserOAuthDone(true);
        setUserOAuthExpanded(false);
      }
      const readyAt = Date.now();
      const connectorId = info.connectorId || effectiveCard.connectorId || `conn_${effectiveCard.connectorKind}_qr`;
      const unlockedTools = effectiveCard.unlockedTools?.length
        ? effectiveCard.unlockedTools
        : getUnlockedToolsForConnectorKind(effectiveCard.connectorKind);
      const nextCard = sanitizeConnectorSetupCard({
        ...effectiveCard,
        connectorId,
        status: "connected",
        statusMessage: info.flowKind === "user_oauth" ? "飞书个人身份已授权 · 可查本人消息" : "已连接 · 已自动恢复任务",
        connectedAt: readyAt,
        configuredVia: "inline_card",
        unlockedTools,
        ...(info.accountHint ? { accountHint: info.accountHint } : {}),
      });
      setLocalCard(nextCard);
      setManualExpanded(false);
      onCardUpdated?.(nextCard);
      if (effectiveCard.status !== "connected") {
        publishMobileConnectorReadyEvent({
          connectorId,
          connectorKind: effectiveCard.connectorKind,
          setupIds: [effectiveCard.setupId],
          unlockedTools,
          configuredVia: "inline_card",
          readyAt,
          ...(info.label ? { label: info.label } : {}),
          ...(info.accountHint ? { accountHint: info.accountHint } : {}),
        });
      }
    },
    [effectiveCard, onCardUpdated],
  );

  return (
    <View
      testID="mobile-connector-setup-card"
      accessibilityLabel={effectiveCard.title}
      style={{
        alignSelf: "stretch", minWidth: 0, borderRadius: radius.md, backgroundColor: p.surface, borderWidth: phone ? 0 : 1,
        borderColor: isConnected ? okBorder : effectiveCard.status === "failed" ? p.errorBorder : p.divider,
        padding: phone ? 0 : space.md, gap: space.sm + 2,
      }}
    >
      {!phone && <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm, flex: 1 }}>
          <View style={{ width: 34, height: 34, borderRadius: radius.sm, backgroundColor: isConnected ? okBg : p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: isConnected ? okBorder : p.divider, alignItems: "center", justifyContent: "center" }}>
            <MaterialCommunityIcons name={connectorIconName(effectiveCard.connectorKind)} size={18} color={isConnected ? okFg : p.ink} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>{effectiveCard.title}</Text>
            <Text style={{ fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.muted }}>{effectiveCard.reason}</Text>
          </View>
        </View>
        <View testID="mobile-connector-setup-status-badge" style={{ paddingHorizontal: 9, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: statusMeta.bg }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: statusMeta.fg }}>{statusMeta.label}</Text>
        </View>
      </View>}

      {effectiveCard.requiredPermissions.length > 0 ? (
        <View testID="mobile-connector-setup-permissions" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, padding: space.sm, borderRadius: radius.sm, backgroundColor: p.surface2 }}>
          <MaterialCommunityIcons name="shield-check-outline" size={14} color={p.muted} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: p.muted }}>所需权限</Text>
          {effectiveCard.requiredPermissions.map((perm) => (
            <View key={perm} style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.ink }}>{perm}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {isConnected ? (
        <View testID="mobile-connector-setup-connected-banner" style={{ padding: space.sm + 2, borderRadius: radius.sm, backgroundColor: okBg, borderWidth: StyleSheet.hairlineWidth, borderColor: okBorder, gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <MaterialCommunityIcons name="check-circle-outline" size={16} color={okFg} />
            <Text style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: okFg }}>
              {effectiveCard.statusMessage || (effectiveCard.configuredVia === "other_device" ? "已通过其他设备连接，正在继续之前的任务" : "已连接 · 正在继续任务")}
            </Text>
          </View>
          {(effectiveCard.accountHint || unlockedCapabilityLabels.length > 0) ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {effectiveCard.accountHint ? <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>{effectiveCard.accountHint}</Text> : null}
              {unlockedCapabilityLabels.map((label) => (
                <View key={label} style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: okBorder }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.ink }}>{label}</Text>
                </View>
              ))}
            </View>
          ) : null}
          {activeWebhookUrl ? (
            <View testID="mobile-connector-qa-webhook-result" style={{ padding: space.xs + 2, borderRadius: radius.sm, backgroundColor: p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: okBorder, gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ flex: 1, fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>{activeWebhookUrl}</Text>
                <Pressable testID="mobile-connector-qa-copy-webhook" accessibilityRole="button" onPress={() => handleCopyValue("url", activeWebhookUrl)} style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.ink }}>{copiedField === "url" ? "已复制" : "复制地址"}</Text>
                </Pressable>
              </View>
              {oneTimeSigningSecret ? (
                <View testID="mobile-connector-qa-webhook-secret" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.divider }}>
                  <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 11, color: p.muted }}>签名密钥仅显示一次，请妥善保存</Text>
                  <Pressable testID="mobile-connector-qa-copy-secret" accessibilityRole="button" onPress={() => handleCopyValue("secret", oneTimeSigningSecret)} style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.ink }}>{copiedField === "secret" ? "已复制" : "复制签名密钥"}</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ) : null}
          {effectiveCard.connectorKind === "feishu" && effectiveCard.supportsUserOAuth ? (
            <View style={{ paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: okBorder, gap: space.xs }}>
              {userOAuthDone ? (
                <Text testID="mobile-connector-feishu-user-oauth-done" style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: okFg }}>
                  个人身份已授权 · 可查本人飞书消息
                </Text>
              ) : (
                <Pressable
                  testID="mobile-connector-feishu-open-user-oauth"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: userOAuthExpanded }}
                  onPress={() => setUserOAuthExpanded((prev) => !prev)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 2 }}
                >
                  <MaterialCommunityIcons name={userOAuthExpanded ? "chevron-up" : "chevron-down"} size={15} color={okFg} />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: okFg }}>
                    {userOAuthExpanded ? "收起个人身份授权" : "开启个人身份授权（查我的飞书消息）"}
                  </Text>
                </Pressable>
              )}
              {userOAuthExpanded && !userOAuthDone ? (
                <MobileConnectorInlineQrPanel
                  card={{ ...effectiveCard, status: "pending", qrUrl: undefined, provisionAttemptId: undefined, qrExpiresAt: undefined }}
                  platform="feishu"
                  palette={p}
                  botConnected
                  defaultIdentityMode="user_oauth"
                  apiOptions={qrApiOptions}
                  pollIntervalMs={qrPollIntervalMs}
                  QrComponent={QrComponent}
                  onOpenExternalUrl={onOpenExternalUrl}
                  onConnected={handleQrConnected}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      ) : isCancelled ? (
        <Text style={{ fontFamily: fonts.body, fontSize: 12.5, color: p.faint }}>此接入卡片已取消。</Text>
      ) : (
        <View style={{ gap: space.sm + 2 }}>
          {phone && manualExpanded ? null : isQrFirst && qrPlatform ? (
            <MobileConnectorInlineQrPanel
              card={effectiveCard}
              platform={qrPlatform}
              palette={p}
              apiOptions={qrApiOptions}
              pollIntervalMs={qrPollIntervalMs}
              QrComponent={QrComponent}
              onOpenExternalUrl={onOpenExternalUrl}
              onConnected={handleQrConnected}
            />
          ) : isQuickAuthFirst ? (
            <MobileConnectorQuickAuthPanel
              card={effectiveCard}
              mode={resolvedQuickAuthMode as "device_flow" | "oauth_link" | "auto_discover" | "managed_webhook"}
              palette={p}
              source={source}
              apiOptions={qrApiOptions}
              pollIntervalMs={qrPollIntervalMs}
              onOpenExternalUrl={onOpenExternalUrl}
              onCopyText={onCopyText}
              onApplyPreset={handleApplyPreset}
              onExpandManual={handleExpandManual}
              onConnected={handleQuickAuthConnected}
            />
          ) : null}

          {hasQuickAuthHero ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <Pressable
                testID="mobile-connector-setup-toggle-manual"
                accessibilityRole="button"
                accessibilityState={{ expanded: manualExpanded }}
                onPress={() => setManualExpanded((prev) => !prev)}
                style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 4 }}
              >
                <MaterialCommunityIcons name={manualExpanded ? "chevron-up" : "chevron-down"} size={15} color={p.faint} />
                <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.faint }}>
                  {phone ? (manualExpanded ? "改用快捷接入" : "手动填写") : (manualExpanded ? "收起手动填凭证" : "手动填凭证")}
                </Text>
              </Pressable>
              {onOpenSettings && !manualExpanded ? (
                <Pressable testID="mobile-connector-setup-secondary" accessibilityRole="button" onPress={onOpenSettings} style={{ paddingVertical: 4 }}>
                  <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.faint }}>前往设置</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {phone && !manualExpanded && errorText && <Text style={{ color: p.error }}>{errorText}</Text>}
          {!hasQuickAuthHero || manualExpanded ? (
            <View testID="mobile-connector-setup-manual-form" style={{ gap: space.sm + 2 }}>
          {effectiveCard.fields.map((field) => {
            const currentVal = field.secret ? (secrets[field.key] ?? "") : (values[field.key] ?? field.defaultValue ?? "");
            const isRevealed = Boolean(revealed[field.key]);
            return (
              <View key={field.key} style={{ gap: 5 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
                    {field.label}
                    {field.required ? <Text style={{ color: p.error }}> *</Text> : null}
                  </Text>
                  {field.secret ? (
                    <Text style={{ fontFamily: fonts.body, fontSize: 11, color: p.faint }}>加密直存</Text>
                  ) : null}
                </View>
                {field.kind === "select" && field.options?.length ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {field.options.map((opt) => {
                      const active = (currentVal || field.options![0]!.value) === opt.value;
                      return (
                        <Pressable
                          key={opt.value}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          disabled={submitting}
                          onPress={() => handleFieldChange(field.key, opt.value, false)}
                          style={{
                            paddingHorizontal: 12,
                            paddingVertical: 7,
                            borderRadius: radius.pill,
                            backgroundColor: active ? p.primary : p.surface2,
                            borderWidth: 1,
                            borderColor: active ? p.primary : p.divider,
                          }}
                        >
                          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: active ? p.onPrimary : p.ink }}>
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      minHeight: 44,
                      borderRadius: radius.sm,
                      backgroundColor: p.surface2,
                      borderWidth: 1,
                      borderColor: p.divider,
                      paddingLeft: space.sm + 2,
                      paddingRight: field.secret ? 4 : space.sm + 2,
                    }}
                  >
                    <TextInput
                      testID={`mobile-connector-setup-field-${field.key}`}
                      accessibilityLabel={field.label}
                      value={currentVal}
                      placeholder={field.placeholder ?? ""}
                      placeholderTextColor={p.faint}
                      secureTextEntry={field.secret && !isRevealed}
                      autoCapitalize="none"
                      autoCorrect={false}
                      editable={!submitting}
                      onChangeText={(txt) => handleFieldChange(field.key, txt, field.secret)}
                      style={{
                        flex: 1,
                        minHeight: 42,
                        color: p.ink,
                        fontFamily: field.secret ? fonts.mono : fonts.body,
                        fontSize: 14,
                      }}
                    />
                    {field.secret ? (
                      <Pressable
                        testID={`mobile-connector-setup-toggle-secret-${field.key}`}
                        accessibilityRole="button"
                        accessibilityLabel={isRevealed ? `隐藏${field.label}` : `显示${field.label}`}
                        disabled={submitting}
                        onPress={() => toggleReveal(field.key)}
                        style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
                      >
                        <MaterialCommunityIcons name={isRevealed ? "eye-off-outline" : "eye-outline"} size={18} color={p.muted} />
                      </Pressable>
                    ) : null}
                  </View>
                )}
                {field.hint ? <Text testID={`mobile-connector-setup-hint-${field.key}`} style={{ fontFamily: fonts.body, fontSize: 11.5, lineHeight: 16, color: p.faint }}>{field.hint}</Text> : null}
              </View>
            );
          })}

          {errorText ? (
            <View
              testID="mobile-connector-setup-error"
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 6,
                padding: space.sm,
                borderRadius: radius.sm,
                backgroundColor: p.errorContainer,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.errorBorder,
              }}
            >
              <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.error} />
              <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 18, color: p.error }}>{errorText}</Text>
            </View>
          ) : null}

          <View style={{ gap: space.xs }}>
            <Text style={{ fontFamily: fonts.body, fontSize: 11, color: p.faint }}>
              凭据直存加密保险库，不进对话历史
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm }}>
              {onOpenSettings ? (
                <Pressable
                  testID="mobile-connector-setup-secondary"
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={onOpenSettings}
                  style={{
                    minHeight: 38,
                    paddingHorizontal: 14,
                    borderRadius: radius.md,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: submitting ? 0.5 : 1,
                  }}
                >
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>前往设置</Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="mobile-connector-setup-submit"
                accessibilityRole="button"
                disabled={submitting}
                onPress={handleSubmit}
                style={{
                  minHeight: 38,
                  paddingHorizontal: 16,
                  borderRadius: radius.md,
                  backgroundColor: p.primary,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: submitting ? 0.65 : 1,
                }}
              >
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.onPrimary }}>
                  {submitting ? "校验中…" : effectiveCard.status === "failed" ? "重新校验并连接" : "测试并连接"}
                </Text>
              </Pressable>
            </View>
          </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
});
