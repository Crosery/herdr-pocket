import { useEffect, useMemo, useState } from "react";
import { Brain, Check, ChevronDown, Cloud, Laptop, RefreshCw, Route } from "lucide-react";
import {
  formatEffortLabel, formatUserModelDisplayName,
  type AcpHarnessInfoView, type AcpModelOptionView, type AssistantConfigView, type Device,
} from "@herdr-pocket/protocol";
import { assistantConfigStore, fetchAcpHarnesses, fetchAcpModels, fetchAssistantProviderModels, loadAssistantConfig } from "../lib/assistant";
import { resolveCleanHarnessDisplayLabel } from "../lib/modelLabelPolish";
import { isMockServer } from "../lib/mock";
import { liveStore, settingsStore } from "../lib/store";
import { PocketButton, PocketIconButton, PocketInput, PocketSelect, type SelectOption } from "./PocketUI";
import { PocketModelPopover } from "./PocketMotion";
import type { BotChatModel, BotThinkingEffort, CollabBotHeader, CollabBotChanges } from "./collabBotClient";

const effortLabels: Record<BotThinkingEffort, string> = {
  default: "默认", low: "低", medium: "中", high: "高", xhigh: "极高",
};
const efforts = Object.entries(effortLabels).map(([value, label]) => ({ value, label }));
const channels = [
  { value: "follow_main", label: "跟随主助理" },
  { value: "cloud", label: "独立云端模型" },
  { value: "acp", label: "指定电脑 · ACP" },
];

export interface MainAssistantModelSummary {
  kind: "acp" | "cloud" | "none";
  modeLabel: string;
  primaryLabel: string;
  detail: string;
  effortLabel?: string;
}

export function describeMainAssistantModel(
  config: AssistantConfigView | null | undefined,
  devices?: Readonly<Record<string, Device>>,
): MainAssistantModelSummary | null {
  if (!config) return null;
  if (config.executionMode === "acp" && config.acp?.harness) {
    const primaryLabel = resolveCleanHarnessDisplayLabel({
      id: config.acp.harness,
      model: config.acp.model,
      fallback: config.acp.harness,
    });
    const pinnedDev = config.acp.deviceId && devices ? devices[config.acp.deviceId] : undefined;
    const hostLabel = pinnedDev ? (pinnedDev.name || pinnedDev.id) : config.acp.deviceId ? "指定电脑" : "自动择优电脑";
    const failoverLabel = config.autoFailover !== false ? "自动容灾已开" : "仅主引擎";
    const effortLabel = config.acp.effort ? formatEffortLabel(config.acp.effort) : undefined;
    return {
      kind: "acp",
      modeLabel: "本地引擎 · ACP",
      primaryLabel,
      detail: [hostLabel, failoverLabel, ...(effortLabel ? [`思考 ${effortLabel}`] : [])].join(" · "),
      ...(effortLabel ? { effortLabel } : {}),
    };
  }
  const primary = config.models?.[0];
  if (primary?.model) {
    const providerLabel = config.providers?.find(p => p.id === primary.provider)?.label || primary.provider;
    const primaryLabel = formatUserModelDisplayName(primary.model, { fallback: primary.model });
    const effortLabel = primary.effort ? formatEffortLabel(primary.effort) : undefined;
    const backupLabel = config.models.length > 1 ? `共 ${config.models.length} 个模型顺位` : "单云端模型";
    return {
      kind: "cloud",
      modeLabel: "云端模型",
      primaryLabel,
      detail: [providerLabel, backupLabel, ...(effortLabel ? [`思考 ${effortLabel}`] : [])].filter(Boolean).join(" · "),
      ...(effortLabel ? { effortLabel } : {}),
    };
  }
  return {
    kind: "none",
    modeLabel: "暂未设置",
    primaryLabel: "主助理暂未设置模型",
    detail: "可前往模型设置选择主助理模型，或切换上方执行方式为这位助理单独指定。",
  };
}

export function modelName(model: BotChatModel) {
  if (model.executionMode === "follow_main") return "跟随主助理";
  if (model.executionMode === "cloud") return model.model;
  return resolveCleanHarnessDisplayLabel({ id: model.acpHarness, model: model.acpModel, fallback: model.acpModel });
}

export function switchBotChannel(current: BotChatModel, mode: BotChatModel["executionMode"]): BotChatModel {
  if (current.executionMode === mode) return current;
  const shared = { thinkingEffort: current.thinkingEffort, enabled: current.enabled };
  if (mode === "cloud") return { ...shared, executionMode: mode, providerId: "", model: "" };
  if (mode === "acp") return { ...shared, executionMode: mode, acpDeviceId: "", acpHarness: "", acpModel: "" };
  return { ...shared, executionMode: mode };
}

