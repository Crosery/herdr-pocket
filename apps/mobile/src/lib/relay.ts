import { AppState, type AppStateStatus, type NativeEventSubscription } from "react-native";
import {
  DirectDialPool, TransportTraffic, type WebRtcAnswerResult, PROTOCOL_VERSION, withDirectDialSlot,
  PORTAL_INTERACTIVE_INPUT_FAILOVER_MS, classifyPortalInputLane,
  computeHairpinBackoffMs, normalizeStunUrlList, isProxyHairpinEvictReason,
  portalFrameAckBudgetMs, resolveReadRpcWebRtcTimeoutMs, SAFE_IDEMPOTENT_READ_RPCS, sanitizeUserLifecycleState,
  type Agent, type AssistantOnboardingPatch, type ClientFrame, type Device, type DeviceKind, type DirectMeshProvider,
  type DirectOffer, type JoinRequest, type PairCode, type PairResponse, type RpcError,
  type RpcMethod, type RpcParams, type RpcResult, type ServerFrame, type StreamKind,
  type SyncedUiStatePatchV1, type SyncedUiStateV1, type TutorialStatus, type UserLifecycleState, type ViewerActivityFrame,
} from "@herdr-pocket/protocol";
import { mergeMobileTutorialStatus, useLive, useSettings } from "./store";
import {
  applyMobileRemoteUiState,
  hydrateMobileServerUiStateFallback,
  resetMobileUiStateSyncSession,
  setMobileUiStateSyncTransport,
} from "./uiStateSync";
import { createLazyMockLink, isMockServer } from "./mockFlag";
import * as updateMod from "./update";
import * as assistantMod from "./assistant";
import { clearMobileAssistantAttachmentCache } from "./assistantAttachments";
import { clearMobileAssistantStateEtag } from "./mobileAssistantEtag";
import { buildFullFileReadViewerScope, clearFullFileReadCache, setFullFileReadViewerScope } from "./mobileFullFileReadCache";
import { clearMobileSessionEventsCache, setMobileSessionEventsCacheScope } from "./mobileSessionEventsCache";
import { reconcileAgentWithInFlightSeen } from "./agentSeenOptimistic";
import { runMobileSocketFullSync, type MobileFullSyncReason } from "./mobileReconnectSync";
import { onLinkBack } from "./assistantConfig";
import { notifyMobileBotRoomChanged, resetMobileBotRoomLiveSync } from "./mobileBotRoomLiveSync";
import { applog } from "./applog";
import { formatTelemetryMs, resolveMobileAppVersion, resolveMobilePlatform } from "./mobileTelemetryMeta";
import { recordMobileRpcPerf, recordMobileWebRtcEvent } from "./mobileRuntimeTelemetry";
import { openAuthenticatedRelayWebSocket, openNativeHeaderRelayWebSocket, supportsCustomWsHeaders } from "./mobileWsAuth";
import { detectMobilePortalVideoCapabilities } from "./mobilePortalVideoPipeline";
import {
  DirectError,
  DirectLink,
  MOBILE_DIRECT_HEALTHY_RESET_MS,
  MOBILE_DIRECT_INIT_PING_DELAY_MS,
  MOBILE_DIRECT_INTERACTIVE_FAILOVER_MS,
  MOBILE_DIRECT_READ_FAILOVER_MS,
  MOBILE_DIRECT_STALL_BACKOFF_MS,
  MOBILE_RPC_MIN_RETRY_BUDGET_MS,
  computeMobileDirectStallBackoffMs,
  type DirectHandlers,
} from "./direct";
import { MOBILE_WEBRTC_HOST_PROBE_DEFER_METHODS } from "./mobilePortalFastStart";
import { MobileFastReprobeRegistry, mobileRouteMemory } from "./routeMemory";
import { MobileSilentDirectUpgradeController, buildMobileDirectTransportInfo, computeMobileSmartDirectRetryMs, mobileOfferHasNetBirdEndpoint, prioritizeMobileMultiHostDialOrder } from "./mobileNetbirdP2p";
import { dialMobileRtc, MOBILE_RTC_SIGNAL_MS } from "./mobileRtc";
import {
  augmentMobilePortalStreamParams,
  MobileRelayPortalFrameCoalescer,
} from "./mobileRelayBinaryPortal";
import type {
  MobileRtcGetFileOptions,
  MobileRtcGetFileRequest,
  MobileRtcGetFileResult,
  MobileRtcPutFileOptions,
  MobileRtcPutFileSource,
} from "./mobileRtcFileTransfer";
import {
  FOREGROUND_RESUME_PROBE_TIMEOUT_MS,
  mobileLinkPriority,
  type MobileSocketReadyState,
} from "./mobileLinkPriority";
import {
  MobileDirectRelayPreferenceTracker, MobileSessionCatchupTracker, computeMobileFastBindRetryDelayMs,
  isMobileHostReachableViaRelay, isMobileSessionControlMethod, isMobileWanP2pKind,
  reconcileMobileSnapshotWithDirect, resolveMobileSessionControlTimeoutMs,
  shouldMobilePreferRelayOverDirect, shouldPreserveMobileDirectAgentsOnEmptyRelayFrame,
  shouldScheduleMobileFastBindRetry, verifyMobileDirectAgents,
} from "./sessionSyncHelpers";
import {
  BASELINE_PING_POST_HYDRATION_DELAY_MS, RTT_MEDIAN_WINDOW, computeMobileBackoffMs,
  createMobileHeartbeatPolicy, createMobileReadCoalescer, createMobileRttTracker,
  isTransientRetryableRpc,
  orderDirectOfferAddrs,
  type MobileHeartbeatController,
  type MobileRttTracker,
} from "./netResilience";

export {
  MOBILE_DIRECT_HEALTHY_RESET_MS,
  MOBILE_DIRECT_INTERACTIVE_FAILOVER_MS,
  MOBILE_DIRECT_READ_FAILOVER_MS,
  MOBILE_DIRECT_STALL_BACKOFF_MS,
  MOBILE_RPC_MIN_RETRY_BUDGET_MS,
  RTT_MEDIAN_WINDOW,
  createMobileRttTracker,
};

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
    a.key !== b.key || a.deviceId !== b.deviceId || a.source !== b.source || a.localId !== b.localId ||
    a.status !== b.status || a.statusKind !== b.statusKind || a.statusSince !== b.statusSince ||
    a.statusNote !== b.statusNote || a.subscreen !== b.subscreen || a.errored !== b.errored || a.errorKind !== b.errorKind ||
    a.turn !== b.turn || a.title !== b.title || a.name !== b.name || a.where !== b.where ||
    a.spaceId !== b.spaceId || a.spaceName !== b.spaceName || a.tabId !== b.tabId || a.cwd !== b.cwd || a.model !== b.model || a.thinkingLevel !== b.thinkingLevel ||
    a.preview !== b.preview || a.costUsd !== b.costUsd || a.contextTokens !== b.contextTokens ||
    a.contextLimit !== b.contextLimit || a.cacheHitPct !== b.cacheHitPct ||
    a.subagents !== b.subagents || a.subagentsWorking !== b.subagentsWorking || a.swarmWorkers !== b.swarmWorkers || a.swarmWorkersWorking !== b.swarmWorkersWorking || a.subagentsFailed !== b.subagentsFailed || a.warningNote !== b.warningNote ||
    a.queued !== b.queued || a.queuedText !== b.queuedText || a.queuedSince !== b.queuedSince ||
    a.sessionKey !== b.sessionKey || a.sessionClearedAt !== b.sessionClearedAt ||
    a.harness !== b.harness || a.isShell !== b.isShell || a.exitedToShell !== b.exitedToShell ||
    a.programPid !== b.programPid || a.runtimeRevision !== b.runtimeRevision || a.updatedAt !== b.updatedAt
  ) {
    return false;
  }
  if (a.runtime !== b.runtime) {
    if (!a.runtime || !b.runtime) return false;
    const at = a.runtime.todoList, bt = b.runtime.todoList;
    if (
      a.runtime.processes.length !== b.runtime.processes.length ||
      at?.updatedAt !== bt?.updatedAt || at?.source !== bt?.source || at?.harness !== bt?.harness ||
      at?.summary.total !== bt?.summary.total || at?.summary.completed !== bt?.summary.completed ||
      at?.summary.inProgress !== bt?.summary.inProgress || at?.summary.pending !== bt?.summary.pending ||
      (at?.items.length ?? 0) !== (bt?.items.length ?? 0)
    ) {
      return false;
    }
    if (at && bt && at !== bt) {
      for (let i = 0; i < at.items.length; i += 1) {
        const ai = at.items[i]!, bi = bt.items[i]!;
        if (ai.id !== bi.id || ai.status !== bi.status || ai.content !== bi.content || ai.priority !== bi.priority || ai.activeForm !== bi.activeForm) {
          return false;
        }
      }
    }
    for (let i = 0; i < a.runtime.processes.length; i += 1) {
      const x = a.runtime.processes[i]!, y = b.runtime.processes[i]!;
      if (x.pid !== y.pid || x.ppid !== y.ppid || x.name !== y.name || x.command !== y.command || x.state !== y.state || x.cpuPct !== y.cpuPct || x.rssKb !== y.rssKb) {
        return false;
      }
    }
  }
  if (!shallowEqualInteraction(a.interaction, b.interaction)) return false;
  const aq = a.queuedItems, bq = b.queuedItems;
  if (aq !== bq) {
    if (!aq || !bq || aq.length !== bq.length) return false;
    for (let i = 0; i < aq.length; i += 1) if (aq[i] !== bq[i]) return false;
  }
  const ap = a.listeningPorts, bp = b.listeningPorts;
  if (ap === bp) return true;
  if (!ap || !bp || ap.length !== bp.length) return false;
  for (let i = 0; i < ap.length; i += 1) {
    const x = ap[i]!, y = bp[i]!;
    if (x.port !== y.port || x.pid !== y.pid || x.processName !== y.processName || x.host !== y.host || x.protocol !== y.protocol || x.title !== y.title || x.url !== y.url || x.source !== y.source) {
      return false;
    }
  }
  return true;
}

/**
 * Structural-sharing reconciliation for host agent lists (M2):
 * preserves strict `===` references for unchanged `Agent` objects and returns
 * `prevList` verbatim when every item is unchanged so FlashList & selectors stay quiet.
 */
