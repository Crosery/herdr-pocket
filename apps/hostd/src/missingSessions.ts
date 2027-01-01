import type { Agent } from "@herdr-pocket/protocol";
import type { UnifloSession } from "./unifloSession.ts";
import { SessionRevisionMissing, UNIFLO_EVENTS_CACHE_TTL_POLL_MS } from "./unifloEventsResilience.ts";

type Revision = Pick<UnifloSession, "key" | "source" | "started_at" | "updated_at" | "pid" | "parent">;
type Evidence = {
  key: string;
  status: 404 | 410;
  prior?: Revision;
  timestamp?: number;
  owned: boolean;
};
type Binding = {
  key: string;
  proof: Evidence;
  pid?: number;
  clear?: number;
  harness: string;
  roots?: WeakRef<UnifloSession[]>;
  lastProbe?: number;
};

function revision({ key, source, started_at, updated_at, pid, parent }: Revision): Revision {
  return { key, source, started_at, updated_at, pid, parent };
}

function same(a?: Revision, b?: Revision): boolean {
  return a?.key === b?.key && a?.source === b?.source && a?.started_at === b?.started_at &&
    a?.updated_at === b?.updated_at && a?.pid === b?.pid && a?.parent === b?.parent;
}

function newer(a: Revision, b: Revision, watermark?: number): boolean {
  if (a.key !== b.key || !Number.isFinite(b.updated_at)) return false;
  // A genuine recreation (also possible at the same indexed time) has a
  // positive identity. A missing field or an older snapshot is not a change.
  if (a.started_at && b.started_at && a.started_at !== b.started_at) return b.started_at > a.started_at;
  if (b.updated_at < a.updated_at) return false;
  if (b.source && a.source && b.source !== a.source) return true;
  if (b.pid && a.pid && b.pid !== a.pid) return true;
  return b.updated_at > Math.max(a.updated_at, watermark ?? a.updated_at);
}

/** Negative evidence lives at the same boundary as hot pages and immutable
 * history. An alias is linked only through an actual resolution, never a
 * prefix. The owner index holds no transcripts or strong directory snapshots. */
export class MissingSessionRevisions {
  private readonly records = new Map<string, Evidence>();
  private readonly owners = new Map<string, Binding>();
  private readonly capacity: number;
  private readonly pending = new Map<string, Set<{ prior?: Revision; valid: boolean }>>();

  constructor(capacity: number) { this.capacity = capacity; }

  /** Keep tickets only while transport requests are in flight. A concurrent
   * success or an intervening index change (including A → B → A) wins over
   * a delayed history/background miss, even if the head was never cached. */
  watch(key: string, prior?: Revision) {
    const canonical = prior?.key ?? key;
    const ticket = { prior: prior && revision(prior), valid: true };
    const active = this.pending.get(canonical) ?? new Set();
    active.add(ticket);
    this.pending.set(canonical, active);
    return {
      valid: (now?: Revision) => ticket.valid && same(ticket.prior, now) && this.pending.get(canonical) === active,
      success: () => {
        for (const other of active) if (other !== ticket) other.valid = false;
      },
      done: () => {
        active.delete(ticket);
        if (!active.size && this.pending.get(canonical) === active) this.pending.delete(canonical);
      },
    };
  }

  private remember(key: string, proof: Evidence): void {
    this.records.delete(key);
    this.records.set(key, proof);
    if (this.records.size > this.capacity) this.records.delete(this.records.keys().next().value!);
  }

  forget(key: string, status: 404 | 410, prior: Revision | undefined, timestamp: number | undefined, aliases: Iterable<string>): void {
    const proof: Evidence = { key, prior: prior && revision(prior), status, timestamp, owned: false };
    for (const alias of aliases) if (alias !== key) this.remember(alias, proof);
    this.remember(key, proof);
  }

  has(key: string): boolean { return this.records.has(key); }

