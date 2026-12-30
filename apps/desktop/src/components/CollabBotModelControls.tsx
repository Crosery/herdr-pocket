import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Brain, Check, ChevronDown, Cloud, Laptop, RefreshCw, Route } from "lucide-react";
import {
  acpCatalogIssue, formatEffortLabel, formatUserModelDisplayName, mergeAcpHarnessModelChoices,
  type AcpHarnessInfoView, type AcpModelOptionView, type AgentQuotaBar, type AssistantConfigView, type Device, type ModelRef,
} from "@herdr-pocket/protocol";
import {
  assistantConfigStore, fetchAcpHarnesses, fetchAcpModels, fetchAssistantProviderModels,
  getCachedAcpHarnesses, getCachedAcpModelsMap, loadAssistantConfig, useAcpModelsCacheVersion,
} from "../lib/assistant";
import { fetchHostQuotas, useHostQuotas } from "../lib/hostQuotasStore";
import { resolveCleanHarnessDisplayLabel } from "../lib/modelLabelPolish";
import { isMockServer } from "../lib/mock";
import { liveStore, settingsStore } from "../lib/store";
import { openSettingsFrame } from "../shell/shellStore";
import { AssistantUnifiedModelPopover } from "./AssistantUnifiedModelPopover";
import { EffortSliderControl } from "./EffortSliderControl";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { composerClearance, PocketArrival } from "./PocketMotion";
import { overlayStore, PocketButton, PocketIconButton, PocketInput, PocketSelect, type SelectOption } from "./PocketUI";
import type { BotChatModel, BotThinkingEffort, CollabBotChanges, CollabBotHeader } from "./collabBotClient";
import "../styles/chat-tools.css";
import "../styles/collab-model-popover.css";

const effortLabels: Record<BotThinkingEffort, string> = {
  default: "默认", low: "低", medium: "中", high: "高", xhigh: "极高",
};
const efforts = Object.entries(effortLabels).map(([value, label]) => ({ value, label }));
const BOT_EFFORT_SLIDER_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh"];
const channels = [
  { value: "follow_main", label: "跟随主助理" },
  { value: "cloud", label: "独立云端模型" },
  { value: "acp", label: "指定电脑 · ACP" },
];
const POPOVER_INSET_PX = 12;
const POPOVER_GAP_PX = 8;
/** Minimum upward clearance required before applying composer-card rise; below this, Radix flips cleanly. */
const MIN_UPWARD_POPOVER_CLEARANCE_PX = 240;

export interface MainAssistantModelSummary {
  kind: "acp" | "cloud" | "none";
  modeLabel: string;
  primaryLabel: string;
  detail: string;
  effortLabel?: string;
}

export function normalizeBotThinkingEffort(effort?: string): BotThinkingEffort {
  const clean = (effort ?? "").trim().toLowerCase();
  if (!clean || clean === "default") return "default";
  if (clean === "low" || clean === "medium" || clean === "high" || clean === "xhigh") return clean;
  if (clean === "max" || clean === "ultra" || clean === "persistent") return "xhigh";
  if (clean === "minimal" || clean === "none" || clean === "off") return "low";
  return "default";
}

export function resolveCollabAcpHostId(
  model: BotChatModel,
  mainConfig: AssistantConfigView | null | undefined,
  devices: Readonly<Record<string, Device>>,
): string {
  const onlineHosts = Object.values(devices).filter((d) => d.kind === "host" && d.online);
  if (model.executionMode === "acp" && model.acpDeviceId && onlineHosts.some((d) => d.id === model.acpDeviceId)) {
    return model.acpDeviceId;
  }
  const mainDeviceId = mainConfig?.acp?.deviceId;
  if (mainDeviceId && onlineHosts.some((d) => d.id === mainDeviceId)) {
    return mainDeviceId;
  }
  return onlineHosts[0]?.id ?? "";
}

