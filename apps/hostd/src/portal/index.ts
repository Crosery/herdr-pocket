import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  PORTAL_HEARTBEAT_MS, PORTAL_PULSE_INTERVAL_MS, PORTAL_SHARP_HOLD_PRESET, isPortalQualityMode, sanitizeViewerLogEntry,
  type Agent, type HostPortalCapabilities, type PortalComputerUseState, type PortalEgoSpaceState,
  type PortalFileTicket, type PortalFramePayload, type PortalInputAction, type PortalItem,
  type PortalKind, type PortalQualityMode, type PortalResilienceConfigExt,
  type PortalStreamEvent, type RemoteWindowInfo,
} from "@herdr-pocket/protocol";
import { PortalCaptureWatchdog, tickPortalWatcherPulse } from "./captureWatchdog.ts";
import { AdaptiveRefineScheduler, MicroChangeThrottle, resolveAdaptiveTargetWidth } from "./portalAdaptiveRefine.ts";
import { resolveDisplayScaleFromCapture } from "./portalCoordMap.ts";
import { stateDir } from "@herdr-pocket/update";
import type { AiBrowserEngine } from "../aiBrowserEngine.ts";
import type { ComputerUseEngine } from "../computerUseEngine.ts";
import { buildZshTtyctlEnv } from "../ptyTermios.ts";
import { CdpBrowserPool, type CdpSession } from "./cdpBrowser.ts";
import { PortalAudioRouter, type PortalOpenOptions, type PortalSubscribeOptions } from "./portalAudio.ts";
import {
  defaultQueryEgoTaskSpaces,
  ownershipToEgoPhase,
  resolveEgoBrowserBin,
  selectMatchingEgoSpaceWindow,
  type EgoTaskSpaceEntry,
} from "./egoSpace.ts";
import { openEgoPage, type EgoPageReader } from "./egoPage.ts";
import {
  APP_ALIASES,
  BROWSER_INITIAL_FALLBACK_CAPTURE_DELAY_MS,
  BROWSER_WINDOW_HINTS,
  EGO_PAGE_PREWARM_QUALITY,
  TERMINAL_APP_NAMES,
  buildEgoSubtitle,
  canServePrewarmedEgoFrame,
  expandAppHints,
  shouldPrewarmEgoPortal,
  shouldSyncRelayBrowserScreencast,
  titleMatchesHint,
  warmAiBrowserPortalFirstFrame,
  type AgentEgoSpaceBinding,
  type EgoPageWarmCacheEntry,
} from "./egoPageWarmup.ts";
import { OsCaptureDriver, computeCapabilities, linuxDisplayKey, withLinuxUserDisplay, type OsCaptureDeps } from "./osCapture.ts";
import { probeHostRemoteDesktop } from "./remoteDesktopProbe.ts";
import { formatOpenCuUnresolvedWindowError, isSameOpenCuIdentity, selectOpenCuBackgroundWindow, type OpenCuAppIdentity } from "./openCuWindowResolver.ts";
import { PortalSingleFlightCoordinator, hasPendingFirstFrameWatcher, makePortalCaptureGeneration, rescueInFlightFirstFrameToWatchers, shouldRestartWindowWatcherOnConfig } from "./portalSingleFlight.ts";
import { computePortalFrameFingerprint, normalizePortalWatcherTransport, resolvePortalTransportBudget, shouldSkipIdenticalPortalFrame, type PortalWatcherTransport } from "./lowBwProfile.ts";
import { PORTAL_BACKPRESSURE_RETRY_MS, PORTAL_CAPTURE_BACKPRESSURE_BYTES, PORTAL_RELAY_PRE_ACK_MAX_INFLIGHT, hasRenderablePortalPayload, isPortalVideoMime, resolveWatcherWireSeq, resolveWindowCreditEscapeMs, resolveWindowMaxInflight, shouldPausePortalForBackpressure } from "./watcherFlowControl.ts";
import { PortalFileTicketStore, bundleHtmlForRelay, listDirectoryForPortal, mimeForFilename, readChunkForRpc } from "./p2pFiles.ts";
import {
  PortalHookServer,
  TerminalInputLineTracker,
  classifyTarget,
  ensurePortalShims,
  extractAutoPortalIntents,
  parseEgoScreenSnapshot,
  parseOpenerArgs,
  type AutoPortalIntent,
  type EgoScreenSnapshot,
  type HookOpenPayload,
} from "./shims.ts";
import type { FilesOptions } from "../files.ts";

/** Fallback copy when OS window capture fails while Screen Recording permission is granted (must NOT mention permission keywords). */
export const WINDOW_CAPTURE_UNAVAILABLE_FALLBACK = "当前无法捕获该系统窗口画面（窗口可能已最小化、被隐藏或已关闭，等待恢复）";

export interface PortalManagerDeps {
  hostId: () => string;
  getAgents: () => Agent[];
  getTerminals: () => Map<string, { address: string; cwd?: string | null; pid?: number; foreground?: { pid?: number; argv?: string[] } | null }>;
  getFilesOptions: (agentCwd?: string) => FilesOptions;
  getDirectInfo: () => { port: number | null; addrs: string[]; connectedCount: number };
  hasRemoteViewers: () => boolean;
  onPortalEvent: (event: PortalStreamEvent) => void;
  captureDeps?: OsCaptureDeps;
  openEgoPage?: typeof openEgoPage;
  queryEgoTaskSpaces?: (serverName?: string) => Promise<EgoTaskSpaceEntry[]>;
  stateDir?: string;
  /** Optional structured logger sink for portal warnings/errors (defaults to stderr warn on failures). */
  log?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

const MAX_PORTAL_ITEMS = 40;
// Legacy non-binary watchers batch ACKs in pairs (`BROWSER_FRAME_WINDOW = 2`).
// Binary / high-FPS streams use an adaptive sliding window sized to BDP (`ceil(fps * rttMs / 1000) + 2`,
// bounded to `4..12`, default `6`) so remote streaming sustains 30–60fps without stop-and-wait starvation.
const BROWSER_FRAME_WINDOW = 2;
const BROWSER_ADAPTIVE_WINDOW_DEFAULT = 6;
const BROWSER_ADAPTIVE_WINDOW_MIN = 4;
const BROWSER_ADAPTIVE_WINDOW_MAX = 12;
const WINDOW_CREDIT_WAIT_MS = 4;
const PORTAL_RTT_HISTORY = 32;
// Observe eight pairs before resizing. With at least one in three frames superseded,
// the requested rate already exceeds delivery by 50%, so react after half a sample.
const BROWSER_MOTION_SAMPLE = 8 * BROWSER_FRAME_WINDOW;
const BROWSER_REPLACEMENT_RATIO = 0.2;
const BROWSER_SEVERE_REPLACEMENT_RATIO = 1 / 3;
// Preserve the existing high-rate local profile, motion quality floor and recovery
// cadence. Only observed replacement pressure can bypass the RTT-based cooldown.
const HIGH_RATE_FPS = 60;
const ABR_MIN_WIDTH = 960;
/** Lower ABR width floor for high-RTT WAN links (> 220ms EWMA) so remote streams keep frame size compact. */
const ABR_WAN_MIN_WIDTH = 640;
/** EWMA RTT threshold (ms) above which WAN adaptive throttling tightens in-flight frames and lowers width floor. */
const WAN_HIGH_RTT_THRESHOLD_MS = 220;
/** Severe EWMA RTT threshold (ms) above which in-flight frames drop to strict single-frame-in-flight. */
const WAN_EXTREME_RTT_THRESHOLD_MS = 400;
const WAN_HIGH_RTT_MAX_WINDOW = 2;
const WAN_EXTREME_RTT_MAX_WINDOW = 1;
const ABR_COOLDOWN_MS = 4_000;
const ABR_SLOW_WIDTH_FACTOR = 0.82;
const ABR_BROWSER_MIN_QUALITY = 40; // Page.startScreencast clamps JPEGs at 40.
const ABR_WINDOW_MIN_QUALITY = 38;
const AUTO_DEDUP_MS = 4000;
const PENDING_WINDOW_INTENT_TTL_MS = 8000;
const EGO_SPACE_SYNC_MS = 2500;
/** Duration during which OpenCU's pushed Retina frame acts as the sole primary producer before polling osCapture. */
const CU_PRIMARY_FRAME_FRESH_MS = 2500;
/** Aspect-ratio tolerance (3%) for recognizing proportional downscales (e.g. 1728x1003 -> 960x556) without triggering geometry oscillation. */
const CANONICAL_PROPORTIONAL_ASPECT_TOLERANCE = 0.03;
/** Post-action capture poke delays (ms) so OpenCU write actions without inline screenshots reflect in live streams in <250ms. */
const POST_ACTION_POKE_DELAYS_MS = [16, 120] as const;
const SCREEN_FOREGROUND_THROTTLE_MS = 8000;
const PROCESS_TREE_MAX_HOPS = 14;
const XSERVER_APP_RE = /\b(?:vcxsrv|x410|xming|xwin|mobaxterm|msrdc|wslg)\b/i;

interface PendingWindowIntent {
  agentKey: string;
  expiresAt: number;
  appHints: string[];
  titleHint?: string;
  urlHint?: string;
  isWsl?: boolean;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface PortalWatcher {
  viewerId?: string;
  portalId?: string;
  agentKey?: string;
  transport: PortalWatcherTransport;
  send: (ev: PortalStreamEvent) => void;
  timer?: NodeJS.Timeout;
  heartbeatTimer?: NodeJS.Timeout;
  offBrowser?: () => void;
  browser?: {
    session: CdpSession;
    pending?: PortalFramePayload;
    probe?: NodeJS.Timeout;
    resizedAfter?: number;
    sent: number;
    replaced: number;
  };
  fps: number;
  maxWidth: number;
  quality: number;
  showCursor: boolean;
  binaryFrames?: boolean;
  adaptiveWindow?: boolean;
  videoCodecs?: Array<"h264" | "hevc">;
  everAcceptedVideo?: boolean;
  pendingKeyframe?: boolean;
  lastNativeSeq?: string;
  lastHash?: string;
  lastSentAt?: number;
  hasAck?: boolean;
  lastSentSeq: number;
  lastSourceSeq?: number;
  lastAckedSeq: number;
  getBufferedBytes?: () => number;
  sentAtBySeq: Map<number, number>;
  pumpGen?: number;
  rttEwmaMs: number;
  effectiveQuality: number;
  effectiveMaxWidth: number;
  slowStreak: number;
  fastStreak: number;
  lastAbrChangeAt: number;
  lastRelayBudgetSig?: string;
  initialCaptureTimer?: NodeJS.Timeout;
  qualityMode: PortalQualityMode;
  encoderFrames: number;
  inputSeq: number;
  lastPulseSentAt: number;
  watchdog?: PortalCaptureWatchdog;
  refine?: AdaptiveRefineScheduler;
  microThrottle?: MicroChangeThrottle;
}

function browserFrameWindow(w: PortalWatcher): number {
  if (!w.binaryFrames && !w.adaptiveWindow) {
    return BROWSER_FRAME_WINDOW;
  }
  if (w.rttEwmaMs >= WAN_EXTREME_RTT_THRESHOLD_MS) {
    return WAN_EXTREME_RTT_MAX_WINDOW;
  }
  if (w.rttEwmaMs >= WAN_HIGH_RTT_THRESHOLD_MS) {
    return WAN_HIGH_RTT_MAX_WINDOW;
  }
  if (w.rttEwmaMs <= 0) return BROWSER_ADAPTIVE_WINDOW_DEFAULT;
  return Math.max(
    BROWSER_ADAPTIVE_WINDOW_MIN,
    Math.min(BROWSER_ADAPTIVE_WINDOW_MAX, Math.ceil((w.fps * w.rttEwmaMs) / 1000) + 2),
  );
}

function resetMotionSample(w: PortalWatcher): void {
  if (!w.browser) return;
  w.browser.sent = w.browser.replaced = 0;
  // Backlog of the old size can otherwise cause another downgrade before the first
  // frame of the new size reaches the viewer. Wait for a post-change ACK, not a timer.
  w.browser.resizedAfter = w.browser.pending?.seq ?? w.lastSentSeq;
}

// A bounded queue can keep RTT low while replacing half the motion. Scale pixel area
// by the delivered fraction. Never count PNG settles or the unacknowledged startup.
function takeMotionScale(w: PortalWatcher): number {
  const cast = w.browser;
  if (!cast || cast.sent < 2 * BROWSER_FRAME_WINDOW) return 1;
  const total = cast.sent + cast.replaced;
  const loss = cast.replaced / total;
  const severe = loss >= BROWSER_SEVERE_REPLACEMENT_RATIO;
  if (total < (severe ? BROWSER_MOTION_SAMPLE / 2 : BROWSER_MOTION_SAMPLE)) return 1;
  const scale = w.fps < HIGH_RATE_FPS && loss >= BROWSER_REPLACEMENT_RATIO ? Math.sqrt(cast.sent / total) : 1;
  cast.sent = cast.replaced = 0;
  return scale;
}

export class PortalManager {
  private deps: PortalManagerDeps;
  readonly tickets = new PortalFileTicketStore();
  readonly browser: CdpBrowserPool;
  private readonly pageAudio = new PortalAudioRouter();
  readonly capture: OsCaptureDriver;
  private hookServer: PortalHookServer | null = null;
  private items = new Map<string, PortalItem>();
  private itemSeq = 0;
  private windowSeq = 0;
  private shimsInfo: { shimsDir: string; browserShim: string; execWrapper?: string } | null = null;
  private seenOAuthUrls = new Set<string>();
  private inputTracker = new TerminalInputLineTracker();
  private recentAutoKeys = new Map<string, number>();
  private lastForegroundCheckAt = new Map<string, number>();
  private baselineWindowIds: Set<string> | null = null;
  private baselineFgPids = new Set<number>();
  private baselineInitPromise: Promise<void> | null = null;
  private autoWindowMeta = new Map<string, { portalId: string; windowId: string; openedAt: number; missCount: number }>();
  private lastTerminalFgPid = new Map<string, number>();
  private pendingWindowIntents = new Map<string, PendingWindowIntent[]>();
  private egoPages = new Map<
    string,
    {
      reader: EgoPageReader;
      inFlight?: Promise<PortalFramePayload | null>;
      inFlightQuality?: number;
      inFlightCallers?: Set<() => boolean>;
      desiredQuality?: number;
      desiredGen: number;
      warmCache?: EgoPageWarmCacheEntry;
    }
  >();
  private egoBindings = new Map<string, AgentEgoSpaceBinding>();
  private egoSyncTimer: NodeJS.Timeout | null = null;
  private egoSyncInFlight = new Map<string, Promise<PortalItem | null>>();
  private scanTimer: NodeJS.Timeout | null = null;
  private scanFollowupTimers: NodeJS.Timeout[] = [];
  private scanInFlight: Promise<void> | null = null;
  private lastScanAt = 0;
  private windowDeltaTimer: NodeJS.Timeout | null = null;
  private windowDeltaInFlight = false;
  private knownWindows = new Map<string, { appName: string; title: string }>();
  private windowBaselineSeeded = false;
  private browserReviving = new Map<string, Promise<void>>();
  private pokeTimers = new Map<string, NodeJS.Timeout>();
  private postActionPokeTimers = new Map<string, NodeJS.Timeout[]>();
  private streamWatchers = new Map<string, PortalWatcher>();
  private inputMoveInFlight = new Set<string>();
  private inputMoveQueued = new Map<string, PortalInputAction>();
  private capsCache: { value: HostPortalCapabilities; at: number } | null = null;
  private capsInFlight: Promise<HostPortalCapabilities> | null = null;
  private windowsCache: { value: RemoteWindowInfo[]; at: number } | null = null;
  private windowsInFlight: Promise<RemoteWindowInfo[]> | null = null;
  private aiBrowserEngine: AiBrowserEngine | null = null;
  private aiBrowserSessionByPortal = new Map<string, CdpSession | null>();
  private aiBrowserNetEmitAt = new Map<string, number>();
  private lastAiActionStamp = 0;
  private computerUseEngine: ComputerUseEngine | null = null;
  private cuLastFrames = new Map<string, PortalFramePayload>();
  private resolvedCuWindowByPortal = new Map<string, RemoteWindowInfo>();
  private cuIdentityByPortal = new Map<string, OpenCuAppIdentity>();
  private cuWindowMissCountByPortal = new Map<string, number>();
  private controlEpochByPortal = new Map<string, number>();
  private geometryEpochByPortal = new Map<string, number>();
  private portalConfigEpochByPortal = new Map<string, number>();
  private captureSingleFlight = new PortalSingleFlightCoordinator();

  private nextAiActionStamp(candidate?: number): number {
    const base = Math.max(
      Date.now(),
      typeof candidate === "number" && Number.isFinite(candidate) ? candidate : 0,
    );
    const next = base > this.lastAiActionStamp ? base : this.lastAiActionStamp + 1;
    this.lastAiActionStamp = next;
    return next;
  }

  private clearPostActionPokes(portalId: string): void {
    const timers = this.postActionPokeTimers.get(portalId);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    this.postActionPokeTimers.delete(portalId);
  }

  private getControlEpoch(portalId: string): number {
    return this.controlEpochByPortal?.get(portalId) ?? 1;
  }

  private bumpControlEpoch(portalId: string): number {
    const map = (this.controlEpochByPortal ??= new Map());
    const next = (map.get(portalId) ?? 1) + 1;
    map.set(portalId, next);
    // Any takeover / resume / stop / window-change immediately fences queued pointer moves.
    this.inputMoveQueued?.delete(portalId); this.captureSingleFlight?.invalidate(portalId);
    const item = this.items.get(portalId);
    if (item) item.controlEpoch = next;
    return next;
  }

  private getGeometryEpoch(portalId: string): number {
    return this.geometryEpochByPortal?.get(portalId) ?? 1;
  }

  private bumpGeometryEpoch(portalId: string): number {
    const map = (this.geometryEpochByPortal ??= new Map());
    const next = (map.get(portalId) ?? 1) + 1;
    map.set(portalId, next);
    this.cuLastFrames?.delete(portalId); this.captureSingleFlight?.invalidate(portalId);
    const item = this.items.get(portalId);
    if (item) {
      item.geometryEpoch = next;
      item.logicalWidth = undefined;
      item.logicalHeight = undefined;
      item.displayScale = undefined;
    }
    return next;
  }

  private getPortalConfigEpoch(portalId: string): number {
    return this.portalConfigEpochByPortal?.get(portalId) ?? 0;
  }

  private bumpPortalConfigEpoch(portalId: string): number {
    const map = (this.portalConfigEpochByPortal ??= new Map());
    const next = (map.get(portalId) ?? 0) + 1;
    map.set(portalId, next);
    return next;
  }

  /**
   * Computes canonical logical/pixel geometry so mixed 2x Retina OpenCU frames (e.g. 1280x936) and
   * 1x portal captures (e.g. 640x468) never cause stage dimensions to oscillate by 50%.
   */
  private applyCanonicalFrameGeometry(
    item: PortalItem,
    pixelWidth: number,
    pixelHeight: number,
    source: "opencu" | "os_capture",
    authoritativeBounds?: { width: number; height: number } | null,
    mime?: string,
  ): {
    width: number;
    height: number;
    logicalWidth: number;
    logicalHeight: number;
    displayScale: number;
    geometryEpoch: number;
  } {
    const geometryEpoch = this.getGeometryEpoch(item.id);
    const prevLogicalW = item.logicalWidth;
    const prevLogicalH = item.logicalHeight;
    const prevScale = item.displayScale;

    let logicalWidth = prevLogicalW && prevLogicalW > 0 ? prevLogicalW : pixelWidth;
    let logicalHeight = prevLogicalH && prevLogicalH > 0 ? prevLogicalH : pixelHeight;
    let displayScale = prevScale && prevScale > 0 ? prevScale : 1;

    const hasAuthoritativeBounds =
      Boolean(authoritativeBounds) &&
      Number.isFinite(authoritativeBounds!.width) &&
      Number.isFinite(authoritativeBounds!.height) &&
      authoritativeBounds!.width > 0 &&
      authoritativeBounds!.height > 0;

    const isProportionalAspect = (w1: number, h1: number, w2: number, h2: number): boolean => {
      if (w1 <= 0 || h1 <= 0 || w2 <= 0 || h2 <= 0) return false;
      const r1 = w1 / h1;
      const r2 = w2 / h2;
      return Math.abs(r1 - r2) / Math.max(r1, r2) <= CANONICAL_PROPORTIONAL_ASPECT_TOLERANCE;
    };

    if (hasAuthoritativeBounds) {
      // Authoritative logical OS window bounds remain invariant across PiP/Tab/Modal/ABR maxWidth changes.
      logicalWidth = Math.max(1, Math.round(authoritativeBounds!.width));
      logicalHeight = Math.max(1, Math.round(authoritativeBounds!.height));
      displayScale = resolveDisplayScaleFromCapture(pixelWidth, logicalWidth, logicalHeight, prevLogicalW, prevLogicalH, prevScale);
    } else if (prevLogicalW && prevLogicalH) {
      const prevCanonicalW = Math.round(prevLogicalW * displayScale);
      const prevCanonicalH = Math.round(prevLogicalH * displayScale);
      // 1x downsampled capture of an existing 2x Retina window (exact half size within 2px rounding)
      const isHalfScaleMatch =
        source === "os_capture" &&
        Math.abs(pixelWidth * 2 - prevCanonicalW) <= 2 &&
        Math.abs(pixelHeight * 2 - prevCanonicalH) <= 2;
      // Proportional downscale (e.g. PiP maxWidth=960 scaling 1728x1003 -> 960x556):
      // preserve canonical logical dimensions & aspect ratio so frames never drop or pillarbox.
      const isProportionalDownscale =
        source === "os_capture" &&
        pixelWidth <= prevCanonicalW + 2 &&
        pixelHeight <= prevCanonicalH + 2 &&
        isProportionalAspect(pixelWidth, pixelHeight, prevLogicalW, prevLogicalH);
      // 2x Retina push upgrading an earlier 1x logical capture
      const isDoubleScaleUpgrade =
        source === "opencu" &&
        Math.abs(pixelWidth - prevLogicalW * 2) <= 2 &&
        Math.abs(pixelHeight - prevLogicalH * 2) <= 2;
      // Higher-res proportional Retina push arriving after an earlier maxWidth-downscaled os_capture (e.g. 960x556 -> 1728x1003)
      const isProportionalRetinaUpgrade =
        source === "opencu" &&
        item.computerUse?.platform === "macos" &&
        pixelWidth >= 640 &&
        pixelHeight >= 360 &&
        pixelWidth > prevCanonicalW &&
        isProportionalAspect(pixelWidth, pixelHeight, prevLogicalW, prevLogicalH);

      if (isHalfScaleMatch) {
        logicalWidth = pixelWidth;
        logicalHeight = pixelHeight;
        displayScale = 2;
      } else if (isProportionalDownscale) {
        logicalWidth = prevLogicalW;
        logicalHeight = prevLogicalH;
      } else if (isDoubleScaleUpgrade) {
        logicalWidth = prevLogicalW;
        logicalHeight = prevLogicalH;
        displayScale = 2;
      } else if (isProportionalRetinaUpgrade) {
        logicalWidth = Math.max(1, Math.round(pixelWidth / 2));
        logicalHeight = Math.max(1, Math.round(pixelHeight / 2));
        displayScale = 2;
      } else if (Math.abs(pixelWidth - prevCanonicalW) > 4 || Math.abs(pixelHeight - prevCanonicalH) > 4) {
        // Real window resize: adopt new logical dimensions cleanly.
        logicalWidth = pixelWidth;
        logicalHeight = pixelHeight;
        displayScale = 1;
      }
    } else if (
      source === "opencu" &&
      item.computerUse?.platform === "macos" &&
      mime !== "image/jpeg" &&
      pixelWidth >= 640 &&
      pixelHeight >= 360
    ) {
      logicalWidth = Math.max(1, Math.round(pixelWidth / 2));
      logicalHeight = Math.max(1, Math.round(pixelHeight / 2));
      displayScale = 2;
    }

    item.logicalWidth = logicalWidth;
    item.logicalHeight = logicalHeight;
    item.displayScale = displayScale;
    item.geometryEpoch = geometryEpoch;
    item.width = Math.round(logicalWidth * displayScale);
    item.height = Math.round(logicalHeight * displayScale);
    return {
      width: pixelWidth,
      height: pixelHeight,
      logicalWidth,
      logicalHeight,
      displayScale,
      geometryEpoch,
    };
  }

