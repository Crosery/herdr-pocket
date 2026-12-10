import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Agent, AgentQuotaBar, AgentUsageModelRow, AgentUsageReport, UsageRow } from "@herdr-pocket/protocol";
import { findPrograms } from "./create.ts";
import { harnessId, type UnifloAdapter } from "./uniflo.ts";

const execFileAsync = promisify(execFile);

const WINDOW_CACHE_MS = 15_000;
const QUOTA_CACHE_MS = 30_000;
const QUOTA_CLI_TIMEOUT_MS = 3_500;
const QUOTA_CLI_MAX_BUFFER_BYTES = 512 * 1024;

interface CachedWindow {
  at: number;
  data: { rows: UsageRow[]; total: UsageRow };
}

const windowCache = new Map<string, CachedWindow>();
const windowInFlight = new Map<string, Promise<{ rows: UsageRow[]; total: UsageRow } | null>>();
let quotaCache: { at: number; bars: AgentQuotaBar[] } | null = null;
let quotaInFlight: Promise<AgentQuotaBar[]> | null = null;
let quotaCacheEpoch = 0;

function sanitizeAccountLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("@")) {
    const [local, domain] = trimmed.split("@");
    const masked = local && local.length > 2 ? `${local.slice(0, 2)}***` : "***";
    return domain ? `${masked}@${domain}` : masked;
  }
  return trimmed.slice(0, 32);
}

/** Parses `omp usage --json --redact` output defensively without forwarding secrets or emails. */
export function parseOmpUsageJson(raw: string): AgentQuotaBar[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const reports = (parsed as { reports?: unknown }).reports;
  if (!Array.isArray(reports)) return [];

  const bars: AgentQuotaBar[] = [];
  for (const r of reports) {
    if (!r || typeof r !== "object") continue;
    const rec = r as Record<string, unknown>;
    const provider = String(rec.provider ?? rec.providerId ?? rec.id ?? "").trim();
    if (!provider) continue;
    const account = sanitizeAccountLabel(rec.account ?? rec.label ?? rec.credentialId ?? rec.redactedAccount);

    const bucketList = Array.isArray(rec.windows)
      ? rec.windows
      : Array.isArray(rec.buckets)
        ? rec.buckets
        : Array.isArray(rec.limits)
          ? rec.limits
          : [rec];

    for (const b of bucketList) {
      if (!b || typeof b !== "object") continue;
      const item = b as Record<string, unknown>;
      const rawPct =
        typeof item.usedPct === "number"
          ? item.usedPct
          : typeof item.usedPercent === "number"
            ? item.usedPercent
            : typeof item.percent === "number"
              ? item.percent
              : typeof item.used_pct === "number"
                ? item.used_pct
                : typeof item.utilization === "number"
                  ? item.utilization * (item.utilization <= 1 ? 100 : 1)
                  : undefined;
      if (rawPct === undefined || !Number.isFinite(rawPct)) continue;
      const clamped = Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10));
      const label = String(item.label ?? item.window ?? item.name ?? "额度占用").trim().slice(0, 40) || "额度占用";
      const resetRaw = item.resetAt ?? item.reset_at ?? item.resetsAt;
      const resetAt =
        typeof resetRaw === "number" && Number.isFinite(resetRaw)
          ? resetRaw > 1e12
            ? resetRaw
            : resetRaw * 1000
          : typeof resetRaw === "string" && Date.parse(resetRaw)
            ? Date.parse(resetRaw)
            : undefined;
      const note = typeof item.note === "string" && item.note.trim() ? item.note.trim().slice(0, 80) : undefined;
      bars.push({
        provider,
        ...(account ? { account } : {}),
        label,
        usedPct: clamped,
        ...(resetAt ? { resetAt } : {}),
        ...(note ? { note } : {}),
      });
      if (bars.length >= 12) return bars;
    }
  }
  return bars;
}

function refreshOmpQuotasInBackground(): Promise<AgentQuotaBar[]> {
  if (quotaInFlight) return quotaInFlight;
  const epoch = quotaCacheEpoch;
  let job: Promise<AgentQuotaBar[]> | null = null;
  job = (async () => {
    try {
      const found = await findPrograms(["omp"]);
      const bin = found.get("omp");
      if (!bin) {
        if (epoch === quotaCacheEpoch) quotaCache = { at: Date.now(), bars: [] };
        return [];
      }
      const { stdout } = await execFileAsync(bin, ["usage", "--json", "--redact"], {
        timeout: QUOTA_CLI_TIMEOUT_MS,
        maxBuffer: QUOTA_CLI_MAX_BUFFER_BYTES,
      });
      const bars = parseOmpUsageJson(stdout);
      if (epoch === quotaCacheEpoch) quotaCache = { at: Date.now(), bars };
      return bars;
    } catch {
      const fallback = quotaCache?.bars ?? [];
      if (epoch === quotaCacheEpoch) quotaCache = { at: Date.now(), bars: fallback };
      return fallback;
    } finally {
      if (quotaInFlight === job) quotaInFlight = null;
    }
  })();
  quotaInFlight = job;
  return job;
}