export function reconcileAgentList(prevList: Agent[] | undefined, nextList: Agent[]): Agent[] {
  const projected = nextList.map(reconcileAgentWithInFlightSeen);
  if (!prevList || prevList.length === 0) return projected;
  const prevByKey = new Map(prevList.map((a) => [a.key, a] as const));
  let allSame = prevList.length === projected.length;
  const out = projected.map((nextItem, i) => {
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

function shallowEqualDevice(a: Device, b: Device): boolean {
  if (a === b) return true;
  const ak = Object.keys(a) as (keyof Device)[];
  if (ak.length !== Object.keys(b).length) return false;
  for (const k of ak) {
    const x = a[k];
    const y = b[k];
    if (x === y) continue;
    if (Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => v === y[i])) continue;
    return false;
  }
  return true;
}

/** Structural sharing for a snapshot's device list: returns `prev` itself when nothing changed. */
export function reconcileDeviceMap(prev: Record<string, Device> | undefined, nextList: Device[]): Record<string, Device> {
  const prevMap = prev ?? {};
  const next: Record<string, Device> = {};
  let same = Object.keys(prevMap).length === nextList.length;
  for (const d of nextList) {
    const old = prevMap[d.id];
    if (old && shallowEqualDevice(old, d)) {
      next[d.id] = old;
    } else {
      next[d.id] = d;
      same = false;
    }
  }
  if (same && Object.keys(next).length !== nextList.length) same = false;
  return same ? prevMap : next;
}

/** Structural sharing for a snapshot's agents grouped by device: returns `prev` itself when nothing changed. */
export function reconcileAgentsRecord(prev: Record<string, Agent[]> | undefined, list: Agent[]): Record<string, Agent[]> {
  const prevRec = prev ?? {};
  const grouped: Record<string, Agent[]> = {};
  for (const a of list) (grouped[a.deviceId] ??= []).push(a);
  const next: Record<string, Agent[]> = {};
  const ids = Object.keys(grouped);
  let same = Object.keys(prevRec).length === ids.length;
  for (const id of ids) {
    const merged = reconcileAgentList(prevRec[id], grouped[id]!);
    next[id] = merged;
    if (merged !== prevRec[id]) same = false;
  }
  return same ? prevRec : next;
}

export class RelayError extends Error {
  code: RpcError["code"];
  readonly uncertain: boolean;
  constructor(code: RpcError["code"], message: string, uncertain = false) {
    super(message);
    this.code = code;
    this.uncertain = uncertain;
  }
}

/** Minimal surface both the real socket and the mock implement. */
export type StreamEvent = (event: any) => void;
export type StreamSubscription = (() => void) & {
  /** Updates the stored stream params used when rehoming or reconnecting this subscription. */
  updateParams?: (nextParams: unknown) => void;
};
export interface CallOptions {
  /** `"interactive"` bypasses background probe deferral (e.g. user-opened HostMetricsSheet). */
  priority?: "interactive" | "background";
}

export interface Link {
  call(to: string, method: RpcMethod, params: unknown, timeoutMs: number, opts?: CallOptions): Promise<unknown>;
  subscribe(to: string, stream: StreamKind, params: unknown, onEvent: StreamEvent, onState?: StreamEvent): StreamSubscription;
  directEndpoint?(to: string): { addr: string; port: number } | null;
  sendViewerActivity?(frame: Omit<ViewerActivityFrame, "type">): boolean;
  ping(): void;
  close(): void;
}

export function normalizeServer(input: string): string {
  let s = input.trim().replace(/\/+$/, "");
  if (isMockServer(s)) return s;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  return s;
}

// ---------------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------------

async function rest<T>(server: string, path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  let res: Response;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 12_000);
  try {
    res = await fetch(`${server}${path}`, { ...init, signal: abort.signal, headers: { ...headers, ...(init.headers as object) } });
  } catch {
    throw new RelayError("offline", `连不上 ${server.replace(/^https?:\/\//i, "")}，检查一下服务器地址和网络`);
  } finally {
    clearTimeout(timer);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: RpcError } & T;
  if (!res.ok) {
    const e = body.error;
    throw new RelayError(e?.code ?? (res.status === 401 ? "unauthorized" : "internal"), e?.message ?? `HTTP ${res.status}`);
  }
  return body;
}

/** `previousToken`: this phone's current token on the same relay, so the relay replaces that registration. */
export async function pairDevice(server: string, code: string, name: string, platform: string, previousToken?: string): Promise<PairResponse> {
  if (isMockServer(server)) return (await import("./mock")).mockApi.pair(code, name, platform);
  const normalizedPlatform = platform === "mobile" || platform === "web" || !platform ? resolveMobilePlatform({ platformOs: platform }) : platform;
  try {
    const r = await rest<PairResponse>(server, "/v1/pair", {
      method: "POST",
      token: previousToken,
      body: JSON.stringify({ code: code.trim().toUpperCase(), name, kind: "viewer", platform: normalizedPlatform }),
    });
    applog("info", "pair", `paired as "${r.device.name}"${previousToken ? " (replacing this phone's old registration)" : ""}`);
    return r;
  } catch (e) {
    applog("warn", "pair", `pairing failed: ${(e as Error).message}`);
    throw e;
  }
}

/** An invite: without `kind` it lets in a phone or a computer alike. */
export async function createPairCode(server: string, token: string, kind?: DeviceKind): Promise<PairCode> {
  if (isMockServer(server)) return (await import("./mock")).mockApi.createPairCode(kind);
  return rest<PairCode>(server, "/v1/pair/codes", { method: "POST", token, body: JSON.stringify(kind ? { kind } : {}) });
}

/** A device that showed a "join" QR and waits for this phone to let it in. */
export async function getJoinRequest(server: string, token: string, id: string): Promise<JoinRequest> {
  if (isMockServer(server)) return (await import("./mock")).mockApi.joinRequest(id);
  return rest<JoinRequest>(server, `/v1/join/${encodeURIComponent(id)}`, { token });
}

export async function answerJoinRequest(server: string, token: string, id: string, allow: boolean): Promise<Device | null> {
  if (isMockServer(server)) return (await import("./mock")).mockApi.answerJoin(id, allow);
  const r = await rest<{ device?: Device }>(server, `/v1/join/${encodeURIComponent(id)}/${allow ? "approve" : "deny"}`, { method: "POST", token });
  applog("info", "pair", `${allow ? "approved" : "denied"} a join request${r.device ? ` for "${r.device.name}"` : ""}`);
  return r.device ?? null;
}

export async function persistTutorialStatus(server: string | null, token: string | null, status: TutorialStatus): Promise<void> {
  const merged = mergeMobileTutorialStatus(useSettings.getState().tutorialStatus, status);
  useSettings.getState().set({ tutorialStatus: merged });
  if (!server || !token || isMockServer(server)) return;
  try {
    const r = await rest<{ status?: TutorialStatus }>(server, "/v1/tutorial", {
      method: "POST",
      token,
      body: JSON.stringify({ status: merged }),
    });
    if (r.status !== undefined) {
      useSettings.getState().set({ tutorialStatus: mergeMobileTutorialStatus(merged, r.status) });
    }
  } catch {
    // Offline or older relay: local monotonic state already saved.
  }
}

export function applyMobileLifecycleState(raw?: UserLifecycleState | null): void {
  if (!raw) return;
  useLive.setState({
    lifecycle: sanitizeUserLifecycleState(raw),
    lifecycleServerSynced: true,
    lifecycleLegacyFallback: false,
  });
}

async function hydrateMobileLifecycleFallback(server: string, token: string): Promise<void> {
  if (!server || !token || isMockServer(server)) return;
  try {
    const r = await rest<{ lifecycle?: UserLifecycleState }>(server, "/v1/lifecycle", {
      method: "GET",
      token,
    });
    if (useSettings.getState().server !== server) return;
    if (r?.lifecycle) {
      applyMobileLifecycleState(r.lifecycle);
      return;
    }
    useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
  } catch (err) {
    if (useSettings.getState().server !== server) return;
    if (err instanceof RelayError && err.code === "not_found") {
      useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
    }
  }
}

export async function patchMobileOnboardingLifecycle(
  server: string | null,
  token: string | null,
  patch: AssistantOnboardingPatch,
): Promise<UserLifecycleState | null> {
  if (!server || !token || isMockServer(server)) return null;
  try {
    const r = await rest<{ lifecycle?: UserLifecycleState }>(server, "/v1/lifecycle/onboarding", {
      method: "PATCH",
      token,
      body: JSON.stringify(patch),
    });
    if (r?.lifecycle) {
      const clean = sanitizeUserLifecycleState(r.lifecycle);
      applyMobileLifecycleState(clean);
      return clean;
    }
    return null;
  } catch (err) {
    if (err instanceof RelayError && err.code === "not_found") {
      useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
      return null;
    }
    throw err;
  }
}

/** False only when the relay positively says this token is no longer valid. */
export async function tokenStillValid(server: string, token: string): Promise<boolean> {
  try {
    await rest(server, "/v1/devices", { token });
    return true;
  } catch (e) {
    return !(e instanceof RelayError && e.code === "unauthorized");
  }
}

export async function revokeDevice(server: string, token: string, id: string): Promise<void> {
  if (isMockServer(server)) return (await import("./mock")).mockApi.revoke(id);
  await rest(server, `/v1/devices/${encodeURIComponent(id)}`, { method: "DELETE", token });
}

// ---------------------------------------------------------------------------
// Live socket
// ---------------------------------------------------------------------------

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; method?: string; to?: string };
/** `via`: the direct link carrying it; none means the relay. */
type Stream = {
  id: string; to: string; stream: StreamKind; params: unknown; getParams?: () => unknown;
  onEvent: StreamEvent; onState?: StreamEvent; via?: DirectLink;
  needsResync?: boolean; forceKeyframeOnce?: boolean; bindRetryAttempt?: number; bindRetryTimer?: ReturnType<typeof setTimeout>;
};

/**
 * Merges a `portal.input` `{ type: "config" }` update into a subscribed portal stream's params
 * so subsequent `SocketLink.rehome` or reconnect resubscriptions never revert to an old preset.
 */
export function mergePortalStreamConfigParams(existing: unknown, rpcParams: unknown): unknown {
  if (!existing || typeof existing !== "object" || !rpcParams || typeof rpcParams !== "object") {
    return existing;
  }
  const cur = existing as Record<string, unknown>;
  const req = rpcParams as { portalId?: unknown; input?: Record<string, unknown> };
  if (typeof req.portalId !== "string" || !req.portalId || cur.portalId !== req.portalId) {
    return existing;
  }
  const input = req.input;
  if (!input || typeof input !== "object" || input.type !== "config") {
    return existing;
  }
  const patch: Record<string, unknown> = {};
  if (typeof input.fps === "number" && Number.isFinite(input.fps) && input.fps > 0) patch.fps = input.fps;
  if (typeof input.maxWidth === "number" && Number.isFinite(input.maxWidth) && input.maxWidth > 0) {
    patch.maxWidth = input.maxWidth;
  }
  if (typeof input.quality === "number" && Number.isFinite(input.quality) && input.quality > 0) {
    patch.quality = input.quality;
  }
  if (typeof input.showCursor === "boolean") patch.showCursor = input.showCursor;
  if (Object.keys(patch).length === 0) return existing;
  return { ...cur, ...patch };
}

/** Reads or idempotent RPCs that may safely replay through the relay when a direct link dies under them. */
const SAFE_AGAIN = new Set<RpcMethod>([...SAFE_IDEMPOTENT_READ_RPCS, "files.list", "files.read"]);

const MAX_DIRECT_DIALS = 4;
const MAX_QUEUED_DIALS = 64;
const DIRECT_OFFER_MS = 8_000;
const DIRECT_RETRY = {baseMs: 3_000, maxMs: 20_000};
const WELCOME_BASELINE_PING_FALLBACK_MULT = 3;
type DirectAttempt = {
  dial?: AbortController; retry?: ReturnType<typeof setTimeout>; healthyResetTimer?: ReturnType<typeof setTimeout>;
  burstProbeTimer?: ReturnType<typeof setTimeout>; next: number; fails: number; stallEvictions: number;
  unsupported?: boolean; tcpUnsupported?: boolean; hasNetBirdCandidate?: boolean;
};

class SocketLink implements Link {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private streams = new Map<string, Stream>();
  private seq = 0;
  private reconnectAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private foregroundReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private baselinePingTimer: ReturnType<typeof setTimeout> | null = null;
  private stallFollowupPingTimer: ReturnType<typeof setTimeout> | null = null;
  private baselinePingScheduled = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private rttTracker: MobileRttTracker;
  private hb: MobileHeartbeatController;
  private readCoalescer = createMobileReadCoalescer();
  private appSub: NativeEventSubscription | null = null;
  private priorityUnsub: (() => void) | null = null;
  private deferredProbeWaiters = new Set<(aborted: boolean) => void>();
  private pendingDirectResume = false; private foregroundDirectReset = false;
  private needsReconnectSync = false; private pendingForegroundSync = false;
  private wasAssistantPriority = false;
  private wasDirectDeferred = false;
  private closed = false;
  /** Set once the relay greets this socket; a close before that may mean a rejected token. */
  private welcomed = false; private relayStunUrls: string[] = []; private relayBinaryPortal = false;
  private portalCoalescer: MobileRelayPortalFrameCoalescer;
  /** True once any inbound frame has arrived on the current socket. */
  private hasReceivedFrame = false;
  /** Direct links by computer id (lib/direct), last winning address, and when to try again. */
  private direct = new Map<string, DirectLink>(); private relayOnlineByHost = new Map<string, boolean>(); private directAgentsBusy = new Set<string>();
  private lastGoodDirectAddr = new Map<string, string>();
  private directTry = new Map<string, DirectAttempt>();
  private suspendedPortalHosts = new Map<string, number>();
  private sessionCursors?: MobileSessionCatchupTracker;
  private relayPref?: MobileDirectRelayPreferenceTracker; private fastReprobe = new MobileFastReprobeRegistry();
  private silentUpgrade = new MobileSilentDirectUpgradeController<DirectLink>(); private silentUpgradeAbort: AbortController | null = null; private netbirdKnownHosts = new Set<string>();
  private cursors() { return (this.sessionCursors ??= new MobileSessionCatchupTracker()); }
  private pref() { return (this.relayPref ??= new MobileDirectRelayPreferenceTracker()); }
  private readonly dialPool = new DirectDialPool(MAX_DIRECT_DIALS, MAX_QUEUED_DIALS);
  readonly traffic = new TransportTraffic();

