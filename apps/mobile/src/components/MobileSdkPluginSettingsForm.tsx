import { useEffect, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  getOfficialAssistantPluginMeta,
  type AssistantPluginId,
  type OfficialAssistantPluginCatalogEntry,
  type PluginConfigField,
} from "@herdr-pocket/protocol";
import {
  MOBILE_PLUGIN_CUSTOM_SECTION_TITLE,
  resolvePluginAutoReuseState,
  resolvePluginHardBlockRepairCta,
  resolvePluginOptionalEnhancement,
  resolvePluginVerificationStatus,
  type AssistantModelContextLike,
  type MobilePluginConfigWithReuse,
  type MobilePluginHealthWithReuse,
} from "../lib/mobilePluginZeroBurdenHelper";
import { resolveCompactToneColors } from "./MobilePluginCompactCard";
import { MobilePluginDynamicModelField } from "./MobilePluginDynamicModelField";
import type { MobileSdkPluginCenterUi, MobileSdkPluginPalette } from "./MobileSdkPluginCenter";

export interface MobilePluginFormDraftLike {
  values: Record<string, string | number | boolean>;
  secrets: Record<string, string>;
}

export interface MobileSdkPluginSettingsFormProps {
  palette: MobileSdkPluginPalette;
  entry: OfficialAssistantPluginCatalogEntry;
  savedCfg?: MobilePluginConfigWithReuse;
  health?: MobilePluginHealthWithReuse;
  draft: MobilePluginFormDraftLike;
  saving: boolean;
  testing: boolean;
  hasSaveHandler: boolean;
  hasTestHandler: boolean;
  dirtySinceVerification?: boolean;
  assistantContext?: AssistantModelContextLike | null;
  onSetField: (key: string, val: string | number | boolean) => void;
  onSetSecret: (key: string, val: string) => void;
  onClearSecret: (key: string) => void;
  onSave: () => void;
  onTest: () => void;
  onTogglePlugin?: (id: AssistantPluginId, next: boolean) => Promise<void> | void;
  onNavigatePlugin?: (id: AssistantPluginId) => void;
  onToast?: (msg: string, isError?: boolean) => void;
  ui?: MobileSdkPluginCenterUi;
}

function disclosureModeLabel(
  autoReuse: ReturnType<typeof resolvePluginAutoReuseState>,
): string {
  if (autoReuse.hasCustomOverride) return "已自定义";
  if (autoReuse.autoReusing) return "已复用主模型";
  if (autoReuse.readinessState === "inheritable") return "可复用主模型";
  return "待填写";
}

