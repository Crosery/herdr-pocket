import { DirectDialPool, transportTraffic } from "./transportTraffic";
import { runDeliverySignOutCleanups } from "./agentDeliveryGuard";
import { clearAssistantAttachmentBlobCache } from "./assistantAttachmentCache";
import { buildFullFileReadViewerScope, clearFullFileReadCache, setFullFileReadViewerScope } from "./fullFileReadCache";
import { clearAssistantStateEtagCache } from "./assistantStateCache";
import { reconcileHostSpacesWithOptimistic } from "./optimisticSpaceState";
import { routeSessionEventsRpc } from "./sessionEventsRouter";
import { adjustInFlightRpcCount } from "./freezeWatchdogClient";
import {
  DIRECT_UDP_PUNCH_RPC_TIMEOUT_MS, PROTOCOL_VERSION, decodeBinaryPortalBatch, decodeBinaryPortalStreamFrame, decodePortalVideoFrame,
  isPortalBatchPacket, isPortalVideoPacket, isProxyHairpinEvictReason, normalizeStunUrlList,
  portalCodecToMime, portalFrameAckBudgetMs, resolveReadRpcWebRtcTimeoutMs, sanitizeUserLifecycleState, withDirectDialSlot,
  type Agent, type ClientFrame, type Device, type DeviceKind, type DirectOffer, type DirectUdpPunchParams, type DirectUdpPunchResult,
  type JoinClaim, type JoinRequest, type JoinTicket, type PairCode, type PairRequest, type PairResponse,
  type RpcError, type RpcMethod, type RpcParams, type RpcResult, type ServerFrame, type StreamKind,
  type SyncedUiStatePatchV1, type SyncedUiStateV1, type TutorialStatus, type UserLifecycleState,
  type ViewerActivityFrame, type WebRtcAnswerResult, type WebRtcOfferParams,
} from "@herdr-pocket/protocol";
import {
  DIRECT_RPC_TIMER_GAP_MS,
  WEBRTC_FILE_TRANSFER_METHODS,
  WEBRTC_LONG_SERVER_METHODS,
  WEBRTC_SIGNAL_TIMEOUT_MS,
  DIRECT_RPC_WAKE_GRACE_MS,
  DirectError,
  DirectLink,
  chooseRpcRoute,
  directFailureLogLevel,
  directRpcTimeoutVerdict,
  isHttpsOrigin,
  isSafeToRetryOnRelay,
  resolveDirectCallTimeoutMs,
  shouldFailoverDirectErrorToRelay,
  shouldPreserveVerifiedDirectOnRelayHostOffline,
} from "./direct";
import { computeNativeUdpTransientStallBackoffMs, desktopRouteMemory, isWanUdpDirectLinkKind, resolveDirectHttpEndpoint, shouldResetDirectBackoffOnWake, shouldResetNativeUdpBackoffOnRecovery, shouldSuppressNativeUdpForStall, shouldSuppressWebRtcForHairpin } from "./directNativeP2p";
import { DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS, DIRECT_MULTI_HOST_CONCURRENCY, SilentDirectUpgradeController, computeSmartDirectRetryBackoffMs, offerHasOverlayMeshEndpoint, prioritizeMultiHostDialOrder, shouldNudgeDirectForRemoteRpc } from "./netbirdP2pEngine";
import { DirectFastReprobeRegistry } from "./routeMemory";
import {
  MAX_SEEN_NOTICE_IDS, OPTIONAL_PROBE_RPC_METHODS, buildCursorDeltaParams, buildSyncWsConnectPlan,
  computeFastSessionBindRetryDelayMs, executeSessionStreamCatchup,
  isCacheableUnsupportedProbeMethod, loadPersistedSeenNotices,
  resolveAsyncWsConnectPlan, savePersistedSeenNotices,
  shouldPreserveLocalDirectOnRemoteAuthFailure, shouldScheduleDesktopFastBindRetry, wsUrlFor,
  type RelayWsConnectPlan,
} from "./sessionSyncRouting";
import { formatOptionalMs } from "./globalErrorDedup";
import { openPlannedWebSocket, parseUnseenRelayNotice, probeRelayWsAuthFallback } from "./relayWsAuth";
export {
  OPTIONAL_PROBE_RPC_METHODS, buildSyncWsConnectPlan, isCacheableUnsupportedProbeMethod,
  resolveAsyncWsConnectPlan, shouldPreserveLocalDirectOnRemoteAuthFailure, wsUrlFor,
};
import {
  DIRECT_STALL_BACKOFF_MAX_MS, PORTAL_DIRECT_REPROBE_COOLDOWN_MS, RELAY_FAILOVER_LONG_RPC_MIN_TIMEOUT_MS,
  RELAY_FAILOVER_MIN_TIMEOUT_MS, REMOTE_DIRECT_BACKOFF_STEPS_MS, SESSION_STREAM_CATCHUP_LIMIT,
  SESSION_STREAM_CATCHUP_WAKE_MIN_GAP_MS, WEBRTC_STALL_BACKOFF_STEPS_MS,
  DirectRelayPreferenceTracker, SessionStreamCursorTracker,
  computeRelayFailoverTimeoutMs as computeRelayFailoverTimeoutWithLongCheck,
  computeWebRtcStallEvictionBackoffMs, directRetryBackoffMs, extractSessionResyncParams,
  isDirectRttWorseThanRelay, isWanP2pDirectLink, remoteDirectRetryBackoffMs,
  resolveSessionControlDirectTimeoutMs, shouldNudgeDirectForPortal, shouldTriggerInstantSessionFailoverOnTimeout,
  webrtcStallBackoffMs, type PortalDirectNudgeInput, type SessionCatchupPage, type WebRtcStallEvictionBackoffInput,
} from "./directRouting";
export {
  DIRECT_STALL_BACKOFF_MAX_MS, PORTAL_DIRECT_REPROBE_COOLDOWN_MS, RELAY_FAILOVER_LONG_RPC_MIN_TIMEOUT_MS,
  RELAY_FAILOVER_MIN_TIMEOUT_MS, REMOTE_DIRECT_BACKOFF_STEPS_MS, WEBRTC_STALL_BACKOFF_STEPS_MS,
  computeWebRtcStallEvictionBackoffMs, directRetryBackoffMs, remoteDirectRetryBackoffMs,
  shouldNudgeDirectForPortal, webrtcStallBackoffMs, type PortalDirectNudgeInput, type WebRtcStallEvictionBackoffInput,
};
import { createIdentityProof } from "./h5Identity";
import { canFailoverDirectToRelayNow, computeLocalDirectWaitCapMs } from "./olderHistoryResilience";
import {
  LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS, LOCAL_LOOPBACK_REDIAL_DELAY_MS, isHostReachableViaRelay, openLocalDirectWithFastRetry,
  prepareLocalLoopbackDirectGoneState, shouldAcceptDirectAgentsPollResult, shouldBootstrapLocalDirectOnOpen,
  shouldFallbackToRelayOfferOnLocalDialFail, shouldPollHostAgentsOverDirect, shouldPreserveDirectAgentsOnRelaySnapshot,
  shouldVerifyDirectBeforeEmptyRelayAgents,
} from "./localDirectSync";
import { localHostIdStore, refreshLocalHostIdFast } from "./fonts";
import { mergeOptimisticAgents } from "./optimisticAgents";
import { computeTerminalSpawnStreamRetryDelayMs, shouldScheduleTerminalSpawnStreamRetry } from "./spawnLifecycle";
import { applyRemoteUiState, hydrateServerUiStateFallback, resetUiStateSyncSession, setUiStateSyncTransport } from "./uiStateSync";
import { liveStore, mergeTutorialStatus, normalizeTutorialStatus, settingsStore, updateSettings } from "./store";
import {
  appVersion,
  clearSession,
  defaultDeviceName,
  detectPlatform,
  getLocalPairCode,
  relayHttpRequestNative,
  saveSession,
  type LocalPairError,
  type NativeRelayHttpRequest,
  type NativeRelayHttpResponse,
} from "./bridge";
import {
  getCachedSoundCatalog,
  logNotifySound,
  notifyWithSelectedSound,
  resolveSoundIdForCategory,
} from "./alertSound";
import {
  adjudicateRelayNotice,
  clearSoundEventGateScope,
  finalizeSoundEventPlayed,
  normalizeSoundGateScope,
  releaseSoundEventReservation,
  resolveCurrentSoundGateScope,
  type NoticeCompletionMember,
  type SoundGateNoticeLike,
} from "./soundEventGate";
export type { NoticeCompletionMember };
import { isMockServer, mockApi } from "./mock";
import { relayLifecycle, resetLocalHostCoUpgradeDedup } from "./relayLifecycle";
import { attachTaskBoardTransport } from "./taskBoardTransport";
import { notifyBotRoomChanged } from "./botRoomLiveSync";
import { logger, registerWebLogUploader } from "./log";
import { clientConfigStore } from "./config";
import { createReadCoalescer } from "./rpcCoalesce";
import { native, onNativeEvent } from "./native";
import { isWindowEffectivelyHidden } from "./energyClock";
import { recordClientRpcSample } from "./perfTelemetry";
import { notifyReleaseAvailable } from "./updates";

export type RelayNoticePayload = SoundGateNoticeLike;

/**
 * Routes a relay `/v1/notify` notice through the unified single sound event gate so exact
 * identities (`targetIdentity`), completion durations, subagent/focus suppressions, and
 * aggregated `completionMembers` are adjudicated once across Relay and local attention paths.
 */
export async function dispatchRelayNoticeNotification(
  notice: RelayNoticePayload,
  opts?: { windowFocused?: boolean; now?: number; scope?: string },
): Promise<boolean> {
  const curSettings = settingsStore.get();
  const winActive =
    typeof opts?.windowFocused === "boolean"
      ? opts.windowFocused
      : typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        document.hasFocus();
  const verdict = adjudicateRelayNotice(notice, {
    settings: curSettings,
    windowFocused: winActive,
    now: opts?.now,
    scope: opts?.scope,
  });
  const soundId = resolveSoundIdForCategory(verdict.soundCategory, getCachedSoundCatalog(), curSettings);

  if (!verdict.allowed) {
    logNotifySound({
      source: "relay",
      category: verdict.soundCategory,
      soundId,
      suppressedReason: verdict.suppressedReason ?? "deduped",
      elapsedMs: verdict.elapsedMs,
      agentKey: notice.agent,
    });
    return false;
  }

  try {
    await notifyWithSelectedSound(notice.title, notice.body, {
      category: verdict.soundCategory,
      playSound: curSettings.alertSound,
      forceForeground: !curSettings.notifySuppressWhenFocused,
      dedupKey: `relay:${resolveCurrentSoundGateScope(opts?.scope)}:${notice.id}`,
      source: "relay",
      windowFocused: winActive,
      urgent: verdict.isUrgent,
      elapsedMs: verdict.elapsedMs,
      agentKey: verdict.primaryAgent ?? notice.agent,
      targetIdentity: verdict.targetIdentity,
      eventReservation: verdict.reservation,
      verifiedEligible: verdict.verifiedEligible,
      scope: opts?.scope,
      now: opts?.now,
    });
    finalizeSoundEventPlayed(verdict.reservation);
    return true;
  } catch (err) {
    releaseSoundEventReservation(verdict.reservation);
    throw err;
  }
}

function shallowEqualInteraction(a: Agent["interaction"], b: Agent["interaction"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.kind !== b.kind ||
    a.prompt !== b.prompt ||
    a.multiSelect !== b.multiSelect ||
    a.source !== b.source
  ) {
    return false;
  }
  const ac = a.choices;
  const bc = b.choices;
  if (ac === bc) return true;
  if (!ac || !bc || ac.length !== bc.length) return false;
  for (let i = 0; i < ac.length; i += 1) {
    const x = ac[i]!;
    const y = bc[i]!;
    if (
      x.key !== y.key ||
      x.label !== y.label ||
      x.selected !== y.selected ||
      x.checked !== y.checked
    ) {
      return false;
    }
  }
  return true;
}

export function shallowEqualAgent(a: Agent, b: Agent): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.deviceId !== b.deviceId ||
    a.localId !== b.localId ||
    a.status !== b.status ||
    a.statusKind !== b.statusKind ||
    a.statusSince !== b.statusSince ||
    a.statusNote !== b.statusNote ||
    a.subscreen !== b.subscreen ||
    a.errored !== b.errored ||
    a.turn !== b.turn ||
    a.title !== b.title ||
    a.name !== b.name ||
    a.preview !== b.preview ||
    a.where !== b.where ||
    a.spaceId !== b.spaceId ||
    a.spaceName !== b.spaceName ||
    a.tabId !== b.tabId ||
    a.cwd !== b.cwd ||
    a.model !== b.model ||
    a.thinkingLevel !== b.thinkingLevel ||
    a.costUsd !== b.costUsd ||
    a.contextTokens !== b.contextTokens ||
    a.contextLimit !== b.contextLimit ||
    a.cacheHitPct !== b.cacheHitPct ||
    a.subagents !== b.subagents ||
    a.subagentsWorking !== b.subagentsWorking || a.swarmWorkers !== b.swarmWorkers || a.swarmWorkersWorking !== b.swarmWorkersWorking ||
    a.queued !== b.queued ||
    a.queuedText !== b.queuedText ||
    a.queuedSince !== b.queuedSince ||
    a.sessionKey !== b.sessionKey ||
    a.sessionClearedAt !== b.sessionClearedAt ||
    a.harness !== b.harness ||
    a.isShell !== b.isShell ||
    a.exitedToShell !== b.exitedToShell ||
    a.programPid !== b.programPid ||
    a.runtimeRevision !== b.runtimeRevision ||
    a.updatedAt !== b.updatedAt
  ) {
    return false;
  }
  if (a.runtime !== b.runtime) {
    if (!a.runtime || !b.runtime) return false;
    const at = a.runtime.todoList;
    const bt = b.runtime.todoList;
    if (
      a.runtime.processes.length !== b.runtime.processes.length ||
      at?.updatedAt !== bt?.updatedAt ||
      at?.summary.total !== bt?.summary.total ||
      at?.summary.completed !== bt?.summary.completed ||
      at?.summary.inProgress !== bt?.summary.inProgress ||
      at?.summary.pending !== bt?.summary.pending ||
      (at?.items.length ?? 0) !== (bt?.items.length ?? 0)
    ) {
      return false;
    }
    if (at && bt && at !== bt) {
      for (let i = 0; i < at.items.length; i += 1) {
        const ai = at.items[i]!;
        const bi = bt.items[i]!;
        if (ai.id !== bi.id || ai.status !== bi.status || ai.content !== bi.content || ai.activeForm !== bi.activeForm) {
          return false;
        }
      }
    }
    for (let i = 0; i < a.runtime.processes.length; i += 1) {
      const x = a.runtime.processes[i]!;
      const y = b.runtime.processes[i]!;
      if (x.pid !== y.pid || x.state !== y.state || x.cpuPct !== y.cpuPct || x.rssKb !== y.rssKb) {
        return false;
      }
    }
  }
  if (!shallowEqualInteraction(a.interaction, b.interaction)) {
    return false;
  }
  const aq = a.queuedItems;
  const bq = b.queuedItems;
  if (aq !== bq) {
    if (!aq || !bq || aq.length !== bq.length) return false;
    for (let i = 0; i < aq.length; i += 1) {
      if (aq[i] !== bq[i]) return false;
    }
  }
  const ap = a.listeningPorts;
  const bp = b.listeningPorts;
  if (ap === bp) return true;
  if (!ap || !bp || ap.length !== bp.length) return false;
  for (let i = 0; i < ap.length; i += 1) {
    const x = ap[i]!;
    const y = bp[i]!;
    if (x.port !== y.port || x.pid !== y.pid || x.protocol !== y.protocol || x.title !== y.title || x.url !== y.url) {
      return false;
    }
  }
  return true;
}

function reconcileAgentList(prevList: Agent[] | undefined, nextList: Agent[]): Agent[] {
  if (!prevList || prevList.length === 0) return nextList;
  const prevByKey = new Map(prevList.map((a) => [a.key, a] as const));
  let allSame = prevList.length === nextList.length;
  const out = nextList.map((nextItem, i) => {
    const prevItem = prevByKey.get(nextItem.key);
    if (prevItem && shallowEqualAgent(prevItem, nextItem)) {
      if (allSame && prevList[i] !== prevItem) allSame = false;
      return prevItem;
    }
    allSame = false;
    return nextItem;
  });
  return allSame ? prevList : out;
}

/**
 * Stable space/tab topology signature for a host's agents.
 * Ignores status/cost/context/turn churn so `spaces.list` refreshes only when space/tab/cwd topology changes.
 */
export function agentSpaceTopologySig(agents: readonly Pick<Agent, "key" | "where" | "cwd">[]): string {
  return agents.map((a) => `${a.key}\0${a.where ?? ""}\0${a.cwd ?? ""}`).join("\n");
}

/**
 * The agents in an `agents.list` result read straight from host `deviceId` over a direct link, owned
 * the way the relay owns the ones it forwards (`deviceId` and `key` from the link, not from the host).
 * Null when the result has no agent list.
 */
export function agentsFromDirectList(deviceId: string, result: unknown): Agent[] | null {
  const list = (result as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(list)) return null;
  return (list as Agent[])
    .filter((a) => a && typeof a.localId === "string" && typeof a.source === "string")
    .map((a) => ({ ...a, deviceId, key: `${deviceId}/${a.source}:${a.localId}` }));
}

/**
 * Whether an incoming stream frame counts as actual delivered content for `rehome()` history suppression.
 * For `terminal` streams, control/meta frames (`stale`, `alive`, `portal_event`, `queue`, etc.) must not
 * mark the stream populated before real screen output arrives.
 */
export function countsAsDeliveredStreamEvent(stream: StreamKind, event: unknown): boolean {
  if (stream !== "terminal") return true;
  if (!event || typeof event !== "object") return false;
  const kind = (event as { kind?: unknown }).kind;
  return kind === "terminal_data" || kind === "terminal" || kind === "terminal_rows";
}

