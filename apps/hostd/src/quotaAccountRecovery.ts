/**
 * Hostd orchestration engine for fast account switching, non-race in-place
 * session recovery with hard health protection, auto-switch failover policy
 * (120s anti-ping-pong cooldown + same-cycle exhausted guard), and terminal-free
 * managed CLI OAuth/device-code login.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
  ACCOUNT_LOGIN_SESSION_TTL_MS, QUOTA_EXIT_CTRL_C_INTERVAL_MS, QUOTA_EXIT_REAP_BUDGET_MS,
  QUOTA_POPUP_ESC_MAX_MS, QUOTA_POPUP_ESC_STEP_MS, QUOTA_RECOVERY_CONTINUE_TEXT, QUOTA_RECOVERY_MAX_CONCURRENCY,
  buildQuotaRecoveryActionCard, classifyQuotaRecoveryEligibility, createDefaultAutoAccountSwitchPolicy,
  getPausedAccountIds, isAutoSwitchEnabledForProvider, isManagedAccountProvider, isSecretLikeAccountString,
  managedAccountProviderTitle, managedProviderForHarness, normalizeAutoAccountSwitchPolicy,
  pickBestSwitchableAccount,
  type AccountSwitchManualActionItem,
  type AccountsLoginPollParams, type AccountsLoginSessionView, type AccountsLoginStartParams,
  type AccountsPolicyGetResult, type AccountsPolicySetParams, type AccountsRecoverStuckParams,
  type AccountsRecoverStuckResult, type AccountsSwitchAndRecoverParams, type AccountsSwitchAndRecoverResult,
  type Agent, type AutoAccountSwitchPolicy, type ManagedAccountProvider,
  type QuotaRecoveredAgentItem, type QuotaRecoveryReport, type QuotaRecoveryScope,
} from "@herdr-pocket/protocol";
import type { AccountRegistryManager } from "./accountRegistry.ts";
import { detectScreenInlineQuotaError, endsInPanel, HcAdapter, type HcTerminal } from "./hc.ts";
import type { ScreenSnapshot } from "./hcscreen.ts";
import { wakeEditorReady } from "./restartContinue.ts";
import { resumePrompt } from "./resumeInPlaceSwitch.ts";
import { buildFallbackResumeArgv, formatInPlaceResumeCommand, isActualBareShell, withCodexResumeCwdFlag } from "./sessionRestore.ts";
import { resolveQuotaCliCandidates } from "./usage.ts";

const POLICY_FILE_NAME = "auto-switch-policy.json";
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const READY_WAIT_BUDGET_MS = 20_000;
const READY_POLL_MS = 250;
const CTRL_C_FALLBACK_AFTER_MS = 1_500;
const MAX_PROBE_CANDIDATES_PER_SWITCH = 4;
const MAX_CLAIMED_CONTINUE_KEYS = 256;
const MAX_LOGIN_SESSIONS = 8;
const INITIAL_LOGIN_URL_WAIT_MS = 600;
const INITIAL_LOGIN_URL_POLL_MS = 50;

const QUOTA_PANEL_HINT_RE = /\b(?:quota|rate[\s_-]?limit|out\s+of\s+(?:usage|credits)|hit\s+your\s+limit|upgrade\s+plan|switch\s+account)\b|额度|配额|已达上限|切换账号/i;
const QUOTA_MENU_PROMPT_RE = /(?:select\s+an\s+option|choose\s+an\s+option|^\s*[>›❯•]\s*\d+\.|^\s*\d+\.\s+(?:upgrade|switch|retry|continue|cancel)|press\s+esc|\[enter\])/im;
const PRESS_CTRL_D_AGAIN_RE = /\b(?:press\s+)?ctrl\+d\s+again\s+to\s+(?:quit|exit)\b/i;
const CROSS_ACCOUNT_REFUSAL_RE = /\b(?:belongs?\s+to\s+(?:a\s+)?(?:different|another)\s+account|cannot\s+resume.*(?:different|another)\s+account|conversation\s+not\s+found\s+for\s+this\s+account|account\s+mismatch|switch\s+back\s+to\s+the\s+original\s+account|unauthorized\s+to\s+resume)\b|不属于当前账号|跨账号.*(?:无法|拒绝|不支持)/i;
const LOGIN_URL_RE = /https:\/\/[^\s"'<>)\]]+/i;
const DEVICE_CODE_RE = /(?:code|代码|验证码)[^A-Z0-9]{0,16}\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/i;
const GENERIC_DEVICE_CODE_RE = /\b([A-Z]{2,4}[0-9][A-Z0-9]{0,2}-[A-Z0-9]{4,5}|[A-Z0-9]{4}-[A-Z0-9]{4})\b/;

export interface LoginSpawnHandle {
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface QuotaRecoveryHostDeps {
  registry: AccountRegistryManager;
  vaultRoot: string;
  hostId?: () => string | undefined;
  listAgents: () => Agent[];
  getTerminal: (localId: string) => HcTerminal | undefined;
  inspectTerminal: (localId: string) => Promise<HcTerminal | undefined>;
  refreshTerminals: () => Promise<void>;
  snapshotTerminal: (localId: string) => Promise<{ text: string; frame: ScreenSnapshot | null }>;
  sendInput: (localId: string, data: string) => Promise<void>;
  sendShellCommand: (localId: string, command: string, shell: string, term: HcTerminal) => Promise<void>;
  sendContinueText: (localId: string, text: string, harness: string, target: HcTerminal) => Promise<void>;
  resolveResumePlan: (agent: Agent, term: HcTerminal) => Promise<{ argv: string[]; cwd?: string } | null>;
  hasInlineQuotaError: (agentKey: string) => boolean;
  clearInlineQuotaError: (agentKey: string) => void;
  getProgramStartedAt: (agent: Agent, term?: HcTerminal) => number | undefined;
  hasActiveSwarmOrSubagents?: (agent: Agent) => boolean;
  refreshProviderQuota: (provider: ManagedAccountProvider) => Promise<void>;
  onAutoSwitchNotice?: (result: AccountsSwitchAndRecoverResult) => void;
  isProcessReaped?: (pid: number) => boolean;
  resolveLoginCommand?: (provider: ManagedAccountProvider) => { bin: string; args: string[]; env?: NodeJS.ProcessEnv } | null;
  spawnLoginProcess?: (bin: string, args: readonly string[], env: NodeJS.ProcessEnv) => LoginSpawnHandle;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readyWaitBudgetMs?: number;
  exitReapBudgetMs?: number;
  popupEscMaxMs?: number;
}

interface LoginSessionRecord { view: AccountsLoginSessionView; label?: string; proc?: LoginSpawnHandle; done: Promise<void>; }

function defaultIsProcessReaped(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException)?.code === "ESRCH"; }
}

function atomicWritePrivate(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: PRIVATE_DIR_MODE });
  const tmp = join(dirname(targetPath), `.${Date.now()}-${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", PRIVATE_FILE_MODE);
    const buf = Buffer.from(content, "utf8");
    for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd); closeSync(fd); fd = null;
    try { chmodSync(tmp, PRIVATE_FILE_MODE); } catch {}
    renameSync(tmp, targetPath);
  } catch (err) {
    if (fd !== null) { try { closeSync(fd); } catch {} }
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function hasQuotaPopupOnScreen(screenText: string, harness: string): boolean {
  if (!screenText.trim()) return false;
  if (detectScreenInlineQuotaError(screenText, { harness })) return true;
  const tail = stripVTControlCharacters(screenText).split(/\r?\n/).slice(-14).join("\n");
  return QUOTA_PANEL_HINT_RE.test(tail) && (endsInPanel(screenText) || QUOTA_MENU_PROMPT_RE.test(tail));
}

export function detectCrossAccountResumeRefusal(screenText: string): boolean {
  return Boolean(screenText && CROSS_ACCOUNT_REFUSAL_RE.test(stripVTControlCharacters(screenText)));
}

function healthySkipLabel(skipReason: string): string {
  if (skipReason === "active_subagents_or_swarm") return "存在活跃子代理/协作任务，已保护跳过";
  if (skipReason === "already_on_new_account") return "已使用新账号启动，无需重拉";
  return "健康运行中，已保护跳过";
}

function buildRecoverySummary(resumed: number, continued: number, skippedHealthy: number, failed: number): string {
  const parts: string[] = [];
  if (resumed > 0) parts.push(`重拉 ${resumed} 个受阻会话${continued > 0 ? `（${continued} 个已续发继续）` : ""}`);
  if (skippedHealthy > 0) parts.push(`跳过 ${skippedHealthy} 个健康运行中会话`);
  if (failed > 0) parts.push(`${failed} 个未恢复`);
  return parts.length > 0 ? parts.join("，") : "当前没有需要恢复的受阻会话";
}

function sanitizeSafeErr(msg: string): string {
  return isSecretLikeAccountString(msg) ? "执行失败" : msg.slice(0, 160);
}

export class QuotaAccountRecoveryManager {
  private readonly deps: QuotaRecoveryHostDeps;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly isReaped: (pid: number) => boolean;
  private readonly policyPath: string;
  private policy: AutoAccountSwitchPolicy;
  private readonly lastSwitchAtByProvider = new Map<ManagedAccountProvider, number>();
  private readonly cooldownUntilByProvider = new Map<ManagedAccountProvider, number>();
  private readonly exhaustedCycleSlots = new Map<ManagedAccountProvider, Map<string, number>>();
  private readonly autoSwitchInFlight = new Set<ManagedAccountProvider>();
  private readonly claimedContinueKeys = new Set<string>();
  private readonly loginSessions = new Map<string, LoginSessionRecord>();
  private switchEpoch = 0;

  constructor(deps: QuotaRecoveryHostDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => delay(ms));
    this.isReaped = deps.isProcessReaped ?? defaultIsProcessReaped;
    this.policyPath = join(deps.vaultRoot, POLICY_FILE_NAME);
    this.policy = this.loadPolicy();
  }

  stop(): void {
    for (const rec of this.loginSessions.values()) {
      if (rec.proc && (rec.view.status === "starting" || rec.view.status === "awaiting_user")) {
        try { rec.proc.kill("SIGTERM"); } catch {}
        rec.view.status = "cancelled";
      }
    }
    this.loginSessions.clear();
  }

  private loadPolicy(): AutoAccountSwitchPolicy {
    try {
      if (!existsSync(this.policyPath)) return createDefaultAutoAccountSwitchPolicy(0);
      return normalizeAutoAccountSwitchPolicy(JSON.parse(readFileSync(this.policyPath, "utf8")) as Partial<AutoAccountSwitchPolicy>, 0);
    } catch { return createDefaultAutoAccountSwitchPolicy(0); }
  }

  getPolicy(): AccountsPolicyGetResult {
    const nowMs = this.now();
    const cooldowns: Partial<Record<ManagedAccountProvider, number>> = {};
    for (const [p, until] of this.cooldownUntilByProvider.entries()) if (until > nowMs) cooldowns[p] = until;
    const pausedCopy = this.policy.pausedAccountIds
      ? Object.fromEntries(Object.entries(this.policy.pausedAccountIds).map(([k, v]) => [k, v?.slice() ?? []])) as Partial<Record<ManagedAccountProvider, string[]>>
      : undefined;
    return {
      policy: { ...this.policy, ...(this.policy.providers ? { providers: { ...this.policy.providers } } : {}), ...(pausedCopy ? { pausedAccountIds: pausedCopy } : {}) },
      ...(Object.keys(cooldowns).length > 0 ? { cooldownUntilByProvider: cooldowns } : {}),
    };
  }

  setPolicy(params: AccountsPolicySetParams): AccountsPolicyGetResult {
    const mergedProviders = params.providers ? { ...(this.policy.providers ?? {}), ...params.providers } : this.policy.providers;
    const mergedPaused = params.pausedAccountIds ? { ...(this.policy.pausedAccountIds ?? {}), ...params.pausedAccountIds } : this.policy.pausedAccountIds;
    this.policy = normalizeAutoAccountSwitchPolicy({ ...this.policy, ...params, ...(mergedProviders ? { providers: mergedProviders } : {}), ...(mergedPaused ? { pausedAccountIds: mergedPaused } : {}), updatedAt: this.now() }, this.now());
    atomicWritePrivate(this.policyPath, JSON.stringify(this.policy, null, 2));
    return this.getPolicy();
  }

  private activeExhaustedSlotIds(provider: ManagedAccountProvider, nowMs: number): string[] {
    const map = this.exhaustedCycleSlots.get(provider);
    if (!map) return [];
    const out: string[] = [];
    for (const [id, resetAt] of map.entries()) { if (resetAt > nowMs) out.push(id); else map.delete(id); }
    return out;
  }

  private recordExhaustedSlot(provider: ManagedAccountProvider, accountId: string, resetAt: number | undefined, fallbackUntilMs: number): void {
    let map = this.exhaustedCycleSlots.get(provider);
    if (!map) { map = new Map(); this.exhaustedCycleSlots.set(provider, map); }
    map.set(accountId, typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > this.now() ? resetAt : fallbackUntilMs);
  }

  private claimContinueIdempotent(key: string): boolean {
    if (this.claimedContinueKeys.has(key)) return false;
    this.claimedContinueKeys.add(key);
    if (this.claimedContinueKeys.size > MAX_CLAIMED_CONTINUE_KEYS) {
      const oldest = this.claimedContinueKeys.values().next().value;
      if (oldest) this.claimedContinueKeys.delete(oldest);
    }
    return true;
  }

  /** Inspects currently running stale provider sessions so even credentials-only switches report truthful impact. */
  summarizeProviderRunningAgents(provider: ManagedAccountProvider, switchTs = this.now()): {
    runningAgentsAffected: number;
    stillOnOldAccountKeys: string[];
    missingSessionKeyAgentKeys: string[];
    manualActionRequired: AccountSwitchManualActionItem[];
  } {
    const staleKeys: string[] = [];
    const missingSessionKeys: string[] = [];
    for (const agent of this.deps.listAgents()) {
      if (agent.isShell || agent.exitedToShell || agent.dormant) continue;
      if (managedProviderForHarness(agent.harness) !== provider) continue;
      const term = this.deps.getTerminal(agent.localId);
      const startedAt = this.deps.getProgramStartedAt(agent, term);
      if (typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt >= switchTs) continue;
      staleKeys.push(agent.key);
      if (!agent.sessionKey?.trim()) missingSessionKeys.push(agent.key);
    }
    const manualActionRequired: AccountSwitchManualActionItem[] = [];
    if (missingSessionKeys.length > 0) {
      manualActionRequired.push({
        reason: "missing_session_key",
        agentKeys: missingSessionKeys,
        hint: "以下终端未绑定可续接会话 ID，请手动重启终端进程以加载新账号",
      });
    }
    const remainingKeys = staleKeys.filter((k) => !missingSessionKeys.includes(k));
    if (remainingKeys.length > 0) {
      manualActionRequired.push({
        reason: "sessions_still_on_old_account",
        agentKeys: remainingKeys,
        hint: "以下运行中会话仍持有旧账号内存凭据，重启或重拉后才会生效",
      });
    }
    return {
      runningAgentsAffected: staleKeys.length,
      stillOnOldAccountKeys: staleKeys,
      missingSessionKeyAgentKeys: missingSessionKeys,
      manualActionRequired,
    };
  }

  /** Atomically switches to an explicit or best-available standby account and optionally recovers stuck sessions. */
  async switchAndRecover(params: AccountsSwitchAndRecoverParams, internalOpts?: { minRemainPct?: number; excludeAccountIds?: readonly string[] }): Promise<AccountsSwitchAndRecoverResult> {
    if (!isManagedAccountProvider(params.provider)) {
      return { ok: false, provider: "google", switched: false, rolledBack: false, errorCode: "unsupported", error: "不支持的账号提供商", summaryText: "不支持的账号提供商" };
    }
    const { provider } = params;
    const trigger = params.trigger ?? "manual";
    const nowMs = this.now();
    const hostId = this.deps.hostId?.();
    let targetId = params.accountId?.trim() || undefined;
    let targetRemainPct: number | undefined;
    const currentAccounts = await this.deps.registry.listAccounts({ provider, sweepStandby: false });
    const prevActive = currentAccounts.find((a) => a.isActive);

    if (!targetId) {
      const minRemainPct = internalOpts?.minRemainPct ?? (trigger === "auto" ? this.policy.minRemainPct : 0);
      const tried = new Set<string>(internalOpts?.excludeAccountIds ?? []);
      let earliestResetAt: number | undefined;
      const pausedIds = trigger === "auto" ? getPausedAccountIds(this.policy, provider) : undefined;
      for (let attempt = 0; attempt < MAX_PROBE_CANDIDATES_PER_SWITCH; attempt += 1) {
        const pick = pickBestSwitchableAccount(this.deps.registry.listRecoveryCandidates(provider), { provider, hostId, nowMs: this.now(), minRemainPct, excludeAccountIds: [...tried], ...(pausedIds?.length ? { pausedAccountIds: pausedIds, isAutoSwitch: true } : {}) });
        if (!pick.ok) {
          earliestResetAt = pick.earliestResetAt ?? earliestResetAt;
          const summary = `${managedAccountProviderTitle(provider)} 暂无可用高额备用账号`;
          return {
            ok: false, provider, switched: false, rolledBack: false,
            ...(prevActive ? { previousAccountId: prevActive.id, previousAccountLabel: prevActive.label, activeAccountId: prevActive.id, activeAccountLabel: prevActive.label } : {}),
            error: pick.reason, errorCode: "no_available_account", ...(earliestResetAt !== undefined ? { earliestResetAt } : {}),
            accounts: currentAccounts,
            actionCard: buildQuotaRecoveryActionCard({ id: `quota-empty-${provider}-${nowMs}`, provider, deviceId: hostId, mode: "no_available_account", summaryText: summary, createdAt: nowMs }),
            summaryText: summary,
          };
        }
        if (!pick.needsProbe) { targetId = pick.candidate.id; targetRemainPct = pick.effectiveRemainPct; break; }
        const probed = await this.deps.registry.probeStandbyAccountNow(provider, pick.candidate.id);
        const recheck = probed ? pickBestSwitchableAccount([probed], { provider, hostId, nowMs: this.now(), minRemainPct, allowProbeCandidates: false }) : null;
        if (recheck?.ok) { targetId = recheck.candidate.id; targetRemainPct = recheck.effectiveRemainPct; break; }
        tried.add(pick.candidate.id);
      }
      if (!targetId) {
        const summary = `${managedAccountProviderTitle(provider)} 备用账号探活后均无可用余量`;
        return {
          ok: false, provider, switched: false, rolledBack: false,
          ...(prevActive ? { previousAccountId: prevActive.id, previousAccountLabel: prevActive.label } : {}),
          error: summary, errorCode: "no_available_account", ...(earliestResetAt !== undefined ? { earliestResetAt } : {}),
          accounts: await this.deps.registry.listAccounts({ provider, sweepStandby: false }),
          actionCard: buildQuotaRecoveryActionCard({ id: `quota-empty-${provider}-${nowMs}`, provider, deviceId: hostId, mode: "no_available_account", summaryText: summary, createdAt: nowMs }),
          summaryText: summary,
        };
      }
    }

    const sw = await this.deps.registry.switchAccount(provider, targetId);
    if (!sw.ok) {
      return {
        ok: false, provider, switched: false, rolledBack: sw.rolledBack,
        verifiedLiveIdentity: sw.verifiedLiveIdentity ?? false,
        ...(sw.keychainAclBlocked ? { keychainAclBlocked: true } : {}),
        ...(sw.manualActionRequired ? { manualActionRequired: sw.manualActionRequired } : {}),
        ...(sw.previousAccountId ? { previousAccountId: sw.previousAccountId } : {}),
        ...(sw.activeAccountId ? { activeAccountId: sw.activeAccountId } : {}),
        error: sw.error ?? "切换账号失败", errorCode: sw.errorCode ?? "swap_failed", accounts: sw.accounts, summaryText: sw.error ?? "切换账号失败",
      };
    }

    const switchTs = this.now();
    this.switchEpoch += 1;
    this.lastSwitchAtByProvider.set(provider, switchTs);
    if (prevActive && (trigger === "auto" || prevActive.primaryRemainPct === 0 || prevActive.status === "exhausted" || prevActive.status === "cooldown")) {
      this.recordExhaustedSlot(provider, prevActive.id, prevActive.primaryResetAt, switchTs + this.policy.cooldownMs);
    }

    await this.deps.refreshProviderQuota(provider).catch(() => undefined);
    const freshAccounts = await this.deps.registry.listAccounts({ provider, sweepStandby: false }).catch(() => sw.accounts ?? currentAccounts);
    const nextActive = freshAccounts.find((a) => a.id === sw.activeAccountId) ?? freshAccounts.find((a) => a.isActive);
    const activeRemainPct = nextActive?.primaryRemainPct ?? targetRemainPct;
    const preImpact = this.summarizeProviderRunningAgents(provider, switchTs);
    const effectiveScope: QuotaRecoveryScope = params.scope ?? (params.recoverStuck === false ? "credentials_only" : "quota_stuck_only");

    let recovery: QuotaRecoveryReport | undefined;
    if (params.recoverStuck !== false && effectiveScope !== "credentials_only") {
      const rec = await this.recoverStuck({
        provider, scope: effectiveScope, agentKeys: params.agentKeys,
        autoContinue: params.autoContinue ?? true, continueText: params.continueText, lastSwitchAt: switchTs,
      });
      recovery = { provider, scope: rec.scope, resumed: rec.resumed, continued: rec.continued, skippedHealthy: rec.skippedHealthy, failed: rec.failed, summaryText: rec.summaryText, durationMs: rec.durationMs };
    }

    const restartedAgentKeys = recovery ? recovery.resumed.map((r) => r.agentKey) : [];
    const restartedSet = new Set(restartedAgentKeys);
    const stillOnOldAccountKeys = preImpact.stillOnOldAccountKeys.filter((k) => !restartedSet.has(k));
    const manualActionRequired: AccountSwitchManualActionItem[] = [...(sw.manualActionRequired ?? [])];
    const crossRefusedKeys = (recovery?.failed ?? []).filter((f) => f.crossAccountRefused).map((f) => f.agentKey);
    if (crossRefusedKeys.length > 0) {
      manualActionRequired.push({
        reason: "cross_account_resume_refused",
        agentKeys: crossRefusedKeys,
        hint: "以下会话归属旧账号，CLI 拒绝跨账号交互续接；请带交接摘要新开会话",
      });
    }
    const missingKeyRemaining = preImpact.missingSessionKeyAgentKeys.filter((k) => !restartedSet.has(k) && !crossRefusedKeys.includes(k));
    if (missingKeyRemaining.length > 0) {
      manualActionRequired.push({
        reason: "missing_session_key",
        agentKeys: missingKeyRemaining,
        hint: "以下终端未绑定可续接会话 ID，请手动重启终端进程以加载新账号",
      });
    }
    const otherStillOld = stillOnOldAccountKeys.filter((k) => !crossRefusedKeys.includes(k) && !missingKeyRemaining.includes(k));
    if (otherStillOld.length > 0) {
      manualActionRequired.push({
        reason: "sessions_still_on_old_account",
        agentKeys: otherStillOld,
        hint: "以下运行中会话仍持有旧账号内存凭据，重启或重拉后才会生效",
      });
    }

    const targetLabel = nextActive?.label ?? sw.activeAccountId ?? targetId;
    const pctNote = typeof activeRemainPct === "number" ? `（剩 ${Math.round(activeRemainPct)}%）` : "";
    const oldNote = !recovery && stillOnOldAccountKeys.length > 0 ? `；仍有 ${stillOnOldAccountKeys.length} 个运行中会话需重启生效` : "";
    const summaryText = `已切换 ${managedAccountProviderTitle(provider)} 至 ${targetLabel}${pctNote}${recovery ? `；${recovery.summaryText}` : oldNote}`;
    return {
      ok: true, provider, switched: true, rolledBack: false,
      verifiedLiveIdentity: sw.verifiedLiveIdentity ?? true,
      runningAgentsAffected: preImpact.runningAgentsAffected,
      restartedAgentKeys,
      stillOnOldAccountKeys,
      ...(manualActionRequired.length > 0 ? { manualActionRequired } : {}),
      ...(sw.keychainAclBlocked ? { keychainAclBlocked: true } : {}),
      ...(prevActive ? { previousAccountId: prevActive.id, previousAccountLabel: prevActive.label } : sw.previousAccountId ? { previousAccountId: sw.previousAccountId } : {}),
      ...(sw.activeAccountId ? { activeAccountId: sw.activeAccountId } : {}),
      activeAccountLabel: targetLabel, ...(activeRemainPct !== undefined ? { activeRemainPct } : {}),
      ...(recovery ? { recovery } : {}), accounts: freshAccounts,
      actionCard: buildQuotaRecoveryActionCard({
        id: `quota-done-${provider}-${switchTs}`, provider, deviceId: hostId, mode: "completed",
        targetAccountId: sw.activeAccountId, targetLabel, targetRemainPct: activeRemainPct,
        resumedCount: recovery?.resumed.length, continuedCount: recovery?.continued.length,
        skippedHealthyCount: recovery?.skippedHealthy.length, failedCount: recovery?.failed.length,
        summaryText, createdAt: switchTs,
      }),
      summaryText,
    };
  }

  /** Recovers quota-stuck (and optionally idle/all stale) sessions in place with hard health protection & bounded concurrency (<= 2). */
  async recoverStuck(params: AccountsRecoverStuckParams): Promise<AccountsRecoverStuckResult> {
    const startMs = this.now();
    const scope: QuotaRecoveryScope = params.scope ?? "quota_stuck_only";
    if (scope === "credentials_only") {
      return {
        ok: true, ...(params.provider ? { provider: params.provider } : {}), scope,
        resumed: [], continued: [], skippedHealthy: [], failed: [],
        summaryText: "仅切换凭据，未重启运行中会话", durationMs: Math.max(0, this.now() - startMs),
      };
    }
    const classifyScope: QuotaRecoveryScope =
      scope === "stuck_and_idle" || scope === "all_provider_agents" ? "all_stale_provider" : scope;
    const autoContinue = params.autoContinue !== false;
    const continueText = params.continueText?.trim() || QUOTA_RECOVERY_CONTINUE_TEXT;
    const resumed: QuotaRecoveredAgentItem[] = [];
    const continued: QuotaRecoveredAgentItem[] = [];
    const skippedHealthy: QuotaRecoveredAgentItem[] = [];
    const failed: QuotaRecoveredAgentItem[] = [];
    await this.deps.refreshTerminals().catch(() => undefined);
    const targetSet = params.agentKeys?.length ? new Set(params.agentKeys) : undefined;
    const queue: Array<{ agent: Agent; reason: string; term: HcTerminal }> = [];

    for (const agent of this.deps.listAgents()) {
      const provider = managedProviderForHarness(agent.harness);
      if ((params.provider && provider !== params.provider) || (!params.provider && !provider)) continue;
      const term = this.deps.getTerminal(agent.localId);
      const lastSwitchAt = params.lastSwitchAt ?? (provider ? this.lastSwitchAtByProvider.get(provider) : undefined);
      const programStartedAt = this.deps.getProgramStartedAt(agent, term);
      const hasSwarm = Boolean(this.deps.hasActiveSwarmOrSubagents?.(agent) || (agent.subagentsWorking ?? 0) > 0);
      const hasInline = this.deps.hasInlineQuotaError(agent.key);
      let decision = classifyQuotaRecoveryEligibility({ agent, provider: params.provider, scope: classifyScope, hasInlineQuotaError: hasInline, hasActiveSwarmOrSubagents: hasSwarm, programStartedAt, lastSwitchAt, targetAgentKeys: targetSet });
      if (!decision.eligible && (decision.skipReason === "not_quota_stuck" || decision.skipReason === "healthy_working") && term && !isActualBareShell(term)) {
        const snap = await this.deps.snapshotTerminal(agent.localId).catch(() => ({ text: "", frame: null }));
        if (hasQuotaPopupOnScreen(snap.text, agent.harness)) {
          decision = classifyQuotaRecoveryEligibility({ agent, provider: params.provider, scope: classifyScope, hasInlineQuotaError: hasInline, hasTerminalQuotaPopup: true, hasActiveSwarmOrSubagents: hasSwarm, programStartedAt, lastSwitchAt, targetAgentKeys: targetSet });
        }
      }
      // `all_provider_agents` also restarts non-swarm stale working sessions when they carry a resumable sessionKey.
      if (!decision.eligible && scope === "all_provider_agents" && decision.skipReason === "healthy_working") {
        if (agent.sessionKey?.trim()) {
          decision = { eligible: true, reason: "stale_provider_session" };
        } else {
          decision = { eligible: false, skipReason: "no_session_key" };
        }
      }
      if (!decision.eligible) {
        if (decision.skipReason === "no_session_key" && (classifyScope === "all_stale_provider" || hasInline || agent.errored)) {
          failed.push({
            agentKey: agent.key, localId: agent.localId, harness: agent.harness,
            ...(agent.title ? { title: agent.title } : {}),
            ...(agent.programPid ? { oldPid: agent.programPid } : {}),
            reason: "missing_session_key",
            error: "终端未绑定可恢复会话 ID（缺少 sessionKey），请手动重启该终端以加载新账号",
          });
        } else if (decision.skipReason === "healthy_working" || decision.skipReason === "active_subagents_or_swarm" || decision.skipReason === "already_on_new_account") {
          skippedHealthy.push({ agentKey: agent.key, localId: agent.localId, harness: agent.harness, ...(agent.title ? { title: agent.title } : {}), ...(agent.sessionKey ? { sessionKey: agent.sessionKey } : {}), ...(agent.programPid ? { oldPid: agent.programPid } : {}), reason: healthySkipLabel(decision.skipReason) });
        }
        continue;
      }
      if (!term) { failed.push({ agentKey: agent.key, localId: agent.localId, harness: agent.harness, ...(agent.title ? { title: agent.title } : {}), reason: decision.reason, error: "终端句柄不可用" }); continue; }
      queue.push({ agent, reason: decision.reason, term });
    }

    const epoch = this.switchEpoch;
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(QUOTA_RECOVERY_MAX_CONCURRENCY, queue.length) }, async () => {
      while (cursor < queue.length) {
        const entry = queue[cursor++]!;
        try {
          const out = await this.recoverSingleAgent(entry.agent, entry.term, entry.reason, autoContinue, continueText, epoch);
          if (out.ok) { resumed.push(out.item); if (out.item.continued) continued.push(out.item); } else failed.push(out.item);
        } catch (err) {
          failed.push({ agentKey: entry.agent.key, localId: entry.agent.localId, harness: entry.agent.harness, ...(entry.agent.title ? { title: entry.agent.title } : {}), ...(entry.agent.sessionKey ? { sessionKey: entry.agent.sessionKey } : {}), reason: entry.reason, error: sanitizeSafeErr(err instanceof Error ? err.message : String(err)) });
        }
      }
    }));

    return {
      ok: failed.length === 0 || resumed.length > 0, ...(params.provider ? { provider: params.provider } : {}),
      scope, resumed, continued, skippedHealthy, failed,
      summaryText: buildRecoverySummary(resumed.length, continued.length, skippedHealthy.length, failed.length),
      durationMs: Math.max(0, this.now() - startMs),
    };
  }

  private async recoverSingleAgent(agent: Agent, originalTerm: HcTerminal, reason: string, autoContinue: boolean, continueText: string, epoch: number): Promise<{ ok: boolean; item: QuotaRecoveredAgentItem }> {
    const baseItem: QuotaRecoveredAgentItem = { agentKey: agent.key, localId: agent.localId, harness: agent.harness, ...(agent.title ? { title: agent.title } : {}), ...(agent.sessionKey ? { sessionKey: agent.sessionKey } : {}), ...(agent.programPid ? { oldPid: agent.programPid } : {}), reason };
    const plan = await this.deps.resolveResumePlan(agent, originalTerm);
    if (!plan || plan.argv.length === 0) return { ok: false, item: { ...baseItem, error: "缺少可恢复的原会话启动命令，未退出原进程" } };
    const oldPid = agent.programPid ?? (originalTerm.foreground?.pid !== originalTerm.pid ? originalTerm.foreground?.pid : undefined);

    const escDeadline = this.now() + (this.deps.popupEscMaxMs ?? QUOTA_POPUP_ESC_MAX_MS);
    let snap = await this.deps.snapshotTerminal(agent.localId).catch(() => ({ text: "", frame: null }));
    while (hasQuotaPopupOnScreen(snap.text, agent.harness) && this.now() < escDeadline) {
      await this.deps.sendInput(agent.localId, "\x1b");
      await this.sleep(QUOTA_POPUP_ESC_STEP_MS);
      const tCheck = await this.deps.inspectTerminal(agent.localId);
      if (tCheck && isActualBareShell(tCheck) && (!oldPid || this.isReaped(oldPid))) break;
      snap = await this.deps.snapshotTerminal(agent.localId).catch(() => ({ text: "", frame: null }));
    }

    let shellTerm: HcTerminal | undefined;
    const exitStart = this.now();
    const exitDeadline = exitStart + (this.deps.exitReapBudgetMs ?? QUOTA_EXIT_REAP_BUDGET_MS);
    let sentEof = false, sentSecondEof = false, sentCtrlC = false;
    while (this.now() <= exitDeadline) {
      const t = await this.deps.inspectTerminal(agent.localId);
      if (!t) return { ok: false, item: { ...baseItem, error: "终端已关闭或不可访问" } };
      if (isActualBareShell(t) && (!oldPid || this.isReaped(oldPid))) {
        const s = await this.deps.snapshotTerminal(agent.localId).catch(() => ({ text: "", frame: null }));
        if (!s.frame || resumePrompt(s.frame)) { shellTerm = t; break; }
      } else if (!sentEof) {
        sentEof = true; await this.deps.sendInput(agent.localId, "\x04");
      } else if (oldPid && t.foreground?.pid && t.foreground.pid !== oldPid && t.foreground.pid !== t.pid) {
        return { ok: false, item: { ...baseItem, error: "终端前台进程已变更，已安全中止重拉" } };
      } else {
        const s = await this.deps.snapshotTerminal(agent.localId).catch(() => ({ text: "", frame: null }));
        if (!sentSecondEof && PRESS_CTRL_D_AGAIN_RE.test(s.text.split(/\r?\n/).slice(-6).join("\n"))) {
          sentSecondEof = true; await this.deps.sendInput(agent.localId, "\x04");
        } else if (!sentCtrlC && this.now() - exitStart >= CTRL_C_FALLBACK_AFTER_MS) {
          sentCtrlC = true; await this.deps.sendInput(agent.localId, "\x03"); await this.sleep(QUOTA_EXIT_CTRL_C_INTERVAL_MS);
          const mid = await this.deps.inspectTerminal(agent.localId);
          if (mid && !(isActualBareShell(mid) && (!oldPid || this.isReaped(oldPid)))) await this.deps.sendInput(agent.localId, "\x03");
        }
      }
      await this.sleep(QUOTA_POPUP_ESC_STEP_MS);
    }
    if (!shellTerm) return { ok: false, item: { ...baseItem, error: "原进程未在限定时间内回到空闲命令行，未强制终止" } };

    this.deps.clearInlineQuotaError(agent.key);
    const shell = HcAdapter.harness(shellTerm).toLowerCase();
    const cmd = formatInPlaceResumeCommand(plan.argv, plan.cwd ?? agent.cwd, shellTerm.foreground?.cwd ?? shellTerm.cwd, process.platform === "win32", shell);
    if (/\p{Cc}/u.test(cmd)) return { ok: false, item: { ...baseItem, error: "无法安全构造原会话恢复命令" } };
    await this.deps.sendShellCommand(agent.localId, cmd, shell, shellTerm);

    const readyDeadline = this.now() + (this.deps.readyWaitBudgetMs ?? READY_WAIT_BUDGET_MS);
    let newPid: number | undefined, readyTerm: HcTerminal | undefined;
    while (this.now() <= readyDeadline) {
      await this.deps.refreshTerminals().catch(() => undefined);
      const t = await this.deps.inspectTerminal(agent.localId);
      const curSnap = await this.deps.snapshotTerminal(agent.localId).catch(() => ({ text: "", frame: null }));
      if (detectCrossAccountResumeRefusal(curSnap.text)) {
        return { ok: false, item: { ...baseItem, ...(newPid ? { newPid } : {}), crossAccountRefused: true, handoffSuggested: true, error: "该会话归属旧账号，CLI 拒绝跨账号交互续接；建议带交接摘要新开会话" } };
      }
      if (t?.foreground?.pid && t.foreground.pid !== t.pid && t.foreground.pid !== oldPid && !isActualBareShell(t)) {
        newPid = t.foreground.pid;
        if (wakeEditorReady(curSnap.text, agent.harness) && !detectScreenInlineQuotaError(curSnap.text, { harness: agent.harness })) { readyTerm = t; break; }
      }
      await this.sleep(READY_POLL_MS);
    }
    if (!newPid) return { ok: false, item: { ...baseItem, error: "原会话命令已发出，但未检测到新进程启动" } };

    let didContinue = false;
    if (autoContinue && readyTerm && this.claimContinueIdempotent(`${agent.key}:${newPid}:${epoch}`)) {
      await this.deps.sendContinueText(agent.localId, continueText, agent.harness, readyTerm);
      didContinue = true;
    }
    return { ok: true, item: { ...baseItem, newPid, continued: didContinue } };
  }

  /** Convenience hook for Host inline-quota scans. */
  async maybeAutoSwitchForHarness(harness: string): Promise<void> {
    const provider = managedProviderForHarness(harness);
    if (provider) await this.maybeAutoSwitchOnExhaustion(provider);
  }

  /** Auto-switch engine with 120s anti-ping-pong cooldown & same-cycle exhausted slot guard. */
  async maybeAutoSwitchOnExhaustion(provider: ManagedAccountProvider): Promise<{ triggered: boolean; result?: AccountsSwitchAndRecoverResult; reason?: string }> {
    if (!isAutoSwitchEnabledForProvider(this.policy, provider)) return { triggered: false, reason: "disabled" };
    if (this.autoSwitchInFlight.has(provider)) return { triggered: false, reason: "busy" };
    const nowMs = this.now();
    if (nowMs < (this.cooldownUntilByProvider.get(provider) ?? 0)) return { triggered: false, reason: "cooldown_active" };
    const hasStuck = this.deps.listAgents().some((agent) => {
      const term = this.deps.getTerminal(agent.localId);
      return classifyQuotaRecoveryEligibility({ agent, provider, scope: "quota_stuck_only", hasInlineQuotaError: this.deps.hasInlineQuotaError(agent.key), hasActiveSwarmOrSubagents: Boolean(this.deps.hasActiveSwarmOrSubagents?.(agent) || (agent.subagentsWorking ?? 0) > 0), programStartedAt: this.deps.getProgramStartedAt(agent, term), lastSwitchAt: this.lastSwitchAtByProvider.get(provider) }).eligible;
    });
    if (!hasStuck) return { triggered: false, reason: "no_stuck_agents" };
    this.autoSwitchInFlight.add(provider);
    try {
      const res = await this.switchAndRecover(
        { provider, recoverStuck: true, scope: "quota_stuck_only", autoContinue: this.policy.autoContinue, trigger: "auto" },
        { minRemainPct: this.policy.minRemainPct, excludeAccountIds: this.activeExhaustedSlotIds(provider, nowMs) },
      );
      if (res.ok && res.switched) {
        this.cooldownUntilByProvider.set(provider, this.now() + this.policy.cooldownMs);
        try { this.deps.onAutoSwitchNotice?.(res); } catch {}
        return { triggered: true, result: res };
      }
      return { triggered: false, result: res, reason: res.errorCode ?? "no_available_account" };
    } finally { this.autoSwitchInFlight.delete(provider); }
  }

  /** Starts a terminal-free managed CLI login (`agy login --no-browser` / `codex login --device-auth`). */
  async startManagedLogin(params: AccountsLoginStartParams): Promise<AccountsLoginSessionView> {
    const nowMs = this.now(), sessionId = randomUUID();
    if (!isManagedAccountProvider(params.provider)) {
      return { sessionId, provider: "google", status: "failed", errorCode: "unsupported", error: "不支持的账号提供商", startedAt: nowMs, expiresAt: nowMs, updatedAt: nowMs };
    }
    this.pruneExpiredLoginSessions();
    const spec = this.resolveLoginSpec(params.provider);
    if (!spec) {
      return { sessionId, provider: params.provider, status: "failed", errorCode: "unsupported", error: `未找到 ${managedAccountProviderTitle(params.provider)} CLI，无法托管登录`, startedAt: nowMs, expiresAt: nowMs, updatedAt: nowMs };
    }
    const view: AccountsLoginSessionView = { sessionId, provider: params.provider, status: "starting", instruction: "正在启动免终端登录流程，请稍候...", startedAt: nowMs, expiresAt: nowMs + ACCOUNT_LOGIN_SESSION_TTL_MS, updatedAt: nowMs };
    const spawnFn = this.deps.spawnLoginProcess ?? ((bin, args, env) => spawn(bin, [...args], { env, stdio: ["ignore", "pipe", "pipe"] }) as unknown as LoginSpawnHandle);
    const proc = spawnFn(spec.bin, spec.args, { ...process.env, ...(spec.env ?? {}) });
    const consume = (chunk: Buffer | string) => {
      const clean = stripVTControlCharacters(String(chunk));
      const urlMatch = LOGIN_URL_RE.exec(clean);
      if (urlMatch && !view.authUrl) view.authUrl = urlMatch[0];
      const codeMatch = DEVICE_CODE_RE.exec(clean) ?? GENERIC_DEVICE_CODE_RE.exec(clean);
      if (codeMatch && !view.userCode) view.userCode = codeMatch[1];
      if ((view.authUrl || view.userCode) && view.status === "starting") {
        view.status = "awaiting_user";
        view.instruction = view.userCode ? `请打开登录链接并输入验证码 ${view.userCode}` : "请在浏览器中打开登录链接完成授权，完成后将自动入库";
        view.updatedAt = this.now();
      }
    };
    proc.stdout?.on("data", consume); proc.stderr?.on("data", consume);
    let finishResolve!: () => void;
    const done = new Promise<void>((resolve) => { finishResolve = resolve; });
    const rec: LoginSessionRecord = { view, label: params.label?.trim() || undefined, proc, done };
    this.loginSessions.set(sessionId, rec);
    proc.on("error", (err) => {
      if (view.status === "starting" || view.status === "awaiting_user") { view.status = "failed"; view.errorCode = "login_failed"; view.error = `启动登录命令失败：${sanitizeSafeErr(err.message)}`; view.updatedAt = this.now(); }
      finishResolve();
    });
    proc.on("exit", (code) => {
      void (async () => {
        if (view.status === "cancelled" || view.status === "expired") { finishResolve(); return; }
        if (code === 0) {
          const cap = await this.deps.registry.captureCurrent(params.provider, rec.label).catch(() => null);
          view.status = "completed"; view.updatedAt = this.now(); view.instruction = "登录成功并已自动登记到本地账号库";
          if (cap?.captured[0]) view.capturedAccount = cap.captured[0];
          if (cap?.accounts) view.accounts = cap.accounts;
        } else { view.status = "failed"; view.errorCode = "login_failed"; view.error = `登录流程未完成（退出码 ${code ?? "unknown"}）`; view.updatedAt = this.now(); }
        finishResolve();
      })();
    });
    const waitDeadline = this.now() + INITIAL_LOGIN_URL_WAIT_MS;
    while (view.status === "starting" && this.now() < waitDeadline) await this.sleep(INITIAL_LOGIN_URL_POLL_MS);
    return { ...view };
  }

  pollManagedLogin(params: AccountsLoginPollParams): AccountsLoginSessionView {
    this.pruneExpiredLoginSessions();
    const rec = this.loginSessions.get(params.sessionId);
    const nowMs = this.now();
    if (!rec) return { sessionId: params.sessionId, provider: "google", status: "expired", errorCode: "not_found", error: "登录会话不存在或已过期", startedAt: nowMs, expiresAt: nowMs, updatedAt: nowMs };
    if (params.cancel && (rec.view.status === "starting" || rec.view.status === "awaiting_user")) {
      try { rec.proc?.kill("SIGTERM"); } catch {}
      rec.view.status = "cancelled"; rec.view.instruction = "已取消登录"; rec.view.updatedAt = nowMs;
    }
    return { ...rec.view };
  }

  private resolveLoginSpec(provider: ManagedAccountProvider): { bin: string; args: string[]; env?: NodeJS.ProcessEnv } | null {
    if (this.deps.resolveLoginCommand) return this.deps.resolveLoginCommand(provider);
    if (provider === "google") { const bin = resolveQuotaCliCandidates("agy")[0]; return bin ? { bin, args: ["login", "--no-browser"], env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" } } : null; }
    if (provider === "codex") return { bin: "codex", args: ["login", "--device-auth"] };
    return { bin: "claude", args: ["auth", "login"] };
  }

  private pruneExpiredLoginSessions(): void {
    const nowMs = this.now();
    for (const [id, rec] of this.loginSessions.entries()) {
      if ((rec.view.status === "starting" || rec.view.status === "awaiting_user") && nowMs >= rec.view.expiresAt) {
        try { rec.proc?.kill("SIGTERM"); } catch {}
        rec.view.status = "expired"; rec.view.errorCode = "login_timeout"; rec.view.error = "登录已超时，请重新发起"; rec.view.updatedAt = nowMs;
      }
      if (this.loginSessions.size > MAX_LOGIN_SESSIONS && rec.view.status !== "starting" && rec.view.status !== "awaiting_user") this.loginSessions.delete(id);
    }
  }
}

/** Lightweight adapter binding a Host instance into `QuotaAccountRecoveryManager` with minimal footprint in `host.ts`. */
export function createHostQuotaRecoveryManager(ctx: {
  registry: AccountRegistryManager; vaultRoot: string; hostId: () => string | undefined;
  hc: Pick<HcAdapter, "terminals" | "inspectTerminal" | "list" | "snapshotWithMeta" | "input" | "sendShell" | "send">;
  uniflo: { resume: (key: string) => Promise<{ supported: boolean; argv?: unknown; cwd?: string }> };
  listAgents: () => Agent[]; hasInlineQuotaError: (key: string) => boolean; clearInlineQuotaError: (key: string) => void;
  getProgramStartedAt: (agent: Agent, term?: HcTerminal) => number | undefined;
  wrapShellCommand: (addr: string, cmd: string, shell: string, term: HcTerminal) => string;
  refreshProviderQuota: (provider: ManagedAccountProvider) => Promise<void>;
  onAutoSwitchNotice?: (result: AccountsSwitchAndRecoverResult) => void;
}): QuotaAccountRecoveryManager {
  return new QuotaAccountRecoveryManager({
    registry: ctx.registry, vaultRoot: ctx.vaultRoot, hostId: ctx.hostId, listAgents: ctx.listAgents,
    getTerminal: (id) => ctx.hc.terminals.get(id), inspectTerminal: (id) => ctx.hc.inspectTerminal(id),
    refreshTerminals: () => ctx.hc.list().then(() => undefined),
    snapshotTerminal: async (id) => { const frame = await ctx.hc.snapshotWithMeta(id, 0); return { text: frame?.ansi ?? frame?.text ?? "", frame }; },
    sendInput: (id, data) => ctx.hc.input(id, data, false),
    sendShellCommand: (id, cmd, shell, term) => ctx.hc.sendShell(id, ctx.wrapShellCommand(id, cmd, shell, term), true),
    sendContinueText: (id, text, harness, target) => ctx.hc.send(id, text, true, { harness }, target),
    resolveResumePlan: async (agent) => {
      const key = agent.sessionKey;
      if (!key) return null;
      const desc = await ctx.uniflo.resume(key).catch(() => null);
      const rawArgv = desc?.supported && Array.isArray(desc.argv) && desc.argv.every((s): s is string => typeof s === "string")
        ? desc.argv : buildFallbackResumeArgv({ harness: agent.harness, sessionKey: key });
      return rawArgv?.length ? { argv: withCodexResumeCwdFlag(rawArgv), cwd: desc?.cwd ?? agent.cwd } : null;
    },
    hasInlineQuotaError: ctx.hasInlineQuotaError, clearInlineQuotaError: ctx.clearInlineQuotaError,
    getProgramStartedAt: ctx.getProgramStartedAt, refreshProviderQuota: ctx.refreshProviderQuota,
    onAutoSwitchNotice: ctx.onAutoSwitchNotice,
  });
}