  private server: string;
  private token: string;

  constructor(server: string, token: string) {
    this.server = server;
    this.token = token;
    this.portalCoalescer = new MobileRelayPortalFrameCoalescer({
      onFrame: (frame) => this.onFrame(frame),
      acceptVideoFrames: detectMobilePortalVideoCapabilities().codecs.length > 0,
      onBackpressure: (info) => {
        const s = this.streams.get(info.streamId);
        if (s && s.stream === "portal") s.onEvent({ kind: "portal_backpressure", ...info });
      },
    });
    this.rttTracker = createMobileRttTracker({ windowSize: RTT_MEDIAN_WINDOW, maxProbeDurationMs: PONG_WAIT_MS });
    this.hb = createMobileHeartbeatPolicy({
      pongWaitMs: PONG_WAIT_MS, maxMissedPongs: 2,
      hasRecentJsStall: () => this.rttTracker.hasRecentJsStall(),
      sendPing: () => { const sentAt = Date.now(); const ok = this.send({ type: "ping", t: sentAt }); if (ok) this.rttTracker.onPingSent(sentAt); return ok; },
      onDead: () => {
        applog("warn", "link", `liveness probe timed out, reconnecting immediately`);
        this.reconnectNow();
      },
    });
    this.wasAssistantPriority = mobileLinkPriority.isAssistantPriorityActive();
    this.wasDirectDeferred = mobileLinkPriority.shouldDeferBackgroundProbe("direct");
    this.priorityUnsub = mobileLinkPriority.subscribe((snap) => {
      if (this.closed) return;
      const nowAssistantPriority = snap.assistantPriorityActive;
      const nowDirectDeferred = snap.deferringBackgroundProbes;
      if (!this.wasAssistantPriority && nowAssistantPriority) {
        // Yield speculative background direct/WebRTC probes immediately while assistant is active.
        this.cancelSpeculativeDials();
      }
      this.wasAssistantPriority = nowAssistantPriority;
      if (this.wasDirectDeferred && !nowDirectDeferred) {
        if (this.pendingDirectResume && this.ws?.readyState === WebSocket.OPEN && AppState.currentState === "active") {
          const resetBackoff = this.foregroundDirectReset; this.pendingDirectResume = false; this.foregroundDirectReset = false;
          this.tryDirectAll(resetBackoff);
        }
      }
      this.wasDirectDeferred = nowDirectDeferred;
    });
    this.open();
    this.pingTimer = setInterval(() => {
      if (this.closed || AppState.currentState !== "active") return;
      this.ping(); this.tryDirectAll(false); this.sweepSilentDirectUpgrades();
    }, 20_000);
    this.appSub = AppState.addEventListener("change", (s: AppStateStatus) => {
      if (this.closed) return;
      this.clearForegroundReconnectTimer();
      const readyState = (this.ws ? this.ws.readyState : null) as MobileSocketReadyState;
      const action = mobileLinkPriority.onAppStateChange(s, readyState);
      switch (action.kind) {
        case "suspend":
          // Timers stop in the background; a pong check or drift probe started now would only misfire on return.
          this.pendingForegroundSync = true;
          this.clearPongWait();
          this.rttTracker.cancelPendingPing();
          this.clearPingScheduleTimers();
          for (const d of this.direct.values()) d.setSuspended(true);
          this.cancelDials(); this.fastReprobe.stopAll(); this.silentUpgrade.resetBackoff();
          return;
        case "probe_fast":
          // Back in front on an OPEN socket: probe with a tight 1.5s deadline on both welcomed
          // Relay sessions AND pre-welcome sockets that have never received an inbound frame
          // (catching half-open dead sockets before the user's next send hits 1006).
          for (const d of this.direct.values()) d.setSuspended(false);
          if (this.welcomed || !this.hasReceivedFrame) {
            this.pendingDirectResume = true; this.foregroundDirectReset = true;
            this.hb.probeFast(action.timeoutMs || FOREGROUND_RESUME_PROBE_TIMEOUT_MS);
          } else {
            this.ping();
            this.tryDirectAll(true);
          }
          return;
        case "reconnect_now":
          for (const d of this.direct.values()) d.setSuspended(false);
          this.pendingDirectResume = true; this.foregroundDirectReset = true;
          this.reconnectNow();
          return;
        case "defer_reconnect":
          for (const d of this.direct.values()) d.setSuspended(false);
          this.pendingDirectResume = true; this.foregroundDirectReset = true;
          this.foregroundReconnectTimer = setTimeout(() => {
            this.foregroundReconnectTimer = null;
            if (!this.closed && AppState.currentState === "active") {
              this.reconnectNow();
            }
          }, action.delayMs);
          return;
        case "ignore":
          return;
      }
    });
  }

  private detachWs(ws: WebSocket | null) {
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch { /* ignore already-closed socket */ }
  }

  private clearForegroundReconnectTimer() {
    if (this.foregroundReconnectTimer) { clearTimeout(this.foregroundReconnectTimer); this.foregroundReconnectTimer = null; }
  }

  private clearPingScheduleTimers() {
    if (this.baselinePingTimer) { clearTimeout(this.baselinePingTimer); this.baselinePingTimer = null; }
    if (this.stallFollowupPingTimer) { clearTimeout(this.stallFollowupPingTimer); this.stallFollowupPingTimer = null; }
  }

  private scheduleBaselinePing(delayMs: number) {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    if (this.baselinePingTimer) {
      clearTimeout(this.baselinePingTimer);
      this.baselinePingTimer = null;
    }
    this.baselinePingTimer = setTimeout(() => {
      this.baselinePingTimer = null;
      if (this.closed || AppState.currentState !== "active" || this.ws?.readyState !== WebSocket.OPEN) return;
      this.ping();
    }, delayMs);
  }

  private open(clearRtt = false) {
    if (this.closed) return;
    useLive.setState(clearRtt ? { link: "connecting", hasSnapshot: false, rttMs: null } : { link: "connecting", hasSnapshot: false });
    this.welcomed = false; this.relayStunUrls = []; this.relayBinaryPortal = false;
    this.portalCoalescer.reset();
    this.hasReceivedFrame = false;
    mobileLinkPriority.onSocketConnecting();
    let ws: WebSocket;
    if (!supportsCustomWsHeaders()) {
      void openAuthenticatedRelayWebSocket({ server: this.server, path: "/v1/ws", token: this.token, scope: "ws" })
        .then((res) => {
          if (this.closed) { if (res.kind === "opened") this.detachWs(res.result.ws); return; }
          if (res.kind === "unauthorized") { this.revoked(); return; }
          res.result.ws.binaryType = "arraybuffer";
          this.attachOpenedWs(res.result.ws);
        })
        .catch((e) => {
          applog("warn", "link", `WebSocket auth failed: ${(e as Error)?.message ?? String(e)}`);
          useLive.setState({ link: "offline", rttMs: null });
          if (!this.closed) this.retryTimer = setTimeout(() => this.open(), computeMobileBackoffMs(this.reconnectAttempt++));
        });
      return;
    }
    try {
      ws = openNativeHeaderRelayWebSocket({ server: this.server, path: "/v1/ws", token: this.token }).ws;
      ws.binaryType = "arraybuffer";
    } catch (e) {
      applog("warn", "link", `WebSocket construction failed: ${(e as Error)?.message ?? String(e)}`);
      useLive.setState({ link: "offline", rttMs: null });
      if (!this.closed) this.retryTimer = setTimeout(() => this.open(), computeMobileBackoffMs(this.reconnectAttempt++));
      return;
    }
    this.attachOpenedWs(ws);
  }

  private attachOpenedWs(ws: WebSocket) {
    this.ws = ws;
    ws.onopen = () => {
      if (this.closed || this.ws !== ws) return;
      applog("info", "link", "socket open");
      this.reconnectAttempt = 0;
      this.baselinePingScheduled = false;
      this.clearPingScheduleTimers();
      this.rttTracker.reset();
      this.hb.reset();
      mobileLinkPriority.onSocketOpen();
      const appBuild = (updateMod as { currentBuild?: () => string | undefined }).currentBuild?.();
      this.send({
        type: "hello",
        version: PROTOCOL_VERSION,
        platform: resolveMobilePlatform(),
        appVersion: updateMod.currentVersion() !== "0.0.0" ? updateMod.currentVersion() : resolveMobileAppVersion(),
        ...(appBuild ? { appBuild } : {}),
      });
      // Under new ids: an older relay or computer may still hold the old ones and refuse them as duplicates.
      // Streams on a direct link stay there.
      for (const s of [...this.streams.values()]) {
        if (s.via) continue;
        if (s.stream === "portal" && (this.suspendedPortalHosts.get(s.to) ?? 0) > 0) continue;
        const oldId = s.id; if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
        this.portalCoalescer.dropStream(oldId);
        this.streams.delete(oldId);
        s.id = this.streamId();
        if (s.stream === "session") { this.cursors().rename(oldId, s.id); s.needsResync = true; }
        if (s.stream === "portal") s.forceKeyframeOnce = true;
        this.streams.set(s.id, s);
        this.send({ type: "stream_subscribe", id: s.id, to: s.to, stream: s.stream, params: this.formatPortalStreamParams(s, undefined) });
        if (s.stream === "portal") s.onState?.({ status: "rehomed", via: "relay" });
      }
      // Baseline ping is intentionally deferred until after welcome / first snapshot hydration completes
      // so cold-start state hydration never inflates initial Relay RTT.
    };
    ws.onmessage = (ev) => {
      if (this.closed || this.ws !== ws) return;
      this.hasReceivedFrame = true;
      this.hb.onInboundActivity();
      mobileLinkPriority.onInboundActivity();
      if (this.pendingForegroundSync && this.welcomed) {
        this.pendingForegroundSync = false;
        this.dispatchFullStateSync("foreground_resume");
      }
      if (typeof ev.data !== "string") {
        this.rttTracker.cancelPendingPing();
        this.portalCoalescer.ingestBinary(ev.data, (bytes) => this.traffic.add("relay", "rx", bytes));
        return;
      }
      this.traffic.add("relay", "rx", ev.data);
      let frame: ServerFrame;
      try {
        const parsed = JSON.parse(String(ev.data)) as unknown;
        if (!parsed || typeof parsed !== "object") {
          this.rttTracker.cancelPendingPing();
          return;
        }
        frame = parsed as ServerFrame;
      } catch {
        this.rttTracker.cancelPendingPing();
        return;
      }
      if (frame.type !== "pong") {
        // Non-pong inbound activity satisfied hb.onInboundActivity(); stop any in-flight drift probe cleanly.
        this.rttTracker.cancelPendingPing();
      }
      this.onFrame(frame);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.needsReconnectSync = true;
      this.clearPongWait();
      this.clearPingScheduleTimers();
      this.rttTracker.reset();
      mobileLinkPriority.onSocketClose();
      (assistantMod as { onAssistantSocketDisconnected?: () => void }).onAssistantSocketDisconnected?.();
      this.cancelDials(); this.fastReprobe.stopAll(); this.silentUpgrade.resetBackoff();
      this.failPending("offline", "连接断开了");
      if (!this.closed) {
        this.notifyRelayStreamsDown("offline", "连接断开了");
      }
      if (this.closed) return;
      const delayMs = computeMobileBackoffMs(this.reconnectAttempt);
      this.reconnectAttempt += 1;
      applog(this.welcomed ? "warn" : "info", "link", `socket closed ${ev.code}${ev.reason ? ` ${ev.reason}` : ""}${this.welcomed ? "" : " before welcome"}, retry in ${(delayMs / 1000).toFixed(1)}s`);
      // The relay closes a revoked device's socket with 4001 (apps/relay/src/server.ts); 4401 accepted too.
      if (ev.code === REVOKED_CLOSE_CODE || ev.code === 4401) {
        this.revoked();
        return;
      }
      useLive.setState({ link: "offline", rttMs: null });
      this.retryTimer = setTimeout(() => this.open(), delayMs);
      // A token revoked while this phone was away is refused at the HTTP upgrade (401),
      // which a WebSocket only reports as a plain close. Ask the relay so we stop retrying forever.
      if (!this.welcomed) {
        tokenStillValid(this.server, this.token).then((ok) => {
          if (!ok && !this.closed && this.ws === null) this.revoked();
        });
      }
    };
  }

