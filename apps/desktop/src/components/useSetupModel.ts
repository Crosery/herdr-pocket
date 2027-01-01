import { useEffect, useMemo, useState } from "react";
import {
  acpCatalogIssue, acpIssueLabel, buildOnboardingEnginePlan, type AcpHarnessInfoView, type AssistantConfigView,
  type Device, type ModelRef, type OnboardingEngineChoice,
} from "@herdr-pocket/protocol";
import {
  assistantConfigStore, fetchAcpHarnesses, fetchAcpModels, getAcpCatalogClearGen, getCachedAcpHarnesses,
  loadAssistantConfig, saveAssistantConfigWithRevRetry, useAcpModelsCacheVersion,
} from "../lib/assistant";
import { liveStore } from "../lib/store";
import { keyState, MAX_MODELS } from "../views/settings/modelTests";

type Engine = OnboardingEngineChoice;
type Directory = { scope: string; owner?: string; harnesses: AcpHarnessInfoView[]; error?: string };
const none: AcpHarnessInfoView[] = [];
const retryMessage = "暂时无法读取电脑上的工具，请刷新。";

function sameRef(a: ModelRef, b: ModelRef) {
  return a.provider === b.provider && a.model === b.model;
}

function usable(cfg: AssistantConfigView | null, ref?: ModelRef) {
  const provider = cfg?.providers.find(p => p.id === ref?.provider);
  return Boolean(provider?.id.trim() && ref?.model.trim() && keyState(provider).ok);
}

export function asPrimary(cfg: AssistantConfigView, ref: ModelRef) {
  if (!usable(cfg, ref)) throw new Error("这个服务已不可用，请重新选择。");
  const index = cfg.models.findIndex(m => sameRef(m, ref));
  if (index < 0 && cfg.models.length >= MAX_MODELS) throw new Error("模型列表已满，请先在设置里移除不再使用的模型。");
  if (index < 0) return [ref, ...cfg.models];
  // Move one entry, not every same-named model. Keep its existing effort and all backups in order.
  return [cfg.models[index]!, ...cfg.models.slice(0, index), ...cfg.models.slice(index + 1)];
}

export async function promoteApiModel(ref: ModelRef) {
  const current = assistantConfigStore.get().config;
  if (!current) throw new Error("模型设置尚未载入，请重试。");
  if (asPrimary(current, ref)[0] === current.models[0]) return;
  const result = await saveAssistantConfigWithRevRetry(latest => ({ rev: latest.rev, models: asPrimary(latest, ref) }));
  const head = result.models[0];
  if (!head || !sameRef(head, ref) || !usable(result, head)) throw new Error("模型已被修改，请确认后重试。");
}

/** A retained directory is a display cache, not proof that the tool can still answer.
 * Read the same live health data as the picker: /models can withdraw a tool between scans. */
function useSetupDirectory(deviceId: string, onlineHosts: Device[], request: number) {
  const version = useAcpModelsCacheVersion();
  const generation = getAcpCatalogClearGen();
  const [directory, setDirectory] = useState<Directory>();
  const owners = onlineHosts.map(d => d.id).filter(id => !deviceId || id === deviceId).sort();
  const ownerKey = JSON.stringify(owners);
  const available = owners.length > 0;
  const scope = JSON.stringify([generation, request, deviceId, ownerKey]);
  useEffect(() => {
    if (!available) {
      setDirectory(undefined);
      return;
    }
    let current = true;
    const fail = (error: string) => {
      if (current) setDirectory({ scope, harnesses: none, error });
    };
    void fetchAcpHarnesses(deviceId || undefined, request > 0).then(result => {
      if (!current) return;
      if (result.error || result.stale) {
        fail(result.error === "host_offline" ? "电脑已离线，请重新连接后刷新。" : retryMessage);
        return;
      }
      setDirectory({ scope, owner: result.deviceId || deviceId || undefined, harnesses: result.harnesses });
    }).catch(() => fail(retryMessage));
    return () => { current = false; };
  }, [scope, deviceId, request, available]);

  const visible = available && directory?.scope === scope ? directory : undefined;
  const error = visible?.owner && !owners.includes(visible.owner) ? retryMessage : visible?.error;
  const harnesses = useMemo(() => {
    if (!visible || error) return none;
    const current = getCachedAcpHarnesses(visible.owner);
    return current.length ? current : visible.harnesses;
  }, [visible, version, error]);
  return { scope, harnesses, scanning: available && !visible, owner: visible?.owner, error };
}

/** A directory's quick scan may contain no models. Resolve a saved explicit ID
 * against its tool before enabling the first reply. Never substitute a seed/default. */
