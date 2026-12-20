import type { Agent } from "@herdr-pocket/protocol";
import type { SelectOption } from "../components/PocketUI";
import {
  isSystemNotificationRecentlyDeduped,
  isTauri,
  pushSystemNotification,
  type SystemNotificationResult,
} from "./bridge";
import { logger } from "./log";
import { native, type SoundCatalog } from "./native";
import { settingsStore, type AppSettings } from "./store";

export type AlertSoundCategory = "blocked" | "done" | "error";

export type AlertSoundSource = "attention" | "relay" | "chime" | "test" | "preview" | "system";

export type AlertSoundSuppressedReason =
  | "notifications_disabled"
  | "alert_sound_disabled"
  | "silent_sound_id"
  | "focused"
  | "short_task"
  | "subagent"
  | "cooldown"
  | "deduped"
  | "catalog_unavailable";

/**
 * Semantic alert priority ordering for unified sound cooldown preemption:
 * `done (1) < blocked (2) < error / urgent (3)`.
 * Same-or-lower priority events inside `UNIFIED_SOUND_COOLDOWN_MS` coalesce silently,
 * while strictly higher priority alerts (e.g. a real error or urgent notice arriving
 * 1s after a routine completion chime) preempt the low-priority cooldown once and
 * refresh the active cooldown window priority and timestamp.
 */
export const ALERT_SOUND_PRIORITY = {
  none: 0,
  done: 1,
  blocked: 2,
  error: 3,
  urgent: 3,
} as const;

export type AlertSoundPriority = (typeof ALERT_SOUND_PRIORITY)[keyof typeof ALERT_SOUND_PRIORITY];

export function resolveAlertSoundPriority(
  category: AlertSoundCategory,
  urgent?: boolean,
): AlertSoundPriority {
  if (urgent) return ALERT_SOUND_PRIORITY.urgent;
  if (category === "error") return ALERT_SOUND_PRIORITY.error;
  if (category === "blocked") return ALERT_SOUND_PRIORITY.blocked;
  return ALERT_SOUND_PRIORITY.done;
}

export interface AttentionChimeOptions {
  source?: AlertSoundSource;
  windowFocused?: boolean;
  isSubagent?: boolean;
  agentKey?: string;
  urgent?: boolean;
  now?: number;
}

export interface ChimeNote {
  freq: number;
  endFreq?: number;
  delay: number;
  duration: number;
  gain: number;
  wave: OscillatorType;
  attack?: number;
}

export interface BuiltinChimeDef {
  id: string;
  /** Short English acoustic tag shown in mono beside the Chinese title. */
  code: string;
  label: string;
  desc: string;
  durationMs: number;
  /** 8 normalized bar heights (10..100) depicting the sound's real acoustic envelope. */
  bars: readonly [number, number, number, number, number, number, number, number];
  notes: readonly ChimeNote[];
}

export const ALLOWED_AUDIO_EXTS = new Set([
  "mp3",
  "wav",
  "ogg",
  "oga",
  "m4a",
  "aac",
  "flac",
  "opus",
  "aiff",
  "aif",
  "caf",
]);

/**
 * Nine cross-platform notification sounds (
 * Two-tone, Bong, Thump, Blip, Sonar, Blop, Ding, Clack, Beep). Pure WebAudio synthesis
 * with zero external audio assets so they work identically on macOS, Windows, Linux, Web H5,
 * and HarmonyOS NEXT.
 */
