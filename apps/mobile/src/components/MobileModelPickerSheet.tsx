/**
 * Single-trip Mobile Model & Reasoning Effort Picker built on `PocketSheet`.
 *
 * Pinned `当前模型` card with honest verification badge, visual dot `EffortMeter`
 * (`>= 44pt` touch targets), searchable model list (`>= 44pt` rows), OMP role tabs,
 * inline error banner with one-tap `重试`, and in-flight switching lock.
 */
import { memo, useMemo } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  OMP_MODEL_ROLES, OMP_QUICK_ROLE_CHIPS, formatEffortLabel, stripModelEffortSuffix,
  type AgentModelsResult, type OmpModelRole,
} from "@herdr-pocket/protocol";
import { isEquivalentMobileModel } from "../lib/mobileModelSelection";
import {
  getModelVerificationBadgeMeta,
  type ModelSwitchOutcome, type ModelSwitchVerificationStatus,
} from "../lib/modelSwitchStatus";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketButton, PocketSearch, PocketSpinner, PocketSheet } from "./pocket";

const MIN_TOUCH_TARGET_PT = 44;

const OMP_ROLE_LABELS: Record<OmpModelRole, string> = {
  default: "主模型", smol: "轻量快速", slow: "深度慢想", plan: "架构规划", commit: "提交摘要",
};

const EFFORT_DOT_RANK: Record<string, number> = {
  off: 0, none: 0, disabled: 0, minimal: 1, min: 1, fast: 1, rush: 1, low: 1,
  default: 2, auto: 2, enabled: 2, normal: 2, medium: 2, med: 2,
  high: 3, smart: 3, xhigh: 4, max: 4, ultra: 4, persistent: 4,
};

function effortDotCount(level: string, index: number, total: number): number {
  const key = level.trim().toLowerCase();
  if (Object.hasOwn(EFFORT_DOT_RANK, key)) return EFFORT_DOT_RANK[key]!;
  return total <= 1 ? 2 : Math.min(4, Math.max(1, Math.round(((index + 1) / total) * 4)));
}

function badgePalette(tone: "confirmed" | "pending" | "warning" | "error", p: Palette) {
  if (tone === "confirmed") return { bg: p.mintContainer, fg: p.mint, border: p.divider };
  if (tone === "warning") return { bg: p.warnContainer, fg: p.warn, border: p.divider };
  if (tone === "error") return { bg: p.errorContainer, fg: p.error, border: p.errorBorder };
  return { bg: p.accentContainer, fg: p.accentText, border: p.accentBorder };
}

