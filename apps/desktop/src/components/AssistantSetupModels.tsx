import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronRight, Cloud, Computer, Plus, RefreshCw, Server, Sparkles } from "lucide-react";
import {
  ACP_PICKER_INITIAL_VISIBLE_MODELS, ACP_PICKER_PAGE_INCREMENT, PROVIDER_PRESETS,
  acpCatalogIssue, acpIssueLabel, filterAndWindowAcpModels, formatAcpProbeStatus, formatUserModelDisplayName,
  type AcpHarnessInfoView, type AcpModelOptionView, type AssistantConfigView, type Device,
  type ModelRef, type OnboardingEngineChoice, type ProviderView,
} from "@herdr-pocket/protocol";
import { fetchAssistantProviderModels, getAcpModelsRetryAfterMs, loadAssistantConfig } from "../lib/assistant";
import { keyState, MAX_MODELS, providerName } from "../views/settings/modelTests";
import { VendorIcon } from "./MascotAndVendor";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PocketButton, PocketInput, PocketSelect } from "./PocketUI";
import { useAcpPopoverCatalog } from "./useAcpPopoverCatalog";
import { AssistantSetupService } from "./AssistantSetupService";
import "../styles/assistant-setup-models.css";

export interface AssistantSetupModelsProps {
  onDetail?: (navigation: { back(): void } | null) => void;
  onSaving?: (saving: boolean) => void;
  cfg: AssistantConfigView | null;
  onlineHosts: readonly Device[];
  deviceId: string;
  onDeviceChange: (id: string) => void;
  harnesses: readonly AcpHarnessInfoView[];
  scanning: boolean;
  onRefresh: () => void;
  selected: OnboardingEngineChoice | null;
  onSelect: (choice: OnboardingEngineChoice) => void;
  manual?: boolean;
  disabled?: boolean;
}

const sources = [
  { id: "acp", label: "电脑工具", Icon: Computer },
  { id: "builtin", label: "内置服务", Icon: Cloud },
  { id: "custom", label: "自定义", Icon: Server },
] as const;
type Source = typeof sources[number]["id"];
type Page = { kind: "list" } | { kind: "add" } | { kind: "models"; id: string };

function serviceSource(p: ProviderView): Source {
  if (p.id === "custom" || p.id.startsWith("custom-")) return "custom";
  const endpoint = (url: string) => url.trim().replace(/\/+$/, "");
  return PROVIDER_PRESETS.some(item => item.protocol === p.protocol && endpoint(item.baseUrl) === endpoint(p.baseUrl))
    ? "builtin" : "custom";
}

function cloudChoice(provider: ProviderView, ref: ModelRef): OnboardingEngineChoice {
  return {
    key: `cloud:${provider.id}::${ref.model}`, mode: "model", id: provider.id, providerId: provider.id,
    modelId: ref.model, name: formatUserModelDisplayName(ref.model), modelLabel: providerName(provider),
    recommended: false, ready: keyState(provider).ok, statusText: "已添加", apiModel: ref,
  };
}

function Row({ icon, title, hint, current, disabled, onClick, testId, modelId }: {
  icon: ReactNode; title: string; hint?: string; current?: string; disabled?: boolean;
  onClick: () => void; testId: string; modelId?: string;
}) {
  return <PocketButton variant="ghost" className="asm-row" disabled={disabled} onClick={onClick}
    data-testid={testId} data-model-id={modelId} aria-current={current ? "true" : undefined}>
    <span className="asm-icon" aria-hidden="true">{icon}</span>
    <span className="asm-title">{title}{hint && <small>{hint}</small>}</span>
    {current && <span className="asm-badge"><Check size={13} />{current}</span>}
    {modelId === undefined && !disabled && <ChevronRight aria-hidden="true" size={16} />}
  </PocketButton>;
}

function Back({ name, onBack, disabled }: { name: string; onBack: () => void; disabled?: boolean }) {
  return <div className="asm-path">
    <PocketButton className="asm-back" variant="ghost" size="sm" onClick={onBack}
      disabled={disabled} data-testid="setup-model-back"><ArrowLeft size={16} />返回</PocketButton>
    <strong className="truncate">{name}</strong>
  </div>;
}

function Refresh({ busy, disabled, onClick }: { busy: boolean; disabled?: boolean; onClick: () => void }) {
  return <PocketButton variant="soft" size="sm" disabled={busy || disabled} onClick={onClick} data-testid="setup-refresh">
    <RefreshCw size={14} />{busy ? "读取中" : "刷新"}
  </PocketButton>;
}

