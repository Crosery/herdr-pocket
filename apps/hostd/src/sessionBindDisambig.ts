/**
 * Deterministic same-CWD session binding disambiguation & diagnostic deduplication (`B-12`).
 *
 * Reduces `session.bind` `no_fd_hit` / `same_cwd_ambiguous` failures when multiple Antigravity
 * or Codex instances share one workspace directory without ever guessing on genuine ties.
 */
import { canonicalUnifloHarnessId, type Agent, type LogLevel } from "@herdr-pocket/protocol";
import { diagnoseSessionUnboundReason, type SessionUnboundReason } from "./sessionReadPolicy.ts";
import type { UnifloSession } from "./unifloSession.ts";

/** Maximum time gap (ms) between agent process birth and session start for unique proximity disambiguation. */
export const SAME_CWD_DISAMBIG_BIRTH_WINDOW_MS = 180_000;
/** Minimum separation ratio/margin (ms) by which the best birth-time candidate must beat runner-up. */
export const SAME_CWD_DISAMBIG_MARGIN_MS = 15_000;

export interface SameCwdDisambigContext {
  readonly agents: readonly Agent[];
  readonly sessions: readonly UnifloSession[];
  readonly matched: Map<string, UnifloSession>;
  readonly used: Set<string>;
  readonly pids: ReadonlyMap<string, number | undefined>;
  readonly effectiveBorn: (agent: Agent) => number | undefined;
  readonly isEligible: (agent: Agent, session: UnifloSession) => boolean;
  /** Optional map of terminal foreground PID -> known ancestor/child PIDs for unique process-tree matching. */
  readonly relatedPids?: ReadonlyMap<number, ReadonlySet<number>>;
}

/**
 * Deterministic post-pass disambiguation for unmatched live agents sharing `(harness, cwd)`:
 * 1. **Unique ancestor/descendant PID match**: binds when a candidate session's `pid` is uniquely
 *    in the terminal's process-tree `relatedPids` set and no other unmatched peer shares it.
 * 2. **Unique active-working + post-birth match**: when exactly 1 unmatched peer in `(harness, cwd)`
 *    is actively `"working"` AND exactly 1 eligible unclaimed session is `"work"` (and updated after
 *    that peer's birth), bind them 1:1.
 * 3. **Unique birth/activity proximity match**: when an unmatched agent's `effectiveBorn` places
 *    exactly 1 eligible unclaimed session inside `SAME_CWD_DISAMBIG_BIRTH_WINDOW_MS` (and at least
 *    `SAME_CWD_DISAMBIG_MARGIN_MS` closer than any other unmatched peer), bind 1:1.
 */