export const BUILTIN_CHIMES: readonly BuiltinChimeDef[] = [
  {
    id: "chime:two-tone",
    code: "Two-tone",
    label: "双音和鸣",
    desc: "柔和上扬双音，适合任务完成",
    durationMs: 420,
    bars: [30, 72, 86, 42, 68, 96, 56, 22],
    notes: [
      { freq: 523.25, delay: 0, duration: 0.19, gain: 0.085, wave: "sine" },
      { freq: 1046.5, delay: 0, duration: 0.14, gain: 0.025, wave: "triangle" },
      { freq: 659.25, delay: 0.11, duration: 0.28, gain: 0.095, wave: "sine" },
      { freq: 1318.51, delay: 0.11, duration: 0.2, gain: 0.024, wave: "sine" },
    ],
  },
  {
    id: "chime:ding",
    code: "Ding",
    label: "清脆叮咚",
    desc: "清亮晶莹铃音，适合审批提醒",
    durationMs: 480,
    bars: [98, 82, 66, 52, 40, 30, 22, 14],
    notes: [
      { freq: 1046.5, delay: 0, duration: 0.44, gain: 0.085, wave: "sine", attack: 0.006 },
      { freq: 2093.0, delay: 0, duration: 0.26, gain: 0.036, wave: "sine", attack: 0.005 },
      { freq: 3135.96, delay: 0, duration: 0.14, gain: 0.016, wave: "triangle", attack: 0.004 },
    ],
  },
  {
    id: "chime:sonar",
    code: "Sonar",
    label: "声纳回响",
    desc: "清澈回声脉冲，空间感强",
    durationMs: 620,
    bars: [22, 94, 62, 30, 18, 56, 34, 16],
    notes: [
      { freq: 880, delay: 0, duration: 0.28, gain: 0.085, wave: "sine", attack: 0.008 },
      { freq: 1760, delay: 0, duration: 0.16, gain: 0.022, wave: "sine", attack: 0.006 },
      { freq: 880, delay: 0.24, duration: 0.34, gain: 0.042, wave: "sine", attack: 0.012 },
    ],
  },
  {
    id: "chime:blop",
    code: "Blop",
    label: "水滴气泡",
    desc: "轻快滑音水滴，不刺耳",
    durationMs: 300,
    bars: [24, 52, 82, 98, 56, 26, 16, 12],
    notes: [
      { freq: 360, endFreq: 780, delay: 0, duration: 0.13, gain: 0.095, wave: "sine", attack: 0.008 },
      { freq: 580, endFreq: 1040, delay: 0.09, duration: 0.16, gain: 0.08, wave: "sine", attack: 0.008 },
    ],
  },
  {
    id: "chime:blip",
    code: "Blip",
    label: "轻巧滴声",
    desc: "干脆短促高音，克制不打扰",
    durationMs: 220,
    bars: [18, 48, 96, 54, 24, 14, 12, 12],
    notes: [
      { freq: 987.77, endFreq: 1174.66, delay: 0, duration: 0.11, gain: 0.085, wave: "triangle", attack: 0.005 },
      { freq: 1479.98, delay: 0.055, duration: 0.12, gain: 0.05, wave: "sine", attack: 0.005 },
    ],
  },
  {
    id: "chime:bong",
    code: "Bong",
    label: "深沉铜钟",
    desc: "厚实低频钟鸣，稳重醒目",
    durationMs: 560,
    bars: [94, 86, 74, 62, 50, 38, 28, 18],
    notes: [
      { freq: 261.63, delay: 0, duration: 0.52, gain: 0.11, wave: "sine", attack: 0.008 },
      { freq: 523.25, delay: 0, duration: 0.36, gain: 0.048, wave: "triangle", attack: 0.008 },
      { freq: 392.0, delay: 0.015, duration: 0.42, gain: 0.036, wave: "sine", attack: 0.01 },
    ],
  },
  {
    id: "chime:thump",
    code: "Thump",
    label: "柔和低鼓",
    desc: "温润低音轻叩，夜间友好",
    durationMs: 260,
    bars: [88, 98, 60, 32, 20, 14, 12, 12],
    notes: [
      { freq: 196, endFreq: 98, delay: 0, duration: 0.18, gain: 0.13, wave: "sine", attack: 0.004 },
      { freq: 310, endFreq: 160, delay: 0, duration: 0.09, gain: 0.05, wave: "triangle", attack: 0.003 },
    ],
  },
  {
    id: "chime:clack",
    code: "Clack",
    label: "机械轻敲",
    desc: "利落键帽脆响，极短响应",
    durationMs: 180,
    bars: [32, 98, 44, 18, 14, 12, 12, 12],
    notes: [
      { freq: 1650, endFreq: 420, delay: 0, duration: 0.045, gain: 0.095, wave: "square", attack: 0.002 },
      { freq: 920, endFreq: 310, delay: 0.03, duration: 0.065, gain: 0.07, wave: "triangle", attack: 0.002 },
    ],
  },
  {
    id: "chime:beep",
    code: "Beep",
    label: "双脉警示",
    desc: "清晰双脉冲提示，适合报错告警",
    durationMs: 360,
    bars: [76, 78, 22, 18, 84, 82, 24, 16],
    notes: [
      { freq: 587.33, delay: 0, duration: 0.11, gain: 0.088, wave: "triangle", attack: 0.006 },
      { freq: 440.0, delay: 0.14, duration: 0.18, gain: 0.098, wave: "triangle", attack: 0.006 },
    ],
  },
] as const;

const LEGACY_CHIME_ALIAS: Record<string, string> = {
  "chime:soft": "chime:two-tone",
  "chime:bright": "chime:ding",
  "chime:bell": "chime:sonar",
  "chime:marimba": "chime:bong",
  "chime:bubble": "chime:blop",
  "chime:alert": "chime:beep",
};

const SYSTEM_SOUND_BARS: Record<string, readonly [number, number, number, number, number, number, number, number]> = {
  "system:default": [34, 64, 88, 60, 44, 72, 48, 24],
  "system:Glass": [96, 84, 68, 54, 42, 32, 22, 14],
  "system:Ping": [28, 94, 72, 46, 30, 20, 14, 12],
  "system:Pop": [24, 66, 98, 42, 18, 14, 12, 12],
  "system:Hero": [42, 74, 92, 86, 70, 54, 38, 22],
  "system:Submarine": [20, 88, 68, 42, 26, 56, 36, 18],
  "system:Tink": [18, 92, 48, 22, 14, 12, 12, 12],
  "system:Purr": [40, 62, 76, 72, 64, 52, 36, 20],
  "system:Bottle": [32, 78, 88, 58, 34, 22, 16, 12],
  "system:Blow": [26, 56, 84, 74, 56, 38, 24, 16],
  "system:Funk": [82, 96, 54, 36, 76, 48, 24, 14],
  "system:Frog": [46, 92, 60, 26, 16, 12, 12, 12],
  "system:Morse": [72, 72, 20, 74, 20, 72, 72, 18],
  "system:Sosumi": [58, 86, 74, 48, 66, 52, 30, 16],
  "system:Basso": [94, 88, 72, 58, 44, 34, 24, 16],
  none: [14, 14, 14, 14, 14, 14, 14, 14],
  custom: [38, 74, 52, 92, 68, 84, 46, 28],
};

export const FALLBACK_WEB_CATALOG: SoundCatalog = {
  platform: "web",
  systemSounds: [],
  defaultBlocked: "chime:ding",
  defaultDone: "chime:two-tone",
  defaultError: "chime:beep",
};

const PLATFORM_GROUP_LABEL: Record<string, string> = {
  macos: "macOS 系统提示音",
  windows: "Windows 系统提示音",
  linux: "Linux 系统提示音",
};

const PLATFORM_BADGE: Record<string, string> = {
  macos: "macOS",
  windows: "Win",
  linux: "Linux",
};

