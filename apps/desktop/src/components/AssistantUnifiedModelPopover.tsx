import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Cpu, MoreHorizontal, RefreshCw, Search, SlidersHorizontal, Terminal, X } from "lucide-react";
import {
  ACP_PICKER_INITIAL_VISIBLE_MODELS, ACP_PICKER_PAGE_INCREMENT, ACP_PICKER_SEARCH_MAX_RESULTS,
  acpCatalogIssue, acpIssueLabel, COMMON_ACP_HARNESS_CATALOG, clampThinkingLevel, filterAndWindowAcpModels, formatAcpHarnessLabel,
  formatAcpProbeStatus, formatEffortLabel, formatUserModelDisplayName, mergeAcpHarnessModelChoices,
  resolveAcpModelThinkingLevels, resolveHttpModelThinkingLevels,
  type AcpHarnessInfoView, type Agent, type AssistantConfigView, type Device, type ModelRef,
} from "@herdr-pocket/protocol";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { EffortSliderControl } from "./ModelSwitchDropdown";
import { mergeAcpHarnessCatalog, type MergedAcpHarnessOption } from "../lib/acpHarnessCatalog";
import { useAcpPopoverCatalog } from "./useAcpPopoverCatalog";

type PaneKey = `acp:${string}` | "api-models" | "live-sessions";

export interface AssistantUnifiedModelPopoverProps {
  cfg: AssistantConfigView | null;
  harnesses: readonly AcpHarnessInfoView[];
  scanningHarnesses?: boolean;
  onRefreshHarnesses?: () => void;
  driverMode: "model" | "agent";
  activeAgentKey: string | null;
  onlineAgents?: readonly Agent[];
  devicesMap?: Readonly<Record<string, Device>>;
  onSelectAcp: (harnessId: string, modelId?: string, effort?: string) => void;
  onSelectEffort?: (effort: string | undefined) => void;
  onSelectHttpModel: (ref?: ModelRef) => void;
  /** Optional callback to persist thinking/reasoning effort for a cloud HTTP API model (and activate it). */
  onSelectHttpEffort?: (effort: string | undefined, ref?: ModelRef) => void;
  onSelectLiveAgent?: (agent: Agent) => void;
  onOpenSettings?: () => void;
  onOpenProviderSettings?: () => void;
  embedded?: boolean;
  /** Restrict panes to local ACP agent harnesses (used in onboarding Step 2 local-agent tab). */
  acpOnly?: boolean;
  /** Controlled draft selection override so onboarding can preview harness/model/effort before saving. */
  selectedAcp?: {
    harness: string;
    model?: string;
    effort?: string;
    deviceId?: string;
  };
  /** Optional explicit host device ID for ACP discovery when browsing without an active ACP selection. */
  activeDeviceId?: string;
  /** Optional top banner slot (e.g. collab bot 1-click "Follow Main Assistant" + host picker). */
  topSlot?: ReactNode;
  /** When true, no individual ACP/HTTP row is marked current because a higher-level option is active. */
  followMainActive?: boolean;
  /** Optional explicit active cloud HTTP model override (for collab bots independent of cfg.models[0]). */
  selectedHttpModel?: { provider: string; model: string; effort?: string } | null;
  /** Optional per-harness quota badges shown beside harness readiness status. */
  harnessQuotaBadges?: Readonly<Record<string, { label: string; tone?: "ok" | "warn" | "danger" }>>;
  /** Optional per-model row quota badge resolver (used on multi-bucket harnesses like Antigravity). */
  resolveModelQuotaBadge?: (harnessId: string, modelId: string, modelLabel?: string) => { label: string; tone?: "ok" | "warn" | "danger" } | null;
  testId?: string;
}

