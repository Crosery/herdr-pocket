import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type {
  AssistantPluginConfigView,
  OfficialAssistantPluginCatalogEntry,
  PluginConfigField,
  PluginModelCapabilityProfile,
  PluginModelCatalogSnapshot,
  PluginModelUsageRecord,
} from "@herdr-pocket/protocol";
import { fetchMobilePluginModels, getMobilePluginModels, resetMobilePluginLearning } from "../lib/mobilePluginModelsClient";
import {
  MOBILE_PLUGIN_DEFAULT_MODEL_HINT,
  buildPluginFetchModelsPayload,
  type MobilePluginConfigWithReuse,
} from "../lib/mobilePluginZeroBurdenHelper";

const MS_PER_SECOND = 1000;
const WHOLE_SECOND_DISPLAY_THRESHOLD_SEC = 10;
const MOBILE_MODEL_AUTO_FETCH_DEBOUNCE_MS = 650;
const MOBILE_MODEL_CHIPS_MAX_HEIGHT = 148;
const DEFAULT_VISIBLE_LEARNED_PROFILES = 8;
const MAX_PROFILE_CARD_TAGS = 3;

export interface MobilePluginDynamicPalette {
  dark?: boolean; ink: string; muted: string; faint?: string; primary: string; onPrimary: string;
  divider: string; surface: string; surface2: string; accentText: string; accentContainer?: string; warn?: string;
}

export interface MobilePluginDynamicModelFieldProps {
  palette: MobilePluginDynamicPalette;
  entry: OfficialAssistantPluginCatalogEntry;
  field: PluginConfigField;
  value: string;
  draftValues: Record<string, string | number | boolean>;
  draftSecrets: Record<string, string>;
  savedConfig?: AssistantPluginConfigView;
  autoReusing?: boolean;
  effectiveProviderLabel?: string | null;
  onChange: (nextModel: string) => void;
  onToast?: (msg: string) => void;
  renderInput?: (props: { value: string; onChangeText: (v: string) => void; placeholder?: string; secureTextEntry?: boolean }) => ReactNode;
}

const formatSec = (ms: number): string =>
  !Number.isFinite(ms) || ms <= 0
    ? "0.1s"
    : ms >= WHOLE_SECOND_DISPLAY_THRESHOLD_SEC * MS_PER_SECOND
      ? `${Math.round(ms / MS_PER_SECOND)}s`
      : `${(ms / MS_PER_SECOND).toFixed(1)}s`;