  constructor(deps: PortalManagerDeps) {
    this.deps = deps;
    const sDir = deps.stateDir ?? stateDir();
    this.browser = new CdpBrowserPool(`${sDir}/portal-chrome`);
    this.capture = new OsCaptureDriver(deps.captureDeps);
  }

  // A browser portal can follow several CDP targets, each with its own seq
  // starting at one. Preserve stable numbers for replay and keep the viewer
  // watermark monotonic when switching tabs or reviving a crashed session.
  private browserSequences?: WeakMap<PortalItem, { session: WeakRef<CdpSession>; offset: number; last: number }>;
  private bindBrowserFrame(portalId: string, session: CdpSession, frame: PortalFramePayload): PortalFramePayload {
    const item = this.items.get(portalId);
    let seq = frame.seq;
    if (item) {
      const counters = this.browserSequences ??= new WeakMap();
      let counter = counters.get(item);
      if (counter?.session.deref() !== session) {
        const offset = counter ? Math.max(0, counter.last + 1 - frame.seq) : 0;
        counter = { session: new WeakRef(session), offset, last: 0 };
        counters.set(item, counter);
      }
      seq += counter.offset;
      counter.last = Math.max(counter.last, seq);
    }
    return frame.portalId === portalId && seq === frame.seq ? frame : { ...frame, portalId, seq };
  }

  private resolveBrowserSession(portalId: string): CdpSession | undefined {
    const item = this.items.get(portalId);
    if (item?.aiBrowserSpaceId && this.aiBrowserEngine) {
      return this.aiBrowserEngine.getActiveSession(item.aiBrowserSpaceId) ?? undefined;
    }
    return this.browser.get(portalId);
  }

  private canonicalizeAgentKey(rawAgentKey?: string): string | undefined {
    const raw = rawAgentKey?.trim();
    if (!raw) return undefined;
    if (raw === "__assistant__" || raw.includes("/")) return raw;

    const hostId = this.deps.hostId()?.trim();
    if (!hostId) return raw;

    const bare = raw.startsWith("hc:") ? raw.slice(3) : raw;
    const agents = this.deps.getAgents();
    const matchedAgent = agents.find(
      (a) =>
        a.key === raw ||
        a.localId === raw ||
        a.localId === bare ||
        `${a.source}:${a.localId}` === raw ||
        a.key === `${hostId}/hc:${bare}` ||
        a.key === `${hostId}/${raw}`,
    );
    if (matchedAgent) {
      if (matchedAgent.key && matchedAgent.key.includes("/")) return matchedAgent.key;
      const source = matchedAgent.source || "hc";
      return `${hostId}/${source}:${matchedAgent.localId}`;
    }

    const terms = this.deps.getTerminals();
    if (terms.has(raw) || terms.has(bare)) {
      return `${hostId}/hc:${bare}`;
    }
    for (const t of terms.values()) {
      if (t.address === raw || t.address === bare) {
        return `${hostId}/hc:${bare}`;
      }
    }

    return raw;
  }

  bindAiBrowserEngine(engine: AiBrowserEngine): void {
    this.aiBrowserEngine = engine;
    engine.setHooks({
      onSpaceChanged: (space, session, agentKey) => {
        const portalId = `ptl-aib-${space.id}`;
        engine.setSpacePortalId(space.id, portalId);
        const activePg = space.pages.find((p) => p.active) ?? space.pages[0];
        const phaseLabel =
          space.ownership === "agentHandoff"
            ? "等你接管"
            : space.ownership === "agentWorking"
              ? "AI 操作中"
              : "已接管";
        const subtitle = [space.statusText || phaseLabel, activePg?.url].filter(Boolean).join(" · ");
        const nextUrl = activePg?.url || "about:blank";
        const nextTitle = space.name || activePg?.title || "AI 浏览器";
        const nextNet = space.networkCount ?? 0;
        const nextAgentKey = this.canonicalizeAgentKey(space.ownerAgentId ?? agentKey);
        const nextPages: NonNullable<PortalItem["aiBrowserPages"]> = space.pages.map((p) => ({
          label: p.label,
          title: p.title || p.url || "新标签页",
          url: p.url || "about:blank",
          active: Boolean(p.active),
        }));
        const pagesSig = (pages?: PortalItem["aiBrowserPages"]): string =>
          (pages ?? []).map((p) => `${p.label}\0${p.title}\0${p.url}\0${p.active ? "1" : "0"}`).join("\n");

        const existing = this.items.get(portalId);
        const isAiActive = space.ownership === "agentWorking" || space.ownership === "agentHandoff";
        if (!existing) {
          const initialActionAt = isAiActive ? this.nextAiActionStamp(space.cursor?.at) : undefined;
          const item: PortalItem = {
            id: portalId,
            hostId: this.deps.hostId(),
            ...(nextAgentKey ? { agentKey: nextAgentKey } : {}),
            kind: "browser",
            title: nextTitle,
            subtitle,
            url: nextUrl,
            canInteract: true,
            createdAt: space.createdAt ?? Date.now(),
            updatedAt: Date.now(),
            aiBrowserSpaceId: space.id,
            aiBrowserPageLabel: space.activePage,
            aiBrowserOwnership: space.ownership,
            ...(space.statusText ? { aiBrowserStatusText: space.statusText } : {}),
            aiBrowserNetworkCount: nextNet,
            ...(space.cursor ? { aiBrowserCursor: space.cursor } : {}),
            ...(initialActionAt !== undefined ? { aiBrowserLastActionAt: initialActionAt } : {}),
            aiBrowserPages: nextPages,
          };
          this.items.set(portalId, item);
          this.pruneItems();
          this.aiBrowserSessionByPortal.set(portalId, session);
          this.emitEvent("opened", item);
          this.attachBrowserWatchersForPortal(portalId);
          warmAiBrowserPortalFirstFrame({
            item,
            session,
            isCurrent: () => this.items.get(portalId) === item && this.aiBrowserSessionByPortal.get(portalId) === session,
            bindFrame: (frame) => this.bindBrowserFrame(portalId, session!, frame),
            emitFrame: (frame) => this.emitPortalFrame(item, frame),
            allowCaptureIfEmpty: Boolean(
              item.url && item.url !== "about:blank" && (this.deps.hasRemoteViewers() || [...this.streamWatchers.values()].some((w) => w.portalId === portalId)),
            ),
          });
          return;
        }

        const prevSession = this.aiBrowserSessionByPortal.get(portalId) ?? null;
        const sessionChanged = prevSession !== session;
        const agentKeyChanged = Boolean(nextAgentKey && existing.agentKey !== nextAgentKey);
        const pagesChanged = pagesSig(existing.aiBrowserPages) !== pagesSig(nextPages);
        const aiActionChanged =
          isAiActive &&
          (sessionChanged ||
            pagesChanged ||
            existing.url !== nextUrl ||
            existing.aiBrowserPageLabel !== space.activePage ||
            existing.aiBrowserOwnership !== space.ownership ||
            existing.aiBrowserStatusText !== space.statusText ||
            existing.aiBrowserCursor?.at !== space.cursor?.at ||
            existing.aiBrowserCursor?.x !== space.cursor?.x ||
            existing.aiBrowserCursor?.y !== space.cursor?.y ||
            existing.aiBrowserCursor?.fromX !== space.cursor?.fromX ||
            existing.aiBrowserCursor?.fromY !== space.cursor?.fromY ||
            existing.aiBrowserCursor?.op !== space.cursor?.op ||
            existing.aiBrowserCursor?.label !== space.cursor?.label);
        const structuralChanged =
          aiActionChanged ||
          sessionChanged ||
          agentKeyChanged ||
          pagesChanged ||
          existing.title !== nextTitle ||
          existing.url !== nextUrl ||
          existing.aiBrowserPageLabel !== space.activePage ||
          existing.aiBrowserOwnership !== space.ownership ||
          existing.aiBrowserStatusText !== space.statusText ||
          existing.aiBrowserCursor?.at !== space.cursor?.at ||
          existing.aiBrowserCursor?.x !== space.cursor?.x ||
          existing.aiBrowserCursor?.y !== space.cursor?.y ||
          existing.aiBrowserCursor?.fromX !== space.cursor?.fromX ||
          existing.aiBrowserCursor?.fromY !== space.cursor?.fromY ||
          existing.aiBrowserCursor?.op !== space.cursor?.op ||
          existing.aiBrowserCursor?.label !== space.cursor?.label;

        if (!structuralChanged) {
          const now = Date.now();
          const lastNetAt = this.aiBrowserNetEmitAt.get(portalId) ?? 0;
          if (existing.aiBrowserNetworkCount === nextNet || now - lastNetAt < 350) {
            return;
          }
          this.aiBrowserNetEmitAt.set(portalId, now);
        }

        existing.title = nextTitle;
        existing.subtitle = subtitle;
        existing.url = nextUrl;
        if (nextAgentKey) existing.agentKey = nextAgentKey;
        existing.aiBrowserPageLabel = space.activePage;
        existing.aiBrowserOwnership = space.ownership;
        existing.aiBrowserStatusText = space.statusText;
        existing.aiBrowserNetworkCount = nextNet;
        existing.aiBrowserCursor = space.cursor;
        if (aiActionChanged) {
          existing.aiBrowserLastActionAt = this.nextAiActionStamp(space.cursor?.at);
        }
        existing.aiBrowserPages = nextPages;
        existing.updatedAt = Date.now();

        if (sessionChanged) {
          this.aiBrowserSessionByPortal.set(portalId, session);
          this.attachBrowserWatchersForPortal(portalId);
          prevSession?.pauseScreencastIfIdle?.();
          warmAiBrowserPortalFirstFrame({
            item: existing,
            session,
            isCurrent: () => this.items.get(portalId) === existing && this.aiBrowserSessionByPortal.get(portalId) === session,
            bindFrame: (frame) => this.bindBrowserFrame(portalId, session!, frame),
            emitFrame: (frame) => this.emitPortalFrame(existing, frame),
            allowCaptureIfEmpty: true,
          });
        }
        this.emitEvent("updated", existing);
      },
      onSpaceClosed: (spaceId) => {
        const portalId = `ptl-aib-${spaceId}`;
        this.aiBrowserSessionByPortal.delete(portalId);
        this.aiBrowserNetEmitAt.delete(portalId);
        if (this.items.has(portalId)) {
          this.closePortal(portalId);
        }
      },
    });
  }

  bindComputerUseEngine(engine: ComputerUseEngine): void {
    this.computerUseEngine = engine;
    engine.setHooks({
      onSessionChanged: (snap) => {
        const portalId = snap.portalId;
        const nextAgentKey = this.canonicalizeAgentKey(snap.agentKey);
        const modeLabel =
          snap.platform === "android"
            ? snap.mode === "agent-desktop"
              ? "Android 虚拟屏"
              : "Android 设备"
            : snap.platform === "macos"
              ? snap.mode === "agent-desktop"
                ? "macOS 虚拟桌面"
                : "macOS 后台"
              : snap.platform === "windows"
                ? snap.mode === "agent-desktop"
                  ? "Windows 虚拟桌面"
                  : "Windows 桌面"
                : "Linux X11";
        const phaseLabel =
          snap.ownership === "stoppedByPerson"
            ? "已人工急停"
            : snap.ownership === "agentHandoff"
              ? "等你接管"
              : snap.ownership === "user"
                ? "已接管"
                : "AI 操作中";
        const nextTitle = snap.targetApp
          ? `${snap.targetApp} · ${modeLabel}`
          : snap.androidSerial
            ? `Android ${snap.androidSerial} · ${modeLabel}`
            : `桌面操控 · ${modeLabel}`;
        const nextSubtitle = [snap.statusText || phaseLabel, snap.handoffReason].filter(Boolean).join(" · ");

        const nextWindowId =
          snap.platform === "android"
            ? `android:${snap.androidSerial || snap.sessionId}`
            : snap.platform === "macos" && snap.mode === "agent-desktop" && snap.displayId
              ? `display:${snap.displayId.replace(/^display:/, "")}`
              : snap.windowId || undefined;

        const cuState: PortalComputerUseState = {
          sessionId: snap.sessionId,
          platform: snap.platform,
          mode: snap.mode,
          ownership: snap.ownership,
          ...(snap.targetApp ? { targetApp: snap.targetApp } : {}),
          ...(snap.windowId ? { windowId: snap.windowId } : {}),
          ...(snap.displayId ? { displayId: snap.displayId } : {}),
          ...(snap.androidSerial ? { androidSerial: snap.androidSerial } : {}),
          ...(snap.statusText ? { statusText: snap.statusText } : {}),
          ...(snap.handoffReason ? { handoffReason: snap.handoffReason } : {}),
          ...(snap.stopCode ? { stopCode: snap.stopCode } : {}),
          ...(snap.consentPending ? { consentPending: snap.consentPending } : {}),
          ...(snap.cursor ? { cursor: snap.cursor } : {}),
          upstreamVersion: snap.upstreamVersion,
          upstreamRepoUrl: snap.upstreamRepoUrl,
        };

        const nextIdentity: OpenCuAppIdentity = {
          ...(snap.targetApp ? { targetApp: snap.targetApp, displayName: snap.targetApp } : {}),
          ...(snap.targetAppBundleId ? { bundleId: snap.targetAppBundleId } : {}),
          ...(snap.targetAppPid !== undefined ? { pid: snap.targetAppPid } : {}),
        };
        const existing = this.items.get(portalId);
        if (!existing) {
          // Do not pop open a blank PiP when an initial desktop session probe (`initialize` / `agent_desktop status`)
          // runs with no active display, window, targetApp, consent prompt, or handoff yet.
          const isBlankStatusProbe =
            snap.platform !== "android" &&
            !nextWindowId &&
            !snap.displayId &&
            !snap.targetApp &&
            !snap.androidSerial &&
            !snap.consentPending &&
            !snap.handoffReason &&
            snap.ownership === "agentWorking" &&
            (!snap.statusText || snap.statusText === "检查虚拟桌面" || snap.statusText === "虚拟桌面未启动");
          if (isBlankStatusProbe) return;
          this.cuIdentityByPortal.set(portalId, nextIdentity);
          const controlEpoch = this.getControlEpoch(portalId);
          const geometryEpoch = this.getGeometryEpoch(portalId);
          const item: PortalItem = {
            id: portalId,
            hostId: this.deps.hostId(),
            ...(nextAgentKey ? { agentKey: nextAgentKey } : {}),
            kind: "window",
            title: nextTitle,
            subtitle: nextSubtitle,
            ...(nextWindowId ? { windowId: nextWindowId } : {}),
            controlEpoch,
            geometryEpoch,
            canInteract: true,
            createdAt: snap.createdAt,
            updatedAt: Date.now(),
            computerUse: cuState,
          };
          this.items.set(portalId, item);
          this.pruneItems();
          this.emitEvent("opened", item);
          return;
        }

        const prevOwnership = existing.computerUse?.ownership;
        const prevWindowId = existing.windowId;
        const cachedWin = this.resolvedCuWindowByPortal.get(portalId);
        const prevIdentity = this.cuIdentityByPortal.get(portalId) ?? (existing.computerUse?.targetApp ? { targetApp: existing.computerUse.targetApp } : undefined);
        const sameTargetApp =
          existing.computerUse?.mode === snap.mode &&
          existing.computerUse?.platform === snap.platform &&
          isSameOpenCuIdentity(prevIdentity, nextIdentity, cachedWin);
        const sanitizedNextWindowId =
          !sameTargetApp && nextWindowId && nextWindowId === prevWindowId && !nextWindowId.startsWith("display:")
            ? undefined
            : nextWindowId;
        const effectiveWindowId =
          sanitizedNextWindowId ??
          (sameTargetApp && existing.windowId && !existing.windowId.startsWith("display:")
            ? existing.windowId
            : undefined);
        if (!sameTargetApp) {
          this.resolvedCuWindowByPortal.delete(portalId);
          this.cuLastFrames.delete(portalId);
          this.cuWindowMissCountByPortal.delete(portalId);
          if (existing.streamError) delete existing.streamError;
          if (!effectiveWindowId) delete cuState.windowId;
        }
        this.cuIdentityByPortal.set(portalId, nextIdentity);
        if (effectiveWindowId && !cuState.windowId) {
          cuState.windowId = effectiveWindowId;
        }
        existing.title = nextTitle;
        existing.subtitle = nextSubtitle;
        existing.windowId = effectiveWindowId;
        if (nextAgentKey) existing.agentKey = nextAgentKey;
        existing.computerUse = cuState;
        existing.updatedAt = Date.now();
        if (prevOwnership !== cuState.ownership || prevWindowId !== effectiveWindowId) {
          this.bumpControlEpoch(portalId);
        }
        if (!sameTargetApp || (prevWindowId && prevWindowId !== effectiveWindowId)) {
          this.bumpGeometryEpoch(portalId);
          for (const [sid, w] of this.streamWatchers) {
            if (w.portalId !== portalId) continue;
            w.lastNativeSeq = undefined; w.lastHash = undefined; w.pendingKeyframe = true;
            this.startWindowWatcherLoop(sid, w);
          }
        }
        this.emitEvent("updated", existing);
      },
      onSessionFrame: (sessionId, rawFrame) => {
        const portalId = `ptl-cu-${sessionId}`;
        const item = this.items.get(portalId);
        if (!item) return;
        // In macOS `agent-desktop`, `osCapture` captures the full virtual display (`display:<id>`).
        // Avoid replacing the full display stream with a single-window OpenCU frame once full-display bounds exist.
        if (
          item.computerUse?.platform === "macos" &&
          item.computerUse?.mode === "agent-desktop" &&
          item.windowId?.startsWith("display:") &&
          item.logicalWidth &&
          item.logicalHeight &&
          this.streamWatchers.size > 0
        ) {
          this.syncItemStreamError(item, undefined);
          return;
        }
        this.clearPostActionPokes(portalId);
        const geom = this.applyCanonicalFrameGeometry(item, rawFrame.width, rawFrame.height, "opencu", undefined, rawFrame.mime);
        const frame: PortalFramePayload = {
          portalId,
          seq: ++this.windowSeq,
          mime: rawFrame.mime,
          data: rawFrame.data,
          ...(rawFrame.rawBytes ? { rawBytes: rawFrame.rawBytes, byteLength: rawFrame.rawBytes.byteLength } : {}),
          width: geom.width,
          height: geom.height,
          logicalWidth: geom.logicalWidth,
          logicalHeight: geom.logicalHeight,
          displayScale: geom.displayScale,
          geometryEpoch: geom.geometryEpoch,
          title: item.title,
          at: rawFrame.at,
        };
        this.cuLastFrames.set(portalId, frame);
        item.updatedAt = frame.at;
        this.syncItemStreamError(item, undefined);
        this.emitPortalFrame(item, frame);
      },
      onSessionActionCompleted: (sessionId, info) => {
        if (info.hadScreenshot) return;
        const portalId = `ptl-cu-${sessionId}`;
        if (!this.items.has(portalId)) return;
        // Invalidate stale cached OpenCU screenshot so live osCapture runs immediately after write actions,
        // while keeping the idle cuLastFrames cache intact when no action just mutated the window.
        this.cuLastFrames.delete(portalId);
        this.schedulePostActionPoke(portalId, info.at);
      },
      onSessionClosed: (sessionId) => {
        const portalId = `ptl-cu-${sessionId}`;
        this.clearPostActionPokes(portalId);
        this.resolvedCuWindowByPortal.delete(portalId);
        this.cuIdentityByPortal.delete(portalId);
        this.cuWindowMissCountByPortal.delete(portalId);
        this.cuLastFrames.delete(portalId);
        if (this.items.has(portalId)) {
          this.closePortal(portalId);
        }
      },
    });
  }

  async startHookAndShims(): Promise<{ shimsDir: string; browserShim: string; execWrapper?: string; port: number } | null> {
    if (this.hookServer) {
      return this.shimsInfo ? { ...this.shimsInfo, port: this.hookServer.port } : null;
    }
    const dir = this.deps.stateDir ?? stateDir();
    try {
      this.shimsInfo = ensurePortalShims(dir);
      const secret = randomBytes(24).toString("hex");
      this.hookServer = new PortalHookServer({
        dir,
        secret,
        onOpen: (payload) => this.handleHookOpen(payload),
      });
      const port = await this.hookServer.start();
      void this.ensureBaselineInitialized();
      this.ensureWindowDeltaWatcher();
      return { ...this.shimsInfo, port };
    } catch {
      return null;
    }
  }

  isHookRunning(): boolean {
    return Boolean(this.hookServer?.port);
  }

  hasActiveWatchers(): boolean {
    return this.streamWatchers.size > 0;
  }

