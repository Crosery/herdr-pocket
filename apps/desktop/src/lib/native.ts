/**
 * Desktop-only capabilities the UI asks for (docs/design/desktop-v2.md section 11).
 *
 * Commands in src-tauri (config, permissions, resources, logs) are invoked by name; the
 * embedded browser, cookie import and dictation go through native-engineer's ./bridge.
 * Outside Tauri every call answers "unsupported" instead of throwing, so each screen renders.
 */
import type { AgentModelsResult, DirectEndpoint, DirectUdpEndpoint, HerdrDoc, RpcResult } from "@herdr-pocket/protocol";
import * as bridge from "./bridge";
import { normalizeFileUriPath } from "./chatImages";
import type { VoiceAiTier } from "./voicePresets";

export type { HrpCliStatus, HrpIndexedPluginItem, HrpSkillTargetItem } from "./bridge";

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const mod = await import("@tauri-apps/api/core");
  try {
    return await mod.invoke<T>(cmd, args);
  } catch (err) {
    throw new Error(typeof err === "string" ? err : (err as Error)?.message || String(err));
  }
}

const inTauri = () => bridge.isTauri();

export interface OsModifierState {
  supported: boolean;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

const UNSUPPORTED_OS_MODIFIERS: OsModifierState = {
  supported: false,
  meta: false,
  ctrl: false,
  alt: false,
  shift: false,
};

export interface TrafficLightMetrics {
  supported: boolean;
  fullscreen: boolean;
  safeLeft: number;
  safeTop: number;
}

const UNSUPPORTED_TRAFFIC_LIGHTS: TrafficLightMetrics = { supported: false, fullscreen: false, safeLeft: 0, safeTop: 0 };

export interface DirectTunnelInfo { localPort: number; remoteAddr: string; remotePort?: number; endpointKind?: string; }
export interface UdpProbeInfo { probeId: string; localPort: number; interfaceName?: string; publicEndpoints: DirectUdpEndpoint[]; }
export interface OpenP2pUdpTunnelRequest { probeId?: string | null; hostEndpoints: DirectUdpEndpoint[]; sessionToken: string; keyBase64: string; nonce: string; expectedHostId?: string; }

export interface SystemSoundItem {
  id: string;
  name: string;
  label: string;
  source: "macos" | "windows" | "linux";
}

export interface SoundCatalog {
  platform: "macos" | "windows" | "linux" | "web";
  systemSounds: SystemSoundItem[];
  defaultBlocked: string;
  defaultDone: string;
  defaultError: string;
}

export interface NotificationStatus {
  platform: "macos" | "windows" | "linux" | "web";
  permission: "granted" | "denied" | "notDetermined" | "provisional" | "unknown";
  canOpenSettings: boolean;
  note?: string;
}

export interface SendNativeNotificationReq {
  title: string;
  body: string;
  subtitle?: string;
  osSound?: "default" | "none";
  soundId?: string;
  volume?: number;
  forceForeground?: boolean;
}

export interface SendNativeNotificationResult {
  delivered: boolean;
  permission: "granted" | "denied" | "notDetermined" | "provisional" | "unknown";
  backend: string;
  detail?: string;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Browser, cookie and voice wake shapes are in ./bridge.
export type {
  AutoCookieTarget,
  BrowserAiBridgePage,
  BrowserAiBridgeSpace,
  BrowserAiBridgeState,
  BrowserAiCommand,
  BrowserEvent,
  BrowserFindOptions,
  BrowserFindResult,
  BrowserGuestEvent,
  BrowserGuestPin,
  BrowserGuestPinRect,
  CdpCookieInjectRequest,
  CefCookieImportRequest,
  CefCreateTabRequest,
  CefNavigateTabRequest,
  CefProgressEvent,
  CefDownload,
  CefJsDialogPrompt,
  CefRuntimeInstallStatus,
  CefTabSummary,
  CookieAutoSyncBackendStatus,
  CookieAutoSyncRequest,
  CookieAutoSyncResponse,
  CookieBrowser as BrowserFamily,
  CookieImportResult,
  CookieSource,
  CookieSourceFingerprint,
  HotkeyCheck,
  VoiceCallCommand,
  VoiceCallMicEvent,
  VoiceHudSyncState,
  VoiceRuntime,
} from "./bridge";
type BrowserEvent = bridge.BrowserEvent;
type CookieSource = bridge.CookieSource;
type CookieImportResult = bridge.CookieImportResult;
type VoiceCallCommand = bridge.VoiceCallCommand;
type VoiceCallMicEvent = bridge.VoiceCallMicEvent;
type VoiceHudSyncState = bridge.VoiceHudSyncState;
type VoiceRuntime = bridge.VoiceRuntime;
type HotkeyCheck = bridge.HotkeyCheck;

/** permissions_status in src-tauri/src/perms.rs. */
export type Permission = "granted" | "denied" | "notDetermined" | "restricted" | "notApplicable" | "unknown";
export type PermissionKind = "microphone" | "accessibility" | "inputMonitoring" | "screenRecording" | "keyboard" | "fullDiskAccess";
export interface Permissions {
  platform: string;
  microphone: Permission;
  accessibility: Permission;
  inputMonitoring: Permission;
  screenRecording?: Permission;
  fullDiskAccess?: Permission;
  /** Single-modifier wake hotkey readiness: granted with Input Monitoring or, on macOS, Accessibility alone. */
  modifierHotkey?: Permission;
  /** macOS: what the 🌐/Fn key does now; "none" is needed to use Fn as the dictation key. */
  fnKeyAction?: "none" | "inputSource" | "emoji" | "dictation" | "unknown";
  appBundlePath?: string;
  notes: string[];
}

/** get_power_state in src-tauri/src/energy.rs (zero disk I/O). */
export interface PowerState {
  onBattery?: boolean;
  systemLowPower?: boolean;
  lowPower: boolean;
  windowVisible: boolean;
  windowFocused: boolean;
}

export interface LegacyLinuxWebKitEnvWarning {
  code: string;
  envVar: string;
  detectedValue: string;
  summary: string;
  recommendation: string;
}

/** resource_usage in src-tauri/src/resources.rs. */
export interface ResourceUsage {
  process: { rssBytes: number; footprintBytes?: number; cpuSeconds: number; wakeups?: number; webviewBytes?: number };
  cpuPercent?: number;
  wakeupsPerSec?: number;
  diskFreeBytes?: number;
  diskTotalBytes?: number;
  onBattery?: boolean;
  systemLowPower?: boolean;
  lowPower: boolean;
  logBytes: number;
  cacheBytes: number;
  browserDataBytes: number;
  windowVisible: boolean;
  warnings: string[];
  linuxEnvWarnings?: LegacyLinuxWebKitEnvWarning[];
}

/** config_load / config_set in src-tauri/src/config.rs. */
export interface ConfigFileInfo {
  path: string;
  exists: boolean;
  raw: Record<string, unknown>;
  mtime?: number;
  error?: string;
}

export interface LogFolderInfo {
  dir: string;
  files: Array<{ name: string; bytes: number; modified: number }>;
  totalBytes: number;
  queuedForRelay: number;
}

export interface FontCatalog {
  families: string[];
  uiFamilies?: string[];
  herdrFont?: string;
  herdrFontSize?: number;
  herdrLineHeight?: number;
  symbolsFont?: string;
}

export interface FontFaceMeta {
  id: number;
  family: string;
  weight: number;
  style: "normal" | "italic";
  format: string;
}

export interface LocalTermAttachResult {
  channel: number;
  cols: number;
  rows: number;
}

export interface LocalCreateShellResult {
  terminal: string;
  cwd: string;
  cols: number;
  rows: number;
}

export interface LocalImageStat {
  urlPath: string;
  width: number;
  height: number;
  mime: string;
}

export interface DraggedOsItemNative {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
}

export interface ClipboardAttachmentNative extends DraggedOsItemNative {
  mime?: string;
  base64?: string;
}

export interface LocalHostdUpgradeResult {
  ok: boolean;
  binary: string;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  message: string;
}

export interface LocalTermDataEvent {
  id: string;
  data: string;
}

export interface LocalTermCloseEvent {
  id: string;
}

export interface LocalTermSizeEvent {
  terminal: string;
  cols: number;
  rows: number;
}

export interface VoiceCallDspInfo {
  active: boolean;
  badge: string | null;
}

export interface VoiceCallDspChunk {
  pcmBase64: string;
  level: number;
}

export interface LocalBtwRequest {
  harness: string;
  sessionKey?: string | null;
  localId?: string | null;
  cwd?: string | null;
  status?: string | null;
  title?: string | null;
  model?: string | null;
  prebuiltTranscript?: string | null;
  question: string;
  timeoutMs?: number | null;
}

export interface LocalBtwResult {
  answer: string;
  model?: string;
  durationMs: number;
}

export type { VoiceAiTier };

export interface VoiceAiState {
  supported: boolean;
  activeEngine: string;
  denoise: boolean;
  enhanceVocal: boolean;
  filter: boolean;
  tier: VoiceAiTier;
  recommendedTier: "denoise" | "sv" | "tse" | null;
  recommendReason: string | null;
  threshold: number;
  firstSpeaker: boolean;
  dpdfReady: boolean;
  vadReady: boolean;
  svReady: boolean;
  tseReady: boolean;
  svSizeMb: number;
  tseSizeMb: number;
  downloading: boolean;
  progress: number;
  dlLabel: string | null;
  dlError: string | null;
  enrolled: boolean;
  enrollSeconds: number;
  ortReady?: boolean;
  ortVersion?: string | null;
  prototypesCount?: number;
  consistency?: number;
  snrDb?: number | null;
  hasSample?: boolean;
}

export interface VoiceAiConfigPatch {
  denoise?: boolean;
  enhanceVocal?: boolean;
  filter?: boolean;
  tier?: VoiceAiTier;
  threshold?: number;
  firstSpeaker?: boolean;
}

export interface VoiceAiProgressEvent {
  downloading: boolean;
  progress: number;
  received: number;
  total: number;
  dlLabel?: string | null;
  dlError?: string | null;
  done?: boolean;
}

export interface VoiceAiBenchmarkResult {
  recommendedTier: "denoise" | "sv" | "tse";
  reason: string;
  dpdfUs: number;
  tseRtf: number;
  cores: number;
  ramMb: number;
  ortReady: boolean;
}

export interface VoiceAiEnrollEvent {
  level: number;
  seconds: number;
  full: boolean;
}

export interface VoiceAiEnrollResult {
  seconds: number;
  consistency: number;
  lowest: number;
  snrDb: number;
  prototypesCount: number;
  hasSample: boolean;
  state: VoiceAiState;
}

export interface VoiceAiTestEvent {
  level: number;
  speaking: boolean;
  score?: number;
  rawScore?: number;
  protoScore?: number;
  pass?: boolean;
  inferMs?: number;
}

export interface VoiceAiPreviewResult {
  pcmBase64: string;
  sampleRate: number;
  durationMs: number;
  processMs: number;
  inRmsDb: number;
  outRmsDb: number;
  suppressedRatio: number;
  usedDpdf: boolean;
  usedTse: boolean;
  svActive: boolean;
}

export interface VoiceAiPreviewLiveInfo {
  active: boolean;
  usedDpdf: boolean;
  usedTse: boolean;
  svActive: boolean;
  engineLabel: string;
}

export interface VoiceAiPreviewLiveChunk {
  pcmBase64: string;
  level: number;
  suppressed: boolean;
}

const DEMO_VOICE_AI_KEY = "herdr-pocket-demo-voice-ai-v1";
const demoProgressListeners = new Set<(e: VoiceAiProgressEvent) => void>();
const demoEnrollListeners = new Set<(e: VoiceAiEnrollEvent) => void>();
const demoTestListeners = new Set<(e: VoiceAiTestEvent) => void>();
let demoDownloadTimer: ReturnType<typeof setInterval> | null = null;
let demoEnrollTimer: ReturnType<typeof setInterval> | null = null;
let demoEnrollSecs = 0;
let demoTestTimer: ReturnType<typeof setInterval> | null = null;

function defaultDemoVoiceAiState(): VoiceAiState {
  return {
    supported: true,
    activeEngine: "onnx-dpdfnet",
    denoise: true,
    enhanceVocal: true,
    filter: false,
    tier: "auto",
    recommendedTier: "sv",
    recommendReason: "演示环境：降噪 1.4 ms/帧，推荐 68 MB 灵巧声纹门控",
    threshold: 0.38,
    firstSpeaker: true,
    dpdfReady: true,
    vadReady: true,
    svReady: true,
    tseReady: false,
    svSizeMb: 68,
    tseSizeMb: 142,
    downloading: false,
    progress: 0,
    dlLabel: null,
    dlError: null,
    enrolled: false,
    enrollSeconds: 0,
    ortReady: true,
    ortVersion: "1.21.0",
    prototypesCount: 0,
    consistency: 0,
    snrDb: null,
    hasSample: false,
  };
}

function readDemoVoiceAiState(): VoiceAiState {
  const base = defaultDemoVoiceAiState();
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(DEMO_VOICE_AI_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<VoiceAiState>;
      return computeDemoEngine({ ...base, ...parsed, downloading: false, dlLabel: null, dlError: null });
    }
  } catch {
    // ignore storage errors
  }
  return base;
}

function computeDemoEngine(s: VoiceAiState): VoiceAiState {
  const active =
    !s.denoise && !s.enhanceVocal && !(s.filter && s.enrolled)
      ? "off"
      : s.tier === "tse" && s.tseReady && s.enrolled
        ? "onnx-voxlock"
        : "onnx-dpdfnet";
  return { ...s, activeEngine: active };
}

let demoVoiceAiMem: VoiceAiState | null = null;

function getDemoVoiceAi(): VoiceAiState {
  demoVoiceAiMem ??= readDemoVoiceAiState();
  return demoVoiceAiMem;
}

function setDemoVoiceAi(next: VoiceAiState): VoiceAiState {
  const computed = computeDemoEngine(next);
  demoVoiceAiMem = computed;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(DEMO_VOICE_AI_KEY, JSON.stringify(computed));
    }
  } catch {
    // ignore
  }
  return computed;
}

