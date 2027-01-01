/** Public convenience client. The transport router supplies its own non-recursive RPC fallback. */
import type { RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { rpcCall } from "./relay";
import {
  fetchSessionEventsWithFallback, type ExtendedSessionEventsRpcParams, type FetchSessionEventsFastPathOptions,
  type SessionEventsFastPathResponse,
} from "./sessionEventsTransport";
export {
  LOCAL_FAST_PATH_COMMAND, LOCAL_FAST_PATH_DEFAULT_LIMIT, LOCAL_FAST_PATH_DEFAULT_MIN_VISIBLE_TURNS,
  LOCAL_FAST_PATH_DEFAULT_MAX_TEXT, LOCAL_FAST_PATH_DEFAULT_TIMEOUT_MS, LOCAL_FAST_PATH_RPC_TIMEOUT_MS,
  isLocalSessionFastPathEligible, normalizeLocalFastPathEvents,
  type LocalSessionEventsSource, type LocalSessionEventsPageArgs, type LocalSessionEventsPageResult,
  type ExtendedSessionEventsRpcParams, type SessionEventsFastPathResponse, type LocalFastPathInvoker,
  type SessionEventsRpcFallback, type FetchSessionEventsFastPathOptions,
} from "./sessionEventsTransport";

function defaultRpcFallback(
  deviceId: string,
  params: ExtendedSessionEventsRpcParams,
  timeoutMs?: number,
): Promise<RpcResult<"session.events">> {
  return rpcCall(deviceId, "session.events", params as RpcParams<"session.events">, timeoutMs);
}

export async function fetchSessionEventsFastPath(
  opts: FetchSessionEventsFastPathOptions,
): Promise<SessionEventsFastPathResponse> {
  return fetchSessionEventsWithFallback({ ...opts, rpcFallback: opts.rpcFallback ?? defaultRpcFallback });
}
