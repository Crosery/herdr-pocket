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
export interface ParsedHcPeerEnvelope {
  from: string;
  text: string;
}

const HC_PEER_ENVELOPE_RE = /^<hc\s+from=(?:"([A-Za-z0-9_.:/-]{1,80})"|'([A-Za-z0-9_.:/-]{1,80})')>([\s\S]+)<\/hc>$/;
const HC_STRICT_LOCAL_ID_RE = /^[a-z][a-z0-9_-]{1,23}$/i;
const HC_STRICT_CANONICAL_ID_RE = /^[a-z0-9_-]{2,64}\/hc:[a-z0-9_-]{1,32}$/i;

/**
 * Parses a cross-pane agent message wrapped by `herdr-core send` (`<hc from="t4jk">...</hc>`).
 * Strictly requires the entire trimmed message to be wrapped in the exact CLI `<hc from="...">...</hc>`
 * envelope with a valid agent identifier and no nested closing tag, so ordinary user input or prose
 * mentioning `<hc>` syntax is never misclassified as a peer message.
 */
export function parseHcPeerEnvelope(raw: string): ParsedHcPeerEnvelope | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/\r\n?/g, "\n").trim();
  if (!trimmed.startsWith("<hc ") || !trimmed.endsWith("</hc>")) return null;
  const match = HC_PEER_ENVELOPE_RE.exec(trimmed);
  if (!match) return null;
  const from = (match[1] ?? match[2] ?? "").trim();
  const body = (match[3] ?? "").trim();
  if (!from || !body) return null;
  if (body.includes("</hc>")) return null;
  if (!HC_STRICT_LOCAL_ID_RE.test(from) && !HC_STRICT_CANONICAL_ID_RE.test(from)) return null;
  return { from, text: body };
}

/** Resolves a bare `<hc from="t4jk">` localId or full agent key into a canonical agent key. */
export function resolveHcSenderAgentKey(from: string, fallbackDeviceId?: string): string {
  const clean = from.trim();
  if (clean.includes("/") && clean.includes(":")) return clean;
  const local = clean.includes(":") ? clean.split(":").at(-1)!.trim() : clean;
  const dev = (fallbackDeviceId ?? "").trim() || "local";
  return `${dev}/hc:${local}`;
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

/**
 * Resolves a peer sender to a live Agent. Always prefers strict `livePeer` (PID/sessionKey verified);
 * only falls back to localId lookup for `<hc from="t4jk">` client-folded envelopes that carry no
 * PID/sessionKey watermark.
 */
export function resolvePeerAgent(
  ref: PeerAgentRef,
  agents: Record<string, Agent[]>,
  originAgentKey?: string,
): Agent | undefined {
  const strict = livePeer(ref, agents);
  if (strict) return strict;
  if (ref.programPid || ref.sessionKey) return undefined;
  const originHost = originAgentKey?.split("/")[0];
  const refHost = ref.agent.split("/")[0];
  const localId = ref.agent.split(":").at(-1);
  if (!localId) return undefined;
  const hostCandidates =
    refHost && refHost !== "local"
      ? agents[refHost] ?? []
      : originHost
        ? agents[originHost] ?? []
        : Object.values(agents).flat();
  const hit = hostCandidates.find(
    (a) => !a.isShell && !a.exitedToShell && (a.key === ref.agent || a.localId === localId),
  );
  return hit;
}
export function peerLabel(
  peer: PeerDelivery,
  agents: Record<string, Agent[]>,
  originAgentKey?: string,
): string {
  const a = resolvePeerAgent(peer.sender, agents, originAgentKey);
  const alias = a?.name?.trim() || peer.alias?.trim() || a?.title?.trim();
  const local = peer.sender.agent.split(":").at(-1)!;
  const label = alias || local;
  const others = Object.values(agents)
    .flat()
    .filter((x) => x.key !== (a?.key ?? peer.sender.agent) && (x.name || x.title || x.localId) === label);
  if (!others.length) return label;
  if (!others.some((x) => x.localId === local)) return `${label} · ${local}`;
  return `${label} · ${(a?.deviceId ?? peer.sender.agent.split("/")[0])} · ${local}`;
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
