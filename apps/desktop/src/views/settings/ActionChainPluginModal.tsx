import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Gauge,
  KeyRound,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wifi,
  XCircle,
  Zap,
} from "lucide-react";
import {
  ACTION_CHAIN_DESKTOP_BENCHMARK,
  ACTION_CHAIN_QUICK_PRESETS,
  actionChainBenchmarkMetrics,
  actionChainDraftFromBackend,
  actionChainProviderOptionsFor,
  resolveActionChainPluginState,
  validateActionChainBackendDraft,
  type ActionChainDiscoveredModel,
  type ActionChainDiscoverResult,
  type ActionChainProbeResult,
  type ActionChainQuickPreset,
  type DecisionBackendConfig,
} from "@herdr-pocket/protocol";
import {
  PocketBadge,
  PocketButton,
  PocketCard,
  PocketInput,
  PocketModal,
  PocketSelect,
  PocketSwitch,
  useToast,
} from "../../components/PocketUI";
import { assetUrl } from "../../lib/bridge";
import { CAPABILITY_PLUGIN_AVATAR_ASSETS } from "../../lib/extensions";
import {
  runActionChainLiveSelfTest,
  type ActionChainSelfTestReport,
} from "../../lib/actionChainSelfTest";

export interface ActionChainSaveBackendOpts {
  apiKey?: string | null;
  enable?: boolean;
}

export interface ActionChainPluginModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When true (default inside SettingsFrame / PluginsPane), renders inline with zero nested modal card. */
  inline?: boolean;
  installed: boolean;
  enabled: boolean;
  busy: boolean;
  savedBackend: DecisionBackendConfig | null | undefined;
  hasApiKey?: boolean;
  keyPreview?: string;
  onInstall: () => Promise<void>;
  onToggleEnabled: (next: boolean) => Promise<void>;
  onUninstall: () => Promise<void>;
  onSaveBackend: (backend: DecisionBackendConfig, opts?: ActionChainSaveBackendOpts) => Promise<void>;
  onDiscoverModels?: () => Promise<ActionChainDiscoverResult>;
  onProbeBackend?: (backend: DecisionBackendConfig, apiKey?: string) => Promise<ActionChainProbeResult>;
}

const ACTION_CHAIN_HUMAN_SUBTITLE =
  "结合屏幕识别快速执行桌面多步操作，移动鼠标即可随时接管。";

