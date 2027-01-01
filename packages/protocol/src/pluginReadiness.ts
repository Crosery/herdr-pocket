import { PLUGIN_AUDIENCE_META, type AssistantPluginConfigView, type OfficialAssistantPluginCatalogEntry } from "./pluginCatalogContracts.ts";

export type PluginReadinessTone = "mint" | "sky" | "warn" | "blush" | "neutral";

export interface PluginReadinessSummary {
  state: "ready" | "fallback" | "needs_config" | "needs_dep" | "disabled";
  label: string;
  tone: PluginReadinessTone;
}

/**
 * Pure SSOT readiness badge resolver shared by Desktop & Mobile Plugin Center.
 * Never uses retired UI copy.
 */
export function resolveAssistantPluginReadiness(
  entry: OfficialAssistantPluginCatalogEntry,
  enabled: boolean,
  configView: AssistantPluginConfigView | undefined,
  enabledPlugins: Partial<Record<string, boolean>>,
): PluginReadinessSummary {
  if (!enabled) {
    return { state: "disabled", label: "未启用", tone: "neutral" };
  }
  const missingDeps = (entry.requires ?? []).filter((depId) => enabledPlugins[depId] !== true);
  if (missingDeps.length > 0) {
    if (entry.supportsLocalFallback) {
      return { state: "fallback", label: "本地兜底就绪", tone: "sky" };
    }
    return { state: "needs_dep", label: "需联动启用", tone: "blush" };
  }
  if (configView?.health?.state === "error") {
    return { state: "needs_config", label: "连接异常", tone: "blush" };
  }
  const inherited = configView?.inheritedFromAssistant ?? configView?.health?.inheritedFromAssistant;
  const requiredFields = (entry.configFields ?? []).filter((f) => f.required);
  if (requiredFields.length > 0) {
    const missingRequired = requiredFields.some((f) => {
      // Inheritance is a runtime overlay. Never synthesize saved values or mark a secret as stored.
      if (inherited && (f.key === "apiKey" || f.key === "baseUrl" || f.key === "model")) return false;
      if (f.type === "secret") {
        return configView?.secrets?.[f.key]?.set !== true;
      }
      const val = configView?.values?.[f.key];
      return val === undefined || val === null || String(val).trim() === "";
    });
    if (missingRequired) {
      return { state: "needs_config", label: "待填参数", tone: "warn" };
    }
  }
  if (configView?.health) {
    if (configView.health.state === "needs_config") {
      return entry.supportsLocalFallback
        ? { state: "fallback", label: "本地兜底就绪", tone: "sky" }
        : { state: "needs_config", label: "待填参数", tone: "warn" };
    }
  }
  return { state: "ready", label: "已就绪", tone: "mint" };
}

/** A browser runtime and the browser permission are different controls on ONE card.
 * The runtime list is already filtered by installation and search before this check. */
export function matchesMarketplaceCatalog(
  entry: OfficialAssistantPluginCatalogEntry,
  queryWords: readonly string[],
  hasBrowserPack: boolean,
): boolean {
  if (hasBrowserPack && entry.id === "browser") return false;
  if (queryWords.length === 0) return true;
  const audience = PLUGIN_AUDIENCE_META[entry.audience].labelZh;
  const hay = [entry.id, entry.name, entry.nameZh, entry.summary, entry.summaryZh, entry.category, audience, ...entry.tools].join(" ").toLowerCase();
  return queryWords.every(word => hay.includes(word));
}

export function builtinCapabilityLabel(
  entry: OfficialAssistantPluginCatalogEntry, readiness: PluginReadinessSummary,
): string {
  if (entry.isSdkPlugin || entry.configFields?.length) return "";
  const kind = entry.id === "webfetch" ? "联网检索" : "内置能力";
  return (readiness.state === "ready" ? "已就绪" : readiness.label) + " · " + kind;
}
