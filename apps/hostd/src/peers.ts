import { randomUUID } from "node:crypto";
import { matchesPeerInstance, samePeer, canonicalUnifloHarnessId, parseAgentKey, type Agent, type AgentStatus, type PeerAgentRef } from "@herdr-pocket/protocol";

/**
 * Brief settle delay after pasting + pressing Enter into a busy TUI before sending
 * a harness steer chord (e.g. Antigravity `alt+m`). Gives the TUI one render/input
 * frame to move the submitted prompt into its pending-message queue before triggering
 * immediate mid-turn injection.
 */
export const PEER_STEER_POST_SEND_SETTLE_MS = 120;

/** Max screen-verified retries when a steer chord (`alt+m`) has not yet drained the terminal queue. */
export const PEER_STEER_VERIFY_MAX_RETRIES = 3;

/** Poll cadence (ms) between screen-verified steer-drain retries. */
export const PEER_STEER_VERIFY_INTERVAL_MS = 160;

/** Max interrupt escalation rounds when stopping a busy peer before immediate delivery (`--interrupt` / `--mode restart`). */
export const PEER_INTERRUPT_MAX_ROUNDS = 2;

/** Max status/screen settlement polls per interrupt round waiting for `"working"` to clear. */
export const PEER_INTERRUPT_SETTLE_POLLS = 12;

/** Poll cadence (ms) while awaiting a busy peer's interrupt unwind. */
export const PEER_INTERRUPT_POLL_INTERVAL_MS = 150;

/** Delivery modes for `hrp agents tell` / `hrp agents send`. */
export type PeerDeliveryMode = "auto" | "steer" | "restart" | "queue";

export function parsePeerDeliveryMode(raw: string | undefined): PeerDeliveryMode {
  if (raw === undefined) return "auto";
  const norm = raw.trim().toLowerCase();
  if (norm === "auto" || norm === "steer" || norm === "restart" || norm === "queue") {
    return norm;
  }
  throw new Error(`invalid --mode "${raw}" (expected auto|steer|restart|queue)`);
}

export function resolvePeerDeliveryFlags(opts: {
  mode?: string;
  interrupt?: boolean;
  restart?: boolean;
  steer?: boolean;
  queue?: boolean;
}): { mode: PeerDeliveryMode; interrupt: boolean; queueOnly: boolean } {
  const mode = parsePeerDeliveryMode(opts.mode);
  if (opts.interrupt || opts.restart || mode === "restart") {
    return { mode: "restart", interrupt: true, queueOnly: false };
  }
  if (opts.queue || mode === "queue") {
    return { mode: "queue", interrupt: false, queueOnly: true };
  }
  if (opts.steer || mode === "steer") {
    return { mode: "steer", interrupt: false, queueOnly: false };
  }
  return { mode: "auto", interrupt: false, queueOnly: false };
}

export type PeerSteerMode =
  | "steer_active"
  | "native_active"
  | "queued_after_turn"
  | "interrupted"
  | "idle";

export interface PeerSteerCapability {
  /** Harness can accept a message mid-turn without canceling/restarting the active turn. */
  supportsActiveSteering: boolean;
  /** True if active steering interrupts running tools (refuses auto-steer when true). */
  activeSteeringInterruptsTools: boolean;
  /** Terminal chord to inject a queued message into the active turn (null if Enter already steers natively). */
  steerKey: "alt+m" | null;
}

const DEFAULT_PEER_STEER_CAPABILITY: Readonly<PeerSteerCapability> = Object.freeze({
  supportsActiveSteering: false,
  activeSteeringInterruptsTools: false,
  steerKey: null,
});

/**
 * Verified per-harness mid-turn steering capabilities (`steer_active`).
 *
 * - `antigravity` (`agy`): Enter while busy queues the prompt (`▸ ... (alt+m to send immediately)`);
 *   `alt+m` injects it immediately into the active turn without aborting running tools.
 * - `codex`: Enter while busy steers active turns natively without a separate chord.
 * - `claude`: Enter while busy queues into Claude Code's native mid-turn injection queue
 *   (`Press up to edit queued messages`, drained between tool calls without aborting tools; no `alt+m`).
 * - `omp` / `pi`: Enter while busy submits a native `Steer` message injected after the current tool
 *   (`Alt+Enter` is follow-up queue; neither uses `alt+m`).
 * - Unknown / unverified harnesses default to `supportsActiveSteering: false, steerKey: null`
 *   so unsolicited key chords are never sent to arbitrary TUIs.
 */
