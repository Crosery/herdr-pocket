/**
 * 5-Layer Loop Prevention & Safety Guard for Feishu Multi-Bot Group Collaboration.
 *
 * Layer 1: Self-filter strictly by recipient identity (never globally swallows partner events).
 * Layer 2: Atomic causal chain depth <= 4 per authorized human root (passersby never reset).
 * Layer 3: Single-claim handoff guard keyed on `(handoffId, recipientBindingId, step, inputVersion)`.
 * Layer 4: Per-binding cooldown, room hourly cap, room concurrency cap, shared 5 QPS room throttle & daily turn limit.
 * Layer 5: Pre-send live recheck (revocation, bindingVersion, project-bot generation, DND/quiet hours, mute, recall, kill-switch).
 */
import {
  FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
  FEISHU_GROUP_SHARED_QPS_LIMIT,
  FEISHU_ROOM_MAX_CONCURRENT_TURNS,
  clampFeishuBotChainDepth,
  type FeishuBotHandoffRecord,
} from "@herdr-pocket/protocol";
import type {
  FeishuBindingRecord,
  FeishuBindingStore,
  FeishuCausalChainRecord,
  FeishuRoomPolicyRecord,
} from "./feishuBindingStore.ts";
import type { DecodedFeishuSender, FeishuGroupContextStore } from "./feishuGroupContext.ts";
import { resolveEffectiveFeishuRoomPolicy } from "./feishuGroupPolicyHelpers.ts";

const ONE_HOUR_MS = 60 * 60_000;
const ONE_SECOND_MS = 1_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
/** Bounded FIFO waiter ceiling per room for arbitrated turns awaiting a room concurrency slot. */
export const FEISHU_ROOM_MAX_CONCURRENCY_WAITERS = 16;

export interface GuardVerdict {
  allowed: boolean;
  layer: 1 | 2 | 3 | 4 | 5;
  reason?: string;
}

export interface FeishuLoopGuardDeps {
  store: FeishuBindingStore;
  contextStore: FeishuGroupContextStore;
  /** Optional hook resolving the live `project_bots.generation` UUID for a project bot. */
  getLiveProjectBotGenerationUid?: (botId: string) => string | null;
  /** Optional per-binding daily turn cap (0 or undefined = unlimited). */
  getBindingDailyTurnLimit?: (binding: FeishuBindingRecord) => number;
  now?: () => number;
}