  /** Permanently tears down socket, timers, AppState listener & direct links on token revocation (CLI-P1-12). */
  private revoked() {
    applog("error", "link", "this phone's token was revoked or refused");
    this.closed = true;
    this.clearPongWait();
    this.clearPingScheduleTimers();
    this.rttTracker.reset();
    this.clearForegroundReconnectTimer();
    this.releaseDeferredProbeWaiters(true);
    this.priorityUnsub?.();
    this.priorityUnsub = null;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.appSub?.remove();
    this.appSub = null;
    for (const d of [...this.direct.values()]) d.close();
    for (const s of this.streams.values()) if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
    this.direct.clear(); this.cancelDials(); this.fastReprobe.stopAll(); this.directTry.clear();
    this.lastGoodDirectAddr.clear(); this.relayStunUrls = [];
    const prevWs = this.ws;
    this.ws = null;
    this.detachWs(prevWs);
    this.failPending("unauthorized", "这台手机的授权已失效，请重新配对");
    clearMobileAssistantAttachmentCache();
    useLive.setState({ link: "unauthorized", direct: {}, rttMs: null, lastError: "这台手机的授权已失效，请重新配对" });
  }

  private reconnectNow() {
    if (this.closed) return;
    this.needsReconnectSync = true;
    this.clearForegroundReconnectTimer();
    this.clearPingScheduleTimers();
    this.rttTracker.reset();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.clearPongWait();
    this.reconnectAttempt = 0;
    mobileLinkPriority.noteReconnectDispatched();
    (assistantMod as { onAssistantSocketDisconnected?: () => void }).onAssistantSocketDisconnected?.();
    const prevWs = this.ws;
    this.ws = null;
    this.detachWs(prevWs);
    this.cancelDials(); this.fastReprobe.stopAll(); this.silentUpgrade.resetBackoff();
    // Calls sent on the old socket will never be answered: fail them now so they are asked again on the new one.
    this.failPending("offline", "连接断开了");
    this.notifyRelayStreamsDown("offline", "连接断开了");
    this.open(true);
  }

  private notifyRelayStreamsDown(code: RpcError["code"], message: string) {
    for (const s of [...this.streams.values()]) {
      if (s.via) continue;
      try {
        s.onState?.({ status: "error", code, message });
      } catch {
        // ignore listener failure
      }
    }
  }

  private clearPongWait() {
    this.hb.reset();
    this.rttTracker.cancelPendingPing();
  }

  private onFrame(f: ServerFrame) {
    if (this.closed || !f || typeof f !== "object") return;
    switch (f.type) {
      case "welcome": {
        this.welcomed = true; this.relayStunUrls = normalizeStunUrlList(f.relayStunUrls);
        this.relayBinaryPortal = (f as { binaryPortal?: boolean }).binaryPortal === true;
        mobileLinkPriority.onSocketWelcome();
        const mergedTutorial =
          f.tutorialStatus !== undefined
            ? mergeMobileTutorialStatus(useSettings.getState().tutorialStatus, f.tutorialStatus)
            : useSettings.getState().tutorialStatus;
        if (mergedTutorial !== useSettings.getState().tutorialStatus) {
          useSettings.getState().set({ tutorialStatus: mergedTutorial });
        }
        useLive.setState({ self: f.device, link: "online", lastError: null, tutorialServerSynced: true });
        if (f.lifecycle) {
          applyMobileLifecycleState(f.lifecycle);
        } else {
          void hydrateMobileLifecycleFallback(this.server, this.token);
        }
        if (f.uiState) {
          applyMobileRemoteUiState(f.uiState, { selfDeviceId: f.device.id });
        } else {
          void hydrateMobileServerUiStateFallback();
        }
        updateMod.notifyReleaseAvailable(f.latestRelease || f.serverVersion);
        // Catch up on anything the assistant said, config, and settings immediately on welcome
        // without duplicate `loadAssistant()` calls (hydrateMobileAssistantOnWelcome loads thread+config+settings once).
        void import("./assistant").then((m) => { if (m.hydrateMobileAssistantOnWelcome) m.hydrateMobileAssistantOnWelcome?.(); else void assistantMod.loadAssistant(); }).catch(() => {});
        void import("./assistantWorkspace").then(m => m.invalidateAssistantWorkspace()).catch(() => {});
        onLinkBack();
        void import("./assistant").then((m) => m.notifyTeaReconnect?.()).catch(() => {});
        if (this.needsReconnectSync || this.pendingForegroundSync) {
          this.needsReconnectSync = false; this.pendingForegroundSync = false;
          this.dispatchFullStateSync("welcome_reconnect");
        }
        if (!this.baselinePingScheduled) {
          this.scheduleBaselinePing(BASELINE_PING_POST_HYDRATION_DELAY_MS * WELCOME_BASELINE_PING_FALLBACK_MULT);
        }
        break;
      }
      case "tutorial_state": {
        const mergedTutorial = mergeMobileTutorialStatus(useSettings.getState().tutorialStatus, f.status);
        if (mergedTutorial !== useSettings.getState().tutorialStatus) {
          useSettings.getState().set({ tutorialStatus: mergedTutorial });
        }
        useLive.setState({ tutorialServerSynced: true });
        break;
      }
      case "lifecycle_state": {
        applyMobileLifecycleState(f.lifecycle);
        break;
      }
      case "ui_state": {
        applyMobileRemoteUiState(f.uiState);
        break;
      }
      case "release_update":
        updateMod.notifyReleaseAvailable(f.version);
        break;
      case "snapshot": {
        const live = useLive.getState();
        const { devices, agents, directRefreshIds } = reconcileMobileSnapshotWithDirect({
          incomingDevices: f.devices, reconciledDevices: reconcileDeviceMap(live.devices, f.devices),
          reconciledAgents: reconcileAgentsRecord(live.agents, f.agents), prevAgents: live.agents,
          direct: this.direct, relayOnlineByHost: (this.relayOnlineByHost ??= new Map()),
        });
        for (const id of this.directTry.keys()) {
          if (devices[id]?.kind !== "host") this.removeDirect(id);
          else if (this.relayOnlineByHost?.get(id) === false) this.hostOffline(id);
        }
        const after = useLive.getState();
        if (after.devices !== devices || after.agents !== agents || after.link !== "online" || !after.hasSnapshot) {
          useLive.setState({ devices, agents, link: "online", hasSnapshot: true });
        }
        for (const id of directRefreshIds) {
          const dl = this.direct.get(id);
          if (dl?.open) verifyMobileDirectAgents<Agent>({ hostId: id, link: dl, isCurrent: () => !this.closed && this.direct.get(id) === dl, busy: (this.directAgentsBusy ??= new Set()), apply: (list) => useLive.setState((s) => { const prev = s.agents[id]; const next = reconcileAgentList(prev, list); return next === prev ? s : { agents: { ...s.agents, [id]: next } }; }) });
        }
        if (!this.baselinePingScheduled) {
          this.baselinePingScheduled = true;
          this.scheduleBaselinePing(BASELINE_PING_POST_HYDRATION_DELAY_MS);
        }
        this.tryDirectAll(false);
        break;
      }
      case "device": {
        if (f.device.kind === "host") (this.relayOnlineByHost ??= new Map()).set(f.device.id, Boolean(f.device.online));
        const dl = f.device.kind === "host" && !f.device.online ? this.direct.get(f.device.id) : undefined;
        const stored = dl?.open ? { ...f.device, online: true } : f.device;
        useLive.setState((s) => ({ devices: { ...s.devices, [f.device.id]: stored } }));
        if (f.device.kind !== "host") this.removeDirect(f.device.id);
        else if (f.device.online) { this.tryDirect(f.device.id, false); this.resubscribeHostSessionStreams(f.device.id); }
        else { this.hostOffline(f.device.id); if (dl?.open) verifyMobileDirectAgents<Agent>({ hostId: f.device.id, link: dl, isCurrent: () => !this.closed && this.direct.get(f.device.id) === dl, busy: (this.directAgentsBusy ??= new Set()), apply: (list) => useLive.setState((s) => { const prev = s.agents[f.device.id]; const next = reconcileAgentList(prev, list); return next === prev ? s : { agents: { ...s.agents, [f.device.id]: next } }; }) }); }
        break;
      }
      case "device_removed": {
        this.relayOnlineByHost?.delete(f.id); this.removeDirect(f.id);
        useLive.setState((s) => { const devices = { ...s.devices }, agents = { ...s.agents }, direct = { ...s.direct }; delete devices[f.id]; delete agents[f.id]; delete direct[f.id]; return { devices, agents, direct }; });
        break;
      }
      case "agents": {
        const dl = this.direct.get(f.deviceId);
        if (shouldPreserveMobileDirectAgentsOnEmptyRelayFrame({ incomingCount: f.agents.length, prevCount: useLive.getState().agents[f.deviceId]?.length ?? 0, directOpen: Boolean(dl?.open) })) {
          verifyMobileDirectAgents<Agent>({ hostId: f.deviceId, link: dl!, isCurrent: () => !this.closed && this.direct.get(f.deviceId) === dl, busy: (this.directAgentsBusy ??= new Set()), apply: (list) => useLive.setState((s) => { const prev = s.agents[f.deviceId]; const next = reconcileAgentList(prev, list); return next === prev ? s : { agents: { ...s.agents, [f.deviceId]: next } }; }) });
          break;
        }
        useLive.setState((s) => { const prev = s.agents[f.deviceId]; const next = reconcileAgentList(prev, f.agents); return next === prev ? s : { agents: { ...s.agents, [f.deviceId]: next } }; });
        break;
      }
      case "stream_open": {
        const s = this.streams.get(f.id);
        if (f.error) {
          const code = f.error.code;
          const permanent = code === "bad_request" || code === "forbidden" || code === "unsupported" || (code === "not_found" && s?.stream !== "session");
          if (permanent) { if (s?.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; } this.streams.delete(f.id); }
          else if (s && code === "not_found") {
            (s as { transientNotFound?: boolean }).transientNotFound = true;
            const agKey = s.params && typeof s.params === "object" ? (s.params as { agent?: unknown }).agent : undefined;
            const ag = typeof agKey === "string" ? (useLive.getState().agents[s.to] ?? []).find((x) => x.key === agKey) : undefined;
            const attempt = s.bindRetryAttempt ?? 0;
            if (shouldScheduleMobileFastBindRetry(ag, attempt)) {
              s.bindRetryAttempt = attempt + 1; if (s.bindRetryTimer) clearTimeout(s.bindRetryTimer);
              const expectedId = s.id; s.bindRetryTimer = setTimeout(() => { s.bindRetryTimer = undefined; if (!this.closed && s.id === expectedId && this.streams.get(expectedId) === s) this.openStream(s); }, computeMobileFastBindRetryDelayMs(attempt));
            }
          }
          if (s && code !== "not_found") applog("warn", "stream", `${s.stream} stream failed: ${code}: ${f.error.message}`, { to: s.to });
          s?.onState?.({ status: "error", code, message: f.error.message });
        } else {
          if (s) {
            if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
            s.bindRetryAttempt = 0; s.needsResync = false; (s as { transientNotFound?: boolean }).transientNotFound = false;
            const sk = f.result && typeof f.result === "object" ? (f.result as { sessionKey?: unknown }).sessionKey : undefined;
            if (s.stream === "session" && typeof sk === "string" && sk.trim()) this.cursors().setSession(s.id, sk);
          }
          s?.onState?.({ status: "open", result: f.result });
        }
        break;
      }
      case "stream_event": {
        const s = this.streams.get(f.id);
        if (!s) break;
        if (s.stream === "session") {
          if (this.cursors().isLateRawEvent(s.id, f.event)) break;
          this.cursors().observeRawEvent(s.id, f.event);
        }
        s.onEvent(f.event);
        break;
      }
      case "rpc_result": {
        const p = this.pending.get(f.id);
        if (!p) return;
        this.pending.delete(f.id);
        clearTimeout(p.timer);
        if (f.error && f.error.code !== "not_found") applog("warn", "rpc", `${p.method ?? "call"} failed: ${f.error.code}${p.method?.startsWith("portal.") ? "" : `: ${f.error.message}`}`, { to: p.to });
        if (f.error) {
          const { code, message } = f.error;
          // Existing relays report a lost host connection after forwarding as an offline response.
          p.reject(new RelayError(code, message, code === "timeout" || (code === "offline" && message === "电脑端断开了连接")));
        }
        else p.resolve(f.result);
        break;
      }
      case "pong": {
        const outcome = this.rttTracker.onPongReceived(f.t);
        this.clearPongWait();
        if (outcome.accepted && outcome.medianRttMs !== null) {
          useLive.setState({ rttMs: outcome.medianRttMs });
        } else if (outcome.stalled && outcome.needsFollowupPing && !this.stallFollowupPingTimer) {
          // Local JS main-thread stall inflated pong elapsed time: preserve clean median RTT and run 1 clean follow-up ping.
          this.stallFollowupPingTimer = setTimeout(() => {
            this.stallFollowupPingTimer = null;
            if (!this.closed && AppState.currentState === "active" && this.ws?.readyState === WebSocket.OPEN) {
              this.ping();
            }
          }, 0);
        }
        break;
      }
      case "error":
        applog("warn", "link", `relay error: ${f.error.message}`);
        useLive.setState({ lastError: f.error.message });
        break;
      case "assistant_memories":
        void import("./assistantConfig").then((m) => m.onAssistantMemoriesFrame?.(f)).catch(() => {});
        break;
      case "bot_room_changed": notifyMobileBotRoomChanged(f.roomId); break;
      default:
        // Viewers never execute rpc; unknown frames (including tea_*) forward to assistantMod.
        assistantMod.onAssistantFrame(f);
        break;
    }
  }