  childEnv(terminalId?: string): Record<string, string> {
    const dir = this.deps.stateDir ?? stateDir();
    if (!this.shimsInfo) {
      try {
        this.shimsInfo = ensurePortalShims(dir);
      } catch {
        return {};
      }
    }
    const sep = process.platform === "win32" ? ";" : ":";
    const curPath = process.env.PATH ?? "";
    const out: Record<string, string> = {
      BROWSER: this.shimsInfo.browserShim,
      ATMAMIS_STATE: dir, HERDR_POCKET_STATE: dir,
      PATH: curPath.startsWith(this.shimsInfo.shimsDir) ? curPath : `${this.shimsInfo.shimsDir}${sep}${curPath}`,
    };
    const zshEnv = buildZshTtyctlEnv();
    if (zshEnv) {
      Object.assign(out, zshEnv);
    }
    if (terminalId) { out.ATMAMIS_TERMINAL = terminalId; out.HERDR_POCKET_TERMINAL = terminalId; }
    return out;
  }

  stop(): void {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.windowDeltaTimer) {
      clearInterval(this.windowDeltaTimer);
      this.windowDeltaTimer = null;
      this.windowDeltaIntervalMs = 0;
    }
    if (this.egoSyncTimer) {
      clearInterval(this.egoSyncTimer);
      this.egoSyncTimer = null;
    }
    for (const t of this.scanFollowupTimers) clearTimeout(t);
    this.scanFollowupTimers = [];
    for (const t of this.pokeTimers.values()) clearTimeout(t);
    this.pokeTimers.clear();
    for (const timers of this.postActionPokeTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    this.postActionPokeTimers.clear();
    this.resolvedCuWindowByPortal.clear();
    this.autoWindowMeta.clear();
    this.pendingWindowIntents.clear();
    for (const id of this.egoPages.keys()) this.stopEgoPage(id);
    this.egoBindings.clear();
    this.egoSyncInFlight.clear();
    this.knownWindows.clear();
    this.windowBaselineSeeded = false;
    this.browserReviving.clear();
    for (const id of [...this.streamWatchers.keys()]) this.unsubscribe(id);
    this.inputMoveInFlight.clear();
    this.inputMoveQueued.clear();
    this.hookServer?.stop();
    this.hookServer = null;
    this.pageAudio?.clear();
    this.browser.closeAll();
    this.capture.dispose();
  }

  private emitLog(level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>): void {
    if (this.deps.log) {
      this.deps.log(level, msg, data);
      return;
    }
    if (level === "warn" || level === "error") {
      const detail = data ? ` ${JSON.stringify(data)}` : "";
      console.warn(`[portal] ${msg}${detail}`);
    }
  }

  private displayKey?: string;
  private refreshDisplay(): void {
    const key = linuxDisplayKey(this.deps.captureDeps);
    if (key === this.displayKey) return;
    this.displayKey = key;
    this.capsCache = this.windowsCache = null;
    this.capsInFlight = this.windowsInFlight = null;
  }

  async fastCapabilities(): Promise<HostPortalCapabilities> {
    this.refreshDisplay();
    if (this.capsCache && Date.now() - this.capsCache.at < 60_000) {
      return this.capsCache.value;
    }
    const { port } = this.deps.getDirectInfo();
    return computeCapabilities({
      deps: await withLinuxUserDisplay(this.deps.captureDeps),
      hasCdpBrowser: false,
      directPort: port,
    });
  }

  async capabilities(force = false): Promise<HostPortalCapabilities> {
    this.refreshDisplay();
    if (!force && this.capsCache && Date.now() - this.capsCache.at < 60_000) {
      return this.capsCache.value;
    }
    if (this.capsInFlight) return this.capsInFlight;
    const job = (async () => {
      const hasCdpBrowser = await this.browser.hasBrowser().catch(() => false);
      const { port } = this.deps.getDirectInfo();
      const caps = computeCapabilities({
        deps: await withLinuxUserDisplay(this.deps.captureDeps),
        hasCdpBrowser,
        directPort: port,
      });
      const [permNote, inputPermissionNote, remoteDesktop] = await Promise.all([
        this.capture.checkPermissionNote().catch(() => null),
        this.capture.checkInputPermissionNote().catch(() => null),
        probeHostRemoteDesktop({ platform: this.deps.captureDeps?.platform, env: this.deps.captureDeps?.env }).catch(() => null),
      ]);
      return { ...caps, ...(caps.platform === "darwin" && inputPermissionNote ? { inputPermissionNote } : {}), ...(permNote ? { notes: [...(caps.notes ?? []), permNote] } : {}), ...(remoteDesktop ? { remoteDesktop } : {}) };
    })().then((full) => {
      // A probe issued before a desktop transition must not populate the new cache.
      if (this.capsInFlight === job) this.capsCache = { value: full, at: Date.now() };
      return full;
    }).finally(() => {
      if (this.capsInFlight === job) this.capsInFlight = null;
    });
    this.capsInFlight = job;
    return job;
  }

  private ppidCache = new Map<number, { ppid: number; at: number }>();

  private readParentPidAsync(pid: number): Promise<number | null> {
    const now = Date.now();
    const cached = this.ppidCache.get(pid);
    if (cached && now - cached.at < 2_000) {
      return Promise.resolve(cached.ppid > 1 ? cached.ppid : null);
    }
    return new Promise((resolve) => {
      execFile("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 400 }, (err, stdout) => {
        if (err) return resolve(null);
        const next = Number(String(stdout ?? "").trim());
        const valid = Number.isFinite(next) && next > 1 && next !== pid ? next : 0;
        if (this.ppidCache.size >= 256) {
          const oldest = this.ppidCache.keys().next().value;
          if (oldest !== undefined) this.ppidCache.delete(oldest);
        }
        this.ppidCache.set(pid, { ppid: valid, at: Date.now() });
        resolve(valid > 1 ? valid : null);
      });
    });
  }

  private async resolveAgentForHook(payload: HookOpenPayload): Promise<Agent | undefined> {
    const agents = this.deps.getAgents();
    if (payload.terminalId) {
      const hit = agents.find((a) => a.localId === payload.terminalId || a.key === payload.terminalId);
      if (hit) return hit;
    }
    if (payload.ppid && payload.ppid > 1) {
      const terms = this.deps.getTerminals();
      for (const [addr, t] of terms) {
        if (t.foreground?.pid === payload.ppid || t.pid === payload.ppid) {
          const hit = agents.find((a) => a.localId === addr);
          if (hit) return hit;
        }
      }
      // Best-effort async parent PID walk on Unix (short, zero event-loop blocking)
      if (process.platform !== "win32") {
        let cur = payload.ppid;
        for (let depth = 0; depth < 8 && cur > 1; depth++) {
          for (const [addr, t] of terms) {
            if (t.foreground?.pid === cur || t.pid === cur) {
              const hit = agents.find((a) => a.localId === addr);
              if (hit) return hit;
            }
          }
          const next = await this.readParentPidAsync(cur);
          if (!next || next <= 1 || next === cur) break;
          cur = next;
        }
      }
    }
    return undefined;
  }

  async handleHookOpen(payload: HookOpenPayload): Promise<{ handled: boolean; id?: string }> {
    const hasRemote = this.deps.hasRemoteViewers();
    const caps = await this.capabilities();
    const isHeadless = caps.sessionType === "headless";
    const forceHandled = payload.tool === "herdr-pocket-open" || payload.tool === "herdr-pocket-browser";
    if (!hasRemote && !isHeadless && !forceHandled) {
      // No remote viewer connected and host has its own desktop: let native OS opener handle it.
      return { handled: false };
    }

    const parsed =
      payload.target
        ? classifyTarget(payload.target, { reveal: payload.reveal, cwd: payload.cwd })
        : parseOpenerArgs(payload.tool, payload.argv, payload.cwd);
    if (!parsed) return { handled: false };

    const agent = await this.resolveAgentForHook(payload);
    if (!agent) {
      // Strict per-terminal lineage: never open unattributed portals or leak across terminals.
      return { handled: false };
    }
    if (parsed.kind === "window" && parsed.app) {
      this.markAutoDedup(`${agent.key}\0win\0${parsed.app.toLowerCase()}`);
      this.recordPendingWindowIntent(agent.key, {
        appHints: expandAppHints([parsed.app]),
        titleHint: parsed.app,
        urlHint: parsed.url,
      });
      void this.detectAndOpenWindowPortal({
        agent,
        appHint: parsed.app,
        titleHint: parsed.app,
        urlHint: parsed.url,
      });
      return { handled: isHeadless || forceHandled };
    }

    this.markAutoDedup(`${agent.key}\0${parsed.kind}\0${parsed.url || parsed.target}`);
    const opened = await this.openPortal({
      agentKey: agent.key,
      kind: parsed.kind,
      target: parsed.target,
      url: parsed.url,
      reveal: parsed.reveal,
      title: parsed.app ? `${parsed.app} · ${basename(parsed.target)}` : undefined,
    });
    // Return handled:false on GUI hosts for native `open` shims so the real OS app/browser also launches locally.
    return { handled: isHeadless || forceHandled, id: opened.item.id };
  }

  private pruneItems(): void {
    while (this.items.size > MAX_PORTAL_ITEMS) {
      const oldest = this.items.keys().next().value;
      if (!oldest) break;
      this.closePortal(oldest);
    }
  }

  private emitEvent(action: "opened" | "updated" | "closed", item: PortalItem): void {
    const ev: PortalStreamEvent = { kind: "portal_event", action, item, at: Date.now() };
    this.deps.onPortalEvent(ev);
    for (const w of this.streamWatchers.values()) {
      if (w.agentKey && item.agentKey !== w.agentKey) continue;
      if (w.portalId && w.portalId !== item.id && action !== "opened") continue;
      w.send(ev);
    }
  }

  private syncItemStreamError(item: PortalItem, nextError?: string): void {
    const clean = nextError?.trim() || undefined;
    if (item.streamError === clean) return;
    if (clean) item.streamError = clean;
    else delete item.streamError;
    item.updatedAt = Date.now();
    this.emitEvent("updated", item);
  }

  private emitPortalFrame(item: PortalItem, frame: PortalFramePayload): void {
    const frameEv: PortalStreamEvent = { kind: "portal_frame", ...frame };
    this.deps.onPortalEvent(frameEv);
    for (const w of this.streamWatchers.values()) {
      if (w.portalId === item.id) this.sendFrameToWatcher(w, frame, false);
    }
  }

  private attachBrowserWatchersForPortal(portalId: string): void {
    for (const [wId, w] of this.streamWatchers) {
      if (w.portalId === portalId) this.attachBrowserToWatcher(wId);
    }
  }

  private async reviveBrowserSession(item: PortalItem): Promise<void> {
    if (!item.url) throw new Error("缺少网页链接");
    const inflight = this.browserReviving.get(item.id);
    if (inflight) return inflight;
    const p = (async () => {
      const res = await this.browser.open(item.id, item.url!);
      item.url = res.url || item.url;
      if (res.title) item.title = res.title;
      item.subtitle = item.url;
      this.syncItemStreamError(item, undefined);
      this.attachBrowserWatchersForPortal(item.id);
    })().finally(() => {
      this.browserReviving.delete(item.id);
    });
    this.browserReviving.set(item.id, p);
    return p;
  }

  private watcherBudget(w: PortalWatcher, item?: PortalItem) {
    const castTotal = w.browser ? w.browser.sent + w.browser.replaced : 0;
    const width = item?.width ?? w.effectiveMaxWidth;
    return resolvePortalTransportBudget({
      transport: w.transport,
      rttEwmaMs: w.rttEwmaMs,
      replacementRatio: castTotal > 0 ? w.browser!.replaced / castTotal : 0,
      width,
      height: item?.height ?? Math.round(width * 0.625),
      requestedFps: w.fps,
    });
  }

  private computeBestBrowserScreencastConfig(portalId: string) {
    let bestW = 0, bestQ = 0, idleWidth = 0, idleQuality = 0;
    const item = this.items.get(portalId);
    for (const w of this.streamWatchers.values()) {
      if (w.portalId !== portalId || w.watchdog?.isParked) continue;
      const b = w.transport === "relay" ? this.watcherBudget(w, item) : null;
      const effW = b ? Math.min(w.effectiveMaxWidth, b.maxWidthCap) : w.effectiveMaxWidth;
      const effQ = b ? Math.min(w.effectiveQuality, b.qualityCap) : w.effectiveQuality;
      const maxW = b ? Math.min(w.maxWidth, b.maxWidthCap) : w.maxWidth;
      const maxQ = b ? Math.min(w.quality, b.qualityCap) : w.quality;
      if (effW > bestW) bestW = effW;
      if (effQ > bestQ) bestQ = effQ;
      idleWidth = Math.max(idleWidth, maxW);
      idleQuality = Math.max(idleQuality, maxQ);
    }
    if (!bestW || !bestQ) return null;
    const reduced = idleWidth > bestW || idleQuality > bestQ;
    return { maxWidth: bestW, quality: bestQ, ...(reduced ? { idle: { maxWidth: idleWidth, quality: idleQuality } } : {}) };
  }

  private syncBestBrowserScreencastConfig(portalId: string): void {
    const sess = this.resolveBrowserSession(portalId);
    if (!sess) return;
    const best = this.computeBestBrowserScreencastConfig(portalId);
    if (!best) return;
    void sess.updateScreencastConfig(best);
  }

  private attachBrowserToWatcher(wId: string): void {
    const w = this.streamWatchers.get(wId);
    if (!w?.portalId) return;
    w.offBrowser?.();
    w.offBrowser = undefined;
    const sess = this.resolveBrowserSession(w.portalId);
    if (w.browser?.session !== sess) {
      if (w.browser?.probe) clearTimeout(w.browser.probe);
      w.browser = sess ? { session: sess, sent: 0, replaced: 0 } : undefined;
      w.sentAtBySeq.clear();
    }
    if (sess) {
      const portalId = w.portalId;
      this.syncBestBrowserScreencastConfig(portalId);
      let initialSync = true;
      w.offBrowser = sess.onFrame((frame) => {
        if (this.resolveBrowserSession(portalId) !== sess) return;
        const boundFrame = this.bindBrowserFrame(portalId, sess, frame);
        const item = this.items.get(portalId);
        if (item) {
          if (boundFrame.url && boundFrame.url !== item.url) {
            item.url = boundFrame.url;
            if (!item.aiBrowserSpaceId) item.subtitle = boundFrame.url;
          }
          if (!item.aiBrowserSpaceId && boundFrame.title && boundFrame.title !== item.title) {
            item.title = boundFrame.title;
          }
          item.width = boundFrame.width;
          item.height = boundFrame.height;
          if (item.streamError) this.syncItemStreamError(item, undefined);
        }
        const deliver = () => {
          if (this.streamWatchers.get(wId) !== w || w.watchdog?.isParked) return;
          if (this.resolveBrowserSession(portalId) !== sess) return;
          this.sendFrameToWatcher(w, boundFrame, false);
        };
        if (initialSync) setImmediate(deliver);
        else deliver();
      });
      initialSync = false;
    }
  }

