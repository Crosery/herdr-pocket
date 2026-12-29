import type { DirectLinkKind } from "./direct";

/**
 * Handshake timeout (ms) for 127.0.0.1 loopback bootstrap WS dials.
 * Wider than ordinary remote probe caps so transient local hostd CPU spikes (e.g. builds/tests)
 * do not falsely abort loopback setup and fall through to Cloud Relay `direct.offer`.
 */
export const DIAL_LOCAL_BOOTSTRAP_MS = 4_500;

/**
 * Per-RPC timeout (ms) for cold-start and self-heal bootstrap reads (`host.info` / `agents.list` /
 * `spaces.list`) over the 127.0.0.1 loopback link.
 */
export const LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS = 10_000;

export interface LocalDirectBootstrapTriggerInput {
  linkKind: DirectLinkKind;
  relayUp: boolean;
  hasSnapshot: boolean;
  deviceOnline: boolean;
  relayHostOnline: boolean | undefined;
  currentAgentCount: number;
}

/**
 * Decides whether opening a direct link should immediately run `bootstrapLocalDirectHost`.
 * Always fires for `127.0.0.1` loopback when Relay is down, lacks a snapshot, thinks the host
 * is offline, or left the host with 0 agents (e.g. during a 30s Relay host-resume grace window).
 */
export function shouldBootstrapLocalDirectOnOpen(i: LocalDirectBootstrapTriggerInput): boolean {
  if (i.linkKind !== "local") return false;
  return !i.relayUp || !i.hasSnapshot || !i.deviceOnline || i.relayHostOnline === false || i.currentAgentCount === 0;
}

export interface DirectAgentsPollDecisionInput {
  linkOpen: boolean;
  linkKind: DirectLinkKind;
  relayUp: boolean;
  windowHidden: boolean;
  relayHostOnline: boolean | undefined;
  currentAgentCount: number;
}

/**
 * Decides whether the periodic direct-agents timer should poll `agents.list` for a host.
 * Even while Relay is connected and reports a host online (such as a grace window holding stale
 * online=true with agents=[]), an open `127.0.0.1` loopback link with 0 cached agents MUST force-poll
 * so the local Mac never gets stranded showing 0 agents.
 */
export function shouldPollHostAgentsOverDirect(i: DirectAgentsPollDecisionInput): { poll: boolean; force: boolean } {
  if (!i.linkOpen) return { poll: false, force: false };
  if (i.linkKind === "local" && i.currentAgentCount === 0) {
    return { poll: true, force: true };
  }
  if (i.relayUp && i.windowHidden) return { poll: false, force: false };
  if (i.relayUp && i.relayHostOnline !== false) return { poll: false, force: false };
  return { poll: true, force: false };
}

export interface DirectAgentsAcceptInput {
  force: boolean;
  relayUp: boolean;
  relayHostOnline: boolean | undefined;
  currentAgentCount: number;
  incomingAgentCount: number;
}

/**
 * Decides whether an `agents.list` response read over a direct link should be applied to liveStore.
 * Never discards non-empty direct agents when liveStore currently holds 0 agents for that host.
 */
export function shouldAcceptDirectAgentsPollResult(i: DirectAgentsAcceptInput): boolean {
  if (i.force) return true;
  if (!i.relayUp || i.relayHostOnline === false) return true;
  return i.currentAgentCount === 0 && i.incomingAgentCount > 0;
}

export interface EmptyRelayAgentsGuardInput {
  fromDirect: boolean;
  incomingCount: number;
  prevCount: number;
  survivingLinkKind: DirectLinkKind | null;
}

/**
 * Guards `applyHostAgents` against Relay empty-agent frames wiping or pinning a live direct host at 0.
 * - If `prevCount > 0` and any verified direct link survives, skip the wipe and force-confirm directly.
 * - If `prevCount === 0` and the `127.0.0.1` loopback link is open, still trigger a forced direct poll
 *   so local agents recover immediately instead of remaining stuck at 0.
 */
export function shouldVerifyDirectBeforeEmptyRelayAgents(
  i: EmptyRelayAgentsGuardInput,
): { skipEmptyApply: boolean; triggerDirectPoll: boolean } {
  if (i.fromDirect || i.incomingCount > 0 || !i.survivingLinkKind) {
    return { skipEmptyApply: false, triggerDirectPoll: false };
  }
  if (i.prevCount > 0) {
    return { skipEmptyApply: true, triggerDirectPoll: true };
  }
  return { skipEmptyApply: false, triggerDirectPoll: i.survivingLinkKind === "local" };
}

export interface RelaySnapshotEmptyDirectInput {
  incomingCount: number;
  prevCount: number;
  survivingLinkKind: DirectLinkKind | null;
  relayHostOnline: boolean;
}

/**
 * Decides how `case "snapshot"` handles a host whose Relay snapshot carries 0 agents while a
 * verified direct link is alive (both when Relay marks it offline AND when Relay holds it in a
 * grace window with `online: true` and `agents: []`).
 */
export function shouldPreserveDirectAgentsOnRelaySnapshot(
  i: RelaySnapshotEmptyDirectInput,
): { preservePrev: boolean; triggerDirectPoll: boolean } {
  if (i.incomingCount > 0 || !i.survivingLinkKind) {
    return { preservePrev: false, triggerDirectPoll: false };
  }
  const forceLocalCheck = i.survivingLinkKind === "local";
  if (!i.relayHostOnline || forceLocalCheck) {
    return { preservePrev: i.prevCount > 0, triggerDirectPoll: true };
  }
  return { preservePrev: false, triggerDirectPoll: false };
}

export interface LocalDirectRelayFallbackInput {
  preferLoopback: boolean;
  relayUp: boolean;
  relayHostOnline: boolean | undefined;
}

/**
 * When a `127.0.0.1` loopback bootstrap dial fails, only fall back to Relay `direct.offer` if
 * Relay is connected AND believes the local host is online; otherwise preserve the direct loopback
 * error rather than replacing it with Relay's misleading `"这台电脑现在不在线"`.
 */
export function shouldFallbackToRelayOfferOnLocalDialFail(i: LocalDirectRelayFallbackInput): boolean {
  if (!i.preferLoopback) return i.relayUp;
  return i.relayUp && i.relayHostOnline !== false;
}
