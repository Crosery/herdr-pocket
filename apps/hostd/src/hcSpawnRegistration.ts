import { parseAgentKey } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hcContract.ts";

/**
 * Grace window (ms) from terminal creation or warm-standby claim during which an `hc` terminal
 * is treated as newly live before Herdr.app's `herdr-app` doc inventory is expected to reflect it.
 */
export const RECENT_HC_LIVE_GRACE_MS = 15_000;

export interface BuildCreatedHcTerminalOptions {
  address: string;
  receiptTerminal?: HcTerminal;
  argv: readonly string[];
  cwd?: string;
  space?: string;
  spaceName?: string;
  tab?: string;
  tabName?: string;
  launcherId?: string;
  createdMs?: number;
}

/**
 * Builds an authoritative in-memory `HcTerminal` immediately upon `newTerminal()` completion so
 * `hostd` registers and publishes the freshly spawned terminal BEFORE `agent.create` returns.
 */
export function buildCreatedHcTerminal(opts: BuildCreatedHcTerminalOptions): HcTerminal {
  const receipt = opts.receiptTerminal && opts.receiptTerminal.address === opts.address
    ? opts.receiptTerminal
    : undefined;
  const labels: Record<string, string> = { ...(receipt?.labels ?? {}) };
  if (labels["pocket.standby"] === "1") delete labels["pocket.standby"];
  if (opts.space && !labels["herdr.space"]) labels["herdr.space"] = opts.space;
  if (opts.tab && !labels["herdr.tab"]) labels["herdr.tab"] = opts.tab;
  if (!labels.where && opts.spaceName) {
    labels.where = opts.tabName ? `${opts.spaceName} / ${opts.tabName}` : opts.spaceName;
  }
  if (opts.launcherId && opts.launcherId !== "shell" && !labels["pocket.launcher"]) {
    labels["pocket.launcher"] = opts.launcherId;
  }
  const argv = receipt?.argv?.length
    ? receipt.argv
    : opts.argv.length > 0
      ? [...opts.argv]
      : undefined;
  return {
    ...(receipt ?? {}),
    address: opts.address,
    state: receipt?.state && receipt.state !== "finished" ? receipt.state : "live",
    ...(argv ? { argv } : {}),
    ...(receipt?.cwd ?? opts.cwd ? { cwd: receipt?.cwd ?? opts.cwd } : {}),
    ...(Object.keys(labels).length > 0 ? { labels } : {}),
    created_ms: typeof receipt?.created_ms === "number" ? receipt.created_ms : (opts.createdMs ?? Date.now()),
  };
}

/**
 * Registers a newly spawned `HcTerminal` into the live map without overwriting newer subscription
 * state if `hc` has already observed it. Also stamps `observedLiveAt` so follow-up reads see it.
 */
export function registerCreatedHcTerminal(
  terminals: Map<string, HcTerminal>,
  observedLiveAt: Map<string, number>,
  term: HcTerminal,
  now = Date.now(),
): boolean {
  const addr = term.address.trim();
  if (!addr) return false;
  if (terminals.has(addr)) {
    if (!observedLiveAt.has(addr)) observedLiveAt.set(addr, now);
    return false;
  }
  terminals.set(addr, { ...term, address: addr });
  observedLiveAt.set(addr, now);
  return true;
}

/**
 * Tracks the wall-clock timestamp when each `hc` terminal first became visible as a live (non-standby)
 * terminal. Warm-standby shells pre-warmed minutes earlier receive `now` on claim, preventing them
 * from being misclassified as old detached ghosts by `created_ms`.
 */