/**
 * Unified minimum interval between any two automatic notification sounds across all
 * emission paths (attention snapshots, system banners, and relay notices).
 * Keeps concurrent agent/subagent bursts to at most 1 gentle prompt sound and avoids
 * overlapping native `NSSound.stop()` cut-offs.
 */
export const UNIFIED_SOUND_COOLDOWN_MS = 4_000;

/**
 * Minimum background task duration required before completion alerts ring when
 * `alertChimeOnlyLongTasks` is enabled.
 */
export const LONG_TASK_ALERT_THRESHOLD_MS = 45_000;

/**
 * Short grace delay after WebAudio chime playback ends before suspending the shared
 * AudioContext so OS audio hardware (`coreaudiod`) returns to sleep promptly.
 */
const WEBAUDIO_SUSPEND_GRACE_MS = 250;
const WEBAUDIO_MIN_SUSPEND_DELAY_MS = 300;

const SUBAGENT_LABEL_RE = /\b(?:subagent|sub-agent|swarm-worker)\b|^swarm-[a-z0-9][a-z0-9._-]*|子代理|子\s*Agent/i;
const SUBAGENT_ROLE_RE = /\b(?:subagent|sub-agent|swarm-worker|worker|helper)\b/i;
const SUBAGENT_SESSION_MARKER_RE = /(?:^|:)(?:subagent|sub)(?::|$)|^agy-swarm-/i;
const SUBAGENT_PATH_RE = /(?:^|[\\/])(?:subagents|worktrees[\\/][^\\/]+[\\/]swarm-)/i;

let gateGeneration = 0;
let lastUnifiedSoundAt = 0;
let lastUnifiedSoundPriority: AlertSoundPriority = ALERT_SOUND_PRIORITY.none;
let coalescedSuppressedInWindow = 0;
const pendingDedupKeys = new Set<string>();
let sharedCtx: AudioContext | null = null;
let audioSuspendTimer: ReturnType<typeof setTimeout> | null = null;
let activeHtmlAudio: HTMLAudioElement | null = null;
let webCustomAudioUrl: string | null = null;
let webCustomAudioName: string | null = null;
let cachedCatalog: SoundCatalog | null = null;
let catalogPromise: Promise<SoundCatalog> | null = null;
let nativeCatalogLoaded = false;

/**
 * Deterministic structural detector for subagent / swarm worker sessions whose routine
 * completions belong to their parent coordinator and must not spam user audio alerts.
 * Checks explicit structured fields (`isSubagent`, `parent`, `parentAgentKey`, `parentSessionKey`,
 * `role`) and explicit known subagent/swarm prefixes without guessing by colon count.
 */
export function isSubagentLikeAgent(
  agent:
    | (Partial<Pick<Agent, "key" | "localId" | "name" | "title" | "sessionKey" | "cwd" | "where">> & {
        isSubagent?: boolean;
        parent?: string;
        parentAgentKey?: string;
        parentSessionKey?: string;
        role?: string;
      })
    | null
    | undefined,
): boolean {
  if (!agent) return false;
  if (agent.isSubagent === true) return true;
  for (const parentRef of [agent.parent, agent.parentAgentKey, agent.parentSessionKey]) {
    if (typeof parentRef === "string" && parentRef.trim().length > 0) return true;
  }
  if (typeof agent.role === "string" && agent.role.trim() && SUBAGENT_ROLE_RE.test(agent.role.trim())) {
    return true;
  }

  const sessionKey = typeof agent.sessionKey === "string" ? agent.sessionKey.trim() : "";
  if (sessionKey) {
    if (
      SUBAGENT_SESSION_MARKER_RE.test(sessionKey) ||
      SUBAGENT_LABEL_RE.test(sessionKey) ||
      SUBAGENT_PATH_RE.test(sessionKey)
    ) {
      return true;
    }
  }

  for (const field of [agent.localId, agent.name, agent.title, agent.where]) {
    if (typeof field === "string" && field.trim() && SUBAGENT_LABEL_RE.test(field.trim())) {
      return true;
    }
  }

  if (typeof agent.key === "string" && agent.key.trim()) {
    const slash = agent.key.indexOf("/");
    const tail = slash >= 0 ? agent.key.slice(slash + 1) : agent.key;
    if (SUBAGENT_LABEL_RE.test(tail)) return true;
  }

  if (typeof agent.cwd === "string" && agent.cwd.trim() && SUBAGENT_PATH_RE.test(agent.cwd)) {
    return true;
  }

  return false;
}

/** Writes structured `notify.sound` diagnostics for every played or suppressed notification sound. */
export function logNotifySound(entry: {
  source: AlertSoundSource;
  category: AlertSoundCategory;
  soundId: string;
  suppressedReason: AlertSoundSuppressedReason | null;
  priority?: AlertSoundPriority;
  preempted?: boolean;
  elapsedMs?: number;
  agentKey?: string;
  coalescedCount?: number;
}): void {
  const played = entry.suppressedReason === null;
  logger.info("notify.sound", played ? "play" : `suppressed:${entry.suppressedReason}`, {
    source: entry.source,
    category: entry.category,
    soundId: entry.soundId,
    suppressedReason: entry.suppressedReason,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    ...(entry.preempted ? { preempted: true } : {}),
    ...(entry.elapsedMs !== undefined ? { elapsedMs: entry.elapsedMs } : {}),
    ...(entry.agentKey ? { agentKey: entry.agentKey } : {}),
    ...(entry.coalescedCount !== undefined && entry.coalescedCount > 0
      ? { coalescedCount: entry.coalescedCount }
      : {}),
  });
}

function isWindowActivelyFocused(override?: boolean): boolean {
  if (typeof override === "boolean") return override;
  if (typeof document === "undefined") return false;
  if (document.visibilityState !== "visible") return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : false;
}

