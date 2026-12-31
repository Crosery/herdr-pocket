import { normalizeLinkedSpacePath, type Agent, type CollabBotLinkedSpace } from "@herdr-pocket/protocol";
import { agentSpace } from "./store";

/** Finds the highest-priority active session inside a linked space for 1-click jump from a collab bot header. */
export function matchLiveAgentForLinkedSpace(
  space: CollabBotLinkedSpace,
  agentsByDevice: Readonly<Record<string, readonly Agent[]>>,
): Agent | undefined {
  const targetName = space.spaceName.trim().toLowerCase();
  const targetCwd = space.cwd ? normalizeLinkedSpacePath(space.cwd) : "";
  const hits = (agentsByDevice[space.deviceId] ?? []).filter((a) => {
    if (a.isShell || a.dormant || a.exitedToShell) return false;
    if (space.spaceId && a.spaceId && a.spaceId === space.spaceId) return true;
    const spName = (agentSpace(a) || "").trim().toLowerCase();
    if (targetName && spName && spName === targetName) return true;
    if (targetCwd && a.cwd) {
      const acwd = normalizeLinkedSpacePath(a.cwd);
      return acwd === targetCwd || acwd.startsWith(`${targetCwd}/`);
    }
    return false;
  });
  const rank = (s: string) => (s === "blocked" ? 0 : s === "working" ? 1 : s === "done" ? 2 : 3);
  hits.sort((a, b) => rank(a.status) - rank(b.status) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return hits[0];
}