  error(key: string): SessionRevisionMissing | undefined {
    const proof = this.records.get(key);
    // Bare, unindexed diagnostics have no proven generation. Never hide a
    // subsequent real 503 (or recovery) behind a synthesized missing error.
    if (!proof || (!proof.prior && !proof.owned)) return;
    return new SessionRevisionMissing(proof.status, () => this.records.get(key) === proof);
  }

  private release(proof: Evidence): void {
    for (const [key, candidate] of this.records) if (candidate === proof) this.records.delete(key);
  }

  /** A 404 on the short route alone is not a 404 on the long route.
   * Only its actual, unambiguous resolution can recover that alias. */
  permitsResolution(key: string, candidate: UnifloSession): boolean {
    const proof = this.records.get(key);
    if (!proof) return !this.has(candidate.key);
    if (!proof.prior || !newer(proof.prior, candidate, proof.timestamp)) return false;
    this.release(proof);
    return !this.has(candidate.key);
  }

  accept(session: UnifloSession): boolean {
    const active = this.pending.get(session.key);
    if (active) for (const ticket of active) if (!same(ticket.prior, session)) ticket.valid = false;
    const proof = this.records.get(session.key);
    if (!proof) return true;
    // An unindexed hint's first listing establishes the baseline, not recovery.
    if (!proof.prior) { proof.prior = revision(session); return false; }
    if (!newer(proof.prior, session, proof.timestamp)) return false;
    this.release(proof);
    return true;
  }

  acceptEvent(key: string, event: { ts?: unknown; kind?: unknown }): boolean {
    const proof = this.records.get(key);
    if (!proof) return true;
    const since = Math.max(proof.prior?.updated_at ?? 0, proof.timestamp ?? 0);
    if (key !== proof.key || event.kind === "usage" || !since ||
        typeof event.ts !== "number" || !Number.isFinite(event.ts) || event.ts <= since) return false;
    this.release(proof);
    return true;
  }

  restore(key: string): void {
    const proof = this.records.get(key);
    if (proof) this.release(proof);
  }

  bind(key: string, agent: Agent, pid: number | undefined): void {
    const proof = this.records.get(key);
    if (!proof || this.binding(agent, pid)?.proof === proof) return;
    proof.owned = true;
    this.owners.delete(agent.key);
    this.owners.set(agent.key, { key, proof, pid, harness: agent.harness, clear: agent.sessionClearedAt });
    if (this.owners.size > this.capacity) this.owners.delete(this.owners.keys().next().value!);
  }

  private binding(agent: Agent, pid: number | undefined, clear = agent.sessionClearedAt): Binding | undefined {
    const state = this.owners.get(agent.key);
    if (state && state.harness === agent.harness && state.pid === pid && state.clear === clear &&
        this.records.get(state.key) === state.proof) return state;
    return undefined;
  }

  /** Preserve the strength of a removed binding. With no new process hint
   * only an exact PID can win, never a now-unique cwd/title sibling. */
  removedHint(agent: Agent, pid?: number, clear?: number): string | undefined {
    return this.binding(agent, pid, clear)?.key;
  }

  /** The first repair always runs. Only repeat discovery is paced at the
   * existing polling cadence. This is NOT an expiry of terminal evidence.
   * A new owner, generation or index is visible immediately. */
  discovery(agent: Agent, pid: number | undefined, roots: UnifloSession[]): ((seen: UnifloSession[]) => void) | null {
    const state = this.binding(agent, pid);
    if (state && state.lastProbe !== undefined && state.roots?.deref() === roots) {
      const age = Date.now() - state.lastProbe;
      if (age >= 0 && age < UNIFLO_EVENTS_CACHE_TTL_POLL_MS) return null;
    }
    return seen => {
      if (!state) return;
      state.lastProbe = Date.now();
      state.roots = new WeakRef(seen);
    };
  }

  clear(): void {
    this.records.clear();
    this.owners.clear();
    this.pending.clear();
  }
}
