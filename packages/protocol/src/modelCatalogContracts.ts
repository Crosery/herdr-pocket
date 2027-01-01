/** Canonical thinking/reasoning effort level identifiers across supported harnesses. */
export type AgentThinkingLevel =
  | "off"
  | "none"
  | "minimal"
  | "min"
  | "low"
  | "medium"
  | "med"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent"
  | "auto"
  | "default"
  | "normal"
  | "fast"
  | "smart"
  | "rush"
  | (string & {});

export interface ModelCatalogEntry {
  id: string;
  label?: string;
  provider?: string;
  verified?: boolean;
  supportedEfforts?: string[];
  defaultEffort?: string;
  legacy?: boolean;
}

export interface AgentModelOption extends ModelCatalogEntry {
  id: string;
  label: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevels?: string[];
  effortModelMap?: Partial<Record<AgentThinkingLevel, string>>;
  source: "current" | "recent" | "catalog";
}

export interface AgentModelsResult {
  catalogPending?: boolean;
  catalogStale?: boolean;
  stale?: boolean;
  pending?: boolean;
  harness: string;
  currentModel?: string;
  currentThinking?: string;
  thinkingLevels?: string[];
  canSwitchThinking?: boolean;
  thinkingLabel?: string;
  canSwitch: boolean;
  reason?: string;
  modelRoles?: Record<string, string>;
  models: AgentModelOption[];
}
