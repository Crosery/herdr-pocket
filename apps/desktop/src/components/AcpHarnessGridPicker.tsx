import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, Brain, Calendar, Check, ChevronDown, ChevronRight, Cpu,
  ExternalLink, KeyRound, Laptop, Layers, Plus, RefreshCw, ShieldCheck, Sparkles, Trash2,
} from "lucide-react";
import { isGenericLocalEngineLabel, resolveCleanHarnessDisplayLabel } from "../lib/modelLabelPolish";
import {
  COMMON_ACP_HARNESS_CATALOG,
  clampAcpModelEffort,
  formatAcpHarnessLabel,
  formatAcpProbeStatus,
  formatUserModelDisplayName,
  mergeAcpHarnessModelChoices,
  normalizeAcpFallbacksOnPrimarySwitch,
  resolveAcpModelThinkingLevels,
  type AcpFallbackCandidate,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
  type AcpProbeStatus,
  type AssistantAcpConfig,
  type AssistantConfigView,
  type AssistantExecutionMode,
  type AssistantSubAssistantConfig,
  type Device,
} from "@herdr-pocket/protocol";
import {
  assistantActionError,
  assistantConfigStore,
  fetchAcpHarnesses,
  getAcpCatalogClearGen,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  saveAssistantConfigWithRevRetry,
  subscribeAcpCatalogCache,
  useAcpModelsCacheVersion,
} from "../lib/assistant";
import { assistantDriverStore, setAssistantDriverMode } from "../lib/assistantDriver";
import { liveStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { ModelsSection } from "../views/settings/ModelsSection";
import { ProviderEditor } from "../views/settings/ProvidersSection";
import { PROTOCOL_LABEL, keyState, providerName } from "../views/settings/modelTests";
import { AssistantUnifiedModelPopover } from "./AssistantUnifiedModelPopover";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import {
  PocketBadge,
  PocketButton,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";

export interface MergedAcpHarnessOption {
  id: string;
  label: string;
  shortLabel: string;
  cmdHint: string;
  tagline: string;
  featured: boolean;
  probed: boolean;
  available: boolean;
  supportsEffort?: boolean;
  version?: string;
  models?: readonly AcpModelOptionView[];
  authRequired?: boolean;
  probeStatus?: AcpProbeStatus;
  probeError?: string;
}

export function mergeAcpHarnessCatalog(harnesses: readonly AcpHarnessInfoView[]): MergedAcpHarnessOption[] {
  const liveById = new Map(harnesses.map((h) => [h.id, h]));
  const hasLive = harnesses.length > 0;
  const merged: MergedAcpHarnessOption[] = COMMON_ACP_HARNESS_CATALOG.map((meta) => {
    const live = liveById.get(meta.id);
    return {
      id: meta.id,
      label: live?.label && !isGenericLocalEngineLabel(live.label) ? live.label : meta.label,
      shortLabel: meta.shortLabel,
      cmdHint: meta.cmdHint,
      tagline: meta.tagline,
      featured: Boolean(meta.featured),
      probed: hasLive && Boolean(live),
      available: Boolean(live?.available),
      ...(typeof live?.supportsEffort === "boolean" ? { supportsEffort: live.supportsEffort } : {}),
      version: live?.version,
      ...(live?.models?.length ? { models: live.models } : {}),
      ...(live?.authRequired ? { authRequired: true } : {}),
      ...(live?.probeStatus ? { probeStatus: live.probeStatus } : {}),
      ...(live?.probeError ? { probeError: live.probeError } : {}),
    };
  });
  for (const live of harnesses) {
    if (!merged.some((m) => m.id === live.id)) {
      const cleanLabel = resolveCleanHarnessDisplayLabel({ id: live.id, label: live.label, models: live.models, fallback: live.id });
      merged.push({
        id: live.id,
        label: cleanLabel,
        shortLabel: cleanLabel,
        cmdHint: live.command || live.id,
        tagline: live.command,
        featured: false,
        probed: true,
        available: live.available,
        ...(typeof live.supportsEffort === "boolean" ? { supportsEffort: live.supportsEffort } : {}),
        version: live.version,
        ...(live.models?.length ? { models: live.models } : {}),
        ...(live.authRequired ? { authRequired: true } : {}),
        ...(live.probeStatus ? { probeStatus: live.probeStatus } : {}),
        ...(live.probeError ? { probeError: live.probeError } : {}),
      });
    }
  }
  return merged.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    return 0;
  });
}

/**
 * Clean detected-first agent grid used in zero-state & on-demand onboarding.
 * Detected agents appear prominently at top with emerald indicator and CLI command hint;
 * uninstalled agents stay folded under a quiet disclosure link.
 */