export class RelayError extends Error {
  code: RpcError["code"];
  /** Explicit HTTP status when the server answered over REST (undefined for transport/WS errors). */
  httpStatus?: number;
  /** True when the request may already have reached the host (e.g. reliable transport timeout). */
  uncertain?: boolean;
  /** True when the timeout timer fired late due to OS App Nap / hidden-window timer throttling. */
  timerThrottled?: boolean;
  constructor(
    code: RpcError["code"],
    message: string,
    uncertain?: boolean,
    timerThrottled?: boolean,
    httpStatus?: number,
  ) {
    super(message);
    this.code = code;
    this.uncertain = uncertain;
    if (timerThrottled) this.timerThrottled = true;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

export function normalizeServer(input: string): string {
  const s = input.trim().replace(/\/+$/, "");
  if (isMockServer(s)) return s;
  if (!s) return "";
  return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}

/** Returns true when a `fetch()` error is a transport/ATS failure eligible for native Rust HTTP fallback (never explicit 4xx HTTP errors). */
export function shouldUseNativeRelayHttpFallback(err: unknown): boolean {
  if (!err || err instanceof RelayError) return false;
  const rec = err as { name?: unknown; status?: unknown; httpStatus?: unknown };
  if (rec.name === "AbortError") return false;
  const httpStatus = typeof rec.httpStatus === "number" ? rec.httpStatus : typeof rec.status === "number" ? rec.status : 0;
  return !(httpStatus >= 400 && httpStatus < 500);
}

function isTrialIsolatedRuntime(): boolean {
  return typeof __POCKET_TRIAL_ISOLATED__ !== "undefined" && __POCKET_TRIAL_ISOLATED__;
}

function isTrialAllowedServer(server: string): boolean {
  const s = normalizeServer(server);
  return isMockServer(s) || /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(s);
}

export async function restRequest<T>(
  server: string,
  path: string,
  init: RequestInit & {
    token?: string;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    nativeRequestImpl?: (req: NativeRelayHttpRequest) => Promise<NativeRelayHttpResponse | null>;
    onResponseHeaders?: (headers: Headers) => void;
  } = {},
): Promise<T> {
  if (isTrialIsolatedRuntime() && !isTrialAllowedServer(server)) {
    throw new RelayError("forbidden", "本地隔离试用包仅允许连接本机 127.0.0.1 隔离中继或演示模式，不能连接线上环境");
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const timeoutMs = init.timeoutMs ?? 12_000;
  const fetchFn = init.fetchImpl ?? fetch;
  const nativeFn = init.nativeRequestImpl ?? relayHttpRequestNative;
  const abort = new AbortController();
  const callerSignal = init.signal;
  const onCallerAbort = () => abort.abort();
  if (callerSignal?.aborted) abort.abort();
  else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  let status = 0;
  let body: ({ error?: RpcError } & T) | null = null;
  let resOk = false;
  let gotHttpResponse = false;
  try {
    const res = await fetchFn(`${server}${path}`, { credentials: "same-origin", ...init, signal: abort.signal, headers: { ...headers, ...(init.headers as Record<string, string> | undefined) } });
    gotHttpResponse = true; status = res.status; resOk = res.ok; if (res.headers) init.onResponseHeaders?.(res.headers);
    body = (await res.json().catch(() => ({}))) as { error?: RpcError } & T;
  } catch (err) {
    if (callerSignal?.aborted) throw err;
    if (!gotHttpResponse && shouldUseNativeRelayHttpFallback(err)) {
      let nativeRes: NativeRelayHttpResponse | null = null;
      try {
        nativeRes = await nativeFn({ server, path, method: init.method ?? "GET", token: init.token, body: typeof init.body === "string" ? init.body : undefined, timeoutMs });
      } catch (nativeErr) {
        logger.warn("relay", `${init.method ?? "GET"} ${path} failed (webview: ${String(err)}; native: ${String(nativeErr)})`);
        throw new RelayError("offline", `连不上 ${server.replace(/^https?:\/\//i, "")}：检查地址是否写对、服务器是否在运行；公司网络可能需要代理`);
      }
      if (callerSignal?.aborted) throw err;
      if (nativeRes) {
        status = nativeRes.status; resOk = status >= 200 && status < 300;
        try { body = (nativeRes.bodyText ? JSON.parse(nativeRes.bodyText) : {}) as { error?: RpcError } & T; } catch { body = {} as { error?: RpcError } & T; }
        if (resOk) logger.info("relay", `${init.method ?? "GET"} ${path} recovered via native HTTP fallback (HTTP ${status})`);
      } else {
        logger.warn("relay", `${init.method ?? "GET"} ${path} failed: ${String(err)}`);
        throw new RelayError("offline", `连不上 ${server.replace(/^https?:\/\//i, "")}：检查地址是否写对、服务器是否在运行；公司网络可能需要代理`);
      }
    } else if (!gotHttpResponse) {
      logger.warn("relay", `${init.method ?? "GET"} ${path} failed: ${(err as Error)?.name === "AbortError" ? "timeout" : String(err)}`);
      throw new RelayError("offline", `连不上 ${server.replace(/^https?:\/\//i, "")}：检查地址是否写对、服务器是否在运行；公司网络可能需要代理`);
    }
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
  const safeBody = (body ?? {}) as { error?: RpcError } & T;
  if (!resOk) {
    const err = safeBody.error;
    logger.warn("relay", `${init.method ?? "GET"} ${path} -> HTTP ${status} ${err?.code ?? ""} ${err?.message ?? ""}`);
    const fallbackCode: RpcError["code"] = status === 401 ? "unauthorized" : status === 404 ? "not_found" : status === 400 ? "bad_request" : "internal";
    throw new RelayError(err?.code ?? fallbackCode, err?.message ?? `HTTP ${status}`, undefined, undefined, status || undefined);
  }
  return safeBody;
}

/** How a pair code reached this app; only the relay's log sees it (PairRequest.via). */
export type PairVia = "local-login" | "link" | "typed" | "qr";

export async function pairDevice(
  server: string,
  code: string,
  name: string,
  platform: string,
  previousToken?: string,
  via: PairVia = "typed",
): Promise<PairResponse> {
  if (isMockServer(server)) return mockApi.pair(code, name, platform);
  const identity = await createIdentityProof();
  const req: PairRequest = {
    code: code.trim().toUpperCase(),
    name,
    kind: "viewer",
    platform,
    via,
    ...(identity ? { identity } : {}),
  };
  return restRequest<PairResponse>(server, "/v1/pair", {
    method: "POST",
    token: previousToken,
    body: JSON.stringify(req),
  });
}

type LinkState = ReturnType<typeof liveStore.get>["link"];

/** Every change of the link state goes through here, so each transition is logged exactly once. */
function setLink(next: LinkState, detail?: string): void {
  const prev = liveStore.get().link;
  if (prev === next) return;
  liveStore.set({ link: next });
  const line = `link ${prev} -> ${next}${detail ? ` (${detail})` : ""}`;
  if (next === "online" || next === "connecting" || next === "idle") logger.info("link", line);
  else logger.warn("link", line);
}

export async function createPairCode(server: string, token: string, kind?: DeviceKind): Promise<PairCode> {
  if (isMockServer(server)) return mockApi.createPairCode(kind);
  return restRequest<PairCode>(server, "/v1/pair/codes", {
    method: "POST",
    token,
    body: JSON.stringify(kind ? { kind } : {}),
  });
}

export async function getJoinRequest(server: string, token: string, id: string): Promise<JoinRequest> {
  return restRequest<JoinRequest>(server, `/v1/join/${encodeURIComponent(id)}`, { token });
}

export async function answerJoinRequest(server: string, token: string, id: string, allow: boolean): Promise<Device | null> {
  const res = await restRequest<{ device?: Device }>(server, `/v1/join/${encodeURIComponent(id)}/${allow ? "approve" : "deny"}`, {
    method: "POST",
    token,
  });
  return res.device ?? null;
}

export async function revokeDevice(server: string, token: string, id: string): Promise<void> {
  if (isMockServer(server)) return;
  await restRequest(server, `/v1/devices/${encodeURIComponent(id)}`, { method: "DELETE", token });
}

export async function tokenStillValid(server: string, token: string): Promise<boolean> {
  try {
    await restRequest(server, "/v1/devices", { token });
    return true;
  } catch (e) {
    return !(e instanceof RelayError && e.code === "unauthorized");
  }
}

/** Ping cadence; the relay answers each ping with a pong. */
const HEARTBEAT_MS = 20_000;
/** Watchdog cadence (also how soon a hung connect or a dead socket is noticed). */
const TICK_MS = 5_000;
/** While the relay is away, how often hosts still on a direct link are asked for their agents. */
const DIRECT_AGENTS_POLL_MS = 2_000;
/** How long one such `agents.list` read may take before the next poll tries again. */
const DIRECT_AGENTS_TIMEOUT_MS = 8_000;
/** An open socket with no frame and no pong for this long is dead. */
const SILENT_DEAD_MS = 2 * HEARTBEAT_MS;
/** A watchdog tick this late means timers were throttled or the page was frozen, not that the link died. */
const TIMER_GAP_MS = 3 * TICK_MS;
const PONG_TIMEOUT_MS = 8_000;
/**
 * After window focus / app wake / a timer gap, a full ping-pong round trip gets this long. macOS App Nap
 * and WKWebView timer throttling delay both the send and the pong handler, so 4 s gave false disconnects.
 */
const WAKE_PONG_TIMEOUT_MS = 6_000;
const CONNECT_TIMEOUT_MS = 20_000;
const MAX_BACKOFF_MS = 15_000;
const SOFT_WAKE_DEBOUNCE_MS = 1_500;
const MIN_FORCE_DIRECT_COOLDOWN_MS = 15_000;

/** Native "app://wake" (src-tauri/src/mainwin.rs): window focus/show, Dock reopen, network change. */
const WAKE_EVENT = "app://wake";
interface AppWake {
  reason?: string;
  /** Only with reason "network"; null when the system could not tell. */
  online?: boolean | null;
}

/** Runs a callback that belongs to someone else; its exception must not stop the reconnect logic. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    logger.warn("relay", `listener failed: ${String(err)}`);
  }
}

type StreamCb = (ev: any) => void;
interface PendingRpc {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>; method?: string;
}
interface Sub {
  id: string;
  to: string;
  stream: StreamKind;
  params: unknown;
  onEvent: StreamCb;
  onState?: StreamCb;
  via?: DirectLink;
  delivered?: number;
  /** True after offline/error/seq-gap so the next subscribe requests full history instead of history: 0. */
  needsFullResync?: boolean;
  /** Last observed `terminal_data` sequence number for gap detection. */
  lastTermSeq?: number;
  /** Relay `wsGen` on which a `stream_subscribe` is already in flight awaiting `stream_open` (prevents welcome+snapshot duplicate unsub+sub). */
  openRequestedWsGen?: number;
  bindRetryAttempt?: number;
  bindRetryTimer?: ReturnType<typeof setTimeout>;
}

interface DirectTryState {
  busy: boolean;
  next: number;
  fails: number;
  stallEvictions: number;
  lastFailAt: number;
  lastStallEvictAt: number;
  lastPortalNudgeAt: number;
  hairpinBlockedUntil?: number;
  nativeUdpBlockedUntil?: number; nativeUdpStallEvictions?: number; hasNetBirdCandidate?: boolean; lastError: string | null;
}

const WEBRTC_STALL_RESET_AFTER_CONNECTED_MS = 10 * 60_000;

/**
 * Computes the Relay failover timeout budget after a direct RPC fails, ensuring remote Relay calls
 * are never starved to a 3-second deadline after a 15-second direct timeout.
 */
export function computeRelayFailoverTimeoutMs(opts: {
  method: RpcMethod;
  requestedTimeoutMs: number;
  directElapsedMs: number;
  timerThrottled: boolean;
}): number {
  return computeRelayFailoverTimeoutWithLongCheck(opts, (m) => WEBRTC_LONG_SERVER_METHODS.has(m), DIRECT_RPC_WAKE_GRACE_MS);
}

export interface PongDeadlineInput {
  /** When the ping went out. */
  sentAt: number;
  /** Last time any frame arrived on the socket. */
  lastSeen: number;
  /** When the deadline timer actually ran, and when it was supposed to. */
  firedAt: number;
  dueAt: number;
}

/**
 * What a missed-pong deadline means:
 * - `alive`: a frame arrived after the ping, so the socket works (the pong may just be queued);
 * - `recheck`: the timer itself ran far too late (App Nap / frozen page), so silence proves nothing yet;
 *   send a fresh ping with a fresh wake grace instead of dropping a possibly healthy socket;
 * - `reconnect`: a real timeout.
 */
export function pongDeadlineVerdict(i: PongDeadlineInput): "alive" | "recheck" | "reconnect" {
  if (i.lastSeen >= i.sentAt) return "alive";
  if (i.firedAt - i.dueAt > TIMER_GAP_MS) return "recheck";
  return "reconnect";
}

const REMOTE_DIRECT_CONCURRENCY = DIRECT_MULTI_HOST_CONCURRENCY;
const SUBSCRIBED_REDIAL_PER_TICK = 4;
const REMOTE_DIRECT_BACKLOG = 64;
const REMOTE_CLOSE_RETRY_MS = 3_000;
const REMOTE_STABLE_CLOSE_RESET_MS = 30_000;
const NETWORK_WAKE_FAIL_RESET_COOLDOWN_MS = 60_000;

class SocketClient {
  private dialPool = new DirectDialPool(REMOTE_DIRECT_CONCURRENCY, REMOTE_DIRECT_BACKLOG);
  private ws: WebSocket | null = null;
  private wsGen = 0; private relayStunUrls: string[] = [];
  private notifyWs: WebSocket | null = null;
  private notifyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pending = new Map<string, PendingRpc>();
  private subs = new Map<string, Sub>();
  private direct = new Map<string, DirectLink>();
  /** Per-host presence as last reported by the public Relay (`false` triggers direct polling while a verified direct link survives). */
  private relayOnlineByHost = new Map<string, boolean>();
  /** Single-flight localhost cold-start bootstrap reads (`host.info` + `agents.list` + `spaces.list`). */
  private localBootstrapInflight = new Map<string, Promise<void>>();
  private directTry = new Map<string, DirectTryState>();
  private directInflight = new Map<string, Promise<DirectLink | null>>();
  private relayPref = new DirectRelayPreferenceTracker();
  private streamCursors = new SessionStreamCursorTracker();
  private resyncInflight = new Map<string, Promise<SessionCatchupPage>>();
  private lastHiddenAt = 0; private lastHiddenMs = 0; private fastReprobe = new DirectFastReprobeRegistry();
  private silentUpgrade = new SilentDirectUpgradeController<DirectLink>(); private silentUpgradeAbort: AbortController | null = null;
  private netbirdKnownHosts = new Set<string>();
  private localRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private spaceInflight = new Map<string, Promise<void>>();
  private spaceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private spaceSig = new Map<string, string>();
  private spaceTopoSig = new Map<string, string>();
  private seq = 0;
  private backoff = 500;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private directAgentsTimer: ReturnType<typeof setInterval> | null = null;
  /** Hosts with an `agents.list` call in flight on their direct link. */
  private directAgentsBusy = new Set<string>();
  private unsupportedMethodsByHost = new Map<string, Set<string>>();
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private initPingTimer: ReturnType<typeof setTimeout> | null = null;
  private pongWaiters: Array<(rttMs: number | null) => void> = [];
  private closed = false;
  private readonly localOnly: boolean;
  private remoteAuthPaused = false;
  private welcomed = false;
  private wsAuthMode: RelayWsConnectPlan["authMode"] = "token_subprotocol";
  private prefetchedWsTicket: string | null = null;
  private notifyGen = 0;
  private pausedHiddenReplace = false;
  private seenNoticeIds: Set<string> = loadPersistedSeenNotices().ids;
  private lastSeenNoticeTs: number = loadPersistedSeenNotices().lastTs;
  /** Last time anything arrived on the socket (frames and pongs alike). */
  private lastSeen = 0;
  private lastPing = 0;
  private lastSoftWakeAt = 0;
  private lastNetworkFailResetAt = 0;
  private connectStartedAt = 0;
  private attempt = 0;
  private lastTick = Date.now();
  /** When the current socket was first seen closing without its close event (0: not seen). */
  private stuckSince = 0;
  private readonly offWake: () => void;
  private readonly offLocalHostId: () => void;
  private readonly offClientConfig: () => void;
  private readonly onVisible = () => {
    if (document.visibilityState === "visible") {
      const hiddenMs = this.lastHiddenAt > 0 ? Date.now() - this.lastHiddenAt : 0;
      this.lastHiddenAt = 0; this.lastHiddenMs = hiddenMs;
      this.wake("window visible");
      if (hiddenMs >= SESSION_STREAM_CATCHUP_WAKE_MIN_GAP_MS) this.resyncActiveSessionStreams("visibility");
    } else {
      this.lastHiddenAt = Date.now();
      this.relayPref.pruneExpired();
      void import("./sessionEventsCache").then((m) => m.trimSessionEventsCacheForBackground()).catch(() => {});
    }
  };
  private readonly onFocus = () => this.wake("window focus");
  private readonly onOnline = () => this.wake("network online");
  private readonly onOffline = () => logger.warn("link", "network offline (system)");

  private server: string;
  readonly token: string;

  constructor(server: string, token: string, opts?: { localOnly?: boolean }) {
    this.server = server;
    this.token = token;
    this.localOnly = Boolean(opts?.localOnly);
    // Dial local loopback hostd immediately on boot in parallel with the relay handshake (0 relay dependency).
    this.tryLocalDirect();
    if (!this.localOnly) {
      this.open();
      this.openNotify();
    }
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.directAgentsTimer = setInterval(() => this.pollAgentsOverDirect(), DIRECT_AGENTS_POLL_MS);
    // Timers can stall while the window is hidden (App Nap, WKWebView throttling): these
    // events check the link again as soon as the app or the network comes back.
    if (typeof window !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisible);
      window.addEventListener("focus", this.onFocus);
      window.addEventListener("online", this.onOnline);
      window.addEventListener("offline", this.onOffline);
    }
    // The desktop app also tells us about Dock reopen and network changes the page cannot see.
    this.offWake = onNativeEvent<AppWake>(WAKE_EVENT, (p) => this.onAppWake(p ?? {}));
    this.offLocalHostId = localHostIdStore.subscribe(() => {
      if (this.closed) return;
      this.tryLocalDirect();
      if (this.welcomed) {
        relayLifecycle?.maybeAutoUpgradeLocalHost();
      }
    });
    const initUpdate = clientConfigStore.get().config.update;
    let prevEffectiveAutoInstall = Boolean(initUpdate.autoCheck && initUpdate.autoInstall);
    this.offClientConfig = clientConfigStore.subscribe(() => {
      if (this.closed) return;
      const cfg = clientConfigStore.get();
      const nowEffectiveAutoInstall = Boolean(cfg.config.update.autoCheck && cfg.config.update.autoInstall);
      if (nowEffectiveAutoInstall && !prevEffectiveAutoInstall) {
        const localId = localHostIdStore.get()?.trim();
        if (localId) relayLifecycle?.clearLocalHostCoUpgradeEntry(localId);
        if (this.welcomed) relayLifecycle?.maybeAutoUpgradeLocalHost();
      }
      prevEffectiveAutoInstall = nowEffectiveAutoInstall;
    });
  }

  private onAppWake(p: AppWake): void {
    const reason = p.reason || "unknown";
    if (reason === "network" && p.online === false) {
      // Nothing to reconnect to yet; an open socket is probably dead, and a ping tells.
      logger.warn("link", "app wake: network gone");
      if (this.ws?.readyState === WebSocket.OPEN) this.ping(WAKE_PONG_TIMEOUT_MS, "network gone: no pong");
      return;
    }
    this.wake(`app wake: ${reason}`);
  }

  private send(frame: ClientFrame): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    const wire = JSON.stringify(frame);
    this.ws.send(wire);
    transportTraffic.add("relay", "tx", wire);
    return true;
  }

  private open(): void {
    if (this.closed) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.pausedHiddenReplace = false;
    this.attempt += 1;
    this.connectStartedAt = Date.now();
    this.stuckSince = 0;
    setLink("connecting", `attempt ${this.attempt}`);
    this.welcomed = false; this.relayStunUrls = [];
    logger.info("relay", `connecting to ${this.server} (attempt ${this.attempt})`);
    let ws: WebSocket;
    try {
      const plan = buildSyncWsConnectPlan(this.server, "/v1/ws", this.token, { prefetchedTicket: this.prefetchedWsTicket });
      this.prefetchedWsTicket = null;
      this.wsAuthMode = plan.authMode;
      ws = openPlannedWebSocket(plan);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      // Without this the retry chain would end here: no socket, so no close event, no next try.
      this.dropSocket(`cannot open socket: ${String(err)}`);
      return;
    }
    this.ws = ws;
    this.wsGen += 1;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastSeen = Date.now();
      this.send({ type: "hello", version: PROTOCOL_VERSION, platform: detectPlatform(), appVersion: appVersion() });
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (typeof ev.data !== "string") {
        this.lastSeen = Date.now();
        this.handleRelayBinaryData(ev.data);
        return;
      }
      transportTraffic.add("relay", "rx", ev.data);
      this.lastSeen = Date.now();
      try {
        const parsed = JSON.parse(ev.data) as unknown;
        if (!parsed || typeof parsed !== "object") return;
        this.onFrame(parsed as ServerFrame);
      } catch {
        // ignore invalid json
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      if (!this.welcomed) {
        const probeServer = this.server;
        void probeRelayWsAuthFallback(probeServer, this.token, this.wsAuthMode, ev.code).then((fb) => {
          if (this.closed || this.server !== probeServer) return;
          if (fb.ticket) this.prefetchedWsTicket = fb.ticket;
          if (fb.reconnectNow && !this.ws && !this.localOnly && !this.remoteAuthPaused) {
            if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
            this.open();
          }
        });
      }
      this.dropSocket(`socket closed (code ${ev.code}${ev.reason ? `, ${ev.reason}` : ""})`, ev.code);
    };
  }

  private handleRelayBinaryData(raw: unknown): void {
    const emitBytes = (bytes: Uint8Array) => {
      transportTraffic.add("relay", "rx", bytes);
      const packets = isPortalBatchPacket(bytes) ? decodeBinaryPortalBatch(bytes) : [bytes];
      if (!packets) return;
      for (const pkt of packets) {
        if (isPortalVideoPacket(pkt)) {
          const v = decodePortalVideoFrame(pkt);
          if (!v) continue;
          const mime = portalCodecToMime(v.codec);
          const isVideo = mime === "video/h264" || mime === "video/hevc";
          this.onFrame({
            type: "stream_event",
            id: v.streamId,
            event: {
              kind: "portal_frame",
              portalId: v.portalId,
              seq: v.seq,
              mime,
              codec: v.codec,
              keyframe: v.keyframe,
              streamFormat: isVideo ? (v.lengthPrefixed ? "avcc" : "annexb") : "image",
              captureUs: v.timestampUs,
              qpHint: v.qpHint,
              refinementPass: v.refinement ? 1 : 0,
              data: "",
              rawBytes: v.payload,
              byteLength: v.payload.byteLength,
              transport: "relay",
              width: v.width,
              height: v.height,
              logicalWidth: v.logicalWidth,
              logicalHeight: v.logicalHeight,
              at: Date.now(),
            },
          });
          continue;
        }
        const legacy = decodeBinaryPortalStreamFrame(pkt);
        if (!legacy) continue;
        this.onFrame({
          type: "stream_event",
          id: legacy.id,
          event: {
            kind: "portal_frame",
            ...legacy.meta,
            data: "",
            rawBytes: legacy.bytes,
            byteLength: legacy.bytes.byteLength,
            transport: "relay",
          },
        });
      }
    };

    if (raw instanceof ArrayBuffer) {
      emitBytes(new Uint8Array(raw));
    } else if (ArrayBuffer.isView(raw)) {
      emitBytes(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    } else if (typeof Blob !== "undefined" && raw instanceof Blob) {
      void raw.arrayBuffer().then((ab) => emitBytes(new Uint8Array(ab))).catch(() => {});
    }
  }

  private pauseRemoteRelayKeepLocal(reason: string): void {
    if (this.closed) return;
    this.remoteAuthPaused = true;
    clearAssistantAttachmentBlobCache();
    this.clearPong(); this.silentUpgradeAbort?.abort(); this.silentUpgradeAbort = null;
    if (this.initPingTimer) {
      clearTimeout(this.initPingTimer);
      this.initPingTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    for (const w of this.pongWaiters.splice(0)) w(null);
    const oldWs = this.ws;
    this.ws = null;
    if (oldWs) {
      oldWs.onopen = oldWs.onmessage = oldWs.onclose = oldWs.onerror = null;
      try {
        oldWs.close(1000, "remote auth paused");
      } catch {
        // already closing
      }
    }
    this.closeNotifySocket();
    for (const [hostId, d] of [...this.direct.entries()]) {
      if (!shouldPreserveLocalDirectOnRemoteAuthFailure(d.linkKind)) {
        this.direct.delete(hostId);
        d.close();
      }
    }
    setLink("unauthorized", reason);
    setTimeout(() => this.tryLocalDirect(), 0);
  }

  /**
   * Forgets the current socket without waiting for its close event (a half-open socket can
   * take minutes to report one), fails what was waiting on it and schedules the next try.
   */
  private dropSocket(reason: string, code?: number, retryNow = false): void {
    const old = this.ws;
    this.ws = null;
    this.stuckSince = 0;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      if (old.readyState === WebSocket.OPEN || old.readyState === WebSocket.CONNECTING) {
        try {
          old.close(4000, "reconnect");
        } catch {
          // already closing
        }
      }
    }
    this.clearPong(); this.silentUpgradeAbort?.abort(); this.silentUpgradeAbort = null;
    if (this.initPingTimer) {
      clearTimeout(this.initPingTimer);
      this.initPingTimer = null;
    }
    for (const w of this.pongWaiters.splice(0)) w(null);
    const subs = [...this.subs.values()];
    const pending = [...this.pending.values()];
    this.pending.clear();
    // The next try is booked before anyone else's code runs, so nothing can end the chain,
    // except when a hidden background tab is intentionally paused after 4000 replaced.
    if (!this.closed && !this.localOnly && !this.remoteAuthPaused && code !== 4001) {
      if (code === 4000 && typeof document !== "undefined" && document.visibilityState === "hidden") {
        if (this.retryTimer) {
          clearTimeout(this.retryTimer);
          this.retryTimer = null;
        }
        this.pausedHiddenReplace = true;
        logger.info("relay", `${reason}; pausing reconnect while tab is hidden`);
      } else {
        this.pausedHiddenReplace = false;
        const delay = retryNow ? 0 : Math.round(this.backoff * (0.5 + Math.random() * 0.5));
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.open(), delay);
        if (!retryNow) this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
        logger.warn("relay", `${reason}; reconnect in ${delay} ms`);
      }
      if (!this.welcomed && (code === 1008 || this.attempt >= 3)) {
        void tokenStillValid(this.server, this.token).then((ok) => {
          if (!ok && !this.closed) {
            this.pauseRemoteRelayKeepLocal("token no longer valid");
          }
        });
      }
    }
    if (!this.closed) {
      if (code === 4001) {
        this.pauseRemoteRelayKeepLocal(reason);
      } else if (!this.remoteAuthPaused) {
        setLink("offline", reason);
      }
    }
    for (const s of subs) {
      if (!s.via) {
        s.needsFullResync = true;
        s.lastTermSeq = undefined;
        s.openRequestedWsGen = undefined;
        safely(() => s.onState?.({ kind: "stale", error: "连接断开" }));
      }
    }
    for (const p of pending) {
      clearTimeout(p.timer);
      safely(() => p.reject(new RelayError("offline", "连接断开", true)));
    }
    // Open direct links stay up; make sure this computer's own loopback link is (re)dialed now.
    if (!this.closed) setTimeout(() => this.tryLocalDirect(), 0);
  }

  /** Closes the socket and connects again now; `cause` is logged. */
  private reconnect(cause: string): void {
    if (this.closed || liveStore.get().link === "unauthorized") return;
    logger.info("link", `reconnect: ${cause}`);
    this.dropSocket(cause, undefined, true);
    // If the link went silent, so did the notification socket, and nothing is ever sent on it.
    this.recycleNotify();
  }

  /**
   * Watchdog, every TICK_MS. It keeps the chain going: there is always either a socket being
   * watched or a retry booked. A connect that hangs, a socket stuck closing, or an open socket
   * with no frame or pong for two heartbeats is replaced instead of waiting for a close event.
   */
  private tick(): void {
    if (this.closed) return;
    const now = Date.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    const ws = this.ws;
    if (ws?.readyState !== WebSocket.OPEN) this.tryLocalDirect();
    if (this.localOnly || this.remoteAuthPaused) return;
    if (!ws) {
      if (this.pausedHiddenReplace) {
        if (typeof document === "undefined" || document.visibilityState === "visible") {
          this.pausedHiddenReplace = false;
          this.open();
        }
        return;
      }
      if (!this.retryTimer && liveStore.get().link !== "unauthorized") {
        logger.warn("link", "watchdog: no socket and no retry booked");
        this.open();
      }
      return;
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      if (now - this.connectStartedAt > CONNECT_TIMEOUT_MS) {
        this.reconnect(`connect timed out after ${Math.round((now - this.connectStartedAt) / 1000)} s`);
      }
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) {
      // CLOSING or CLOSED with no close event yet: a half-open socket can stay like that for minutes.
      if (!this.stuckSince) this.stuckSince = now;
      else if (now - this.stuckSince >= TICK_MS) this.dropSocket(`socket stuck closing for ${Math.round((now - this.stuckSince) / 1000)} s`);
      return;
    }
    if (gap > TIMER_GAP_MS) {
      // Throttled or frozen timers (hidden window, App Nap): silence proves nothing, a ping does.
      logger.info("link", `timers resumed after ${Math.round(gap / 1000)} s; checking the link`);
      this.ping(WAKE_PONG_TIMEOUT_MS, `no pong after a ${Math.round(gap / 1000)} s timer gap`);
      return;
    }
    if (!this.welcomed && now - this.connectStartedAt > CONNECT_TIMEOUT_MS) {
      this.reconnect(`no welcome ${Math.round((now - this.connectStartedAt) / 1000)} s after connecting`);
      return;
    }
    if (this.lastSeen && now - this.lastSeen > SILENT_DEAD_MS) {
      this.reconnect(`no frame or pong for ${Math.round((now - this.lastSeen) / 1000)} s`);
      return;
    }
    if (now - this.lastPing >= HEARTBEAT_MS) this.ping(PONG_TIMEOUT_MS, "pong timeout");
    if (this.welcomed) {
      const redialed = this.subs.size ? this.retrySubscribedDirect(now) : 0;
      if (redialed === 0) this.sweepSilentDirectUpgrades();
    }
  }

  /** A quiet connection may receive no more presence events after fallback. Use
   * the existing watchdog, not one timer per host or a forced network wake. */
  private retrySubscribedDirect(now: number): number {
    const localId = localHostIdStore.get();
    let remaining = SUBSCRIBED_REDIAL_PER_TICK;
    let launched = 0;
    for (const { to, via } of this.subs.values()) {
      if (via || to === localId || this.relayOnlineByHost.get(to) !== true || this.direct.get(to)?.open) continue;
      const state = this.directTry.get(to);
      if (state && (state.busy || now < state.next)) continue;
      // tryDirect marks the host busy synchronously, coalescing all its streams.
      void this.tryDirect(to, false);
      launched += 1;
      if (--remaining === 0) break;
    }
    return launched;
  }

  /** The app or the network came back: reconnect now, or prove an open link with a ping. */
  private wake(cause: string): void {
    if (this.closed) return;
    const link = liveStore.get().link;
    if (this.localOnly || this.remoteAuthPaused || link === "unauthorized") {
      this.tryLocalDirect();
      return;
    }
    const now = Date.now();
    const isNetwork = cause.includes("network");
    const isUser = cause.includes("user");
    if (!isNetwork && !isUser && now - this.lastSoftWakeAt < SOFT_WAKE_DEBOUNCE_MS) {
      return;
    }
    if (!isNetwork && !isUser) this.lastSoftWakeAt = now;

    this.pausedHiddenReplace = false;
    if (settingsStore.get().notifications && !this.notifyWs) this.openNotify();
    // Reset direct backoff on user actions, rate-limited network changes, or foreground return after >=2s hidden so hosts recover off Relay.
    const hasBackedOff = [...this.directTry.values()].some((entry) => entry.fails > 0);
    const wakeReset = shouldResetDirectBackoffOnWake({ cause, now, hasBackedOff, lastResetAt: this.lastNetworkFailResetAt, cooldownMs: NETWORK_WAKE_FAIL_RESET_COOLDOWN_MS, hiddenMs: this.lastHiddenMs });
    this.lastHiddenMs = 0;
    if (wakeReset.updateResetTimestamp) this.lastNetworkFailResetAt = now;
    const resetBackoff = wakeReset.resetBackoff;
    if (cause.includes("focus") || cause.includes("visible") || cause.includes("app wake") || isNetwork || isUser) {
      for (const entry of this.directTry.values()) {
        if (shouldResetNativeUdpBackoffOnRecovery({ hairpinBlockedUntil: entry.hairpinBlockedUntil, nativeUdpBlockedUntil: entry.nativeUdpBlockedUntil, now })) {
          entry.nativeUdpBlockedUntil = 0; entry.nativeUdpStallEvictions = 0;
        }
      }
    }
    if (resetBackoff) this.silentUpgrade.resetBackoff();
    this.tryDirectAll(resetBackoff);
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      // One fresh ping is enough (focus and app wake usually arrive together).
      if (this.pongTimer && now - this.lastPing < 2_000) return;
      logger.debug("link", `${cause}: checking the link`);
      // A deadline armed before sleep is stale: restart it with a full wake grace window.
      this.ping(WAKE_PONG_TIMEOUT_MS, `${cause}: no pong`, true);
      return;
    }
    if (ws?.readyState === WebSocket.CONNECTING) {
      // Never kill a healthy in-flight startup handshake on focus/shown/visible events; watchdog handles real timeouts.
      if (!isNetwork && !isUser) return;
      if (!isUser && now - this.connectStartedAt < 4_000) return;
    }
    this.backoff = 1000;
    this.reconnect(cause);
  }

