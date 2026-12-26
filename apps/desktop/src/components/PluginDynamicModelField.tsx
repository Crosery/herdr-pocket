import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, RefreshCw, RotateCcw, Sparkles } from "lucide-react";
import type {
  AssistantPluginConfigView,
  OfficialAssistantPluginCatalogEntry,
  PluginConfigField,
  PluginModelCapabilityProfile,
  PluginModelCatalogSnapshot,
  PluginModelUsageRecord,
} from "@herdr-pocket/protocol";
import { fetchPluginModels, getPluginModels, resetPluginLearning } from "../lib/pluginModelClient";
import {
  PLUGIN_DEFAULT_MODEL_HINT,
  buildPluginFetchModelsPayload,
  type AssistantPluginConfigWithReuse,
} from "../lib/pluginZeroBurdenHelper";
import { PocketButton, PocketInput, PocketSelect, useToast, type SelectOption } from "./PocketUI";

/** Debounce interval (ms) before automatically fetching models when credentials are present. */
const PLUGIN_MODEL_AUTO_FETCH_DEBOUNCE_MS = 650;
/** Default visible rows in the collapsible learned-models card before showing the expand toggle. */
const DEFAULT_VISIBLE_LEARNED_PROFILES = 8;
/** Maximum `bestFor` badges displayed on a single learned model card. */
const MAX_PROFILE_CARD_TAGS = 3;
const MS_PER_SECOND = 1000;
const WHOLE_SECOND_DISPLAY_THRESHOLD_SEC = 10;

export interface PluginDynamicModelFieldProps {
  entry: OfficialAssistantPluginCatalogEntry;
  field: PluginConfigField;
  value: string;
  draftValues: Record<string, string | number | boolean>;
  draftSecrets: Record<string, string>;
  savedConfig?: AssistantPluginConfigView;
  serverConnected: boolean;
  autoReusing?: boolean;
  effectiveProviderLabel?: string | null;
  onChange: (nextModel: string) => void;
}

interface MergedLearnedRow {
  modelId: string;
  strengthsZh: string;
  bestFor: string[];
  usage?: PluginModelUsageRecord;
}

function formatSec(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.1s";
  const s = ms / MS_PER_SECOND;
  return s >= WHOLE_SECOND_DISPLAY_THRESHOLD_SEC ? `${Math.round(s)}s` : `${s.toFixed(1)}s`;
}

