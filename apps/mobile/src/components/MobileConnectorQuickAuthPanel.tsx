/** Mobile frame-0 zero-friction quick-auth panel (`device_flow`, `auto_discover`, `managed_webhook`, `oauth_link`). */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as RN from "react-native";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  getConnectorQuickAuthMeta, sanitizeConnectorQuickAuthUrl, sanitizeDeviceUserCode,
  type ConnectorQuickAuthPreset, type ConnectorSetupCardPayload, type ConnectorSetupQuickAuthMode,
} from "@herdr-pocket/protocol";
import { MOBILE_QR_COUNTDOWN_TICK_MS, formatMobileQrCountdown, isMobileConnectorHttpNotFound, type MobileConnectorClientOptions } from "../lib/connectorSetupClient";
import { MOBILE_QUICK_AUTH_POLL_INTERVAL_MS, cancelMobileConnectorQuickAuth, discoverMobileConnector, pollMobileConnectorQuickAuth, startMobileConnectorQuickAuth } from "../lib/connectorQuickAuthClient";
import { fonts, radius, space, type Palette } from "../theme/tokens";

const COPY_FEEDBACK_MS = 2_000;

export interface MobileConnectorQuickAuthPanelProps {
  card: ConnectorSetupCardPayload; mode: Exclude<ConnectorSetupQuickAuthMode, "qr" | "vault_form" | "oauth">; palette: Palette;
  source?: "inline_card" | "settings"; apiOptions?: MobileConnectorClientOptions; pollIntervalMs?: number;
  onOpenExternalUrl?: (url: string) => void | Promise<void>; onCopyText?: (text: string) => void | Promise<void>;
  onApplyPreset?: (preset: ConnectorQuickAuthPreset, opts?: { expandManual?: boolean }) => void;
  onExpandManual?: (prefill?: Record<string, string>) => void;
  onConnected: (info: { connectorId?: string; label?: string; accountHint?: string; statusMessage?: string; webhookUrl?: string; signingSecret?: string; maskedSecretHint?: string }) => void;
}

type MobileDevicePhase = "idle" | "starting" | "pending" | "saving" | "fallback_link" | "expired" | "failed";
const openMobileExternalUrl = async (url: string) => { await (RN as unknown as { Linking?: { openURL?: (u: string) => Promise<unknown> } }).Linking?.openURL?.(url); };
const copyMobileClipboard = async (text: string) => { const clip = await import("expo-clipboard").catch(() => null); if (clip?.setStringAsync) await clip.setStringAsync(text); };

