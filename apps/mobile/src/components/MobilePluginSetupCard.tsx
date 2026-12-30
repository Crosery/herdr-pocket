/**
 * Inline plugin setup card rendered inside the Mobile assistant chat stream.
 * Strict security & UX invariants (parity with Desktop):
 * - Zero automatic network calls on mount/render; all diagnose/prepare/apply/save
 *   requests fire exclusively on explicit user tap.
 * - Sealed secrets enter via `secureTextEntry` and go straight to `saveMobilePluginConfig`,
 *   immediately wiping local draft state without echoing plaintext or mutating chat.
 * - Zero emojis, zero native OS selects/alerts, brand-pure copy in Light & Dark themes.
 */
import { memo, useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Href } from "expo-router";
import { mobileRouter as router } from "../lib/routerReadiness";
import { getOfficialAssistantPluginMeta } from "@herdr-pocket/protocol";
import { loadAssistant, saveMobilePluginConfig } from "../lib/assistant";
import {
  MobilePluginSetupConflictError,
  applyMobilePluginSetup,
  createMobilePluginSetupRequestId,
  diagnoseMobilePluginSetup,
  isMobilePluginSetupPlanExpired,
  isMobilePluginSetupStepApplicable,
  isSameMobilePluginSetupCard,
  prepareMobilePluginSetup,
  readMobilePluginSetupCard,
  sanitizeMobileConfirmStepIds,
  type MobilePluginSetupApplyResult,
  type MobilePluginSetupClientOptions,
  type MobilePluginSetupDiagnosis,
  type MobilePluginSetupPlan,
  type MobilePluginSetupPlanStep,
  type PluginSetupCard,
} from "../lib/mobilePluginSetupClient";
import {
  MOBILE_PLUGIN_LOCAL_READY_LABEL,
  MOBILE_PLUGIN_STATIC_UNVERIFIED_LABEL,
  MOBILE_PLUGIN_VERIFIED_LIVE_LABEL,
  resolvePluginVerificationStatus,
  type MobilePluginVerificationLevel,
} from "../lib/mobilePluginZeroBurdenHelper";
import { useLive, useSettings } from "../lib/store";
import { fonts, makePalette, radius, space, type Palette } from "../theme/tokens";

function CardActionButton({
  variant = "primary", disabled, a11y, onPress, palette, children,
}: {
  size?: "sm" | "md"; variant?: "primary" | "soft" | "ghost"; disabled?: boolean; a11y?: string;
  onPress: () => void; palette: Palette; children: string;
}) {
  const bg = variant === "primary" ? palette.primary : variant === "soft" ? palette.surface2 : "transparent";
  const fg = variant === "primary" ? palette.onPrimary : palette.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={a11y || children}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 34, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.xs,
        borderWidth: variant === "ghost" ? StyleSheet.hairlineWidth : 0, borderColor: palette.divider,
        backgroundColor: bg, alignItems: "center", justifyContent: "center",
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      <Text style={{ color: fg, fontSize: 12.5, fontFamily: fonts.bodySemi }}>{children}</Text>
    </Pressable>
  );
}

export { isSameMobilePluginSetupCard, readMobilePluginSetupCard, type PluginSetupCard };

type CardIconName = ComponentProps<typeof MaterialCommunityIcons>["name"];
const FALLBACK_PALETTE = makePalette(false);

export interface MobilePluginSetupCardProps {
  card: PluginSetupCard;
  palette?: Palette;
  serverConnected?: boolean;
  deviceId?: string;
  apiOptions?: MobilePluginSetupClientOptions;
  onOpenDetails?: (pluginId: string) => void;
  onDiagnose?: typeof diagnoseMobilePluginSetup;
  onPrepare?: typeof prepareMobilePluginSetup;
  onApply?: typeof applyMobilePluginSetup;
  onSaveSecret?: (pluginId: string, fieldKey: string, secretValue: string) => Promise<void>;
}

