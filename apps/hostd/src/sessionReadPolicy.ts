import { createHash } from "node:crypto";
import { canonicalUnifloHarnessId, type Agent, type ConvEvent, type StreamKind } from "@herdr-pocket/protocol";
import { isFdSupportedHarness, type DarwinFdProbeTarget } from "./sessionhint.ts";
import type { UnifloSession } from "./uniflo.ts";

/** A newer SSE write, a rotation or an ownership mismatch invalidated this response. */
export class SupersededSessionRead extends Error {
  constructor() { super("对话已更新，请重新读取"); }
}

export interface HostStreamMeta {
  from: string;
  kind: StreamKind;
  agent: string;
  agentSessionKey?: string;
  sessionKey?: string;
  /** A child subscription must never inherit the next root of its terminal. */
  childSession?: string;
  programPid?: number;
  lastClearedAt?: number;
  clearSession?: () => void;
  rebindSession?: (nextSessionKey: string) => void;
}

/** Sampled prefixes/suffixes miss equal-length edits to the middle of a reply.
 * Retain only a fixed-size digest per event, not the full transcript. */
export function sessionEventSignature(event: ConvEvent): string {
  return createHash("sha256").update(JSON.stringify(event)).digest("base64url");
}

export function sessionOwner(agent: Agent): string {
  return JSON.stringify([agent.deviceId, agent.key, agent.harness, agent.programPid, agent.sessionKey,
    agent.sessionClearedAt, Boolean(agent.isShell || agent.exitedToShell)]);
}

/** A force request joins only a flight that actually covers its process.
 * Collect synchronous siblings into one lsof pass. A late PID gets a follow-up
 * batch, never the first PID's empty result. The adapter joins root refreshes. */
interface LocalTarget { pid: number; harness: string | undefined; agentKey: string }
export class SessionBindBatch {
  private flights = new Map<string, Promise<void>>();
  private group?: { local: Map<number, LocalTarget>; targets: Map<number, DarwinFdProbeTarget>; promise: Promise<void> };

  join(agent: Agent, pid: number | undefined, run: (targets: DarwinFdProbeTarget[], local: LocalTarget[]) => Promise<void>): Promise<void> {
    const harness = canonicalUnifloHarnessId(agent.harness);
    const key = JSON.stringify([agent.key, pid, harness, agent.sessionClearedAt]);
    const prior = this.flights.get(key);
    if (prior) return prior;
    if (!this.group) {
      const targets = new Map<number, DarwinFdProbeTarget>();
      const local = new Map<number, LocalTarget>();
      const promise = Promise.resolve().then(() => {
        this.group = undefined;
        return run([...targets.values()], [...local.values()]);
      });
      this.group = { targets, local, promise };
    }
    const group = this.group;
    if (pid) group.local.set(pid, { pid, harness, agentKey: agent.key });
    if (pid && isFdSupportedHarness(harness)) group.targets.set(pid, { pid, harness });
    const joined = group.promise.finally(() => {
      if (this.flights.get(key) === joined) this.flights.delete(key);
    });
    this.flights.set(key, joined);
    return joined;
  }
}

/** Fence 404s by the missing revision, not by a guessed timeout. Live content,
 * an updated indexed record, or a successful events read can prove recovery. */
export class MissingSessionRevisions {
  private readonly records = new Map<string, Pick<UnifloSession, "updated_at" | "source" | "started_at"> | null>();
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  forget(key: string, prior?: UnifloSession): void {
    if (this.records.has(key) && !prior) return;
    this.records.delete(key);
    this.records.set(key, prior ? {
      updated_at: prior.updated_at, source: prior.source, started_at: prior.started_at,
    } : null);
    if (this.records.size > this.capacity) this.records.delete(this.records.keys().next().value!);
  }

  has(key: string): boolean {
    return this.records.has(key);
  }

  accept(session: UnifloSession): boolean {
    const prior = this.records.get(session.key);
    if (prior === undefined) return true;
    // When the initial binding came from a process hint absent from the
    // index, the first listing establishes a baseline, not proof of recovery.
    if (!prior) { this.forget(session.key, session); return false; }
    if (prior.updated_at >= session.updated_at && prior.source === session.source &&
        prior.started_at === session.started_at) return false;
    this.records.delete(session.key);
    return true;
  }

  restore(key: string) {
    return this.records.delete(key);
  }

  clear() {
    this.records.clear();
  }
}

/** Resolve an exact start match only when the reverse mapping is unique too.
 * PID, explicit ownership, clear barriers and parent filtering run first. */
export function matchExactSessionStarts(
  agents: readonly Agent[], sessions: readonly UnifloSession[],
  matched: Map<string, UnifloSession>, used: Set<string>,
  birth: (agent: Agent) => number | undefined,
  fits: (agent: Agent, session: UnifloSession) => boolean,
): void {
  const index = new Map<string, UnifloSession | null>();
  const owners = new Map<string, Agent | null>();
  const key = (harness: string, cwd: string, at: number) =>
    JSON.stringify([canonicalUnifloHarnessId(harness), cwd, at]);
  for (const session of sessions) {
    if (session.parent || !session.cwd || !session.started_at || used.has(session.key)) continue;
    const id = key(session.harness, session.cwd, session.started_at);
    index.set(id, index.has(id) ? null : session);
  }
  for (const agent of agents) {
    const at = birth(agent);
    if (!at || !agent.cwd || matched.has(agent.key) || !canonicalUnifloHarnessId(agent.harness)) continue;
    const id = key(agent.harness, agent.cwd, at);
    owners.set(id, owners.has(id) ? null : agent);
  }
  for (const [id, agent] of owners) {
    const session = index.get(id);
    if (!agent || !session || used.has(session.key) || !fits(agent, session)) continue;
    matched.set(agent.key, session);
    used.add(session.key);
  }
}

/** Never let two equal creation timestamps become an arbitrary sort-order assignment. */
export function strictlyIncreasingStarts<T>(items: readonly T[], born: (row: T) => number | undefined) {
  return items.every((item, i) => !i || (born(item) ?? 0) > (born(items[i - 1]!) ?? 0));
}

/** A read grant consists of every verified edge between a child and its owner.
 * Object identity, not just the current parent string, fences A -> B -> A.
 * Track only requested links, never the entire (possibly truncated) directory. */
export type LineageGrant = () => boolean;
export class SessionLineage {
  private readonly links = new Map<string, { parent?: string }>();
  private readonly capacity: number;

  constructor(capacity: number) { this.capacity = capacity; }

  clear(): void { this.links.clear(); }

  observe(key: string, parent?: string): boolean {
    const link = this.links.get(key);
    if (!link || (parent && link.parent === parent)) return false;
    this.links.delete(key);
    return true;
  }

  /** Take a ticket before awaiting the metadata GET. A live topology change
   * while it is in flight always wins, including removal of a middle link. */
  watch(key: string): (parent: string) => LineageGrant | null {
    const link: { parent?: string } = this.links.get(key) ?? {};
    this.links.delete(key);
    this.links.set(key, link);
    if (this.links.size > this.capacity) this.links.delete(this.links.keys().next().value!);
    const active = () => this.links.get(key) === link;
    return parent => {
      if (!active()) return null;
      if (link.parent && link.parent !== parent) {
        this.links.delete(key);
        return null;
      }
      link.parent = parent;
      return active;
    };
  }
}
