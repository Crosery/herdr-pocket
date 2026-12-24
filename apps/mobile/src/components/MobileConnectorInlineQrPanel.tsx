/** Mobile scan-first inline QR & Feishu personal OAuth panel (frame-0 CTA + QR, 0 manual inputs). */
import { memo, useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import * as RN from "react-native";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { sanitizeConnectorQrUrl, type ConnectorAuthScopesMode, type ConnectorSetupCardPayload, type SocialQrPlatform } from "@herdr-pocket/protocol";
import {
  MOBILE_FRESH_CARD_AUTO_INIT_WINDOW_MS, MOBILE_IM_QR_COPY, MOBILE_QR_COUNTDOWN_TICK_MS, MOBILE_QR_POLL_INTERVAL_MS,
  cancelMobileInlineFeishuUserOAuth, cancelMobileInlineSocialQrProvision, claimMobileInlineQrAutoInit,
  formatMobileQrCountdown, isMobileConnectorHttpNotFound, parseMobileInlineQrAttempt, pollMobileInlineFeishuUserOAuth,
  pollMobileInlineSocialQrProvision, resetMobileInlineQrAutoInitGuard, startMobileInlineFeishuUserOAuth,
  startMobileInlineSocialQrProvision, type MobileConnectorClientOptions,
} from "../lib/connectorSetupClient";
import { fonts, radius, space, type Palette } from "../theme/tokens";

export { resetMobileInlineQrAutoInitGuard };
export type MobileQrRendererComponent = ComponentType<{ value?: string; size?: number; color?: string; backgroundColor?: string }>;

export interface MobileConnectorInlineQrPanelProps {
  card: ConnectorSetupCardPayload; platform: SocialQrPlatform; palette: Palette; botConnected?: boolean;
  defaultIdentityMode?: "bot" | "user_oauth"; apiOptions?: MobileConnectorClientOptions; pollIntervalMs?: number;
  QrComponent?: MobileQrRendererComponent; onOpenExternalUrl?: (url: string) => void | Promise<void>;
  onConnected: (info: { connectorId?: string; label?: string; accountHint?: string; flowKind: "bot" | "user_oauth" }) => void;
}

type ActiveFlowKind = "bot" | "user_oauth";
type InlineQrPhase = "idle" | "starting" | "pending" | "scanned" | "saving" | "expired" | "failed" | "cancelled";

async function openMobileUrl(url: string): Promise<void> {
  await (RN as unknown as { Linking?: { openURL?: (u: string) => Promise<unknown> } }).Linking?.openURL?.(url);
}

export const MobileConnectorInlineQrPanel = memo(function MobileConnectorInlineQrPanel({
  card, platform, palette: p, botConnected = false, defaultIdentityMode = "bot", apiOptions,
  pollIntervalMs = MOBILE_QR_POLL_INTERVAL_MS, QrComponent, onOpenExternalUrl, onConnected,
}: MobileConnectorInlineQrPanelProps) {
  const copy = MOBILE_IM_QR_COPY[platform];
  const initialNow = Date.now();
  const initialSafeUrl = sanitizeConnectorQrUrl(card.qrUrl, platform) ?? null;
  const initialPrewarmExpired = Boolean(card.qrExpiresAt && initialNow >= card.qrExpiresAt);
  const initialHistoricalExpired =
    defaultIdentityMode === "bot" && !card.provisionAttemptId && !initialSafeUrl &&
    typeof card.createdAt === "number" && initialNow - card.createdAt >= MOBILE_FRESH_CARD_AUTO_INIT_WINDOW_MS;

  const [identityMode, setIdentityMode] = useState<ActiveFlowKind>(defaultIdentityMode);
  const [scopeMode, setScopeMode] = useState<ConnectorAuthScopesMode>(card.authScopesMode ?? "read_only");
  const [attemptId, setAttemptId] = useState<string | null>(() => (defaultIdentityMode === "bot" && !initialPrewarmExpired && card.provisionAttemptId ? card.provisionAttemptId : null));
  const [qrUrl, setQrUrl] = useState<string | null>(() => (defaultIdentityMode === "bot" && !initialPrewarmExpired ? initialSafeUrl : null));
  const [expiresAt, setExpiresAt] = useState<number | null>(() => (defaultIdentityMode === "bot" ? (card.qrExpiresAt ?? null) : null));
  const [phase, setPhase] = useState<InlineQrPhase>(() =>
    initialPrewarmExpired || initialHistoricalExpired ? "expired" : (defaultIdentityMode === "bot" && (initialSafeUrl || card.provisionAttemptId)) ? "pending" : "idle",
  );
  const [statusText, setStatusText] = useState<string>(() =>
    initialPrewarmExpired || initialHistoricalExpired ? "授权链接已过期，点击刷新即可重新授权" : (defaultIdentityMode === "bot" && initialSafeUrl) ? "等待确认…" : copy.scanHint,
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(initialNow);
  const [loadedQrComp, setLoadedQrComp] = useState<MobileQrRendererComponent | null>(() => QrComponent ?? null);

  const flowSeqRef = useRef(0); const mountedRef = useRef(true); const connectedDoneRef = useRef(false);
  const pollInFlightRef = useRef(false); const userOAuthAutoStartedRef = useRef(false);
  const qrUrlRef = useRef<string | null>(qrUrl); qrUrlRef.current = qrUrl;
  const unmountAbortRef = useRef<AbortController>(new AbortController());
  const syncedPrewarmIdRef = useRef<string | null>(card.provisionAttemptId ?? null);
  const activeAttemptRef = useRef<{ id: string; kind: ActiveFlowKind } | null>(
    defaultIdentityMode === "bot" && !initialPrewarmExpired && card.provisionAttemptId ? { id: card.provisionAttemptId, kind: "bot" } : null,
  );

  const hasBotReady = botConnected || Boolean(card.connectorId);
  const showTwoStepGuide = platform === "feishu" && identityMode === "user_oauth" && !hasBotReady;
  const isWechat = platform === "wechat";

  const cancelActive = useCallback(() => {
    const cur = activeAttemptRef.current;
    activeAttemptRef.current = null;
    if (!cur || connectedDoneRef.current) return;
    if (cur.kind === "user_oauth") void cancelMobileInlineFeishuUserOAuth(cur.id, apiOptions);
    else void cancelMobileInlineSocialQrProvision(cur.id, apiOptions);
  }, [apiOptions]);

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    unmountAbortRef.current = ctrl;
    return () => { mountedRef.current = false; ctrl.abort(); cancelActive(); };
  }, [cancelActive, card.setupId]);

  useEffect(() => {
    if (QrComponent || loadedQrComp || !qrUrl) return;
    let alive = true;
    void import("react-native-qrcode-svg").then((mod) => {
      const comp = (mod.default ?? mod) as MobileQrRendererComponent;
      if (alive && typeof comp === "function") setLoadedQrComp(() => comp);
    }).catch(() => {});
    return () => { alive = false; };
  }, [QrComponent, loadedQrComp, qrUrl]);

  useEffect(() => {
    if (identityMode !== "bot" || !card.provisionAttemptId || card.provisionAttemptId === syncedPrewarmIdRef.current) return;
    const safeUrl = sanitizeConnectorQrUrl(card.qrUrl, platform);
    if (!safeUrl || (card.qrExpiresAt && Date.now() >= card.qrExpiresAt)) return;
    syncedPrewarmIdRef.current = card.provisionAttemptId;
    setAttemptId(card.provisionAttemptId); setQrUrl(safeUrl);
    if (card.qrExpiresAt) setExpiresAt(card.qrExpiresAt);
    activeAttemptRef.current = { id: card.provisionAttemptId, kind: "bot" };
    setPhase((prev) => (prev === "idle" || prev === "starting" ? "pending" : prev));
    setStatusText("等待确认…"); setErrorText(null);
  }, [card.provisionAttemptId, card.qrExpiresAt, card.qrUrl, identityMode, platform]);

  const safeOpenUrl = useCallback(async (url: string) => {
    const verified = sanitizeConnectorQrUrl(url, platform);
    if (!verified) { setErrorText("授权链接未通过官方安全域名校验，已拦截"); return; }
    try { await (onOpenExternalUrl ?? openMobileUrl)(verified); }
    catch { if (mountedRef.current) setErrorText("无法自动打开应用，请直接扫描二维码"); }
  }, [onOpenExternalUrl, platform]);

  const startAuthorization = useCallback(async (kind: ActiveFlowKind, nextScope: ConnectorAuthScopesMode, openImmediately: boolean) => {
    cancelActive();
    const seq = (flowSeqRef.current += 1);
    const reqOpts: MobileConnectorClientOptions = { ...apiOptions, signal: unmountAbortRef.current.signal };
    setPhase("starting"); setErrorText(null);
    setStatusText(kind === "user_oauth" ? "正在生成飞书个人授权链接…" : `正在准备${copy.name}授权链接…`);
    try {
      const raw = kind === "user_oauth"
        ? await startMobileInlineFeishuUserOAuth({ ...(card.connectorId ? { connectorId: card.connectorId } : {}), permissionMode: nextScope }, reqOpts)
        : await startMobileInlineSocialQrProvision(platform, reqOpts);
      if (!mountedRef.current || flowSeqRef.current !== seq) {
        if (kind === "user_oauth") void cancelMobileInlineFeishuUserOAuth(raw.id, apiOptions);
        else void cancelMobileInlineSocialQrProvision(raw.id, apiOptions);
        return;
      }
      const parsed = parseMobileInlineQrAttempt(raw, platform, copy.name);
      if (parsed.status === "failed" || parsed.untrustedUrlBlocked) {
        setPhase("failed"); setQrUrl(null); setAttemptId(null);
        setErrorText(parsed.untrustedUrlBlocked ? "授权链接未通过官方安全域名校验，已拦截" : (parsed.error || parsed.statusText || `暂无法生成${copy.name}授权链接`));
        return;
      }
      activeAttemptRef.current = { id: parsed.id, kind };
      setAttemptId(parsed.id); setQrUrl(parsed.safeUrl ?? null); setExpiresAt(parsed.expiresAt);
      setPhase("pending"); setStatusText(parsed.statusText || "等待确认…");
      if (openImmediately && parsed.safeUrl && !isWechat) await safeOpenUrl(parsed.safeUrl);
    } catch (err) {
      if (!mountedRef.current || flowSeqRef.current !== seq) return;
      setPhase("failed");
      setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "生成授权链接失败，请重试");
    }
  }, [apiOptions, cancelActive, card.connectorId, copy.name, isWechat, platform, safeOpenUrl]);

  useEffect(() => {
    if (defaultIdentityMode === "user_oauth") {
      if (!hasBotReady || userOAuthAutoStartedRef.current) return;
      userOAuthAutoStartedRef.current = true;
      void startAuthorization("user_oauth", scopeMode, false);
      return;
    }
    if (card.status !== "pending" || initialPrewarmExpired || initialHistoricalExpired) return;
    if (initialSafeUrl || card.provisionAttemptId || !claimMobileInlineQrAutoInit(card.setupId)) return;
    void startAuthorization("bot", scopeMode, false);
  }, [card.provisionAttemptId, card.setupId, card.status, defaultIdentityMode, hasBotReady, initialHistoricalExpired, initialPrewarmExpired, initialSafeUrl, scopeMode, startAuthorization]);

  useEffect(() => {
    if (!expiresAt || (phase !== "pending" && phase !== "scanned")) return;
    const id = setInterval(() => {
      const now = Date.now(); setNowMs(now);
      if (now >= expiresAt) { setPhase("expired"); setStatusText("授权链接已过期，点击刷新即可重新授权"); setQrUrl(null); activeAttemptRef.current = null; }
    }, MOBILE_QR_COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [expiresAt, phase]);

  useEffect(() => {
    if (!attemptId || (phase !== "pending" && phase !== "scanned" && phase !== "saving")) return;
    let alive = true;
    const kind = activeAttemptRef.current?.kind ?? identityMode;
    const runPoll = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      const reqOpts: MobileConnectorClientOptions = { ...apiOptions, signal: unmountAbortRef.current.signal };
      try {
        const raw = kind === "user_oauth" ? await pollMobileInlineFeishuUserOAuth(attemptId, reqOpts) : await pollMobileInlineSocialQrProvision(attemptId, reqOpts);
        if (!alive || activeAttemptRef.current?.id !== attemptId) return;
        const parsed = parseMobileInlineQrAttempt(raw, platform, copy.name);
        if (parsed.untrustedUrlBlocked) { activeAttemptRef.current = null; setPhase("failed"); setQrUrl(null); setErrorText("授权链接未通过官方安全域名校验，已拦截"); return; }
        if (parsed.safeUrl && !qrUrlRef.current) setQrUrl(parsed.safeUrl);
        if (parsed.expiresAt) setExpiresAt(parsed.expiresAt);
        if (parsed.status === "connected") {
          connectedDoneRef.current = true; activeAttemptRef.current = null;
          onConnected({ connectorId: parsed.connectorId, label: parsed.label, ...(parsed.accountHint ? { accountHint: parsed.accountHint } : {}), flowKind: kind });
          return;
        }
        if (parsed.status === "scanned") { setPhase("scanned"); setStatusText(parsed.statusText || "已扫码，正在等待确认…"); }
        else if (parsed.status === "saving") { setPhase("saving"); setStatusText(parsed.statusText || "已确认，正在自动接入…"); }
        else if (parsed.status === "expired") { activeAttemptRef.current = null; setPhase("expired"); setQrUrl(null); setStatusText("授权链接已过期"); }
        else if (parsed.status === "cancelled") { activeAttemptRef.current = null; setPhase("cancelled"); setQrUrl(null); setStatusText("已取消授权"); }
        else if (parsed.status === "failed") { activeAttemptRef.current = null; setPhase("failed"); setErrorText(parsed.error || parsed.statusText || "授权失败，请重试"); }
        else if (parsed.statusText) setStatusText(parsed.statusText);
      } catch (err) {
        if (!alive || unmountAbortRef.current.signal.aborted) return;
        if (isMobileConnectorHttpNotFound(err)) { activeAttemptRef.current = null; setAttemptId(null); setQrUrl(null); setPhase("expired"); setStatusText("授权链接已过期，点击刷新即可重新授权"); }
      } finally { pollInFlightRef.current = false; }
    };
    const timer = setInterval(() => { void runPoll(); }, pollIntervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [apiOptions, attemptId, copy.name, identityMode, onConnected, phase, platform, pollIntervalMs]);

  const handlePrimaryPress = useCallback(() => {
    if (isWechat) { void startAuthorization("bot", scopeMode, false); return; }
    if (qrUrl && (phase === "pending" || phase === "scanned")) { void safeOpenUrl(qrUrl); return; }
    void startAuthorization(identityMode, scopeMode, true);
  }, [identityMode, isWechat, phase, qrUrl, safeOpenUrl, scopeMode, startAuthorization]);

  const QrView = QrComponent ?? loadedQrComp;
  const remainingMs = expiresAt ? Math.max(0, expiresAt - nowMs) : null;
  const primaryLabel = phase === "expired" ? "刷新授权链接" : identityMode === "user_oauth" ? "前往飞书一键个人授权" : copy.primaryCta;
  const pillStyle = (active: boolean) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: active ? p.accentContainer : p.surface2, borderWidth: 1, borderColor: active ? p.primary : p.divider });

  return (
    <View testID="mobile-connector-inline-qr-panel" style={{ gap: space.sm }}>
      {platform === "feishu" ? (
        <View style={{ gap: 6 }}>
          {card.supportsUserOAuth && defaultIdentityMode !== "user_oauth" ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {([["bot", "机器人接入"], ["user_oauth", "个人身份授权"]] as const).map(([val, lbl]) => (
                <Pressable key={val} testID={`mobile-connector-feishu-identity-${val === "bot" ? "bot" : "user"}`} accessibilityRole="button" onPress={() => { if (identityMode !== val) { setIdentityMode(val); setErrorText(null); if (val === "user_oauth" && !hasBotReady) return; if (val === "bot" && qrUrlRef.current && activeAttemptRef.current?.kind === "bot") return; void startAuthorization(val, scopeMode, false); } }} style={pillStyle(identityMode === val)}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: identityMode === val ? p.accentText : p.muted }}>{lbl}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {identityMode === "user_oauth" ? (
            <View testID="mobile-connector-feishu-scope-switch" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {([["read_only", "只读"], ["read_write", "读写（发送前确认）"]] as const).map(([val, lbl]) => (
                <Pressable key={val} testID={`mobile-connector-feishu-scope-${val}`} accessibilityRole="button" onPress={() => { setScopeMode(val); if (hasBotReady) void startAuthorization("user_oauth", val, false); }} style={pillStyle(scopeMode === val)}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: scopeMode === val ? p.accentText : p.muted }}>{lbl}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          <Text testID="mobile-connector-feishu-boundary-note" style={{ fontFamily: fonts.body, fontSize: 11.5, lineHeight: 16, color: p.muted }}>
            {identityMode === "user_oauth"
              ? scopeMode === "read_write" ? "个人读写授权：可查本人消息与日程，向同事或群聊发消息前须经你确认。" : "个人只读授权：仅查本人飞书消息、日程与文档，绝不代发消息。"
              : "机器人身份：仅收发发给助理的私聊与群聊，不会读取你的其他会话。"}
          </Text>
        </View>
      ) : null}
      {showTwoStepGuide ? (
        <View testID="mobile-connector-feishu-two-step-guide" style={{ padding: space.sm + 2, borderRadius: radius.sm, backgroundColor: p.accentContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.primary, gap: space.sm }}>
          <Text style={{ fontFamily: fonts.body, fontSize: 12, lineHeight: 18, color: p.ink }}>两步完成：1. 先一键接入飞书机器人；2. 接入成功后，卡片内会立即出现「开启个人身份授权」入口。</Text>
          <Pressable testID="mobile-connector-feishu-back-to-bot" accessibilityRole="button" onPress={() => setIdentityMode("bot")} style={{ alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.md, backgroundColor: p.primary }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.onPrimary }}>先完成第 1 步：一键接入飞书</Text>
          </Pressable>
        </View>
      ) : (
        <View style={{ padding: space.sm + 2, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, gap: space.sm }}>
          {isWechat && qrUrl && (phase === "pending" || phase === "scanned") ? (
            <View testID="mobile-connector-inline-qr-wechat-hint" style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: 4 }}>
              <MaterialCommunityIcons name="qrcode-scan" size={16} color={p.ink} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>用手机微信扫一扫确认</Text>
            </View>
          ) : (
            <Pressable testID="mobile-connector-inline-qr-primary" accessibilityRole="button" disabled={phase === "starting" || phase === "saving"} onPress={handlePrimaryPress} style={{ minHeight: 42, paddingHorizontal: 16, borderRadius: radius.md, backgroundColor: p.primary, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, opacity: phase === "starting" || phase === "saving" ? 0.65 : 1 }}>
              <MaterialCommunityIcons name={phase === "expired" ? "refresh" : isWechat ? "qrcode-scan" : "open-in-new"} size={16} color={p.onPrimary} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.onPrimary }}>{primaryLabel}</Text>
            </Pressable>
          )}
          {qrUrl ? (
            <View testID="mobile-connector-inline-qr-plate" accessibilityLabel={`${copy.name}授权二维码`} style={{ alignSelf: "center", padding: 10, borderRadius: radius.sm, backgroundColor: "#FFFFFF", borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, alignItems: "center", gap: 4 }}>
              {QrView ? <QrView value={qrUrl} size={156} color="#2B2236" backgroundColor="#FFFFFF" /> : <Text testID="mobile-connector-inline-qr-url-ready" style={{ fontFamily: fonts.mono, fontSize: 11, color: "#2B2236" }}>{copy.name}授权二维码就绪</Text>}
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: "#3F3F46" }}>手机{copy.name}扫一扫</Text>
            </View>
          ) : null}
          <View testID="mobile-connector-inline-qr-status" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted, flex: 1 }}>{statusText}</Text>
            {remainingMs !== null && (phase === "pending" || phase === "scanned") ? <Text testID="mobile-connector-inline-qr-countdown" style={{ fontFamily: fonts.mono, fontSize: 11, color: p.ink }}>剩余 {formatMobileQrCountdown(remainingMs)}</Text> : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Pressable testID="mobile-connector-inline-qr-refresh" accessibilityRole="button" disabled={phase === "starting" || phase === "saving"} onPress={() => void startAuthorization(identityMode, scopeMode, false)} style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: radius.sm, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>刷新授权链接</Text>
            </Pressable>
            {attemptId && (phase === "pending" || phase === "scanned") ? (
              <Pressable testID="mobile-connector-inline-qr-cancel" accessibilityRole="button" onPress={() => { cancelActive(); setAttemptId(null); setQrUrl(null); setPhase("cancelled"); setStatusText("已取消本次授权"); }} style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: radius.sm }}>
                <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>取消</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      )}
      {errorText ? (
        <View testID="mobile-connector-inline-qr-error" style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, padding: space.sm, borderRadius: radius.sm, backgroundColor: p.errorContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.errorBorder }}>
          <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.error} />
          <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12, color: p.error }}>{errorText}</Text>
        </View>
      ) : null}
    </View>
  );
});