  private recycleNotify(): void {
    const old = this.notifyWs;
    if (!old) return;
    this.notifyWs = null;
    old.onmessage = old.onclose = null;
    try {
      old.close(4000, "reconnect");
    } catch {
      // already closing
    }
    this.openNotify();
  }

  private clearNotifyRetry(): void {
    if (this.notifyRetryTimer) {
      clearTimeout(this.notifyRetryTimer);
      this.notifyRetryTimer = null;
    }
  }

  private closeNotifySocket(): void {
    this.clearNotifyRetry();
    const old = this.notifyWs;
    if (!old) return;
    this.notifyWs = null;
    old.onmessage = old.onclose = old.onerror = null;
    try {
      old.close(1000, "bye");
    } catch {
      // already closing
    }
  }

  private openNotify(): void {
    this.clearNotifyRetry();
    this.notifyGen += 1;
    const gen = this.notifyGen;
    if (this.closed || liveStore.get().link === "unauthorized" || !settingsStore.get().notifications) return;
    if (this.notifyWs) {
      const stale = this.notifyWs;
      this.notifyWs = null;
      stale.onmessage = stale.onclose = stale.onerror = null;
      try {
        stale.close(4000, "replaced");
      } catch {
        // already closing
      }
    }
    const notifyPath = `/v1/notify?since=${Math.max(Date.now(), this.lastSeenNoticeTs)}`;
    void resolveAsyncWsConnectPlan(this.server, notifyPath, this.token, "notify").then((plan) => {
      if (this.closed || this.notifyGen !== gen || liveStore.get().link === "unauthorized" || !settingsStore.get().notifications || plan.unauthorized) return;
      let ws: WebSocket;
      try {
        ws = openPlannedWebSocket(plan);
      } catch (err) {
        logger.warn("relay", `cannot open the notification socket: ${String(err)}`);
        this.notifyRetryTimer = setTimeout(() => { this.notifyRetryTimer = null; if (!this.closed && !this.notifyWs && liveStore.get().link !== "unauthorized") this.openNotify(); }, 5000);
        return;
      }
      this.notifyWs = ws;
      ws.onmessage = (ev) => {
        if (this.notifyWs !== ws || this.closed) return;
        const parsed = parseUnseenRelayNotice<RelayNoticePayload>(ev.data, this.seenNoticeIds, MAX_SEEN_NOTICE_IDS, this.lastSeenNoticeTs);
        if (!parsed) return;
        this.lastSeenNoticeTs = parsed.lastSeenTs;
        savePersistedSeenNotices(this.seenNoticeIds, this.lastSeenNoticeTs);
        void dispatchRelayNoticeNotification(parsed.notice);
      };
      ws.onclose = () => {
        if (this.notifyWs !== ws) return;
        this.notifyWs = null;
        if (!this.closed && liveStore.get().link !== "unauthorized" && settingsStore.get().notifications) {
          this.clearNotifyRetry();
          this.notifyRetryTimer = setTimeout(() => { this.notifyRetryTimer = null; this.openNotify(); }, 5000);
        }
      };
    });
  }

