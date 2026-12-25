import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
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

const MS_PER_SECOND = 1000;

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
  onChange: (nextModel: string) => void;
  onToast?: (msg: string) => void;
  renderInput?: (props: { value: string; onChangeText: (v: string) => void; placeholder?: string; secureTextEntry?: boolean }) => ReactNode;
}

const formatSec = (ms: number): string => (!Number.isFinite(ms) || ms <= 0 ? "0.1s" : ms >= 10 * MS_PER_SECOND ? `${Math.round(ms / MS_PER_SECOND)}s` : `${(ms / MS_PER_SECOND).toFixed(1)}s`);

export function MobilePluginDynamicModelField({
  palette: p, entry, field, value, draftValues, draftSecrets, onChange, onToast, renderInput,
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

  useEffect(() => {
    let alive = true;
    void getMobilePluginModels(entry.id)
      .then((res) => { if (alive) { setCatalog(res.catalog); setProfiles(res.profiles); setUsage(res.usage); } })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [entry.id]);

  const handleFetch = useCallback(async () => {
    setFetching(true);
    setErrorMsg(null);
    try {
      const values: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(draftValues)) if (v !== undefined && v !== "") values[k] = v;
      const secrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(draftSecrets)) if (typeof v === "string" && v.trim()) secrets[k] = v.trim();
      const res = await fetchMobilePluginModels(entry.id, { values, ...(Object.keys(secrets).length > 0 ? { secrets } : {}), force: true });
      setCatalog(res.catalog); setProfiles(res.profiles); setUsage(res.usage);
      const count = res.catalog?.models.length ?? 0;
      onToast?.(count > 0 ? `已拉取 ${count} 个上游模型` : "上游返回空列表，可手动填写");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "拉取上游模型失败";
      setErrorMsg(msg); onToast?.(msg);
    } finally { setFetching(false); }
  }, [draftSecrets, draftValues, entry.id, onToast]);

  const handleReset = useCallback(async () => {
    setResetting(true);
    try {
      const res = await resetMobilePluginLearning(entry.id);
      setProfiles(res.profiles); setUsage(res.usage);
      onToast?.("已重置模型实测学习记录");
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : "重置学习记录失败");
    } finally { setResetting(false); }
  }, [entry.id, onToast]);

  const usageByModel = useMemo(() => new Map(usage.map((u) => [u.modelId, u] as const)), [usage]);
  const allModels = catalog?.models ?? [];
  const matching = useMemo(() => allModels.filter((m) => m.modalityMatch !== false), [allModels]);
  const hiddenCount = allModels.length - matching.length;
  const visible = showAll || matching.length === 0 ? allModels : matching;
  const hasModels = allModels.length > 0;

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
            testID="mobile-plugin-fetch-models-btn" accessibilityRole="button" onPress={() => void handleFetch()}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}
          >
            <MaterialCommunityIcons name="refresh" size={13} color={p.ink} />
            <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>{fetching ? "拉取中…" : "拉取模型"}</Text>
          </Pressable>
        </View>
      </View>

      {hasModels && !customMode ? (
        <View style={{ gap: 6 }}>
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

      {catalog && catalog.models.length > 0 ? (
        <Text style={{ fontSize: 11.5, color: p.muted }}>{`已同步 ${catalog.models.length} 个上游模型 · 自动追踪更新`}</Text>
      ) : null}
      {errorMsg ? <Text style={{ fontSize: 11.5, color: p.warn ?? p.accentText }}>{errorMsg}</Text> : null}

      {profiles.length > 0 || usage.length > 0 ? (
        <View style={{ borderRadius: 10, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, padding: 10, gap: 8 }}>
          <Pressable
            testID="mobile-plugin-learned-toggle" accessibilityRole="button" onPress={() => setLearnedOpen((prev) => !prev)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}
          >
            <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink, flex: 1 }}>
              {`助理已学到的模型能力与实战经验（${profiles.length || usage.length} 个）`}
            </Text>
            <MaterialCommunityIcons name={learnedOpen ? "chevron-up" : "chevron-down"} size={16} color={p.muted} />
          </Pressable>
          {learnedOpen ? (
            <View style={{ gap: 7, paddingTop: 6, borderTopWidth: 1, borderTopColor: p.divider }}>
              {profiles.map((prof) => {
                const rec = usageByModel.get(prof.modelId);
                return (
                  <View key={prof.modelId} style={{ padding: 8, borderRadius: 8, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, gap: 3 }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 6 }}>
                      <Text style={{ fontSize: 12, fontWeight: "700", color: p.ink }}>{prof.modelId}</Text>
                      {rec ? <Text style={{ fontSize: 11, fontWeight: "600", color: p.accentText }}>{`${rec.okCalls}/${rec.totalCalls} · ${formatSec(rec.avgLatencyMs)}`}</Text> : null}
                    </View>
                    <Text style={{ fontSize: 11.5, color: p.muted }}>{prof.strengthsZh}</Text>
                    {rec?.learnedNoteZh ? <Text style={{ fontSize: 11.5, color: p.ink }}>{rec.learnedNoteZh}</Text> : null}
                  </View>
                );
              })}
              <Pressable testID="mobile-plugin-learning-reset-btn" accessibilityRole="button" disabled={resetting} onPress={() => void handleReset()} style={{ alignSelf: "flex-end", paddingVertical: 3, paddingHorizontal: 8 }}>
                <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.muted }}>{resetting ? "重置中…" : "重置学习记录"}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