  private send(frame: ClientFrame): boolean {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const text = JSON.stringify(frame);
      this.ws.send(text);
      this.traffic.add("relay", "tx", text);
      return true;
    } catch { return false; }
  }

  private failPending(code: RpcError["code"], message: string) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new RelayError(code, message, true));
    }
    this.pending.clear();
  }

  ping() {
    if (this.closed) return;
    this.hb.ping();
  }

  sendViewerActivity(frame: Omit<ViewerActivityFrame, "type">): boolean {
    if (this.closed) return false;
    return this.send({
      type: "viewer_activity",
      ...frame,
    });
  }

  private streamId() {
    return `s${Date.now().toString(36)}${(this.seq++).toString(36)}`;
  }

  private resolveStreamParams(s: Stream): unknown {
    if (s.getParams) {
      try {
        s.params = s.getParams();
      } catch {
        // Keep last valid snapshot if dynamic getter throws.
      }
    }
    return s.params;
  }

  private syncPortalStreamConfig(to: string, rpcParams: unknown): void {
    for (const s of this.streams.values()) {
      if (s.to !== to || s.stream !== "portal" || s.getParams) continue;
      const merged = mergePortalStreamConfigParams(s.params, rpcParams);
      if (merged !== s.params) s.params = merged;
    }
  }

  subscribe(to: string, stream: StreamKind, params: unknown, onEvent: StreamEvent, onState?: StreamEvent): StreamSubscription {
    const link = this.direct.get(to);
    const relayRtt = useLive.getState().rttMs;
    const relayOpen = this.ws?.readyState === WebSocket.OPEN;
    const preferRelay = link ? shouldMobilePreferRelayOverDirect({ relayOpen, hostId: to, link, relayRttMs: relayRtt, stream, relayPref: this.pref() }) : false;
    const useDirect = Boolean(link?.open && !preferRelay && (!relayOpen || link.canHostStream(stream, relayRtt)));
    const getParams = typeof params === "function" ? (params as () => unknown) : undefined;
    let initialParams: unknown = params;
    if (getParams) { try { initialParams = getParams(); } catch { initialParams = {}; } }
    const entry: Stream = { id: this.streamId(), to, stream, params: initialParams, getParams, onEvent, onState, via: useDirect ? link : undefined };
    this.streams.set(entry.id, entry);
    this.openStream(entry);
    if (!entry.via) this.tryDirect(to, false);
    const unsub: StreamSubscription = () => {
      if (entry.bindRetryTimer) { clearTimeout(entry.bindRetryTimer); entry.bindRetryTimer = undefined; }
      this.portalCoalescer.dropStream(entry.id);
      this.cursors().delete(entry.id);
      if (this.streams.get(entry.id) === entry) this.streams.delete(entry.id);
      const attempt = this.directTry.get(to);
      if (attempt?.retry && !this.subscribed(to)) { clearTimeout(attempt.retry); attempt.retry = undefined; }
      if (entry.via) entry.via.unsubscribe(entry.id);
      else this.send({ type: "stream_unsubscribe", id: entry.id, to });
    };
    unsub.updateParams = (nextParams: unknown) => {
      if (typeof nextParams === "function") {
        entry.getParams = nextParams as () => unknown;
        this.resolveStreamParams(entry);
      } else {
        entry.getParams = undefined;
        entry.params = nextParams;
      }
    };
    return unsub;
  }

  directEndpoint(to: string): { addr: string; port: number } | null {
    const link = this.direct.get(to);
    return link?.open && link.kind !== "webrtc-p2p" && link.kind !== "native-udp-p2p" && link.port > 0 ? { addr: link.addr, port: link.port } : null;
  }

  suspendPortalStreams(to: string): () => void {
    const nextCount = (this.suspendedPortalHosts.get(to) ?? 0) + 1;
    this.suspendedPortalHosts.set(to, nextCount);
    if (nextCount === 1) {
      for (const s of [...this.streams.values()]) {
        if (s.to !== to || s.stream !== "portal") continue;
        if (s.via) s.via.unsubscribe(s.id);
        else this.send({ type: "stream_unsubscribe", id: s.id, to });
      }
    }
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      const left = Math.max(0, (this.suspendedPortalHosts.get(to) ?? 0) - 1);
      if (left > 0) {
        this.suspendedPortalHosts.set(to, left);
        return;
      }
      this.suspendedPortalHosts.delete(to);
      if (this.closed) return;
      for (const s of [...this.streams.values()]) {
        if (s.to !== to || s.stream !== "portal") continue;
        this.openStream(s);
      }
    };
  }

  private dispatchFullStateSync(reason: MobileFullSyncReason) {
    if (this.closed) return;
    runMobileSocketFullSync({
      reason, isClosed: () => this.closed,
      clearWatermarks: () => { clearMobileAssistantStateEtag(); clearMobileSessionEventsCache(); },
      refreshAssistantAndConfig: () => {
        void import("./assistant").then((m) => { if (m.hydrateMobileAssistantOnWelcome) m.hydrateMobileAssistantOnWelcome?.(); else void assistantMod.loadAssistant(); }).catch(() => {});
        void import("./assistantWorkspace").then((m) => m.invalidateAssistantWorkspace()).catch(() => {});
        onLinkBack();
      },
      refreshDevices: () => { void rest<{ devices?: Device[] }>(this.server, "/v1/devices", { token: this.token }).then((r) => { if (!this.closed && Array.isArray(r?.devices)) useLive.setState((s) => ({ devices: reconcileDeviceMap(s.devices, r.devices!) })); }).catch(() => {}); },
      resyncSessionStreams: () => {
        for (const s of [...this.streams.values()]) {
          if (s.stream !== "session") continue;
          const oldId = s.id; s.needsResync = true;
          if (s.via) s.via.unsubscribe(oldId); else this.send({ type: "stream_unsubscribe", id: oldId, to: s.to });
          this.streams.delete(oldId); s.id = this.streamId(); this.cursors().rename(oldId, s.id); this.streams.set(s.id, s); this.openStream(s);
        }
      },
      refreshOnlineHostAgents: () => {
        for (const d of Object.values(useLive.getState().devices)) {
          if (d.kind === "host" && d.online) {
            void this.call(d.id, "agents.list", {}, 8_000).then((res) => { const list = (res as { agents?: Agent[] } | null)?.agents; if (!this.closed && Array.isArray(list)) useLive.setState((s) => { const prev = s.agents[d.id]; const next = reconcileAgentList(prev, list); return next === prev ? s : { agents: { ...s.agents, [d.id]: next } }; }); }).catch(() => {});
          }
        }
      },
    });
  }

  private formatPortalStreamParams(s: Stream, via?: DirectLink): unknown {
    const rawParams = this.resolveStreamParams(s);
    if (s.stream === "session") return this.cursors().buildSubscribeParams(s.id, rawParams, Boolean(s.needsResync));
    if (s.stream !== "portal") return rawParams;
    const forceKeyframe = Boolean(s.forceKeyframeOnce);
    s.forceKeyframeOnce = false;
    return augmentMobilePortalStreamParams(rawParams, via, !this.welcomed || this.relayBinaryPortal, forceKeyframe);
  }

  private openStream(s: Stream) {
    if (s.stream === "portal" && (this.suspendedPortalHosts.get(s.to) ?? 0) > 0) return;
    if (s.via) {
      const id = s.id;
      if (s.via.subscribe(id, s.stream, this.formatPortalStreamParams(s, s.via))) return;
      if (this.streams.get(id) !== s) return;
      s.via = undefined;
    }
    const sent = this.send({ type: "stream_subscribe", id: s.id, to: s.to, stream: s.stream, params: this.formatPortalStreamParams(s, undefined) });
    if (!sent) s.onState?.({ status: "error", message: "还没连上服务器" });
  }

  /** Moves every stream of `to` onto its best path now: healthy direct link when eligible, else the relay. */
  private rehome(to: string) {
    const link = this.direct.get(to);
    const relayRtt = useLive.getState().rttMs;
    const relayOpen = isMobileHostReachableViaRelay(this.ws?.readyState === WebSocket.OPEN, this.relayOnlineByHost, to);
    for (const s of [...this.streams.values()]) {
      if (s.to !== to) continue;
      const preferRelay = link ? shouldMobilePreferRelayOverDirect({ relayOpen, hostId: to, link, relayRttMs: relayRtt, stream: s.stream, relayPref: this.pref() }) : false;
      const target = link?.open && !preferRelay && (!relayOpen || link.canHostStream(s.stream, relayRtt)) ? link : undefined;
      if (s.via === target) continue;
      const oldId = s.id; if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
      this.portalCoalescer.dropStream(oldId);
      if (s.via) s.via.unsubscribe(oldId);
      else this.send({ type: "stream_unsubscribe", id: oldId, to });
      this.streams.delete(oldId);
      s.id = this.streamId();
      if (s.stream === "session") { this.cursors().rename(oldId, s.id); s.needsResync = true; }
      if (s.stream === "portal") s.forceKeyframeOnce = true;
      s.via = target;
      this.streams.set(s.id, s);
      this.openStream(s);
      if (s.stream === "portal") s.onState?.({ status: "rehomed", via: target ? target.kind : "relay" });
    }
  }

  private tryDirectAll(now: boolean) {
    if (this.closed || AppState.currentState !== "active") return;
    if (now) this.silentUpgrade.resetBackoff();
    const onlineIds = Object.values(useLive.getState().devices).filter((d) => d.kind === "host" && d.online).map((d) => d.id);
    for (const item of prioritizeMobileMultiHostDialOrder(onlineIds, { subscribedHostIds: new Set([...this.streams.values()].map((s) => s.to)), netbirdKnownHostIds: this.netbirdKnownHosts })) this.tryDirect(item.hostId, now);
  }
  private buildDirectHandlers(): DirectHandlers {
    return { traffic: this.traffic, onStream: (frame) => this.onFrame(frame as ServerFrame), onClose: (link) => this.directGone(link), onDegraded: (link, reason) => { if (link.kind === "webrtc-p2p") recordMobileWebRtcEvent({ phase: "degraded", to: link.to, rttMs: link.getRttMs(), reason }); this.directDegraded(link, reason); }, getRelayRttMs: () => useLive.getState().rttMs, onWebRtcTelemetry: (ev) => recordMobileWebRtcEvent(ev) };
  }
  private sweepSilentDirectUpgrades() {
    if (this.closed || AppState.currentState !== "active" || this.ws?.readyState !== WebSocket.OPEN || mobileRouteMemory.getRoutePreference() === "relay_only") return;
    if (!this.silentUpgradeAbort || this.silentUpgradeAbort.signal.aborted) this.silentUpgradeAbort = new AbortController();
    const signal = this.silentUpgradeAbort.signal;
    const remoteHostIds = Object.values(useLive.getState().devices).filter((d) => d.kind === "host" && d.online).map((d) => d.id);
    this.silentUpgrade.sweepHosts({
      remoteHostIds, subscribedHostIds: new Set([...this.streams.values()].map((s) => s.to)), netbirdKnownHostIds: this.netbirdKnownHosts, maxPerSweep: MAX_DIRECT_DIALS, signal,
      isHostSkipped: (id) => { const st = this.directTry.get(id); return Boolean(st?.dial || st?.unsupported || st?.next === Infinity || (!this.direct.get(id)?.open && st && Date.now() < st.next)); },
      getCurrentLink: (id) => this.direct.get(id), getRelayRttMs: () => useLive.getState().rttMs,
      dialTcpCandidate: (id, priority) => withDirectDialSlot(this.dialPool, { priority, signal }, async () => {
        if (this.closed || signal.aborted || AppState.currentState !== "active" || this.ws?.readyState !== WebSocket.OPEN) return null;
        const offer = (await this.relayCall(id, "direct.offer", {}, DIRECT_OFFER_MS, signal)) as DirectOffer;
        if (mobileOfferHasNetBirdEndpoint(offer)) this.netbirdKnownHosts.add(id);
        return this.closed || signal.aborted || AppState.currentState !== "active" ? null : await DirectLink.open(id, { ...offer, addrs: orderDirectOfferAddrs(offer.addrs, this.lastGoodDirectAddr.get(id)) }, this.buildDirectHandlers(), signal);
      }),
      onUnsupported: (id) => { const st = this.directTry.get(id) ?? { next: 0, fails: 0, stallEvictions: 0 }; st.tcpUnsupported = true; this.directTry.set(id, st); },
      onPromote: (to, link, prevLink, reason) => {
        if (this.closed || signal.aborted || AppState.currentState !== "active" || !link.open) { link.close(); return; }
        const st = this.directTry.get(to); if (st) { st.fails = 0; st.next = 0; }
        if (link.meshProvider === "netbird") this.netbirdKnownHosts.add(to);
        this.fastReprobe.stop(to); this.lastGoodDirectAddr.set(to, link.addr); this.direct.set(to, link);
        useLive.setState((s) => ({ direct: { ...s.direct, [to]: link.addr } }));
        applog("info", "link", `silent direct upgrade (${reason}) via ${link.kind}`, { to });
        this.rehome(to); if (prevLink && prevLink !== link) prevLink.close();
      },
    });
  }

  forceDirectNow(to: string) {
    if (this.closed) return;
    const existing = this.direct.get(to);
    if (existing?.open) {
      existing.pingNow();
      return;
    }
    // Mounts and failed file lookups may all request a probe within the same retry cycle.
    this.tryDirect(to, false);
  }

  directLink(to: string): DirectLink | null {
    const d = this.direct.get(to);
    return d?.open ? d : null;
  }

  private subscribed(to: string) {
    for (const stream of this.streams.values()) if (stream.to === to) return true;
    return false;
  }

  private clearAttemptAuxTimers(t: DirectAttempt) {
    if (t.healthyResetTimer) { clearTimeout(t.healthyResetTimer); t.healthyResetTimer = undefined; }
    if (t.burstProbeTimer) { clearTimeout(t.burstProbeTimer); t.burstProbeTimer = undefined; }
  }

  private cancelDial(to: string) {
    const t = this.directTry.get(to);
    if (!t) return;
    clearTimeout(t.retry); t.retry = undefined;
    if (t.burstProbeTimer) { clearTimeout(t.burstProbeTimer); t.burstProbeTimer = undefined; }
    t.dial?.abort(); t.dial = undefined;
  }

  private cancelDials() {
    this.silentUpgradeAbort?.abort(); this.silentUpgradeAbort = null;
    for (const to of this.directTry.keys()) this.cancelDial(to);
  }

  /** Cancels speculative unsubscribed background direct dials when assistant priority engages. */
  private cancelSpeculativeDials() {
    let cancelled = false;
    for (const [to, attempt] of this.directTry.entries()) {
      if (this.subscribed(to)) continue;
      if (attempt.dial || attempt.retry) {
        this.cancelDial(to);
        cancelled = true;
      }
    }
    if (cancelled) {
      this.pendingDirectResume = true;
    }
  }

  private resubscribeHostSessionStreams(to: string) {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) return;
    for (const s of [...this.streams.values()]) {
      if (s.to !== to || s.stream !== "session" || s.via || !(s as { transientNotFound?: boolean }).transientNotFound) continue;
      (s as { transientNotFound?: boolean }).transientNotFound = false;
      const oldId = s.id; if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
      this.streams.delete(oldId);
      s.id = this.streamId();
      this.cursors().rename(oldId, s.id); s.needsResync = true;
      this.streams.set(s.id, s);
      this.send({ type: "stream_subscribe", id: s.id, to: s.to, stream: s.stream, params: this.formatPortalStreamParams(s, undefined) });
    }
  }

  private hostOffline(to: string) {
    this.cancelDial(to);
    if (this.directTry.get(to)?.unsupported) this.directTry.delete(to);
  }

  private removeDirect(to: string) {
    this.cancelDial(to); this.fastReprobe.stop(to);
    const attempt = this.directTry.get(to);
    if (attempt) this.clearAttemptAuxTimers(attempt);
    this.directTry.delete(to);
    this.lastGoodDirectAddr.delete(to);
    const link = this.direct.get(to);
    this.direct.delete(to);
    link?.close();
    if (link) useLive.setState(s => {
      const direct = {...s.direct};
      delete direct[to];
      return {direct};
    });
    for (const stream of this.streams.values()) {
      if (stream.to !== to) continue;
      this.streams.delete(stream.id);
      stream.onState?.({status:"error", code:"not_found", message:"设备已移除"});
    }
  }

  private canDial(to: string) {
    const device = useLive.getState().devices[to];
    return !this.closed && AppState.currentState === "active" && this.ws?.readyState === WebSocket.OPEN &&
      device?.kind === "host" && device.online && !this.direct.get(to)?.open;
  }

  private scheduleFastReprobe(to: string) {
    if (!this.closed && mobileRouteMemory.getRoutePreference() !== "relay_only") this.fastReprobe.schedule(to, () => { if (this.canDial(to)) this.tryDirect(to, false); }, () => !this.closed && !this.direct.get(to)?.open && this.ws?.readyState === WebSocket.OPEN);
  }
  private scheduleRetry(to: string, t: DirectAttempt) {
    if (t.retry || !this.canDial(to) || !this.subscribed(to) || !Number.isFinite(t.next)) return;
    t.retry = setTimeout(() => {
      t.retry = undefined;
      if (this.directTry.get(to) === t && this.subscribed(to)) this.tryDirect(to, false);
    }, Math.max(0, t.next - Date.now()));
  }

  private armHealthyResetTimer(to: string, t: DirectAttempt, link: DirectLink) {
    if (t.healthyResetTimer) {
      clearTimeout(t.healthyResetTimer);
      t.healthyResetTimer = undefined;
    }
    t.healthyResetTimer = setTimeout(() => {
      t.healthyResetTimer = undefined;
      if (this.closed || this.direct.get(to) !== link || !link.open) return;
      if (link.isDegradedForInteractive(useLive.getState().rttMs)) return;
      t.fails = 0;
      t.stallEvictions = 0;
    }, MOBILE_DIRECT_HEALTHY_RESET_MS);
  }

  private hasActivePortalStreamOnDirect(to: string, link: DirectLink): boolean {
    for (const s of this.streams.values()) {
      if (s.to === to && s.stream === "portal" && s.via === link) return true;
    }
    return false;
  }

  private directDegraded(link: DirectLink, reason: string) {
    if (this.closed || this.direct.get(link.to) !== link) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    applog("warn", "link", `direct link degraded (${reason}), routing interactive traffic via relay`, { to: link.to });
    useLive.setState((s) => {
      if (!(link.to in s.direct)) return s;
      const direct = { ...s.direct };
      delete direct[link.to];
      return { direct };
    });
    this.rehome(link.to);
    if (link.kind === "webrtc-p2p" && (isProxyHairpinEvictReason(reason) || !this.hasActivePortalStreamOnDirect(link.to, link))) {
      link.evictForStall(reason);
    }
  }

  retryDirect(to: string): boolean { if (!this.canDial(to)) return false; this.tryDirect(to, true); return true; }

  /** Keep the relay active while negotiating. Every attempt belongs to exactly one device generation. */
  private tryDirect(to: string, now: boolean) {
    if (!this.canDial(to) || mobileRouteMemory.getRoutePreference() === "relay_only") return;
    const prioritySnap = mobileLinkPriority.getSnapshot();
    const deferForRecovery =
      this.welcomed &&
      (prioritySnap.recoveryPhase === "probing" || prioritySnap.recoveryPhase === "stabilizing");
    const deferForAssistant = prioritySnap.assistantPriorityActive;
    // Never fire direct.offer / webrtc.offer on an unproven half-open welcomed socket, or speculatively
    // while foreground recovery / assistant streaming owns cellular bandwidth.
    if (
      (this.welcomed && prioritySnap.recoveryPhase === "probing") ||
      ((deferForRecovery || deferForAssistant) && !this.subscribed(to))
    ) {
      this.pendingDirectResume = true;
      return;
    }
    const t: DirectAttempt = this.directTry.get(to) ?? { next: 0, fails: 0, stallEvictions: 0 };
    this.directTry.set(to, t);
    if (t.dial || t.unsupported || t.next === Infinity) return;
    if (!now && Date.now() < t.next) return this.scheduleRetry(to, t);
    if (now) { t.fails = 0; t.stallEvictions = 0; t.next = 0; }
    clearTimeout(t.retry); t.retry = undefined;
    const dial = new AbortController();
    t.dial = dial;
    const current = () => !dial.signal.aborted && t.dial === dial && this.directTry.get(to) === t && this.canDial(to);
    void (async () => {
      const release = await this.dialPool.acquire({ priority: now || this.subscribed(to) ? "high" : "normal", signal: dial.signal });
      try {
        if (!current()) return;
        if (!release) { t.next = Date.now() + computeMobileBackoffMs(t.fails, DIRECT_RETRY); return this.scheduleRetry(to, t); }
        const handlers = this.buildDirectHandlers();
        let link: DirectLink;
        try {
          if (t.tcpUnsupported) throw new RelayError("unsupported", "直连不支持");
          const offer = await this.relayCall(to, "direct.offer", {}, DIRECT_OFFER_MS, dial.signal) as DirectOffer;
          if (mobileOfferHasNetBirdEndpoint(offer)) { t.hasNetBirdCandidate = true; this.netbirdKnownHosts.add(to); }
          if (!current()) return;
          const addrs = orderDirectOfferAddrs(offer.addrs, this.lastGoodDirectAddr.get(to));
          link = await DirectLink.open(to, {...offer, addrs}, handlers, dial.signal);
        } catch (error) {
          // WS may be disabled or unreachable even though the host supports the separate ICE RPC.
          if (!current() || mobileRouteMemory.getRoutePreference() === "relay_only") return;
          if (error instanceof RelayError && error.code !== "unsupported") throw error;
          if (error instanceof DirectError && (error.code === "forbidden" || error.code === "unauthorized")) throw error;
          const rtc = await dialMobileRtc(to, offer =>
            this.relayCall(to, "webrtc.offer", offer, MOBILE_RTC_SIGNAL_MS, dial.signal) as Promise<WebRtcAnswerResult>,
            {signal: dial.signal, traffic: this.traffic, relayStunUrls: this.relayStunUrls}).catch(rtcError => {
              if (current() && error instanceof RelayError && error.code === "unsupported" && rtcError?.code === "unsupported") {
                t.unsupported = true;
              }
              throw rtcError;
            });
          link = DirectLink.fromRtc(to, rtc, handlers);
        }
        if (!current() || !link.open) return link.close();
        if (link.kind === "webrtc-p2p" && this.subscribed(to)) {
          const probe = await link.runBurstHealthProbe(useLive.getState().rttMs);
          if (!current() || !link.open) return link.close();
          if (!probe.ok && (probe.transportFailed || probe.proxyHairpin || !probe.portalEligible)) {
            t.stallEvictions += 1;
            t.fails += 1;
            const backoffMs = probe.proxyHairpin ? computeHairpinBackoffMs(t.stallEvictions) : computeMobileDirectStallBackoffMs(t.stallEvictions);
            t.next = Date.now() + backoffMs;
            applog("warn", "link", `webrtc burst probe failed before rehome (loss=${(probe.lossRate * 100).toFixed(1)}%, p95=${formatTelemetryMs(probe.p95Ms)}${probe.proxyHairpin ? `, hairpin=${probe.hairpinReason}` : ""}); backing off ${Math.round(backoffMs / 1000)}s`, { to });
            recordMobileWebRtcEvent({ phase: "probe_fail", to, p95Ms: probe.p95Ms, lossRate: probe.lossRate, hairpinReason: probe.hairpinReason, backoffMs });
            link.close();
            this.scheduleRetry(to, t);
            return;
          }
        }
        t.next = 0; this.fastReprobe.stop(to);
        if (link.kind !== "webrtc-p2p") this.lastGoodDirectAddr.set(to, link.addr);
        this.direct.set(to, link);
        this.armHealthyResetTimer(to, t, link);
        useLive.setState(s => ({direct: {...s.direct, [to]: link.addr}}));
        applog("info", "link", `direct link established via ${link.kind}`, {to});
        this.rehome(to);
        if (link.kind === "webrtc-p2p" && !this.subscribed(to)) {
          if (t.burstProbeTimer) clearTimeout(t.burstProbeTimer);
          t.burstProbeTimer = setTimeout(() => {
            t.burstProbeTimer = undefined;
            if (this.closed || this.direct.get(to) !== link || !link.open || AppState.currentState !== "active") {
              return;
            }
            void link.runBurstHealthProbe(useLive.getState().rttMs).then((probe) => {
              if (this.closed || this.direct.get(to) !== link || !link.open) return;
              if (!probe.ok && (probe.transportFailed || probe.proxyHairpin || !probe.portalEligible)) {
                link.evictForStall(probe.proxyHairpin ? `proxy-hairpin:${probe.hairpinReason ?? "detected"}` : "burst-probe-failed");
              }
            });
          }, MOBILE_DIRECT_INIT_PING_DELAY_MS);
        }
      } catch (error) {
        if (!current()) return;
        const code = (error as {code?:string})?.code;
        if (t.unsupported || code === "forbidden" || code === "unauthorized") t.next = Infinity;
        else {
          const failIdx = t.fails++;
          t.next = Date.now() + computeMobileSmartDirectRetryMs({ fails: failIdx, hasNetBirdCandidate: Boolean(t.hasNetBirdCandidate || this.netbirdKnownHosts.has(to)), fallbackMs: computeMobileBackoffMs(failIdx, DIRECT_RETRY) });
          this.scheduleRetry(to, t); this.scheduleFastReprobe(to);
        }
      } finally {
        if (t.dial === dial) t.dial = undefined;
        release?.();
      }
    })();
  }

  private directGone(link: DirectLink) {
    if (this.direct.get(link.to) !== link) return;
    this.direct.delete(link.to);
    const noRelayRoute = this.ws?.readyState !== WebSocket.OPEN || this.relayOnlineByHost?.get(link.to) === false;
    useLive.setState((s) => {
      const direct = { ...s.direct }; delete direct[link.to];
      const cur = s.devices[link.to];
      return noRelayRoute && cur?.online ? { direct, devices: { ...s.devices, [link.to]: { ...cur, online: false } } } : { direct };
    });
    if (this.closed) return;
    const t = this.directTry.get(link.to);
    if (t) this.clearAttemptAuxTimers(t);
    this.rehome(link.to);
    if (t) {
      if (link.wasEvictedForStall && link.kind === "webrtc-p2p") {
        t.stallEvictions += 1;
        t.fails += 1;
        const backoffMs = link.wasEvictedForHairpin ? computeHairpinBackoffMs(t.stallEvictions) : computeMobileDirectStallBackoffMs(t.stallEvictions);
        t.next = Date.now() + backoffMs;
        applog("warn", "link", `webrtc link evicted for ${link.wasEvictedForHairpin ? "proxy-hairpin" : "stall"} (#${t.stallEvictions}), using relay for ${Math.round(backoffMs / 1000)}s`, { to: link.to });
        recordMobileWebRtcEvent({ phase: "evicted", to: link.to, rttMs: link.getRttMs(), reason: link.lastEvictReason, backoffMs });
      } else {
        applog("info", "link", "direct link closed, using the relay");
        t.next = Date.now() + computeMobileBackoffMs(t.fails, DIRECT_RETRY);
      }
      this.scheduleRetry(link.to, t);
      if (!link.wasEvictedForHairpin) this.scheduleFastReprobe(link.to);
    } else {
      applog("info", "link", "direct link closed, using the relay");
    }
  }

  private releaseDeferredProbeWaiters(aborted: boolean): void {
    if (this.deferredProbeWaiters.size === 0) return;
    const waiters = [...this.deferredProbeWaiters];
    this.deferredProbeWaiters.clear();
    for (const wake of waiters) wake(aborted);
  }

  /**
   * Holds non-critical background probe RPCs (`host.metrics`) off the wire while foreground recovery
   * or an active assistant turn owns the cellular link, waking as soon as priority clears or link closes.
   */
  private waitForBackgroundProbeSlot(method: RpcMethod, timeoutMs: number): Promise<void> {
    if (!mobileLinkPriority.shouldDeferRpcMethod(method)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (aborted: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        this.deferredProbeWaiters.delete(done);
        if (aborted || this.closed) {
          reject(new RelayError("offline", "连接已关闭"));
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        unsub();
        this.deferredProbeWaiters.delete(done);
        reject(new RelayError("timeout", "电脑那边没有及时回应", true));
      }, Math.max(100, timeoutMs));
      const unsub = mobileLinkPriority.subscribe((snap) => {
        if (!snap.deferringBackgroundProbes) done(false);
      });
      this.deferredProbeWaiters.add(done);
      if (!mobileLinkPriority.shouldDeferRpcMethod(method)) {
        done(false);
      }
    });
  }

  call(to: string, method: RpcMethod, params: unknown, timeoutMs: number, opts?: CallOptions): Promise<unknown> {
    if (method === "portal.input") {
      this.syncPortalStreamConfig(to, params);
    }
    const bypassDeferral = opts?.priority === "interactive";
    const execCall = () => {
      const runWithRetry = (budgetMs: number, startedAt: number) =>
        this.callOnce(to, method, params, budgetMs).catch((err: unknown) => {
          if (this.closed || !isTransientRetryableRpc(method, err as { code?: string })) throw err;
          // One fast retry after brief cellular handoff only when sufficient timeout budget remains
          // (prevents doomed ~100ms retries after the first attempt already exhausted the budget).
          if (this.ws?.readyState === WebSocket.OPEN || this.direct.get(to)?.open) {
            const retryRemainingMs = timeoutMs - Math.max(0, Date.now() - startedAt);
            if (retryRemainingMs < MOBILE_RPC_MIN_RETRY_BUDGET_MS) {
              throw err;
            }
            return this.callOnce(to, method, params, retryRemainingMs);
          }
          throw err;
        });

      const waitStartedAt = Date.now();
      if (bypassDeferral || !mobileLinkPriority.shouldDeferRpcMethod(method)) {
        return runWithRetry(timeoutMs, waitStartedAt);
      }
      return this.waitForBackgroundProbeSlot(method, timeoutMs).then(() => {
        const elapsedMs = Math.max(0, Date.now() - waitStartedAt);
        const remainingTimeoutMs = timeoutMs - elapsedMs;
        if (remainingTimeoutMs <= 0) {
          throw new RelayError("timeout", "电脑那边没有及时回应", true);
        }
        return runWithRetry(remainingTimeoutMs, waitStartedAt);
      });
    };
    return this.readCoalescer.run(to, method, params, execCall);
  }

  private callOnce(to: string, method: RpcMethod, params: unknown, timeoutMs: number): Promise<unknown> {
    const link = this.direct.get(to);
    const hostRelayOpen = isMobileHostReachableViaRelay(this.ws?.readyState === WebSocket.OPEN, this.relayOnlineByHost, to);
    if (!link?.open || method === "direct.offer" || method === "webrtc.offer" || method === "direct.udp_punch") {
      return this.relayCall(to, method, params, timeoutMs);
    }
    const relayRtt = useLive.getState().rttMs;
    if (hostRelayOpen && (shouldMobilePreferRelayOverDirect({ relayOpen: hostRelayOpen, hostId: to, link, relayRttMs: relayRtt, relayPref: this.pref() }) || (link.kind === "webrtc-p2p" && link.isDegradedForInteractive(relayRtt)))) {
      return this.relayCall(to, method, params, timeoutMs);
    }
    const hasDedupInputId =
      method === "terminal.input" &&
      Boolean(params && typeof params === "object" && typeof (params as { inputId?: unknown }).inputId === "string" && ((params as { inputId: string }).inputId).trim().length > 0);
    const isInteractivePortalInput =
      method === "portal.input" &&
      Boolean(params && typeof params === "object" && classifyPortalInputLane((params as { input?: unknown }).input) === "interactive");
    const isSafeRead = SAFE_AGAIN.has(method);
    const isHostProbeDefer = MOBILE_WEBRTC_HOST_PROBE_DEFER_METHODS.has(method);
    const canReplayOnRelay = isSafeRead || hasDedupInputId || isInteractivePortalInput;
    let directTimeoutMs = timeoutMs;
    if (hostRelayOpen) {
      if (isInteractivePortalInput) directTimeoutMs = Math.min(timeoutMs, PORTAL_INTERACTIVE_INPUT_FAILOVER_MS);
      else if (hasDedupInputId) directTimeoutMs = Math.min(timeoutMs, MOBILE_DIRECT_INTERACTIVE_FAILOVER_MS);
      else if (link.kind === "webrtc-p2p" && isSafeRead && !isHostProbeDefer) directTimeoutMs = Math.min(resolveReadRpcWebRtcTimeoutMs(method, timeoutMs, hostRelayOpen, false), MOBILE_DIRECT_READ_FAILOVER_MS);
      else if (!isHostProbeDefer) directTimeoutMs = resolveMobileSessionControlTimeoutMs({ kind: link.kind, method, baseTimeoutMs: directTimeoutMs, relayReady: hostRelayOpen });
    }
    const attemptStartedAt = Date.now();
    return link.call(method, params, directTimeoutMs).then(
      (res) => { recordMobileRpcPerf({ method, transport: link.kind, durationMs: Date.now() - attemptStartedAt, ok: true, to }); return res; },
      (e: unknown) => {
        if (!(e instanceof DirectError)) throw e;
        recordMobileRpcPerf({ method, transport: link.kind, durationMs: Date.now() - attemptStartedAt, ok: false, errorCode: e.code, to });
        const hostRelayNow = isMobileHostReachableViaRelay(this.ws?.readyState === WebSocket.OPEN, this.relayOnlineByHost, to);
        if (e.code === "timeout" && hostRelayNow && isMobileWanP2pKind(link.kind) && isMobileSessionControlMethod(method) && !isHostProbeDefer) {
          this.pref().markPreferRelay(to, link, `timeout:${method}`);
          this.rehome(to);
        }
        const skipLongRelayStorm = isHostProbeDefer && e.code === "timeout" && link.open && !link.isDegradedForInteractive(relayRtt);
        if ((e.code === "offline" || e.code === "timeout") && hostRelayNow && !skipLongRelayStorm && (canReplayOnRelay || !e.uncertain)) {
          const failoverBudgetMs = Math.max(Math.min(timeoutMs, MOBILE_RPC_MIN_RETRY_BUDGET_MS), timeoutMs - Math.max(0, Date.now() - attemptStartedAt));
          return this.relayCall(to, method, params, failoverBudgetMs);
        }
        if (e.code !== "not_found") applog("warn", "rpc", `${method} failed over the direct link: ${e.code}${method.startsWith("portal.") ? "" : `: ${e.message}`}`, { to });
        throw new RelayError(e.code, e.message, e.uncertain);
      },
    );
  }

  private relayCall(to: string, method: RpcMethod, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const id = `m${Date.now().toString(36)}${(this.seq++).toString(36)}`;
    const startedAt = Date.now();
    const ackBudget = portalFrameAckBudgetMs(method, params, "relay");
    if (ackBudget !== null) timeoutMs = Math.min(timeoutMs, ackBudget);
    return new Promise((resolve, reject) => {
      const detach = () => signal?.removeEventListener("abort", cancel);
      const timer = setTimeout(() => {
        detach();
        this.pending.delete(id);
        applog("warn", "rpc", `${method} timed out after ${timeoutMs}ms`, { to });
        recordMobileRpcPerf({ method, transport: "relay", durationMs: Date.now() - startedAt, ok: false, errorCode: "timeout", to });
        reject(new RelayError("timeout", "电脑那边没有及时回应", true));
      }, timeoutMs);
      const cancel = () => {
        detach();
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new RelayError("offline", "还没连上服务器"));
      };
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort", cancel, {once:true});
      this.pending.set(id, {
        resolve: (value) => { detach(); recordMobileRpcPerf({ method, transport: "relay", durationMs: Date.now() - startedAt, ok: true, to }); resolve(value); },
        reject: (error) => { detach(); recordMobileRpcPerf({ method, transport: "relay", durationMs: Date.now() - startedAt, ok: false, errorCode: (error as { code?: string })?.code ?? "error", to }); reject(error); },
        timer, method, to,
      });
      if (!this.send({ type: "rpc", id, to, method, params })) cancel();
    });
  }

  close() {
    this.closed = true;
    this.portalCoalescer.reset();
    this.clearPongWait();
    this.clearPingScheduleTimers();
    this.rttTracker.reset();
    this.clearForegroundReconnectTimer();
    this.releaseDeferredProbeWaiters(true);
    this.priorityUnsub?.();
    this.priorityUnsub = null;
    for (const d of [...this.direct.values()]) d.close();
    for (const s of this.streams.values()) if (s.bindRetryTimer) { clearTimeout(s.bindRetryTimer); s.bindRetryTimer = undefined; }
    this.direct.clear();
    this.cancelDials(); this.fastReprobe.stopAll(); this.silentUpgrade.clear(); this.netbirdKnownHosts.clear();
    for (const attempt of this.directTry.values()) this.clearAttemptAuxTimers(attempt);
    this.directTry.clear();
    this.lastGoodDirectAddr.clear(); this.relayStunUrls = [];
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.appSub?.remove();
    this.appSub = null;
    this.failPending("offline", "连接已关闭");
    for (const s of this.streams.values()) if (s.bindRetryTimer) clearTimeout(s.bindRetryTimer);
    this.streams.clear(); this.sessionCursors?.clear(); this.relayPref?.clear();
    const prevWs = this.ws;
    this.ws = null;
    this.detachWs(prevWs);
  }
}

