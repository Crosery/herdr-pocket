/**
 * Structured multi-account inspection & atomic switch-and-recover tools for
 * the Relay Assistant (`list_accounts` & `switch_account_and_recover`).
 */
import {
  isManagedAccountProvider, managedAccountProviderTitle, normalizeManagedAccountProvider, sanitizeRegisteredAccountView,
  type AccountsListParams, type AccountsListResult, type Agent, type AccountSwitchErrorCode,
  type ManagedAccountProvider, type RegisteredAccountView,
} from "@herdr-pocket/protocol";
import { HOST_QUOTAS_TIMEOUT_MS } from "./boardAndAlerts.ts";
import type { ToolDef } from "./llmTypes.ts";
import { clip, oneLine } from "./speech.ts";

export const LIST_ACCOUNTS_TOOL_NAME = "list_accounts";
export const SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME = "switch_account_and_recover";
/** RPC timeout for listing/probing multi-account quotas across hosts. */
export const ACCOUNT_LIST_RPC_TIMEOUT_MS = HOST_QUOTAS_TIMEOUT_MS;
/** Bounded RPC timeout (ms) for atomic account switch + sequential stuck-session recovery. */
export const ACCOUNT_SWITCH_AND_RECOVER_TIMEOUT_MS = 120_000;
const DEFAULT_RECOVERY_SCOPE: QuotaRecoveryScope = "quota_stuck_only";
const MAX_REPORTED_RECOVERY_ITEMS = 8;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const QUOTA_ERROR_NOTE_RE = /\b429\b|quota|rate[ _-]?limit|credits?|limit reached|额度|配额|限流|用完|耗尽/i;

export type QuotaRecoveryScope = "quota_stuck_only" | "all_stale_provider";
export type AccountRecoveryErrorCode =
  | AccountSwitchErrorCode | "no_available_account" | "cooldown_active" | "login_failed" | "login_timeout";

export interface QuotaRecoveredAgentItem {
  agentKey: string; localId: string; harness: string; title?: string; sessionKey?: string;
  oldPid?: number; newPid?: number; reason: string; continued?: boolean;
  crossAccountRefused?: boolean; handoffSuggested?: boolean; error?: string;
}

export interface QuotaRecoveryReport {
  provider: ManagedAccountProvider; scope: QuotaRecoveryScope;
  resumed: QuotaRecoveredAgentItem[]; continued: QuotaRecoveredAgentItem[];
  skippedHealthy: QuotaRecoveredAgentItem[]; failed: QuotaRecoveredAgentItem[];
  summaryText: string; durationMs: number;
}

export type CompactActionIntentView =
  | { kind: "send_chat"; text: string }
  | { kind: "open_agent"; agentKey: string }
  | { kind: "rpc_switch_account"; deviceId?: string; provider: ManagedAccountProvider; accountId?: string; recoverStuck?: boolean; autoContinue?: boolean }
  | { kind: "rpc_recover_stuck"; deviceId?: string; provider?: ManagedAccountProvider; autoContinue?: boolean }
  | { kind: "open_quotas"; provider?: ManagedAccountProvider };

export interface CompactActionButtonView {
  id: string; label: string; tone?: "primary" | "secondary" | "danger"; intent: CompactActionIntentView;
}

export interface CompactActionCardView {
  version: 1; kind: "quota_recovery" | "approval" | "choice" | "session_jump" | "task_edit" | "info";
  title: string; summary?: string; statusTone?: "info" | "ok" | "warn" | "danger";
  facts?: Array<{ label: string; value: string }>; actions: CompactActionButtonView[];
}

export interface AccountsSwitchAndRecoverParams {
  provider: ManagedAccountProvider; accountId?: string; recoverStuck?: boolean;
  scope?: QuotaRecoveryScope; agentKeys?: string[]; autoContinue?: boolean;
  continueText?: string; trigger?: "manual" | "assistant" | "auto";
}

export interface AccountsSwitchAndRecoverResult {
  ok: boolean; provider: ManagedAccountProvider; previousAccountId?: string; previousAccountLabel?: string;
  activeAccountId?: string; activeAccountLabel?: string; activeRemainPct?: number;
  switched: boolean; rolledBack: boolean; error?: string; errorCode?: AccountRecoveryErrorCode;
  earliestResetAt?: number; recovery?: QuotaRecoveryReport; accounts?: RegisteredAccountView[];
  actionCard?: CompactActionCardView; summaryText: string;
}

