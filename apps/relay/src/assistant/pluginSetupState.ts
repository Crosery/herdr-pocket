/** Only the reviewed registry can grant a setup action. Never resolve a pack by display name. */
import {
  ACTION_CHAIN_PLUGIN_ID, PLUGIN_SDK_VERSION, PLUGIN_SETUP_LOCAL_RUNTIME_IDS, getOfficialAssistantPluginMeta,
  type AssistantPluginId, type ComputerUseStatus, type Device, type PluginSetupDiagnosis,
} from "@herdr-pocket/protocol";
import { getSdkAssistantPlugin } from "../../../../plugins/sdkRegistry.ts";
import type { Store } from "../store.ts";
import type { Assistant } from "./assistant.ts";
import { ConfigError, type ConfigStore } from "./configstore.ts";
import { CLOUD_MEDIA_PLUGINS } from "./pluginInheritance.ts";
import type { PluginModelCatalogService } from "./pluginModelCatalog.ts";
import type { AssistantPluginRuntime } from "./pluginRuntime.ts";
import { stalePluginPlan } from "./pluginSetupStore.ts";
import { normalizePlugins } from "./plugins.ts";

export interface PluginSetupContext {
  config: ConfigStore;
  store: Store;
  runtime: AssistantPluginRuntime;
  catalogService: PluginModelCatalogService;
  assistant: Pick<Assistant, "settings" | "updateSettings">;
  devices: () => Device[];
  readComputerUse: (deviceId: string) => Promise<ComputerUseStatus>;
  /** Derived only from the authenticated interactive HTTP request. */
  scope: string;
  actor: string;
  reauthorize: () => void;
}

const SETUP_POLICY_VERSION = 1;
const localIds = new Set<string>(PLUGIN_SETUP_LOCAL_RUNTIME_IDS);

/** Fail closed on unreviewed IDs, code replacement, graph cycles and unknown versions. */
function checkedCatalog(ctx: PluginSetupContext, id: string, path = new Set<string>()): string[] {
  const meta = getOfficialAssistantPluginMeta(id);
  if (!meta) {
    if (!path.size && (localIds.has(id) || id === ACTION_CHAIN_PLUGIN_ID)) return [id];
    throw new ConfigError(404, "not_found", "该插件没有可用的配置向导");
  }
  if (path.has(id)) throw stalePluginPlan();
  const deps = meta.requires ?? [];
  if (meta.isSdkPlugin) {
    const def = ctx.runtime.getPlugin(id);
    if (!def || def !== getSdkAssistantPlugin(id) || def.manifest.version !== meta.version ||
        def.manifest.sdkVersion !== PLUGIN_SDK_VERSION || def.manifest.scope !== "assistant" ||
        new Set(deps).size !== deps.length ||
        JSON.stringify(def.manifest.requires ?? []) !== JSON.stringify(deps)) throw stalePluginPlan();
  }
  const next = new Set(path).add(id);
  return [id, meta.version, ...deps.flatMap(dep => checkedCatalog(ctx, dep, next))];
}

function target(ctx: PluginSetupContext, deviceId?: string) {
  if (!deviceId) return;
  const host = ctx.devices().find(device => device.kind === "host" && device.id === deviceId);
  if (!host) throw stalePluginPlan();
  return host;
}

/** Bind the policy, dependency graph, target, configured provider and mutable settings to one review. */
export function setupBinding(ctx: PluginSetupContext, id: string, deviceId?: string): string {
  const host = target(ctx, deviceId);
  const catalog = checkedCatalog(ctx, id);
  const provider = getOfficialAssistantPluginMeta(id)?.isSdkPlugin ? ctx.config.pluginSetupScope(id) : undefined;
  return ctx.config.hmacAnchor(JSON.stringify([
    "plugin-setup/binding", SETUP_POLICY_VERSION, ctx.scope, catalog,
    host && [host.id, host.createdAt, host.version, host.online, host.platform],
    ctx.store.pluginSetup.revision(), ctx.config.rev(), provider,
  ]));
}

function baseState(pluginId: string, deviceId?: string): PluginSetupDiagnosis {
  return {
    pluginId, ...(deviceId ? { deviceId } : {}), enabled: false,
    configSource: "defaults", readiness: "needs_config", verificationLevel: "unverified",
    checkedAt: Date.now(), missingRequired: [], optionalEnhancements: [],
    canReuseAssistant: false, needsHumanSecret: false, needsLocalRuntime: false, summary: "",
  };
}

