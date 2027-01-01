/** Session and role assignments intentionally use separate write paths. */
import { memo, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  OMP_MODEL_ROLES, OMP_QUICK_ROLE_CHIPS, formatEffortLabel, isPlausibleModelId, stripModelEffortSuffix,
  type AgentModelsResult, type OmpModelRole,
} from "@herdr-pocket/protocol";
import { pickerCatalog, pickerMatches } from "./mobilePickerCatalog";
import {
  getModelVerificationBadgeMeta,
  type ModelSwitchOutcome,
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

// About two portrait screens. Keep initial icon work bounded even for very large catalogs.
const MODEL_PAGE = 24;

export const MobileModelPickerSheet = memo(function MobileModelPickerSheet({
  visible, initialFocus = "model", harness, isOmp, isCodex, activeModelData, effectiveCurrentModel,
  resolvedLookupModel, effectiveModelOptionId, effectiveCurrentThinking, thinkingLevels, modelLoading, modelSwitching,
  modelError, switchOutcome, modelFilter, ompTab, editingRole, onFilterChange, onOmpTabChange,
  onEditingRoleChange, onSelectModel, onSelectThinking, onSelectRoleModel, onRetry, onRefresh, onDismiss,
}: MobileModelPickerSheetProps) {
  const p = usePalette();
  const [expandModels, setExpandModels] = useState(false);
  const [limit, setLimit] = useState(MODEL_PAGE);
  const [roleAttempt, setRoleAttempt] = useState<{ slot: OmpModelRole; id: string } | null>(null);
  const roles = isOmp && ompTab === "roles";
  const slot = roles ? editingRole : null;
  const overview = roles && !slot;
  const effortOnly = !roles && initialFocus === "thinking" && !expandModels;
  const showModels = !overview && !effortOnly;
  const current = effectiveCurrentModel || activeModelData.currentModel || "";
  const alias = isOmp && current.startsWith("@") ? current : "";
  const assigned = alias ? activeModelData.modelRoles?.[alias.slice(1).toLowerCase()] : undefined;
  const sessionId = resolvedLookupModel || stripModelEffortSuffix(assigned) || current;
  const target = slot ? activeModelData.modelRoles?.[slot] ?? "" : sessionId;
  const hint = roles ? undefined : effectiveModelOptionId;
  const catalog = useMemo(
    () => pickerCatalog(activeModelData.models, target, isCodex, hint),
    [activeModelData.models, target, isCodex, hint],
  );
  const query = modelFilter.trim();
  const filtered = useMemo(() => query ? pickerMatches(catalog.rows, query) : catalog.rows, [catalog, query]);
  const exact = query && filtered.find(m => m.id.toLowerCase() === query.toLowerCase());
  const busy = modelLoading || modelSwitching;
  const canEdit = activeModelData.canSwitch === true;
  const canThink = canEdit && activeModelData.canSwitchThinking !== false;
  const lock = !canEdit || busy;
  const levels = [...new Set(thinkingLevels.map(level => level.trim()).filter(Boolean))];
  const effort = effectiveCurrentThinking.trim().toLowerCase();
  const custom = query && !exact && canEdit && isPlausibleModelId(query);
  // A receipt can outlive the model on screen (external terminal changes).
  const differentReceipt = switchOutcome?.status === "confirmed" && (
    (switchOutcome.appliedModel && stripModelEffortSuffix(switchOutcome.appliedModel) !== sessionId) ||
    (switchOutcome.appliedEffort && switchOutcome.appliedEffort.toLowerCase() !== effort)
  );
  const status = !roles && !busy && !differentReceipt && switchOutcome?.status;
  const badge = status ? getModelVerificationBadgeMeta(status) : null;
  const error = busy ? null : modelError || (status && switchOutcome?.errorTitle);
  const roleFailed = roles && modelError && roleAttempt;
  const loadError = Boolean(modelError && !roleFailed && (!status || modelError !== switchOutcome?.errorTitle));
  const pending = activeModelData.catalogPending || activeModelData.pending;
  const stale = activeModelData.catalogStale || activeModelData.stale;
  const busyLabel = modelSwitching ? (roles ? "正在更新角色" : "正在切换") : "正在读取模型";
  const heading = { fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted };
  const line = { flexDirection: "row" as const, alignItems: "center" as const, gap: space.sm };
  const grow = { flex: 1, minWidth: 0 };
  const modelLabel = catalog.selected?.label || sessionId || "尚未识别";
  const selector = slot ? OMP_ROLE_LABELS[slot] : "当前会话";

  function filter(text: string) {
    setLimit(MODEL_PAGE);
    onFilterChange(text);
  }
  function select(id: string) {
    if (lock || !showModels || catalog.ambiguous.has(id.toLowerCase())) return;
    if (slot) {
      setRoleAttempt({ slot, id });
      onSelectRoleModel(slot, id);
    } else onSelectModel(id);
  }
  function retry() {
    if (busy) return;
    if (loadError) return onRefresh();
    if (!canEdit) return;
    if (roleFailed) onSelectRoleModel(roleFailed.slot, roleFailed.id);
    else if (!roles) onRetry();
  }

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title={roles ? "角色模型" : effortOnly ? "思考强度" : "切换模型"}
      sub={roles ? "修改角色绑定，不切换当前会话" : "用于当前会话，不修改全局默认模型"}
      headerRight={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新模型列表"
          disabled={busy}
          onPress={busy ? undefined : () => { setRoleAttempt(null); onRefresh(); }}
          style={({ pressed }) => ({
            width: MIN_TOUCH_TARGET_PT, height: MIN_TOUCH_TARGET_PT, borderRadius: radius.md,
            alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent",
          })}
        >
          {modelLoading ? <PocketSpinner size={16} /> :
            <MaterialCommunityIcons name="refresh" size={20} color={busy ? p.faint : p.muted} />}
        </Pressable>
      }
    >
      {isOmp && !effortOnly ? (
        <View style={{ flexDirection: "row", borderBottomWidth: 1, borderBottomColor: p.divider }}>
          {(["session", "roles"] as const).map(tab => {
            const selected = ompTab === tab;
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityState={{ selected, disabled: busy }}
                disabled={busy}
                onPress={busy ? undefined : () => { onOmpTabChange(tab); onEditingRoleChange(null); filter(""); }}
                style={{
                  flex: 1, minHeight: MIN_TOUCH_TARGET_PT, alignItems: "center", justifyContent: "center",
                  borderBottomWidth: 2, borderBottomColor: selected ? p.primary : "transparent",
                }}
              >
                <Text style={{ ...heading, color: selected ? p.accentText : p.muted }}>
                  {tab === "session" ? "当前会话" : "角色模型"}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {!roles ? (
        <View testID="mobile-model-picker-current" style={{ ...line, gap: space.md }}>
          <ModelBrandIcon model={sessionId} provider={catalog.selected?.provider ?? harness} size={24} color={p.ink} />
          <View style={{ ...grow, gap: 2 }}>
            <Text numberOfLines={1} style={heading}>
              当前模型{alias && alias !== sessionId ? ` · ${alias}` : ""}
            </Text>
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>
              {modelLabel}
            </Text>
            {sessionId && modelLabel !== sessionId ? (
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.mono, color: p.muted, fontSize: 12 }}>
                {sessionId}
              </Text>
            ) : null}
          </View>
          {badge && !loadError ? (
            <Text testID="mobile-model-verification-badge" style={{ ...heading,
              color: badge.tone === "error" ? p.error : badge.tone === "warning" ? p.warn : p.accentText }}>
              {badge.label}
            </Text>
          ) : null}
        </View>
      ) : slot ? (
        <Pressable
          accessibilityRole="button" accessibilityLabel="返回角色列表"
          onPress={() => { onEditingRoleChange(null); filter(""); }}
          style={{ ...line, minHeight: MIN_TOUCH_TARGET_PT }}
        >
          <MaterialCommunityIcons name="chevron-left" size={20} color={p.accentText} />
          <Text style={{ ...heading, color: p.accentText }}>返回</Text>
          <Text numberOfLines={1} style={{ ...heading, ...grow, color: p.ink }}>为{selector}选择模型</Text>
        </Pressable>
      ) : null}

      {busy ? (
        <View style={line}>
          {modelSwitching ? <PocketSpinner size={16} /> : null}
          <Text accessibilityLiveRegion="polite" style={heading}>{busyLabel}…</Text>
        </View>
      ) : error ? (
        <View testID="mobile-model-picker-error" style={{ ...line, paddingHorizontal: space.sm,
          backgroundColor: status === "fallback" ? p.warnContainer : p.errorContainer, borderRadius: radius.md }}>
          <View style={{ ...grow, paddingVertical: space.sm }}>
            <Text accessibilityLiveRegion="polite" style={{ ...heading, color: status === "fallback" ? p.warn : p.error }}>
              {roleFailed ? `${OMP_ROLE_LABELS[roleFailed.slot]} · ${roleFailed.id}：` : ""}{error}
            </Text>
            {!roles && !loadError && switchOutcome?.errorDetail ? (
              <Text numberOfLines={3} style={{ color: p.muted, fontSize: 12 }}>{switchOutcome.errorDetail}</Text>
            ) : null}
          </View>
          {loadError || (canEdit && status !== "fallback") ? (
            <PocketButton variant="text" onPress={retry} a11y="重试">重试</PocketButton>
          ) : null}
        </View>
      ) : pending || stale ? (
        <Text style={heading}>{pending ? "模型目录正在更新" : "当前为缓存列表，可刷新获取最新模型"}</Text>
      ) : null}
      {!canEdit ? (
        <Text style={{ ...heading, color: p.warn }}>{activeModelData.reason || "当前会话只读，不能切换模型"}</Text>
      ) : null}

      {!roles && (levels.length > 0 || effortOnly) ? (
        <View style={{ gap: space.xs }}>
          {!effortOnly && initialFocus === "thinking" ? (
            <PocketButton variant="text" onPress={() => setExpandModels(false)}>返回思考强度</PocketButton>
          ) : !effortOnly ? <Text style={heading}>思考强度</Text> : null}
          {!levels.length && !busy ? <Text style={heading}>当前模型没有可选的思考强度</Text> : null}
          {!canThink && canEdit && levels.length ? <Text style={heading}>当前模型的思考强度只读</Text> : null}
          <View style={{ flexDirection: effortOnly ? "column" : "row", flexWrap: effortOnly ? "nowrap" : "wrap", gap: space.xs }}>
            {!effort && levels.length && !levels.some(level => level.toLowerCase() === "default") ? (
              <Pressable
                accessibilityRole="radio" accessibilityLabel="默认思考强度"
                accessibilityState={{ checked: false, disabled: true }} disabled
                style={{ ...line, minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: space.sm }}
              >
                <EffortMeter dots={0} active={false} palette={p} />
                <Text style={heading}>默认</Text>
              </Pressable>
            ) : null}
            {levels.map((level, idx) => {
              const active = effort === level.toLowerCase();
              const disabled = !canThink || busy;
              return (
                <Pressable
                  key={level} accessibilityRole="radio" accessibilityLabel={`思考强度 ${formatEffortLabel(level)}`}
                  accessibilityState={{ checked: active, disabled }} disabled={disabled}
                  onPress={disabled ? undefined : () => onSelectThinking(level)}
                  style={({ pressed }) => ({
                    ...line, minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: space.sm, maxWidth: "100%",
                    borderRadius: radius.sm, backgroundColor: active ? p.accentContainer : pressed ? p.surface3 : "transparent",
                  })}
                >
                  <EffortMeter dots={effortDotCount(level, idx, levels.length)} active={active} palette={p} />
                  <Text numberOfLines={1} style={{ ...heading, flexShrink: 1, color: active ? p.accentText : disabled ? p.muted : p.ink }}>
                    {formatEffortLabel(level)}
                  </Text>
                  {active ? <MaterialCommunityIcons name="check" size={16} color={p.accentText} /> : null}
                </Pressable>
              );
            })}
          </View>
          {effortOnly ? (
            <PocketButton variant="text" onPress={() => setExpandModels(true)}>切换模型</PocketButton>
          ) : null}
        </View>
      ) : null}

      {overview ? (
        <View>
          {OMP_MODEL_ROLES.map(role => (
            <Pressable
              key={role} accessibilityRole="button" accessibilityLabel={`设置${OMP_ROLE_LABELS[role]}`}
              disabled={lock} onPress={lock ? undefined : () => { onEditingRoleChange(role); filter(""); }}
              style={({ pressed }) => ({
                ...line, minHeight: MIN_TOUCH_TARGET_PT, paddingVertical: space.md,
                borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: pressed ? p.surface3 : "transparent",
              })}
            >
              <View style={grow}>
                <Text style={{ ...heading, color: p.ink }}>{OMP_ROLE_LABELS[role]} · {role}</Text>
                <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
                  {activeModelData.modelRoles?.[role] || "未分配"}
                </Text>
              </View>
              {!lock ? <MaterialCommunityIcons name="chevron-right" size={18} color={p.muted} /> : null}
            </Pressable>
          ))}
        </View>
      ) : null}

      {showModels ? (
        <View style={{ gap: space.sm }}>
          <PocketSearch
            value={modelFilter} onChangeText={filter} placeholder={canEdit ? "搜索模型、提供商或输入模型 ID" : "搜索模型或提供商"}
            editable={!modelSwitching} style={{ borderRadius: radius.md }}
            onSubmitEditing={() => {
              // Never submit a partial search to an arbitrary provider.
              if (exact) select(exact.id);
              else if (query && filtered.length === 1) select(filtered[0]!.id);
            }}
          />
          {isOmp && !roles && canEdit && !query ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled">
              {OMP_QUICK_ROLE_CHIPS.map(role => (
                <Pressable
                  key={role} accessibilityRole="button" accessibilityLabel={`当前会话使用 ${OMP_ROLE_LABELS[role]}`}
                  disabled={lock} onPress={lock ? undefined : () => select(`@${role}`)}
                  style={({ pressed }) => ({
                    minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: space.sm, justifyContent: "center",
                    backgroundColor: pressed ? p.surface3 : "transparent",
                  })}
                >
                  <Text style={{ ...heading, color: alias === `@${role}` ? p.accentText : p.muted }}>@{role}</Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}
          <View>
            {filtered.slice(0, limit).map(model => {
              const active = catalog.selected === model;
              const conflict = catalog.ambiguous.has(model.id.toLowerCase());
              const disabled = lock || conflict;
              const context = formatContextHint(model.contextWindow);
              const meta = [
                model.provider && !model.id.startsWith(model.provider + "/") ? model.provider : "",
                model.label !== model.id ? model.id : "",
                context && !conflict ? `${context} 上下文` : "",
                conflict ? "多个提供商共用此 ID，无法区分" : "",
              ].filter(Boolean).join(" · ");
              return (
                <Pressable
                  key={model.id} accessibilityRole="radio" accessibilityLabel={model.id}
                  accessibilityState={{ checked: active, disabled }} disabled={disabled}
                  onPress={disabled ? undefined : () => select(model.id)}
                  style={({ pressed }) => ({
                    ...line, paddingVertical: space.md, paddingHorizontal: space.sm, minHeight: MIN_TOUCH_TARGET_PT,
                    backgroundColor: pressed ? p.surface3 : active ? p.accentContainer : "transparent",
                    borderRadius: radius.sm,
                  })}
                >
                  <ModelBrandIcon model={model.id} provider={model.provider} label={model.label} size={19} color={p.muted} />
                  <View style={grow}>
                    <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.bodyBold, fontSize: 15,
                      color: active ? p.accentText : disabled ? p.muted : p.ink }}>
                      {model.label || model.id}
                    </Text>
                    {meta ? <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>{meta}</Text> : null}
                  </View>
                  {active ? <MaterialCommunityIcons name="check" size={20} color={p.accentText} /> : null}
                </Pressable>
              );
            })}
            {filtered.length > limit ? (
              <PocketButton variant="text" onPress={() => setLimit(limit + MODEL_PAGE)}>显示更多（剩余 {filtered.length - limit}）</PocketButton>
            ) : null}
            {!filtered.length && !busy && !pending ? (
              <Text style={{ ...heading, textAlign: "center", paddingVertical: space.md }}>
                {query ? "没有匹配的模型" : "尚无可用模型"}
              </Text>
            ) : null}
            {custom ? (
              <Pressable
                accessibilityRole="button" accessibilityLabel={`${selector}使用自定义模型 ${query}`}
                disabled={lock} onPress={lock ? undefined : () => select(query)}
                style={{ ...line, minHeight: MIN_TOUCH_TARGET_PT, paddingHorizontal: space.sm }}
              >
                <Text style={{ ...heading, color: p.accentText }}>按 ID 指定</Text>
                <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...grow, fontFamily: fonts.mono, color: p.ink }}>{query}</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </PocketSheet>
  );
});
