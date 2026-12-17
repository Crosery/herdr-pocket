import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  COMMON_ACP_HARNESS_CATALOG,
  formatAcpHarnessLabel,
  type AcpFallbackCandidate,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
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
  fetchAcpModels,
  saveAssistantConfig,
} from "../lib/assistant";
import { liveStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { ModelsSection } from "../views/settings/ModelsSection";
import { VendorIcon } from "./MascotAndVendor";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketCheckbox,
  PocketInput,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "./PocketUI";

const EFFORT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "使用默认值" },
  { value: "low", label: "低（快速响应）" },
  { value: "medium", label: "中（均衡）" },
  { value: "high", label: "高（深度推理）" },
  { value: "xhigh", label: "超高（极深推理）" },
];

export interface MergedAcpHarnessOption {
  id: string;
  label: string;
  shortLabel: string;
  tagline: string;
  featured: boolean;
  probed: boolean;
  available: boolean;
  version?: string;
}

export function mergeAcpHarnessCatalog(harnesses: readonly AcpHarnessInfoView[]): MergedAcpHarnessOption[] {
  const liveById = new Map(harnesses.map((h) => [h.id, h]));
  const hasLive = harnesses.length > 0;
  const merged: MergedAcpHarnessOption[] = COMMON_ACP_HARNESS_CATALOG.map((meta) => {
    const live = liveById.get(meta.id);
    return {
      id: meta.id,
      label: live?.label || meta.label,
      shortLabel: meta.shortLabel,
      tagline: meta.tagline,
      featured: Boolean(meta.featured),
      probed: hasLive && Boolean(live),
      available: Boolean(live?.available),
      version: live?.version,
    };
  });
  for (const live of harnesses) {
    if (!merged.some((m) => m.id === live.id)) {
      merged.push({
        id: live.id,
        label: live.label || live.id,
        shortLabel: live.label || live.id,
        tagline: live.command,
        featured: false,
        probed: true,
        available: live.available,
        version: live.version,
      });
    }
  }
  return merged.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    return 0;
  });
}

