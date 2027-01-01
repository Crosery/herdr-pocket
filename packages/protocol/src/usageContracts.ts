/**
 * Focus tier distinguishing a provider's core primary quota buckets from
 * optional secondary/third-party buckets bundled in the same CLI response.
 * Omitted `focusTier` defaults to `"primary"` for backward compatibility.
 */
export type QuotaFocusTier = "primary" | "secondary";

export interface UsageRow {
  key: string;
  label: string;
  sessions: number;
  steps: number;
  prompts: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

export interface AgentUsageModelRow {
  model: string;
  steps: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  unpricedSteps: number;
}

export interface AgentQuotaBar {
  stale?: boolean;
  provider: string;
  account?: string;
  accountKey?: string;
  workspaceKey?: string;
  sampledAt?: number;
  lastSuccessAt?: number;
  label: string;
  usedPct: number;
  resetAt?: number;
  note?: string;
  windowMinutes?: number;
  source?: string;
  focusTier?: QuotaFocusTier;
  originProvider?: string;
  hostId?: string;
  hostName?: string;
}

export type HostSubscriptionAccountStatus = "ok" | "no_quota_api" | "needs_cli_upgrade" | "expired" | "error";

export interface HostSubscriptionAccount {
  stale?: boolean;
  id: string;
  provider: string;
  source: string;
  account?: string;
  accountKey?: string;
  workspaceKey?: string;
  sampledAt?: number;
  lastSuccessAt?: number;
  isActive?: boolean;
  switchable?: boolean;
  lastSeenAt?: number;
  plan?: string;
  status: HostSubscriptionAccountStatus;
  statusNote?: string;
  balanceText?: string;
  quotaCount: number;
  hostId?: string;
  hostName?: string;
}

export interface UsageTokenBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AgentUsageReport {
  harness: string;
  sessionKey?: string;
  model?: string;
  /** Detected authentication mode for this harness (`"oauth"` subscription vs `"api_key"` consumption). */
  authMode?: "oauth" | "api_key";
  session: {
    turns: number;
    steps: number;
    prompts: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    costUsd: number;
    unpricedSteps: number;
    contextTokens?: number;
    contextLimit?: number;
    contextPct?: number;
    /** Main turn only, from prompt to last metered step. Includes tool and queue time. */
    turnOutputRate?: { startedAt: number; elapsedMs: number; outputTokens: number };
    /** Session-scoped usage since local midnight (main session only). */
    todayCostUsd?: number;
    todayUnpricedSteps?: number;
    todaySteps?: number;
    todayTokens?: UsageTokenBreakdown;
    /** Aggregated usage across all descendant subagents of this session. */
    subagentCount?: number;
    subagentSteps?: number;
    subagentCostUsd?: number;
    subagentUnpricedSteps?: number;
    subagentTokens?: UsageTokenBreakdown;
    /** Descendant subagent usage since local midnight. */
    todaySubagentCostUsd?: number;
    todaySubagentSteps?: number;
    todaySubagentTokens?: UsageTokenBreakdown;
  } | null;
  models: AgentUsageModelRow[];
  day24h: { harness?: UsageRow; total: UsageRow } | null;
  day7d: { harness?: UsageRow; total: UsageRow } | null;
  quotas: AgentQuotaBar[];
}

export interface HostQuotasResult {
  quotas: AgentQuotaBar[];
  accounts?: HostSubscriptionAccount[];
  updatedAt: number;
  sources: string[];
}