interface SoundGateClaim {
  allowed: boolean;
  generation: number;
  prevTimestamp: number;
  prevPriority: AlertSoundPriority;
  prevCoalescedCount: number;
  coalescedCount: number;
  preemptedLowerPriority: boolean;
}

function tryAcquireUnifiedSoundGate(
  now: number,
  priority: AlertSoundPriority,
  bypassCooldown: boolean,
): SoundGateClaim {
  if (bypassCooldown) {
    return {
      allowed: true,
      generation: 0,
      prevTimestamp: lastUnifiedSoundAt,
      prevPriority: lastUnifiedSoundPriority,
      prevCoalescedCount: coalescedSuppressedInWindow,
      coalescedCount: 0,
      preemptedLowerPriority: false,
    };
  }
  const withinWindow =
    lastUnifiedSoundAt > 0 &&
    now >= lastUnifiedSoundAt &&
    now - lastUnifiedSoundAt < UNIFIED_SOUND_COOLDOWN_MS;

  if (withinWindow && priority <= lastUnifiedSoundPriority) {
    coalescedSuppressedInWindow += 1;
    return {
      allowed: false,
      generation: gateGeneration,
      prevTimestamp: lastUnifiedSoundAt,
      prevPriority: lastUnifiedSoundPriority,
      prevCoalescedCount: coalescedSuppressedInWindow,
      coalescedCount: coalescedSuppressedInWindow,
      preemptedLowerPriority: false,
    };
  }

  const preemptedLowerPriority = withinWindow && priority > lastUnifiedSoundPriority;
  const prevTimestamp = lastUnifiedSoundAt;
  const prevPriority = lastUnifiedSoundPriority;
  const prevCoalescedCount = coalescedSuppressedInWindow;

  gateGeneration += 1;
  lastUnifiedSoundAt = now;
  lastUnifiedSoundPriority = priority;
  coalescedSuppressedInWindow = 0;

  return {
    allowed: true,
    generation: gateGeneration,
    prevTimestamp,
    prevPriority,
    prevCoalescedCount,
    coalescedCount: prevCoalescedCount,
    preemptedLowerPriority,
  };
}

function refundUnifiedSoundGate(claim: SoundGateClaim | null): void {
  if (!claim || !claim.allowed || claim.generation <= 0) return;
  if (gateGeneration === claim.generation) {
    lastUnifiedSoundAt = claim.prevTimestamp;
    lastUnifiedSoundPriority = claim.prevPriority;
    coalescedSuppressedInWindow = claim.prevCoalescedCount;
  }
}

function scheduleAudioContextSuspend(afterMs: number): void {
  if (audioSuspendTimer !== null) {
    clearTimeout(audioSuspendTimer);
    audioSuspendTimer = null;
  }
  audioSuspendTimer = setTimeout(() => {
    audioSuspendTimer = null;
    if (sharedCtx && sharedCtx.state === "running" && typeof sharedCtx.suspend === "function") {
      try {
        void Promise.resolve(sharedCtx.suspend()).catch(() => {});
      } catch {
        // ignore
      }
    }
  }, Math.max(WEBAUDIO_MIN_SUSPEND_DELAY_MS, afterMs));
  (audioSuspendTimer as unknown as { unref?: () => void }).unref?.();
}

export function normalizeSoundId(id: string): string {
  const trimmed = id.trim();
  return LEGACY_CHIME_ALIAS[trimmed] ?? trimmed;
}

export function getCachedSoundCatalog(): SoundCatalog | null {
  return cachedCatalog;
}

export function resetSoundCatalogCacheForTest(): void {
  cachedCatalog = null;
  catalogPromise = null;
  nativeCatalogLoaded = false;
  gateGeneration = 0;
  lastUnifiedSoundAt = 0;
  lastUnifiedSoundPriority = ALERT_SOUND_PRIORITY.none;
  coalescedSuppressedInWindow = 0;
  pendingDedupKeys.clear();
  sharedCtx = null;
  if (audioSuspendTimer !== null) {
    clearTimeout(audioSuspendTimer);
    audioSuspendTimer = null;
  }
}

export function setWebCustomSoundFile(file: File | null): { name: string | null } {
  if (webCustomAudioUrl && typeof URL !== "undefined") {
    try {
      URL.revokeObjectURL(webCustomAudioUrl);
    } catch {
      // ignore
    }
  }
  webCustomAudioUrl = null;
  webCustomAudioName = null;
  if (file && typeof URL !== "undefined") {
    webCustomAudioUrl = URL.createObjectURL(file);
    webCustomAudioName = file.name;
  }
  return { name: webCustomAudioName };
}

export function getWebCustomSoundName(): string | null {
  return webCustomAudioName;
}

export function isSupportedAudioPath(filePath: string): boolean {
  const clean = filePath.trim();
  if (!clean) return false;
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  const ext = clean.slice(dot + 1).toLowerCase();
  return ALLOWED_AUDIO_EXTS.has(ext);
}

export function customSoundFileName(customPath: string | null | undefined): string | null {
  if (customPath && customPath.trim()) {
    const parts = customPath.trim().split(/[\\/]/);
    return parts[parts.length - 1] || customPath.trim();
  }
  return webCustomAudioName;
}

export async function loadSoundCatalog(): Promise<SoundCatalog> {
  if (cachedCatalog) return cachedCatalog;
  if (!catalogPromise) {
    catalogPromise = (async () => {
      try {
        const nativeCatalog = await native.notificationSoundCatalog();
        if (nativeCatalog) {
          nativeCatalogLoaded = true;
          cachedCatalog = nativeCatalog;
          return nativeCatalog;
        }
        nativeCatalogLoaded = false;
        if (isTauri()) {
          // Transient IPC failure or early boot: allow subsequent retry instead of pinning WebAudio defaults.
          catalogPromise = null;
          return FALLBACK_WEB_CATALOG;
        }
        cachedCatalog = FALLBACK_WEB_CATALOG;
        return cachedCatalog;
      } catch {
        nativeCatalogLoaded = false;
        catalogPromise = null;
        return FALLBACK_WEB_CATALOG;
      }
    })();
  }
  return catalogPromise;
}

