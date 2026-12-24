/**
 * Scan-first instant-authorization inline QR panel for all 5 IM platforms
 * (`feishu`, `wecom`, `dingtalk`, `qq`, `wechat`) plus Feishu personal OAuth mode.
 * Renders a synchronous real scannable SVG QR code and 1-click primary CTA on frame 0.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, ExternalLink, Loader2, QrCode, RefreshCw, ShieldCheck, X } from "lucide-react";
import { sanitizeConnectorQrUrl, type ConnectorAuthScopesMode, type ConnectorSetupCardPayload, type SocialQrPlatform } from "@herdr-pocket/protocol";
import { openExternalUrl } from "../lib/bridge";
import {
  FRESH_CARD_AUTO_INIT_WINDOW_MS, IM_QR_COPY, QR_COUNTDOWN_TICK_MS, QR_POLL_INTERVAL_MS, QR_QUIET_ZONE_MODULES,
  buildQrSvgData, cancelInlineFeishuUserOAuth, cancelInlineSocialQrProvision, claimInlineQrAutoInit, formatQrCountdown,
  isConnectorHttpNotFound, isQrCreateLoaded, loadQrCreate, parseInlineQrAttempt, pollInlineFeishuUserOAuth,
  pollInlineSocialQrProvision, resetInlineQrAutoInitGuard, startInlineFeishuUserOAuth, startInlineSocialQrProvision,
  type ConnectorClientOptions,
} from "../lib/connectorSetupClient";
import { PocketButton } from "./PocketUI";

export { resetInlineQrAutoInitGuard };

export interface ConnectorInlineQrPanelProps {
  card: ConnectorSetupCardPayload;
  platform: SocialQrPlatform;
  botConnected?: boolean;
  defaultIdentityMode?: "bot" | "user_oauth";
  apiOptions?: ConnectorClientOptions;
  pollIntervalMs?: number;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
  onConnected: (info: { connectorId?: string; label?: string; accountHint?: string; flowKind: "bot" | "user_oauth" }) => void;
}

type ActiveFlowKind = "bot" | "user_oauth";
type InlineQrPhase = "idle" | "starting" | "pending" | "scanned" | "saving" | "expired" | "failed" | "cancelled";

export const ConnectorInlineQrPanel = memo(function ConnectorInlineQrPanel({
  card, platform, botConnected = false, defaultIdentityMode = "bot", apiOptions,
  pollIntervalMs = QR_POLL_INTERVAL_MS, onOpenExternalUrl, onConnected,
}: ConnectorInlineQrPanelProps) {
  const copy = IM_QR_COPY[platform];
  const initialNow = Date.now();
  const initialSafeUrl = sanitizeConnectorQrUrl(card.qrUrl, platform) ?? null;
  const initialPrewarmExpired = Boolean(card.qrExpiresAt && initialNow >= card.qrExpiresAt);
  const initialHistoricalExpired =
    defaultIdentityMode === "bot" && !card.provisionAttemptId && !initialSafeUrl &&
    typeof card.createdAt === "number" && initialNow - card.createdAt >= FRESH_CARD_AUTO_INIT_WINDOW_MS;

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

  const flowSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const connectedDoneRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const userOAuthAutoStartedRef = useRef(false);
  const qrUrlRef = useRef<string | null>(qrUrl);
  qrUrlRef.current = qrUrl;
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
    if (cur.kind === "user_oauth") void cancelInlineFeishuUserOAuth(cur.id, apiOptions);
    else void cancelInlineSocialQrProvision(cur.id, apiOptions);
  }, [apiOptions]);

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    unmountAbortRef.current = ctrl;
    return () => { mountedRef.current = false; ctrl.abort(); cancelActive(); };
  }, [cancelActive, card.setupId]);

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
    try { await (onOpenExternalUrl ?? openExternalUrl)(verified); }
    catch { if (mountedRef.current) setErrorText("无法自动打开应用，请直接用手机扫描二维码"); }
  }, [onOpenExternalUrl, platform]);

  const startAuthorization = useCallback(async (kind: ActiveFlowKind, nextScope: ConnectorAuthScopesMode, openImmediately: boolean) => {
    cancelActive();
    const seq = (flowSeqRef.current += 1);
    const reqOpts: ConnectorClientOptions = { ...apiOptions, signal: unmountAbortRef.current.signal };
    setPhase("starting"); setErrorText(null);
    setStatusText(kind === "user_oauth" ? "正在生成飞书个人授权链接…" : `正在准备${copy.name}授权链接…`);
    try {
      const raw = kind === "user_oauth"
        ? await startInlineFeishuUserOAuth({ ...(card.connectorId ? { connectorId: card.connectorId } : {}), permissionMode: nextScope }, reqOpts)
        : await startInlineSocialQrProvision(platform, reqOpts);
      if (!mountedRef.current || flowSeqRef.current !== seq) {
        if (kind === "user_oauth") void cancelInlineFeishuUserOAuth(raw.id, apiOptions);
        else void cancelInlineSocialQrProvision(raw.id, apiOptions);
        return;
      }
      const parsed = parseInlineQrAttempt(raw, platform, copy.name);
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
    if (initialSafeUrl || card.provisionAttemptId || !claimInlineQrAutoInit(card.setupId)) return;
    void startAuthorization("bot", scopeMode, false);
  }, [card.provisionAttemptId, card.setupId, card.status, defaultIdentityMode, hasBotReady, initialHistoricalExpired, initialPrewarmExpired, initialSafeUrl, scopeMode, startAuthorization]);

  useEffect(() => {
    if (!expiresAt || (phase !== "pending" && phase !== "scanned")) return;
    const id = setInterval(() => {
      const now = Date.now(); setNowMs(now);
      if (now >= expiresAt) { setPhase("expired"); setStatusText("授权链接已过期，点击刷新即可重新授权"); setQrUrl(null); activeAttemptRef.current = null; }
    }, QR_COUNTDOWN_TICK_MS);
    return () => clearInterval(id);
  }, [expiresAt, phase]);

  useEffect(() => {
    if (!attemptId || (phase !== "pending" && phase !== "scanned" && phase !== "saving")) return;
    let alive = true;
    const kind = activeAttemptRef.current?.kind ?? identityMode;
    const runPoll = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      const reqOpts: ConnectorClientOptions = { ...apiOptions, signal: unmountAbortRef.current.signal };
      try {
        const raw = kind === "user_oauth" ? await pollInlineFeishuUserOAuth(attemptId, reqOpts) : await pollInlineSocialQrProvision(attemptId, reqOpts);
        if (!alive || activeAttemptRef.current?.id !== attemptId) return;
        const parsed = parseInlineQrAttempt(raw, platform, copy.name);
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
        if (isConnectorHttpNotFound(err)) { activeAttemptRef.current = null; setAttemptId(null); setQrUrl(null); setPhase("expired"); setStatusText("授权链接已过期，点击刷新即可重新授权"); }
      } finally { pollInFlightRef.current = false; }
    };
    const timer = setInterval(() => { void runPoll(); }, pollIntervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [apiOptions, attemptId, copy.name, identityMode, onConnected, phase, platform, pollIntervalMs]);

  const handlePrimaryAction = useCallback(() => {
    if (isWechat) { void startAuthorization("bot", scopeMode, false); return; }
    if (qrUrl && (phase === "pending" || phase === "scanned")) { void safeOpenUrl(qrUrl); return; }
    void startAuthorization(identityMode, scopeMode, true);
  }, [identityMode, isWechat, phase, qrUrl, safeOpenUrl, scopeMode, startAuthorization]);

  const handleSwitchIdentity = useCallback((nextMode: ActiveFlowKind) => {
    if (nextMode === identityMode) return;
    setIdentityMode(nextMode); setErrorText(null);
    if (nextMode === "user_oauth" && !hasBotReady) return;
    if (nextMode === "bot" && qrUrlRef.current && activeAttemptRef.current?.kind === "bot") return;
    void startAuthorization(nextMode, scopeMode, false);
  }, [hasBotReady, identityMode, scopeMode, startAuthorization]);

  const handleSwitchScope = useCallback((nextScope: ConnectorAuthScopesMode) => {
    setScopeMode(nextScope);
    if (identityMode === "user_oauth" && hasBotReady) void startAuthorization("user_oauth", nextScope, false);
  }, [hasBotReady, identityMode, startAuthorization]);

  const [qrLibReady, setQrLibReady] = useState<boolean>(() => isQrCreateLoaded());
  useEffect(() => {
    if (!qrUrl || qrLibReady) return;
    let alive = true;
    void loadQrCreate().then((fn) => { if (alive && fn) setQrLibReady(true); });
    return () => { alive = false; };
  }, [qrLibReady, qrUrl]);
  const qrSvgData = useMemo(() => (qrUrl && qrLibReady ? buildQrSvgData(qrUrl) : null), [qrLibReady, qrUrl]);
  const remainingMs = expiresAt ? Math.max(0, expiresAt - nowMs) : null;
  const primaryLabel = phase === "expired" ? "刷新授权链接" : identityMode === "user_oauth" ? "前往飞书一键个人授权" : copy.primaryCta;

  return (
    <div className="csc-qr-panel" data-testid="connector-inline-qr-panel" data-qr-phase={phase}>
      {platform === "feishu" ? (
        <div className="csc-feishu-controls">
          {card.supportsUserOAuth && defaultIdentityMode !== "user_oauth" ? (
            <div className="csc-seg-row" role="group" aria-label="飞书授权身份">
              <button type="button" className={`csc-seg-btn${identityMode === "bot" ? " is-active" : ""}`} data-testid="connector-feishu-identity-bot" aria-pressed={identityMode === "bot"} onClick={() => handleSwitchIdentity("bot")}>机器人接入</button>
              <button type="button" className={`csc-seg-btn${identityMode === "user_oauth" ? " is-active" : ""}`} data-testid="connector-feishu-identity-user" aria-pressed={identityMode === "user_oauth"} onClick={() => handleSwitchIdentity("user_oauth")}>个人身份授权</button>
            </div>
          ) : null}
          {identityMode === "user_oauth" ? (
            <div className="csc-seg-row" role="group" aria-label="飞书个人权限边界" data-testid="connector-feishu-scope-switch">
              <button type="button" className={`csc-seg-btn${scopeMode === "read_only" ? " is-active" : ""}`} data-testid="connector-feishu-scope-read_only" aria-pressed={scopeMode === "read_only"} onClick={() => handleSwitchScope("read_only")}>只读</button>
              <button type="button" className={`csc-seg-btn${scopeMode === "read_write" ? " is-active" : ""}`} data-testid="connector-feishu-scope-read_write" aria-pressed={scopeMode === "read_write"} onClick={() => handleSwitchScope("read_write")}>读写（发送前确认）</button>
            </div>
          ) : null}
          <div className="csc-boundary-note" data-testid="connector-feishu-boundary-note">
            <ShieldCheck size={13} aria-hidden="true" />
            <span>
              {identityMode === "user_oauth"
                ? scopeMode === "read_write" ? "个人读写授权：可查本人消息与日程，向同事或群聊发消息前须经你确认。" : "个人只读授权：仅查本人飞书消息、日程与文档，绝不代发消息。"
                : "机器人身份：仅收发发给助理的私聊与群聊，不会读取你的其他会话。"}
            </span>
          </div>
        </div>
      ) : null}

      {showTwoStepGuide ? (
        <div className="csc-guide-box" data-testid="connector-feishu-two-step-guide">
          <span>两步完成：1. 先一键接入飞书机器人；2. 接入成功后，卡片内会立即出现「开启个人身份授权」一键入口，无需手填凭证。</span>
          <PocketButton type="button" variant="primary" size="sm" data-testid="connector-feishu-back-to-bot" onClick={() => handleSwitchIdentity("bot")}>先完成第 1 步：一键接入飞书</PocketButton>
        </div>
      ) : (
        <div className="csc-qr-stage">
          <div className="csc-qr-cta-col">
            {isWechat && qrSvgData && (phase === "pending" || phase === "scanned") ? (
              <div className="csc-wechat-lead" data-testid="connector-inline-qr-wechat-hint">
                <QrCode size={15} aria-hidden="true" />
                <span>用手机微信扫一扫确认</span>
              </div>
            ) : (
              <PocketButton type="button" variant="primary" size="md" disabled={phase === "starting" || phase === "saving"} data-testid="connector-inline-qr-primary" onClick={handlePrimaryAction}>
                {phase === "starting" || phase === "saving" ? <Loader2 size={14} className="csc-spin" aria-hidden="true" /> : phase === "expired" ? <RefreshCw size={14} aria-hidden="true" /> : isWechat ? <QrCode size={14} aria-hidden="true" /> : <ExternalLink size={14} aria-hidden="true" />}
                <span>{primaryLabel}</span>
              </PocketButton>
            )}
            <div className="csc-qr-status-row" data-testid="connector-inline-qr-status">
              {phase === "saving" ? <CheckCircle2 size={13} aria-hidden="true" /> : phase === "starting" ? <Loader2 size={13} className="csc-spin" aria-hidden="true" /> : null}
              <span>{statusText}</span>
              {remainingMs !== null && (phase === "pending" || phase === "scanned") ? <span className="csc-qr-countdown mono" data-testid="connector-inline-qr-countdown">剩余 {formatQrCountdown(remainingMs)}</span> : null}
            </div>
            <div className="csc-qr-sub-actions">
              <PocketButton type="button" variant="ghost" size="sm" disabled={phase === "starting" || phase === "saving"} data-testid="connector-inline-qr-refresh" onClick={() => void startAuthorization(identityMode, scopeMode, false)}>
                <RefreshCw size={12} aria-hidden="true" /><span>刷新授权链接</span>
              </PocketButton>
              {attemptId && (phase === "pending" || phase === "scanned") ? (
                <PocketButton type="button" variant="ghost" size="sm" data-testid="connector-inline-qr-cancel" onClick={() => { cancelActive(); setAttemptId(null); setQrUrl(null); setPhase("cancelled"); setStatusText("已取消本次授权，可随时重新发起"); }}>
                  <X size={12} aria-hidden="true" /><span>取消</span>
                </PocketButton>
              ) : null}
            </div>
          </div>
          {qrSvgData && qrUrl ? (
            <div className="csc-qr-plate" data-testid="connector-inline-qr-plate">
              <svg className="csc-qr-svg" data-testid="connector-inline-qr-svg" data-qr-url={qrUrl} viewBox={`${-QR_QUIET_ZONE_MODULES} ${-QR_QUIET_ZONE_MODULES} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2}`} role="img" aria-label={`${copy.name}授权二维码`} shapeRendering="crispEdges">
                <rect x={-QR_QUIET_ZONE_MODULES} y={-QR_QUIET_ZONE_MODULES} width={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} height={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} fill="#FFFFFF" />
                <path d={qrSvgData.path} fill="#2B2236" />
              </svg>
              <span className="csc-qr-caption">手机{copy.name}扫一扫</span>
            </div>
          ) : null}
        </div>
      )}
      {errorText ? (
        <div className="csc-error-bar" role="alert" data-testid="connector-inline-qr-error">
          <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
          <span>{errorText}</span>
        </div>
      ) : null}
    </div>
  );
});
