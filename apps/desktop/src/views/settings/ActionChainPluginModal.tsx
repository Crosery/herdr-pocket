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
  applyActionChainProtocolSwitch,
  resolveActionChainPluginState,
  validateActionChainManualForm,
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
  /** Clears only the cloud-sealed API key independently even when draft baseUrl is empty. */
  onClearApiKey?: () => Promise<void>;
  /** @deprecated Unused compatibility prop; host discovery has been removed. */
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
  onClearApiKey,
  onProbeBackend,
}: Omit<ActionChainPluginModalProps, "open" | "onOpenChange" | "inline">) {
  const toast = useToast();
  const initialDraft = useMemo(() => actionChainDraftFromBackend(savedBackend), [savedBackend]);
  const [provider, setProvider] = useState(initialDraft.provider);
  const [model, setModel] = useState(initialDraft.model);
  const [baseUrl, setBaseUrl] = useState(initialDraft.baseUrl);
  const [apiKeyEnv, setApiKeyEnv] = useState(initialDraft.apiKeyEnv);
  const [bypassProxy, setBypassProxy] = useState<boolean | undefined>(initialDraft.bypassProxy);
  const [supportsImages, setSupportsImages] = useState<boolean | undefined>(initialDraft.supportsImages);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeResult, setProbeResult] = useState<ActionChainProbeResult | null>(null);
  const [selfTestBusy, setSelfTestBusy] = useState(false);
  const [selfTestReport, setSelfTestReport] = useState<ActionChainSelfTestReport | null>(null);

  useEffect(() => {
    setProvider(initialDraft.provider);
    setModel(initialDraft.model);
    setBaseUrl(initialDraft.baseUrl);
    setApiKeyEnv(initialDraft.apiKeyEnv);
    setBypassProxy(initialDraft.bypassProxy);
    setSupportsImages(initialDraft.supportsImages);
    setValidationError(null);
  }, [initialDraft]);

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

  /** Switch protocol locally without wiping user-typed custom model/URL/env fields. */
  const handleSelectProtocolPreset = useCallback(
    (preset: ActionChainQuickPreset) => {
      const next = applyActionChainProtocolSwitch({ model, baseUrl, apiKeyEnv }, preset);
      setProvider(next.provider);
      setModel(next.model);
      setBaseUrl(next.baseUrl);
      setApiKeyEnv(next.apiKeyEnv);
      setBypassProxy(next.bypassProxy);
      setSupportsImages(next.supportsImages);
      setValidationError(null);
      setProbeResult(null);
    },
    [apiKeyEnv, baseUrl, model],
  );

  const handleSaveBackend = useCallback(async () => {
    const validated = validateActionChainManualForm(
      {
        provider,
        model,
        baseUrl,
        apiKeyEnv,
        localAuthSource: "",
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
    model,
    onSaveBackend,
    provider,
    savedBackend,
    supportsImages,
    toast,
  ]);

  const handleClearApiKey = useCallback(async () => {
    const validated = validateActionChainManualForm(
      { provider, model, baseUrl, apiKeyEnv, localAuthSource: "", bypassProxy, supportsImages },
      savedBackend,
    );
    if (!validated.ok && !onClearApiKey) {
      setValidationError(validated.message);
      toast(validated.message, true);
      return;
    }
    setValidationError(null);
    setSaving(true);
    try {
      if (validated.ok) {
        await onSaveBackend(validated.backend, { apiKey: null });
      } else if (onClearApiKey) {
        await onClearApiKey();
      }
      setApiKeyDraft("");
      toast("已清除云端加密同步的 API Key");
    } catch (err) {
      toast((err as Error).message || "清除密钥失败", true);
    } finally {
      setSaving(false);
    }
  }, [apiKeyEnv, baseUrl, bypassProxy, model, onClearApiKey, onSaveBackend, provider, savedBackend, supportsImages, toast]);

  const handleProbeBackend = useCallback(async () => {
    if (!onProbeBackend) return;
    const validated = validateActionChainManualForm(
      { provider, model, baseUrl, apiKeyEnv, localAuthSource: "", bypassProxy, supportsImages },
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
                : "未安装，安装后可手动填写决策模型参数并随时卸载。"}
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

      {/* 2. Decision model & protocol settings */}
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

        <div
          className="ac-proto-bar"
          role="radiogroup"
          aria-label="决策协议预设"
          data-testid="action-chain-quick-connect"
        >
          {(ACTION_CHAIN_QUICK_PRESETS as readonly ActionChainQuickPreset[]).map((preset) => {
            const active = provider === preset.provider;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`ac-proto-btn${active ? " is-active" : ""}`}
                data-testid={`action-chain-proto-${preset.id}`}
                onClick={() => handleSelectProtocolPreset(preset)}
              >
                <span className="ac-proto-btn-name">{preset.label}</span>
                <span className="ac-proto-btn-sub mono">{preset.provider}</span>
              </button>
            );
          })}
        </div>

        {savedBackend?.provider === "mock" ? (
          <div className="ac-field">
            <label className="ac-field-label">当前为离线模拟引擎（测试用）</label>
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
          </div>
        ) : null}

        <div className="ac-form-grid">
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
              placeholder="例如 gemini-decision-2 / gpt-4.1-mini"
              spellCheck={false}
            />
            <span className="ac-field-hint">填写目标模型 ID；留空时使用服务端默认决策模型</span>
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
              宿主机环境变量名（可选）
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
              <span>API Key（中继加密同步）</span>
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
              placeholder={hasApiKey ? "留空保持当前密钥，输入新值可覆盖" : "直接粘贴 API Key，留空时改用宿主机环境变量"}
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
            中继加密保存，多端自动同步，留空保持当前密钥
          </span>
        </div>

        <div className="ac-switch-row">
          <div className="ac-switch-item">
            <div className="ac-switch-copy">
              <span className="ac-field-label">跳过本机代理直连</span>
              <span className="ac-field-hint">直连局域网或自建决策网关，不走系统代理</span>
            </div>
            <PocketSwitch
              checked={Boolean(bypassProxy)}
              disabled={saving || busy}
              label="跳过本机代理直连"
              data-testid="action-chain-bypass-proxy-switch"
              onCheckedChange={(v) => {
                setBypassProxy(v);
                setValidationError(null);
              }}
            />
          </div>
          <div className="ac-switch-item">
            <div className="ac-switch-copy">
              <span className="ac-field-label">发送屏幕图像帧</span>
              <span className="ac-field-hint">多模态决策模型可附带当前画面截图提升命中率</span>
            </div>
            <PocketSwitch
              checked={Boolean(supportsImages)}
              disabled={saving || busy}
              label="发送屏幕图像帧"
              data-testid="action-chain-supports-images-switch"
              onCheckedChange={(v) => {
                setSupportsImages(v);
                setValidationError(null);
              }}
            />
          </div>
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
