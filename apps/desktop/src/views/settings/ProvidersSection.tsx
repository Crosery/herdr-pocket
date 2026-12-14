import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AppWindow,
  Check,
  CloudDownload,
  Cpu,
  KeyRound,
  Layers,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  Server,
  Sparkles,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import {
  PROVIDER_PRESETS,
  type Agent,
  type AssistantConfigView,
  type ModelAuth,
  type ModelProtocol,
  type ModelRef,
  type ModelTestResult,
  type ProviderPatch,
  type ProviderPresetItem,
  type ProviderView,
} from "@herdr-pocket/protocol";
import { VendorIcon } from "../../components/MascotAndVendor";
import { ModelBrandIcon } from "../../components/ModelBrandIcon";
import { PocketBadge, PocketButton, PocketCheckbox, PocketInput, PocketSelect, PocketSwitch, useToast } from "../../components/PocketUI";
import { fetchAssistantProviderModels, saveAssistantConfig } from "../../lib/assistant";
import {
  assistantDriverStore,
  setAssistantDriverMode,
  setAssistantPreferredHarness,
} from "../../lib/assistantDriver";
import { modelErrorText } from "../../lib/modelErrors";
import { liveStore, relTime } from "../../lib/store";
import { SOTA_TEXT_PRESETS } from "../../lib/voicePresets";
import { keyState, MAX_MODELS, PROTOCOL_LABEL, providerName, speedLine, testDraft, testModel, URL_HINTS } from "./modelTests";
import "../../styles/models.css";

const ALL_PROVIDER_PRESETS: readonly ProviderPresetItem[] = [
  ...PROVIDER_PRESETS,
  ...SOTA_TEXT_PRESETS.filter((p) => !PROVIDER_PRESETS.some((x) => x.id === p.id)),
];

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const HTTP = /^https?:\/\/\S+$/i;
const LOCAL_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i;

function deriveProviderId(presetId: string | null, label: string, url: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  let raw = presetId && presetId !== "custom" ? presetId : "";
  if (!raw && label.trim()) raw = label.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!raw && url.trim()) {
    try {
      const host = new URL(url.trim()).hostname.replace(/^(api|llm|gateway|token-plan(?:-cn)?)\./i, "");
      raw = (host.split(".")[0] ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "");
    } catch {
      raw = "";
    }
  }
  if (!raw || !/^[a-z]/.test(raw)) raw = raw ? `p-${raw}` : "custom-gw";
  const base = raw.slice(0, 26);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 99; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  return `gw-${Date.now().toString(36).slice(-4)}`;
}

const HARNESS_DRIVER_PRESETS: ReadonlyArray<{ id: string; label: string; desc: string }> = [
  { id: "claude-code", label: "Claude Code", desc: "本机 Claude Code 会话与工具链" },
  { id: "codex", label: "Codex", desc: "OpenAI Codex 本地终端代理" },
  { id: "antigravity", label: "Antigravity", desc: "AGY 蜂群协同与多工具代理" },
  { id: "omp", label: "OMP", desc: "Oh-My-Pi 轻量本地代理" },
  { id: "opencode", label: "OpenCode", desc: "开源本地编码代理" },
  { id: "gemini", label: "Gemini CLI", desc: "Google Gemini 本地代理" },
  { id: "kimi", label: "Kimi CLI", desc: "Kimi 本地命令行代理" },
  { id: "dsh", label: "DeepSeek Harness", desc: "dsh-tui 本地代理" },
];

