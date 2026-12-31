import { isAgentStartingOrSyncing } from "./optimisticAgents";

/**
 * Maximum concurrent in-flight terminal spawns from rapid `Cmd+T` / `+` / `Cmd+D` bursts:
 * comfortable for 5+ rapid sequential creations while still preventing runaway fork storms.
 */
export const MAX_RAPID_INFLIGHT_SPAWNS = 8;

/**
 * Bounded fast-retry delays (ms) when a `terminal` stream open returns `not_found` for an agent
 * that is still in an active optimistic `awaiting_sync` state (covers transient `localTermCreateShell`
 * or older-`hostd` snapshot lag without retrying genuinely exited terminals).
 */
export const TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS = [150, 300, 600, 1_200, 2_000] as const;

/** True when `agentKey` is a client-side in-flight spawn placeholder (`${hostId}/pending:...`). */
export function isPendingAgentKeyFormat(agentKey: string | null | undefined): boolean {
  return typeof agentKey === "string" && agentKey.includes("/pending:");
}

/**
 * True when a `terminal` stream `not_found` open failure should fast-retry because `agentKey`
 * was just spawned locally and is still awaiting its first authoritative `hostd` snapshot.
 */
export function shouldScheduleTerminalSpawnStreamRetry(
  agentKey: string | null | undefined,
  attempt: number,
  now = Date.now(),
): boolean {
  if (!agentKey || isPendingAgentKeyFormat(agentKey)) return false;
  if (!isAgentStartingOrSyncing(agentKey, now)) return false;
  return attempt >= 0 && attempt < TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS.length;
}

/** Computes the bounded retry delay (ms) for a transient spawn-sync `terminal` stream `not_found`. */
export function computeTerminalSpawnStreamRetryDelayMs(attempt: number): number {
  const idx = Math.max(
    0,
    Math.min(TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS.length - 1, Math.floor(attempt)),
  );
  return TERMINAL_SPAWN_STREAM_RETRY_DELAYS_MS[idx]!;
}

export type MissingAgentPresentationKind = "spawning" | "connecting" | "host_offline" | "exited";

export interface MissingAgentPresentation {
  kind: MissingAgentPresentationKind;
  shortLabel: string;
  headerLabel: string;
  emptyBody: string;
}

/**
 * Single-source-of-truth UI presentation whenever an open agent tab/pane does not currently
 * have a matching live `Agent` record in `liveStore`. Distinguishes active spawn/sync from
 * initial server sync, host offline, and confirmed exit so freshly created tabs never flash
 * "已结束的 Agent" / "这个 Agent 已经结束".
 */
export function resolveMissingAgentPresentation(opts: {
  agentKey?: string | null;
  waitingInitialSync?: boolean;
  hostOffline?: boolean;
  now?: number;
}): MissingAgentPresentation {
  if (isAgentStartingOrSyncing(opts.agentKey, opts.now) || isPendingAgentKeyFormat(opts.agentKey)) {
    return {
      kind: "spawning",
      shortLabel: "正在创建…",
      headerLabel: "正在创建终端…",
      emptyBody: "正在创建并同步新会话，请稍候…",
    };
  }
  if (opts.waitingInitialSync) {
    return {
      kind: "connecting",
      shortLabel: "正在连接…",
      headerLabel: "正在连接服务器…",
      emptyBody: "正在连接服务器并同步 Agent 列表…",
    };
  }
  if (opts.hostOffline) {
    return {
      kind: "host_offline",
      shortLabel: "已结束的 Agent",
      headerLabel: "这台电脑暂时离线了",
      emptyBody: "这台电脑暂时离线了。",
    };
  }
  return {
    kind: "exited",
    shortLabel: "已结束的 Agent",
    headerLabel: "这个 Agent 已经结束了",
    emptyBody: "这个 Agent 已经结束，或者它的电脑离线了。",
  };
}