export function AssistantUnifiedModelPopover({
  cfg,
  harnesses,
  scanningHarnesses = false,
  onRefreshHarnesses,
  driverMode,
  activeAgentKey,
  onlineAgents = [],
  devicesMap = {},
  onSelectAcp: saveAcp,
  onSelectEffort,
  onSelectHttpModel,
  onSelectHttpEffort,
  onSelectLiveAgent,
  onOpenSettings,
  onOpenProviderSettings,
  embedded = false,
  acpOnly = false,
  selectedAcp,
  activeDeviceId: activeDeviceIdProp,
  topSlot,
  followMainActive = false,
  selectedHttpModel, harnessQuotaBadges, resolveModelQuotaBadge, testId,
}: AssistantUnifiedModelPopoverProps) {
  const baseMergedHarnesses = useMemo(() => mergeAcpHarnessCatalog(harnesses), [harnesses]);
  const initialReadyHarnesses = useMemo(() => baseMergedHarnesses.filter((h) => h.available), [baseMergedHarnesses]);
  const isAcpActive = followMainActive ? false : selectedHttpModel ? false : selectedAcp ? true : driverMode === "model" && cfg?.executionMode === "acp";
  const isHttpSelectionActive = followMainActive ? false : selectedHttpModel ? true : driverMode === "model" && !isAcpActive;
  const currentAcpHarness = selectedAcp?.harness || cfg?.acp?.harness || initialReadyHarnesses[0]?.id || "claude";
  const currentAcpModel = selectedAcp ? (selectedAcp.model || "") : (cfg?.acp?.model || "");
  const currentEffort = selectedAcp ? (selectedAcp.effort || "") : (cfg?.acp?.effort || "");
  const activeDeviceId = activeDeviceIdProp ?? selectedAcp?.deviceId ?? cfg?.acp?.deviceId;

  const initialPane = useMemo<PaneKey>(() => {
    if (acpOnly) return `acp:${currentAcpHarness}`;
    if (selectedHttpModel) return "api-models";
    if (driverMode === "agent" && onlineAgents.length > 0) return "live-sessions";
    if (cfg?.executionMode === "model" && (cfg.models?.length ?? 0) > 0 && initialReadyHarnesses.length === 0) return "api-models";
    if (cfg?.executionMode === "model" && (cfg.models?.length ?? 0) > 0 && !isAcpActive) return "api-models";
    return `acp:${currentAcpHarness}`;
  }, [acpOnly, cfg?.executionMode, cfg?.models?.length, currentAcpHarness, driverMode, initialReadyHarnesses.length, isAcpActive, onlineAgents.length, selectedHttpModel]);

  const [pane, setPane] = useState<PaneKey>(initialPane);
  const [query, setQuery] = useState("");
  const [showUninstalledRail, setShowUninstalledRail] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState<number>(ACP_PICKER_INITIAL_VISIBLE_MODELS);
  const [showAllSearchHits, setShowAllSearchHits] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setVisibleLimit(ACP_PICKER_INITIAL_VISIBLE_MODELS);
  }, [pane]);

  useEffect(() => {
    setShowAllSearchHits(false);
  }, [query]);

  useEffect(() => {
    if (!embedded) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [embedded]);

  useEffect(() => {
    if (!acpOnly || !selectedAcp?.harness) return;
    setPane(`acp:${selectedAcp.harness}`);
  }, [acpOnly, selectedAcp?.harness]);

  const activePaneHarnessId = pane.startsWith("acp:") ? pane.slice(4) : null;
  const {
    mergedHarnesses, canSelectAcp,
    activePaneHarness,
    effectiveLiveModelsByHarness,
    loadingModelsFor,
    loadHarnessModels,
  } = useAcpPopoverCatalog({ harnesses, activeDeviceId, activePaneHarnessId });
  const onSelectAcp: typeof saveAcp = (id, model, effort) => {
    if (canSelectAcp(id)) saveAcp(id, model, effort);
  };
  const readyHarnesses = useMemo(() => mergedHarnesses.filter((h) => h.available), [mergedHarnesses]);

  const railHarnesses = useMemo(() => {
    if (showUninstalledRail) return mergedHarnesses;
    return mergedHarnesses.filter((h) =>
      (readyHarnesses.length > 0 ? h.available : h.featured) || h.id === currentAcpHarness ||
      `acp:${h.id}` === pane || (h.probed && h.probeStatus !== "missing_binary" && !!acpCatalogIssue(h)));
  }, [currentAcpHarness, mergedHarnesses, pane, readyHarnesses.length, showUninstalledRail]);

  const hiddenHarnessCount = Math.max(0, mergedHarnesses.length - railHarnesses.length);

  const activeModelChoices = useMemo(() => {
    if (!activePaneHarnessId || acpCatalogIssue(activePaneHarness ?? undefined)) return [];
    const live = effectiveLiveModelsByHarness[activePaneHarnessId] ?? [];
    const cur = currentAcpHarness === activePaneHarnessId ? currentAcpModel : undefined;
    return mergeAcpHarnessModelChoices(activePaneHarnessId, live, cur);
  }, [activePaneHarness, activePaneHarnessId, currentAcpHarness, currentAcpModel, effectiveLiveModelsByHarness]);

  const windowedActiveModels = useMemo(
    () =>
      filterAndWindowAcpModels(activeModelChoices, {
        limit: visibleLimit,
        selectedId: currentAcpHarness === activePaneHarnessId ? currentAcpModel : undefined,
      }),
    [activeModelChoices, activePaneHarnessId, currentAcpHarness, currentAcpModel, visibleLimit],
  );

  const trimmedQuery = query.trim().toLowerCase();

  const searchResults = useMemo(() => {
    if (!trimmedQuery) return null;
    const acpHits: Array<{
      harness: MergedAcpHarnessOption;
      modelId: string;
      modelLabel: string;
      detail: string;
    }> = [];
    for (const h of mergedHarnesses) {
      if (acpCatalogIssue(h)) continue;
      const models = mergeAcpHarnessModelChoices(h.id, effectiveLiveModelsByHarness[h.id] ?? []);
      const harnessMatched =
        h.label.toLowerCase().includes(trimmedQuery) ||
        h.id.toLowerCase().includes(trimmedQuery) ||
        h.shortLabel.toLowerCase().includes(trimmedQuery);
      if (harnessMatched) {
        const status = formatAcpProbeStatus(h);
        acpHits.push({
          harness: h,
          modelId: "",
          modelLabel: `${h.label} · 默认模型`,
          detail: h.available ? "本机已就绪" : h.probed ? status.label : h.tagline,
        });
      }
      for (const m of models) {
        if (
          harnessMatched ||
          m.label.toLowerCase().includes(trimmedQuery) ||
          m.id.toLowerCase().includes(trimmedQuery) ||
          (m.detail?.toLowerCase().includes(trimmedQuery) ?? false)
        ) {
          acpHits.push({
            harness: h,
            modelId: m.id,
            modelLabel: m.label,
            detail: `${h.shortLabel}${m.detail ? ` · ${m.detail}` : ""}`,
          });
        }
      }
    }
    const apiHits = (cfg?.models ?? []).filter(
      (m) =>
        m.model.toLowerCase().includes(trimmedQuery) ||
        m.provider.toLowerCase().includes(trimmedQuery),
    );
    const sessionHits = onlineAgents.filter((a) => {
      const title = (a.title || a.localId || "").toLowerCase();
      const where = (a.where || "").toLowerCase();
      return title.includes(trimmedQuery) || where.includes(trimmedQuery) || (a.harness || "").toLowerCase().includes(trimmedQuery);
    });
    const visibleAcpHits = showAllSearchHits ? acpHits : acpHits.slice(0, ACP_PICKER_SEARCH_MAX_RESULTS);
    return {
      acpHits: visibleAcpHits,
      totalAcpHits: acpHits.length,
      apiHits,
      sessionHits: sessionHits.slice(0, 8),
    };
  }, [cfg?.models, effectiveLiveModelsByHarness, mergedHarnesses, onlineAgents, showAllSearchHits, trimmedQuery]);

  const activeHttpModel = selectedHttpModel !== undefined ? selectedHttpModel : (cfg?.models?.[0] ?? null);
  const activeHttpProvider = useMemo(
    () => (activeHttpModel ? cfg?.providers?.find((p) => p.id === activeHttpModel.provider) : undefined),
    [activeHttpModel, cfg?.providers],
  );

  const browsedAcpCandidateModel = useMemo(() => {
    if (!activePaneHarnessId) return undefined;
    if (activePaneHarnessId === currentAcpHarness && currentAcpModel) return currentAcpModel;
    return activeModelChoices.find((m) => m.isDefault)?.id || activeModelChoices[0]?.id || undefined;
  }, [activeModelChoices, activePaneHarnessId, currentAcpHarness, currentAcpModel]);

  const effortLevels = useMemo(() => {
    if (pane === "live-sessions") return [];
    if (pane === "api-models") {
      if (!onSelectHttpEffort || !activeHttpModel) return [];
      return resolveHttpModelThinkingLevels({
        modelId: activeHttpModel.model,
        provider: activeHttpModel.provider,
        protocol: activeHttpProvider?.protocol,
      });
    }
    return resolveAcpModelThinkingLevels({
      harnessId: activePaneHarnessId || currentAcpHarness,
      modelId: browsedAcpCandidateModel,
      models: activeModelChoices,
      supportsEffort: activePaneHarness?.supportsEffort,
    });
  }, [activeHttpModel, activeHttpProvider?.protocol, activeModelChoices, activePaneHarness?.supportsEffort, activePaneHarnessId, browsedAcpCandidateModel, currentAcpHarness, onSelectHttpEffort, pane]);

  const isViewingActiveHarness = !followMainActive && (selectedAcp
    ? activePaneHarnessId === selectedAcp.harness
    : isAcpActive && activePaneHarnessId === currentAcpHarness);
  const isViewingActiveHttpModel = isHttpSelectionActive && pane === "api-models";
  const browsedHarnessUnavailable = Boolean(activePaneHarness?.probed && !activePaneHarness.available);

  const showEffortSlider = pane === "api-models"
    ? Boolean(onSelectHttpEffort) && effortLevels.length >= 2
    : pane !== "live-sessions" && Boolean(onSelectEffort) && !browsedHarnessUnavailable && effortLevels.length >= 2;

  const currentPaneRawEffort = pane === "api-models"
    ? (activeHttpModel?.effort?.trim() || "")
    : isViewingActiveHarness ? currentEffort : "";

  const effectiveEffortValue = useMemo(
    () => (effortLevels.length > 0 && currentPaneRawEffort ? clampThinkingLevel(effortLevels, currentPaneRawEffort) || "" : ""),
    [currentPaneRawEffort, effortLevels],
  );

  const handleEffortSelect = useCallback((lvl: string) => {
    const nextEffort = lvl || undefined;
    if (pane === "api-models") { onSelectHttpEffort?.(nextEffort, activeHttpModel ?? undefined); return; }
    if (isViewingActiveHarness) {
      if (activePaneHarnessId && canSelectAcp(activePaneHarnessId)) onSelectEffort?.(nextEffort);
      return;
    }
    if (activePaneHarnessId) onSelectAcp(activePaneHarnessId, browsedAcpCandidateModel, nextEffort);
  }, [activeHttpModel, activePaneHarnessId, browsedAcpCandidateModel, isViewingActiveHarness, onSelectAcp, canSelectAcp, onSelectEffort, onSelectHttpEffort, pane]);

  return (
    <div
      className={`v3-ump-shell${embedded ? " is-embedded" : ""}`}
      data-testid={testId ?? (embedded ? "assistant-unified-picker-embedded" : "assistant-unified-picker-popover")}
      role={embedded ? "region" : "dialog"}
      aria-label="选择智能体、模型与思考深度"
    >
      <div className="v3-ump-search">
        <Search size={13.5} className="v3-ump-search-ic" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索智能体或模型…"
          aria-label="搜索智能体或模型"
          className="v3-ump-search-input"
        />
        {query ? (
          <button
            type="button"
            className="v3-ump-icon-btn"
            aria-label="清空搜索"
            onClick={() => {
              setQuery("");
              searchInputRef.current?.focus({ preventScroll: true });
            }}
          >
            <X size={12.5} />
          </button>
        ) : null}
        {onRefreshHarnesses ? (
          <button type="button" className="v3-ump-icon-btn" title="重新检测这台电脑已安装的智能体" aria-label="重新检测智能体" onClick={() => {
            onRefreshHarnesses();
            if (activePaneHarnessId) void loadHarnessModels(activePaneHarnessId, true);
          }}>
            <RefreshCw size={12.5} className={scanningHarnesses || loadingModelsFor ? "pk-spin" : ""} />
          </button>
        ) : null}
      </div>
      {topSlot ?? null}
      <div className="v3-ump-body">
        {!searchResults ? (
          <div className="v3-ump-rail" aria-label="智能体与模型来源">
            {railHarnesses.map((h) => {
              const selectedPane = pane === `acp:${h.id}`;
              const activeInUse = isAcpActive && currentAcpHarness === h.id;
              const status = formatAcpProbeStatus(h);
              const dimmed = h.probed && !h.available && status.isMissing && !selectedPane && !activeInUse;
              return (
                <button
                  key={h.id}
                  type="button"
                  data-testid={`assistant-driver-acp-${h.id}`}
                  data-ready={h.available ? "1" : "0"}
                  aria-pressed={selectedPane}
                  title={`${h.label}${h.available ? "（本机已就绪）" : h.probed ? `（${status.label}）` : ""}`}
                  className={`v3-ump-rail-btn${selectedPane ? " is-selected" : ""}${activeInUse ? " is-in-use" : ""}${dimmed ? " is-dimmed" : ""}`}
                  onClick={() => {
                    setPane(`acp:${h.id}`);
                    if (acpOnly && currentAcpHarness !== h.id) {
                      onSelectAcp(h.id, undefined);
                    }
                  }}
                >
                  <span className="v3-ump-rail-ic">
                    <VendorIcon harness={h.id} isShell={false} size={15} />
                  </span>
                  <span className="v3-ump-rail-label truncate">{h.shortLabel || h.label}</span>
                  {h.available ? <span className="v3-ump-ready-dot" aria-hidden="true" /> : null}
                </button>
              );
            })}

            {hiddenHarnessCount > 0 ? (
              <button
                type="button"
                className="v3-ump-rail-btn is-more"
                title={`展开其余 ${hiddenHarnessCount} 款支持的智能体`}
                aria-label={`展开其余 ${hiddenHarnessCount} 款支持的智能体`}
                onClick={() => setShowUninstalledRail(true)}
              >
                <span className="v3-ump-rail-ic">
                  <MoreHorizontal size={14} />
                </span>
                <span className="v3-ump-rail-label truncate">更多 ({hiddenHarnessCount})</span>
              </button>
            ) : null}

            {!acpOnly ? (
              <>
                <div className="v3-ump-rail-sep" aria-hidden="true" />

                <button
                  type="button"
                  data-testid="assistant-driver-api-pane-btn"
                  aria-pressed={pane === "api-models"}
                  title={`API 服务商模型${cfg?.models?.length ? `（已启用 ${cfg.models.length} 个）` : "（离线可用）"}`}
                  className={`v3-ump-rail-btn${pane === "api-models" ? " is-selected" : ""}${isHttpSelectionActive && (selectedHttpModel ? true : (cfg?.models?.length ?? 0) > 0) ? " is-in-use" : ""}`}
                  onClick={() => setPane("api-models")}
                >
                  <span className="v3-ump-rail-ic">
                    <Cpu size={15} />
                  </span>
                  <span className="v3-ump-rail-label truncate">API 模型</span>
                </button>

                {onlineAgents.length > 0 && onSelectLiveAgent ? (
                  <button
                    type="button"
                    data-testid="assistant-driver-sessions-pane-btn"
                    aria-pressed={pane === "live-sessions"}
                    title={`绑定正在运行的终端会话（${onlineAgents.length} 个在线）`}
                    className={`v3-ump-rail-btn${pane === "live-sessions" ? " is-selected" : ""}${driverMode === "agent" ? " is-in-use" : ""}`}
                    onClick={() => setPane("live-sessions")}
                  >
                    <span className="v3-ump-rail-ic">
                      <Terminal size={14.5} />
                    </span>
                    <span className="v3-ump-rail-label truncate">终端会话</span>
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}

        <div className="v3-ump-list" role="listbox" aria-label="可选模型列表">
          {searchResults ? (
            <>
              {searchResults.acpHits.length > 0 ? (
                <>
                  <div className="v3-ump-pane-hd" data-testid="assistant-driver-acp-section">
                    <span>本机已登录模型</span>
                  </div>
                  {searchResults.acpHits.map((hit) => {
                    const checked =
                      isAcpActive &&
                      currentAcpHarness === hit.harness.id &&
                      (hit.modelId ? currentAcpModel === hit.modelId : !currentAcpModel);
                    return (
                      <button
                        key={`${hit.harness.id}:${hit.modelId || "default"}`}
                        type="button"
                        role="option"
                        aria-selected={checked}
                        className={`v3-ump-row${checked ? " is-current" : ""}`}
                        onClick={() => onSelectAcp(hit.harness.id, hit.modelId || undefined)}
                      >
                        <VendorIcon harness={hit.harness.id} isShell={false} size={14} />
                        <span className="v3-ump-row-main">
                          <span className="v3-ump-row-title truncate" title={hit.modelId && hit.modelId !== hit.modelLabel ? `${hit.modelLabel} (${hit.modelId})` : hit.modelLabel}>{hit.modelLabel}</span>
                          <span className="v3-ump-row-detail truncate" title={hit.detail}>{hit.detail}</span>
                        </span>
                        <span className="v3-ump-row-check">
                          {checked ? <Check size={13.5} /> : null}
                        </span>
                      </button>
                    );
                  })}
                  {searchResults.totalAcpHits > searchResults.acpHits.length ? (
                    <button
                      type="button"
                      className="v3-ump-inline-action"
                      data-testid="ump-search-show-all-btn"
                      onClick={() => setShowAllSearchHits(true)}
                    >
                      显示全部 {searchResults.totalAcpHits} 个匹配模型
                    </button>
                  ) : null}
                </>
              ) : null}

              {searchResults.apiHits.length > 0 ? (
                <>
                  <div className="v3-ump-pane-hd">
                    <span>API 服务商模型</span>
                  </div>
                  {searchResults.apiHits.map((m) => {
                    const key = `${m.provider}::${m.model}`;
                    const checked = isHttpSelectionActive && activeHttpModel?.provider === m.provider && activeHttpModel?.model === m.model;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={checked}
                        className={`v3-ump-row${checked ? " is-current" : ""}`}
                        onClick={() => onSelectHttpModel(m)}
                      >
                        <ModelBrandIcon model={m.model} provider={m.provider} size={14} />
                        <span className="v3-ump-row-main">
                          <span className="v3-ump-row-title truncate" title={m.model}>{formatUserModelDisplayName(m.model)}</span>
                          <span className="v3-ump-row-detail truncate" title={m.provider}>{m.provider}</span>
                        </span>
                        <span className="v3-ump-row-check">
                          {checked ? <Check size={13.5} /> : null}
                        </span>
                      </button>
                    );
                  })}
                </>
              ) : null}

              {searchResults.sessionHits.length > 0 && onSelectLiveAgent ? (
                <>
                  <div className="v3-ump-pane-hd">
                    <span>在线终端会话</span>
                  </div>
                  {searchResults.sessionHits.map((a) => {
                    const checked = driverMode === "agent" && activeAgentKey === a.key;
                    const hostName = devicesMap[a.deviceId]?.name || a.deviceId;
                    return (
                      <button
                        key={a.key}
                        type="button"
                        role="option"
                        aria-selected={checked}
                        className={`v3-ump-row${checked ? " is-current" : ""}`}
                        onClick={() => onSelectLiveAgent(a)}
                      >
                        <VendorIcon harness={a.harness || "agent"} isShell={false} size={14} />
                        <span className="v3-ump-row-main">
                          <span className="v3-ump-row-title truncate" title={a.title || a.localId}>{a.title || a.localId}</span>
                          <span className="v3-ump-row-detail truncate" title={hostName}>{hostName}</span>
                        </span>
                        <span className="v3-ump-row-check">
                          {checked ? <Check size={13.5} /> : null}
                        </span>
                      </button>
                    );
                  })}
                </>
              ) : null}

              {searchResults.acpHits.length === 0 &&
              searchResults.apiHits.length === 0 &&
              searchResults.sessionHits.length === 0 ? (
                <div className="v3-ump-empty">
                  <strong>没有找到匹配的智能体或模型</strong>
                  <span>试试搜索 Claude、Codex、GPT 或模型代号</span>
                </div>
              ) : null}
            </>
          ) : activePaneHarness ? (() => {
            const paneStatus = formatAcpProbeStatus(activePaneHarness);
            const issue = acpCatalogIssue(activePaneHarness);
            const hasLiveModels = (effectiveLiveModelsByHarness[activePaneHarness.id]?.length ?? 0) > 0;
            const isRefreshingPane = scanningHarnesses || loadingModelsFor === activePaneHarness.id;
            const showReadyStatus = (activePaneHarness.available || hasLiveModels) && !activePaneHarness.authRequired && !(activePaneHarness.probed && !activePaneHarness.available);
            const statusText = activePaneHarness.authRequired
              ? paneStatus.detailLabel
              : activePaneHarness.probed && !activePaneHarness.available
                ? paneStatus.detailLabel
                : showReadyStatus
                  ? [
                      activePaneHarness.version && !/^builtin-/i.test(activePaneHarness.version)
                        ? `已就绪 · ${activePaneHarness.version}`
                        : activePaneHarness.available ? paneStatus.detailLabel : "已缓存",
                      hasLiveModels ? `${activeModelChoices.length} 个模型` : "",
                    ].filter(Boolean).join(" · ")
                  : isRefreshingPane
                    ? "正在检测…"
                    : paneStatus.detailLabel;
            const quotaBadge = harnessQuotaBadges?.[activePaneHarness.id];
            return (
            <>
              <div className="v3-ump-pane-hd" data-testid="assistant-driver-acp-section">
                <span className="v3-ump-pane-title">{activePaneHarness.label}</span>
                <span className={`v3-ump-pane-status${showReadyStatus ? " is-ready" : ""}`} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <span>{statusText}</span>
                  {quotaBadge ? (
                    <span className={`cb-ump-quota-pill is-${quotaBadge.tone ?? "ok"}`} data-testid={`ump-quota-badge-${activePaneHarness.id}`}>{quotaBadge.label}</span>
                  ) : null}
                  {showReadyStatus && isRefreshingPane ? (
                    <RefreshCw size={11} className="pk-spin" data-testid="ump-pane-refreshing-icon" aria-label="刷新中" />
                  ) : null}
                </span>
              </div>

              {activePaneHarness.probed && !activePaneHarness.available ? (
                <div className="v3-ump-install-hint">
                  <strong>
                    {paneStatus.isMissing
                      ? `这台电脑尚未检测到 ${activePaneHarness.label}`
                      : `${activePaneHarness.label}：${issue ? acpIssueLabel(issue) : paneStatus.label}`}
                  </strong>
                  <p>
                    {paneStatus.isMissing ? (
                      <>
                        在终端安装{" "}
                        <code className="mono">
                          {COMMON_ACP_HARNESS_CATALOG.find((c) => c.id === activePaneHarness.id)?.cmdHint ||
                            activePaneHarness.id}
                        </code>{" "}
                        并完成一次账号登录后，点击右上角刷新即可直接对话。
                      </>
                    ) : (
                      issue === "quota_exhausted" ? "可切换电脑或智能体，额度恢复后重新检测。" : paneStatus.hint
                    )}
                  </p>
                  {paneStatus.retryable && onRefreshHarnesses ? (
                    <button
                      type="button"
                      className="v3-ump-inline-action"
                      onClick={() => {
                        onRefreshHarnesses();
                        void loadHarnessModels(activePaneHarness.id, true);
                      }}
                    >
                      重新检测 {activePaneHarness.label}
                    </button>
                  ) : null}
                  {readyHarnesses.length > 0 ? (
                    <button
                      type="button"
                      className="v3-ump-inline-action"
                      onClick={() => {
                        const first = readyHarnesses[0]!;
                        setPane(`acp:${first.id}`);
                        onSelectAcp(first.id, undefined);
                      }}
                    >
                      改用已就绪的 {formatAcpHarnessLabel(readyHarnesses[0]!.id)}
                    </button>
                  ) : null}
                </div>
              ) : (
                <>
                  {(() => {
                    const isDefaultChecked =
                      isAcpActive && currentAcpHarness === activePaneHarness.id && !currentAcpModel;
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={isDefaultChecked}
                        data-testid={`ump-model-${activePaneHarness.id}-default`}
                        className={`v3-ump-row${isDefaultChecked ? " is-current" : ""}`}
                        onClick={() => onSelectAcp(activePaneHarness.id, undefined)}
                      >
                        <span className="v3-ump-row-main">
                          <span className="v3-ump-row-title truncate">跟随智能体默认模型</span>
                          <span className="v3-ump-row-detail truncate">自动复用本机当前登录设置</span>
                        </span>
                        <span className="v3-ump-row-check">
                          {isDefaultChecked ? <Check size={13.5} /> : null}
                        </span>
                      </button>
                    );
                  })()}

                  {windowedActiveModels.items.map((m) => {
                    const checked = isAcpActive && currentAcpHarness === activePaneHarness.id && currentAcpModel === m.id;
                    const rowQuota = resolveModelQuotaBadge?.(activePaneHarness.id, m.id, m.label);
                    return (
                      <button
                        key={m.id} type="button" role="option" aria-selected={checked}
                        data-testid={`ump-model-${activePaneHarness.id}-${m.id}`}
                        className={`v3-ump-row${checked ? " is-current" : ""}`}
                        onClick={() => onSelectAcp(activePaneHarness.id, m.id)}
                      >
                        <ModelBrandIcon model={m.id} provider={activePaneHarness.id} size={14} />
                        <span className="v3-ump-row-main">
                          <span className="v3-ump-row-title truncate" title={m.id !== (m.label || m.id) ? `${m.label || m.id} (${m.id})` : (m.label || m.id)}>{m.label || m.id}</span>
                          {m.detail ? <span className="v3-ump-row-detail truncate" title={m.detail}>{m.detail}</span> : null}
                        </span>
                        {rowQuota ? (
                          <span className={`cb-ump-quota-pill is-${rowQuota.tone ?? "ok"}`} data-testid={`ump-model-quota-${activePaneHarness.id}-${m.id}`}>{rowQuota.label}</span>
                        ) : null}
                        <span className="v3-ump-row-check">{checked ? <Check size={13.5} /> : null}</span>
                      </button>
                    );
                  })}

                  {windowedActiveModels.truncated ? (
                    <div className="row wrap" style={{ gap: 6, padding: "6px 8px" }}>
                      <button
                        type="button"
                        className="v3-ump-inline-action"
                        data-testid="ump-models-load-more-btn"
                        onClick={() => setVisibleLimit((prev) => prev + ACP_PICKER_PAGE_INCREMENT)}
                      >
                        展开更多（还有 {windowedActiveModels.remainingCount} 个）
                      </button>
                      <button
                        type="button"
                        className="v3-ump-inline-action"
                        data-testid="ump-models-show-all-btn"
                        onClick={() => setVisibleLimit(activeModelChoices.length)}
                      >
                        显示全部 {activeModelChoices.length} 个
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </>
            );
          })() : pane === "api-models" ? (
            <>
              <div className="v3-ump-pane-hd" data-testid="assistant-driver-acp-section">
                <span className="v3-ump-pane-title">API 服务商模型</span>
                <span className="v3-ump-pane-status">电脑离线也能回复</span>
              </div>
              {(cfg?.models?.length ?? 0) > 0 ? (
                cfg!.models.map((m, idx) => {
                  const isPrimaryActive = selectedHttpModel
                    ? isHttpSelectionActive && m.provider === selectedHttpModel.provider && m.model === selectedHttpModel.model
                    : isHttpSelectionActive && idx === 0;
                  const prov = cfg!.providers.find((p) => p.id === m.provider);
                  return (
                    <button
                      key={`${m.provider}::${m.model}`}
                      type="button"
                      role="option"
                      aria-selected={isPrimaryActive}
                      className={`v3-ump-row${isPrimaryActive ? " is-current" : ""}`}
                      onClick={() => onSelectHttpModel(m)}
                    >
                      <ModelBrandIcon model={m.model} provider={m.provider} size={14} />
                      <span className="v3-ump-row-main">
                        <span className="v3-ump-row-title truncate" title={m.model}>{formatUserModelDisplayName(m.model)}</span>
                        <span className="v3-ump-row-detail truncate" title={`${prov?.label || m.provider}${idx === 0 ? " · 首选" : ` · 备用 #${idx + 1}`}`}>
                          {prov?.label || m.provider}
                          {idx === 0 ? " · 首选" : ` · 备用 #${idx + 1}`}
                        </span>
                      </span>
                      <span className="v3-ump-row-check">
                        {isPrimaryActive ? <Check size={13.5} /> : null}
                      </span>
                    </button>
                  );
                })
              ) : (
                <div className="v3-ump-install-hint">
                  <strong>尚未添加 API 服务商模型</strong>
                  <p>如果希望电脑关机或离线时也能随时和小羊对话，可添加接口服务商与密钥。</p>
                  {onOpenProviderSettings ? (
                    <button type="button" className="v3-ump-inline-action" onClick={onOpenProviderSettings}>
                      管理 API 服务商与模型
                    </button>
                  ) : null}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="v3-ump-pane-hd" data-testid="assistant-driver-acp-section">
                <span className="v3-ump-pane-title">绑定在线终端会话</span>
                <span className="v3-ump-pane-status">{onlineAgents.length} 个运行中</span>
              </div>
              {onlineAgents.map((a) => {
                const checked = driverMode === "agent" && activeAgentKey === a.key;
                const hostName = devicesMap[a.deviceId]?.name || a.deviceId;
                return (
                  <button
                    key={a.key}
                    type="button"
                    role="option"
                    aria-selected={checked}
                    className={`v3-ump-row${checked ? " is-current" : ""}`}
                    onClick={() => onSelectLiveAgent?.(a)}
                  >
                    <VendorIcon harness={a.harness || "agent"} isShell={false} size={14} />
                    <span className="v3-ump-row-main">
                      <span className="v3-ump-row-title truncate" title={a.title || a.localId}>{a.title || a.localId}</span>
                      <span className="v3-ump-row-detail truncate" title={a.where ? `${hostName} · ${a.where}` : hostName}>
                        {hostName}
                        {a.where ? ` · ${a.where}` : ""}
                      </span>
                    </span>
                    <span className="v3-ump-row-check">
                      {checked ? <Check size={13.5} /> : null}
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      </div>
      <div className={`v3-ump-foot${showEffortSlider ? " has-effort-slider" : ""}`}>
        {showEffortSlider ? (
          <div className="v3-ump-effort-slider-wrap">
            <EffortSliderControl
              compact
              allowReselect={pane === "api-models" ? !isViewingActiveHttpModel || !currentPaneRawEffort : !isViewingActiveHarness || !currentPaneRawEffort}
              levels={effortLevels}
              currentLevel={effectiveEffortValue}
              stopTestIdPrefix="ump-effort"
              onSelect={handleEffortSelect}
            />
          </div>
        ) : (
          <span className="v3-ump-foot-hint" data-testid="ump-effort-unsupported-hint">
            {pane === "api-models"
              ? onSelectHttpEffort && activeHttpModel && effortLevels.length === 0
                ? "当前模型不支持调节思考强度"
                : effortLevels.length === 1
                  ? `思考强度固定：${formatEffortLabel(effortLevels[0], true)}`
                  : "按顺序自动故障切换"
              : pane === "live-sessions"
                ? "直接转发到选定终端会话"
                : !isViewingActiveHarness && activePaneHarness?.supportsEffort !== false && effortLevels.length > 0
                  ? `点选上方模型切至 ${activePaneHarness?.shortLabel || activePaneHarnessId || "该智能体"} 后调节思考强度`
                  : effortLevels.length === 1
                    ? `思考强度固定：${formatEffortLabel(effortLevels[0], true)}`
                    : "当前模型不支持调节思考强度"}
          </span>
        )}

        {showEffortSlider ? (
          <button
            type="button"
            className={`asst-effort-default-btn${!currentPaneRawEffort ? " is-active" : ""}`}
            data-testid="ump-default-thinking-btn"
            title={currentPaneRawEffort ? "清除固定思考强度，恢复模型默认" : "当前跟随模型默认思考强度"}
            onClick={() => handleEffortSelect("")}
          >
            默认
          </button>
        ) : null}
        {!embedded && onOpenSettings ? (
          <button type="button" className="v3-ump-settings-btn" title="打开助理设置" onClick={onOpenSettings}>
            <SlidersHorizontal size={12.5} />
            <span>设置</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
