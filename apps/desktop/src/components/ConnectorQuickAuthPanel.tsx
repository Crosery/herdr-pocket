/**
 * Unified Frame-0 Zero-Friction Quick-Auth Panel for Desktop `<ConnectorSetupCard />`
 * (`device_flow`, `auto_discover`, `managed_webhook`, `oauth_link`).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, Copy, ExternalLink, Loader2, RefreshCw, Sparkles, Wand2 } from "lucide-react";
import {
  getConnectorQuickAuthMeta,
  sanitizeConnectorQuickAuthUrl,
  sanitizeDeviceUserCode,
  type ConnectorQuickAuthPreset,
  type ConnectorSetupCardPayload,
  type ConnectorSetupQuickAuthMode,
} from "@herdr-pocket/protocol";
import { openExternalUrl } from "../lib/bridge";
import {
  QR_COUNTDOWN_TICK_MS, QR_QUIET_ZONE_MODULES, QUICK_AUTH_POLL_INTERVAL_MS,
  buildQrSvgData, cancelInlineConnectorQuickAuth, discoverInlineConnector, formatQrCountdown,
  isConnectorHttpNotFound, isQrCreateLoaded, loadQrCreate, pollInlineConnectorQuickAuth,
  startInlineConnectorQuickAuth, type ConnectorClientOptions,
} from "../lib/connectorSetupClient";
import { PocketButton } from "./PocketUI";

const COPIED_RESET_MS = 2_000;

export interface ConnectorQuickAuthPanelProps {
  card: ConnectorSetupCardPayload;
  mode: Exclude<ConnectorSetupQuickAuthMode, "qr" | "vault_form" | "oauth">;
  source?: "inline_card" | "settings";
  apiOptions?: ConnectorClientOptions;
  pollIntervalMs?: number;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
  onApplyPreset?: (preset: ConnectorQuickAuthPreset, opts?: { expandManual?: boolean }) => void;
  onExpandManual?: (prefill?: Record<string, string>) => void;
  onConnected: (info: {
    connectorId?: string; label?: string; accountHint?: string; statusMessage?: string;
    webhookUrl?: string; maskedSecretHint?: string; signingSecret?: string;
  }) => void;
}

type DevicePhase = "idle" | "starting" | "pending" | "saving" | "fallback_link" | "expired" | "failed";

export const ConnectorQuickAuthPanel = memo(function ConnectorQuickAuthPanel({
  card, mode, source = "inline_card", apiOptions, pollIntervalMs = QUICK_AUTH_POLL_INTERVAL_MS,
  onOpenExternalUrl, onApplyPreset, onExpandManual, onConnected,
}: ConnectorQuickAuthPanelProps) {
  const meta = getConnectorQuickAuthMeta(card.connectorKind);
  const initialNow = Date.now();
  const initialUrl = sanitizeConnectorQuickAuthUrl(card.quickAuthUrl ?? meta.quickAuthUrl, card.connectorKind) ?? null;
  const initialCode = sanitizeDeviceUserCode(card.deviceUserCode) ?? null;
  const initialExpired = Boolean(card.quickAuthExpiresAt && initialNow >= card.quickAuthExpiresAt);

  const [attemptId, setAttemptId] = useState<string | null>(() => (!initialExpired && card.quickAuthAttemptId ? card.quickAuthAttemptId : null));
  const [verifyUrl, setVerifyUrl] = useState<string | null>(() => (!initialExpired ? initialUrl : null));
  const [userCode, setUserCode] = useState<string | null>(() => (!initialExpired ? initialCode : null));
  const [expiresAt, setExpiresAt] = useState<number | null>(() => card.quickAuthExpiresAt ?? null);
  const [phase, setPhase] = useState<DevicePhase>(() => (mode !== "device_flow" ? "idle" : initialExpired ? "expired" : initialCode && initialUrl ? "pending" : initialUrl && !card.quickAuthAttemptId && initialUrl.includes("personal-access-tokens") ? "fallback_link" : "idle"));
  const [statusText, setStatusText] = useState<string>(() => (initialExpired ? "授权码已过期，点击刷新授权码重试" : initialCode ? "正在等待授权确认…" : ""));
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [discoverUrl, setDiscoverUrl] = useState("");
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [nowMs, setNowMs] = useState(initialNow);
  const [qrLibReady, setQrLibReady] = useState<boolean>(() => isQrCreateLoaded());

  const mountedRef = useRef(true);
  const connectedDoneRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController>(new AbortController());
  const activeAttemptRef = useRef<string | null>(attemptId);
  activeAttemptRef.current = attemptId;

  useEffect(() => {
    mountedRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    return () => {
      mountedRef.current = false;
      ctrl.abort();
      if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
      if (activeAttemptRef.current && !connectedDoneRef.current) void cancelInlineConnectorQuickAuth(activeAttemptRef.current, apiOptions);
    };
  }, [apiOptions, card.setupId]);

  useEffect(() => {
    if (mode !== "device_flow" || !verifyUrl || !userCode || qrLibReady) return;
    let alive = true;
    void loadQrCreate().then((fn) => { if (alive && fn) setQrLibReady(true); });
    return () => { alive = false; };
  }, [mode, qrLibReady, userCode, verifyUrl]);

  useEffect(() => {
    if (mode !== "device_flow" || !expiresAt || phase !== "pending") return;
    const timer = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresAt) { setPhase("expired"); setStatusText("授权码已过期，点击刷新授权码重试"); setAttemptId(null); }
    }, QR_COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, [expiresAt, mode, phase]);

  useEffect(() => {
    if (mode !== "device_flow" || !attemptId || (phase !== "pending" && phase !== "saving")) return;
    let alive = true;
    const poll = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await pollInlineConnectorQuickAuth(attemptId, { ...apiOptions, signal: abortRef.current.signal });
        if (!alive || activeAttemptRef.current !== attemptId) return;
        if (res.status === "connected") {
          connectedDoneRef.current = true;
          onConnected({ connectorId: res.connectorId, label: res.connectorLabel, accountHint: res.accountHint, statusMessage: res.statusText || "已一键授权并自动恢复任务" });
          return;
        }
        if (res.status === "saving") { setPhase("saving"); setStatusText(res.statusText || "已授权，正在加密保存…"); }
        else if (res.status === "cancelled") { activeAttemptRef.current = null; setAttemptId(null); setPhase("idle"); setStatusText(res.statusText || "已取消本次快捷授权"); }
        else if (res.status === "expired") { setPhase("expired"); setAttemptId(null); setStatusText(res.statusText || "授权码已过期"); }
        else if (res.status === "failed") { setPhase("failed"); setAttemptId(null); setErrorText(res.error || res.statusText || "授权失败，请重试"); }
        else if (res.statusText) setStatusText(res.statusText);
      } catch (err) {
        if (!alive || abortRef.current.signal.aborted) return;
        if (isConnectorHttpNotFound(err)) { setPhase("expired"); setAttemptId(null); setStatusText("授权码已过期，点击刷新授权码重试"); }
      } finally { pollInFlightRef.current = false; }
    };
    const timer = setInterval(() => { void poll(); }, pollIntervalMs);
    return () => { alive = false; clearInterval(timer); };
  }, [apiOptions, attemptId, mode, onConnected, phase, pollIntervalMs]);

  const safeOpenOfficial = useCallback(async (rawUrl: string | null | undefined) => {
    const clean = sanitizeConnectorQuickAuthUrl(rawUrl, card.connectorKind);
    if (!clean) { setErrorText("授权链接未通过官方安全域名校验，已拦截"); return; }
    setErrorText(null);
    try { await (onOpenExternalUrl ?? openExternalUrl)(clean); }
    catch { if (mountedRef.current) setErrorText("无法自动打开浏览器，请手动访问官方页面"); }
  }, [card.connectorKind, onOpenExternalUrl]);

  const handleStartDeviceFlow = useCallback(async (openAfter: boolean) => {
    if (activeAttemptRef.current && !connectedDoneRef.current) {
      const prevId = activeAttemptRef.current;
      activeAttemptRef.current = null;
      void cancelInlineConnectorQuickAuth(prevId, apiOptions);
    }
    setBusy(true); setErrorText(null); setPhase("starting"); setStatusText("正在向 GitHub 申请一键授权码…");
    try {
      const res = await startInlineConnectorQuickAuth({ connectorKind: "github", setupId: card.setupId, source }, { ...apiOptions, signal: abortRef.current.signal });
      if (!mountedRef.current) return;
      const safeUrl = sanitizeConnectorQuickAuthUrl(res.verificationUrl, "github") ?? null;
      const cleanCode = sanitizeDeviceUserCode(res.userCode) ?? null;
      if (res.status === "fallback_link" && safeUrl) {
        setPhase("fallback_link"); setVerifyUrl(safeUrl); setUserCode(null); setAttemptId(null); setStatusText(res.statusText || res.instruction);
        if (openAfter) await safeOpenOfficial(safeUrl);
        return;
      }
      if (res.status === "failed" || !safeUrl || !cleanCode) { setPhase("failed"); setErrorText(res.error || res.statusText || "暂无法生成 GitHub 授权码，请重试"); return; }
      setAttemptId(res.id); setVerifyUrl(safeUrl); setUserCode(cleanCode); setExpiresAt(res.expiresAt); setPhase("pending"); setStatusText(res.statusText || "正在等待授权确认…");
      if (openAfter) await safeOpenOfficial(safeUrl);
    } catch (err) {
      if (mountedRef.current) { setPhase("failed"); setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "申请授权码失败，请重试"); }
    } finally { if (mountedRef.current) setBusy(false); }
  }, [apiOptions, card.setupId, safeOpenOfficial, source]);

  const handleCopyCode = useCallback(async () => {
    if (!userCode) return;
    try { await navigator.clipboard?.writeText(userCode); } catch { /* ignore */ }
    setCopiedCode(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => { copyTimerRef.current = null; if (mountedRef.current) setCopiedCode(false); }, COPIED_RESET_MS);
  }, [userCode]);

  const handleGenerateWebhook = useCallback(async () => {
    setBusy(true); setErrorText(null);
    try {
      const res = await startInlineConnectorQuickAuth({ connectorKind: "webhook", setupId: card.setupId, source }, { ...apiOptions, signal: abortRef.current.signal });
      if (!mountedRef.current) return;
      if (res.status === "connected") {
        connectedDoneRef.current = true;
        onConnected({
          connectorId: res.connectorId, label: res.connectorLabel || "托管 Webhook", accountHint: res.accountHint,
          statusMessage: res.statusText || "托管 Webhook 已一键生成并启用",
          webhookUrl: res.webhookUrl, maskedSecretHint: res.maskedSecretHint, signingSecret: res.signingSecret,
        });
        return;
      }
      setErrorText(res.error || "生成托管 Webhook 失败，请重试");
    } catch (err) {
      if (mountedRef.current) setErrorText(err instanceof Error && err.message.trim() ? err.message.trim() : "生成托管 Webhook 失败，请重试");
    } finally { if (mountedRef.current) setBusy(false); }
  }, [apiOptions, card.setupId, onConnected, source]);

  const handleDiscoverSubmit = useCallback(async () => {
    const clean = discoverUrl.trim();
    if (!clean) { setErrorText(card.connectorKind === "rss" ? "请输入网站首页或 RSS 订阅地址" : card.connectorKind === "calendar" ? "请粘贴日历订阅链接" : "请输入接口地址"); return; }
    setBusy(true); setErrorText(null);
    try {
      const res = await discoverInlineConnector({ connectorKind: card.connectorKind, url: clean, setupId: card.setupId, autoConnect: true, source }, { ...apiOptions, signal: abortRef.current.signal });
      if (!mountedRef.current) return;
      if (res.ok && res.connected) {
        connectedDoneRef.current = true;
        onConnected({ connectorId: res.connectorId, label: res.title, accountHint: res.accountHint, statusMessage: res.message });
        return;
      }
      if (res.ok && res.requiresSecret) { setStatusText(res.message); onExpandManual?.({ endpoint: res.discoveredUrl || clean }); return; }
      setErrorText(res.message || "未识别到可用地址，请检查后重试");
    } finally { if (mountedRef.current) setBusy(false); }
  }, [apiOptions, card.connectorKind, card.setupId, discoverUrl, onConnected, onExpandManual, source]);

  const presets = useMemo(() => (card.quickAuthPresets?.length ? card.quickAuthPresets : (meta.quickAuthPresets ?? [])), [card.quickAuthPresets, meta.quickAuthPresets]);
  const activePreset = useMemo(() => presets.find((p) => p.id === selectedPresetId) ?? null, [presets, selectedPresetId]);
  const qrSvgData = useMemo(() => (mode === "device_flow" && verifyUrl && userCode && qrLibReady ? buildQrSvgData(verifyUrl) : null), [mode, qrLibReady, userCode, verifyUrl]);
  const remainingMs = expiresAt ? Math.max(0, expiresAt - nowMs) : null;

  return (
    <div className="csc-qa-panel" data-testid="connector-quick-auth-panel" data-qa-mode={mode}>
      {mode === "device_flow" ? (
        <div className="csc-qr-stage">
          <div className="csc-qr-cta-col">
            {userCode && phase !== "expired" ? (
              <div className="csc-qa-code-row" data-testid="connector-qa-device-code-row">
                <span className="csc-qa-code-pill mono" data-testid="connector-qa-device-code">{userCode}</span>
                <PocketButton type="button" variant="soft" size="sm" data-testid="connector-qa-copy-code" onClick={() => void handleCopyCode()}>
                  {copiedCode ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span>{copiedCode ? "已复制" : "复制授权码"}</span>
                </PocketButton>
              </div>
            ) : null}
            <PocketButton type="button" variant="primary" size="md" disabled={busy || phase === "starting" || phase === "saving"} data-testid="connector-qa-primary-cta" onClick={() => { if ((phase === "fallback_link" || phase === "pending") && verifyUrl) void safeOpenOfficial(verifyUrl); else void handleStartDeviceFlow(true); }}>
              {busy || phase === "starting" || phase === "saving" ? <Loader2 size={14} className="csc-spin" aria-hidden="true" /> : phase === "expired" ? <RefreshCw size={14} aria-hidden="true" /> : <ExternalLink size={14} aria-hidden="true" />}
              <span>{phase === "expired" ? "刷新授权码" : phase === "fallback_link" ? "前往 GitHub 创建令牌" : (card.quickAuthActionLabel || meta.quickAuthActionLabel)}</span>
            </PocketButton>
            <div className="csc-qr-status-row" data-testid="connector-qa-status">
              <span>{statusText || (phase === "fallback_link" ? "创建最小权限令牌后粘贴到下方即可完成接入" : "点按钮前往 GitHub 填入授权码，确认后自动接入")}</span>
              {remainingMs !== null && phase === "pending" ? <span className="csc-qr-countdown mono">剩余 {formatQrCountdown(remainingMs)}</span> : null}
            </div>
            <div className="csc-qr-sub-actions">
              {phase === "fallback_link" ? (
                <PocketButton type="button" variant="ghost" size="sm" data-testid="connector-qa-open-manual" onClick={() => onExpandManual?.()}><span>已拿到令牌，填入完成接入</span></PocketButton>
              ) : (
                <PocketButton type="button" variant="ghost" size="sm" disabled={busy || phase === "saving"} data-testid="connector-qa-refresh" onClick={() => void handleStartDeviceFlow(false)}>
                  <RefreshCw size={12} aria-hidden="true" /><span>刷新授权码</span>
                </PocketButton>
              )}
            </div>
          </div>
          {qrSvgData && verifyUrl ? (
            <div className="csc-qr-plate" data-testid="connector-qa-qr-plate">
              <svg className="csc-qr-svg" viewBox={`${-QR_QUIET_ZONE_MODULES} ${-QR_QUIET_ZONE_MODULES} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} ${qrSvgData.size + QR_QUIET_ZONE_MODULES * 2}`} role="img" aria-label="GitHub 授权二维码" shapeRendering="crispEdges">
                <rect x={-QR_QUIET_ZONE_MODULES} y={-QR_QUIET_ZONE_MODULES} width={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} height={qrSvgData.size + QR_QUIET_ZONE_MODULES * 2} fill="#FFFFFF" />
                <path d={qrSvgData.path} fill="#2B2236" />
              </svg>
              <span className="csc-qr-caption">手机扫码授权</span>
            </div>
          ) : null}
        </div>
      ) : null}
      {mode === "managed_webhook" ? (
        <div className="csc-qa-stage">
          <div className="csc-qr-status-row"><span>无需手填任何地址，一键生成可验签的专属接收地址与签名密钥并立即生效。</span></div>
          <PocketButton type="button" variant="primary" size="md" disabled={busy} data-testid="connector-qa-webhook-generate" onClick={() => void handleGenerateWebhook()}>
            {busy ? <Loader2 size={14} className="csc-spin" aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />}
            <span>{busy ? "正在生成…" : "一键生成并启用 Webhook"}</span>
          </PocketButton>
        </div>
      ) : null}
      {mode === "auto_discover" ? (
        <div className="csc-qa-stage">
          {presets.length > 0 ? (
            <div className="csc-qa-presets" role="group" aria-label="常用服务商一键预设" data-testid="connector-qa-presets">
              {presets.map((preset) => (
                <button key={preset.id} type="button" className={`csc-qa-preset-chip${selectedPresetId === preset.id ? " is-active" : ""}`} data-testid={`connector-qa-preset-${preset.id}`} aria-pressed={selectedPresetId === preset.id} onClick={() => { setSelectedPresetId(preset.id); setErrorText(null); onApplyPreset?.(preset, { expandManual: Boolean(preset.endpoint) }); }}>
                  {preset.label}
                </button>
              ))}
            </div>
          ) : null}
          {activePreset ? (
            <div className="csc-qa-preset-detail" data-testid="connector-qa-preset-detail">
              <span>{activePreset.hint || `已自动填入 ${activePreset.label} 标准服务参数`}</span>
              {activePreset.authUrl ? (
                <PocketButton type="button" variant="soft" size="sm" data-testid="connector-qa-preset-open-auth" onClick={() => void safeOpenOfficial(activePreset.authUrl)}>
                  <ExternalLink size={12} aria-hidden="true" /><span>{card.connectorKind === "calendar" ? "前往官方获取订阅链接" : "前往官方获取授权码"}</span>
                </PocketButton>
              ) : null}
            </div>
          ) : null}
          {card.connectorKind === "email" ? (
            <div className="csc-qr-status-row" data-testid="connector-qa-email-honest-note">
              <span>当前版本仅安全保存邮箱连接凭证，自动拉取与代发邮件能力仍在完善中；如需即时消息提醒，建议优先接入飞书或 Webhook。</span>
            </div>
          ) : null}
          {card.connectorKind !== "email" ? (
            <div className="csc-qa-discover-row">
              <input type="url" className="csc-input" data-testid="connector-qa-discover-input" value={discoverUrl} placeholder={card.connectorKind === "rss" ? "输入任意博客或网站地址，如 https://example.com" : card.connectorKind === "calendar" ? "粘贴日历订阅链接即可自动接入" : "输入接口基础地址，如 https://api.example.com"} disabled={busy} onChange={(ev) => { setDiscoverUrl(ev.target.value); setErrorText(null); }} onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); void handleDiscoverSubmit(); } }} />
              <PocketButton type="button" variant="primary" size="sm" disabled={busy} data-testid="connector-qa-discover-submit" onClick={() => void handleDiscoverSubmit()}>
                {busy ? <Loader2 size={13} className="csc-spin" aria-hidden="true" /> : <Wand2 size={13} aria-hidden="true" />}
                <span>{card.connectorKind === "rss" ? "自动识别并接入" : "自动探测并接入"}</span>
              </PocketButton>
            </div>
          ) : null}
          {statusText ? <div className="csc-qr-status-row" data-testid="connector-qa-status"><span>{statusText}</span></div> : null}
        </div>
      ) : null}
      {mode === "oauth_link" ? (
        <div className="csc-qa-stage">
          <div className="csc-qr-status-row"><span>{presets[0]?.hint || "点击下方按钮前往官方页面快速创建并授权，返回后即可生效。"}</span></div>
          <div className="csc-qr-sub-actions">
            <PocketButton type="button" variant="primary" size="md" data-testid="connector-qa-oauth-primary" onClick={() => void safeOpenOfficial(verifyUrl || meta.quickAuthUrl)}>
              <ExternalLink size={14} aria-hidden="true" /><span>{card.quickAuthActionLabel || meta.quickAuthActionLabel}</span>
            </PocketButton>
            <PocketButton type="button" variant="soft" size="sm" data-testid="connector-qa-open-manual" onClick={() => onExpandManual?.()}><span>已拿到凭证，立即填入</span></PocketButton>
          </div>
        </div>
      ) : null}
      {errorText ? (
        <div className="csc-error-bar" role="alert" data-testid="connector-qa-error">
          <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" /><span>{errorText}</span>
        </div>
      ) : null}
    </div>
  );
});