export function formatMobilePluginSetupVerificationBadge(
  level: MobilePluginVerificationLevel,
): { label: string; tone: "mint" | "sky" | "neutral" } {
  if (level === "unverified") return { label: "尚未验证", tone: "neutral" };
  const resolved = resolvePluginVerificationStatus({
    health: { ok: true, state: "ready", message: "", verificationLevel: level },
    hasExplicitConfig: level === "static_config",
  });
  if (resolved) return { label: resolved.label, tone: resolved.tone };
  if (level === "live_verified") return { label: MOBILE_PLUGIN_VERIFIED_LIVE_LABEL, tone: "mint" };
  if (level === "local_ready") return { label: MOBILE_PLUGIN_LOCAL_READY_LABEL, tone: "sky" };
  return { label: MOBILE_PLUGIN_STATIC_UNVERIFIED_LABEL, tone: "neutral" };
}

function defaultCheckedStepIds(steps: readonly MobilePluginSetupPlanStep[]): string[] {
  return sanitizeMobileConfirmStepIds(
    steps
      .filter((s) => s.kind === "inherit_assistant" && s.safeAuto === true && s.mayIncurCost !== true)
      .map((s) => s.id),
  );
}

function actionIconName(action: PluginSetupCard["action"]): CardIconName {
  if (action === "sealed_secret") return "lock-outline";
  if (action === "review") return "auto-fix";
  if (action === "local_runtime") return "wrench-outline";
  return "puzzle-outline";
}

function toneColors(p: Palette, tone: "mint" | "sky" | "warn" | "neutral"): { bg: string; fg: string } {
  if (tone === "mint") return { bg: p.mintContainer, fg: p.mint };
  if (tone === "sky") return { bg: p.skyContainer, fg: p.sky };
  if (tone === "warn") return { bg: p.warnContainer, fg: p.warn };
  return { bg: p.surface3, fg: p.muted };
}