export const ACCOUNT_RECOVERY_TOOL_DEFS: readonly ToolDef[] = [
  {
    name: LIST_ACCOUNTS_TOOL_NAME,
    description: "查询在线电脑已登记的 Claude / Codex / Antigravity(Gemini) 多账号剩余额度、重置倒计时与当前因额度受阻的会话数（只读零密钥）。",
    input_schema: {
      type: "object",
      properties: {
        device: { type: "string", description: "可选电脑名或 id；省略查全部在线电脑，传本机自动绑定当前主机" },
        provider: { type: "string", description: "可选提供商：claude / codex / google（支持 agy/antigravity/gemini/openai 别名）" },
        force_refresh: { type: "boolean", description: "true 强制刷新待命账号实时额度，默认 false" },
      },
    },
  },
  {
    name: SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME,
    description: "1 次调用原子完成「自动选最高额可用号（省略 account_id 时）→ 原子切换 → 仅重拉额度受阻会话 → 100% 跳过健康运行中会话与 Swarm → 可选续发继续」。",
    input_schema: {
      type: "object",
      properties: {
        device: { type: "string", description: "可选电脑名或 id；省略时自动沿用当前上下文绑定主机或唯一在线主机" },
        provider: { type: "string", description: "目标提供商：claude / codex / google（支持 agy/antigravity/gemini/openai 别名）" },
        account_id: { type: "string", description: "可选目标账号槽位 ID；省略则自动挑选最高剩余额度可用号" },
        recover_stuck: { type: "boolean", description: "切换后是否仅重拉额度受阻会话（健康会话 100% 跳过），默认 true" },
        auto_continue: { type: "boolean", description: "重拉就绪后是否幂等补发“继续”，默认 true" },
      },
      required: ["provider"],
    },
  },
];

function providerForHarness(harness: string | undefined): ManagedAccountProvider | null {
  const low = (harness ?? "").trim().toLowerCase();
  if (!low) return null;
  if (low.includes("claude")) return "claude";
  if (low.includes("codex") || low.includes("openai")) return "codex";
  if (low.includes("agy") || low.includes("antigravity") || low.includes("gemini")) return "google";
  return null;
}

function formatResetCountdown(ts: number | undefined, nowMs: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const diff = ts - nowMs;
  if (diff <= 0) return "已到重置点";
  const mins = Math.max(1, Math.round(diff / MS_PER_MINUTE));
  if (mins < 60) return `${mins} 分钟后重置`;
  const hrs = Math.floor(diff / MS_PER_HOUR);
  const remMins = Math.round((diff % MS_PER_HOUR) / MS_PER_MINUTE);
  return remMins > 0 ? `${hrs} 小时 ${remMins} 分后重置` : `${hrs} 小时后重置`;
}

function countQuotaStuckAgents(agents: readonly Agent[], deviceId: string, provider: ManagedAccountProvider): number {
  let count = 0;
  for (const a of agents) {
    if (a.isShell || a.deviceId !== deviceId || providerForHarness(a.harness) !== provider) continue;
    if (a.status === "working" && !a.errored) continue;
    if (a.errored || (a.status === "blocked" && QUOTA_ERROR_NOTE_RE.test(a.statusNote ?? ""))) count += 1;
  }
  return count;
}

function parseOptionalProvider(raw: unknown): ManagedAccountProvider | undefined {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) return undefined;
  const norm = normalizeManagedAccountProvider(raw);
  if (!norm) throw new Error(`不支持的提供商「${clip(oneLine(String(raw)), 32)}」，可选：claude、codex、google（或 agy/gemini）。`);
  return norm;
}

function formatAgentItemLabel(item: QuotaRecoveredAgentItem): string {
  return `${item.title?.trim() ? clip(oneLine(item.title), 28) : item.localId || item.agentKey}(${item.harness})`;
}