export function AcpHarnessGridPicker({
  value,
  onChange,
  harnesses,
  loading = false,
  testId,
}: {
  value: string;
  onChange: (harnessId: string) => void;
  harnesses: readonly AcpHarnessInfoView[];
  loading?: boolean;
  testId?: string;
}) {
  const [showMore, setShowMore] = useState(false);
  const items = useMemo(() => mergeAcpHarnessCatalog(harnesses), [harnesses]);
  const readyItems = useMemo(() => items.filter((i) => i.available), [items]);
  const hasReadyScan = harnesses.length > 0 && readyItems.length > 0;

  const { primaryList, extraList } = useMemo(() => {
    if (hasReadyScan) {
      const primary = items.filter((i) => i.available || i.id === value);
      const rest = items.filter((i) => !primary.includes(i));
      return { primaryList: primary, extraList: rest };
    }
    const primary = items.filter((i) => i.featured || i.id === value);
    const rest = items.filter((i) => !primary.includes(i));
    return { primaryList: primary, extraList: rest };
  }, [hasReadyScan, items, value]);

  const renderCard = (item: MergedAcpHarnessOption) => {
    const selected = value === item.id;
    const status = formatAcpProbeStatus(item);
    const dimmed = item.probed && !item.available && status.isMissing && !selected;
    return (
      <button
        key={item.id}
        type="button"
        role="radio"
        aria-checked={selected}
        data-harness-id={item.id}
        data-ready={item.available ? "1" : "0"}
        className={`v3-acp-harness-card${selected ? " is-selected" : ""}${item.available ? " is-ready" : ""}${dimmed ? " is-dimmed" : ""}`}
        onClick={() => onChange(item.id)}
      >
        <span className="v3-acp-card-ic">
          <VendorIcon harness={item.id} isShell={false} size={17} />
        </span>
        <div className="v3-acp-card-info">
          <div className="v3-acp-card-title truncate">{item.label}</div>
          <div className="v3-acp-card-cmd mono truncate">
            {item.available
              ? item.version && !/^builtin-/i.test(item.version)
                ? `${item.cmdHint} · ${item.version}`
                : `${item.cmdHint} · 已就绪`
              : item.probed
                ? `${item.cmdHint} · ${status.label}`
                : loading
                  ? "正在检测…"
                  : item.cmdHint}
          </div>
        </div>
        {selected ? (
          <span className="v3-acp-card-check" aria-hidden="true">
            <Check size={11.5} strokeWidth={3} />
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div className="v3-acp-picker-wrap" data-testid={testId}>
      <div className="v3-acp-sec-header">
        {hasReadyScan ? <span className="v3-acp-live-dot" aria-hidden="true" /> : null}
        <span>
          {hasReadyScan
            ? `已在这台电脑检测到 · ${readyItems.length}`
            : loading
              ? "正在检测这台电脑上的编程智能体…"
              : `常用编程智能体 · ${primaryList.length}`}
        </span>
      </div>

      <div className="v3-acp-harness-grid" role="radiogroup" aria-label="选择默认编程智能体">
        {primaryList.map(renderCard)}
      </div>

      {extraList.length > 0 ? (
        <div className="v3-acp-extra-wrap">
          <button
            type="button"
            className="v3-acp-more-toggle"
            aria-expanded={showMore}
            onClick={() => setShowMore((v) => !v)}
          >
            {showMore ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>
              {showMore
                ? "收起其它智能体"
                : hasReadyScan
                  ? `查看其余 ${extraList.length} 款智能体 →`
                  : `展开其余 ${extraList.length} 款支持的智能体 →`}
            </span>
          </button>
          {showMore ? (
            <div className="v3-acp-harness-grid is-extra" role="group" aria-label="更多支持的智能体">
              {extraList.map(renderCard)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Inset-grouped Reply Engine & Upkeep panel.
 * Every selection saves immediately without forcing a manual Save hunt, while keeping
 * an explicit confirmation action at the foot for deterministic feedback.
 */
export function AssistantReplyEnginePanel({
  onOpenModelsTab,
}: {
  onOpenModelsTab?: () => void;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const devicesMap = liveStore.use((s) => s.devices);
  const driverMode = assistantDriverStore.use((s) => s.mode);
  const _acpModelsCacheVersion = useAcpModelsCacheVersion();
  void _acpModelsCacheVersion;

  const [mode, setMode] = useState<AssistantExecutionMode>("acp");
  const [acp, setAcp] = useState<AssistantAcpConfig>({
    harness: "claude",
    fallbackToModel: true,
    permissionMode: "auto",
    fallbacks: [],
  });
  const [subCfg, setSubCfg] = useState<AssistantSubAssistantConfig>({
    enabled: true,
    model: null,
    autoMemory: true,
    autoCalendar: true,
    autoWake: true,
  });
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>(() => getCachedAcpHarnesses(cfg?.acp?.deviceId));
  const [loadingHarnesses, setLoadingHarnesses] = useState(false);
  const [savingEngine, setSavingEngine] = useState(false);
  const [fallbacksOpen, setFallbacksOpen] = useState(false);
  const [fbHarness, setFbHarness] = useState("codex");
  const [fbModel, setFbModel] = useState("");
  const saveSeqRef = useRef(0);
  const pendingSaveSeqRef = useRef(0);

  const syncLocalFromConfig = useCallback((nextCfg: AssistantConfigView) => {
    setMode(nextCfg.executionMode ?? "model");
    setAcp({
      harness: nextCfg.acp?.harness || "claude",
      deviceId: nextCfg.acp?.deviceId,
      model: nextCfg.acp?.model,
      effort: nextCfg.acp?.effort,
      fallbacks: [...(nextCfg.acp?.fallbacks ?? [])],
      fallbackToModel: typeof nextCfg.autoFailover === "boolean" ? nextCfg.autoFailover : nextCfg.acp?.fallbackToModel !== false,
      permissionMode: nextCfg.acp?.permissionMode === "ask" ? "ask" : nextCfg.acp?.permissionMode === "full" ? "full" : "auto",
    });
    setSubCfg({
      enabled: nextCfg.subAssistant?.enabled !== false,
      model: nextCfg.subAssistant?.model ?? null,
      autoMemory: nextCfg.subAssistant?.autoMemory !== false,
      autoCalendar: nextCfg.subAssistant?.autoCalendar !== false,
      autoWake: nextCfg.subAssistant?.autoWake !== false,
      debounceMs: nextCfg.subAssistant?.debounceMs,
    });
  }, []);

  useEffect(() => {
    if (!cfg) return;
    // Never let an earlier in-flight save resolving snap local UI back to a stale harness/mode.
    if (pendingSaveSeqRef.current !== 0) return;
    syncLocalFromConfig(cfg);
  }, [cfg, syncLocalFromConfig]);

  const onlineHosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host" && d.online),
    [devicesMap],
  );

  const harnessRequest = useRef(0);
  const harnessScopeRef = useRef({ deviceId: cfg?.acp?.deviceId, clearGen: getAcpCatalogClearGen() });
  const loadHarnesses = useCallback(async (refresh = false) => {
    const request = ++harnessRequest.current;
    setLoadingHarnesses(true);
    try {
      const res = await fetchAcpHarnesses(acp.deviceId, refresh);
      if (request !== harnessRequest.current) return;
      if (res.harnesses.length > 0) setHarnesses(res.harnesses);
      if (refresh) {
        const readyCount = res.harnesses.filter((h) => h.available).length;
        toast(readyCount > 0 ? `已检测到 ${readyCount} 款可用智能体` : "暂未检测到已安装的本地智能体");
      }
    } finally { if (request === harnessRequest.current) setLoadingHarnesses(false); }
  }, [acp.deviceId, toast]);

  useEffect(() => {
    const sync = () => {
      const clearGen = getAcpCatalogClearGen();
      const latest = getCachedAcpHarnesses(acp.deviceId);
      const reset = harnessScopeRef.current.deviceId !== acp.deviceId || harnessScopeRef.current.clearGen !== clearGen;
      if (reset) { harnessScopeRef.current = { deviceId: acp.deviceId, clearGen }; setHarnesses(latest); return; }
      if (latest.length > 0) setHarnesses(latest);
    };
    sync();
    return subscribeAcpCatalogCache(sync);
  }, [acp.deviceId]);

  useEffect(() => { void loadHarnesses(false); return () => { harnessRequest.current++; }; }, [loadHarnesses]);

  const harnessSelectOptions = useMemo(() => {
    const merged = mergeAcpHarnessCatalog(harnesses);
    return merged.map((h) => {
      const status = formatAcpProbeStatus(h);
      return {
        value: h.id,
        label: h.label,
        badge: h.available || h.probed ? status.label || undefined : undefined,
      };
    });
  }, [harnesses]);

  const subEngineFollowLabel = useMemo(() => {
    if (mode === "acp") {
      const harnessLabel = formatAcpHarnessLabel(acp.harness);
      if (acp.model?.trim()) {
        return `跟随当前电脑智能体（${harnessLabel} · ${formatUserModelDisplayName(acp.model, { harnessId: acp.harness })}）`;
      }
      return `跟随当前电脑智能体（${harnessLabel}）`;
    }
    return "跟随主模型";
  }, [acp.harness, acp.model, mode]);

  const subModelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [{ value: "", label: subEngineFollowLabel }];
    for (const m of cfg?.models ?? []) {
      opts.push({ value: `${m.provider}::${m.model}`, label: `${m.provider} / ${m.model}` });
    }
    return opts;
  }, [cfg?.models, subEngineFollowLabel]);

  const persistPatch = useCallback(
    async (
      nextMode: AssistantExecutionMode,
      nextAcp: AssistantAcpConfig,
      nextSub: AssistantSubAssistantConfig,
      quietToast?: string,
    ) => {
      const seq = ++saveSeqRef.current;
      pendingSaveSeqRef.current = seq;
      setSavingEngine(true);
      try {
        if (driverMode === "agent") setAssistantDriverMode("model");
        const saved = await saveAssistantConfigWithRevRetry((latest) => ({
          rev: latest.rev,
          executionMode: nextMode,
          autoFailover: nextAcp.fallbackToModel !== false,
          acp: {
            ...nextAcp,
            model: nextAcp.model?.trim() ?? "",
            effort: nextAcp.effort?.trim() ?? "",
          },
          subAssistant: nextSub,
        }));
        if (seq !== saveSeqRef.current) return;
        pendingSaveSeqRef.current = 0;
        syncLocalFromConfig(saved);
        if (quietToast) toast(quietToast);
      } catch (e) {
        if (seq !== saveSeqRef.current) return;
        pendingSaveSeqRef.current = 0;
        const latest = assistantConfigStore.get().config;
        if (latest) syncLocalFromConfig(latest);
        toast(assistantActionError(e, "保存失败"), true);
      } finally {
        if (seq === saveSeqRef.current) {
          pendingSaveSeqRef.current = 0;
          setSavingEngine(false);
        }
      }
    },
    [driverMode, syncLocalFromConfig, toast],
  );

  const handleSelectMode = (nextMode: AssistantExecutionMode) => {
    setMode(nextMode);
    void persistPatch(
      nextMode,
      acp,
      subCfg,
      nextMode === "acp" ? "已切换为电脑智能体免密钥回复" : "已切换为 API 服务商模型回复",
    );
  };

  const addFallbackCandidate = () => {
    const m = fbModel.trim();
    const h = fbHarness.trim();
    if (!h && !m) return;
    const nextCandidate: AcpFallbackCandidate = {
      ...(h ? { harness: h } : {}),
      ...(m ? { model: m } : {}),
    };
    const nextAcp = { ...acp, fallbacks: [...(acp.fallbacks ?? []), nextCandidate] };
    setAcp(nextAcp);
    setFbModel("");
    void persistPatch(mode, nextAcp, subCfg, "已添加备用智能体");
  };

  const primaryHttpModel = cfg?.models?.[0] ?? null;

  return (
    <div className="v3-inset-page" data-testid="assistant-reply-engine-panel">
      {/* Section 1: Primary Reply Engine */}
      <section className="v3-inset-section">
        <div className="v3-inset-sec-hd">
          <h3>回复引擎</h3>
          <span className="v3-inset-sec-meta">点选即生效 · 多端同步</span>
        </div>

        <div className="v3-engine-mode-switch" role="group" aria-label="选择回复来源">
          <button
            type="button"
            data-testid="assistant-mode-acp-btn"
            aria-pressed={mode === "acp"}
            className={`v3-engine-mode-pill${mode === "acp" ? " is-active" : ""}`}
            onClick={() => handleSelectMode("acp")}
          >
            <span className="v3-engine-mode-title">
              <strong>电脑智能体</strong>
              <span className="v3-engine-mode-tag">本机直连</span>
            </span>
            <small>复用电脑已登录的 Claude Code、Codex 等账号</small>
          </button>
          <button
            type="button"
            data-testid="assistant-mode-model-btn"
            aria-pressed={mode === "model"}
            className={`v3-engine-mode-pill${mode === "model" ? " is-active" : ""}`}
            onClick={() => handleSelectMode("model")}
          >
            <span className="v3-engine-mode-title">
              <strong>API 模型</strong>
              <span className="v3-engine-mode-tag is-muted">离线可用</span>
            </span>
            <small>通过已添加的服务商接口回复，电脑关机也能聊</small>
          </button>
        </div>

        {mode === "acp" ? (
          <>
            <AssistantUnifiedModelPopover
              embedded
              cfg={
                cfg
                  ? { ...cfg, executionMode: "acp", acp }
                  : null
              }
              harnesses={harnesses}
              scanningHarnesses={loadingHarnesses}
              onRefreshHarnesses={() => void loadHarnesses(true)}
              driverMode="model"
              activeAgentKey={null}
              onSelectAcp={(harnessId, modelId, explicitEffort) => {
                const harnessChanged = harnessId !== acp.harness;
                const cleanModel = modelId?.trim() || undefined;
                const liveHarness = harnesses.find((h) => h.id === harnessId);
                const cachedModels = getCachedAcpModelsMap(acp.deviceId)[harnessId] ?? [];
                const liveModels = liveHarness?.models?.length ? liveHarness.models : cachedModels;
                const mergedChoices = mergeAcpHarnessModelChoices(harnessId, liveModels, cleanModel);
                const nextLevels = resolveAcpModelThinkingLevels({
                  harnessId,
                  modelId: cleanModel,
                  models: mergedChoices,
                  supportsEffort: liveHarness?.supportsEffort,
                });
                const nextEffort = clampAcpModelEffort(
                  nextLevels,
                  explicitEffort !== undefined
                    ? explicitEffort
                    : harnessChanged
                      ? undefined
                      : acp.effort,
                  cleanModel,
                );
                const autoFailoverOn = acp.fallbackToModel !== false;
                const nextAcp: AssistantAcpConfig = {
                  ...acp,
                  harness: harnessId,
                  model: cleanModel,
                  effort: nextEffort,
                  fallbacks: normalizeAcpFallbacksOnPrimarySwitch({
                    previousHarness: acp.harness,
                    previousModel: acp.model,
                    nextHarness: harnessId,
                    nextModel: cleanModel,
                    existingFallbacks: acp.fallbacks,
                    harnesses,
                    autoFailover: autoFailoverOn,
                  }),
                };
                setAcp(nextAcp);
                void persistPatch(
                  "acp",
                  nextAcp,
                  subCfg,
                  `已切换至 ${formatAcpHarnessLabel(harnessId)}${cleanModel ? ` · ${formatUserModelDisplayName(cleanModel, { harnessId })}` : ""}`,
                );
              }}
              onSelectEffort={(effort) => {
                const nextAcp: AssistantAcpConfig = { ...acp, effort };
                setAcp(nextAcp);
                void persistPatch("acp", nextAcp, subCfg);
              }}
              onSelectHttpModel={(ref) => {
                if (!cfg) return;
                const seq = ++saveSeqRef.current;
                pendingSaveSeqRef.current = seq;
                setMode("model");
                setSavingEngine(true);
                void saveAssistantConfigWithRevRetry((latest) => {
                  const latestMatch = ref
                    ? latest.models.find((m) => m.provider === ref.provider && m.model === ref.model)
                    : undefined;
                  const resolvedRef = ref ? { ...ref, ...(latestMatch?.effort !== undefined ? { effort: latestMatch.effort } : {}) } : undefined;
                  const reordered = resolvedRef
                    ? [resolvedRef, ...latest.models.filter((m) => !(m.provider === resolvedRef.provider && m.model === resolvedRef.model))]
                    : latest.models;
                  return {
                    rev: latest.rev,
                    executionMode: "model",
                    ...(resolvedRef ? { models: reordered } : {}),
                  };
                })
                  .then(
                    (saved) => {
                      if (seq !== saveSeqRef.current) return;
                      pendingSaveSeqRef.current = 0;
                      syncLocalFromConfig(saved);
                      toast(`已切换至 ${ref ? ref.model : "API 模型"}`);
                    },
                    (e) => {
                      if (seq !== saveSeqRef.current) return;
                      pendingSaveSeqRef.current = 0;
                      const latest = assistantConfigStore.get().config;
                      if (latest) syncLocalFromConfig(latest);
                      toast(assistantActionError(e, "切换失败"), true);
                    },
                  )
                  .finally(() => {
                    if (seq === saveSeqRef.current) {
                      pendingSaveSeqRef.current = 0;
                      setSavingEngine(false);
                    }
                  });
              }}
              onSelectHttpEffort={(effort, ref) => {
                if (!cfg) return;
                const target = ref ?? cfg.models?.[0];
                if (!target) return;
                const cleanEffort = effort?.trim().toLowerCase() || undefined;
                const seq = ++saveSeqRef.current;
                pendingSaveSeqRef.current = seq;
                setMode("model");
                setSavingEngine(true);
                void saveAssistantConfigWithRevRetry((latest) => {
                  const list = latest.models ?? [];
                  const idx = list.findIndex((m) => m.provider === target.provider && m.model === target.model);
                  const existing = idx >= 0 ? list[idx]! : target;
                  const updated = {
                    provider: existing.provider,
                    model: existing.model,
                    ...(cleanEffort ? { effort: cleanEffort } : {}),
                  };
                  const nextModels =
                    idx < 0
                      ? [updated, ...list]
                      : [updated, ...list.filter((_, i) => i !== idx)];
                  return {
                    rev: latest.rev,
                    executionMode: "model",
                    models: nextModels,
                  };
                })
                  .then(
                    (saved) => {
                      if (seq !== saveSeqRef.current) return;
                      pendingSaveSeqRef.current = 0;
                      syncLocalFromConfig(saved);
                    },
                    (e) => {
                      if (seq !== saveSeqRef.current) return;
                      pendingSaveSeqRef.current = 0;
                      const latest = assistantConfigStore.get().config;
                      if (latest) syncLocalFromConfig(latest);
                      toast(assistantActionError(e, "更新思考等级失败"), true);
                    },
                  )
                  .finally(() => {
                    if (seq === saveSeqRef.current) {
                      pendingSaveSeqRef.current = 0;
                      setSavingEngine(false);
                    }
                  });
              }}
              onOpenProviderSettings={onOpenModelsTab}
              testId="drawer-acp-harness-grid"
            />

            <div className="v3-inset-group">
              <div className="v3-inset-row" data-row-icon="">
                <span className="v3-inset-ic">
                  <Laptop size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">运行电脑</span>
                  <span className="v3-inset-detail">执行智能体与读写工作区的设备</span>
                </div>
                <div className="v3-inset-end is-select">
                  <PocketSelect
                    ariaLabel="运行电脑"
                    value={acp.deviceId || ""}
                    onValueChange={(v) => {
                      const nextAcp = { ...acp, deviceId: v || undefined };
                      setAcp(nextAcp);
                      void persistPatch(mode, nextAcp, subCfg);
                    }}
                    options={[
                      { value: "", label: "自动选择在线电脑" },
                      ...onlineHosts.map((h) => ({ value: h.id, label: h.name })),
                    ]}
                  />
                </div>
              </div>

              <div className="v3-inset-row" data-row-icon="">
                <span className="v3-inset-ic">
                  <ShieldCheck size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">执行权限</span>
                  <span className="v3-inset-detail">只读查看默认免打扰，敏感修改可要求确认</span>
                </div>
                <div className="v3-inset-end is-select">
                  <PocketSelect
                    ariaLabel="执行权限"
                    value={acp.permissionMode ?? "auto"}
                    onValueChange={(v) => {
                      const nextAcp: AssistantAcpConfig = {
                        ...acp,
                        permissionMode: v === "ask" ? "ask" : "auto",
                      };
                      setAcp(nextAcp);
                      void persistPatch(mode, nextAcp, subCfg);
                    }}
                    options={[
                      { value: "auto", label: "安全操作自动放行" },
                      { value: "ask", label: "敏感操作前询问" },
                    ]}
                  />
                </div>
              </div>

              <div className="v3-inset-row" data-row-icon="">
                <span className="v3-inset-ic">
                  <Cpu size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">自动容灾切换</span>
                  <span className="v3-inset-detail">主引擎额度不足或离线时自动切换可用备用</span>
                </div>
                <div className="v3-inset-end">
                  <PocketSwitch
                    checked={acp.fallbackToModel !== false}
                    label="自动容灾切换"
                    onCheckedChange={(v) => {
                      const nextAcp = {
                        ...acp,
                        fallbackToModel: v,
                        fallbacks: v
                          ? normalizeAcpFallbacksOnPrimarySwitch({
                              nextHarness: acp.harness,
                              nextModel: acp.model,
                              existingFallbacks: acp.fallbacks,
                              harnesses,
                              autoFailover: true,
                            })
                          : [],
                      };
                      setAcp(nextAcp);
                      void persistPatch(mode, nextAcp, subCfg);
                    }}
                  />
                </div>
              </div>

              <button
                type="button"
                className="v3-inset-row is-clickable"
                data-row-icon=""
                aria-expanded={fallbacksOpen}
                onClick={() => setFallbacksOpen((v) => !v)}
              >
                <span className="v3-inset-ic">
                  <Layers size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">备用智能体顺序</span>
                  <span className="v3-inset-detail">主智能体限流或忙碌时按顺序接力</span>
                </div>
                <span className="v3-inset-val">
                  {(acp.fallbacks?.length ?? 0) > 0 ? `${acp.fallbacks!.length} 个备用` : "自动"}
                </span>
                {fallbacksOpen ? (
                  <ChevronDown size={14} className="v3-inset-chev" />
                ) : (
                  <ChevronRight size={14} className="v3-inset-chev" />
                )}
              </button>

              {fallbacksOpen ? (
                <div className="v3-inset-subdrawer">
                  {(acp.fallbacks ?? []).map((fb, idx) => (
                    <div key={`${fb.harness ?? ""}-${fb.model ?? ""}-${idx}`} className="v3-asst-fallback-row">
                      <span className="mono faint">{idx + 1}.</span>
                      <strong>{formatAcpHarnessLabel(fb.harness || acp.harness)}</strong>
                      <span className="mono faint truncate">{fb.model || "默认模型"}</span>
                      <button
                        type="button"
                        className="v3-asst-icon-del"
                        aria-label={`移除第 ${idx + 1} 个备选项`}
                        onClick={() => {
                          const nextAcp = {
                            ...acp,
                            fallbacks: (acp.fallbacks ?? []).filter((_, i) => i !== idx),
                          };
                          setAcp(nextAcp);
                          void persistPatch(mode, nextAcp, subCfg);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <div style={{ flex: "1 1 140px", minWidth: 0 }}>
                      <PocketSelect
                        ariaLabel="备用智能体"
                        value={fbHarness}
                        onValueChange={setFbHarness}
                        options={harnessSelectOptions}
                      />
                    </div>
                    <div style={{ flex: "1 1 140px", minWidth: 0 }}>
                      <PocketInput
                        mono
                        value={fbModel}
                        onChange={(e) => setFbModel(e.target.value)}
                        placeholder="模型名（可留空）"
                      />
                    </div>
                    <PocketButton size="sm" variant="soft" onClick={addFallbackCandidate}>
                      <Plus size={12} />
                      <span>添加</span>
                    </PocketButton>
                  </div>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <div className="v3-inset-group">
            <div className="v3-inset-row" data-row-icon="">
              <span className="v3-inset-ic">
                {primaryHttpModel ? (
                  <ModelBrandIcon model={primaryHttpModel.model} provider={primaryHttpModel.provider} size={15} />
                ) : (
                  <Cpu size={15} />
                )}
              </span>
              <div className="v3-inset-text">
                <span className="v3-inset-title">
                  {primaryHttpModel ? primaryHttpModel.model : "尚未启用 API 模型"}
                </span>
                <span className="v3-inset-detail">
                  {cfg?.models?.length
                    ? `${primaryHttpModel?.provider} 首选 · 共 ${cfg.models.length} 个模型按序备用`
                    : "前往「模型」页选择已接入的服务商模型或填写密钥"}
                </span>
              </div>
              {onOpenModelsTab ? (
                <div className="v3-inset-end">
                  <PocketButton size="sm" variant="soft" onClick={onOpenModelsTab}>
                    <span>管理模型</span>
                  </PocketButton>
                </div>
              ) : null}
            </div>
            <div className="v3-inset-row" data-row-icon="">
              <span className="v3-inset-ic">
                <Cpu size={14.5} />
              </span>
              <div className="v3-inset-text">
                <span className="v3-inset-title">自动容灾切换</span>
                <span className="v3-inset-detail">主引擎额度不足或离线时自动切换可用备用</span>
              </div>
              <div className="v3-inset-end">
                <PocketSwitch
                  checked={acp.fallbackToModel !== false}
                  label="自动容灾切换"
                  onCheckedChange={(v) => {
                    const nextAcp = {
                      ...acp,
                      fallbackToModel: v,
                      fallbacks: v
                        ? normalizeAcpFallbacksOnPrimarySwitch({
                            nextHarness: acp.harness,
                            nextModel: acp.model,
                            existingFallbacks: acp.fallbacks,
                            harnesses,
                            autoFailover: true,
                          })
                        : [],
                    };
                    setAcp(nextAcp);
                    void persistPatch(mode, nextAcp, subCfg);
                  }}
                />
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Section 2: Background Upkeep */}
      <section className="v3-inset-section">
        <div className="v3-inset-sec-hd">
          <h3>后台整理与提醒</h3>
        </div>
        <div className="v3-inset-group">
          <div className="v3-inset-row" data-row-icon="">
            <span className="v3-inset-ic">
              <Sparkles size={14.5} />
            </span>
            <div className="v3-inset-text">
              <span className="v3-inset-title">在后台自动整理</span>
              <span className="v3-inset-detail">对话结束后静默提炼记忆、核对日程与待办</span>
            </div>
            <div className="v3-inset-end">
              <PocketSwitch
                checked={subCfg.enabled}
                label="在后台自动整理"
                onCheckedChange={(v) => {
                  const nextSub = { ...subCfg, enabled: v };
                  setSubCfg(nextSub);
                  void persistPatch(mode, acp, nextSub);
                }}
              />
            </div>
          </div>

          {subCfg.enabled ? (
            <>
              <div className="v3-inset-row" data-row-icon="">
                <span className="v3-inset-ic">
                  <Brain size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">自动沉淀长期记忆</span>
                  <span className="v3-inset-detail">记住你的偏好与项目背景，保留置顶内容</span>
                </div>
                <div className="v3-inset-end">
                  <PocketSwitch
                    checked={subCfg.autoMemory}
                    label="自动沉淀长期记忆"
                    onCheckedChange={(v) => {
                      const nextSub = { ...subCfg, autoMemory: v };
                      setSubCfg(nextSub);
                      void persistPatch(mode, acp, nextSub);
                    }}
                  />
                </div>
              </div>

              <div className="v3-inset-row" data-row-icon="">
                <span className="v3-inset-ic">
                  <Calendar size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">自动更新日程与待办</span>
                  <span className="v3-inset-detail">勾掉已完成的事项，记下聊天里约定的新安排</span>
                </div>
                <div className="v3-inset-end">
                  <PocketSwitch
                    checked={subCfg.autoCalendar}
                    label="自动更新日程与待办"
                    onCheckedChange={(v) => {
                      const nextSub = { ...subCfg, autoCalendar: v };
                      setSubCfg(nextSub);
                      void persistPatch(mode, acp, nextSub);
                    }}
                  />
                </div>
              </div>

              <div className="v3-inset-row" data-row-icon="">
                <span className="v3-inset-ic">
                  <Layers size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">重要进展主动提醒</span>
                  <span className="v3-inset-detail">后台任务完成或需要你拍板时通知，避免重复打扰</span>
                </div>
                <div className="v3-inset-end">
                  <PocketSwitch
                    checked={subCfg.autoWake}
                    label="重要进展主动提醒"
                    onCheckedChange={(v) => {
                      const nextSub = { ...subCfg, autoWake: v };
                      setSubCfg(nextSub);
                      void persistPatch(mode, acp, nextSub);
                    }}
                  />
                </div>
              </div>

              <div className="v3-inset-row" data-row-icon="">
                <span className="v3-inset-ic">
                  <Cpu size={14.5} />
                </span>
                <div className="v3-inset-text">
                  <span className="v3-inset-title">整理所用模型</span>
                  <span className="v3-inset-detail" data-testid="sub-assistant-active-engine-detail">
                    {subCfg.model
                      ? `独立模型：${subCfg.model.model}`
                      : subEngineFollowLabel}
                  </span>
                </div>
                <div className="v3-inset-end is-select">
                  <PocketSelect
                    ariaLabel="整理所用模型"
                    value={subCfg.model ? `${subCfg.model.provider}::${subCfg.model.model}` : ""}
                    onValueChange={(v) => {
                      let nextModel: AssistantSubAssistantConfig["model"] = null;
                      if (v) {
                        const [provider, ...rest] = v.split("::");
                        const modelName = rest.join("::");
                        if (provider && modelName) nextModel = { provider, model: modelName };
                      }
                      const nextSub = { ...subCfg, model: nextModel };
                      setSubCfg(nextSub);
                      void persistPatch(mode, acp, nextSub);
                    }}
                    options={subModelOptions}
                  />
                </div>
              </div>
            </>
          ) : null}
        </div>
      </section>

      <div className="v3-inset-foot">
        <span className="faint" style={{ fontSize: 12 }}>
          {savingEngine ? "正在同步设置…" : "所有更改自动实时同步"}
        </span>
        <PocketButton
          variant="soft"
          size="sm"
          disabled={savingEngine || !cfg}
          data-testid="assistant-save-engine-btn"
          onClick={() => void persistPatch(mode, acp, subCfg, "已同步回复偏好")}
        >
          <Check size={13} />
          <span>{savingEngine ? "同步中…" : "已保存偏好"}</span>
        </PocketButton>
      </div>
    </div>
  );
}

/**
 * Breathable single-column Models & Providers panel for the 500px right-side drawer.
 * Zero 2-column squeeze: lists active fallback queue + inset provider rows, and clicking
 * any provider drills smoothly IN-PLACE into a full-width single-column editor with breadcrumb!
 */
export function AssistantDrawerModelsQuickPanel({
  cfg,
  onSwitchToReplyTab,
}: {
  cfg: AssistantConfigView;
  onSwitchToReplyTab: () => void;
}) {
  const toast = useToast();
  const [switchingMode, setSwitchingMode] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | "__new__" | null>(null);
  const isAcp = cfg.executionMode === "acp";
  const activeHarness = cfg.acp?.harness || "claude";

  const drilledProvider = useMemo(
    () =>
      editingProviderId && editingProviderId !== "__new__"
        ? cfg.providers.find((p) => p.id === editingProviderId) ?? null
        : null,
    [cfg.providers, editingProviderId],
  );

  const handleUseHttpModelsNow = async () => {
    if (switchingMode) return;
    setSwitchingMode(true);
    try {
      await saveAssistantConfigWithRevRetry((latest) => ({ rev: latest.rev, executionMode: "model" }));
      toast("已切换为直接用下方 API 模型回复");
    } catch (e) {
      toast(assistantActionError(e, "切换失败"), true);
    } finally {
      setSwitchingMode(false);
    }
  };

  if (editingProviderId === "__new__" || drilledProvider) {
    const crumbName = drilledProvider ? providerName(drilledProvider) : "添加服务商";
    return (
      <div className="v3-inset-page" data-testid="assistant-drawer-models-quick">
        <nav className="v3-inset-crumb" aria-label="服务商编辑导航">
          <button
            type="button"
            className="v3-inset-crumb-back"
            data-testid="drawer-provider-drill-back"
            onClick={() => setEditingProviderId(null)}
          >
            <ArrowLeft size={13.5} />
            <span>模型与服务商</span>
          </button>
          <span className="faint" aria-hidden="true">/</span>
          <strong className="truncate">{crumbName}</strong>
        </nav>

        <ProviderEditor
          key={drilledProvider ? drilledProvider.id : "new-drawer-provider"}
          cfg={cfg}
          current={drilledProvider}
          onClose={() => setEditingProviderId(null)}
          onSaved={(savedId) => setEditingProviderId(savedId)}
          onDeleted={() => setEditingProviderId(null)}
        />

        <div className="v3-inset-foot">
          <span className="faint" style={{ fontSize: 12 }}>修改后多端实时同步</span>
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="drawer-open-full-models-btn"
            onClick={() => openSettingsFrame("assistant", "models")}
          >
            <ExternalLink size={12} />
            <span>独立窗口打开</span>
          </PocketButton>
        </div>
      </div>
    );
  }

  return (
    <div className="v3-inset-page" data-testid="assistant-drawer-models-quick">
      {/* Active engine status banner */}
      <div className="v3-inset-group">
        <div className="v3-inset-row" data-row-icon="">
          <span className="v3-inset-ic">
            {isAcp ? (
              <VendorIcon harness={activeHarness} isShell={false} size={15.5} />
            ) : (
              <Cpu size={15.5} />
            )}
          </span>
          <div className="v3-inset-text">
            <span className="v3-inset-title">
              {isAcp
                ? `当前由 ${formatAcpHarnessLabel(activeHarness)} 直接回复`
                : cfg.models[0]
                  ? `当前主用：${cfg.models[0].model}`
                  : "当前尚未选择主模型"}
            </span>
            <span className="v3-inset-detail">
              {isAcp
                ? "下方 API 模型队列作为电脑离线时的自动备用"
                : "也可以直接切换为电脑上已登录的智能体"}
            </span>
          </div>
          <div className="v3-inset-end" style={{ gap: 6 }}>
            {isAcp ? (
              <>
                <PocketButton size="sm" variant="ghost" onClick={onSwitchToReplyTab}>
                  <span>换智能体</span>
                </PocketButton>
                {cfg.models.length > 0 ? (
                  <PocketButton
                    size="sm"
                    variant="soft"
                    disabled={switchingMode}
                    onClick={() => void handleUseHttpModelsNow()}
                  >
                    <span>改用此队列</span>
                  </PocketButton>
                ) : null}
              </>
            ) : (
              <PocketButton size="sm" variant="soft" onClick={onSwitchToReplyTab}>
                <span>改用电脑智能体</span>
              </PocketButton>
            )}
          </div>
        </div>
      </div>

      {/* Full-width Single-Column Priority Model Queue */}
      <ModelsSection cfg={cfg} />

      {/* Inset Single-Column Providers List with In-Place Drill-In */}
      <section className="v3-inset-section">
        <div className="v3-inset-sec-hd">
          <h3>接口服务商 · {cfg.providers.length}</h3>
          <button
            type="button"
            className="v3-inset-sec-action"
            data-testid="drawer-add-provider-btn"
            onClick={() => setEditingProviderId("__new__")}
          >
            <Plus size={12.5} />
            <span>添加服务商</span>
          </button>
        </div>

        <div className="v3-inset-group">
          {cfg.providers.length > 0 ? (
            cfg.providers.map((p) => {
              const usedCount = cfg.models.filter((m) => m.provider === p.id).length;
              const k = keyState(p);
              return (
                <button
                  key={p.id}
                  type="button"
                  data-testid={`drawer-provider-row-${p.id}`}
                  data-row-icon=""
                  className="v3-inset-row is-clickable"
                  onClick={() => setEditingProviderId(p.id)}
                >
                  <span className="v3-inset-ic">
                    <ModelBrandIcon model={p.label || p.id} provider={p.protocol} size={15.5} />
                  </span>
                  <div className="v3-inset-text">
                    <span className="v3-inset-title">{providerName(p)}</span>
                    <span className="v3-inset-detail">
                      {PROTOCOL_LABEL[p.protocol]} · {k.ok ? "密钥就绪" : "待填密钥"}
                    </span>
                  </div>
                  {usedCount > 0 ? (
                    <PocketBadge tone="neutral">在用 {usedCount}</PocketBadge>
                  ) : (
                    <span className="v3-inset-val">未启用</span>
                  )}
                  <ChevronRight size={14} className="v3-inset-chev" />
                </button>
              );
            })
          ) : (
            <div className="v3-inset-empty">
              <span>尚未添加 API 服务商，点右上角「添加服务商」即可填写。</span>
            </div>
          )}
        </div>
      </section>

      <div className="v3-inset-foot">
        <span className="faint" style={{ fontSize: 12 }}>点选服务商即可编辑</span>
        <PocketButton
          size="sm"
          variant="ghost"
          data-testid="drawer-open-full-models-btn"
          onClick={() => openSettingsFrame("assistant", "models")}
        >
          <ExternalLink size={12} />
          <span>独立窗口管理</span>
        </PocketButton>
      </div>
    </div>
  );
}