/** Only actual directory entries. Neither suggested seeds nor old selections are evidence of availability. */
function Models({ models, current, currentTag, onPick, locked, disabled }: {
  models: readonly AcpModelOptionView[];
  current?: string;
  currentTag: string;
  onPick: (id: string, name: string) => void;
  locked?: (id: string) => boolean;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(ACP_PICKER_INITIAL_VISIBLE_MODELS);
  const options = Array.from(new Map(models.filter(m => m.id.trim()).map(m => [m.id, {
    id: m.id, label: m.label?.trim() || formatUserModelDisplayName(m.id),
  }])).values());
  const { items, remainingCount } = filterAndWindowAcpModels(options, { query, limit, selectedId: current });
  return <>
    {(options.length > 1 || query) && <PocketInput type="search" value={query} data-testid="setup-model-search"
      aria-label="搜索模型" placeholder="搜索名称或模型 ID" onChange={e => {
        setQuery(e.target.value);
        setLimit(ACP_PICKER_INITIAL_VISIBLE_MODELS);
      }} onKeyDown={e => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        const match = items[0];
        if (match && items.length === 1 && !remainingCount && !disabled && !locked?.(match.id)) onPick(match.id, match.label);
      }} />}
    {options.length > 0 && !items.length && <p role="status">没有匹配的模型，请换个关键词。</p>}
    {items.map(({ id, label }) => <Row key={id} modelId={id} testId="setup-model-option"
      icon={<ModelBrandIcon model={id} />} title={label} hint={id !== label ? id : undefined}
      current={current === id ? currentTag : undefined} disabled={disabled || locked?.(id)}
      onClick={() => onPick(id, label)} />)}
    {remainingCount > 0 && <PocketButton variant="soft" size="sm" onClick={() => setLimit(n => n + ACP_PICKER_PAGE_INCREMENT)}>
      显示更多
    </PocketButton>}
  </>;
}

type Navigation = {
  page: Page;
  enter: (page: Page) => void;
  back: () => void;
  currentTag: string;
};

function Tools({ onlineHosts, deviceId, onDeviceChange, harnesses, scanning, onRefresh, selected, onSelect,
  disabled, page, enter, back, currentTag }: AssistantSetupModelsProps & Navigation) {
  const [retained, setRetained] = useState<string>();
  const online = onlineHosts.some(h => !deviceId || deviceId === h.id);
  const family = page.kind === "models" ? harnesses.find(h => h.id === page.id) : undefined;
  const { mergedHarnesses, effectiveLiveModelsByHarness, loadingModelsFor, loadHarnessModels, canSelectAcp } =
    useAcpPopoverCatalog({
      harnesses, activeDeviceId: deviceId || undefined,
      activePaneHarnessId: online && !scanning && family?.supportsModelSelect ? family.id : null,
    });
  const tools = mergedHarnesses.filter(h => h.probed && harnesses.some(raw => raw.id === h.id));
  const active = tools.find(h => h.id === family?.id);
  if (page.kind === "models" && (!active || !family || !online)) {
    return <><Back name="电脑工具" onBack={back} />
      <p role="status">{scanning ? "正在检查电脑上的工具…" : "这台电脑或工具已离线，请返回重新选择。"}</p></>;
  }
  if (active && family && online) {
    const issue = acpCatalogIssue(active);
    const loading = scanning || loadingModelsFor === active.id;
    const blocked = disabled || loading || !active.available || Boolean(issue);
    const current = selected?.harnessId === active.id ? selected.modelId : undefined;
    const models = family.supportsModelSelect ? effectiveLiveModelsByHarness[active.id] ?? [] : [];
    const refresh = async () => {
      if (!family.supportsModelSelect) return onRefresh();
      await loadHarnessModels(active.id, true);
      // A transient read can keep a previous directory in the shared catalog; do not report a fresh result.
      setRetained(getAcpModelsRetryAfterMs(active.id, deviceId || undefined) > 0 ? active.id : undefined);
    };
    const pick = (id: string, name: string) => {
      if (blocked || !canSelectAcp(active.id)) return;
      onSelect({
        key: "local:" + active.id, mode: "acp", id: active.id, harnessId: active.id, name: active.label,
        modelId: id, modelLabel: name, recommended: false, ready: true, statusText: "使用电脑工具",
      });
    };
    return <>
      <div className="asm-line">
        <Back name={active.label} onBack={back} />
        <Refresh busy={loading} disabled={disabled} onClick={() => void refresh()} />
      </div>
      {issue || !active.available ? <p role="alert">{issue ? acpIssueLabel(issue) : "电脑工具未就绪"}，请在电脑上处理后刷新。</p> : <>
        <Row testId="setup-model-auto" modelId="" title="自动" hint="跟随工具默认模型" icon={<Sparkles size={16} />}
          current={current === "" ? currentTag : undefined} onClick={() => pick("", "自动")} disabled={blocked} />
        {!loading && retained === active.id && models.length > 0 && <p role="status">本次未更新，仍显示上次读取的模型。</p>}
        {loading ? <p role="status">正在读取工具的模型…</p> : models.length
          ? <Models models={models} current={current} currentTag={currentTag} onPick={pick} disabled={blocked} />
          : <p role="status">{family.supportsModelSelect ? "暂未读取到模型列表，可以刷新重试。" : "这个工具只支持自动选择。"}</p>}
      </>}
    </>;
  }

  return <>
    {onlineHosts.length > 0 && <div className="asm-line">
      <div className="asm-host" data-testid="setup-host">
        <PocketSelect value={deviceId} placeholder="请选择在线电脑" disabled={disabled}
          ariaLabel="运行工具的电脑" onValueChange={onDeviceChange}
          options={[{ value: "", label: "自动选择在线电脑" }, ...onlineHosts.map(d => ({ value: d.id, label: d.name }))]} />
      </div>
      <Refresh busy={scanning} onClick={onRefresh} disabled={disabled || !online} />
    </div>}
    {!online ? <p role="status">{onlineHosts.length ? "原电脑不在线，请重新选择电脑。" : "没有在线电脑。请先连接电脑，或改用其他服务。"}</p>
      : scanning ? <p role="status">正在检查电脑上的工具…</p>
      : !tools.length ? <p role="status">没有检测到工具。确认电脑已连接后重试。</p>
      : tools.map(tool => {
        const issue = acpCatalogIssue(tool);
        const status = formatAcpProbeStatus(tool);
        return <Row key={tool.id} testId={"setup-harness-" + tool.id}
          icon={<VendorIcon harness={tool.id} isShell={false} size={18} />} title={tool.label}
          current={tool.available && !issue && selected?.harnessId === tool.id ? currentTag : undefined}
          hint={issue && !status.isMissing ? acpIssueLabel(issue) : !tool.available ? status.detailLabel :
            selected?.harnessId === tool.id ? selected.modelLabel : undefined}
          disabled={disabled || !tool.available || Boolean(issue)} onClick={() => enter({ kind: "models", id: tool.id })} />;
      })}
  </>;
}

