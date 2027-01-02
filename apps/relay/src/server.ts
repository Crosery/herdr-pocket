import { handleAssistantActionDecisionHttp } from "./assistant/actionGuard.ts";
import { PushAlertGate, type PushAlertGateOptions } from "./pushAlertGate.ts";
import { handleTeaDeviceGrantHttp } from "./teaDeviceGrants.ts"; import { ShareAuthzStore, handleShareAuthzHttp } from "./shareAuthz/index.ts";
import { resolveRelayAcpHarnesses, resolveRelayAcpModels, acceptRelayAcpCatalog, type RelayAcpHarnessesResponse, type RelayAcpModelsResponse, type RelayCachedDeviceHarnesses } from "./assistant/acpHostRouting.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import QRCode from "qrcode";
import {
  ACP_DISCOVERY_HTTP_TIMEOUT_MS, ACP_ZERO_STATE_CACHE_TTL_MS, beginAcpDiscovery,
  ASSISTANT_ATTACHMENT_LIMITS,
  ASSISTANT_ATTACHMENTS_PREFIX,
  ASSISTANT_MEDIA_ASSET_ID_RE,
  ASSISTANT_MEDIA_PREFIX,
  PROTOCOL_VERSION,
  STATUS_INDICATOR_SKINS,
  TEA_FEDERATION_ACTIVE_POLL_INTERVAL_MS,
  TEA_FEDERATION_MAX_BODY_BYTES,
  TEA_FEDERATION_PULL_COOLDOWN_MS,
  TEA_FORBIDDEN_PLAINTEXT_FIELDS,
  WORKSPACE_PATH,
  HOST_TASKS_PATH,
  WORKSPACE_LIMITS,
  type AcpHarnessInfoView,
  type HostTasksWriteResponse,
  type WorkspaceTask,
  isJoinId,
  isLocalOrPrivateTeaRelayUrl,
  isPairCode,
  isSameTeaRelayBaseUrl,
  joinLink,
  normalizeLiveAvatarRigConfig,
  normalizeOriginChannel,
  normalizeSyncedAgentIconThemeId,
  normalizeSyncedAssistantCustomName,
  normalizeSyncedAvatarId,
  normalizeTeaHouseEnabled,
  normalizeTeaRelayBaseUrl,
  parseLiveAvatarRigConfig,
  sanitizeDecisionBackendConfig, sanitizeViewerActivityFrame,
  hostCapabilities, privateRpcPayload, safePrivateRpcError,
  ActionChainValidationError,
  type DecisionBackendConfig,
  pairLink,
  parsePairInput,
  parseVersion,
  voiceCatalogFor,
  type TeaCatchupResponse,
  type TeaEncryptedMessageEnvelope,
  type TeaFederationConfigResponse,
  type TeaFederationDelegationCert,
  type TeaFederationLocalInfo,
  type TeaInviteCreated,
  type TeaInviteKind,
  type TeaInvitePreview,
  type TeaMessageKind,
  type TeaPublicIdentity,
  type TeaRoomSummary,
  type TeaSenderKeyWrapEnvelope,
  type Agent,
  type ClientFrame,
  type Device,
  type DeviceKind,
  type StreamKind,
  decodeBinaryPortalBatch,
  inspectBinaryPortalPacket,
  isPortalBatchPacket,
  rewriteBinaryPortalStreamId,
  type JoinClaim,
  type JoinRequest,
  type JoinTicket,
  type PairCode,
  type PairResponse,
  type RpcError,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type ServerFrame,
  type NotifyFrame,
  type AssistantBusyMessageMode,
  type AssistantConfirm,
  type AssistantConfigChange,
  type AssistantConnectorConfig,
  type AssistantMemoryCreateInput,
  type AssistantMemoryEdgeInput,
  type AssistantMemoryPatchInput,
  type AssistantMemorySourceKind,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryTier,
  type AssistantMemoryValidity,
  type AssistantPluginId,
  type LogLevel,
  type PasskeyAssertionPayload,
  type StatusIndicatorSkin,
  mergeSyncedUiState,
  type SyncedUiStateV1,
  type TutorialStatus,
  type VoiceProviderId,
  TRANSCRIBE_LIMITS,
  type TranscribeResult,
} from "@herdr-pocket/protocol";
import { VERSION } from "@herdr-pocket/update";
import { Store, type PairCodeRow } from "./store.ts";
import { authenticateDeviceBearerOnly, authenticateRequest, sameViewer, canMutateTeaFederationConfig, readHttpBody as readBody, readHttpJson as readJson, safeEqual, toLegacyAuth } from "./httpAuth.ts"; import { handleWorkspaceMigrationHttp } from "./workspaceMigration.ts";
import { StreamTicketStore, handleStreamTicketRequest, selectWsSubprotocol, streamEndpointForPath, type StreamTicketEndpoint } from "./streamTickets.ts";
import { normalizeTelemetryPlatform, resolvePersistedDevicePlatform } from "./telemetryPersistence.ts";
import { OfficialServerController, type OfficialServerOptions } from "./officialServerController.ts"; import { OPAQUE_TENANT_DENIAL_MESSAGE, TenantAccessGuard } from "./tenantAccessGuard.ts"; import type { TenantId } from "./tenantIsolation.ts";
import type { RelayBinaryPortalQueue } from "./binaryPortalQueue.ts";
import { disposeStreamPortalQueues, ensureStreamBinaryPortalQueue, ensureStreamJsonPortalQueue, isJsonPortalFrameKeyframe, type RelayJsonPortalQueue } from "./portalJsonQueue.ts";
import { cancelRelayHostGrace, disposeRelayHostGrace, getRelayHostPresenceGrace, handleRelayHostConnect, handleRelayHostDisconnect, recordRelayStreamParams } from "./hostResumeGrace.ts";
import { TeaHttpError, TeaStore, type TeaPeerConsultRecord } from "./teaStore.ts";
import {
  TeaFederationRateLimiter,
  assertNoForbiddenPlaintextFields,
  federationFetchJson,
  runBoundedConcurrency,
  validateFederationHubConfigUrl,
  validateFederationRelayUrl,
  verifyInboundFederationHttpRequest,
} from "./teaFederation.ts";
import {
  TEA_CONSULT_DEFAULT_WAIT_MS,
  TEA_CONSULT_MAX_WAIT_MS,
  TEA_CONSULT_POLL_INTERVAL_MS,
  redactTeaConsultSecrets,
  registerTeaToolsRuntime,
  type TeaConsultResult,
  type TeaPeerCircleEntry,
  type TeaToolsRuntime,
} from "./assistant/teaTools.ts";
import { handleInboundWebhookHttp, handleWebhookAdminHttp } from "./assistant/eventHooks.ts";
import { issueSetupCode, type SetupInfo } from "./setup.ts";
import { joinLanding, notFoundLanding, pairLanding, type LandingPage } from "./landing.ts";
import { Assistant, type AssistantOptions } from "./assistant/assistant.ts";
import { handleAssistantMessagesHttp, handleAssistantQueueHttp, handleAssistantStopHttp } from "./assistant/queueHttp.ts";
import { handleAssistantMemoHttp } from "./assistant/memoHttp.ts";
import { handleUnifiedMemoryHttp } from "./assistant/unifiedMemoryHttp.ts";
import { UnifiedMemoryService } from "./assistant/unifiedMemoryService.ts";
import { normalizeBusyMessageMode } from "./assistant/turnMailbox.ts";
import {
  ASSISTANT_ATTACHMENT_ID_RE,
  AssistantAttachmentError,
  AssistantAttachmentStore,
} from "./assistant/attachments.ts";
import { PRIVATE_MEDIA_HEADERS } from "./assistant/privateMediaHeaders.ts";
import { sendConditionalJson, sendConditionalPrivateAttachment } from "./httpCacheHelpers.ts";
import { AssistantMediaStore, AssistantPluginRuntime } from "./assistant/pluginRuntime.ts";
import { PluginCapabilityLearner } from "./assistant/pluginCapabilityLearner.ts";
import { PluginModelCatalogService } from "./assistant/pluginModelCatalog.ts";
import { handlePluginSetupRoutes } from "./assistant/pluginSetupRoutes.ts";
import { registerDirectChat } from "./assistant/directOwnerChat.ts";
import { handlePluginModelRoutes } from "./assistant/pluginModelRoutes.ts";
import type { OutboundChannelAdapter } from "./assistant/outboundGateway.ts";
import { resolveVerifiedAssistantSourceDevice } from "./assistant/sourceDevice.ts";
import { ConnectorTester, type ConnectorProbeFn } from "./assistant/connectorTest.ts";
import { ConnectorSetupFlow } from "./assistant/connectorSetupFlow.ts";
import { ConnectorQuickAuthManager } from "./assistant/connectorQuickAuth.ts";
import { handleConnectorQuickAuthRoutes } from "./assistant/connectorQuickAuthRoutes.ts";
import { createImCredentialVerifier } from "./assistant/connectorDynamicExecutor.ts";
import type { LookupFn } from "./assistant/plugins.ts";
import { DingtalkBridgeManager } from "./assistant/dingtalkBridge.ts";
import { FeishuBridgeManager, type FeishuRegion } from "./assistant/feishuBridge.ts";
import { FeishuUserOAuthManager } from "./assistant/feishuUserOAuth.ts";
import { handleSocialProvisionAndFeishuOAuthRoutes } from "./assistant/feishuUserOAuthRoutes.ts";
import { createRelayFeishuScenario, handleFeishuScenarioRoutes } from "./assistant/feishuScenarioRoutes.ts";
import type { FeishuScenarioCoordinator } from "./assistant/feishuScenario.ts";
import type { ArbiterModelCapabilityDescriptor } from "./assistant/feishuReplyArbiter.ts";
import { QqBridgeManager } from "./assistant/qqBridge.ts";
import { SocialProvisioner } from "./assistant/socialProvision.ts";
import { awaitBridgeReceipt } from "./assistant/bridgeReplySemantics.ts";
import { pairedOwnerId } from "./assistant/phoneIdentity.ts";
import { SocialPhoneService } from "./assistant/socialPhoneService.ts";
import { setSqliteBusyRetryObserver } from "./assistant/socialPhoneStoreSchema.ts";
import { RelayEventLoopMonitor, WsSnapshotTelemetryTracker, instrumentSqliteDatabase } from "./relayRuntimeMetrics.ts";
import { wechatBindingIndex } from "./assistant/wechatBinding.ts";
import { handleSocialPhonePublicAvatarRoute, handleSocialPhoneRoutes } from "./assistant/socialPhoneRoutes.ts";
import { WechatBridgeManager } from "./assistant/wechatBridge.ts";
import { WecomBridgeManager } from "./assistant/wecomBridge.ts";
import { SideAssistant, type SideAuditRecord } from "./assistant/sideAssistant.ts";
import { OwnerActivityTracker, inferPocketSurfaceFromDevice } from "./assistant/ownerActivity.ts";
import type { TeaSourceSummary } from "./assistant/sourceAtlas.ts";
import { buildHostTasksFromBody, filterAndSortHostTasks, parseHostTaskListQuery } from "./hostTasks.ts";
import { listModels, makeLlm, testModel, type Llm, type LlmTarget } from "./assistant/llm.ts";
import { forgetViewerMemory } from "./assistant/memoryPromptPolicy.ts";
import { ConfigError, ConfigStore, Sealer, type ConnectorSecretRecord, type EffectiveConfig } from "./assistant/configstore.ts";
import { isPromptId, promptView, promptViews, setPromptEdits } from "./assistant/prompts.ts";
import { startCall, endAllCalls, type LiveConfig } from "./assistant/live.ts";
import type { WebSearchConfig } from "./assistant/websearch.ts";
import { EventLog, buildEventLogQuery, parseSince, type EventInput } from "./eventlog.ts";
import { adminPage, adminAsset, setAdminDistDir } from "./admin.ts";
import { webAsset, webPage, setWebDistDir } from "./web/index.ts";
import {
  ChallengeStore,
  formatAnchorCookieHeader,
  parseAnchorCookies,
  signAnchorToken,
  verifyAnchorToken,
  verifyDeviceIdentityProof,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
  verifyReconfirmEcdsa,
} from "./identity.ts";
import { TranscribeError, TranscribeLimiter, audioType, resolveTranscribe, transcribe, transcribeInfo, wavDurationMs, type TranscribeSettings, type TranscribeTarget } from "./transcribe.ts";
import { ReleaseCache } from "./releases.ts";
import { createRelayStunController, type RelayStunController } from "./stunReflector.ts";
import { PortalStreamManager, RELAY_PORTAL_STREAM_PREFIX, RELAY_PORTAL_STREAM_SESSION_PATH, type PortalStreamManagerDeps } from "./portalStream.ts";

const WEB_APP_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: https: http:; media-src 'self' blob: data:; connect-src *; frame-src 'self' blob: data:; manifest-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'";

export interface RelayOptions {
  dbPath: string;
  /** Admin token: may mint pair codes. Required to bootstrap the first device. */
  adminToken?: string;
  /** Public base URL put into pairing links, e.g. https://pocket.example.com */
  publicUrl?: string;
  /** Trust X-Forwarded-For (set when behind Caddy/nginx). */
  trustProxy?: boolean;
  rpcTimeoutMs?: number;
  log?: (msg: string) => void;
  /** Text assistant: models tried in order, each at its provider (see src/config.ts). Phones can change it (configstore.ts). */
  assistant?: { targets: LlmTarget[]; name?: string; firstByteMs?: number };
  /** Injected model for tests; wins over `assistant`. */
  llm?: Llm;
  /** Optional dedicated fake model for SideAssistant in tests (prevents stealing main sequential `llm` mocks). */
  sideLlm?: Llm;
  /** Live voice (MOSS-Live or an OpenAI Realtime service); off when unset. Phones can change it. */
  live?: LiveConfig;
  /** Optional server-configured multi-provider web search / smart fetch settings. */
  webSearch?: WebSearchConfig;
  /** Timing overrides for tests. */
  assistantTiming?: Omit<AssistantOptions, "store" | "host" | "llm" | "model" | "name" | "voice" | "confirm">;
  /** Whether the assistant asks before acting until the app changes it (POCKET_ASSISTANT_CONFIRM). Default `never`. */
  assistantConfirm?: AssistantConfirm;
  /** Dictation (POST /v1/transcribe): POCKET_TRANSCRIBE_* settings; otherwise the voice or text providers' (src/transcribe.ts). */
  transcribe?: TranscribeSettings;
  /** Per-device dictation limits (tests lower them). */
  transcribeLimits?: { perMinute?: number; concurrent?: number };
  /** Directory and upstream override for the built-in release cache (`:memory:` tests isolate automatically). */
  releaseCacheDir?: string;
  /** Optional directory override for Personal Assistant multimodal image attachments. */
  assistantAttachmentsDir?: string;
  releaseUpstreamBases?: string[];
  releaseGithubApiBase?: string;
  releasePollIntervalMs?: number;
  autoSyncUiBundles?: boolean;
  /**
   * Unsent bytes one device socket may hold before stream events to it are dropped
   * (`POCKET_CONN_BUFFER_MB`); `sendVerdict`. Default `DEFAULT_CONN_BUFFER_BYTES`.
   */
  connBufferBytes?: number;
  /** Optional overrides for authenticated HTTP Range streaming limits & clock (tests). */
  portalStream?: Partial<
    Pick<
      PortalStreamManagerDeps,
      | "now"
      | "sessionTtlMs"
      | "sessionIdleTtlMs"
      | "blockBytes"
      | "maxActiveRequests"
      | "maxActiveRequestsPerDevice"
      | "maxCacheBytes"
      | "maxCacheEntries"
      | "maxSessions"
      | "maxSessionsPerDevice"
      | "maxConcurrentHostReadsPerDevice"
    >
  >;
  /** Optional public zero-knowledge rendezvous Hub Relay URL (`POCKET_TEA_FEDERATION_HUB`). */
  teaFederationHubUrl?: string;
  /** Test-only flag permitting loopback HTTP federation targets (`127.0.0.1` / `::1`); strictly false in prod. */
  federationAllowLoopback?: boolean;
  /** Optional test override for federation per-room pull cooldown (default `TEA_FEDERATION_PULL_COOLDOWN_MS`). */
  federationPullCooldownMs?: number;
  /** Optional test override for active-viewer federation poll cadence (default `TEA_FEDERATION_ACTIVE_POLL_INTERVAL_MS`). */
  federationActivePollIntervalMs?: number;
  /** Optional test override for federation per-IP rate limit cap. */
  federationRateLimitMax?: number;
  /** Optional built-in RFC 5389 UDP STUN reflector port (`POCKET_STUN_PORT`), host, and public URLs (`POCKET_STUN_PUBLIC_URLS`). */
  stunPort?: number | null; stunHost?: string; stunPublicUrls?: string[];
  /** Optional injectable connector probes & dynamic/QR/OAuth fetch overrides for deterministic zero-network testing. */
  connectorProbe?: ConnectorProbeFn; connectorDynamicFetch?: typeof fetch; connectorDynamicLookup?: LookupFn; githubOAuthClientId?: string; connectorQuickAuthFetch?: typeof fetch; connectorQuickAuthLookup?: LookupFn; connectorQuickAuthPollIntervalMs?: number;
  socialProvisionFetch?: typeof fetch; socialProvisionPollIntervalMs?: number; feishuUserOAuthFetch?: typeof fetch; feishuUserOAuthPollIntervalMs?: number; feishuBridgeFetch?: typeof fetch; feishuBridgeBaseUrl?: string; feishuBridgeReconnectBaseMs?: number; feishuArbiterLlm?: Llm; feishuExecutorLlm?: Llm; feishuArbiterDeadlineMs?: number; feishuArbiterCoalesceMs?: number; feishuProbeModelCapability?: () => ArbiterModelCapabilityDescriptor; feishuClock?: () => number;
  pluginModelFetchImpl?: typeof fetch; pluginModelLookup?: LookupFn; pluginModelAllowTestLoopbackOrigins?: ReadonlySet<string>; pluginModelSyncIntervalMs?: number;
  /** Official server hardening options (OSS CDN offload, OAuth 2.0 login, E2EE vault, fast file transfer). */
  official?: OfficialServerOptions;
  /** Isolated SDK transport for integration tests, never read from settings or the environment. */
  pluginTestTransport?: { fetchImpl: typeof fetch; origins: ReadonlySet<string> };
  /** Three-clock phone push noise-reduction gate options (defaults: 20s startup / 120s blocking / 60s completion). */
  pushAlertGate?: PushAlertGateOptions; }

interface Conn {
  ws: WebSocket; device: Device;
  /** Consecutive unanswered heartbeat sweeps; reset to 0 on pong or any inbound frame. */
  missedPongs: number; connectedAtMs: number;
  /** Stream frames not sent because this socket was too far behind (since the last one sent). */
  dropped?: number;
  /** Portal frames shed under low-water backpressure (reset with hysteresis once socket drains). */
  portalDropped?: number; greetingQueue?: Array<{ data: string | Buffer; frameType: string; parsedEventKind?: string | null; bypassCompress?: boolean }>;
}

/** Number of consecutive missed heartbeats before the relay terminates a silent socket (tolerates 1 cellular hiccup). */
export const RELAY_MAX_MISSED_PONGS = 2;
const RELAY_HEARTBEAT_MS = 30_000;
/** Short-lived HMAC ticket lifetime for authenticated Mobile/native `<video>`/`<audio>` media playback (never exposes Bearer tokens in URLs). */
export const ASSISTANT_MEDIA_TICKET_TTL_MS = 120_000;
const ASSISTANT_MEDIA_TICKET_CLOCK_SKEW_MS = 5_000;
const ASSISTANT_MEDIA_TICKET_NONCE_BYTES = 8;

/** Pure heartbeat sweep policy: tolerates transient cellular/load stalls and terminates genuinely dead sockets. */
export function nextSweepVerdict(missedPongs: number): { action: "ping" | "terminate"; nextMissed: number } {
  if (missedPongs >= RELAY_MAX_MISSED_PONGS) {
    return { action: "terminate", nextMissed: missedPongs };
  }
  return { action: "ping", nextMissed: missedPongs + 1 };
}

const WS_COMPRESS_THRESHOLD_BYTES = 1024;
const UNCOMPRESSIBLE_RPC_RESULT_METHODS = new Set(["files.readChunk", "portal.frame"]);

/**
 * Returns true for already-compressed image payloads (`portal_frame` JPEG/WebP/PNG/AVIF) where
 * WebSocket `perMessageDeflate` burns server CPU without shrinking bytes.
 * When `parsedEventKind` is provided by a caller that already parsed the frame, decides in O(1)
 * without scanning the serialized payload string.
 */
export function shouldBypassWsCompression(frameType: string, payload: string, parsedEventKind?: string | null): boolean {
  if (frameType !== "stream_event" || payload.length < 1024) return false;
  if (parsedEventKind !== undefined) return parsedEventKind === "portal_frame";
  return payload.includes('"kind":"portal_frame"') || payload.includes('"kind": "portal_frame"');
}

/** Default for `RelayOptions.connBufferBytes` (`POCKET_CONN_BUFFER_MB`). */
export const DEFAULT_CONN_BUFFER_BYTES = 16 * 1024 * 1024;
/** A socket this many times over its buffer is closed: what it holds is freed and its device reconnects. */
export const CONN_BUFFER_CLOSE_FACTOR = 4;

/**
 * What to do with a frame for a socket that has `buffered` bytes still unsent. Frames are queued in
 * the relay's memory until the far end reads them, so one viewer that stops reading (a slow link
 * under browser frames, a sleeping laptop) grew the relay until a small server ran out of memory
 * and stopped answering everyone. Past `limit`, stream events are dropped (viewers recover them by
 * polling); past `CONN_BUFFER_CLOSE_FACTOR` × `limit`, the socket is closed.
 */
export function sendVerdict(buffered: number, frameBytes: number, frameType: string, limit: number): "send" | "drop" | "close" {
  if (buffered + frameBytes <= limit) return "send";
  if (buffered + frameBytes > limit * CONN_BUFFER_CLOSE_FACTOR) return "close";
  return frameType === "stream_event" ? "drop" : "send";
}

/** Only protocol versions may be echoed to every paired viewer. Keep policy and receipt data on host.info. */
function publicVersions(raw: Device["tools"]): Device["tools"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const tools: NonNullable<Device["tools"]> = {};
  for (const key of ["hc", "app", "herdr", "uniflo"] as const) {
    const v = raw[key];
    if (v && parseVersion(v)) tools[key] = v.trim();
  }
  if (raw.latest && typeof raw.latest === "object") {
    const latest: NonNullable<typeof tools.latest> = {};
    for (const key of ["hc", "app", "herdr", "uniflo", "hostd"] as const) {
      const v = raw.latest[key];
      if (v && parseVersion(v)) latest[key] = v.trim();
    }
    const at = raw.latest.checkedAt;
    if (at && Number.isSafeInteger(at) && at > 0) latest.checkedAt = at;
    if (Object.keys(latest).length) tools.latest = latest;
  }
  return tools;
}

interface Pending {
  /** A device's call, answered over its socket; or the relay's own (assistant) call. */
  caller: Conn | { resolve: (v: unknown) => void; reject: (e: Error) => void };
  callerId: string;
  target: string;
  targetConn: Conn;
  timer: NodeJS.Timeout;
  /** For the log. */
  method: string;
  from: string;
  params: unknown;
  t0: number;
}

/** Calls that change something on a computer: logged even when they work. Typing keystrokes and "seen" marks are not. */
const MUTATING = new Set(["host.migrateServer", "workspace.importSpaces", "workspace.undoImport", "terminal.closeIfIdle", "agent.operatorMessage", "agent.peerMessage", "terminal.send", "terminal.keys", "agent.create", "agent.setModel", "agent.ports", "spaces.sync", "space.delete", "terminal.interrupt", "terminal.kill", "herdr.command", "herdr.doc.set", "sessions.resume", "session.wake", "restore.resume", "restore.dismiss", "restore.settings.set", "subagent.send", "session.rewind", "tools.update", "tools.setAutoUpdate", "browser.act", "browser.run", "cu.act", "cu.takeover", "cu.resume", "cu.stop", "cu.install", "cu.setup", "cu.setEnabled", "cu.setWindowMoveConsent", "assistant.service.register", "assistant.service.restart", "assistant.service.stop"]);
const OWNER_OPERATIONS = new Set<RpcMethod>(["host.migrateServer", "workspace.discoverImportable", "workspace.importSpaces", "workspace.undoImport", "terminal.closeIfIdle"]);
const VIEWER_ONLY_RPC = new Set([...OWNER_OPERATIONS, "cu.install", "cu.setup", "cu.setEnabled", "cu.setWindowMoveConsent", "cu.takeover", "cu.resume", "cu.stop", "tools.setAutoUpdate", "assistant.service.list", "assistant.service.register", "assistant.service.restart", "assistant.service.logs", "assistant.service.stop"]);
/** Calls that may run longer than the usual RPC timeout: a new agent's first task is typed in once its program is up (hostd waits up to 45 s). */
const SLOW_RPC_MS: Partial<Record<string, number>> = {
  "agent.create": 100_000, "host.migrateServer": 45_000,
  "agent.btw": 65_000,
  "restore.resume": 60_000,
  "tools.update": 180_000,
  "browser.act": 45_000,
  "browser.run": 120_000,
  "cu.act": 150_000,
  "cu.install": 300_000,
  "terminal.putBegin": 60_000,
  "terminal.putChunk": 60_000,
  "terminal.putFinish": 60_000,
};
/** Bodies of log uploads are larger than other requests. */
const MAX_LOG_BODY = 2 * 1024 * 1024;
const STARTED = Date.now();

export class HostCallError extends Error {
  code: RpcError["code"];
  constructor(error: RpcError) {
    super(error.message);
    this.code = error.code;
  }
}

/** A device that asked to join and waits for a paired device to approve it. */
interface Join {
  req: JoinRequest;
  secret: string;
  ip: string;
  /** Device this request replaces when approved (the asker's previous registration). */
  replaces?: string;
  identity?: { identityPubKey: string; fingerprintHash?: string };
  anchorDeviceId?: string;
  state: "pending" | "denied" | "approved";
  /** Held only until the asking device collects it. */
  granted?: PairResponse;
}

interface StreamPending {
  caller: Conn;
  callerId: string;
  target: string;
  targetConn: Conn;
  stream: StreamKind;
  binaryQueue?: RelayBinaryPortalQueue;
  jsonPortalQueue?: RelayJsonPortalQueue;
}

const MAX_AGENTS = 2000;
const MAX_GLOBAL_SNAPSHOT_AGENTS = 4_000;
const MAX_RELAY_PENDING_RPCS = 4_096;
const MAX_RELAY_ACTIVE_STREAMS = 2_048;
const MAX_STREAMS_PER_CALLER = 256;
const MAX_VIEWER_CONNS_PER_DEVICE = 8;
// With ws framing of 4–280 KiB UTF-8 snapshots, shared encoding first won at
// 24 recipients (16 was still slower). Count devices as a lower bound on sockets.
const SHARED_FRAME_MIN_DEVICES = 24;
const PAIR_FAIL_LIMIT = 10;
const PAIR_FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_PAIR_FAIL_ENTRIES = 10_000;
const CHALLENGE_IP_LIMIT = 30;
const CHALLENGE_IP_WINDOW_MS = 60_000;
const CHALLENGE_IP_MAP_MAX = 4096;
const JOIN_TTL_MS = 5 * 60 * 1000;
const JOIN_MAX = 200;
const JOIN_MAX_PER_IP = 5;
/** Bounded timeout for lazy cold-cache ACP harness discovery during Auto failover. */
const ACP_AUTO_FAILOVER_LAZY_PROBE_TIMEOUT_MS = 2_500;
/** Minimum cooldown before retrying a lazy cold-cache probe on a host that returned no harnesses. */
const ACP_AUTO_FAILOVER_EMPTY_PROBE_COOLDOWN_MS = 30_000;

export class Relay {
  readonly store: Store;
  readonly http: Server;
  readonly portalStreams: PortalStreamManager;
  private wss: WebSocketServer;
  private readonly connectorTester: ConnectorTester;
  readonly connectorSetupFlow: ConnectorSetupFlow;
  readonly connectorQuickAuth!: ConnectorQuickAuthManager;
  readonly feishuUserOAuth!: FeishuUserOAuthManager;
  readonly feishuScenario!: FeishuScenarioCoordinator;
  readonly socialPhone!: SocialPhoneService;
  private feishuBridge!: FeishuBridgeManager;
  private wechatBridge!: WechatBridgeManager;
  private qqBridge!: QqBridgeManager;
  private dingtalkBridge!: DingtalkBridgeManager;
  private wecomBridge!: WecomBridgeManager;
  private lastAcpHarnessesByDevice = new Map<string, RelayCachedDeviceHarnesses>();
  private acpHarnessProbeInFlight = new Map<string, Promise<readonly AcpHarnessInfoView[]>>();
  private acpHarnessesRouteInFlight = new Map<string, Promise<RelayAcpHarnessesResponse>>();
  private acpModelsRouteInFlight = new Map<string, Promise<RelayAcpModelsResponse>>();
  private acpHarnessEmptyProbeAt = new Map<string, number>();
  private socialProvisioner!: SocialProvisioner;
  private buildSocialProvisioner(opts: RelayOptions): SocialProvisioner {
    return new SocialProvisioner({
      ...(opts.socialProvisionFetch ? { fetchImpl: opts.socialProvisionFetch } : {}),
      ...(opts.socialProvisionPollIntervalMs !== undefined ? { pollIntervalOverrideMs: opts.socialProvisionPollIntervalMs } : {}),
      onConnected: async (payload, actor, attemptId) => {
        const existing = this.eff.view.connectors ?? [];
        const payloadEpNorm = payload.endpoint ? payload.endpoint.replace(/\/+$/, "") : "";
        const matchIdx = payload.kind === "wechat"
          ? wechatBindingIndex(existing, payload.credentials?.kind === "wechat" ? payload.credentials : {}, undefined, this.config, this.socialPhone.store)
          : existing.findIndex(
          (c) =>
            (c.kind === payload.kind || (payload.kind === "wecom" && c.endpoint?.startsWith("wecom://")) || (payload.kind === "dingtalk" && c.endpoint?.startsWith("dingtalk://"))) &&
            ((payloadEpNorm && (c.endpoint ?? "").replace(/\/+$/, "") === payloadEpNorm) || (payload.accountHint && c.accountHint === payload.accountHint)),
        );
        const base = matchIdx >= 0 ? existing[matchIdx]! : null;
        const savedId = base?.id ?? `conn_${randomBytes(6).toString("hex")}`;
        const ownerPaired = payload.credentials?.kind === "feishu" || payload.credentials?.kind === "qq" ? Boolean(payload.credentials.ownerOpenId)
          : payload.credentials?.kind === "wechat" ? Boolean(payload.credentials.ownerIlinkId)
          : payload.credentials?.kind === "wecom" ? Boolean(payload.credentials.ownerUserId)
          : payload.credentials?.kind === "dingtalk" ? Boolean(payload.credentials.ownerStaffId) : undefined;
        const statusMsg = payload.credentials
          ? ({ feishu: "扫码快速接入成功 · 正在建立飞书长连接", qq: "扫码快速接入成功 · 正在建立 QQ 长连接", wechat: "扫码快速接入成功 · 正在建立微信长轮询", wecom: "扫码快速接入成功 · 正在建立企业微信长连接", dingtalk: "扫码快速接入成功 · 正在建立钉钉 Stream 长连接" } as Partial<Record<string, string>>)[payload.kind] ?? "扫码快速接入成功"
          : "扫码快速接入成功";
        const saved = {
          id: savedId, kind: payload.kind, role: "im" as const, label: payload.label, enabled: true,
          ...(payload.botName ? { botName: payload.botName } : {}), ...(payload.endpoint ? { endpoint: payload.endpoint } : {}),
          ...(payload.accountHint ? { accountHint: payload.accountHint } : {}), ...(payload.region ? { region: payload.region } : {}),
          ...(ownerPaired !== undefined ? { ownerPaired } : {}), note: payload.note, lastTestedAt: Date.now(), ...(payload.kind === "feishu" ? {} : { lastTestOk: true }), lastTestMessage: statusMsg,
        };
        const nextConnectors = matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? saved : c)) : [...existing, saved];
        this.connectorSetupFlow.beginExternalConnect(savedId);
        let createdFeishuBindingId: string | undefined;
        try {
          if (payload.kind === "feishu" && this.feishuScenario) {
            const prevBindingId = this.feishuScenario.store.getBindingByConnector(savedId)?.bindingId;
            const bound = this.feishuScenario.completeProvisionedBinding(savedId, payload.target ? payload : { ...payload, target: { targetKind: "main", scenario: "owner_dm" } });
            if (bound && bound.bindingId !== prevBindingId) createdFeishuBindingId = bound.bindingId;
          }
          const said = this.applyConnectorWithSecretRollback(savedId, payload.credentials, nextConnectors, actor);
          this.reconfigure("config", actor, `social provision: ${said}`, {
            welcomeFeishuConnectorIds: payload.kind === "feishu" && payload.credentials && !payload.target ? new Set([savedId]) : undefined,
          });
        } catch (err) {
          if (createdFeishuBindingId && this.feishuScenario) this.feishuScenario.store.revokeBinding(createdFeishuBindingId);
          throw err;
        } finally {
          this.connectorSetupFlow.endExternalConnect(savedId);
        }
        this.connectorSetupFlow.notifyExternalConnectorReady(saved.kind, saved.id, saved.label, {
          configuredVia: actor === "connector_setup_card" ? "inline_card" : "settings",
          ...(saved.accountHint ? { accountHint: saved.accountHint } : {}),
          ...(attemptId ? { sourceAttemptId: attemptId } : {}),
        });
        return this.enrichConnector(saved);
      },
      onDiagnostic: (diag) => {
        this.events.record({
          kind: "assistant.social_provision", level: "warn", msg: "social qr provision failed",
          data: { attemptId: diag.attemptId, platform: diag.platform, stage: diag.stage, errorCode: diag.errorCode, referenceId: diag.referenceId, ...(diag.httpStatus !== undefined ? { httpStatus: diag.httpStatus } : {}), ...(diag.providerCode ? { providerCode: diag.providerCode } : {}) },
        });
      },
    });
  }
  private hostConns = new Map<string, Conn>();
  private viewerConns = new Map<string, Set<Conn>>();
  private agents = new Map<string, Agent[]>();
  private pending = new Map<string, Pending>();
  private streams = new Map<string, StreamPending>();
  private callerStreams = new Map<Conn, Map<string, string>>();
  private streamSeq = 0;
  private rpcSeq = 0;
  private seq = 0;
  // Short codes have too little entropy to publish their hashes. Use a relay-local keyed tag.
  private readonly invitationKey = randomBytes(32);
  // Per-relay HMAC secret for short-lived, asset-scoped media playback tickets (`/v1/assistant/media/:assetId/ticket`).
  private readonly mediaTicketKey = randomBytes(32);
  private readonly paired = new Map<string, { id: string; expiresAt: number }>();
  private invitationId(row: PairCodeRow) {
    return createHmac("sha256", this.invitationKey).update(JSON.stringify([row.createdBy, row.code, row.expiresAt])).digest("base64url");
  }
  private signMediaTicket(assetId: string, nowMs = Date.now()): { ticket: string; expiresAt: number } {
    const expiresAt = nowMs + ASSISTANT_MEDIA_TICKET_TTL_MS;
    const nonceHex = randomBytes(ASSISTANT_MEDIA_TICKET_NONCE_BYTES).toString("hex");
    const sigHex = createHmac("sha256", this.mediaTicketKey)
      .update(`v1\0${assetId}\0${expiresAt}\0${nonceHex}`)
      .digest("hex");
    return { ticket: `${expiresAt}.${nonceHex}.${sigHex}`, expiresAt };
  }
  private verifyMediaTicket(assetId: string, rawTicket: string, nowMs = Date.now()): boolean {
    const parts = rawTicket.trim().split(".");
    if (parts.length !== 3) return false;
    const [expRaw, nonceHex, sigHex] = parts;
    if (!expRaw || !nonceHex || !sigHex) return false;
    if (!/^\d{10,16}$/.test(expRaw) || !/^[0-9a-f]{16}$/i.test(nonceHex) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
      return false;
    }
    const expiresAt = Number(expRaw);
    if (!Number.isSafeInteger(expiresAt) || nowMs > expiresAt || expiresAt > nowMs + ASSISTANT_MEDIA_TICKET_TTL_MS + ASSISTANT_MEDIA_TICKET_CLOCK_SKEW_MS) {
      return false;
    }
    const expectedHex = createHmac("sha256", this.mediaTicketKey)
      .update(`v1\0${assetId}\0${expiresAt}\0${nonceHex}`)
      .digest("hex");
    const actualBuf = Buffer.from(sigHex, "hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");
    if (actualBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(actualBuf, expectedBuf);
  }
  private serveAssistantMediaBytes(
    req: IncomingMessage,
    res: ServerResponse,
    found: { record: { mimeType: string; assetId: string }; bytes: Uint8Array },
    viaTicket: boolean,
  ): void {
    const total = found.bytes.length;
    const baseHeaders: Record<string, string | number> = {
      "Content-Type": found.record.mimeType,
      ...PRIVATE_MEDIA_HEADERS,
      "Accept-Ranges": "bytes",
      ...(viaTicket && found.record.mimeType === "image/svg+xml"
        ? { "Content-Disposition": `attachment; filename="${found.record.assetId}.svg"` }
        : {}),
    };
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
    const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (rangeMatch && total > 0) {
      const startRaw = rangeMatch[1];
      const endRaw = rangeMatch[2];
      if (!startRaw && !endRaw) {
        res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      let start = startRaw ? Number.parseInt(startRaw, 10) : 0;
      let end = endRaw ? Number.parseInt(endRaw, 10) : total - 1;
      if (!startRaw && endRaw) {
        const suffixLen = Number.parseInt(endRaw, 10);
        if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
          res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${total}` });
          res.end();
          return;
        }
        start = Math.max(0, total - suffixLen);
        end = total - 1;
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) {
        res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      end = Math.min(end, total - 1);
      const slice = found.bytes.subarray(start, end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        "Content-Length": slice.length,
        "Content-Range": `bytes ${start}-${end}/${total}`,
      });
      res.end(req.method === "HEAD" ? undefined : slice);
      return;
    }
    res.writeHead(200, {
      ...baseHeaders,
      "Content-Length": total,
    });
    res.end(req.method === "HEAD" ? undefined : found.bytes);
  }
  private pairFails = new Map<string, { n: number; since: number }>();
  private challengeRates = new Map<string, { n: number; since: number }>();
  private joins = new Map<string, Join>();
  private challenges = new ChallengeStore();
  private heartbeat?: NodeJS.Timeout;
  private heartbeatAnchor: number;
  /** Every line also becomes an event (see eventlog.ts); `journal` is the raw output. */
  private log: (msg: string) => void;
  readonly events: EventLog;
  private notifyWss: WebSocketServer;
  private notifySubs = new Set<{ ws: WebSocket; missedPongs: number }>();
  readonly pushAlertGate: PushAlertGate;
  readonly assistant: Assistant;
  readonly assistantAttachments: AssistantAttachmentStore;
  readonly ownerActivity: OwnerActivityTracker;
  readonly assistantMediaStore: AssistantMediaStore;
  readonly assistantPluginRuntime: AssistantPluginRuntime;
  readonly pluginCapabilityLearner: PluginCapabilityLearner; readonly pluginModelCatalog: PluginModelCatalogService;
  private sideAssistant: SideAssistant;
  /** Models, keys, voice and prompt edits as phones set them, over the server's own settings. */
  readonly config: ConfigStore;
  private readonly workspace: ReturnType<Store["workspace"]>;
  readonly memoryMesh: ReturnType<Store["memoryMesh"]>;
  readonly memoStore: ReturnType<Store["memoStore"]>;
  readonly unifiedMemory: UnifiedMemoryService;
  readonly turnMailbox: ReturnType<Store["turnMailbox"]>;
  readonly tea: TeaStore;
  readonly official: OfficialServerController; private tenantGuard!: TenantAccessGuard; private readonly shareAuthz: ShareAuthzStore;
  private readonly teaFedRateLimiter: TeaFederationRateLimiter;
  private readonly teaFedPullLastAt = new Map<string, number>();
  private readonly teaFedPullInFlight = new Map<string, Promise<void>>();
  private readonly teaFedHubDiscoverInFlight = new Map<string, Promise<void>>();
  private readonly teaFedHubPubKeyCache = new Map<string, string>();
  private readonly teaFedActiveControllers = new Set<AbortController>();
  private teaFedPollTimer: ReturnType<typeof setInterval> | null = null;
  private unregisterTeaTools: (() => void) | null = null;
  private teaPeerConsultHandler:
    | ((req: {
        consultId: string;
        roomId: string;
        requesterIdentityId: string;
        requesterDisplayName: string;
        targetIdentityId: string;
        targetDisplayName: string;
        question: string;
      }) => Promise<string | null | undefined> | string | null | undefined)
    | null = null;
  /** What is in force now. */
  private eff: EffectiveConfig;
  private dictation: TranscribeLimiter;
  private releases: ReleaseCache;
  private stun: RelayStunController;
  private readonly eventLoopMonitor: RelayEventLoopMonitor; private readonly wsSnapshotTelemetry: WsSnapshotTelemetryTracker;
  private readonly streamTickets = new StreamTicketStore();
  private ownUiBundleSynced = false;

  private opts: RelayOptions;

  constructor(opts: RelayOptions) {
    this.opts = opts;
    this.dictation = new TranscribeLimiter(opts.transcribeLimits?.perMinute, opts.transcribeLimits?.concurrent);
    this.store = new Store(opts.dbPath);
    const journal = opts.log ?? ((m: string) => console.log(`[relay] ${m}`));
    this.events = new EventLog(this.store, { journal, deviceName: (id) => (id === "relay" ? "relay" : this.store.getDevice(id)?.name), relayVersion: VERSION, onTelemetryEvent: (ev) => { this.official?.telemetry.recordInternal(ev); } });
    this.eventLoopMonitor = new RelayEventLoopMonitor({ onEvent: (ev) => this.events.record(ev) });
    this.wsSnapshotTelemetry = new WsSnapshotTelemetryTracker({ onEvent: (ev) => this.events.record(ev) });
    instrumentSqliteDatabase(this.store.database(), { onSlowQuery: ({ op, durationMs }) => this.events.record({ kind: "perf.sqlite", level: "warn", msg: `slow sqlite ${op} ${durationMs}ms`, data: { op, ms: durationMs, errorCode: "sqlite_slow_query" } }) });
    setSqliteBusyRetryObserver(({ retries, waitedMs, exhausted }) => this.events.record({ kind: "perf.sqlite", level: exhausted ? "error" : "warn", msg: `sqlite busy retries=${retries} waited=${waitedMs}ms`, data: { retries, ms: waitedMs, exhausted, errorCode: exhausted ? "sqlite_busy_exhausted" : "sqlite_busy_retry" } }));
    // Plain lines ("paired ...", "live: ...") are events too: kind from their prefix, trouble from their words.
    this.log = (m) => this.events.record(plainEvent(m));
    this.stun = createRelayStunController({ stunPort: opts.stunPort, stunHost: opts.stunHost, stunPublicUrls: opts.stunPublicUrls, log: this.log });
    this.releases = new ReleaseCache({
      dbPath: opts.dbPath,
      cacheDir: opts.releaseCacheDir,
      upstreamBases: opts.releaseUpstreamBases,
      githubApiBase: opts.releaseGithubApiBase,
      serverVersion: VERSION,
      pollIntervalMs: opts.releasePollIntervalMs,
      autoSyncUiBundles: opts.autoSyncUiBundles,
      onUiBundleSynced: ({ version, webDir, adminDir }) => {
        setWebDistDir(webDir, version);
        setAdminDistDir(adminDir, version);
        this.ownUiBundleSynced = true;
      },
      onNewRelease: (version) => this.broadcast({ type: "release_update", version, ts: Date.now() }),
      log: this.log,
    });
    this.http = createServer({ noDelay: true, keepAlive: true, keepAliveInitialDelay: 15_000 }, (req, res) => {
      this.handleHttp(req, res).catch((err) => {
        this.log(`http error: ${err instanceof Error ? err.stack : String(err)}`);
        if (!res.headersSent) sendJson(res, 500, { error: { code: "internal", message: "internal error" } });
        else if (!res.destroyed) res.destroy();
      });
    });
    // Screens and conversations are text that shrinks several times over; hosts usually sit behind a slow uplink.
    // `serverNoContextTakeover` & `clientNoContextTakeover` are required by `ws` so `threshold: 1024` actually
    // bypasses async libuv zlib for tiny control frames (`ping`, `pong`, `portal.input`, signaling RPCs).
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 32 * 1024 * 1024,
      handleProtocols: selectWsSubprotocol,
      perMessageDeflate: {
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
        threshold: WS_COMPRESS_THRESHOLD_BYTES,
        zlibDeflateOptions: { level: 1 },
        concurrencyLimit: 16,
      },
    });
    this.http.on("upgrade", (req, socket, head) => {
      try {
        this.handleUpgrade(req, socket, head);
      } catch (err) {
        this.log(`upgrade error: ${err instanceof Error ? err.stack : String(err)}`);
        try {
          if (!socket.destroyed) socket.destroy();
        } catch {
          // ignore
        }
      }
    });
    this.notifyWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, handleProtocols: selectWsSubprotocol });
    this.heartbeatAnchor = performance.now();
    // Keys and prompt edits are sealed with a key in a file of its own next to the database.
    const memory = opts.dbPath === ":memory:" || opts.dbPath.startsWith("file::memory:");
    const sealer = new Sealer(memory ? null : `${opts.dbPath}.key`);
    this.workspace = this.store.workspace(sealer);
    this.memoryMesh = this.store.memoryMesh(sealer);
    this.memoStore = this.store.memoStore();
    this.unifiedMemory = new UnifiedMemoryService({ memoryMesh: this.memoryMesh, memoStore: this.memoStore, getStructuredMemory: () => this.assistant?.fiveLayer.structuredMemory, autoMigrateLegacyMemos: true });
    this.turnMailbox = this.store.turnMailbox(sealer);
    this.connectorTester = new ConnectorTester(opts.connectorProbe ? { probe: opts.connectorProbe } : {});
    this.assistantAttachments = new AssistantAttachmentStore({
      store: this.store,
      dbPath: opts.dbPath,
      attachmentsDir: opts.assistantAttachmentsDir,
    });
    this.assistantMediaStore = new AssistantMediaStore({
      store: this.store,
      dbPath: opts.dbPath,
    });
    this.tea = this.store.tea(sealer); this.shareAuthz = new ShareAuthzStore(this.store.database());
    this.official = new OfficialServerController({ db: this.store.database(), store: this.store, getPublicUrl: (req) => req ? this.publicUrl(req) : (this.opts.publicUrl ?? "http://127.0.0.1"), getClientIp: (req) => this.clientIp(req), authenticateLegacy: (req, url) => this.authenticate(req, url), callHost: (to, method, params, timeoutMs) => this.callHost(to, method, params, timeoutMs), onDeviceEnrolled: (device) => { const d = this.decorate(device); this.broadcast({ type: "device", seq: ++this.seq, device: d }); return d; }, ...opts.official }); this.tenantGuard = new TenantAccessGuard({ tenants: this.official.tenants, oauth: this.official.oauth });
    this.teaFedRateLimiter = new TeaFederationRateLimiter(opts.federationRateLimitMax ? { maxRequests: opts.federationRateLimitMax } : undefined);
    this.unregisterTeaTools = registerTeaToolsRuntime(this.createTeaToolsRuntime());
    this.config = new ConfigStore(this.store, sealer, {
      targets: opts.assistant?.targets ?? [], name: opts.assistant?.name,
      firstByteMs: opts.assistant?.firstByteMs, live: opts.live, webSearch: opts.webSearch,
    });
    this.pluginCapabilityLearner = new PluginCapabilityLearner({
      store: this.store, memoryStore: this.memoryMesh, log: this.log,
      getDefaultModel: (pluginId) => { const m = this.config.getEffectivePluginConfig(pluginId).values.model; return typeof m === "string" ? m : undefined; },
    });
    const getPluginConfig = (id: string) => this.config.getEffectivePluginConfig(id);
    this.assistantPluginRuntime = new AssistantPluginRuntime({
      mediaStore: this.assistantMediaStore, getPluginConfig, onToolOutcome: ev => this.pluginCapabilityLearner.recordPluginToolOutcome(ev),
      fetchImpl: opts.pluginTestTransport?.fetchImpl, allowTestLoopbackOrigins: opts.pluginTestTransport?.origins, readUploadedAttachment: (id) => this.assistantAttachments.readForDownload(id),
    });
    this.pluginModelCatalog = new PluginModelCatalogService({
      store: this.store, getPluginConfig,
      getEnabledPlugins: () => this.assistant?.settings().plugins ?? {}, hasLearnedProfiles: (id) => this.pluginCapabilityLearner.hasProfiles(id),
      pluginRuntime: this.assistantPluginRuntime, log: this.log,
      fetchImpl: opts.pluginModelFetchImpl, lookup: opts.pluginModelLookup,
      allowTestLoopbackOrigins: opts.pluginModelAllowTestLoopbackOrigins, syncIntervalMs: opts.pluginModelSyncIntervalMs,
      onCatalogUpdated: (snapshot) => { this.pluginCapabilityLearner.profilePluginCatalog(snapshot.pluginId, snapshot); },
    });
    this.pluginModelCatalog.startBackgroundSync();
    setPromptEdits(this.config.promptEdits());
    this.eff = this.config.effective();
    if (this.eff.view.edited) for (const w of this.eff.view.warnings) this.log(`config: ${w}`);
    this.ownerActivity = new OwnerActivityTracker({ getOnlineViewers: () => this.devices().filter((d) => d.kind === "viewer" && d.online) });
    this.assistant = new Assistant({
      store: this.store, sealer, workspace: this.workspace, memoryMesh: this.memoryMesh, memoStore: this.memoStore, unifiedMemory: this.unifiedMemory, turnMailbox: this.turnMailbox,
      attachments: this.assistantAttachments, ownerActivity: this.ownerActivity,
      getTeaSourceSummary: () => this.getTeaSourceSummary(), pluginRuntime: this.assistantPluginRuntime,
      pluginConfigViews: () => this.config.getPluginConfigViews(), webSearch: () => this.config.webSearch().effective,
      learnedPluginModelsContext: (ep) => this.pluginCapabilityLearner.buildLearnedPluginModelsContext(
        Object.fromEntries(Object.entries(ep).filter(([id, enabled]) => enabled && !this.config.getEffectivePluginConfig(id).inheritedFromAssistant))),
      actionChainSecrets: {
        getKey: () => this.config.getActionChainApiKey(), setKey: (plain) => this.config.sealActionChainApiKey(plain),
        resolveAssistantBackend: (backend) => this.config.resolveAssistantDecision(backend),
      },
      llm: this.buildLlm(), subLlm: this.buildSubLlm(), executionMode: this.eff.executionMode,
      autoFailover: this.eff.autoFailover, acp: this.eff.acp, subAssistant: this.eff.subAssistant,
      connectors: this.eff.connectors, getSocialChannelSnapshots: () => this.getSocialChannelSnapshots(),
      getSocialPhone: () => this.socialPhone, getFeishuBridge: () => this.feishuBridge, onSocialActivity: (ev) => { this.socialPhone?.emitActivity(ev); },
      model: opts.llm ? "test" : (this.eff.targets[0]?.model ?? this.eff.fallbackTargets?.[0]?.model),
      collabTargets: { target: (id, model) => this.config.targetFor(id, model), providerLabels: () => this.config.effective().view.providers },
      configuredEffort: this.primaryConfiguredEffort(), name: this.eff.name, voice: !!this.eff.live?.apiKey, confirm: opts.assistantConfirm, onCustomNameChanged: (nextName, by) => { if (!this.closing && this.eff.name !== nextName) { try { const said = this.config.apply({ rev: this.config.rev(), name: nextName }, by); this.reconfigure("config", by, `assistant rename: ${said}`); } catch { /* best-effort sync */ } } }, ...opts.assistantTiming,
      host: {
        devices: () => this.devices(), agents: () => this.allAgents(),
        call: (to, method, params, timeoutMs) => this.callHost(to, method, params, timeoutMs),
        toViewers: (frame) => this.toViewers(frame), log: this.log,
        event: (e) => this.events.record(e), logs: (q) => this.events.query(q),
        acpHarnesses: (deviceId) => this.lastAcpHarnessesByDevice.get(deviceId)?.harnesses,
        resolveAcpHarnesses: (deviceId, recheck) => this.resolveOrProbeAcpHarnesses(deviceId, recheck),
      },
    });
    this.socialProvisioner = this.buildSocialProvisioner(opts);
    this.connectorSetupFlow = new ConnectorSetupFlow({
      store: this.store, config: this.config, connectorTester: this.connectorTester, turnMailbox: this.turnMailbox,
      getItemById: (id) => this.assistant.findItemById(id), upsertItem: (item) => this.assistant.upsertConnectorSetupCardItem(item),
      broadcastConnectorReady: (ev, item) => this.assistant.broadcastConnectorReady(ev, item),
      onConfigMutated: (by, reason) => this.reconfigure("config", by, reason), onWakeMainMailbox: () => { this.assistant.wakeFromConnectorReady(); },
      prewarmQrProvision: (platform, actor, waitMs) => this.socialProvisioner.beginReady(platform, actor, waitMs), cancelQrProvision: (id) => { this.socialProvisioner.cancel(id); },
      prewarmQuickAuth: (kind, actor, waitMs) => this.connectorQuickAuth.prewarmCard(kind, actor, waitMs), cancelQuickAuth: (id) => { this.connectorQuickAuth.cancel(id); },
      getFeishuBridge: () => this.feishuBridge,
      verifyImCredentials: opts.connectorProbe ? undefined : createImCredentialVerifier(() => ({ feishu: this.feishuBridge, qq: this.qqBridge, wechat: this.wechatBridge, wecom: this.wecomBridge, dingtalk: this.dingtalkBridge }), () => this.config),
      ...(opts.connectorDynamicFetch ? { dynamicFetch: opts.connectorDynamicFetch } : {}), ...(opts.connectorDynamicLookup ? { dynamicLookup: opts.connectorDynamicLookup } : {}),
    });
    this.feishuUserOAuth = new FeishuUserOAuthManager({
      store: this.store, sealer,
      ...(opts.feishuUserOAuthFetch ? { fetchImpl: opts.feishuUserOAuthFetch } : {}), ...(opts.feishuUserOAuthPollIntervalMs !== undefined ? { pollIntervalOverrideMs: opts.feishuUserOAuthPollIntervalMs } : {}),
      resolveAppCredentials: ({ connectorId, region }) => {
        for (const c of this.eff.connectors) {
          if (c.kind !== "feishu" || (connectorId && c.id !== connectorId)) continue;
          const sec = this.config.getConnectorSecret(c.id);
          if (sec?.kind === "feishu" && sec.appId && sec.appSecret && (!region || sec.region === region)) return { connectorId: c.id, region: sec.region, appId: sec.appId, appSecret: sec.appSecret, label: c.label };
        }
        return null;
      },
      onAuthorized: (info) => { this.connectorSetupFlow.notifyExternalConnectorReady("feishu", info.connectorId, info.region === "lark" ? "Lark" : "飞书", { configuredVia: "inline_card", ...(info.accountHint ? { accountHint: info.accountHint } : {}) }); },
    });
    this.connectorQuickAuth = new ConnectorQuickAuthManager({
      store: this.store, config: this.config, connectorSetupFlow: this.connectorSetupFlow, eventHooks: this.assistant.fiveLayer.eventHooks, onConfigMutated: (by, reason) => this.reconfigure("config", by, reason),
      ...(opts.githubOAuthClientId ? { githubClientId: opts.githubOAuthClientId } : {}), ...(opts.connectorQuickAuthFetch ? { fetchImpl: opts.connectorQuickAuthFetch } : {}),
      ...(opts.connectorQuickAuthLookup ? { lookup: opts.connectorQuickAuthLookup } : {}), ...(opts.connectorQuickAuthPollIntervalMs !== undefined ? { pollIntervalOverrideMs: opts.connectorQuickAuthPollIntervalMs } : {}),
    });
    this.assistant.setConnectorSetupFlow(this.connectorSetupFlow);
    this.pushAlertGate = new PushAlertGate(opts.pushAlertGate ?? (opts.assistantTiming?.noticeGapMs === 0 ? { startupSilenceMs: 0 } : undefined));
    this.assistant.onNotice((notice) => {
      if (!this.pushAlertGate.shouldDeliverNotice(notice).allow) return;
      let data: string | undefined;
      for (const s of this.notifySubs) {
        if (s.ws.readyState !== WebSocket.OPEN) continue;
        data ??= JSON.stringify({ type: "notice", notice } satisfies NotifyFrame); s.ws.send(data);
      }
    });
    this.sideAssistant = this.buildSideAssistant(); this.wireSideAssistant();
    this.portalStreams = new PortalStreamManager({
      callHost: (to, method, params, timeoutMs, signal) => this.callHost(to, method, params, timeoutMs, signal),
      isHostDevice: (deviceId, caller) => this.store.getDevice(deviceId)?.kind === "host" && (!caller || this.tenantGuard.canAccessDevice(caller, deviceId)),
      isHostOnline: (deviceId) => this.hostConns.has(deviceId),
      isViewerValid: (viewerId) => viewerId === "admin" || Boolean(this.store.getDevice(viewerId)),
      onEvent: (ev) => this.events.record(ev), ...opts.portalStream,
    });
    this.feishuBridge = new FeishuBridgeManager({
      getSecret: (id) => { const rec = this.config.getConnectorSecret(id); return rec?.kind === "feishu" ? rec : null; },
      saveSecret: (id, secret, actor) => this.config.setConnectorSecret(id, secret, actor),
      getUserAccessToken: (id) => this.feishuUserOAuth.getValidUserAccessToken(id),
      resolveFallbackUserOAuthConnectorId: () => this.feishuUserOAuth.getFirstAuthorizedConnectorId(),
      interceptInboundEvent: (ctx) => this.feishuScenario?.handleBridgeInbound(ctx) ?? false,
      ...(opts.feishuBridgeBaseUrl ? { baseUrlOverride: opts.feishuBridgeBaseUrl } : {}),
      ...(opts.feishuBridgeFetch ? { fetchImpl: opts.feishuBridgeFetch } : {}),
      ...(opts.feishuBridgeReconnectBaseMs !== undefined ? { reconnectBaseMs: opts.feishuBridgeReconnectBaseMs } : {}),
      ...(opts.feishuClock ? { now: opts.feishuClock } : {}),
      onMetadataUpdated: (connectorId, patch) => {
        const cur = this.eff.view.connectors ?? [];
        if (!cur.some((c) => c.id === connectorId)) return;
        const nextConnectors = cur.map((c) => c.id === connectorId ? { ...c, ...(patch.botName ? { botName: patch.botName } : {}), ...(patch.ownerPaired !== undefined ? { ownerPaired: patch.ownerPaired } : {}), ...(patch.region ? { region: patch.region } : {}), ...(patch.lastTestOk !== undefined ? { lastTestOk: patch.lastTestOk } : {}), ...(patch.lastTestMessage !== undefined ? { lastTestMessage: patch.lastTestMessage } : {}), ...(patch.lastTestedAt !== undefined ? { lastTestedAt: patch.lastTestedAt } : {}) } : c);
        try { this.config.apply({ rev: this.eff.view.rev, connectors: nextConnectors }, "feishu-bridge"); this.eff = this.config.effective(); } catch {}
      },
      askAssistant: (req) => this.socialPhone.handleBridgeInbound({
        channel: "feishu", connectorId: req.connectorId, roomId: req.chatId, externalThreadId: req.threadId, deliverReply: req.deliverReply,
        chatType: req.threadId ? "thread" : req.isGroup ? "group" : "dm", senderId: req.senderOpenId, senderName: req.origin?.sender,
        senderRole: req.isOwner === true ? "owner" : "external", text: req.text, ...(req.inboundImages?.length ? { inboundImages: req.inboundImages } : {}), ...(req.traceId ? { traceId: req.traceId } : {}), externalMessageId: req.messageId, isMentioned: req.mentionedBot ?? !req.isGroup,
        origin: req.origin ?? { channel: "feishu", chatType: req.isGroup ? "group" : "dm", senderId: req.senderOpenId, threadId: req.threadId ?? req.chatId, ...(req.messageId ? { externalMessageId: req.messageId } : {}), connectorId: req.connectorId, channelLabel: req.channelLabel, direction: "inbound" },
      }),
      onStateChanged: () => { if (!this.closing) { this.syncSocialOutboundAdapters(); this.toViewers({ type: "assistant_config", rev: this.eff.view.rev, by: "feishu-bridge", what: "config" }); } },
      onEvent: (level, msg, data) => { this.events.record({ kind: "assistant.feishu", level, msg, ...(data ? { data } : {}) }); },
    });
    this.feishuScenario = createRelayFeishuScenario({
      store: this.store, config: this.config, assistant: this.assistant, feishuBridge: this.feishuBridge, socialProvisioner: this.socialProvisioner, getSocialPhone: () => this.socialPhone,
      resolveArbiterLlm: () => opts.feishuArbiterLlm ?? opts.sideLlm ?? this.buildSubLlm() ?? this.buildLlm() ?? null,
      ...(opts.feishuExecutorLlm ? { resolveExecutorLlm: () => opts.feishuExecutorLlm! } : {}),
      ...(opts.feishuProbeModelCapability ? { probeModelCapability: opts.feishuProbeModelCapability } : {}),
      ...(opts.feishuBridgeFetch ? { fetchImpl: opts.feishuBridgeFetch } : {}),
      ...(opts.feishuArbiterDeadlineMs !== undefined ? { arbiterDeadlineMs: opts.feishuArbiterDeadlineMs } : {}),
      ...(opts.feishuArbiterCoalesceMs !== undefined ? { arbiterCoalesceMs: opts.feishuArbiterCoalesceMs } : {}),
      ...(opts.feishuClock ? { now: opts.feishuClock } : {}),
      onSocialEscalation: (info) => this.socialPhone?.onFeishuEscalation(info),
      onEvent: (level, msg, data) => { this.events.record({ kind: "assistant.feishu.scenario", level, msg, ...(data ? { data } : {}) }); },
    });

    const patchConnectorMetadata = (actor: string, connectorId: string, patch: { botName?: string; ownerPaired?: boolean; region?: FeishuRegion }) => {
      const cur = this.eff.view.connectors ?? [];
      if (!cur.some((c) => c.id === connectorId)) return;
      const nextConnectors = cur.map((c) => c.id === connectorId ? { ...c, ...(patch.botName ? { botName: patch.botName } : {}), ...(patch.ownerPaired !== undefined ? { ownerPaired: patch.ownerPaired } : {}), ...(patch.region ? { region: patch.region } : {}) } : c);
      try { this.config.apply({ rev: this.eff.view.rev, connectors: nextConnectors }, actor); this.eff = this.config.effective(); } catch {}
    };
    const notifyBridgeState = (by: string) => {
      if (!this.closing) { this.syncSocialOutboundAdapters(); this.toViewers({ type: "assistant_config", rev: this.eff.view.rev, by, what: "config" }); }
    };

    const makeBridgeBase = (ch: "wechat" | "qq" | "dingtalk" | "wecom") => ({
      getSecret: (id: string) => this.config.getConnectorSecret(id),
      saveSecret: (id: string, secret: ConnectorSecretRecord, actor: string) => this.config.setConnectorSecret(id, secret, actor),
      onMetadataUpdated: (id: string, patch: { botName?: string; ownerPaired?: boolean; region?: FeishuRegion }) => patchConnectorMetadata(`${ch}-bridge`, id, patch),
      askAssistant: (req: { text: string; origin: Parameters<SocialPhoneService["handleBridgeInbound"]>[0]["origin"]; isOwner?: boolean; deliverReply?: import("./assistant/bridgeReplySemantics.ts").BridgeDelivery }) => this.socialPhone.handleBridgeInbound({
        channel: ch, deliverReply: req.deliverReply, connectorId: req.origin.connectorId, roomId: req.origin.threadId || req.origin.senderId || ch,
        chatType: req.origin.chatType === "group" || req.origin.chatType === "thread" ? req.origin.chatType : "dm",
        senderId: req.origin.senderId, senderName: req.origin.sender, senderRole: req.isOwner ? "owner" : "external",
        text: req.text, externalMessageId: req.origin.externalMessageId, origin: req.origin, isMentioned: true,
      }),
      onStateChanged: () => notifyBridgeState(`${ch}-bridge`),
      onEvent: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => {
        this.events.record({ kind: `assistant.${ch}`, level, msg, ...(data ? { data } : {}) });
      },
    });
    this.wechatBridge = new WechatBridgeManager(makeBridgeBase("wechat"));
    this.qqBridge = new QqBridgeManager(makeBridgeBase("qq"));
    this.dingtalkBridge = new DingtalkBridgeManager(makeBridgeBase("dingtalk"));
    this.wecomBridge = new WecomBridgeManager(makeBridgeBase("wecom"));
    this.socialPhone = new SocialPhoneService({
      db: this.store.database(), requireDelivery: true, getAssistant: () => this.assistant, getMainAssistantName: () => this.eff.name,
      getEnrichedConnectors: () => this.getSocialChannelSnapshots(), getFeishuScenario: () => this.feishuScenario,
      pairedOwnerId:(channel,id) => pairedOwnerId(channel,this.config.getConnectorSecret(id)),
      getBridges: () => ({ feishu: this.feishuBridge, wechat: this.wechatBridge, qq: this.qqBridge, dingtalk: this.dingtalkBridge, wecom: this.wecomBridge }),
      onEvent: (ev) => this.events.record(ev),
      ...(opts.feishuBridgeFetch ? { fetchImpl: opts.feishuBridgeFetch } : {}),
      toViewers: (frame) => this.toViewers(frame),
    });

    this.syncAllSocialBridges();
  }

  private applyConnectorWithSecretRollback(
    savedId: string,
    secret: ConnectorSecretRecord | undefined,
    nextConnectors: readonly AssistantConnectorConfig[],
    actor: string,
  ): string {
    const prevSecret = secret ? this.config.getConnectorSecret(savedId) : undefined;
    if (secret) {
      this.config.setConnectorSecret(savedId, secret, actor);
    }
    try {
      return this.config.apply({ rev: this.eff.view.rev, connectors: [...nextConnectors] }, actor);
    } catch (err) {
      if (secret) {
        if (prevSecret) {
          this.config.setConnectorSecret(savedId, prevSecret, actor);
        } else {
          this.config.deleteConnectorSecret(savedId);
        }
      }
      throw err;
    }
  }

  private createSocialOutboundAdapter(
    channel: "feishu" | "wechat" | "qq" | "dingtalk" | "wecom",
    bridge: {
      sendOutbound: import("./assistant/socialPhoneService.ts").SocialPhoneBridgeAdapter["sendOutbound"];
      sendProactiveToOwners: (text: string) => Promise<number>;
      lastProactiveError?: string;
    },
  ): OutboundChannelAdapter {
    return async (payload) => {
      const mediaOpt = payload.media?.length ? { media: payload.media } : {};
      if (payload.phoneTarget && !payload.notice) {
        const receipt = await awaitBridgeReceipt(channel, 12_000, () => bridge.sendOutbound({
          ...payload.phoneTarget, text:payload.plainText, threadId:payload.threadId,
          replyToMessageId:payload.replyToMessageId, chatType:payload.chatType, ...mediaOpt,
        }));
        return receipt.unverified ? {ok:false,error:"delivery_unverified"} : receipt;
      }
      // Proactive notices target owners. Only explicit replies may select a destination.
      if (!payload.notice && (payload.threadId || payload.replyToMessageId || payload.media?.length)) {
        return bridge.sendOutbound({
          text: payload.plainText, threadId: payload.threadId, replyToMessageId: payload.replyToMessageId, chatType: payload.chatType, ...mediaOpt,
        });
      }
      const sent = await bridge.sendProactiveToOwners(payload.plainText);
      return sent > 0
        ? { ok: true }
        : { ok: false, error: bridge.lastProactiveError || `${channel}_owner_not_connected` };
    };
  }

  private getSocialChannelSnapshots(): AssistantConnectorConfig[] {
    const raw = this.eff?.view?.connectors ?? this.eff?.connectors ?? [];
    if (!raw.length) return [];
    return raw.map((c) => this.enrichConnector(c));
  }

  private syncSocialOutboundAdapters(): void {
    const liveChannels = new Set<"feishu" | "wechat" | "qq" | "dingtalk" | "wecom">();
    for (const conn of this.getSocialChannelSnapshots()) {
      if (!conn.enabled || conn.liveState !== "connected" || conn.ownerPaired === false) continue;
      const ep = (conn.endpoint ?? "").toLowerCase();
      if (conn.kind === "wecom" || ep.startsWith("wecom://")) {
        liveChannels.add("wecom");
      } else if (conn.kind === "dingtalk" || ep.startsWith("dingtalk://")) {
        liveChannels.add("dingtalk");
      } else if (conn.kind === "feishu") {
        liveChannels.add("feishu");
      } else if (conn.kind === "wechat") {
        liveChannels.add("wechat");
      } else if (conn.kind === "qq") {
        liveChannels.add("qq");
      }
    }

    const channelBridges = [
      ["feishu", this.feishuBridge],
      ["wechat", this.wechatBridge],
      ["qq", this.qqBridge],
      ["dingtalk", this.dingtalkBridge],
      ["wecom", this.wecomBridge],
    ] as const;

    for (const [channel, bridge] of channelBridges) {
      if (bridge && liveChannels.has(channel)) {
        this.assistant.registerOutboundAdapter(channel, this.createSocialOutboundAdapter(channel, bridge));
      } else {
        this.assistant.unregisterOutboundAdapter(channel);
      }
    }
  }

  private syncAllSocialBridges(opts: { welcomeFeishuConnectorIds?: ReadonlySet<string> } = {}): void {
    this.feishuBridge?.sync(this.eff.connectors, {
      welcomeConnectorIds: opts.welcomeFeishuConnectorIds,
    });
    this.wechatBridge?.sync(this.eff.connectors);
    this.qqBridge?.sync(this.eff.connectors);
    this.dingtalkBridge?.sync(this.eff.connectors);
    this.wecomBridge?.sync(this.eff.connectors);
    this.syncSocialOutboundAdapters();
  }

  private enrichConnector<T extends EffectiveConfig["connectors"][number]>(c: T): T {
    let enriched: EffectiveConfig["connectors"][number] = c;
    if (this.feishuBridge) enriched = this.feishuBridge.enrichConnector(enriched);
    if (this.wechatBridge) enriched = this.wechatBridge.enrichConnector(enriched);
    if (this.qqBridge) enriched = this.qqBridge.enrichConnector(enriched);
    if (this.dingtalkBridge) enriched = this.dingtalkBridge.enrichConnector(enriched);
    if (this.wecomBridge) enriched = this.wecomBridge.enrichConnector(enriched);
    return enriched as T;
  }

  private enrichedConfigView() {
    const view = this.eff.view;
    if (!view.connectors?.length) return view;
    return {
      ...view,
      connectors: view.connectors.map((c) => this.enrichConnector(c)),
    };
  }

  private buildSideAssistant(): SideAssistant {
    const subCfg = this.eff.subAssistant;
    const staticSideLlm = this.opts.llm ? this.opts.sideLlm : undefined;
    return new SideAssistant({
      llm: staticSideLlm, subModel: staticSideLlm,
      autoMemory: () => this.eff.subAssistant.enabled && this.eff.subAssistant.autoMemory,
      ...(!this.opts.llm
        ? {
            resolveLlm: partition => ({ llm: this.assistant.getSubAssistantRuntime(partition).llm }),
          }
        : {}),
      memoryMesh: this.memoryMesh,
      workspace: this.workspace,
      debounceMs: subCfg.debounceMs,
      signSchedule: (data) => this.config.hmacAnchor(data),
      onMemoryChanged: (revision) => this.toViewers({ type: "assistant_memories", revision, by: "assistant" }),
      onWorkspaceChanged: (version) => this.toViewers({ type: "assistant_workspace", version }),
      onTaskAutoStruck: (info) => this.assistant.recordExternalAutoStrike(info),
      onAudit: (rec: SideAuditRecord) => {
        this.assistant.recordSideAudit({
          id: rec.id,
          ts: rec.ts,
          sourceKind: rec.sourceKind,
          summary: rec.summary,
          memoryOps: rec.memoryOps.map((m) => ({
            op: m.action,
            title: m.topicKey ?? m.id,
            nodeId: m.id,
            evidence: m.evidence,
          })),
          calendarOps: rec.calendarOps.map((c) => ({
            op: c.action,
            title: c.title,
            taskId: c.taskId,
            evidence: c.evidence,
          })),
          ...(rec.wokeMain
            ? { wokeMain: { topic: rec.summary, reason: rec.summary, urgency: "normal" } }
            : {}),
          ...(rec.skippedReason ? { skippedReason: rec.skippedReason } : {}),
        });
      },
      onWakeMain: (wake) => {
        if (this.eff.subAssistant.autoWake === false) return false;
        this.assistant.emitSideWakeNotice({
          topic: wake.topic,
          reason: wake.reason,
          urgency: wake.urgency,
          body: wake.prompt,
        });
        return true;
      },
      isReplied: (ev) => {
        const ts = (ev as { receivedAt?: number }).receivedAt;
        return typeof ts === "number" ? this.assistant.hasOwnerRepliedAfter(ts) : false;
      },
    });
  }

  private wireSideAssistant(): void {
    this.assistant.setSideAssistantHook((ev) => {
      if (this.eff.subAssistant.enabled === false) return;
      void this.sideAssistant.enqueue({
        sourceKind: ev.sourceKind,
        speaker: ev.speaker,
        text: ev.userText,
        ...(ev.reply ? { reply: ev.reply } : {}),
        dedupKey: ev.dedupKey || `${ev.sourceKind}:${Date.now()}:${ev.userText.slice(0, 64)}`,
        ...(ev.urgent ? { urgent: true, important: true } : {}),
        ...(ev.alreadySurfaced ? { alreadySurfaced: true } : {}),
        ...(ev.sourceAgentKey ? { sourceAgentKey: ev.sourceAgentKey } : {}),
        ...(ev.sourceDeviceId ? { sourceDeviceId: ev.sourceDeviceId } : {}),
        ...(ev.sourceDeviceName ? { sourceDeviceName: ev.sourceDeviceName } : {}),
        ...(ev.sourceSessionTitle ? { sourceSessionTitle: ev.sourceSessionTitle } : {}),
        ...(ev.sourceSessionKey ? { sourceSessionKey: ev.sourceSessionKey } : {}),
        ...(ev.sourceHarness ? { sourceHarness: ev.sourceHarness } : {}),
        ...(ev.sourceSpaceName ? { sourceSpaceName: ev.sourceSpaceName } : {}),
        ...(ev.sourceTaskId ? { sourceTaskId: ev.sourceTaskId } : {}),
      });
    });
    this.assistant.setRecurringAdvanceHook((taskId, dueAtMs) => {
      this.sideAssistant.advanceRecurringTask(taskId, dueAtMs);
    });
    this.assistant.setSideSourceJudge(
      this.eff.subAssistant.enabled === false
        ? undefined
        : async (input) => {
            if (this.eff.subAssistant.enabled === false) return null;
            return this.sideAssistant.evaluateInboundSourceEvent(input);
          },
    );
  }

  private getTeaSourceSummary(): TeaSourceSummary {
    const enabled = this.store.getSetting("assistant.tea_house_enabled") === true;
    const hasAny = this.tea.hasAnyPeers();
    const active = enabled || hasAny;
    if (!active) {
      return { active: false, totalPeers: 0, onlinePeers: 0, specialties: [] };
    }
    const ownerId = this.tea.getPrimaryIdentity()?.identityId ?? null;
    if (!ownerId) {
      return { active, totalPeers: 0, onlinePeers: 0, specialties: [] };
    }
    const onlineDeviceIds = new Set(this.devices().filter((d) => d.online).map((d) => d.id));
    const peers = this.tea.listPeersForIdentity(ownerId, onlineDeviceIds);
    const onlinePeers = peers.filter((p) => p.online);
    const specialties = [...new Set(peers.flatMap((p) => p.specialties).filter(Boolean))].slice(0, 12);
    return {
      active: true,
      totalPeers: peers.length,
      onlinePeers: onlinePeers.length,
      specialties,
      peerNames: onlinePeers.map((p) => p.displayName).slice(0, 8),
    };
  }

  /** Primary configured reasoning effort following the active primary target (never leaking fallback effort onto an unconfigured primary). */
  private primaryConfiguredEffort(): string | undefined {
    const primary = this.eff.targets[0] ?? this.eff.fallbackTargets?.[0];
    return primary?.reasoningEffort ?? primary?.effort;
  }

  /** The model client for what is in force (tests inject their own). */
  private buildLlm(): Llm | undefined {
    if (this.opts.llm) return this.opts.llm;
    const e = this.eff;
    const targets = e.autoFailover === false
      ? e.targets.slice(0, 1)
      : [...e.targets, ...(e.fallbackTargets ?? [])];
    return targets.length
      ? makeLlm({ targets, firstByteMs: e.firstByteMs, log: (m) => this.events.record({ kind: "model", level: /fail|error|refus/i.test(m) ? "warn" : "info", msg: m }) })
      : undefined;
  }

  /** Dedicated model client for the background sub-assistant ("从助理"). */
  private buildSubLlm(): Llm | undefined {
    if (this.opts.llm) return this.opts.sideLlm;
    const e = this.eff;
    // Only create a dedicated sub-assistant HTTP client when the user explicitly configured
    // `subAssistant.model`. Leaving `subLlm` undefined when unset ("跟随主回复引擎") lets
    // `Assistant.getSubAssistantRuntime()` dynamically follow ACP (`assistant:sub`) or Model Mode.
    if (!e.subAssistant.model) return undefined;
    const dedicated = (e.subTargets ?? []).filter(
      (t) => t.provider === e.subAssistant.model!.provider && t.model === e.subAssistant.model!.model,
    );
    const targets = e.executionMode === "acp" || e.autoFailover === false
      ? dedicated.slice(0, 1)
      : [...dedicated, ...e.targets, ...(e.fallbackTargets ?? [])];
    const seen = new Set<string>();
    const dedup = targets.filter((t) => {
      const k = `${t.provider}\0${t.model}\0${t.baseUrl}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return dedup.length
      ? makeLlm({ targets: dedup, firstByteMs: e.firstByteMs, log: (m) => this.events.record({ kind: "side.model", level: /fail|error|refus/i.test(m) ? "warn" : "info", msg: m }) })
      : undefined;
  }

  /**
   * Lazily probes an online host's local engines when Auto failover needs backup candidates
   * on a cold cache (e.g. right after Relay restart or re-enabling Auto without opening Settings).
   * Single-flight deduplicated and bounded by `ACP_AUTO_FAILOVER_LAZY_PROBE_TIMEOUT_MS`.
   */
  private async resolveOrProbeAcpHarnesses(deviceId: string, recheck = false): Promise<readonly AcpHarnessInfoView[]> {
    const cached = this.lastAcpHarnessesByDevice.get(deviceId);
    if (!recheck && cached?.scannedAt && Date.now() - cached.scannedAt < ACP_ZERO_STATE_CACHE_TTL_MS) return cached.harnesses;
    const pending = this.acpHarnessProbeInFlight.get(deviceId);
    if (pending) return pending;
    const lastEmptyAt = this.acpHarnessEmptyProbeAt.get(deviceId) ?? 0;
    if (lastEmptyAt > 0 && Date.now() - lastEmptyAt < ACP_AUTO_FAILOVER_EMPTY_PROBE_COOLDOWN_MS) {
      return [];
    }
    const dev = this.devices().find((d) => d.id === deviceId && d.kind === "host" && d.online);
    if (!dev) return [];
    const read = beginAcpDiscovery(this.lastAcpHarnessesByDevice);
    const probe = this.callHost(
      deviceId,
      "acp.harnesses",
      { refresh: false },
      ACP_AUTO_FAILOVER_LAZY_PROBE_TIMEOUT_MS,
    )
      .then((result) => {
        if (Array.isArray(result?.harnesses) && result.harnesses.length > 0) {
          this.acpHarnessEmptyProbeAt.delete(deviceId);
          if (!this.devices().some(d => d.id === dev.id && d.online && d.createdAt === dev.createdAt)) return [];
          return acceptRelayAcpCatalog(this.lastAcpHarnessesByDevice, dev, result.harnesses, false, read);
        }
        this.acpHarnessEmptyProbeAt.set(deviceId, Date.now());
        return [] as readonly AcpHarnessInfoView[];
      })
      .catch(() => {
        const warm = this.lastAcpHarnessesByDevice.get(deviceId)?.harnesses;
        if (warm?.length) return warm;
        this.acpHarnessEmptyProbeAt.set(deviceId, Date.now());
        return [] as readonly AcpHarnessInfoView[];
      })
      .finally(() => {
        read.finish();
        if (this.acpHarnessProbeInFlight.get(deviceId) === probe) this.acpHarnessProbeInFlight.delete(deviceId);
      });
    this.acpHarnessProbeInFlight.set(deviceId, probe);
    return probe;
  }

  /** A phone changed the configuration or a prompt: the next message or call uses it, and the other phones are told. */
  private reconfigure(
    what: "config" | "prompts",
    by: string,
    change: string,
    opts: { welcomeFeishuConnectorIds?: ReadonlySet<string> } = {},
  ): void {
    if (what === "prompts") setPromptEdits(this.config.promptEdits());
    this.eff = this.config.effective();
    this.assistant.useModels({
      llm: this.buildLlm(),
      subLlm: this.buildSubLlm(),
      executionMode: this.eff.executionMode,
      autoFailover: this.eff.autoFailover,
      acp: this.eff.acp,
      subAssistant: this.eff.subAssistant,
      connectors: this.eff.connectors,
      model: this.opts.llm ? "test" : (this.eff.targets[0]?.model ?? this.eff.fallbackTargets?.[0]?.model),
      configuredEffort: this.primaryConfiguredEffort(),
      name: this.eff.name,
      voice: !!this.eff.live?.apiKey,
    });
    this.syncAllSocialBridges({
      welcomeFeishuConnectorIds: opts.welcomeFeishuConnectorIds,
    });
    const prevSide = this.sideAssistant;
    this.sideAssistant = this.buildSideAssistant();
    this.wireSideAssistant();
    void prevSide.close().catch(() => undefined);
    this.events.record({ kind: "config", level: "info", msg: `${by}: ${change}` });
    this.toViewers({ type: "assistant_config", rev: this.eff.view.rev, by, what });
  }

  private cachedUiState: SyncedUiStateV1 | null = null;

  private getTutorialStatus(): TutorialStatus {
    const saved = this.store.getSetting<{ status?: number }>("tutorial");
    if (saved?.status === 2) return 2;
    if (saved?.status === 1) return 1;
    return 0;
  }

  private getUiState(): SyncedUiStateV1 { return (this.cachedUiState ??= this.store.getUiState()); }

  private patchUiState(patch: Record<string, unknown>, sourceDeviceId?: string): SyncedUiStateV1 {
    const prev = this.getUiState();
    const next = mergeSyncedUiState(prev, patch, {
      nowMs: Date.now(),
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
      bumpRev: true,
    });
    if (next.rev !== prev.rev) {
      this.cachedUiState = this.store.putUiState(next);
      this.toViewers({ type: "ui_state", uiState: this.cachedUiState });
      return this.cachedUiState;
    }
    return prev;
  }

  /**
   * First run: while no device is registered, a one-time setup code lets the first phone or
   * computer in without the admin token. Null once the relay has devices.
   */
  setupCode(fresh = false): SetupInfo | null {
    return issueSetupCode(this.store, this.opts.publicUrl, fresh);
  }

  async listen(port: number, host = "0.0.0.0"): Promise<number> {
    const boundPort = await new Promise<number>((resolve) => {
      this.http.listen(port, host, () => {
        const addr = this.http.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      });
    });
    await this.stun.start();
    this.eventLoopMonitor.start();
    return boundPort;
  }

  /** Bound UDP port and host of the optional built-in STUN reflector, or null when disabled. */
  get stunPort(): number | null { return this.stun.boundPort; }
  get stunHost(): string | null { return this.stun.boundHost; }
  relayStunUrls(): string[] { return this.stun.advertisedUrls(this.opts.publicUrl); }

  /** Updates the advertised public base URL at runtime (used by ephemeral-port tests). */
  setPublicUrl(url: string | undefined): void { this.opts.publicUrl = url; }

  private closing = false;

  async close(): Promise<void> {
    this.unregisterTeaTools?.();
    this.unregisterTeaTools = null;
    // Sockets report their close after the store is gone; they have nothing left to record.
    this.closing = true;
    this.eventLoopMonitor.stop(); setSqliteBusyRetryObserver(null);
    this.stopTeaFederationPollLoop();
    for (const ctrl of this.teaFedActiveControllers) { try { ctrl.abort(); } catch { /* ignore */ } }
    this.teaFedActiveControllers.clear();
    this.teaFedPullLastAt.clear();
    this.teaFedPullInFlight.clear();
    this.teaFedHubDiscoverInFlight.clear();
    this.teaFedHubPubKeyCache.clear();
    this.syncHeartbeat();
    this.socialProvisioner.close();
    this.feishuUserOAuth.close();
    this.connectorQuickAuth.close();
    this.connectorSetupFlow.dispose();
    this.portalStreams.close(); disposeRelayHostGrace(this);
    for (const s of this.streams.values()) disposeStreamPortalQueues(s);
    this.feishuScenario?.close();
    this.feishuBridge?.close();
    this.wechatBridge?.close();
    this.qqBridge?.close();
    this.dingtalkBridge?.close();
    this.wecomBridge?.close();
    void this.sideAssistant.close().catch(() => undefined);
    this.assistant.close();
    this.unifiedMemory.close();
    endAllCalls();
    for (const s of this.notifySubs) s.ws.terminate();
    this.notifySubs.clear();
    this.notifyWss.close();
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.streams.clear();
    this.callerStreams.clear();
    for (const c of this.allConns()) c.ws.terminate();
    this.hostConns.clear();
    this.viewerConns.clear();
    this.wss.close();
    await this.stun.close();
    await new Promise<void>((r) => this.http.close(() => r()));
    this.releases.close();
    this.pluginModelCatalog.stop(); this.assistantPluginRuntime.close();
    this.assistantMediaStore.close();
    this.assistantAttachments.close();
    if (this.ownUiBundleSynced) {
      setWebDistDir(null);
      setAdminDistDir(null);
      this.ownUiBundleSynced = false;
    }
    this.store.close();
  }

  // -------------------------------------------------------------------------
  // HTTP
  // -------------------------------------------------------------------------

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Range, If-None-Match, X-Pocket-Device-Token");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type, Content-Disposition, Content-Encoding, X-Pocket-Raw-Size, ETag, X-Pocket-Cache");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://relay");
    } catch {
      sendError(res, 400, "bad_request", "invalid url");
      return;
    }
    const rawPathname = url.pathname;
    const path = rawPathname.replace(/\/+$/, "") || "/";

    // H5 Web Client at /app/ and /h5/: trailing slash ensures relative ./assets/ resolves cleanly under subpaths like /pocket/app/.
    if ((req.method === "GET" || req.method === "HEAD") && (rawPathname === "/app" || rawPathname === "/h5")) {
      const target = `${this.publicUrl(req)}/app/${url.search}`;
      res.writeHead(302, { Location: target, "Cache-Control": "no-store" }).end();
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && (rawPathname === "/app/" || rawPathname === "/h5/")) {
      const html = webPage();
      if (!html) {
        sendError(res, 503, "unsupported", "网页版资源尚未构建");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": WEB_APP_CSP,
      });
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }

    const webMatch = /^\/(?:app|h5)\/(.+)$/.exec(rawPathname);
    if ((req.method === "GET" || req.method === "HEAD") && webMatch) {
      const rel = webMatch[1] === "favicon.ico" ? "assets/brand/favicon.ico" : webMatch[1]!;
      const asset = webAsset(rel);
      if (asset) {
        res.writeHead(200, {
          "Content-Type": asset.type,
          "Content-Length": asset.body.length,
          "Cache-Control": asset.noCache
            ? "no-cache"
            : asset.immutable
              ? "public, max-age=31536000, immutable"
              : "public, max-age=3600",
          ...(rel === "sw.js" ? { "Service-Worker-Allowed": "./" } : {}),
          "X-Content-Type-Options": "nosniff",
        });
        res.end(req.method === "HEAD" ? undefined : asset.body);
        return;
      }
      if (!rel.includes(".")) {
        const html = webPage();
        if (html) {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": "noindex, nofollow",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy": WEB_APP_CSP,
          });
          res.end(req.method === "HEAD" ? undefined : html);
          return;
        }
      }
      sendError(res, 404, "not_found", "not found");
      return;
    }

    // QR landing pages: they echo the URL and never look the code or request up.
    const lm = /^\/(p|j)\/([^/]+)$/.exec(path);
    if (lm && (req.method === "GET" || req.method === "HEAD")) {
      const value = lm[2]!;
      const server = this.publicUrl(req);
      const code = lm[1] === "p" && isPairCode(value) ? parsePairInput(value)?.code : undefined;
      const landing = code ? pairLanding(server, code) : lm[1] === "j" && isJoinId(value) ? joinLanding(server, value) : null;
      sendPage(res, landing ? 200 : 404, landing ?? notFoundLanding(), req.method === "HEAD");
      return;
    }

    // Public allowlisted pure-white official avatar assets for the Tea Circle invite landing card.
    const teaAvatarMatch = /^\/tea\/avatar\/([a-z0-9-]+)(?:\.webp)?$/i.exec(path);
    if (teaAvatarMatch && (req.method === "GET" || req.method === "HEAD")) {
      const avatarBytes = readTeaAvatarAsset(teaAvatarMatch[1]!);
      if (!avatarBytes) {
        sendError(res, 404, "not_found", "not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": avatarBytes.length,
        "Cache-Control": "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : avatarBytes);
      return;
    }

    // Public clickable Tea House universal invite landing page (`GET /tea/invite/:token`).
    // Zero-knowledge invariant: `#k=...` remains strictly in the browser fragment and NEVER reaches the server.
    const teaInvitePageMatch = /^\/tea\/invite\/([^/]+)\/?$/.exec(path);
    if (teaInvitePageMatch && (req.method === "GET" || req.method === "HEAD")) {
      let token = "";
      try {
        token = decodeURIComponent(teaInvitePageMatch[1]!);
      } catch {
        token = "";
      }
      const server = this.publicUrl(req);
      let status = 200;
      let html: string;
      try {
        const preview = this.tea.previewInvite(token);
        html = renderTeaInviteLandingHtml(server, preview, rawPathname);
      } catch (err) {
        status = err instanceof TeaHttpError ? err.status : 404;
        const msg = err instanceof TeaHttpError ? err.message : "这条邀请链接已失效或不存在";
        html = renderTeaInviteErrorHtml(server, msg);
      }
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
      });
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }

    // Public / S2S Cross-Relay Zero-Knowledge Tea House Federation endpoints
    // (client-authenticated `/v1/tea/federation/local-info` and `/v1/tea/federation/config` stay under Bearer auth).
    if (
      path.startsWith("/v1/tea/federation/") &&
      path !== "/v1/tea/federation/local-info" &&
      path !== "/v1/tea/federation/config"
    ) {
      await this.handleTeaFederationS2S(req, res, path, url);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && path === "/admin") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'",
      });
      res.end(req.method === "HEAD" ? undefined : adminPage());
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && (path === "/favicon.ico" || path === "/admin/favicon.ico")) {
      const ico = adminAsset("brand/favicon.ico");
      if (!ico) {
        sendError(res, 404, "not_found", "not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": ico.type,
        "Content-Length": ico.body.length,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : ico.body);
      return;
    }

    const assetMatch = /^\/(?:admin\/)?admin-assets\/(.+)$/.exec(path);
    if ((req.method === "GET" || req.method === "HEAD") && assetMatch) {
      const asset = adminAsset(assetMatch[1]!);
      if (!asset) {
        sendError(res, 404, "not_found", "not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": asset.type,
        "Content-Length": asset.body.length,
        "Cache-Control": asset.immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : asset.body);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && (path === "/v1/releases/latest" || path === "/v1/updates/latest")) {
      await this.releases.handleLatest(req, res, VERSION);
      return;
    }

    if (path.startsWith(`${RELAY_PORTAL_STREAM_PREFIX}/`)) {
      await this.portalStreams.handleStreamRequest(req, res, path);
      return;
    }

    const releaseMatch = /^\/v1\/releases\/download\/([^/]+)\/([^/]+)$/.exec(path);
    if ((req.method === "GET" || req.method === "HEAD") && releaseMatch) {
      let tag = releaseMatch[1]!;
      let asset = releaseMatch[2]!;
      try {
        tag = decodeURIComponent(tag);
        asset = decodeURIComponent(asset);
      } catch {
        sendError(res, 400, "bad_request", "无效的下载地址");
        return;
      }
      const cdnUrl = this.official.mediaOffload.resolvePublicReleaseCdnUrl(tag, asset);
      if (cdnUrl) { res.writeHead(302, { Location: cdnUrl, "Cache-Control": "public, max-age=300" }).end(); return; }
      await this.releases.handleDownload(req, res, tag, asset);
      return;
    }

    if (req.method === "GET" && (path === "/v1/health" || path === "/")) {
      const stunUrls = this.relayStunUrls();
      sendJson(res, 200, {
        ok: true,
        name: "herdr-pocket-relay",
        version: VERSION,
        protocol: PROTOCOL_VERSION,
        devices: this.store.deviceCount(),
        online: this.onlineDeviceCount(),
        assistant: [...new Set(this.eff.targets.map((t) => t.provider))],
        voice: this.eff.live ? (this.eff.live.provider ?? "moss-live") : null,
        stun: this.stun.healthSummary(), ...(stunUrls.length > 0 ? { relayStunUrls: stunUrls } : {}),
      });
      return;
    }

    if (req.method === "GET" && path === "/v1/identity/hint") {
      const anchored = this.resolveAnchoredDevice(req);
      if (!anchored || anchored.kind !== "viewer") {
        sendJson(res, 200, { anchored: false });
        return;
      }
      sendJson(res, 200, {
        anchored: true,
        deviceId: anchored.id,
        deviceName: anchored.name,
        passkeyLinked: Boolean(anchored.passkeyLinked),
      });
      return;
    }

    if (req.method === "POST" && path === "/v1/identity/challenge") {
      const ip = this.clientIp(req);
      if (this.pairBlocked(ip) || this.challengeRateLimited(ip)) {
        sendError(res, 429, "forbidden", "尝试太多次，请稍后再试");
        return;
      }
      const issued = this.challenges.issue(this.rpIdOf(req));
      sendJson(res, 200, issued);
      return;
    }

    if (req.method === "POST" && path === "/v1/identity/reconfirm") {
      const ip = this.clientIp(req);
      if (this.pairBlocked(ip)) {
        sendError(res, 429, "forbidden", "验证尝试太多次，请稍后再试");
        return;
      }
      const body = await readJson(req);
      const challenge = str(body?.challenge, 128);
      if (!challenge) {
        sendError(res, 400, "bad_request", "缺少验证 challenge");
        return;
      }
      const ch = this.challenges.consume(challenge);
      if (!ch) {
        this.pairFailed(ip);
        sendError(res, 401, "unauthorized", "验证已过期或无效，请重试");
        return;
      }
      const platform = str(body?.platform, 32);
      const customName = str(body?.name, 64)?.trim();
      const passkey = body?.passkey as PasskeyAssertionPayload | undefined;
      if (passkey && typeof passkey === "object" && typeof passkey.id === "string") {
        const rec = this.store.findPasskeyAuthRecord(passkey.id);
        if (!rec || rec.device.kind !== "viewer") {
          this.pairFailed(ip);
          sendError(res, 401, "unauthorized", "当前中转服务未绑定该通行密钥");
          return;
        }
        const check = verifyPasskeyAssertion({
          challenge,
          rpId: ch.rpId,
          publicKeySpki: rec.publicKeySpki,
          prevSignCount: rec.signCount,
          assertion: passkey,
        });
        if (!check.ok) {
          this.pairFailed(ip);
          sendError(res, 401, "unauthorized", "通行密钥签名校验失败");
          return;
        }
        this.store.setPasskeySignCount(rec.device.id, check.nextSignCount);
        const caller = this.authenticate(req, url);
        if (caller && caller !== "admin" && caller.kind === "viewer" && caller.id !== rec.device.id) {
          this.removeDevice(caller.id, "merged-into-passkey");
        }
        const rotated = this.store.rotateDeviceToken(rec.device.id, {
          name: customName,
          platform,
        });
        if (!rotated) {
          sendError(res, 404, "not_found", "设备记录已移除");
          return;
        }
        this.events.record({
          kind: "pair",
          level: "info",
          msg: `viewer "${rotated.device.name}" (${rotated.device.id}) reconfirmed identity via passkey`,
          device: rotated.device.id,
          data: { platform: platform ?? rotated.device.platform, method: "passkey" },
        });
        this.setAnchorCookie(req, res, rotated.device.id);
        this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(rotated.device) });
        sendJson(res, 200, { device: this.decorate(rotated.device), token: rotated.token, tutorialStatus: this.getTutorialStatus(), lifecycle: this.config.lifecycle() } satisfies PairResponse);
        return;
      }

      const identityPubKey = str(body?.identityPubKey, 512);
      const signature = str(body?.signature, 512);
      if (!identityPubKey || !signature || !verifyReconfirmEcdsa(challenge, identityPubKey, signature)) {
        this.pairFailed(ip);
        sendError(res, 401, "unauthorized", "设备身份密钥校验失败，需要重新扫码连接");
        return;
      }
      const existing = this.store.findDeviceByIdentityPubKey(identityPubKey, "viewer");
      if (!existing) {
        sendError(res, 404, "not_found", "这台浏览器还没有在中转服务登记身份");
        return;
      }
      const rotated = this.store.rotateDeviceToken(existing.id, {
        name: customName,
        platform,
      });
      if (!rotated) {
        sendError(res, 404, "not_found", "设备记录已移除");
        return;
      }
      this.events.record({
        kind: "pair",
        level: "info",
        msg: `viewer "${rotated.device.name}" (${rotated.device.id}) reconfirmed identity via keypair`,
        device: rotated.device.id,
        data: { platform: platform ?? rotated.device.platform, method: "ecdsa" },
      });
      this.setAnchorCookie(req, res, rotated.device.id);
      this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(rotated.device) });
      sendJson(res, 200, { device: this.decorate(rotated.device), token: rotated.token, tutorialStatus: this.getTutorialStatus(), lifecycle: this.config.lifecycle() } satisfies PairResponse);
      return;
    }

    if (req.method === "POST" && path === "/v1/pair") {
      const ip = this.clientIp(req);
      if (this.pairBlocked(ip)) {
        sendError(res, 429, "forbidden", "配对尝试太多次，请 10 分钟后再试");
        return;
      }
      const body = await readJson(req);
      const code = str(body?.code, 32);
      const name = str(body?.name, 64)?.trim();
      const kind = body?.kind === "host" || body?.kind === "viewer" ? (body.kind as DeviceKind) : null;
      const platform = str(body?.platform, 32);
      const via = str(body?.via, 24)?.replace(/[^a-z0-9-]/gi, "");
      const verifiedId = verifyDeviceIdentityProof(body?.identity);
      if (!code || !name || !kind) {
        sendError(res, 400, "bad_request", "需要 code、name 和 kind（host 或 viewer）");
        return;
      }
      const row = this.store.consumePairCode(code, kind);
      if (typeof row === "string") {
        this.pairFailed(ip);
        this.events.record({ kind: "pair", level: "warn", msg: `pairing ${kind} "${name}" refused: ${row}${via ? ` (via ${via})` : ""}`, data: { kind, platform, via, reason: row } });
        if (row === "wrong_kind") {
          sendError(
            res,
            400,
            "bad_request",
            kind === "viewer"
              ? "这个配对码是给电脑用的。给手机配对请在“添加设备”里选手机，或在电脑上运行 herdr-pocket pair"
              : "这个配对码是给手机用的。给电脑配对请运行 herdr-pocket pair --kind host，或在 App 的“添加设备”里选电脑",
          );
        } else if (row === "expired") sendError(res, 401, "unauthorized", "配对码已过期，换一个新的");
        else sendError(res, 401, "unauthorized", "配对码不对，或者已经用过了");
        return;
      }
      const previous = this.authenticate(req, url);
      const existingMatch = this.findReusableDeviceForPair({
        kind,
        previous,
        verifiedId,
        anchored: this.resolveAnchoredDevice(req),
      });
      let created: { device: Device; token: string };
      if (existingMatch && existingMatch.mode === "reuse") {
        created = this.store.rotateDeviceToken(existingMatch.device.id, {
          platform,
          identityPubKey: verifiedId?.identityPubKey,
          identityFp: verifiedId?.fingerprintHash,
        })!;
      } else {
        if (previous && previous !== "admin" && previous.kind === kind) {
          this.removeDevice(previous.id, "re-paired");
        }
        created = this.store.createDevice({
          name: this.store.uniqueName(name),
          kind,
          platform,
          identityPubKey: verifiedId?.identityPubKey,
          identityFp: verifiedId?.fingerprintHash,
        });
      }
      const { device, token } = created;
      this.paired.set(device.id, { id: this.invitationId(row), expiresAt: row.expiresAt }); this.official.bindPairedDeviceForOAuthCode(row.createdBy, device, token);
      const maker = row.createdBy === "admin" ? "admin" : row.createdBy ? (this.store.getDevice(row.createdBy)?.name ?? row.createdBy) : "setup code";
      this.log(`paired ${kind} "${device.name}" (${device.id})`);
      this.events.record({
        kind: "pair",
        level: "info",
        msg: `${kind} "${device.name}" paired with a code from ${maker}${via ? ` via ${via}` : ""}${existingMatch?.mode === "reuse" ? ", reusing anchored identity" : previous && previous !== "admin" && previous.kind === kind ? ", replacing its old entry" : ""}`,
        device: device.id,
        data: { kind, platform, via, codeFrom: row.createdBy ?? "setup", reused: existingMatch?.mode === "reuse" ? device.id : undefined },
      });
      if (kind === "viewer") this.setAnchorCookie(req, res, device.id);
      this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(device) });
      const out: PairResponse = { device: this.decorate(device), token, tutorialStatus: this.getTutorialStatus(), lifecycle: this.config.lifecycle() };
      sendJson(res, 200, out);
      return;
    }

    if (req.method === "POST" && path === "/v1/join") {
      const ip = this.clientIp(req);
      this.sweepJoins();
      const mine = [...this.joins.values()].filter((j) => j.ip === ip && j.state === "pending").length;
      if (this.joins.size >= JOIN_MAX || mine >= JOIN_MAX_PER_IP) {
        sendError(res, 429, "forbidden", "等待确认的加入请求太多了，过几分钟再试");
        return;
      }
      const body = await readJson(req);
      const name = str(body?.name, 64)?.trim();
      const kind = body?.kind === "host" || body?.kind === "viewer" ? (body.kind as DeviceKind) : null;
      if (!name || !kind) {
        sendError(res, 400, "bad_request", "需要 name 和 kind（host 或 viewer）");
        return;
      }
      const previous = this.authenticate(req, url);
      const verifiedId = verifyDeviceIdentityProof(body?.identity);
      const anchored = kind === "viewer" ? this.resolveAnchoredDevice(req) : null;
      const join: Join = {
        req: { id: randomBytes(12).toString("base64url"), name, kind, platform: str(body?.platform, 32), expiresAt: Date.now() + JOIN_TTL_MS },
        secret: randomBytes(24).toString("base64url"),
        ip,
        replaces: previous && previous !== "admin" && previous.kind === kind ? previous.id : undefined,
        ...(verifiedId ? { identity: verifiedId } : {}),
        ...(anchored && anchored.kind === kind ? { anchorDeviceId: anchored.id } : {}),
        state: "pending",
      };
      this.joins.set(join.req.id, join);
      const out: JoinTicket = { ...join.req, secret: join.secret, link: joinLink(this.publicUrl(req), join.req.id) };
      sendJson(res, 200, out);
      return;
    }

    const jm = /^\/v1\/join\/([A-Za-z0-9_-]{8,32})(?:\/(claim|approve|deny))?$/.exec(path);
    if (jm && req.method === "POST" && jm[2] === "claim") {
      this.sweepJoins();
      const join = this.joins.get(jm[1]!);
      const secret = str((await readJson(req))?.secret, 64);
      if (!join || !secret || !safeEqual(secret, join.secret)) {
        sendError(res, 404, "not_found", "这个加入请求已经过期，重新发起一次");
        return;
      }
      let out: JoinClaim = { status: "pending" };
      if (join.state === "denied") out = { status: "denied" };
      else if (join.state === "approved" && join.granted) {
        out = { status: "approved", ...join.granted, tutorialStatus: this.getTutorialStatus(), lifecycle: this.config.lifecycle() };
        if (join.granted.device.kind === "viewer") this.setAnchorCookie(req, res, join.granted.device.id);
      }
      // Answered requests are handed over exactly once.
      if (join.state !== "pending") this.joins.delete(join.req.id);
      sendJson(res, 200, out);
      return;
    }

    if (req.method === "POST" && path === "/v1/auth/stream-ticket") {
      await handleStreamTicketRequest(req, res, { authenticateDeviceBearer: (r) => authenticateDeviceBearerOnly(r, (t) => this.store.deviceByToken(t)), readBody, tickets: this.streamTickets });
      return;
    }

    if (await this.official.handleHttp(req, res, path, url)) return;
    // Everything below needs a device token (or the admin token where noted).
    const auth = this.authenticate(req, url);

    if (req.method === "POST" && path === "/v1/identity/passkey/options") {
      if (!auth || auth === "admin" || auth.kind !== "viewer") {
        sendError(res, 401, "unauthorized", "需要浏览器/手机端设备令牌");
        return;
      }
      const issued = this.challenges.issue(this.rpIdOf(req));
      sendJson(res, 200, {
        challenge: issued.challenge,
        expiresAt: issued.expiresAt,
        rp: { id: issued.rpId, name: "Atmamis" },
        user: { id: auth.id, name: auth.name, displayName: auth.name },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: {
          residentKey: "preferred",
          requireResidentKey: false,
          userVerification: "preferred",
        },
      });
      return;
    }

    if (req.method === "POST" && path === "/v1/identity/passkey/register") {
      if (!auth || auth === "admin" || auth.kind !== "viewer") {
        sendError(res, 401, "unauthorized", "需要浏览器/手机端设备令牌");
        return;
      }
      const body = await readJson(req);
      const challenge = str(body?.challenge, 128);
      const credId = str(body?.credId, 512);
      const publicKeySpki = str(body?.publicKeySpki, 512);
      const clientDataJSON = str(body?.clientDataJSON, 2048);
      if (!challenge || !credId || !publicKeySpki || !clientDataJSON) {
        sendError(res, 400, "bad_request", "缺少通行密钥注册参数");
        return;
      }
      const ch = this.challenges.consume(challenge);
      if (!ch) {
        sendError(res, 401, "unauthorized", "注册超时或 challenge 无效，请重试");
        return;
      }
      const verified = verifyPasskeyRegistration({ challenge, rpId: ch.rpId, credId, publicKeySpki, clientDataJSON });
      if (!verified) {
        sendError(res, 400, "bad_request", "通行密钥公钥或来源验证失败");
        return;
      }
      const updated = this.store.setDevicePasskey(auth.id, verified.credId, verified.publicKeySpki);
      if (!updated) {
        sendError(res, 404, "not_found", "设备记录不存在");
        return;
      }
      this.events.record({
        kind: "pair",
        level: "info",
        msg: `viewer "${updated.name}" (${updated.id}) linked a hardware passkey`,
        device: updated.id,
      });
      this.setAnchorCookie(req, res, updated.id);
      this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(updated) });
      sendJson(res, 200, { device: this.decorate(updated) });
      return;
    }

    if (jm && (req.method === "GET" ? !jm[2] : jm[2] === "approve" || jm[2] === "deny")) {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要设备令牌");
        return;
      }
      this.sweepJoins();
      const join = this.joins.get(jm[1]!);
      if (!join || join.state !== "pending") {
        sendError(res, 404, "not_found", "这个加入请求已经过期或处理过了，让对方重新显示二维码");
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, join.req);
        return;
      }
      const by = auth === "admin" ? "admin" : auth.id;
      if (jm[2] === "deny") {
        join.state = "denied";
        this.log(`join denied "${join.req.name}" by ${by}`);
        sendJson(res, 200, { ok: true });
        return;
      }
      let grantedPair: { device: Device; token: string } | null = null;
      if (!join.replaces) {
        const match = this.findReusableDeviceForPair({
          kind: join.req.kind,
          previous: null,
          verifiedId: join.identity ?? null,
          anchored: join.anchorDeviceId ? this.store.getDevice(join.anchorDeviceId) : null,
        });
        if (match?.mode === "reuse") {
          grantedPair = this.store.rotateDeviceToken(match.device.id, {
            platform: join.req.platform,
            identityPubKey: join.identity?.identityPubKey,
            identityFp: join.identity?.fingerprintHash,
          });
        }
      }
      if (!grantedPair) {
        if (join.replaces) this.removeDevice(join.replaces, "re-paired");
        grantedPair = this.store.createDevice({
          name: this.store.uniqueName(join.req.name),
          kind: join.req.kind,
          platform: join.req.platform,
          identityPubKey: join.identity?.identityPubKey,
          identityFp: join.identity?.fingerprintHash,
        });
      }
      const { device, token } = grantedPair;
      join.state = "approved";
      join.granted = { device: this.decorate(device), token };
      this.log(`joined ${device.kind} "${device.name}" (${device.id}), approved by ${by}`);
      this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(device) });
      sendJson(res, 200, { device: this.decorate(device) });
      return;
    }

    if (req.method === "POST" && path === "/v1/pair/codes") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要设备令牌或管理员令牌");
        return;
      }
      const body = (await readJson(req)) ?? {};
      const kind = body.kind === "host" || body.kind === "viewer" ? (body.kind as DeviceKind) : undefined;
      const ttlSec = typeof body.ttlSec === "number" ? body.ttlSec : undefined;
      const row = this.store.createPairCode({ kind, ttlSec, createdBy: auth === "admin" ? "admin" : auth.id });
      this.events.record({
        kind: "pair",
        level: "info",
        msg: `pair code for ${kind ?? "any device"} made by ${auth === "admin" ? "admin" : `${auth.kind} "${auth.name}"`}, valid ${Math.round((row.expiresAt - Date.now()) / 1000)} s`,
        ...(auth === "admin" ? {} : { device: auth.id }),
        data: { kind: kind ?? "any", ttlSec: Math.round((row.expiresAt - Date.now()) / 1000) },
      });
      const link = pairLink(this.publicUrl(req), row.code);
      const qrSvg = await QRCode.toString(link, { type: "svg", margin: 1 }).catch(() => undefined);
      const out: PairCode & { qrSvg?: string } = { invitationId: this.invitationId(row), code: row.code, expiresAt: row.expiresAt, link, ...(qrSvg ? { qrSvg } : {}) };
      sendJson(res, 200, out);
      return;
    }

    if (req.method === "GET" && path === "/v1/devices") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要设备令牌");
        return;
      }
      sendJson(res, 200, { devices: this.devices(auth) });
      return;
    }

    const m = /^\/v1\/devices\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (m && req.method === "DELETE") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要设备令牌");
        return;
      }
      const id = m[1]!;
      if (!this.tenantGuard.canAccessDevice(auth, id) || !this.removeDevice(id, `revoked by ${auth === "admin" ? "admin" : auth.id}`)) {
        sendError(res, 404, "not_found", "没有这个设备");
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === "/v1/logs") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要设备令牌或管理员令牌");
        return;
      }
      if (req.method === "POST") {
        if (auth === "admin") {
          sendError(res, 400, "bad_request", "日志要由设备自己上传");
          return;
        }
        const body = await readJson(req, MAX_LOG_BODY);
        if (!body || !Array.isArray(body.entries)) {
          sendError(res, 400, "bad_request", "需要 entries 数组（太大也会被拒，每批最多 200 条）");
          return;
        }
        try {
          sendJson(res, 200, {
            stored: this.events.ingest(auth, body.entries, {
              userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
              appVersionHeader: typeof req.headers["x-pocket-app-version"] === "string" ? req.headers["x-pocket-app-version"] : undefined,
            }),
          });
        } catch {
          sendError(res, 503, "internal", "日志写入失败，请稍后重试");
        }
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { entries: this.events.query(this.logQuery(url.searchParams)) });
        return;
      }
    }

    if (path === RELAY_PORTAL_STREAM_SESSION_PATH) {
      await this.portalStreams.handleCreateSession(req, res, auth);
      return;
    }

    if (path === "/v1/transcribe" && (req.method === "GET" || req.method === "POST")) {
      // Dictation is for the person's own apps (phones, the desktop app), like the assistant.
      if (!auth || auth === "admin" || auth.kind !== "viewer") {
        sendError(res, 401, "unauthorized", "需要手机或桌面应用的设备令牌");
        return;
      }
      const target = resolveTranscribe(this.opts.transcribe ?? {}, this.eff.targets, this.eff.live);
      if (req.method === "GET") sendJson(res, 200, transcribeInfo(target));
      else await this.handleTranscribe(req, res, url, auth, target);
      return;
    }

    if (req.method === "GET" && path === "/v1/admin/overview") {
      if (auth !== "admin") {
        sendError(res, 401, "unauthorized", "需要管理员令牌");
        return;
      }
      sendJson(res, 200, this.overview());
      return;
    }

    if (path === "/v1/tutorial") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要有效的设备令牌");
        return;
      }
      if (req.method === "GET") {
        const saved = this.store.getSetting<{ status?: number; updatedAt?: number }>("tutorial");
        sendJson(res, 200, {
          status: this.getTutorialStatus(),
          ...(typeof saved?.updatedAt === "number" ? { updatedAt: saved.updatedAt } : {}),
        });
        return;
      }
      if (req.method === "PUT" || req.method === "POST") {
        const body = (await readJson(req)) ?? {};
        const raw = body.status;
        if (raw !== 0 && raw !== 1 && raw !== 2) {
          sendError(res, 400, "bad_request", "status 必须是 0、1 或 2");
          return;
        }
        const cur = this.getTutorialStatus();
        const reset = body.reset === true;
        const next = (reset ? raw : Math.max(cur, raw)) as TutorialStatus;
        const updatedAt = Date.now();
        this.store.putSetting("tutorial", { status: next, updatedAt });
        if (next !== cur) {
          this.toViewers({ type: "tutorial_state", status: next });
        }
        sendJson(res, 200, { status: next, updatedAt });
        return;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return;
    }

    if (path === "/v1/ui-state") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要有效的设备令牌");
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { uiState: this.getUiState() });
        return;
      }
      if (req.method === "PATCH" || req.method === "PUT") {
        const UI_STATE_PATCH_MAX_BYTES = 64 * 1024;
        const body = await readJson(req, UI_STATE_PATCH_MAX_BYTES);
        if (!body) {
          sendError(res, 400, "bad_request", "无效的 UI 状态补丁");
          return;
        }
        const sourceDeviceId = auth === "admin" ? "admin" : auth.id;
        const uiState = this.patchUiState(body, sourceDeviceId);
        sendJson(res, 200, { uiState });
        return;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return;
    }

    if (path === "/v1/lifecycle") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要有效的设备令牌");
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { lifecycle: this.config.lifecycle() });
        return;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return;
    }

    if (path === "/v1/lifecycle/onboarding") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要有效的设备令牌");
        return;
      }
      if (req.method === "PATCH" || req.method === "PUT" || req.method === "POST") {
        const body = (await readJson(req, 16 * 1024)) ?? {};
        const by = auth === "admin" ? "admin" : auth.name;
        try {
          const lifecycle = this.config.patchOnboarding(body, by);
          this.eff = this.config.effective();
          this.toViewers({ type: "lifecycle_state", lifecycle });
          sendJson(res, 200, { lifecycle });
        } catch (e) {
          if (e instanceof ConfigError) sendError(res, e.status, e.code, e.message);
          else throw e;
        }
        return;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return;
    }

    const annMatch = /^\/v1\/lifecycle\/announcements\/([^/]+)$/.exec(path);
    if (annMatch) {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要有效的设备令牌");
        return;
      }
      if (req.method === "PUT") {
        let annId = "";
        try {
          annId = decodeURIComponent(annMatch[1]!);
        } catch {
          sendError(res, 400, "bad_request", "无效的公告标识");
          return;
        }
        const body = (await readJson(req, 16 * 1024)) ?? {};
        const by = auth === "admin" ? "admin" : auth.name;
        try {
          const lifecycle = this.config.recordAnnouncement(annId, body, by);
          this.toViewers({ type: "lifecycle_state", lifecycle });
          sendJson(res, 200, { lifecycle });
        } catch (e) {
          if (e instanceof ConfigError) sendError(res, e.status, e.code, e.message);
          else throw e;
        }
        return;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return;
    }

    if (path === "/v1/tea" || path.startsWith("/v1/tea/")) {
      await this.handleTea(req, res, path, url, auth);
      return;
    }

    if (path === "/v1/voiceprint") {
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要有效的设备令牌");
        return;
      }
      if (req.method === "GET") {
        const saved = this.store.getSetting<Record<string, unknown> | null>("voiceprint") ?? null;
        sendJson(res, 200, {
          voiceprint: saved?.voiceprint ?? null,
          ...(typeof saved?.sampleBase64 === "string" ? { sampleBase64: saved.sampleBase64 } : {}),
          ...(typeof saved?.updatedAt === "number" ? { updatedAt: saved.updatedAt } : {}),
        });
        return;
      }
      if (req.method === "PUT") {
        const buf = await readBody(req, 512 * 1024);
        if (!buf) {
          sendError(res, 413, "bad_request", "声纹数据超出大小限制");
          return;
        }
        let body: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(buf.toString("utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
        } catch {
          body = null;
        }
        const vp = body?.voiceprint as Record<string, unknown> | undefined;
        if (!vp || !Array.isArray(vp.embedding) || vp.embedding.length < 64) {
          sendError(res, 400, "bad_request", "声纹特征格式无效");
          return;
        }
        this.store.putSetting("voiceprint", {
          voiceprint: vp,
          ...(typeof body?.sampleBase64 === "string" ? { sampleBase64: body.sampleBase64 } : {}),
          updatedAt: Date.now(),
        });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "DELETE") {
        this.store.putSetting("voiceprint", null);
        sendJson(res, 200, { ok: true });
        return;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return;
    }

    if (path === HOST_TASKS_PATH) {
      // Narrow host-callable task API: strictly scoped to WorkspaceTask rows (writes forced to source="hrp").
      // Never exposes assistant chat, memory, prompts, API keys, or source rows; /v1/assistant/* stays viewer-only.
      if (!auth) {
        sendError(res, 401, "unauthorized", "需要有效的设备令牌");
        return;
      }
      try {
        if (req.method === "GET") {
          const filter = parseHostTaskListQuery(url.searchParams, Date.now());
          const allTasks = this.workspace.listTasks().map((entry) => entry.task);
          sendJson(res, 200, filterAndSortHostTasks(allTasks, filter));
          return;
        }
        if (req.method === "POST") {
          const body = await readJson(req, WORKSPACE_LIMITS.bytes);
          if (!body) throw new ConfigError(400, "bad_request", "请求无效或记录过大");
          // Re-verify caller token after reading the body.
          const current = this.authenticate(req, url);
          if (!current) throw new ConfigError(401, "unauthorized", "设备权限已失效");
          const callerId = current === "admin" ? "admin" : current.id;
          const callerLabel = current === "admin" ? "admin" : `${current.kind} "${current.name}"`;
          const { isBatch, dryRun, tasks, createdCount, updatedCount, todayKey, timeZone: relayTz } = buildHostTasksFromBody(body, {
            now: Date.now(),
            deviceId: callerId,
            existingTask: (id) => this.workspace.getTask(id)?.task ?? null,
          });
          if (dryRun) {
            const preview: HostTasksWriteResponse = {
              ok: true,
              dryRun: true,
              count: tasks.length,
              createdCount,
              updatedCount,
              version: 0,
              todayKey,
              timeZone: relayTz,
              ...(!isBatch && tasks[0] ? { task: tasks[0] } : {}),
              tasks,
            };
            sendJson(res, 200, preview);
            return;
          }
          const reopenedHostTasks: Array<{ id: string; prev: WorkspaceTask }> = [];
          for (const nextTask of tasks) {
            const prevTask = this.workspace.getTask(nextTask.id)?.task ?? null;
            if (prevTask?.status === "done" && nextTask.status !== "done") {
              reopenedHostTasks.push({ id: nextTask.id, prev: prevTask });
            }
          }
          const batchTag = randomBytes(6).toString("hex");
          const rows = this.workspace.upsertTasks(tasks, { mutationPrefix: `hrp-${callerId}-${batchTag}` });
          for (const reopened of reopenedHostTasks) {
            this.assistant.notifyTaskReopened(reopened.id, reopened.prev);
          }
          const lastVersion = rows.length > 0 ? rows[rows.length - 1]!.version : 0;
          if (lastVersion > 0) {
            this.toViewers({ type: "assistant_workspace", version: lastVersion });
          }
          this.events.record({
            kind: "task",
            level: "info",
            ...(current === "admin" ? {} : { device: current.id }),
            msg: `${callerLabel} upserted ${tasks.length} hrp task(s) (${createdCount} created, ${updatedCount} updated)`,
          });
          const out: HostTasksWriteResponse = {
            ok: true,
            count: tasks.length,
            createdCount,
            updatedCount,
            version: lastVersion,
            todayKey,
            timeZone: relayTz,
            ...(!isBatch && tasks[0] ? { task: tasks[0] } : {}),
            tasks,
          };
          sendJson(res, 200, out);
          return;
        }
        sendError(res, 405, "bad_request", "method not allowed");
      } catch (error) {
        if (error instanceof ConfigError) sendError(res, error.status, error.code, error.message);
        else throw error;
      }
      return;
    }

    if (await handleWorkspaceMigrationHttp({ req, res, path, url, auth, authenticate: () => this.authenticate(req, url), isMultiTenant: this.tenantGuard.isEnforced(), sourceServer: this.publicUrl(req), memoryMesh: this.memoryMesh, memoStore: this.memoStore, workspace: this.workspace, config: this.config, assistant: this.assistant, reconfigure: (by, reason) => this.reconfigure("config", by, reason), broadcastMemoryRevision: (revision, by) => this.toViewers({ type: "assistant_memories", revision, by }), broadcastWorkspaceVersion: (version) => this.toViewers({ type: "assistant_workspace", version }), readJson, sendJson, sendError })) return;
    if (path === "/v1/assistant" || path.startsWith("/v1/assistant/")) {
      // Short-lived HMAC-signed ticket access for native Mobile `<video>`/`<audio>` playback without
      // putting viewer Bearer tokens in URLs. Every other `/v1/assistant/*` path requires Bearer auth.
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        path.startsWith(`${ASSISTANT_MEDIA_PREFIX}/`) &&
        url.searchParams.has("t")
      ) {
        const rawSuffix = path.slice(`${ASSISTANT_MEDIA_PREFIX}/`.length);
        if (rawSuffix.includes("/")) {
          sendError(res, 404, "not_found", "not found");
          return;
        }
        let assetId = "";
        try {
          assetId = decodeURIComponent(rawSuffix);
        } catch {
          sendError(res, 400, "bad_request", "无效的媒体资产标识");
          return;
        }
        if (!ASSISTANT_MEDIA_ASSET_ID_RE.test(assetId)) {
          sendError(res, 400, "bad_request", "无效的媒体资产标识");
          return;
        }
        const ticket = url.searchParams.get("t") ?? "";
        if (!this.verifyMediaTicket(assetId, ticket)) {
          sendError(res, 401, "unauthorized", "媒体访问票据无效或已过期");
          return;
        }
        const found = this.assistantMediaStore.readForDownload(assetId);
        if (!found) {
          sendError(res, 404, "not_found", "媒体资产不存在或已失效");
          return;
        }
        this.serveAssistantMediaBytes(req, res, found, true);
        return;
      }
      if (await handleSocialPhonePublicAvatarRoute({ req, res, path, service: this.socialPhone, sendError })) return;
      if (await handleInboundWebhookHttp(req, res, path, this.assistant.fiveLayer.eventHooks, readBody)) return;
      if (path === "/v1/assistant/governance" || path.startsWith("/v1/assistant/governance/")) {
        const { handleGovernanceRoutes } = await import("./assistant/governanceRoutes.ts");
        if (await handleGovernanceRoutes({ req, res, path, auth, httpServer: this.http, dbPath: this.opts.dbPath, storeKey: this.store, readJson, sendJson, sendError })) return;
      }
      // The assistant belongs to the person: phones (and the admin), not computers.
      if (!auth || (auth !== "admin" && auth.kind !== "viewer")) {
        sendError(res, 401, "unauthorized", "需要手机的设备令牌");
        return;
      }
      if (await handleWebhookAdminHttp(req, res, path, this.assistant.fiveLayer.eventHooks, readJson)) return;
      if (path === WORKSPACE_PATH) {
        try {
          if (req.method === "GET") {
            sendJson(res, 200, this.workspace.page(Number(url.searchParams.get("after") ?? 0)));
          } else if (req.method === "POST") {
            const body = await readJson(req, WORKSPACE_LIMITS.bytes);
            if (!body) throw new ConfigError(400, "bad_request", "请求无效或记录过大");
            // Recheck the viewer after waiting for a potentially slow upload.
            const current = this.authenticate(req, url);
            if (!current || (current !== "admin" && current.kind !== "viewer")) throw new ConfigError(401, "unauthorized", "设备权限已失效");
            const prevTask =
              body && typeof body === "object" && (body as { kind?: unknown; id?: unknown }).kind === "task" &&
              typeof (body as { id?: unknown }).id === "string"
                ? this.workspace.getTask((body as { id: string }).id)?.task ?? null
                : null;
            let writeInput: unknown = body;
            if (
              prevTask?.status === "done" &&
              body &&
              typeof body === "object" &&
              !Array.isArray(body) &&
              (body as { kind?: unknown }).kind === "task"
            ) {
              const rawVal = (body as { value?: unknown }).value;
              if (
                rawVal &&
                typeof rawVal === "object" &&
                !Array.isArray(rawVal) &&
                (rawVal as { status?: unknown }).status !== "done"
              ) {
                const rawTrace = (rawVal as { trace?: unknown }).trace;
                if (rawTrace && typeof rawTrace === "object" && !Array.isArray(rawTrace) && "completionReceipt" in rawTrace) {
                  const { completionReceipt: _stale, ...cleanTrace } = rawTrace as Record<string, unknown>;
                  writeInput = {
                    ...(body as Record<string, unknown>),
                    value: {
                      ...(rawVal as Record<string, unknown>),
                      trace: cleanTrace,
                    },
                  };
                }
              }
            }
            const { receipt, changed } = this.workspace.write(writeInput);
            sendJson(res, 200, receipt);
            if (changed && receipt.saved) {
              this.ownerActivity.record({
                surface: inferPocketSurfaceFromDevice(auth),
                kind: "task_action",
                label: receipt.row.kind === "task" ? "更新日程与任务" : "更新工作区记录",
                deviceId: auth === "admin" ? "admin" : auth.id,
                deviceName: auth === "admin" ? "admin" : auth.name,
              });
              if (
                prevTask?.status === "done" &&
                receipt.row.kind === "task" &&
                receipt.row.value &&
                receipt.row.value.status !== "done"
              ) {
                this.assistant.notifyTaskReopened(receipt.row.id, prevTask);
              }
              this.toViewers({ type: "assistant_workspace", version: receipt.row.version });
            }
          } else sendError(res, 405, "bad_request", "method not allowed");
        } catch (error) {
          if (error instanceof ConfigError) sendError(res, error.status, error.code, error.message);
          else throw error;
        }
        return;
      }
      await this.handleAssistant(req, res, path, auth);
      return;
    }

    sendError(res, 404, "not_found", "not found");
  }

  /** Settings -> 模型 / 语音 / 提示词 on any phone. Keys go in, never out. */
  private async handleConfig(req: IncomingMessage, res: ServerResponse, path: string, by: string): Promise<void> {
    try {
      if (path === "/v1/assistant/config" && req.method === "GET") {
        sendJson(res, 200, this.enrichedConfigView());
        return;
      }
      if (path === "/v1/assistant/config" && req.method === "POST") {
        const change = (await readJson(req)) as unknown as AssistantConfigChange | null;
        if (!change || typeof change !== "object") throw new ConfigError(400, "bad_request", "要改什么没写");
        const said = this.config.apply(change, by);
        this.reconfigure("config", by, said);
        sendJson(res, 200, this.enrichedConfigView());
        return;
      }
      if (path === "/v1/assistant/config/test" && req.method === "POST") {
        const body = (await readJson(req)) as { provider?: unknown; model?: unknown } | undefined;
        const model = typeof body?.model === "string" ? body.model : "";
        if (!model.trim()) throw new ConfigError(400, "bad_request", "要测哪个模型没写");
        const target = this.config.targetFor(body?.provider as string, model);
        const r = await testModel(target);
        this.events.record({ kind: "config", level: r.ok ? "info" : "warn", msg: `${by}: tested ${target.provider}:${target.model}: ${r.ok ? `first word ${r.firstMs}ms, all ${r.totalMs}ms` : r.error}` });
        sendJson(res, 200, r);
        return;
      }
      if (path === "/v1/assistant/config/models" && (req.method === "GET" || req.method === "POST")) {
        let provider: unknown = new URL(req.url ?? "/", "http://relay").searchParams.get("provider") ?? "";
        if (req.method === "POST") {
          const body = (await readJson(req)) as { provider?: unknown } | undefined;
          provider = body?.provider ?? "";
        }
        try {
          sendJson(res, 200, { models: await listModels(this.config.targetFor(provider as string, "")) });
        } catch (e) {
          if (e instanceof ConfigError) throw e;
          sendError(res, 502, "unsupported", `服务商没给模型列表：${(e as Error).message.slice(0, 160)}`);
        }
        return;
      }
      if (path === "/v1/assistant/config/voices" && req.method === "GET") {
        const raw = new URL(req.url ?? "/", "http://relay").searchParams.get("provider");
        const activeProvider = this.eff.live?.provider ?? "openai-realtime";
        const provider: VoiceProviderId =
          raw === "moss-live" || raw === "openai-realtime" ? raw : activeProvider === "moss-live" ? "moss-live" : "openai-realtime";
        sendJson(res, 200, voiceCatalogFor(provider));
        return;
      }
      if (path === "/v1/assistant/prompts" && req.method === "GET") {
        sendJson(res, 200, { prompts: promptViews() });
        return;
      }
      const pm = /^\/v1\/assistant\/prompts\/([a-z_]{1,20})$/.exec(path);
      if (pm && req.method === "POST") {
        const id = pm[1];
        if (!isPromptId(id)) throw new ConfigError(404, "not_found", "没有这条提示词");
        const body = (await readJson(req)) as { text?: unknown; reset?: unknown } | undefined;
        if (body?.reset === true) this.config.setPrompt(id, null, by);
        else if (typeof body?.text === "string") this.config.setPrompt(id, body.text, by);
        else throw new ConfigError(400, "bad_request", "要么给 text，要么 reset: true");
        this.reconfigure("prompts", by, `prompt ${id} ${body?.reset === true ? "back to default" : "edited"}`);
        sendJson(res, 200, promptView(id));
        return;
      }
      sendError(res, 404, "not_found", "not found");
    } catch (e) {
      if (e instanceof ConfigError) sendError(res, e.status, e.code, e.message);
      else throw e;
    }
  }

  /** Viewer-only Cloud SQLite Associative Memory Mesh API (`/v1/assistant/memories*`). */
  private async handleAssistantMemories(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    auth: Device | "admin",
  ): Promise<void> {
    const url = new URL(req.url ?? path, "http://relay");
    const by = auth === "admin" ? "admin" : auth.name;
    const decodePathId = (raw: string): string => {
      try {
        return decodeURIComponent(raw).trim();
      } catch {
        throw new ConfigError(400, "bad_request", "无效的 ID 编码");
      }
    };
    const recheckViewer = (): void => {
      const current = this.authenticate(req, url);
      if (!current || (current !== "admin" && current.kind !== "viewer")) {
        throw new ConfigError(401, "unauthorized", "设备权限已失效");
      }
    };
    try {
      if (path === "/v1/assistant/memories" && req.method === "GET") {
        const sp = url.searchParams;
        const rawLimit = sp.get("limit");
        const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
        const rawPinned = sp.get("pinned");
        const pinned = rawPinned === "true" || rawPinned === "1" ? true : rawPinned === "false" || rawPinned === "0" ? false : undefined;
        const listed = this.memoryMesh.list({
          q: sp.get("q") ?? undefined,
          tier: (sp.get("tier") as AssistantMemoryTier | null) ?? undefined,
          category: sp.get("category") ?? undefined,
          kind: (sp.get("kind") as AssistantMemoryTemporalKind | null) ?? undefined,
          validity: (sp.get("validity") as AssistantMemoryValidity | null) ?? undefined,
          sourceKind: (sp.get("sourceKind") as AssistantMemorySourceKind | null) ?? undefined,
          agentKey: sp.get("agentKey") ?? undefined,
          taskId: sp.get("taskId") ?? undefined,
          spaceName: sp.get("spaceName") ?? undefined,
          hitBucket: (sp.get("hitBucket") as "high_hit" | "needs_verification" | "never_recalled" | "unhit" | null) ?? undefined,
          sort: (sp.get("sort") as "default" | "hit_rate_desc" | "useful_desc" | "recall_desc" | "updated_desc" | null) ?? undefined,
          ...(pinned !== undefined ? { pinned } : {}),
          ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0 ? { limit: parsedLimit } : {}),
        });
        sendJson(res, 200, listed);
        return;
      }

      if (path === "/v1/assistant/memories/stats" && req.method === "GET") {
        sendJson(res, 200, { stats: this.memoryMesh.stats() });
        return;
      }

      if (path === "/v1/assistant/memories/prune-stale" && req.method === "POST") {
        const body = (await readJson(req, 8 * 1024)) ?? {};
        recheckViewer();
        const maxAgeHours =
          typeof body.maxAgeHours === "number" && Number.isFinite(body.maxAgeHours) && body.maxAgeHours >= 0
            ? body.maxAgeHours
            : undefined;
        const result = this.memoryMesh.pruneStaleTransientNodes(
          maxAgeHours !== undefined ? { maxAgeMs: maxAgeHours * 3_600_000 } : {},
        );
        if (result.archived > 0) {
          this.toViewers({ type: "assistant_memories", revision: result.stats.revision, by });
        }
        sendJson(res, 200, result);
        return;
      }

      if (path === "/v1/assistant/memories/consolidate" && req.method === "POST") {
        const body = (await readJson(req, 8 * 1024)) ?? {};
        recheckViewer();
        const maxAgeHours =
          typeof body.maxAgeHours === "number" && Number.isFinite(body.maxAgeHours) && body.maxAgeHours >= 0
            ? body.maxAgeHours
            : undefined;
        const result = this.memoryMesh.consolidate(
          maxAgeHours !== undefined ? { maxAgeMs: maxAgeHours * 3_600_000 } : {},
        );
        if (result.archived > 0 || result.merged > 0 || result.prunedEdges > 0 || result.promoted > 0) {
          this.toViewers({ type: "assistant_memories", revision: result.stats.revision, by });
        }
        sendJson(res, 200, result);
        return;
      }

      if (path === "/v1/assistant/memories/reset" && req.method === "POST") {
        const body = (await readJson(req, 64 * 1024)) ?? {};
        recheckViewer();
        const keepOwnerPinned = body.keepOwnerPinned === true;
        const seed = Array.isArray(body.seed) ? (body.seed as AssistantMemoryCreateInput[]) : undefined;
        const result = this.memoryMesh.reset({ keepOwnerPinned, seed });
        this.toViewers({ type: "assistant_memories", revision: result.stats.revision, by });
        sendJson(res, 200, result);
        return;
      }

      if (path === "/v1/assistant/memories/search" && req.method === "POST") {
        const body = (await readJson(req)) ?? {};
        recheckViewer();
        const query = typeof body.query === "string" ? body.query : "";
        const limit = typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
        const result = this.memoryMesh.search(query, {
          limit,
          includeDormant: body.includeDormant === true,
          includeDisputed: body.includeDisputed !== false,
          recordRecall: body.recordRecall === true,
        });
        sendJson(res, 200, result);
        return;
      }

      if (path === "/v1/assistant/memories/edges" && req.method === "POST") {
        const body = (await readJson(req)) as unknown as AssistantMemoryEdgeInput | null;
        recheckViewer();
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new ConfigError(400, "bad_request", "请求体需要是有效的关联对象");
        }
        const out = this.memoryMesh.createEdge(body, { defaultOrigin: "owner" });
        this.toViewers({ type: "assistant_memories", revision: out.stats.revision, by });
        sendJson(res, 200, out);
        return;
      }

      const edgeMatch = /^\/v1\/assistant\/memories\/edges\/([^/]+)$/.exec(path);
      if (edgeMatch) {
        if (req.method !== "DELETE") {
          sendError(res, 405, "bad_request", "method not allowed");
          return;
        }
        const edgeId = decodePathId(edgeMatch[1]!);
        const out = this.memoryMesh.deleteEdge(edgeId);
        this.toViewers({ type: "assistant_memories", revision: out.stats.revision, by });
        sendJson(res, 200, out);
        return;
      }

      if (path === "/v1/assistant/memories" && req.method === "POST") {
        const body = (await readJson(req)) as unknown as AssistantMemoryCreateInput | null;
        recheckViewer();
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new ConfigError(400, "bad_request", "请求体需要是有效的记忆对象");
        }
        const { node, edges, stats } = this.memoryMesh.create(body, { defaultAuthority: "owner", explicitRemember: true });
        this.toViewers({ type: "assistant_memories", revision: stats.revision, by });
        sendJson(res, 200, { node, edges, stats });
        return;
      }
      const memMatch = /^\/v1\/assistant\/memories\/([^/]+)$/.exec(path);
      if (memMatch) {
        const memId = decodePathId(memMatch[1]!);
        if (req.method === "PATCH") {
          const body = (await readJson(req)) as unknown as AssistantMemoryPatchInput | null;
          recheckViewer();
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            throw new ConfigError(400, "bad_request", "请求体需要是有效的更新对象");
          }
          const out = this.memoryMesh.update(memId, body, { explicitRemember: !!body.fact });
          this.toViewers({ type: "assistant_memories", revision: out.stats.revision, by });
          sendJson(res, 200, out);
          return;
        }
        if (req.method === "DELETE") {
          const out = forgetViewerMemory(this.memoryMesh,this.assistant.fiveLayer.structuredMemory,memId,Date.now());
          this.toViewers({ type: "assistant_memories", revision: out.stats.revision, by });
          sendJson(res, 200, out);
          return;
        }
        sendError(res, 405, "bad_request", "method not allowed");
        return;
      }

      sendError(res, 404, "not_found", "not found");
    } catch (e) {
      if (e instanceof ConfigError) sendError(res, e.status, e.code, e.message);
      else throw e;
    }
  }

  private async handleAssistant(req: IncomingMessage, res: ServerResponse, path: string, auth: Device | "admin"): Promise<void> {
    const authenticate = () => this.authenticate(req, new URL(req.url ?? path, "http://relay"));
    const authorized = () => sameViewer(auth, authenticate());
    const recheckViewer = () => { if (!authorized()) throw new ConfigError(401, "unauthorized", "设备权限已失效"); };
    const setup = {
      config: this.config, store: this.store, assistant: this.assistant, runtime: this.assistantPluginRuntime, catalogService: this.pluginModelCatalog,
      onRejected: (info: { reason: string; unknownKeys?: string[] }) => this.events.record({ kind: "assistant.auth", level: "warn", msg: `direct chat auth rejected: ${info.reason}`, data: { reason: info.reason, ...(info.unknownKeys?.length ? { unknownKeys: info.unknownKeys } : {}) } }),
    };
    if (req.method === "GET" && path === "/v1/assistant") { sendConditionalJson(req, res, 200, this.assistant.state()); return; }
    if (req.method === "POST" && path === "/v1/assistant/messages") {
      await handleAssistantMessagesHttp({
        req, res, auth, assistant: this.assistant, attachments: this.assistantAttachments, readJson, sendJson,
        recheckViewer, onDirectItem: (body, item) => registerDirectChat(setup, req, auth, body, item),
        resolveSourceDevice: (raw) => resolveVerifiedAssistantSourceDevice(auth, raw, this.devices()),
      });
      return;
    }
    if (path === "/v1/assistant/queue") {
      await handleAssistantQueueHttp({
        req, res, auth, assistant: this.assistant, readJson, sendJson,
        recheckViewer, onDirectItem: (body, item) => registerDirectChat(setup, req, auth, body, item),
        resolveSourceDevice: (raw) => resolveVerifiedAssistantSourceDevice(auth, raw, this.devices()),
      });
      return;
    }
    if (path === ASSISTANT_ATTACHMENTS_PREFIX || path.startsWith(`${ASSISTANT_ATTACHMENTS_PREFIX}/`)) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendError(res, 405, "bad_request", "method not allowed");
        return;
      }
      if (!req.headers.authorization?.startsWith("Bearer ")) {
        sendError(res, 401, "unauthorized", "需要有效的 Bearer 令牌访问附件");
        return;
      }
      const rawSuffix = path.slice(`${ASSISTANT_ATTACHMENTS_PREFIX}/`.length);
      let attachmentId = "";
      try {
        attachmentId = decodeURIComponent(rawSuffix);
      } catch {
        sendError(res, 400, "bad_request", "无效的附件标识");
        return;
      }
      if (!ASSISTANT_ATTACHMENT_ID_RE.test(attachmentId)) {
        sendError(res, 400, "bad_request", "无效的附件标识");
        return;
      }
      const found = this.assistantAttachments.readForDownload(attachmentId);
      if (!found) {
        sendError(res, 404, "not_found", "附件不存在或已失效");
        return;
      }
      sendConditionalPrivateAttachment(req, res, { mime: found.record.mime, bytes: found.bytes, cacheId: attachmentId });
      return;
    }
    if (path === ASSISTANT_MEDIA_PREFIX || path.startsWith(`${ASSISTANT_MEDIA_PREFIX}/`)) {
      if (!req.headers.authorization?.startsWith("Bearer ")) {
        sendError(res, 401, "unauthorized", "需要有效的 Bearer 令牌访问媒体资产");
        return;
      }
      const rawSuffix = path.slice(`${ASSISTANT_MEDIA_PREFIX}/`.length);
      const ticketMatch = /^([^/]+)\/ticket$/.exec(rawSuffix);
      if (ticketMatch) {
        if (req.method !== "POST") {
          sendError(res, 405, "bad_request", "method not allowed");
          return;
        }
        let assetId = "";
        try {
          assetId = decodeURIComponent(ticketMatch[1]!);
        } catch {
          sendError(res, 400, "bad_request", "无效的媒体资产标识");
          return;
        }
        if (!ASSISTANT_MEDIA_ASSET_ID_RE.test(assetId)) {
          sendError(res, 400, "bad_request", "无效的媒体资产标识");
          return;
        }
        const found = this.assistantMediaStore.readForDownload(assetId);
        if (!found) {
          sendError(res, 404, "not_found", "媒体资产不存在或已失效");
          return;
        }
        const { ticket, expiresAt } = this.signMediaTicket(assetId);
        sendJson(res, 200, {
          assetId,
          url: `${ASSISTANT_MEDIA_PREFIX}/${assetId}?t=${encodeURIComponent(ticket)}`,
          expiresAt,
          mimeType: found.record.mimeType,
        });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendError(res, 405, "bad_request", "method not allowed");
        return;
      }
      if (rawSuffix.includes("/")) {
        sendError(res, 404, "not_found", "not found");
        return;
      }
      let assetId = "";
      try {
        assetId = decodeURIComponent(rawSuffix);
      } catch {
        sendError(res, 400, "bad_request", "无效的媒体资产标识");
        return;
      }
      if (!ASSISTANT_MEDIA_ASSET_ID_RE.test(assetId)) {
        sendError(res, 400, "bad_request", "无效的媒体资产标识");
        return;
      }
      const found = this.assistantMediaStore.readForDownload(assetId);
      if (!found) {
        sendError(res, 404, "not_found", "媒体资产不存在或已失效");
        return;
      }
      this.serveAssistantMediaBytes(req, res, found, false);
      return;
    }
    if (await handlePluginModelRoutes({ req, res, path, catalogService: this.pluginModelCatalog, capabilityLearner: this.pluginCapabilityLearner, readJson, sendJson, sendError })) return;
    if (await this.assistant.handleProjectBotHttp({
      req, res, path, actorName: auth === "admin" ? "admin" : auth.name, readJson, sendJson, sendError, authorized,
    })) return;
    if (await handlePluginSetupRoutes({
      req, res, path, auth, authenticate, ...setup,
      devices: () => this.devices(), readComputerUse: deviceId => this.callHost(deviceId, "cu.status", {}),
      onConfigSaved: id => {
        this.pluginModelCatalog.triggerBackgroundRefresh(id, true);
        this.events.record({ kind: "config", level: "info", msg: `updated plugin ${id} params` });
        this.toViewers({ type: "assistant_settings", settings: this.assistant.settings() });
      },
      readJson, sendJson, sendError,
    })) return;
    if (req.method === "POST" && path === "/v1/assistant/stop") {
      await handleAssistantStopHttp({ req, res, assistant: this.assistant, readJson, sendJson, recheckViewer });
      return;
    }
    if (path === "/v1/assistant/memos" || path.startsWith("/v1/assistant/memos/")) { await handleAssistantMemoHttp({ req, res, path, by: auth === "admin" ? "admin" : auth.name, memoStore: this.memoStore, recheckViewer, readJson, sendJson, sendError, broadcastRevision: (revision, by) => this.toViewers({ type: "assistant_memories", revision, by }) }); return; }
    if (path === "/v1/assistant/memories/unified" || path.startsWith("/v1/assistant/memories/unified/")) { await handleUnifiedMemoryHttp({ req, res, path, by: auth === "admin" ? "admin" : auth.name, unifiedMemory: this.unifiedMemory, recheckViewer, readJson, sendJson, sendError, broadcastRevision: (revision, by) => this.toViewers({ type: "assistant_memories", revision, by }) }); return; }
    if (path === "/v1/assistant/memories" || path.startsWith("/v1/assistant/memories/")) {
      await this.handleAssistantMemories(req, res, path, auth);
      return;
    }
    if (path.startsWith("/v1/assistant/config") || path.startsWith("/v1/assistant/prompts")) {
      await this.handleConfig(req, res, path, auth === "admin" ? "admin" : auth.name);
      return;
    }
    if (path === "/v1/assistant/settings") {
      if (req.method === "GET") {
        sendJson(res, 200, { ...this.assistant.settings(), default: this.assistant.defaultConfirm() });
        return;
      }
      if (req.method === "POST" || req.method === "PUT") {
        const body = (await readJson(req)) ?? {};
        if (!authorized()) { sendError(res, 403, "forbidden", "设备权限已失效"); return; }
        const hasConfirm = Object.hasOwn(body, "confirm");
        const hasBusyMessageMode = Object.hasOwn(body, "busyMessageMode");
        const hasPlugins = Object.hasOwn(body, "plugins");
        const hasWebhooks = Object.hasOwn(body, "webhooks");
        const hasAvatarId = Object.hasOwn(body, "avatarId");
        const hasCustomName = Object.hasOwn(body, "customName");
        const hasStatusIndicatorSkin = Object.hasOwn(body, "statusIndicatorSkin");
        const hasAgentIconTheme = Object.hasOwn(body, "agentIconTheme");
        const hasLiveAvatarDiyEnabled = Object.hasOwn(body, "liveAvatarDiyEnabled");
        const hasLiveAvatarRig = Object.hasOwn(body, "liveAvatarRig");
        const hasTeaHouseEnabled = Object.hasOwn(body, "teaHouseEnabled");
        const hasActionChainEnabled = Object.hasOwn(body, "actionChainEnabled");
        const hasActionChainBackend = Object.hasOwn(body, "actionChainBackend");
        const hasActionChainApiKey = Object.hasOwn(body, "actionChainApiKey");
        if (hasConfirm && body.confirm !== "never" && body.confirm !== "always") {
          sendError(res, 400, "bad_request", "confirm 需要是 never 或 always");
          return;
        }
        if (hasBusyMessageMode && !normalizeBusyMessageMode(body.busyMessageMode)) {
          sendError(res, 400, "bad_request", "busyMessageMode 需要是 steer 或 queue");
          return;
        }
        if (hasPlugins && (typeof body.plugins !== "object" || body.plugins === null || Array.isArray(body.plugins))) {
          sendError(res, 400, "bad_request", "plugins 需要是对象");
          return;
        }
        if (hasWebhooks && !Array.isArray(body.webhooks)) {
          sendError(res, 400, "bad_request", "webhooks 需要是数组");
          return;
        }
        const normalizedAvatarId = hasAvatarId ? normalizeSyncedAvatarId(body.avatarId) : undefined;
        if (hasAvatarId && normalizedAvatarId === undefined) {
          sendError(res, 400, "bad_request", "avatarId 格式无效");
          return;
        }
        const normalizedCustomName = hasCustomName ? normalizeSyncedAssistantCustomName(body.customName) : undefined;
        if (hasCustomName && normalizedCustomName === undefined) {
          sendError(res, 400, "bad_request", "customName 需要是字符串");
          return;
        }
        if (
          hasStatusIndicatorSkin &&
          (typeof body.statusIndicatorSkin !== "string" ||
            !(STATUS_INDICATOR_SKINS as readonly string[]).includes(body.statusIndicatorSkin))
        ) {
          sendError(res, 400, "bad_request", `statusIndicatorSkin 需要是 ${STATUS_INDICATOR_SKINS.join(" / ")} 之一`);
          return;
        }
        const normalizedAgentIconTheme = hasAgentIconTheme
          ? normalizeSyncedAgentIconThemeId(body.agentIconTheme)
          : undefined;
        if (hasAgentIconTheme && normalizedAgentIconTheme === undefined) {
          sendError(res, 400, "bad_request", "agentIconTheme 格式无效");
          return;
        }
        if (hasLiveAvatarDiyEnabled && typeof body.liveAvatarDiyEnabled !== "boolean") {
          sendError(res, 400, "bad_request", "liveAvatarDiyEnabled 需要是布尔值");
          return;
        }
        let normalizedLiveAvatarRig: ReturnType<typeof normalizeLiveAvatarRigConfig> = undefined;
        if (hasLiveAvatarRig) {
          if (body.liveAvatarRig === null) {
            normalizedLiveAvatarRig = null;
          } else {
            const parsedRig = parseLiveAvatarRigConfig(body.liveAvatarRig);
            if (!parsedRig.ok) {
              sendError(res, 400, "bad_request", `liveAvatarRig 格式无效：${parsedRig.error}`);
              return;
            }
            normalizedLiveAvatarRig = parsedRig.value;
          }
        }
        const normalizedTeaHouseEnabled = hasTeaHouseEnabled
          ? normalizeTeaHouseEnabled(body.teaHouseEnabled)
          : undefined;
        if (hasTeaHouseEnabled && normalizedTeaHouseEnabled === undefined) {
          sendError(res, 400, "bad_request", "teaHouseEnabled 需要是布尔值");
          return;
        }
        if (hasActionChainEnabled && typeof body.actionChainEnabled !== "boolean") {
          sendError(res, 400, "bad_request", "actionChainEnabled 需要是布尔值");
          return;
        }
        let normalizedActionChainBackend: DecisionBackendConfig | null | undefined;
        if (hasActionChainBackend) {
          if (body.actionChainBackend === null) {
            normalizedActionChainBackend = null;
          } else {
            try {
              normalizedActionChainBackend = sanitizeDecisionBackendConfig(body.actionChainBackend, { strict: true });
            } catch (err) {
              const msg = err instanceof ActionChainValidationError ? err.message : "actionChainBackend 格式无效";
              sendError(res, 400, "bad_request", msg);
              return;
            }
          }
        }
        let normalizedActionChainApiKey: string | null | undefined;
        if (hasActionChainApiKey) {
          if (body.actionChainApiKey === null || body.actionChainApiKey === "") {
            normalizedActionChainApiKey = null;
          } else if (typeof body.actionChainApiKey === "string") {
            const trimmed = body.actionChainApiKey.trim();
            if (trimmed.length > 512 || /\s/.test(trimmed)) {
              sendError(res, 400, "bad_request", "actionChainApiKey 格式无效");
              return;
            }
            normalizedActionChainApiKey = trimmed || null;
          } else {
            sendError(res, 400, "bad_request", "actionChainApiKey 需要是字符串或 null");
            return;
          }
        }
        if (
          !hasConfirm &&
          !hasBusyMessageMode &&
          !hasPlugins &&
          !hasWebhooks &&
          !hasAvatarId &&
          !hasCustomName &&
          !hasStatusIndicatorSkin &&
          !hasAgentIconTheme &&
          !hasLiveAvatarDiyEnabled &&
          !hasLiveAvatarRig &&
          !hasTeaHouseEnabled &&
          !hasActionChainEnabled &&
          !hasActionChainBackend &&
          !hasActionChainApiKey
        ) {
          sendError(
            res,
            400,
            "bad_request",
            "至少需要传入 confirm、plugins、webhooks、avatarId、customName、statusIndicatorSkin、agentIconTheme、liveAvatarDiyEnabled、liveAvatarRig、teaHouseEnabled、actionChainEnabled、actionChainBackend 或 actionChainApiKey",
          );
          return;
        }
        try {
          const updatedSettings = this.assistant.updateSettings({
            ...(hasConfirm ? { confirm: body.confirm as AssistantConfirm } : {}), ...(hasBusyMessageMode ? { busyMessageMode: body.busyMessageMode as AssistantBusyMessageMode } : {}),
            ...(hasPlugins ? { plugins: body.plugins as Partial<Record<AssistantPluginId, boolean>> } : {}), ...(hasWebhooks ? { webhooks: body.webhooks } : {}),
            ...(hasAvatarId ? { avatarId: normalizedAvatarId } : {}), ...(hasCustomName ? { customName: normalizedCustomName } : {}),
            ...(hasStatusIndicatorSkin ? { statusIndicatorSkin: body.statusIndicatorSkin as StatusIndicatorSkin } : {}), ...(hasAgentIconTheme ? { agentIconTheme: normalizedAgentIconTheme } : {}),
            ...(hasLiveAvatarDiyEnabled ? { liveAvatarDiyEnabled: body.liveAvatarDiyEnabled as boolean } : {}), ...(hasLiveAvatarRig ? { liveAvatarRig: normalizedLiveAvatarRig } : {}),
            ...(hasTeaHouseEnabled ? { teaHouseEnabled: normalizedTeaHouseEnabled } : {}), ...(hasActionChainEnabled ? { actionChainEnabled: body.actionChainEnabled as boolean } : {}),
            ...(hasActionChainBackend ? { actionChainBackend: normalizedActionChainBackend ?? null } : {}), ...(hasActionChainApiKey ? { actionChainApiKey: normalizedActionChainApiKey ?? null } : {}),
          }, auth === "admin" ? "admin" : auth.name);
          if (hasPlugins) {
            for (const [pid, en] of Object.entries(body.plugins as Record<string, unknown>)) { if (en === true) this.pluginModelCatalog.triggerBackgroundRefresh(pid, false); }
          }
          sendJson(res, 200, updatedSettings);
        } catch (err) {
          if (err instanceof ConfigError) { sendError(res, err.status, err.code, err.message); return; }
          throw err;
        }
        return;
      }
    }
    if (path === "/v1/assistant/action-chain/discover" && req.method === "GET") {
      const deviceId = new URL(req.url ?? "/", "http://relay").searchParams.get("deviceId") ?? undefined;
      sendJson(res, 200, await this.assistant.discoverActionChainModels(deviceId));
      return;
    }
    if (path === "/v1/assistant/action-chain/probe" && req.method === "POST") {
      const body = await readJson(req);
      if (!body || typeof body !== "object" || body.backend === undefined || (body.backend === null && body.apiKey !== undefined)) {
        sendError(res, 400, "bad_request", "需要提供 backend 参数");
        return;
      }
      let cleanBackend: DecisionBackendConfig | null = null;
      try {
        if (body.backend !== null) cleanBackend = sanitizeDecisionBackendConfig(body.backend, { strict: true });
      } catch (err) {
        const msg = err instanceof ActionChainValidationError ? err.message : "backend 格式无效";
        sendError(res, 400, "bad_request", msg);
        return;
      }
      if (!cleanBackend && body.backend !== null) {
        sendError(res, 400, "bad_request", "backend 格式无效");
        return;
      }
      const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : undefined;
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : undefined;
      const timeoutMs = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) ? body.timeoutMs : undefined;
      sendJson(
        res,
        200,
        await this.assistant.probeActionChainBackend({
          deviceId,
          ...(cleanBackend ? { backend: cleanBackend, apiKey } : { backend: null }),
          timeoutMs,
        }),
      );
      return;
    }
    const am = /^\/v1\/assistant\/actions\/([A-Za-z0-9_-]{1,40})$/.exec(path);
    if (am && req.method === "POST") {
      const body = (await readJson(req)) as { decision?: unknown; payloadHash?: unknown } | null;
      const out = await handleAssistantActionDecisionHttp(am[1]!, body, (id, d, o) => this.assistant.decide(id, d, o));
      sendJson(res, out.status, out.payload);
      return;
    }
    if (req.method === "DELETE" && path === "/v1/assistant/thread") {
      this.assistant.clear();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && path === "/v1/assistant/incidents/ack") {
      const body = (await readJson(req)) as { incidentKey?: string; channel?: string; actor?: string } | null;
      const incidentKey = typeof body?.incidentKey === "string" ? body.incidentKey.trim() : "";
      if (!incidentKey) {
        sendError(res, 400, "bad_request", "missing incidentKey");
        return;
      }
      const result = this.assistant.acknowledgeIncident(incidentKey, {
        channel: normalizeOriginChannel(body?.channel ?? "app"),
        actor: typeof body?.actor === "string" && body.actor.trim() ? body.actor.trim() : auth === "admin" ? "admin" : auth.name,
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (path === "/v1/assistant/activity") {
      if (req.method === "GET") {
        sendJson(res, 200, { snapshot: this.ownerActivity.snapshot() });
        return;
      }
      if (req.method === "POST") {
        const body = await readJson(req, 8 * 1024);
        const rawWithDefaultSurface =
          body && typeof body === "object" && !Array.isArray(body)
            ? {
                type: "viewer_activity",
                surface:
                  typeof (body as Record<string, unknown>).surface === "string"
                    ? (body as Record<string, unknown>).surface
                    : inferPocketSurfaceFromDevice(auth),
                ...(body as Record<string, unknown>),
              }
            : null;
        const cleanFrame = sanitizeViewerActivityFrame(rawWithDefaultSurface);
        if (!cleanFrame) {
          sendError(res, 400, "bad_request", "invalid viewer_activity payload");
          return;
        }
        const signal = this.ownerActivity.recordViewerActivity(cleanFrame, auth);
        if (
          cleanFrame.kind === "chat_send" ||
          cleanFrame.kind === "terminal_input" ||
          cleanFrame.kind === "task_action"
        ) {
          this.assistant.onOwnerActivityObserved({
            channel: "app",
            actor: auth === "admin" ? "admin" : auth.name,
            agentKey: cleanFrame.agentKey,
          });
        }
        sendJson(res, 200, { ok: true, signal, snapshot: this.ownerActivity.snapshot() });
        return;
      }
      sendError(res, 405, "bad_request", "method not allowed");
      return;
    }
    if (req.method === "GET" && path === "/v1/assistant/side-audit") {
      const parsedUrl = new URL(req.url ?? "/", "http://relay");
      const limit = Number(parsedUrl.searchParams.get("limit") ?? 30);
      sendJson(res, 200, { items: this.assistant.listSideAudit(Number.isFinite(limit) ? limit : 30) });
      return;
    }
    if (req.method === "GET" && path === "/v1/assistant/traces") {
      const parsedUrl = new URL(req.url ?? "/", "http://relay");
      const limit = Number(parsedUrl.searchParams.get("limit") ?? 30);
      sendJson(res, 200, {
        items: this.assistant.recentTraces(Number.isFinite(limit) ? limit : 30),
        stats: this.assistant.telemetryStats(),
      });
      return;
    }
    if (req.method === "GET" && path === "/v1/assistant/acp/harnesses") {
      const parsedUrl = new URL(req.url ?? "/", "http://relay");
      const refresh = parsedUrl.searchParams.get("refresh") === "1";
      const reqDevId = parsedUrl.searchParams.get("deviceId")?.trim();
      if (reqDevId && !this.tenantGuard.canAccessDevice(auth, reqDevId)) { sendError(res, 403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE); return; }
      const payload = await resolveRelayAcpHarnesses({
        scopeKey: this.tenantGuard.callerScopeKey(auth), requestedDeviceId: reqDevId, configuredDeviceId: this.eff.acp.deviceId && this.tenantGuard.canAccessDevice(auth, this.eff.acp.deviceId) ? this.eff.acp.deviceId : undefined, preferredHarness: this.eff.acp.harness, refresh,
        onlineHosts: this.devices(auth === "admin" ? undefined : auth).filter((d) => d.kind === "host" && d.online),
        cache: this.lastAcpHarnessesByDevice, emptyProbeAt: this.acpHarnessEmptyProbeAt, inFlight: this.acpHarnessesRouteInFlight,
        fetchFromHost: (id) => this.tenantGuard.canAccessDevice(auth, id) ? this.callHost(id, "acp.harnesses", { refresh }, ACP_DISCOVERY_HTTP_TIMEOUT_MS) : Promise.reject(new Error(OPAQUE_TENANT_DENIAL_MESSAGE)),
      });
      sendJson(res, 200, payload); return;
    }
    if (req.method === "GET" && path === "/v1/assistant/acp/models") {
      const parsedUrl = new URL(req.url ?? "/", "http://relay");
      const harness = parsedUrl.searchParams.get("harness")?.trim() || this.eff.acp.harness || "omp";
      const refresh = parsedUrl.searchParams.get("refresh") === "1";
      const reqDevId = parsedUrl.searchParams.get("deviceId")?.trim();
      if (reqDevId && !this.tenantGuard.canAccessDevice(auth, reqDevId)) { sendError(res, 403, "forbidden", OPAQUE_TENANT_DENIAL_MESSAGE); return; }
      const payload = await resolveRelayAcpModels({
        scopeKey: this.tenantGuard.callerScopeKey(auth), requestedDeviceId: reqDevId, configuredDeviceId: this.eff.acp.deviceId && this.tenantGuard.canAccessDevice(auth, this.eff.acp.deviceId) ? this.eff.acp.deviceId : undefined, harness, refresh,
        onlineHosts: this.devices(auth === "admin" ? undefined : auth).filter((d) => d.kind === "host" && d.online),
        cache: this.lastAcpHarnessesByDevice, inFlight: this.acpModelsRouteInFlight,
        fetchFromHost: (id) => this.tenantGuard.canAccessDevice(auth, id) ? this.callHost(id, "acp.models", { harness, refresh }, ACP_DISCOVERY_HTTP_TIMEOUT_MS) : Promise.reject(new Error(OPAQUE_TENANT_DENIAL_MESSAGE)),
      });
      sendJson(res, 200, payload); return;
    }
    if (req.method === "POST" && path === "/v1/assistant/onboarding/apply") {
      const body = (await readJson(req, 64 * 1024)) ?? {};
      const by = auth === "admin" ? "admin" : auth.name;
      const presetIds = Array.isArray(body.presets) ? body.presets.filter((x): x is string => typeof x === "string") : [];
      const hasName = Object.hasOwn(body, "name");
      const hasAvatarId = Object.hasOwn(body, "avatarId");
      const hasLiveAvatarDiyEnabled = Object.hasOwn(body, "liveAvatarDiyEnabled");
      const hasLiveAvatarRig = Object.hasOwn(body, "liveAvatarRig");
      const hasAutoFailover = Object.hasOwn(body, "autoFailover");
      const normalizedName = hasName ? normalizeSyncedAssistantCustomName(body.name) : undefined;
      if (hasName && normalizedName === undefined) {
        sendError(res, 400, "bad_request", "name 需要是字符串");
        return;
      }
      const normalizedAvatarId = hasAvatarId ? normalizeSyncedAvatarId(body.avatarId) : undefined;
      if (hasAvatarId && normalizedAvatarId === undefined) {
        sendError(res, 400, "bad_request", "avatarId 格式无效");
        return;
      }
      if (hasLiveAvatarDiyEnabled && typeof body.liveAvatarDiyEnabled !== "boolean") {
        sendError(res, 400, "bad_request", "liveAvatarDiyEnabled 需要是布尔值");
        return;
      }
      if (hasAutoFailover && typeof body.autoFailover !== "boolean") {
        sendError(res, 400, "bad_request", "autoFailover 需要是布尔值");
        return;
      }
      let normalizedLiveAvatarRig: import("@herdr-pocket/protocol").LiveAvatarRigConfigV1 | null | undefined;
      if (hasLiveAvatarRig) {
        if (body.liveAvatarRig === null) {
          normalizedLiveAvatarRig = null;
        } else {
          const parsedRig = parseLiveAvatarRigConfig(body.liveAvatarRig);
          if (!parsedRig.ok) {
            sendError(res, 400, "bad_request", parsedRig.error);
            return;
          }
          normalizedLiveAvatarRig = parsedRig.value;
        }
      }
      // Keep read-rev -> apply -> lifecycle -> settings -> presets synchronous (zero awaits)
      // so concurrent requests are atomic and never trigger 409 conflicts or duplicate presets.
      const patch: AssistantConfigChange = {
        rev: this.eff.view.rev,
        onboardingCompleted: true,
        ...(hasName && normalizedName ? { name: normalizedName } : {}),
        ...(body.executionMode === "model" || body.executionMode === "acp" ? { executionMode: body.executionMode } : {}),
        ...(hasAutoFailover ? { autoFailover: body.autoFailover as boolean } : {}),
        ...(body.acp && typeof body.acp === "object" ? { acp: body.acp as AssistantConfigChange["acp"] } : {}),
        ...(body.subAssistant && typeof body.subAssistant === "object"
          ? { subAssistant: body.subAssistant as AssistantConfigChange["subAssistant"] }
          : {}),
        ...(Array.isArray(body.connectors) ? { connectors: body.connectors as AssistantConfigChange["connectors"] } : {}),
      };
      try {
        const said = this.config.apply(patch, by);
        const lifecycle = this.config.patchOnboarding(
          {
            status: "completed",
            lastStep: "ready",
            chosenMode:
              body.executionMode === "acp" || body.executionMode === "model"
                ? body.executionMode
                : this.config.effective().executionMode,
          },
          by,
        );
        this.reconfigure("config", by, `onboarding: ${said}`);
        const settings =
          hasAvatarId || hasName || hasLiveAvatarDiyEnabled || hasLiveAvatarRig
            ? this.assistant.updateSettings(
                {
                  ...(hasLiveAvatarDiyEnabled ? { liveAvatarDiyEnabled: body.liveAvatarDiyEnabled as boolean } : {}),
                  ...(hasLiveAvatarRig ? { liveAvatarRig: normalizedLiveAvatarRig } : {}),
                  ...(hasAvatarId ? { avatarId: normalizedAvatarId } : {}),
                  ...(hasName ? { customName: normalizedName } : {}),
                },
                by,
              )
            : this.assistant.settings();
        this.toViewers({ type: "lifecycle_state", lifecycle });
        const seeded = this.assistant.applyOnboardingPresets(presetIds);
        const greetingCreated = body.triggerGreeting === true &&
          Boolean(this.assistant.ensureOnboardingGreeting({ name: normalizedName || this.eff.view.name }));
        sendJson(res, 200, {
          config: this.eff.view,
          lifecycle,
          settings,
          seededTasks: seeded.created.length,
          existingPresets: seeded.existing,
          greetingCreated,
        });
      } catch (e) {
        if (e instanceof ConfigError) sendError(res, e.status, e.code, e.message);
        else throw e;
      }
      return;
    }
    if (req.method === "POST" && path === "/v1/assistant/connectors/test") {
      const body = await readJson(req);
      const target = (body && Object.hasOwn(body, "connector") ? body.connector : body) as Record<string, unknown> | null;
      if (target) {
        const connectors = this.eff.view.connectors ?? [];
        const byId = typeof target.id === "string" ? connectors.find((c) => c.id === target.id) : undefined;
        const targetEp = typeof target.endpoint === "string" ? target.endpoint.trim() : "";
        const byEndpoint =
          !byId && targetEp ? connectors.find((c) => c.endpoint === targetEp) : undefined;
        const matched = byId ?? byEndpoint;
        const kind = typeof target.kind === "string" ? target.kind : matched?.kind ?? "";
        const epLower = (matched?.endpoint ?? targetEp).toLowerCase();

        if (matched) {
          const secKind = this.config.getConnectorSecret(matched.id)?.kind;
          if (kind === "feishu") { sendJson(res, 200, await this.feishuBridge.testConnector(matched.id)); return; }
          if ((kind === "qq" || epLower.startsWith("qq://")) && (secKind === "qq" || epLower.startsWith("qq://"))) { sendJson(res, 200, await this.qqBridge.testConnector(matched.id)); return; }
          if ((kind === "wecom" || epLower.startsWith("wecom://")) && (secKind === "wecom" || epLower.startsWith("wecom://"))) { sendJson(res, 200, await this.wecomBridge.testConnector(matched.id)); return; }
          if ((kind === "dingtalk" || epLower.startsWith("dingtalk://")) && (secKind === "dingtalk" || epLower.startsWith("dingtalk://"))) { sendJson(res, 200, await this.dingtalkBridge.testConnector(matched.id)); return; }
          if (kind === "wechat" && !epLower.startsWith("wecom://") && (secKind === "wechat" || /ilinkai\.weixin\.qq\.com/i.test(epLower))) { sendJson(res, 200, await this.wechatBridge.testConnector(matched.id)); return; }
        }
      }
      const result = await this.connectorTester.check(target);
      sendJson(res, 200, result);
      return;
    }
    if (await handleConnectorQuickAuthRoutes({
      req, res, path, actorName: auth === "admin" ? "admin" : auth.name,
      connectorSetupFlow: this.connectorSetupFlow, connectorQuickAuth: this.connectorQuickAuth, readJson, sendJson, sendError,
    })) return;
    if (req.method === "POST" && path === "/v1/assistant/social/connect") {
      const body = (await readJson(req, 16 * 1024)) ?? {};
      const actorName = auth === "admin" ? "admin" : auth.name;
      const platform = typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "";
      const customLabel = typeof body.label === "string" ? body.label.trim().slice(0, 64) : "";
      const reqId = typeof body.connectorId === "string" ? body.connectorId.trim() : "";
      const existing = this.eff.view.connectors ?? [];

      try {
        if (platform === "feishu") {
          const appId = typeof body.appId === "string" ? body.appId.trim() : "";
          const appSecret = typeof body.appSecret === "string" ? body.appSecret.trim() : "";
          const region: FeishuRegion = body.region === "lark" ? "lark" : "feishu";
          const info = await this.feishuBridge.verifyManualCredentials(appId, appSecret, region);
          const matchIdx = existing.findIndex(
            (c) => (reqId && c.id === reqId) || (c.kind === "feishu" && (c.accountHint === appId || c.endpoint === `feishu://${region}/${appId}`)),
          );
          const base = matchIdx >= 0 ? existing[matchIdx]! : null;
          const savedId = base?.id ?? `conn_${randomBytes(6).toString("hex")}`;
          const prevSecret = this.config.getConnectorSecret(savedId);
          const preservedOwner = prevSecret?.kind === "feishu" && prevSecret.appId === appId ? prevSecret.ownerOpenId : undefined;
          const botName = info.appName || base?.botName;
          const saved = {
            id: savedId,
            kind: "feishu" as const,
            role: "im" as const,
            label: customLabel || botName || (region === "lark" ? "Lark" : "飞书"),
            enabled: true,
            region,
            endpoint: `feishu://${region}/${appId}`,
            accountHint: appId,
            ...(botName ? { botName } : {}),
            ownerPaired: Boolean(preservedOwner),
            note: "飞书长连接机器人 · 双向收发",
            lastTestedAt: Date.now(),
            lastTestOk: true,
            lastTestMessage: preservedOwner ? "凭证验证通过，长连接已启动" : "凭证验证通过，待发送配对码绑定",
          };
          const nextConnectors = matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? saved : c)) : [...existing, saved];
          const said = this.applyConnectorWithSecretRollback(
            savedId,
            {
              kind: "feishu",
              region,
              appId,
              appSecret,
              ...(info.openId ? { botOpenId: info.openId } : {}),
              ...(botName ? { botName } : {}),
              ...(preservedOwner ? { ownerOpenId: preservedOwner } : {}),
            },
            nextConnectors,
            actorName,
          );
          this.reconfigure("config", actorName, `feishu manual connect: ${said}`);
          const view = this.enrichedConfigView();
          const enriched = view.connectors?.find((c) => c.id === savedId) ?? this.enrichConnector(saved);
          sendJson(res, 200, { config: view, connector: enriched });
          return;
        }
        if (platform === "qq") {
          const appId = typeof body.appId === "string" ? body.appId.trim() : "";
          const appSecret = typeof body.appSecret === "string" ? body.appSecret.trim() : "";
          const ownerOpenId = typeof body.ownerOpenId === "string" && body.ownerOpenId.trim() ? body.ownerOpenId.trim() : undefined;
          await this.qqBridge.verifyManualCredentials(appId, appSecret);
          const matchIdx = existing.findIndex(
            (c) => (reqId && c.id === reqId) || (c.kind === "qq" && (c.accountHint === appId || c.endpoint === `qq://bot/${appId}`)),
          );
          const base = matchIdx >= 0 ? existing[matchIdx]! : null;
          const savedId = base?.id ?? `conn_${randomBytes(6).toString("hex")}`;
          const prevSecret = this.config.getConnectorSecret(savedId);
          const resolvedOwner =
            ownerOpenId ?? (prevSecret?.kind === "qq" && prevSecret.appId === appId ? prevSecret.ownerOpenId : undefined);
          const saved = {
            id: savedId,
            kind: "qq" as const,
            role: "im" as const,
            label: customLabel || "QQ",
            enabled: true,
            endpoint: `qq://bot/${appId}`,
            accountHint: appId,
            ownerPaired: Boolean(resolvedOwner),
            note: "QQ 机器人 · 长连接双向收发",
            lastTestedAt: Date.now(),
            lastTestOk: true,
            lastTestMessage: resolvedOwner ? "QQ 凭证验证通过，长连接已启动" : "QQ 凭证验证通过，待在 QQ 发送配对码绑定",
          };
          const nextConnectors = matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? saved : c)) : [...existing, saved];
          const said = this.applyConnectorWithSecretRollback(
            savedId,
            { kind: "qq", appId, appSecret, ...(resolvedOwner ? { ownerOpenId: resolvedOwner } : {}) },
            nextConnectors,
            actorName,
          );
          this.reconfigure("config", actorName, `qq manual connect: ${said}`);
          const view = this.enrichedConfigView();
          const enriched = view.connectors?.find((c) => c.id === savedId) ?? this.enrichConnector(saved);
          sendJson(res, 200, { config: view, connector: enriched });
          return;
        }
        if (platform === "wechat") {
          const botToken = typeof body.botToken === "string" ? body.botToken.trim() : "";
          const rawBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : undefined;
          const ownerIlinkId = typeof body.ownerIlinkId === "string" && body.ownerIlinkId.trim() ? body.ownerIlinkId.trim() : undefined;
          const { baseUrl } = await this.wechatBridge.verifyManualCredentials(botToken, rawBaseUrl);
          const normalizedBase = baseUrl.replace(/\/+$/, "");
          const existing = this.eff.view.connectors ?? [];
          const matchIdx = wechatBindingIndex(existing, { ownerIlinkId }, reqId, this.config, this.socialPhone.store);
          const base = matchIdx >= 0 ? existing[matchIdx]! : null;
          const savedId = base?.id ?? `conn_${randomBytes(6).toString("hex")}`;
          const prevSecret = this.config.getConnectorSecret(savedId);
          const resolvedOwner = ownerIlinkId ?? (prevSecret?.kind === "wechat" ? prevSecret.ownerIlinkId : undefined);
          const saved = {
            id: savedId,
            kind: "wechat" as const,
            role: "im" as const,
            label: customLabel || "微信",
            enabled: true,
            endpoint: `${normalizedBase}/`,
            accountHint: resolvedOwner || "微信机器人",
            ownerPaired: Boolean(resolvedOwner),
            note: "微信机器人 · iLink 长轮询双向收发",
            lastTestedAt: Date.now(),
            lastTestOk: true,
            lastTestMessage: resolvedOwner ? "微信凭证有效，长轮询已启动" : "微信凭证有效，待在微信发送认主口令绑定",
          };
          const nextConnectors = matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? saved : c)) : [...existing, saved];
          const said = this.applyConnectorWithSecretRollback(
            savedId,
            {
              kind: "wechat",
              botToken,
              baseUrl: normalizedBase,
              ...(prevSecret?.kind === "wechat" && prevSecret.botId ? { botId: prevSecret.botId } : {}),
              ...(resolvedOwner ? { ownerIlinkId: resolvedOwner } : {}),
            },
            nextConnectors,
            actorName,
          );
          this.reconfigure("config", actorName, `wechat manual connect: ${said}`);
          const view = this.enrichedConfigView();
          const enriched = view.connectors?.find((c) => c.id === savedId) ?? this.enrichConnector(saved);
          sendJson(res, 200, { config: view, connector: enriched });
          return;
        }
        if (platform === "wecom") {
          const botId = typeof body.botId === "string" ? body.botId.trim() : "";
          const secret = typeof body.secret === "string" ? body.secret.trim() : "";
          const wsUrl = typeof body.wsUrl === "string" && body.wsUrl.trim() ? body.wsUrl.trim() : undefined;
          await this.wecomBridge.verifyManualCredentials(botId, secret, wsUrl);
          const matchIdx = existing.findIndex(
            (c) => (reqId && c.id === reqId) || ((c.kind === "wecom" || c.endpoint?.startsWith("wecom://")) && (c.accountHint === botId || c.endpoint === `wecom://bot/${botId}`)),
          );
          const base = matchIdx >= 0 ? existing[matchIdx]! : null;
          const savedId = base?.id ?? `conn_${randomBytes(6).toString("hex")}`;
          const prevSecret = this.config.getConnectorSecret(savedId);
          const preservedOwner = prevSecret?.kind === "wecom" && prevSecret.botId === botId ? prevSecret.ownerUserId : undefined;
          const saved = {
            id: savedId,
            kind: "wecom" as const,
            role: "im" as const,
            label: customLabel || "企业微信",
            enabled: true,
            endpoint: `wecom://bot/${botId}`,
            accountHint: botId,
            ownerPaired: Boolean(preservedOwner),
            note: "企业微信智能机器人 · 长连接双向收发",
            lastTestedAt: Date.now(),
            lastTestOk: true,
            lastTestMessage: preservedOwner ? "企业微信长连接认证通过" : "企业微信认证通过，待在企业微信发送配对码绑定",
          };
          const nextConnectors = matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? saved : c)) : [...existing, saved];
          const said = this.applyConnectorWithSecretRollback(
            savedId,
            {
              kind: "wecom",
              botId,
              secret,
              ...(wsUrl ? { wsUrl } : {}),
              ...(preservedOwner ? { ownerUserId: preservedOwner } : {}),
            },
            nextConnectors,
            actorName,
          );
          this.reconfigure("config", actorName, `wecom manual connect: ${said}`);
          const view = this.enrichedConfigView();
          const enriched = view.connectors?.find((c) => c.id === savedId) ?? this.enrichConnector(saved);
          sendJson(res, 200, { config: view, connector: enriched });
          return;
        }
        if (platform === "dingtalk") {
          const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
          const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
          await this.dingtalkBridge.verifyManualCredentials(clientId, clientSecret);
          const matchIdx = existing.findIndex(
            (c) => (reqId && c.id === reqId) || ((c.kind === "dingtalk" || c.endpoint?.startsWith("dingtalk://")) && (c.accountHint === clientId || c.endpoint === `dingtalk://app/${clientId}`)),
          );
          const base = matchIdx >= 0 ? existing[matchIdx]! : null;
          const savedId = base?.id ?? `conn_${randomBytes(6).toString("hex")}`;
          const prevSecret = this.config.getConnectorSecret(savedId);
          const preservedOwner = prevSecret?.kind === "dingtalk" && prevSecret.clientId === clientId ? prevSecret.ownerStaffId : undefined;
          const saved = {
            id: savedId,
            kind: "dingtalk" as const,
            role: "im" as const,
            label: customLabel || "钉钉",
            enabled: true,
            endpoint: `dingtalk://app/${clientId}`,
            accountHint: clientId,
            ownerPaired: Boolean(preservedOwner),
            note: "钉钉机器人 · Stream 长连接双向收发",
            lastTestedAt: Date.now(),
            lastTestOk: true,
            lastTestMessage: preservedOwner ? "钉钉凭证有效，Stream 长连接已启动" : "钉钉凭证有效，待在钉钉发送配对码绑定",
          };
          const nextConnectors = matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? saved : c)) : [...existing, saved];
          const said = this.applyConnectorWithSecretRollback(
            savedId,
            {
              kind: "dingtalk",
              clientId,
              clientSecret,
              ...(preservedOwner ? { ownerStaffId: preservedOwner } : {}),
            },
            nextConnectors,
            actorName,
          );
          this.reconfigure("config", actorName, `dingtalk manual connect: ${said}`);
          const view = this.enrichedConfigView();
          const enriched = view.connectors?.find((c) => c.id === savedId) ?? this.enrichConnector(saved);
          sendJson(res, 200, { config: view, connector: enriched });
          return;
        }
        sendError(res, 400, "bad_request", "暂不支持该平台的手动机器人凭证接入");
      } catch (err) {
        if (err instanceof ConfigError) sendError(res, err.status, err.code, err.message);
        else sendError(res, 400, "bad_request", (err as Error).message || "凭证验证失败");
      }
      return;
    }
    if (req.method === "POST" && path === "/v1/assistant/social/feishu/connect") {
      const body = (await readJson(req, 16 * 1024)) ?? {};
      const actorName = auth === "admin" ? "admin" : auth.name;
      const appId = typeof body.appId === "string" ? body.appId.trim() : "";
      const appSecret = typeof body.appSecret === "string" ? body.appSecret.trim() : "";
      const region: FeishuRegion = body.region === "lark" ? "lark" : "feishu";
      const customLabel = typeof body.label === "string" ? body.label.trim().slice(0, 64) : "";
      const existing = this.eff.view.connectors ?? [];
      const reqId = typeof body.connectorId === "string" ? body.connectorId.trim() : "";
      const matchIdx = existing.findIndex(
        (c) =>
          (reqId && c.id === reqId) ||
          (c.kind === "feishu" && (c.accountHint === appId || c.endpoint === `feishu://${region}/${appId}`)),
      );
      try {
        const info = await this.feishuBridge.verifyManualCredentials(appId, appSecret, region);
        const base = matchIdx >= 0 ? existing[matchIdx]! : null;
        const savedId = base?.id ?? `conn_${randomBytes(6).toString("hex")}`;
        const prevSecret = this.config.getConnectorSecret(savedId);
        const preservedOwner =
          prevSecret?.kind === "feishu" && prevSecret.appId === appId ? prevSecret.ownerOpenId : undefined;
        const botName = info.appName || base?.botName;
        const saved = {
          id: savedId,
          kind: "feishu" as const,
          role: "im" as const,
          label: customLabel || botName || (region === "lark" ? "Lark" : "飞书"),
          enabled: true,
          region,
          endpoint: `feishu://${region}/${appId}`,
          accountHint: appId,
          ...(botName ? { botName } : {}),
          ownerPaired: Boolean(preservedOwner),
          note: "飞书长连接机器人 · 双向收发",
          lastTestedAt: Date.now(),
          lastTestMessage: preservedOwner ? "凭证验证通过，正在建立长连接" : "凭证验证通过，待在飞书发送配对码绑定",
        };
        const nextConnectors =
          matchIdx >= 0 ? existing.map((c, idx) => (idx === matchIdx ? saved : c)) : [...existing, saved];
        const said = this.applyConnectorWithSecretRollback(
          savedId,
          {
            kind: "feishu",
            region,
            appId,
            appSecret,
            ...(info.openId ? { botOpenId: info.openId } : {}),
            ...(botName ? { botName } : {}),
            ...(preservedOwner ? { ownerOpenId: preservedOwner } : {}),
          },
          nextConnectors,
          actorName,
        );
        this.reconfigure("config", actorName, `feishu manual connect: ${said}`);
        const view = this.enrichedConfigView();
        const enriched = view.connectors?.find((c) => c.id === savedId) ?? this.feishuBridge.enrichConnector(saved);
        sendJson(res, 200, { config: view, connector: enriched });
      } catch (err) {
        if (err instanceof ConfigError) sendError(res, err.status, err.code, err.message);
        else sendError(res, 400, "bad_request", (err as Error).message || "飞书凭证验证失败");
      }
      return;
    }
    if (await handleFeishuScenarioRoutes({
      req, res, path, actorName: auth === "admin" ? "admin" : auth.name,
      coordinator: this.feishuScenario, socialProvisioner: this.socialProvisioner, readJson, sendJson, sendError,
    })) return;
    if (await handleSocialPhoneRoutes({
      req, res, path, actorName: auth === "admin" ? "admin" : auth.name,
      service: this.socialPhone, readJson, sendJson, sendError,
    })) return;
    if (await handleSocialProvisionAndFeishuOAuthRoutes({
      req, res, path, actorName: auth === "admin" ? "admin" : auth.name,
      socialProvisioner: this.socialProvisioner, feishuUserOAuth: this.feishuUserOAuth, feishuScenario: this.feishuScenario, readJson, sendJson, sendError,
    })) return;
    if (req.method === "POST" && path === "/v1/assistant/connectors/ingest") {
      const body = (await readJson(req, 64 * 1024)) ?? {};
      const connectorId = str(body.connectorId, 48) ?? "custom";
      const sourceLabel = str(body.sourceLabel, 64);
      const textBody = str(body.text, 4000) ?? "";
      const dedupKey = str(body.dedupKey, 128);
      const result = this.assistant.ingestConnectorEvent({
        connectorId,
        sourceLabel,
        text: textBody,
        urgent: body.urgent === true,
        dedupKey,
      });
      sendJson(res, 200, result);
      return;
    }
    if (path === "/v1/assistant/web-search") {
      if (req.method === "GET") {
        sendJson(res, 200, this.config.webSearch().view);
        return;
      }
      if (req.method === "POST") {
        let body: Record<string, unknown>;
        try {
          body = (await readJson(req, 32 * 1024)) ?? {};
        } catch (err) {
          sendError(res, 400, "bad_request", (err as Error).message);
          return;
        }
        try {
          const actorName = auth === "admin" ? "admin" : auth.name;
          const view = this.config.saveWebSearch(
            {
              order: Array.isArray(body.order) || typeof body.order === "string" ? (body.order as string[] | string) : undefined,
              fetchMode: typeof body.fetchMode === "string" ? body.fetchMode : undefined,
              keys: body.keys && typeof body.keys === "object" && !Array.isArray(body.keys)
                ? (body.keys as Record<string, string | null | undefined>)
                : undefined,
            },
            actorName,
          );
          this.events.record({ kind: "config", level: "info", msg: `${actorName}: updated assistant web search settings` });
          sendJson(res, 200, view);
        } catch (err) {
          if (err instanceof ConfigError) sendError(res, err.status, err.code, err.message);
          else sendError(res, 500, "internal", (err as Error).message);
        }
        return;
      }
    }
    const rm = /^\/v1\/assistant\/reminders\/([A-Za-z0-9_-]{1,40})$/.exec(path);
    if (rm && req.method === "DELETE") {
      if (!this.assistant.cancelReminder(rm[1]!)) sendError(res, 404, "not_found", "没有这个提醒");
      else sendJson(res, 200, { ok: true });
      return;
    }
    sendError(res, 404, "not_found", "not found");
  }

  /** The relay's own call to a computer (used by the assistant and range stream proxy). */
  callHost<M extends RpcMethod>(
    to: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<RpcResult<M>> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
        return;
      }
      if (OWNER_OPERATIONS.has(method)) {
        reject(new HostCallError({ code: "forbidden", message: "仅已配对的操控端可以执行此操作" }));
        return;
      }
      const target = this.hostConns.get(to);
      if (!target || target.device.kind !== "host") {
        this.rpcEvent({ method, from: "relay", target: to, params, t0: Date.now() }, { code: "offline", message: "这台电脑现在不在线" });
        reject(new HostCallError({ code: "offline", message: "这台电脑现在不在线" }));
        return;
      }
      const id = this.nextRpcId();
      const t0 = Date.now();
      let onAbort: (() => void) | undefined;
      const cleanupAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = undefined;
        }
      };
      const timer = setTimeout(() => {
        cleanupAbort();
        this.pending.delete(id);
        this.rpcEvent({ method, from: "relay", target: to, params, t0 }, { code: "timeout", message: "电脑端没有及时回应" });
        reject(new HostCallError({ code: "timeout", message: "电脑端没有及时回应" }));
      }, timeoutMs ?? this.opts.rpcTimeoutMs ?? 30_000);
      if (signal) {
        onAbort = () => {
          cleanupAbort();
          clearTimeout(timer);
          this.pending.delete(id);
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, {
        caller: {
          resolve: (v: unknown) => {
            cleanupAbort();
            resolve(v as RpcResult<M>);
          },
          reject: (err: unknown) => {
            cleanupAbort();
            reject(err);
          },
        },
        callerId: id,
        target: to,
        targetConn: target,
        timer,
        method,
        from: "relay",
        params,
        t0,
      });
      this.send(target, { type: "rpc", id, from: "relay", method, params });
    });
  }

  /**
   * One recording to text. Logged with sizes, timings and the service; never the audio or the text.
   * Limits: TRANSCRIBE_LIMITS (size, length, per-device rate and parallel requests).
   */
  private async handleTranscribe(req: IncomingMessage, res: ServerResponse, url: URL, device: Device, target: TranscribeTarget | { reason: string }): Promise<void> {
    const note = (level: LogLevel, msg: string, data?: Record<string, unknown>) => this.events.record({ kind: "transcribe", level, msg: `"${device.name}": ${msg}`, device: device.id, data });
    const refuse = (status: number, code: RpcError["code"], message: string) => {
      // The rest of a refused upload is not read: close the connection once the answer is out.
      res.setHeader("Connection", "close");
      res.on("finish", () => req.destroy());
      sendError(res, status, code, message);
    };
    if ("reason" in target) {
      note("info", `not available: ${target.reason}`);
      refuse(503, "unsupported", target.reason);
      return;
    }
    const type = audioType(req.headers["content-type"]);
    if (!type) {
      refuse(400, "bad_request", "需要录音本身作为请求体，Content-Type 是 audio/webm、audio/wav、audio/mp4 等");
      return;
    }
    const declared = Number(req.headers["content-length"]);
    if (declared > TRANSCRIBE_LIMITS.maxBytes) {
      note("warn", `refused ${declared} bytes (over ${TRANSCRIBE_LIMITS.maxBytes})`);
      refuse(413, "bad_request", `录音太大（最多 ${Math.round(TRANSCRIBE_LIMITS.maxBytes / 1024 / 1024)} MB）`);
      return;
    }
    const release = this.dictation.take(device.id);
    if (typeof release !== "function") {
      note("warn", `rate limited: ${release.reason}`);
      refuse(429, "forbidden", release.reason);
      return;
    }
    const t0 = Date.now();
    try {
      const audio = await readBody(req, TRANSCRIBE_LIMITS.maxBytes);
      if (!audio) {
        note("warn", `refused an upload over ${TRANSCRIBE_LIMITS.maxBytes} bytes`);
        refuse(413, "bad_request", `录音太大（最多 ${Math.round(TRANSCRIBE_LIMITS.maxBytes / 1024 / 1024)} MB）`);
        return;
      }
      if (!audio.length) {
        sendError(res, 400, "bad_request", "录音是空的");
        return;
      }
      const clientMs = Number(url.searchParams.get("durationMs"));
      const audioMs = wavDurationMs(audio) ?? (Number.isFinite(clientMs) && clientMs > 0 ? Math.round(clientMs) : undefined);
      if (audioMs !== undefined && audioMs > TRANSCRIBE_LIMITS.maxSeconds * 1000) {
        note("warn", `refused ${Math.round(audioMs / 1000)} s of audio (over ${TRANSCRIBE_LIMITS.maxSeconds} s)`);
        sendError(res, 413, "bad_request", `录音太长（最多 ${TRANSCRIBE_LIMITS.maxSeconds} 秒）`);
        return;
      }
      const language = url.searchParams.get("language")?.trim() || undefined;
      const r = await transcribe(target, audio, type, { language });
      const data = { provider: r.provider, model: r.model, type, bytes: audio.length, audioMs, ms: r.ms, totalMs: Date.now() - t0, chars: Array.from(r.text).length, language: r.language ?? "auto" };
      note(r.ms > 8000 ? "warn" : "info", `${r.provider}/${r.model} ${Math.round(audio.length / 1024)} KB${audioMs !== undefined ? ` ${(audioMs / 1000).toFixed(1)} s` : ""} -> ${data.chars} chars in ${r.ms} ms`, data);
      sendJson(res, 200, r satisfies TranscribeResult);
    } catch (e) {
      const status = e instanceof TranscribeError ? e.status : 500;
      const message = e instanceof Error ? e.message : String(e);
      note("warn", `${target.provider}/${target.model} failed after ${Date.now() - t0} ms: ${message}`, { provider: target.provider, model: target.model, status, ms: Date.now() - t0 });
      sendError(res, status, status === 504 ? "timeout" : "internal", status === 500 ? "语音识别出错了" : message);
    } finally {
      release();
    }
  }

  /** One line per forwarded call that changed something or failed; reads that work are not worth a row. */
  private rpcEvent(p: { method: string; from: string; target: string; params: unknown; t0: number }, error?: RpcError): void {
    if (!error && !MUTATING.has(p.method)) return;
    const from = p.from === "relay" ? "assistant" : (this.store.getDevice(p.from)?.name ?? p.from);
    const to = this.store.getDevice(p.target)?.name ?? p.target;
    const errCode = error && typeof error.code === "string" && error.code ? error.code : "internal";
    const errMsg = error && !privateRpcPayload(p.method) && typeof error.message === "string" ? error.message.slice(0, 200) : "";
    this.events.record({
      kind: "rpc",
      level: error ? (errCode === "internal" || errCode === "timeout" || errCode === "offline" ? "warn" : "info") : "info",
      msg: `${p.method} ${from} -> ${to} ${error ? `${errCode}: ${errMsg}` : "ok"} ${Date.now() - p.t0}ms`,
      device: p.target,
      data: rpcSummary(p.method, p.params),
    });
  }

  private logQuery(q: URLSearchParams) { return buildEventLogQuery(q, this.store); }

  /** What the control panel shows at the top: health and how the relay is set up (never keys). */
  private overview() {
    this.sweepJoins();
    const devices = this.devices();
    const deviceNames = new Map(devices.map((d) => [d.id, d.name]));
    const agents = this.allAgents();
    const a = this.eff;
    const live = this.eff.live;
    const dayAgo = Date.now() - 86_400_000;
    const last24h = this.store.troubleSince(dayAgo);
    const assistant = this.assistant.state();
    const hostOf = (u: string) => {
      try {
        return new URL(u).host;
      } catch {
        return "";
      }
    };
    const host = [...new Set((a?.targets ?? []).map((t) => hostOf(t.baseUrl)).filter(Boolean))].join(", ");
    const joins: JoinRequest[] = [];
    for (const j of this.joins.values()) {
      if (j.state === "pending") joins.push(j.req);
    }
    return {
      version: VERSION,
      uiVersion: this.releases.activeUiVersion() ?? VERSION,
      protocol: PROTOCOL_VERSION,
      startedAt: STARTED,
      devices: devices.length,
      online: devices.filter((d) => d.online).length,
      agents: agents.filter((x) => !x.isShell).length,
      agentList: agents.map((ag) => ({ ...ag, deviceName: deviceNames.get(ag.deviceId) ?? ag.deviceId })),
      joins,
      assistant: {
        ready: assistant.ready,
        models: this.opts.llm ? ["test"] : (a?.targets ?? []).map((t) => `${t.provider}:${t.model}`),
        endpoint: host,
        confirm: this.assistant.confirmMode(),
        busy: assistant.busy,
      },
      voice: live?.apiKey ? { provider: live.provider ?? "moss-live", model: live.model, ...(live.voice ? { voice: live.voice } : {}), endpoint: hostOf(live.url) } : null,
      last24h,
      actions: assistant.items.filter((i) => i.action)
        .slice(-30)
        .reverse()
        .map((i) => i.action),
    };
  }

  private *allConns(audience: "all" | "viewers" = "all"): IterableIterator<Conn> {
    if (audience === "all") yield* this.hostConns.values();
    for (const set of this.viewerConns.values()) yield* set;
  }

  private onlineDeviceCount(): number {
    return this.hostConns.size + this.viewerConns.size;
  }

  private latestViewerConn(deviceId: string): Conn | undefined {
    const set = this.viewerConns.get(deviceId);
    if (!set || set.size === 0) return undefined;
    let last: Conn | undefined;
    for (const c of set) last = c;
    return last;
  }

  private toViewers(frame: ServerFrame): void {
    this.broadcast(frame, undefined, "viewers");
  }

  private sendToViewerDevices(deviceIds: readonly string[], frame: ServerFrame): void {
    if (deviceIds.length === 0) return;
    let data: string | undefined;
    const sent = new Set<Conn>();
    for (const deviceId of deviceIds) {
      const conns = this.viewerConns.get(deviceId);
      if (!conns || conns.size === 0) continue;
      for (const c of conns) {
        if (sent.has(c) || c.ws.readyState !== WebSocket.OPEN) continue;
        sent.add(c);
        if (data === undefined) data = JSON.stringify(frame);
        this.sendData(c, data, frame.type);
      }
    }
  }

  private async handleTea(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
    auth: Device | "admin" | null,
  ): Promise<void> {
    if (!auth || (auth !== "admin" && auth.kind !== "viewer")) {
      sendError(res, 401, "unauthorized", "伙伴接口仅允许已配对的客户端设备访问");
      return;
    }
    try {
      if (path === "/v1/tea/federation/local-info" && req.method === "GET") {
        sendJson(res, 200, this.getTeaFederationLocalInfo(req));
        return;
      }

      if (path === "/v1/tea/federation/config") {
        if (req.method === "GET") {
          sendJson(res, 200, this.getTeaFederationLocalInfo(req));
          return;
        }
        if (req.method === "PUT") {
          if (!canMutateTeaFederationConfig(auth, this.store.getPrimaryViewerDeviceId())) {
            sendError(res, 403, "forbidden", "仅管理员或主设备可修改全局会合中继配置");
            return;
          }
          const body = (await readJson(req, 16 * 1024)) ?? {};
          const rawHub = typeof body.federationHubUrl === "string" ? body.federationHubUrl : "";
          const ownUrl = normalizeTeaRelayBaseUrl(this.opts.publicUrl || this.publicUrl(req));
          const validatedHub = await validateFederationHubConfigUrl(rawHub, ownUrl, {
            allowLoopbackForTest: this.opts.federationAllowLoopback,
          });
          this.store.putSetting("tea.federation_hub_url", validatedHub);
          const nextInfo: TeaFederationConfigResponse = this.getTeaFederationLocalInfo(req);
          sendJson(res, 200, nextInfo);
          return;
        }
      }

      if (auth === "admin") {
        sendError(res, 401, "unauthorized", "伙伴接口仅允许已配对的客户端设备访问");
        return;
      }
      if (path === "/v1/tea/identity" && req.method === "POST") {
        const body = (await readJson(req, 32 * 1024)) ?? {};
        const out = this.tea.registerIdentityAndBindDevice({
          deviceId: auth.id,
          accountId: typeof body.accountId === "string" ? body.accountId : undefined,
          displayName: typeof body.displayName === "string" ? body.displayName : undefined,
          fallbackDisplayName: auth.name,
          avatarId: typeof body.avatarId === "string" ? body.avatarId : undefined,
          statusText: typeof body.statusText === "string" ? body.statusText : undefined,
          specialties: Array.isArray(body.specialties) ? body.specialties.filter((x): x is string => typeof x === "string") : undefined,
          bio: typeof body.bio === "string" ? body.bio : undefined,
          signPublicKey: String(body.signPublicKey ?? ""),
          dhPublicKey: String(body.dhPublicKey ?? ""),
          proofSignature: String(body.proofSignature ?? ""),
        });
        sendJson(res, 200, out);
        return;
      }

      if (path === "/v1/tea/identity" && req.method === "PATCH") {
        const body = (await readJson(req, 8 * 1024)) ?? {};
        const { identity, notifyDevices } = this.tea.updateIdentityProfile(auth.id, {
          ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
          ...(body.statusText !== undefined ? { statusText: body.statusText } : {}),
          ...(body.avatarId !== undefined ? { avatarId: body.avatarId } : {}),
          ...(body.specialties !== undefined ? { specialties: body.specialties } : {}),
          ...(body.bio !== undefined ? { bio: body.bio } : {}),
        });
        this.sendToViewerDevices(notifyDevices, {
          type: "tea_event",
          event: { kind: "profile_updated", identityId: identity.identityId },
        });
        sendJson(res, 200, { identity });
        return;
      }

      if (path === "/v1/tea/identity/reset" && req.method === "POST") {
        const body = (await readJson(req, 8 * 1024)) ?? {};
        const result = this.tea.resetAccountIdentity(auth.id, {
          accountId: typeof body.accountId === "string" ? body.accountId : undefined,
          confirmReset: body.confirmReset,
        });
        const notifyResetDevices = new Set<string>(result.accountDevices);
        for (const onlineViewerId of this.viewerConns.keys()) {
          if (!result.otherAccountBoundDevices.has(onlineViewerId)) {
            notifyResetDevices.add(onlineViewerId);
          }
        }
        this.sendToViewerDevices([...notifyResetDevices], {
          type: "tea_event",
          event: {
            kind: "identity_reset",
            accountId: result.accountId,
            byDeviceId: auth.id,
            resetAt: result.resetAt,
          },
        });
        for (const item of result.peerRemovedNotifications) {
          this.sendToViewerDevices(item.targetDevices, {
            type: "tea_event",
            event: {
              kind: "peer_removed",
              peerIdentityId: item.peerIdentityId,
              ...(item.roomId ? { roomId: item.roomId } : {}),
            },
          });
          if (item.roomId) {
            this.sendToViewerDevices(item.targetDevices, {
              type: "tea_room_update",
              roomId: item.roomId,
              reason: "member_left",
            });
          }
        }
        for (const grpItem of result.groupMemberLeftNotifications) {
          this.sendToViewerDevices(grpItem.targetDevices, {
            type: "tea_room_update",
            roomId: grpItem.roomId,
            reason: "member_left",
          });
        }
        sendJson(res, 200, { ok: true, accountId: result.accountId, cleared: result.cleared });
        return;
      }

      if (path.startsWith("/v1/share/") && await handleShareAuthzHttp({ req, res, path, url, auth, shareAuthz: this.shareAuthz, readJson, sendJson, broadcastShareFrame: (f) => this.sendToViewerDevices([...this.viewerConns.keys()], f as unknown as ServerFrame) })) return;
      if (path.startsWith("/v1/tea/device-grants/")) {
        const handled = await handleTeaDeviceGrantHttp({
          req, res, path, auth, grants: this.tea.deviceGrants,
          requireBoundIdentity: (id) => this.tea.requireBoundIdentity(id),
          onlineViewerDeviceIds: () => new Set([...this.viewerConns.entries()].filter(([, s]) => s.size > 0).map(([id]) => id)),
          sendToViewerDevices: (ids, frame) => this.sendToViewerDevices(ids, frame), readJson, sendJson,
        });
        if (handled) return;
      }
      if (path === "/v1/tea/vault") {
        if (req.method === "GET") { sendJson(res, 200, this.tea.getVault(auth.id, url.searchParams.get("accountId") ?? undefined)); return; }
        if (req.method === "PUT" || req.method === "POST") {
          const body = (await readJson(req, 96 * 1024)) ?? {};
          const { vault, notifyDevices, otherAccountBoundDevices } = this.tea.putVault(auth.id, {
            accountId: typeof body.accountId === "string" ? body.accountId : undefined,
            identityId: String(body.identityId ?? ""), version: Number(body.version ?? 1),
            salt: String(body.salt ?? ""), iv: String(body.iv ?? ""), ciphertext: String(body.ciphertext ?? ""), aad: String(body.aad ?? ""),
            kdf: typeof body.kdf === "string" ? body.kdf : undefined,
            kdfIterations: typeof body.kdfIterations === "number" ? body.kdfIterations : undefined,
          });
          const targets = new Set<string>(notifyDevices);
          for (const onlineViewerId of this.viewerConns.keys()) {
            if (onlineViewerId !== auth.id && !otherAccountBoundDevices.has(onlineViewerId)) targets.add(onlineViewerId);
          }
          this.sendToViewerDevices([...targets], {
            type: "tea_event",
            event: { kind: "vault_updated", accountId: vault.accountId, identityId: vault.identityId, version: vault.version, byDeviceId: auth.id },
          });
          sendJson(res, 200, { vault });
          return;
        }
      }

      if (path === "/v1/tea/bootstrap" && req.method === "GET") {
        const caller = this.tea.getBoundIdentityForDevice(auth.id);
        if (caller) {
          await this.syncFederatedUpdatesForIdentity(caller.identityId).catch(() => {});
        }
        sendJson(res, 200, this.tea.getBootstrap(auth.id));
        return;
      }

      if (path === "/v1/tea/peers" && req.method === "GET") {
        const caller = this.tea.requireBoundIdentity(auth.id);
        const onlineDeviceIds = new Set(this.devices().filter((d) => d.online).map((d) => d.id));
        const specialty = url.searchParams.get("specialty")?.trim().toLowerCase() ?? "";
        let peers = this.tea.listPeersForIdentity(caller.identityId, onlineDeviceIds);
        if (specialty) {
          peers = peers.filter(
            (p) =>
              p.specialties.some((s) => s.toLowerCase().includes(specialty)) ||
              (p.bio?.toLowerCase().includes(specialty) ?? false) ||
              p.displayName.toLowerCase().includes(specialty),
          );
        }
        sendJson(res, 200, { peers });
        return;
      }

      if (path === "/v1/tea/consults") {
        const caller = this.tea.requireBoundIdentity(auth.id);
        if (req.method === "GET") {
          const consults = this.tea.listPeerConsultsForIdentity(caller.identityId);
          sendJson(res, 200, { consults });
          return;
        }
        if (req.method === "POST") {
          const body = (await readJson(req, 16 * 1024)) ?? {};
          const rawQ = typeof body.question === "string" ? body.question : "";
          const safeQ = redactTeaConsultSecrets(rawQ);
          const peerIdentityId = typeof body.peerIdentityId === "string" ? body.peerIdentityId.trim() : undefined;
          const peerName = typeof body.peerName === "string" ? body.peerName.trim() : undefined;
          const waitMs = typeof body.waitMs === "number" ? body.waitMs : 0;
          const result = await this.executePeerConsult({
            requesterIdentityId: caller.identityId,
            ...(peerIdentityId ? { peerIdentityId } : {}),
            ...(peerName ? { peerName } : {}),
            question: safeQ,
            waitMs,
          });
          const primaryOwnerId = this.tea.getPrimaryIdentity()?.identityId ?? null;
          if (primaryOwnerId && caller.identityId === primaryOwnerId) {
            this.ownerActivity.record({
              surface: "tea",
              kind: "im_message",
              label: "伙伴请教",
              deviceId: auth.id,
              deviceName: auth.name,
            });
          }
          sendJson(res, 200, { consult: result });
          return;
        }
      }

      const consultReplyMatch = /^\/v1\/tea\/consults\/([^/]+)\/reply$/.exec(path);
      if (consultReplyMatch && req.method === "POST") {
        const caller = this.tea.requireBoundIdentity(auth.id);
        const consultId = decodeURIComponent(consultReplyMatch[1]!);
        const body = (await readJson(req, 16 * 1024)) ?? {};
        const safeReply = redactTeaConsultSecrets(typeof body.reply === "string" ? body.reply : "");
        const { record, notifyDevices } = this.tea.answerPeerConsult(consultId, caller.identityId, safeReply);
        this.sendToViewerDevices(notifyDevices, {
          type: "tea_event",
          event: {
            kind: "peer_consult_reply",
            consultId: record.consultId,
            roomId: record.roomId,
            requesterIdentityId: record.requesterIdentityId,
            responderIdentityId: record.targetIdentityId,
            responderDisplayName: record.targetDisplayName,
            reply: record.reply ?? "",
            repliedAt: record.repliedAt ?? Date.now(),
          },
        });
        sendJson(res, 200, { consult: record });
        return;
      }

      const peerMatch = /^\/v1\/tea\/peers\/([^/]+)$/.exec(path);
      if (peerMatch && (req.method === "PATCH" || req.method === "POST")) {
        const peerId = decodeURIComponent(peerMatch[1]!);
        const body = (await readJson(req, 8 * 1024)) ?? {};
        if (typeof body.pinned !== "boolean") {
          sendError(res, 400, "bad_request", "pinned 需要是布尔值");
          return;
        }
        const { peer, notifyDevices } = this.tea.setPeerPinned(auth.id, peerId, body.pinned);
        this.sendToViewerDevices(notifyDevices, {
          type: "tea_event",
          event: { kind: "peer_updated", peerIdentityId: peerId, pinned: peer.pinned },
        });
        sendJson(res, 200, { peer });
        return;
      }
      if (peerMatch && req.method === "DELETE") {
        const peerId = decodeURIComponent(peerMatch[1]!);
        const caller = this.tea.requireBoundIdentity(auth.id);
        const removed = this.tea.removePeer(auth.id, peerId);
        // Push peer_removed to caller's devices (removing peerId) and peer's devices (removing caller.identityId).
        const callerDevices = this.tea.devicesForIdentities([caller.identityId]);
        const peerDevices = this.tea.devicesForIdentities([peerId]);
        this.sendToViewerDevices(callerDevices, {
          type: "tea_event",
          event: { kind: "peer_removed", peerIdentityId: peerId, roomId: removed.roomId },
        });
        this.sendToViewerDevices(peerDevices, {
          type: "tea_event",
          event: { kind: "peer_removed", peerIdentityId: caller.identityId, roomId: removed.roomId },
        });
        this.sendToViewerDevices(removed.notifyDevices, {
          type: "tea_room_update",
          roomId: removed.roomId,
          reason: "member_left",
        });
        sendJson(res, 200, { ok: true, roomId: removed.roomId });
        return;
      }

      if (path === "/v1/tea/invites" && req.method === "POST") {
        const body = (await readJson(req, 64 * 1024)) ?? {};
        const kind: TeaInviteKind = body.kind === "group" ? "group" : "dm";
        const roomId = typeof body.roomId === "string" ? body.roomId : undefined;
        const ttlMs = typeof body.ttlMs === "number" ? body.ttlMs : undefined;
        const handshakeMac = typeof body.handshakeMac === "string" ? body.handshakeMac : "";
        const localInfo = this.getTeaFederationLocalInfo(req);

        // Local/private Relay with a configured public Zero-Knowledge Rendezvous Hub:
        // transparently issue a globally clickable invite through the Hub using client-signed proofs.
        if (
          localInfo.isLocalOrPrivate &&
          localInfo.federationHubUrl &&
          typeof body.hubInviteProof === "string" &&
          body.delegationCert &&
          typeof body.delegationCert === "object"
        ) {
          const caller = this.tea.requireBoundIdentity(auth.id);
          const kp = this.tea.getOrCreateFederationKeyPair();
          const delegationCert = body.delegationCert as TeaFederationDelegationCert;
          this.tea.saveLocalIdentityDelegation(caller.identityId, kp.signPublicKey, delegationCert);

          let groupTitle: string | undefined;
          let initialSenderKeys: Array<{ keyEpoch: number; wraps: TeaSenderKeyWrapEnvelope[] }> | undefined;
          if (kind === "group") {
            if (!roomId) {
              throw new TeaHttpError(400, "room_id_required", "群聊邀请需要指定 roomId");
            }
            const grp = this.tea.getLocalGroupRoomForHubPublish(auth.id, roomId);
            groupTitle = grp.room.title;
            initialSenderKeys = grp.creatorWrapsByEpoch;
          }

          const hubResp = await federationFetchJson<
            TeaInviteCreated & { hubBaseUrl?: string; hubFederationSignPublicKey?: string }
          >({
            targetRelayUrl: localInfo.federationHubUrl,
            method: "POST",
            pathWithQuery: "/v1/tea/federation/hub/invites",
            body: {
              creator: caller,
              kind,
              ...(roomId ? { roomId } : {}),
              ...(groupTitle ? { roomTitle: groupTitle } : {}),
              ...(ttlMs !== undefined ? { ttlMs } : {}),
              handshakeMac,
              hubInviteProof: body.hubInviteProof,
              delegationCert,
              creatorHomeRelayUrl: "",
              timestampMs: Number(body.timestampMs ?? 0),
              nonce: typeof body.nonce === "string" ? body.nonce : "",
              ...(initialSenderKeys && initialSenderKeys.length > 0 ? { initialSenderKeys } : {}),
            },
            signer: kp,
            allowLoopbackForTest: this.opts.federationAllowLoopback,
            activeControllers: this.teaFedActiveControllers,
          });

          const hubBaseUrl = normalizeTeaRelayBaseUrl(hubResp.hubBaseUrl || localInfo.federationHubUrl) ?? localInfo.federationHubUrl;
          const hubFedPubKey = typeof hubResp.hubFederationSignPublicKey === "string" ? hubResp.hubFederationSignPublicKey : "";
          if (hubBaseUrl && hubFedPubKey) {
            this.teaFedHubPubKeyCache.set(hubBaseUrl, hubFedPubKey);
          }
          this.tea.recordHubInviteWatch({
            hubRelayUrl: hubBaseUrl,
            memberIdentityId: caller.identityId,
            hubFederationPubKey: hubFedPubKey,
            delegationCert,
            expiresAt: hubResp.expiresAt,
          });
          if (kind === "group" && roomId && hubFedPubKey) {
            this.tea.markRoomOriginRelay(roomId, hubBaseUrl, hubFedPubKey);
          }
          this.ensureTeaFederationPollLoop();
          sendJson(res, 200, {
            token: hubResp.token,
            kind: hubResp.kind,
            ...(hubResp.roomId ? { roomId: hubResp.roomId } : {}),
            ...(hubResp.roomTitle ? { roomTitle: hubResp.roomTitle } : {}),
            handshakeMac: hubResp.handshakeMac,
            createdAt: hubResp.createdAt,
            expiresAt: hubResp.expiresAt,
            ttlMs: hubResp.ttlMs,
            hubRelayUrl: hubBaseUrl,
            creator: caller,
          });
          return;
        }

        const invite = this.tea.createInvite(auth.id, {
          kind,
          roomId,
          ttlMs,
          handshakeMac,
        });
        sendJson(res, 200, {
          ...invite,
          ...(localInfo.isLocalOrPrivate && !localInfo.federationHubUrl ? { localOnlyWarning: true } : {}),
        });
        return;
      }

      if (path === "/v1/tea/invites/remote-preview" && req.method === "POST") {
        const body = (await readJson(req, 16 * 1024)) ?? {};
        const remoteRelayUrl = typeof body.remoteRelayUrl === "string" ? body.remoteRelayUrl : "";
        const token = typeof body.token === "string" ? body.token.trim() : "";
        if (!token || !/^[A-Za-z0-9_-]{12,96}$/.test(token)) {
          throw new TeaHttpError(400, "invalid_token", "邀请链接口令格式无效");
        }
        const localInfo = this.getTeaFederationLocalInfo(req);
        const ownReqUrl = normalizeTeaRelayBaseUrl(this.publicUrl(req));
        const normRemote = normalizeTeaRelayBaseUrl(remoteRelayUrl);
        const isSelfTarget = Boolean(
          normRemote &&
            ((localInfo.publicBaseUrl && isSameTeaRelayBaseUrl(normRemote, localInfo.publicBaseUrl)) ||
              (ownReqUrl && isSameTeaRelayBaseUrl(normRemote, ownReqUrl)) ||
              this.tea.hasLocalInviteToken(token)),
        );
        if (isSelfTarget) {
          sendJson(res, 200, this.tea.previewInvite(token));
          return;
        }
        const validated = await validateFederationRelayUrl(remoteRelayUrl, {
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          purpose: "remote_invite",
        });
        const preview = await federationFetchJson<TeaInvitePreview>({
          targetRelayUrl: validated.normalizedUrl,
          method: "GET",
          pathWithQuery: `/v1/tea/federation/invites/${encodeURIComponent(token)}`,
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          activeControllers: this.teaFedActiveControllers,
        });
        if (preview.federationSignPublicKey === localInfo.federationSignPublicKey) {
          sendJson(res, 200, this.tea.previewInvite(token));
          return;
        }
        sendJson(res, 200, {
          ...preview,
          homeRelayUrl: normalizeTeaRelayBaseUrl(preview.homeRelayUrl) ?? validated.normalizedUrl,
        });
        return;
      }

      if (path === "/v1/tea/invites/remote-accept" && req.method === "POST") {
        const body = (await readJson(req, 64 * 1024)) ?? {};
        const caller = this.tea.requireBoundIdentity(auth.id);
        const remoteRelayUrl = typeof body.remoteRelayUrl === "string" ? body.remoteRelayUrl : "";
        const token = typeof body.token === "string" ? body.token.trim() : "";
        const acceptProof = typeof body.acceptProof === "string" ? body.acceptProof : "";
        const delegationCert = body.delegationCert as TeaFederationDelegationCert | undefined;
        const timestampMs = Number(body.timestampMs ?? 0);
        const nonce = typeof body.nonce === "string" ? body.nonce : "";
        if (!token || !/^[A-Za-z0-9_-]{12,96}$/.test(token)) {
          throw new TeaHttpError(400, "invalid_token", "邀请链接口令格式无效");
        }
        const localInfo = this.getTeaFederationLocalInfo(req);
        const ownReqUrl = normalizeTeaRelayBaseUrl(this.publicUrl(req));
        const normRemote = normalizeTeaRelayBaseUrl(remoteRelayUrl);
        const isSelfTarget = Boolean(
          normRemote &&
            ((localInfo.publicBaseUrl && isSameTeaRelayBaseUrl(normRemote, localInfo.publicBaseUrl)) ||
              (ownReqUrl && isSameTeaRelayBaseUrl(normRemote, ownReqUrl)) ||
              this.tea.hasLocalInviteToken(token)),
        );
        if (isSelfTarget) {
          const result = this.tea.acceptInvite(auth.id, token);
          const targetDevices = this.tea.devicesForIdentities(result.affectedIdentityIds);
          this.sendToViewerDevices(targetDevices, {
            type: "tea_room_update",
            roomId: result.room.id,
            reason: result.inviteKind === "dm" ? "peer_accepted" : "member_joined",
          });
          this.sendToViewerDevices(targetDevices, {
            type: "tea_event",
            event: {
              kind: "invite_consumed",
              roomId: result.room.id,
              inviteKind: result.inviteKind,
              peerIdentityId: result.peer.identityId,
            },
          });
          sendJson(res, 200, { room: result.room, peer: result.peer });
          return;
        }
        if (!acceptProof || !delegationCert || typeof delegationCert !== "object") {
          throw new TeaHttpError(400, "invalid_federation_accept", "缺少有效的跨中继接受签名或委托证明");
        }

        const validated = await validateFederationRelayUrl(remoteRelayUrl, {
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          purpose: "remote_invite",
        });
        const kp = this.tea.getOrCreateFederationKeyPair();
        const acceptorRelayUrl = localInfo.isLocalOrPrivate ? "" : localInfo.publicBaseUrl;

        const remoteResp = await federationFetchJson<{
          room: TeaRoomSummary;
          peer: TeaPublicIdentity;
          originRelayUrl?: string;
          originFederationSignPublicKey: string;
        }>({
          targetRelayUrl: validated.normalizedUrl,
          method: "POST",
          pathWithQuery: `/v1/tea/federation/invites/${encodeURIComponent(token)}/accept`,
          body: {
            acceptor: caller,
            acceptProof,
            delegationCert,
            acceptorRelayUrl,
            timestampMs,
            nonce,
          },
          signer: kp,
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          activeControllers: this.teaFedActiveControllers,
        });

        if (remoteResp.originFederationSignPublicKey === kp.signPublicKey) {
          throw new TeaHttpError(400, "self_federation_forbidden", "不能与当前中继自身建立跨中继会话");
        }

        const canonicalOrigin =
          normalizeTeaRelayBaseUrl(remoteResp.originRelayUrl) ?? validated.normalizedUrl;
        const recorded = this.tea.recordAcceptedRemoteRoom(auth.id, {
          remoteRelayUrl: canonicalOrigin,
          remoteFederationPubKey: remoteResp.originFederationSignPublicKey,
          room: remoteResp.room,
          peer: remoteResp.peer,
          localDelegationCert: delegationCert,
          localFederationPubKey: kp.signPublicKey,
        });

        const targetDevices = this.tea.devicesForIdentities(recorded.affectedLocalIdentityIds);
        this.sendToViewerDevices(targetDevices, {
          type: "tea_room_update",
          roomId: recorded.room.id,
          reason: recorded.room.kind === "dm" ? "peer_accepted" : "member_joined",
        });
        this.sendToViewerDevices(targetDevices, {
          type: "tea_event",
          event: {
            kind: "invite_consumed",
            roomId: recorded.room.id,
            inviteKind: recorded.room.kind,
            peerIdentityId: recorded.peer.identityId,
          },
        });
        this.ensureTeaFederationPollLoop();
        sendJson(res, 200, { room: recorded.room, peer: recorded.peer });
        return;
      }

      const acceptMatch = /^\/v1\/tea\/invites\/([^/]+)\/accept$/.exec(path);
      if (acceptMatch && req.method === "POST") {
        const token = decodeURIComponent(acceptMatch[1]!);
        const result = this.tea.acceptInvite(auth.id, token);
        const targetDevices = this.tea.devicesForIdentities(result.affectedIdentityIds);
        this.sendToViewerDevices(targetDevices, {
          type: "tea_room_update",
          roomId: result.room.id,
          reason: result.inviteKind === "dm" ? "peer_accepted" : "member_joined",
        });
        this.sendToViewerDevices(targetDevices, {
          type: "tea_event",
          event: {
            kind: "invite_consumed",
            roomId: result.room.id,
            inviteKind: result.inviteKind,
            peerIdentityId: result.peer.identityId,
          },
        });
        sendJson(res, 200, { room: result.room, peer: result.peer });
        return;
      }

      const invMatch = /^\/v1\/tea\/invites\/([^/]+)$/.exec(path);
      if (invMatch) {
        const token = decodeURIComponent(invMatch[1]!);
        if (req.method === "GET") {
          sendJson(res, 200, this.tea.previewInvite(token));
          return;
        }
        if (req.method === "DELETE") {
          this.tea.revokeInvite(auth.id, token);
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (path === "/v1/tea/rooms" && req.method === "POST") {
        const body = (await readJson(req, 32 * 1024)) ?? {};
        const title = typeof body.title === "string" ? body.title : "";
        const memberIdentityIds = Array.isArray(body.memberIdentityIds)
          ? body.memberIdentityIds.filter((x): x is string => typeof x === "string")
          : [];
        const { room, affectedIdentityIds } = this.tea.createGroupRoom(auth.id, { title, memberIdentityIds });
        const targetDevices = this.tea.devicesForIdentities(affectedIdentityIds);
        this.sendToViewerDevices(targetDevices, {
          type: "tea_room_update",
          roomId: room.id,
          reason: "created",
        });
        sendJson(res, 200, { room });
        return;
      }

      const skMatch = /^\/v1\/tea\/rooms\/([^/]+)\/sender-keys$/.exec(path);
      if (skMatch && req.method === "POST") {
        const roomId = decodeURIComponent(skMatch[1]!);
        const body = (await readJson(req, 128 * 1024)) ?? {};
        const wraps = Array.isArray(body.wraps) ? (body.wraps as TeaSenderKeyWrapEnvelope[]) : [];
        const keyEpoch = Number(body.keyEpoch ?? 0);
        const caller = this.tea.requireBoundIdentity(auth.id);
        const { room, affectedIdentityIds } = this.tea.publishSenderKeys(auth.id, roomId, {
          keyEpoch,
          wraps,
        });
        const targetDevices = this.tea.devicesForIdentities(affectedIdentityIds);
        this.sendToViewerDevices(targetDevices, {
          type: "tea_room_update",
          roomId: room.id,
          reason: "sender_key_rotated",
        });
        void this.fanoutFederatedSenderKeys(roomId, caller.identityId, keyEpoch, wraps);
        sendJson(res, 200, { room });
        return;
      }

      const leaveMatch = /^\/v1\/tea\/rooms\/([^/]+)\/leave$/.exec(path);
      if (leaveMatch && req.method === "POST") {
        const roomId = decodeURIComponent(leaveMatch[1]!);
        const { affectedIdentityIds } = this.tea.leaveRoom(auth.id, roomId);
        const targetDevices = this.tea.devicesForIdentities(affectedIdentityIds);
        this.sendToViewerDevices(targetDevices, {
          type: "tea_room_update",
          roomId,
          reason: "member_left",
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      const msgMatch = /^\/v1\/tea\/rooms\/([^/]+)\/messages$/.exec(path);
      if (msgMatch) {
        const roomId = decodeURIComponent(msgMatch[1]!);
        if (req.method === "GET") {
          const sinceSeq = Number(url.searchParams.get("sinceSeq") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "200");
          const caller = this.tea.getBoundIdentityForDevice(auth.id);
          if (caller) {
            await this.pullFederatedRoomUpdates(roomId, caller.identityId).catch(() => {});
          }
          sendJson(res, 200, this.tea.listRoomMessages(auth.id, roomId, sinceSeq, limit));
          return;
        }
        if (req.method === "POST") {
          const body = (await readJson(req, 96 * 1024)) ?? {};
          // Zero-knowledge guardrail: strictly reject any plaintext body field.
          for (const forbiddenKey of TEA_FORBIDDEN_PLAINTEXT_FIELDS) {
            if (Object.hasOwn(body, forbiddenKey)) {
              sendJson(res, 400, {
                error: { code: "plaintext_forbidden", message: "中继严禁接收明文消息字段，请仅上传端到端密文信封" },
              });
              return;
            }
          }
          const { message, deduplicated, affectedIdentityIds } = this.tea.postEncryptedMessage(auth.id, roomId, {
            msgId: String(body.msgId ?? ""),
            kind: (body.kind as TeaMessageKind) ?? "dm",
            keyEpoch: typeof body.keyEpoch === "number" ? body.keyEpoch : 0,
            nonce: String(body.nonce ?? ""),
            ciphertext: String(body.ciphertext ?? ""),
            signature: String(body.signature ?? ""),
            aad: String(body.aad ?? ""),
          });
          if (!deduplicated) {
            const primaryOwnerId = this.tea.getPrimaryIdentity()?.identityId ?? null;
            if (primaryOwnerId && message.senderIdentityId === primaryOwnerId) {
              this.ownerActivity.record({
                surface: "tea",
                kind: "im_message",
                label: "伙伴消息",
                deviceId: auth.id,
                deviceName: auth.name,
              });
            }
            const targetDevices = this.tea.devicesForIdentities(affectedIdentityIds);
            this.sendToViewerDevices(targetDevices, {
              type: "tea_message",
              roomId,
              message,
            });
            void this.fanoutFederatedMessage(roomId, message);
          }
          sendJson(res, 200, { message, deduplicated });
          return;
        }
      }

      sendError(res, 404, "not_found", "not found");
    } catch (err) {
      if (err instanceof TeaHttpError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
  }

  private getTeaFederationLocalInfo(req?: IncomingMessage): TeaFederationLocalInfo {
    const kp = this.tea.getOrCreateFederationKeyPair();
    const savedHub = this.store.getSetting<string>("tea.federation_hub_url");
    const federationHubUrl =
      typeof savedHub === "string"
        ? savedHub
        : (normalizeTeaRelayBaseUrl(this.opts.teaFederationHubUrl) ?? "");

    let publicBaseUrl = "";
    let isLocalOrPrivate = true;
    if (this.opts.publicUrl !== undefined) {
      if (this.opts.publicUrl === "") {
        isLocalOrPrivate = true;
        publicBaseUrl = "";
      } else {
        const norm = normalizeTeaRelayBaseUrl(this.opts.publicUrl);
        if (norm && this.opts.federationAllowLoopback === true) {
          isLocalOrPrivate = false;
          publicBaseUrl = norm;
        } else if (norm && !isLocalOrPrivateTeaRelayUrl(norm)) {
          isLocalOrPrivate = false;
          publicBaseUrl = norm;
        }
      }
    } else if (req) {
      const candidate = normalizeTeaRelayBaseUrl(this.publicUrl(req));
      if (candidate && !isLocalOrPrivateTeaRelayUrl(candidate)) {
        isLocalOrPrivate = false;
        publicBaseUrl = candidate;
      }
    }

    return {
      federationSignPublicKey: kp.signPublicKey,
      publicBaseUrl,
      isLocalOrPrivate,
      federationHubUrl,
    };
  }

  private async handleTeaFederationS2S(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<void> {
    const ip = this.clientIp(req);
    if (this.teaFedRateLimiter.isRateLimited(ip)) {
      sendJson(res, 429, {
        error: { code: "rate_limited", message: "跨中继请求过于频繁，请稍后再试" },
      });
      return;
    }

    try {
      const localInfo = this.getTeaFederationLocalInfo(req);

      if (path === "/v1/tea/federation/info" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          federationSignPublicKey: localInfo.federationSignPublicKey,
          publicBaseUrl: localInfo.publicBaseUrl,
        });
        return;
      }

      const invPreviewMatch = /^\/v1\/tea\/federation\/invites\/([^/]+)$/.exec(path);
      if (invPreviewMatch && req.method === "GET") {
        const token = decodeURIComponent(invPreviewMatch[1]!);
        const preview = this.tea.previewInvite(token);
        const advertisedBase =
          localInfo.publicBaseUrl || normalizeTeaRelayBaseUrl(this.publicUrl(req)) || "";
        sendJson(res, 200, {
          ...preview,
          ...(advertisedBase ? { homeRelayUrl: advertisedBase } : {}),
          federationSignPublicKey: localInfo.federationSignPublicKey,
        });
        return;
      }

      const invAcceptMatch = /^\/v1\/tea\/federation\/invites\/([^/]+)\/accept$/.exec(path);
      if (invAcceptMatch && req.method === "POST") {
        const token = decodeURIComponent(invAcceptMatch[1]!);
        const buf = await readBody(req, TEA_FEDERATION_MAX_BODY_BYTES);
        if (!buf) {
          sendJson(res, 413, { error: { code: "payload_too_large", message: "请求体超出大小限制" } });
          return;
        }
        const bodyRaw = buf.toString("utf8");
        const verifiedAuth = verifyInboundFederationHttpRequest({
          headers: req.headers,
          method: "POST",
          pathWithQuery: `${path}${url.search}`,
          bodyRaw,
          consumeNonce: (pubKey, nonce, now) => this.tea.consumeFederationNonce(pubKey, nonce, now),
        });
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(bodyRaw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("not object");
          }
          body = parsed as Record<string, unknown>;
        } catch {
          throw new TeaHttpError(400, "invalid_json", "跨中继请求 JSON 格式无效");
        }
        assertNoForbiddenPlaintextFields(body);

        const originRelayUrl =
          localInfo.publicBaseUrl || normalizeTeaRelayBaseUrl(this.publicUrl(req)) || "";
        const result = this.tea.acceptFederatedInvite({
          token,
          originRelayUrl,
          acceptor: body.acceptor as {
            identityId: string;
            displayName: string;
            avatarId?: string;
            statusText?: string;
            specialties?: string[];
            bio?: string;
            signPublicKey: string;
            dhPublicKey: string;
          },
          acceptProof: typeof body.acceptProof === "string" ? body.acceptProof : "",
          delegationCert: body.delegationCert as TeaFederationDelegationCert,
          acceptorRelayUrl: typeof body.acceptorRelayUrl === "string" ? body.acceptorRelayUrl : "",
          acceptorRelayFedPubKey: verifiedAuth.remoteFedPubKey,
          timestampMs: Number(body.timestampMs ?? 0),
          nonce: typeof body.nonce === "string" ? body.nonce : "",
        });

        const targetDevices = this.tea.devicesForIdentities(result.affectedLocalIdentityIds);
        this.sendToViewerDevices(targetDevices, {
          type: "tea_room_update",
          roomId: result.room.id,
          reason: result.inviteKind === "dm" ? "peer_accepted" : "member_joined",
        });
        this.sendToViewerDevices(targetDevices, {
          type: "tea_event",
          event: {
            kind: "invite_consumed",
            roomId: result.room.id,
            inviteKind: result.inviteKind,
            peerIdentityId: result.peer.identityId,
          },
        });
        if (result.remoteNotifyTargets.length > 0) {
          void this.fanoutFederatedRoomSync(result.room.id, result.remoteNotifyTargets);
        }
        sendJson(res, 200, {
          room: result.room,
          peer: result.peer,
          originRelayUrl,
          originFederationSignPublicKey: localInfo.federationSignPublicKey,
        });
        return;
      }

      if (path === "/v1/tea/federation/hub/invites" && req.method === "POST") {
        const buf = await readBody(req, TEA_FEDERATION_MAX_BODY_BYTES);
        if (!buf) {
          sendJson(res, 413, { error: { code: "payload_too_large", message: "请求体超出大小限制" } });
          return;
        }
        const bodyRaw = buf.toString("utf8");
        const verifiedAuth = verifyInboundFederationHttpRequest({
          headers: req.headers,
          method: "POST",
          pathWithQuery: `${path}${url.search}`,
          bodyRaw,
          consumeNonce: (pubKey, nonce, now) => this.tea.consumeFederationNonce(pubKey, nonce, now),
        });
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(bodyRaw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("not object");
          }
          body = parsed as Record<string, unknown>;
        } catch {
          throw new TeaHttpError(400, "invalid_json", "跨中继请求 JSON 格式无效");
        }
        assertNoForbiddenPlaintextFields(body);

        const created = this.tea.createHubFederatedInvite({
          creator: body.creator as {
            identityId: string;
            displayName: string;
            avatarId?: string;
            statusText?: string;
            specialties?: string[];
            bio?: string;
            signPublicKey: string;
            dhPublicKey: string;
          },
          kind: body.kind === "group" ? "group" : "dm",
          roomId: typeof body.roomId === "string" ? body.roomId : undefined,
          roomTitle: typeof body.roomTitle === "string" ? body.roomTitle : undefined,
          ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
          handshakeMac: typeof body.handshakeMac === "string" ? body.handshakeMac : "",
          hubInviteProof: typeof body.hubInviteProof === "string" ? body.hubInviteProof : "",
          delegationCert: body.delegationCert as TeaFederationDelegationCert,
          creatorRelayFedPubKey: verifiedAuth.remoteFedPubKey,
          creatorHomeRelayUrl: typeof body.creatorHomeRelayUrl === "string" ? body.creatorHomeRelayUrl : "",
          timestampMs: Number(body.timestampMs ?? 0),
          nonce: typeof body.nonce === "string" ? body.nonce : "",
          initialSenderKeys: Array.isArray(body.initialSenderKeys)
            ? (body.initialSenderKeys as Array<{ keyEpoch: number; wraps: TeaSenderKeyWrapEnvelope[] }>)
            : undefined,
        });
        const hubBaseUrl =
          localInfo.publicBaseUrl || normalizeTeaRelayBaseUrl(this.publicUrl(req)) || "";
        sendJson(res, 200, {
          ...created,
          hubBaseUrl,
          hubFederationSignPublicKey: localInfo.federationSignPublicKey,
        });
        return;
      }

      if (path === "/v1/tea/federation/inbox" && req.method === "POST") {
        const buf = await readBody(req, TEA_FEDERATION_MAX_BODY_BYTES);
        if (!buf) {
          sendJson(res, 413, { error: { code: "payload_too_large", message: "请求体超出大小限制" } });
          return;
        }
        const bodyRaw = buf.toString("utf8");
        const verifiedAuth = verifyInboundFederationHttpRequest({
          headers: req.headers,
          method: "POST",
          pathWithQuery: `${path}${url.search}`,
          bodyRaw,
          consumeNonce: (pubKey, nonce, now) => this.tea.consumeFederationNonce(pubKey, nonce, now),
        });
        let body: Record<string, unknown>;
        try {
          const parsed = JSON.parse(bodyRaw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("not object");
          }
          body = parsed as Record<string, unknown>;
        } catch {
          throw new TeaHttpError(400, "invalid_json", "跨中继请求 JSON 格式无效");
        }
        assertNoForbiddenPlaintextFields(body);

        const kind = typeof body.kind === "string" ? body.kind : "";
        const roomId = typeof body.roomId === "string" ? body.roomId : "";
        if (!roomId) {
          throw new TeaHttpError(400, "room_id_required", "缺少目标房间标识");
        }

        if (kind === "message") {
          const ingested = this.tea.ingestFederatedMessage({
            roomId,
            envelope: body.envelope as TeaEncryptedMessageEnvelope,
            remoteFedPubKey: verifiedAuth.remoteFedPubKey,
          });
          if (!ingested.isDuplicate) {
            const targetDevices = this.tea.devicesForIdentities(ingested.affectedLocalIdentityIds);
            this.sendToViewerDevices(targetDevices, {
              type: "tea_message",
              roomId,
              message: ingested.message,
            });
            if (ingested.forwardTargets.length > 0) {
              void this.fanoutFederatedMessageToTargets(roomId, ingested.message, ingested.forwardTargets);
            }
          }
          sendJson(res, 200, { ok: true, deduplicated: ingested.isDuplicate });
          return;
        }

        if (kind === "sender_keys") {
          const senderIdentityId = typeof body.senderIdentityId === "string" ? body.senderIdentityId : "";
          const keyEpoch = Number(body.keyEpoch ?? 0);
          const wraps = Array.isArray(body.wraps) ? (body.wraps as TeaSenderKeyWrapEnvelope[]) : [];
          const ingested = this.tea.ingestFederatedSenderKeys({
            roomId,
            senderIdentityId,
            keyEpoch,
            wraps,
            remoteFedPubKey: verifiedAuth.remoteFedPubKey,
          });
          if (ingested.changed) {
            const targetDevices = this.tea.devicesForIdentities(ingested.affectedLocalIdentityIds);
            this.sendToViewerDevices(targetDevices, {
              type: "tea_room_update",
              roomId,
              reason: "sender_key_rotated",
            });
            if (ingested.forwardTargets.length > 0) {
              void this.fanoutFederatedSenderKeysToTargets(
                roomId,
                senderIdentityId,
                keyEpoch,
                wraps,
                ingested.forwardTargets,
              );
            }
          }
          sendJson(res, 200, { ok: true, changed: ingested.changed });
          return;
        }

        if (kind === "room_sync") {
          const localRooms = this.tea.listFederatedRoomsForIdentity();
          const matched = localRooms.find(
            (r) => r.roomId === roomId && r.originFederationPubKey === verifiedAuth.remoteFedPubKey,
          );
          if (!matched) {
            throw new TeaHttpError(403, "fed_unauthorized", "来源中继无权触发该房间同步");
          }
          void this.pullFederatedRoomUpdates(roomId, matched.memberIdentityId, { bypassCooldown: true }).catch(() => {});
          sendJson(res, 200, { ok: true });
          return;
        }

        throw new TeaHttpError(400, "invalid_inbox_kind", "不支持的跨中继投递事件类型");
      }

      const pullMsgsMatch = /^\/v1\/tea\/federation\/rooms\/([^/]+)\/messages$/.exec(path);
      if (pullMsgsMatch && req.method === "GET") {
        const roomId = decodeURIComponent(pullMsgsMatch[1]!);
        const verifiedAuth = verifyInboundFederationHttpRequest({
          headers: req.headers,
          method: "GET",
          pathWithQuery: `${path}${url.search}`,
          bodyRaw: "",
          consumeNonce: (pubKey, nonce, now) => this.tea.consumeFederationNonce(pubKey, nonce, now),
        });
        const memberIdentityId = url.searchParams.get("memberIdentityId")?.trim() ?? "";
        if (!memberIdentityId) {
          throw new TeaHttpError(400, "member_identity_required", "缺少成员身份标识");
        }
        const sinceSeq = Number(url.searchParams.get("sinceSeq") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "200");
        const out = this.tea.listFederatedRoomMessagesForMember({
          roomId,
          memberIdentityId,
          remoteFedPubKey: verifiedAuth.remoteFedPubKey,
          sinceSeq,
          limit,
        });
        sendJson(res, 200, out);
        return;
      }

      if (path === "/v1/tea/federation/rooms" && req.method === "GET") {
        const verifiedAuth = verifyInboundFederationHttpRequest({
          headers: req.headers,
          method: "GET",
          pathWithQuery: `${path}${url.search}`,
          bodyRaw: "",
          consumeNonce: (pubKey, nonce, now) => this.tea.consumeFederationNonce(pubKey, nonce, now),
        });
        const memberIdentityId = url.searchParams.get("memberIdentityId")?.trim() ?? "";
        if (!memberIdentityId) {
          throw new TeaHttpError(400, "member_identity_required", "缺少成员身份标识");
        }
        sendJson(
          res,
          200,
          this.tea.listFederatedRoomsForMember({
            memberIdentityId,
            remoteFedPubKey: verifiedAuth.remoteFedPubKey,
          }),
        );
        return;
      }

      sendError(res, 404, "not_found", "not found");
    } catch (err) {
      if (err instanceof TeaHttpError) {
        sendJson(res, err.status, { error: { code: err.code, message: err.message } });
        return;
      }
      throw err;
    }
  }

  private async fanoutFederatedMessage(
    roomId: string,
    envelope: TeaEncryptedMessageEnvelope,
  ): Promise<void> {
    if (this.closing) return;
    const localInfo = this.getTeaFederationLocalInfo();
    const targets = this.tea.listFederatedPeerTargetsForRoom(
      roomId,
      localInfo.publicBaseUrl || undefined,
      localInfo.federationSignPublicKey,
    );
    await this.fanoutFederatedMessageToTargets(roomId, envelope, targets);
  }

  private async fanoutFederatedMessageToTargets(
    roomId: string,
    envelope: TeaEncryptedMessageEnvelope,
    targets: ReadonlyArray<{ relayUrl: string; federationPubKey: string }>,
  ): Promise<void> {
    if (this.closing || targets.length === 0) return;
    const kp = this.tea.getOrCreateFederationKeyPair();
    await runBoundedConcurrency(targets, async (target) => {
      if (this.closing) return;
      try {
        await federationFetchJson({
          targetRelayUrl: target.relayUrl,
          method: "POST",
          pathWithQuery: "/v1/tea/federation/inbox",
          body: { kind: "message", roomId, envelope },
          signer: kp,
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          activeControllers: this.teaFedActiveControllers,
        });
      } catch (err) {
        if (!this.closing) {
          this.log(`tea-federation: message push failed for ${target.relayUrl}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
  }

  private async fanoutFederatedSenderKeys(
    roomId: string,
    senderIdentityId: string,
    keyEpoch: number,
    wraps: readonly TeaSenderKeyWrapEnvelope[],
  ): Promise<void> {
    if (this.closing) return;
    const localInfo = this.getTeaFederationLocalInfo();
    const targets = this.tea.listFederatedPeerTargetsForRoom(
      roomId,
      localInfo.publicBaseUrl || undefined,
      localInfo.federationSignPublicKey,
    );
    await this.fanoutFederatedSenderKeysToTargets(roomId, senderIdentityId, keyEpoch, wraps, targets);
  }

  private async fanoutFederatedSenderKeysToTargets(
    roomId: string,
    senderIdentityId: string,
    keyEpoch: number,
    wraps: readonly TeaSenderKeyWrapEnvelope[],
    targets: ReadonlyArray<{ relayUrl: string; federationPubKey: string }>,
  ): Promise<void> {
    if (this.closing || targets.length === 0) return;
    const kp = this.tea.getOrCreateFederationKeyPair();
    await runBoundedConcurrency(targets, async (target) => {
      if (this.closing) return;
      try {
        await federationFetchJson({
          targetRelayUrl: target.relayUrl,
          method: "POST",
          pathWithQuery: "/v1/tea/federation/inbox",
          body: { kind: "sender_keys", roomId, senderIdentityId, keyEpoch, wraps },
          signer: kp,
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          activeControllers: this.teaFedActiveControllers,
        });
      } catch (err) {
        if (!this.closing) {
          this.log(`tea-federation: sender-key push failed for ${target.relayUrl}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
  }

  private async fanoutFederatedRoomSync(
    roomId: string,
    targets: ReadonlyArray<{ relayUrl: string; federationPubKey: string }>,
  ): Promise<void> {
    if (this.closing || targets.length === 0) return;
    const kp = this.tea.getOrCreateFederationKeyPair();
    await runBoundedConcurrency(targets, async (target) => {
      if (this.closing) return;
      try {
        await federationFetchJson({
          targetRelayUrl: target.relayUrl,
          method: "POST",
          pathWithQuery: "/v1/tea/federation/inbox",
          body: { kind: "room_sync", roomId },
          signer: kp,
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          activeControllers: this.teaFedActiveControllers,
        });
      } catch {
        // Non-fatal: peer can catch up via pull.
      }
    });
  }

  private async pullFederatedRoomUpdates(
    roomId: string,
    memberIdentityId: string,
    opts?: { bypassCooldown?: boolean },
  ): Promise<void> {
    if (this.closing) return;
    const pullInfo = this.tea.getFederatedRoomPullInfo(roomId, memberIdentityId);
    if (!pullInfo) return;

    const flightKey = `${roomId}:${memberIdentityId}`;
    const existing = this.teaFedPullInFlight.get(flightKey);
    if (existing) return existing;

    const cooldownMs = this.opts.federationPullCooldownMs ?? TEA_FEDERATION_PULL_COOLDOWN_MS;
    const lastAt = this.teaFedPullLastAt.get(flightKey) ?? 0;
    const now = Date.now();
    if (!opts?.bypassCooldown && lastAt > 0 && now - lastAt < cooldownMs) {
      return;
    }

    const run = (async () => {
      try {
        const kp = this.tea.getOrCreateFederationKeyPair();
        const qs = new URLSearchParams({
          sinceSeq: String(pullInfo.remotePullSeq),
          limit: "200",
          memberIdentityId,
        });
        const resp = await federationFetchJson<TeaCatchupResponse & { room?: TeaRoomSummary }>({
          targetRelayUrl: pullInfo.originRelayUrl,
          method: "GET",
          pathWithQuery: `/v1/tea/federation/rooms/${encodeURIComponent(roomId)}/messages?${qs.toString()}`,
          signer: kp,
          allowLoopbackForTest: this.opts.federationAllowLoopback,
          activeControllers: this.teaFedActiveControllers,
        });
        if (this.closing) return;
        this.teaFedPullLastAt.set(flightKey, Date.now());

        let metaChanged = false;
        if (resp.room) {
          metaChanged = this.tea.applyPulledRoomMetadata({
            localIdentityId: memberIdentityId,
            remoteRoom: resp.room,
            originRelayUrl: pullInfo.originRelayUrl,
            originFederationPubKey: pullInfo.originFederationPubKey,
          });
        }
        const targetDevices = this.tea.devicesForIdentities([memberIdentityId]);
        if (metaChanged) {
          this.sendToViewerDevices(targetDevices, {
            type: "tea_room_update",
            roomId,
            reason: "sender_key_rotated",
          });
        }
        for (const env of resp.messages ?? []) {
          try {
            const ingested = this.tea.ingestFederatedMessage({
              roomId,
              envelope: env,
              remoteFedPubKey: pullInfo.originFederationPubKey,
              fromOriginPull: true,
            });
            if (!ingested.isDuplicate) {
              this.sendToViewerDevices(targetDevices, {
                type: "tea_message",
                roomId,
                message: ingested.message,
              });
            }
          } catch (err) {
            this.log(`tea-federation: skipped invalid pulled envelope in ${roomId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      } catch (err) {
        if (!this.closing) {
          this.log(`tea-federation: pull failed for ${roomId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    })();

    this.teaFedPullInFlight.set(flightKey, run);
    try {
      await run;
    } finally {
      this.teaFedPullInFlight.delete(flightKey);
    }
  }

  private async discoverHubRoomsForIdentity(
    memberIdentityId: string,
    opts?: { pollingOnly?: boolean; includeConfiguredHubFallback?: boolean },
  ): Promise<void> {
    if (this.closing) return;
    const watches = this.tea.listActiveHubWatches(memberIdentityId, Date.now(), {
      pollingOnly: opts?.pollingOnly,
    });
    const targets: Array<{
      hubRelayUrl: string;
      memberIdentityId: string;
      hubFederationPubKey: string;
    }> = [...watches];

    if (opts?.includeConfiguredHubFallback !== false) {
      const localInfo = this.getTeaFederationLocalInfo();
      if (
        localInfo.isLocalOrPrivate &&
        localInfo.federationHubUrl &&
        this.tea.hasLocalDelegationCert(memberIdentityId) &&
        !targets.some((t) => isSameTeaRelayBaseUrl(t.hubRelayUrl, localInfo.federationHubUrl))
      ) {
        targets.push({
          hubRelayUrl: localInfo.federationHubUrl,
          memberIdentityId,
          hubFederationPubKey: this.teaFedHubPubKeyCache.get(localInfo.federationHubUrl) ?? "",
        });
      }
    }
    if (targets.length === 0) return;

    const kp = this.tea.getOrCreateFederationKeyPair();
    await runBoundedConcurrency(targets, async (watch) => {
      if (this.closing) return;
      const key = `${watch.hubRelayUrl}:${watch.memberIdentityId}`;
      const existing = this.teaFedHubDiscoverInFlight.get(key);
      if (existing) return existing;

      const run = (async () => {
        try {
          let hubFedPubKey = watch.hubFederationPubKey || this.teaFedHubPubKeyCache.get(watch.hubRelayUrl) || "";
          if (!hubFedPubKey) {
            const info = await federationFetchJson<{ federationSignPublicKey?: string }>({
              targetRelayUrl: watch.hubRelayUrl,
              method: "GET",
              pathWithQuery: "/v1/tea/federation/info",
              allowLoopbackForTest: this.opts.federationAllowLoopback,
              activeControllers: this.teaFedActiveControllers,
            });
            if (typeof info.federationSignPublicKey === "string" && info.federationSignPublicKey) {
              hubFedPubKey = info.federationSignPublicKey;
              this.teaFedHubPubKeyCache.set(watch.hubRelayUrl, hubFedPubKey);
            }
          }
          if (!hubFedPubKey || this.closing) return;

          const qs = new URLSearchParams({ memberIdentityId: watch.memberIdentityId });
          const resp = await federationFetchJson<{ rooms?: TeaRoomSummary[] }>({
            targetRelayUrl: watch.hubRelayUrl,
            method: "GET",
            pathWithQuery: `/v1/tea/federation/rooms?${qs.toString()}`,
            signer: kp,
            allowLoopbackForTest: this.opts.federationAllowLoopback,
            activeControllers: this.teaFedActiveControllers,
          });
          if (this.closing || !Array.isArray(resp.rooms) || resp.rooms.length === 0) return;
          const synced = this.tea.syncDiscoveredHubRooms({
            localIdentityId: watch.memberIdentityId,
            hubRelayUrl: watch.hubRelayUrl,
            hubFederationPubKey: hubFedPubKey,
            remoteRooms: resp.rooms,
          });
          if (synced.updatedRoomIds.length > 0) {
            const targetDevices = this.tea.devicesForIdentities(synced.affectedLocalIdentityIds);
            for (const rid of synced.updatedRoomIds) {
              this.sendToViewerDevices(targetDevices, {
                type: "tea_room_update",
                roomId: rid,
                reason: "member_joined",
              });
            }
            this.ensureTeaFederationPollLoop();
          }
        } catch (err) {
          if (!this.closing) {
            this.log(`tea-federation: hub room discovery failed for ${watch.hubRelayUrl}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      })();

      this.teaFedHubDiscoverInFlight.set(key, run);
      try {
        await run;
      } finally {
        this.teaFedHubDiscoverInFlight.delete(key);
      }
    });
  }

  private async syncFederatedUpdatesForIdentity(
    identityId: string,
    opts?: { pollingOnly?: boolean },
  ): Promise<void> {
    if (this.closing) return;
    await this.discoverHubRoomsForIdentity(identityId, {
      pollingOnly: opts?.pollingOnly,
      includeConfiguredHubFallback: !opts?.pollingOnly,
    });
    const rooms = this.tea.listFederatedRoomsForIdentity(identityId);
    await runBoundedConcurrency(rooms, async (r) => {
      await this.pullFederatedRoomUpdates(r.roomId, r.memberIdentityId);
    });
  }

  private onViewerConnectedForTeaFederation(deviceId: string): void {
    if (this.closing) return;
    const bound = this.tea.getBoundIdentityForDevice(deviceId);
    if (!bound) return;
    const localInfo = this.getTeaFederationLocalInfo();
    const hasFed =
      this.tea.listFederatedRoomsForIdentity(bound.identityId).length > 0 ||
      this.tea.listActiveHubWatches(bound.identityId).length > 0 ||
      (localInfo.isLocalOrPrivate &&
        Boolean(localInfo.federationHubUrl) &&
        this.tea.hasLocalDelegationCert(bound.identityId));
    if (!hasFed) return;
    void this.syncFederatedUpdatesForIdentity(bound.identityId).catch(() => {});
    this.ensureTeaFederationPollLoop();
  }

  private ensureTeaFederationPollLoop(): void {
    if (this.closing || this.teaFedPollTimer) return;
    const localInfo = this.getTeaFederationLocalInfo();
    // Background polling runs ONLY when this Relay is non-public (NAT/local) and at least one
    // federated room or active (non-expired) Hub invite watch exists, pausing immediately when no viewer is online.
    if (!localInfo.isLocalOrPrivate) return;
    if (this.viewerConns.size === 0) return;
    const hasWork =
      this.tea.listFederatedRoomsForIdentity().length > 0 ||
      this.tea.listActiveHubWatches(undefined, Date.now(), { pollingOnly: true }).length > 0;
    if (!hasWork) return;

    const intervalMs = this.opts.federationActivePollIntervalMs ?? TEA_FEDERATION_ACTIVE_POLL_INTERVAL_MS;
    this.teaFedPollTimer = setInterval(() => {
      if (this.closing || this.viewerConns.size === 0) {
        this.stopTeaFederationPollLoop();
        return;
      }
      const watches = this.tea.listActiveHubWatches(undefined, Date.now(), { pollingOnly: true });
      const fedRooms = this.tea.listFederatedRoomsForIdentity();
      if (watches.length === 0 && fedRooms.length === 0) {
        this.stopTeaFederationPollLoop();
        return;
      }
      const activeIdentities = new Set<string>();
      for (const devId of this.viewerConns.keys()) {
        const id = this.tea.getBoundIdentityForDevice(devId);
        if (id) activeIdentities.add(id.identityId);
      }
      for (const id of activeIdentities) {
        void this.syncFederatedUpdatesForIdentity(id, { pollingOnly: true }).catch(() => {});
      }
    }, intervalMs);
    this.teaFedPollTimer.unref?.();
  }

  private stopTeaFederationPollLoop(): void {
    if (this.teaFedPollTimer) {
      clearInterval(this.teaFedPollTimer);
      this.teaFedPollTimer = null;
    }
  }

  /** Registers an optional server-side autonomous peer responder (used by peer-assistant bridges & E2E tests). */
  setTeaPeerConsultHandler(
    handler:
      | ((req: {
          consultId: string;
          roomId: string;
          requesterIdentityId: string;
          requesterDisplayName: string;
          targetIdentityId: string;
          targetDisplayName: string;
          question: string;
        }) => Promise<string | null | undefined> | string | null | undefined)
      | null,
  ): void {
    this.teaPeerConsultHandler = handler;
  }

  /** Builds a `TeaToolsRuntime` scoped to this Relay (and optionally a specific requester identity). */
  createTeaToolsRuntime(requesterIdentityId?: string): TeaToolsRuntime {
    const resolveOwnerId = (overrideId?: string): string | null => {
      if (overrideId) return overrideId;
      if (requesterIdentityId) return requesterIdentityId;
      return this.tea.getPrimaryIdentity()?.identityId ?? null;
    };
    return {
      isActive: () => {
        const enabled = this.store.getSetting("assistant.tea_house_enabled") === true;
        return enabled || this.tea.hasAnyPeers();
      },
      listPeers: (filter): TeaPeerCircleEntry[] => {
        const ownerId = resolveOwnerId(filter?.requesterIdentityId);
        if (!ownerId) return [];
        const onlineDeviceIds = new Set(this.devices().filter((d) => d.online).map((d) => d.id));
        let peers = this.tea.listPeersForIdentity(ownerId, onlineDeviceIds);
        const q = filter?.specialty?.trim().toLowerCase() ?? "";
        if (q) {
          peers = peers.filter(
            (p) =>
              p.specialties.some((s) => s.toLowerCase().includes(q)) ||
              (p.bio?.toLowerCase().includes(q) ?? false) ||
              p.displayName.toLowerCase().includes(q),
          );
        }
        return peers;
      },
      askPeer: async (params): Promise<TeaConsultResult> => {
        const ownerId = resolveOwnerId(params.requesterIdentityId);
        if (!ownerId) {
          throw new TeaHttpError(400, "tea_identity_required", "请先在伙伴初始化身份并添加好友");
        }
        return this.executePeerConsult({
          requesterIdentityId: ownerId,
          peerIdentityId: params.peerIdentityId,
          peerName: params.peerName,
          question: params.question,
          waitMs: params.waitMs,
          fromLocalAssistantTool: true,
        });
      },
    };
  }

  private async executePeerConsult(params: {
    requesterIdentityId: string;
    peerIdentityId?: string;
    peerName?: string;
    question: string;
    waitMs?: number;
    fromLocalAssistantTool?: boolean;
  }): Promise<TeaConsultResult> {
    const onlineDeviceIds = new Set(this.devices().filter((d) => d.online).map((d) => d.id));
    const peers = this.tea.listPeersForIdentity(params.requesterIdentityId, onlineDeviceIds);
    const target = params.peerIdentityId
      ? peers.find((p) => p.peerIdentityId === params.peerIdentityId)
      : params.peerName
        ? peers.find((p) => p.displayName.toLowerCase().includes(params.peerName!.toLowerCase()))
        : peers.length === 1
          ? peers[0]
          : undefined;
    if (!target) {
      throw new TeaHttpError(404, "peer_not_found", "未找到匹配的好友，请先用 tea_list_peers 查看好友列表");
    }

    const safeQuestion = redactTeaConsultSecrets(params.question);
    const { record, targetDevices, requesterDevices } = this.tea.createPeerConsult({
      requesterIdentityId: params.requesterIdentityId,
      targetIdentityId: target.peerIdentityId,
      question: safeQuestion,
    });

    const eventDevices = [...new Set([...targetDevices, ...requesterDevices])];
    this.sendToViewerDevices(eventDevices, {
      type: "tea_event",
      event: {
        kind: "peer_consult_request",
        consultId: record.consultId,
        roomId: record.roomId,
        requesterIdentityId: record.requesterIdentityId,
        requesterDisplayName: record.requesterDisplayName,
        targetIdentityId: record.targetIdentityId,
        question: record.question,
        createdAt: record.createdAt,
      },
    });

    if (this.teaPeerConsultHandler) {
      try {
        const autoReply = await this.teaPeerConsultHandler({
          consultId: record.consultId,
          roomId: record.roomId,
          requesterIdentityId: record.requesterIdentityId,
          requesterDisplayName: record.requesterDisplayName,
          targetIdentityId: record.targetIdentityId,
          targetDisplayName: record.targetDisplayName,
          question: record.question,
        });
        if (typeof autoReply === "string" && autoReply.trim()) {
          const safeReply = redactTeaConsultSecrets(autoReply);
          const answered = this.tea.answerPeerConsult(record.consultId, record.targetIdentityId, safeReply);
          this.sendToViewerDevices(answered.notifyDevices, {
            type: "tea_event",
            event: {
              kind: "peer_consult_reply",
              consultId: answered.record.consultId,
              roomId: answered.record.roomId,
              requesterIdentityId: answered.record.requesterIdentityId,
              responderIdentityId: answered.record.targetIdentityId,
              responderDisplayName: answered.record.targetDisplayName,
              reply: answered.record.reply ?? "",
              repliedAt: answered.record.repliedAt ?? Date.now(),
            },
          });
          return mapConsultRecordToResult(answered.record);
        }
      } catch {
        // Fall through to bounded poll wait for remote peer reply.
      }
    } else {
      const primaryOwnerId = this.tea.getPrimaryIdentity()?.identityId ?? null;
      const isInboundToOwner = Boolean(
        primaryOwnerId &&
          record.targetIdentityId === primaryOwnerId &&
          record.requesterIdentityId !== primaryOwnerId,
      );
      if (
        !params.fromLocalAssistantTool &&
        isInboundToOwner &&
        (this.assistant.state().ready || Boolean(this.opts.sideLlm))
      ) {
        // Production Tea House first-class source routing (P0-3 / R2-P1-1): strictly only route
        // inbound peer consults targeting this Relay's primary owner to the local assistant
        // (never hijacking owner->peer or peer->peer consults), with bidirectional secret redaction.
        try {
          const routed = await this.assistant.handleInboundTeaPeerMessage({
            text: record.question,
            peerName: record.requesterDisplayName,
            peerIdentityId: record.requesterIdentityId,
            roomId: record.roomId,
            consultId: record.consultId,
            chatType: "dm",
            flushImmediately: true,
          });
          if (typeof routed.reply === "string" && routed.reply.trim()) {
            const safeReply = redactTeaConsultSecrets(routed.reply);
            const answered = this.tea.answerPeerConsult(record.consultId, record.targetIdentityId, safeReply);
            this.sendToViewerDevices(answered.notifyDevices, {
              type: "tea_event",
              event: {
                kind: "peer_consult_reply",
                consultId: answered.record.consultId,
                roomId: answered.record.roomId,
                requesterIdentityId: answered.record.requesterIdentityId,
                responderIdentityId: answered.record.targetIdentityId,
                responderDisplayName: answered.record.targetDisplayName,
                reply: answered.record.reply ?? "",
                repliedAt: answered.record.repliedAt ?? Date.now(),
              },
            });
            return mapConsultRecordToResult(answered.record);
          }
        } catch {
          // Fall through to bounded poll wait for remote peer reply.
        }
      }
    }

    const waitMs = Math.max(
      0,
      Math.min(
        typeof params.waitMs === "number" && Number.isFinite(params.waitMs)
          ? Math.round(params.waitMs)
          : TEA_CONSULT_DEFAULT_WAIT_MS,
        TEA_CONSULT_MAX_WAIT_MS,
      ),
    );
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const latest = this.tea.getPeerConsult(record.consultId);
      if (latest && latest.status === "answered") {
        return mapConsultRecordToResult(latest);
      }
      await new Promise((r) => setTimeout(r, TEA_CONSULT_POLL_INTERVAL_MS));
    }

    const finalRecord = this.tea.getPeerConsult(record.consultId) ?? record;
    return mapConsultRecordToResult(finalRecord);
  }

  /** Deletes a device, drops its live connection(s) and tells everyone. */
  private removeDevice(id: string, why: string): boolean {
    const removedTenant = this.official.tenants.getDeviceTenant(id); this.paired.delete(id);
    if (!this.store.deleteDevice(id)) return false;
    this.official.tenants.deleteDeviceBinding(id); this.portalStreams.revokeDevice(id); this.streamTickets.revokeDevice(id); cancelRelayHostGrace(this, id, (oldConn: Conn) => this.endStreams(oldConn));
    this.log(`removed ${id}: ${why}`);
    const hc = this.hostConns.get(id);
    if (hc) {
      this.hostConns.delete(id);
      this.failPendingForHost(id, hc);
      this.failPendingForCaller(hc);
      this.endStreams(hc);
      hc.ws.close(4001, "revoked");
    }
    const vcSet = this.viewerConns.get(id);
    if (vcSet) {
      this.viewerConns.delete(id);
      for (const vc of vcSet) {
        this.failPendingForCaller(vc);
        this.endStreams(vc);
        vc.ws.close(4001, "revoked");
      }
    }
    this.syncHeartbeat();
    this.agents.delete(id);
    this.lastAcpHarnessesByDevice.delete(id);
    this.acpHarnessEmptyProbeAt.delete(id);
    this.broadcast({ type: "device_removed", seq: ++this.seq, id }, undefined, "all", removedTenant);
    return true;
  }

  private authenticate(req: IncomingMessage, url: URL, streamEndpoint?: StreamTicketEndpoint): Device | "admin" | null {
    return toLegacyAuth(
      authenticateRequest(req, url, {
        adminToken: this.opts.adminToken,
        deviceByToken: (token) => this.store.deviceByToken(token),
        ...(streamEndpoint ? { streamEndpoint, consumeStreamTicket: (t, ep) => this.streamTickets.consume(t, ep, (id) => this.store.getDevice(id)) } : {}),
      }),
    );
  }

  private publicUrl(req: IncomingMessage): string {
    if (this.opts.publicUrl) return this.opts.publicUrl.replace(/\/+$/, "");
    let proto = "http";
    if (this.opts.trustProxy) {
      const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "")
        .split(",")[0]
        ?.trim()
        .toLowerCase();
      if (forwardedProto === "http" || forwardedProto === "https") {
        proto = forwardedProto;
      }
    }
    return `${proto}://${req.headers.host ?? "localhost"}`;
  }

  private rpIdOf(req: IncomingMessage): string {
    try {
      return new URL(this.publicUrl(req)).hostname.toLowerCase();
    } catch {
      return String(req.headers.host ?? "localhost").split(":")[0]!.toLowerCase();
    }
  }

  private resolveAnchoredDevice(req: IncomingMessage): Device | null {
    const cookies = parseAnchorCookies(req);
    const id = verifyAnchorToken(cookies.hp_anchor, (d) => this.config.hmacAnchor(d));
    return id ? this.store.getDevice(id) : null;
  }

  private setAnchorCookie(req: IncomingMessage, res: ServerResponse, deviceId: string): void {
    const secure = this.publicUrl(req).startsWith("https://");
    const val = signAnchorToken(deviceId, (d) => this.config.hmacAnchor(d));
    res.setHeader("Set-Cookie", formatAnchorCookieHeader(val, secure));
  }

  private findReusableDeviceForPair(opts: {
    kind: DeviceKind;
    previous: Device | "admin" | null;
    verifiedId: { identityPubKey: string; fingerprintHash?: string } | null;
    anchored: Device | null;
  }): { mode: "reuse"; device: Device } | null {
    if (opts.verifiedId) {
      const byKey = this.store.findDeviceByIdentityPubKey(opts.verifiedId.identityPubKey, opts.kind);
      if (byKey) return { mode: "reuse", device: byKey };
    }
    if (opts.previous && opts.previous !== "admin" && opts.previous.kind === opts.kind) {
      const rec = this.store.getDeviceIdentityRecord(opts.previous.id);
      if (rec?.identityPubKey && opts.verifiedId && rec.identityPubKey === opts.verifiedId.identityPubKey) {
        return { mode: "reuse", device: rec.device };
      }
    }
    if (opts.anchored && opts.anchored.kind === opts.kind) {
      const rec = this.store.getDeviceIdentityRecord(opts.anchored.id);
      if (rec && (!rec.identityPubKey || (opts.verifiedId && rec.identityPubKey === opts.verifiedId.identityPubKey))) {
        return { mode: "reuse", device: rec.device };
      }
    }
    return null;
  }

  private clientIp(req: IncomingMessage): string {
    if (this.opts.trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
      if (first) return first;
    }
    return req.socket.remoteAddress ?? "?";
  }

  private sweepJoins(): void {
    const now = Date.now();
    for (const [id, j] of this.joins) if (j.req.expiresAt < now) this.joins.delete(id);
  }

  private pairBlocked(ip: string): boolean {
    const f = this.pairFails.get(ip);
    if (!f) return false;
    if (Date.now() - f.since > PAIR_FAIL_WINDOW_MS) {
      this.pairFails.delete(ip);
      return false;
    }
    return f.n >= PAIR_FAIL_LIMIT;
  }

  private pairFailed(ip: string): void {
    const now = Date.now();
    const f = this.pairFails.get(ip);
    if (f && now - f.since <= PAIR_FAIL_WINDOW_MS) {
      f.n++;
      return;
    }
    if (f) this.pairFails.delete(ip);
    if (this.pairFails.size >= MAX_PAIR_FAIL_ENTRIES) {
      for (const [k, v] of this.pairFails) {
        if (now - v.since > PAIR_FAIL_WINDOW_MS) this.pairFails.delete(k);
      }
      while (this.pairFails.size >= MAX_PAIR_FAIL_ENTRIES) {
        const oldest = this.pairFails.keys().next().value;
        if (oldest === undefined) break;
        this.pairFails.delete(oldest);
      }
    }
    this.pairFails.set(ip, { n: 1, since: now });
  }

  private challengeRateLimited(ip: string, now = Date.now()): boolean {
    if (this.challengeRates.size >= CHALLENGE_IP_MAP_MAX) {
      for (const [k, v] of this.challengeRates) {
        if (now - v.since > CHALLENGE_IP_WINDOW_MS) this.challengeRates.delete(k);
      }
      while (this.challengeRates.size >= CHALLENGE_IP_MAP_MAX) {
        const oldest = this.challengeRates.keys().next().value;
        if (oldest === undefined) break;
        this.challengeRates.delete(oldest);
      }
    }
    const rec = this.challengeRates.get(ip);
    if (!rec || now - rec.since > CHALLENGE_IP_WINDOW_MS) {
      this.challengeRates.set(ip, { n: 1, since: now });
      return false;
    }
    if (rec.n >= CHALLENGE_IP_LIMIT) return true;
    rec.n += 1;
    return false;
  }

  private nextRpcId(): string {
    return `r${++this.rpcSeq}`;
  }

  private isActiveConn(conn: Conn): boolean {
    return conn.device.kind === "host"
      ? this.hostConns.get(conn.device.id) === conn
      : this.viewerConns.get(conn.device.id)?.has(conn) === true;
  }

  // -------------------------------------------------------------------------
  // WebSocket
  // -------------------------------------------------------------------------

  private handleUpgrade(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    socket.on("error", () => {});
    const reject = (status: string) => { if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy()); };
    let url: URL;
    try { url = new URL(req.url ?? "/", "http://relay"); } catch { reject("400 Bad Request"); return; }
    const path = url.pathname.replace(/\/+$/, "");
    const streamEndpoint = streamEndpointForPath(path);
    if (!streamEndpoint) { reject("404 Not Found"); return; }
    const auth = this.authenticate(req, url, streamEndpoint);
    if (!auth || auth === "admin") { reject("401 Unauthorized"); return; }
    if (path !== "/v1/ws" && auth.kind !== "viewer") { reject("403 Forbidden"); return; }
    const live = path === "/v1/assistant/live" ? this.eff.live : undefined;
    if (path === "/v1/assistant/live" && !live?.apiKey) { reject("503 Service Unavailable"); return; }
    if (socket.destroyed) return;
    const wsClientIp = this.clientIp(req);
    if (!this.official.ipConnTracker.tryAcquire(wsClientIp)) { reject("429 Too Many Requests"); return; }
    let releasedWsIp = false;
    const releaseWsIp = () => { if (!releasedWsIp) { releasedWsIp = true; this.official.ipConnTracker.release(wsClientIp); } };
    socket.once("close", releaseWsIp);
    if (socket.destroyed) { releaseWsIp(); return; }
    const tcp = socket as import("node:net").Socket;
    if (typeof tcp.setNoDelay === "function") tcp.setNoDelay(true);
    if (typeof tcp.setKeepAlive === "function") tcp.setKeepAlive(true, 15_000);
    try {
      if (path === "/v1/ws") {
        this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, auth));
        return;
      }
      if (path === "/v1/notify") {
        const since = Number(url.searchParams.get("since") ?? 0) || 0;
        this.notifyWss.handleUpgrade(req, socket, head, (ws) => this.onNotifyConnection(ws, since));
        return;
      }
      const liveHint = {
        clientKind: url.searchParams.get("clientKind") ?? undefined,
        viewerPlatform: url.searchParams.get("viewerPlatform") ?? undefined,
        localHostId: url.searchParams.get("localHostId") ?? undefined,
      };
      const liveSourceDevice = resolveVerifiedAssistantSourceDevice(auth, liveHint, this.devices());
      this.notifyWss.handleUpgrade(req, socket, head, (ws) => {
        this.log(`live: call from "${auth.name}" (${auth.id})`);
        startCall(ws, auth.id, live!, this.assistant, this.log, (ev) => this.events.record({ device: auth.id, ...ev }), liveSourceDevice);
      });
    } catch {
      releaseWsIp();
      reject("500 Internal Server Error");
    }
  }

  /** A phone's background push channel: notices only, never replaces the main socket. */
  private onNotifyConnection(ws: WebSocket, since: number): void {
    const sub = { ws, missedPongs: 0 };
    this.notifySubs.add(sub);
    this.syncHeartbeat();
    ws.on("pong", () => (sub.missedPongs = 0));
    ws.on("message", () => (sub.missedPongs = 0));
    const remove = () => {
      if (this.notifySubs.delete(sub)) this.syncHeartbeat();
    };
    ws.on("close", remove);
    ws.on("error", remove);
    const send = (f: NotifyFrame) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(f));
    const notifyStun = this.relayStunUrls();
    send({ type: "hello", ts: Date.now(), ...(notifyStun.length > 0 ? { relayStunUrls: notifyStun } : {}) });
    if (since > 0) for (const notice of this.assistant.noticesSince(since)) send({ type: "notice", notice });
  }

  private onConnection(ws: WebSocket, device: Device): void {
    const deferGreeting = Boolean((ws as unknown as { _socket?: unknown })._socket);
    const conn: Conn = { ws, device: { ...device }, missedPongs: 0, connectedAtMs: Date.now(), ...(deferGreeting ? { greetingQueue: [] } : {}) };
    let announceOnline = true;
    const hostGraceHooks = () => ({
      hostConns: this.hostConns, streams: this.streams, isClosing: () => this.closing,
      failPendingForHost: (id: string, c: Conn) => this.failPendingForHost(id, c),
      failPendingForCaller: (c: Conn) => this.failPendingForCaller(c),
      endStreams: (c: Conn, filter?: (s: { stream: string }) => boolean) => this.endStreams(c, filter),
      sendFrame: (c: Conn, f: Record<string, unknown>) => this.send(c, f as ServerFrame),
      syncHeartbeat: () => this.syncHeartbeat(), touchDevice: (id: string) => this.store.touch(id),
      recordEvent: (msg: string, id: string) => this.events.record({ kind: "device", msg, device: id }),
      onPresenceGraceStart: (id: string) => { const d = this.store.getDevice(id); if (d) this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(d) }); },
      finalizeOfflineBroadcast: (id: string, name: string) => {
        this.events.record({ kind: "device", msg: `offline host "${name}"`, device: id });
        if (this.agents.delete(id)) this.broadcast({ type: "agents", seq: ++this.seq, deviceId: id, agents: [] });
        const d = this.store.getDevice(id); if (d) this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(d) });
      },
    });
    if (device.kind === "host") {
      announceOnline = handleRelayHostConnect(this, conn, hostGraceHooks()).announceOnline;
    } else {
      let set = this.viewerConns.get(device.id);
      if (!set) { set = new Set(); this.viewerConns.set(device.id, set); }
      const wasOnline = set.size > 0; announceOnline = !wasOnline;
      while (set.size >= MAX_VIEWER_CONNS_PER_DEVICE) {
        const oldest = set.values().next().value; if (!oldest) break;
        set.delete(oldest); this.failPendingForCaller(oldest); this.endStreams(oldest); oldest.ws.close(4000, "replaced");
      }
      set.add(conn); this.store.touch(device.id);
      if (!wasOnline) this.events.record({ kind: "device", msg: `online ${device.kind} "${device.name}"`, device: device.id });
    }

    this.syncHeartbeat();
    ws.on("pong", () => (conn.missedPongs = 0));
    ws.on("message", (data, isBinary) => {
      conn.missedPongs = 0; if (!this.isActiveConn(conn)) return;
      if (isBinary) { this.onBinaryMessage(conn, data); return; }
      const rawText = typeof data === "string" ? data : data.toString();
      let raw: unknown;
      try { raw = JSON.parse(rawText); } catch { this.send(conn, { type: "error", error: { code: "bad_request", message: "invalid json" } }); return; }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) { this.send(conn, { type: "error", error: { code: "bad_request", message: "invalid frame" } }); return; }
      try { this.onFrame(conn, raw as ClientFrame, rawText); } catch { this.send(conn, { type: "error", error: { code: "bad_request", message: "invalid frame" } }); }
    });
    ws.on("close", (code) => {
      if (this.closing) return;
      if (device.kind === "host") { handleRelayHostDisconnect(this, conn, hostGraceHooks(), { closeCode: code }); return; }
      const curSet = this.viewerConns.get(device.id);
      if (!curSet?.delete(conn)) return; // already removed or replaced
      this.store.touch(device.id); this.failPendingForCaller(conn); this.endStreams(conn);
      if (curSet.size === 0) {
        this.viewerConns.delete(device.id);
        if (this.viewerConns.size === 0) this.stopTeaFederationPollLoop();
        this.ownerActivity.markViewerDisconnected(); this.syncHeartbeat();
        this.events.record({ kind: "device", msg: `offline ${device.kind} "${device.name}"`, device: device.id });
        const d = this.store.getDevice(device.id);
        if (d) this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(d) });
      }
    });
    ws.on("error", () => {});

    const sendGreeting = () => {
      const queued = conn.greetingQueue; conn.greetingQueue = undefined;
      if (this.closing || conn.ws.readyState !== WebSocket.OPEN || !this.isActiveConn(conn)) return;
      const latestRel = this.releases.latestVersion();
      const relayStunUrls = this.relayStunUrls();
      this.send(conn, {
        type: "welcome", version: PROTOCOL_VERSION, serverVersion: VERSION, binaryPortal: true,
        ...(relayStunUrls.length > 0 ? { relayStunUrls } : {}),
        ...(latestRel ? { latestRelease: latestRel } : {}),
        tutorialStatus: this.getTutorialStatus(), lifecycle: this.config.lifecycle(),
        uiState: this.getUiState(), device: this.decorate(conn.device), seq: this.seq,
      });
      this.send(conn, { type: "snapshot", seq: this.seq, devices: this.devices(conn.device), agents: this.allAgents(conn.device) });
      if (queued) for (const q of queued) this.sendData(conn, q.data, q.frameType, q.parsedEventKind, q.bypassCompress);
    };
    // Yield past one full libuv poll turn on live TCP sockets so `101 Switching Protocols` flushes
    // independently of uncompressed `welcome`/`snapshot`/replayed subs and clients never miss them.
    if (deferGreeting) setImmediate(() => setImmediate(sendGreeting)); else sendGreeting();
    if (announceOnline) {
      this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(conn.device) }, device.id);
    }
    if (device.kind === "viewer") {
      this.onViewerConnectedForTeaFederation(device.id);
    }
  }

  private onFrame(conn: Conn, frame: ClientFrame, rawText?: string): void {
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
    if (!this.isActiveConn(conn)) return;
    switch (frame.type) {
      case "hello": {
        conn.device.platform = resolvePersistedDevicePlatform(str(frame.platform, 32), { existingPlatform: conn.device.platform, deviceName: conn.device.name }) ?? conn.device.platform;
        conn.device.sources = Array.isArray(frame.sources) ? frame.sources.slice(0, 8) : undefined;
        conn.device.version = str(frame.appVersion, 32) ?? conn.device.version;
        conn.device.appBuild = str(frame.appBuild, 32);
        if (conn.device.kind === "host") {
          conn.device.tools = publicVersions(frame.tools);
          conn.device.capabilities = hostCapabilities(frame.capabilities);
        }
        this.store.touch(conn.device.id, conn.device.platform, conn.device.version);
        const telPlatform = normalizeTelemetryPlatform(conn.device.platform, { deviceName: conn.device.name });
        if (telPlatform && conn.device.version) this.official.telemetry.recordInternal({ event: "ws.connect", durationMs: Math.max(1, Date.now() - conn.connectedAtMs), platform: telPlatform, appVersion: conn.device.version.replace(/^v/i, "") });
        const versionLabel = conn.device.appBuild ? `${conn.device.version ?? "?"} (${conn.device.appBuild})` : (conn.device.version ?? "?");
        this.events.record({
          kind: "device", level: "debug", msg: `hello "${conn.device.name}" ${versionLabel} ${conn.device.platform ?? ""}`.trim(),
          device: conn.device.id, platform: conn.device.platform, appVersion: conn.device.version,
          ...(conn.device.version || conn.device.appBuild ? { data: { ...(conn.device.version ? { appVersion: conn.device.version } : {}), ...(conn.device.appBuild ? { appBuild: conn.device.appBuild } : {}) } } : {}),
        });
        this.broadcast({ type: "device", seq: ++this.seq, device: this.decorate(conn.device) });
        return;
      }
      case "agents": {
        if (conn.device.kind !== "host") {
          this.send(conn, { type: "error", error: { code: "forbidden", message: "only hosts publish agents" } });
          return;
        }
        if (!Array.isArray(frame.agents)) return;
        // Never trust the host about whose agents these are.
        const agents: Agent[] = [];
        const limit = Math.min(frame.agents.length, MAX_AGENTS);
        for (let i = 0; i < limit; i++) {
          const a = frame.agents[i];
          if (a && typeof a.localId === "string" && typeof a.source === "string") {
            agents.push({ ...a, deviceId: conn.device.id, key: `${conn.device.id}/${a.source}:${a.localId}` });
          }
        }
        this.agents.set(conn.device.id, agents);
        this.broadcast({ type: "agents", seq: ++this.seq, deviceId: conn.device.id, agents }, conn.device.id);
        this.assistant.onAgents(conn.device.id, agents);
        return;
      }
      case "rpc": {
        this.routeRpc(conn, frame);
        return;
      }
      case "stream_subscribe": {
        this.routeStreamSubscribe(conn, frame);
        return;
      }
      case "stream_unsubscribe": {
        this.routeStreamUnsubscribe(conn, frame);
        return;
      }
      case "stream_open": {
        const s = this.streams.get(frame.id);
        if (!s || s.target !== conn.device.id || s.targetConn !== conn) return;
        this.send(s.caller, { ...frame, id: s.callerId });
        if (frame.error) {
          disposeStreamPortalQueues(s);
          this.streams.delete(frame.id);
          const byCaller = this.callerStreams.get(s.caller);
          if (byCaller?.get(s.callerId) === frame.id) {
            byCaller.delete(s.callerId);
            if (byCaller.size === 0) this.callerStreams.delete(s.caller);
          }
        }
        return;
      }
      case "stream_event": {
        const s = this.streams.get(frame.id);
        if (s && s.target === conn.device.id && s.targetConn === conn) {
          if (s.caller.ws.readyState !== WebSocket.OPEN) return;
          const ev = frame.event as { kind?: unknown } | null | undefined;
          const evKind = ev && typeof ev === "object" && typeof ev.kind === "string" ? ev.kind : null;
          if (evKind === "portal_frame") {
            const limit = this.opts.connBufferBytes ?? DEFAULT_CONN_BUFFER_BYTES;
            const q = ensureStreamJsonPortalQueue(s, s.caller, limit, this.log);
            const wireOrBuild =
              rawText !== undefined && s.callerId === frame.id
                ? rawText
                : () => JSON.stringify({ ...frame, id: s.callerId });
            q.enqueue(wireOrBuild, isJsonPortalFrameKeyframe(ev));
          } else if (rawText !== undefined && s.callerId === frame.id) {
            this.sendData(s.caller, rawText, "stream_event", evKind);
          } else {
            this.sendData(s.caller, JSON.stringify({ ...frame, id: s.callerId }), "stream_event", evKind);
          }
        }
        return;
      }
      case "rpc_result": {
        const p = this.pending.get(frame.id);
        // Only the active host socket the call was sent to may answer it.
        if (!p || p.target !== conn.device.id || p.targetConn !== conn) return;
        clearTimeout(p.timer);
        this.pending.delete(frame.id);
        const error = safePrivateRpcError(p.method, p.params, normalizeRpcError(frame.error));
        this.rpcEvent(p, error);
        if ("resolve" in p.caller) {
          if (error) p.caller.reject(new HostCallError(error));
          else p.caller.resolve(frame.result);
        } else {
          this.send(p.caller, { type: "rpc_result", id: p.callerId, result: frame.result, error }, UNCOMPRESSIBLE_RPC_RESULT_METHODS.has(p.method));
        }
        return;
      }
      case "ping": {
        this.send(conn, { type: "pong", t: frame.t });
        return;
      }
      case "log": {
        this.events.ingest(conn.device, frame.entries);
        return;
      }
      case "acp_stream": {
        if (typeof frame.streamId === "string" && frame.event && typeof frame.event === "object") {
          this.assistant.handleAcpStream(conn.device.id, frame.streamId, frame.event);
        }
        return;
      }
      case "viewer_activity": {
        if (conn.device.kind !== "viewer") return;
        const cleanFrame = sanitizeViewerActivityFrame(frame);
        if (!cleanFrame) return;
        this.ownerActivity.recordViewerActivity(cleanFrame, conn.device);
        if (
          cleanFrame.kind === "chat_send" ||
          cleanFrame.kind === "terminal_input" ||
          cleanFrame.kind === "task_action"
        ) {
          this.assistant.onOwnerActivityObserved({
            channel: "app",
            actor: conn.device.name,
            agentKey: cleanFrame.agentKey,
          });
        }
        return;
      }
      default:
        return; // unknown frames are ignored (forward compatible)
    }
  }

  private routeStreamSubscribe(caller: Conn, frame: Extract<ClientFrame, { type: "stream_subscribe" }>): void {
    const fail = (error: RpcError) => this.send(caller, { type: "stream_open", id: safeFrameId(frame.id), error });
    if (
      typeof frame.id !== "string" ||
      typeof frame.to !== "string" ||
      (frame.stream !== "terminal" && frame.stream !== "session" && frame.stream !== "portal")
    ) {
      fail({ code: "bad_request", message: "stream_subscribe 需要 id、to、stream" });
      return;
    }
    if (!this.tenantGuard.canAccessDevice(caller.device, frame.to)) { fail({ code: "forbidden", message: OPAQUE_TENANT_DENIAL_MESSAGE }); return; }
    if (this.viewerConns.has(frame.to)) {
      fail({ code: "forbidden", message: "只能订阅电脑端的流" });
      return;
    }
    const target = this.hostConns.get(frame.to);
    if (!target) {
      fail({ code: "offline", message: "这台电脑现在不在线" });
      return;
    }
    if (target.device.kind !== "host") {
      fail({ code: "forbidden", message: "只能订阅电脑端的流" });
      return;
    }
    let byCaller = this.callerStreams.get(caller);
    if (byCaller?.has(frame.id)) {
      fail({ code: "bad_request", message: "重复的流 id" });
      return;
    }
    if (byCaller && byCaller.size >= MAX_STREAMS_PER_CALLER) {
      fail({ code: "bad_request", message: "单连接活跃流数量已达上限" });
      return;
    }
    if (this.streams.size >= MAX_RELAY_ACTIVE_STREAMS) {
      fail({ code: "bad_request", message: "中继活跃流数量已达上限" });
      return;
    }
    if (!byCaller) {
      byCaller = new Map();
      this.callerStreams.set(caller, byCaller);
    }
    let relayId = frame.id;
    while (this.streams.has(relayId)) {
      relayId = `vs${++this.streamSeq}:${frame.id}`;
    }
    this.streams.set(relayId, { caller, callerId: frame.id, target: frame.to, targetConn: target, stream: frame.stream }); recordRelayStreamParams(this, relayId, frame.params);
    byCaller.set(frame.id, relayId);
    this.send(target, { type: "stream_subscribe", id: relayId, from: caller.device.id, stream: frame.stream, params: frame.params });
  }

  /**
   * A connection is gone. End any streams it subscribed to (and notify target hosts),
   * and if it is a host connection, notify callers waiting on streams to that host.
   */
  private endStreams(conn: Conn, filter?: (s: { stream: string }) => boolean): void {
    const byCaller = this.callerStreams.get(conn);
    if (byCaller) {
      for (const relayId of byCaller.values()) {
        const s = this.streams.get(relayId);
        if (!s) continue;
        disposeStreamPortalQueues(s);
        this.streams.delete(relayId);
        const target = this.hostConns.get(s.target);
        if (target) this.send(target, { type: "stream_unsubscribe", id: relayId, from: conn.device.id });
      }
      this.callerStreams.delete(conn);
    }
    if (conn.device.kind !== "host") return;
    for (const [relayId, s] of this.streams) {
      if (s.target === conn.device.id && s.targetConn === conn && (!filter || filter(s))) {
        disposeStreamPortalQueues(s);
        this.streams.delete(relayId);
        const callerMap = this.callerStreams.get(s.caller);
        if (callerMap?.get(s.callerId) === relayId) {
          callerMap.delete(s.callerId);
          if (callerMap.size === 0) this.callerStreams.delete(s.caller);
        }
        this.send(s.caller, { type: "stream_open", id: s.callerId, error: { code: "offline", message: "这台电脑断开了" } });
      }
    }
  }

  private routeStreamUnsubscribe(caller: Conn, frame: Extract<ClientFrame, { type: "stream_unsubscribe" }>): void {
    const byCaller = this.callerStreams.get(caller);
    const relayId = byCaller?.get(frame.id);
    if (!relayId) return;
    byCaller!.delete(frame.id);
    if (byCaller!.size === 0) this.callerStreams.delete(caller);
    const s = this.streams.get(relayId);
    if (!s || s.caller !== caller) return;
    disposeStreamPortalQueues(s);
    this.streams.delete(relayId);
    const target = this.hostConns.get(s.target);
    if (target) this.send(target, { type: "stream_unsubscribe", id: relayId, from: caller.device.id });
  }

  private routeRpc(caller: Conn, frame: Extract<ClientFrame, { type: "rpc" }>): void {
    const fail = (error: RpcError) => this.send(caller, { type: "rpc_result", id: safeFrameId(frame.id), error });
    if (frame.method === "workspace.projectHandoff" || frame.method === "workspace.projectStatus") {
      return fail({ code: "forbidden", message: "仅接受助理核验过的项目请求" });
    }
    if (typeof frame.id !== "string" || typeof frame.to !== "string" || typeof frame.method !== "string") {
      fail({ code: "bad_request", message: "rpc needs id, to and method" });
      return;
    }
    if (this.pending.size >= MAX_RELAY_PENDING_RPCS) {
      fail({ code: "bad_request", message: "中继并发请求队列已满，请稍后重试" });
      return;
    }
    if (VIEWER_ONLY_RPC.has(frame.method) && caller?.device?.kind !== "viewer") {
      fail({ code: "forbidden", message: OWNER_OPERATIONS.has(frame.method) ? "仅已配对的操控端可以执行此操作" : "仅人类操控端 (viewer) 允许执行该 Computer Use 控制操作" });
      return;
    }
    if (frame.to === caller.device.id) {
      fail({ code: "bad_request", message: "cannot call yourself through the relay" });
      return;
    }
    if (!this.tenantGuard.canAccessDevice(caller.device, frame.to)) {
      const err: RpcError = { code: "forbidden", message: OPAQUE_TENANT_DENIAL_MESSAGE };
      this.rpcEvent({ method: frame.method, from: caller.device.id, target: frame.to, params: frame.params, t0: Date.now() }, err);
      fail(err); return;
    }
    if (this.viewerConns.has(frame.to)) { fail({ code: "forbidden", message: "只能调用电脑端（host）" }); return; }
    const target = this.hostConns.get(frame.to);
    if (!target) {
      this.rpcEvent({ method: frame.method, from: caller.device.id, target: frame.to, params: frame.params, t0: Date.now() }, { code: "offline", message: "这台电脑现在不在线" });
      fail({ code: "offline", message: "这台电脑现在不在线" }); return;
    }
    if (!this.tenantGuard.canAccessDevice(caller.device, target.device.id)) {
      const err: RpcError = { code: "forbidden", message: OPAQUE_TENANT_DENIAL_MESSAGE };
      this.rpcEvent({ method: frame.method, from: caller.device.id, target: target.device.id, params: frame.params, t0: Date.now() }, err);
      fail(err); return;
    }
    if (target.device.kind !== "host") {
      fail({ code: "forbidden", message: "只能调用电脑端（host）" });
      return;
    }
    if (frame.method === "terminal.closeIfIdle" && target.device.capabilities?.guardedIdleClose !== true) {
      this.send(caller, { type: "rpc_result", id: safeFrameId(frame.id), result: { outcome: "unsupported" } });
      return;
    }
    const id = this.nextRpcId();
    const t0 = Date.now();
    const slowMs = Object.hasOwn(SLOW_RPC_MS, frame.method) ? (SLOW_RPC_MS[frame.method] ?? 0) : 0;
    const timer = setTimeout(() => {
      this.pending.delete(id);
      this.rpcEvent({ method: frame.method, from: caller.device.id, target: target.device.id, params: frame.params, t0 }, { code: "timeout", message: "电脑端没有及时回应" });
      fail({ code: "timeout", message: "电脑端没有及时回应" });
    }, Math.max(this.opts.rpcTimeoutMs ?? 30_000, slowMs));
    this.pending.set(id, { caller, callerId: frame.id, target: target.device.id, targetConn: target, timer, method: frame.method, from: caller.device.id, params: frame.params, t0 });
    if (caller.device.kind === "viewer") {
      this.recordOwnerRpcActivity(caller.device, frame.method, frame.params);
    }
    this.send(target, { type: "rpc", id, from: caller.device.id, method: frame.method, params: frame.params });
  }

  private recordOwnerRpcActivity(device: Device, method: RpcMethod, params: unknown): void {
    const isTerminalInput =
      method === "terminal.input" || method === "terminal.send" || method === "terminal.keys";
    const isAgentSend =
      method === "agent.operatorMessage" ||
      method === "agent.create" ||
      method === "agent.btw" ||
      method === "subagent.send";
    const isAgentView = method === "agent.seen";
    if (!isTerminalInput && !isAgentSend && !isAgentView) return;
    const p = params && typeof params === "object" && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : null;
    const rawAgentKey =
      typeof p?.agent === "string"
        ? p.agent.trim()
        : typeof p?.agentKey === "string"
          ? p.agentKey.trim()
          : undefined;
    const matchedAgent = rawAgentKey ? this.allAgents().find((a) => a.key === rawAgentKey) : undefined;
    const safeLabel =
      matchedAgent?.title ||
      matchedAgent?.name ||
      (isTerminalInput ? "终端输入" : isAgentView ? "查看 Agent" : "发送 Agent 指令");
    this.ownerActivity.record({
      surface: inferPocketSurfaceFromDevice(device),
      kind: isTerminalInput ? "terminal_input" : isAgentView ? "view_switch" : "chat_send",
      label: safeLabel,
      ...(rawAgentKey ? { agentKey: rawAgentKey } : {}),
      deviceId: device.id,
      deviceName: device.name,
    });
    if (rawAgentKey) {
      this.assistant.onOwnerActivityObserved({
        channel: "app",
        actor: device.name,
        agentKey: rawAgentKey,
      });
    }
  }

  private failPendingForHost(deviceId: string, targetConn?: Conn): void {
    if (!this.hostConns.has(deviceId)) this.assistant.detachHost(deviceId);
    for (const [id, p] of this.pending) {
      if (p.target !== deviceId || (targetConn && p.targetConn !== targetConn)) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      const error: RpcError = { code: "offline", message: "电脑端断开了连接" };
      this.rpcEvent(p, error);
      if ("resolve" in p.caller) p.caller.reject(new HostCallError(error));
      else this.send(p.caller, { type: "rpc_result", id: p.callerId, error });
    }
  }

  private failPendingForCaller(caller: Conn): void {
    for (const [id, p] of this.pending) {
      if (!("resolve" in p.caller) && p.caller === caller) {
        clearTimeout(p.timer);
        this.pending.delete(id);
      }
    }
  }

  /** Sleep without sockets. Rejoin the original sweep cadence so the first ping
   * isn't postponed by a full interval, and later joins never reset live peers. */
  private syncHeartbeat(): void {
    if (this.closing || (!this.onlineDeviceCount() && !this.notifySubs.size)) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      return;
    }
    if (this.heartbeat) return;
    const phase = (performance.now() - this.heartbeatAnchor) % RELAY_HEARTBEAT_MS;
    const tick = () => {
      this.heartbeatAnchor = performance.now();
      this.sweep();
    };
    this.heartbeat = setTimeout(() => {
      this.heartbeat = setInterval(tick, RELAY_HEARTBEAT_MS);
      tick();
    }, Math.ceil(RELAY_HEARTBEAT_MS - phase));
  }

  private sweep(): void {
    for (const c of this.allConns()) {
      const verdict = nextSweepVerdict(c.missedPongs);
      if (verdict.action === "terminate") {
        c.ws.terminate();
        continue;
      }
      c.missedPongs = verdict.nextMissed;
      c.ws.ping();
    }
    for (const s of this.notifySubs) {
      const verdict = nextSweepVerdict(s.missedPongs);
      if (verdict.action === "terminate") {
        s.ws.terminate();
        if (this.notifySubs.delete(s)) this.syncHeartbeat();
        continue;
      }
      s.missedPongs = verdict.nextMissed;
      s.ws.ping();
    }
  }

  // -------------------------------------------------------------------------

  private decorate(d: Device): Device {
    const receipt = this.paired.get(d.id);
    if (receipt && receipt.expiresAt <= Date.now()) this.paired.delete(d.id);
    const live = d.kind === "host" ? this.hostConns.get(d.id) : this.latestViewerConn(d.id);
    const grace = d.kind === "host" && !live ? getRelayHostPresenceGrace<Conn>(this, d.id) : undefined;
    const src = live ?? grace?.oldConn;
    const appBuild = src?.device.appBuild ?? d.appBuild;
    return {
      ...d,
      ...(receipt && this.paired.has(d.id) ? { invitationId: receipt.id } : {}),
      online: Boolean(live || grace),
      ...(d.kind === "host" ? { connectionState: live ? "online" : grace ? "reconnecting" : "offline", ...(grace ? { graceExpiresAt: grace.expiresAt } : {}) } : {}),
      platform: src?.device.platform ?? d.platform,
      sources: src?.device.sources ?? d.sources,
      version: src?.device.version ?? d.version,
      ...(appBuild ? { appBuild } : {}),
      ...(src?.device.tools ? { tools: src.device.tools } : {}),
      capabilities: src?.device.kind === "host" ? src.device.capabilities : undefined,
      lastSeenAt: live ? Date.now() : d.lastSeenAt,
    };
  }

  private devices(viewer?: Device | "admin"): Device[] {
    const list = this.store.listDevices().map((d) => this.decorate(d)); return viewer ? this.tenantGuard.filterDevices(viewer, list) : list;
  }
  private allAgents(viewer?: Device | "admin"): Agent[] {
    const lists: Agent[][] = []; let total = 0;
    for (const list of (viewer ? this.tenantGuard.filterAgentLists(viewer, this.agents) : this.agents.values())) {
      if (!list.length) continue;
      lists.push(list);
      total += list.length;
      // Later hosts would receive no slots even in the first round.
      if (lists.length === MAX_GLOBAL_SNAPSHOT_AGENTS) break;
    }
    if (total <= MAX_GLOBAL_SNAPSHOT_AGENTS) return ([] as Agent[]).concat(...lists);

    // Max-min fairness: redistribute unused slots from short lists equally.
    // At least one host still needs slots because total exceeds the budget.
    let share = Math.floor(MAX_GLOBAL_SNAPSHOT_AGENTS / lists.length);
    let spare: number;
    for (;;) {
      spare = MAX_GLOBAL_SNAPSHOT_AGENTS;
      let remainingHosts = 0;
      for (const list of lists) {
        spare -= Math.min(list.length, share);
        if (list.length > share) remainingHosts++;
      }
      if (spare < remainingHosts) break;
      share += Math.floor(spare / remainingHosts);
    }

    // The original host order breaks ties for the final, incomplete round.
    const out: Agent[] = [];
    for (const list of lists) {
      let take = Math.min(list.length, share);
      if (take < list.length && spare > 0) {
        take++;
        spare--;
      }
      for (let i = 0; i < take; i++) out.push(list[i]!);
    }
    return out;
  }

  private send(conn: Conn, frame: ServerFrame, bypassCompress?: boolean): void {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    const text = JSON.stringify(frame);
    if (frame.type === "snapshot") this.wsSnapshotTelemetry.observe({ frameType: "snapshot", payloadBytes: Buffer.byteLength(text), agentCount: frame.agents.length, recipientCount: 1 });
    this.sendData(conn, text, frame.type, undefined, bypassCompress);
  }

  private broadcast(frame: ServerFrame, exceptId?: string, audience: "all" | "viewers" = "all", knownTenant?: TenantId | null): void {
    let data: string | Buffer | undefined; let recipients = 0;
    for (const c of this.allConns(audience)) {
      if (c.device.id === exceptId || !this.tenantGuard.canReceiveBroadcast(c.device, frame, knownTenant)) continue;
      if (data === undefined) {
        const text = JSON.stringify(frame);
        const devices = audience === "viewers" ? this.viewerConns.size : this.onlineDeviceCount();
        data = devices >= SHARED_FRAME_MIN_DEVICES && frame.type !== "stream_event" ? Buffer.from(text) : text;
      }
      recipients += 1;
      this.sendData(c, data, frame.type);
    }
    if (frame.type === "agents" && data !== undefined) {
      this.wsSnapshotTelemetry.observe({ frameType: "agents", payloadBytes: typeof data === "string" ? Buffer.byteLength(data) : data.byteLength, agentCount: frame.agents.length, recipientCount: recipients });
    }
  }

  /**
   * Authenticated zero-Base64 / zero-JSON binary portal video fast-path.
   * Accepts single `PKV2`/`PKF1` frames or `PKB2` micro-batches from authenticated host sockets
   * only, verifies stream ownership, rewrites streamId zero-copy when unchanged, and routes
   * through per-stream latest-frame/GOP-safe backpressure + micro-batching (`<= 3` frames / `<= 48 KiB`).
   */
  private onBinaryMessage(conn: Conn, rawData: RawData): void {
    if (conn.device.kind !== "host") return;
    let bytes: Uint8Array;
    if (Buffer.isBuffer(rawData)) {
      bytes = rawData;
    } else if (rawData instanceof ArrayBuffer) {
      bytes = new Uint8Array(rawData);
    } else if (Array.isArray(rawData)) {
      bytes = Buffer.concat(rawData);
    } else {
      return;
    }
    if (bytes.byteLength < 8) return;

    const frames = isPortalBatchPacket(bytes) ? decodeBinaryPortalBatch(bytes) : [bytes];
    if (!frames || frames.length === 0) return;

    const limit = this.opts.connBufferBytes ?? DEFAULT_CONN_BUFFER_BYTES;
    for (const frame of frames) {
      const summary = inspectBinaryPortalPacket(frame);
      if (!summary) continue;
      const s = this.streams.get(summary.streamId);
      if (!s || s.stream !== "portal" || s.target !== conn.device.id || s.targetConn !== conn) continue;
      if (s.caller.ws.readyState !== WebSocket.OPEN) continue;

      const wireFrame = rewriteBinaryPortalStreamId(frame, s.callerId);
      if (!wireFrame) continue;
      ensureStreamBinaryPortalQueue(s, s.caller, limit, this.log).enqueue(wireFrame, summary.keyframe);
    }
  }

  /** Sends one encoded frame unless the socket is too far behind (`sendVerdict`). */
  private sendData(conn: Conn, data: string | Buffer, frameType: string, parsedEventKind?: string | null, bypassCompress?: boolean): void {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    if (conn.greetingQueue) { if (conn.greetingQueue.length < 256) conn.greetingQueue.push({ data, frameType, parsedEventKind, bypassCompress }); return; }
    const limit = this.opts.connBufferBytes ?? DEFAULT_CONN_BUFFER_BYTES;
    const buffered = conn.ws.bufferedAmount;
    // Fast path: any UTF-16 code unit encodes to at most 3 UTF-8 bytes; only scan exact UTF-8 byte length near/above limit.
    const frameBytes = typeof data === "string" && buffered + data.length * 3 > limit ? Buffer.byteLength(data) : data.length;
    const verdict = sendVerdict(buffered, frameBytes, frameType, limit);
    if (verdict === "send") {
      if (conn.dropped) {
        this.log(`${conn.device.name} (${conn.device.id}) caught up; ${conn.dropped} stream events were dropped while it was behind`);
        conn.dropped = 0;
      }
      const skipCompress =
        bypassCompress === true ||
        (typeof data === "string"
          ? data.length < WS_COMPRESS_THRESHOLD_BYTES || shouldBypassWsCompression(frameType, data, parsedEventKind)
          : data.byteLength < WS_COMPRESS_THRESHOLD_BYTES);
      if (typeof data !== "string") {
        conn.ws.send(data, skipCompress ? { binary: false, compress: false } : { binary: false });
      } else if (skipCompress) {
        conn.ws.send(data, { compress: false });
      } else {
        conn.ws.send(data);
      }
      return;
    }
    if (verdict === "drop") {
      conn.dropped = (conn.dropped ?? 0) + 1;
      if (conn.dropped === 1) {
        this.log(`${conn.device.name} (${conn.device.id}) is ${Math.round(buffered / 1048576)} MB behind; dropping stream events until it catches up`);
      }
      return;
    }
    this.log(`${conn.device.name} (${conn.device.id}) is ${Math.round(buffered / 1048576)} MB behind; closing its socket to free the relay's memory`);
    conn.ws.terminate();
  }
}

// ---------------------------------------------------------------------------

function mapConsultRecordToResult(rec: TeaPeerConsultRecord): TeaConsultResult {
  return {
    consultId: rec.consultId,
    roomId: rec.roomId,
    peerIdentityId: rec.targetIdentityId,
    peerDisplayName: rec.targetDisplayName,
    question: rec.question,
    status: rec.status,
    ...(rec.reply ? { reply: rec.reply, repliedBy: rec.targetDisplayName } : {}),
    createdAt: rec.createdAt,
    ...(rec.repliedAt ? { repliedAt: rec.repliedAt } : {}),
  };
}

function escapeTeaHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeTeaInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const RELAY_SRC_DIR = dirname(fileURLToPath(import.meta.url));
const MONOREPO_DESKTOP_ASSETS_DIR = resolve(RELAY_SRC_DIR, "../../desktop/public/assets");

const TEA_AVATAR_ASSET_MAP: ReadonlyMap<string, string> = new Map<string, string>([
  ["xiaoyang-live", "companions/color-xiaoyang/working.webp"],
  ["xiaoyang-color", "companions/color-xiaoyang/working.webp"],
  ["xiaoyang-night", "avatars/xiaoyang-night.webp"],
  ["kuro-cat", "avatars/kuro-cat.webp"],
  ["shiba-dev", "avatars/shiba-dev.webp"],
  ["fox-architect", "avatars/fox-architect.webp"],
  ["panda-ops", "avatars/panda-ops.webp"],
]);

const teaAvatarBufferCache = new Map<string, Buffer>();

function resolveTeaLandingAvatarSlug(rawAvatarId?: string | null): string {
  const key = (rawAvatarId ?? "").trim().toLowerCase();
  if (key && TEA_AVATAR_ASSET_MAP.has(key)) return key;
  return "xiaoyang-live";
}

function readTeaAvatarAsset(rawSlug: string): Buffer | null {
  const slug = rawSlug.trim().toLowerCase();
  const rel = TEA_AVATAR_ASSET_MAP.get(slug);
  if (!rel) return null;
  const cached = teaAvatarBufferCache.get(slug);
  if (cached) return cached;
  const fromWebDist = webAsset(`assets/${rel}`);
  if (fromWebDist) {
    teaAvatarBufferCache.set(slug, fromWebDist.body);
    return fromWebDist.body;
  }
  const devPath = resolve(MONOREPO_DESKTOP_ASSETS_DIR, rel);
  if (existsSync(devPath)) {
    try {
      const buf = readFileSync(devPath);
      teaAvatarBufferCache.set(slug, buf);
      return buf;
    } catch {
      return null;
    }
  }
  return null;
}

function computeTeaInviteAvatarHref(rawPathname: string, avatarSlug: string): string {
  const marker = "/tea/invite/";
  const idx = rawPathname.indexOf(marker);
  let extraDepth = 0;
  if (idx >= 0) {
    const tail = rawPathname.slice(idx + marker.length);
    extraDepth = Math.max(0, tail.split("/").length - 1);
  }
  return `${"../".repeat(1 + extraDepth)}avatar/${encodeURIComponent(avatarSlug)}`;
}

function renderTeaInviteLandingHtml(
  serverUrl: string,
  preview: {
    token: string;
    kind: "dm" | "group";
    roomTitle?: string;
    expiresAt: number;
    creator: {
      displayName: string;
      avatarId?: string;
      statusText?: string;
      specialties?: string[];
      bio?: string;
    };
  },
  rawPathname = "/tea/invite/token",
): string {
  const safeName = escapeTeaHtml(preview.creator.displayName);
  const safeToken = encodeURIComponent(preview.token);
  const baseServer = serverUrl.replace(/\/+$/, "");
  const normalizedServer = normalizeTeaRelayBaseUrl(baseServer);
  const deepBase = normalizedServer
    ? `herdrpocket://tea/invite/${safeToken}?relay=${encodeURIComponent(normalizedServer)}`
    : `herdrpocket://tea/invite/${safeToken}`;
  const webBase = `${baseServer}/?teaInvite=${safeToken}`;
  const avatarSlug = resolveTeaLandingAvatarSlug(preview.creator.avatarId);
  const avatarUrl = computeTeaInviteAvatarHref(rawPathname, avatarSlug);
  const specs = (preview.creator.specialties ?? []).slice(0, 6);
  const bioLine =
    preview.creator.bio ||
    preview.creator.statusText ||
    "确认后，你们和各自的助理都可以在伙伴空间即时互通";
  const isGroup = preview.kind === "group" && Boolean(preview.roomTitle);
  const titleHeading = isGroup
    ? `邀请你加入群聊「${escapeTeaHtml(preview.roomTitle!)}」`
    : `${safeName} 邀请你加入伙伴`;
  const bridgeLeft = isGroup ? escapeTeaHtml(preview.roomTitle!) : safeName;
  const specTagsHtml = specs.length
    ? `<div class="specs">${specs.map((s) => `<span class="spec">${escapeTeaHtml(s)}</span>`).join("")}</div>`
    : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} 邀请你加入 Atmamis 伙伴</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f8f9fa;
      --surface-3: #f1f3f5;
      --ink: #111827;
      --muted: #52525b;
      --faint: #71717a;
      --line: rgba(15, 23, 42, 0.09);
      --line-strong: rgba(15, 23, 42, 0.16);
      --hairline: rgba(17, 24, 39, 0.12);
      --primary: #18181b;
      --primary-hover: #27272a;
      --on-primary: #ffffff;
      --grid-dot: rgba(17, 24, 39, 0.06);
      --pulse-ring: rgba(24, 24, 27, 0.18);
      --pulse-glow: rgba(24, 24, 27, 0.08);
      --card-shadow: 0 24px 64px rgba(15, 23, 42, 0.10), 0 4px 16px rgba(15, 23, 42, 0.05);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #09090b;
        --surface: #111114;
        --surface-2: #18181c;
        --surface-3: #222228;
        --ink: #f4f4f5;
        --muted: #a1a1aa;
        --faint: #71717a;
        --line: rgba(255, 255, 255, 0.08);
        --line-strong: rgba(255, 255, 255, 0.15);
        --hairline: rgba(255, 255, 255, 0.12);
        --primary: #fafafa;
        --primary-hover: #e4e4e7;
        --on-primary: #09090b;
        --grid-dot: rgba(255, 255, 255, 0.06);
        --pulse-ring: rgba(250, 250, 250, 0.24);
        --pulse-glow: rgba(250, 250, 250, 0.10);
        --card-shadow: 0 28px 72px rgba(0, 0, 0, 0.65);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px 16px;
      overflow-x: hidden;
      position: relative;
      background-color: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .aura {
      position: fixed;
      inset: 0;
      pointer-events: none;
      background-image: radial-gradient(var(--grid-dot) 1px, transparent 1px);
      background-size: 20px 20px;
    }
    .card {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 404px;
      background: var(--surface);
      border: 1px solid var(--hairline);
      border-radius: 20px;
      padding: 26px 24px 22px;
      box-shadow: var(--card-shadow);
      text-align: center;
    }
    .brand-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--line);
      font-size: 11.5px;
      font-weight: 650;
      color: var(--muted);
      letter-spacing: 0.01em;
    }
    .brand-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--ink);
    }
    .orbit-stage {
      position: relative;
      height: 124px;
      display: flex;
      align-items: center;
      justify-content: center;
      margin: 14px auto 12px;
    }
    .orbit-ring {
      position: absolute;
      border-radius: 50%;
      border: 1px dashed var(--hairline);
      pointer-events: none;
    }
    .orbit-ring.r1 {
      width: 108px;
      height: 108px;
      border-color: var(--line-strong);
      animation: teaOrbitSpin 18s linear infinite;
    }
    .orbit-ring.r1::before {
      content: "";
      position: absolute;
      top: -3px;
      left: 50%;
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--ink);
      box-shadow: 0 0 8px var(--pulse-ring);
    }
    .orbit-ring.r2 {
      width: 146px;
      height: 146px;
      opacity: 0.65;
      animation: teaOrbitSpinRev 28s linear infinite;
    }
    .orbit-ring.r2::before {
      content: "";
      position: absolute;
      bottom: -2.5px;
      left: 50%;
      width: 4px;
      height: 4px;
      border-radius: 50%;
      background: var(--muted);
    }
    @keyframes teaOrbitSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    @keyframes teaOrbitSpinRev { from { transform: rotate(360deg); } to { transform: rotate(0deg); } }
    .av-btn {
      position: relative;
      z-index: 2;
      width: 76px;
      height: 76px;
      border-radius: 50%;
      border: 1.5px solid var(--hairline);
      background: #ffffff;
      padding: 2px;
      cursor: pointer;
      box-shadow: 0 0 0 0 var(--pulse-ring);
      animation: teaAvatarPulse 3.2s ease-in-out infinite;
      transition: transform 180ms ease;
    }
    .av-btn:hover { transform: scale(1.04); }
    .av-btn.is-flash { animation: teaAvatarFlash 520ms ease; }
    .av-btn img {
      width: 100%;
      height: 100%;
      border-radius: 50%;
      object-fit: cover;
      display: block;
      background: #ffffff;
    }
    @keyframes teaAvatarPulse {
      0%, 100% { box-shadow: 0 0 0 0 var(--pulse-ring), 0 0 22px var(--pulse-glow); }
      50% { box-shadow: 0 0 0 9px transparent, 0 0 30px var(--pulse-ring); }
    }
    @keyframes teaAvatarFlash {
      0% { box-shadow: 0 0 0 0 var(--ink); transform: scale(1); }
      45% { box-shadow: 0 0 0 14px transparent; transform: scale(1.06); }
      100% { box-shadow: 0 0 0 0 transparent; transform: scale(1); }
    }
    .beam {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      margin: 0 auto 14px;
      width: 228px;
      max-width: 100%;
    }
    .beam-node {
      font-size: 11.5px;
      font-weight: 650;
      color: var(--muted);
      white-space: nowrap;
      max-width: 86px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .beam-line {
      position: relative;
      flex: 1;
      height: 1px;
      background: var(--hairline);
      overflow: hidden;
    }
    .beam-line::after {
      content: "";
      position: absolute;
      top: -1px;
      left: -35%;
      width: 35%;
      height: 3px;
      border-radius: 999px;
      background: var(--ink);
      animation: teaSignalFlow 2.4s ease-in-out infinite;
    }
    @keyframes teaSignalFlow {
      0% { left: -35%; opacity: 0; }
      25% { opacity: 0.9; }
      75% { opacity: 0.9; }
      100% { left: 105%; opacity: 0; }
    }
    h1 {
      margin: 0;
      font-size: 18.5px;
      font-weight: 750;
      letter-spacing: -0.02em;
      color: var(--ink);
      line-height: 1.35;
    }
    .sub {
      margin: 6px 0 0;
      font-size: 13px;
      color: var(--muted);
      line-height: 1.55;
    }
    .specs {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 6px;
      margin-top: 14px;
    }
    .spec {
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--line);
      color: var(--muted);
      font-size: 11.5px;
      font-weight: 600;
    }
    .timer-wrap {
      margin-top: 14px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 11px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--line);
      font-size: 11.5px;
      font-weight: 600;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .actions {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-top: 18px;
    }
    .actions-secondary {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      width: 100%;
      height: 40px;
      padding: 0 14px;
      border-radius: 11px;
      border: 1px solid var(--line);
      background: var(--surface);
      color: var(--ink);
      font-family: inherit;
      font-size: 13.5px;
      font-weight: 650;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 140ms ease, border-color 140ms ease, transform 120ms ease;
    }
    .btn:hover { background: var(--surface-2); border-color: var(--line-strong); }
    .btn:active { transform: scale(0.985); }
    .btn-primary {
      background: var(--primary);
      color: var(--on-primary);
      border-color: var(--primary);
    }
    .btn-primary:hover {
      background: var(--primary-hover);
      border-color: var(--primary-hover);
    }
    .btn-soft {
      height: 36px;
      font-size: 12.5px;
      background: var(--surface-2);
      border-color: var(--line);
    }
    .btn-ghost {
      height: 36px;
      font-size: 12.5px;
      background: var(--surface);
      color: var(--muted);
      border-color: var(--line);
    }
    .btn-ghost:hover { color: var(--ink); }
    .hint {
      margin-top: 12px;
      font-size: 11.5px;
      color: var(--faint);
      line-height: 1.5;
    }
    html[data-app-focused="false"] *,
    html[data-app-focused="false"] *::before,
    html[data-app-focused="false"] *::after {
      animation: none !important;
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation: none !important; transition: none !important; }
    }
  </style>
</head>
<body>
  <div class="aura" aria-hidden="true"></div>
  <main class="card" data-testid="tea-invite-landing-card">
    <div class="brand-pill"><span class="brand-dot" aria-hidden="true"></span>Atmamis · 伙伴</div>
    <div class="orbit-stage">
      <div class="orbit-ring r2" aria-hidden="true"></div>
      <div class="orbit-ring r1" aria-hidden="true"></div>
      <button type="button" class="av-btn" id="btn-avatar-pulse" title="点击触发头像光晕脉冲" aria-label="${safeName} 的动态头像">
        <img src="${escapeTeaHtml(avatarUrl)}" alt="${safeName} 动态头像" />
      </button>
    </div>
    <div class="beam" aria-hidden="true">
      <span class="beam-node">${bridgeLeft}</span>
      <span class="beam-line"></span>
      <span class="beam-node">你的助理</span>
    </div>
    <h1>${titleHeading}</h1>
    <p class="sub">${escapeTeaHtml(bioLine)}</p>
    ${specTagsHtml}
    <div class="timer-wrap">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>
      <span id="tea-countdown" data-expires="${preview.expiresAt}">单次有效 · 正在计算剩余时间…</span>
    </div>
    <div class="actions">
      <a class="btn btn-primary" id="btn-open-app" href="${escapeTeaHtml(deepBase)}">打开 Atmamis 添加好友</a>
      <div class="actions-secondary">
        <a class="btn btn-soft" id="btn-open-web" href="${escapeTeaHtml(webBase)}">在网页版打开</a>
        <button class="btn btn-ghost" id="btn-copy-link" type="button">复制链接</button>
      </div>
    </div>
    <div class="hint" id="copy-status">打开应用后会弹出确认添加好友卡片，桌面端与手机端均可直接唤起。</div>
  </main>
  <script>
    (function () {
      var hash = window.location.hash || "";
      var appLink = ${escapeTeaInlineJson(deepBase)} + hash;
      var webLink = ${escapeTeaInlineJson(webBase)} + hash;
      var appBtn = document.getElementById("btn-open-app");
      var webBtn = document.getElementById("btn-open-web");
      var copyBtn = document.getElementById("btn-copy-link");
      var avBtn = document.getElementById("btn-avatar-pulse");
      var statusEl = document.getElementById("copy-status");
      var cdEl = document.getElementById("tea-countdown");
      if (appBtn) appBtn.setAttribute("href", appLink);
      if (webBtn) webBtn.setAttribute("href", webLink);
      function syncFocus() {
        var active = !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
        document.documentElement.setAttribute("data-app-focused", active ? "true" : "false");
      }
      syncFocus();
      document.addEventListener("visibilitychange", syncFocus);
      window.addEventListener("focus", syncFocus);
      window.addEventListener("blur", syncFocus);
      if (avBtn) {
        avBtn.addEventListener("click", function () {
          avBtn.classList.remove("is-flash");
          void avBtn.offsetWidth;
          avBtn.classList.add("is-flash");
        });
      }
      var expiresAt = Number(cdEl && cdEl.getAttribute("data-expires")) || 0;
      var cdTimer = null;
      function updateCountdown() {
        if (!cdEl || !expiresAt) return;
        var remain = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
        if (remain <= 0) {
          cdEl.textContent = "该邀请链接已过期，请联系好友重新发送";
          if (cdTimer) { clearInterval(cdTimer); cdTimer = null; }
          return;
        }
        var m = String(Math.floor(remain / 60)).padStart(2, "0");
        var s = String(remain % 60).padStart(2, "0");
        cdEl.textContent = "单次有效 · 剩余 " + m + ":" + s;
      }
      updateCountdown();
      if (expiresAt > Date.now()) {
        cdTimer = setInterval(updateCountdown, 1000);
      }
      if (copyBtn) {
        copyBtn.addEventListener("click", function () {
          var full = window.location.href;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(full).then(function () {
              if (statusEl) statusEl.textContent = "已复制完整邀请链接，粘贴到 Atmamis 即可添加好友。";
            }).catch(function () {
              if (statusEl) statusEl.textContent = "请从浏览器地址栏复制完整链接。";
            });
          } else if (statusEl) {
            statusEl.textContent = "请从浏览器地址栏复制完整链接。";
          }
        });
      }
      // Attempt automatic handoff to installed Atmamis app while preserving #k= fragment strictly client-side.
      try {
        var iframe = document.createElement("iframe");
        iframe.style.display = "none";
        iframe.src = appLink;
        document.body.appendChild(iframe);
        setTimeout(function () { iframe.remove(); }, 1500);
      } catch (e) {}
    })();
  </script>
</body>
</html>`;
}

function renderTeaInviteErrorHtml(serverUrl: string, message: string): string {
  const safeMsg = escapeTeaHtml(message);
  const homeUrl = escapeTeaHtml(serverUrl.replace(/\/+$/, "") || "/");
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>邀请链接已失效 · Atmamis 伙伴</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --ink: #111827;
      --muted: #52525b;
      --hairline: rgba(17, 24, 39, 0.12);
      --primary: #18181b;
      --on-primary: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #09090b;
        --surface: #111114;
        --ink: #f4f4f5;
        --muted: #a1a1aa;
        --hairline: rgba(255, 255, 255, 0.12);
        --primary: #fafafa;
        --on-primary: #09090b;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 20px;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    }
    .card {
      width: 100%;
      max-width: 380px;
      background: var(--surface);
      border: 1px solid var(--hairline);
      border-radius: 20px;
      padding: 28px 24px;
      text-align: center;
      box-shadow: 0 12px 36px rgba(15, 23, 42, 0.08);
    }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 750; }
    p { margin: 0 0 20px; font-size: 13.5px; color: var(--muted); line-height: 1.55; }
    a {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 40px;
      padding: 0 20px;
      border-radius: 11px;
      background: var(--primary);
      color: var(--on-primary);
      text-decoration: none;
      font-weight: 650;
      font-size: 13.5px;
    }
  </style>
</head>
<body>
  <main class="card">
    <h1>这条好友邀请已失效</h1>
    <p>${safeMsg}</p>
    <a href="${homeUrl}">打开 Atmamis</a>
  </main>
</body>
</html>`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(data);
}

function sendPage(res: ServerResponse, status: number, page: LandingPage, headOnly: boolean): void { res.writeHead(status, page.headers); res.end(headOnly ? undefined : page.html); }
function sendError(res: ServerResponse, status: number, code: RpcError["code"], message: string): void { sendJson(res, status, { error: { code, message } }); }
function plainEvent(m: string): EventInput {
  const prefix = /^([a-z][a-z.-]{1,20}):\s/i.exec(m);
  const kind = prefix && ["assistant", "live", "live.ai", "realtime", "assistant notice"].includes(prefix[1]!.toLowerCase()) ? prefix[1]!.toLowerCase() : "relay";
  const msg = kind === "relay" ? m : m.slice(prefix![0].length);
  return { kind, level: /^http error/.test(m) ? "error" : /\b(fail(ed|ure)?|error|rejected|refused|timeout|dropped)\b/i.test(m) ? "warn" : "info", msg };
}
function safeFrameId(id: unknown): string { return typeof id === "string" ? id : typeof id === "number" && Number.isFinite(id) ? String(id) : ""; }
function rpcSummary(method: string, params: unknown): Record<string, unknown> | undefined {
  if (privateRpcPayload(method) || !params || typeof params !== "object") return undefined;
  const p = params as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ["agent", "launcher", "space", "spaceId", "spaceName", "tabName", "folder", "command", "session", "path", "modelId", "thinkingLevel"]) if (typeof p[k] === "string") out[k] = p[k];
  if (typeof p.text === "string") out.text = p.text.length <= 200 ? p.text : Array.from(p.text).slice(0, 200).join("");
  if (typeof p.task === "string") out.task = p.task.length <= 200 ? p.task : Array.from(p.task).slice(0, 200).join("");
  if (Array.isArray(p.keys)) { const ks = p.keys.slice(0, 16).filter((k): k is string => typeof k === "string"); if (ks.length) out.keys = ks.join(" "); }
  if (method === "herdr.command" && p.args && typeof p.args === "object") { try { const e = JSON.stringify(p.args); if (typeof e === "string") out.args = e.slice(0, 200); } catch { /* ignore */ } }
  return Object.keys(out).length ? out : undefined;
}
function normalizeRpcError(raw: unknown): RpcError | undefined {
  if (!raw) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) return { code: "internal", message: typeof raw === "string" ? raw : "" };
  const obj = raw as { code?: unknown; message?: unknown };
  return { code: (typeof obj.code === "string" && obj.code ? obj.code : "internal") as RpcError["code"], message: typeof obj.message === "string" ? obj.message : "" };
}
function str(v: unknown, max: number): string | undefined { return typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined; }