const HARNESS_PEER_STEER_CAPABILITIES: Readonly<Record<string, Readonly<PeerSteerCapability>>> = {
  antigravity: Object.freeze({
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    steerKey: "alt+m",
  }),
  codex: Object.freeze({
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    steerKey: null,
  }),
  claude: Object.freeze({
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    steerKey: null,
  }),
  omp: Object.freeze({
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    steerKey: null,
  }),
  pi: Object.freeze({
    supportsActiveSteering: true,
    activeSteeringInterruptsTools: false,
    steerKey: null,
  }),
};

export function getHarnessPeerSteerCapability(harness: string): PeerSteerCapability {
  const raw = typeof harness === "string" ? harness.trim() : "";
  if (!raw) return { ...DEFAULT_PEER_STEER_CAPABILITY };
  const canonical = canonicalUnifloHarnessId(raw) ?? raw.toLowerCase();
  const cap = HARNESS_PEER_STEER_CAPABILITIES[canonical];
  return cap ? { ...cap } : { ...DEFAULT_PEER_STEER_CAPABILITY };
}

export interface DecidePeerDeliveryModeOptions {
  targetStatus: AgentStatus;
  harness: string;
  interrupt?: boolean;
  queueOnly?: boolean;
  source: string;
  /** Optional capability override for testing `activeSteeringInterruptsTools` refusal invariants. */
  capability?: PeerSteerCapability;
}

export function decidePeerDeliveryMode(opts: DecidePeerDeliveryModeOptions): PeerSteerMode {
  if (opts.targetStatus !== "working") return "idle";
  if (opts.interrupt) return "interrupted";
  if (opts.queueOnly) return "queued_after_turn";
  const cap = opts.capability ?? getHarnessPeerSteerCapability(opts.harness);
  if (!cap.supportsActiveSteering || cap.activeSteeringInterruptsTools) {
    return "queued_after_turn";
  }
  if (cap.steerKey !== null) {
    // Only `hc` terminals have verified `alt+m` immediate-inject key transport.
    return opts.source === "hc" ? "steer_active" : "queued_after_turn";
  }
  return "native_active";
}

export interface SelfHint {
  /** Private control socket only. Environment-derived discovery hints, never authorization. */
  generation?: string;
  ptyOwner?: string;
  remote?: boolean;
  nativeSession?: string;
  terminal?: string;
  session?: string;
  cwd?: string;
  pid?: number;
  pane?: string;
}
/** Exact evidence must agree; process ancestry and generation receipts belong to the host. */
export function identifySelf(agents: readonly Agent[], hint: SelfHint): Agent {
  const only = (found: Agent[]) => {
    if (found.length !== 1) throw new Error(found.length ? "ambiguous agent identity" : "agent identity not found");
    return found[0]!;
  };
  if (hint.remote || hint.generation || hint.ptyOwner || hint.pane) throw new Error("host binding required");
  let match = hint.terminal ? only(agents.filter(a => a.key === hint.terminal || a.localId === hint.terminal)) : undefined;
  for (const key of [hint.session, hint.nativeSession]) {
    if (!key) continue;
    const session = only(agents.filter(a => a.sessionKey === key));
    if (match && match !== session) throw new Error("conflicting instance markers");
    match = session;
  }
  if (match) return match;
  return only(agents.filter(a => hint.pid ? a.programPid === hint.pid : !!hint.cwd && a.cwd === hint.cwd));
}
export const peerRef = (a: Agent): PeerAgentRef => ({
  agent: a.key,
  programPid: a.programPid,
  sessionKey: a.sessionKey,
  sessionClearedAt: a.sessionClearedAt,
});
export const sameRef = samePeer;
export { matchesPeerInstance };

/** Only these complete tokens are ambiguous in a peer envelope. Paths, arguments,
 * quoted examples and other harness commands remain ordinary peer text. */
export function detectBarePeerSlashCommand(text: string): { command: string; kind: "session_reset" | "tui_slash" } | null {
  const token = text.trim();
  if (!/^\/(?:new|clear|reset|fresh|compact)$/i.test(token)) return null;
  const command = token.toLowerCase();
  return { command, kind: command === "/compact" ? "tui_slash" : "session_reset" };
}