function formatContextHint(contextWindow?: number): string | null {
  if (!contextWindow || !Number.isFinite(contextWindow)) return null;
  if (contextWindow >= 1_000_000) {
    const val = contextWindow / 1_000_000;
    return `${val.toFixed(contextWindow % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  return `${Math.round(contextWindow / 1_000)}k`;
}

/** Visual dot intensity gauge for a reasoning effort level. */
export const EffortMeter = memo(function EffortMeter({
  dots, active, palette,
}: { dots: number; active: boolean; palette: Palette }) {
  const filledColor = active ? palette.accentText : palette.ink;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
      {[0, 1, 2, 3].map((idx) => (
        <View
          key={idx}
          style={{
            width: 5, height: 5, borderRadius: 2.5,
            backgroundColor: idx < dots ? filledColor : palette.divider,
            opacity: idx < dots ? 1 : 0.65,
          }}
        />
      ))}
    </View>
  );
});

export interface MobileModelPickerSheetProps {
  visible: boolean;
  initialFocus?: "model" | "thinking";
  harness: string;
  isOmp: boolean;
  isCodex: boolean;
  activeModelData: AgentModelsResult;
  effectiveCurrentModel?: string;
  resolvedLookupModel?: string;
  effectiveModelOptionId?: string;
  effectiveCurrentThinking: string;
  thinkingLevels: string[];
  modelLoading: boolean;
  modelSwitching: boolean;
  modelError: string | null;
  switchOutcome: ModelSwitchOutcome | null;
  modelFilter: string;
  ompTab: "session" | "roles";
  editingRole: OmpModelRole | null;
  onFilterChange: (text: string) => void;
  onOmpTabChange: (tab: "session" | "roles") => void;
  onEditingRoleChange: (role: OmpModelRole | null) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThinking: (level: string) => void;
  onSelectRoleModel: (slot: OmpModelRole, modelId: string) => void;
  onRetry: () => void;
  onRefresh: () => void;
  onDismiss: () => void;
}

export const MobileModelPickerSheet = memo(function MobileModelPickerSheet({
  visible, harness, isOmp, isCodex, activeModelData, effectiveCurrentModel, resolvedLookupModel,
  effectiveModelOptionId, effectiveCurrentThinking, thinkingLevels, modelLoading, modelSwitching,
  modelError, switchOutcome, modelFilter, ompTab, editingRole, onFilterChange, onOmpTabChange,
  onEditingRoleChange, onSelectModel, onSelectThinking, onSelectRoleModel, onRetry, onRefresh, onDismiss,
}: MobileModelPickerSheetProps) {
  const p = usePalette();
  const canSwitch = activeModelData.canSwitch !== false;
  const controlsDisabled = !canSwitch || modelSwitching;

  const q = modelFilter.trim().toLowerCase();
  const filteredModels = useMemo(
    () => activeModelData.models.filter((m) =>
      !q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q) || (m.provider?.toLowerCase().includes(q) ?? false)),
    [activeModelData.models, q],
  );

  const trimmedFilter = modelFilter.trim();
  const exactMatch = trimmedFilter ? filteredModels.some((m) => m.id.toLowerCase() === trimmedFilter.toLowerCase()) : false;
  const canCustom = Boolean(trimmedFilter && !exactMatch && canSwitch);
  const showRoleOverview = isOmp && ompTab === "roles" && editingRole === null;
  const roleTargetModel = editingRole ? activeModelData.modelRoles?.[editingRole] : undefined;
  const showEffortSection = !showRoleOverview && ompTab === "session" && thinkingLevels.length > 0;
  const showOmpRoleChips = isOmp && ompTab === "session" && canSwitch;

  const currentModelDisplay = effectiveCurrentModel ? effectiveCurrentModel.split("/").pop() || effectiveCurrentModel : "未识别模型";
  const verificationStatus: ModelSwitchVerificationStatus | null = switchOutcome?.status ?? (effectiveCurrentModel ? "confirmed" : null);
  const badge = verificationStatus ? getModelVerificationBadgeMeta(verificationStatus) : null;
  const badgeColors = badge ? badgePalette(badge.tone, p) : null;
  const hasDefaultOption = useMemo(() => thinkingLevels.some((lvl) => lvl.trim().toLowerCase() === "default"), [thinkingLevels]);
  const errorTitle = modelError || switchOutcome?.errorTitle || null;
  const errorDetail = !modelError ? switchOutcome?.errorDetail : undefined;

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="模型与思考强度"
      sub={harness ? `${harness} · 单次选择模型或推理强度` : "单次选择模型或推理强度"}
      headerRight={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新模型列表"
          disabled={modelLoading || modelSwitching}
          onPress={onRefresh}
          hitSlop={6}
          style={({ pressed }) => ({
            width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center",
            backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.divider,
            opacity: modelLoading || modelSwitching ? 0.55 : 1,
          })}
        >
          {modelLoading ? <PocketSpinner size={16} /> : <MaterialCommunityIcons name="refresh" size={18} color={p.muted} />}
        </Pressable>
      }
      maxHeight="88%"
    >
      {/* 1. Pinned Current Model Card with Honest Verification Badge */}
      <View
        testID="mobile-model-picker-current"
        style={{
          borderRadius: radius.card, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider,
          paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.muted }}>当前模型</Text>
          {modelSwitching ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <PocketSpinner size={12} />
              <Text style={{ fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.accentText }}>切换中…</Text>
            </View>
          ) : badge && badgeColors ? (
            <View
              testID="mobile-model-verification-badge"
              style={{
                paddingHorizontal: 8, paddingVertical: 2.5, borderRadius: radius.pill,
                backgroundColor: badgeColors.bg, borderWidth: 1, borderColor: badgeColors.border,
              }}
            >
              <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: badgeColors.fg }}>{badge.label}</Text>
            </View>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 }}>
          <ModelBrandIcon model={effectiveCurrentModel} provider={harness} size={18} color={p.ink} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.monoBold, fontSize: 14, color: p.ink }}>
              {currentModelDisplay}
            </Text>
            {effectiveCurrentModel && effectiveCurrentModel !== currentModelDisplay ? (
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                {effectiveCurrentModel}
              </Text>
            ) : null}
          </View>
          {effectiveCurrentThinking ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 9, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: p.accentContainer }}>
              <EffortMeter
                dots={effortDotCount(
                  effectiveCurrentThinking,
                  Math.max(0, thinkingLevels.findIndex((l) => l.toLowerCase() === effectiveCurrentThinking)),
                  thinkingLevels.length,
                )}
                active
                palette={p}
              />
              <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.accentText }}>
                {formatEffortLabel(effectiveCurrentThinking, true)}
              </Text>
            </View>
          ) : null}
        </View>
        {switchOutcome?.status === "fallback" && switchOutcome.fallbackFrom ? (
          <Text style={{ fontSize: 11.5, color: p.warn }}>请求模型 {switchOutcome.fallbackFrom} 不可用，已回退</Text>
        ) : null}
      </View>

      {/* 2. Error / Rejection Banner with One-Tap Retry */}
      {errorTitle ? (
        <View
          testID="mobile-model-picker-error"
          style={{
            borderRadius: radius.md, backgroundColor: p.errorContainer, borderWidth: 1, borderColor: p.errorBorder,
            padding: space.md, gap: space.sm,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <MaterialCommunityIcons name="alert-circle-outline" size={18} color={p.error} style={{ marginTop: 1 }} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.error }}>{errorTitle}</Text>
              {errorDetail ? <Text numberOfLines={3} style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>{errorDetail}</Text> : null}
            </View>
          </View>
          <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
            <PocketButton variant="soft" size="md" icon="refresh" disabled={modelSwitching} onPress={onRetry} a11y="重试">重试</PocketButton>
          </View>
        </View>
      ) : null}

      {!canSwitch ? (
        <View style={{ borderRadius: radius.md, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, paddingHorizontal: space.md, paddingVertical: space.sm }}>
          <Text style={{ fontSize: 12.5, color: p.error }}>{activeModelData.reason || "当前会话不支持切换模型"}</Text>
        </View>
      ) : null}

      {/* 3. Dot EffortMeter Selector (>= 44pt Touch Targets) */}
      {showEffortSection ? (
        <View style={{ gap: space.xs }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>思考强度</Text>
            <Text style={{ fontSize: 11.5, color: p.muted }}>按模型自动记住偏好</Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {!hasDefaultOption && !effectiveCurrentThinking ? (
              <Pressable
                accessibilityRole="radio"
                accessibilityLabel="默认思考强度"
                accessibilityState={{ checked: true, disabled: controlsDisabled }}
                disabled
                style={{
                  minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: 14, borderRadius: radius.pill,
                  flexDirection: "row", alignItems: "center", gap: 7,
                  backgroundColor: p.accentContainer, borderWidth: 1, borderColor: p.primary,
                }}
              >
                <EffortMeter dots={2} active palette={p} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.accentText }}>默认</Text>
              </Pressable>
            ) : null}
            {thinkingLevels.map((lvl, idx) => {
              const active = effectiveCurrentThinking === lvl.toLowerCase();
              const dots = effortDotCount(lvl, idx, thinkingLevels.length);
              return (
                <Pressable
                  key={lvl}
                  accessibilityRole="radio"
                  accessibilityLabel={`思考强度 ${formatEffortLabel(lvl)}`}
                  accessibilityState={{ checked: active, disabled: controlsDisabled }}
                  disabled={controlsDisabled}
                  onPress={() => onSelectThinking(lvl)}
                  style={({ pressed }) => ({
                    minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: 14, borderRadius: radius.pill,
                    flexDirection: "row", alignItems: "center", gap: 7,
                    backgroundColor: active ? p.accentContainer : pressed ? p.surface3 : p.surface,
                    borderWidth: 1, borderColor: active ? p.primary : p.divider, opacity: controlsDisabled ? 0.5 : 1,
                  })}
                >
                  <EffortMeter dots={dots} active={active} palette={p} />
                  <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 13, color: active ? p.accentText : p.ink }}>
                    {formatEffortLabel(lvl)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* 4. OMP Role Tabs & Quick Chips */}
      {isOmp ? (
        <View style={{ gap: space.xs }}>
          <View style={{ flexDirection: "row", backgroundColor: p.surface2, borderRadius: radius.pill, padding: 3, borderWidth: 1, borderColor: p.divider }}>
            {(["session", "roles"] as const).map((tab) => {
              const selected = ompTab === tab;
              return (
                <Pressable
                  key={tab}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  onPress={() => { onOmpTabChange(tab); onEditingRoleChange(null); onFilterChange(""); }}
                  style={{ flex: 1, minHeight: MIN_TOUCH_TARGET_PT - 4, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: selected ? p.surface : "transparent" }}
                >
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: selected ? p.accentText : p.muted }}>
                    {tab === "session" ? "会话模型 (/switch)" : "角色模型 (/model)"}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {showOmpRoleChips ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingVertical: 2 }}>
              {OMP_QUICK_ROLE_CHIPS.map((slot) => {
                const assigned = activeModelData.modelRoles?.[slot];
                const assignedClean = assigned ? stripModelEffortSuffix(assigned) : "";
                const active = Boolean(assignedClean && resolvedLookupModel && isEquivalentMobileModel(assignedClean, resolvedLookupModel));
                return (
                  <Pressable
                    key={slot}
                    disabled={controlsDisabled}
                    onPress={() => onSelectModel(`@${slot}`)}
                    style={({ pressed }) => ({
                      minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: 12, borderRadius: radius.pill, justifyContent: "center",
                      borderWidth: 1, borderColor: active ? p.primary : p.divider,
                      backgroundColor: active ? p.accentContainer : pressed ? p.surface3 : p.surface, opacity: controlsDisabled ? 0.5 : 1,
                    })}
                  >
                    <Text style={{ fontFamily: fonts.monoBold, fontSize: 12, color: active ? p.accentText : p.muted }}>{`@${slot}`}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
          {ompTab === "roles" && editingRole !== null ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回角色列表"
                onPress={() => { onEditingRoleChange(null); onFilterChange(""); }}
                style={({ pressed }) => ({
                  minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: 12, borderRadius: radius.pill,
                  flexDirection: "row", alignItems: "center", gap: 4,
                  backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.divider,
                })}
              >
                <MaterialCommunityIcons name="chevron-left" size={16} color={p.ink} />
                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>返回</Text>
              </Pressable>
              <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 13, color: p.accentText }}>
                {`设置 ${editingRole} (${OMP_ROLE_LABELS[editingRole]})`}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 5. Searchable Model List (>= 44pt rows) */}
      {!showRoleOverview ? (
        <PocketSearch
          value={modelFilter}
          onChangeText={onFilterChange}
          placeholder={editingRole ? `筛选或输入 ${editingRole} 角色模型 ID…` : "筛选或输入模型 ID…"}
          editable={!controlsDisabled}
          returnKeyType="go"
          onSubmitEditing={() => {
            if (controlsDisabled) return;
            const targetId = filteredModels.length > 0 ? filteredModels[0]!.id : trimmedFilter;
            if (!targetId) return;
            if (editingRole) onSelectRoleModel(editingRole, targetId);
            else onSelectModel(targetId);
          }}
        />
      ) : null}

      <View style={{ borderRadius: radius.card, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, overflow: "hidden" }}>
        {showRoleOverview ? (
          OMP_MODEL_ROLES.map((slot, idx) => {
            const assigned = activeModelData.modelRoles?.[slot];
            return (
              <Pressable
                key={slot}
                disabled={controlsDisabled}
                onPress={() => { onEditingRoleChange(slot); onFilterChange(""); }}
                style={({ pressed }) => ({
                  minHeight: MIN_TOUCH_TARGET_PT + 10, flexDirection: "row", alignItems: "center", gap: 10,
                  paddingHorizontal: space.md, paddingVertical: space.sm,
                  borderTopWidth: idx === 0 ? 0 : 1, borderTopColor: p.divider,
                  backgroundColor: pressed ? p.surface3 : "transparent", opacity: controlsDisabled ? 0.5 : 1,
                })}
              >
                <MaterialCommunityIcons name="tune-variant" size={16} color={p.accentText} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>{`${slot} (${OMP_ROLE_LABELS[slot]})`}</Text>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11.5, color: assigned ? p.accentText : p.faint }}>
                    {assigned || "还没选，点此分配"}
                  </Text>
                </View>
                <MaterialCommunityIcons name="chevron-right" size={16} color={p.muted} />
              </Pressable>
            );
          })
        ) : modelLoading && filteredModels.length === 0 ? (
          <View style={{ paddingVertical: space.xl, alignItems: "center" }}><PocketSpinner size={20} /></View>
        ) : filteredModels.length === 0 && !canCustom ? (
          <Text style={{ textAlign: "center", paddingVertical: space.xl, fontSize: 13, color: p.faint }}>没有找到匹配的模型</Text>
        ) : (
          <>
            {filteredModels.map((m, idx) => {
              const active = editingRole
                ? Boolean(roleTargetModel && isEquivalentMobileModel(m.id, roleTargetModel))
                : Boolean((effectiveModelOptionId && m.id.toLowerCase() === effectiveModelOptionId.toLowerCase()) ||
                    (resolvedLookupModel && isEquivalentMobileModel(m.id, resolvedLookupModel, isCodex)));
              const ctxHint = formatContextHint(m.contextWindow);
              return (
                <Pressable
                  key={m.id}
                  accessibilityRole="radio"
                  accessibilityLabel={m.id}
                  accessibilityState={{ checked: active, disabled: controlsDisabled }}
                  disabled={controlsDisabled}
                  onPress={() => (editingRole ? onSelectRoleModel(editingRole, m.id) : onSelectModel(m.id))}
                  style={({ pressed }) => ({
                    minHeight: MIN_TOUCH_TARGET_PT + 4, flexDirection: "row", alignItems: "center", gap: 10,
                    paddingHorizontal: space.md, paddingVertical: 10,
                    borderTopWidth: idx === 0 ? 0 : 1, borderTopColor: p.divider,
                    backgroundColor: pressed ? p.surface3 : active ? p.accentContainer : "transparent",
                    opacity: controlsDisabled ? 0.5 : 1,
                  })}
                >
                  <ModelBrandIcon model={m.id} provider={m.provider} label={m.label} size={16} color={active ? p.accentText : p.muted} />
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: active ? fonts.monoBold : fonts.mono, fontSize: 13, color: active ? p.accentText : p.ink }}>
                      {m.id}
                    </Text>
                    {m.label && m.label !== m.id ? <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>{m.label}</Text> : null}
                  </View>
                  {ctxHint ? <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>{ctxHint}</Text> : null}
                  <Text style={{ fontSize: 11, color: p.faint }}>{m.source === "current" ? "当前" : m.source === "recent" ? "常用" : "目录"}</Text>
                  {active ? <MaterialCommunityIcons name="check" size={16} color={p.accentText} /> : null}
                </Pressable>
              );
            })}
            {canCustom ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={editingRole ? `设为 ${editingRole}: ${trimmedFilter}` : `切换到 ${trimmedFilter}`}
                disabled={controlsDisabled}
                onPress={() => (editingRole ? onSelectRoleModel(editingRole, trimmedFilter) : onSelectModel(trimmedFilter))}
                style={({ pressed }) => ({
                  minHeight: MIN_TOUCH_TARGET_PT + 4, flexDirection: "row", alignItems: "center", gap: 10,
                  paddingHorizontal: space.md, paddingVertical: 10,
                  borderTopWidth: filteredModels.length > 0 ? 1 : 0, borderTopColor: p.divider,
                  backgroundColor: pressed ? p.surface3 : "transparent",
                })}
              >
                <ModelBrandIcon model={trimmedFilter} size={16} color={p.accentText} />
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontFamily: fonts.monoBold, fontSize: 13, color: p.accentText }}>
                  {editingRole ? `设为 ${editingRole}: ${trimmedFilter}` : `切换到 ${trimmedFilter}`}
                </Text>
                <Text style={{ fontSize: 11, color: p.muted }}>自定义</Text>
              </Pressable>
            ) : null}
          </>
        )}
      </View>
    </PocketSheet>
  );
});