  async openPortal(opts: PortalOpenOptions): Promise<{ item: PortalItem; ticket?: PortalFileTicket }> {
    const now = Date.now();
    const agent = opts.agentKey ? this.deps.getAgents().find((a) => a.key === opts.agentKey) : undefined;
    const direct = this.deps.getDirectInfo();
    const transportHint: "p2p" | "relay" = direct.connectedCount > 0 || direct.port ? "p2p" : "relay";

    let kind = opts.kind;
    let targetPath = opts.target?.trim() || undefined;
    let parentDir: string | undefined;
    let highlightName: string | undefined;
    let mime: string | undefined;
    let size: number | undefined;
    let ticket: PortalFileTicket | undefined;

    if (kind === "file" || kind === "html" || kind === "reveal") {
      if (!targetPath) throw new Error("需要提供文件路径或链接");
      const filesOpts = this.deps.getFilesOptions(agent?.cwd);
      const st = await stat(targetPath).catch(() => null);
      if (st?.isDirectory() && kind !== "reveal") kind = "reveal";
      if (kind === "reveal" && st && !st.isDirectory()) {
        highlightName = basename(targetPath);
        parentDir = dirname(targetPath);
      } else if (kind === "reveal") {
        parentDir = targetPath;
      } else {
        parentDir = dirname(targetPath);
      }
      const issued = await this.tickets.issueTicket({
        agentCwd: agent?.cwd,
        path: kind === "reveal" && st && !st.isDirectory() ? targetPath : targetPath,
        filesOpts,
        port: direct.port,
        addrs: direct.addrs,
      });
      targetPath = issued.absPath;
      mime = issued.mime;
      size = issued.size;
      const { absPath: _ignored, ...wireTicket } = issued;
      ticket = wireTicket;
    }

    const portalId = `ptl-${(++this.itemSeq).toString(36)}-${now.toString(36)}`;
    let url = opts.url ?? (kind === "browser" ? targetPath : undefined);
    let title =
      opts.title?.trim() ||
      (opts.egoSpace
        ? `EG 空间 · ${opts.egoSpace.spaceName}`
        : kind === "window"
          ? opts.windowId === "screen:0"
            ? "远程桌面"
            : "系统窗口"
          : kind === "browser"
            ? url || "远程浏览器"
            : targetPath
              ? basename(targetPath)
              : "回传视图");
    let streamError: string | undefined;
    let initialFrame: PortalFramePayload | null = null;
    let width: number | undefined;
    let height: number | undefined;
    let resolvedWindowId = opts.windowId;

    if (kind === "browser") {
      if (!url) throw new Error("需要提供网页 URL");
      try {
        const res = await this.pageAudio.open(this.browser, portalId, url, opts, this.deps.hostId());
        url = res.url || url;
        title = res.title || title;
        const sess = this.browser.get(portalId);
        initialFrame = sess?.getLatestFrame() ?? null;
        if (initialFrame) {
          width = initialFrame.width;
          height = initialFrame.height;
        }
      } catch (err) {
        const browserMsg = (err as Error)?.message || "远端浏览器启动失败";
        const permNote = await this.capture.checkPermissionNote().catch(() => null);
        streamError =
          permNote && !browserMsg.includes("屏幕录制")
            ? `${browserMsg}（如需改用系统窗口捕获：${permNote}）`
            : browserMsg;
      }
    } else if (kind === "window") {
      if (opts.egoSpace && (!opts.windowId || opts.egoSpace.pagePreview)) {
        resolvedWindowId = opts.windowId;
      } else {
        const winId = opts.windowId || "screen:0";
        resolvedWindowId = winId;
        const wins = await this.capture.listWindows().catch(() => []);
        const hit = wins.find((w) => w.id === winId);
        if (hit && !opts.egoSpace) {
          title = opts.title?.trim() || `${hit.appName} · ${hit.title}`;
        }
        const cap = await this.capture.captureWindow(winId).catch(() => null);
        if (cap) {
          width = cap.width;
          height = cap.height;
          initialFrame = {
            portalId,
            seq: ++this.windowSeq,
            mime: cap.mime,
            data: cap.data,
            ...(cap.rawBytes ? { rawBytes: cap.rawBytes, byteLength: cap.rawBytes.byteLength } : {}),
            width: cap.width,
            height: cap.height,
            ...(url ? { url } : {}),
            title,
            ...(cap.cursorX !== undefined ? { cursorX: cap.cursorX, cursorY: cap.cursorY, cursorVisible: cap.cursorVisible } : {}),
            ...(cap.captureMs !== undefined ? { captureMs: cap.captureMs } : {}),
            at: now,
          };
        } else {
          if (hit?.bounds) {
            width = hit.bounds.width;
            height = hit.bounds.height;
          }
          const permNote = await this.capture.checkPermissionNote().catch(() => null);
          streamError = permNote ?? WINDOW_CAPTURE_UNAVAILABLE_FALLBACK;
        }
      }
    }

    const canInteract = kind === "browser" || (kind === "window" && Boolean(resolvedWindowId));
    const item: PortalItem = {
      id: portalId,
      ...this.pageAudio.capability(portalId),
      hostId: this.deps.hostId(),
      ...(opts.agentKey ? { agentKey: opts.agentKey } : {}),
      ...(agent?.localId ? { terminalId: agent.localId } : {}),
      kind,
      title,
      subtitle: opts.egoSpace
        ? buildEgoSubtitle(opts.egoSpace, url)
        : kind === "reveal" && highlightName
          ? `定位文件：${highlightName}`
          : kind === "browser"
            ? url
            : url || targetPath,
      ...(targetPath ? { targetPath } : {}),
      ...(parentDir ? { parentDir } : {}),
      ...(highlightName ? { highlightName } : {}),
      ...(url ? { url } : {}),
      ...(resolvedWindowId ? { windowId: resolvedWindowId } : {}),
      ...(opts.egoSpace ? { egoSpace: opts.egoSpace } : {}),
      ...(mime ? { mime } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      canInteract,
      ...(streamError ? { streamError } : {}),
      transportHint,
      createdAt: now,
      updatedAt: now,
    };

    this.items.set(portalId, item);
    this.pruneItems();
    this.emitEvent("opened", item);
    this.attachBrowserWatchersForPortal(portalId);
    if (initialFrame) this.emitPortalFrame(item, initialFrame);
    else if (kind === "browser" && !streamError) this.pageAudio.scheduleFastInitialCapture(this.browser.get(portalId), () => this.items.has(portalId), (f) => this.emitPortalFrame(item, f));
    else if (item.egoSpace?.pagePreview) this.scheduleEgoPagePrewarm(item);
    return { item, ...(ticket ? { ticket } : {}) };
  }

  private stopEgoPage(id: string): void {
    this.egoPages.get(id)?.reader.stop();
    this.egoPages.delete(id);
  }

  closePortal(portalId: string, opts?: { destroyBackingSession?: boolean }): void {
    this.pageAudio?.close(portalId);
    this.stopEgoPage(portalId);
    this.autoWindowMeta.delete(portalId);
    this.inputMoveInFlight.delete(portalId);
    this.inputMoveQueued.delete(portalId);
    this.aiBrowserSessionByPortal.delete(portalId);
    this.aiBrowserNetEmitAt.delete(portalId);
    this.clearPostActionPokes(portalId);
    this.resolvedCuWindowByPortal.delete(portalId);
    this.cuLastFrames.delete(portalId);
    this.controlEpochByPortal.delete(portalId);
    this.geometryEpochByPortal.delete(portalId);
    const existing = this.items.get(portalId);
    this.browser.close(portalId);
    if (!existing) return;
    if (existing.agentKey) {
      const binding = this.egoBindings.get(existing.agentKey);
      if (binding?.portalId === portalId) {
        this.egoBindings.delete(existing.agentKey);
        this.maybeStopEgoSpaceSyncTimer();
      }
    }
    this.items.delete(portalId);
    this.emitEvent("closed", existing);
    for (const [id, watcher] of this.streamWatchers) if (watcher.portalId === portalId) this.unsubscribe(id);
    if (opts?.destroyBackingSession === true) {
      if (existing.computerUse?.sessionId) {
        void this.computerUseEngine?.closeSession(existing.computerUse.sessionId).catch(() => undefined);
      }
      if (existing.aiBrowserSpaceId) {
        this.aiBrowserEngine?.destroySpace(existing.aiBrowserSpaceId, "user_closed");
      }
    }
  }

  listPortals(agentKey?: string): PortalItem[] {
    const all = [...this.items.values()];
    return (agentKey ? all.filter((i) => i.agentKey === agentKey) : all).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async listWindows(force = false): Promise<RemoteWindowInfo[]> {
    this.refreshDisplay();
    const WINDOW_LIST_CACHE_TTL_MS = 1_500;
    const now = Date.now();
    if (!force && this.windowsCache && now - this.windowsCache.at < WINDOW_LIST_CACHE_TTL_MS) {
      return this.windowsCache.value;
    }
    if (this.windowsInFlight) return this.windowsInFlight;
    const req = this.capture
      .listWindows()
      .then((list) => {
        if (this.windowsInFlight !== req) return [];
        this.windowsCache = { value: list, at: Date.now() };
        return list;
      })
      .finally(() => {
        if (this.windowsInFlight === req) this.windowsInFlight = null;
      });
    this.windowsInFlight = req;
    return req;
  }

  private scheduleEgoPagePrewarm(item: PortalItem): void {
    const binding = item.agentKey ? this.egoBindings.get(item.agentKey) : undefined;
    if (!shouldPrewarmEgoPortal(item, binding)) return;
    void this.readEgoPage(item, EGO_PAGE_PREWARM_QUALITY, () => this.items.get(item.id) !== item, { isPrewarm: true })
      .then((frame) => {
        if (frame && this.items.get(item.id) === item) this.emitPortalFrame(item, frame);
      })
      .catch(() => {});
  }

  private async readEgoPage(
    item: PortalItem,
    quality: number,
    isStale?: () => boolean,
    opts?: { isPrewarm?: boolean; skipWarmCache?: boolean },
  ): Promise<PortalFramePayload | null> {
    const { id, egoSpace: space } = item;
    const binding = item.agentKey ? this.egoBindings.get(item.agentKey) : undefined;
    if (!shouldPrewarmEgoPortal(item, binding)) return null;
    if (isStale?.() || this.items.get(id) !== item) return null;
    const requestedQ = Math.max(40, Math.min(92, Math.round(quality)));
    const existingWarm = this.egoPages.get(id)?.warmCache;
    if (canServePrewarmedEgoFrame(existingWarm, { requestedQuality: requestedQ, skipWarmCache: opts?.skipWarmCache })) {
      return existingWarm!.frame;
    }
    const callerStale = () => Boolean(isStale?.()) || this.items.get(id) !== item;
    const resolvePortalQuality = () => {
      let best = requestedQ;
      for (const w of this.streamWatchers.values()) {
        if (w.portalId === id && w.effectiveQuality > best) {
          best = w.effectiveQuality;
        }
      }
      return Math.max(40, Math.min(92, Math.round(best)));
    };

    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (callerStale()) return null;
      const targetQ = resolvePortalQuality();
      let state = this.egoPages.get(id);
      if (!state || state.reader.closed) {
        const open = this.deps.openEgoPage ?? openEgoPage;
        let reader: EgoPageReader;
        try {
          reader = open({
            spaceId: space!.spaceId!,
            taskId: binding!.taskId!,
            pageLabel: space!.pageLabel,
            serverName: space!.serverName,
          });
        } catch {
          return null;
        }
        state = { reader, desiredGen: 0 };
        this.egoPages.set(id, state);
      }

      if (state.inFlight) {
        const inFlightQ = state.inFlightQuality ?? 0;
        if (inFlightQ >= requestedQ && (state.desiredQuality === undefined || state.desiredQuality <= inFlightQ)) {
          state.inFlightCallers?.add(callerStale);
          const shared = await state.inFlight;
          if (this.egoPages.get(id) !== state || callerStale()) return null;
          return shared;
        }
        state.desiredQuality = Math.max(state.desiredQuality ?? 0, targetQ);
        state.desiredGen += 1;
        await state.inFlight.catch(() => null);
        continue;
      }

      const current = state;
      const callers = new Set<() => boolean>([callerStale]);
      current.inFlightQuality = targetQ;
      current.desiredQuality = targetQ;
      current.inFlightCallers = callers;

      const run = current.reader
        .read(targetQ)
        .catch(() => null)
        .then((frame) => {
          if (this.egoPages.get(id) !== current) return null;
          const anyLive = [...callers].some((fn) => !fn());
          if (!frame) {
            if (!anyLive) return null;
            this.stopEgoPage(id);
            if (!opts?.isPrewarm) this.syncItemStreamError(item, "等待任务页面");
            return null;
          }
          if (!anyLive) return null;
          this.syncItemStreamError(item, undefined);
          item.width = frame.width;
          item.height = frame.height;
          item.logicalWidth = frame.width;
          item.logicalHeight = frame.height;
          item.displayScale = 1;
          if (frame.cursor?.at !== item.aiBrowserCursor?.at) {
            item.aiBrowserCursor = frame.cursor;
            item.aiBrowserOwnership = "agentWorking";
            item.updatedAt = Date.now();
            this.emitEvent("updated", item);
          }
          const built: PortalFramePayload = {
            portalId: id,
            seq: ++this.windowSeq,
            mime: "image/jpeg" as const,
            data: frame.data,
            width: frame.width,
            height: frame.height,
            logicalWidth: frame.width,
            logicalHeight: frame.height,
            displayScale: 1,
            at: Date.now(),
          };
          current.warmCache = { frame: built, quality: targetQ, at: built.at };
          return built;
        })
        .finally(() => {
          if (current.inFlight === run) {
            current.inFlight = undefined;
            current.inFlightQuality = undefined;
            current.inFlightCallers = undefined;
          }
        });
      current.inFlight = run;
      const res = await run;
      if (callerStale()) return null;
      return res;
    }
    return null;
  }

  async captureFrame(
    portalId: string,
    opts?: {
      maxWidth?: number;
      quality?: number;
      showCursor?: boolean;
      fps?: number;
      sinceNativeSeq?: string;
      freshSinceMs?: number;
      skipBase64?: boolean;
      preferredVideoCodec?: "h264" | "hevc";
      forceKeyframe?: boolean;
      targetBitrateBps?: number;
      skipWarmCache?: boolean;
    },
    isStale?: () => boolean,
  ): Promise<{ frame: PortalFramePayload | null; item: PortalItem | null; unchanged?: boolean; nativeSeq?: string }> {
    const item = this.items.get(portalId) ?? null;
    if (!item || isStale?.()) return { frame: null, item };
    if (item.kind === "browser") {
      let sess = this.resolveBrowserSession(portalId);
      if (!sess && !item.aiBrowserSpaceId && item.url) {
        try {
          await this.reviveBrowserSession(item);
          if (isStale?.() || this.items.get(portalId) !== item) return { frame: null, item };
          sess = this.browser.get(portalId);
        } catch (err) {
          if (isStale?.() || this.items.get(portalId) !== item) return { frame: null, item };
          this.syncItemStreamError(item, (err as Error)?.message || "远端浏览器未启动或当前环境未安装 Chromium/Chrome");
          return { frame: null, item };
        }
      }
      const rawFrame = sess ? await sess.captureOnce() : null;
      if (isStale?.() || this.items.get(portalId) !== item) return { frame: null, item };
      if (sess && this.resolveBrowserSession(portalId) !== sess) return { frame: null, item };
      const frame = rawFrame && sess ? this.bindBrowserFrame(portalId, sess, rawFrame) : null;
      if (frame) {
        if (frame.url && frame.url !== item.url) {
          item.url = frame.url;
          if (!item.aiBrowserSpaceId) item.subtitle = frame.url;
          item.updatedAt = Date.now();
        }
        if (!item.aiBrowserSpaceId && frame.title && frame.title !== item.title) {
          item.title = frame.title;
        }
        item.width = frame.width;
        item.height = frame.height;
        this.syncItemStreamError(item, undefined);
      } else if (!sess) {
        this.syncItemStreamError(item, item.streamError ?? "远端浏览器未启动或当前环境未安装 Chromium/Chrome");
      }
      return { frame, item };
    }
    if (item.kind === "window") {
      if (item.egoSpace?.pagePreview) {
        const frame = await this.readEgoPage(item, opts?.quality ?? 70, isStale, { skipWarmCache: opts?.skipWarmCache });
        return { frame, item };
      }
      if (item.egoSpace && !item.windowId) {
        return { frame: null, item };
      }
      if (item.computerUse?.platform === "android") {
        const sessionId = item.computerUse.sessionId;
        const androidCap = await this.computerUseEngine?.captureAndroidFrame(sessionId).catch(() => null);
        if (
          isStale?.() ||
          this.items.get(portalId) !== item ||
          item.computerUse?.platform !== "android" ||
          item.computerUse.sessionId !== sessionId
        ) {
          return { frame: null, item };
        }
        if (androidCap) {
          const frame: PortalFramePayload = {
            portalId,
            seq: ++this.windowSeq,
            mime: androidCap.mime,
            data: opts?.skipBase64 ? "" : androidCap.data,
            ...(androidCap.rawBytes ? { rawBytes: androidCap.rawBytes, byteLength: androidCap.rawBytes.byteLength } : {}),
            width: androidCap.width,
            height: androidCap.height,
            title: item.title,
            at: androidCap.at,
          };
          this.cuLastFrames.set(portalId, frame);
          item.width = frame.width;
          item.height = frame.height;
          item.updatedAt = frame.at;
          this.syncItemStreamError(item, undefined);
          return { frame, item };
        }
        const cached = this.cuLastFrames.get(portalId) ?? null;
        if (cached) return { frame: cached, item };
        return { frame: null, item };
      }
      if (item.computerUse) {
        const curGeomEpoch = this.getGeometryEpoch(portalId);
        const cachedCu = this.cuLastFrames.get(portalId);
        // Single primary frame producer: while OpenCU is actively streaming frames in this geometry epoch,
        // serve its Retina frame directly instead of competing with a second osCapture poll.
        if (
          cachedCu &&
          cachedCu.geometryEpoch === curGeomEpoch &&
          Date.now() - cachedCu.at <= CU_PRIMARY_FRAME_FRESH_MS
        ) {
          this.syncItemStreamError(item, undefined);
          return { frame: cachedCu, item };
        }
        const cuId = this.cuIdentityByPortal?.get(portalId) ?? (item.computerUse.targetApp ? { targetApp: item.computerUse.targetApp } : undefined);
        if (!item.windowId && item.computerUse.mode !== "agent-desktop" && cuId && (cuId.pid !== undefined || cuId.bundleId || cuId.displayName || cuId.targetApp)) {
          const matchedWin = await this.resolveOpenCuBackgroundWindow(cuId);
          if (isStale?.() || this.items.get(portalId) !== item) return { frame: null, item };
          if (matchedWin && !item.windowId) {
            (this.resolvedCuWindowByPortal ??= new Map()).set(portalId, matchedWin);
            this.cuWindowMissCountByPortal?.delete(portalId);
            item.windowId = matchedWin.id;
            item.computerUse = { ...item.computerUse, windowId: matchedWin.id };
            this.computerUseEngine?.syncResolvedWindow?.(item.computerUse.sessionId, matchedWin, cuId);
            this.syncItemStreamError(item, undefined);
            item.updatedAt = Date.now();
            this.emitEvent("updated", item);
          }
        }
        if (!item.windowId) {
          if (cachedCu && cachedCu.geometryEpoch === curGeomEpoch) {
            this.syncItemStreamError(item, undefined);
            return { frame: cachedCu, item };
          }
          if (cuId && (cuId.pid !== undefined || cuId.bundleId || cuId.displayName || cuId.targetApp)) {
            const misses = ((this.cuWindowMissCountByPortal ??= new Map()).get(portalId) ?? 0) + 1;
            this.cuWindowMissCountByPortal.set(portalId, misses);
            if (misses >= 2) this.syncItemStreamError(item, formatOpenCuUnresolvedWindowError(cuId));
          }
          return { frame: null, item };
        }
      }
      const targetWindowId = item.windowId || "screen:0";
      const startGeomEpoch = this.getGeometryEpoch(portalId);
      const startControlEpoch = this.getControlEpoch(portalId);
      const startConfigEpoch = this.getPortalConfigEpoch(portalId);
      const generation = makePortalCaptureGeneration(targetWindowId, startGeomEpoch, startControlEpoch);
      const isTargetGenerationValid = () => this.items.get(portalId) === item && (item.windowId || "screen:0") === targetWindowId && this.getGeometryEpoch(portalId) === startGeomEpoch && this.getControlEpoch(portalId) === startControlEpoch;
      const isWindowCaptureStale = () => Boolean(isStale?.()) || !isTargetGenerationValid();
      const sf = await (this.captureSingleFlight ??= new PortalSingleFlightCoordinator()).run({
        portalId, generation, requestedVideoCodec: opts?.preferredVideoCodec,
        execute: async () => {
          let c = await this.capture.captureWindow(targetWindowId, opts);
          if (!c && opts?.preferredVideoCodec && !opts?.skipWarmCache && isTargetGenerationValid()) c = await this.capture.captureWindow(targetWindowId, { ...opts, preferredVideoCodec: undefined, forceKeyframe: undefined });
          return c;
        },
      });
      if (sf.invalidated || sf.generation !== generation || !isTargetGenerationValid()) return { frame: null, item };
      const cap = sf.cap;
      if (!cap) {
        if (isWindowCaptureStale()) return { frame: null, item };
        if (item.computerUse) {
          const cached = this.cuLastFrames.get(portalId);
          if (cached && cached.geometryEpoch === startGeomEpoch) {
            this.syncItemStreamError(item, undefined);
            return { frame: cached, item };
          }
        }
        const permNote = await this.capture.checkPermissionNote().catch(() => null);
        if (isWindowCaptureStale()) return { frame: null, item };
        this.syncItemStreamError(item, permNote ?? WINDOW_CAPTURE_UNAVAILABLE_FALLBACK);
        return { frame: null, item };
      }
      if (isWindowCaptureStale() && (cap.unchanged || startConfigEpoch !== this.getPortalConfigEpoch(portalId) || !hasPendingFirstFrameWatcher({ portalId, watchers: this.streamWatchers.values(), frameMime: cap.mime, isKeyframe: Boolean(cap.keyframe) }))) return { frame: null, item };
      this.syncItemStreamError(item, undefined);
      if (cap.unchanged) return { frame: null, item, unchanged: true, nativeSeq: cap.nativeSeq };
      const isVideoFrame = cap.mime === "video/h264" || cap.mime === "video/hevc";
      const dataStr = opts?.skipBase64 || isVideoFrame ? "" : cap.data || (cap.rawBytes ? cap.rawBytes.toString("base64") : "");
      if (item.computerUse && cap.bounds) {
        this.computerUseEngine?.syncResolvedWindow?.(item.computerUse.sessionId, { id: targetWindowId, bounds: cap.bounds });
      }
      const geom = this.applyCanonicalFrameGeometry(item, cap.width, cap.height, "os_capture", cap.bounds);
      const frame: PortalFramePayload = {
        portalId,
        seq: ++this.windowSeq,
        mime: cap.mime,
        data: dataStr,
        ...(cap.rawBytes ? { rawBytes: cap.rawBytes, byteLength: cap.rawBytes.byteLength } : {}),
        ...(cap.codec ? { codec: cap.codec } : {}),
        ...(cap.keyframe !== undefined ? { keyframe: cap.keyframe } : {}),
        ...(isVideoFrame ? { streamFormat: "annexb" as const } : {}),
        ...(cap.captureUs !== undefined ? { captureUs: cap.captureUs } : {}),
        ...(cap.refinementPass !== undefined ? { refinementPass: cap.refinementPass } : {}),
        width: geom.width,
        height: geom.height,
        logicalWidth: geom.logicalWidth,
        logicalHeight: geom.logicalHeight,
        displayScale: geom.displayScale,
        geometryEpoch: geom.geometryEpoch,
        ...(item.url ? { url: item.url } : {}),
        title: item.title,
        ...(cap.cursorX !== undefined ? { cursorX: cap.cursorX, cursorY: cap.cursorY, cursorVisible: cap.cursorVisible } : {}),
        ...(cap.captureMs !== undefined ? { captureMs: cap.captureMs } : {}),
        at: Date.now(),
      };
      item.updatedAt = frame.at;
      if (isWindowCaptureStale() || (isVideoFrame && !opts?.preferredVideoCodec && !opts?.skipBase64)) {
        rescueInFlightFirstFrameToWatchers({ portalId, watchers: this.streamWatchers.values(), frameMime: frame.mime, isKeyframe: Boolean(frame.keyframe), deliver: (w) => this.sendFrameToWatcher(w, frame, false, Boolean(frame.keyframe)) });
        return { frame: null, item };
      }
      return { frame, item, nativeSeq: cap.nativeSeq };
    }
    return { frame: null, item };
  }

  private async resolveOpenCuBackgroundWindow(targetOrId: string | OpenCuAppIdentity): Promise<RemoteWindowInfo | undefined> {
    const identity: OpenCuAppIdentity = typeof targetOrId === "string" ? { targetApp: targetOrId } : targetOrId;
    const wins = await this.capture.listWindows().catch(() => []);
    return selectOpenCuBackgroundWindow(wins, identity, APP_ALIASES);
  }

  private async resolveOpenCuBackgroundWindowId(targetApp: string): Promise<string | undefined> {
    return (await this.resolveOpenCuBackgroundWindow(targetApp))?.id;
  }

  private flushBrowserFrame(w: PortalWatcher): void {
    const cast = w.browser;
    if (!cast?.pending || w.sentAtBySeq.size >= browserFrameWindow(w)) return;
    const frame = cast.pending;
    cast.pending = undefined;
    if (cast.probe) clearTimeout(cast.probe);
    cast.probe = undefined;
    if (
      !w.portalId || this.resolveBrowserSession(w.portalId) !== cast.session ||
      cast.session.closed || cast.session.isAuthBlackout?.()
    ) return;
    this.sendFrameToWatcher(w, frame, false);
  }

  private sendFrameToWatcher(w: PortalWatcher, frame: PortalFramePayload, allowDedup = true, forceKeyframe = false): boolean {
    const now = Date.now();
    if (!hasRenderablePortalPayload(frame)) return false;
    const wantKey = Boolean(forceKeyframe || w.pendingKeyframe);
    const prevSourceSeq = w.lastSourceSeq ?? w.lastSentSeq;
    if (!wantKey && prevSourceSeq > 0 && frame.seq <= prevSourceSeq) { w.watchdog?.recordSample(now); return false; }
    const cast = w.browser;
    const frameWindow = browserFrameWindow(w);
    if (cast && w.hasAck && w.sentAtBySeq.size >= frameWindow) {
      if (cast.pending && frame.seq <= cast.pending.seq) return false;
      if (cast.pending?.mime === "image/jpeg" && frame.mime === "image/jpeg") cast.replaced++;
      cast.pending = frame;
      if (!cast.probe) {
        cast.probe = setTimeout(() => {
          if (w.browser !== cast) return;
          const curWindow = browserFrameWindow(w);
          for (const seq of w.sentAtBySeq.keys()) { if (w.sentAtBySeq.size < curWindow) break; w.sentAtBySeq.delete(seq); }
          this.flushBrowserFrame(w);
        }, PORTAL_HEARTBEAT_MS);
        cast.probe.unref?.();
      }
      return false;
    }
    const isVideo = isPortalVideoMime(frame.mime);
    if (!cast && shouldPausePortalForBackpressure({ bufferedBytes: w.getBufferedBytes?.() ?? 0, hasSentAnyFrame: w.lastSentSeq > 0, forceKeyframe: wantKey })) {
      w.watchdog?.recordSample(now);
      if (isVideo) w.pendingKeyframe = true;
      return false;
    }
    if (allowDedup) {
      const fp = computePortalFrameFingerprint(frame);
      if (shouldSkipIdenticalPortalFrame({ allowDedup, previousFingerprint: w.lastHash, currentFingerprint: fp, forceKeyframe: wantKey, isExplicitKeyframe: isVideo && frame.keyframe === true, mime: frame.mime, keyframe: frame.keyframe })) {
        w.watchdog?.recordSample(now);
        return false;
      }
      w.lastHash = fp;
    }
    const outSeq = resolveWatcherWireSeq({ prevSentSeq: w.lastSentSeq, sourceSeq: frame.seq, mime: frame.mime });
    const wireFrame = outSeq === frame.seq ? frame : { ...frame, seq: outSeq };
    w.lastSentAt = now; w.watchdog?.recordSample(now);
    w.lastSourceSeq = Math.max(prevSourceSeq, frame.seq);
    w.lastSentSeq = outSeq;
    w.encoderFrames = (w.encoderFrames ?? 0) + 1;
    if (w.pendingKeyframe && (wireFrame.keyframe === true || !isVideo)) w.pendingKeyframe = false;
    w.watchdog?.recordSample(now);
    if (!wireFrame.refinementPass) w.refine?.recordFrameEncoded(wireFrame.keyframe ? "keyframe" : "motion", now, wireFrame.rawBytes?.byteLength ?? 0);
    if (cast && w.hasAck && wireFrame.mime === "image/jpeg") cast.sent++;
    w.sentAtBySeq.set(outSeq, now);
    if (w.sentAtBySeq.size > PORTAL_RTT_HISTORY) {
      const history = w.sentAtBySeq.keys();
      if (cast && !w.hasAck) for (let i = 0; i < BROWSER_FRAME_WINDOW; i++) history.next();
      const oldest = history.next().value;
      if (oldest !== undefined) w.sentAtBySeq.delete(oldest);
    }
    w.send({ kind: "portal_frame", ...wireFrame });
    return true;
  }

  private startWindowWatcherLoop(streamId: string, w: PortalWatcher): void {
    if (w.timer) { clearTimeout(w.timer); w.timer = undefined; }
    const myGen = (w.pumpGen ?? 0) + 1; w.pumpGen = myGen;
    const portalId = w.portalId;
    if (!portalId) return;
    let lastErrCapAt = 0;
    const pump = () => {
      if (this.streamWatchers.get(streamId) !== w || w.pumpGen !== myGen) return;
      if (w.watchdog?.isParked) { w.timer = setTimeout(pump, PORTAL_PULSE_INTERVAL_MS); w.timer.unref?.(); return; }
      const curItem = this.items.get(portalId);
      const budget = this.watcherBudget(w, curItem);
      const captureFps = w.transport === "relay" ? budget.targetFps : w.fps;
      const intervalMs = Math.max(2, Math.floor(1000 / Math.max(1, captureFps)));
      if (curItem?.streamError && Date.now() - lastErrCapAt < 2000) { w.timer = setTimeout(pump, 200); w.timer.unref?.(); return; }
      const maxInflight = resolveWindowMaxInflight(w.transport, captureFps, w.rttEwmaMs);
      const curBuffered = w.getBufferedBytes?.() ?? 0;
      const escapeMs = resolveWindowCreditEscapeMs(w.rttEwmaMs, w.transport);
      const stalledFor = Date.now() - (w.lastSentAt ?? 0);
      if (w.hasAck && w.sentAtBySeq.size >= maxInflight) {
        if (stalledFor < escapeMs || curBuffered > PORTAL_CAPTURE_BACKPRESSURE_BYTES) {
          w.watchdog?.recordSample(Date.now());
          w.timer = setTimeout(pump, curBuffered > PORTAL_CAPTURE_BACKPRESSURE_BYTES ? PORTAL_BACKPRESSURE_RETRY_MS : WINDOW_CREDIT_WAIT_MS);
          w.timer.unref?.();
          return;
        }
        const oldest = w.sentAtBySeq.keys().next().value;
        if (oldest !== undefined) w.sentAtBySeq.delete(oldest);
      } else if (!w.hasAck && w.transport === "relay" && !w.pendingKeyframe && w.sentAtBySeq.size >= PORTAL_RELAY_PRE_ACK_MAX_INFLIGHT) {
        if (stalledFor < escapeMs || curBuffered > PORTAL_CAPTURE_BACKPRESSURE_BYTES) {
          w.watchdog?.recordSample(Date.now()); w.timer = setTimeout(pump, PORTAL_BACKPRESSURE_RETRY_MS); w.timer.unref?.(); return;
        }
        const oldest = w.sentAtBySeq.keys().next().value;
        if (oldest !== undefined) w.sentAtBySeq.delete(oldest);
      }
      const startedAt = Date.now();
      const isCaptureStale = () => this.streamWatchers.get(streamId) !== w || w.pumpGen !== myGen;
      const preferredVideoCodec = w.binaryFrames && w.videoCodecs?.length ? w.videoCodecs[0] : undefined;
      const wantForceKey = Boolean(w.pendingKeyframe || (preferredVideoCodec && w.lastSentSeq === 0));
      if (shouldPausePortalForBackpressure({ bufferedBytes: curBuffered, hasSentAnyFrame: w.lastSentSeq > 0, forceKeyframe: wantForceKey })) {
        w.watchdog?.recordSample(startedAt); w.timer = setTimeout(pump, PORTAL_BACKPRESSURE_RETRY_MS); w.timer.unref?.(); return;
      }
      const refineTick = !wantForceKey ? w.refine?.poll(startedAt) : null;
      const capQuality = w.qualityMode === "sharp_hold" ? Math.max(w.effectiveQuality, PORTAL_SHARP_HOLD_PRESET.quality) : (w.transport === "relay" ? Math.min(w.effectiveQuality, budget.qualityCap) : w.effectiveQuality);
      void this.captureFrame(
        portalId,
        {
          maxWidth: w.transport === "relay" ? Math.min(w.effectiveMaxWidth, budget.maxWidthCap) : w.effectiveMaxWidth,
          quality: capQuality, showCursor: w.showCursor, fps: captureFps,
          sinceNativeSeq: refineTick?.shouldRefine ? undefined : w.lastNativeSeq,
          skipBase64: Boolean(w.binaryFrames),
          skipWarmCache: w.lastSentSeq > 0,
          ...(preferredVideoCodec ? { preferredVideoCodec, forceKeyframe: wantForceKey, targetBitrateBps: budget.targetBitrateBps } : {}),
        },
        isCaptureStale,
      )
        .then(({ frame, unchanged, nativeSeq }) => {
          if (isCaptureStale()) return;
          const now = Date.now();
          if (unchanged) { if (nativeSeq) w.lastNativeSeq = nativeSeq; w.watchdog?.recordSample(now); return; }
          if (frame) {
            if (nativeSeq) w.lastNativeSeq = nativeSeq;
            const mc = !wantForceKey && !frame.keyframe && !frame.refinementPass && !isPortalVideoMime(frame.mime) ? w.microThrottle?.evaluateEncodedBytes(frame.rawBytes, now, false) : null;
            if (mc && !mc.allowEmit) { w.watchdog?.recordSample(now); return; }
            const sent = this.sendFrameToWatcher(w, frame, true, wantForceKey);
            if (sent && wantForceKey && (frame.keyframe === true || !isPortalVideoMime(frame.mime))) w.pendingKeyframe = false;
          } else { lastErrCapAt = now; }
        })
        .catch(() => {})
        .finally(() => {
          if (this.streamWatchers.get(streamId) !== w || w.pumpGen !== myGen) return;
          w.timer = setTimeout(pump, Math.max(1, intervalMs - (Date.now() - startedAt)));
          w.timer.unref?.();
        });
    };
    pump();
  }

  private scheduleInputPoke(portalId: string): void {
    if (this.pokeTimers.has(portalId)) return;
    if (![...this.streamWatchers.values()].some((w) => w.portalId === portalId)) return;
    const t = setTimeout(() => {
      this.pokeTimers.delete(portalId);
      const item = this.items.get(portalId);
      if (!item || item.kind !== "window") return;
      const targets = [...this.streamWatchers.entries()]
        .filter(([, w]) => w.portalId === portalId)
        .map(([streamId, w]) => ({ streamId, w, gen: w.pumpGen ?? 0 }));
      if (!targets.length) return;
      const leadTarget = targets[0]!;
      const startPortalConfigEpoch = this.getPortalConfigEpoch(portalId);
      const isTargetLive = (target: { streamId: string; w: PortalWatcher; gen: number }) =>
        this.streamWatchers.get(target.streamId) === target.w &&
        target.w.portalId === portalId &&
        (target.w.pumpGen ?? 0) === target.gen;
      const isPokeStale = () =>
        !isTargetLive(leadTarget) ||
        this.getPortalConfigEpoch(portalId) !== startPortalConfigEpoch ||
        !targets.some(isTargetLive);
      const lead = leadTarget.w;
      const leadBudget = lead.transport === "relay" ? this.watcherBudget(lead, item) : null;
      void this.captureFrame(
        portalId,
        {
          maxWidth: leadBudget ? Math.min(lead.effectiveMaxWidth, leadBudget.maxWidthCap) : lead.effectiveMaxWidth,
          quality: leadBudget ? Math.min(lead.effectiveQuality, leadBudget.qualityCap) : lead.effectiveQuality,
          showCursor: lead.showCursor,
          fps: leadBudget ? leadBudget.targetFps : lead.fps,
        },
        isPokeStale,
      )
        .then(({ frame }) => {
          if (!frame || isPokeStale()) return;
          for (const target of targets) {
            if (!isTargetLive(target)) continue;
            this.sendFrameToWatcher(target.w, frame, false);
          }
        })
        .catch(() => {});
    }, 18);
    t.unref?.();
    this.pokeTimers.set(portalId, t);
  }

  /**
   * Immediately pokes live window watchers after an OpenCU write action finishes without returning
   * an inline screenshot (`allowDedup: false`, `sinceNativeSeq: undefined`), delivering a fresh
   * rendered frame in `< 250ms` while leaving the idle `cuLastFrames` cache untouched.
   */
  private schedulePostActionPoke(portalId: string, actionAt?: number): void {
    this.clearPostActionPokes(portalId);
    if (![...this.streamWatchers.values()].some((w) => w.portalId === portalId)) return;
    const scheduledAt = Date.now();
    const freshSinceMs =
      typeof actionAt === "number" && Number.isFinite(actionAt) && actionAt > 0
        ? Math.floor(actionAt)
        : scheduledAt;
    const timers: NodeJS.Timeout[] = [];
    for (const delayMs of POST_ACTION_POKE_DELAYS_MS) {
      const t = setTimeout(() => {
        const list = this.postActionPokeTimers.get(portalId);
        if (list) {
          const idx = list.indexOf(t);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.postActionPokeTimers.delete(portalId);
        }
        const item = this.items.get(portalId);
        if (!item || item.kind !== "window") return;
        const freshCu = this.cuLastFrames.get(portalId);
        if (freshCu && freshCu.at >= scheduledAt) return;
        const targets = [...this.streamWatchers.entries()]
          .filter(([, w]) => w.portalId === portalId)
          .map(([streamId, w]) => ({ streamId, w, gen: w.pumpGen ?? 0 }));
        if (!targets.length) return;
        const leadTarget = targets[0]!;
        const startPortalConfigEpoch = this.getPortalConfigEpoch(portalId);
        const isTargetLive = (target: { streamId: string; w: PortalWatcher; gen: number }) =>
          this.streamWatchers.get(target.streamId) === target.w &&
          target.w.portalId === portalId &&
          (target.w.pumpGen ?? 0) === target.gen;
        const isPokeStale = () =>
          !isTargetLive(leadTarget) ||
          this.getPortalConfigEpoch(portalId) !== startPortalConfigEpoch ||
          !targets.some(isTargetLive);
        const lead = leadTarget.w;
        const skipBase64 = targets.every((target) => Boolean(target.w.binaryFrames));
        void this.captureFrame(
          portalId,
          {
            maxWidth: lead.effectiveMaxWidth,
            quality: lead.effectiveQuality,
            showCursor: lead.showCursor,
            fps: lead.fps,
            sinceNativeSeq: undefined,
            freshSinceMs,
            skipBase64,
          },
          isPokeStale,
        )
          .then(({ frame, nativeSeq }) => {
            if (!frame || isPokeStale()) return;
            for (const target of targets) {
              if (!isTargetLive(target)) continue;
              if (nativeSeq) target.w.lastNativeSeq = nativeSeq;
              this.sendFrameToWatcher(target.w, frame, false);
            }
          })
          .catch(() => {});
      }, delayMs);
      t.unref?.();
      timers.push(t);
    }
    this.postActionPokeTimers.set(portalId, timers);
  }

  private drainQueuedWindowMove(portalId: string, windowId: string, expectedEpoch: number): void {
    const next = this.inputMoveQueued.get(portalId);
    if (!next) return;
    this.inputMoveQueued.delete(portalId);
    const liveItem = this.items.get(portalId);
    // Re-verify controlEpoch, target window identity, and OpenCU ownership immediately before injection
    // so a stale human move NEVER lands after handback to AI or after switching target windows.
    if (!liveItem) return;
    if (this.getControlEpoch(portalId) !== expectedEpoch) return;
    if (liveItem.windowId && liveItem.windowId !== windowId) return;
    if (liveItem.computerUse && liveItem.computerUse.ownership !== "user") return;
    this.inputMoveInFlight.add(portalId);
    void this.capture
      .injectInput(windowId, next, {
        allowWarp: typeof this.deps?.hasRemoteViewers === "function" ? this.deps.hasRemoteViewers() : false,
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog("warn", "portal.input queued move failed", {
          portalId,
          targetWindowId: windowId,
          inputType: next.type,
          error: msg,
        });
      })
      .finally(() => {
        this.inputMoveInFlight.delete(portalId);
        if (
          this.items.has(portalId) &&
          this.getControlEpoch(portalId) === expectedEpoch &&
          this.inputMoveQueued.has(portalId)
        ) {
          this.drainQueuedWindowMove(portalId, windowId, expectedEpoch);
        }
      });
  }

  async sendInput(portalId: string, input: PortalInputAction, viewerId?: string): Promise<{ url?: string; title?: string; clipboardText?: string }> {
    const item = this.items.get(portalId);
    if (!item) throw new Error("回传窗口不存在或已关闭");

    if (input.type === "ack") {
      const now = Date.now();
      for (const w of this.streamWatchers.values()) {
        if (w.portalId !== portalId || w.viewerId !== viewerId) continue;
        const sentAt = w.sentAtBySeq.get(input.seq);
        if (sentAt !== undefined) {
          // ACKs are cumulative and can skip dropped, coalesced or superseded frames.
          // The identity is from the authenticated connection, never the RPC payload.
          w.hasAck = true;
          w.lastAckedSeq = Math.max(w.lastAckedSeq, input.seq);
          for (const seq of w.sentAtBySeq.keys()) {
            if (seq > input.seq) break;
            w.sentAtBySeq.delete(seq);
          }
          this.flushBrowserFrame(w);
          const rtt = Math.max(1, now - sentAt);
          w.rttEwmaMs = w.rttEwmaMs > 0 ? Math.round(w.rttEwmaMs * 0.7 + rtt * 0.3) : rtt;
          if (w.browser?.resizedAfter !== undefined) {
            if (input.seq > w.browser.resizedAfter) {
              w.browser.resizedAfter = undefined;
              w.browser.sent = w.browser.replaced = 0;
            }
            continue;
          }
          let abrChanged = false;
          const isHighFpsLocal = w.fps >= HIGH_RATE_FPS;
          const slowThresholdMs = isHighFpsLocal ? 200 : 145;
          const slowStreakNeed = isHighFpsLocal ? 5 : 3;
          const canResize = now < w.lastAbrChangeAt || now - w.lastAbrChangeAt >= ABR_COOLDOWN_MS;
          const motionScale = takeMotionScale(w);
          if (motionScale < 1 || rtt > slowThresholdMs) {
            w.slowStreak += 1;
            w.fastStreak = 0;
            if (motionScale < 1 || (w.slowStreak >= slowStreakNeed && canResize)) {
              const floorQ = Math.min(w.quality, w.browser ? ABR_BROWSER_MIN_QUALITY : ABR_WINDOW_MIN_QUALITY);
              const nextQ = Math.min(w.effectiveQuality, Math.max(floorQ, w.effectiveQuality - 8));
              const scale = motionScale < 1 ? motionScale : ABR_SLOW_WIDTH_FACTOR;
              const width = Math.min(w.effectiveMaxWidth, w.browser?.session.motionWidth ?? w.effectiveMaxWidth);
              const minAbrWidth = w.rttEwmaMs >= WAN_HIGH_RTT_THRESHOLD_MS ? ABR_WAN_MIN_WIDTH : ABR_MIN_WIDTH;
              const proposedW = Math.min(w.maxWidth, Math.max(minAbrWidth, Math.round(width * scale)));
              const nextW = resolveAdaptiveTargetWidth({ qualityMode: w.qualityMode, requestedMaxWidth: w.maxWidth, proposedAbrWidth: proposedW });
              if (nextQ !== w.effectiveQuality || nextW !== w.effectiveMaxWidth) {
                w.effectiveQuality = nextQ;
                w.effectiveMaxWidth = nextW;
                w.lastAbrChangeAt = now;
                abrChanged = true;
              }
              w.slowStreak = 0;
            }
          } else if (rtt < 75 && !w.browser?.replaced) {
            w.fastStreak += 1;
            w.slowStreak = 0;
            if (w.fastStreak >= 4 && canResize) {
              const nextQ = Math.min(w.quality, w.effectiveQuality + 8);
              const nextW = Math.min(w.maxWidth, Math.round(w.effectiveMaxWidth * 1.15));
              if (nextQ !== w.effectiveQuality || nextW !== w.effectiveMaxWidth) {
                w.effectiveQuality = nextQ;
                w.effectiveMaxWidth = nextW;
                w.lastAbrChangeAt = now;
                abrChanged = true;
              }
              w.fastStreak = 0;
            }
          } else {
            w.slowStreak = 0;
          }
          if (item.kind === "browser") {
            const nextRelaySig = w.transport === "relay" ? (() => { const b = this.watcherBudget(w, item); return `${b.maxWidthCap}:${b.qualityCap}`; })() : undefined;
            if (shouldSyncRelayBrowserScreencast({ transport: w.transport, abrChanged, now, lastAbrChangeAt: w.lastAbrChangeAt, lastRelayBudgetSig: w.lastRelayBudgetSig, nextRelayBudgetSig: nextRelaySig })) {
              if (abrChanged) resetMotionSample(w);
              if (nextRelaySig) { w.lastRelayBudgetSig = nextRelaySig; w.lastAbrChangeAt = now; }
              this.syncBestBrowserScreencastConfig(portalId);
            }
          }
        }
      }
      return { title: item.title };
    }

    if (input.type === "config") {
      const ext = input as PortalInputAction & PortalResilienceConfigExt;
      const hasStreamChange = typeof input.fps === "number" || typeof input.maxWidth === "number" || typeof input.quality === "number" || typeof input.showCursor === "boolean" || Array.isArray(input.videoCodecs) || input.keyframe === true || isPortalQualityMode(ext.qualityMode);
      const vlog = ext.viewerLog ? sanitizeViewerLogEntry(ext.viewerLog) : null;
      if (vlog) this.emitLog(vlog.level, `portal.viewer_log[${vlog.category}]: ${vlog.message}`, { portalId, cause: vlog.cause, surfaceEpoch: vlog.surfaceEpoch });
      if (!hasStreamChange) {
        if (typeof ext.viewerHidden === "boolean") for (const w of this.streamWatchers.values()) if (w.portalId === portalId && (!viewerId || w.viewerId === viewerId)) w.watchdog?.setViewerHidden(ext.viewerHidden);
        return { title: item.title };
      }
      const configEpoch = this.bumpPortalConfigEpoch(portalId);
      const matchedWatchers: PortalWatcher[] = [];
      for (const [streamId, w] of this.streamWatchers) {
        if (w.portalId !== portalId || (viewerId && w.viewerId && w.viewerId !== viewerId)) continue;
        matchedWatchers.push(w);
        if (typeof input.fps === "number" && Number.isFinite(input.fps)) w.fps = Math.min(480, Math.max(1, Math.round(input.fps)));
        if (typeof input.maxWidth === "number" && Number.isFinite(input.maxWidth)) { w.maxWidth = Math.min(2560, Math.max(480, Math.round(input.maxWidth))); w.effectiveMaxWidth = w.maxWidth; }
        if (typeof input.quality === "number" && Number.isFinite(input.quality)) { w.quality = Math.min(92, Math.max(40, Math.round(input.quality))); w.effectiveQuality = w.quality; }
        if (typeof input.showCursor === "boolean") w.showCursor = input.showCursor;
        if (isPortalQualityMode(ext.qualityMode)) { w.qualityMode = ext.qualityMode; w.refine?.setQualityMode(ext.qualityMode); if (ext.qualityMode === "sharp_hold") w.effectiveMaxWidth = w.maxWidth; }
        if (typeof ext.viewerHidden === "boolean") w.watchdog?.setViewerHidden(ext.viewerHidden);
        if (Array.isArray(input.videoCodecs)) {
          w.videoCodecs = input.videoCodecs.filter((c): c is "h264" | "hevc" => c === "h264" || c === "hevc");
          if (w.videoCodecs.length === 0 && w.lastSentSeq > 0) w.everAcceptedVideo = false;
          w.pendingKeyframe = true; w.watchdog?.setViewerHidden(false);
        }
        if (input.keyframe === true) { w.pendingKeyframe = true; w.watchdog?.setViewerHidden(false); }
        w.slowStreak = 0; w.fastStreak = 0; resetMotionSample(w); w.lastHash = undefined; w.lastNativeSeq = undefined; w.microThrottle?.reset();
        const dimOrQualityChanged = typeof input.maxWidth === "number" || typeof input.quality === "number";
        if (dimOrQualityChanged) this.captureSingleFlight?.invalidate(portalId);
        const curGen = makePortalCaptureGeneration(item.windowId || "screen:0", this.getGeometryEpoch(portalId), this.getControlEpoch(portalId));
        if (item.kind === "window" && shouldRestartWindowWatcherOnConfig({ hasSentAnyFrame: w.lastSentSeq > 0, hasInFlightCapture: this.captureSingleFlight?.hasInFlight(portalId, curGen) ?? false, dimensionsOrQualityChanged: dimOrQualityChanged })) this.startWindowWatcherLoop(streamId, w);
        else if (item.kind === "browser") { w.pumpGen = (w.pumpGen ?? 0) + 1; this.syncBestBrowserScreencastConfig(portalId); }
      }
      if (item.kind === "browser") {
        const prevLiveSeq = this.resolveBrowserSession(portalId)?.getLatestFrame()?.seq ?? 0;
        const isStale = () => this.getPortalConfigEpoch(portalId) !== configEpoch || ![...this.streamWatchers.values()].some((w) => w.portalId === portalId) || (!input.keyframe && (this.resolveBrowserSession(portalId)?.getLatestFrame()?.seq ?? 0) > prevLiveSeq);
        void this.captureFrame(portalId, undefined, isStale).then(({ frame }) => {
          if (!frame || isStale()) return;
          for (const w of matchedWatchers) this.sendFrameToWatcher(w, frame, false, Boolean(input.keyframe));
        }).catch(() => {});
      }
      return { title: item.title };
    }

    if (item.egoSpace?.pagePreview || (item.egoSpace && !item.windowId)) throw new Error("当前 EG 浏览器空间仅供查看");
    const inputAt = Date.now();
    for (const w of this.streamWatchers.values()) if (w.portalId === portalId && (!viewerId || !w.viewerId || w.viewerId === viewerId)) { w.inputSeq += 1; w.watchdog?.recordInput(inputAt); w.microThrottle?.recordUserInput(inputAt); }
    if (input.type === "promptPermission") { await this.capture.promptPermission(input.kind); return { title: item.title }; }

    if (input.type === "clipboard") {
      if (item.kind === "browser") {
        const sess = this.resolveBrowserSession(portalId);
        if (sess && input.action === "set" && input.text) {
          await sess.dispatchInput({ type: "text", text: input.text });
          return { url: item.url, title: item.title };
        }
      }
      const clipboardText = await this.capture.handleClipboard(input.action, input.text);
      return {
        ...(item.url ? { url: item.url } : {}),
        title: item.title,
        ...(clipboardText !== undefined ? { clipboardText } : {}),
      };
    }

    if (item.kind === "browser") {
      if (item.aiBrowserSpaceId && this.aiBrowserEngine) {
        const res = await this.aiBrowserEngine.dispatchPortalInput(item.aiBrowserSpaceId, input);
        if (res.url) item.url = res.url;
        item.updatedAt = Date.now();
        this.syncItemStreamError(item, undefined);
        return res;
      }
      let sess = this.browser.get(portalId);
      if (!sess && item.url) {
        try {
          await this.reviveBrowserSession(item);
          sess = this.browser.get(portalId);
        } catch (err) {
          const msg = (err as Error)?.message || "远端浏览器未启动或当前环境未安装 Chromium/Chrome";
          this.syncItemStreamError(item, msg);
          throw new Error(msg);
        }
      }
      if (!sess) throw new Error(item.streamError || "远端浏览器未启动或当前环境未安装 Chromium/Chrome");
      const res = await sess.dispatchInput(input);
      if (res.url) {
        item.url = res.url;
        item.subtitle = res.url;
      }
      if (res.title) item.title = res.title;
      item.updatedAt = Date.now();
      this.syncItemStreamError(item, undefined);
      return res;
    }
    if (item.kind === "window") {
      if (item.egoSpace && !item.windowId) {
        throw new Error("当前 EG 浏览器空间暂未关联可操控的独立窗口");
      }
      let targetWin = item.windowId || (item.computerUse ? "" : "screen:0");
      if (item.computerUse) {
        if (item.computerUse.ownership !== "user") {
          throw new Error("当前桌面操控会话未处于人工接管状态，请先点击「接管」后再操作画面");
        }
        if (this.computerUseEngine) {
          const routed = await this.computerUseEngine.dispatchPortalInput(item.computerUse.sessionId, input, targetWin || undefined);
          if (routed.handled) {
            item.updatedAt = Date.now();
            this.scheduleInputPoke(portalId);
            return { title: item.title };
          }
          if (routed.targetWindowId) targetWin = routed.targetWindowId;
        }
        if (!targetWin) throw new Error("当前目标窗口未绑定或已失联，拒绝向整屏注入输入");
      }
      const dispatchEpoch = this.getControlEpoch(portalId);
      const injectOpts = {
        allowWarp: typeof this.deps?.hasRemoteViewers === "function" ? this.deps.hasRemoteViewers() : false,
      };
      if (input.type === "pointer" && (input.action === "move" || input.action === "drag")) {
        if (this.inputMoveInFlight.has(portalId)) {
          this.inputMoveQueued.set(portalId, input);
          return { title: item.title };
        }
        this.inputMoveInFlight.add(portalId);
        try {
          await this.capture.injectInput(targetWin, input, injectOpts);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.emitLog("warn", "portal.input failed", { portalId, targetWindowId: targetWin, inputType: input.type, action: input.action, error: msg });
          throw err;
        } finally {
          this.inputMoveInFlight.delete(portalId);
          if (this.items.has(portalId) && this.getControlEpoch(portalId) === dispatchEpoch && this.inputMoveQueued.has(portalId)) {
            this.drainQueuedWindowMove(portalId, targetWin, dispatchEpoch);
          }
        }
        item.updatedAt = Date.now();
        return { title: item.title };
      }
      this.inputMoveQueued.delete(portalId);
      try {
        await this.capture.injectInput(targetWin, input, injectOpts);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog("warn", "portal.input failed", { portalId, targetWindowId: targetWin, inputType: input.type, ...(input.type === "pointer" ? { action: input.action } : {}), error: msg });
        throw err;
      }
      if (this.items.get(portalId) === item && this.getControlEpoch(portalId) === dispatchEpoch) {
        item.updatedAt = Date.now();
        this.scheduleInputPoke(portalId);
      }
      return { title: item.title };
    }
    throw new Error("当前回传类型不支持远程键鼠交互");
  }

  async issueFileTicket(opts: { agentCwd?: string; path: string; cwd?: string }): Promise<PortalFileTicket> {
    const direct = this.deps.getDirectInfo();
    const root = opts.cwd?.trim() || opts.agentCwd;
    const issued = await this.tickets.issueTicket({
      agentCwd: root,
      path: opts.path,
      filesOpts: this.deps.getFilesOptions(root),
      port: direct.port,
      addrs: direct.addrs,
    });
    const { absPath: _ignored, ...ticket } = issued;
    return ticket;
  }

  async readChunk(opts: { agentCwd?: string; path: string; cwd?: string; offset?: number; length?: number }) {
    return readChunkForRpc(opts.agentCwd, opts, this.deps.getFilesOptions(opts.cwd?.trim() || opts.agentCwd));
  }

  async bundleHtml(opts: { agentCwd?: string; path: string; cwd?: string }) {
    return bundleHtmlForRelay(opts.agentCwd, opts, this.deps.getFilesOptions(opts.cwd?.trim() || opts.agentCwd));
  }

  async dirList(opts: { portalId?: string; agentCwd?: string; path: string; hidden?: boolean }) {
    const item = opts.portalId ? this.items.get(opts.portalId) : undefined;
    return listDirectoryForPortal({
      dirPath: opts.path,
      agentCwd: opts.agentCwd,
      allowedParentDir: item?.parentDir,
      highlightName: item?.highlightName,
      hidden: opts.hidden,
      filesOpts: this.deps.getFilesOptions(opts.agentCwd),
    });
  }

  markStreamNeedsKeyframe(streamId: string): void { const w = this.streamWatchers.get(streamId); if (w) w.pendingKeyframe = true; }

  subscribe(
    streamId: string,
    params: PortalSubscribeOptions,
    send: (ev: PortalStreamEvent) => void,
    viewerId?: string,
  ): () => void {
    if (params.audio) {
      return this.pageAudio.subscribe(params, viewerId, send, this.browser,
        () => this.deps.hostId(), () => this.items.get(params.portalId ?? ""));
    }
    if (params.portalId) this.pageAudio?.attachViewer(params.portalId, viewerId);
    const fps = Math.min(480, Math.max(1, Number(params.fps ?? (params.portalId ? 30 : 0)) || (params.portalId ? 30 : 0)));
    const maxWidth = Math.min(3840, Math.max(480, Number(params.maxWidth ?? 1600) || 1600));
    const quality = Math.min(92, Math.max(40, Number(params.quality ?? 72) || 72));
    const showCursor = typeof params.showCursor === "boolean" ? params.showCursor : true;
    const videoCodecs = Array.isArray(params.videoCodecs)
      ? params.videoCodecs.filter((c): c is "h264" | "hevc" => c === "h264" || c === "hevc")
      : undefined;
    const entry: PortalWatcher = {
      viewerId,
      portalId: params.portalId,
      agentKey: params.agent,
      transport: normalizePortalWatcherTransport(params.transport),
      send,
      fps,
      maxWidth,
      quality,
      showCursor,
      ...(params.binaryFrames ? { binaryFrames: true } : {}),
      ...(params.adaptiveWindow ? { adaptiveWindow: true } : {}),
      ...(videoCodecs?.length ? { videoCodecs, everAcceptedVideo: true, pendingKeyframe: true } : {}),
      ...(params.getBufferedBytes ? { getBufferedBytes: params.getBufferedBytes } : {}),
      lastSentSeq: 0,
      lastAckedSeq: 0,
      sentAtBySeq: new Map(),
      rttEwmaMs: 0,
      effectiveQuality: quality,
      effectiveMaxWidth: maxWidth,
      slowStreak: 0, fastStreak: 0, lastAbrChangeAt: 0,
      qualityMode: quality >= 86 && fps <= 20 ? "sharp_hold" : "hd60",
      encoderFrames: 0, inputSeq: 0, lastPulseSentAt: 0,
      refine: new AdaptiveRefineScheduler({ qualityMode: quality >= 86 && fps <= 20 ? "sharp_hold" : "hd60" }),
      microThrottle: new MicroChangeThrottle(),
      watchdog: params.portalId ? new PortalCaptureWatchdog({
        portalId: params.portalId,
        callbacks: {
          onRefresh: () => { entry.lastNativeSeq = undefined; entry.pendingKeyframe = true; },
          onRebuild: (pid) => { entry.lastNativeSeq = undefined; entry.lastHash = undefined; entry.pendingKeyframe = true; const t = this.items.get(pid); if (t?.kind === "browser") this.syncBestBrowserScreencastConfig(pid); else this.capture.resetCaptureTarget(t?.windowId); },
          onParkChange: (pid, parked) => { const t = this.items.get(pid); if (t?.kind === "browser") this.syncBestBrowserScreencastConfig(pid); else if (!parked && t?.kind === "window") { entry.pendingKeyframe = true; this.startWindowWatcherLoop(streamId, entry); } },
        },
      }) : undefined,
    };
    // Replacing an ID transfers ownership. An older cleanup cannot close the new subscription.
    this.unsubscribe(streamId);
    this.streamWatchers.set(streamId, entry);
    this.ensureWindowDeltaWatcher();

    if (params.portalId) {
      const pid = params.portalId;
      this.attachBrowserToWatcher(streamId);
      const item = this.items.get(pid);
      if (item?.kind === "browser") {
        const sess = this.resolveBrowserSession(pid);
        if (!sess?.getLatestFrame()) {
          // Give live Page.startScreencast a brief window to deliver frame #1 before falling back
          // to synchronous Page.captureScreenshot (avoids 3s captureChain stalls on open).
          entry.initialCaptureTimer = setTimeout(() => {
            entry.initialCaptureTimer = undefined;
            const startGen = entry.pumpGen ?? 0;
            const startPortalConfigEpoch = this.getPortalConfigEpoch(pid);
            const isInitialStale = () =>
              this.streamWatchers.get(streamId) !== entry ||
              (entry.pumpGen ?? 0) !== startGen ||
              this.getPortalConfigEpoch(pid) !== startPortalConfigEpoch ||
              entry.lastSentSeq > 0 ||
              Boolean(this.resolveBrowserSession(pid)?.getLatestFrame());
            if (isInitialStale()) return;
            void this.captureFrame(pid, undefined, isInitialStale)
              .then(({ frame }) => {
                if (frame && !isInitialStale()) {
                  this.sendFrameToWatcher(entry, frame, false);
                }
              })
              .catch(() => {});
          }, BROWSER_INITIAL_FALLBACK_CAPTURE_DELAY_MS);
          entry.initialCaptureTimer.unref?.();
        }
      } else if (item?.kind === "window" && (!item.egoSpace || item.windowId || item.egoSpace.pagePreview)) {
        this.startWindowWatcherLoop(streamId, entry);
      }
      entry.heartbeatTimer = setInterval(() => {
        if (this.streamWatchers.get(streamId) !== entry) return;
        const curItem = this.items.get(pid);
        if (!curItem || curItem.streamError) return;
        tickPortalWatcherPulse(pid, entry, curItem, Date.now(), this.captureSingleFlight?.inFlightElapsedMs(pid) ?? 0);
      }, PORTAL_HEARTBEAT_MS);
      entry.heartbeatTimer.unref?.();
    }

    return () => {
      if (this.streamWatchers.get(streamId) === entry) this.unsubscribe(streamId);
    };
  }

  unsubscribe(streamId: string): void {
    const w = this.streamWatchers.get(streamId);
    if (!w) return;
    this.streamWatchers.delete(streamId);
    // The host hook also owns OS window discovery when no remote viewer is connected.
    if (this.windowDeltaTimer && !this.hasActiveWatchers()) {
      if (!this.isHookRunning()) {
        clearInterval(this.windowDeltaTimer);
        this.windowDeltaTimer = null;
        this.windowDeltaIntervalMs = 0;
        this.knownWindows.clear();
        this.windowBaselineSeeded = false;
      } else {
        // Back off from 850ms active cadence to 5s idle-hook cadence so hostd does not wake
        // desktop-portal.sock / hp-mac-portal-v3 every 850ms while no viewer is watching.
        this.syncWindowDeltaWatcherCadence();
      }
    }
    if (w.timer) clearTimeout(w.timer);
    if (w.heartbeatTimer) clearInterval(w.heartbeatTimer);
    if (w.initialCaptureTimer) clearTimeout(w.initialCaptureTimer);
    if (w.browser?.probe) clearTimeout(w.browser.probe);
    w.browser = undefined;
    w.offBrowser?.();
    if (w.portalId) {
      if (![...this.streamWatchers.values()].some(other => other.portalId === w.portalId)) {
        this.stopEgoPage(w.portalId);
        const pokeTimer = this.pokeTimers?.get(w.portalId);
        if (pokeTimer) {
          clearTimeout(pokeTimer);
          this.pokeTimers.delete(w.portalId);
        }
      }
      const item = this.items.get(w.portalId);
      if (item?.kind === "browser") {
        this.syncBestBrowserScreencastConfig(w.portalId);
      }
    }
  }

  private markAutoDedup(key: string): void {
    const now = Date.now();
    this.recentAutoKeys.set(key, now);
    if (this.recentAutoKeys.size > 160) {
      const oldest = this.recentAutoKeys.keys().next().value;
      if (oldest) this.recentAutoKeys.delete(oldest);
    }
  }

  private checkAndMarkAutoDedup(key: string, ttlMs = AUTO_DEDUP_MS): boolean {
    const now = Date.now();
    const prev = this.recentAutoKeys.get(key);
    if (prev !== undefined && now - prev < ttlMs) return true;
    this.markAutoDedup(key);
    return false;
  }

  private recordPendingWindowIntent(
    agentKey: string,
    intent: Omit<PendingWindowIntent, "agentKey" | "expiresAt">,
    ttlMs = PENDING_WINDOW_INTENT_TTL_MS,
  ): void {
    const now = Date.now();
    this.prunePendingWindowIntents(now);
    const list = this.pendingWindowIntents.get(agentKey) ?? [];
    list.push({
      agentKey,
      expiresAt: now + ttlMs,
      ...intent,
    });
    if (list.length > 16) list.splice(0, list.length - 16);
    this.pendingWindowIntents.set(agentKey, list);
    this.syncWindowDeltaWatcherCadence();
  }

  private prunePendingWindowIntents(now = Date.now()): void {
    for (const [key, list] of this.pendingWindowIntents) {
      const alive = list.filter((it) => it.expiresAt > now);
      if (alive.length > 0) this.pendingWindowIntents.set(key, alive);
      else this.pendingWindowIntents.delete(key);
    }
  }

  private hasUnexpiredPendingIntents(): boolean {
    this.prunePendingWindowIntents();
    return this.pendingWindowIntents.size > 0;
  }

  private hasPendingWslIntentForAgent(agentKey: string): boolean {
    this.prunePendingWindowIntents();
    return Boolean(this.pendingWindowIntents.get(agentKey)?.some((it) => it.isWsl));
  }

  private matchPendingWindowIntent(w: RemoteWindowInfo): Agent | undefined {
    this.prunePendingWindowIntents();
    const agents = this.deps.getAgents();
    const appLower = w.appName.toLowerCase();
    let best: { agent: Agent; expiresAt: number } | null = null;
    for (const [agentKey, list] of this.pendingWindowIntents) {
      const agent = agents.find((a) => a.key === agentKey);
      if (!agent) continue;
      for (const intent of list) {
        let matches = false;
        if (intent.appHints.length > 0) {
          matches = intent.appHints.some((h) => appLower.includes(h) || w.title.toLowerCase().includes(h));
        }
        if (!matches && intent.titleHint && titleMatchesHint(w, intent.titleHint)) {
          matches = true;
        }
        if (!matches && intent.isWsl && XSERVER_APP_RE.test(w.appName)) {
          matches = true;
        }
        if (matches && (!best || intent.expiresAt > best.expiresAt)) {
          best = { agent, expiresAt: intent.expiresAt };
        }
      }
    }
    return best?.agent;
  }

  private matchWindowByHint(
    windows: RemoteWindowInfo[],
    hints: string[],
    beforeIds?: Set<string>,
    beforeTitles?: Map<string, string>,
    strictFresh = false,
    titleHint?: string,
  ): RemoteWindowInfo | undefined {
    const visible = windows.filter((w) => !w.isScreen && (w.bounds?.width ?? 200) >= 140 && (w.bounds?.height ?? 200) >= 100);
    const expandedHints = expandAppHints(hints);
    const allowPocket = expandedHints.some((h) => h.includes("atmamis") || h.includes("herdr pocket"));
    const candidates = visible.filter((w) => allowPocket || (!w.appName.toLowerCase().includes("atmamis") && !w.appName.toLowerCase().includes("herdr pocket")));

    const isFreshOrRetitled = (w: RemoteWindowInfo): boolean => {
      if (beforeIds && !beforeIds.has(w.id)) return true;
      if (beforeTitles && beforeTitles.has(w.id) && beforeTitles.get(w.id) !== w.title && w.title.trim() !== "") return true;
      return false;
    };

    const matchHint = (w: RemoteWindowInfo): boolean => {
      if (!expandedHints.length) return false;
      const app = w.appName.toLowerCase();
      const title = w.title.toLowerCase();
      return expandedHints.some((h) => app.includes(h) || title.includes(h));
    };

    if (expandedHints.length) {
      const freshMatch = beforeIds || beforeTitles ? candidates.find((w) => isFreshOrRetitled(w) && matchHint(w)) : undefined;
      if (freshMatch) return freshMatch;
      if (!strictFresh || !(beforeIds || beforeTitles)) {
        const matched = candidates.filter(matchHint);
        if (matched.length) {
          return matched.sort(
            (a, b) => (b.bounds?.width ?? 800) * (b.bounds?.height ?? 600) - (a.bounds?.width ?? 800) * (a.bounds?.height ?? 600),
          )[0];
        }
      }
    }

    if ((beforeIds || beforeTitles) && titleHint) {
      const freshTitleMatch = candidates.find(
        (w) => isFreshOrRetitled(w) && !TERMINAL_APP_NAMES.has(w.appName.toLowerCase()) && titleMatchesHint(w, titleHint),
      );
      if (freshTitleMatch) return freshTitleMatch;
    }
    return undefined;
  }

  private isTrackableAppWindow(w: RemoteWindowInfo): boolean {
    if (w.isScreen) return false;
    if ((w.bounds?.width ?? 200) < 160 || (w.bounds?.height ?? 200) < 120) return false;
    const app = w.appName.trim().toLowerCase();
    if (!app) return false;
    if (TERMINAL_APP_NAMES.has(app) || app.includes("atmamis") || app.includes("herdr pocket")) return false;
    if (
      app === "system settings" ||
      app === "系统设置" ||
      app === "loginwindow" ||
      app === "dock" ||
      app === "window server" ||
      app === "windowserver" ||
      app === "control center" ||
      app === "控制中心" ||
      app === "notification center" ||
      app === "通知中心" ||
      app === "spotlight" ||
      app === "聚焦" ||
      app === "screenshot" ||
      app === "截屏"
    ) {
      return false;
    }
    if ((app === "finder" || app === "访达") && !w.title.trim()) return false;
    return true;
  }

  private resolveProcessTreeOwnerAgent(
    w: RemoteWindowInfo,
    procs: Map<number, { ppid: number; name: string }>,
    opts: { isNewWindow?: boolean; requireNonBaselineForExistingWin?: boolean } = {},
  ): Agent | undefined {
    const agents = this.deps.getAgents();
    const terms = this.deps.getTerminals();
    const fgPidToAgent = new Map<number, Agent>();
    const termPidToAgent = new Map<number, Agent>();
    let wslFgAgent: Agent | undefined;

    for (const agent of agents) {
      const t = terms.get(agent.localId);
      if (!t) continue;
      if (t.foreground?.pid) {
        fgPidToAgent.set(t.foreground.pid, agent);
        if (!wslFgAgent && t.foreground.argv?.some((arg) => /\bwsl(?:\.exe)?\b/i.test(arg))) {
          wslFgAgent = agent;
        }
      }
      if (t.pid) termPidToAgent.set(t.pid, agent);
    }

    const isNew = opts.isNewWindow ?? true;
    if (w.pid && (fgPidToAgent.size > 0 || termPidToAgent.size > 0)) {
      let cur = w.pid;
      const seen = new Set<number>();
      for (let hop = 0; hop < PROCESS_TREE_MAX_HOPS && cur > 1 && !seen.has(cur); hop += 1) {
        seen.add(cur);
        const fgHit = fgPidToAgent.get(cur);
        if (fgHit && (!opts.requireNonBaselineForExistingWin || isNew || !this.baselineFgPids.has(cur))) {
          return fgHit;
        }
        const termHit = termPidToAgent.get(cur);
        if (termHit && isNew) {
          return termHit;
        }
        const p = procs.get(cur);
        if (!p || !p.ppid || p.ppid === cur) break;
        cur = p.ppid;
      }
    }

    const isWinHost = (this.deps.captureDeps?.platform ?? process.platform) === "win32";
    if (isNew && XSERVER_APP_RE.test(w.appName) && wslFgAgent && (isWinHost || this.hasPendingWslIntentForAgent(wslFgAgent.key))) {
      return wslFgAgent;
    }
    return undefined;
  }

  private static readonly WINDOW_DELTA_ACTIVE_POLL_MS = 850;
  private static readonly WINDOW_DELTA_IDLE_HOOK_POLL_MS = 5_000;
  private windowDeltaIntervalMs = 0;

  private resolveWindowDeltaPollMs(): number {
    if (this.hasActiveWatchers() || this.hasUnexpiredPendingIntents()) {
      return PortalManager.WINDOW_DELTA_ACTIVE_POLL_MS;
    }
    return PortalManager.WINDOW_DELTA_IDLE_HOOK_POLL_MS;
  }

  private syncWindowDeltaWatcherCadence(): void {
    if (!this.windowDeltaTimer) return;
    const desired = this.resolveWindowDeltaPollMs();
    if (desired === this.windowDeltaIntervalMs) return;
    clearInterval(this.windowDeltaTimer);
    this.windowDeltaIntervalMs = desired;
    this.windowDeltaTimer = setInterval(() => {
      void this.pollWindowDeltas().catch(() => {});
      this.syncWindowDeltaWatcherCadence();
    }, desired);
    this.windowDeltaTimer.unref?.();
  }

  private ensureWindowDeltaWatcher(): void {
    const desired = this.resolveWindowDeltaPollMs();
    if (this.windowDeltaTimer) {
      if (desired < this.windowDeltaIntervalMs) {
        this.syncWindowDeltaWatcherCadence();
      }
      return;
    }
    const plat = this.deps.captureDeps?.platform ?? process.platform;
    if (plat === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return;
    this.windowDeltaIntervalMs = desired;
    this.windowDeltaTimer = setInterval(() => {
      void this.pollWindowDeltas().catch(() => {});
      this.syncWindowDeltaWatcherCadence();
    }, desired);
    this.windowDeltaTimer.unref?.();
  }

  /**
   * Watches OS window deltas strictly for child windows whose lineage traces back to a terminal PTY process
   * or an explicit per-terminal command launch intent — never surfacing unrelated OS windows.
   */
  async pollWindowDeltas(): Promise<void> {
    if (this.windowDeltaInFlight) return;
    this.windowDeltaInFlight = true;
    try {
      const wins = await this.capture.listWindows().catch(() => []);
      if (!wins.length && !this.windowBaselineSeeded) return;
      const visible = wins.filter((w) => this.isTrackableAppWindow(w));
      if (!this.windowBaselineSeeded) {
        this.knownWindows = new Map(visible.map((w) => [w.id, { appName: w.appName, title: w.title }]));
        this.windowBaselineSeeded = true;
        return;
      }

      const egoChanged =
        visible.some((w) => {
          if (!/ego\s*lite/i.test(w.appName)) return false;
          const prev = this.knownWindows.get(w.id);
          return !prev || prev.title !== w.title;
        }) ||
        [...this.knownWindows.entries()].some(
          ([id, meta]) => /ego\s*lite/i.test(meta.appName) && !visible.some((w) => w.id === id),
        );

      const newWindows = visible.filter((w) => !this.knownWindows.has(w.id) && !/ego\s*lite/i.test(w.appName));
      const procs = newWindows.some((w) => w.pid)
        ? await this.capture.listProcessParents().catch(() => new Map<number, { ppid: number; name: string }>())
        : new Map<number, { ppid: number; name: string }>();

      for (const w of visible) {
        const prev = this.knownWindows.get(w.id);
        const existingPortal = [...this.items.values()].find((i) => i.kind === "window" && i.windowId === w.id);
        const nextTitle = `${w.appName}${w.title && w.title !== w.appName ? ` · ${w.title}` : ""}`;
        const isEgoApp = /ego\s*lite/i.test(w.appName);

        if (!prev) {
          if (isEgoApp) continue;
          if (existingPortal) {
            const meta = this.autoWindowMeta.get(existingPortal.id);
            if (meta) meta.missCount = 0;
            continue;
          }
          if (this.checkAndMarkAutoDedup(`delta-open\0${w.id}`, 2000)) continue;
          const owner =
            this.resolveProcessTreeOwnerAgent(w, procs, { isNewWindow: true }) ??
            this.matchPendingWindowIntent(w);
          if (!owner) continue;
          const { item } = await this.openPortal({
            agentKey: owner.key,
            kind: "window",
            windowId: w.id,
            title: nextTitle,
          });
          this.autoWindowMeta.set(item.id, {
            portalId: item.id,
            windowId: w.id,
            openedAt: Date.now(),
            missCount: 0,
          });
          continue;
        }

        if (prev.title !== w.title && w.title.trim() !== "") {
          if (existingPortal) {
            if (existingPortal.egoSpace) continue;
            const cap = await this.capture.captureWindow(w.id).catch(() => null);
            if (cap) {
              this.syncItemStreamError(existingPortal, undefined);
              this.pushWindowPortalUpdate(existingPortal, { title: nextTitle, cap }, "updated");
            } else {
              existingPortal.title = nextTitle;
              this.emitEvent("updated", existingPortal);
            }
          } else if (!isEgoApp) {
            const pendingOwner = this.matchPendingWindowIntent(w);
            if (pendingOwner && !this.checkAndMarkAutoDedup(`delta-retitle\0${w.id}`, 2000)) {
              const { item } = await this.openPortal({
                agentKey: pendingOwner.key,
                kind: "window",
                windowId: w.id,
                title: nextTitle,
              });
              this.autoWindowMeta.set(item.id, {
                portalId: item.id,
                windowId: w.id,
                openedAt: Date.now(),
                missCount: 0,
              });
            }
          }
        }
      }

      this.knownWindows = new Map(visible.map((w) => [w.id, { appName: w.appName, title: w.title }]));

      if (this.autoWindowMeta.size > 0 && wins.length > 0) {
        const liveIds = new Set(visible.map((w) => w.id));
        const now = Date.now();
        for (const [portalId, meta] of [...this.autoWindowMeta.entries()]) {
          if (liveIds.has(meta.windowId)) {
            meta.missCount = 0;
            continue;
          }
          if (now - meta.openedAt < 1500) continue;
          meta.missCount += 1;
          if (meta.missCount >= 4) {
            this.closePortal(portalId);
          }
        }
      }

      if (egoChanged) {
        if (this.egoBindings.size > 0) {
          void this.syncActiveEgoSpacePortals().catch(() => {});
        }
        void this.discoverUnboundEgoAgentSpaces().catch(() => {});
      }
    } finally {
      this.windowDeltaInFlight = false;
    }
  }

  /** Lists live Ego Lite TaskSpaces on this host so BrowserPanel & PiP can show/sync them. */
  async listEgoSpaces(serverName?: string): Promise<{ available: boolean; spaces: PortalEgoSpaceState[] }> {
    const hasCustomQuery = Boolean(this.deps.queryEgoTaskSpaces);
    const available = hasCustomQuery || Boolean(resolveEgoBrowserBin());
    if (!available) return { available: false, spaces: [] };
    const entries = await this.queryEgoSpaces(serverName);
    const spaces: PortalEgoSpaceState[] = entries.map((e) => ({
      spaceId: e.id,
      spaceName: e.name || `Space #${e.id}`,
      ...(e.ownership ? { ownership: e.ownership } : {}),
      phase: ownershipToEgoPhase(e.ownership),
      ...(e.recentTabTitles?.length ? { activeTabTitle: e.recentTabTitles[e.recentTabTitles.length - 1], tabCount: e.recentTabTitles.length } : {}),
      ...(e.profileName ? { profileName: e.profileName } : {}),
      ...(serverName ? { serverName } : {}),
    }));
    return { available: true, spaces };
  }

  private baselineEgoSpaceIds: Set<number> | null = null;

  /** Passively discovers newly created agent-owned Ego Lite TaskSpaces even when invoked via subagents/MCP. */
  private async discoverUnboundEgoAgentSpaces(): Promise<void> {
    if (!this.deps.queryEgoTaskSpaces && !resolveEgoBrowserBin()) return;
    const allSpaces = await this.queryEgoSpaces();
    if (this.baselineEgoSpaceIds === null) {
      this.baselineEgoSpaceIds = new Set(allSpaces.map((s) => s.id));
      return;
    }
    const claimed = new Set<number>();
    for (const b of this.egoBindings.values()) {
      if (b.spaceId !== undefined) claimed.add(b.spaceId);
    }
    const freshAgentSpaces = allSpaces.filter(
      (s) =>
        s.createdBy === "agent" &&
        (s.ownership === "agent" || s.ownership === "agentDelegatedToUser") &&
        !claimed.has(s.id) &&
        !this.baselineEgoSpaceIds!.has(s.id),
    );
    if (freshAgentSpaces.length === 0) return;

    const agents = this.deps.getAgents().filter((a) => !a.isShell);
    const workingAgents = agents.filter((a) => a.status === "working" || a.status === "blocked");
    // A fresh space alone cannot identify which of several terminals launched it.
    if (agents.length !== 1 || freshAgentSpaces.length !== 1 || this.egoBindings.has(agents[0]!.key)) return;
    const targetAgent = workingAgents[0] ?? agents[0];
    if (!targetAgent) return;

    for (const sp of freshAgentSpaces) {
      this.baselineEgoSpaceIds.add(sp.id);
      await this.handleEgoSpaceIntent(
        targetAgent,
        {
          type: "ego_space",
          spaceId: sp.id,
          spaceName: sp.name || undefined,
          action: sp.ownership === "agentDelegatedToUser" ? "等待你接管操作" : "AI 浏览器操作中",
          handoff: sp.ownership === "agentDelegatedToUser",
        },
        "agent_tool",
      ).catch(() => {});
    }
  }

  private pushWindowPortalUpdate(
    existing: PortalItem,
    opts: {
      title?: string;
      url?: string;
      cap: {
        mime: "image/jpeg" | "image/png" | "video/h264" | "video/hevc";
        data: string;
        rawBytes?: Buffer;
        width: number;
        height: number;
        bounds?: { x: number; y: number; width: number; height: number };
      };
    },
    action: "opened" | "updated" = "opened",
  ): void {
    const now = Date.now();
    if (opts.title) existing.title = opts.title;
    if (opts.url) {
      existing.url = opts.url;
      existing.subtitle = opts.url;
    }
    const geom = this.applyCanonicalFrameGeometry(existing, opts.cap.width, opts.cap.height, "os_capture", opts.cap.bounds);
    if (action === "opened") {
      existing.updatedAt = now;
    }
    this.emitEvent(action, existing);
    const frame: PortalFramePayload = {
      portalId: existing.id,
      seq: ++this.windowSeq,
      mime: opts.cap.mime,
      data: opts.cap.data,
      ...(opts.cap.rawBytes ? { rawBytes: opts.cap.rawBytes, byteLength: opts.cap.rawBytes.byteLength } : {}),
      width: geom.width,
      height: geom.height,
      logicalWidth: geom.logicalWidth,
      logicalHeight: geom.logicalHeight,
      displayScale: geom.displayScale,
      geometryEpoch: geom.geometryEpoch,
      url: existing.url,
      title: existing.title,
      at: now,
    };
    this.deps.onPortalEvent({ kind: "portal_frame", ...frame });
    for (const w of this.streamWatchers.values()) {
      if (w.portalId === existing.id) this.sendFrameToWatcher(w, frame, false);
    }
  }

  private async detectAndOpenWindowPortal(opts: {
    agent?: Agent;
    appHint?: string | string[];
    titleHint?: string;
    urlHint?: string;
    beforeIds?: Set<string>;
    beforeTitles?: Map<string, string>;
    fallbackOpener?: Extract<AutoPortalIntent, { type: "opener" }>;
    immediate?: boolean;
  }): Promise<PortalItem | null> {
    const hints = Array.isArray(opts.appHint) ? opts.appHint : opts.appHint ? [opts.appHint] : [];
    const isBrowserHint = hints.some((h) => {
      const low = h.toLowerCase();
      return BROWSER_WINDOW_HINTS.some((bh) => low.includes(bh) || bh.includes(low));
    });
    const delays = opts.immediate ? [0, 300, 900, 1700] : [250, 800, 1600];
    let lastHit: RemoteWindowInfo | undefined;
    let lastPermNote: string | null = null;

    for (let i = 0; i < delays.length; i += 1) {
      const ms = delays[i]!;
      if (ms > 0) await delayMs(ms);
      // Never fall back to hijacking an untouched pre-existing browser window when we have a baseline.
      const strictFresh = Boolean(opts.beforeIds || opts.beforeTitles) && (isBrowserHint || i < delays.length - 1);
      const wins = await this.capture.listWindows().catch(() => []);
      const hit = this.matchWindowByHint(wins, hints, opts.beforeIds, opts.beforeTitles, strictFresh, opts.titleHint);
      if (!hit) continue;
      lastHit = hit;
      const cap = await this.capture.captureWindow(hit.id).catch(() => null);
      if (!cap) {
        const permNote = await this.capture.checkPermissionNote().catch(() => null);
        if (permNote) {
          lastPermNote = permNote;
          break;
        }
        continue;
      }

      const existing = [...this.items.values()].find(
        (i) => i.agentKey === opts.agent?.key && i.kind === "window" && i.windowId === hit.id,
      );
      const nextTitle = opts.titleHint || `${hit.appName}${hit.title && hit.title !== hit.appName ? ` · ${hit.title}` : ""}`;
      if (existing) {
        this.syncItemStreamError(existing, undefined);
        this.pushWindowPortalUpdate(existing, { title: nextTitle, url: opts.urlHint, cap });
        return existing;
      }
      const { item } = await this.openPortal({
        agentKey: opts.agent?.key,
        kind: "window",
        windowId: hit.id,
        url: opts.urlHint,
        title: nextTitle,
      });
      return item;
    }

    if (opts.urlHint) {
      const existingBrowser = [...this.items.values()].find(
        (i) => i.agentKey === opts.agent?.key && i.kind === "browser" && i.url === opts.urlHint && !i.streamError,
      );
      if (existingBrowser) {
        existingBrowser.updatedAt = Date.now();
        this.emitEvent("opened", existingBrowser);
        return existingBrowser;
      }
      const { item } = await this.openPortal({
        agentKey: opts.agent?.key,
        kind: "browser",
        url: opts.urlHint,
        title: opts.titleHint,
      }).catch(() => ({ item: null as PortalItem | null }));
      return item;
    }

    if (opts.fallbackOpener?.target && existsSync(opts.fallbackOpener.target)) {
      const { item } = await this.openPortal({
        agentKey: opts.agent?.key,
        kind: opts.fallbackOpener.kind,
        target: opts.fallbackOpener.target,
        reveal: opts.fallbackOpener.reveal,
      }).catch(() => ({ item: null as PortalItem | null }));
      return item;
    }

    const existingHealthy = [...this.items.values()].find(
      (i) => i.agentKey === opts.agent?.key && (i.kind === "browser" || i.kind === "window") && !i.streamError,
    );
    if (existingHealthy) {
      return existingHealthy;
    }

    if (lastHit && lastPermNote) {
      const existingErrWin = [...this.items.values()].find(
        (i) => i.agentKey === opts.agent?.key && i.kind === "window" && i.windowId === lastHit!.id,
      );
      if (existingErrWin) {
        this.syncItemStreamError(existingErrWin, lastPermNote);
        return existingErrWin;
      }
      const fallbackTitle =
        opts.titleHint ||
        `${lastHit.appName}${lastHit.title && lastHit.title !== lastHit.appName ? ` · ${lastHit.title}` : ""}`;
      const { item } = await this.openPortal({
        agentKey: opts.agent?.key,
        kind: "window",
        windowId: lastHit.id,
        title: fallbackTitle,
      }).catch(() => ({ item: null as PortalItem | null }));
      return item;
    }
    return null;
  }

  private async ensureBaselineInitialized(): Promise<void> {
    if (this.baselineWindowIds !== null) return;
    if (this.baselineInitPromise) return this.baselineInitPromise;
    this.baselineInitPromise = this.capture
      .listWindows()
      .then((wins) => {
        if (this.baselineWindowIds === null) {
          this.baselineWindowIds = new Set(wins.filter((w) => !w.isScreen).map((w) => w.id));
          if (!this.windowBaselineSeeded && wins.length > 0) {
            const visible = wins.filter((w) => this.isTrackableAppWindow(w));
            this.knownWindows = new Map(visible.map((w) => [w.id, { appName: w.appName, title: w.title }]));
            this.windowBaselineSeeded = true;
          }
          for (const t of this.deps.getTerminals().values()) {
            if (t.foreground?.pid) this.baselineFgPids.add(t.foreground.pid);
          }
        }
      })
      .catch(() => {
        if (this.baselineWindowIds === null) this.baselineWindowIds = new Set();
      })
      .finally(() => {
        this.baselineInitPromise = null;
      });
    return this.baselineInitPromise;
  }

  private scheduleFollowupScans(delaysMs: number[]): void {
    for (const ms of delaysMs) {
      const t = setTimeout(() => {
        const idx = this.scanFollowupTimers.indexOf(t);
        if (idx >= 0) this.scanFollowupTimers.splice(idx, 1);
        if (this.deps.hasRemoteViewers()) {
          void this.scanProcessTreePortals().catch(() => {});
        }
        void this.pollWindowDeltas().catch(() => {});
      }, ms);
      t.unref?.();
      this.scanFollowupTimers.push(t);
    }
  }

  /** Called when host terminals/foreground processes update; discovers child GUI windows automatically. */
  observeTerminalsUpdated(): void {
    let fgChanged = false;
    const terms = this.deps.getTerminals();
    for (const [addr, t] of terms) {
      const fgPid = t.foreground?.pid ?? 0;
      const prev = this.lastTerminalFgPid.get(addr);
      if (fgPid > 0 && prev !== fgPid) {
        this.lastTerminalFgPid.set(addr, fgPid);
        if (prev !== undefined) fgChanged = true;
      } else if (fgPid === 0 && prev !== undefined) {
        this.lastTerminalFgPid.delete(addr);
      }
    }
    if (!this.deps.hasRemoteViewers()) return;

    const recentCmd = this.hasUnexpiredPendingIntents();
    if (!fgChanged && this.autoWindowMeta.size === 0 && !recentCmd) return;

    if (fgChanged) {
      this.scheduleFollowupScans([0, 800]);
      return;
    }
    if (this.scanTimer) return;
    const elapsed = Date.now() - this.lastScanAt;
    const wait = Math.max(0, 900 - elapsed);
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      if (this.deps.hasRemoteViewers()) {
        void this.scanProcessTreePortals().catch(() => {});
      }
    }, wait);
    this.scanTimer.unref?.();
  }

