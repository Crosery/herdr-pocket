import type { Agent, ConvEvent, PeerAgentRef } from "./index.ts";

export interface PeerDelivery {
  id: string;
  sender: PeerAgentRef;
  alias?: string;
  requiresReply?: boolean;
  /** True when this card represents an automatic `peer_reply` receipt rather than an initial dispatch. */
  isReply?: boolean;
  /** Optional channel badge (e.g. "HRP 协作回复", "Uniflo 协作"). */
  channelLabel?: string;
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
/**
 * Monotonic peer-instance check: matches the exact same live agent & process (`agent`, `programPid`,
 * `sessionClearedAt`) while permitting a one-way initial bind (`expected.sessionKey === undefined ->
 * actual.sessionKey` non-empty) when a fresh window received a `peer_message` before its first turn
 * created a session key. Any `/clear` (`sessionClearedAt`), PID change, or switch between two bound
 * session keys is strictly rejected.
 */
export function matchesPeerInstance(expected: PeerAgentRef, actual: PeerAgentRef): boolean {
  if (!expected || !actual) return false;
  if (expected.agent !== actual.agent) return false;
  if (expected.programPid !== actual.programPid) return false;
  if (expected.sessionClearedAt !== actual.sessionClearedAt) return false;
  if (expected.sessionKey === actual.sessionKey) return true;
  return expected.sessionKey === undefined && typeof actual.sessionKey === "string" && actual.sessionKey.length > 0;
}
export interface ParsedHcPeerEnvelope {
  from: string;
  text: string;
}

const HC_PEER_TAG_RE = /^<hc(\s+[^>]{1,256})>([\s\S]+)<\/hc>$/;
const HC_ATTR_RE = /\s+([a-z][a-z0-9_-]{0,23})=(?:"([A-Za-z0-9_.:/-]{1,80})"|'([A-Za-z0-9_.:/-]{1,80})')/gy;
const HC_ALLOWED_ATTR_NAMES = new Set(["from", "space", "mode", "to", "reply", "channel"]);
const HC_STRICT_LOCAL_ID_RE = /^(?=.*[a-z0-9])[a-z0-9_-]{2,24}$/i;
const HC_STRICT_CANONICAL_ID_RE = /^[a-z0-9_-]{2,64}\/hc:[a-z0-9_-]{1,32}$/i;
const PEER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEER_MESSAGE_REPLY_VIA = "atma agents reply <id> <text>";
const LEGACY_PEER_MESSAGE_REPLY_VIA = "hrp agents reply <id> <text>";
const PEER_REPLY_AUTO_NOTE = "Peer reply delivered automatically; do NOT call atma agents reply on a peer_reply.";
const LEGACY_PEER_REPLY_AUTO_NOTE = "Peer reply delivered automatically; do NOT call hrp agents reply on a peer_reply.";

export interface ParsedPeerProtocolEnvelope {
  kind: "peer_message" | "peer_reply";
  id: string;
  from: string;
  text: string;
}

/**
 * Strictly parses a standalone HRP wire envelope (`peer_message` or `peer_reply`) emitted by `hostd`.
 * Requires the exact wire protocol fields (`replyVia` + UUID `id` for `peer_message`, or `note` +
 * `replyTo` for `peer_reply`) plus a canonical `deviceId/hc:localId` sender key and NO unknown keys,
 * so ordinary human-pasted JSON snippets are never misclassified as protocol cards.
 */
export function parsePeerProtocolEnvelope(raw: string): ParsedPeerProtocolEnvelope | null {
  if (typeof raw !== "string") return null;
  let trimmed = raw.replace(/\r\n?/g, "\n").trim();
  const opening = "<USER_REQUEST>", closing = "</USER_REQUEST>";
  if (trimmed.startsWith(opening) && trimmed.endsWith(closing)) {
    trimmed = trimmed.slice(opening.length, -closing.length).trim();
  }
  if (!trimmed.startsWith('{"type":"peer_') || !trimmed.endsWith("}")) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const keys = Object.keys(obj);
  // JSON.parse keeps only the last duplicate. Both wire shapes are flat objects of five strings.
  // Count structural colons, not those in escaped text or a sender's terminal address.
  if (keys.length !== 5 || keys.some(key => typeof obj[key] !== "string")) return null;
  let fields = 0, quoted = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ":") fields++;
  }
  if (fields !== keys.length) return null;
  if (obj.type === "peer_message") {
    const { id, from, text, replyVia } = obj;
    if (
      typeof id !== "string" ||
      !PEER_UUID_RE.test(id) ||
      typeof from !== "string" ||
      !HC_STRICT_CANONICAL_ID_RE.test(from) ||
      typeof text !== "string" ||
      (replyVia !== PEER_MESSAGE_REPLY_VIA && replyVia !== LEGACY_PEER_MESSAGE_REPLY_VIA)
    ) {
      return null;
    }
    return { kind: "peer_message", id, from, text };
  }
  if (obj.type === "peer_reply") {
    const { replyTo, from, text, note } = obj;
    if (
      typeof replyTo !== "string" ||
      !replyTo.trim() ||
      typeof from !== "string" ||
      !HC_STRICT_CANONICAL_ID_RE.test(from) ||
      typeof text !== "string" ||
      (note !== PEER_REPLY_AUTO_NOTE && note !== LEGACY_PEER_REPLY_AUTO_NOTE)
    ) {
      return null;
    }
    return { kind: "peer_reply", id: replyTo, from, text };
  }
  return null;
}

export type ParsedStructuredUserBlock =
  | {
      kind: "peer";
      id: string;
      from: string;
      alias: string;
      text: string;
      channelLabel: string;
    }
  | {
      kind: "system";
      summary: string;
      text: string;
    };