export function PluginDynamicModelField({
  entry, field, value, draftValues, draftSecrets, savedConfig, serverConnected, autoReusing = false, effectiveProviderLabel = null, onChange,
}: PluginDynamicModelFieldProps) {
  const toast = useToast();
  const [catalog, setCatalog] = useState<PluginModelCatalogSnapshot | null>(null);
  const [profiles, setProfiles] = useState<PluginModelCapabilityProfile[]>([]);
  const [usage, setUsage] = useState<PluginModelUsageRecord[]>([]);
  const [fetching, setFetching] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [customMode, setCustomMode] = useState(false);
  const [showAll, setShowAll] = useState(false);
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

  const buildDraftPayload = useCallback(
    () =>
      buildPluginFetchModelsPayload(
        entry.configFields,
        savedConfig as AssistantPluginConfigWithReuse | undefined,
        draftValues,
        draftSecrets,
      ),
    [draftSecrets, draftValues, entry.configFields, savedConfig],
  );

  // Reset local state and hydrate cached catalog + learned profiles on mount / plugin switch.
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const targetPluginId = entry.id;
    setCatalog(null);
    setProfiles([]);
    setUsage([]);
    setHydrated(false);
    setFetchError(null);
    setCustomMode(false);
    setShowAll(false);
    setShowAllLearned(false);
    lastAutoSigRef.current = "";
    if (!serverConnected) {
      setHydrated(true);
      return;
    }
    let alive = true;
    void getPluginModels(targetPluginId)
      .then((res) => {
        if (!alive || activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
        const safeCatalog = res?.catalog && Array.isArray(res.catalog.models) ? res.catalog : null;
        setCatalog(safeCatalog);
        setProfiles(Array.isArray(res?.profiles) ? res.profiles : []);
        setUsage(Array.isArray(res?.usage) ? res.usage : []);
        setHydrated(true);
      })
      .catch(() => {
        if (alive && activePluginIdRef.current === targetPluginId && requestSeqRef.current === seq) setHydrated(true);
      });
    return () => { alive = false; };
  }, [entry.id, serverConnected]);

  const handleFetchModels = useCallback(
    async (silent = false) => {
      if (!serverConnected) return;
      const seq = ++requestSeqRef.current;
      const targetPluginId = entry.id;
      setFetching(true);
      setFetchError(null);
      try {
        const res = await fetchPluginModels(targetPluginId, buildDraftPayload());
        if (activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
        const safeCatalog = res?.catalog && Array.isArray(res.catalog.models) ? res.catalog : null;
        setCatalog(safeCatalog);
        setProfiles(Array.isArray(res?.profiles) ? res.profiles : []);
        setUsage(Array.isArray(res?.usage) ? res.usage : []);
        if (!silent) {
          const count = safeCatalog?.models.length ?? 0;
          toast(count > 0 ? `已拉取 ${count} 个上游模型` : "上游返回空模型列表，可手动填写模型名");
        }
      } catch (err) {
        if (activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
        const msg = err instanceof Error ? err.message : "拉取上游模型失败";
        setFetchError(msg);
        if (!silent) toast(msg, true);
      } finally {
        if (activePluginIdRef.current === targetPluginId && requestSeqRef.current === seq) setFetching(false);
      }
    },
    [buildDraftPayload, entry.id, serverConnected, toast],
  );

  // Debounced auto-fetch when credentials become ready and no catalog exists yet.
  useEffect(() => {
    if (!hydrated || !serverConnected || !hasCreds) return;
    if (catalog && Array.isArray(catalog.models) && catalog.models.length > 0) return;
    const sig = `${entry.id}|${provider}|${baseUrl}|${draftApiKey ? "draft" : "saved"}`;
    if (lastAutoSigRef.current === sig) return;
    const timer = setTimeout(() => {
      lastAutoSigRef.current = sig;
      void handleFetchModels(true);
    }, PLUGIN_MODEL_AUTO_FETCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [baseUrl, catalog, draftApiKey, entry.id, handleFetchModels, hasCreds, hydrated, provider, serverConnected]);

  const safeProfiles = Array.isArray(profiles) ? profiles : [];
  const safeUsage = Array.isArray(usage) ? usage : [];
  const usageByModel = useMemo(() => new Map(safeUsage.map((u) => [u.modelId, u] as const)), [safeUsage]);

  const learnedRows = useMemo<MergedLearnedRow[]>(() => {
    const rows: MergedLearnedRow[] = [];
    const seen = new Set<string>();
    for (const prof of safeProfiles) {
      if (!prof?.modelId || seen.has(prof.modelId)) continue;
      seen.add(prof.modelId);
      rows.push({
        modelId: prof.modelId,
        strengthsZh: prof.strengthsZh || "上游可用模型",
        bestFor: Array.isArray(prof.bestFor) ? prof.bestFor : [],
        usage: usageByModel.get(prof.modelId),
      });
    }
    for (const rec of safeUsage) {
      if (!rec?.modelId || seen.has(rec.modelId)) continue;
      seen.add(rec.modelId);
      rows.push({
        modelId: rec.modelId,
        strengthsZh: "来自真实调用实测记录",
        bestFor: Array.isArray(rec.bestScenarios) ? rec.bestScenarios : [],
        usage: rec,
      });
    }
    return rows;
  }, [safeProfiles, safeUsage, usageByModel]);

  const visibleLearnedRows = showAllLearned ? learnedRows : learnedRows.slice(0, DEFAULT_VISIBLE_LEARNED_PROFILES);
  const allModels = catalog && Array.isArray(catalog.models) ? catalog.models : [];
  const matchingModels = useMemo(() => allModels.filter((m) => m.modalityMatch !== false), [allModels]);
  const hiddenOtherCount = allModels.length - matchingModels.length;
  const visibleModels = useMemo(() => (showAll || matchingModels.length === 0 ? allModels : matchingModels), [allModels, matchingModels, showAll]);

  const selectOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = visibleModels.map((m) => {
      const rec = usageByModel.get(m.id);
      const bestTag = Array.isArray(m.bestFor) && m.bestFor.length > 0 ? m.bestFor[0] : "推荐";
      const badge = rec
        ? `${rec.okCalls}/${rec.totalCalls} · ${formatSec(rec.avgLatencyMs)}`
        : m.modalityMatch === false ? "其他" : bestTag;
      return {
        value: m.id,
        label: m.label && m.label !== m.id ? `${m.id} · ${m.label}` : m.id,
        badge,
        group: m.modalityMatch === false ? "其他上游模型" : "推荐匹配模型",
      };
    });
    if (value && !opts.some((o) => o.value === value)) {
      opts.unshift({ value, label: value, badge: "当前", group: "当前已选" });
    }
    return opts;
  }, [usageByModel, value, visibleModels]);

  const handleResetLearning = async () => {
    const seq = ++requestSeqRef.current;
    const targetPluginId = entry.id;
    setResetting(true);
    try {
      const res = await resetPluginLearning(targetPluginId);
      if (activePluginIdRef.current !== targetPluginId || requestSeqRef.current !== seq) return;
      setProfiles(Array.isArray(res?.profiles) ? res.profiles : []);
      setUsage(Array.isArray(res?.usage) ? res.usage : []);
      toast("已重置模型实测学习记录");
    } catch (err) {
      if (activePluginIdRef.current === targetPluginId) toast(err instanceof Error ? err.message : "重置学习记录失败", true);
    } finally {
      if (activePluginIdRef.current === targetPluginId && requestSeqRef.current === seq) setResetting(false);
    }
  };

  const hasModelList = allModels.length > 0;
  const showSelect = hasModelList && !customMode;
  const addedCount = catalog && Array.isArray(catalog.addedIds) ? catalog.addedIds.length : 0;
  const trimmedValue = value.trim();
  const isDefaultInherited = !trimmedValue || (autoReusing && !customMode && trimmedValue === String(field.defaultValue ?? "").trim());

  return (
    <div className="sdk-setting-row sdk-dyn-model-row" data-testid={`plugin-dynamic-model-field-${entry.id}`}>
      <div className="sdk-setting-row-head">
        <span className="sdk-setting-label">{field.label}</span>
        <div className="sdk-dyn-model-actions">
          {hasModelList ? (
            <button type="button" className="sdk-dyn-model-link" data-testid="plugin-model-custom-toggle" onClick={() => setCustomMode((prev) => !prev)}>
              {customMode ? "从列表选择" : "自定义模型名"}
            </button>
          ) : null}
          <PocketButton size="sm" variant="soft" disabled={!serverConnected || fetching} data-testid="plugin-fetch-models-btn" onClick={() => void handleFetchModels(false)}>
            <RefreshCw size={12} className={fetching ? "sdk-dyn-spin" : undefined} aria-hidden="true" />
            <span>{fetching ? "拉取中…" : "拉取模型"}</span>
          </PocketButton>
        </div>
      </div>

      <div
        data-testid={`plugin-model-default-hint-${entry.id}`}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          fontSize: "calc(11.5px * var(--ts, 1))",
          color: isDefaultInherited ? "var(--mint-text)" : "var(--muted)",
        }}
      >
        <span>
          {isDefaultInherited
            ? `${PLUGIN_DEFAULT_MODEL_HINT}${effectiveProviderLabel ? `（${effectiveProviderLabel}）` : ""}`
            : `已指定自定义模型：${trimmedValue}`}
        </span>
        {isDefaultInherited ? (
          !hasModelList && !customMode ? (
            <button
              type="button"
              className="sdk-dyn-model-link"
              data-testid={`plugin-model-pick-custom-${entry.id}`}
              onClick={() => setCustomMode(true)}
            >
              自定义模型
            </button>
          ) : null
        ) : (
          <button
            type="button"
            className="sdk-dyn-model-link"
            data-testid={`plugin-model-reset-default-${entry.id}`}
            onClick={() => {
              setCustomMode(false);
              onChange("");
            }}
          >
            恢复默认复用
          </button>
        )}
      </div>

      {showSelect ? (
        <div className="sdk-dyn-model-picker" data-testid={`plugin-model-select-${entry.id}`}>
          <PocketSelect size="sm" mono ariaLabel={field.label} placeholder="选择上游模型" value={value} options={selectOptions} onValueChange={onChange} />
          {hiddenOtherCount > 0 ? (
            <button type="button" className="sdk-dyn-model-link" data-testid="plugin-model-show-all-toggle" onClick={() => setShowAll((prev) => !prev)}>
              {showAll ? "仅看匹配模态模型" : `显示全部上游模型（含另外 ${hiddenOtherCount} 个）`}
            </button>
          ) : null}
        </div>
      ) : (
        <PocketInput
          type="text" className="sdk-detail-input" value={value} placeholder={field.placeholder ?? ""}
          data-testid={`sdk-plugin-input-${entry.id}-${field.key}`} onChange={(e) => onChange(e.target.value)}
        />
      )}

      {hasModelList ? (
        <div className="sdk-dyn-model-meta" data-testid="plugin-models-freshness">
          <span>
            已同步 {allModels.length} 个上游模型 · 自动追踪更新
            {addedCount > 0 ? ` · 新增 ${addedCount} 个` : ""}
          </span>
        </div>
      ) : null}

      {fetchError ? <div className="sdk-dyn-model-error" data-testid="plugin-models-error">{fetchError}</div> : null}

      {learnedRows.length > 0 ? (
        <details className="sdk-dyn-model-learned" data-testid="plugin-learned-profiles-panel">
          <summary className="sdk-dyn-model-learned-summary">
            <ChevronRight size={13} className="sdk-dyn-model-chev" aria-hidden="true" />
            <Sparkles size={12} className="sdk-dyn-model-spark" aria-hidden="true" />
            <span>助理已学到的模型能力与实战经验（{learnedRows.length} 个模型）</span>
          </summary>
          <div className="sdk-dyn-model-learned-body">
            {visibleLearnedRows.map((row) => (
              <div key={row.modelId} className="sdk-dyn-model-card" data-testid={`plugin-learned-model-${row.modelId}`}>
                <div className="sdk-dyn-model-card-head">
                  <code className="sdk-dyn-model-id mono">{row.modelId}</code>
                  {row.usage ? (
                    <span className="sdk-dyn-model-stat">
                      实测 {row.usage.okCalls}/{row.usage.totalCalls} 成功 · {formatSec(row.usage.avgLatencyMs)}
                    </span>
                  ) : null}
                </div>
                <p className="sdk-dyn-model-strength">{row.strengthsZh}</p>
                {row.usage?.learnedNoteZh ? <p className="sdk-dyn-model-note">{row.usage.learnedNoteZh}</p> : null}
                {row.bestFor.length > 0 ? (
                  <div className="sdk-dyn-model-tags">
                    {row.bestFor.slice(0, MAX_PROFILE_CARD_TAGS).map((tag) => (
                      <span key={tag} className="sdk-dyn-model-tag">{tag}</span>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
            <div className="sdk-dyn-model-learned-foot">
              {learnedRows.length > DEFAULT_VISIBLE_LEARNED_PROFILES ? (
                <button
                  type="button" className="sdk-dyn-model-link" data-testid="plugin-learned-expand-all-btn"
                  onClick={() => setShowAllLearned((prev) => !prev)}
                >
                  {showAllLearned ? "仅看前 8 项" : `展开全部 ${learnedRows.length} 项`}
                </button>
              ) : <span />}
              <button
                type="button" className="sdk-dyn-model-reset" disabled={resetting}
                data-testid="plugin-learning-reset-btn" onClick={() => void handleResetLearning()}
              >
                <RotateCcw size={11.5} aria-hidden="true" />
                <span>{resetting ? "重置中…" : "重置学习记录"}</span>
              </button>
            </div>
          </div>
        </details>
      ) : null}
    </div>
  );
}