/** How long one heartbeat probe waits for its pong (with 2-probe tolerance under weak mobile links). */
const PONG_WAIT_MS = 9000;

/** Close code the relay uses when a device token is revoked. */
export const REVOKED_CLOSE_CODE = 4001;

let current: Link | null = null;
let currentServerUrl: string | null = null;
let currentAuthToken: string | null = null;
// A replacement pairing can reuse both the relay URL and device id. Network reconnects keep this link.
let linkLifetime = new AbortController();
let linkGeneration = 0;
export function currentLinkLifetime() {
  return { generation: linkGeneration, signal: linkLifetime.signal };
}

export function startLink(server: string, token: string) {
  stopLink();
  currentServerUrl = server; currentAuthToken = token; setMobileSessionEventsCacheScope(server); setFullFileReadViewerScope(buildFullFileReadViewerScope(server, token, useSettings.getState().deviceId));
  current = isMockServer(server) ? createLazyMockLink(() => import("./mock").then((m) => m.mockLink())) : new SocketLink(server, token);
  if (isMockServer(server)) {
    void import("./assistant").then((m) => { if (m.hydrateMobileAssistantOnWelcome) m.hydrateMobileAssistantOnWelcome?.(); else void assistantMod.loadAssistant(); }).catch(() => {});
    void import("./mockConfig").then((m) => applyMobileLifecycleState(m.mockConfig.lifecycle())).catch(() => {});
  }
}