  private onFrame(f: ServerFrame): void {
    switch (f.type) {
      case "welcome": {
        this.welcomed = true; this.relayStunUrls = normalizeStunUrlList(f.relayStunUrls);
        const connectMs = Math.max(1, Date.now() - this.connectStartedAt);
        setLink("online", `attempt ${this.attempt}, ${connectMs} ms`);
        // Fresh socket: background reads may hit every host again immediately.
        readCoalescer.reset();
        liveStore.set({ relayConnectMs: connectMs });
        this.backoff = 1000;
        this.attempt = 0;
        notifyReleaseAvailable(f.latestRelease || f.serverVersion);
        applyServerTutorialStatus(f.tutorialStatus);
        if (f.lifecycle) {
          applyServerLifecycleState(f.lifecycle);
        } else {
          void hydrateServerLifecycleFallback();
        }
        if (f.uiState) {
          applyRemoteUiState(f.uiState, { selfDeviceId: f.device.id });
        } else {
          void hydrateServerUiStateFallback();
        }
        void import("./taskBoardStore").then(m => m.syncTaskBoard()).catch(() => {});
        void relayLifecycle?.loadAssistant({ force: true });
        // Config + settings too (thread load above is single-flight coalesced), on every welcome
        // instead of when the Assistant view mounts, so the post-update guide and reminders
        // resolve on whatever tab the app opens.
        void Promise.resolve().then(() => relayLifecycle?.hydrateAssistantOnWelcome?.()).catch(() => {});
        for (const s of this.subs.values()) if (!s.via) { if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; } this.openStream(s); }
        this.tryDirectAll(false);
        if (this.initPingTimer) clearTimeout(this.initPingTimer);
        this.initPingTimer = setTimeout(() => {
          this.initPingTimer = null;
          if (!this.closed && this.ws?.readyState === WebSocket.OPEN && !this.pongTimer) {
            this.ping(PONG_TIMEOUT_MS, "pong timeout");
          }
        }, 120);
        break;
      }
      case "assistant_workspace":
        void import("./taskBoardStore").then(m => m.syncTaskBoard(f.version)).catch(() => {});
        break;
      case "tutorial_state":
        applyServerTutorialStatus(f.status);
        break;
      case "lifecycle_state":
        applyServerLifecycleState(f.lifecycle);
        break;
      case "ui_state":
        applyRemoteUiState(f.uiState);
        break;
      case "release_update":
        notifyReleaseAvailable(f.version);
        break;
      case "snapshot": {
        const prev = liveStore.get();
        const devices: Record<string, Device> = {};
        const survivingDirectHosts: Array<{ id: string; link: DirectLink }> = [];
        const offlineHostsToCheck: string[] = [];
        this.relayOnlineByHost.clear();
        for (const d of f.devices) {
          if (d.kind === "host") {
            this.relayOnlineByHost.set(d.id, Boolean(d.online));
            if (!d.online) {
              const surviving = this.isVerifiedDirectSurviving(d.id);
              if (surviving) {
                devices[d.id] = { ...d, online: true };
                survivingDirectHosts.push({ id: d.id, link: surviving });
                continue;
              }
              offlineHostsToCheck.push(d.id);
            }
          }
          devices[d.id] = d;
        }
        // Preserve verified surviving direct hosts omitted by Relay's snapshot (e.g. local loopback bootstrapped before Relay registration).
        for (const [id, prevDev] of Object.entries(prev.devices)) {
          if (prevDev.kind !== "host" || Object.hasOwn(devices, id)) continue;
          const surviving = this.isVerifiedDirectSurviving(id);
          if (!surviving) continue;
          this.relayOnlineByHost.set(id, false);
          devices[id] = { ...prevDev, online: true };
          survivingDirectHosts.push({ id, link: surviving });
        }
        const survivingIds = new Set(survivingDirectHosts.map((s) => s.id));
        const grouped: Record<string, Agent[]> = {};
        for (const a of f.agents) (grouped[a.deviceId] ??= []).push(a);
        const agents: Record<string, Agent[]> = {};
        this.spaceTopoSig.clear();
        const snapshotHostIds = new Set<string>(Object.keys(grouped));
        for (const d of Object.values(devices)) { if (d.kind === "host") snapshotHostIds.add(d.id); }
        for (const hostId of snapshotHostIds) {
          const incoming = grouped[hostId];
          const surviving = this.isVerifiedDirectSurviving(hostId);
          const snapDecision = shouldPreserveDirectAgentsOnRelaySnapshot({
            incomingCount: incoming?.length ?? 0, prevCount: prev.agents[hostId]?.length ?? 0,
            survivingLinkKind: surviving?.linkKind ?? null, relayHostOnline: this.relayOnlineByHost.get(hostId) === true,
          });
          if (snapDecision.triggerDirectPoll && surviving && !survivingIds.has(hostId)) {
            survivingDirectHosts.push({ id: hostId, link: surviving });
          }
          if (snapDecision.preservePrev && prev.agents[hostId]?.length) {
            const reconciled = reconcileAgentList(prev.agents[hostId], mergeOptimisticAgents(hostId, prev.agents[hostId]!));
            agents[hostId] = reconciled;
            this.spaceTopoSig.set(hostId, agentSpaceTopologySig(reconciled));
            continue;
          }
          const list = mergeOptimisticAgents(hostId, incoming ?? []);
          if (list.length > 0 || Object.hasOwn(grouped, hostId)) {
            const reconciled = reconcileAgentList(prev.agents[hostId], list);
            agents[hostId] = reconciled;
            this.spaceTopoSig.set(hostId, agentSpaceTopologySig(reconciled));
          } else {
            this.spaceTopoSig.set(hostId, agentSpaceTopologySig([]));
          }
        }
        liveStore.set({ hasSnapshot: true, devices, agents, rev: prev.rev + 1 });
        relayLifecycle?.maybeAutoUpgradeLocalHost();
        for (const hostId of offlineHostsToCheck) this.closeDirectForOfflineHost(hostId);
        for (const { id, link } of survivingDirectHosts) {
          const force = this.relayOnlineByHost.get(id) === true;
          if (!force) logger.info("link", `relay reports ${id} offline; keeping healthy ${link.linkKind} direct link`);
          void this.pollHostAgentsOverDirect(id, link, force);
        }
        // Respect backoff for unreachable remote hosts across reconnects; local loopback still dials immediately.
        this.tryDirectAll(false);
        for (const d of f.devices) {
          if (d.kind === "host" && d.online) {
            this.resubscribeHostStreams(d.id, false);
            this.scheduleSpacesRefresh(d.id, 0);
          }
        }
        break;
      }
      case "device": {
        const prevDevice = liveStore.get().devices[f.device.id];
        const wasOffline = prevDevice ? !prevDevice.online : false;
        let deviceToStore = f.device;
        let survivingLink: DirectLink | null = null;
        if (f.device.kind === "host") {
          this.relayOnlineByHost.set(f.device.id, Boolean(f.device.online));
          if (!f.device.online) {
            survivingLink = this.isVerifiedDirectSurviving(f.device.id);
            if (survivingLink) {
              deviceToStore = { ...f.device, online: true };
            }
          }
        }
        liveStore.set((prev) => ({
          ...prev,
          devices: { ...prev.devices, [f.device.id]: deviceToStore },
          rev: prev.rev + 1,
        }));
        if (f.device.kind === "host") {
          if (f.device.online) {
            if (wasOffline || prevDevice?.version !== f.device.version) {
              this.unsupportedMethodsByHost.delete(f.device.id);
            }
            relayLifecycle?.maybeAutoUpgradeLocalHost();
            this.resubscribeHostStreams(f.device.id, wasOffline);
            this.tryDirect(f.device.id, wasOffline);
            this.scheduleSpacesRefresh(f.device.id, 0);
          } else {
            for (const s of this.subs.values()) {
              if (s.to === f.device.id && (!survivingLink || !s.via)) {
                s.needsFullResync = true;
                s.lastTermSeq = undefined;
                s.openRequestedWsGen = undefined;
              }
            }
            this.closeDirectForOfflineHost(f.device.id);
          }
        }
        break;
      }
      case "device_removed":
        this.relayOnlineByHost.delete(f.id);
        this.unsupportedMethodsByHost.delete(f.id);
        this.closeDirectFor(f.id);
        this.clearSpaceTimer(f.id);
        this.spaceSig.delete(f.id);
        this.spaceTopoSig.delete(f.id);
        liveStore.set((prev) => {
          const devices = { ...prev.devices };
          delete devices[f.id];
          const agents = { ...prev.agents };
          delete agents[f.id];
          const spaces = { ...prev.spaces };
          delete spaces[f.id];
          return { ...prev, devices, agents, spaces, rev: prev.rev + 1 };
        });
        break;
      case "agents":
        this.applyHostAgents(f.deviceId, f.agents);
        break;
      case "rpc_result": {
        const p = this.pending.get(f.id);
        if (!p) break;
        this.pending.delete(f.id);
        clearTimeout(p.timer);
        if (f.error) {
          const errDetail = p.method?.startsWith("portal.") ? "[redacted]" : f.error.message;
          if (f.error.code === "not_found") logger.debug("rpc", `${f.id} ${f.error.code}: ${errDetail}`);
          else logger.warn("rpc", `${f.id} ${f.error.code}: ${errDetail}`);
          const uncertain =
            f.error.code === "timeout" ||
            (f.error.code === "offline" && f.error.message === "电脑端断开了连接");
          p.reject(new RelayError(f.error.code, f.error.message, uncertain || undefined));
        }
        else p.resolve(f.result);
        break;
      }
      case "stream_open": {
        const s = this.subs.get(f.id);
        if (!s) break;
        s.openRequestedWsGen = undefined;
        if (f.error) {
          if (f.error.code === "not_found" && (s.stream === "session" || s.stream === "terminal")) {
            const attempt = s.bindRetryAttempt ?? 0;
            const retryDelayMs = s.stream === "session"
              ? (() => { const req = extractSessionResyncParams(s.params); const ag = req ? (liveStore.get().agents[s.to] ?? []).find((x) => x.key === req.agent) : undefined; return shouldScheduleDesktopFastBindRetry(ag, attempt) ? computeFastSessionBindRetryDelayMs(attempt) : null; })()
              : (() => { const agentKey = typeof (s.params as { agent?: unknown } | undefined)?.agent === "string" ? (s.params as { agent: string }).agent : ""; return shouldScheduleTerminalSpawnStreamRetry(agentKey, attempt) ? computeTerminalSpawnStreamRetryDelayMs(attempt) : null; })();
            if (retryDelayMs !== null) {
              s.bindRetryAttempt = attempt + 1;
              if (s.bindRetryTimer) clearTimeout(s.bindRetryTimer);
              const expectedId = s.id;
              s.bindRetryTimer = setTimeout(() => { s.bindRetryTimer = undefined; if (!this.closed && s.id === expectedId && this.subs.get(expectedId) === s) this.openStream(s); }, retryDelayMs);
              s.onState?.({ kind: "error", code: f.error.code, error: f.error.message }); break;
            }
          }
          if (f.error.code === "not_found" || f.error.code === "bad_request" || f.error.code === "forbidden" || f.error.code === "unsupported") { if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; } this.subs.delete(f.id); this.streamCursors.delete(f.id); }
          else { s.needsFullResync = true; s.lastTermSeq = undefined; }
          s.onState?.({ kind: "error", code: f.error.code, error: f.error.message });
        } else {
          if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
          s.bindRetryAttempt = 0; s.needsFullResync = false;
          s.lastTermSeq = undefined;
          if (s.stream === "session" && f.result && typeof f.result === "object") {
            const sk = (f.result as { sessionKey?: unknown }).sessionKey;
            if (typeof sk === "string" && sk.trim()) this.streamCursors.setSession(s.id, sk);
          }
          s.onState?.({ kind: "live", result: f.result });
        }
        break;
      }
      case "stream_event": {
        const sub = this.subs.get(f.id);
        if (sub) {
          if (sub.stream === "session") {
            if (this.streamCursors.isLateCrossSessionEvent(sub.id, f.event)) break;
            this.streamCursors.observe(sub.id, f.event);
          }
          const ev = f.event as { kind?: string; seq?: number } | null | undefined;
          if (sub.stream === "terminal" && ev?.kind === "terminal_data" && typeof ev.seq === "number") {
            if (sub.lastTermSeq !== undefined && ev.seq > sub.lastTermSeq + 1) {
              logger.warn("stream", `terminal_data seq gap on ${sub.to} (${sub.lastTermSeq} -> ${ev.seq}); triggering full resync`);
              // A terminal seq gap on WebRTC P2P is often the first symptom of NAT rebinding or silent UDP loss;
              // immediately probe bidirectional liveness so a dead channel evicts before the user's next keystroke.
              if (sub.via?.transportKind === "webrtc") {
                sub.via.probeStallNow("terminal-seq-gap");
              }
              this.resubscribeSingleStream(sub);
              break;
            }
            sub.lastTermSeq = ev.seq;
          }
          if (countsAsDeliveredStreamEvent(sub.stream, f.event)) {
            sub.delivered = (sub.delivered ?? 0) + 1;
          }
          sub.onEvent(f.event);
        }
        break;
      }
      case "pong": {
        this.clearPong();
        const now = Date.now();
        if (this.lastPing > 0) {
          const rttMs = Math.max(1, now - this.lastPing);
          liveStore.set((prev) =>
            prev.rttMs === rttMs && prev.lastPongAt === now
              ? prev
              : { ...prev, rttMs, lastPongAt: now },
          );
          for (const w of this.pongWaiters.splice(0)) w(rttMs);
        } else {
          for (const w of this.pongWaiters.splice(0)) w(liveStore.get().rttMs ?? null);
        }
        break;
      }
      case "error":
        logger.warn("relay", `server error ${f.error.code}: ${f.error.message}`);
        if (f.error.code === "unauthorized") setLink("unauthorized", "server said unauthorized");
        break;
      case "assistant_memories":
        relayLifecycle?.onAssistantFrame(f);
        break;
      case "bot_room_changed": notifyBotRoomChanged(f.roomId); break;
      default: relayLifecycle?.onAssistantFrame(f);
    }
  }

  /** Sends a ping; `restartDeadline` replaces a pending (possibly stale, pre-sleep) pong deadline. */
  private ping(timeoutMs: number, cause: string, restartDeadline = false): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const sentAt = Date.now();
    this.lastPing = sentAt;
    this.send({ type: "ping", t: sentAt });
    if (restartDeadline) this.clearPong();
    if (!this.pongTimer) {
      const dueAt = sentAt + timeoutMs;
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        const verdict = pongDeadlineVerdict({ sentAt, lastSeen: this.lastSeen, firedAt: Date.now(), dueAt });
        if (verdict === "alive") return;
        if (verdict === "recheck") {
          logger.info("link", `${cause}: deadline ran late (timers throttled); re-checking with a ${WAKE_PONG_TIMEOUT_MS} ms grace`);
          this.ping(WAKE_PONG_TIMEOUT_MS, cause, true);
          return;
        }
        this.reconnect(cause);
      }, timeoutMs);
    }
  }

  private clearPong(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private streamParamsFor(s: Sub): unknown {
    // Only omit scrollback history when seamlessly re-homing a healthy, unbroken terminal stream.
    // After offline drops, stream errors, or seq gaps (`needsFullResync`), preserve full history so no bytes are lost.
    if (
      s.stream === "terminal" &&
      !s.needsFullResync &&
      (s.delivered ?? 0) > 0 &&
      s.params &&
      typeof s.params === "object" &&
      !Array.isArray(s.params)
    ) {
      return { ...(s.params as Record<string, unknown>), history: 0 };
    }
    if (
      s.stream === "portal" &&
      s.params &&
      typeof s.params === "object" &&
      !Array.isArray(s.params)
    ) {
      const transport = s.via ? (s.via.linkKind === "local" ? "local" : "p2p") : "relay";
      return { ...(s.params as Record<string, unknown>), transport };
    }
    if (s.stream === "session") return this.streamCursors.buildSubscribeParams(s.id, s.params, Boolean(s.needsFullResync));
    return s.params;
  }

  private resyncActiveSessionStreams(reason: string): void {
    if (this.closed) return;
    for (const s of [...this.subs.values()]) {
      if (s.stream === "session") this.resyncSessionStream(s, reason);
    }
  }

  private resyncSessionStream(s: Sub, reason: string): void {
    if (this.closed || s.stream !== "session") return;
    const req = extractSessionResyncParams(s.params);
    if (!req) return;
    const delta = buildCursorDeltaParams(this.streamCursors.get(s.id));
    const key = `${s.to}\0${req.agent}\0${req.sub ?? ""}\0${delta.afterSessionKey ?? ""}\0${delta.afterId ?? ""}\0${this.streamCursors.getEpoch(s.id)}`;
    let pagePromise = this.resyncInflight.get(key);
    if (!pagePromise) {
      const p = (this.call(s.to, "session.events", { ...req, ...delta, limit: SESSION_STREAM_CATCHUP_LIMIT }, 12_000) as Promise<SessionCatchupPage>).finally(() => { if (this.resyncInflight.get(key) === p) this.resyncInflight.delete(key); });
      this.resyncInflight.set(key, p); pagePromise = p;
    }
    const subRef = s;
    void executeSessionStreamCatchup({ subId: () => subRef.id, isStillActive: () => !this.closed && this.subs.get(subRef.id) === subRef, fetchPage: () => pagePromise!, cursors: this.streamCursors, onEvent: (ev) => safely(() => subRef.onEvent(ev)), onError: (err) => logger.debug("stream", `session catch-up (${reason}) failed for ${req.agent}: ${(err as Error)?.message ?? String(err)}`) });
  }

  private openStream(s: Sub): void {
    const params = this.streamParamsFor(s);
    const sent = s.via
      ? s.via.subscribe(s.id, s.stream, params)
      : this.send({ type: "stream_subscribe", id: s.id, to: s.to, stream: s.stream, params });
    if (!sent) {
      s.openRequestedWsGen = undefined;
      s.onState?.({ kind: "stale", error: "连接断开" });
    } else {
      s.openRequestedWsGen = s.via ? undefined : this.wsGen;
    }
  }

  private resubscribeSingleStream(s: Sub): void {
    if (this.closed) return;
    if (this.subs.get(s.id) !== s) return;
    const link = this.direct.get(s.to);
    const activeDirect = this.canHostStreamsOnDirect(link, s.stream) ? link : undefined;
    const relayReady = this.ws?.readyState === WebSocket.OPEN;
    if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
    if (s.via) s.via.unsubscribe(s.id); else if (relayReady) this.send({ type: "stream_unsubscribe", id: s.id, to: s.to });
    const oldId = s.id;
    this.subs.delete(oldId);
    s.id = `s${++this.seq}`;
    this.streamCursors.rename(oldId, s.id);
    s.via = activeDirect;
    s.needsFullResync = true;
    s.lastTermSeq = undefined;
    s.openRequestedWsGen = undefined;
    this.subs.set(s.id, s);
    if (s.via || relayReady) {
      this.openStream(s);
      if (s.stream === "session") this.resyncSessionStream(s, "resubscribe");
    }
  }

  private resubscribeHostStreams(hostId: string, forceAll: boolean): void {
    if (this.closed) return;
    const link = this.direct.get(hostId);
    const relayReady = this.ws?.readyState === WebSocket.OPEN;
    for (const s of [...this.subs.values()]) {
      if (s.to !== hostId) continue;
      if (!forceAll && !s.needsFullResync) continue;
      const activeDirect = this.canHostStreamsOnDirect(link, s.stream) ? link : undefined;
      if (!activeDirect && !relayReady) continue;
      if (!forceAll && !s.via && !activeDirect && s.openRequestedWsGen === this.wsGen) continue;
      if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
      if (s.via) s.via.unsubscribe(s.id);
      else if (relayReady) this.send({ type: "stream_unsubscribe", id: s.id, to: hostId });
      const oldId = s.id;
      this.subs.delete(oldId);
      s.id = `s${++this.seq}`;
      this.streamCursors.rename(oldId, s.id);
      s.via = activeDirect;
      s.needsFullResync = true;
      s.lastTermSeq = undefined;
      s.openRequestedWsGen = undefined;
      this.subs.set(s.id, s);
      this.openStream(s);
      if (s.stream === "session") this.resyncSessionStream(s, "host-reconnect");
    }
  }

  private canHostStreamsOnDirect(link: DirectLink | undefined, stream?: StreamKind): link is DirectLink {
    if (!link?.open) return false;
    const hostRelayReady = this.ws?.readyState === WebSocket.OPEN && this.relayOnlineByHost?.get(link.to) !== false;
    const relayRtt = liveStore.get().rttMs;
    if (stream !== "portal" && hostRelayReady && isWanP2pDirectLink(link.linkKind, link.transportKind)) {
      if (this.relayPref.shouldPreferRelay(link.to, link.linkId) || isDirectRttWorseThanRelay(link.getRttMs(), relayRtt)) return false;
    }
    if (link.transportKind !== "webrtc") return true;
    return link.canHostStream(stream, relayRtt);
  }

  private rehome(to: string, allowDirect = true): void {
    const link = this.direct.get(to);
    for (const s of [...this.subs.values()]) {
      if (s.to !== to) continue;
      const active = allowDirect && this.canHostStreamsOnDirect(link, s.stream) ? link : undefined;
      if (s.via === active) continue;
      if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
      if (s.via) s.via.unsubscribe(s.id);
      else if (this.ws?.readyState === WebSocket.OPEN) this.send({ type: "stream_unsubscribe", id: s.id, to });
      const oldId = s.id;
      this.subs.delete(oldId);
      s.id = `s${++this.seq}`;
      this.streamCursors.rename(oldId, s.id);
      s.via = active;
      if (s.stream === "session") s.needsFullResync = true;
      s.openRequestedWsGen = undefined;
      this.subs.set(s.id, s);
      this.openStream(s);
      if (s.stream === "session") this.resyncSessionStream(s, "rehome");
    }
  }

  private directDegraded(link: DirectLink, reason: string): void {
    if (this.closed || this.direct.get(link.to) !== link) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    logger.warn("link", `webrtc quality gate degraded for ${link.to} (${reason}); routing interactive traffic & streams over relay`);
    this.rehome(link.to, false);
    if (isProxyHairpinEvictReason(reason)) {
      link.evictForStall(reason);
    }
  }

  private directStreamEligible(link: DirectLink, reason: string): void {
    if (this.closed || this.direct.get(link.to) !== link || !link.open) return;
    logger.info("link", `webrtc stream gate eligible for ${link.to} (${reason}); promoting eligible streams onto direct link`);
    this.rehome(link.to, true);
  }

  private async verifyWebRtcBeforeRehome(to: string, link: DirectLink): Promise<void> {
    const relayRtt = liveStore.get().rttMs;
    const probe = await link.runBurstHealthProbe(relayRtt);
    if (this.closed || this.direct.get(to) !== link || !link.open) return;
    if (probe.ok) {
      this.rehome(to, true);
    } else if (probe.proxyHairpin) {
      const reason = `proxy-hairpin:${probe.hairpinReason ?? "detected"}`;
      logger.warn(
        "link",
        `webrtc proxy hairpin detected for ${to} (${reason}, p95=${formatOptionalMs(probe.p95Ms)}, relayRtt=${formatOptionalMs(relayRtt)}); evicting link with hairpin backoff`,
      );
      if (this.ws?.readyState === WebSocket.OPEN) this.rehome(to, false);
      link.evictForStall(reason);
    } else if (probe.transportFailed) {
      logger.warn(
        "link",
        `webrtc burst probe transport failed for ${to} (loss=${(probe.lossRate * 100).toFixed(1)}%, p95=${formatOptionalMs(probe.p95Ms)}, relayRtt=${formatOptionalMs(relayRtt)}); evicting broken link with stall backoff`,
      );
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.rehome(to, false);
      }
      link.evictForStall("burst-probe-failed");
    } else {
      const portalEligible = link.canHostStream("portal", relayRtt);
      logger.info(
        "link",
        `webrtc burst probe healthy but slower than relay for ${to} (loss=${(probe.lossRate * 100).toFixed(1)}%, p95=${formatOptionalMs(probe.p95Ms)}, relayRtt=${formatOptionalMs(relayRtt)}); ${portalEligible ? "routing portal media over P2P while keeping non-portal streams on relay" : "keeping streams on relay"}`,
      );
      if (this.ws?.readyState === WebSocket.OPEN || portalEligible) {
        this.rehome(to, true);
      }
    }
  }

  private clearSpaceTimer(hostId: string): void {
    const t = this.spaceTimers.get(hostId);
    if (t) {
      clearTimeout(t);
      this.spaceTimers.delete(hostId);
    }
  }

  scheduleSpacesRefresh(hostId: string, delayMs = 0): void {
    if (this.closed) return;
    if (delayMs <= 0) {
      this.clearSpaceTimer(hostId);
      void this.refreshHostSpaces(hostId);
      return;
    }
    if (this.spaceTimers.has(hostId)) return;
    const t = setTimeout(() => {
      this.spaceTimers.delete(hostId);
      void this.refreshHostSpaces(hostId);
    }, delayMs);
    this.spaceTimers.set(hostId, t);
  }

  refreshHostSpaces(hostId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const dev = liveStore.get().devices[hostId];
    const hasOpenDirect = Boolean(this.direct.get(hostId)?.open);
    if (dev && !dev.online && !hasOpenDirect) return Promise.resolve();
    const epochAtStart = readCoalescer.readEpoch(hostId, "spaces.list");
    const inflight = this.spaceInflight.get(hostId) as (Promise<void> & { _epoch?: number }) | undefined;
    if (inflight && inflight._epoch === epochAtStart) return inflight;
    const spacesAtStart = liveStore.get().spaces[hostId];
    const job = (this.call(hostId, "spaces.list", {}, 10_000) as Promise<RpcResult<"spaces.list">>)
      .then((res) => {
        if (this.closed || readCoalescer.readEpoch(hostId, "spaces.list") !== epochAtStart) return;
        if (liveStore.get().spaces[hostId] !== spacesAtStart) return;
        if (!res || (res as { ok?: unknown }).ok === false || (res as { error?: unknown }).error || !Array.isArray(res.spaces)) return;
        if (res.spaces.some((sp) => !sp || typeof sp !== "object" || typeof sp.id !== "string" || !sp.id.trim() || typeof sp.name !== "string" || !sp.name.trim())) return;
        const reconciled = reconcileHostSpacesWithOptimistic(hostId, res.spaces);
        const sig = JSON.stringify(reconciled);
        if (JSON.stringify(liveStore.get().spaces[hostId] ?? null) === sig) { this.spaceSig.set(hostId, sig); return; }
        this.spaceSig.set(hostId, sig);
        liveStore.set((prev) => ({ ...prev, spaces: { ...prev.spaces, [hostId]: reconciled }, rev: prev.rev + 1 }));
      })
      .catch(() => {})
      .finally(() => { if (this.spaceInflight.get(hostId) === job) this.spaceInflight.delete(hostId); }) as Promise<void> & { _epoch?: number };
    job._epoch = epochAtStart;
    this.spaceInflight.set(hostId, job);
    return job;
  }

  private isRelayUp(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.welcomed;
  }

  private isVerifiedDirectSurviving(hostId: string): DirectLink | null {
    const link = this.direct.get(hostId);
    if (!link) return null;
    return shouldPreserveVerifiedDirectOnRelayHostOffline({
      open: link.open,
      linkKind: link.linkKind,
      healthy: link.isHealthyForRelayIndependence(),
    })
      ? link
      : null;
  }

  private closeDirectFor(to: string): void {
    const link = this.direct.get(to);
    if (link) {
      link.close();
    }
  }

  /**
   * The relay says a host went offline. Keep an open `127.0.0.1` loopback link or an independently
   * verified healthy direct link (`lan-p2p` / `vpn-p2p` / `webrtc-p2p`) alive and immediately poll
   * agents directly over that link.
   */
  private closeDirectForOfflineHost(to: string): void {
    const link = this.direct.get(to);
    if (!link) return;
    if (
      shouldPreserveVerifiedDirectOnRelayHostOffline({
        open: link.open,
        linkKind: link.linkKind,
        healthy: link.isHealthyForRelayIndependence(),
      })
    ) {
      logger.info("link", `relay reports ${to} offline; keeping healthy ${link.linkKind} direct link`);
      void this.pollHostAgentsOverDirect(to, link);
      return;
    }
    link.close();
  }

  /** Replaces the agents of one host (an `agents` frame from the relay, or a list read over a direct link). */
  private applyHostAgents(deviceId: string, agents: Agent[], fromDirect = false): void {
    const prev = liveStore.get();
    const prevList = prev.agents[deviceId];
    const surviving = !fromDirect && agents.length === 0 ? this.isVerifiedDirectSurviving(deviceId) : null;
    const guard = shouldVerifyDirectBeforeEmptyRelayAgents({
      fromDirect, incomingCount: agents.length, prevCount: prevList?.length ?? 0, survivingLinkKind: surviving?.linkKind ?? null,
    });
    if (guard.triggerDirectPoll && surviving) void this.pollHostAgentsOverDirect(deviceId, surviving, true);
    if (guard.skipEmptyApply) return;
    const nextList = reconcileAgentList(prevList, mergeOptimisticAgents(deviceId, agents));
    if (nextList !== prevList) {
      liveStore.set({ ...prev, agents: { ...prev.agents, [deviceId]: nextList }, rev: prev.rev + 1 });
    }
    const nextTopoSig = agentSpaceTopologySig(nextList);
    const topoChanged = this.spaceTopoSig.get(deviceId) !== nextTopoSig;
    this.spaceTopoSig.set(deviceId, nextTopoSig);
    if (prev.devices[deviceId]?.online !== false && (!prev.spaces[deviceId] || topoChanged)) {
      this.scheduleSpacesRefresh(deviceId, 500);
    }
  }

  /** Polls `agents.list` directly for a single host whose Relay push channel is absent, offline, or desynced. */
  private pollHostAgentsOverDirect(to: string, link: DirectLink, force = false): Promise<void> {
    if (this.closed || !link.open || this.directAgentsBusy.has(to)) return Promise.resolve();
    this.directAgentsBusy.add(to);
    return link
      .call("agents.list", { includeShells: true }, DIRECT_AGENTS_TIMEOUT_MS)
      .then((res) => {
        if (this.closed || this.direct.get(to) !== link) return;
        const agents = agentsFromDirectList(to, res);
        if (!agents) return;
        const accept = shouldAcceptDirectAgentsPollResult({
          force, relayUp: this.isRelayUp(), relayHostOnline: this.relayOnlineByHost.get(to),
          currentAgentCount: liveStore.get().agents[to]?.length ?? 0, incomingAgentCount: agents.length,
        });
        if (accept) this.applyHostAgents(to, agents, true);
      })
      .catch((e) => logger.debug("link.direct", `agents.list over direct link failed: ${(e as Error)?.message ?? String(e)}`))
      .finally(() => { this.directAgentsBusy.delete(to); });
  }

  /**
   * Agent changes reach the app as `agents` frames, and only the relay sends those. With the relay
   * away — or while a specific host is offline/desynced on the relay but alive on a verified direct link —
   * poll `agents.list` directly so agent lists never freeze or stay empty.
   */
  private pollAgentsOverDirect(): void {
    if (this.closed || this.direct.size === 0) return;
    const relayUp = this.isRelayUp();
    const hidden = isWindowEffectivelyHidden();
    const snapAgents = liveStore.get().agents;
    for (const [to, link] of this.direct) {
      const decision = shouldPollHostAgentsOverDirect({
        linkOpen: link.open, linkKind: link.linkKind, relayUp, windowHidden: hidden,
        relayHostOnline: this.relayOnlineByHost.get(to), currentAgentCount: snapAgents[to]?.length ?? 0,
      });
      if (decision.poll) void this.pollHostAgentsOverDirect(to, link, decision.force);
    }
  }

  /**
   * Single-flight cold-start bootstrap for the local loopback host: populates `devices[to]`,
   * `agents[to]`, `spaces[to]`, and `hasSnapshot: true` directly over `127.0.0.1` so localhost
   * becomes usable in <50ms even when the public Relay server is completely unreachable at startup.
   */
  private bootstrapLocalDirectHost(to: string, link: DirectLink): Promise<void> {
    if (this.closed || !link.open || link.linkKind !== "local") return Promise.resolve();
    const existing = this.localBootstrapInflight.get(to);
    if (existing) return existing;
    const job = (async () => {
      const [infoRes, agentsRes, spacesRes] = await Promise.allSettled([
        link.call("host.info", {}, LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS) as Promise<RpcResult<"host.info">>,
        link.call("agents.list", { includeShells: true }, LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS),
        link.call("spaces.list", {}, LOCAL_DIRECT_BOOTSTRAP_TIMEOUT_MS) as Promise<RpcResult<"spaces.list">>,
      ]);
      if (this.closed || this.direct.get(to) !== link) return;
      const info = infoRes.status === "fulfilled" ? infoRes.value : null;
      const agents = agentsRes.status === "fulfilled" ? agentsFromDirectList(to, agentsRes.value) : null;
      const spaces =
        spacesRes.status === "fulfilled" && Array.isArray(spacesRes.value?.spaces)
          ? spacesRes.value.spaces
          : null;
      if (!info && !agents && !spaces) return;
      const nowAt = Date.now();
      let reconciledAgents: Agent[] | null = null;
      liveStore.set((prev) => {
        const prevDev = prev.devices[to];
        const nextDev: Device = {
          id: to,
          name: info?.name || prevDev?.name || "本机",
          kind: "host",
          platform: info?.platform || prevDev?.platform || detectPlatform(),
          online: true,
          ...(info?.version ? { version: info.version } : prevDev?.version ? { version: prevDev.version } : {}),
          ...(info?.sources ? { sources: info.sources } : prevDev?.sources ? { sources: prevDev.sources } : {}),
          createdAt: prevDev?.createdAt ?? nowAt,
          lastSeenAt: nowAt,
        };
        let nextSpaces = prev.spaces;
        if (spaces) {
          this.spaceSig.set(to, JSON.stringify(spaces));
          nextSpaces = { ...prev.spaces, [to]: spaces };
        }
        let nextAgents = prev.agents;
        if (agents) {
          const nextList = reconcileAgentList(prev.agents[to], mergeOptimisticAgents(to, agents));
          reconciledAgents = nextList;
          if (nextList !== prev.agents[to]) {
            nextAgents = { ...prev.agents, [to]: nextList };
          }
        }
        const canMarkSnapshot = Boolean(agents) || prev.hasSnapshot || Object.keys(prev.agents).length > 0;
        return {
          ...prev,
          hasSnapshot: canMarkSnapshot,
          devices: { ...prev.devices, [to]: nextDev },
          agents: nextAgents,
          spaces: nextSpaces,
          rev: prev.rev + 1,
        };
      });
      if (reconciledAgents) {
        const nextTopoSig = agentSpaceTopologySig(reconciledAgents);
        const topoChanged = this.spaceTopoSig.get(to) !== nextTopoSig;
        this.spaceTopoSig.set(to, nextTopoSig);
        if (!liveStore.get().spaces[to] || topoChanged) {
          this.scheduleSpacesRefresh(to, 500);
        }
      }
      relayLifecycle?.maybeAutoUpgradeLocalHost();
    })()
      .catch((e) => {
        logger.debug("link.direct", `local direct bootstrap failed for ${to}: ${(e as Error)?.message ?? String(e)}`);
      })
      .finally(() => {
        if (this.localBootstrapInflight.get(to) === job) {
          this.localBootstrapInflight.delete(to);
        }
      });
    this.localBootstrapInflight.set(to, job);
    return job;
  }

  /** Dials (or keeps) this computer's own loopback link; needs no relay. */
  private tryLocalDirect(): void {
    if (this.closed || !native.available()) return;
    const localId = localHostIdStore.get();
    if (localId) {
      void this.tryDirect(localId, false);
      return;
    }
    void refreshLocalHostIdFast().then((id) => {
      if (id && !this.closed) void this.tryDirect(id, false);
    });
  }

  private tryDirectAll(now: boolean): void {
    if (this.closed) return;
    if (this.ws?.readyState !== WebSocket.OPEN) { this.tryLocalDirect(); return; }
    const localId = localHostIdStore.get(); const remoteIds: string[] = []; let triedLocal = false;
    for (const d of Object.values(liveStore.get().devices)) {
      if (d.kind !== "host") continue;
      if (localId !== null && d.id === localId) { triedLocal = true; void this.tryDirect(d.id, true); } else if (d.online) remoteIds.push(d.id);
    }
    const subIds = new Set([...this.subs.values()].map((s) => s.to));
    for (const item of prioritizeMultiHostDialOrder(remoteIds, { subscribedHostIds: subIds, netbirdKnownHostIds: this.netbirdKnownHosts })) void this.tryDirect(item.hostId, now);
    if (!triedLocal) this.tryLocalDirect();
  }
  private buildDirectHandlers() {
    return { onStream: (frame: ServerFrame) => this.onFrame(frame), onClose: (l: DirectLink) => this.directGone(l), onRtt: (l: DirectLink, rttMs: number) => this.directRttUpdated(l, rttMs), onDegraded: (l: DirectLink, reason: string) => this.directDegraded(l, reason), onStreamEligible: (l: DirectLink, reason: string) => this.directStreamEligible(l, reason), getRelayRttMs: () => liveStore.get().rttMs ?? null };
  }
  private sweepSilentDirectUpgrades(): void {
    if (this.closed || !this.isRelayUp() || desktopRouteMemory.getRoutePreference() === "relay_only") return;
    if (!this.silentUpgradeAbort || this.silentUpgradeAbort.signal.aborted) this.silentUpgradeAbort = new AbortController();
    const signal = this.silentUpgradeAbort.signal; const localId = localHostIdStore.get(); const now = Date.now();
    const subIds = new Set([...this.subs.values()].map((s) => s.to));
    const remoteHostIds = Object.values(liveStore.get().devices).filter((d) => d.kind === "host" && d.online && d.id !== localId && this.relayOnlineByHost.get(d.id) !== false && (subIds.has(d.id) || this.netbirdKnownHosts.has(d.id))).map((d) => d.id);
    if (remoteHostIds.length === 0) return;
    this.silentUpgrade.sweepHosts({
      remoteHostIds, subscribedHostIds: subIds, netbirdKnownHostIds: this.netbirdKnownHosts, maxPerSweep: REMOTE_DIRECT_CONCURRENCY, signal,
      isHostSkipped: (id) => { const st = this.directTry.get(id); const cur = this.direct.get(id); const connAt = liveStore.get().directMeta[id]?.connectedAt ?? 0; return Boolean(st?.busy || st?.next === Infinity || (!cur?.open && (subIds.has(id) || (st && now < st.next))) || (cur?.open && connAt > 0 && now - connAt < DIRECT_BACKGROUND_UPGRADE_INTERVAL_MS)); },
      getCurrentLink: (id) => this.direct.get(id), getRelayRttMs: () => liveStore.get().rttMs ?? null,
      dialTcpCandidate: (id, priority) => withDirectDialSlot(this.dialPool, { priority, signal }, async () => {
        if (this.closed || signal.aborted || !this.isRelayUp()) return null;
        const offer = (await this.relayCall(id, "direct.offer", {}, 6_000)) as DirectOffer;
        if (offerHasOverlayMeshEndpoint(offer)) this.netbirdKnownHosts.add(id);
        return this.closed || signal.aborted ? null : await DirectLink.open(id, offer, this.buildDirectHandlers(), { tcpOnly: true, quietProbe: true });
      }),
      onUnsupported: (id) => { const st = this.directTry.get(id) ?? { busy: false, next: 0, fails: 0, stallEvictions: 0, lastFailAt: 0, lastStallEvictAt: 0, lastPortalNudgeAt: 0, lastError: null }; st.next = Infinity; this.directTry.set(id, st); },
      onPromote: (to, link, prevLink, reason) => {
        if (this.closed || signal.aborted || !link.open) { link.close(); return; }
        const st = this.directTry.get(to); if (st) { st.fails = 0; st.next = 0; st.lastError = null; }
        if (link.meshProvider === "netbird") this.netbirdKnownHosts.add(to);
        this.fastReprobe.stop(to); this.direct.set(to, link); readCoalescer.resetHost(to); const nowAt = Date.now();
        liveStore.set((prev) => ({ ...prev, direct: { ...prev.direct, [to]: link.displayAddr }, directMeta: { ...prev.directMeta, [to]: { addr: link.displayAddr, linkKind: link.linkKind, ...(link.meshProvider ? { meshProvider: link.meshProvider } : {}), rttMs: link.getRttMs(), connectedAt: nowAt, lastError: null, lastAttemptAt: nowAt } } }));
        logger.info("link", `silent upgrade (${reason}) to ${liveStore.get().devices[to]?.name ?? to} via ${link.displayAddr}`);
        this.rehome(to, true); if (prevLink && prevLink !== link) prevLink.close();
      },
    });
  }

  forceDirectNow(to: string, manual = false): void {
    const existing = this.direct.get(to);
    if (existing?.open) {
      existing.pingNow();
      return;
    }
    const t = this.directTry.get(to);
    if (t) {
      if (!manual && Date.now() < t.next) return;
      if (!manual && t.fails > 0 && Date.now() - t.lastFailAt < MIN_FORCE_DIRECT_COOLDOWN_MS) return;
      if (manual) {
        t.hairpinBlockedUntil = 0; t.nativeUdpBlockedUntil = 0; t.nativeUdpStallEvictions = 0; t.stallEvictions = 0;
      }
      if (manual || t.next !== Infinity) t.next = 0;
    }
    this.tryDirect(to, manual);
  }

  /**
   * Polite proactive P2P probe invoked when opening a remote Portal viewport so video streaming can
   * upgrade off Relay once `PORTAL_DIRECT_REPROBE_COOLDOWN_MS` has elapsed since the last failure or
   * hard stall eviction, without weakening ordinary `device` frame stall backoff.
   */
  nudgeDirectForPortal(to: string): boolean {
    if (this.closed) return false;
    const existing = this.direct.get(to);
    if (existing?.open) {
      existing.pingNow();
      if (existing.transportKind === "webrtc" && existing.canHostStream("portal", liveStore.get().rttMs)) {
        this.rehome(to, true);
      }
      return false;
    }
    const relayUp = this.ws?.readyState === WebSocket.OPEN;
    const knownLocal = native.available() && localHostIdStore.get() === to;
    if (!relayUp && !knownLocal) return false;
    const now = Date.now();
    const t = this.directTry.get(to) ?? { busy: false, next: 0, fails: 0, stallEvictions: 0, lastFailAt: 0, lastStallEvictAt: 0, lastPortalNudgeAt: 0, lastError: null };
    this.directTry.set(to, t);
    const resetUdp = shouldResetNativeUdpBackoffOnRecovery({ hairpinBlockedUntil: t.hairpinBlockedUntil, nativeUdpBlockedUntil: t.nativeUdpBlockedUntil, now });
    if (resetUdp) { t.nativeUdpBlockedUntil = 0; t.nativeUdpStallEvictions = 0; }
    if (
      !shouldNudgeDirectForPortal({
        now, hasOpenDirect: false, busy: t.busy, nextAllowedAt: t.next, lastFailAt: t.lastFailAt,
        lastStallEvictAt: resetUdp ? 0 : t.lastStallEvictAt, lastPortalNudgeAt: t.lastPortalNudgeAt, hairpinBlockedUntil: t.hairpinBlockedUntil,
      })
    ) {
      return false;
    }
    t.lastPortalNudgeAt = now;
    t.next = 0;
    void this.tryDirect(to, false);
    return true;
  }

  private directRttUpdated(link: DirectLink, rttMs: number): void {
    if (this.direct.get(link.to) !== link) return;
    if (this.ws?.readyState === WebSocket.OPEN && isWanP2pDirectLink(link.linkKind, link.transportKind) && isDirectRttWorseThanRelay(rttMs, liveStore.get().rttMs)) {
      if (!this.relayPref.shouldPreferRelay(link.to, link.linkId)) {
        logger.warn("link", `${link.linkKind} RTT (${rttMs}ms) > 3x relay RTT (${liveStore.get().rttMs}ms) for ${link.to}; routing session/control traffic over relay`);
      }
      this.relayPref.markPreferRelay(link.to, link.linkId, "rtt>3x-relay");
      this.rehome(link.to, false);
    }
    liveStore.set((prev) => {
      const cur = prev.directMeta[link.to];
      if (cur && cur.rttMs === rttMs && cur.addr === link.displayAddr && cur.linkKind === link.linkKind && cur.meshProvider === link.meshProvider) return prev;
      return {
        ...prev,
        directMeta: { ...prev.directMeta, [link.to]: { addr: link.displayAddr, linkKind: link.linkKind, ...(link.meshProvider ? { meshProvider: link.meshProvider } : {}), rttMs, connectedAt: cur?.connectedAt ?? Date.now(), lastError: null, lastAttemptAt: cur?.lastAttemptAt ?? Date.now() } },
        hostProbeRttMs: { ...prev.hostProbeRttMs, [link.to]: rttMs },
      };
    });
  }

  private tryDirect(to: string, now: boolean): Promise<DirectLink | null> {
    if (this.closed) return Promise.resolve(null);
    const existing = this.direct.get(to);
    if (existing?.open) return Promise.resolve(existing);
    const relayUp = this.ws?.readyState === WebSocket.OPEN;
    const knownLocal = native.available() && localHostIdStore.get() === to;
    // Without the relay only this computer's own hostd is reachable (loopback bootstrap).
    if ((!relayUp && !knownLocal) || (!knownLocal && desktopRouteMemory.getRoutePreference() === "relay_only")) return Promise.resolve(null);
    const t = this.directTry.get(to) ?? { busy: false, next: 0, fails: 0, stallEvictions: 0, lastFailAt: 0, lastStallEvictAt: 0, lastPortalNudgeAt: 0, lastError: null };
    this.directTry.set(to, t);
    if (t.busy) return this.directInflight.get(to) ?? Promise.resolve(null);
    if (t.next === Infinity || (!now && Date.now() < t.next)) return Promise.resolve(null);
    if (now) {
      // Explicit network change, host online transition, or manual retry clears cooldowns & resets ladder.
      t.hairpinBlockedUntil = 0; t.nativeUdpBlockedUntil = 0; t.nativeUdpStallEvictions = 0;
      if (t.fails > 0 || t.stallEvictions > 0) {
        t.fails = 0; t.stallEvictions = 0; t.next = 0; t.lastError = null;
      }
    }
    t.busy = true;
    let job: Promise<DirectLink | null> | null = null;
    job = (async (): Promise<DirectLink | null> => {
      let release: (() => void) | null = null;
      try {
        const localId = localHostIdStore.get() ?? (await refreshLocalHostIdFast());
        const preferLoopback = localId !== null && localId === to;
        if (!preferLoopback && desktopRouteMemory.getRoutePreference() === "relay_only") return null;
        if (!preferLoopback) {
          const isHigh = now || [...this.subs.values()].some((s) => s.to === to);
          release = await this.dialPool.acquire(isHigh ? "high" : "normal");
          if (!release || this.closed || this.ws?.readyState !== WebSocket.OPEN) return null;
          if (this.relayOnlineByHost.get(to) === false) return null;
        }
        const handlers = this.buildDirectHandlers();
        let link: DirectLink | null = null;
        let localBootstrapErr: unknown = null;
        if (preferLoopback && native.available()) {
          // Zero relay dependency: 0600 bootstrap file with one fast 250ms re-read retry for hostd restarts/token rotations.
          const res = await openLocalDirectWithFastRetry({
            to, isClosed: () => this.closed,
            readBootstrap: () => native.localDirectBootstrap(),
            openLocal: (boot) => DirectLink.openLocal(to, boot, settingsStore.get().deviceId || "local-desktop", handlers),
            retryOnMissingBootstrap: this.localOnly || this.ws?.readyState !== WebSocket.OPEN,
            onAttemptError: (e, n) => logger.debug("link.direct", `loopback bootstrap dial #${n} failed: ${(e as Error)?.message ?? String(e)}`),
          });
          link = res.link; localBootstrapErr = res.error;
        }
        if (!link) {
          if (!shouldFallbackToRelayOfferOnLocalDialFail({
            preferLoopback, relayUp: this.ws?.readyState === WebSocket.OPEN, relayHostOnline: this.relayOnlineByHost.get(to), localBootstrapDialFailed: Boolean(localBootstrapErr),
          })) {
            throw localBootstrapErr instanceof Error ? localBootstrapErr : new RelayError("offline", "本机直连暂时未响应，正在重试 127.0.0.1");
          }
          const skipDirectOffer = !preferLoopback && !native.available() && isHttpsOrigin();
          const offer = skipDirectOffer ? null : ((await this.relayCall(to, "direct.offer", {}, 8_000)) as DirectOffer);
          if (offerHasOverlayMeshEndpoint(offer)) { t.hasNetBirdCandidate = true; this.netbirdKnownHosts.add(to); }
          if (this.closed) return null;
          // Local host MUST strictly stay on 127.0.0.1 loopback — never signal WebRTC STUN/ICE for localhost.
          const suppressRtcHairpin = shouldSuppressWebRtcForHairpin(t.hairpinBlockedUntil, Date.now());
          const suppressNativeUdp = shouldSuppressNativeUdpForStall(t.nativeUdpBlockedUntil, Date.now());
          const signalWebRtc = (preferLoopback || suppressRtcHairpin) ? undefined : (webrtcOffer: WebRtcOfferParams) =>
            this.relayCall(to, "webrtc.offer", webrtcOffer, WEBRTC_SIGNAL_TIMEOUT_MS) as Promise<WebRtcAnswerResult>;
          const signalUdpPunch = (preferLoopback || suppressNativeUdp) ? undefined : (punchParams: DirectUdpPunchParams) =>
            this.relayCall(to, "direct.udp_punch", punchParams, DIRECT_UDP_PUNCH_RPC_TIMEOUT_MS) as Promise<DirectUdpPunchResult>;
          link = await DirectLink.open(to, offer, handlers, { preferLoopback, signalWebRtc, signalUdpPunch, quietProbe: !preferLoopback && t.fails > 0, relayStunUrls: this.relayStunUrls });
        }
        if (this.closed) { link.close(); return null; }
        if (link.transportKind !== "webrtc") t.fails = 0;
        t.next = 0; t.lastError = null; this.fastReprobe.stop(to);
        this.direct.set(to, link);
        readCoalescer.resetHost(to);
        const nowAt = Date.now();
        liveStore.set((prev) => ({
          ...prev, direct: { ...prev.direct, [to]: link.displayAddr },
          directMeta: { ...prev.directMeta, [to]: { addr: link.displayAddr, linkKind: link.linkKind, ...(link.meshProvider ? { meshProvider: link.meshProvider } : {}), rttMs: link.getRttMs(), connectedAt: nowAt, lastError: null, lastAttemptAt: nowAt } },
        }));
        logger.info("link", `direct link to ${liveStore.get().devices[to]?.name ?? to} via ${link.displayAddr}`);
        if (link.linkKind === "local") {
          const snap = liveStore.get();
          if (shouldBootstrapLocalDirectOnOpen({
            linkKind: link.linkKind, relayUp: this.isRelayUp(), hasSnapshot: snap.hasSnapshot,
            deviceOnline: Boolean(snap.devices[to]?.online), relayHostOnline: this.relayOnlineByHost.get(to),
            currentAgentCount: snap.agents[to]?.length ?? 0,
          })) void this.bootstrapLocalDirectHost(to, link);
        }
        if (link.transportKind === "webrtc") void this.verifyWebRtcBeforeRehome(to, link);
        else this.rehome(to);
        return link;
      } catch (e) {
        t.fails += 1;
        t.lastFailAt = Date.now();
        const errMsg = (e as Error)?.message ?? String(e);
        const level = directFailureLogLevel(t.fails, errMsg, t.lastError);
        t.lastError = errMsg;
        const isLocal = localHostIdStore.get() === to;
        logger[level]("link.direct", `direct attempt #${t.fails} to ${liveStore.get().devices[to]?.name ?? to} failed: ${errMsg}`);
        liveStore.set((prev) => ({
          ...prev,
          directMeta: {
            ...prev.directMeta,
            [to]: {
              addr: prev.directMeta[to]?.addr ?? (isLocal ? "127.0.0.1" : ""),
              linkKind: prev.directMeta[to]?.linkKind ?? (isLocal ? "local" : "webrtc-p2p"),
              rttMs: null,
              lastError: errMsg,
              lastAttemptAt: t.lastFailAt,
            },
          },
        }));
        if (e instanceof RelayError && (e.code === "unsupported" || e.code === "forbidden")) t.next = Infinity;
        else {
          t.next = Date.now() + computeSmartDirectRetryBackoffMs({ fails: t.fails, isLocal, hasNetBirdCandidate: Boolean(t.hasNetBirdCandidate || this.netbirdKnownHosts.has(to)) });
          if (!isLocal && t.fails <= 3) this.fastReprobe.schedule(to, () => { void this.tryDirect(to, false); }, () => !this.closed && !this.direct.get(to)?.open && this.isRelayUp() && this.relayOnlineByHost.get(to) !== false);
        }
        return null;
      } finally {
        release?.();
        t.busy = false;
        if (this.directInflight.get(to) === job) {
          this.directInflight.delete(to);
        }
      }
    })();
    this.directInflight.set(to, job);
    return job;
  }

  private directGone(link: DirectLink): void {
    if (this.direct.get(link.to) !== link) return;
    this.direct.delete(link.to);
    const noRelayRoute = this.localOnly || !this.isRelayUp() || this.relayOnlineByHost?.get(link.to) === false;
    liveStore.set((prev) => {
      const direct = { ...prev.direct }; delete direct[link.to];
      const directMeta = { ...prev.directMeta };
      if (directMeta[link.to]) directMeta[link.to] = { ...directMeta[link.to]!, rttMs: null, lastAttemptAt: Date.now() };
      const curDev = prev.devices[link.to];
      if (noRelayRoute && curDev?.online) {
        return { ...prev, direct, directMeta, devices: { ...prev.devices, [link.to]: { ...curDev, online: false } }, rev: prev.rev + 1 };
      }
      return { ...prev, direct, directMeta };
    });
      if (this.closed) return;
      const t = this.directTry.get(link.to);
      const isLocal = link.linkKind === "local" || localHostIdStore.get() === link.to;
      if (link.wasEvictedForStall && link.transportKind === "webrtc" && !link.wasSleepGap) {
        const state = t ?? { busy: false, next: 0, fails: 0, stallEvictions: 0, lastFailAt: 0, lastStallEvictAt: 0, lastPortalNudgeAt: 0, lastError: null };
        if (!t) this.directTry.set(link.to, state);
      const healthyStableReset =
        Boolean(link.hasProvenHealthyTraffic) &&
        typeof link.connectedDurationMs === "number" &&
        link.connectedDurationMs >= REMOTE_STABLE_CLOSE_RESET_MS;
      if (healthyStableReset) {
        state.fails = 0;
      }
      const prevEvictions =
        healthyStableReset || link.connectedDurationMs > WEBRTC_STALL_RESET_AFTER_CONNECTED_MS
          ? 0
          : state.stallEvictions;
      const nextEvictions = prevEvictions + 1;
      const backoffMs = computeWebRtcStallEvictionBackoffMs({
        nextEvictions,
        hasProvenHealthyTraffic: Boolean(link.hasProvenHealthyTraffic),
        lastEvictReason: link.lastEvictReason ?? null,
        udpLossRate: typeof link.getUdpLossRate === "function" ? link.getUdpLossRate() : 0,
        rttMs: typeof link.getRttMs === "function" ? link.getRttMs() : null,
        lastBurstProbeP95Ms:
          typeof link.getLastBurstProbeP95Ms === "function" ? link.getLastBurstProbeP95Ms() : null,
      });
      const evictedAt = Date.now();
      logger.warn("link", `direct link evicted for stall (${link.to}), staying on relay for ${Math.round(backoffMs / 1000)}s`);
      state.stallEvictions = nextEvictions;
      state.lastStallEvictAt = evictedAt;
      const isHairpinEvict = isProxyHairpinEvictReason(link.lastEvictReason);
      if (isHairpinEvict) state.hairpinBlockedUntil = evictedAt + backoffMs;
      if (state.next !== Infinity) {
        state.next = evictedAt + (isHairpinEvict && native.available() ? Math.min(backoffMs, REMOTE_CLOSE_RETRY_MS) : backoffMs);
      }
    } else if (link.wasEvictedForStall && link.linkKind === "native-udp-p2p" && !link.wasSleepGap) {
      const state = t ?? { busy: false, next: 0, fails: 0, stallEvictions: 0, lastFailAt: 0, lastStallEvictAt: 0, lastPortalNudgeAt: 0, lastError: null };
      if (!t) this.directTry.set(link.to, state);
      const evictedAt = Date.now();
      const { backoffMs: udpBackoffMs, effectiveEvictions } = computeNativeUdpTransientStallBackoffMs({
        evictions: (state.nativeUdpStallEvictions ?? 0) + 1,
        connectedDurationMs: link.connectedDurationMs,
        hasProvenHealthyTraffic: Boolean(link.hasProvenHealthyTraffic),
        recentStallEvictGapMs: state.lastStallEvictAt > 0 ? evictedAt - state.lastStallEvictAt : undefined,
      });
      state.nativeUdpStallEvictions = effectiveEvictions; state.nativeUdpBlockedUntil = evictedAt + udpBackoffMs; state.lastStallEvictAt = evictedAt;
      logger.warn("link", `native-udp-p2p evicted for stall (${link.to}), suppressing UDP for ${Math.round(udpBackoffMs / 1000)}s and allowing WebRTC fallback`);
      if (state.next !== Infinity) state.next = evictedAt + REMOTE_CLOSE_RETRY_MS;
    } else if (isLocal) {
      logger.info("link", `local loopback link closed (${link.to}), redialing 127.0.0.1`);
      prepareLocalLoopbackDirectGoneState(t);
      if (this.localRetryTimer) clearTimeout(this.localRetryTimer);
      this.localRetryTimer = setTimeout(() => { this.localRetryTimer = null; if (!this.closed) this.tryLocalDirect(); }, LOCAL_LOOPBACK_REDIAL_DELAY_MS);
    } else {
      const durationMs = link.connectedDurationMs;
      const isShortLivedWebRtc =
        link.transportKind === "webrtc" &&
        typeof durationMs === "number" &&
        durationMs < REMOTE_STABLE_CLOSE_RESET_MS;
      if (t && isShortLivedWebRtc) {
        t.fails += 1;
        t.lastFailAt = Date.now();
        const backoffMs = remoteDirectRetryBackoffMs(t.fails);
        logger.warn(
          "link",
          `direct webrtc link closed after ${durationMs}ms (${link.to}), backing off ${Math.round(backoffMs / 1000)}s (fails=${t.fails})`,
        );
        if (t.next !== Infinity) t.next = Date.now() + backoffMs;
      } else {
        logger.info("link", `direct link closed (${link.to}), using relay`);
        if (t) {
          if (typeof durationMs === "number" && durationMs >= REMOTE_STABLE_CLOSE_RESET_MS) {
            t.fails = 0;
            t.stallEvictions = 0;
          }
          if (t.next !== Infinity) t.next = Date.now() + REMOTE_CLOSE_RETRY_MS;
        }
      }
    }
    for (const s of this.subs.values()) {
      if (s.to === link.to && s.via === link) {
        s.needsFullResync = true;
        s.lastTermSeq = undefined;
        s.openRequestedWsGen = undefined;
      }
    }
    this.rehome(link.to);
  }

  private relayCall(to: string, method: RpcMethod, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new RelayError("offline", "当前未连上服务器"));
    }
    const id = `r${++this.seq}`;
    const startedAt = Date.now();
    const ackBudget = portalFrameAckBudgetMs(method, params, "relay");
    if (ackBudget !== null) timeoutMs = Math.min(timeoutMs, ackBudget);
    return new Promise((resolve, reject) => {
      let dueAt = startedAt + timeoutMs;
      let wakeExtended = false;
      const entry: PendingRpc = {
        resolve,
        reject,
        timer: 0 as unknown as ReturnType<typeof setTimeout>, method,
      };
      const onTimeout = () => {
        if (this.pending.get(id) !== entry) return;
        const firedAt = Date.now();
        if (ackBudget === null && directRpcTimeoutVerdict({ firedAt, dueAt, wakeExtended }) === "extend_wake_grace") {
          const overrunS = Math.max(1, Math.round((firedAt - dueAt) / 1000));
          wakeExtended = true;
          dueAt = firedAt + DIRECT_RPC_WAKE_GRACE_MS;
          logger.info(
            "link",
            `relay ${method} timer delayed by ${overrunS}s (timers throttled); granting ${DIRECT_RPC_WAKE_GRACE_MS}ms wake grace`,
          );
          entry.timer = setTimeout(onTimeout, DIRECT_RPC_WAKE_GRACE_MS);
          return;
        }
        this.pending.delete(id);
        reject(new RelayError("timeout", "电脑久久没有响应", true, wakeExtended || undefined));
      };
      entry.timer = setTimeout(onTimeout, timeoutMs);
      this.pending.set(id, entry);
      if (!this.send({ type: "rpc", id, to, method, params })) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new RelayError("offline", "连接刚断开了"));
      }
    });
  }

  async call(to: string, method: RpcMethod, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    if (isCacheableUnsupportedProbeMethod(method) && this.unsupportedMethodsByHost.get(to)?.has(method)) {
      throw new RelayError("unsupported", `主机版本较旧，不支持 ${method}`);
    }
    const recordUnsupportedIfNeeded = (err: unknown): void => {
      if (!isCacheableUnsupportedProbeMethod(method)) return;
      const code = (err as { code?: unknown })?.code;
      const msg = String((err as { message?: unknown })?.message ?? "");
      if (code === "unsupported" || /unknown method/i.test(msg)) {
        let set = this.unsupportedMethodsByHost.get(to);
        if (!set) {
          set = new Set();
          this.unsupportedMethodsByHost.set(to, set);
        }
        set.add(method);
      }
    };
    const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    const t0 = nowMs();
    const elapsed = (since = t0) => nowMs() - since;
    const signalingMethod = method === "direct.offer" || method === "webrtc.offer" || method === "direct.udp_punch";
    const localId = localHostIdStore.get();
    const isLocalTarget = localId !== null && localId === to;
    if (isLocalTarget && native.available() && !signalingMethod && !this.direct.get(to)?.open) {
      // Wait for 127.0.0.1 loopback (brief when relay is up, generous when offline/localOnly) so local RPCs never fail on unreachable relay.
      const waitCap = computeLocalDirectWaitCapMs({ relayReady: this.ws?.readyState === WebSocket.OPEN, localOnly: this.localOnly, timeoutMs });
      const dial = this.tryDirect(to, true);
      let waitTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([dial.catch(() => null), new Promise<null>((resolve) => { waitTimer = setTimeout(() => resolve(null), waitCap); })]);
      if (waitTimer) clearTimeout(waitTimer);
    }
    const link = this.direct.get(to);
    const hostRelayReachable = isHostReachableViaRelay(this.ws?.readyState === WebSocket.OPEN, this.relayOnlineByHost?.get(to));
    const relayRtt = liveStore.get().rttMs;
    const isFileTransferMethod = WEBRTC_FILE_TRANSFER_METHODS.has(method);
    const avoidWebRtcBulkOnRpc = hostRelayReachable && link?.transportKind === "webrtc" && (method === "terminal.put" || method === "terminal.putChunk");
    const bypassCongestedDirect = Boolean(hostRelayReachable && link?.open && (isFileTransferMethod ? link.isDegradedForFileTransfer(relayRtt) : link.isCongested()));
    const webRtcDegraded = Boolean(hostRelayReachable && link?.open && link.transportKind === "webrtc" && (isFileTransferMethod ? link.isDegradedForFileTransfer(relayRtt) : link.isDegradedForInteractive(relayRtt)));
    const wanP2pPreferRelay = Boolean(!isFileTransferMethod && hostRelayReachable && link?.open && isWanP2pDirectLink(link.linkKind, link.transportKind) && (this.relayPref.shouldPreferRelay(to, link.linkId) || isDirectRttWorseThanRelay(link.getRttMs(), relayRtt)));
    const route = chooseRpcRoute({
      linkOpen: Boolean(link?.open), relayReady: hostRelayReachable, signalingMethod,
      preferRelay: avoidWebRtcBulkOnRpc || bypassCongestedDirect || webRtcDegraded || wanP2pPreferRelay,
    });
    if (route === "relay" || !link) {
      if (shouldNudgeDirectForRemoteRpc({ isLocalTarget, method, signalingMethod, relayUp: hostRelayReachable, hasOpenDirect: Boolean(link?.open) })) this.nudgeDirectForPortal(to);
      try { const out = await this.relayCall(to, method, params, timeoutMs);
        const dur = elapsed();
        recordClientRpcSample(method, dur, false, true, { local: isLocalTarget, linkKind: "relay", timerThrottled: dur > timeoutMs + DIRECT_RPC_TIMER_GAP_MS });
        return out;
      } catch (err) {
        const dur = elapsed();
        const timerThrottled = (err instanceof RelayError && Boolean(err.timerThrottled)) || dur > timeoutMs + DIRECT_RPC_TIMER_GAP_MS;
        recordClientRpcSample(method, dur, false, false, { local: isLocalTarget, linkKind: "relay", timerThrottled });
        recordUnsupportedIfNeeded(err);
        throw err;
      }
    }
    const baseDirectTimeoutMs = resolveDirectCallTimeoutMs(link.transportKind, method, params, timeoutMs, hostRelayReachable, link.linkKind);
    const wanTimeoutMs = isWanUdpDirectLinkKind(link.linkKind, link.transportKind)
      ? resolveReadRpcWebRtcTimeoutMs(method, baseDirectTimeoutMs, hostRelayReachable, false)
      : baseDirectTimeoutMs;
    const directTimeoutMs = resolveSessionControlDirectTimeoutMs({
      linkKind: link.linkKind, transportKind: link.transportKind, method, baseTimeoutMs: wanTimeoutMs, relayReady: hostRelayReachable,
    });
    try {
      const out = await link.call(method, params, directTimeoutMs);
      const dur = elapsed();
      recordClientRpcSample(method, dur, true, true, {
        local: isLocalTarget,
        linkKind: link.linkKind,
        timerThrottled: dur > directTimeoutMs + DIRECT_RPC_TIMER_GAP_MS,
      });
      return out;
    } catch (err: unknown) {
      const directElapsedMs = elapsed();
      const timerThrottled =
        (err instanceof DirectError && Boolean(err.timerThrottled)) ||
        directElapsedMs > directTimeoutMs + DIRECT_RPC_TIMER_GAP_MS;
      recordClientRpcSample(method, directElapsedMs, true, false, {
        local: isLocalTarget,
        linkKind: link.linkKind,
        timerThrottled,
      });
      if (!(err instanceof DirectError)) {
        throw err;
      }
      const hostRelayNow = isHostReachableViaRelay(this.ws?.readyState === WebSocket.OPEN, this.relayOnlineByHost?.get(to));
      if (err.code === "timeout" && shouldTriggerInstantSessionFailoverOnTimeout({ linkKind: link.linkKind, transportKind: link.transportKind, method, relayReady: hostRelayNow, timerThrottled })) {
        this.relayPref.markPreferRelay(to, link.linkId, `${method}:timeout`);
        this.rehome(to, false);
      }
      if (
        canFailoverDirectToRelayNow({
          relayReady: hostRelayNow,
          localOnly: this.localOnly,
          shouldFailover: shouldFailoverDirectErrorToRelay({
            linkKind: link.linkKind, linkOpen: link.open, method,
            errCode: err.code, errUncertain: err.uncertain, safeToRetry: isSafeToRetryOnRelay(method, params),
          }),
        })
      ) {
        const failoverTimeoutMs = computeRelayFailoverTimeoutMs({
          method,
          requestedTimeoutMs: timeoutMs,
          directElapsedMs,
          timerThrottled,
        });
        logger[timerThrottled ? "info" : "warn"](
          "link.direct",
          `${method} ${err.code} on ${link.displayAddr} (${Math.round(directElapsedMs)}ms${timerThrottled ? ", timer throttled" : ""}); failing over to relay`,
        );
        const fallbackT0 = nowMs();
        try {
          const fallback = await this.relayCall(to, method, params, failoverTimeoutMs);
          recordClientRpcSample(method, elapsed(fallbackT0), false, true, { local: isLocalTarget, linkKind: "relay" });
          return fallback;
        } catch (err2) {
          const fallbackDur = elapsed(fallbackT0);
          const fallbackThrottled =
            (err2 instanceof RelayError && Boolean(err2.timerThrottled)) ||
            fallbackDur > failoverTimeoutMs + DIRECT_RPC_TIMER_GAP_MS;
          recordClientRpcSample(method, fallbackDur, false, false, {
            local: isLocalTarget,
            linkKind: "relay",
            timerThrottled: fallbackThrottled,
          });
          throw err2;
        }
      }
      recordUnsupportedIfNeeded(err);
      throw new RelayError(err.code, err.message, err.uncertain, timerThrottled || undefined);
    }
  }

  measureRelayRtt(timeoutMs = 4_000): Promise<number | null> {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (val: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        const idx = this.pongWaiters.indexOf(done);
        if (idx >= 0) this.pongWaiters.splice(idx, 1);
        done(null);
      }, timeoutMs);
      this.pongWaiters.push(done);
      this.ping(PONG_TIMEOUT_MS, "pong timeout");
    });
  }

  async measureHostRtt(hostId: string, timeoutMs = 4_000): Promise<{ rttMs: number | null; via: "direct" | "relay" }> {
    const link = this.direct.get(hostId);
    if (link?.open) {
      const rtt = await link.measureRtt(timeoutMs);
      if (rtt !== null) {
        return { rttMs: rtt, via: "direct" };
      }
    }
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      return { rttMs: null, via: "relay" };
    }
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    try {
      await this.relayCall(hostId, "host.info", {}, timeoutMs);
      const rttMs = Math.max(1, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0));
      liveStore.set((prev) => ({
        ...prev,
        hostProbeRttMs: { ...prev.hostProbeRttMs, [hostId]: rttMs },
      }));
      return { rttMs, via: "relay" };
    } catch {
      return { rttMs: null, via: "relay" };
    }
  }

  directLink(to: string): DirectLink | null {
    const link = this.direct.get(to);
    return link?.open ? link : null;
  }

  directEndpoint(to: string): { addr: string; port: number } | null {
    return resolveDirectHttpEndpoint(this.direct.get(to));
  }

  /**
   * Returns a unique identity token for the exact transport path that interactive RPCs
   * (such as `terminal.input`) will currently use for `to`:
   * - `"relay:<wsGen>"` when routed through the Relay TCP WebSocket (including degraded WebRTC failover)
   * - `"ws:<linkId>"` when routed through a direct TCP WebSocket (`local` / `lan-p2p` / `vpn-p2p`)
   * - `"webrtc:<linkId>"` when routed through an active, healthy WebRTC DataChannel
   * - `"none"` when neither Relay nor DirectLink is open
   */
  interactiveRpcRoute(to: string): string {
    const link = this.direct.get(to);
    const relayReady = this.ws?.readyState === WebSocket.OPEN;
    const bypassCongestedDirect = Boolean(relayReady && link?.open && link.isCongested());
    const bypassDegradedWebRtc = Boolean(
      relayReady &&
        link?.open &&
        link.transportKind === "webrtc" &&
        link.isDegradedForInteractive(liveStore.get().rttMs),
    );
    const route = chooseRpcRoute({
      linkOpen: Boolean(link?.open),
      relayReady,
      signalingMethod: false,
      preferRelay: bypassCongestedDirect || bypassDegradedWebRtc,
    });
    if (route === "relay" || !link) {
      return relayReady ? `relay:${this.wsGen}` : "none";
    }
    return `${link.transportKind}:${link.linkId}`;
  }

  subscribe(to: string, stream: StreamKind, params: unknown, onEvent: StreamCb, onState?: StreamCb): () => void {
    const id = `s${++this.seq}`;
    const link = this.direct.get(to);
    const via = this.canHostStreamsOnDirect(link, stream) ? link : undefined;
    if (!via && native.available() && localHostIdStore.get() === to) {
      this.tryLocalDirect();
    }
    const sub: Sub = { id, to, stream, params, onEvent, onState, via };
    this.subs.set(id, sub);
    if (sub.via || this.ws?.readyState === WebSocket.OPEN) {
      this.openStream(sub);
    }
    return () => {
      const activeId = sub.id;
      const cur = this.subs.get(activeId);
      if (cur !== sub) return;
      if (sub.bindRetryTimer) { clearTimeout(sub.bindRetryTimer); sub.bindRetryTimer = undefined; }
      this.subs.delete(activeId);
      this.streamCursors.delete(activeId);
      if (sub.via) sub.via.unsubscribe(activeId);
      else if (this.ws?.readyState === WebSocket.OPEN) {
        this.send({ type: "stream_unsubscribe", id: activeId, to });
      }
    };
  }

  refreshNotify(): void {
    if (settingsStore.get().notifications) {
      if (!this.notifyWs) this.openNotify();
    } else {
      this.closeNotifySocket();
    }
  }

  /** "立即重连": try now instead of waiting for the backoff. */
  retryNow(): void {
    this.backoff = 1000;
    this.wake("user asked to reconnect");
  }

  /** Sends a lightweight, privacy-safe `viewer_activity` presence frame over the active relay WS. */
  sendViewerActivity(frame: Omit<ViewerActivityFrame, "type">): boolean {
    if (this.closed || !this.welcomed) return false;
    return this.send({
      type: "viewer_activity",
      ...frame,
    });
  }

  close(): void {
    this.closed = true;
    this.clearPong(); this.silentUpgradeAbort?.abort(); this.silentUpgradeAbort = null;
    if (this.initPingTimer) {
      clearTimeout(this.initPingTimer);
      this.initPingTimer = null;
    }
    for (const w of this.pongWaiters.splice(0)) w(null);
    this.relayOnlineByHost.clear(); this.relayStunUrls = [];
    this.unsupportedMethodsByHost.clear();
    this.localBootstrapInflight.clear();
    this.relayPref.clear(); this.fastReprobe.stopAll(); this.silentUpgrade.clear(); this.netbirdKnownHosts.clear(); this.streamCursors.clear(); this.resyncInflight.clear();
    for (const s of this.subs.values()) if (s.bindRetryTimer) clearTimeout(s.bindRetryTimer);
    this.subs.clear(); this.directTry.clear(); this.spaceInflight.clear(); this.directAgentsBusy.clear();
    for (const d of [...this.direct.values()]) d.close();
    this.direct.clear();
    for (const t of this.spaceTimers.values()) clearTimeout(t);
    this.spaceTimers.clear();
    this.spaceSig.clear();
    this.spaceTopoSig.clear();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.localRetryTimer) {
      clearTimeout(this.localRetryTimer);
      this.localRetryTimer = null;
    }
    this.directInflight.clear();
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.directAgentsTimer) clearInterval(this.directAgentsTimer);
    this.offWake();
    this.offLocalHostId();
    this.offClientConfig();
    if (typeof window !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisible);
      window.removeEventListener("focus", this.onFocus);
      window.removeEventListener("online", this.onOnline);
      window.removeEventListener("offline", this.onOffline);
    }
    if (this.ws) this.ws.onopen = this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
    this.ws?.close(1000, "bye");
    this.ws = null;
    this.closeNotifySocket();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RelayError("offline", "已断开连接", true));
    }
    this.pending.clear();
  }
}