function QuickCheckRow({
  checked,
  onCheckedChange,
  label,
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <div
      className="v3-asst-check-row"
      role="button"
      tabIndex={0}
      onClick={() => onCheckedChange(!checked)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onCheckedChange(!checked);
        }
      }}
    >
      <PocketCheckbox checked={checked} onCheckedChange={onCheckedChange} ariaLabel={label} />
      <div className="v3-asst-check-body">
        <strong>{label}</strong>
      </div>
    </div>
  );
}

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

  const { primaryList, extraCount } = useMemo(() => {
    if (showMore) {
      return { primaryList: items, extraCount: 0 };
    }
    if (hasReadyScan) {
      const visible = items.filter((i) => i.available || i.id === value);
      return { primaryList: visible, extraCount: Math.max(0, items.length - visible.length) };
    }
    const visible = items.filter((i) => i.featured || i.id === value);
    return { primaryList: visible, extraCount: Math.max(0, items.length - visible.length) };
  }, [hasReadyScan, items, showMore, value]);

  return (
    <div className="v3-acp-picker-wrap" data-testid={testId}>
      <div className="v3-acp-harness-grid" role="radiogroup" aria-label="选择电脑上的助手">
        {primaryList.map((item) => {
          const selected = value === item.id;
          const dimmed = item.probed && !item.available && !selected;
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
              <div className="v3-acp-card-top">
                <span className="v3-acp-card-ic">
                  <VendorIcon harness={item.id} isShell={false} size={17} />
                </span>
                <span className="v3-acp-card-title truncate">{item.label}</span>
                {selected ? (
                  <span className="v3-acp-card-check" aria-hidden="true">
                    <Check size={12} />
                  </span>
                ) : null}
              </div>
              <div className="v3-acp-card-meta">
                {item.available ? (
                  <span className="v3-acp-status-pill is-ready">
                    <span className="v3-acp-dot" aria-hidden="true" />
                    <span>{item.version ? `已就绪 · ${item.version}` : "已就绪"}</span>
                  </span>
                ) : item.probed ? (
                  <span className="v3-acp-status-pill is-missing">未安装</span>
                ) : (
                  <span className="v3-acp-tagline truncate">{loading ? "正在扫描…" : item.tagline}</span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {extraCount > 0 || showMore ? (
        <button
          type="button"
          className="v3-acp-more-toggle"
          onClick={() => setShowMore((v) => !v)}
        >
          {showMore ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>
            {showMore
              ? hasReadyScan
                ? "仅显示已就绪的助手"
                : "收起更多助手"
              : hasReadyScan
                ? `查看其余 ${extraCount} 款未安装的助手`
                : `展开其余 ${extraCount} 款支持的助手`}
          </span>
        </button>
      ) : null}
    </div>
  );
}

export function AssistantReplyEnginePanel({
  onOpenModelsTab,
}: {
  onOpenModelsTab?: () => void;
}) {
  const toast = useToast();
  const cfg = assistantConfigStore.use((s) => s.config);
  const devicesMap = liveStore.use((s) => s.devices);

  const [mode, setMode] = useState<AssistantExecutionMode>("acp");
  const [acp, setAcp] = useState<AssistantAcpConfig>({
    harness: "omp",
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
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [loadingHarnesses, setLoadingHarnesses] = useState(false);
  const [acpModels, setAcpModels] = useState<AcpModelOptionView[]>([]);
  const [loadingAcpModels, setLoadingAcpModels] = useState(false);
  const [savingEngine, setSavingEngine] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [fbHarness, setFbHarness] = useState("claude");
  const [fbModel, setFbModel] = useState("");

  useEffect(() => {
    if (!cfg) return;
    setMode(cfg.executionMode ?? "model");
    setAcp({
      harness: cfg.acp?.harness || "omp",
      deviceId: cfg.acp?.deviceId,
      model: cfg.acp?.model,
      effort: cfg.acp?.effort,
      fallbacks: [...(cfg.acp?.fallbacks ?? [])],
      fallbackToModel: cfg.acp?.fallbackToModel !== false,
      permissionMode: cfg.acp?.permissionMode === "ask" ? "ask" : "auto",
    });
    setSubCfg({
      enabled: cfg.subAssistant?.enabled !== false,
      model: cfg.subAssistant?.model ?? null,
      autoMemory: cfg.subAssistant?.autoMemory !== false,
      autoCalendar: cfg.subAssistant?.autoCalendar !== false,
      autoWake: cfg.subAssistant?.autoWake !== false,
      debounceMs: cfg.subAssistant?.debounceMs,
    });
  }, [cfg]);

  const onlineHosts = useMemo(
    () => Object.values(devicesMap).filter((d): d is Device => d.kind === "host" && d.online),
    [devicesMap],
  );

  const harnessRequest = useRef(0);
  const modelRequest = useRef(0);

  const loadHarnesses = useCallback(
    async (refresh = false) => {
      const request = ++harnessRequest.current;
      setLoadingHarnesses(true);
      try {
        const res = await fetchAcpHarnesses(acp.deviceId, refresh);
        if (request !== harnessRequest.current) return;
        setHarnesses(res.harnesses);
        if (refresh) {
          const readyCount = res.harnesses.filter((h) => h.available).length;
          toast(readyCount > 0 ? `已检测到 ${readyCount} 款可用助手` : "暂未检测到已安装的本地助手");
        }
      } finally {
        if (request === harnessRequest.current) setLoadingHarnesses(false);
      }
    },
    [acp.deviceId, toast],
  );

  const loadModelsForHarness = useCallback(
    async (refresh = false) => {
      const request = ++modelRequest.current;
      setLoadingAcpModels(true);
      try {
        const res = await fetchAcpModels(acp.harness, acp.deviceId, refresh);
        if (request !== modelRequest.current) return;
        setAcpModels(res.models);
        if (refresh) toast(res.models.length ? "已更新模型列表" : "该助手未返回模型目录，可直接留空或手填");
      } finally {
        if (request === modelRequest.current) setLoadingAcpModels(false);
      }
    },
    [acp.deviceId, acp.harness, toast],
  );

  useEffect(() => {
    if (mode !== "acp") return;
    void loadHarnesses();
    return () => {
      harnessRequest.current++;
    };
  }, [mode, loadHarnesses]);

  useEffect(() => {
    if (mode !== "acp") return;
    setAcpModels([]);
    void loadModelsForHarness();
    return () => {
      modelRequest.current++;
    };
  }, [mode, loadModelsForHarness]);

  const harnessSelectOptions = useMemo(() => {
    const merged = mergeAcpHarnessCatalog(harnesses);
    return merged.map((h) => ({
      value: h.id,
      label: h.label,
      badge: h.available ? "已就绪" : h.probed ? "未安装" : undefined,
    }));
  }, [harnesses]);

  const subModelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [{ value: "", label: "跟随当前主回复方式" }];
    for (const m of cfg?.models ?? []) {
      opts.push({ value: `${m.provider}::${m.model}`, label: `${m.provider} / ${m.model}` });
    }
    return opts;
  }, [cfg?.models]);

  const saveDualModeAndSub = async () => {
    if (!cfg || savingEngine) return;
    setSavingEngine(true);
    try {
      const saved = await saveAssistantConfig({
        rev: cfg.rev,
        executionMode: mode,
        acp,
        subAssistant: subCfg,
      });
      if (
        saved.executionMode !== mode ||
        saved.subAssistant?.enabled !== subCfg.enabled ||
        (mode === "acp" && saved.acp?.harness !== acp.harness)
      ) {
        toast("暂时无法确认回复偏好，请更新服务后重试", true);
        return;
      }
      toast("已保存回复偏好");
    } catch (e) {
      toast(assistantActionError(e, "保存失败"), true);
    } finally {
      setSavingEngine(false);
    }
  };

  const addFallbackCandidate = () => {
    const m = fbModel.trim();
    const h = fbHarness.trim();
    if (!h && !m) return;
    const next: AcpFallbackCandidate = {
      ...(h ? { harness: h } : {}),
      ...(m ? { model: m } : {}),
    };
    setAcp((prev) => ({ ...prev, fallbacks: [...(prev.fallbacks ?? []), next] }));
    setFbModel("");
  };

  const primaryHttpModel = cfg?.models?.[0] ?? null;

  return (
    <PocketCard>
      <div className="stack" style={{ gap: 14 }}>
        <div className="v3-asst-mode-cards">
          <button
            type="button"
            data-testid="assistant-mode-acp-btn"
            aria-pressed={mode === "acp"}
            className={`v3-asst-mode-card${mode === "acp" ? " is-active" : ""}`}
            onClick={() => setMode("acp")}
          >
            <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
              <strong>用电脑上的助手</strong>
              <PocketBadge tone="mint">免填密钥</PocketBadge>
            </div>
            <span>直接复用电脑里已登录的编程助手回复与办事。</span>
          </button>
          <button
            type="button"
            data-testid="assistant-mode-model-btn"
            aria-pressed={mode === "model"}
            className={`v3-asst-mode-card${mode === "model" ? " is-active" : ""}`}
            onClick={() => setMode("model")}
          >
            <strong>直接用模型</strong>
            <span>通过已添加的接口服务商调用模型，电脑离线也能聊。</span>
          </button>
        </div>

        {mode === "acp" ? (
          <div className="stack" style={{ gap: 12 }}>
            <div className="stack" style={{ gap: 5 }}>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <label className="faint">运行在哪台电脑</label>
                <button
                  type="button"
                  className="v3-asst-text-link"
                  onClick={() => void loadHarnesses(true)}
                >
                  <RefreshCw size={11} />
                  <span>{loadingHarnesses ? "扫描中…" : "重新扫描助手"}</span>
                </button>
              </div>
              <PocketSelect
                ariaLabel="使用哪台电脑"
                value={acp.deviceId || ""}
                onValueChange={(v) => setAcp((prev) => ({ ...prev, deviceId: v || undefined }))}
                options={[
                  { value: "", label: "自动选择第一台在线电脑" },
                  ...onlineHosts.map((h) => ({ value: h.id, label: h.name })),
                ]}
              />
            </div>

            <div className="stack" style={{ gap: 6 }}>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <label className="faint">选择首选助手（点击即选）</label>
                <span className="faint" style={{ fontSize: 11.5 }}>
                  当前：{formatAcpHarnessLabel(acp.harness)}
                </span>
              </div>
              <AcpHarnessGridPicker
                value={acp.harness}
                onChange={(nextHarness) => setAcp((prev) => ({ ...prev, harness: nextHarness, model: undefined }))}
                harnesses={harnesses}
                loading={loadingHarnesses}
                testId="drawer-acp-harness-grid"
              />
            </div>

            <div className="stack" style={{ gap: 5 }}>
              <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <label className="faint">指定模型（可选，留空跟随助手默认）</label>
                <button
                  type="button"
                  className="v3-asst-text-link"
                  onClick={() => void loadModelsForHarness(true)}
                >
                  {loadingAcpModels ? "拉取中…" : "刷新模型"}
                </button>
              </div>
              <PocketInput
                mono
                value={acp.model ?? ""}
                onChange={(e) => setAcp((prev) => ({ ...prev, model: e.target.value || undefined }))}
                placeholder="留空即用该助手自带的默认模型"
              />
              {acpModels.length > 0 ? (
                <div className="row" style={{ gap: 5, flexWrap: "wrap", marginTop: 2 }}>
                  {acpModels.slice(0, 8).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`v3-asst-model-chip${acp.model === m.id ? " is-active" : ""}`}
                      onClick={() => setAcp((prev) => ({ ...prev, model: prev.model === m.id ? undefined : m.id }))}
                    >
                      {m.label || m.id}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="v3-acp-adv-box">
              <button
                type="button"
                className="v3-acp-adv-trigger"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>高级选项（思考深度、授权与备用顺序）</span>
              </button>
              {advancedOpen ? (
                <div className="stack" style={{ gap: 10, paddingTop: 10 }}>
                  <div className="stack" style={{ gap: 5 }}>
                    <label className="faint">思考深度</label>
                    <PocketSelect
                      ariaLabel="思考深度"
                      value={acp.effort ?? ""}
                      onValueChange={(v) => setAcp((prev) => ({ ...prev, effort: v || undefined }))}
                      options={[...EFFORT_OPTIONS]}
                    />
                  </div>
                  <div className="stack" style={{ gap: 5 }}>
                    <label className="faint">何时询问我</label>
                    <PocketSelect
                      ariaLabel="何时询问我"
                      value={acp.permissionMode ?? "auto"}
                      onValueChange={(v) =>
                        setAcp((prev) => ({ ...prev, permissionMode: v === "ask" ? "ask" : "auto" }))
                      }
                      options={[
                        { value: "auto", label: "安全工具自动放行" },
                        { value: "ask", label: "敏感操作前询问" },
                      ]}
                    />
                  </div>
                  <div className="stack" style={{ gap: 6 }}>
                    <label className="faint">备用助手顺序（忙碌或超时时自动切换）</label>
                    {(acp.fallbacks ?? []).map((fb, idx) => (
                      <div key={`${fb.harness ?? ""}-${fb.model ?? ""}-${idx}`} className="v3-asst-fallback-row">
                        <span className="mono">{idx + 1}.</span>
                        <PocketBadge tone="neutral">{formatAcpHarnessLabel(fb.harness || acp.harness)}</PocketBadge>
                        <span className="mono truncate">{fb.model || "默认模型"}</span>
                        <button
                          type="button"
                          className="v3-asst-icon-del"
                          aria-label={`移除第 ${idx + 1} 个备选项`}
                          onClick={() =>
                            setAcp((prev) => ({
                              ...prev,
                              fallbacks: (prev.fallbacks ?? []).filter((_, i) => i !== idx),
                            }))
                          }
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))}
                    <div className="stack" style={{ gap: 6 }}>
                      <PocketSelect
                        ariaLabel="备用助手"
                        value={fbHarness}
                        onValueChange={setFbHarness}
                        options={harnessSelectOptions}
                      />
                      <div className="row" style={{ gap: 8 }}>
                        <PocketInput
                          mono
                          value={fbModel}
                          onChange={(e) => setFbModel(e.target.value)}
                          placeholder="备用模型（可留空）"
                        />
                        <PocketButton size="sm" variant="soft" onClick={addFallbackCandidate}>
                          <Plus size={12} />
                          <span>添加备用</span>
                        </PocketButton>
                      </div>
                    </div>
                  </div>
                  <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
                    <div>
                      <strong>电脑离线时改用已添加的模型</strong>
                      <div className="faint" style={{ fontSize: 12 }}>
                        电脑不在线时自动换用服务商模型继续对话。
                      </div>
                    </div>
                    <PocketSwitch
                      checked={acp.fallbackToModel !== false}
                      label="电脑离线时改用已添加的模型"
                      onCheckedChange={(v) => setAcp((prev) => ({ ...prev, fallbackToModel: v }))}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="v3-drawer-engine-summary">
            <div className="v3-drawer-engine-info">
              <Cpu size={15} />
              <div>
                <strong>
                  {primaryHttpModel ? `${primaryHttpModel.provider} / ${primaryHttpModel.model}` : "尚未启用模型"}
                </strong>
                <div className="faint">
                  {cfg?.models?.length
                    ? `共启用 ${cfg.models.length} 个模型按顺序备用`
                    : "可在模型页挑选已接入的模型，或打开完整设置添加密钥"}
                </div>
              </div>
            </div>
            {onOpenModelsTab ? (
              <PocketButton size="sm" variant="soft" onClick={onOpenModelsTab}>
                <span>选择模型</span>
              </PocketButton>
            ) : null}
          </div>
        )}

        <div className="v3-asst-divider" />

        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="v3-asst-card-title">
              <Layers size={15} />
              <strong>整理与提醒</strong>
            </div>
            <PocketSwitch
              checked={subCfg.enabled}
              label="在后台自动整理"
              onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, enabled: v }))}
            />
          </div>
          {subCfg.enabled ? (
            <div className="stack" style={{ gap: 8 }}>
              <div className="stack" style={{ gap: 4 }}>
                <label className="faint">用哪个模型整理？</label>
                <PocketSelect
                  ariaLabel="整理用的模型"
                  value={subCfg.model ? `${subCfg.model.provider}::${subCfg.model.model}` : ""}
                  onValueChange={(v) => {
                    if (!v) {
                      setSubCfg((prev) => ({ ...prev, model: null }));
                      return;
                    }
                    const [provider, ...rest] = v.split("::");
                    const model = rest.join("::");
                    setSubCfg((prev) => ({ ...prev, model: provider && model ? { provider, model } : null }));
                  }}
                  options={subModelOptions}
                />
              </div>
              <div className="v3-asst-sub-toggles">
                <QuickCheckRow
                  checked={subCfg.autoMemory}
                  onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoMemory: v }))}
                  label="整理记忆，保留置顶内容"
                />
                <QuickCheckRow
                  checked={subCfg.autoCalendar}
                  onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoCalendar: v }))}
                  label="勾掉已完成的日程，记下新安排"
                />
                <QuickCheckRow
                  checked={subCfg.autoWake}
                  onCheckedChange={(v) => setSubCfg((prev) => ({ ...prev, autoWake: v }))}
                  label="有重要消息时提醒我，避免重复打扰"
                />
              </div>
            </div>
          ) : null}
        </div>

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <PocketButton
            variant="primary"
            size="sm"
            disabled={savingEngine || !cfg}
            data-testid="assistant-save-engine-btn"
            onClick={() => void saveDualModeAndSub()}
          >
            <ShieldCheck size={13} />
            <span>{savingEngine ? "保存中…" : "保存回复偏好"}</span>
          </PocketButton>
        </div>
      </div>
    </PocketCard>
  );
}

