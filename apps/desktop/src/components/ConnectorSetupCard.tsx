/**
 * Inline external-service setup card rendered directly inside the Desktop assistant chat stream.
 * Uses Pocket UI primitives, monochrome Lucide icons, password masking with reveal toggle,
 * and live deterministic `connector_ready` state transitions (zero emojis, zero native selects).
 */
import { memo, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  GitBranch,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Mail,
  MessageSquare,
  Plug,
  Rss,
  ShieldCheck,
  Webhook,
} from "lucide-react";
import {
  formatUnlockedConnectorToolLabel,
  getUnlockedToolsForConnectorKind,
  resolveConnectorQrPlatform,
  sanitizeConnectorSetupCard,
  type AssistantConnectorKind,
  type ConnectorSetupCardPayload,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import {
  applyConnectorReadyToCard,
  connectorReadyStore,
  matchesExternalKindReadyEvent,
  publishConnectorReadyEvent,
  submitConnectorSetupCard,
  type ConnectorClientOptions,
} from "../lib/connectorSetupClient";
import { ConnectorInlineQrPanel } from "./ConnectorInlineQrPanel";
import { PocketButton, PocketSelect } from "./PocketUI";
import { SocialBrandIcon } from "./SocialBrandIcons";

export interface ConnectorSetupCardProps {
  card: ConnectorSetupCardPayload;
  onSubmit?: (payload: ConnectorSetupSubmitPayload) => Promise<ConnectorSetupSubmitResult>;
  onCardUpdated?: (nextCard: ConnectorSetupCardPayload) => void;
  onOpenSettings?: () => void;
  qrApiOptions?: ConnectorClientOptions;
  qrPollIntervalMs?: number;
  onOpenExternalUrl?: (url: string) => void | Promise<void>;
}

function renderConnectorIcon(kind: AssistantConnectorKind) {
  switch (kind) {
    case "github":
      return <GitBranch size={17} aria-hidden="true" />;
    case "email":
      return <Mail size={17} aria-hidden="true" />;
    case "calendar":
      return <Calendar size={17} aria-hidden="true" />;
    case "webhook":
      return <Webhook size={17} aria-hidden="true" />;
    case "rss":
      return <Rss size={17} aria-hidden="true" />;
    case "feishu":
    case "wechat":
    case "wecom":
    case "dingtalk":
    case "qq":
      return <SocialBrandIcon brand={kind} size={22} />;
    case "slack":
    case "telegram":
    case "discord":
      return <MessageSquare size={17} aria-hidden="true" />;
    case "custom_api":
      return <Globe size={17} aria-hidden="true" />;
    default:
      return <Plug size={17} aria-hidden="true" />;
  }
}

function statusPillInfo(status: ConnectorSetupCardPayload["status"], submitting: boolean): { cls: string; label: string } {
  if (submitting) return { cls: "is-checking", label: "校验中" };
  switch (status) {
    case "connected":
      return { cls: "is-connected", label: "已连接" };
    case "failed":
      return { cls: "is-failed", label: "校验失败" };
    case "cancelled":
      return { cls: "is-cancelled", label: "已取消" };
    default:
      return { cls: "is-pending", label: "待接入" };
  }
}

export const ConnectorSetupCard = memo(function ConnectorSetupCard({
  card,
  onSubmit,
  onCardUpdated,
  onOpenSettings,
  qrApiOptions,
  qrPollIntervalMs,
  onOpenExternalUrl,
}: ConnectorSetupCardProps) {
  const readyBySetup = connectorReadyStore.use((s) => s.bySetupId[card.setupId]);
  const readyByKind = connectorReadyStore.use((s) => s.byKind[card.connectorKind]);

  const [localCard, setLocalCard] = useState<ConnectorSetupCardPayload | null>(null);
  const [manualExpanded, setManualExpanded] = useState(false);
  const [userOAuthExpanded, setUserOAuthExpanded] = useState(false);
  const [userOAuthDone, setUserOAuthDone] = useState(false);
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

  // Sync incoming authoritative prop updates (e.g. WS `assistant_item` push from relay).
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
    const readyEvent =
      readyBySetup ??
      (matchesExternalKindReadyEvent(cur, readyByKind) ? readyByKind : undefined);
    if (readyEvent && cur.status !== "connected") {
      cur = applyConnectorReadyToCard(cur, readyEvent);
    }
    return cur;
  }, [card, localCard, readyByKind, readyBySetup]);

  const unlockedCapabilityLabels = useMemo(() => {
    if (!effectiveCard.unlockedTools?.length) return [];
    return [...new Set(effectiveCard.unlockedTools.map((t) => formatUnlockedConnectorToolLabel(t)))];
  }, [effectiveCard.unlockedTools]);

  // Wipe secret input buffers immediately once the card transitions to connected.
  useEffect(() => {
    if (effectiveCard.status === "connected") {
      setSecrets({});
      setRevealed({});
      setLocalError(null);
      setSubmitting(false);
    }
  }, [effectiveCard.status]);

  const handleFieldChange = useCallback((key: string, nextValue: string, isSecret: boolean) => {
    setLocalError(null);
    if (isSecret) {
      setSecrets((prev) => ({ ...prev, [key]: nextValue }));
    } else {
      setValues((prev) => ({ ...prev, [key]: nextValue }));
    }
  }, []);

  const toggleReveal = useCallback((key: string) => {
    setRevealed((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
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
      const submitFn = onSubmit ?? submitConnectorSetupCard;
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
          const nextCard = sanitizeConnectorSetupCard(
            res.card ?? {
              ...effectiveCard,
              status: "connected",
              statusMessage: res.message || "已连接，正在继续之前的任务",
              connectedAt: res.readyEvent?.readyAt ?? Date.now(),
              configuredVia: "inline_card",
              ...(res.readyEvent?.unlockedTools ? { unlockedTools: res.readyEvent.unlockedTools } : {}),
            },
          );
          setSecrets({});
          setRevealed({});
          setLocalCard(nextCard);
          onCardUpdated?.(nextCard);
        } else {
          const errMsg = res.message || "校验失败，请核对信息后重试";
          const failedCard = sanitizeConnectorSetupCard(
            res.card ?? {
              ...effectiveCard,
              status: "failed",
              statusMessage: errMsg,
            },
          );
          setLocalCard(failedCard);
          setLocalError(errMsg);
          onCardUpdated?.(failedCard);
        }
      } catch (err) {
        const errMsg = err instanceof Error && err.message.trim() ? err.message.trim() : "校验失败，请核对后重试";
        setLocalError(errMsg);
        const failedCard = sanitizeConnectorSetupCard({
          ...effectiveCard,
          status: "failed",
          statusMessage: errMsg,
        });
        setLocalCard(failedCard);
        onCardUpdated?.(failedCard);
      } finally {
        setSubmitting(false);
      }
    },
    [effectiveCard, onCardUpdated, onSubmit, secrets, submitting, values],
  );

  const statusPill = statusPillInfo(effectiveCard.status, submitting);
  const errorText = localError ?? (effectiveCard.status === "failed" ? effectiveCard.statusMessage ?? "校验未通过，请修改后重试" : null);
  const isConnected = effectiveCard.status === "connected";
  const isCancelled = effectiveCard.status === "cancelled";
  const qrPlatform = effectiveCard.qrPlatform ?? (effectiveCard.quickAuthMode === "qr" ? resolveConnectorQrPlatform(effectiveCard.connectorKind) : undefined);
  const isQrFirst = effectiveCard.quickAuthMode === "qr" && Boolean(qrPlatform);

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
        publishConnectorReadyEvent({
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
    <section
      className={`csc-card is-${effectiveCard.status}`}
      data-testid="connector-setup-card"
      data-setup-id={effectiveCard.setupId}
      data-connector-kind={effectiveCard.connectorKind}
      data-status={submitting ? "checking" : effectiveCard.status}
      aria-label={effectiveCard.title}
    >
      <div className="csc-head">
        <div className="csc-head-left">
          <span className="csc-icon-badge">{renderConnectorIcon(effectiveCard.connectorKind)}</span>
          <div className="csc-title-wrap">
            <div className="csc-title">{effectiveCard.title}</div>
            <div className="csc-reason">{effectiveCard.reason}</div>
          </div>
        </div>
        <span className={`csc-status-pill ${statusPill.cls}`} data-testid="connector-setup-status-badge">
          {submitting ? <Loader2 size={12} className="csc-spin" aria-hidden="true" /> : null}
          {isConnected && !submitting ? <CheckCircle2 size={12} aria-hidden="true" /> : null}
          {effectiveCard.status === "failed" && !submitting ? <AlertCircle size={12} aria-hidden="true" /> : null}
          {effectiveCard.status === "pending" && !submitting ? <KeyRound size={12} aria-hidden="true" /> : null}
          <span>{statusPill.label}</span>
        </span>
      </div>

      {effectiveCard.requiredPermissions.length > 0 ? (
        <div className="csc-perms" data-testid="connector-setup-permissions">
          <span className="csc-perms-lead">
            <ShieldCheck size={13} aria-hidden="true" />
            <span>所需权限</span>
          </span>
          {effectiveCard.requiredPermissions.map((perm) => (
            <span key={perm} className="csc-perm-chip">
              {perm}
            </span>
          ))}
        </div>
      ) : null}

      {isConnected ? (
        <div className="csc-connected-box" data-testid="connector-setup-connected-banner">
          <div className="csc-connected-row">
            <CheckCircle2 size={15} aria-hidden="true" />
            <span>
              {effectiveCard.statusMessage ||
                (effectiveCard.configuredVia === "other_device"
                  ? "已通过其他设备连接，正在继续之前的任务"
                  : "已连接 · 正在继续任务")}
            </span>
          </div>
          {(effectiveCard.accountHint || unlockedCapabilityLabels.length > 0) ? (
            <div className="csc-connected-meta">
              {effectiveCard.accountHint ? <span className="mono">{effectiveCard.accountHint}</span> : null}
              {unlockedCapabilityLabels.map((label) => (
                <span key={label} className="csc-unlocked-chip">
                  {label}
                </span>
              ))}
            </div>
          ) : null}
          {effectiveCard.connectorKind === "feishu" && effectiveCard.supportsUserOAuth ? (
            <div className="csc-connected-oauth-row">
              {userOAuthDone ? (
                <span className="csc-unlocked-chip" data-testid="connector-feishu-user-oauth-done">
                  个人身份已授权 · 可查本人飞书消息
                </span>
              ) : (
                <button
                  type="button"
                  className="csc-manual-toggle-btn"
                  data-testid="connector-feishu-open-user-oauth"
                  aria-expanded={userOAuthExpanded}
                  onClick={() => setUserOAuthExpanded((prev) => !prev)}
                >
                  {userOAuthExpanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                  <span>{userOAuthExpanded ? "收起个人身份授权" : "开启个人身份授权（查我的飞书消息）"}</span>
                </button>
              )}
            </div>
          ) : null}
          {userOAuthExpanded && effectiveCard.connectorKind === "feishu" && !userOAuthDone ? (
            <div className="csc-connected-oauth-panel">
              <ConnectorInlineQrPanel
                card={{ ...effectiveCard, status: "pending", qrUrl: undefined, provisionAttemptId: undefined, qrExpiresAt: undefined }}
                platform="feishu"
                botConnected
                defaultIdentityMode="user_oauth"
                apiOptions={qrApiOptions}
                pollIntervalMs={qrPollIntervalMs}
                onOpenExternalUrl={onOpenExternalUrl}
                onConnected={handleQrConnected}
              />
            </div>
          ) : null}
        </div>
      ) : isCancelled ? (
        <div className="csc-field-hint">此接入卡片已取消。</div>
      ) : (
        <>
          {isQrFirst && qrPlatform ? (
            <ConnectorInlineQrPanel
              card={effectiveCard}
              platform={qrPlatform}
              apiOptions={qrApiOptions}
              pollIntervalMs={qrPollIntervalMs}
              onOpenExternalUrl={onOpenExternalUrl}
              onConnected={handleQrConnected}
            />
          ) : null}

          {isQrFirst ? (
            <div className="csc-manual-toggle-row">
              <button
                type="button"
                className="csc-manual-toggle-btn"
                data-testid="connector-setup-toggle-manual"
                aria-expanded={manualExpanded}
                onClick={() => setManualExpanded((prev) => !prev)}
              >
                {manualExpanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                <span>{manualExpanded ? "收起手动填凭证" : "手动填凭证"}</span>
              </button>
              {onOpenSettings && !manualExpanded ? (
                <button type="button" className="csc-manual-toggle-btn" onClick={onOpenSettings}>
                  前往设置
                </button>
              ) : null}
            </div>
          ) : null}

          {!isQrFirst || manualExpanded ? (
            <form className="csc-form" onSubmit={handleSubmit} noValidate data-testid="connector-setup-manual-form">
          {effectiveCard.fields.map((field) => {
            const inputId = `csc-${effectiveCard.setupId}-${field.key}`;
            const currentVal = field.secret ? (secrets[field.key] ?? "") : (values[field.key] ?? field.defaultValue ?? "");
            const isRevealed = Boolean(revealed[field.key]);
            return (
              <div key={field.key} className="csc-field">
                <div className="csc-field-head">
                  <label className="csc-field-label" htmlFor={inputId}>
                    {field.label}
                    {field.required ? <span className="csc-field-req">*</span> : null}
                  </label>
                  {field.secret ? (
                    <span className="csc-vault-tag">
                      <Lock size={11} aria-hidden="true" />
                      <span>加密直存</span>
                    </span>
                  ) : null}
                </div>
                {field.kind === "select" && field.options?.length ? (
                  <PocketSelect
                    value={currentVal || field.options[0]!.value}
                    onValueChange={(next) => handleFieldChange(field.key, next, false)}
                    options={field.options}
                    ariaLabel={field.label}
                    disabled={submitting}
                  />
                ) : (
                  <div className="csc-input-wrap">
                    <input
                      id={inputId}
                      data-testid={`connector-setup-field-${field.key}`}
                      className={`csc-input${field.secret ? " is-secret" : ""}`}
                      type={
                        field.secret
                          ? isRevealed
                            ? "text"
                            : "password"
                          : field.kind === "email"
                            ? "email"
                            : field.kind === "url"
                              ? "url"
                              : "text"
                      }
                      value={currentVal}
                      placeholder={field.placeholder ?? ""}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={submitting}
                      onChange={(ev) => handleFieldChange(field.key, ev.target.value, field.secret)}
                    />
                    {field.secret ? (
                      <button
                        type="button"
                        className="csc-reveal-btn"
                        data-testid={`connector-setup-toggle-secret-${field.key}`}
                        aria-label={isRevealed ? `隐藏${field.label}` : `显示${field.label}`}
                        onClick={() => toggleReveal(field.key)}
                        disabled={submitting}
                      >
                        {isRevealed ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                      </button>
                    ) : null}
                  </div>
                )}
                {field.hint ? <span className="csc-field-hint">{field.hint}</span> : null}
              </div>
            );
          })}

          {errorText ? (
            <div className="csc-error-bar" role="alert" data-testid="connector-setup-error">
              <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden="true" />
              <span>{errorText}</span>
            </div>
          ) : null}

          <div className="csc-actions">
            <span className="csc-vault-note">
              <Lock size={12} aria-hidden="true" />
              <span>凭据经 AES-256 加密直存保险库，不进对话历史</span>
            </span>
            <div className="csc-actions-right">
              {onOpenSettings ? (
                <PocketButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={submitting}
                  onClick={onOpenSettings}
                >
                  前往设置
                </PocketButton>
              ) : null}
              <PocketButton
                type="submit"
                variant="primary"
                size="sm"
                disabled={submitting}
                data-testid="connector-setup-submit"
              >
                {submitting ? (
                  <>
                    <Loader2 size={13} className="csc-spin" aria-hidden="true" />
                    <span>校验中…</span>
                  </>
                ) : effectiveCard.status === "failed" ? (
                  "重新校验并连接"
                ) : (
                  "测试并连接"
                )}
              </PocketButton>
            </div>
          </div>
        </form>
          ) : null}
        </>
      )}
    </section>
  );
});
