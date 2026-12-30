import type { Agent, AgentStatus } from "@herdr-pocket/protocol";

/** A status or description alone is never an actionable request. */
export function hasPromptEvidence(agent: Partial<Agent>): boolean {
  if (agent.errored || agent.isShell || agent.exitedToShell || agent.dormant || agent.subscreen) return false;
  if (agent.status !== "working" && agent.status !== "blocked") return false;
  const request = agent.interaction;
  if (!request || !["permission", "question", "auth"].includes(request.kind)) return false;
  if (request.source !== "terminal" && request.source !== "structured_tool") return false;
  if (request.prompt != null && typeof request.prompt !== "string") return false;
  const populated = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  if (request.choices != null) {
    if (!Array.isArray(request.choices) || !request.choices.every(c => populated(c?.key) && populated(c?.label))) return false;
    if (request.choices.length) return true;
  }
  return populated(request.prompt);
}

/** Keep real failures visible without manufacturing a question for an ambiguous host snapshot. */
export function promptStatus(agent: Partial<Agent>): AgentStatus {
  if (agent.status !== "blocked" || agent.errored || hasPromptEvidence(agent)) return agent.status ?? "unknown";
  return (agent.subagentsWorking ?? 0) > 0 ? "working" : "idle";
}

/** Cursor motion is not a new request. Changes to choices, process or session are. */
export function promptIdentity(agent: Agent): string {
  const request = agent.interaction;
  return JSON.stringify([
    agent.key, agent.deviceId, agent.source, agent.localId, agent.harness, agent.programPid,
    agent.sessionKey, agent.sessionClearedAt, agent.turn, agent.statusSince, agent.statusKind,
    request?.kind, request?.source, request?.prompt, request?.multiSelect,
    Array.isArray(request?.choices) ? request.choices.map(c => [c?.key, c?.label]) : null,
  ]);
}

type ByDevice = Record<string, Agent[]>;

/** A late snapshot can repaint the same prompt after the user answered. Never
 * change the host's scheduling status: draining a queue here would be unsafe. */
export function createAnsweredPromptFence() {
  const settled = new Map<string, { identity: string; deviceId: string }>();
  const projections = new WeakSet<Agent>();
  return {
    settle(agent: Agent) {
      if (!hasPromptEvidence(agent)) return;
      settled.set(agent.key, { identity: promptIdentity(agent), deviceId: agent.deviceId });
    },
    project(agents: ByDevice): ByDevice {
      let result = agents;
      for (const [key, { identity, deviceId }] of settled) {
        const list = result[deviceId];
        const index = list?.findIndex(a => a.key === key) ?? -1;
        const a = list?.[index];
        if (a && projections.has(a)) continue;
        if (!a || !hasPromptEvidence(a) || promptIdentity(a) !== identity) {
          settled.delete(key);
          continue;
        }
        const projected = { ...a, interaction: undefined, statusKind: undefined, statusNote: undefined };
        projections.add(projected);
        if (result === agents) result = { ...agents };
        if (result[deviceId] === agents[deviceId]) result[deviceId] = list!.slice();
        result[deviceId]![index] = projected;
      }
      return result;
    },
  };
}