export function disambiguateSameCwdSessions(ctx: SameCwdDisambigContext): number {
  const { agents, sessions, matched, used, pids, effectiveBorn, isEligible, relatedPids } = ctx;
  const groups = new Map<string, Agent[]>();
  for (const a of agents) {
    if (a.isShell || (a as Agent & { exitedToShell?: boolean }).exitedToShell) continue;
    if (matched.has(a.key) || !a.cwd) continue;
    const h = canonicalUnifloHarnessId(a.harness);
    if (!h) continue;
    const k = `${h}\0${a.cwd}`;
    let list = groups.get(k);
    if (!list) {
      list = [];
      groups.set(k, list);
    }
    list.push(a);
  }

  let boundCount = 0;
  for (const [k, group] of groups) {
    const [h, cwd] = k.split("\0") as [string, string];
    const pool = () =>
      sessions.filter(
        (s) => !s.parent && !used.has(s.key) && canonicalUnifloHarnessId(s.harness) === h && s.cwd === cwd,
      );

    // Pass A: Unique ancestor/descendant PID ownership within the same (harness, cwd) group.
    if (relatedPids && relatedPids.size > 0) {
      const rem = group.filter((a) => !matched.has(a.key));
      const cands = pool();
      for (const a of rem) {
        const pid = pids.get(a.key);
        const tree = pid ? relatedPids.get(pid) : undefined;
        if (!tree || tree.size === 0) continue;
        const pidMatches = cands.filter(
          (s) => !used.has(s.key) && typeof s.pid === "number" && tree.has(s.pid) && isEligible(a, s),
        );
        if (pidMatches.length !== 1) continue;
        const chosen = pidMatches[0]!;
        const contested = rem.some((b) => {
          if (b === a || matched.has(b.key)) return false;
          const bPid = pids.get(b.key);
          const bTree = bPid ? relatedPids.get(bPid) : undefined;
          return Boolean(bTree && typeof chosen.pid === "number" && bTree.has(chosen.pid));
        });
        if (!contested) {
          matched.set(a.key, chosen);
          used.add(chosen.key);
          boundCount += 1;
        }
      }
    }

    // Pass B: Unique active `"working"` agent <-> unique `"work"` unclaimed session updated after birth.
    const remAfterPid = group.filter((a) => !matched.has(a.key));
    if (remAfterPid.length >= 2) {
      const workingPeers = remAfterPid.filter((a) => a.status === "working");
      if (workingPeers.length === 1) {
        const activeAgent = workingPeers[0]!;
        const born = effectiveBorn(activeAgent) ?? 0;
        const workingSessions = pool().filter(
          (s) =>
            s.status === "work" &&
            s.updated_at >= born &&
            isEligible(activeAgent, s),
        );
        if (workingSessions.length === 1) {
          matched.set(activeAgent.key, workingSessions[0]!);
          used.add(workingSessions[0]!.key);
          boundCount += 1;
        }
      }
    }

    // Pass C: Strict 1:1 birth-time proximity when an unclaimed session started uniquely near one peer.
    let progress = true;
    while (progress) {
      progress = false;
      const rem = group.filter((a) => !matched.has(a.key));
      if (rem.length === 0) break;
      const cands = pool();
      if (!cands.length) break;
      for (const a of rem) {
        const aBorn = effectiveBorn(a);
        if (!aBorn) continue;
        const eligibleNear = cands.filter((s) => {
          if (used.has(s.key) || !s.started_at || !isEligible(a, s)) return false;
          const diff = Math.abs(s.started_at - aBorn);
          if (diff > SAME_CWD_DISAMBIG_BIRTH_WINDOW_MS) return false;
          return rem.every((b) => {
            if (b === a || matched.has(b.key)) return true;
            const bBorn = effectiveBorn(b);
            if (!bBorn) return false;
            const bDiff = Math.abs(s.started_at! - bBorn);
            return bDiff >= diff + SAME_CWD_DISAMBIG_MARGIN_MS;
          });
        });
        if (eligibleNear.length === 1) {
          const chosen = eligibleNear[0]!;
          matched.set(a.key, chosen);
          used.add(chosen.key);
          boundCount += 1;
          progress = true;
        }
      }
    }
  }

  return boundCount;
}

export interface SessionBindDiagSnapshot {
  readonly reason: SessionUnboundReason;
  readonly hasPid: boolean;
  readonly hasFdHit: boolean;
  readonly sameCwdPeers: number;
  readonly candidates: number;
  readonly agentStatus?: string;
}

/**
 * Deduplicates `session.bind` diagnostic logs per agent by state signature so unchanged
 * unresolved bindings do not spam repeated warnings every minute, and downgrades benign
 * zero-candidate idle states from `warn` to `info`.
 */
export class SessionBindDiagDeduper {
  private readonly lastByAgent = new Map<string, { sig: string; at: number }>();
  private readonly repeatCooldownMs: number;

  constructor(repeatCooldownMs: number) {
    this.repeatCooldownMs = Math.max(0, repeatCooldownMs);
  }

