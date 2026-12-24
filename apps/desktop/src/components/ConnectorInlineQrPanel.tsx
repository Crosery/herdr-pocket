/**
 * Scan-first instant-authorization inline QR panel for all 5 IM platforms
 * (`feishu`, `wecom`, `dingtalk`, `qq`, `wechat`) plus Feishu personal OAuth mode.
 * Renders a synchronous real scannable SVG QR code and 1-click primary CTA on frame 0.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, ExternalLink, Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { ConnectorAuthScopesMode, ConnectorSetupCardPayload, SocialQrPlatform } from "@herdr-pocket/protocol";
import { openExternalUrl } from "../lib/bridge";
import {
  FRESH_CARD_AUTO_INIT_WINDOW_MS,
  IM_QR_COPY,
  QR_COUNTDOWN_TICK_MS,
  QR_POLL_INTERVAL_MS,
  QR_QUIET_ZONE_MODULES,
  buildQrSvgData,
  cancelInlineFeishuUserOAuth,
  cancelInlineSocialQrProvision,
  claimInlineQrAutoInit,
  formatQrCountdown,
  pollInlineFeishuUserOAuth,
  pollInlineSocialQrProvision,
  resetInlineQrAutoInitGuard,
  startInlineFeishuUserOAuth,
  startInlineSocialQrProvision,
  type ConnectorClientOptions,
} from "../lib/connectorSetupClient";
import { PocketButton } from "./PocketUI";

export { resetInlineQrAutoInitGuard };

export interface ConnectorInlineQrPanelProps {
  card: ConnectorSetupCardPayload;
  platform: SocialQrPlatform;
  apiOptions?: ConnectorClientOptions;
  pollIntervalMs?: number;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
  onConnected: (info: { connectorId?: string; label?: string; accountHint?: string }) => void;
}

type ActiveFlowKind = "bot" | "user_oauth";
type InlineQrPhase = "idle" | "starting" | "pending" | "scanned" | "saving" | "expired" | "failed" | "cancelled";

export const ConnectorInlineQrPanel = memo(function ConnectorInlineQrPanel({
  card,
  platform,
  apiOptions,
  pollIntervalMs = QR_POLL_INTERVAL_MS,
  onOpenExternalUrl,
  onConnected,
}: ConnectorInlineQrPanelProps) {
  const copy = IM_QR_COPY[platform];
  const initialNow = Date.now();
  const initialPrewarmExpired = Boolean(card.qrExpiresAt && initialNow >= card.qrExpiresAt);
  const initialHistoricalExpired =
    !card.provisionAttemptId && !card.qrUrl && typeof card.createdAt === "number" && initialNow - card.createdAt >= FRESH_CARD_AUTO_INIT_WINDOW_MS;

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
    if (cur.kind === "user_oauth") void cancelInlineFeishuUserOAuth(cur.id, apiOptions);
    else void cancelInlineSocialQrProvision(cur.id, apiOptions);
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
            ? await startInlineFeishuUserOAuth({ ...(card.connectorId ? { connectorId: card.connectorId } : {}), permissionMode: nextScope }, apiOptions)
            : await startInlineSocialQrProvision(platform, apiOptions);
        if (!mountedRef.current || flowSeqRef.current !== seq) {
          if (kind === "user_oauth") void cancelInlineFeishuUserOAuth(res.id, apiOptions);
          else void cancelInlineSocialQrProvision(res.id, apiOptions);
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
        if (openImmediately && nextUrl) await (onOpenExternalUrl ?? openExternalUrl)(nextUrl);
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
    if (card.qrUrl || card.provisionAttemptId || !claimInlineQrAutoInit(card.setupId)) return;
    void startAuthorization("bot", scopeMode, false);
  }, [card.provisionAttemptId, card.qrUrl, card.setupId, card.status, initialHistoricalExpired, initialPrewarmExpired, scopeMode, startAuthorization]);

  useEffect(() => {
    if (!expiresAt || (phase !== "pending" && phase !== "scanned")) return;
    const id = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresAt) {
        setPhase("expired");
        setStatusText("授权链接已过期，点击刷新即可重新授权");
        setQrUrl(null);
        activeAttemptRef.current = null;
      }
    }, QR_COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [expiresAt, phase]);

  useEffect(() => {
    if (!attemptId || (phase !== "pending" && phase !== "scanned" && phase !== "saving")) return;
    let alive = true;
    const kind = activeAttemptRef.current?.kind ?? identityMode;
    const runPoll = async () => {
      try {
        const next =
          kind === "user_oauth"
            ? await pollInlineFeishuUserOAuth(attemptId, apiOptions)
            : await pollInlineSocialQrProvision(attemptId, apiOptions);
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
      } catch { /* transient poll failure; retry on next tick or wait for WS connector_ready */ }
    };
    const timer = setInterval(() => { void runPoll(); }, pollIntervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [apiOptions, attemptId, copy.name, identityMode, onConnected, phase, pollIntervalMs, qrUrl]);

  const handlePrimaryAction = useCallback(() => {
    if (qrUrl && (phase === "pending" || phase === "scanned")) {
      void (onOpenExternalUrl ?? openExternalUrl)(qrUrl);
      return;
    }
    void startAuthorization(identityMode, scopeMode, true);
  }, [identityMode, onOpenExternalUrl, phase, qrUrl, scopeMode, startAuthorization]);

  const handleSwitchIdentity = useCallback((nextMode: ActiveFlowKind) => {
    if (nextMode === identityMode) return;
    setIdentityMode(nextMode);
    setErrorText(null);
    void startAuthorization(nextMode, scopeMode, false);
  }, [identityMode, scopeMode, startAuthorization]);

  const handleSwitchScope = useCallback((nextScope: ConnectorAuthScopesMode) => {
    setScopeMode(nextScope);
    if (identityMode === "user_oauth") void startAuthorization("user_oauth", nextScope, false);
  }, [identityMode, startAuthorization]);

  const qrSvgData = useMemo(() => (qrUrl ? buildQrSvgData(qrUrl) : null), [qrUrl]);
  const remainingMs = expiresAt ? Math.max(0, expiresAt - nowMs) : null;
  const primaryLabel = phase === "expired" ? "刷新授权链接" : identityMode === "user_oauth" ? "前往飞书一键个人授权" : copy.primaryCta;

  return (
    <div className="csc-qr-panel" data-testid="connector-inline-qr-panel" data-qr-phase={phase}>
      {platform === "feishu" ? (
        <div className="csc-feishu-controls">
          {card.supportsUserOAuth ? (
            <div className="csc-seg-row" role="group" aria-label="飞书授权身份">
              <button type="button" className={`csc-seg-btn${identityMode === "bot" ? " is-active" : ""}`} data-testid="connector-feishu-identity-bot" aria-pressed={identityMode === "bot"} onClick={() => handleSwitchIdentity("bot")}>
                机器人接入
              </button>
              <button type="button" className={`csc-seg-btn${identityMode === "user_oauth" ? " is-active" : ""}`} data-testid="connector-feishu-identity-user" aria-pressed={identityMode === "user_oauth"} onClick={() => handleSwitchIdentity("user_oauth")}>
                个人身份授权
              </button>
            </div>
          ) : null}
          <div className="csc-seg-row" role="group" aria-label="飞书权限边界" data-testid="connector-feishu-scope-switch">
            <button type="button" className={`csc-seg-btn${scopeMode === "read_only" ? " is-active" : ""}`} data-testid="connector-feishu-scope-read_only" aria-pressed={scopeMode === "read_only"} onClick={() => handleSwitchScope("read_only")}>
              只读
            </button>
            <button type="button" className={`csc-seg-btn${scopeMode === "read_write" ? " is-active" : ""}`} data-testid="connector-feishu-scope-read_write" aria-pressed={scopeMode === "read_write"} onClick={() => handleSwitchScope("read_write")}>
              读写（发送前确认）
            </button>
          </div>
          <div className="csc-boundary-note">
            <ShieldCheck size={13} aria-hidden="true" />
            <span>
              {identityMode === "user_oauth"
                ? scopeMode === "read_write"
                  ? "个人身份读写授权：查询会话/日程/文档，向同事或群聊发消息前必须经本人确认。"
                  : "个人身份仅只读授权：仅查询本人会话、日程与文档，不会代发任何消息。"
                : "机器人身份：一键授权即可双向收发，发送外部消息前始终遵守安全确认边界。"}
            </span>
          </div>
        </div>
      ) : null}

      <div className="csc-qr-stage">
        <div className="csc-qr-cta-col">
          <PocketButton type="button" variant="primary" size="md" disabled={phase === "starting" || phase === "saving"} data-testid="connector-inline-qr-primary" onClick={handlePrimaryAction}>
            {phase === "starting" || phase === "saving" ? <Loader2 size={14} className="csc-spin" aria-hidden="true" /> : phase === "expired" ? <RefreshCw size={14} aria-hidden="true" /> : <ExternalLink size={14} aria-hidden="true" />}
            <span>{primaryLabel}</span>
          </PocketButton>
          <div className="csc-qr-status-row" data-testid="connector-inline-qr-status">
            {phase === "saving" ? <CheckCircle2 size={13} aria-hidden="true" /> : phase === "starting" ? <Loader2 size={13} className="csc-spin" aria-hidden="true" /> : null}
            <span>{statusText}</span>
            {remainingMs !== null && (phase === "pending" || phase === "scanned") ? (
              <span className="csc-qr-countdown mono" data-testid="connector-inline-qr-countdown">剩余 {formatQrCountdown(remainingMs)}</span>
            ) : null}
          </div>
          <div className="csc-qr-sub-actions">
            <PocketButton type="button" variant="ghost" size="sm" disabled={phase === "starting" || phase === "saving"} data-testid="connector-inline-qr-refresh" onClick={() => void startAuthorization(identityMode, scopeMode, false)}>
              <RefreshCw size={12} aria-hidden="true" />
              <span>刷新授权链接</span>
            </PocketButton>
            {attemptId && (phase === "pending" || phase === "scanned") ? (
              <PocketButton type="button" variant="ghost" size="sm" data-testid="connector-inline-qr-cancel" onClick={() => { cancelActive(); setAttemptId(null); setQrUrl(null); setPhase("cancelled"); setStatusText("已取消本次授权，可随时重新发起"); }}>
                <X size={12} aria-hidden="true" />
                <span>取消</span>
              </PocketButton>
            ) : null}
          </div>
        </div>

        {qrSvgData && qrUrl ? (
          <div className="csc-qr-plate" data-testid="connector-inline-qr-plate">
            <svg
              className="csc-qr-svg"
              data-testid="connector-inline-qr-svg"
              data-qr-url={qrUrl}
              viewBox={`${-QR_QUIET_ZONE_MODULES} ${-QR_QUIET_ZONE_MODULES} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2}`}
              role="img"
              aria-label={`${copy.name}授权二维码`}
              shapeRendering="crispEdges"
            >
              <rect x={-QR_QUIET_ZONE_MODULES} y={-QR_QUIET_ZONE_MODULES} width={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} height={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} fill="#FFFFFF" />
              <path d={qrSvgData.path} fill="#2B2236" />
            </svg>
            <span className="csc-qr-caption">手机{copy.name}扫一扫</span>
          </div>
        ) : null}
      </div>

      {errorText ? (
        <div className="csc-error-bar" role="alert" data-testid="connector-inline-qr-error">
          <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
          <span>{errorText}</span>
        </div>
      ) : null}
    </div>
  );
});
