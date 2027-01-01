import {
  clampAcpModelEffort,
  formatAcpHarnessLabel,
  formatUserModelDisplayName,
  mergeAcpHarnessModelChoices,
  resolveAcpModelThinkingLevels,
} from "../acpCatalog.ts";
import { formatEffortLabel } from "../modelEffort.ts";
import { resolveHttpModelThinkingLevels } from "../modelsMeta.ts";
import type { AcpHarnessInfoView, AcpModelOptionView, ModelRef, VoiceOption, VoiceView } from "../providerContracts.ts";
import type { AssistantConfigChange, AssistantConfigView } from "../assistantConfiguration.ts";
import type { Device } from "../deviceContracts.ts";

export type EnginePatch = Omit<AssistantConfigChange, "rev">;
export type EngineChoice = {
  key: "source" | "device" | "engine" | "model" | "effort" | "voice";
  label: string;
  value: string;
  options: { value: string; label: string }[];
  change: (value: string) => EnginePatch;
};

const modelKey = (ref: ModelRef) => JSON.stringify([ref.provider, ref.model]);
const option = (value: string, label: string) => ({ value, label });

/** The server may have a personalized voice that is not in the public catalog.
 * Changing it must not patch the provider, its address, speed or key. */
export function phoneVoiceChoice(voice: Pick<VoiceView, "provider" | "voice">, voices: readonly VoiceOption[]): EngineChoice | null {
  if (!voice.provider) return null;
  const options = voices.map(v => option(v.id, v.label));
  if (voice.voice && !options.some(o => o.value === voice.voice)) options.unshift(option(voice.voice, voice.voice));
  if (!options.length) return null;
  return {
    key: "voice", label: "通话音色", options: [option("", "默认音色"), ...options], value: voice.voice ?? "",
    change: id => ({ voice: { voice: id || null } }),
  };
}

export function engineSummary(cfg: AssistantConfigView | null) {
  if (!cfg) return "模型、推理强度与语音";
  if (cfg.executionMode === "acp") {
    return cfg.acp?.model ? formatUserModelDisplayName(cfg.acp.model) : formatAcpHarnessLabel(cfg.acp?.harness);
  }
  return cfg.models[0] ? formatUserModelDisplayName(cfg.models[0].model) : "添加模型";
}

/** A single catalog projection and patch builder for the two phone clients.
 * Never set arbitrary effort levels or silently discard standby models. ACP
 * sends partial patches: engine switches clear incompatible model/effort but
 * keep permissions, routing, failover and the other hosts' model list. */
export function phoneEngineChoices(
  cfg: Pick<AssistantConfigView, "executionMode" | "acp" | "models" | "providers">,
  hosts: readonly Pick<Device, "id" | "name" | "online">[],
  harnesses: readonly AcpHarnessInfoView[],
  liveModels: readonly AcpModelOptionView[],
): EngineChoice[] {
  const { models, acp } = cfg;
  const local = cfg.executionMode === "acp";
  const choices: EngineChoice[] = [{
    key: "source", label: "回复方式", value: local ? "acp" : "model",
    options: [option("model", "服务商模型"), option("acp", "设备引擎")],
    change: value => value === "acp" ? { executionMode: "acp", acp: {} } : { executionMode: "model" },
  }];
  const effort = (levels: string[], current: string | undefined, change: EngineChoice["change"]) => {
    if (!levels.length) return;
    const options = [option("", "自动"), ...levels.map(level => option(level, formatEffortLabel(level, true)))];
    if (current && !levels.includes(current)) options.push(option(current, formatEffortLabel(current, true)));
    choices.push({ key: "effort", label: "推理强度", value: current ?? "", options, change });
  };

  if (!local) {
    const main = models[0];
    if (!main) return choices;
    const providers = new Map(cfg.providers.map(p => [p.id, p]));
    choices.push({
      key: "model", label: "主模型", value: modelKey(main),
      options: models.map(ref => {
        const label = formatUserModelDisplayName(ref.model);
        const duplicate = models.some(m => m.model === ref.model && m.provider !== ref.provider);
        return option(modelKey(ref), duplicate ? label + " · " + (providers.get(ref.provider)?.label || ref.provider) : label);
      }),
      change: value => {
        const selected = models.find(m => modelKey(m) === value);
        if (!selected) throw new Error("模型列表已更新，请重新选择");
        return { models: [selected, ...models.filter(m => m !== selected)] };
      },
    });
    const levels = resolveHttpModelThinkingLevels({
      modelId: main.model, provider: main.provider, protocol: providers.get(main.provider)?.protocol,
    });
    effort(levels, main.effort, value => ({
      models: [{ provider: main.provider, model: main.model, ...(value ? { effort: value } : {}) }, ...models.slice(1)],
    }));
    return choices;
  }

  const device = acp?.deviceId ?? "";
  const devices = hosts.filter(h => h.online || h.id === device).map(h => option(h.id, h.name + (h.online ? "" : " · 离线")));
  if (device && !devices.some(d => d.value === device)) devices.push(option(device, "已选电脑 · 离线"));
  choices.push({
    key: "device", label: "电脑", value: device, options: [option("", "自动选择"), ...devices],
    change: deviceId => ({ acp: { deviceId } }),
  });
  const harness = acp?.harness ?? "";
  const engines = harnesses.filter(h => (h.available && !h.authRequired) || h.id === harness)
    .map(h => option(h.id, h.label || formatAcpHarnessLabel(h.id)));
  if (harness && !engines.some(e => e.value === harness)) engines.unshift(option(harness, formatAcpHarnessLabel(harness)));
  if (engines.length) choices.push({
    key: "engine", label: "设备引擎", value: harness, options: engines,
    change: id => ({ acp: id === harness ? { harness } : { harness: id, model: "", effort: "" } }),
  });
  if (!harness) return choices;
  const active = harnesses.find(h => h.id === harness);
  const acpModels = mergeAcpHarnessModelChoices(harness, liveModels.length ? [...liveModels] : active?.models ?? [], acp?.model);
  const levels = (modelId: string) => resolveAcpModelThinkingLevels({
    harnessId: harness, modelId, models: acpModels, supportsEffort: active?.supportsEffort,
  });
  if (active?.supportsModelSelect !== false && acpModels.length) {
    choices.push({
      key: "model", label: "引擎模型", value: acp?.model ?? "",
      options: [option("", "引擎默认"), ...acpModels.map(m => option(m.id, m.label || formatUserModelDisplayName(m.id)))],
      change: model => ({ acp: { model, effort: acp?.effort ? clampAcpModelEffort(levels(model), acp.effort) ?? "" : "" } }),
    });
  }
  effort(levels(acp?.model ?? ""), acp?.effort, value => ({ acp: { effort: value } }));
  return choices;
}