let activeClient: SocketClient | null = null;
let currentToken: string | null = null;
let currentServer: string | null = null;

export function getActiveToken(server?: string | null): string | null {
  return server !== undefined && (!server || !currentServer || normalizeServer(server) !== normalizeServer(currentServer)) ? null : currentToken;
}

export function startRelayLink(server: string, token: string): void {
  if (typeof isTrialIsolatedRuntime === "function" && isTrialIsolatedRuntime() && !isTrialAllowedServer(server)) {
    stopRelayLink();
    return;
  }
  const prevServer = currentServer;
  stopRelayLink();
  if (prevServer && prevServer !== server) {
    clearSoundEventGateScope(normalizeSoundGateScope(prevServer, settingsStore.get().deviceId));
  }
  currentToken = token;
  currentServer = server;
  if (typeof setFullFileReadViewerScope === "function") setFullFileReadViewerScope(buildFullFileReadViewerScope(server, token, settingsStore.get().deviceId));
  if (isMockServer(server)) {
    registerWebLogUploader(null);
    mockApi.connect();
    void Promise.resolve().then(() => relayLifecycle?.hydrateAssistantOnWelcome?.()).catch(() => {});
    return;
  }
  activeClient = new SocketClient(server, token);
  const logDestKey = `${normalizeServer(server)}|${settingsStore.get().deviceId || ""}`;
  registerWebLogUploader(async (entries) => {
    try {
      const plat = detectPlatform(), ver = appVersion();
      const res = await fetch(`${normalizeServer(server)}/v1/logs`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(ver ? { "x-pocket-app-version": ver } : {}) },
        body: JSON.stringify({ entries: entries.map((e) => ({ ...e, ...(e.platform ? {} : { platform: plat }), ...(e.appVersion || !ver ? {} : { appVersion: ver }) })) }),
      });
      if (res.ok) {
        const body = typeof res.json === "function" ? ((await res.json().catch(() => null)) as { ok?: unknown; stored?: unknown } | null) : null;
        if (body && (body.ok === false || (typeof body.stored === "number" && entries.length > 0 && body.stored < entries.length))) return { ok: false, status: res.status, retryable: true };
        return { ok: true };
      }
      if (res.status === 404) return { ok: false, status: 404, unsupported: true };
      const retryAfterSec = Number(res.headers?.get?.("retry-after") ?? "");
      const retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
      return { ok: false, status: res.status, retryable: res.status === 429 || res.status === 408 || res.status === 401 || res.status === 403 || res.status === 413 || res.status >= 500, ...(retryAfterMs ? { retryAfterMs } : {}) };
    } catch { return { ok: false, retryable: true }; }
  }, { destKey: logDestKey });
}