export function stopLink() {
  linkLifetime.abort(); linkLifetime = new AbortController(); linkGeneration++;
  current?.close(); current = null; currentServerUrl = null; currentAuthToken = null;
  mobileLinkPriority.reset(); resetMobileUiStateSyncSession(); clearMobileAssistantAttachmentCache(); clearMobileAssistantStateEtag(); clearFullFileReadCache(); clearMobileSessionEventsCache(); setMobileSessionEventsCacheScope(null); resetMobileBotRoomLiveSync(); useLive.getState().reset();
}

setMobileUiStateSyncTransport({
  isMockServer,
  getAuth: () => ({ server: currentServerUrl ?? useSettings.getState().server, token: currentAuthToken, deviceId: useSettings.getState().deviceId }),
  fetchUiState: async (server, token) => (await rest<{ uiState?: SyncedUiStateV1 }>(server, "/v1/ui-state", { method: "GET", token }))?.uiState ?? null,
  patchUiState: async (server, token, patch: SyncedUiStatePatchV1) => (await rest<{ uiState?: SyncedUiStateV1 }>(server, "/v1/ui-state", { method: "PATCH", token, body: JSON.stringify(patch) }))?.uiState ?? null,
});

export function subscribe(to: string, stream: StreamKind, params: unknown, onEvent: StreamEvent, onState?: StreamEvent): StreamSubscription {
  if (!current) { onState?.({ status: "error", message: "还没连上服务器" }); return () => undefined; }
  if (current instanceof SocketLink) return current.subscribe(to, stream, params, onEvent, onState);
  return current.subscribe(to, stream, typeof params === "function" ? (params as () => unknown)() : params, onEvent, onState);
}