function ProviderModels({ provider, cfg, selected, onSelect, disabled, back, currentTag }: {
  provider: ProviderView; cfg: AssistantConfigView; back: () => void; currentTag: string;
} & Pick<AssistantSetupModelsProps, "selected" | "onSelect" | "disabled">) {
  const [extra, setExtra] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const configured = cfg.models.filter(m => m.provider === provider.id);
  const refs = new Map(configured.map(m => [m.model, m]));
  const full = cfg.models.length >= MAX_MODELS;
  const current = selected?.providerId === provider.id ? selected.modelId : undefined;
  const ready = keyState(provider).ok;
  const refresh = async () => {
    setBusy(true);
    setNotice("");
    setExtra([]);
    try {
      const list = await fetchAssistantProviderModels(provider.id);
      setExtra(list);
      if (!list.length) setNotice("服务没有返回模型列表，可以刷新重试。");
    } catch {
      setNotice("读取失败，请检查服务后刷新。已添加的模型仍可选择。");
    } finally {
      setBusy(false);
    }
  };
  return <>
    <div className="asm-line">
      <Back name={providerName(provider)} onBack={back} />
      <Refresh busy={busy} disabled={disabled || !ready} onClick={() => void refresh()} />
    </div>
    {!ready ? <p role="alert">缺少密钥，请先在设置中补全这个服务。</p> : <>
      {notice && <p role="status">{notice}</p>}
      {!busy && !notice && (current && !refs.has(current) && !extra.includes(current)
        ? <p role="status">{currentTag}：{current}。刷新可重新读取服务列表。</p>
        : !refs.size && !extra.length && <p role="status">还未添加模型，刷新以读取服务的模型列表。</p>)}
      {full && <p role="status">模型顺位已满，请先在设置中腾出空位，或选择已添加的模型。</p>}
      <Models models={[...new Set([...refs.keys(), ...extra])].map(id => ({ id }))}
        current={current} currentTag={currentTag}
        locked={id => full && !refs.has(id)} disabled={disabled || busy}
        onPick={id => onSelect(cloudChoice(provider, refs.get(id) ?? { provider: provider.id, model: id }))} />
    </>}
  </>;
}

