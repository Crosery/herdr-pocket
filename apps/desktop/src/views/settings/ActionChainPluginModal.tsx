import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Gauge,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  XCircle,
  Zap,
} from "lucide-react";
import {
  ACTION_CHAIN_DESKTOP_BENCHMARK,
  actionChainBenchmarkMetrics,
  actionChainDraftFromBackend,
  actionChainProviderOptionsFor,
  resolveActionChainPluginState,
  validateActionChainBackendDraft,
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

export interface ActionChainPluginModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** When true (default inside SettingsFrame / PluginsPane), renders inline with zero nested modal card. */
  inline?: boolean;
  installed: boolean;
  enabled: boolean;
  busy: boolean;
  savedBackend: DecisionBackendConfig | null | undefined;
  onInstall: () => Promise<void>;
  onToggleEnabled: (next: boolean) => Promise<void>;
  onUninstall: () => Promise<void>;
  onSaveBackend: (backend: DecisionBackendConfig) => Promise<void>;
}

const ACTION_CHAIN_HUMAN_SUBTITLE =
  "结合视觉与桌面辅助树快速执行多步操作，人工移动鼠标即可随时接管。";

export function ActionChainPluginPanel({
  installed,
  enabled,
  busy,
  savedBackend,
  onInstall,
  onToggleEnabled,
  onUninstall,
  onSaveBackend,
}: Omit<ActionChainPluginModalProps, "open" | "onOpenChange" | "inline">) {
  const toast = useToast();
  const initialDraft = useMemo(() => actionChainDraftFromBackend(savedBackend), [savedBackend]);
  const [provider, setProvider] = useState(initialDraft.provider);
  const [model, setModel] = useState(initialDraft.model);
  const [baseUrl, setBaseUrl] = useState(initialDraft.baseUrl);
  const [apiKeyEnv, setApiKeyEnv] = useState(initialDraft.apiKeyEnv);
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [selfTestBusy, setSelfTestBusy] = useState(false);
  const [selfTestReport, setSelfTestReport] = useState<ActionChainSelfTestReport | null>(null);

  useEffect(() => {
    setProvider(initialDraft.provider);
    setModel(initialDraft.model);
    setBaseUrl(initialDraft.baseUrl);
    setApiKeyEnv(initialDraft.apiKeyEnv);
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

  const handleSaveBackend = useCallback(async () => {
    const validated = validateActionChainBackendDraft(
      { provider, model, baseUrl, apiKeyEnv },
      savedBackend,
    );
    if (!validated.ok) {
      setValidationError(validated.message);
      toast(validated.message, true);
      return;
    }
    setValidationError(null);
    setSaving(true);
    try {
      await onSaveBackend(validated.backend);
    } catch (err) {
      const msg = (err as Error).message || "保存模型参数失败";
      setValidationError(msg);
      toast(msg, true);
    } finally {
      setSaving(false);
    }
  }, [apiKeyEnv, baseUrl, model, onSaveBackend, provider, savedBackend, toast]);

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
            <span className="ac-modal-icon" style={{ backgroundColor: "#FFFFFF", overflow: "hidden", padding: 0 }} aria-hidden="true">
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
                    ? "已同步到中继与在线电脑，小羊可在原生桌面执行低延迟行动链；移动鼠标或双击 Esc 立即让权。"
                    : "插件已安装但处于停用状态，不会向小羊暴露行动链工具，也不会占用后台资源。"
                  : "默认未安装，零后台与零界面占用；点击安装后即可设置快决策模型并随时卸载。"}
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

        {/* 2. Decision model & protocol config */}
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
              <span className="ac-field-hint">选择快决策后端使用的响应协议格式</span>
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
                placeholder="例如 ui-decision-4b / gpt-4.1-mini"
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
                凭据环境变量名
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
                placeholder="例如 DECISION_API_KEY"
                spellCheck={false}
              />
              <span className="ac-field-hint">仅保存大写环境变量名，严禁直接填写明文密钥</span>
            </div>
          </div>

          {validationError ? (
            <div className="ac-error-banner" role="alert" data-testid="action-chain-validation-error">
              <AlertTriangle size={14} />
              <span>{validationError}</span>
            </div>
          ) : null}

          <div className="ac-card-foot">
            <span className="ac-foot-note">
              <ShieldCheck size={13} />
              <span>参数实时同步到中继与多端，绝不保存明文密钥，也不重置助理对话</span>
            </span>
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
        </PocketCard>

        {/* 3. Native desktop benchmark & non-intrusive self-test */}
        <PocketCard className="ac-modal-card">
          <div className="ac-section-head">
            <div className="ac-section-title">
              <Gauge size={14} />
              <span>桌面操控基准评测与护栏</span>
              <PocketBadge tone="mint">D01–D12 12/12</PocketBadge>
            </div>
            <PocketButton
              size="sm"
              variant="soft"
              disabled={selfTestBusy}
              data-testid="action-chain-run-selftest-btn"
              onClick={() => void handleRunSelfTest()}
            >
              {selfTestBusy ? <RefreshCw size={12} className="pk-spin" /> : <Play size={12} />}
              <span>{selfTestBusy ? "核验中…" : "运行桌面自检 / 基准核验"}</span>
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
                  <div key={item.id} className={`ac-selftest-row is-${item.tone}`} data-testid={`ac-selftest-${item.id}`}>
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
            内置 12 项确定性桌面离线基准可通过 <span className="mono">node scripts/verify/bench-action-chain.mjs</span> 复现。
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
