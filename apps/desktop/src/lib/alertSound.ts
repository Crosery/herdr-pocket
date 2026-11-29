import type { SelectOption } from "../components/PocketUI";
import { isTauri, pushSystemNotification, type SystemNotificationResult } from "./bridge";
import { native, type SoundCatalog } from "./native";
import { settingsStore, type AppSettings } from "./store";

export type AlertSoundCategory = "blocked" | "done" | "error";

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
 * 9 curated cross-platform synthesized notification sounds (Orca-parity acoustic palette:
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

const CHIME_COOLDOWN_MS = 1800;
const LONG_TASK_MS = 45_000;

let lastChimeAt = 0;
let sharedCtx: AudioContext | null = null;
let audioSuspendTimer: ReturnType<typeof setTimeout> | null = null;
let activeHtmlAudio: HTMLAudioElement | null = null;
let webCustomAudioUrl: string | null = null;
let webCustomAudioName: string | null = null;
let cachedCatalog: SoundCatalog | null = null;
let catalogPromise: Promise<SoundCatalog> | null = null;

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
  }, Math.max(400, afterMs));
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
  lastChimeAt = 0;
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
      const nativeCatalog = await native.notificationSoundCatalog();
      cachedCatalog = nativeCatalog ?? FALLBACK_WEB_CATALOG;
      return cachedCatalog;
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
    scheduleAudioContextSuspend(preset.durationMs + 900);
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
  return playSoundById(resolved, {
    volume: volumeOverride ?? settingsStore.get().alertSoundVolume,
    fallbackKind,
  });
}

/**
 * Plays the user-selected notification sound for background agent attention events
 * (`blocked` and `error` always sound when enabled; `done` respects `alertChimeOnlyLongTasks`).
 */
export function playAttentionChime(kind: AlertSoundCategory, elapsedMs = 0): void {
  const settings = settingsStore.get();
  if (!settings.notifications || !settings.alertSound) return;
  if (kind === "done" && settings.alertChimeOnlyLongTasks && elapsedMs < LONG_TASK_MS) return;

  const now = Date.now();
  if (now - lastChimeAt < CHIME_COOLDOWN_MS) return;
  lastChimeAt = now;

  const soundId = resolveSoundIdForCategory(kind, cachedCatalog, settings);
  if (soundId === "none" || soundId === "silent") return;
  void playSoundById(soundId, { volume: settings.alertSoundVolume, fallbackKind: kind });
}

export interface NotifyWithSoundOptions {
  subtitle?: string;
  category?: AlertSoundCategory;
  soundId?: string;
  playSound?: boolean;
  forceForeground?: boolean;
  skipDedup?: boolean;
  dedupKey?: string;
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
 * built-in notification sound so there is never a double-ding on macOS, Windows, or Linux,
 * while still playing the chosen alert sound if the OS banner is denied/unavailable.
 */
export async function notifyWithSelectedSound(
  title: string,
  body: string,
  opts?: NotifyWithSoundOptions,
): Promise<SystemNotificationResult> {
  const settings = settingsStore.get();
  const category = opts?.category ?? "blocked";
  const wantSound = opts?.playSound ?? settings.alertSound;
  const catalog = cachedCatalog ?? (isTauri() ? await loadSoundCatalog() : FALLBACK_WEB_CATALOG);
  const resolvedSound = wantSound
    ? opts?.soundId && opts.soundId !== "auto"
      ? normalizeSoundId(opts.soundId)
      : resolveSoundIdForCategory(category, catalog, settings)
    : "none";
  const volume = clampAlertVolume(settings.alertSoundVolume);

  const isSilent = !wantSound || resolvedSound === "none" || resolvedSound === "silent";
  const isSystemDefault = !isSilent && resolvedSound === "system:default";
  const isNativeSystemSound = !isSilent && !isSystemDefault && resolvedSound.startsWith("system:");

  const result = await pushSystemNotification(title, body, {
    subtitle: opts?.subtitle,
    osSound: isSystemDefault ? "default" : "none",
    soundId: isNativeSystemSound && isTauri() ? resolvedSound : undefined,
    volume,
    forceForeground: opts?.forceForeground,
    skipDedup: opts?.skipDedup,
    dedupKey: opts?.dedupKey,
  });

  // Always play fallback audio if user wants sound, notification wasn't deduped, and native/OS didn't already play it.
  if (!isSilent && !result.deduped && !result.soundPlayed) {
    void playSoundById(resolvedSound, { volume, fallbackKind: category });
  }

  return result;
}