export function ActionChainPluginPanel({
  installed,
  enabled,
  busy,
  savedBackend,
  hasApiKey = false,
  keyPreview,
  onInstall,
  onToggleEnabled,
  onUninstall,
  onSaveBackend,
  onDiscoverModels,
  onProbeBackend,
}: Omit<ActionChainPluginModalProps, "open" | "onOpenChange" | "inline">) {
  const toast = useToast();
  const initialDraft = useMemo(() => actionChainDraftFromBackend(savedBackend), [savedBackend]);
  const [provider, setProvider] = useState(initialDraft.provider);
  const [model, setModel] = useState(initialDraft.model);
  const [baseUrl, setBaseUrl] = useState(initialDraft.baseUrl);
  const [apiKeyEnv, setApiKeyEnv] = useState(initialDraft.apiKeyEnv);
  const [localAuthSource, setLocalAuthSource] = useState<string | undefined>(initialDraft.localAuthSource);
  const [bypassProxy, setBypassProxy] = useState<boolean | undefined>(initialDraft.bypassProxy);
  const [supportsImages, setSupportsImages] = useState<boolean | undefined>(initialDraft.supportsImages);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [discovered, setDiscovered] = useState<ActionChainDiscoverResult | null>(null);
  const [quickBusyId, setQuickBusyId] = useState<string | null>(null);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState<ActionChainProbeResult | null>(null);
  const [selfTestBusy, setSelfTestBusy] = useState(false);
  const [selfTestReport, setSelfTestReport] = useState<ActionChainSelfTestReport | null>(null);

  useEffect(() => {
    setProvider(initialDraft.provider);
    setModel(initialDraft.model);
    setBaseUrl(initialDraft.baseUrl);
    setApiKeyEnv(initialDraft.apiKeyEnv);
    setLocalAuthSource(initialDraft.localAuthSource);
    setBypassProxy(initialDraft.bypassProxy);
    setSupportsImages(initialDraft.supportsImages);
    setValidationError(null);
  }, [initialDraft]);

  const runDiscover = useCallback(async () => {
    if (!onDiscoverModels) return;
    setDiscoverBusy(true);
    try {
      const res = await onDiscoverModels();
      setDiscovered(res);
    } catch {
      // Discovery failure falls back cleanly to static quick presets.
    } finally {
      setDiscoverBusy(false);
    }
  }, [onDiscoverModels]);

  useEffect(() => {
    void runDiscover();
  }, [runDiscover]);

  const pluginState = useMemo(
    () =>
      resolveActionChainPluginState({
        localInstalled: installed,
        enabled: installed && enabled,
        backend: savedBackend ?? null,
      }),
    [enabled, installed, savedBackend],
  );

  const providerOptions = useMemo(
    () => actionChainProviderOptionsFor(savedBackend?.provider),
    [savedBackend?.provider],
  );
  const metrics = useMemo(() => actionChainBenchmarkMetrics(), []);

  const quickItems = useMemo(() => {
    const list: Array<{
      id: string;
      label: string;
      badge: string;
      note: string;
      ready: boolean;
      provider: Exclude<DecisionBackendConfig["provider"], "mock">;
      model: string;
      baseUrl: string;
      apiKeyEnv: string;
      localAuthSource?: string;
      bypassProxy?: boolean;
      supportsImages?: boolean;
    }> = [];
    const seen = new Set<string>();

    for (const dm of discovered?.models ?? []) {
      const key = `${dm.provider}|${dm.model.toLowerCase()}|${(dm.baseUrl ?? "").toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: dm.id,
        label: dm.label,
        badge: dm.sourceLabel,
        note: dm.authHint,
        ready: dm.ready,
        provider: dm.provider,
        model: dm.model,
        baseUrl: dm.baseUrl ?? "",
        apiKeyEnv: dm.apiKeyEnv ?? "",
        localAuthSource: dm.localAuthSource,
        bypassProxy: dm.bypassProxy,
        supportsImages: dm.supportsImages,
      });
    }

    for (const preset of ACTION_CHAIN_QUICK_PRESETS as readonly ActionChainQuickPreset[]) {
      const key = `${preset.provider}|${preset.model.toLowerCase()}|${preset.baseUrl.toLowerCase()}`;
      if (preset.provider === "gemini_decisions" && list.some((x) => x.provider === "gemini_decisions")) {
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: preset.id,
        label: preset.label,
        badge: preset.badge,
        note: preset.note,
        ready: false,
        provider: preset.provider,
        model: preset.model,
        baseUrl: preset.baseUrl,
        apiKeyEnv: preset.apiKeyEnv,
        bypassProxy: preset.bypassProxy,
        supportsImages: preset.supportsImages,
      });
    }
    return list;
  }, [discovered]);

  const isSameBackend = useCallback(
    (item: { provider: string; model: string; baseUrl: string }) => {
      if (!savedBackend) return false;
      return (
        savedBackend.provider === item.provider &&
        (savedBackend.model ?? "") === item.model &&
        (savedBackend.baseUrl ?? "") === item.baseUrl
      );
    },
    [savedBackend],
  );

  const handleApplyQuickItem = useCallback(
    async (item: (typeof quickItems)[number]) => {
      setProvider(item.provider);
      setModel(item.model);
      setBaseUrl(item.baseUrl);
      setApiKeyEnv(item.apiKeyEnv);
      setLocalAuthSource(item.localAuthSource);
      setBypassProxy(item.bypassProxy);
      setSupportsImages(item.supportsImages);
      setValidationError(null);
      setProbeResult(null);

      // Gateway template without a URL yet just prefills the form so user can enter URL & Key.
      if (item.provider !== "gemini_decisions" && !item.baseUrl.trim()) {
        toast(`已切换至「${item.label}」模板，请填写服务地址与密钥后保存`);
        return;
      }

      const validated = validateActionChainBackendDraft(
        {
          provider: item.provider,
          model: item.model,
          baseUrl: item.baseUrl,
          apiKeyEnv: item.apiKeyEnv,
          localAuthSource: item.localAuthSource,
          bypassProxy: item.bypassProxy,
          supportsImages: item.supportsImages,
        },
        savedBackend,
      );
      if (!validated.ok) {
        setValidationError(validated.message);
        toast(validated.message, true);
        return;
      }

      setQuickBusyId(item.id);
      try {
        await onSaveBackend(validated.backend, { enable: true });
        if (onProbeBackend) {
          setProbeBusy(true);
          try {
            const res = await onProbeBackend(validated.backend, apiKeyDraft.trim() || undefined);
            setProbeResult(res);
            toast(
              res.ok
                ? `已接入「${item.label}」并连通（${res.latencyMs}ms）`
                : `已保存「${item.label}」，连通提示：${res.error || "待检查密钥或网络"}`,
              !res.ok,
            );
          } finally {
            setProbeBusy(false);
          }
        }
      } catch (err) {
        const msg = (err as Error).message || "快速接入失败";
        setValidationError(msg);
        toast(msg, true);
      } finally {
        setQuickBusyId(null);
      }
    },
    [apiKeyDraft, onProbeBackend, onSaveBackend, savedBackend, toast],
  );

  const handleSaveBackend = useCallback(async () => {
    const validated = validateActionChainBackendDraft(
      {
        provider,
        model,
        baseUrl,
        apiKeyEnv,
        localAuthSource,
        bypassProxy,
        supportsImages,
      },
      savedBackend,
    );
    if (!validated.ok) {
      setValidationError(validated.message);
      toast(validated.message, true);
      return;
    }
    const cleanKey = apiKeyDraft.trim();
    setValidationError(null);
    setSaving(true);
    try {
      await onSaveBackend(validated.backend, cleanKey ? { apiKey: cleanKey } : undefined);
      if (cleanKey) setApiKeyDraft("");
    } catch (err) {
      const msg = (err as Error).message || "保存模型参数失败";
      setValidationError(msg);
      toast(msg, true);
    } finally {
      setSaving(false);
    }
  }, [
    apiKeyDraft,
    apiKeyEnv,
    baseUrl,
    bypassProxy,
    localAuthSource,
    model,
    onSaveBackend,
    provider,
    savedBackend,
    supportsImages,
    toast,
  ]);

  const handleClearApiKey = useCallback(async () => {
    const validated = validateActionChainBackendDraft(
      { provider, model, baseUrl, apiKeyEnv, localAuthSource, bypassProxy, supportsImages },
      savedBackend,
    );
    if (!validated.ok) return;
    setSaving(true);
    try {
      await onSaveBackend(validated.backend, { apiKey: null });
      setApiKeyDraft("");
      toast("已清除云端加密同步的 API Key");
    } catch (err) {
      toast((err as Error).message || "清除密钥失败", true);
    } finally {
      setSaving(false);
    }
  }, [apiKeyEnv, baseUrl, bypassProxy, localAuthSource, model, onSaveBackend, provider, savedBackend, supportsImages, toast]);

  const handleProbeBackend = useCallback(async () => {
    if (!onProbeBackend) return;
    const validated = validateActionChainBackendDraft(
      { provider, model, baseUrl, apiKeyEnv, localAuthSource, bypassProxy, supportsImages },
      savedBackend,
    );
    if (!validated.ok) {
      setValidationError(validated.message);
      toast(validated.message, true);
      return;
    }
    setValidationError(null);
    setProbeBusy(true);
    try {
      const res = await onProbeBackend(validated.backend, apiKeyDraft.trim() || undefined);
      setProbeResult(res);
      toast(
        res.ok
          ? `决策模型连通成功（${res.latencyMs}ms）`
          : res.error || "连通测试未通过",
        !res.ok,
      );
    } catch (err) {
      const msg = (err as Error).message || "连通测试失败";
      setProbeResult({ ok: false, latencyMs: 0, provider: validated.backend.provider, error: msg });
      toast(msg, true);
    } finally {
      setProbeBusy(false);
    }
  }, [
    apiKeyDraft,
    apiKeyEnv,
    baseUrl,
    bypassProxy,
    localAuthSource,
    model,
    onProbeBackend,
    provider,
    savedBackend,
    supportsImages,
    toast,
  ]);

  const handleRunSelfTest = useCallback(async () => {
    setSelfTestBusy(true);
    try {
      const report = await runActionChainLiveSelfTest(
        { provider, model, baseUrl, apiKeyEnv },
        savedBackend,
      );
      setSelfTestReport(report);
      const hasFail = report.items.some((it) => it.tone === "fail");
      const passCount = report.items.filter((it) => it.tone === "pass").length;
      toast(
        hasFail
          ? "桌面自检发现参数异常，请按下方提示修正"
          : `桌面自检完成：${passCount}/${report.items.length} 项通过（${report.elapsedMs}ms）`,
        hasFail,
      );
    } catch (err) {
      toast((err as Error).message || "运行桌面自检失败", true);
    } finally {
      setSelfTestBusy(false);
    }
  }, [apiKeyEnv, baseUrl, model, provider, savedBackend, toast]);

  return (
    <div className="ac-modal-body" data-testid="action-chain-plugin-config-modal">
      {/* 1. Plugin lifecycle & toggle */}
      <div className="ac-modal-status-bar">
        <div className="ac-modal-status-copy">
          <span
            className="ac-modal-icon"
            style={{ backgroundColor: "#FFFFFF", overflow: "hidden", padding: 0 }}
            aria-hidden="true"
          >
            <img
              src={assetUrl(CAPABILITY_PLUGIN_AVATAR_ASSETS["action-chain"])}
              alt=""
              width={32}
              height={32}
              style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
            />
          </span>
          <div className="ac-modal-status-text">
            <div className="ac-modal-status-head">
              <span className="ac-modal-title">插件运行状态</span>
              <PocketBadge
                tone={pluginState.status === "enabled" ? "mint" : "neutral"}
                data-testid="action-chain-modal-status-badge"
              >
                {pluginState.label}
              </PocketBadge>
            </div>
            <div className="ac-modal-sub">
              {pluginState.installed
                ? pluginState.enabled
                  ? "已启用，移动鼠标或双击 Esc 可随时接管。"
                  : "已停用，小羊不会调用此功能。"
                : "未安装，安装后可一键接入模型并随时卸载。"}
            </div>
          </div>
        </div>
        <div className="ac-modal-status-actions">
          {pluginState.installed ? (
            <>
              <PocketSwitch
                checked={pluginState.enabled}
                disabled={busy}
                label="启用行动链快决策"
                data-testid="action-chain-modal-switch"
                onCheckedChange={(v) => void onToggleEnabled(v)}
              />
              <PocketButton
                size="sm"
                variant="danger"
                disabled={busy}
                data-testid="action-chain-modal-uninstall-btn"
                onClick={() => void onUninstall()}
              >
                <Trash2 size={12} />
                <span>卸载</span>
              </PocketButton>
            </>
          ) : (
            <PocketButton
              size="sm"
              variant="primary"
              disabled={busy}
              data-testid="action-chain-modal-install-btn"
              onClick={() => void onInstall()}
            >
              <Download size={12} />
              <span>{busy ? "安装中…" : "安装并启用"}</span>
            </PocketButton>
          )}
        </div>
      </div>

      {/* 2. One-click quick connect (OMP / Google Gemini Decision 2 / Relay / Local) */}
      <PocketCard className="ac-modal-card">
        <div className="ac-section-head" data-testid="action-chain-quick-connect">
          <div className="ac-section-title">
            <Sparkles size={14} />
            <span>一键快速接入</span>
            {discovered?.hostName ? (
              <PocketBadge tone="neutral">已扫描 · {discovered.hostName}</PocketBadge>
            ) : null}
          </div>
          {onDiscoverModels ? (
            <PocketButton
              size="sm"
              variant="ghost"
              disabled={discoverBusy}
              data-testid="action-chain-discover-refresh-btn"
              onClick={() => void runDiscover()}
            >
              <RefreshCw size={12} className={discoverBusy ? "pk-spin" : ""} />
              <span>{discoverBusy ? "扫描中…" : "重新扫描"}</span>
            </PocketButton>
          ) : null}
        </div>
        <div className="ac-quick-grid">
          {quickItems.map((item) => {
            const active = isSameBackend(item);
            const itemBusy = quickBusyId === item.id;
            return (
              <div
                key={item.id}
                className={`ac-quick-item${active ? " is-active" : ""}`}
                data-testid={`action-chain-quick-item-${item.id}`}
              >
                <div className="ac-quick-top">
                  <span className="ac-quick-name" title={item.label}>
                    {item.label}
                  </span>
                  <PocketBadge tone={active ? "mint" : item.ready ? "sky" : "neutral"}>
                    {active ? "当前使用" : item.ready ? "已就绪" : item.badge}
                  </PocketBadge>
                </div>
                <div className="ac-quick-meta">{item.note}</div>
                <div className="ac-quick-foot">
                  <span className="faint mono" style={{ fontSize: 11 }}>
                    {item.provider}
                  </span>
                  <PocketButton
                    size="sm"
                    variant={active ? "soft" : "primary"}
                    disabled={busy || saving || itemBusy}
                    data-testid={`action-chain-quick-apply-${item.id}`}
                    onClick={() => void handleApplyQuickItem(item)}
                  >
                    <span>{itemBusy ? "接入中…" : active ? "重新测速" : "一键接入"}</span>
                  </PocketButton>
                </div>
              </div>
            );
          })}
        </div>
      </PocketCard>

      {/* 3. Decision model & protocol settings */}
      <PocketCard className="ac-modal-card">
        <div className="ac-section-head">
          <div className="ac-section-title">
            <SlidersHorizontal size={14} />
            <span>决策模型与协议设置</span>
          </div>
          <PocketBadge tone={savedBackend ? "sky" : "neutral"}>
            {savedBackend ? `已同步 · ${savedBackend.provider}` : "默认参数"}
          </PocketBadge>
        </div>

        <div className="ac-form-grid">
          <div className="ac-field">
            <label className="ac-field-label">决策协议</label>
            <PocketSelect
              size="sm"
              ariaLabel="决策协议"
              value={provider}
              onValueChange={(v) => {
                setProvider(v);
                setValidationError(null);
              }}
              options={providerOptions}
            />
            <span className="ac-field-hint">支持 Gemini Decisions、OpenAI 兼容接口与 SystemOne</span>
          </div>

          <div className="ac-field">
            <label className="ac-field-label" htmlFor="ac-model-input">
              决策模型名称
            </label>
            <PocketInput
              id="ac-model-input"
              data-testid="action-chain-model-input"
              value={model}
              onChange={(e) => {
                setModel(e.target.value);
                setValidationError(null);
              }}
              placeholder="例如 gemini-decision-2 / ui-decision-4b"
              spellCheck={false}
            />
            <span className="ac-field-hint">可选；留空时使用中继或宿主机默认快决策模型</span>
          </div>

          <div className="ac-field">
            <label className="ac-field-label" htmlFor="ac-url-input">
              决策服务地址 URL
            </label>
            <PocketInput
              id="ac-url-input"
              mono
              data-testid="action-chain-url-input"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setValidationError(null);
              }}
              placeholder="https://decision.example.com/v1"
              spellCheck={false}
            />
            <span className="ac-field-hint">仅支持 http:// 或 https://，拒绝内嵌账号密码凭据</span>
          </div>

          <div className="ac-field">
            <label className="ac-field-label" htmlFor="ac-key-env-input">
              凭据环境变量名（可选）
            </label>
            <PocketInput
              id="ac-key-env-input"
              mono
              data-testid="action-chain-key-env-input"
              value={apiKeyEnv}
              onChange={(e) => {
                setApiKeyEnv(e.target.value);
                setValidationError(null);
              }}
              placeholder="例如 GEMINI_API_KEY / DECISION_API_KEY"
              spellCheck={false}
            />
            <span className="ac-field-hint">若使用宿主机环境变量，仅填大写变量名，严禁填入明文密钥</span>
          </div>
        </div>

        <div className="ac-field">
          <label className="ac-field-label" htmlFor="ac-api-key-input">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <KeyRound size={12} />
              <span>API Key（加密同步至云端，可选）</span>
              {hasApiKey ? (
                <PocketBadge tone="mint" data-testid="action-chain-key-saved-badge">
                  已保存 {keyPreview ? `(${keyPreview})` : ""}
                </PocketBadge>
              ) : null}
            </span>
          </label>
          <div className="ac-key-row">
            <PocketInput
              id="ac-api-key-input"
              type="password"
              mono
              autoComplete="off"
              data-testid="action-chain-api-key-input"
              value={apiKeyDraft}
              onChange={(e) => {
                setApiKeyDraft(e.target.value);
                setValidationError(null);
              }}
              placeholder={hasApiKey ? "已加密保存，留空保持不变，输入新值可覆盖" : "直接粘贴 API Key，中继 AES-256-GCM 加密后全端可用"}
              spellCheck={false}
            />
            {hasApiKey ? (
              <PocketButton
                size="sm"
                variant="ghost"
                disabled={saving || busy}
                data-testid="action-chain-clear-key-btn"
                onClick={() => void handleClearApiKey()}
              >
                清除密钥
              </PocketButton>
            ) : null}
          </div>
          <span className="ac-field-hint">
            密钥经中继加密保存，绝不明文回传前端；已在本机 OMP / 环境变量就绪的模型可留空。
          </span>
        </div>

        {validationError ? (
          <div className="ac-error-banner" role="alert" data-testid="action-chain-validation-error">
            <AlertTriangle size={14} />
            <span>{validationError}</span>
          </div>
        ) : null}

        {probeResult ? (
          <div
            className={`ac-probe-banner ${probeResult.ok ? "is-ok" : "is-fail"}`}
            data-testid="action-chain-probe-result"
          >
            {probeResult.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
            <span>
              {probeResult.ok
                ? `连通正常 · ${probeResult.latencyMs}ms${probeResult.model ? ` · ${probeResult.model}` : ""}${probeResult.viaProxy ? " · 经代理" : ""}`
                : probeResult.error || "连通测试失败"}
            </span>
          </div>
        ) : null}

        <div className="ac-card-foot">
          <span className="ac-foot-note">
            <ShieldCheck size={13} />
            <span>多端同步，保存即生效，不重置对话</span>
          </span>
          <div className="ac-foot-actions">
            {onProbeBackend ? (
              <PocketButton
                size="sm"
                variant="soft"
                disabled={probeBusy || saving || busy}
                data-testid="action-chain-probe-btn"
                onClick={() => void handleProbeBackend()}
              >
                {probeBusy ? <RefreshCw size={12} className="pk-spin" /> : <Wifi size={12} />}
                <span>{probeBusy ? "测试中…" : "测试连通"}</span>
              </PocketButton>
            ) : null}
            <PocketButton
              size="sm"
              variant="primary"
              disabled={saving || busy}
              data-testid="action-chain-save-backend-btn"
              onClick={() => void handleSaveBackend()}
            >
              <span>{saving ? "保存中…" : "保存模型参数"}</span>
            </PocketButton>
          </div>
        </div>
      </PocketCard>

      {/* 4. Native desktop benchmark & non-intrusive self-test */}
      <PocketCard className="ac-modal-card">
        <div className="ac-section-head">
          <div className="ac-section-title">
            <Gauge size={14} />
            <span>桌面安全与自检</span>
            <PocketBadge tone="mint">12 项校验</PocketBadge>
          </div>
          <PocketButton
            size="sm"
            variant="soft"
            disabled={selfTestBusy}
            data-testid="action-chain-run-selftest-btn"
            onClick={() => void handleRunSelfTest()}
          >
            {selfTestBusy ? <RefreshCw size={12} className="pk-spin" /> : <Play size={12} />}
            <span>{selfTestBusy ? "自检中…" : "运行自检"}</span>
          </PocketButton>
        </div>

        <div className="ac-metric-grid" data-testid="action-chain-benchmark-metrics">
          {metrics.map((m) => (
            <div key={m.id} className="ac-metric-tile">
              <div className="ac-metric-value mono">{m.value}</div>
              <div className="ac-metric-label">{m.label}</div>
            </div>
          ))}
        </div>

        {selfTestReport ? (
          <div className="ac-selftest-panel" data-testid="action-chain-selftest-results">
            <div className="ac-selftest-head">
              <span>实时自检结果（无侵入，不移动鼠标与键盘）</span>
              <span className="mono faint">{selfTestReport.elapsedMs}ms</span>
            </div>
            <div className="ac-selftest-list">
              {selfTestReport.items.map((item) => (
                <div
                  key={item.id}
                  className={`ac-selftest-row is-${item.tone}`}
                  data-testid={`ac-selftest-${item.id}`}
                >
                  <span className="ac-selftest-icon" aria-hidden="true">
                    {item.tone === "pass" ? (
                      <CheckCircle2 size={14} />
                    ) : item.tone === "warn" ? (
                      <AlertTriangle size={14} />
                    ) : (
                      <XCircle size={14} />
                    )}
                  </span>
                  <div className="ac-selftest-copy">
                    <div className="ac-selftest-label">
                      <span>{item.label}</span>
                      <PocketBadge tone={item.tone === "pass" ? "mint" : item.tone === "warn" ? "warn" : "blush"}>
                        {item.tone === "pass" ? "通过" : item.tone === "warn" ? "提示" : "未通过"}
                      </PocketBadge>
                    </div>
                    <div className="ac-selftest-detail">{item.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="ac-bench-grid" data-testid="action-chain-benchmark-table" role="list">
          {ACTION_CHAIN_DESKTOP_BENCHMARK.map((sc) => (
            <div key={sc.id} className="ac-bench-row" role="listitem">
              <span className="ac-bench-id mono">{sc.id}</span>
              <div className="ac-bench-copy">
                <div className="ac-bench-title">{sc.titleZh}</div>
                <div className="ac-bench-desc">{sc.verifiesZh}</div>
              </div>
            </div>
          ))}
        </div>

        <div className="ac-bench-footnote faint">
          内置 12 项安全与定位校验，自检不会移动鼠标或键盘。
        </div>
      </PocketCard>
    </div>
  );
}

export function ActionChainPluginModal({
  open,
  onOpenChange,
  inline = false,
  ...panelProps
}: ActionChainPluginModalProps) {
  if (!open) return null;
  if (inline) {
    return (
      <div className="ac-inline-panel" data-testid="action-chain-inline-panel">
        <div className="ext-detail-head has-ink">
          <span className="ac-modal-icon" aria-hidden="true">
            <Zap size={18} />
          </span>
          <div className="ext-detail-head-copy">
            <h3>行动链快决策</h3>
            <p>{ACTION_CHAIN_HUMAN_SUBTITLE}</p>
          </div>
        </div>
        <ActionChainPluginPanel {...panelProps} />
      </div>
    );
  }
  return (
    <PocketModal
      open={open}
      onOpenChange={onOpenChange}
      title="行动链快决策"
      subtitle={ACTION_CHAIN_HUMAN_SUBTITLE}
      width={680}
      className="ac-modal-dialog"
      overlayClassName="ac-modal-overlay"
    >
      <ActionChainPluginPanel {...panelProps} />
    </PocketModal>
  );
}