export function buildCollabHarnessQuotaBadges(
  quotas: readonly AgentQuotaBar[],
): Record<string, { label: string; tone?: "ok" | "warn" | "danger" }> {
  const bestRemaining = new Map<string, number>();
  for (const bar of quotas) {
    if (!bar || typeof bar.usedPct !== "number" || !Number.isFinite(bar.usedPct)) continue;
    const rawKey = (bar.originProvider || bar.source || bar.provider || "").trim().toLowerCase();
    if (!rawKey) continue;
    const harnessKey = rawKey.includes("claude") || rawKey === "anthropic"
      ? "claude"
      : rawKey.includes("codex") || rawKey === "openai"
        ? "codex"
        : rawKey.includes("gemini") || rawKey === "google"
          ? "gemini"
          : rawKey.includes("antigravity") || rawKey === "agy"
            ? "antigravity"
            : rawKey;
    const remPct = Math.max(0, Math.min(100, Math.round(100 - bar.usedPct)));
    const prev = bestRemaining.get(harnessKey);
    if (prev === undefined || remPct < prev) {
      bestRemaining.set(harnessKey, remPct);
    }
  }
  const out: Record<string, { label: string; tone?: "ok" | "warn" | "danger" }> = {};
  for (const [harnessKey, remPct] of bestRemaining.entries()) {
    const tone: "ok" | "warn" | "danger" = remPct <= 10 ? "danger" : remPct <= 25 ? "warn" : "ok";
    out[harnessKey] = { label: `余 ${remPct}%`, tone };
  }
  return out;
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
    const providerLabel = config.providers?.find((p) => p.id === primary.provider)?.label || primary.provider;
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
    detail: "可前往模型设置选择主助理模型，或直接为这位助理指定模型。",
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
    <div className="cb-field" data-testid="collab-follow-main-summary" style={{ background: "var(--surface-2)", borderRadius: 12, padding: "10px 12px", border: "1px solid var(--line-soft)" }}>
      <div className="cb-line" style={{ gap: 6 }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
          <Icon size={15} style={{ flex: "none", color: "var(--accent-text)" }} />
          <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{mainInfo ? mainInfo.primaryLabel : "正在同步主助理模型…"}</strong>
        </span>
        {mainInfo && (
          <span style={{ flex: "none", fontSize: "calc(11px * var(--ts, 1))", padding: "2px 8px", borderRadius: 999, background: "var(--accent-soft)", color: "var(--accent-text)", fontWeight: 550 }}>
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
      onValueChange={(thinkingEffort) => change({ ...value, thinkingEffort: thinkingEffort as BotThinkingEffort })} />
    <small>{followHint}</small>
  </div>;
}

function ModelNameField({ value, choices, change, refresh, pending }: {
  value: string; choices: SelectOption[]; change: (name: string) => void; refresh: () => void; pending: boolean;
}) {
  return <div className="cb-field"><span>模型</span>
    <div className="cb-line">
      {choices.length ? <PocketSelect value={choices.some((m) => m.value === value) ? value : ""} options={choices}
        placeholder="从可用模型选择" ariaLabel="可用模型" onValueChange={change} /> : <small>可以直接填写模型标识</small>}
      <PocketIconButton aria-label="刷新模型列表" tooltip="刷新模型列表" disabled={pending} onClick={refresh}>
        <RefreshCw size={16} className={pending ? "cb-spin" : undefined} />
      </PocketIconButton>
    </div>
    <PocketInput aria-label="模型标识" autoComplete="off" spellCheck={false} value={value}
      placeholder="填写完整模型标识" onChange={(e) => change(e.currentTarget.value)} />
  </div>;
}

function CloudFields({ value, change }: Choice & { value: Extract<BotChatModel, { executionMode: "cloud" }> }) {
  const config = assistantConfigStore.use((s) => s.config);
  const mock = settingsStore.use((s) => isMockServer(s.server));
  useEffect(() => { if (!mock && !config?.providers.length) void loadAssistantConfig(); }, [mock]);
  const choices = (config?.providers ?? []).map((p) => ({ value: p.id, label: p.label || p.id }));
  const [models, setModels] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const provider = value.providerId;
  const saved = config?.models.filter((m) => m.provider === provider).map((m) => m.model) ?? [];
  const available = Array.from(new Set([...saved, ...models])).map((label) => ({ value: label, label }));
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
      .then((list) => { if (active) setModels(list); })
      .catch(() => { if (active && !saved.length) setError("没有读到模型列表，可以手动填写标识。"); })
      .finally(() => { if (active) setPending(false); });
    return () => { active = false; };
  }, [provider, mock]);
  return <>
    <div className="cb-field"><span>服务商</span>
      <PocketSelect ariaLabel="云端服务商" value={provider} options={choices} disabled={!choices.length}
        prefixIcon={<Cloud size={16} />} placeholder="选择已保存的服务商"
        onValueChange={(providerId) => change({ ...value, providerId, model: "" })} />
      {!choices.length && <small>请先在模型设置中保存服务商，或选择跟随主助理。</small>}
    </div>
    {provider && <ModelNameField value={value.model} choices={available} refresh={refresh} pending={pending}
      change={(model) => change({ ...value, model })} />}
    {error && <small role="status">{error}</small>}
  </>;
}

function DeviceFields({ value, change }: Choice & { value: Extract<BotChatModel, { executionMode: "acp" }> }) {
  const devices = liveStore.use((s) => s.devices);
  const online = Object.values(devices).filter((d) => d.online && d.kind === "host").map((d) => ({ value: d.id, label: d.name || d.id }));
  const { acpDeviceId: id, acpHarness: engine } = value;
  const connected = online.some((d) => d.value === id);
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
      const ready = result.harnesses.filter((h) => h.available && !h.authRequired);
      setHarnesses(ready);
      const entry = ready.find((h) => h.id === engine);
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
        placeholder="明确选择一台在线电脑" onValueChange={(acpDeviceId) => change({ ...value, acpDeviceId, acpHarness: "", acpModel: "" })} />
      {!connected && <small>{id ? "指定电脑不在线，不会改用别的电脑。" : online.length ? "不会自动选择电脑。" : "没有在线电脑，请先连接。"}</small>}
    </div>
    {connected && <>
      <div className="cb-field"><span>本地引擎</span>
        <div className="cb-line">
          <PocketSelect ariaLabel="本地引擎" value={engine} disabled={!harnesses.length}
            options={harnesses.map((h) => ({ value: h.id, label: resolveCleanHarnessDisplayLabel({ id: h.id, label: h.label, models: h.models, fallback: h.id }) }))}
            placeholder={pending ? "正在查找引擎" : "选择可用引擎"}
            onValueChange={(acpHarness) => change({ ...value, acpHarness, acpModel: "" })} />
          <PocketIconButton aria-label="刷新引擎列表" tooltip="刷新引擎列表" disabled={pending} onClick={() => setRefresh((n) => n + 1)}>
            <RefreshCw size={16} className={pending ? "cb-spin" : undefined} />
          </PocketIconButton>
        </div>
        {!pending && !harnesses.length && <small>暂时没有可用引擎，请检查安装和登录状态。</small>}
      </div>
      {engine && <ModelNameField value={value.acpModel} pending={pending} refresh={() => setRefresh((n) => n + 1)}
        choices={catalog.map((m) => ({ value: m.id, label: m.label || m.id }))} change={(acpModel) => change({ ...value, acpModel })} />}
    </>}
    {error && <small role="status">{error}</small>}
  </>;
}

export function CollabModelFields({ value, change, part }: Choice & { part?: "model" | "effort" }) {
  const loaded = assistantConfigStore.use((s) => s.loaded);
  const config = assistantConfigStore.use((s) => s.config);
  const devices = liveStore.use((s) => s.devices);
  useEffect(() => { if (!loaded) void loadAssistantConfig(); }, [loaded]);
  const mainInfo = useMemo(() => describeMainAssistantModel(config, devices), [config, devices]);
  return <>
    {part !== "effort" && <>
      <div className="cb-field"><span>执行方式</span>
        <PocketSelect ariaLabel="执行方式" value={value.executionMode} options={channels} prefixIcon={<Route size={16} />}
          onValueChange={(mode) => change(switchBotChannel(value, mode as BotChatModel["executionMode"]))} />
      </div>
      {value.executionMode === "follow_main" && <FollowMainSummary mainInfo={mainInfo} />}
      {value.executionMode === "cloud" && <CloudFields value={value} change={change} key={value.providerId} />}
      {value.executionMode === "acp" && <DeviceFields value={value} change={change} key={value.acpDeviceId} />}
    </>}
    {part !== "model" && <EffortField value={value} change={change} mainEffortLabel={mainInfo?.effortLabel} />}
  </>;
}

export function readCollabAnchorSpace(anchor: HTMLElement | null) {
  if (!anchor || typeof window === "undefined") return undefined;
  const editor = anchor.closest(".composer-card");
  if (!editor) return undefined;
  const pane = editor.closest(".assistant-pane-root");
  const header = pane?.querySelector(".cb-header, .asst-dot-mascot-anchor");
  const bounds = pane?.getBoundingClientRect();
  const top = Math.max(header?.getBoundingClientRect().bottom ?? 0, bounds?.top ?? 0);
  return {
    ...composerClearance(anchor.getBoundingClientRect().top, editor.getBoundingClientRect().top, top),
    left: (bounds?.left ?? 0) + POPOVER_GAP_PX,
    right: (bounds?.right ?? window.innerWidth) - POPOVER_GAP_PX,
  };
}

function useComposerAnchorSpace(triggerRef: React.RefObject<HTMLButtonElement | null>, open: boolean) {
  const [space, setSpace] = useState<{ rise: number; height: number; left: number; right: number } | undefined>(() =>
    open ? readCollabAnchorSpace(triggerRef.current) : undefined,
  );
  useLayoutEffect(() => {
    const anchor = triggerRef.current;
    const editor = anchor?.closest(".composer-card");
    if (!open || !anchor || !editor) return;
    const pane = editor.closest(".assistant-pane-root");
    const header = pane?.querySelector(".cb-header, .asst-dot-mascot-anchor");
    const measure = () => {
      const next = readCollabAnchorSpace(anchor);
      if (!next) return;
      setSpace((prev) => prev?.rise === next.rise && prev.height === next.height &&
        prev.left === next.left && prev.right === next.right ? prev : next);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    for (const el of [anchor, editor, pane, header]) if (el) observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [triggerRef, open]);
  return space ?? (open ? readCollabAnchorSpace(triggerRef.current) : undefined);
}

export function CollabBotModelControls({ settings, save, disabled }: {
  settings: CollabBotHeader; save: (patch: CollabBotChanges) => Promise<void>; disabled: boolean;
}) {
  const [part, setPart] = useState<"model" | "effort" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedHostId, setSelectedHostId] = useState("");
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const effortTriggerRef = useRef<HTMLButtonElement | null>(null);

  const loaded = assistantConfigStore.use((s) => s.loaded);
  const config = assistantConfigStore.use((s) => s.config);
  const devices = liveStore.use((s) => s.devices);
  const mock = settingsStore.use((s) => isMockServer(s.server));
  const acpCacheVersion = useAcpModelsCacheVersion();

  const onlineHosts = useMemo(
    () => Object.values(devices).filter((d) => d.kind === "host" && d.online),
    [devices],
  );
  const effectiveHostId = useMemo(() => {
    if (selectedHostId && onlineHosts.some((d) => d.id === selectedHostId)) return selectedHostId;
    return resolveCollabAcpHostId(settings.chatModel, config, devices);
  }, [config, devices, onlineHosts, selectedHostId, settings.chatModel]);

  const hostQuotaEntry = useHostQuotas(effectiveHostId || undefined);
  const quotaBadges = useMemo(() => buildCollabHarnessQuotaBadges(hostQuotaEntry.quotas), [hostQuotaEntry.quotas]);

  useEffect(() => {
    if ((settings.chatModel.executionMode === "follow_main" || part === "model") && !loaded) {
      void loadAssistantConfig();
    }
  }, [settings.chatModel.executionMode, part, loaded]);

  useLayoutEffect(() => {
    if (!part) return;
    overlayStore.set((prev) => ({ open: prev.open + 1 }));
    return () => overlayStore.set((prev) => ({ open: Math.max(0, prev.open - 1) }));
  }, [part]);

  const loadHarnessesForHost = useCallback(async (hostId: string, force: boolean) => {
    const targetId = hostId || undefined;
    const cached = getCachedAcpHarnesses(targetId);
    if (cached.length > 0 && !force) setHarnesses(cached);
    setScanningHarnesses(true);
    try {
      const res = await fetchAcpHarnesses(targetId, force);
      setHarnesses(res.harnesses);
    } catch {
      const fallback = getCachedAcpHarnesses(targetId);
      if (fallback.length > 0) setHarnesses(fallback);
    } finally {
      setScanningHarnesses(false);
    }
  }, []);

  useEffect(() => {
    if (part !== "model") return;
    setError("");
    const targetHost = effectiveHostId;
    void loadHarnessesForHost(targetHost, false);
    if (targetHost && !mock) {
      const hostName = devices[targetHost]?.name || targetHost;
      void fetchHostQuotas(targetHost, { hostName }).catch(() => undefined);
    }
  }, [part, effectiveHostId, loadHarnessesForHost, mock, devices]);

  useEffect(() => {
    if (part !== "model") return;
    const cached = getCachedAcpHarnesses(effectiveHostId || undefined);
    if (cached.length > 0) setHarnesses(cached);
  }, [acpCacheVersion, effectiveHostId, part]);

  const mainInfo = useMemo(() => describeMainAssistantModel(config, devices), [config, devices]);
  const label = useMemo(() => modelName(settings.chatModel), [settings.chatModel]);
  const isFollowMain = settings.chatModel.executionMode === "follow_main";
  const triggerModelText = isFollowMain && mainInfo && mainInfo.kind !== "none"
    ? `${label} · ${mainInfo.primaryLabel}`
    : label;
  const currentEffort = settings.chatModel.thinkingEffort;

  const modelSpace = useComposerAnchorSpace(modelTriggerRef, part === "model");
  const effortSpace = useComposerAnchorSpace(effortTriggerRef, part === "effort");

  const commitChange = useCallback(async (patch: Omit<CollabBotChanges, "revision">, closeAfter = true) => {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      await save({ revision: settings.profile.revision, ...patch });
      if (closeAfter) setPart(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "未能切换模型");
    } finally {
      setBusy(false);
    }
  }, [busy, disabled, save, settings.profile.revision]);

  const handleSelectFollowMain = useCallback(() => {
    void commitChange({
      executionMode: "follow_main",
      thinkingEffort: settings.chatModel.thinkingEffort,
      enabled: settings.chatModel.enabled,
    });
  }, [commitChange, settings.chatModel.enabled, settings.chatModel.thinkingEffort]);

  const handleSelectAcp = useCallback((harnessId: string, modelId?: string, explicitEffort?: string) => {
    if (!effectiveHostId) {
      setError("没有在线电脑，请先连接电脑或切换为跟随主助理 / API 模型。");
      return;
    }
    const liveHarness = harnesses.find((h) => h.id === harnessId);
    const cachedModels = getCachedAcpModelsMap(effectiveHostId)[harnessId] ?? [];
    const liveModels = liveHarness?.models?.length ? liveHarness.models : cachedModels;
    const choices = mergeAcpHarnessModelChoices(harnessId, liveModels, modelId);
    const resolvedModelId = modelId?.trim() || choices.find((m) => m.isDefault)?.id || choices[0]?.id || "default";
    const nextEffort = explicitEffort !== undefined
      ? normalizeBotThinkingEffort(explicitEffort)
      : settings.chatModel.thinkingEffort;
    void commitChange({
      executionMode: "acp",
      acpDeviceId: effectiveHostId,
      acpHarness: harnessId,
      acpModel: resolvedModelId,
      thinkingEffort: nextEffort,
      enabled: settings.chatModel.enabled,
    });
  }, [commitChange, effectiveHostId, harnesses, settings.chatModel.enabled, settings.chatModel.thinkingEffort]);

  const handleSelectHttpModel = useCallback((ref?: ModelRef) => {
    const picked = ref ?? config?.models?.[0];
    if (!picked?.provider || !picked.model.trim()) {
      setError("尚未添加可用的 API 服务商模型。");
      return;
    }
    void commitChange({
      executionMode: "cloud",
      providerId: picked.provider,
      model: picked.model,
      thinkingEffort: settings.chatModel.thinkingEffort,
      enabled: settings.chatModel.enabled,
    });
  }, [commitChange, config?.models, settings.chatModel.enabled, settings.chatModel.thinkingEffort]);

  const handleSelectEffort = useCallback((nextEffort: BotThinkingEffort, closeAfter = true) => {
    void commitChange({ thinkingEffort: nextEffort }, closeAfter);
  }, [commitChange]);

  const handleSelectHttpEffort = useCallback((effort: string | undefined, ref?: ModelRef) => {
    const normalized = normalizeBotThinkingEffort(effort);
    if (settings.chatModel.executionMode === "cloud") {
      void commitChange({ thinkingEffort: normalized }, false);
      return;
    }
    const picked = ref ?? config?.models?.[0];
    if (picked?.provider && picked.model.trim()) {
      void commitChange({
        executionMode: "cloud",
        providerId: picked.provider,
        model: picked.model,
        thinkingEffort: normalized,
        enabled: settings.chatModel.enabled,
      }, false);
    }
  }, [commitChange, config?.models, settings.chatModel]);

  const hostSelectOptions = useMemo<SelectOption[]>(() => onlineHosts.map((host) => {
    const rows = getCachedAcpHarnesses(host.id);
    const ready = rows.filter((h) => h.available && !acpCatalogIssue(h)).length;
    return {
      value: host.id,
      label: host.name || host.id,
      badge: rows.length > 0 ? `${ready} 就绪` : "在线",
    };
  }), [onlineHosts, acpCacheVersion]);

  const topHostQuotaSummary = useMemo(() => {
    const entries = Object.values(quotaBadges);
    if (entries.length === 0) return null;
    const urgent = entries.find((e) => e.tone === "danger") ?? entries.find((e) => e.tone === "warn") ?? entries[0]!;
    return urgent;
  }, [quotaBadges]);

  const topSlot = (
    <div className="cb-ump-top-slot" data-testid="collab-ump-top-slot">
      <button type="button" role="option" aria-selected={isFollowMain} data-testid="collab-ump-follow-main-btn"
        className={`cb-ump-follow-row${isFollowMain ? " is-current" : ""}`} disabled={busy || disabled} onClick={handleSelectFollowMain}>
        <span className="cb-ump-follow-ic" aria-hidden="true"><Route size={14} /></span>
        <span className="cb-ump-follow-main">
          <span className="cb-ump-follow-title truncate">
            {mainInfo && mainInfo.kind !== "none" ? `跟随主助理（当前：${mainInfo.primaryLabel}）` : "跟随主助理（同步主助理模型）"}
          </span>
          <span className="cb-ump-follow-sub truncate">
            {mainInfo ? `${mainInfo.modeLabel} · ${mainInfo.detail}` : "共用主助理引擎、健康主机与自动容灾"}
          </span>
        </span>
        <span className="v3-ump-row-check">{isFollowMain ? <Check size={13.5} /> : null}</span>
      </button>

      <div className="cb-ump-host-bar" data-testid="collab-ump-host-bar">
        <span className="cb-ump-host-label"><Laptop size={13} aria-hidden="true" /><span>运行电脑</span></span>
        {hostSelectOptions.length > 0 ? (
          <div className="cb-ump-host-select">
            <PocketSelect size="sm" ariaLabel="运行电脑" value={effectiveHostId} options={hostSelectOptions} disabled={busy || disabled}
              onValueChange={(nextId) => { setSelectedHostId(nextId); void loadHarnessesForHost(nextId, false); }} />
          </div>
        ) : <span className="cb-ump-host-empty">暂无在线电脑 · 可使用跟随主助理或 API 模型</span>}
        {topHostQuotaSummary ? (
          <span className={`cb-ump-quota-pill is-${topHostQuotaSummary.tone ?? "ok"}`} data-testid="collab-ump-quota-summary">
            额度 {topHostQuotaSummary.label}
          </span>
        ) : null}
      </div>
    </div>
  );

  const selectedAcpOverride = settings.chatModel.executionMode === "acp"
    ? { harness: settings.chatModel.acpHarness, model: settings.chatModel.acpModel, effort: currentEffort === "default" ? "" : currentEffort, deviceId: effectiveHostId }
    : undefined;
  const selectedHttpOverride = settings.chatModel.executionMode === "cloud"
    ? { provider: settings.chatModel.providerId, model: settings.chatModel.model, effort: currentEffort === "default" ? "" : currentEffort }
    : undefined;
  const followEffortDefaultLabel = isFollowMain && mainInfo?.effortLabel ? `当前：跟随主助理（${mainInfo.effortLabel}）` : "当前：跟随模型默认";

  const renderModelIcon = () => {
    if (settings.chatModel.executionMode === "acp") return <ModelBrandIcon model={settings.chatModel.acpModel} provider={settings.chatModel.acpHarness} size={13.5} />;
    if (settings.chatModel.executionMode === "cloud") return <ModelBrandIcon model={settings.chatModel.model} provider={settings.chatModel.providerId} size={13.5} />;
    return <Route size={15} />;
  };

  return (
    <div className="cb-model-combo" data-testid="collab-model-combo">
      <Popover.Root open={part === "model"} onOpenChange={(open) => { if (!busy) { if (open) setError(""); setPart(open ? "model" : null); } }}>
        <Popover.Trigger asChild ref={modelTriggerRef}>
          <PocketButton variant="ghost" className="cb-model-trigger is-model" data-testid="collab-model-trigger" disabled={disabled}
            aria-label={"切换助理模型，当前" + label} title={"切换助理模型 · " + triggerModelText}>
            {renderModelIcon()}<span>{triggerModelText}</span><ChevronDown size={12} />
          </PocketButton>
        </Popover.Trigger>
        <Popover.Portal>
          {(() => {
            const useUpwardSpace = Boolean(modelSpace && modelSpace.height >= MIN_UPWARD_POPOVER_CLEARANCE_PX);
            return (
              <Popover.Content side="top" sideOffset={POPOVER_GAP_PX + (useUpwardSpace ? modelSpace!.rise : 0)} align="start"
                collisionPadding={useUpwardSpace ? { top: POPOVER_INSET_PX, bottom: POPOVER_INSET_PX, left: Math.max(POPOVER_INSET_PX, modelSpace!.left), right: Math.max(POPOVER_INSET_PX, window.innerWidth - modelSpace!.right) } : POPOVER_INSET_PX}
                style={useUpwardSpace ? { maxHeight: "min(" + modelSpace!.height + "px, var(--radix-popover-content-available-height))" } : undefined}
                aria-label="切换助理模型" className="cb-ump-popover-shell" data-testid="collab-unified-model-popover-shell"
                onOpenAutoFocus={(event) => event.preventDefault()}>
            <PocketArrival>
              <div className="asst-driver-popover is-unified" role="dialog" aria-label="选择助理回复模型">
                <AssistantUnifiedModelPopover
                  cfg={config} harnesses={harnesses} scanningHarnesses={scanningHarnesses}
                  onRefreshHarnesses={() => void loadHarnessesForHost(effectiveHostId, true)}
                  driverMode="model" activeAgentKey={null} devicesMap={devices} activeDeviceId={effectiveHostId || undefined}
                  followMainActive={isFollowMain} selectedAcp={selectedAcpOverride} selectedHttpModel={selectedHttpOverride}
                  harnessQuotaBadges={quotaBadges} topSlot={topSlot} onSelectAcp={handleSelectAcp}
                  onSelectEffort={(effort) => handleSelectEffort(normalizeBotThinkingEffort(effort), false)}
                  onSelectHttpModel={handleSelectHttpModel} onSelectHttpEffort={handleSelectHttpEffort}
                  onOpenSettings={() => { setPart(null); openSettingsFrame("assistant", "reply"); }}
                  onOpenProviderSettings={() => { setPart(null); openSettingsFrame("assistant", "models"); }}
                  testId="collab-unified-model-popover"
                />
                {error ? <div className="cb-ump-error-bar" role="alert" data-testid="collab-ump-error">{error}</div> : null}
              </div>
            </PocketArrival>
          </Popover.Content>
            );
          })()}
        </Popover.Portal>
      </Popover.Root>

      <Popover.Root open={part === "effort"} onOpenChange={(open) => { if (!busy) { if (open) setError(""); setPart(open ? "effort" : null); } }}>
        <Popover.Trigger asChild ref={effortTriggerRef}>
          <PocketButton variant="ghost" className="cb-model-trigger is-effort" data-testid="collab-effort-trigger" disabled={disabled}
            aria-label={"调整推理强度，当前" + effortLabels[currentEffort]} title={"调整推理强度 · " + effortLabels[currentEffort]}>
            <Brain size={15} /><span>{effortLabels[currentEffort]}</span><ChevronDown size={12} />
          </PocketButton>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content side="top" sideOffset={POPOVER_GAP_PX + (effortSpace && effortSpace.height >= 120 ? effortSpace.rise : 0)} align="start" collisionPadding={POPOVER_INSET_PX}
            aria-label="调整推理强度" className="cb-effort-popover-shell" data-testid="collab-effort-popover-shell"
            onOpenAutoFocus={(event) => event.preventDefault()}>
            <PocketArrival>
              <div className="model-pop is-effort-slider asst-effort-popover" role="dialog" aria-label="切换思考等级" data-testid="collab-effort-popover">
                <EffortSliderControl
                  levels={BOT_EFFORT_SLIDER_LEVELS} currentLevel={currentEffort === "default" ? "" : currentEffort}
                  allowReselect={currentEffort === "default"} disabled={busy || disabled} modelLabel={triggerModelText}
                  stopTestIdPrefix="collab-effort" onSelect={(lvl) => handleSelectEffort(normalizeBotThinkingEffort(lvl), true)}
                  onOpenModels={() => setPart("model")}
                />
                <div className="asst-effort-default-bar">
                  <span>{currentEffort !== "default" ? `已指定：${effortLabels[currentEffort]}` : followEffortDefaultLabel}</span>
                  {currentEffort !== "default" ? (
                    <button type="button" className="asst-effort-default-btn" data-testid="collab-effort-reset-default" disabled={busy || disabled}
                      onClick={() => handleSelectEffort("default", true)}>恢复默认</button>
                  ) : null}
                </div>
                {error ? <div className="cb-ump-error-bar" role="alert">{error}</div> : null}
              </div>
            </PocketArrival>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