export const MobileConnectorQuickAuthPanel = memo(function MobileConnectorQuickAuthPanel({
  card, mode, palette: p, source = "inline_card", apiOptions, pollIntervalMs = MOBILE_QUICK_AUTH_POLL_INTERVAL_MS,
  onOpenExternalUrl, onCopyText, onApplyPreset, onExpandManual, onConnected,
}: MobileConnectorQuickAuthPanelProps) {
  const meta = getConnectorQuickAuthMeta(card.connectorKind);
  const initialNow = Date.now();
  const initialUrl = sanitizeConnectorQuickAuthUrl(card.quickAuthUrl ?? meta.quickAuthUrl, card.connectorKind) ?? null;
  const initialCode = sanitizeDeviceUserCode(card.deviceUserCode) ?? null;
  const initialExpired = Boolean(card.quickAuthExpiresAt && initialNow >= card.quickAuthExpiresAt);

  const [attemptId, setAttemptId] = useState<string | null>(() => (!initialExpired && card.quickAuthAttemptId ? card.quickAuthAttemptId : null));
  const [verifyUrl, setVerifyUrl] = useState<string | null>(() => (!initialExpired ? initialUrl : null));
  const [userCode, setUserCode] = useState<string | null>(() => (!initialExpired ? initialCode : null));
  const [expiresAt, setExpiresAt] = useState<number | null>(() => card.quickAuthExpiresAt ?? null);
  const [phase, setPhase] = useState<MobileDevicePhase>(() => (mode !== "device_flow" ? "idle" : initialExpired ? "expired" : initialCode && initialUrl ? "pending" : initialUrl && !card.quickAuthAttemptId && initialUrl.includes("personal-access-tokens") ? "fallback_link" : "idle"));
  const [statusText, setStatusText] = useState<string>(() => (initialExpired ? "授权码已过期，点击刷新授权码重试" : initialCode ? "正在等待授权确认…" : ""));
  const [errorText, setErrorText] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [discoverUrl, setDiscoverUrl] = useState(""); const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false); const [nowMs, setNowMs] = useState(initialNow);

  const mountedRef = useRef(true); const connectedDoneRef = useRef(false); const pollInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController>(new AbortController());
  const activeAttemptRef = useRef<string | null>(attemptId); activeAttemptRef.current = attemptId;

  useEffect(() => {
    mountedRef.current = true; const ctrl = new AbortController(); abortRef.current = ctrl;
    return () => {
      mountedRef.current = false; ctrl.abort();
      if (copyTimerRef.current !== null) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
      if (activeAttemptRef.current && !connectedDoneRef.current) void cancelMobileConnectorQuickAuth(activeAttemptRef.current, apiOptions);
    };
  }, [apiOptions, card.setupId]);

  useEffect(() => {
    if (mode !== "device_flow" || !expiresAt || phase !== "pending") return;
    const timer = setInterval(() => {
      const now = Date.now(); setNowMs(now);
      if (now >= expiresAt) { setPhase("expired"); setAttemptId(null); setStatusText("授权码已过期，点击刷新授权码重试"); }
    }, MOBILE_QR_COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, [expiresAt, mode, phase]);

  useEffect(() => {
    if (mode !== "device_flow" || !attemptId || (phase !== "pending" && phase !== "saving")) return;
    let alive = true;
    const poll = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await pollMobileConnectorQuickAuth(attemptId, { ...apiOptions, signal: abortRef.current.signal });
        if (!alive || activeAttemptRef.current !== attemptId) return;
        if (res.status === "connected") { connectedDoneRef.current = true; onConnected({ connectorId: res.connectorId, label: res.connectorLabel, accountHint: res.accountHint, statusMessage: res.statusText || "已一键授权并自动恢复任务" }); return; }
        if (res.status === "saving") { setPhase("saving"); setStatusText(res.statusText || "已授权，正在加密保存…"); }
        else if (res.status === "cancelled") { activeAttemptRef.current = null; setAttemptId(null); setPhase("idle"); setStatusText(res.statusText || "已取消本次快捷授权"); }
        else if (res.status === "expired") { setPhase("expired"); setAttemptId(null); setStatusText(res.statusText || "授权码已过期"); }
        else if (res.status === "failed") { setPhase("failed"); setAttemptId(null); setErrorText(res.error || res.statusText || "授权失败，请重试"); }
        else if (res.statusText) setStatusText(res.statusText);
      } catch (err) {
        if (!alive || abortRef.current.signal.aborted) return;
        if (isMobileConnectorHttpNotFound(err)) { setPhase("expired"); setAttemptId(null); setStatusText("授权码已过期，点击刷新授权码重试"); }
      } finally { pollInFlightRef.current = false; }
    };
    const timer = setInterval(() => { void poll(); }, pollIntervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [apiOptions, attemptId, mode, onConnected, phase, pollIntervalMs]);

  const safeOpenOfficial = useCallback(async (rawUrl: string | null | undefined) => {
    const clean = sanitizeConnectorQuickAuthUrl(rawUrl, card.connectorKind);
    if (!clean) { setErrorText("授权链接未通过官方安全域名校验，已拦截"); return; }
    setErrorText(null);
    try { await (onOpenExternalUrl ?? openMobileExternalUrl)(clean); } catch { if (mountedRef.current) setErrorText("无法自动打开链接，请手动前往官方页"); }
  }, [card.connectorKind, onOpenExternalUrl]);

  const handleCopyUserCode = useCallback(async (code: string) => {
    await Promise.resolve((onCopyText ?? copyMobileClipboard)(code)).catch(() => {});
    if (!mountedRef.current) return;
    setCopiedCode(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => { copyTimerRef.current = null; if (mountedRef.current) setCopiedCode(false); }, COPY_FEEDBACK_MS);
  }, [onCopyText]);

  const handleStartDeviceFlow = useCallback(async (openAfter: boolean) => {
    const prevId = activeAttemptRef.current;
    if (prevId && !connectedDoneRef.current) { activeAttemptRef.current = null; setAttemptId(null); void cancelMobileConnectorQuickAuth(prevId, apiOptions); }
    setBusy(true); setErrorText(null); setPhase("starting"); setStatusText("正在申请 GitHub 授权码…");
    try {
      const res = await startMobileConnectorQuickAuth({ connectorKind: "github", setupId: card.setupId, source }, { ...apiOptions, signal: abortRef.current.signal });
      if (!mountedRef.current) return;
      const safeUrl = sanitizeConnectorQuickAuthUrl(res.verificationUrl, "github") ?? null;
      const cleanCode = sanitizeDeviceUserCode(res.userCode) ?? null;
      if (res.status === "fallback_link" && safeUrl) { setPhase("fallback_link"); setVerifyUrl(safeUrl); setUserCode(null); setAttemptId(null); setStatusText(res.statusText || res.instruction); if (openAfter) await safeOpenOfficial(safeUrl); return; }
      if (res.status === "failed" || !safeUrl || !cleanCode) { setPhase("failed"); setErrorText(res.error || "暂无法生成授权码，请重试"); return; }
      setAttemptId(res.id); setVerifyUrl(safeUrl); setUserCode(cleanCode); setExpiresAt(res.expiresAt); setPhase("pending"); setStatusText(res.statusText || "正在等待授权确认…");
      if (openAfter) await safeOpenOfficial(safeUrl);
    } catch (err) {
      if (mountedRef.current) { setPhase("failed"); setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "申请授权码失败，请重试"); }
    } finally { if (mountedRef.current) setBusy(false); }
  }, [apiOptions, card.setupId, safeOpenOfficial, source]);

  const handleGenerateWebhook = useCallback(async () => {
    setBusy(true); setErrorText(null);
    try {
      const res = await startMobileConnectorQuickAuth({ connectorKind: "webhook", setupId: card.setupId, source }, { ...apiOptions, signal: abortRef.current.signal });
      if (!mountedRef.current) return;
      if (res.status === "connected") { connectedDoneRef.current = true; onConnected({ connectorId: res.connectorId, label: res.connectorLabel || "托管 Webhook", accountHint: res.accountHint, statusMessage: res.statusText || "托管 Webhook 已一键生成并启用", webhookUrl: res.webhookUrl, signingSecret: res.signingSecret, maskedSecretHint: res.maskedSecretHint }); return; }
      setErrorText(res.error || "生成托管 Webhook 失败，请重试");
    } catch (err) {
      if (mountedRef.current) setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "生成托管 Webhook 失败，请重试");
    } finally { if (mountedRef.current) setBusy(false); }
  }, [apiOptions, card.setupId, onConnected, source]);

  const handleDiscover = useCallback(async () => {
    const clean = discoverUrl.trim();
    if (!clean) { setErrorText(card.connectorKind === "rss" ? "请输入网站首页或 RSS 订阅地址" : card.connectorKind === "calendar" ? "请粘贴日历订阅链接" : "请输入接口地址"); return; }
    setBusy(true); setErrorText(null);
    try {
      const res = await discoverMobileConnector({ connectorKind: card.connectorKind, url: clean, setupId: card.setupId, autoConnect: true, source }, { ...apiOptions, signal: abortRef.current.signal });
      if (!mountedRef.current) return;
      if (res.ok && res.connected) { connectedDoneRef.current = true; onConnected({ connectorId: res.connectorId, label: res.title, accountHint: res.accountHint, statusMessage: res.message }); return; }
      if (res.ok && res.requiresSecret) { setStatusText(res.message); onExpandManual?.({ endpoint: res.discoveredUrl || clean }); return; }
      setErrorText(res.message || "未识别到可用地址，请检查后重试");
    } finally { if (mountedRef.current) setBusy(false); }
  }, [apiOptions, card.connectorKind, card.setupId, discoverUrl, onConnected, onExpandManual, source]);

  const presets = useMemo(() => (card.quickAuthPresets?.length ? card.quickAuthPresets : (meta.quickAuthPresets ?? [])), [card.quickAuthPresets, meta.quickAuthPresets]);
  const activePreset = useMemo(() => presets.find((x) => x.id === selectedPresetId) ?? null, [presets, selectedPresetId]);
  const remainingMs = expiresAt ? Math.max(0, expiresAt - nowMs) : null;
  const primaryBtn = { minHeight: 42, paddingHorizontal: 16, borderRadius: radius.md, backgroundColor: p.primary, flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "center" as const, gap: 6 };

  return (
    <View testID="mobile-connector-quick-auth-panel" style={{ padding: space.sm + 2, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, gap: space.sm }}>
      {mode === "device_flow" ? (
        <View style={{ gap: space.sm }}>
          {userCode && phase !== "expired" ? (
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <View testID="mobile-connector-qa-device-code" style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.sm, backgroundColor: p.surface, borderWidth: 1, borderColor: p.primary }}><Text style={{ fontFamily: fonts.mono, fontSize: 16, color: p.ink }}>{userCode}</Text></View>
              <Pressable testID="mobile-connector-qa-copy-code" accessibilityRole="button" onPress={() => void handleCopyUserCode(userCode)} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}><Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>{copiedCode ? "已复制" : "复制授权码"}</Text></Pressable>
            </View>
          ) : null}
          <Pressable testID="mobile-connector-qa-primary-cta" accessibilityRole="button" disabled={busy || phase === "starting" || phase === "saving"} onPress={() => { if ((phase === "fallback_link" || phase === "pending") && verifyUrl) void safeOpenOfficial(verifyUrl); else void handleStartDeviceFlow(true); }} style={{ ...primaryBtn, opacity: busy ? 0.65 : 1 }}>
            <MaterialCommunityIcons name={phase === "expired" ? "refresh" : "open-in-new"} size={16} color={p.onPrimary} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.onPrimary }}>{phase === "expired" ? "刷新授权码" : phase === "fallback_link" ? "前往 GitHub 创建令牌" : (card.quickAuthActionLabel || meta.quickAuthActionLabel)}</Text>
          </Pressable>
          <View testID="mobile-connector-qa-status" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted, flex: 1 }}>{statusText || "点击前往 GitHub 填入授权码，确认后自动接入"}</Text>
            {remainingMs !== null && phase === "pending" ? <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.ink }}>剩余 {formatMobileQrCountdown(remainingMs)}</Text> : null}
            {phase === "pending" ? <Pressable testID="mobile-connector-qa-refresh" accessibilityRole="button" disabled={busy} onPress={() => void handleStartDeviceFlow(false)} style={{ paddingVertical: 2 }}><Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>刷新授权码</Text></Pressable> : null}
          </View>
          {phase === "fallback_link" ? <Pressable testID="mobile-connector-qa-open-manual" accessibilityRole="button" onPress={() => onExpandManual?.()} style={{ alignSelf: "flex-start", paddingVertical: 4 }}><Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>已拿到令牌，填入完成接入</Text></Pressable> : null}
        </View>
      ) : null}
      {mode === "managed_webhook" ? (
        <View style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.muted }}>无需手填任何地址，一键生成中继专属接收地址与加密签名密钥并立即生效。</Text>
          <Pressable testID="mobile-connector-qa-webhook-generate" accessibilityRole="button" disabled={busy} onPress={() => void handleGenerateWebhook()} style={{ ...primaryBtn, opacity: busy ? 0.65 : 1 }}>
            <MaterialCommunityIcons name="creation" size={16} color={p.onPrimary} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.onPrimary }}>{busy ? "正在生成…" : "一键生成并启用 Webhook"}</Text>
          </Pressable>
        </View>
      ) : null}
      {mode === "auto_discover" ? (
        <View style={{ gap: space.sm }}>
          {presets.length > 0 ? (
            <View testID="mobile-connector-qa-presets" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {presets.map((preset) => (
                <Pressable key={preset.id} testID={`mobile-connector-qa-preset-${preset.id}`} accessibilityRole="button" onPress={() => { setSelectedPresetId(preset.id); setErrorText(null); onApplyPreset?.(preset, { expandManual: Boolean(preset.endpoint) }); }} style={{ paddingHorizontal: 11, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: selectedPresetId === preset.id ? p.accentContainer : p.surface, borderWidth: 1, borderColor: selectedPresetId === preset.id ? p.primary : p.divider }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: selectedPresetId === preset.id ? p.accentText : p.ink }}>{preset.label}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {activePreset ? (
            <View testID="mobile-connector-qa-preset-detail" style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: p.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, gap: 6 }}>
              <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>{activePreset.hint || `已自动填入 ${activePreset.label} 标准服务参数`}</Text>
              {activePreset.authUrl ? <Pressable testID="mobile-connector-qa-preset-open-auth" accessibilityRole="button" onPress={() => void safeOpenOfficial(activePreset.authUrl)} style={{ alignSelf: "flex-start", paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.sm, backgroundColor: p.accentContainer }}><Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.accentText }}>{card.connectorKind === "calendar" ? "前往官方获取订阅链接" : "前往官方获取授权码"}</Text></Pressable> : null}
            </View>
          ) : null}
          {card.connectorKind === "email" ? (
            <Text testID="mobile-connector-qa-email-honest-note" style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.muted }}>
              当前版本仅安全保存邮箱连接凭证，自动拉取与代发邮件能力仍在完善中；如需即时消息提醒，建议优先接入飞书或 Webhook。
            </Text>
          ) : null}
          {card.connectorKind !== "email" ? (
            <View style={{ gap: space.xs }}>
              <TextInput testID="mobile-connector-qa-discover-input" value={discoverUrl} onChangeText={(v) => { setDiscoverUrl(v); setErrorText(null); }} placeholder={card.connectorKind === "rss" ? "输入任意网站或订阅地址" : card.connectorKind === "calendar" ? "粘贴日历订阅链接即可自动接入" : "输入接口地址"} placeholderTextColor={p.faint} autoCapitalize="none" autoCorrect={false} editable={!busy} style={{ minHeight: 42, paddingHorizontal: 12, borderRadius: radius.sm, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, color: p.ink, fontFamily: fonts.body, fontSize: 13.5 }} />
              <Pressable testID="mobile-connector-qa-discover-submit" accessibilityRole="button" disabled={busy} onPress={() => void handleDiscover()} style={{ ...primaryBtn, minHeight: 40, opacity: busy ? 0.65 : 1 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.onPrimary }}>{card.connectorKind === "rss" ? "自动识别并接入" : card.connectorKind === "calendar" ? "接入日历订阅" : "自动探测并接入"}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
      {mode === "oauth_link" ? (
        <View style={{ gap: space.sm }}>
          <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 17, color: p.muted }}>{presets[0]?.hint || "点击下方按钮前往官方页快速创建授权，返回后即可生效。"}</Text>
          <Pressable testID="mobile-connector-qa-oauth-primary" accessibilityRole="button" onPress={() => void safeOpenOfficial(verifyUrl || meta.quickAuthUrl)} style={primaryBtn}>
            <MaterialCommunityIcons name="open-in-new" size={16} color={p.onPrimary} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.onPrimary }}>{card.quickAuthActionLabel || meta.quickAuthActionLabel}</Text>
          </Pressable>
          <Pressable testID="mobile-connector-qa-open-manual" accessibilityRole="button" onPress={() => onExpandManual?.()} style={{ alignSelf: "flex-start", paddingVertical: 4 }}><Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>已拿到凭证，立即填入</Text></Pressable>
        </View>
      ) : null}
      {errorText ? (
        <View testID="mobile-connector-qa-error" style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, padding: space.sm, borderRadius: radius.sm, backgroundColor: p.errorContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.errorBorder }}>
          <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.error} />
          <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12, color: p.error }}>{errorText}</Text>
        </View>
      ) : null}
    </View>
  );
});