/**
 * Starts a local-loopback-only client when remote relay auth/connection is unavailable on Desktop
 * startup so local Mac spaces, terminals, and agents remain immediately usable with zero relay dependency.
 */
export function startLocalDirectOnly(): void {
  if (isTrialIsolatedRuntime()) return;
  if (activeClient) return;
  if (!native.available()) return;
  activeClient = new SocketClient("", "", { localOnly: true });
}

export function stopRelayLink(): void {
  clearAssistantAttachmentBlobCache(); if (typeof clearFullFileReadCache === "function") clearFullFileReadCache(); if (typeof clearAssistantStateEtagCache === "function") clearAssistantStateEtagCache(); registerWebLogUploader(null); resetLocalHostCoUpgradeDedup(); activeClient?.close(); activeClient = null; currentToken = null; currentServer = null; setLink("idle");
  liveStore.set({
    hasSnapshot: false,
    devices: {},
    agents: {},
    spaces: {},
    direct: {},
    directMeta: {},
    hostProbeRttMs: {},
    rttMs: null,
    relayConnectMs: null,
    lastPongAt: null,
    tutorialServerSynced: false,
    lifecycle: null,
    lifecycleServerSynced: false,
    lifecycleLegacyFallback: false,
    rev: liveStore.get().rev + 1,
  });
}

