import type { RpcMethod } from "@herdr-pocket/protocol";
import type { DirectLinkKind } from "./direct";

/**
 * Handshake timeout (ms) for 127.0.0.1 loopback bootstrap WS dials.
 * Wider than ordinary remote probe caps so real local hostd CPU spikes (2.5–4.7s+ under builds/tests)
 * do not falsely abort loopback setup and fall through to Cloud Relay `direct.offer`.
 */
export const DIAL_LOCAL_BOOTSTRAP_MS = 9_000;

/**
 * Per-RPC timeout (ms) for cold-start and self-heal bootstrap reads (`host.info` / `agents.list` /
 * `spaces.list`) over the 127.0.0.1 loopback link.
 */
export const LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS = 10_000;

/** Fast re-read delay (ms) when `hostd-direct.json` is briefly absent or rotated during a daemon restart. */
export const LOCAL_DIRECT_BOOTSTRAP_RETRY_DELAY_MS = 250;

/** Immediate loopback redial delay (ms) after a `127.0.0.1` direct link drops unexpectedly. */
export const LOCAL_LOOPBACK_REDIAL_DELAY_MS = 300;

/**
 * Strict user-driven terminal keystroke/control RPCs that may evict a `127.0.0.1` loopback socket on
 * consecutive timeouts. Passive read-receipt RPCs such as `agent.seen` are intentionally excluded so
 * background UI acks during local CPU spikes never tear down a healthy loopback link.
 */
export const LOCAL_LOOPBACK_EVICTABLE_INPUT_METHODS: ReadonlySet<RpcMethod> = new Set<RpcMethod>([
  "terminal.input",
  "terminal.resize",
  "terminal.send",
  "terminal.keys",
  "terminal.interrupt",
]);

export function isLocalLoopbackEvictableInputMethod(method: RpcMethod): boolean {
  return LOCAL_LOOPBACK_EVICTABLE_INPUT_METHODS.has(method);
}

/**
 * True when a `DirectLink.openLocal` failure looks like a fast auth/refused/closed error (e.g., `hostd`
 * mid-restart or freshly rotated loopback token in `hostd-direct.json`) rather than a full handshake timeout.
 */
export function isFastRetryableLocalBootstrapError(err: unknown): boolean {
  if (!err || typeof err !== "object") return true;
  const code = (err as { code?: unknown }).code;
  if (code === "timeout" || code === "unsupported") return false;
  const msg = String((err as { message?: unknown }).message ?? "");
  return !/\btimed out\b|超时/i.test(msg);
}

export interface LocalDirectFastRetryOptions<TBoot extends { hostId: string; port: number; token: string }, TLink> {
  to: string;
  readBootstrap: () => Promise<TBoot | null>;
  openLocal: (boot: TBoot) => Promise<TLink>;
  isClosed?: () => boolean;
  retryDelayMs?: number;
  /** Retry once after `retryDelayMs` when `readBootstrap()` initially returns `null` (default `true`; set `false` when Relay is already open so missing bootstrap never adds a 250ms stall). */
  retryOnMissingBootstrap?: boolean;
  sleep?: (ms: number) => Promise<void>;
  onAttemptError?: (err: unknown, attempt: 1 | 2) => void;
}

/**
 * Attempts `127.0.0.1` loopback bootstrap open with one fast (`250ms`) re-read retry when the
 * bootstrap file is briefly `null` (daemon restarting) or `openLocal` fails with auth/refused or
 * observes a rotated port/token in `hostd-direct.json`.
 */
export async function openLocalDirectWithFastRetry<
  TBoot extends { hostId: string; port: number; token: string },
  TLink,
>(
  opts: LocalDirectFastRetryOptions<TBoot, TLink>,
): Promise<{ link: TLink | null; error: unknown; attempts: number }> {
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retryDelayMs = opts.retryDelayMs ?? LOCAL_DIRECT_BOOTSTRAP_RETRY_DELAY_MS;
  let firstErr: unknown = null;
  let attempts = 0;

  const boot1 = await opts.readBootstrap();
  if (boot1 && boot1.hostId === opts.to) {
    attempts = 1;
    try {
      return { link: await opts.openLocal(boot1), error: null, attempts };
    } catch (e1) {
      firstErr = e1;
      opts.onAttemptError?.(e1, 1);
    }
  } else if (opts.retryOnMissingBootstrap === false) {
    return { link: null, error: null, attempts };
  }
  if (opts.isClosed?.()) return { link: null, error: firstErr, attempts };

  await sleepFn(retryDelayMs);
  if (opts.isClosed?.()) return { link: null, error: firstErr, attempts };

  const boot2 = await opts.readBootstrap();
  if (!boot2 || boot2.hostId !== opts.to) {
    return { link: null, error: firstErr, attempts };
  }
  const bootChanged = !boot1 || boot1.hostId !== opts.to || boot2.port !== boot1.port || boot2.token !== boot1.token;
  if (!bootChanged && !isFastRetryableLocalBootstrapError(firstErr)) {
    return { link: null, error: firstErr, attempts };
  }
  attempts += 1;
  try {
    return { link: await opts.openLocal(boot2), error: null, attempts };
  } catch (e2) {
    opts.onAttemptError?.(e2, 2);
    return { link: null, error: e2, attempts };
  }
}

/**
 * Resets stale failure backoff on an unexpected `127.0.0.1` loopback drop so the immediate `300ms`
 * redial is never gated by `Date.now() < t.next` or multi-second retry ladders.
 */
export function prepareLocalLoopbackDirectGoneState(
  t: { next: number; fails: number; stallEvictions: number } | undefined,
  wasExplicitClose = false,
): void {
  if (!t || wasExplicitClose || t.next === Infinity) return;
  t.next = 0;
  t.fails = 0;
  t.stallEvictions = 0;
}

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
  /** True when a valid local bootstrap file existed and the `127.0.0.1` dial itself failed/timed out. */
  localBootstrapDialFailed?: boolean;
}

/**
 * When a `127.0.0.1` loopback bootstrap dial fails, never fall back to Cloud Relay `direct.offer`
 * when Relay is down/offline OR when we already had a valid local bootstrap that timed out under local load
 * (cloud `direct.offer` cannot speed up a busy localhost and would replace the loopback error with misleading offline status).
 */
export function shouldFallbackToRelayOfferOnLocalDialFail(i: LocalDirectRelayFallbackInput): boolean {
  if (!i.preferLoopback) return i.relayUp;
  if (i.localBootstrapDialFailed) return false;
  return i.relayUp && i.relayHostOnline !== false;
}

/**
 * True only when the Relay socket is open AND Relay has not reported this specific host offline
 * (so a healthy P2P/local link is never bypassed onto a dead Relay->host hop).
 */
export function isHostReachableViaRelay(relayWsOpen: boolean, relayHostOnline: boolean | undefined): boolean {
  return relayWsOpen && relayHostOnline !== false;
}