export function clampAlertVolume(vol: number | undefined): number {
  if (typeof vol !== "number" || !Number.isFinite(vol)) return 0.75;
  return Math.max(0.05, Math.min(1, vol));
}

export function defaultSoundForCategory(category: AlertSoundCategory, catalog?: SoundCatalog | null): string {
  const cat = catalog ?? cachedCatalog;
  if (cat) {
    if (category === "blocked") return normalizeSoundId(cat.defaultBlocked);
    if (category === "done") return normalizeSoundId(cat.defaultDone);
    return normalizeSoundId(cat.defaultError);
  }
  if (category === "blocked") return "chime:ding";
  if (category === "done") return "chime:two-tone";
  return "chime:beep";
}

export function resolveSoundIdForCategory(
  category: AlertSoundCategory,
  catalog?: SoundCatalog | null,
  settings: Pick<AppSettings, "alertSoundBlocked" | "alertSoundDone" | "alertSoundError"> = settingsStore.get(),
): string {
  const raw =
    category === "blocked"
      ? settings.alertSoundBlocked
      : category === "done"
        ? settings.alertSoundDone
        : settings.alertSoundError;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed === "auto") {
    return defaultSoundForCategory(category, catalog);
  }
  return normalizeSoundId(trimmed);
}

export function soundWaveformBars(soundId: string): readonly [number, number, number, number, number, number, number, number] {
  const norm = normalizeSoundId(soundId);
  const chime = BUILTIN_CHIMES.find((c) => c.id === norm);
  if (chime) return chime.bars;
  if (SYSTEM_SOUND_BARS[norm]) return SYSTEM_SOUND_BARS[norm]!;
  // Deterministic acoustic-looking envelope for discovered Windows/Linux/user sounds
  let h = 2166136261;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const shape = [0.65, 1.0, 0.88, 0.72, 0.62, 0.48, 0.34, 0.22];
  return shape.map((base, idx) => {
    const jitter = (((h >>> (idx * 3)) & 7) - 3) * 5;
    return Math.max(14, Math.min(98, Math.round(base * 88 + jitter)));
  }) as unknown as [number, number, number, number, number, number, number, number];
}

export function soundDisplayLabel(
  soundId: string,
  catalog?: SoundCatalog | null,
  customPath?: string | null,
): string {
  const norm = normalizeSoundId(soundId);
  if (norm === "none" || norm === "silent") return "静音";
  if (norm === "system:default") return "跟随系统默认";
  if (norm === "custom") {
    const name = customSoundFileName(customPath);
    return name ? `自定义 · ${name}` : "自定义音频";
  }
  const chime = BUILTIN_CHIMES.find((c) => c.id === norm);
  if (chime) return chime.label;
  const sys = (catalog ?? cachedCatalog)?.systemSounds.find((s) => s.id === norm);
  if (sys) return sys.label;
  return norm.replace(/^system:/, "");
}

export function soundDurationMs(soundId: string): number {
  const norm = normalizeSoundId(soundId);
  if (norm === "none" || norm === "silent") return 0;
  const chime = BUILTIN_CHIMES.find((c) => c.id === norm);
  if (chime) return chime.durationMs;
  return 540;
}

export function buildSoundSelectOptions(catalog: SoundCatalog | null): SelectOption[] {
  const opts: SelectOption[] = [
    { value: "system:default", label: "跟随系统默认", badge: "系统", group: "常用" },
    { value: "none", label: "静音（不响铃）", group: "常用" },
  ];
  const seen = new Set(opts.map((o) => o.value));

  if (catalog && catalog.systemSounds.length > 0) {
    const group = PLATFORM_GROUP_LABEL[catalog.platform] ?? "系统提示音";
    const badge = PLATFORM_BADGE[catalog.platform] ?? "系统";
    for (const s of catalog.systemSounds) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      opts.push({
        value: s.id,
        label: s.label,
        badge,
        group,
      });
    }
  }

  for (const chime of BUILTIN_CHIMES) {
    if (seen.has(chime.id)) continue;
    seen.add(chime.id);
    opts.push({
      value: chime.id,
      label: `${chime.label} (${chime.code})`,
      badge: "精选",
      group: "内置跨端铃声",
    });
  }

  return opts;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new Ctor();
  }
  return sharedCtx;
}

function fallbackChimeForKind(kind: AlertSoundCategory): BuiltinChimeDef {
  const want = kind === "error" ? "chime:beep" : kind === "done" ? "chime:two-tone" : "chime:ding";
  return BUILTIN_CHIMES.find((c) => c.id === want) ?? BUILTIN_CHIMES[0]!;
}

function playBuiltinChime(id: string, volume: number, fallbackKind: AlertSoundCategory): boolean {
  const norm = normalizeSoundId(id);
  const preset = BUILTIN_CHIMES.find((c) => c.id === norm) ?? fallbackChimeForKind(fallbackKind);
  if (preset.notes.length === 0) return false;
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    const base = ctx.currentTime + 0.012;
    const scale = clampAlertVolume(volume);
    for (const n of preset.notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = base + n.delay;
      const attack = Math.min(n.attack ?? 0.014, n.duration * 0.4);
      osc.type = n.wave;
      osc.frequency.setValueAtTime(n.freq, start);
      if (n.endFreq) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, n.endFreq), start + n.duration * 0.88);
      }
      const peak = Math.max(0.004, Math.min(0.28, n.gain * scale));
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(peak, start + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + n.duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + n.duration + 0.025);
    }
    // Suspend idle AudioContext promptly after playback finishes so OS audio hardware
    // (e.g. macOS coreaudiod) does not stay awake draining battery between alerts.
    scheduleAudioContextSuspend(preset.durationMs + WEBAUDIO_SUSPEND_GRACE_MS);
    return true;
  } catch {
    return false;
  }
}