function isWithinQuietHours(nowMs: number, startHour?: number, endHour?: number, timeZone?: string): boolean {
  if (startHour === undefined || endHour === undefined) return false;
  let hour = new Date(nowMs).getHours();
  if (timeZone) {
    try {
      const formatted = new Intl.DateTimeFormat("en-US", {
        hour: "2-digit",
        hour12: false,
        timeZone,
      }).format(new Date(nowMs));
      const parsed = Number(formatted);
      if (Number.isFinite(parsed)) hour = parsed % 24;
    } catch {
      // Fall back to local system hour if timezone string is invalid.
    }
  }
  if (startHour === endHour) return false;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

export class FeishuLoopGuard {
  private readonly deps: FeishuLoopGuardDeps;
  private readonly now: () => number;
  private readonly activeRoomTurns = new Map<string, number>();
  private readonly concurrencyWaiters = new Map<string, Array<(acquired: boolean) => void>>();
  private readonly roomSendTimestamps = new Map<string, number[]>();
  private readonly outboundBudgetReservations = new Map<string, { bindingId: string; roomId: string; ts: number }>();
  private budgetReservationSeq = 0;

  constructor(deps: FeishuLoopGuardDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Layer 1 — Self-Filter strictly by recipient binding identity.
   * Only suppresses messages sent by THIS recipient binding itself; NEVER swallows partner bot events.
   */
  checkSelfFilter(
    recipient: Pick<FeishuBindingRecord, "bindingId" | "botOpenId" | "appId">,
    sender: DecodedFeishuSender,
    fromBindingId?: string,
  ): GuardVerdict {
    if (fromBindingId && fromBindingId === recipient.bindingId) {
      return { allowed: false, layer: 1, reason: "self_binding_echo" };
    }
    if (recipient.botOpenId && sender.openId && sender.openId === recipient.botOpenId) {
      return { allowed: false, layer: 1, reason: "self_open_id_echo" };
    }
    if (recipient.appId && sender.appId && sender.appId === recipient.appId) {
      return { allowed: false, layer: 1, reason: "self_app_id_echo" };
    }
    return { allowed: true, layer: 1 };
  }

  /**
   * Layer 2 — Atomic causal chain depth check (<= 4 per authorized human root).
   */
  checkCausalChainCapacity(
    chain: FeishuCausalChainRecord | null,
    binding: FeishuBindingRecord,
    policy: FeishuRoomPolicyRecord,
  ): GuardVerdict & { effectiveMaxSteps: number } {
    const effectiveMaxSteps = Math.min(
      FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
      clampFeishuBotChainDepth(binding.maxBotChainDepth),
      clampFeishuBotChainDepth(policy.maxBotChainDepth),
    );
    if (!chain) {
      return { allowed: false, layer: 2, reason: "missing_authorized_human_chain", effectiveMaxSteps };
    }
    if (chain.status === "stopped") {
      return { allowed: false, layer: 2, reason: "causal_chain_stopped", effectiveMaxSteps };
    }
    if (chain.status === "exhausted" || chain.stepsUsed >= Math.min(chain.maxSteps, effectiveMaxSteps)) {
      return { allowed: false, layer: 2, reason: "causal_chain_depth_exhausted", effectiveMaxSteps };
    }
    return { allowed: true, layer: 2, effectiveMaxSteps };
  }

  /**
   * Layer 3 — Atomic single-claim handoff guard keyed on `(handoffId, recipientBindingId, step, inputVersion)`.
   */
  claimHandoffSingleUse(input: {
    handoffId: string;
    recipientBinding: FeishuBindingRecord;
    policy: FeishuRoomPolicyRecord;
    step: number;
    inputVersion: number;
    source: "native_bot_event" | "internal_handoff";
  }): GuardVerdict & { handoff?: FeishuBotHandoffRecord; chain?: FeishuCausalChainRecord } {
    const effectiveMaxSteps = Math.min(
      FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
      clampFeishuBotChainDepth(input.recipientBinding.maxBotChainDepth),
      clampFeishuBotChainDepth(input.policy.maxBotChainDepth),
    );
    const res = this.deps.store.claimHandoffAtomic({
      handoffId: input.handoffId,
      recipientBindingId: input.recipientBinding.bindingId,
      step: input.step,
      inputVersion: input.inputVersion,
      source: input.source,
      effectiveMaxSteps,
    });
    if (!res.claimed) {
      return {
        allowed: false,
        layer: res.reason === "chain_exhausted" || res.reason === "chain_stopped" ? 2 : 3,
        reason: res.reason ?? "handoff_claim_rejected",
        ...(res.handoff ? { handoff: res.handoff } : {}),
        ...(res.chain ? { chain: res.chain } : {}),
      };
    }
    return { allowed: true, layer: 3, handoff: res.handoff, chain: res.chain };
  }

  /**
   * Layer 4 — Per-binding cooldown, room hourly cap, room concurrency cap,
   * shared 5 QPS group throttle, and optional daily turn limit.
   */
  checkRateAndBudget(
    binding: FeishuBindingRecord,
    policy: FeishuRoomPolicyRecord,
    roomId: string,
    opts: { now?: number; bypassCooldown?: boolean } = {},
  ): GuardVerdict {
    const now = opts.now ?? this.now();
    if (!opts.bypassCooldown && policy.cooldownMs > 0) {
      const lastTs = this.deps.store.lastRateEventAt(binding.bindingId, roomId);
      if (lastTs > 0 && now - lastTs < policy.cooldownMs) {
        return { allowed: false, layer: 4, reason: "binding_room_cooldown" };
      }
    }
    const hourlyUsed =
      this.deps.store.countRoomRateEventsSince(roomId, now - ONE_HOUR_MS) +
      this.countReservedRoomBudgetSince(roomId, now - ONE_HOUR_MS);
    if (hourlyUsed >= policy.hourlyMax) {
      return { allowed: false, layer: 4, reason: "room_hourly_limit_reached" };
    }
    const active = this.activeRoomTurns.get(roomId) ?? 0;
    if (active >= FEISHU_ROOM_MAX_CONCURRENT_TURNS) {
      return { allowed: false, layer: 4, reason: "room_concurrency_limit_reached" };
    }
    const dailyLimit = this.deps.getBindingDailyTurnLimit?.(binding) ?? 0;
    if (dailyLimit > 0) {
      const dailyUsed =
        this.deps.store.countBindingRateEventsSince(binding.bindingId, now - ONE_DAY_MS) +
        this.countReservedBindingBudgetSince(binding.bindingId, now - ONE_DAY_MS);
      if (dailyUsed >= dailyLimit) {
        return { allowed: false, layer: 4, reason: "binding_daily_turn_limit_reached" };
      }
    }
    return { allowed: true, layer: 4 };
  }

  private pruneExpiredBudgetReservations(now: number): void {
    const cutoff = now - ONE_DAY_MS;
    for (const [token, r] of this.outboundBudgetReservations) {
      if (r.ts < cutoff) this.outboundBudgetReservations.delete(token);
    }
  }

  countReservedRoomBudgetSince(roomId: string, sinceTs: number, excludeToken?: string): number {
    let count = 0;
    for (const [token, r] of this.outboundBudgetReservations) {
      if (token !== excludeToken && r.roomId === roomId && r.ts >= sinceTs) count += 1;
    }
    return count;
  }

  countReservedBindingBudgetSince(bindingId: string, sinceTs: number, excludeToken?: string): number {
    let count = 0;
    for (const [token, r] of this.outboundBudgetReservations) {
      if (token !== excludeToken && r.bindingId === bindingId && r.ts >= sinceTs) count += 1;
    }
    return count;
  }

  /**
   * Atomically reserves one outbound room/binding budget slot before sending HTTP POST.
   * Callers MUST release ONLY after durable `recordRateEvent` succeeds or on explicit
   * send failure/suppression — NEVER on `unverified`/`unknown` delivery outcomes.
   */
  reserveOutboundBudget(
    binding: FeishuBindingRecord,
    policy: FeishuRoomPolicyRecord | null,
    roomId: string,
    now = this.now(),
  ): { reserved: boolean; token?: string; reason?: string } {
    this.pruneExpiredBudgetReservations(now);
    if (policy) {
      const hourlyUsed =
        this.deps.store.countRoomRateEventsSince(roomId, now - ONE_HOUR_MS) +
        this.countReservedRoomBudgetSince(roomId, now - ONE_HOUR_MS);
      if (hourlyUsed >= policy.hourlyMax) {
        return { reserved: false, reason: "room_hourly_limit_reached" };
      }
    }
    const dailyLimit = this.deps.getBindingDailyTurnLimit?.(binding) ?? 0;
    if (dailyLimit > 0) {
      const dailyUsed =
        this.deps.store.countBindingRateEventsSince(binding.bindingId, now - ONE_DAY_MS) +
        this.countReservedBindingBudgetSince(binding.bindingId, now - ONE_DAY_MS);
      if (dailyUsed >= dailyLimit) {
        return { reserved: false, reason: "binding_daily_turn_limit_reached" };
      }
    }
    const token = `obr_${++this.budgetReservationSeq}`;
    this.outboundBudgetReservations.set(token, { bindingId: binding.bindingId, roomId, ts: now });
    return { reserved: true, token };
  }

  releaseOutboundBudget(token?: string): void {
    if (token) this.outboundBudgetReservations.delete(token);
  }

  hasRoomConcurrencyCapacity(roomId: string): boolean {
    return (this.activeRoomTurns.get(roomId) ?? 0) < FEISHU_ROOM_MAX_CONCURRENT_TURNS;
  }

  acquireRoomConcurrency(roomId: string): boolean {
    const cur = this.activeRoomTurns.get(roomId) ?? 0;
    if (cur >= FEISHU_ROOM_MAX_CONCURRENT_TURNS) return false;
    this.activeRoomTurns.set(roomId, cur + 1);
    return true;
  }

  /** Acquires a room concurrency slot immediately or waits FIFO in a bounded queue until released or cancelled. */
  async acquireOrWaitRoomConcurrency(
    roomId: string,
    opts?: { isCancelled?: () => boolean; maxWaiters?: number },
  ): Promise<{ acquired: boolean; queueFull?: boolean }> {
    if (opts?.isCancelled?.()) return { acquired: false };
    if (this.acquireRoomConcurrency(roomId)) return { acquired: true };
    const cap = Math.max(1, opts?.maxWaiters ?? FEISHU_ROOM_MAX_CONCURRENCY_WAITERS);
    const list = this.concurrencyWaiters.get(roomId) ?? [];
    if (list.length >= cap) return { acquired: false, queueFull: true };
    return new Promise<{ acquired: boolean }>((resolve) => {
      list.push((acquired) => resolve({ acquired }));
      this.concurrencyWaiters.set(roomId, list);
    });
  }

  releaseRoomConcurrency(roomId: string): void {
    const waiters = this.concurrencyWaiters.get(roomId);
    if (waiters && waiters.length > 0) {
      const next = waiters.shift()!;
      if (waiters.length === 0) this.concurrencyWaiters.delete(roomId);
      // Hand off the active slot atomically so concurrent arrivals cannot steal it from FIFO waiters.
      next(true);
      return;
    }
    const cur = this.activeRoomTurns.get(roomId) ?? 0;
    if (cur <= 1) this.activeRoomTurns.delete(roomId);
    else this.activeRoomTurns.set(roomId, cur - 1);
  }

  cancelAllConcurrencyWaiters(): void {
    for (const waiters of this.concurrencyWaiters.values()) {
      for (const wake of waiters) wake(false);
    }
    this.concurrencyWaiters.clear();
  }

  /** Enforces shared 5 QPS group send ceiling; returns backoff delay (ms) if throttled. */
  checkAndReserveSharedRoomQps(roomId: string, now = this.now()): { allowed: boolean; retryAfterMs: number } {
    const list = this.roomSendTimestamps.get(roomId) ?? [];
    const cutoff = now - ONE_SECOND_MS;
    while (list.length > 0 && list[0]! <= cutoff) list.shift();
    if (list.length >= FEISHU_GROUP_SHARED_QPS_LIMIT) {
      const oldest = list[0]!;
      return { allowed: false, retryAfterMs: Math.max(10, oldest + ONE_SECOND_MS - now) };
    }
    list.push(now);
    this.roomSendTimestamps.set(roomId, list);
    return { allowed: true, retryAfterMs: 0 };
  }

  /**
   * Layer 5 — Pre-send live recheck right before any outbound Feishu API call.
   * Fails closed on revocation, binding version drift, project-bot deletion/recreation,
   * kill-switch, muted room, quiet hours (DND), recalled root message, or partner removal.
   */
  preSendRecheck(input: {
    bindingId: string;
    expectedBindingVersion: number;
    roomId: string;
    rootMessageId?: string;
    targetMessageId?: string;
    threadId?: string;
    partnerBindingId?: string;
    requireBotToBot?: boolean;
    excludeBudgetToken?: string;
    now?: number;
  }): GuardVerdict {
    const now = input.now ?? this.now();
    const ks = this.deps.store.isKillSwitched(input.bindingId, input.roomId);
    if (ks.disabled) {
      return { allowed: false, layer: 5, reason: ks.reason ?? "kill_switch_active" };
    }

    const liveBinding = this.deps.store.getBinding(input.bindingId);
    if (!liveBinding || liveBinding.status !== "active") {
      return { allowed: false, layer: 5, reason: "binding_revoked_or_inactive" };
    }
    if (liveBinding.bindingVersion !== input.expectedBindingVersion) {
      return { allowed: false, layer: 5, reason: "binding_version_changed" };
    }

    if (liveBinding.targetKind === "project" && liveBinding.botId && this.deps.getLiveProjectBotGenerationUid) {
      const liveGenUid = this.deps.getLiveProjectBotGenerationUid(liveBinding.botId);
      if (!liveGenUid) {
        return { allowed: false, layer: 5, reason: "project_bot_deleted" };
      }
      if (liveBinding.botGenerationUid && liveBinding.botGenerationUid !== liveGenUid) {
        return { allowed: false, layer: 5, reason: "project_bot_generation_stale" };
      }
    }

    const policy = resolveEffectiveFeishuRoomPolicy(this.deps.store, liveBinding, input.roomId, now).policy;
    if (!policy || !policy.enabled) {
      return { allowed: false, layer: 5, reason: "room_policy_disabled" };
    }
    if (policy.muted) {
      return { allowed: false, layer: 5, reason: "room_muted" };
    }
    if (isWithinQuietHours(now, policy.quietStartHour, policy.quietEndHour, policy.timeZone)) {
      return { allowed: false, layer: 5, reason: "room_quiet_hours_dnd" };
    }
    const hourlyUsed =
      this.deps.store.countRoomRateEventsSince(input.roomId, now - ONE_HOUR_MS) +
      this.countReservedRoomBudgetSince(input.roomId, now - ONE_HOUR_MS, input.excludeBudgetToken);
    if (hourlyUsed >= policy.hourlyMax) {
      return { allowed: false, layer: 5, reason: "room_hourly_limit_reached" };
    }
    const dailyLimit = this.deps.getBindingDailyTurnLimit?.(liveBinding) ?? 0;
    if (dailyLimit > 0) {
      const dailyUsed =
        this.deps.store.countBindingRateEventsSince(liveBinding.bindingId, now - ONE_DAY_MS) +
        this.countReservedBindingBudgetSince(liveBinding.bindingId, now - ONE_DAY_MS, input.excludeBudgetToken);
      if (dailyUsed >= dailyLimit) {
        return { allowed: false, layer: 5, reason: "binding_daily_turn_limit_reached" };
      }
    }

    if (input.rootMessageId && this.deps.contextStore.isMessageRecalled(liveBinding.authDomain, input.roomId, input.rootMessageId)) {
      return { allowed: false, layer: 5, reason: "root_message_recalled" };
    }
    if (
      (input.targetMessageId || input.threadId) &&
      this.deps.store.hasOwnerHandledTarget({
        bindingId: liveBinding.bindingId,
        roomId: input.roomId,
        ...(input.targetMessageId ? { messageId: input.targetMessageId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      })
    ) {
      return { allowed: false, layer: 5, reason: "owner_already_handled" };
    }

    if (input.requireBotToBot) {
      if (!liveBinding.botToBotThreadEnabled || !policy.allowBotToBotInThread || policy.scenario !== "multi_bot_war_room") {
        return { allowed: false, layer: 5, reason: "bot_to_bot_disabled" };
      }
    }

    if (input.partnerBindingId) {
      const partner = this.deps.store.getBinding(input.partnerBindingId);
      const partnerPolicy = partner ? resolveEffectiveFeishuRoomPolicy(this.deps.store, partner, input.roomId, now).policy : null;
      if (!partner || partner.status !== "active" || partner.authDomain !== liveBinding.authDomain) {
        return { allowed: false, layer: 5, reason: "partner_binding_inactive" };
      }
      if (!partnerPolicy || !partnerPolicy.enabled || partnerPolicy.muted) {
        return { allowed: false, layer: 5, reason: "partner_room_policy_disabled" };
      }
    }

    return { allowed: true, layer: 5 };
  }
}