export function MobileSdkPluginSettingsForm({
  palette: p,
  entry,
  savedCfg,
  health,
  draft,
  saving,
  testing,
  hasSaveHandler,
  hasTestHandler,
  dirtySinceVerification = false,
  assistantContext,
  onSetField,
  onSetSecret,
  onClearSecret,
  onSave,
  onTest,
  onTogglePlugin,
  onNavigatePlugin,
  onToast,
  ui,
}: MobileSdkPluginSettingsFormProps) {
  const fields = entry.configFields ?? [];
  const activeHealth = (health ?? savedCfg?.health) as MobilePluginHealthWithReuse | undefined;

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

  const handleRepairPress = () => {
    if (!hardRepairCta) return;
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
    onToast?.("请前往扩展市场打开「跨端桌面操控 (OpenCU)」完成开启或安装");
  };

  const handleOptionalEnablePress = () => {
    if (!optionalEnhancement) return;
    if (onTogglePlugin) {
      void onTogglePlugin(optionalEnhancement.dependencyId as AssistantPluginId, true);
    } else {
      onNavigatePlugin?.(optionalEnhancement.dependencyId as AssistantPluginId);
    }
  };

  const renderField = (field: PluginConfigField, idx: number) => {
    const sepStyle = idx > 0 ? { borderTopWidth: 1, borderTopColor: p.divider, paddingTop: 12 } : {};
    if (field.type === "select" && field.options) {
      const curVal = String(draft.values[field.key] ?? field.defaultValue ?? "");
      return (
        <View key={field.key} style={{ gap: 8, ...sepStyle }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{field.label}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, rowGap: 6 }}>
            {field.options.map((opt) => {
              const selected = curVal === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => onSetField(field.key, opt.value)}
                  style={{ paddingVertical: 5, borderBottomWidth: 2, borderBottomColor: selected ? p.ink : "transparent" }}
                >
                  <Text style={{ fontSize: 12.5, fontWeight: selected ? "700" : "500", color: selected ? p.ink : p.muted }}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      );
    }
    if (field.type === "boolean") {
      const checked = draft.values[field.key] === true;
      return (
        <View key={field.key} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", ...sepStyle }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{field.label}</Text>
          {ui?.renderToggle ? (
            ui.renderToggle({ value: checked, label: field.label, onChange: (v) => onSetField(field.key, v) })
          ) : (
            <Pressable onPress={() => onSetField(field.key, !checked)}>
              <Text style={{ fontSize: 13, color: p.accentText }}>{checked ? "开启" : "关闭"}</Text>
            </Pressable>
          )}
        </View>
      );
    }
    if (field.dynamicModels) {
      return (
        <View key={field.key} style={sepStyle}>
          <MobilePluginDynamicModelField
            palette={p}
            entry={entry}
            field={field}
            value={String(draft.values[field.key] ?? "")}
            draftValues={draft.values}
            draftSecrets={draft.secrets}
            savedConfig={savedCfg}
            autoReusing={autoReuse.autoReusing}
            effectiveProviderLabel={autoReuse.effectiveProviderLabel}
            onChange={(nextVal) => onSetField(field.key, nextVal)}
            onToast={(msg) => onToast?.(msg)}
            renderInput={ui?.renderInput}
          />
        </View>
      );
    }
    const isSecret = field.type === "secret";
    const secretView = isSecret ? savedCfg?.secrets?.[field.key] : undefined;
    const inputVal = isSecret ? (draft.secrets[field.key] ?? "") : String(draft.values[field.key] ?? "");
    return (
      <View key={field.key} style={{ gap: 6, ...sepStyle }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{field.label}</Text>
          {secretView?.set ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Text style={{ fontSize: 11.5, color: p.accentText, fontWeight: "600" }}>
                {`已封存${secretView.hint ? ` · ••••${secretView.hint}` : ""}`}
              </Text>
              {hasSaveHandler ? (
                <Pressable testID={`mobile-sdk-clear-secret-${entry.id}-${field.key}`} onPress={() => onClearSecret(field.key)}>
                  <Text style={{ fontSize: 11.5, color: p.muted, fontWeight: "600" }}>清除密钥</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
        {ui?.renderInput ? (
          ui.renderInput({
            value: inputVal,
            placeholder: isSecret && secretView?.set ? "留空保持已封存密钥" : field.placeholder,
            secureTextEntry: isSecret,
            onChangeText: (v) => (isSecret ? onSetSecret(field.key, v) : onSetField(field.key, v)),
          })
        ) : (
          <View style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
            <Text style={{ fontSize: 13.5, color: inputVal ? p.ink : p.muted }}>{inputVal || field.placeholder || ""}</Text>
          </View>
        )}
      </View>
    );
  };

  const bannerToneColors = resolveCompactToneColors(autoReuse.readinessTone, p);
  const showSingleStateBanner = autoReuse.readinessState !== null;
  const bannerIcon =
    autoReuse.readinessState === "verified"
      ? "check-circle-outline"
      : autoReuse.readinessState === "inherited_unverified" || autoReuse.readinessState === "inheritable"
        ? "auto-fix"
        : autoReuse.readinessState === "unconfigured" || autoReuse.readinessState === "incomplete_config"
          ? "alert-circle-outline"
          : "information-outline";

  // Deduplicate: do NOT repeat activeHealth.message when the primary 5-state banner already shows it.
  const showDistinctRepairBar = Boolean(
    hardRepairCta &&
      !(hardRepairCta.action === "configure_plugin" && advancedOpen),
  );
  const distinctHealthMessage =
    health?.message &&
    health.message.trim() !== autoReuse.nextStep.trim() &&
    !(showDistinctRepairBar && activeHealth?.message?.trim() === health.message.trim())
      ? health.message.trim()
      : null;
  const healthMessageIsErr = Boolean(health && (!health.ok || health.state === "error" || health.state === "needs_config"));

  return (
    <View
      testID={`mobile-sdk-form-${entry.id}`}
      style={{ borderRadius: 14, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, padding: 15, gap: 12 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ fontSize: 14, fontWeight: "700", color: p.ink }}>参数设置</Text>
        {!showSingleStateBanner && verificationStatus ? (
          <Text
            testID={`mobile-sdk-verification-badge-${entry.id}`}
            style={{ fontSize: 11.5, fontWeight: "600", color: p.accentText }}
          >
            {verificationStatus.label}
          </Text>
        ) : null}
      </View>

      {/* Single truthful 5-state readiness banner (never contradicts itself or repeats copy) */}
      {showSingleStateBanner ? (
        <View
          testID={autoReuse.autoReusing ? `mobile-sdk-auto-reuse-banner-${entry.id}` : `mobile-sdk-readiness-banner-${entry.id}`}
          style={{
            borderRadius: 10,
            backgroundColor: bannerToneColors.bg,
            borderWidth: 1,
            borderColor: p.divider,
            paddingHorizontal: 12,
            paddingVertical: 10,
            gap: 4,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <MaterialCommunityIcons name={bannerIcon as never} size={15} color={bannerToneColors.fg} />
              <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "700", color: bannerToneColors.fg, flexShrink: 1 }}>
                {autoReuse.readinessLabel}
              </Text>
            </View>
            {!advancedOpen &&
            (autoReuse.readinessState === "unconfigured" || autoReuse.readinessState === "incomplete_config") ? (
              <Pressable
                testID={`mobile-sdk-expand-custom-cta-${entry.id}`}
                accessibilityRole="button"
                onPress={() => setAdvancedOpen(true)}
                style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7, backgroundColor: p.surface }}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.ink }}>填写参数</Text>
              </Pressable>
            ) : null}
          </View>
          <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>{autoReuse.nextStep}</Text>
        </View>
      ) : null}

      {basicFields.map((field, idx) => renderField(field, idx))}

      {advancedFields.length > 0 ? (
        <View style={{ borderRadius: 12, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, padding: 12, gap: 12 }}>
          <Pressable
            testID={`mobile-sdk-advanced-toggle-${entry.id}`}
            accessibilityRole="button"
            accessibilityState={{ expanded: advancedOpen }}
            onPress={() => setAdvancedOpen((prev) => !prev)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <Text style={{ fontSize: 13, fontWeight: "700", color: p.ink }}>{MOBILE_PLUGIN_CUSTOM_SECTION_TITLE}</Text>
              <Text style={{ fontSize: 11, fontWeight: "600", color: bannerToneColors.fg }}>
                {disclosureModeLabel(autoReuse)}
              </Text>
            </View>
            <MaterialCommunityIcons name={advancedOpen ? "chevron-up" : "chevron-down"} size={18} color={p.muted} />
          </Pressable>
          <View
            testID={`mobile-sdk-advanced-body-${entry.id}`}
            style={{ gap: 14, display: advancedOpen ? "flex" : "none" }}
          >
            {advancedFields.map((field, idx) => renderField(field, idx))}
          </View>
        </View>
      ) : null}

      {distinctHealthMessage ? (
        <Text
          testID={`mobile-sdk-probe-message-${entry.id}`}
          style={{
            fontSize: 12.5,
            color: healthMessageIsErr ? resolveCompactToneColors("blush", p).fg : p.accentText,
          }}
        >
          {distinctHealthMessage}
        </Text>
      ) : null}

      {optionalEnhancement ? (
        <View
          testID={`mobile-sdk-optional-enhancement-${entry.id}`}
          style={{
            gap: 8,
            paddingHorizontal: 11,
            paddingVertical: 9,
            borderRadius: 10,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.accentText }}>
                {optionalEnhancement.statusLabel}
              </Text>
              <Text style={{ fontSize: 12, color: p.ink }}>{optionalEnhancement.calloutText}</Text>
              {optionalEnhancement.costNotice ? (
                <Text style={{ fontSize: 11, color: p.muted }}>{optionalEnhancement.costNotice}</Text>
              ) : null}
            </View>
            <Pressable
              testID={
                optionalEnhancement.fromLegacyRepairAction
                  ? `mobile-sdk-repair-btn-${entry.id}`
                  : `mobile-sdk-optional-enable-btn-${entry.id}`
              }
              accessibilityRole="button"
              onPress={handleOptionalEnablePress}
              style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: p.accentContainer ?? p.surface }}
            >
              <Text style={{ fontSize: 12, fontWeight: "700", color: p.accentText }}>
                {optionalEnhancement.fromLegacyRepairAction
                  ? `一键启用「${optionalEnhancement.label}」`
                  : `按需开启「${optionalEnhancement.label}」`}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {showDistinctRepairBar && hardRepairCta ? (
        <View
          testID={`mobile-sdk-repair-bar-${entry.id}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            paddingHorizontal: 11,
            paddingVertical: 9,
            borderRadius: 10,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <Text style={{ fontSize: 12, color: p.muted, flex: 1 }}>
            {hardRepairCta.action === "configure_plugin"
              ? "展开填写服务地址与 API 密钥后可测试连接"
              : activeHealth?.message || "可一键处理当前能力状态"}
          </Text>
          <Pressable
            testID={`mobile-sdk-repair-btn-${entry.id}`}
            accessibilityRole="button"
            onPress={handleRepairPress}
            style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: p.accentContainer ?? p.surface }}
          >
            <Text style={{ fontSize: 12, fontWeight: "700", color: p.accentText }}>{hardRepairCta.label}</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 10, paddingTop: 4 }}>
        {hasTestHandler ? (
          <Pressable
            testID={`mobile-sdk-test-btn-${entry.id}`}
            disabled={testing}
            onPress={onTest}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderRadius: 10,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              opacity: testing ? 0.6 : 1,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{testing ? "测试中…" : "测试连接"}</Text>
          </Pressable>
        ) : null}
        {hasSaveHandler ? (
          <Pressable
            testID={`mobile-sdk-save-btn-${entry.id}`}
            disabled={saving}
            onPress={onSave}
            style={{
              paddingHorizontal: 16,
              paddingVertical: 9,
              borderRadius: 10,
              backgroundColor: p.primary,
              opacity: saving ? 0.6 : 1,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "700", color: p.onPrimary }}>{saving ? "保存中…" : "保存参数"}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
