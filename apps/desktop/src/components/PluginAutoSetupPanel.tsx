import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Lock, RefreshCw, Sparkles, Wand2, Wrench } from "lucide-react";
import type { OfficialAssistantPluginCatalogEntry } from "@herdr-pocket/protocol";
import { assistantConfigStore } from "../lib/assistant";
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
  PLUGIN_VERIFIED_LIVE_LABEL,
  resolvePluginVerificationStatus,
  type AssistantPluginConfigWithReuse,
  type AssistantPluginHealthWithReuse,
} from "../lib/pluginZeroBurdenHelper";
import { PocketBadge, PocketButton, PocketCheckbox, PocketInput, useToast } from "./PocketUI";

export interface PluginAutoSetupPanelProps {
  entry: OfficialAssistantPluginCatalogEntry;
  enabled: boolean;
  savedCfg?: AssistantPluginConfigWithReuse;
  activeHealth?: AssistantPluginHealthWithReuse;
  serverConnected: boolean;
  deviceId?: string;
  onSaveSecret?: (fieldKey: string, secretValue: string) => Promise<void>;
  onApplied?: (res: PluginSetupApplyResult) => Promise<void> | void;
}

/**
 * Only `inherit_assistant` (`safeAuto: true`) is pre-checked by default.
 * `enable_plugin` and `live_probe` MUST be independently checked by the user before applying.
 * `request_secret` and `local_runtime` are guidance-only and never submitted in `confirmStepIds`.
 */
function defaultCheckedStepIds(steps: readonly PluginSetupPlanStep[]): string[] {
  return sanitizeConfirmStepIds(
    steps
      .filter((s) => s.kind === "inherit_assistant" && s.safeAuto === true && s.mayIncurCost !== true)
      .map((s) => s.id),
  );
}

function isLiveProbeUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { httpStatus?: unknown; status?: unknown; code?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  const msg = typeof rec.message === "string" ? rec.message : "";
  return code === "unsupported" || rec.httpStatus === 400 || /不支持.*目录|unsupported/i.test(msg);
}

/**
 * In-place guided setup panel rendered inside `SdkPluginDetailView`.
 * Never closes SettingsFrame, never injects messages into Assistant main chat,
 * and saves required secrets only through an isolated sealed password field.
 */