  /**
   * Scans visible OS windows against terminal process trees (`w.pid -> ppid -> term.pid / term.foreground.pid`)
   * and Windows X-Server (`vcxsrv`/`x410`/`xming`/`msrdc`) windows, opening & cleaning up portals automatically.
   */
  async scanProcessTreePortals(): Promise<void> {
    if (this.scanInFlight) return this.scanInFlight;
    const run = (async () => {
      this.lastScanAt = Date.now();
      await this.ensureBaselineInitialized();
      const wins = await this.capture.listWindows().catch(() => []);
      const visible = wins.filter(
        (w) => !w.isScreen && (w.bounds?.width ?? 200) >= 80 && (w.bounds?.height ?? 200) >= 60,
      );

      const procs = visible.some((w) => w.pid)
        ? await this.capture.listProcessParents().catch(() => new Map<number, { ppid: number; name: string }>())
        : new Map<number, { ppid: number; name: string }>();

      for (const w of visible) {
        const appLower = w.appName.toLowerCase();
        if (TERMINAL_APP_NAMES.has(appLower) || appLower.includes("atmamis") || appLower.includes("herdr pocket") || /ego\s*lite/i.test(w.appName)) {
          continue;
        }
        const isNewWindow = !(this.baselineWindowIds?.has(w.id));
        const matchedAgent = this.resolveProcessTreeOwnerAgent(w, procs, {
          isNewWindow,
          requireNonBaselineForExistingWin: true,
        });
        if (!matchedAgent) continue;

        const existing = [...this.items.values()].find(
          (i) => i.kind === "window" && i.windowId === w.id && i.agentKey === matchedAgent.key,
        );
        if (existing) {
          const meta = this.autoWindowMeta.get(existing.id);
          if (meta) meta.missCount = 0;
          continue;
        }

        const cap = await this.capture.captureWindow(w.id).catch(() => null);
        if (!cap) continue;

        const nextTitle = `${w.appName}${w.title && w.title !== w.appName ? ` · ${w.title}` : ""}`;
        const { item } = await this.openPortal({
          agentKey: matchedAgent.key,
          kind: "window",
          windowId: w.id,
          title: nextTitle,
        });
        this.autoWindowMeta.set(item.id, {
          portalId: item.id,
          windowId: w.id,
          openedAt: Date.now(),
          missCount: 0,
        });
      }

      if (this.autoWindowMeta.size > 0 && wins.length > 0) {
        const liveIds = new Set(visible.map((w) => w.id));
        const now = Date.now();
        for (const [portalId, meta] of [...this.autoWindowMeta.entries()]) {
          if (liveIds.has(meta.windowId)) {
            meta.missCount = 0;
            continue;
          }
          if (now - meta.openedAt < 1200) continue;
          meta.missCount += 1;
          if (meta.missCount >= 2) {
            this.closePortal(portalId);
          }
        }
      }
    })().finally(() => {
      this.scanInFlight = null;
    });
    this.scanInFlight = run;
    return run;
  }

