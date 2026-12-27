import {
  isQuotaOrRateLimitErrorText, isSubagentLikeAgent, isWorkCompletionTurn, noticeCompletionMember, noticeIdentity,
  type Agent, type AgentStatus, type NoticeCompletionMember,
} from "@herdr-pocket/protocol";
import { hashWakeContent } from "./quietRuns.ts";

type Work = { hostStart?: number; observedStart?: number; worker: boolean };
type Observation = {
  owner: string;
  turn?: number;
  status: AgentStatus;
  errored: boolean;
  since?: number;
  work?: Work;
  lease?: StopLease;
};
type Transition = { agent: Agent; prior?: AgentStatus; becameErrored: boolean; lease?: StopLease };

/** One object per actual stop, not per agent name. Even an A → working → A
 * replay with the same timestamp/targetIdentity must retire the first lease. */
export interface StopLease {
  readonly member: NoticeCompletionMember;
  readonly localStamp?: string;
  readonly owner: string;
  readonly turn?: number;
  readonly status: AgentStatus;
  readonly errored: boolean;
}

export interface Stop {
  key: string;
  at: number;
  /** Existing wake policy estimate. Not an observable work interval. */
  ranMs: number;
  desk: boolean;
  lease?: StopLease;
}

export interface BatchEntry {
  agent: Agent;
  handle: string;
  lastEventId: string;
  text: string;
  terminalHash: string;
  interactionToken: string;
}

/** All dedup keys describe the same sorted, live subset as the notice. */
export function batchEvidence(entries: readonly BatchEntry[]) {
  return {
    handles: entries.map(e => e.handle),
    batchKey: `batch:${hashWakeContent(entries.map(e => e.agent.key).join(","))}`,
    batchInteractionToken: hashWakeContent(entries.map(e => `${e.agent.key}:${e.interactionToken}`).join("|")),
    batchStateHash: hashWakeContent(entries.map(e => `${e.agent.key}|${e.lastEventId}|${e.terminalHash}`).join("\n")),
  };
}

function owner(a: Agent): string {
  return JSON.stringify([a.deviceId, a.key, a.source, a.harness, a.sessionKey, a.programPid, a.sessionClearedAt]);
}