export function MobilePluginDynamicModelField({
  palette: p, entry, field, value, draftValues, draftSecrets, savedConfig, autoReusing = false, effectiveProviderLabel = null, onChange, onToast, renderInput,
}: MobilePluginDynamicModelFieldProps) {
  const [catalog, setCatalog] = useState<PluginModelCatalogSnapshot | null>(null);
  const [profiles, setProfiles] = useState<PluginModelCapabilityProfile[]>([]);
  const [usage, setUsage] = useState<PluginModelUsageRecord[]>([]);
  const [fetching, setFetching] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [customMode, setCustomMode] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [learnedOpen, setLearnedOpen] = useState(false);
  const [showAllLearned, setShowAllLearned] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const lastAutoSigRef = useRef<string>("");
  const requestSeqRef = useRef<number>(0);
  const activePluginIdRef = useRef<string>(entry.id);
  activePluginIdRef.current = entry.id;

  const baseUrl = String(draftValues.baseUrl ?? savedConfig?.values?.baseUrl ?? "").trim();
  const provider = String(draftValues.provider ?? savedConfig?.values?.provider ?? "openai_compat").trim();
  const draftApiKey = String(draftSecrets.apiKey ?? "").trim();
  const hasSavedKey = savedConfig?.secrets?.apiKey?.set === true;
  const hasCreds = Boolean(baseUrl && (draftApiKey || hasSavedKey));

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const targetPluginId = entry.id;
    setCatalog(null); setProfiles([]); setUsage([]); setErrorMsg(null);
    setCustomMode(false); setShowAll(false); setLearnedOpen(false); setShowAllLearned(false); setHydrated(false);
    lastAutoSigRef.current = "";
    let alive = true;
    void getMobilePluginModels(targetPluginId)
      .then((res) => {
        if (!alive || activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
        setCatalog(res?.catalog && Array.isArray(res.catalog.models) ? res.catalog : null);
        setProfiles(Array.isArray(res?.profiles) ? res.profiles : []);
        setUsage(Array.isArray(res?.usage) ? res.usage : []);
        setHydrated(true);
      })
      .catch(() => { if (alive && activePluginIdRef.current === targetPluginId && requestSeqRef.current === seq) setHydrated(true); });
    return () => { alive = false; };
  }, [entry.id]);

  const handleFetch = useCallback(async (silent = false) => {
    const seq = ++requestSeqRef.current;
    const targetPluginId = entry.id;
    setFetching(true); setErrorMsg(null);
    try {
      const payload = buildPluginFetchModelsPayload(
        entry.configFields,
        savedConfig as MobilePluginConfigWithReuse | undefined,
        draftValues,
        draftSecrets,
      );
      const res = await fetchMobilePluginModels(targetPluginId, payload);
      if (activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
      const safeCat = res?.catalog && Array.isArray(res.catalog.models) ? res.catalog : null;
      setCatalog(safeCat); setProfiles(Array.isArray(res?.profiles) ? res.profiles : []); setUsage(Array.isArray(res?.usage) ? res.usage : []);
      if (!silent) {
        const count = safeCat?.models.length ?? 0;
        onToast?.(count > 0 ? `已拉取 ${count} 个上游模型` : "上游返回空列表，可手动填写");
      }
    } catch (err) {
      if (activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : "拉取上游模型失败";
      setErrorMsg(msg); if (!silent) onToast?.(msg);
    } finally {
      if (activePluginIdRef.current === targetPluginId && requestSeqRef.current === seq) setFetching(false);
    }
  }, [draftSecrets, draftValues, entry.id, onToast]);

  useEffect(() => {
    if (!hydrated || !hasCreds || (catalog && Array.isArray(catalog.models) && catalog.models.length > 0)) return;
    const sig = `${entry.id}|${provider}|${baseUrl}|${draftApiKey ? "draft" : "saved"}`;
    if (lastAutoSigRef.current === sig) return;
    const timer = setTimeout(() => { lastAutoSigRef.current = sig; void handleFetch(true); }, MOBILE_MODEL_AUTO_FETCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [baseUrl, catalog, draftApiKey, entry.id, handleFetch, hasCreds, hydrated, provider]);

  const handleReset = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    const targetPluginId = entry.id;
    setResetting(true);
    try {
      const res = await resetMobilePluginLearning(targetPluginId);
      if (activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
      setProfiles(Array.isArray(res?.profiles) ? res.profiles : []); setUsage(Array.isArray(res?.usage) ? res.usage : []);
      onToast?.("已重置模型实测学习记录");
    } catch (err) {
      if (activePluginIdRef.current === targetPluginId) onToast?.(err instanceof Error ? err.message : "重置学习记录失败");
    } finally {
      if (activePluginIdRef.current === targetPluginId && requestSeqRef.current === seq) setResetting(false);
    }
  }, [entry.id, onToast]);

  const safeProfiles = Array.isArray(profiles) ? profiles : [];
  const safeUsage = Array.isArray(usage) ? usage : [];
  const usageByModel = useMemo(() => new Map(safeUsage.map((u) => [u.modelId, u] as const)), [safeUsage]);
  const allModels = catalog && Array.isArray(catalog.models) ? catalog.models : [];
  const matching = useMemo(() => allModels.filter((m) => m.modalityMatch !== false), [allModels]);
  const hiddenCount = allModels.length - matching.length;
  const visible = useMemo(() => {
    const base = showAll || matching.length === 0 ? allModels : matching;
    if (value && !base.some((m) => m.id === value)) {
      return [{ id: value, label: `${value}（当前）` }, ...base];
    }
    return base;
  }, [allModels, matching, showAll, value]);
  const hasModels = allModels.length > 0;

  const learnedRows = useMemo(() => {
    const seen = new Set<string>();
    const rows: Array<{ modelId: string; strengthsZh: string; bestFor: string[]; usage?: PluginModelUsageRecord }> = [];
    for (const prof of safeProfiles) {
      if (!prof?.modelId || seen.has(prof.modelId)) continue;
      seen.add(prof.modelId);
      rows.push({ modelId: prof.modelId, strengthsZh: prof.strengthsZh || "上游可用模型", bestFor: Array.isArray(prof.bestFor) ? prof.bestFor : [], usage: usageByModel.get(prof.modelId) });
    }
    for (const rec of safeUsage) {
      if (!rec?.modelId || seen.has(rec.modelId)) continue;
      seen.add(rec.modelId);
      rows.push({ modelId: rec.modelId, strengthsZh: "来自真实调用实测记录", bestFor: Array.isArray(rec.bestScenarios) ? rec.bestScenarios : [], usage: rec });
    }
    return rows;
  }, [safeProfiles, safeUsage, usageByModel]);
  const visibleLearned = showAllLearned ? learnedRows : learnedRows.slice(0, DEFAULT_VISIBLE_LEARNED_PROFILES);
  const trimmedValue = value.trim();
  const isDefaultInherited = !trimmedValue || (autoReusing && !customMode && trimmedValue === String(field.defaultValue ?? "").trim());

  return (
    <View testID={`mobile-plugin-dynamic-model-${entry.id}`} style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: p.ink }}>{field.label}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {hasModels ? (
            <Pressable testID="mobile-plugin-model-custom-toggle" accessibilityRole="button" onPress={() => setCustomMode((prev) => !prev)}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: p.accentText }}>{customMode ? "从列表选择" : "自定义模型名"}</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="mobile-plugin-fetch-models-btn" accessibilityRole="button" disabled={fetching} onPress={() => void handleFetch(false)}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, opacity: fetching ? 0.6 : 1 }}
          >
            <MaterialCommunityIcons name="refresh" size={13} color={p.ink} />
            <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>{fetching ? "拉取中…" : "拉取模型"}</Text>
          </Pressable>
        </View>
      </View>

      <View
        testID={`mobile-plugin-model-default-hint-${entry.id}`}
        style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
      >
        <Text style={{ fontSize: 11.5, color: isDefaultInherited ? p.accentText : p.muted, fontWeight: isDefaultInherited ? "600" : "400" }}>
          {isDefaultInherited
            ? `${MOBILE_PLUGIN_DEFAULT_MODEL_HINT}${effectiveProviderLabel ? `（${effectiveProviderLabel}）` : ""}`
            : `已指定自定义模型：${trimmedValue}`}
        </Text>
        {isDefaultInherited ? (
          !hasModels && !customMode ? (
            <Pressable testID={`mobile-plugin-model-pick-custom-${entry.id}`} accessibilityRole="button" onPress={() => setCustomMode(true)}>
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.accentText }}>自定义模型</Text>
            </Pressable>
          ) : null
        ) : (
          <Pressable
            testID={`mobile-plugin-model-reset-default-${entry.id}`}
            accessibilityRole="button"
            onPress={() => {
              setCustomMode(false);
              onChange("");
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.accentText }}>恢复默认复用</Text>
          </Pressable>
        )}
      </View>

      {hasModels && !customMode ? (
        <View style={{ gap: 6 }}>
          <ScrollView nestedScrollEnabled style={{ maxHeight: MOBILE_MODEL_CHIPS_MAX_HEIGHT }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
              {visible.map((m) => {
                const selected = value === m.id;
                return (
                  <Pressable
                    key={m.id} testID={`mobile-plugin-model-opt-${m.id}`} onPress={() => onChange(m.id)}
                    style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: selected ? p.primary : p.surface2, borderWidth: 1, borderColor: selected ? p.primary : p.divider }}
                  >
                    <Text style={{ fontSize: 12, fontWeight: selected ? "700" : "500", color: selected ? p.onPrimary : p.ink }}>{m.id}</Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
          {hiddenCount > 0 ? (
            <Pressable onPress={() => setShowAll((prev) => !prev)}>
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.accentText }}>
                {showAll ? "仅看匹配模态模型" : `显示全部上游模型（含另外 ${hiddenCount} 个）`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : renderInput ? (
        renderInput({ value, placeholder: field.placeholder, onChangeText: onChange })
      ) : (
        <View style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
          <Text style={{ fontSize: 13.5, color: value ? p.ink : p.muted }}>{value || field.placeholder || ""}</Text>
        </View>
      )}

      {hasModels ? <Text style={{ fontSize: 11.5, color: p.muted }}>{`已同步 ${allModels.length} 个上游模型 · 自动追踪更新`}</Text> : null}
      {errorMsg ? <Text style={{ fontSize: 11.5, color: p.warn ?? p.accentText }}>{errorMsg}</Text> : null}

      {learnedRows.length > 0 ? (
        <View style={{ borderRadius: 10, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, padding: 10, gap: 8 }}>
          <Pressable testID="mobile-plugin-learned-toggle" accessibilityRole="button" onPress={() => setLearnedOpen((prev) => !prev)} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink, flex: 1 }}>{`助理已学到的模型能力与实战经验（${learnedRows.length} 个）`}</Text>
            <MaterialCommunityIcons name={learnedOpen ? "chevron-up" : "chevron-down"} size={16} color={p.muted} />
          </Pressable>
          {learnedOpen ? (
            <View style={{ gap: 7, paddingTop: 6, borderTopWidth: 1, borderTopColor: p.divider }}>
              {visibleLearned.map((row) => (
                <View key={row.modelId} style={{ padding: 8, borderRadius: 8, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, gap: 4 }}>
                  <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 6 }}>
                    <Text style={{ fontSize: 12, fontWeight: "700", color: p.ink, flexShrink: 1 }}>{row.modelId}</Text>
                    {row.usage ? <Text style={{ fontSize: 11, fontWeight: "600", color: p.accentText }}>{`${row.usage.okCalls}/${row.usage.totalCalls} · ${formatSec(row.usage.avgLatencyMs)}`}</Text> : null}
                  </View>
                  <Text style={{ fontSize: 11.5, color: p.muted }}>{row.strengthsZh}</Text>
                  {row.usage?.learnedNoteZh ? <Text style={{ fontSize: 11.5, color: p.ink }}>{row.usage.learnedNoteZh}</Text> : null}
                  {row.bestFor.length > 0 ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                      {row.bestFor.slice(0, MAX_PROFILE_CARD_TAGS).map((tag) => (
                        <View key={tag} style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999, backgroundColor: p.accentContainer ?? p.surface2 }}>
                          <Text style={{ fontSize: 10.5, fontWeight: "600", color: p.accentText }}>{tag}</Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              ))}
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                {learnedRows.length > DEFAULT_VISIBLE_LEARNED_PROFILES ? (
                  <Pressable testID="mobile-plugin-learned-expand-all-btn" accessibilityRole="button" onPress={() => setShowAllLearned((prev) => !prev)}>
                    <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.accentText }}>{showAllLearned ? "仅看前 8 项" : `展开全部 ${learnedRows.length} 项`}</Text>
                  </Pressable>
                ) : <View />}
                <Pressable testID="mobile-plugin-learning-reset-btn" accessibilityRole="button" disabled={resetting} onPress={() => void handleReset()} style={{ paddingVertical: 3, paddingHorizontal: 8 }}>
                  <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.muted }}>{resetting ? "重置中…" : "重置学习记录"}</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