/**
 * Breathable single-column Models quick sheet dedicated to the 500px right-side drawer.
 * Shows active reply engine state, full-width readable priority model list (zero 2-column truncation),
 * compact provider health pills, and a 1-click handoff to full-window Settings for heavy provider/key CRUD.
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
  const isAcp = cfg.executionMode === "acp";
  const activeHarness = cfg.acp?.harness || "omp";
  const readyProviders = cfg.providers.filter((p) => p.key.set || p.protocol === "ollama");

  const handleUseHttpModelsNow = async () => {
    if (switchingMode) return;
    setSwitchingMode(true);
    try {
      await saveAssistantConfig({ rev: cfg.rev, executionMode: "model" });
      toast("已切换为直接用下方模型回复");
    } catch (e) {
      toast(assistantActionError(e, "切换失败"), true);
    } finally {
      setSwitchingMode(false);
    }
  };

  return (
    <div className="stack" style={{ gap: 12 }} data-testid="assistant-drawer-models-quick">
      <div className="v3-drawer-engine-summary">
        <div className="v3-drawer-engine-info">
          {isAcp ? (
            <VendorIcon harness={activeHarness} isShell={false} size={17} />
          ) : (
            <Cpu size={16} />
          )}
          <div>
            <strong>
              {isAcp
                ? `当前由电脑上的 ${formatAcpHarnessLabel(activeHarness)} 回复`
                : cfg.models[0]
                  ? `当前首选模型：${cfg.models[0].model}`
                  : "当前尚未选择主模型"}
            </strong>
            <div className="faint">
              {isAcp
                ? "下方模型作为离线备用；你也可以一键切换为直接用模型。"
                : "也可以免填密钥，直接改用电脑上已安装的编程助手。"}
            </div>
          </div>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
          {isAcp ? (
            <>
              <PocketButton size="sm" variant="ghost" onClick={onSwitchToReplyTab}>
                <span>换助手</span>
              </PocketButton>
              {cfg.models.length > 0 ? (
                <PocketButton
                  size="sm"
                  variant="soft"
                  disabled={switchingMode}
                  onClick={() => void handleUseHttpModelsNow()}
                >
                  <span>改用模型</span>
                </PocketButton>
              ) : null}
            </>
          ) : (
            <PocketButton size="sm" variant="soft" onClick={onSwitchToReplyTab}>
              <span>改用电脑助手</span>
            </PocketButton>
          )}
        </div>
      </div>

      <ModelsSection cfg={cfg} />

      <PocketCard soft>
        <div className="stack" style={{ gap: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
            <div className="row" style={{ gap: 6, alignItems: "center" }}>
              <KeyRound size={14} />
              <strong>已接入服务商 · {cfg.providers.length}</strong>
            </div>
            <span className="faint" style={{ fontSize: 12 }}>
              {readyProviders.length} 个密钥就绪
            </span>
          </div>

          {cfg.providers.length > 0 ? (
            <div className="v3-drawer-provider-pills">
              {cfg.providers.map((p) => {
                const usedCount = cfg.models.filter((m) => m.provider === p.id).length;
                const ready = p.key.set || p.protocol === "ollama";
                return (
                  <div key={p.id} className="v3-drawer-provider-row">
                    <div className="row" style={{ gap: 6, minWidth: 0 }}>
                      <strong className="truncate">{p.label || p.id}</strong>
                      <PocketBadge tone={ready ? "mint" : "neutral"}>
                        {ready ? "密钥就绪" : "未填密钥"}
                      </PocketBadge>
                    </div>
                    <span className="faint mono" style={{ fontSize: 11.5 }}>
                      {usedCount > 0 ? `在用 ${usedCount}` : "未启用"}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="faint" style={{ fontSize: 12.5 }}>
              还没有添加接口服务商。如需填写接口地址与密钥，请在完整设置窗口中操作。
            </div>
          )}

          <div className="row" style={{ justifyContent: "flex-end" }}>
            <PocketButton
              size="sm"
              variant="soft"
              data-testid="drawer-open-full-models-btn"
              onClick={() => openSettingsFrame("assistant", "models")}
            >
              <ExternalLink size={12.5} />
              <span>管理服务商地址与密钥</span>
            </PocketButton>
          </div>
        </div>
      </PocketCard>
    </div>
  );
}