export function refreshNotifyChannel(): void {
  activeClient?.refreshNotify();
}

export function pingRelay(): void {
  const s = settingsStore.get();
  if (s.server && isMockServer(s.server)) {
    mockApi.connect();
  } else {
    activeClient?.retryNow();
  }
}

/** Reports a throttled, privacy-safe viewer presence signal to Relay over the active socket. */
export function sendViewerActivity(frame: Omit<ViewerActivityFrame, "type">): boolean {
  const s = settingsStore.get();
  if (s.server && isMockServer(s.server)) return false;
  return activeClient?.sendViewerActivity(frame) ?? false;
}

/** Re-fetches `spaces.list` for a specific online host or all online hosts into `liveStore.spaces`. */
export function refreshHostSpaces(hostId?: string): void {
  const s = settingsStore.get();
  if (s.server && isMockServer(s.server)) return;
  if (!activeClient) return;
  if (hostId) {
    activeClient.scheduleSpacesRefresh(hostId, 0);
    return;
  }
  for (const d of Object.values(liveStore.get().devices)) {
    if (d.kind === "host" && d.online) activeClient.scheduleSpacesRefresh(d.id, 0);
  }
}

export async function rpcCall<M extends RpcMethod>(
  to: string,
  method: M,
  params: RpcParams<M>,
  timeoutMs = 15_000,
): Promise<RpcResult<M>> {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return mockApi.call(to, method, params) as Promise<RpcResult<M>>;
  }
  if (!activeClient) throw new RelayError("offline", "还没连上服务器");
  const client = activeClient;
  adjustInFlightRpcCount(1);
  try {
    const run = (p: RpcParams<M>, t = timeoutMs) => readCoalescer.run(to, method, p, () => client.call(to, method, p, t));
    return (await (method === "session.events" ? routeSessionEventsRpc({ deviceId: to, params: params as RpcParams<"session.events">, timeoutMs, callBaseRpc: (p, t) => run(p as RpcParams<M>, t) as Promise<RpcResult<"session.events">> }) : run(params))) as RpcResult<M>;
  } finally {
    adjustInFlightRpcCount(-1);
  }
}
/** Background read RPCs share in-flight requests and back off from a stalled host (see rpcCoalesce.ts). */
export const readCoalescer = createReadCoalescer();
attachTaskBoardTransport({ getActiveToken, restRequest, rpcCall });