export const MobilePluginSetupCard = memo(function MobilePluginSetupCard({
  card,
  palette,
  serverConnected: serverConnectedProp,
  deviceId: deviceIdProp,
  apiOptions,
  onOpenDetails,
  onDiagnose,
  onPrepare,
  onApply,
  onSaveSecret,
}: MobilePluginSetupCardProps) {
  const p = palette ?? FALLBACK_PALETTE;
  const server = useSettings((s) => s.server);
  const devices = useLive((s) => s.devices);

  const serverConnected = serverConnectedProp ?? Boolean(server);
  const effectiveDeviceId = useMemo(() => {
    if (deviceIdProp) return deviceIdProp;
    return Object.values(devices ?? {}).find((d) => d.kind === "host" && d.online)?.id;
  }, [deviceIdProp, devices]);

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
  const [diagnosis, setDiagnosis] = useState<MobilePluginSetupDiagnosis | null>(null);
  const [plan, setPlan] = useState<MobilePluginSetupPlan | null>(null);
  const [selectedStepIds, setSelectedStepIds] = useState<string[]>([]);
  const [requestId, setRequestId] = useState("");
  const [applyResult, setApplyResult] = useState<MobilePluginSetupApplyResult | null>(null);
  const [conflictNotice, setConflictNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Pure local state reset on card identity change; never issues network calls automatically.
  useEffect(() => {
    setSecretExpanded(false);
    setSecretDraft("");
    setSecretSavedNotice(null);
    setIncludeLiveProbe(false);
    setDiagnosis(null);
    setPlan(null);
    setSelectedStepIds([]);
    setRequestId("");
    setApplyResult(null);
    setConflictNotice(null);
    setErrorMsg(null);
  }, [card.pluginId, card.action]);

  const effectiveVerificationLevel: MobilePluginVerificationLevel =
    applyResult?.diagnosis?.verificationLevel ??
    diagnosis?.verificationLevel ??
    (secretSavedNotice && card.verificationLevel === "unverified" ? "static_config" : card.verificationLevel);
  const verifyBadge = useMemo(
    () => formatMobilePluginSetupVerificationBadge(effectiveVerificationLevel),
    [effectiveVerificationLevel],
  );
  const badgeColors = toneColors(p, verifyBadge.tone);

  const handleOpenDetails = useCallback(() => {
    if (onOpenDetails) {
      onOpenDetails(card.pluginId);
      return;
    }
    router.push(`/assistant-config/plugins?tab=plugins&plugin=${encodeURIComponent(card.pluginId)}` as Href);
  }, [card.pluginId, onOpenDetails]);

  const handleCheckStatus = useCallback(async () => {
    if (checking || !serverConnected) return;
    setChecking(true);
    setErrorMsg(null);
    try {
      const diagnoseFn = onDiagnose ?? diagnoseMobilePluginSetup;
      const diag = await diagnoseFn(card.pluginId, {
        ...(apiOptions ?? {}),
        ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
        ...(entry ? { entry } : {}),
      });
      setDiagnosis(diag);
    } catch (err) {
      setErrorMsg((err as Error).message || "检查扩展状态失败");
    } finally {
      setChecking(false);
    }
  }, [apiOptions, card.pluginId, checking, effectiveDeviceId, entry, onDiagnose, serverConnected]);

  const handlePrepare = useCallback(
    async (probeOverride?: boolean) => {
      if (preparing || !serverConnected) return;
      const wantProbe = probeOverride !== undefined ? probeOverride : includeLiveProbe;
      setPreparing(true);
      setErrorMsg(null);
      setConflictNotice(null);
      setApplyResult(null);
      try {
        const prepareFn = onPrepare ?? prepareMobilePluginSetup;
        const nextPlan = await prepareFn(card.pluginId, {
          ...(apiOptions ?? {}),
          goal: card.goal,
          ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
          ...(wantProbe ? { includeLiveProbe: true } : {}),
          ...(entry ? { entry } : {}),
        });
        if (nextPlan.diagnosis) setDiagnosis(nextPlan.diagnosis);
        setPlan(nextPlan);
        setSelectedStepIds(defaultCheckedStepIds(nextPlan.steps));
        setRequestId(createMobilePluginSetupRequestId(card.pluginId, nextPlan.planId, nextPlan.planRev));
      } catch (err) {
        setErrorMsg((err as Error).message || "生成设置方案失败");
      } finally {
        setPreparing(false);
      }
    },
    [apiOptions, card.goal, card.pluginId, effectiveDeviceId, entry, includeLiveProbe, onPrepare, preparing, serverConnected],
  );

  const toggleStep = useCallback(
    (step: MobilePluginSetupPlanStep) => {
      if (!isMobilePluginSetupStepApplicable(step)) return;
      setSelectedStepIds((prev) => {
        const rawNext = prev.includes(step.id) ? prev.filter((id) => id !== step.id) : [...prev, step.id];
        const next = sanitizeMobileConfirmStepIds(rawNext);
        if (plan) setRequestId(createMobilePluginSetupRequestId(card.pluginId, plan.planId, plan.planRev));
        return next;
      });
    },
    [card.pluginId, plan],
  );

  const handleApply = useCallback(async () => {
    if (!plan || applying || !serverConnected) return;
    if (isMobilePluginSetupPlanExpired(plan)) {
      setConflictNotice("当前设置方案已过期，请点击「重新生成方案」后再确认应用。");
      return;
    }
    const applicableIds = new Set(plan.steps.filter(isMobilePluginSetupStepApplicable).map((s) => s.id));
    const confirmStepIds = sanitizeMobileConfirmStepIds(selectedStepIds.filter((id) => applicableIds.has(id)));
    if (confirmStepIds.length === 0) return;

    setApplying(true);
    setErrorMsg(null);
    setConflictNotice(null);
    try {
      const stableReqId = requestId || createMobilePluginSetupRequestId(card.pluginId, plan.planId, plan.planRev);
      if (!requestId) setRequestId(stableReqId);
      const applyFn = onApply ?? applyMobilePluginSetup;
      const res = await applyFn(
        card.pluginId,
        {
          planId: plan.planId,
          planRev: plan.planRev,
          requestId: stableReqId,
          confirmStepIds,
          ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
        },
        apiOptions,
      );
      setApplyResult(res);
      setDiagnosis(res.diagnosis);
      if (res.changed) void loadAssistant().catch(() => {});
    } catch (err) {
      if (err instanceof MobilePluginSetupConflictError) {
        setConflictNotice("设置方案已过期或状态已变化，请重新生成方案后再应用。");
      } else {
        setErrorMsg((err as Error).message || "应用设置方案失败");
      }
    } finally {
      setApplying(false);
    }
  }, [apiOptions, applying, card.pluginId, effectiveDeviceId, onApply, plan, requestId, selectedStepIds, serverConnected]);

  const handleSaveSealedSecret = useCallback(async () => {
    const clean = secretDraft.trim();
    if (!clean || savingSecret || !serverConnected) return;
    setSavingSecret(true);
    setErrorMsg(null);
    try {
      if (onSaveSecret) {
        await onSaveSecret(card.pluginId, primarySecretField.key, clean);
      } else {
        await saveMobilePluginConfig(card.pluginId, {
          secrets: { [primarySecretField.key]: clean },
        });
      }
      setSecretDraft("");
      setSecretExpanded(false);
      setSecretSavedNotice(`已密封保存「${primarySecretField.label}」（尚未联网验证，可在扩展详情执行联网测试）`);
    } catch (err) {
      setErrorMsg((err as Error).message || "保存密封密钥失败");
    } finally {
      setSavingSecret(false);
    }
  }, [card.pluginId, onSaveSecret, primarySecretField.key, primarySecretField.label, savingSecret, secretDraft, serverConnected]);

  const planExpired = isMobilePluginSetupPlanExpired(plan);
  const applicableSteps = useMemo(() => (plan ? plan.steps.filter(isMobilePluginSetupStepApplicable) : []), [plan]);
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
    <View
      testID={`mobile-plugin-setup-card-${card.pluginId}`}
      style={{
        alignSelf: "stretch",
        marginTop: 4,
        padding: space.md,
        borderRadius: radius.md,
        backgroundColor: p.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: p.divider,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 28,
              height: 28,
              borderRadius: radius.xs,
              backgroundColor: p.accentContainer,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <MaterialCommunityIcons name={actionIconName(card.action)} size={16} color={p.accentText} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={2} style={{ color: p.ink, fontSize: 13.5, fontFamily: fonts.bodyBold }}>
              {card.title}
            </Text>
          </View>
        </View>
        <View
          testID="mobile-plugin-setup-verify-badge"
          style={{
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: radius.pill,
            backgroundColor: badgeColors.bg,
          }}
        >
          <Text style={{ color: badgeColors.fg, fontSize: 11, fontFamily: fonts.bodySemi }}>{verifyBadge.label}</Text>
        </View>
      </View>

      <Text style={{ color: p.muted, fontSize: 12.5, lineHeight: 18 }}>{card.summary}</Text>

      {card.mayIncurCost ? (
        <Text testID="mobile-plugin-setup-cost-hint" style={{ color: p.muted, fontSize: 11.5 }}>
          提示：启用或联网调用可能产生模型调用费用。
        </Text>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {showSecretTrigger ? (
          <View testID="mobile-plugin-setup-open-secret-btn">
            <CardActionButton
              palette={p}
              size="sm"
              variant={secretExpanded ? "ghost" : "primary"}
              disabled={!serverConnected}
              a11y={secretExpanded ? "收起密钥框" : "填写密封密钥"}
              onPress={() => {
                setSecretExpanded((v) => !v);
                setErrorMsg(null);
              }}
            >
              {secretExpanded ? "收起密钥框" : "填写密封密钥"}
            </CardActionButton>
          </View>
        ) : null}

        {card.action === "review" ? (
          <View testID="mobile-plugin-setup-prepare-btn">
            <CardActionButton
              palette={p}
              size="sm"
              variant="primary"
              disabled={preparing || !serverConnected}
              a11y={plan ? "重新查看方案" : "查看并应用设置"}
              onPress={() => void handlePrepare()}
            >
              {preparing ? "生成方案中…" : plan ? "重新查看方案" : "查看并应用设置"}
            </CardActionButton>
          </View>
        ) : null}

        {card.action === "local_runtime" || card.action === "open_details" ? (
          <View testID="mobile-plugin-setup-diagnose-btn">
            <CardActionButton
              palette={p}
              size="sm"
              variant="soft"
              disabled={checking || !serverConnected}
              a11y="检查状态"
              onPress={() => void handleCheckStatus()}
            >
              {checking ? "检查中…" : "检查状态"}
            </CardActionButton>
          </View>
        ) : null}

        <View testID="mobile-plugin-setup-open-details-btn">
          <CardActionButton
            palette={p}
            size="sm"
            variant={card.action === "local_runtime" || card.action === "open_details" ? "primary" : "ghost"}
            a11y="打开扩展详情"
            onPress={handleOpenDetails}
          >
            打开扩展详情
          </CardActionButton>
        </View>
      </View>

      {secretExpanded ? (
        <View
          testID="mobile-plugin-setup-secret-box"
          style={{
            padding: space.sm,
            borderRadius: radius.sm,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
            gap: space.xs,
          }}
        >
          <Text style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
            密封密钥 · {primarySecretField.label}
          </Text>
          <Text style={{ color: p.muted, fontSize: 11.5 }}>
            密钥仅直传密封保存接口，不写入对话记录，保存后立即清空输入框。
          </Text>
          <TextInput
            testID="mobile-plugin-setup-secret-input"
            accessibilityLabel={primarySecretField.label}
            value={secretDraft}
            onChangeText={setSecretDraft}
            placeholder={primarySecretField.placeholder || "输入密钥（密封保存）"}
            placeholderTextColor={p.faint}
            secureTextEntry={true}
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="password"
            style={{
              backgroundColor: p.surface,
              color: p.ink,
              borderRadius: radius.xs,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              paddingHorizontal: 10,
              paddingVertical: 8,
              fontSize: 13,
            }}
          />
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.xs }}>
            <CardActionButton
              palette={p}
              size="sm"
              variant="ghost"
              onPress={() => {
                setSecretDraft("");
                setSecretExpanded(false);
              }}
            >
              取消
            </CardActionButton>
            <View testID="mobile-plugin-setup-secret-save-btn">
              <CardActionButton
                palette={p}
                size="sm"
                variant="primary"
                disabled={!secretDraft.trim() || savingSecret || !serverConnected}
                a11y="密封保存"
                onPress={() => void handleSaveSealedSecret()}
              >
                {savingSecret ? "保存中…" : "密封保存"}
              </CardActionButton>
            </View>
          </View>
        </View>
      ) : null}

      {secretSavedNotice ? (
        <View
          testID="mobile-plugin-setup-secret-saved"
          style={{
            padding: space.sm,
            borderRadius: radius.xs,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          }}
        >
          <Text style={{ color: p.ink, fontSize: 12 }}>{secretSavedNotice}</Text>
        </View>
      ) : null}

      {diagnosis && !plan ? (
        <View
          testID="mobile-plugin-setup-diagnosis"
          style={{
            padding: space.sm,
            borderRadius: radius.xs,
            backgroundColor: p.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          }}
        >
          <Text style={{ color: p.ink, fontSize: 12.5 }}>{diagnosis.summary}</Text>
        </View>
      ) : null}

      {plan ? (
        <View
          testID="mobile-plugin-setup-plan"
          style={{
            paddingTop: space.sm,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: p.divider,
            gap: space.xs,
          }}
        >
          {diagnosis?.summary ? (
            <Text style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>{diagnosis.summary}</Text>
          ) : null}
          {plan.legacyFallback ? (
            <Text style={{ color: p.muted, fontSize: 11.5 }}>
              当前中继版本暂未提供自动引导接口，已展示本地状态预览，可前往扩展详情手动设置。
            </Text>
          ) : null}

          {plan.steps.map((step) => {
            const applicable = isMobilePluginSetupStepApplicable(step);
            const checked = selectedStepIds.includes(step.id);
            const stepTag = step.mayIncurCost
              ? { label: "可能产生费用", tone: "warn" as const }
              : step.kind === "inherit_assistant"
                ? { label: "安全自动", tone: "mint" as const }
                : applicable
                  ? { label: "需勾选确认", tone: "sky" as const }
                  : { label: "需手动处理", tone: "neutral" as const };
            const tagColors = toneColors(p, stepTag.tone);
            return (
              <View
                key={step.id}
                testID={`mobile-plugin-setup-step-${step.id}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                  padding: space.sm,
                  borderRadius: radius.xs,
                  backgroundColor: p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                }}
              >
                <Pressable
                  testID={`mobile-plugin-setup-step-check-${step.id}`}
                  accessibilityRole={applicable ? "checkbox" : "text"}
                  accessibilityLabel={step.title}
                  accessibilityState={applicable ? { checked, disabled: applying || planExpired || Boolean(conflictNotice) } : undefined}
                  disabled={!applicable || applying || planExpired || Boolean(conflictNotice)}
                  onPress={() => toggleStep(step)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}
                >
                  {applicable ? (
                    <MaterialCommunityIcons
                      name={checked ? "checkbox-marked" : "checkbox-blank-outline"}
                      size={18}
                      color={checked ? p.primary : p.muted}
                    />
                  ) : (
                    <MaterialCommunityIcons
                      name={step.kind === "request_secret" ? "lock-outline" : "wrench-outline"}
                      size={16}
                      color={p.muted}
                    />
                  )}
                  <Text style={{ color: p.ink, fontSize: 12.5, flex: 1 }}>{step.title}</Text>
                </Pressable>
                <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: tagColors.bg }}>
                  <Text style={{ color: tagColors.fg, fontSize: 10.5, fontFamily: fonts.bodySemi }}>{stepTag.label}</Text>
                </View>
              </View>
            );
          })}

          {!plan.legacyFallback ? (
            <Pressable
              testID="mobile-plugin-setup-probe-toggle"
              accessibilityRole="checkbox"
              accessibilityLabel="附带联网探测步骤"
              accessibilityState={{ checked: includeLiveProbe, disabled: preparing || applying }}
              disabled={preparing || applying}
              onPress={() => {
                const next = !includeLiveProbe;
                setIncludeLiveProbe(next);
                void handlePrepare(next);
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2 }}
            >
              <MaterialCommunityIcons
                name={includeLiveProbe ? "checkbox-marked" : "checkbox-blank-outline"}
                size={16}
                color={includeLiveProbe ? p.primary : p.muted}
              />
              <Text style={{ color: p.muted, fontSize: 11.5, flex: 1 }}>
                附带联网探测步骤（按需勾选，可能产生轻量上游请求）
              </Text>
            </Pressable>
          ) : null}

          {planExpired || conflictNotice ? (
            <View
              testID="mobile-plugin-setup-expired-banner"
              style={{
                padding: space.sm,
                borderRadius: radius.xs,
                backgroundColor: p.warnContainer,
                gap: space.xs,
              }}
            >
              <Text style={{ color: p.warn, fontSize: 12 }}>
                {conflictNotice || "当前设置方案已过期，请重新生成方案后再应用。"}
              </Text>
              <View testID="mobile-plugin-setup-regenerate-btn">
                <CardActionButton
                  palette={p}
                  size="sm"
                  variant="soft"
                  disabled={preparing}
                  a11y="重新生成方案"
                  onPress={() => void handlePrepare()}
                >
                  重新生成方案
                </CardActionButton>
              </View>
            </View>
          ) : null}

          {applicableSteps.length > 0 && !plan.legacyFallback ? (
            <View testID="mobile-plugin-setup-apply-btn" style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: 2 }}>
              <CardActionButton
                palette={p}
                size="sm"
                variant="primary"
                disabled={!canApply}
                a11y="确认应用"
                onPress={() => void handleApply()}
              >
                {applying ? "应用中…" : "确认应用"}
              </CardActionButton>
            </View>
          ) : null}
        </View>
      ) : null}

      {applyResult ? (
        <View
          testID="mobile-plugin-setup-apply-summary"
          style={{
            padding: space.sm,
            borderRadius: radius.xs,
            backgroundColor: applyResult.ok ? p.mintContainer : p.surface2,
          }}
        >
          <Text style={{ color: applyResult.ok ? p.mint : p.ink, fontSize: 12.5 }}>
            {applyResult.summary}
            {!applyResult.changed ? "（未产生变更）" : ""}
          </Text>
        </View>
      ) : null}

      {errorMsg ? (
        <View
          testID="mobile-plugin-setup-error"
          style={{
            padding: space.sm,
            borderRadius: radius.xs,
            backgroundColor: p.errorContainer,
          }}
        >
          <Text style={{ color: p.error, fontSize: 12 }}>{errorMsg}</Text>
        </View>
      ) : null}
    </View>
  );
});
