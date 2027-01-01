import type { Agent, SessionInfo } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "./hc.ts";
import type { SessionRestorerDeps } from "./sessionRestoreContract.ts";

/** Races an auxiliary async query against a hard timeout, always clearing the timer to avoid handle leaks. */
async function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (timeoutMs <= 0) return promise.catch(() => fallback);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A list request during recovery must not run the mutating discovery/observation
 * pipeline recursively. Use the last published enrichment only for a matching
 * process. A newly launched foreground can already occupy an unindexed session. */
export function recoverySnapshot(deps: SessionRestorerDeps, terms: ReadonlyMap<string, HcTerminal>): Agent[] {
  const published = deps.publishedAgents?.() ?? [];
  const agents = published.filter(a => a.source !== "hc");
  const hc = new Map(published.filter(a => a.source === "hc").map(a => [a.localId, a]));
  for (const term of terms.values()) {
    if (term.state && term.state !== "live") continue;
    const prior = hc.get(term.address);
    const current = HcAdapter.toAgent(term, deps.deviceId?.() ?? prior?.deviceId ?? "");
    if (prior?.programPid && prior.programPid === current.programPid && prior.harness === current.harness) {
      agents.push(prior);
    } else {
      agents.push(current);
    }
  }
  return agents;
}

/** One concurrent budget rather than up to three consecutive waits. Null is
 * unknown terminal membership, NOT proof that a previously owned PTY vanished.
 * Automatic recovery already owns discovery; list requests never enqueue more. */
export function readRestoreExtras(
  deps: SessionRestorerDeps, active: boolean, timeoutMs: number, needTerminals: boolean,
  history?: { query?: string; limit: number },
) {
  const probe = <T>(read: () => Promise<T>, fallback: T) =>
    active ? Promise.resolve(fallback) : withBoundedTimeout(Promise.resolve().then(read), timeoutMs, fallback);
  const installed = probe(() => deps.installedLaunchers(), [] as string[]);
  const terminals = needTerminals ? probe<HcTerminal[] | null>(() => deps.listAllTerminals(), null) : null;
  const recent = history ? probe<SessionInfo[]>(() => deps.queryUnifloSessions
    ? deps.queryUnifloSessions(history.query, history.limit)
    : deps.listRecentUnifloSessions!(history.limit), []) : [];
  return Promise.all([installed, terminals, recent] as const);
}