export function PluginAutoSetupPanel({
  entry,
  enabled,
  savedCfg,
  activeHealth,
  serverConnected,
  deviceId,
  onSaveSecret,
  onApplied,
}: PluginAutoSetupPanelProps) {
  const toast = useToast();
  const executionMode = assistantConfigStore.use((s) => s.config?.executionMode);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [savingSecret, setSavingSecret] = useState(false);
  const [includeLiveProbe, setIncludeLiveProbe] = useState(false);
  const [probeNotice, setProbeNotice] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<PluginSetupDiagnosis | null>(null);
  const [plan, setPlan] = useState<PluginSetupPlan | null>(null);
  const [selectedStepIds, setSelectedStepIds] = useState<string[]>([]);
  const [requestId, setRequestId] = useState<string>("");
  const [applyResult, setApplyResult] = useState<PluginSetupApplyResult | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [secretDraft, setSecretDraft] = useState("");

  useEffect(() => {
    setExpanded(false);
    setIncludeLiveProbe(false);
    setProbeNotice(null);
    setDiagnosis(null);
    setPlan(null);
    setSelectedStepIds([]);
    setRequestId("");
    setApplyResult(null);
    setConflictNotice(null);
    setErrorMsg(null);
    setSecretDraft("");
  }, [entry.id]);

  const primarySecretField = useMemo(() => {
    const found = (entry.configFields ?? []).find((f) => f.type === "secret");
    return found ?? { key: "apiKey", label: "服务密钥", placeholder: "输入密钥（密封保存）" };
  }, [entry.configFields]);

  const verificationStatus = useMemo(() => {
    const diagLevel = diagnosis?.verificationLevel;
    return resolvePluginVerificationStatus({
      health: diagLevel
        ? { ...(activeHealth ?? { ok: true, state: "ready", message: "" }), verificationLevel: diagLevel }
        : activeHealth,
      inheritedFromAssistant: diagnosis?.canReuseAssistant ?? savedCfg?.inheritedFromAssistant,
      hasExplicitConfig: Boolean(
        Object.keys(savedCfg?.values ?? {}).length > 0 ||
          Object.values(savedCfg?.secrets ?? {}).some((s) => s?.set),
      ),
    });
  }, [activeHealth, diagnosis, savedCfg]);

  const hasProbeableModelFields = useMemo(
    () => (entry.configFields ?? []).some((f) => f.key === "apiKey" || f.key === "baseUrl"),
    [entry.configFields],
  );
  const hasExplicitPluginSecret = useMemo(
    () => Object.values(savedCfg?.secrets ?? {}).some((s) => s?.set === true),
    [savedCfg?.secrets],
  );
  const liveProbeUnsupported = !hasProbeableModelFields || (executionMode === "acp" && !hasExplicitPluginSecret);

  const runDiagnoseAndPrepare = useCallback(
    async (probeOverride?: boolean) => {
      const wantProbe = !liveProbeUnsupported && (probeOverride !== undefined ? probeOverride : includeLiveProbe);
      setExpanded(true);
      setLoading(true);
      setErrorMsg(null);
      setProbeNotice(null);
      setConflictNotice(null);
      setApplyResult(null);
      try {
        const diag = await diagnosePluginSetup(entry.id, {
          deviceId,
          entry,
          enabled,
          savedConfig: savedCfg,
          fallbackHealth: activeHealth,
        });
        setDiagnosis(diag);
        let nextPlan: PluginSetupPlan;
        try {
          nextPlan = await preparePluginSetup(entry.id, {
            goal: enabled ? "configure" : "configure_and_enable",
            deviceId,
            ...(wantProbe ? { includeLiveProbe: true } : {}),
            entry,
            enabled,
            savedConfig: savedCfg,
            fallbackHealth: activeHealth,
            fallbackDiagnosis: diag,
          });
        } catch (prepErr) {
          if (wantProbe && isLiveProbeUnsupportedError(prepErr)) {
            setIncludeLiveProbe(false);
            setProbeNotice("当前执行方式或服务商暂不支持模型目录联网探测，已自动切换为安全离线检查。");
            nextPlan = await preparePluginSetup(entry.id, {
              goal: enabled ? "configure" : "configure_and_enable",
              deviceId,
              entry,
              enabled,
              savedConfig: savedCfg,
              fallbackHealth: activeHealth,
              fallbackDiagnosis: diag,
            });
          } else {
            throw prepErr;
          }
        }
        if (nextPlan.diagnosis) {
          setDiagnosis(nextPlan.diagnosis);
        }
        setPlan(nextPlan);
        setSelectedStepIds(defaultCheckedStepIds(nextPlan.steps));
        setRequestId(createPluginSetupRequestId(entry.id, nextPlan.planId, nextPlan.planRev));
      } catch (err) {
        const msg = (err as Error).message || "检查扩展状态失败";
        setErrorMsg(msg);
        toast(msg, true);
      } finally {
        setLoading(false);
      }
    },
    [activeHealth, deviceId, enabled, entry, includeLiveProbe, liveProbeUnsupported, savedCfg, toast],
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
        if (plan) {
          setRequestId(createPluginSetupRequestId(entry.id, plan.planId, plan.planRev));
        }
        return next;
      });
    },
    [entry.id, plan],
  );

  const handleApply = useCallback(async () => {
    if (!plan) return;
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
      const stableReqId = requestId || createPluginSetupRequestId(entry.id, plan.planId, plan.planRev);
      if (!requestId) setRequestId(stableReqId);
      const res = await applyPluginSetup(entry.id, {
        planId: plan.planId,
        planRev: plan.planRev,
        requestId: stableReqId,
        confirmStepIds,
        ...(deviceId ? { deviceId } : {}),
      });
      setApplyResult(res);
      setDiagnosis(res.diagnosis);
      if (res.summary) {
        toast(res.summary, !res.ok);
      }
      await onApplied?.(res);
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
  }, [deviceId, entry.id, onApplied, plan, requestId, selectedStepIds, toast]);

  const handleSaveIsolatedSecret = useCallback(async () => {
    const clean = secretDraft.trim();
    if (!clean || !onSaveSecret) return;
    setSavingSecret(true);
    setErrorMsg(null);
    try {
      await onSaveSecret(primarySecretField.key, clean);
      setSecretDraft("");
      toast(`已密封保存「${primarySecretField.label}」`);
      await runDiagnoseAndPrepare();
    } catch (err) {
      const msg = (err as Error).message || "保存密钥失败";
      setErrorMsg(msg);
      toast(msg, true);
    } finally {
      setSavingSecret(false);
    }
  }, [onSaveSecret, primarySecretField.key, primarySecretField.label, runDiagnoseAndPrepare, secretDraft, toast]);

  const planExpired = isPluginSetupPlanExpired(plan);
  const applicableSteps = useMemo(() => (plan ? plan.steps.filter(isPluginSetupStepApplicable) : []), [plan]);
  const canSubmitApply = Boolean(
    plan &&
      !plan.legacyFallback &&
      applicableSteps.length > 0 &&
      !planExpired &&
      !conflictNotice &&
      selectedStepIds.length > 0 &&
      !applying,
  );

  return (
    <div
      className="sdk-detail-section"
      data-testid="plugin-auto-setup-panel"
      style={{
        padding: "12px 14px",
        borderRadius: 12,
        background: "var(--surface-2)",
        border: "1px solid var(--divider)",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Wand2 size={14} aria-hidden="true" />
            <span style={{ fontSize: "calc(13px * var(--ts, 1))", fontWeight: 700, color: "var(--ink)" }}>
              小羊原地辅助设置
            </span>
            {verificationStatus ? (
              <span data-testid={`plugin-auto-setup-verify-badge-${entry.id}`}>
                <PocketBadge tone={verificationStatus.tone}>{verificationStatus.label}</PocketBadge>
              </span>
            ) : null}
          </div>
          <span style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}>
            原地检查依赖与参数，按步骤确认生效；不关闭当前页面，也不向小羊主对话发送消息。
          </span>
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {expanded ? (
            <PocketButton
              size="sm"
              variant="ghost"
              data-testid="plugin-auto-setup-collapse-btn"
              onClick={() => setExpanded(false)}
            >
              收起
            </PocketButton>
          ) : null}
          <PocketButton
            size="sm"
            variant="soft"
            disabled={loading || !serverConnected}
            data-testid="plugin-auto-setup-btn"
            onClick={() => void runDiagnoseAndPrepare()}
          >
            {loading ? <RefreshCw size={12} className="pk-spin" /> : <Sparkles size={12} />}
            <span>{loading ? "检查中…" : "让小羊帮我配好"}</span>
          </PocketButton>
        </div>
      </div>

      {expanded && errorMsg ? (
        <div
          data-testid="plugin-auto-setup-error"
          style={{
            fontSize: "calc(12px * var(--ts, 1))",
            color: "var(--blush-text)",
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--surface)",
            border: "1px solid var(--divider)",
          }}
        >
          {errorMsg}
        </div>
      ) : null}

      {expanded && diagnosis ? (
        <div
          data-testid="plugin-auto-setup-plan"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            paddingTop: 8,
            borderTop: "1px solid var(--divider)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <span
              data-testid="plugin-auto-setup-diagnosis-summary"
              style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--ink)", fontWeight: 600 }}
            >
              {diagnosis.summary}
            </span>
            {diagnosis.verificationLevel === "live_verified" ? (
              <span data-testid="plugin-auto-setup-live-verified">
                <PocketBadge tone="mint">{PLUGIN_VERIFIED_LIVE_LABEL}</PocketBadge>
              </span>
            ) : null}
          </div>

          {diagnosis.legacyFallback ? (
            <div
              data-testid="plugin-auto-setup-legacy-fallback"
              style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}
            >
              当前中继版本暂未提供自动引导接口，已展示本地状态检查结果，你仍可直接在下方表单中保存与测试。
            </div>
          ) : null}

          {diagnosis.optionalEnhancements.length > 0 ? (
            <div
              data-testid="plugin-auto-setup-optional-enhancements"
              style={{
                fontSize: "calc(11.5px * var(--ts, 1))",
                color: "var(--muted)",
                padding: "7px 10px",
                borderRadius: 8,
                background: "var(--surface)",
                border: "1px solid var(--divider)",
              }}
            >
              {diagnosis.optionalEnhancements.map((opt) => (
                <div key={opt.dependencyId}>
                  可选增强：可按需开启「{opt.label}」解锁进阶能力
                  {opt.mayIncurCost ? "（可能产生云端模型费用，默认不自动开启）" : ""}
                </div>
              ))}
            </div>
          ) : null}

          {plan && plan.steps.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {plan.steps.map((step) => {
                const applicable = isPluginSetupStepApplicable(step);
                const checked = selectedStepIds.includes(step.id);
                return (
                  <div
                    key={step.id}
                    data-testid={`plugin-auto-setup-step-${step.id}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "7px 10px",
                      borderRadius: 8,
                      background: "var(--surface)",
                      border: "1px solid var(--divider)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                      {applicable ? (
                        <PocketCheckbox
                          checked={checked}
                          disabled={applying || planExpired || Boolean(conflictNotice)}
                          ariaLabel={step.title}
                          onCheckedChange={(next) => toggleStep(step, next)}
                        />
                      ) : step.kind === "request_secret" ? (
                        <Lock size={13} aria-hidden="true" style={{ color: "var(--muted)", flexShrink: 0 }} />
                      ) : (
                        <Wrench size={13} aria-hidden="true" style={{ color: "var(--muted)", flexShrink: 0 }} />
                      )}
                      <span style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--ink)" }}>
                        {step.title}
                      </span>
                    </div>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      {step.mayIncurCost ? (
                        <PocketBadge tone="warn">可能产生费用</PocketBadge>
                      ) : step.kind === "inherit_assistant" ? (
                        <PocketBadge tone="mint">安全自动</PocketBadge>
                      ) : applicable ? (
                        <PocketBadge tone="sky">需勾选确认</PocketBadge>
                      ) : (
                        <PocketBadge tone="neutral">需手动处理</PocketBadge>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          {!plan?.legacyFallback ? (
            <div
              data-testid="plugin-auto-setup-probe-option"
              style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}
            >
              <PocketCheckbox
                checked={!liveProbeUnsupported && includeLiveProbe}
                disabled={loading || applying || liveProbeUnsupported}
                ariaLabel="方案中附带联网探测步骤"
                onCheckedChange={(next) => {
                  setIncludeLiveProbe(next);
                  void runDiagnoseAndPrepare(next);
                }}
              />
              <span>
                {liveProbeUnsupported
                  ? "当前模式或本地扩展无需模型目录联网探测（已默认离线校验）"
                  : "方案中附带联网探测步骤（按需勾选，可能发起一次轻量上游请求）"}
              </span>
            </div>
          ) : null}

          {probeNotice ? (
            <div
              data-testid="plugin-auto-setup-probe-notice"
              style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}
            >
              {probeNotice}
            </div>
          ) : null}

          {diagnosis.needsHumanSecret ? (
            <div
              data-testid="plugin-auto-setup-secret-box"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                padding: "9px 10px",
                borderRadius: 8,
                background: "var(--surface)",
                border: "1px solid var(--divider)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "calc(12px * var(--ts, 1))", fontWeight: 600, color: "var(--ink)" }}>
                <Lock size={13} aria-hidden="true" />
                <span>独立密封密钥框 · {primarySecretField.label}</span>
              </div>
              <span style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--muted)" }}>
                密钥仅直接加密提交至扩展保存接口，绝不进入小羊对话记录或日志。
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <PocketInput
                  type="password"
                  autoComplete="off"
                  value={secretDraft}
                  placeholder={primarySecretField.placeholder || "输入密钥"}
                  data-testid="plugin-auto-setup-secret-input"
                  onChange={(e) => setSecretDraft(e.target.value)}
                />
                <PocketButton
                  size="sm"
                  variant="primary"
                  disabled={!secretDraft.trim() || savingSecret || !onSaveSecret}
                  data-testid="plugin-auto-setup-secret-save-btn"
                  onClick={() => void handleSaveIsolatedSecret()}
                >
                  {savingSecret ? "保存中…" : "密封保存"}
                </PocketButton>
              </div>
            </div>
          ) : null}

          {planExpired || conflictNotice ? (
            <div
              data-testid="plugin-auto-setup-expired-banner"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
                padding: "8px 10px",
                borderRadius: 8,
                background: "var(--surface)",
                border: "1px solid var(--divider)",
                fontSize: "calc(12px * var(--ts, 1))",
                color: "var(--ink)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <AlertTriangle size={13} aria-hidden="true" />
                <span>{conflictNotice || "当前设置方案已过期，请重新生成方案后再应用。"}</span>
              </span>
              <PocketButton
                size="sm"
                variant="soft"
                disabled={loading}
                data-testid="plugin-auto-setup-regenerate-btn"
                onClick={() => void runDiagnoseAndPrepare()}
              >
                <RefreshCw size={12} />
                <span>重新生成方案</span>
              </PocketButton>
            </div>
          ) : null}

          {applyResult ? (
            <div
              data-testid="plugin-auto-setup-summary"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
                padding: "8px 10px",
                borderRadius: 8,
                background: applyResult.ok ? "var(--mint-soft)" : "var(--surface)",
                color: applyResult.ok ? "var(--mint-text)" : "var(--ink)",
                border: "1px solid var(--divider)",
                fontSize: "calc(12px * var(--ts, 1))",
              }}
            >
              <CheckCircle2 size={13} aria-hidden="true" />
              <span>{applyResult.summary}</span>
              {!applyResult.changed ? <PocketBadge tone="neutral">未产生变更</PocketBadge> : null}
              {applyResult.diagnosis.verificationLevel === "live_verified" ? (
                <PocketBadge tone="mint">{PLUGIN_VERIFIED_LIVE_LABEL}</PocketBadge>
              ) : null}
            </div>
          ) : null}

          {applicableSteps.length > 0 && !plan?.legacyFallback ? (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
              <PocketButton
                size="sm"
                variant="ghost"
                disabled={loading || applying}
                onClick={() => void runDiagnoseAndPrepare()}
              >
                重新检查
              </PocketButton>
              <PocketButton
                size="sm"
                variant="primary"
                disabled={!canSubmitApply}
                data-testid="plugin-auto-setup-apply-btn"
                onClick={() => void handleApply()}
              >
                {applying ? "应用中…" : "一键应用"}
              </PocketButton>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
