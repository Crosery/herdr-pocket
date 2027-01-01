/**
 * Inline plugin setup card rendered inside the Desktop assistant chat stream.
 * Strict security invariants:
 * - Zero automatic network side effects on render/mount; every diagnose/prepare/apply/save
 *   call runs strictly on explicit user clicks.
 * - Pure navigation/in-place trigger DTO (no secrets, URLs, planIds, or grants in card).
 * - Sealed secret fields submit directly to `saveAssistantPluginConfig`, clear local input
 *   immediately on success, and never send secrets into chat or echo plaintext in DOM.
 */
import { memo, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { AlertTriangle, Blocks, CheckCircle2, ExternalLink, Lock, RefreshCw, Sparkles, Wrench } from "lucide-react";
import { getOfficialAssistantPluginMeta } from "@herdr-pocket/protocol";
import {
  assistantConfigStore,
  isSamePluginSetupCard,
  loadAssistantSettings,
  readPluginSetupCard,
  saveAssistantPluginConfig,
  type PluginSetupCard,
} from "../lib/assistant";
import { localHostIdStore } from "../lib/fonts";
import {
  PluginSetupConflictError,
  applyPluginSetup,
  createPluginSetupRequestId,
  diagnosePluginSetup,
  isPluginSetupPlanExpired,
  isPluginSetupStepApplicable,
  preparePluginSetup,
  sanitizeConfirmStepIds,
  type PluginSetupApplyResult,
  type PluginSetupDiagnosis,
  type PluginSetupPlan,
  type PluginSetupPlanStep,
} from "../lib/pluginAutoSetupClient";
import {
  PLUGIN_LOCAL_READY_LABEL,
  PLUGIN_STATIC_UNVERIFIED_LABEL,
  PLUGIN_VERIFIED_LIVE_LABEL,
  resolvePluginVerificationStatus,
  type PluginVerificationLevel,
} from "../lib/pluginZeroBurdenHelper";
import { liveStore, settingsStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { PocketBadge, PocketButton, PocketCheckbox, PocketInput, useToast } from "./PocketUI";

export { isSamePluginSetupCard, readPluginSetupCard, type PluginSetupCard };

export interface AssistantPluginSetupCardProps {
  card: PluginSetupCard;
  serverConnected?: boolean;
  deviceId?: string;
  onOpenDetails?: (pluginId: string) => void;
  onDiagnose?: typeof diagnosePluginSetup;
  onPrepare?: typeof preparePluginSetup;
  onApply?: typeof applyPluginSetup;
  onSaveSecret?: (pluginId: string, fieldKey: string, secretValue: string) => Promise<void>;
}

export function formatPluginSetupVerificationBadge(
  level: PluginVerificationLevel,
): { label: string; tone: "mint" | "sky" | "neutral" } {
  if (level === "unverified") return { label: "尚未验证", tone: "neutral" };
  const resolved = resolvePluginVerificationStatus({
    health: { ok: true, state: "ready", message: "", verificationLevel: level },
    hasExplicitConfig: level === "static_config",
  });
  if (resolved) return { label: resolved.label, tone: resolved.tone };
  if (level === "live_verified") return { label: PLUGIN_VERIFIED_LIVE_LABEL, tone: "mint" };
  if (level === "local_ready") return { label: PLUGIN_LOCAL_READY_LABEL, tone: "sky" };
  return { label: PLUGIN_STATIC_UNVERIFIED_LABEL, tone: "neutral" };
}

function defaultCheckedStepIds(steps: readonly PluginSetupPlanStep[]): string[] {
  return sanitizeConfirmStepIds(
    steps
      .filter((s) => s.kind === "inherit_assistant" && s.safeAuto === true && s.mayIncurCost !== true)
      .map((s) => s.id),
  );
}

function renderCardIcon(action: PluginSetupCard["action"]) {
  if (action === "sealed_secret") return <Lock size={15} aria-hidden="true" />;
  if (action === "review") return <Sparkles size={15} aria-hidden="true" />;
  if (action === "local_runtime") return <Wrench size={15} aria-hidden="true" />;
  return <Blocks size={15} aria-hidden="true" />;
}

function isCardLiveProbeUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { httpStatus?: unknown; code?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  const msg = typeof rec.message === "string" ? rec.message : "";
  return code === "unsupported" || rec.httpStatus === 400 || /不支持.*目录|unsupported/i.test(msg);
}

export const AssistantPluginSetupCard = memo(function AssistantPluginSetupCard({
  card,
  serverConnected: serverConnectedProp,
  deviceId: deviceIdProp,
  onOpenDetails,
  onDiagnose,
  onPrepare,
  onApply,
  onSaveSecret,
}: AssistantPluginSetupCardProps) {
  const toast = useToast();
  const executionMode = assistantConfigStore.use((s) => s.config?.executionMode);
  const server = settingsStore.use((s) => s.server);
  const localHostId = localHostIdStore.use((s) => s);
  const devices = liveStore.use((s) => s.devices);

  const serverConnected = serverConnectedProp ?? Boolean(server);
  const effectiveDeviceId = useMemo(() => {
    if (deviceIdProp) return deviceIdProp;
    if (localHostId && devices[localHostId]?.online) return localHostId;
    return Object.values(devices).find((d) => d.kind === "host" && d.online)?.id;
  }, [deviceIdProp, devices, localHostId]);

  const entry = useMemo(() => getOfficialAssistantPluginMeta(card.pluginId), [card.pluginId]);
  const primarySecretField = useMemo(() => {
    const found = (entry?.configFields ?? []).find((f) => f.type === "secret");
    return found ?? { key: "apiKey", label: "服务密钥", placeholder: "输入密钥（密封保存）" };
  }, [entry?.configFields]);

  const [secretExpanded, setSecretExpanded] = useState(false);
  const [secretDraft, setSecretDraft] = useState("");
  const [savingSecret, setSavingSecret] = useState(false);
  const [secretSavedNotice, setSecretSavedNotice] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [includeLiveProbe, setIncludeLiveProbe] = useState(false);
  const [probeNotice, setProbeNotice] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<PluginSetupDiagnosis | null>(null);
  const [plan, setPlan] = useState<PluginSetupPlan | null>(null);
  const [selectedStepIds, setSelectedStepIds] = useState<string[]>([]);
  const [requestId, setRequestId] = useState("");
  const [applyResult, setApplyResult] = useState<PluginSetupApplyResult | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Pure local state reset on card identity change; never issues network calls automatically.
  useEffect(() => {
    setSecretExpanded(false);
    setSecretDraft("");
    setSecretSavedNotice(null);
    setIncludeLiveProbe(false);
    setProbeNotice(null);
    setDiagnosis(null);
    setPlan(null);
    setSelectedStepIds([]);
    setRequestId("");
    setApplyResult(null);
    setConflictNotice(null);
    setErrorMsg(null);
  }, [card.pluginId, card.action]);

  const effectiveVerificationLevel: PluginVerificationLevel =
    applyResult?.diagnosis?.verificationLevel ??
    diagnosis?.verificationLevel ??
    (secretSavedNotice && card.verificationLevel === "unverified" ? "static_config" : card.verificationLevel);
  const verifyBadge = useMemo(
    () => formatPluginSetupVerificationBadge(effectiveVerificationLevel),
    [effectiveVerificationLevel],
  );

  const handleOpenDetails = useCallback(() => {
    if (onOpenDetails) {
      onOpenDetails(card.pluginId);
      return;
    }
    openSettingsFrame("plugins", "plugins");
  }, [card.pluginId, onOpenDetails]);

  const handleCheckStatus = useCallback(async () => {
    if (checking || !serverConnected) return;
    setChecking(true);
    setErrorMsg(null);
    try {
      const diagnoseFn = onDiagnose ?? diagnosePluginSetup;
      const diag = await diagnoseFn(card.pluginId, {
        ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
        ...(entry ? { entry } : {}),
      });
      setDiagnosis(diag);
    } catch (err) {
      const msg = (err as Error).message || "检查扩展状态失败";
      setErrorMsg(msg);
      toast(msg, true);
    } finally {
      setChecking(false);
    }
  }, [card.pluginId, checking, effectiveDeviceId, entry, onDiagnose, serverConnected, toast]);

  const liveProbeUnsupported = useMemo(() => {
    const hasFields = (entry?.configFields ?? []).some((f) => f.key === "apiKey" || f.key === "baseUrl");
    return !hasFields || executionMode === "acp";
  }, [entry?.configFields, executionMode]);

  const handlePrepare = useCallback(
    async (probeOverride?: boolean) => {
      if (preparing || !serverConnected) return;
      const wantProbe = !liveProbeUnsupported && (probeOverride !== undefined ? probeOverride : includeLiveProbe);
      setPreparing(true);
      setErrorMsg(null);
      setProbeNotice(null);
      setConflictNotice(null);
      setApplyResult(null);
      try {
        const prepareFn = onPrepare ?? preparePluginSetup;
        let nextPlan: PluginSetupPlan;
        try {
          nextPlan = await prepareFn(card.pluginId, {
            goal: card.goal,
            ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
            ...(wantProbe ? { includeLiveProbe: true } : {}),
            ...(entry ? { entry } : {}),
          });
        } catch (prepErr) {
          if (wantProbe && isCardLiveProbeUnsupportedError(prepErr)) {
            setIncludeLiveProbe(false);
            setProbeNotice("当前执行方式或服务商暂不支持模型目录联网探测，已自动切换为安全离线检查。");
            nextPlan = await prepareFn(card.pluginId, {
              goal: card.goal,
              ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
              ...(entry ? { entry } : {}),
            });
          } else {
            throw prepErr;
          }
        }
        if (nextPlan.diagnosis) setDiagnosis(nextPlan.diagnosis);
        setPlan(nextPlan);
        setSelectedStepIds(defaultCheckedStepIds(nextPlan.steps));
        setRequestId(createPluginSetupRequestId(card.pluginId, nextPlan.planId, nextPlan.planRev));
      } catch (err) {
        const msg = (err as Error).message || "生成设置方案失败";
        setErrorMsg(msg);
        toast(msg, true);
      } finally {
        setPreparing(false);
      }
    },
    [card.goal, card.pluginId, effectiveDeviceId, entry, includeLiveProbe, liveProbeUnsupported, onPrepare, preparing, serverConnected, toast],
  );

  const toggleStep = useCallback(
    (step: PluginSetupPlanStep, checked: boolean) => {
      if (!isPluginSetupStepApplicable(step)) return;
      setSelectedStepIds((prev) => {
        const rawNext = checked
          ? prev.includes(step.id)
            ? prev
            : [...prev, step.id]
          : prev.filter((id) => id !== step.id);
        const next = sanitizeConfirmStepIds(rawNext);
        if (plan) setRequestId(createPluginSetupRequestId(card.pluginId, plan.planId, plan.planRev));
        return next;
      });
    },
    [card.pluginId, plan],
  );

  const handleApply = useCallback(async () => {
    if (!plan || applying || !serverConnected) return;
    if (isPluginSetupPlanExpired(plan)) {
      setConflictNotice("当前设置方案已过期，请点击「重新生成方案」后再确认应用。");
      return;
    }
    const applicableIds = new Set(plan.steps.filter(isPluginSetupStepApplicable).map((s) => s.id));
    const confirmStepIds = sanitizeConfirmStepIds(selectedStepIds.filter((id) => applicableIds.has(id)));
    if (confirmStepIds.length === 0) return;

    setApplying(true);
    setErrorMsg(null);
    setConflictNotice(null);
    try {
      const stableReqId = requestId || createPluginSetupRequestId(card.pluginId, plan.planId, plan.planRev);
      if (!requestId) setRequestId(stableReqId);
      const applyFn = onApply ?? applyPluginSetup;
      const res = await applyFn(card.pluginId, {
        planId: plan.planId,
        planRev: plan.planRev,
        requestId: stableReqId,
        confirmStepIds,
        ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
      });
      setApplyResult(res);
      setDiagnosis(res.diagnosis);
      if (res.summary) toast(res.summary, !res.ok);
      if (res.changed) void loadAssistantSettings().catch(() => {});
    } catch (err) {
      if (err instanceof PluginSetupConflictError) {
        setConflictNotice("设置方案已过期或状态已变化，请重新生成方案后再应用。");
      } else {
        const msg = (err as Error).message || "应用设置方案失败";
        setErrorMsg(msg);
        toast(msg, true);
      }
    } finally {
      setApplying(false);
    }
  }, [applying, card.pluginId, effectiveDeviceId, onApply, plan, requestId, selectedStepIds, serverConnected, toast]);

  const handleSaveSealedSecret = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault();
      const clean = secretDraft.trim();
      if (!clean || savingSecret || !serverConnected) return;
      setSavingSecret(true);
      setErrorMsg(null);
      try {
        if (onSaveSecret) {
          await onSaveSecret(card.pluginId, primarySecretField.key, clean);
        } else {
          await saveAssistantPluginConfig(card.pluginId, {
            secrets: { [primarySecretField.key]: clean },
          });
        }
        setSecretDraft("");
        setSecretExpanded(false);
        const notice = `已密封保存「${primarySecretField.label}」（尚未联网验证，可在扩展详情执行联网测试）`;
        setSecretSavedNotice(notice);
        toast(`已密封保存「${primarySecretField.label}」`);
      } catch (err) {
        const msg = (err as Error).message || "保存密封密钥失败";
        setErrorMsg(msg);
        toast(msg, true);
      } finally {
        setSavingSecret(false);
      }
    },
    [card.pluginId, onSaveSecret, primarySecretField.key, primarySecretField.label, savingSecret, secretDraft, serverConnected, toast],
  );

  const planExpired = isPluginSetupPlanExpired(plan);
  const applicableSteps = useMemo(() => (plan ? plan.steps.filter(isPluginSetupStepApplicable) : []), [plan]);
  const canApply = Boolean(
    plan &&
      !plan.legacyFallback &&
      applicableSteps.length > 0 &&
      !planExpired &&
      !conflictNotice &&
      selectedStepIds.length > 0 &&
      !applying &&
      serverConnected,
  );
  const showSecretTrigger =
    (card.action === "sealed_secret" && card.requiresSealedSecret) || Boolean(diagnosis?.needsHumanSecret);

  return (
    <section
      className="asst-plugin-setup-card"
      data-testid={`assistant-plugin-setup-card-${card.pluginId}`}
      data-plugin-setup-action={card.action}
      aria-label={card.title}
      style={{
        width: "100%",
        maxWidth: 520,
        marginTop: 6,
        padding: "11px 13px",
        borderRadius: 12,
        background: "var(--surface)",
        border: "1px solid var(--divider)",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
          <span
            style={{
              width: 28,
              height: 28,
              borderRadius: 8,
              background: "var(--accent-soft)",
              color: "var(--accent-text)",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
            aria-hidden="true"
          >
            {renderCardIcon(card.action)}
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span
                style={{
                  fontSize: "calc(13px * var(--ts, 1))",
                  fontWeight: 700,
                  color: "var(--ink)",
                  overflowWrap: "anywhere",
                }}
              >
                {card.title}
              </span>
              {entry && entry.nameZh !== card.title ? (
                <span style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--muted)" }}>{entry.nameZh}</span>
              ) : null}
            </div>
          </div>
        </div>
        <span data-testid="assistant-plugin-setup-verify-badge" style={{ flexShrink: 0 }}>
          <PocketBadge tone={verifyBadge.tone}>{verifyBadge.label}</PocketBadge>
        </span>
      </div>

      <p
        style={{
          margin: 0,
          fontSize: "calc(12px * var(--ts, 1))",
          lineHeight: 1.5,
          color: "var(--muted)",
          overflowWrap: "anywhere",
        }}
      >
        {card.summary}
      </p>

      {card.mayIncurCost ? (
        <div
          data-testid="assistant-plugin-setup-cost-hint"
          style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}
        >
          提示：启用或联网调用可能产生模型调用费用。
        </div>
      ) : null}

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {showSecretTrigger ? (
          <PocketButton
            size="sm"
            variant={secretExpanded ? "ghost" : "primary"}
            disabled={!serverConnected}
            data-testid="assistant-plugin-setup-open-secret-btn"
            onClick={() => {
              setSecretExpanded((v) => !v);
              setErrorMsg(null);
            }}
          >
            <Lock size={12} />
            <span>{secretExpanded ? "收起密钥框" : "填写密封密钥"}</span>
          </PocketButton>
        ) : null}

        {card.action === "review" ? (
          <PocketButton
            size="sm"
            variant="primary"
            disabled={preparing || !serverConnected}
            data-testid="assistant-plugin-setup-prepare-btn"
            onClick={() => void handlePrepare()}
          >
            {preparing ? <RefreshCw size={12} className="pk-spin" /> : <Sparkles size={12} />}
            <span>{preparing ? "生成方案中…" : plan ? "重新查看方案" : "查看并应用设置"}</span>
          </PocketButton>
        ) : null}

        {card.action === "local_runtime" || card.action === "open_details" ? (
          <PocketButton
            size="sm"
            variant="soft"
            disabled={checking || !serverConnected}
            data-testid="assistant-plugin-setup-diagnose-btn"
            onClick={() => void handleCheckStatus()}
          >
            {checking ? <RefreshCw size={12} className="pk-spin" /> : <RefreshCw size={12} />}
            <span>{checking ? "检查中…" : "检查状态"}</span>
          </PocketButton>
        ) : null}

        <PocketButton
          size="sm"
          variant={card.action === "local_runtime" || card.action === "open_details" ? "primary" : "ghost"}
          data-testid="assistant-plugin-setup-open-details-btn"
          onClick={handleOpenDetails}
        >
          <ExternalLink size={12} />
          <span>打开扩展详情</span>
        </PocketButton>
      </div>

      {secretExpanded ? (
        <form
          data-testid="assistant-plugin-setup-secret-box"
          onSubmit={(e) => void handleSaveSealedSecret(e)}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 6,
            padding: "9px 10px",
            borderRadius: 9,
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
            <Lock size={12} aria-hidden="true" />
            <span>密封密钥 · {primarySecretField.label}</span>
          </div>
          <span style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--muted)" }}>
            密钥仅直传密封保存接口，不写入对话记录，保存后立即清空输入框。
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <PocketInput
              type="password"
              autoComplete="new-password"
              value={secretDraft}
              placeholder={primarySecretField.placeholder || "输入密钥（密封保存）"}
              aria-label={primarySecretField.label}
              data-testid="assistant-plugin-setup-secret-input"
              onChange={(e) => setSecretDraft(e.target.value)}
            />
            <PocketButton
              type="submit"
              size="sm"
              variant="primary"
              disabled={!secretDraft.trim() || savingSecret || !serverConnected}
              data-testid="assistant-plugin-setup-secret-save-btn"
            >
              {savingSecret ? "保存中…" : "密封保存"}
            </PocketButton>
          </div>
        </form>
      ) : null}

      {secretSavedNotice ? (
        <div
          data-testid="assistant-plugin-setup-secret-saved"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "7px 9px",
            borderRadius: 8,
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
            fontSize: "calc(11.5px * var(--ts, 1))",
            color: "var(--ink)",
          }}
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          <span>{secretSavedNotice}</span>
        </div>
      ) : null}

      {diagnosis && !plan ? (
        <div
          data-testid="assistant-plugin-setup-diagnosis"
          style={{
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
            fontSize: "calc(12px * var(--ts, 1))",
            color: "var(--ink)",
            overflowWrap: "anywhere",
          }}
        >
          {diagnosis.summary}
        </div>
      ) : null}

      {plan ? (
        <div
          data-testid="assistant-plugin-setup-plan"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 7,
            paddingTop: 8,
            borderTop: "1px solid var(--divider)",
          }}
        >
          {diagnosis?.summary ? (
            <div style={{ fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
              {diagnosis.summary}
            </div>
          ) : null}
          {plan.legacyFallback ? (
            <div style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}>
              当前中继版本暂未提供自动引导接口，已展示本地状态预览，可前往扩展详情手动设置。
            </div>
          ) : null}

          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            {plan.steps.map((step) => {
              const applicable = isPluginSetupStepApplicable(step);
              const checked = selectedStepIds.includes(step.id);
              return (
                <div
                  key={step.id}
                  data-testid={`assistant-plugin-setup-step-${step.id}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "6px 9px",
                    borderRadius: 8,
                    background: "var(--surface-2)",
                    border: "1px solid var(--divider)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: 1 }}>
                    {applicable ? (
                      <PocketCheckbox
                        checked={checked}
                        disabled={applying || planExpired || Boolean(conflictNotice)}
                        ariaLabel={step.title}
                        onCheckedChange={(next) => toggleStep(step, next)}
                      />
                    ) : step.kind === "request_secret" ? (
                      <Lock size={12} aria-hidden="true" style={{ color: "var(--muted)", flexShrink: 0 }} />
                    ) : (
                      <Wrench size={12} aria-hidden="true" style={{ color: "var(--muted)", flexShrink: 0 }} />
                    )}
                    <span style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--ink)", overflowWrap: "anywhere" }}>
                      {step.title}
                    </span>
                  </div>
                  <span style={{ flexShrink: 0 }}>
                    {step.mayIncurCost ? (
                      <PocketBadge tone="warn">可能产生费用</PocketBadge>
                    ) : step.kind === "inherit_assistant" ? (
                      <PocketBadge tone="mint">安全自动</PocketBadge>
                    ) : applicable ? (
                      <PocketBadge tone="sky">需勾选确认</PocketBadge>
                    ) : (
                      <PocketBadge tone="neutral">需手动处理</PocketBadge>
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          {!plan.legacyFallback ? (
            <div
              data-testid="assistant-plugin-setup-probe-toggle"
              style={{ display: "flex", alignItems: "center", gap: 7, fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}
            >
              <PocketCheckbox
                checked={!liveProbeUnsupported && includeLiveProbe}
                disabled={preparing || applying || liveProbeUnsupported}
                ariaLabel="附带联网探测步骤"
                onCheckedChange={(next) => {
                  setIncludeLiveProbe(next);
                  void handlePrepare(next);
                }}
              />
              <span>
                {liveProbeUnsupported
                  ? "当前模式或本地扩展无需模型目录联网探测（已默认离线校验）"
                  : "附带联网探测步骤（按需勾选，可能产生轻量上游请求）"}
              </span>
            </div>
          ) : null}

          {probeNotice ? (
            <div
              data-testid="assistant-plugin-setup-probe-notice"
              style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}
            >
              {probeNotice}
            </div>
          ) : null}

          {planExpired || conflictNotice ? (
            <div
              data-testid="assistant-plugin-setup-expired-banner"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
                padding: "7px 9px",
                borderRadius: 8,
                background: "var(--surface-2)",
                border: "1px solid var(--divider)",
                fontSize: "calc(11.5px * var(--ts, 1))",
                color: "var(--ink)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <AlertTriangle size={12} aria-hidden="true" />
                <span>{conflictNotice || "当前设置方案已过期，请重新生成方案后再应用。"}</span>
              </span>
              <PocketButton
                size="sm"
                variant="soft"
                disabled={preparing}
                data-testid="assistant-plugin-setup-regenerate-btn"
                onClick={() => void handlePrepare()}
              >
                <RefreshCw size={12} />
                <span>重新生成方案</span>
              </PocketButton>
            </div>
          ) : null}

          {applicableSteps.length > 0 && !plan.legacyFallback ? (
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
              <PocketButton
                size="sm"
                variant="primary"
                disabled={!canApply}
                data-testid="assistant-plugin-setup-apply-btn"
                onClick={() => void handleApply()}
              >
                {applying ? "应用中…" : "确认应用"}
              </PocketButton>
            </div>
          ) : null}
        </div>
      ) : null}

      {applyResult ? (
        <div
          data-testid="assistant-plugin-setup-apply-summary"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexWrap: "wrap",
            padding: "7px 9px",
            borderRadius: 8,
            background: applyResult.ok ? "var(--mint-soft)" : "var(--surface-2)",
            color: applyResult.ok ? "var(--mint-text)" : "var(--ink)",
            border: "1px solid var(--divider)",
            fontSize: "calc(12px * var(--ts, 1))",
          }}
        >
          <CheckCircle2 size={13} aria-hidden="true" />
          <span>{applyResult.summary}</span>
          {!applyResult.changed ? <PocketBadge tone="neutral">未产生变更</PocketBadge> : null}
        </div>
      ) : null}

      {errorMsg ? (
        <div
          data-testid="assistant-plugin-setup-error"
          style={{
            padding: "7px 9px",
            borderRadius: 8,
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
            fontSize: "calc(11.5px * var(--ts, 1))",
            color: "var(--blush-text)",
          }}
        >
          {errorMsg}
        </div>
      ) : null}
    </section>
  );
});