function instant(ms: unknown): number | undefined {
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

function interval(from: number | undefined, to: number | undefined): number | undefined {
  // An unchanged statusSince can still be the old working timestamp.
  return from !== undefined && to !== undefined && to > from ? to - from : undefined;
}

export function isErrorStop(a: Agent): boolean {
  return Boolean(a.errored) || isQuotaOrRateLimitErrorText(a.statusNote);
}

// Missing PID/session or partial choices: we can invalidate local async work
// on a changed screen, but cannot invent a cross-device targetIdentity.
function localStamp(a: Agent, target?: string): string | undefined {
  return target ? undefined : hashWakeContent(JSON.stringify([a.statusSince, a.statusKind, a.interaction]));
}

function stopLease(a: Agent, stamp: string, work: Work | undefined, observedAt: number): StopLease {
  // Prefer two boundaries supplied by the SAME host. Never subtract a host
  // timestamp from a relay timestamp. Seeded working frames have no local
  // start edge, and wake/batching time is never part of either interval.
  const elapsed = interval(work?.hostStart, instant(a.statusSince)) ??
    interval(work?.observedStart, observedAt);
  const evidence = noticeCompletionMember(a, elapsed);
  const member = work?.worker ? { ...evidence, isSubagent: true as const } : evidence;
  return { owner: stamp, turn: a.turn, status: a.status, errored: Boolean(a.errored), member,
    localStamp: localStamp(a, member.targetIdentity) };
}

function matches(lease: StopLease, a: Agent): boolean {
  return !a.isShell && !a.exitedToShell && !a.restoredQuiet && lease.owner === owner(a) &&
    lease.turn === a.turn && lease.status === a.status && lease.errored === Boolean(a.errored) &&
    lease.member.targetIdentity === noticeIdentity(a) && lease.localStamp === localStamp(a, lease.member.targetIdentity);
}

/** Full, per-device snapshots are the observation boundary. Retain only
 * current rows (not histories, prompts or workspaces), and break continuity
 * across removals, shell exits, disconnects and owner changes. */
export class NoticeRuns {
  private readonly entries = new Map<string, Observation>();
  private readonly keys = new Map<string, Set<string>>();
  private readonly identifiedWorkers = new WeakSet<StopLease>();

  has(key: string): boolean { return this.entries.has(key); }
  since(key: string): number | undefined { return this.entries.get(key)?.since; }

  disconnect(deviceId: string): void {
    for (const key of this.keys.get(deviceId) ?? []) this.entries.delete(key);
    this.keys.delete(deviceId);
  }

  observe(deviceId: string, agents: Agent[], now: number): Transition[] {
    const present = new Set<string>();
    const changes: Transition[] = [];
    for (const a of agents) {
      if (a.isShell || a.exitedToShell || present.has(a.key)) continue;
      present.add(a.key);
      const stamp = owner(a);
      const last = this.entries.get(a.key);
      const prev = last?.owner === stamp ? last : undefined;
      const sameTurn = prev && a.turn === prev.turn;
      // Only a direct working → done edge may carry work across an hc
      // counter increment. Subsequent snapshots identify the new stop exactly.
      const carryRun = prev?.status === "working" && a.status === "done"
        ? isWorkCompletionTurn(prev.turn, a) : sameTurn;
      const becameErrored = Boolean(a.errored && !prev?.errored);
      const current: Observation = { owner: stamp, turn: a.turn, status: a.status,
        errored: Boolean(a.errored), since: carryRun ? prev?.since : undefined };
      if (a.status === "working") {
        const continuing = sameTurn && prev.status === "working" && prev.work;
        current.work = continuing || {
          observedStart: prev && prev.status !== "working" && prev.status !== "unknown" ? now : undefined,
          worker: false,
        };
        current.work.hostStart ??= instant(a.statusSince);
        current.work.worker ||= isSubagentLikeAgent(a);
        if (!continuing) current.since = prev ? now : instant(a.statusSince) ?? now;
      } else if (a.status === "done" || a.status === "idle" || a.status === "blocked") {
        current.lease = prev?.lease && matches(prev.lease, a) ? prev.lease :
          stopLease(a, stamp, carryRun ? prev?.work : undefined, now);
        // A host may enrich the same stop after publishing its status. A
        // later rename cannot undo positive child evidence on that lease.
        if (!current.lease.member.isSubagent && isSubagentLikeAgent(a)) this.identifiedWorkers.add(current.lease);
      }
      this.entries.set(a.key, current);
      // Do not reawaken an unchanged terminal. A new working turn retires
      // every earlier stop even if the terminal never published an idle frame.
      const newQuestion = a.status === "blocked" && a.interaction && prev?.lease !== current.lease;
      if (a.restoredQuiet || (prev?.status === a.status && !becameErrored && !newQuestion)) continue;
      changes.push({ agent: a, prior: prev?.status, becameErrored, lease: current.lease });
    }
    for (const key of this.keys.get(deviceId) ?? []) if (!present.has(key)) this.entries.delete(key);
    if (present.size) this.keys.set(deviceId, present);
    else this.keys.delete(deviceId);
    return changes;
  }

  capture(a: Agent): StopLease | undefined {
    const lease = this.entries.get(a.key)?.lease;
    return lease && matches(lease, a) ? lease : undefined;
  }

  current(lease: StopLease | undefined, a: Agent | undefined): a is Agent {
    return Boolean(a && !a.isShell && !a.restoredQuiet && !a.exitedToShell && (!lease ||
      (this.entries.get(a.key)?.lease === lease && matches(lease, a))));
  }

  /** Group only still-current, routine completions. Important failures keep
   * their own wake even when they arrive simultaneously with many successes. */
  batchable(stop: Stop, a: Agent | undefined): boolean {
    return this.current(stop.lease, a) && (a.status === "done" || (stop.desk && a.status === "idle")) &&
      !isErrorStop(a) && !(a.subagentsWorking && a.subagentsWorking > 0);
  }

  member(lease: StopLease | undefined, agent: Agent): NoticeCompletionMember {
    if (!lease) return noticeCompletionMember(agent);
    return this.identifiedWorkers.has(lease) ? { ...lease.member, isSubagent: true } : lease.member;
  }
}
