/**
 * Native single-column mobile "回复方式" subpage for Companion Phone OS.
 * Purpose-built for narrow smartphone viewports:
 * - Segmented 2-way engine mode switcher (电脑智能体 / API 模型).
 * - Horizontal harness chip rail + full-width single-column model radio cards.
 * - Native segmented thinking-depth selector.
 * - Delegates permissions, failover, and background upkeep to `PhoneReplyUpkeepSection`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Cpu, Laptop, RefreshCw } from "lucide-react";
import {
  ACP_PICKER_INITIAL_VISIBLE_MODELS,
  ACP_PICKER_PAGE_INCREMENT,
  acpCatalogIssue,
  acpIssueLabel,
  acpRefreshNotice,
  clampAcpModelEffort,
  clampThinkingLevel,
  formatAcpHarnessLabel,
  formatAcpProbeStatus,
  formatEffortLabel,
  formatUserModelDisplayName,
  mergeAcpHarnessModelChoices,
  normalizeAcpFallbacksOnPrimarySwitch,
  resolveAcpModelThinkingLevels,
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
  useAcpModelsCacheVersion,
} from "../lib/assistant";
import { assistantDriverStore, setAssistantDriverMode } from "../lib/assistantDriver";
import { liveStore } from "../lib/store";
import { acpDeviceOptions, switchAcpDevice } from "./AcpDevicePicker";
import { mergeAcpHarnessCatalog } from "./AcpHarnessGridPicker";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PhoneReplyUpkeepSection } from "./PhoneReplyUpkeepSection";
import {
  PocketButton,
  PocketIconButton,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";
import { useAcpPopoverCatalog } from "./useAcpPopoverCatalog";

const INITIAL_PHONE_MODELS = Math.min(ACP_PICKER_INITIAL_VISIBLE_MODELS, 6);

export function PhoneReplySettingsSubPage({
  onOpenModelsTab,
}: {
  onOpenModelsTab?: () => void;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const devicesMap = liveStore.use((s) => s.devices);
  const driverMode = assistantDriverStore.use((s) => s.mode);
  const catalogVersion = useAcpModelsCacheVersion();
  const clearGen = getAcpCatalogClearGen();

  const [mode, setMode] = useState<AssistantExecutionMode>(cfg?.executionMode ?? "acp");
  const [acp, setAcp] = useState<AssistantAcpConfig>({
    harness: "claude",
    fallbackToModel: true,
    permissionMode: "auto",
    fallbacks: [],
    ...cfg?.acp,
  });
  const [subCfg, setSubCfg] = useState<AssistantSubAssistantConfig>({
    enabled: true,
    model: null,
    autoMemory: true,
    autoCalendar: true,
    autoWake: true,
    ...cfg?.subAssistant,
  });

  const [browseHarnessId, setBrowseHarnessId] = useState<string>(cfg?.acp?.harness || "claude");
  const [showAllHarnesses, setShowAllHarnesses] = useState(false);
  const [visibleModelsLimit, setVisibleModelsLimit] = useState(INITIAL_PHONE_MODELS);
  const [loadingHarnesses, setLoadingHarnesses] = useState(false);
  const [savingEngine, setSavingEngine] = useState(false);
  const saveSeqRef = useRef(0);
  const pendingSaveSeqRef = useRef(0);
  const harnessReqRef = useRef(0);

  const harnesses = useMemo(
    () => getCachedAcpHarnesses(acp.deviceId),
    [acp.deviceId, catalogVersion, clearGen],
  );

  const syncLocalFromConfig = useCallback((nextCfg: AssistantConfigView) => {
    setMode(nextCfg.executionMode ?? "model");
    const nextHarness = nextCfg.acp?.harness || "claude";
    setAcp({
      harness: nextHarness,
      deviceId: nextCfg.acp?.deviceId,
      model: nextCfg.acp?.model,
      effort: nextCfg.acp?.effort,
      fallbacks: [...(nextCfg.acp?.fallbacks ?? [])],
      fallbackToModel:
        typeof nextCfg.autoFailover === "boolean"
          ? nextCfg.autoFailover
          : nextCfg.acp?.fallbackToModel !== false,
      permissionMode:
        nextCfg.acp?.permissionMode === "ask"
          ? "ask"
          : nextCfg.acp?.permissionMode === "full"
            ? "full"
            : "auto",
    });
    setBrowseHarnessId((prev) => prev || nextHarness);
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
    if (!cfg || pendingSaveSeqRef.current !== 0) return;
    syncLocalFromConfig(cfg);
  }, [cfg, syncLocalFromConfig]);

  useEffect(() => {
    setVisibleModelsLimit(INITIAL_PHONE_MODELS);
  }, [browseHarnessId]);

  const hosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host"),
    [devicesMap],
  );
  const offline = Boolean(acp.deviceId && !hosts.some((d) => d.id === acp.deviceId && d.online));
  const unlocking = acp.deviceId === "" && Boolean(cfg?.acp?.deviceId);

  const loadHarnesses = useCallback(
    async (refresh = false) => {
      const req = ++harnessReqRef.current;
      setLoadingHarnesses(true);
      try {
        const res = await fetchAcpHarnesses(acp.deviceId, refresh);
        if (req !== harnessReqRef.current || clearGen !== getAcpCatalogClearGen()) return;
        if (refresh) {
          const latest = getCachedAcpHarnesses(acp.deviceId);
          toast(acpRefreshNotice(res, latest, acp.harness));
        }
      } finally {
        if (req === harnessReqRef.current) setLoadingHarnesses(false);
      }
    },
    [acp.deviceId, acp.harness, clearGen, toast],
  );

  useEffect(() => {
    if (mode === "acp" && !offline && !unlocking) void loadHarnesses(false);
    return () => {
      harnessReqRef.current += 1;
    };
  }, [mode, offline, unlocking, loadHarnesses]);

  const {
    mergedHarnesses,
    canSelectAcp,
    activePaneHarness,
    effectiveLiveModelsByHarness,
    loadingModelsFor,
    loadHarnessModels,
  } = useAcpPopoverCatalog({
    harnesses,
    activeDeviceId: acp.deviceId,
    activePaneHarnessId: mode === "acp" ? browseHarnessId : null,
  });

  const readyHarnesses = useMemo(() => mergedHarnesses.filter((h) => h.available), [mergedHarnesses]);
  const visibleHarnesses = useMemo(() => {
    if (showAllHarnesses) return mergedHarnesses;
    return mergedHarnesses.filter(
      (h) =>
        (readyHarnesses.length > 0 ? h.available : h.featured) ||
        h.id === acp.harness ||
        h.id === browseHarnessId,
    );
  }, [acp.harness, browseHarnessId, mergedHarnesses, readyHarnesses.length, showAllHarnesses]);

  const activeModelChoices = useMemo(() => {
    if (!browseHarnessId || acpCatalogIssue(activePaneHarness ?? undefined)) return [];
    const live = effectiveLiveModelsByHarness[browseHarnessId] ?? [];
    const cur = acp.harness === browseHarnessId ? acp.model : undefined;
    return mergeAcpHarnessModelChoices(browseHarnessId, live, cur);
  }, [acp.harness, acp.model, activePaneHarness, browseHarnessId, effectiveLiveModelsByHarness]);

  const effortLevels = useMemo(() => {
    const candidateModel =
      browseHarnessId === acp.harness && acp.model
        ? acp.model
        : activeModelChoices.find((m) => m.isDefault)?.id || activeModelChoices[0]?.id;
    return resolveAcpModelThinkingLevels({
      harnessId: browseHarnessId || acp.harness,
      modelId: candidateModel,
      models: activeModelChoices,
      supportsEffort: activePaneHarness?.supportsEffort,
    });
  }, [acp.harness, acp.model, activeModelChoices, activePaneHarness?.supportsEffort, browseHarnessId]);

  const effectiveEffort = useMemo(() => {
    if (browseHarnessId !== acp.harness || !acp.effort) return "";
    return clampThinkingLevel(effortLevels, acp.effort) || "";
  }, [acp.effort, acp.harness, browseHarnessId, effortLevels]);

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
      nextMode === "acp" ? "已切换为电脑智能体回复" : "已切换为 API 模型回复",
    );
  };

  const handlePickAcpModel = (harnessId: string, modelId?: string, explicitEffort?: string) => {
    if (!canSelectAcp(harnessId)) return;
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
      explicitEffort !== undefined ? explicitEffort : harnessChanged ? undefined : acp.effort,
      cleanModel,
    );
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
        autoFailover: acp.fallbackToModel !== false,
      }),
    };
    setMode("acp");
    setAcp(nextAcp);
    setBrowseHarnessId(harnessId);
    void persistPatch(
      "acp",
      nextAcp,
      subCfg,
      `已切换至 ${formatAcpHarnessLabel(harnessId)}${cleanModel ? ` · ${formatUserModelDisplayName(cleanModel, { harnessId })}` : ""}`,
    );
  };

  const deviceOptions = useMemo(
    () => acpDeviceOptions(hosts, acp.deviceId ?? "", acp.harness, getCachedAcpHarnesses),
    [hosts, acp.deviceId, acp.harness, catalogVersion],
  );

  const harnessSelectOptions = useMemo(
    () =>
      mergeAcpHarnessCatalog(harnesses).map((h) => {
        const status = formatAcpProbeStatus(h);
        return {
          value: h.id,
          label: h.label,
          badge: h.available || h.probed ? status.label || undefined : undefined,
        };
      }),
    [harnesses],
  );

  const subEngineFollowLabel = useMemo(() => {
    if (mode === "acp") {
      const label = formatAcpHarnessLabel(acp.harness);
      return acp.model?.trim()
        ? `跟随当前引擎（${label} · ${formatUserModelDisplayName(acp.model, { harnessId: acp.harness })}）`
        : `跟随当前引擎（${label}）`;
    }
    return "跟随主模型";
  }, [acp.harness, acp.model, mode]);

  const subModelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: "", label: subEngineFollowLabel },
    ];
    for (const m of cfg?.models ?? []) {
      opts.push({ value: `${m.provider}::${m.model}`, label: `${m.provider} / ${m.model}` });
    }
    return opts;
  }, [cfg?.models, subEngineFollowLabel]);

  const primaryHttpModel = cfg?.models?.[0] ?? null;
  const paneStatus = activePaneHarness ? formatAcpProbeStatus(activePaneHarness) : null;
  const paneIssue = activePaneHarness ? acpCatalogIssue(activePaneHarness) : null;
  const paneUnavailable = Boolean(activePaneHarness?.probed && !activePaneHarness.available);
  const shownModels = activeModelChoices.slice(0, visibleModelsLimit);
  const remainingModels = Math.max(0, activeModelChoices.length - shownModels.length);

  return (
    <div className="pso-native-stack" data-testid="assistant-reply-engine-panel">
      <div className="pso-group">
        <div className="pso-group-head">
          <span className="pso-group-label">回复引擎</span>
          <span className="pso-group-meta">点选即同步</span>
        </div>
        <div className="pso-segmented" role="group" aria-label="选择回复方式">
          <button
            type="button"
            className={`pso-seg-btn${mode === "acp" ? " is-active" : ""}`}
            aria-pressed={mode === "acp"}
            data-testid="assistant-mode-acp-btn"
            onClick={() => handleSelectMode("acp")}
          >
            <Laptop size={14} aria-hidden="true" />
            <span>电脑智能体</span>
          </button>
          <button
            type="button"
            className={`pso-seg-btn${mode === "model" ? " is-active" : ""}`}
            aria-pressed={mode === "model"}
            data-testid="assistant-mode-model-btn"
            onClick={() => handleSelectMode("model")}
          >
            <Cpu size={14} aria-hidden="true" />
            <span>API 模型</span>
          </button>
        </div>
        <p className="pso-footnote">
          {mode === "acp"
            ? "直接复用电脑里已登录的智能体，免填接口密钥。"
            : "通过已添加的服务商接口回复，电脑关机离线也能聊。"}
        </p>
      </div>

      {mode === "acp" ? (
        <>
          {hosts.length > 0 ? (
            <div className="pso-group">
              <div className="pso-group-label">运行电脑</div>
              <div className="pso-card pso-field-card">
                <PocketSelect
                  prefixIcon={<Laptop size={14} />}
                  ariaLabel="运行电脑"
                  value={acp.deviceId ?? ""}
                  disabled={savingEngine || !cfg}
                  options={deviceOptions}
                  onValueChange={(id) => {
                    const next = switchAcpDevice(acp, id, getCachedAcpHarnesses);
                    setAcp(next);
                    void persistPatch(
                      mode,
                      next,
                      subCfg,
                      acp.model && next.model === "" ? "已切换电脑，原模型已重置" : undefined,
                    );
                  }}
                />
              </div>
            </div>
          ) : null}

          {!offline && !unlocking ? (
            <div className="pso-group">
              <div className="pso-group-head">
                <span className="pso-group-label">选择智能体与模型</span>
                <PocketIconButton
                  size="sm"
                  aria-label="重新检测智能体"
                  title="重新检测本机智能体"
                  disabled={loadingHarnesses || Boolean(loadingModelsFor)}
                  onClick={() => {
                    void loadHarnesses(true);
                    if (browseHarnessId) void loadHarnessModels(browseHarnessId, true);
                  }}
                >
                  <RefreshCw
                    size={13}
                    className={loadingHarnesses || loadingModelsFor ? "pk-spin" : ""}
                  />
                </PocketIconButton>
              </div>

              <div className="pso-chip-strip" role="tablist" aria-label="本机智能体列表">
                {visibleHarnesses.map((h) => {
                  const selected = browseHarnessId === h.id;
                  const inUse = acp.harness === h.id;
                  return (
                    <button
                      key={h.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      data-testid={`phone-reply-harness-${h.id}`}
                      className={`pso-harness-chip${selected ? " is-selected" : ""}${inUse ? " is-in-use" : ""}`}
                      onClick={() => setBrowseHarnessId(h.id)}
                    >
                      <VendorIcon harness={h.id} isShell={false} size={14} />
                      <span>{h.shortLabel || h.label}</span>
                      {h.available ? <span className="pso-ready-dot" aria-hidden="true" /> : null}
                    </button>
                  );
                })}
                {mergedHarnesses.length > visibleHarnesses.length ? (
                  <button
                    type="button"
                    className="pso-harness-chip is-more"
                    onClick={() => setShowAllHarnesses(true)}
                  >
                    <span>更多 +{mergedHarnesses.length - visibleHarnesses.length}</span>
                  </button>
                ) : null}
              </div>

              <div className="pso-card pso-list-card" role="listbox" aria-label="模型选择">
                {paneUnavailable && activePaneHarness && paneStatus ? (
                  <div className="pso-inline-empty">
                    <strong>
                      {paneStatus.isMissing
                        ? `未检测到 ${activePaneHarness.label}`
                        : `${activePaneHarness.label}：${paneIssue ? acpIssueLabel(paneIssue) : paneStatus.label}`}
                    </strong>
                    <small>{paneStatus.hint}</small>
                    {readyHarnesses.length > 0 ? (
                      <PocketButton
                        size="sm"
                        variant="soft"
                        onClick={() => {
                          const first = readyHarnesses[0]!;
                          setBrowseHarnessId(first.id);
                          handlePickAcpModel(first.id, undefined);
                        }}
                      >
                        改用 {formatAcpHarnessLabel(readyHarnesses[0]!.id)}
                      </PocketButton>
                    ) : null}
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      role="option"
                      aria-selected={acp.harness === browseHarnessId && !acp.model}
                      className={`pso-radio-row${acp.harness === browseHarnessId && !acp.model ? " is-checked" : ""}`}
                      onClick={() => handlePickAcpModel(browseHarnessId, undefined)}
                    >
                      <span className="pso-row-copy">
                        <strong>跟随智能体默认模型</strong>
                        <small>自动沿用本机当前登录模型</small>
                      </span>
                      <span className="pso-radio-check" aria-hidden="true">
                        {acp.harness === browseHarnessId && !acp.model ? <Check size={15} /> : null}
                      </span>
                    </button>

                    {shownModels.map((m) => {
                      const checked = acp.harness === browseHarnessId && acp.model === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          role="option"
                          aria-selected={checked}
                          className={`pso-radio-row${checked ? " is-checked" : ""}`}
                          onClick={() => handlePickAcpModel(browseHarnessId, m.id)}
                        >
                          <span className="pso-model-ic" aria-hidden="true">
                            <ModelBrandIcon model={m.id} provider={browseHarnessId} size={15} />
                          </span>
                          <span className="pso-row-copy">
                            <strong className="truncate">{m.label || m.id}</strong>
                            {m.detail ? <small className="truncate">{m.detail}</small> : null}
                          </span>
                          <span className="pso-radio-check" aria-hidden="true">
                            {checked ? <Check size={15} /> : null}
                          </span>
                        </button>
                      );
                    })}

                    {remainingModels > 0 ? (
                      <div className="pso-expand-row">
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setVisibleModelsLimit((prev) => prev + ACP_PICKER_PAGE_INCREMENT)
                          }
                        >
                          展开更多模型（剩余 {remainingModels} 个）
                        </PocketButton>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          ) : null}

          {!paneUnavailable && effortLevels.length >= 2 ? (
            <div className="pso-group">
              <div className="pso-group-label">思考深度</div>
              <div className="pso-card pso-effort-card">
                <div className="pso-effort-pills" role="group" aria-label="思考深度">
                  <button
                    type="button"
                    className={`pso-effort-pill${effectiveEffort === "" ? " is-active" : ""}`}
                    aria-pressed={effectiveEffort === ""}
                    onClick={() => {
                      const nextAcp = { ...acp, effort: undefined };
                      setAcp(nextAcp);
                      void persistPatch("acp", nextAcp, subCfg);
                    }}
                  >
                    默认
                  </button>
                  {effortLevels.map((lvl) => {
                    const active = effectiveEffort === lvl;
                    return (
                      <button
                        key={lvl}
                        type="button"
                        className={`pso-effort-pill${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        onClick={() => {
                          if (browseHarnessId === acp.harness) {
                            const nextAcp = { ...acp, effort: lvl };
                            setAcp(nextAcp);
                            void persistPatch("acp", nextAcp, subCfg);
                          } else {
                            handlePickAcpModel(browseHarnessId, undefined, lvl);
                          }
                        }}
                      >
                        {formatEffortLabel(lvl, true)}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="pso-group">
          <div className="pso-group-label">当前 API 模型</div>
          <div className="pso-card pso-list-card">
            <div className="pso-nav-row pso-static-row">
              <span className="pso-row-ic is-sky" aria-hidden="true">
                {primaryHttpModel ? (
                  <ModelBrandIcon
                    model={primaryHttpModel.model}
                    provider={primaryHttpModel.provider}
                    size={15}
                  />
                ) : (
                  <Cpu size={15} />
                )}
              </span>
              <div className="pso-row-copy">
                <strong className="truncate">
                  {primaryHttpModel ? primaryHttpModel.model : "尚未启用 API 模型"}
                </strong>
                <small className="truncate">
                  {cfg?.models?.length
                    ? `${primaryHttpModel?.provider} 首选 · 共 ${cfg.models.length} 个模型`
                    : "前往服务商与模型页添加可用模型"}
                </small>
              </div>
              {onOpenModelsTab ? (
                <PocketButton size="sm" variant="soft" onClick={onOpenModelsTab}>
                  管理
                </PocketButton>
              ) : null}
            </div>

            <div className="pso-switch-row">
              <span className="pso-row-ic is-pink" aria-hidden="true">
                <Cpu size={14} />
              </span>
              <div className="pso-row-copy">
                <strong>自动容灾切换</strong>
                <small>主模型失败或超时自动顺延下一个</small>
              </div>
              <PocketSwitch
                checked={acp.fallbackToModel !== false}
                label="自动容灾切换"
                onCheckedChange={(v) => {
                  const nextAcp = { ...acp, fallbackToModel: v };
                  setAcp(nextAcp);
                  void persistPatch(mode, nextAcp, subCfg);
                }}
              />
            </div>
          </div>
        </div>
      )}

      <PhoneReplyUpkeepSection
        mode={mode}
        acp={acp}
        subCfg={subCfg}
        harnesses={harnesses}
        harnessSelectOptions={harnessSelectOptions}
        subModelOptions={subModelOptions}
        subEngineFollowLabel={subEngineFollowLabel}
        savingEngine={savingEngine}
        canSave={Boolean(cfg)}
        onChangeAcp={(nextAcp, msg) => {
          setAcp(nextAcp);
          void persistPatch(mode, nextAcp, subCfg, msg);
        }}
        onChangeSub={(nextSub) => {
          setSubCfg(nextSub);
          void persistPatch(mode, acp, nextSub);
        }}
        onManualSave={() => void persistPatch(mode, acp, subCfg, "已同步回复偏好")}
      />
    </div>
  );
}