export function recordObservedLiveTerminals(
  prevTerminals: ReadonlyMap<string, HcTerminal>,
  nextTerminals: ReadonlyMap<string, HcTerminal>,
  observedLiveAt: Map<string, number>,
  now = Date.now(),
): void {
  for (const [addr, term] of nextTerminals) {
    if (!prevTerminals.has(addr)) {
      observedLiveAt.set(addr, now);
    } else if (!observedLiveAt.has(addr)) {
      observedLiveAt.set(addr, typeof term.created_ms === "number" ? term.created_ms : now);
    }
  }
  for (const addr of observedLiveAt.keys()) {
    if (!nextTerminals.has(addr)) observedLiveAt.delete(addr);
  }
}

export interface DetachedGhostCheckContext {
  inApp: boolean;
  isChildOfOpen: boolean;
  appSpaceNames: ReadonlySet<string> | null;
  observedLiveAt?: number;
  now: number;
}

/**
 * Returns true when an `hc` terminal is a detached ghost left behind by Herdr.app closing a
 * `keep: true` tab (clearing `herdr.space`/`herdr.tab` while retaining `herdr.seen` or stale `where`).
 * Freshly created terminals AND newly claimed warm-standby shells are never misclassified as ghosts.
 */
export function isDetachedGhostHcTerminal(t: HcTerminal, ctx: DetachedGhostCheckContext): boolean {
  if (ctx.inApp || ctx.isChildOfOpen) return false;
  const createdMs = typeof t.created_ms === "number" && Number.isFinite(t.created_ms) ? t.created_ms : 0;
  const liveAtMs = typeof ctx.observedLiveAt === "number" && Number.isFinite(ctx.observedLiveAt) ? ctx.observedLiveAt : 0;
  const effectiveLiveMs = Math.max(createdMs, liveAtMs);
  if (effectiveLiveMs > 0 && ctx.now - effectiveLiveMs < RECENT_HC_LIVE_GRACE_MS) return false;
  if (t.labels?.["herdr.space"] || t.labels?.["herdr.tab"]) return false;
  const whereSpace = t.labels?.where?.split(" / ")[0]?.trim();
  const claimsAppSpace = Boolean(whereSpace && ctx.appSpaceNames?.has(whereSpace));
  return t.labels?.["herdr.seen"] !== undefined || claimsAppSpace;
}

/**
 * Single-flight async refresher with one coalesced trailing pass: when rapid concurrent
 * `agent.create` calls arrive while an earlier `hc.list()` pass is already in flight, a trailing
 * refresh is guaranteed to run after the active pass finishes so late-spawned terminals are never missed.
 */
export function createTrailingRefresher(runPass: () => Promise<void>): {
  trigger: () => Promise<void>;
  isInFlight: () => boolean;
} {
  let inFlight: Promise<void> | null = null;
  let trailing: Promise<void> | null = null;
  let queued = false;

  const trigger = (): Promise<void> => {
    if (inFlight) {
      queued = true;
      if (!trailing) {
        const waitFor = inFlight;
        const nextPass = waitFor
          .catch(() => {})
          .then(() => {
            if (trailing === nextPass) trailing = null;
            if (!queued) return;
            queued = false;
            return trigger();
          });
        trailing = nextPass;
      }
      return trailing;
    }
    let active: Promise<void> | null = null;
    active = (async () => {
      try {
        await runPass();
      } catch {
        // Callers observe completion; transient refresh failures stay non-fatal.
      } finally {
        if (inFlight === active) inFlight = null;
      }
    })();
    inFlight = active;
    return active;
  };

  return {
    trigger,
    isInFlight: () => inFlight !== null,
  };
}

/** True when a `resolve()` miss on `agent` could be a freshly spawned local `hc` terminal worth one `hc.list()` refresh. */
export function shouldRefreshHcOnResolveMiss(
  agent: unknown,
  deviceId: string,
  sources: readonly string[],
): boolean {
  if (!sources.includes("hc") || typeof agent !== "string") return false;
  const trimmed = agent.trim();
  if (!trimmed) return false;
  const parsed = parseAgentKey(trimmed);
  if (parsed) return parsed.deviceId === deviceId && parsed.source === "hc";
  return !trimmed.includes("/");
}