export function buildFallbackRecoveryCard(
  deviceId: string, deviceLabel: string, res: AccountsSwitchAndRecoverResult, nowMs: number,
): CompactActionCardView {
  const pTitle = managedAccountProviderTitle(res.provider);
  const rec = res.recovery;
  const facts: Array<{ label: string; value: string }> = [{ label: "电脑", value: deviceLabel }, { label: "提供商", value: pTitle }];
  if (res.activeAccountLabel) {
    facts.push({ label: "当前账号", value: `${res.activeAccountLabel}${typeof res.activeRemainPct === "number" ? `（剩 ${Math.round(res.activeRemainPct)}%）` : ""}` });
  }
  if (rec) {
    facts.push({ label: "会话恢复", value: `重拉 ${rec.resumed.length} · 续跑 ${rec.continued.length} · 跳过健康 ${rec.skippedHealthy.length}${rec.failed.length ? ` · 失败 ${rec.failed.length}` : ""}` });
  } else if (res.earliestResetAt) {
    facts.push({ label: "最早重置", value: formatResetCountdown(res.earliestResetAt, nowMs) });
  }
  const actions: CompactActionButtonView[] = !res.ok
    ? [{ id: "open_quotas", label: "查看额度池", tone: "primary", intent: { kind: "open_quotas", provider: res.provider } }]
    : rec && rec.failed.length > 0
      ? [
          { id: "retry_recover", label: `重试恢复 ${rec.failed.length} 个会话`, tone: "primary", intent: { kind: "rpc_recover_stuck", deviceId, provider: res.provider, autoContinue: true } },
          ...(rec.failed[0]?.agentKey ? [{ id: "open_failed", label: "打开受阻会话", tone: "secondary" as const, intent: { kind: "open_agent" as const, agentKey: rec.failed[0].agentKey } }] : []),
        ]
      : [{ id: "open_quotas", label: "查看账号额度", tone: "secondary", intent: { kind: "open_quotas", provider: res.provider } }];
  return {
    version: 1, kind: "quota_recovery",
    title: res.ok ? `${pTitle} 换号恢复完成` : `${pTitle} 暂无法自动换号`,
    summary: res.summaryText || (res.ok ? "已完成原子切换与受阻会话恢复" : res.error || "无可用高额账号"),
    statusTone: res.ok ? (rec?.failed.length ? "warn" : "ok") : "danger",
    facts, actions,
  };
}