  decide(
    agentKey: string,
    snap: SessionBindDiagSnapshot,
    nowMs = Date.now(),
  ): { emit: boolean; level: LogLevel } {
    const sig = `${snap.reason}|${snap.hasPid ? 1 : 0}|${snap.hasFdHit ? 1 : 0}|${snap.sameCwdPeers}|${snap.candidates}`;
    const prev = this.lastByAgent.get(agentKey);
    if (prev && prev.sig === sig && nowMs - prev.at < this.repeatCooldownMs) {
      return { emit: false, level: "info" };
    }
    // Suppress identical unchanging signature repeats permanently until state changes or agent binds.
    if (prev && prev.sig === sig) {
      return { emit: false, level: "info" };
    }
    this.lastByAgent.set(agentKey, { sig, at: nowMs });
    const benignZeroCandidate =
      snap.candidates === 0 &&
      (snap.reason === "no_matching_session" ||
        snap.reason === "cleared_waiting_new_turn" ||
        (snap.reason === "no_fd_hit" && snap.sameCwdPeers <= 1));
    return { emit: true, level: benignZeroCandidate ? "info" : "warn" };
  }

  clear(agentKey: string): void {
    this.lastByAgent.delete(agentKey);
  }

  prune(liveKeys: ReadonlySet<string>): void {
    for (const key of this.lastByAgent.keys()) {
      if (!liveKeys.has(key)) this.lastByAgent.delete(key);
    }
  }
}

export interface EvaluateSessionUnboundDiagParams {
  readonly agent: Agent;
  readonly agents: readonly Agent[];
  readonly sessions: readonly UnifloSession[];
  readonly rawPid: number | undefined;
  readonly fdSupported: boolean;
  readonly hasFdHit: boolean;
  readonly unifloAvailable: boolean;
  readonly clearedRecently: boolean;
  readonly isExited: (agent: Agent) => boolean;
  readonly deduper: SessionBindDiagDeduper;
  readonly nowMs?: number;
}

export function evaluateSessionUnboundDiag(
  p: EvaluateSessionUnboundDiagParams,
): { level: LogLevel; fields: Record<string, unknown> } | null {
  const { agent: a, agents, sessions, rawPid, fdSupported, hasFdHit, unifloAvailable, clearedRecently, isExited, deduper } = p;
  const h = canonicalUnifloHarnessId(a.harness);
  const claimed = new Set(agents.map((x) => x.sessionKey).filter(Boolean));
  const sameHarnessCwdLivePeers =
    h && a.cwd
      ? agents.filter((x) => !x.sessionKey && !x.isShell && !isExited(x) && canonicalUnifloHarnessId(x.harness) === h && x.cwd === a.cwd).length
      : 0;
  const unifloCandidatesForHarnessCwd =
    h && a.cwd
      ? sessions.filter((s) => !s.parent && !claimed.has(s.key) && canonicalUnifloHarnessId(s.harness) === h && s.cwd === a.cwd).length
      : 0;
  const reason = diagnoseSessionUnboundReason({
    unifloAvailable,
    clearedRecently,
    hasPid: Boolean(rawPid),
    fdSupported,
    hasFdHit,
    sameHarnessCwdLivePeers,
    unifloCandidatesForHarnessCwd,
  });
  const decision = deduper.decide(
    a.key,
    { reason, hasPid: Boolean(rawPid), hasFdHit, sameCwdPeers: sameHarnessCwdLivePeers, candidates: unifloCandidatesForHarnessCwd, agentStatus: a.status },
    p.nowMs ?? Date.now(),
  );
  if (!decision.emit) return null;
  return {
    level: decision.level,
    fields: {
      agent: a.localId,
      harness: h ?? "unknown",
      status: a.status,
      hasPid: Boolean(rawPid),
      fdSupported,
      hasFdHit,
      sameCwdPeers: sameHarnessCwdLivePeers,
      candidates: unifloCandidatesForHarnessCwd,
      reason,
    },
  };
}