/**
 * Non-blocking stale-while-revalidate reader for `omp usage --json --redact`:
 * returns cached quota bars immediately in O(1) (~0ms) and refreshes in the background when
 * missing or expired so `agent.usage` RPCs are never stalled by the 3.5s CLI probe.
 */
export async function getDefaultOmpQuotas(): Promise<AgentQuotaBar[]> {
  if (quotaCache && Date.now() - quotaCache.at < QUOTA_CACHE_MS) return quotaCache.bars;
  void refreshOmpQuotasInBackground();
  return quotaCache?.bars ?? [];
}

/** Seeds the `omp usage` quota cache asynchronously in the background without blocking startup or RPCs. */
export function warmOmpQuotasInBackground(): void {
  if (quotaCache && Date.now() - quotaCache.at < QUOTA_CACHE_MS) return;
  void refreshOmpQuotasInBackground();
}

export interface CachedSessionUsageSummary {
  steps: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  costUsd: number;
  unpricedSteps: number;
  contextTokens?: number;
  contextLimit?: number;
  model?: string;
}

export interface UsageLike {
  sessionUsage(
    sessionKey: string,
    opts?: { skipModels?: boolean; includeSubagents?: boolean },
  ): Promise<{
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
    todayCostUsd?: number;
    todayUnpricedSteps?: number;
    todaySteps?: number;
    todayTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    subagentCount?: number;
    subagentSteps?: number;
    subagentCostUsd?: number;
    subagentUnpricedSteps?: number;
    subagentTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    todaySubagentCostUsd?: number;
    todaySubagentSteps?: number;
    todaySubagentTokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    model?: string;
    models: AgentUsageModelRow[];
  }>;
  cachedSessionSummary?(sessionKey: string): CachedSessionUsageSummary | null;
  usage(since: string | undefined, groupBy: string): Promise<{ since?: number; rows: UsageRow[]; total: UsageRow }>;
}

function getWarmWindowUsage(since: "24h" | "7d"): { rows: UsageRow[]; total: UsageRow } | null {
  const hit = windowCache.get(since);
  if (hit && Date.now() - hit.at < WINDOW_CACHE_MS) return hit.data;
  return hit?.data ?? null;
}

async function cachedWindowUsage(uniflo: UsageLike, since: "24h" | "7d"): Promise<{ rows: UsageRow[]; total: UsageRow } | null> {
  const hit = windowCache.get(since);
  if (hit && Date.now() - hit.at < WINDOW_CACHE_MS) return hit.data;
  const runRefresh = () => {
    const existing = windowInFlight.get(since);
    if (existing) return existing;
    let p: Promise<{ rows: UsageRow[]; total: UsageRow } | null> | null = null;
    p = (async () => {
      try {
        const res = await uniflo.usage(since, "harness");
        const data = { rows: res.rows, total: res.total };
        windowCache.set(since, { at: Date.now(), data });
        return data;
      } catch {
        return windowCache.get(since)?.data ?? null;
      } finally {
        if (windowInFlight.get(since) === p) windowInFlight.delete(since);
      }
    })();
    windowInFlight.set(since, p);
    return p;
  };
  if (hit) {
    // Serve warm stale window immediately and revalidate asynchronously.
    void runRefresh();
    return hit.data;
  }
  return runRefresh();
}

function pickHarnessWindow(
  win: { rows: UsageRow[]; total: UsageRow } | null,
  harness: string,
): { harness?: UsageRow; total: UsageRow } | null {
  if (!win) return null;
  const norm = (harnessId(harness) ?? harness).toLowerCase();
  const matched = win.rows.find((r) => r.key.toLowerCase() === norm || r.label.toLowerCase() === harness.toLowerCase());
  return { ...(matched ? { harness: matched } : {}), total: win.total };
}

export function clearUsageCachesForTest(): void {
  windowCache.clear();
  windowInFlight.clear();
  quotaCacheEpoch += 1;
  quotaCache = null;
  quotaInFlight = null;
}