export async function executeListAccountsTool(
  input: Record<string, unknown>,
  deps: {
    agents: readonly Agent[]; nowMs: number; deviceName: (id: string) => string;
    onHosts: <T>(device: unknown, fn: (id: string) => Promise<T>) => Promise<{ got: Array<{ id: string; value: T }>; failed: string[] }>;
    callRpc: (deviceId: string, method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  },
): Promise<{ out: string; step: string }> {
  const provider = parseOptionalProvider(input.provider);
  const params: AccountsListParams = { ...(provider ? { provider } : {}), forceRefresh: input.force_refresh === true };
  const { got, failed } = await deps.onHosts(input.device, (id) =>
    deps.callRpc(id, "accounts.list", params as unknown as Record<string, unknown>, ACCOUNT_LIST_RPC_TIMEOUT_MS) as Promise<AccountsListResult>,
  );
  const lines: string[] = [];
  let totalAccounts = 0;
  for (const { id, value } of got) {
    const devLabel = deps.deviceName(id);
    const sanitized = (value?.accounts ?? []).map(sanitizeRegisteredAccountView);
    totalAccounts += sanitized.length;
    if (!sanitized.length) { lines.push(`${devLabel}：暂无已登记的${provider ? managedAccountProviderTitle(provider) : "受管"}账号。`); continue; }
    const byProv = new Map<ManagedAccountProvider, RegisteredAccountView[]>();
    for (const acc of sanitized) if (isManagedAccountProvider(acc.provider)) byProv.set(acc.provider, [...(byProv.get(acc.provider) ?? []), acc]);
    for (const [prov, list] of byProv) {
      lines.push(`${devLabel} · ${managedAccountProviderTitle(prov)}（${list.length} 个账号，受阻会话 ${countQuotaStuckAgents(deps.agents, id, prov)} 个）：`);
      for (const acc of list) {
        const tag = acc.isActive ? "当前" : acc.switchable && acc.slotAvailable !== false ? "待命可切" : "不可切";
        const pct = typeof acc.primaryRemainPct === "number" ? `剩 ${Math.round(acc.primaryRemainPct)}%` : `状态=${acc.status}`;
        const reset = formatResetCountdown(acc.retryAfterUntilMs ?? acc.primaryResetAt, deps.nowMs);
        lines.push(`  - [${tag}] ${acc.label}（id=${acc.id}）| ${pct}${reset ? ` | ${reset}` : ""}`);
      }
    }
  }
  for (const f of failed) lines.push(`未查成：${f}`);
  return { out: lines.join("\n") || "当前在线电脑未查到已登记账号。", step: `查看了 ${totalAccounts} 个账号额度` };
}

export async function executeSwitchAccountAndRecoverTool(
  input: Record<string, unknown>,
  deps: {
    nowMs: number; deviceName: (id: string) => string; resolveDevice: (device: unknown) => string;
    callRpc: (deviceId: string, method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;
  },
): Promise<{ out: string; step: string; actionCard: CompactActionCardView }> {
  const provider = parseOptionalProvider(input.provider);
  if (!provider) throw new Error("需要指定 provider（claude、codex 或 google/agy）。");
  const deviceId = deps.resolveDevice(input.device);
  const deviceLabel = deps.deviceName(deviceId);
  const accountId = typeof input.account_id === "string" && input.account_id.trim() ? input.account_id.trim() : undefined;
  const rpcParams: AccountsSwitchAndRecoverParams = {
    provider, ...(accountId ? { accountId } : {}),
    recoverStuck: input.recover_stuck !== false, scope: DEFAULT_RECOVERY_SCOPE,
    autoContinue: input.auto_continue !== false, trigger: "assistant",
  };
  const res = (await deps.callRpc(
    deviceId, "accounts.switchAndRecover", rpcParams as unknown as Record<string, unknown>, ACCOUNT_SWITCH_AND_RECOVER_TIMEOUT_MS,
  )) as AccountsSwitchAndRecoverResult;

  const pTitle = managedAccountProviderTitle(provider);
  const card = res.actionCard ?? buildFallbackRecoveryCard(deviceId, deviceLabel, res, deps.nowMs);
  const lines: string[] = [];
  if (!res.ok) {
    const resetText = formatResetCountdown(res.earliestResetAt, deps.nowMs);
    lines.push(`${deviceLabel} · ${pTitle} 换号未完成：${res.error || res.summaryText || res.errorCode || "未知原因"}${res.rolledBack ? "（已自动回滚原凭据）" : ""}${resetText ? `；最早重置：${resetText}` : ""}`);
  } else {
    const pct = typeof res.activeRemainPct === "number" ? `，剩 ${Math.round(res.activeRemainPct)}%` : "";
    const fromText = res.previousAccountLabel ? `（原：${res.previousAccountLabel}）` : "";
    lines.push(res.switched
      ? `${deviceLabel} · ${pTitle} 已切至「${res.activeAccountLabel ?? res.activeAccountId ?? "目标账号"}」${pct}${fromText}。`
      : `${deviceLabel} · ${pTitle} 保持当前账号「${res.activeAccountLabel ?? "当前号"}」${pct}并执行受阻恢复。`);
    const rec = res.recovery;
    if (rec) {
      lines.push(`恢复结果：重拉 ${rec.resumed.length} 个、续发继续 ${rec.continued.length} 个、保护跳过健康会话 ${rec.skippedHealthy.length} 个${rec.failed.length ? `、失败 ${rec.failed.length} 个` : ""}。`);
      if (rec.resumed.length) lines.push(`- 已重拉：${rec.resumed.slice(0, MAX_REPORTED_RECOVERY_ITEMS).map(formatAgentItemLabel).join("、")}`);
      if (rec.skippedHealthy.length) lines.push(`- 已跳过（健康运行中/未打断）：${rec.skippedHealthy.slice(0, MAX_REPORTED_RECOVERY_ITEMS).map(formatAgentItemLabel).join("、")}`);
      if (rec.failed.length) lines.push(`- 未自动恢复：${rec.failed.slice(0, MAX_REPORTED_RECOVERY_ITEMS).map((f) => `${formatAgentItemLabel(f)}[${f.crossAccountRefused ? "跨号拒接，建议交接新开" : f.error || f.reason}]`).join("；")}`);
    }
  }
  lines.push(`actionCard: ${JSON.stringify(card)}`);
  const resumedCount = res.recovery?.resumed.length ?? 0;
  return {
    out: lines.join("\n"),
    step: res.ok ? (resumedCount > 0 ? `切换 ${pTitle} 账号并恢复 ${resumedCount} 个受阻会话` : `切换 ${pTitle} 账号完成`) : `${pTitle} 换号未完成`,
    actionCard: card,
  };
}