export function AssistantSetupModels(props: AssistantSetupModelsProps) {
  const { cfg, selected, onSelect, disabled, deviceId, onlineHosts } = props;
  const selectedService = cfg?.providers.find(p => p.id === selected?.providerId);
  const [source, setSource] = useState<Source>(() => selectedService ? serviceSource(selectedService)
    : !onlineHosts.length && cfg?.providers.length ? serviceSource(cfg.providers[0]!) : "acp");
  const [page, setPage] = useState<Page>({ kind: "list" });
  const [reloading, setReloading] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const origin = useRef<string>("");
  const currentTag = (props.manual ?? !selected?.recommended) ? "已选" : "推荐";
  const enter = (next: Page) => {
    origin.current = (document.activeElement as HTMLElement | null)?.dataset.testid ?? "";
    setPage(next);
  };
  const back = () => setPage({ kind: "list" });
  useLayoutEffect(() => {
    if (page.kind !== "list") root.current?.querySelector<HTMLButtonElement>(".asm-back")?.focus();
    else if (origin.current) {
      const previous = [...root.current?.querySelectorAll<HTMLButtonElement>("button") ?? []]
        .find(node => node.dataset.testid === origin.current);
      previous?.focus();
      origin.current = "";
    }
  }, [page]);
  // A drill-down owns the single back affordance, including Escape in a dialog.
  const { onDetail } = props;
  useLayoutEffect(() => {
    if (page.kind === "list" || !onDetail) return;
    onDetail({ back: () => setPage({ kind: "list" }) });
    return () => onDetail(null);
  }, [page.kind, onDetail]);
  const nav = { enter, back, currentTag, page };
  const provider = page.kind === "models" ? cfg?.providers.find(p => p.id === page.id) : undefined;
  const services = cfg?.providers.filter(p => serviceSource(p) === source) ?? [];
  return <div className="asm" data-testid="setup-models" ref={root}>
    {page.kind === "list" && <div className="asm-sources" role="group" aria-label="模型来源">
      {sources.map(({ id, label, Icon }) => <PocketButton key={id} size="sm" data-testid={"setup-source-" + id}
        disabled={disabled} variant="ghost" aria-pressed={source === id} onClick={() => setSource(id)}>
        <Icon size={15} />{label}
      </PocketButton>)}
    </div>}
    {source === "acp" ? <Tools key={deviceId} {...props} {...nav} />
      : page.kind !== "list" && (!cfg || (page.kind === "models" && !provider))
        ? <><Back name="模型服务" onBack={back} /><p role="status">服务设置已更改，请返回重新选择。</p></>
      : !cfg ? <div className="asm-line"><p role="status">尚未读取服务设置。</p>
        <PocketButton size="sm" variant="soft" data-testid="setup-reload-services" disabled={reloading || disabled} onClick={async () => {
          setReloading(true);
          try { await loadAssistantConfig(); } finally { setReloading(false); }
        }}>重试</PocketButton></div>
      : page.kind === "add" ? <AssistantSetupService onSaving={props.onSaving} cfg={cfg} builtin={source === "builtin"} disabled={disabled}
        onBack={back} onSaved={(p, model) => onSelect(cloudChoice(p, { provider: p.id, model }))} />
      : provider ? <ProviderModels key={JSON.stringify([provider.id, cfg.rev])}
        provider={provider} cfg={cfg} selected={selected} onSelect={onSelect} disabled={disabled} back={back} currentTag={currentTag} />
      : <>
        {!services.length && <p role="status">{source === "builtin" ? "选择内置平台，填入自己的密钥。" : "使用自己的模型接口，或连接本地服务。"}</p>}
        {services.map(p => <Row key={p.id} testId={"setup-provider-" + p.id} title={providerName(p)}
          hint={!keyState(p).ok ? "缺少密钥" : p.id !== providerName(p) ? p.id : undefined}
          icon={<ModelBrandIcon provider={p.id} label={p.label} size={18} />}
          current={keyState(p).ok && selected?.providerId === p.id ? currentTag : undefined} disabled={disabled}
          onClick={() => enter({ kind: "models", id: p.id })} />)}
        <PocketButton data-testid="setup-add-provider" variant="soft" disabled={disabled} onClick={() => enter({ kind: "add" })}>
          <Plus size={16} />添加{source === "builtin" ? "内置" : "自定义"}服务
        </PocketButton>
      </>}
  </div>;
}