export function canApplyBotModel(model: BotChatModel): boolean {
  if (model.executionMode === "cloud") return !!(model.providerId && model.model.trim());
  if (model.executionMode === "acp") return !!(model.acpDeviceId && model.acpHarness.trim() && model.acpModel.trim());
  return model.executionMode === "follow_main";
}

type Choice = { value: BotChatModel; change: (next: BotChatModel) => void };

function FollowMainSummary({ mainInfo }: { mainInfo: MainAssistantModelSummary | null }) {
  const Icon = mainInfo?.kind === "acp" ? Laptop : mainInfo?.kind === "cloud" ? Cloud : Route;
  return (
    <div
      className="cb-field"
      data-testid="collab-follow-main-summary"
      style={{
        background: "var(--surface-2)",
        borderRadius: 12,
        padding: "10px 12px",
        border: "1px solid var(--line-soft)",
      }}
    >
      <div className="cb-line" style={{ gap: 6 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
          <Icon size={15} style={{ flex: "none", color: "var(--accent-text)" }} />
          <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {mainInfo ? mainInfo.primaryLabel : "正在同步主助理模型…"}
          </strong>
        </span>
        {mainInfo && (
          <span
            style={{
              flex: "none",
              fontSize: "calc(11px * var(--ts, 1))",
              padding: "2px 8px",
              borderRadius: 999,
              background: "var(--accent-soft)",
              color: "var(--accent-text)",
              fontWeight: 550,
            }}
          >
            {mainInfo.modeLabel}
          </span>
        )}
      </div>
      {mainInfo && <small>{mainInfo.detail}</small>}
      <small>与主助理共用当前引擎、健康主机和自动容灾；如需固定为这位助理使用别的模型，可在上方切换执行方式。</small>
    </div>
  );
}

function EffortField({ value, change, mainEffortLabel }: Choice & { mainEffortLabel?: string }) {
  const followHint = value.executionMode === "follow_main" && value.thinkingEffort === "default" && mainEffortLabel
    ? `只调整这位助理。默认沿用主助理当前设置（${mainEffortLabel}）。`
    : "只调整这位助理。默认沿用所选模型的设置。";
  return <div className="cb-field"><span>推理强度</span>
    <PocketSelect ariaLabel="推理强度" value={value.thinkingEffort} options={efforts} prefixIcon={<Brain size={16} />}
      onValueChange={thinkingEffort => change({ ...value, thinkingEffort: thinkingEffort as BotThinkingEffort })} />
    <small>{followHint}</small>
  </div>;
}

function ModelNameField({ value, choices, change, refresh, pending }: {
  value: string; choices: SelectOption[]; change: (name: string) => void; refresh: () => void; pending: boolean;
}) {
  return <div className="cb-field"><span>模型</span>
    <div className="cb-line">
      {choices.length ? <PocketSelect value={choices.some(m => m.value === value) ? value : ""} options={choices}
        placeholder="从可用模型选择" ariaLabel="可用模型" onValueChange={change} /> : <small>可以直接填写模型标识</small>}
      <PocketIconButton aria-label="刷新模型列表" tooltip="刷新模型列表" disabled={pending} onClick={refresh}>
        <RefreshCw size={16} className={pending ? "cb-spin" : undefined} />
      </PocketIconButton>
    </div>
    <PocketInput aria-label="模型标识" autoComplete="off" spellCheck={false} value={value}
      placeholder="填写完整模型标识" onChange={e => change(e.currentTarget.value)} />
  </div>;
}

function CloudFields({ value, change }: Choice & { value: Extract<BotChatModel, { executionMode: "cloud" }> }) {
  const config = assistantConfigStore.use(s => s.config);
  const mock = settingsStore.use(s => isMockServer(s.server));
  useEffect(() => { if (!mock && !config?.providers.length) void loadAssistantConfig(); }, [mock]);
  const choices = (config?.providers ?? [])
    .map(p => ({ value: p.id, label: p.label || p.id }));
  const [models, setModels] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const provider = value.providerId;
  const saved = config?.models.filter(m => m.provider === provider).map(m => m.model) ?? [];
  const available = Array.from(new Set([...saved, ...models])).map(label => ({ value: label, label }));
  const refresh = async () => {
    if (!provider) return;
    setPending(true);
    try { setError(""); setModels(await fetchAssistantProviderModels(provider)); }
    catch { setError("没有读到模型列表，可以手动填写标识。"); }
    finally { setPending(false); }
  };
  useEffect(() => {
    if (!provider || mock) return;
    let active = true;
    setPending(true);
    setError("");
    void fetchAssistantProviderModels(provider)
      .then(list => { if (active) setModels(list); })
      .catch(() => { if (active && !saved.length) setError("没有读到模型列表，可以手动填写标识。"); })
      .finally(() => { if (active) setPending(false); });
    return () => { active = false; };
  }, [provider, mock]);
  return <>
    <div className="cb-field"><span>服务商</span>
      <PocketSelect ariaLabel="云端服务商" value={provider} options={choices} disabled={!choices.length}
        prefixIcon={<Cloud size={16} />} placeholder="选择已保存的服务商"
        onValueChange={providerId => change({ ...value, providerId, model: "" })} />
      {!choices.length && <small>请先在模型设置中保存服务商，或选择跟随主助理。</small>}
    </div>
    {provider && <ModelNameField value={value.model} choices={available} refresh={refresh} pending={pending}
      change={model => change({ ...value, model })} />}
    {error && <small role="status">{error}</small>}
  </>;
}

function DeviceFields({ value, change }: Choice & { value: Extract<BotChatModel, { executionMode: "acp" }> }) {
  const devices = liveStore.use(s => s.devices);
  const online = Object.values(devices).filter(d => d.online && d.kind === "host").map(d => ({ value: d.id, label: d.name || d.id }));
  const { acpDeviceId: id, acpHarness: engine } = value;
  const connected = online.some(d => d.value === id);
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [catalog, setCatalog] = useState<AcpModelOptionView[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  useEffect(() => {
    setCatalog([]);
    setError("");
    if (!connected) { setHarnesses([]); return; }
    let current = true;
    setPending(true);
    void (async () => {
      const result = await fetchAcpHarnesses(id, refresh > 0);
      if (!current || result.deviceId !== id) return;
      const ready = result.harnesses.filter(h => h.available && !h.authRequired);
      setHarnesses(ready);
      const entry = ready.find(h => h.id === engine);
      if (!entry) return;
      setCatalog(entry.models ?? []);
      const next = await fetchAcpModels(engine, id, refresh > 0);
      if (current && next.deviceId === id && next.harness === engine && next.models.length) setCatalog(next.models);
    })().catch(() => { if (current) setError("暂时无法读取这台电脑的目录，请重试。"); })
      .finally(() => { if (current) setPending(false); });
    return () => { current = false; };
  }, [connected, id, engine, refresh]);
  return <>
    <div className="cb-field"><span>执行电脑</span>
      <PocketSelect ariaLabel="执行电脑" options={online} value={id} disabled={!online.length} prefixIcon={<Laptop size={16} />}
        placeholder="明确选择一台在线电脑" onValueChange={acpDeviceId => change({ ...value, acpDeviceId, acpHarness: "", acpModel: "" })} />
      {!connected && <small>{id ? "指定电脑不在线，不会改用别的电脑。" : online.length ? "不会自动选择电脑。" : "没有在线电脑，请先连接。"}</small>}
    </div>
    {connected && <>
      <div className="cb-field"><span>本地引擎</span>
        <div className="cb-line">
          <PocketSelect ariaLabel="本地引擎" value={engine} disabled={!harnesses.length}
            options={harnesses.map(h => ({ value: h.id, label: resolveCleanHarnessDisplayLabel({ id: h.id, label: h.label, models: h.models, fallback: h.id }) }))}
            placeholder={pending ? "正在查找引擎" : "选择可用引擎"}
            onValueChange={acpHarness => change({ ...value, acpHarness, acpModel: "" })} />
          <PocketIconButton aria-label="刷新引擎列表" tooltip="刷新引擎列表" disabled={pending} onClick={() => setRefresh(n => n + 1)}>
            <RefreshCw size={16} className={pending ? "cb-spin" : undefined} />
          </PocketIconButton>
        </div>
        {!pending && !harnesses.length && <small>暂时没有可用引擎，请检查安装和登录状态。</small>}
      </div>
      {engine && <ModelNameField value={value.acpModel} pending={pending} refresh={() => setRefresh(n => n + 1)}
        choices={catalog.map(m => ({ value: m.id, label: m.label || m.id }))} change={acpModel => change({ ...value, acpModel })} />}
    </>}
    {error && <small role="status">{error}</small>}
  </>;
}

export function CollabModelFields({ value, change, part }: Choice & { part?: "model" | "effort" }) {
  const loaded = assistantConfigStore.use(s => s.loaded);
  const config = assistantConfigStore.use(s => s.config);
  const devices = liveStore.use(s => s.devices);
  useEffect(() => { if (!loaded) void loadAssistantConfig(); }, [loaded]);
  const mainInfo = useMemo(() => describeMainAssistantModel(config, devices), [config, devices]);
  return <>
    {part !== "effort" && <>
      <div className="cb-field"><span>执行方式</span>
        <PocketSelect ariaLabel="执行方式" value={value.executionMode} options={channels} prefixIcon={<Route size={16} />}
          onValueChange={mode => change(switchBotChannel(value, mode as BotChatModel["executionMode"]))} />
      </div>
      {value.executionMode === "follow_main" && <FollowMainSummary mainInfo={mainInfo} />}
      {value.executionMode === "cloud" && <CloudFields value={value} change={change} key={value.providerId} />}
      {value.executionMode === "acp" && <DeviceFields value={value} change={change} key={value.acpDeviceId} />}
    </>}
    {part !== "model" && <EffortField value={value} change={change} mainEffortLabel={mainInfo?.effortLabel} />}
  </>;
}

export function CollabBotModelControls({ settings, save, disabled }: {
  settings: CollabBotHeader; save: (patch: CollabBotChanges) => Promise<void>; disabled: boolean;
}) {
  const [part, setPart] = useState<"model" | "effort" | null>(null);
  const [draft, setDraft] = useState(settings.chatModel);
  const [revision, setRevision] = useState(settings.profile.revision);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const loaded = assistantConfigStore.use(s => s.loaded);
  const config = assistantConfigStore.use(s => s.config);
  const devices = liveStore.use(s => s.devices);
  useEffect(() => {
    if (settings.chatModel.executionMode === "follow_main" && !loaded) void loadAssistantConfig();
  }, [settings.chatModel.executionMode, loaded]);
  const mainInfo = useMemo(() => describeMainAssistantModel(config, devices), [config, devices]);
  const label = useMemo(() => modelName(settings.chatModel), [settings.chatModel]);
  const triggerModelText = settings.chatModel.executionMode === "follow_main" && mainInfo && mainInfo.kind !== "none"
    ? `${label} · ${mainInfo.primaryLabel}`
    : label;
  const outdated = part !== null && settings.profile.revision !== revision;
  async function apply() {
    if (busy || disabled || outdated || !canApplyBotModel(draft)) return;
    setBusy(true);
    try {
      await save(part === "effort" ? { revision, thinkingEffort: draft.thinkingEffort } : { revision, ...draft });
      setPart(null);
    } catch (e) { setError(e instanceof Error ? e.message : "未能切换模型"); }
    finally { setBusy(false); }
  }
  return <div className="cb-model-combo" data-testid="collab-model-combo">
    {(["model", "effort"] as const).map(key => {
      const model = key === "model";
      const title = model ? "切换助理模型" : "调整推理强度";
      const ariaText = model ? label : effortLabels[settings.chatModel.thinkingEffort];
      const displayText = model ? triggerModelText : effortLabels[settings.chatModel.thinkingEffort];
      const Icon = !model ? Brain : settings.chatModel.executionMode === "acp" ? Laptop : settings.chatModel.executionMode === "cloud" ? Cloud : Route;
      return <PocketModelPopover key={key} title={title} open={part === key}
        onOpenChange={open => {
          if (busy) return;
          if (open) { setDraft(settings.chatModel); setRevision(settings.profile.revision); setError(""); }
          setPart(open ? key : null);
        }} trigger={
          <PocketButton variant="ghost" className={"cb-model-trigger is-" + key} disabled={disabled}
            aria-label={title + "，当前" + ariaText} title={title + " · " + displayText}>
            <Icon size={16} /><span>{displayText}</span><ChevronDown size={12} />
          </PocketButton>
        }>
        <div className="cb-scroll cb-fields">
          <CollabModelFields value={draft} change={setDraft} part={key} />
        </div>
        {outdated ? <small className="cb-error" role="alert">档案刚有更新，请取消后重新选择。</small>
          : error && <small className="cb-error" role="alert">{error}</small>}
        <div className="cb-actions">
          <PocketButton variant="ghost" disabled={busy} onClick={() => setPart(null)}>取消</PocketButton>
          <PocketButton disabled={!canApplyBotModel(draft) || busy || disabled || outdated} onClick={apply}><Check size={16} />应用</PocketButton>
        </div>
      </PocketModelPopover>;
    })}
  </div>;
}