const UNIFLO_CROSS_SESSION_RE =
  /^\[Uniflo\s+跨会话消息\s+id=([^\s\]]+)\s+from=([^\s\]]+)\]\s*([\s\S]+)$/;
const UNIFLO_REPLY_TRAILER_RE = /\s*（请直接简洁回复正文，Uniflo 会自动转回给对方）\s*$/;
const GITHUB_WATCHDOG_RE = /^\[GitHub Issue RSS 看门狗唤醒\]\s*([\s\S]+)$/;
const AUTO_RESTART_PROMPTS = new Set([
  "Herdr restarted while you were in the middle of a task, and this conversation was restored. Continue the interrupted task from where it stopped. Check what already completed before redoing anything.",
  "电脑重启中断了，检查当前进度，继续完成之前的任务。",
  "电脑又重启了，检查当前进度，继续完成之前的任务。",
]);

/**
 * Recognizes well-known machine-injected user_message wrappers (Uniflo cross-session mail,
 * GitHub Issue RSS watchdog dispatches, and automatic restart-continuation prompts) so ChatUI
 * renders them as dedicated structured cards/notices instead of raw user bubbles.
 */
export function parseStructuredUserBlock(raw: string): ParsedStructuredUserBlock | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/\r\n?/g, "\n").trim();
  if (!trimmed) return null;

  const unifloMatch = UNIFLO_CROSS_SESSION_RE.exec(trimmed);
  if (unifloMatch) {
    const id = unifloMatch[1]!.trim();
    const from = unifloMatch[2]!.trim();
    const body = unifloMatch[3]!.replace(UNIFLO_REPLY_TRAILER_RE, "").trim();
    if (!body) return null;
    return {
      kind: "peer",
      id: `uniflo:${id}`,
      from,
      alias: from.replace(/^human:/, ""),
      text: body,
      channelLabel: "Uniflo 协作",
    };
  }

  const ghMatch = GITHUB_WATCHDOG_RE.exec(trimmed);
  if (ghMatch) {
    return {
      kind: "system",
      summary: "GitHub Issue 看门狗唤醒",
      text: ghMatch[1]!.trim(),
    };
  }

  if (
    AUTO_RESTART_PROMPTS.has(trimmed) ||
    trimmed.startsWith("Herdr restarted while you were in the middle of a task, and this conversation was restored.")
  ) {
    return {
      kind: "system",
      summary: "重启后自动续跑",
      text: trimmed,
    };
  }

  return null;
}

/**
 * Unwraps protocol JSON / `<hc>` / Uniflo / watchdog prefixes from session/agent titles so
 * sidebars and tabs never display raw `{"type":"peer_mess...` noise.
 */
export function unwrapEnvelopeTitle(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;

  const hc = parseHcPeerEnvelope(trimmed);
  if (hc) return hc.text.split("\n")[0]?.trim() || trimmed;

  const peerEnv = parsePeerProtocolEnvelope(trimmed);
  if (peerEnv) return peerEnv.text.split("\n")[0]?.trim() || "协作任务";

  const structured = parseStructuredUserBlock(trimmed);
  if (structured) {
    const first = structured.text.split("\n").map((l) => l.trim()).find(Boolean);
    return first || (structured.kind === "system" ? structured.summary : "协作任务");
  }

  // Handle titles truncated mid-JSON by upstream harnesses (e.g. `{"type":"peer_mess...` or `{"type":"peer_message","id":"...","text":"...`)
  if (/^\{"type"\s*:\s*"peer_(?:mess|reply)/i.test(trimmed)) {
    const textField = /"text"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(trimmed);
    if (textField && textField[1]) {
      const cleaned = textField[1]
        .replace(/\\n/g, " ")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\")
        .trim();
      if (cleaned) return cleaned;
    }
    return trimmed.includes("peer_reply") ? "协作回复" : "协作任务";
  }

  return trimmed;
}

/**
 * Parses a cross-pane agent message wrapped by `herdr-core send` (`<hc from="t4jk">...</hc>`).
 * Strictly requires the entire trimmed message to be wrapped in a CLI `<hc ...>...</hc>` envelope
 * containing only allowlisted CLI metadata attributes, a valid agent identifier in `from`, and no
 * nested closing tag, so ordinary user input, HTML snippets, or prose mentioning `<hc>` syntax is
 * never misclassified as a peer message.
 */
export function parseHcPeerEnvelope(raw: string): ParsedHcPeerEnvelope | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/\r\n?/g, "\n").trim();
  if (!trimmed.startsWith("<hc ") || !trimmed.endsWith("</hc>")) return null;
  const match = HC_PEER_TAG_RE.exec(trimmed);
  if (!match) return null;
  const attrSegment = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  if (!body || body.includes("</hc>")) return null;

  HC_ATTR_RE.lastIndex = 0;
  let from = "";
  let consumed = 0;
  const seen = new Set<string>();
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = HC_ATTR_RE.exec(attrSegment)) !== null) {
    consumed = HC_ATTR_RE.lastIndex;
    const name = attrMatch[1]!.toLowerCase();
    const value = (attrMatch[2] ?? attrMatch[3] ?? "").trim();
    if (!HC_ALLOWED_ATTR_NAMES.has(name) || seen.has(name) || !value) return null;
    seen.add(name);
    if (name === "from") from = value;
  }
  if (consumed !== attrSegment.length) return null;
  if (!from) return null;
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
  const alias = unwrapEnvelopeTitle(a?.name) || unwrapEnvelopeTitle(peer.alias) || unwrapEnvelopeTitle(a?.title);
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
