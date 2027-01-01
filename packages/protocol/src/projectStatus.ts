import type { AgentStatus } from "./agentIdentity.ts";

/** Keep optional Git evidence to one interactive read budget; leave room for two live inventory checks. */
export const PROJECT_STATUS_GIT_MS = 3_000;
export const PROJECT_STATUS_RPC_MS = PROJECT_STATUS_GIT_MS * 3;

/** Relay-internal read. repoPath is a precondition on a real binding, never a path to explore. */
export type ProjectStatusTarget = { repoPath: string } & (
  | { spaceId: string; spaceName?: string; agent?: string }
  | { spaceId?: never; spaceName?: never; agent: string }
);

export type ProjectGitEvidence =
  | { state: "checked"; head?: string; staged: number; unstaged: number; conflicts: number }
  | { state: "not_repository" }
  | { state: "unavailable" };

export type ProjectStatusSnapshot = {
  state: "checked";
  observedAt: number;
  sessions: Record<AgentStatus, number>;
  git: ProjectGitEvidence;
};

export type ProjectStatusResult = ProjectStatusSnapshot | {
  state: "unavailable";
  reason: "binding" | "changed" | "inaccessible";
};

export interface ProjectStatusRpc {
  params: ProjectStatusTarget;
  result: ProjectStatusResult;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Rebuild the allow-list at the trust boundary. No titles, paths, args, status text or diagnostic fields. */
export function readProjectStatus(value: unknown): ProjectStatusResult | undefined {
  if (!record(value)) return;
  if (value.state === "unavailable") {
    const reason = value.reason;
    if (reason === "binding" || reason === "changed" || reason === "inaccessible") return { state: "unavailable", reason };
    return;
  }
  if (value.state !== "checked" || !count(value.observedAt) || !value.observedAt || !record(value.sessions) || !record(value.git)) return;
  const { working, blocked, done, idle, unknown } = value.sessions;
  if (!count(working) || !count(blocked) || !count(done) || !count(idle) || !count(unknown)) return;
  const { state, head, staged, unstaged, conflicts } = value.git;
  let git: ProjectGitEvidence;
  if (state === "checked" && count(staged) && count(unstaged) && count(conflicts)) {
    // Git repositories use either SHA-1 or SHA-256 object names. No arbitrary commit text.
    if (head !== undefined && (typeof head !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))) return;
    git = { state, ...(head ? { head } : {}), staged, unstaged, conflicts };
  } else if (state === "unavailable" || state === "not_repository") git = { state };
  else return;
  return { state: "checked", observedAt: value.observedAt, sessions: { working, blocked, done, idle, unknown }, git };
}
