import { useEffect, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronRight, Sparkles, Wrench } from "lucide-react";
import {
  getOfficialAssistantPluginMeta,
  type AssistantPluginId,
  type OfficialAssistantPluginCatalogEntry,
  type PluginConfigField,
} from "@herdr-pocket/protocol";
import {
  PLUGIN_CUSTOM_SECTION_TITLE,
  resolvePluginAutoReuseState,
  resolvePluginHardBlockRepairCta,
  resolvePluginOptionalEnhancement,
  resolvePluginVerificationStatus,
  type AssistantModelContextLike,
  type AssistantPluginConfigWithReuse,
  type AssistantPluginHealthWithReuse,
  type PluginRepairActionCta,
} from "../lib/pluginZeroBurdenHelper";
import { PocketBadge, PocketButton, PocketInput, PocketSelect, PocketSwitch, useToast } from "./PocketUI";
import { PluginDynamicModelField } from "./PluginDynamicModelField";

export interface SdkPluginFormDraftLike {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, string>;
  clearSecrets: Record<string, true>;
}

export interface SdkPluginSettingsFormProps {
  entry: OfficialAssistantPluginCatalogEntry;
  savedCfg?: AssistantPluginConfigWithReuse;
  draft: SdkPluginFormDraftLike;
  testResult?: AssistantPluginHealthWithReuse;
  busy: boolean;
  testing: boolean;
  serverConnected: boolean;
  dirtySinceVerification?: boolean;
  assistantContext?: AssistantModelContextLike | null;
  onUpdateField: (key: string, value: string | number | boolean) => void;
  onUpdateSecret: (key: string, value: string) => void;
  onClearSecret: (fieldKey: string) => void;
  onSave: () => void;
  onTest: () => void;
  onTogglePlugin?: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  onNavigatePlugin?: (id: AssistantPluginId) => void;
  onRepairAction?: (cta: PluginRepairActionCta) => void;
}

function disclosureStatusBadge(
  autoReuse: ReturnType<typeof resolvePluginAutoReuseState>,
): { label: string; tone: "mint" | "sky" | "warn" | "neutral" } {
  if (autoReuse.hasCustomOverride) return { label: "已自定义", tone: "sky" };
  if (autoReuse.autoReusing) return { label: "已复用主模型", tone: "mint" };
  if (autoReuse.readinessState === "inheritable") return { label: "可复用主模型", tone: "sky" };
  return { label: "待填写", tone: "warn" };
}