async function playCustomAudioFile(volume: number, fallbackKind: AlertSoundCategory): Promise<boolean> {
  if (typeof Audio === "undefined") {
    return playBuiltinChime(defaultSoundForCategory(fallbackKind, FALLBACK_WEB_CATALOG), volume, fallbackKind);
  }
  const customPath = settingsStore.get().alertSoundCustomPath;
  const src =
    isTauri() && customPath
      ? native.localFileStreamUrl(customPath)
      : webCustomAudioUrl;
  if (!src) {
    return playBuiltinChime(defaultSoundForCategory(fallbackKind, FALLBACK_WEB_CATALOG), volume, fallbackKind);
  }
  try {
    if (activeHtmlAudio) {
      activeHtmlAudio.pause();
      activeHtmlAudio.currentTime = 0;
      activeHtmlAudio.src = "";
      activeHtmlAudio = null;
    }
    const audio = new Audio(src);
    audio.volume = clampAlertVolume(volume);
    const release = () => {
      if (activeHtmlAudio === audio) {
        activeHtmlAudio = null;
      }
      audio.onended = null;
      audio.onerror = null;
    };
    audio.onended = release;
    audio.onerror = release;
    activeHtmlAudio = audio;
    await audio.play();
    return true;
  } catch {
    return playBuiltinChime(defaultSoundForCategory(fallbackKind, FALLBACK_WEB_CATALOG), volume, fallbackKind);
  }
}

/**
 * Plays a selected sound ID (`"system:*"`, `"chime:*"`, `"custom"`, or `"none"`).
 * Native OS sounds execute via Tauri on macOS / Windows / Linux and gracefully fall back
 * to a curated WebAudio chime on Web / H5 / HarmonyOS or if the OS player is missing.
 */
export async function playSoundById(
  soundId: string,
  opts?: { volume?: number; fallbackKind?: AlertSoundCategory },
): Promise<boolean> {
  const id = normalizeSoundId(soundId);
  if (!id || id === "none" || id === "silent") return true;
  const volume = clampAlertVolume(opts?.volume ?? settingsStore.get().alertSoundVolume);
  const fallbackKind = opts?.fallbackKind ?? "blocked";

  if (id === "custom") {
    return playCustomAudioFile(volume, fallbackKind);
  }

  if (id.startsWith("system:")) {
    if (isTauri()) {
      const played = await native.notificationPlaySound(id, volume);
      if (played) return true;
      // Avoid waking WebKit CoreAudio when native catalog is still loading or unavailable in Tauri.
      if (!nativeCatalogLoaded) return false;
    }
    return playBuiltinChime(defaultSoundForCategory(fallbackKind, FALLBACK_WEB_CATALOG), volume, fallbackKind);
  }
  return playBuiltinChime(id, volume, fallbackKind);
}

/**
 * Immediately previews a sound in Settings (bypasses cooldown and the global mute toggle).
 */
export async function previewAlertSound(
  soundId: string,
  fallbackKind: AlertSoundCategory = "blocked",
  volumeOverride?: number,
): Promise<boolean> {
  const catalog = cachedCatalog ?? (isTauri() ? await loadSoundCatalog() : FALLBACK_WEB_CATALOG);
  const resolved = soundId === "auto" ? defaultSoundForCategory(fallbackKind, catalog) : normalizeSoundId(soundId);
  if (resolved === "none" || resolved === "silent") {
    logNotifySound({
      source: "preview",
      category: fallbackKind,
      soundId: resolved,
      suppressedReason: "silent_sound_id",
    });
    return true;
  }
  logNotifySound({
    source: "preview",
    category: fallbackKind,
    soundId: resolved,
    suppressedReason: null,
  });
  return playSoundById(resolved, {
    volume: volumeOverride ?? settingsStore.get().alertSoundVolume,
    fallbackKind,
  });
}

function rawConfiguredSoundForCategory(
  category: AlertSoundCategory,
  settings: Pick<AppSettings, "alertSoundBlocked" | "alertSoundDone" | "alertSoundError">,
): string {
  const raw =
    category === "blocked"
      ? settings.alertSoundBlocked
      : category === "done"
        ? settings.alertSoundDone
        : settings.alertSoundError;
  return typeof raw === "string" ? normalizeSoundId(raw) : "";
}

/**
 * Plays the user-selected notification sound for background agent attention events
 * through the unified single sound gate (`UNIFIED_SOUND_COOLDOWN_MS`), respecting
 * focus suppression (`notifySuppressWhenFocused`), subagent suppression, and
 * `alertChimeOnlyLongTasks`.
 */