/** Tears down active `"portal"` streams for `to` until the returned `resume()` runs. */
export function suspendHostPortalStreams(to: string): () => void { return to && current instanceof SocketLink ? current.suspendPortalStreams(to) : () => undefined; }
export function getDirectEndpoint(to: string): { addr: string; port: number } | null { return current?.directEndpoint?.(to) ?? null; }
export function ensureDirectLinkNow(to: string): void { if (to && current instanceof SocketLink) current.forceDirectNow(to); }

/** True when `to` has an active, non-degraded WebRTC direct link supporting file channels. */
export function hasDirectRtcFileTransfer(to: string): boolean {
  if (!to || !(current instanceof SocketLink)) return false;
  const link = current.directLink(to);
  return Boolean(link?.supportsRtcFileTransfer && !link.isDegradedForFileTransfer(useLive.getState().rttMs));
}

/** Downloads a file or byte range directly over WebRTC (`hp-get`); returns `null` when unavailable. */
export async function directRtcGetFile(to: string, req: MobileRtcGetFileRequest, opts?: MobileRtcGetFileOptions): Promise<MobileRtcGetFileResult | null> {
  if (!to || !(current instanceof SocketLink)) return null;
  const link = current.directLink(to);
  return link?.supportsRtcFileTransfer && !link.isDegradedForFileTransfer(useLive.getState().rttMs) ? link.getFile(req, opts) : null;
}

/** Uploads a file directly over WebRTC (`hp-put`); returns `false` when unavailable or failed. */
export async function directRtcPutFile(to: string, token: string, source: MobileRtcPutFileSource, opts?: MobileRtcPutFileOptions): Promise<boolean> {
  if (!to || !(current instanceof SocketLink)) return false;
  const link = current.directLink(to);
  return link?.supportsRtcFileTransfer && !link.isDegradedForFileTransfer(useLive.getState().rttMs) ? link.putFile(token, source, opts) : false;
}

export function getDirectTransportInfo(to: string): {
  kind: DirectLink["kind"] | "relay"; traffic: ReturnType<TransportTraffic["snapshot"]>; isDirect: boolean;
  label: string; meshProvider?: DirectMeshProvider; statusText: string; addr: string | null; rttMs: number | null;
} {
  const link = current instanceof SocketLink ? current.directLink(to) : null;
  const traffic = (current instanceof SocketLink ? current.traffic : new TransportTraffic()).snapshot();
  const live = useLive.getState(); const relayOnline = live.link === "online";
  const relayRttRaw = relayOnline ? live.rttMs : null;
  const relayRttMs = typeof relayRttRaw === "number" && Number.isFinite(relayRttRaw) ? relayRttRaw : null;
  return buildMobileDirectTransportInfo({ link, traffic, relayOnline, relayRttMs });
}

export function pingNow() {
  current?.ping();
}

export function retryDirectLinkNow(to: string): boolean {
  return current instanceof SocketLink ? current.retryDirect(to) : false;
}

/** Reports a throttled, privacy-safe viewer presence signal to Relay over the active socket. */
export function sendViewerActivity(frame: Omit<ViewerActivityFrame, "type">): boolean {
  return current?.sendViewerActivity?.(frame) ?? false;
}

export function call<M extends RpcMethod>(
  to: string,
  method: M,
  params: RpcParams<M>,
  timeoutMs = 15_000,
  opts?: CallOptions,
): Promise<RpcResult<M>> {
  if (!current) return Promise.reject(new RelayError("offline", "还没连上服务器"));
  return current.call(to, method, params, timeoutMs, opts) as Promise<RpcResult<M>>;
}