export function checkPeerText(text: unknown): asserts text is string {
  // Keep one message comfortably below the existing 20k terminal.send limit even after JSON framing.
  if (typeof text !== "string" || !text.trim() || text.length > 4096 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text))
    throw new Error("invalid peer message");
}
export class PeerInbox {
  // Keep the most recent conversations; a restarted/evicted ticket fails explicitly, never matches a later reply.
  private max = 512;
  private sent = new Map<string, { from: PeerAgentRef; to: PeerAgentRef; text?: string }>();
  private received = new Map<string, { from: PeerAgentRef; to: PeerAgentRef }>();
  private insert<V>(map: Map<string, V>, id: string, value: V) {
    if (map.has(id)) throw new Error("duplicate peer message");
    if (map.size >= this.max) map.delete(map.keys().next().value!);
    map.set(id, value);
  }
  start(from: PeerAgentRef, to: PeerAgentRef) {
    const id = randomUUID();
    this.insert(this.sent, id, { from, to });
    return id;
  }
  store(id: string, from: PeerAgentRef, to: PeerAgentRef) {
    this.insert(this.received, id, { from, to });
  }
  forgetInbound(id: string) {
    this.received.delete(id);
  }
  lookup(id: string, owner: PeerAgentRef) {
    const row = this.received.get(id);
    if (!row || !matchesPeerInstance(row.to, owner)) throw new Error("unknown peer message for this instance");
    if (row.to.sessionKey === undefined && owner.sessionKey) {
      row.to = { ...row.to, sessionKey: owner.sessionKey };
    }
    return row.from;
  }
  receiveReply(id: string, to: PeerAgentRef, from: PeerAgentRef, device: string, text: string) {
    const row = this.sent.get(id);
    if (
      !row ||
      row.text !== undefined ||
      parseAgentKey(from.agent)?.deviceId !== device ||
      !matchesPeerInstance(row.to, from) ||
      (!matchesPeerInstance(row.from, to) && !(to.sessionKey === undefined && matchesPeerInstance(to, row.from)))
    )
      throw new Error("unexpected peer reply");
    if (row.to.sessionKey === undefined && from.sessionKey) {
      row.to = { ...row.to, sessionKey: from.sessionKey };
    }
    if (row.from.sessionKey === undefined && to.sessionKey) {
      row.from = { ...row.from, sessionKey: to.sessionKey };
    }
    checkPeerText(text);
    row.text = text;
  }
  status(id: string, owner: PeerAgentRef) {
    const row = this.sent.get(id);
    if (!row || !matchesPeerInstance(row.from, owner)) throw new Error("unknown peer request for this instance");
    if (row.from.sessionKey === undefined && owner.sessionKey) {
      row.from = { ...row.from, sessionKey: owner.sessionKey };
    }
    return row.text;
  }
}

/**
 * Strictly resolves an `hrp agents tell` target without fuzzy guessing:
 *   1. Exact canonical agent key (`<deviceId>/hc:<localId>` / `<deviceId>/<source>:<localId>`)
 *   2. Exact `<deviceName>/<localId>`, `<deviceId>/<localId>`, or `<deviceName>/<source>:<localId>`
 *      (the exact `target` printed by `hrp agents list`), requiring a single unambiguous match
 *   3. Exact bare `<localId>` (or `hc:<localId>`) matching a unique live agent on `selfDeviceId`
 *      (or uniquely across all online devices when none matches locally)
 */
export function resolveExactPeerTarget(
  rawTarget: string | undefined,
  agents: readonly Agent[],
  devices: ReadonlyMap<string, { id: string; name?: string }>,
  selfDeviceId: string,
): Agent | undefined {
  const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!target) return undefined;

  const exactKey = agents.find((a) => a.key === target);
  if (exactKey) return exactKey;

  const slashIdx = target.indexOf("/");
  if (slashIdx > 0 && slashIdx < target.length - 1) {
    const devPart = target.slice(0, slashIdx).trim();
    const agentPart = target.slice(slashIdx + 1).trim();
    const bareAgentPart = agentPart.startsWith("hc:") ? agentPart.slice(3).trim() : agentPart;
    if (!devPart || !bareAgentPart) return undefined;
    const matches = agents.filter((a) => {
      const devName = devices.get(a.deviceId)?.name?.trim();
      const devMatches = a.deviceId === devPart || (Boolean(devName) && devName === devPart);
      if (!devMatches) return false;
      return a.localId === agentPart || a.localId === bareAgentPart || `${a.source}:${a.localId}` === agentPart;
    });
    return matches.length === 1 ? matches[0] : undefined;
  }

  const barePart = target.startsWith("hc:") ? target.slice(3).trim() : target;
  if (!barePart) return undefined;
  const localMatches = agents.filter(
    (a) => a.deviceId === selfDeviceId && (a.localId === target || a.localId === barePart || `${a.source}:${a.localId}` === target),
  );
  if (localMatches.length === 1) return localMatches[0];
  if (localMatches.length > 1) return undefined;
  const globalMatches = agents.filter(
    (a) => a.localId === target || a.localId === barePart || `${a.source}:${a.localId}` === target,
  );
  return globalMatches.length === 1 ? globalMatches[0] : undefined;
}