export function playAttentionChime(
  kind: AlertSoundCategory,
  elapsedMs = 0,
  opts?: AttentionChimeOptions,
): void {
  const settings = settingsStore.get();
  const source: AlertSoundSource = opts?.source ?? "chime";
  const agentKey = opts?.agentKey;
  const previewSoundId = resolveSoundIdForCategory(kind, cachedCatalog, settings);

  if (!settings.notifications) {
    logNotifySound({
      source,
      category: kind,
      soundId: previewSoundId,
      suppressedReason: "notifications_disabled",
      elapsedMs,
      agentKey,
    });
    return;
  }
  if (!settings.alertSound) {
    logNotifySound({
      source,
      category: kind,
      soundId: previewSoundId,
      suppressedReason: "alert_sound_disabled",
      elapsedMs,
      agentKey,
    });
    return;
  }
  if (settings.notifySuppressWhenFocused && isWindowActivelyFocused(opts?.windowFocused)) {
    logNotifySound({
      source,
      category: kind,
      soundId: previewSoundId,
      suppressedReason: "focused",
      elapsedMs,
      agentKey,
    });
    return;
  }
  if (kind === "done" && opts?.isSubagent) {
    logNotifySound({
      source,
      category: kind,
      soundId: previewSoundId,
      suppressedReason: "subagent",
      elapsedMs,
      agentKey,
    });
    return;
  }
  if (kind === "done" && settings.alertChimeOnlyLongTasks && elapsedMs < LONG_TASK_ALERT_THRESHOLD_MS) {
    logNotifySound({
      source,
      category: kind,
      soundId: previewSoundId,
      suppressedReason: "short_task",
      elapsedMs,
      agentKey,
    });
    return;
  }

  const normalizedRaw = rawConfiguredSoundForCategory(kind, settings);
  if (normalizedRaw === "none" || normalizedRaw === "silent") {
    logNotifySound({
      source,
      category: kind,
      soundId: normalizedRaw,
      suppressedReason: "silent_sound_id",
      elapsedMs,
      agentKey,
    });
    return;
  }

  const now = opts?.now ?? Date.now();
  const priority = resolveAlertSoundPriority(kind, opts?.urgent);
  const claim = tryAcquireUnifiedSoundGate(now, priority, false);
  if (!claim.allowed) {
    logNotifySound({
      source,
      category: kind,
      soundId: previewSoundId,
      suppressedReason: "cooldown",
      priority,
      elapsedMs,
      agentKey,
      coalescedCount: claim.coalescedCount,
    });
    return;
  }

  const usesAuto = !normalizedRaw || normalizedRaw === "auto";
  const executePlayback = async (): Promise<void> => {
    let catalog = cachedCatalog;
    if (usesAuto && !catalog && isTauri()) {
      catalog = await loadSoundCatalog();
    }
    // Never create a WebAudio AudioContext in Tauri when native catalog failed/unavailable on "auto".
    if (usesAuto && isTauri() && !nativeCatalogLoaded) {
      refundUnifiedSoundGate(claim);
      logNotifySound({
        source,
        category: kind,
        soundId: "none",
        suppressedReason: "catalog_unavailable",
        priority,
        elapsedMs,
        agentKey,
      });
      return;
    }
    const soundId = resolveSoundIdForCategory(kind, catalog, settings);
    if (soundId === "none" || soundId === "silent") {
      refundUnifiedSoundGate(claim);
      logNotifySound({
        source,
        category: kind,
        soundId,
        suppressedReason: "silent_sound_id",
        priority,
        elapsedMs,
        agentKey,
      });
      return;
    }
    logNotifySound({
      source,
      category: kind,
      soundId,
      suppressedReason: null,
      priority,
      preempted: claim.preemptedLowerPriority,
      elapsedMs,
      agentKey,
      coalescedCount: claim.coalescedCount,
    });
    await playSoundById(soundId, { volume: settings.alertSoundVolume, fallbackKind: kind });
  };

  void executePlayback();
}

export interface NotifyWithSoundOptions {
  subtitle?: string;
  category?: AlertSoundCategory;
  soundId?: string;
  playSound?: boolean;
  forceForeground?: boolean;
  skipDedup?: boolean;
  dedupKey?: string;
  /** Origin of this notification for structured `notify.sound` telemetry. */
  source?: AlertSoundSource;
  /** Explicit window focus state when known by the caller (falls back to `document.hasFocus()`). */
  windowFocused?: boolean;
  /** Bypass the unified sound cooldown (automatically true when `skipDedup` is true for manual tests). */
  bypassCooldown?: boolean;
  /** True for urgent / high-severity notices that may preempt a lower-priority cooldown once. */
  urgent?: boolean;
  /** Elapsed task duration for structured telemetry. */
  elapsedMs?: number;
  /** Originating agent key for structured telemetry. */
  agentKey?: string;
  /** Optional clock override (epoch ms) for deterministic tests. */
  now?: number;
}

/** Maps a relay assistant notice (`kind` + `verdict`) to the matching notification sound slot. */
export function relayNoticeSoundCategory(notice: {
  kind?: string;
  verdict?: string;
}): AlertSoundCategory {
  if (notice.verdict === "failed") return "error";
  if (notice.verdict === "ok") return "done";
  if (notice.kind === "done" && notice.verdict !== "decide") return "done";
  return "blocked";
}

/**
 * Coordinates an OS native system notification banner with the user's selected system or
 * built-in notification sound through the unified single sound gate (`UNIFIED_SOUND_COOLDOWN_MS`),
 * supporting higher-priority urgent preemption, monotonic generation refund safety, pre-gate
 * dedup verification, and structured `notify.sound` logging.
 */