async function localState(ctx: PluginSetupContext, state: PluginSetupDiagnosis): Promise<PluginSetupDiagnosis> {
  const host = target(ctx, state.deviceId);
  state.configSource = "local_runtime";
  state.needsLocalRuntime = true;
  const guide = (field: string, text: string) => ({ ...state, missingRequired: [field], summary: text });
  if (!host) return guide("deviceId", "请选择要检查的电脑，不会自动安装或开启权限");
  if (!host.online) return guide("online", "这台电脑不在线，请先连接该电脑");
  if (state.pluginId !== "computer-use") return guide("local_runtime", "请在所选电脑的插件面板检查本地运行状态");
  ctx.reauthorize();
  let status: ComputerUseStatus;
  try {
    status = await ctx.readComputerUse(host.id);
  } catch {
    return guide("local_runtime", "未能读取这台电脑的运行状态，请在本机检查");
  }
  // Do not return the host response: it can contain paths, session details and private text.
  if (typeof status?.enabled !== "boolean" || typeof status.installed !== "boolean") {
    return guide("local_runtime", "无法核实本地运行状态，请在所选电脑检查");
  }
  state.enabled = status.enabled;
  state.installed = status.installed;
  if (status.supported !== true) return guide("supported", "尚未确认这台电脑支持桌面操控");
  if (!status.installed) return guide("installed", "请亲自在所选电脑的插件详情中安装桌面操控组件");
  if (!status.enabled) return guide("enabled", "请亲自在所选电脑开启桌面操控并检查系统权限");
  if (status.desktopReady !== true) return guide("desktopReady", "请在所选电脑检查桌面操控运行环境和系统权限");
  return {
    ...state, readiness: "ready", verificationLevel: "local_ready", needsLocalRuntime: false,
    summary: "这台电脑的桌面操控组件已就绪，具体操作仍需对应权限",
  };
}

async function readState(ctx: PluginSetupContext, id: string, deviceId?: string): Promise<PluginSetupDiagnosis> {
  const state = baseState(id, deviceId);
  if (localIds.has(id)) return localState(ctx, state);
  const settings = ctx.assistant.settings();
  if (id === ACTION_CHAIN_PLUGIN_ID) {
    state.enabled = settings.actionChainEnabled === true;
    state.canReuseAssistant = settings.actionChainInheritedFromAssistant === true;
    state.configSource = state.canReuseAssistant ? "assistant" : "manual";
    state.summary = "请在行动链详情选择目标电脑和决策服务，单独确认测试";
    state.missingRequired = ["manual_settings"];
    return state;
  }
  const meta = getOfficialAssistantPluginMeta(id)!;
  const enabled = normalizePlugins(settings.plugins);
  state.enabled = enabled[id as AssistantPluginId] === true;
  state.installed = true;
  if (!meta.isSdkPlugin) {
    state.summary = "请在内置插件详情中检查配置和权限";
    state.missingRequired = ["manual_settings"];
    return state;
  }
  const view = ctx.config.getPluginConfigView(id);
  const health = await ctx.runtime.healthCheck(id, enabled);
  state.verificationLevel = health.verificationLevel ?? "unverified";
  state.canReuseAssistant = view.inheritedFromAssistant === true && health.inheritedFromAssistant === true;
  state.configSource = state.canReuseAssistant ? "assistant" : view.updatedAt !== undefined ? "manual" : "defaults";
  for (const field of meta.configFields ?? []) {
    if (!field.required) continue;
    if (state.canReuseAssistant && ["baseUrl", "apiKey", "model"].includes(field.key)) continue;
    if (field.type === "secret") {
      if (view.secrets[field.key]?.set) continue;
      state.needsHumanSecret = true;
    } else if (String(view.values[field.key] ?? "").trim()) continue;
    state.missingRequired.push(field.key);
  }
  if (health.optionalEnhancement) state.optionalEnhancements.push(health.optionalEnhancement);
  if (!meta.supportsLocalFallback) {
    for (const dependency of meta.requires ?? []) {
      if (!enabled[dependency as AssistantPluginId]) state.missingRequired.push(dependency);
    }
  }
  state.readiness = health.state === "error" ? "error" :
    !health.ok || state.missingRequired.length ? "needs_config" : health.state;
  if (state.needsHumanSecret) {
    state.summary = state.missingRequired.includes("baseUrl")
      ? "请在详情填写服务地址，并在独立密钥框保存密钥，再重新检查"
      : "请在详情的独立密钥框直接保存密钥，再重新检查";
  } else if (state.readiness !== "ready") {
    state.summary = "请在插件详情检查必填参数和依赖，不会自动启用其他插件";
  } else if (state.canReuseAssistant) {
    state.summary = "已复用小羊的默认服务，尚未联网验证此插件";
  } else if (state.optionalEnhancements.length) {
    state.summary = "本地矢量表情可用，云端生图是可选增强，使用时可能产生费用";
  } else {
    state.summary = state.verificationLevel === "local_ready" ? "本地功能已就绪" : "参数已检查，尚未联网验证";
  }
  return state;
}

export const CATALOG_PROOF_SUMMARY = "已联网核实服务列出了所选模型，尚未试运行生成";

export function catalogEvidence(ctx: PluginSetupContext, id: string, binding?: string) {
  if (!CLOUD_MEDIA_PLUGINS.some(media => media === id)) return;
  const checkedAt = ctx.store.pluginSetup.verifiedAt(binding ?? setupBinding(ctx, id));
  if (checkedAt === undefined) return;
  return { checkedAt, verificationLevel: "live_verified", evidence: "model_catalog" } as const;
}

export async function observeSetup(ctx: PluginSetupContext, id: string, deviceId?: string) {
  ctx.reauthorize();
  const binding = setupBinding(ctx, id, deviceId);
  const diagnosis = await readState(ctx, id, deviceId);
  ctx.reauthorize();
  if (binding !== setupBinding(ctx, id, deviceId)) throw stalePluginPlan();
  diagnosis.checkedAt = Date.now();
  const proof = diagnosis.readiness === "ready" && catalogEvidence(ctx, id, binding);
  if (proof) Object.assign(diagnosis, proof, { summary: CATALOG_PROOF_SUMMARY });
  return { binding, diagnosis };
}