function useExactModel(scope: string, deviceId: string, tool?: AcpHarnessInfoView, id?: string) {
  const [checked, setChecked] = useState<string>();
  const lookup = tool?.available && !acpCatalogIssue(tool) && tool.supportsModelSelect && id && !tool.models?.length
    ? tool.id : undefined;
  const target = JSON.stringify([scope, lookup, id]);
  useEffect(() => {
    if (!lookup) return;
    let current = true;
    const done = () => { if (current) setChecked(target); };
    void fetchAcpModels(lookup, deviceId || undefined).then(done, done);
    return () => { current = false; };
  }, [lookup, target, deviceId]);
  return {
    loading: !!lookup && checked !== target,
    found: !id || !!(tool?.supportsModelSelect && tool.models?.some(m => m.id === id)),
  };
}

export function useSetupModel() {
  const cfg = assistantConfigStore.use(s => s.config);
  const loaded = assistantConfigStore.use(s => s.loaded);
  const agents = liveStore.use(s => s.agents);
  const devices = liveStore.use(s => s.devices);
  const onlineHosts = useMemo(() => Object.values(devices).filter((d): d is Device => d.kind === "host" && d.online), [devices]);
  const [browse, changeHost] = useState<string>();
  const [picked, pick] = useState<{ choice: Engine; deviceId: string }>();
  const [request, setRequest] = useState(0);
  const configuredDevice = cfg?.acp?.deviceId ?? "";
  const committed = picked?.choice.mode === "acp" ? picked.deviceId : configuredDevice;
  const deviceId = browse ?? committed;
  const directory = useSetupDirectory(deviceId, onlineHosts, request);
  const { harnesses } = directory;

  useEffect(() => {
    if (!loaded) void loadAssistantConfig();
  }, [loaded]);

  const list = useMemo(() => buildOnboardingEnginePlan({
    harnesses: harnesses.filter(h => !acpCatalogIssue(h)),
    agents,
    apiModels: cfg?.models.filter(m => usable(cfg, m)),
    providers: cfg?.providers,
    onlineHostCount: onlineHosts.length,
    savedMode: cfg?.executionMode,
    savedAcp: configuredDevice === deviceId ? cfg?.acp : undefined,
  }).choices, [cfg, agents, harnesses, onlineHosts.length, configuredDevice, deviceId]);

  // A saved primary going offline must not quietly promote another model. A new viewer
  // with no explicit configuration may still use the ordinary recommendation plan.
  const local = cfg?.executionMode === "acp";
  const saved = local ? cfg?.acp?.harness : cfg?.models[0];
  const keep = deviceId === configuredDevice && saved && (cfg?.onboardingCompleted || cfg?.edited || (local && cfg?.acp?.model));
  const preferred = keep
    ? list.find(c => local ? c.harnessId === cfg?.acp?.harness : c.apiModel && sameRef(c.apiModel, cfg!.models[0]!))
    : list.find(c => c.ready);
  const manual = !!picked && committed === deviceId;
  const choice = manual ? picked.choice : preferred ?? null;
  const tool = choice?.mode === "acp" ? harnesses.find(h => h.id === choice.harnessId) : undefined;
  // A seed name in the shared recommendation is not an observation from this computer.
  const selected = choice?.mode === "acp" && !choice.modelId && !tool?.models?.length
    ? { ...choice, modelLabel: "自动" } : choice;
  const exact = useExactModel(directory.scope, directory.owner ?? deviceId, tool, selected?.mode === "acp" ? selected.modelId : undefined);
  const scanning = directory.scanning || exact.loading;
  const ref = selected?.apiModel;
  const cloud = !!ref && !!cfg && usable(cfg, ref) && (cfg.models.length < MAX_MODELS || cfg.models.some(m => sameRef(m, ref)));
  const valid = selected?.mode === "acp"
    ? !scanning && tool?.available && !acpCatalogIssue(tool) && exact.found
    : cloud;
  const ready = Boolean(selected?.ready && valid && loaded);
  const issue = acpCatalogIssue(tool ?? harnesses.find(h => h.id === cfg?.acp?.harness));
  const error = !loaded || scanning || ready ? undefined : directory.error ??
    (issue ? acpIssueLabel(issue) : !exact.found ? "原模型不在当前列表，请刷新或重新选择。"
      : (keep || manual) ? "原来的模型暂时不可用，请重新选择。" : undefined);

  return {
    cfg, deviceId, harnesses, scanning, onlineHosts, selected, ready, loaded, manual, error,
    onSelect(choice: Engine) {
      pick({ choice, deviceId });
      changeHost(undefined);
    },
    onDeviceChange: changeHost,
    cancelBrowse() { changeHost(undefined); },
    onRefresh() {
      if (!loaded) void loadAssistantConfig();
      setRequest(n => n + 1);
    },
  };
}
