import type { Agent, ConvEvent, PeerAgentRef } from "./index.ts";

export interface PeerDelivery {
  id: string;
  sender: PeerAgentRef;
  alias?: string;
  requiresReply?: boolean;
}
export interface PeerRow {
  id: string;
  ts: number;
  pos?: string;
  session: string;
  peer: PeerDelivery;
  messages: { id: string; text: string }[];
}
export function samePeer(a: PeerAgentRef, b: PeerAgentRef): boolean {
  return (
    a?.agent === b?.agent &&
    a?.programPid === b?.programPid &&
    a?.sessionKey === b?.sessionKey &&
    a?.sessionClearedAt === b?.sessionClearedAt
  );
}
export function livePeer(ref: PeerAgentRef, agents: Record<string, Agent[]>): Agent | undefined {
  const host = ref.agent.split("/")[0];
  if (!host || !(ref.programPid || ref.sessionKey)) return;
  const matches = agents[host]?.filter((a) => a.key === ref.agent);
  const a = matches?.[0];
  if (matches?.length !== 1 || !a || a.deviceId !== host || a.exitedToShell || a.isShell) return;
  if (
    samePeer(ref, {
      agent: a.key,
      programPid: a.programPid,
      sessionKey: a.sessionKey,
      sessionClearedAt: a.sessionClearedAt,
    })
  )
    return a;
}
export function peerLabel(peer: PeerDelivery, agents: Record<string, Agent[]>): string {
  const a = livePeer(peer.sender, agents);
  const alias = a?.name?.trim() || peer.alias?.trim() || a?.title?.trim();
  const local = peer.sender.agent.split(":").at(-1)!;
  const label = alias || local;
  const others = Object.values(agents)
    .flat()
    .filter((x) => x.key !== peer.sender.agent && (x.name || x.title || x.localId) === label);
  if (!others.length) return label;
  if (!others.some((x) => x.localId === local)) return `${label} · ${local}`;
  return `${label} · ${peer.sender.agent.split("/")[0]} · ${local}`;
}
/** Called only inside one fold. Never mutate a cached prefix or group across user messages. */
export function appendPeer(
  previous: PeerRow | undefined,
  event: Extract<ConvEvent, { kind: "system" }>,
  peer: PeerDelivery,
): PeerRow | undefined {
  const message = { id: peer.id, text: event.text };
  if (
    previous &&
    !previous.peer.requiresReply &&
    !peer.requiresReply &&
    previous.session === event.session &&
    samePeer(previous.peer.sender, peer.sender)
  ) {
    previous.messages.push(message);
    return;
  }
  return { id: event.id, ts: event.ts, pos: event.pos, session: event.session, peer, messages: [message] };
}
