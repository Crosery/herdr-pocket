/**
 * Native 2-level single-column mobile "服务商与模型" subpage for Companion Phone OS:
 * - Level 1 (Main List): Active engine banner + numbered model priority list +
 *   provider summary list showing protocol, key readiness, and enabled model count.
 * - Level 2 (Provider Detail Drill-in): Delegates to `PhoneProviderDetailView`.
 */
import { useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronRight,
  Cpu,
  Gauge,
  KeyRound,
  Loader2,
  Plus,
  Trash2,
} from "lucide-react";
import {
  formatAcpHarnessLabel,
  type AssistantConfigView,
  type ModelRef,
} from "@herdr-pocket/protocol";
import {
  assistantActionError,
  saveAssistantConfig,
  saveAssistantConfigWithRevRetry,
} from "../lib/assistant";
import { modelErrorText } from "../lib/modelErrors";
import {
  MAX_MODELS,
  PROTOCOL_LABEL,
  answered,
  keyState,
  modelKey,
  providerName,
  speedLine,
  testModel,
  useModelTests,
} from "../views/settings/modelTests";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PhoneProviderDetailView } from "./PhoneProviderDetailView";
import { PocketBadge, PocketButton, PocketIconButton, useToast } from "./PocketUI";

export function PhoneModelsProvidersSubPage({
  cfg,
  onSwitchToReplyTab,
}: {
  cfg: AssistantConfigView;
  onSwitchToReplyTab: () => void;
}) {
  const toast = useToast();
  const tests = useModelTests();
  const [editingProviderId, setEditingProviderId] = useState<string | "__new__" | null>(null);
  const [reordering, setReordering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testingAll, setTestingAll] = useState(false);
  const [switchingMode, setSwitchingMode] = useState(false);

  const isAcp = cfg.executionMode === "acp";
  const activeHarness = cfg.acp?.harness || "claude";
  const providersById = useMemo(
    () => new Map(cfg.providers.map((p) => [p.id, p])),
    [cfg.providers],
  );
  const drilledProvider = useMemo(
    () =>
      editingProviderId && editingProviderId !== "__new__"
        ? cfg.providers.find((p) => p.id === editingProviderId) ?? null
        : null,
    [cfg.providers, editingProviderId],
  );

  const saveModelQueue = async (next: ModelRef[], message: string) => {
    setBusy(true);
    try {
      await saveAssistantConfig({ rev: cfg.rev, models: next });
      toast(message);
    } catch (e) {
      toast(assistantActionError(e, "未能保存模型顺序"), true);
    } finally {
      setBusy(false);
    }
  };

  const handleUseHttpNow = async () => {
    if (switchingMode) return;
    setSwitchingMode(true);
    try {
      await saveAssistantConfigWithRevRetry((latest) => ({
        rev: latest.rev,
        executionMode: "model",
      }));
      toast("已切换为使用 API 模型队列回复");
    } catch (e) {
      toast(assistantActionError(e, "切换失败"), true);
    } finally {
      setSwitchingMode(false);
    }
  };

  const handleTestAll = async () => {
    if (testingAll || cfg.models.length === 0) return;
    setTestingAll(true);
    try {
      for (const m of cfg.models) {
        await testModel(m);
      }
    } finally {
      setTestingAll(false);
    }
  };

  if (editingProviderId === "__new__" || drilledProvider) {
    return (
      <PhoneProviderDetailView
        key={drilledProvider ? drilledProvider.id : "new"}
        cfg={cfg}
        current={drilledProvider}
        onBack={() => setEditingProviderId(null)}
        onSaved={(savedId) => setEditingProviderId(savedId)}
        onDeleted={() => setEditingProviderId(null)}
      />
    );
  }

  return (
    <div className="pso-native-stack" data-testid="assistant-drawer-models-quick">
      <div className="pso-card pso-status-banner">
        <span className="pso-row-ic is-pink" aria-hidden="true">
          {isAcp ? (
            <VendorIcon harness={activeHarness} isShell={false} size={15} />
          ) : (
            <Cpu size={15} />
          )}
        </span>
        <div className="pso-row-copy">
          <strong className="truncate">
            {isAcp
              ? `当前由 ${formatAcpHarnessLabel(activeHarness)} 回复`
              : cfg.models[0]
                ? `主模型：${cfg.models[0].model}`
                : "尚未选择主模型"}
          </strong>
          <small className="truncate">
            {isAcp ? "以下 API 队列作为电脑离线备用" : "可随时切回电脑已登录智能体"}
          </small>
        </div>
        {isAcp && cfg.models.length > 0 ? (
          <PocketButton
            size="sm"
            variant="soft"
            disabled={switchingMode}
            onClick={() => void handleUseHttpNow()}
          >
            改用队列
          </PocketButton>
        ) : (
          <PocketButton size="sm" variant="soft" onClick={onSwitchToReplyTab}>
            换引擎
          </PocketButton>
        )}
      </div>

      <div className="pso-group">
        <div className="pso-group-head">
          <span className="pso-group-label">
            启用模型顺位 · {cfg.models.length}/{MAX_MODELS}
          </span>
          <div className="pso-head-tools">
            {cfg.models.length > 0 ? (
              <PocketButton
                size="sm"
                variant="ghost"
                disabled={busy || testingAll}
                onClick={() => void handleTestAll()}
              >
                {testingAll ? <Loader2 size={12} className="pk-spin" /> : <Gauge size={12} />}
                <span>测速</span>
              </PocketButton>
            ) : null}
            {cfg.models.length > 1 ? (
              <PocketButton
                size="sm"
                variant={reordering ? "primary" : "ghost"}
                onClick={() => setReordering((v) => !v)}
              >
                {reordering ? <Check size={12} /> : <ArrowUpDown size={12} />}
                <span>{reordering ? "完成" : "排序"}</span>
              </PocketButton>
            ) : null}
          </div>
        </div>

        <div className="pso-card pso-list-card">
          {cfg.models.length > 0 ? (
            cfg.models.map((m, idx) => {
              const p = providersById.get(m.provider);
              const t = tests[modelKey(m)];
              const statusHint = t?.running
                ? "测速中…"
                : answered(t)
                  ? t.ok
                    ? speedLine(t)
                    : modelErrorText(t.error).title
                  : p
                    ? providerName(p)
                    : m.provider;
              return (
                <div
                  key={modelKey(m)}
                  className="pso-model-row"
                  data-testid="xy-model-row"
                >
                  <button
                    type="button"
                    className="pso-model-main"
                    disabled={busy}
                    onClick={() => void testModel(m)}
                  >
                    <span className={`pso-rank-badge${idx === 0 ? " is-primary" : ""}`}>
                      {idx + 1}
                    </span>
                    <span className="pso-row-copy">
                      <strong className="truncate">{m.model}</strong>
                      <small
                        className={`truncate${answered(t) ? (t.ok ? " is-ok" : " is-err") : ""}`}
                      >
                        {statusHint}
                      </small>
                    </span>
                  </button>

                  {reordering ? (
                    <div className="pso-order-btns">
                      <PocketIconButton
                        size="sm"
                        aria-label="上移"
                        disabled={busy || idx === 0}
                        onClick={() => {
                          const next = cfg.models.slice();
                          [next[idx - 1], next[idx]] = [next[idx]!, next[idx - 1]!];
                          void saveModelQueue(next, "已调整模型顺序");
                        }}
                      >
                        <ArrowUp size={13} />
                      </PocketIconButton>
                      <PocketIconButton
                        size="sm"
                        aria-label="下移"
                        disabled={busy || idx === cfg.models.length - 1}
                        onClick={() => {
                          const next = cfg.models.slice();
                          [next[idx], next[idx + 1]] = [next[idx + 1]!, next[idx]!];
                          void saveModelQueue(next, "已调整模型顺序");
                        }}
                      >
                        <ArrowDown size={13} />
                      </PocketIconButton>
                      <PocketIconButton
                        size="sm"
                        aria-label={`移除 ${m.model}`}
                        disabled={busy}
                        onClick={() =>
                          void saveModelQueue(
                            cfg.models.filter((_, k) => k !== idx),
                            `已移除 ${m.model}`,
                          )
                        }
                      >
                        <Trash2 size={13} />
                      </PocketIconButton>
                    </div>
                  ) : idx === 0 ? (
                    <PocketBadge tone="pink">首选</PocketBadge>
                  ) : (
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void saveModelQueue(
                          [m, ...cfg.models.filter((_, k) => k !== idx)],
                          `已设 ${m.model} 为首选`,
                        )
                      }
                    >
                      设为主
                    </PocketButton>
                  )}
                </div>
              );
            })
          ) : (
            <div className="pso-inline-empty">
              <strong>尚未启用 API 模型</strong>
              <small>点下方服务商即可勾选可用模型</small>
            </div>
          )}
        </div>
      </div>

      <div className="pso-group">
        <div className="pso-group-head">
          <span className="pso-group-label">接口服务商 · {cfg.providers.length}</span>
          <PocketButton
            size="sm"
            variant="ghost"
            data-testid="drawer-add-provider-btn"
            onClick={() => setEditingProviderId("__new__")}
          >
            <Plus size={13} />
            <span>添加</span>
          </PocketButton>
        </div>

        <div className="pso-card pso-list-card">
          {cfg.providers.length > 0 ? (
            cfg.providers.map((p) => {
              const usedCount = cfg.models.filter((m) => m.provider === p.id).length;
              const k = keyState(p);
              return (
                <button
                  key={p.id}
                  type="button"
                  className="pso-nav-row"
                  data-testid={`drawer-provider-row-${p.id}`}
                  onClick={() => setEditingProviderId(p.id)}
                >
                  <span className="pso-row-ic is-sky" aria-hidden="true">
                    <ModelBrandIcon model={p.label || p.id} provider={p.protocol} size={15} />
                  </span>
                  <span className="pso-row-copy">
                    <strong className="truncate">{providerName(p)}</strong>
                    <small className="truncate">
                      {PROTOCOL_LABEL[p.protocol]} · {k.ok ? "密钥就绪" : "待填密钥"}
                    </small>
                  </span>
                  {usedCount > 0 ? (
                    <span className="pso-count-pill mono">在用 {usedCount}</span>
                  ) : (
                    <span className="pso-trailing-val">未启用</span>
                  )}
                  <ChevronRight size={15} className="pso-chevron" aria-hidden="true" />
                </button>
              );
            })
          ) : (
            <div className="pso-inline-empty">
              <KeyRound size={18} aria-hidden="true" />
              <strong>尚未添加接口服务商</strong>
              <small>点右上角「添加」接入常用网关或本地模型</small>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