export async function notifyWithSelectedSound(
  title: string,
  body: string,
  opts?: NotifyWithSoundOptions,
): Promise<SystemNotificationResult> {
  const settings = settingsStore.get();
  const category = opts?.category ?? "blocked";
  const priority = resolveAlertSoundPriority(category, opts?.urgent);
  const source: AlertSoundSource = opts?.source ?? (opts?.skipDedup ? "test" : "system");
  const bypassCooldown = Boolean(opts?.bypassCooldown || opts?.skipDedup);
  const wantSound = opts?.playSound ?? settings.alertSound;
  const elapsedMs = opts?.elapsedMs;
  const agentKey = opts?.agentKey;
  const effectiveDedupKey = opts?.dedupKey ?? `${title}\0${body}`;

  if (
    !opts?.forceForeground &&
    !opts?.skipDedup &&
    settings.notifySuppressWhenFocused &&
    isWindowActivelyFocused(opts?.windowFocused)
  ) {
    logNotifySound({
      source,
      category,
      soundId: resolveSoundIdForCategory(category, cachedCatalog, settings),
      suppressedReason: "focused",
      priority,
      elapsedMs,
      agentKey,
    });
    return {
      ok: true,
      status: "sent",
      backend: "focus-suppressed",
      soundPlayed: false,
      deduped: true,
    };
  }

  // Pre-gate dedup verification BEFORE claiming the unified sound gate so duplicate calls
  // can never momentarily occupy the gate and suppress a concurrent legitimate alert.
  if (
    !opts?.skipDedup &&
    (pendingDedupKeys.has(effectiveDedupKey) || isSystemNotificationRecentlyDeduped(effectiveDedupKey))
  ) {
    logNotifySound({
      source,
      category,
      soundId: resolveSoundIdForCategory(category, cachedCatalog, settings),
      suppressedReason: "deduped",
      priority,
      elapsedMs,
      agentKey,
    });
    return { ok: true, status: "sent", backend: "dedup", deduped: true, soundPlayed: false };
  }

  if (!opts?.skipDedup) {
    pendingDedupKeys.add(effectiveDedupKey);
  }

  try {
    const explicitSoundArg = opts?.soundId && opts.soundId !== "auto" ? normalizeSoundId(opts.soundId) : null;
    const normalizedRaw = rawConfiguredSoundForCategory(category, settings);
    const isExplicitlySilent =
      !wantSound ||
      explicitSoundArg === "none" ||
      explicitSoundArg === "silent" ||
      (!explicitSoundArg && (normalizedRaw === "none" || normalizedRaw === "silent"));

    let suppressedReason: AlertSoundSuppressedReason | null = null;
    let claim: SoundGateClaim | null = null;

    if (isExplicitlySilent) {
      suppressedReason = !wantSound ? "alert_sound_disabled" : "silent_sound_id";
    } else {
      // Acquire the unified single sound gate synchronously before any await so concurrent
      // burst callers in the same tick cannot race past the cooldown window.
      const now = opts?.now ?? Date.now();
      claim = tryAcquireUnifiedSoundGate(now, priority, bypassCooldown);
      if (!claim.allowed) {
        suppressedReason = "cooldown";
      }
    }

    const catalog = cachedCatalog ?? (isTauri() ? await loadSoundCatalog() : FALLBACK_WEB_CATALOG);
    const usesAuto = !explicitSoundArg && (!normalizedRaw || normalizedRaw === "auto");

    let resolvedSound: string;
    if (!wantSound) {
      resolvedSound = "none";
    } else if (explicitSoundArg) {
      resolvedSound = explicitSoundArg;
    } else if (usesAuto && isTauri() && !nativeCatalogLoaded) {
      // Avoid creating WebAudio AudioContext when Tauri native catalog failed/unavailable.
      resolvedSound = "none";
      if (suppressedReason === null) {
        refundUnifiedSoundGate(claim);
        suppressedReason = "catalog_unavailable";
      }
    } else {
      resolvedSound = resolveSoundIdForCategory(category, catalog, settings);
    }

    if ((resolvedSound === "none" || resolvedSound === "silent") && suppressedReason === null) {
      refundUnifiedSoundGate(claim);
      suppressedReason = "silent_sound_id";
    }

    const allowAudioForThisCall =
      suppressedReason === null &&
      Boolean(claim?.allowed) &&
      resolvedSound !== "none" &&
      resolvedSound !== "silent";

    const volume = clampAlertVolume(settings.alertSoundVolume);
    const isSystemDefault = allowAudioForThisCall && resolvedSound === "system:default";
    const isNativeSystemSound = allowAudioForThisCall && !isSystemDefault && resolvedSound.startsWith("system:");

    const result = await pushSystemNotification(title, body, {
      subtitle: opts?.subtitle,
      osSound: isSystemDefault ? "default" : "none",
      soundId: isNativeSystemSound && isTauri() ? resolvedSound : undefined,
      volume,
      forceForeground: opts?.forceForeground,
      skipDedup: opts?.skipDedup,
      dedupKey: opts?.dedupKey,
    });

    if (result.deduped) {
      if (allowAudioForThisCall) {
        refundUnifiedSoundGate(claim);
      }
      logNotifySound({
        source,
        category,
        soundId: resolvedSound,
        suppressedReason: "deduped",
        priority,
        elapsedMs,
        agentKey,
      });
      return result;
    }

    if (!allowAudioForThisCall) {
      logNotifySound({
        source,
        category,
        soundId: resolvedSound,
        suppressedReason: suppressedReason ?? "silent_sound_id",
        priority,
        elapsedMs,
        agentKey,
        coalescedCount: claim?.coalescedCount,
      });
      return result;
    }

    logNotifySound({
      source,
      category,
      soundId: resolvedSound,
      suppressedReason: null,
      priority,
      preempted: claim?.preemptedLowerPriority,
      elapsedMs,
      agentKey,
      coalescedCount: claim?.coalescedCount,
    });

    // Always play fallback audio if allowed by the unified gate, notification wasn't deduped,
    // and native/OS didn't already play it.
    if (!result.soundPlayed) {
      void playSoundById(resolvedSound, { volume, fallbackKind: category });
    }

    return result;
  } finally {
    if (!opts?.skipDedup) {
      pendingDedupKeys.delete(effectiveDedupKey);
    }
  }
}