  /** Reconstruct submitted commands from raw terminal keystrokes/pastes and auto-open matching portals. */
  observeTerminalInput(agent: Agent, rawData: string): void {
    if (!this.deps.hasRemoteViewers()) return;
    const submitted = this.inputTracker.feed(agent.key, rawData);
    for (const line of submitted) {
      this.observeSubmittedCommand(agent, line, "terminal_input");
    }
  }

  /** Parse submitted shell commands (typed, pasted, sent via composer, or run by an Agent) into live Portals. */
  observeSubmittedCommand(
    agent: Agent,
    commandText: string,
    source: "terminal_input" | "user_send" | "agent_tool" | "foreground" = "terminal_input",
  ): void {
    if (!commandText) return;
    const isWsl = /\bwsl(?:\.exe)?\b|\bDISPLAY\s*=/i.test(commandText);
    const liveCwd = this.deps.getTerminals().get(agent.localId)?.cwd || agent.cwd || undefined;
    const intents = extractAutoPortalIntents(commandText, liveCwd);
    if (isWsl && !intents.some((i) => i.type === "app_window" || i.type === "ego_space")) {
      this.recordPendingWindowIntent(agent.key, {
        appHints: expandAppHints(["x11"]),
        titleHint: "X11",
        isWsl: true,
      });
    }
    for (const intent of intents) {
      void this.applyAutoPortalIntent(agent, intent, source).catch(() => {});
    }
    if (intents.length > 0 || isWsl) {
      this.scheduleFollowupScans([250, 800, 1800]);
    }
  }

