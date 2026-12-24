/**
 * Mobile scan-first instant-authorization inline QR panel for all 5 IM platforms
 * (`feishu`, `wecom`, `dingtalk`, `qq`, `wechat`) plus Feishu personal OAuth mode.
 * First frame shows 1-click primary authorization CTA + scannable QR code with 0 manual inputs.
 */
import { memo, useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import * as RN from "react-native";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { ConnectorAuthScopesMode, ConnectorSetupCardPayload, SocialQrPlatform } from "@herdr-pocket/protocol";
import {
  MOBILE_FRESH_CARD_AUTO_INIT_WINDOW_MS,
  MOBILE_IM_QR_COPY,
  MOBILE_QR_COUNTDOWN_TICK_MS,
  MOBILE_QR_POLL_INTERVAL_MS,
  cancelMobileInlineFeishuUserOAuth,
  cancelMobileInlineSocialQrProvision,
  claimMobileInlineQrAutoInit,
  formatMobileQrCountdown,
  pollMobileInlineFeishuUserOAuth,
  pollMobileInlineSocialQrProvision,
  resetMobileInlineQrAutoInitGuard,
  startMobileInlineFeishuUserOAuth,
  startMobileInlineSocialQrProvision,
  type MobileConnectorClientOptions,
} from "../lib/connectorSetupClient";
import { fonts, radius, space, type Palette } from "../theme/tokens";

export { resetMobileInlineQrAutoInitGuard };

export type MobileQrRendererComponent = ComponentType<{ value?: string; size?: number; color?: string; backgroundColor?: string }>;

export interface MobileConnectorInlineQrPanelProps {
  card: ConnectorSetupCardPayload;
  platform: SocialQrPlatform;
  palette: Palette;
  apiOptions?: MobileConnectorClientOptions;
  pollIntervalMs?: number;
  QrComponent?: MobileQrRendererComponent;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
  onConnected: (info: { connectorId?: string; label?: string; accountHint?: string }) => void;
}

type ActiveFlowKind = "bot" | "user_oauth";
type InlineQrPhase = "idle" | "starting" | "pending" | "scanned" | "saving" | "expired" | "failed" | "cancelled";

async function openMobileUrl(url: string): Promise<void> {
  const linking = (RN as unknown as { Linking?: { openURL?: (u: string) => Promise<unknown> } }).Linking;
  if (linking?.openURL) await linking.openURL(url);
}

export const MobileConnectorInlineQrPanel = memo(function MobileConnectorInlineQrPanel({
  card,
  platform,
  palette: p,
  apiOptions,
  pollIntervalMs = MOBILE_QR_POLL_INTERVAL_MS,
  QrComponent,
  onOpenExternalUrl,
  onConnected,
}: MobileConnectorInlineQrPanelProps) {
  const copy = MOBILE_IM_QR_COPY[platform];
  const initialNow = Date.now();
  const initialPrewarmExpired = Boolean(card.qrExpiresAt && initialNow >= card.qrExpiresAt);
  const initialHistoricalExpired =
    !card.provisionAttemptId && !card.qrUrl && typeof card.createdAt === "number" && initialNow - card.createdAt >= MOBILE_FRESH_CARD_AUTO_INIT_WINDOW_MS;

  const [identityMode, setIdentityMode] = useState<ActiveFlowKind>("bot");
  const [scopeMode, setScopeMode] = useState<ConnectorAuthScopesMode>(card.authScopesMode ?? "read_only");
  const [attemptId, setAttemptId] = useState<string | null>(() => (!initialPrewarmExpired && card.provisionAttemptId ? card.provisionAttemptId : null));
  const [qrUrl, setQrUrl] = useState<string | null>(() => (!initialPrewarmExpired && card.qrUrl ? card.qrUrl : null));
  const [expiresAt, setExpiresAt] = useState<number | null>(() => (card.qrExpiresAt ?? null));
  const [phase, setPhase] = useState<InlineQrPhase>(() =>
    initialPrewarmExpired || initialHistoricalExpired ? "expired" : card.qrUrl || card.provisionAttemptId ? "pending" : "idle",
  );
  const [statusText, setStatusText] = useState<string>(() =>
    initialPrewarmExpired || initialHistoricalExpired ? "授权链接已过期，点击刷新即可重新授权" : card.qrUrl ? "等待确认…" : copy.scanHint,
  );
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(initialNow);
  const [loadedQrComp, setLoadedQrComp] = useState<MobileQrRendererComponent | null>(() => QrComponent ?? null);

  const flowSeqRef = useRef(0);
  const activeAttemptRef = useRef<{ id: string; kind: ActiveFlowKind } | null>(
    !initialPrewarmExpired && card.provisionAttemptId ? { id: card.provisionAttemptId, kind: "bot" } : null,
  );
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (QrComponent || loadedQrComp || !qrUrl) return;
    let alive = true;
    void import("react-native-qrcode-svg")
      .then((mod) => {
        const comp = (mod.default ?? mod) as MobileQrRendererComponent;
        if (alive && typeof comp === "function") setLoadedQrComp(() => comp);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [QrComponent, loadedQrComp, qrUrl]);

  useEffect(() => {
    if (identityMode !== "bot" || !card.qrUrl || !card.provisionAttemptId) return;
    if (card.qrExpiresAt && Date.now() >= card.qrExpiresAt) return;
    if (attemptId && attemptId !== card.provisionAttemptId) return;
    setAttemptId(card.provisionAttemptId);
    setQrUrl(card.qrUrl);
    if (card.qrExpiresAt) setExpiresAt(card.qrExpiresAt);
    activeAttemptRef.current = { id: card.provisionAttemptId, kind: "bot" };
    setPhase((prev) => (prev === "idle" || prev === "starting" ? "pending" : prev));
    setStatusText("等待确认…");
    setErrorText(null);
  }, [attemptId, card.provisionAttemptId, card.qrExpiresAt, card.qrUrl, identityMode]);

  const cancelActive = useCallback(() => {
    const cur = activeAttemptRef.current;
    activeAttemptRef.current = null;
    if (!cur) return;
    if (cur.kind === "user_oauth") void cancelMobileInlineFeishuUserOAuth(cur.id, apiOptions);
    else void cancelMobileInlineSocialQrProvision(cur.id, apiOptions);
  }, [apiOptions]);

  const startAuthorization = useCallback(
    async (kind: ActiveFlowKind, nextScope: ConnectorAuthScopesMode, openImmediately: boolean) => {
      cancelActive();
      const seq = (flowSeqRef.current += 1);
      setPhase("starting");
      setErrorText(null);
      setStatusText(kind === "user_oauth" ? "正在生成飞书个人授权链接…" : `正在准备${copy.name}授权链接…`);
      try {
        const res =
          kind === "user_oauth"
            ? await startMobileInlineFeishuUserOAuth({ ...(card.connectorId ? { connectorId: card.connectorId } : {}), permissionMode: nextScope }, apiOptions)
            : await startMobileInlineSocialQrProvision(platform, apiOptions);
        if (!mountedRef.current || flowSeqRef.current !== seq) {
          if (kind === "user_oauth") void cancelMobileInlineFeishuUserOAuth(res.id, apiOptions);
          else void cancelMobileInlineSocialQrProvision(res.id, apiOptions);
          return;
        }
        const nextUrl = "platform" in res ? res.qrUrl : res.verificationUrl;
        if (res.status === "failed") {
          setPhase("failed");
          setErrorText(res.error || res.statusText || `暂无法生成${copy.name}授权链接`);
          setQrUrl(null);
          setAttemptId(null);
          return;
        }
        activeAttemptRef.current = { id: res.id, kind };
        setAttemptId(res.id);
        setQrUrl(nextUrl ?? null);
        setExpiresAt(res.expiresAt);
        setPhase("pending");
        setStatusText(res.statusText || "等待确认…");
        if (openImmediately && nextUrl) await (onOpenExternalUrl ?? openMobileUrl)(nextUrl);
      } catch (err) {
        if (!mountedRef.current || flowSeqRef.current !== seq) return;
        setPhase("failed");
        setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "生成授权链接失败，请重试");
      }
    },
    [apiOptions, cancelActive, card.connectorId, copy.name, onOpenExternalUrl, platform],
  );

  useEffect(() => {
    if (card.status !== "pending" || initialPrewarmExpired || initialHistoricalExpired) return;
    if (card.qrUrl || card.provisionAttemptId || !claimMobileInlineQrAutoInit(card.setupId)) return;
    void startAuthorization("bot", scopeMode, false);
  }, [card.provisionAttemptId, card.qrUrl, card.setupId, card.status, initialHistoricalExpired, initialPrewarmExpired, scopeMode, startAuthorization]);

  useEffect(() => {
    if (!expiresAt || (phase !== "pending" && phase !== "scanned")) return;
    const id = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresAt) { setPhase("expired"); setStatusText("授权链接已过期，点击刷新即可重新授权"); setQrUrl(null); activeAttemptRef.current = null; }
    }, MOBILE_QR_COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [expiresAt, phase]);

  useEffect(() => {
    if (!attemptId || (phase !== "pending" && phase !== "scanned" && phase !== "saving")) return;
    let alive = true;
    const kind = activeAttemptRef.current?.kind ?? identityMode;
    const runPoll = async () => {
      try {
        const next = kind === "user_oauth" ? await pollMobileInlineFeishuUserOAuth(attemptId, apiOptions) : await pollMobileInlineSocialQrProvision(attemptId, apiOptions);
        if (!alive || activeAttemptRef.current?.id !== attemptId) return;
        const nextUrl = "platform" in next ? next.qrUrl : next.verificationUrl;
        if (nextUrl && !qrUrl) setQrUrl(nextUrl);
        if (next.expiresAt) setExpiresAt(next.expiresAt);
        if (next.status === "connected") {
          activeAttemptRef.current = null;
          const label = "region" in next ? (next.region === "lark" ? "Lark" : "飞书") : (next.connectorLabel || copy.name);
          const accountHint = "accountHint" in next ? next.accountHint : undefined;
          onConnected({ connectorId: next.connectorId, label, ...(accountHint ? { accountHint } : {}) });
          return;
        }
        if (next.status === "scanned") { setPhase("scanned"); setStatusText(next.statusText || "已扫码，正在等待确认…"); }
        else if (next.status === "saving") { setPhase("saving"); setStatusText(next.statusText || "已确认，正在自动接入…"); }
        else if (next.status === "expired") { activeAttemptRef.current = null; setPhase("expired"); setQrUrl(null); setStatusText("授权链接已过期"); }
        else if (next.status === "cancelled") { activeAttemptRef.current = null; setPhase("cancelled"); setQrUrl(null); setStatusText("已取消授权"); }
        else if (next.status === "failed") { activeAttemptRef.current = null; setPhase("failed"); setErrorText(next.error || next.statusText || "授权失败，请重试"); }
        else if (next.statusText) setStatusText(next.statusText);
      } catch { /* retry on next poll */ }
    };
    const timer = setInterval(() => { void runPoll(); }, pollIntervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [apiOptions, attemptId, copy.name, identityMode, onConnected, phase, pollIntervalMs, qrUrl]);

  const handlePrimaryPress = useCallback(() => {
    if (qrUrl && (phase === "pending" || phase === "scanned")) {
      void (onOpenExternalUrl ?? openMobileUrl)(qrUrl);
      return;
    }
    void startAuthorization(identityMode, scopeMode, true);
  }, [identityMode, onOpenExternalUrl, phase, qrUrl, scopeMode, startAuthorization]);

  const QrView = QrComponent ?? loadedQrComp;
  const remainingMs = expiresAt ? Math.max(0, expiresAt - nowMs) : null;
  const primaryLabel = phase === "expired" ? "刷新授权链接" : identityMode === "user_oauth" ? "前往飞书一键个人授权" : copy.primaryCta;

  return (
    <View testID="mobile-connector-inline-qr-panel" style={{ gap: space.sm }}>
      {platform === "feishu" ? (
        <View style={{ gap: 6 }}>
          {card.supportsUserOAuth ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {([["bot", "机器人接入"], ["user_oauth", "个人身份授权"]] as const).map(([val, lbl]) => {
                const active = identityMode === val;
                return (
                  <Pressable key={val} testID={`mobile-connector-feishu-identity-${val === "bot" ? "bot" : "user"}`} accessibilityRole="button" onPress={() => { if (!active) { setIdentityMode(val); void startAuthorization(val, scopeMode, false); } }} style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: active ? p.accentContainer : p.surface2, borderWidth: 1, borderColor: active ? p.primary : p.divider }}>
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: active ? p.accentText : p.muted }}>{lbl}</Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <View testID="mobile-connector-feishu-scope-switch" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {([["read_only", "只读"], ["read_write", "读写（发送前确认）"]] as const).map(([val, lbl]) => {
              const active = scopeMode === val;
              return (
                <Pressable key={val} testID={`mobile-connector-feishu-scope-${val}`} accessibilityRole="button" onPress={() => { setScopeMode(val); if (identityMode === "user_oauth") void startAuthorization("user_oauth", val, false); }} style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: active ? p.accentContainer : p.surface2, borderWidth: 1, borderColor: active ? p.primary : p.divider }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: active ? p.accentText : p.muted }}>{lbl}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      <View style={{ padding: space.sm + 2, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, gap: space.sm }}>
        <Pressable testID="mobile-connector-inline-qr-primary" accessibilityRole="button" disabled={phase === "starting" || phase === "saving"} onPress={handlePrimaryPress} style={{ minHeight: 42, paddingHorizontal: 16, borderRadius: radius.md, backgroundColor: p.primary, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, opacity: phase === "starting" || phase === "saving" ? 0.65 : 1 }}>
          <MaterialCommunityIcons name={phase === "expired" ? "refresh" : "open-in-new"} size={16} color={p.onPrimary} />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.onPrimary }}>{primaryLabel}</Text>
        </Pressable>

        {qrUrl ? (
          <View testID="mobile-connector-inline-qr-plate" accessibilityLabel={`${copy.name}授权二维码`} style={{ alignSelf: "center", padding: 10, borderRadius: radius.sm, backgroundColor: "#FFFFFF", borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, alignItems: "center", gap: 4 }}>
            {QrView ? <QrView value={qrUrl} size={156} color="#2B2236" backgroundColor="#FFFFFF" /> : <Text testID="mobile-connector-inline-qr-url-ready" style={{ fontFamily: fonts.mono, fontSize: 11, color: "#2B2236" }}>{copy.name}授权二维码就绪</Text>}
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: "#3F3F46" }}>手机{copy.name}扫一扫</Text>
          </View>
        ) : null}

        <View testID="mobile-connector-inline-qr-status" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted, flex: 1 }}>{statusText}</Text>
          {remainingMs !== null && (phase === "pending" || phase === "scanned") ? (
            <Text testID="mobile-connector-inline-qr-countdown" style={{ fontFamily: fonts.mono, fontSize: 11, color: p.ink }}>剩余 {formatMobileQrCountdown(remainingMs)}</Text>
          ) : null}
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

      {errorText ? (
        <View testID="mobile-connector-inline-qr-error" style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, padding: space.sm, borderRadius: radius.sm, backgroundColor: p.errorContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.errorBorder }}>
          <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.error} />
          <Text style={{ flex: 1, fontFamily: fonts.body, fontSize: 12, color: p.error }}>{errorText}</Text>
        </View>
      ) : null}
    </View>
  );
});
