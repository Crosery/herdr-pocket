import type { Agent } from "./agentIdentity.ts";

/**
 * Validate the counter only at the edge from the same owner's active work
 * to done. hc counts finished turns, so a completion can itself increment
 * the counter. Never use this rule to continue working or match a stop lease.
 */
export function isWorkCompletionTurn(
  startTurn: Agent["turn"],
  stop: Pick<Agent, "source" | "status" | "turn">,
): boolean {
  if (stop.status !== "done") return false;
  const endTurn = stop.turn;
  // A legacy source with no counter on either frame can still be timed.
  if (startTurn === undefined || endTurn === undefined) return startTurn === endTurn;
  if (!Number.isSafeInteger(startTurn) || !Number.isSafeInteger(endTurn) || startTurn < 0 || endTurn < 0) return false;
  return endTurn === startTurn || (stop.source === "hc" && endTurn === startTurn + 1);
}

/** Completion evidence is added by the observing process, never inferred
 * from notification prose, the delivery clock or the current terminal. */
interface StoppedRun {
  /** Same-clock work interval in milliseconds. Absent means unknown, not zero. */
  readonly elapsedMs?: number;
  /** Positive evidence only. Older observers cannot disprove membership. */
  readonly isSubagent?: true;
}

export interface NoticeCompletionMember extends StoppedRun {
  readonly agent: string;
  readonly targetIdentity?: string;
}

export interface NoticeCompletionEvidence extends StoppedRun {
  /** Aggregate notices carry the contributing stops instead of a group duration. */
  readonly completionMembers?: NoticeCompletionMember[];
}

/** Detect a replaced prompt without placing its text, choice labels or session key in a deep link.
 * FNV-1a is a change detector only. The viewer still uses its normal authenticated connection. */
export function noticeIdentity(a: Partial<Pick<Agent,
  "sessionKey" | "turn" | "programPid" | "sessionClearedAt" | "status" | "statusSince" | "interaction" | "statusKind"
>>) {
  if (!a.sessionKey && !a.programPid) return undefined;
  const prompt = a.interaction;
  // A partial legacy frame must not abort a whole host snapshot, nor be
  // confused with a valid prompt whose choices happen to be empty.
  if (prompt?.choices != null && (!Array.isArray(prompt.choices) ||
    prompt.choices.some(c => typeof c?.key !== "string" || typeof c.label !== "string"))) return undefined;
  const data = JSON.stringify([
    a.sessionKey, a.programPid, a.sessionClearedAt, a.turn, a.status, a.statusSince, a.statusKind,
    prompt?.kind, prompt?.prompt, prompt?.multiSelect, prompt?.choices?.map(c => [c.key, c.label]),
  ]);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < data.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(data.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(36);
}

const SUBAGENT_LABEL_RE = /\b(?:subagent|sub-agent|swarm-worker)\b|^swarm-[a-z0-9][a-z0-9._-]*|子代理|子\s*Agent/i;
const SUBAGENT_ROLE_RE = /\b(?:subagent|sub-agent|swarm-worker|worker|helper)\b/i;
const SUBAGENT_SESSION_MARKER_RE = /(?:^|:)(?:subagent|sub)(?::|$)|^agy-swarm-/i;
const SUBAGENT_PATH_RE = /(?:^|[\\/])(?:subagents|worktrees[\\/][^\\/]+[\\/]swarm-)/i;

/**
 * Deterministic structural detector for subagent / swarm worker sessions whose routine
 * completions belong to their parent coordinator and must not spam user audio alerts.
 * Checks explicit structured fields (`isSubagent`, `parent`, `parentAgentKey`, `parentSessionKey`,
 * `role`) and explicit known subagent/swarm prefixes without guessing by colon count.
 */
export function isSubagentLikeAgent(
  agent:
    | (Partial<Pick<Agent, "key" | "localId" | "name" | "title" | "sessionKey" | "cwd" | "where">> & {
        isSubagent?: boolean;
        parent?: string;
        parentAgentKey?: string;
        parentSessionKey?: string;
        role?: string;
      })
    | null
    | undefined,
): boolean {
  if (!agent) return false;
  if (agent.isSubagent === true) return true;
  for (const parentRef of [agent.parent, agent.parentAgentKey, agent.parentSessionKey]) {
    if (typeof parentRef === "string" && parentRef.trim().length > 0) return true;
  }
  if (typeof agent.role === "string" && agent.role.trim() && SUBAGENT_ROLE_RE.test(agent.role.trim())) {
    return true;
  }

  const sessionKey = typeof agent.sessionKey === "string" ? agent.sessionKey.trim() : "";
  if (sessionKey) {
    if (
      SUBAGENT_SESSION_MARKER_RE.test(sessionKey) ||
      SUBAGENT_LABEL_RE.test(sessionKey) ||
      SUBAGENT_PATH_RE.test(sessionKey)
    ) {
      return true;
    }
  }

  for (const field of [agent.localId, agent.name, agent.title, agent.where]) {
    if (typeof field === "string" && field.trim() && SUBAGENT_LABEL_RE.test(field.trim())) {
      return true;
    }
  }

  if (typeof agent.key === "string" && agent.key.trim()) {
    const slash = agent.key.indexOf("/");
    const tail = slash >= 0 ? agent.key.slice(slash + 1) : agent.key;
    if (SUBAGENT_LABEL_RE.test(tail)) return true;
  }

  if (typeof agent.cwd === "string" && agent.cwd.trim() && SUBAGENT_PATH_RE.test(agent.cwd)) {
    return true;
  }

  return false;
}

/** Freeze only wire-safe facts. Do not spread an Agent onto a notification. */
export function noticeCompletionMember(agent: Agent, elapsedMs?: number): NoticeCompletionMember {
  const targetIdentity = noticeIdentity(agent);
  return {
    agent: agent.key,
    ...(targetIdentity && { targetIdentity }),
    ...(typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0 && { elapsedMs }),
    ...(isSubagentLikeAgent(agent) && { isSubagent: true }),
  };
}