function stopDemoEnrollTimer(): void {
  if (demoEnrollTimer) {
    clearInterval(demoEnrollTimer);
    demoEnrollTimer = null;
  }
}

function stopDemoTestTimer(): void {
  if (demoTestTimer) {
    clearInterval(demoTestTimer);
    demoTestTimer = null;
  }
}

function stopDemoDownloadTimer(): void {
  if (demoDownloadTimer) {
    clearInterval(demoDownloadTimer);
    demoDownloadTimer = null;
  }
}


const noop = async () => {};

/** Tauri event subscription that is safe to call anywhere; returns an unsubscribe. */
export function onNativeEvent<T>(name: string, cb: (payload: T) => void): () => void {
  if (!inTauri()) return () => {};
  let off: (() => void) | null = null;
  let dead = false;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<T>(name, (e) => cb(e.payload)).then((un) => {
        if (dead) un();
        else off = un;
      }),
    )
    .catch(() => {});
  return () => {
    dead = true;
    off?.();
  };
}

/** `local_direct_bootstrap` result (see `apps/desktop/src-tauri/src/commands.rs`). */
export interface LocalDirectBootstrap {
  hostId: string;
  port: number;
  token: string;
}

export const native = {
  available: inTauri,

  // Config file -----------------------------------------------------------
  configLoad: async (): Promise<ConfigFileInfo | null> => (inTauri() ? invoke<ConfigFileInfo>("config_load") : null),
  configSet: (changes: Record<string, unknown>): Promise<ConfigFileInfo> => invoke<ConfigFileInfo>("config_set", { changes }),
  configReveal: (): Promise<void> => (inTauri() ? invoke("config_reveal") : noop()),
  /** Opens config.json in the default editor; older builds without config_open show it in its folder. */
  configOpen: async (): Promise<"opened" | "revealed"> => {
    if (!inTauri()) return "revealed";
    try {
      await invoke("config_open");
      return "opened";
    } catch {
      await invoke("config_reveal");
      return "revealed";
    }
  },

  // Embedded browser (lib/bridge.ts) ---------------------------------------------
  browserSupported: (): boolean => inTauri(),
  browserOpen: (id: string, url: string, rect: Rect): Promise<void> => (inTauri() ? bridge.browserOpen(id, url, rect) : noop()),
  browserSetBounds: (id: string, rect: Rect): Promise<void> => bridge.browserSetBounds(id, rect),
  browserNavigate: (id: string, op: bridge.BrowserNavOp): Promise<void> => (inTauri() ? bridge.browserNavigate(id, op) : noop()),
  browserSetVisible: (id: string, visible: boolean): Promise<void> => bridge.browserSetVisible(id, visible),
  browserClose: (id: string): Promise<void> => bridge.browserClose(id),
  browserSnapshot: (id: string): Promise<string | null> => bridge.browserSnapshot(id),
  browserCaptureScreenshot: (id: string): Promise<string | null> =>
    inTauri() ? bridge.browserCaptureScreenshot(id) : Promise.resolve(null),
  browserEval: <T = unknown>(id: string, js: string): Promise<T> =>
    inTauri() ? bridge.browserEval<T>(id, js) : Promise.resolve(null as T),
  browserGrabSetMode: (id: string, mode: "off" | "grab" | "annotate"): Promise<void> =>
    inTauri() ? bridge.browserGrabSetMode(id, mode) : noop(),
  browserPinsSync: (id: string, pins: bridge.BrowserGuestPin[]): Promise<void> =>
    inTauri() ? bridge.browserPinsSync(id, pins) : noop(),
  browserSetZoom: (id: string, factor: number): Promise<void> =>
    inTauri() ? bridge.browserSetZoom(id, factor) : noop(),
  browserFind: (
    id: string,
    query: string,
    opts?: bridge.BrowserFindOptions,
  ): Promise<bridge.BrowserFindResult> =>
    inTauri()
      ? bridge.browserFind(id, query, opts)
      : Promise.resolve({ activeMatchOrdinal: 0, matches: 0 }),
  browserSetColorScheme: (id: string, scheme: "match" | "light" | "dark"): Promise<void> =>
    inTauri() ? bridge.browserSetColorScheme(id, scheme) : noop(),
  browserOpenDevtools: (id: string): Promise<void> =>
    inTauri() ? bridge.browserOpenDevtools(id) : noop(),
  hrpCliStatus: (): Promise<bridge.HrpCliStatus | null> =>
    inTauri() ? bridge.hrpCliStatus() : Promise.resolve(null),
  hrpSkillAction: (
    action: "install" | "sync" | "uninstall",
    harness?: string,
  ): Promise<bridge.HrpCliStatus | null> =>
    inTauri() ? bridge.hrpSkillAction(action, harness) : Promise.resolve(null),
  browserDisplayRefreshRate: (): Promise<number> =>
    inTauri() ? bridge.browserDisplayRefreshRate() : Promise.resolve(60),
  onBrowserGuestEvent: (cb: (ev: bridge.BrowserGuestEvent) => void): (() => void) =>
    inTauri() ? bridge.onBrowserGuestEvent(cb) : () => {},
  onBrowserEvent: (cb: (e: BrowserEvent) => void): (() => void) => bridge.onBrowserEvent(cb),
  browserClearData: (): Promise<number> => bridge.browserClearData(),
  browserStoreKind: (): Promise<"persistent" | "session" | null> => bridge.browserStoreKind(),
  browserAiState: (): Promise<bridge.BrowserAiBridgeState | null> => bridge.browserAiState(),
  browserSyncSpaces: (spaces: bridge.BrowserAiBridgeSpace[], activeSpaceId: string | null): Promise<void> =>
    bridge.browserSyncSpaces(spaces, activeSpaceId),
  browserAiControl: (
    spaceId: string,
    action: "takeover" | "resume" | "handoff" | "close_space",
    reason?: string,
  ): Promise<void> => bridge.browserAiControl(spaceId, action, reason),
  onBrowserAiState: (cb: (s: bridge.BrowserAiBridgeState) => void): (() => void) => bridge.onBrowserAiState(cb),
  onBrowserAiCommand: (cb: (cmd: bridge.BrowserAiCommand) => void): (() => void) => bridge.onBrowserAiCommand(cb),

  // Cookie import (lib/bridge.ts) ------------------------------------------------
  cookieImportSupported: (): boolean => inTauri() && !(typeof __POCKET_TRIAL_ISOLATED__ !== "undefined" && __POCKET_TRIAL_ISOLATED__),
  listCookieSources: (): Promise<CookieSource[]> => bridge.listCookieSources(),
  listCookieDomains: (sourceId: string): Promise<Array<{ domain: string; count: number }>> =>
    inTauri() ? bridge.listCookieDomains(sourceId) : Promise.resolve([]),
  importCookies: (req: bridge.CookieImportRequest): Promise<CookieImportResult> => {
    if (!inTauri()) return Promise.reject(new Error("导入 Cookie 需要 Atmamis 桌面版"));
    return bridge.importCookies(req);
  },
  injectCookiesToLocalCdpSpace: (req: bridge.CdpCookieInjectRequest): Promise<CookieImportResult> => {
    if (!inTauri()) return Promise.reject(new Error("导入 Cookie 需要 Atmamis 桌面版"));
    return bridge.injectCookiesToLocalCdpSpace(req);
  },
  cookieSourceFingerprint: (preferred?: string): Promise<bridge.CookieSourceFingerprint | null> =>
    inTauri() ? bridge.cookieSourceFingerprint(preferred) : Promise.resolve(null),
  cookieAutoSync: (req: bridge.CookieAutoSyncRequest): Promise<bridge.CookieAutoSyncResponse> =>
    inTauri()
      ? bridge.cookieAutoSync(req)
      : Promise.resolve({ status: "disabled", reason: "仅桌面端支持自动同步本机浏览器登录态" }),

  // Xiaoyang wake hotkey & live call HUD (lib/bridge.ts; settings live in config.json) -
  voiceSupported: (): boolean => inTauri(),
  getVoiceRuntime: (): Promise<VoiceRuntime | null> => bridge.getVoiceRuntime(),
  onVoiceRuntimeState: (cb: (s: VoiceRuntime) => void): (() => void) => bridge.onVoiceRuntimeState(cb),
  onVoiceError: (cb: (e: { message: string }) => void): (() => void) => bridge.onVoiceError(cb),
  onVoiceCallCommand: (cb: (cmd: VoiceCallCommand) => void): (() => void) => bridge.onVoiceCallCommand(cb),
  onVoiceCallMic: (cb: (ev: VoiceCallMicEvent) => void): (() => void) => bridge.onVoiceCallMic(cb),
  checkHotkey: (hotkey: string): Promise<HotkeyCheck | null> => (inTauri() ? bridge.checkHotkey(hotkey).catch(() => null) : Promise.resolve(null)),
  voiceSetRecordingHotkey: async (recording: boolean): Promise<void> => {
    if (inTauri()) await invoke<void>("voice_set_recording_hotkey", { recording }).catch(() => {});
  },
  voiceReload: (): Promise<boolean> => bridge.voiceReload(),
  voiceCallMicStart: (): Promise<void> => bridge.voiceCallMicStart(),
  voiceCallMicStop: (): Promise<void> => bridge.voiceCallMicStop(),
  voiceCallMicSetMuted: (muted: boolean): Promise<void> => bridge.voiceCallMicSetMuted(muted),
  voiceCallDspOpen: async (): Promise<VoiceCallDspInfo> =>
    inTauri()
      ? invoke<VoiceCallDspInfo>("voice_call_dsp_open").catch(() => ({ active: false, badge: null }))
      : { active: false, badge: null },
  voiceCallDspProcess: async (pcmBase64: string): Promise<VoiceCallDspChunk> =>
    inTauri()
      ? invoke<VoiceCallDspChunk>("voice_call_dsp_process", { pcmBase64 })
      : { pcmBase64, level: 0 },
  voiceCallDspClose: async (): Promise<void> =>
    inTauri() ? invoke<void>("voice_call_dsp_close").catch(() => {}) : noop(),
  voiceHudSync: (state: VoiceHudSyncState): Promise<void> => bridge.voiceHudSync(state),
  voiceHudHide: (): Promise<void> => bridge.voiceHudHide(),
  windowStartDragging: async (): Promise<void> =>
    inTauri() ? invoke<void>("window_start_dragging").catch(() => {}) : noop(),
  windowToggleMaximize: async (): Promise<void> =>
    inTauri() ? invoke<void>("window_toggle_maximize").catch(() => {}) : noop(),

  // Local SOTA Audio DSP & Voiceprint (src-tauri/src/voice_ai.rs + Demo Mode) ---
  voiceAiState: async (): Promise<VoiceAiState> =>
    inTauri() ? invoke<VoiceAiState>("voice_ai_state") : Promise.resolve(getDemoVoiceAi()),
  voiceAiSetConfig: async (changes: VoiceAiConfigPatch): Promise<VoiceAiState> => {
    if (inTauri()) return invoke<VoiceAiState>("voice_ai_set_config", { changes });
    const cur = getDemoVoiceAi();
    return setDemoVoiceAi({
      ...cur,
      ...(changes.denoise !== undefined ? { denoise: changes.denoise } : {}),
      ...(changes.enhanceVocal !== undefined ? { enhanceVocal: changes.enhanceVocal } : {}),
      ...(changes.filter !== undefined ? { filter: changes.filter } : {}),
      ...(changes.tier !== undefined ? { tier: changes.tier } : {}),
      ...(changes.threshold !== undefined ? { threshold: Math.min(0.8, Math.max(0.15, changes.threshold)) } : {}),
      ...(changes.firstSpeaker !== undefined ? { firstSpeaker: changes.firstSpeaker } : {}),
    });
  },
  voiceAiDownload: async (tier: "base" | "sv" | "tse"): Promise<VoiceAiState> => {
    if (inTauri()) return invoke<VoiceAiState>("voice_ai_download", { tier });
    stopDemoDownloadTimer();
    const cur = getDemoVoiceAi();
    const totalMb = tier === "tse" ? cur.tseSizeMb : tier === "sv" ? cur.svSizeMb : 10;
    const total = totalMb * 1024 * 1024;
    const dlLabel =
      tier === "tse"
        ? `旗舰声纹分离包（约 ${cur.tseSizeMb} MB）`
        : tier === "sv"
          ? `灵巧声纹模型（约 ${cur.svSizeMb} MB）`
          : "基础降噪引擎 (DPDFNet + VAD)";
    setDemoVoiceAi({ ...cur, downloading: true, progress: 0, dlLabel, dlError: null });
    return new Promise<VoiceAiState>((resolve) => {
      let step = 0;
      const steps = 8;
      demoDownloadTimer = setInterval(() => {
        step += 1;
        const prog = Math.min(1, step / steps);
        const done = step >= steps;
        const nextState = setDemoVoiceAi({
          ...getDemoVoiceAi(),
          downloading: !done,
          progress: prog,
          dlLabel: done ? null : dlLabel,
          dlError: null,
          ...(done ? { dpdfReady: true, vadReady: true } : {}),
          ...(done && (tier === "sv" || tier === "tse") ? { svReady: true } : {}),
          ...(done && tier === "tse" ? { tseReady: true } : {}),
        });
        const ev: VoiceAiProgressEvent = {
          downloading: !done,
          progress: prog,
          received: Math.round(total * prog),
          total,
          dlLabel: done ? null : dlLabel,
          dlError: null,
          done,
        };
        demoProgressListeners.forEach((cb) => cb(ev));
        if (done) {
          stopDemoDownloadTimer();
          resolve(nextState);
        }
      }, 90);
    });
  },
  voiceAiCancelDownload: async (): Promise<boolean> => {
    if (inTauri()) return invoke<boolean>("voice_ai_cancel_download");
    stopDemoDownloadTimer();
    const cur = getDemoVoiceAi();
    setDemoVoiceAi({ ...cur, downloading: false, progress: 0, dlLabel: null });
    demoProgressListeners.forEach((cb) =>
      cb({ downloading: false, progress: 0, received: 0, total: 0, dlLabel: null, dlError: null, done: false }),
    );
    return true;
  },
  voiceAiBenchmark: async (): Promise<VoiceAiBenchmarkResult> => {
    if (inTauri()) return invoke<VoiceAiBenchmarkResult>("voice_ai_benchmark");
    await new Promise((r) => setTimeout(r, 240));
    const cur = getDemoVoiceAi();
    const rec: "sv" | "tse" = cur.tseReady ? "tse" : "sv";
    const reason =
      rec === "tse"
        ? "演示环境：实测分离负载 42%（单帧降噪 1.38 ms），可流畅运行旗舰分离模型"
        : "演示环境：实测降噪 1.38 ms/帧（8核），推荐 68 MB 灵巧声纹门控";
    setDemoVoiceAi({ ...cur, recommendedTier: rec, recommendReason: reason });
    return {
      recommendedTier: rec,
      reason,
      dpdfUs: 1380,
      tseRtf: 0.42,
      cores: 8,
      ramMb: 16384,
      ortReady: true,
    };
  },
  voiceAiStartEnroll: async (): Promise<void> => {
    if (inTauri()) return invoke<void>("voice_ai_start_enroll");
    stopDemoEnrollTimer();
    stopDemoTestTimer();
    demoEnrollSecs = 0;
    demoEnrollTimer = setInterval(() => {
      demoEnrollSecs = Math.min(20, demoEnrollSecs + 0.25);
      const level = 0.28 + Math.abs(Math.sin(demoEnrollSecs * 3.1)) * 0.52;
      demoEnrollListeners.forEach((cb) =>
        cb({ level, seconds: Number(demoEnrollSecs.toFixed(2)), full: demoEnrollSecs >= 18 }),
      );
    }, 200);
  },
  voiceAiFinishEnroll: async (): Promise<VoiceAiEnrollResult> => {
    if (inTauri()) return invoke<VoiceAiEnrollResult>("voice_ai_finish_enroll");
    stopDemoEnrollTimer();
    const secs = Math.max(6.2, demoEnrollSecs);
    const next = setDemoVoiceAi({
      ...getDemoVoiceAi(),
      enrolled: true,
      filter: true,
      enrollSeconds: Number(secs.toFixed(1)),
      prototypesCount: 4,
      consistency: 0.91,
      snrDb: 24.6,
      hasSample: true,
    });
    return {
      seconds: next.enrollSeconds,
      consistency: 0.91,
      lowest: 0.84,
      snrDb: 24.6,
      prototypesCount: 4,
      hasSample: true,
      state: next,
    };
  },
  voiceAiCancelEnroll: async (): Promise<boolean> => {
    if (inTauri()) return invoke<boolean>("voice_ai_cancel_enroll");
    stopDemoEnrollTimer();
    demoEnrollSecs = 0;
    return true;
  },
  voiceAiClearVoiceprint: async (): Promise<VoiceAiState> => {
    if (inTauri()) return invoke<VoiceAiState>("voice_ai_clear_voiceprint");
    stopDemoEnrollTimer();
    stopDemoTestTimer();
    return setDemoVoiceAi({
      ...getDemoVoiceAi(),
      enrolled: false,
      filter: false,
      enrollSeconds: 0,
      prototypesCount: 0,
      consistency: 0,
      snrDb: null,
      hasSample: false,
    });
  },
  voiceAiExportVoiceprint: async (): Promise<{ voiceprint: Record<string, unknown>; sampleBase64?: string } | null> => {
    if (inTauri()) {
      return invoke<{ voiceprint: Record<string, unknown>; sampleBase64?: string } | null>("voice_ai_export_voiceprint");
    }
    const cur = getDemoVoiceAi();
    if (!cur.enrolled) return null;
    return {
      voiceprint: {
        embedding: Array.from({ length: 192 }, () => 0.07),
        prototypes: [Array.from({ length: 192 }, () => 0.07)],
        modelVersion: "eres2netv2-voxlock-v2",
        seconds: cur.enrollSeconds || 5,
        consistency: cur.consistency || 0.9,
      },
    };
  },
  voiceAiImportVoiceprint: async (payload: { voiceprint: Record<string, unknown>; sampleBase64?: string }): Promise<VoiceAiState> => {
    if (inTauri()) {
      return invoke<VoiceAiState>("voice_ai_import_voiceprint", { payload });
    }
    return setDemoVoiceAi({
      ...getDemoVoiceAi(),
      enrolled: true,
      filter: true,
      enrollSeconds: Number((payload.voiceprint?.seconds as number) || 5),
      prototypesCount: Array.isArray(payload.voiceprint?.prototypes) ? payload.voiceprint.prototypes.length : 1,
      consistency: Number((payload.voiceprint?.consistency as number) || 0.9),
      hasSample: Boolean(payload.sampleBase64),
    });
  },
  voiceAiEnrollFromPcm: async (pcmBase64: string): Promise<VoiceAiEnrollResult> => {
    if (inTauri()) {
      return invoke<VoiceAiEnrollResult>("voice_ai_enroll_from_pcm", { pcmBase64 });
    }
    if (!pcmBase64) throw new Error("音频文件为空");
    const next = setDemoVoiceAi({
      ...getDemoVoiceAi(),
      enrolled: true,
      filter: true,
      svReady: true,
      vadReady: true,
      enrollSeconds: 6.4,
      prototypesCount: 4,
      consistency: 0.92,
      snrDb: 26.1,
      hasSample: true,
    });
    return {
      seconds: 6.4,
      consistency: 0.92,
      lowest: 0.86,
      snrDb: 26.1,
      prototypesCount: 4,
      hasSample: true,
      state: next,
    };
  },
  voiceAiStartTest: async (threshold?: number): Promise<void> => {
    if (inTauri()) return invoke<void>("voice_ai_start_test", { threshold: threshold ?? null });
    stopDemoEnrollTimer();
    stopDemoTestTimer();
    const thr = threshold ?? getDemoVoiceAi().threshold;
    let tick = 0;
    demoTestTimer = setInterval(() => {
      tick += 1;
      const level = 0.25 + Math.abs(Math.sin(tick * 0.9)) * 0.55;
      const ev: VoiceAiTestEvent =
        tick >= 2
          ? {
              level,
              speaking: true,
              score: 0.92,
              rawScore: 0.89,
              protoScore: 0.94,
              pass: 0.92 >= thr,
              inferMs: 18,
            }
          : { level, speaking: true };
      demoTestListeners.forEach((cb) => cb(ev));
    }, 200);
  },
  voiceAiStopTest: async (): Promise<boolean> => {
    if (inTauri()) return invoke<boolean>("voice_ai_stop_test");
    stopDemoTestTimer();
    return true;
  },
  voiceAiPreviewProcess: async (pcmBase64: string): Promise<VoiceAiPreviewResult> => {
    if (inTauri()) return invoke<VoiceAiPreviewResult>("voice_ai_preview_process", { pcmBase64 });
    // Real lightweight PCM16 DSP fallback for Web/H5/Demo preview (HPF + noise gate + vocal presence + soft limit).
    const t0 = performance.now();
    const bin = atob(pcmBase64);
    const len = bin.length - (bin.length % 2);
    const samples = len / 2;
    const raw = new Int16Array(samples);
    for (let i = 0; i < samples; i++) {
      const lo = bin.charCodeAt(i * 2);
      const hi = bin.charCodeAt(i * 2 + 1);
      const v = (hi << 8) | lo;
      raw[i] = v >= 0x8000 ? v - 0x10000 : v;
    }
    const cfg = getDemoVoiceAi();
    const out = new Int16Array(samples);
    let inSq = 0;
    let outSq = 0;
    let prevIn = 0;
    let prevOut = 0;
    let prevPres = 0;
    let env = 0;
    let suppressed = 0;
    for (let i = 0; i < samples; i++) {
      const x = raw[i]! / 32768;
      inSq += x * x;
      let y = x;
      if (cfg.denoise) {
        // Simple 1st-order ~90Hz HPF + soft noise floor gate
        y = 0.965 * (prevOut + x - prevIn);
        prevIn = x;
        prevOut = y;
        env = 0.96 * env + 0.04 * Math.abs(y);
        if (env < 0.014) {
          const g = Math.max(0.08, env / 0.014);
          y *= g;
          if (g < 0.35) suppressed += 1;
        }
      }
      if (cfg.enhanceVocal) {
        // Gentle presence emphasis + soft tanh limiter
        const hi = y - prevPres * 0.72;
        prevPres = y;
        y = Math.tanh((y + hi * 0.32) * 1.25);
      } else if (cfg.denoise) {
        y = Math.tanh(y * 1.05);
      }
      outSq += y * y;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(y * 32767)));
    }
    const u8 = new Uint8Array(out.buffer);
    let outBin = "";
    const CHUNK = 8192;
    for (let i = 0; i < u8.length; i += CHUNK) {
      outBin += String.fromCharCode(...u8.subarray(i, i + CHUNK));
    }
    const n = Math.max(1, samples);
    const inDb = Math.round(20 * Math.log10(Math.max(1e-6, Math.sqrt(inSq / n))) * 10) / 10;
    const outDb = Math.round(20 * Math.log10(Math.max(1e-6, Math.sqrt(outSq / n))) * 10) / 10;
    return {
      pcmBase64: btoa(outBin),
      sampleRate: 16000,
      durationMs: Math.round((samples / 16000) * 1000),
      processMs: Math.round((performance.now() - t0) * 10) / 10,
      inRmsDb: inDb,
      outRmsDb: outDb,
      suppressedRatio: Math.round((suppressed / n) * 1000) / 1000,
      usedDpdf: cfg.denoise && cfg.ortReady === true && cfg.dpdfReady,
      usedTse: cfg.tier === "tse" && cfg.filter && cfg.tseReady,
      svActive: cfg.enrolled && cfg.filter && cfg.svReady,
    };
  },
  voiceAiPreviewLiveOpen: async (): Promise<VoiceAiPreviewLiveInfo> => {
    if (inTauri()) {
      return invoke<VoiceAiPreviewLiveInfo>("voice_ai_preview_live_open");
    }
    const cfg = getDemoVoiceAi();
    const usedDpdf = cfg.denoise && Boolean(cfg.ortReady && cfg.dpdfReady);
    const usedTse = cfg.tier === "tse" && cfg.filter && cfg.tseReady;
    const svActive = cfg.enrolled && cfg.filter && cfg.svReady;
    const parts: string[] = [];
    if (usedDpdf) parts.push("DPDFNet 神经降噪");
    else if (cfg.denoise) parts.push("浏览器基础降噪");
    if (usedTse) parts.push("VoxLock 声纹分离");
    else if (svActive) parts.push("ERes2NetV2 声纹门控");
    if (cfg.enhanceVocal) parts.push("人声增强");
    return {
      active: false,
      usedDpdf,
      usedTse,
      svActive,
      engineLabel: parts.length ? parts.join(" + ") : "直通（增强已全部关闭）",
    };
  },
  voiceAiPreviewLiveProcess: async (pcmBase64: string): Promise<VoiceAiPreviewLiveChunk> => {
    if (inTauri()) {
      return invoke<VoiceAiPreviewLiveChunk>("voice_ai_preview_live_process", { pcmBase64 });
    }
    return { pcmBase64, level: 0, suppressed: false };
  },
  voiceAiPreviewLiveClose: async (): Promise<void> => {
    if (inTauri()) {
      await invoke<void>("voice_ai_preview_live_close").catch(() => {});
    }
  },
  onVoiceAiProgress: (cb: (e: VoiceAiProgressEvent) => void): (() => void) => {
    if (inTauri()) return onNativeEvent<VoiceAiProgressEvent>("voice-ai://progress", cb);
    demoProgressListeners.add(cb);
    return () => demoProgressListeners.delete(cb);
  },
  onVoiceAiEnroll: (cb: (e: VoiceAiEnrollEvent) => void): (() => void) => {
    if (inTauri()) return onNativeEvent<VoiceAiEnrollEvent>("voice-ai://enroll", cb);
    demoEnrollListeners.add(cb);
    return () => demoEnrollListeners.delete(cb);
  },
  onVoiceAiTest: (cb: (e: VoiceAiTestEvent) => void): (() => void) => {
    if (inTauri()) return onNativeEvent<VoiceAiTestEvent>("voice-ai://test", cb);
    demoTestListeners.add(cb);
    return () => demoTestListeners.delete(cb);
  },

  // Permissions ------------------------------------------------------------
  getPermissions: async (): Promise<Permissions | null> => (inTauri() ? invoke<Permissions>("permissions_status").catch(() => null) : null),
  onPermissionsChanged: (cb: (p: Permissions) => void): (() => void) =>
    inTauri() ? onNativeEvent<Permissions>("app://permissions", cb) : () => {},
  requestPermission: (kind: PermissionKind): Promise<Permissions> => invoke<Permissions>("permission_request", { kind }),
  openPermissionSettings: (kind: PermissionKind, register = false): Promise<void> =>
    inTauri() ? invoke("permission_open_settings", { kind, register }) : noop(),
  resetMacPermission: async (kind: PermissionKind): Promise<Permissions> => {
    if (inTauri()) return invoke<Permissions>("reset_mac_permission", { kind });
    const platform = bridge.detectPlatform();
    const mac = platform === "macos";
    return {
      platform: platform === "windows" ? "windows" : platform === "linux" ? "linux" : "macos",
      microphone: kind === "microphone" ? "notDetermined" : "granted",
      accessibility: mac ? (kind === "accessibility" ? "notDetermined" : "denied") : "notApplicable",
      inputMonitoring: mac ? (kind === "inputMonitoring" ? "notDetermined" : "denied") : "notApplicable",
      screenRecording: mac ? (kind === "screenRecording" ? "notDetermined" : "denied") : "notApplicable",
      fullDiskAccess: mac ? (kind === "fullDiskAccess" ? "notDetermined" : "denied") : "notApplicable",
      appBundlePath: mac ? "/Applications/Herdr Pocket.app" : undefined,
      notes: [],
    };
  },
  relaunchApp: async (): Promise<boolean> => {
    if (inTauri()) {
      await invoke("relaunch_app");
      return true;
    }
    return false;
  },
  startAppBundleDrag: (): Promise<boolean> =>
    inTauri() ? invoke<boolean>("permission_drag_app_bundle").catch(() => false) : Promise.resolve(false),
  revealAppBundle: (): Promise<string | null> =>
    inTauri() ? invoke<string>("permission_reveal_app_bundle").catch(() => null) : Promise.resolve(null),

  // Resources ----------------------------------------------------------------
  getResourceUsage: async (): Promise<ResourceUsage | null> => (inTauri() ? invoke<ResourceUsage>("resource_usage").catch(() => null) : null),
  /** Lightweight zero-disk-I/O battery/low-power/visibility snapshot. */
  getPowerState: async (): Promise<PowerState | null> => (inTauri() ? invoke<PowerState>("get_power_state").catch(() => null) : null),
  /** Bytes freed. */
  clearCaches: (): Promise<number> => (inTauri() ? invoke<number>("clear_caches") : Promise.resolve(0)),

  // Logs -------------------------------------------------------------------
  writeLog: (level: string, kind: string, msg: string, data?: Record<string, unknown>): Promise<void> =>
    inTauri() ? invoke<void>("log_write", { level, kind, msg, data: data ?? null }) : noop(),
  logInfo: async (): Promise<LogFolderInfo | null> => (inTauri() ? invoke<LogFolderInfo | null>("log_info").catch(() => null) : null),
  openLogFolder: (): Promise<void> => (inTauri() ? invoke("log_open_folder") : noop()),
  /** Path of the written diagnostics file. */
  exportDiagnostics: (context?: Record<string, unknown>): Promise<string> => invoke<string>("log_export_diagnostics", { context: context ?? null }),
  /** Lines sent. */
  uploadLogsNow: (): Promise<number> => (inTauri() ? invoke<number>("log_upload_now") : Promise.resolve(0)),

  // Local terminal direct `hc connect` bridge --------------------------------
  takePendingOpenUrls: async (): Promise<string[]> =>
    inTauri() ? invoke<string[]>("take_pending_open_urls").catch(() => []) : [],
  localHostDeviceId: async (): Promise<string | null> =>
    inTauri() ? invoke<string | null>("local_host_device_id").catch(() => null) : null,
  /**
   * This computer's hostd loopback bootstrap (`hostd-direct.json`, 0600): lets the desktop open a
   * `127.0.0.1` direct link with zero dependency on the public relay. `null` on Web/H5 or when absent.
   * The token is a secret: never log it.
   */
  localDirectBootstrap: async (): Promise<LocalDirectBootstrap | null> =>
    inTauri() ? invoke<LocalDirectBootstrap | null>("local_direct_bootstrap").catch(() => null) : null,
  localTermCreateShell: (params: {
    cwd?: string;
    cols: number;
    rows: number;
    display?: Record<string, unknown>;
    spaceName?: string;
    spaceId?: string;
    tabId?: string;
    argv?: string[];
  }): Promise<LocalCreateShellResult> =>
    inTauri()
      ? invoke<LocalCreateShellResult>("local_term_create_shell", {
          cwd: params.cwd ?? null,
          cols: params.cols,
          rows: params.rows,
          display: params.display ?? null,
          spaceName: params.spaceName ?? null,
          spaceId: params.spaceId ?? null,
          tabId: params.tabId ?? null,
          argv: params.argv ?? null,
        })
      : Promise.reject(new Error("仅桌面端支持本地直连")),
  localTermSetWarmHint: (params: { cwd?: string; cols: number; rows: number }): Promise<void> =>
    inTauri()
      ? invoke<void>("local_term_set_warm_hint", {
          cwd: params.cwd ?? null,
          cols: params.cols,
          rows: params.rows,
        }).catch(() => undefined)
      : noop(),
  localTermAttach: async (params: {
    id: string;
    terminal: string;
    cols: number;
    rows: number;
    history: number;
    focused?: boolean;
    display?: Record<string, unknown>;
    onData?: (bytes: Uint8Array) => void;
  }): Promise<LocalTermAttachResult> => {
    if (!inTauri()) throw new Error("仅桌面端支持本地直连");
    const mod = await import("@tauri-apps/api/core");
    const cb = params.onData;
    const ch = new mod.Channel<ArrayBuffer>((raw) => {
      if (!cb) return;
      if (raw instanceof ArrayBuffer) {
        cb(new Uint8Array(raw));
      } else if (ArrayBuffer.isView(raw)) {
        const v = raw as ArrayBufferView;
        cb(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      } else if (Array.isArray(raw)) {
        cb(Uint8Array.from(raw));
      }
    });
    return mod.invoke<LocalTermAttachResult>("local_term_attach", {
      id: params.id,
      terminal: params.terminal,
      cols: params.cols,
      rows: params.rows,
      history: params.history,
      focused: params.focused ?? null,
      display: params.display ?? null,
      onData: ch,
    });
  },
  localTermInput: (id: string, data: string): Promise<void> =>
    inTauri() ? invoke<void>("local_term_input", { id, data }) : Promise.resolve(),
  localTermAutoInput: (id: string, data: string): Promise<void> =>
    inTauri() ? invoke<void>("local_term_auto_input", { id, data }) : Promise.resolve(),
  localTermFocus: (id: string, focused: boolean): Promise<void> =>
    inTauri() ? invoke<void>("local_term_focus", { id, focused }).catch(() => {}) : Promise.resolve(),
  localTermResize: (id: string, cols: number, rows: number, display?: Record<string, unknown>): Promise<void> =>
    inTauri() ? invoke<void>("local_term_resize", { id, cols, rows, display: display ?? null }) : Promise.resolve(),
  localTermDetach: (id: string): Promise<void> =>
    inTauri() ? invoke<void>("local_term_detach", { id }).catch(() => {}) : Promise.resolve(),
  localTermKill: (terminal: string): Promise<void> =>
    inTauri() ? invoke<void>("local_term_kill", { terminal }) : Promise.resolve(),
  localTermKeys: (terminal: string, keys: string[]): Promise<void> =>
    inTauri() ? invoke<void>("local_term_keys", { terminal, keys }) : Promise.resolve(),
  localTermInterrupt: (terminal: string): Promise<string> =>
    inTauri() ? invoke<string>("local_term_interrupt", { terminal }) : Promise.resolve(""),
  localTermSanitizeShellTermios: (
    terminal: string,
    manualReset = false,
  ): Promise<Record<string, unknown> | null> =>
    inTauri()
      ? invoke<Record<string, unknown>>("local_term_sanitize_shell_termios", {
          terminal,
          manualReset,
        }).catch(() => null)
      : Promise.resolve(null),
  localHerdrDocGet: async (): Promise<{ value: HerdrDoc | null; version: number } | null> =>
    inTauri() ? invoke<{ value: HerdrDoc | null; version: number }>("local_herdr_doc_get").catch(() => null) : null,
  localHerdrDocSet: async (
    value: HerdrDoc,
    version: number,
  ): Promise<{ ok: boolean; conflict?: boolean; value?: HerdrDoc | null; version: number }> => {
    if (!inTauri()) throw new Error("仅桌面端支持本地文档写入");
    return invoke<{ ok: boolean; conflict?: boolean; value?: HerdrDoc | null; version: number }>(
      "local_herdr_doc_set",
      { value, version },
    );
  },
  localTermReadImage: async (path: string): Promise<ArrayBuffer | null> =>
    inTauri() ? invoke<ArrayBuffer>("local_term_read_image", { path }).catch(() => null) : null,
  localTermStatImage: async (path: string, deleteAfter?: boolean): Promise<LocalImageStat | null> =>
    inTauri()
      ? invoke<LocalImageStat>("local_term_stat_image", { path, deleteAfter: deleteAfter ?? null }).catch(() => null)
      : null,
  localAgentModels: async (params: {
    harness: string;
    currentModel?: string;
    sessionKey?: string;
  }): Promise<AgentModelsResult | null> =>
    inTauri()
      ? invoke<AgentModelsResult>("local_agent_models", {
          harness: params.harness,
          currentModel: params.currentModel ?? null,
          sessionKey: params.sessionKey ?? null,
        }).catch(() => null)
      : null,
  localAgentBtw: (req: LocalBtwRequest): Promise<LocalBtwResult> =>
    inTauri()
      ? invoke<LocalBtwResult>("local_agent_btw", { req })
      : Promise.reject(new Error("仅桌面端支持本地旁路提问")),

  // System terminal fonts ----------------------------------------------------
  terminalListFonts: async (): Promise<FontCatalog | null> =>
    inTauri() ? invoke<FontCatalog>("terminal_list_fonts").catch(() => null) : null,
  terminalFontFaces: async (family: string): Promise<FontFaceMeta[]> =>
    inTauri() ? invoke<FontFaceMeta[]>("terminal_font_faces", { family }).catch(() => []) : [],
  terminalFontBytes: async (id: number): Promise<ArrayBuffer | null> =>
    inTauri() ? invoke<ArrayBuffer>("terminal_font_bytes", { id }).catch(() => null) : null,

  // Native folder/file dialog & local files ----------------------------------
  pickFolder: async (initialDir?: string): Promise<string | null> =>
    inTauri() ? invoke<string | null>("pick_folder", { initialDir: initialDir?.trim() || null }) : null,
  pickFile: async (initialDir?: string): Promise<string | null> =>
    inTauri() ? invoke<string | null>("pick_file", { initialDir: initialDir?.trim() || null }) : null,
  pickFiles: async (initialDir?: string, maxFiles?: number): Promise<DraggedOsItemNative[]> =>
    inTauri()
      ? invoke<DraggedOsItemNative[]>("pick_files", {
          initialDir: initialDir?.trim() || null,
          maxFiles: maxFiles ?? null,
        })
      : [],
  stageLocalAttachment: async (params: {
    name: string;
    mime?: string;
    bytes: Uint8Array | ArrayBuffer;
  }): Promise<DraggedOsItemNative> => {
    if (!inTauri()) throw new Error("仅桌面端支持本地附件直存");
    const mod = await import("@tauri-apps/api/core");
    const raw = params.bytes instanceof Uint8Array ? params.bytes : new Uint8Array(params.bytes);
    const headers: Record<string, string> = {
      "x-file-name": encodeURIComponent(params.name || "attachment"),
    };
    if (params.mime?.trim()) {
      headers["x-file-mime"] = params.mime.trim();
    }
    try {
      return await mod.invoke<DraggedOsItemNative>("stage_local_attachment", raw, { headers });
    } catch (err) {
      throw new Error(typeof err === "string" ? err : (err as Error)?.message || String(err));
    }
  },
  localListFiles: async (params: {
    cwd: string;
    path?: string;
    hidden?: boolean;
    all?: boolean;
    limit?: number;
  }): Promise<RpcResult<"files.list"> | null> => {
    if (!inTauri()) return null;
    try {
      return await invoke<RpcResult<"files.list">>("local_list_files", {
        cwd: params.cwd,
        path: params.path ?? null,
        hidden: params.hidden ?? null,
        all: params.all ?? null,
        limit: params.limit ?? null,
      });
    } catch (err) {
      const raw = typeof err === "string" ? err : (err as Error)?.message || String(err);
      const codedPrefixes: Array<[string, string]> = [
        ["FORBIDDEN:", "forbidden"],
        ["NOT_FOUND:", "not_found"],
        ["BAD_REQUEST:", "bad_request"],
      ];
      for (const [prefix, code] of codedPrefixes) {
        if (raw.startsWith(prefix)) {
          const coded = new Error(raw.slice(prefix.length).trim() || raw) as Error & { code?: string };
          coded.code = code;
          throw coded;
        }
      }
      if (/command\s+local_list_files\s+not\s+found|unknown\s+command/i.test(raw)) {
        const unsupported = new Error(raw) as Error & { code?: string };
        unsupported.code = "unsupported";
        throw unsupported;
      }
      throw new Error(raw);
    }
  },
  localReadFile: async (params: {
    cwd?: string;
    path: string;
    maxBytes?: number;
    offset?: number;
    encoding?: string;
  }): Promise<RpcResult<"files.read"> | null> =>
    inTauri()
      ? invoke<RpcResult<"files.read">>("local_read_file", {
          cwd: params.cwd?.trim() || null,
          path: params.path,
          maxBytes: params.maxBytes ?? null,
          offset: params.offset ?? null,
          encoding: params.encoding?.trim() || null,
        })
      : null,
  localWriteFile: async (params: {
    cwd?: string;
    path: string;
    content: string;
    encoding?: string;
    expectedMtime?: number;
    force?: boolean;
  }): Promise<(RpcResult<"files.write"> & { resolvedPath?: string }) | null> => {
    if (!inTauri()) return null;
    try {
      return await invoke<RpcResult<"files.write"> & { resolvedPath?: string }>("local_write_file", {
        cwd: params.cwd?.trim() || null,
        path: params.path,
        content: params.content,
        encoding: params.encoding?.trim() || null,
        expectedMtime:
          typeof params.expectedMtime === "number" && Number.isFinite(params.expectedMtime)
            ? Math.trunc(params.expectedMtime)
            : null,
        force: Boolean(params.force),
      });
    } catch (err) {
      const raw = typeof err === "string" ? err : (err as Error)?.message || String(err);
      if (raw.startsWith("CONFLICT:")) {
        const conflictErr = new Error(raw.slice("CONFLICT:".length).trim() || "文件已被外部修改") as Error & {
          code?: string;
        };
        conflictErr.code = "conflict";
        throw conflictErr;
      }
      throw new Error(raw);
    }
  },
  localSearchFiles: async (params: {
    root: string;
    query: string;
    limit?: number;
    includeHidden?: boolean;
  }): Promise<RpcResult<"files.search"> | null> =>
    inTauri()
      ? invoke<RpcResult<"files.search">>("local_search_files", {
          root: params.root,
          query: params.query,
          limit: params.limit ?? null,
          includeHidden: params.includeHidden ?? null,
        })
      : null,
  localSearchContent: async (params: {
    root: string;
    query: string;
    limit?: number;
    caseSensitive?: boolean;
    includeHidden?: boolean;
  }): Promise<RpcResult<"files.search"> | null> =>
    inTauri()
      ? invoke<RpcResult<"files.search">>("local_search_content", {
          root: params.root,
          query: params.query,
          limit: params.limit ?? null,
          caseSensitive: params.caseSensitive ?? null,
          includeHidden: params.includeHidden ?? null,
        })
      : null,
  localRevealInFolder: (params: { path: string; cwd?: string }): Promise<void> =>
    inTauri()
      ? invoke<void>("local_reveal_in_folder", {
          cwd: params.cwd?.trim() || null,
          path: params.path,
        })
      : Promise.reject(new Error("仅桌面端支持本地文件操作")),
  localOpenFile: (params: { path: string; cwd?: string }): Promise<void> =>
    inTauri()
      ? invoke<void>("local_open_file", {
          cwd: params.cwd?.trim() || null,
          path: params.path,
        })
      : Promise.reject(new Error("仅桌面端支持本地文件操作")),
  /** Zero-copy local asset URL backed by Tauri's `pocket-local` custom URI scheme (Range streaming, main webview only). */
  localFileStreamUrl: (path: string, cwd?: string, opts?: { thumbMaxPx?: number }): string | null => {
    const clean = normalizeFileUriPath(path);
    if (!inTauri() || !clean) return null;
    const origin =
      bridge.detectPlatform() === "windows"
        ? "http://pocket-local.localhost"
        : "pocket-local://localhost";
    const qs = new URLSearchParams({ path: clean });
    if (cwd?.trim()) qs.set("cwd", cwd.trim());
    if (typeof opts?.thumbMaxPx === "number" && Number.isFinite(opts.thumbMaxPx) && opts.thumbMaxPx > 0) {
      qs.set("thumb", String(Math.max(64, Math.min(1024, Math.round(opts.thumbMaxPx)))));
    }
    return `${origin}/file?${qs.toString()}`;
  },
  /**
   * Registers a local media file with Tauri's authenticated loopback HTTP/1.1 Range server
   * (`http://127.0.0.1:<port>/m/<token>/<id>/<name>`), enabling native hardware-accelerated
   * AVPlayer/CoreMedia decoding for large or QuickTime-branded `.mp4` / `.mov` recordings.
   */
  registerLocalMediaUrl: async (path: string, cwd?: string): Promise<string | null> => {
    const clean = normalizeFileUriPath(path);
    if (!inTauri() || !clean) return null;
    return invoke<string>("register_local_media_url", {
      cwd: cwd?.trim() || null,
      path: clean,
    }).catch(() => null);
  },
  /**
   * Streams a browser `File` object (e.g. picked or dropped for a remote agent) directly into
   * Tauri's private loopback HTTP Range media server without loading it into base64 memory,
   * returning a hardware-decodable `http://127.0.0.1:<port>/m/...` preview URL.
   */
  stageLocalMediaFile: async (file: File): Promise<string | null> => {
    if (!inTauri() || !file || file.size <= 0) return null;
    try {
      const endpoint = await invoke<string>("local_media_stage_endpoint");
      if (!endpoint) return null;
      const name = file.name?.trim() || "video.mp4";
      const res = await fetch(`${endpoint}?name=${encodeURIComponent(name)}`, {
        method: "POST",
        headers: file.type ? { "content-type": file.type } : undefined,
        body: file,
      });
      if (!res.ok) return null;
      const payload = (await res.json()) as { url?: string };
      return typeof payload?.url === "string" && payload.url.startsWith("http://127.0.0.1:") ? payload.url : null;
    } catch {
      return null;
    }
  },
  localHtmlPreview: async (path: string, cwd?: string) => {
    const clean = normalizeFileUriPath(path);
    if (!inTauri() || !clean) return null;
    const result = await invoke<string | { url: string; size: number }>("register_local_preview_token", {
      cwd: cwd?.trim() || null, path: clean, includeSize: true,
    });
    return typeof result === "string" ? { url: result } : result;
  },
  /** Scoped capability URL for HTML iframes and the built-in browser. */
  registerLocalPreviewUrl: async (path: string, cwd?: string): Promise<string | null> => {
    const clean = normalizeFileUriPath(path);
    if (!inTauri() || !clean) return null;
    return invoke<string>("register_local_preview_token", {
      cwd: cwd?.trim() || null,
      path: clean,
    });
  },
  /** In-memory HTML capability URL (`pocket-local://localhost/cap/mem-<token>/...`) for remote HTML previews without CSP `srcdoc` restrictions. */
  registerMemHtmlPreview: async (fileName: string, html: string): Promise<string | null> => {
    if (!inTauri() || !html) return null;
    return invoke<string>("register_mem_html_preview", {
      fileName: fileName.trim() || "preview.html",
      html,
    });
  },
  /**
   * Registers in-memory HTML content with the Rust `issue_mem_html_preview_url` capability registry
   * (`register_mem_html_preview`) so remote/in-memory HTML runs in process-isolated `<IsolatedHtmlPreviewStage>`.
   */
  issueMemHtmlPreviewUrl: async (html: string, title?: string): Promise<string | null> => {
    if (!inTauri() || !html) return null;
    return invoke<string>("register_mem_html_preview", {
      fileName: title?.trim() || "preview.html",
      html,
    });
  },
  readOsDragPaths: async (): Promise<DraggedOsItemNative[]> =>
    inTauri() ? invoke<DraggedOsItemNative[]>("read_os_drag_paths").catch(() => []) : [],
  readClipboardAttachments: async (includeBase64?: boolean): Promise<ClipboardAttachmentNative[]> =>
    inTauri()
      ? invoke<ClipboardAttachmentNative[]>("read_clipboard_attachments", {
          includeBase64: includeBase64 ?? null,
        }).catch(() => [])
      : [],
  /** Runs the local `hrp`/`herdr-pocket update` CLI directly on `[本机]` to bypass legacy `hostd` busy false positives. */
  upgradeLocalHostd: async (opts?: {
    channel?: "stable" | "beta";
    targetVersion?: string;
  }): Promise<LocalHostdUpgradeResult> =>
    inTauri()
      ? invoke<LocalHostdUpgradeResult>("upgrade_local_hostd", {
          channel: opts?.channel ?? null,
          targetVersion: opts?.targetVersion ?? null,
        })
      : Promise.reject(new Error("仅桌面端支持本机直连升级")),
  workspaceStateLoad: async (): Promise<string | null> =>
    inTauri() ? invoke<string | null>("workspace_state_load").catch(() => null) : null,
  workspaceStateSave: async (raw: string): Promise<void> =>
    inTauri() ? invoke<void>("workspace_state_save", { raw }) : Promise.resolve(),
  queryOsModifiers: async (): Promise<OsModifierState> =>
    inTauri() ? invoke<OsModifierState>("query_os_modifiers").catch(() => UNSUPPORTED_OS_MODIFIERS) : UNSUPPORTED_OS_MODIFIERS,
  openDirectTunnel: async (addrs: string[], port: number, expectedHostId?: string, endpoints?: DirectEndpoint[]): Promise<DirectTunnelInfo | null> =>
    inTauri() ? invoke<DirectTunnelInfo>("open_direct_tunnel", { addrs, port, expectedHostId, ...(endpoints?.length ? { endpoints } : {}) }) : null,
  probePhysicalStun: async (stunUrls: string[]): Promise<UdpProbeInfo | null> =>
    inTauri() ? invoke<UdpProbeInfo>("probe_physical_stun", { stunUrls }).catch(() => null) : null,
  openP2pUdpTunnel: async (req: OpenP2pUdpTunnelRequest): Promise<DirectTunnelInfo | null> =>
    inTauri() ? invoke<DirectTunnelInfo>("open_p2p_udp_tunnel", { req }) : null,
  localPortalCaptureFrame: async (params: {
    windowId: string;
    maxWidth?: number;
    quality?: number;
    showCursor?: boolean;
    fps?: number;
    sinceSeq?: string;
  }): Promise<ArrayBuffer | null> =>
    inTauri()
      ? invoke<ArrayBuffer>("local_portal_capture_frame", {
          windowId: params.windowId,
          maxWidth: params.maxWidth ?? 1600,
          quality: params.quality ?? 68,
          showCursor: params.showCursor ?? true,
          fps: params.fps ?? 30,
          sinceSeq: params.sinceSeq ?? null,
        })
      : null,
  queryTrafficLightMetrics: async (): Promise<TrafficLightMetrics> =>
    inTauri()
      ? invoke<TrafficLightMetrics>("query_traffic_light_metrics").catch(() => UNSUPPORTED_TRAFFIC_LIGHTS)
      : UNSUPPORTED_TRAFFIC_LIGHTS,
  notificationSoundCatalog: async (): Promise<SoundCatalog | null> =>
    inTauri() ? invoke<SoundCatalog>("notification_sound_catalog").catch(() => null) : null,
  notificationPlaySound: async (soundId: string, volume?: number): Promise<boolean> =>
    inTauri()
      ? invoke<boolean>("notification_play_sound", {
          soundId,
          volume: volume ?? null,
        }).catch(() => false)
      : false,
  notificationPermissionStatus: async (): Promise<NotificationStatus | null> =>
    inTauri() ? invoke<NotificationStatus>("notification_permission_status").catch(() => null) : null,
  notificationOpenSettings: async (): Promise<void> =>
    inTauri() ? invoke<void>("notification_open_settings") : Promise.reject(new Error("仅桌面端支持打开系统通知设置")),
  notificationSendNative: async (req: SendNativeNotificationReq): Promise<SendNativeNotificationResult | null> =>
    inTauri()
      ? invoke<SendNativeNotificationResult>("notification_send_native", { req }).catch((e) => ({
          delivered: false,
          permission: "unknown" as const,
          backend: "error",
          detail: e instanceof Error ? e.message : String(e),
        }))
      : null,
  onTrafficLightMetrics: (cb: (metrics: TrafficLightMetrics) => void, onReady?: () => void): (() => void) => {
    if (!inTauri()) return () => {};
    let alive = true;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<TrafficLightMetrics>("app://traffic-lights", (ev) => { if (alive && ev.payload) cb(ev.payload); }))
      .then((fn) => { if (alive) { unlisten = fn; onReady?.(); } else fn(); })
      .catch(() => {});
    return () => { alive = false; unlisten?.(); };
  },

  // Standalone CEF 158 browser engine plugin
  cefSupported: (): boolean => inTauri(),
  cefEngineStatus: (): Promise<bridge.CefRuntimeInstallStatus | null> => bridge.cefEngineStatus(),
  cefEngineStart: (): Promise<bridge.CefRuntimeInstallStatus> => bridge.cefEngineStart(),
  cefEngineStop: (): Promise<bridge.CefRuntimeInstallStatus> => bridge.cefEngineStop(),
  cefEngineInstall: (version?: string): Promise<bridge.CefRuntimeInstallStatus> => bridge.cefEngineInstall(version),
  cefEngineCancelInstall: (): Promise<void> => bridge.cefEngineCancelInstall(),
  cefEngineUninstall: (clearProfile = false): Promise<bridge.CefRuntimeInstallStatus> =>
    bridge.cefEngineUninstall(clearProfile),
  onCefProgress: (cb: (ev: bridge.CefProgressEvent) => void): (() => void) => bridge.onCefProgress(cb),
  cefTabList: (): Promise<bridge.CefTabSummary[]> => bridge.cefTabList(),
  cefTabCreate: (req: bridge.CefCreateTabRequest): Promise<bridge.CefTabSummary> => bridge.cefTabCreate(req),
  cefTabNavigate: (tabId: string, op: bridge.CefNavigateTabRequest): Promise<bridge.CefTabSummary> =>
    bridge.cefTabNavigate(tabId, op),
  cefTabResize: (tabId: string, width: number, height: number, dpr?: number): Promise<bridge.CefTabSummary> =>
    bridge.cefTabResize(tabId, width, height, dpr),
  cefTabInput: (tabId: string, event: Record<string, unknown>): Promise<void> => bridge.cefTabInput(tabId, event),
  cefTabPopout: (tabId: string): Promise<bridge.CefTabSummary> => bridge.cefTabPopout(tabId),
  cefTabClose: (tabId: string): Promise<void> => bridge.cefTabClose(tabId),
  cefTabFramePng: (tabId: string): Promise<string> => bridge.cefTabFramePng(tabId),
  cefTabUi: (tabId: string, claim = false): Promise<bridge.CefTabUiState | null> => bridge.cefTabUi(tabId, claim),
  cefTabUiResolve: (tabId: string, body: bridge.CefResolvePrompt): Promise<void> => bridge.cefTabUiResolve(tabId, body),
  cefTabDevtools: (tabId: string): Promise<void> => bridge.cefTabDevtools(tabId),
  cefTabEval: <T = unknown>(id: string, js: string): Promise<T> =>
    inTauri() ? bridge.cefTabEval<T>(id, js) : Promise.resolve(null as T),
  cefTabSetZoom: (id: string, factor: number): Promise<void> =>
    inTauri() ? bridge.cefTabSetZoom(id, factor) : noop(),
  onCefDialog: (cb: (ev: { tabId: string; prompt: bridge.CefJsDialogPrompt | null }) => void): (() => void) =>
    bridge.onCefDialog(cb),
  onCefDownloads: (cb: (ev: { tabId: string; downloads: bridge.CefDownload[] }) => void): (() => void) =>
    bridge.onCefDownloads(cb),
  cefSurfaceAttach: (tabId: string, shmPath: string, rect: Rect): Promise<boolean> =>
    bridge.cefSurfaceAttach(tabId, shmPath, rect),
  cefSurfaceSetBounds: (tabId: string, rect: Rect): Promise<void> => bridge.cefSurfaceSetBounds(tabId, rect),
  cefSurfaceSetVisible: (tabId: string, visible: boolean): Promise<void> =>
    bridge.cefSurfaceSetVisible(tabId, visible),
  cefSurfaceDetach: (tabId: string): Promise<void> => bridge.cefSurfaceDetach(tabId),
  importCookiesToCef: (req: bridge.CefCookieImportRequest): Promise<CookieImportResult> =>
    inTauri()
      ? bridge.importCookiesToCef(req)
      : Promise.reject(new Error("导入 Cookie 需要 Atmamis 桌面版")),
};