function AgentHarnessDriverPanel() {
  const toast = useToast();
  const driverMode = assistantDriverStore.use((s) => s.mode);
  const driverAgentKey = assistantDriverStore.use((s) => s.agentKey);
  const preferredHarness = assistantDriverStore.use((s) => s.preferredHarness);
  const agentsMap = liveStore.use((s) => s.agents);
  const devicesMap = liveStore.use((s) => s.devices);

  const onlineAgents = useMemo<Agent[]>(() => {
    const list: Agent[] = [];
    for (const arr of Object.values(agentsMap)) {
      for (const a of arr) {
        if (!a.isShell && !a.exitedToShell && devicesMap[a.deviceId]?.online !== false) {
          list.push(a);
        }
      }
    }
    return list;
  }, [agentsMap, devicesMap]);

  const harnessCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of onlineAgents) {
      const h = (a.harness || "").toLowerCase();
      if (h) map.set(h, (map.get(h) ?? 0) + 1);
    }
    return map;
  }, [onlineAgents]);

  const matchingAgents = useMemo(() => {
    if (!preferredHarness) return onlineAgents;
    const filtered = onlineAgents.filter((a) => (a.harness || "").toLowerCase().includes(preferredHarness));
    return filtered.length > 0 ? filtered : onlineAgents;
  }, [onlineAgents, preferredHarness]);

  const effectiveAgent = useMemo(
    () => onlineAgents.find((a) => a.key === driverAgentKey) ?? matchingAgents[0] ?? null,
    [driverAgentKey, matchingAgents, onlineAgents],
  );

  return (
    <div className="pv-detail-card pv-harness-studio" data-testid="assistant-harness-driver-panel">
      <div className="pv-detail-head">
        <div className="pv-detail-head-top">
          <div className="pv-detail-ident">
            <span className="pv-detail-ic is-accent">
              <Terminal size={16} />
            </span>
            <div className="pv-detail-titles">
              <div className="pv-detail-title-row">
                <h3>本地 Agent Harness 驱动</h3>
                <PocketBadge tone={driverMode === "agent" ? "mint" : "neutral"}>
                  {driverMode === "agent" ? "当前启用" : "待命"}
                </PocketBadge>
              </div>
            </div>
          </div>
          <div className="pv-detail-head-actions">
            {driverMode === "agent" ? (
              <PocketButton
                size="sm"
                variant="soft"
                onClick={() => {
                  setAssistantDriverMode("model");
                  toast("已切回云端模型驱动");
                }}
              >
                <Cpu size={13} />
                <span>切回云端模型</span>
              </PocketButton>
            ) : (
              <PocketButton
                size="sm"
                variant="primary"
                onClick={() => {
                  setAssistantDriverMode("agent", effectiveAgent?.key ?? null);
                  toast("已切换为本地 Agent Harness 驱动");
                }}
              >
                <Sparkles size={13} />
                <span>启用 Agent 驱动</span>
              </PocketButton>
            )}
          </div>
        </div>
        <div className="pv-detail-sub">
          <span>让本机已有的 Coding Agent 直接驱动小羊，免额外云端 API 费用，且天然拥有本地文件与终端能力</span>
        </div>
      </div>

      <div className="pv-harness-sec">
        <div className="pv-harness-sec-hd">
          <span>首选本地 Agent Harness</span>
          <span className="faint">选择小羊优先绑定的本地工具类型</span>
        </div>
        <div className="pv-harness-grid">
          {HARNESS_DRIVER_PRESETS.map((preset) => {
            const count = harnessCounts.get(preset.id) ?? 0;
            const active = preferredHarness === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`pv-harness-card${active ? " is-active" : ""}`}
                onClick={() => {
                  setAssistantPreferredHarness(active ? null : preset.id);
                  const firstMatch = onlineAgents.find((a) => (a.harness || "").toLowerCase().includes(preset.id));
                  if (!active && firstMatch) {
                    setAssistantDriverMode("agent", firstMatch.key);
                    toast(`已优先使用 ${preset.label}（已绑定 ${firstMatch.title || firstMatch.localId}）`);
                  }
                }}
              >
                <span className="pv-harness-ic">
                  <VendorIcon harness={preset.id} isShell={false} size={18} />
                </span>
                <span className="pv-harness-meta">
                  <strong className="truncate">{preset.label}</strong>
                  <small className="truncate">{count > 0 ? `${count} 个在线会话` : preset.desc}</small>
                </span>
                {active ? <Check size={14} className="pv-harness-check" /> : null}
              </button>
            );
          })}
        </div>
      </div>

      <div className="pv-harness-sec">
        <div className="pv-harness-sec-hd">
          <span>绑定在线会话（{onlineAgents.length}）</span>
          <span className="faint">小羊收到的消息与拖入文件会直达所选会话</span>
        </div>
        {matchingAgents.length === 0 ? (
          <div className="pv-harness-empty">当前没有在线 Agent 会话；在任意电脑启动一个 Agent 后即可一键绑定。</div>
        ) : (
          <div className="pv-harness-sessions">
            {matchingAgents.slice(0, 10).map((a) => {
              const selected = driverMode === "agent" && effectiveAgent?.key === a.key;
              const hostName = devicesMap[a.deviceId]?.name || a.deviceId;
              return (
                <button
                  key={a.key}
                  type="button"
                  className={`pv-harness-session-row${selected ? " is-active" : ""}`}
                  onClick={() => {
                    setAssistantDriverMode("agent", a.key);
                    toast(`已绑定驱动会话：${a.title || a.localId}`);
                  }}
                >
                  <VendorIcon harness={a.harness || "agent"} isShell={false} size={15} />
                  <span className="pv-harness-meta">
                    <strong className="truncate">{a.title || a.localId}</strong>
                    <small className="truncate">{hostName}{a.where ? ` · ${a.where}` : ""}</small>
                  </span>
                  {selected ? (
                    <PocketBadge tone="mint">已绑定</PocketBadge>
                  ) : (
                    <span className="pv-harness-pick">选择</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Orca / Cherry Studio inspired Dual-Driver Two-Column Master-Detail Workbench for Xiaoyang Assistant:
 * - Left column: Active Driver Switcher (Cloud Model vs Local Agent Harness) + Local Agent Harness entry + Cloud Model Fallback Queue + Providers Rail + pinned footer (zero awkward void)
 * - Right column: Local Agent Harness Studio, Fallback Queue, or Selected Provider Detail
 */
export function ProviderMasterDetailWorkbench({
  cfg,
  queuePanel,
}: {
  cfg: AssistantConfigView;
  queuePanel: ReactNode;
}) {
  const toast = useToast();
  const driverMode = assistantDriverStore.use((s) => s.mode);
  const preferredHarness = assistantDriverStore.use((s) => s.preferredHarness);
  const [selected, setSelected] = useState<string>(() =>
    driverMode === "agent" ? "__agent_driver__" : (cfg.providers[0]?.id ?? "__queue__"),
  );
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [askResetAll, setAskResetAll] = useState(false);
  const [resettingAll, setResettingAll] = useState(false);

  useEffect(() => {
    if (
      selected !== "__queue__" &&
      selected !== "__new__" &&
      selected !== "__agent_driver__" &&
      !cfg.providers.some((p) => p.id === selected)
    ) {
      setSelected(cfg.providers[0]?.id ?? "__queue__");
    }
  }, [cfg.providers, selected]);

  const inUseCount = (id: string) => cfg.models.filter((m) => m.provider === id).length;
  const activeProvider = useMemo(
    () => cfg.providers.find((p) => p.id === selected) ?? null,
    [cfg.providers, selected],
  );

  const handleQuickDeleteProvider = async (provider: ProviderView) => {
    const usedByProvider = cfg.models.filter((m) => m.provider === provider.id);
    setDeletingId(provider.id);
    try {
      const remainingModels = cfg.models.filter((m) => m.provider !== provider.id);
      await saveAssistantConfig({
        rev: cfg.rev,
        providers: [{ id: provider.id, remove: true }],
        ...(usedByProvider.length > 0 ? { models: remainingModels } : {}),
      });
      toast(`已删除服务商「${providerName(provider)}」`);
      setConfirmDeleteId(null);
      if (selected === provider.id) {
        const next = cfg.providers.find((p) => p.id !== provider.id);
        setSelected(next?.id ?? "__queue__");
      }
    } catch (e) {
      toast((e as Error).message || "删除服务商失败", true);
    } finally {
      setDeletingId(null);
    }
  };

  const handleResetAll = async () => {
    if (!askResetAll) {
      setAskResetAll(true);
      return;
    }
    setResettingAll(true);
    try {
      await saveAssistantConfig({ rev: cfg.rev, reset: true });
      setAskResetAll(false);
      toast("已恢复成服务器默认配置");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setResettingAll(false);
    }
  };

  return (
    <div className="pv-studio" data-testid="assistant-providers-studio">
      {/* Left Rail: Unified Dual-Driver Column (Cloud Model + Local Agent Harness) */}
      <aside className="pv-studio-rail" aria-label="助理驱动与服务商列">
        <div className="pv-driver-seg" role="tablist" aria-label="私人助理驱动方式">
          <button
            type="button"
            role="tab"
            aria-selected={driverMode === "model"}
            className={`pv-driver-seg-btn${driverMode === "model" ? " is-active" : ""}`}
            onClick={() => {
              setAssistantDriverMode("model");
              if (selected === "__agent_driver__") setSelected(cfg.providers[0]?.id ?? "__queue__");
            }}
          >
            <Cpu size={12.5} />
            <span>模型驱动</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={driverMode === "agent"}
            className={`pv-driver-seg-btn${driverMode === "agent" ? " is-active" : ""}`}
            onClick={() => {
              setAssistantDriverMode("agent");
              setSelected("__agent_driver__");
            }}
          >
            <Terminal size={12.5} />
            <span>Agent 驱动</span>
          </button>
        </div>

        <button
          type="button"
          className={`pv-rail-item is-queue${selected === "__agent_driver__" ? " is-active" : ""}`}
          data-testid="provider-rail-agent-driver"
          onClick={() => {
            setConfirmDeleteId(null);
            setSelected("__agent_driver__");
          }}
        >
          <span className="pv-rail-ic is-accent">
            <Terminal size={14} />
          </span>
          <span className="pv-rail-meta">
            <strong className="truncate">本地 Agent Harness</strong>
            <small className="truncate">
              <span className={`pv-rail-dot${driverMode === "agent" ? " ok" : ""}`} aria-hidden="true" />
              <span>{preferredHarness ? `首选 ${preferredHarness}` : "Claude / Codex / AGY"}</span>
            </small>
          </span>
          {driverMode === "agent" ? <span className="pv-rail-live-tag">启用</span> : null}
        </button>

        <button
          type="button"
          className={`pv-rail-item is-queue${selected === "__queue__" ? " is-active" : ""}`}
          data-testid="provider-rail-queue"
          onClick={() => {
            setConfirmDeleteId(null);
            setSelected("__queue__");
          }}
        >
          <span className="pv-rail-ic is-accent">
            <Layers size={14} />
          </span>
          <span className="pv-rail-meta">
            <strong className="truncate">模型回退链</strong>
            <small className="truncate is-plain">拖拽排序 · 故障顺延</small>
          </span>
          <span className="pv-rail-count mono num">{cfg.models.length}</span>
        </button>

        <div className="pv-rail-sep">
          <span>服务商 · {cfg.providers.length}</span>
          <button
            type="button"
            className="pv-rail-add-btn"
            data-testid="provider-rail-add"
            title="添加服务商"
            onClick={() => {
              setConfirmDeleteId(null);
              setSelected("__new__");
            }}
          >
            <Plus size={13} />
            <span>添加</span>
          </button>
        </div>

        <div className="pv-rail-list" role="listbox" aria-label="已配置服务商">
          {cfg.providers.length === 0 ? (
            <div className="pv-rail-empty">暂无服务商，点上方添加</div>
          ) : (
            cfg.providers.map((p) => {
              const k = keyState(p);
              const used = inUseCount(p.id);
              const isSelected = selected === p.id;
              const isConfirming = confirmDeleteId === p.id;
              return (
                <div
                  key={p.id}
                  className={`pv-rail-row${isSelected ? " is-active" : ""}`}
                  data-testid={`provider-rail-item-${p.id}`}
                >
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className="pv-rail-item"
                    onClick={() => {
                      setConfirmDeleteId(null);
                      setSelected(p.id);
                    }}
                  >
                    <span className="pv-rail-ic">
                      <ModelBrandIcon model={p.label || p.id} provider={p.protocol} size={15} />
                    </span>
                    <span className="pv-rail-meta">
                      <strong className="truncate">{providerName(p)}</strong>
                      <small className="truncate">
                        <span className={`pv-rail-dot${k.ok ? " ok" : " warn"}`} aria-hidden="true" />
                        <span>{PROTOCOL_LABEL[p.protocol]}</span>
                      </small>
                    </span>
                    {used > 0 ? <span className="pv-rail-count mono num">{used}</span> : null}
                  </button>
                  <button
                    type="button"
                    className={`pv-rail-del${isConfirming ? " is-confirm" : ""}`}
                    data-testid={`provider-delete-${p.id}`}
                    disabled={deletingId === p.id}
                    title={isConfirming ? `再次点击确认删除「${providerName(p)}」` : `删除服务商「${providerName(p)}」`}
                    aria-label={isConfirming ? `确认删除 ${providerName(p)}` : `删除 ${providerName(p)}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (isConfirming) {
                        void handleQuickDeleteProvider(p);
                      } else {
                        setConfirmDeleteId(p.id);
                      }
                    }}
                  >
                    {deletingId === p.id ? <Loader2 size={12} className="mm-spin" /> : isConfirming ? "确认" : <Trash2 size={12.5} />}
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="pv-rail-foot">
          {cfg.edited ? (
            <button
              type="button"
              className={`pv-rail-reset${askResetAll ? " is-danger" : ""}`}
              disabled={resettingAll}
              onClick={() => void handleResetAll()}
            >
              <RotateCcw size={12} />
              <span>{askResetAll ? "确认恢复服务器默认" : "恢复服务器默认"}</span>
            </button>
          ) : (
            <span className="pv-rail-foot-note">与中继多端实时同步</span>
          )}
          {cfg.updatedAt ? (
            <span className="pv-rail-foot-note">{relTime(cfg.updatedAt)}更新</span>
          ) : null}
        </div>
      </aside>

      {/* Right Workspace: Agent Harness Driver Studio, Fallback Queue, or Selected Provider Detail */}
      <div className="pv-studio-main">
        {selected === "__agent_driver__" ? (
          <AgentHarnessDriverPanel />
        ) : selected === "__queue__" ? (
          queuePanel
        ) : selected === "__new__" ? (
          <ProviderEditor
            key="new"
            cfg={cfg}
            current={null}
            onClose={() => setSelected(cfg.providers[0]?.id ?? "__queue__")}
            onSaved={(savedId) => setSelected(savedId)}
          />
        ) : activeProvider ? (
          <ProviderEditor
            key={activeProvider.id}
            cfg={cfg}
            current={activeProvider}
            onClose={() => setSelected("__queue__")}
            onDeleted={() => {
              const next = cfg.providers.find((p) => p.id !== activeProvider.id);
              setSelected(next?.id ?? "__queue__");
            }}
          />
        ) : (
          queuePanel
        )}
      </div>
    </div>
  );
}

/** Legacy export retained for any direct consumer. */
export function ProvidersSection({ cfg }: { cfg: AssistantConfigView }) {
  return <ProviderMasterDetailWorkbench cfg={cfg} queuePanel={null} />;
}

/** Legacy export retained for any direct consumer. */
export function ResetSection({ cfg }: { cfg: AssistantConfigView }) {
  const toast = useToast();
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <section className="mm-section" aria-labelledby="mm-reset">
      <div className="mm-head">
        <h3 id="mm-reset" className="mm-head-title">恢复默认</h3>
      </div>
      <div className="mm-card mm-reset">
        <div className="mm-reset-text">
          <strong>恢复成服务器上的设置</strong>
          <span>{!cfg.edited ? "当前使用的就是服务器默认配置" : "撤掉所有自定义改动，回到服务器初始设置"}</span>
        </div>
        <div className="mm-panel-buttons">
          {ask ? (
            <PocketButton variant="ghost" size="sm" onClick={() => setAsk(false)}>取消</PocketButton>
          ) : null}
          <PocketButton
            variant="danger"
            size="sm"
            disabled={!cfg.edited || busy}
            onClick={async () => {
              if (!ask) {
                setAsk(true);
                return;
              }
              setBusy(true);
              try {
                await saveAssistantConfig({ rev: cfg.rev, reset: true });
                setAsk(false);
                toast("已恢复成服务器默认配置");
              } catch (e) {
                toast((e as Error).message, true);
              } finally {
                setBusy(false);
              }
            }}
          >
            <RotateCcw size={13} />
            <span>{ask ? "确定恢复" : "恢复"}</span>
          </PocketButton>
        </div>
      </div>
    </section>
  );
}

/** Add (current = null) or edit one provider in the right detail workspace. */
function ProviderEditor({
  cfg,
  current,
  onClose,
  onSaved,
  onDeleted,
}: {
  cfg: AssistantConfigView;
  current: ProviderView | null;
  onClose: () => void;
  onSaved?: (id: string) => void;
  onDeleted?: () => void;
}) {
  const toast = useToast();
  const firstPreset = PROVIDER_PRESETS[0];
  const [presetId, setPresetId] = useState<string | null>(current ? null : (firstPreset?.id ?? "custom"));
  const [label, setLabel] = useState(current?.label ?? firstPreset?.label ?? "");
  const [protocol, setProtocol] = useState<ModelProtocol>(current?.protocol ?? firstPreset?.protocol ?? "openai");
  const [url, setUrl] = useState(current?.baseUrl ?? firstPreset?.baseUrl ?? "");
  const [auth, setAuth] = useState<"" | ModelAuth>(current?.auth ?? (current ? "" : (firstPreset?.auth ?? "")));
  const [apiKey, setApiKey] = useState("");
  const [more, setMore] = useState(Boolean(current?.auth));
  const [manualId, setManualId] = useState("");
  const [idEdited, setIdEdited] = useState(false);
  const [scanned, setScanned] = useState<string[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<string[]>(!current && firstPreset?.recommendedModel ? [firstPreset.recommendedModel] : []);
  const [manual, setManual] = useState("");
  const [makeMain, setMakeMain] = useState(!current);
  const [test, setTest] = useState<ModelTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ask, setAsk] = useState<null | "remove" | "reset">(null);
  const scanSeq = useRef(0);

  const id = useMemo(
    () => (current ? current.id : idEdited && manualId.trim() ? manualId.trim() : deriveProviderId(presetId, label, url, cfg.providers.map((x) => x.id))),
    [current, idEdited, manualId, presetId, label, url, cfg.providers],
  );
  const users = current ? cfg.models.filter((m) => m.provider === current.id) : [];
  const usedNames = new Set(users.map((m) => m.model));
  const keyFree = protocol === "ollama" || auth === "none";
  const canScan = HTTP.test(url.trim()) && (Boolean(apiKey.trim()) || Boolean(current?.key.set) || keyFree);
  const chosen = useMemo(() => {
    const out: string[] = [];
    for (const m of [...picked, manual]) if (m.trim() && !out.includes(m.trim()) && !usedNames.has(m.trim())) out.push(m.trim());
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked, manual, users.length]);
  const idError = !current && !ID.test(id) ? "代号要小写字母开头，只能用字母、数字和短横线" : null;
  const urlError = url.trim() && !HTTP.test(url.trim()) ? "请填写 http:// 或 https:// 开头的地址" : null;

  const draft = (): ProviderPatch => ({
    id,
    ...(label.trim() ? { label: label.trim() } : {}),
    protocol,
    baseUrl: url.trim(),
    ...(auth ? { auth } : {}),
    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
  });

  const scan = async (quiet: boolean) => {
    if (!canScan) return;
    const seq = ++scanSeq.current;
    setScanning(true);
    setScanError(null);
    try {
      const names = await fetchAssistantProviderModels(draft());
      if (scanSeq.current !== seq) return;
      setScanned(names);
      if (!names.length && !quiet) toast("上游未返回模型列表，可直接在下方填写模型名");
    } catch (e) {
      if (scanSeq.current !== seq) return;
      setScanned([]);
      setScanError((e as Error).message);
    } finally {
      if (scanSeq.current === seq) setScanning(false);
    }
  };

  useEffect(() => {
    if (!canScan) return;
    const t = setTimeout(() => void scan(true), 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, protocol, url, auth, apiKey]);

  const applyPreset = (item: ProviderPresetItem | "custom") => {
    setScanned(null);
    setScanError(null);
    setTest(null);
    if (item === "custom") {
      setPresetId("custom");
      setLabel("");
      setProtocol("openai");
      setUrl("");
      setAuth("");
      setPicked([]);
      return;
    }
    setPresetId(item.id);
    setLabel(item.label);
    setProtocol(item.protocol);
    setUrl(item.baseUrl);
    setAuth(item.auth ?? "");
    setPicked(item.recommendedModel ? [item.recommendedModel] : []);
  };

  const toggleExistingModel = async (modelName: string, enable: boolean) => {
    if (!current) return;
    setSaving(true);
    try {
      const key = `${current.id}:${modelName}`;
      const rest = cfg.models.filter((m) => `${m.provider}:${m.model}` !== key);
      const next = enable ? [...rest, { provider: current.id, model: modelName }].slice(0, MAX_MODELS) : rest;
      await saveAssistantConfig({ rev: cfg.rev, models: next });
      toast(enable ? `已启用 ${modelName}` : `已停用 ${modelName}`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (idError) return toast(idError, true);
    if (!HTTP.test(url.trim())) return toast("请填写 http:// 或 https:// 开头的地址", true);
    setSaving(true);
    try {
      const patch: ProviderPatch = { id, label: label.trim(), protocol, baseUrl: url.trim(), auth: auth || null, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) };
      let models: ModelRef[] | undefined;
      const added = chosen.map((model) => ({ provider: id, model }));
      if (added.length) {
        const keys = new Set(added.map((x) => `${x.provider}:${x.model}`));
        const rest = cfg.models.filter((x) => !keys.has(`${x.provider}:${x.model}`));
        models = (makeMain ? [...added, ...rest] : [...rest, ...added]).slice(0, MAX_MODELS);
      }
      await saveAssistantConfig({ rev: cfg.rev, providers: [patch], ...(models ? { models } : {}) });
      toast(added.length ? `已保存「${label.trim() || id}」，启用 ${added.length} 个模型` : "服务商已保存");
      setApiKey("");
      setManual("");
      setPicked([]);
      for (const m of added) void testModel(m);
      onSaved?.(id);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSaving(false);
    }
  };

  const removeIt = async () => {
    if (!current) return;
    setSaving(true);
    try {
      const left = cfg.models.filter((m) => m.provider !== current.id);
      await saveAssistantConfig({
        rev: cfg.rev,
        providers: [{ id: current.id, remove: true }],
        ...(users.length ? { models: left } : {}),
      });
      toast(`已删除服务商「${providerName(current)}」`);
      setAsk(null);
      onDeleted?.();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSaving(false);
    }
  };

  const resetIt = async () => {
    if (!current) return;
    setSaving(true);
    try {
      await saveAssistantConfig({ rev: cfg.rev, providers: [{ id: current.id, reset: true }] });
      toast(`「${providerName(current)}」已恢复为服务器默认配置`);
      setAsk(null);
      setApiKey("");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    const target = chosen[0] ?? users[0]?.model;
    if (!target) return;
    setTesting(true);
    setTest(null);
    try {
      setTest(await testDraft(draft(), target));
    } finally {
      setTesting(false);
    }
  };

  const shown = (scanned ?? []).filter((m) => !filter.trim() || m.toLowerCase().includes(filter.trim().toLowerCase()));
  const title = current ? providerName(current) : label.trim() || "添加服务商";
  const k = current ? keyState(current) : null;

  return (
    <div className="pv-detail-card" role="group" aria-label={current ? `编辑服务商：${title}` : "添加服务商"}>
      <div className="pv-detail-head">
        <div className="pv-detail-head-top">
          <div className="pv-detail-ident">
            <span className="pv-detail-ic">
              {current ? (
                <ModelBrandIcon model={current.label || current.id} provider={current.protocol} size={18} />
              ) : (
                <AppWindow size={17} />
              )}
            </span>
            <div className="pv-detail-titles">
              <div className="pv-detail-title-row">
                <h3 className="truncate">{title}</h3>
              </div>
            </div>
          </div>
          <div className="pv-detail-head-actions">
            {current ? (
              <PocketButton
                size="sm"
                variant="danger"
                disabled={saving}
                data-testid="provider-detail-delete"
                onClick={() => (ask === "remove" ? void removeIt() : setAsk("remove"))}
              >
                <Trash2 size={13} />
                <span>{ask === "remove" ? "确认删除" : "删除"}</span>
              </PocketButton>
            ) : (
              <PocketButton size="sm" variant="ghost" onClick={onClose}>取消</PocketButton>
            )}
          </div>
        </div>
        {k ? (
          <div className="pv-detail-sub">
            <PocketBadge tone="neutral">{PROTOCOL_LABEL[protocol]}</PocketBadge>
            {current?.from === "server" ? <PocketBadge tone="sky">服务器默认</PocketBadge> : null}
            <span className={`pv-key${k.ok ? " ok" : " bad"}`}>
              <KeyRound size={11} />
              {k.text}
            </span>
            <PocketBadge tone="neutral">在用 {users.length} 个模型</PocketBadge>
          </div>
        ) : (
          <div className="pv-detail-sub">选择平台预设或填写兼容 API 地址与密钥</div>
        )}
      </div>

      {ask ? (
        <div className="inline-alert" role="alert">
          <div className="between wrap" style={{ gap: 8, width: "100%" }}>
            <span>
              {ask === "remove"
                ? users.length
                  ? `确认删除「${title}」？它名下的 ${users.length} 个模型也会从回退链移出。`
                  : `确认删除「${title}」？删除后将不再显示。`
                : `确认将「${title}」恢复为服务器原始配置？`}
            </span>
            <div className="row" style={{ gap: 6 }}>
              <PocketButton size="sm" variant="ghost" onClick={() => setAsk(null)}>取消</PocketButton>
              <PocketButton size="sm" variant="danger" disabled={saving} onClick={() => void (ask === "remove" ? removeIt() : resetIt())}>
                {ask === "remove" ? "确定删除" : "确定恢复"}
              </PocketButton>
            </div>
          </div>
        </div>
      ) : null}

      {!current ? (
        <div className="mm-field">
          <div className="mm-field-title">平台预设</div>
          <div className="mm-chips" role="radiogroup" aria-label="平台预设">
            {ALL_PROVIDER_PRESETS.map((item) => (
              <button key={item.id} type="button" role="radio" aria-checked={presetId === item.id} className={`mm-chip${presetId === item.id ? " on" : ""}`} onClick={() => applyPreset(item)}>
                {item.label}
              </button>
            ))}
            <button type="button" role="radio" aria-checked={presetId === "custom"} className={`mm-chip${presetId === "custom" ? " on" : ""}`} onClick={() => applyPreset("custom")}>
              自定义接口
            </button>
          </div>
        </div>
      ) : null}

      <div className="pv-grid">
        <div className="mm-field">
          <label className="mm-field-title" htmlFor={`pv-label-${id}`}>显示名称</label>
          <PocketInput id={`pv-label-${id}`} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={id || "例如 DeepSeek / 公司网关"} />
        </div>
        <div className="mm-field">
          <div className="mm-field-title">接口协议</div>
          <PocketSelect
            value={protocol}
            onValueChange={(v) => setProtocol(v as ModelProtocol)}
            options={(Object.keys(PROTOCOL_LABEL) as ModelProtocol[]).map((p) => ({ value: p, label: PROTOCOL_LABEL[p] }))}
          />
        </div>
      </div>

      <div className="mm-field">
        <label className="mm-field-title" htmlFor={`pv-url-${id}`}>API 地址 (Base URL)</label>
        <PocketInput id={`pv-url-${id}`} mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder={URL_HINTS[protocol]} spellCheck={false} />
        {urlError ? <div className="mm-field-error">{urlError}</div> : null}
      </div>

      {keyFree && !current?.key.set ? (
        <div className="mm-field-hint">本地服务（Ollama / LM Studio / MLX）默认免密钥。</div>
      ) : (
        <div className="mm-field">
          <label className="mm-field-title" htmlFor={`pv-key-${id}`}>API 密钥</label>
          <PocketInput
            id={`pv-key-${id}`}
            mono
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={current?.key.set ? `已有密钥 ··${current.key.hint ?? ""}，留空保持不变` : "粘贴 API Key"}
          />
        </div>
      )}

      <div>
        <button type="button" className="link-btn" aria-expanded={more} onClick={() => setMore((v) => !v)}>
          {more ? "收起高级选项" : "高级选项（代号与鉴权头）"}
        </button>
        {more ? (
          <div className="pv-grid" style={{ marginTop: 8 }}>
            <div className="mm-field">
              <label className="mm-field-title" htmlFor={`pv-id-${id}`}>服务商代号</label>
              <PocketInput
                id={`pv-id-${id}`}
                mono
                disabled={Boolean(current)}
                value={current ? current.id : idEdited ? manualId : id}
                onChange={(e) => {
                  setIdEdited(true);
                  setManualId(e.target.value.toLowerCase());
                }}
              />
              {idError ? <div className="mm-field-error">{idError}</div> : null}
            </div>
            <div className="mm-field">
              <div className="mm-field-title">鉴权头</div>
              <PocketSelect
                value={auth}
                onValueChange={(v) => setAuth(v as "" | ModelAuth)}
                options={[
                  { value: "", label: "按协议默认" },
                  { value: "bearer", label: "Bearer" },
                  { value: "x-api-key", label: "x-api-key" },
                  { value: "api-key", label: "api-key" },
                  { value: "x-goog-api-key", label: "x-goog-api-key" },
                  { value: "none", label: "不用密钥" },
                ]}
              />
            </div>
          </div>
        ) : null}
      </div>

      {/* Connected Models for this Provider */}
      <div className="pv-block">
        <div className="mm-head">
          <div>
            <div className="mm-field-title">模型管理</div>
            <div className="mm-field-hint">
              {current ? `已启用 ${users.length} 个模型，勾选或手动补充后立即进入回退链` : "填好地址和密钥会自动扫描上游模型"}
            </div>
          </div>
          <PocketButton size="sm" variant="soft" disabled={!canScan || scanning} onClick={() => void scan(false)}>
            {scanning ? <Loader2 size={13} className="mm-spin" /> : <CloudDownload size={13} />}
            <span>{scanning ? "扫描中" : "获取模型列表"}</span>
          </PocketButton>
        </div>

        {current && users.length > 0 ? (
          <div className="pv-active-models">
            {users.map((m) => (
              <div key={m.model} className="pv-active-model-row">
                <ModelBrandIcon model={m.model} provider={label || id} size={14} />
                <span className="mm-pick-name mono truncate">{m.model}</span>
                <PocketSwitch
                  checked
                  disabled={saving}
                  onCheckedChange={(v) => void toggleExistingModel(m.model, v)}
                  label={m.model}
                />
              </div>
            ))}
          </div>
        ) : null}

        {scanError ? (
          <div className="mm-field-error">
            拉取模型列表失败：{modelErrorText(scanError).title}
            {LOCAL_URL_RE.test(url.trim()) ? "（远程中继无法直连本机 127.0.0.1，请手动填写模型名）" : ""}
          </div>
        ) : null}

        {scanned && scanned.length ? (
          <>
            <div className="row" style={{ gap: 8, alignItems: "center" }}>
              <div className="grow" style={{ minWidth: 0 }}>
                <PocketInput
                  mono
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={`搜索 ${scanned.length} 个上游模型…`}
                  aria-label="搜索扫描到的模型"
                />
              </div>
              <PocketBadge tone="neutral">
                {filter.trim() ? `${shown.length} / ${scanned.length}` : `${scanned.length} 个`}
              </PocketBadge>
            </div>
            <div className="mm-pick-list xy-scan-list" role="group" aria-label="扫描到的模型">
              {shown.map((n) => {
                const inUse = usedNames.has(n);
                const on = picked.includes(n);
                const togglePick = () => {
                  if (inUse && current) {
                    void toggleExistingModel(n, false);
                    return;
                  }
                  setPicked((prev) => (prev.includes(n) ? prev.filter((x) => x !== n) : [...prev, n]));
                };
                return (
                  <div
                    key={n}
                    className={`mm-pick xy-scan-row${on ? " on" : ""}${inUse ? " in-use" : ""}`}
                    onClick={togglePick}
                  >
                    <PocketCheckbox
                      checked={inUse || on}
                      ariaLabel={inUse ? `${n} 已启用` : `勾选模型 ${n}`}
                      onCheckedChange={() => togglePick()}
                    />
                    <ModelBrandIcon model={n} provider={label || id} size={14} />
                    <span className="mm-pick-name">{n}</span>
                    {inUse ? <span className="mm-pick-tag">在用</span> : null}
                  </div>
                );
              })}
            </div>
          </>
        ) : null}

        <div className="mm-field">
          <label className="mm-field-title" htmlFor={`pv-manual-${id}`}>手动添加模型</label>
          <PocketInput
            id={`pv-manual-${id}`}
            mono
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            placeholder={firstPreset?.recommendedModel ?? "输入模型名，例如 deepseek-v4.1-flash"}
            spellCheck={false}
          />
        </div>

        {chosen.length ? (
          <div className="pv-chosen">
            <span className="pv-used">待启用 {chosen.length} 个</span>
            <span className="mm-pick-name grow">{chosen.join("、")}</span>
            <label className="row" style={{ gap: 6, cursor: "pointer" }}>
              <PocketSwitch checked={makeMain} onCheckedChange={setMakeMain} label="设为主模型" />
              <span>设为主模型</span>
            </label>
          </div>
        ) : null}
      </div>

      <div className="pv-detail-foot">
        <div className="row wrap" style={{ gap: 8 }}>
          <PocketButton size="sm" variant="soft" disabled={testing || !canScan || !(chosen[0] ?? users[0])} onClick={() => void runTest()}>
            {testing ? <Loader2 size={13} className="mm-spin" /> : <Sparkles size={13} />}
            <span>{testing ? "测试中…" : "测试连通"}</span>
          </PocketButton>
          {current?.from === "server" && cfg.edited ? (
            <PocketButton size="sm" variant="ghost" disabled={saving} onClick={() => setAsk("reset")}>
              <Server size={12.5} />
              <span>还原服务器配置</span>
            </PocketButton>
          ) : null}
          {test ? (
            test.ok ? (
              <span className="mm-test good">
                <Zap size={13} />
                <strong>已连通{speedLine(test) ? ` · ${speedLine(test)}` : ""}</strong>
              </span>
            ) : (
              <span className="mm-test bad">
                <span className="mm-test-title">未连通：{modelErrorText(test.error).title}</span>
              </span>
            )
          ) : null}
        </div>
        <PocketButton variant="primary" disabled={saving || Boolean(idError) || !HTTP.test(url.trim())} onClick={() => void save()}>
          {saving ? <Loader2 size={14} className="mm-spin" /> : <Save size={14} />}
          <span>{chosen.length ? "保存并启用" : current ? "保存更改" : "添加服务商"}</span>
        </PocketButton>
      </div>
    </div>
  );
}
