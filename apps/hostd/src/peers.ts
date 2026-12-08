import { randomUUID } from "node:crypto";
import { canonicalUnifloHarnessId, parseAgentKey, type Agent, type AgentStatus, type PeerAgentRef } from "@herdr-pocket/protocol";

/**
 * Brief settle delay after pasting + pressing Enter into a busy TUI before sending
 * a harness steer chord (e.g. Antigravity `alt+m`). Gives the TUI one render/input
 * frame to move the submitted prompt into its pending-message queue before triggering
 * immediate mid-turn injection.
 */
export const PEER_STEER_POST_SEND_SETTLE_MS = 120;

export type PeerSteerMode =
  | "steer_active"
  | "native_active"
  | "queued_after_turn"
  | "interrupted"
  | "idle";

export interface PeerSteerCapability {
  /** Harness can accept a message mid-turn without canceling/restarting the active turn. */
  supportsActiveSteering: boolean;
  /** True if active steering interrupts running tools (T3Code refuses auto-steer when true). */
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
 * Verified per-harness mid-turn steering capabilities (modeled on T3Code `Orchestrator` `steer_active`).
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
  /** Optional capability override for testing T3Code `activeSteeringInterruptsTools` refusal invariants. */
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
  terminal?: string;
  session?: string;
  cwd?: string;
  pid?: number;
  pane?: string;
}
export function identifySelf(agents: readonly Agent[], hint: SelfHint): Agent {
  const found = agents.filter((a) =>
    hint.terminal
      ? a.key === hint.terminal || a.localId === hint.terminal
      : hint.session
        ? a.sessionKey === hint.session
        : hint.pid
          ? a.programPid === hint.pid
          : !!hint.cwd && a.cwd === hint.cwd,
  );
  if (found.length !== 1) throw new Error(found.length ? "ambiguous agent identity" : "agent identity not found");
  return found[0]!;
}
export const peerRef = (a: Agent): PeerAgentRef => ({
  agent: a.key,
  programPid: a.programPid,
  sessionKey: a.sessionKey,
  sessionClearedAt: a.sessionClearedAt,
});
export const sameRef = (a: PeerAgentRef, b: PeerAgentRef) =>
  a?.agent === b?.agent &&
  a?.programPid === b?.programPid &&
  a?.sessionKey === b?.sessionKey &&
  a?.sessionClearedAt === b?.sessionClearedAt;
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
    if (!row || !sameRef(row.to, owner)) throw new Error("unknown peer message for this instance");
    return row.from;
  }
  receiveReply(id: string, to: PeerAgentRef, from: PeerAgentRef, device: string, text: string) {
    const row = this.sent.get(id);
    if (
      !row ||
      row.text !== undefined ||
      parseAgentKey(from.agent)?.deviceId !== device ||
      !sameRef(row.to, from) ||
      !sameRef(row.from, to)
    )
      throw new Error("unexpected peer reply");
    checkPeerText(text);
    row.text = text;
  }
  status(id: string, owner: PeerAgentRef) {
    const row = this.sent.get(id);
    if (!row || !sameRef(row.from, owner)) throw new Error("unknown peer request for this instance");
    return row.text;
  }
}
