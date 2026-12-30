import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import type { AssistantHost } from "./assistant.ts";

/** The session that supplied evidence must still own this exact terminal at commit. */
export function sameCalendarSession(a: Agent, live: Agent | undefined): boolean {
  return !!live && !live.isShell && !live.exitedToShell && live.status !== "working"
    && live.key === a.key && live.deviceId === a.deviceId && live.sessionKey === a.sessionKey
    && live.tabId === a.tabId && live.spaceId === a.spaceId;
}

/**
 * A stale session page is different from an empty page: do not fall back to a
 * recycled terminal's preview. A legacy host without the authoritative key can
 * still identify a global task explicitly, not an assignment or named space.
 */
export async function readCalendarEvidence(
  host: Pick<AssistantHost, "call">,
  agent: Agent,
  limit: number,
): Promise<{events: ConvEvent[]; scoped: boolean} | null> {
  const session = agent.sessionKey;
  if (!session) return { events: [], scoped: true };
  try {
    const page = await host.call(agent.deviceId, "session.events", { agent: agent.key, limit }, 8000);
    const events = page.events ?? [];
    const scoped = events.every(e => e.session === session);
    if (page.sessionKey !== undefined && (page.sessionKey !== session || !scoped)) return null;
    return { events, scoped };
  } catch (error) {
    const code = (error as {code?:string} | null)?.code;
    if (code === "conflict" || code === "not_found") return null;
    return { events: [], scoped: true };
  }
}