export function SdkPluginSettingsForm({
  entry,
  savedCfg,
  draft,
  testResult,
  busy,
  testing,
  serverConnected,
  dirtySinceVerification = false,
  assistantContext,
  onUpdateField,
  onUpdateSecret,
  onClearSecret,
  onSave,
  onTest,
  onTogglePlugin,
  onNavigatePlugin,
  onRepairAction,
}: SdkPluginSettingsFormProps) {
  const toast = useToast();
  const fields = entry.configFields ?? [];
  const activeHealth = (testResult ?? savedCfg?.health) as AssistantPluginHealthWithReuse | undefined;

  const autoReuse = useMemo(
    () =>
      resolvePluginAutoReuseState(
        {
          ...(savedCfg ?? {}),
          draftValues: draft.values,
          draftSecrets: draft.secrets,
          health: activeHealth,
          dirtySinceVerification,
          assistantContext,
        },
        fields,
      ),
    [activeHealth, assistantContext, dirtySinceVerification, draft.secrets, draft.values, fields, savedCfg],
  );

  const verificationStatus = useMemo(
    () =>
      resolvePluginVerificationStatus({
        health: activeHealth,
        inheritedFromAssistant: savedCfg?.inheritedFromAssistant,
        autoReusing: autoReuse.autoReusing,
        hasExplicitConfig: autoReuse.hasCustomOverride,
        dirtySinceVerification,
      }),
    [activeHealth, autoReuse.autoReusing, autoReuse.hasCustomOverride, dirtySinceVerification, savedCfg?.inheritedFromAssistant],
  );

  const optionalEnhancement = useMemo(
    () =>
      resolvePluginOptionalEnhancement(
        activeHealth,
        (depId) => getOfficialAssistantPluginMeta(depId)?.nameZh,
      ),
    [activeHealth],
  );

  const hardRepairCta = useMemo(
    () =>
      resolvePluginHardBlockRepairCta(
        activeHealth,
        (depId) => getOfficialAssistantPluginMeta(depId)?.nameZh,
      ),
    [activeHealth],
  );

  const [advancedOpen, setAdvancedOpen] = useState<boolean>(autoReuse.expanded);

  useEffect(() => {
    setAdvancedOpen(autoReuse.expanded);
  }, [entry.id]);

  useEffect(() => {
    if (autoReuse.hasCustomOverride) setAdvancedOpen(true);
  }, [autoReuse.hasCustomOverride]);

  const advancedSet = useMemo(() => new Set(autoReuse.advancedFieldKeys), [autoReuse.advancedFieldKeys]);
  const basicFields = useMemo(() => fields.filter((f) => !advancedSet.has(f.key)), [advancedSet, fields]);
  const advancedFields = useMemo(() => fields.filter((f) => advancedSet.has(f.key)), [advancedSet, fields]);

  const handleRepairClick = () => {
    if (!hardRepairCta) return;
    if (onRepairAction) {
      onRepairAction(hardRepairCta);
      return;
    }
    if (hardRepairCta.action === "configure_plugin") {
      setAdvancedOpen(true);
      return;
    }
    if (hardRepairCta.action === "enable_dependency" && hardRepairCta.dependencyId) {
      if (onTogglePlugin) {
        void onTogglePlugin(hardRepairCta.dependencyId as AssistantPluginId, true);
      } else {
        onNavigatePlugin?.(hardRepairCta.dependencyId as AssistantPluginId);
      }
      return;
    }
    toast("请在扩展市场打开「跨端桌面操控 (OpenCU)」完成开启或运行时安装");
  };

  const handleOptionalEnable = () => {
    if (!optionalEnhancement) return;
    if (onTogglePlugin) {
      void onTogglePlugin(optionalEnhancement.dependencyId as AssistantPluginId, true);
    } else {
      onNavigatePlugin?.(optionalEnhancement.dependencyId as AssistantPluginId);
    }
  };

  const renderField = (field: PluginConfigField) => {
    if (field.type === "select" && field.options) {
      const val = String(draft.values[field.key] ?? field.defaultValue ?? field.options[0]?.value ?? "");
      return (
        <div key={field.key} className="sdk-setting-row">
          <div className="sdk-setting-row-head">
            <span className="sdk-setting-label">{field.label}</span>
          </div>
          <PocketSelect
            size="sm"
            ariaLabel={field.label}
            value={val}
            options={field.options.map((opt) => ({ value: opt.value, label: opt.label }))}
            onValueChange={(nextVal) => onUpdateField(field.key, nextVal)}
          />
        </div>
      );
    }
    if (field.type === "boolean") {
      const checked = draft.values[field.key] === true;
      return (
        <div key={field.key} className="sdk-setting-row is-inline">
          <span className="sdk-setting-label">{field.label}</span>
          <PocketSwitch
            checked={checked}
            label={field.label}
            onCheckedChange={(nextBool) => onUpdateField(field.key, nextBool)}
          />
        </div>
      );
    }
    if (field.type === "secret") {
      const secretView = savedCfg?.secrets?.[field.key];
      return (
        <div key={field.key} className="sdk-setting-row">
          <div className="sdk-setting-row-head">
            <span className="sdk-setting-label">{field.label}</span>
            {secretView?.set ? (
              <span className="sdk-secret-inline">
                <span className="sdk-status-word is-accent">
                  已封存{secretView.hint ? ` · ••••${secretView.hint}` : ""}
                </span>
                <button
                  type="button"
                  className="sdk-text-action"
                  disabled={busy}
                  data-testid={`sdk-plugin-clear-secret-${entry.id}-${field.key}`}
                  onClick={() => onClearSecret(field.key)}
                >
                  清除密钥
                </button>
              </span>
            ) : null}
          </div>
          <PocketInput
            type="password"
            autoComplete="off"
            className="sdk-detail-input"
            value={draft.secrets[field.key] ?? ""}
            placeholder={secretView?.set ? "留空保持已封存密钥不变" : field.placeholder || "输入密钥"}
            data-testid={`sdk-plugin-input-${entry.id}-${field.key}`}
            onChange={(e) => onUpdateSecret(field.key, e.target.value)}
          />
        </div>
      );
    }
    if (field.dynamicModels) {
      return (
        <PluginDynamicModelField
          key={field.key}
          entry={entry}
          field={field}
          value={String(draft.values[field.key] ?? "")}
          draftValues={draft.values}
          draftSecrets={draft.secrets}
          savedConfig={savedCfg}
          serverConnected={serverConnected}
          autoReusing={autoReuse.autoReusing}
          effectiveProviderLabel={autoReuse.effectiveProviderLabel}
          onChange={(nextVal) => onUpdateField(field.key, nextVal)}
        />
      );
    }
    return (
      <div key={field.key} className="sdk-setting-row">
        <div className="sdk-setting-row-head">
          <span className="sdk-setting-label">{field.label}</span>
        </div>
        <PocketInput
          type={field.type === "number" ? "number" : "text"}
          className="sdk-detail-input"
          value={String(draft.values[field.key] ?? "")}
          placeholder={field.placeholder ?? ""}
          data-testid={`sdk-plugin-input-${entry.id}-${field.key}`}
          onChange={(e) => onUpdateField(field.key, e.target.value)}
        />
      </div>
    );
  };

  const showSingleStateBanner = autoReuse.readinessState !== null;
  const disclosureBadge = disclosureStatusBadge(autoReuse);
  const bannerStyle =
    autoReuse.readinessTone === "mint"
      ? { background: "var(--mint-soft)", color: "var(--mint-text)", border: "1px solid color-mix(in srgb, var(--mint-text) 20%, transparent)" }
      : autoReuse.readinessTone === "sky"
        ? { background: "var(--surface-2)", color: "var(--ink)", border: "1px solid var(--divider)" }
        : { background: "var(--surface-2)", color: "var(--ink)", border: "1px solid var(--divider)" };

  const showDistinctTestResult = Boolean(
    testResult && testResult.message.trim() !== autoReuse.nextStep.trim(),
  );
  const showDistinctRepairBar = Boolean(
    hardRepairCta && !(hardRepairCta.action === "configure_plugin" && advancedOpen),
  );

  return (
    <div className="sdk-detail-section">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <h2 className="sdk-detail-sec-title">参数设置</h2>
        {!showSingleStateBanner && verificationStatus ? (
          <span data-testid={`sdk-plugin-verification-badge-${entry.id}`}>
            <PocketBadge tone={verificationStatus.tone}>{verificationStatus.label}</PocketBadge>
          </span>
        ) : null}
      </div>

      {showSingleStateBanner ? (
        <div
          data-testid={autoReuse.autoReusing ? `sdk-plugin-auto-reuse-banner-${entry.id}` : `sdk-plugin-readiness-banner-${entry.id}`}
          data-readiness-state={autoReuse.readinessState}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: "10px 12px",
            borderRadius: 10,
            ...bannerStyle,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: "calc(12.5px * var(--ts, 1))", fontWeight: 700 }}>
            {autoReuse.readinessState === "verified" ? (
              <CheckCircle2 size={13} aria-hidden="true" />
            ) : autoReuse.readinessState === "unconfigured" || autoReuse.readinessState === "incomplete_config" ? (
              <AlertCircle size={13} aria-hidden="true" />
            ) : (
              <Sparkles size={13} aria-hidden="true" />
            )}
            <span>{autoReuse.autoReusing ? autoReuse.badgeLabel : autoReuse.readinessLabel}</span>
          </div>
          <span style={{ fontSize: "calc(11.5px * var(--ts, 1))", color: "var(--muted)" }}>
            {autoReuse.nextStep}
          </span>
        </div>
      ) : null}

      {basicFields.length > 0 ? (
        <div className="sdk-setting-rows">{basicFields.map(renderField)}</div>
      ) : null}

      {advancedFields.length > 0 ? (
        <details
          className="sdk-detail-cap-fold"
          open={advancedOpen}
          data-testid={`sdk-plugin-advanced-disclosure-${entry.id}`}
        >
          <summary
            className="sdk-detail-cap-summary"
            data-testid={`sdk-plugin-advanced-summary-${entry.id}`}
            onClick={(e) => {
              e.preventDefault();
              setAdvancedOpen((prev) => !prev);
            }}
          >
            <ChevronRight size={14} className="sdk-detail-cap-chev" aria-hidden="true" />
            <span className="sdk-detail-sec-title">{PLUGIN_CUSTOM_SECTION_TITLE}</span>
            <PocketBadge tone={disclosureBadge.tone}>{disclosureBadge.label}</PocketBadge>
          </summary>
          <div className="sdk-setting-rows" style={{ marginTop: 10 }}>
            {advancedFields.map(renderField)}
          </div>
        </details>
      ) : null}

      {showDistinctTestResult && testResult ? (
        <div
          className={`sdk-plugin-test-banner ${
            testResult.ok ? "is-ok" : testResult.state === "needs_config" ? "is-warn" : "is-err"
          }`}
          data-testid={`sdk-plugin-test-result-${entry.id}`}
        >
          <span>{testResult.message}</span>
        </div>
      ) : null}

      {optionalEnhancement ? (
        <div
          data-testid={`sdk-plugin-optional-enhancement-${entry.id}`}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            padding: "9px 11px",
            borderRadius: 9,
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <PocketBadge tone="sky">{optionalEnhancement.statusLabel}</PocketBadge>
              <span style={{ fontSize: "calc(12px * var(--ts, 1))", color: "var(--ink)", fontWeight: 600 }}>
                {optionalEnhancement.calloutText}
              </span>
            </div>
            {optionalEnhancement.costNotice ? (
              <span style={{ fontSize: "calc(11px * var(--ts, 1))", color: "var(--muted)" }}>
                {optionalEnhancement.costNotice}
              </span>
            ) : null}
          </div>
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid={`sdk-plugin-optional-enable-btn-${entry.id}`}
            onClick={handleOptionalEnable}
          >
            按需开启「{optionalEnhancement.label}」
          </PocketButton>
        </div>
      ) : null}

      {showDistinctRepairBar && hardRepairCta ? (
        <div
          data-testid={`sdk-plugin-repair-bar-${entry.id}`}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            padding: "8px 11px",
            borderRadius: 9,
            background: "var(--surface-2)",
            border: "1px solid var(--divider)",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "calc(12px * var(--ts, 1))", color: "var(--muted)" }}>
            <Wrench size={13} aria-hidden="true" />
            <span>{activeHealth?.message || "可一键完成当前能力就绪处理"}</span>
          </span>
          <PocketButton
            size="sm"
            variant="soft"
            data-testid={`sdk-plugin-repair-btn-${entry.id}`}
            onClick={handleRepairClick}
          >
            {hardRepairCta.label}
          </PocketButton>
        </div>
      ) : null}

      <div className="sdk-detail-form-actions">
        <PocketButton
          size="sm"
          variant="soft"
          disabled={testing}
          data-testid={`sdk-plugin-test-btn-${entry.id}`}
          onClick={onTest}
        >
          {testing ? "测试中…" : "测试连接"}
        </PocketButton>
        <PocketButton
          size="sm"
          variant="primary"
          disabled={busy}
          data-testid={`sdk-plugin-save-btn-${entry.id}`}
          onClick={onSave}
        >
          {busy ? "保存中…" : "保存参数"}
        </PocketButton>
      </div>
    </div>
  );
}