  private resolveTargetWithUniquePrefix(target: string): string | null {
    if (existsSync(target)) return target;
    try {
      const dir = dirname(target);
      const baseLower = basename(target).toLowerCase();
      if (!baseLower || !existsSync(dir)) return null;
      const matches = readdirSync(dir).filter((name) => name.toLowerCase().startsWith(baseLower));
      if (matches.length === 1 && matches[0]) {
        const candidate = resolve(dir, matches[0]);
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // ignore fs errors
    }
    return null;
  }

  private async queryEgoSpaces(serverName?: string): Promise<EgoTaskSpaceEntry[]> {
    if (this.deps.queryEgoTaskSpaces) {
      return this.deps.queryEgoTaskSpaces(serverName).catch(() => []);
    }
    // Avoid shelling out to a developer machine's live Ego Lite daemon during mocked captureDeps unit tests.
    if (this.deps.captureDeps?.execBin) return [];
    return defaultQueryEgoTaskSpaces(serverName).catch(() => []);
  }

  private maybeStopEgoSpaceSyncTimer(): void {
    if (this.egoBindings.size === 0 && this.egoSyncTimer) {
      clearInterval(this.egoSyncTimer);
      this.egoSyncTimer = null;
    }
  }

  private ensureEgoSpaceSyncTimer(): void {
    if (this.egoSyncTimer || this.egoBindings.size === 0) return;
    this.egoSyncTimer = setInterval(() => {
      if (this.egoBindings.size === 0) {
        this.maybeStopEgoSpaceSyncTimer();
        return;
      }
      void this.syncActiveEgoSpacePortals().catch(() => {});
    }, EGO_SPACE_SYNC_MS);
    this.egoSyncTimer.unref?.();
  }

  private async syncActiveEgoSpacePortals(): Promise<void> {
    const agents = this.deps.getAgents();
    for (const [agentKey, binding] of [...this.egoBindings.entries()]) {
      const agent = agents.find((a) => a.key === agentKey);
      if (!agent) {
        if (binding.portalId) this.closePortal(binding.portalId);
        this.egoBindings.delete(agentKey);
        continue;
      }
      await this.syncEgoSpaceForAgent(agent).catch(() => {});
    }
    this.maybeStopEgoSpaceSyncTimer();
  }

  private async handleEgoSpaceIntent(
    agent: Agent,
    intent: Extract<AutoPortalIntent, { type: "ego_space" }>,
    source: "terminal_input" | "user_send" | "agent_tool" | "foreground" = "agent_tool",
  ): Promise<void> {
    if (intent.finish?.closeSpace) {
      const existing = this.egoBindings.get(agent.key);
      if (existing?.portalId) {
        this.closePortal(existing.portalId);
      }
      this.egoBindings.delete(agent.key);
      this.maybeStopEgoSpaceSyncTimer();
      return;
    }

    let binding = this.egoBindings.get(agent.key);
    if (binding && ((intent.spaceId !== undefined && binding.spaceId !== undefined && intent.spaceId !== binding.spaceId) ||
        (intent.serverName && intent.serverName !== binding.serverName) ||
        (intent.spaceName && binding.spaceName && intent.spaceName !== binding.spaceName && intent.spaceId === undefined))) {
      if (binding.portalId) this.closePortal(binding.portalId);
      binding = undefined;
    }
    const isFreshBinding = !binding;
    if (!binding) {
      binding = {
        agentKey: agent.key,
        updatedAt: Date.now(),
      };
      this.egoBindings.set(agent.key, binding);
    }

    if (intent.serverName) binding.serverName = intent.serverName;
    if (intent.spaceId !== undefined) binding.spaceId = intent.spaceId;
    if (intent.spaceName) binding.spaceName = intent.spaceName;
    if (intent.pageLabel) binding.pageLabel = intent.pageLabel;
    if (intent.url) binding.url = intent.url;
    if (intent.handoff) binding.handoffHint = true;
    else if (source !== "foreground") binding.handoffHint = false;
    if (intent.action && (source !== "foreground" || !binding.lastAction)) {
      binding.lastAction = intent.action;
    }
    binding.updatedAt = Date.now();

    if (isFreshBinding && intent.spaceId === undefined && !intent.spaceName) {
      const preSpaces = await this.queryEgoSpaces(intent.serverName);
      if (preSpaces.length > 0 && !binding.beforeSpaceIds) {
        binding.beforeSpaceIds = new Set(preSpaces.map((s) => s.id));
      }
    }

    if (isFreshBinding || source !== "foreground" || intent.spaceId !== undefined || intent.spaceName) {
      this.ensureEgoSpaceSyncTimer();
    }
    await this.syncEgoSpaceForAgent(agent, source !== "foreground");
  }

  private async handleEgoSpaceSnapshot(agent: Agent, snap: EgoScreenSnapshot, fgArgv?: string[]): Promise<void> {
    const binding = this.egoBindings.get(agent.key);
    const hasEgoFg = Boolean(fgArgv?.some((arg) => /\bego-browser\b/i.test(arg)));
    if (!binding && !hasEgoFg && !snap.spaceName) return;

    await this.handleEgoSpaceIntent(
      agent,
      {
        type: "ego_space",
        ...(snap.spaceId !== undefined ? { spaceId: snap.spaceId } : {}),
        ...(snap.spaceName ? { spaceName: snap.spaceName } : {}),
        ...(snap.pageLabel ? { pageLabel: snap.pageLabel } : {}),
      },
      "foreground",
    );
    const latest = this.egoBindings.get(agent.key);
    if (latest && snap.pageTitle && latest.screenPageTitle !== snap.pageTitle) {
      latest.screenPageTitle = snap.pageTitle;
      await this.syncEgoSpaceForAgent(agent, false);
    }
  }

  private syncEgoSpaceForAgent(agent: Agent, forceRefreshFrame = false): Promise<PortalItem | null> {
    const inflight = this.egoSyncInFlight.get(agent.key);
    if (inflight) {
      return inflight.then(() => this.runSyncEgoSpaceForAgent(agent, forceRefreshFrame));
    }
    const p = this.runSyncEgoSpaceForAgent(agent, forceRefreshFrame).finally(() => {
      if (this.egoSyncInFlight.get(agent.key) === p) {
        this.egoSyncInFlight.delete(agent.key);
      }
    });
    this.egoSyncInFlight.set(agent.key, p);
    return p;
  }

  private async runSyncEgoSpaceForAgent(agent: Agent, forceRefreshFrame = false): Promise<PortalItem | null> {
    const binding = this.egoBindings.get(agent.key);
    if (!binding) return null;

    const allSpaces = await this.queryEgoSpaces(binding.serverName);
    if (binding !== this.egoBindings.get(agent.key)) return null;
    const existingConfirmed = binding.portalId ? this.items.get(binding.portalId) : undefined;
    if (allSpaces.length === 0 && binding.confirmedInEgoLite && existingConfirmed) {
      // Transient empty ego-browser CLI response (e.g. brief timeout): preserve existing pagePreview & windowId
      // rather than flapping between page-only CDP capture, OS window capture, and blank placeholder.
      return existingConfirmed;
    }
    const claimedByOthers = new Set<number>();
    for (const [k, other] of this.egoBindings) {
      if (k !== agent.key && other.serverName === binding.serverName && other.spaceId !== undefined && other.confirmedInEgoLite) claimedByOthers.add(other.spaceId);
    }

    let entry: EgoTaskSpaceEntry | undefined;
    const candidates = allSpaces.filter(s => s.createdBy === "agent" && !claimedByOthers.has(s.id) && (
      binding.spaceId !== undefined ? s.id === binding.spaceId : binding.spaceName
        ? s.name === binding.spaceName || s.taskId === binding.spaceName
        : binding.beforeSpaceIds && !binding.beforeSpaceIds.has(s.id)));
    if (candidates.length === 1) entry = candidates[0];
    if (entry && binding.taskId && binding.taskId !== entry.taskId) {
      if (binding.portalId) this.closePortal(binding.portalId);
      return null;
    }
    if (entry) {
      binding.spaceId = entry.id;
      binding.taskId = entry.taskId;
      binding.confirmedInEgoLite = true;
      if (!binding.spaceName && entry.name) binding.spaceName = entry.name;
    } else if (
      binding.confirmedInEgoLite &&
      binding.spaceId !== undefined &&
      allSpaces.length > 0 &&
      !allSpaces.some((s) => s.id === binding.spaceId)
    ) {
      if (binding.portalId) this.closePortal(binding.portalId);
      this.egoBindings.delete(agent.key);
      this.maybeStopEgoSpaceSyncTimer();
      return null;
    }

    const spaceName =
      entry?.name || binding.spaceName || (binding.spaceId !== undefined ? `Space #${binding.spaceId}` : "临时任务空间");
    const activeTabTitle =
      binding.screenPageTitle || entry?.recentTabTitles?.[entry.recentTabTitles.length - 1] || entry?.recentTabTitles?.[0];
    const phase = ownershipToEgoPhase(entry?.ownership, binding.handoffHint);

    const egoSpace: PortalEgoSpaceState = {
      ...(entry?.taskId && entry.ownership === "agent" && phase === "running" ? {pagePreview:true} : {}),
      ...(entry?.id !== undefined ? { spaceId: entry.id } : binding.spaceId !== undefined ? { spaceId: binding.spaceId } : {}),
      spaceName,
      ...(entry?.ownership ? { ownership: entry.ownership } : {}),
      phase,
      ...(binding.pageLabel ? { pageLabel: binding.pageLabel } : {}),
      ...(activeTabTitle ? { activeTabTitle } : {}),
      ...(entry?.recentTabTitles?.length ? { tabCount: entry.recentTabTitles.length } : {}),
      ...(binding.lastAction ? { lastAction: binding.lastAction } : {}),
      ...(binding.serverName ? { serverName: binding.serverName } : {}),
      ...(entry?.profileName ? { profileName: entry.profileName } : {}),
    };

    const wins = await this.capture.listWindows().catch(() => []);
    if (binding !== this.egoBindings.get(agent.key)) return null;
    // Legacy Ego has no task API. Only an unscoped, explicit window launch can use
    // its single-window fallback. A failed lookup of a named task never downgrades.
    const legacyWindow = !this.deps.queryEgoTaskSpaces && (this.deps.captureDeps?.execBin || !resolveEgoBrowserBin()) &&
      !allSpaces.length && binding.spaceId === undefined && !binding.spaceName && !!binding.url;
    const matchedWin = (entry || legacyWindow) ? selectMatchingEgoSpaceWindow(
      wins,
      {
        spaceId: egoSpace.spaceId,
        spaceName: entry?.name || binding.spaceName,
        activeTabTitle,
        recentTabTitles: entry?.recentTabTitles,
      },
      allSpaces,
    ) : undefined;

    const nextTitle = `EG 空间 · ${spaceName}`;
    const nextSubtitle = buildEgoSubtitle(egoSpace, binding.url);

    const existing = binding.portalId ? this.items.get(binding.portalId) : undefined;
    if (existing) {
      const prevWindowId = existing.windowId;
      const changedMeta =
        existing.title !== nextTitle ||
        existing.subtitle !== nextSubtitle ||
        existing.url !== binding.url ||
        JSON.stringify(existing.egoSpace) !== JSON.stringify(egoSpace) ||
        prevWindowId !== matchedWin?.id;

      existing.title = nextTitle;
      existing.subtitle = nextSubtitle;
      if (binding.url) existing.url = binding.url;
      const prevPagePreview = existing.egoSpace?.pagePreview;
      const prevPageLabel = existing.egoSpace?.pageLabel;
      if (prevPagePreview !== egoSpace.pagePreview || prevPageLabel !== egoSpace.pageLabel) {
        this.stopEgoPage(existing.id);
        delete existing.aiBrowserCursor;
        delete existing.aiBrowserOwnership;
        delete existing.streamError;
      }
      existing.egoSpace = egoSpace;
      if (egoSpace.pagePreview && (!prevPagePreview || prevPageLabel !== egoSpace.pageLabel || forceRefreshFrame)) {
        this.scheduleEgoPagePrewarm(existing);
      }

      if (matchedWin) {
        existing.windowId = matchedWin.id;
        existing.canInteract = true;
        if (!egoSpace.pagePreview && (prevWindowId !== matchedWin.id || forceRefreshFrame)) {
          const cap = await this.capture.captureWindow(matchedWin.id).catch(() => null);
          if (cap) {
            this.syncItemStreamError(existing, undefined);
            this.pushWindowPortalUpdate(existing, { title: nextTitle, url: binding.url, cap }, "updated");
          } else if (changedMeta || prevWindowId !== matchedWin.id) {
            existing.updatedAt = Date.now();
            this.emitEvent("updated", existing);
          }
          if (prevWindowId !== matchedWin.id) {
            for (const [streamId, w] of this.streamWatchers) {
              if (w.portalId === existing.id && !w.timer) {
                this.startWindowWatcherLoop(streamId, w);
              }
            }
          }
          return existing;
        }
      } else if (prevWindowId) {
        delete existing.windowId;
        delete existing.streamError;
        existing.canInteract = false;
      }

      if (changedMeta) {
        existing.updatedAt = Date.now();
        this.emitEvent("updated", existing);
      }
      return existing;
    }

    const { item } = await this.openPortal({
      agentKey: agent.key,
      kind: "window",
      ...(matchedWin ? { windowId: matchedWin.id } : {}),
      ...(binding.url ? { url: binding.url } : {}),
      title: nextTitle,
      egoSpace,
    });
    binding.portalId = item.id;
    if (item.egoSpace?.pagePreview) this.scheduleEgoPagePrewarm(item);
    return item;
  }

  private async applyAutoPortalIntent(
    agent: Agent,
    intent: AutoPortalIntent,
    source: "terminal_input" | "user_send" | "agent_tool" | "foreground" = "terminal_input",
  ): Promise<void> {
    if (intent.type === "ego_space") {
      await this.handleEgoSpaceIntent(agent, intent, source);
      return;
    }

    if (intent.type === "app_window") {
      const dedupKey = `${agent.key}\0win\0${intent.appHint.toLowerCase()}\0${intent.url ?? ""}`;
      if (this.checkAndMarkAutoDedup(dedupKey, 2500)) return;
      this.recordPendingWindowIntent(agent.key, {
        appHints: expandAppHints([intent.appHint]),
        titleHint: intent.label,
        urlHint: intent.url,
        isWsl: intent.appHint.toLowerCase() === "x11",
      });
      const appLower = intent.appHint.toLowerCase();
      const immediate = appLower.includes("ego") || appLower.includes("tabbit");
      await this.detectAndOpenWindowPortal({
        agent,
        appHint: intent.appHint,
        titleHint: intent.label,
        urlHint: intent.url,
        immediate,
      });
      return;
    }

    const dedupId = intent.url || intent.target || intent.app || "";
    if (this.checkAndMarkAutoDedup(`${agent.key}\0${intent.kind}\0${dedupId}`, 3500)) return;

    if (intent.app) {
      this.recordPendingWindowIntent(agent.key, {
        appHints: expandAppHints([intent.app]),
        titleHint: intent.target ? basename(intent.target) : intent.app,
        urlHint: intent.url,
      });
      const wins = await this.capture.listWindows().catch(() => []);
      await this.detectAndOpenWindowPortal({
        agent,
        appHint: intent.app,
        titleHint: intent.target ? basename(intent.target) : intent.app,
        urlHint: intent.url,
        beforeIds: new Set(wins.map((w) => w.id)),
        beforeTitles: new Map(wins.map((w) => [w.id, w.title])),
        fallbackOpener: intent,
      });
      return;
    }

    if (intent.kind === "browser") {
      const url = intent.url || intent.target;
      if (!url) return;
      const canCdp = await this.browser.hasBrowser().catch(() => false);
      if (canCdp) {
        const existingBrowser = [...this.items.values()].find(
          (i) => i.agentKey === agent.key && i.kind === "browser" && i.url === url && !i.streamError,
        );
        if (existingBrowser) {
          existingBrowser.updatedAt = Date.now();
          this.emitEvent("opened", existingBrowser);
          return;
        }
        const opened = await this.openPortal({
          agentKey: agent.key,
          kind: "browser",
          url,
          title: url,
        }).catch(() => null);
        if (opened?.item && !opened.item.streamError) return;
      }
      this.recordPendingWindowIntent(agent.key, {
        appHints: expandAppHints(BROWSER_WINDOW_HINTS),
        titleHint: url,
        urlHint: url,
      });
      const wins = await this.capture.listWindows().catch(() => []);
      await this.detectAndOpenWindowPortal({
        agent,
        appHint: BROWSER_WINDOW_HINTS,
        urlHint: url,
        beforeIds: new Set(wins.map((w) => w.id)),
        beforeTitles: new Map(wins.map((w) => [w.id, w.title])),
        titleHint: url,
      });
      return;
    }

    const resolvedTarget = intent.target ? this.resolveTargetWithUniquePrefix(intent.target) : null;
    if (!resolvedTarget) return;
    const beforeWins = await this.capture.listWindows().catch(() => []);
    const existing = [...this.items.values()].find(
      (i) => i.agentKey === agent.key && i.kind === intent.kind && i.targetPath === resolvedTarget,
    );
    if (existing) {
      existing.updatedAt = Date.now();
      this.emitEvent("opened", existing);
    } else {
      await this.openPortal({
        agentKey: agent.key,
        kind: intent.kind,
        target: resolvedTarget,
        reveal: intent.reveal,
      });
    }

    if (intent.kind !== "html") {
      this.recordPendingWindowIntent(agent.key, {
        appHints: [],
        titleHint: basename(resolvedTarget),
      });
      // Follow up on GUI windows explicitly matching the opened filename (e.g. `open CLAUDE.md` -> Typora / Preview).
      void this.detectAndOpenWindowPortal({
        agent,
        beforeIds: new Set(beforeWins.map((w) => w.id)),
        beforeTitles: new Map(beforeWins.map((w) => [w.id, w.title])),
        titleHint: basename(resolvedTarget),
      }).catch(() => {});
    }
  }

  /** Detect `open` / `xdg-open` / `ego-browser` / MCP browser / file-display calls from Agent turns or shell tools. */
  inspectToolCallForPortal(agent: Agent, toolName: string, input: unknown): void {
    let parsedInput: Record<string, unknown> | null = null;
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedInput = parsed as Record<string, unknown>;
        }
      } catch {
        // Plain string command fallback below
      }
      if (!parsedInput) {
        if (/bash|zsh|shell|exec|terminal|command|run_command/i.test(toolName)) {
          this.observeSubmittedCommand(agent, trimmed, "agent_tool");
        }
        return;
      }
    } else if (input && typeof input === "object") {
      parsedInput = input as Record<string, unknown>;
    } else {
      return;
    }
    const inp = parsedInput;