export async function getAgentUsageReport(
  agent: Agent,
  opts: {
    uniflo?: UsageLike;
    unifloReady?: boolean;
    sessionKey?: string;
    lite?: boolean;
    readOmpQuotas?: () => Promise<AgentQuotaBar[]>;
  } = {},
): Promise<AgentUsageReport> {
  const effectiveKey = opts.sessionKey ?? agent.sessionKey;
  const uniflo = opts.unifloReady === false ? undefined : opts.uniflo;
  const isLite = opts.lite === true;

  const sessionPromise =
    uniflo && effectiveKey
      ? uniflo.sessionUsage(effectiveKey, isLite ? { skipModels: true, includeSubagents: false } : { includeSubagents: true }).catch(() => null)
      : Promise.resolve(null);
  const w24Promise = uniflo
    ? isLite
      ? Promise.resolve(getWarmWindowUsage("24h"))
      : cachedWindowUsage(uniflo, "24h")
    : Promise.resolve(null);
  const w7Promise = uniflo
    ? isLite
      ? Promise.resolve(getWarmWindowUsage("7d"))
      : cachedWindowUsage(uniflo, "7d")
    : Promise.resolve(null);
  const quotaPromise = isLite
    ? Promise.resolve(quotaCache?.bars ?? [])
    : (opts.readOmpQuotas ?? getDefaultOmpQuotas)().catch(() => []);

  const [detail, w24, w7, quotas] = await Promise.all([sessionPromise, w24Promise, w7Promise, quotaPromise]);
  const cachedSummary = !detail && uniflo && effectiveKey ? (uniflo.cachedSessionSummary?.(effectiveKey) ?? null) : null;

  let session: AgentUsageReport["session"] = null;
  if (detail) {
    session = {
      turns: detail.turns,
      steps: detail.steps,
      prompts: detail.prompts,
      input: detail.input,
      output: detail.output,
      cacheRead: detail.cacheRead,
      cacheWrite: detail.cacheWrite,
      reasoning: detail.reasoning,
      costUsd: detail.costUsd,
      unpricedSteps: detail.unpricedSteps,
      ...(detail.contextTokens !== undefined ? { contextTokens: detail.contextTokens } : agent.contextTokens !== undefined ? { contextTokens: agent.contextTokens } : {}),
      ...(detail.contextLimit !== undefined ? { contextLimit: detail.contextLimit } : agent.contextLimit !== undefined ? { contextLimit: agent.contextLimit } : {}),
      ...(detail.contextPct !== undefined
        ? { contextPct: detail.contextPct }
        : agent.contextTokens !== undefined && agent.contextLimit
          ? { contextPct: (agent.contextTokens / agent.contextLimit) * 100 }
          : {}),
      ...(detail.todayCostUsd !== undefined ? { todayCostUsd: detail.todayCostUsd } : {}),
      ...(detail.todayUnpricedSteps !== undefined ? { todayUnpricedSteps: detail.todayUnpricedSteps } : {}),
      ...(detail.todaySteps !== undefined ? { todaySteps: detail.todaySteps } : {}),
      ...(detail.todayTokens !== undefined ? { todayTokens: detail.todayTokens } : {}),
      ...(detail.subagentCount !== undefined ? { subagentCount: detail.subagentCount } : {}),
      ...(detail.subagentSteps !== undefined ? { subagentSteps: detail.subagentSteps } : {}),
      ...(detail.subagentCostUsd !== undefined ? { subagentCostUsd: detail.subagentCostUsd } : {}),
      ...(detail.subagentUnpricedSteps !== undefined ? { subagentUnpricedSteps: detail.subagentUnpricedSteps } : {}),
      ...(detail.subagentTokens !== undefined ? { subagentTokens: detail.subagentTokens } : {}),
      ...(detail.todaySubagentCostUsd !== undefined ? { todaySubagentCostUsd: detail.todaySubagentCostUsd } : {}),
      ...(detail.todaySubagentSteps !== undefined ? { todaySubagentSteps: detail.todaySubagentSteps } : {}),
      ...(detail.todaySubagentTokens !== undefined ? { todaySubagentTokens: detail.todaySubagentTokens } : {}),
    };
  } else if (cachedSummary) {
    const contextTokens = cachedSummary.contextTokens ?? agent.contextTokens;
    const contextLimit = cachedSummary.contextLimit ?? agent.contextLimit;
    session = {
      turns: agent.turn ?? 0,
      steps: cachedSummary.steps,
      prompts: agent.turn ?? 0,
      input: cachedSummary.input,
      output: cachedSummary.output,
      cacheRead: cachedSummary.cacheRead,
      cacheWrite: cachedSummary.cacheWrite,
      reasoning: cachedSummary.reasoning,
      costUsd: cachedSummary.costUsd,
      unpricedSteps: cachedSummary.unpricedSteps,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      ...(contextTokens !== undefined && contextLimit ? { contextPct: (contextTokens / contextLimit) * 100 } : {}),
    };
  } else if (agent.costUsd !== undefined || agent.contextTokens !== undefined || agent.contextLimit !== undefined) {
    session = {
      turns: agent.turn ?? 0,
      steps: 0,
      prompts: agent.turn ?? 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      costUsd: agent.costUsd ?? 0,
      unpricedSteps: 0,
      ...(agent.contextTokens !== undefined ? { contextTokens: agent.contextTokens } : {}),
      ...(agent.contextLimit !== undefined ? { contextLimit: agent.contextLimit } : {}),
      ...(agent.contextTokens !== undefined && agent.contextLimit ? { contextPct: (agent.contextTokens / agent.contextLimit) * 100 } : {}),
    };
  }

  const resolvedModel = detail?.model ?? cachedSummary?.model ?? agent.model;
  return {
    harness: agent.harness,
    ...(effectiveKey ? { sessionKey: effectiveKey } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    session,
    models: detail?.models ?? [],
    day24h: pickHarnessWindow(w24, agent.harness),
    day7d: pickHarnessWindow(w7, agent.harness),
    quotas,
  };
}