/** WS and DataChannel traffic, split by the path actually used, including relay fallback. */
export function getTransportTrafficSnapshot() {
  return transportTraffic.snapshot();
}

export function getDirectLink(to: string): DirectLink | null {
  return activeClient?.directLink(to) ?? null;
}

export function isDirectConnected(to: string): boolean {
  return Boolean(activeClient?.directLink(to));
}

export function getInteractiveRpcRoute(to: string): string {
  return activeClient?.interactiveRpcRoute(to) ?? "none";
}

export function getDirectEndpoint(to: string): { addr: string; port: number } | null {
  return activeClient?.directEndpoint(to) ?? null;
}

export function ensureDirectLinkNow(hostId: string, manual = false): void {
  const s = settingsStore.get();
  if (!hostId || (s.server && isMockServer(s.server))) return;
  activeClient?.forceDirectNow(hostId, manual);
}

export function nudgeDirectForPortal(hostId: string): boolean {
  const s = settingsStore.get();
  if (!hostId || (s.server && isMockServer(s.server))) return false;
  return activeClient?.nudgeDirectForPortal(hostId) ?? false;
}

export async function measureRelayRtt(timeoutMs = 4_000): Promise<number | null> {
  const s = settingsStore.get();
  if (s.server && isMockServer(s.server)) {
    const rtt = 24 + Math.floor(Math.random() * 12);
    liveStore.set({ rttMs: rtt, lastPongAt: Date.now() });
    return rtt;
  }
  if (!activeClient) return null;
  return activeClient.measureRelayRtt(timeoutMs);
}

export async function measureHostRtt(
  hostId: string,
  timeoutMs = 4_000,
): Promise<{ rttMs: number | null; via: "direct" | "relay" }> {
  const s = settingsStore.get();
  if (s.server && isMockServer(s.server)) {
    const isDirect = Boolean(liveStore.get().direct[hostId]);
    const rttMs = isDirect ? 2 : 36 + Math.floor(Math.random() * 16);
    liveStore.set((prev) => ({
      ...prev,
      hostProbeRttMs: { ...prev.hostProbeRttMs, [hostId]: rttMs },
      ...(isDirect && prev.directMeta[hostId]
        ? { directMeta: { ...prev.directMeta, [hostId]: { ...prev.directMeta[hostId]!, rttMs } } }
        : {}),
    }));
    return { rttMs, via: isDirect ? "direct" : "relay" };
  }
  if (!activeClient) return { rttMs: null, via: "relay" };
  return activeClient.measureHostRtt(hostId, timeoutMs);
}

export function subscribeStream(
  to: string,
  stream: StreamKind,
  params: unknown,
  onEvent: StreamCb,
  onState?: StreamCb,
): () => void {
  const server = settingsStore.get().server;
  if (server && isMockServer(server)) {
    return mockApi.subscribe(to, stream, params, onEvent, onState);
  }
  if (!activeClient) {
    onState?.({ kind: "stale", error: "未连接" });
    return () => {};
  }
  return activeClient.subscribe(to, stream, params, onEvent, onState);
}

export function applyServerLifecycleState(raw?: UserLifecycleState | null): void {
  if (!raw) return;
  const clean = sanitizeUserLifecycleState(raw);
  liveStore.set({
    lifecycle: clean,
    lifecycleServerSynced: true,
    lifecycleLegacyFallback: false,
  });
}

async function hydrateServerLifecycleFallback(): Promise<void> {
  const server = settingsStore.get().server;
  const token = currentToken;
  if (!server || isMockServer(server) || !token) return;
  try {
    const res = await restRequest<{ lifecycle?: UserLifecycleState }>(server, "/v1/lifecycle", {
      method: "GET",
      token,
      timeoutMs: 8_000,
    });
    if (settingsStore.get().server !== server) return;
    if (res?.lifecycle) {
      applyServerLifecycleState(res.lifecycle);
      return;
    }
    liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
  } catch (err) {
    if (settingsStore.get().server !== server) return;
    const code = (err as { code?: string })?.code;
    const msg = err instanceof Error ? err.message : "";
    if (code === "not_found" || /\b404\b|not found/i.test(msg)) {
      liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
    }
  }
}

export function applyServerTutorialStatus(serverStatus?: TutorialStatus): void {
  const local = settingsStore.get().tutorialStatus;
  if (serverStatus === 0 || serverStatus === 1 || serverStatus === 2) {
    const merged = mergeTutorialStatus(local, serverStatus);
    if (merged !== local) {
      updateSettings({ tutorialStatus: merged });
    }
    if (local > serverStatus) {
      void pushTutorialStatusToServer(merged, false);
    }
  }
  if (!liveStore.get().tutorialServerSynced) {
    liveStore.set({ tutorialServerSynced: true });
  }
}

async function pushTutorialStatusToServer(status: TutorialStatus, reset = false): Promise<void> {
  const server = settingsStore.get().server;
  const token = currentToken;
  if (!server || isMockServer(server) || !token) return;
  try {
    await restRequest<{ status: TutorialStatus }>(server, "/v1/tutorial", {
      method: "PUT",
      token,
      body: JSON.stringify({ status, ...(reset ? { reset: true } : {}) }),
      timeoutMs: 8_000,
    });
  } catch {
    // Older relay without /v1/tutorial or temporarily offline: keep local status safely.
  }
}

export async function setTutorialStatus(next: TutorialStatus, opts?: { reset?: boolean }): Promise<void> {
  const clean = normalizeTutorialStatus(next);
  const prev = settingsStore.get().tutorialStatus;
  const target = opts?.reset ? clean : mergeTutorialStatus(prev, clean);
  if (target !== prev) {
    updateSettings({ tutorialStatus: target });
  }
  await pushTutorialStatusToServer(target, Boolean(opts?.reset));
}

export interface ServerPairTransitionMeta { isOfficial?: boolean; label?: string; account?: { kind: "official" | "self_hosted_default"; label: string; provider?: "google" | "github" }; }
type ServerProfileTransitionHook = (ctx: { prevServer: string | null; prevToken: string | null; prevDeviceId: string | null; prevDeviceName: string; nextServer: string; nextPair: PairResponse; meta?: ServerPairTransitionMeta }) => void;
let serverProfileTransitionHook: ServerProfileTransitionHook | null = null; let serverProfileSignOutHook: ((server: string | null) => void) | null = null;
export function registerServerProfileTransitionHook(fn: ServerProfileTransitionHook): void { serverProfileTransitionHook = fn; }
export function registerServerProfileSignOutHook(fn: (server: string | null) => void): void { serverProfileSignOutHook = fn; }
export async function applyAuthenticatedPairResponse(serverInput: string, res: PairResponse, meta?: ServerPairTransitionMeta): Promise<void> {
  const server = normalizeServer(serverInput); if (!server) throw new RelayError("bad_request", "请填写服务器地址");
  (pairWithLocalHost as { _gen?: number })._gen = ((pairWithLocalHost as { _gen?: number })._gen ?? 0) + 1;
  const curSettings = settingsStore.get();
  if (typeof serverProfileTransitionHook === "function") serverProfileTransitionHook({ prevServer: curSettings.server, prevToken: currentToken, prevDeviceId: curSettings.deviceId, prevDeviceName: curSettings.deviceName, nextServer: server, nextPair: res, meta });
  const mockTarget = isMockServer(server), leavingMock = !mockTarget && isMockServer(curSettings.server);
  const safeLast = mockTarget ? (isMockServer(curSettings.lastServer) ? null : curSettings.lastServer) : server;
  await saveSession({ server, token: res.token, deviceId: res.device.id, deviceName: res.device.name, lastServer: safeLast ?? undefined });
  const mergedTutorial = res.tutorialStatus !== undefined ? (leavingMock ? normalizeTutorialStatus(res.tutorialStatus) : mergeTutorialStatus(curSettings.tutorialStatus, res.tutorialStatus)) : (leavingMock ? 0 : curSettings.tutorialStatus);
  updateSettings({ server, deviceId: res.device.id, deviceName: res.device.name, ...(mergedTutorial !== curSettings.tutorialStatus ? { tutorialStatus: mergedTutorial } : {}), ...(mockTarget ? (isMockServer(curSettings.lastServer) ? { lastServer: null } : {}) : { lastServer: server }) });
  if (res.tutorialStatus !== undefined || mockTarget) liveStore.set({ tutorialServerSynced: true });
  if (res.lifecycle) applyServerLifecycleState(res.lifecycle); else if (mockTarget) liveStore.set({ lifecycle: mockApi.getLifecycle(), lifecycleServerSynced: true, lifecycleLegacyFallback: false });
  startRelayLink(server, res.token);
}

export async function requestWebJoinTicket(serverInput: string, customName?: string): Promise<JoinTicket> {
  const server = normalizeServer(serverInput);
  if (!server) throw new RelayError("bad_request", "请先填写服务器地址");
  if (isMockServer(server)) throw new RelayError("unsupported", "演示模式不支持扫码加入申请");
  const name = customName?.trim() || defaultDeviceName();
  const prevServer = settingsStore.get().server;
  const prevToken = prevServer === server ? currentToken ?? undefined : undefined;
  const identity = await createIdentityProof();
  return restRequest<JoinTicket>(server, "/v1/join", {
    method: "POST", token: prevToken,
    body: JSON.stringify({ name, kind: "viewer", platform: detectPlatform(), ...(identity ? { identity } : {}) }),
  });
}

export async function claimWebJoinTicket(serverInput: string, id: string, secret: string): Promise<JoinClaim> {
  const server = normalizeServer(serverInput);
  if (!server) throw new RelayError("bad_request", "请先填写服务器地址");
  return restRequest<JoinClaim>(server, `/v1/join/${encodeURIComponent(id)}/claim`, {
    method: "POST",
    body: JSON.stringify({ secret }),
  });
}

export async function completePairing(serverInput: string, code: string, customName?: string, via: PairVia = "typed", current?: () => boolean): Promise<PairResponse> {
  const server = normalizeServer(serverInput);
  if (!server) throw new RelayError("bad_request", "请填写服务器地址");
  if (typeof isTrialIsolatedRuntime === "function" && isTrialIsolatedRuntime() && !isTrialAllowedServer(server)) {
    throw new RelayError("forbidden", "本地隔离试用包仅允许连接本机 127.0.0.1 隔离中继或演示模式，不能配对线上环境");
  }
  if (!isMockServer(server) && !code.trim()) throw new RelayError("bad_request", "请填写配对码");
  const name = customName?.trim() || defaultDeviceName();
  const prevServer = settingsStore.get().server;
  const prevToken = prevServer === server ? currentToken ?? undefined : undefined;
  logger.info("pair", `pairing "${name}" with ${server} via ${via}`);
  const res = await pairDevice(server, code || "DEMO-0000", name, detectPlatform(), prevToken, via).catch((err: Error) => {
    logger.warn("pair", `pairing via ${via} failed: ${err.message}`);
    throw err;
  });
  if (current && !current()) throw new RelayError("conflict", "连接已切换");
  logger.info("pair", `paired as ${res.device.id}`);
  await applyAuthenticatedPairResponse(server, res);
  return res;
}

export function cancelPendingLocalHostPairing(): void {
  (pairWithLocalHost as { _gen?: number })._gen = ((pairWithLocalHost as { _gen?: number })._gen ?? 0) + 1;
}

/**
 * Pairs this app through the computer's own herdr-pocket login: the daemon's device token
 * asks its relay for a one-time viewer code, which then pairs this app like a typed code.
 */
export async function pairWithLocalHost(customName?: string, isCancelled?: () => boolean): Promise<PairResponse> {
  if (typeof isTrialIsolatedRuntime === "function" && isTrialIsolatedRuntime()) {
    throw new RelayError("forbidden", "本地隔离试用包已禁用本机真实账号自动配对");
  }
  const startGen = (pairWithLocalHost as { _gen?: number })._gen ?? 0;
  const aborted = () => Boolean(isCancelled?.()) || ((pairWithLocalHost as { _gen?: number })._gen ?? 0) !== startGen;
  // The native side makes the code with the daemon's token; the token never comes here.
  const local = await getLocalPairCode().catch((err: LocalPairError) => {
    throw new RelayError(err.code === "unauthorized" || err.code === "offline" ? err.code : "internal", err.message);
  });
  if (aborted()) throw new RelayError("timeout", "本机自动连接已取消");
  const server = normalizeServer(local.server);
  logger.info("pair", `using this computer's herdr-pocket login for ${server}`);
  const name = customName?.trim() || defaultDeviceName();
  const prevServer = settingsStore.get().server;
  const prevToken = prevServer === server ? currentToken ?? undefined : undefined;
  const res = await pairDevice(server, local.code, name, detectPlatform(), prevToken, "local-login");
  if (aborted()) throw new RelayError("timeout", "本机自动连接已取消");
  await applyAuthenticatedPairResponse(server, res);
  return res;
}

/** pairWithLocalHost with a deadline, for the unattended first-launch attempt. */
export async function pairWithLocalHostWithin(ms: number, customName?: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      (pairWithLocalHost as { _gen?: number })._gen = ((pairWithLocalHost as { _gen?: number })._gen ?? 0) + 1;
      reject(new RelayError("timeout", `${Math.round(ms / 1000)} 秒内没连上本机登录的服务器：检查网络后重试，或在下面手动连接`));
    }, ms);
  });
  const attempt = pairWithLocalHost(customName, () => timedOut);
  attempt.catch(() => {});
  try { await Promise.race([attempt, deadline]); } finally { clearTimeout(timer); }
}

export async function signOut(): Promise<void> {
  logger.info("pair", "signing out");
  (pairWithLocalHost as { _gen?: number })._gen = ((pairWithLocalHost as { _gen?: number })._gen ?? 0) + 1;
  const cur = settingsStore.get();
  const server = cur.server, deviceId = cur.deviceId, token = currentToken;
  const wasMock = isMockServer(server), clearDemoLast = isMockServer(cur.lastServer);
  stopRelayLink();
  if (typeof runDeliverySignOutCleanups === "function") runDeliverySignOutCleanups();
  clearSoundEventGateScope(normalizeSoundGateScope(server, deviceId));
  resetUiStateSyncSession();
  if (server && !wasMock && token && deviceId) void revokeDevice(server, token, deviceId).catch(() => {});
  if (typeof serverProfileSignOutHook === "function") serverProfileSignOutHook(wasMock ? null : server);
  await clearSession();
  updateSettings({
    server: null, deviceId: null, hostFilter: null,
    ...(wasMock ? { tutorialStatus: 0 } : {}),
    ...(clearDemoLast ? { lastServer: null } : {}),
  });
}

setUiStateSyncTransport({
  isMockServer,
  getAuth: () => ({
    server: settingsStore.get().server,
    token: currentToken,
    deviceId: settingsStore.get().deviceId,
  }),
  fetchUiState: async (server, token, timeoutMs) => {
    const res = await restRequest<{ uiState?: SyncedUiStateV1 }>(server, "/v1/ui-state", {
      method: "GET",
      token,
      timeoutMs,
    });
    return res?.uiState ?? null;
  },
  patchUiState: async (server, token, patch: SyncedUiStatePatchV1, timeoutMs) => {
    const res = await restRequest<{ uiState?: SyncedUiStateV1 }>(server, "/v1/ui-state", {
      method: "PATCH",
      token,
      body: JSON.stringify(patch),
      timeoutMs,
    });
    return res?.uiState ?? null;
  },
});