    if (/bash|zsh|shell|exec|terminal|command/i.test(toolName)) {
      const cmd =
        (typeof inp.command === "string" && inp.command) ||
        (typeof inp.CommandLine === "string" && inp.CommandLine) ||
        (typeof inp.cmd === "string" && inp.cmd) ||
        (typeof inp.script === "string" && inp.script) ||
        "";
      if (cmd) this.observeSubmittedCommand(agent, cmd, "agent_tool");
      return;
    }

    if (/ego[-_]?browser|tabbit|playwright|puppeteer|chrome[-_]?devtools|browser|navigate|goto|open_url|web_preview/i.test(toolName)) {
      const url =
        (typeof inp.url === "string" && inp.url) ||
        (typeof inp.href === "string" && inp.href) ||
        (typeof inp.target === "string" && /^https?:/i.test(inp.target) && inp.target) ||
        undefined;
      if (/ego/i.test(toolName)) {
        const spaceName =
          (typeof inp.spaceName === "string" && inp.spaceName) ||
          (typeof inp.taskSpace === "string" && inp.taskSpace) ||
          undefined;
        const spaceId = typeof inp.spaceId === "number" ? inp.spaceId : undefined;
        const pageLabel = typeof inp.page === "string" ? inp.page : undefined;
        void this.handleEgoSpaceIntent(
          agent,
          {
            type: "ego_space",
            ...(spaceName ? { spaceName } : {}),
            ...(spaceId !== undefined ? { spaceId } : {}),
            ...(pageLabel ? { pageLabel } : {}),
            ...(url ? { url } : {}),
            action: url ? `访问 ${url}` : "执行页面操作",
          },
          "agent_tool",
        ).catch(() => {});
        return;
      }
      const appHint = /tabbit/i.test(toolName) ? "Tabbit" : BROWSER_WINDOW_HINTS;
      const dedupKey = `${agent.key}\0mcp\0${Array.isArray(appHint) ? "browser" : appHint}\0${url ?? ""}`;
      if (this.checkAndMarkAutoDedup(dedupKey, 2500)) return;
      this.recordPendingWindowIntent(agent.key, {
        appHints: expandAppHints(Array.isArray(appHint) ? appHint : [appHint]),
        titleHint: /tabbit/i.test(toolName) ? "Tabbit" : url,
        urlHint: url,
      });
      void this.detectAndOpenWindowPortal({
        agent,
        appHint,
        titleHint: /tabbit/i.test(toolName) ? "Tabbit 浏览器" : undefined,
        urlHint: url,
        immediate: true,
      }).catch(() => {});
      return;
    }

    if (/display_file|open_file|preview_file/i.test(toolName)) {
      const raw =
        (typeof inp.path === "string" && inp.path) ||
        (typeof inp.file_path === "string" && inp.file_path) ||
        (typeof inp.target === "string" && inp.target) ||
        "";
      if (!raw) return;
      const full = agent.cwd && !raw.startsWith("/") ? resolve(agent.cwd, raw) : raw;
      if (!existsSync(full)) return;
      if (this.checkAndMarkAutoDedup(`${agent.key}\0display\0${full}`, 3500)) return;
      const kind: PortalKind = /\.html?$/i.test(full) ? "html" : "file";
      void this.openPortal({ agentKey: agent.key, kind, target: full }).catch(() => {});
    }
  }

  /** Detect OAuth URLs or running browser CLIs (`ego-browser`, `tabbit`) on active remote terminals. */
  inspectScreenForOAuth(agent: Agent, screenText: string, fgArgv?: string[]): void {
    if (!this.deps.hasRemoteViewers()) return;

    if (fgArgv?.length) {
      const joined = fgArgv.join(" ");
      if (/\b(ego-browser|tabbit|agent-browser)\b/i.test(joined)) {
        const prevAt = this.lastForegroundCheckAt.get(agent.key) ?? 0;
        if (Date.now() - prevAt >= SCREEN_FOREGROUND_THROTTLE_MS) {
          this.lastForegroundCheckAt.set(agent.key, Date.now());
          if (/\bego-browser\b/i.test(joined)) {
            const intents = extractAutoPortalIntents(joined);
            for (const it of intents) {
              if (it.type === "ego_space") {
                void this.handleEgoSpaceIntent(agent, it, "foreground").catch(() => {});
              }
            }
          } else {
            this.observeSubmittedCommand(agent, joined, "foreground");
          }
        }
      }
    }

    if (!screenText) return;
    const snap = parseEgoScreenSnapshot(screenText);
    if (snap) {
      const prevAt = this.lastForegroundCheckAt.get(agent.key) ?? 0;
      if (Date.now() - prevAt >= SCREEN_FOREGROUND_THROTTLE_MS || this.egoBindings.has(agent.key)) {
        this.lastForegroundCheckAt.set(agent.key, Date.now());
        void this.handleEgoSpaceSnapshot(agent, snap, fgArgv).catch(() => {});
      }
    }

    const flat = screenText.replace(/\r/g, "");
    const m = /(https?:\/\/[^\s"'<>()]+(?:oauth|authorize|login|auth)[^\s"'<>()]*)/i.exec(flat);
    if (!m?.[1]) return;
    const url = m[1].replace(/[.,;!?)]+$/, "");
    if (!/(?:redirect_uri=http|localhost|127\.0\.0\.1|device_code|user_code|oauth)/i.test(url)) return;
    const dedupKey = `${agent.key}\0${url}`;
    if (this.seenOAuthUrls.has(dedupKey)) return;
    this.seenOAuthUrls.add(dedupKey);
    if (this.seenOAuthUrls.size > 120) {
      const oldest = this.seenOAuthUrls.values().next().value;
      if (oldest) this.seenOAuthUrls.delete(oldest);
    }
    void this.openPortal({
      agentKey: agent.key,
      kind: "browser",
      url,
      title: "远程浏览器认证",
    }).catch(() => {});
  }
}

export { mimeForFilename };
