import type { Agent } from "./agentIdentity.ts";
import type { AgentQuotaBar, AgentUsageReport } from "./usageContracts.ts";
import type { ConvEvent } from "./eventOrder.ts";
import {
  evaluateQuotaAlerts,
  sortQuotasForAgent,
  computeQuotaPace,
  formatQuotaResetCountdown,
  inferQuotaWindowMinutes,
  normalizeQuotaProviderKey,
  quotaProviderTitle,
  type QuotaPaceSummary,
} from "./quotaSummary.ts";

export interface TurnTelemetryMetrics {
  ttftMs: number | null;
  tps: number | null;
  speedSource: "turn" | "events" | null;
  cacheHitPct: number | null;
  contextTokens: number;
  contextLimit: number;
  contextLimitInferred: boolean;
  usedPct: number | null;
  remainPct: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function fmtPctClean(pct: number): string {
  const clamped = clampPct(pct);
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function fmtLatencyClean(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)}s`;
}

export function normalizeQuotaWindowLabel(rawLabel: string, providerTitle?: string): string {
  const [window = "", ...parts] = rawLabel.split("·").map((part) => part.trim());
  const suffix = parts.filter((part) => part && part.toLowerCase() !== providerTitle?.toLowerCase());
  let label = window || "窗口";
  if (/^5\s*(?:小时|hr?s?)(?:滑动)?(?:窗口)?$/i.test(window)) label = "5h窗口";
  else if (/^(?:7\s*(?:天|days?|d)(?:周额度)?|weekly|周额度|每周)$/i.test(window)) label = "周额度";
  else if (/^(?:24\s*(?:小时|h)|1\s*(?:天|d)|daily|日额度|每日)$/i.test(window)) label = "日额度";
  return [label, ...suffix].join(" · ");
}

interface QuotaWindow {
  windowLabel: string;
  remainPct: number;
  usedPct: number;
  resetText: string;
  account?: string;
  note?: string;
  pace: QuotaPaceSummary | null;
}

export function groupQuotasByProvider(quotas: readonly AgentQuotaBar[], now = Date.now()) {
  const groups = new Map<string, { providerKey: string; title: string; bars: QuotaWindow[] }>();
  for (const q of quotas) {
    const providerKey = normalizeQuotaProviderKey(q.provider);
    let group = groups.get(providerKey);
    if (!group) {
      group = { providerKey, title: quotaProviderTitle(q.provider), bars: [] };
      groups.set(providerKey, group);
    }
    group.bars.push({
      windowLabel: normalizeQuotaWindowLabel(q.label, group.title),
      remainPct: Math.round(clampPct(100 - q.usedPct) * 10) / 10,
      usedPct: clampPct(q.usedPct),
      resetText: formatQuotaResetCountdown(q.resetAt, now),
      account: q.account,
      note: q.note,
      pace: computeQuotaPace(q.usedPct, q.resetAt, inferQuotaWindowMinutes(q), now),
    });
  }
  return [...groups.values()];
}

export function usageQuotaSummary(
  quotas: AgentQuotaBar[],
  harness: string,
  model: string | undefined,
  warnRemainingPct: number,
  nowMs = Date.now(),
) {
  const sorted = sortQuotasForAgent(quotas, harness, model);
  return {
    groups: groupQuotasByProvider(sorted, nowMs),
    alerts: evaluateQuotaAlerts(sorted, { warnRemainingPct, nowMs }),
  };
}

/** Show timing or severity once. The window row already carries the remaining fraction and reset. */
export function selectUsageProvider(data: ReturnType<typeof usageQuotaSummary>, selected?: string | null) {
  const active = data.groups.find((g) => g.providerKey === selected) ?? data.groups[0];
  const alerts = data.alerts.filter((a) => a.providerKey === active?.providerKey);
  const alert = alerts[0];
  if (!alert) return { active, alerts, hint: "" };
  const window = normalizeQuotaWindowLabel(alert.windowLabel, alert.providerTitle);
  const status = alert.severity === "exhausted" ? "已耗尽" : alert.pace?.projectedExhaustText || "余量不足";
  return { active, alerts, hint: `${window} ${status}${alerts.length > 1 ? ` · 另有 ${alerts.length - 1} 项` : ""}` };
}

/** Only the current request may publish or finish. A manual refresh supersedes background reads. */
export function createUsageRequests() {
  const active = new Map<string, { lite: boolean }>();
  return {
    pending: (key: string) => active.has(key),
    reset: () => active.clear(),
    start(key: string, lite: boolean) {
      if (lite && active.get(key)?.lite === false) return;
      const request = { lite };
      active.set(key, request);
      const current = () => active.get(key) === request;
      return { current, finish: () => current() && active.delete(key) };
    },
  };
}

/** Full snapshots carry descendant totals and model detail omitted by background reads. */
export function mergeLiteUsageReport(prev: AgentUsageReport | null, next: AgentUsageReport): AgentUsageReport {
  if (!prev || prev.sessionKey !== next.sessionKey || prev.harness !== next.harness) return next;
  return {
    ...next,
    model: next.model ?? prev.model,
    models: next.models.length ? next.models : prev.models,
    day24h: next.day24h ?? prev.day24h,
    day7d: next.day7d ?? prev.day7d,
    session:
      next.session && prev.session && prev.session.subagentCount !== undefined
        ? {
            subagentCount: prev.session.subagentCount,
            subagentSteps: prev.session.subagentSteps,
            subagentCostUsd: prev.session.subagentCostUsd,
            subagentUnpricedSteps: prev.session.subagentUnpricedSteps,
            subagentTokens: prev.session.subagentTokens,
            todaySubagentCostUsd: prev.session.todaySubagentCostUsd,
            todaySubagentSteps: prev.session.todaySubagentSteps,
            todaySubagentTokens: prev.session.todaySubagentTokens,
            ...next.session,
          }
        : next.session,
  };
}

export function sessionTotals(s: NonNullable<AgentUsageReport["session"]>) {
  const steps = s.steps + (s.subagentSteps ?? 0);
  const cost = s.costUsd + (s.subagentCostUsd ?? 0);
  const unpriced = s.unpricedSteps + (s.subagentUnpricedSteps ?? 0);
  const todayCost = (s.todayCostUsd ?? s.costUsd) + (s.todaySubagentCostUsd ?? 0);
  const todaySteps = (s.todaySteps ?? s.steps) + (s.todaySubagentSteps ?? 0);
  const costScope = s.todayCostUsd == null ? "session"
    : cost === todayCost && steps === todaySteps && unpriced === (s.todayUnpricedSteps ?? s.unpricedSteps)
      ? "same" : "both";
  return {
    steps, cost, unpriced, todayCost, todaySteps, costScope,
    input: s.input + (s.subagentTokens?.input ?? 0),
    output: s.output + (s.subagentTokens?.output ?? 0),
    cache: s.cacheRead + (s.subagentTokens?.cacheRead ?? 0),
  };
}

/**
 * Infers a conservative fallback context window limit for internal aliases or
 * harnesses where upstream reporting leaves `context_limit` unset/null.
 */
export function inferFallbackContextLimit(model?: string, harness?: string, contextTokens = 0): number {
  const m = (model ?? "").trim().toLowerCase();
  const h = (harness ?? "").trim().toLowerCase();
  // Match explicit model families FIRST so third-party models running under Claude Code or
  // another harness (e.g. `claude-code` + `deepseek-chat` / `deepseek-v4.1-flash`) never get
  // clobbered by the host harness's default context window.
  if (m.includes("gemini")) {
    return contextTokens > 1_048_576 ? 2_097_152 : 1_048_576;
  }
  if (/deepseek-v4/.test(m)) {
    return 1_048_576;
  }
  if (/\b(?:1m|1000k)\b/.test(m) || /claude[- ]?(?:opus|sonnet)[- ]?(?:4[.-]6|5)/.test(m)) {
    return 1_000_000;
  }
  if (m.includes("claude")) {
    return contextTokens > 200_000 ? 1_000_000 : 200_000;
  }
  if (/(?:gpt-5|gpt-6|codex)/.test(m)) {
    return contextTokens > 272_000 ? 1_000_000 : 272_000;
  }
  if (/minimax-m3/.test(m)) {
    return 1_000_000;
  }
  if (m.includes("minimax")) {
    return contextTokens > 204_800 ? 1_000_000 : 204_800;
  }
  if (m.includes("deepseek")) {
    return contextTokens > 131_072 ? 1_048_576 : 131_072;
  }
  if (m.includes("mimo")) {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (m.includes("kimi") || m.includes("qwen3")) {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (m.includes("grok")) {
    return contextTokens > 256_000 ? 1_000_000 : 256_000;
  }

  // Fallback by harness only when the model ID did not match any known model family.
  if (h === "antigravity" || h === "gemini" || h === "gemini-cli") {
    return contextTokens > 1_048_576 ? 2_097_152 : 1_048_576;
  }
  if (h === "claude" || h === "claude-code") {
    return contextTokens > 200_000 ? 1_000_000 : 200_000;
  }
  if (h === "codex") {
    return contextTokens > 272_000 ? 1_000_000 : 272_000;
  }
  if (h === "minimax" || h === "mcode" || h === "minimax-code") {
    return contextTokens > 204_800 ? 1_000_000 : 204_800;
  }
  if (h === "dsh") {
    return contextTokens > 131_072 ? 1_048_576 : 131_072;
  }
  if (h === "mimocode" || h === "mimo") {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (h === "kimi" || h === "kimi-code" || h === "qwen" || h === "qoder") {
    return contextTokens > 262_144 ? 1_000_000 : 262_144;
  }
  if (h === "grok") {
    return contextTokens > 256_000 ? 1_000_000 : 256_000;
  }
  return 0;
}

/**
 * Computes honest TTFT, generation TPS, cache hit %, and context window fill ratios
 * solely from observed conversation events, usage reports, and agent metadata.
 */
export function computeTurnTelemetry(
  events: readonly ConvEvent[] | undefined,
  report: AgentUsageReport | null | undefined,
  agent?: Pick<Agent, "contextTokens" | "contextLimit" | "cacheHitPct" | "model" | "harness" | "sessionKey"> | null,
): TurnTelemetryMetrics {
  if (report?.sessionKey && agent?.sessionKey && report.sessionKey !== agent.sessionKey) report = null;
  const session = report?.session ?? null;
  const sessionTokens = Math.max(0, session?.contextTokens ?? 0);
  const liveAgentTokens = Math.max(0, agent?.contextTokens ?? 0);
  const contextTokens = Math.max(sessionTokens, liveAgentTokens);

  const rawLimit = Math.max(0, session?.contextLimit ?? agent?.contextLimit ?? 0);
  const resolvedModel = report?.model || agent?.model;
  const resolvedHarness = report?.harness || agent?.harness;
  const inferredLimit =
    rawLimit === 0 && contextTokens > 0 ? inferFallbackContextLimit(resolvedModel, resolvedHarness, contextTokens) : 0;
  const contextLimit = rawLimit > 0 ? rawLimit : inferredLimit;
  const contextLimitInferred = rawLimit === 0 && inferredLimit > 0;

  let rawPct: number | null = null;
  if (contextLimit > 0 && contextTokens > 0 && (liveAgentTokens > sessionTokens || contextLimitInferred)) {
    rawPct = clampPct((contextTokens / contextLimit) * 100);
  } else if (typeof session?.contextPct === "number" && Number.isFinite(session.contextPct)) {
    rawPct = clampPct(session.contextPct);
  } else if (contextLimit > 0 && contextTokens > 0) {
    rawPct = clampPct((contextTokens / contextLimit) * 100);
  }
  const usedPct = rawPct !== null ? Math.round(rawPct * 10) / 10 : null;
  const remainPct = usedPct !== null ? Math.round(Math.max(0, 100 - usedPct) * 10) / 10 : null;

  const inputTokens = Math.max(0, session?.input ?? 0);
  const cacheReadTokens = Math.max(0, session?.cacheRead ?? 0);
  const cacheWriteTokens = Math.max(0, session?.cacheWrite ?? 0);
  const outputTokens = Math.max(0, session?.output ?? 0);

  const cacheDenom = inputTokens + cacheReadTokens + cacheWriteTokens;
  const sessionCacheHitPct =
    cacheReadTokens > 0 && cacheDenom > 0 ? Math.round((cacheReadTokens / cacheDenom) * 1000) / 10 : null;
  const cacheHitPct =
    sessionCacheHitPct !== null
      ? sessionCacheHitPct
      : typeof agent?.cacheHitPct === "number" && Number.isFinite(agent.cacheHitPct) && agent.cacheHitPct > 0
        ? Math.round(clampPct(agent.cacheHitPct) * 10) / 10
        : null;

  const timing = latestTurnTiming(events, session?.turnOutputRate, agent?.sessionKey ?? report?.sessionKey);
  return {
    ...timing,
    cacheHitPct,
    contextTokens,
    contextLimit,
    contextLimitInferred,
    usedPct,
    remainPct,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
  };
}

const MS_PER_SECOND = 1_000;
// Keep the legacy event-only reliability bounds for old hosts and partial stream frames.
const LEGACY_TIMING = {
  minLatency: 80,
  maxLatency: 180_000,
  minOutput: 8,
  minMs: 300,
  maxMs: 600_000,
  minRate: 0.5,
  maxRate: 2000,
};

function latestTurnTiming(
  events: readonly ConvEvent[] | undefined,
  rate: NonNullable<AgentUsageReport["session"]>["turnOutputRate"],
  sessionKey?: string,
): Pick<TurnTelemetryMetrics, "ttftMs" | "tps" | "speedSource"> {
  let start: number | undefined;
  let first: number | undefined;
  let end: number | undefined;
  let usage: Extract<ConvEvent, { kind: "usage" }> | undefined;
  // Only the latest real prompt can affect the HUD. Synthetic injections are not turn boundaries.
  if (events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (sessionKey && e.session && e.session !== sessionKey) continue;
      if (e.kind === "turn_start" || (e.kind === "user_message" && !e.synthetic)) {
        start = e.ts;
        // Retransmitted chunks may have a timestamp before the turn. Repair only that rare suffix.
        if ((first !== undefined && first < start) || (end !== undefined && end < start)) {
          first = end = undefined;
          for (let j = i + 1; j < events.length; j++) {
            const candidate = events[j]!;
            if (candidate.ts < start || (sessionKey && candidate.session && candidate.session !== sessionKey)) continue;
            if (candidate.kind === "turn_end") end = candidate.ts;
            if (
              candidate.kind === "assistant_message" ||
              candidate.kind === "tool_call" ||
              candidate.kind === "reasoning"
            )
              first ??= candidate.ts;
          }
        }
        break;
      }
      if (e.kind === "assistant_message" || e.kind === "tool_call" || e.kind === "reasoning") first = e.ts;
      else if (e.kind === "turn_end") end ??= e.ts;
      else if (e.kind === "usage" && (e.output ?? 0) >= LEGACY_TIMING.minOutput) usage ??= e;
    }
  }
  const delay = first !== undefined && start !== undefined ? first - start : 0;
  const ttftMs = delay >= LEGACY_TIMING.minLatency && delay <= LEGACY_TIMING.maxLatency ? delay : null;
  if (
    rate &&
    rate.startedAt > 0 &&
    Number.isFinite(rate.startedAt) &&
    (start === undefined || start <= rate.startedAt) &&
    rate.elapsedMs > 0 &&
    Number.isFinite(rate.elapsedMs) &&
    rate.outputTokens > 0 &&
    Number.isFinite(rate.outputTokens)
  ) {
    const tps = (rate.outputTokens * MS_PER_SECOND) / rate.elapsedMs;
    if (Number.isFinite(tps)) return { ttftMs, tps, speedSource: "turn" };
  }
  if (usage?.output && start !== undefined) {
    const elapsed = (end ?? usage.ts) - (first ?? start);
    const tps = usage.output / (elapsed / MS_PER_SECOND);
    if (
      elapsed >= LEGACY_TIMING.minMs &&
      elapsed <= LEGACY_TIMING.maxMs &&
      tps > LEGACY_TIMING.minRate &&
      tps < LEGACY_TIMING.maxRate
    ) {
      return { ttftMs, tps: Math.round(tps * 10) / 10, speedSource: "events" };
    }
  }
  return { ttftMs, tps: null, speedSource: null };
}

export function formatOutputRate(tps: number): string {
  return `${tps < 0.05 ? "<0.1" : tps.toFixed(1)} tok/s`;
}
